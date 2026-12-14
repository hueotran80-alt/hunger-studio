import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import * as THREE from 'three';

import { handleMcpEndpoint } from '../../cloudflare/mcp-endpoint.js';
import { StudioBridgeHub } from '../../cloudflare/bridge-do.js';
import { CommandRegistry } from '../../js/core/command-registry.js';
import { StudioBridge } from '../../js/core/studio-bridge.js';
import { TxManager, IdRegistry, LogBuffer, EventBus } from '../../js/agent/agent-core.js';
import { calibratePBR } from '../../js/core/pbr-calibrator.js';
import { RapidStudio } from '../../js/scripting/rapid-api.js';
import { SCENE_BUDGET_TIERS } from '../../js/core/scene-budget.js';
import { createAgentExecutor } from '../../js/ai/agent-tool-bridge.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const PY = process.env.PYTHON || (fs.existsSync(path.join(ROOT, '.venv/bin/python')) ? path.join(ROOT, '.venv/bin/python') : 'python3');

const results = [];
async function probe(id, fn) {
  try {
    await fn();
    results.push({ id, status: 'UNEXPECTED_PASS' });
    console.log(`PASS (unexpected!) ${id}`);
  } catch (err) {
    results.push({ id, status: 'RED', msg: err?.message || String(err) });
    console.log(`RED  ${id} -> ${String(err?.message || err).split('\n')[0]}`);
  }
}

function withDomStubs(fn) {
  const prev = { window: globalThis.window, document: globalThis.document, MutationObserver: globalThis.MutationObserver, addEventListener: globalThis.addEventListener, removeEventListener: globalThis.removeEventListener, dispatchEvent: globalThis.dispatchEvent };
  const el = () => ({ id: '', style: {}, dataset: {}, classList: { add() {}, remove() {} }, setAttribute() {}, appendChild() {}, remove() {}, addEventListener() {} });
  globalThis.window = globalThis;
  globalThis.addEventListener = () => {};
  globalThis.removeEventListener = () => {};
  globalThis.dispatchEvent = () => {};
  globalThis.MutationObserver = class { observe() {} disconnect() {} };
  globalThis.document = { getElementById: () => null, createElement: el, head: el(), body: el(), querySelector: () => null, querySelectorAll: () => [], addEventListener() {} };
  return Promise.resolve().then(fn).finally(() => {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete globalThis[k]; else globalThis[k] = v;
    }
  });
}

function makeFakeApp() {
  const scene = new THREE.Scene();
  const rootContainer = new THREE.Group();
  scene.add(rootContainer);
  const objects = new Map();
  const selected = new Set();
  const cam = new THREE.PerspectiveCamera(45, 1.33, 0.1, 100);
  cam.name = 'MainCam';
  const sm = {
    scene, rootContainer, objects, selectedObjects: selected, activeObject: null,
    undoStack: [], redoStack: [], _listeners: new Map(),
    on(e, f) { if (!this._listeners.has(e)) this._listeners.set(e, new Set()); this._listeners.get(e).add(f); },
    emit(e, p) { this._listeners.get(e)?.forEach((f) => f(p)); },
    getSelectedObjects() { return [...selected]; },
    setSelection(l) { selected.clear(); (l || []).forEach((o) => selected.add(o)); this.activeObject = l?.[l.length - 1] || null; },
    getActiveObject() { return this.activeObject; },
    addObject(o) { rootContainer.add(o); o.userData.id ||= o.uuid; objects.set(o.userData.id, o); this.emit('objectAdded', { object: o, parent: rootContainer }); return o; },
    resolveObject(k) { return objects.get(k) || scene.getObjectByName(String(k)) || null; },
    executeCommand(c) { c?.execute?.(); this.undoStack.push(c); },
    canUndo() { return this.undoStack.length > 0; }, canRedo() { return this.redoStack.length > 0; },
    undo() {}, redo() {}, clearHistory() {}, requestRender() {},
  };
  const cm = { cameras: new Map([['cam_main', cam]]), getCamera: (id) => cm.cameras.get(id), listCameras: () => [], frameSelection() {} };
  const engine = { camera: cam, transformControls: { object: null, detach() {} }, markShadowDirty() {}, requestRender() {}, focusOnObject() {} };
  return { app: { sceneManager: sm, engine, cameraManager: cm, currentShadingMode: 'solid' }, scene, sm, engine };
}

function callEdgeMcp(name, args) {
  const sent = [];
  const fakeEnv = {
    BRIDGE_HUB: {
      getByName() {
        return {
          async fetch(req) {
            const payload = await req.json();
            sent.push(payload);
            return Response.json({ ok: true, data: { mocked: true, payload } });
          },
        };
      },
    },
  };
  const req = new Request('https://edge.test/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-studio-token': 'tok' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  });
  return handleMcpEndpoint(req, fakeEnv, new URL(req.url)).then(async (res) => ({ status: res.status, json: await res.json(), sent }));
}

await probe('RED-01 AUD-AGT-01 studio_camera_frame & agent.camera.frame([], {})', async () => {
  const edge = await callEdgeMcp('studio_camera_frame', { agent_id: 'cam_1' });
  const arg1 = edge.sent[0]?.args?.[1];
  assert.ok(!Array.isArray(arg1) || arg1.length > 0, `Edge MCP sent raw empty array [] for targetId: ${JSON.stringify(edge.sent[0])}`);
});

await probe('RED-02 AUD-AGT-02 studio_animation_control(play, Walk) missing agent_id', async () => {
  const edge = await callEdgeMcp('studio_animation_control', { action: 'play', clip: 'Walk' });
  const args = edge.sent[0]?.args || [];
  assert.notEqual(args[0], 'Walk', `Edge MCP pushed clip "Walk" into arg 0 (agentId): ${JSON.stringify(args)}`);
});

await probe('RED-03 AUD-AGT-03 studio_uv_unwrap(cube) calls uv.unwrap, not uv.project', async () => {
  const edge = await callEdgeMcp('studio_uv_unwrap', { agent_id: 'obj_1', method: 'cube' });
  assert.equal(edge.sent[0]?.method, 'uv.unwrap', `Expected uv.unwrap, got ${edge.sent[0]?.method}`);
});

await probe('RED-04 AUD-AGT-04 gold.colorLinear <= 1.0 & baseColor override clears stale colorLinear', () => {
  const arch = JSON.parse(fs.readFileSync(path.join(ROOT, '.agents/skills/hunger-surface-pbr/references/pbr-archetypes.json'), 'utf8'));
  const gold = arch.materials.gold.colorLinear;
  assert.ok(gold.every((c) => c <= 1.0), `gold.colorLinear exceeds 1.0: ${JSON.stringify(gold)}`);
  const pyOut = execFileSync(PY, ['-c', 'import json, studio_mcp; print(json.dumps(studio_mcp._resolve_archetype("gold", None, {"baseColor": "#ff0000"})))'], { cwd: ROOT, encoding: 'utf8' });
  const spec = JSON.parse(pyOut);
  assert.equal(spec.colorLinear, undefined, 'Override baseColor should clear stale archetype colorLinear');
  const cal = calibratePBR({ baseColor: '#ff0000', colorLinear: [1.0, 0.773, 0.307] });
  assert.ok(cal.normalized?.colorLinear?.[1] < 0.05 || cal.spec?.colorLinear?.[1] < 0.05, 'baseColor override must win over stale colorLinear');
});

await probe('RED-05 AUD-AGT-05 export_model removes fake draco & agent.export.glb accepts meshopt', async () => {
  const edge = await callEdgeMcp('tools_list_check', {}).catch(() => null);
  void edge;
  const mcpSrc = fs.readFileSync(path.join(ROOT, 'cloudflare/mcp-endpoint.js'), 'utf8');
  assert.ok(!mcpSrc.includes('none, meshopt, draco, webp'), 'mcp-endpoint.js must not advertise unsupported draco/webp');
  const pySrc = fs.readFileSync(path.join(ROOT, 'studio_mcp.py'), 'utf8');
  assert.ok(pySrc.includes('rawBytes'), 'studio_mcp.py must read stats.rawBytes');
});

await probe('RED-06 AUD-AGT-07 & AUD-HYG-06 keepScene:true + setColor(name/group)', async () => {
  const { app, scene, sm, engine } = makeFakeApp();
  const studio = new RapidStudio({ scene, sceneManager: sm, engine, THREE });
  const box = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial({ color: 0xffffff }));
  box.name = 'MyCube';
  sm.addObject(box);
  studio.setColor('MyCube', '#ff0000');
  assert.equal(box.material.color.getHex(), 0xff0000, 'setColor("MyCube") must resolve name and recolor');
  const rapidSrc = fs.readFileSync(path.join(ROOT, 'js/scripting/rapid-api.js'), 'utf8');
  assert.ok(!rapidSrc.includes('if (resolvedOptions?.clearScene !== false) this.clearScene();'), 'loadHumanWithAnimation ignores keepScene:true');
});

await probe('RED-07 AUD-AGT-09 bridge-do.js preserves timeoutMs & <=120s and server.py separates /api/agent/call deadline', async () => {
  let sentPayload = null;
  const hub = new StudioBridgeHub({ blockConcurrencyWhile() {} }, { STUDIO_BRIDGE_TOKEN: 'tok_test' });
  const fakeWs = {
    readyState: 1,
    send(raw) {
      sentPayload = JSON.parse(raw);
      const pending = hub.pending.get(String(sentPayload.id));
      if (pending) {
        clearTimeout(pending.timer);
        hub.pending.delete(String(sentPayload.id));
        pending.resolve({ id: sentPayload.id, ok: true });
      }
    },
  };
  hub.sockets.add(fakeWs);
  const url = new URL('https://bridge.internal/command?session=default&token=tok_test');
  await hub._handleCommand(new Request(url, {
    method: 'POST',
    body: JSON.stringify({ action: 'agent', method: 'render.pathtrace', args: [], timeoutMs: 95000 }),
  }), url);
  assert.equal(sentPayload?.timeoutMs, 95000, `bridge-do.js stripped/altered timeoutMs: got ${sentPayload?.timeoutMs}`);
});

await probe('RED-08 AUD-AGT-06/13 CommandRegistry readOnly guard & no clear/privileged bypass', async () => {
  await withDomStubs(async () => {
    const bridge = Object.create(StudioBridge.prototype);
    let cleared = false;
    globalThis.window.studio = { clearScene: () => { cleared = true; } };
    const clearRes = await bridge.handleRequest({ action: 'clear' });
    assert.equal(cleared, false, 'Unconfirmed /api/clear must not wipe scene without confirm');
    assert.equal(clearRes.success, false);
    const privRes = await bridge.handleRequest({ action: 'execute', privileged: true, code: 'return 1 + 1;' });
    assert.equal(privRes.success, false, 'Remote privileged execution must be disabled');
  });

  const reg = new CommandRegistry();
  reg.registerTool({
    id: 'scene.readonlyProbe',
    readOnly: true,
    handler: (_args, execCtx) => { execCtx?.assertWritable?.(); return { ok: true }; },
  });
  await assert.rejects(
    async () => reg.invokeTool('__internal.unlisted', [], {}),
    (err) => err?.code === 'E_PERMISSION' && /allowlist|public/i.test(err?.message || ''),
    'CommandRegistry lacks public allowlist E_PERMISSION error code'
  );
});

await probe('RED-09 AUD-AGT-08/11 & AUD-HYG-01 AgentToolBridge undo, motapis removal & native Anthropic', async () => {
  await withDomStubs(async () => {
    const { app } = makeFakeApp();
    const { createAgent } = await import('../../js/agent/agent-api.js');
    const agent = await createAgent(app);
    const ex = createAgentExecutor(agent);
    const res = await ex.execute({ tool: 'undo', args: [] });
    assert.notEqual(res.error?.code, 'E_NOT_IMPLEMENTED', 'executor undo must not return E_NOT_IMPLEMENTED');
  });
  const cfg = fs.readFileSync(path.join(ROOT, 'cloudflare.config.ts'), 'utf8');
  assert.ok(!/motapis|gpt-6-astra/i.test(cfg), 'cloudflare.config.ts still contains motapis/fake model');
  const bff = fs.readFileSync(path.join(ROOT, 'cloudflare/cloud-bff.js'), 'utf8');
  assert.ok(bff.includes('api.anthropic.com'), 'cloud-bff.js missing native Anthropic adapter');
});

await probe('RED-10 AUD-AGT-10 Skill capability parity & domain-evals budget match', () => {
  const camSkill = fs.readFileSync(path.join(ROOT, '.agents/skills/hunger-camera-look/SKILL.md'), 'utf8');
  assert.ok(!/False Color[\s\S]{0,80}not exist|E_UNSUPPORTED/i.test(camSkill), 'hunger-camera-look still marks False Color missing');
  const evals = JSON.parse(fs.readFileSync(path.join(ROOT, '.agents/skills/hunger-orchestrator/evals/domain-evals.json'), 'utf8'));
  const prodEvalTris = evals.domains?.product?.maxRenderedTris ?? evals.product?.maxRenderedTris;
  assert.equal(prodEvalTris, SCENE_BUDGET_TIERS.product.maxRenderedTris, 'domain-evals product tris mismatch with scene-budget.js');
});

await probe('RED-11 TxManager Late-Mutation Guard blocks async callback after rollback', async () => {
  const { sm, scene } = makeFakeApp();
  const mesh = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial());
  sm.addObject(mesh);
  const ctx = { sceneManager: sm, engine: { transformControls: { object: null, detach() {} } }, log: new LogBuffer(), events: new EventBus() };
  const tx = new TxManager(ctx);
  tx.install();
  const t = tx.begin('late_guard', { deep: false });
  const guard = tx.createMutationGuard ? tx.createMutationGuard(t.txId) : null;
  assert.ok(guard, 'TxManager must expose mutation/cancellation guard before commit');
  tx.rollback(t.txId);
  await Promise.resolve().then(() => { if (!guard.revoked) mesh.position.y = 99; });
  assert.equal(mesh.position.y, 0, 'Late callback mutated scene after rollback');
  mesh.geometry.dispose();
  mesh.material.dispose();
});

const unexpectedPasses = results.filter((r) => r.status !== 'RED');
const redCount = results.filter((r) => r.status === 'RED').length;
console.log(`\nSUMMARY: ${redCount}/${results.length} RED probes failed as expected on baseline cd02ae6`);
if (unexpectedPasses.length > 0 || redCount !== results.length) {
  console.error('ERROR: Expected all RED probes to fail on baseline!');
  process.exit(1);
}
// Exit non-zero so CI/callers clearly see RED suite fails before Track 4.1+ fixes
process.exit(1);

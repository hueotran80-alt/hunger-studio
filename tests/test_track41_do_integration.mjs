/**
 * Track 4.1.5 Real Integration Gate:
 * Bundles cloudflare/worker.js with esbuild, boots real workerd Miniflare StudioBridgeHub SQLite DO,
 * connects a real WebSocket running StudioBridge + CommandRegistry + AgentAPI + TxManager,
 * and verifies real end-to-end HTTP /mcp & /api/* semantics (ZERO mocked DO).
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as THREE from 'three';
import { build as esbuild } from 'esbuild';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';

import { CommandRegistry } from '../js/core/command-registry.js';
import { StudioBridge } from '../js/core/studio-bridge.js';
import { createAgent } from '../js/agent/agent-api.js';
import { AgentUI } from '../js/agent/agent-ui.js';
import { MCP_CATALOG } from '../js/agent/mcp-catalog.js';
import { syncAgentToolsToRegistry } from '../js/agent/agent-registry-sync.js';
import { ROOT, withDomStubs, makeSceneFixture } from './track4/test_helpers.mjs';

const TEST_TOKEN = 'tok_real_do_bridge_415';

export async function bootRealWorkerDO({ token = TEST_TOKEN, mutateSource = null } = {}) {
  const plugins = [];
  if (typeof mutateSource === 'function') {
    plugins.push({
      name: 'wbs-test-mutate',
      setup(build) {
        build.onLoad({ filter: /\.js$/ }, (args) => {
          const orig = fs.readFileSync(args.path, 'utf8');
          const next = mutateSource(args.path, orig);
          if (typeof next === 'string' && next !== orig) {
            return { contents: next, loader: 'js' };
          }
          return null;
        });
      },
    });
  }
  const bundled = await esbuild({
    entryPoints: [path.join(ROOT, 'cloudflare/worker.js')],
    bundle: true,
    format: 'esm',
    platform: 'browser',
    target: 'es2022',
    write: false,
    external: ['cloudflare:*'],
    plugins,
  });
  const mf = new Miniflare(convertV4MiniflareOptions({
    modules: true,
    compatibilityDate: '2026-11-26',
    script: bundled.outputFiles[0].text,
    durableObjects: {
      BRIDGE_HUB: { className: 'StudioBridgeHub', useSQLite: true },
    },
    bindings: {
      STUDIO_BRIDGE_TOKEN: token,
      STUDIO_ENV: 'staging',
    },
  }));
  const readyUrl = await mf.ready;
  const baseUrl = readyUrl.href.replace(/\/$/, '');
  const wsBaseUrl = baseUrl.replace(/^http/, 'ws');
  return { mf, baseUrl, wsBaseUrl, async close() { await mf.dispose(); } };
}

async function mcpRpc(baseUrl, method, params = {}, { session = 's415', token = TEST_TOKEN } = {}) {
  const res = await fetch(`${baseUrl}/mcp?session=${encodeURIComponent(session)}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  return { status: res.status, json: await res.json() };
}

function parseMcpText(rpcRes) {
  const text = rpcRes.json?.result?.content?.[0]?.text || '';
  try { return JSON.parse(text); } catch { return { rawText: text }; }
}

async function connectBrowserBridgeSocket({ wsBaseUrl, session = 's415', token = TEST_TOKEN, onReq = null } = {}) {
  const fx = makeSceneFixture();
  const cube = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial({ color: 0x3366ff }));
  cube.name = 'IntegrationCube';
  fx.sm.addObject(cube);

  const agent = await createAgent(fx.app);
  const reg = new CommandRegistry({ sceneManager: fx.sm, txManager: agent._tx, agent });
  await syncAgentToolsToRegistry({ commandRegistry: reg, sceneManager: fx.sm, agent });

  let finishSlow = null;
  let lateError = null;
  reg.registerTool({
    id: 'test.readOnlyMutator',
    public: true,
    readOnly: true,
    handler: () => { cube.position.x = 77; return 'bad_write'; },
  }, { trustedReadOnly: true });
  reg.registerTool({
    id: 'test.slowWrite',
    public: true,
    readOnly: false,
    handler: async (_args, execCtx) => {
      agent._tx.begin('slow_do_op', { txMode: 'deep', signal: execCtx.signal, ownerToken: execCtx.ownerToken });
      cube.position.y = 42;
      cube.geometry.attributes.position.array[0] = 88;
      return new Promise((resolve) => {
        finishSlow = () => {
          try { execCtx.guard(() => { cube.position.y = 999; }); } catch (e) { lateError = e; }
          resolve({ ok: true });
        };
      });
    },
  });
  reg.registerTool({
    id: 'test.fastCommit',
    public: true,
    readOnly: false,
    handler: () => {
      const t = agent._tx.begin('fast_b', { txMode: 'shallow' });
      cube.position.y = 7;
      agent._tx.commit(t.txId);
      return { ok: true, y: 7 };
    },
  });
  reg.registerTool({
    id: 'test.ping',
    public: true,
    readOnly: true,
    maxTimeoutMs: 120000,
    handler: () => ({ pong: true }),
  }, { trustedReadOnly: true });
  reg.registerTool({
    id: 'test.slowHold',
    public: true,
    readOnly: false,
    handler: () => new Promise((r) => setTimeout(() => r({ ok: true }), 5000)),
  });

  globalThis.window.app = fx.app;
  globalThis.window.sceneManager = fx.sm;
  globalThis.window.commandRegistry = reg;
  globalThis.window.agent = agent;
  globalThis.window.txManager = agent._tx;
  globalThis.window.studio = { clearScene() { fx.sm.rootContainer.children.length = 0; } };

  const bridge = Object.create(StudioBridge.prototype);
  const ws = new WebSocket(`${wsBaseUrl}/api/bridge/ws?session=${encodeURIComponent(session)}&token=${encodeURIComponent(token)}`);
  await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('Real DO WS open timeout')), 5000);
    ws.addEventListener('open', () => { clearTimeout(t); resolve(); }, { once: true });
    ws.addEventListener('error', (e) => { clearTimeout(t); reject(e.error || new Error('WS error')); }, { once: true });
  });
  ws.addEventListener('message', async (ev) => {
    const req = JSON.parse(ev.data);
    if (req?.type === 'pong' || req?.type === 'registered') return;
    onReq?.(req);
    await bridge.handleSocketMessage(ws, ev.data);
  });

  return {
    fx, cube, agent, reg, bridge, ws,
    triggerLateSlow: () => finishSlow?.(),
    getLateError: () => lateError,
    async close() {
      bridge.cancelAllRequests('test_teardown');
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) ws.close();
    },
  };
}

const isEntry = import.meta.url === pathToFileURL(process.argv[1]).href;
if (isEntry) {
  let passed = 0;
  async function test(name, fn) {
    try {
      await fn();
      console.log(`ok   ${name}`);
      passed++;
    } catch (err) {
      console.error(`FAIL ${name}\n${err?.stack || err}`);
      process.exitCode = 1;
    }
  }

  await withDomStubs(async () => {
    const env = await bootRealWorkerDO();
    const seenReqs = [];
    let client = await connectBrowserBridgeSocket({ wsBaseUrl: env.wsBaseUrl, onReq: (r) => seenReqs.push(r) });
    try {
      await test('Real workerd DO + WS: initialize & tools/list serve exact 43 shared tools', async () => {
        const init = await mcpRpc(env.baseUrl, 'initialize', {});
        assert.equal(init.status, 200);
        assert.equal(init.json.result.serverInfo.name, 'hunger-3d-studio');
        const list = await mcpRpc(env.baseUrl, 'tools/list', {});
        assert.equal(list.json.result.tools.length, 43);
        assert.deepEqual(list.json.result.tools.map((t) => t.name), MCP_CATALOG.map((t) => t.name));
      });

      await test('Real DO + WS: readOnly mutator blocked, invalid arg rejected, privileged execution 403', async () => {
        const ro = await mcpRpc(env.baseUrl, 'tools/call', { name: 'studio_agent_call', arguments: { method: 'test.readOnlyMutator', args: [] } });
        assert.equal(ro.json.result.isError, true);
        assert.equal(parseMcpText(ro).error.code, 'E_PERMISSION');
        assert.equal(client.cube.position.x, 0, 'readOnly mutation must stay reverted');

        const deny = await mcpRpc(env.baseUrl, 'tools/call', { name: 'studio_agent_call', arguments: { method: 'scene.get', args: [] } });
        assert.equal(parseMcpText(deny).error.code, 'E_PERMISSION');

        const inv = await mcpRpc(env.baseUrl, 'tools/call', { name: 'studio_agent_call', arguments: { method: 'scene.rename', args: ['obj_1'] } });
        assert.equal(parseMcpText(inv).error.code, 'E_INVALID_ARG');

        const privRes = await fetch(`${env.baseUrl}/api/execute?session=s415`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-studio-token': TEST_TOKEN },
          body: JSON.stringify({ code: 'return 1+1;', privileged: true }),
        });
        assert.equal(privRes.status, 403);
        const privJson = await privRes.json();
        assert.equal(privJson.error.code, 'E_PERMISSION');
      });

      await test('Real DO + WS: clear decline keeps cube; clear confirm (with UI allow) clears & undo restores it', async () => {
        const prevConfirm = AgentUI.prototype.confirm;
        let decision = false;
        let prompts = 0;
        AgentUI.prototype.confirm = async () => {
          prompts += 1;
          return decision;
        };
        try {
          const declined = await mcpRpc(env.baseUrl, 'tools/call', { name: 'studio_clear_scene', arguments: {} });
          assert.equal(declined.json.result.isError, true);
          assert.equal(client.fx.sm.rootContainer.children.length, 1);

          decision = false;
          const uiDeclined = await mcpRpc(env.baseUrl, 'tools/call', { name: 'studio_clear_scene', arguments: { confirm: true } });
          assert.equal(uiDeclined.json.result.isError, true);
          assert.equal(prompts, 1, 'confirm:true must still require real user approval');
          assert.equal(client.fx.sm.rootContainer.children.length, 1);

          decision = true;
          const confirmed = await mcpRpc(env.baseUrl, 'tools/call', { name: 'studio_clear_scene', arguments: { confirm: true } });
          assert.notEqual(confirmed.json.result.isError, true);
          assert.equal(prompts, 2);
          assert.equal(client.fx.sm.rootContainer.children.length, 0);

          const undone = await mcpRpc(env.baseUrl, 'tools/call', { name: 'studio_history_jump', arguments: { action: 'undo' } });
          assert.notEqual(undone.json.result.isError, true);
          assert.equal(client.fx.sm.rootContainer.children.length, 1, 'undo must restore cleared scene object');
        } finally {
          AgentUI.prototype.confirm = prevConfirm;
        }
      });

      await test('Real DO + WS: heavy deadlines preserved <= 120000ms & timeout cancel triggers auto-rollback + guard', async () => {
        seenReqs.length = 0;
        const r95 = await fetch(`${env.baseUrl}/api/agent/call?session=s415`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-studio-token': TEST_TOKEN },
          body: JSON.stringify({ method: 'test.ping', args: [], timeoutMs: 95000 }),
        });
        assert.equal(r95.status, 200);
        const m95 = seenReqs.at(-1);
        assert.ok((m95.remainingMs ?? m95.timeoutMs) >= 90000 && (m95.remainingMs ?? m95.timeoutMs) <= 95000);

        await fetch(`${env.baseUrl}/api/agent/call?session=s415`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-studio-token': TEST_TOKEN },
          body: JSON.stringify({ method: 'test.ping', args: [], timeoutMs: 999999 }),
        });
        const mClamp = seenReqs.at(-1);
        assert.ok((mClamp.remainingMs ?? mClamp.timeoutMs) > 110000 && (mClamp.remainingMs ?? mClamp.timeoutMs) <= 120000);

        // Timeout cancel frame + auto-rollback + follow-up B + late callback A blocked
        const rA = await fetch(`${env.baseUrl}/api/agent/call?session=s415`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-studio-token': TEST_TOKEN },
          body: JSON.stringify({ method: 'test.slowWrite', args: [], timeoutMs: 1050 }),
        });
        const jsonA = await rA.json();
        assert.equal(jsonA.ok, false);
        await new Promise((r) => setTimeout(r, 60)); // allow WS cancel frame delivery
        assert.equal(client.cube.position.y, 0, 'System must auto-rollback mesh position after cancel/timeout');
        assert.equal(client.cube.geometry.attributes.position.array[0], 0.5, 'System must auto-rollback geometry buffer');

        const rB = await mcpRpc(env.baseUrl, 'tools/call', { name: 'studio_agent_call', arguments: { method: 'test.fastCommit', args: [] } });
        assert.notEqual(rB.json.result.isError, true);
        assert.equal(client.cube.position.y, 7);

        client.triggerLateSlow();
        await new Promise((r) => setTimeout(r, 20));
        assert.equal(client.cube.position.y, 7, 'Late callback A must not overwrite B');
        assert.ok(client.getLateError()?.code === 'E_TIMEOUT' || client.getLateError()?.code === 'E_CANCELLED');
      });

      await test('Real DO + WS: disconnect mid-flight returns E_DISCONNECTED immediately & reconnect works', async () => {
        const t0 = performance.now();
        const inflightP = fetch(`${env.baseUrl}/api/agent/call?session=s415`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-studio-token': TEST_TOKEN },
          body: JSON.stringify({ method: 'test.slowHold', args: [], timeoutMs: 30000 }),
        });
        await new Promise((r) => setTimeout(r, 80));
        await client.close();
        const inflightRes = await inflightP;
        const elapsed = performance.now() - t0;
        const json = await inflightRes.json();
        assert.equal(json.ok, false);
        assert.equal(json.error?.code, 'E_DISCONNECTED');
        assert.ok(elapsed < 3000, `Disconnect should fail fast, took ${elapsed}ms`);

        client = await connectBrowserBridgeSocket({ wsBaseUrl: env.wsBaseUrl, onReq: (r) => seenReqs.push(r) });
        const reconnectOk = await mcpRpc(env.baseUrl, 'tools/call', { name: 'studio_camera_list', arguments: {} });
        assert.notEqual(reconnectOk.json.result.isError, true);
      });

      await test('Real DO + WS: concurrent conflicting writes fail fast with E_TX_CONFLICT and keep scene clean', async () => {
        const resSlowP = fetch(`${env.baseUrl}/api/agent/call?session=s415`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-studio-token': TEST_TOKEN },
          body: JSON.stringify({ method: 'test.slowWrite', args: [], timeoutMs: 1200 }),
        });
        try {
          await new Promise((r) => setTimeout(r, 40));
          const clash = await mcpRpc(env.baseUrl, 'tools/call', {
            name: 'studio_agent_call',
            arguments: { method: 'tx.begin', args: ['overlapping_tx'] },
          });
          assert.equal(clash.json.result.isError, true);
          assert.equal(parseMcpText(clash).error.code, 'E_TX_CONFLICT');
        } finally {
          const slowRes = await resSlowP.catch(() => null);
          if (slowRes) assert.equal((await slowRes.json()).ok, false);
          await new Promise((r) => setTimeout(r, 40));
        }
        assert.equal(client.agent._tx.open, false, 'Scene transaction lock must stay clean after timeout rollback');
      });

      console.log(`\nALL ${passed} REAL WORKERD DO + WS INTEGRATION CHECKS PASSED`);
    } finally {
      await client?.close();
      await env.close();
    }
  });
}

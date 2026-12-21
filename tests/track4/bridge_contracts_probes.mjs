/**
 * Shared contract probes for Track 4.6.1 (AUD-AGT-13 zero-bypass, O(1) get_scene,
 * legacy ID round-trip & locked selection integrity, DPR/scale screenshot parity,
 * and bridge policy/lifecycle enforcement).
 * Reused by both tests/test_track461_bridge_contracts.mjs and tests/test_track461_mutation_gate.mjs.
 */
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import * as THREE from 'three';

import { CommandRegistry } from '../../js/core/command-registry.js';
import { SceneManager } from '../../js/core/scene-manager.js';
import { StudioBridge } from '../../js/core/studio-bridge.js';
import { createAgent } from '../../js/agent/agent-api.js';
import { AgentUI } from '../../js/agent/agent-ui.js';
import { syncAgentToolsToRegistry } from '../../js/agent/agent-registry-sync.js';
import { withDomStubs, makeSceneFixture } from './test_helpers.mjs';

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c ^= buf[i];
    for (let k = 0; k < 8; k += 1) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const t = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([t, data])), 0);
  return Buffer.concat([len, t, data, crc]);
}

export function encodeRgbaPng(width, height, rgba) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * (width * 4 + 1);
    raw[rowStart] = 0;
    rgba.copy(raw, rowStart + 1, y * width * 4, (y + 1) * width * 4);
  }
  const idat = zlib.deflateSync(raw);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

export function decodePngHeaderAndPixels(dataUrl) {
  const b64 = String(dataUrl || '').includes(',') ? String(dataUrl).split(',', 2)[1] : String(dataUrl || '');
  const buf = Buffer.from(b64, 'base64');
  assert.ok(buf.length >= 33, `PNG too small (${buf.length} bytes)`);
  assert.deepEqual([...buf.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 'Invalid PNG signature');
  assert.equal(buf.toString('ascii', 12, 16), 'IHDR', 'Missing PNG IHDR chunk');
  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);
  const idatChunks = [];
  let offset = 8;
  while (offset + 8 <= buf.length) {
    const len = buf.readUInt32BE(offset);
    const type = buf.toString('ascii', offset + 4, offset + 8);
    if (type === 'IDAT') idatChunks.push(buf.subarray(offset + 8, offset + 8 + len));
    offset += 12 + len;
    if (type === 'IEND') break;
  }
  const inflated = idatChunks.length ? zlib.inflateSync(Buffer.concat(idatChunks)) : Buffer.alloc(0);
  return { width, height, bytes: buf.length, inflated };
}

function attachSyntheticRenderer(fx, { clientWidth = 320, clientHeight = 200, dpr = 1 } = {}) {
  const backingW = Math.round(clientWidth * dpr);
  const backingH = Math.round(clientHeight * dpr);
  const srcRgba = Buffer.alloc(backingW * backingH * 4);
  for (let y = 0; y < backingH; y += 1) {
    for (let x = 0; x < backingW; x += 1) {
      const i = (y * backingW + x) * 4;
      srcRgba[i] = Math.round((x / Math.max(1, backingW - 1)) * 240);
      srcRgba[i + 1] = Math.round((y / Math.max(1, backingH - 1)) * 200);
      srcRgba[i + 2] = ((x + y) % 32) < 16 ? 40 : 210;
      srcRgba[i + 3] = 255;
    }
  }
  const domCanvas = {
    width: backingW,
    height: backingH,
    clientWidth,
    clientHeight,
    _rgba: srcRgba,
  };
  let renderCalls = 0;
  let pixelRatio = dpr;
  fx.engine.scene = fx.scene;
  fx.engine.renderer = {
    domElement: domCanvas,
    autoClear: false,
    clear() {},
    setRenderTarget() {},
    getPixelRatio: () => pixelRatio,
    setPixelRatio(r) { pixelRatio = r; },
    render() { renderCalls += 1; },
  };
  const prevCreate = globalThis.document.createElement;
  globalThis.document.createElement = (tag) => {
    if (tag !== 'canvas') return prevCreate(tag);
    const outCanvas = {
      width: 0,
      height: 0,
      _rgba: null,
      getContext() {
        return {
          drawImage(src, _dx, _dy, dw, dh) {
            const w = dw || outCanvas.width;
            const h = dh || outCanvas.height;
            const rgba = Buffer.alloc(w * h * 4);
            for (let y = 0; y < h; y += 1) {
              const sy = Math.min(src.height - 1, Math.floor((y / h) * src.height));
              for (let x = 0; x < w; x += 1) {
                const sx = Math.min(src.width - 1, Math.floor((x / w) * src.width));
                const si = (sy * src.width + sx) * 4;
                const di = (y * w + x) * 4;
                rgba[di] = src._rgba[si];
                rgba[di + 1] = src._rgba[si + 1];
                rgba[di + 2] = src._rgba[si + 2];
                rgba[di + 3] = src._rgba[si + 3];
              }
            }
            outCanvas._rgba = rgba;
          },
        };
      },
      toDataURL() {
        const png = encodeRgbaPng(outCanvas.width, outCanvas.height, outCanvas._rgba || Buffer.alloc(outCanvas.width * outCanvas.height * 4));
        return `data:image/png;base64,${png.toString('base64')}`;
      },
    };
    return outCanvas;
  };
  return { getRenderCalls: () => renderCalls };
}

async function createBridgeHarness({ dpr = 1, clientWidth = 320, clientHeight = 200, realSceneManager = false, deps = {} } = {}) {
  const ActiveBridge = deps.StudioBridge || StudioBridge;
  const activeCreateAgent = deps.createAgent || createAgent;
  const fx = makeSceneFixture();
  if (realSceneManager) {
    const sm = new SceneManager(fx.scene);
    fx.sm = sm;
    fx.rootContainer = sm.rootContainer;
    fx.app.sceneManager = sm;
    fx.ctx.sceneManager = sm;
  } else {
    const origSetSel = fx.sm.setSelection.bind(fx.sm);
    fx.sm.setSelection = (list, active = undefined) => {
      const filtered = (list || []).filter((o) => o && !o.userData?.locked && o.userData?.selectable !== false);
      origSetSel(filtered);
      if (active === null || fx.sm.selectedObjects.has(active)) fx.sm.activeObject = active;
    };
  }
  let directSelectCalls = 0;
  const origSelect = fx.sm.select ? fx.sm.select.bind(fx.sm) : null;
  fx.sm.select = (objOrId, multi = false) => {
    directSelectCalls += 1;
    if (origSelect) return origSelect(objOrId, multi);
    const o = objOrId instanceof THREE.Object3D ? objOrId : fx.sm.resolveObject(objOrId);
    if (!o || o.userData?.locked || o.userData?.selectable === false) return;
    fx.sm.setSelection([o]);
  };
  const renderProbe = attachSyntheticRenderer(fx, { clientWidth, clientHeight, dpr });
  const agent = await activeCreateAgent(fx.app);
  const reg = new CommandRegistry({ sceneManager: fx.sm, txManager: agent._tx, agent });
  await syncAgentToolsToRegistry({ commandRegistry: reg, sceneManager: fx.sm, agent });

  let exporterCalls = 0;
  globalThis.window.app = fx.app;
  globalThis.window.engine = fx.engine;
  globalThis.window.sceneManager = fx.sm;
  globalThis.window.agent = agent;
  globalThis.window.txManager = agent._tx;
  globalThis.window.commandRegistry = reg;
  globalThis.window.exporter = {
    async captureViewport() {
      exporterCalls += 1;
      throw new Error('BYPASS_DETECTED: window.exporter.captureViewport must not be called by StudioBridge');
    },
    async captureRenderPNG() {
      exporterCalls += 1;
      throw new Error('BYPASS_DETECTED: window.exporter.captureRenderPNG must not be called by StudioBridge');
    },
  };

  const bridge = Object.create(ActiveBridge.prototype);
  return {
    fx,
    agent,
    reg,
    bridge,
    renderProbe,
    getDirectSelectCalls: () => directSelectCalls,
    getExporterCalls: () => exporterCalls,
  };
}

/** Shared probe for M-461-01, M-461-02, M-461-03: missing CommandRegistry must fail closed with 0 bypass. */
export async function probeFailClosedWithoutRegistry(action, deps = {}) {
  await withDomStubs(async () => {
    const h = await createBridgeHarness({ deps });
    const box = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial({ color: 0x336699 }));
    box.name = 'GuardBox';
    box.userData.id = 'legacy_guard_box';
    h.fx.sm.addObject(box);

    delete globalThis.window.commandRegistry;

    const req = action === 'select'
      ? { action: 'select', name: 'GuardBox', requestId: `no_reg_${action}` }
      : { action, requestId: `no_reg_${action}` };
    const res = await h.bridge.handleRequest(req);
    assert.equal(res.success, false, `${action} must fail closed when CommandRegistry is unavailable`);
    const code = res.code || res.error?.code;
    assert.equal(code, 'E_DISABLED', `${action} without CommandRegistry must return E_DISABLED, got ${JSON.stringify(res)}`);
    assert.equal(h.getDirectSelectCalls(), 0, 'sm.select must never be bypassed');
    assert.equal(h.getExporterCalls(), 0, 'window.exporter must never be bypassed');
    assert.equal(h.fx.sm.getSelectedObjects().length, 0, 'Selection must remain untouched on E_DISABLED');
  });
}

/** Shared probe for M-461-05: unconfirmed clear must be rejected without touching scene. */
export async function probeUnconfirmedClearBlocked(deps = {}) {
  await withDomStubs(async () => {
    const h = await createBridgeHarness({ deps });
    const box = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial());
    box.name = 'KeepBox';
    h.fx.sm.addObject(box);

    const prevConfirm = AgentUI.prototype.confirm;
    AgentUI.prototype.confirm = async () => true;
    try {
      const res = await h.bridge.handleRequest({ action: 'clear', confirm: false, requestId: 'unconf_clear_1' });
      assert.equal(res.success, false, 'Unconfirmed clear must fail');
      assert.equal(res.error?.code, 'E_CONFIRM_REQUIRED', `Expected E_CONFIRM_REQUIRED, got ${JSON.stringify(res)}`);
      assert.equal(h.fx.sm.rootContainer.children.length, 1, 'Scene must remain intact after unconfirmed clear');
    } finally {
      AgentUI.prototype.confirm = prevConfirm;
    }
  });
}

/** Shared probe: get_scene O(1) invoke count for 300 and 1,000 objects, zero rate-limit failure, schema & hierarchy preserved. */
export async function probeGetSceneLargeScaleAndSchema(objectCount = 300) {
  await withDomStubs(async () => {
    const h = await createBridgeHarness();
    const sharedGeo = new THREE.BoxGeometry(1, 1, 1);
    const sharedMat = new THREE.MeshStandardMaterial({ color: 0x2288cc, roughness: 0.4, metalness: 0.2, wireframe: true });

    const parentGroup = new THREE.Group();
    parentGroup.name = 'HierarchyParent';
    parentGroup.userData.id = 'legacy_parent_0';
    h.fx.sm.addObject(parentGroup);

    const childMesh = new THREE.Mesh(sharedGeo, sharedMat);
    childMesh.name = 'HierarchyChild';
    childMesh.position.set(1.23456, 2, -3);
    childMesh.userData.id = 'legacy_child_1';
    h.fx.sm.addObject(childMesh, parentGroup);

    const inst = new THREE.InstancedMesh(sharedGeo, sharedMat, 5);
    inst.name = 'InstancedProp';
    inst.userData.id = 'legacy_inst_2';
    h.fx.sm.addObject(inst);

    for (let i = 3; i < objectCount; i += 1) {
      const m = new THREE.Mesh(sharedGeo, sharedMat);
      m.name = `BulkObj_${i}`;
      m.userData.id = `legacy_bulk_${i}`;
      h.fx.sm.addObject(m);
    }
    h.fx.sm.setSelection([childMesh]);

    let invokeCount = 0;
    const invokedIds = [];
    const origInvoke = h.reg.invokeTool.bind(h.reg);
    h.reg.invokeTool = async (id, args, ctx) => {
      invokeCount += 1;
      invokedIds.push(id);
      return origInvoke(id, args, ctx);
    };

    const t0 = performance.now();
    const res = await h.bridge.handleRequest({ action: 'get_scene', requestId: `get_scene_${objectCount}` });
    const elapsedMs = Math.round(performance.now() - t0);

    assert.equal(res.success, true, `get_scene(${objectCount}) failed: ${JSON.stringify(res)}`);
    assert.ok(invokeCount <= 2, `get_scene must invoke Registry O(1) times (<=2), got ${invokeCount}: ${invokedIds.join(', ')}`);
    assert.ok(invokedIds.includes('scene.tree'), 'get_scene must route through CommandRegistry scene.tree');
    assert.equal(res.scene.totalObjects, objectCount, `Expected ${objectCount} objects, got ${res.scene.totalObjects}`);
    assert.equal(res.scene.objects.length, objectCount);
    assert.equal(res.scene.activeObject, 'HierarchyChild');

    const childEntry = res.scene.objects.find((o) => o.name === 'HierarchyChild');
    assert.ok(childEntry, 'HierarchyChild missing from get_scene snapshot');
    assert.equal(childEntry.id, 'legacy_child_1', 'Legacy userData.id must be preserved');
    assert.equal(childEntry.parentId, 'legacy_parent_0', 'Hierarchy parentId must be preserved');
    assert.deepEqual(childEntry.position, [1.235, 2, -3]);
    assert.equal(childEntry.selected, true);
    assert.equal(childEntry.geometry.vertices, 24);
    assert.equal(childEntry.geometry.faces, 12);
    assert.equal(childEntry.material.color, '#2288cc');
    assert.equal(childEntry.material.roughness, 0.4);
    assert.equal(childEntry.material.metalness, 0.2);
    assert.equal(childEntry.material.wireframe, true);

    const instEntry = res.scene.objects.find((o) => o.name === 'InstancedProp');
    assert.equal(instEntry.geometry.type, 'InstancedMesh');
    assert.equal(instEntry.geometry.instances, 5);
    assert.ok(elapsedMs < 3000, `get_scene(${objectCount}) too slow (${elapsedMs}ms — possible O(N^2))`);
  });
}

/** Shared probe: legacy ID round-trip + name/uuid/agentId + locked/non-selectable/not-found/policy/tx conflict preserve selection. */
export async function probeSelectionIdentityAndLockedGuard(deps = {}) {
  await withDomStubs(async () => {
    const h = await createBridgeHarness({ realSceneManager: true, deps });
    const mk = (name, extra = {}) => {
      const m = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial());
      m.name = name;
      Object.assign(m.userData, extra);
      h.fx.sm.addObject(m, null, false, false);
      return m;
    };
    const objA = mk('AlphaBox');
    const objB = mk('BetaBox');
    const lockedObj = mk('LockedBox', { locked: true });
    const nonSelObj = mk('NonSelBox', { selectable: false });

    // Confirm real SceneManager userData.id differs from both Three.js uuid and agentId
    const agentIdB = objB.userData.agentId;
    const agentIdLocked = lockedObj.userData.agentId;
    const agentIdNonSel = nonSelObj.userData.agentId;
    assert.ok(objB.userData.id, 'Real SceneManager must assign userData.id');
    assert.notEqual(objB.userData.id, objB.uuid);
    assert.notEqual(objB.userData.id, agentIdB);

    // 1. Round-trip get_scene.id -> select + uuid + agentId + name
    const snap = await h.bridge.handleRequest({ action: 'get_scene', requestId: 'sel_snap_1' });
    assert.equal(snap.success, true);
    const betaSnap = snap.scene.objects.find((o) => o.name === 'BetaBox');
    assert.equal(betaSnap.id, objB.userData.id);

    let invokeSelectCount = 0;
    const origInvoke = h.reg.invokeTool.bind(h.reg);
    h.reg.invokeTool = async (id, args, ctx) => {
      if (id === 'scene.select') invokeSelectCount += 1;
      return origInvoke(id, args, ctx);
    };

    for (const [label, query, target] of [
      ['legacyId', betaSnap.id, objB],
      ['uuid', objA.uuid, objA],
      ['agentId', agentIdB, objB],
      ['name', 'AlphaBox', objA],
    ]) {
      const r = await h.bridge.handleRequest({ action: 'select', name: query, requestId: `sel_${label}` });
      assert.equal(r.success, true, `select by ${label} (${query}) failed: ${JSON.stringify(r)}`);
      assert.equal(r.selected, target.name);
      assert.deepEqual(h.fx.sm.getSelectedObjects(), [target], `Selection mismatch for ${label}`);
    }
    assert.equal(invokeSelectCount, 4, 'Every bridge select must invoke CommandRegistry scene.select');
    assert.equal(h.getDirectSelectCalls(), 0, 'sm.select must never be called directly');

    // Current selection is objA. Now prove failed selections NEVER wipe objA!
    // 2a. Direct agent.scene.select([locked])
    const directLocked = await h.agent.scene.select([agentIdLocked]);
    assert.equal(directLocked.ok, false, 'agent.scene.select(locked) must fail');
    assert.equal(directLocked.error?.code, 'E_PERMISSION');
    assert.deepEqual(h.fx.sm.getSelectedObjects(), [objA], 'Prior selection objA must survive locked select');

    // 2b. Bridge select(locked)
    const bridgeLocked = await h.bridge.handleRequest({ action: 'select', name: lockedObj.userData.id, requestId: 'sel_locked' });
    assert.equal(bridgeLocked.success, false, 'Bridge select(locked) must fail');
    assert.deepEqual(h.fx.sm.getSelectedObjects(), [objA], 'Prior selection objA must survive bridge locked select');

    // 2c. Non-selectable object
    const directNonSel = await h.agent.scene.select([agentIdNonSel]);
    assert.equal(directNonSel.ok, false, 'agent.scene.select(non-selectable) must fail');
    assert.equal(directNonSel.error?.code, 'E_PERMISSION');
    assert.deepEqual(h.fx.sm.getSelectedObjects(), [objA], 'Prior selection objA must survive non-selectable select');

    // 2d. Not found
    const notFound = await h.bridge.handleRequest({ action: 'select', name: 'NoSuchObject', requestId: 'sel_missing' });
    assert.equal(notFound.success, false);
    assert.deepEqual(h.fx.sm.getSelectedObjects(), [objA], 'Prior selection objA must survive not-found select');

    // 2e. Policy denied (readOnly context)
    await assert.rejects(
      () => h.reg.invokeTool('scene.select', [[agentIdB]], { enforcePolicy: true, caller: 'copilot_agent', readOnly: true }),
      (e) => e?.code === 'E_PERMISSION',
    );
    assert.deepEqual(h.fx.sm.getSelectedObjects(), [objA], 'Prior selection objA must survive readOnly denial');

    // 2f. Foreign active transaction conflict
    const foreignTx = h.agent._tx.begin('foreign_tx', { txMode: 'shallow', sessionToken: 'other_session', ownerToken: 'other_owner', explicit: true });
    try {
      const txConflict = await h.bridge.handleRequest({ action: 'select', name: 'BetaBox', requestId: 'sel_tx_conflict' });
      assert.equal(txConflict.success, false);
      assert.equal(txConflict.code || txConflict.error?.code, 'E_TX_CONFLICT');
      assert.deepEqual(h.fx.sm.getSelectedObjects(), [objA], 'Prior selection objA must survive E_TX_CONFLICT');
    } finally {
      h.agent._tx.rollback(foreignTx.txId);
    }

    // 2g. Clearing selection explicitly with [] still works
    const cleared = await h.agent.scene.select([]);
    assert.equal(cleared.ok, true);
    assert.deepEqual(h.fx.sm.getSelectedObjects(), []);
  });
}

/** Shared probe: screenshot DPR 1 & DPR 2, scale 1 & scale 0.5 preserve clientWidth/clientHeight * scale and pixel content. */
export async function probeScreenshotDprAndScaleParity() {
  for (const dpr of [1, 2]) {
    for (const scale of [1, 0.5]) {
      await withDomStubs(async () => {
        const h = await createBridgeHarness({ dpr, clientWidth: 320, clientHeight: 200 });
        let invoked = 0;
        const origInvoke = h.reg.invokeTool.bind(h.reg);
        h.reg.invokeTool = async (id, args, ctx) => {
          if (id === 'observe.screenshot') invoked += 1;
          return origInvoke(id, args, ctx);
        };
        const res = await h.bridge.handleRequest({ action: 'screenshot', scale, requestId: `shot_${dpr}_${scale}` });
        assert.equal(res.success, true, `screenshot(dpr=${dpr}, scale=${scale}) failed: ${JSON.stringify(res)}`);
        assert.equal(invoked, 1, 'screenshot must route through CommandRegistry observe.screenshot');
        assert.equal(h.getExporterCalls(), 0, 'window.exporter must not be bypassed');

        const expectedW = Math.round(320 * scale);
        const expectedH = Math.round(200 * scale);
        assert.equal(res.width, expectedW, `dpr=${dpr} scale=${scale} width mismatch`);
        assert.equal(res.height, expectedH, `dpr=${dpr} scale=${scale} height mismatch`);

        const parsed = decodePngHeaderAndPixels(res.dataUrl);
        assert.equal(parsed.width, expectedW, `PNG IHDR width mismatch for dpr=${dpr} scale=${scale}`);
        assert.equal(parsed.height, expectedH, `PNG IHDR height mismatch for dpr=${dpr} scale=${scale}`);
        // Confirm real non-uniform pixel content (not blank white/black)
        const distinct = new Set();
        for (let i = 1; i < Math.min(parsed.inflated.length, 4000); i += 4) distinct.add(parsed.inflated[i]);
        assert.ok(distinct.size >= 8, `Screenshot PNG content appears blank/uniform (distinct R values=${distinct.size})`);
      });
    }
  }
}

/** Shared probe: timeout/cancellation on get_scene & screenshot cleans up active map and returns E_TIMEOUT. */
export async function probeLifecycleTimeoutOnLegacyActions() {
  await withDomStubs(async () => {
    const h = await createBridgeHarness();
    h.reg.registerTool({
      id: 'observe.screenshot',
      public: true,
      readOnly: true,
      txMode: 'none',
      handler: () => new Promise(() => {}),
    }, { replace: true, trustedReadOnly: true });

    const res = await h.bridge.handleRequest({ action: 'screenshot', timeoutMs: 40, requestId: 'shot_timeout_1' });
    assert.equal(res.success, false);
    const code = res.code || res.error?.code;
    assert.equal(code, 'E_TIMEOUT', `Expected E_TIMEOUT, got ${JSON.stringify(res)}`);
    assert.equal(h.bridge._activeRequests?.size || 0, 0, 'Active request map must clean up after timeout');
  });
}

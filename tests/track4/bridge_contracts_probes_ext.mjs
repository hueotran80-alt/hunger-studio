/**
 * Extended Track 4.6.1 probes:
 * - P1-01: Production WS wire serialization of 306 / 1,000 objects (no 200-cap truncation) & hierarchy >64 levels.
 * - P1-03: Fail-closed invalid/empty PNG screenshot + negative controls for solid/black/white visual outputs.
 * - P1-04: Real GLTFLoader + MeshoptDecoder rejects BIN-stripped GLB.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as THREE from 'three';

import { CommandRegistry } from '../../js/core/command-registry.js';
import { SceneManager } from '../../js/core/scene-manager.js';
import { StudioBridge, safeJsonSerialize } from '../../js/core/studio-bridge.js';
import { createAgent } from '../../js/agent/agent-api.js';
import { syncAgentToolsToRegistry } from '../../js/agent/agent-registry-sync.js';
import { ROOT, withDomStubs, makeSceneFixture } from './test_helpers.mjs';
import { encodeRgbaPng } from './bridge_contracts_probes.mjs';
import {
  decodePngRgbaNode,
  analyzeRgbaPixels,
  diffRgbaBuffers,
  assertViewportImageValid,
  assertPathtracePairValid,
  assertInspectSheetValid,
  parseAndVerifyGlbNode,
} from './visual_assertions.mjs';

async function setupRealBridge(deps = {}) {
  const ActiveBridge = deps.StudioBridge || StudioBridge;
  const activeCreateAgent = deps.createAgent || createAgent;
  const fx = makeSceneFixture();
  const cleanScene = new THREE.Scene();
  const sm = new SceneManager(cleanScene);
  fx.scene = cleanScene;
  fx.sm = sm;
  fx.rootContainer = sm.rootContainer;
  fx.app.sceneManager = sm;
  fx.ctx.sceneManager = sm;

  const agent = await activeCreateAgent(fx.app);
  const reg = new CommandRegistry({ sceneManager: sm, txManager: agent._tx, agent });
  await syncAgentToolsToRegistry({ commandRegistry: reg, sceneManager: sm, agent });

  globalThis.window.app = fx.app;
  globalThis.window.engine = fx.engine;
  globalThis.window.sceneManager = sm;
  globalThis.window.agent = agent;
  globalThis.window.txManager = agent._tx;
  globalThis.window.commandRegistry = reg;

  const bridge = Object.create(ActiveBridge.prototype);
  return { fx, sm, agent, reg, bridge };
}

/** P1-01 probe: production WS wire serialization preserves all 306 / 1,000 objects (head/mid/tail) & keeps general 200-cap intact. */
export async function probeWireSerializationLargeScene(objectCount = 306, deps = {}) {
  await withDomStubs(async () => {
    const { sm, bridge } = await setupRealBridge(deps);
    const geo = new THREE.BoxGeometry(1, 1, 1);
    const mat = new THREE.MeshStandardMaterial({ color: 0x3377aa });
    for (let i = 0; i < objectCount; i += 1) {
      const m = new THREE.Mesh(geo, mat);
      m.name = `WireObj_${i}`;
      sm.addObject(m, null, false, false);
    }

    // Exercise the REAL production WS wire handler (not JSON.stringify!)
    let sentRaw = null;
    const fakeWs = { readyState: 1, send(payload) { sentRaw = payload; } };
    assert.equal(typeof bridge.handleSocketMessage, 'function', 'StudioBridge must expose production handleSocketMessage(ws, rawData)');
    await bridge.handleSocketMessage(fakeWs, JSON.stringify({ id: 'wire_1', action: 'get_scene', requestId: `wire_${objectCount}` }));

    assert.equal(typeof sentRaw, 'string', 'WS handler did not send wire payload');
    const parsed = JSON.parse(sentRaw);
    assert.equal(parsed.id, 'wire_1');
    assert.equal(parsed.success, true, `Wire get_scene failed: ${sentRaw.slice(0, 200)}`);
    assert.equal(parsed.scene.totalObjects, objectCount);
    assert.equal(parsed.scene.objects.length, objectCount, `Wire serialization truncated scene.objects (${parsed.scene.objects.length} !== ${objectCount})`);
    assert.equal(parsed.scene.objects.every((o) => o && typeof o === 'object' && typeof o.name === 'string' && typeof o.id === 'string'), true,
      'Wire scene.objects contains non-object truncation sentinel');

    const head = parsed.scene.objects[0];
    const mid = parsed.scene.objects[Math.floor(objectCount / 2)];
    const tail = parsed.scene.objects[objectCount - 1];
    assert.equal(head.name, 'WireObj_0');
    assert.equal(mid.name, `WireObj_${Math.floor(objectCount / 2)}`);
    assert.equal(tail.name, `WireObj_${objectCount - 1}`);
    assert.ok(head.id && mid.id && tail.id);

    // Confirm global safeJsonSerialize safety cap (200) stays intact for arbitrary arrays
    const bigRaw = Array.from({ length: 250 }, (_, i) => i);
    const capped = JSON.parse(safeJsonSerialize(bigRaw));
    assert.equal(capped.length, 201, 'Global safeJsonSerialize 200-item safety cap must remain intact');
    assert.match(String(capped[200]), /\+50 more/);
  });
}

/** P1-01 probe: hierarchy deeper than 64 levels (80 levels) preserves every node, legacyId & parentId. */
export async function probeDeepHierarchyOver64(depthLevels = 80, deps = {}) {
  await withDomStubs(async () => {
    const { sm, bridge } = await setupRealBridge(deps);
    let parent = null;
    const chain = [];
    for (let i = 0; i < depthLevels; i += 1) {
      const g = new THREE.Group();
      g.name = `DeepNode_${i}`;
      sm.addObject(g, parent, false, false);
      chain.push(g);
      parent = g;
    }

    let sentRaw = null;
    const fakeWs = { readyState: 1, send(payload) { sentRaw = payload; } };
    await bridge.handleSocketMessage(fakeWs, JSON.stringify({ id: 'deep_1', action: 'get_scene', requestId: 'deep_hier_80' }));
    const parsed = JSON.parse(sentRaw);
    assert.equal(parsed.success, true, `Deep get_scene failed: ${sentRaw}`);
    assert.equal(parsed.scene.totalObjects, depthLevels, `Expected ${depthLevels} nested nodes, got ${parsed.scene.totalObjects}`);

    const leaf = parsed.scene.objects.find((o) => o.name === `DeepNode_${depthLevels - 1}`);
    const parentOfLeaf = chain[depthLevels - 2];
    const leafObj = chain[depthLevels - 1];
    assert.ok(leaf, `Deep leaf DeepNode_${depthLevels - 1} was truncated (>64 depth)`);
    assert.equal(leaf.id, leafObj.userData.id, 'Deep leaf legacy userData.id mismatch');
    assert.equal(leaf.parentId, parentOfLeaf.userData.id, 'Deep leaf parentId mismatch');

    // Round-trip select on the 80th-level leaf via legacyId
    const selRes = await bridge.handleRequest({ action: 'select', name: leaf.id, requestId: 'deep_sel_leaf' });
    assert.equal(selRes.success, true, `select on deep leaf failed: ${JSON.stringify(selRes)}`);
    assert.equal(sm.getSelectedObjects()[0], leafObj);
  });
}

/** P1-03 probe: empty or invalid PNG from observe.screenshot MUST fail closed (never success:true). */
export async function probeScreenshotInvalidPngFailClosed(deps = {}) {
  await withDomStubs(async () => {
    const { reg, bridge } = await setupRealBridge(deps);
    const corrupt = encodeRgbaPng(1, 1, Buffer.from([128, 0, 0, 255]));
    corrupt[41] ^= 1; // Damage IDAT while preserving the PNG signature, dimensions and chunk lengths.
    for (const [label, badReturn] of [
      ['corrupt_pixels', 'data:image/png;base64,' + corrupt.toString('base64')],
      ['empty_string', ''],
      ['corrupt_base64', 'data:image/png;base64,bm90X2FfcG5n'],
      ['truncated_header', 'data:image/png;base64,iVBORw0KGgo='],
    ]) {
      reg.registerTool({
        id: 'observe.screenshot',
        public: true,
        readOnly: true,
        txMode: 'none',
        handler: () => ({ ok: true, data: badReturn }),
      }, { replace: true, trustedReadOnly: true });
      const res = await bridge.handleRequest({ action: 'screenshot', requestId: `bad_png_${label}` });
      assert.equal(res.success, false, `Invalid PNG (${label}) must fail closed, got ${JSON.stringify(res)}`);
    }
  });
}

/** P1-03 & P1-04 negative controls: solid RGB(3,4,5), black AgX + white FC, white Inspect, and BIN-stripped GLB must ALL FAIL. */
export async function probeVisualAndGlbNegativeControls() {
  const mkSolidPng = (r, g, b, w = 32, h = 32) => {
    const rgba = Buffer.alloc(w * h * 4);
    for (let i = 0; i < w * h; i += 1) {
      rgba[i * 4] = r; rgba[i * 4 + 1] = g; rgba[i * 4 + 2] = b; rgba[i * 4 + 3] = 255;
    }
    return encodeRgbaPng(w, h, rgba);
  };

  // 1. Solid RGB(3,4,5) viewport must fail assertViewportImageValid
  const solidDec = decodePngRgbaNode(mkSolidPng(3, 4, 5));
  const solidStats = analyzeRgbaPixels(solidDec.width, solidDec.height, solidDec.rgba);
  assert.throws(() => assertViewportImageValid(solidStats, 'solid_rgb_3_4_5'), /black|contrast|diversity|foreground/);

  // 2. Pure black AgX + pure white False Color must fail assertPathtracePairValid
  const blackDec = decodePngRgbaNode(mkSolidPng(0, 0, 0));
  const whiteDec = decodePngRgbaNode(mkSolidPng(255, 255, 255));
  const blackStats = analyzeRgbaPixels(blackDec.width, blackDec.height, blackDec.rgba);
  const whiteStats = analyzeRgbaPixels(whiteDec.width, whiteDec.height, whiteDec.rgba);
  const diff = { mismatch: false, ...diffRgbaBuffers(blackDec.rgba, whiteDec.rgba) };
  assert.throws(() => assertPathtracePairValid(blackStats, whiteStats, diff, 'black_agx_white_fc'), /black\/empty|washed-out white/);

  // 3. Pure white Inspect Sheet must fail assertInspectSheetValid
  assert.throws(
    () => assertInspectSheetValid(whiteStats, [whiteStats, whiteStats, whiteStats, whiteStats], [{ name: 'A' }, { name: 'B' }], 'white_inspect'),
    /blank black\/white|uniform/,
  );

  // 4. GLB with BIN chunk stripped must fail parseAndVerifyGlbNode (while valid Bot_CC0.glb passes)
  const botPath = path.join(ROOT, 'models/Bot_CC0.glb');
  const botBuf = fs.readFileSync(botPath);
  const validInfo = await parseAndVerifyGlbNode(botBuf, { minMeshes: 1, minTriangles: 100 });
  assert.ok(validInfo.meshCount >= 1 && validInfo.totalTriangles >= 100);

  const jsonChunkLen = botBuf.readUInt32LE(12);
  const stripped = Buffer.from(botBuf.subarray(0, 20 + jsonChunkLen));
  stripped.writeUInt32LE(stripped.length, 8); // update total GLB length without BIN chunk
  await assert.rejects(() => parseAndVerifyGlbNode(stripped, { minMeshes: 1, minTriangles: 12 }));
}

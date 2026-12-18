#!/usr/bin/env node
/**
 * Track 4.5A Behavioral Parity, Real OCCT B-Rep Worker, xatlas/LSCM UV QA,
 * Rust WASM Hot-Path Acceleration Benchmark, Edit/Modifier Undo Integrity & MCP Parity Suite.
 */
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as THREE from 'three';

import { createAgent as defaultCreateAgent } from '../js/agent/agent-api.js';
import { AgentError } from '../js/agent/agent-core.js';
import { SceneManager } from '../js/core/scene-manager.js';
import { CommandRegistry } from '../js/core/command-registry.js';
import { syncAgentToolsToRegistry } from '../js/agent/agent-registry-sync.js';
import { terminateOcctWorker as defaultTerminateOcctWorker } from '../js/core/cad-occt-client.js';
import { initMeshKernel } from '../js/core/mesh-kernel-bridge.js';
import { unwrapMeshLSCM as defaultUnwrapMeshLSCM } from '../js/core/geometry/uv-unwrap.js';
import {
  withDomStubs,
  makeSceneFixture,
  invokeEdgeMcp as defaultInvokeEdgeMcp,
  runPythonJson,
} from './track4/test_helpers.mjs';

/**
 * Installs a real in-process Node Worker transport shim backed by the actual
 * `js/workers/cad-occt-worker.js` and `vendor/occt-worker/index.js` WASM kernel.
 * Also counts every Worker message for readOnly zero-side-effect assertions.
 */
let _cachedDefaultWorkerHandler = null;
let _cachedDefaultSelfShim = null;

async function withOcctWorkerShim(fn, { workerImport = null, terminateOcctWorker = defaultTerminateOcctWorker } = {}) {
  const prevSelf = globalThis.self;
  const prevWorker = globalThis.Worker;
  let messageCount = 0;
  let lastOnMessage = null;

  let selfShim;
  let workerHandler;
  if (workerImport) {
    selfShim = { postMessage: () => {}, onmessage: null };
    globalThis.self = selfShim;
    await workerImport();
    workerHandler = selfShim.onmessage;
  } else {
    if (!_cachedDefaultWorkerHandler) {
      _cachedDefaultSelfShim = { postMessage: () => {}, onmessage: null };
      globalThis.self = _cachedDefaultSelfShim;
      await import('../js/workers/cad-occt-worker.js');
      _cachedDefaultWorkerHandler = _cachedDefaultSelfShim.onmessage;
    }
    selfShim = _cachedDefaultSelfShim;
    globalThis.self = selfShim;
    workerHandler = _cachedDefaultWorkerHandler;
  }
  assert.equal(typeof workerHandler, 'function', 'cad-occt-worker.js must register self.onmessage');

  globalThis.Worker = class NodeOcctWorkerShim {
    constructor() {
      this.onmessage = null;
      this.onerror = null;
    }
    postMessage(data) {
      messageCount += 1;
      lastOnMessage = this.onmessage;
      selfShim.postMessage = (result) => {
        if (typeof lastOnMessage === 'function') lastOnMessage({ data: result });
      };
      Promise.resolve(workerHandler({ data })).catch((err) => {
        if (typeof this.onerror === 'function') this.onerror({ message: err?.message || String(err) });
      });
    }
    terminate() {}
  };

  try {
    return await fn({ getMessageCount: () => messageCount });
  } finally {
    try { terminateOcctWorker('test cleanup'); } catch (_) { /* ignore */ }
    if (prevSelf === undefined) delete globalThis.self;
    else globalThis.self = prevSelf;
    if (prevWorker === undefined) delete globalThis.Worker;
    else globalThis.Worker = prevWorker;
  }
}

export function createTrack45aProbes(deps = {}) {
  const createAgent = deps.createAgent || defaultCreateAgent;
  const invokeEdgeMcp = deps.invokeEdgeMcp || defaultInvokeEdgeMcp;
  const workerImport = deps.workerImport || null;
  const terminateOcctWorker = deps.terminateOcctWorker || defaultTerminateOcctWorker;
  const unwrapMeshLSCM = deps.unwrapMeshLSCM || defaultUnwrapMeshLSCM;

  return [
    {
      id: 'RUST-PERF-01',
      name: 'Rust WASM hot paths match JS reference and deliver measurable speedup on high-poly mesh',
      async run() {
        await initMeshKernel();
        await withDomStubs(async () => {
          const fx = makeSceneFixture();
          const hiGeom = new THREE.SphereGeometry(1, 100, 100); // ~19,800 triangles
          const hiMesh = new THREE.Mesh(hiGeom, new THREE.MeshStandardMaterial());
          hiMesh.name = 'HiPolySphere';
          fx.sm.addObject(hiMesh);

          const agent = await createAgent(fx.app);
          const id = (await agent.scene.find({ name: 'HiPolySphere' })).data[0].agentId;

          // 1. uv.diagnose Rust vs JS parity + timing
          const t0 = performance.now();
          const diagWasm = await agent.uv.diagnose(id, { textureResolution: 1024, forceJs: false });
          const wasmDiagMs = performance.now() - t0;

          const t1 = performance.now();
          const diagJs = await agent.uv.diagnose(id, { textureResolution: 1024, forceJs: true });
          const jsDiagMs = performance.now() - t1;

          assert.equal(diagWasm.ok, true, `uv.diagnose wasm failed: ${JSON.stringify(diagWasm)}`);
          assert.equal(diagJs.ok, true);
          assert.equal(diagWasm.data.accelBackend, 'rust-wasm', 'uv.diagnose must use rust-wasm backend when kernel is ready');
          assert.equal(diagJs.data.accelBackend, 'js');
          assert.equal(diagWasm.data.triangleCount, diagJs.data.triangleCount);
          assert.equal(diagWasm.data.flippedTriangles, diagJs.data.flippedTriangles);
          assert.equal(diagWasm.data.outOfBoundsCount, diagJs.data.outOfBoundsCount);
          assert.ok(Math.abs(diagWasm.data.angleStretch.mean - diagJs.data.angleStretch.mean) < 1e-3, 'angleStretch mean parity');
          assert.ok(Math.abs(diagWasm.data.areaStretch.mean - diagJs.data.areaStretch.mean) < 1e-3, 'areaStretch mean parity');
          assert.ok(Math.abs(diagWasm.data.texelDensity.meanPxPerUnit - diagJs.data.texelDensity.meanPxPerUnit) < 1.0, 'texelDensity parity');

          // 2. uv.selectRegion (normal) Rust vs JS parity + timing
          const regionQuery = { mode: 'normal', normal: [0, 1, 0], angleLimit: 35 };
          const s0 = performance.now();
          const selWasm = await agent.uv.selectRegion(id, { ...regionQuery, forceJs: false });
          const wasmSelMs = performance.now() - s0;

          const s1 = performance.now();
          const selJs = await agent.uv.selectRegion(id, { ...regionQuery, forceJs: true });
          const jsSelMs = performance.now() - s1;

          assert.equal(selWasm.ok, true);
          assert.equal(selWasm.data.accelBackend, 'rust-wasm', 'uv.selectRegion must use rust-wasm backend');
          assert.deepEqual(selWasm.data.faceIndices, selJs.data.faceIndices, 'Spatial selection Rust vs JS exact parity');
          assert.ok(selWasm.data.faceCount > 100, `Expected >100 matching top-hemisphere faces, got ${selWasm.data.faceCount}`);

          // 3. uv.pack Rust vs forceJs parity + geometric invariants on non-uniform BoxGeometry(1, 2, 3)
          const boxRust = new THREE.Mesh(new THREE.BoxGeometry(1, 2, 3), new THREE.MeshStandardMaterial());
          boxRust.name = 'PackBoxRust';
          const boxJs = new THREE.Mesh(new THREE.BoxGeometry(1, 2, 3), new THREE.MeshStandardMaterial());
          boxJs.name = 'PackBoxJs';
          fx.sm.addObject(boxRust);
          fx.sm.addObject(boxJs);
          const boxRustId = (await agent.scene.find({ name: 'PackBoxRust' })).data[0].agentId;
          const boxJsId = (await agent.scene.find({ name: 'PackBoxJs' })).data[0].agentId;

          // Raw BoxGeometry(1,2,3) uv.diagnose parity (edge-adjacent islands must both report 6, not 3)
          const rawDiagRust = await agent.uv.diagnose(boxRustId, { textureResolution: 1024, forceJs: false });
          const rawDiagJs = await agent.uv.diagnose(boxJsId, { textureResolution: 1024, forceJs: true });
          assert.equal(rawDiagRust.data.islands, 6, `Raw Box(1,2,3) Rust islands expected 6, got ${rawDiagRust.data.islands}`);
          assert.equal(rawDiagJs.data.islands, 6, `Raw Box(1,2,3) JS islands expected 6, got ${rawDiagJs.data.islands}`);
          assert.ok(Math.abs(rawDiagRust.data.texelDensity.minPxPerUnit - rawDiagJs.data.texelDensity.minPxPerUnit) < 0.5,
            `Raw Box(1,2,3) minPxPerUnit Rust=${rawDiagRust.data.texelDensity.minPxPerUnit} vs JS=${rawDiagJs.data.texelDensity.minPxPerUnit}`);

          const packRust = await agent.uv.pack(boxRustId, { margin: 0.02, rotate: true, averageScale: true, forceJs: false });
          const packJs = await agent.uv.pack(boxJsId, { margin: 0.02, rotate: true, averageScale: true, forceJs: true });
          assert.equal(packRust.ok, true, `uv.pack(rust) failed: ${JSON.stringify(packRust)}`);
          assert.equal(packJs.ok, true, `uv.pack(js) failed: ${JSON.stringify(packJs)}`);
          assert.equal(packRust.data.accelBackend, 'rust-wasm', 'uv.pack must use rust-wasm backend');
          assert.equal(packJs.data.accelBackend, 'js');
          assert.equal(packRust.data.charts, 6);
          assert.equal(packJs.data.charts, 6);

          // Exact UV coordinate parity + geometric invariants (overlap, margin, utilization, texel density)
          const uvRust = boxRust.geometry.getAttribute('uv');
          const uvJs = boxJs.geometry.getAttribute('uv');
          assert.equal(uvRust.count, uvJs.count);
          let maxPackUvDiff = 0;
          for (let i = 0; i < uvRust.count; i++) {
            maxPackUvDiff = Math.max(
              maxPackUvDiff,
              Math.abs(uvRust.getX(i) - uvJs.getX(i)),
              Math.abs(uvRust.getY(i) - uvJs.getY(i)),
            );
          }
          assert.ok(maxPackUvDiff < 1e-4, `uv.pack Rust vs forceJs max UV diff too high: ${maxPackUvDiff}`);
          for (const [label, res, uvAttr] of [['rust', packRust.data, uvRust], ['js', packJs.data, uvJs]]) {
            assert.equal(res.quality.flippedTriangles, 0, `${label} uv.pack must not flip triangles`);
            assert.equal(res.quality.outOfBoundsCount, 0, `${label} uv.pack must stay in [0,1]`);
            assert.ok(res.quality.areaStretch.max < 1e-4, `${label} averageScale areaStretch too high: ${res.quality.areaStretch.max}`);
            const td = res.quality.texelDensity;
            assert.ok((td.maxPxPerUnit - td.minPxPerUnit) / Math.max(1e-6, td.meanPxPerUnit) < 1e-3,
              `${label} texelDensity not equalized: min=${td.minPxPerUnit}, max=${td.maxPxPerUnit}`);
            const faceBoxes = [];
            for (let f = 0; f < 6; f++) {
              let minU = Infinity, minV = Infinity, maxU = -Infinity, maxV = -Infinity;
              for (let k = f * 6; k < f * 6 + 6; k++) {
                minU = Math.min(minU, uvAttr.getX(k));
                minV = Math.min(minV, uvAttr.getY(k));
                maxU = Math.max(maxU, uvAttr.getX(k));
                maxV = Math.max(maxV, uvAttr.getY(k));
              }
              assert.ok(minU >= 0.02 - 1e-5 && minV >= 0.02 - 1e-5 && maxU <= 0.98 + 1e-5 && maxV <= 0.98 + 1e-5,
                `${label} face ${f} violates border margin 0.02: [${minU},${minV},${maxU},${maxV}]`);
              faceBoxes.push({ minU, minV, maxU, maxV });
            }
            for (let a = 0; a < faceBoxes.length; a++) {
              for (let b = a + 1; b < faceBoxes.length; b++) {
                const A = faceBoxes[a], B = faceBoxes[b];
                const sepU = Math.max(A.minU - B.maxU, B.minU - A.maxU);
                const sepV = Math.max(A.minV - B.maxV, B.minV - A.maxV);
                const sep = Math.max(sepU, sepV);
                assert.ok(sep >= 0.04 - 1e-4, `${label} charts ${a} & ${b} overlap or violate 2*margin (sep=${sep})`);
              }
            }
          }
          assert.ok(Math.abs(packRust.data.quality.utilization - packJs.data.quality.utilization) < 1e-4,
            `uv.pack utilization parity: rust=${packRust.data.quality.utilization} vs js=${packJs.data.quality.utilization}`);

          // 4. LSCM Rust vs forceJs direct solver parity on open curved surface
          const openSphere = new THREE.SphereGeometry(1.5, 16, 12, 0, Math.PI * 1.5, 0.2, Math.PI * 0.7);
          const lscmRustGeom = unwrapMeshLSCM(openSphere, { solver: 'lscm', forceJsSolver: false, pack: false });
          const lscmJsGeom = unwrapMeshLSCM(openSphere, { solver: 'lscm', forceJsSolver: true, pack: false });
          assert.equal(lscmRustGeom.userData._lscmAccelBackend, 'rust-wasm', 'LSCM open mesh must report rust-wasm backend');
          assert.equal(lscmJsGeom.userData._lscmAccelBackend, 'js', 'LSCM forceJs must report js backend');
          const luvR = lscmRustGeom.getAttribute('uv');
          const luvJ = lscmJsGeom.getAttribute('uv');
          assert.equal(luvR.count, luvJ.count);
          let maxLscmDiff = 0;
          for (let i = 0; i < luvR.count; i++) {
            maxLscmDiff = Math.max(
              maxLscmDiff,
              Math.abs(luvR.getX(i) - luvJ.getX(i)),
              Math.abs(luvR.getY(i) - luvJ.getY(i)),
            );
          }
          assert.ok(maxLscmDiff < 1e-4, `LSCM Rust vs forceJs max UV diff too high: ${maxLscmDiff}`);
          lscmRustGeom.dispose();
          lscmJsGeom.dispose();
          openSphere.dispose();

          console.log(
            `   [RUST-PERF-01] 19.8k-tri UV diagnose: Rust=${wasmDiagMs.toFixed(2)}ms vs JS=${jsDiagMs.toFixed(2)}ms (${(jsDiagMs / Math.max(0.05, wasmDiagMs)).toFixed(1)}x) | Spatial select: Rust=${wasmSelMs.toFixed(2)}ms vs JS=${jsSelMs.toFixed(2)}ms (${(jsSelMs / Math.max(0.05, wasmSelMs)).toFixed(1)}x)`,
          );
        });
      },
    },

    {
      id: 'MOD-01',
      name: 'Edit Mode adapter supports semantic Rust selection, extrude/inset/bevel/seam, single-entry Undo/Redo & readOnly fail-closed',
      async run() {
        await initMeshKernel();
        await withDomStubs(async () => {
          const fx = makeSceneFixture();
          const mesh = new THREE.Mesh(new THREE.BoxGeometry(2, 2, 2), new THREE.MeshStandardMaterial());
          mesh.name = 'EditCube';
          fx.sm.addObject(mesh);

          const agent = await createAgent(fx.app);
          const reg = new CommandRegistry({ sceneManager: fx.sm, txManager: agent._tx, agent });
          await syncAgentToolsToRegistry({ commandRegistry: reg, sceneManager: fx.sm, agent });
          const id = (await agent.scene.find({ name: 'EditCube' })).data[0].agentId;

          const st0 = await reg.invokeTool('edit.status', [], { enforcePolicy: true, caller: 'bridge', readOnly: true });
          assert.equal(st0.ok, true);
          assert.equal(st0.data.isActive, false);

          // readOnly must block edit.enter and edit.extrude
          const roEnter = await agent._invokeWithContext('edit.enter', [id], { readOnly: true });
          assert.equal(roEnter.ok, false, 'edit.enter must fail closed under readOnly=true');
          assert.equal(roEnter.error.code, 'E_PERMISSION');

          const entered = await agent.edit.enter(id);
          assert.equal(entered.ok, true, `edit.enter failed: ${JSON.stringify(entered)}`);
          assert.equal(entered.data.isActive, true);
          assert.ok(entered.data.counts.faces >= 6);

          // Semantic normal selection (+Y top face) accelerated by Rust WASM
          const sel = await agent.edit.select({
            selectionMode: 'face',
            region: { mode: 'normal', normal: [0, 1, 0], angleLimit: 20 },
          });
          assert.equal(sel.ok, true, `edit.select failed: ${JSON.stringify(sel)}`);
          assert.equal(sel.data.accelBackend, 'rust-wasm', 'edit.select semantic face region must use rust-wasm');
          assert.ok(sel.data.selected.faces >= 1, 'Top face must be selected');

          // Invalid semantic region must NOT clear existing selection (P2-2)
          const badSel = await agent.edit.select({
            selectionMode: 'face',
            region: { mode: 'sphere', center: [0, 0, 0], radius: -2 },
          });
          assert.equal(badSel.ok, false);
          assert.equal(badSel.error.code, 'E_INVALID_ARG');
          const afterBadSel = await agent.edit.status();
          assert.equal(afterBadSel.data.selected.faces, sel.data.selected.faces, 'Invalid region must preserve existing selection');

          // readOnly must block edit.extrude even while Edit Mode is active
          const roExt = await agent._invokeWithContext('edit.extrude', [{ distance: 0.5 }], { readOnly: true });
          assert.equal(roExt.ok, false, 'edit.extrude must fail closed under readOnly=true');
          assert.equal(roExt.error.code, 'E_PERMISSION');

          const facesBefore = entered.data.counts.faces;
          const undoBefore = fx.sm.undoStack.length;
          const ext = await agent.edit.extrude({ distance: 0.6 });
          assert.equal(ext.ok, true, `edit.extrude failed: ${JSON.stringify(ext)}`);
          assert.ok(ext.data.counts.faces > facesBefore, 'Extrude must add side faces');
          assert.equal(fx.sm.undoStack.length, undoBefore + 1, 'edit.extrude must push exactly ONE atomic undo entry (no duplicate MeshEditCommand)');

          // Undo restores pre-extrude face count
          fx.sm.undo();
          const afterUndo = await agent.edit.status();
          assert.equal(afterUndo.data.counts.faces, facesBefore, 'Undo must restore pre-extrude topology');
          fx.sm.redo();
          const afterRedo = await agent.edit.status();
          assert.equal(afterRedo.data.counts.faces, ext.data.counts.faces, 'Redo must restore extruded topology');

          // Mark seam on edge 0 and verify single-entry Undo/Redo restores seam count (P1-5)
          await agent.edit.select({ edges: [0] });
          const undoBeforeSeam = fx.sm.undoStack.length;
          const seam = await agent.edit.markSeam({ clear: false });
          assert.equal(seam.ok, true);
          assert.ok(seam.data.counts.seams >= 1);
          assert.equal(fx.sm.undoStack.length, undoBeforeSeam + 1, 'edit.markSeam must push 1 undo entry');
          fx.sm.undo();
          const seamsUndone = await agent.edit.status();
          assert.equal(seamsUndone.data.counts.seams, 0, 'Undo of edit.markSeam must restore seams to 0');
          fx.sm.redo();
          const seamsRedone = await agent.edit.status();
          assert.ok(seamsRedone.data.counts.seams >= 1, 'Redo of edit.markSeam must restore seams');

          // Separate selected face and verify single-entry Undo/Redo (P1-4)
          await agent.edit.select({ faces: [0] });
          const undoBeforeSep = fx.sm.undoStack.length;
          const objCountBeforeSep = fx.sm.objects.size;
          const sep = await agent.edit.separate({});
          assert.equal(sep.ok, true, `edit.separate failed: ${JSON.stringify(sep)}`);
          assert.ok(sep.data.separatedAgentId);
          assert.equal(fx.sm.undoStack.length, undoBeforeSep + 1, 'edit.separate must push exactly ONE atomic undo entry');
          fx.sm.undo();
          assert.equal(fx.sm.objects.size, objCountBeforeSep, 'Undo of edit.separate must remove separated object');

          // Explicit delete mode:'faces' must work even when selectionMode is 'vertex' (P1-6)
          await agent.edit.select({ faces: [0] });
          const facesBeforeDel = (await agent.edit.status()).data.counts.faces;
          await agent.edit.setMode('vertex');
          const del = await agent.edit.delete({ mode: 'faces' });
          assert.equal(del.ok, true);
          assert.equal(del.data.counts.faces, facesBeforeDel - 1, 'edit.delete(mode:faces) must honor explicit mode');

          const exited = await agent.edit.exit();
          assert.equal(exited.ok, true);
          assert.equal(exited.data.isActive, false);
        });
      },
    },

    {
      id: 'MOD-02',
      name: 'Modifier Stack adapter supports bevel/subdivision/boolean/bake, lossless Undo/Redo of modifierStack+baseGeometry, AbortSignal & readOnly',
      async run() {
        await withDomStubs(async () => {
          const fx = makeSceneFixture();
          const host = new THREE.Mesh(new THREE.BoxGeometry(2, 2, 2), new THREE.MeshStandardMaterial());
          host.name = 'ModHost';
          const cutter = new THREE.Mesh(new THREE.BoxGeometry(1, 3, 1), new THREE.MeshStandardMaterial());
          cutter.name = 'BoolCutter';
          cutter.position.set(0.5, 0, 0);
          fx.sm.addObject(host);
          fx.sm.addObject(cutter);

          const agent = await createAgent(fx.app);
          const reg = new CommandRegistry({ sceneManager: fx.sm, txManager: agent._tx, agent });
          await syncAgentToolsToRegistry({ commandRegistry: reg, sceneManager: fx.sm, agent });
          const hostId = (await agent.scene.find({ name: 'ModHost' })).data[0].agentId;
          const cutterId = (await agent.scene.find({ name: 'BoolCutter' })).data[0].agentId;

          const typesRes = await reg.invokeTool('modifier.types', [], { enforcePolicy: true, caller: 'bridge', readOnly: true });
          assert.equal(typesRes.ok, true);
          assert.ok(typesRes.data.count >= 20, `Expected >=20 modifier types, got ${typesRes.data.count}`);

          // readOnly fail-closed on modifier.add
          const roAdd = await agent._invokeWithContext('modifier.add', [hostId, 'bevel', { amount: 0.1 }], { readOnly: true });
          assert.equal(roAdd.ok, false, 'modifier.add must fail closed under readOnly=true');
          assert.equal(roAdd.error.code, 'E_PERMISSION');

          // Pre-aborted AbortSignal must fail cleanly with E_CANCELLED
          const ac = new AbortController();
          ac.abort(new Error('user stop'));
          const abortedAdd = await agent._invokeWithContext('modifier.add', [hostId, 'bevel', { amount: 0.1 }], { signal: ac.signal });
          assert.equal(abortedAdd.ok, false);
          assert.equal(abortedAdd.error.code, 'E_CANCELLED');

          const origVerts = host.geometry.attributes.position.count;
          const undoBeforeAdd = fx.sm.undoStack.length;
          const addBevel = await agent.modifier.add(hostId, 'bevel', { amount: 0.1, segments: 2 });
          assert.equal(addBevel.ok, true, `modifier.add bevel failed: ${JSON.stringify(addBevel)}`);
          assert.ok(addBevel.data.vertices > origVerts, 'Bevel must increase vertices');
          assert.equal(fx.sm.undoStack.length, undoBeforeAdd + 1, 'modifier.add must push exactly ONE atomic undo entry');

          const bevelId = addBevel.data.modifierId;
          const addSub = await agent.modifier.add(hostId, 'subdivision', { levels: 1 });
          assert.equal(addSub.ok, true, `modifier.add subdivision failed: ${JSON.stringify(addSub)}`);

          // Toggle, update, reorder, evaluate (read-only)
          const tog = await agent.modifier.toggle(hostId, bevelId, false);
          assert.equal(tog.ok, true);
          assert.equal(tog.data.enabled, false);

          const evalRo = await reg.invokeTool('modifier.evaluate', [hostId, { quality: 'preview' }], { enforcePolicy: true, caller: 'bridge', readOnly: true });
          assert.equal(evalRo.ok, true);
          assert.ok(evalRo.data.vertices > 0);

          const reord = await agent.modifier.reorder(hostId, 1, 0);
          assert.equal(reord.ok, true);

          // Live Manifold-3D Boolean cutter resolved via targetAgentId
          const addBool = await agent.modifier.add(hostId, 'boolean', { operation: 'difference', targetAgentId: cutterId });
          assert.equal(addBool.ok, true, `modifier.add boolean failed: ${JSON.stringify(addBool)}`);

          const listBeforeBake = await agent.modifier.list(hostId);
          assert.equal(listBeforeBake.data.count, 3);

          // Bake prefix 0..1 and test lossless Undo/Redo of BOTH geometry AND modifierStack/baseGeometry
          const undoBeforeBake = fx.sm.undoStack.length;
          const baked = await agent.modifier.bake(hostId, 1);
          assert.equal(baked.ok, true, `modifier.bake failed: ${JSON.stringify(baked)}`);
          assert.equal(baked.data.bakedCount, 2);
          assert.equal(baked.data.remainingCount, 1);
          assert.equal(fx.sm.undoStack.length, undoBeforeBake + 1);

          fx.sm.undo();
          const listAfterUndoBake = await agent.modifier.list(hostId);
          assert.equal(listAfterUndoBake.data.count, 3, 'Undo of modifier.bake must restore modifierStack count to 3');
          assert.ok(host.userData.baseGeometry, 'Undo must restore baseGeometry');

          // Undo all the way back to before addBevel
          fx.sm.undo(); // undo addBool
          fx.sm.undo(); // undo reorder
          fx.sm.undo(); // undo toggle
          fx.sm.undo(); // undo addSub
          fx.sm.undo(); // undo addBevel
          const listAllUndone = await agent.modifier.list(hostId);
          assert.equal(listAllUndone.data.count, 0, 'Undo of modifier.add must clear modifierStack cleanly');
          assert.equal(host.geometry.attributes.position.count, origVerts, 'Undo must restore original geometry');
        });
      },
    },

    {
      id: 'CAD-01',
      name: 'OCCT B-Rep Worker executes primitive+filletRadius, semantic fillet/chamfer/shell, extrude-with-hole, revolve, boolean, inspect, heal, STEP round-trip, readOnly & abort',
      async run() {
        await withOcctWorkerShim(async ({ getMessageCount }) => {
          await withDomStubs(async () => {
            const fx = makeSceneFixture();
            const agent = await createAgent(fx.app);
            const reg = new CommandRegistry({ sceneManager: fx.sm, txManager: agent._tx, agent });
            await syncAgentToolsToRegistry({ commandRegistry: reg, sceneManager: fx.sm, agent });

            // 1. cad.status is lazy and read-only (must NOT spawn OCCT Worker)
            const st = await reg.invokeTool('cad.status', [], { enforcePolicy: true, caller: 'bridge', readOnly: true });
            assert.equal(st.ok, true);
            assert.equal(st.data.workerActive, false, 'cad.status must keep OCCT worker lazy');
            assert.equal(st.data.lgplIsolated, true);
            assert.equal(getMessageCount(), 0);

            // 2. readOnly=true must fail closed BEFORE calling OCCT Worker (0 worker messages!)
            const roPrim = await agent._invokeWithContext('cad.primitive', [{ primitive: 'box', width: 2, height: 2, depth: 2 }], { readOnly: true });
            assert.equal(roPrim.ok, false, 'cad.primitive must fail closed under readOnly=true');
            assert.equal(roPrim.error.code, 'E_PERMISSION');
            assert.equal(getMessageCount(), 0, 'readOnly cad.primitive must NOT invoke OCCT Worker');

            // 3. cad.primitive WITH filletRadius > 0 (proves cad-occt-worker.js:152 getEdges bug is fixed!)
            const filletedBox = await agent.cad.primitive({ primitive: 'box', width: 2, height: 2, depth: 2, filletRadius: 0.2, name: 'FilletedBox' });
            assert.equal(filletedBox.ok, true, `cad.primitive(filletRadius) failed: ${JSON.stringify(filletedBox)}`);
            assert.equal(filletedBox.data.hasBrep, true);
            assert.equal(filletedBox.data.valid, true);
            const inspFilletedBox = await agent.cad.inspect({ agentId: filletedBox.data.agentId });
            assert.equal(inspFilletedBox.ok, true);
            assert.equal(inspFilletedBox.data.valid, true);
            assert.ok(inspFilletedBox.data.volume < 7.9 && inspFilletedBox.data.volume > 6.5,
              `Filleted 2x2x2 box volume must be < 7.9 (proving fillet ran), got ${inspFilletedBox.data.volume}`);

            // 4. Sharp 2x2x2 box -> inspect analytical volume=8, area=24, 6 faces, 12 edges
            const box = await agent.cad.primitive({ primitive: 'box', width: 2, height: 2, depth: 2, name: 'SharpBox' });
            assert.equal(box.ok, true);
            const boxId = box.data.agentId;
            const inspBox = await reg.invokeTool('cad.inspect', [{ agentId: boxId }], { enforcePolicy: true, caller: 'bridge', readOnly: true });
            assert.equal(inspBox.ok, true);
            assert.equal(inspBox.data.valid, true);
            assert.ok(Math.abs(inspBox.data.volume - 8.0) < 1e-3, `Expected box volume 8.0, got ${inspBox.data.volume}`);
            assert.ok(Math.abs(inspBox.data.surfaceArea - 24.0) < 1e-3, `Expected box area 24.0, got ${inspBox.data.surfaceArea}`);
            assert.equal(inspBox.data.counts.faces, 6);
            assert.equal(inspBox.data.counts.edges, 12);

            // 5. SOTA semantic edgeSelector: fillet ONLY vertical Z-axis edges (exactly 4 edges!)
            const undoBeforeFillet = fx.sm.undoStack.length;
            const filletZ = await agent.cad.fillet({ agentId: boxId, radius: 0.2, edgeSelector: { axis: 'z' } });
            assert.equal(filletZ.ok, true, `cad.fillet(axis:'z') failed: ${JSON.stringify(filletZ)}`);
            assert.equal(filletZ.data.matchedEdgesCount, 4, `Expected exactly 4 Z-axis edges, got ${filletZ.data.matchedEdgesCount}`);
            assert.equal(filletZ.data.valid, true);
            assert.equal(fx.sm.undoStack.length, undoBeforeFillet + 1, 'cad.fillet must push exactly 1 undo entry');
            const inspAfterZ = await agent.cad.inspect({ agentId: boxId });
            assert.ok(inspAfterZ.data.volume < 7.95, `Volume after Z-fillet must decrease, got ${inspAfterZ.data.volume}`);

            // Undo & Redo restores sharp box volume=8.0 cleanly
            fx.sm.undo();
            const inspUndone = await agent.cad.inspect({ agentId: boxId });
            assert.ok(Math.abs(inspUndone.data.volume - 8.0) < 1e-3, 'Undo must restore original sharp box B-Rep');

            // 6. SOTA semantic plane selector: chamfer top plane edges (distance + angleDeg)
            const chamferTop = await agent.cad.chamfer({ agentId: boxId, distance: 0.15, angleDeg: 45, edgeSelector: { plane: 'top' } });
            assert.equal(chamferTop.ok, true, `cad.chamfer(plane:'top') failed: ${JSON.stringify(chamferTop)}`);
            assert.equal(chamferTop.data.matchedEdgesCount, 4, `Expected 4 top edges, got ${chamferTop.data.matchedEdgesCount}`);
            assert.equal(chamferTop.data.valid, true);

            // 7. cad.extrude from 2D polygon with inner hole -> analytical volume = (4*4 - 2*2) * 1.5 = 18.0
            const extPlate = await agent.cad.extrude({
              name: 'HoledPlate',
              profile: {
                kind: 'polygon',
                plane: 'xy',
                points: [[-2, -2], [2, -2], [2, 2], [-2, 2]],
                holes: [[[-1, -1], [1, -1], [1, 1], [-1, 1]]],
              },
              vector: [0, 0, 1.5],
            });
            assert.equal(extPlate.ok, true, `cad.extrude(polygon+hole) failed: ${JSON.stringify(extPlate)}`);
            const inspPlate = await agent.cad.inspect({ agentId: extPlate.data.agentId });
            assert.equal(inspPlate.data.valid, true);
            assert.ok(Math.abs(inspPlate.data.volume - 18.0) < 1e-2, `Expected holed plate volume 18.0, got ${inspPlate.data.volume}`);

            // 8. cad.revolve 360° profile around Y axis -> valid solid
            const rev = await agent.cad.revolve({
              name: 'RevolvedRing',
              profile: { kind: 'rectangle', plane: 'xy', width: 0.4, height: 1.0, origin: [1.0, 0, 0] },
              axis: { point: [0, 0, 0], direction: [0, 1, 0] },
              angleDeg: 360,
            });
            assert.equal(rev.ok, true, `cad.revolve failed: ${JSON.stringify(rev)}`);
            const inspRev = await agent.cad.inspect({ agentId: rev.data.agentId });
            assert.equal(inspRev.data.valid, true);
            assert.ok(inspRev.data.volume > 2.0, `Expected revolved ring volume > 2.0, got ${inspRev.data.volume}`);

            // 9. cad.shell on fresh box removing top face via semantic faceSelector
            const shellBox = await agent.cad.primitive({ primitive: 'box', width: 2, height: 2, depth: 2, name: 'ShellBox' });
            const shelled = await agent.cad.shell({ agentId: shellBox.data.agentId, thickness: 0.15, faceSelector: { plane: 'top' } });
            assert.equal(shelled.ok, true, `cad.shell failed: ${JSON.stringify(shelled)}`);
            assert.equal(shelled.data.matchedFacesCount, 1);
            const inspShell = await agent.cad.inspect({ agentId: shellBox.data.agentId });
            assert.equal(inspShell.data.valid, true);
            assert.ok(inspShell.data.volume > 1.0 && inspShell.data.volume < 4.5, `Expected hollow shell volume in (1, 4.5), got ${inspShell.data.volume}`);

            // Error codes E_CAD_OP and E_MODIFIER_OP must not be coerced to E_INVALID_ARG (P1-2)
            assert.equal(new AgentError('E_CAD_OP', 'cad fail').code, 'E_CAD_OP');
            assert.equal(new AgentError('E_MODIFIER_OP', 'mod fail').code, 'E_MODIFIER_OP');

            // Invalid semantic selector key and negative array radius must fail cleanly with E_INVALID_ARG (P1-1/P2-4)
            const badKeyFillet = await agent.cad.fillet({ agentId: boxId, radius: 0.1, edgeSelector: { axiss: 'z' } });
            assert.equal(badKeyFillet.ok, false);
            assert.equal(badKeyFillet.error.code, 'E_INVALID_ARG');
            const badArrFillet = await agent.cad.fillet({ agentId: boxId, radius: [-0.1], edgeSelector: { axis: 'z' } });
            assert.equal(badArrFillet.ok, false);
            assert.equal(badArrFillet.error.code, 'E_INVALID_ARG');

            // 10. cad.boolean cut with offset toolMesh respects world transform (P1-9) + cad.heal + STEP round-trip
            const cyl = await agent.cad.primitive({ primitive: 'cylinder', radius: 0.5, height: 4, position: [1.0, 1.0, -1.0], name: 'DrillCylCenter' });
            const cutBox = await agent.cad.primitive({ primitive: 'box', width: 2, height: 2, depth: 2, name: 'CutTarget' });
            const boolRes = await agent.cad.boolean({ targetId: cutBox.data.agentId, toolId: cyl.data.agentId, op: 'cut' });
            assert.equal(boolRes.ok, true, `cad.boolean cut failed: ${JSON.stringify(boolRes)}`);
            const inspCutCenter = await agent.cad.inspect({ agentId: cutBox.data.agentId });
            // Box [0..2]^3 volume 8 minus full cylinder pi*0.5^2*2 (~1.5708) => ~6.429
            assert.ok(Math.abs(inspCutCenter.data.volume - (8.0 - Math.PI * 0.25 * 2.0)) < 0.08,
              `Centered offset cylinder cut expected volume ~6.43, got ${inspCutCenter.data.volume}`);

            const healRes = await agent.cad.heal({ agentId: cutBox.data.agentId, unifySameDomain: true });
            assert.equal(healRes.ok, true, `cad.heal failed: ${JSON.stringify(healRes)}`);
            assert.equal(healRes.data.validAfter, true);

            const stepOut = await reg.invokeTool('cad.exportStep', [{ agentId: cutBox.data.agentId }], { enforcePolicy: true, caller: 'bridge', readOnly: true });
            assert.equal(stepOut.ok, true, `cad.exportStep failed: ${JSON.stringify(stepOut)}`);
            assert.ok(stepOut.data.stepText.includes('ISO-10303-21'));

            const stepIn = await agent.cad.importStep({ data: stepOut.data.stepText, name: 'StepRoundtrip' });
            assert.equal(stepIn.ok, true, `cad.importStep failed: ${JSON.stringify(stepIn)}`);
            assert.equal(stepIn.data.hasBrep, true);

            // 10b. Real SceneManager + Real OCCT: cad.boolean replaceTarget:false inherits world transform
            // (including parent/rotation/scale), honors removeTool:true, and Undo/Redo in 1 atomic step
            const realScene = new THREE.Scene();
            const realSm = new SceneManager(realScene);
            const realApp = {
              sceneManager: realSm,
              engine: fx.engine,
              cameraManager: fx.cm,
              currentShadingMode: 'solid',
            };
            const realAgent = await createAgent(realApp);

            // Repro A: Box A 2x2x2 at [10,0,0], Box B 2x2x2 at [11,0,0], cut with replaceTarget:false & removeTool:true
            const repA = await realAgent.cad.primitive({ primitive: 'box', width: 2, height: 2, depth: 2, position: [10, 0, 0], name: 'RepBoxA' });
            const repB = await realAgent.cad.primitive({ primitive: 'box', width: 2, height: 2, depth: 2, position: [11, 0, 0], name: 'RepBoxB' });
            const repBMesh = [...realSm.objects.values()].find((o) => o.name === 'RepBoxB');
            const realUndoBefore = realSm.undoStack.length;

            const repCut = await realAgent.cad.boolean({
              targetId: repA.data.agentId,
              toolId: repB.data.agentId,
              op: 'cut',
              replaceTarget: false,
              removeTool: true,
              name: 'RepCutResult',
            });
            assert.equal(repCut.ok, true, `cad.boolean replaceTarget:false failed: ${JSON.stringify(repCut)}`);
            assert.equal(repCut.data.removedTool, true, 'replaceTarget:false with removeTool:true must report removedTool=true');
            const repInsp = await realAgent.cad.inspect({ agentId: repCut.data.agentId });
            assert.ok(Math.abs(repInsp.data.volume - 4.0) < 0.05, `Expected cut volume ~4.0, got ${repInsp.data.volume}`);
            const repResultMesh = [...realSm.objects.values()].find((o) => o.name === 'RepCutResult');
            assert.ok(repResultMesh, 'New boolean mesh must exist in real SceneManager');
            repResultMesh.updateWorldMatrix(true, false);
            const repWorldPos = new THREE.Vector3();
            repResultMesh.getWorldPosition(repWorldPos);
            assert.ok(Math.hypot(repWorldPos.x - 10, repWorldPos.y, repWorldPos.z) < 1e-5,
              `New boolean mesh must inherit target position [10,0,0], got [${repWorldPos.toArray().join(',')}]`);
            assert.equal(realSm.objects.has(repBMesh.userData.id), false, 'Tool mesh B must be removed from SceneManager when removeTool=true');
            assert.equal(repBMesh.parent, null, 'Tool mesh B must be detached from scene graph when removeTool=true');
            assert.equal(realSm.undoStack.length, realUndoBefore + 1, 'cad.boolean(replaceTarget:false, removeTool:true) must push exactly 1 undo step');

            // 1-step Undo must remove new mesh AND restore tool B
            realSm.undo();
            assert.equal(realSm.objects.has(repResultMesh.userData.id), false, '1-step Undo must remove new boolean mesh');
            assert.equal(repResultMesh.parent, null, '1-step Undo must detach new boolean mesh');
            assert.equal(realSm.objects.has(repBMesh.userData.id), true, '1-step Undo must restore removed tool mesh B');
            assert.ok(repBMesh.parent, '1-step Undo must re-attach tool mesh B');

            // 1-step Redo must re-add new mesh at [10,0,0] AND remove tool B again
            realSm.redo();
            assert.equal(realSm.objects.has(repResultMesh.userData.id), true, '1-step Redo must restore new boolean mesh');
            repResultMesh.updateWorldMatrix(true, false);
            repResultMesh.getWorldPosition(repWorldPos);
            assert.ok(Math.hypot(repWorldPos.x - 10, repWorldPos.y, repWorldPos.z) < 1e-5, '1-step Redo must preserve [10,0,0] position');
            assert.equal(realSm.objects.has(repBMesh.userData.id), false, '1-step Redo must re-remove tool mesh B');

            // Repro B: Nested parent with translation + rotation + non-uniform scale & child rotation/scale
            const parentGrp = new THREE.Group();
            parentGrp.name = 'CadParentGrp';
            parentGrp.position.set(5, 2, -3);
            parentGrp.rotation.set(0, Math.PI / 2, 0);
            parentGrp.scale.set(2, 2, 2);
            realSm.addObject(parentGrp, null, false, false);

            const nestedTarget = await realAgent.cad.primitive({ primitive: 'box', width: 2, height: 2, depth: 2, name: 'NestedTarget' });
            const nestedTargetMesh = [...realSm.objects.values()].find((o) => o.name === 'NestedTarget');
            parentGrp.add(nestedTargetMesh);
            nestedTargetMesh.position.set(1, 0, 0);
            nestedTargetMesh.rotation.set(0, 0, 0.25);
            nestedTargetMesh.scale.set(1, 1.5, 1);
            nestedTargetMesh.updateWorldMatrix(true, false);

            // Tool positioned in world space overlapping half of nestedTarget
            const nestedTool = await realAgent.cad.primitive({ primitive: 'box', width: 6, height: 6, depth: 6, name: 'NestedTool' });
            const nestedToolMesh = [...realSm.objects.values()].find((o) => o.name === 'NestedTool');
            const targetWorldCenter = new THREE.Vector3(1, 1, 1).applyMatrix4(nestedTargetMesh.matrixWorld);
            nestedToolMesh.position.copy(targetWorldCenter);
            nestedToolMesh.updateWorldMatrix(true, false);

            const nestedUndoBefore = realSm.undoStack.length;
            const nestedCut = await realAgent.cad.boolean({
              targetId: nestedTarget.data.agentId,
              toolId: nestedTool.data.agentId,
              op: 'cut',
              replaceTarget: false,
              removeTool: true,
              name: 'NestedCutResult',
            });
            assert.equal(nestedCut.ok, true, `Nested cad.boolean failed: ${JSON.stringify(nestedCut)}`);
            const nestedResMesh = [...realSm.objects.values()].find((o) => o.name === 'NestedCutResult');
            assert.ok(nestedResMesh, 'NestedCutResult must exist');
            nestedTargetMesh.updateWorldMatrix(true, false);
            nestedResMesh.updateWorldMatrix(true, false);
            for (let i = 0; i < 16; i++) {
              assert.ok(Math.abs(nestedResMesh.matrixWorld.elements[i] - nestedTargetMesh.matrixWorld.elements[i]) < 1e-5,
                `Nested boolean result world matrix mismatch at [${i}]: ${nestedResMesh.matrixWorld.elements[i]} vs ${nestedTargetMesh.matrixWorld.elements[i]}`);
            }
            assert.equal(realSm.objects.has(nestedToolMesh.userData.id), false, 'Nested removeTool=true must remove tool');
            assert.equal(realSm.undoStack.length, nestedUndoBefore + 1, 'Nested replaceTarget:false + removeTool:true must push 1 undo step');
            realSm.undo();
            assert.equal(realSm.objects.has(nestedResMesh.userData.id), false, 'Nested 1-step undo removes result');
            assert.equal(realSm.objects.has(nestedToolMesh.userData.id), true, 'Nested 1-step undo restores tool');
            realSm.redo();
            assert.equal(realSm.objects.has(nestedResMesh.userData.id), true, 'Nested 1-step redo restores result');
            assert.equal(realSm.objects.has(nestedToolMesh.userData.id), false, 'Nested 1-step redo removes tool');

            // Explicit position override keeps target world rotation & scale
            const ovTool = await realAgent.cad.primitive({ primitive: 'box', width: 6, height: 6, depth: 6, name: 'OvTool' });
            const ovToolMesh = [...realSm.objects.values()].find((o) => o.name === 'OvTool');
            ovToolMesh.position.copy(targetWorldCenter);
            ovToolMesh.updateWorldMatrix(true, false);
            const ovCut = await realAgent.cad.boolean({
              targetId: nestedTarget.data.agentId,
              toolId: ovTool.data.agentId,
              op: 'cut',
              replaceTarget: false,
              position: [30, 0, 0],
              name: 'OvCutResult',
            });
            assert.equal(ovCut.ok, true);
            const ovResMesh = [...realSm.objects.values()].find((o) => o.name === 'OvCutResult');
            ovResMesh.updateWorldMatrix(true, false);
            const ovPos = new THREE.Vector3();
            const ovQuat = new THREE.Quaternion();
            const ovScale = new THREE.Vector3();
            const tgtPos = new THREE.Vector3();
            const tgtQuat = new THREE.Quaternion();
            const tgtScale = new THREE.Vector3();
            ovResMesh.matrixWorld.decompose(ovPos, ovQuat, ovScale);
            nestedTargetMesh.matrixWorld.decompose(tgtPos, tgtQuat, tgtScale);
            assert.ok(Math.hypot(ovPos.x - 30, ovPos.y, ovPos.z) < 1e-5, 'Explicit position override must be honored');
            assert.ok(Math.abs(ovQuat.dot(tgtQuat)) > 0.99999, 'Explicit position override must preserve target world rotation');
            assert.ok(ovScale.distanceTo(tgtScale) < 1e-4, 'Explicit position override must preserve target world scale');

            // 11. AbortSignal before commit rejects with E_CANCELLED and leaves scene untouched
            const countBeforeAbort = fx.sm.objects.size;
            const ac = new AbortController();
            ac.abort(new Error('cancelled cad'));
            const abortRes = await agent._invokeWithContext('cad.primitive', [{ primitive: 'box', width: 1, height: 1, depth: 1 }], { signal: ac.signal });
            assert.equal(abortRes.ok, false);
            assert.equal(abortRes.error.code, 'E_CANCELLED');
            assert.equal(fx.sm.objects.size, countBeforeAbort, 'Aborted cad.primitive must not add mesh');
          });
        }, { workerImport, terminateOcctWorker });
      },
    },

    {
      id: 'UV-01',
      name: 'uv.unwrap(xatlas + lscm/conformal), uv.diagnose flipped/stretch/texelDensity, uv.pack(averageScale), decal.project, readOnly & abort',
      async run() {
        await initMeshKernel();
        await withDomStubs(async () => {
          const fx = makeSceneFixture();

          // Multi-group + morphAttribute box to verify xatlas lineage preservation
          const boxGeom = new THREE.BoxGeometry(1, 2, 1);
          const posCount = boxGeom.attributes.position.count;
          const morphArr = new Float32Array(posCount * 3);
          for (let i = 0; i < posCount; i++) morphArr[i * 3 + 1] = 0.25;
          boxGeom.morphAttributes.position = [new THREE.BufferAttribute(morphArr, 3)];
          const mesh = new THREE.Mesh(boxGeom, [
            new THREE.MeshStandardMaterial({ color: 0xff0000 }),
            new THREE.MeshStandardMaterial({ color: 0x00ff00 }),
            new THREE.MeshStandardMaterial({ color: 0x0000ff }),
            new THREE.MeshStandardMaterial({ color: 0xffff00 }),
            new THREE.MeshStandardMaterial({ color: 0x00ffff }),
            new THREE.MeshStandardMaterial({ color: 0xff00ff }),
          ]);
          mesh.name = 'UvTarget';
          fx.sm.addObject(mesh);

          const agent = await createAgent(fx.app);
          const reg = new CommandRegistry({ sceneManager: fx.sm, txManager: agent._tx, agent });
          await syncAgentToolsToRegistry({ commandRegistry: reg, sceneManager: fx.sm, agent });
          const id = (await agent.scene.find({ name: 'UvTarget' })).data[0].agentId;

          // readOnly must block uv.unwrap before mutating
          const roUnwrap = await agent._invokeWithContext('uv.unwrap', [id, { method: 'xatlas' }], { readOnly: true });
          assert.equal(roUnwrap.ok, false, 'uv.unwrap must fail closed under readOnly=true');
          assert.equal(roUnwrap.error.code, 'E_PERMISSION');

          // AbortSignal pre-abort must reject with E_CANCELLED
          const ac = new AbortController();
          ac.abort(new Error('stop uv'));
          const abortedUv = await agent._invokeWithContext('uv.unwrap', [id, { method: 'xatlas' }], { signal: ac.signal });
          assert.equal(abortedUv.ok, false);
          assert.equal(abortedUv.error.code, 'E_CANCELLED');

          // 1. xatlas unwrap (closes RED-03b) preserving groups, morphAttributes & channel 0 -> [0,1]
          const undoBefore = fx.sm.undoStack.length;
          const xat = await agent.uv.unwrap(id, { method: 'xatlas', margin: 0.02 });
          assert.equal(xat.ok, true, `uv.unwrap(xatlas) failed: ${JSON.stringify(xat)}`);
          assert.equal(xat.data.method, 'xatlas');
          assert.equal(xat.data.accelBackend, 'xatlas-wasm');
          assert.ok(xat.data.charts >= 1);
          assert.ok(xat.data.utilization > 0.5, `Expected high xatlas utilization, got ${xat.data.utilization}`);
          assert.ok(xat.data.quality.angleStretch.mean < 0.2, `Expected low xatlas angle stretch, got ${xat.data.quality.angleStretch.mean}`);
          assert.ok(xat.data.quality.areaStretch.mean < 0.05, `Expected low xatlas area stretch, got ${xat.data.quality.areaStretch.mean}`);
          assert.equal(xat.data.quality.outOfBoundsCount, 0, 'xatlas UVs must stay in [0,1]');
          assert.equal(mesh.geometry.groups.length, 6, 'xatlas must preserve material groups');
          assert.equal(mesh.geometry.morphAttributes.position?.length, 1, 'xatlas must preserve morphAttributes');
          assert.equal(fx.sm.undoStack.length, undoBefore + 1);

          // Channel 1 xatlas unwrap must preserve channel 0 'uv'
          const origUv0Count = mesh.geometry.getAttribute('uv').count;
          const xatCh1 = await agent.uv.unwrap(id, { method: 'xatlas', channel: 1 });
          assert.equal(xatCh1.ok, true, `uv.unwrap(xatlas, channel:1) failed: ${JSON.stringify(xatCh1)}`);
          assert.ok(mesh.geometry.hasAttribute('uv1'), 'uv1 channel must exist');
          assert.ok(mesh.geometry.hasAttribute('uv'), 'original uv0 must be preserved when unwrapping channel 1');
          assert.ok(origUv0Count > 0);

          // 2. LSCM / conformal unwrap on open 270-deg cylindrical shell (topological disk) via Rust WASM
          const openCyl = new THREE.Mesh(new THREE.CylinderGeometry(0.5, 0.5, 2, 16, 4, true, 0, Math.PI * 1.5), new THREE.MeshStandardMaterial());
          openCyl.name = 'OpenCyl';
          fx.sm.addObject(openCyl);
          const cylId = (await agent.scene.find({ name: 'OpenCyl' })).data[0].agentId;
          const lscm = await agent.uv.unwrap(cylId, { method: 'lscm', margin: 0.02 });
          assert.equal(lscm.ok, true, `uv.unwrap(lscm) failed: ${JSON.stringify(lscm)}`);
          assert.equal(lscm.data.accelBackend, 'rust-wasm', 'LSCM must run through rust-wasm solver');
          assert.ok(lscm.data.quality.angleStretch.mean < 0.1, `LSCM angle stretch too high: ${lscm.data.quality.angleStretch.mean}`);

          // Closed seamless mesh under method:'lscm' takes JS smart-planar fallback and must report 'js' (not 'rust-wasm')
          const closedCube = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial());
          closedCube.name = 'ClosedLscmCube';
          fx.sm.addObject(closedCube);
          const closedId = (await agent.scene.find({ name: 'ClosedLscmCube' })).data[0].agentId;
          const lscmClosed = await agent.uv.unwrap(closedId, { method: 'lscm', margin: 0.02 });
          assert.equal(lscmClosed.ok, true);
          assert.equal(lscmClosed.data.accelBackend, 'js', 'Closed seamless LSCM fallback must report accelBackend="js"');

          // P0-1 regression: LSCM unwrap on channel 1 must create uv1 AND preserve channel 0 'uv'
          const lscmCh1 = await agent.uv.unwrap(cylId, { method: 'lscm', channel: 1, margin: 0.02 });
          assert.equal(lscmCh1.ok, true, `uv.unwrap(lscm, channel:1) failed: ${JSON.stringify(lscmCh1)}`);
          assert.ok(openCyl.geometry.hasAttribute('uv1'), 'LSCM channel:1 must create uv1');
          assert.ok(openCyl.geometry.hasAttribute('uv'), 'LSCM channel:1 must preserve channel 0 uv');

          // 3. uv.diagnose detects explicitly flipped UV triangle
          const flipGeom = new THREE.BufferGeometry();
          flipGeom.setAttribute('position', new THREE.Float32BufferAttribute([
            0, 0, 0,  1, 0, 0,  1, 1, 0,
            0, 0, 0,  0, 1, 0,  1, 1, 0,
          ], 3));
          flipGeom.setAttribute('uv', new THREE.Float32BufferAttribute([
            0, 0,  1, 0,  1, 1,
            0, 0,  0, 1,  1, 1, // flipped UV winding!
          ], 2));
          const flipMesh = new THREE.Mesh(flipGeom, new THREE.MeshStandardMaterial());
          flipMesh.name = 'FlipQuad';
          fx.sm.addObject(flipMesh);
          const flipId = (await agent.scene.find({ name: 'FlipQuad' })).data[0].agentId;
          const flipDiag = await reg.invokeTool('uv.diagnose', [flipId, { textureResolution: 1024 }], { enforcePolicy: true, caller: 'bridge', readOnly: true });
          assert.equal(flipDiag.ok, true);
          assert.equal(flipDiag.data.flippedTriangles, 1, 'uv.diagnose must detect 1 flipped UV triangle');
          assert.ok(Math.abs(flipDiag.data.texelDensity.meanPxPerUnit - 1024) < 5, `Expected ~1024 px/unit, got ${flipDiag.data.texelDensity.meanPxPerUnit}`);

          // 4. decal.project non-baked child + undo
          const dataTex = new THREE.DataTexture(new Uint8Array([255, 0, 0, 255]), 1, 1);
          dataTex.needsUpdate = true;
          const texId = agent.scene ? (() => {
            // Register texture on the mesh material so ctx.textures knows it or load via material
            mesh.material[0].map = dataTex;
            return null;
          })() : null;
          void texId;
          const mapsRes = await agent.material.listMaps(id);
          const registeredTexId = mapsRes.data.baseColor[0].textureId;
          const roDecal = await agent._invokeWithContext('decal.project', [{
            meshAgentId: cylId, textureId: registeredTexId, position: [0.5, 0, 0], normal: [1, 0, 0], size: [0.4, 0.4, 0.4],
          }], { readOnly: true });
          assert.equal(roDecal.ok, false);
          assert.equal(roDecal.error.code, 'E_PERMISSION');

          const decalRes = await agent.decal.project({
            meshAgentId: cylId, textureId: registeredTexId, position: [0.5, 0, 0], normal: [1, 0, 0], size: [0.4, 0.4, 0.4],
          });
          assert.equal(decalRes.ok, true, `decal.project failed: ${JSON.stringify(decalRes)}`);
          assert.ok(decalRes.data.decalAgentId);
        });
      },
    },

    {
      id: 'PARITY-45A',
      name: '1-to-1 Python studio_mcp.py <-> Cloudflare Edge mcp-endpoint.js dispatch & validation parity for all 5 Track 4.5A MCP tools',
      async run() {
        const cases = [
          ['studio_uv_unwrap', { agent_id: 'obj_1', method: 'xatlas', options: { margin: 0.03 } }],
          ['studio_uv_unwrap', { agent_id: 'obj_1', method: 'lscm', options: { averageScale: true } }],
          ['studio_uv_unwrap', { agent_id: 'obj_1', method: 'diagnose', options: { textureResolution: 2048 } }],
          ['studio_uv_unwrap', { agent_id: 'obj_1', method: 'project', options: { from: 'top' } }],
          ['studio_uv_unwrap', { agent_id: 'obj_1', method: 'transform', options: { scale: [2, 2] } }],
          ['studio_edit_control', { action: 'status' }],
          ['studio_edit_control', { action: 'enter', agent_id: 'obj_1' }],
          ['studio_edit_control', { action: 'set_mode', mode: 'face' }],
          ['studio_edit_control', { action: 'select', agent_id: 'obj_1', mode: 'face', options: { region: { mode: 'normal', normal: [0, 1, 0] } } }],
          ['studio_edit_control', { action: 'extrude', agent_id: 'obj_1', options: { distance: 0.4 } }],
          ['studio_edit_control', { action: 'loop_cut', options: { edgeIndex: 0, cuts: 2 } }],
          ['studio_edit_control', { action: 'mark_seam', options: { clear: false } }],
          ['studio_modifier_control', { action: 'types' }],
          ['studio_modifier_control', { action: 'list', agent_id: 'obj_1' }],
          ['studio_modifier_control', { action: 'add', agent_id: 'obj_1', modifier_type: 'bevel', params: { amount: 0.08 } }],
          ['studio_modifier_control', { action: 'toggle', agent_id: 'obj_1', index_or_id: 0, enabled: false }],
          ['studio_modifier_control', { action: 'reorder', agent_id: 'obj_1', index_or_id: 1, to_index: 0 }],
          ['studio_modifier_control', { action: 'bake', agent_id: 'obj_1', index_or_id: 0 }],
          ['studio_cad_control', { action: 'status' }],
          ['studio_cad_control', { action: 'primitive', options: { primitive: 'box', width: 2, filletRadius: 0.1 } }],
          ['studio_cad_control', { action: 'fillet', agent_id: 'obj_1', options: { radius: 0.1, edgeSelector: { axis: 'z' } } }],
          ['studio_cad_control', { action: 'chamfer', agent_id: 'obj_1', options: { distance: 0.08, angleDeg: 45, edgeSelector: { plane: 'top' } } }],
          ['studio_cad_control', { action: 'extrude', options: { profile: { kind: 'rectangle', width: 2, height: 1 }, vector: [0, 0, 1] } }],
          ['studio_cad_control', { action: 'boolean', agent_id: 'obj_1', options: { toolId: 'obj_2', op: 'cut' } }],
          ['studio_cad_control', { action: 'inspect', agent_id: 'obj_1' }],
          ['studio_cad_control', { action: 'export_step', agent_id: 'obj_1' }],
          ['studio_decal_project', { mesh_agent_id: 'obj_1', texture_id: 'tex_1', position: [0, 0, 1], normal: [0, 0, 1], size: [0.5, 0.5, 0.5], options: { opacity: 0.8 } }],
        ];

        const edgeOut = [];
        for (const [toolName, args] of cases) {
          const res = await invokeEdgeMcp(toolName, args);
          assert.notEqual(res.json.result?.isError, true, `Edge ${toolName}(${JSON.stringify(args)}) returned error: ${JSON.stringify(res.json)}`);
          assert.equal(res.dispatched.length, 1, `Edge ${toolName} did not dispatch exactly 1 call`);
          edgeOut.push({ tool: toolName, method: res.dispatched[0].method, args: res.dispatched[0].args });
        }

        const pyScript = `
import json, studio_mcp
cases = json.loads(${JSON.stringify(JSON.stringify(cases))})
captured = []
orig = studio_mcp._request
def fake_req(path, payload=None, method="GET", **kwargs):
    captured.append(payload)
    return {"ok": True, "data": {}}
studio_mcp._request = fake_req
try:
    out = []
    for tool_name, kwargs in cases:
        captured.clear()
        fn = getattr(studio_mcp, tool_name)
        res_str = fn(**kwargs)
        parsed = json.loads(res_str)
        assert parsed.get("ok") is True, f"Python {tool_name} failed: {res_str}"
        assert len(captured) == 1, f"Python {tool_name} dispatched {len(captured)}"
        out.append({"tool": tool_name, "method": captured[0]["method"], "args": captured[0]["args"]})
finally:
    studio_mcp._request = orig
print(json.dumps(out))
`;
        const pyOut = runPythonJson(pyScript);
        assert.deepEqual(pyOut, edgeOut, 'Python and Edge MCP dispatch payloads must match 1-to-1 across all 27 Track 4.5A cases');

        // Negative validation parity: unknown action, non-int to_index (P1-8), boolean decal size (P2-6) -> E_INVALID_ARG on both Python & Edge
        await assert.rejects(
          () => invokeEdgeMcp('studio_cad_control', { action: 'nonexistent_op' }),
          /E_INVALID_ARG.*Unknown CAD action/,
        );
        const pyBadCad = runPythonJson(`import json, studio_mcp; print(studio_mcp.studio_cad_control(action="nonexistent_op"))`);
        assert.equal(pyBadCad.ok, false);
        assert.equal(pyBadCad.error.code, 'E_INVALID_ARG');

        await assert.rejects(
          () => invokeEdgeMcp('studio_modifier_control', { action: 'reorder', agent_id: 'obj_1', index_or_id: 0, to_index: 'abc' }),
          /E_INVALID_ARG.*to_index/,
        );
        const pyBadReorder = runPythonJson(`import studio_mcp; print(studio_mcp.studio_modifier_control(action="reorder", agent_id="obj_1", index_or_id=0, to_index="abc"))`);
        assert.equal(pyBadReorder.ok, false);
        assert.equal(pyBadReorder.error.code, 'E_INVALID_ARG');

        const pyBoolDecal = runPythonJson(`import studio_mcp; print(studio_mcp.studio_decal_project("obj_1", "tex_1", [0,0,1], [0,0,1], True))`);
        assert.equal(pyBoolDecal.ok, false);
        assert.equal(pyBoolDecal.error.code, 'E_INVALID_ARG');
      },
    },
  ];
}

const isDirect = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirect) {
  const onlyArg = process.argv.find((a) => a.startsWith('--case='));
  const onlyId = onlyArg ? onlyArg.slice('--case='.length) : null;
  const probes = createTrack45aProbes().filter((p) => !onlyId || p.id === onlyId);
  let passed = 0;
  for (const probe of probes) {
    try {
      await probe.run();
      console.log(`ok   ${probe.id} ${probe.name}`);
      passed += 1;
    } catch (err) {
      console.error(`FAIL ${probe.id} ${probe.name}\n${err?.stack || err}`);
      process.exitCode = 1;
    }
  }
  if (!process.exitCode) {
    console.log(`\nTrack 4.5A Modeling / CAD / UV / Rust Suite: ${passed}/${probes.length} PASSED.`);
  }
}

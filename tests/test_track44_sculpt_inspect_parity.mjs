#!/usr/bin/env node
/**
 * Track 4.4 Acceptance & Parity Suite (SCULPT-01..06):
 *   SCULPT-01: Modular architecture (core geometry vs agent adapters), zero upward core->agent imports & acyclic ESM graph
 *   SCULPT-02: readOnly fail-closed on all mutating sculpt/paint tools while sculpt.diagnose stays allowed
 *   SCULPT-03: TxManager Undo/Redo for sculpt.buildClay, sculpt.fuseMeshes, paint.dirtyVertexColors, paint.curvatureTint, paint.strokePaths
 *   SCULPT-04: sculpt.voxelRemesh try/finally restore on throw & abortable loadImageElement / inspectSheet cleanup
 *   SCULPT-05: Python (studio_mcp.py) & Edge (cloudflare/mcp-endpoint.js) MCP parity for studio_sculpt_control / paint / inspect
 *   SCULPT-06: Legacy copilot-exec-worker / copilot-runtime sculptMode.enter & sculptMode.exit retirement
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import * as THREE from 'three';

import { SceneManager } from '../js/core/scene-manager.js';
import { CommandRegistry } from '../js/core/command-registry.js';
import { createAgent } from '../js/agent/agent-api.js';
import { syncAgentToolsToRegistry } from '../js/agent/agent-registry-sync.js';
import { __copilotRuntimeInternals as defaultRuntimeInternals } from '../js/ai/copilot-runtime.js';
import { handleMcpEndpoint } from '../cloudflare/mcp-endpoint.js';
import { ROOT, PYTHON_BIN, withDomStubs } from './track4/test_helpers.mjs';

async function loadOptionalModule(relPath) {
  const full = path.join(ROOT, relPath);
  if (!fs.existsSync(full)) return null;
  return import(pathToFileURL(full).href);
}

async function createSculptTestHost({ createAgentFn = createAgent, sculptMode = null } = {}) {
  const scene = new THREE.Scene();
  const sm = new SceneManager(scene);
  const cam = new THREE.PerspectiveCamera(45, 1.33, 0.1, 100);
  cam.name = 'MainCam';
  const target = new THREE.Vector3(0, 0, 0);
  const controls = { target, update: () => cam.lookAt(target) };
  const engine = {
    scene,
    camera: cam,
    controls,
    sceneManager: sm,
    transformControls: { object: null, detach() {} },
    markShadowDirty() {},
    requestRender() {},
    focusOnObject() {},
    renderer: {
      capabilities: { maxTextureSize: 4096 },
      domElement: { width: 512, height: 512 },
      autoClear: true,
      render() {},
    },
  };
  const cameraManager = {
    cameras: [],
    getCamera: () => null,
    getCameraEntry: () => null,
    listCameras: () => [],
    frameSelection: () => true,
  };
  const baseMesh = new THREE.Mesh(
    new THREE.SphereGeometry(0.5, 12, 10),
    new THREE.MeshStandardMaterial({ color: 0xcccccc }),
  );
  baseMesh.name = 'SculptTarget';
  sm.addObject(baseMesh, null, false, false);

  const app = { sceneManager: sm, engine, cameraManager, currentShadingMode: 'solid', sculptMode };
  let agent = null;
  let registry = null;
  let targetId = null;
  await withDomStubs(async () => {
    agent = await createAgentFn(app);
    registry = new CommandRegistry({ sceneManager: sm, txManager: agent._tx, agent });
    await syncAgentToolsToRegistry({ commandRegistry: registry, sceneManager: sm, agent });
    const tree = await agent.scene.tree();
    const item = tree?.data?.nodes?.find((n) => n.name === 'SculptTarget');
    targetId = item?.id || baseMesh.userData.agentId;
  });

  return { scene, sm, engine, app, registry, agent, baseMesh, targetId };
}

function findStaticCycles(dirs) {
  const files = [];
  for (const dir of dirs) {
    const absDir = path.join(ROOT, dir);
    if (!fs.existsSync(absDir)) continue;
    for (const entry of fs.readdirSync(absDir)) {
      if (entry.endsWith('.js')) files.push(path.join(absDir, entry));
    }
  }
  const graph = new Map();
  const importRe = /^\s*(?:import|export)\s+(?:[\s\S]*?\s+from\s+)?['"](\.[^'"]+)['"]/gm;
  for (const file of files) {
    const src = fs.readFileSync(file, 'utf8');
    const deps = [];
    for (const m of src.matchAll(importRe)) {
      const resolved = path.resolve(path.dirname(file), m[1]);
      if (fs.existsSync(resolved)) deps.push(resolved);
    }
    graph.set(file, deps);
  }
  const visited = new Set();
  const stack = new Set();
  const cycles = [];
  const dfs = (node, trail) => {
    visited.add(node);
    stack.add(node);
    for (const dep of graph.get(node) || []) {
      if (!graph.has(dep)) continue;
      if (stack.has(dep)) {
        const idx = trail.indexOf(dep);
        cycles.push(trail.slice(idx).concat(dep).map((p) => path.relative(ROOT, p)).join(' -> '));
      } else if (!visited.has(dep)) {
        dfs(dep, trail.concat(dep));
      }
    }
    stack.delete(node);
  };
  for (const file of files) {
    if (!visited.has(file)) dfs(file, [file]);
  }
  return cycles;
}

export function createTrack44Probes(deps = {}) {
  const createAgentFn = deps.createAgent || createAgent;
  const runtimeInternals = deps.runtimeInternals || defaultRuntimeInternals;

  return [
    {
      id: 'SCULPT-01',
      title: 'Modular separation (core geometry vs agent adapters), zero core->agent imports & acyclic ESM graph',
      async run() {
        const requiredModules = [
          'js/core/geometry/sculpt-clay-ops.js',
          'js/core/geometry/sculpt-mesh-diagnostics.js',
          'js/core/geometry/silhouette-diff.js',
          'js/agent/agent-sculpt-tools.js',
          'js/agent/agent-polypaint-tools.js',
          'js/agent/agent-inspect.js',
        ];
        for (const rel of requiredModules) {
          assert.ok(fs.existsSync(path.join(ROOT, rel)), `Expected Track 4.4 module ${rel} to exist`);
        }

        // Core geometry modules must never import upward from js/agent/
        for (const rel of ['js/core/geometry/sculpt-clay-ops.js', 'js/core/geometry/sculpt-mesh-diagnostics.js', 'js/core/geometry/silhouette-diff.js']) {
          const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
          assert.ok(!/from\s+['"][^'"]*agent\//.test(src), `${rel} must not import from js/agent/`);
        }

        // agent-api.js must import canonical agent-sculpt-tools.js
        const apiSrc = fs.readFileSync(path.join(ROOT, 'js/agent/agent-api.js'), 'utf8');
        assert.ok(apiSrc.includes("from './agent-sculpt-tools.js'"), 'js/agent/agent-api.js must import createSculptTools from ./agent-sculpt-tools.js');

        // agent-inspect.js must import core diagnostics & silhouette-diff
        const inspectSrc = fs.readFileSync(path.join(ROOT, 'js/agent/agent-inspect.js'), 'utf8');
        assert.ok(inspectSrc.includes("from '../core/geometry/sculpt-mesh-diagnostics.js'"), 'agent-inspect.js must import diagnoseGeometry from core/geometry/sculpt-mesh-diagnostics.js');
        assert.ok(inspectSrc.includes("from '../core/geometry/silhouette-diff.js'"), 'agent-inspect.js must import computeSilhouetteDiffMetrics from core/geometry/silhouette-diff.js');

        // Static import graph across js/agent and js/core/geometry must have 0 cycles
        const cycles = findStaticCycles(['js/agent', 'js/core/geometry']);
        assert.deepEqual(cycles, [], `Static ESM circular imports detected: ${cycles.join('; ')}`);

        // Canonical modules export expected functions cleanly
        const clayMod = deps.clayMod || await loadOptionalModule('js/core/geometry/sculpt-clay-ops.js');
        const diagMod = deps.diagMod || await loadOptionalModule('js/core/geometry/sculpt-mesh-diagnostics.js');
        const silMod = deps.silMod || await loadOptionalModule('js/core/geometry/silhouette-diff.js');
        assert.equal(typeof clayMod?.buildClayGeometry, 'function');
        assert.equal(typeof clayMod?.buildClayGeometryFromBalls, 'function');
        assert.equal(typeof diagMod?.removeMeshIslands, 'function');
        assert.equal(typeof diagMod?.diagnoseGeometry, 'function');
        assert.equal(typeof silMod?.computeSilhouetteDiffMetrics, 'function');

        // Unsupported primitive type in pure core module must throw E_INVALID_ARG (never ReferenceError)
        assert.throws(
          () => clayMod.buildClayGeometry([{ type: 'bogus_type' }]),
          (err) => err?.code === 'E_INVALID_ARG' && !(err instanceof ReferenceError),
          'buildClayGeometry must throw E_INVALID_ARG on unsupported primitive type',
        );
      },
    },
    {
      id: 'SCULPT-02',
      title: 'readOnly fail-closed on mutating sculpt/paint tools while sculpt.diagnose stays allowed',
      async run() {
        let enterCalls = 0;
        let exitCalls = 0;
        const fakeSculptMode = {
          isActive: false,
          targetMesh: null,
          enter(m) { enterCalls += 1; this.isActive = true; this.targetMesh = m; return true; },
          exit() { exitCalls += 1; this.isActive = false; this.targetMesh = null; },
          _buildSculptTopology() {},
        };
        const host = await createSculptTestHost({ createAgentFn, sculptMode: fakeSculptMode });
        const targetId = host.targetId;
        const beforeCount = host.sm.objects.size;
        const beforeUndo = host.sm.undoStack.length;

        // 1) Read-only sculpt.diagnose MUST succeed
        const diagRes = await host.agent._invokeWithContext('sculpt.diagnose', [targetId], {
          toolId: 'sculpt.diagnose',
          readOnly: true,
        });
        assert.equal(diagRes.ok, true, `sculpt.diagnose must succeed in readOnly mode: ${JSON.stringify(diagRes)}`);
        assert.ok(diagRes.data.verts > 0);

        // 2) Mutating sculpt & paint tools MUST fail closed with E_PERMISSION when readOnly=true
        const writeCalls = [
          ['sculpt.enter', [targetId]],
          ['sculpt.exit', []],
          ['sculpt.buildClay', [[{ type: 'sphere', center: [0, 0, 0], radius: 0.3 }], { gridRes: 16 }]],
          ['sculpt.smoothMesh', [targetId, { iterations: 1 }]],
          ['sculpt.removeIslands', [targetId, { keepTopN: 1 }]],
          ['sculpt.subdivide', [targetId, { levels: 1 }]],
          ['paint.dirtyVertexColors', [targetId, { strength: 0.5 }]],
          ['paint.curvatureTint', [targetId, { cavityStrength: 0.3 }]],
          ['paint.strokePaths', [targetId, [{ points: [[0, 0, 0.5]], color: '#ff0000', radius: 0.2 }]]],
        ];
        for (const [toolId, args] of writeCalls) {
          const res = await host.agent._invokeWithContext(toolId, args, { toolId, readOnly: true });
          assert.equal(res.ok, false, `${toolId} must fail closed under readOnly=true`);
          assert.equal(res.error?.code, 'E_PERMISSION', `${toolId} under readOnly=true must return E_PERMISSION, got ${res.error?.code}`);
        }
        assert.equal(enterCalls, 0, 'sculptMode.enter must not be invoked under readOnly=true');
        assert.equal(exitCalls, 0, 'sculptMode.exit must not be invoked under readOnly=true');
        assert.equal(host.sm.objects.size, beforeCount, 'readOnly sculpt calls must not add/remove objects');
        assert.equal(host.sm.undoStack.length, beforeUndo, 'readOnly sculpt/paint calls must not push undo entries');

        // 3) paint.projectGuideColors under readOnly=true must fail closed BEFORE attempting any image fetch
        const prevImage = globalThis.Image;
        let imageLoads = 0;
        globalThis.Image = class SpyImage {
          set src(_v) {
            imageLoads += 1;
            queueMicrotask(() => this.onerror?.());
          }
        };
        try {
          const guideRes = await host.agent._invokeWithContext(
            'paint.projectGuideColors',
            [targetId, { imageUrl: 'data:image/png;base64,AA==' }],
            { toolId: 'paint.projectGuideColors', readOnly: true },
          );
          assert.equal(imageLoads, 0, 'paint.projectGuideColors under readOnly=true must NOT load image before failing closed');
          assert.equal(guideRes.ok, false, 'paint.projectGuideColors must fail closed under readOnly=true');
          assert.equal(guideRes.error?.code, 'E_PERMISSION', `paint.projectGuideColors must return E_PERMISSION, got ${guideRes.error?.code}`);
        } finally {
          if (prevImage === undefined) delete globalThis.Image;
          else globalThis.Image = prevImage;
        }
      },
    },
    {
      id: 'SCULPT-03',
      title: 'TxManager Undo/Redo for buildClay, fuseMeshes, dirtyVertexColors, curvatureTint & paint.strokePaths',
      async run() {
        const host = await createSculptTestHost({ createAgentFn });
        const targetId = host.targetId;
        const initialCount = host.sm.objects.size;

        await withDomStubs(async () => {
        // 1) sculpt.buildClay -> records TxManager undo entry and undo removes the clay mesh
        const clayRes = await host.agent.sculpt.buildClay(
          [{ type: 'sphere', center: [0, 0, 0], radius: 0.35 }],
          { name: 'UndoableClay', gridRes: 18, smoothIterations: 1 },
        );
        assert.equal(clayRes.ok, true, `buildClay failed: ${JSON.stringify(clayRes)}`);
        assert.equal(host.sm.objects.size, initialCount + 1);
        const topAfterClay = host.sm.undoStack[host.sm.undoStack.length - 1];
        assert.ok(topAfterClay?.isAgentCommand && topAfterClay?.txId, 'sculpt.buildClay must commit a TxManager AgentCommand with txId');

        const undoClay = await host.agent.undo();
        assert.equal(undoClay.ok, true);
        assert.equal(host.sm.objects.size, initialCount, 'agent.undo() must remove clay mesh created by sculpt.buildClay');

        // 1b) sculpt.fuseMeshes(keepOriginals=false) -> commits TxManager AgentCommand & undo restores both source meshes
        const fuseMeshB = new THREE.Mesh(
          new THREE.SphereGeometry(0.45, 10, 8),
          new THREE.MeshStandardMaterial({ color: 0xdddddd }),
        );
        fuseMeshB.name = 'FusePartner';
        fuseMeshB.position.set(0.35, 0, 0);
        host.sm.addObject(fuseMeshB, null, false, false);
        const treeAfterB = await host.agent.scene.tree();
        const partnerId = treeAfterB?.data?.nodes?.find((n) => n.name === 'FusePartner')?.id || fuseMeshB.userData.agentId;
        const countBeforeFuse = host.sm.objects.size;
        const fuseRes = await host.agent.sculpt.fuseMeshes([targetId, partnerId], {
          name: 'UndoableFused',
          voxelSize: 0.08,
          smoothIterations: 1,
          keepOriginals: false,
        });
        assert.equal(fuseRes.ok, true, `fuseMeshes failed: ${JSON.stringify(fuseRes)}`);
        assert.equal(host.sm.objects.size, countBeforeFuse - 1, 'fuseMeshes(keepOriginals=false) must replace 2 originals with 1 fused mesh');
        const topAfterFuse = host.sm.undoStack[host.sm.undoStack.length - 1];
        assert.ok(topAfterFuse?.isAgentCommand && topAfterFuse?.txId, 'sculpt.fuseMeshes must commit a TxManager AgentCommand with txId');
        const undoFuse = await host.agent.undo();
        assert.equal(undoFuse.ok, true);
        assert.equal(host.sm.objects.size, countBeforeFuse, 'agent.undo() must restore both original meshes after sculpt.fuseMeshes');
        host.sm.removeObject(fuseMeshB, false);

        // 2) paint.curvatureTint -> records deep TxManager undo entry and undo restores original color state
        const hadColorBefore = Boolean(host.baseMesh.geometry.attributes.color);
        const tintRes = await host.agent.paint.curvatureTint(targetId, { cavityStrength: 0.5 });
        assert.equal(tintRes.ok, true, `curvatureTint failed: ${JSON.stringify(tintRes)}`);
        assert.ok(host.baseMesh.geometry.attributes.color, 'curvatureTint must populate vertex color attribute');
        const topAfterTint = host.sm.undoStack[host.sm.undoStack.length - 1];
        assert.ok(topAfterTint?.isAgentCommand && topAfterTint?.txId, 'paint.curvatureTint must commit a TxManager AgentCommand with txId');

        const afterTintColors = new Float32Array(host.baseMesh.geometry.attributes.color.array);

        // 3) paint.strokePaths -> modifies vertex color buffer and undo restores exact prior buffer
        const undoLenBeforeStroke = host.sm.undoStack.length;
        const strokeRes = await host.agent.paint.strokePaths(
          targetId,
          [{ points: [[0, 0, 0.5], [0.2, 0.1, 0.45]], color: '#ff2222', radius: 0.8, strength: 1.0 }],
          {},
        );
        assert.equal(strokeRes.ok, true, `paint.strokePaths failed: ${JSON.stringify(strokeRes)}`);
        assert.ok(strokeRes.data.verticesTouched > 0, 'paint.strokePaths must touch vertices');
        assert.equal(host.sm.undoStack.length, undoLenBeforeStroke + 1, 'paint.strokePaths must commit a TxManager AgentCommand with txId');
        const topAfterStroke = host.sm.undoStack[host.sm.undoStack.length - 1];
        assert.ok(topAfterStroke?.isAgentCommand && topAfterStroke?.txId, 'paint.strokePaths must commit a TxManager AgentCommand with txId');

        const afterStrokeColors = host.baseMesh.geometry.attributes.color.array;
        let maxDiff = 0;
        for (let i = 0; i < afterTintColors.length; i += 1) {
          maxDiff = Math.max(maxDiff, Math.abs(afterStrokeColors[i] - afterTintColors[i]));
        }
        assert.ok(maxDiff > 0.05, 'paint.strokePaths must visibly change vertex colors');

        const undoStroke = await host.agent.undo();
        assert.equal(undoStroke.ok, true);
        const restoredColors = host.baseMesh.geometry.attributes.color.array;
        let restoreDiff = 0;
        for (let i = 0; i < afterTintColors.length; i += 1) {
          restoreDiff = Math.max(restoreDiff, Math.abs(restoredColors[i] - afterTintColors[i]));
        }
        assert.ok(restoreDiff < 1e-5, `agent.undo() must restore vertex colors after paint.strokePaths (diff=${restoreDiff})`);

        // Undo curvatureTint back to clean state
        const undoTint = await host.agent.undo();
        assert.equal(undoTint.ok, true);
        assert.equal(Boolean(host.baseMesh.geometry.attributes.color), hadColorBefore, 'agent.undo() must revert curvatureTint color attribute');

        // 4) paint.dirtyVertexColors -> commits TxManager undo entry & undo/redo revert/reapply vertex color + material
        const undoLenBeforeDirty = host.sm.undoStack.length;
        const dirtyRes = await host.agent.paint.dirtyVertexColors(targetId, { strength: 0.6, contrast: 1.2 });
        assert.equal(dirtyRes.ok, true, `dirtyVertexColors failed: ${JSON.stringify(dirtyRes)}`);
        assert.equal(host.sm.undoStack.length, undoLenBeforeDirty + 1, 'paint.dirtyVertexColors must commit a TxManager AgentCommand with txId');
        const topAfterDirty = host.sm.undoStack[host.sm.undoStack.length - 1];
        assert.ok(topAfterDirty?.isAgentCommand && topAfterDirty?.txId, 'paint.dirtyVertexColors must commit a TxManager AgentCommand with txId');
        const undoDirty = await host.agent.undo();
        assert.equal(undoDirty.ok, true);
        assert.equal(Boolean(host.baseMesh.geometry.attributes.color), hadColorBefore, 'agent.undo() must revert dirtyVertexColors color attribute');
        const redoDirty = await host.agent.redo();
        assert.equal(redoDirty.ok, true);
        assert.ok(host.baseMesh.geometry.attributes.color, 'agent.redo() must reapply dirtyVertexColors color attribute');

        // 5) sculpt.guidedPass with smooth brush exercises buildVertexNeighbors cleanly (no ReferenceError)
        const guideTarget = new THREE.Mesh(
          new THREE.SphereGeometry(0.55, 10, 8),
          new THREE.MeshStandardMaterial({ color: 0xbbbbbb }),
        );
        guideTarget.name = 'GuideTarget';
        host.sm.addObject(guideTarget, null, false, false);
        const treeGuide = await host.agent.scene.tree();
        const guideTargetId = treeGuide?.data?.nodes?.find((n) => n.name === 'GuideTarget')?.id || guideTarget.userData.agentId;
        const guidedRes = await host.agent.sculpt.guidedPass(targetId, guideTargetId, { brush: 'smooth', passes: 1 });
        assert.equal(guidedRes.ok, true, `sculpt.guidedPass(smooth) must succeed: ${JSON.stringify(guidedRes)}`);
        host.sm.removeObject(guideTarget, false);
        });
      },
    },
    {
      id: 'SCULPT-04',
      title: 'sculpt.voxelRemesh restores sculptMode in finally on throw & abortable loadImageElement cleans up on abort',
      async run() {
        // 1) voxelRemesh throws -> sculptMode MUST be restored (inactive when previously inactive, or prevTarget when previously active)
        const fakeSculptMode = {
          isActive: false,
          targetMesh: null,
          voxelSize: 0.06,
          enter(m) { this.isActive = true; this.targetMesh = m; return true; },
          exit() { this.isActive = false; this.targetMesh = null; },
          voxelRemesh() { throw new Error('Simulated WASM voxelRemesh failure'); },
          _buildSculptTopology() {},
        };
        const host = await createSculptTestHost({ createAgentFn, sculptMode: fakeSculptMode });
        const targetId = host.targetId;

        const res1 = await host.agent.sculpt.voxelRemesh(targetId, { voxelSize: 0.05 });
        assert.equal(res1.ok, false, 'voxelRemesh must propagate error when sculptMode.voxelRemesh throws');
        assert.equal(fakeSculptMode.isActive, false, 'voxelRemesh finally must exit sculptMode when it was inactive before');
        assert.equal(fakeSculptMode.targetMesh, null, 'voxelRemesh finally must clear targetMesh when restoring inactive state');

        // Also verify restoring a previous active sculpt target
        const otherMesh = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial());
        fakeSculptMode.enter(otherMesh);
        const res2 = await host.agent.sculpt.voxelRemesh(targetId, { voxelSize: 0.05 });
        assert.equal(res2.ok, false);
        assert.equal(fakeSculptMode.isActive, true, 'voxelRemesh finally must preserve active sculptMode');
        assert.equal(fakeSculptMode.targetMesh, otherMesh, 'voxelRemesh finally must restore previous targetMesh');

        // 2) Abortable loadImageElement in agent-inspect.js cleans up onload/onerror/src immediately on AbortSignal
        const inspectMod = deps.inspectMod || await loadOptionalModule('js/agent/agent-inspect.js');
        assert.equal(typeof inspectMod?.loadImageElement, 'function', 'agent-inspect.js must export abortable loadImageElement(url, signal)');

        const prevImage = globalThis.Image;
        let createdImg = null;
        globalThis.Image = class FakeImage {
          constructor() {
            this.onload = null;
            this.onerror = null;
            this._src = '';
            this.removedSrc = false;
            createdImg = this;
          }
          set src(v) { this._src = v; }
          get src() { return this._src; }
          removeAttribute(name) { if (name === 'src') { this._src = ''; this.removedSrc = true; } }
        };
        try {
          const ac = new AbortController();
          const loadP = inspectMod.loadImageElement('data:image/png;base64,AA==', ac.signal);
          ac.abort(Object.assign(new Error('Cancelled inspect image load'), { code: 'E_CANCELLED' }));
          await assert.rejects(
            () => loadP,
            (err) => err?.code === 'E_CANCELLED' && /Cancelled inspect image load/.test(err?.message || ''),
            'loadImageElement must reject with E_CANCELLED when AbortSignal aborts',
          );
          assert.equal(createdImg.onload, null, 'loadImageElement abort must clear onload handler');
          assert.equal(createdImg.onerror, null, 'loadImageElement abort must clear onerror handler');
          assert.equal(createdImg.removedSrc, true, 'loadImageElement abort must clear img src attribute');

          // 3) End-to-end observe.inspectSheet(compare_ref) via agent._invokeWithContext receives reqCtx signal,
          //    cancels cleanly with E_CANCELLED, and restores camera/materials/helpers in finally
          createdImg = null;
          const origCamPos = host.engine.camera.position.clone();
          const origMat = host.baseMesh.material;
          const acSheet = new AbortController();
          let sheetRes = null;
          await withDomStubs(async () => {
            const origCreateEl = globalThis.document.createElement;
            globalThis.document.createElement = (tag) => {
              const el = origCreateEl(tag);
              if (tag === 'canvas') {
                el.width = 1024;
                el.height = 1024;
                el.getContext = () => ({
                  fillStyle: '', font: '', textBaseline: '',
                  fillRect() {}, clearRect() {}, drawImage() {}, fillText() {},
                  getImageData: () => ({ data: new Uint8ClampedArray(4) }),
                  putImageData() {},
                });
                el.toDataURL = () => 'data:image/png;base64,AA==';
              }
              return el;
            };
            const p = host.agent._invokeWithContext(
              'observe.inspectSheet',
              [{ preset: 'compare_ref', agentId: targetId, refImage: 'data:image/png;base64,AA==' }],
              { toolId: 'observe.inspectSheet', signal: acSheet.signal },
            );
            await new Promise((r) => setTimeout(r, 5));
            acSheet.abort();
            sheetRes = await p;
          });
          assert.equal(sheetRes.ok, false, 'observe.inspectSheet must fail when signal aborts');
          assert.equal(sheetRes.error?.code, 'E_CANCELLED', `observe.inspectSheet abort must return E_CANCELLED, got ${sheetRes.error?.code}`);
          assert.equal(createdImg?.removedSrc, true, 'observe.inspectSheet abort must cancel underlying image load');
          assert.deepEqual(host.engine.camera.position.toArray(), origCamPos.toArray(), 'observe.inspectSheet finally must restore camera position on abort');
          assert.equal(host.baseMesh.material, origMat, 'observe.inspectSheet finally must restore original mesh material on abort');
        } finally {
          if (prevImage === undefined) delete globalThis.Image;
          else globalThis.Image = prevImage;
        }
      },
    },
    {
      id: 'SCULPT-05',
      title: 'Python (studio_mcp.py) & Edge (cloudflare/mcp-endpoint.js) parity for studio_sculpt_control / paint / inspect',
      async run() {
        // Capture Edge MCP forwarded commands for studio_sculpt_control, studio_paint_control, studio_inspect_visual
        const edgeForwarded = [];
        const makeEdgeEnv = () => ({
          BRIDGE_HUB: {
            idFromName: () => 'hub-id',
            get: () => ({
              fetch: async (reqOrUrl, init) => {
                const payload = typeof reqOrUrl?.json === 'function' ? await reqOrUrl.json() : JSON.parse(init.body);
                edgeForwarded.push({ method: payload.method, args: payload.args });
                const data = payload.method === 'observe.inspectSheet'
                  ? {
                      preset: payload.args?.[0]?.preset || 'sculpt_qa',
                      width: 1024,
                      height: 1024,
                      agentId: payload.args?.[0]?.agentId || 'obj_1',
                      panels: [{ label: '1. FRONT' }],
                      diagnostics: { verts: 120, warnings: [] },
                      comparison: null,
                      dataUrl: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
                    }
                  : { echoed: payload.method };
                return new Response(JSON.stringify({ ok: true, data }), {
                  status: 200,
                  headers: { 'Content-Type': 'application/json' },
                });
              },
            }),
          },
          STUDIO_BRIDGE_TOKEN: 'test-bridge-token',
        });

        const callEdge = async (name, args) => {
          const req = new Request('https://studio.example/mcp?session=s1', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: 'Bearer test-bridge-token',
            },
            body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
          });
          const res = await handleMcpEndpoint(req, makeEdgeEnv(), new URL(req.url));
          return res.json();
        };

        const cases = [
          ['studio_sculpt_control', { action: 'build_clay', primitives: [{ type: 'sphere', center: [0, 0, 0], radius: 0.4 }], options: { gridRes: 24 } }],
          ['studio_sculpt_control', { action: 'fuse_meshes', agent_ids: ['obj_1', 'obj_2'], options: { keepOriginals: false } }],
          ['studio_sculpt_control', { action: 'diagnose', agent_id: 'obj_1' }],
          ['studio_sculpt_control', { action: 'remove_islands', agent_id: 'obj_1', options: { keepTopN: 1 } }],
          ['studio_paint_control', { action: 'curvature_tint', agent_id: 'obj_1', options: { cavityStrength: 0.4 } }],
          ['studio_paint_control', { action: 'stroke_paths', agent_id: 'obj_1', paths: [{ points: [[0, 0, 0]], color: '#ff0000', radius: 0.1 }] }],
          ['studio_inspect_visual', { preset: 'sculpt_qa', agent_id: 'obj_1', shading: 'clay' }],
        ];
        for (const [tool, args] of cases) {
          const out = await callEdge(tool, args);
          assert.ok(!out.result?.isError, `Edge ${tool}(${args.action || args.preset}) failed: ${JSON.stringify(out)}`);
        }
        const badEdge = await callEdge('studio_sculpt_control', { action: 'nonexistent_op', agent_id: 'obj_1' });
        assert.equal(badEdge.result?.isError, true, 'Edge studio_sculpt_control must reject unknown action');

        // Run identical calls through Python studio_mcp.py and assert 1-to-1 forwarded method & args parity
        const pyScript = `
import json, studio_mcp
forwarded = []
def fake_req(ep, data=None, method="GET", timeout_s=None):
    forwarded.append({"method": data["method"], "args": data["args"]})
    if data["method"] == "observe.inspectSheet":
        return {"ok": True, "data": {
            "preset": data["args"][0].get("preset", "sculpt_qa"),
            "width": 1024, "height": 1024, "agentId": data["args"][0].get("agentId", "obj_1"),
            "panels": [{"label": "1. FRONT"}], "diagnostics": {"verts": 120, "warnings": []},
            "comparison": None,
            "dataUrl": "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="
        }}
    return {"ok": True, "data": {"echoed": data["method"]}}
studio_mcp._request = fake_req

studio_mcp.studio_sculpt_control(action="build_clay", primitives=[{"type": "sphere", "center": [0, 0, 0], "radius": 0.4}], options={"gridRes": 24})
studio_mcp.studio_sculpt_control(action="fuse_meshes", agent_ids=["obj_1", "obj_2"], options={"keepOriginals": False})
studio_mcp.studio_sculpt_control(action="diagnose", agent_id="obj_1")
studio_mcp.studio_sculpt_control(action="remove_islands", agent_id="obj_1", options={"keepTopN": 1})
studio_mcp.studio_paint_control(action="curvature_tint", agent_id="obj_1", options={"cavityStrength": 0.4})
studio_mcp.studio_paint_control(action="stroke_paths", agent_id="obj_1", paths=[{"points": [[0, 0, 0]], "color": "#ff0000", "radius": 0.1}])
studio_mcp.studio_inspect_visual(preset="sculpt_qa", agent_id="obj_1", shading="clay")
bad = json.loads(studio_mcp.studio_sculpt_control(action="nonexistent_op", agent_id="obj_1"))
assert bad["ok"] is False and bad["error"]["code"] == "E_INVALID_ARG"
print(json.dumps(forwarded))
`;
        const pyOut = execFileSync(PYTHON_BIN, ['-c', pyScript], { cwd: ROOT, encoding: 'utf8' }).trim();
        const pyForwarded = JSON.parse(pyOut);
        assert.deepEqual(pyForwarded, edgeForwarded, 'Python and Edge MCP forwarded method/args must match 1-to-1 for sculpt/paint/inspect');
      },
    },
    {
      id: 'SCULPT-06',
      title: 'Legacy copilot-exec-worker & copilot-runtime sculptMode.enter/exit retirement',
      async run() {
        const { resolveLiveCommand, LIVE_COMMAND_META } = runtimeInternals;
        assert.equal(LIVE_COMMAND_META['sculptMode.enter'], undefined, 'sculptMode.enter must be removed from LIVE_COMMAND_META');
        assert.equal(LIVE_COMMAND_META['sculptMode.exit'], undefined, 'sculptMode.exit must be removed from LIVE_COMMAND_META');
        const fakeCtx = { sculptMode: { enter() { return 'LEAK'; }, exit() { return 'LEAK'; } } };
        assert.throws(
          () => resolveLiveCommand('sculptMode.enter', fakeCtx),
          (err) => err?.code === 'E_PERMISSION',
          'resolveLiveCommand must reject removed sculptMode.enter with E_PERMISSION',
        );
        assert.throws(
          () => resolveLiveCommand('sculptMode.exit', fakeCtx),
          (err) => err?.code === 'E_PERMISSION',
          'resolveLiveCommand must reject removed sculptMode.exit with E_PERMISSION',
        );
        const workerSrc = fs.readFileSync(path.join(ROOT, 'js/ai/copilot-exec-worker.js'), 'utf8');
        assert.ok(!workerSrc.includes("'sculptMode.enter'"), 'copilot-exec-worker.js must not queue removed sculptMode.enter');
        assert.ok(!workerSrc.includes("'sculptMode.exit'"), 'copilot-exec-worker.js must not queue removed sculptMode.exit');
      },
    },
  ];
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname);
if (isMain) {
  const probes = createTrack44Probes();
  let pass = 0;
  let fail = 0;
  for (const probe of probes) {
    const t0 = Date.now();
    try {
      await probe.run();
      pass += 1;
      console.log(`PASS  ${probe.id} (${Date.now() - t0}ms) — ${probe.title}`);
    } catch (err) {
      fail += 1;
      console.error(`FAIL  ${probe.id} (${Date.now() - t0}ms) — ${err?.message || err}`);
    }
  }
  console.log(`\nSUMMARY (4.4): total=${probes.length} PASS=${pass} FAIL=${fail}`);
  if (fail > 0) process.exit(1);
}

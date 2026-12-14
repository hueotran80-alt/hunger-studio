import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as THREE from 'three';
import {
  buildClayGeometry,
  buildClayGeometryFromBalls,
  removeMeshIslands,
  diagnoseGeometry,
  createSculptTools,
} from '../js/agent/agent-sculpt.js';
import { RapidStudio } from '../js/scripting/rapid-api.js';
import { TxManager, IdRegistry, LogBuffer, EventBus } from '../js/agent/agent-core.js';
import { createAgent } from '../js/agent/agent-api.js';
import { StudioBridge } from '../js/core/studio-bridge.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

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

function makeSceneFixture() {
  const scene = new THREE.Scene();
  const rootContainer = new THREE.Group();
  rootContainer.name = 'Root';
  scene.add(rootContainer);

  const selected = new Set();
  const objects = new Map();
  const sm = {
    scene,
    rootContainer,
    objects,
    selectedObjects: selected,
    activeObject: null,
    undoStack: [],
    redoStack: [],
    _listeners: new Map(),
    on(evt, fn) {
      if (!this._listeners.has(evt)) this._listeners.set(evt, new Set());
      this._listeners.get(evt).add(fn);
    },
    emit(evt, payload) {
      this._listeners.get(evt)?.forEach((fn) => fn(payload));
    },
    getSelectedObjects() { return [...selected]; },
    setSelection(list) {
      selected.clear();
      for (const o of list || []) selected.add(o);
      this.activeObject = (list && list[list.length - 1]) || null;
    },
    getActiveObject() { return this.activeObject; },
    addObject(obj, parent = null) {
      const target = parent || rootContainer;
      target.add(obj);
      if (!obj.userData) obj.userData = {};
      if (!obj.userData.id) obj.userData.id = obj.uuid;
      objects.set(obj.userData.id, obj);
      this.emit('objectAdded', { object: obj, parent: target });
      return obj;
    },
    resolveObject(nameOrId) {
      return objects.get(nameOrId) || scene.getObjectByName(String(nameOrId)) || null;
    },
    executeCommand(cmd) {
      cmd?.execute?.();
      this.undoStack.push(cmd);
      this.redoStack.length = 0;
    },
    canUndo() { return this.undoStack.length > 0; },
    canRedo() { return this.redoStack.length > 0; },
    undo() { const c = this.undoStack.pop(); c?.undo?.(); if (c) this.redoStack.push(c); },
    redo() { const c = this.redoStack.pop(); c?.execute?.(); if (c) this.undoStack.push(c); },
    clearHistory() { this.undoStack.length = 0; this.redoStack.length = 0; },
    requestRender() {},
  };

  const engine = {
    transformControls: { object: null, detach() {} },
    markShadowDirty() {},
    requestRender() {},
    focusOnObject() {},
  };
  const app = { sceneManager: sm, engine, currentShadingMode: 'solid' };
  const ctx = {
    app,
    engine,
    sceneManager: sm,
    log: new LogBuffer(),
    events: new EventBus(),
    ids: new IdRegistry('obj_'),
    changed() {},
    assignHierarchy(root) { root.traverse((o) => ctx.ids.assign(o)); },
    node(id) {
      let found = null;
      rootContainer.traverse((o) => { if (ctx.ids.assign(o) === id) found = o; });
      if (!found) throw new Error(`Not found: ${id}`);
      return found;
    },
    mesh(id) { return ctx.node(id); },
  };
  return { scene, rootContainer, sm, engine, app, ctx };
}

await test('Characterization 1: Sculpt clay, island removal, diagnoseGeometry & createSculptTools contract', async () => {
  const clay = buildClayGeometry([
    { type: 'capsule', a: [0, -0.2, 0], b: [0, 0.3, 0], radiusA: 0.3, radiusB: 0.25, smoothK: 0.06 },
  ], { gridRes: 32, smoothIterations: 1 });
  const diag = diagnoseGeometry(clay);
  assert.ok(diag.verts > 150 && diag.tris > 300);
  assert.equal(diag.openBoundaryEdges, 0);
  assert.equal(diag.nonManifoldEdges, 0);
  assert.ok(diag.symmetryScoreX >= 90);
  clay.dispose();

  const balls = buildClayGeometryFromBalls([[0, 0, 0, 0.4], [0, 0.3, 0, 0.25]], { gridRes: 24 });
  assert.ok(diagnoseGeometry(balls).connectedComponents.total >= 1);
  balls.dispose();

  const big = buildClayGeometry([[0, 0, 0, 0.6]], { gridRes: 24, smoothIterations: 1, removeIslands: false });
  const tiny = buildClayGeometry([[2.5, 0, 0, 0.14]], { gridRes: 16, smoothIterations: 1, removeIslands: false });
  const pA = big.attributes.position.array, pB = tiny.attributes.position.array;
  const iA = big.index.array, iB = tiny.index.array;
  const pos = new Float32Array(pA.length + pB.length);
  pos.set(pA, 0); pos.set(pB, pA.length);
  const idx = new Uint32Array(iA.length + iB.length);
  idx.set(iA, 0);
  for (let i = 0; i < iB.length; i++) idx[iA.length + i] = iB[i] + pA.length / 3;
  const combined = new THREE.BufferGeometry();
  combined.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  combined.setIndex(new THREE.BufferAttribute(idx, 1));
  const stripped = removeMeshIslands(combined, { keepTopN: 1, minVerts: 16 });
  assert.equal(stripped.componentsFound, 2);
  assert.equal(stripped.islandsRemoved, 1);
  assert.equal(stripped.afterVerts, pA.length / 3);
  big.dispose(); tiny.dispose(); combined.dispose(); stripped.geometry.dispose();

  const { ctx } = makeSceneFixture();
  const tools = createSculptTools(ctx);
  assert.deepEqual(Object.keys(tools.sculpt), [
    'enter', 'exit', 'buildClay', 'buildClayFromBalls', 'fuseMeshes', 'voxelRemesh',
    'subdivide', 'smoothMesh', 'removeIslands', 'diagnose', 'strokeBatch', 'strokePaths',
    'guidedPass', 'shrinkwrap',
  ]);
  assert.deepEqual(Object.keys(tools.paint), [
    'dirtyVertexColors', 'projectGuideColors', 'curvatureTint', 'strokePaths',
  ]);
  const built = await tools.sculpt.buildClay([{ type: 'sphere', center: [0, 0, 0], radius: 0.4 }], { gridRes: 20 });
  assert.ok(built.agentId && built.verts > 50);
  const d2 = tools.sculpt.diagnose(built.agentId);
  assert.equal(d2.openBoundaryEdges, 0);
});

await test('Characterization 2: RapidAPI _parseColor & active setColor/setEmissive vs shadowed behavior', () => {
  const { scene, sm, engine } = makeSceneFixture();
  const studio = new RapidStudio({ scene, sceneManager: sm, engine, THREE });

  // _parseColor defaults to 0x95a5a6
  assert.equal(studio._parseColor(undefined).getHex(), 0x95a5a6);

  // Active setColor (line 2781) mutates single/multi-material Mesh & plain {material}, defaults to 0x95a5a6
  const mesh = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial({ color: 0xffffff }));
  mesh.name = 'MyCube';
  sm.addObject(mesh);
  studio.setColor(mesh, '#ff0000');
  assert.equal(mesh.material.color.getHex(), 0xff0000);
  studio.setColor(mesh, undefined);
  assert.equal(mesh.material.color.getHex(), 0x95a5a6);

  const multiMesh = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), [
    new THREE.MeshStandardMaterial({ color: 0xffffff }),
    new THREE.MeshStandardMaterial({ color: 0xffffff }),
  ]);
  studio.setColor(multiMesh, '#00ff00');
  assert.equal(multiMesh.material[0].color.getHex(), 0x00ff00);
  assert.equal(multiMesh.material[1].color.getHex(), 0x00ff00);

  const plainObj = { material: new THREE.MeshStandardMaterial({ color: 0xffffff }) };
  studio.setColor(plainObj, '#0000ff');
  assert.equal(plainObj.material.color.getHex(), 0x0000ff);

  // Baseline defect locked by characterization: active setColor ignores string names and THREE.Group children
  mesh.material.color.setHex(0xffffff);
  assert.equal(studio.setColor('MyCube', '#123456'), 'MyCube');
  assert.equal(mesh.material.color.getHex(), 0xffffff, 'active L2781 setColor does not resolve string name');
  const grp = new THREE.Group();
  const child = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial({ color: 0xffffff }));
  grp.add(child);
  studio.setColor(grp, '#abcdef');
  assert.equal(child.material.color.getHex(), 0xffffff, 'active L2781 setColor does not traverse THREE.Group');

  // Active setEmissive (line 2796): skips BasicMaterial without .emissive, defaults missing color to 0x95a5a6
  studio.setEmissive(mesh, undefined, 2.5);
  assert.equal(mesh.material.emissive.getHex(), 0x95a5a6);
  assert.equal(mesh.material.emissiveIntensity, 2.5);
  const basic = { material: new THREE.MeshBasicMaterial({ color: 0xffffff }) };
  studio.setEmissive(basic, '#ff8800', 3.0);
  assert.equal('emissiveIntensity' in basic.material, false, 'active L2796 skips emissiveIntensity when material lacks .emissive');
});

await test('Characterization 3: DSL isolation in agent-exec-worker, executeIsolated & StudioBridge', async () => {
  const workerSrc = fs.readFileSync(path.join(ROOT, 'js/agent/agent-exec-worker.js'), 'utf8');
  assert.ok(!workerSrc.includes('simulationManager') && !workerSrc.includes('renderVideo'));
  assert.ok(workerSrc.includes('addExtrude') && workerSrc.includes('applyProceduralPBR') && workerSrc.includes('indexGeometry'));

  const prevWindow = globalThis.window;
  const prevFetch = globalThis.fetch;
  const prevDocument = globalThis.document;
  const prevObs = globalThis.MutationObserver;
  const prevAddEvt = globalThis.addEventListener;
  const prevRemEvt = globalThis.removeEventListener;
  const prevDispatch = globalThis.dispatchEvent;
  const fakeEl = () => ({ id: '', style: {}, dataset: {}, classList: { add() {}, remove() {} }, setAttribute() {}, appendChild() {}, remove() {}, addEventListener() {} });
  globalThis.window = globalThis;
  globalThis.addEventListener = () => {};
  globalThis.removeEventListener = () => {};
  globalThis.dispatchEvent = () => {};
  globalThis.MutationObserver = class { observe() {} disconnect() {} };
  globalThis.document = {
    getElementById: () => null,
    createElement: fakeEl,
    head: fakeEl(),
    body: fakeEl(),
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener() {},
  };
  try {
    const { app } = makeSceneFixture();
    const agent = await createAgent(app);

    // executeIsolated verifies worker CSP before spawning Worker
    globalThis.fetch = async () => ({ headers: new Headers({ 'content-security-policy': "default-src 'self'" }) });
    const badCsp = await agent.exec('return 1;');
    assert.equal(badCsp.ok, false);
    assert.equal(badCsp.error.code, 'E_PERMISSION');

    // Explicit tx blocks concurrent agent.exec with E_TX_CONFLICT
    const txRes = agent.tx.begin('open_tx', { explicit: true });
    const conflict = await agent.exec('return 1;');
    assert.equal(conflict.ok, false);
    assert.equal(conflict.error.code, 'E_TX_CONFLICT');
    agent.tx.rollback(txRes.txId);

    // StudioBridge case 'execute' fails closed when window.agent.exec is missing and routes when present
    const bridge = Object.create(StudioBridge.prototype);
    const savedAgent = globalThis.window.agent;
    globalThis.window.agent = {};
    const unavailable = await bridge.handleRequest({ action: 'execute', code: 'return 1;' });
    assert.equal(unavailable.success, false);
    assert.equal(unavailable.code, 'E_UNAVAILABLE');

    let called = false;
    globalThis.window.agent = {
      exec: async (code, opts) => { called = { code, opts }; return { ok: true, data: { value: 42 } }; },
    };
    const routed = await bridge.handleRequest({ action: 'execute', code: 'return 42;', timeoutMs: 5000 });
    assert.equal(routed.success, true);
    assert.equal(routed.isolated, true);
    assert.equal(called.code, 'return 42;');
    assert.equal(called.opts.timeout, 5000);
    globalThis.window.agent = savedAgent;
  } finally {
    globalThis.window = prevWindow;
    globalThis.fetch = prevFetch;
    if (prevAddEvt === undefined) delete globalThis.addEventListener;
    else globalThis.addEventListener = prevAddEvt;
    if (prevRemEvt === undefined) delete globalThis.removeEventListener;
    else globalThis.removeEventListener = prevRemEvt;
    if (prevDispatch === undefined) delete globalThis.dispatchEvent;
    else globalThis.dispatchEvent = prevDispatch;
    if (prevDocument === undefined) delete globalThis.document;
    else globalThis.document = prevDocument;
    if (prevObs === undefined) delete globalThis.MutationObserver;
    else globalThis.MutationObserver = prevObs;
  }
});

await test('Characterization 4: TxManager deep:false vs deep:true buffer rollback, late async mutation & 120s timer', async () => {
  const { sm, ctx } = makeSceneFixture();
  const tx = new TxManager(ctx);
  tx.install();

  const geom = new THREE.BoxGeometry(1, 1, 1);
  const mesh = new THREE.Mesh(geom, new THREE.MeshStandardMaterial());
  sm.addObject(mesh);
  const origPos0 = geom.attributes.position.array[0];
  assert.equal(origPos0, 0.5);

  // 1) deep:false restores transform, NOT in-place geometry array mutation (0.5 -> 44 remains 44)
  const shallowTx = tx.begin('shallow_in_place', { deep: false });
  mesh.position.x = 7;
  geom.attributes.position.array[0] = 44;
  tx.rollback(shallowTx.txId);
  assert.equal(mesh.position.x, 0);
  assert.equal(geom.attributes.position.array[0], 44, 'deep:false does NOT restore in-place TypedArray mutations');

  // 2) deep:true restores 0.5 -> 44 -> 0.5
  geom.attributes.position.array[0] = origPos0;
  const deepTx = tx.begin('deep_in_place', { deep: true });
  geom.attributes.position.array[0] = 44;
  tx.rollback(deepTx.txId);
  assert.equal(geom.attributes.position.array[0], 0.5, 'deep:true restores in-place TypedArray buffer');

  // 3) Uncancelled async callback still mutates live mesh after rollback
  let pendingAsync = null;
  const asyncTx = tx.begin('async_late', { deep: false });
  pendingAsync = Promise.resolve().then(() => { mesh.position.y = 99; });
  tx.rollback(asyncTx.txId);
  assert.equal(mesh.position.y, 0);
  await pendingAsync;
  assert.equal(mesh.position.y, 99, 'baseline lacks abort/revocation guard for callbacks firing after rollback');

  // 4) Explicit tx blocks second explicit tx and arms idle timer; rollback clears timer cleanly
  const ex1 = tx.begin('explicit_1', { explicit: true });
  assert.ok(tx._idleTimer !== null, 'explicit transaction arms 120s idle auto-commit timer');
  assert.throws(() => tx.begin('explicit_2', { explicit: true }), (e) => e?.code === 'E_TX_CONFLICT');
  tx.rollback(ex1.txId);
  geom.dispose();
  mesh.material.dispose();
});

console.log(`\nALL ${passed} TRACK 4 CHARACTERIZATION CHECKS PASSED`);

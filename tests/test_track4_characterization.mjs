import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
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
import { createMutationGuard } from '../js/core/mutation-guard.js';
import { createAgent } from '../js/agent/agent-api.js';
import { StudioBridge } from '../js/core/studio-bridge.js';
import { CommandRegistry } from '../js/core/command-registry.js';
import { ROOT, withDomStubs, makeSceneFixture } from './track4/test_helpers.mjs';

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
  ctx.ids = new IdRegistry('obj_');
  ctx.assignHierarchy = (root) => root.traverse((o) => ctx.ids.assign(o));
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

  assert.equal(studio._parseColor(undefined).getHex(), 0x95a5a6);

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

  mesh.material.color.setHex(0xffffff);
  assert.equal(studio.setColor('MyCube', '#123456'), 'MyCube');
  assert.equal(mesh.material.color.getHex(), 0xffffff, 'active L2781 setColor does not resolve string name');
  const grp = new THREE.Group();
  const child = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial({ color: 0xffffff }));
  grp.add(child);
  studio.setColor(grp, '#abcdef');
  assert.equal(child.material.color.getHex(), 0xffffff, 'active L2781 setColor does not traverse THREE.Group');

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

  const prevFetch = globalThis.fetch;
  await withDomStubs(async () => {
    const { app } = makeSceneFixture();
    const agent = await createAgent(app);

    globalThis.fetch = async () => ({ headers: new Headers({ 'content-security-policy': "default-src 'self'" }) });
    const badCsp = await agent.exec('return 1;');
    assert.equal(badCsp.ok, false);
    assert.equal(badCsp.error.code, 'E_PERMISSION');

    const txRes = agent.tx.begin('open_tx', { explicit: true });
    const conflict = await agent.exec('return 1;');
    assert.equal(conflict.ok, false);
    assert.equal(conflict.error.code, 'E_TX_CONFLICT');
    agent.tx.rollback(txRes.txId);

    const bridge = Object.create(StudioBridge.prototype);
    const unavailable = await bridge.handleRequest({ action: 'execute', code: 'return 1;' });
    assert.equal(unavailable.success, false);
    assert.equal(unavailable.code, 'E_UNAVAILABLE');

    let called = false;
    const reg = new CommandRegistry();
    reg.registerTool({
      id: 'exec',
      public: true,
      readOnly: false,
      txMode: 'staged',
      source: 'agent',
      handler: async (args = []) => {
        const [code, opts] = args;
        called = { code, opts };
        return { ok: true, data: { value: 42 } };
      },
    });
    globalThis.window.commandRegistry = reg;
    const routed = await bridge.handleRequest({ action: 'execute', code: 'return 42;', timeoutMs: 5000 });
    assert.equal(routed.success, true);
    assert.equal(routed.isolated, true);
    assert.equal(called.code, 'return 42;');
    assert.equal(called.opts.timeout, 5000);
    delete globalThis.window.commandRegistry;
  }).finally(() => {
    globalThis.fetch = prevFetch;
  });
});

await test('Characterization 4: TxManager deep:false vs deep:true buffer rollback, late async mutation & 120s timer', async () => {
  const { sm, engine } = makeSceneFixture();
  const tx = new TxManager({ sceneManager: sm, engine, log: new LogBuffer(), events: new EventBus() });
  tx.install();

  const geom = new THREE.BoxGeometry(1, 1, 1);
  const mesh = new THREE.Mesh(geom, new THREE.MeshStandardMaterial());
  sm.addObject(mesh);
  assert.equal(geom.attributes.position.array[0], 0.5);

  const shallowTx = tx.begin('shallow_in_place', { deep: false });
  mesh.position.x = 7;
  geom.attributes.position.array[0] = 44;
  tx.rollback(shallowTx.txId);
  assert.equal(mesh.position.x, 0);
  assert.equal(geom.attributes.position.array[0], 44, 'deep:false does NOT restore in-place TypedArray mutations');

  geom.attributes.position.array[0] = 0.5;
  const deepTx = tx.begin('deep_in_place', { deep: true });
  geom.attributes.position.array[0] = 44;
  tx.rollback(deepTx.txId);
  assert.equal(geom.attributes.position.array[0], 0.5, 'deep:true restores in-place TypedArray buffer');

  const ac = new AbortController();
  const guard = createMutationGuard({ txManager: tx, signal: ac.signal, label: 'async_late' });
  tx.begin('async_late', { deep: false, signal: ac.signal, ownerToken: guard.ownerToken });
  mesh.position.y = 12;
  const pendingAsync = Promise.resolve().then(() => {
    try { guard.guard(() => { mesh.position.y = 99; }); } catch {}
  });
  ac.abort('cancelled');
  assert.equal(mesh.position.y, 0);
  await pendingAsync;
  assert.equal(mesh.position.y, 0, 'abort/revocation guard blocks callbacks firing after rollback');
  guard.dispose();

  const ex1 = tx.begin('explicit_1', { explicit: true });
  assert.ok(tx._idleTimer !== null, 'explicit transaction arms 120s idle auto-rollback timer');
  assert.throws(() => tx.begin('explicit_2', { explicit: true }), (e) => e?.code === 'E_TX_CONFLICT');
  tx.rollback(ex1.txId);
  geom.dispose();
  mesh.material.dispose();
});

console.log(`\nALL ${passed} TRACK 4 CHARACTERIZATION CHECKS PASSED`);

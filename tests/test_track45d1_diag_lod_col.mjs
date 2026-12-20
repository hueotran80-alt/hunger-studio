#!/usr/bin/env node
/**
 * Track 4.5D-1 Runtime Verification Suite:
 *  - DIAG-01: Gap #4a repairMesh integrity, production geometry.userData.occtBrep guard,
 *             no dropMetadata, SkinnedMesh/modifier/LOD guards, honest accelBackend, Undo/Redo.
 *  - DIAG-02: LODManager enableAutoLOD/setMeshDetailLevel/disableAutoLOD lifecycle, tier switch,
 *             re-enable, root/child meshDetailFactor, cancellation during ensureKernel, eviction.
 *  - DIAG-03: Collections & View Layers CRUD + Undo/Redo + explicit root tx & non-explicit backfill.
 *  - DIAG-04: Independent CommandRegistry policy & txMode, adapter assertWritable probe, Python<->Edge parity.
 */
import { dataBlockRegistry } from '../js/core/data-blocks.js';
import { checkRepairData } from './track4/diag_repair_checks.mjs';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as THREE from 'three';

import { createAgent as defaultCreateAgent } from '../js/agent/agent-api.js';
import { LODManager as DefaultLODManager } from '../js/core/lod-manager.js';
import { initMeshKernel, isMeshKernelReady } from '../js/core/mesh-kernel-bridge.js';
import { makeSceneFixture, withDomStubs, invokeEdgeMcp, runPythonJson } from './track4/test_helpers.mjs';
import {
  makeDiagApp, setupAgentWithRegistry, buildRichTestMeshGeometry, buildHoleTriangleMeshGeometry,
} from './track4/diag_test_fixtures.mjs';

async function runDiag01(deps) {
  await withDomStubs(async () => {
    await initMeshKernel();
    assert.equal(isMeshKernelReady(), true, 'Rust mesh_kernel WASM must be ready');
    const fx = makeSceneFixture();
    const { realSm, app } = makeDiagApp(fx, deps.LODManager || DefaultLODManager);
    const richMesh = new THREE.Mesh(
      buildRichTestMeshGeometry(),
      [new THREE.MeshStandardMaterial({ color: 0xff0000 }), new THREE.MeshStandardMaterial({ color: 0x00ff00 })],
    );
    richMesh.name = 'RichMesh';
    realSm.addObject(richMesh, null, false, false);

    const holeMesh = new THREE.Mesh(buildHoleTriangleMeshGeometry(), new THREE.MeshStandardMaterial());
    holeMesh.name = 'HoleMesh';
    realSm.addObject(holeMesh, null, false, false);

    const { agent, registry } = await setupAgentWithRegistry(app, realSm, deps.createAgent || defaultCreateAgent);
    const richId = (await agent.scene.find({ name: 'RichMesh' })).data[0].agentId;
    const holeId = (await agent.scene.find({ name: 'HoleMesh' })).data[0].agentId;

    const origGeo = richMesh.geometry;
    const rMeshDiag = await registry.invokeTool('diag.mesh', [richId], { enforcePolicy: true, readOnly: true });
    assert.equal(rMeshDiag.ok, true);
    assert.equal(rMeshDiag.data.groupCount, 4);
    assert.ok(rMeshDiag.data.attributeNames.includes('uv1'));
    assert.ok(rMeshDiag.data.morphAttributeNames.includes('position'));

    // dropMetadata MUST be rejected (registry schema + adapter).
    await assert.rejects(
      () => registry.invokeTool('diag.repairMesh', [richId, { dropMetadata: true }], { enforcePolicy: true }),
      (e) => e?.code === 'E_INVALID_ARG',
      'dropMetadata must be rejected in 4.5D-1',
    );

    const rep = await registry.invokeTool('diag.repairMesh', [richId, {
      removeDegenerate: true, weld: true, preserveUvSeams: true, removeSmallIslands: true, minIslandVerts: 4, keepTopN: 1,
    }], { enforcePolicy: true });
    assert.equal(rep.ok, true, `repairMesh failed: ${rep.error?.message}`);
    assert.equal(rep.data.removedDegenerateTris, 1, 'Expected 1 degenerate tri removed');
    assert.ok(rep.data.removedIslands >= 1, 'Expected floating island removed');
    assert.equal(rep.data.accelBackend, 'js', 'UV seam conflict must use JS seam-aware weld and report accelBackend=js');
    const rg = richMesh.geometry;
    assert.ok(rg.attributes.uv1, 'repairMesh must preserve uv1 attribute');
    assert.ok(rg.attributes.color, 'repairMesh must preserve color attribute');
    assert.ok(rg.attributes.aCustom, 'repairMesh must preserve custom aCustom attribute');
    assert.equal(rg.morphAttributes.position?.length, 1, 'repairMesh must preserve morphAttributes.position');
    assert.ok(rg.groups.length >= 2, `repairMesh must preserve multi-material groups, got ${rg.groups.length}`);
    assert.deepEqual(rg.groups.map((g) => g.materialIndex).sort(), [0, 1], 'materialIndex 0 and 1 must be preserved');
    assert.equal(rg.userData?.tag, 'preserve-me', 'geometry.userData must be preserved');
    assert.equal(rg.userData?.customMeta?.ok, true, 'nested geometry.userData must be preserved');
    assert.ok(rg.attributes.position.count >= 8, `UV seam must stay split across differing UVs, got ${rg.attributes.position.count} verts`);

    assert.equal((await agent.undo()).ok, true);
    assert.equal(richMesh.geometry, origGeo, 'Undo must restore original geometry');
    assert.equal((await agent.redo()).ok, true);
    assert.equal(richMesh.geometry, rg, 'Redo must reapply repaired geometry');

    // Hole fill + honest Rust WASM backend on seam-free position-only mesh.
    const holeRep = await registry.invokeTool('diag.repairMesh', [holeId, {
      weld: true, removeDegenerate: true, fillSmallHoles: true, maxHoleEdges: 16,
    }], { enforcePolicy: true });
    assert.equal(holeRep.ok, true);
    assert.equal(holeRep.data.filledHoles, 1, 'Simple 3-edge boundary hole must be filled');
    assert.equal(holeRep.data.accelBackend, 'rust-wasm', 'Position-only seam-free mesh must use rust-wasm weld');

    const holeJs = await registry.invokeTool('diag.repairMesh', [holeId, { weld: true, forceJs: true }], { enforcePolicy: true });
    assert.equal(holeJs.ok, true);
    assert.equal(holeJs.data.accelBackend, 'js', 'forceJs=true must report accelBackend=js');

    // Fail-closed production OCCT B-Rep guard: mesh.geometry.userData.occtBrep (NOT cadMeta!).
    const cadMesh = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial());
    cadMesh.name = 'CadPart';
    cadMesh.geometry.userData = { occtBrep: 'DBRep_DrawableShape\n' };
    realSm.addObject(cadMesh, null, false, false);
    const cadId = (await agent.scene.find({ name: 'CadPart' })).data[0].agentId;
    assert.equal((await registry.invokeTool('diag.mesh', [cadId], { enforcePolicy: true, readOnly: true })).data.hasOcctBrep, true);
    const cadGeoBefore = cadMesh.geometry;
    const cadFail = await registry.invokeTool('diag.repairMesh', [cadId, {}], { enforcePolicy: true });
    assert.equal(cadFail.ok, false, 'geometry.userData.occtBrep must fail-closed with E_UNSUPPORTED');
    assert.equal(cadFail.error?.code, 'E_UNSUPPORTED', 'geometry.userData.occtBrep must fail-closed with E_UNSUPPORTED');
    assert.equal(cadMesh.geometry, cadGeoBefore, 'Failed repair must not mutate CAD mesh');

    // Fail-closed SkinnedMesh (topology change blocked; fixNormals-only allowed).
    const skinGeo = new THREE.BoxGeometry(1, 1, 1);
    const vc = skinGeo.attributes.position.count;
    skinGeo.setAttribute('skinIndex', new THREE.Uint16BufferAttribute(new Uint16Array(vc * 4), 4));
    const sw = new Float32Array(vc * 4);
    for (let i = 0; i < vc; i++) sw[i * 4] = 1;
    skinGeo.setAttribute('skinWeight', new THREE.Float32BufferAttribute(sw, 4));
    const skinned = new THREE.SkinnedMesh(skinGeo, new THREE.MeshStandardMaterial());
    skinned.name = 'SkinMesh';
    realSm.addObject(skinned, null, false, false);
    const skinId = (await agent.scene.find({ name: 'SkinMesh' })).data[0].agentId;
    assert.equal((await registry.invokeTool('diag.repairMesh', [skinId, { weld: true }], { enforcePolicy: true })).error?.code, 'E_UNSUPPORTED');
    assert.equal((await registry.invokeTool('diag.repairMesh', [skinId, {
      weld: false, removeDegenerate: false, removeSmallIslands: false, fillSmallHoles: false, fixNormals: true,
    }], { enforcePolicy: true })).ok, true, 'SkinnedMesh fixNormals-only must succeed');

    // Fail-closed modifierStack & Auto-LOD.
    const modMesh = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial());
    modMesh.name = 'ModMesh';
    modMesh.userData.modifierStack = [{ type: 'subsurf', levels: 1 }];
    realSm.addObject(modMesh, null, false, false);
    const modId = (await agent.scene.find({ name: 'ModMesh' })).data[0].agentId;
    assert.equal((await registry.invokeTool('diag.repairMesh', [modId, {}], { enforcePolicy: true })).error?.code, 'E_UNSUPPORTED');

    const lodMesh = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial());
    lodMesh.name = 'LodGuarded';
    lodMesh.userData.autoLOD = { enabled: true };
    realSm.addObject(lodMesh, null, false, false);
    const lodId = (await agent.scene.find({ name: 'LodGuarded' })).data[0].agentId;
    assert.equal((await registry.invokeTool('diag.repairMesh', [lodId, {}], { enforcePolicy: true })).error?.code, 'E_UNSUPPORTED');
  });
}

async function runDiag02(deps) {
  await withDomStubs(async () => {
    await initMeshKernel();
    const fx = makeSceneFixture();
    const { realSm, lodManager, app } = makeDiagApp(fx, deps.LODManager || DefaultLODManager);
    const group = new THREE.Group();
    group.name = 'TreeGroup';
    const childA = new THREE.Mesh(new THREE.SphereGeometry(1, 16, 12), new THREE.MeshStandardMaterial());
    childA.name = 'Trunk';
    const childB = new THREE.Mesh(new THREE.SphereGeometry(1, 16, 12), new THREE.MeshStandardMaterial());
    childB.name = 'Leaves';
    group.add(childA, childB);
    realSm.addObject(group, null, false, false);
    const origChildAGeo = childA.geometry;

    const { agent, registry } = await setupAgentWithRegistry(app, realSm, deps.createAgent || defaultCreateAgent);
    const grpId = (await agent.scene.find({ name: 'TreeGroup' })).data[0].agentId;

    const disposed = new Set();
    const trackDispose = (g) => {
      if (!g || g.__tracked) return g;
      g.__tracked = true;
      const orig = g.dispose.bind(g);
      g.dispose = () => { disposed.add(g); return orig(); };
      return g;
    };

    assert.equal((await registry.invokeTool('lod.enableAutoLOD', [grpId, { ratios: [1.0, 0.5, 0.25], distances: [0, 10, 20] }], { enforcePolicy: true })).ok, true);
    assert.equal(lodManager.managedRoots.has(group), true);
    const [, g1a, g2a] = childA.userData._autoLodGeoms.map(trackDispose);
    const baseA = trackDispose(childA.userData.baseGeometry);
    trackDispose(origChildAGeo);

    const cam = new THREE.PerspectiveCamera();
    cam.position.set(0, 0, 50);
    cam.updateMatrixWorld(true);
    lodManager.update(cam, 1.0);
    assert.equal(childA.userData._autoLodTier, 2);
    assert.equal(childA.geometry, g2a);
    const childId = (await agent.scene.find({ name: 'Trunk' })).data[0].agentId;
    for (const method of ['lod.enableAutoLOD','lod.disableAutoLOD']) {
      const nested = await registry.invokeTool(method, [childId], {enforcePolicy:true});
      assert.equal(nested.error?.code, 'E_TX_CONFLICT');
    }
    const refused = await registry.invokeTool('lod.setDetail', [grpId, 0.5], { enforcePolicy: true });
    assert.equal(refused.error?.code, 'E_TX_CONFLICT');
    assert.equal(childA.geometry, g2a);

    assert.equal((await registry.invokeTool('lod.enableAutoLOD', [grpId, { ratios: [1.0, 0.4, 0.15], distances: [0, 8, 16] }], { enforcePolicy: true })).ok, true);
    const [, g1b, g2b] = childA.userData._autoLodGeoms.map(trackDispose);
    assert.equal(disposed.has(g1a), false, 'Re-enable must NOT dispose g1a while held in Undo');
    assert.equal(disposed.has(g2a), false, 'Re-enable must NOT dispose g2a while held in Undo');

    await agent.undo();
    assert.equal(childA.userData._autoLodTier, 2, 'Undo re-enable must restore tier 2');
    assert.equal(childA.geometry, g2a);
    assert.equal(childA.userData._autoLodGeoms[1], g1a);
    await agent.redo();
    assert.equal(childA.userData._autoLodGeoms[1], g1b);

    assert.equal((await registry.invokeTool('lod.disableAutoLOD', [grpId], { enforcePolicy: true })).ok, true);
    assert.equal(lodManager.managedRoots.has(group), false);
    assert.equal(disposed.has(g1b), false, 'disableAutoLOD must NOT dispose g1b while held in Undo');
    assert.equal(disposed.has(g2b), false, 'disableAutoLOD must NOT dispose g2b while held in Undo');
    await agent.undo();
    assert.equal(lodManager.managedRoots.has(group), true, 'Undo disableAutoLOD must restore managedRoots');
    assert.equal(childA.userData._autoLodGeoms[1], g1b);
    await agent.redo();

    assert.equal((await registry.invokeTool('lod.setDetail', [grpId, 0.5], { enforcePolicy: true })).ok, true);
    const detGeoA = trackDispose(childA.geometry);
    assert.equal(group.userData.meshDetailFactor, 0.5);
    assert.equal(childA.userData.meshDetailFactor, 0.5);
    assert.equal(childB.userData.meshDetailFactor, 0.5);
    assert.equal((await registry.invokeTool('lod.setDetail', [grpId, 0.3], { enforcePolicy: true })).ok, true);
    assert.equal(disposed.has(detGeoA), false, 'setDetail must NOT dispose previous detGeoA while in Undo');
    await agent.undo();
    assert.equal(group.userData.meshDetailFactor, 0.5);
    assert.equal(childA.userData.meshDetailFactor, 0.5);
    assert.equal(childA.geometry, detGeoA);

    await agent.undo(); await agent.undo(); await agent.undo(); await agent.undo();
    assert.equal(childA.geometry, origChildAGeo);
    realSm.clearHistory();
    assert.equal(disposed.has(g1a), true, 'History eviction must dispose dead g1a');
    assert.equal(disposed.has(g2a), true, 'History eviction must dispose dead g2a');
    assert.equal(disposed.has(g1b), true, 'History eviction must dispose dead g1b');
    assert.equal(disposed.has(g2b), true, 'History eviction must dispose dead g2b');
    assert.equal(disposed.has(baseA), true, 'History eviction must dispose dead baseA');
    assert.equal(disposed.has(origChildAGeo), false, 'History eviction must NEVER dispose live origChildAGeo');

    // Cancellation during ensureKernel on setMeshDetailLevel & enableAutoLOD (F02).
    const ac = new AbortController();
    const cancelMesh = new THREE.Mesh(new THREE.SphereGeometry(1, 12, 8), new THREE.MeshStandardMaterial());
    cancelMesh.name = 'CancelMesh';
    realSm.addObject(cancelMesh, null, false, false);
    const cancelGeo = trackDispose(cancelMesh.geometry);
    const origEnsure = lodManager.ensureKernel.bind(lodManager);
    lodManager.ensureKernel = async () => {
      ac.abort(Object.assign(new Error('aborted during kernel init'), { name: 'AbortError', code: 'E_CANCELLED' }));
      return origEnsure();
    };
    await assert.rejects(
      () => lodManager.setMeshDetailLevel(cancelMesh, 0.4, { signal: ac.signal }),
      (e) => e?.name === 'AbortError' || e?.code === 'E_CANCELLED',
      'setMeshDetailLevel must abort when signal fires during ensureKernel',
    );
    assert.equal(cancelMesh.geometry, cancelGeo, 'Aborted setMeshDetailLevel must not mutate geometry');
    assert.equal(cancelMesh.userData.meshDetailFactor, undefined);
    assert.equal(disposed.has(cancelGeo), false);
    lodManager.ensureKernel = origEnsure;

    const ac2 = new AbortController();
    const cancelId = (await agent.scene.find({ name: 'CancelMesh' })).data[0].agentId;
    const undoBefore = realSm.undoStack.length;
    lodManager.ensureKernel = async () => {
      ac2.abort(Object.assign(new Error('aborted'), { name: 'AbortError', code: 'E_CANCELLED' }));
      return true;
    };
    const enAbort = await registry.invokeTool('lod.enableAutoLOD', [cancelId, {}], { enforcePolicy: true, signal: ac2.signal });
    assert.equal(enAbort.ok, false);
    assert.equal(enAbort.error?.code, 'E_CANCELLED');
    assert.equal(realSm.undoStack.length, undoBefore, 'Aborted enableAutoLOD must not push undo command');
    assert.equal(lodManager.managedRoots.has(cancelMesh), false);
    lodManager.ensureKernel = origEnsure;
  });
}

async function runDiag03(deps) {
  await withDomStubs(async () => {
    await initMeshKernel();
    const fx = makeSceneFixture();
    const { realSm, lodManager, app } = makeDiagApp(fx, deps.LODManager || DefaultLODManager);
    const box = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial());
    box.name = 'PropBox';
    realSm.addObject(box, null, false, false);
    const { agent, registry } = await setupAgentWithRegistry(app, realSm, deps.createAgent || defaultCreateAgent);
    const boxId = (await agent.scene.find({ name: 'PropBox' })).data[0].agentId;
    const cm = realSm.collectionManager;
    const snap0 = JSON.stringify(cm.toJSON());
    const initialId = cm.getObjectCollectionId(box);

    const created = await registry.invokeTool('collection.create', ['Props', '', { visible: true }], { enforcePolicy: true });
    assert.equal(created.ok, true);
    const colId = created.data.collectionId;
    assert.equal((await registry.invokeTool('collection.rename', [colId, 'HeroProps'], { enforcePolicy: true })).ok, true);
    assert.equal((await registry.invokeTool('collection.moveObject', [boxId, colId], { enforcePolicy: true })).ok, true);
    assert.equal((await registry.invokeTool('collection.setFlags', [colId, { visible: false, renderable: false, holdout: true }], { enforcePolicy: true })).ok, true);
    assert.equal(box.visible, false);
    assert.equal(box.userData.collectionRenderable, false);
    assert.equal(box.userData.collectionHoldout, true);
    await agent.undo();
    assert.equal(box.visible, true, 'Undo setFlags must restore effective visibility');
    assert.equal(box.userData.collectionRenderable, true);
    assert.equal(box.userData.collectionHoldout, false);
    await agent.redo();
    assert.equal(box.visible, false);
    assert.equal((await registry.invokeTool('collection.createViewLayer', ['ShadowPass'], { enforcePolicy: true })).ok, true);
    await agent.undo(); await agent.undo(); await agent.undo(); await agent.undo(); await agent.undo();
    assert.equal(JSON.stringify(cm.toJSON()), snap0, 'Undo chain must restore initial CollectionManager JSON');

    assert.equal(box.userData.collectionId, initialId, 'Undo must restore the object collection hint');
    assert.equal(dataBlockRegistry.get('collections', colId), null, 'Undo must retire the collection data block');
    assert.ok(dataBlockRegistry.getUsers('collections', initialId).includes(box.uuid));
    // Explicit root tx via CommandRegistry: nested collection.create + lod.enableAutoLOD -> rollback & commit->Undo/Redo.
    const sessCtx = { enforcePolicy: true, sessionToken: agent.session.token };
    const rootTx = (await registry.invokeTool('tx.begin', ['ExplicitRoot', { explicit: true }], sessCtx)).data;
    const rNestedCol = await registry.invokeTool('collection.create', ['NestedCol'], sessCtx);
    assert.equal(rNestedCol.ok, true);
    assert.equal((await registry.invokeTool('lod.enableAutoLOD', [boxId, {}], sessCtx)).ok, true);
    assert.equal(lodManager.managedRoots.has(box), true);
    assert.equal(typeof rootTx, 'string');
    assert.equal((await registry.invokeTool('tx.rollback', [rootTx], sessCtx)).data.txId, rootTx);
    assert.equal(cm.collections.has(rNestedCol.data.collectionId), false, 'Rollback of explicit root tx must remove nested collection');
    assert.equal(lodManager.managedRoots.has(box), false, 'Rollback of explicit root tx must remove nested Auto-LOD');

    const rootTx2 = (await registry.invokeTool('tx.begin', ['ExplicitRootCommit', { explicit: true }], sessCtx)).data;
    const rNestedCol2 = await registry.invokeTool('collection.create', ['CommittedNested'], sessCtx);
    assert.equal(rNestedCol2.ok, true);
    await registry.invokeTool('lod.enableAutoLOD', [boxId, {}], sessCtx);
    assert.equal(typeof rootTx2, 'string');
    assert.equal((await registry.invokeTool('tx.commit', [rootTx2], sessCtx)).data.txId, rootTx2);
    assert.equal(cm.collections.has(rNestedCol2.data.collectionId), true);
    assert.equal(lodManager.managedRoots.has(box), true);
    await agent.undo();
    assert.equal(cm.collections.has(rNestedCol2.data.collectionId), false, 'Undo of explicit root commit must revert collection');
    assert.equal(lodManager.managedRoots.has(box), false, 'Undo of explicit root commit must revert Auto-LOD');
    await agent.redo();
    assert.equal(cm.collections.has(rNestedCol2.data.collectionId), true, 'Redo must restore collection');
    assert.equal(lodManager.managedRoots.has(box), true, 'Redo must restore Auto-LOD');
    await agent.undo();

    let disposeCount = 0;
    await assert.rejects(() => agent._tx.run('Rollback a new object', () => {
      const transient = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshStandardMaterial());
      transient.geometry.addEventListener('dispose', () => disposeCount++);
      realSm.addObject(transient, null, false, false);
      throw new Error('discard transient');
    }), /discard transient/);
    assert.equal(disposeCount, 1, 'Dispose a discarded geometry exactly once');
    // Non-explicit outer tx.run + nested collection.create (ancestor backfill in TxManager.begin).
    const beforeNonExp = JSON.stringify(cm.toJSON());
    await assert.rejects(() => agent._tx.run('OuterNonExplicit', async () => {
      await agent._invokeWithContext('collection.create', ['EphemeralCol'], { ownerToken: agent._tx.activeOwnerToken });
      throw new Error('force-outer-rollback');
    }, { txMode: 'shallow' }), /force-outer-rollback/);
    assert.equal(JSON.stringify(cm.toJSON()), beforeNonExp, 'Rollback of non-explicit outer tx must revert nested collection');
  });
}

async function runDiag04(deps) {
  await withDomStubs(async () => {
    const fx = makeSceneFixture();
    const { realSm, app } = makeDiagApp(fx, deps.LODManager || DefaultLODManager);
    const { agent, registry } = await setupAgentWithRegistry(app, realSm, deps.createAgent || defaultCreateAgent);

    const readOnlyIds = ['diag.budget', 'diag.mesh', 'diag.scene', 'lod.status', 'collection.tree'];
    const deepIds = ['diag.repairMesh', 'lod.enableAutoLOD', 'lod.setDetail', 'lod.disableAutoLOD'];
    const shallowIds = [
      'collection.create', 'collection.rename', 'collection.remove', 'collection.moveObject',
      'collection.setFlags', 'collection.createViewLayer', 'collection.setActiveViewLayer',
    ];
    for (const id of readOnlyIds) assert.equal(registry._tools.get(id)?.txMode, 'none', `${id} txMode must be none`);
    for (const id of deepIds) assert.equal(registry._tools.get(id)?.txMode, 'deep', `${id} txMode must be deep`);
    for (const id of shallowIds) assert.equal(registry._tools.get(id)?.txMode, 'shallow', `${id} txMode must be shallow`);

    for (const id of [...deepIds, ...shallowIds]) {
      await assert.rejects(
        () => registry.invokeTool(id, ['missing_id', {}], { enforcePolicy: true, readOnly: true }),
        (e) => e?.code === 'E_PERMISSION',
        `Registry must block ${id} under readOnly`,
      );
    }
    assert.equal((await registry.invokeTool('diag.budget', [{}], { enforcePolicy: true, readOnly: true })).ok, true);
    assert.equal((await registry.invokeTool('lod.status', [], { enforcePolicy: true, readOnly: true })).ok, true);
    assert.equal((await registry.invokeTool('collection.tree', [], { enforcePolicy: true, readOnly: true })).ok, true);

    // Adapter-level assertWritable probe (bypasses CommandRegistry!).
    const directRes = await agent._invokeWithContext('diag.repairMesh', ['missing_id', {}], { readOnly: true });
    assert.equal(directRes.ok, false);
    assert.equal(directRes.error?.code, 'E_PERMISSION', 'Adapter assertWritable must reject readOnly before requireObject/lookup (got wrong error code)');

    const samples = [
      { action: 'diag_budget', options: { tier: 'product', onlyVisible: true } },
      { action: 'diag_mesh', agent_id: 'obj_1' },
      { action: 'diag_scene', options: { tier: 'mobile', topN: 5 } },
      { action: 'diag_repair_mesh', agent_id: 'obj_1', options: { weld: true, maxHoleEdges: 16 } },
      { action: 'lod_status', agent_id: '' },
      { action: 'lod_status', agent_id: 'obj_1' },
      { action: 'lod_enable', agent_id: 'obj_1', options: { ratios: [1, 0.5, 0.2] } },
      { action: 'lod_set_detail', agent_id: 'obj_1', factor: 0.5, options: { lockBorders: true } },
      { action: 'lod_disable', agent_id: 'obj_1' },
      { action: 'collection_tree' },
      { action: 'collection_create', name: 'Props', collection_id: '', options: { visible: true } },
      { action: 'collection_rename', collection_id: 'col_1', name: 'NewName' },
      { action: 'collection_remove', collection_id: 'col_1' },
      { action: 'collection_move_object', agent_id: 'obj_1', collection_id: 'col_1' },
      { action: 'collection_set_flags', collection_id: 'col_1', options: { visible: false, holdout: true } },
      { action: 'collection_create_view_layer', name: 'ShadowPass' },
      { action: 'collection_set_active_view_layer', view_layer_id: 'vl_main' },
    ];
    const invalid = [
      { action: 'lod_set_detail', agent_id: 'obj_1', factor: 1.1 },
      { action: 'lod_enable', agent_id: 'obj_1', options: { ratios: [1,0.25,0.5] } },
      { action: 'diag_repair_mesh', agent_id: 'obj_1', options: { weld: 'false' } },
      { action: 'diag_repair_mesh', agent_id: 'obj_1', options: { maxHoleEdges: 33 } },
      { action: 'diag_repair_mesh', agent_id: 'obj_1', options: { dropMetadata: true } },
      { action: 'collection_create', name: 'Demo', options: { visible: 1 } },
    ];
    // Run the registered Python wrapper in one interpreter. Only the transport is stubbed.
    const results = runPythonJson(`
import json, studio_mcp as m
def capture(path, payload, **kwargs):
    assert path == '/api/agent/call'
    return {'ok': True, 'method': payload['method'], 'args': payload['args']}
m._request = capture
cases = json.loads(${JSON.stringify(JSON.stringify([...samples, ...invalid]))})
print(json.dumps([json.loads(m.studio_diag_control(**case)) for case in cases]))
`);
    for (const [index, args] of samples.entries()) {
      const edge = await invokeEdgeMcp('studio_diag_control', args);
      assert.equal(edge.status, 200, `Edge failed for ${args.action}`);
      assert.equal(edge.dispatched.length, 1);
      const dispatched = edge.dispatched[0];
      const py = results[index];
      assert.equal(py.ok, true);
      assert.equal(py.method, dispatched.method, `Method mismatch for ${args.action}`);
      assert.deepEqual(py.args, dispatched.args, `Args mismatch for ${args.action}`);
    }
    for (const [index, args] of invalid.entries()) {
      assert.equal(results[samples.length + index].error?.code, 'E_INVALID_ARG', JSON.stringify(args));
      await assert.rejects(() => invokeEdgeMcp('studio_diag_control', args));
    }
    await assert.rejects(() => invokeEdgeMcp('studio_diag_control', { action: 'lod_set_detail', agent_id: 'obj_1', factor: 99 }));
    await assert.rejects(() => invokeEdgeMcp('studio_diag_control', { action: 'collection_set_flags', collection_id: 'col_1', options: { visible: 'yes' } }));
  });
}

export function createTrack45D1Probes(deps = {}) {
  return [
    { id: 'DIAG-01', run: () => runDiag01(deps) },
    { id: 'DIAG-02', run: () => runDiag02(deps) },
    { id: 'DIAG-03', run: () => runDiag03(deps) },
    { id: 'DIAG-05', run: () => checkRepairData(deps.repairMeshGeometry) },
    { id: 'DIAG-04', run: () => runDiag04(deps) },
  ];
}

if (path.resolve(process.argv[1] || '') === fileURLToPath(import.meta.url)) {
  let passed = 0;
  const probes = createTrack45D1Probes();
  for (const probe of probes) {
    try {
      await probe.run();
      console.log(`ok   ${probe.id}`);
      passed += 1;
    } catch (err) {
      console.error(`FAIL ${probe.id}\n${err?.stack || err}`);
      process.exitCode = 1;
    }
  }
  console.log(`\n${passed}/${probes.length} Track 4.5D-1 probes passed`);
}

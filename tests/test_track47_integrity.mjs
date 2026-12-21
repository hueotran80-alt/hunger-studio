import test from 'node:test';
import assert from 'node:assert/strict';
import * as T from 'three';
import { createSceneIntelTools } from '../js/agent/agent-scene-intel.js';
import { IdRegistry } from '../js/agent/agent-core.js';
import { serializeBridgeWireResponse } from '../js/core/studio-bridge.js';
import { makeSceneFixture, withDomStubs } from './track4/test_helpers.mjs';
import { createAgent } from '../js/agent/agent-api.js';
import { AICopilot } from '../js/ai/ai-copilot.js';

function fixture() {
  const scene = new T.Scene(), camera = new T.PerspectiveCamera(60, 1, 0.1, 100);
  const ids = new IdRegistry('obj_'), ac = new AbortController();
  const ctx = { engine: { scene, camera }, ids, execCtx: { signal: ac.signal } };
  function add(name, x, z, geometry = new T.BoxGeometry()) {
    const obj = new T.Mesh(geometry, new T.MeshBasicMaterial());
    obj.name = name;
    obj.position.set(x, 0, z);
    scene.add(obj);
    ids.assign(obj);
    return obj;
  }
  return { scene, add, ctx, ac, diag: createSceneIntelTools().diag };
}

test('F01 wire preserves typed diagnostic rows, without lifting other caps', () => {
  const objects = Array.from({length: 231}, (_, i) => ({agentId:'obj_' + (i + 1)}));
  const wire = method => JSON.parse(serializeBridgeWireResponse(1, {ok:true, data:{objects}}, 'agent', method)).data.objects;
  for (const method of ['diag.spatial','diag.framing']) assert.deepEqual(wire(method), objects);
  assert.equal(typeof wire('other')[200], 'string');
});

test('F02 targeted framing keeps non-target blockers, even with a one-row output', async () => {
  const {diag,ctx,add} = fixture();
  add('Target', 0, -8);
  add('Wall', 0, -4).scale.setScalar(3);
  for (const options of [{}, {targetIds:['obj_1']}, {maxObjects:1}]) {
    const r = await diag.framing(ctx,null,options);
    assert.equal(r.objects[0].occluded, true);
    assert.equal(r.objects[0].occludedBy.agentId, 'obj_2');
  }
});

test('P2-2 reject missing targetId, cameraId, targetIds and mixed lists', async () => {
  const {diag,ctx,add} = fixture();
  add('A',0,-8);
  const missing = 'obj_99999';
  for (const run of [() => diag.spatial(ctx,{targetId:missing}), () => diag.framing(ctx,missing),
    () => diag.framing(ctx,null,{targetIds:[missing]}), () => diag.framing(ctx,null,{targetIds:['obj_1',missing]})]) {
    await assert.rejects(run, {code:'E_NOT_FOUND'});
  }
});

test('F03 aligned solids overlap, touching and disjoint boxes do not', async () => {
  const {diag,ctx,add} = fixture();
  add('A',0,-8);
  const b = add('B',0,-8);
  for (const x of [1,1.2,0,0.1,0.35,0.65,0.9]) {
    b.position.x = x;
    const r = await diag.spatial(ctx);
    assert.equal(r.relations.some(v => v.relation === 'interpenetrating'), x < 1, 'offset ' + x);
  }
});

test('F04 dense surfaces have a bounded pair workload, or report incomplete', async () => {
  const {diag,ctx,add} = fixture();
  for(const z of [-4,-4.0015]) add('P',0,z,new T.PlaneGeometry(2,2,26,26));
  const r = await diag.spatial(ctx);
  assert.ok(r.workStats.trianglePairChecks > 0 && r.workStats.trianglePairChecks <= 250000);
  assert.ok(r.relations.some(x=>x.relation==='coplanar_zfight_risk') || r.truncationReasons.includes('MAX_TRIANGLE_PAIRS'));
});

test('F05 an external timer can abort after scene work begins', async () => {
  const {diag,ctx,add,ac} = fixture();
  for(let i=0;i<242;i++) add('M'+i,0,-6);
  let started = false;
  const first = ctx.engine.scene.children[0];
  const data = first.userData;
  Object.defineProperty(first,'userData',{get() {
    if(!started) setTimeout(()=>ac.abort(),1);
    started=true;
    return data;
  }});
  await assert.rejects(diag.spatial(ctx), {code:'E_CANCELLED'});
  assert.ok(started);
});

test('F06 target IDs cannot be shadowed by names', async () => {
  const {diag,ctx,add} = fixture();
  add('Target',0,-8);
  add('obj_1',-1,-4);
  const r = await diag.framing(ctx,null,{targetIds:['obj_1']});
  assert.deepEqual(r.objects.map(o=>o.agentId),['obj_1']);
});

test('F06 digest and diagnostic identity agree on clones and detached owners', async () => {
  await withDomStubs(async () => {
    const {app,sm}=makeSceneFixture();
    const original=new T.Mesh(new T.BoxGeometry(),new T.MeshBasicMaterial());
    original.name='Original';
    sm.addObject(original,null,false,false);
    const agent=await createAgent(app);
    const prev={sceneManager:window.sceneManager, scene:window.scene, agent:window.agent, app:window.app};
    Object.assign(window,{sceneManager:sm,scene:sm.scene,agent,app});
    try {
      const copy=original.clone(); copy.name='Copy'; sm.rootContainer.add(copy);
      const digest=()=>AICopilot.prototype._describeLiveScene.call({});
      assert.match(digest(),/Original \[Mesh, id:obj_1/);
      assert.doesNotMatch(digest(),/Copy \[Mesh, id:/);
      original.removeFromParent(); sm.objects.delete(original.userData.id);
      assert.doesNotMatch(digest(),/Copy \[Mesh, id:/);
      assert.equal((await agent.diag.spatial()).data.objects.find(o=>o.name==='Copy').agentId,null);
    } finally { Object.assign(window,prev); }
  });
});

test('maxPairs reports omitted results even when mesh names repeat', async () => {
  const {diag,ctx,add} = fixture();
  for(let i=0;i<3;i++) add('same',0,-4-i*0.1);
  const r=await diag.spatial(ctx,{maxPairs:1});
  assert.equal(r.relations.length,1);
  assert.ok(r.incomplete && r.truncationReasons.includes('MAX_PAIRS'));
});

test('depth and node caps report partial analysis, not a false missing ID', async () => {
  const {diag,ctx,scene,add} = fixture();
  const mesh = add('Deep',0,-3);
  let parent=scene;
  for (let i=0;i<10000;i++) {
    const group = new T.Group();
    parent.add(group);
    parent = group;
  }
  parent.add(mesh);
  const r = await diag.intel(ctx,{maxDepth:10000,maxNodes:10000});
  assert.ok(r.incomplete && r.truncationReasons.includes('MAX_DEPTH'));
  await assert.rejects(diag.spatial(ctx,{targetId:'obj_1'}),{code:'E_TOO_LARGE'});
});

test('shared geometry budget and exhausted instance limits stay bounded', async () => {
  const {scene,diag,ctx}=fixture();
  for(let i=0;i<2;i++) scene.add(new T.InstancedMesh(new T.BoxGeometry(),new T.MeshBasicMaterial(),50));
  const r = await diag.intel(ctx,{maxInstanceEvaluations:3,maxTriangleEvaluations:8});
  assert.equal(r.workStats.snapshot.instanceEvaluations,3);
  assert.ok(r.incomplete && r.truncationReasons.includes('MAX_INSTANCE_EVALUATIONS'));
  assert.ok(r.workStats.spatial.triangleEvaluations+r.workStats.framing.triangleEvaluations<=8);
});

test('diagnostics enforce the 16 MiB UTF-8 limit', () => {
  const res=JSON.parse(serializeBridgeWireResponse(1,{ok:true,data:{objects:[{name:'漢'.repeat(5600000)}]}},'agent','diag.spatial'));
  assert.equal(res.ok,false);
  assert.equal(res.error.code,'E_TOO_LARGE');
});

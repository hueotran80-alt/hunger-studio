import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as T from 'three';
import { RigSystem } from '../js/animation/rig-system.js';
import { encodeGeometry, decodeGeometry, transferables } from '../js/core/geometry/geometry-codec.js';
import { unwrapMeshLSCM, applyUVGeometryUpdate, initXatlas } from '../js/core/geometry/uv-unwrap.js';
import { initMeshopt } from '../js/core/geometry/meshopt-adapter.js';
import { initOpenSubdiv } from '../js/core/geometry/opensubdiv-adapter.js';
import { addModifier, bakeModifiers, updateModifier, scrubModifier } from '../js/core/modifier-stack.js';

await Promise.all([initXatlas(), initMeshopt(), initOpenSubdiv()]);

test('Apply issued during an edit bakes the new geometry, never the previous count', async () => {
  const mesh = new T.Mesh(new T.BoxGeometry());
  await addModifier(mesh, 'array', { count:2 });
  await Promise.all([updateModifier(mesh, 0, { count:3 }), bakeModifiers(mesh, 0)]);
  assert.equal(mesh.userData.modifierStack.length, 0);
  assert.equal((mesh.geometry.index || mesh.geometry.attributes.position).count, 3*12*3);
});

test('a slider and immediate Apply use the last accepted geometry, in two undo steps', async () => {
  const mesh = new T.Mesh(new T.BoxGeometry());
  const commands = [];
  const opts = {sceneManager:{executeCommand(cmd) { commands.push(cmd); cmd.execute(); }}};
  await addModifier(mesh, 'array', { count:2 });
  const start = mesh.geometry;
  const drag = scrubModifier(mesh, 0, { count:3 }, opts);
  assert.equal(mesh.userData.modifierStack[0].params.count,2);
  await Promise.all([drag, bakeModifiers(mesh, 0, opts)]);
  assert.equal(commands.length,2);
  commands[1].undo();
  assert.equal(mesh.userData.modifierStack[0].params.count,3);
  assert.equal((mesh.geometry.index || mesh.geometry.attributes.position).count,108);
  commands[0].undo();
  assert.equal(mesh.geometry,start);
  assert.equal(mesh.userData.modifierStack[0].params.count,2);
});

test('Apply fails with an invalid pending solid and leaves the last confirmed stack editable', async () => {
  const mesh = new T.Mesh(new T.BoxGeometry());
  await addModifier(mesh, 'bevel', { width:.04, segments:1 });
  const good = mesh.geometry;
  const results = await Promise.allSettled([
    updateModifier(mesh, 0, { cadSolid:true, width:.5 }), bakeModifiers(mesh, 0)
  ]);
  assert.deepEqual(results.map(r=>r.status), ['rejected','rejected']);
  assert.equal(mesh.geometry, good);
  assert.equal(mesh.userData.modifierStack[0].params.width, .04);
});

function fixture(Ctor = Uint8Array) {
  const g = new T.BoxGeometry(2,3,4,5,5,5);
  const p = g.attributes.position;
  const weight = new T.BufferAttribute(new Ctor(4 * p.count), 4, Ctor !== Float32Array);
  const joint = new T.Uint16BufferAttribute(new Uint16Array(4 * p.count),4);
  const color = new T.Uint8BufferAttribute(new Uint8Array(3 * p.count),3,true);
  const delta = new T.Float32BufferAttribute(new Float32Array(3 * p.count),3);
  delta.name = 'smile';
  for (let i=0;i<p.count;i++) {
    weight.setXYZW(i,0.75,0.25,0,0);
    joint.setXYZW(i,p.getX(i)>0?1:0,3,0,0);
    color.setXYZ(i,1,0,0);
    delta.setXYZ(i,0.1,p.getY(i)*0.2,p.getZ(i)*0.3);
  }
  g.setAttribute('skinIndex',joint);
  g.setAttribute('skinWeight',weight);
  g.setAttribute('color',color);
  g.morphAttributes.position=[delta];
  g.morphTargetsRelative=true;
  const m = new T.SkinnedMesh(g);
  const bones=['Hips','LeftArm','RightArm','Spine'].map(name=>Object.assign(new T.Bone(),{name}));
  bones[0].add(...bones.slice(1));
  m.bind(new T.Skeleton(bones));
  return m;
}

function verify(g) {
  const {position:p,skinIndex:j,skinWeight:w,color} = g.attributes;
  assert.deepEqual(g.groups.map(x=>x.materialIndex),[0,1,2,3,4,5]);
  assert.equal(g.groups.reduce((n,x)=>n+x.count,0),g.index?.count ?? p.count);
  for (const {start,count,materialIndex} of g.groups) {
    const axis = Math.floor(materialIndex/2);
    const sign = materialIndex%2===0 ? 1 : -1;
    // A box uses +X,-X,+Y,-Y,+Z,-Z materials. Check actual triangles.
    for (let i=start;i<start+count;i++) {
      assert.ok(sign*p.getComponent(g.index?.getX(i) ?? i,axis)>0);
    }
  }
  assert.equal(j.count,p.count);
  assert.equal(w.count,p.count);
  assert.equal(g.morphTargetsRelative,true);
  const delta=g.morphAttributes.position[0];
  assert.equal(delta.count,p.count);
  assert.equal(delta.name,'smile');
  for(let i=0;i<p.count;i++){
    assert.ok(Math.abs(color.getX(i)-1)<1e-5);
    assert.ok(Math.abs(delta.getX(i)-0.1)<1e-5);
    assert.ok(Math.abs(delta.getY(i)-p.getY(i)*0.2)<1e-5);
    assert.ok(Math.abs(delta.getZ(i)-p.getZ(i)*0.3)<1e-5);
    let sum=0,spine=0;
    for(let k=0;k<4;k++){
      const weight=w.getComponent(i,k);
      sum+=weight;
      if (j.getComponent(i,k)===3) spine+=weight;
    }
    assert.ok(Math.abs(sum-1)<1e-5);
    assert.ok(Math.abs(spine-0.25)<0.005);
  }
}

for(const Ctor of [Float32Array,Uint8Array,Uint16Array]){
  test('mirror X '+Ctor.name,()=>{
    const m=fixture(Ctor);
    const rig=new RigSystem({scene:new T.Scene(),THREE:T});
    const {skinWeight:w,skinIndex:j}=m.geometry.attributes;
    assert.ok(rig.mirrorWeightsX(m,'left',0.01,false).mirroredVertices>0);
    const dst=Array.from({length:j.count},(_,i)=>i).find(i=>j.getX(i)===2);
    assert.ok(dst!==undefined);
    assert.ok(Math.abs(w.getX(dst)-0.75)<0.005);
    assert.ok(Math.abs(w.getY(dst)-0.25)<0.005);
    const groups = m.userData.vertexGroups.groups;
    assert.ok(Math.abs(groups.find(g=>g.name==='RightArm').entries[dst]-0.75)<0.005);
    assert.ok(Math.abs(groups.find(g=>g.name==='Spine').entries[dst]-0.25)<0.005);
  });
  test('UV unwrap '+Ctor.name,()=>{
    const m=fixture(Ctor);
    applyUVGeometryUpdate(m,unwrapMeshLSCM(m.geometry));
    verify(m.geometry);
  });
}
test('worker transfer + JSON preserve normalized arrays and named morphs',()=>{
  const g=fixture().geometry;
  const payload=encodeGeometry(g);
  const clone=structuredClone(payload,{transfer:transferables(payload)});
  for (const encoded of [clone,JSON.parse(JSON.stringify(clone))]) {
    const back=decodeGeometry(encoded);
    verify(back);
    assert.equal(back.attributes.skinWeight.normalized,true);
    assert.ok(back.attributes.skinWeight.array instanceof Uint8Array);
  }
  verify(g);
});
for (const type of ['decimate','subdivision']) {
  test(type+' stack and bake preserve deformation',async()=>{
    const mesh=fixture();
    const n=mesh.geometry.index.count;
    await addModifier(mesh,type,{ratio:0.45,levels:1});
    verify(mesh.geometry);
    const count=mesh.geometry.index?.count ?? mesh.geometry.attributes.position.count;
    assert.ok(type==='decimate'?count<n:count>n);
    if (type==='subdivision') {
      const {position,uv}=mesh.geometry.attributes;
      assert.ok(position.count < count/2, 'reuse identical corners');
      const seen = new Map();
      let seam=false;
      for(let i=0;i<position.count;i++) {
        const key=[position.getX(i),position.getY(i),position.getZ(i)].join(',');
        const tex=[uv.getX(i),uv.getY(i)].join(',');
        if(seen.has(key) && seen.get(key)!==tex) seam=true;
        seen.set(key,tex);
      }
      assert.ok(seam,'keep distinct UVs along seams');
    }
    await bakeModifiers(mesh,0);
    verify(mesh.geometry);
    assert.ok(mesh.applyBoneTransform(0,new T.Vector3()).toArray().every(Number.isFinite));
  });
}

test('unsupported deformation paths roll back without replacing the source', async () => {
  for (const [type,params] of [['subdivision',{subdivisionType:'simple'}],['decimate',{mode:'planar'}]]) {
    const mesh=fixture(), before=mesh.geometry;
    await assert.rejects(addModifier(mesh,type,params),/Rigged/);
    assert.equal(mesh.geometry,before);
    assert.equal(mesh.userData.baseGeometry,undefined);
    assert.equal(mesh.userData.modifierStack.length,0);
    verify(before);
  }
});

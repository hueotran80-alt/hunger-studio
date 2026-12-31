import test from 'node:test';
import assert from 'node:assert/strict';
import * as T from 'three';
import { FBXLoader } from 'three/addons/loaders/FBXLoader.js';
import { STLLoader } from 'three/addons/loaders/STLLoader.js';
import { exportSceneToFBX, exportClipToFBX } from '../js/animation/fbx-exporter.js';
import { bindClipTargets } from '../js/animation/clip-targets.js';
import { StudioExporter } from '../js/exporters/export-import.js';
import { fbxInMetres, readGeometryAsset } from '../js/exporters/simple-geometry.js';
import { SceneManager } from '../js/core/scene-manager.js';
import { TimelineEngine } from '../js/animation/timeline-engine.js';
import { withFileReaderStub } from './track4/test_helpers.mjs';

const v = () => new T.Vector3();
const near = (a,b,tol=1e-5) => assert.ok(Math.abs(a-b) < tol, a+' vs '+b);
const bytes = b => typeof b==='string' ? new TextEncoder().encode(b).buffer : b;
const project = () => {
  const scene=new T.Scene(), sm=new SceneManager(scene), timeline = new TimelineEngine();
  const exp=new StudioExporter({scene, sceneManager:sm, camera:new T.PerspectiveCamera(), timelineEngine:timeline});
  return {scene,sm,timeline,exp};
};
function readFbx(out) {
  const b=out.bytes;
  return new FBXLoader().parse(b.buffer.slice(b.byteOffset,b.byteOffset+b.length),'');
}
function seek(scene, clip, t) {
  const mix=new T.AnimationMixer(scene);
  const act=mix.clipAction(clip);
  act.setLoop(T.LoopOnce,1);
  act.clampWhenFinished=true;
  act.play();
  mix.setTime(t);
  scene.updateMatrixWorld(true);
  return () => act.stop();
}
function cloud(mesh) {
  return Array.from({length:mesh.geometry.attributes.position.count},(_,i) =>
    mesh.getVertexPosition(i,v()).applyMatrix4(mesh.matrixWorld));
}
function samePoints(a,b,tol=1e-5) {
  for (const p of a) near(Math.min(...b.map(q=>p.distanceTo(q))),0,tol);
  for (const p of b) near(Math.min(...a.map(q=>p.distanceTo(q))),0,tol);
}
function block(name) {
  const m=new T.Mesh(new T.BoxGeometry(),new T.MeshStandardMaterial());
  m.name=name;
  return m;
}
const vec=(name,end,start=[0,0,0],t=1) => new T.VectorKeyframeTrack(name,[0,t],[...start,...end]);

test('FBX authored centimetres convert once outside animated parent, mesh scale and last partial frame', () => {
  const parent=new T.Group(), m=block('Target');
  parent.name='Parent';
  parent.add(m);
  const t=.745;
  const clip=new T.AnimationClip('Move',t,[
    vec('Parent.position',[75,0,0],undefined,t),vec('Target.scale',[3,4,2],[1,2,1],t),
  ]);
  for (const format of ['ascii','binary']) {
    const raw=readFbx(exportSceneToFBX(parent,{format,clip,unitScaleFactor:1}));
    const result=fbxInMetres(raw);
    assert.equal(result.animations.length,1);
    const out=result.animations[0];
    assert.deepEqual(out.tracks.map(x=>x.name).sort(),['Parent.position','Target.scale']);
    near(out.duration,t);
    for (const time of [0,.2,t]) {
      const a=seek(parent,clip,time), b=seek(result,out,time);
      samePoints(cloud(m).map(p=>p.multiplyScalar(.01)),cloud(result.getObjectByName('Target')));
      a(); b();
    }
  }
  assert.deepEqual(parent.position.toArray(),[0,0,0]);
  const messages=[];
  const unknown=new T.Group();
  assert.equal(fbxInMetres(unknown,x=>messages.push(x)),unknown);
  assert.equal(messages.length,1);
  unknown.userData.unitScaleFactor=100;
  assert.equal(fbxInMetres(unknown),unknown);
});

test('FBX skin uses one bind frame for Model, Pose and Cluster even with transformed parent and morphs', () => {
  const scene=new T.Scene(), arm=new T.Group(), hip=new T.Bone(), tip=new T.Bone();
  arm.name='Carrier'; hip.name='Hip'; tip.name='Tip';
  scene.add(arm); arm.add(hip); hip.add(tip);
  arm.rotation.set(.28,-.48,.72); arm.scale.setScalar(.69); arm.position.set(-1,.25,.5);
  tip.position.y=.9;
  const g=new T.BufferGeometry();
  g.setAttribute('position',new T.Float32BufferAttribute([-.4,0,0,.45,.2,0,.2,1,.1],3));
  g.computeVertexNormals();
  g.setAttribute('skinIndex',new T.Uint16BufferAttribute([0,0,0,0, 0,1,0,0, 1,0,0,0],4));
  g.setAttribute('skinWeight',new T.Float32BufferAttribute([1,0,0,0, .4,.6,0,0, 1,0,0,0],4));
  g.morphTargetsRelative=true;
  g.morphAttributes.position=[new T.Float32BufferAttribute([0,0,0, 0,.01,0, 0,0,.19],3)];
  const mesh=new T.SkinnedMesh(g,new T.MeshStandardMaterial());
  mesh.name='Skin'; arm.add(mesh); scene.updateMatrixWorld(true);
  const bind=new T.Matrix4().makeTranslation(.11,.03,-.19);
  mesh.bind(new T.Skeleton([hip,tip]),bind);
  const nearGimbal=new T.Quaternion().setFromEuler(new T.Euler(.1,Math.PI/2,.32,'ZYX'));
  const clip=new T.AnimationClip('Bend',1,[
    vec('Carrier.position',[.22,.11,.73],arm.position.toArray()),
    vec('Tip.position',[0,1.4,0],tip.position.toArray()),
    new T.QuaternionKeyframeTrack('Hip.quaternion',[0,1],[0,0,0,1,...nearGimbal.toArray()]),
    new T.NumberKeyframeTrack('Skin.morphTargetInfluences[0]',[0,1],[0,1]),
  ]);
  const before=g.attributes.position.array.slice();
  const parsed=readFbx(exportClipToFBX(scene,clip));
  assert.deepEqual(g.attributes.position.array,before);
  assert.ok(mesh.bindMatrix.equals(bind));
  const skin=parsed.getObjectByProperty('isSkinnedMesh',true);
  assert.equal(skin.skeleton.bones.length,2);
  for (const t of [0,.2,.5,1]) {
    const a=seek(scene,clip,t), b=seek(parsed,parsed.animations[0],t);
    near(skin.morphTargetInfluences[0],t);
    samePoints(cloud(mesh),cloud(skin),2e-5);
    a(); b();
  }
  const armature=readFbx(exportClipToFBX(scene,clip,{includeMeshes:false}));
  assert.equal(armature.getObjectByProperty('isMesh',true),undefined);
  const tracks=armature.animations[0].tracks.map(t=>t.name);
  assert.ok(tracks.includes('Tip.position') && tracks.includes('Carrier.position'));
});

test('mm STL and native m STL reopen at the same size, including mirror, bed offset and snapshot isolation',async()=>{
  const {sm,exp}=project();
  const m=block('Part');
  m.scale.set(-.048,.0423,.0601);m.position.set(.3,0,-.01);
  sm.addObject(m,null,true,true);
  const plan=exp.prepareSTL();
  const plain=exp.exportSTL(null,{download:false});
  const native=await readGeometryAsset('stl',plain);
  samePoints(cloud(native),cloud(m));
  m.scale.setScalar(12);
  for (const binary of [false,true]) {
    const data=bytes(exp.finishSTL(plan,{binary,download:false,unit:'mm',placeOnBed:true}));
    const geo=new STLLoader().parse(data);
    geo.computeBoundingBox();
    const box=geo.boundingBox;
    near(box.min.length(),0);
    near(box.max.x,48);near(box.max.y,42.3);near(box.max.z,60.1);
    const p=v(), n=v();
    for (let i=0;i<geo.attributes.position.count;i+=3) {
      n.fromBufferAttribute(geo.attributes.normal,i);
      p.fromBufferAttribute(geo.attributes.position,i).sub(box.getCenter(v()));
      assert.ok(n.dot(p)>0);
    }
    const restored=await readGeometryAsset('stl',data);
    near(new T.Box3().setFromObject(restored).max.z,.0601);
  }
  assert.throws(()=>exp.finishSTL(plan,{download:false,unit:'bogus'}),/units/);
});

function morph(name) {
  const m=block(name), g=m.geometry;
  g.morphTargetsRelative=true;
  const displacement=g.attributes.position.clone();
  displacement.array.fill(.1);
  g.morphAttributes.position=[displacement];m.updateMorphTargets();
  return m;
}
const pulse = name => new T.AnimationClip('Pulse',1,[
  new T.NumberKeyframeTrack(name+'.morphTargetInfluences',[0,1],[0,1]),
]);
function doc(buffer) {
  return JSON.parse(new TextDecoder().decode(new Uint8Array(buffer,20,new DataView(buffer).getUint32(12,true))));
}

test('GLB morph binds before collision, survives rename, duplication, WBS and GLB delivery',async()=>{
  await withFileReaderStub(async()=>{
    const {sm,exp}=project();
    sm.addObject(block('Cube'),null,true,true);
    const cube=morph('Cube');
    exp._integrateImportedObject(cube,'Cube',[pulse('Cube')]);
    assert.notEqual(cube.name,'Cube');
    assert.equal(cube.animations[0].tracks[0].name,cube.uuid+'.morphTargetInfluences');
    cube.name='Renamed';
    const twin=sm.duplicateObject(cube);
    assert.notEqual(twin.animations[0].uuid,cube.animations[0].uuid);
    assert.equal(twin.animations[0].tracks[0].name,twin.uuid+'.morphTargetInfluences');
    const again=project();
    const projectData=await exp.exportProjectPackage({download:false});
    await again.exp.importProjectPackage(projectData.bytes);
    const json=doc((await again.exp.exportGLTF(null,{download:false,quiet:true})).buffer);
    const channels=json.animations.flatMap(a=>a.channels).filter(c=>c.target.path==='weights');
    assert.deepEqual(channels.map(c=>json.nodes[c.target.node].name).sort(),[cube.name,twin.name].sort());
  });
});

test('legacy morph recovery requires exactly one compatible, unclaimed sibling',()=>{
  const r=new T.Group(), a=morph('Cube_001'), b=morph('Cube_002');
  r.add(block('Cube'),a);
  assert.equal(bindClipTargets(r,[pulse('Cube')],{legacy:true})[0].tracks[0].name,a.uuid+'.morphTargetInfluences');
  r.add(b);
  assert.throws(()=>bindClipTargets(r,[pulse('Cube')],{legacy:true}),/Ambiguous/);
  const clip=pulse('Cube');
  clip.tracks.push(...pulse('Cube_001').tracks);
  assert.deepEqual(bindClipTargets(r,[clip],{legacy:true})[0].tracks.map(t=>t.name),
    [b,a].map(o=>o.uuid+'.morphTargetInfluences'));
  r.remove(b);
  assert.throws(()=>bindClipTargets(r,[clip],{legacy:true}),/incompatible/);
});

test('shared relative clips drive every owner once in FBX and GLB',async()=>{
  await withFileReaderStub(async()=>{
    const {sm,exp}=project();
    const clip=new T.AnimationClip('Together',1,[vec('.position',[2,0,0])]);
    for (const s of ['Owner1','Owner2']) {
      const o=block(s); o.animations=[clip]; sm.addObject(o,null,true,true);
    }
    const json=doc((await exp.exportGLTF(null,{download:false,quiet:true})).buffer);
    assert.equal(json.animations.length,1);
    assert.deepEqual(json.animations[0].channels.map(c=>json.nodes[c.target.node].name).sort(),['Owner1','Owner2']);
    const fb=readFbx(exp.exportFBX(null,{download:false,quiet:true}));
    assert.equal(fb.animations.length,1);
    assert.deepEqual(fb.animations[0].tracks.map(t=>t.name).sort(),['Owner1.position','Owner2.position']);
    assert.equal(clip.tracks[0].name,'.position');
  });
});

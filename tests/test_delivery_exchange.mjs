import test from 'node:test';
import assert from 'node:assert/strict';
import * as T from 'three';
import { PNG } from 'pngjs';
import { studioExtrasPlugin } from '../js/core/gltf-extras.js';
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

test('FBX carries complete linear key runs and preserves a turn between frames for both transforms and morphs', () => {
  const root=new T.Group(), m=block('Panel');
  root.add(m);
  const delta=m.geometry.attributes.position.clone();
  delta.name='Bend';
  m.geometry.morphAttributes.position=[delta];
  m.updateMorphTargets();
  const times=[0,.127,.41];
  const clip=new T.AnimationClip('Pulse',-1,[
    new T.VectorKeyframeTrack('Panel.position',times,[0,0,0, 2,0,0, -1,0,0]),
    new T.NumberKeyframeTrack('Panel.morphTargetInfluences[0]',times,[0,.9,0]),
  ]);
  const out=exportSceneToFBX(root,{clip,format:'both',fps:24});
  const curves=out.fbx.split(/\n\tAnimationCurve: /).slice(1);
  assert.equal(curves.length,4);
  for (const block of curves) {
    const arrays=Object.fromEntries([...block.split('\n\t}')[0].matchAll(/(Key\w+): \*\d+ \{\s*a: ([^\n]+)/g)]
      .map(([,key,list])=>[key,list.split(',').map(Number)]));
    assert.deepEqual(arrays.KeyAttrFlags,[4]);
    assert.deepEqual(arrays.KeyAttrDataFloat,[0,0,0,0]);
    assert.deepEqual(arrays.KeyAttrRefCount,[arrays.KeyTime.length]);
    assert.equal(arrays.KeyTime.length,arrays.KeyValueFloat.length);
    assert.ok(arrays.KeyTime.every((k,i,a)=>i===0 || k>a[i-1]));
  }
  const parsed=readFbx(out), panel=parsed.getObjectByName('Panel');
  const stop=seek(parsed,parsed.animations[0],times[1]);
  near(panel.position.x,2);
  near(panel.morphTargetInfluences[0],.9);
  stop();
});

test('FBX stores embedded pixels, explicit bindings and transformed UVs without editing a shared source',()=>{
  const mesh=new T.Mesh(new T.PlaneGeometry(),new T.MeshStandardMaterial({roughness:.9}));
  const pixel=Uint8Array.of(38,131,175,255, 193,183,22,255);
  const map=new T.DataTexture(pixel,2,1);
  map.offset.set(.25,.125);map.repeat.set(.5,.75);
  mesh.material.map=map;
  mesh.material.normalMap=map;
  mesh.material.emissiveMap=map;
  const {fbx,bytes,warnings}=exportSceneToFBX(mesh,{format:'both'});
  assert.deepEqual(warnings,[]);
  const images=Array.from(fbx.matchAll(/Content: ,\s*"([^"]+)"/g),m=>Buffer.from(m[1],'base64'));
  assert.equal(images.length,2,'normal and colour require independent views');
  for(const img of images){
    assert.deepEqual(PNG.sync.read(img).data,Buffer.from(pixel));
    assert.ok(Buffer.from(bytes).includes(img));
  }
  for(const slot of ['NormalMap','DiffuseColor','EmissiveColor']){
    assert.ok(fbx.split('\n').some(l=>l.includes('C: "OP"')&&l.endsWith('"'+slot+'"')),slot);
  }
  const uvs=fbx.match(/\bUV: \*8 \{\s*a: ([^\n]+)/)[1].split(',').map(Number);
  assert.deepEqual(uvs,[.25,.125,.75,.125, .25,.875,.75,.875]);
  assert.deepEqual([...mesh.geometry.attributes.uv.array],[0,1,1,1,0,0,1,0]);
  const alt=map.clone();alt.channel=1;mesh.material.normalMap=alt;
  const other=exportSceneToFBX(mesh,{format:'both'});
  assert.match(other.warnings.join(' '),/normalMap/);
  assert.ok(!other.fbx.includes('"NormalMap"'));
});

test('FBX pivots and offsets stay editable without applying them to the origin twice',()=>{
  const p=block('Pivot');
  p.position.set(.4,-.2,.02);p.rotation.set(.1,.25,-.3,'ZYX');p.scale.set(1.3,.8,1.7);
  p.material.roughness=.9;
  const data=p.userData.transformData={rotationPivot:[.1,0,.3],scalingPivot:[0,-.1,.2],
    rotationOffset:[.04,.09,0],scalingOffset:[.01,.08,-.2]};
  const out=exportSceneToFBX(new T.Group().add(p));
  const back=readFbx(out).getObjectByName('Pivot');
  for(const key of Object.keys(data))assert.deepEqual(back.userData.transformData[key],data[key]);
  near(back.material.shininess,1);
  p.updateMatrix();back.updateMatrix();
  back.matrix.elements.forEach((x,i)=>near(x,p.matrix.elements[i]));
});

test('FBX reimport preserves control points through three rounds, including coincident but separate corners',()=>{
  const g=new T.PlaneGeometry(1,1);
  // One extra face uses duplicate coordinates with separate control points.
  for (const [name,attr] of Object.entries(g.attributes)) {
    const values=Array.from(attr.array);
    for (const i of [0,2,1]) values.push(...attr.array.subarray(i*attr.itemSize,(i+1)*attr.itemSize));
    g.setAttribute(name,new T.Float32BufferAttribute(values,attr.itemSize));
  }
  g.setIndex([...g.index.array,4,5,6]);
  const shape=g.attributes.position.clone();
  shape.setZ(2,.1);shape.setZ(5,-.2);shape.name='shape';
  g.morphAttributes.position=[shape];
  let root=new T.Group().add(new T.Mesh(g,new T.MeshStandardMaterial()));
  root.children[0].name='Panel';
  const corners=(geo,a)=>Array.from(geo.index?.array??Array.from({length:a.count},(_,i)=>i),
    i=>Array.from(a.array.subarray(i*a.itemSize,(i+1)*a.itemSize)));
  for(let round=0;round<3;round++){
    root=fbxInMetres(readFbx(exportSceneToFBX(root)));
    const next=root.getObjectByName('Panel').geometry;
    assert.equal(next.attributes.position.count,7);
    assert.equal(next.index.count,9);
    for(const k of Object.keys(g.attributes)) assert.deepEqual(corners(next,next.attributes[k]),corners(g,g.attributes[k]));
    const deltas=corners(next,next.morphAttributes.position[0]);
    near(deltas[1][2],.1);near(deltas[7][2],-.2);
    assert.equal(next.index.getX(1),next.index.getX(3));
    assert.notEqual(next.index.getX(0),next.index.getX(6));
    assert.equal(next.FBX_ControlPoints,undefined);
  }
});

test('FBX loading keeps per-corner UV seams, normals and skin or morph splits',()=>{
  const root=new T.Group();
  for(const split of ['uv','normal','skinWeight','morph']){
    const g=new T.PlaneGeometry().toNonIndexed();
    g.FBX_ControlPoints=[0,2,1,2,3,1];
    g.setAttribute('skinWeight',new T.Float32BufferAttribute(new Float32Array(6*4),4));
    g.morphAttributes.position=[g.attributes.position.clone()];
    const attr=split==='morph'?g.morphAttributes.position[0]:g.attributes[split];
    attr.setX(3,.125);
    const obj=new T.Mesh(g);
    root.add(obj);
  }
  fbxInMetres(root);
  for(const {geometry:g} of root.children){
    assert.equal(g.attributes.position.count,5);
    assert.notEqual(g.index.getX(1),g.index.getX(3));
    assert.equal(g.index.getX(2),g.index.getX(5));
  }
});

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

test('node labels survive WBS without poisoning animation bindings or overriding an editor rename', async()=>{
  await withFileReaderStub(async()=>{
    const {sm,exp}=project(), again=project();
    const group=new T.Group(), panel=block('Rack_01'),other=block('Rack_01_1');
    other.userData._gltfLabel={binding:other.name,name:'spoof'};
    group.add(panel,other);
    const label='Rack.01 [hot]';
    const plugin=studioExtrasPlugin({json:{nodes:[{name:label},{name:label}]},
      associations:new Map([[panel,{nodes:0}],[other,{nodes:1}]])});
    await plugin.afterRoot({scenes:[group]});
    sm.addObject(group,null,true,true);
    const round=await exp.exportProjectPackage({download:false});
    await again.exp.importProjectPackage(round.bytes);
    const nodes=async()=>doc((await again.exp.exportGLTF(null,{quiet:true,download:false})).buffer).nodes;
    const first=await nodes();
    assert.equal(first.filter(n=>n.name===label).length,2);
    assert.ok(first.every(n=>!n.extras?._gltfLabel));
    again.scene.getObjectByName('Rack_01_1').name='New Label';
    const second=await nodes();
    assert.equal(second.filter(n=>n.name===label).length,1);
    assert.ok(second.some(n=>n.name==='New Label'));
  });
});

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

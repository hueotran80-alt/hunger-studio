import test from 'node:test';
import assert from 'node:assert/strict';
import * as T from 'three';
import { StudioExporter } from '../js/exporters/export-import.js';
import { SceneManager } from '../js/core/scene-manager.js';
import { TimelineEngine } from '../js/animation/timeline-engine.js';

import { RigSystem } from '../js/animation/rig-system.js';
import { prepareBoneRest } from '../js/animation/bone-rest.js';
import { withFileReaderStub } from './track4/test_helpers.mjs';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { FBXLoader } from 'three/addons/loaders/FBXLoader.js';

function project() {
  const scene = new T.Scene(), sm = new SceneManager(scene), tl = new TimelineEngine({sceneManager:sm});
  const exporter = new StudioExporter({ scene, sceneManager: sm, timelineEngine: tl, camera: new T.PerspectiveCamera() });
  exporter.showToast = () => {};
  return { scene, sm, tl, exporter };
}

function manual() {
  const p = project(), root = new T.Group(), group = new T.Group(), child = new T.Group();
  root.name = 'Frame'; group.name = child.name = 'Panel';
  root.add(group); group.add(child);
  child.add(new T.Mesh(new T.BoxGeometry(), new T.MeshStandardMaterial()));
  p.sm.addObject(root, null, false, false);
  for (const [n,d] of [[group,.23],[child,-.11]]) {
    p.tl.insertKeyframe(n, 0, ['position'], 'smooth');
    n.position.x = d;
    p.tl.insertKeyframe(n, 37, ['position'], 'smooth');
  }
  return { ...p, root, group, child };
}

test('nested key owners without a user id survive two WBS saves, rename and duplicate names', async () => {
  const start = manual();
  const {group, child} = start;
  assert.equal(group.userData.id, undefined);
  let a = start;
  for (let round = 0; round < 2; round++) {
    const b = project();
    await b.exporter.importProjectJSON(JSON.stringify(a.exporter.exportProjectData()));
    assert.equal(b.tl.tracks.size,2);
    const mid = b.scene.getObjectByProperty('uuid', group.uuid);
    mid.name = 'New owner';
    b.tl.seekToFrame(37);
    assert.ok(Math.abs(mid.position.x-.23)<1e-7);
    assert.ok(Math.abs(b.scene.getObjectByProperty('uuid', child.uuid).position.x+.11)<1e-7);
    assert.equal(b.exporter.exportProjectData().timeline.length, 2);
    a = b;
  }
});

test('unresolved or ambiguous key owners reject a bad project before replacing the live document', async () => {
  for (const mode of ['missing','ambiguous','duplicate','broken']) {
    const p = manual(), q = manual();
    const d = JSON.parse(JSON.stringify(p.exporter.exportProjectData()));
    if (mode==='missing') d.timeline[0].objectId = 'no-such-object';
    if (mode==='ambiguous') d.sceneGraph.object.children[0].userData.id = d.timeline[0].objectId;
    if (mode==='duplicate') d.timeline.push(d.timeline[0]);
    if (mode==='broken') d.timeline[0].keyframes[0]=null;
    const prev = q.tl.exportTracks();
    await assert.rejects(q.exporter.importProjectJSON(JSON.stringify(d)),/track|timeline/i);
    assert.equal(q.root.parent,q.sm.rootContainer);
    assert.deepEqual(q.tl.exportTracks(),prev);
  }
});

test('manual keys export the evaluated curve between endpoints and bind by identity', () => {
  const {tl,sm,group,child,exporter} = manual();
  const clip = exporter._extractTimelineClip(tl,sm.rootContainer);
  const checks = [0,3,9,12,19,29,36,37];
  for(const t of checks) {
    tl.evaluate(t);
    for(const n of [group,child]) {
      const channel=clip.tracks.find(k=>k.name===n.uuid+'.position');
      assert.ok(channel);
      const pos = channel.createInterpolant().evaluate(t/tl.fps);
      assert.ok(Math.abs(n.position.x-pos[0]) < 1e-6);
    }
  }
});

test('legacy rig rest, reset single/all, undo, redraw, and damaged metadata', async () => {
  const {scene,sm,exporter} = project(), root = new T.Group(), hip = new T.Bone(), knee = new T.Bone();
  hip.name = 'Hip'; knee.name = 'Knee';
  const e = new T.Euler(.6,-2.7,.89,'YZX'), q = new T.Quaternion().setFromEuler(e);
  hip.userData = {restQuat:q.toArray(),restEuler:{isEuler:true}};
  knee.userData = {restEuler:e.toArray()};
  root.add(hip); hip.add(knee); hip.position.y=1.15;
  sm.addObject(root,null,false,false);
  let redraw=0;
  const rs = new RigSystem({scene,sceneManager:sm,engine:{requestRender:()=>{redraw++}}});
  const reset = id => rs.resetPose(root,id,{recordUndo:true});
  assert.ok(reset('Hip'));
  assert.ok(hip.quaternion.angleTo(q)<1e-7 && knee.quaternion.w===1);
  assert.ok(reset());
  assert.ok(knee.quaternion.angleTo(q)<1e-7);
  assert.equal(knee.userData.restEuler.order,'YZX');
  const count=sm.undoStack.length;
  assert.ok(reset());
  assert.equal(sm.undoStack.length,count);
  assert.ok(redraw);
  sm.undo(); assert.ok(hip.quaternion.angleTo(q)<1e-7 && knee.quaternion.w===1);
  sm.undo(); assert.equal(hip.quaternion.w,1);
  sm.redo(); sm.redo(); assert.ok(knee.quaternion.angleTo(q)<1e-7);
  assert.equal(hip.position.y,1.15);
  const data = JSON.parse(JSON.stringify(exporter.exportProjectData()));
  const bone = data.sceneGraph.object.children[0].children[0];
  bone.userData = {restEuler:{isEuler:true},restQuat:[0,0,0,0]};
  await assert.rejects(exporter.importProjectJSON(JSON.stringify(data)),/rest rotation/);
  assert.equal(root.parent,sm.rootContainer);
  const invalid = new T.Bone();
  invalid.userData.restQuat = [NaN,0,0,1];
  assert.equal(prepareBoneRest(invalid),false);
});

function face(p) {
  const geo = new T.BoxGeometry();
  geo.morphTargetsRelative = true;
  geo.morphAttributes.position = ['Jaw','Smile'].map((name,i) => {
    const a = geo.attributes.position.clone();
    a.name = name;
    for (let j=0;j<a.count;j++) a.setXYZ(j,0,0,(j===i ? .1 : 0));
    return a;
  });
  const ob = new T.Mesh(geo,new T.MeshStandardMaterial());
  ob.name = 'Face';
  ob.morphTargetInfluences = [.125,.625];
  p.sm.addObject(ob,null,false,false);
  return ob;
}

test('isolated bake evaluates drivers and final sparse channels, leaving a playing neighbour untouched', () => {
  const p = project(), {tl,sm,exporter} = p, ob = face(p);
  const other = new T.Group(); other.name = 'Other';
  sm.addObject(other,null,false,false);
  tl.attachClip(other,new T.AnimationClip('move',1,[new T.VectorKeyframeTrack('.position',[0,1],[0,0,0,0,2,0])]));
  tl.setFrameRange(0,251,false);
  tl.insertKeyframe(ob,0,['position'],'smooth');
  ob.position.z=.4;
  tl.insertKeyframe(ob,251,['position'],'smooth');
  ob.rotation.x=.15;
  tl.insertKeyframe(ob,11,['rotation'],'linear');
  tl.addDriver({targetObject:ob,targetPath:'morphTargetInfluences.0',expression:'frame / 30'});
  tl.seekToFrame(12);
  const pose = () => [other.position.y,tl.clips.get(other.uuid).mixer.time,ob.position.z,...ob.morphTargetInfluences,tl.driverManager.drivers[0].lastValue];
  const snapshot = pose();
  const clip = exporter._extractTimelineClip(tl,ob);
  assert.deepEqual(pose(),snapshot);
  assert.equal(clip.tracks.length,3);
  const t = clip.tracks.find(t=>t.name.endsWith('.morphTargetInfluences'));
  assert.ok(Math.abs(t.times.at(-1)-251/30)<1e-6);
  assert.ok(Math.abs(t.values[24]-.4)<1e-6);
  assert.equal(t.values[25],.625);
  assert.equal(t.values.at(-2),1);
  assert.ok(Math.abs(clip.tracks.find(t=>t.name.endsWith('.position')).values.at(-1)-.4)<1e-6);
});

const settings = { binary:true, download:false, quiet:true, optimize:false, compression:'none', textureFormat:'source' };
async function gltf(p,root = null,options = {}) {
  const result = await withFileReaderStub(()=>p.exporter.exportGLTF(root,{...settings,...options}));
  return new GLTFLoader().parseAsync(await result.blob.arrayBuffer(),'');
}
async function fbx(p,root = null) {
  const result = await p.exporter.exportFBX(root,settings);
  return new FBXLoader().parse(await result.blob.arrayBuffer(),'');
}

test('the authored default survives playback, duplicate and both handoffs without freezing an undriven slot',async () => {
  const p = project(), ob = face(p);
  const jaw = new T.NumberKeyframeTrack(ob.uuid+'.morphTargetInfluences[0]',[0,1],[.25,.75]);
  const clip = new T.AnimationClip('Talk',1,[jaw]);
  ob.animations.push(clip);
  p.tl.attachClip(ob,clip);
  p.tl.seekToFrame(15);
  ob.morphTargetInfluences[1] = .875;
  const authored = [.125,.875], current = [.5,.875];
  assert.deepEqual(ob.morphTargetInfluences,current);
  const duplicate = p.sm.duplicateObject(ob,[0,0,0]);
  assert.deepEqual(duplicate.morphTargetInfluences,authored);
  const gl = await gltf(p,ob);
  assert.deepEqual(gl.scene.getObjectByName('Face').morphTargetInfluences,authored);
  assert.deepEqual(Array.from(gl.animations[0].tracks[0].values),[.25,.875,.75,.875]);
  const fb = await fbx(p,ob);
  assert.deepEqual(fb.getObjectByName('Face').morphTargetInfluences,authored);
  assert.equal(fb.animations[0].tracks.length,1);
  assert.deepEqual(ob.morphTargetInfluences,current);

  // Use the received FBX channels, not the original glTF tracks. The importer
  // binds a numeric morph slot even though the file carries named shapes.
  const next=project(),root=fbxInMetres(fb);
  next.exporter._integrateImportedObject(root,'Received',root.animations);
  const delivered=await gltf(next,root);
  const weights=delivered.animations[0].tracks.find(t=>t.name.endsWith('.morphTargetInfluences'));
  assert.equal(weights.getValueSize(),2);
  const sampler=weights.createInterpolant();
  for(const t of [0,.2,.7,1]) {
    const values=sampler.evaluate(t);
    assert.ok(Math.abs(values[0]-(.25+.5*t))<1e-6);
    assert.equal(values[1],.875);
  }
  assert.deepEqual(delivered.scene.getObjectByName('Face').morphTargetInfluences,authored);
});

test('a shared glTF primitive keeps different defaults on each instance', async () => {
  const p=project(), ob=face(p);
  const twin=ob.clone(); twin.name='Other';
  twin.morphTargetInfluences=[.5,.375]; delete twin.userData.id;
  p.sm.addObject(twin,null,false,false);
  const gl = await gltf(p);
  for (const n of [ob,twin]) assert.deepEqual(gl.scene.getObjectByName(n.name).morphTargetInfluences,n.morphTargetInfluences);
});


import { fbxInMetres } from '../js/exporters/simple-geometry.js';
import { exportSceneToFBX } from '../js/animation/fbx-exporter.js';
import { bindClipTargets } from '../js/animation/clip-targets.js';

function pointsIn(file) {
  const root = new FBXLoader().parse(file.bytes.buffer.slice(file.bytes.byteOffset,file.bytes.byteOffset+file.bytes.byteLength),'');
  let mesh;
  root.traverse(o=>{if(o.isMesh) mesh=o});
  return {mesh,ids:mesh.geometry.FBX_ControlPoints.slice(),root};
}

test('FBX hard edge + two UV islands stay joined through WBS. Moving one side separates only that vertex',async () => {
  const p = project();
  const g = new T.PlaneGeometry(1.7,2.1).toNonIndexed();
  g.FBX_ControlPoints=[3,31,1,31,7,1];
  g.attributes.normal.setXYZ(3,.6,0,.8);
  g.attributes.uv.setXY(3,.25,.25);
  g.attributes.uv.setXY(5,.75,.75);
  const mesh = new T.Mesh(g,new T.MeshStandardMaterial());
  mesh.name='Panel'; p.sm.addObject(fbxInMetres(mesh),null,false,false);
  const q = project();
  await q.exporter.importProjectJSON(JSON.stringify(p.exporter.exportProjectData()));
  const panel = q.scene.getObjectByName('Panel');
  const reexport = () => pointsIn(exportSceneToFBX(q.sm.rootContainer));
  const read = reexport();
  assert.equal(new Set(read.ids).size,4);
  assert.equal(read.ids[1],read.ids[3]);
  assert.equal(read.ids[2],read.ids[5]);
  for (const k of ['normal','uv']) assert.deepEqual(read.mesh.geometry.attributes[k].array,g.attributes[k].array);
  const gl = await gltf(q);
  assert.ok(!Object.keys(gl.scene.getObjectByName('Panel').geometry.attributes).some(k=>k.toLowerCase().includes('fbx')));
  panel.geometry.attributes.position.setZ(3,.01);
  const edit = reexport();
  assert.equal(new Set(edit.ids).size,5);
  assert.notEqual(edit.ids[1],edit.ids[3]);
  assert.equal(edit.ids[2],edit.ids[5]);
});

test('FBX shared joint, two inverse binds, two independent skin instances, and ambiguous name guard', () => {
  const root = new T.Group(), joint = new T.Bone();
  joint.name = 'Pivot'; root.add(joint);
  for (const z of [0,.025]) {
    const g = new T.PlaneGeometry();
    g.setAttribute('skinWeight',new T.Float32BufferAttribute(Array(4).fill([1,0,0,0]).flat(),4));
    g.setAttribute('skinIndex',new T.Uint16BufferAttribute(new Uint16Array(16),4));
    const obj = new T.SkinnedMesh(g,new T.MeshStandardMaterial());
    obj.name = z ? 'Shell' : 'Body';
    obj.bind(new T.Skeleton([joint],[new T.Matrix4().makeTranslation(0,0,z)]),new T.Matrix4());
    root.add(obj);
  }
  root.animations = [new T.AnimationClip('Rise',1,[new T.VectorKeyframeTrack('Pivot.position',[0,1],[0,0,0,0,1,0])])];
  const {root:received} = pointsIn(exportSceneToFBX(root));
  const a = received.getObjectByName('Shell').skeleton, b = received.getObjectByName('Body').skeleton;
  assert.notEqual(a,b);
  assert.equal(a.bones[0],b.bones[0]);
  assert.ok(Math.abs(a.boneInverses[0].elements[14]-.025)<1e-6);
  assert.equal(b.boneInverses[0].elements[14],0);
  assert.ok(bindClipTargets(received,received.animations).length);
  received.add(joint.clone());
  assert.throws(()=>bindClipTargets(received,received.animations),/Ambiguous/);
});

test('manual and library actions with overlapping names are exported together without editing the originals', async () => {
  const p = project(), ob=face(p);
  ob.animations = ['WebBlenderAction','Idle'].map((name,i)=> new T.AnimationClip(name,1,
    [new T.VectorKeyframeTrack('.scale',[0,1],[1,1,1,i+2,1,1])]));
  p.tl.insertKeyframe(ob,0,['position']);
  ob.position.y=1;
  p.tl.insertKeyframe(ob,30,['position']);
  for (const result of [await gltf(p,ob),await fbx(p,ob)]) {
    assert.equal(result.animations.length,3);
    assert.equal(new Set(result.animations.map(c=>c.name)).size,3);
    const actions = result.animations.map(c=>c.tracks);
    assert.equal(actions.filter(ts=>ts.some(t=>t.name.endsWith('.position'))).length,1);
    assert.equal(actions.filter(ts=>ts.some(t=>t.name.endsWith('.scale'))).length,2);
  }
  assert.deepEqual(ob.animations.map(c=>c.name),['WebBlenderAction','Idle']);
});

test('GLB explicit takes exclude other clips and manual keys without editing the library',async()=>{
  const p=project(), ob=face(p);
  const take=x=>new T.AnimationClip('Motion',1,[
    new T.VectorKeyframeTrack('.scale',[0,1],[1,1,1,x,1,1])]);
  const prior=take(2), selected=take(3);
  ob.animations=[prior,selected];
  p.tl.insertKeyframe(ob,0,['position']);
  ob.position.y=1;
  p.tl.insertKeyframe(ob,30,['position']);
  const one=await gltf(p,null,{animations:[selected]});
  assert.equal(one.animations.length,1);
  assert.equal(one.animations[0].name,'Motion');
  assert.deepEqual(Array.from(one.animations[0].tracks[0].values),[1,1,1,3,1,1]);
  assert.equal((await gltf(p,ob,{animations:[]})).animations.length,0);
  assert.equal((await gltf(p)).animations.length,3);
  assert.deepEqual(ob.animations,[prior,selected]);
  assert.equal(selected.tracks[0].name,'.scale');

  // An unrelated broken take must not prevent delivery of a valid one.
  const missing = new T.AnimationClip('Lost',1,[
    new T.NumberKeyframeTrack('Missing.morphTargetInfluences[0]',[0,1],[0,1])]);
  ob.animations.push(missing);
  assert.equal((await gltf(p,null,{animations:[selected,selected]})).animations.length,1);
  await assert.rejects(gltf(p),/Missing or incompatible morph target/);
  assert.deepEqual(ob.animations,[prior,selected,missing]);
});

test('FBX Euler curves follow the authored quaternion through both poles and off-grid keys',async()=>{
  const {rotationSamples}=await import('../js/animation/fbx-angles.js');
  for(const sign of [-1,1]) {
    const times=[0,.063,.179,1];
    const angles=[[.2,1.45,.7],[.42,Math.PI/2,.55],[.7,1.64,.2],[1.3,2.5,-.9]];
    const track=new T.QuaternionKeyframeTrack('.quaternion',times,angles.flatMap(([x,y,z])=>
      new T.Quaternion().setFromEuler(new T.Euler(x,sign*y,z,'ZYX')).toArray()));
    const tick=t=>BigInt(Math.round(t*46186158000));
    const grid=Array.from({length:31},(_,i)=>i/30);
    const {ticks,values}=rotationSamples(track,[...new Set([...track.times,...grid])].sort((a,b)=>a-b),tick);
    for(const t of track.times) assert.ok(ticks.includes(tick(t)),'lost off-grid quaternion key');
    const sample=track.createInterpolant();
    for(let i=1;i<ticks.length;i++) {
      assert.ok(ticks[i]>ticks[i-1]);
      for(const k of [.25,.5,.75]) {
        const ts=(Number(ticks[i-1])*(1-k)+Number(ticks[i])*k)/46186158000;
        const q=new T.Quaternion().fromArray(sample.evaluate(ts)).normalize();
        const xyz=values.map(v=>T.MathUtils.degToRad(v[i-1]*(1-k)+v[i]*k));
        const error=q.angleTo(new T.Quaternion().setFromEuler(new T.Euler(...xyz,'ZYX')));
        assert.ok(error<.00015,'FBX detour at '+ts+'s: '+error+' radians');
      }
    }
  }
});

test('distinct FBX stack names after sanitization, empty values and reserved delimiters',async()=>{
  const {fbxClipNames}=await import('../js/animation/fbx-exporter.js');
  const clips=['A,B','A;B','A_B','A_B.001',' ','Clip_4'].map(name=>({name}));
  const names=fbxClipNames(clips);
  assert.equal(new Set(names).size,clips.length);
  for(const name of names)assert.ok(name.trim() && !name.includes(',') && !name.includes(';'));
  assert.equal(clips[0].name,'A,B');
});

test('manual root animation keeps a consistent start for other actions at either playhead', async()=>{
  const p=project(),mesh=face(p);
  const rig=new T.Group();
  rig.name='TrackRoot';
  p.sm.addObject(rig,null,false,false);
  rig.add(mesh);
  mesh.animations=[new T.AnimationClip('Nod',1,[new T.VectorKeyframeTrack(mesh.uuid+'.scale',[0,1],[1,1,1,1,.8,1])])];
  rig.position.x=.2;
  p.tl.insertKeyframe(rig,0,['position'],'smooth');
  rig.position.x=.38;
  p.tl.insertKeyframe(rig,30,['position'],'smooth');
  for (const frame of [30,0,11]) {
    p.tl.seekToFrame(frame);
    const current=rig.position.x;
    for(const asset of [await gltf(p),await fbx(p)]) {
      const copy=(asset.scene||asset).getObjectByName(rig.name);
      assert.ok(Math.abs(copy.position.x-.2)<1e-6,'playhead leaked '+copy.position.x);
      assert.equal(asset.animations.length,2);
    }
    assert.equal(rig.position.x,current);
    assert.equal(p.tl.currentFrame,frame);
  }
});

test('adaptive FBX keys on one joint never multiply the samples on an unrelated channel on reopen',()=>{
  const scene=new T.Group(),pivot=new T.Group(),mesh=new T.Mesh(new T.BoxGeometry());
  scene.add(pivot,mesh);pivot.name='Swing';mesh.name='Slide';
  const slide=new T.VectorKeyframeTrack('Slide.position',[0,.123,1],[0,0,0,.2,0,0,.3,0,0]);
  const swing=new T.QuaternionKeyframeTrack('Swing.quaternion',[0,.257,.84,1],
    [[0,0,0],[.3,-1,1],[.12,.1,-1.22],[0,0,0]].flatMap(a=>new T.Quaternion().setFromEuler(new T.Euler(...a)).toArray()));
  let target=scene,clip=new T.AnimationClip('Test',1,[slide,swing]);
  for(let n=0;n<3;n++) {
    const file=exportSceneToFBX(target,{animations:[clip],fps:30});
    target=new FBXLoader().parse(file.bytes.buffer,'');
    clip=target.animations[0];
    const trans=clip.tracks.find(t=>t.name==='Slide.position');
    assert.equal(trans.times.length,32,'rotation keys leaked into translation on round '+(n+1));
    assert.ok(trans.times.includes(slide.times[1]));
    const rotation=clip.tracks.find(t=>t.name==='Swing.quaternion');
    assert.ok(rotation.times.length>33);
    for(const k of swing.times)assert.ok(rotation.times.includes(k));
  }
});

test('unsafe frame spans and indistinguishable FBX timestamps fail before delivering broken curves',()=>{
  const mesh=new T.Mesh(new T.BoxGeometry());mesh.name='Model';
  const values=[0,0,0,1,1,1,2,2,2];
  const invalid=(times,duration=1)=>exportSceneToFBX(mesh,{clip:new T.AnimationClip('Test',duration,[
    new T.VectorKeyframeTrack('Model.position',times,values)
  ])});
  assert.throws(()=>invalid([0,.5,1],86400),/too large to bake/);
  assert.throws(()=>invalid([0,1e-13,1]),/time precision/);
  assert.throws(()=>invalid([0,NaN,1]),/Non-finite/);
  assert.deepEqual(mesh.position.toArray(),[0,0,0]);
});

test('repeated FBX selection keeps exactly one authored root including its transform and action',async()=>{
  const p=project(),root=new T.Group();
  root.name='Group_0';root.position.x=.2;
  const child=new T.Mesh(new T.BoxGeometry());child.name='Body';
  root.add(child);
  p.sm.addObject(root,null,false,false);
  root.animations=[new T.AnimationClip('Move',1,[
    new T.VectorKeyframeTrack(root.uuid+'.position',[0,1],[.2,0,0,.4,0,0])
  ])];
  let current=root;
  for (let i=0;i<3;i++) {
    const back=await fbx(p,current);
    assert.equal(back.name,root.name);
    assert.equal(back.children.length,1);
    assert.equal(back.children[0].name,'Body','do not serialize a transport holder above the real root');
    assert.ok(Math.abs(back.position.x-.2)<1e-6);
    assert.equal(back.animations.length,1);
    const clip=back.animations[0];
    assert.ok(Math.abs(clip.tracks.find(t=>t.name.endsWith('.position')).values.at(-3)-.4)<1e-6);
    current=fbxInMetres(back);
    current.animations=bindClipTargets(current,current.animations,{legacy:true});
  }
});

test('STEP in FBX holds translation, quaternion and morph up to the subframe transition and the final key',async()=>{
  const p=project(),mesh=face(p),id=mesh.uuid;
  const at=[0,.51,1],step=T.InterpolateDiscrete;
  const clip=new T.AnimationClip('Hold',1,[
    new T.VectorKeyframeTrack(id+'.position',at,[0,0,0,1,0,0,2,0,0],step),
    new T.QuaternionKeyframeTrack(id+'.quaternion',at,[0,.7,1.9].flatMap(a=>
      new T.Quaternion().setFromEuler(new T.Euler(0,0,a)).toArray()),step),
    new T.NumberKeyframeTrack(id+'.morphTargetInfluences[0]',at,[.15,.57,.22],step),
    new T.VectorKeyframeTrack(id+'.scale',[0,1],[1,1,1,1,1,2])
  ]);
  mesh.animations=[clip];
  const parsed=await fbx(p,mesh);
  const channels=parsed.animations[0].tracks;
  for(const t of [.505,.50999,.50999997,.51,.73,.99999,1]) {
    for(const track of clip.tracks) {
      const prop=track.name.split('.')[1];
      const data=channels.find(c=>c.name.split('.')[1]===prop);
      assert.equal(data.getInterpolation(),track.getInterpolation(),prop);
      const actual=data.createInterpolant().evaluate(t);
      const expected=track.createInterpolant().evaluate(t);
      assert.equal(actual.length,expected.length);
      for(let i=0;i<actual.length;i++)assert.ok(Math.abs(actual[i]-expected[i])<1e-5,[prop,t,actual[i],expected[i]].join(' '));
    }
  }
  // Many downstream readers ignore FBX interpolation flags. Simulate that
  // reader on the actual serialized sample positions, separate from our loader.
  const linear=channels.find(c=>c.name.endsWith('.position')).clone().setInterpolation(T.InterpolateLinear);
  assert.equal(linear.createInterpolant().evaluate(.50999)[0],0);
  assert.equal(linear.createInterpolant().evaluate(.51)[0],1);
  const raw=exportSceneToFBX(mesh,{clip,format:'ascii'}).fbx;
  const flags=[...raw.matchAll(/KeyAttrFlags: \*1 \{\s*a: (\d+)/g)].map(m=>Number(m[1]));
  assert.equal(flags.filter(n=>n===2).length,7);
  assert.equal(flags.filter(n=>n===4).length,3);
});

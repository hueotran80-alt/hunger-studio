import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import { StudioExporter } from '../js/exporters/export-import.js';
import { SceneManager } from '../js/core/scene-manager.js';
import { ensureLightHelper, setLightInfluence } from '../js/core/light-helper.js';
import { withFileReaderStub, withDomStubs, makeSceneFixture } from './track4/test_helpers.mjs';
import { createAgent } from '../js/agent/agent-api.js';
import { makeGLB } from './track4/gltf-import-fixture.mjs';

const key = 'KHR_materials_variants';
function json(bytes) {
  const b = Buffer.from(bytes);
  return JSON.parse(b.subarray(20,20+b.readUInt32LE(12)));
}
function sample(change = () => {}) {
  const a=Buffer.from(makeGLB()), doc=json(a);
  const tail=a.subarray(20+a.readUInt32LE(12));
  doc.materials = [[.25,.3,.57],[.6,.81,.1],[.2,.3,.4]].map((rgb,i) => ({
    name: 'fabric'+i,pbrMetallicRoughness:{ baseColorFactor:[...rgb,1] },
  }));
  doc.extensionsUsed = [key];
  doc.extensions = { [key]: { variants:[{name:'Blue'},{name:'Green'},{name:'Night'}] } };
  const prim = doc.meshes[0].primitives[0];
  prim.material=1;
  prim.extensions={ [key]:{ mappings:[{material:0, variants:[0,2]}, {material:1, variants:[1]}] } };
  // Identical geometry and default material with a different set of alternates.
  doc.meshes.push({primitives:[{...prim, extensions:{[key]:{mappings:[{material:2,variants:[1]}]}}}]});
  doc.nodes.push({name:'Foot',mesh:1});
  doc.scenes[0].nodes.push(2);
  change(doc);
  const data=Buffer.from(JSON.stringify(doc)),pad=Buffer.alloc((4-data.length%4)%4,32);
  const header=a.subarray(0,20);
  header.writeUInt32LE(header.length+data.length+pad.length+tail.length,8);
  header.writeUInt32LE(data.length+pad.length,12);
  return new Uint8Array(Buffer.concat([header,data,pad,tail]));
}
function project() {
  const scene = new THREE.Scene(), sm = new SceneManager(scene);
  return new StudioExporter({scene, sceneManager:sm, camera:new THREE.PerspectiveCamera()});
}
async function glb(exp,root,options={}) {
  const {buffer}=await exp.exportGLTF(root,{binary:true,download:false,quiet:true,...options});
  return json(buffer);
}
function verify(data) {
  assert.ok(data.extensionsUsed?.includes(key),'lost the variant set');
  assert.equal(data.materials.length,3);
  assert.doesNotMatch(JSON.stringify(data),/gltfExtensions|studioVariants|studioGltfDocuments/);
  assert.deepEqual(data.extensions[key].variants.map(v=>v.name),['Blue','Green','Night']);
  for (const [name,expected] of [['Tip',[['fabric0',[0,2]],['fabric1',[1]]]],['Foot',[['fabric2',[1]]]]]) {
    const node=data.nodes.find(n=>n.name===name);
    const p=data.meshes[node.mesh].primitives[0];
    assert.equal(data.materials[p.material].name,'fabric1');
    assert.deepEqual(p.extensions[key].mappings.map(m=>[data.materials[m.material]?.name,m.variants]),expected);
  }
  assert.deepEqual(data.materials.find(m=>m.name==='fabric0').pbrMetallicRoughness.baseColorFactor,[.25,.3,.57,1]);
}

test('GLB and WBS keep inactive resources and primitive bindings across import/export', () => withFileReaderStub(async()=>{
  const e=project(),root=await e.importGLTF(sample());
  verify(await glb(e,root));
  const data=e.exportProjectData();
  const bad=structuredClone(data);
  bad.sceneGraph.materials=bad.sceneGraph.materials.filter(m=>m.name!=='fabric0');
  await assert.rejects(e.importProjectJSON(bad),/variant/i);
  assert.ok(root.parent,'corrupt WBS replaced the scene');
  const other=project();
  await other.importProjectPackage((await e.exportProjectPackage({download:false})).bytes);
  const r=other.sceneManager.rootContainer.children[0];
  verify(await glb(other,r,{optimize:false}));
  const duplicate=other.sceneManager.duplicateObject(r);
  verify(await glb(other,duplicate));
  const pub=await glb(other,r,{displayOnly:true});
  assert.doesNotMatch(JSON.stringify(pub),/KHR_materials_variants|fabric0|Blue/);
}));

test('invalid variant references cannot silently produce a partial import',async()=>{
  for(const change of [
    d=>d.meshes[0].primitives[0].extensions[key].mappings[0].material=9,
    d=>d.meshes[0].primitives[0].extensions[key].mappings[0].variants.push(1),
    d=>d.meshes[0].primitives[0].extensions[key].mappings[0].variants.push(3),
    d=>delete d.extensions,
  ]) await assert.rejects(project().prepareGLTF(sample(change)),/variant/i);
});

test('repeated primitives share their mesh without aliasing different variant mappings',()=>withFileReaderStub(async()=>{
  const e=project(), root=await e.importGLTF(sample(d=>{
    d.extensionsRequired=[key];
    d.nodes.push({name:'Twin',mesh:0,translation:[4,0,0]});
    d.scenes[0].nodes.push(3);
  }));
  for (const doc of [await glb(e,root), await glb(e,root,{compression:'auto'})]) {
    verify(doc);
    assert.ok(doc.extensionsRequired.includes(key));
    assert.equal(doc.meshes.length,2);
    assert.equal(doc.nodes.find(n=>n.name==='Twin').mesh,doc.nodes.find(n=>n.name==='Tip').mesh);
  }
}));

test('agent startup and objectAdded leave generated light targets anonymous',()=>withDomStubs(()=>withFileReaderStub(async()=>{
  const ext='KHR_lights_punctual';
  for (const loaded of [true,false]) {
    const fx=makeSceneFixture();
    const e=project();
    fx.app.sceneManager=e.sceneManager;
    const {root}=await e.prepareGLTF(sample(d=>{
      d.extensionsUsed.push(ext);
      d.extensions[ext]={lights:[{type:'directional'}]};
      d.nodes.push({name:'Source',extensions:{[ext]:{light:0}}});
      d.scenes[0].nodes.push(3);
    }));
    const lamp=root.getObjectByName('Source');
    assert.equal(lamp.target.name,'');
    if (loaded) e.sceneManager.addObject(root);
    await createAgent(fx.app);
    if (!loaded) e.sceneManager.addObject(root);
    assert.equal(lamp.target.name,'');
    assert.ok(!((await glb(e,root)).nodes.find(n=>n.extensions?.[ext])).children?.length);
  }
})));

test('light gizmos do not travel in GLB extras or replace authored metadata',()=>withFileReaderStub(async()=>{
  const ext='KHR_lights_punctual';
  const e=project(), {root}=await e.prepareGLTF(sample(d=>{
    d.extensionsUsed.push(ext);
    d.extensions[ext]={lights:[{type:'directional',name:'Sun source'}]};
    d.nodes.push({name:'Key',extras:{label:{lightHelper:'author'}},extensions:{[ext]:{light:0}}});
    d.scenes[0].nodes.push(3);
  }));
  const lamp=root.getObjectByName('Key');
  const helper=ensureLightHelper(lamp);
  setLightInfluence(lamp,true);
  lamp.userData._shadowDesired=true;
  const doc=await glb(e,root);
  const l=doc.nodes.find(n=>n.extensions?.[ext]);
  assert.equal(l.name,'Key');
  assert.equal(doc.extensions[ext].lights[0].name,'Sun source');
  assert.ok(!JSON.stringify(doc).includes('_gltfLightName'));
  assert.deepEqual(l.extras.label,{lightHelper:'author'});
  assert.equal(l.children,undefined);
  for (const field of ['lightHelper','influenceOverlay','showInfluence','lightHelperSelected','_shadowDesired']) {
    assert.equal(Object.hasOwn(l.extras,field),false,field);
  }
  assert.equal(lamp.userData.lightHelper,helper);
  assert.equal(lamp.userData.showInfluence,true);
  e.sceneManager.addObject(root);
  const next = project();
  await next.importProjectPackage((await e.exportProjectPackage({download:false})).bytes);
  const reopened = await glb(next,next.sceneManager.rootContainer);
  assert.equal(reopened.extensions[ext].lights[0].name,'Sun source');
  assert.equal(reopened.nodes.find(n=>n.extensions?.[ext]).name,'Key');
}));

test('an edited aim changes the light direction and keeps user content on the original parent',()=>withFileReaderStub(async()=>{
  const ext='KHR_lights_punctual';
  const e=project(), root=await e.importGLTF(sample(d=>{
    d.extensionsUsed.push(ext);
    d.extensions[ext]={lights:[{type:'spot'}]};
    d.nodes.push({name:'Source',translation:[2,3,4],extensions:{[ext]:{light:0}}});
    d.scenes[0].nodes.push(3);
  }));
  const lamp=root.getObjectByName('Source');
  lamp.target.position.set(.5,-.25,-.7);
  const expected=lamp.target.position.clone().normalize();
  for(const named of [false,true]) {
    if(named) lamp.target.name='Authored marker';
    const out=await glb(e,root);
    const l=out.nodes.find(n=>n.extensions?.[ext]);
    const ray=new THREE.Vector3(0,0,-1);
    if (l.matrix) ray.transformDirection(new THREE.Matrix4().fromArray(l.matrix));
    else if (l.rotation) ray.applyQuaternion(new THREE.Quaternion().fromArray(l.rotation));
    assert.ok(ray.distanceTo(expected)<1e-6);
    assert.equal(out.nodes.filter(n=>n.name==='Authored marker').length,Number(named));
    assert.equal(out.nodes.length,5+Number(named));
    assert.equal(lamp.target.parent,lamp);
  }
}));

test('discard obsolete raw indices from already damaged extras, preserve unrelated metadata',()=>withFileReaderStub(async()=>{
  const e=project(),root=await e.importGLTF(sample(d=>{
    const p=d.meshes[0].primitives[0];
    d.nodes[1].extras={gltfExtensions:{[key]:p.extensions[key],Other:{label:'keep'}}};
    delete d.extensions;delete d.extensionsUsed;
    for(const m of d.meshes)delete m.primitives[0].extensions;
  }));
  const out=await glb(e,root);
  assert.ok(!JSON.stringify(out).includes(key));
  assert.equal(out.nodes.find(n=>n.name==='Tip').extras.gltfExtensions.Other.label,'keep');
}));

for (const type of ['directional','spot']) test(type+' keeps direction and authored children across four GLB and WBS rounds',()=>withFileReaderStub(async()=>{
  const light = 'KHR_lights_punctual';
  const rotation = new THREE.Quaternion().setFromEuler(new THREE.Euler(.42,-.35,.27));
  let file = sample(d=>{
    d.extensionsUsed.push(light);
    d.extensions[light] = {lights:[{type,intensity:2.7}]};
    d.nodes.push({name:'Lamp',children:[4,5],rotation:rotation.toArray(),extensions:{[light]:{light:0}}},
      {name:'Object3D',translation:[0,0,-1]}, {name:'User',extras:{note:'authored'}});
    d.scenes[0].nodes.push(3);
  });
  const axis = new THREE.Vector3(0,0,-1).applyQuaternion(rotation);
  for(let i=0;i<4;i++) {
    const e=project(), r=await e.importGLTF(file);
    const p=project();
    await p.importProjectPackage((await e.exportProjectPackage({download:false})).bytes);
    const doc=p.sceneManager.rootContainer.children[0], lamp=doc.getObjectByName('Lamp');
    assert.equal(lamp.target.parent,lamp);
    const direction=lamp.target.getWorldPosition(new THREE.Vector3()).sub(lamp.getWorldPosition(new THREE.Vector3())).normalize();
    assert.ok(direction.distanceTo(axis)<1e-6);
    const out=await p.exportGLTF(doc,{binary:true,onlyVisible:false,download:false,quiet:true});
    file=new Uint8Array(out.buffer);
    const d=json(file), l=d.nodes.find(n=>n.extensions?.[light]);
    assert.equal(d.nodes.length,6);
    assert.equal(l.children.length,2);
    assert.ok(l.children.some(j=>d.nodes[j].extras?.note==='authored'));
    assert.equal(d.extensions[light].lights[0].type,type);
    assert.equal(d.extensions[light].lights[0].intensity,2.7);
    verify(d);
    assert.ok(r.parent);
  }
}));

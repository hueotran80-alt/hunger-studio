import assert from 'node:assert/strict';
import * as T from 'three';
import { StudioExporter } from '../js/exporters/export-import.js';
import { dehydrateProjectBlobs, hydrateProjectBlobs } from '../js/core/project-migrator.js';

const io = Object.create(StudioExporter.prototype);
const cylinder = new T.CylinderGeometry(1,1,2,32);
const src = cylinder.getAttribute('normal').array;
const field = io._encodeNumbers(src);
assert.ok(field.sparse && field.count === 588);
const project = {
  sceneGraph: {
    geometries:[{data:{attributes:{normal:{type:'Float32Array',itemSize:3,array:field}}}}],
    animations:[{tracks:[{values:field}]}]
  }
};
const blobs = new Map();
const {manifest} = await dehydrateProjectBlobs(project, async bytes=>{
  const id='blob'+blobs.size;
  blobs.set(id,bytes.slice());
  return id;
});
const res = await hydrateProjectBlobs(manifest,id=>blobs.get(id));
const graph=io._decodeSceneGraphBinary(res.data.sceneGraph);
assert.deepEqual(graph.geometries[0].data.attributes.normal.array,Array.from(src));
assert.deepEqual(graph.animations[0].tracks[0].values,Array.from(src));
console.log('PASS sparse normals and animation keys survive WBS storage');

import { repairProjectNormals } from '../js/exporters/project-validation.js';
import { PointShadowState } from '../js/render/point-shadow-state.js';
import { syncGlassShadow } from '../js/render/glass-shadow.js';
import { usesStudioRig, withSceneLighting } from '../js/render/studio-lighting.js';
import { SceneManager } from '../js/core/scene-manager.js';
import { Engine } from '../js/core/engine.js';
import { EnvironmentStudio } from '../js/core/environment-studio.js';
import { RapidStudio } from '../js/scripting/rapid-api.js';
import { bindLightHelpers } from '../js/core/light-helper.js';

const mesh=new T.Mesh(cylinder.clone());
const specs=[{uuid:mesh.uuid,geometry:{type:'CylinderGeometry',parameters:cylinder.parameters}}];
const truncate=()=>mesh.geometry.setAttribute('normal',new T.BufferAttribute(src.filter(x=>x!==0),3));
truncate();
repairProjectNormals(mesh,specs);
assert.deepEqual(mesh.geometry.attributes.normal.array,src);
const normals=mesh.geometry.attributes.normal;
normals.setXYZ(0,1,0,0);
repairProjectNormals(mesh,specs);
assert.equal(mesh.geometry.attributes.normal,normals);
truncate();
mesh.geometry.attributes.position.setX(0,3);
repairProjectNormals(mesh,specs);
assert.notDeepEqual(mesh.geometry.attributes.normal.array,src);
assert.equal(mesh.geometry.attributes.normal.array.length,src.length);
console.log('PASS unchanged cylinder recovered exactly, valid custom normals kept, edited geometry recalculated');

const engine=Object.create(Engine.prototype);
const scene=engine.scene=new T.Scene(), group=new T.Group();
scene.add(group);
engine.lights={group,keyLight:new T.DirectionalLight(),fillLight:new T.DirectionalLight(),
  rimLight:new T.DirectionalLight(),ambient:new T.AmbientLight()};
group.add(engine.lights.keyLight,engine.lights.fillLight,engine.lights.rimLight,engine.lights.ambient);
engine.lights.keyLight.castShadow=true;
engine.requestRender=()=>{};
engine.updateSelectionHelper=()=>{};
engine.updateActiveGizmo=()=>{};
const sm=new SceneManager(scene);
engine.attachSceneManager(sm);
bindLightHelpers(sm);
const sun=Object.create(RapidStudio.prototype);
sun._engine=engine;
assert.ok(usesStudioRig(engine));
const lamps=Array.from({length:4},()=>new T.PointLight());
for(const lamp of lamps){
  lamp.castShadow=true;
  sm.addObject(lamp,null,false,false);
}
assert.ok(lamps.every(l=>l.castShadow));
lamps.forEach(l=>{l.intensity=0;l.visible=false});
assert.equal(usesStudioRig(engine),false);
assert.throws(()=>withSceneLighting(engine,scene,{},()=>{
  assert.equal(group.visible,false);throw Error('intentional');
}),/intentional/);
assert.equal(group.visible,true);
lamps.forEach(l=>{l.intensity=1;l.visible=true});
engine.markShadowDirty=()=>{};
sun.setupSunLight({intensity:4,fillIntensity:.2,rimIntensity:.3,elevation:30});
sun.setupSunLight({azimuth:80});
assert.ok(usesStudioRig(engine));
assert.equal(lamps.filter(l=>l.castShadow).length,3);
assert.deepEqual(engine.lights.sun,{intensity:4,fillIntensity:.2,rimIntensity:.3,elevation:30,azimuth:80});
EnvironmentStudio.prototype._resetStudioLighting.call({lights:engine.lights});
engine.refreshShadowBudget();
assert.ok(lamps.every(l=>l.castShadow));
assert.equal(engine.lights.fillLight.intensity,.85);
assert.equal(engine.lights.rimLight.intensity,1.2);
assert.deepEqual(engine.lights.keyLight.target.position.toArray(),[0,0,0]);
console.log('PASS authored vs fallback lights, shadow slots, hidden lights, sun settings and reset');

const glass=new T.MeshPhysicalMaterial({transmission:1,ior:1.5,color:0xffffff});
syncGlassShadow(glass);
const filter=glass.castShadowNode;
assert.ok(Math.abs(filter.value.x-.9216)<1e-6);
glass.color.setRGB(.5,1,1);
syncGlassShadow(glass);
assert.equal(filter,glass.castShadowNode);
assert.equal(filter.value.x*2,filter.value.y);
glass.metalness=.25;
syncGlassShadow(glass,true);
assert.ok(Math.abs(filter.value.x-(.5*.75*.96)**2)<1e-6,'Missing far boundary in solid glass');
syncGlassShadow(glass);
assert.ok(Math.abs(filter.value.x-.5*.75*.96**2)<1e-6,'Applied a solid filter to a thin sheet');
glass.transmission=0;syncGlassShadow(glass);
assert.equal(glass.castShadowNode,undefined);
glass.transmission=1;glass.thickness=.1;syncGlassShadow(glass);
assert.equal(glass.castShadowNode,undefined);
glass.thickness=0;
const custom=glass.castShadowNode={};
syncGlassShadow(glass);
assert.equal(glass.castShadowNode,custom);
console.log('PASS thin glass reacts to edits and leaves opaque, volume and custom shaders alone');

const frame={scene:new T.Scene(),camera:new T.PerspectiveCamera(),renderer:{backend:{},shadowMap:{type:T.PCFShadowMap}}};
const state=new PointShadowState(), lamp=new T.PointLight(), parent=new T.Group();
const m=new T.MeshStandardMaterial({map:new T.Texture()});
const caster=new T.Mesh(new T.BoxGeometry(),m);
caster.castShadow=true;
parent.add(caster);
frame.scene.add(parent,lamp);
const target=lamp.shadow.map=new T.WebGLCubeRenderTarget(32);
function reuse(){
  frame.scene.updateMatrixWorld(true);
  return state.reusable(frame,lamp,target);
}
assert.equal(reuse(),false);
frame.camera.position.x+=1;
assert.equal(reuse(),true);
for(const change of [
  ()=>parent.position.x++, ()=>lamp.position.y++, ()=>frame.camera.layers.enable(2),
  ()=>caster.geometry.attributes.position.needsUpdate=true, ()=>caster.geometry.index.needsUpdate=true,
  ()=>caster.geometry.attributes.uv.needsUpdate=true, ()=>m.map.offset.x++,
  ()=>m.map.channel++, ()=>m.map.needsUpdate=true, ()=>m.side=T.DoubleSide,
  ()=>m.opacity=.4, ()=>target.dispose(), ()=>lamp.shadow.mapSize.x*=2,
  ()=>lamp.shadow.camera.near+=.1, ()=>caster.visible=false, ()=>caster.visible=true
]){
  change();
  assert.equal(reuse(),false,String(change));
  assert.equal(reuse(),true,String(change));
}
lamp.shadow.needsUpdate=true;
assert.equal(reuse(),false);
lamp.shadow.needsUpdate=false;
for(const k of ['alphaMap','displacementMap','castShadowPositionNode','depthNode','castShadowNode','positionNode']){
  m[k]={};
  assert.equal(reuse(),false);
  assert.equal(reuse(),false,k);
  m[k]=null;
  assert.equal(reuse(),false);
  assert.equal(reuse(),true);
}
state.dispose();
assert.equal(reuse(),false);
console.log('PASS camera-only reuse, transforms, layers, UV, buffers, target changes, custom and dynamic casters');

import { solidProfile } from '../js/render/raster-surfaces.js';
import { panelModel } from '../js/render/panel-refraction.js';

const box=new T.BoxGeometry(2,2,2);
const panel=new T.Mesh(box,new T.MeshPhysicalMaterial({transmission:1}));
assert.equal(solidProfile(panel).box,true);
assert.equal(typeof panelModel(panel),'function');
panel.material.userData.thinWalled=true;
assert.equal(panelModel(panel),undefined);
delete panel.material.userData.thinWalled;
panel.material.thickness=.1;
assert.equal(panelModel(panel),undefined);
panel.material.thickness=0;
const bpos=box.getAttribute('position');
bpos.setY(0,.8); bpos.needsUpdate=true;
assert.equal(panelModel(panel),undefined,'edited box metadata must not reactivate optics');
panel.geometry=new T.BoxGeometry(1,2,.1);
panel.geometry.setDrawRange(0,30);
assert.equal(panelModel(panel),undefined,'open panel');
panel.geometry.setDrawRange(0,Infinity);
assert.equal(typeof panelModel(panel),'function');
assert.equal(solidProfile(new T.Mesh(new T.SphereGeometry(1,12,8))),null);
const carrier=new T.Group();
carrier.add(panel);
carrier.scale.x=2;
panel.rotation.y=Math.PI/4;
assert.equal(panelModel(panel),undefined,'shear violates orthogonal reflection planes');
panel.rotation.y=0;
panel.scale.y=0;
assert.equal(panelModel(panel),undefined,'singular transform');
panel.scale.y=-.25;
assert.equal(typeof panelModel(panel),'function','orthogonal reflected transform');
panel.scale.y=1;
panel.material.ior=.9;
assert.equal(panelModel(panel),undefined,'unsupported refraction into a lower-index medium');
panel.material.ior=1.5;

const room=new T.Scene();
const floor=new T.Mesh(new T.BoxGeometry(8,.1,8),new T.MeshStandardMaterial());
const disk=new T.Mesh(new T.CylinderGeometry(1,1,.1,32),new T.MeshStandardMaterial());
disk.position.y=.8;disk.castShadow=true;floor.receiveShadow=true;
room.add(panel,floor,disk);
const mock={shadowMap:{transmitted:true}};
const withRoom=callback=>withSceneLighting({scene:room},room,mock,callback);
panel.castShadow=true;
panel.material.color.setRGB(.5,.75,1);
withRoom(()=>assert.equal(panel.material.castShadowNode.value.x*4,panel.material.castShadowNode.value.z));
panel.material.userData.thinWalled=true;
withRoom(()=>assert.equal(panel.material.castShadowNode.value.x*2,panel.material.castShadowNode.value.z));
delete panel.material.userData.thinWalled;
panel.castShadow=false;
const initial=panel.material.toJSON();
for(let i=0;i<2;i++){
  assert.throws(()=>withRoom(()=>{
    assert.ok(floor.material.aoNode?.isNode);
    assert.equal(typeof panel.material.setupLighting,'function');
    throw Error('intentional render failure');
  }),/intentional render failure/);
  assert.equal(floor.material.aoNode,undefined);
  assert.equal(panel.material.setupLighting,undefined);
  assert.deepEqual(panel.material.toJSON(),initial);
}
const versionBefore=floor.material.version;
disk.position.y+=.2;
withRoom(()=>assert.ok(floor.material.aoNode?.isNode));
assert.equal(floor.material.version,versionBefore,'moving overhang recompiled receiver');
disk.visible=false;
withRoom(()=>assert.equal(floor.material.aoNode,undefined));
disk.visible=true;
floor.material.aoMap=new T.Texture();
withRoom(()=>assert.equal(floor.material.aoNode,undefined,'respect authored AO'));
floor.material.aoMap=null;
const joined=new T.Mesh(box.toNonIndexed(),[floor.material,panel.material]);
room.add(joined);
withRoom(()=>{
  assert.equal(floor.material.aoNode,undefined);
  assert.equal(panel.material.setupLighting,undefined);
});
room.remove(joined);
withRoom(()=>assert.ok(floor.material.aoNode?.isNode));
const shared=new T.Mesh(new T.SphereGeometry(1,12,8),panel.material);
room.add(shared);
for(let i=0;i<2;i++){
  // Resolve exclusions before looking up per-object bounds, in both orders.
  assert.doesNotThrow(()=>withRoom(()=>assert.equal(panel.material.setupLighting,undefined)));
  room.add(panel);
}
room.remove(shared);
withRoom(()=>assert.equal(typeof panel.material.setupLighting,'function'));
panel.material.transparent=true;
mock.getClearAlpha=()=>0;
assert.throws(()=>withRoom(()=>{
  assert.equal(panel.material.blending,T.NoBlending,'double compositing during transparent export');
  throw Error('interrupted PNG');
}),/interrupted PNG/);
assert.equal(panel.material.blending,T.NormalBlending,'export changed panel blending');
for (const [field,value] of [['blending',T.AdditiveBlending],['alphaMap',new T.Texture()],['opacity',.5],['transmission',.7]]){
  const original=panel.material[field];
  panel.material[field]=value;
  const blend=panel.material.blending;
  withRoom(()=>assert.equal(panel.material.blending,blend,field));
  panel.material[field]=original;
}
panel.material.transparent=false;
console.log('PASS edited/partial geometry and user optics, object movement, render abort, serialization, material reuse after Join');

import { TSLPostPipeline } from '../js/render/post-processing-tsl.js';
const fakeRenderer={_initialized:true,autoClear:false};
const pipe=new TSLPostPipeline({scene:room,camera:new T.PerspectiveCamera(),renderer:fakeRenderer,
  settings:{ao:{enabled:true},bloom:{enabled:true},dof:{enabled:false}}});
let draws=0;
const renderStub={
  getOutputRenderTarget:()=>null,
  getDrawingBufferSize:v=>v.set(4,4),
  getRenderTarget:()=>null,getMRT:()=>null,setRenderTarget:()=>{},setMRT:()=>{},
  render:()=>draws++
};
pipe.quad.render=()=>{
  for(let i=0;i<4;i++) pipe.scenePass.updateBefore({renderer:renderStub,frameId:1,renderId:i});
};
pipe.render();
assert.equal(draws,1,'nested passes used a temporary clear color');
pipe.render();
assert.equal(draws,2,'next still in same frame was not updated');
assert.equal(fakeRenderer.autoClear,false);
let scissor=false,activeTarget=null,directDraws=0,released=0,abortOutput=false;
Object.assign(fakeRenderer,{backend:{isWebGPUBackend:true},xr:{enabled:false},
  toneMapping:T.AgXToneMapping,outputColorSpace:T.SRGBColorSpace,getRenderTarget:()=>activeTarget,
  getOutputRenderTarget:()=>null,getScissorTest:()=>scissor});
pipe.direct={
  render(){
    directDraws++;
    if(!abortOutput)return;
    fakeRenderer.toneMapping=T.NoToneMapping;
    fakeRenderer.outputColorSpace=T.LinearSRGBColorSpace;
    throw Error('abort output');
  },
  dispose(){released++}
};
pipe.render();
scissor=true;pipe.render(true);scissor=false;
assert.equal(directDraws,0,'Scissor must not bypass the shared intermediate');
activeTarget={};pipe.render(true);activeTarget=null;
assert.equal(directDraws,0,'Render target must not be sent to the canvas');
fakeRenderer.xr.enabled=true;pipe.render(true);fakeRenderer.xr.enabled=false;
assert.equal(draws,6,'Overlay, scissor, render target or XR lost the shared intermediate');
abortOutput=true;
assert.throws(()=>pipe.render(true),/abort output/);
assert.equal(directDraws,1);
assert.equal(fakeRenderer.toneMapping,T.AgXToneMapping);
assert.equal(fakeRenderer.outputColorSpace,T.SRGBColorSpace);
assert.equal(fakeRenderer.autoClear,false);
pipe.dispose();
assert.equal(released,1);
console.log('PASS nested post processing draws only once and never skips the next still');

// The production WebGPU graph must dispatch one ordered group. A separate
// pyramid per output silently adds dozens of passes even if the PNG looks right.
{
  let active=null, count=0, calls=0;
  const r={
    backend:{isWebGPUBackend:true}, _initialized:true, autoClear:false,
    getRenderTarget:()=>active, setRenderTarget:t=>{active=t},
    getActiveCubeFace:()=>0,getActiveMipmapLevel:()=>0,
    getRenderObjectFunction:()=>null,setRenderObjectFunction(){},
    getPixelRatio:()=>1,setPixelRatio(){},getMRT:()=>null,setMRT(){},
    getClearColor:v=>v,getClearAlpha:()=>0,setClearColor(){},
    getScissorTest:()=>false,setScissorTest(){},
    getDrawingBufferSize:v=>v.set(815,403),
    render(){calls++},
    compute(steps){
      count++;
      assert.equal(steps.length,11);
      assert.ok(steps.every(s=>s.isComputeNode));
      throw Error('compute abort');
    }
  };
  const pipeline=new TSLPostPipeline({scene:room,camera:new T.PerspectiveCamera(),renderer:r,
    settings:{ao:{enabled:false},bloom:{enabled:true},dof:{enabled:false}}});
  const fx=pipeline.bloomNode;
  assert.ok(fx.output?.isStorageTexture);
  assert.throws(()=>fx.updateBefore({renderer:r}),/compute abort/);
  assert.equal(active,null);
  assert.equal(r.autoClear,false);
  assert.deepEqual([calls,count],[1,1]);
  assert.deepEqual(fx.levels.map(l=>l.size.value.toArray()),[[407,201],[203,100],[101,50],[50,25],[25,12]]);
  for(const {first,second,h,v} of fx.levels){
    const grid=[Math.ceil(h.image.width/8),Math.ceil(h.image.height/8),1];
    assert.deepEqual(first.dispatchSize,grid);
    assert.deepEqual(second.dispatchSize,grid);
    assert.deepEqual(h.image,v.image);
  }
  assert.deepEqual(fx.composite.dispatchSize,[51,26,1]);
  assert.deepEqual([fx.output.image.width,fx.output.image.height],[407,201]);
  assert.deepEqual([fx.bright.width,fx.bright.height],[407,201]);
  assert.equal(fx.output,fx.levels[0].h);
  const textures=fx.levels.flatMap(({h,v})=>[h,v]);
  assert.equal(new Set(textures).size,10);
  assert.ok(textures.every(t=>!t.generateMipmaps && t.type===T.HalfFloatType));
  fx.setSize(1,1);
  assert.ok(textures.every(t=>t.image.width===1 && t.image.height===1));
  const released=[];
  const owned=[...textures,...fx.steps,fx.bright,fx.quad.material];
  for(const obj of owned)obj.addEventListener('dispose',()=>released.push(obj));
  pipeline.dispose();
  assert.equal(released.length,owned.length);
  assert.equal(new Set(released).size,owned.length);
}
console.log('PASS batched Bloom, odd sizes, no implicit mip chain, abort and disposal');

import { contactIrradiance } from '../js/render/contact-irradiance.js';
{
  // A red source at +Z casts the strongest red shadow towards -Z.
  // Green and blue are a uniform sky, so their blocked fractions match A.
  const data=new Float32Array(64*32*4);
  for(let i=0;i<data.length;i+=4)data.set([(i/4)%64<32?1:10,1,1,1],i);
  const sky=new T.DataTexture(data,64,32,T.RGBAFormat,T.FloatType);
  sky.mapping=T.EquirectangularReflectionMapping;
  room.environment=room.userData.rawEnvironmentSource=sky;
  const lamp=new T.PointLight(0xff6600,5);
  lamp.position.set(1,1,0);
  disk.position.set(0,.8,0);
  let occlusion;
  withRoom(()=>{occlusion=floor.material.aoNode});
  assert.ok(occlusion?.isNode);
  assert.equal(floor.material.setupLightingModel,undefined,'HDR hook leaked after drawing');
  const receiver={mesh:floor,box:true,center:floor.position,height:.1};
  const top={mesh:disk,center:disk.position,height:.1,w:2,l:2,area:Math.PI,ux:1,uz:0};
  disk.material.color.setRGB(.75,.25,.1);
  const draw=()=>contactIrradiance(room,receiver,[top],occlusion,[lamp]);
  const field=draw(), map=field.map, size=map.image.width;
  const at=(v,k=0)=>map.image.data[4*(Math.floor(size*v)*size+size/2)+k];
  assert.ok(at(.25)>at(.75)+30,'Reversed HDR projected shadow');
  assert.ok(Math.abs(at(.25,1)-at(.25,3))<=1 && at(.25,1)===at(.25,2));
  const expected=1/(1+(.8-.05-.05)**2);
  assert.ok(Math.abs(at(.5,3)/255-expected)<.05,'Disk projected solid angle');
  const {x,y,z}=field.albedo.value;
  assert.ok(x>y && y>z && z>0,'Non-finite or reversed return color');
  const energy=field.energy.value.clone(), generation=map.version;
  assert.ok(energy.x>5 && energy.y>energy.z && energy.z===1);
  lamp.position.x+=1;
  disk.position.x+=.1;
  assert.equal(draw().map.version,generation,'Translation or lamp movement rebuilt the sky');
  assert.ok(field.energy.value.x<energy.x);
  assert.equal(field.center.value.x,disk.position.x);
  room.environmentRotation.y=Math.PI;
  assert.ok(draw().map.version>generation && at(.25)<at(.75)-30,'Sky rotation');
  const rotated=map.version;
  data.fill(1);
  sky.needsUpdate=true;
  assert.ok(draw().map.version>rotated && at(.25)===at(.25,3),'Stale sky');
  room.environmentIntensity=0;
  lamp.position.y=.7499;
  const a=draw().energy.value.x;
  lamp.position.y=.7501;
  const b=draw().energy.value.x;
  assert.ok(a>0 && Math.abs(a-b)<.001,'Bounce flickers when crossing the underside');
  lamp.layers.set(1);
  assert.equal(draw().energy.value.length(),0,'Light from an excluded layer');
  disk.position.x=0;
  room.environmentIntensity=1;
  room.environmentRotation.y=0;
  room.environment=new T.Texture();
  withRoom(()=>assert.equal(floor.material.setupLightingModel,undefined,'Stale HDR source after swap'));
  room.environment=sky;
  assert.throws(()=>withRoom(()=>{
    assert.equal(floor.material.setupLightingModel,field.setupLightingModel);
    throw Error('abort with HDR');
  }),/abort with HDR/);
  assert.equal(floor.material.setupLightingModel,undefined);
  assert.equal(floor.material.aoNode,undefined);
  const sharedFloor=floor.clone();
  sharedFloor.position.y=-.2;
  room.add(sharedFloor);
  const generation2=map.version;
  withRoom(()=>assert.equal(floor.material.setupLightingModel,undefined));
  assert.equal(map.version,generation2,'Baked an excluded shared receiver');
  room.remove(sharedFloor);
  data.fill(NaN);
  sky.needsUpdate=true;
  assert.equal(draw(),undefined,'Invalid HDR should retain analytic contact shadows');
  let released=0;
  map.addEventListener('dispose',()=>released++);
  floor.material.dispose();floor.material.dispose();
  assert.equal(released,1);
  room.environment=null;
  delete room.userData.rawEnvironmentSource;
  sky.dispose();
}
console.log('PASS sky direction, solid angle, color, moving lamps, shared surfaces, stale sources and disposal');

// Refraction copies the opaque framebuffer once for each scene target.
// A camera swap replaces that target. Releasing a different view's copy
// or leaving the old one alive both break repeated still exports.
import { viewportOpaqueMipTexture } from 'three/tsl';
{
  const setup=()=>new TSLPostPipeline({renderer:fakeRenderer,scene:room,camera:new T.PerspectiveCamera(),
    settings:{ao:{enabled:false},bloom:{enabled:false},dof:{enabled:false}}});
  const active=setup(),other=setup(),dead=[];
  const track=(pipeline,label)=>{
    const copy=viewportOpaqueMipTexture().getTextureForReference(pipeline.scenePass.renderTarget);
    copy.addEventListener('dispose',()=>dead.push(label));
  };
  track(active,'editor');
  track(other,'other view');
  active.syncGraph();
  assert.deepEqual(dead,[]);
  active.camera=new T.PerspectiveCamera();
  active.syncGraph();
  assert.deepEqual(dead,['editor']);
  track(active,'export');
  active.dispose();active.dispose();
  assert.deepEqual(dead,['editor','export']);
  other.dispose();
  assert.deepEqual(dead,['editor','export','other view']);
}
console.log('PASS camera swaps release opaque copies exactly once and preserve other views');

// node --import ./tests/three-resolve-hooks.mjs tests/test_track50_orbit.mjs
import assert from 'node:assert/strict';
import * as T from 'three';
import { OrbitShadows } from '../js/core/orbit-shadows.js';
import { ViewportGovernor } from '../js/core/viewport-governor.js';

let dpr=1.5;
const scene=new T.Scene(), camera=new T.PerspectiveCamera();
const keyLight=new T.DirectionalLight();
keyLight.castShadow=true;
keyLight.shadow.map=new T.RenderTarget(16,16);
const parent=new T.Group();
const mesh=new T.Mesh(new T.BoxGeometry(),new T.MeshStandardMaterial());
mesh.castShadow=true;
scene.add(parent,keyLight);
parent.add(mesh);
const cache=new OrbitShadows();
const engine={
  camera, scene, lights:{keyLight}, _orbitShadows:cache,
  renderer:{getPixelRatio:()=>dpr,setPixelRatio:n=>{dpr=n},
    backend:{isWebGPUBackend:true,device:{queue:{}}},shadowMap:{enabled:true}}
};
const g=engine.viewportGovernor=new ViewportGovernor({engine});
const refresh=(moving=false)=>cache.render(engine,moving,()=>keyLight.shadow.autoUpdate);
assert.equal(refresh(),true);
g.beginInteraction();
assert.equal(refresh(),true);
camera.position.z++;
assert.equal(refresh(),false);
for(const edit of [
  ()=>parent.position.x++, ()=>keyLight.target.position.z++, ()=>keyLight.position.y++,
  ()=>mesh.geometry.attributes.position.needsUpdate=true, ()=>mesh.geometry.index.needsUpdate=true,
  ()=>mesh.material.side=T.DoubleSide, ()=>mesh.layers.enable(2), ()=>mesh.visible=false,
  ()=>mesh.visible=true, ()=>keyLight.shadow.camera.zoom++, ()=>camera.layers.enable(3),
  ()=>cache.invalidate()
]){
  edit();
  assert.equal(refresh(),true,String(edit));
  assert.equal(refresh(),false);
}
assert.throws(()=>cache.render(engine,false,()=>{throw Error('draw failure')}),/draw failure/);
assert.equal(keyLight.shadow.autoUpdate,true);
assert.equal(refresh(),true);
mesh.material.alphaTest=.1;
assert.equal(refresh(),true);
assert.equal(refresh(),true);
mesh.material.alphaTest=0;
assert.equal(refresh(true),true);
assert.equal(refresh(),true);
assert.equal(refresh(),false);
const slow=(id,cpu=2,depth=3)=>{for(let i=0;i<4;i++)g.recordQueue(id,cpu,90,depth)};
slow(g.gesture-1);
slow(g.gesture,50);
slow(g.gesture,2,1);
assert.equal(g.stats().pressure,false);
slow(g.gesture);
assert.equal(g.stats().pressure,true);
assert.equal(dpr,1);
g.settleNow();
assert.equal(dpr,1.5);
assert.equal(cache.previous.length,0);
g.beginInteraction();
assert.equal(dpr,.85);
for(let i=0;i<12;i++)g.recordQueue(g.gesture,2,5,1);
assert.equal(g.stats().pressure,false);
g.prepareCapture();
assert.equal(refresh(),true);
assert.equal(dpr,1.5);
assert.equal(g.getEffectiveLodBias(),1);
g.dispose();
console.log('PASS shadow updates, failed draw, pressure, stale callbacks, full detail capture');

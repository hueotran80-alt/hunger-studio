// Exercise Three's real point-shadow loop. Only the GPU command sink and
// sampler readback are simulated. Real frames are checked in test_studio_workflows.
import assert from 'node:assert/strict';
import { Color, PointLight, Scene, WebGPUCoordinateSystem, WebGLCoordinateSystem } from 'three';
import { CubeRenderTarget } from 'three/tsl';
import { SceneManager } from '../js/core/scene-manager.js';
import { registerPointShadows } from '../js/render/point-shadow.js';

registerPointShadows();
function frameFor(gpu, sample) {
  const scene = new Scene();
  const draws = [], clears = [];
  const renderer = {
    backend: gpu ? {device: {}} : {gl: {}, isWebGLBackend:true},
    coordinateSystem: gpu ? WebGPUCoordinateSystem : WebGLCoordinateSystem,
    autoClear: true, clearDepth: 1, face: 0, reads: 0, draws, clears,
    getRenderTarget(){return this.target}, getActiveCubeFace(){return this.face},
    setRenderTarget(target, face=0){this.target=target; this.face=face},
    getClearColor(){return new Color()}, getClearAlpha(){return 0}, setClearColor(){},
    getClearDepth(){return this.clearDepth}, setClearDepth(v){this.clearDepth=v},
    getActiveMipmapLevel(){return 0}, getPixelRatio(){return 1}, setPixelRatio(){},
    getScissorTest(){return false}, setScissorTest(){}, getMRT(){}, setMRT(){},
    getRenderObjectFunction(){}, setRenderObjectFunction(){},
    clear(color,depth,stencil){
      if (color===false) {
        assert.deepEqual([depth,stencil],[true,false]);
        draws.push('init'+this.face);
      } else clears.push([this.face, this.clearDepth]);
    },
    render(object){
      if(object===scene)draws.push('scene'+this.face);
      else if(this.target.isCubeRenderTarget){
        assert.ok(object.isQuadMesh && object.castShadow);
        assert.equal(this.autoClear, false);
        assert.equal(object.material.colorWrite, false);
        assert.equal(object.material.depthNode?.value, 1, 'Far depth must be written by the fragment');
        draws.push('depth'+this.face);
      }
    },
    async readRenderTargetPixelsAsync(target,x,y,w,h){
      assert.deepEqual([target.width,target.height,x,y,w,h],[1,1,0,0,1,1]);
      this.reads++;
      return new Uint8Array([sample,0,0,255]);
    }
  };
  return {scene,renderer};
}
function addLamp(manager) {
  const light = new PointLight();
  light.castShadow = true;
  manager.addObject(light);
  const node = new light._lightNode(light);
  const shadow = node.shadowNode = node.setupShadowNode();
  shadow.shadowMap = new CubeRenderTarget(32);
  return {light,shadow};
}

const faces = [0,1,2,3,4,5];
const scenePass = faces.map(i=>'scene'+i);
const fixedPass = [...scenePass,...faces.map(i=>'depth'+i)];
for (const gpu of [true,false]) for (const sample of [255,42]) {
  const frame = frameFor(gpu,sample), r = frame.renderer;
  const manager = new SceneManager(frame.scene);
  const {light,shadow} = addLamp(manager);
  const initialize = gpu ? [] : faces.map(i=>'init'+i);
  shadow.renderShadow(frame);
  assert.deepEqual(r.draws,[...initialize,...fixedPass],'first export must be protected');
  assert.equal(r.autoClear,true);
  await new Promise(setImmediate);
  assert.deepEqual(r.clears.slice(6), faces.map(i=>[i,(i+1)/8]));
  assert.equal(r.reads,1);
  assert.equal(r.target,shadow.shadowMap);
  assert.equal(r.face,5);
  assert.equal(r.clearDepth,1);

  r.draws.length=0;
  const second=addLamp(manager);
  second.shadow.renderShadow(frame);
  await new Promise(setImmediate);
  assert.equal(r.reads,1,'repeated device probe');
  const normal=sample===255?scenePass:fixedPass;
  assert.deepEqual(r.draws,[...initialize,...normal]);
  r.draws.length=0;
  second.shadow.renderShadow(frame);
  assert.deepEqual(r.draws,normal,'existing allocation was needlessly cleared');
  second.light.shadow.mapSize.set(64,64);
  r.draws.length=0;
  second.shadow.renderShadow(frame);
  assert.deepEqual(r.draws,[...initialize,...normal],'resized cube missing initialization');
  second.shadow.shadowMap.dispose();
  r.draws.length=0;
  second.shadow.renderShadow(frame);
  assert.deepEqual(r.draws,[...initialize,...normal],'disposed cube retained old state');

  let released=0;
  shadow.resolveQuad.material.addEventListener('dispose',()=>released++);
  manager.removeObject(light);
  manager.undo();
  assert.equal(released,0,'Undo still owns light');
  manager.redo();
  manager.deepDisposeObject(light);
  manager.deepDisposeObject(light);
  assert.equal(released,1);
  manager.deepDisposeObject(second.light);
  console.log('PASS',gpu?'WebGPU':'WebGL2',sample===255?'native':'resolve','first frame, six faces, device reuse, disposal');
}

// Exercise the WebGPU face load op and the in-pass depth draw as a single
// unit, including a cold export before the comparison sampler has replied.
for (const sample of [255,42]) {
  const frame=frameFor(true,sample);
  const {renderer:r,scene}=frame;
  const {shadow}=addLamp(new SceneManager(scene));
  const children=[...scene.children], draw=r.render;
  r.backend.isWebGPUBackend=true;
  r.autoClear=false;
  scene.name='Export';
  let protectedFace=true, fail=false;
  r.render=function(object,camera) {
    if(object===scene) {
      assert.equal(this.autoClear,true,'WebGPU must clear in the face pass');
      const q=scene.children.find(o=>o.isQuadMesh);
      assert.equal(Boolean(q),protectedFace,'Missing or unnecessary far-depth draw');
      if(q){
        assert.ok(q.castShadow && !q.frustumCulled && q.layers.mask===-1);
        assert.equal(q.material.colorWrite,false);
        assert.equal(q.material.allowOverride,false);
        assert.ok(q.material.vertexNode);
        assert.equal(q.material.depthNode?.value,1,'Vertex depth alone failed on Intel Metal');
      }
      if(fail && this.face===3)throw Error('Abort face');
    }
    return draw.call(this,object,camera);
  };
  const check=()=>{
    assert.equal(r.autoClear,false);
    assert.deepEqual(scene.children,children);
    assert.equal(scene.name,'Export');
  };
  shadow.renderShadow(frame);
  assert.deepEqual(r.draws,scenePass);
  assert.deepEqual(r.clears,[],'Separate per-face clears');
  check();
  await new Promise(setImmediate);
  assert.equal(r.reads,1);
  protectedFace=sample!==255;
  r.draws.length=0;
  shadow.renderShadow(frame);
  assert.deepEqual(r.draws,scenePass);
  check();
  fail=true;
  assert.throws(()=>shadow.renderShadow(frame),/Abort face/);
  check();
  shadow.dispose();
}
console.log('PASS WebGPU fused shadow passes, first frame, sampler result and abort cleanup');

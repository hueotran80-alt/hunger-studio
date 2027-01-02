import test from 'node:test';
import assert from 'node:assert/strict';
import * as T from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { studioExtrasPlugin } from '../js/core/gltf-extras.js';
import { CameraManager } from '../js/core/camera-manager.js';
import { SceneManager } from '../js/core/scene-manager.js';
import { StudioExporter } from '../js/exporters/export-import.js';
import { Outliner } from '../js/ui/outliner.js';
import { withFileReaderStub } from './track4/test_helpers.mjs';
import { glbImage, projectImageSource, restoreProjectLabels } from '../js/core/gltf-images.js';

function fresh() {
  const scene=new T.Scene(), sm=new SceneManager(scene), camera=new T.PerspectiveCamera(50,1.69,.1,100);
  const cm=new CameraManager({scene,camera,sceneManager:sm});
  const writer=new StudioExporter({scene,sceneManager:sm,camera});
  writer.showToast=()=>{};
  return {scene,sm,cm,writer};
}
function hierarchy(sm) {
  const outliner=Object.create(Outliner.prototype);
  outliner.sceneManager={rootContainer:sm.rootContainer};
  const all=[];
  const collect=node=>{all.push(node);node.children.forEach(collect)};
  outliner.getSceneNodes().forEach(collect);
  return all.filter(n=>n.type==='camera');
}
const doc = {asset:{version:'2.0'},scene:0,scenes:[{nodes:[0]}],nodes:[
  {name:'LensRig',translation:[1,2,3],children:[1,2]},
  {name:'Wide.Camera',camera:0,translation:[.4,.8,2]},
  {name:'Plan',camera:1,translation:[2,1,0]},
],cameras:[
  {name:'Lens.$01',type:'perspective',perspective:{aspectRatio:1.25,yfov:2.27,znear:.005,zfar:105}},
  {name:'Top.Lens',type:'orthographic',orthographic:{xmag:.17,ymag:.21,znear:.01,zfar:18}},
]};
async function input() {
  const loader=new GLTFLoader().register(studioExtrasPlugin);
  return (await loader.parseAsync(JSON.stringify(doc),'')).scene;
}
function events(t) {
  const orig=globalThis.window;
  globalThis.window=new EventTarget();
  t.after(()=>{if(orig)globalThis.window=orig;else delete globalThis.window});
}

test('outliner and camera list track the imported hierarchy and never convert authored meshes into helpers',async t=>{
  events(t);
  const {cm,sm,scene}=fresh(), root=await input();
  const p=root.getObjectByProperty('isPerspectiveCamera',true);
  const ghost=new T.Mesh(new T.BoxGeometry());
  p.add(ghost);
  sm.addObject(root,null,false,false);
  assert.equal(hierarchy(sm).length,2);
  assert.equal(cm.cameras.length,2);
  assert.equal(cm.getCameraEntry(p).camera,p);
  assert.equal(cm.setActiveCamera(p),true);
  assert.equal(cm.getActiveCameraData(),p);
  cm._setCameraPartsVisible(cm.getCameraEntry(p),false);
  assert.ok(ghost.visible && !ghost.userData.isHelper);
  sm.removeObject(ghost,false);
  assert.equal(cm.cameras.length,2);
  sm.removeObject(root);
  assert.equal(cm.cameras.length,0);
  assert.equal(cm.getActiveCameraData(),null);
  assert.ok(!scene.children.some(o=>o.isCameraHelper));
  sm.undo(); assert.equal(cm.cameras.length,2);
  sm.redo(); assert.equal(cm.cameras.length,0);
  const native=new T.Group();native.userData.isCameraObject=true;native.add(new T.PerspectiveCamera());
  sm.addObject(native,null,false,false);
  assert.equal(cm.cameras.length,1);
  assert.equal(hierarchy(sm).length,1);
  assert.equal(cm.getCameraEntry(native.children[0]).group,native);
});

test('viewing both imported camera types cannot rewrite source frustum, camera names or placement through GLB/WBS',async t=>{
  events(t);
  let p=fresh();
  const root=await input();
  p.sm.addObject(root,null,false,false);
  for (let pass=0;pass<2;pass++) {
    const {cm,writer}=p;
    assert.equal(cm.cameras.length,2);
    cm._showOverlay=cm._hideOverlay=()=>{};
    const c=cm.cameras[pass].camera;
    assert.ok(cm.enterCameraView(c));
    if (!pass) c.aspect=3; else {c.left=-12;c.right=12}
    cm.onViewportResize();
    const data=writer.exportProjectData();
    const opts={download:false,quiet:true,binary:true,compression:'none',optimize:false};
    const result=await withFileReaderStub(()=>writer.exportGLTF(null,opts));
    const exported=(await new GLTFLoader().parseAsync(await result.blob.arrayBuffer(),'')).parser.json;
    assert.equal(exported.cameras.length,2);
    for(const [i,src] of doc.cameras.entries()) {
      const node=exported.nodes.find(n=>n.name===doc.nodes[i+1].name);
      const cam=exported.cameras[node.camera];
      assert.equal(src.name,cam.name);
      assert.deepEqual(node.translation ?? node.matrix.slice(12,15),doc.nodes[i+1].translation);
      for (const [k,x] of Object.entries(src[src.type])) assert.ok(Math.abs(cam[src.type][k]-x)<1e-7,k);
    }
    cm.exitCameraView();
    assert.ok(!pass ? c.aspect===1.25 : c.left===-.17 && c.right===.17);
    p=fresh();
    await p.writer.importProjectJSON(JSON.stringify(data));
    assert.equal(p.cm.cameras.length,2);
  }
});

test('WBS preserves an image label on the same decoded source only', t=>{
  const orig=globalThis.HTMLImageElement;
  globalThis.HTMLImageElement=class {};
  t.after(()=>{if(orig)globalThis.HTMLImageElement=orig;else delete globalThis.HTMLImageElement});
  const url='data:image/png;base64,iVBORw0KGgo=';
  const img=Object.assign(new HTMLImageElement(),{src:url,currentSrc:url,width:1,height:1,complete:true});
  const src={uuid:'a',data:img}, def={uuid:'a',url,studioImageName:'Layer.002'};
  restoreProjectLabels([def],{a:src});
  assert.deepEqual(projectImageSource(src).toJSON({images:{}}),def);
  assert.equal(glbImage(img,10).name,def.studioImageName);
  img.currentSrc=img.src='data:image/png;base64,iVBORw0KGgoA';
  assert.equal(glbImage(img,10).name,undefined);
  assert.equal(projectImageSource(src),undefined);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { crc32 } from 'node:zlib';
import { PNG } from 'pngjs';
import * as T from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { EmbedViewer } from '../js/embed/embed-viewer.js';
import { createUvDecalTools } from '../js/agent/agent-uv-decal.js';
import { toErrorObject } from '../js/agent/agent-core.js';
import { glbImage, restoreProjectLabels } from '../js/core/gltf-images.js';
import { shareImageSize } from '../js/ui/share-options.js';
import { prepareShareImages, publicColorPng, publicPixelPng } from '../js/exporters/share-images.js';
import { withGLTFLoader } from '../js/core/gltf-loader-factory.js';
import { refreshUvTangents } from '../js/core/geometry/vertex-data.js';
import { pointSpatialKey, uvPinKey, uvPins, movePins } from '../js/core/geometry/uv-pins.js';
import { packUVIslandsInPlace, projectMeshUVs, unwrapMeshLSCM } from '../js/core/geometry/uv-unwrap.js';
import { requirePacked } from './helpers/uv-triangle-audit.mjs';
import { UVEditorUI } from '../js/ui/uv-editor.js';
import { SceneManager } from '../js/core/scene-manager.js';

test('Embed reset and setCamera stop a running orbit and pan, retaining user settings',()=>{
  const v=Object.create(EmbedViewer.prototype);
  const camera=v.camera=new T.PerspectiveCamera();
  v._homePosition=camera.position.set(2,3,4).clone();
  v._homeTarget=new T.Vector3(0,.25,0);
  const c=v.controls=new OrbitControls(camera);
  c.domElement={clientHeight:500};
  c.enableDamping=true; c.dampingFactor=.075;
  v._emit=()=>{}; v.getState=()=>({});
  const check=(position,target)=>{
    for (let i=0;i<120;i++) {
      assert.ok(camera.position.distanceTo(position)<1e-10,'old rotation changed the requested camera');
      assert.ok(c.target.distanceTo(target)<1e-10,'old pan changed the requested target');
      c.update(1/60);
    }
    assert.equal(c.enableDamping,true);
    assert.equal(c.dampingFactor,.075);
    assert.equal(v._needsFrame,true);
  };
  c.rotateLeft(.8); c.pan(50,55);
  v.resetView();
  check(v._homePosition,v._homeTarget);
  const set=data=>v._handleMessage({data:{type:'studio-embed',action:'setCamera',...data}});
  const goal=new T.Vector3(1,0,0);
  c.rotateUp(.4); c.pan(-12,18); v._needsFrame=false;
  const pos=camera.position.clone();
  set({target:goal.toArray()});
  check(pos,goal);
  c.rotateLeft(.5);
  set({position:[4,1,2]});
  check(new T.Vector3(4,1,2),goal);
});

function tools(g) {
  const mesh=new T.Mesh(g,new T.MeshStandardMaterial());
  const {uv}=createUvDecalTools({mesh:()=>mesh,changed(){}});
  const req={assertActive(){},mutate:(_,fn)=>fn()};
  return {mesh,uv,req};
}
test('a pending UV write owns its original live mesh, not a later edit or scene', async () => {
  for (const change of ['replace','in-place','pin','scene','remove','lease']) {
    const mesh = new T.Mesh(new T.BoxGeometry()), original = mesh.geometry;
    const sceneManager = { _sceneEpoch:3 };
    let live = mesh, writes = 0;
    const { uv } = createUvDecalTools({ mesh:()=>live, sceneManager, changed(){writes++;} });
    const req = {
      assertActive(){},
      mutate:(_,fn) => {
        // A competing editor can finish while the command is acquiring its lease.
        if (change === 'lease') mesh.geometry = new T.BoxGeometry(1,1,1,2,2,2);
        return fn();
      }
    };
    const pending = uv.unwrap(req,'m',{method:'cube'});
    if (change === 'replace') mesh.geometry = new T.BoxGeometry(1,1,1,2,2,2);
    if (change === 'in-place') original.attributes.position.setX(0,0.375);
    if (change === 'pin') original.userData._uvPinned = { '0,0,0':[0,0] };
    if (change === 'scene') sceneManager._sceneEpoch++;
    if (change === 'remove') live = null;
    await assert.rejects(pending, { code:'E_CANCELLED' }, change);
    assert.equal(writes,0);
    if (change === 'replace' || change === 'lease') assert.equal(mesh.geometry.index.count,144);
    else assert.equal(mesh.geometry,original);
  }
});
function projection() {
  const mesh=new T.Mesh(new T.BoxGeometry());
  assert.equal(projectMeshUVs(mesh,'lscm'),true);
  assert.notEqual(mesh.geometry.userData._lscmAccelBackend,'xatlas-wasm');
  return mesh.geometry.attributes.uv.array.slice();
}
test('local xatlas fetch failure is retryable and cannot change LSCM or commit an edit',async t=>{
  const before=projection(), g=new T.BoxGeometry();
  const {mesh,uv,req}=tools(g);
  const real=fs.readFile;
  const mock=t.mock.method(fs,'readFile',async (file,...a)=>{
    if (String(file).endsWith('xatlas.wasm')) throw new TypeError('Failed to fetch');
    return real(file,...a);
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(uv.unwrap(req,'m',{method:'xatlas',forceJs:true}),e=>{
      const err=toErrorObject(e,'uv.unwrap');
      assert.equal(err.code,'E_DEPENDENCY');
      assert.match(err.hint,/retry/i);
      assert.doesNotMatch(err.hint,/allowlist|proxy|https?:/i);
      return true;
    });
    assert.equal(mesh.geometry,g);
    assert.equal(toErrorObject(new TypeError('Failed to fetch'),'assets.importURL').code,'E_CORS');
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
  }
  const out=await uv.unwrap(req,'m',{method:'xatlas',forceJs:true});
  assert.equal(out.accelBackend,'xatlas-wasm');
  assert.notEqual(mesh.geometry,g);
  assert.deepEqual(projection(),before);
});

function tile() {
  const g=new T.BufferGeometry();
  g.setAttribute('position',new T.Float32BufferAttribute(
    [0,0,0, 1,0,0, 1,1,0, 0,1,0, 2,0,0, 3,0,0, 3,1,0, 2,1,0],3));
  g.setIndex([0,1,2,0,2,3,4,5,6,4,6,7]);
  g.computeVertexNormals();
  const uv=new T.Float32BufferAttribute(
    [.125,.125, .375,.125, .375,.375, .125,.375, 0,0, 1,0, 1,1, 0,1],2);
  g.setAttribute('uv',uv);
  g.setAttribute('uv1',uv.clone());
  g.userData._uvPinned={[pointSpatialKey(0,0,0)]:[.125,.125],[pointSpatialKey(1,0,0)]:[.375,.125]};
  return g;
}
function check(g) {
  const {uv,position}=g.attributes;
  requirePacked({uv:Array.from(uv.array),indices:g.index && Array.from(g.index.array)},4);
  const found=new Set(), pins=uvPins(g);
  for (let i=0;i<position.count;i++) {
    const id=pointSpatialKey(position.getX(i),position.getY(i),position.getZ(i));
    if (!pins.has(id)) continue;
    assert.deepEqual([uv.getX(i),uv.getY(i)],pins.get(id));
    found.add(id);
  }
  assert.equal(found.size,pins.size);
}
test('one or two pins anchor a chart while free charts still have to fit and avoid it',async()=>{
  for (const single of [false,true]) {
    const g=tile();
    if (single) delete g.userData._uvPinned[pointSpatialKey(1,0,0)];
    const original=g.attributes.uv.array.slice();
    const unwrapped=unwrapMeshLSCM(g,{solver:'lscm',forceJsSolver:true});
    check(unwrapped);
    assert.ok(packUVIslandsInPlace(unwrapped,{rotate:true}));
    check(unwrapped);
    assert.deepEqual(g.attributes.uv.array,original);
    const {mesh,uv,req}=tools(g);
    await uv.pack(req,'m',{forceJs:true});
    check(mesh.geometry);
    const pinned=mesh.geometry.userData._uvPinned;
    await uv.pack(req,'m',{channel:1,forceJs:true});
    assert.deepEqual(mesh.geometry.userData._uvPinned,pinned);
    check(mesh.geometry);
    await assert.rejects(uv.unwrap(req,'m',{method:'xatlas'}),/Unpin/i);
  }
});
test('out-of-tile, conflicting and stale pins leave topology and coordinates intact',async()=>{
  for (const mode of ['outside','overlap','missing']) {
    const g=tile(),pins=g.userData._uvPinned;
    if (mode==='outside') g.attributes.uv.setY(2,1.01);
    if (mode==='overlap') pins[pointSpatialKey(2,0,0)]=[0,0];
    if (mode==='missing') pins[pointSpatialKey(0,0,0)]=[.78,.82];
    const before=g.clone();
    assert.equal(packUVIslandsInPlace(g),false);
    const {mesh,uv,req}=tools(g);
    await assert.rejects(uv.pack(req,'m',{forceJs:true}),/pinned UV/);
    assert.equal(mesh.geometry,g);
    assert.deepEqual(g.index.array,before.index.array);
    assert.deepEqual(g.attributes.uv.array,before.attributes.uv.array);
    assert.deepEqual(g.userData,before.userData);
  }
});

test('a deliberate edit follows the correct side of a UV seam without leaving a stale pin',async()=>{
  const g=tile(), k=pointSpatialKey(0,0,0);
  g.attributes.position.setXYZ(4,0,0,0);
  g.userData._uvPinned={[uvPinKey(k,.125,.125)]:[.125,.125]};
  const moved=g.clone();
  moved.attributes.uv.setXY(0,.25,.25);
  movePins(g,moved);
  assert.deepEqual(g.userData._uvPinned,{[uvPinKey(k,.125,.125)]:[.125,.125]});
  assert.deepEqual(moved.userData._uvPinned,{[uvPinKey(k,.25,.25)]:[.25,.25]});
  const {mesh,uv,req}=tools(g);
  await uv.transform(req,'m',{offset:[.125,.125],forceJs:true});
  assert.deepEqual(mesh.geometry.userData._uvPinned,moved.userData._uvPinned);
});

test('pin and unpin apply immediately and undo independently even after a geometry replacement',()=>{
  const sm=new SceneManager(new T.Scene()), mesh=new T.Mesh(tile());
  delete mesh.geometry.userData._uvPinned;
  const sibling=mesh.geometry.clone();
  sm.addObject(mesh,null,true,true);
  const ui=Object.assign(Object.create(UVEditorUI.prototype),{
    sceneManager:sm, selectedUVVertices:new Set([0,1]), _getActiveMesh:()=>mesh,
    render(){},
  });
  assert.ok(ui.pinSelected());
  assert.equal(uvPins(mesh.geometry).size,2);
  assert.equal(uvPins(sibling).size,0);
  const h=sm.undoStack.length;
  assert.equal(ui.pinSelected(),false);
  assert.equal(sm.undoStack.length,h);
  mesh.geometry=mesh.geometry.clone();
  sm.undo(); assert.equal(uvPins(mesh.geometry).size,0);
  sm.redo(); assert.equal(uvPins(mesh.geometry).size,2);
  ui.pinSelected(true); assert.equal(uvPins(mesh.geometry).size,0);
  sm.undo(); assert.equal(uvPins(mesh.geometry).size,2);
  sm.redo(); assert.equal(uvPins(mesh.geometry).size,0);
});

test('distinct seam corners closer than the old rounding interval can be pinned, packed and reopened',()=>{
  for (const offset of [.0004,.00003]) for (const legacy of ['fresh','plain','rounded']) {
    const g=tile(), {position:p,uv}=g.attributes;
    delete g.userData._uvPinned;
    p.setXYZ(4,0,0,0); uv.setXY(4,.125+offset,.125);
    const sm=new SceneManager(new T.Scene()), mesh=new T.Mesh(g);
    sm.addObject(mesh,null,true,true);
    const ui=Object.assign(Object.create(UVEditorUI.prototype),{
      sceneManager:sm,selectedUVVertices:new Set([0]),_getActiveMesh:()=>mesh,render(){},
    });
    assert.deepEqual([...ui._expandVertexSetByClusters(g,ui.selectedUVVertices)],[0]);
    if (legacy==='fresh') assert.ok(ui.pinSelected());
    else g.userData._uvPinned={[legacy==='plain'?'0,0,0':'0,0,0@125_125']:[.125,.125]};
    const original=JSON.stringify(g.userData._uvPinned);
    assert.ok(packUVIslandsInPlace(g,{margin:.02,rotate:true}));
    assert.equal(JSON.stringify(g.userData._uvPinned),original);
    assert.equal(g.attributes.uv.getX(0),.125);
    assert.ok(Math.abs(g.attributes.uv.getX(4)-.125)>offset);
    assert.ok(ui.pinSelected(true));
    assert.equal(uvPins(g).size,0);
    sm.undo();
    assert.equal(uvPins(g).size,1);
  }
});

test('authored tangent sign survives pack and positive rotation, flips only on reflection',async()=>{
  const plane=()=>{
    const g=new T.PlaneGeometry(1,1);
    const u=g.attributes.uv;
    for (let i=0;i<u.count;i++) u.setX(i,u.getX(i)*.25);
    g.setAttribute('tangent',new T.Float32BufferAttribute(Array(4).fill([1,0,0,-1]).flat(),4));
    return g;
  };
  const g=plane(), start=g.attributes.tangent.array.slice();
  assert.ok(packUVIslandsInPlace(g,{rotate:false}));
  assert.deepEqual(g.attributes.tangent.array,start);
  assert.ok(packUVIslandsInPlace(g,{rotate:true}));
  const rotated=g.attributes.tangent;
  for (let i=0;i<rotated.count;i++) {
    assert.ok(Math.abs(rotated.getY(i))>.999);
    assert.equal(rotated.getW(i),-1);
  }
  const prior=plane(), flipped=prior.clone(), uv=flipped.attributes.uv;
  for (let i=0;i<uv.count;i++) uv.setX(i,1-uv.getX(i));
  refreshUvTangents(flipped,'uv',null,prior);
  const t=flipped.attributes.tangent;
  for (let i=0;i<t.count;i++) { assert.equal(t.getX(i),-1); assert.equal(t.getW(i),1); }
  for (const forceJs of [false,true]) {
    const {mesh,uv,req}=tools(plane());
    await uv.pack(req,'m',{forceJs,rotate:false});
    const attr=mesh.geometry.attributes.tangent;
    for (let i=0;i<attr.count;i++) { assert.equal(attr.getX(i),1); assert.equal(attr.getW(i),-1); }
  }
});

function png(filterType,secret,alpha=[0,0,0,1,255,0,0,128,0,0,0,0]) {
  const data=Buffer.from(alpha.flatMap((a,i)=>a?[i*7,155,231,a]:[secret,65,23,0]));
  const raw=PNG.sync.write({width:4,height:3,data},{filterType});
  const text=Buffer.from('Meta\0hidden text '+secret);
  const chunk=Buffer.alloc(12+text.length);
  chunk.writeUInt32BE(text.length); chunk.write('tEXt',4); text.copy(chunk,8);
  chunk.writeUInt32BE(crc32(chunk.subarray(4,-4)),chunk.length-4);
  return Buffer.concat([raw.subarray(0,33),chunk,raw.subarray(33)]);
}

test('the same glTF sampler supports both color and data without mutating another slot or its UVs',async()=>{
  for (const reverse of [false,true]) {
    const base=new T.Texture({width:4,height:3});
    const root=await withGLTFLoader(loader=>loader.parseAsync({
      asset:{version:'2.0'},scenes:[{}],extensionsUsed:['KHR_texture_transform'],
    },''),{draco:false,vrm:false});
    const p=root.parser, params={};
    p.associations.set(base,{textures:0});
    // Use the real parser's assignment and transform paths, without a DOM decoder.
    p.getDependency=async (type,index)=>{assert.equal(type,'texture');assert.equal(index,0);return base;};
    const inputs=[['map',T.SRGBColorSpace],['normalMap'],['roughnessMap'],['emissiveMap',T.SRGBColorSpace]];
    for (const [name,space] of reverse?inputs.reverse():inputs) await p.assignTexture(params,name,{index:0},space);
    await p.assignTexture(params,'aoMap',{index:0,texCoord:1,extensions:{KHR_texture_transform:{offset:[.125,.25]}}});
    assert.notEqual(params.map,params.normalMap);
    assert.equal(params.map.source,params.normalMap.source);
    assert.equal(params.map,params.emissiveMap);
    assert.equal(params.normalMap,params.roughnessMap);
    assert.equal(params.map.colorSpace,T.SRGBColorSpace);
    assert.equal(params.normalMap.colorSpace,T.NoColorSpace);
    assert.equal(params.aoMap.colorSpace,T.NoColorSpace);
    assert.deepEqual(params.aoMap.offset.toArray(),[.125,.25]);
    assert.equal(params.aoMap.channel,1);
    assert.equal(params.normalMap.channel,0);
    assert.deepEqual(params.map.offset.toArray(),[0,0]);
    for (const tex of Object.values(params)) assert.deepEqual(p.associations.get(tex),{textures:0});
  }
});
test('one source can carry independent colour, opaque data and alpha-only roles without leaking unused channels', async()=>{
  const a=Uint8Array.from([104,118,255,0, 49,52,198,1, 87,67,124,173, 11,41,83,255]);
  for(const role of ['data','color','alpha','rgba']){
    const out=await publicPixelPng(a,2,2,role);
    const b=PNG.sync.read(Buffer.from(out)).data;
    for(let i=0;i<16;i+=4){
      if(role==='alpha')assert.deepEqual([...b.subarray(i,i+3)],[0,0,0]);
      else if(role==='rgba'&&!a[i+3])assert.notDeepEqual([...b.subarray(i,i+3)],[...a.subarray(i,i+3)]);
      else assert.deepEqual([...b.subarray(i,i+3)],[...a.subarray(i,i+3)]);
      assert.equal(b[i+3],role==='alpha'||role==='rgba'?a[i+3]:255);
    }
  }
});

test('Share keeps straight alpha edges exactly, independent of PNG filters, text and invisible RGB',async()=>{
  const control=await publicColorPng(png(0,3),4,3);
  assert.ok(control);
  for (const f of [0,1,2,3,4]) {
    const input=png(f,100+f), output=await publicColorPng(input,4,3);
    assert.deepEqual(output,control);
    assert.equal(Buffer.from(output).includes('tEXt'),false);
    const a=PNG.sync.read(input).data,b=PNG.sync.read(Buffer.from(output)).data;
    for (let i=0;i<a.length;i+=4) {
      assert.equal(b[i+3],a[i+3]);
      if (a[i+3]) assert.deepEqual(b.subarray(i,i+4),a.subarray(i,i+4));
      else assert.deepEqual([b[i+1],b[i+2]],[155,231]);
    }
  }
  // A transparent pixel between two coloured edges must not pick the first
  // scan direction, or retain any of the source RGB at zero alpha.
  for (const [width,height] of [[3,1],[1,3]]) {
    const pair=Buffer.from([200,10,0,153, 37,27,62,0, 10,20,194,255]);
    const encoded=PNG.sync.write({width,height,data:pair});
    const clean=await publicColorPng(encoded,width,height);
    const pixels=PNG.sync.read(Buffer.from(clean)).data;
    assert.deepEqual([...pixels.subarray(4,8)],[105,15,97,0]);
  }
  const all=await publicColorPng(png(4,80,new Array(12).fill(0)),4,3);
  assert.deepEqual(PNG.sync.read(Buffer.from(all)).data,Buffer.alloc(48));
  const bad=png(0,3);
  assert.ok(!await publicColorPng(bad,3,4));
  assert.ok(!await publicColorPng(Buffer.concat([bad,Buffer.from('x')]),4,3));
  bad[bad.length-14]^=1;
  assert.ok(!await publicColorPng(bad,4,3));
});

test('WBS labels follow the original bytes and Share accounts for emitted images once',async t=>{
  const prev=globalThis.HTMLImageElement;
  t.after(()=>{if(prev)globalThis.HTMLImageElement=prev;else delete globalThis.HTMLImageElement;});
  globalThis.HTMLImageElement=class {};
  const bytes=png(1,39);
  const url='data:image/png;base64,'+bytes.toString('base64');
  const img=Object.assign(new HTMLImageElement(),{complete:true,width:4,height:3,src:url,currentSrc:url});
  restoreProjectLabels([{uuid:'one',url,studioImageName:'Paper'}],{one:{data:img}});
  assert.equal(glbImage(img,4).name,'Paper');
  const map=new T.Texture(img);
  map.flipY=false;
  const m=new T.MeshBasicMaterial({map,transparent:true});
  const totals={sourceBytes:0,publicBytes:0,webpToPng:0};
  const get=await prepareShareImages(new T.Mesh(new T.PlaneGeometry(),m),{},totals);
  assert.equal(totals.sourceBytes,0);
  const first=get(img,4,map);
  assert.equal(first.role,'rgba');
  assert.equal(first,get(img,4,map));
  assert.deepEqual(totals,{sourceBytes:bytes.length,publicBytes:first.bytes.length,webpToPng:0});
  assert.equal(shareImageSize(totals,false),'');
  assert.match(shareImageSize({sourceBytes:100,publicBytes:300,webpToPng:2},true),/2 WebP → PNG.*100 B → 300 B/);
  img.src=img.currentSrc='data:image/png;base64,'+png(1,12).toString('base64');
  assert.equal(glbImage(img,4).name,undefined);
  assert.equal(get(img,4,map),undefined);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import {syncBuiltinESMExports} from 'node:module';
import * as THREE from 'three';
import {smartUVProjectGeometry,unwrapMeshLSCM,packUVIslandsInPlace,averageIslandsScaleInPlace,
  extractUVIslandsFromGeometry,edgeSpatialKey,initXatlas,cubeProjectGeometry,buildSplitUVGeometry,pointSpatialKey} from '../js/core/geometry/uv-unwrap.js';
import {auditUV,requirePacked} from './helpers/uv-triangle-audit.mjs';
import {uvAtlas,uvPaintSlot} from '../js/core/geometry/uv-atlas.js';
import {countFlippedUVTriangles,projectMeshUVs} from '../js/core/geometry/uv-unwrap.js';
import {initMeshKernel} from '../js/core/mesh-kernel-bridge.js';
import {PaintModeManager} from '../js/core/paint-mode.js';
import {SceneManager} from '../js/core/scene-manager.js';
import {createUvDecalTools} from '../js/agent/agent-uv-decal.js';
import {setVariantBinding} from '../js/core/material-variants.js';

function mappedQuad(sign) {
  const g = new THREE.PlaneGeometry(1, 1);
  const uv = g.attributes.uv;
  if (sign < 0) for (let i = 0; i < uv.count; i++) uv.setY(i, 1 - uv.getY(i));
  g.setAttribute('uv1', uv.clone());
  // Intentionally stale. Keeping this attribute without regenerating it must fail.
  g.setAttribute('tangent', new THREE.Float32BufferAttribute(Array(4).fill([0,1,0,-sign]).flat(), 4));
  return g;
}

function packQuad(sign) {
  const g = mappedQuad(sign), uv1 = g.attributes.uv1.array.slice();
  assert.ok(packUVIslandsInPlace(g, {rotate:false}));
  assert.deepEqual(g.attributes.uv1.array, uv1);
  assert.ok(g.attributes.tangent, 'Pack discarded the normal map basis');
  const t = g.attributes.tangent;
  for (let i=0; i<t.count; ++i) {
    assert.ok(t.getX(i)>.99999 && Math.abs(t.getY(i))<1e-6 && Math.abs(t.getZ(i))<1e-6);
    assert.equal(t.getW(i),sign);
  }
  return [g.attributes.uv.array,t.array,g.index.array];
}

test('Pack UV0 preserves a normal map using another UV set', () => {
  const g = mappedQuad(-1), original = g.attributes.tangent.array.slice();
  assert.ok(packUVIslandsInPlace(g, {material:{normalMap:{channel:1}}}));
  assert.deepEqual(g.attributes.tangent.array, original);
});

test('Pack never commits a partial edit if tangent generation fails', t => {
  t.mock.method(console,'warn',()=>{});
  const g = mappedQuad(-1), before = g.clone();
  g.deleteAttribute('normal');
  assert.equal(packUVIslandsInPlace(g),false);
  for (const attr of ['uv','uv1','position','tangent']) {
    assert.deepEqual(g.attributes[attr].array,before.attributes[attr].array);
  }
  assert.deepEqual(g.index.array,before.index.array);
});

test('agent measures real non-square texels and rotates charts without stretching or changing UV1', async () => {
  for (const forceJs of [true,false]) for (const [width,height] of [[1536,1024],[512,1024]]) {
    const map=new THREE.Texture({width,height});
    map.flipY=false;
    const g=new THREE.PlaneGeometry(.4,.1);
    const mesh=new THREE.Mesh(g,new THREE.MeshStandardMaterial({map}));
    const a=g.attributes.uv;
    g.setAttribute('uv1',a.clone());
    for (let i=0;i<a.count;i++) a.setXY(i,a.getX(i)*400/width,(1-a.getY(i))*100/height);
    const {uv}=createUvDecalTools({ mesh:()=>mesh,changed(){} });
    const ctx={assertActive(){},mutate:(_,f)=>f()};
    const before=await uv.diagnose(ctx,'a',{forceJs});
    assert.equal(before.flippedTriangles,0);
    assert.ok(Math.abs(before.texelDensity.meanPxPerUnit-1000)<.01);
    assert.deepEqual(before.atlas,{width,height,origin:'top-left'});
    const {quality}=await uv.pack(ctx,'a',{forceJs,rotate:true});
    assert.equal(quality.flippedTriangles,0);
    assert.equal(quality.outOfBoundsCount,0);
    assert.ok(quality.angleStretch.max<1e-5);
    requirePacked(read(mesh.geometry),2);
    const old=g.toNonIndexed().attributes.uv1;
    assert.deepEqual(mesh.geometry.attributes.uv1.array,old.array);
  }
});

test('An off-center brush hits the row shown in the image. Undo stays on the selected map.', () => {
  const sm = new SceneManager(new THREE.Scene());
  for (const flipY of [true, false]) {
    const mesh = new THREE.Mesh(new THREE.PlaneGeometry(),new THREE.MeshStandardMaterial());
    sm.addObject(mesh);
    const pm = new PaintModeManager(null, { sceneManager:sm });
    const {slot} = pm.ensureMaterialAndSlot(mesh,'normal',96,64);
    slot.texture.flipY = flipY;
    const rgba = (x,y) => Array.from(slot.composite.data.slice(4*(y*96+x),4*(y*96+x)+4));
    const before=rgba(32,48), other=rgba(32,16);
    pm.paint2DAtUV(1/3,flipY ? .25 : .75, {
      mesh,slot:'normal',radiusPx:4,colorHex:'#ef3731',strength:1,hardness:1,beginStroke:true,commitStroke:true,
    });
    assert.deepEqual(rgba(32,48),[239,55,49,255]);
    assert.deepEqual(rgba(32,16),other);
    assert.equal(mesh.material.map,null,'normal brush must not create or paint base color');
    sm.undo();
    assert.deepEqual(rgba(32,48),before);
    assert.equal(uvPaintSlot(mesh,'normal'),'normal');
    slot.texture.channel=1;
    assert.equal(uvPaintSlot(mesh,'normal'),null);
    assert.equal(uvPaintSlot(mesh,'uv_grid'),null);
  }
});

test('winding in the editor is relative to the image origin and still flags an actual reversed face', () => {
  const g = new THREE.PlaneGeometry();
  assert.equal(countFlippedUVTriangles(g),0);
  assert.equal(countFlippedUVTriangles(g,true),2);
  const uv = g.attributes.uv;
  for (let i=0;i<uv.count;i++) uv.setY(i,1-uv.getY(i));
  assert.equal(countFlippedUVTriangles(g,true),0);
  const idx=g.index.array;
  [idx[0],idx[1]]=[idx[1],idx[0]];
  assert.equal(countFlippedUVTriangles(g,true),1);
});

// Compare all three edges per triangle. Axis-aligned UV bounds alone pass
// for a stretched square turned through 45 degrees.
function assertConformal(g,aspect,limit=1.00002) {
  const {position:p,uv} = g.attributes;
  for (let i=0;i<(g.index?.count??p.count);i+=3) {
    const ids=[i,i+1,i+2].map(k=>g.index?.getX(k)??k);
    const scales=ids.map((a,j)=>{
      const b=ids[(j+1)%3];
      const pixel=Math.hypot(aspect*(uv.getX(a)-uv.getX(b)),uv.getY(a)-uv.getY(b));
      return pixel/Math.hypot(p.getX(a)-p.getX(b),p.getY(a)-p.getY(b),p.getZ(a)-p.getZ(b));
    });
    const ratio=Math.max(...scales)/Math.min(...scales);
    assert.ok(ratio<=limit, 'density ratio '+ratio+' on aspect '+aspect);
  }
}

test('LSCM solves and packs in image pixels, retaining UV1 on rectangular atlases', async()=>{
  assert.ok(await initMeshKernel());
  for (const aspect of [2,.5,1.5,1]) for (const forceJsSolver of [true,false]) {
    const src = new THREE.PlaneGeometry(2,1);
    src.setAttribute('uv1',src.attributes.uv.clone());
    const output = unwrapMeshLSCM(src,{aspect,solver:'lscm',forceJsSolver});
    assert.equal(output.userData._lscmAccelBackend,forceJsSolver?'js':'rust-wasm');
    assertConformal(output,aspect);
    assert.ok(packUVIslandsInPlace(output,{aspect,rotate:false}));
    assertConformal(output,aspect);
    assert.deepEqual(output.toNonIndexed().attributes.uv1.array,src.toNonIndexed().attributes.uv1.array);
    const map=new THREE.Texture({width:aspect*512,height:512});
    const mesh=new THREE.Mesh(src,new THREE.MeshStandardMaterial({map}));
    const {uv}=createUvDecalTools({mesh:()=>mesh,changed(){}});
    await uv.unwrap({assertActive(){},mutate:(_,f)=>f()},'x',{method:'lscm',forceJs:forceJsSolver});
    assertConformal(mesh.geometry,aspect);
  }
});

function assertPins(g,pinnedMap){
  const {position:p,uv}=g.attributes;
  const checked=new Set();
  for(let i=0;i<p.count;i++){
    const key=pointSpatialKey(p.getX(i),p.getY(i),p.getZ(i));
    const pin=pinnedMap.get(key);
    if(!pin)continue;
    assert.ok(Math.hypot(pin[0]-uv.getX(i),pin[1]-uv.getY(i))<1e-6);
    checked.add(key);
  }
  assert.equal(checked.size,pinnedMap.size);
}

test('rectangular LSCM respects non-horizontal pins even for a single triangle',async()=>{
  assert.ok(await initMeshKernel());
  for(const aspect of [.5,2]) for(const triangles of [1,2]) for(const forceJsSolver of [true,false]) for(const vDown of [true,false]){
    const src=new THREE.PlaneGeometry(1,1);
    if(triangles===1) src.setIndex([0,2,1]);
    const pinnedMap=new Map([[pointSpatialKey(-.5,.5,0),[.25,.5]], [pointSpatialKey(.5,.5,0),[.38,.65]]]);
    const opts={aspect,pinnedMap,forceJsSolver,vDown};
    const out=unwrapMeshLSCM(src,{...opts,pack:false});
    if (aspect===.5 && vDown) {
      // The third vertex is at U=-.05. A free solve is valid, but this
      // pinned chart cannot fit a single tile without moving its pins.
      assert.ok(out.attributes.uv.array.some(c=>c<0));
      assert.throws(()=>unwrapMeshLSCM(src,opts),/pinned UV layout/);
    } else assertPins(unwrapMeshLSCM(src,opts),pinnedMap);
    assert.equal(countFlippedUVTriangles(out,vDown),0);
    assertPins(out,pinnedMap);
    assertConformal(out,aspect);
  }
});

test('an unrepresentable tangent update leaves the original UVs and geometry untouched',()=>{
  const g=mappedQuad(1);
  const mesh=new THREE.Mesh(g,[0,1].map(channel=>({normalMap:{channel}})));
  const original=g.clone();
  for (const method of ['lscm','reset','smart']) {
    assert.throws(()=>projectMeshUVs(mesh,method,{aspect:2}),/multiple tangent frames/);
    assert.equal(mesh.geometry,g);
    for (const k of Object.keys(original.attributes)) {
      assert.deepEqual(g.attributes[k].array,original.attributes[k].array);
    }
  }
});

test('inactive variants and clearcoat normals keep the frame of the UV channel they sample',()=>{
  for (const slot of ['normalMap','clearcoatNormalMap']) {
    const mesh=new THREE.Mesh(mappedQuad(-1),new THREE.MeshPhysicalMaterial());
    const original=mesh.geometry.attributes.tangent.array.slice();
    const alt=new THREE.MeshPhysicalMaterial();
    alt[slot]=new THREE.Texture();
    alt[slot].channel=1;
    setVariantBinding(mesh,{variants:[{name:'Coat'}]},[{variants:[0],material:alt}]);
    assert.ok(projectMeshUVs(mesh,'lscm',{aspect:2}));
    assert.deepEqual(mesh.geometry.attributes.tangent.array,original);
    mesh.material.normalMap=new THREE.Texture();
    assert.throws(()=>projectMeshUVs(mesh,'lscm',{aspect:2}),/multiple tangent frames/);
  }
});

test('Packing tilted UVs preserves every edge ratio in pixel space on wide, tall and square images', () => {
  for (const aspect of [1, 1.5, 2, 0.5]) for (const rotate of [true, false]) {
    const g = new THREE.BoxGeometry(3, 4, 5);
    const uv = g.attributes.uv;
    for (let i = 0; i < uv.count; ++i) {
      const angle = (i >> 2) * 0.29, c = Math.cos(angle), s = Math.sin(angle);
      const u = uv.getX(i) * 0.22, v = uv.getY(i) * 0.45;
      uv.setXY(i, (u*c - v*s)/aspect + 0.5, u*s + v*c);
    }
    const lengths = a => {
      const d = (i,j) => Math.hypot((a.getX(i)-a.getX(j))*aspect, a.getY(i)-a.getY(j));
      return Array.from({length:g.index.count/3}, (_,t) => {
        const [i,j,k] = g.index.array.slice(3*t,3*t+3);
        return [d(i,j), d(j,k), d(i,k)];
      });
    };
    const before = lengths(uv);
    assert.ok(packUVIslandsInPlace(g, {aspect, rotate}));
    requirePacked(read(g));
    lengths(g.attributes.uv).forEach((edges,t) => {
      const scales = edges.map((d,i)=>d/before[t][i]);
      assert.ok(Math.max(...scales)/Math.min(...scales) < 1.00001, 'anisotropic triangle '+t);
    });
  }
});

test('UV0 uses actual active image dimensions through checker preview and rejects invalid ratios atomically', () => {
  const img = (width,height,channel=0) => ({image:{width,height}, channel});
  const g = new THREE.BoxGeometry();
  const mesh = {material:{map:img(512,512), normalMap:img(300,900), aoMap:img(3,5,1)},
    userData:{_savedPreCheckerMaps:[img(1536,1024)]}};
  assert.equal(uvAtlas(mesh).aspect, 1.5);
  assert.equal(uvAtlas(mesh,'normal').aspect, 1/3);
  assert.equal(uvAtlas(mesh,'ao').aspect, 1.5);
  assert.equal(uvAtlas(mesh,'ao').show, false);
  const before = read(g);
  for (const aspect of [0, Infinity, -1, NaN]) {
    assert.equal(packUVIslandsInPlace(g,{aspect}),false);
    assert.deepEqual(read(g),before);
  }
});

function read(g) {
  const uv=g.getAttribute('uv');
  const points=Array.from({length:uv.count},(_,i)=>[uv.getX(i),uv.getY(i)]);
  return {uv:points.flat(),indices:g.index && Array.from(g.index.array)};
}
function boxCheck(g) {
  const report=requirePacked(read(g));
  assert.ok(report.area>.24,'packing collapsed to a corner');
  const charts=extractUVIslandsFromGeometry(g);
  assert.equal(charts.length,6);
  assert.ok(charts.every(c=>c.tris.length===2));
}
test('triangle oracle rejects internal overlaps and empty geometry, accepts an edge or a point',()=>{
  const tri=[0,0,1,0,0,1];
  for(const other of [[1,0,0,1,1,1],[-1,0,0,0,0,-1]])assert.equal(auditUV({uv:tri.concat(other)}).pairs.length,0);
  for(const other of [tri,[0,1,1,0,0,0],[.1,.1,.3,.2,.1,.3],[.4,-.1,.8,0,.3,.4]])
    assert.equal(auditUV({uv:tri.concat(other)}).pairs.length,1);
  assert.throws(()=>requirePacked({uv:[]}));
  assert.throws(()=>requirePacked({uv:[0,0,.5,.5,1,1]},1),/collapsed/);
});

test('Smart, closed fallback, cube projection and repack on equal + near-equal faces, cold',()=>{
  for(const dims of [[2,2,2],[1,1,1],[2,2,1.99999],[2,2,1.999],[2,1.5,1]]){
    for(const fn of [smartUVProjectGeometry,unwrapMeshLSCM,g=>cubeProjectGeometry(g,{pack:true})]){
      const source=new THREE.BoxGeometry(...dims);
      const g=fn(source);
      boxCheck(g);
      averageIslandsScaleInPlace(g);
      for(let i=0;i<2;i++){
        assert.ok(packUVIslandsInPlace(g));boxCheck(g);
      }
      assert.equal(source.getAttribute('uv').getX(0),0);
    }
  }
});

test('identical projections with shared source indices split before packing, including margin zero',()=>{
  const cube=new THREE.BoxGeometry(2,2,2);
  const weld=new Map(),p=[],indices=[];
  for(const vi of cube.index.array){
    const v=new THREE.Vector3().fromBufferAttribute(cube.attributes.position,vi).toArray();
    const key=v.join(',');
    if(!weld.has(key)){weld.set(key,p.length/3);p.push(...v);}
    indices.push(weld.get(key));
  }
  const g=new THREE.BufferGeometry().setIndex(indices);
  g.setAttribute('position',new THREE.Float32BufferAttribute(p,3));
  assert.equal(g.attributes.position.count,8);
  for(const fn of [smartUVProjectGeometry,unwrapMeshLSCM]){
    const next=fn(g,{margin:0});
    requirePacked(read(next));
    assert.equal(next.attributes.position.count,24,'distinct chart corners welded');
    packUVIslandsInPlace(next);boxCheck(next);
  }
});

test('pack on an existing overlapped cube separates touching islands, preserving every vertex attribute',()=>{
  const g=new THREE.BoxGeometry(2,2,2);
  const old=read(g);
  assert.ok(auditUV(old).pairs.length>0);
  const attrs=g.attributes;
  const stored={...attrs};
  assert.ok(packUVIslandsInPlace(g));
  boxCheck(g);
  assert.equal(g.attributes.position,stored.position);
  assert.equal(g.groups.length,6);
});

test('two triangles sharing one index, or a marked edge, get independent writable UVs and remapped channels',()=>{
  for(const seam of [false,true]){
    const g=new THREE.BufferGeometry().setIndex([0,1,2,0,seam?2:3,4]);
    g.setAttribute('position',new THREE.Float32BufferAttribute([0,0,0,1,0,0,0,1,0,0,-1,0,-1,0,0],3));
    g.setAttribute('uv',new THREE.Float32BufferAttribute([0,0,1,0,0,1,1,0,0,1],2));
    if(seam){
      g.attributes.uv.setXY(4,-1,0);
      g.userData._uvSeams=new Set([edgeSpatialKey(0,0,0,0,1,0)]);
    }
    g.setAttribute('uv1',new THREE.Float32BufferAttribute([0,1,2,3,4,5,6,7,8,9],2));
    g.setAttribute('color',new THREE.Uint8BufferAttribute(new Uint8Array(15).fill(127),3,true));
    g.morphAttributes.position=[g.attributes.position.clone()];
    const before=Array.from(g.index.array);
    assert.equal(extractUVIslandsFromGeometry(g).length,2);
    assert.ok(packUVIslandsInPlace(g));
    requirePacked(read(g),2);
    assert.notEqual(g.index.getX(0),g.index.getX(3));
    assert.equal(g.attributes.color.count,g.attributes.position.count);
    assert.equal(g.morphAttributes.position[0].count,g.attributes.position.count);
    assert.equal(g.attributes.color.normalized,true);
    before.forEach((v,i)=>assert.equal(g.attributes.uv1.getX(g.index.getX(i)),2*v));
  }
});

test('nearly coincident UV seams are not rounded away during split or rediscovery',()=>{
  const plane=new THREE.PlaneGeometry();
  const uvs=[0,1,0,0,1,1, 0.00001,0,1,0,1,1];
  const g=buildSplitUVGeometry(plane,[[0,2,1],[2,3,1]],new Float32Array(uvs));
  assert.notEqual(g.index.getX(1),g.index.getX(3));
  assert.equal(extractUVIslandsFromGeometry(g).length,2);
  packUVIslandsInPlace(g);requirePacked(read(g),2);
});

test('failed xatlas load still yields usable UVs, then initialization can retry',async t=>{
  const coldPack = [-1,1].map(packQuad);
  const readFile=fs.readFile;
  const failed=t.mock.method(fs,'readFile',async (file,...args)=>{
    if(String(file).endsWith('xatlas.wasm'))throw Error('xatlas unavailable');
    return readFile(file,...args);
  });
  syncBuiltinESMExports();
  try{
    await assert.rejects(initXatlas(),/xatlas unavailable/);
    const g=unwrapMeshLSCM(new THREE.BoxGeometry(2,2,2));
    assert.equal(g.userData._lscmAccelBackend,'js');
    boxCheck(g);
  }finally{
    failed.mock.restore();
    syncBuiltinESMExports();
  }
  await initXatlas();
  assert.deepEqual([-1,1].map(packQuad),coldPack);
  assert.equal(unwrapMeshLSCM(new THREE.BoxGeometry()).userData._lscmAccelBackend,'xatlas-wasm');
});

test('warmed xatlas, forced JS and seams retain distinct paths and no overlap',async()=>{
  await initXatlas();
  const g=new THREE.BoxGeometry(2,2,2);
  const warm=unwrapMeshLSCM(g);
  assert.equal(warm.userData._lscmAccelBackend,'xatlas-wasm');boxCheck(warm);
  // Exercise the editor's shared entry point, not just the low-level solver.
  const box=new THREE.Mesh(g.clone());
  assert.ok(projectMeshUVs(box,'lscm',{}));
  assert.equal(box.geometry.userData._lscmAccelBackend,'js');boxCheck(box.geometry);
  assert.deepEqual(box.geometry.attributes.uv.array,unwrapMeshLSCM(g,{forceJsSolver:true}).attributes.uv.array);
  for(const aspect of [2,.5]){
    const mesh=new THREE.Mesh(mappedQuad(-1));
    const uv1=mesh.geometry.toNonIndexed().attributes.uv1.array;
    assert.ok(projectMeshUVs(mesh,'lscm',{aspect,vDown:true}));
    const result=mesh.geometry;
    assert.equal(result.userData._lscmAccelBackend,'rust-wasm');
    assertConformal(result,aspect,1.003);
    assert.equal(countFlippedUVTriangles(result,true),0);
    assert.deepEqual(result.toNonIndexed().attributes.uv1.array,uv1);
    const t=result.attributes.tangent;
    for(let i=0;i<t.count;i++)assert.equal(t.getW(i),-1);
  }
  const forced=unwrapMeshLSCM(g,{forceJsSolver:true});
  assert.equal(forced.userData._lscmAccelBackend,'js');boxCheck(forced);
  boxCheck(smartUVProjectGeometry(g));
  const plane=new THREE.PlaneGeometry();
  plane.userData._uvSeams=new Set([edgeSpatialKey(-.5,-.5,0,.5,.5,0)]);
  const cut=unwrapMeshLSCM(plane);
  assert.notEqual(cut.userData._lscmAccelBackend,'xatlas-wasm');
  assert.equal(cut.attributes.position.count,6);
  requirePacked(read(cut),2);
  const seamed=new THREE.Mesh(plane);
  assert.ok(projectMeshUVs(seamed,'lscm',{}));
  assert.notEqual(seamed.geometry.userData._lscmAccelBackend,'xatlas-wasm');
  assert.equal(seamed.geometry.attributes.position.count,6);
  requirePacked(read(seamed.geometry),2);
  const pinned=new THREE.Mesh(new THREE.PlaneGeometry());
  const pinnedMap=new Map([[pointSpatialKey(-.5,.5,0),[.25,.5]],[pointSpatialKey(.5,.5,0),[.38,.65]]]);
  assert.ok(projectMeshUVs(pinned,'lscm',{pinnedMap,aspect:2}));
  assert.notEqual(pinned.geometry.userData._lscmAccelBackend,'xatlas-wasm');
  assertPins(pinned.geometry,pinnedMap);
  assertConformal(pinned.geometry,2);
});

test('agent projections preserve real pixel density and orientation on top-left rectangular images',async()=>{
  await initXatlas();
  for (const method of ['lscm','smart','cube','xatlas']) for (const aspect of [2,.5]) {
    const map=new THREE.Texture({width:aspect*512,height:512});
    map.flipY=false;
    const mesh=new THREE.Mesh(mappedQuad(-1),new THREE.MeshStandardMaterial({map}));
    const {uv}=createUvDecalTools({mesh:()=>mesh,changed(){}});
    await uv.unwrap({assertActive(){},mutate:(_,fn)=>fn()},'quad',{method});
    assert.equal(countFlippedUVTriangles(mesh.geometry,true),0,method);
    assertConformal(mesh.geometry,aspect,method==='xatlas'?1.003:1.0001);
    const t=mesh.geometry.attributes.tangent;
    for(let i=0;i<t.count;i++) assert.equal(t.getW(i),-1,method);
  }
});

test('rotations, mirrors, zero gaps, real cut edges and duplicated triangle corners',()=>{
  for(const g of [
    new THREE.BoxGeometry(2,2,2).rotateY(Math.PI/4).rotateZ(.2),
    new THREE.BoxGeometry(2,2,2).scale(-1,1,.999995),
    new THREE.BoxGeometry(2,2,2).toNonIndexed(),
  ]){
    boxCheck(smartUVProjectGeometry(g));
    boxCheck(unwrapMeshLSCM(g,{solver:'lscm',forceJsSolver:true}));
  }
  const cube=new THREE.BoxGeometry(2,2,2);
  cube.userData._uvSeams=[edgeSpatialKey(1,-1,1,1,1,-1)];
  const cut=smartUVProjectGeometry(cube);
  const original=Array.from(cube.userData._uvSeams);
  assert.equal(extractUVIslandsFromGeometry(cut).length,7,'explicit diagonal got welded');
  assert.deepEqual(Array.from(cut.userData._uvSeams),original);
  requirePacked(read(cut));
  assert.ok(packUVIslandsInPlace(cut));
  requirePacked(read(cut));
});

test('quantized texture coordinates do not wrap during rotate/average/pack',()=>{
  const g=new THREE.BoxGeometry(2,2,2),u=g.attributes.uv;
  g.setAttribute('uv',new THREE.Uint16BufferAttribute(Uint16Array.from(u.array,v=>v*65535),2,true));
  packUVIslandsInPlace(g);
  boxCheck(g);
  assert.equal(g.attributes.uv.normalized,false);
});

test('rotating a chart transports the authored offset without unwelding the common edge', async () => {
  const {refreshUvTangents}=await import('../js/core/geometry/vertex-data.js');
  for (const sign of [-1,1]) {
    const g=mappedQuad(sign),c=Math.cos(.35),s=Math.sin(.35);
    const authored=g.attributes.tangent;
    for(let i=0;i<authored.count;i++) authored.setXYZW(i,c,s,0,sign);
    const rotated=g.clone(),uv=rotated.attributes.uv;
    for(let i=0;i<uv.count;i++)uv.setXY(i,1-uv.getY(i),uv.getX(i));
    refreshUvTangents(rotated,'uv',null,g);
    const result=rotated.attributes.tangent;
    assert.equal(result.count,4);
    assert.deepEqual(rotated.index.array,g.index.array);
    for(let i=0;i<result.count;i++) {
      assert.ok(Math.abs(result.getX(i)-sign*s)<1e-6);
      assert.ok(Math.abs(result.getY(i)+sign*c)<1e-6);
      assert.equal(result.getW(i),sign);
    }
    const back=g.clone();
    refreshUvTangents(back,'uv',null,rotated);
    assert.ok(back.attributes.tangent.array.every((v,i)=>Math.abs(v-authored.array[i])<1e-6));
  }
});

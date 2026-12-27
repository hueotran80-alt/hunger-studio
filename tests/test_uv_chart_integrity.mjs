import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import {syncBuiltinESMExports} from 'node:module';
import * as THREE from 'three';
import {smartUVProjectGeometry,unwrapMeshLSCM,packUVIslandsInPlace,averageIslandsScaleInPlace,
  extractUVIslandsFromGeometry,edgeSpatialKey,initXatlas,cubeProjectGeometry,buildSplitUVGeometry} from '../js/core/geometry/uv-unwrap.js';
import {auditUV,requirePacked} from './helpers/uv-triangle-audit.mjs';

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
  assert.equal(unwrapMeshLSCM(new THREE.BoxGeometry()).userData._lscmAccelBackend,'xatlas-wasm');
});

test('warmed xatlas, forced JS and seams retain distinct paths and no overlap',async()=>{
  await initXatlas();
  const g=new THREE.BoxGeometry(2,2,2);
  const warm=unwrapMeshLSCM(g);
  assert.equal(warm.userData._lscmAccelBackend,'xatlas-wasm');boxCheck(warm);
  const forced=unwrapMeshLSCM(g,{forceJsSolver:true});
  assert.equal(forced.userData._lscmAccelBackend,'js');boxCheck(forced);
  boxCheck(smartUVProjectGeometry(g));
  const plane=new THREE.PlaneGeometry();
  plane.userData._uvSeams=new Set([edgeSpatialKey(-.5,-.5,0,.5,.5,0)]);
  const cut=unwrapMeshLSCM(plane);
  assert.notEqual(cut.userData._lscmAccelBackend,'xatlas-wasm');
  assert.equal(cut.attributes.position.count,6);
  requirePacked(read(cut),2);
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

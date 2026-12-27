// Generated in memory: no private WBS, models, renderer or browser required.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import { withFileReaderStub } from './track4/test_helpers.mjs';
import { StudioExporter } from '../js/exporters/export-import.js';
import { LODManager, countGeometryTriangles } from '../js/core/lod-manager.js';

// Three FileLoader reports progress for the in-memory glTF data URI.
globalThis.ProgressEvent ??= class extends Event { constructor(type,init){ super(type); Object.assign(this,init); } };

const make = () => {
  const scene = new THREE.Scene(), lodManager = new LODManager();
  const exporter = new StudioExporter({scene, engine:{scene, lodManager}});
  const notices = [];
  exporter.showToast = (message,type) => notices.push({message,type});
  return {scene, exporter, lodManager, notices};
};
const triangleCount = root => {
  let count = 0;
  root.traverse(n => { if (n.isMesh) count += countGeometryTriangles(n.geometry); });
  return count;
};
const parse = b => JSON.parse(new TextDecoder().decode(new Uint8Array(b,20,new DataView(b).getUint32(12,true))));
const save = async (exporter, model) => (await exporter.exportGLTF(model,{quiet:true,download:false})).buffer;
const runtime = {
  baseGeometry: {isBufferGeometry:true,type:'SphereGeometry',attributes:{}},
  modifierStack:[{type:'subsurf'}], stackRevision:8, _autoLodGeoms:[{},{}],
  autoLOD:{enabled:true}, _autoLodTier:1, _origCastShadow:true, meshDetailFactor:.25,
  __importedMaterial:{isMaterial:true}, __boolOrigMaterial:{}, __originalMaterial:{},
};

test('Import removes only reserved GLTF extras, even on nested nodes below the LOD threshold',async()=>{
  const {exporter}=make();
  const doc={asset:{version:'2.0'},scenes:[{nodes:[0]}],scene:0,
    nodes:[{name:'root',extras:runtime,children:[1]},{name:'part',mesh:0,extras:{...runtime,author:{baseGeometry:'custom'}}}],
    meshes:[{primitives:[{attributes:{POSITION:0}}]}],
    buffers:[{byteLength:36,uri:'data:application/octet-stream;base64,'+Buffer.from(new Float32Array([0,0,0,1,0,0,0,1,0]).buffer).toString('base64')}],
    bufferViews:[{buffer:0,byteLength:36}],accessors:[{bufferView:0,componentType:5126,type:'VEC3',count:3,min:[0,0,0],max:[1,1,0]}]};
  const {root}=await exporter.prepareGLTF(new TextEncoder().encode(JSON.stringify(doc)));
  const part=root.getObjectByName('part');
  assert.equal(triangleCount(root),1);
  for(const node of [part,part.parent])for(const key of Object.keys(runtime)){
    if(key==='__importedMaterial' && node===part)assert.equal(node.userData[key] instanceof THREE.Material,true);
    else assert.ok(!(key in node.userData),'extras leaked: '+key);
  }
  assert.deepEqual(part.userData.author,{baseGeometry:'custom'});
});

test('Export preserves evaluated geometry and custom extras, omits live references, including on re-export',async()=>{
  await withFileReaderStub(async()=>{
    const {exporter,scene,lodManager}=make();
    const mesh=new THREE.Mesh(new THREE.SphereGeometry(1,64,40),new THREE.MeshStandardMaterial());
    mesh.name='Head';
    const modifierSource=new THREE.BoxGeometry();
    mesh.userData={baseGeometry:modifierSource,modifierStack:[{type:'subsurf'}],stackRevision:1,sku:'DCC42'};
    const original=mesh.geometry;
    let current=new THREE.Group().add(mesh);
    const expected=triangleCount(current);
    for(let i=0;i<3;i++){
      const buffer=await save(exporter,current);
      const doc=parse(buffer);
      assert.equal(doc.nodes.find(n=>n.mesh!==undefined).extras.sku,'DCC42');
      for(const node of doc.nodes) for(const key of Object.keys(runtime)) assert.ok(!(key in (node.extras??{})),'exported '+key);
      const {root}=await exporter.prepareGLTF(buffer);
      scene.add(root);
      assert.equal(triangleCount(root),expected);
      const result=await lodManager.enableAutoLOD(root);
      assert.equal(result.lod0Tris,expected);
      const camera=new THREE.PerspectiveCamera();
      camera.position.z=100;
      lodManager.update(camera);
      assert.equal(root.getObjectByName('Head').userData._autoLodTier,2);
      assert.ok(triangleCount(root)<expected);
      current=root;
    }
    assert.equal(mesh.userData.baseGeometry,modifierSource);
    assert.equal(mesh.geometry,original);
  });
});

test('Auto-LOD stages the evaluated shape, never a modifier source or legacy plain object',async()=>{
  const {lodManager}=make();
  for(const src of [new THREE.BoxGeometry(), runtime.baseGeometry]){
    const full=new THREE.SphereGeometry(2,16,12);
    const m=new THREE.Mesh(full);
    m.userData.baseGeometry=src;
    if(src instanceof THREE.BufferGeometry)m.userData.modifierStack=[{type:'subsurf'}];
    const info=await lodManager.enableAutoLOD(m);
    assert.equal(info.lod0Tris,countGeometryTriangles(full));
    if(m.userData.modifierStack)assert.equal(m.userData.baseGeometry,src);
    assert.equal(typeof m.userData.baseGeometry.clone,'function');
    assert.equal(m.geometry,full);
    assert.equal(m.userData._autoLodGeoms[0],full);
  }
});

test('Non-contiguous signed normalized positions, UVs and vertex colors survive distance levels',async()=>{
  const {lodManager}=make();
  const g=new THREE.PlaneGeometry(1,1,11,11),p=g.attributes.position;
  const data=new Int16Array(4*p.count),uv=new Uint16Array(2*p.count);
  for(let i=0;i<p.count;i++){
    data.set([Math.round(p.getX(i)*32767),Math.round(p.getY(i)*32767),0,28000],i*4);
    uv.set([Math.round(g.attributes.uv.getX(i)*65535),Math.round(g.attributes.uv.getY(i)*65535)],i*2);
  }
  g.setAttribute('position',new THREE.InterleavedBufferAttribute(new THREE.InterleavedBuffer(data,4),3,0,true));
  g.setAttribute('uv',new THREE.Uint16BufferAttribute(uv,2,true));
  const colors = new Uint8Array(p.count * 3);
  for (let i = 0; i < p.count; i++) colors.set([i, 255 - i, i % 7], 3 * i);
  g.setAttribute('color',new THREE.Uint8BufferAttribute(colors,3,true));
  const mesh=new THREE.Mesh(g);
  await lodManager.enableAutoLOD(mesh);
  assert.ok(countGeometryTriangles(mesh.userData._autoLodGeoms[2])<countGeometryTriangles(g));
  for(const tier of mesh.userData._autoLodGeoms){
    tier.computeBoundingBox();
    const size=tier.boundingBox.getSize(new THREE.Vector3());
    assert.ok(size.x>.9 && size.x<1.01 && size.y>.9 && size.y<1.01 && size.z===0,JSON.stringify(size));
    assert.equal(tier.attributes.color.count,tier.attributes.position.count);
    assert.equal(tier.attributes.uv.count,tier.attributes.position.count);
    const {position, color} = tier.attributes;
    assert.equal(color.normalized, true);
    for (let i = 0; i < position.count; i++) {
      const x = position.getX(i), y = position.getY(i);
      assert.ok(Math.abs(tier.attributes.uv.getX(i) - (x + .5)) < .001);
      assert.ok(Math.abs(tier.attributes.uv.getY(i) - (y + .5)) < .001);
      // The source PlaneGeometry is row-major from the top left.
      const source = Math.round((.5 - y) * 11) * 12 + Math.round((x + .5) * 11);
      assert.equal(Math.round(255 * color.getX(i)), source, 'LOD color attached to the wrong vertex');
      assert.equal(Math.round(255 * color.getY(i)), 255 - source);
      assert.equal(Math.round(255 * color.getZ(i)), source % 7);
    }
  }
});

test('Auto-LOD uses the complete import at both inclusive triangle limits and excludes deformations', async () => {
  // Share a real 1,500-triangle tile to exercise aggregation without a large fixture.
  const tile = new THREE.PlaneGeometry(1, 1, 30, 25);
  for (const [count, expected, deform] of [
    [4499, false], [4500, true], [150000, true], [150001, false],
    [4500, false, 'skin'], [4500, false, 'morph'],
  ]) {
    const { scene, exporter, lodManager, notices } = make();
    const root = new THREE.Group();
    for (let remaining = count; remaining > 0; remaining -= 1500) {
      const g = remaining >= 1500 ? tile :
        tile.clone().setIndex(new THREE.BufferAttribute(tile.index.array.slice(0, 3 * remaining), 1));
      root.add(new THREE.Mesh(g));
    }
    const last = root.children.at(-1);
    if (deform === 'skin') last.isSkinnedMesh = true;
    if (deform === 'morph') last.morphTargetInfluences = [0];
    scene.add(root);
    const calls = [];
    lodManager.enableAutoLOD = async obj => { calls.push(obj); };
    assert.equal(triangleCount(root), count);
    exporter._finishIntegratedObject(root);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(calls.length, Number(expected), `triangles=${count} deformation=${deform}`);
    if (expected) assert.equal(calls[0], root);
    assert.deepEqual(notices.map(n => n.type), ['success']);
  }
});

test('Bad child leaves the whole import at full resolution with a warning, no partial tiers',async()=>{
  const {scene,lodManager,exporter,notices}=make();
  await lodManager.ensureKernel();
  const ok=new THREE.Mesh(new THREE.SphereGeometry(1,64,40));
  const bad=new THREE.Mesh(new THREE.BoxGeometry());
  bad.geometry.index.setX(2,65535);
  const root=new THREE.Group().add(ok,bad);
  scene.add(root);
  const original=ok.geometry;
  await assert.rejects(lodManager.enableAutoLOD(root),/invalid/i);
  assert.equal(lodManager.managedRoots.size,0);
  assert.equal(ok.geometry,original);
  assert.equal(ok.userData._autoLodGeoms,undefined);
  // Use a load failure without sending malformed indices to BVH.
  bad.geometry.index.setX(2,1);
  lodManager.ensureKernel=async()=>{throw Error('cannot start LOD')};
  exporter._finishIntegratedObject(root);
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(ok.geometry,original);
  assert.deepEqual(notices.map(n=>n.type),['warning']);
});

test('An import removed during initialization cannot install LOD or post a late success',async()=>{
  const {scene,exporter,lodManager,notices}=make();
  const obj=new THREE.Mesh(new THREE.SphereGeometry(1,64,40));
  const original=obj.geometry;
  scene.add(obj);
  let done;
  lodManager.ensureKernel=()=>new Promise(resolve=>{done=resolve});
  exporter._finishIntegratedObject(obj);
  assert.ok(done);
  scene.remove(obj);
  done();
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(lodManager.managedRoots.has(obj),false);
  assert.equal(obj.geometry,original);
  assert.deepEqual(notices,[]);
});

test('viewport counts use decoded positions, attribute identity and interleaved versions',async()=>{
  const {computeGeometryTopology}=await import('../js/ui/viewport-stats.js');
  const g=new THREE.BoxGeometry(2,2,2);
  const expected=computeGeometryTopology(g);
  const original=g.attributes.position;
  const data=new Int16Array(original.count*4);
  for(let i=0;i<original.count;i++)data.set([original.getX(i)*32767,original.getY(i)*32767,original.getZ(i)*32767,0],4*i);
  const attr=new THREE.InterleavedBufferAttribute(new THREE.InterleavedBuffer(data,4),3,0,true);
  const proxy=new THREE.BufferGeometry().setIndex(g.index).setAttribute('position',attr);
  assert.deepEqual(computeGeometryTopology(proxy),expected,'padding is not a vertex');
  data.fill(0);attr.needsUpdate=true;
  assert.equal(computeGeometryTopology(proxy).tris,0,'stale strided cache');
  proxy.setAttribute('position',original);
  assert.deepEqual(computeGeometryTopology(proxy),expected);
  proxy.setIndex([0,1,2]);
  assert.equal(computeGeometryTopology(proxy).tris,1,'stale index reference');
});

test('LOD snapshots cannot replace a newer edit, including on export and disable',async()=>{
  const {lodManager,scene}=make();
  const mesh=new THREE.Mesh(new THREE.SphereGeometry(1,16,12));
  scene.add(mesh);
  await lodManager.enableAutoLOD(mesh);
  const edited=new THREE.BoxGeometry();
  mesh.geometry=edited;
  const camera=new THREE.PerspectiveCamera();camera.position.z=100;
  lodManager.update(camera);
  assert.equal(mesh.geometry,edited);
  assert.equal(lodManager.forceLOD0(mesh).length,0);
  lodManager.disableAutoLOD(mesh);
  assert.equal(mesh.geometry,edited);
});

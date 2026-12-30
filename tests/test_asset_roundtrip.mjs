// Generated in memory: no private WBS, models, renderer or browser required.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import { withFileReaderStub } from './track4/test_helpers.mjs';
import { StudioExporter } from '../js/exporters/export-import.js';
import { SceneManager } from '../js/core/scene-manager.js';
import { blobStore } from '../js/core/blob-store.js';
import { unzipSync, zipSync } from 'three/addons/libs/fflate.module.js';
import { prepareExchangeUVs } from '../js/exporters/texture-coordinates.js';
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

function project() {
  const scene = new THREE.Scene(), sm = new SceneManager(scene);
  const exporter = new StudioExporter({scene,camera:new THREE.PerspectiveCamera()});
  exporter.bindSceneManager(sm);
  exporter.showToast = () => {};
  return {sm,exporter};
}

test('USD layer references resolve once in either order, and a missing part cannot import a partial assembly',async()=>{
  const part = new File([`#usda 1.0
(defaultPrim = "Part")
def Mesh "Part" {
  point3f[] points = [(0,0,0), (10,0,0), (0,30,0)]
  int[] faceVertexCounts = [3]
  int[] faceVertexIndices = [0,1,2]
}`],'base.usda');
  const assembly = new File([`#usda 1.0
(upAxis = "Z")
def Xform "Frame" {
  def Mesh "A" (prepend references = @./base.usda@) {}
  def Mesh "B" (prepend references = @./base.usda@) {
    double3 xformOp:translate = (50,0,0)
    uniform token[] xformOpOrder = ["xformOp:translate"]
  }
}`],'assembly.usda');
  for (const files of [[assembly,part],[part,assembly]]) {
    const {exporter,sm} = project();
    const root=await exporter.importBundle(files);
    assert.equal(sm.getAllObjects().length,1);
    assert.equal(triangleCount(root),2);
    const box = new THREE.Box3().setFromObject(root,true);
    assert.ok(Math.abs(box.max.x-.6)<1e-7 && Math.abs(box.min.z+.3)<1e-7);
    assert.equal(root.getObjectByName('A').geometry,root.getObjectByName('B').geometry);
    const missing = new File([(await assembly.text()).replace('./base.usda','./absent.usda')],'partial.usda');
    await assert.rejects(()=>exporter.importBundle([part,missing]),/absent\.usda/);
    for (const ref of ['@./base.usda@</Missing>', '</Missing>']) {
      const broken = new File([(await assembly.text()).replace('@./base.usda@',ref)],'partial.usda');
      await assert.rejects(()=>exporter.importBundle([part,broken]),/Unresolved USD reference.*Missing/);
    }
    assert.deepEqual(sm.getAllObjects(),[root]);
  }
});

test('USDZ keeps physical placement, shared geometry, material subsets and names through three edits',async()=>{
  const group = new THREE.Group();
  group.name='Kẹp';
  group.position.set(.4,.3,.2);
  const mat = new THREE.MeshStandardMaterial({name:'Má trái',color:0xc97d39});
  const second = new THREE.MeshStandardMaterial({name:'Cobalt',color:0x1b32ab});
  const left = new THREE.Mesh(new THREE.BoxGeometry(.08,.03,.01),mat);
  left.name='Left';
  const right = left.clone();
  right.name='Right';
  right.position.x=.14;
  right.material=second;
  const split = new THREE.Mesh(left.geometry.clone(),[mat,second]);
  split.name='Split';
  split.position.x=.07;
  split.geometry.clearGroups();
  split.geometry.addGroup(0,18,0);
  split.geometry.addGroup(18,18,1);
  group.add(left,right,split);
  let current=group;
  for (let i=0; i<3; i++) {
    const {sm,exporter}=project();
    sm.addObject(current,null,true,true);
    const {bytes}=await exporter.exportUSDZ(null,{download:false,quiet:true});
    const next=await project().exporter.importUSD(bytes,{name:'clamp.usdz'});
    assert.equal(next.children.length,1);
    const parent=next.children[0];
    assert.equal(parent.children.length,3);
    const a=parent.getObjectByName('Left'), b=parent.getObjectByName('Right');
    assert.equal(a.geometry,b.geometry);
    assert.equal(a.material.name,mat.name);
    assert.equal(b.material.name,second.name);
    assert.ok(Math.abs(b.getWorldPosition(new THREE.Vector3()).x-.54)<1e-6);
    const c=parent.getObjectByName('Split');
    assert.ok(c.isMesh);
    assert.deepEqual(c.geometry.groups,split.geometry.groups);
    assert.deepEqual(c.material.map(m=>m.color.getHex()),[0xc97d39,0x1b32ab]);
    assert.equal(triangleCount(next),36);
    current=next;
  }
});

test('Repeated whole-scene exports keep hierarchy, instances and the live WBS inventory',async()=>{
  await withFileReaderStub(async()=>{
    let p = project();
    const instances = new THREE.InstancedMesh(new THREE.BoxGeometry(),new THREE.MeshStandardMaterial(),125);
    instances.name = 'Copies';
    for (let i=0;i<125;i++) instances.setMatrixAt(i,new THREE.Matrix4().makeTranslation(i,0,-2));
    instances.userData = { sku:'copy', cadMeta:{code:'private'} };
    instances.geometry.userData.occtBrep = 'private';
    const folder = new THREE.Group();
    folder.name = 'Users';
    folder.add(instances);
    p.sm.addObject(folder,null,true,true);
    for (let i=0;i<3;i++) {
      const bytes = await save(p.exporter,null), doc = parse(bytes);
      assert.equal(doc.nodes.length,2);
      assert.ok(doc.nodes.some(n=>n.name==='Users'));
      assert.ok(!/isSystemObject|_gltfDocument|private/.test(JSON.stringify(doc)));
      p = project();
      const {root} = await p.exporter.prepareGLTF(bytes);
      p.sm.addObject(root,null,true,true);
    }
    const live = new THREE.Mesh(new THREE.BoxGeometry(),new THREE.MeshStandardMaterial());
    live.name = 'Control';
    p.sm.addObject(live,null,true,true);
    const pkg = await p.exporter.exportProjectPackage({download:false});
    const reopened = project();
    const result = await reopened.exporter.importProjectPackage(pkg.bytes);
    assert.ok(result.success);
    const group = reopened.sm.rootContainer.getObjectByName('Users');
    assert.equal(group.children[0].count,125);
    const last = new THREE.Matrix4();
    group.children[0].getMatrixAt(124,last);
    assert.deepEqual(last.elements.slice(12,15),[124,0,-2]);
    assert.ok(reopened.sm.rootContainer.getObjectByName('Control')?.isMesh);
  });
});

test('PLY point clouds retain their type, vertex colors and authored normals through WBS, binary and ASCII export',async t=>{
  if (!globalThis.requestAnimationFrame) {
    globalThis.requestAnimationFrame = fn=>setImmediate(fn);
    t.after(()=>{ delete globalThis.requestAnimationFrame; });
  }
  const source = `ply
format ascii 1.0
element vertex 4
property float x
property float y
property float z
property float nx
property float ny
property float nz
property uchar red
property uchar green
property uchar blue
end_header
0 0 0 0 0.6 0.8 12 37 237
1 0 0 0 0.6 0.8 12 37 237
1 1 0 0 0.6 0.8 12 37 237
0 1 0 0 0.6 0.8 12 37 237
`;
  const first=project();
  const points=await first.exporter.importUniversal(new File([source],'scan.ply'));
  assert.ok(points.isPoints);
  assert.ok(first.sm.getSelectableObjects().includes(points));
  const {bytes}=await first.exporter.exportProjectPackage({download:false});
  let current=project();
  await current.exporter.importProjectPackage(bytes);
  for(const binary of [true,false,null]){
    const scan=current.sm.rootContainer.getObjectByProperty('isPoints',true);
    assert.ok(scan?.isPoints);
    const {normal,position,color}=scan.geometry.attributes;
    assert.equal(position.count,4);
    assert.equal(scan.material.color.getHex(),0xffffff);
    assert.equal(new THREE.Color().fromBufferAttribute(color,0).getHex(),0x0c25ed);
    assert.ok(Math.abs(normal.getY(3)-.6)<1e-6 && Math.abs(normal.getZ(3)-.8)<1e-6);
    if(binary===null) break;
    const {blob}=await current.exporter.exportPLY(null,{binary,download:false,quiet:true});
    current=project();
    await current.exporter.importUniversal(new File([blob],'again.ply'));
  }
  current.sm.addObject(new THREE.Mesh(new THREE.BoxGeometry()),null,true,true);
  await assert.rejects(current.exporter.exportPLY(null,{download:false}),/separately/);
  const archive=unzipSync(bytes);
  const manifest=JSON.parse(new TextDecoder().decode(archive['manifest.json']));
  assert.equal(manifest.objects[0]?.type,'Points');
  manifest.sceneGraph.object.children=[];
  archive['manifest.json']=new TextEncoder().encode(JSON.stringify(manifest));
  await assert.rejects(current.exporter.importProjectPackage(zipSync(archive)),/Incomplete scene graph/);
  assert.equal(current.sm.getAllObjects().length,2);
});

test('Ungroup imported transforms twice without overwriting another part, including undo and WBS reopen',async()=>{
  const {sm,exporter}=project();
  const groups=[];
  for(let i=0;i<2;i++){
    const g=new THREE.Object3D();
    g.name='Assembly';
    const a=new THREE.Mesh(new THREE.BoxGeometry()), b=a.clone();
    a.userData.id='external-part';
    b.position.y=2;
    g.position.x=i*5;
    g.add(a,b);
    sm.addObject(g);
    groups.push(g);
  }
  const check=manager=>{
    assert.equal(manager.objects.size,4);
    const objects=manager.getAllObjects();
    for(const m of objects) {
      assert.ok(m.isMesh && m.userData.id);
      assert.equal(manager.resolveObject(m.userData.id),m);
    }
    assert.deepEqual(objects.map(o=>o.position.toArray()).sort(),[[0,0,0],[0,2,0],[5,0,0],[5,2,0]]);
  };
  for(const group of groups) assert.equal(sm.ungroup(group).length,2);
  check(sm);
  const ids=sm.getAllObjects().map(o=>o.userData.id);
  sm.undo();
  assert.equal(sm.objects.size,3);
  sm.redo();
  assert.deepEqual(sm.getAllObjects().map(o=>o.userData.id),ids);
  check(sm);
  const again=project();
  await again.exporter.importProjectPackage((await exporter.exportProjectPackage({download:false})).bytes);
  check(again.sm);
});

test('A damaged portable project cannot replace the current work or rely on the sender cache',async()=>{
  const {sm,exporter}=project();
  const mesh = new THREE.Mesh(new THREE.SphereGeometry(1,24,24),new THREE.MeshStandardMaterial());
  sm.addObject(mesh,null,true,true);
  const entries = unzipSync((await exporter.exportProjectPackage({download:false})).bytes);
  const key = Object.keys(entries).find(k=>k.startsWith('blobs/'));
  assert.ok(key);
  const original = entries[key], get = blobStore.get;
  const undo = [...sm.undoStack];
  try {
    let calls = 0;
    blobStore.get = async()=>{calls++;return original};
    entries[key] = original.slice();
    entries[key][0] ^= 1;
    await assert.rejects(exporter.importProjectPackage(zipSync(entries)),/Damaged WBS/);
    delete entries[key];
    await assert.rejects(exporter.importProjectPackage(zipSync(entries)),/Missing binary blob/);
    assert.equal(calls,0);
    assert.equal(mesh.parent,sm.rootContainer);
    assert.deepEqual(sm.undoStack,undo);
  } finally { blobStore.get = get; }
});

test('One packed image used with identical samplers keeps shared materials, unequal sampling must not merge',()=>{
  const root=new THREE.Group(), g=new THREE.BoxGeometry(), mat=new THREE.MeshStandardMaterial();
  const packed=new THREE.Texture({width:4,height:4});
  mat.roughnessMap=packed;
  mat.metalnessMap=packed.clone();
  root.add(new THREE.Mesh(g,mat),new THREE.Mesh(g,mat));
  prepareExchangeUVs(root);
  assert.equal(root.children[0].material,root.children[1].material);
  assert.equal(mat.metalnessMap,mat.roughnessMap);
  mat.metalnessMap=packed.clone();
  mat.metalnessMap.channel=1;
  assert.throws(()=>prepareExchangeUVs(root),/roughness and metalness/);
});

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

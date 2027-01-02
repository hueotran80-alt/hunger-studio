// Exercise the actual application exporter, Worker message handler and OCCT.
// Only the Worker transport is substituted when running in Node.
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import * as T from 'three';
import { StudioExporter } from '../js/exporters/export-import.js';
import {
  importStepToGeometry, importStepToObject, localBrep, filletCadBrep,
  inspectCadBrep, terminateOcctWorker,
} from '../js/core/cad-occt-client.js';
import { bakeGeometry, stampBrep, cadSourceOf } from '../js/core/cad-source.js';
import { ThreeMFExporter } from '../js/exporters/threemf-exporter.js';
import { captureStl } from '../js/exporters/stl-geometry.js';

globalThis.self = {};
await import('../js/workers/cad-occt-worker.js');
globalThis.Worker = class {
  postMessage(data) {
    self.postMessage = result => this.onmessage({data: result});
    self.onmessage({data});
  }
  terminate() {}
};
after(() => {
  terminateOcctWorker();
  delete globalThis.self;
  delete globalThis.Worker;
});

const exporter = new StudioExporter();
const step = obj => exporter.exportCADStep(obj, {download:false});
async function check(mesh, tolerance = 0.001) {
  mesh.updateWorldMatrix(true,false);
  const expected = new T.Box3().setFromObject(mesh,true);
  const geom = await importStepToGeometry(await step(mesh), {includeBrep:true,linearDeflection:0.005});
  for (const key of ['min','max']) {
    const v = geom.boundingBox[key];
    assert.ok(v.distanceTo(expected[key]) < tolerance, key+' '+v.toArray()+' vs '+expected[key].toArray());
  }
  return new T.Mesh(geom);
}
test('scaled translated box with parent rotation, then transformed BREP', async () => {
  const group = new T.Group();
  group.rotation.z = Math.PI/2;
  group.position.set(2,3,-2);
  const m = new T.Mesh(new T.BoxGeometry(2,3,4));
  m.scale.set(2,1,0.75);
  group.add(m);
  const restored = await check(m);
  restored.position.set(3,-2,6);
  await check(restored);
});
test('taper, cone and cylinder use Y axis and both radii',async()=>{
  for(const [top,bottom] of [[1,2],[0,2],[2,0],[1,1]]) {
    const restored = await check(new T.Mesh(new T.CylinderGeometry(top,bottom,6,64)),0.025);
    const p = restored.geometry.attributes.position;
    const radii = [0,0];
    for(let i=0;i<p.count;i++){
      if (Math.abs(Math.abs(p.getY(i))-3)>1e-4) continue;
      const end = p.getY(i)>0?0:1;
      radii[end] = Math.max(radii[end],Math.hypot(p.getX(i),p.getZ(i)));
    }
    assert.ok(Math.abs(radii[0]-top)<0.01 && Math.abs(radii[1]-bottom)<0.01);
  }
});
test('unsupported partial primitives and singular transforms reject',async()=>{
  await assert.rejects(step(new T.Mesh(new T.CylinderGeometry(1,1,2,16,1,true))));
  const mesh=new T.Mesh(new T.BoxGeometry());
  mesh.scale.y=0;
  await assert.rejects(step(mesh));
});

test('STEP assembly preserves sRGB, placement and references, including an edited copy',async()=>{
  const group = new T.Group();
  group.name = 'Kẹp mẫu';
  const part = new T.Mesh(new T.BoxGeometry(.034,.041,.072),new T.MeshStandardMaterial({color:0xc97d39}));
  part.name = 'Má trái';
  const twin = part.clone();
  twin.name = 'Má phải';
  part.position.x = -.048;
  twin.position.x = .048;
  group.add(part,twin);
  let source = group;
  for (let round=0; round<3; round++) {
    const text = await step(source);
    // The reader and writer can cancel out a missing sRGB conversion.
    const rgb = /COLOUR_RGB\s*\(\s*'[^']*',([^)]+)\)/.exec(text)[1].split(',').map(Number);
    assert.equal(rgb.length,3);
    [201,125,57].forEach((n,i) => assert.ok(Math.abs(rgb[i]-n/255)<1e-6, 'STEP sRGB '+rgb));
    source = await importStepToObject(text);
    const [a,b] = source.children;
    assert.equal(source.name,group.name);
    assert.deepEqual(source.children.map(m=>m.name),[part.name,twin.name]);
    assert.equal(a.material.color.getHex(),0xc97d39);
    assert.equal(a.geometry,b.geometry);
    assert.ok(a.position.distanceTo(part.position)<1e-7 && b.position.distanceTo(twin.position)<1e-7);
  }
  const [a,b] = source.children;
  a.geometry = bakeGeometry(a.geometry,new T.Matrix4().makeScale(1.5,1,1));
  const fillet = await filletCadBrep(await localBrep(a.geometry), {
    radius:.008,edgeSelector:{axis:'y',minLength:.040,maxLength:.042},
  });
  assert.equal(fillet.userData.matchedEdges.length,4);
  a.geometry = fillet;
  const restored = await importStepToObject(await step(source));
  assert.notEqual(restored.children[0].geometry,restored.children[1].geometry);
  const expected = [(51*72 - (4-Math.PI)*8**2)*41, 34*41*72];
  for (const [i,mesh] of restored.children.entries()) {
    const props = await inspectCadBrep(await localBrep(mesh.geometry));
    assert.ok(props.valid);
    assert.ok(Math.abs(props.volume*1e9-expected[i])<0.1, 'volume in mm³ '+props.volume*1e9);
  }
  const edited = b.geometry.attributes.position;
  edited.setX(0,edited.getX(0)+.001);
  await assert.rejects(step(b),/B-Rep|solid|mesh/i);
});

test('STEP export does not round thin parts up to 1 mm',async()=>{
  const restored = await importStepToGeometry(await step(new T.Mesh(new T.BoxGeometry(.010,.00005,.020))));
  assert.ok(Math.abs(restored.boundingBox.getSize(new T.Vector3()).y - .00005)<1e-8);
});

test('3MF recovers a failed display tessellation once from the intact B-Rep, without changing the cage', async () => {
  const box = new T.Mesh(new T.BoxGeometry(.01,.02,.03));
  const g = await importStepToGeometry(await step(box), { includeBrep:true });
  // Simulate a tessellator that omitted one face before the editor received it.
  g.setIndex(Array.from(g.index.array.slice(3)));
  stampBrep(g);
  const mesh = new T.Mesh(bakeGeometry(g,new T.Matrix4().makeTranslation(.02,0,0)));
  const base = mesh.geometry;
  const badIndex = base.index.array.slice();
  const twin = mesh.clone();
  twin.material = new T.MeshStandardMaterial({color:0x1a823a});
  twin.position.x = .05;
  const writer = await new ThreeMFExporter().init();
  assert.throws(() => writer.closedPrintMesh(base));
  const pending = writer.prepare(new T.Group().add(mesh,twin));
  twin.position.x = 100;
  twin.material.color.set(0);
  const plan = await pending;
  assert.equal(plan.refinements.length,1);
  assert.equal(plan.parts.length,2);
  assert.ok(plan.refinements[0].volumeError < 1e-6);
  assert.ok(Math.abs(plan.parts[0].bounds.min.x - 15) < 1e-4);
  assert.ok(Math.abs(plan.parts[1].bounds.min.x - 65) < 1e-4);
  assert.equal(plan.baseMaterials[plan.parts[1].materialIds[0]].color,'#1A823A');
  assert.equal(plan.parts[0].indices.length,36);
  assert.deepEqual(base.index.array,badIndex);
  assert.throws(() => writer.closedPrintMesh(base));
  const controller = new AbortController();
  const cancelled = writer.prepare(mesh,{signal:controller.signal});
  controller.abort();
  await assert.rejects(cancelled,{name:'AbortError'});
  base.attributes.position.setX(0,.1); // edit without setting needsUpdate
  await assert.rejects(writer.prepare(mesh),/closed/);
  mesh.geometry = g;
  g.addGroup(0,3,0);
  g.addGroup(3,g.index.count-3,1);
  await assert.rejects(writer.prepare(mesh),/closed/);
  g.clearGroups();
  g.userData.occtBrep = (await importStepToGeometry(await step(
    new T.Mesh(new T.BoxGeometry(.02,.01,.03))), {includeBrep:true})).userData.occtBrep;
  assert.equal(cadSourceOf(g),null,'changed B-Rep must invalidate the source even if vertex data is unchanged');
  await assert.rejects(writer.prepare(mesh),/closed/);
  delete g.userData.cadSource.brepStamp; // legacy WBS, still protected by the independent bounds comparison
  await assert.rejects(writer.prepare(mesh),/bounds and volume/);
  delete g.userData.cadSource;
  await assert.rejects(writer.prepare(mesh),/closed/);
});

// A symmetric round-trip alone cannot detect exporting and importing the wrong unit.
test('CAD printing also refines a closed display mesh at the largest copy scale, without altering raw STL',async()=>{
  const source=new T.Mesh(new T.CylinderGeometry(.05,.05,.04,24));
  const g=await importStepToGeometry(await step(source),{includeBrep:true,linearDeflection:.001,angularDeflection:.7});
  const old=g.index.array.slice(), before=g.userData.occtBrep;
  const a=new T.Mesh(g),b=a.clone(), all=new T.Group().add(a,b);
  b.scale.set(-3,2,3);b.position.x=.35;
  const writer=await new ThreeMFExporter().init();
  assert.ok(writer.closedPrintMesh(g).volume);
  const options={cadToleranceMm:.01};
  const raw=captureStl([a,b]);
  assert.deepEqual(raw.parts[0].indices,old);
  const model=await writer.prepare(all,options);
  const stl=await captureStl([a,b],options);
  for (const plan of [model,stl]) {
    assert.equal(plan.refinements.length,1);
    const r=plan.refinements[0];
    assert.ok(r.linearDeflection*3000<=.010001);
    assert.ok(r.sampleMaxMm > 0 && r.sampleMaxMm <= options.cadToleranceMm);
    assert.equal(r.sampleCount,4*plan.parts[0].indices.length/3);
    assert.ok(r.volumeError<.005);
    assert.ok(plan.parts[0].indices.length>old.length);
    assert.equal(plan.parts[0].indices,plan.parts[1].indices);
    assert.notEqual(plan.parts[0].reverse,plan.parts[1].reverse);
    assert.ok(Math.abs(plan.bounds.max.x-500)<.02);
  }
  assert.deepEqual(stl.parts[0].indices,model.parts[0].indices);
  assert.equal(g.userData.occtBrep,before);
  assert.deepEqual(g.index.array,old);
  await assert.rejects(writer.prepare(a,{cadToleranceMm:-1}),/tolerance/);
});

test('STEP units describe physical dimensions in independent OCCT millimetres', async () => {
  const {OcctKernel} = await import('../vendor/occt-worker/index.js');
  const kernel = await OcctKernel.init();
  const box = new T.Mesh(new T.BoxGeometry(0.01,0.01,0.01));
  box.position.x = 0.105;
  for (const unit of [undefined,'MM','M','INCH']) {
    const text = await exporter.exportCADStep(box,{download:false,unit});
    const shape = kernel.importStep(text);
    try {
      const b = kernel.getBoundingBox(shape,true);
      assert.ok(Math.abs(b.xmin-100)<1e-4 && Math.abs(b.xmax-110)<1e-4,
        unit+' expected 100…110 mm, got '+b.xmin+'…'+b.xmax);
      const geometry = await importStepToGeometry(text, {includeBrep:true});
      assert.ok(Math.abs(geometry.boundingBox.min.x-.1)<1e-6);
      assert.ok(Math.abs(geometry.boundingBox.max.x-.11)<1e-6);
    } finally { kernel.release(shape); }
  }
});

test('STEP preserves placements on nested assembly occurrences, including a moved document root', async () => {
  const root = new T.Group(), sub = new T.Group();
  root.name='Bench'; sub.name='Mount';
  root.position.set(.016,-.01,.007);
  root.rotation.set(.16,.003,-.19);
  sub.rotation.z=.37;
  sub.position.set(.01,.079,.018);
  const pin=new T.Mesh(new T.BoxGeometry(.02,.015,.022)), twin=pin.clone();
  pin.name='L'; twin.name='R';
  pin.position.x=-.014; twin.position.x=.014;
  root.add(sub); sub.add(pin,twin);
  root.updateMatrixWorld(true);
  let model=root;
  for (let pass=0;pass<3;pass++) {
    model=await importStepToObject(await step(model));
    model.updateMatrixWorld(true);
    for (const node of [root,sub,pin,twin]) {
      const read=model.getObjectByName(node.name);
      assert.ok(read,node.name);
      for (const field of ['matrix','matrixWorld']) assert.ok(read[field].elements.every(
        (x,i)=>Math.abs(x-node[field].elements[i])<1e-8),node.name+' '+field+' pass '+pass);
    }
    assert.equal(model.name,root.name);
    assert.equal(model.getObjectByName('L').geometry,model.getObjectByName('R').geometry);
  }
});

test('exact fillet keeps a closed solid at its round corners, a missing facet still fails', async () => {
  const {bevelCadSolid}=await import('../js/core/cad-bevel.js');
  const {solidTopology}=await import('../js/core/geometry/mesh-precision.js');
  const base=await importStepToGeometry(await step(new T.Mesh(new T.BoxGeometry(.031,.04,.015))),{includeBrep:true});
  const result=await bevelCadSolid(base,{width:.00125,segments:2});
  assert.deepEqual(solidTopology(result),{euler:2,orientation:1});
  assert.equal(result.userData.triangleCount,result.index.count/3);
  assert.equal((await inspectCadBrep(await localBrep(result))).valid,true);
  result.setIndex(new T.BufferAttribute(result.index.array.slice(3),1));
  assert.equal(solidTopology(result),null);
});

test('one fillet on two instances survives WBS in either order and Apply splits only its source', async () => {
  const { SceneManager } = await import('../js/core/scene-manager.js');
  const { addModifier, bakeModifiers, removeModifier } = await import('../js/core/modifier-stack.js');
  const doc = () => {
    const scene = new T.Scene(), sceneManager = new SceneManager(scene);
    const io = new StudioExporter({scene, sceneManager, camera:new T.PerspectiveCamera()});
    io.showToast = () => {};
    return {sm:sceneManager,io};
  };
  const base = await importStepToGeometry(await step(new T.Mesh(new T.BoxGeometry(.037,.024,.019))),{includeBrep:true});
  const faces = async m => (await inspectCadBrep(await localBrep(m.geometry))).counts.faces;
  const original = await faces(new T.Mesh(base));
  for (const reverse of [false,true]) {
    const {sm,io} = doc(), group = new T.Group();
    const a = new T.Mesh(base), b = new T.Mesh(base);
    a.name='Round'; b.name='Flat'; b.position.x=.1;
    group.add(...(reverse ? [b,a] : [a,b]));
    sm.addObject(group,null,false,false);
    await addModifier(a,'bevel',{width:.001,segments:2,cadSolid:true},{sceneManager:sm});
    const rounded = await faces(a);
    assert.ok(rounded > original);
    const restore = async writer => {
      const {bytes} = await writer.exportProjectPackage({download:false});
      const loaded = doc();
      assert.ok((await loaded.io.importProjectJSON(bytes)).success);
      const x=loaded.sm.rootContainer.getObjectByName(a.name), y=loaded.sm.rootContainer.getObjectByName(b.name);
      assert.equal(await faces(x),rounded);
      assert.equal(await faces(y),original,'unmodified sibling changed');
      assert.notEqual(x.geometry,y.geometry);
      return {...loaded,x,y};
    };
    const {sm:s,io:out,x,y}=await restore(io);
    assert.equal(x.userData.baseGeometry,y.geometry,'linked source survives WBS');
    const id = node => node.userData.dataBlockIds.mesh;
    await removeModifier(x,0,{sceneManager:s});
    assert.equal(x.geometry,y.geometry);
    s.undo();
    assert.notEqual(x.geometry,y.geometry);
    assert.equal(id(x),id(y));
    await bakeModifiers(x,0,{sceneManager:s});
    assert.notEqual(id(x),id(y));
    s.undo();
    assert.equal(x.userData.baseGeometry,y.geometry);
    assert.equal(id(x),id(y));
    s.redo();
    assert.notEqual(id(x),id(y));
    const baked=await restore(out);
    assert.notEqual(id(baked.x),id(baked.y));
  }
});

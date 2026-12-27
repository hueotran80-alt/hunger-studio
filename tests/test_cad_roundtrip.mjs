// Exercise the actual application exporter, Worker message handler and OCCT.
// Only the Worker transport is substituted when running in Node.
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import * as T from 'three';
import { StudioExporter } from '../js/exporters/export-import.js';
import { importStepToGeometry, terminateOcctWorker } from '../js/core/cad-occt-client.js';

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

// A symmetric round-trip alone cannot detect exporting and importing the wrong unit.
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

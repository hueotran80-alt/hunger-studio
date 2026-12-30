import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import { StudioExporter } from '../js/exporters/export-import.js';
import { SceneManager } from '../js/core/scene-manager.js';
import { createMaterialTransactionContext } from '../js/ui/inspector/material-transactions.js';
import { TimelineEngine } from '../js/animation/timeline-engine.js';
import { clipOwner } from '../js/animation/clip-selection.js';
import { shareableImage } from '../js/exporters/share-images.js';
import { deflateSync, crc32 } from 'node:zlib';
import { withFileReaderStub } from './track4/test_helpers.mjs';

test('public GLB passes through only plain images, never comments, metadata, alpha payloads or trailing data', async () => {
  const chunk = (tag, bytes) => {
    const b = Buffer.alloc(bytes.length+12);
    b.writeUInt32BE(bytes.length);
    b.write(tag,4);
    b.set(bytes,8);
    b.writeUInt32BE(crc32(b.subarray(4,-4)),b.length-4);
    return b;
  };
  const secret = Buffer.from('Comment\0not public');
  const png = (extras=[], trailer=[], type=2) => Buffer.concat([
    Buffer.from('89504e470d0a1a0a','hex'),
    chunk('IHDR',[0,0,0,1,0,0,0,1,8,type,0,0,0]), ...extras,
    chunk('IDAT',Buffer.concat([deflateSync(Buffer.from([0,120,80,44])), ...trailer])),
    chunk('IEND',[]),
  ]);
  const allow = b => shareableImage(b,'image/png',1,1);
  assert.ok(await allow(png()));
  const corrupt = png();
  corrupt[31] ^= 1;
  for (const bytes of [
    corrupt, png([chunk('tEXt',secret)]), png([chunk('eXIf',secret)]),
    png([], [secret]), png([],[],6), png().subarray(0,-1), Buffer.concat([png(),secret]),
  ]) assert.equal(await allow(bytes),false);
  assert.equal(await shareableImage(png(),'image/png',2,1),false);

  // Marker filter applied after a successful decode, not a JPEG decoder.
  const soi = Buffer.from([255,216]);
  const frame = Buffer.from('ffc0000b080001000101011100ffda0008010100003f0001ff00ffd9','hex');
  const jpeg = (...segments) => shareableImage(Buffer.concat([soi,...segments,frame]),'image/jpeg',1,1);
  assert.ok(await jpeg());
  for (const marker of [0xe1,0xe2,0xfe]) {
    assert.equal(await jpeg(Buffer.from([255,marker,0,secret.length+2]),secret),false);
  }
  assert.equal(await jpeg(frame,secret),false);
});

function project() {
  const scene = new THREE.Scene(), sm = new SceneManager(scene), timeline = new TimelineEngine();
  const exporter = new StudioExporter({ scene, camera: new THREE.PerspectiveCamera(), sceneManager: sm, timelineEngine: timeline });
  const warnings = [];
  exporter.showToast = (message, tone) => { if (tone === 'warn') warnings.push(message); };
  return { sm, exporter, timeline, warnings };
}

test('selected GLB documents stay flat on reimport without losing user groups or root transforms', async () => {
  await withFileReaderStub(async () => {
    const p = project();
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(),new THREE.MeshStandardMaterial());
    mesh.name = 'Part';
    let root = new THREE.Group().add(mesh);
    // A user's actual group must survive even if named like a generated one.
    root.name = 'AuxScene';
    const save = async object => {
      const { buffer } = await p.exporter.exportGLTF(object, { quiet:true, download:false, selectionSpace:'world' });
      return { buffer, doc: JSON.parse(new TextDecoder().decode(new Uint8Array(buffer,20,new DataView(buffer).getUint32(12,true)))) };
    };
    for (let i = 0; i < 4; i++) {
      const { buffer, doc } = await save(root);
      assert.equal(doc.nodes.length,2);
      assert.deepEqual(doc.nodes[0].children,[1]);
      assert.equal(doc.nodes[1].name,'Part');
      root = (await p.exporter.prepareGLTF(buffer)).root;
      assert.equal(root.userData._gltfDocument,true);
    }
    root.position.x = 3;
    const moved = (await p.exporter.prepareGLTF((await save(root)).buffer)).root;
    assert.equal(moved.getObjectByName('Part').getWorldPosition(new THREE.Vector3()).x,3);
    root.position.x = 0;
    const parent = new THREE.Group().add(root);
    parent.scale.set(2,1,1);
    const scaled = (await p.exporter.prepareGLTF((await save(root)).buffer)).root;
    assert.equal(scaled.getObjectByName('Part').getWorldScale(new THREE.Vector3()).x,2);
  });
});

const colorFields = ['color', 'specularColor', 'sheenColor', 'emissive', 'attenuationColor'];
const colors = m => colorFields.map(k => m[k].toArray());
function addPair(p) {
  const m = new THREE.MeshPhysicalMaterial({ sheen: 1, transmission: .13 });
  colorFields.forEach((key, i) => m[key].setRGB(.000123, .204567 + i / 13, i + .5234));
  const a = new THREE.Mesh(new THREE.BoxGeometry(), m);
  a.name = 'A';
  const b = a.clone();
  b.name = 'B';
  for (const obj of [a,b]) p.sm.addObject(obj, null, true, false);
  return [a,b];
}

test('shared, untextured HDR colors survive inspector undo, JSON and three WBS saves', async () => {
  let p = project();
  const [a] = addPair(p);
  const ref = colors(a.material);
  const tx = createMaterialTransactionContext({sceneManager:p.sm}, a, [a.material], 0, a.material);
  const snap = tx.captureMatState();
  a.material.color.setHex(0);
  tx.restoreMatState(snap);
  assert.deepEqual(colors(a.material), ref);
  for (let i = 0; i < 4; i++) {
    const archive = !i ? JSON.stringify(p.exporter.exportProjectData())
      : (await p.exporter.exportProjectPackage({ download:false })).bytes;
    p = project();
    const imported = await p.exporter.importProjectJSON(archive);
    assert.equal(imported.schema, 6);
    assert.deepEqual(p.warnings, []);
    const first = p.sm.rootContainer.getObjectByName('A');
    assert.equal(first.material, p.sm.rootContainer.getObjectByName('B').material);
    assert.deepEqual(colors(first.material), ref);
  }
});

test('invalid linear data fails before scene replacement, old numeric material fields still load', async () => {
  const p = project(), [live] = addPair(p);
  const data = p.exporter.exportProjectData();
  const def = data.sceneGraph.materials[0];
  for (const wrong of [{color: [1, 2, null]}, {constructor: [1, 2, 3]}, {specularColor: [1,2]}]) {
    def.studioLinearColors = wrong;
    await assert.rejects(p.exporter.importProjectJSON(JSON.stringify(data)), /linear material color/);
    assert.equal(p.sm.rootContainer.getObjectByName('A'), live);
  }
  delete def.studioLinearColors;
  await assert.rejects(p.exporter.importProjectJSON(JSON.stringify(data)), /linear material color/);
  assert.equal(p.sm.rootContainer.getObjectByName('A'), live);
  assert.deepEqual(p.warnings, []);
  data.meta.schemaVersion = 5;
  const result = await p.exporter.importProjectJSON(JSON.stringify(data));
  assert.equal(result.migratedFrom, 5);
  assert.equal(result.schema, 6);
  assert.match(result.warnings[0], /8-bit.*HDR/);
  assert.deepEqual(p.warnings, result.warnings);
  assert.equal(p.sm.rootContainer.getObjectByName('A').material.color.getHex(), def.color);
});

function animation(value, path = '.position') {
  return new THREE.AnimationClip('Same name', 2, [
    new THREE.VectorKeyframeTrack(path, [0,2], [0,0,0, value, 0,0]),
  ]);
}
test('select by owner and source id, preserve subframe, range, Once and detached clips after WBS', async () => {
  const p = project(), [a,b] = addPair(p);
  a.animations = [animation(10), animation(20), animation(30)];
  a.animations[1].tracks.push(animation(40, 'Orphan.position').tracks[0]);
  b.animations = a.animations.slice();
  const t = p.timeline;
  t.fps = 24;
  t.setFrameRange(3, 33);
  t.attachClip(a, a.animations[1], { loop:false, syncRange:false });
  t.attachClip(b, b.animations[2], { syncRange:false });
  t.seek(15.5);
  const before = [a.position.x,b.position.x];
  assert.ok(Math.abs(before[0] - 20 * 12.5 / 48) < 1e-6);
  const pkg = await p.exporter.exportProjectPackage({download:false});
  const q = project();
  await q.exporter.importProjectPackage(pkg.bytes);
  const a2 = q.sm.rootContainer.getObjectByName('A'), b2 = q.sm.rootContainer.getObjectByName('B');
  assert.deepEqual([a2.position.x,b2.position.x],before);
  assert.equal(a2.animations.length,3);
  assert.equal(q.timeline.clips.get(a2.uuid).sourceClip.uuid, a.animations[1].uuid);
  assert.equal(q.timeline.clips.get(b2.uuid).sourceClip.uuid, b.animations[2].uuid);
  assert.equal(q.timeline.clips.get(a2.uuid).action.loop, THREE.LoopOnce);
  assert.equal(q.timeline.clips.get(b2.uuid).action.loop, THREE.LoopRepeat);
  assert.deepEqual([q.timeline.currentFrame, q.timeline.fps, q.timeline.startFrame, q.timeline.endFrame], [15.5,24,3,33]);
  q.timeline.seek(27);
  assert.equal(a2.position.x,10);
  assert.equal(b2.position.x,15);
  q.timeline.detachClip(a2);
  const end = project();
  await end.exporter.importProjectJSON(JSON.stringify(q.exporter.exportProjectData()));
  assert.deepEqual([...end.timeline.clips.keys()], [b2.uuid]);
});

test('legacy WBS picks first playable, invalid explicit selection keeps live model, nested picks find owner', async () => {
  const p = project(), [a,b] = addPair(p);
  a.animations = [animation(9,'Gone.position'),animation(13),animation(48)];
  const child = new THREE.Object3D();
  a.add(child);
  assert.equal(clipOwner(child),a);
  const runtime = animation(28);
  p.timeline.attachClip(b,runtime);
  const data = p.exporter.exportProjectData();
  const def = data.sceneGraph.object.children.find(n=>n.uuid === a.uuid);
  def.studioClip = { uuid: runtime.uuid, loop:true };
  await assert.rejects(p.exporter.importProjectJSON(JSON.stringify(data)), /active animation clip/);
  assert.equal(p.sm.rootContainer.getObjectByName('A'),a);
  delete def.studioClip;
  await assert.rejects(p.exporter.importProjectJSON(JSON.stringify(data)), /active animation clip/);
  assert.equal(p.sm.rootContainer.getObjectByName('A'), a);
  data.meta.schemaVersion = 5;
  const q = project();
  const result = await q.exporter.importProjectJSON(JSON.stringify(data));
  assert.match(result.warnings[0], /first playable clip/);
  assert.deepEqual(q.warnings, result.warnings);
  assert.equal(q.timeline.clips.get(a.uuid).clip.uuid, a.animations[1].uuid);
  assert.equal(q.timeline.clips.get(b.uuid).clip.uuid, runtime.uuid);
});

test('changing clip after save and reopen restores the bind transform on untouched channels', async () => {
  const p=project(), [a]=addPair(p);
  a.position.set(11,12,13);
  a.animations=[animation(5),animation(7,'.scale')];
  p.timeline.attachClip(a,a.animations[0]);
  p.timeline.seek(p.timeline.startFrame+12);
  assert.notEqual(a.position.x,11);
  const q=project();
  await q.exporter.importProjectJSON(JSON.stringify(p.exporter.exportProjectData()));
  const b=q.sm.rootContainer.getObjectByName('A');
  assert.deepEqual(b.position.toArray(),a.position.toArray());
  q.timeline.attachClip(b,b.animations[1]);
  assert.deepEqual(b.position.toArray(),[11,12,13]);
  q.timeline.detachClip(b);
  assert.deepEqual(b.scale.toArray(),[1,1,1]);
});

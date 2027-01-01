import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import { StudioExporter } from '../js/exporters/export-import.js';
import { SceneManager } from '../js/core/scene-manager.js';
import { createMaterialTransactionContext } from '../js/ui/inspector/material-transactions.js';
import { prepareMapReplacement } from '../js/ui/inspector/material-maps.js';
import { stampBrep, cadSourceOf } from '../js/core/cad-source.js';
import { TimelineEngine } from '../js/animation/timeline-engine.js';
import { clipOwner } from '../js/animation/clip-selection.js';
import { studioExtrasPlugin } from '../js/core/gltf-extras.js';
import { projectSceneState } from '../js/exporters/project-validation.js';
import { computeGeometryTopology } from '../js/ui/viewport-stats.js';
import { shareableImage } from '../js/exporters/share-images.js';
import { deflateSync, crc32 } from 'node:zlib';
import { PNG } from 'pngjs';
import { dehydrateProjectBlobs, hydrateProjectBlobs } from '../js/core/project-migrator.js';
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

test('only generated draft PNGs are repacked and all RGBA bytes survive, including RGB under alpha', async () => {
  const width = 128, height = 64;
  const data = Buffer.from(Array.from({length:width*height*4},(_,i)=>i % 4 === 3 ? i % 7 * 40 : (i*17)%255));
  const bytes = PNG.sync.write({width,height,data}, {deflateLevel:0});
  const url = 'data:image/png;base64,' + bytes.toString('base64');
  const images = [{uuid:'imported',url},{uuid:'canvas',url}];
  const input = {sceneGraph:{images}};
  for (const canvasIds of [undefined, new Set(['canvas'])]) {
    const blobs = new Map();
    const {manifest} = await dehydrateProjectBlobs(input, async b => {
      const ref = 'file' + blobs.size;
      blobs.set(ref,b);
      return ref;
    }, {canvasIds});
    const restored = (await hydrateProjectBlobs(manifest, ref => blobs.get(ref))).data.sceneGraph.images;
    assert.equal(blobs.size,2);
    assert.equal(restored[0].url,url);
    if (canvasIds) assert.ok(restored[1].url.length < url.length);
    else assert.equal(restored[1].url,url);
    const packed = Buffer.from(restored[1].url.split(',')[1],'base64');
    assert.deepEqual(PNG.sync.read(packed).data,data);
    assert.equal(images[1].url,url);
  }
});

function project() {
  const scene = new THREE.Scene(), sm = new SceneManager(scene), timeline = new TimelineEngine();
  const exporter = new StudioExporter({ scene, camera: new THREE.PerspectiveCamera(), sceneManager: sm, timelineEngine: timeline });
  const warnings = [];
  exporter.showToast = (message, tone) => { if (tone === 'warn') warnings.push(message); };
  return { sm, exporter, timeline, warnings };
}

test('a GLB from live scatter keeps all transforms but does not become an empty editable group on WBS reload', async () => {
  await withFileReaderStub(async () => {
    const { InstancingSystem } = await import('../js/core/instancing-system.js');
    const p = project(), instances = new InstancingSystem();
    p.exporter._engine = { instancingSystem:instances };
    const g = new THREE.BoxGeometry();
    const matrices = [0,1,2].flatMap(i => new THREE.Matrix4().makeTranslation(i,2,0).toArray());
    const group = instances.createInstancedGroupFromSlots([{
      material:new THREE.MeshStandardMaterial(), lods:[g,g,g], lodTris:[12,12,12],
    }], matrices, { name:'Trees' });
    p.sm.addObject(group,null,true,true);
    const bad = p.exporter.exportProjectData();
    bad.scatterGroups[group.uuid].matrices = matrices.slice(16);
    await assert.rejects(p.exporter.importProjectJSON(bad), /incomplete scatter/);
    assert.ok(group.parent);
    const invalid = p.exporter.exportProjectData();
    const field = invalid.scatterGroups[group.uuid].matrices;
    const payload = Buffer.from(field.data,'base64');
    payload.writeFloatLE(NaN,0);
    field.data = payload.toString('base64');
    await assert.rejects(p.exporter.importProjectJSON(invalid), /scatter matrices/i);
    assert.ok(group.parent);

    const { buffer:glb } = await p.exporter.exportGLTF(null, {quiet:true,download:false});
    const q = project();
    const { root } = await q.exporter.prepareGLTF(glb);
    q.sm.addObject(root,null,true,true);
    const archive = await q.exporter.exportProjectPackage({download:false});
    const r = project();
    assert.ok((await r.exporter.importProjectPackage(archive.bytes)).success);
    const trees = r.sm.rootContainer.getObjectByName('Trees');
    assert.ok(trees && !trees.userData.isScatterGroup);
    assert.equal(trees.children.length,1);
    assert.equal(trees.children[0].count,3);
    assert.deepEqual([...trees.children[0].instanceMatrix.array],matrices);
    assert.doesNotMatch(new TextDecoder().decode(new Uint8Array(glb,20,new DataView(glb).getUint32(12,true))),/isScatterGroup|scatterLodTier|scatterSpec/);
  });
});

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

test('only a unique project reference can mark a child group as a glTF document', () => {
  const root = new THREE.Group(), user = new THREE.Group(), mesh = new THREE.Mesh();
  root.add(user, mesh);
  user.userData._gltfDocument = true;
  projectSceneState(root, {}, 6);
  assert.equal(user.userData._gltfDocument, undefined);
  for (const ids of [user.uuid, [mesh.uuid], [root.uuid], ['missing'], [user.uuid,user.uuid]]) {
    assert.throws(() => projectSceneState(root, {studioGltfDocuments:ids}, 6), /glTF document/);
  }
});

const colorFields = ['color', 'specularColor', 'sheenColor', 'emissive', 'attenuationColor'];
test('imported document survives WBS between GLB deliveries, ordinary user groups survive too', async () => {
  await withFileReaderStub(async () => {
    let p = project();
    const root = new THREE.Group(), model = new THREE.Group();
    root.userData._gltfDocument = true;
    model.name = 'AuxScene';
    model.add(new THREE.Mesh(new THREE.BoxGeometry(),new THREE.MeshStandardMaterial()));
    root.add(model);
    p.sm.addObject(root,null,true,false);
    for (let i=0;i<3;i++) {
      const pkg = await p.exporter.exportProjectPackage({download:false});
      const q = project();
      await q.exporter.importProjectPackage(pkg.bytes);
      const doc = q.sm.rootContainer.children[0];
      assert.equal(doc.userData._gltfDocument,true);
      assert.equal(doc.children[0].userData._gltfDocument,undefined);
      const {buffer} = await q.exporter.exportGLTF(doc,{quiet:true,download:false,selectionSpace:'world'});
      const data = JSON.parse(new TextDecoder().decode(new Uint8Array(buffer,20,new DataView(buffer).getUint32(12,true))));
      assert.equal(data.nodes.length,2);
      assert.equal(data.nodes[0].name,'AuxScene');
      assert.doesNotMatch(JSON.stringify(data),/_gltfDocument|studioGltfDocuments/);
      p=project();
      const next=(await p.exporter.prepareGLTF(buffer)).root;
      p.sm.addObject(next,null,true,false);
    }
  });
});

test('one glTF material stays linked across tangent variants unless shading requires a split', () => {
  const parser={associations:new Map()};
  const group=new THREE.Group(),m=new THREE.MeshStandardMaterial();
  for(const [index,normal,vertexColors] of [[0,false,false],[0,false,false],[1,false,false],[0,false,true],[2,true,false],[2,true,false]]) {
    const material=m.clone();
    parser.associations.set(material,{materials:index});
    material.vertexColors=vertexColors;
    if(normal)material.normalMap=new THREE.Texture();
    if(group.children.length%2)material.normalScale.y=-1;
    group.add(new THREE.Mesh(new THREE.BoxGeometry(),material));
  }
  studioExtrasPlugin(parser).afterRoot({scenes:[group]});
  const [a,b,c,d,e,f]=group.children.map(o=>o.material);
  assert.equal(a,b);
  assert.notEqual(a,c);
  assert.notEqual(a,d);
  assert.notEqual(e,f);
});

test('replacing an image keeps its actual origin, UV channel, transform and sampling', () => {
  const mesh = new THREE.Mesh(new THREE.BoxGeometry(),new THREE.MeshPhysicalMaterial());
  const mat = mesh.material;
  const next = (slot) => {
    const t = new THREE.Texture();
    prepareMapReplacement(t,mesh,mat,slot,2,3);
    return t;
  };
  assert.equal(next('diffuse').flipY,true);
  const root = new THREE.Group();
  root.userData._gltfDocument = true;
  root.add(mesh);
  assert.equal(next('diffuse').flipY,false);
  const base = mat.map = new THREE.Texture();
  base.channel = 1;
  base.flipY = false;
  base.wrapS = THREE.MirroredRepeatWrapping;
  base.repeat.set(3,2);
  base.offset.set(.2,.3);
  base.rotation = .4;
  base.matrixAutoUpdate = false;
  base.matrix.set(3,.1,.01, .45,4,.2, 0,0,1);
  const replacement = next('diffuse');
  assert.equal(replacement.flipY,false);
  assert.equal(replacement.channel,1);
  assert.equal(replacement.wrapS,base.wrapS);
  assert.deepEqual(replacement.repeat.toArray(),[3,2]);
  assert.notEqual(replacement.matrix,base.matrix);
  assert.equal(replacement.matrixAutoUpdate,false);
  assert.ok(replacement.matrix.equals(base.matrix));
  assert.equal(replacement.colorSpace,THREE.SRGBColorSpace);
  assert.equal(next('normal').channel,0);
  assert.equal(next('normal').flipY,false);
  mat.normalMap = new THREE.Texture();
  assert.equal(next('normal').flipY,true);
  assert.equal(next('normal').colorSpace,THREE.NoColorSpace);
});

test('new base color corrects a legacy upload only with matching independent texture evidence', () => {
  const mesh = new THREE.Mesh(new THREE.BoxGeometry(),new THREE.MeshStandardMaterial());
  const mat = mesh.material;
  const base = mat.map = new THREE.Texture();
  const replace = () => {
    const t = new THREE.Texture();
    prepareMapReplacement(t,mesh,mat,'diffuse',1,1);
    return t.flipY;
  };
  const pbr = () => {
    const t = new THREE.Texture({width:1,height:1});
    t.flipY = false;
    t.userData.mimeType = 'image/png';
    return t;
  };
  mat.roughnessMap = mat.metalnessMap = pbr();
  assert.equal(replace(),true,'one packed image is not independent confirmation');
  mat.normalMap = pbr();
  assert.equal(replace(),false);
  const normal = mat.normalMap.image;
  mat.normalMap.image = mat.roughnessMap.image;
  assert.equal(replace(),true,'different wrappers around the same image');
  mat.normalMap.image = normal;
  assert.equal(base.flipY,true,'no edit to the old texture or other consumers');
  mat.normalMap.channel = 1;
  assert.equal(replace(),true,'different UV set');
  mat.normalMap.channel = 0;
  mat.normalMap.offset.x = .25;
  assert.equal(replace(),true,'different transform');
  mat.normalMap.offset.x = 0;
  mat.normalMap.flipY = true;
  assert.equal(replace(),true,'conflicting directions');
  mat.normalMap.flipY = false;
  base.userData.studioExplicitFlipY = true;
  assert.equal(replace(),true,'respect manual orientation');
});

test('WBS keeps editable modifier CAD input distinct from its evaluated geometry', async () => {
  const p=project(), q=project();
  const mesh=new THREE.Mesh(new THREE.BoxGeometry(),new THREE.MeshStandardMaterial());
  const base=new THREE.BoxGeometry(.018,.033,.04);
  base.userData.occtBrep='opaque original';
  stampBrep(base);
  mesh.userData.baseGeometry=base;
  mesh.userData.modifierStack=[{type:'bevel',enabled:true,params:{cadSolid:true,width:.0005,segments:2}}];
  p.sm.addObject(mesh,null,true,false);
  await q.exporter.importProjectPackage((await p.exporter.exportProjectPackage({download:false})).bytes);
  const loaded=q.sm.rootContainer.children[0];
  assert.equal(loaded.geometry.userData.occtBrep,undefined);
  assert.equal(loaded.userData.baseGeometry.userData.occtBrep,'opaque original');
  assert.ok(cadSourceOf(loaded.userData.baseGeometry));
  loaded.userData.baseGeometry.attributes.position.setX(0,.011);
  assert.equal(cadSourceOf(loaded.userData.baseGeometry),null);
});

test('small non-degenerate features are counted at all model scales', () => {
  for (const scale of [1,1e-4,1e-6]) {
    assert.deepEqual(computeGeometryTopology(new THREE.BoxGeometry(scale,scale,scale)),{verts:8,edges:12,faces:6,tris:12});
  }
});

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
    assert.equal(imported.schema, 7);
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
  assert.equal(result.schema, 7);
  assert.match(result.warnings[0], /8-bit.*HDR/);
  assert.deepEqual(p.warnings, result.warnings);
  assert.equal(p.sm.rootContainer.getObjectByName('A').material.color.getHex(), def.color);
});

test('nested and hemisphere light RGB survives WBS without losing linear precision', async () => {
  const p = project(), g = new THREE.Group(), a = new THREE.PointLight(), b = new THREE.HemisphereLight();
  a.color.setRGB(.8, .9, 1);
  b.color.setRGB(1, .7, .4);
  b.groundColor.setRGB(.00013, 1.38, .6042);
  g.add(a,b);
  p.sm.addObject(g, null, true, false);
  const q = project();
  await q.exporter.importProjectPackage((await p.exporter.exportProjectPackage({ download:false })).bytes);
  const node = x => q.sm.rootContainer.getObjectByProperty('uuid',x.uuid);
  for (const src of [a,b]) assert.deepEqual(node(src).color,src.color);
  assert.deepEqual(node(b).groundColor,b.groundColor);
  const raw = p.exporter.exportProjectData(), live = node(a);
  const def = raw.sceneGraph.object.children[0].children[0];
  def.studioLinearColors = {color:[1,2,null]};
  await assert.rejects(q.exporter.importProjectJSON(JSON.stringify(raw)), /linear light color/);
  assert.equal(node(a),live);
  delete def.studioLinearColors;
  await assert.rejects(q.exporter.importProjectJSON(JSON.stringify(raw)), /Missing linear light color/);
  assert.equal(node(a),live);
  raw.meta.schemaVersion = 6;
  await q.exporter.importProjectJSON(JSON.stringify(raw));
  assert.match(q.warnings.at(-1), /lights.*8-bit/);
  assert.equal(node(a).color.getHex(),a.color.getHex());
});

function animation(value, path = '.position') {
  return new THREE.AnimationClip('Same name', 2, [
    new THREE.VectorKeyframeTrack(path, [0,2], [0,0,0, value, 0,0]),
  ]);
}
test('FPS and range edits update the visible clip immediately, even at the same frame', () => {
  const p=project(), [a]=addPair(p), t=p.timeline;
  t.setFPS(30);
  t.setFrameRange(0,250);
  t.attachClip(a,animation(48),{syncRange:false});
  t.seek(7);
  const action=t.clips.get(a.uuid).action;
  assert.ok(Math.abs(action.time-7/30)<1e-9);
  t.setFPS(24);
  assert.ok(Math.abs(action.time-7/24)<1e-9);
  t.setFrameRange(3,30);
  t.setLoop(false);
  assert.equal(t.currentFrame,7);
  assert.ok(Math.abs(a.position.x-4)<1e-6);
  t.setFrameRange(3,6);
  assert.equal(t.currentFrame,6);
  assert.ok(Math.abs(a.position.x-3)<1e-6);
  t.setFrameRange(8,30);
  assert.equal(t.currentFrame,8);
  assert.equal(action.time,0);
});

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

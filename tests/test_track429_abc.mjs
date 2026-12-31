/**
 * Track 4.2.9A–C: delayed imports, undoable replacement & resource ownership.
 * Run: node --import ./tests/three-resolve-hooks.mjs tests/test_track429_abc.mjs
 * Tests are serial: delay only the first real GLTFLoader invocation in each case.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import * as THREE from 'three';
import { GLTFExporter } from 'three/addons/exporters/GLTFExporter.js';
import { withFileReaderStub } from './track4/test_helpers.mjs';
import { makeGLB, fixture, names, cameraState, state, disposals, pauseDecode, changes } from './track4/gltf-import-fixture.mjs';

test('positive control: direct StudioExporter.importGLTF integrates a real animated GLB', async t => {
  const f = fixture(t);
  const model = await f.exp.importGLTF(makeGLB());
  assert.equal(model.name, 'Imported_GLTF');
  assert.equal(model.getObjectByName('Tip').geometry.getAttribute('position').count, 3);
  assert.equal(f.timeline.clips.get(model.uuid).clip.name, 'Walk');
  assert.equal(f.sm.activeObject, model);
  assert.equal(f.sm.undoStack.length, 1);
});

test('first imported sample is local, subframe-accurate and survives history without baking the rest pose', async t => {
  const { old, timeline, exp, sm } = fixture(t);
  const g = new THREE.PlaneGeometry();
  g.morphTargetsRelative = true;
  g.morphAttributes.position = [g.attributes.position.clone()];
  const mesh = new THREE.Mesh(g,new THREE.MeshStandardMaterial());
  mesh.name = 'Face';
  mesh.morphTargetInfluences[0] = .125;
  const scene = new THREE.Scene();
  scene.add(mesh);
  const clip = new THREE.AnimationClip('Talk',1,[
    new THREE.VectorKeyframeTrack('Face.position',[0,1],[2,0,0, 6,0,0]),
    new THREE.NumberKeyframeTrack('Face.morphTargetInfluences',[0,1],[.25,.75]),
  ]);
  const buffer = await withFileReaderStub(() => new GLTFExporter().parseAsync(scene,{binary:true,animations:[clip]}));
  timeline.fps = 30;
  timeline.setFrameRange(3,30);
  timeline.seek(10.5);
  old.position.set(33,44,55); // unsaved live edit on an unrelated keyframed object
  const model = await exp.importGLTF(buffer);
  const face = model.getObjectByName('Face');
  const check = (x,w) => {
    assert.equal(face.position.x,x);
    assert.equal(face.morphTargetInfluences[0],w);
  };
  assert.deepEqual(old.position.toArray(),[33,44,55]);
  check(3,.375);
  assert.equal(timeline.clips.get(model.uuid).action.time,.25);
  const bytes = (await exp.exportProjectPackage({download:false})).bytes;
  sm.undo();
  sm.redo();
  check(3,.375);
  timeline.seek(18);
  check(4,.5);
  timeline.seek(3);
  check(2,.25);
  const second = fixture(t);
  await second.exp.importProjectPackage(bytes);
  const loaded = second.sm.rootContainer.getObjectByName('Face');
  assert.equal(loaded.position.x,3);
  assert.equal(loaded.morphTargetInfluences[0],.375);
  second.timeline.detachClip(second.sm.rootContainer.getObjectByName(model.name));
  assert.equal(loaded.position.x,0);
  assert.equal(loaded.morphTargetInfluences[0],.125);
});
for (const before of [true, false]) {
  test('P0-01 timeout ' + (before ? 'before decode' : 'during decode') + ': no mutation or redo ghost', async t => {
    const f = fixture(t);
    const gate = pauseDecode(t, { before });
    const initial = state(f);
    const events = changes(f);
    const outcome = assert.rejects(f.load({ timeoutMs: 5 }), { code: 'E_TIMEOUT' });
    await gate.started;
    await outcome;
    const disposed = await gate.release();
    const late = state(f);
    f.sm.undo();
    f.sm.redo();
    assert.deepEqual({ late, afterReplay: names(f.sm.rootContainer.children), events },
      { late: initial, afterReplay: ['old'], events: [] });
    assert.deepEqual(disposed, [1, 1], 'uncommitted geometry and material must be disposed exactly once');
  });
}
test('P0-02 replacement restores old scene, selection and camera in a single Undo', async t => {
  const f = fixture(t);
  const before = state(f);
  const model = await f.load({ keepScene: false });
  assert.deepEqual(names(f.sm.rootContainer.children), [model.name]);
  assert.equal(f.sm.undoStack.length, 1);
  f.sm.undo();
  assert.deepEqual(state(f), { ...before, redo: 1 });
});
test('P0-02 scene A → B while loading: no stale object or selection restoration', async t => {
  const f = fixture(t);
  const gate = pauseDecode(t);
  const outcome = f.load().then(() => null, error => error);
  await gate.started;
  f.sm.clearScene();
  const b = new THREE.Group(); b.name = 'SceneB';
  f.sm.addObject(b, null, true, false);
  const expected = state(f);
  const events = changes(f);
  const disposed = await gate.release();
  const error = await outcome;
  assert.deepEqual(state(f), expected);
  assert.deepEqual(events, []);
  assert.ok(error, 'the caller must learn that this import is no longer current');
  assert.deepEqual(disposed, [1, 1]);
});
test('pre-aborted input leaves the initial scene untouched', async t => {
  const f = fixture(t);
  const before = state(f);
  const events = changes(f);
  await assert.rejects(f.load({ signal: AbortSignal.abort() }), { name: 'AbortError' });
  assert.deepEqual(state(f), before);
  assert.deepEqual(events, []);
});
test('AbortSignal while waiting for decoder: reject promptly, release work and remove listeners', async t => {
  const f = fixture(t);
  const ac = new AbortController();
  const gate = pauseDecode(t);
  const before = state(f);
  const events = changes(f);
  const aborted = assert.rejects(f.load({ signal: ac.signal, showSkeleton: true }), { name: 'AbortError' });
  await gate.started;
  ac.abort();
  await aborted;
  const counts = await gate.release();
  assert.deepEqual(state(f), before);
  assert.deepEqual(events, []);
  assert.deepEqual(counts, [1, 1]);
  assert.equal(getEventListeners(ac.signal, 'abort').length, 0);
});
test('A times out, B commits, A completes: no mutation of B or its undo/redo chain', async t => {
  const f = fixture(t);
  const gate = pauseDecode(t);
  const ac = new AbortController();
  const timeout = assert.rejects(f.load({ timeoutMs: 5, signal: ac.signal }), { code: 'E_TIMEOUT' });
  await gate.started;
  await timeout;
  const b = await f.load({ showSkeleton: true, x: 3 });
  const committed = state(f);
  const events = changes(f);
  const counts = await gate.release();
  assert.deepEqual(state(f), committed);
  assert.deepEqual(events, []);
  assert.deepEqual(counts, [1, 1]);
  assert.equal(getEventListeners(ac.signal, 'abort').length, 0);
  f.sm.undo();
  assert.deepEqual(names(f.sm.rootContainer.children), ['old']);
  f.sm.redo();
  assert.deepEqual(state(f), committed);
  assert.equal(b.position.x, 3);
});
test('keepScene preserves active object, camera, tracks and listener count', async t => {
  const f = fixture(t);
  const before = state(f);
  const ac = new AbortController();
  const model = await f.load({ x: 2, y: -1, z: 3, signal: ac.signal });
  assert.deepEqual(model.position.toArray(), [2, -1, 3]);
  assert.deepEqual(names(f.sm.rootContainer.children), ['old', model.name]);
  assert.equal(f.sm.activeObject, f.old);
  assert.deepEqual(state(f).selected, before.selected);
  assert.deepEqual(cameraState(f), before.camera);
  assert.deepEqual(state(f).timeline, before.timeline);
  assert.equal(getEventListeners(ac.signal, 'abort').length, 0);
});
test('positional loadHumanWithAnimation with clearScene:false is additive and plays the clip', async t => {
  const f = fixture(t);
  const model = await f.studio.loadHumanWithAnimation('Walk', false, { clearScene: false, url: makeGLB() });
  assert.deepEqual(names(f.sm.rootContainer.children), ['old', model.name]);
  assert.equal(f.sm.activeObject, f.old);
  assert.equal(f.studio._currentAction.getClip().name, 'Walk');
  assert.equal(f.studio._characterMixerRoot, model);
  assert.equal(state(f).helpers.length, 0);
});
test('keepScene must not reinstate a selection deleted by the user during decode', async t => {
  const f = fixture(t);
  const gate = pauseDecode(t);
  const pending = f.load();
  await gate.started;
  f.sm.removeObject(f.old, false);
  const edit = new THREE.Group(); edit.name = 'edited';
  f.sm.addObject(edit);
  await gate.release();
  const model = await pending;
  assert.deepEqual(names(f.sm.rootContainer.children), ['edited', model.name]);
  assert.equal(f.sm.activeObject?.uuid, edit.uuid);
  assert.deepEqual([...f.sm.selectedObjects].map(o => o.uuid), [edit.uuid]);
  f.sm.undo();
  assert.equal(f.sm.activeObject?.uuid, edit.uuid);
  assert.deepEqual(names(f.sm.rootContainer.children), ['edited']);
});
test('epoch change alone invalidates a pending replacement before it can delete anything', async t => {
  const f = fixture(t);
  const gate = pauseDecode(t);
  const outcome = f.load({ keepScene: false }).then(() => null, error => error);
  await gate.started;
  f.sm._sceneEpoch = (f.sm._sceneEpoch || 1) + 1;
  const expected = state(f);
  const events = changes(f);
  const disposed = await gate.release();
  const error = await outcome;
  assert.deepEqual(state(f), expected);
  assert.deepEqual(events, []);
  assert.ok(error);
  assert.deepEqual(disposed, [1, 1]);
});
test('10 Undo/Redo cycles: hierarchy, transforms, selection, clip, mixer and helper stay coherent', async t => {
  const f = fixture(t);
  const { old, sm, timeline, studio } = f;
  const child = new THREE.Mesh(new THREE.SphereGeometry(), new THREE.MeshBasicMaterial());
  child.name = 'child';
  child.position.set(2, -2, 0); child.rotation.set(0.1, 0.3, 0.7); child.scale.set(2, 2, 3);
  child.updateMatrix();
  const transform = child.matrix.toArray();
  const geo = child.geometry, mat = child.material, counts = disposals(geo, mat);
  sm.addObject(child, old, false, false);
  sm.setSelection([old, child]);
  timeline.insertKeyframe(child, 17);
  const before = state(f);
  const model = await f.load({ keepScene: false, showSkeleton: true, x: 1 });
  const after = state(f);
  assert.equal(after.undo, 1);
  assert.deepEqual(after.roots, [model.name]);
  assert.deepEqual(after.objects, [model.uuid]);
  assert.deepEqual(after.clips, [model.uuid]);
  assert.equal(after.mixer, model.uuid);
  assert.equal(after.helpers.length, 1);
  assert.deepEqual(after.timeline, [0, 250]);
  for (let i = 0; i < 10; ++i) {
    sm.undo();
    assert.deepEqual(state(f), { ...before, redo: 1 });
    assert.equal(child.parent?.uuid, old.uuid);
    assert.deepEqual(names(old.children), ['child']);
    child.updateMatrix();
    assert.deepEqual(child.matrix.toArray(), transform);
    assert.ok(child.geometry === geo && child.material === mat);
    assert.equal(timeline.tracks.get(child.uuid).keyframes[0].frame, 17);
    assert.ok(!studio._currentAction && !studio._characterMixer && !studio._currentSkeletonHelper);
    sm.redo();
    assert.deepEqual(state(f), after);
    assert.equal(studio._currentAction.getClip().name, 'Walk');
    assert.equal(studio._currentSkeletonHelper.root.uuid, model.uuid);
    assert.deepEqual(model.position.toArray(), [1, 0, 0]);
    assert.deepEqual(counts, [0, 0], 'history still owns nested resources');
  }
});
for (const phase of ['addObject', 'playCharacterAnimation']) {
  test('commit failure after ' + phase + ': restore previous state and redo branch', async t => {
    const f = fixture(t);
    const marker = new THREE.Group();
    marker.name = 'undone'; f.sm.addObject(marker);
    f.sm.undo();
    f.sm.setSelection([f.old]);
    const before = state(f);
    const oldCounts = disposals(f.old.geometry, f.old.material);
    const owner = phase === 'addObject' ? f.sm : f.studio;
    const original = owner[phase];
    let counts;
    t.mock.method(owner, phase, function (model, ...rest) {
      const result = original.call(this, model, ...rest);
      const tip = model.getObjectByName('Tip');
      if (!tip || counts) return result;
      counts = disposals(tip.geometry, tip.material);
      throw new Error('injected commit failure');
    });
    await assert.rejects(f.load({ keepScene: false, showSkeleton: true }), /injected commit failure/);
    assert.deepEqual(state(f), before);
    assert.deepEqual(counts, [1, 1]);
    assert.deepEqual(oldCounts, [0, 0]);
    f.sm.redo();
    assert.deepEqual(names(f.sm.rootContainer.children), ['old', 'undone']);
  });
}
test('evict replacement: release only the resources no longer shared by live objects', async t => {
  const f = fixture(t);
  const { sm, old } = f; old.material.map = new THREE.Texture();
  const counts = disposals(old.geometry, old.material, old.material.map);
  sm.maxHistory = 1;
  const model = await f.load({ keepScene: false });
  assert.deepEqual(counts, [0, 0, 0], 'undo still owns old');
  const tip = model.getObjectByName('Tip');
  const liveCounts = disposals(tip.geometry, tip.material);
  const borrower = new THREE.Mesh(new THREE.BoxGeometry(), old.material);
  sm.addObject(borrower); // evict the replacement
  assert.deepEqual(counts, [1, 0, 0]);
  assert.deepEqual(liveCounts, [0, 0]);
  sm.removeObject(borrower, false, false);
  sm.clearHistory(); // release the final owner
  assert.deepEqual(counts, [1, 1, 1]);
  assert.deepEqual(liveCounts, [0, 0]);
});
test('dropping the redo branch releases the detached imported mesh and helper once', async t => {
  const f = fixture(t);
  const model = await f.load({ keepScene: false, showSkeleton: true });
  const tip = model.getObjectByName('Tip');
  const helper = f.studio._currentSkeletonHelper;
  const counts = disposals(tip.geometry, tip.material, helper.geometry, helper.material);
  f.sm.undo();
  assert.deepEqual(counts, [0, 0, 0, 0]);
  f.sm.addObject(new THREE.Group());
  assert.deepEqual(counts, [1, 1, 1, 1]);
  assert.equal(f.sm.redoStack.length, 0);
  assert.deepEqual(state(f).clips, []);
  assert.deepEqual(state(f).helpers, []);
  assert.ok(!f.studio._characterMixerRoot);
});
test('a winning replacement invalidates an older in-flight additive import', async t => {
  const f = fixture(t);
  const gate = pauseDecode(t);
  const outcome = f.load().then(() => null, error => error);
  await gate.started;
  await f.load({ keepScene: false, x: 9 });
  const expected = state(f);
  const events = changes(f);
  const disposed = await gate.release();
  const error = await outcome;
  assert.deepEqual(state(f), expected);
  assert.deepEqual(events, []);
  assert.ok(error);
  assert.deepEqual(disposed, [1, 1]);
});
test('a separate live material can still own the old texture after history eviction', async t => {
  const f = fixture(t);
  const { sm, old } = f; old.material.map = new THREE.Texture();
  const counts = disposals(old.material, old.material.map);
  await f.load({ keepScene: false });
  const mat = new THREE.MeshBasicMaterial({ map: old.material.map });
  const other = new THREE.Mesh(new THREE.BoxGeometry(), mat);
  sm.addObject(other, null, false, false);
  sm.clearHistory();
  assert.deepEqual(counts, [1, 0]);
  sm.removeObject(other, false, true);
  assert.deepEqual(counts, [1, 1]);
});
test('late aborted Blob load revokes its actual object URL and never integrates', async t => {
  // Node 24 has fetch and Blob URLs but not the progress event used by Three's FileLoader.
  if (typeof globalThis.ProgressEvent === 'undefined') {
    globalThis.ProgressEvent = class ProgressEvent extends Event {
      constructor(type, properties) { super(type); Object.assign(this, properties); }
    };
    t.after(() => { delete globalThis.ProgressEvent; });
  }
  const f = fixture(t);
  const gate = pauseDecode(t, { method: 'loadAsync' });
  const ac = new AbortController();
  const expected = state(f);
  const created = t.mock.method(URL, 'createObjectURL'), revoked = t.mock.method(URL, 'revokeObjectURL');
  const blob = new Blob([makeGLB()], { type: 'model/gltf-binary' });
  const outcome = assert.rejects(f.load({ url: blob, signal: ac.signal }), { name: 'AbortError' });
  await gate.started;
  ac.abort();
  await outcome;
  const disposed = await gate.release();
  assert.equal(created.mock.callCount(), 1);
  assert.deepEqual(revoked.mock.calls.map(c => c.arguments[0]), [created.mock.calls[0].result]);
  assert.deepEqual(state(f), expected);
  assert.deepEqual(disposed, [1, 1]);
});
test('redo eviction disposal failure cannot reject or corrupt a published replacement', async t => {
  const f = fixture(t), gate = pauseDecode(t);
  const undone = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial());
  f.sm.addObject(undone);
  f.sm.undo(); f.sm.setSelection([f.old]);
  let attempts = 0;
  undone.geometry.addEventListener('dispose', () => { attempts++; throw new Error('dispose listener fails'); });
  const [model, counts] = await Promise.all([
    f.load({ keepScene: false, showSkeleton: true }), gate.started.then(() => gate.release()),
  ]);
  const committed = state(f);
  assert.deepEqual([attempts, committed.undo, committed.redo, committed.roots], [1, 1, 0, [model.name]]);
  f.sm.undo();
  assert.deepEqual([names(f.sm.rootContainer.children), f.sm.activeObject?.uuid], [['old'], f.old.uuid]);
  f.sm.redo();
  assert.deepEqual(state(f), committed);
  assert.deepEqual(counts, [0, 0]);
});


test('reentrant clear on objectAdded supersedes replacement without restoring the old scene', async t => {
  const f = fixture(t), { sm, old } = f;
  const counts = disposals(old.geometry, old.material);
  const b = new THREE.Group(); b.name = 'SceneB';
  const off = sm.on('objectAdded', () => {
    off();
    sm.clearScene();
    sm.addObject(b, null, true, false);
  });
  await assert.rejects(f.load({ keepScene: false, showSkeleton: true }), { code: 'E_CANCELLED' });
  const after = state(f);
  assert.deepEqual([after.roots, after.objects, after.undo, after.redo], [['SceneB'], [b.uuid], 0, 0]);
  assert.ok(!after.active || after.active === b.uuid, 'no detached active object');
  assert.ok(after.selected.length <= 1 && after.selected.every(uuid => uuid === b.uuid));
  assert.deepEqual([after.clips, after.helpers, after.mixer], [[], [], undefined]);
  assert.deepEqual(counts, [1, 1], 'detached old resources released after supersession');
});

test('evicting a parked mixer cannot reset an edited live pose', async t => {
  const f = fixture(t), { sm, studio } = f;
  sm.maxHistory = 1;
  const a = await f.load();
  const tip = a.getObjectByName('Tip');
  studio._characterMixer.update(0.5);
  assert.ok(tip.position.x > 0, 'A mixer genuinely advanced');
  const b = await f.load(); tip.position.x = 44;
  sm.addObject(new THREE.Group());
  assert.ok(a.parent === sm.rootContainer && b.parent === sm.rootContainer);
  assert.equal(sm.undoStack.length, 1);
  assert.equal(tip.position.x, 44);
});

test('reentrant Undo cannot retain an action or timeline keyed to cleared Scene A', async t => {
  const f = fixture(t), { sm, old, timeline } = f;
  const movement = new THREE.VectorKeyframeTrack('.position', [0, 1], [0, 0, 0, 2, 0, 0]);
  timeline.attachClip(old, new THREE.AnimationClip('OldActive', 1, [movement]));
  await f.load({ keepScene: false });
  const b = new THREE.Group(); b.name = 'SceneB'; let captured;
  const off = sm.on('selectionChanged', ({ active }) => {
    if (active !== old) return;
    off(); captured = timeline.clips.get(old.uuid)?.action;
    sm.clearScene(); sm.addObject(b, null, true, false);
  });
  sm.undo(); const after = state(f);
  assert.deepEqual([after.roots, after.objects, after.selected, after.active, after.undo, after.redo],
    [['SceneB'], [b.uuid], [b.uuid], b.uuid, 0, 0]);
  assert.ok(captured, 'the restored action must be present at the clearing callback');
  assert.deepEqual([timeline.tracks.has(old.uuid), timeline.clips.has(old.uuid), captured.isRunning()],
    [false, false, false], 'superseded timeline keys, clip and running action must all be removed');
});

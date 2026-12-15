/**
 * Track 4.2.9C.1: conflict semantics and retained-resource budgets.
 * Run: node --import ./tests/three-resolve-hooks.mjs tests/test_track429_c1.mjs
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import { AddObjectCommand } from '../js/core/scene-manager.js';
import { SculptRemeshCommand } from '../js/core/sculpt-mode.js';
import { UnifiedHistoryBus, computeCommandBytes } from '../js/core/history-bus.js';
import { fixture, makeGLB, names, state, disposals, pauseDecode, changes } from './track4/gltf-import-fixture.mjs';

const settle = promise => promise.then(model => ({ model }), error => ({ error }));
async function hold(t, f, options) {
  const gate = pauseDecode(t);
  const settled = settle(f.load(options));
  await gate.started;
  return { gate, settled };
}
function addGroup(sm, name) {
  const group = new THREE.Group();
  group.name = name;
  return sm.addObject(group);
}
function snapshot(f) {
  const { sm, timeline } = f;
  return {
    ...state(f),
    undoEntries: [...sm.undoStack],
    redoEntries: [...sm.redoStack],
    tracks: Array.from(timeline.tracks.values(), track => ({
      name: track.name,
      keys: track.keyframes.map(key => ({ frame: key.frame, values: { ...key.position } })),
    })),
  };
}

async function expectNoPublish(f, pending, code) {
  const expected = snapshot(f);
  const events = changes(f);
  const disposed = await pending.gate.release();
  const { error } = await pending.settled;
  assert.equal(error?.code, code);
  assert.deepEqual(snapshot(f), expected);
  assert.deepEqual(events, []);
  assert.deepEqual(disposed, [1, 1], 'staged geometry/material must be released once');
}

for (const [label, add] of [
  ['Rapid additive', f => f.load()],
  ['direct StudioExporter additive', f => f.exp.importGLTF(makeGLB())],
]) {
  test('older destructive import conflicts after ' + label + ' publishes first', async t => {
    const f = fixture(t);
    const older = await hold(t, f, { keepScene: false });
    const winner = await add(f);
    assert.deepEqual(names(f.sm.rootContainer.children), ['old', winner.name]);
    assert.ok(f.timeline.clips.has(winner.uuid));
    await expectNoPublish(f, older, 'E_TX_CONFLICT');
    assert.equal(winner.parent, f.sm.rootContainer);
  });
}

test('older replacement may publish before a younger additive; only its own scene survives', async t => {
  const f = fixture(t);
  const older = await hold(t, f, { keepScene: false, x: 5 });
  const younger = await hold(t, f, { keepScene: true, x: 9 });
  await older.gate.release();
  const { model } = await older.settled;
  assert.equal(model?.position.x, 5);
  assert.deepEqual(names(f.sm.rootContainer.children), [model.name]);
  await expectNoPublish(f, younger, 'E_CANCELLED');
});

for (const first of [0, 1]) {
  test('two overlapping replacements: whichever commits first wins (' + (first + 1) + ')', async t => {
    const f = fixture(t);
    const pending = [
      await hold(t, f, { keepScene: false, x: 10 }),
      await hold(t, f, { keepScene: false, x: 20 }),
    ];
    await pending[first].gate.release();
    const { model } = await pending[first].settled;
    assert.equal(model?.position.x, 10 * (first + 1));
    assert.deepEqual(names(f.sm.rootContainer.children), [model.name]);
    // Replacing the entire scene also invalidates the loading operation's scene epoch.
    await expectNoPublish(f, pending[1 - first], 'E_CANCELLED');
    f.sm.undo();
    assert.deepEqual(names(f.sm.rootContainer.children), ['old']);
  });
}

test('same-scene UI rename and selection survive a delayed replacement', async t => {
  const f = fixture(t);
  const other = addGroup(f.sm, 'selected');
  const pending = await hold(t, f, { keepScene: false });
  f.sm.renameObject(f.old, 'Edited');
  f.sm.setSelection([f.old, other]);
  assert.equal(f.old.name, 'Edited');
  await expectNoPublish(f, pending, 'E_TX_CONFLICT');
  assert.equal(f.sm.activeObject, other);
});

test('a newly written timeline key survives a delayed replacement without other scene edits', async t => {
  const f = fixture(t);
  const pending = await hold(t, f, { keepScene: false });
  f.timeline.insertKeyframe(f.old, 37, ['position']);
  await expectNoPublish(f, pending, 'E_TX_CONFLICT');
  assert.ok(f.timeline.tracks.get(f.old.uuid).keyframes.some(key => key.frame === 37));
});

for (const action of ['undo', 'redo']) {
  test('same-scene ' + action + ' wins over an outstanding replacement', async t => {
    const f = fixture(t);
    const other = addGroup(f.sm, 'history-item');
    f.sm.setSelection([f.old]);
    if (action === 'redo') f.sm.undo();
    const pending = await hold(t, f, { keepScene: false });
    f.sm[action]();
    f.sm.setSelection([f.old]);
    const shouldAttach = action === 'redo';
    assert.equal(other.parent === f.sm.rootContainer, shouldAttach);
    await expectNoPublish(f, pending, 'E_TX_CONFLICT');
    if (shouldAttach) assert.equal(f.sm.undoStack.length, 1);
    else assert.equal(f.sm.redoStack.length, 1);
  });
}

test('non-destructive import can still publish after an ordinary history edit', async t => {
  const f = fixture(t);
  const pending = await hold(t, f, { keepScene: true });
  const edit = addGroup(f.sm, 'user edit');
  await pending.gate.release();
  const { model } = await pending.settled;
  assert.deepEqual(f.sm.rootContainer.children, [f.old, edit, model]);
  assert.equal(f.sm.activeObject, edit);
  assert.equal(f.sm.undoStack.length, 2);
});

test('AbortSignal remains cancellation even if the intended replacement is also stale', async t => {
  const f = fixture(t);
  const ac = new AbortController();
  const pending = await hold(t, f, { keepScene: false, signal: ac.signal });
  addGroup(f.sm, 'new edit');
  ac.abort();
  await expectNoPublish(f, pending, 'E_CANCELLED');
});

test('new scene invalidation remains cancellation, never rollback into the new scene', async t => {
  const f = fixture(t);
  const pending = await hold(t, f, { keepScene: false });
  f.sm.clearScene();
  addGroup(f.sm, 'Scene B');
  await expectNoPublish(f, pending, 'E_CANCELLED');
});

const observeMesh = mesh => disposals(mesh.geometry, mesh.material);
test('repeated replacements obey byte limit and release only evicted generations', async t => {
  const f = fixture(t), { sm } = f;
  sm.maxHistoryBytes = 1; // The production contract always keeps newest command alone.
  const generations = [{ root: f.old, counts: observeMesh(f.old) }];
  for (let i = 0; i < 4; i++) {
    const root = await f.load({ keepScene: false, x: i });
    generations.push({ root, counts: observeMesh(root.getObjectByName('Tip')) });
  }
  assert.equal(sm.undoStack.length, 1, 'each retained replacement must have a real byte cost');
  assert.ok(computeCommandBytes(sm.undoStack[0]) >= 72, 'at least the two retained mesh positions');
  const [a, b, c, previous, newest] = generations;
  assert.deepEqual(generations.map(item => item.counts), [[1, 1], [1, 1], [1, 1], [0, 0], [0, 0]]);
  assert.ok([a, b, c].every(item => !item.root.parent));
  sm.undo();
  assert.equal(previous.root.parent, sm.rootContainer);
  assert.equal(newest.root.parent, null);
  sm.redo();
  assert.equal(newest.root.parent, sm.rootContainer);
  assert.equal(previous.root.parent, null);
  sm.clearHistory();
  assert.deepEqual(generations.map(item => item.counts), [[1, 1], [1, 1], [1, 1], [1, 1], [0, 0]]);
});

test('retained mesh/texture sizes are content-sensitive and shared resources counted once', async t => {
  // Distinguish shared versus separate resources with equal dimensions and identical topology.
  const results = [];
  for (const shared of [true, false]) {
    const f = fixture(t);
    const texture = new THREE.DataTexture(new Uint8Array(32 * 32 * 4), 32, 32);
    f.old.material.map = texture;
    const geometry = shared ? f.old.geometry : f.old.geometry.clone();
    const material = shared ? f.old.material : f.old.material.clone();
    if (!shared) material.map = new THREE.DataTexture(new Uint8Array(32 * 32 * 4), 32, 32);
    const borrower = new THREE.Mesh(geometry, material);
    f.sm.addObject(borrower, f.old, false, false);
    const oldCounts = disposals(f.old.geometry, f.old.material, texture);
    await f.load({ keepScene: false });
    const record = f.sm.undoStack.at(-1);
    const bytes = computeCommandBytes(record);
    const positionBytes = f.old.geometry.attributes.position.array.byteLength;
    assert.ok(bytes >= positionBytes + texture.image.data.byteLength, 'counts real geometry/texture data');
    results.push({ bytes, positionBytes });
    assert.deepEqual(oldCounts, [0, 0, 0]);
    f.sm.undo();
    assert.equal(borrower.parent, f.old);
    f.sm.redo();
    f.sm.clearHistory();
    assert.deepEqual(oldCounts, [1, 1, 1]);
  }
  assert.ok(results[1].bytes - results[0].bytes >= results[0].positionBytes + 4096,
    'adding independent storage must cost more than adding another reference to shared data');
});

for (const clearViaBus of [false, true]) {
  test('a reentrant ' + (clearViaBus ? 'HistoryBus' : 'SceneManager') + ' history clear cannot destroy the new Undo state', async t => {
    const f = fixture(t), { sm } = f;
    const bus = clearViaBus ? new UnifiedHistoryBus(sm) : null;
    if (bus) t.after(() => bus.dispose());
    // Fixture starts with old in the scene but outside history. Give its existing node
    // a genuine AddObjectCommand so the clear attempts to dispose it via history.
    sm.recordExecutedCommand(new AddObjectCommand(sm, f.old, sm.rootContainer));
    const counts = observeMesh(f.old);
    let attempted = false;
    const off = sm.on('objectAdded', ({ object }) => {
      if (!object.getObjectByName('Tip')) return;
      off();
      attempted = true;
      if (bus) bus.clearHistory();
      else sm.clearHistory();
    });
    const model = await f.load({ keepScene: false });
    assert.ok(attempted, 'the clear must have been called from placement notification');
    assert.deepEqual(sm.rootContainer.children, [model]);
    assert.equal(f.old.parent, null);
    assert.deepEqual(counts, [0, 0], 'staged old geometry/material retained by the published command');
    sm.undo();
    assert.deepEqual(sm.rootContainer.children, [f.old]);
    assert.equal(sm.activeObject, f.old);
    assert.deepEqual(counts, [0, 0]);
    sm.redo();
    assert.deepEqual(sm.rootContainer.children, [model]);
  });
}

test('A→B→C byte budget charges B’s shared middle-generation payload once across both commands', async t => {
  const trace = async (edge, cap = undefined) => {
    const f = fixture(t), { sm } = f;
    const bus = new UnifiedHistoryBus(sm);
    t.after(() => bus.dispose());
    const pixels = new Uint8Array(edge * edge * 4);
    const texture = new THREE.DataTexture(pixels, edge, edge);
    const count = disposals(texture);
    const unlisten = sm.on('objectAdded', ({ object }) => {
      const tip = object.getObjectByName('Tip');
      if (!tip) return;
      unlisten();
      tip.material.map = texture;
    });
    const b = await f.load({ keepScene: false });
    if (cap !== undefined) sm.maxHistoryBytes = cap;
    const c = await f.load({ keepScene: false });
    const stats = bus.getMemoryStats();
    return { sm, b, c, count, bytes: stats.usedBytes, payloadBytes: pixels.byteLength };
  };
  const small = await trace(4);
  const large = await trace(32);
  const expectedUnion = small.bytes + large.payloadBytes - small.payloadBytes;
  assert.equal(large.bytes, expectedUnion, 'B is both incoming then displaced, but retains only one texture buffer');
  const bounded = await trace(32, expectedUnion);
  assert.equal(bounded.bytes, expectedUnion);
  assert.equal(bounded.sm.undoStack.length, 2, 'both commands fit the exact distinct-resource budget');
  assert.deepEqual(bounded.count, [0], 'B is still retained by history');
  bounded.sm.undo();
  assert.deepEqual(bounded.sm.rootContainer.children, [bounded.b]);
  assert.deepEqual(bounded.count, [0]);
  bounded.sm.redo();
  assert.deepEqual(bounded.sm.rootContainer.children, [bounded.c]);
  bounded.sm.clearHistory();
  assert.deepEqual(bounded.count, [1], 'last history owner releases B exactly once');
});

test('discarding a detached material cannot dispose a texture still used as scene.background', async t => {
  const f = fixture(t);
  const texture = new THREE.DataTexture(new Uint8Array(16), 2, 2);
  const counts = disposals(f.old.material, texture);
  f.scene.background = texture;
  f.old.material.map = texture;
  await f.load({ keepScene: false });
  f.sm.clearHistory();
  assert.equal(f.scene.background, texture);
  assert.deepEqual(counts, [1, 0], 'eviction releases the old material, not the live scene texture');
  f.scene.background = null;
  texture.dispose();
});

test('a direct Rapid material edit invalidates an older replacement without changing shared ownership', async t => {
  const f = fixture(t);
  const shared = f.old.material;
  const borrower = new THREE.Mesh(new THREE.BoxGeometry(), shared);
  borrower.name = 'material borrower';
  f.sm.addObject(borrower, null, false);
  const initialHex = shared.color.getHex();
  const pending = await hold(t, f, { keepScene: false });
  assert.equal(f.studio.setColor(f.old, 0x990022), f.old);
  const edited = f.old.material;
  const counts = disposals(edited, shared);
  assert.notEqual(edited, shared);
  assert.equal(edited.color.getHex(), 0x990022);
  assert.equal(borrower.material, shared);
  await expectNoPublish(f, pending, 'E_TX_CONFLICT');
  assert.equal(f.old.material, edited);
  assert.equal(edited.color.getHex(), 0x990022);
  assert.equal(borrower.material, shared);
  assert.equal(shared.color.getHex(), initialHex);
  assert.deepEqual(counts, [0, 0]);
});

for (const edit of ['visibility', 'membership']) {
  test('a CollectionManager ' + edit + ' edit wins over delayed replacement', async t => {
    const f = fixture(t), collections = f.sm.collectionManager;
    const destination = collections.createCollection('Destination');
    if (edit === 'visibility') collections.moveObjectToCollection(f.old, destination.id);
    const pending = await hold(t, f, { keepScene: false });
    if (edit === 'visibility') collections.setCollectionVisibility(destination.id, false);
    else collections.moveObjectToCollection(f.old, destination.id);
    assert.ok(destination.objectUuids.has(f.old.uuid));
    assert.equal(f.old.visible, edit !== 'visibility');
    await expectNoPublish(f, pending, 'E_TX_CONFLICT');
    assert.equal(collections.getObjectCollectionId(f.old), destination.id);
    assert.equal(f.old.visible, edit !== 'visibility');
  });
}

for (const method of ['select', 'setSelection']) {
  test(method + ' of the unchanged active object does not falsely invalidate replacement', async t => {
    const f = fixture(t);
    const pending = await hold(t, f, { keepScene: false });
    if (method === 'select') f.sm.select(f.old);
    else f.sm.setSelection([f.old], f.old);
    assert.deepEqual(f.sm.getSelectedObjects(), [f.old]);
    assert.equal(f.sm.getActiveObject(), f.old);
    await pending.gate.release();
    const { model, error } = await pending.settled;
    assert.ifError(error);
    assert.deepEqual(f.sm.rootContainer.children, [model]);
    assert.equal(f.sm.undoStack.length, 1);
    f.sm.undo();
    assert.deepEqual(f.sm.rootContainer.children, [f.old]);
    assert.equal(f.sm.getActiveObject(), f.old);
  });
}

test('passive TimelineEngine playback evaluating object transforms does not falsely conflict', async t => {
  const f = fixture(t);
  f.old.position.x = 10;
  f.timeline.insertKeyframe(f.old, 30, ['position']);
  f.timeline.seekToFrame(0);
  f.timeline.play();
  const frame = f.timeline.currentFrame;
  const x = f.old.position.x;
  const pending = await hold(t, f, { keepScene: false });
  f.timeline.update(0.5);
  assert.ok(f.timeline.currentFrame > frame);
  assert.notEqual(f.old.position.x, x, 'production evaluation must really move the old mesh');
  const evaluated = f.old.position.toArray();
  await pending.gate.release();
  const { model, error } = await pending.settled;
  assert.ifError(error);
  assert.deepEqual(f.sm.rootContainer.children, [model]);
  f.sm.undo();
  assert.deepEqual(f.sm.rootContainer.children, [f.old]);
  assert.deepEqual(f.old.position.toArray(), evaluated);
});

test('explicit TimelineEngine pause wins over a pending replacement, unlike a playback tick', async t => {
  const f = fixture(t);
  f.timeline.play();
  const pending = await hold(t, f, { keepScene: false });
  f.timeline.pause();
  assert.equal(f.timeline.isPlaying, false);
  await expectNoPublish(f, pending, 'E_TX_CONFLICT');
  assert.equal(f.timeline.isPlaying, false);
});

test('real SculptRemeshCommand and glTF replacement share the displaced mesh only once in the budget', async t => {
  const makeGeometry = triangles => {
    const positions = new Float32Array(triangles * 9);
    for (let i = 0; i < triangles; i++) positions.set([i, 0, 0, i + 1, 0, 0, i, 1, 0], i * 9);
    return new THREE.BufferGeometry().setAttribute('position', new THREE.BufferAttribute(positions, 3));
  };
  const trace = async (cap = undefined) => {
    const f = fixture(t), { sm, old } = f;
    const bus = new UnifiedHistoryBus(sm);
    t.after(() => bus.dispose());
    const g0 = makeGeometry(667), g1 = makeGeometry(668);
    old.geometry.dispose();
    old.geometry = g0;
    const counts = disposals(g0, g1);
    const remesh = new SculptRemeshCommand(old, g0, g1, null, null);
    remesh.execute();
    sm.recordExecutedCommand(remesh);
    assert.equal(old.geometry, g1);
    if (cap !== undefined) sm.maxHistoryBytes = cap;
    const model = await f.load({ keepScene: false });
    return { f, bus, remesh, model, g0, g1, counts };
  };
  const unbounded = await trace();
  const sum = unbounded.bus.getMemoryStats().usedBytes;
  const newest = unbounded.f.sm.undoStack.at(-1);
  // Replacement already accounts for g1. The only additional remesh payload is
  // g0's independent position buffer; neither side of this remesh has a saved mask.
  const distinct = computeCommandBytes(newest) + unbounded.g0.attributes.position.array.byteLength;
  assert.equal(sum, distinct, 'Budget must not charge g1 again through the remesh command.');
  const bounded = await trace(distinct);
  const { sm, old } = bounded.f;
  assert.equal(bounded.bus.getMemoryStats().usedBytes, distinct);
  assert.equal(sm.undoStack.length, 2, 'the exact union budget must retain both commands');
  assert.equal(sm.undoStack[0], bounded.remesh);
  assert.deepEqual(bounded.counts, [0, 0]);
  sm.undo();
  assert.deepEqual(sm.rootContainer.children, [old]);
  assert.equal(old.geometry, bounded.g1);
  sm.undo();
  assert.equal(old.geometry, bounded.g0);
  sm.redo();
  assert.equal(old.geometry, bounded.g1);
  sm.redo();
  assert.deepEqual(sm.rootContainer.children, [bounded.model]);
  sm.clearHistory();
  assert.deepEqual(bounded.counts, [1, 1]);
});

test('clearScene preserves the live background texture owned by the scene itself', t => {
  const f = fixture(t);
  const texture = new THREE.DataTexture(new Uint8Array(16), 2, 2);
  f.old.material.map = texture;
  f.scene.background = texture;
  const counts = disposals(f.old.geometry, f.old.material, texture);
  f.sm.clearScene();
  assert.deepEqual(f.sm.rootContainer.children, []);
  assert.equal(f.scene.background, texture);
  assert.deepEqual(counts, [1, 1, 0], 'clearing model resources must not dispose the still-shown background');
  f.scene.background = null;
  texture.dispose();
});

test('history eviction rechecks ownership after a dispose listener reattaches another pending root', async t => {
  const f = fixture(t), { sm } = f;
  const second = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial());
  second.name = 'reattached';
  sm.addObject(second, null, false, false);
  const model = await f.load({ keepScene: false });
  const firstCount = observeMesh(f.old), secondCount = observeMesh(second);
  let reattached = 0;
  f.old.geometry.addEventListener('dispose', () => {
    if (++reattached === 1) sm.addObject(second, null, true, true);
  });
  sm.clearHistory();
  assert.equal(reattached, 1);
  assert.deepEqual(firstCount, [1, 1]);
  assert.deepEqual(secondCount, [0, 0], 'live, newly recorded second root must not be disposed');
  assert.deepEqual(sm.rootContainer.children, [model, second]);
  assert.deepEqual(sm.getSelectedObjects(), [second]);
  assert.equal(sm.getActiveObject(), second);
  assert.equal(sm.undoStack.length, 1);
  sm.undo();
  assert.deepEqual(sm.rootContainer.children, [model]);
  assert.equal(sm.getActiveObject(), null);
  sm.redo();
  assert.deepEqual(sm.rootContainer.children, [model, second]);
  assert.ok(sm.getSelectedObjects().every(object => object.parent !== null));
  assert.deepEqual(secondCount, [0, 0]);
});

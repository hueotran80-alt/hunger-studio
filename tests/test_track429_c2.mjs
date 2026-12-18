import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import * as THREE from 'three';
import { fixture, pauseDecode, disposals, state } from './track4/gltf-import-fixture.mjs';

const bot = new Uint8Array(readFileSync(new URL('../models/Bot_CC0.glb', import.meta.url)));

for (const edit of ['clip', 'show skeleton', 'hide skeleton', 'seek during playback']) {
  test(`explicit ${edit} survives an older replacement`, async t => {
    const f = fixture(t);
    const { sm, studio, timeline, load } = f;
    const actor = await load({ url: bot, keepScene: false, showSkeleton: edit === 'hide skeleton' });
    if (edit === 'seek during playback') timeline.play();
    const gate = pauseDecode(t);
    const pending = load({ keepScene: false });
    const rejected = assert.rejects(pending, { code: 'E_TX_CONFLICT' });
    await gate.started;
    const revision = sm.revision;
    if (edit === 'clip') {
      assert.equal(studio._currentAction.getClip().name, 'Walk');
      const idle = studio.playCharacterAnimation(actor, 'Idle');
      assert.equal(idle.getClip().name, 'Idle');
      assert.ok(idle.isRunning());
    } else if (edit === 'seek during playback') {
      timeline.seekToFrame(12);
      assert.equal(timeline.currentFrame, 12);
    } else {
      studio.showSkeletonHelper(actor, edit === 'show skeleton');
      assert.equal(Boolean(studio._currentSkeletonHelper), edit === 'show skeleton');
    }
    assert.equal(sm.revision, revision, 'preview controls must not dirty autosave');
    const saved = state(f);
    const action = studio._currentAction;
    const helper = studio._currentSkeletonHelper;
    const [counts] = await Promise.all([gate.release(), rejected]);
    assert.deepEqual(counts, [1, 1]);
    assert.deepEqual(state(f), saved);
    assert.ok(studio._currentAction === action, 'action identity changed');
    assert.ok(studio._currentSkeletonHelper === helper, 'helper identity changed');
    assert.ok(sm._isAttachedToScene(actor));
  });
}

test('restoring visibility with unchanged membership and passive playback allow replacement', async t => {
  const { sm, old, load, timeline, studio } = fixture(t);
  const cm = sm.collectionManager;
  const col = cm.createCollection('Actors');
  cm.moveObjectToCollection(old, col.id);
  cm.setCollectionVisibility(col.id, false);
  sm.removeObject(old, true, false);
  cm.setCollectionVisibility(col.id, true);
  sm.undo();
  assert.equal(old.visible, true);
  timeline.play();
  const gate = pauseDecode(t);
  const pending = load({ keepScene: false });
  await gate.started;
  const revision = sm.revision;
  cm.moveObjectToCollection(old, col.id);
  cm.applyEffectiveVisibility();
  studio.showSkeletonHelper(old, false);
  timeline.seekToFrame(timeline.currentFrame);
  timeline.update(0.25);
  assert.equal(sm.revision, revision);
  await gate.release();
  assert.ok(sm._isAttachedToScene(await pending));
});

function shader(texture) {
  const group = { maps: [texture, texture] };
  group.self = group; // Uniform structs can contain aliases. Never follow arbitrary material metadata.
  return new THREE.ShaderMaterial({ uniforms: {
    direct: { value: texture }, nested: { value: [group] },
  } });
}
const texture4MiB = () => new THREE.DataTexture(new Uint8Array(4 * 1024 * 1024), 1024, 1024);

test('uniform arrays and structures are charged once and released once on eviction', async t => {
  const { sm, old, load } = fixture(t);
  sm.maxHistoryBytes = 1024 * 1024;
  const tex = texture4MiB();
  const counts = disposals(tex);
  old.material = shader(tex);
  delete old.material.uniforms.direct;
  const unrelated = texture4MiB();
  old.material.userData.preview = unrelated;
  const ignored = disposals(unrelated);
  await load({ keepScene: false });
  const bytes = sm.undoStack.at(-1).dataSize();
  assert.ok(bytes >= tex.image.data.byteLength && bytes < tex.image.data.byteLength + 16384, String(bytes));
  await load({ keepScene: false });
  assert.equal(sm.undoStack.length, 1);
  assert.deepEqual(counts, [1]);
  assert.deepEqual(ignored, [0]);
  unrelated.dispose();
});

test('a live shader protects its sampler when a previous standard material is evicted', async t => {
  const { sm, old, load } = fixture(t);
  const tex = texture4MiB();
  const counts = disposals(tex);
  old.material.map = tex;
  const root = await load({ keepScene: false });
  const mesh = root.getObjectByName('Tip');
  mesh.material.dispose();
  mesh.material = shader(tex);
  sm.clearHistory();
  assert.deepEqual(counts, [0]);
  sm.clearScene();
  assert.deepEqual(counts, [1]);
});

for (const stack of ['undoStack', 'redoStack']) {
  test(`a detached shader in ${stack} protects a sampler until its last owner leaves`, async t => {
    const { sm, old, load } = fixture(t);
    const tex = texture4MiB();
    const counts = disposals(tex);
    const root = await load({ keepScene: false });
    const owner = stack === 'undoStack' ? old : root.getObjectByName('Tip');
    owner.material.dispose();
    owner.material = shader(tex);
    if (stack === 'redoStack') sm.undo();
    assert.equal(sm[stack].length, 1);
    assert.equal(sm._isAttachedToScene(owner), false);
    sm.disposeMaterial(new THREE.MeshStandardMaterial({ map: tex }));
    assert.deepEqual(counts, [0]);
    sm.clearHistory();
    assert.deepEqual(counts, [1]);
  });
}

test('re-showing a helper is idempotent and hiding an unowned helper disposes it once', async t => {
  const { studio, load, sm } = fixture(t);
  const actor = await load({ url: bot, showSkeleton: false });
  studio.showSkeletonHelper(actor);
  const helper = studio._currentSkeletonHelper;
  const counts = disposals(helper.geometry, helper.material);
  studio.showSkeletonHelper(actor);
  assert.ok(studio._currentSkeletonHelper === helper, 'helper identity changed');
  studio.showSkeletonHelper(actor, false);
  sm.clearHistory();
  assert.deepEqual(counts, [1, 1]);
});

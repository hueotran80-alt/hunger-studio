// node --import ./tests/three-resolve-hooks.mjs tests/test_track52_edit_entry.mjs
import assert from 'node:assert/strict';
import { EditMode } from '../js/core/edit-mode.js';
import { isMeshKernelReady } from '../js/core/mesh-kernel-bridge.js';

const mesh = {geometry: {index: {count: 36000}}};
const listeners = new Set();
const em = Object.create(EditMode.prototype);
em.sceneManager = {
  on(type, cb) {
    assert.equal(type, 'selectionChanged');
    listeners.add(cb);
    return () => listeners.delete(cb);
  },
};
assert.equal(em.prepareEntry(mesh), null);
assert.equal(isMeshKernelReady(), false);
mesh.geometry.index.count += 3;
const old = em.prepareEntry(mesh);
assert.equal(listeners.size, 1);
for (const cancel of listeners) cancel();
assert.equal(listeners.size, 0);
const replaced = em.prepareEntry(mesh);
mesh.geometry = {attributes:{position:{count:36003}}};
assert.equal(await old, false);
assert.equal(await replaced, false);
assert.equal(listeners.size, 0);
assert.equal(isMeshKernelReady(), true);
assert.equal(em.prepareEntry(mesh), null);
console.log('PASS threshold, selection cancellation, geometry replacement, ready path');

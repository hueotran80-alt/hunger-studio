/** Track 4.2.9 F: material ownership under real MatCapStudio and history. */
import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';
import { BlenderProTools } from '../js/core/blender-pro-keymap.js';
import { MatCapStudio } from '../js/core/matcap-studio.js';
import { MaterialStudio } from '../js/core/material-studio.js';
import { computeCommandBytes } from '../js/core/history-bus.js';
import { disposals, fixture } from './track4/gltf-import-fixture.mjs';
import { withDomStubs } from './track4/test_helpers.mjs';

function shadedFixture(t) {
  const f = fixture(t);
  const cap = new MatCapStudio({ scene: f.scene, sceneManager: f.sm });
  // Only emulate the canvas surface. The procedural generator, variant cache, and
  // original-material swap are real, as are RapidStudio and SceneManager.
  document.createElement = () => ({ getContext: () => ({
    createImageData: (w, h) => ({ data: new Uint8ClampedArray(w * h * 4) }),
    putImageData() {},
  }) });
  return { ...f, cap };
}

for (const property of ['color', 'emissive']) {
  test('F: MatCap restore keeps Rapid ' + property + ' and protects cached variant', t => withDomStubs(() => {
    const { cap, studio, old, sm } = shadedFixture(t);
    const initial = old.material, revision = sm.revision;
    cap.toggleMatCapMode(true);
    const preview = old.material, tint = preview.color.clone();
    assert.ok(preview === cap.getMaterial(cap.currentStyle));
    assert.ok(old.userData.__originalMaterial === initial);
    if (property === 'color') studio.setColor(old, '#337799');
    else studio.setEmissive(old, '#337799', 2.5);
    cap.toggleMatCapMode(false);
    assert.equal(old.material[property].getHexString(), '337799');
    if (property === 'emissive') assert.equal(old.material.emissiveIntensity, 2.5);
    assert.ok(preview.color.equals(tint), 'singleton was tinted');
    assert.ok(!old.userData.__originalMaterial);
    assert.ok(sm.revision > revision, 'real edit must invalidate stale scene replacements');
    cap.dispose();
  }));
}

test('F: grouped multi-material edit isolates a shared sibling and counts one retained texture', t => withDomStubs(() => {
  const { sm, studio, old, cap } = shadedFixture(t);
  const group = new THREE.Group(), shared = old.material;
  shared.map = new THREE.DataTexture(new Uint8Array(256), 8, 8);
  const second = new THREE.MeshStandardMaterial({ map: shared.map });
  const a = new THREE.Mesh(new THREE.BoxGeometry(), [shared, second]);
  const b = new THREE.Mesh(new THREE.BoxGeometry(), shared);
  group.add(a, b);
  sm.addObject(group, null, false, false);
  cap.toggleMatCapMode(true);
  const preview = old.material, tint = preview.color.clone();
  const live = disposals(shared, shared.map);
  const n = sm.undoStack.length;
  studio.setColor(group, '#aabbcc');
  studio.setEmissive(group, '#445566', 3);
  assert.equal(sm.undoStack.length, n + 2);
  assert.ok(a.material === preview && b.material === preview && preview.color.equals(tint));
  assert.ok(old.userData.__originalMaterial === shared);
  assert.equal(shared.color.getHexString(), 'ffffff');
  assert.equal(shared.emissive.getHexString(), '000000');
  const ledger = new Set();
  const [color, glow] = sm.undoStack.slice(-2);
  assert.equal(computeCommandBytes(color, ledger), 256);
  assert.equal(computeCommandBytes(glow, ledger), 0, 'shared pixels counted twice');
  const painted = a.userData.__originalMaterial;
  assert.ok(Array.isArray(painted) && painted.length === 2 && painted[0] === b.userData.__originalMaterial);
  for (const m of painted) {
    assert.equal(m.color.getHexString(), 'aabbcc');
    assert.equal(m.emissive.getHexString(), '445566');
    assert.equal(m.emissiveIntensity, 3);
    assert.ok(m.map === shared.map);
  }
  sm.undo();
  assert.ok(a.material === preview && a.userData.__originalMaterial[0].emissive.getHex() === 0);
  sm.undo();
  assert.ok(a.material === preview && a.userData.__originalMaterial[0] === shared);
  cap.toggleMatCapMode(false);
  assert.ok(b.material === shared && old.material === shared);
  sm.redo(); sm.redo();
  assert.ok(a.material[0] === painted[0] && b.material === painted[0] && old.material === shared);
  const n2 = sm.undoStack.length;
  cap.toggleMatCapMode(true);
  studio.setColor(group, '#aabbcc');
  cap.toggleMatCapMode(false);
  assert.equal(sm.undoStack.length, n2, 'no-op created a phantom history command');
  sm.clearHistory();
  assert.deepEqual(live, [0, 0]);
  cap.dispose();
}));

test('F: editing under preview then clearing redo disposes only the discarded edit', t => withDomStubs(() => {
  const { cap, sm, studio, old } = shadedFixture(t);
  const original = old.material;
  original.map = new THREE.DataTexture(new Uint8Array(256), 8, 8);
  cap.toggleMatCapMode(true);
  const live = disposals(old.material, old.material.matcap, original, original.map);
  studio.setColor(old, 0xff0000);
  const edited = old.userData.__originalMaterial;
  assert.ok(edited !== original);
  const discarded = disposals(edited);
  sm.undo();
  sm.clearHistory();
  assert.deepEqual(discarded, [1]);
  assert.deepEqual(live, [0, 0, 0, 0]);
  cap.restoreOriginalMaterials();
  assert.ok(old.material === original);
  cap.dispose();
  assert.deepEqual(live, [1, 1, 0, 0]);
}));

for (const toggle of [true, false]) {
  test('F: delete under MatCap → undo (preview ' + toggle + ') → redo → eviction respects cache owner', t =>
    withDomStubs(() => {
      const { cap, sm, old } = shadedFixture(t);
      const original = old.material;
      cap.toggleMatCapMode(true);
      const preview = old.material;
      const counts = disposals(preview, preview.matcap, original);
      sm.removeObject(old, true, false);
      if (!toggle) cap.toggleMatCapMode(false);
      sm.undo();
      assert.ok(old.material === (toggle ? preview : original));
      assert.deepEqual(counts, [0, 0, 0]);
      sm.redo();
      sm.clearHistory();
      assert.deepEqual(counts, [0, 0, 1]);
      cap.dispose();
      assert.deepEqual(counts, [1, 1, 1]);
    }));
}

for (const source of ['createMaterialForObject', 'applyPreset']) {
  test('F: ' + source + ' then Rapid under MatCap round-trips two material slots', t => withDomStubs(() => {
    const { scene, cap, sm, studio, old } = shadedFixture(t);
    const ms = new MaterialStudio({ scene, sceneManager: sm, THREE });
    const base = [old.material, new THREE.MeshStandardMaterial({ color: 0x223344 })];
    old.material = [...base];
    cap.toggleMatCapMode(true);
    const preview = old.material;
    const cache = disposals(preview, preview.matcap);
    const created = source === 'applyPreset'
      ? ms.applyPreset(old, 'gold_24k', { slotIndex: 1 })
      : sm.createMaterialForObject(old, { color: 0x888888 });
    assert.ok(created?.isMaterial);
    const first = old.userData.__originalMaterial;
    assert.ok(old.material === preview && first?.length === 2, 'slot edit dropped preview or slot count');
    if (source === 'applyPreset') assert.ok(first[0] === base[0] && first[1] === created);
    else assert.ok(first[0] === created && first[1].color.getHex() === 0x888888);
    studio.setColor(old, 0xaa8800);
    assert.ok(old.material === preview);
    const final = old.userData.__originalMaterial;
    const checkSlots = expected => {
      assert.ok(Array.isArray(old.material) && old.material.length === 2);
      assert.ok(old.material[0] === expected[0] && old.material[1] === expected[1]);
      assert.ok(!old.userData.__originalMaterial, 'stale preview state resurrected');
    };
    cap.toggleMatCapMode(false);
    checkSlots(final);
    assert.deepEqual(old.material.map(m => m.color.getHex()), [0xaa8800, 0xaa8800]);
    sm.undo(); checkSlots(first);
    sm.undo(); checkSlots(base);
    sm.redo(); checkSlots(first);
    sm.redo(); checkSlots(final);
    assert.deepEqual(old.material.map(m => m.color.getHex()), [0xaa8800, 0xaa8800]);
    sm.clearHistory();
    assert.deepEqual(cache, [0, 0]);
    cap.dispose();
    assert.deepEqual(cache, [1, 1]);
  }));
}

for (const mode of ['mesh', 'group with shared slots']) {
  test('F: duplicate in MatCap retains independent canonical materials: ' + mode, t => withDomStubs(() => {
    const { cap, sm, studio, old } = shadedFixture(t);
    const base = old.material;
    base.map = new THREE.DataTexture(new Uint8Array(16), 2, 2);
    let source = old;
    if (mode !== 'mesh') {
      const group = new THREE.Group();
      const second = new THREE.MeshStandardMaterial({ map: base.map });
      old.material = [base, second];
      const linked = new THREE.Mesh(new THREE.BoxGeometry(), base);
      group.add(linked);
      sm.addObject(group, null, false, false);
      group.add(old);
      source = group;
    }
    const mats = node => {
      const result = [];
      node.traverse(mesh => {
        if (mesh.isMesh) result.push(...[mesh.material].flat());
      });
      return result;
    };
    const verify = (node, color) => {
      const materials = mats(node);
      assert.equal(materials.length, mode === 'mesh' ? 1 : 3);
      for (const m of materials) {
        assert.ok(m instanceof THREE.Material && m.isMeshStandardMaterial, 'lost material prototype');
        assert.equal(m.color.getHex(), color);
        assert.ok(m.map === base.map, 'cloned or lost shared texture');
      }
      return materials;
    };
    cap.toggleMatCapMode(true);
    studio.setColor(source, 0xff0000);
    const copy = sm.duplicateObject(source);
    assert.ok(copy?.isObject3D && copy !== source);
    studio.setColor(copy, 0x113355);
    cap.toggleMatCapMode(false);
    const sourceMats = verify(source, 0xff0000);
    const copyMats = verify(copy, 0x113355);
    assert.ok(copyMats.every(m => !sourceMats.includes(m)));
    const liveTexture = disposals(base.map);
    sm.undo();
    verify(copy, 0xff0000);
    sm.undo();
    assert.equal(copy.parent, null);
    cap.toggleMatCapMode(true);
    sm.redo();
    sm.redo();
    cap.toggleMatCapMode(false);
    verify(source, 0xff0000);
    verify(copy, 0x113355);
    sm.clearHistory();
    assert.deepEqual(liveTexture, [0], 'shared live texture disposed by history');
    cap.dispose();
  }));
}

test('F: Alt+D binds canonical linked material under MatCap until a targeted edit forks it', t => withDomStubs(() => {
  const { cap, sm, studio, old } = shadedFixture(t);
  const original = old.material;
  cap.toggleMatCapMode(true);
  sm.setSelection([old]);
  const pro = new BlenderProTools({ sceneManager: sm });
  assert.equal(pro.duplicateLinkedSelection(undefined, { autoInstanceThreshold: 0 }), 1);
  const [copy] = sm.getSelectedObjects();
  assert.ok(copy !== old && copy.geometry === old.geometry);
  assert.ok(copy.userData.__originalMaterial === original, 'Alt+D linked a preview instead of the canonical material');
  studio.setColor(copy, 0x113355);
  cap.toggleMatCapMode(false);
  assert.ok(old.material === original && old.material.color.getHex() === 0xffffff);
  assert.ok(copy.material instanceof THREE.MeshStandardMaterial && copy.material.color.getHex() === 0x113355);
  sm.undo();
  assert.ok(copy.material === original);
  sm.redo();
  assert.equal(copy.material.color.getHex(), 0x113355);
  cap.dispose();
}));

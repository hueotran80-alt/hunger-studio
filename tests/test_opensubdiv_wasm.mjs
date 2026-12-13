import assert from 'node:assert/strict';
import * as THREE from 'three';
import { initOpenSubdiv, isOpenSubdivReady, subdivideOpenSubdiv } from '../js/core/geometry/opensubdiv-adapter.js';
import { SubdivisionModifier } from '../js/core/modifiers.js';

function test(name, fn) {
  try {
    fn();
    console.log(`ok   ${name}`);
  } catch (err) {
    console.error(`FAIL ${name}:`, err);
    process.exitCode = 1;
  }
}

await initOpenSubdiv();
assert.equal(isOpenSubdivReady(), true, 'OpenSubdiv WASM should initialize');

test('Catmull-Clark L1 & L2 subdivide BoxGeometry with face-varying UVs and valid normals', () => {
  const box = new THREE.BoxGeometry(1, 1, 1);
  const l1 = subdivideOpenSubdiv(box, { levels: 1, uvSmooth: true });
  const l2 = subdivideOpenSubdiv(box, { levels: 2, uvSmooth: true });

  assert.ok(l1 && l2);
  const c1 = l1.attributes.position.count;
  const c2 = l2.attributes.position.count;
  assert.ok(c1 > 24 && c2 > c1, `Expected monotonic subdivision counts (${c1} -> ${c2})`);
  assert.ok(l2.attributes.uv && l2.attributes.uv.count === c2, 'Expected face-varying UVs aligned to verts');
  assert.ok(l2.attributes.normal && l2.attributes.normal.count === c2, 'Expected computed vertex normals');

  const pos2 = l2.attributes.position;
  for (let i = 0; i < pos2.count; i++) {
    assert.ok(Number.isFinite(pos2.getX(i)) && Number.isFinite(pos2.getY(i)) && Number.isFinite(pos2.getZ(i)));
  }
  box.dispose();
  l1.dispose();
  l2.dispose();
});

test('Mixed quad/triangle CylinderGeometry subdivides cleanly without NaN', () => {
  const cyl = new THREE.CylinderGeometry(0.6, 0.8, 1.5, 12);
  const sub = subdivideOpenSubdiv(cyl, { levels: 1 });
  assert.ok(sub && sub.attributes.position.count > cyl.attributes.position.count);
  sub.computeBoundingBox();
  assert.ok(sub.boundingBox.max.y <= 0.85 && sub.boundingBox.min.y >= -0.85);
  cyl.dispose();
  sub.dispose();
});

test('SubdivisionModifier.execute supports OpenSubdiv Catmull-Clark and falls back cleanly for crease/simple', () => {
  const box = new THREE.BoxGeometry(2, 2, 2);
  const smoothOut = SubdivisionModifier.execute(box, { levels: 2, subdivisionType: 'catmull-clark', crease: 0 });
  const simpleOut = SubdivisionModifier.execute(box, { levels: 1, subdivisionType: 'simple' });
  const creaseOut = SubdivisionModifier.execute(box, { levels: 1, subdivisionType: 'catmull-clark', crease: 0.9 });

  assert.ok(smoothOut.attributes.position.count > 24);
  assert.ok(simpleOut.attributes.position.count > 24);
  assert.ok(creaseOut.attributes.position.count > 24);

  simpleOut.computeBoundingBox();
  assert.ok(Math.abs(simpleOut.boundingBox.max.x - 1.0) < 1e-4, 'Simple subdivision must preserve corner extent');

  box.dispose();
  smoothOut.dispose();
  simpleOut.dispose();
  creaseOut.dispose();
});

if (!process.exitCode) {
  console.log('\nAll 3 OpenSubdiv WASM subdivision tests passed!');
}

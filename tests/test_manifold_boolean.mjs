import assert from 'node:assert/strict';
import * as THREE from 'three';
import { initManifold, isManifoldReady, booleanManifold } from '../js/core/geometry/manifold-adapter.js';

function test(name, fn) {
  try {
    fn();
    console.log(`ok   ${name}`);
  } catch (err) {
    console.error(`FAIL ${name}:`, err);
    process.exitCode = 1;
  }
}

function countBoundaryEdges(geometry) {
  const pos = geometry.attributes.position;
  const index = geometry.index;
  const triCount = index ? Math.floor(index.count / 3) : Math.floor(pos.count / 3);
  const quant = (n) => Math.round(n * 1e4) || 0;
  const vKey = (idx) => `${quant(pos.getX(idx))},${quant(pos.getY(idx))},${quant(pos.getZ(idx))}`;
  const edgeCounts = new Map();
  for (let t = 0; t < triCount; t++) {
    const i0 = index ? index.getX(t * 3) : t * 3;
    const i1 = index ? index.getX(t * 3 + 1) : t * 3 + 1;
    const i2 = index ? index.getX(t * 3 + 2) : t * 3 + 2;
    const ks = [vKey(i0), vKey(i1), vKey(i2)];
    for (let e = 0; e < 3; e++) {
      const a = ks[e];
      const b = ks[(e + 1) % 3];
      const ek = a < b ? `${a}|${b}` : `${b}|${a}`;
      edgeCounts.set(ek, (edgeCounts.get(ek) || 0) + 1);
    }
  }
  let open = 0;
  let nonManifold = 0;
  for (const c of edgeCounts.values()) {
    if (c === 1) open++;
    else if (c > 2) nonManifold++;
  }
  return { open, nonManifold };
}

await initManifold();
assert.equal(isManifoldReady(), true, 'Manifold WASM should initialize');

test('Box - Cylinder Difference produces watertight manifold mesh with UVs', () => {
  const box = new THREE.BoxGeometry(2, 2, 2);
  const cyl = new THREE.CylinderGeometry(0.55, 0.55, 3.0, 24);
  const res = booleanManifold(box, cyl, 'difference');
  assert.ok(res && res.attributes.position.count > 0, 'Expected valid boolean result');
  assert.ok(res.attributes.uv, 'Expected UV attribute preserved');
  assert.ok(res.attributes.normal, 'Expected normal attribute preserved');
  const { open, nonManifold } = countBoundaryEdges(res);
  assert.equal(open, 0, `Expected 0 open boundary edges, got ${open}`);
  assert.equal(nonManifold, 0, `Expected 0 non-manifold edges, got ${nonManifold}`);
  box.dispose();
  cyl.dispose();
  res.dispose();
});

test('Sphere + Box Union handles degenerate Sphere poles cleanly', () => {
  const sphere = new THREE.SphereGeometry(1, 24, 16);
  const box = new THREE.BoxGeometry(1.4, 1.4, 1.4);
  box.translate(0.7, 0, 0);
  const res = booleanManifold(sphere, box, 'union');
  assert.ok(res && res.attributes.position.count > 0, 'Sphere-Box union should succeed');
  const { open } = countBoundaryEdges(res);
  assert.equal(open, 0, 'Sphere-Box union should remain watertight');
  sphere.dispose();
  box.dispose();
  res.dispose();
});

test('Intersect & XOR booleans preserve valid bounded geometry', () => {
  const a = new THREE.BoxGeometry(2, 2, 2);
  const b = new THREE.BoxGeometry(2, 2, 2);
  b.translate(1.0, 0, 0);
  const inter = booleanManifold(a, b, 'intersect');
  const xorOut = booleanManifold(a, b, 'xor');
  assert.ok(inter && inter.attributes.position.count > 0);
  assert.ok(xorOut && xorOut.attributes.position.count > inter.attributes.position.count);
  inter.computeBoundingBox();
  assert.ok(inter.boundingBox.min.x >= -0.01 && inter.boundingBox.max.x <= 1.01, 'Intersect bounds X in [0, 1]');
  a.dispose();
  b.dispose();
  inter.dispose();
  xorOut.dispose();
});

test('Multi-material preserveGroups retains groups from both Box and Cylinder cutter', () => {
  const box = new THREE.BoxGeometry(2, 2, 2);
  const cyl = new THREE.CylinderGeometry(0.5, 0.5, 2.4, 16);
  const res = booleanManifold(box, cyl, 'difference', { preserveGroups: true, cutterMaterialOffset: 10 });
  assert.ok(res && res.groups.length >= 2, `Expected multiple material groups, got ${res?.groups?.length}`);
  const matIds = new Set(res.groups.map((g) => g.materialIndex));
  assert.ok(Array.from(matIds).some((id) => id >= 10), 'Expected cutter materialIndex >= 10 preserved');
  box.dispose();
  cyl.dispose();
  res.dispose();
});

test('50-iteration Manifold Boolean loop has zero WASM crashes or heap exhaustion', () => {
  const a = new THREE.BoxGeometry(2, 2, 2);
  const b = new THREE.CylinderGeometry(0.4, 0.4, 2.6, 16);
  for (let i = 0; i < 50; i++) {
    const out = booleanManifold(a, b, i % 2 === 0 ? 'difference' : 'union');
    assert.ok(out && out.attributes.position.count > 0, `Iteration ${i} failed`);
    out.dispose();
  }
  a.dispose();
  b.dispose();
});

if (!process.exitCode) {
  console.log('\nAll 5 Manifold-3D Boolean tests passed!');
}

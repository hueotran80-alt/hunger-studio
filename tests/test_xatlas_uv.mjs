import assert from 'node:assert/strict';
import * as THREE from 'three';
import {
  initXatlas,
  isXatlasReady,
  unwrapGeometryXatlas,
  unwrapGeometryXatlasSync,
} from '../js/core/geometry/xatlas-adapter.js';
import { applyUVGeometryUpdate, unwrapMeshLSCM } from '../js/core/geometry/uv-unwrap.js';

function test(name, fn) {
  try {
    fn();
    console.log(`ok   ${name}`);
  } catch (err) {
    console.error(`FAIL ${name}:`, err);
    process.exitCode = 1;
  }
}

function assertValidUVs(geometry, label) {
  const uv = geometry.attributes.uv;
  assert.ok(uv && uv.count === geometry.attributes.position.count, `${label}: missing/misaligned UV attr`);
  for (let i = 0; i < uv.count; i++) {
    const u = uv.getX(i);
    const v = uv.getY(i);
    assert.ok(Number.isFinite(u) && Number.isFinite(v), `${label}: non-finite UV`);
    assert.ok(u >= -1e-4 && u <= 1 + 1e-4 && v >= -1e-4 && v <= 1 + 1e-4, `${label}: out-of-range UV (${u}, ${v})`);
  }
  const idx = geometry.index;
  const triCount = idx ? Math.floor(idx.count / 3) : Math.floor(uv.count / 3);
  let totalArea = 0;
  for (let t = 0; t < triCount; t++) {
    const a = idx ? idx.getX(t * 3) : t * 3;
    const b = idx ? idx.getX(t * 3 + 1) : t * 3 + 1;
    const c = idx ? idx.getX(t * 3 + 2) : t * 3 + 2;
    const area = 0.5 * Math.abs(
      (uv.getX(b) - uv.getX(a)) * (uv.getY(c) - uv.getY(a)) -
      (uv.getX(c) - uv.getX(a)) * (uv.getY(b) - uv.getY(a))
    );
    totalArea += area;
  }
  assert.ok(totalArea > 0.05 && totalArea <= 1.01, `${label}: expected valid UV area, got ${totalArea}`);
}

await initXatlas();
assert.equal(isXatlasReady(), true, 'xatlas WASM should initialize');

const boxOut = await unwrapGeometryXatlas(new THREE.BoxGeometry(1, 1, 1));
test('xatlas unwraps BoxGeometry into 6+ charts with utilization > 0.3', () => {
  assert.ok(boxOut.chartCount >= 6);
  assert.ok(boxOut.utilization > 0.3, `Expected utilization > 0.3, got ${boxOut.utilization}`);
  assertValidUVs(boxOut.geometry, 'BoxGeometry');
  assert.deepEqual(boxOut.geometry.groups, new THREE.BoxGeometry().groups, 'Material groups preserved');
  boxOut.geometry.dispose();
});

test('xatlas unwraps TorusGeometry via sync wrapper and unwrapMeshLSCM routes through xatlas when unpinned/unseamed', () => {
  const torus = new THREE.TorusGeometry(1, 0.35, 16, 24);
  const res = unwrapGeometryXatlasSync(torus);
  assertValidUVs(res.geometry, 'TorusGeometry');
  const lscmAuto = unwrapMeshLSCM(torus);
  assertValidUVs(lscmAuto, 'unwrapMeshLSCM auto');
  torus.dispose();
  res.geometry.dispose();
  lscmAuto.dispose();
});

test('xatlas remaps skinIndex, skinWeight, and morphAttributes via xref', () => {
  const sph = new THREE.SphereGeometry(1, 12, 8);
  const vCount = sph.attributes.position.count;
  sph.setAttribute('skinIndex', new THREE.Uint16BufferAttribute(new Uint16Array(vCount * 4).fill(7), 4));
  sph.setAttribute('skinWeight', new THREE.Float32BufferAttribute(new Float32Array(vCount * 4).fill(0.25), 4));
  const morphPos = new Float32Array(vCount * 3);
  for (let i = 0; i < vCount; i++) morphPos[i * 3 + 1] = sph.attributes.position.getY(i) * 0.2;
  sph.morphAttributes.position = [new THREE.Float32BufferAttribute(morphPos, 3)];

  const res = unwrapGeometryXatlasSync(sph);
  assertValidUVs(res.geometry, 'SkinnedSphere');
  assert.ok(res.geometry.attributes.skinIndex?.count === res.geometry.attributes.position.count);
  assert.equal(res.geometry.attributes.skinIndex.getX(0), 7);
  assert.equal(res.geometry.attributes.skinWeight.getX(0), 0.25);
  assert.equal(res.geometry.morphAttributes.position?.length, 1);
  assert.equal(res.geometry.morphAttributes.position[0].count, res.geometry.attributes.position.count);
  sph.dispose();
  res.geometry.dispose();
});

test('AUD-ALG-04: applyUVGeometryUpdate does NOT overwrite UV in-place when vertex order differs', () => {
  const g1 = new THREE.BoxGeometry(1, 1, 1);
  const g2 = g1.clone();
  // Swap vertex 0 and vertex 1 coordinates & indices so counts match identically while layout differs
  const p2 = g2.attributes.position;
  const x0 = p2.getX(0), y0 = p2.getY(0), z0 = p2.getZ(0);
  p2.setXYZ(0, p2.getX(1), p2.getY(1), p2.getZ(1));
  p2.setXYZ(1, x0, y0, z0);

  const mesh = new THREE.Mesh(g1, new THREE.MeshBasicMaterial());
  const returned = applyUVGeometryUpdate(mesh, g2);
  assert.equal(mesh.geometry, g2, 'Reordered geometry with matching counts must replace mesh.geometry, not corrupt g1 UV');
  assert.equal(returned, g2);
  g2.dispose();
});

if (!process.exitCode) {
  console.log('\nAll 4 xatlas UV & AUD-ALG-04 tests passed!');
}

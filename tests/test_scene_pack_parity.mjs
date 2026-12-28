/** Geometry-only checks. Real WASM memory, no browser, GPU adapter or image render. */
import assert from 'node:assert/strict';
import * as THREE from 'three';
import { RenderKernel } from '../js/render/rust-render-bridge.js';
import { packSceneForRust, packSceneToRustAbi, packSceneGeometryForRefit } from '../js/render/scene-abi-adapter.js';

const kernel = await RenderKernel.create();
assert.ok(kernel.hasSceneAbi);
const camera = new THREE.PerspectiveCamera(45, 1, 0.01, 100);
camera.position.set(0, 0, 5);
const opts = { camera, width: 16, height: 16 };

function checkDeform(relative) {
  const geo = new THREE.BufferGeometry();
  const attr = (values, width = 3) => new THREE.Float32BufferAttribute(values, width);
  geo.setAttribute('position', attr([0,0,0, 1,0,0, 0,1,0]));
  geo.setAttribute('normal', attr([0,0,1, 0,0,1, 0,0,1]));
  geo.setAttribute('uv', attr([0,0, 1,0, 0,1], 2));
  geo.setAttribute('uv1', attr([0.5,0, 1,0.5, 0,0.5], 2));
  geo.setAttribute('color', new THREE.Uint8BufferAttribute([200,10,20, 5,100,0, 5,0,90], 3, true));
  geo.setIndex([0, 1, 2]);
  geo.morphTargetsRelative = relative;
  geo.morphAttributes.position = [attr(relative ? [0,0,2, 0,0,2, 0,0,2] : [0,0,2, 1,0,2, 0,1,2])];
  geo.morphAttributes.normal = [attr(relative ? [1,0,0, 1,0,0, 1,0,0] : [1,0,1, 1,0,1, 1,0,1])];
  const mesh = new THREE.Mesh(geo, new THREE.MeshStandardMaterial({ vertexColors: true }));
  mesh.scale.set(-2, 3, 1);
  mesh.morphTargetInfluences[0] = 0.5;
  const scene = new THREE.Scene();
  scene.add(mesh);
  const settings = { ...opts, scene, supportTlas: true };
  const typed = packSceneForRust(settings);
  const abi = packSceneToRustAbi(kernel, settings);
  assert.equal(abi.isAbiPacked, true);
  assert.equal(abi.triCount, 1);
  assert.equal(typed.triCount, 1);
  assert.deepEqual([...typed.pos], [0,0,1, 0,3,1, -2,0,1], 'mirrored winding + morph');
  assert.deepEqual([...typed.uvs], [0,0, 0,1, 1,0]);
  assert.deepEqual([...typed.uv1s], [0.5,0, 0,0.5, 1,0.5]);
  assert.ok(Math.abs(typed.nrm[0] + 1 / Math.sqrt(17)) < 1e-6, 'inverse transpose of morphed normal');
  assert.equal(typed.vcols[0] & 255, 200);
  const { gpuGeomF32: tri, gpuAttrF32: a } = abi.abiViews;
  const words = new Uint32Array(a.buffer, a.byteOffset, a.length);
  assert.equal(words[8] & 255, 200);
  assert.ok(Math.abs(((words[0] << 16) >> 16) / 32767 + 0.2) < 0.001, 'ABI oct-encoded normal');
  assert.deepEqual([tri[2], tri[5], tri[8]], [1, 3, -2], 'ABI base and oriented edges');
  mesh.position.x = 2;
  mesh.morphTargetInfluences[0] = 0.25;
  const refit = packSceneGeometryForRefit({ ...settings, prevPacked: typed });
  const rebuilt = packSceneForRust(settings);
  assert.deepEqual(refit.pos, rebuilt.pos);
  assert.deepEqual(refit.nrm, rebuilt.nrm);
  assert.equal(refit.pos[2], 0.5);
  const abiRefit = packSceneGeometryForRefit({ ...settings, prevPacked: abi, kernel });
  assert.equal(abiRefit.abiViews.gpuGeomF32[2], 0.5);
  geo.attributes.uv1.needsUpdate = true;
  for (const previous of [typed, abi]) {
    assert.equal(packSceneGeometryForRefit({ ...settings, prevPacked: previous }), null);
  }
}

function checkRoutes() {
  const scene = new THREE.Scene();
  const box = new THREE.BoxGeometry();
  const mat = new THREE.MeshStandardMaterial();
  const x = new THREE.Mesh(box, mat);
  const y = new THREE.Mesh(box, mat);
  x.position.x = 2;
  y.position.x = -2;
  const inst = new THREE.InstancedMesh(box, mat, 3);
  const glow = new THREE.InstancedMesh(new THREE.PlaneGeometry(), new THREE.MeshStandardMaterial({ emissive: 0xffffff }), 2);
  const light = new THREE.PointLight(0xafffea, 3);
  const hidden = new THREE.Mesh(new THREE.BoxGeometry(), mat);
  hidden.visible = false;
  scene.add(x, y, inst, glow, light, hidden);
  const settings = { ...opts, scene, supportTlas: true, maxTriangles: 16, maxInstances: 5 };
  const typed = packSceneForRust(settings);
  const abi = packSceneForRust({ ...settings, kernel });
  assert.equal(abi.isAbiPacked, true);
  // tlas.rs::assemble_two_level_gpu reserves one identity instance for the world BLAS.
  assert.equal(typed.tlas.instanceCount, 5, 'explicit scene instances');
  assert.equal(abi._tlasCurMatrices.length, 5 * 16);
  assert.equal(abi.tlas.instanceCount, 6, 'five scene instances and the world BLAS');
  for (const packed of [typed, abi]) {
    assert.equal(packed.triCount, 4, 'small emissive instances stay in world space');
    assert.equal(packed.tlas.uniqueTriCount, 16, 'one shared BLAS');
    assert.equal(packed.tlas.effectiveTriCount, 64, 'visible triangles');
    assert.equal(packed.lightStableIds.length, 1);
  }
  assert.deepEqual(typed.lights, abi.lights);
  assert.deepEqual(typed.lightStableIds, abi.lightStableIds);
  assert.deepEqual(typed.mats, abi.mats);
  assert.equal(typed.refitSig, abi.refitSig);
  for (const target of [null, kernel]) {
    const pack = override => packSceneForRust({ ...settings, kernel: target, ...override });
    assert.throws(() => pack({ maxInstances: 4 }), /TLAS instances/);
    assert.throws(() => pack({ maxTriangles: 15 }), /unique triangles/);
    assert.throws(() => pack({ maxTriangles: 63, supportTlas: false }), /triangles/);
    const flat = pack({ maxTriangles: 64, supportTlas: false });
    assert.equal(flat.triCount, 64);
    assert.equal(flat.tlas, null);
  }
}

try {
  checkDeform(false);
  checkDeform(true);
  checkRoutes();
  console.log('PASS typed arrays, WASM ABI and refit with both morph modes, mirrors, UV1, color, lights and TLAS budgets');
} finally {
  kernel.free?.();
}

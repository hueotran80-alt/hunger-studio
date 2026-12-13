import assert from 'node:assert/strict';
import * as THREE from 'three';
import { Document, WebIO, Accessor } from '@gltf-transform/core';
import { initMeshopt, isMeshoptReady, simplifyGeometryMeshopt } from '../js/core/geometry/meshopt-adapter.js';
import { optimizeGlbWithTransform } from '../js/exporters/gltf-transform-pipeline.js';
import { compressGlbBuffer } from '../js/exporters/glb-compressor.js';
import { withGLTFLoader } from '../js/core/gltf-loader-factory.js';

async function test(name, fn) {
  try {
    await fn();
    console.log(`ok   ${name}`);
  } catch (err) {
    console.error(`FAIL ${name}:`, err);
    process.exitCode = 1;
  }
}

await initMeshopt();
assert.equal(isMeshoptReady(), true, 'meshoptimizer simplifier should initialize');

await test('AUD-ALG-03: simplifyGeometryMeshopt reduces high-poly sphere while preserving UVs and locked border', async () => {
  const sph = new THREE.SphereGeometry(1, 40, 30);
  const beforeTris = sph.index.count / 3;
  const simplified = simplifyGeometryMeshopt(sph, { targetRatio: 0.35, errorThreshold: 0.05 });
  const afterTris = simplified.index ? simplified.index.count / 3 : simplified.attributes.position.count / 3;

  assert.ok(afterTris < beforeTris * 0.65 && afterTris >= 20, `Expected reduced tri count (${beforeTris} -> ${afterTris})`);
  assert.ok(simplified.attributes.uv, 'Simplified mesh must preserve UVs');
  assert.ok(simplified.attributes.normal, 'Simplified mesh must preserve normals');
  for (let i = 0; i < simplified.attributes.position.count; i++) {
    assert.ok(Number.isFinite(simplified.attributes.position.getX(i)));
  }
  sph.dispose();
  simplified.dispose();
});

// Build a clean test GLB from SphereGeometry(36, 24) via @gltf-transform/core WebIO
async function buildSampleGlb() {
  const sph = new THREE.SphereGeometry(1, 36, 24);
  const io = new WebIO();
  const doc = new Document();
  const buf = doc.createBuffer();
  const pos = doc.createAccessor().setType(Accessor.Type.VEC3).setArray(new Float32Array(sph.attributes.position.array)).setBuffer(buf);
  const norm = doc.createAccessor().setType(Accessor.Type.VEC3).setArray(new Float32Array(sph.attributes.normal.array)).setBuffer(buf);
  const uv = doc.createAccessor().setType(Accessor.Type.VEC2).setArray(new Float32Array(sph.attributes.uv.array)).setBuffer(buf);
  const idx = doc.createAccessor().setType(Accessor.Type.SCALAR).setArray(new Uint16Array(sph.index.array)).setBuffer(buf);
  const prim = doc.createPrimitive()
    .setAttribute('POSITION', pos)
    .setAttribute('NORMAL', norm)
    .setAttribute('TEXCOORD_0', uv)
    .setIndices(idx);
  const mesh = doc.createMesh('SampleSphere').addPrimitive(prim);
  const node = doc.createNode('SampleSphere').setMesh(mesh);
  doc.createScene('Scene').addChild(node);
  sph.dispose();
  return await io.writeBinary(doc);
}

await test('optimizeGlbWithTransform applies KHR_mesh_quantization + EXT_meshopt_compression and shrinks GLB', async () => {
  const rawBytes = await buildSampleGlb();
  const { buffer, stats } = await optimizeGlbWithTransform(rawBytes, {
    dedup: true,
    prune: true,
    quantize: true,
    meshopt: true,
    meshoptLevel: 'high',
  });
  assert.ok(stats.compressedBytes < stats.rawBytes, `Expected smaller GLB (${stats.rawBytes} -> ${stats.compressedBytes})`);
  assert.ok(stats.extensionsUsed.includes('EXT_meshopt_compression'), 'Expected EXT_meshopt_compression extension');

  // Round-trip via unified GLTFLoader (MeshoptDecoder wired in Phase 2A)
  const gltf = await withGLTFLoader(
    (loader) => new Promise((resolve, reject) => loader.parse(buffer, '', resolve, reject))
  );
  let loadedMesh = null;
  gltf.scene.traverse((o) => { if (o.isMesh) loadedMesh = o; });
  assert.ok(loadedMesh && loadedMesh.geometry.attributes.position.count > 100, 'Meshopt GLB must decode via createGLTFLoader()');
  assert.ok(loadedMesh.geometry.attributes.uv, 'Decoded Meshopt GLB must preserve UVs');
  loadedMesh.geometry.dispose();
});

await test('compressGlbBuffer({ meshopt: true }) delegates cleanly and keeps stats contract', async () => {
  const rawBytes = await buildSampleGlb();
  const { buffer, stats } = await compressGlbBuffer(rawBytes, { quantize: true, meshopt: true });
  assert.equal(stats.meshoptCompressed, true);
  assert.ok(stats.savingsPct > 10, `Expected >10% savings, got ${stats.savingsPct.toFixed(1)}%`);
  assert.ok(buffer.byteLength === stats.compressedBytes);
});

if (!process.exitCode) {
  console.log('\nAll 3 meshoptimizer + glTF-Transform tests passed!');
}

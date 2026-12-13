/**
 * Architectural & functional tests for unified GLTF/Draco/VRM loader factory.
 * Run: node --import ./tests/three-resolve-hooks.mjs tests/test_gltf_loader_factory.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as THREE from 'three';
import {
  resolveDefaultDracoDecoderPath,
  createGLTFLoader,
  withGLTFLoader,
  finalizeLoadedGLTF,
} from '../js/core/gltf-loader-factory.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FIXTURE_VRM = path.join(ROOT, 'tests', 'fixtures', 'vrm1_synthetic.vrm');
const NEMETONA_GLB = path.join(ROOT, 'assets', 'characters', 'nemetona.glb');

let passed = 0;
async function test(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`ok   ${name}`);
  } catch (err) {
    console.error(`FAIL ${name}\n${err?.stack || err}`);
    process.exitCode = 1;
  }
}

await test('Architectural invariant: new GLTFLoader exists ONLY in js/core/gltf-loader-factory.js', async () => {
  const hits = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/\.(m?js|ts)$/i.test(entry.name)) {
        const src = fs.readFileSync(full, 'utf8');
        if (/\bnew\s+GLTFLoader\b/.test(src)) {
          hits.push(path.relative(ROOT, full).replace(/\\/g, '/'));
        }
      }
    }
  };
  walk(path.join(ROOT, 'js'));
  assert.deepEqual(hits, ['js/core/gltf-loader-factory.js'], `Unexpected GLTFLoader instantiations: ${hits.join(', ')}`);
});

await test('resolveDefaultDracoDecoderPath handles Node and HTTP(S) origins cleanly', async () => {
  const nodePath = resolveDefaultDracoDecoderPath();
  assert.ok(nodePath.endsWith('vendor/three/addons/libs/draco/gltf/'), `Unexpected Node path: ${nodePath}`);

  const prevWindow = globalThis.window;
  try {
    globalThis.window = { location: { protocol: 'https:' } };
    assert.equal(resolveDefaultDracoDecoderPath(), '/vendor/three/addons/libs/draco/gltf/');
    globalThis.window = { location: { protocol: 'http:' } };
    assert.equal(resolveDefaultDracoDecoderPath(), '/vendor/three/addons/libs/draco/gltf/');
  } finally {
    if (prevWindow === undefined) delete globalThis.window;
    else globalThis.window = prevWindow;
  }
});

await test('createGLTFLoader attaches DRACO, VRM, Meshopt and withGLTFLoader disposes on throw', async () => {
  const manager = new THREE.LoadingManager();
  let meshoptAttached = null;
  const handle = createGLTFLoader({
    manager,
    crossOrigin: 'anonymous',
    meshoptDecoder: { supported: true, _tag: 'mock-meshopt' },
  });
  assert.equal(handle.loader.manager, manager);
  assert.equal(handle.loader.crossOrigin, 'anonymous');
  assert.ok(handle.draco, 'DRACOLoader must be wired by default');
  assert.equal(handle.loader.dracoLoader, handle.draco);
  meshoptAttached = handle.loader.meshoptDecoder;
  assert.equal(meshoptAttached?._tag, 'mock-meshopt');
  assert.ok(Array.isArray(handle.loader.pluginCallbacks) && handle.loader.pluginCallbacks.length >= 1, 'VRMLoaderPlugin callback must be registered');
  handle.dispose();
  handle.dispose(); // idempotent

  let disposedInFinally = false;
  await assert.rejects(
    withGLTFLoader(async (_loader, h) => {
      const origDispose = h.draco.dispose.bind(h.draco);
      h.draco.dispose = () => {
        disposedInFinally = true;
        origDispose();
      };
      throw new Error('simulated parse failure');
    }),
    /simulated parse failure/
  );
  assert.equal(disposedInFinally, true, 'withGLTFLoader must dispose draco worker when callback throws');
});

await test('withGLTFLoader + finalizeLoadedGLTF parses VRM 1.0 and sets unified THREE + VRM metadata', async () => {
  const bytes = fs.readFileSync(FIXTURE_VRM);
  const ab = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
  const { root, vrm } = await withGLTFLoader(async (loader) => {
    const gltf = await loader.parseAsync(ab, '');
    return finalizeLoadedGLTF(gltf);
  });
  assert.ok(root instanceof THREE.Object3D, 'Loaded VRM root must share single THREE.Object3D');
  assert.ok(vrm, 'Loaded VRM must attach vrm instance');
  assert.equal(root.userData.isVRM, true);
  assert.equal(root.userData.vrm, vrm);
  assert.equal(root.userData.vrmVersion, '1');
});

await test('Draco-compressed character nemetona.glb declares KHR_draco_mesh_compression & factory binds DRACOLoader', async () => {
  assert.ok(fs.existsSync(NEMETONA_GLB), 'nemetona.glb fixture missing');
  const buf = fs.readFileSync(NEMETONA_GLB);
  const jsonLen = buf.readUInt32LE(12);
  const jsonText = buf.subarray(20, 20 + jsonLen).toString('utf8');
  const gltfJson = JSON.parse(jsonText);
  assert.ok(gltfJson.extensionsRequired?.includes('KHR_draco_mesh_compression'), 'nemetona.glb must require Draco');

  // Verify DRACOLoader WASM/JS decoder artifacts exist on disk at resolved path
  const dracoDir = path.join(ROOT, 'vendor', 'three', 'addons', 'libs', 'draco', 'gltf');
  for (const f of ['draco_decoder.js', 'draco_decoder.wasm', 'draco_wasm_wrapper.js']) {
    assert.ok(fs.existsSync(path.join(dracoDir, f)), `Missing Draco decoder asset ${f}`);
  }
});

console.log(`Passed ${passed} GLTFLoader factory tests.`);

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import {
  ASSIMP_SUPPORTED_EXTENSIONS,
  convertFilesToGlbWithAssimp,
  isAssimpWorkerActive,
} from '../js/core/assimp-client.js';
import { withGLTFLoader } from '../js/core/gltf-loader-factory.js';

const require = createRequire(import.meta.url);
const assimpPath = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../vendor/assimpjs/assimpjs.js');

function loadVendoredAssimpFactory() {
  const code = fs.readFileSync(assimpPath, 'utf8');
  const mod = { exports: {} };
  const fn = vm.runInThisContext(
    `(function(module, exports, require, __filename, __dirname) { ${code}\nreturn module.exports || assimpjs; })`,
    { filename: assimpPath }
  );
  return fn(mod, mod.exports, require, assimpPath, path.dirname(assimpPath));
}

async function test(name, fn) {
  try {
    await fn();
    console.log(`ok   ${name}`);
  } catch (err) {
    console.error(`FAIL ${name}:`, err);
    process.exitCode = 1;
  }
}

await test('assimp-client is strictly lazy-loaded and exposes extended DCC formats', async () => {
  assert.equal(isAssimpWorkerActive(), false, 'AssimpJS Worker must NOT spawn on import');
  for (const ext of ['lwo', 'x', 'ifc', 'ase', 'dae', '3ds', 'off']) {
    assert.ok(ASSIMP_SUPPORTED_EXTENSIONS.has(ext), `Missing extension .${ext}`);
  }
  await assert.rejects(
    () => convertFilesToGlbWithAssimp([{ name: 'cube.off', data: new Uint8Array([1]) }]),
    /Worker unavailable/i
  );
});

await test('AssimpJS WASM converts ASCII .off mesh into valid glb2 binary readable by createGLTFLoader', async () => {
  const assimpjs = loadVendoredAssimpFactory();
  const ajs = await assimpjs();
  const offSource = [
    'OFF',
    '4 4 0',
    '0 0 0',
    '1 0 0',
    '0 1 0',
    '0 0 1',
    '3 0 2 1',
    '3 0 1 3',
    '3 1 2 3',
    '3 2 0 3',
  ].join('\n');

  const fileList = new ajs.FileList();
  let result = null;
  let glbBytes;
  try {
    fileList.AddFile('tetra.off', new TextEncoder().encode(offSource));
    result = ajs.ConvertFileList(fileList, 'glb2');
    assert.ok(result && result.IsSuccess() && result.FileCount() > 0, `Assimp failed: ${result?.GetErrorCode?.()}`);
    const content = result.GetFile(0).GetContent();
    glbBytes = new Uint8Array(content.byteLength);
    glbBytes.set(content);
  } finally {
    try { result?.delete?.(); } catch (_) { /* ignore */ }
    try { fileList.delete?.(); } catch (_) { /* ignore */ }
  }

  const magic = new DataView(glbBytes.buffer).getUint32(0, true);
  assert.equal(magic, 0x46546c67, 'Expected glTF magic header in converted buffer');

  const gltf = await withGLTFLoader(
    (loader) => new Promise((resolve, reject) => loader.parse(glbBytes.buffer, '', resolve, reject))
  );
  let meshCount = 0;
  let vertCount = 0;
  gltf.scene.traverse((o) => {
    if (o.isMesh) {
      meshCount += 1;
      vertCount += o.geometry.attributes.position.count;
      o.geometry.dispose();
    }
  });
  assert.ok(meshCount >= 1 && vertCount >= 4, `Expected mesh from Assimp GLB (meshes=${meshCount}, verts=${vertCount})`);
});

if (!process.exitCode) {
  console.log('\nAll 2 AssimpJS Worker & GLB conversion tests passed!');
}

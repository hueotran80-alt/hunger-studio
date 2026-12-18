import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isOcctWorkerActive } from '../js/core/cad-occt-client.js';
import { OcctKernel } from '../vendor/occt-worker/index.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function walkJsFiles(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkJsFiles(full, out);
    else if (entry.isFile() && /\.(js|mjs)$/i.test(entry.name)) out.push(full);
  }
  return out;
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

await test('LGPL-2.1 boundary: occt-wasm/OcctKernel appears ONLY in js/workers/cad-occt-worker.js', async () => {
  assert.equal(isOcctWorkerActive(), false, 'OCCT worker must not spawn on import');
  const allowedRel = path.join('js', 'workers', 'cad-occt-worker.js');
  const violations = [];
  for (const absPath of walkJsFiles(path.join(ROOT, 'js'))) {
    const rel = path.relative(ROOT, absPath);
    if (rel === allowedRel) continue;
    const text = fs.readFileSync(absPath, 'utf8');
    if (rel !== path.join('js', 'workers', 'iges-worker.js') && /vendor\/iges-worker|opencascade\.full/.test(text)) {
      violations.push(rel);
    }
    if (/\bocct-wasm\b|\bOcctKernel\b|vendor\/occt-worker/.test(text)) {
      violations.push(rel);
    }
  }
  assert.deepEqual(violations, [], `OCCT LGPL boundary violated in: ${violations.join(', ')}`);
});

await test('IGES package matches the unmodified OpenCascade.js WASM recorded in notices', () => {
  const pathToWorker = path.join(ROOT, 'vendor', 'iges-worker');
  const packed = fs.readFileSync(path.join(pathToWorker, 'opencascade.full.wasm.gz'));
  const hash = createHash('sha256').update(gunzipSync(packed)).digest('hex');
  const notices = fs.readFileSync(path.join(ROOT,'THIRD_PARTY_LICENSES.md'),'utf8');
  assert.ok(notices.split('\n').some(line => line.includes('vendor/iges-worker/') && line.includes(hash)));
  for (const name of ['LICENSE','OCCT_LGPL_EXCEPTION.txt']) {
    assert.ok(fs.statSync(path.join(pathToWorker,name)).size > 0);
  }
});

await test('OCCT WASM kernel executes Box/Cylinder cut -> exportStep -> importStep -> tessellate cleanly', async () => {
  const kernel = await OcctKernel.init();
  const box = kernel.makeBox(2, 3, 4);
  const cyl = kernel.makeCylinder(0.5, 5);
  const cut = kernel.cut(box, cyl);
  const stepText = kernel.exportStep(cut);
  assert.ok(typeof stepText === 'string' && stepText.includes('ISO-10303-21'), 'Valid STEP AP214 output expected');

  const reimported = kernel.importStep(stepText);
  const mesh = kernel.tessellate(reimported, { linearDeflection: 0.08, angularDeflection: 0.4 });
  assert.ok(mesh.vertexCount > 24 && mesh.triangleCount > 12, `Expected tessellated mesh, got ${mesh.triangleCount} tris`);
  assert.equal(mesh.positions.length, mesh.vertexCount * 3);
  assert.equal(mesh.normals.length, mesh.vertexCount * 3);
  assert.equal(mesh.indices.length, mesh.triangleCount * 3);

  for (let i = 0; i < mesh.positions.length; i++) {
    assert.ok(Number.isFinite(mesh.positions[i]), 'Non-finite OCCT vertex');
    assert.ok(Number.isFinite(mesh.normals[i]), 'Non-finite OCCT normal');
  }
  const bbox = kernel.getBoundingBox(reimported, true);
  assert.ok(bbox.xmin >= -0.05 && bbox.xmax <= 2.05, 'OCCT STEP bbox X preserved');
  assert.ok(bbox.zmin >= -0.05 && bbox.zmax <= 4.05, 'OCCT STEP bbox Z preserved');

  kernel.release(reimported);
  kernel.release(cut);
  kernel.release(cyl);
  kernel.release(box);
  kernel.releaseAll();
});

if (!process.exitCode) {
  console.log('\nAll 3 OCCT LGPL-2.1 Worker isolation & STEP CAD tests passed!');
}

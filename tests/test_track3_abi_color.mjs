#!/usr/bin/env node
/**
 * Track 3.4 Color Management, NormalScale, Path Tracer VM & Instancing/Skinning Suite
 * Covers AUD-RND-09 (VM pow + OP_BUMP), AUD-RND-10 (Color/normalScale/denorm), AUD-RND-11 (Instanced/Skinned/SkyCull).
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

await import('./three-resolve-hooks.mjs');
const THREE = await import('three');
const { buildTracingScene } = await import('../js/render/pathtrace-scene.js');
const { packSceneForRust, packSceneToRustAbi } = await import('../js/render/scene-abi-adapter.js');
const { RenderKernel, loadKernelBytes } = await import('../js/render/rust-render-bridge.js');
const { toHalfFloat } = await import('../js/render/procedural-hdri.js');

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
  '.wgsl': 'text/plain; charset=utf-8',
};

let failedChecks = 0;
function check(label, fn) {
  try {
    const detail = fn();
    console.log(`ok   ${label}${detail ? ' — ' + detail : ''}`);
  } catch (err) {
    failedChecks += 1;
    console.error(`FAIL ${label}: ${err.stack || err.message}`);
  }
}
async function checkAsync(label, fn) {
  try {
    const detail = await fn();
    console.log(`ok   ${label}${detail ? ' — ' + detail : ''}`);
  } catch (err) {
    failedChecks += 1;
    console.error(`FAIL ${label}: ${err.stack || err.message}`);
  }
}
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const rep = (a, n = 4) => Array.from({ length: n }, () => a).flat();
const unpackOctSnorm16 = (w) => {
  const sx = (w & 0xffff) << 16 >> 16;
  const sy = ((w >>> 16) & 0xffff) << 16 >> 16;
  let nx = Math.max(-1, Math.min(1, sx / 32767));
  let ny = Math.max(-1, Math.min(1, sy / 32767));
  const nz = 1 - Math.abs(nx) - Math.abs(ny);
  if (nz < 0) { const t = -nz; nx += nx >= 0 ? -t : t; ny += ny >= 0 ? -t : t; }
  const l = Math.hypot(nx, ny, nz) || 1;
  return [nx / l, ny / l, nz / l];
};

// --- Part 1: Offline Contracts + Live WASM Verification ---
check('AUD-RND-09..11 static contracts in WGSL, JS and Rust kernel', () => {
  const vmJs = read('js/render/webgpu-shader-vm.js');
  const abiJs = read('js/render/scene-abi-adapter.js');
  const ptSceneJs = read('js/render/pathtrace-scene.js');
  const wfJs = read('js/render/webgpu-wavefront.js');
  const libRs = read('crates/render_kernel/src/lib.rs');
  assert.ok(vmJs.includes('vmResolveObjDir') && vmJs.includes('if (a <= 0.0 && bVal <= 0.0)'), 'Missing AUD-RND-09 VM guards');
  assert.ok(abiJs.includes('linearToSrgb8') && abiJs.includes('computeVertexWorldSkinMatrix'), 'Missing AUD-RND-10/11 helpers');
  assert.ok(ptSceneJs.includes('_bakeNormalMat.getNormalMatrix'), 'Missing AUD-RND-11 inverse transpose');
  assert.ok(wfJs.includes('pxStep * maxD * 1.5'), 'Missing AUD-RND-11 conservative sky-cull padding');
  assert.ok(libRs.includes('normal_scale_y'), 'Missing Rust normal_scale_y field');
});

await checkAsync('AUD-RND-10 offline & WASM: Float32/Uint16/LinearSRGB textures, normalScale.xy & extractLocal denorm', async () => {
  const bytes = await loadKernelBytes();
  const kernel = await RenderKernel.create(bytes);
  const cam = new THREE.PerspectiveCamera(45, 1, 0.1, 50);
  cam.position.set(0, 0, 3); cam.lookAt(0, 0, 0); cam.updateMatrixWorld(true);

  // 1. Float32Array [0.5, 0.5, 0.5, 1.0] & Uint16Array half-float DataTexture (must NOT double-darken!)
  const fData = new Float32Array(rep([0.5, 0.5, 0.5, 1.0], 4));
  const fTex = new THREE.DataTexture(fData, 2, 2, THREE.RGBAFormat, THREE.FloatType);
  fTex.needsUpdate = true;
  const hVal = toHalfFloat(0.5);
  const hTex = new THREE.DataTexture(new Uint16Array(rep([hVal, hVal, hVal, toHalfFloat(1.0)], 4)), 2, 2, THREE.RGBAFormat, THREE.HalfFloatType);
  hTex.needsUpdate = true;
  const uLinTex = new THREE.DataTexture(new Uint8Array(rep([128, 128, 128, 255], 4)), 2, 2, THREE.RGBAFormat);
  uLinTex.colorSpace = THREE.LinearSRGBColorSpace;
  uLinTex.needsUpdate = true;

  const scTex = new THREE.Scene();
  const m1 = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), new THREE.MeshStandardMaterial({ map: fTex, emissiveMap: hTex, emissive: 0xffffff, emissiveIntensity: 1, normalMap: fTex, normalScale: new THREE.Vector2(0, -1) }));
  const m2 = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), new THREE.MeshStandardMaterial({ map: uLinTex }));
  m2.position.set(2, 0, 0);
  scTex.add(m1, m2);
  const pTex = packSceneToRustAbi(kernel, { scene: scTex, camera: cam, width: 16, height: 16 });
  // Meta strides are 10 u32s in packMaterials order: id0=fTex(map sRGB=1, byte=188), id1=fTex(normalMap lin=0, byte=128), id2=hTex(emissiveMap sRGB=1, byte=188), id3=uLinTex(LinearSRGB=0)
  assert.ok(Math.abs(pTex.textures.data[0] - 188) <= 1 && (pTex.textures.metas[3] & 1) === 1,
    `Float32 color DataTexture wrong encode: byte0=${pTex.textures.data[0]}, flags=${pTex.textures.metas[3]}`);
  assert.ok(Math.abs(pTex.textures.data[16] - 128) <= 1 && (pTex.textures.metas[13] & 1) === 0,
    `Float32 normal DataTexture must stay linear: byte=${pTex.textures.data[16]}, flags=${pTex.textures.metas[13]}`);
  assert.ok(Math.abs(pTex.textures.data[32] - 188) <= 1 && (pTex.textures.metas[23] & 1) === 1,
    `Uint16 HalfFloat emissive DataTexture wrong encode: byte=${pTex.textures.data[32]}, flags=${pTex.textures.metas[23]}`);
  assert.equal(pTex.textures.metas[33] & 1, 0, 'Uint8 LinearSRGBColorSpace must clear sRGB flag');
  assert.equal(pTex.mats[27], 0, 'normalScale.x=0 must stay 0');
  assert.equal(pTex.mats[30], -1, 'normalScale.y=-1 must pack into row[30]');

  // 2. extractLocal normalized Uint8 vertex colors on packSceneForRust non-ABI TLAS/BLAS path
  const vGeo = new THREE.BoxGeometry(1, 1, 1);
  const vCount = vGeo.attributes.position.count;
  const u8Col = new Uint8Array(vCount * 3);
  for (let i = 0; i < vCount; i++) { u8Col[i * 3] = 255; u8Col[i * 3 + 1] = 0; u8Col[i * 3 + 2] = 64; }
  vGeo.setAttribute('color', new THREE.BufferAttribute(u8Col, 3, true));
  const vInst = new THREE.InstancedMesh(vGeo, new THREE.MeshStandardMaterial({ vertexColors: true }), 1);
  const scV = new THREE.Scene();
  scV.add(vInst);
  const pV = packSceneForRust({ scene: scV, camera: cam, width: 16, height: 16, supportTlas: true });
  const blasVc = pV.tlas.blasList[0].vcols;
  assert.ok(blasVc && (blasVc[0] & 0xff) === 255 && ((blasVc[0] >> 8) & 0xff) === 0,
    `extractLocal corrupted Uint8 vertex color: vcol0=0x${blasVc?.[0]?.toString(16)}`);
  kernel.free?.();
  return `f32Byte=${pTex.textures.data[0]}, h16Byte=${pTex.textures.data[32]}, nScale=[${pTex.mats[27]},${pTex.mats[30]}]`;
});

await checkAsync('AUD-RND-11 offline & WASM: 6-mat InstancedMesh(5), SkinnedMesh inv-transpose + neg-scale, >300 meshes & morph+skin', async () => {
  const bytes = await loadKernelBytes();
  const kernel = await RenderKernel.create(bytes);
  const cam = new THREE.PerspectiveCamera(45, 1, 0.1, 100);
  cam.position.set(0, 0, 8); cam.lookAt(0, 0, 0); cam.updateMatrixWorld(true);

  // 1. Mandatory scene: InstancedMesh with 6 materials and count = 5
  const mats6 = [0xff0000, 0x00ff00, 0x0000ff, 0xffff00, 0xff00ff, 0x00ffff].map(
    (c) => new THREE.MeshStandardMaterial({ color: c, roughness: 0.5 }),
  );
  const boxInst = new THREE.InstancedMesh(new THREE.BoxGeometry(1, 1, 1), mats6, 5);
  for (let i = 0; i < 5; i++) {
    boxInst.setMatrixAt(i, new THREE.Matrix4().makeTranslation((i - 2) * 1.5, 0, 0));
  }
  boxInst.instanceMatrix.needsUpdate = true;
  const scInst = new THREE.Scene();
  scInst.add(boxInst);
  const snap = buildTracingScene({ scene: scInst, camera: cam, width: 16, height: 16, preserveInstancing: true });
  snap.prepareGeometry();
  let snapInstCount = 0;
  snap.scene.traverse((o) => { if (o.isInstancedMesh) snapInstCount++; });
  assert.equal(snapInstCount, 1, `prepareGeometry() destroyed multi-mat InstancedMesh into ${snapInstCount} InstancedMeshes`);
  const pInst = packSceneToRustAbi(kernel, { scene: snap.scene, camera: cam, width: 16, height: 16 });
  assert.equal(pInst.abiViews.hasTlas, true, '6-mat InstancedMesh(5) lost TLAS');
  assert.deepEqual([snap.triangleCount, pInst.abiViews.gpuTriCount, pInst.tlas.effectiveTriCount], [12,12,60]);
  assert.equal(pInst.abiViews.instanceCount, 5, `Expected 5 instances, got ${pInst.abiViews.instanceCount}`);
  const blasMatIds = new Set();
  for (let i = 0; i < 12; i++) blasMatIds.add(pInst.abiViews.gpuGeomF32[i * 12 + 3]);
  // Verify preservation by drawing a subset through both packers, independent
  // of the method or variable name used to keep multi-material instances.
  boxInst.geometry.setDrawRange(6, 12);
  const clipped = buildTracingScene({scene:scInst, maxTriangles:4, bakeShaderGraphs:false, preserveInstancing:true});
  try {
    clipped.prepareGeometry();
    for (const target of [undefined, kernel]) {
      const p = packSceneForRust({scene:clipped.scene, camera:cam, width:16, height:16,
        supportTlas:true, kernel:target, maxTriangles:4});
      assert.deepEqual([p.tlas.instanceCount,p.tlas.uniqueTriCount,p.tlas.effectiveTriCount], [5,4,20]);
      const ids = target ? Array.from({length:4}, (_,i)=>p.abiViews.gpuGeomF32[12*i+3]) : p.tlas.blasList[0].matIds;
      assert.equal(new Set(ids).size, 2);
    }
  } finally {
    clipped.dispose();
    boxInst.geometry.setDrawRange(0, Infinity);
  }
  assert.equal(blasMatIds.size, 6, `Expected 6 distinct material IDs preserved in BLAS, got ${blasMatIds.size}`);
  snap.dispose();

  // 2. SkinnedMesh with non-uniform bone scale (1, 4, 1) + tilted normal -> (1, 0.25, 0) inverse-transpose
  const makeSkinnedCheck = (scaleVec) => {
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]), 3));
    const n0 = new THREE.Vector3(1, 1, 0).normalize();
    geo.setAttribute('normal', new THREE.BufferAttribute(new Float32Array([n0.x, n0.y, n0.z, n0.x, n0.y, n0.z, n0.x, n0.y, n0.z]), 3));
    geo.setAttribute('skinIndex', new THREE.Uint16BufferAttribute([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0], 4));
    geo.setAttribute('skinWeight', new THREE.Float32BufferAttribute([1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0], 4));
    // Add morph target for simultaneous morph + skin test
    geo.morphTargetsRelative = true;
    geo.morphAttributes.position = [new THREE.BufferAttribute(new Float32Array([0, 0.2, 0, 0, 0, 0, 0, 0, 0]), 3)];
    const bone = new THREE.Bone();
    bone.scale.copy(scaleVec);
    bone.updateMatrixWorld(true);
    const sk = new THREE.Skeleton([bone]);
    const sm = new THREE.SkinnedMesh(geo, new THREE.MeshStandardMaterial({ color: 0xffffff }));
    sm.add(bone);
    sm.bind(sk);
    sm.morphTargetInfluences = [1];
    sm.updateMatrixWorld(true);
    sk.calculateInverses();
    sk.boneInverses[0].identity(); // apply scaleVec cleanly vs rest pose
    return { sm, bone };
  };
  const { sm: smNonUni } = makeSkinnedCheck(new THREE.Vector3(1, 4, 1));
  const scSkin = new THREE.Scene();
  scSkin.add(smNonUni);
  const pSkinAbi = packSceneToRustAbi(kernel, { scene: scSkin, camera: cam, width: 16, height: 16 });
  const gpuAttrU32 = new Uint32Array(pSkinAbi.abiViews.gpuAttrF32.buffer, pSkinAbi.abiViews.gpuAttrF32.byteOffset, pSkinAbi.abiViews.gpuAttrF32.length);
  const [abiNx, abiNy] = unpackOctSnorm16(gpuAttrU32[0]);
  assert.ok(abiNx > abiNy * 2.5, `SkinnedMesh normal used forward matrix instead of inv-transpose: (${abiNx.toFixed(3)}, ${abiNy.toFixed(3)})`);
  const snapSkin = buildTracingScene({ scene: scSkin, camera: cam, width: 16, height: 16, preserveInstancing: true });
  snapSkin.prepareGeometry();
  let bakedN = null;
  snapSkin.scene.traverse((o) => { if (o.isMesh) bakedN = o.geometry.attributes.normal; });
  assert.ok(bakedN.getX(0) > bakedN.getY(0) * 2.5, `bakeSkin normal used forward matrix: (${bakedN.getX(0).toFixed(3)}, ${bakedN.getY(0).toFixed(3)})`);
  snapSkin.dispose();

  // Negative scale bone flips winding cleanly in packSceneToRustAbi without NaN
  const { sm: smNeg } = makeSkinnedCheck(new THREE.Vector3(-1, 1, 1));
  const scNeg = new THREE.Scene(); scNeg.add(smNeg);
  const pNeg = packSceneToRustAbi(kernel, { scene: scNeg, camera: cam, width: 16, height: 16 });
  const [e1x, e1y] = [pNeg.abiViews.gpuGeomF32[4], pNeg.abiViews.gpuGeomF32[5]];
  const [e2x, e2y] = [pNeg.abiViews.gpuGeomF32[8], pNeg.abiViews.gpuGeomF32[9]];
  const ngZ = e1x * e2y - e1y * e2x;
  assert.ok(ngZ > 0.5 && e1y > 0.5 && e2x < -0.5,
    `Negative bone scale winding not flipped (ngZ=${ngZ}, e1=[${e1x},${e1y}], e2=[${e2x},${e2y}])`);

  // 3. Production scene > 300 meshes + nested transforms + mirrored mesh -> renders clean in WASM
  const sc320 = new THREE.Scene();
  sc320.background = new THREE.Color(0.2, 0.2, 0.2);
  const boxG = new THREE.BoxGeometry(0.15, 0.15, 0.15);
  const parentGrp = new THREE.Group();
  parentGrp.scale.set(-1, 1, 1); // mirrored geometry group
  sc320.add(parentGrp);
  for (let i = 0; i < 320; i++) {
    const m = new THREE.Mesh(boxG, mats6[i % 6]);
    m.position.set(((i % 20) - 10) * 0.35, (Math.floor(i / 20) - 8) * 0.35, -2);
    (i < 20 ? parentGrp : sc320).add(m);
  }
  const p320 = packSceneForRust({ scene: sc320, camera: cam, width: 32, height: 32 });
  kernel.loadScene(p320);
  const r320 = kernel.renderRows({ width: 32, height: 32, y0: 0, y1: 32, spp: 1, seed: 1, maxBounces: 2 });
  let nanCnt = 0;
  for (let i = 0; i < r320.accum.length; i++) if (!Number.isFinite(r320.accum[i])) nanCnt++;
  assert.equal(nanCnt, 0, `>300 mesh scene produced ${nanCnt} NaNs`);
  kernel.free?.();
  return `6matInst=5, skinInvN=(${abiNx.toFixed(2)},${abiNy.toFixed(2)}), 320meshes=0NaN`;
});

await checkAsync('Repeated ordinary meshes use the same budget in the snapshot, Rust and WebGPU ABI', async () => {
  const scene = new THREE.Scene(), camera = new THREE.PerspectiveCamera();
  const g = new THREE.PlaneGeometry(1, 1), mat = new THREE.MeshStandardMaterial();
  for (let i = 0; i < 5; ++i) {
    const m = new THREE.Mesh(g, mat);
    m.position.set(i, 0, -2); scene.add(m);
  }
  const opts = { scene, preserveInstancing: true, bakeShaderGraphs: false, maxTriangles: 2 };
  assert.throws(() => buildTracingScene({ ...opts, maxInstances: 4 }), /TLAS instances/);
  const snap = buildTracingScene({ ...opts, maxInstances: 5 });
  const kernel = await RenderKernel.create();
  try {
    const pack = {scene:snap.scene, camera, width:16, height:16, supportTlas:true, maxTriangles:2, maxInstances:5};
    for (const engine of [undefined, kernel]) {
      const make = overrides => packSceneForRust({...pack, kernel:engine, ...overrides});
      assert.throws(() => make({maxInstances:4}), /TLAS instances/);
      assert.throws(() => make({maxTriangles:1}), /unique triangles/);
      const result = make({});
      assert.equal(result.tlas.blasList.length, 1);
      assert.deepEqual([result.tlas.uniqueTriCount, result.tlas.effectiveTriCount, result.tlas.instanceCount], [2,10,5]);
      if (engine) assert.deepEqual([result.isAbiPacked, result.abiViews.gpuTriCount, result.abiViews.instanceCount], [true, 2, 5]);
    }
  } finally { snap.dispose(); kernel.dispose(); g.dispose(); mat.dispose(); }
  return '1 BLAS, 5 instances, 2 unique, 10 effective';
});

if (process.argv.includes('--offline')) {
  process.exit(failedChecks ? 1 : 0);
}

// --- Part 2: Real Chrome WebGPU Verification ---
const chromeBin = [
  process.env.CHROME_BIN,
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
].find((p) => p && fs.existsSync(p));

import { handlePrerequisiteMissing } from './helpers/chrome-cdp-harness.mjs';

if (!chromeBin) {
  handlePrerequisiteMissing('Chrome/Chromium not found for real WebGPU Track 3.4 probes', { offlineCode: failedChecks ? 1 : 0 });
}

let skipReason = null;

const server = http.createServer((req, res) => {
  const cleanUrl = (req.url || '/').split('?')[0];
  const rel = cleanUrl === '/' ? 'index.html' : cleanUrl.replace(/^\/+/, '');
  const full = path.resolve(ROOT, rel);
  if (!full.startsWith(ROOT) || !fs.existsSync(full) || fs.statSync(full).isDirectory()) {
    res.writeHead(404); res.end('Not Found'); return;
  }
  res.writeHead(200, {
    'Content-Type': MIME[path.extname(full).toLowerCase()] || 'application/octet-stream',
    'Cross-Origin-Opener-Policy': 'same-origin',
    'Cross-Origin-Embedder-Policy': 'credentialless',
    'Cache-Control': 'no-store',
  });
  fs.createReadStream(full).pipe(res);
});
const port = await new Promise((r) => server.listen(0, '127.0.0.1', () => r(server.address().port)));
const cdpPort = await new Promise((resolve, reject) => {
  const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close((e) => (e ? reject(e) : resolve(p))); });
});
const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-t3-abi-'));
const cleanProfile = () => { try { fs.rmSync(profileDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch (_) {} };
const chrome = spawn(chromeBin, [
  '--headless=new', '--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu-sandbox',
  '--no-first-run', '--no-default-browser-check', '--use-gl=angle', '--enable-webgl', '--enable-unsafe-webgpu',
  `--user-data-dir=${profileDir}`, `--remote-debugging-port=${cdpPort}`, '--window-size=1280,720', 'about:blank',
], { stdio: ['ignore', 'ignore', 'ignore'] });

let ws = null;
try {
  let page = null;
  for (let i = 0; i < 120; i++) {
    try { const r = await fetch(`http://127.0.0.1:${cdpPort}/json/list`); if (r.ok) { page = (await r.json()).find((t) => t.type === 'page'); if (page) break; } } catch (_) {}
    await new Promise((r) => setTimeout(r, 200));
  }
  assert.ok(page, 'Chrome CDP page target not ready');
  ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  let msgId = 0; const pending = new Map();
  ws.onmessage = (ev) => { const m = JSON.parse(ev.data); if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); } };
  const call = (method, params = {}) => new Promise((r) => { const id = ++msgId; pending.set(id, r); ws.send(JSON.stringify({ id, method, params })); });
  const evalAsync = async (expression) => {
    const res = await call('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, timeout: 180000 });
    if (res.error) throw new Error(res.error.message);
    if (res.result?.exceptionDetails) throw new Error(res.result.exceptionDetails.exception?.description || res.result.exceptionDetails.text);
    return res.result?.result?.value;
  };
  await call('Runtime.enable');
  await call('Page.enable');
  await call('Page.navigate', { url: `http://127.0.0.1:${port}/index.html` });
  for (let i = 0; i < 100; i++) {
    try { if (await evalAsync(`Boolean(location.href.includes('/index.html') && document.readyState !== 'loading')`)) break; } catch (_) {}
    await new Promise((r) => setTimeout(r, 200));
  }

  const initRes = await evalAsync(`(async () => {
    const { WebGPUPathTracer } = await import('./js/render/webgpu-pathtracer.js');
    let adT = null;
    const adapter = await Promise.race([
      WebGPUPathTracer.probeAdapter(),
      new Promise((r) => { adT = setTimeout(() => r({ supported: false, isFallback: true, label: 'timeout' }), 15000); }),
    ]);
    if (adT !== null) clearTimeout(adT);
    if (!adapter.supported || adapter.isFallback) return { skip: true, reason: adapter.label };
    for (let i = 0; i < 200 && !window.THREE; i++) await new Promise((r) => setTimeout(r, 100));
    const THREE = await import('three');
    const { packSceneToRustAbi } = await import('./js/render/scene-abi-adapter.js');
    const { ShaderGraph, setShaderGraphForMaterial } = await import('./js/core/shader-graph.js');
    const { buildTracingScene } = await import('./js/render/pathtrace-scene.js');
    const t0 = performance.now();
    const pt = new WebGPUPathTracer({ preferOffscreen: true });
    await pt.init();
    const initMs = +(performance.now() - t0).toFixed(1);
    const srgbToLin = (u) => { const s = u / 255; return s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4); };
    const sampleCenter = () => {
      const c2 = document.createElement('canvas'); c2.width = pt.canvas.width; c2.height = pt.canvas.height;
      const ctx = c2.getContext('2d'); ctx.drawImage(pt.canvas, 0, 0);
      const d = ctx.getImageData(0, 0, c2.width, c2.height).data;
      const w = c2.width, h = c2.height, cx = Math.floor(w / 2), cy = Math.floor(h / 2);
      const i = (cy * w + cx) * 4;
      return { rLin: srgbToLin(d[i]), gLin: srgbToLin(d[i + 1]), bLin: srgbToLin(d[i + 2]) };
    };
    const cam = new THREE.PerspectiveCamera(45, 1, 0.1, 100);
    cam.position.set(0, 0, 3); cam.lookAt(0, 0, 0); cam.updateMatrixWorld(true);
    window.__t3abi = { THREE, packSceneToRustAbi, ShaderGraph, setShaderGraphForMaterial, buildTracingScene, pt, sampleCenter, cam };
    return { skip: false, label: adapter.label, initMs };
  })()`);

  if (initRes.skip) {
    skipReason = `Hardware WebGPU adapter unavailable (${initRes.reason})`;
  } else {
    console.log(`[Track 3.4 WebGPU Init] ${initRes.label} in ${initRes.initMs}ms`);
    const vmCenter = await evalAsync(`(async () => {
      const { THREE, packSceneToRustAbi, ShaderGraph, setShaderGraphForMaterial, pt, sampleCenter, cam } = window.__t3abi;
      const scVm = new THREE.Scene(); scVm.background = new THREE.Color(0, 0, 0);
      const g = ShaderGraph.createDefault();
      const nVal = g.addNode('Math', 0, 0, { operation: 'POWER', a: 0, b: -1 });
      const nTc = g.addNode('TextureCoord', 0, 60, {});
      const nBump = g.addNode('Bump', 80, 60, { strength: 1.0, distance: 1.0 });
      const bsdf = [...g.nodes.values()].find((n) => n.type === 'PrincipledBSDF');
      g.connect(nTc.id, 'object', nBump.id, 'height');
      g.connect(nBump.id, 'normal', bsdf.id, 'normal');
      g.connect(nVal.id, 'value', bsdf.id, 'emissionStrength');
      const mVm = new THREE.MeshStandardMaterial({ color: 0xffffff });
      setShaderGraphForMaterial(mVm, g);
      const rotMesh = new THREE.Mesh(new THREE.PlaneGeometry(4, 4), mVm);
      rotMesh.rotation.z = Math.PI / 2;
      scVm.add(rotMesh);
      const dlVm = new THREE.DirectionalLight(0xffffff, 2); dlVm.position.set(1, 0, 1); scVm.add(dlVm);
      await pt.renderFrame(packSceneToRustAbi(pt.kernel, { scene: scVm, camera: cam, width: 64, height: 64 }), {
        width: 64, height: 64, samples: 4, maxBounces: 1, denoise: false, temporal: false, restirDi: 'off', tonemap: 'linear', exposure: 0.5, seed: 2,
      });
      return sampleCenter();
    })()`);
    check('AUD-RND-09 WebGPU VM: pow(0,-1) & rotated OP_BUMP finite and responsive', () => {
      assert.ok(Number.isFinite(vmCenter.rLin) && vmCenter.rLin > 0.05, `VM pow/bump failed: ${JSON.stringify(vmCenter)}`);
      return `rLin=${vmCenter.rLin.toFixed(3)}`;
    });

    const r10 = await evalAsync(`(async () => {
      const { THREE, packSceneToRustAbi, pt, sampleCenter, cam } = window.__t3abi;
      const rep = (a, n = 4) => Array.from({ length: n }, () => a).flat();
      const fTex = new THREE.DataTexture(new Float32Array(rep([0.5, 0.5, 0.5, 1.0], 4)), 2, 2, THREE.RGBAFormat, THREE.FloatType);
      fTex.needsUpdate = true;
      const scCol = new THREE.Scene(); scCol.background = new THREE.Color(0, 0, 0);
      scCol.add(new THREE.Mesh(new THREE.PlaneGeometry(4, 4), new THREE.MeshStandardMaterial({ color: 0x000000, emissive: 0xffffff, emissiveMap: fTex, emissiveIntensity: 1 })));
      await pt.renderFrame(packSceneToRustAbi(pt.kernel, { scene: scCol, camera: cam, width: 64, height: 64 }), {
        width: 64, height: 64, samples: 2, maxBounces: 1, denoise: false, temporal: false, restirDi: 'off', tonemap: 'linear', exposure: 1.0, seed: 3,
      });
      const f32Lin = sampleCenter().rLin;
      const nTex = new THREE.DataTexture(new Uint8Array(rep([128, 255, 191, 255], 4)), 2, 2, THREE.RGBAFormat);
      nTex.needsUpdate = true;
      const renderNs = async (nsX, nsY) => {
        const scN = new THREE.Scene(); scN.background = new THREE.Color(0, 0, 0);
        scN.add(new THREE.Mesh(new THREE.PlaneGeometry(4, 4), new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.9, normalMap: nTex, normalScale: new THREE.Vector2(nsX, nsY) })));
        const dlN = new THREE.DirectionalLight(0xffffff, 2.5); dlN.position.set(0, 4, 1.5); scN.add(dlN);
        await pt.renderFrame(packSceneToRustAbi(pt.kernel, { scene: scN, camera: cam, width: 64, height: 64 }), {
          width: 64, height: 64, samples: 4, maxBounces: 1, denoise: false, temporal: false, restirDi: 'off', tonemap: 'linear', exposure: 0.5, seed: 4,
        });
        return sampleCenter().rLin;
      };
      return { f32Lin, nsZero: await renderNs(0, 0), nsPosY: await renderNs(1, 1), nsNegY: await renderNs(1, -1) };
    })()`);
    check('AUD-RND-10 WebGPU: Float32 DataTexture [0.5] stays ~0.50 & normalScale (0,0)/(1,-1) directional response', () => {
      assert.ok(r10.f32Lin > 0.42 && r10.f32Lin < 0.58, `Float32 DataTexture double-converted: f32Lin=${r10.f32Lin.toFixed(3)}`);
      assert.ok(r10.nsPosY > r10.nsZero && r10.nsNegY < r10.nsZero,
        `normalScale Y flip broken: zero=${r10.nsZero.toFixed(3)}, +1=${r10.nsPosY.toFixed(3)}, -1=${r10.nsNegY.toFixed(3)}`);
      return `f32=${r10.f32Lin.toFixed(3)}, ns=[${r10.nsZero.toFixed(3)} / +${r10.nsPosY.toFixed(3)} / -${r10.nsNegY.toFixed(3)}]`;
    });

    const r11 = await evalAsync(`(async () => {
      const { THREE, packSceneToRustAbi, buildTracingScene, pt, sampleCenter, cam } = window.__t3abi;
      const mats6 = [0xff1111, 0x11ff11, 0x1111ff, 0xffff11, 0xff11ff, 0x11ffff].map((c) => new THREE.MeshStandardMaterial({ color: c, emissive: c, emissiveIntensity: 1 }));
      const box6 = new THREE.InstancedMesh(new THREE.BoxGeometry(1, 1, 1), mats6, 5);
      for (let i = 0; i < 5; i++) box6.setMatrixAt(i, new THREE.Matrix4().makeTranslation(0, (i - 2) * 1.4, 0));
      box6.instanceMatrix.needsUpdate = true;
      const sc6 = new THREE.Scene(); sc6.background = new THREE.Color(0, 0, 0); sc6.add(box6);
      const snap6 = buildTracingScene({ scene: sc6, camera: cam, width: 64, height: 64, preserveInstancing: true });
      snap6.prepareGeometry();
      await pt.renderFrame(packSceneToRustAbi(pt.kernel, { scene: snap6.scene, camera: cam, width: 64, height: 64 }), {
        width: 64, height: 64, samples: 2, maxBounces: 1, denoise: false, temporal: false, restirDi: 'off', tonemap: 'linear', exposure: 0.5, seed: 5,
      });
      const instCenter = sampleCenter();
      snap6.dispose();

      const scSky = new THREE.Scene(); scSky.background = new THREE.Color(0, 0, 0);
      const tiny = new THREE.Mesh(new THREE.SphereGeometry(0.18, 12, 8), new THREE.MeshStandardMaterial({ color: 0xffffff, emissive: 0xffffff, emissiveIntensity: 4 }));
      tiny.position.set(0, 0, -25);
      scSky.add(tiny);
      await pt.renderFrame(packSceneToRustAbi(pt.kernel, { scene: scSky, camera: cam, width: 64, height: 64 }), {
        width: 64, height: 64, samples: 4, maxBounces: 1, denoise: false, temporal: false, restirDi: 'off', tonemap: 'linear', exposure: 0.5, seed: 6,
      });
      const skyTinyLin = sampleCenter().rLin;
      const uncaptured = pt._lastUncapturedError || '';
      pt.dispose();
      return { instCenter, skyTinyLin, uncaptured };
    })()`);
    check('AUD-RND-11 WebGPU: 6-mat InstancedMesh preserves magenta +Z face & distant sphere survives canSkyCull', () => {
      assert.ok(r11.instCenter.rLin > 0.25 && r11.instCenter.bLin > 0.25 && r11.instCenter.gLin < 0.1,
        `6-mat InstancedMesh swapped materials on +Z face (mat4=0xff11ff): ${JSON.stringify(r11.instCenter)}`);
      assert.ok(r11.skyTinyLin > 0.2, `Distant small sphere was clipped by canSkyCull: lin=${r11.skyTinyLin}`);
      return `+Z=[${r11.instCenter.rLin.toFixed(2)},${r11.instCenter.bLin.toFixed(2)}], tiny=${r11.skyTinyLin.toFixed(3)}`;
    });
    check('AUD-RND-09..11 WebGPU: Zero uncaptured validation errors', () => {
      assert.equal(r11.uncaptured, '', `Uncaptured WebGPU error: ${r11.uncaptured}`);
      return initRes.label;
    });
  }
} finally {
  try { ws?.close(); } catch (_) {}
  try { chrome.kill('SIGKILL'); } catch (_) {}
  try { server.closeAllConnections?.(); server.close(); } catch (_) {}
  await new Promise((r) => setTimeout(r, 150));
  cleanProfile();
}

if (skipReason) {
  handlePrerequisiteMissing(skipReason, { offlineCode: failedChecks ? 1 : 0 });
}

if (failedChecks > 0) {
  console.error(`\n${failedChecks} TRACK 3.4 ABI/COLOR CHECK(S) FAILED`);
  process.exit(1);
}
console.log('\nALL TRACK 3.4 ABI & COLOR CHECKS PASSED');

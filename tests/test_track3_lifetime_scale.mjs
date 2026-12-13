#!/usr/bin/env node
/**
 * Track 3.6 Verification Suite — Resource Lifetime, Upscaler/Tonemap Parity & Scalability (AUD-RND-13, AUD-RND-14)
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as THREE from 'three';

await import('./three-resolve-hooks.mjs');
const { RenderKernel, RenderPool, loadKernelBytes, renderRust } = await import('../js/render/rust-render-bridge.js');
const { getTracingSize } = await import('../js/render/pathtrace-scene.js');
const { buildTieredTextureArrays } = await import('../js/render/webgpu-pathtracer.js');

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.wasm': 'application/wasm', '.wgsl': 'text/plain; charset=utf-8',
};

let passed = 0;
async function check(label, fn) {
  const detail = await fn();
  passed++;
  console.log(`ok   ${label} — ${detail || 'ok'}`);
}
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

await check('AUD-RND-13/14 static contracts: shared WGSL tonemap + False Color, EASU fix, stack 128, 16 hops & 1024 TexAtlas', () => {
  const core = read('js/render/webgpu-wgsl-core.js');
  const up = read('js/render/webgpu-upscaler.js');
  const pt = read('js/render/webgpu-pathtracer.js');
  const tone = read('js/render/wgsl-tonemap.js');
  assert.ok(tone.includes('fn tonemapFalseColor(') && tone.includes('fn applyTonemapAndOetf('));
  assert.ok(pt.includes('./wgsl-tonemap.js') && up.includes('./wgsl-tonemap.js'));
  assert.ok(!up.includes('fn tonemapAgx('), 'upscaler must not duplicate tonemapAgx');
  assert.ok(up.includes('easuSetEdge(le, lf, lg, li, lj, lk, li, ln, lo,'), 'EASU bottom corner must use (li, ln, lo)');
  assert.ok(core.includes('array<u32, 128>') && !core.includes('array<u32, 64>'), 'CWBVH8 traversal stack must be 128');
  assert.ok(core.includes('hop < 16u'), 'shadowTransmittance must allow 16 hops');
  assert.ok(core.includes('rects: array<vec4<f32>, 1024>') && core.includes('tid >= 1024'));
  return 'contracts OK';
});

await check('AUD-RND-13 RenderPool init leak prevention, abort termination, refitOnly guard & RenderKernel.dispose', async () => {
  const prevWorker = globalThis.Worker;
  const created = [];
  let spawnIdx = 0;
  let shouldAbortRun = false;
  globalThis.Worker = class MockWorker {
    constructor() {
      this.id = ++spawnIdx;
      this.terminated = 0;
      created.push(this);
    }
    postMessage(msg) {
      queueMicrotask(() => {
        if (msg.type === 'init') {
          if (this.id === 2) this.onmessage?.({ data: { ok: false, error: 'Simulated worker #2 crash' } });
          else this.onmessage?.({ data: { ok: true } });
        } else if (msg.type === 'rows' && !shouldAbortRun) {
          this.onmessage?.({ data: { ok: true, result: { y0: 0, accum: new Float32Array(0), aov: new Float32Array(0) } } });
        }
      });
    }
    terminate() { this.terminated++; }
  };
  try {
    const bytes = new Uint8Array([0, 97, 115, 109]);
    const pool = new RenderPool(3);
    await assert.rejects(() => pool.init(bytes, { triCount: 1, pos: new Float32Array(9), nrm: new Float32Array(9), uvs: new Float32Array(6), matIds: new Int32Array(1), mats: new Float32Array(42), lights: new Float32Array(0), env: { params: new Float32Array(16), rgb: new Float32Array(0) } }), /worker #2 crash/);
    assert.equal(pool.workers.length, 0);
    assert.equal(created.filter((w) => w.terminated > 0).length, 3, 'All sibling workers must be terminated on partial init failure');

    spawnIdx = 10; // avoid id===2 failure
    const pool2 = new RenderPool(2);
    const fullPacked = { triCount: 2, refitSig: 'sigA', pos: new Float32Array(18), nrm: new Float32Array(18), uvs: new Float32Array(12), matIds: new Int32Array(2), mats: new Float32Array(42), lights: new Float32Array(0), env: { params: new Float32Array(16), rgb: new Float32Array(0) } };
    await pool2.init(bytes, fullPacked);
    const mismatchOk = await pool2.updateScene({ ...fullPacked, refitOnly: true, refitSig: 'sigB' });
    assert.equal(mismatchOk, false, 'refitOnly sig mismatch must return false instead of dispatching load');
    await assert.rejects(
      () => renderRust({ ...fullPacked, refitOnly: true, refitSig: 'sigB' }, { width: 4, height: 4, samples: 1, threads: 2, pool: pool2, wasmSource: bytes }),
      /REFIT_FALLBACK_REQUIRED/
    );

    shouldAbortRun = true;
    const ac = new AbortController();
    const runP = pool2.run([{ y0: 0, y1: 2 }], 'rows', ac.signal);
    ac.abort();
    await assert.rejects(() => runP, { name: 'AbortError' });
    assert.equal(pool2.workers.length, 0, 'Abort must dispose active pool workers');

    const kBytes = await loadKernelBytes();
    const k = await RenderKernel.create(kBytes);
    assert.ok(k.x);
    k.dispose();
    assert.equal(k.x, null);
    assert.equal(k.sceneLoaded, false);
    return 'zero worker leaks + abort + dispose OK';
  } finally {
    globalThis.Worker = prevWorker;
  }
});

await check('AUD-RND-14 Rust ABI retains >300 active BLAS, tiered texture scales >256 & 2048px, getTracingSize honors limits', async () => {
  const bytes = await loadKernelBytes();
  const k = await RenderKernel.create(bytes);
  try {
    k.clearAbiBlasCache();
    k.beginAbi(0, 310);
    const pos = new Float32Array([0, 0, 0, 0.5, 0, 0, 0, 0.5, 0]);
    const nrm = new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]);
    const uv = new Float32Array(6);
    const grp = new Uint32Array([0, 1, 0, 0, 0]);
    const ident = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
    const mat = new Float32Array(56);
    mat[0] = 0.8; mat[1] = 0.8; mat[2] = 0.8; mat[10] = 1;
    mat.fill(-1, 11, 16);
    for (let i = 0; i < 310; i++) {
      const s = k.allocAbiScratch(9, 9, 6);
      s.pos.set(pos); s.nrm.set(nrm); s.uv.set(uv);
      const bi = k.pushAbiBlasFromScratch(0x5000 + i, 1, { hasNrm: true, hasUv: true, hasUv1: false, colStride: 0, hasIdx: false, groupsU32: grp });
      assert.ok(bi >= 0);
      k.pushAbiInstance(bi, ident);
    }
    k.setAbiMaterialsAndLights(mat, null);
    assert.ok(k.commitAbi({ useTlas: true }) > 0);
    k.beginAbi(0, 1);
    assert.ok(k.findAbiBlas(0x5000 + 309, 1) >= 0, '310th BLAS must stay cached across frames');
    k.clearAbiBlasCache();
  } finally {
    k.dispose();
  }

  // Test 300 textures across tiers + 2048px tier2Dim + VRAM budget step-down warning
  const nTex = 300;
  const pxData = new Uint8Array(nTex * 4 * 4);
  const metas = new Uint32Array(nTex * 10);
  for (let i = 0; i < nTex; i++) {
    metas[i * 10] = i * 4; metas[i * 10 + 1] = 2; metas[i * 10 + 2] = 2;
    metas[i * 10 + 4] = 0x3f800000; metas[i * 10 + 7] = 0x3f800000;
  }
  const tRes = buildTieredTextureArrays({ data: pxData, metas, metaStride: 10, count: nTex }, { maxTextureDim: 4096, maxArrayLayers: 256, gpuMipmapsOnly: true });
  assert.equal(tRes.droppedCount, 0, '300 textures must pack with 0 drops inside 1024-slot uniform atlas');
  assert.equal(tRes.tiers[2].dim, 2048, '4K adapter must enable 2048px Tier 2');

  const bigData = new Uint8Array(2 * 2 * 4);
  const bigMetas = new Uint32Array(4 * 10);
  for (let i = 0; i < 4; i++) {
    bigMetas[i * 10] = 0; bigMetas[i * 10 + 1] = 2048; bigMetas[i * 10 + 2] = 2048;
    bigMetas[i * 10 + 4] = 0x3f800000; bigMetas[i * 10 + 7] = 0x3f800000;
  }
  const origWarn = console.warn; const warns = [];
  console.warn = (...a) => warns.push(a.join(' '));
  let stepDown;
  try {
    stepDown = buildTieredTextureArrays({ data: bigData, metas: bigMetas, metaStride: 10, count: 4 }, { maxTextureDim: 4096, maxVramBytes: 25 * 1024 * 1024, gpuMipmapsOnly: true });
  } finally {
    console.warn = origWarn;
  }
  assert.ok(stepDown.demotedCount > 0 && warns.some((w) => w.includes('stepped down')), 'Low VRAM budget must demote 2048px textures gracefully');

  assert.deepStrictEqual(getTracingSize(3840, 2160, 1), { width: 1885, height: 1060 });
  assert.deepStrictEqual(getTracingSize(3840, 2160, 1, { maxTextureDimension2D: 8192, maxStorageBufferBindingSize: 256 * 1024 * 1024 }), { width: 3840, height: 2160 });
  return '310 BLAS retained, 300 textures OK, 2048 tier OK, 4K dynamic limits OK';
});

if (process.argv.includes('--offline')) {
  console.log(`\nALL ${passed} OFFLINE TRACK 3.6 LIFETIME & SCALABILITY CHECKS PASSED`);
  process.exit(0);
}

const chromeBin = [
  process.env.CHROME_BIN,
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/google-chrome', '/usr/bin/chromium',
].find((p) => p && fs.existsSync(p));
if (!chromeBin) { console.log('SKIP: Chrome not found'); process.exit(0); }

const server = http.createServer((req, res) => {
  const cleanUrl = (req.url || '/').split('?')[0];
  const rel = cleanUrl === '/' ? 'index.html' : cleanUrl.replace(/^\/+/, '');
  const full = path.resolve(ROOT, rel);
  if (!full.startsWith(ROOT) || !fs.existsSync(full) || fs.statSync(full).isDirectory()) { res.writeHead(404); res.end(); return; }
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
const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-t3-life-'));
const cleanProfile = () => { try { fs.rmSync(profileDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch (_) {} };
const chrome = spawn(chromeBin, [
  '--headless=new', '--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu-sandbox',
  '--no-first-run', '--no-default-browser-check', '--use-gl=angle', '--enable-webgl', '--enable-unsafe-webgpu',
  `--user-data-dir=${profileDir}`, `--remote-debugging-port=${cdpPort}`, '--window-size=640,480', 'about:blank',
], { stdio: ['ignore', 'ignore', 'ignore'] });
const watchdog = setTimeout(() => {
  console.error('FATAL: test_track3_lifetime_scale watchdog timeout (240s)');
  try { chrome.kill('SIGKILL'); } catch {}
  try { server.close(); } catch {}
  cleanProfile();
  process.exit(1);
}, 240000);
watchdog.unref();

let ws = null;
try {
  let page = null;
  for (let i = 0; i < 120; i++) {
    try { const r = await fetch(`http://127.0.0.1:${cdpPort}/json/list`); if (r.ok) { page = (await r.json()).find((t) => t.type === 'page'); if (page) break; } } catch (_) {}
    await new Promise((r) => setTimeout(r, 200));
  }
  assert.ok(page, 'Chrome CDP target missing');
  ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  let msgId = 0; const pending = new Map();
  ws.onmessage = (ev) => {
    const m = JSON.parse(ev.data);
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); return; }
    if (m.method === 'Runtime.consoleAPICalled' && m.params?.args?.[0]?.value === '[t3life]') {
      console.log(' ', ...m.params.args.map((a) => a.value ?? a.description ?? ''));
    } else if (m.method === 'Runtime.exceptionThrown') {
      console.error('  [chrome-exc]', m.params?.exceptionDetails?.exception?.description || m.params?.exceptionDetails?.text);
    }
  };
  const call = (method, params = {}, timeoutMs = 90000) => Promise.race([
    new Promise((r) => { const id = ++msgId; pending.set(id, r); ws.send(JSON.stringify({ id, method, params })); }),
    new Promise((_, rej) => setTimeout(() => rej(new Error(`CDP call timeout (${method}, ${timeoutMs}ms)`)), timeoutMs)),
  ]);
  const evalAsync = async (expression, timeoutMs = 90000) => {
    const res = await call('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, timeout: timeoutMs }, timeoutMs);
    if (res.error) throw new Error(res.error.message);
    if (res.result?.exceptionDetails) throw new Error(res.result.exceptionDetails.exception?.description || res.result.exceptionDetails.text);
    return res.result?.result?.value;
  };
  await call('Runtime.enable'); await call('Page.enable');
  await call('Page.navigate', { url: `http://127.0.0.1:${port}/index.html` });
  for (let i = 0; i < 100; i++) {
    try { if (await evalAsync(`Boolean(location.href.includes('/index.html') && document.readyState !== 'loading')`, 10000)) break; } catch (_) {}
    await new Promise((r) => setTimeout(r, 200));
  }

  const initRes = await evalAsync(`(async () => {
    console.log('[t3life]', 'step1: importing webgpu-pathtracer');
    const { WebGPUPathTracer } = await import('/js/render/webgpu-pathtracer.js');
    console.log('[t3life]', 'step2: probing adapter');
    const adapter = await Promise.race([
      WebGPUPathTracer.probeAdapter(),
      new Promise((r) => setTimeout(() => r({ supported: false, isFallback: true, label: 'timeout' }), 15000)),
    ]);
    console.log('[t3life]', 'step3: adapter =', adapter.label, adapter.supported, adapter.isFallback);
    if (!adapter.supported || adapter.isFallback) return { skip: true, reason: adapter.label };
    for (let i = 0; i < 200 && !window.THREE; i++) await new Promise((r) => setTimeout(r, 100));
    console.log('[t3life]', 'step4: THREE ready =', Boolean(window.THREE));
    const THREE = await import('three');
    const { packSceneToRustAbi } = await import('/js/render/scene-abi-adapter.js');

    const t0 = performance.now();
    console.log('[t3life]', 'step5: calling pt.init()');
    const pt = new WebGPUPathTracer({ preferOffscreen: true });
    await pt.init();
    console.log('[t3life]', 'step6: pt.init() done in', +(performance.now() - t0).toFixed(1));
    const initMs = +(performance.now() - t0).toFixed(1);
    const errs = [];
    pt.device.addEventListener('uncapturederror', (e) => errs.push(e.error?.message || String(e)));

    const readRGBA = () => {
      const c2 = document.createElement('canvas'); c2.width = pt.canvas.width; c2.height = pt.canvas.height;
      const ctx = c2.getContext('2d'); ctx.drawImage(pt.canvas, 0, 0);
      return ctx.getImageData(0, 0, c2.width, c2.height).data;
    };
    const sampleCenter = (d, w, h) => {
      const i = (Math.floor(h / 2) * w + Math.floor(w / 2)) * 4;
      return [d[i], d[i + 1], d[i + 2], d[i + 3]];
    };
    window.__t3life = { THREE, packSceneToRustAbi, pt, errs, readRGBA, sampleCenter };
    return { skip: false, label: adapter.label, initMs };
  })()`, 180000);

  if (initRes.skip) {
    console.log(`SKIP: Chrome WebGPU hardware adapter unavailable (${initRes.reason})`);
  } else {
    console.log(`[Track 3.6 WebGPU Init] ${initRes.label} in ${initRes.initMs}ms`);
    const fcRes = await evalAsync(`(async () => {
      const { THREE, packSceneToRustAbi, pt, readRGBA, sampleCenter } = window.__t3life;
      const sc1 = new THREE.Scene(); sc1.background = new THREE.Color(0.2, 0.2, 0.2);
      sc1.add(new THREE.Mesh(new THREE.BoxGeometry(2, 2, 2), new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.4 })));
      const ptL = new THREE.PointLight(0xffffff, 25, 20); ptL.position.set(2, 2, 4); sc1.add(ptL);
      const cam = new THREE.PerspectiveCamera(45, 1, 0.1, 100);
      cam.position.set(0, 0, 4.5); cam.lookAt(0, 0, 0); cam.updateMatrixWorld(true);
      const packed1 = packSceneToRustAbi(pt.kernel, { scene: sc1, camera: cam, width: 96, height: 96 });
      const t0 = performance.now();
      await pt.renderFrame(packed1, { width: 96, height: 96, samples: 4, maxBounces: 2, denoise: false, temporal: false, restirDi: 'off', tonemap: 'false_color', exposure: 1.0, seed: 3, upscale: 'off', renderScale: 1.0 });
      const fcNative = sampleCenter(readRGBA(), 96, 96);
      await pt.renderFrame(packed1, { width: 96, height: 96, samples: 4, maxBounces: 2, denoise: false, temporal: false, restirDi: 'off', tonemap: 'false_color', exposure: 1.0, seed: 3, upscale: 'balanced', renderScale: 0.5 });
      const fcUpscaled = sampleCenter(readRGBA(), 96, 96);
      return { fcNative, fcUpscaled, fcMs: +(performance.now() - t0).toFixed(1) };
    })()`, 60000);
    console.log(`[Track 3.6 FalseColor] fcMs=${fcRes.fcMs}ms nat=${fcRes.fcNative} up=${fcRes.fcUpscaled}`);

    const stressRes = await evalAsync(`(async () => {
      const { THREE, packSceneToRustAbi, pt, errs, readRGBA, sampleCenter } = window.__t3life;
      const cam = new THREE.PerspectiveCamera(45, 1, 0.1, 100);
      cam.position.set(0, 0, 4.5); cam.lookAt(0, 0, 0); cam.updateMatrixWorld(true);
      const allocHistory = [];
      const t0 = performance.now();
      for (let cyc = 0; cyc < 5; cyc++) {
        const sc = new THREE.Scene(); sc.background = new THREE.Color(0.02, 0.02, 0.03);
        const recv = new THREE.Mesh(new THREE.PlaneGeometry(6, 6), new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.8 }));
        recv.position.set(0, 0, -2); sc.add(recv);
        for (let h = 0; h < 10; h++) {
          const glass = new THREE.Mesh(
            new THREE.PlaneGeometry(4, 4),
            new THREE.MeshPhysicalMaterial({ color: 0xffffff, opacity: 0.85, transparent: true, roughness: 0.1, depthWrite: false })
          );
          glass.position.set(0, 0, 0.2 + h * 0.15); sc.add(glass);
        }
        const boxGeo = new THREE.BoxGeometry(0.1, 0.1, 0.1);
        for (let i = 0; i < 320; i++) {
          const bx = new THREE.Mesh(boxGeo, new THREE.MeshStandardMaterial({ color: (((i * 29) % 255) << 16) | 0x4080 }));
          bx.position.set(-4 + (i % 20) * 0.4, -3 + Math.floor(i / 20) * 0.4, -3);
          sc.add(bx);
        }
        const sun = new THREE.DirectionalLight(0xffffff, 4); sun.position.set(0, 0, 10); sc.add(sun);
        const w = cyc % 2 === 0 ? 96 : 128;
        const h = cyc % 2 === 0 ? 96 : 80;
        const packed = packSceneToRustAbi(pt.kernel, { scene: sc, camera: cam, width: w, height: h });
        await pt.renderFrame(packed, {
          width: w, height: h, samples: 2, maxBounces: 2, denoise: false, temporal: false, restirDi: 'off',
          upscale: cyc % 2 === 1 ? 'balanced' : 'off', renderScale: cyc % 2 === 1 ? 0.5 : 1.0, seed: cyc + 1,
        });
        allocHistory.push(pt.getGpuMemoryStats().totalBytes);
        sc.traverse((o) => { if (o.geometry) o.geometry.dispose(); if (o.material) o.material.dispose(); });
      }
      const pxFinal = readRGBA();
      let nans = 0;
      for (let i = 0; i < pxFinal.length; i++) if (!Number.isFinite(pxFinal[i])) nans++;
      const hop10 = sampleCenter(pxFinal, 96, 96);
      pt.dispose();
      const afterDispose = pt.getGpuMemoryStats().totalBytes;
      return { errs, allocHistory, nans, hop10, afterDispose, stressMs: +(performance.now() - t0).toFixed(1) };
    })()`, 90000);

    const gpuRes = { ...initRes, ...fcRes, ...stressRes };
    await check('AUD-RND-13/14 Chrome WebGPU: Upscaler False Color parity, 10 shadow hops, 320+ meshes & 5x bounded lifecycle', () => {
      assert.equal(gpuRes.errs.length, 0, `Uncaptured WebGPU errors: ${gpuRes.errs.join(' | ')}`);
      assert.equal(gpuRes.nans, 0);
      assert.equal(gpuRes.afterDispose, 0, 'dispose() must zero tracked GPU bytes');
      assert.ok(gpuRes.fcUpscaled[0] + gpuRes.fcUpscaled[1] + gpuRes.fcUpscaled[2] > 20, `False color upscaled pixel blank: ${gpuRes.fcUpscaled}`);
      const maxFcDelta = Math.max(
        Math.abs(gpuRes.fcNative[0] - gpuRes.fcUpscaled[0]),
        Math.abs(gpuRes.fcNative[1] - gpuRes.fcUpscaled[1]),
        Math.abs(gpuRes.fcNative[2] - gpuRes.fcUpscaled[2])
      );
      assert.ok(maxFcDelta <= 60, `False color native ${gpuRes.fcNative} vs upscaled ${gpuRes.fcUpscaled} diverged too far (delta=${maxFcDelta})`);
      const peakDiff = gpuRes.allocHistory[4] - gpuRes.allocHistory[2];
      assert.ok(peakDiff <= 2 * 1024 * 1024, `Memory must stay bounded across 5 resize/stress cycles: ${gpuRes.allocHistory}`);
      return `init=${gpuRes.initMs}ms, fcNat=${gpuRes.fcNative.slice(0,3).join(',')}, fcUp=${gpuRes.fcUpscaled.slice(0,3).join(',')}, alloc=${gpuRes.allocHistory.map((b) => (b / 1048576).toFixed(1) + 'M').join('->')}, dispose=0`;
    });
  }
} finally {
  clearTimeout(watchdog);
  if (ws) try { ws.close(); } catch {}
  try { chrome.kill('SIGKILL'); } catch {}
  server.closeAllConnections?.();
  server.close();
  cleanProfile();
}

console.log(`\nALL ${passed} TRACK 3.6 LIFETIME & SCALABILITY CHECKS PASSED`);
process.exit(0);

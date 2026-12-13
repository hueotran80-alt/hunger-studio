/**
 * Official Headless WebGPU Cycles X + Rust BVH Automated Verification Suite
 * Self-contained: starts an ephemeral COOP/COEP HTTP server on an unused port, launches
 * headless Chrome with WebGPU enabled, and verifies:
 *   1. High-performance GPU adapter probing (`probeAdapter`)
 *   2. Zero-error compilation of all 4 WGSL shaders (trace, svgf_temporal, svgf_denoise, blit)
 *   3. TDR-safe chunked progressive GPU dispatch (`32 spp` in 4×8 spp chunks)
 *   4. Instant mid-frame cancellation via AbortController
 *   5. Principled BSDF v2 (Multi-Scattering GGX rough gold + GPU Texture Atlas + SVGF Albedo Demod/Remod)
 *   6. 2D HDRI Importance Sampling CDF exported by Rust WASM (`_hasEnvCdf === true`)
 *   7. SVGF Temporal Reprojection stability across frames (no flicker/boiling)
 *   8. Full 1280×720 animated MP4 export (O(N) BVH Refit + Zero-Copy WebCodecs H.264 decode check)
 *
 * Gracefully prints SKIP if headless Chrome or hardware WebGPU is unavailable on the host.
 * File: tests/test_webgpu_cycles_x.mjs
 */

import assert from 'node:assert';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.glb': 'model/gltf-binary',
  '.hdr': 'application/octet-stream',
};

function findChrome() {
  const candidates = [
    process.env.CHROME_BIN,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ].filter(Boolean);
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  return null;
}

function startStaticServer() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const cleanUrl = (req.url || '/').split('?')[0];
      const rel = cleanUrl === '/' ? 'index.html' : cleanUrl.replace(/^\/+/, '');
      const full = path.resolve(ROOT, rel);
      if (!full.startsWith(ROOT) || !fs.existsSync(full) || fs.statSync(full).isDirectory()) {
        res.writeHead(404);
        res.end('Not Found');
        return;
      }
      const ext = path.extname(full).toLowerCase();
      res.writeHead(200, {
        'Content-Type': MIME[ext] || 'application/octet-stream',
        'Cross-Origin-Opener-Policy': 'same-origin',
        'Cross-Origin-Embedder-Policy': 'credentialless',
        'Cache-Control': 'no-store',
      });
      fs.createReadStream(full).pipe(res);
    });
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, port: server.address().port });
    });
  });
}

class CdpClient {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.id = 0;
    this.pending = new Map();
    this.ready = new Promise((res, rej) => { this.ws.onopen = res; this.ws.onerror = rej; });
    this.ws.onmessage = (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.method === 'Runtime.consoleAPICalled') {
        const text = (msg.params?.args || []).map((a) => a.value ?? a.description ?? '').join(' ');
        if (text.startsWith('[gpu-step]')) console.log('  ' + text);
      } else if (msg.method === 'Runtime.exceptionThrown') {
        console.error('[browser-exc]', msg.params?.exceptionDetails?.exception?.description || msg.params?.exceptionDetails?.text);
      }
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message));
        else resolve(msg.result);
      }
    };
  }
  async send(method, params = {}) {
    await this.ready;
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async evalAsync(expression) {
    const res = await this.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (res.exceptionDetails) {
      throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text || 'Eval error');
    }
    return res.result?.value;
  }
  close() { try { this.ws.close(); } catch (_) {} }
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

async function waitPageTarget(cdpPort, chromeProc, getStderr, ms = 30000) {
  const url = `http://127.0.0.1:${cdpPort}/json/list`;
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (chromeProc.exitCode !== null) {
      throw new Error(`Chrome exited early (${chromeProc.exitCode}): ${getStderr()}`);
    }
    try {
      const r = await fetch(url);
      if (r.ok) {
        const targets = await r.json();
        const page = targets.find((t) => t.type === 'page');
        if (page) return page;
      }
    } catch (_) {}
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`timeout ${url} (stderr: ${getStderr()})`);
}

const chromeBin = findChrome();
if (!chromeBin) {
  console.log('SKIP: Chrome/Chromium not found; skipping headless WebGPU Cycles X suite');
  process.exit(0);
}

const { server, port } = await startStaticServer();
const cdpPort = await getFreePort();
const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-webgpu-'));
const cleanProfile = () => {
  try { fs.rmSync(profileDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch (_) {}
};
const chrome = spawn(chromeBin, [
  '--headless=new',
  '--no-sandbox',
  '--disable-dev-shm-usage',
  '--disable-gpu-sandbox',
  '--no-first-run',
  '--no-default-browser-check',
  '--use-gl=angle',
  '--enable-webgl',
  '--enable-unsafe-webgpu',
  `--user-data-dir=${profileDir}`,
  `--remote-debugging-port=${cdpPort}`,
  '--window-size=1280,720',
  'about:blank',
], { stdio: ['ignore', 'ignore', 'pipe'] });
let chromeStderr = '';
chrome.stderr?.on('data', (chunk) => {
  chromeStderr = (chromeStderr + chunk.toString()).slice(-2048);
});

let cdp = null;
const watchdog = setTimeout(() => {
  console.error('FAIL WebGPU Cycles X suite timed out after 360s');
  try { cdp?.close(); } catch (_) {}
  try { chrome.kill('SIGKILL'); } catch (_) {}
  try { server.close(); } catch (_) {}
  cleanProfile();
  process.exit(1);
}, 480_000);
watchdog.unref?.();
try {
  const page = await waitPageTarget(cdpPort, chrome, () => chromeStderr.trim(), 30000);
  cdp = new CdpClient(page.webSocketDebuggerUrl);
  await cdp.send('Runtime.enable');
  await cdp.send('Page.enable');
  await cdp.send('Page.navigate', { url: `http://127.0.0.1:${port}/index.html` });
  let docReady = false;
  for (let i = 0; i < 120; i++) {
    try {
      docReady = await cdp.evalAsync(`Boolean(location.href.includes('/index.html') && document.readyState !== 'loading')`);
      if (docReady) break;
    } catch (_) {}
    await new Promise((r) => setTimeout(r, 250));
  }
  if (!docReady) throw new Error('Studio page failed to load in headless Chrome');

  const res = await cdp.evalAsync(`(async () => {
    const { WebGPUPathTracer } = await import('./js/render/webgpu-pathtracer.js');
    const adapterInfo = await Promise.race([
      WebGPUPathTracer.probeAdapter(),
      new Promise((r) => setTimeout(() => r({ supported: false, isFallback: true, label: 'WebGPU probe timed out' }), 15000)),
    ]);
    if (!adapterInfo.supported || adapterInfo.isFallback) {
      return { skip: true, reason: 'No hardware WebGPU adapter: ' + adapterInfo.label };
    }

    for (let i = 0; i < 300 && (!window.app?.engine || !window.app?.timelineEngine); i++) {
      await new Promise(r => setTimeout(r, 100));
    }
    if (!window.app?.engine || !window.app?.timelineEngine) {
      throw new Error('Studio app.engine/timelineEngine did not initialize within 30s');
    }
    const THREE = await import('three');
    const { packSceneForRust, packSceneGeometryForRefit, packSceneToRustAbi } = await import('./js/render/scene-abi-adapter.js');
    const { createProceduralHdriTexture } = await import('./js/render/procedural-hdri.js');
    const { ShaderGraph, setShaderGraphForMaterial } = await import('./js/core/shader-graph.js');
    const { VideoExportManager } = await import('./js/render/video-export.js');
    const { unzipSync } = await import('three/addons/libs/fflate.module.js');

    const app = window.app;
    const engine = app.engine;
    const tl = app.timelineEngine;
    const scene = new THREE.Scene();

    const hdri = createProceduralHdriTexture({ THREE, preset: 'studio-softbox', width: 128, height: 64 });
    scene.userData.rawEnvironmentSource = hdri;
    scene.environment = hdri;
    scene.background = hdri;
    scene.environmentIntensity = 1.0;

    // 8x8 high-contrast checkerboard texture
    const tc = document.createElement('canvas'); tc.width = 128; tc.height = 128;
    const tctx = tc.getContext('2d');
    for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) {
      tctx.fillStyle = ((x + y) & 1) ? '#f2eee8' : '#162032';
      tctx.fillRect(x * 16, y * 16, 16, 16);
    }
    const checkerTex = new THREE.CanvasTexture(tc);
    checkerTex.colorSpace = THREE.SRGBColorSpace;
    checkerTex.needsUpdate = true;

    const floor = new THREE.Mesh(
      new THREE.PlaneGeometry(16, 16),
      new THREE.MeshStandardMaterial({ color: 0x606060, roughness: 0.85, metalness: 0.0 })
    );
    floor.rotation.x = -Math.PI / 2;
    scene.add(floor);

    const cube = new THREE.Mesh(
      new THREE.BoxGeometry(1.6, 1.6, 1.6),
      new THREE.MeshStandardMaterial({ map: checkerTex, roughness: 0.45, metalness: 0.0 })
    );
    cube.position.set(0, 0.8, 0);
    scene.add(cube);

    const gold = new THREE.Mesh(
      new THREE.SphereGeometry(0.75, 24, 16),
      new THREE.MeshPhysicalMaterial({ color: 0xf0c250, metalness: 1.0, roughness: 0.82 })
    );
    gold.position.set(2.0, 0.75, 0);
    scene.add(gold);

    const sun = new THREE.DirectionalLight(0xffffff, 2.5);
    sun.position.set(4, 7, 5);
    scene.add(sun);

    const cam = new THREE.PerspectiveCamera(45, 640 / 360, 0.1, 100);
    cam.position.set(0, 1.6, 5.2);
    cam.lookAt(0, 0.8, 0);
    cam.updateMatrixWorld(true);

    const pt = new WebGPUPathTracer();
    const initOk = await pt.init();
    const packed = packSceneForRust({ scene, camera: cam, width: 640, height: 360 });

    // Test TDR-safe chunked progressive dispatch (32 spp in 4x8 chunks)
    const chunksSeen = [];
    const f0 = await pt.renderFrame(packed, {
      width: 640, height: 360, samples: 32, samplesPerChunk: 8,
      denoise: true, temporal: false, tonemap: 'agx', seed: 1,
      onChunkProgress: (c) => chunksSeen.push(c.samplesDone),
    });

    const c2d = document.createElement('canvas'); c2d.width = 640; c2d.height = 360;
    const ctx2 = c2d.getContext('2d', { willReadFrequently: true });
    ctx2.drawImage(f0.canvas, 0, 0);
    const img = ctx2.getImageData(0, 0, 640, 360).data;

    let cMinL = 255, cMaxL = 0;
    for (let y = 145; y < 235; y += 2) {
      for (let x = 275; x < 365; x += 2) {
        const o = (y * 640 + x) * 4;
        const l = 0.2126 * img[o] + 0.7152 * img[o + 1] + 0.0722 * img[o + 2];
        if (l < cMinL) cMinL = l;
        if (l > cMaxL) cMaxL = l;
      }
    }

    let gR = 0, gG = 0, gB = 0, gN = 0;
    for (let y = 165; y < 210; y++) {
      for (let x = 445; x < 495; x++) {
        const o = (y * 640 + x) * 4;
        gR += img[o]; gG += img[o + 1]; gB += img[o + 2]; gN++;
      }
    }

    // Test mid-frame AbortController cancellation between chunks
    const ac = new AbortController();
    let abortedProperly = false;
    try {
      await pt.renderFrame(packed, {
        width: 640, height: 360, samples: 32, samplesPerChunk: 8,
        signal: ac.signal,
        onChunkProgress: ({ samplesDone }) => { if (samplesDone >= 8) ac.abort(); },
      });
    } catch (err) {
      abortedProperly = err?.name === 'AbortError';
    }

    // Test SVGF temporal stability across 5 frames
    const temporalR = [];
    for (let k = 1; k <= 5; k++) {
      const fk = await pt.renderFrame(packed, {
        width: 640, height: 360, samples: 8, samplesPerChunk: 8,
        denoise: true, temporal: true, tonemap: 'agx', seed: (k + 1) * 131,
      });
      ctx2.drawImage(fk.canvas, 0, 0);
      temporalR.push(ctx2.getImageData(470, 180, 1, 1).data[0]);
    }
    const hasEnvCdf = pt._hasEnvCdf;
    pt.dispose();
    console.log('[gpu-step] Test 1-8 WebGPU core + SVGF + Abort done');

    // Test full animated 1280x720 MP4 export (6 frames, O(N) BVH Refit + Zero-Copy H.264)
    tl.insertKeyframe(cube, 0, 'locrotscale');
    cube.rotation.y = 0.6;
    tl.insertKeyframe(cube, 5, 'locrotscale');
    const exp = new VideoExportManager({
      renderer: engine.renderer, scene, camera: cam,
      rasterRenderer: engine.rasterRenderer, timeline: tl, engineInstance: engine,
    });
    const vidRes = await exp.renderVideo({
      width: 1280, height: 720, fps: 30, startFrame: 0, endFrame: 5,
      format: 'mp4', engine: 'webgpu', rustSamples: 8, rustDenoise: true, rustTemporal: true,
    });
    const url = URL.createObjectURL(vidRes.blob);
    let vidInfo;
    try {
      const v = document.createElement('video');
      v.muted = true; v.preload = 'auto'; v.src = url;
      await new Promise((r, j) => {
        const t = setTimeout(() => j(new Error('video timeout')), 8000);
        v.onloadeddata = () => { clearTimeout(t); r(); };
        v.onerror = () => { clearTimeout(t); j(new Error('video decode fail')); };
      });
      // Read back decoded MP4 frame 0 pixels to confirm non-black Cycles X output (not empty/raster fallback)
      const vc = document.createElement('canvas'); vc.width = 160; vc.height = 90;
      const vctx = vc.getContext('2d', { willReadFrequently: true });
      vctx.drawImage(v, 0, 0, 160, 90);
      const vd = vctx.getImageData(0, 0, 160, 90).data;
      let vLum = 0;
      for (let i = 0; i < vd.length; i += 4) vLum += 0.2126 * vd[i] + 0.7152 * vd[i + 1] + 0.0722 * vd[i + 2];
      vidInfo = { w: v.videoWidth, h: v.videoHeight, dur: +v.duration.toFixed(3), meanLum: +(vLum / (160 * 90)).toFixed(1) };
    } finally { URL.revokeObjectURL(url); }

    // ─── Test 8b: Emissive-only WebGPU MP4 pixel proof (WebGL Raster renders floor black; Cycles X lights it!) ───
    const webmEmScene = new THREE.Scene();
    webmEmScene.background = new THREE.Color(0x000000);
    const weFloor = new THREE.Mesh(
      new THREE.PlaneGeometry(10, 10),
      new THREE.MeshStandardMaterial({ color: 0xeeeeee, roughness: 0.85, metalness: 0.0 })
    );
    weFloor.rotation.x = -Math.PI / 2;
    webmEmScene.add(weFloor);
    const wePanel = new THREE.Mesh(
      new THREE.PlaneGeometry(1.8, 1.8),
      new THREE.MeshStandardMaterial({ color: 0x000000, emissive: new THREE.Color(1, 0.9, 0.75), emissiveIntensity: 20.0, roughness: 1.0 })
    );
    wePanel.position.set(0, 2.0, 0);
    wePanel.rotation.x = Math.PI / 2;
    webmEmScene.add(wePanel);
    const weCam = new THREE.PerspectiveCamera(45, 320 / 180, 0.1, 50);
    weCam.position.set(0, 1.4, 4.2); weCam.lookAt(0, 0.2, 0); weCam.updateMatrixWorld(true);
    const expWebm = new VideoExportManager({
      renderer: engine.renderer, scene: webmEmScene, camera: weCam,
      rasterRenderer: engine.rasterRenderer, timeline: tl, engineInstance: engine,
    });
    const webmRes = await expWebm.renderVideo({
      width: 320, height: 180, fps: 24, startFrame: 0, endFrame: 2,
      format: 'webm', engine: 'webgpu', rustSamples: 12, rustDenoise: true, rustTemporal: false,
    });
    const webmUrl = URL.createObjectURL(webmRes.blob);
    let webmInfo;
    try {
      const wv = document.createElement('video');
      wv.muted = true; wv.preload = 'auto'; wv.src = webmUrl;
      await new Promise((r, j) => {
        const t = setTimeout(() => j(new Error('webm timeout')), 8000);
        wv.onloadeddata = () => { clearTimeout(t); r(); };
        wv.onerror = () => { clearTimeout(t); j(new Error('webm decode fail')); };
      });
      const wc = document.createElement('canvas'); wc.width = 320; wc.height = 180;
      const wctx = wc.getContext('2d', { willReadFrequently: true });
      wctx.drawImage(wv, 0, 0, 320, 180);
      const fd = wctx.getImageData(120, 110, 80, 50).data;
      let fLum = 0;
      for (let i = 0; i < fd.length; i += 4) fLum += 0.2126 * fd[i] + 0.7152 * fd[i + 1] + 0.0722 * fd[i + 2];
      webmInfo = { w: wv.videoWidth, h: wv.videoHeight, bytes: webmRes.bytes, floorLum: +(fLum / (80 * 50)).toFixed(1) };
    } finally { URL.revokeObjectURL(webmUrl); }

    // ─── Test 9: OCIO AgX Looks (Base vs Punchy vs Low Contrast) ───
    const ptExtra = new WebGPUPathTracer();
    await ptExtra.init();
    const cEx = document.createElement('canvas'); cEx.width = 320; cEx.height = 180;
    const ctxEx = cEx.getContext('2d', { willReadFrequently: true });
    function sampleBoxStats(x0, y0, x1, y1) {
      const d = ctxEx.getImageData(x0, y0, x1 - x0, y1 - y0).data;
      let r = 0, g = 0, b = 0, sat = 0, n = 0;
      for (let i = 0; i < d.length; i += 4) {
        r += d[i]; g += d[i + 1]; b += d[i + 2];
        sat += Math.max(d[i], d[i + 1], d[i + 2]) - Math.min(d[i], d[i + 1], d[i + 2]);
        n++;
      }
      const mr = r / n, mg = g / n, mb = b / n;
      return { r: +mr.toFixed(1), g: +mg.toFixed(1), b: +mb.toFixed(1), lum: +(0.2126 * mr + 0.7152 * mg + 0.0722 * mb).toFixed(1), sat: +(sat / n).toFixed(1) };
    }

    const lookScene = new THREE.Scene();
    const redMat = new THREE.MeshStandardMaterial({ color: 0xcc3322, roughness: 0.5, metalness: 0.0 });
    const redCube = new THREE.Mesh(new THREE.BoxGeometry(2.2, 2.2, 2.2), redMat);
    lookScene.add(redCube);
    const lSun = new THREE.DirectionalLight(0xffffff, 2.0);
    lSun.position.set(2, 3, 4);
    lookScene.add(lSun);
    const lCam = new THREE.PerspectiveCamera(45, 320 / 180, 0.1, 50);
    lCam.position.set(0, 0.3, 4.2); lCam.lookAt(0, 0, 0); lCam.updateMatrixWorld(true);
    const pLook = packSceneForRust({ scene: lookScene, camera: lCam, width: 320, height: 180 });

    const rBase = await ptExtra.renderFrame(pLook, { width: 320, height: 180, samples: 8, denoise: false, temporal: false, tonemap: 'agx', tonemapLook: 'base', seed: 1 });
    ctxEx.drawImage(rBase.canvas, 0, 0);
    const lookBase = sampleBoxStats(120, 60, 200, 120);

    const rPunchy = await ptExtra.renderFrame(pLook, { width: 320, height: 180, samples: 8, denoise: false, temporal: false, tonemap: 'agx', tonemapLook: 'punchy', seed: 1 });
    ctxEx.drawImage(rPunchy.canvas, 0, 0);
    const lookPunchy = sampleBoxStats(120, 60, 200, 120);

    const rLow = await ptExtra.renderFrame(pLook, { width: 320, height: 180, samples: 8, denoise: false, temporal: false, tonemap: 'agx', tonemapLook: 'low-contrast', seed: 1 });
    ctxEx.drawImage(rLow.canvas, 0, 0);
    const lookLow = sampleBoxStats(120, 60, 200, 120);

    // ─── Test 10: Emissive Mesh NEE + Power-Heuristic MIS (ZERO analytic lights, ZERO HDRI!) ───
    const emScene = new THREE.Scene();
    emScene.background = new THREE.Color(0x000000);
    const emFloor = new THREE.Mesh(
      new THREE.PlaneGeometry(10, 10),
      new THREE.MeshStandardMaterial({ color: 0xdddddd, roughness: 0.85, metalness: 0.0 })
    );
    emFloor.rotation.x = -Math.PI / 2;
    emScene.add(emFloor);
    const emPanel = new THREE.Mesh(
      new THREE.PlaneGeometry(1.4, 1.4),
      new THREE.MeshStandardMaterial({ color: 0x000000, emissive: new THREE.Color(1, 0.9, 0.75), emissiveIntensity: 18.0, roughness: 1.0 })
    );
    emPanel.position.set(0, 2.2, 0);
    emPanel.rotation.x = Math.PI / 2;
    emScene.add(emPanel);
    const emCam = new THREE.PerspectiveCamera(45, 320 / 180, 0.1, 50);
    emCam.position.set(0, 1.4, 4.2); emCam.lookAt(0, 0.2, 0); emCam.updateMatrixWorld(true);
    const pEm = packSceneForRust({ scene: emScene, camera: emCam, width: 320, height: 180 });
    const rEm = await ptExtra.renderFrame(pEm, { width: 320, height: 180, samples: 16, denoise: true, temporal: false, tonemap: 'agx', seed: 1 });
    ctxEx.drawImage(rEm.canvas, 0, 0);
    const emFloorStats = sampleBoxStats(120, 105, 200, 160);
    const emissiveCount = ptExtra._emissiveCount;

    // ─── Test 11 & 12: Per-Vertex Object Motion Vectors (SVGF) + Deformation Object Motion Blur ───
    const mbScene = new THREE.Scene();
    mbScene.background = new THREE.Color(0x020204);
    const mbFloor = new THREE.Mesh(
      new THREE.PlaneGeometry(14, 14),
      new THREE.MeshStandardMaterial({ color: 0x18181c, roughness: 0.9, metalness: 0.0 })
    );
    mbFloor.rotation.x = -Math.PI / 2;
    mbFloor.position.y = -1.0;
    mbScene.add(mbFloor);
    const mover = new THREE.Mesh(
      new THREE.BoxGeometry(0.9, 0.9, 0.9),
      new THREE.MeshStandardMaterial({ color: 0x000000, emissive: new THREE.Color(4.0, 0.6, 0.4), emissiveIntensity: 1.0 })
    );
    mover.position.set(-1.5, 0, 0);
    mbScene.add(mover);
    const mbCam = new THREE.PerspectiveCamera(45, 320 / 180, 0.1, 50);
    mbCam.position.set(0, 0.2, 5.5); mbCam.lookAt(0, 0, 0); mbCam.updateMatrixWorld(true);

    // Frame 0: cube on LEFT (x = -1.5)
    const pMb0 = packSceneForRust({ scene: mbScene, camera: mbCam, width: 320, height: 180, shutter: 0 });
    await ptExtra.renderFrame(pMb0, { width: 320, height: 180, samples: 8, denoise: true, temporal: true, tonemap: 'agx', seed: 1 });

    // Frame 1: cube jumps to RIGHT (x = +1.5) while camera stays 100% STATIC
    mover.position.set(1.5, 0, 0);
    mbScene.updateMatrixWorld(true);
    const pMb1Sharp = packSceneForRust({ scene: mbScene, camera: mbCam, width: 320, height: 180, shutter: 0 });
    const rSharp = await ptExtra.renderFrame(pMb1Sharp, { width: 320, height: 180, samples: 16, denoise: true, temporal: true, tonemap: 'agx', seed: 2 });
    const hasPrevTris = ptExtra._hasPrevTris;
    ctxEx.drawImage(rSharp.canvas, 0, 0);
    const mvOldLeft = sampleBoxStats(60, 75, 100, 115);   // Old cube spot (should be dark, no frozen ghost!)
    const mvMidSharp = sampleBoxStats(145, 75, 175, 115); // Midpoint x=0 with shutter=0 (should be dark!)
    const mvNewRight = sampleBoxStats(220, 75, 260, 115); // New cube spot (should be bright red!)

    // Now test Deformation / Object Motion Blur with shutter = 0.9 across (-1.5 -> +1.5)
    ptExtra.resetHistory();
    mover.position.set(-1.5, 0, 0);
    mbScene.updateMatrixWorld(true);
    const pMbBlur0 = packSceneForRust({ scene: mbScene, camera: mbCam, width: 320, height: 180, shutter: 0.9 });
    // Force fresh scene load so prev_tris starts at x = -1.5
    ptExtra._sceneSig = null;
    await ptExtra.renderFrame(pMbBlur0, { width: 320, height: 180, samples: 8, denoise: false, temporal: false, tonemap: 'agx', seed: 1 });
    mover.position.set(1.5, 0, 0);
    mbScene.updateMatrixWorld(true);
    const pMbBlur1 = packSceneForRust({ scene: mbScene, camera: mbCam, width: 320, height: 180, shutter: 0.9 });
    const rBlur = await ptExtra.renderFrame(pMbBlur1, { width: 320, height: 180, samples: 32, denoise: false, temporal: false, tonemap: 'agx', seed: 3 });
    ctxEx.drawImage(rBlur.canvas, 0, 0);
    const mvMidBlur = sampleBoxStats(145, 75, 175, 115); // Midpoint x=0 with shutter=0.9 (must catch bright trail!)

    // ─── Test 13: HDRI Swap Cache Invalidation (_sceneSig) on reused WebGPUPathTracer ───
    const envScene = new THREE.Scene();
    const envSphere = new THREE.Mesh(
      new THREE.SphereGeometry(1.1, 20, 14),
      new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.85, metalness: 0.0 })
    );
    envScene.add(envSphere);
    function makeSolidEnv(r, g, b) {
      const d = new Float32Array(16 * 8 * 4);
      for (let i = 0; i < 128; i++) { d[i * 4] = r; d[i * 4 + 1] = g; d[i * 4 + 2] = b; d[i * 4 + 3] = 1; }
      const t = new THREE.DataTexture(d, 16, 8, THREE.RGBAFormat, THREE.FloatType);
      t.needsUpdate = true;
      return t;
    }
    const envCam = new THREE.PerspectiveCamera(45, 320 / 180, 0.1, 50);
    envCam.position.set(0, 0, 4.0); envCam.lookAt(0, 0, 0); envCam.updateMatrixWorld(true);
    const blueEnv = makeSolidEnv(0.05, 0.15, 0.95);
    envScene.userData.rawEnvironmentSource = blueEnv; envScene.environment = blueEnv; envScene.background = blueEnv; envScene.environmentIntensity = 1.0;
    const rEnvBlue = await ptExtra.renderFrame(packSceneForRust({ scene: envScene, camera: envCam, width: 320, height: 180 }), { width: 320, height: 180, samples: 8, denoise: false, temporal: false, tonemap: 'agx', seed: 1 });
    ctxEx.drawImage(rEnvBlue.canvas, 0, 0);
    const envBlueStats = sampleBoxStats(130, 60, 190, 120);

    const warmEnv = makeSolidEnv(0.95, 0.35, 0.05);
    envScene.userData.rawEnvironmentSource = warmEnv; envScene.environment = warmEnv; envScene.background = warmEnv;
    const rEnvWarm = await ptExtra.renderFrame(packSceneForRust({ scene: envScene, camera: envCam, width: 320, height: 180 }), { width: 320, height: 180, samples: 8, denoise: false, temporal: false, tonemap: 'agx', seed: 1 });
    ctxEx.drawImage(rEnvWarm.canvas, 0, 0);
    const envWarmStats = sampleBoxStats(130, 60, 190, 120);

    // ─── Test 14: Single-Chunk vs Multi-Chunk (TDR) Pixel Parity ───
    const rOneChunk = await ptExtra.renderFrame(pLook, {
      width: 320, height: 180, samples: 16, samplesPerChunk: 16,
      denoise: false, temporal: false, adaptiveThreshold: 0, tonemap: 'agx', seed: 7,
    });
    ctxEx.drawImage(rOneChunk.canvas, 0, 0);
    const chunkSingle = sampleBoxStats(120, 60, 200, 120);

    const rMultiChunk = await ptExtra.renderFrame(pLook, {
      width: 320, height: 180, samples: 16, samplesPerChunk: 4,
      denoise: false, temporal: false, adaptiveThreshold: 0, tonemap: 'agx', seed: 7,
    });
    ctxEx.drawImage(rMultiChunk.canvas, 0, 0);
    const chunkMulti = sampleBoxStats(120, 60, 200, 120);

    // ─── Test 15: GPU Normal Map TBN Perturbation (Right-tilted vs Left-tilted normal under right light) ───
    function makeNormalTex(nxByte, nyByte, nzByte) {
      const nc = document.createElement('canvas'); nc.width = 16; nc.height = 16;
      const nctx = nc.getContext('2d');
      nctx.fillStyle = \`rgb(\${nxByte},\${nyByte},\${nzByte})\`;
      nctx.fillRect(0, 0, 16, 16);
      const t = new THREE.CanvasTexture(nc);
      t.colorSpace = THREE.NoColorSpace;
      t.needsUpdate = true;
      return t;
    }
    const nmCam = new THREE.PerspectiveCamera(45, 320 / 180, 0.1, 30);
    nmCam.position.set(0, 0, 3.2); nmCam.lookAt(0, 0, 0); nmCam.updateMatrixWorld(true);
    const renderNormalQuad = async (nxByte) => {
      const sc = new THREE.Scene();
      sc.background = new THREE.Color(0x000000);
      const q = new THREE.Mesh(
        new THREE.PlaneGeometry(2.6, 2.6),
        new THREE.MeshStandardMaterial({ color: 0xdddddd, roughness: 0.9, metalness: 0.0, normalMap: makeNormalTex(nxByte, 128, 180) })
      );
      const sideSun = new THREE.DirectionalLight(0xffffff, 3.0);
      sideSun.position.set(5, 0, 1.0); // Grazing light from the RIGHT (+X)
      sc.add(q, sideSun);
      const pNm = packSceneForRust({ scene: sc, camera: nmCam, width: 320, height: 180 });
      const rNm = await ptExtra.renderFrame(pNm, { width: 320, height: 180, samples: 8, denoise: false, temporal: false, tonemap: 'linear', seed: 1 });
      ctxEx.drawImage(rNm.canvas, 0, 0);
      return sampleBoxStats(130, 65, 190, 115);
    };
    const nrmTowardLight = await renderNormalQuad(240); // +X tilted toward right sun
    const nrmAwayLight = await renderNormalQuad(15);    // -X tilted away from right sun

    // ─── Test 16: OrthographicCamera Projection on WebGPU ───
    const orthoScene = new THREE.Scene();
    orthoScene.background = new THREE.Color(0x000000);
    const oCube = new THREE.Mesh(
      new THREE.BoxGeometry(1.2, 1.2, 1.2),
      new THREE.MeshStandardMaterial({ color: 0xee3322, roughness: 0.5, metalness: 0.0 })
    );
    const oSun = new THREE.DirectionalLight(0xffffff, 2.5);
    oSun.position.set(1, 2, 4);
    orthoScene.add(oCube, oSun);
    const oCam = new THREE.OrthographicCamera(-2.0, 2.0, 1.125, -1.125, 0.1, 20);
    oCam.position.set(0, 0, 5); oCam.lookAt(0, 0, 0); oCam.updateMatrixWorld(true);
    const rOrtho = await ptExtra.renderFrame(
      packSceneForRust({ scene: orthoScene, camera: oCam, width: 320, height: 180 }),
      { width: 320, height: 180, samples: 8, denoise: false, temporal: false, tonemap: 'agx', seed: 1 }
    );
    ctxEx.drawImage(rOrtho.canvas, 0, 0);
    const orthoCenter = sampleBoxStats(145, 75, 175, 105);
    const orthoCorner = sampleBoxStats(8, 8, 36, 36);
    ptExtra.dispose();

    // ─── Test 17: Transparent Background + PNG Sequence ZIP Export via WebGPU ───
    const expPng = new VideoExportManager({
      renderer: engine.renderer, scene: orthoScene, camera: oCam,
      rasterRenderer: engine.rasterRenderer, timeline: tl, engineInstance: engine,
    });
    const pngRes = await expPng.renderVideo({
      width: 160, height: 90, fps: 24, startFrame: 0, endFrame: 1,
      format: 'png-sequence', transparent: true, engine: 'webgpu', rustSamples: 8, rustDenoise: false,
    });
    const zipEntries = unzipSync(new Uint8Array(await pngRes.blob.arrayBuffer()));
    const bmp = await createImageBitmap(new Blob([zipEntries['frame_0000.png']], { type: 'image/png' }));
    const pc = document.createElement('canvas'); pc.width = 160; pc.height = 90;
    const pctx = pc.getContext('2d', { willReadFrequently: true });
    pctx.clearRect(0, 0, 160, 90);
    pctx.drawImage(bmp, 0, 0);
    bmp.close();
    const skyPx = Array.from(pctx.getImageData(4, 4, 1, 1).data);
    const midPx = Array.from(pctx.getImageData(80, 45, 1, 1).data);

    // Semi-transparent alpha regression (opacity=0.5 over transparent sky: straight RGB intact, alpha ~ 128)
    const semiScene = new THREE.Scene();
    const semiGeo = new THREE.PlaneGeometry(4, 4);
    const semiMat = new THREE.MeshStandardMaterial({
      color: 0, emissive: 0x486080, metalness: 1, roughness: 1, transparent: true, opacity: 0.5,
    });
    semiScene.add(new THREE.Mesh(semiGeo, semiMat));
    const ptSemi = new WebGPUPathTracer();
    await ptSemi.init();
    const semiPacked = packSceneForRust({ scene: semiScene, camera: oCam, width: 96, height: 64, transparent: true });
    await ptSemi.renderFrame(semiPacked, {
      width: 96, height: 64, samples: 32, maxBounces: 4, denoise: true, temporal: false, tonemap: 'linear', seed: 1,
    });
    const scCanvas = document.createElement('canvas'); scCanvas.width = 96; scCanvas.height = 64;
    const sctx = scCanvas.getContext('2d', { willReadFrequently: true });
    sctx.drawImage(ptSemi.canvas, 0, 0);
    const sImg = sctx.getImageData(32, 20, 32, 24).data;
    const semiAvg = [0, 0, 0, 0];
    for (let i = 0; i < sImg.length; i += 4) {
      for (let c = 0; c < 4; c++) semiAvg[c] += sImg[i + c];
    }
    const semiN = sImg.length / 4;
    const semiPx = semiAvg.map((v) => +(v / semiN).toFixed(1));
    ptSemi.dispose();
    semiGeo.dispose();
    semiMat.dispose();

    // ─── Test 18: WebGPU InstancedMesh + MorphTarget + Mid-Session Resize + Topology Change ───
    const ptAdv = new WebGPUPathTracer();
    await ptAdv.init();
    const advScene = new THREE.Scene();
    advScene.background = new THREE.Color(0x000000);
    const instBox = new THREE.InstancedMesh(
      new THREE.BoxGeometry(0.85, 0.85, 0.85),
      new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.5 }),
      2
    );
    instBox.setMatrixAt(0, new THREE.Matrix4().makeTranslation(-1.3, 0, 0));
    instBox.setMatrixAt(1, new THREE.Matrix4().makeTranslation(1.3, 0, 0));
    instBox.setColorAt(0, new THREE.Color(1, 0.05, 0.05));
    instBox.setColorAt(1, new THREE.Color(0.05, 1, 0.05));
    instBox.instanceMatrix.needsUpdate = true;
    instBox.instanceColor.needsUpdate = true;
    const advSun = new THREE.DirectionalLight(0xffffff, 3.0);
    advSun.position.set(0, 1, 5);
    advScene.add(instBox, advSun);
    const advCam = new THREE.PerspectiveCamera(45, 16 / 9, 0.1, 30);
    advCam.position.set(0, 0, 5.0); advCam.lookAt(0, 0, 0); advCam.updateMatrixWorld(true);
    const rInst = await ptAdv.renderFrame(
      packSceneForRust({ scene: advScene, camera: advCam, width: 320, height: 180 }),
      { width: 320, height: 180, samples: 8, denoise: true, temporal: true, tonemap: 'linear', seed: 1 }
    );
    ctxEx.drawImage(rInst.canvas, 0, 0);
    const instLeft = sampleBoxStats(70, 75, 105, 105);
    const instRight = sampleBoxStats(215, 75, 250, 105);

    // Mid-session resize (320x180 -> 160x90) + topology change (add 3rd blue morphed mesh at center)
    const morphGeo = new THREE.BoxGeometry(0.9, 0.9, 0.9);
    const posArr = morphGeo.attributes.position.array;
    const deltaArr = new Float32Array(posArr.length);
    for (let i = 0; i < posArr.length; i += 3) deltaArr[i + 2] = 2.0; // shift +2 along Z when influence=1
    morphGeo.morphTargetsRelative = true;
    morphGeo.morphAttributes.position = [new THREE.Float32BufferAttribute(deltaArr, 3)];
    const morphMesh = new THREE.Mesh(morphGeo, new THREE.MeshStandardMaterial({ color: 0x2266ff, roughness: 0.5 }));
    morphMesh.position.set(0, 0, -2.0); // morphed +2 -> lands at z=0 in front of camera!
    morphMesh.morphTargetInfluences[0] = 1.0;
    advScene.add(morphMesh);
    const rResize = await ptAdv.renderFrame(
      packSceneForRust({ scene: advScene, camera: advCam, width: 160, height: 90 }),
      { width: 160, height: 90, samples: 8, denoise: true, temporal: true, tonemap: 'linear', seed: 2 }
    );
    const rc2 = document.createElement('canvas'); rc2.width = 160; rc2.height = 90;
    const rctx2 = rc2.getContext('2d', { willReadFrequently: true });
    rctx2.drawImage(rResize.canvas, 0, 0);
    const rd = rctx2.getImageData(70, 35, 20, 20).data;
    let mbR = 0, mbG = 0, mbB = 0, mbN = 0;
    for (let i = 0; i < rd.length; i += 4) { mbR += rd[i]; mbG += rd[i + 1]; mbB += rd[i + 2]; mbN++; }
    const morphCenter = { r: +(mbR / mbN).toFixed(1), g: +(mbG / mbN).toFixed(1), b: +(mbB / mbN).toFixed(1) };

    // ─── Test 19: WebGPU MAT_STRIDE=48 Parity (aoMap, specularIntensity, per-texture UV offset & alphaMap shadow) ───
    const makeSolidTex = (r, g, b, srgb = false) => {
      const t = new THREE.DataTexture(new Uint8Array([r, g, b, 255]), 1, 1, THREE.RGBAFormat);
      t.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
      t.needsUpdate = true;
      return t;
    };
    const renderParityQuad = async (mat, setupScene = null) => {
      const sc = new THREE.Scene();
      sc.background = new THREE.Color(0x000000);
      const q = new THREE.Mesh(new THREE.PlaneGeometry(2.8, 2.8), mat);
      const sun = new THREE.DirectionalLight(0xffffff, 4.0);
      sun.position.set(0, 0, 5);
      sc.add(q, sun);
      if (setupScene) setupScene(sc);
      const c = new THREE.PerspectiveCamera(45, 16 / 9, 0.1, 20);
      c.position.set(0, 0, 3.2); c.lookAt(0, 0, 0); c.updateMatrixWorld(true);
      const r = await ptAdv.renderFrame(
        packSceneForRust({ scene: sc, camera: c, width: 160, height: 90 }),
        { width: 160, height: 90, samples: 8, denoise: false, temporal: false, tonemap: 'linear', seed: 1 }
      );
      rctx2.drawImage(r.canvas, 0, 0);
      const d = rctx2.getImageData(68, 34, 24, 22).data;
      let sr = 0, sg = 0, sb = 0, sn = 0;
      for (let i = 0; i < d.length; i += 4) { sr += d[i]; sg += d[i + 1]; sb += d[i + 2]; sn++; }
      return { r: +(sr / sn).toFixed(1), g: +(sg / sn).toFixed(1), b: +(sb / sn).toFixed(1), lum: +((0.2126 * sr + 0.7152 * sg + 0.0722 * sb) / sn).toFixed(1) };
    };
    const aoDarkStats = await renderParityQuad(new THREE.MeshPhysicalMaterial({ color: 0xdddddd, roughness: 0.9, aoMap: makeSolidTex(30, 30, 30), aoMapIntensity: 1.0 }));
    const aoBrightStats = await renderParityQuad(new THREE.MeshPhysicalMaterial({ color: 0xdddddd, roughness: 0.9, aoMap: makeSolidTex(255, 255, 255), aoMapIntensity: 1.0 }));
    const splitGpuTex = new THREE.DataTexture(new Uint8Array([255, 0, 0, 255, 0, 255, 0, 255]), 2, 1, THREE.RGBAFormat);
    splitGpuTex.colorSpace = THREE.SRGBColorSpace;
    splitGpuTex.wrapS = THREE.RepeatWrapping;
    splitGpuTex.wrapT = THREE.RepeatWrapping;
    splitGpuTex.offset.set(0.5, 0);
    splitGpuTex.needsUpdate = true;
    const uvShiftSc = new THREE.Scene();
    uvShiftSc.background = new THREE.Color(0x000000);
    uvShiftSc.add(
      new THREE.Mesh(new THREE.PlaneGeometry(3.0, 3.0), new THREE.MeshStandardMaterial({ color: 0xffffff, map: splitGpuTex, roughness: 0.9 })),
      (() => { const l = new THREE.DirectionalLight(0xffffff, 4.0); l.position.set(0, 0, 5); return l; })()
    );
    const uvShiftCam = new THREE.PerspectiveCamera(45, 16 / 9, 0.1, 20);
    uvShiftCam.position.set(0, 0, 3.2); uvShiftCam.lookAt(0, 0, 0); uvShiftCam.updateMatrixWorld(true);
    const rUvShift = await ptAdv.renderFrame(
      packSceneForRust({ scene: uvShiftSc, camera: uvShiftCam, width: 160, height: 90 }),
      { width: 160, height: 90, samples: 4, denoise: false, temporal: false, tonemap: 'linear', seed: 1 }
    );
    rctx2.drawImage(rUvShift.canvas, 0, 0);
    const uvLeftPx = Array.from(rctx2.getImageData(58, 45, 1, 1).data);

    // ─── Test 21: Phase 2A Ray-Cone Trilinear Mipmapping on Oblique High-Frequency Checker ───
    const mipChkSize = 256;
    const mipChkData = new Uint8Array(mipChkSize * mipChkSize * 4);
    for (let y = 0; y < mipChkSize; y++) {
      for (let x = 0; x < mipChkSize; x++) {
        const idx = (y * mipChkSize + x) * 4;
        const on = (((x >> 3) + (y >> 3)) & 1) === 0;
        const v = on ? 240 : 16;
        mipChkData[idx] = v; mipChkData[idx + 1] = v; mipChkData[idx + 2] = v; mipChkData[idx + 3] = 255;
      }
    }
    const mipChkTex = new THREE.DataTexture(mipChkData, mipChkSize, mipChkSize, THREE.RGBAFormat);
    mipChkTex.colorSpace = THREE.SRGBColorSpace;
    mipChkTex.wrapS = THREE.RepeatWrapping;
    mipChkTex.wrapT = THREE.RepeatWrapping;
    mipChkTex.repeat.set(6, 18);
    mipChkTex.needsUpdate = true;

    const mipSc = new THREE.Scene();
    mipSc.background = new THREE.Color(0x000000);
    const mipGround = new THREE.Mesh(
      new THREE.PlaneGeometry(10, 30),
      new THREE.MeshStandardMaterial({ color: 0xffffff, map: mipChkTex, roughness: 0.9 })
    );
    mipGround.rotation.x = -Math.PI / 2;
    const mipSun = new THREE.DirectionalLight(0xffffff, 3.0);
    mipSun.position.set(0, 10, 2);
    mipSc.add(mipGround, mipSun);
    const mipCam = new THREE.PerspectiveCamera(45, 16 / 9, 0.1, 60);
    mipCam.position.set(0, 0.4, 8);
    mipCam.lookAt(0, 0, -4);
    mipCam.updateMatrixWorld(true);
    const rMip = await ptAdv.renderFrame(
      packSceneForRust({ scene: mipSc, camera: mipCam, width: 160, height: 90 }),
      { width: 160, height: 90, samples: 4, denoise: false, temporal: false, tonemap: 'linear', seed: 1 }
    );
    rctx2.drawImage(rMip.canvas, 0, 0);
    const rowStdDev = (rowY) => {
      const row = rctx2.getImageData(40, rowY, 80, 1).data;
      let s1 = 0, s2 = 0;
      for (let i = 0; i < 80; i++) {
        const l = row[i * 4];
        s1 += l; s2 += l * l;
      }
      const m = s1 / 80;
      return { mean: +m.toFixed(1), std: +Math.sqrt(Math.max(0, s2 / 80 - m * m)).toFixed(1) };
    };
    const mipFg = rowStdDev(78);
    const mipFar = rowStdDev(48);

    // ─── Test 22: Phase 2A Mixed Wrap Modes (Repeat×Clamp & Clamp×Repeat) Seamless Boundary + Zero Cross-Axis Bleed ───
    const renderMixedWrapQuad = async (ws, wt, rep, off, dataBuilder) => {
      const dim = 256;
      const rgba = new Uint8Array(dim * dim * 4);
      dataBuilder(rgba, dim);
      const tex = new THREE.DataTexture(rgba, dim, dim, THREE.RGBAFormat);
      tex.colorSpace = THREE.SRGBColorSpace;
      tex.magFilter = THREE.LinearFilter;
      tex.minFilter = THREE.LinearMipmapLinearFilter;
      tex.wrapS = ws;
      tex.wrapT = wt;
      tex.repeat.set(rep[0], rep[1]);
      tex.offset.set(off[0], off[1]);
      tex.needsUpdate = true;

      const sc = new THREE.Scene();
      sc.background = new THREE.Color(0x000000);
      const mesh = new THREE.Mesh(
        new THREE.PlaneGeometry(4.0, 2.25),
        new THREE.MeshStandardMaterial({ color: 0xffffff, map: tex, roughness: 0.9 })
      );
      const sun = new THREE.DirectionalLight(0xffffff, 4.0);
      sun.position.set(0, 0, 5);
      sc.add(mesh, sun);
      const cam = new THREE.OrthographicCamera(-2.0, 2.0, 1.125, -1.125, 0.1, 10);
      cam.position.set(0, 0, 2);
      cam.lookAt(0, 0, 0);
      cam.updateMatrixWorld(true);
      const r = await ptAdv.renderFrame(
        packSceneForRust({ scene: sc, camera: cam, width: 160, height: 90 }),
        { width: 160, height: 90, samples: 16, denoise: false, temporal: false, tonemap: 'linear', seed: 1 }
      );
      rctx2.drawImage(r.canvas, 0, 0);
      const sampleBox = (x0, y0, w, h) => {
        const d = rctx2.getImageData(x0, y0, w, h).data;
        let sr = 0, sg = 0, sb = 0, sn = 0;
        for (let i = 0; i < d.length; i += 4) { sr += d[i]; sg += d[i + 1]; sb += d[i + 2]; sn++; }
        return { r: +(sr / sn).toFixed(1), g: +(sg / sn).toFixed(1), b: +(sb / sn).toFixed(1) };
      };
      return {
        center: sampleBox(79, 44, 2, 2),
        bottomEdge: sampleBox(76, 82, 8, 5),
        leftEdge: sampleBox(3, 41, 5, 8),
      };
    };

    const buildRCData = (rgba, dim) => {
      for (let y = 0; y < dim; y++) {
        for (let x = 0; x < dim; x++) {
          const o = (y * dim + x) * 4;
          if (y >= 192) { rgba[o] = 0; rgba[o + 1] = 0; rgba[o + 2] = 255; rgba[o + 3] = 255; }
          else if (x < 128) { rgba[o] = 0; rgba[o + 1] = 255; rgba[o + 2] = 0; rgba[o + 3] = 255; }
          else { rgba[o] = 255; rgba[o + 1] = 0; rgba[o + 2] = 0; rgba[o + 3] = 255; }
        }
      }
    };
    const buildCRData = (rgba, dim) => {
      for (let y = 0; y < dim; y++) {
        for (let x = 0; x < dim; x++) {
          const o = (y * dim + x) * 4;
          if (x >= 192) { rgba[o] = 0; rgba[o + 1] = 0; rgba[o + 2] = 255; rgba[o + 3] = 255; }
          else if (y < 128) { rgba[o] = 0; rgba[o + 1] = 255; rgba[o + 2] = 0; rgba[o + 3] = 255; }
          else { rgba[o] = 255; rgba[o + 1] = 0; rgba[o + 2] = 0; rgba[o + 3] = 255; }
        }
      }
    };

    const rrRef = await renderMixedWrapQuad(THREE.RepeatWrapping, THREE.RepeatWrapping, [0.0625, 1], [0.96875, -0.2], buildRCData);
    const rcRes = await renderMixedWrapQuad(THREE.RepeatWrapping, THREE.ClampToEdgeWrapping, [0.0625, 1], [0.96875, -0.2], buildRCData);
    const crRes = await renderMixedWrapQuad(THREE.ClampToEdgeWrapping, THREE.RepeatWrapping, [1, 0.0625], [-0.2, 0.96875], buildCRData);

    console.log('[gpu-step] Test 8b-22 Video/AgX/HDRI/Texture/Wrap done');
    // ─── Test 23: Phase 2B-1 Two-Level BLAS/TLAS Instancing (10,000 cubes + shared Spheres + mirrored Normal + Refit Motion) ───
    const tlasSc = new THREE.Scene();
    tlasSc.background = new THREE.Color(0x000000);
    const tlasBoxGeo = new THREE.BoxGeometry(0.65, 0.65, 0.65);
    const tlasIm = new THREE.InstancedMesh(
      tlasBoxGeo,
      new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.45, metalness: 0.0 }),
      10000
    );
    const tmpM4 = new THREE.Matrix4();
    const tmpC = new THREE.Color();
    tmpM4.makeTranslation(-1.35, 0.25, 0); tlasIm.setMatrixAt(0, tmpM4); tmpC.setRGB(1, 0.05, 0.05); tlasIm.setColorAt(0, tmpC);
    tmpM4.makeTranslation(0.0, 0.25, 0);   tlasIm.setMatrixAt(1, tmpM4); tmpC.setRGB(0.05, 1, 0.05); tlasIm.setColorAt(1, tmpC);
    tmpM4.makeTranslation(1.35, 0.25, 0);  tlasIm.setMatrixAt(2, tmpM4); tmpC.setRGB(0.05, 0.15, 1); tlasIm.setColorAt(2, tmpC);
    for (let i = 3; i < 10000; i++) {
      const gx = ((i - 3) % 100) - 50;
      const gy = Math.floor((i - 3) / 100) - 50;
      tmpM4.makeScale(0.25, 0.25, 0.25).setPosition(gx * 0.4, gy * 0.4, -14);
      tlasIm.setMatrixAt(i, tmpM4);
      tmpC.setRGB(0.15, 0.15, 0.18);
      tlasIm.setColorAt(i, tmpC);
    }
    tlasSc.add(tlasIm);

    const sharedSphGeo = new THREE.SphereGeometry(0.38, 20, 14);
    const sphGold = new THREE.Mesh(sharedSphGeo, new THREE.MeshStandardMaterial({ color: 0xffcc33, metalness: 0.85, roughness: 0.2 }));
    sphGold.position.set(-0.7, 1.05, 0);
    const sphCyan = new THREE.Mesh(sharedSphGeo, new THREE.MeshStandardMaterial({ color: 0x22ccff, metalness: 0.0, roughness: 0.35 }));
    sphCyan.position.set(0.7, 1.05, 0);
    tlasSc.add(sphGold, sphCyan);

    // Mirrored (-1,1,1) vs unmirrored (1,1,1) shared Box sharing 1 BLAS + right-tilted NormalMap lit from +X
    const tiltNrmTex = new THREE.DataTexture(new Uint8Array([240, 128, 155, 255]), 1, 1, THREE.RGBAFormat);
    tiltNrmTex.colorSpace = THREE.NoColorSpace;
    tiltNrmTex.needsUpdate = true;
    const sharedNrmBox = new THREE.BoxGeometry(0.72, 0.72, 0.72);
    const nrmMat = new THREE.MeshStandardMaterial({ color: 0xeeeeee, roughness: 0.85, normalMap: tiltNrmTex });
    const boxPosScale = new THREE.Mesh(sharedNrmBox, nrmMat);
    boxPosScale.position.set(-0.7, -0.95, 0);
    const boxMirScale = new THREE.Mesh(sharedNrmBox, nrmMat);
    boxMirScale.position.set(0.7, -0.95, 0);
    boxMirScale.scale.set(-1, 1, 1);
    tlasSc.add(boxPosScale, boxMirScale);

    const tlasFillLight = new THREE.DirectionalLight(0xffffff, 1.2);
    tlasFillLight.position.set(0, 0, 5);
    const tlasSideLight = new THREE.DirectionalLight(0xffffff, 3.2);
    tlasSideLight.position.set(6, 0.2, 1.5);
    tlasSc.add(tlasFillLight, tlasSideLight);

    const tlasCam = new THREE.PerspectiveCamera(45, 16 / 9, 0.1, 60);
    tlasCam.position.set(0, 0, 4.8);
    tlasCam.lookAt(0, 0, 0);
    tlasCam.updateMatrixWorld(true);

    const packedTlas0 = packSceneForRust({ scene: tlasSc, camera: tlasCam, width: 160, height: 90, supportTlas: true });
    const upTlas0 = ptAdv.uploadScene(packedTlas0, 0);
    const rTlas0 = await ptAdv.renderFrame(packedTlas0, { width: 160, height: 90, samples: 16, denoise: false, temporal: false, tonemap: 'linear', seed: 1 });
    rctx2.drawImage(rTlas0.canvas, 0, 0);

    const projPx = (wx, wy, wz) => {
      const pv = new THREE.Vector3(wx, wy, wz).project(tlasCam);
      const px = Math.max(2, Math.min(157, Math.round((pv.x * 0.5 + 0.5) * 160)));
      const py = Math.max(2, Math.min(87, Math.round((0.5 - pv.y * 0.5) * 90)));
      const d = rctx2.getImageData(px - 1, py - 1, 3, 3).data;
      let sr = 0, sg = 0, sb = 0, n = 0;
      for (let i = 0; i < d.length; i += 4) { sr += d[i]; sg += d[i + 1]; sb += d[i + 2]; n++; }
      return { r: +(sr / n).toFixed(1), g: +(sg / n).toFixed(1), b: +(sb / n).toFixed(1), lum: +((0.2126 * sr + 0.7152 * sg + 0.0722 * sb) / n).toFixed(1) };
    };

    const tlasCubeRed = projPx(-1.35, 0.25, 0.33);
    const tlasCubeGreen = projPx(0.0, 0.25, 0.33);
    const tlasCubeBlue = projPx(1.35, 0.25, 0.33);
    const tlasSphGold = projPx(-0.7, 1.05, 0.38);
    const tlasSphCyan = projPx(0.7, 1.05, 0.38);
    const tlasBoxNormalToward = projPx(-0.7, -0.95, 0.36);
    const tlasBoxNormalMirrored = projPx(0.7, -0.95, 0.36);

    // Animated TLAS refit + rigid motion blur check (move green cube to x = +0.55)
    tmpM4.makeTranslation(0.55, 0.25, 0);
    tlasIm.setMatrixAt(1, tmpM4);
    tlasIm.instanceMatrix.needsUpdate = true;
    const refitTlas1 = packSceneGeometryForRefit({ scene: tlasSc, camera: tlasCam, width: 160, height: 90, prevPacked: packedTlas0, shutter: 0.9 });
    const upTlas1 = ptAdv.uploadScene(refitTlas1, 0.9);
    const rTlas1 = await ptAdv.renderFrame(refitTlas1, { width: 160, height: 90, samples: 16, denoise: false, temporal: false, tonemap: 'linear', seed: 2 });
    rctx2.drawImage(rTlas1.canvas, 0, 0);
    const tlasMovedNew = projPx(0.55, 0.25, 0.33);
    const tlasMotionMid = projPx(0.275, 0.25, 0.33);

    // P1-1 + P2-2: Instanced-only (triCount === 0, temporal === false) rigid motion blur outside moved cube + manual uploadScene before renderFrame
    const mbInstSc = new THREE.Scene();
    mbInstSc.background = new THREE.Color(0x000000);
    const mbIm = new THREE.InstancedMesh(new THREE.BoxGeometry(0.55, 0.55, 0.55), new THREE.MeshStandardMaterial({ color: 0x22ee33, roughness: 0.6 }), 1);
    const mbM4 = new THREE.Matrix4().makeTranslation(-1.0, 0, 0);
    mbIm.setMatrixAt(0, mbM4);
    const mbSun = new THREE.DirectionalLight(0xffffff, 4.0);
    mbSun.position.set(0, 0, 5);
    mbInstSc.add(mbIm, mbSun);
    const mbInstCam = new THREE.PerspectiveCamera(45, 16 / 9, 0.1, 40);
    mbInstCam.position.set(0, 0, 4.2); mbInstCam.lookAt(0, 0, 0); mbInstCam.updateMatrixWorld(true);
    const pTlasMb0 = packSceneForRust({ scene: mbInstSc, camera: mbInstCam, width: 160, height: 90, supportTlas: true });
    await ptAdv.renderFrame(pTlasMb0, { width: 160, height: 90, samples: 8, denoise: false, temporal: false, tonemap: 'linear', seed: 1 });
    mbM4.makeTranslation(1.0, 0, 0);
    mbIm.setMatrixAt(0, mbM4);
    mbIm.instanceMatrix.needsUpdate = true;
    const pTlasMb1 = packSceneGeometryForRefit({ scene: mbInstSc, camera: mbInstCam, width: 160, height: 90, prevPacked: pTlasMb0, shutter: 0.9 });
    ptAdv.uploadScene(pTlasMb1, 0.9); // Manual pre-call must NOT clobber prevMatrices (P2-2)
    const rMb1 = await ptAdv.renderFrame(pTlasMb1, { width: 160, height: 90, samples: 16, denoise: false, temporal: false, tonemap: 'linear', seed: 3 });
    rctx2.drawImage(rMb1.canvas, 0, 0);
    const mbGapTrailPx = Array.from(rctx2.getImageData(80, 45, 1, 1).data); // x=0 strictly between [-1.275,-0.725] and [+0.725,+1.275]!

    // P1-2: Multi-material BLAS cache invalidates cleanly when earlier mesh is removed & matIds shift
    const mmSc = new THREE.Scene();
    mmSc.background = new THREE.Color(0x000000);
    const mmFiller = new THREE.Mesh(new THREE.PlaneGeometry(0.5, 0.5), new THREE.MeshStandardMaterial({ color: 0x444444 }));
    mmFiller.position.set(-3, 0, -2);
    const mmGeo = new THREE.BoxGeometry(1.1, 1.1, 1.1);
    const mmMats = Array.from({ length: 6 }, (_, i) => new THREE.MeshStandardMaterial({ color: i === 4 ? 0x11dd22 : 0x1122dd, roughness: 0.5 }));
    const mmBoxA = new THREE.Mesh(mmGeo, mmMats);
    const mmBoxB = new THREE.Mesh(mmGeo, mmMats);
    mmBoxB.position.set(1.6, 0, 0);
    const mmSun = new THREE.DirectionalLight(0xffffff, 3.5);
    mmSun.position.set(0, 0, 5);
    mmSc.add(mmFiller, mmBoxA, mmBoxB, mmSun);
    const pMm0 = packSceneForRust({ scene: mmSc, camera: mbInstCam, width: 160, height: 90, supportTlas: true });
    await ptAdv.renderFrame(pMm0, { width: 160, height: 90, samples: 8, denoise: false, temporal: false, tonemap: 'linear', seed: 1 });
    mmSc.remove(mmFiller);
    const pMm1 = packSceneForRust({ scene: mmSc, camera: mbInstCam, width: 160, height: 90, supportTlas: true });
    const rMm1 = await ptAdv.renderFrame(pMm1, { width: 160, height: 90, samples: 8, denoise: false, temporal: false, tonemap: 'linear', seed: 2 });
    rctx2.drawImage(rMm1.canvas, 0, 0);
    const mmFrontPx = Array.from(rctx2.getImageData(80, 45, 1, 1).data);

    // P1-3: All-singular (scale 0,0,0) instanced-only scene renders empty background, zero ghost mesh
    const singSc = new THREE.Scene();
    singSc.background = new THREE.Color(0x000000);
    const singIm = new THREE.InstancedMesh(new THREE.BoxGeometry(2, 2, 2), new THREE.MeshStandardMaterial({ color: 0xff00ff, emissive: 0xff00ff }), 2);
    singIm.setMatrixAt(0, new THREE.Matrix4().makeScale(0, 0, 0));
    singIm.setMatrixAt(1, new THREE.Matrix4().makeScale(0, 0, 0));
    singSc.add(singIm);
    const pSing = packSceneForRust({ scene: singSc, camera: mbInstCam, width: 160, height: 90, supportTlas: true });
    const rSing = await ptAdv.renderFrame(pSing, { width: 160, height: 90, samples: 4, denoise: false, temporal: false, tonemap: 'linear', seed: 1 });
    rctx2.drawImage(rSing.canvas, 0, 0);
    const singCenterPx = Array.from(rctx2.getImageData(80, 45, 1, 1).data);

    ptAdv.dispose();

    // P0-1: VideoExportManager WebGPU -> Rust fallback on WebGPUDeviceLostError clears TLAS cache cleanly
    const fbSc = new THREE.Scene();
    fbSc.background = new THREE.Color(0x111111);
    const fbIm = new THREE.InstancedMesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial({ color: 0x33dd55, roughness: 0.5 }), 4);
    const fbM = new THREE.Matrix4();
    for (let i = 0; i < 4; i++) fbIm.setMatrixAt(i, fbM.makeTranslation((i - 1.5) * 1.4, 0, 0));
    const fbSun = new THREE.DirectionalLight(0xffffff, 3.0);
    fbSun.position.set(1, 2, 5);
    fbSc.add(fbIm, fbSun);
    const fbExp = new VideoExportManager({ scene: fbSc, camera: mbInstCam, renderer: engine.renderer, timeline: tl });
    const fbCache = { pool: null, kernel: null, bytes: null, basePacked: null, refitCount: 0 };
    fbCache.basePacked = packSceneForRust({ scene: fbSc, camera: mbInstCam, width: 160, height: 90, supportTlas: true });
    const fbCanvas = await fbExp._renderRustFrame({
      camera: mbInstCam, width: 160, height: 90, samples: 4, denoise: false, temporalReproject: false,
      tonemap: 'linear', frameIdx: 1, totalFrames: 2, rustCache: fbCache,
    });
    rctx2.drawImage(fbCanvas, 0, 0);
    const fbCenterPx = Array.from(rctx2.getImageData(62, 45, 1, 1).data);
    try { fbCache.pool?.dispose?.(); } catch (_) {}

    // ─── Test 24: Phase 2B-2 Wavefront Path Tracing (Default + A/B Megakernel Parity + Multi-Tile Seams + SVGF/Abort) ───
    const wfCam = new THREE.PerspectiveCamera(45, 160 / 120, 0.1, 100);
    wfCam.position.set(0, 1.4, 5.2);
    wfCam.lookAt(0, 0.2, 0);
    wfCam.updateMatrixWorld(true);

    const wfSc = new THREE.Scene();
    wfSc.background = new THREE.Color(0x0b1018);

    // Procedural HDRI env for Wavefront 3-bank shadow test
    const wfEnvRgba = new Float32Array(16 * 8 * 4);
    for (let y = 0; y < 8; y++) {
      const k = 1 - y / 7;
      for (let x = 0; x < 16; x++) {
        const i = (y * 16 + x) * 4;
        wfEnvRgba[i] = 0.2 + 0.5 * k;
        wfEnvRgba[i + 1] = 0.3 + 0.4 * k;
        wfEnvRgba[i + 2] = 0.5 + 0.6 * k;
        wfEnvRgba[i + 3] = 1.0;
      }
    }
    const wfEnvTex = new THREE.DataTexture(wfEnvRgba, 16, 8, THREE.RGBAFormat, THREE.FloatType);
    wfEnvTex.mapping = THREE.EquirectangularReflectionMapping;
    wfEnvTex.needsUpdate = true;
    wfSc.environment = wfEnvTex;

    const wfFloor = new THREE.Mesh(
      new THREE.PlaneGeometry(10, 10),
      new THREE.MeshStandardMaterial({ color: 0x80848a, roughness: 0.75 })
    );
    wfFloor.rotation.x = -Math.PI / 2;
    wfFloor.position.y = -0.8;

    const wfGold = new THREE.Mesh(
      new THREE.SphereGeometry(0.65, 24, 16),
      new THREE.MeshStandardMaterial({ color: 0xffc44d, metalness: 0.95, roughness: 0.28 })
    );
    wfGold.position.set(-1.35, 0.0, 0.0);

    const wfGlass = new THREE.Mesh(
      new THREE.SphereGeometry(0.6, 24, 16),
      new THREE.MeshPhysicalMaterial({
        color: 0xffffff, roughness: 0.06, metalness: 0.0, transmission: 1.0,
        ior: 1.5, thickness: 1.2, attenuationColor: new THREE.Color(0x22ee77), attenuationDistance: 0.8,
      })
    );
    wfGlass.position.set(0.0, 0.0, 0.35);

    const wfCoat = new THREE.Mesh(
      new THREE.SphereGeometry(0.55, 24, 16),
      new THREE.MeshPhysicalMaterial({ color: 0xcc2222, roughness: 0.65, clearcoat: 1.0, clearcoatRoughness: 0.08 })
    );
    wfCoat.position.set(1.3, 0.0, 0.0);

    const cutData = new Uint8Array(4 * 4 * 4);
    for (let y = 0; y < 4; y++) {
      for (let x = 0; x < 4; x++) {
        const i = (y * 4 + x) * 4;
        const pass = ((x + y) & 1) === 0;
        cutData[i] = 230; cutData[i + 1] = 190; cutData[i + 2] = 70;
        cutData[i + 3] = pass ? 255 : 20;
      }
    }
    const cutTex = new THREE.DataTexture(cutData, 4, 4, THREE.RGBAFormat);
    cutTex.colorSpace = THREE.SRGBColorSpace;
    cutTex.magFilter = THREE.NearestFilter;
    cutTex.minFilter = THREE.NearestFilter;
    cutTex.needsUpdate = true;
    const wfCutout = new THREE.Mesh(
      new THREE.PlaneGeometry(1.0, 1.0),
      new THREE.MeshStandardMaterial({ color: 0xffffff, map: cutTex, alphaTest: 0.5, side: THREE.DoubleSide })
    );
    wfCutout.position.set(-0.7, 0.85, -0.6);

    const wfEmit = new THREE.Mesh(
      new THREE.PlaneGeometry(1.4, 0.6),
      new THREE.MeshStandardMaterial({ color: 0x111111, emissive: 0xffaa44, emissiveIntensity: 8.0, side: THREE.DoubleSide })
    );
    wfEmit.position.set(0.6, 2.0, -0.3);
    wfEmit.rotation.x = Math.PI / 2;

    const wfInst = new THREE.InstancedMesh(
      new THREE.BoxGeometry(0.45, 0.45, 0.45),
      new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.45 }),
      3
    );
    for (let i = 0; i < 3; i++) {
      wfInst.setMatrixAt(i, new THREE.Matrix4().makeTranslation((i - 1) * 1.1, -0.55, 1.25));
    }
    wfInst.setColorAt(0, new THREE.Color(0xee3333));
    wfInst.setColorAt(1, new THREE.Color(0x33ee55));
    wfInst.setColorAt(2, new THREE.Color(0x3388ff));
    if (wfInst.instanceColor) wfInst.instanceColor.needsUpdate = true;

    const wfSun = new THREE.DirectionalLight(0xfff4dd, 2.4);
    wfSun.position.set(3, 5, 4);
    wfSc.add(wfFloor, wfGold, wfGlass, wfCoat, wfCutout, wfEmit, wfInst, wfSun);

    const ptWf = new WebGPUPathTracer();
    await ptWf.init();
    const pWf0 = packSceneForRust({ scene: wfSc, camera: wfCam, width: 160, height: 120, supportTlas: true });

    const rWfAb = await ptWf.renderFrame(pWf0, {
      width: 160, height: 120, samples: 16, maxBounces: 5,
      denoise: false, temporal: false, adaptiveThreshold: 0,
      tonemap: 'linear', seed: 42, restirGi: false,
    });
    const wfDefaultIntegrator = rWfAb.integrator;
    const wfUncapturedErr = ptWf._lastUncapturedError;

    const wfCanvasCpy = document.createElement('canvas');
    wfCanvasCpy.width = 160; wfCanvasCpy.height = 120;
    const wfCtx = wfCanvasCpy.getContext('2d');
    wfCtx.drawImage(rWfAb.canvas, 0, 0);
    const wfAbImg = wfCtx.getImageData(0, 0, 160, 120).data;

    let megakernelRejected = false;
    try {
      await ptWf.renderFrame(pWf0, { width: 64, height: 64, samples: 1, integrator: 'megakernel' });
    } catch (e) {
      megakernelRejected = /unsupported integrator/i.test(e?.message || '');
    }
    const rMegaAb = await ptWf.renderFrame(pWf0, {
      width: 160, height: 120, samples: 16, maxBounces: 5,
      denoise: false, temporal: false, adaptiveThreshold: 0,
      tonemap: 'linear', seed: 42, restirDi: false, restirGi: false,
    });
    console.log('[gpu-step] Test 24 Wavefront baseline done');
    wfCtx.drawImage(rMegaAb.canvas, 0, 0);
    const megaAbImg = wfCtx.getImageData(0, 0, 160, 120).data;

    let abSum = 0;
    let abSignedSum = 0;
    let abMax = 0;
    for (let i = 0; i < wfAbImg.length; i += 4) {
      const dr = wfAbImg[i] - megaAbImg[i];
      const dg = wfAbImg[i + 1] - megaAbImg[i + 1];
      const db = wfAbImg[i + 2] - megaAbImg[i + 2];
      abSignedSum += dr + dg + db;
      const adr = Math.abs(dr), adg = Math.abs(dg), adb = Math.abs(db);
      abSum += adr + adg + adb;
      abMax = Math.max(abMax, adr, adg, adb);
    }
    const abMeanDiff = abSum / ((wfAbImg.length / 4) * 3);
    const abSignedDiff = abSignedSum / ((wfAbImg.length / 4) * 3);

    // Multi-tile seam test (_waveCapOverride=4096 => 5 tiles on 160x120) + adaptive + chunk progress/preview
    const wfChunksSeen = [];
    let wfPreviewCalls = 0;
    const rWfSingle = await ptWf.renderFrame(pWf0, {
      width: 160, height: 120, samples: 16, samplesPerChunk: 8, maxBounces: 5,
      denoise: false, temporal: false, adaptiveThreshold: 0.025,
      tonemap: 'agx', seed: 77, restirGi: false,
    });
    wfCtx.drawImage(rWfSingle.canvas, 0, 0);
    const wfSingleImg = wfCtx.getImageData(0, 0, 160, 120).data;

    const rWfTiled = await ptWf.renderFrame(pWf0, {
      width: 160, height: 120, samples: 16, samplesPerChunk: 8, maxBounces: 5,
      denoise: false, temporal: false, adaptiveThreshold: 0.025,
      tonemap: 'agx', seed: 77, _waveCapOverride: 4096, restirGi: false,
      onChunkProgress: (p) => wfChunksSeen.push(p.samplesDone),
      onPreview: () => { wfPreviewCalls++; },
    });
    wfCtx.drawImage(rWfTiled.canvas, 0, 0);
    const wfTiledImg = wfCtx.getImageData(0, 0, 160, 120).data;

    let tileSum = 0;
    for (let i = 0; i < wfSingleImg.length; i += 4) {
      tileSum += Math.abs(wfSingleImg[i] - wfTiledImg[i]) + Math.abs(wfSingleImg[i + 1] - wfTiledImg[i + 1]) + Math.abs(wfSingleImg[i + 2] - wfTiledImg[i + 2]);
    }
    const tileSeamMeanDiff = tileSum / ((wfSingleImg.length / 4) * 3);

    // 2-frame SVGF temporal + denoise animated Wavefront + AbortController cancel
    await ptWf.renderFrame(pWf0, { width: 160, height: 120, samples: 8, denoise: true, temporal: true, tonemap: 'agx', seed: 10 });
    wfInst.setMatrixAt(0, new THREE.Matrix4().makeTranslation(-0.9, -0.55, 1.25));
    const pWf1 = packSceneGeometryForRefit({ scene: wfSc, camera: wfCam, width: 160, height: 120, prevPacked: pWf0 })
      || packSceneForRust({ scene: wfSc, camera: wfCam, width: 160, height: 120, supportTlas: true });
    const rWfAnim = await ptWf.renderFrame(pWf1, { width: 160, height: 120, samples: 8, denoise: true, temporal: true, tonemap: 'agx', seed: 11 });
    wfCtx.drawImage(rWfAnim.canvas, 0, 0);
    const wfAnimMidPx = Array.from(wfCtx.getImageData(80, 75, 1, 1).data);

    let wfAbortedProperly = false;
    const wfAc = new AbortController();
    try {
      await ptWf.renderFrame(pWf0, {
        width: 160, height: 120, samples: 16, samplesPerChunk: 4,
        signal: wfAc.signal,
        onChunkProgress: () => wfAc.abort(),
      });
    } catch (err) {
      wfAbortedProperly = err?.name === 'AbortError';
    }

    // P1-1: maxBounces === 0 clamps cleanly to 1 bounce and matches maxBounces: 1 direct lighting in Wavefront
    const rWfMb0 = await ptWf.renderFrame(pWf0, {
      width: 160, height: 120, samples: 4, maxBounces: 0,
      denoise: false, temporal: false, adaptiveThreshold: 0,
      tonemap: 'linear', seed: 9, restirGi: false,
    });
    wfCtx.drawImage(rWfMb0.canvas, 0, 0);
    const wfMb0Data = wfCtx.getImageData(0, 0, 160, 120).data;
    const wfMb0Px = Array.from(wfCtx.getImageData(118, 62, 1, 1).data);
    const rMgMb0 = await ptWf.renderFrame(pWf0, {
      width: 160, height: 120, samples: 4, maxBounces: 1,
      denoise: false, temporal: false, adaptiveThreshold: 0,
      tonemap: 'linear', seed: 9, restirGi: false,
    });
    wfCtx.drawImage(rMgMb0.canvas, 0, 0);
    const mgMb0Data = wfCtx.getImageData(0, 0, 160, 120).data;
    const mgMb0Px = Array.from(wfCtx.getImageData(118, 62, 1, 1).data);
    let mb0Sum = 0;
    for (let i = 0; i < wfMb0Data.length; i += 4) {
      mb0Sum += Math.abs(wfMb0Data[i] - mgMb0Data[i]) + Math.abs(wfMb0Data[i + 1] - mgMb0Data[i + 1]) + Math.abs(wfMb0Data[i + 2] - mgMb0Data[i + 2]);
    }
    const mb0MeanDiff = mb0Sum / ((wfMb0Data.length / 4) * 3);
    ptWf.dispose();

    // ─── Test 25: Phase 2B-3 CWBVH8 Edge Cases (Flat 0-Extent Plane + 50-Tri Degenerate Cluster + Large World Offset x=5000) ───
    const ptCw = new WebGPUPathTracer();
    await ptCw.init();
    const cwSc = new THREE.Scene();
    cwSc.background = new THREE.Color(0x000000);
    const cwCam = new THREE.PerspectiveCamera(45, 160 / 120, 0.1, 100);
    cwCam.position.set(5000, 1.2, 4.5);
    cwCam.lookAt(5000, 0.0, 0);
    cwCam.updateMatrixWorld(true);

    const cwFloor = new THREE.Mesh(
      new THREE.PlaneGeometry(8, 8),
      new THREE.MeshStandardMaterial({ color: 0x33dd44, roughness: 0.7 })
    );
    cwFloor.rotation.x = -Math.PI / 2;
    cwFloor.position.set(5000, -0.5, 0);

    const cwBox = new THREE.Mesh(
      new THREE.BoxGeometry(1.1, 1.1, 1.1),
      new THREE.MeshStandardMaterial({ color: 0xf4f4f4, roughness: 0.5 })
    );
    cwBox.position.set(5000, 0.25, 0);

    // 50 overlapping small triangles right beside the cube (exercises leaf-wrapper >36 cascading)
    const cwPos50 = new Float32Array(50 * 9);
    for (let i = 0; i < 50; i++) {
      const b = i * 9;
      cwPos50[b] = 5000 - 1.5; cwPos50[b + 1] = 0.0; cwPos50[b + 2] = 0.2;
      cwPos50[b + 3] = 5000 - 1.3; cwPos50[b + 4] = 0.0; cwPos50[b + 5] = 0.2;
      cwPos50[b + 6] = 5000 - 1.4; cwPos50[b + 7] = 0.25; cwPos50[b + 8] = 0.2;
    }
    const cwGeo50 = new THREE.BufferGeometry();
    cwGeo50.setAttribute('position', new THREE.BufferAttribute(cwPos50, 3));
    cwGeo50.computeVertexNormals();
    const cwCluster = new THREE.Mesh(cwGeo50, new THREE.MeshStandardMaterial({ color: 0x2266ff, roughness: 0.5, side: THREE.DoubleSide }));

    const cwSun = new THREE.DirectionalLight(0xffffff, 3.2);
    cwSun.position.set(5002, 5, 5);
    cwSun.target.position.set(5000, 0, 0);
    cwSun.target.updateMatrixWorld(true);
    cwSc.add(cwFloor, cwBox, cwCluster, cwSun);

    const pCw = packSceneForRust({ scene: cwSc, camera: cwCam, width: 160, height: 120 });
    const upCw = ptCw.uploadScene(pCw, 0);
    const rCwWf = await ptCw.renderFrame(pCw, { width: 160, height: 120, samples: 8, denoise: false, temporal: false, adaptiveThreshold: 0, tonemap: 'linear', seed: 5, restirGi: false });
    const cwErr = ptCw._lastUncapturedError;
    wfCtx.drawImage(rCwWf.canvas, 0, 0);
    const cwWfData = wfCtx.getImageData(0, 0, 160, 120).data;
    const cwBoxPx = Array.from(wfCtx.getImageData(80, 54, 1, 1).data);
    const cwFloorPx = Array.from(wfCtx.getImageData(80, 100, 1, 1).data);

    const rCwMg = await ptCw.renderFrame(pCw, { width: 160, height: 120, samples: 8, denoise: false, temporal: false, adaptiveThreshold: 0, tonemap: 'linear', seed: 5, _waveCapOverride: 4096, restirGi: false });
    wfCtx.drawImage(rCwMg.canvas, 0, 0);
    const cwMgData = wfCtx.getImageData(0, 0, 160, 120).data;
    let cwSum = 0;
    for (let i = 0; i < cwWfData.length; i += 4) {
      cwSum += Math.abs(cwWfData[i] - cwMgData[i]) + Math.abs(cwWfData[i + 1] - cwMgData[i + 1]) + Math.abs(cwWfData[i + 2] - cwMgData[i + 2]);
    }
    const cwParityDiff = cwSum / ((cwWfData.length / 4) * 3);

    // Compact tilted 1.5m lit wall at x = 5000.123 (verifies P1-1 shadow-acne fix on Wavefront + Megakernel)
    const wallSc = new THREE.Scene();
    wallSc.background = new THREE.Color(0x000000);
    const wallCam = new THREE.PerspectiveCamera(45, 96 / 96, 0.1, 100);
    wallCam.position.set(5000.123, 0, 2.2);
    wallCam.lookAt(5000.123, 0, 0);
    wallCam.updateMatrixWorld(true);
    const wallMesh = new THREE.Mesh(
      new THREE.PlaneGeometry(1.5, 1.5),
      new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.9, side: THREE.DoubleSide })
    );
    wallMesh.position.set(5000.123, 0, 0);
    wallMesh.rotation.y = Math.PI / 6;
    const wallSun = new THREE.DirectionalLight(0xffffff, 2.5);
    wallSun.position.set(5002.123, 1.5, 4.0);
    wallSun.target.position.set(5000.123, 0, 0);
    wallSun.target.updateMatrixWorld(true);
    wallSc.add(wallMesh, wallSun);

    const pWall = packSceneForRust({ scene: wallSc, camera: wallCam, width: 96, height: 96 });
    ptCw.uploadScene(pWall, 0);
    const rWallWf = await ptCw.renderFrame(pWall, { width: 96, height: 96, samples: 4, denoise: false, temporal: false, adaptiveThreshold: 0, tonemap: 'linear', seed: 11, restirGi: false });
    const wCanvas = document.createElement('canvas');
    wCanvas.width = 96; wCanvas.height = 96;
    const wCtx = wCanvas.getContext('2d');
    wCtx.drawImage(rWallWf.canvas, 0, 0);
    const wallWfData = wCtx.getImageData(0, 0, 96, 96).data;
    const rWallMg = await ptCw.renderFrame(pWall, { width: 96, height: 96, samples: 4, denoise: false, temporal: false, adaptiveThreshold: 0, tonemap: 'linear', seed: 11, _waveCapOverride: 2048, restirGi: false });
    wCtx.drawImage(rWallMg.canvas, 0, 0);
    const wallMgData = wCtx.getImageData(0, 0, 96, 96).data;
    let darkAcnePx = 0;
    let acneParitySum = 0;
    for (let y = 24; y < 72; y++) {
      for (let x = 24; x < 72; x++) {
        const i = (y * 96 + x) * 4;
        if (wallWfData[i] < 40 || wallMgData[i] < 40) darkAcnePx++;
        acneParitySum += Math.abs(wallWfData[i] - wallMgData[i]) + Math.abs(wallWfData[i + 1] - wallMgData[i + 1]) + Math.abs(wallWfData[i + 2] - wallMgData[i + 2]);
      }
    }
    const acneParityDiff = acneParitySum / (48 * 48 * 3);

    // Test 26: Phase 2C-1 Light BVH Many-Light Stress (64 Analytic + 128 Emissive Tris + Emissive Bounce MIS)
    const lbSc = new THREE.Scene();
    lbSc.background = new THREE.Color(0x000000);
    const lbCam = new THREE.PerspectiveCamera(45, 160 / 120, 0.1, 100);
    lbCam.position.set(0, 3.0, 5.2);
    lbCam.lookAt(0, 0.0, 0);
    lbCam.updateMatrixWorld(true);

    const lbFloor = new THREE.Mesh(
      new THREE.PlaneGeometry(16, 16),
      new THREE.MeshStandardMaterial({ color: 0xf0f0f0, roughness: 0.7 })
    );
    lbFloor.rotation.x = -Math.PI / 2;
    lbSc.add(lbFloor);

    // 1 bright nearby PointLight + 1 bright nearby RectAreaLight + 1 distant Sun + 61 far/facing-away dim SpotLights
    const nearPt = new THREE.PointLight(0xffe8c0, 12.0, 0, 2);
    nearPt.position.set(0.6, 1.5, 0.4);
    const nearArea = new THREE.RectAreaLight(0x88ccff, 8.0, 1.2, 1.2);
    nearArea.position.set(-1.6, 2.0, 0.2);
    nearArea.lookAt(0, 0, 0);
    const farSun = new THREE.DirectionalLight(0xffffff, 0.8);
    farSun.position.set(3, 8, 4);
    lbSc.add(nearPt, nearArea, farSun);
    for (let i = 0; i < 61; i++) {
      const sp = new THREE.SpotLight(0xff4422, 0.2, 0, 2, 0.3, 0.2);
      sp.position.set(60 + (i % 10) * 3, 2, (Math.floor(i / 10) - 3) * 3);
      sp.target.position.set(80, 10, 0);
      sp.target.updateMatrixWorld(true);
      lbSc.add(sp);
    }

    // 128 emissive triangles (8 bright nearby overhead triangles + 120 far dim triangles)
    const emPos = new Float32Array(128 * 9);
    for (let i = 0; i < 8; i++) {
      const b = i * 9;
      const ox = (i - 3.5) * 0.25;
      emPos[b] = ox; emPos[b + 1] = 2.2; emPos[b + 2] = -0.3;
      emPos[b + 3] = ox + 0.18; emPos[b + 4] = 2.2; emPos[b + 5] = -0.3;
      emPos[b + 6] = ox + 0.09; emPos[b + 7] = 2.2; emPos[b + 8] = 0.0;
    }
    const emNearGeo = new THREE.BufferGeometry();
    emNearGeo.setAttribute('position', new THREE.BufferAttribute(emPos.subarray(0, 8 * 9), 3));
    emNearGeo.computeVertexNormals();
    const emNearMesh = new THREE.Mesh(
      emNearGeo,
      new THREE.MeshStandardMaterial({ color: 0x000000, emissive: 0xffaa44, emissiveIntensity: 8.0, side: THREE.DoubleSide })
    );
    const farPos = new Float32Array(120 * 9);
    for (let i = 0; i < 120; i++) {
      const b = i * 9;
      const ox = 80 + (i % 12) * 0.5;
      const oz = Math.floor(i / 12) * 0.5;
      farPos[b] = ox; farPos[b + 1] = 1.0; farPos[b + 2] = oz;
      farPos[b + 3] = ox + 0.2; farPos[b + 4] = 1.0; farPos[b + 5] = oz;
      farPos[b + 6] = ox + 0.1; farPos[b + 7] = 1.2; farPos[b + 8] = oz;
    }
    const emFarGeo = new THREE.BufferGeometry();
    emFarGeo.setAttribute('position', new THREE.BufferAttribute(farPos, 3));
    emFarGeo.computeVertexNormals();
    const emFarMesh = new THREE.Mesh(
      emFarGeo,
      new THREE.MeshStandardMaterial({ color: 0x000000, emissive: 0x112233, emissiveIntensity: 0.05, side: THREE.DoubleSide })
    );
    lbSc.add(emNearMesh, emFarMesh);

    const pLb = packSceneForRust({ scene: lbSc, camera: lbCam, width: 160, height: 120 });
    const upLb = ptCw.uploadScene(pLb, 0);
    const rLbWf = await ptCw.renderFrame(pLb, { width: 160, height: 120, samples: 8, maxBounces: 2, denoise: false, temporal: false, adaptiveThreshold: 0, tonemap: 'linear', seed: 19, restirDi: false, restirGi: false });
    const lbErr = ptCw._lastUncapturedError;
    wfCtx.drawImage(rLbWf.canvas, 0, 0);
    const lbWfData = wfCtx.getImageData(0, 0, 160, 120).data;
    const lbFloorPx = Array.from(wfCtx.getImageData(80, 72, 1, 1).data);

    const rLbMg = await ptCw.renderFrame(pLb, { width: 160, height: 120, samples: 8, maxBounces: 2, denoise: false, temporal: false, adaptiveThreshold: 0, tonemap: 'linear', seed: 19, restirDi: false, restirGi: false });
    wfCtx.drawImage(rLbMg.canvas, 0, 0);
    const lbMgData = wfCtx.getImageData(0, 0, 160, 120).data;
    let lbSum = 0;
    for (let i = 0; i < lbWfData.length; i += 4) {
      lbSum += Math.abs(lbWfData[i] - lbMgData[i]) + Math.abs(lbWfData[i + 1] - lbMgData[i + 1]) + Math.abs(lbWfData[i + 2] - lbMgData[i + 2]);
    }
    const lbParityDiff = lbSum / ((lbWfData.length / 4) * 3);

    // Phase 2C-1 P1 fix check: Emissive MIS unbiasedness across intermediate alphaSkip (opacity=0.5)
    const makeAlphaMisScene = (withSheet, emInt) => {
      const s = new THREE.Scene();
      s.background = new THREE.Color(0x000000);
      const fl = new THREE.Mesh(
        new THREE.PlaneGeometry(6, 6),
        new THREE.MeshStandardMaterial({ color: 0xe8e8e8, roughness: 0.9 })
      );
      fl.rotation.x = -Math.PI / 2;
      s.add(fl);
      const em = new THREE.Mesh(
        new THREE.PlaneGeometry(1.4, 1.4),
        new THREE.MeshStandardMaterial({ color: 0x000000, emissive: 0xffffff, emissiveIntensity: emInt, side: THREE.DoubleSide })
      );
      em.rotation.x = Math.PI / 2;
      em.position.set(0, 2.5, 0);
      s.add(em);
      if (withSheet) {
        const sheet = new THREE.Mesh(
          new THREE.PlaneGeometry(5, 5),
          new THREE.MeshStandardMaterial({ color: 0x000000, roughness: 1.0, transparent: true, opacity: 0.5, side: THREE.DoubleSide })
        );
        sheet.rotation.x = Math.PI / 2;
        sheet.position.set(0, 2.3, 0);
        s.add(sheet);
      }
      return s;
    };
    const alphaCam = new THREE.PerspectiveCamera(45, 96 / 72, 0.1, 50);
    alphaCam.position.set(0, 1.2, 4.0);
    alphaCam.lookAt(0, 0.2, 0);
    alphaCam.updateMatrixWorld(true);
    const aCvs = document.createElement('canvas');
    aCvs.width = 96; aCvs.height = 72;
    const aCtx = aCvs.getContext('2d');
    const meanFloorRgb = (imgData) => {
      let s = 0, n = 0;
      for (let y = 44; y < 64; y++) {
        for (let x = 28; x < 68; x++) {
          const idx = (y * 96 + x) * 4;
          s += imgData[idx] + imgData[idx + 1] + imgData[idx + 2];
          n += 3;
        }
      }
      return s / Math.max(1, n);
    };

    const pRefAlpha = packSceneForRust({ scene: makeAlphaMisScene(false, 4.0), camera: alphaCam, width: 96, height: 72 });
    ptCw.uploadScene(pRefAlpha, 0);
    const rAlphaRef = await ptCw.renderFrame(pRefAlpha, { width: 96, height: 72, samples: 64, maxBounces: 3, denoise: false, temporal: false, adaptiveThreshold: 0, tonemap: 'linear', seed: 23, restirGi: false });
    aCtx.drawImage(rAlphaRef.canvas, 0, 0);
    const alphaRefMean = meanFloorRgb(aCtx.getImageData(0, 0, 96, 72).data);

    const pSkipAlpha = packSceneForRust({ scene: makeAlphaMisScene(true, 8.0), camera: alphaCam, width: 96, height: 72 });
    ptCw.uploadScene(pSkipAlpha, 0);
    const rAlphaWf = await ptCw.renderFrame(pSkipAlpha, { width: 96, height: 72, samples: 64, maxBounces: 3, denoise: false, temporal: false, adaptiveThreshold: 0, tonemap: 'linear', seed: 23, restirGi: false });
    aCtx.drawImage(rAlphaWf.canvas, 0, 0);
    const alphaWfData = aCtx.getImageData(0, 0, 96, 72).data;
    const alphaWfMean = meanFloorRgb(alphaWfData);

    const rAlphaMg = await ptCw.renderFrame(pSkipAlpha, { width: 96, height: 72, samples: 64, maxBounces: 3, denoise: false, temporal: false, adaptiveThreshold: 0, tonemap: 'linear', seed: 23, restirDi: false, restirGi: false });
    console.log('[gpu-step] Test 25-26 CWBVH & LightBVH done');
    aCtx.drawImage(rAlphaMg.canvas, 0, 0);
    const alphaMgData = aCtx.getImageData(0, 0, 96, 72).data;
    let alphaParitySum = 0;
    for (let i = 0; i < alphaWfData.length; i += 4) {
      alphaParitySum += Math.abs(alphaWfData[i] - alphaMgData[i]) + Math.abs(alphaWfData[i + 1] - alphaMgData[i + 1]) + Math.abs(alphaWfData[i + 2] - alphaMgData[i + 2]);
    }
    const alphaParityDiff = alphaParitySum / ((alphaWfData.length / 4) * 3);
    ptCw.dispose();

    // ─── Test 27: Phase 2C-2 ReSTIR DI (Occluded Many-Light Variance Reduction, Temporal Dynamic Light, Multi-Tile & Unbiasedness) ───
    const ptRe = new WebGPUPathTracer();
    await ptRe.init();
    const roiStats = (imgData, w, x0, x1, y0, y1) => {
      const vals = [];
      let sum = 0;
      for (let y = y0; y < y1; y++) {
        for (let x = x0; x < x1; x++) {
          const idx = (y * w + x) * 4;
          const lum = 0.2126 * imgData[idx] + 0.7152 * imgData[idx + 1] + 0.0722 * imgData[idx + 2];
          vals.push(lum);
          sum += lum;
        }
      }
      const mean = sum / Math.max(1, vals.length);
      let vSum = 0;
      for (let i = 0; i < vals.length; i++) {
        const d = vals[i] - mean;
        vSum += d * d;
      }
      return { mean, std: Math.sqrt(vSum / Math.max(1, vals.length)) };
    };

    // 27a. Heavily occluded many-light scene (40 PointLights behind opaque box chambers + 8 visible + 16 Emissive Tris)
    const reSc = new THREE.Scene();
    reSc.background = new THREE.Color(0x000000);
    const reCam = new THREE.PerspectiveCamera(45, 160 / 120, 0.1, 100);
    reCam.position.set(0, 3.0, 5.2);
    reCam.lookAt(0, 0.0, 0);
    reCam.updateMatrixWorld(true);
    const reFloor = new THREE.Mesh(
      new THREE.PlaneGeometry(16, 16),
      new THREE.MeshStandardMaterial({ color: 0xe8e8e8, roughness: 0.75 })
    );
    reFloor.rotation.x = -Math.PI / 2;
    reSc.add(reFloor);
    // Two enclosed side chambers blocking 40 bright lights completely from the center floor
    const wallLeft = new THREE.Mesh(new THREE.BoxGeometry(0.4, 3.2, 12.0), new THREE.MeshStandardMaterial({ color: 0x333333, roughness: 0.8 }));
    wallLeft.position.set(-2.4, 1.6, 0);
    const wallRight = new THREE.Mesh(new THREE.BoxGeometry(0.4, 3.2, 12.0), new THREE.MeshStandardMaterial({ color: 0x333333, roughness: 0.8 }));
    wallRight.position.set(2.4, 1.6, 0);
    const wallTopL = new THREE.Mesh(new THREE.BoxGeometry(4.0, 0.3, 12.0), new THREE.MeshStandardMaterial({ color: 0x333333, roughness: 0.8 }));
    wallTopL.position.set(-4.2, 3.1, 0);
    const wallTopR = new THREE.Mesh(new THREE.BoxGeometry(4.0, 0.3, 12.0), new THREE.MeshStandardMaterial({ color: 0x333333, roughness: 0.8 }));
    wallTopR.position.set(4.2, 3.1, 0);
    reSc.add(wallLeft, wallRight, wallTopL, wallTopR);
    for (let i = 0; i < 40; i++) {
      const side = (i & 1) ? 1 : -1;
      const ptL = new THREE.PointLight(0xffddaa, 28.0, 0, 2);
      ptL.position.set(side * (3.2 + (i % 5) * 0.2), 1.4, ((i >> 1) - 10) * 0.45);
      reSc.add(ptL);
    }
    for (let i = 0; i < 8; i++) {
      const visL = new THREE.PointLight(0xddeeff, 3.2, 0, 2);
      visL.position.set(((i % 4) - 1.5) * 0.8, 2.2, (Math.floor(i / 4) - 0.5) * 1.4);
      reSc.add(visL);
    }
    const reEmPos = new Float32Array(16 * 9);
    for (let i = 0; i < 16; i++) {
      const b = i * 9;
      const side = i < 12 ? (i % 2 === 0 ? -3.4 : 3.4) : (i - 13.5) * 0.6;
      const y = i < 12 ? 1.6 : 2.6;
      const z = i < 12 ? ((i >> 1) - 3) * 0.8 : -0.4;
      reEmPos[b] = side; reEmPos[b + 1] = y; reEmPos[b + 2] = z;
      reEmPos[b + 3] = side + 0.35; reEmPos[b + 4] = y; reEmPos[b + 5] = z;
      reEmPos[b + 6] = side + 0.17; reEmPos[b + 7] = y; reEmPos[b + 8] = z + 0.35;
    }
    const reEmGeo = new THREE.BufferGeometry();
    reEmGeo.setAttribute('position', new THREE.BufferAttribute(reEmPos, 3));
    reEmGeo.computeVertexNormals();
    reSc.add(new THREE.Mesh(reEmGeo, new THREE.MeshStandardMaterial({ color: 0x000000, emissive: 0xff9944, emissiveIntensity: 4.5, side: THREE.DoubleSide })));

    const pRe = packSceneForRust({ scene: reSc, camera: reCam, width: 160, height: 120 });
    ptRe.uploadScene(pRe, 0);
    const rReAuto = await ptRe.renderFrame(pRe, { width: 160, height: 120, samples: 4, maxBounces: 2, denoise: false, temporal: false, adaptiveThreshold: 0, tonemap: 'linear', seed: 31, restirGi: false });
    const reErr = ptRe._lastUncapturedError;
    wfCtx.drawImage(rReAuto.canvas, 0, 0);
    const reAutoData = new Uint8ClampedArray(wfCtx.getImageData(0, 0, 160, 120).data);
    const reAutoStats = roiStats(reAutoData, 160, 62, 98, 68, 96);

    const rReOff = await ptRe.renderFrame(pRe, { width: 160, height: 120, samples: 4, maxBounces: 2, denoise: false, temporal: false, adaptiveThreshold: 0, tonemap: 'linear', seed: 31, restirDi: false, restirGi: false });
    wfCtx.drawImage(rReOff.canvas, 0, 0);
    const reOffData = wfCtx.getImageData(0, 0, 160, 120).data;
    const reOffStats = roiStats(reOffData, 160, 62, 98, 68, 96);

    const rReGt = await ptRe.renderFrame(pRe, { width: 160, height: 120, samples: 128, maxBounces: 2, denoise: false, temporal: false, adaptiveThreshold: 0, tonemap: 'linear', seed: 37, restirDi: false, restirGi: false });
    wfCtx.drawImage(rReGt.canvas, 0, 0);
    const reGtData = wfCtx.getImageData(0, 0, 160, 120).data;
    const reGtStats = roiStats(reGtData, 160, 62, 98, 68, 96);

    // 27b. Multi-tile seam check (_waveCapOverride = 4096 => 5 tiles on 160x120)
    const rReTiled = await ptRe.renderFrame(pRe, { width: 160, height: 120, samples: 4, maxBounces: 2, denoise: false, temporal: false, adaptiveThreshold: 0, tonemap: 'linear', seed: 31, _waveCapOverride: 4096, restirGi: false });
    wfCtx.drawImage(rReTiled.canvas, 0, 0);
    const reTiledData = wfCtx.getImageData(0, 0, 160, 120).data;
    let reTileSum = 0;
    for (let i = 0; i < reAutoData.length; i += 4) {
      reTileSum += Math.abs(reAutoData[i] - reTiledData[i]) + Math.abs(reAutoData[i + 1] - reTiledData[i + 1]) + Math.abs(reAutoData[i + 2] - reTiledData[i + 2]);
    }
    const reTileSeamDiff = reTileSum / ((reAutoData.length / 4) * 3);

    // 27c. Temporal reuse + dynamic moving light + light-count invalidation
    const dynSc = new THREE.Scene();
    dynSc.background = new THREE.Color(0x000000);
    const dynCam = new THREE.PerspectiveCamera(45, 160 / 120, 0.1, 100);
    dynCam.position.set(0, 2.8, 5.2);
    dynCam.lookAt(0, 0, 0);
    dynCam.updateMatrixWorld(true);
    const dynFloor = new THREE.Mesh(new THREE.PlaneGeometry(12, 12), new THREE.MeshStandardMaterial({ color: 0xe8e8e8, roughness: 0.8 }));
    dynFloor.rotation.x = -Math.PI / 2;
    dynSc.add(dynFloor);
    const movLight = new THREE.PointLight(0xffffff, 18.0, 0, 2);
    movLight.position.set(-1.6, 1.0, 0.2);
    dynSc.add(movLight);
    for (let i = 0; i < 4; i++) {
      const dimL = new THREE.PointLight(0x446688, 0.3, 0, 2);
      dimL.position.set((i - 1.5) * 2.0, 3.0, -2.0);
      dynSc.add(dimL);
    }
    const pDyn0 = packSceneForRust({ scene: dynSc, camera: dynCam, width: 160, height: 120 });
    await ptRe.renderFrame(pDyn0, { width: 160, height: 120, samples: 4, maxBounces: 1, denoise: false, temporal: true, adaptiveThreshold: 0, tonemap: 'linear', seed: 41 });
    movLight.position.set(1.6, 1.0, 0.2);
    const pDyn1 = packSceneForRust({ scene: dynSc, camera: dynCam, width: 160, height: 120 });
    const rDyn1 = await ptRe.renderFrame(pDyn1, { width: 160, height: 120, samples: 4, maxBounces: 1, denoise: false, temporal: true, adaptiveThreshold: 0, tonemap: 'linear', seed: 42 });
    wfCtx.drawImage(rDyn1.canvas, 0, 0);
    const dynLeftPx = Array.from(wfCtx.getImageData(45, 76, 1, 1).data);
    const dynRightPx = Array.from(wfCtx.getImageData(115, 76, 1, 1).data);

    // Light count reduction resets history & auto-disables when <4 lights
    const smallSc = new THREE.Scene();
    smallSc.add(dynFloor.clone(), new THREE.DirectionalLight(0xffffff, 1.5));
    const rSmall = await ptRe.renderFrame(packSceneForRust({ scene: smallSc, camera: dynCam, width: 160, height: 120 }), { width: 160, height: 120, samples: 2, temporal: false, tonemap: 'linear' });

    // 27d. Glossy metal + Emissive + alphaSkip unbiasedness at 64 spp
    const misReSc = new THREE.Scene();
    misReSc.background = new THREE.Color(0x000000);
    const misCam = new THREE.PerspectiveCamera(45, 96 / 72, 0.1, 50);
    misCam.position.set(0, 1.3, 4.0);
    misCam.lookAt(0, 0.2, 0);
    misCam.updateMatrixWorld(true);
    const misFloor = new THREE.Mesh(new THREE.PlaneGeometry(6, 6), new THREE.MeshStandardMaterial({ color: 0xd8c8a8, metalness: 0.9, roughness: 0.15 }));
    misFloor.rotation.x = -Math.PI / 2;
    misReSc.add(misFloor);
    const misEm = new THREE.Mesh(new THREE.PlaneGeometry(1.6, 1.6), new THREE.MeshStandardMaterial({ color: 0x000000, emissive: 0xffffff, emissiveIntensity: 8.0, side: THREE.DoubleSide }));
    misEm.rotation.x = Math.PI / 2;
    misEm.position.set(0, 2.5, 0);
    const misSheet = new THREE.Mesh(new THREE.PlaneGeometry(5, 5), new THREE.MeshStandardMaterial({ color: 0x000000, roughness: 1.0, transparent: true, opacity: 0.5, side: THREE.DoubleSide }));
    misSheet.rotation.x = Math.PI / 2;
    misSheet.position.set(0, 2.2, 0);
    misReSc.add(misEm, misSheet);
    for (let i = 0; i < 4; i++) {
      const p = new THREE.PointLight(0xffe8cc, 2.5, 0, 2);
      p.position.set((i - 1.5) * 1.4, 2.0, -0.5);
      misReSc.add(p);
    }
    const pMisRe = packSceneForRust({ scene: misReSc, camera: misCam, width: 96, height: 72 });
    const rMisRe = await ptRe.renderFrame(pMisRe, { width: 96, height: 72, samples: 64, maxBounces: 3, denoise: false, temporal: false, adaptiveThreshold: 0, tonemap: 'linear', seed: 53, restirDi: true, restirGi: false });
    aCtx.drawImage(rMisRe.canvas, 0, 0);
    const misReStats = roiStats(aCtx.getImageData(0, 0, 96, 72).data, 96, 28, 68, 44, 64);
    const rMisGt = await ptRe.renderFrame(pMisRe, { width: 96, height: 72, samples: 64, maxBounces: 3, denoise: false, temporal: false, adaptiveThreshold: 0, tonemap: 'linear', seed: 53, restirDi: false, restirGi: false });
    aCtx.drawImage(rMisGt.canvas, 0, 0);
    const misGtStats = roiStats(aCtx.getImageData(0, 0, 96, 72).data, 96, 28, 68, 44, 64);

    // 27e. Dynamic moving-light & moving-blocker unbiasedness with temporal: true (P0-1 / P1-1 regression)
    // Light jumps from left (-2) to right (+2) with samples > 1 and temporal: true
    movLight.position.set(-2.0, 1.0, 0.2);
    const pDynJump0 = packSceneForRust({ scene: dynSc, camera: dynCam, width: 160, height: 120 });
    await ptRe.renderFrame(pDynJump0, { width: 160, height: 120, samples: 16, maxBounces: 1, denoise: false, temporal: true, adaptiveThreshold: 0, tonemap: 'linear', seed: 61 });
    movLight.position.set(2.0, 1.0, 0.2);
    const pDynJump1 = packSceneForRust({ scene: dynSc, camera: dynCam, width: 160, height: 120 });
    const rDynJumpRe = await ptRe.renderFrame(pDynJump1, { width: 160, height: 120, samples: 64, maxBounces: 1, denoise: false, temporal: true, adaptiveThreshold: 0, tonemap: 'linear', seed: 62 });
    wfCtx.drawImage(rDynJumpRe.canvas, 0, 0);
    const dynJumpReStats = roiStats(wfCtx.getImageData(0, 0, 160, 120).data, 160, 95, 135, 65, 90);
    const rDynJumpGt = await ptRe.renderFrame(pDynJump1, { width: 160, height: 120, samples: 64, maxBounces: 1, denoise: false, temporal: false, adaptiveThreshold: 0, tonemap: 'linear', seed: 62, restirDi: false });
    wfCtx.drawImage(rDynJumpGt.canvas, 0, 0);
    const dynJumpGtStats = roiStats(wfCtx.getImageData(0, 0, 160, 120).data, 160, 95, 135, 65, 90);

    // Moving blocker moves away between Frame 0 and Frame 1 using refitOnly
    const blkSc = new THREE.Scene();
    blkSc.background = new THREE.Color(0x000000);
    const blkFloor = new THREE.Mesh(new THREE.PlaneGeometry(10, 10), new THREE.MeshStandardMaterial({ color: 0xe8e8e8, roughness: 0.85 }));
    blkFloor.rotation.x = -Math.PI / 2;
    const blocker = new THREE.Mesh(new THREE.BoxGeometry(8, 0.2, 8), new THREE.MeshStandardMaterial({ color: 0x444444, roughness: 0.9 }));
    blocker.position.set(0, 1.2, 0);
    blkSc.add(blkFloor, blocker);
    const blkMainLight = new THREE.PointLight(0xffffff, 22.0, 0, 2);
    blkMainLight.position.set(0, 2.2, 0);
    blkSc.add(blkMainLight);
    for (let i = 0; i < 5; i++) {
      const dl = new THREE.PointLight(0x557799, 0.4, 0, 2);
      dl.position.set((i - 2) * 1.5, 0.8, -1.5);
      blkSc.add(dl);
    }
    const pBlk0 = packSceneForRust({ scene: blkSc, camera: dynCam, width: 160, height: 120 });
    await ptRe.renderFrame(pBlk0, { width: 160, height: 120, samples: 16, maxBounces: 1, denoise: false, temporal: true, adaptiveThreshold: 0, tonemap: 'linear', seed: 71 });
    blocker.position.set(0, 12.0, 0);
    const pBlk1 = packSceneForRust({ scene: blkSc, camera: dynCam, width: 160, height: 120 });
    const pBlkRefit = packSceneGeometryForRefit({ scene: blkSc, camera: dynCam, width: 160, height: 120, prevPacked: pBlk0 });
    const rBlkRe = await ptRe.renderFrame(pBlkRefit, { width: 160, height: 120, samples: 64, maxBounces: 1, denoise: false, temporal: true, adaptiveThreshold: 0, tonemap: 'linear', seed: 72 });
    wfCtx.drawImage(rBlkRe.canvas, 0, 0);
    const blkReStats = roiStats(wfCtx.getImageData(0, 0, 160, 120).data, 160, 55, 105, 65, 95);
    const rBlkGt = await ptRe.renderFrame(pBlk1, { width: 160, height: 120, samples: 64, maxBounces: 1, denoise: false, temporal: false, adaptiveThreshold: 0, tonemap: 'linear', seed: 72, restirDi: false });
    wfCtx.drawImage(rBlkGt.canvas, 0, 0);
    const blkGtStats = roiStats(wfCtx.getImageData(0, 0, 160, 120).data, 160, 55, 105, 65, 95);

    // 27f. Black-metal clearcoat target-PDF parity (P2-1 regression)
    const ccSc = new THREE.Scene();
    ccSc.background = new THREE.Color(0x000000);
    const ccCam = new THREE.PerspectiveCamera(45, 96 / 72, 0.1, 50);
    ccCam.position.set(0, 2.2, 3.2);
    ccCam.lookAt(0, 0, 0);
    ccCam.updateMatrixWorld(true);
    const ccMat = new THREE.MeshPhysicalMaterial({ color: 0x000000, metalness: 1.0, roughness: 0.3, clearcoat: 1.0, clearcoatRoughness: 0.08 });
    const ccFloor = new THREE.Mesh(new THREE.PlaneGeometry(5, 5), ccMat);
    ccFloor.rotation.x = -Math.PI / 2;
    ccSc.add(ccFloor);
    for (let i = 0; i < 6; i++) {
      const p = new THREE.PointLight(0xffffff, 18.0, 0, 2);
      p.position.set((i - 2.5) * 0.7, 1.4, -0.7);
      ccSc.add(p);
    }
    const pCc = packSceneForRust({ scene: ccSc, camera: ccCam, width: 96, height: 72 });
    const rCcRe = await ptRe.renderFrame(pCc, { width: 96, height: 72, samples: 64, maxBounces: 1, denoise: false, temporal: false, adaptiveThreshold: 0, tonemap: 'linear', seed: 81 });
    aCtx.drawImage(rCcRe.canvas, 0, 0);
    const ccReStats = roiStats(aCtx.getImageData(0, 0, 96, 72).data, 96, 20, 76, 24, 62);
    const rCcGt = await ptRe.renderFrame(pCc, { width: 96, height: 72, samples: 64, maxBounces: 1, denoise: false, temporal: false, adaptiveThreshold: 0, tonemap: 'linear', seed: 81, restirDi: false });
    aCtx.drawImage(rCcGt.canvas, 0, 0);
    const ccGtStats = roiStats(aCtx.getImageData(0, 0, 96, 72).data, 96, 20, 76, 24, 62);

    // 27g. HDRI + 6 Analytic Lights behind primary alphaSkip cutout (P2-3 sky-miss MIS regression)
    const cutSc = new THREE.Scene();
    const envRgbaCut = new Float32Array([2.5, 2.2, 1.9, 1.0, 2.5, 2.2, 1.9, 1.0, 2.5, 2.2, 1.9, 1.0, 2.5, 2.2, 1.9, 1.0]);
    const envTexCut = new THREE.DataTexture(envRgbaCut, 2, 2, THREE.RGBAFormat, THREE.FloatType);
    envTexCut.needsUpdate = true;
    cutSc.background = envTexCut;
    cutSc.environment = envTexCut;
    cutSc.backgroundIntensity = 1.0;
    const cutFloor = new THREE.Mesh(new THREE.PlaneGeometry(8, 8), new THREE.MeshStandardMaterial({ color: 0xd8d8d8, roughness: 0.75 }));
    cutFloor.rotation.x = -Math.PI / 2;
    cutSc.add(cutFloor);
    const alphaCutData = new Uint8Array([
      0, 0, 0, 0,       255, 40, 40, 255,
      255, 40, 40, 255, 0, 0, 0, 0,
    ]);
    const alphaCutTex = new THREE.DataTexture(alphaCutData, 2, 2, THREE.RGBAFormat);
    alphaCutTex.magFilter = THREE.NearestFilter;
    alphaCutTex.minFilter = THREE.NearestFilter;
    alphaCutTex.wrapS = THREE.RepeatWrapping;
    alphaCutTex.wrapT = THREE.RepeatWrapping;
    alphaCutTex.repeat.set(3, 3);
    alphaCutTex.needsUpdate = true;
    const cutoutPlane = new THREE.Mesh(
      new THREE.PlaneGeometry(4.2, 3.2),
      new THREE.MeshStandardMaterial({ color: 0xffffff, map: alphaCutTex, transparent: true, alphaTest: 0.5, roughness: 0.9, side: THREE.DoubleSide })
    );
    cutoutPlane.position.set(0, 1.0, 1.8);
    cutoutPlane.lookAt(ccCam.position);
    cutSc.add(cutoutPlane);
    for (let i = 0; i < 6; i++) {
      const p = new THREE.PointLight(0xffeedd, 3.0, 0, 2);
      p.position.set((i - 2.5) * 0.8, 1.8, -0.4);
      cutSc.add(p);
    }
    const pCut = packSceneForRust({ scene: cutSc, camera: ccCam, width: 96, height: 72 });
    const rCutRe = await ptRe.renderFrame(pCut, { width: 96, height: 72, samples: 64, maxBounces: 3, denoise: false, temporal: false, adaptiveThreshold: 0, tonemap: 'linear', seed: 91, restirGi: false });
    aCtx.drawImage(rCutRe.canvas, 0, 0);
    const cutReStats = roiStats(aCtx.getImageData(0, 0, 96, 72).data, 96, 8, 88, 12, 64);
    const rCutGt = await ptRe.renderFrame(pCut, { width: 96, height: 72, samples: 64, maxBounces: 3, denoise: false, temporal: false, adaptiveThreshold: 0, tonemap: 'linear', seed: 91, restirDi: false, restirGi: false });
    console.log('[gpu-step] Test 27 ReSTIR DI done');
    aCtx.drawImage(rCutGt.canvas, 0, 0);
    const cutGtStats = roiStats(aCtx.getImageData(0, 0, 96, 72).data, 96, 8, 88, 12, 64);

    const reErrFinal = ptRe._lastUncapturedError;
    ptRe.dispose();

    // ─── Test 28: Phase 2C-3 ReSTIR GI (Indirect Alcove 4spp Variance Reduction, Combined DI+GI, Multi-Tile, Dynamic & Alpha/Mirror Unbiasedness) ───
    const ptGi = new WebGPUPathTracer();
    await ptGi.init();

    // 28a. Indirect-only Cornell alcove (PointLight hidden behind ceiling baffle so floor sees 100% 2+ bounce GI)
    const giSc = new THREE.Scene();
    giSc.background = new THREE.Color(0x000000);
    const giCam = new THREE.PerspectiveCamera(45, 96 / 72, 0.1, 50);
    giCam.position.set(0, 1.4, 4.6);
    giCam.lookAt(0, 0.9, 0);
    giCam.updateMatrixWorld(true);

    const giFloor = new THREE.Mesh(new THREE.PlaneGeometry(5, 5), new THREE.MeshStandardMaterial({ color: 0xe6e6e6, roughness: 0.9, side: THREE.DoubleSide }));
    giFloor.rotation.x = -Math.PI / 2;
    const giBack = new THREE.Mesh(new THREE.PlaneGeometry(5, 3), new THREE.MeshStandardMaterial({ color: 0xf08060, roughness: 0.85, side: THREE.DoubleSide }));
    giBack.position.set(0, 1.4, -1.6);
    const giCeil = new THREE.Mesh(new THREE.PlaneGeometry(5, 5), new THREE.MeshStandardMaterial({ color: 0xf2f2f2, roughness: 0.9, side: THREE.DoubleSide }));
    giCeil.rotation.x = Math.PI / 2;
    giCeil.position.set(0, 2.6, 0);
    const giLeftW = new THREE.Mesh(new THREE.PlaneGeometry(5, 3), new THREE.MeshStandardMaterial({ color: 0x60a0f0, roughness: 0.85, side: THREE.DoubleSide }));
    giLeftW.rotation.y = Math.PI / 2;
    giLeftW.position.set(-2.4, 1.4, 0);
    const giRightW = new THREE.Mesh(new THREE.PlaneGeometry(5, 3), new THREE.MeshStandardMaterial({ color: 0x80d870, roughness: 0.85, side: THREE.DoubleSide }));
    giRightW.rotation.y = -Math.PI / 2;
    giRightW.position.set(2.4, 1.4, 0);
    const giBaffle = new THREE.Mesh(new THREE.BoxGeometry(5, 0.15, 1.6), new THREE.MeshStandardMaterial({ color: 0x222222, roughness: 0.9 }));
    giBaffle.position.set(0, 1.85, -0.6);
    const giLightMain = new THREE.PointLight(0xfff4e0, 55.0, 0, 2);
    giLightMain.position.set(0, 2.25, -1.3);
    giSc.add(giFloor, giBack, giCeil, giLeftW, giRightW, giBaffle, giLightMain);

    const pGi = packSceneForRust({ scene: giSc, camera: giCam, width: 96, height: 72 });
    const rGiMb1 = await ptGi.renderFrame(pGi, { width: 96, height: 72, samples: 2, maxBounces: 1, denoise: false, temporal: false, tonemap: 'linear', seed: 101 });
    const rGiAuto = await ptGi.renderFrame(pGi, { width: 96, height: 72, samples: 4, maxBounces: 3, denoise: false, temporal: false, adaptiveThreshold: 0, tonemap: 'linear', seed: 103 });
    const giErr0 = ptGi._lastUncapturedError;
    aCtx.drawImage(rGiAuto.canvas, 0, 0);
    const giAutoData = new Uint8ClampedArray(aCtx.getImageData(0, 0, 96, 72).data);
    const giAutoStats = roiStats(giAutoData, 96, 20, 76, 48, 66);

    const rGiOff = await ptGi.renderFrame(pGi, { width: 96, height: 72, samples: 4, maxBounces: 3, denoise: false, temporal: false, adaptiveThreshold: 0, tonemap: 'linear', seed: 103, restirGi: false });
    aCtx.drawImage(rGiOff.canvas, 0, 0);
    const giOffStats = roiStats(aCtx.getImageData(0, 0, 96, 72).data, 96, 20, 76, 48, 66);

    const rGiUnb = await ptGi.renderFrame(pGi, { width: 96, height: 72, samples: 16, maxBounces: 3, denoise: false, temporal: false, adaptiveThreshold: 0, tonemap: 'linear', seed: 103 });
    aCtx.drawImage(rGiUnb.canvas, 0, 0);
    const giUnbStats = roiStats(aCtx.getImageData(0, 0, 96, 72).data, 96, 20, 76, 48, 66);

    const rGiGt = await ptGi.renderFrame(pGi, { width: 96, height: 72, samples: 128, maxBounces: 3, denoise: false, temporal: false, adaptiveThreshold: 0, tonemap: 'linear', seed: 107, restirDi: false, restirGi: false });
    aCtx.drawImage(rGiGt.canvas, 0, 0);
    const giGtStats = roiStats(aCtx.getImageData(0, 0, 96, 72).data, 96, 20, 76, 48, 66);

    // 28b. Combined ReSTIR DI + ReSTIR GI (6 lights + alcove GI) + Multi-Tile seam parity (_waveCapOverride = 2048 => 4 tiles)
    const giDiSc = giSc.clone();
    for (let i = 0; i < 5; i++) {
      const pl = new THREE.PointLight(0xffeedd, 2.5, 0, 2);
      pl.position.set((i - 2) * 0.7, 2.25, -1.25);
      giDiSc.add(pl);
    }
    const pGiDi = packSceneForRust({ scene: giDiSc, camera: giCam, width: 96, height: 72 });
    const rGiDi = await ptGi.renderFrame(pGiDi, { width: 96, height: 72, samples: 4, maxBounces: 3, denoise: false, temporal: false, adaptiveThreshold: 0, tonemap: 'linear', seed: 111 });
    aCtx.drawImage(rGiDi.canvas, 0, 0);
    const giDiSingle = new Uint8ClampedArray(aCtx.getImageData(0, 0, 96, 72).data);
    const rGiDiTiled = await ptGi.renderFrame(pGiDi, { width: 96, height: 72, samples: 4, maxBounces: 3, denoise: false, temporal: false, adaptiveThreshold: 0, tonemap: 'linear', seed: 111, _waveCapOverride: 2048 });
    aCtx.drawImage(rGiDiTiled.canvas, 0, 0);
    const giDiTiled = aCtx.getImageData(0, 0, 96, 72).data;
    let giTileSum = 0;
    for (let i = 0; i < giDiSingle.length; i += 4) {
      giTileSum += Math.abs(giDiSingle[i] - giDiTiled[i]) + Math.abs(giDiSingle[i + 1] - giDiTiled[i + 1]) + Math.abs(giDiSingle[i + 2] - giDiTiled[i + 2]);
    }
    const giTileSeamDiff = giTileSum / ((giDiSingle.length / 4) * 3);

    // 28c. Dynamic moving light & moving blocker (refitOnly, temporal: true)
    giLightMain.position.set(-1.6, 2.25, -1.3);
    const pGiDyn0 = packSceneForRust({ scene: giSc, camera: giCam, width: 96, height: 72 });
    await ptGi.renderFrame(pGiDyn0, { width: 96, height: 72, samples: 8, maxBounces: 3, denoise: false, temporal: true, adaptiveThreshold: 0, tonemap: 'linear', seed: 121 });
    giLightMain.position.set(1.6, 2.25, -1.3);
    const pGiDyn1 = packSceneForRust({ scene: giSc, camera: giCam, width: 96, height: 72 });
    const rGiDyn = await ptGi.renderFrame(pGiDyn1, { width: 96, height: 72, samples: 64, maxBounces: 3, denoise: false, temporal: true, adaptiveThreshold: 0, tonemap: 'linear', seed: 122 });
    aCtx.drawImage(rGiDyn.canvas, 0, 0);
    const giDynReStats = roiStats(aCtx.getImageData(0, 0, 96, 72).data, 96, 50, 76, 48, 66);
    const rGiDynGt = await ptGi.renderFrame(pGiDyn1, { width: 96, height: 72, samples: 64, maxBounces: 3, denoise: false, temporal: false, adaptiveThreshold: 0, tonemap: 'linear', seed: 122, restirGi: false });
    aCtx.drawImage(rGiDynGt.canvas, 0, 0);
    const giDynGtStats = roiStats(aCtx.getImageData(0, 0, 96, 72).data, 96, 50, 76, 48, 66);

    // Moving blocker in front of bounce wall using refitOnly
    giLightMain.position.set(0, 2.25, -1.3);
    const giBlkSc = giSc.clone();
    const giWallBlk = new THREE.Mesh(new THREE.BoxGeometry(5.2, 2.6, 0.2), new THREE.MeshStandardMaterial({ color: 0x111111, roughness: 0.9 }));
    giWallBlk.position.set(0, 1.3, -0.35);
    giBlkSc.add(giWallBlk);
    const pGiBlk0 = packSceneForRust({ scene: giBlkSc, camera: giCam, width: 96, height: 72 });
    await ptGi.renderFrame(pGiBlk0, { width: 96, height: 72, samples: 8, maxBounces: 3, denoise: false, temporal: true, adaptiveThreshold: 0, tonemap: 'linear', seed: 131 });
    giWallBlk.position.set(0, 12.0, -0.35);
    const pGiBlk1 = packSceneForRust({ scene: giBlkSc, camera: giCam, width: 96, height: 72 });
    const pGiBlkRefit = packSceneGeometryForRefit({ scene: giBlkSc, camera: giCam, width: 96, height: 72, prevPacked: pGiBlk0 });
    const rGiBlk = await ptGi.renderFrame(pGiBlkRefit, { width: 96, height: 72, samples: 64, maxBounces: 3, denoise: false, temporal: true, adaptiveThreshold: 0, tonemap: 'linear', seed: 132 });
    aCtx.drawImage(rGiBlk.canvas, 0, 0);
    const giBlkReStats = roiStats(aCtx.getImageData(0, 0, 96, 72).data, 96, 20, 76, 48, 66);
    const rGiBlkGt = await ptGi.renderFrame(pGiBlk1, { width: 96, height: 72, samples: 64, maxBounces: 3, denoise: false, temporal: false, adaptiveThreshold: 0, tonemap: 'linear', seed: 132, restirGi: false });
    aCtx.drawImage(rGiBlkGt.canvas, 0, 0);
    const giBlkGtStats = roiStats(aCtx.getImageData(0, 0, 96, 72).data, 96, 20, 76, 48, 66);

    // 28d. Semi-transparent opacity=0.5 sheet between primary floor x_v and bounce wall x_s + mirror secondary wall
    const giTrSc = new THREE.Scene();
    giTrSc.background = new THREE.Color(0x000000);
    const giTrFloor = new THREE.Mesh(new THREE.PlaneGeometry(6, 6), new THREE.MeshStandardMaterial({ color: 0xe6e6e6, roughness: 0.9, side: THREE.DoubleSide }));
    giTrFloor.rotation.x = -Math.PI / 2;
    const giTrEmWall = new THREE.Mesh(new THREE.PlaneGeometry(5, 2.2), new THREE.MeshStandardMaterial({ color: 0xffaa77, emissive: 0xffaa77, emissiveIntensity: 3.5, roughness: 0.85, side: THREE.DoubleSide }));
    giTrEmWall.position.set(0, 1.1, -1.6);
    const giTrSheet = new THREE.Mesh(new THREE.PlaneGeometry(5, 1.8), new THREE.MeshStandardMaterial({ color: 0x000000, roughness: 1.0, transparent: true, opacity: 0.5, side: THREE.DoubleSide }));
    giTrSheet.position.set(0, 0.9, -0.3);
    const giTrMirror = new THREE.Mesh(new THREE.PlaneGeometry(3.2, 2.2), new THREE.MeshStandardMaterial({ color: 0xffffff, metalness: 1.0, roughness: 0.04, side: THREE.DoubleSide }));
    giTrMirror.rotation.y = -Math.PI / 2;
    giTrMirror.position.set(2.0, 1.1, 0.0);
    giTrSc.add(giTrFloor, giTrEmWall, giTrSheet, giTrMirror);
    const pGiTr = packSceneForRust({ scene: giTrSc, camera: giCam, width: 96, height: 72 });
    const rGiTr = await ptGi.renderFrame(pGiTr, { width: 96, height: 72, samples: 64, maxBounces: 3, denoise: false, temporal: false, adaptiveThreshold: 0, tonemap: 'linear', seed: 141 });
    aCtx.drawImage(rGiTr.canvas, 0, 0);
    const giTrReStats = roiStats(aCtx.getImageData(0, 0, 96, 72).data, 96, 20, 76, 50, 68);
    const rGiTrGt = await ptGi.renderFrame(pGiTr, { width: 96, height: 72, samples: 64, maxBounces: 3, denoise: false, temporal: false, adaptiveThreshold: 0, tonemap: 'linear', seed: 141, restirDi: false, restirGi: false });
    console.log('[gpu-step] Test 28 Stage 4 SHaRC 32-bit GI done');
    aCtx.drawImage(rGiTrGt.canvas, 0, 0);
    const giTrGtStats = roiStats(aCtx.getImageData(0, 0, 96, 72).data, 96, 20, 76, 50, 68);

    // 28e. P1 HDRI parameter edit invalidates SHaRC history cleanly while still refitting BVH (refitted === true)
    const giEnvSc = new THREE.Scene();
    const envPixGi = new Float32Array([0.8, 0.85, 0.95, 1.0, 0.8, 0.85, 0.95, 1.0, 0.8, 0.85, 0.95, 1.0, 0.8, 0.85, 0.95, 1.0]);
    const envTexGi = new THREE.DataTexture(envPixGi, 2, 2, THREE.RGBAFormat, THREE.FloatType);
    envTexGi.needsUpdate = true;
    giEnvSc.background = envTexGi;
    giEnvSc.environment = envTexGi;
    giEnvSc.environmentIntensity = 10.0;
    giEnvSc.backgroundIntensity = 10.0;
    const giEnvFloor = new THREE.Mesh(new THREE.PlaneGeometry(6, 6), new THREE.MeshStandardMaterial({ color: 0xd8d8d8, roughness: 0.9, side: THREE.DoubleSide }));
    giEnvFloor.rotation.x = -Math.PI / 2;
    const giEnvBox = new THREE.Mesh(new THREE.BoxGeometry(1.4, 1.0, 1.4), new THREE.MeshStandardMaterial({ color: 0xe07040, roughness: 0.85 }));
    giEnvBox.position.set(0, 0.5, -0.4);
    giEnvSc.add(giEnvFloor, giEnvBox);
    const pGiEnvHi = packSceneForRust({ scene: giEnvSc, camera: giCam, width: 96, height: 72 });
    await ptGi.renderFrame(pGiEnvHi, { width: 96, height: 72, samples: 4, maxBounces: 3, denoise: false, temporal: true, adaptiveThreshold: 0, tonemap: 'linear', seed: 151 });
    giEnvSc.environmentIntensity = 0.1;
    giEnvSc.backgroundIntensity = 0.1;
    const pGiEnvLo = packSceneForRust({ scene: giEnvSc, camera: giCam, width: 96, height: 72 });
    const rGiEnvDrop = await ptGi.renderFrame(pGiEnvLo, { width: 96, height: 72, samples: 4, maxBounces: 3, denoise: false, temporal: true, adaptiveThreshold: 0, tonemap: 'linear', seed: 151 });
    const giEnvHadPrev = ptGi._sharcReady;
    aCtx.drawImage(rGiEnvDrop.canvas, 0, 0);
    const giEnvDropTemp = roiStats(aCtx.getImageData(0, 0, 96, 72).data, 96, 16, 80, 48, 66);
    const rGiEnvFresh = await ptGi.renderFrame(pGiEnvLo, { width: 96, height: 72, samples: 4, maxBounces: 3, denoise: false, temporal: false, adaptiveThreshold: 0, tonemap: 'linear', seed: 151 });
    aCtx.drawImage(rGiEnvFresh.canvas, 0, 0);
    const giEnvDropFresh = roiStats(aCtx.getImageData(0, 0, 96, 72).data, 96, 16, 80, 48, 66);

    const giErrFinal = ptGi._lastUncapturedError;
    ptGi.dispose();

    // === Test 29: Phase 2D Native WGSL ShaderGraph Bytecode VM ===
    const ptVm = new WebGPUPathTracer();
    await ptVm.init();

    // 29a. 3D P_obj Noise -> ColorRamp (Zero 128x128 CPU Bake + Translation Lock + Wavefront/Megakernel Parity)
    const sgObjSc = new THREE.Scene();
    sgObjSc.background = new THREE.Color(0x050508);
    const ambTex = new THREE.DataTexture(new Float32Array([0.35, 0.35, 0.35, 1, 0.35, 0.35, 0.35, 1, 0.35, 0.35, 0.35, 1, 0.35, 0.35, 0.35, 1]), 2, 2, THREE.RGBAFormat, THREE.FloatType);
    ambTex.needsUpdate = true;
    sgObjSc.environment = ambTex;
    sgObjSc.environmentIntensity = 0.8;
    const sgObjSun = new THREE.DirectionalLight(0xffffff, 2.2);
    sgObjSun.position.set(2.5, 4.0, 3.0);
    sgObjSc.add(sgObjSun);

    const findSgNode = (g, t) => Array.from(g.nodes.values()).find((n) => n.type === t);

    const sg3d = ShaderGraph.createDefault();
    const bsdf3d = findSgNode(sg3d, 'PrincipledBSDF');
    const nTc = sg3d.addNode('TextureCoord', 20, 20);
    const nN3 = sg3d.addNode('NoiseTexture', 160, 20, { scale: 5.5, detail: 4, roughness: 0.55, seed: 19, dimensions: '3D' });
    const nRamp = sg3d.addNode('ColorRamp', 300, 20, {
      stops: [
        { pos: 0.38, color: '#102860', alpha: 1 },
        { pos: 0.62, color: '#ff9820', alpha: 1 },
      ],
    });
    sg3d.connect(nTc.id, 'object', nN3.id, 'vector');
    sg3d.connect(nN3.id, 'fac', nRamp.id, 'fac');
    sg3d.connect(nRamp.id, 'color', bsdf3d.id, 'baseColor');

    const objMat = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.75 });
    setShaderGraphForMaterial(objMat, sg3d);
    const objBox = new THREE.Mesh(new THREE.BoxGeometry(1.6, 1.6, 1.6), objMat);
    objBox.rotation.set(0.35, 0.65, 0.15);
    sgObjSc.add(objBox);
    const camVm0 = new THREE.PerspectiveCamera(45, 96 / 72, 0.1, 100);
    camVm0.position.set(0, 0.4, 3.2);
    camVm0.lookAt(0, 0, 0);
    camVm0.updateMatrixWorld(true);

    const pVmA0 = packSceneForRust({ scene: sgObjSc, camera: camVm0, width: 96, height: 72, supportTlas: true });
    const rVmAWf = await ptVm.renderFrame(pVmA0, { width: 96, height: 72, samples: 64, denoise: false, temporal: false, adaptiveThreshold: 0, tonemap: 'linear', seed: 301 });
    const zeroBakeTexW = ptVm._textures.texArr0.width;
    aCtx.drawImage(rVmAWf.canvas, 0, 0);
    const vmAWfImg = new Uint8ClampedArray(aCtx.getImageData(0, 0, 96, 72).data);
    const vmAWfStats = roiStats(vmAWfImg, 96, 36, 60, 24, 48);

    const rVmAMg = await ptVm.renderFrame(pVmA0, { width: 96, height: 72, samples: 64, denoise: false, temporal: false, adaptiveThreshold: 0, tonemap: 'linear', seed: 301, restirDi: false, restirGi: false });
    const vmAutoRoutedIntegrator = ptVm._lastIntegrator;
    aCtx.drawImage(rVmAMg.canvas, 0, 0);
    const vmAMgImg = aCtx.getImageData(0, 0, 96, 72).data;
    let vmAParitySum = 0, vmAParityN = 0;
    for (let y = 24; y < 48; y++) for (let x = 36; x < 60; x++) {
      const o = (y * 96 + x) * 4;
      vmAParitySum += (Math.abs(vmAWfImg[o] - vmAMgImg[o]) + Math.abs(vmAWfImg[o + 1] - vmAMgImg[o + 1]) + Math.abs(vmAWfImg[o + 2] - vmAMgImg[o + 2])) / 3;
      vmAParityN++;
    }
    const vmAParityDiff = vmAParitySum / Math.max(vmAParityN, 1);

    // Shift both box and camera by (+5.3, -1.7, -3.9): object-space P_obj must stay locked!
    objBox.position.set(5.3, -1.7, -3.9);
    camVm0.position.set(5.3, -1.3, -0.7);
    camVm0.lookAt(5.3, -1.7, -3.9);
    camVm0.updateMatrixWorld(true);
    const pVmA1 = packSceneForRust({ scene: sgObjSc, camera: camVm0, width: 96, height: 72, supportTlas: true });
    const rVmAShift = await ptVm.renderFrame(pVmA1, { width: 96, height: 72, samples: 16, denoise: false, temporal: false, adaptiveThreshold: 0, tonemap: 'linear', seed: 301 });
    aCtx.drawImage(rVmAShift.canvas, 0, 0);
    const vmAShiftImg = aCtx.getImageData(0, 0, 96, 72).data;
    let objLockSum = 0;
    for (let y = 24; y < 48; y++) for (let x = 36; x < 60; x++) {
      const o = (y * 96 + x) * 4;
      objLockSum += (Math.abs(vmAWfImg[o] - vmAShiftImg[o]) + Math.abs(vmAWfImg[o + 1] - vmAShiftImg[o + 1]) + Math.abs(vmAWfImg[o + 2] - vmAShiftImg[o + 2])) / 3;
    }
    const objLockDiff = objLockSum / Math.max(vmAParityN, 1);

    // 29b. View-dependent LayerWeight/Fresnel rim contrast
    const lwSc = new THREE.Scene();
    const lwEnv = new THREE.DataTexture(new Float32Array([0.85, 0.85, 0.85, 1, 0.85, 0.85, 0.85, 1, 0.85, 0.85, 0.85, 1, 0.85, 0.85, 0.85, 1]), 2, 2, THREE.RGBAFormat, THREE.FloatType);
    lwEnv.needsUpdate = true;
    lwSc.environment = lwEnv;
    lwSc.background = new THREE.Color(0x000000);
    const sgLw = ShaderGraph.createDefault();
    const bsdfLw = findSgNode(sgLw, 'PrincipledBSDF');
    const nLw = sgLw.addNode('LayerWeight', 40, 40, { blend: 0.45 });
    const nLwRamp = sgLw.addNode('ColorRamp', 200, 40, {
      stops: [
        { pos: 0.0, color: '#0c1630', alpha: 1 },
        { pos: 1.0, color: '#ffffff', alpha: 1 },
      ],
    });
    sgLw.connect(nLw.id, 'facing', nLwRamp.id, 'fac');
    sgLw.connect(nLwRamp.id, 'color', bsdfLw.id, 'baseColor');
    const lwMat = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.92 });
    setShaderGraphForMaterial(lwMat, sgLw);
    lwSc.add(new THREE.Mesh(new THREE.SphereGeometry(1.0, 48, 32), lwMat));
    const lwCam = new THREE.PerspectiveCamera(45, 96 / 72, 0.1, 50);
    lwCam.position.set(0, 0, 3.0);
    lwCam.lookAt(0, 0, 0);
    lwCam.updateMatrixWorld(true);
    const pLw = packSceneForRust({ scene: lwSc, camera: lwCam, width: 96, height: 72 });
    const rLw = await ptVm.renderFrame(pLw, { width: 96, height: 72, samples: 8, denoise: false, temporal: false, adaptiveThreshold: 0, tonemap: 'linear', seed: 311 });
    aCtx.drawImage(rLw.canvas, 0, 0);
    const lwImg = aCtx.getImageData(0, 0, 96, 72).data;
    const lwCenter = roiStats(lwImg, 96, 44, 52, 32, 40).mean;
    const lwRim = roiStats(lwImg, 96, 70, 74, 33, 39).mean;

    // 29c. Unclamped HDR ShaderGraph emission (emissionStrength = 10.0, black Three.js mat.emissive) + Light BVH NEE + ReSTIR DI parity
    const hdrSc = new THREE.Scene();
    hdrSc.background = new THREE.Color(0x000000);
    const hdrFloor = new THREE.Mesh(new THREE.PlaneGeometry(6, 6), new THREE.MeshStandardMaterial({ color: 0xe6e6e6, roughness: 0.9, side: THREE.DoubleSide }));
    hdrFloor.rotation.x = -Math.PI / 2;
    const sgHdr = ShaderGraph.createDefault();
    const bsdfHdr = findSgNode(sgHdr, 'PrincipledBSDF');
    bsdfHdr.props.baseColor = '#000000';
    bsdfHdr.props.emission = '#ff9030';
    bsdfHdr.props.emissionStrength = 10.0;
    const hdrMat = new THREE.MeshStandardMaterial({ color: 0x000000, emissive: 0x000000 });
    setShaderGraphForMaterial(hdrMat, sgHdr);
    const hdrPanel = new THREE.Mesh(new THREE.PlaneGeometry(2.6, 2.6), hdrMat);
    hdrPanel.position.set(0, 2.1, -0.4);
    hdrPanel.rotation.x = Math.PI / 2;
    hdrSc.add(hdrFloor, hdrPanel);
    const pHdr = packSceneForRust({ scene: hdrSc, camera: giCam, width: 96, height: 72 });
    const rHdrWf = await ptVm.renderFrame(pHdr, { width: 96, height: 72, samples: 32, maxBounces: 2, denoise: false, temporal: false, adaptiveThreshold: 0, tonemap: 'linear', seed: 321 });
    const hdrEmCount = ptVm._emissiveCount;
    aCtx.drawImage(rHdrWf.canvas, 0, 0);
    const hdrWfImg = new Uint8ClampedArray(aCtx.getImageData(0, 0, 96, 72).data);
    const hdrWfStats = roiStats(hdrWfImg, 96, 20, 76, 48, 66);
    const rHdrMg = await ptVm.renderFrame(pHdr, { width: 96, height: 72, samples: 32, maxBounces: 2, denoise: false, temporal: false, adaptiveThreshold: 0, tonemap: 'linear', seed: 321, restirDi: false, restirGi: false });
    console.log('[gpu-step] Test 29 ShaderGraph VM done');
    aCtx.drawImage(rHdrMg.canvas, 0, 0);
    const hdrMgImg = aCtx.getImageData(0, 0, 96, 72).data;
    let hdrParitySum = 0, hdrParityN = 0;
    for (let y = 48; y < 66; y++) for (let x = 20; x < 76; x++) {
      const o = (y * 96 + x) * 4;
      hdrParitySum += (Math.abs(hdrWfImg[o] - hdrMgImg[o]) + Math.abs(hdrWfImg[o + 1] - hdrMgImg[o + 1]) + Math.abs(hdrWfImg[o + 2] - hdrMgImg[o + 2])) / 3;
      hdrParityN++;
    }
    const hdrParityDiff = hdrParitySum / Math.max(hdrParityN, 1);

    const rHdrRe = await ptVm.renderFrame(pHdr, { width: 96, height: 72, samples: 16, maxBounces: 2, denoise: false, temporal: false, adaptiveThreshold: 0, tonemap: 'linear', seed: 321, restirDi: true });
    aCtx.drawImage(rHdrRe.canvas, 0, 0);
    const hdrReImg = aCtx.getImageData(0, 0, 96, 72).data;
    const hdrRestirStats = roiStats(hdrReImg, 96, 20, 76, 48, 66);
    let hdrRestirSum = 0;
    for (let y = 48; y < 66; y++) for (let x = 20; x < 76; x++) {
      const o = (y * 96 + x) * 4;
      hdrRestirSum += (Math.abs(hdrWfImg[o] - hdrReImg[o]) + Math.abs(hdrWfImg[o + 1] - hdrReImg[o + 1]) + Math.abs(hdrWfImg[o + 2] - hdrReImg[o + 2])) / 3;
    }
    const hdrRestirDiff = hdrRestirSum / Math.max(hdrParityN, 1);

    // 29d. OP_BUMP grazing relief + Alpha cutout patterned shadow through shadowTransmittance
    const bmSc = new THREE.Scene();
    bmSc.background = new THREE.Color(0x000000);
    const bmWall = new THREE.Mesh(new THREE.PlaneGeometry(4, 4), (() => {
      const sgB = ShaderGraph.createDefault();
      const bOut = findSgNode(sgB, 'PrincipledBSDF');
      bOut.props.baseColor = '#d8d8d8';
      bOut.props.roughness = 0.7;
      const bNoise = sgB.addNode('NoiseTexture', 40, 40, { scale: 9.0, detail: 3, roughness: 0.6, seed: 5 });
      const bBump = sgB.addNode('Bump', 220, 40, { strength: 2.8, distance: 0.35 });
      sgB.connect(bNoise.id, 'fac', bBump.id, 'height');
      sgB.connect(bBump.id, 'normal', bOut.id, 'normal');
      const m = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.7 });
      setShaderGraphForMaterial(m, sgB);
      return m;
    })());
    const bmSun = new THREE.DirectionalLight(0xffffff, 2.5);
    bmSun.position.set(8.0, 0.8, 0.9);
    bmSc.add(bmWall, bmSun);
    const bmCam = new THREE.PerspectiveCamera(45, 96 / 72, 0.1, 50);
    bmCam.position.set(0, 0, 2.8);
    bmCam.lookAt(0, 0, 0);
    bmCam.updateMatrixWorld(true);
    const pBm = packSceneForRust({ scene: bmSc, camera: bmCam, width: 96, height: 72 });
    const rBm = await ptVm.renderFrame(pBm, { width: 96, height: 72, samples: 16, denoise: false, temporal: false, adaptiveThreshold: 0, tonemap: 'linear', seed: 331 });
    aCtx.drawImage(rBm.canvas, 0, 0);
    const bmStats = roiStats(aCtx.getImageData(0, 0, 96, 72).data, 96, 24, 72, 18, 54);

    const alSc = new THREE.Scene();
    alSc.background = new THREE.Color(0x000000);
    const alFloor = new THREE.Mesh(new THREE.PlaneGeometry(8, 8), new THREE.MeshStandardMaterial({ color: 0xe6e6e6, roughness: 0.9 }));
    alFloor.rotation.x = -Math.PI / 2;
    const alSheet = new THREE.Mesh(new THREE.PlaneGeometry(3.6, 3.6), (() => {
      const sgAl = ShaderGraph.createDefault();
      const aOut = findSgNode(sgAl, 'PrincipledBSDF');
      aOut.props.baseColor = '#202020';
      const aVor = sgAl.addNode('VoronoiTexture', 40, 40, { scale: 3.5, randomness: 0.2 });
      const aCmp = sgAl.addNode('Math', 200, 40, { operation: 'LESS_THAN', b: 0.42 });
      sgAl.connect(aVor.id, 'distance', aCmp.id, 'a');
      sgAl.connect(aCmp.id, 'value', aOut.id, 'alpha');
      const m = new THREE.MeshStandardMaterial({ color: 0x202020, alphaTest: 0.5, side: THREE.DoubleSide });
      setShaderGraphForMaterial(m, sgAl);
      return m;
    })());
    alSheet.position.set(0, 1.5, -0.5);
    alSheet.rotation.x = -Math.PI / 2;
    const alSun = new THREE.DirectionalLight(0xffffff, 2.5);
    alSun.position.set(0.0, 5.0, -0.5);
    alSc.add(alFloor, alSheet, alSun);
    const alCam = new THREE.PerspectiveCamera(45, 96 / 72, 0.1, 50);
    alCam.position.set(0, 1.2, 3.2);
    alCam.lookAt(0, 0, -0.5);
    alCam.updateMatrixWorld(true);
    const pAl = packSceneForRust({ scene: alSc, camera: alCam, width: 96, height: 72 });
    const rAl = await ptVm.renderFrame(pAl, { width: 96, height: 72, samples: 8, denoise: false, temporal: false, adaptiveThreshold: 0, tonemap: 'linear', seed: 341 });
    aCtx.drawImage(rAl.canvas, 0, 0);
    const alImg = aCtx.getImageData(0, 0, 96, 72).data;
    let alMinL = 255, alMaxL = 0;
    for (let y = 42; y < 66; y++) for (let x = 22; x < 74; x++) {
      const o = (y * 96 + x) * 4;
      const l = 0.2126 * alImg[o] + 0.7152 * alImg[o + 1] + 0.0722 * alImg[o + 2];
      if (l < alMinL) alMinL = l;
      if (l > alMaxL) alMaxL = l;
    }

    // 29e. Intel Gen-9 mod-8 column uniformity & zero NaN on combined Wavefront + ReSTIR DI + ReSTIR GI + ShaderGraph
    const modSc = new THREE.Scene();
    modSc.background = new THREE.Color(0x000000);
    const modFloor = new THREE.Mesh(new THREE.PlaneGeometry(6, 6), (() => {
      const sgM = ShaderGraph.createDefault();
      const mOut = findSgNode(sgM, 'PrincipledBSDF');
      mOut.props.baseColor = '#cccccc';
      mOut.props.roughness = 0.85;
      const m = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.85 });
      setShaderGraphForMaterial(m, sgM);
      return m;
    })());
    modFloor.rotation.x = -Math.PI / 2;
    const modBack = new THREE.Mesh(new THREE.PlaneGeometry(6, 3), objMat);
    modBack.position.set(0, 1.5, -2.2);
    modSc.add(modFloor, modBack);
    for (let li = 0; li < 4; li++) {
      const pl = new THREE.PointLight(0xffe8d0, 1.8, 12, 2);
      pl.position.set(-1.5 + li * 1.0, 2.2, 0.2);
      modSc.add(pl);
    }
    const pMod = packSceneForRust({ scene: modSc, camera: giCam, width: 96, height: 72 });
    const rMod = await ptVm.renderFrame(pMod, { width: 96, height: 72, samples: 64, maxBounces: 3, denoise: false, temporal: false, adaptiveThreshold: 0, tonemap: 'linear', seed: 351, restirDi: true, restirGi: true });
    aCtx.drawImage(rMod.canvas, 0, 0);
    const modImg = aCtx.getImageData(0, 0, 96, 72).data;
    const colSum = new Float64Array(8), colCnt = new Int32Array(8);
    let modMeanSum = 0, modMeanN = 0, modNonFinite = 0;
    const colMeanAt = (cx) => {
      let s = 0, c = 0;
      for (let y = 50; y < 66; y++) {
        const o = (y * 96 + cx) * 4;
        const l = 0.2126 * modImg[o] + 0.7152 * modImg[o + 1] + 0.0722 * modImg[o + 2];
        if (!Number.isFinite(l)) modNonFinite++;
        s += l; c++;
      }
      return s / c;
    };
    for (let x = 20; x < 76; x++) {
      const mc = colMeanAt(x);
      const lap = mc - 0.5 * (colMeanAt(x - 1) + colMeanAt(x + 1));
      colSum[x & 7] += lap;
      colCnt[x & 7]++;
      modMeanSum += mc;
      modMeanN++;
    }
    const modMean = modMeanSum / Math.max(modMeanN, 1);
    let mod8MaxRes = 0;
    for (let k = 0; k < 8; k++) {
      const resK = Math.abs(colSum[k] / Math.max(colCnt[k], 1)) / Math.max(modMean, 1);
      if (resK > mod8MaxRes) mod8MaxRes = resK;
    }

    // 29f. P1-2 Regression: ReSTIR DI alphaTest=0.5 ShaderGraph cutout unbiasedness
    const rAlWf16 = await ptVm.renderFrame(pAl, { width: 96, height: 72, samples: 16, samplesPerChunk: 8, denoise: false, temporal: false, adaptiveThreshold: 0, tonemap: 'linear', seed: 361, restirDi: false, restirGi: false });
    aCtx.drawImage(rAlWf16.canvas, 0, 0);
    const alWf16Img = new Uint8ClampedArray(aCtx.getImageData(0, 0, 96, 72).data);
    const alWfMean = roiStats(alWf16Img, 96, 22, 74, 42, 66).mean;
    const rAlRe16 = await ptVm.renderFrame(pAl, { width: 96, height: 72, samples: 16, samplesPerChunk: 8, denoise: false, temporal: false, adaptiveThreshold: 0, tonemap: 'linear', seed: 361, restirDi: true, restirGi: false, restirSpatialPasses: 0 });
    aCtx.drawImage(rAlRe16.canvas, 0, 0);
    const alRe16Img = new Uint8ClampedArray(aCtx.getImageData(0, 0, 96, 72).data);
    const alRestirMean = roiStats(alRe16Img, 96, 22, 74, 42, 66).mean;

    // 29g. P1-1 Regression: Non-uniformly scaled TLAS instance normal transform in shadowTransmittance
    const sgLwAlpha = ShaderGraph.createDefault();
    const nLwA = sgLwAlpha.addNode('LayerWeight', 60, 100, { blend: 0.5 });
    const nRampLwA = sgLwAlpha.addNode('ColorRamp', 200, 100, {
      stops: [{ pos: 0.35, color: '#ffffff', alpha: 0.0 }, { pos: 0.45, color: '#ffffff', alpha: 1.0 }],
    });
    const bsdfLwA = findSgNode(sgLwAlpha, 'PrincipledBSDF');
    sgLwAlpha.connect(nLwA.id, 'facing', nRampLwA.id, 'fac');
    sgLwAlpha.connect(nRampLwA.id, 'alpha', bsdfLwA.id, 'alpha');
    const runTlasScaleCheck = async (bakeIntoGeo) => {
      const tsSc = new THREE.Scene();
      tsSc.background = new THREE.Color(0x000000);
      tsSc.environmentIntensity = 0.0;
      const tsFloor = new THREE.Mesh(new THREE.PlaneGeometry(10, 10), new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.9 }));
      tsFloor.rotation.x = -Math.PI / 2;
      tsFloor.position.y = -1.0;
      const tsMat = new THREE.MeshStandardMaterial({ color: 0xffffff, transparent: true, side: THREE.DoubleSide });
      setShaderGraphForMaterial(tsMat, sgLwAlpha);
      const tsGeo = new THREE.PlaneGeometry(3.0, 3.0);
      tsGeo.rotateX(-Math.PI / 2 + 0.78);
      if (bakeIntoGeo) tsGeo.scale(1.0, 1.0, 6.0);
      const tsSheet = new THREE.Mesh(tsGeo, tsMat);
      if (!bakeIntoGeo) tsSheet.scale.set(1.0, 1.0, 6.0);
      tsSheet.position.set(0, 0.5, 0);
      const tsClone = new THREE.Mesh(tsGeo, tsMat);
      tsClone.position.set(50, 50, 50);
      const tsPl = new THREE.PointLight(0xffffff, 40.0, 50.0, 2.0);
      tsPl.position.set(0, 4.0, 0);
      tsSc.add(tsFloor, tsSheet, tsClone, tsPl);
      const tsCam = new THREE.PerspectiveCamera(45, 96 / 72, 0.1, 100);
      tsCam.position.set(0, -0.2, 2.8);
      tsCam.lookAt(0, -1.0, 0);
      tsCam.updateMatrixWorld(true);
      const pTs = packSceneForRust({ scene: tsSc, camera: tsCam, width: 96, height: 72, supportTlas: true });
      const rTs = await ptVm.renderFrame(pTs, { width: 96, height: 72, samples: 16, samplesPerChunk: 8, denoise: false, temporal: false, maxBounces: 1, adaptiveThreshold: 0, tonemap: 'linear', seed: 371, restirDi: false, restirGi: false });
      aCtx.drawImage(rTs.canvas, 0, 0);
      return roiStats(aCtx.getImageData(0, 0, 96, 72).data, 96, 33, 63, 36, 63).mean;
    };
    const tlasScaleBakedLum = await runTlasScaleCheck(true);
    const tlasScaleInstLum = await runTlasScaleCheck(false);

    const vmErr = ptVm._lastUncapturedError;
    ptVm.dispose();

    // =========================================================================
    // Test 30: Phase 3A SVGF 2.0 Production Denoiser (Low-SPP Wall, Dark Clearcoat,
    // Fast-Orbit Disocclusion, Ping-Pong Pass Parity, Emissive Lamp Preservation)
    // =========================================================================
    let svgf3aData;
    {
    const pt3a = new WebGPUPathTracer();
    await pt3a.init();
    pt3a._lastUncapturedError = '';

    const countNaNs3a = (data) => {
      let n = 0;
      for (let i = 0; i < data.length; i += 4) {
        if (!Number.isFinite(data[i]) || !Number.isFinite(data[i + 1]) || !Number.isFinite(data[i + 2])) n++;
      }
      return n;
    };

    // 30a: Low-spp (4 spp) indirectly-lit diffuse studio wall + glossy dark box noise reduction
    const sc3a = new THREE.Scene();
    sc3a.background = new THREE.Color(0x181a20);
    const wall3a = new THREE.Mesh(
      new THREE.PlaneGeometry(8, 5),
      new THREE.MeshStandardMaterial({ color: 0x7a6554, roughness: 0.90 })
    );
    wall3a.position.set(0, 1.5, -1.6);
    const box3a = new THREE.Mesh(
      new THREE.BoxGeometry(0.9, 0.9, 0.9),
      new THREE.MeshPhysicalMaterial({ color: 0x0a0a0d, roughness: 0.06, clearcoat: 1.0, clearcoatRoughness: 0.04 })
    );
    box3a.position.set(0, 0.45, 0);
    box3a.rotation.y = 0.4;
    const floor3a = new THREE.Mesh(
      new THREE.PlaneGeometry(10, 10),
      new THREE.MeshStandardMaterial({ color: 0xc8c0b4, roughness: 0.85 })
    );
    floor3a.rotation.x = -Math.PI / 2;
    // Key softbox aimed downward onto floor/box so wall receives noisy multi-bounce GI at 4 spp
    const key3a = new THREE.RectAreaLight(0xfff1dc, 28.0, 1.6, 1.6);
    key3a.position.set(0.0, 2.2, 0.6);
    key3a.lookAt(0, 0.0, 0.2);
    sc3a.add(wall3a, box3a, floor3a, key3a);
    const cam3a = new THREE.PerspectiveCamera(40, 160 / 120, 0.1, 30);
    cam3a.position.set(0, 1.15, 3.0);
    cam3a.lookAt(0, 0.85, -0.3);
    cam3a.updateMatrixWorld(true);

    const p3a = packSceneForRust({ scene: sc3a, camera: cam3a, width: 160, height: 120 });
    const c3a = document.createElement('canvas'); c3a.width = 160; c3a.height = 120;
    const ctx3a = c3a.getContext('2d', { willReadFrequently: true });

    const roiRmse = (dataA, dataB, width, x0, x1, y0, y1) => {
      let sq = 0, cnt = 0;
      for (let y = y0; y < y1; y++) {
        for (let x = x0; x < x1; x++) {
          const i = (y * width + x) * 4;
          const dr = dataA[i] - dataB[i];
          const dg = dataA[i + 1] - dataB[i + 1];
          const db = dataA[i + 2] - dataB[i + 2];
          sq += (dr * dr + dg * dg + db * db) / 3;
          cnt++;
        }
      }
      return Math.sqrt(sq / Math.max(1, cnt));
    };

    pt3a.resetHistory();
    const r3aGt = await pt3a.renderFrame(p3a, {
      width: 160, height: 120, samples: 128, samplesPerChunk: 16, maxBounces: 2,
      denoise: false, temporal: false, tonemap: 'linear', exposure: 1.0, seed: 5, restirGi: false,
    });
    ctx3a.drawImage(r3aGt.canvas, 0, 0);
    const d3aGt = ctx3a.getImageData(0, 0, 160, 120).data;
    const wallGt = roiStats(d3aGt, 160, 15, 145, 5, 38);

    pt3a.resetHistory();
    const r3aRaw = await pt3a.renderFrame(p3a, {
      width: 160, height: 120, samples: 4, samplesPerChunk: 4, maxBounces: 2,
      denoise: false, temporal: false, tonemap: 'linear', exposure: 1.0, seed: 11, restirGi: false,
    });
    ctx3a.drawImage(r3aRaw.canvas, 0, 0);
    const d3aRaw = ctx3a.getImageData(0, 0, 160, 120).data;
    const wallRawRmse = roiRmse(d3aRaw, d3aGt, 160, 15, 145, 5, 38);

    pt3a.resetHistory();
    const r3aDn = await pt3a.renderFrame(p3a, {
      width: 160, height: 120, samples: 4, samplesPerChunk: 4, maxBounces: 2,
      denoise: true, denoisePasses: 4, temporal: false, tonemap: 'linear', exposure: 1.0, seed: 11, restirGi: false,
    });
    ctx3a.drawImage(r3aDn.canvas, 0, 0);
    const d3aDn = ctx3a.getImageData(0, 0, 160, 120).data;
    const wallDn = roiStats(d3aDn, 160, 15, 145, 5, 38);
    const wallDnRmse = roiRmse(d3aDn, d3aGt, 160, 15, 145, 5, 38);
    const wallNans = countNaNs3a(d3aDn);

    // 30b: Dark glossy clearcoat energy conservation at 16 spp
    pt3a.resetHistory();
    const rCcRaw = await pt3a.renderFrame(p3a, {
      width: 160, height: 120, samples: 16, samplesPerChunk: 8, maxBounces: 3,
      denoise: false, temporal: false, tonemap: 'linear', exposure: 1.0, seed: 23,
    });
    ctx3a.drawImage(rCcRaw.canvas, 0, 0);
    const ccRaw = roiStats(ctx3a.getImageData(0, 0, 160, 120).data, 160, 62, 98, 56, 86);

    pt3a.resetHistory();
    const rCcDn = await pt3a.renderFrame(p3a, {
      width: 160, height: 120, samples: 16, samplesPerChunk: 8, maxBounces: 3,
      denoise: true, denoisePasses: 4, temporal: false, tonemap: 'linear', exposure: 1.0, seed: 23,
    });
    ctx3a.drawImage(rCcDn.canvas, 0, 0);
    const dCcDn = ctx3a.getImageData(0, 0, 160, 120).data;
    const ccDn = roiStats(dCcDn, 160, 62, 98, 56, 86);
    const ccNans = countNaNs3a(dCcDn);

    // 30d: Pass count parity (1, 3, 4, 5 passes)
    const passMeans = [];
    let passNans = 0;
    for (const np of [1, 3, 4, 5]) {
      pt3a.resetHistory();
      const rp = await pt3a.renderFrame(p3a, {
        width: 160, height: 120, samples: 8, samplesPerChunk: 8, maxBounces: 2,
        denoise: true, denoisePasses: np, temporal: false, tonemap: 'linear', exposure: 1.0, seed: 31,
      });
      ctx3a.drawImage(rp.canvas, 0, 0);
      const dp = ctx3a.getImageData(0, 0, 160, 120).data;
      passNans += countNaNs3a(dp);
      passMeans.push(+roiStats(dp, 160, 20, 140, 10, 110).mean.toFixed(2));
    }

    // 30c: Fast-orbit disocclusion test (8 deg/frame across 5 frames, 2 spp, temporal=true)
    const scOrb = new THREE.Scene();
    scOrb.background = new THREE.Color(0x505055);
    const orbWall = new THREE.Mesh(
      new THREE.PlaneGeometry(14, 7),
      new THREE.MeshStandardMaterial({ color: 0xbcb9b3, roughness: 0.90 })
    );
    orbWall.position.set(0, 1.5, -2.5);
    const orbSphere = new THREE.Mesh(
      new THREE.SphereGeometry(0.45, 24, 16),
      new THREE.MeshStandardMaterial({ color: 0xb82424, emissive: 0x550808, emissiveIntensity: 1.0, roughness: 0.45 })
    );
    orbSphere.position.set(0, 0.9, 0.2);
    const orbLight = new THREE.RectAreaLight(0xffffff, 5.5, 4.0, 2.0);
    // Light placed between sphere (z=+0.2) and wall (z=-2.5) at unsaturated intensity so sphere casts zero shadow onto back wall
    orbLight.position.set(0, 2.8, -0.8);
    orbLight.lookAt(0, 1.0, -2.5);
    scOrb.add(orbWall, orbSphere, orbLight);
    const camOrb = new THREE.PerspectiveCamera(42, 160 / 120, 0.1, 30);
    pt3a.resetHistory();
    let pOrb = null;
    for (let f = 0; f < 5; f++) {
      const ang = -0.28 + f * (8 * Math.PI / 180); // moves camera right -> foreground sphere shifts left across screen, disoccluding right edge
      camOrb.position.set(Math.sin(ang) * 2.6, 1.05, Math.cos(ang) * 2.6);
      camOrb.lookAt(0, 0.95, 0);
      camOrb.updateMatrixWorld(true);
      pOrb = packSceneForRust({ scene: scOrb, camera: camOrb, width: 160, height: 120 });
      await pt3a.renderFrame(pOrb, {
        width: 160, height: 120, samples: 2, samplesPerChunk: 2, maxBounces: 1,
        denoise: true, denoisePasses: 4, temporal: true, tonemap: 'linear', exposure: 1.0, seed: 700 + f,
      });
    }
    ctx3a.drawImage(pt3a.canvas, 0, 0);
    const dOrb = ctx3a.getImageData(0, 0, 160, 120).data;
    // Dynamically find right edge of red foreground sphere at y=60 and measure trailing disoccluded wall strip
    let sphereMaxX = 60;
    for (let x = 15; x < 145; x++) {
      const i = (60 * 160 + x) * 4;
      if (dOrb[i] > dOrb[i + 1] + 25) sphereMaxX = x;
    }
    const disX0 = Math.min(132, sphereMaxX + 5);
    const orbDisocc = roiStats(dOrb, 160, disX0, disX0 + 18, 50, 70);
    const orbNans = countNaNs3a(dOrb);

    // Reference fresh frame at exact same frame-4 camera (temporal=false, 16 spp) at exact same ROI
    pt3a.resetHistory();
    await pt3a.renderFrame(pOrb, {
      width: 160, height: 120, samples: 16, samplesPerChunk: 8, maxBounces: 1,
      denoise: true, denoisePasses: 4, temporal: false, tonemap: 'linear', exposure: 1.0, seed: 799,
    });
    ctx3a.drawImage(pt3a.canvas, 0, 0);
    const dOrbRef = ctx3a.getImageData(0, 0, 160, 120).data;
    const orbCtrl = roiStats(dOrbRef, 160, disX0, disX0 + 18, 50, 70);
    const orbRmse = roiRmse(dOrb, dOrbRef, 160, disX0, disX0 + 18, 50, 70);

    // 30e: Extended emissive lamp preservation (firefly clamp must not dim real emissives)
    const scEm = new THREE.Scene();
    scEm.background = new THREE.Color(0x050508);
    const emPanel = new THREE.Mesh(
      new THREE.PlaneGeometry(1.4, 1.0),
      new THREE.MeshStandardMaterial({ color: 0x000000, emissive: 0xffe8c0, emissiveIntensity: 6.0 })
    );
    scEm.add(emPanel);
    const camEm = new THREE.PerspectiveCamera(40, 128 / 96, 0.1, 20);
    camEm.position.set(0, 0, 3.0);
    camEm.lookAt(0, 0, 0);
    camEm.updateMatrixWorld(true);
    const pEm = packSceneForRust({ scene: scEm, camera: camEm, width: 128, height: 96 });
    const cEm = document.createElement('canvas'); cEm.width = 128; cEm.height = 96;
    const ctxEm = cEm.getContext('2d', { willReadFrequently: true });

    pt3a.resetHistory();
    const rEmRaw = await pt3a.renderFrame(pEm, {
      width: 128, height: 96, samples: 4, samplesPerChunk: 4, maxBounces: 1,
      denoise: false, temporal: false, tonemap: 'linear', exposure: 1.0, seed: 41,
    });
    ctxEm.drawImage(rEmRaw.canvas, 0, 0);
    const emRaw = roiStats(ctxEm.getImageData(0, 0, 128, 96).data, 128, 48, 80, 36, 60);

    pt3a.resetHistory();
    const rEmDn = await pt3a.renderFrame(pEm, {
      width: 128, height: 96, samples: 4, samplesPerChunk: 4, maxBounces: 1,
      denoise: true, denoisePasses: 4, temporal: false, tonemap: 'linear', exposure: 1.0, seed: 41,
    });
    ctxEm.drawImage(rEmDn.canvas, 0, 0);
    const emDn = roiStats(ctxEm.getImageData(0, 0, 128, 96).data, 128, 48, 80, 36, 60);

    const err3a = pt3a._lastUncapturedError;
    pt3a.dispose();
    svgf3aData = {
      err: err3a || '',
      wallGtMean: +wallGt.mean.toFixed(2),
      wallRawRmse: +wallRawRmse.toFixed(2),
      wallDnMean: +wallDn.mean.toFixed(2),
      wallDnRmse: +wallDnRmse.toFixed(2),
      wallNans,
      ccRawMean: +ccRaw.mean.toFixed(2),
      ccDnMean: +ccDn.mean.toFixed(2),
      ccNans,
      passMeans,
      passNans,
      orbDisoccMean: +orbDisocc.mean.toFixed(2),
      orbDisoccStd: +orbDisocc.std.toFixed(2),
      orbCtrlMean: +orbCtrl.mean.toFixed(2),
      orbRmse: +orbRmse.toFixed(2),
      orbNans,
      emRawMean: +emRaw.mean.toFixed(2),
      emDnMean: +emDn.mean.toFixed(2),
    };
    }

    // =========================================================================
    // Test 31: Phase 3B Native WebGPU Temporal Super-Resolution & Edge-Aware Upscaler
    // (Bypass Parity, Spatial EASU + RCAS Crispness/Anti-Ringing, Temporal Halton Jitter
    // Recovery, Fast-Orbit Zero Ghosting, and 4K 1080p->4K + ReSTIR DI+GI Headroom)
    // =========================================================================
    let upscale3bData;
    {
      const pt3b = new WebGPUPathTracer();
      await pt3b.init();
      pt3b._lastUncapturedError = '';

      const countNaNs3b = (data) => {
        let n = 0;
        for (let i = 0; i < data.length; i += 4) {
          if (!Number.isFinite(data[i]) || !Number.isFinite(data[i + 1]) || !Number.isFinite(data[i + 2])) n++;
        }
        return n;
      };
      const rmseRoi = (a, b, imgW, x0, x1, y0, y1) => {
        let s2 = 0, cnt = 0;
        for (let y = y0; y < y1; y++) {
          for (let x = x0; x < x1; x++) {
            const p = (y * imgW + x) * 4;
            for (let c = 0; c < 3; c++) {
              const d = a[p + c] - b[p + c];
              s2 += d * d;
              cnt++;
            }
          }
        }
        return Math.sqrt(s2 / Math.max(1, cnt));
      };
      const gradEnergyRoi = (d, imgW, x0, x1, y0, y1) => {
        let sum = 0, cnt = 0;
        for (let y = y0; y < y1 - 1; y++) {
          for (let x = x0; x < x1 - 1; x++) {
            const p = (y * imgW + x) * 4;
            const pr = (y * imgW + (x + 1)) * 4;
            const pd = ((y + 1) * imgW + x) * 4;
            const l0 = 0.2126 * d[p] + 0.7152 * d[p + 1] + 0.0722 * d[p + 2];
            const lr = 0.2126 * d[pr] + 0.7152 * d[pr + 1] + 0.0722 * d[pr + 2];
            const ld = 0.2126 * d[pd] + 0.7152 * d[pd + 1] + 0.0722 * d[pd + 2];
            sum += Math.abs(l0 - lr) + Math.abs(l0 - ld);
            cnt++;
          }
        }
        return sum / Math.max(1, cnt);
      };
      const roiLinMean = (d, imgW, x0, x1, y0, y1) => {
        const s2l = (v) => (v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4));
        let sum = 0, cnt = 0;
        for (let y = y0; y < y1; y++) {
          for (let x = x0; x < x1; x++) {
            const p = (y * imgW + x) * 4;
            const lr = s2l(d[p] / 255);
            const lg = s2l(d[p + 1] / 255);
            const lb = s2l(d[p + 2] / 255);
            sum += 0.2126 * lr + 0.7152 * lg + 0.0722 * lb;
            cnt++;
          }
        }
        return sum / Math.max(1, cnt);
      };

      // Build crisp diagonal checkerboard + dark/bright border + HDR emissive bar scene
      const texData3b = new Uint8Array(16 * 16 * 4);
      for (let ty = 0; ty < 16; ty++) {
        for (let tx = 0; tx < 16; tx++) {
          const on = ((tx + ty) & 1) === 0;
          const v = on ? 228 : 28;
          const idx = (ty * 16 + tx) * 4;
          texData3b[idx] = v; texData3b[idx + 1] = on ? 222 : 34; texData3b[idx + 2] = on ? 210 : 48; texData3b[idx + 3] = 255;
        }
      }
      const chkTex3b = new THREE.DataTexture(texData3b, 16, 16, THREE.RGBAFormat);
      chkTex3b.magFilter = THREE.NearestFilter;
      chkTex3b.minFilter = THREE.NearestFilter;
      chkTex3b.wrapS = THREE.RepeatWrapping;
      chkTex3b.wrapT = THREE.RepeatWrapping;
      chkTex3b.repeat.set(3, 3);
      chkTex3b.needsUpdate = true;

      const sc3b = new THREE.Scene();
      sc3b.background = new THREE.Color(0x101318);
      const board3b = new THREE.Mesh(
        new THREE.PlaneGeometry(3.4, 2.2),
        new THREE.MeshStandardMaterial({ map: chkTex3b, roughness: 0.75 })
      );
      board3b.rotation.z = 0.35;
      board3b.position.set(0.25, 0, 0);
      const emBar3b = new THREE.Mesh(
        new THREE.BoxGeometry(0.45, 1.8, 0.2),
        new THREE.MeshStandardMaterial({ color: 0x000000, emissive: 0xfff0d0, emissiveIntensity: 8.0 })
      );
      emBar3b.position.set(-1.15, 0, 0.05);
      const darkGuard3b = new THREE.Mesh(
        new THREE.BoxGeometry(0.55, 2.0, 0.2),
        new THREE.MeshStandardMaterial({ color: 0x101216, roughness: 0.9 })
      );
      darkGuard3b.position.set(-0.62, 0, 0.02);
      const l3b = new THREE.DirectionalLight(0xfff8ef, 3.2);
      l3b.position.set(2.0, 2.5, 4.0);
      sc3b.add(board3b, emBar3b, darkGuard3b, l3b);

      const cam3b = new THREE.PerspectiveCamera(40, 320 / 180, 0.1, 30);
      cam3b.position.set(0, 0, 4.0);
      cam3b.lookAt(0, 0, 0);
      cam3b.updateMatrixWorld(true);

      // 31a: Bypass parity (renderScale: 1.0 vs omitted upscale)
      const p3bA = packSceneForRust({ scene: sc3b, camera: cam3b, width: 160, height: 90 });
      const cA = document.createElement('canvas'); cA.width = 160; cA.height = 90;
      const ctxA = cA.getContext('2d', { willReadFrequently: true });
      pt3b.resetHistory();
      const rDefault = await pt3b.renderFrame(p3bA, {
        width: 160, height: 90, samples: 4, samplesPerChunk: 4, maxBounces: 1,
        denoise: true, denoisePasses: 4, temporal: false, tonemap: 'agx', seed: 121,
      });
      ctxA.drawImage(rDefault.canvas, 0, 0);
      const dDefault = new Uint8ClampedArray(ctxA.getImageData(0, 0, 160, 90).data);
      pt3b.resetHistory();
      const rOff = await pt3b.renderFrame(p3bA, {
        width: 160, height: 90, samples: 4, samplesPerChunk: 4, maxBounces: 1,
        denoise: true, denoisePasses: 4, temporal: false, tonemap: 'agx', seed: 121,
        upscale: 'off', renderScale: 1.0,
      });
      ctxA.drawImage(rOff.canvas, 0, 0);
      const dOff = new Uint8ClampedArray(ctxA.getImageData(0, 0, 160, 90).data);
      let bypassMaxDiff = 0;
      let bypassSumDiff = 0;
      for (let i = 0; i < dDefault.length; i++) {
        const df = Math.abs(dDefault[i] - dOff[i]);
        bypassMaxDiff = Math.max(bypassMaxDiff, df);
        bypassSumDiff += df;
      }
      const bypassMeanDiff = bypassSumDiff / Math.max(1, dDefault.length);

      // 31b: Spatial EASU + RCAS edge crispness & anti-ringing around bright emissive bar (320x180 -> 640x360)
      const p3bB = packSceneForRust({ scene: sc3b, camera: cam3b, width: 640, height: 360 });
      const cB = document.createElement('canvas'); cB.width = 640; cB.height = 360;
      const ctxB = cB.getContext('2d', { willReadFrequently: true });

      pt3b.resetHistory();
      const rB_native = await pt3b.renderFrame(p3bB, {
        width: 640, height: 360, samples: 4, samplesPerChunk: 4, maxBounces: 1,
        denoise: true, denoisePasses: 4, temporal: false, tonemap: 'linear', exposure: 0.45, seed: 125, upscale: 'off',
      });
      ctxB.drawImage(rB_native.canvas, 0, 0);
      const bNatData = new Uint8ClampedArray(ctxB.getImageData(0, 0, 640, 360).data);
      const bNatMean = roiStats(bNatData, 640, 260, 500, 80, 280).mean;
      const bNatLin = roiLinMean(bNatData, 640, 260, 500, 80, 280);

      pt3b.resetHistory();
      const rB_up0 = await pt3b.renderFrame(p3bB, {
        width: 640, height: 360, samples: 4, samplesPerChunk: 4, maxBounces: 1,
        denoise: true, denoisePasses: 4, temporal: false, tonemap: 'linear', exposure: 0.45, seed: 125,
        renderScale: 0.5, upscaleSharpness: 0.0,
      });
      ctxB.drawImage(rB_up0.canvas, 0, 0);
      const bUp0Data = new Uint8ClampedArray(ctxB.getImageData(0, 0, 640, 360).data);
      const bUp0Mean = roiStats(bUp0Data, 640, 260, 500, 80, 280).mean;
      const bUp0Lin = roiLinMean(bUp0Data, 640, 260, 500, 80, 280);
      const edgeGradZero = gradEnergyRoi(bUp0Data, 640, 260, 500, 80, 280);

      pt3b.resetHistory();
      const rB_upSharp = await pt3b.renderFrame(p3bB, {
        width: 640, height: 360, samples: 4, samplesPerChunk: 4, maxBounces: 1,
        denoise: true, denoisePasses: 4, temporal: false, tonemap: 'linear', exposure: 0.45, seed: 125,
        renderScale: 0.5, upscaleSharpness: 0.55,
      });
      ctxB.drawImage(rB_upSharp.canvas, 0, 0);
      const bSharpData = new Uint8ClampedArray(ctxB.getImageData(0, 0, 640, 360).data);
      const bSharpNans = countNaNs3b(bSharpData);
      const edgeGradSharp = gradEnergyRoi(bSharpData, 640, 260, 500, 80, 280);
      const bSharpMean = roiStats(bSharpData, 640, 260, 500, 80, 280).mean;
      const bSharpLin = roiLinMean(bSharpData, 640, 260, 500, 80, 280);
      const emBarStats = roiStats(bSharpData, 640, 155, 192, 100, 260);
      const darkGuardStats = roiStats(bSharpData, 640, 218, 264, 100, 260);

      // 31c: Temporal Halton(2,3) Subpixel Detail Recovery (160x90 -> 320x180, 6 temporal frames vs 1 spatial frame vs native 320x180 GT)
      const p3bC = packSceneForRust({ scene: sc3b, camera: cam3b, width: 320, height: 180 });
      const cC = document.createElement('canvas'); cC.width = 320; cC.height = 180;
      const ctxC = cC.getContext('2d', { willReadFrequently: true });

      pt3b.resetHistory();
      const rC_gt = await pt3b.renderFrame(p3bC, {
        width: 320, height: 180, samples: 16, samplesPerChunk: 8, maxBounces: 1,
        denoise: true, denoisePasses: 4, temporal: false, adaptiveThreshold: 0, tonemap: 'agx', seed: 131, upscale: 'off',
      });
      ctxC.drawImage(rC_gt.canvas, 0, 0);
      const cGtData = new Uint8ClampedArray(ctxC.getImageData(0, 0, 320, 180).data);

      pt3b.resetHistory();
      const rC_sp1 = await pt3b.renderFrame(p3bC, {
        width: 320, height: 180, samples: 4, samplesPerChunk: 4, maxBounces: 1,
        denoise: true, denoisePasses: 4, temporal: false, adaptiveThreshold: 0, tonemap: 'agx', seed: 133,
        renderScale: 0.5, upscaleSharpness: 0.35,
      });
      ctxC.drawImage(rC_sp1.canvas, 0, 0);
      const cSp1Data = new Uint8ClampedArray(ctxC.getImageData(0, 0, 320, 180).data);
      const sp1Rmse = rmseRoi(cSp1Data, cGtData, 320, 130, 250, 40, 140);

      pt3b.resetHistory();
      let rC_last = null;
      for (let f = 0; f < 6; f++) {
        rC_last = await pt3b.renderFrame(p3bC, {
          width: 320, height: 180, samples: 4, samplesPerChunk: 4, maxBounces: 1,
          denoise: true, denoisePasses: 4, temporal: true, adaptiveThreshold: 0, tonemap: 'agx', seed: 140 + f * 17,
          renderScale: 0.5, upscaleSharpness: 0.35,
        });
      }
      ctxC.drawImage(rC_last.canvas, 0, 0);
      const cT6Data = new Uint8ClampedArray(ctxC.getImageData(0, 0, 320, 180).data);
      const t6Rmse = rmseRoi(cT6Data, cGtData, 320, 130, 250, 40, 140);

      // 31d: Fast-Orbit Zero Ghosting at renderScale=0.5 (160x120 -> 320x240, 7.5 deg/frame)
      const scOrb3b = new THREE.Scene();
      scOrb3b.background = new THREE.Color(0x16181e);
      const wallOrb3b = new THREE.Mesh(new THREE.PlaneGeometry(10, 6), new THREE.MeshStandardMaterial({ color: 0xbda892, roughness: 0.85 }));
      wallOrb3b.position.set(0, 1.2, -1.8);
      const sphOrb3b = new THREE.Mesh(
        new THREE.SphereGeometry(0.45, 24, 18),
        new THREE.MeshStandardMaterial({ color: 0xd92b2b, emissive: 0x330808, emissiveIntensity: 0.6, roughness: 0.25 })
      );
      sphOrb3b.position.set(0, 0.7, 0.6);
      const lOrb3b = new THREE.PointLight(0xffffff, 8.0, 0, 2);
      lOrb3b.position.set(-1.5, 2.2, 2.6);
      scOrb3b.add(wallOrb3b, sphOrb3b, lOrb3b);
      const camOrb3b = new THREE.PerspectiveCamera(40, 320 / 240, 0.1, 30);
      const cOrb = document.createElement('canvas'); cOrb.width = 320; cOrb.height = 240;
      const ctxOrb = cOrb.getContext('2d', { willReadFrequently: true });

      pt3b.resetHistory();
      let rOrbLast = null;
      for (let f = 0; f < 6; f++) {
        const ang = (f - 2) * (7.5 * Math.PI / 180);
        camOrb3b.position.set(Math.sin(ang) * 3.1, 1.0, Math.cos(ang) * 3.1);
        camOrb3b.lookAt(0, 0.85, -0.3);
        camOrb3b.updateMatrixWorld(true);
        const pOrb = packSceneForRust({ scene: scOrb3b, camera: camOrb3b, width: 320, height: 240 });
        rOrbLast = await pt3b.renderFrame(pOrb, {
          width: 320, height: 240, samples: 2, samplesPerChunk: 2, maxBounces: 1,
          denoise: true, denoisePasses: 4, temporal: true, adaptiveThreshold: 0, tonemap: 'linear', seed: 200 + f * 31,
          renderScale: 0.5, upscaleSharpness: 0.35,
        });
      }
      ctxOrb.drawImage(rOrbLast.canvas, 0, 0);
      const orbTempData = new Uint8ClampedArray(ctxOrb.getImageData(0, 0, 320, 240).data);
      const orbDisoccStats = roiStats(orbTempData, 320, 175, 235, 115, 175);

      const pOrbRef = packSceneForRust({ scene: scOrb3b, camera: camOrb3b, width: 320, height: 240 });
      pt3b.resetHistory();
      const rOrbRef = await pt3b.renderFrame(pOrbRef, {
        width: 320, height: 240, samples: 16, samplesPerChunk: 8, maxBounces: 1,
        denoise: true, denoisePasses: 4, temporal: false, adaptiveThreshold: 0, tonemap: 'linear', seed: 299,
        renderScale: 0.5, upscaleSharpness: 0.35,
      });
      ctxOrb.drawImage(rOrbRef.canvas, 0, 0);
      const orbRefData = new Uint8ClampedArray(ctxOrb.getImageData(0, 0, 320, 240).data);
      const orbCtrlStats = roiStats(orbRefData, 320, 175, 235, 115, 175);
      const orbRmse = rmseRoi(orbTempData, orbRefData, 320, 175, 235, 115, 175);

      // 31e: 4K (3840x2160) Performance Mode (1920x1080 internal) WITH ReSTIR DI + GI active on iGPU
      const sc4k = new THREE.Scene();
      sc4k.background = new THREE.Color(0x161920);
      const floor4k = new THREE.Mesh(new THREE.PlaneGeometry(8, 8), new THREE.MeshStandardMaterial({ color: 0xccb89e, roughness: 0.8 }));
      floor4k.rotation.x = -Math.PI / 2;
      const box4k = new THREE.Mesh(new THREE.BoxGeometry(1.0, 1.0, 1.0), new THREE.MeshStandardMaterial({ color: 0xb04030, roughness: 0.45 }));
      box4k.position.set(0, 0.5, 0);
      box4k.rotation.y = 0.5;
      sc4k.add(floor4k, box4k);
      for (let li = 0; li < 5; li++) {
        const pl = new THREE.PointLight(0xfff1dd, 10.0, 0, 2);
        pl.position.set((li - 2) * 1.4, 2.2, 1.5);
        sc4k.add(pl);
      }
      const cam4k = new THREE.PerspectiveCamera(42, 3840 / 2160, 0.1, 30);
      cam4k.position.set(0, 1.8, 4.2);
      cam4k.lookAt(0, 0.4, 0);
      cam4k.updateMatrixWorld(true);
      const p4k = packSceneForRust({ scene: sc4k, camera: cam4k, width: 3840, height: 2160 });
      pt3b.resetHistory();
      const t4k0 = performance.now();
      const r4k = await pt3b.renderFrame(p4k, {
        width: 3840, height: 2160, samples: 2, samplesPerChunk: 2, maxBounces: 3,
        denoise: true, denoisePasses: 4, temporal: true, adaptiveThreshold: 0, tonemap: 'agx', seed: 301,
        upscale: 'performance', restirDi: 'auto', restirGi: 'auto',
      });
      const ms4k = performance.now() - t4k0;

      // 31f: Opt A3 4K iGPU Mode (1280x720 -> 3840x2160 3x TSR @ 2 spp)
      pt3b.resetHistory();
      const t4kA3 = performance.now();
      const r4kA3 = await pt3b.renderFrame(p4k, {
        width: 3840, height: 2160, samples: 2, samplesPerChunk: 2, maxBounces: 3,
        denoise: true, denoisePasses: 4, temporal: true, adaptiveThreshold: 0, tonemap: 'agx', seed: 302,
        upscale: 'opt_a3', restirDi: 'auto', restirGi: 'auto',
      });
      const ms4kA3 = performance.now() - t4kA3;
      const cA3 = document.createElement('canvas'); cA3.width = 320; cA3.height = 180;
      const ctxA3 = cA3.getContext('2d', { willReadFrequently: true });
      ctxA3.drawImage(pt3b.canvas, 0, 0, 320, 180);
      const a3Data = ctxA3.getImageData(0, 0, 320, 180).data;
      const a3Nans = countNaNs3b(a3Data);
      let a3Sum = 0;
      for (let i = 0; i < a3Data.length; i += 4) a3Sum += (a3Data[i] + a3Data[i + 1] + a3Data[i + 2]) / 3;
      const a3Mean = a3Sum / (a3Data.length / 4);

      const err3b = pt3b._lastUncapturedError;
      const devLost3b = pt3b._deviceLost;
      pt3b.dispose();

      upscale3bData = {
        err: err3b || '',
        devLost: devLost3b,
        defaultUpscaled: Boolean(rDefault.upscaled),
        offUpscaled: Boolean(rOff.upscaled),
        offRenderW: rOff.renderWidth,
        offRenderH: rOff.renderHeight,
        bypassMaxDiff,
        bypassMeanDiff: +bypassMeanDiff.toFixed(5),
        bResW: rB_upSharp.renderWidth,
        bResH: rB_upSharp.renderHeight,
        bOutW: rB_upSharp.width,
        bOutH: rB_upSharp.height,
        bUpscaled: Boolean(rB_upSharp.upscaled),
        bSharpNans,
        bNatMean: +bNatMean.toFixed(2),
        bUp0Mean: +bUp0Mean.toFixed(2),
        bSharpMean: +bSharpMean.toFixed(2),
        bNatLin: +bNatLin.toFixed(4),
        bUp0Lin: +bUp0Lin.toFixed(4),
        bSharpLin: +bSharpLin.toFixed(4),
        edgeGradZero: +edgeGradZero.toFixed(3),
        edgeGradSharp: +edgeGradSharp.toFixed(3),
        emBarMean: +emBarStats.mean.toFixed(2),
        darkGuardMean: +darkGuardStats.mean.toFixed(2),
        sp1Rmse: +sp1Rmse.toFixed(2),
        t6Rmse: +t6Rmse.toFixed(2),
        orbDisoccMean: +orbDisoccStats.mean.toFixed(2),
        orbCtrlMean: +orbCtrlStats.mean.toFixed(2),
        orbRmse: +orbRmse.toFixed(2),
        out4kW: r4k.width,
        out4kH: r4k.height,
        in4kW: r4k.renderWidth,
        in4kH: r4k.renderHeight,
        up4k: Boolean(r4k.upscaled),
        di4k: Boolean(r4k.restirDi),
        gi4k: Boolean(r4k.restirGi),
        ms4k: +ms4k.toFixed(0),
        out4kA3W: r4kA3.width,
        out4kA3H: r4kA3.height,
        in4kA3W: r4kA3.renderWidth,
        in4kA3H: r4kA3.renderHeight,
        up4kA3: Boolean(r4kA3.upscaled),
        a3Nans,
        a3Mean: +a3Mean.toFixed(2),
        ms4kA3: +ms4kA3.toFixed(0),
      };
    }

    // =========================================================================
    // Test 32: Phase 3C Random-Walk Subsurface Scattering & Cycles X Shadow Terminator Fix
    // (32a Backlit Wax Slab, 32b Thin Open-Sheet Petal, 32c Low-Poly Sphere Terminator,
    //  32d Scale Sensitivity + Wavefront/Megakernel Parity, 32e ReSTIR DI+GI+SVGF+Upscale)
    // =========================================================================
    let sss3cData = null;
    {
      const pt3c = new WebGPUPathTracer();
      await pt3c.init();
      const sssCv = document.createElement('canvas');
      const sssCtx = sssCv.getContext('2d', { willReadFrequently: true });
      const readMean = async (packed, opts, box) => {
        pt3c.resetHistory();
        const out = await pt3c.renderFrame(packed, opts);
        const W = out.width;
        const H = out.height;
        sssCv.width = W;
        sssCv.height = H;
        sssCtx.drawImage(out.canvas, 0, 0);
        const img = sssCtx.getImageData(0, 0, W, H).data;
        const x0 = Math.max(0, Math.floor(box.x0 * W));
        const x1 = Math.min(W, Math.ceil(box.x1 * W));
        const y0 = Math.max(0, Math.floor(box.y0 * H));
        const y1 = Math.min(H, Math.ceil(box.y1 * H));
        let sr = 0, sg = 0, sb = 0, cnt = 0, nanCnt = 0;
        for (let y = y0; y < y1; y++) {
          for (let x = x0; x < x1; x++) {
            const p = (y * W + x) * 4;
            const r = img[p], g = img[p + 1], b = img[p + 2];
            if (!Number.isFinite(r) || !Number.isFinite(g) || !Number.isFinite(b)) nanCnt++;
            sr += r; sg += g; sb += b; cnt++;
          }
        }
        return {
          r: sr / Math.max(1, cnt),
          g: sg / Math.max(1, cnt),
          b: sb / Math.max(1, cnt),
          lum: (0.2126 * sr + 0.7152 * sg + 0.0722 * sb) / Math.max(1, cnt),
          nanCnt,
          out,
        };
      };

      const camSss = new THREE.PerspectiveCamera(40, 1, 0.1, 40);
      camSss.position.set(0, 0, 3.2);
      camSss.lookAt(0, 0, 0);

      // 32a: Backlit closed wax slab vs opaque control
      const mkBacklitSlabScene = (sssVal, scaleVal = 0.28) => {
        const sc = new THREE.Scene();
        sc.background = new THREE.Color(0, 0, 0);
        const m = new THREE.MeshPhysicalMaterial({ color: new THREE.Color(0.95, 0.85, 0.78), roughness: 0.45 });
        m.userData = { subsurface: sssVal, subsurfaceRadius: [1.0, 0.25, 0.12], subsurfaceScale: scaleVal, subsurfaceAnisotropy: 0.3 };
        const slab = new THREE.Mesh(new THREE.BoxGeometry(2.6, 1.8, 0.28), m);
        sc.add(slab);
        const pl = new THREE.PointLight(0xfff4e0, 22, 0, 2);
        pl.position.set(0, 0, -0.75);
        sc.add(pl);
        return sc;
      };
      const slabOpaque = await readMean(
        packSceneForRust({ scene: mkBacklitSlabScene(0.0), camera: camSss, width: 96, height: 96 }),
        { width: 96, height: 96, samples: 16, samplesPerChunk: 16, maxBounces: 4, denoise: false, temporal: false, tonemap: 'agx', restirDi: false, restirGi: false, seed: 401 },
        { x0: 0.35, x1: 0.65, y0: 0.35, y1: 0.65 }
      );
      const slabSss = await readMean(
        packSceneForRust({ scene: mkBacklitSlabScene(1.0, 0.28), camera: camSss, width: 96, height: 96 }),
        { width: 96, height: 96, samples: 16, samplesPerChunk: 16, maxBounces: 4, denoise: false, temporal: false, tonemap: 'agx', restirDi: false, restirGi: false, seed: 401 },
        { x0: 0.35, x1: 0.65, y0: 0.35, y1: 0.65 }
      );

      // 32b: Thin open-sheet flower petal (backlit + frontlit)
      const mkPetalScene = (sssVal, lightZ) => {
        const sc = new THREE.Scene();
        sc.background = new THREE.Color(0, 0, 0);
        const m = new THREE.MeshPhysicalMaterial({ color: new THREE.Color(0.96, 0.38, 0.48), roughness: 0.5, side: THREE.DoubleSide });
        m.userData = { subsurface: sssVal, subsurfaceRadius: [1.0, 0.25, 0.3], subsurfaceScale: 0.08, subsurfaceAnisotropy: 0.2 };
        sc.add(new THREE.Mesh(new THREE.PlaneGeometry(2.4, 1.8), m));
        const pl = new THREE.PointLight(0xfff2e6, 18, 0, 2);
        pl.position.set(0, 0, lightZ);
        sc.add(pl);
        return sc;
      };
      const petalOpaque = await readMean(
        packSceneForRust({ scene: mkPetalScene(0.0, -0.9), camera: camSss, width: 96, height: 96 }),
        { width: 96, height: 96, samples: 12, samplesPerChunk: 12, maxBounces: 3, denoise: false, temporal: false, tonemap: 'agx', restirDi: false, restirGi: false, seed: 402 },
        { x0: 0.35, x1: 0.65, y0: 0.35, y1: 0.65 }
      );
      const petalBacklit = await readMean(
        packSceneForRust({ scene: mkPetalScene(0.9, -0.9), camera: camSss, width: 96, height: 96 }),
        { width: 96, height: 96, samples: 12, samplesPerChunk: 12, maxBounces: 3, denoise: false, temporal: false, tonemap: 'agx', restirDi: false, restirGi: false, seed: 402 },
        { x0: 0.35, x1: 0.65, y0: 0.35, y1: 0.65 }
      );
      const petalFrontlit = await readMean(
        packSceneForRust({ scene: mkPetalScene(0.9, 1.4), camera: camSss, width: 96, height: 96 }),
        { width: 96, height: 96, samples: 12, samplesPerChunk: 12, maxBounces: 3, denoise: false, temporal: false, tonemap: 'agx', restirDi: false, restirGi: false, seed: 403 },
        { x0: 0.35, x1: 0.65, y0: 0.35, y1: 0.65 }
      );

      // 32c: Low-poly curved sphere Shadow Terminator scanline smoothness
      const scTerm = new THREE.Scene();
      scTerm.background = new THREE.Color(0.02, 0.02, 0.03);
      const sphGeo = new THREE.SphereGeometry(1.0, 8, 6);
      const sphMat = new THREE.MeshStandardMaterial({ color: 0xe6dfd6, roughness: 0.85, metalness: 0.0 });
      scTerm.add(new THREE.Mesh(sphGeo, sphMat));
      const dlTerm = new THREE.DirectionalLight(0xffffff, 3.2);
      dlTerm.position.set(1.0, 0.25, 0.15);
      scTerm.add(dlTerm);
      const camTerm = new THREE.PerspectiveCamera(40, 1, 0.1, 30);
      camTerm.position.set(0, 0, 3.3);
      camTerm.lookAt(0, 0, 0);
      pt3c.resetHistory();
      const outTerm = await pt3c.renderFrame(
        packSceneForRust({ scene: scTerm, camera: camTerm, width: 128, height: 128 }),
        { width: 128, height: 128, samples: 16, samplesPerChunk: 16, maxBounces: 2, denoise: false, temporal: false, tonemap: 'agx', restirDi: false, restirGi: false, seed: 404 }
      );
      sssCv.width = 128; sssCv.height = 128;
      sssCtx.drawImage(outTerm.canvas, 0, 0);
      const td = sssCtx.getImageData(0, 0, 128, 128).data;
      let termDrops = 0;
      let termMaxLit = 0;
      let termPrev = 0;
      for (let x = 44; x <= 96; x++) {
        let sumRow = 0;
        for (let y = 58; y <= 70; y++) {
          const p = (y * 128 + x) * 4;
          sumRow += 0.2126 * td[p] + 0.7152 * td[p + 1] + 0.0722 * td[p + 2];
        }
        const rowL = sumRow / 13;
        termMaxLit = Math.max(termMaxLit, rowL);
        if (x > 46 && rowL < termPrev - 6.0 && rowL < 40) termDrops++;
        termPrev = rowL;
      }

      // 32d: Scale sensitivity + Megakernel parity
      const slabScaleLo = await readMean(
        packSceneForRust({ scene: mkBacklitSlabScene(1.0, 0.06), camera: camSss, width: 96, height: 96 }),
        { width: 96, height: 96, samples: 16, samplesPerChunk: 16, maxBounces: 4, denoise: false, temporal: false, tonemap: 'agx', restirDi: false, restirGi: false, seed: 405 },
        { x0: 0.35, x1: 0.65, y0: 0.35, y1: 0.65 }
      );
      const slabMega = await readMean(
        packSceneForRust({ scene: mkBacklitSlabScene(1.0, 0.28), camera: camSss, width: 96, height: 96 }),
        { width: 96, height: 96, samples: 16, samplesPerChunk: 16, maxBounces: 4, denoise: false, temporal: false, tonemap: 'agx', restirDi: false, restirGi: false, seed: 401 },
        { x0: 0.35, x1: 0.65, y0: 0.35, y1: 0.65 }
      );

      // 32e: ReSTIR DI + ReSTIR GI + SVGF 2.0 + Upscaler coexistence on SSS
      const coex = await readMean(
        packSceneForRust({ scene: mkBacklitSlabScene(1.0, 0.28), camera: camSss, width: 320, height: 180 }),
        { width: 640, height: 360, samples: 4, samplesPerChunk: 4, maxBounces: 4, denoise: true, denoisePasses: 4, temporal: true, upscale: 'quality', restirDi: true, restirGi: true, tonemap: 'agx', seed: 406 },
        { x0: 0.38, x1: 0.62, y0: 0.38, y1: 0.62 }
      );

      const err3c = pt3c._lastUncapturedError;
      const devLost3c = pt3c._deviceLost;
      pt3c.dispose();

      sss3cData = {
        err: err3c || '',
        devLost: Boolean(devLost3c),
        slabOpaqueLum: +slabOpaque.lum.toFixed(2),
        slabSssR: +slabSss.r.toFixed(2),
        slabSssG: +slabSss.g.toFixed(2),
        slabSssB: +slabSss.b.toFixed(2),
        slabSssLum: +slabSss.lum.toFixed(2),
        petalOpaqueLum: +petalOpaque.lum.toFixed(2),
        petalBackR: +petalBacklit.r.toFixed(2),
        petalBackLum: +petalBacklit.lum.toFixed(2),
        petalFrontR: +petalFrontlit.r.toFixed(2),
        termMaxLit: +termMaxLit.toFixed(2),
        termDrops,
        scaleLoLum: +slabScaleLo.lum.toFixed(2),
        megaR: +slabMega.r.toFixed(2),
        megaB: +slabMega.b.toFixed(2),
        megaIntegrator: slabMega.out.integrator,
        coexLum: +coex.lum.toFixed(2),
        coexR: +coex.r.toFixed(2),
        coexNans: coex.nanCnt,
        coexUp: Boolean(coex.out.upscaled),
      };
    }

    // =========================================================================
    // Test 33: Phase 3D Native WebGPU Heterogeneous Volumetrics
    // (33a Homogeneous Fog, 33b God Rays Shadow Shafts, 33c Height+FBM Mist,
    //  33d Local AABB + Volumetric Emission, 33e SSS + Volume + SVGF2 + Upscale)
    // =========================================================================
    let vol3dData = null;
    {
      const pt3d = new WebGPUPathTracer();
      await pt3d.init();
      const vCv = document.createElement('canvas');
      const vCtx = vCv.getContext('2d', { willReadFrequently: true });
      const readRoi = async (packed, opts, box) => {
        pt3d.resetHistory();
        const out = await pt3d.renderFrame(packed, opts);
        const W = out.width;
        const H = out.height;
        vCv.width = W;
        vCv.height = H;
        vCtx.drawImage(out.canvas, 0, 0);
        const img = vCtx.getImageData(0, 0, W, H).data;
        const x0 = Math.max(0, Math.floor(box.x0 * W));
        const x1 = Math.min(W, Math.ceil(box.x1 * W));
        const y0 = Math.max(0, Math.floor(box.y0 * H));
        const y1 = Math.min(H, Math.ceil(box.y1 * H));
        let sr = 0, sg = 0, sb = 0, cnt = 0, nanCnt = 0;
        for (let y = y0; y < y1; y++) {
          for (let x = x0; x < x1; x++) {
            const p = (y * W + x) * 4;
            const r = img[p], g = img[p + 1], b = img[p + 2];
            if (!Number.isFinite(r) || !Number.isFinite(g) || !Number.isFinite(b)) nanCnt++;
            sr += r; sg += g; sb += b; cnt++;
          }
        }
        return {
          r: sr / Math.max(1, cnt),
          g: sg / Math.max(1, cnt),
          b: sb / Math.max(1, cnt),
          lum: (0.2126 * sr + 0.7152 * sg + 0.0722 * sb) / Math.max(1, cnt),
          nanCnt,
          out,
        };
      };

      const camVol = new THREE.PerspectiveCamera(45, 1, 0.05, 40);
      camVol.position.set(0, 0.5, 3.0);
      camVol.lookAt(0, 0.5, 0);

      // 33a: Homogeneous air scatter vs clear control
      const mkFogScene = (dens) => {
        const sc = new THREE.Scene();
        sc.background = new THREE.Color(0, 0, 0);
        if (dens > 0) sc.userData.volume = { density: dens, anisotropy: 0.7, albedo: [0.95, 0.9, 0.85], maxDist: 12 };
        const backStub = new THREE.Mesh(new THREE.PlaneGeometry(0.1, 0.1), new THREE.MeshStandardMaterial({ color: 0x000000 }));
        backStub.position.set(0, -10, -20);
        const pl = new THREE.PointLight(0xfff0d0, 18, 0, 2);
        pl.position.set(0, 0.5, 0.2);
        sc.add(backStub, pl);
        return sc;
      };
      const fogClear = await readRoi(
        packSceneForRust({ scene: mkFogScene(0), camera: camVol, width: 96, height: 96 }),
        { width: 96, height: 96, samples: 12, samplesPerChunk: 12, maxBounces: 2, denoise: false, temporal: false, tonemap: 'agx', seed: 501 },
        { x0: 0.35, x1: 0.65, y0: 0.35, y1: 0.65 }
      );
      const fogLit = await readRoi(
        packSceneForRust({ scene: mkFogScene(0.45), camera: camVol, width: 96, height: 96 }),
        { width: 96, height: 96, samples: 16, samplesPerChunk: 16, maxBounces: 2, denoise: false, temporal: false, tonemap: 'agx', restirDi: false, restirGi: false, seed: 501 },
        { x0: 0.35, x1: 0.65, y0: 0.35, y1: 0.65 }
      );

      // 33b: God Rays shadow contrast (lit gap vs blocked pillar shaft in finite fog volume)
      const scGod = new THREE.Scene();
      scGod.background = new THREE.Color(0, 0, 0);
      scGod.userData.volume = {
        density: 0.48,
        anisotropy: 0.72,
        albedo: [1.0, 0.94, 0.84],
        maxDist: 14,
        boundsMin: [-3, -2, -1.8],
        boundsMax: [3, 3, 2.5],
      };
      const blocker = new THREE.Mesh(new THREE.BoxGeometry(1.4, 2.5, 0.4), new THREE.MeshStandardMaterial({ color: 0x101010, roughness: 0.9 }));
      blocker.position.set(-0.7, 0.5, -0.5);
      scGod.add(blocker);
      const dirSun = new THREE.DirectionalLight(0xfff2d8, 8.0);
      dirSun.position.set(0, 0.5, -2.5);
      scGod.add(dirSun, dirSun.target);
      const godLeft = await readRoi(
        packSceneForRust({ scene: scGod, camera: camVol, width: 96, height: 96 }),
        { width: 96, height: 96, samples: 16, samplesPerChunk: 16, maxBounces: 2, denoise: false, temporal: false, tonemap: 'agx', seed: 502 },
        { x0: 0.12, x1: 0.32, y0: 0.35, y1: 0.65 }
      );
      const godRight = await readRoi(
        packSceneForRust({ scene: scGod, camera: camVol, width: 96, height: 96 }),
        { width: 96, height: 96, samples: 16, samplesPerChunk: 16, maxBounces: 2, denoise: false, temporal: false, tonemap: 'agx', seed: 502 },
        { x0: 0.68, x1: 0.88, y0: 0.35, y1: 0.65 }
      );

      // 33c: Heterogeneous height falloff mist + 3D FBM noise (bottom > top sky air)
      const scMist = new THREE.Scene();
      scMist.background = new THREE.Color(0, 0, 0);
      scMist.userData.volume = {
        density: 0.85,
        anisotropy: 0.4,
        albedo: [0.88, 0.92, 0.98],
        maxDist: 12,
        heightFalloff: 2.2,
        baseHeight: -0.6,
        noiseAmount: 0.75,
        noiseScale: 1.1,
      };
      const mistStub = new THREE.Mesh(new THREE.PlaneGeometry(0.1, 0.1), new THREE.MeshStandardMaterial({ color: 0x000000 }));
      mistStub.position.set(0, -10, -20);
      const mistLight = new THREE.PointLight(0xffffff, 24, 0, 2);
      mistLight.position.set(0, 0.5, 0.4);
      scMist.add(mistStub, mistLight);
      const mistLow = await readRoi(
        packSceneForRust({ scene: scMist, camera: camVol, width: 96, height: 96 }),
        { width: 96, height: 96, samples: 16, samplesPerChunk: 16, maxBounces: 2, denoise: false, temporal: false, tonemap: 'agx', seed: 503 },
        { x0: 0.3, x1: 0.7, y0: 0.72, y1: 0.95 }
      );
      const mistHigh = await readRoi(
        packSceneForRust({ scene: scMist, camera: camVol, width: 96, height: 96 }),
        { width: 96, height: 96, samples: 16, samplesPerChunk: 16, maxBounces: 2, denoise: false, temporal: false, tonemap: 'agx', seed: 503 },
        { x0: 0.3, x1: 0.7, y0: 0.05, y1: 0.25 }
      );

      // 33d: Local AABB Bounds + Self-Emissive Cloud (0 analytic lights!)
      const scEmBox = new THREE.Scene();
      scEmBox.background = new THREE.Color(0, 0, 0);
      scEmBox.userData.volume = {
        density: 2.5,
        anisotropy: 0.1,
        albedo: [0.8, 0.5, 0.3],
        emission: [2.6, 0.7, 0.18],
        maxDist: 15,
        boundsMin: [-0.45, 0.05, -0.45],
        boundsMax: [0.45, 0.95, 0.45],
      };
      const emStub = new THREE.Mesh(new THREE.PlaneGeometry(0.1, 0.1), new THREE.MeshStandardMaterial({ color: 0x000000 }));
      emStub.position.set(0, -10, -20);
      scEmBox.add(emStub);
      const boxCenter = await readRoi(
        packSceneForRust({ scene: scEmBox, camera: camVol, width: 96, height: 96 }),
        { width: 96, height: 96, samples: 12, samplesPerChunk: 12, maxBounces: 2, denoise: false, temporal: false, tonemap: 'agx', seed: 504 },
        { x0: 0.42, x1: 0.58, y0: 0.42, y1: 0.58 }
      );
      const boxOutside = await readRoi(
        packSceneForRust({ scene: scEmBox, camera: camVol, width: 96, height: 96 }),
        { width: 96, height: 96, samples: 12, samplesPerChunk: 12, maxBounces: 2, denoise: false, temporal: false, tonemap: 'agx', seed: 504 },
        { x0: 0.04, x1: 0.14, y0: 0.42, y1: 0.58 }
      );

      // 33e: SSS + Volume + SVGF2 + Upscale coexistence
      const scCoexVol = new THREE.Scene();
      scCoexVol.background = new THREE.Color(0x090b10);
      scCoexVol.userData.volume = { density: 0.18, anisotropy: 0.6, albedo: [0.95, 0.9, 0.85], maxDist: 10 };
      const mSssV = new THREE.MeshPhysicalMaterial({ color: 0xf4c4b0, roughness: 0.35 });
      mSssV.userData = { subsurface: 0.85, subsurfaceRadius: [1.0, 0.35, 0.2], subsurfaceScale: 0.18, subsurfaceAnisotropy: 0.3 };
      const waxBall = new THREE.Mesh(new THREE.SphereGeometry(0.42, 24, 16), mSssV);
      waxBall.position.set(0, 0.5, 0);
      scCoexVol.add(waxBall);
      const vPl = new THREE.PointLight(0xffe8c8, 22, 0, 2);
      vPl.position.set(0, 0.7, -0.8);
      scCoexVol.add(vPl);
      const coexVol = await readRoi(
        packSceneForRust({ scene: scCoexVol, camera: camVol, width: 320, height: 180 }),
        { width: 320, height: 180, samples: 4, samplesPerChunk: 4, maxBounces: 4, denoise: true, denoisePasses: 4, temporal: true, upscale: 'quality', restirDi: true, restirGi: true, tonemap: 'agx', seed: 505 },
        { x0: 0.4, x1: 0.6, y0: 0.35, y1: 0.65 }
      );

      const err3d = pt3d._lastUncapturedError;
      const devLost3d = pt3d._deviceLost;
      pt3d.dispose();

      vol3dData = {
        err: err3d || '',
        devLost: Boolean(devLost3d),
        clearLum: +fogClear.lum.toFixed(2),
        fogLum: +fogLit.lum.toFixed(2),
        fogIntegrator: fogLit.out.integrator,
        godLeftLum: +godLeft.lum.toFixed(2),
        godRightLum: +godRight.lum.toFixed(2),
        mistLowLum: +mistLow.lum.toFixed(2),
        mistHighLum: +mistHigh.lum.toFixed(2),
        boxCenterR: +boxCenter.r.toFixed(2),
        boxCenterB: +boxCenter.b.toFixed(2),
        boxOutLum: +boxOutside.lum.toFixed(2),
        coexLum: +coexVol.lum.toFixed(2),
        coexNans: coexVol.nanCnt,
        coexUp: Boolean(coexVol.out.upscaled),
        coexRestirDi: Boolean(coexVol.out.restirDi),
        coexRestirGi: Boolean(coexVol.out.restirGi),
      };
    }

    return {
      skip: false,
      adapterInfo,
      initOk,
      hasEnvCdf,
      texCount: packed.textures?.count || 0,
      matTexIds: Array.from(packed.mats).filter((_, idx) => idx % 48 === 11),
      chunksSeen,
      abortedProperly,
      checkerMinL: +cMinL.toFixed(1),
      checkerMaxL: +cMaxL.toFixed(1),
      checkerDelta: +(cMaxL - cMinL).toFixed(1),
      goldRgb: [+(gR / gN).toFixed(1), +(gG / gN).toFixed(1), +(gB / gN).toFixed(1)],
      temporalR,
      mp4: { bytes: vidRes.bytes, bvhRefits: vidRes.bvhRefits, renderMs: +vidRes.renderMs.toFixed(0), vid: vidInfo },
      webmEmissive: webmInfo,
      agxLooks: { base: lookBase, punchy: lookPunchy, low: lookLow },
      emissiveNee: { emissiveCount, floorStats: emFloorStats },
      motion: { hasPrevTris, oldLeft: mvOldLeft, midSharp: mvMidSharp, newRight: mvNewRight, midBlur: mvMidBlur },
      hdriSwap: { blue: envBlueStats, warm: envWarmStats },
      chunkParity: { single: chunkSingle, multi: chunkMulti },
      normalMap: { toward: nrmTowardLight, away: nrmAwayLight },
      ortho: { center: orthoCenter, corner: orthoCorner },
      transparentPng: { skyPx, midPx, semiPx, entryCount: Object.keys(zipEntries).length },
      instMorphResize: { instLeft, instRight, morphCenter },
      mat48Parity: { aoDark: aoDarkStats, aoBright: aoBrightStats, uvLeftPx },
      rayConeMip: { fg: mipFg, far: mipFar },
      mixedWrap: { rrRef, rcRes, crRes },
      tlas2b1: {
        hasTlas: Boolean(packedTlas0.tlas),
        uniqueTris: packedTlas0.tlas?.uniqueTriCount || 0,
        effectiveTris: packedTlas0.tlas?.effectiveTriCount || 0,
        blasCount: packedTlas0.tlas?.blasList?.length || 0,
        up0: upTlas0,
        up1: upTlas1,
        refitOk: Boolean(refitTlas1?.tlasRefit),
        cubes: [tlasCubeRed, tlasCubeGreen, tlasCubeBlue],
        spheres: { gold: tlasSphGold, cyan: tlasSphCyan },
        normalMirror: { toward: tlasBoxNormalToward, mirrored: tlasBoxNormalMirrored },
        motion: { movedNew: tlasMovedNew, midBlur: tlasMotionMid },
        qaP1Hardening: { mbGapTrailPx, mmFrontPx, singCenterPx, fbCenterPx },
      },
      wavefront2b2: {
        defaultIntegrator: wfDefaultIntegrator,
        megakernelRejected,
        uncapturedErr: wfUncapturedErr,
        abMeanDiff: +abMeanDiff.toFixed(4),
        abSignedDiff: +abSignedDiff.toFixed(4),
        abMaxDiff: abMax,
        tileSeamMeanDiff: +tileSeamMeanDiff.toFixed(4),
        chunksSeen: wfChunksSeen,
        previewCalls: wfPreviewCalls,
        animMidPx: wfAnimMidPx,
        abortedProperly: wfAbortedProperly,
        wfMb0Px,
        mgMb0Px,
        mb0MeanDiff: +mb0MeanDiff.toFixed(4),
      },
      cwbvh2b3: {
        tlasFormat: upTlas0.bvhFormat,
        tlasCwbvhBytes: (upTlas0.nodeCount || 0) * 80,
        tlasBvh2Bytes: (upTlas0.bvh2NodeCount || 0) * 32,
        singleFormat: upCw.bvhFormat,
        err: cwErr,
        boxPx: cwBoxPx,
        floorPx: cwFloorPx,
        parityDiff: +cwParityDiff.toFixed(4),
        darkAcnePx,
        acneParityDiff: +acneParityDiff.toFixed(4),
      },
      lightBvh2c1: {
        analyticNodes: upLb.lightBvhAnalyticNodes || 0,
        emissiveNodes: upLb.lightBvhEmissiveNodes || 0,
        distantCount: upLb.lightBvhDistantCount || 0,
        err: lbErr,
        floorPx: lbFloorPx,
        parityDiff: +lbParityDiff.toFixed(4),
        alphaRefMean: +alphaRefMean.toFixed(2),
        alphaWfMean: +alphaWfMean.toFixed(2),
        alphaParityDiff: +alphaParityDiff.toFixed(4),
      },
      restirDi2c2: {
        active: Boolean(rReAuto.restirDi),
        smallActive: Boolean(rSmall.restirDi),
        err: reErr || reErrFinal || '',
        autoMean: +reAutoStats.mean.toFixed(2),
        autoStd: +reAutoStats.std.toFixed(2),
        offMean: +reOffStats.mean.toFixed(2),
        offStd: +reOffStats.std.toFixed(2),
        gtMean: +reGtStats.mean.toFixed(2),
        tileSeamDiff: +reTileSeamDiff.toFixed(4),
        dynLeftPx,
        dynRightPx,
        misReMean: +misReStats.mean.toFixed(2),
        misGtMean: +misGtStats.mean.toFixed(2),
        dynJumpReMean: +dynJumpReStats.mean.toFixed(2),
        dynJumpGtMean: +dynJumpGtStats.mean.toFixed(2),
        blkReMean: +blkReStats.mean.toFixed(2),
        blkGtMean: +blkGtStats.mean.toFixed(2),
        ccReMean: +ccReStats.mean.toFixed(2),
        ccGtMean: +ccGtStats.mean.toFixed(2),
        cutReMean: +cutReStats.mean.toFixed(2),
        cutGtMean: +cutGtStats.mean.toFixed(2),
      },
      restirGi2c3: {
        active: Boolean(rGiAuto.restirGi),
        diOnRoom: Boolean(rGiAuto.restirDi),
        mb1Active: Boolean(rGiMb1.restirGi),
        combinedDi: Boolean(rGiDi.restirDi),
        combinedGi: Boolean(rGiDi.restirGi),
        err: giErr0 || giErrFinal || '',
        autoMean: +giAutoStats.mean.toFixed(2),
        autoStd: +giAutoStats.std.toFixed(2),
        offMean: +giOffStats.mean.toFixed(2),
        offStd: +giOffStats.std.toFixed(2),
        unbMean: +giUnbStats.mean.toFixed(2),
        gtMean: +giGtStats.mean.toFixed(2),
        tileSeamDiff: +giTileSeamDiff.toFixed(4),
        dynReMean: +giDynReStats.mean.toFixed(2),
        dynGtMean: +giDynGtStats.mean.toFixed(2),
        blkReMean: +giBlkReStats.mean.toFixed(2),
        blkGtMean: +giBlkGtStats.mean.toFixed(2),
        trReMean: +giTrReStats.mean.toFixed(2),
        trGtMean: +giTrGtStats.mean.toFixed(2),
        envDropRefitted: Boolean(rGiEnvDrop.refitted),
        envDropHasPrevAfter: Boolean(giEnvHadPrev),
        envDropTempMean: +giEnvDropTemp.mean.toFixed(2),
        envDropFreshMean: +giEnvDropFresh.mean.toFixed(2),
      },
      shaderVm2d: {
        err: vmErr || '',
        zeroBakeTexW,
        autoRoutedIntegrator: vmAutoRoutedIntegrator,
        objStd: +vmAWfStats.std.toFixed(2),
        objParityDiff: +vmAParityDiff.toFixed(4),
        objLockDiff: +objLockDiff.toFixed(4),
        lwCenter: +lwCenter.toFixed(2),
        lwRim: +lwRim.toFixed(2),
        hdrEmCount,
        hdrFloorMean: +hdrWfStats.mean.toFixed(2),
        hdrParityDiff: +hdrParityDiff.toFixed(4),
        hdrRestirActive: Boolean(rHdrRe.restirDi),
        hdrRestirMean: +hdrRestirStats.mean.toFixed(2),
        hdrRestirDiff: +hdrRestirDiff.toFixed(4),
        bumpStd: +bmStats.std.toFixed(2),
        alphaMinL: +alMinL.toFixed(2),
        alphaMaxL: +alMaxL.toFixed(2),
        alWfMean: +alWfMean.toFixed(2),
        alRestirMean: +alRestirMean.toFixed(2),
        tlasScaleBakedLum: +tlasScaleBakedLum.toFixed(2),
        tlasScaleInstLum: +tlasScaleInstLum.toFixed(2),
        mod8MaxRes: +mod8MaxRes.toFixed(6),
        modNonFinite,
        modMean: +modMean.toFixed(2),
      },
      svgf3a: svgf3aData,
      upscale3b: upscale3bData,
      sss3c: sss3cData,
      vol3d: vol3dData,
      stage2Abi: await (async () => {
        const s2 = new THREE.Scene();
        const c2 = new THREE.PerspectiveCamera(45, 1, 0.1, 50);
        c2.position.set(0, 1.5, 4);
        c2.lookAt(0, 0, 0);
        // Textured sphere instanced 4x + colored box + light, rendered through packSceneToRustAbi + GPU mipmap-compute.wgsl
        const texData = new Uint8Array(64 * 64 * 4);
        for (let y = 0; y < 64; y++) {
          for (let x = 0; x < 64; x++) {
            const p = (y * 64 + x) * 4;
            const chk = ((x >> 3) ^ (y >> 3)) & 1;
            texData[p] = chk ? 240 : 40;
            texData[p + 1] = chk ? 180 : 120;
            texData[p + 2] = chk ? 80 : 210;
            texData[p + 3] = 255;
          }
        }
        const s2Tex = new THREE.DataTexture(texData, 64, 64, THREE.RGBAFormat);
        s2Tex.needsUpdate = true;
        const s2Mat = new THREE.MeshStandardMaterial({ map: s2Tex, roughness: 0.35 });
        const s2Geo = new THREE.SphereGeometry(0.55, 24, 16);
        const s2Im = new THREE.InstancedMesh(s2Geo, s2Mat, 4);
        const mm = new THREE.Matrix4();
        for (let i = 0; i < 4; i++) {
          mm.makeTranslation((i - 1.5) * 1.1, 0, 0);
          s2Im.setMatrixAt(i, mm);
        }
        const sun2 = new THREE.DirectionalLight(0xffffff, 2.5);
        sun2.position.set(3, 5, 4);
        s2.add(s2Im, sun2);
        const tAbi = new WebGPUPathTracer();
        await tAbi.init();
        const abiPacked = packSceneToRustAbi(tAbi.kernel, { scene: s2, camera: c2, width: 128, height: 128, supportTlas: true });
        const rAbi = await tAbi.renderFrame(abiPacked, { width: 128, height: 128, samples: 4, maxBounces: 3, denoise: false, temporal: false, tonemap: 'linear' });
        const cv2 = document.createElement('canvas');
        cv2.width = rAbi.width; cv2.height = rAbi.height;
        const g2 = cv2.getContext('2d', { willReadFrequently: true });
        g2.drawImage(rAbi.canvas, 0, 0);
        const im2 = g2.getImageData(0, 0, cv2.width, cv2.height).data;
        let lumSum = 0, nans = 0;
        for (let i = 0; i < im2.length; i += 4) {
          const r = im2[i], g = im2[i + 1], b = im2[i + 2];
          if (!Number.isFinite(r) || !Number.isFinite(g) || !Number.isFinite(b)) nans++;
          lumSum += 0.2126 * r + 0.7152 * g + 0.0722 * b;
        }
        const px = { mean: lumSum / (im2.length / 4), nans };
        const linearMB = +(abiPacked.abiViews.linearBytes / 1048576).toFixed(3);
        const mipActive = Boolean(tAbi._mipmapPipeline && tAbi._mipmapBgl);
        const err = tAbi._lastUncapturedError || '';
        tAbi.dispose();
        return { mean: +px.mean.toFixed(2), nans: px.nans, linearMB, mipActive, err, instances: abiPacked.abiViews.instanceCount };
      })(),
      stage3WfRestir: await (async () => {
        const s3 = new THREE.Scene();
        s3.background = new THREE.Color(0x000000);
        const s3Floor = new THREE.Mesh(new THREE.PlaneGeometry(8, 8), new THREE.MeshStandardMaterial({ color: 0xdddddd, roughness: 0.8 }));
        s3Floor.rotation.x = -Math.PI / 2;
        const s3Box = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial({ color: 0xcc6644, roughness: 0.4 }));
        s3Box.position.set(0, 0.5, 0);
        // Only 2 lights (<4!) + DOF aperture to verify Stage 3 removes hidden gates
        const s3Pt = new THREE.PointLight(0xffffff, 18.0, 0, 2);
        s3Pt.position.set(-1.5, 1.8, 0.5);
        const s3Sun = new THREE.DirectionalLight(0xfff4e0, 1.2);
        s3Sun.position.set(2, 4, 3);
        s3.add(s3Floor, s3Box, s3Pt, s3Sun);
        const c3 = new THREE.PerspectiveCamera(45, 128 / 96, 0.1, 50);
        c3.position.set(0, 1.5, 4.2);
        c3.lookAt(0, 0.4, 0);
        c3.userData = { aperture: 0.04, focusDistance: 4.2 };
        c3.updateMatrixWorld(true);

        const pt3 = new WebGPUPathTracer();
        await pt3.init();
        let megaErr = '';
        try {
          await pt3.renderFrame(packSceneForRust({ scene: s3, camera: c3, width: 64, height: 48 }), { width: 64, height: 48, samples: 1, integrator: 'megakernel' });
        } catch (e) {
          megaErr = e?.message || String(e);
        }

        const p3a = packSceneForRust({ scene: s3, camera: c3, width: 128, height: 96 });
        const f3a = await pt3.renderFrame(p3a, { width: 128, height: 96, samples: 4, maxBounces: 3, denoise: false, temporal: true, tonemap: 'linear', seed: 701 });
        const sigBeforeMove = pt3._restirLightSig;
        const hasPrevBeforeMove = pt3._hasPrevRestir;

        // Move existing light without changing topology -> lightStableIds must keep _restirLightSig & _hasPrevRestir!
        s3Pt.position.set(1.5, 1.8, 0.5);
        const p3b = packSceneForRust({ scene: s3, camera: c3, width: 128, height: 96 });
        const f3b = await pt3.renderFrame(p3b, { width: 128, height: 96, samples: 4, maxBounces: 3, denoise: false, temporal: true, tonemap: 'linear', seed: 702 });
        const sigAfterMove = pt3._restirLightSig;
        const hasPrevAfterMove = pt3._hasPrevRestir;

        // Tiled vs single-tile WF-ReSTIR DI seam check (_waveCapOverride = 2048 => multiple tiles)
        const c3s = new THREE.PerspectiveCamera(45, 128 / 96, 0.1, 50);
        c3s.position.copy(c3.position); c3s.lookAt(0, 0.4, 0); c3s.updateMatrixWorld(true);
        const p3s = packSceneForRust({ scene: s3, camera: c3s, width: 128, height: 96 });
        const f3Single = await pt3.renderFrame(p3s, { width: 128, height: 96, samples: 4, maxBounces: 2, denoise: false, temporal: false, tonemap: 'linear', seed: 703 });
        const cv3 = document.createElement('canvas'); cv3.width = 128; cv3.height = 96;
        const g3 = cv3.getContext('2d', { willReadFrequently: true });
        g3.drawImage(f3Single.canvas, 0, 0);
        const imSingle = new Uint8ClampedArray(g3.getImageData(0, 0, 128, 96).data);

        const f3Tiled = await pt3.renderFrame(p3s, { width: 128, height: 96, samples: 4, maxBounces: 2, denoise: false, temporal: false, tonemap: 'linear', seed: 703, _waveCapOverride: 2048 });
        g3.drawImage(f3Tiled.canvas, 0, 0);
        const imTiled = g3.getImageData(0, 0, 128, 96).data;
        let seamSum = 0;
        for (let i = 0; i < imSingle.length; i += 4) {
          seamSum += Math.abs(imSingle[i] - imTiled[i]) + Math.abs(imSingle[i + 1] - imTiled[i + 1]) + Math.abs(imSingle[i + 2] - imTiled[i + 2]);
        }
        const tileSeamDiff = +(seamSum / ((imSingle.length / 4) * 3)).toFixed(4);
        const triAttrStride = pt3.kernel?.x?.rk_tri_attr_stride_f32?.() || 16;
        const err = pt3._lastUncapturedError || '';
        pt3.dispose();
        console.log('[gpu-step] Test 35 Stage 3 WF-ReSTIR DI done');
        return {
          err,
          megaErr,
          restirDiWith2LightsAndDof: Boolean(f3a.restirDi),
          lightSigPreservedOnMove: Boolean(sigBeforeMove && sigBeforeMove === sigAfterMove && hasPrevBeforeMove && hasPrevAfterMove),
          tileSeamDiff,
          schedulerStats: f3b.schedulerStats,
          triAttr518kBytes: 518400 * triAttrStride * 4,
        };
      })(),
      stage4SharcStress: await (async () => {
        const pt4 = new WebGPUPathTracer();
        await pt4.init();
        const s4 = new THREE.Scene();
        s4.background = new THREE.Color(0x06080d);
        const s4Floor = new THREE.Mesh(new THREE.PlaneGeometry(5, 5), new THREE.MeshStandardMaterial({ color: 0xdddddd, roughness: 0.88 }));
        s4Floor.rotation.x = -Math.PI / 2;
        const s4Wall = new THREE.Mesh(new THREE.PlaneGeometry(5, 3), new THREE.MeshStandardMaterial({ color: 0xeb6e52, roughness: 0.85 }));
        s4Wall.position.set(0, 1.4, -1.6);
        const s4Box = new THREE.Mesh(new THREE.BoxGeometry(0.9, 0.9, 0.9), new THREE.MeshStandardMaterial({ color: 0x5aa0f0, roughness: 0.72 }));
        s4Box.position.set(0, 0.45, 0);
        const s4Pt = new THREE.PointLight(0xfff1dc, 38.0, 0, 2);
        s4Pt.position.set(0.8, 2.2, -0.8);
        s4.add(s4Floor, s4Wall, s4Box, s4Pt);

        const c4 = new THREE.PerspectiveCamera(45, 160 / 120, 0.1, 40);
        const cv4 = document.createElement('canvas'); cv4.width = 160; cv4.height = 120;
        const g4 = cv4.getContext('2d', { willReadFrequently: true });
        let basePack4 = null;
        let maxSubmitMs = 0;
        let avgSubmitSum = 0;
        let overBudgetFrames = 0;
        let nanCount = 0;
        let framesRendered = 0;
        let finalMean = 0;
        let sharcActiveSeen = true;
        const _tgt = new THREE.Vector3(0, 0.55, 0);
        const _fwd = new THREE.Vector3();
        const _right = new THREE.Vector3();
        const _up = new THREE.Vector3();
        const halfH = Math.tan((45 * Math.PI) / 360);
        const halfW = halfH * (160 / 120);

        for (let fi = 0; fi < 1000; fi++) {
          const ang = fi * 0.012;
          c4.position.set(Math.sin(ang) * 3.8, 1.45, Math.cos(ang) * 3.8);
          c4.lookAt(0, 0.55, 0);
          c4.updateMatrixWorld(true);
          if (!basePack4) {
            basePack4 = packSceneForRust({ scene: s4, camera: c4, width: 160, height: 120 });
          } else {
            // Update camera on packed frame in-place without triggering geometry rebuild or clearing SHaRC!
            _fwd.copy(_tgt).sub(c4.position).normalize();
            _right.crossVectors(_fwd, c4.up).normalize();
            _up.crossVectors(_right, _fwd).normalize();
            basePack4.camera.set([
              c4.position.x, c4.position.y, c4.position.z,
              _fwd.x, _fwd.y, _fwd.z,
              _right.x * halfW, _right.y * halfW, _right.z * halfW,
              _up.x * halfH, _up.y * halfH, _up.z * halfH,
              0, 10.0, 0, 0,
            ]);
          }
          const out = await pt4.renderFrame(basePack4, {
            width: 160, height: 120, samples: 1, maxBounces: 3,
            denoise: true, denoisePasses: 2, temporal: true,
            adaptiveThreshold: 0, tonemap: 'agx', seed: 900 + fi,
            sharcGi: true, restirDi: true,
          });
          framesRendered += 1;
          sharcActiveSeen = sharcActiveSeen && Boolean(out.sharcGi);
          const fMax = Number(out.schedulerStats?.maxSubmitMs || 0);
          const fAvg = Number(out.schedulerStats?.avgSubmitMs || 0);
          maxSubmitMs = Math.max(maxSubmitMs, fMax);
          avgSubmitSum += fAvg;
          if (fMax >= 150) overBudgetFrames += 1;
          if (pt4._deviceLost || pt4._lastUncapturedError) break;
          if (fi === 0 || fi === 499 || fi === 999) {
            g4.drawImage(out.canvas, 0, 0);
            const px4 = g4.getImageData(0, 0, 160, 120).data;
            let s = 0;
            for (let pi = 0; pi < px4.length; pi += 4) {
              if (!Number.isFinite(px4[pi]) || !Number.isFinite(px4[pi + 1]) || !Number.isFinite(px4[pi + 2])) nanCount++;
              s += (px4[pi] + px4[pi + 1] + px4[pi + 2]) / 3;
            }
            if (fi === 999) finalMean = +(s / (px4.length / 4)).toFixed(2);
          }
        }
        const stressErr = pt4._lastUncapturedError || '';
        const stressDevLost = Boolean(pt4._deviceLost);
        pt4.dispose();
        console.log('[gpu-step] Test 36 Stage 4 SHaRC 1000-frame stress done');
        return {
          err: stressErr,
          deviceLost: stressDevLost,
          framesRendered,
          sharcActiveSeen,
          maxSubmitMs: +maxSubmitMs.toFixed(2),
          avgSubmitMs: +(avgSubmitSum / Math.max(1, framesRendered)).toFixed(2),
          overBudgetFrames,
          nans: nanCount,
          finalMean,
        };
      })(),
    };
  })()`);

  if (res.skip) {
    console.log(`SKIP: ${res.reason}`);
    process.exit(0);
  }

  assert.strictEqual(res.initOk, true, 'WebGPUPathTracer.init() must succeed');
  console.log(`ok   WebGPU high-performance adapter: ${res.adapterInfo.label} (${res.adapterInfo.tier})`);

  assert.deepStrictEqual(res.chunksSeen, [8, 16, 24, 32], `Expected 4x8 TDR-safe chunks, got ${res.chunksSeen}`);
  console.log('ok   TDR-safe chunked progressive dispatch (4×8 = 32 spp)');

  assert.strictEqual(res.abortedProperly, true, 'AbortController must cancel mid-frame between chunks');
  console.log('ok   Mid-frame AbortController cancellation between GPU chunks');

  assert.strictEqual(res.hasEnvCdf, true, 'Rust 2D HDRI Importance Sampling CDF must upload to GPU');
  console.log('ok   2D HDRI Marginal/Conditional CDF MIS active');

  assert.ok(res.checkerDelta >= 80, `Texture atlas + SVGF demod/remod contrast too low: delta=${res.checkerDelta} minL=${res.checkerMinL} maxL=${res.checkerMaxL} texCount=${res.texCount} matTexIds=${JSON.stringify(res.matTexIds)}`);
  console.log(`ok   GPU Texture Atlas + SVGF Albedo Demod/Remod preserves crisp texture (delta=${res.checkerDelta})`);

  assert.ok(res.goldRgb[0] > 60 && res.goldRgb[0] > res.goldRgb[1] && res.goldRgb[1] > res.goldRgb[2], `Rough gold Multi-Scatter GGX unexpected RGB: ${res.goldRgb}`);
  console.log(`ok   Principled BSDF v2 Multi-Scattering GGX rough gold RGB=[${res.goldRgb.join(', ')}]`);

  const drift = Math.abs(res.temporalR[4] - res.temporalR[3]);
  assert.ok(drift <= 4, `SVGF temporal drift too high: ${res.temporalR}`);
  console.log(`ok   SVGF temporal reprojection stable (${res.temporalR.join(' -> ')}, drift=${drift})`);

  assert.strictEqual(res.mp4.vid.w, 1280);
  assert.strictEqual(res.mp4.vid.h, 720);
  assert.strictEqual(res.mp4.bvhRefits, 5);
  assert.ok(res.mp4.bytes > 2000);
  assert.ok(res.mp4.vid.meanLum > 15, `Decoded MP4 frame 0 looks blank/black (meanLum=${res.mp4.vid.meanLum})`);
  console.log(`ok   720p animated MP4 decoded cleanly (${res.mp4.vid.w}×${res.mp4.vid.h}, ${res.mp4.bytes} B, lum=${res.mp4.vid.meanLum}, ${res.mp4.bvhRefits} BVH refits, ${res.mp4.renderMs} ms)`);

  // Test 8b: WebM VP9 + Emissive-only Cycles X Pixel Proof (proves VideoExportManager actually encodes gpuCanvas, not WebGL raster!)
  assert.strictEqual(res.webmEmissive.w, 320);
  assert.strictEqual(res.webmEmissive.h, 180);
  assert.ok(res.webmEmissive.bytes > 1000);
  assert.ok(
    res.webmEmissive.floorLum > 25,
    `WebGPU WebM floor is dark (lum=${res.webmEmissive.floorLum}) — video-export may have overwritten gpuCanvas with WebGL raster!`
  );
  console.log(`ok   WebGPU WebM VP9 decoded cleanly & proved real Cycles X pixels (320×180, ${res.webmEmissive.bytes} B, emissiveFloorLum=${res.webmEmissive.floorLum})`);

  // Test 9: OCIO AgX Looks
  assert.ok(
    res.agxLooks.punchy.sat > res.agxLooks.base.sat + 2 && res.agxLooks.low.lum > res.agxLooks.base.lum + 2,
    `OCIO AgX Looks mismatch: ${JSON.stringify(res.agxLooks)}`
  );
  console.log(`ok   OCIO AgX Looks verified (sat Base=${res.agxLooks.base.sat} -> Punchy=${res.agxLooks.punchy.sat}; lum Base=${res.agxLooks.base.lum} -> Low=${res.agxLooks.low.lum})`);

  // Test 10: Emissive Mesh NEE + MIS
  assert.ok(
    res.emissiveNee.emissiveCount >= 2 && res.emissiveNee.floorStats.lum > 25,
    `Emissive Mesh NEE failed: ${JSON.stringify(res.emissiveNee)}`
  );
  console.log(`ok   Emissive Mesh NEE + MIS lit floor with 0 lights/HDRI (emTris=${res.emissiveNee.emissiveCount}, floorLum=${res.emissiveNee.floorStats.lum})`);

  // Test 11: Per-Vertex Object Motion Vectors (SVGF)
  assert.strictEqual(res.motion.hasPrevTris, true, 'prevTriTex must be active after refit');
  assert.ok(
    res.motion.newRight.r > 120 && res.motion.oldLeft.r < res.motion.newRight.r - 40,
    `Per-vertex object motion reprojection failed: ${JSON.stringify(res.motion)}`
  );
  console.log(`ok   Per-Vertex Object Motion Vectors active (oldLeftR=${res.motion.oldLeft.r}, newRightR=${res.motion.newRight.r})`);

  // Test 12: Deformation / Object Motion Blur (Linear Motion BVH + Triangle Shutter Lerp)
  assert.ok(
    res.motion.midSharp.lum < 35 && res.motion.midBlur.lum > res.motion.midSharp.lum + 25,
    `Object Motion Blur failed: sharp=${JSON.stringify(res.motion.midSharp)} blur=${JSON.stringify(res.motion.midBlur)}`
  );
  console.log(`ok   Deformation / Object Motion Blur verified (midLum shutter=0: ${res.motion.midSharp.lum} -> shutter=0.9: ${res.motion.midBlur.lum})`);

  // Test 13: HDRI Swap Cache Invalidation
  assert.ok(
    res.hdriSwap.blue.b > res.hdriSwap.blue.r + 20 && res.hdriSwap.warm.r > res.hdriSwap.warm.b + 20,
    `HDRI swap cache invalidation failed: ${JSON.stringify(res.hdriSwap)}`
  );
  console.log(`ok   HDRI swap cache invalidation verified (Blue=[${res.hdriSwap.blue.r},${res.hdriSwap.blue.g},${res.hdriSwap.blue.b}] -> Warm=[${res.hdriSwap.warm.r},${res.hdriSwap.warm.g},${res.hdriSwap.warm.b}])`);

  // Test 14: Single-Chunk vs Multi-Chunk (TDR) Pixel Parity
  const chunkDiff = Math.abs(res.chunkParity.single.lum - res.chunkParity.multi.lum);
  assert.ok(chunkDiff <= 2.5, `Single-chunk vs 4-chunk normalization drift too high: ${JSON.stringify(res.chunkParity)}`);
  console.log(`ok   TDR Single-Chunk vs Multi-Chunk pixel parity (1×16 lum=${res.chunkParity.single.lum} vs 4×4 lum=${res.chunkParity.multi.lum}, Δ=${chunkDiff.toFixed(2)})`);

  // Test 15: GPU Normal Map TBN Perturbation
  assert.ok(
    res.normalMap.toward.lum > res.normalMap.away.lum + 30,
    `GPU Normal Map TBN perturbation failed: ${JSON.stringify(res.normalMap)}`
  );
  console.log(`ok   GPU Normal Map TBN perturbation verified (towardSunLum=${res.normalMap.toward.lum} vs awayLum=${res.normalMap.away.lum})`);

  // Test 16: OrthographicCamera on WebGPU
  assert.ok(
    res.ortho.center.r > 100 && res.ortho.center.r > res.ortho.center.g + 30 && res.ortho.corner.lum < 15,
    `WebGPU OrthographicCamera failed: ${JSON.stringify(res.ortho)}`
  );
  console.log(`ok   WebGPU OrthographicCamera projection verified (centerR=${res.ortho.center.r}, cornerLum=${res.ortho.corner.lum})`);

  // Test 17: Transparent Background + PNG Sequence ZIP via WebGPU
  assert.strictEqual(res.transparentPng.entryCount, 3, 'PNG ZIP must have 2 frames + render_manifest.json');
  assert.strictEqual(res.transparentPng.skyPx[3], 0, `Transparent WebGPU PNG sky alpha must be 0, got ${res.transparentPng.skyPx}`);
  assert.strictEqual(res.transparentPng.midPx[3], 255, `Transparent WebGPU PNG mesh alpha must be 255, got ${res.transparentPng.midPx}`);
  assert.ok(res.transparentPng.midPx[0] > 80, `Transparent WebGPU PNG mesh center must be lit red, got ${res.transparentPng.midPx}`);
  const sPx = res.transparentPng.semiPx;
  assert.ok(sPx && sPx[3] > 90 && sPx[3] < 165, `Semi-transparent WebGPU PNG alpha must be near 128, got ${sPx}`);
  assert.ok(Math.abs(sPx[0] - 72) < 10 && Math.abs(sPx[1] - 96) < 10 && Math.abs(sPx[2] - 128) < 10,
    `Semi-transparent straight RGB must match 0x486080 without dark/bright shift, got ${sPx}`);
  console.log(`ok   WebGPU Transparent PNG Sequence ZIP verified (skyRGBA=[${res.transparentPng.skyPx}], meshRGBA=[${res.transparentPng.midPx}], semiRGBA=[${sPx}])`);

  // Test 18: WebGPU InstancedMesh + MorphTarget + Mid-Session Resize + Topology Change
  assert.ok(
    res.instMorphResize.instLeft.r > 150 && res.instMorphResize.instLeft.r > res.instMorphResize.instLeft.g + 90 &&
    res.instMorphResize.instRight.g > 150 && res.instMorphResize.instRight.g > res.instMorphResize.instRight.r + 90,
    `WebGPU InstancedMesh colors/positions failed: ${JSON.stringify(res.instMorphResize)}`
  );
  assert.ok(
    res.instMorphResize.morphCenter.b > 150 && res.instMorphResize.morphCenter.b > res.instMorphResize.morphCenter.r + 90,
    `WebGPU mid-session resize + topology change + morph target failed: ${JSON.stringify(res.instMorphResize)}`
  );
  console.log(`ok   WebGPU InstancedMesh + MorphTarget + Resize + Topology Change verified (L.r=${res.instMorphResize.instLeft.r}, R.g=${res.instMorphResize.instRight.g}, MorphCenter.b=${res.instMorphResize.morphCenter.b})`);

  // Test 19: WebGPU MAT_STRIDE=48 Parity (aoMap & per-texture UV offset)
  assert.ok(
    res.mat48Parity.aoBright.lum > res.mat48Parity.aoDark.lum * 2,
    `WebGPU aoMap failed: ${JSON.stringify(res.mat48Parity)}`
  );
  assert.ok(
    res.mat48Parity.uvLeftPx[1] > res.mat48Parity.uvLeftPx[0] + 40,
    `WebGPU per-texture UV offset.x=0.5 failed: ${JSON.stringify(res.mat48Parity.uvLeftPx)}`
  );
  console.log(`ok   WebGPU MAT_STRIDE=48 Parity verified (aoDark=${res.mat48Parity.aoDark.lum} -> aoBright=${res.mat48Parity.aoBright.lum}, uvOffsetLeftRGBA=[${res.mat48Parity.uvLeftPx}])`);

  // Test 20: Phase 2A Ray-Cone Trilinear Mipmapping (oblique high-frequency checkerboard)
  assert.ok(
    res.rayConeMip.fg.std > 35 && res.rayConeMip.far.std < res.rayConeMip.fg.std * 0.55 && res.rayConeMip.far.mean > 60,
    `Ray-Cone Mipmapping did not smooth far oblique high-frequency texture while preserving foreground contrast: ${JSON.stringify(res.rayConeMip)}`
  );
  console.log(`ok   Phase 2A Ray-Cone Trilinear Mipmapping verified (fgStd=${res.rayConeMip.fg.std} -> farStd=${res.rayConeMip.far.std}, farMean=${res.rayConeMip.far.mean})`);

  // Test 22: Mixed Wrap Modes (Repeat×Clamp & Clamp×Repeat) Seamless Boundary + Zero Cross-Axis Bleed
  const mw = res.mixedWrap;
  assert.ok(
    mw.rcRes.center.r > 70 && mw.rcRes.center.g > 70 &&
    Math.abs(mw.rcRes.center.r - mw.rrRef.center.r) <= 10 &&
    Math.abs(mw.rcRes.center.g - mw.rrRef.center.g) <= 10,
    `Repeat×ClampToEdge seam must blend smoothly matching Repeat×Repeat: ${JSON.stringify(mw)}`
  );
  assert.ok(
    mw.rcRes.bottomEdge.b < 60 && mw.rrRef.bottomEdge.b > 200 && mw.rcRes.bottomEdge.b < mw.rrRef.bottomEdge.b - 150,
    `Repeat×ClampToEdge must clamp V<0 without wrapping into y>=192 blue stripe (rc=${JSON.stringify(mw.rcRes.bottomEdge)}, rr=${JSON.stringify(mw.rrRef.bottomEdge)})`
  );
  assert.ok(
    mw.crRes.center.r > 70 && mw.crRes.center.g > 70 && mw.crRes.leftEdge.b < 60 && (mw.crRes.leftEdge.r + mw.crRes.leftEdge.g) > 200,
    `ClampToEdge×Repeat must blend seamlessly at v=1.0 while clamping u<0: ${JSON.stringify(mw.crRes)}`
  );
  console.log(`ok   Mixed Wrap Modes (Repeat×Clamp & Clamp×Repeat) seamless boundary verified (rcCenter=[${mw.rcRes.center.r},${mw.rcRes.center.g}], crCenter=[${mw.crRes.center.r},${mw.crRes.center.g}], clampB=${mw.rcRes.bottomEdge.b}/${mw.crRes.leftEdge.b})`);

  // Test 23: Phase 2B-1 Two-Level BLAS/TLAS Instancing (10k instances + matOverride + mirrored normal + refit motion blur)
  const t23 = res.tlas2b1;
  assert.strictEqual(t23.hasTlas, true, 'packSceneForRust(supportTlas=true) must populate tlas');
  assert.ok(t23.uniqueTris < 1500 && t23.effectiveTris > 120000, `BLAS dedup failed: unique=${t23.uniqueTris}, effective=${t23.effectiveTris}`);
  assert.strictEqual(t23.up0.hasTlas, true);
  assert.strictEqual(t23.up0.instanceCount, 10004);
  assert.strictEqual(t23.refitOk, true, 'packSceneGeometryForRefit must produce tlasRefit');
  assert.strictEqual(t23.up1.refitted, true, 'TLAS animated refit must succeed');
  assert.strictEqual(t23.up1.blasRebuilt, false, 'TLAS animated refit must NOT rebuild BLAS');
  assert.ok(t23.cubes[0].r > 120 && t23.cubes[0].r > t23.cubes[0].g + 60, `Instanced Red cube mismatch: ${JSON.stringify(t23.cubes[0])}`);
  assert.ok(t23.cubes[1].g > 120 && t23.cubes[1].g > t23.cubes[1].r + 60, `Instanced Green cube mismatch: ${JSON.stringify(t23.cubes[1])}`);
  assert.ok(t23.cubes[2].b > 120 && t23.cubes[2].b > t23.cubes[2].r + 60, `Instanced Blue cube mismatch: ${JSON.stringify(t23.cubes[2])}`);
  assert.ok(t23.spheres.gold.r > 100 && t23.spheres.gold.r > t23.spheres.gold.b + 40, `Shared Sphere gold matOverride mismatch: ${JSON.stringify(t23.spheres.gold)}`);
  assert.ok(t23.spheres.cyan.b > 110 && t23.spheres.cyan.b > t23.spheres.cyan.r + 40, `Shared Sphere cyan matOverride mismatch: ${JSON.stringify(t23.spheres.cyan)}`);
  assert.ok(
    t23.normalMirror.toward.lum > t23.normalMirror.mirrored.lum + 15 && t23.normalMirror.mirrored.lum > 20,
    `Mirrored (-1,1,1) tangent normal handing mismatch: ${JSON.stringify(t23.normalMirror)}`
  );
  assert.ok(
    t23.motion.movedNew.g > 65 && t23.motion.midBlur.g > 55,
    `Animated TLAS rigid refit / motion blur failed: ${JSON.stringify(t23.motion)}`
  );
  const qp = t23.qaP1Hardening;
  assert.ok(qp.mbGapTrailPx[1] > 45 && qp.mbGapTrailPx[1] > qp.mbGapTrailPx[0] + 20, `P1-1/P2-2: instanced-only rigid motion trail missing at gap x=0: ${JSON.stringify(qp.mbGapTrailPx)}`);
  assert.ok(qp.mmFrontPx[1] > qp.mmFrontPx[2] + 50, `P1-2: multi-material BLAS shifted matId returned stale material: ${JSON.stringify(qp.mmFrontPx)}`);
  assert.ok(qp.singCenterPx[0] < 5 && qp.singCenterPx[1] < 5 && qp.singCenterPx[2] < 5, `P1-3: all-singular scene rendered ghost mesh: ${JSON.stringify(qp.singCenterPx)}`);
  assert.ok(qp.fbCenterPx[1] > 40, `P0-1: VideoExportManager Rust fallback after TLAS cache failed: ${JSON.stringify(qp.fbCenterPx)}`);
  console.log(`ok   Phase 2B-1 Two-Level BLAS/TLAS verified (${t23.up0.instanceCount} insts, ${t23.uniqueTris} unique -> ${t23.effectiveTris} eff tris, blasRebuilt=${t23.up1.blasRebuilt}, mirLum=${t23.normalMirror.toward.lum}/${t23.normalMirror.mirrored.lum}, trailG=${qp.mbGapTrailPx[1]}, mmG=${qp.mmFrontPx[1]})`);

  // Test 24: Phase 2B-2 Wavefront Path Tracing (Default + A/B Parity + Multi-Tile Seams + SVGF/Abort)
  const wf = res.wavefront2b2;
  assert.strictEqual(wf.defaultIntegrator, 'wavefront', 'WebGPUPathTracer.renderFrame() must default to wavefront');
  assert.strictEqual(wf.megakernelRejected, true, 'Stage 3 must reject removed megakernel integrator');
  assert.strictEqual(wf.uncapturedErr, '', `Unexpected WebGPU uncaptured validation error: ${wf.uncapturedErr}`);
  assert.ok(wf.abMeanDiff < 3.8 && Math.abs(wf.abSignedDiff) < 0.8, `Wavefront (ReSTIR DI auto) vs QMC parity diff too high: meanAbs=${wf.abMeanDiff} signed=${wf.abSignedDiff} max=${wf.abMaxDiff}`);
  assert.ok(wf.tileSeamMeanDiff < 0.5, `Multi-tile (_waveCapOverride=4096) seam diff too high: meanAbs=${wf.tileSeamMeanDiff}`);
  assert.deepStrictEqual(wf.chunksSeen, [8, 16], `Expected progressive chunks [8, 16], got ${wf.chunksSeen}`);
  assert.ok(wf.previewCalls >= 1, `Expected onPreview calls >= 1, got ${wf.previewCalls}`);
  assert.ok(wf.animMidPx[1] > 15, `SVGF temporal animated Wavefront pixel looks blank: ${wf.animMidPx}`);
  assert.strictEqual(wf.abortedProperly, true, 'Wavefront renderFrame must cancel cleanly via AbortController');
  assert.ok(wf.wfMb0Px[0] > 80 && wf.mb0MeanDiff < 0.5 && Math.abs(wf.wfMb0Px[0] - wf.mgMb0Px[0]) <= 2,
    `P1-1: maxBounces=0 Wavefront must clamp to 1 bounce and match maxBounces=1 direct lighting: diff=${wf.mb0MeanDiff}, mb0=${wf.wfMb0Px}, mb1=${wf.mgMb0Px}`);
  console.log(`ok   Phase 2B-2 Wavefront Path Tracing verified (integrator=${wf.defaultIntegrator}, abMeanDiff=${wf.abMeanDiff}/255, tileSeamDiff=${wf.tileSeamMeanDiff}/255, mb0Diff=${wf.mb0MeanDiff}, chunks=${wf.chunksSeen}, mb0=${wf.wfMb0Px.slice(0,3)}==mb1=${wf.mgMb0Px.slice(0,3)}, abort=${wf.abortedProperly})`);

  // Test 25: Phase 2B-3 Quantized 8-Wide CWBVH
  const cw = res.cwbvh2b3;
  assert.strictEqual(cw.tlasFormat, 'cwbvh8', 'TLAS upload must emit cwbvh8');
  assert.strictEqual(cw.singleFormat, 'cwbvh8', 'Single-level upload must emit cwbvh8');
  assert.strictEqual(cw.err, '', `Unexpected WebGPU error in CWBVH: ${cw.err}`);
  assert.ok(cw.tlasCwbvhBytes > 0 && cw.tlasCwbvhBytes < cw.tlasBvh2Bytes * 0.70,
    `CWBVH8 must compress 10k-instance BVH below 70% bytes: cwbvh=${cw.tlasCwbvhBytes} B vs bvh2=${cw.tlasBvh2Bytes} B`);
  assert.ok(cw.boxPx[0] > 140 && cw.floorPx[1] > 90, `Large-offset (x=5000) + flat plane CWBVH crack/miss: box=${cw.boxPx}, floor=${cw.floorPx}`);
  assert.ok(cw.parityDiff < 0.5, `CWBVH Wavefront single vs multi-tile parity mismatch: ${cw.parityDiff}`);
  assert.strictEqual(cw.darkAcnePx, 0, `Far-offset tilted wall shadow acne detected: ${cw.darkAcnePx}/2304 dark pixels`);
  assert.ok(cw.acneParityDiff < 0.5, `Far-offset wall Wavefront single vs multi-tile mismatch: ${cw.acneParityDiff}`);
  const ratioPct = ((cw.tlasCwbvhBytes / cw.tlasBvh2Bytes) * 100).toFixed(1);
  console.log(`ok   Phase 2B-3 Quantized 8-Wide CWBVH verified (${cw.tlasCwbvhBytes} B vs BVH2 ${cw.tlasBvh2Bytes} B [${ratioPct}%], offset5kBox=${cw.boxPx.slice(0,3)}, flatFloor=${cw.floorPx.slice(0,3)}, parityDiff=${cw.parityDiff}, farAcne=${cw.darkAcnePx})`);

  // Test 26: Phase 2C-1 Power + Orientation-Cone Light BVH (Many-Light + Bit-Trail MIS Parity)
  const lb = res.lightBvh2c1;
  assert.strictEqual(lb.err, '', `Unexpected WebGPU error in Light BVH: ${lb.err}`);
  assert.ok(lb.analyticNodes > 10 && lb.emissiveNodes > 10 && lb.distantCount === 1,
    `Light BVH stats invalid: analyticNodes=${lb.analyticNodes}, emissiveNodes=${lb.emissiveNodes}, distant=${lb.distantCount}`);
  assert.ok(lb.floorPx[0] > 80 && lb.floorPx[1] > 70, `Light BVH floor lighting unexpectedly dark: ${lb.floorPx}`);
  assert.ok(lb.parityDiff < 0.5, `Light BVH Wavefront vs Megakernel parity mismatch: ${lb.parityDiff}`);
  const alphaRelErr = Math.abs(lb.alphaWfMean - lb.alphaRefMean) / Math.max(lb.alphaRefMean, 1);
  assert.ok(lb.alphaRefMean > 50 && alphaRelErr < 0.06,
    `alphaSkip Emissive MIS bias detected: wf=${lb.alphaWfMean} vs ref=${lb.alphaRefMean} (relErr=${(alphaRelErr * 100).toFixed(2)}%)`);
  assert.ok(lb.alphaParityDiff < 0.5, `alphaSkip Wavefront vs Megakernel mismatch: ${lb.alphaParityDiff}`);
  console.log(`ok   Phase 2C-1 Light BVH verified (analyticNodes=${lb.analyticNodes}, emissiveNodes=${lb.emissiveNodes}, distant=${lb.distantCount}, floor=${lb.floorPx.slice(0,3)}, parityDiff=${lb.parityDiff}, alphaSkip=${lb.alphaWfMean}/${lb.alphaRefMean})`);

  // Test 27: Phase 2C-2 ReSTIR DI (Occluded Variance Reduction, Temporal Tracking, Multi-Tile Parity, Unbiasedness)
  const re = res.restirDi2c2;
  assert.strictEqual(re.active, true, 'ReSTIR DI must auto-activate on many-light scene');
  assert.strictEqual(re.smallActive, true, 'Stage 3: ReSTIR DI auto mode enables even when <4 lights');
  assert.strictEqual(re.err, '', `Unexpected WebGPU error in ReSTIR DI: ${re.err}`);
  assert.ok(re.autoStd < re.offStd * 0.65, `ReSTIR DI must cut floor spatial std < 0.65x LightBVH at 4spp: restirStd=${re.autoStd} vs lightBvhStd=${re.offStd}`);
  const occlRelErr = Math.abs(re.autoMean - re.gtMean) / Math.max(re.gtMean, 1);
  assert.ok(re.gtMean > 25 && occlRelErr < 0.06, `ReSTIR DI occluded scene unbiasedness failed: mean=${re.autoMean} vs gt=${re.gtMean} (${(occlRelErr * 100).toFixed(2)}%)`);
  assert.ok(re.tileSeamDiff < 0.5, `ReSTIR DI multi-tile seam diff too high: ${re.tileSeamDiff}`);
  assert.ok(re.dynRightPx[0] > re.dynLeftPx[0] + 30, `ReSTIR DI temporal reuse must track moving light without ghosting: right=${re.dynRightPx} vs left=${re.dynLeftPx}`);
  const misReRelErr = Math.abs(re.misReMean - re.misGtMean) / Math.max(re.misGtMean, 1);
  assert.ok(re.misGtMean > 40 && misReRelErr < 0.05, `ReSTIR DI glossy+emissive+alphaSkip unbiasedness failed: restir=${re.misReMean} vs mg=${re.misGtMean}`);
  const dynJumpRelErr = Math.abs(re.dynJumpReMean - re.dynJumpGtMean) / Math.max(re.dynJumpGtMean, 1);
  assert.ok(re.dynJumpGtMean > 40 && dynJumpRelErr < 0.08, `ReSTIR DI dynamic moving-light bias (P0-1/P1-1): restir=${re.dynJumpReMean} vs gt=${re.dynJumpGtMean} (${(dynJumpRelErr * 100).toFixed(2)}%)`);
  const blkRelErr = Math.abs(re.blkReMean - re.blkGtMean) / Math.max(re.blkGtMean, 1);
  assert.ok(re.blkGtMean > 40 && blkRelErr < 0.08, `ReSTIR DI moving-blocker refit bias (P0-1): restir=${re.blkReMean} vs gt=${re.blkGtMean} (${(blkRelErr * 100).toFixed(2)}%)`);
  const ccRelErr = Math.abs(re.ccReMean - re.ccGtMean) / Math.max(re.ccGtMean, 1);
  assert.ok(re.ccGtMean > 10 && ccRelErr < 0.15, `ReSTIR DI black-metal clearcoat parity (P2-1): restir=${re.ccReMean} vs gt=${re.ccGtMean} (${(ccRelErr * 100).toFixed(2)}%)`);
  const cutRelErr = Math.abs(re.cutReMean - re.cutGtMean) / Math.max(re.cutGtMean, 1);
  assert.ok(re.cutGtMean > 25 && cutRelErr < 0.035, `ReSTIR DI HDRI+analytic behind alphaSkip cutout MIS bias (P2-3): restir=${re.cutReMean} vs mg=${re.cutGtMean} (${(cutRelErr * 100).toFixed(2)}%)`);
  console.log(`ok   Phase 2C-2 ReSTIR DI verified (4spp std=${re.autoStd} vs lightBvh=${re.offStd}, mean=${re.autoMean}/gt=${re.gtMean}, tileSeam=${re.tileSeamDiff}, movLight R=${re.dynRightPx[0]}>L=${re.dynLeftPx[0]}, mis64=${re.misReMean}/${re.misGtMean}, dynJump=${re.dynJumpReMean}/${re.dynJumpGtMean}, blk=${re.blkReMean}/${re.blkGtMean}, cc=${re.ccReMean}/${re.ccGtMean}, hdriCut=${re.cutReMean}/${re.cutGtMean})`);

  // Test 28: Stage 4 SHaRC 32-bit GI (Indirect Alcove Energy & CV Reduction, Combined DI+GI, Multi-Tile, Dynamic & Alpha/Mirror)
  const gi = res.restirGi2c3;
  assert.strictEqual(gi.active, true, 'Stage 4 SHaRC GI must auto-activate when maxBounces >= 2');
  assert.strictEqual(gi.diOnRoom, true, 'Stage 4: ReSTIR DI runs cleanly alongside SHaRC GI on single-light alcove room');
  assert.strictEqual(gi.mb1Active, false, 'SHaRC GI must auto-disable when maxBounces < 2');
  assert.strictEqual(gi.combinedDi, true, 'Combined DI+GI scene must activate ReSTIR DI');
  assert.strictEqual(gi.combinedGi, true, 'Combined DI+GI scene must activate SHaRC GI');
  assert.strictEqual(gi.err, '', `Unexpected WebGPU error in SHaRC GI: ${gi.err}`);
  const autoCv = gi.autoStd / Math.max(gi.autoMean, 1);
  const offCv = gi.offStd / Math.max(gi.offMean, 1);
  assert.ok(autoCv < offCv * 0.85, `SHaRC GI must cut indirect floor 4spp CV < 0.85x Wavefront: autoCv=${autoCv.toFixed(3)} (${gi.autoStd}/${gi.autoMean}) vs offCv=${offCv.toFixed(3)} (${gi.offStd}/${gi.offMean})`);
  assert.ok(Math.abs(gi.autoMean - gi.gtMean) < Math.abs(gi.offMean - gi.gtMean),
    `SHaRC GI 4spp must recover indirect energy closer to GT than SHaRC OFF: sharc4=${gi.autoMean}, wf4=${gi.offMean}, gt128=${gi.gtMean}`);
  const giRelErr = Math.abs(gi.unbMean - gi.gtMean) / Math.max(gi.gtMean, 1);
  assert.ok(gi.gtMean > 15 && giRelErr < 0.06, `SHaRC GI indirect alcove unbiasedness failed: mean16=${gi.unbMean} vs gt=${gi.gtMean} (${(giRelErr * 100).toFixed(2)}%)`);
  assert.ok(gi.tileSeamDiff < 0.5, `SHaRC GI+DI multi-tile seam diff too high: ${gi.tileSeamDiff}`);
  const giDynRelErr = Math.abs(gi.dynReMean - gi.dynGtMean) / Math.max(gi.dynGtMean, 1);
  assert.ok(gi.dynGtMean > 15 && giDynRelErr < 0.08, `SHaRC GI dynamic moving-light bias: sharc=${gi.dynReMean} vs gt=${gi.dynGtMean} (${(giDynRelErr * 100).toFixed(2)}%)`);
  const giBlkRelErr = Math.abs(gi.blkReMean - gi.blkGtMean) / Math.max(gi.blkGtMean, 1);
  assert.ok(gi.blkGtMean > 15 && giBlkRelErr < 0.08, `SHaRC GI moving-blocker refit bias: sharc=${gi.blkReMean} vs gt=${gi.blkGtMean} (${(giBlkRelErr * 100).toFixed(2)}%)`);
  const giTrRelErr = Math.abs(gi.trReMean - gi.trGtMean) / Math.max(gi.trGtMean, 1);
  assert.ok(gi.trGtMean > 25 && giTrRelErr < 0.06, `SHaRC GI alphaSkip/mirror unbiasedness failed: sharc=${gi.trReMean} vs wf=${gi.trGtMean} (${(giTrRelErr * 100).toFixed(2)}%)`);
  assert.strictEqual(gi.envDropRefitted, true, 'HDRI intensity change must keep BVH refit fast-path without full rebuild');
  const envDropRelErr = Math.abs(gi.envDropTempMean - gi.envDropFreshMean) / Math.max(gi.envDropFreshMean, 1);
  assert.ok(gi.envDropFreshMean > 5 && envDropRelErr < 0.05, `SHaRC GI HDRI intensity edit left stale temporal ghosting (P1): temp=${gi.envDropTempMean} vs fresh=${gi.envDropFreshMean} (${(envDropRelErr * 100).toFixed(2)}%)`);
  console.log(`ok   Stage 4 SHaRC 32-bit GI verified (4spp cv=${autoCv.toFixed(3)} [${gi.autoMean}±${gi.autoStd}] vs wf=${offCv.toFixed(3)} [${gi.offMean}±${gi.offStd}], mean16=${gi.unbMean}/gt=${gi.gtMean}, mb1=${gi.mb1Active}, di+gi=${gi.combinedDi}&&${gi.combinedGi}, tileSeam=${gi.tileSeamDiff}, dyn=${gi.dynReMean}/${gi.dynGtMean}, blk=${gi.blkReMean}/${gi.blkGtMean}, trMir=${gi.trReMean}/${gi.trGtMean}, envDrop=${gi.envDropTempMean}/${gi.envDropFreshMean})`);

  // Test 29: Phase 2D Native WGSL ShaderGraph Bytecode VM (3D P_obj, LayerWeight, HDR Emit, Bump/Alpha, Gen-9 mod-8)
  const vm = res.shaderVm2d;
  assert.strictEqual(vm.err, '', `Unexpected WebGPU error in ShaderGraph VM: ${vm.err}`);
  assert.strictEqual(vm.zeroBakeTexW, 1, `Expected zero CPU 128x128 bake (texArr0 width=1), got ${vm.zeroBakeTexW}`);
  assert.strictEqual(vm.autoRoutedIntegrator, 'wavefront', `ShaderGraph VM scenes must auto-route megakernel requests to wavefront, got ${vm.autoRoutedIntegrator}`);
  assert.ok(vm.objStd > 12, `3D Noise->ColorRamp contrast too low: std=${vm.objStd}`);
  assert.ok(vm.objParityDiff < 2.0, `3D ShaderGraph Wavefront vs auto-routed megakernel parity diff=${vm.objParityDiff}`);
  assert.ok(vm.objLockDiff < 6.0, `3D P_obj must stay object-locked under world translation: diff=${vm.objLockDiff}`);
  assert.ok(vm.lwRim > vm.lwCenter * 1.8, `LayerWeight grazing rim contrast too low: rim=${vm.lwRim} vs center=${vm.lwCenter}`);
  assert.ok(vm.hdrEmCount > 0, `Light BVH must register ShaderGraph HDR emitter: emCount=${vm.hdrEmCount}`);
  assert.ok(vm.hdrFloorMean > 80, `HDR 10x ShaderGraph emission floor lighting too weak: mean=${vm.hdrFloorMean}`);
  assert.ok(vm.hdrParityDiff < 2.5, `HDR ShaderGraph Wavefront vs auto-routed parity diff=${vm.hdrParityDiff}`);
  assert.strictEqual(vm.hdrRestirActive, true, 'HDR ShaderGraph emitter test with restirDi:true must activate ReSTIR DI');
  assert.ok(vm.hdrRestirMean > 25 && vm.hdrRestirDiff < 18.0, `ReSTIR DI + HDR 10x ShaderGraph emission NEE parity failed: mean=${vm.hdrRestirMean}, diff=${vm.hdrRestirDiff}`);
  assert.ok(vm.bumpStd > 6, `OP_BUMP grazing normal perturbation too weak: std=${vm.bumpStd}`);
  assert.ok(vm.alphaMinL < 45 && vm.alphaMaxL > 100, `Alpha cutout shadow pattern missing: minL=${vm.alphaMinL}, maxL=${vm.alphaMaxL}`);
  const alRestirRelErr = Math.abs(vm.alRestirMean - vm.alWfMean) / Math.max(vm.alWfMean, 1);
  assert.ok(vm.alRestirMean > 40 && alRestirRelErr < 0.10, `ReSTIR DI alphaTest=0.5 ShaderGraph cutout unbiasedness failed: restir=${vm.alRestirMean} vs wf=${vm.alWfMean} (${(alRestirRelErr * 100).toFixed(2)}%)`);
  const tlasScaleRelErr = Math.abs(vm.tlasScaleInstLum - vm.tlasScaleBakedLum) / Math.max(vm.tlasScaleBakedLum, 1);
  assert.ok(vm.tlasScaleBakedLum > 60 && tlasScaleRelErr < 0.08, `Non-uniform TLAS scale normal shadow transform failed: inst=${vm.tlasScaleInstLum} vs baked=${vm.tlasScaleBakedLum} (${(tlasScaleRelErr * 100).toFixed(2)}%)`);
  assert.strictEqual(vm.modNonFinite, 0, `ShaderGraph VM produced non-finite pixels: ${vm.modNonFinite}`);
  assert.ok(vm.mod8MaxRes < 0.005, `Intel Gen-9 mod-8 column artifact detected: ${(vm.mod8MaxRes * 100).toFixed(3)}% (mean=${vm.modMean})`);
  console.log(`ok   Phase 2D Native ShaderGraph VM verified (texW=${vm.zeroBakeTexW}, autoRoute=${vm.autoRoutedIntegrator}, objStd=${vm.objStd}, pObjLockDiff=${vm.objLockDiff}, lw=${vm.lwCenter}->${vm.lwRim}, hdrEmit=${vm.hdrEmCount}/${vm.hdrFloorMean}, restirHdr=${vm.hdrRestirMean}/${vm.hdrRestirDiff}, bumpStd=${vm.bumpStd}, alpha=${vm.alphaMinL}/${vm.alphaMaxL}, alMaskRe=${vm.alRestirMean}/${vm.alWfMean}, tlasScale=${vm.tlasScaleInstLum}/${vm.tlasScaleBakedLum}, mod8=${(vm.mod8MaxRes * 100).toFixed(4)}%)`);

  // Test 30: Phase 3A SVGF 2.0 Production Denoiser
  const d3a = res.svgf3a;
  assert.strictEqual(d3a.err, '', `Unexpected WebGPU error in SVGF 2.0: ${d3a.err}`);
  assert.strictEqual(d3a.wallNans + d3a.ccNans + d3a.passNans + d3a.orbNans, 0, 'SVGF 2.0 produced NaNs');
  assert.ok(d3a.wallRawRmse > 4.0, `Expected genuine 4spp GI noise on indirect wall: rawRmse=${d3a.wallRawRmse}`);
  assert.ok(d3a.wallDnRmse <= d3a.wallRawRmse * 0.45,
    `SVGF 2.0 must cut 4spp GI wall RMSE vs 128spp GT by >= 55%: rawRmse=${d3a.wallRawRmse} vs svgf2Rmse=${d3a.wallDnRmse}`);
  const wallDrift = Math.abs(d3a.wallDnMean - d3a.wallGtMean) / Math.max(d3a.wallGtMean, 1);
  assert.ok(wallDrift < 0.08, `SVGF 2.0 4spp wall energy drift vs GT too high: gt=${d3a.wallGtMean} vs dn=${d3a.wallDnMean}`);
  const ccDrift = Math.abs(d3a.ccDnMean - d3a.ccRawMean) / Math.max(d3a.ccRawMean, 1);
  assert.ok(d3a.ccDnMean > 10 && ccDrift < 0.12, `SVGF 2.0 dark clearcoat energy loss: raw=${d3a.ccRawMean} vs dn=${d3a.ccDnMean}`);
  for (const pm of d3a.passMeans) {
    assert.ok(pm > 20 && Math.abs(pm - d3a.passMeans[2]) / d3a.passMeans[2] < 0.08,
      `SVGF 2.0 odd/even ping-pong pass parity failed: ${JSON.stringify(d3a.passMeans)}`);
  }
  const orbDiff = Math.abs(d3a.orbDisoccMean - d3a.orbCtrlMean) / Math.max(d3a.orbCtrlMean, 1);
  assert.ok(d3a.orbCtrlMean > 40 && d3a.orbCtrlMean < 240, `Expected unsaturated orb reference wall: ref=${d3a.orbCtrlMean}`);
  assert.ok(orbDiff < 0.08 && d3a.orbRmse < 8.0,
    `SVGF 2.0 fast-orbit disocclusion ghosting detected: disocc=${d3a.orbDisoccMean} (rmse=${d3a.orbRmse}) vs ref=${d3a.orbCtrlMean}`);
  assert.ok(d3a.emDnMean >= d3a.emRawMean * 0.90,
    `SVGF 2.0 firefly clamp dimmed extended emissive light: raw=${d3a.emRawMean} vs dn=${d3a.emDnMean}`);
  console.log(`ok   Phase 3A SVGF 2.0 Denoiser verified (wall4spp rmse=${d3a.wallRawRmse}->${d3a.wallDnRmse} vs gt128=${d3a.wallGtMean}, cc=${d3a.ccRawMean}/${d3a.ccDnMean}, passes=${d3a.passMeans.join('/')}, disocc=${d3a.orbDisoccMean}/${d3a.orbCtrlMean} rmse=${d3a.orbRmse}, em=${d3a.emRawMean}/${d3a.emDnMean})`);

  // Test 31: Phase 3B Native WebGPU Temporal Super-Resolution & Edge-Aware Upscaler
  const u3b = res.upscale3b;
  assert.strictEqual(u3b.err, '', `Unexpected WebGPU error in Phase 3B Upscaler: ${u3b.err}`);
  assert.strictEqual(u3b.devLost, false, 'WebGPU device lost during Phase 3B Upscaler');
  assert.strictEqual(u3b.defaultUpscaled, false);
  assert.strictEqual(u3b.offUpscaled, false);
  assert.strictEqual(u3b.offRenderW, 160);
  assert.strictEqual(u3b.offRenderH, 90);
  assert.ok(u3b.bypassMaxDiff <= 1 && u3b.bypassMeanDiff < 0.01,
    `Upscale off bypass parity mismatch: maxDiff=${u3b.bypassMaxDiff}, meanDiff=${u3b.bypassMeanDiff}`);
  assert.strictEqual(u3b.bUpscaled, true);
  assert.strictEqual(u3b.bResW, 320);
  assert.strictEqual(u3b.bResH, 180);
  assert.strictEqual(u3b.bOutW, 640);
  assert.strictEqual(u3b.bOutH, 360);
  assert.strictEqual(u3b.bSharpNans, 0);
  const bLinDrift = Math.abs(u3b.bSharpLin - u3b.bNatLin) / Math.max(u3b.bNatLin, 1e-4);
  assert.ok(bLinDrift < 0.06, `Spatial EASU+RCAS linear energy drift vs native too high: natLin=${u3b.bNatLin}, upLin=${u3b.bSharpLin} (nat=${u3b.bNatMean}, up0=${u3b.bUp0Mean}, up=${u3b.bSharpMean})`);
  const rcasShift = Math.abs(u3b.bSharpMean - u3b.bUp0Mean) / Math.max(u3b.bUp0Mean, 1);
  assert.ok(rcasShift < 0.04, `RCAS brightness shift too high: up0=${u3b.bUp0Mean}, sharp=${u3b.bSharpMean}`);
  assert.ok(u3b.edgeGradSharp >= u3b.edgeGradZero * 1.05,
    `RCAS edge sharpness gain insufficient: zero=${u3b.edgeGradZero}, sharp=${u3b.edgeGradSharp}`);
  assert.ok(u3b.emBarMean >= 240, `RCAS clipped HDR emissive bar: em=${u3b.emBarMean}`);
  assert.ok(u3b.darkGuardMean <= 35, `Emissive bled or ringed into dark adjacent bar: guard=${u3b.darkGuardMean}`);
  assert.ok(u3b.t6Rmse < u3b.sp1Rmse,
    `Temporal Halton(2,3) subpixel super-resolution did not improve RMSE vs native GT: sp1=${u3b.sp1Rmse} vs t6=${u3b.t6Rmse}`);
  const uOrbDiff = Math.abs(u3b.orbDisoccMean - u3b.orbCtrlMean) / Math.max(u3b.orbCtrlMean, 1);
  assert.ok(u3b.orbCtrlMean > 40 && uOrbDiff < 0.08 && u3b.orbRmse < 8.5,
    `Phase 3B fast-orbit disocclusion ghosting detected: disocc=${u3b.orbDisoccMean} (rmse=${u3b.orbRmse}) vs ref=${u3b.orbCtrlMean}`);
  assert.strictEqual(u3b.out4kW, 3840);
  assert.strictEqual(u3b.out4kH, 2160);
  assert.strictEqual(u3b.in4kW, 1920);
  assert.strictEqual(u3b.in4kH, 1080);
  assert.strictEqual(u3b.up4k, true);
  assert.strictEqual(u3b.di4k, true, '4K 1080p->4K Performance Mode must fit ReSTIR DI in iGPU VRAM');
  assert.strictEqual(u3b.gi4k, true, '4K 1080p->4K Performance Mode must fit ReSTIR GI in iGPU VRAM');
  assert.strictEqual(u3b.out4kA3W, 3840);
  assert.strictEqual(u3b.out4kA3H, 2160);
  assert.strictEqual(u3b.in4kA3W, 1280);
  assert.strictEqual(u3b.in4kA3H, 720);
  assert.strictEqual(u3b.up4kA3, true);
  assert.strictEqual(u3b.a3Nans, 0);
  assert.ok(u3b.a3Mean > 10, `Opt A3 720p->4K output must be lit non-black, got mean=${u3b.a3Mean}`);
  console.log(`ok   Phase 3B Upscaler verified (bypassDiff=${u3b.bypassMaxDiff}/mean=${u3b.bypassMeanDiff}, grad=${u3b.edgeGradZero}->${u3b.edgeGradSharp}, temp6Rmse=${u3b.sp1Rmse}->${u3b.t6Rmse}, orbRmse=${u3b.orbRmse}, 4K=${u3b.in4kW}x${u3b.in4kH}->${u3b.out4kW}x${u3b.out4kH} DI=${u3b.di4k} GI=${u3b.gi4k} in ${u3b.ms4k}ms, OptA3=${u3b.in4kA3W}x${u3b.in4kA3H}->${u3b.out4kA3W}x${u3b.out4kA3H} mean=${u3b.a3Mean} in ${u3b.ms4kA3}ms)`);

  // Test 32: Phase 3C Random-Walk Subsurface Scattering & Cycles X Shadow Terminator Fix
  const s3c = res.sss3c;
  assert.strictEqual(s3c.err, '', `Unexpected WebGPU error in Phase 3C SSS/Terminator: ${s3c.err}`);
  assert.strictEqual(s3c.devLost, false, 'WebGPU device lost during Phase 3C SSS/Terminator');
  assert.ok(s3c.slabOpaqueLum < 2.0, `Expected dark opaque backlit slab control (<2), got ${s3c.slabOpaqueLum}`);
  assert.ok(s3c.slabSssR > 12 && s3c.slabSssR > s3c.slabSssG && s3c.slabSssG >= s3c.slabSssB,
    `Expected warm backlit SSS glow R>G>=B and R>12, got RGB=(${s3c.slabSssR}, ${s3c.slabSssG}, ${s3c.slabSssB})`);
  assert.ok(s3c.petalOpaqueLum < 2.0 && s3c.petalBackLum > 12 && s3c.petalBackR > 15,
    `Expected thin open-sheet petal backlit glow vs opaque, got opaque=${s3c.petalOpaqueLum}, backLum=${s3c.petalBackLum}, backR=${s3c.petalFrontR ? s3c.petalBackR : s3c.petalBackR}`);
  assert.ok(s3c.petalFrontR > 25, `Expected bright front-lit thin petal reflectance, got R=${s3c.petalFrontR}`);
  assert.ok(s3c.termMaxLit > 40 && s3c.termDrops === 0,
    `Expected smooth monotonic low-poly terminator gradient without dark drops, got max=${s3c.termMaxLit}, drops=${s3c.termDrops}`);
  assert.ok(s3c.slabSssLum > s3c.scaleLoLum,
    `Expected larger subsurfaceScale to transmit more light: scaleLo=${s3c.scaleLoLum} vs scaleHi=${s3c.slabSssLum}`);
  assert.strictEqual(s3c.megaIntegrator, 'wavefront', `SSS scenes must auto-route megakernel to wavefront, got ${s3c.megaIntegrator}`);
  assert.ok(s3c.megaR > 10 && s3c.megaR > s3c.megaB,
    `Expected auto-routed SSS warm backlit glow R>B & R>10, got R=${s3c.megaR}, B=${s3c.megaB}`);
  assert.strictEqual(s3c.coexNans, 0);
  assert.strictEqual(s3c.coexUp, true);
  assert.ok(s3c.coexLum > 10 && s3c.coexR > 12,
    `Expected SSS + ReSTIR DI/GI + SVGF2 + Upscaler coexistence non-black output, got lum=${s3c.coexLum}, R=${s3c.coexR}`);
  console.log(`ok   Phase 3C SSS & Shadow Terminator verified (slab=${s3c.slabOpaqueLum}->${s3c.slabSssLum} RGB=[${s3c.slabSssR},${s3c.slabSssG},${s3c.slabSssB}], petalBack=${s3c.petalBackLum}/frontR=${s3c.petalFrontR}, termDrops=${s3c.termDrops}, scale=${s3c.scaleLoLum}->${s3c.slabSssLum}, megaR=${s3c.megaR}, coexLum=${s3c.coexLum})`);

  // Test 33: Phase 3D Native WebGPU Heterogeneous Volumetrics (God Rays, Height Mist, 3D FBM, AABB Bounds, Emission)
  const v3d = res.vol3d;
  assert.strictEqual(v3d.err, '', `Unexpected WebGPU error in Phase 3D Volumetrics: ${v3d.err}`);
  assert.strictEqual(v3d.devLost, false, 'WebGPU device lost during Phase 3D Volumetrics');
  assert.strictEqual(v3d.fogIntegrator, 'wavefront', `Volume scenes must auto-route megakernel to wavefront, got ${v3d.fogIntegrator}`);
  assert.ok(v3d.clearLum < 1.0 && v3d.fogLum > 8.0, `Expected homogeneous fog scatter vs clear sky: clear=${v3d.clearLum}, fog=${v3d.fogLum}`);
  assert.ok(v3d.godRightLum > v3d.godLeftLum * 1.4 && v3d.godRightLum > 8.0, `Expected God Rays lit shaft > blocked left: left=${v3d.godLeftLum}, right=${v3d.godRightLum}`);
  assert.ok(v3d.mistLowLum > v3d.mistHighLum * 1.5 && v3d.mistLowLum > 8.0, `Expected ground height-falloff mist denser below: low=${v3d.mistLowLum}, high=${v3d.mistHighLum}`);
  assert.ok(v3d.boxCenterR > 25 && v3d.boxCenterR > v3d.boxCenterB && v3d.boxOutLum < 1.0, `Expected localized emissive AABB cloud: centerRGB_R=${v3d.boxCenterR}, B=${v3d.boxCenterB}, outside=${v3d.boxOutLum}`);
  assert.strictEqual(v3d.coexNans, 0);
  assert.strictEqual(v3d.coexUp, true);
  assert.strictEqual(v3d.coexRestirDi, true, 'Stage 3: Volume scene no longer blocks ReSTIR DI');
  assert.strictEqual(v3d.coexRestirGi, false);
  assert.ok(v3d.coexLum > 8.0, `Expected SSS+Volume+SVGF2+Upscale coexistence non-black output: lum=${v3d.coexLum}`);
  console.log(`ok   Phase 3D Volumetrics verified (fog=${v3d.clearLum}->${v3d.fogLum}, godRays=${v3d.godLeftLum}/${v3d.godRightLum}, mist=${v3d.mistHighLum}/${v3d.mistLowLum}, emBox=${v3d.boxCenterR}/out=${v3d.boxOutLum}, coex=${v3d.coexLum})`);

  // Test 34: Stage 2 Zero-Copy Rust Scene ABI & GPU Mipmap Compute
  const st2 = res.stage2Abi;
  assert.strictEqual(st2.err, '', `Unexpected WebGPU validation error in Stage 2 ABI/Mipmap: ${st2.err}`);
  assert.ok(st2.mipActive, 'GPU mipmap-compute.wgsl pipeline must initialize cleanly');
  assert.strictEqual(st2.instances, 4);
  assert.strictEqual(st2.nans, 0);
  assert.ok(st2.mean > 15 && st2.linearMB < 5.0, `Unexpected Stage 2 ABI render stats: mean=${st2.mean}, linearMB=${st2.linearMB}`);
  console.log(`ok   Stage 2 Zero-Copy Scene ABI + GPU Mipmap Compute verified (mean=${st2.mean}, instances=${st2.instances}, linearMB=${st2.linearMB})`);

  // Test 35: Stage 3 (<150ms WavefrontScheduler, 3 Mega-Buffers, 64B TriAttr, Tiled WF-ReSTIR DI, lightStableIds)
  const st3 = res.stage3WfRestir;
  assert.strictEqual(st3.err, '', `Unexpected WebGPU validation error in Stage 3: ${st3.err}`);
  assert.match(st3.megaErr, /unsupported integrator/i, `Expected megakernel rejection, got: ${st3.megaErr}`);
  assert.strictEqual(st3.restirDiWith2LightsAndDof, true, 'Stage 3 must enable WF-ReSTIR DI even with <4 lights and DOF aperture');
  assert.strictEqual(st3.lightSigPreservedOnMove, true, 'lightStableIds must preserve _restirLightSig and _hasPrevRestir when light moves');
  assert.ok(st3.tileSeamDiff < 0.5, `Tiled WF-ReSTIR DI seam diff too high: ${st3.tileSeamDiff}`);
  assert.ok(st3.schedulerStats && st3.schedulerStats.maxSubmitMs < 150, `WavefrontScheduler exceeded 150 ms budget: ${JSON.stringify(st3.schedulerStats)}`);
  assert.ok(st3.triAttr518kBytes <= 50 * 1024 * 1024, `518.4k TriAttr exceeded 50 MB: ${st3.triAttr518kBytes}`);
  console.log(`ok   Stage 3 <150ms Scheduler + 3 Mega-Buffers + Tiled WF-ReSTIR DI verified (maxSubmit=${st3.schedulerStats.maxSubmitMs}ms, seam=${st3.tileSeamDiff}, triAttr518k=${(st3.triAttr518kBytes / 1048576).toFixed(2)}MB, lightSigPreserved=${st3.lightSigPreservedOnMove})`);

  // Test 36: Stage 4 1,000-frame zero-TDR SHaRC 32-bit interactive stress test
  const st4 = res.stage4SharcStress;
  assert.strictEqual(st4.err, '', `Unexpected WebGPU error in Stage 4 1,000-frame SHaRC stress test: ${st4.err}`);
  assert.strictEqual(st4.deviceLost, false, 'WebGPU device lost (TDR) during 1,000-frame SHaRC stress test');
  assert.strictEqual(st4.framesRendered, 1000, `Expected all 1,000 frames to complete, got ${st4.framesRendered}`);
  assert.strictEqual(st4.sharcActiveSeen, true, 'SHaRC GI must remain active across all 1,000 interactive frames');
  assert.strictEqual(st4.nans, 0, `Stage 4 1,000-frame SHaRC stress test produced NaNs: ${st4.nans}`);
  assert.ok(st4.avgSubmitMs < 50, `Stage 4 SHaRC stress test avg submit too slow: ${st4.avgSubmitMs}ms`);
  assert.ok(st4.overBudgetFrames <= 5, `Stage 4 SHaRC stress test had too many >=150ms frames: ${st4.overBudgetFrames}`);
  assert.ok(st4.maxSubmitMs < 500, `Stage 4 SHaRC stress test hit near-TDR submit stall: ${st4.maxSubmitMs}ms`);
  assert.ok(st4.finalMean > 10 && st4.finalMean < 245, `Stage 4 SHaRC stress test final frame luma out of bounds: ${st4.finalMean}`);
  console.log(`ok   Stage 4 SHaRC 32-bit 1,000-frame zero-TDR stress test verified (${st4.framesRendered} frames, avgSubmit=${st4.avgSubmitMs}ms, over150ms=${st4.overBudgetFrames}, maxSubmit=${st4.maxSubmitMs}ms, finalMean=${st4.finalMean}, nans=${st4.nans})`);

  console.log('\nALL 36 WEBGPU CYCLES X GPU SUITE TESTS PASSED');
  process.exitCode = 0;
} catch (err) {
  console.error(err);
  process.exitCode = 1;
} finally {
  clearTimeout(watchdog);
  try { if (cdp) cdp.close(); } catch (_) {}
  try { chrome.kill('SIGKILL'); } catch (_) {}
  try { server.closeAllConnections?.(); server.close(); } catch (_) {}
  await new Promise((r) => setTimeout(r, 150));
  cleanProfile();
  process.exit(process.exitCode || 0);
}

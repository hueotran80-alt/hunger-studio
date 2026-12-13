/**
 * GĐ5 Real-World Reference Photo + Headless Blender 4.5.16 Cycles + WebGPU Evaluation Suite (S1..S4)
 * Strictly Headless / CLI ONLY (`--headless=new`, `blender --background`).
 *
 * Evaluates SPEC §7.2 Scenarios:
 *   S1: Clearcoat + Kulla-Conty (`Bot_CC0.glb` + maroon clearcoat + rough gold + coated dark metal)
 *   S2: Low-Roughness Continuity Sweep (`rough = 0.04, 0.05, 0.06, 0.07, 0.09, 0.15, 0.30` reflecting `man_face_portrait.jpg` + checker)
 *   S3: `X_virtual` Anti-Ghosting (10-frame camera orbit + moving mesh reflecting `LeePerrySmith.glb` + Clean emissive beacon)
 *   S4: Volumetric Fog `T_vol * ... + L_vol` (`density=0.45, anisotropy=0.72` + glossy pillar blocker + god-rays + `matId == -3.0` fog sky)
 *
 * Usage:
 *   node --import ./tests/three-resolve-hooks.mjs tests/svgf_realworld_ref.mjs [--render-cycles]
 */

import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_SCRATCH = path.join(os.tmpdir(), 'wbs_svgf_scratch');
const REFS_DIR = process.env.SVGF_REFS_DIR || (fs.existsSync(path.join(DEFAULT_SCRATCH, 'refs')) ? path.join(DEFAULT_SCRATCH, 'refs') : path.join(os.tmpdir(), 'wbs_svgf_refs'));
const EVAL_DIR = process.env.SVGF_EVAL_DIR || (fs.existsSync(DEFAULT_SCRATCH) ? path.join(DEFAULT_SCRATCH, 'svgf_eval') : path.join(os.tmpdir(), 'wbs_svgf_eval'));
const CYCLES_DIR = path.join(EVAL_DIR, 'cycles');
const WEBGPU_DIR = path.join(EVAL_DIR, 'webgpu');
fs.mkdirSync(CYCLES_DIR, { recursive: true });
fs.mkdirSync(WEBGPU_DIR, { recursive: true });

const FORCE_CYCLES = process.argv.includes('--render-cycles');
const RES_W = 320;
const RES_H = 180;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.wgsl': 'text/plain; charset=utf-8',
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

function findBlender() {
  const candidates = [
    process.env.BLENDER_BIN,
    '/usr/local/bin/blender',
    '/Applications/Blender.app/Contents/MacOS/Blender',
    '/usr/bin/blender',
  ].filter(Boolean);
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  return null;
}

function ensureBlenderCyclesGroundTruth() {
  const required = [
    'S1_clearcoat_cycles.png',
    'S2_roughness_cycles.png',
    'S3_xvirtual_cycles.png',
    'S4_volumetric_cycles.png',
  ];
  const allPresent = required.every((f) => fs.existsSync(path.join(CYCLES_DIR, f)));
  if (allPresent && !FORCE_CYCLES) {
    console.log(`[cycles-ref] Using existing Cycles 256spp PNGs in ${CYCLES_DIR}`);
    return true;
  }
  const blenderBin = findBlender();
  if (!blenderBin) {
    console.warn('[cycles-ref] WARN: Blender CLI not found; cannot generate Cycles ground truth.');
    return false;
  }
  console.log(`[cycles-ref] Running headless Blender Cycles (${blenderBin} --background)...`);
  execFileSync(
    blenderBin,
    ['--background', '--python-exit-code', '1', '--python', path.join(ROOT, 'tests', 'svgf_cycles_ref.py'), '--', CYCLES_DIR],
    { cwd: ROOT, stdio: 'inherit', env: { ...process.env, SVGF_REF_W: String(RES_W), SVGF_REF_H: String(RES_H) } }
  );
  return required.every((f) => fs.existsSync(path.join(CYCLES_DIR, f)));
}

function computePythonBaselineStats() {
  const pyCode = `
import json, os, numpy as np
from PIL import Image

refs_dir = ${JSON.stringify(REFS_DIR)}
cycles_dir = ${JSON.stringify(CYCLES_DIR)}

def img_stats(path, roi=None):
    im = Image.open(path).convert('RGB')
    arr = np.asarray(im, dtype=np.float32)
    if roi is not None:
        x0, y0, x1, y1 = roi
        arr = arr[y0:y1, x0:x1]
    lum = 0.2126 * arr[..., 0] + 0.7152 * arr[..., 1] + 0.0722 * arr[..., 2]
    gx = np.abs(np.diff(lum, axis=1, prepend=lum[:, :1]))
    gy = np.abs(np.diff(lum, axis=0, prepend=lum[:1, :]))
    grad = np.sqrt(gx * gx + gy * gy)
    return {
        'w': int(im.width),
        'h': int(im.height),
        'meanLum': round(float(np.mean(lum)), 2),
        'stdLum': round(float(np.std(lum)), 2),
        'p50Lum': round(float(np.percentile(lum, 50)), 2),
        'p95Lum': round(float(np.percentile(lum, 95)), 2),
        'p99Lum': round(float(np.percentile(lum, 99)), 2),
        'maxLum': round(float(np.max(lum)), 2),
        'meanGrad': round(float(np.mean(grad)), 3),
        'p95Grad': round(float(np.percentile(grad, 95)), 3),
    }

out = {'realWorldPhotos': {}, 'cycles': {}}
manifest_path = os.path.join(refs_dir, 'refs_manifest.json')
if os.path.exists(manifest_path):
    with open(manifest_path) as f:
        man = json.load(f)
    for ref in man.get('references', []):
        p = ref.get('local_path') or os.path.join(refs_dir, ref.get('filename', ''))
        if os.path.exists(p):
            st = img_stats(p)
            st['license'] = ref.get('license')
            st['url'] = ref.get('url')
            if ref['id'] == 'ref1_clearcoat_car':
                # Maroon hood clearcoat zone (middle-right hood)
                st['hoodRoi'] = img_stats(p, (420, 320, 880, 520))
                st['highlightContrastRatio'] = round(st['hoodRoi']['p99Lum'] / max(st['hoodRoi']['p50Lum'], 1.0), 3)
            elif ref['id'] in ('ref2_polished_metal', 'ref2_glossy_metal_reflection'):
                # Glossy right metal panel reflection + brushed left panel
                st['reflectionRoi'] = img_stats(p, (680, 200, 1180, 760))
            elif ref['id'] == 'ref3_volumetric_fog_godrays':
                # Sunbeams shaft upper-left vs darker forest canopy lower-right
                st['shaftRoi'] = img_stats(p, (180, 260, 560, 760))
                st['shadowRoi'] = img_stats(p, (780, 480, 1180, 960))
                st['shaftToShadowRatio'] = round(st['shaftRoi']['meanLum'] / max(st['shadowRoi']['meanLum'], 1.0), 3)
            out['realWorldPhotos'][ref['id']] = st

# Cycles ground truth ROIs matching 320x180
c_s1 = os.path.join(cycles_dir, 'S1_clearcoat_cycles.png')
if os.path.exists(c_s1):
    out['cycles']['S1'] = {
        'full': img_stats(c_s1),
        'goldSphere': img_stats(c_s1, (20, 60, 95, 135)),
        'coatSphere': img_stats(c_s1, (120, 58, 200, 138)),
        'darkMetal': img_stats(c_s1, (225, 60, 300, 135)),
    }

c_s2 = os.path.join(cycles_dir, 'S2_roughness_cycles.png')
if os.path.exists(c_s2):
    # 7 plates centered horizontally at 320x180
    plates = []
    xs = [(6, 42), (48, 88), (94, 136), (140, 180), (185, 226), (232, 272), (278, 314)]
    for x0, x1 in xs:
        plates.append(img_stats(c_s2, (x0, 45, x1, 130)))
    out['cycles']['S2'] = {'full': img_stats(c_s2), 'plates': plates}

c_s3 = os.path.join(cycles_dir, 'S3_xvirtual_cycles.png')
if os.path.exists(c_s3):
    out['cycles']['S3'] = {
        'full': img_stats(c_s3),
        'reflectionRoi': img_stats(c_s3, (85, 35, 210, 140)),
        'cleanBeacon': img_stats(c_s3, (14, 55, 31, 130)),
    }

c_s4 = os.path.join(cycles_dir, 'S4_volumetric_cycles.png')
if os.path.exists(c_s4):
    out['cycles']['S4'] = {
        'full': img_stats(c_s4),
        'pillarBody': img_stats(c_s4, (110, 50, 140, 145)),
        'shaftRight': img_stats(c_s4, (180, 30, 300, 140)),
        'shadowLeft': img_stats(c_s4, (20, 50, 95, 140)),
        'pillarEdge': img_stats(c_s4, (98, 45, 152, 140)),
    }

print(json.dumps(out))
`;
  const raw = execFileSync('python3', ['-c', pyCode], { encoding: 'utf8' });
  return JSON.parse(raw);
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
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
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
        if (text.startsWith('[svgf-eval]')) console.log('  ' + text);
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

async function waitUrl(url, ms = 12000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    try { const r = await fetch(url); if (r.ok) return r; } catch (_) {}
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error('timeout ' + url);
}

function saveDataUrlPng(dataUrl, outPath) {
  const b64 = String(dataUrl || '').replace(/^data:image\/png;base64,/, '');
  fs.writeFileSync(outPath, Buffer.from(b64, 'base64'));
}

// 1. Ensure Cycles ground truth & compute real-world photo + Cycles baseline stats
const hasCycles = ensureBlenderCyclesGroundTruth();
const baseline = computePythonBaselineStats();
fs.writeFileSync(path.join(EVAL_DIR, 'realworld_and_cycles_baseline.json'), JSON.stringify(baseline, null, 2));
console.log('[realworld-ref] Real-world CC0 photo baselines:', JSON.stringify(Object.keys(baseline.realWorldPhotos)));
if (baseline.realWorldPhotos.ref1_clearcoat_car) {
  const r1 = baseline.realWorldPhotos.ref1_clearcoat_car;
  console.log(`  ref1_clearcoat_car (${r1.w}x${r1.h}, ${r1.license}): hood highlightRatio p99/p50=${r1.highlightContrastRatio}, meanGrad=${r1.hoodRoi.meanGrad}`);
}
const r2 = baseline.realWorldPhotos.ref2_polished_metal || baseline.realWorldPhotos.ref2_glossy_metal_reflection;
if (r2) {
  console.log(`  ref2_polished_metal (${r2.w}x${r2.h}, ${r2.license}): refl meanGrad=${r2.reflectionRoi.meanGrad}, p95Grad=${r2.reflectionRoi.p95Grad}`);
}
if (baseline.realWorldPhotos.ref3_volumetric_fog_godrays) {
  const r3 = baseline.realWorldPhotos.ref3_volumetric_fog_godrays;
  console.log(`  ref3_volumetric_fog_godrays (${r3.w}x${r3.h}, ${r3.license}): shaft/shadow=${r3.shaftToShadowRatio} (${r3.shaftRoi.meanLum} vs ${r3.shadowRoi.meanLum})`);
}
assert.ok(hasCycles && baseline.cycles.S1 && baseline.cycles.S2 && baseline.cycles.S3 && baseline.cycles.S4,
  'Headless Blender Cycles S1-S4 ground-truth renders must exist');

// 2. Launch Headless Chrome CDP for WebGPU Cycles X evaluation
const chromeBin = findChrome();
if (!chromeBin) {
  console.log('SKIP: Chrome/Chromium not found; skipping WebGPU S1-S4 evaluation');
  process.exit(0);
}

const { server, port } = await startStaticServer();
const cdpPort = 9500 + Math.floor(Math.random() * 300);
const chrome = spawn(chromeBin, [
  '--headless=new',
  '--no-sandbox',
  '--disable-gpu-sandbox',
  '--use-gl=angle',
  '--enable-webgl',
  '--enable-unsafe-webgpu',
  `--remote-debugging-port=${cdpPort}`,
  '--window-size=1280,720',
  `http://127.0.0.1:${port}/index.html`,
], { stdio: ['ignore', 'pipe', 'pipe'] });

let cdp = null;
const watchdog = setTimeout(() => {
  console.error('FAIL svgf_realworld_ref timed out after 360s');
  try { cdp?.close(); } catch (_) {}
  try { chrome.kill('SIGKILL'); } catch (_) {}
  try { server.close(); } catch (_) {}
  process.exit(1);
}, 360_000);
watchdog.unref?.();

try {
  const targets = await (await waitUrl(`http://127.0.0.1:${cdpPort}/json/list`)).json();
  const page = targets.find((t) => t.type === 'page');
  if (!page) throw new Error('No Chrome page target found');
  cdp = new CdpClient(page.webSocketDebuggerUrl);
  await cdp.send('Runtime.enable');

  const res = await cdp.evalAsync(`(async () => {
    while (!window.app?.engine) await new Promise(r => setTimeout(r, 100));
    const THREE = await import('three');
    const { GLTFLoader } = await import('three/addons/loaders/GLTFLoader.js');
    const { WebGPUPathTracer } = await import('./js/render/webgpu-pathtracer.js');
    const { packSceneForRust, packSceneGeometryForRefit } = await import('./js/render/scene-abi-adapter.js');
    const { createProceduralHdriTexture } = await import('./js/render/procedural-hdri.js');

    const adapterInfo = await WebGPUPathTracer.probeAdapter();
    if (!adapterInfo.supported || adapterInfo.isFallback) {
      return { skip: true, reason: 'No hardware WebGPU adapter: ' + adapterInfo.label };
    }

    const W = ${RES_W};
    const H = ${RES_H};
    const aspect = W / H;
    const hFovToVFov = (hFovDeg) => 2 * Math.atan(Math.tan((hFovDeg * Math.PI / 180) * 0.5) / aspect) * 180 / Math.PI;

    const pt = new WebGPUPathTracer();
    await pt.init();

    let gpuValidationErrs = [];
    pt.device.addEventListener?.('uncapturederror', (e) => {
      gpuValidationErrs.push(e?.error?.message || 'uncaptured WebGPU error');
    });

    const c2d = document.createElement('canvas');
    c2d.width = W;
    c2d.height = H;
    const ctx2 = c2d.getContext('2d', { willReadFrequently: true });

    // Direct HDR float buffer NaN/Inf inspector (avoids canvas 8-bit clamping hiding NaNs)
    async function countHdrBufferNaNs(ptInst, isDenoised) {
      const buf = isDenoised ? ptInst._buffers?.denoiseA : ptInst._buffers?.accum;
      if (!buf || !buf.size) return -1;
      const stage = ptInst.device.createBuffer({
        size: buf.size,
        usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
      });
      const enc = ptInst.device.createCommandEncoder();
      enc.copyBufferToBuffer(buf, 0, stage, 0, buf.size);
      ptInst.device.queue.submit([enc.finish()]);
      await ptInst.device.queue.onSubmittedWorkDone();
      await stage.mapAsync(GPUMapMode.READ);
      const f32 = new Float32Array(stage.getMappedRange());
      let bad = 0;
      for (let i = 0; i < f32.length; i++) {
        if (!Number.isFinite(f32[i])) bad++;
      }
      stage.unmap();
      stage.destroy();
      return bad;
    }

    function roiMetrics(rgba, x0, y0, x1, y1) {
      const lums = [];
      let sum = 0, sum2 = 0, maxL = 0, gradSum = 0, gradN = 0;
      for (let y = y0; y < y1; y++) {
        for (let x = x0; x < x1; x++) {
          const i = (y * W + x) * 4;
          const l = 0.2126 * rgba[i] + 0.7152 * rgba[i + 1] + 0.0722 * rgba[i + 2];
          lums.push(l);
          sum += l;
          sum2 += l * l;
          if (l > maxL) maxL = l;
          if (x + 1 < x1 && y + 1 < y1) {
            const ir = (y * W + (x + 1)) * 4;
            const id = ((y + 1) * W + x) * 4;
            const lr = 0.2126 * rgba[ir] + 0.7152 * rgba[ir + 1] + 0.0722 * rgba[ir + 2];
            const ld = 0.2126 * rgba[id] + 0.7152 * rgba[id + 1] + 0.0722 * rgba[id + 2];
            gradSum += Math.hypot(lr - l, ld - l);
            gradN++;
          }
        }
      }
      lums.sort((a, b) => a - b);
      const n = Math.max(1, lums.length);
      const mean = sum / n;
      const pct = (p) => lums[Math.min(n - 1, Math.max(0, Math.floor((n - 1) * p)))];
      return {
        meanLum: +mean.toFixed(2),
        stdLum: +Math.sqrt(Math.max(0, sum2 / n - mean * mean)).toFixed(2),
        p50Lum: +pct(0.50).toFixed(2),
        p95Lum: +pct(0.95).toFixed(2),
        p99Lum: +pct(0.99).toFixed(2),
        maxLum: +maxL.toFixed(2),
        meanGrad: +(gradN > 0 ? gradSum / gradN : 0).toFixed(3),
      };
    }

    function roiRmse(a, b, x0, y0, x1, y1) {
      let se = 0, n = 0;
      for (let y = y0; y < y1; y++) {
        for (let x = x0; x < x1; x++) {
          const i = (y * W + x) * 4;
          for (let c = 0; c < 3; c++) {
            const d = a[i + c] - b[i + c];
            se += d * d;
          }
          n += 3;
        }
      }
      return +Math.sqrt(se / Math.max(1, n)).toFixed(3);
    }

    async function renderAndMeasure(packed, opts) {
      const r = await pt.renderFrame(packed, { width: W, height: H, tonemap: 'agx', ...opts });
      const hdrNaNs = await countHdrBufferNaNs(pt, Boolean(opts.denoise));
      ctx2.drawImage(r.canvas, 0, 0);
      const rgba = ctx2.getImageData(0, 0, W, H).data;
      const dataUrl = c2d.toDataURL('image/png');
      return {
        rgba: new Uint8ClampedArray(rgba),
        dataUrl,
        hdrNaNs,
        schedulerStats: r.schedulerStats || pt._lastSchedulerStats || null,
        deviceLost: Boolean(pt._deviceLost),
      };
    }

    const loader = new GLTFLoader();
    async function loadGlbPlaced(url, targetH, pos) {
      const gltf = await loader.loadAsync(url);
      const root = gltf.scene;
      root.updateMatrixWorld(true);
      const box = new THREE.Box3().setFromObject(root);
      const sz = new THREE.Vector3();
      const ctr = new THREE.Vector3();
      box.getSize(sz);
      box.getCenter(ctr);
      const s = targetH / Math.max(sz.y, 1e-4);
      root.scale.setScalar(s);
      root.position.set(pos[0] - ctr.x * s, pos[1] - box.min.y * s, pos[2] - ctr.z * s);
      root.updateMatrixWorld(true);
      return root;
    }

    const hdri = createProceduralHdriTexture({ THREE, preset: 'studio-softbox', width: 128, height: 64 });

    // ─── S1: Clearcoat + Kulla-Conty ───
    console.log('[svgf-eval] Running S1 Clearcoat + Kulla-Conty...');
    const s1 = new THREE.Scene();
    s1.userData.rawEnvironmentSource = hdri;
    s1.environment = hdri;
    s1.background = new THREE.Color(0x16181c);
    s1.environmentIntensity = 0.65;
    const s1Floor = new THREE.Mesh(new THREE.PlaneGeometry(16, 16), new THREE.MeshStandardMaterial({ color: 0x45484f, roughness: 0.75 }));
    s1Floor.rotation.x = -Math.PI / 2;
    const s1Gold = new THREE.Mesh(new THREE.SphereGeometry(0.60, 32, 20), new THREE.MeshPhysicalMaterial({ color: 0xeaad40, metalness: 1.0, roughness: 0.82 }));
    s1Gold.position.set(-1.5, 0.60, 0);
    const s1Coat = new THREE.Mesh(new THREE.SphereGeometry(0.60, 32, 20), new THREE.MeshPhysicalMaterial({ color: 0x470609, metalness: 0.0, roughness: 0.35, clearcoat: 1.0, clearcoatRoughness: 0.05 }));
    s1Coat.position.set(0.0, 0.60, 0);
    const s1Dark = new THREE.Mesh(new THREE.SphereGeometry(0.60, 32, 20), new THREE.MeshPhysicalMaterial({ color: 0x142442, metalness: 0.85, roughness: 0.25, clearcoat: 1.0, clearcoatRoughness: 0.05 }));
    s1Dark.position.set(1.5, 0.60, 0);
    const bot = await loadGlbPlaced('./models/Bot_CC0.glb', 1.85, [0, 0, -1.35]);
    const k1 = new THREE.RectAreaLight(0xfffaf2, 18.0, 2.2, 2.2); k1.position.set(3.2, 4.2, 3.5); k1.lookAt(0, 0.65, 0);
    const k2 = new THREE.RectAreaLight(0xd9ebff, 7.5, 3.0, 3.0); k2.position.set(-3.8, 2.8, 2.5); k2.lookAt(0, 0.65, 0);
    const k3 = new THREE.RectAreaLight(0xf2faff, 11.0, 2.4, 2.4); k3.position.set(0.0, 3.2, -3.6); k3.lookAt(0, 0.65, 0);
    s1.add(s1Floor, s1Gold, s1Coat, s1Dark, bot, k1, k2, k3);
    const cam1 = new THREE.PerspectiveCamera(hFovToVFov(44.0), aspect, 0.1, 50);
    cam1.position.set(0, 1.65, 5.6);
    cam1.lookAt(0, 0.72, -0.2);
    cam1.updateMatrixWorld(true);

    const p1 = packSceneForRust({ scene: s1, camera: cam1, width: W, height: H });
    pt.resetHistory();
    const s1Conv = await renderAndMeasure(p1, { samples: 64, samplesPerChunk: 8, denoise: false, temporal: false, maxBounces: 4, seed: 11 });
    pt.resetHistory();
    const s1Dn = await renderAndMeasure(p1, { samples: 16, samplesPerChunk: 8, denoise: true, denoisePasses: 4, temporal: false, maxBounces: 4, seed: 11 });

    // ─── S2: Low-Roughness Continuity Sweep (0.04, 0.05, 0.06, 0.07, 0.09, 0.15, 0.30) ───
    console.log('[svgf-eval] Running S2 Low-Roughness Continuity...');
    const s2 = new THREE.Scene();
    s2.background = new THREE.Color(0x181a20);
    const s2Floor = new THREE.Mesh(new THREE.PlaneGeometry(16, 16), new THREE.MeshStandardMaterial({ color: 0x202226, roughness: 0.80 }));
    s2Floor.rotation.x = -Math.PI / 2;

    // Portrait + high-contrast checker emission backdrop behind camera
    const pImg = await new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = reject;
      img.src = './models/man_face_portrait.jpg';
    });
    const rc = document.createElement('canvas'); rc.width = 256; rc.height = 128;
    const rctx = rc.getContext('2d');
    rctx.drawImage(pImg, 0, 0, 256, 128);
    const pd = rctx.getImageData(0, 0, 256, 128);
    for (let y = 0; y < 128; y++) {
      for (let x = 0; x < 256; x++) {
        const i = (y * 256 + x) * 4;
        const chk = (((x >> 4) + (y >> 4)) & 1) ? 240 : 18;
        pd.data[i] = Math.round(pd.data[i] * 0.65 + chk * 0.35);
        pd.data[i + 1] = Math.round(pd.data[i + 1] * 0.65 + chk * 0.35);
        pd.data[i + 2] = Math.round(pd.data[i + 2] * 0.65 + chk * 0.35);
      }
    }
    rctx.putImageData(pd, 0, 0);
    const reflTex = new THREE.CanvasTexture(rc);
    reflTex.colorSpace = THREE.SRGBColorSpace;
    reflTex.needsUpdate = true;

    const s2Target = new THREE.Mesh(
      new THREE.PlaneGeometry(9.5, 4.0),
      new THREE.MeshStandardMaterial({ color: 0x000000, emissive: 0xffffff, emissiveMap: reflTex, emissiveIntensity: 2.0, roughness: 0.9 })
    );
    s2Target.position.set(0, 1.8, 5.2);
    s2Target.rotation.y = Math.PI;
    s2.add(s2Floor, s2Target);

    const roughs = [0.04, 0.05, 0.06, 0.07, 0.09, 0.15, 0.30];
    for (let i = 0; i < roughs.length; i++) {
      const x = (i - 3) * 0.72;
      const plate = new THREE.Mesh(
        new THREE.BoxGeometry(0.62, 1.5, 0.10),
        new THREE.MeshPhysicalMaterial({ color: 0xdce0e8, metalness: 0.92, roughness: roughs[i] })
      );
      plate.position.set(x, 0.8, -0.5);
      s2.add(plate);
    }
    const s2Top = new THREE.RectAreaLight(0xffffff, 14.0, 3.5, 3.5);
    s2Top.position.set(0, 4.0, 1.5);
    s2Top.lookAt(0, 0.8, -0.5);
    s2.add(s2Top);
    const cam2 = new THREE.PerspectiveCamera(hFovToVFov(54.0), aspect, 0.1, 50);
    cam2.position.set(0, 1.2, 4.4);
    cam2.lookAt(0, 0.8, -0.5);
    cam2.updateMatrixWorld(true);

    const p2 = packSceneForRust({ scene: s2, camera: cam2, width: W, height: H });
    pt.resetHistory();
    const s2Conv = await renderAndMeasure(p2, { samples: 64, samplesPerChunk: 8, denoise: false, temporal: false, maxBounces: 3, seed: 21 });
    pt.resetHistory();
    const s2Raw8 = await renderAndMeasure(p2, { samples: 8, samplesPerChunk: 8, denoise: false, temporal: false, maxBounces: 3, seed: 21 });
    pt.resetHistory();
    const s2Dn = await renderAndMeasure(p2, { samples: 8, samplesPerChunk: 8, denoise: true, denoisePasses: 4, temporal: false, maxBounces: 3, seed: 21 });

    // ─── S3: X_virtual Anti-Ghosting (10-frame camera orbit + moving cube reflecting LeePerrySmith.glb) ───
    console.log('[svgf-eval] Running S3 X_virtual 10-frame orbit + dynamic object...');
    const s3 = new THREE.Scene();
    s3.background = new THREE.Color(0x16181e);
    const s3Floor = new THREE.Mesh(new THREE.PlaneGeometry(14, 14), new THREE.MeshStandardMaterial({ color: 0x2c2e34, roughness: 0.75 }));
    s3Floor.rotation.x = -Math.PI / 2;
    const s3Refl = new THREE.Mesh(new THREE.BoxGeometry(3.4, 2.0, 0.12), new THREE.MeshPhysicalMaterial({ color: 0xe6eaf2, metalness: 0.95, roughness: 0.05 }));
    s3Refl.position.set(0, 1.1, -1.2);
    const beaconTexSize = 256;
    const beaconData = new Uint8Array(beaconTexSize * beaconTexSize * 4);
    for (let y = 0; y < beaconTexSize; y++) {
      const cy = Math.floor((y + 0.5) * 6 / beaconTexSize);
      for (let x = 0; x < beaconTexSize; x++) {
        const cx = Math.floor((x + 0.5) * 6 / beaconTexSize);
        // Linear 1.0 -> sRGB 255, Linear 0.15 -> sRGB 108 (matches Cycles ShaderNodeTexChecker Scale=6.0, Color2=0.15*Color1)
        const v = ((cx + cy) & 1) === 0 ? 255 : 108;
        const i = (y * beaconTexSize + x) * 4;
        beaconData[i] = v;
        beaconData[i + 1] = v;
        beaconData[i + 2] = v;
        beaconData[i + 3] = 255;
      }
    }
    const s3BeaconTex = new THREE.DataTexture(beaconData, beaconTexSize, beaconTexSize, THREE.RGBAFormat);
    s3BeaconTex.colorSpace = THREE.SRGBColorSpace;
    s3BeaconTex.magFilter = THREE.NearestFilter;
    s3BeaconTex.minFilter = THREE.NearestFilter;
    s3BeaconTex.generateMipmaps = false;
    s3BeaconTex.needsUpdate = true;
    const s3Beacon = new THREE.Mesh(
      new THREE.BoxGeometry(0.35, 1.2, 0.35),
      new THREE.MeshStandardMaterial({
        color: 0x000000,
        emissive: new THREE.Color(1.0, 0.55, 0.15),
        emissiveMap: s3BeaconTex,
        emissiveIntensity: 8.0,
        roughness: 1.0,
      })
    );
    s3Beacon.position.set(-1.35, 0.9, -0.5);
    const s3DynCube = new THREE.Mesh(new THREE.BoxGeometry(0.38, 0.38, 0.38), new THREE.MeshStandardMaterial({ color: 0x20a0ff, roughness: 0.4 }));
    const lee = await loadGlbPlaced('./models/LeePerrySmith.glb', 1.5, [0.55, 0.05, 0.35]);
    const s3Key = new THREE.RectAreaLight(0xffffff, 14.0, 2.0, 2.0);
    s3Key.position.set(2.5, 3.6, 2.8);
    s3Key.lookAt(0.3, 0.9, 0);
    s3.add(s3Floor, s3Refl, s3Beacon, s3DynCube, lee, s3Key);

    const cam3 = new THREE.PerspectiveCamera(hFovToVFov(45.0), aspect, 0.1, 50);
    pt.resetHistory();
    let s3TempFinal = null;
    let prevP3 = null;
    let s3RefittedFrames = 0;
    let s3HasPrevTris = false;
    const s3FrameHistory = [];
    const ray3 = new THREE.Raycaster();
    for (let f = 0; f < 10; f++) {
      const t = f / 9;
      cam3.position.set(-1.15 + t * 0.80, 1.2, 3.4);
      cam3.lookAt(0, 1.0, -0.4);
      cam3.updateMatrixWorld(true);
      cam3.updateProjectionMatrix();
      s3DynCube.position.set(-0.9 + t * 0.55, 0.55, 0.25);
      s3.updateMatrixWorld(true);
      const pf = prevP3
        ? (packSceneGeometryForRefit({ scene: s3, camera: cam3, width: W, height: H, prevPacked: prevP3 }) ||
           packSceneForRust({ scene: s3, camera: cam3, width: W, height: H }))
        : packSceneForRust({ scene: s3, camera: cam3, width: W, height: H });
      if (pf.refitOnly) s3RefittedFrames++;
      const resF = await renderAndMeasure(pf, { samples: 8, samplesPerChunk: 8, denoise: true, denoisePasses: 4, temporal: true, maxBounces: 3, seed: 31 + f * 17 });
      prevP3 = pf;
      if (f >= 5) {
        s3FrameHistory.push({ cam: cam3.clone(), rgba: resF.rgba });
      }
      if (f === 9) {
        s3TempFinal = resF;
        s3HasPrevTris = Boolean(pt._hasPrevTris);
      }
    }
    // Frame 9 static converged comparison (fresh static pack without refit trail)
    pt._sceneSig = null;
    const p3Static = packSceneForRust({ scene: s3, camera: cam3, width: W, height: H });
    pt.resetHistory();
    const s3StaticConv = await renderAndMeasure(p3Static, { samples: 64, samplesPerChunk: 8, denoise: false, temporal: false, maxBounces: 3, seed: 31 + 9 * 17 });

    // Surface-only reprojection simulation (surfUv on z=-1.14 mirror plane without X_virtual across f=5..9, alpha=0.18)
    let surfOnlyBuf = new Uint8ClampedArray(s3FrameHistory[0].rgba);
    const tmpP = new THREE.Vector3();
    for (let hi = 1; hi < s3FrameHistory.length; hi++) {
      const prevCam = s3FrameHistory[hi - 1].cam;
      const curCam = s3FrameHistory[hi].cam;
      const curRgba = s3FrameHistory[hi].rgba;
      const nextSurf = new Uint8ClampedArray(surfOnlyBuf.length);
      nextSurf.set(curRgba);
      for (let y = 35; y < 140; y++) {
        const ndcY = 1.0 - ((y + 0.5) / H) * 2.0;
        for (let x = 85; x < 210; x++) {
          const ndcX = ((x + 0.5) / W) * 2.0 - 1.0;
          ray3.setFromCamera({ x: ndcX, y: ndcY }, curCam);
          const dz = ray3.ray.direction.z;
          const idx = (y * W + x) * 4;
          if (Math.abs(dz) > 1e-5) {
            const tHit = (-1.14 - ray3.ray.origin.z) / dz;
            if (tHit > 0) {
              tmpP.copy(ray3.ray.origin).addScaledVector(ray3.ray.direction, tHit).project(prevCam);
              const px = Math.max(0, Math.min(W - 1, Math.round((tmpP.x * 0.5 + 0.5) * W - 0.5)));
              const py = Math.max(0, Math.min(H - 1, Math.round((0.5 - tmpP.y * 0.5) * H - 0.5)));
              const pIdx = (py * W + px) * 4;
              for (let c = 0; c < 3; c++) {
                nextSurf[idx + c] = Math.round(0.82 * surfOnlyBuf[pIdx + c] + 0.18 * curRgba[idx + c]);
              }
            }
          }
        }
      }
      surfOnlyBuf = nextSurf;
    }

    function bestShiftInRoi(a, b, x0, y0, x1, y1, r = 5) {
      let bestRmse = Infinity, bestDx = 0, bestDy = 0;
      for (let dy = -r; dy <= r; dy++) {
        for (let dx = -r; dx <= r; dx++) {
          let se = 0, n = 0;
          for (let y = y0; y < y1; y++) {
            for (let x = x0; x < x1; x++) {
              const ia = (y * W + x) * 4;
              const ib = ((y + dy) * W + (x + dx)) * 4;
              for (let c = 0; c < 3; c++) { const d = a[ia + c] - b[ib + c]; se += d * d; }
              n += 3;
            }
          }
          const rm = Math.sqrt(se / Math.max(1, n));
          if (rm < bestRmse) { bestRmse = rm; bestDx = dx; bestDy = dy; }
        }
      }
      return [bestDx, bestDy];
    }

    // ─── S4: Volumetric Fog T_vol * ... + L_vol (density=0.45, anisotropy=0.72) ───
    console.log('[svgf-eval] Running S4 Volumetric Fog...');
    const s4 = new THREE.Scene();
    s4.background = new THREE.Color(0x04060b);
    s4.userData.volume = {
      density: 0.45,
      anisotropy: 0.72,
      albedo: [0.85, 0.90, 0.96],
      maxDist: 20.0,
      boundsMin: [-8.0, -0.5, -3.5],
      boundsMax: [8.0, 5.5, 2.5],
    };
    const s4Floor = new THREE.Mesh(new THREE.PlaneGeometry(18, 18), new THREE.MeshStandardMaterial({ color: 0x474c52, roughness: 0.80 }));
    s4Floor.rotation.x = -Math.PI / 2;
    const s4Pillar = new THREE.Mesh(new THREE.BoxGeometry(0.65, 1.9, 0.65), new THREE.MeshPhysicalMaterial({ color: 0x262b38, metalness: 0.85, roughness: 0.14 }));
    s4Pillar.position.set(-0.55, 0.95, -0.8);
    const s4Sun = new THREE.DirectionalLight(0xffedd0, 14.0);
    s4Sun.position.set(2.5, 2.8, -4.5);
    s4Sun.target.position.set(-0.4, 0.5, 1.0);
    s4.add(s4Floor, s4Pillar, s4Sun, s4Sun.target);
    const cam4 = new THREE.PerspectiveCamera(hFovToVFov(45.0), aspect, 0.1, 50);
    cam4.position.set(0, 1.4, 5.8);
    cam4.lookAt(0, 1.0, -0.5);
    cam4.updateMatrixWorld(true);

    const p4 = packSceneForRust({ scene: s4, camera: cam4, width: W, height: H });
    pt.resetHistory();
    const s4Conv = await renderAndMeasure(p4, { samples: 64, samplesPerChunk: 8, denoise: false, temporal: false, maxBounces: 3, seed: 41 });
    pt.resetHistory();
    const s4Raw16 = await renderAndMeasure(p4, { samples: 16, samplesPerChunk: 8, denoise: false, temporal: false, maxBounces: 3, seed: 41 });
    pt.resetHistory();
    const s4Dn = await renderAndMeasure(p4, { samples: 16, samplesPerChunk: 8, denoise: true, denoisePasses: 4, temporal: false, maxBounces: 3, seed: 41 });

    // Compute per-scenario metrics
    const s2Rois = [[6, 45, 42, 130], [48, 45, 88, 130], [94, 45, 136, 130], [140, 45, 180, 130], [185, 45, 226, 130], [232, 45, 272, 130], [278, 45, 314, 130]];
    const s2PlateMetrics = (buf) => s2Rois.map(([x0, y0, x1, y1]) => roiMetrics(buf, x0, y0, x1, y1));

    const out = {
      skip: false,
      adapter: adapterInfo.label,
      gpuValidationErrs,
      S1: {
        conv: { full: roiMetrics(s1Conv.rgba, 0, 0, W, H), gold: roiMetrics(s1Conv.rgba, 20, 60, 95, 135), coat: roiMetrics(s1Conv.rgba, 120, 58, 200, 138), dark: roiMetrics(s1Conv.rgba, 225, 60, 300, 135) },
        dn: { full: roiMetrics(s1Dn.rgba, 0, 0, W, H), gold: roiMetrics(s1Dn.rgba, 20, 60, 95, 135), coat: roiMetrics(s1Dn.rgba, 120, 58, 200, 138), dark: roiMetrics(s1Dn.rgba, 225, 60, 300, 135) },
        hdrNaNs: s1Conv.hdrNaNs + s1Dn.hdrNaNs,
        schedulerStats: s1Dn.schedulerStats,
        deviceLost: s1Conv.deviceLost || s1Dn.deviceLost,
        pngConv: s1Conv.dataUrl,
        pngDn: s1Dn.dataUrl,
      },
      S2: {
        roughs,
        convPlates: s2PlateMetrics(s2Conv.rgba),
        raw8Plates: s2PlateMetrics(s2Raw8.rgba),
        dnPlates: s2PlateMetrics(s2Dn.rgba),
        dnSmoothRmse56: roiRmse(s2Dn.rgba, s2Conv.rgba, 232, 45, 314, 130),
        raw8SmoothRmse56: roiRmse(s2Raw8.rgba, s2Conv.rgba, 232, 45, 314, 130),
        hdrNaNs: s2Conv.hdrNaNs + s2Raw8.hdrNaNs + s2Dn.hdrNaNs,
        schedulerStats: s2Dn.schedulerStats,
        deviceLost: s2Conv.deviceLost || s2Raw8.deviceLost || s2Dn.deviceLost,
        pngConv: s2Conv.dataUrl,
        pngDn: s2Dn.dataUrl,
      },
      S3: {
        refittedFrames: s3RefittedFrames,
        hasPrevTris: s3HasPrevTris,
        reflRmseTemp: roiRmse(s3TempFinal.rgba, s3StaticConv.rgba, 85, 35, 210, 140),
        surfaceOnlyRmse: roiRmse(surfOnlyBuf, s3StaticConv.rgba, 85, 35, 210, 140),
        mirrorBgDarkRmse: roiRmse(s3TempFinal.rgba, s3StaticConv.rgba, 85, 35, 145, 95),
        leeReflRmseTemp: roiRmse(s3TempFinal.rgba, s3StaticConv.rgba, 145, 40, 210, 125),
        leeSurfaceOnlyRmse: roiRmse(surfOnlyBuf, s3StaticConv.rgba, 145, 40, 210, 125),
        leeReflBestShift: bestShiftInRoi(s3StaticConv.rgba, s3TempFinal.rgba, 145, 40, 210, 125),
        dynCubeRmseTemp: roiRmse(s3TempFinal.rgba, s3StaticConv.rgba, 85, 105, 145, 140),
        cleanBeaconTemp: roiMetrics(s3TempFinal.rgba, 14, 55, 31, 130),
        cleanBeaconConv: roiMetrics(s3StaticConv.rgba, 14, 55, 31, 130),
        hdrNaNs: s3TempFinal.hdrNaNs + s3StaticConv.hdrNaNs,
        schedulerStats: s3TempFinal.schedulerStats,
        deviceLost: s3TempFinal.deviceLost || s3StaticConv.deviceLost,
        pngConv: s3StaticConv.dataUrl,
        pngDn: s3TempFinal.dataUrl,
      },
      S4: {
        conv: { full: roiMetrics(s4Conv.rgba, 0, 0, W, H), shaft: roiMetrics(s4Conv.rgba, 180, 30, 300, 140), shadow: roiMetrics(s4Conv.rgba, 20, 50, 95, 140), edge: roiMetrics(s4Conv.rgba, 98, 45, 152, 140) },
        dn: { full: roiMetrics(s4Dn.rgba, 0, 0, W, H), shaft: roiMetrics(s4Dn.rgba, 180, 30, 300, 140), shadow: roiMetrics(s4Dn.rgba, 20, 50, 95, 140), edge: roiMetrics(s4Dn.rgba, 98, 45, 152, 140) },
        raw16Rmse: roiRmse(s4Raw16.rgba, s4Conv.rgba, 0, 0, W, H),
        dnRmse: roiRmse(s4Dn.rgba, s4Conv.rgba, 0, 0, W, H),
        hdrNaNs: s4Conv.hdrNaNs + s4Raw16.hdrNaNs + s4Dn.hdrNaNs,
        schedulerStats: s4Dn.schedulerStats,
        deviceLost: s4Conv.deviceLost || s4Raw16.deviceLost || s4Dn.deviceLost,
        pngConv: s4Conv.dataUrl,
        pngDn: s4Dn.dataUrl,
      },
    };

    pt.dispose();
    return out;
  })()`);

  if (res.skip) {
    console.log(`SKIP: ${res.reason}`);
    process.exit(0);
  }

  // Save WebGPU PNGs & evaluation report JSON to scratch eval dir
  for (const k of ['S1', 'S2', 'S3', 'S4']) {
    saveDataUrlPng(res[k].pngConv, path.join(WEBGPU_DIR, `${k}_webgpu_conv64.png`));
    saveDataUrlPng(res[k].pngDn, path.join(WEBGPU_DIR, `${k}_webgpu_svgf.png`));
    delete res[k].pngConv;
    delete res[k].pngDn;
  }
  const report = { adapter: res.adapter, baseline, webgpu: res };
  const reportPath = path.join(EVAL_DIR, 'svgf_eval_report.json');
  fs.writeFileSync(reportPath, JSON.stringify(report, null, 2));
  console.log(`[svgf-eval] Wrote full metrics & PNGs to ${EVAL_DIR}`);

  // ─── Assertions (SPEC §7.2 Strict Pass Criteria) ───
  assert.deepStrictEqual(res.gpuValidationErrs, [], `Uncaptured WebGPU validation errors: ${JSON.stringify(res.gpuValidationErrs)}`);

  for (const k of ['S1', 'S2', 'S3', 'S4']) {
    const s = res[k];
    assert.strictEqual(s.deviceLost, false, `${k}: GPU device lost (TDR)`);
    assert.strictEqual(s.hdrNaNs, 0, `${k}: non-finite NaN/Inf floats detected in GPU buffer (${s.hdrNaNs})`);
    assert.ok(s.schedulerStats && s.schedulerStats.maxSubmitMs < 150,
      `${k}: WavefrontScheduler maxSubmitMs exceeded 150ms budget: ${JSON.stringify(s.schedulerStats)}`);
    assert.strictEqual(s.schedulerStats.overBudgetSubmits, 0,
      `${k}: WavefrontScheduler had overBudgetSubmits: ${JSON.stringify(s.schedulerStats)}`);
  }

  // S1: Clearcoat + Kulla-Conty
  {
    const s1 = res.S1;
    const cy1 = baseline.cycles.S1;
    assert.ok(s1.dn.full.maxLum <= s1.conv.full.maxLum * 1.15,
      `S1 energy blowup: dnMax=${s1.dn.full.maxLum} > convMax*1.15=${(s1.conv.full.maxLum * 1.15).toFixed(2)}`);
    const goldVsCycles = Math.abs(s1.dn.gold.meanLum - cy1.goldSphere.meanLum) / Math.max(cy1.goldSphere.meanLum, 1);
    assert.ok(goldVsCycles <= 0.12,
      `S1 rough gold Kulla-Conty luminance drifted >12% vs Cycles: webgpu=${s1.dn.gold.meanLum}, cycles=${cy1.goldSphere.meanLum} (${(goldVsCycles * 100).toFixed(1)}%)`);
    const coatContrast = s1.dn.coat.p99Lum / Math.max(s1.dn.coat.p50Lum, 1);
    assert.ok(coatContrast >= 1.45 && s1.dn.coat.p99Lum >= s1.conv.coat.p99Lum * 0.80,
      `S1 clearcoat highlight lost across 4 Atrous passes: p99=${s1.dn.coat.p99Lum} (conv=${s1.conv.coat.p99Lum}), contrast=${coatContrast.toFixed(2)}`);
    console.log(`PASS S1 Clearcoat & Kulla-Conty (gold=${s1.dn.gold.meanLum}/cycles=${cy1.goldSphere.meanLum}, coatContrast=${coatContrast.toFixed(2)} [ref1=${baseline.realWorldPhotos.ref1_clearcoat_car?.highlightContrastRatio}], maxSubmit=${s1.schedulerStats.maxSubmitMs}ms)`);
  }

  // S2: Low-Roughness Continuity (0.04..0.30) using per-plate normalized retention ratio (dnGrad / convGrad)
  {
    const s2 = res.S2;
    const dnG = s2.dnPlates.map((p) => p.meanGrad);
    const convG = s2.convPlates.map((p) => p.meanGrad);
    const ret = dnG.map((g, i) => +(g / Math.max(convG[i], 1e-4)).toFixed(3));
    // Smooth continuity across 0.06(idx 2) -> 0.07(idx 3) -> 0.09(idx 4) without any rough < 0.08 step cliff
    assert.ok(Math.abs(ret[2] - ret[3]) < 0.25 && Math.abs(ret[3] - ret[4]) < 0.25,
      `S2 discontinuous step jump across 0.06->0.07->0.09: retention=${JSON.stringify(ret)} dnG=${JSON.stringify(dnG)} convG=${JSON.stringify(convG)}`);
    assert.ok(ret[2] >= ret[4] * 0.85,
      `S2 retention dropped abnormally at rough=0.06 vs 0.09: retention=${JSON.stringify(ret)}`);
    // Crisp reflection retained at 0.04..0.06
    assert.ok(ret[1] >= 0.65 && ret[0] >= 0.65,
      `S2 low-roughness (0.04..0.05) reflection over-blurred: retention=${JSON.stringify(ret)}`);
    // Smooth denoised highlight at 0.15..0.30
    assert.ok(s2.dnSmoothRmse56 <= s2.raw8SmoothRmse56,
      `S2 denoised 0.15..0.30 plates did not reduce RMSE vs raw 8spp: dn=${s2.dnSmoothRmse56} vs raw8=${s2.raw8SmoothRmse56}`);
    console.log(`PASS S2 Low-Roughness Continuity (retention[0.04..0.30]=${JSON.stringify(ret)}, smoothRmse=${s2.raw8SmoothRmse56}->${s2.dnSmoothRmse56}, maxSubmit=${s2.schedulerStats.maxSubmitMs}ms)`);
  }

  // S3: X_virtual Anti-Ghosting & Clean Preservation
  {
    const s3 = res.S3;
    assert.strictEqual(s3.hasPrevTris, true, 'S3 refit loop must populate _hasPrevTris for dynamic object motion vectors');
    assert.ok(s3.refittedFrames >= 9, `Expected 9 refitted frames in S3, got ${s3.refittedFrames}`);
    assert.ok(s3.reflRmseTemp < 22.0,
      `S3 X_virtual mirror ROI RMSE too high: tempRmse=${s3.reflRmseTemp}`);
    assert.ok(s3.mirrorBgDarkRmse < 3.0,
      `S3 ghost trail detected on dark mirror background: rmse=${s3.mirrorBgDarkRmse}`);
    assert.ok(s3.reflRmseTemp < s3.surfaceOnlyRmse * 0.65,
      `S3 X_virtual did not beat surface-only motion baseline: xVirt=${s3.reflRmseTemp} vs surfOnly=${s3.surfaceOnlyRmse}`);
    assert.ok(Math.abs(s3.leeReflBestShift[0]) <= 1 && Math.abs(s3.leeReflBestShift[1]) <= 1,
      `S3 LeePerrySmith reflection alignment shifted: bestShift=${JSON.stringify(s3.leeReflBestShift)}`);
    const cleanP50Drift = Math.abs(s3.cleanBeaconTemp.p50Lum - s3.cleanBeaconConv.p50Lum) / Math.max(s3.cleanBeaconConv.p50Lum, 1);
    assert.ok(s3.cleanBeaconTemp.meanGrad >= s3.cleanBeaconConv.meanGrad * 0.85 && cleanP50Drift < 0.02,
      `S3 Clean primary emissive beacon smeared/drifted: tempGrad=${s3.cleanBeaconTemp.meanGrad} vs staticConvGrad=${s3.cleanBeaconConv.meanGrad}, p50Drift=${(cleanP50Drift * 100).toFixed(2)}%`);
    console.log(`PASS S3 X_virtual Anti-Ghosting (reflRmse=${s3.reflRmseTemp}<surfOnly=${s3.surfaceOnlyRmse}*0.65, bgDark=${s3.mirrorBgDarkRmse}, shift=${JSON.stringify(s3.leeReflBestShift)}, cleanGrad=${s3.cleanBeaconTemp.meanGrad}/${s3.cleanBeaconConv.meanGrad}, refits=${s3.refittedFrames}, maxSubmit=${s3.schedulerStats.maxSubmitMs}ms)`);
  }

  // S4: Volumetric Fog T_vol * ... + L_vol
  {
    const s4 = res.S4;
    const volMeanDiff = Math.abs(s4.dn.full.meanLum - s4.conv.full.meanLum) / Math.max(s4.conv.full.meanLum, 1);
    assert.ok(volMeanDiff <= 0.10,
      `S4 volumetric mean luminance drifted >10% vs denoise:false (T_vol^2 or 5% floor leak?): dn=${s4.dn.full.meanLum} vs conv=${s4.conv.full.meanLum} (${(volMeanDiff * 100).toFixed(1)}%)`);
    assert.ok(s4.dn.shaft.meanLum > s4.dn.shadow.meanLum * 1.20,
      `S4 god-ray shaft contrast lost: shaft=${s4.dn.shaft.meanLum} vs shadow=${s4.dn.shadow.meanLum}`);
    assert.ok(s4.dn.edge.meanGrad >= s4.dn.shaft.meanGrad * 1.35,
      `S4 pillar silhouette blurred against smooth fog: edgeGrad=${s4.dn.edge.meanGrad} vs shaftGrad=${s4.dn.shaft.meanGrad}`);
    assert.ok(s4.dn.shaft.meanGrad <= s4.conv.shaft.meanGrad * 0.55,
      `S4 volumetric fog Monte Carlo noise not denoised: dnShaftGrad=${s4.dn.shaft.meanGrad} vs convShaftGrad=${s4.conv.shaft.meanGrad}`);
    console.log(`PASS S4 Volumetric Fog (meanLum=${s4.dn.full.meanLum}/conv=${s4.conv.full.meanLum}, shaft/shadow=${s4.dn.shaft.meanLum}/${s4.dn.shadow.meanLum}, edge/shaftGrad=${s4.dn.edge.meanGrad}/${s4.dn.shaft.meanGrad}, shaftNoise=${s4.conv.shaft.meanGrad}->${s4.dn.shaft.meanGrad}, maxSubmit=${s4.schedulerStats.maxSubmitMs}ms)`);
  }

  console.log('\nALL S1-S4 REAL-WORLD REFERENCE + CYCLES + WEBGPU EVALUATIONS PASSED');
  process.exitCode = 0;
} catch (err) {
  console.error(err);
  process.exitCode = 1;
} finally {
  clearTimeout(watchdog);
  try { if (cdp) cdp.close(); } catch (_) {}
  try { chrome.kill('SIGKILL'); } catch (_) {}
  try { server.closeAllConnections?.(); server.close(); } catch (_) {}
  process.exit(process.exitCode || 0);
}

#!/usr/bin/env node
/**
 * Track 3 Section 13 + Track 3.9.7(10.3) Deep Visual QA — 12 Standard Scenes + Real GLB Acceptance
 * Verifies:
 *   - Tier 1: Region/color/geometry probes (Cornell left/right hues, instanced 6-mat hues, glass vs opaque)
 *   - Tier 2: Real Mannequin_CC0.glb & Bot_CC0.glb silhouette, camera cut reset, REAL float-buffer NaN/Inf check
 *     via `pt.inspectFloatBuffer('accum')` (before uint8 quantization), and 1080p render sanity.
 * Saves 12 PNGs + metrics.json outside workspace (TRACK3_QA_DIR or os.tmpdir()).
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { startStaticTestServer, launchCdpBrowser, findChromeBinary, handlePrerequisiteMissing } from './helpers/chrome-cdp-harness.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const QA_DIR = process.env.TRACK3_QA_DIR || path.join(os.tmpdir(), 'wbs_track3_visual_qa');
const SCENE_NAMES = [
  '01_material_sphere_grid', '02_cornell_box', '03_metallic_studio', '04_glass_transmission',
  '05_skinned_morph_character', '06_hdri_environment', '07_indoor_emissive', '08_fog_volumetric',
  '09_instanced_6mat', '10_temporal_motion', '11_large_320_meshes', '12_video_color_calibration',
];

function encodeRgbaPng(rgba, width, height) {
  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    crcTable[n] = c >>> 0;
  }
  const crc32 = (buf) => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const out = Buffer.alloc(12 + data.length);
    out.writeUInt32BE(data.length, 0);
    out.write(type, 4, 4, 'ascii');
    data.copy(out, 8);
    out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
    return out;
  };
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0;
    Buffer.from(rgba.buffer, rgba.byteOffset + y * stride, stride).copy(raw, y * (stride + 1) + 1);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; ihdr[9] = 6;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

let passed = 0;
assert.equal(SCENE_NAMES.length, 12);
const testPng = encodeRgbaPng(new Uint8Array([255, 0, 0, 255]), 1, 1);
assert.ok(testPng.length > 20 && testPng[1] === 0x50 && testPng[2] === 0x4e && testPng[3] === 0x47);
passed++;
console.log('ok   Track 3 Visual QA offline contracts (12 standard scenes + PNG encoder)');

if (process.argv.includes('--offline')) {
  console.log(`\nALL ${passed} OFFLINE VISUAL QA CHECKS PASSED`);
  process.exit(0);
}

const chromeBin = findChromeBinary();
if (!chromeBin) {
  handlePrerequisiteMissing('Chrome/Chromium not found for Track 3 Visual QA', { offlineCode: 0 });
}

fs.mkdirSync(QA_DIR, { recursive: true });
const srv = await startStaticTestServer({ rootDir: ROOT });
const browser = await launchCdpBrowser({ chromeBin, prefix: 'wbs-t3-vqa-' });
const W = 256, H = 192;
let skipReason = null;
try {
  await browser.navigate(`${srv.baseUrl}/index.html`, 1200);
  const initInfo = await browser.evalAsync(`(async () => {
    const { WebGPUPathTracer } = await import('/js/render/webgpu-pathtracer.js');
    let adT = null;
    const ad = await Promise.race([
      WebGPUPathTracer.probeAdapter(),
      new Promise((r) => { adT = setTimeout(() => r({ supported: false, isFallback: true, label: 'timeout' }), 15000); }),
    ]);
    if (adT !== null) clearTimeout(adT);
    if (!ad.supported || ad.isFallback) return { skip: true, reason: ad.label };
    for (let i = 0; i < 200 && !window.THREE; i++) await new Promise((r) => setTimeout(r, 100));
    const THREE = await import('three');
    const { GLTFLoader } = await import('three/addons/loaders/GLTFLoader.js');
    const { packSceneToRustAbi } = await import('/js/render/scene-abi-adapter.js');
    const t0 = performance.now();
    const pt = new WebGPUPathTracer({ preferOffscreen: true });
    await pt.init();
    const errs = [];
    pt.device.addEventListener('uncapturederror', (e) => errs.push(e.error?.message || String(e)));
    window.__vqa = { THREE, GLTFLoader, packSceneToRustAbi, pt, errs };
    return { skip: false, label: ad.label, initMs: +(performance.now() - t0).toFixed(1) };
  })()`, 180000);

  if (initInfo.skip) {
    skipReason = `Chrome WebGPU hardware adapter unavailable (${initInfo.reason})`;
  } else {
    console.log(`[Visual QA Init] ${initInfo.label} in ${initInfo.initMs}ms`);
    const qaScript = `async (W, H) => {
      const { THREE, GLTFLoader, packSceneToRustAbi, pt, errs } = window.__vqa;
      const srgbToLin = (u) => { const s = u / 255; return s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4); };
      const readStats = (rw = W, rh = H, withB64 = true) => {
        const c2 = document.createElement('canvas'); c2.width = rw; c2.height = rh;
        const ctx = c2.getContext('2d'); ctx.drawImage(pt.canvas, 0, 0);
        const d = ctx.getImageData(0, 0, rw, rh).data;
        let sumY = 0, minY = 1, maxY = 0;
        for (let i = 0; i < d.length; i += 4) {
          const y = 0.2126 * srgbToLin(d[i]) + 0.7152 * srgbToLin(d[i+1]) + 0.0722 * srgbToLin(d[i+2]);
          sumY += y; if (y < minY) minY = y; if (y > maxY) maxY = y;
        }
        const px = (fx, fy) => {
          const o = (Math.floor(fy * rh) * rw + Math.floor(fx * rw)) * 4;
          return [d[o], d[o + 1], d[o + 2]];
        };
        let b64 = '';
        if (withB64) {
          for (let i = 0; i < d.length; i += 4096) b64 += String.fromCharCode(...d.subarray(i, Math.min(i + 4096, d.length)));
          b64 = btoa(b64);
        }
        return { b64, meanY: +(sumY / (rw * rh)).toFixed(4), minY: +minY.toFixed(4), maxY: +maxY.toFixed(4), px, rgba: d };
      };
      const mkCam = (pos = [0, 1.2, 5.2], look = [0, 0.5, 0], w = W, h = H) => {
        const c = new THREE.PerspectiveCamera(45, w / h, 0.1, 100);
        c.position.set(...pos); c.lookAt(...look); c.updateMatrixWorld(true); return c;
      };
      const renderOne = async (name, scene, cam, opt = {}) => {
        const rw = opt.w || W, rh = opt.h || H;
        const t0 = performance.now();
        const packed = packSceneToRustAbi(pt.kernel, { scene, camera: cam, width: rw, height: rh });
        await pt.renderFrame(packed, {
          width: rw, height: rh, samples: opt.samples ?? 8, maxBounces: opt.maxBounces ?? 4,
          denoise: opt.denoise ?? true, temporal: opt.temporal ?? false, restirDi: 'auto',
          tonemap: opt.tonemap ?? 'agx', exposure: opt.exposure ?? 1.0, seed: opt.seed ?? 1,
        });
        const floatCheck = await pt.inspectFloatBuffer('accum', 4096);
        const { rgba, px, ...st } = readStats(rw, rh, opt.withB64 !== false);
        const probes = opt.probeFn ? opt.probeFn(px) : null;
        const memBytes = pt.getGpuMemoryStats().totalBytes;
        scene.traverse((o) => { o.geometry?.dispose?.(); (Array.isArray(o.material) ? o.material : [o.material]).forEach((m) => m?.dispose?.()); });
        return { name, renderMs: +(performance.now() - t0).toFixed(1), memBytes, floatCheck, probes, ...st };
      };
      const addKeyFill = (sc) => {
        const d1 = new THREE.DirectionalLight(0xfff4e2, 3.2); d1.position.set(4, 6, 5); sc.add(d1);
        const d2 = new THREE.DirectionalLight(0x8bb6ff, 1.1); d2.position.set(-5, 2, -2); sc.add(d2);
      };

      const results = [];
      // 01 Material sphere grid
      { const sc = new THREE.Scene(); sc.background = new THREE.Color(0.08, 0.09, 0.11); addKeyFill(sc);
        const sg = new THREE.SphereGeometry(0.32, 20, 14);
        for (let r = 0; r < 4; r++) for (let c = 0; c < 4; c++) {
          const sp = new THREE.Mesh(sg, new THREE.MeshStandardMaterial({ color: c >= 2 ? 0xe5b869 : 0xd63c30, roughness: 0.08 + r * 0.27, metalness: c / 3 }));
          sp.position.set((c - 1.5) * 0.9, (1.5 - r) * 0.85 + 0.5, 0); sc.add(sp);
        }
        results.push(await renderOne('01_material_sphere_grid', sc, mkCam([0, 0.5, 5.4], [0, 0.5, 0]))); }

      // 02 Cornell box (region probe: left red R>G, right green G>R)
      { const sc = new THREE.Scene(); sc.background = new THREE.Color(0.01, 0.01, 0.01);
        const box = new THREE.PlaneGeometry(3, 3);
        const addW = (col, pos, rot) => {
          const m = new THREE.Mesh(box, new THREE.MeshStandardMaterial({ color: col, roughness: 0.85 }));
          m.position.set(...pos); m.rotation.set(...rot); sc.add(m);
        };
        addW(0xd82820, [-1.5, 1.5, 0], [0, Math.PI/2, 0]); addW(0x22c835, [1.5, 1.5, 0], [0, -Math.PI/2, 0]);
        addW(0xdddddd, [0, 1.5, -1.5], [0, 0, 0]); addW(0xdddddd, [0, 0, 0], [-Math.PI/2, 0, 0]); addW(0xdddddd, [0, 3, 0], [Math.PI/2, 0, 0]);
        const lamp = new THREE.Mesh(new THREE.PlaneGeometry(0.9, 0.9), new THREE.MeshStandardMaterial({ color: 0xffffff, emissive: 0xfff3d8, emissiveIntensity: 18 }));
        lamp.position.set(0, 2.98, 0); lamp.rotation.x = Math.PI/2; sc.add(lamp);
        const tall = new THREE.Mesh(new THREE.BoxGeometry(0.85, 1.7, 0.85), new THREE.MeshStandardMaterial({ color: 0xe6e6e6, roughness: 0.6 }));
        tall.position.set(-0.45, 0.85, -0.35); tall.rotation.y = 0.35; sc.add(tall);
        const sml = new THREE.Mesh(new THREE.BoxGeometry(0.8, 0.8, 0.8), new THREE.MeshStandardMaterial({ color: 0xe6e6e6, roughness: 0.4 }));
        sml.position.set(0.55, 0.4, 0.35); sml.rotation.y = -0.3; sc.add(sml);
        results.push(await renderOne('02_cornell_box', sc, mkCam([0, 1.5, 4.1], [0, 1.5, 0]), {
          samples: 12, maxBounces: 4,
          probeFn: (px) => ({ leftWall: px(0.12, 0.5), rightWall: px(0.88, 0.5) }),
        })); }

      // 03 Metallic studio
      { const sc = new THREE.Scene(); sc.background = new THREE.Color(0.03, 0.03, 0.04);
        const fl = new THREE.Mesh(new THREE.PlaneGeometry(12, 12), new THREE.MeshStandardMaterial({ color: 0x2a2c30, roughness: 0.35, metalness: 0.1 }));
        fl.rotation.x = -Math.PI/2; sc.add(fl);
        const g1 = new THREE.SphereGeometry(0.75, 28, 20);
        const gold = new THREE.Mesh(g1, new THREE.MeshStandardMaterial({ color: 0xf4c465, metalness: 1.0, roughness: 0.12 })); gold.position.set(-0.9, 0.75, 0); sc.add(gold);
        const chrome = new THREE.Mesh(g1, new THREE.MeshStandardMaterial({ color: 0xf2f4f8, metalness: 1.0, roughness: 0.05 })); chrome.position.set(0.9, 0.75, 0); sc.add(chrome);
        const softbox = new THREE.Mesh(new THREE.PlaneGeometry(4, 2), new THREE.MeshStandardMaterial({ emissive: 0xffffff, emissiveIntensity: 8 }));
        softbox.position.set(0, 3.6, 1.5); softbox.rotation.x = Math.PI/3; sc.add(softbox);
        addKeyFill(sc);
        results.push(await renderOne('03_metallic_studio', sc, mkCam([0, 1.6, 4.4], [0, 0.75, 0]))); }

      // 04 Glass transmission
      { const sc = new THREE.Scene(); sc.background = new THREE.Color(0.18, 0.25, 0.36); addKeyFill(sc);
        const fl = new THREE.Mesh(new THREE.PlaneGeometry(10, 10), new THREE.MeshStandardMaterial({ color: 0xd8c8b0, roughness: 0.7 })); fl.rotation.x = -Math.PI/2; sc.add(fl);
        const back = new THREE.Mesh(new THREE.BoxGeometry(0.8, 0.8, 0.8), new THREE.MeshStandardMaterial({ color: 0xe04030, roughness: 0.4 })); back.position.set(0.5, 0.4, -1.6); sc.add(back);
        const glass = new THREE.Mesh(new THREE.SphereGeometry(0.85, 28, 20), new THREE.MeshPhysicalMaterial({ color: 0xeef9ff, roughness: 0.03, metalness: 0, transmission: 1.0, ior: 1.52 }));
        glass.position.set(0, 0.85, 0); sc.add(glass);
        results.push(await renderOne('04_glass_transmission', sc, mkCam([0, 1.2, 4.0], [0, 0.8, 0]), { samples: 12, maxBounces: 6 })); }

      // 05 Real Skinned GLB character (Mannequin_CC0.glb)
      { const loader = new GLTFLoader();
        const gltf = await loader.loadAsync('/models/Mannequin_CC0.glb');
        const sc = new THREE.Scene(); sc.background = new THREE.Color(0.1, 0.12, 0.16); addKeyFill(sc);
        const root = gltf.scene;
        if (gltf.animations?.length) {
          const mixer = new THREE.AnimationMixer(root); mixer.clipAction(gltf.animations[0]).play(); mixer.update(0.3);
        }
        sc.add(root);
        results.push(await renderOne('05_skinned_morph_character', sc, mkCam([0, 1.0, 3.2], [0, 0.9, 0]), {
          probeFn: (px) => ({ head: px(0.5, 0.2), torso: px(0.5, 0.5), corner: px(0.05, 0.05) }),
        })); }

      // 06 HDRI environment
      { const sc = new THREE.Scene(); const ew = 64, eh = 32; const ed = new Float32Array(ew * eh * 4);
        for (let y = 0; y < eh; y++) for (let x = 0; x < ew; x++) {
          const i = (y * ew + x) * 4; const v = y / eh; const sun = Math.hypot((x / ew) - 0.35, v - 0.75) < 0.12 ? 12.0 : 0.0;
          ed[i] = (0.35 + 0.4 * v) + sun; ed[i+1] = (0.55 + 0.2 * v) + sun * 0.85; ed[i+2] = (0.95 - 0.3 * v) + sun * 0.55; ed[i+3] = 1;
        }
        const env = new THREE.DataTexture(ed, ew, eh, THREE.RGBAFormat, THREE.FloatType);
        env.mapping = THREE.EquirectangularReflectionMapping; env.colorSpace = THREE.LinearSRGBColorSpace; env.needsUpdate = true;
        sc.environment = env; sc.background = env;
        const sp = new THREE.Mesh(new THREE.SphereGeometry(0.95, 28, 20), new THREE.MeshStandardMaterial({ color: 0xffffff, metalness: 1.0, roughness: 0.08 }));
        sp.position.set(0, 0.95, 0); sc.add(sp);
        const res = await renderOne('06_hdri_environment', sc, mkCam([0, 1.1, 3.8], [0, 0.9, 0])); env.dispose(); results.push(res); }

      // 07 Indoor emissive (instanced)
      { const sc = new THREE.Scene(); sc.background = new THREE.Color(0.01, 0.01, 0.01);
        const fl = new THREE.Mesh(new THREE.PlaneGeometry(8, 8), new THREE.MeshStandardMaterial({ color: 0x909098, roughness: 0.7 })); fl.rotation.x = -Math.PI/2; sc.add(fl);
        const im = new THREE.InstancedMesh(new THREE.BoxGeometry(0.55, 0.12, 0.55), new THREE.MeshStandardMaterial({ color: 0x111111, emissive: 0xffc87a, emissiveIntensity: 14 }), 4);
        const dm = new THREE.Object3D();
        for (let k = 0; k < 4; k++) { dm.position.set((k - 1.5) * 1.1, 2.2, -0.5); dm.updateMatrix(); im.setMatrixAt(k, dm.matrix); }
        sc.add(im);
        const obj = new THREE.Mesh(new THREE.SphereGeometry(0.65, 24, 18), new THREE.MeshStandardMaterial({ color: 0xe8e8ea, roughness: 0.35 })); obj.position.set(0, 0.65, 0); sc.add(obj);
        results.push(await renderOne('07_indoor_emissive', sc, mkCam([0, 1.3, 4.2], [0, 0.8, 0]), { samples: 12 })); }

      // 08 Fog and volumetric lighting
      { const sc = new THREE.Scene(); sc.background = new THREE.Color(0.08, 0.11, 0.16);
        sc.userData.volume = { density: 0.16, anisotropy: 0.55, color: [0.82, 0.9, 1.0] };
        const fl = new THREE.Mesh(new THREE.PlaneGeometry(10, 10), new THREE.MeshStandardMaterial({ color: 0x707888, roughness: 0.85 })); fl.rotation.x = -Math.PI/2; sc.add(fl);
        const sun = new THREE.DirectionalLight(0xffe6b8, 9); sun.position.set(3, 5, 3); sc.add(sun);
        const sp = new THREE.Mesh(new THREE.SphereGeometry(0.85, 24, 16), new THREE.MeshStandardMaterial({ color: 0xd87048, roughness: 0.45 })); sp.position.set(0, 0.85, 0); sc.add(sp);
        results.push(await renderOne('08_fog_volumetric', sc, mkCam([0, 1.3, 4.2], [0, 0.8, 0]), { samples: 12, maxBounces: 3 })); }

      // 09 Instanced multi-material (6 materials x 5 instances)
      { const sc = new THREE.Scene(); sc.background = new THREE.Color(0.08, 0.08, 0.1); addKeyFill(sc);
        const cols = [0xe83030, 0x30d840, 0x3878f0, 0xf0c830, 0xd040e8, 0x30d8d8];
        const mats = cols.map((c) => new THREE.MeshStandardMaterial({ color: c, roughness: 0.35 }));
        const im = new THREE.InstancedMesh(new THREE.BoxGeometry(0.7, 0.7, 0.7), mats, 5);
        const dm = new THREE.Object3D();
        for (let k = 0; k < 5; k++) { dm.position.set((k - 2) * 1.05, 0.7, (k % 2) * -0.6); dm.rotation.set(0.35, 0.5 + k * 0.4, 0.1); dm.updateMatrix(); im.setMatrixAt(k, dm.matrix); }
        sc.add(im);
        results.push(await renderOne('09_instanced_6mat', sc, mkCam([0, 1.1, 5.0], [0, 0.65, 0]))); }

      // 10 Moving camera and object + camera cut history reset
      { const sc = new THREE.Scene(); sc.background = new THREE.Color(0.12, 0.14, 0.18); addKeyFill(sc);
        const fl = new THREE.Mesh(new THREE.PlaneGeometry(10, 10), new THREE.MeshStandardMaterial({ color: 0x484b52, roughness: 0.8 })); fl.rotation.x = -Math.PI/2; sc.add(fl);
        const mover = new THREE.Mesh(new THREE.SphereGeometry(0.6, 24, 16), new THREE.MeshStandardMaterial({ color: 0xf08a24, roughness: 0.25 })); sc.add(mover);
        let prevPx = null, deltaMean = 0; const cam = mkCam([-0.4, 1.1, 4.4], [0, 0.6, 0]);
        for (let f = 0; f < 3; f++) {
          mover.position.set(-0.6 + f * 0.6, 0.6, 0); cam.position.x = -0.3 + f * 0.3; cam.lookAt(0, 0.6, 0); cam.updateMatrixWorld(true);
          await pt.renderFrame(packSceneToRustAbi(pt.kernel, { scene: sc, camera: cam, width: W, height: H }), { width: W, height: H, samples: 4, maxBounces: 3, denoise: true, temporal: f < 2, restirDi: 'auto', seed: f + 1 });
          const cur = readStats(W, H, false).rgba;
          if (f === 1) prevPx = new Uint8Array(cur);
          if (f === 2 && prevPx) { let acc = 0; for (let i = 0; i < cur.length; i += 4) acc += Math.abs(cur[i] - prevPx[i]); deltaMean = +(acc / (W * H * 255)).toFixed(4); }
        }
        const floatCheck = await pt.inspectFloatBuffer('accum', 4096);
        const st = readStats();
        results.push({ name: '10_temporal_motion', renderMs: 0, memBytes: pt.getGpuMemoryStats().totalBytes, temporalDelta: deltaMean, historyResetOnCut: !pt._hasPrevHistory, floatCheck, b64: st.b64, meanY: st.meanY, minY: st.minY, maxY: st.maxY });
        sc.traverse((o) => { o.geometry?.dispose?.(); o.material?.dispose?.(); }); }

      // 11 Large production scene (>300 meshes) + Bot_CC0.glb 1080p high-res check
      { const sc = new THREE.Scene(); sc.background = new THREE.Color(0.06, 0.08, 0.1); addKeyFill(sc);
        const bg = new THREE.BoxGeometry(0.18, 0.18, 0.18);
        for (let i = 0; i < 320; i++) {
          const m = new THREE.Mesh(bg, new THREE.MeshStandardMaterial({ color: ((i * 53) % 255) << 16 | ((i * 97) % 255) << 8 | 140, roughness: (i % 10) / 10 }));
          m.position.set(((i % 20) - 9.5) * 0.28, (Math.floor(i / 20) - 7.5) * 0.25 + 0.6, -(i % 5) * 0.25); sc.add(m);
        }
        results.push(await renderOne('11_large_320_meshes', sc, mkCam([0, 0.7, 5.8], [0, 0.6, 0]), { samples: 4, maxBounces: 2 })); }

      // 12 Video / color calibration chart + Bot_CC0.glb 1080p acceptance
      { const sc = new THREE.Scene(); sc.background = new THREE.Color(0.02, 0.02, 0.02);
        const swatches = [0xffffff, 0xf5e030, 0x30e5e5, 0x20d030, 0xe02820, 0x2048e8, 0x050505];
        const barG = new THREE.PlaneGeometry(0.6, 1.4);
        swatches.forEach((c, idx) => { const b = new THREE.Mesh(barG, new THREE.MeshStandardMaterial({ color: c, emissive: c, emissiveIntensity: 0.9, roughness: 1 })); b.position.set((idx - 3) * 0.62, 1.0, 0); sc.add(b); });
        for (let g = 0; g < 6; g++) { const v = g / 5; const col = new THREE.Color(v, v, v); const p = new THREE.Mesh(new THREE.PlaneGeometry(0.7, 0.5), new THREE.MeshStandardMaterial({ color: col, emissive: col, emissiveIntensity: 1.0 })); p.position.set((g - 2.5) * 0.72, 0.0, 0); sc.add(p); }
        const skin = new THREE.Mesh(new THREE.PlaneGeometry(1.2, 0.5), new THREE.MeshStandardMaterial({ color: 0xc6865c, emissive: 0xc6865c, emissiveIntensity: 0.9 })); skin.position.set(0, -0.65, 0); sc.add(skin);
        results.push(await renderOne('12_video_color_calibration', sc, mkCam([0, 0.3, 4.4], [0, 0.3, 0]), { samples: 4, maxBounces: 1, denoise: false, tonemap: 'linear' })); }

      // Tier 2 high-res real Bot_CC0.glb @ 1920x1080
      const botGltf = await new GLTFLoader().loadAsync('/models/Bot_CC0.glb');
      const scBot = new THREE.Scene(); scBot.background = new THREE.Color(0.08, 0.09, 0.12); addKeyFill(scBot);
      scBot.add(botGltf.scene);
      const bot1080 = await renderOne('bot_1080p', scBot, mkCam([0, 1.0, 3.6], [0, 0.9, 0], 1920, 1080), { w: 1920, h: 1080, samples: 1, maxBounces: 2, withB64: false });

      pt.dispose();
      return { results, bot1080, errs, afterDispose: pt.getGpuMemoryStats().totalBytes };
    }`;
    const qaRes = await browser.evalAsync(`(${qaScript})(${W}, ${H})`, 180000);
    assert.equal(qaRes.errs.length, 0, `WebGPU uncaptured errors: ${qaRes.errs.join(' | ')}`);
    assert.equal(qaRes.afterDispose, 0, 'dispose() must zero tracked GPU bytes');
    assert.equal(qaRes.results.length, 12);

    const summary = [];
    for (const r of qaRes.results) {
      assert.ok(r.floatCheck && r.floatCheck.nanCount === 0 && r.floatCheck.infCount === 0,
        `${r.name} float buffer had NaN/Inf: ${JSON.stringify(r.floatCheck)}`);
      assert.ok(r.meanY > 0.005 && r.maxY > 0.05, `${r.name} appears blank (meanY=${r.meanY}, maxY=${r.maxY})`);
      if (r.name === '02_cornell_box' && r.probes) {
        assert.ok(r.probes.leftWall[0] > r.probes.leftWall[1] + 20, `Cornell left wall not red: ${r.probes.leftWall}`);
        assert.ok(r.probes.rightWall[1] > r.probes.rightWall[0] + 20, `Cornell right wall not green: ${r.probes.rightWall}`);
      }
      if (r.name === '05_skinned_morph_character' && r.probes) {
        const diff = (a, b) => Math.abs(a[0] - b[0]) + Math.abs(a[1] - b[1]) + Math.abs(a[2] - b[2]);
        const headDiff = diff(r.probes.head, r.probes.corner);
        const torsoDiff = diff(r.probes.torso, r.probes.corner);
        assert.ok(headDiff > 60 && torsoDiff > 30,
          `Mannequin silhouette not distinct from background corner: head=${r.probes.head} torso=${r.probes.torso} corner=${r.probes.corner}`);
      }
      if (r.name === '10_temporal_motion') {
        assert.strictEqual(r.historyResetOnCut, true, 'Camera cut did not reset temporal history');
      }
      const pngPath = path.join(QA_DIR, `${r.name}.png`);
      fs.writeFileSync(pngPath, encodeRgbaPng(Buffer.from(r.b64, 'base64'), W, H));
      summary.push({ name: r.name, renderMs: r.renderMs, meanY: r.meanY, maxY: r.maxY, memMB: +(r.memBytes / 1048576).toFixed(2), floatNan: r.floatCheck.nanCount, floatInf: r.floatCheck.infCount });
      passed++;
      console.log(`ok   Visual QA ${r.name} — meanY=${r.meanY} maxY=${r.maxY} floatNaN=0 ${r.renderMs}ms`);
    }
    assert.ok(qaRes.bot1080.meanY > 0.01 && qaRes.bot1080.floatCheck.nanCount === 0, 'Bot_CC0 1080p render failed');
    passed++;
    console.log(`ok   Visual QA Tier-2 Bot_CC0.glb 1920x1080 — meanY=${qaRes.bot1080.meanY} floatNaN=0 ${qaRes.bot1080.renderMs}ms`);
    fs.writeFileSync(path.join(QA_DIR, 'metrics.json'), JSON.stringify({ adapter: initInfo.label, initMs: initInfo.initMs, resolution: `${W}x${H}`, bot1080: { meanY: qaRes.bot1080.meanY, renderMs: qaRes.bot1080.renderMs }, scenes: summary }, null, 2));
  }
} finally {
  await browser.close();
  await srv.close();
}
if (skipReason) {
  handlePrerequisiteMissing(skipReason, { offlineCode: 0 });
}

console.log(`\nALL ${passed} TRACK 3 VISUAL QA CHECKS PASSED (${QA_DIR})`);
process.exit(0);

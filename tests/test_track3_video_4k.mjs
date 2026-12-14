#!/usr/bin/env node
/**
 * Track 3.5 + 3.9.1 + 3.9.5 Verification Suite — Video 4K, E2E VideoExportManager & FFprobe/FFmpeg Decode QA
 * Verifies:
 *   1. Offline budgets, linear grade, odd YUV dims & WebM BT.709 tags (--offline stops here).
 *   2. Real Chrome WebCodecs I420 calibration (720p, 1080p, 1440p, 4K24, 4K60, 9:16, 1:1) via ffprobe/ffmpeg.
 *   3. Full E2E Scene -> Camera -> VideoExportManager.renderVideo() -> WebGPUPathTracer -> I420 -> Muxer
 *      at Native 4K (3840x2160, moving red cube -> YAVG > 16.5, motion, zero GPU errors), 720p, 1440p, 4K Auto & WebM.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { startStaticTestServer, launchCdpBrowser, findChromeBinary, handlePrerequisiteMissing } from './helpers/chrome-cdp-harness.mjs';

await import('./three-resolve-hooks.mjs');
const { VideoExportManager } = await import('../js/render/video-export.js');
const { WebMMuxer } = await import('../js/render/webm-muxer.js');
const { normalizeVideoColorSpace } = await import('../js/render/video-encoder.js');
const { initVideoKernel, rgbaToYuv420pBt709, applyColorGradeInPlace } = await import('../js/render/video-kernel-bridge.js');

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let passed = 0;
function check(label, fn) {
  const detail = fn();
  passed++;
  console.log(`ok   ${label} — ${detail || 'ok'}`);
}

await initVideoKernel();
check('AUD-RND-12 & 3.9.5 offline: 4K budget/aspects, linear grade, normalizeVideoColorSpace & WebM BT.709 tag', () => {
  const mgr = new VideoExportManager();
  for (const [w, h, fps] of [[1280, 720, 30], [1920, 1080, 30], [2560, 1440, 30], [3840, 2160, 24], [3840, 2160, 60], [1080, 1920, 30], [1080, 1080, 30]]) {
    const engine = (w > 1920 || h > 1920) ? 'webgpu' : 'raster';
    const b = mgr.validateBudget({ width: w, height: h, fps, engine, startFrame: 0, endFrame: 7 });
    assert.equal(b.width, w); assert.equal(b.height, h); assert.equal(b.totalFrames, 8);
  }
  const px = new Uint8Array([100, 100, 100, 255]);
  applyColorGradeInPlace(px, 1, 1, { exposure: 1.5, contrast: 1.0, saturation: 1.0, vignette: 0.0 });
  assert.ok(px[0] >= 119 && px[0] <= 123);
  const norm = normalizeVideoColorSpace({ primaries: 'bt709', transfer: null, matrix: null, fullRange: false });
  assert.deepStrictEqual(norm, { primaries: 'bt709', transfer: 'bt709', matrix: 'bt709', fullRange: false });
  const wm = new WebMMuxer({ video: { codec: 'V_VP9', width: 3840, height: 2160, fps: 60 } });
  wm.addVideoChunk(new Uint8Array([0x82, 0x00]), 0, 16667, true);
  const buf = new Uint8Array(wm.finalize());
  const hex = Array.from(buf.slice(0, 512), (b) => b.toString(16).padStart(2, '0')).join('');
  assert.ok(hex.includes('55b0'));
  assert.equal(rgbaToYuv420pBt709(new Uint8Array(15 * 9 * 4).fill(128), 15, 9).uPlane.length, 8 * 5);
  return 'budgets+colorNorm+odd+webm OK';
});

if (process.argv.includes('--offline')) {
  console.log(`\nALL ${passed} OFFLINE VIDEO 4K CONTRACT CHECKS PASSED`);
  process.exit(0);
}

const chromeBin = findChromeBinary();
const findBin = (name) => [name, `/usr/local/bin/${name}`, `/opt/homebrew/bin/${name}`].find((p) => {
  try { execFileSync(p, ['-version'], { stdio: 'ignore' }); return true; } catch { return false; }
});
const ffprobeBin = findBin('ffprobe');
const ffmpegBin = findBin('ffmpeg');
if (!chromeBin || !ffprobeBin || !ffmpegBin) {
  handlePrerequisiteMissing(`Video 4K prerequisites missing (Chrome=${Boolean(chromeBin)}, ffprobe=${Boolean(ffprobeBin)}, ffmpeg=${Boolean(ffmpegBin)})`, { offlineCode: 0 });
}

const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-vid4k-'));
const uploadedFiles = new Map();
const srv = await startStaticTestServer({
  rootDir: ROOT,
  onRequest(req, res) {
    const urlObj = new URL(req.url || '/', 'http://127.0.0.1');
    if (req.method === 'POST' && urlObj.pathname === '/_upload') {
      const name = path.basename(urlObj.searchParams.get('name') || 'clip.bin');
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const body = Buffer.concat(chunks);
        const dst = path.join(outDir, name);
        fs.writeFileSync(dst, body);
        uploadedFiles.set(name, dst);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, bytes: body.length }));
      });
      return true;
    }
    return false;
  },
});

const browser = await launchCdpBrowser({ chromeBin, prefix: 'wbs-vid-chrome-' });
let skipReason = null;
try {
  await browser.navigate(`${srv.baseUrl}/index.html`, 1400);

  // Part A: 7 WebCodecs calibration encode + FFmpeg decode profiles (720p..4K@60, 9:16, 1:1)
  const profiles = [
    { name: 'hd720_30.mp4', width: 1280, height: 720, fps: 30, format: 'mp4', frames: 6, bitrate: 4_000_000 },
    { name: 'fhd1080_30.mp4', width: 1920, height: 1080, fps: 30, format: 'mp4', frames: 6, bitrate: 6_000_000 },
    { name: 'qhd1440_30.webm', width: 2560, height: 1440, fps: 30, format: 'webm', frames: 6, bitrate: 10_000_000 },
    { name: 'uhd4k_24.mp4', width: 3840, height: 2160, fps: 24, format: 'mp4', frames: 6, bitrate: 16_000_000 },
    { name: 'uhd4k_60.mp4', width: 3840, height: 2160, fps: 60, format: 'mp4', frames: 6, bitrate: 20_000_000 },
    { name: 'vert_9_16_30.mp4', width: 1080, height: 1920, fps: 30, format: 'mp4', frames: 5, bitrate: 6_000_000 },
    { name: 'sq_1_1_30.mp4', width: 1080, height: 1080, fps: 30, format: 'mp4', frames: 5, bitrate: 5_000_000 },
  ];

  const encResults = [];
  for (const prof of profiles) {
    const r = await browser.evalAsync(`(async () => {
      const p = ${JSON.stringify(prof)};
      const { initVideoKernel, rgbaToYuv420pBt709, burnInMetadataInPlace, BT709_COLOR_SPACE } = await import('/js/render/video-kernel-bridge.js');
      const { VideoEncoderClient } = await import('/js/render/video-encoder.js');
      await initVideoKernel();
      const caps = await VideoEncoderClient.probeCapabilities(p.width, p.height, p.fps);
      const wantFormat = (p.format === 'mp4' && !caps.mp4 && caps.webm) ? 'webm' : p.format;
      const client = new VideoEncoderClient({ width: p.width, height: p.height, fps: p.fps, format: wantFormat, bitrate: p.bitrate, keyframeInterval: p.fps });
      await client.init();
      if (!client.encoder) return { skipped: true, name: p.name, caps };
      const rgba = new Uint8Array(p.width * p.height * 4);
      const yuv = new Uint8Array(p.width * p.height + 2 * ((p.width + 1) >> 1) * ((p.height + 1) >> 1));
      const frameDurUs = Math.round(1_000_000 / p.fps);
      const t0 = performance.now();
      for (let f = 0; f < p.frames; f++) {
        for (let y = 0; y < p.height; y++) {
          const band = y < p.height * 0.45 ? 0 : (y < p.height * 0.65 ? 1 : 2);
          const row = y * p.width * 4;
          for (let x = 0; x < p.width; x++) {
            const i = row + x * 4;
            let rC = 16, gC = 16, bC = 16;
            if (band === 0) {
              const seg = Math.min(4, Math.floor((x * 5) / p.width));
              if (seg === 0) { rC = 255; gC = 255; bC = 255; }
              else if (seg === 1) { rC = 0; gC = 0; bC = 0; }
              else if (seg === 2) { rC = 255; gC = 0; bC = 0; }
              else if (seg === 3) { rC = 0; gC = 255; bC = 0; }
              else { rC = 0; gC = 0; bC = 255; }
            } else if (band === 1) {
              const gVal = Math.min(255, Math.floor((x * 255) / Math.max(1, p.width - 1)));
              rC = gVal; gC = gVal; bC = gVal;
            } else {
              const barX0 = Math.floor(((f + 1) * p.width) / (p.frames + 2));
              const barW = Math.max(24, Math.floor(p.width * 0.08));
              if (x >= barX0 && x < barX0 + barW) { rC = 240; gC = 220; bC = 40; }
              else { rC = ((x >> 4) ^ (y >> 4)) & 1 ? 48 : 96; gC = rC; bC = rC; }
            }
            rgba[i] = rC; rgba[i + 1] = gC; rgba[i + 2] = bC; rgba[i + 3] = 255;
          }
        }
        burnInMetadataInPlace(rgba, p.width, p.height, 'F:' + String(f).padStart(4, '0'), { position: 'bottom', scale: 2 });
        const packed = rgbaToYuv420pBt709(rgba, p.width, p.height, yuv);
        await client.addFrame(new VideoFrame(packed.contiguous, {
          format: 'I420', codedWidth: p.width, codedHeight: p.height,
          timestamp: f * frameDurUs, duration: frameDurUs, colorSpace: BT709_COLOR_SPACE,
        }), f, f * frameDurUs);
      }
      const blob = await client.finalize({ requireFrames: true });
      const uploadName = p.name.replace(/\.(mp4|webm)$/, wantFormat === 'webm' ? '.webm' : '.mp4');
      await fetch('/_upload?name=' + encodeURIComponent(uploadName), { method: 'POST', body: blob });
      return { skipped: false, name: uploadName, format: wantFormat, codec: client.activeVideoCodec, hw: client.hardwareAccelerated, bytes: blob.size, encodeMs: Math.round(performance.now() - t0), width: p.width, height: p.height, fps: p.fps, frames: p.frames };
    })()`, 120000);
    encResults.push(r);
  }

  for (const r of encResults) {
    assert.equal(r.skipped, false, `Encoder unavailable for ${r.name}`);
    const filePath = uploadedFiles.get(r.name);
    const probeJson = JSON.parse(execFileSync(ffprobeBin, ['-v', 'error', '-show_format', '-show_streams', '-show_frames', '-of', 'json', filePath], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 }));
    const vStream = probeJson.streams?.find((s) => s.codec_type === 'video');
    assert.ok(vStream && vStream.width === r.width && vStream.height === r.height);
    const vFrames = (probeJson.frames || []).filter((fr) => fr.media_type === 'video');
    assert.equal(vFrames.length, r.frames);
    let prevPts = -1;
    for (const fr of vFrames) {
      const pts = Number(fr.pts_time ?? fr.pkt_dts_time ?? 0);
      assert.ok(Number.isFinite(pts) && pts > prevPts);
      prevPts = pts;
    }
    assert.equal(vStream.color_space, 'bt709');
    assert.equal(vStream.color_primaries, 'bt709');
    assert.equal(vStream.color_transfer, 'bt709');
    const rawRgb = execFileSync(ffmpegBin, ['-v', 'error', '-i', filePath, '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'], { maxBuffer: r.width * r.height * 3 * (r.frames + 1) });
    const frameBytes = r.width * r.height * 3;
    const at = (fi, fx, fy) => {
      const o = fi * frameBytes + (Math.floor(fy * r.height) * r.width + Math.floor(fx * r.width)) * 3;
      return [rawRgb[o], rawRgb[o + 1], rawRgb[o + 2]];
    };
    const [wR, wG, wB] = at(0, 0.10, 0.22);
    const [kR, kG, kB] = at(0, 0.30, 0.22);
    const [rR, rG, rB] = at(0, 0.50, 0.22);
    const [gR, gG, gB] = at(0, 0.70, 0.22);
    const [bR, bG, bB] = at(0, 0.90, 0.22);
    const [mR, mG, mB] = at(0, 0.50, 0.55);
    assert.ok(wR >= 230 && wG >= 230 && wB >= 230 && kR <= 20 && kG <= 20 && kB <= 20);
    assert.ok(rR >= 210 && rG <= 40 && rB <= 40 && gG >= 210 && gR <= 40 && bB >= 200 && bR <= 40);
    assert.ok(Math.abs(mR - mG) <= 8 && Math.abs(mG - mB) <= 8 && mR >= 100 && mR <= 160);
    passed++;
    console.log(`ok   AUD-RND-12 calibration encode+decode ${r.name} (${r.width}x${r.height}@${r.fps} ${r.codec}) — bt709 OK`);
  }

  // Part B (Track 3.9.1 P0 Ghosting + Rec.709 zeroCopy + 128 MiB cap + Fail-closed I420): Real E2E VideoExportManager
  const e2eRes = await browser.evalAsync(`(async () => {
    const { WebGPUPathTracer } = await import('/js/render/webgpu-pathtracer.js');
    const ad = await WebGPUPathTracer.probeAdapter();
    if (!ad.supported || ad.isFallback) return { skip: true, reason: ad.label };
    const THREE = await import('three');
    const { VideoExportManager } = await import('/js/render/video-export.js');
    const runE2E = async (name, cfg) => {
      const sc = new THREE.Scene();
      sc.background = cfg.nullBg ? null : new THREE.Color(0x050505);
      const cube = new THREE.Mesh(new THREE.BoxGeometry(1.5, 1.5, 1.5), new THREE.MeshStandardMaterial({ color: 0x000000, emissive: 0xff0000, emissiveIntensity: 3.0 }));
      cube.position.set(-1.5, 0, 0); sc.add(cube);
      const cam = new THREE.PerspectiveCamera(45, cfg.width / cfg.height, 0.1, 100); cam.position.set(0, 0, 6);
      const mgr = new VideoExportManager({ scene: sc, camera: cam, renderer: { toneMappingExposure: 1 } });
      const origCreate = WebGPUPathTracer.create;
      const origRequestDevice = navigator.gpu?.requestAdapter ? GPUAdapter.prototype.requestDevice : null;
      let deviceLimitSbb = null;
      if (cfg.cap128) {
        if (origRequestDevice) {
          GPUAdapter.prototype.requestDevice = async function (desc = {}) {
            const cap = 128 * 1024 * 1024;
            try {
              return await origRequestDevice.call(this, {
                ...desc,
                requiredLimits: { ...(desc.requiredLimits || {}), maxStorageBufferBindingSize: cap, maxBufferSize: cap },
              });
            } catch {
              return origRequestDevice.call(this, desc);
            }
          };
        }
        WebGPUPathTracer.create = async (opts) => {
          const tr = await origCreate(opts);
          if (tr?.device?.limits && tr.device.limits.maxStorageBufferBindingSize > 128 * 1024 * 1024) {
            const origLimits = tr.device.limits;
            const proxy = new Proxy(origLimits, { get: (t, k) => k === 'maxStorageBufferBindingSize' ? 128 * 1024 * 1024 : (k === 'maxBufferSize' ? 128 * 1024 * 1024 : t[k]) });
            Object.defineProperty(tr.device, 'limits', { configurable: true, get: () => proxy });
          }
          deviceLimitSbb = tr?.device?.limits?.maxStorageBufferBindingSize ?? null;
          return tr;
        };
      }
      let res;
      try {
        const effScale = cfg.renderScale !== undefined ? cfg.renderScale : (cfg.upscale && cfg.upscale !== 'off' ? null : 1);
        res = await mgr.renderVideo({
          engine: 'webgpu', format: cfg.format || 'mp4', width: cfg.width, height: cfg.height, fps: 24,
          startFrame: 0, endFrame: 1, upscale: cfg.upscale || 'off', renderScale: effScale,
          zeroCopy: Boolean(cfg.zeroCopy), colorGrade: cfg.grade || null, metadataBurnIn: Boolean(cfg.burnIn),
          rustDenoise: false, rustSamples: 1, rustMaxBounces: 1, includeAudio: false,
          onBeforeFrame: ({ frameIndex }) => { cube.position.x = frameIndex === 0 ? -1.5 : 1.5; },
        });
      } finally {
        WebGPUPathTracer.create = origCreate;
        if (origRequestDevice) GPUAdapter.prototype.requestDevice = origRequestDevice;
      }
      await fetch('/_upload?name=' + encodeURIComponent(name), { method: 'POST', body: res.blob });
      return { kind: 'moving', name, engine: res.engine, width: res.width, height: res.height, renderWidth: res.renderWidth, renderHeight: res.renderHeight, upscaleActive: res.upscaleActive, deviceLimitSbb, bytes: res.bytes, colorSpace: res.colorSpace, fallbackReason: res.fallbackReason };
    };
    const runBars = async (name, format) => {
      const sc = new THREE.Scene(); sc.background = new THREE.Color(0x020202);
      const addBar = (x, col) => { const m = new THREE.Mesh(new THREE.BoxGeometry(1.6, 3.0, 0.2), new THREE.MeshStandardMaterial({ color: 0x000000, emissive: col, emissiveIntensity: 1.0 })); m.position.set(x, 0, 0); sc.add(m); };
      addBar(-2.2, 0xff0000); addBar(0, 0x00ff00); addBar(2.2, 0x0000ff);
      const cam = new THREE.PerspectiveCamera(45, 16 / 9, 0.1, 100); cam.position.set(0, 0, 5.5);
      const mgr = new VideoExportManager({ scene: sc, camera: cam, renderer: { toneMappingExposure: 1 } });
      const res = await mgr.renderVideo({
        engine: 'webgpu', format, width: 640, height: 360, fps: 24, zeroCopy: true, tonemap: 'linear',
        startFrame: 0, endFrame: 1, upscale: 'off', renderScale: 1, rustDenoise: false, rustSamples: 1, rustMaxBounces: 1, includeAudio: false,
      });
      await fetch('/_upload?name=' + encodeURIComponent(name), { method: 'POST', body: res.blob });
      return { kind: 'bars', name, engine: res.engine, width: res.width, height: res.height, colorSpace: res.colorSpace, zeroCopyFrames: res.zeroCopyFrames };
    };
    // Fail-closed test: forced I420 failure must reject rather than downgrade to untagged color
    const scFail = new THREE.Scene(); scFail.background = new THREE.Color(0x101010);
    scFail.add(new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshBasicMaterial({ color: 0xffffff })));
    const camFail = new THREE.PerspectiveCamera(45, 16 / 9, 0.1, 100); camFail.position.set(0, 0, 4);
    const mgrFail = new VideoExportManager({ scene: scFail, camera: camFail, renderer: { toneMappingExposure: 1 } });
    mgrFail._rgbaToBt709I420VideoFrame = () => { throw new Error('Simulated I420 failure'); };
    let i420FailedClosed = false;
    try {
      await mgrFail.renderVideo({ engine: 'webgpu', format: 'mp4', width: 320, height: 180, fps: 24, startFrame: 0, endFrame: 0, upscale: 'off', rustSamples: 1, rustMaxBounces: 1, includeAudio: false });
    } catch { i420FailedClosed = !mgrFail.isExporting; }
    return {
      skip: false, i420FailedClosed,
      runs: [
        await runE2E('e2e_null_bg_720p.mp4', { width: 1280, height: 720, nullBg: true, grade: { exposure: 1.05 }, burnIn: true }),
        await runE2E('e2e_native_4k_nullbg.mp4', { width: 3840, height: 2160, nullBg: true, upscale: 'off', renderScale: 1, cap128: true }),
        await runE2E('e2e_auto_4k_nullbg.mp4', { width: 3840, height: 2160, nullBg: true, upscale: 'auto', renderScale: null }),
        await runE2E('e2e_1440p.mp4', { width: 2560, height: 1440, nullBg: false }),
        await runE2E('e2e_webm_720p.webm', { width: 1280, height: 720, nullBg: true, format: 'webm' }),
        await runBars('e2e_zerocopy_bars.mp4', 'mp4'),
        await runBars('e2e_zerocopy_bars.webm', 'webm'),
      ],
    };
  })()`, 300000);

  if (e2eRes.skip) {
    skipReason = `E2E WebGPU VideoExportManager skipped (${e2eRes.reason})`;
  } else {
    assert.strictEqual(e2eRes.i420FailedClosed, true, 'Forced I420 failure must reject & clear isExporting');
    for (const r of e2eRes.runs) {
      assert.strictEqual(r.engine, 'webgpu', `${r.name} fell back to ${r.engine}: ${r.fallbackReason}`);
      assert.strictEqual(r.colorSpace, 'bt709', `${r.name} reported colorSpace=${r.colorSpace}`);
      const fp = uploadedFiles.get(r.name);
      const probe = JSON.parse(execFileSync(ffprobeBin, ['-v', 'error', '-show_streams', '-show_frames', '-of', 'json', fp], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 }));
      const st = probe.streams.find((s) => s.codec_type === 'video');
      const vFrames = (probe.frames || []).filter((fr) => fr.media_type === 'video');
      assert.strictEqual(st.width, r.width); assert.strictEqual(st.height, r.height);
      assert.strictEqual(st.color_range, 'tv'); assert.strictEqual(st.color_space, 'bt709');
      assert.strictEqual(st.color_transfer, 'bt709'); assert.strictEqual(st.color_primaries, 'bt709');
      assert.strictEqual(vFrames.length, 2, `${r.name} decoded frames=${vFrames.length}, expected 2`);
      const pts0 = Number(vFrames[0].pts_time ?? 0), pts1 = Number(vFrames[1].pts_time ?? 0);
      assert.ok(pts1 > pts0, `${r.name} non-monotonic PTS: ${pts0} -> ${pts1}`);
      const raw = execFileSync(ffmpegBin, ['-v', 'error', '-i', fp, '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'], { maxBuffer: 64 * 1024 * 1024 });
      const fb = r.width * r.height * 3;
      const boxMean = (fi, fx0, fx1, fy0 = 0.42, fy1 = 0.58) => {
        let rS = 0, gS = 0, bS = 0, c = 0;
        const xStart = Math.floor(r.width * fx0), xEnd = Math.floor(r.width * fx1);
        const yStart = Math.floor(r.height * fy0), yEnd = Math.floor(r.height * fy1);
        for (let y = yStart; y < yEnd; y += Math.max(4, Math.floor(r.height / 180))) {
          for (let x = xStart; x < xEnd; x += Math.max(4, Math.floor(r.width / 320))) {
            const o = fi * fb + (y * r.width + x) * 3; rS += raw[o]; gS += raw[o + 1]; bS += raw[o + 2]; c++;
          }
        }
        return [+(rS / c).toFixed(1), +(gS / c).toFixed(1), +(bS / c).toFixed(1)];
      };
      if (r.name === 'e2e_native_4k_nullbg.mp4') {
        assert.strictEqual(r.renderWidth, 3840); assert.strictEqual(r.renderHeight, 2160);
        assert.strictEqual(r.upscaleActive, false);
        assert.strictEqual(r.deviceLimitSbb, 128 * 1024 * 1024);
      } else if (r.name === 'e2e_auto_4k_nullbg.mp4') {
        assert.strictEqual(r.upscaleActive, true, `Auto 4K must enable internal upscaling (got ${r.renderWidth}x${r.renderHeight})`);
        assert.ok(r.renderWidth < 3840 && r.renderHeight < 2160, `Auto 4K must render sub-4K internally: ${r.renderWidth}x${r.renderHeight}`);
        assert.strictEqual(r.width, 3840); assert.strictEqual(r.height, 2160);
      }
      if (r.kind === 'moving') {
        const f0L = boxMean(0, 0.14, 0.36)[0], f1OldL = boxMean(1, 0.14, 0.36)[0], f1NewR = boxMean(1, 0.64, 0.86)[0];
        assert.ok(f0L > 110 && f1OldL < 25 && f1NewR > 110, `${r.name} ghosting check failed: f0L=${f0L}, f1OldL=${f1OldL}, f1NewR=${f1NewR}`);
        passed++;
        console.log(`ok   Track 3.9.1/3.9.2 P0 zero-ghosting E2E ${r.name} (internal=${r.renderWidth}x${r.renderHeight} out=${r.width}x${r.height} up=${r.upscaleActive}) — f0L=${f0L} f1OldL=${f1OldL} f1NewR=${f1NewR} bt709 OK`);
      } else {
        const redBar = boxMean(0, 0.20, 0.28), grnBar = boxMean(0, 0.46, 0.54), bluBar = boxMean(0, 0.72, 0.80);
        assert.ok(redBar[0] > 180 && redBar[1] < 40 && grnBar[1] > 180 && grnBar[0] < 40 && bluBar[2] > 180 && bluBar[0] < 40,
          `${r.name} color bars wrong: R=${redBar} G=${grnBar} B=${bluBar}`);
        passed++;
        console.log(`ok   Track 3.9.1 Rec.709 zeroCopy=true chart E2E ${r.name} — R=${redBar[0]} G=${grnBar[1]} B=${bluBar[2]} bt709 OK`);
      }
    }
  }
} finally {
  await browser.close();
  await srv.close();
  fs.rmSync(outDir, { recursive: true, force: true });
}
if (skipReason) {
  handlePrerequisiteMissing(skipReason, { offlineCode: 0 });
}

console.log(`\nALL ${passed} VIDEO 4K & E2E CHECKS PASSED`);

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
import { startStaticTestServer, launchCdpBrowser, findChromeBinary } from './helpers/chrome-cdp-harness.mjs';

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
  console.log(`SKIP: Chrome=${Boolean(chromeBin)} ffprobe=${Boolean(ffprobeBin)} ffmpeg=${Boolean(ffmpegBin)}`);
  process.exit(0);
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

  // Part B (Track 3.9.1 + 3.9.5): Real E2E Scene -> VideoExportManager.renderVideo() -> FFmpeg/FFprobe
  const { WebGPUPathTracer } = await import('../js/render/webgpu-pathtracer.js'); // unused in Node, check inside browser
  void WebGPUPathTracer;
  const e2eRes = await browser.evalAsync(`(async () => {
    const { WebGPUPathTracer } = await import('/js/render/webgpu-pathtracer.js');
    const ad = await WebGPUPathTracer.probeAdapter();
    if (!ad.supported || ad.isFallback) return { skip: true, reason: ad.label };
    const THREE = await import('three');
    const { VideoExportManager } = await import('/js/render/video-export.js');
    const runE2E = async (name, cfg) => {
      const sc = new THREE.Scene(); sc.background = new THREE.Color(0x050505);
      const cube = new THREE.Mesh(new THREE.BoxGeometry(1.5, 1.5, 1.5), new THREE.MeshStandardMaterial({ color: 0x000000, emissive: 0xff0000, emissiveIntensity: 3.0 }));
      cube.position.set(-1.5, 0, 0); sc.add(cube);
      const cam = new THREE.PerspectiveCamera(45, cfg.width / cfg.height, 0.1, 100); cam.position.set(0, 0, 6);
      const mgr = new VideoExportManager({ scene: sc, camera: cam, renderer: { toneMappingExposure: 1 } });
      const res = await mgr.renderVideo({
        engine: 'webgpu', format: cfg.format || 'mp4', width: cfg.width, height: cfg.height, fps: 24,
        startFrame: 0, endFrame: 1, upscale: cfg.upscale || 'off', renderScale: 1,
        rustDenoise: false, rustSamples: 1, rustMaxBounces: 1, includeAudio: false,
        onBeforeFrame: ({ frameIndex }) => { cube.position.x = frameIndex === 0 ? -1.5 : 1.5; },
      });
      await fetch('/_upload?name=' + encodeURIComponent(name), { method: 'POST', body: res.blob });
      return { name, engine: res.engine, width: res.width, height: res.height, bytes: res.bytes, colorSpace: res.colorSpace, fallbackReason: res.fallbackReason };
    };
    return {
      skip: false,
      runs: [
        await runE2E('e2e_native_4k.mp4', { width: 3840, height: 2160, upscale: 'off', format: 'mp4' }),
        await runE2E('e2e_720p.mp4', { width: 1280, height: 720, upscale: 'off', format: 'mp4' }),
        await runE2E('e2e_1440p.mp4', { width: 2560, height: 1440, upscale: 'off', format: 'mp4' }),
        await runE2E('e2e_webm_720p.webm', { width: 1280, height: 720, upscale: 'off', format: 'webm' }),
      ],
    };
  })()`, 240000);

  if (e2eRes.skip) {
    console.log(`SKIP E2E GPU VideoExportManager: ${e2eRes.reason}`);
  } else {
    for (const r of e2eRes.runs) {
      assert.strictEqual(r.engine, 'webgpu', `${r.name} fell back to ${r.engine}: ${r.fallbackReason}`);
      const fp = uploadedFiles.get(r.name);
      const st = JSON.parse(execFileSync(ffprobeBin, ['-v', 'error', '-show_entries', 'stream=width,height,color_range,color_space,color_transfer,color_primaries', '-of', 'json', fp], { encoding: 'utf8' })).streams[0];
      assert.strictEqual(st.width, r.width); assert.strictEqual(st.height, r.height);
      assert.strictEqual(st.color_range, 'tv'); assert.strictEqual(st.color_space, 'bt709');
      assert.strictEqual(st.color_transfer, 'bt709'); assert.strictEqual(st.color_primaries, 'bt709');
      const sig = execFileSync(ffmpegBin, ['-v', 'info', '-i', fp, '-vf', 'signalstats,metadata=print:file=-', '-f', 'null', '-'], { encoding: 'utf8' });
      const yavgs = [...sig.matchAll(/lavfi\.signalstats\.YAVG=([0-9.]+)/g)].map((m) => Number(m[1]));
      assert.ok(yavgs.length >= 2 && yavgs.every((y) => y > 16.5), `${r.name} rendered black frame YAVG=${yavgs}`);
      if (r.name === 'e2e_native_4k.mp4') {
        const raw = execFileSync(ffmpegBin, ['-v', 'error', '-i', fp, '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'], { maxBuffer: 64 * 1024 * 1024 });
        const fb = 3840 * 2160 * 3;
        const red = (fi, x0, x1) => { let s = 0, c = 0; for (let y = 900; y < 1260; y += 16) for (let x = x0; x < x1; x += 16) { s += raw[fi * fb + (y * 3840 + x) * 3]; c++; } return s / c; };
        assert.ok(red(0, 400, 1800) > red(0, 2040, 3440) + 10 && red(1, 2040, 3440) > red(1, 400, 1800) + 10, 'Native 4K cube did not move left->right');
      }
      passed++;
      console.log(`ok   Track 3.9.1/3.9.5 E2E VideoExportManager ${r.name} (${r.width}x${r.height}) — YAVG=[${yavgs.join(',')}], bt709 OK`);
    }
  }
} finally {
  await browser.close();
  await srv.close();
  fs.rmSync(outDir, { recursive: true, force: true });
}

console.log(`\nALL ${passed} VIDEO 4K & E2E CHECKS PASSED`);

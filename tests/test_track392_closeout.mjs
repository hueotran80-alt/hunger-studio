#!/usr/bin/env node
/**
 * Track 3.9.2 Final Closeout Regression Suite
 * Verifies:
 *   1. P1 Cancellation: pre-abort & mid-render abort across auto, mp4, webm-vp9, webm-vp8, liveStream
 *      (zero MediaRecorder fallback, zero downloads, previous result preserved, full viewport/retargeter restore)
 *   2. P2 VP8 vs VP9: MocapUI webm-vp8 vs webm-vp9 verified via diagnostics, inspectWebMBuffer EBML & ffprobe,
 *      plus fail-closed status='unsupported' without codec substitution
 *   3. P1 Director MediaRecorder fallback + negative paths: cold/warm/ortho/long clips decoded by ffprobe/ffmpeg,
 *      honest degraded contract (never fake loop frames or BT.709), requireFrameExact, encoder fail-closed & abort
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { startStaticTestServer, launchCdpBrowser, findChromeBinary, handlePrerequisiteMissing } from './helpers/chrome-cdp-harness.mjs';
import { WebMMuxer, inspectWebMBuffer } from '../js/render/webm-muxer.js';
await import('./three-resolve-hooks.mjs');
const { normalizeVideoCodecPreference, filterWebmCandidates } = await import('../js/render/video-encoder.js');

let passed = 0;
function findBinary(name) {
  try {
    return execFileSync('which', [name], { encoding: 'utf8' }).trim().split('\n')[0];
  } catch (_) {
    return null;
  }
}

// Offline contract checks (always run in Tier 1)
assert.strictEqual(normalizeVideoCodecPreference('webm-vp8', 'webm'), 'vp8');
assert.strictEqual(normalizeVideoCodecPreference('webm-vp9', 'webm'), 'vp9');
assert.deepStrictEqual(filterWebmCandidates('vp8').map((c) => c.muxerCodec), ['V_VP8']);
const mux8 = new WebMMuxer({ video: { codec: 'V_VP8', width: 32, height: 32, fps: 12, colorSpace: null } });
mux8.addVideoChunk(new Uint8Array([0x82, 0x00]), 0, 83333, true);
const ebml8 = inspectWebMBuffer(mux8.finalize());
assert.strictEqual(ebml8.valid, true);
assert.strictEqual(ebml8.codecId, 'V_VP8');
assert.strictEqual(ebml8.videoFrameCount, 1);
assert.strictEqual(ebml8.isBt709, false);
passed++;
console.log('ok   3.9.2 offline: codec preference normalization & EBML inspectWebMBuffer contract');

if (process.argv.includes('--offline')) {
  console.log(`\nALL ${passed} OFFLINE TRACK 3.9.2 CLOSEOUT CHECKS PASSED`);
  process.exit(0);
}

const chromeBin = findChromeBinary();
const ffprobeBin = findBinary('ffprobe');
const ffmpegBin = findBinary('ffmpeg');
if (!chromeBin || !ffprobeBin || !ffmpegBin) {
  handlePrerequisiteMissing('Chrome, ffprobe, and ffmpeg are required for Track 3.9.2 E2E closeout tests', { offlineCode: 0 });
}

const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-392-'));
const uploads = [];
const srv = await startStaticTestServer({
  onRequest(req, res) {
    if (req.method === 'POST' && req.url.startsWith('/_upload?')) {
      const name = new URL(req.url, 'http://localhost').searchParams.get('name');
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const filePath = path.join(outDir, name);
        fs.writeFileSync(filePath, Buffer.concat(chunks));
        uploads.push({ name, filePath });
        res.writeHead(200);
        res.end('ok');
      });
      return true;
    }
    if (req.method === 'POST' && req.url === '/api/agent/upload') {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        const filePath = path.join(outDir, body.fileName);
        fs.writeFileSync(filePath, Buffer.from(body.fileData, 'base64'));
        uploads.push({ name: body.fileName, filePath });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, path: filePath }));
      });
      return true;
    }
    return false;
  },
});

// Use the same explicit software GL path as the browser and parity suites on hosted Linux.
const softwareGpu = process.argv.includes('--swiftshader');
const browser = await launchCdpBrowser({
  chromeBin, prefix: 'wbs-392-', webgpu: false,
  extraArgs: softwareGpu
    ? ['--enable-unsafe-swiftshader', '--use-gl=angle', '--use-angle=swiftshader', '--ignore-gpu-blocklist']
    : [],
});
try {
  await browser.navigate(`${srv.baseUrl}/index.html`, 1500);
  await browser.evalAsync(`(async () => {
    for (let i = 0; i < 120 && !(window.app && window.studio && window.mocapUI && window.engine); i++) {
      await new Promise((r) => setTimeout(r, 100));
    }
    if (!(window.app && window.studio && window.mocapUI && window.engine)) throw Error('Studio startup timed out');
    await window.engine.rendererReadyPromise;
    if (!window.engine._rendererReady) throw Error('Renderer backend did not initialize');
    return true;
  })()`, 30000);

  const e2e = await browser.evalAsync(`(async () => {
    const THREE = await import('three');
    const [{ buildMocapFrames }, { initMocapKernel }, { VideoExportManager }, { inspectWebMBuffer }] = await Promise.all([
      import('/js/animation/mocap-math.js'),
      import('/js/animation/mocap-kernel-bridge.js'),
      import('/js/render/video-export.js'),
      import('/js/render/webm-muxer.js'),
    ]);
    await initMocapKernel();
    const ui = window.mocapUI;
    const engine = window.engine;
    const ch = await ui._loadPresetCharacter('models/Mannequin_CC0.glb', 'Michelle');
    const joints = [];
    for (let i = 0; i < 36; i++) {
      joints.push({
        nose: [0, -0.55, 0], leftShoulder: [-0.18, -0.45, 0], rightShoulder: [0.18, -0.45, 0],
        leftElbow: [-0.3, -0.2, 0], rightElbow: [0.3, -0.2, 0], leftWrist: [-0.35, 0.02, 0], rightWrist: [0.35, 0.02, 0],
        leftHandIndex: [-0.37, 0.08, 0], rightHandIndex: [0.37, 0.08, 0], leftHip: [-0.1, 0, 0], rightHip: [0.1, 0, 0],
        leftKnee: [-0.1, 0.4, 0], rightKnee: [0.1, 0.4, 0], leftAnkle: [0.004 * i, 0.8, 0], rightAnkle: [0.002 * i, 0.5, 0],
        leftFoot: [0.004 * i + 0.12, 0.85, 0], rightFoot: [0.002 * i + 0.12, 0.5, 0],
      });
    }
    const frames = buildMocapFrames(joints, { fps: 30 });
    const ret = ui.retargeter.retarget(ch, { fps: 30, duration: 35 / 30, mocapFrames: frames }, { footLock: false });
    if (!ret.success) throw new Error('Failed retarget: ' + ret.error);
    ui._lastAppliedTarget = ch;
    document.getElementById('mocap-render-res').value = '320x240';

    // Track anchor result before cancel checks so cancellation never overwrites previous output
    const sentinelMarker = { blob: new Blob([new Uint8Array([1, 2, 3])], { type: 'video/webm' }), url: null, filename: 'sentinel.webm' };
    ui.lastRenderResult = sentinelMarker;
    let downloadClicks = 0;
    const origClick = HTMLAnchorElement.prototype.click;
    HTMLAnchorElement.prototype.click = () => { downloadClicks++; };

    const cancelRuns = [];
    const origEncode = VideoEncoder.prototype.encode;
    const running = engine.isRunning;
    try {
      for (const cfg of [
        { label: 'pre_auto', format: 'auto', preAbort: true },
        { label: 'pre_mp4', format: 'mp4', preAbort: true },
        { label: 'pre_vp9', format: 'webm-vp9', preAbort: true },
        { label: 'pre_vp8', format: 'webm-vp8', preAbort: true },
        { label: 'pre_live', format: 'webm-vp9', liveStream: true, preAbort: true },
        ...['auto', 'mp4', 'webm-vp9', 'webm-vp8'].map(format => ({ label: 'mid_' + format, format })),
        { label: 'mid_live', format: 'webm-vp9', liveStream: true, preAbort: false },
      ]) {
        if (!cfg.preAbort && cfg.format !== 'mp4') engine.stop();
        else if (running && !engine.isRunning) engine.start();
        const wasRunning = engine.isRunning;
        ui.retargeter.seek(0.25);
        ui.retargeter.pause();
        if (!engine.camera.isOrthographicCamera) engine.toggleProjection();
        const cam = engine.camera;
        const leftBefore = cam.left;
        const ctrlBefore = engine.controls.enabled;
        const govBefore = engine.viewportGovernor ? engine.viewportGovernor.enabled : null;
        const ac = new AbortController();
        if (cfg.preAbort) ac.abort('pre-cancel');
        else if (!cfg.liveStream) {
          VideoEncoder.prototype.encode = function (...args) {
            origEncode.apply(this, args);
            ac.abort('mid-deterministic-cancel');
          };
        } else {
          setTimeout(() => ac.abort('mid-live-cancel'), 120);
        }
        const ok = await ui.renderVideo({
          format: cfg.format, liveStream: Boolean(cfg.liveStream), signal: ac.signal, download: true, includeAudio: false,
        });
        VideoEncoder.prototype.encode = origEncode;
        cancelRuns.push({
          label: cfg.label,
          ok,
          status: ui.lastRenderDiagnostics?.status,
          pipeline: ui.lastRenderDiagnostics?.pipeline,
          preservedSentinel: ui.lastRenderResult === sentinelMarker,
          downloadClicks,
          restoredEngine: engine.isRunning === wasRunning,
          restoredOrtho: Math.abs(cam.left - leftBefore) < 1e-6,
          restoredControls: engine.controls.enabled === ctrlBefore,
          restoredGov: engine.viewportGovernor ? engine.viewportGovernor.enabled === govBefore : true,
          isRendering: ui._isRendering,
        });
      }
    } finally {
      VideoEncoder.prototype.encode = origEncode;
      if (running) engine.start();
      HTMLAnchorElement.prototype.click = origClick;
    }

    // P2: Explicit VP8 vs VP9 + unsupported codec without silent substitution
    const vp8Ok = await ui.renderVideo({ format: 'webm-vp8', download: false, includeAudio: false });
    const vp8Diag = { ...ui.lastRenderDiagnostics };
    const vp8Ebml = inspectWebMBuffer(new Uint8Array(await ui.lastRenderResult.blob.arrayBuffer()));
    await fetch('/_upload?name=mocap_vp8.webm', { method: 'POST', body: ui.lastRenderResult.blob });

    const vp9Ok = await ui.renderVideo({ format: 'webm-vp9', download: false, includeAudio: false });
    const vp9Diag = { ...ui.lastRenderDiagnostics };
    const vp9Ebml = inspectWebMBuffer(new Uint8Array(await ui.lastRenderResult.blob.arrayBuffer()));
    await fetch('/_upload?name=mocap_vp9.webm', { method: 'POST', body: ui.lastRenderResult.blob });

    const origSupported = VideoEncoder.isConfigSupported.bind(VideoEncoder);
    VideoEncoder.isConfigSupported = async (cfg) => (
      String(cfg?.codec || '').startsWith('vp8') ? { supported: false } : origSupported(cfg)
    );
    let unsupOk = true;
    try {
      unsupOk = await ui.renderVideo({ format: 'webm-vp8', allowMediaRecorderFallback: false, download: false, includeAudio: false });
    } finally {
      VideoEncoder.isConfigSupported = origSupported;
    }
    const unsupDiag = { ...ui.lastRenderDiagnostics };

    // P1: Director MediaRecorder fallback + negative paths
    const movCube = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshBasicMaterial({ color: 0xee4422 }));
    engine.scene.add(movCube);
    const origVE = window.VideoEncoder;
    window.VideoEncoder = undefined;
    const originalReady = engine.rendererReadyPromise;
    let earlyDraw = false;
    const startupProbe = signal => window.studio.recordDirectorWebM({
      duration: 0.25, fps: 12, width: 240, height: 320, fileName: 'never_startup.webm', signal,
      onFrame: () => { earlyDraw = true; throw Error('Drew before renderer initialization'); },
    });
    try {
      engine._rendererReady = false;
      engine.rendererReadyPromise = new Promise(() => {});
      const controller = new AbortController();
      const interrupted = startupProbe(controller.signal);
      controller.abort();
      await interrupted.then(() => { throw Error('Expected startup abort'); }, err => {
        if (err.name !== 'AbortError') throw err;
      });
      engine.rendererReadyPromise = Promise.resolve();
      await startupProbe().then(() => { throw Error('Expected initialization failure'); }, err => {
        if (!err.message.includes('renderer initialization failed')) throw err;
      });
      if (earlyDraw) throw Error('Renderer startup guard bypassed');
    } finally {
      engine._rendererReady = true;
      engine.rendererReadyPromise = originalReady;
    }
    const dirRuns = [];
    const nativeRecorder = window.MediaRecorder;
    let ready = true;
    // Reproduce a cold startup longer than the previous 250 ms timeout.
    class DelayedRecorder extends nativeRecorder {
      set onstart(callback) {
        super.onstart = event => setTimeout(() => { ready = true; callback(event); }, 420);
      }
    }
    try {
      for (const dCfg of [
        { name: 'dir_fb_cold_portrait.webm', duration: 0.25, fps: 12, width: 240, height: 320, ortho: false },
        { name: 'dir_fb_warm_landscape.webm', duration: 0.25, fps: 12, width: 320, height: 240, ortho: false },
        { name: 'dir_fb_ortho_portrait.webm', duration: 0.25, fps: 12, width: 240, height: 320, ortho: true },
        { name: 'dir_fb_long_landscape.webm', duration: 0.6, fps: 15, width: 320, height: 240, ortho: false },
        { name: 'dir_fb_slow.webm', duration: 0.25, fps: 12, width: 320, height: 240, ortho: false, slow: true },
      ]) {
        if (dCfg.slow) {
          ready = false;
          window.MediaRecorder = DelayedRecorder;
        }
        if (dCfg.ortho && !engine.camera.isOrthographicCamera) engine.toggleProjection();
        if (!dCfg.ortho && engine.camera.isOrthographicCamera) engine.toggleProjection();
        let frameCallbacks = 0;
        if (dCfg.slow) {
          engine._rendererReady = false;
          engine.rendererReadyPromise = new Promise(resolve => setTimeout(() => {
            engine._rendererReady = true;
            resolve();
          }, 120));
        }
        const r = await window.studio.recordDirectorWebM({
          duration: dCfg.duration, fps: dCfg.fps, width: dCfg.width, height: dCfg.height, fileName: dCfg.name,
          onFrame: (t) => {
            if (!engine._rendererReady) throw Error('Drew before delayed backend was ready');
            if (t > 0 && !ready) throw Error('Director advanced before MediaRecorder startup');
            frameCallbacks++;
            movCube.position.set(-1.2 + (2.4 * t) / dCfg.duration, 0, 0);
          },
        });
        if (frameCallbacks !== Math.round(dCfg.duration * dCfg.fps)) throw Error('Unexpected Director callback count');
        window.MediaRecorder = nativeRecorder;
        dirRuns.push({ ...dCfg, res: r });
      }
    } finally {
      engine.rendererReadyPromise = originalReady;
      window.MediaRecorder = nativeRecorder;
      window.VideoEncoder = origVE;
    }

    // Exact mode when VideoEncoder missing must fail closed
    window.VideoEncoder = undefined;
    let exactRejected = false;
    try {
      await window.studio.recordDirectorWebM({ duration: 0.25, fps: 12, width: 240, height: 320, fileName: 'never_exact.webm', requireFrameExact: true });
    } catch (e) { exactRejected = e?.code === 'ENCODER_UNSUPPORTED'; }
    window.VideoEncoder = origVE;

    // WebCodecs encode failure must NOT silently fall back to MediaRecorder
    const origAddFrame = VideoEncoder.prototype.encode;
    let wcErrRejected = false;
    VideoEncoder.prototype.encode = () => { throw new Error('Simulated encode boom'); };
    try {
      await window.studio.recordDirectorWebM({ duration: 0.25, fps: 12, width: 240, height: 320, fileName: 'never_boom.webm' });
    } catch { wcErrRejected = true; } finally { VideoEncoder.prototype.encode = origAddFrame; }

    // Director pre-abort & mid-abort must reject AbortError and never upload
    const acPre = new AbortController(); acPre.abort();
    let dirPreAborted = false;
    try { await window.studio.recordDirectorWebM({ duration: 0.25, fps: 12, width: 240, height: 320, fileName: 'never_pre.webm', signal: acPre.signal }); } catch (e) { dirPreAborted = e?.name === 'AbortError'; }
    const acMid = new AbortController();
    let dirMidAborted = false;
    try {
      await window.studio.recordDirectorWebM({
        duration: 0.3, fps: 12, width: 240, height: 320, fileName: 'never_mid.webm', signal: acMid.signal,
        onFrame: (t) => { if (t > 0.05) acMid.abort(); },
      });
    } catch (e) { dirMidAborted = e?.name === 'AbortError'; }

    const late = [];
    const { VideoEncoderClient } = await import('/js/render/video-encoder.js');
    const mgr = new VideoExportManager({ renderer: engine.renderer, camera: engine.camera,
      scene: engine.scene, rasterRenderer: engine.rasterRenderer });
    for (const phase of ['last-frame', 'finalize']) {
      const ac = new AbortController();
      const finalize = VideoEncoderClient.prototype.finalize;
      let entered = false;
      VideoEncoderClient.prototype.finalize = async function (...args) {
        entered = true;
        const result = await finalize.apply(this, args);
        if (phase === 'finalize') ac.abort();
        return result;
      };
      let cancelled = false;
      try {
        await mgr.renderVideo({ signal: ac.signal, format: 'webm', width: 320, height: 240,
          startFrame: 0, endFrame: 1, includeAudio: false, postProcess: false,
          onProgress: ({ progress }) => { if (phase === 'last-frame' && progress === 1) ac.abort(); } });
      } catch (e) {
        if (e.name !== 'AbortError') throw e;
        cancelled = true;
      } finally { VideoEncoderClient.prototype.finalize = finalize; }
      late.push({ phase, cancelled, entered, busy: mgr.isExporting });
    }

    // Abort while reading the blob and while the local upload request is in flight.
    const read = FileReader.prototype.readAsDataURL;
    const fetchOriginal = window.fetch;
    const directorAbort = [];
    for (const phase of ['read', 'upload']) {
      const ac = new AbortController();
      let attempted = false;
      FileReader.prototype.readAsDataURL = function (blob) {
        if (phase === 'read') this.addEventListener('loadstart', () => ac.abort(), { once: true });
        return read.call(this, blob);
      };
      window.fetch = async (url, opts) => {
        if (url !== '/api/agent/upload') return fetchOriginal(url, opts);
        attempted = true;
        if (opts.signal !== ac.signal) throw new Error('Upload did not receive the recording signal');
        return new Promise((resolve, reject) => {
          opts.signal.addEventListener('abort', () => reject(opts.signal.reason), { once: true });
          queueMicrotask(() => ac.abort());
        });
      };
      let cancelled = false;
      try {
        await window.studio.recordDirectorWebM({ duration: 0.25, fps: 12, width: 240, height: 320,
          fileName: 'never_' + phase + '.webm', signal: ac.signal });
      } catch (e) {
        if (e.name !== 'AbortError') throw e;
        cancelled = true;
      } finally {
        FileReader.prototype.readAsDataURL = read;
        window.fetch = fetchOriginal;
      }
      directorAbort.push({ phase, cancelled, attempted });
    }
    window.VideoEncoder = undefined;
    let blocked;
    try {
      const ok = await ui.renderVideo({ format: 'webm-vp8', allowMediaRecorderFallback: false, download: false });
      blocked = !ok && ui.lastRenderDiagnostics.status === 'unsupported';
    } finally { window.VideoEncoder = origVE; }

    engine.scene.remove(movCube); movCube.geometry.dispose(); movCube.material.dispose();
    return { late, directorAbort, blocked, cancelRuns, vp8Ok, vp8Diag, vp8Ebml, vp9Ok, vp9Diag, vp9Ebml, unsupOk, unsupDiag, dirRuns, exactRejected, wcErrRejected, dirPreAborted, dirMidAborted };
  })()`, 180000);

  assert.deepEqual(e2e.late, [
    { phase: 'last-frame', cancelled: true, entered: false, busy: false },
    { phase: 'finalize', cancelled: true, entered: true, busy: false },
  ]);
  assert.deepEqual(e2e.directorAbort, [
    { phase: 'read', cancelled: true, attempted: false },
    { phase: 'upload', cancelled: true, attempted: true },
  ]);
  assert.equal(e2e.blocked, true, 'Missing WebCodecs must respect allowMediaRecorderFallback=false');
  assert.equal(e2e.cancelRuns.length, 10);
  for (const c of e2e.cancelRuns) {
    assert.strictEqual(c.ok, false, `${c.label} must return false`);
    assert.strictEqual(c.status, 'cancelled', `${c.label} status=${c.status}`);
    assert.strictEqual(c.preservedSentinel, true, `${c.label} overwrote previous lastRenderResult`);
    assert.strictEqual(c.downloadClicks, 0, `${c.label} triggered download`);
    assert.ok(c.restoredEngine && c.restoredOrtho && c.restoredControls && c.restoredGov && !c.isRendering, `${c.label} state not restored`);
  }
  passed++;
  console.log(`ok   3.9.2 P1 Cancellation (${e2e.cancelRuns.length}/10 paths: pre/mid x auto/mp4/vp9/vp8/liveStream) — cancelled cleanly, 0 downloads, state restored`);

  assert.strictEqual(e2e.vp8Ok, true);
  assert.strictEqual(e2e.vp8Diag.muxerCodec, 'V_VP8');
  assert.strictEqual(e2e.vp8Ebml.codecId, 'V_VP8');
  assert.strictEqual(e2e.vp9Ok, true);
  assert.strictEqual(e2e.vp9Diag.muxerCodec, 'V_VP9');
  assert.strictEqual(e2e.vp9Ebml.codecId, 'V_VP9');
  assert.strictEqual(e2e.unsupOk, false);
  assert.strictEqual(e2e.unsupDiag.status, 'unsupported');
  const p8 = JSON.parse(execFileSync(ffprobeBin, ['-v', 'error', '-show_streams', '-of', 'json', path.join(outDir, 'mocap_vp8.webm')], { encoding: 'utf8' }));
  const p9 = JSON.parse(execFileSync(ffprobeBin, ['-v', 'error', '-show_streams', '-of', 'json', path.join(outDir, 'mocap_vp9.webm')], { encoding: 'utf8' }));
  assert.strictEqual(p8.streams?.[0]?.codec_name, 'vp8', `Expected ffprobe vp8, got ${p8.streams?.[0]?.codec_name}`);
  assert.strictEqual(p9.streams?.[0]?.codec_name, 'vp9', `Expected ffprobe vp9, got ${p9.streams?.[0]?.codec_name}`);
  passed++;
  console.log(`ok   3.9.2 P2 Codec parity: webm-vp8->${p8.streams[0].codec_name}(V_VP8), webm-vp9->${p9.streams[0].codec_name}(V_VP9), unsupported fail-closed`);

  assert.ok(e2e.exactRejected && e2e.wcErrRejected && e2e.dirPreAborted && e2e.dirMidAborted, 'Director negative paths must fail closed');
  const uploadedNames = new Set(uploads.map((u) => u.name));
  assert.ok(!uploadedNames.has('never_exact.webm') && !uploadedNames.has('never_boom.webm') && !uploadedNames.has('never_pre.webm') && !uploadedNames.has('never_mid.webm'));

  assert.deepEqual(e2e.dirRuns.map(d => d.name), [
    'dir_fb_cold_portrait.webm', 'dir_fb_warm_landscape.webm', 'dir_fb_ortho_portrait.webm',
    'dir_fb_long_landscape.webm', 'dir_fb_slow.webm',
  ]);
  assert.ok(!uploadedNames.has('never_startup.webm'));
  const dirSummary = [];
  for (const d of e2e.dirRuns) {
    const probe = JSON.parse(execFileSync(ffprobeBin, ['-v', 'error', '-show_streams', '-show_frames', '-of', 'json', path.join(outDir, d.name)], { encoding: 'utf8' }));
    const vFrames = (probe.frames || []).filter((fr) => fr.media_type === 'video');
    assert.strictEqual(d.res.pipeline, 'mediarecorder-fallback');
    assert.strictEqual(d.res.degraded, true);
    assert.strictEqual(d.res.frameExact, false);
    assert.strictEqual(d.res.frames, vFrames.length, `${d.name} API reported ${d.res.frames} != ffprobe ${vFrames.length}`);
    assert.ok(vFrames.length >= 1 && d.res.size >= 256);
    if (probe.streams?.[0]?.color_transfer !== 'bt709') {
      assert.strictEqual(d.res.colorSpace, 'unknown', `${d.name} must not fake bt709 when transfer=${probe.streams?.[0]?.color_transfer}`);
    }
    dirSummary.push(`${d.name}:${vFrames.length}/${d.res.expectedFrames}f(${d.res.colorSpace})`);
  }
  passed++;
  console.log(`ok   3.9.2 P1 Director MediaRecorder honest fallback + negative paths (${dirSummary.join(', ')})`);
} finally {
  await browser.close();
  await srv.close();
  fs.rmSync(outDir, { recursive: true, force: true });
}

console.log(`\nALL ${passed} TRACK 3.9.2 CLOSEOUT CHECKS PASSED`);

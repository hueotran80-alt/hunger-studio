#!/usr/bin/env node
/**
 * Track 4.5D-2 Real Headless Chromium Verification Gate (wired into `npm run test:browser` & CI).
 * Verifies:
 *   1. Production wiring via `window.studio` + `window.agent` (NO `app.studio`).
 *   2. Real WebM encode via WebCodecs/WebMMuxer/video_kernel.wasm + ffprobe/ffmpeg decode check.
 *   3. Real MP4 attempt (NOT waived solely by probeCapabilities) + independent fallback test.
 *   4. Two-way shared lock contention (UI <-> Agent -> E_BUSY, loser leaves state untouched).
 *   5. Mid-render abort / timeout (no DOMException.code TypeError, full viewport/timeline/lock restore).
 *   6. Real RapidLookDevRuntime apply + exposure audit + light.target Undo/Redo.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { launchCdpBrowser, startStaticTestServer } from './helpers/chrome-cdp-harness.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HAS_FFMPEG = (() => {
  try {
    execFileSync('ffprobe', ['-version'], { stdio: 'ignore' });
    execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' });
    return true;
  } catch { return false; }
})();

if (process.env.CI || process.env.REQUIRE_NO_SKIPS === '1') {
  assert.ok(HAS_FFMPEG, 'Video CI requires ffmpeg and ffprobe');
}

const TEST_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <title>Track 4.5D-2 Video & LookDev Browser Test</title>
  <script type="importmap">
  {
    "imports": {
      "three": "./vendor/three/three.module.js",
      "three/webgpu": "./vendor/three/three.webgpu.js",
      "three/tsl": "./vendor/three/three.tsl.js",
      "three/addons/": "./vendor/three/addons/",
      "@pixiv/three-vrm": "./vendor/three-vrm/three-vrm.module.js",
      "@pixiv/three-vrm/nodes": "./vendor/three-vrm/three-vrm-nodes.module.js",
      "three-mesh-bvh": "./vendor/three-mesh-bvh/index.module.js",
      "three-bvh-csg": "./vendor/three-bvh-csg/index.module.js",
      "three/examples/jsm/": "./vendor/three/addons/",
      "rapier": "./vendor/rapier/rapier.mjs",
      "mp4-muxer": "./vendor/mp4-muxer/mp4-muxer.mjs",
      "manifold-3d": "./vendor/manifold-3d/manifold.js",
      "@nasedkinpv/opensubdiv-wasm": "./vendor/opensubdiv/opensubdiv.mjs",
      "xatlas-wasm": "./vendor/xatlas/index.mjs",
      "meshoptimizer": "./vendor/meshoptimizer/index.js",
      "meshoptimizer/decoder": "./vendor/meshoptimizer/meshopt_decoder.mjs",
      "meshoptimizer/encoder": "./vendor/meshoptimizer/meshopt_encoder.js",
      "meshoptimizer/simplifier": "./vendor/meshoptimizer/meshopt_simplifier.js",
      "@gltf-transform/core": "./vendor/gltf-transform/core.mjs",
      "@gltf-transform/extensions": "./vendor/gltf-transform/extensions.mjs",
      "@gltf-transform/functions": "./vendor/gltf-transform/functions.mjs"
    }
  }
  </script>
</head>
<body>
  <canvas id="gl" width="320" height="240" style="width:320px;height:240px"></canvas>
  <script type="module">
    import * as THREE from 'three';
    import { SceneManager } from './js/core/scene-manager.js';
    import { CommandRegistry } from './js/core/command-registry.js';
    import { createAgent } from './js/agent/agent-api.js';
    import { syncAgentToolsToRegistry } from './js/agent/agent-registry-sync.js';
    import { RapidStudio } from './js/scripting/rapid-api.js';
    import { VideoExportManager, acquireVideoExportLock, getVideoExportLockState } from './js/render/video-export.js';
    import { VideoEncoderClient } from './js/render/video-encoder.js';
    import { initVideoKernel } from './js/render/video-kernel-bridge.js';

    try {
    const canvas = document.getElementById('gl');
    const renderer = new THREE.WebGLRenderer({ canvas, antialias: false, preserveDrawingBuffer: true });
    renderer.setSize(320, 240, false);
    renderer.setPixelRatio(1);
    const scene = new THREE.Scene();
    scene.background = new THREE.Color(0x203040);
    const camera = new THREE.PerspectiveCamera(50, 320 / 240, 0.1, 100);
    camera.position.set(0, 1.5, 4);
    camera.lookAt(0, 0, 0);
    const cube = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial({ color: 0xe67e22 }));
    cube.name = 'AnimCube';
    const sm = new SceneManager(scene);
    sm.addObject(cube, sm.rootContainer, false, false);
    const keyLight = new THREE.DirectionalLight(0xffffff, 2.0);
    keyLight.position.set(3, 5, 4);
    scene.add(keyLight);

    const timeline = {
      fps: 12, startFrame: 0, endFrame: 5, currentFrame: 2, isPlaying: true,
      pause() { this.isPlaying = false; },
      play() { this.isPlaying = true; },
      seekToFrame(f) { this.currentFrame = f; cube.rotation.y = f * 0.4; },
    };
    const rasterRenderer = {
      preset: 'fast',
      setPreset(p) { this.preset = p; },
      renderFrame({ scene: s, camera: c, target = null }) {
        const prev = renderer.getRenderTarget();
        renderer.setRenderTarget(target);
        try { renderer.render(s, c); } finally { renderer.setRenderTarget(prev); }
      },
    };
    const env = {
      hdriEnabled: false, currentHdriPreset: 'studio-softbox', environmentIntensity: 1, environmentRotation: 0,
      showHdriBackground: false, backgroundBlurriness: 0, skyEnabled: false, skyParams: { turbidity: 6, rayleigh: 1.5 },
      fogEnabled: false, fogParams: { density: 0.028, color: '#98b8d4' },
      enableHdri(v) { this.hdriEnabled = Boolean(v); },
      setHdriPreset(p) { this.currentHdriPreset = p; },
      setEnvironmentIntensity(v) { this.environmentIntensity = v; },
      setEnvironmentRotation(v) { this.environmentRotation = v; },
      toggleHdriBackground(v) { this.showHdriBackground = Boolean(v); },
      setBackgroundBlurriness(v) { this.backgroundBlurriness = v; },
      enableSky(v, p) { this.skyEnabled = Boolean(v); if (p) this.skyParams = { ...this.skyParams, ...p }; },
      enableFog(v, p) { this.fogEnabled = Boolean(v); if (p) this.fogParams = { ...this.fogParams, ...p }; },
    };
    const cm = {
      cameras: [],
      getActiveCameraObject: () => cm.cameras[0]?.group || null,
      getCameraEntry: (g) => cm.cameras.find((x) => x.group === g) || null,
      getOptics: () => ({ focalLengthMm: 50, focusDistance: 5, dof: false }),
    };
    const engine = {
      renderer, scene, camera, rasterRenderer, environmentStudio: env, cameraManager: cm,
      isRunning: true, _suppressRender: false, _renderOverrideSize: null,
      controls: { enabled: true }, viewportGovernor: { enabled: true, isNavigating: false, lowFpsProtection: false, settleNow() {} },
      lights: { keyLight, fillLight: null, rimLight: null, ambient: null },
      start() { this.isRunning = true; },
      stop() { this.isRunning = false; },
      requestRender() {}, markShadowDirty() {}, onResize() {},
      setToneMapping(m, exp) {
        if (typeof m === 'number') renderer.toneMapping = m;
        if (Number.isFinite(exp)) renderer.toneMappingExposure = exp;
      },
      getToneMapping() { return 'agx'; },
      setRenderQuality(p, opts = {}) { rasterRenderer.setPreset(p); if (Number.isFinite(opts.exposure)) renderer.toneMappingExposure = opts.exposure; },
      fitShadowFrustumToScene(o = {}) { if (Number.isFinite(o.intensity)) keyLight.intensity = o.intensity; },
    };
    const studio = new RapidStudio({ scene, camera, renderer, sceneManager: sm, engine, THREE });
    studio.addCamera = (o = {}) => {
      const g = new THREE.Group(); g.name = o.name || 'Camera_LookDev'; g.position.set(o.x || 0, o.y || 0, o.z || 0);
      sm.addObject(g, sm.rootContainer, false, true);
      cm.cameras.push({ group: g, camera: new THREE.PerspectiveCamera() });
      return g;
    };
    studio.addLight = (o = {}) => {
      const l = o.type === 'directional' ? new THREE.DirectionalLight(o.color || '#ffffff', o.intensity ?? 1)
        : (o.type === 'area' ? new THREE.RectAreaLight(o.color || '#ffffff', o.intensity ?? 1, 2, 2)
        : new THREE.PointLight(o.color || '#ffffff', o.intensity ?? 1));
      l.name = o.name || 'L'; l.position.set(o.x || 0, o.y || 0, o.z || 0);
      sm.addObject(l, sm.rootContainer, false, true);
      return l;
    };

    // Real production wiring: window.studio exists, app.studio does NOT exist!
    window.studio = studio;
    window.engine = engine;
    window.environmentStudio = env;
    window.cameraManager = cm;
    const app = { sceneManager: sm, engine, cameraManager: cm, timelineEngine: timeline, currentShadingMode: 'rendered' };
    const agent = await createAgent(app);
    window.agent = agent;
    const registry = new CommandRegistry({ sceneManager: sm, txManager: agent._tx, agent });
    await syncAgentToolsToRegistry({ commandRegistry: registry, sceneManager: sm, agent });
    await initVideoKernel();

    const blobToBase64 = async (blobUrl) => {
      const buf = new Uint8Array(await (await fetch(blobUrl)).arrayBuffer());
      let bin = '';
      for (let i = 0; i < buf.length; i++) bin += String.fromCharCode(buf[i]);
      return btoa(bin);
    };

    window.__run45D2 = async () => {
      // 1. Real WebM via CommandRegistry + window.agent
      const webmRes = await registry.invokeTool('video.render', [{
        format: 'webm', width: 160, height: 120, fps: 12, startFrame: 0, endFrame: 5, postProcess: false,
      }], { enforcePolicy: true });
      const webmB64 = await blobToBase64(webmRes.data.downloadUrl);
      const discardWebm = await registry.invokeTool('video.discard', [webmRes.data.artifactId], { enforcePolicy: true });

      // 2. Real MP4 attempt (NOT waived by probe alone)
      let mp4Outcome = null;
      try {
        const mp4Res = await registry.invokeTool('video.render', [{
          format: 'mp4', allowWebmFallback: false, width: 160, height: 120, fps: 12, startFrame: 0, endFrame: 5, postProcess: false,
        }], { enforcePolicy: true });
        mp4Outcome = { ok: true, data: mp4Res.data, b64: await blobToBase64(mp4Res.data.downloadUrl) };
        await registry.invokeTool('video.discard', [mp4Res.data.artifactId], { enforcePolicy: true });
      } catch (err) {
        mp4Outcome = { ok: false, code: err?.code, message: err?.message };
      }

      // 3. Independent fallback test (force MP4 unsupported temporarily so fallback executes even on H.264 hosts).
      const origInit = VideoEncoderClient.prototype._initMP4;
      VideoEncoderClient.prototype._initMP4 = async function forceNoMp4() { this.encoder = null; this.error = new Error('forced no H.264'); };
      let fallbackRes = null;
      try {
        const strict = await window.agent.video.render({
          format: 'mp4', allowWebmFallback: false, width: 160, height: 120, startFrame: 0, endFrame: 1,
        });
        if (strict.ok || strict.error?.code !== 'E_UNSUPPORTED') throw new Error(JSON.stringify(strict));
        const fb = await registry.invokeTool('video.render', [{
          format: 'mp4', allowWebmFallback: true, width: 160, height: 120, fps: 12, startFrame: 0, endFrame: 3, postProcess: false,
        }], { enforcePolicy: true });
        fallbackRes = fb.data;
        await registry.invokeTool('video.discard', [fb.data.artifactId], { enforcePolicy: true });
      } finally {
        VideoEncoderClient.prototype._initMP4 = origInit;
      }

      // 4. Two-way lock contention (UI -> Agent E_BUSY, then Agent -> UI E_BUSY)
      const uiLock = acquireVideoExportLock({ engineInstance: engine }, 'video-render-dialog', 'UI render');
      const busyRes = await registry.invokeTool('video.render', [{ width: 160, height: 120, fps: 12, startFrame: 0, endFrame: 2 }], { enforcePolicy: true });
      uiLock.release();
      const agentLock = acquireVideoExportLock({ engineInstance: engine }, 'agent-video-render', 'Agent render');
      let uiFromAgentErr = null;
      try {
        acquireVideoExportLock({ engineInstance: engine }, 'video-render-dialog', 'UI render');
      } catch (e) { uiFromAgentErr = e?.code || e?.message; }
      agentLock.release();

      // 5. Mid-render abort (E_TIMEOUT) + viewport/timeline/lock restoration
      const origAspect = camera.aspect;
      const origFrame = timeline.currentFrame;
      const ac = new AbortController();
      const abortExp = new VideoExportManager({ renderer, scene, camera, rasterRenderer, timeline, engineInstance: engine });
      let abortErr = null;
      try {
        await abortExp.renderVideo({
          format: 'webm', width: 160, height: 120, fps: 12, startFrame: 0, endFrame: 5, postProcess: false, signal: ac.signal,
          onBeforeFrame({ frameIndex }) { if (frameIndex === 1) ac.abort({ code: 'E_TIMEOUT', message: 'timeout mid render' }); },
        });
      } catch (e) { abortErr = { name: e?.name, code: e?.code, typeErr: e instanceof TypeError }; }
      const postAbort = {
        lock: getVideoExportLockState({ engineInstance: engine }),
        aspectMatch: Math.abs(camera.aspect - origAspect) < 1e-6,
        frameMatch: timeline.currentFrame === origFrame,
        playing: timeline.isPlaying,
        running: engine.isRunning,
        controls: engine.controls.enabled,
        suppress: engine._suppressRender,
        overrideSize: engine._renderOverrideSize,
      };

      // 6. Real LookDev apply + audit + light.target Undo/Redo via window.studio
      const hasTarget = () => {
        let found = false;
        sm.rootContainer.traverse((o) => { if (o.userData?.lookdevOwned && o.userData?.lookdevRole === 'target') found = true; });
        return found;
      };
      const applied = await registry.invokeTool('lookdev.apply', ['studio_product', { audit: true }], { enforcePolicy: true });
      const targetBeforeUndo = hasTarget();
      await agent.undo();
      const targetAfterUndo = hasTarget();
      await agent.redo();
      const targetAfterRedo = hasTarget();

      return {
        appStudioUndefined: app.studio === undefined,
        webmRes: webmRes.data, webmB64, discardOk: discardWebm.data?.discarded,
        mp4Outcome, fallbackRes,
        busyCode: busyRes.error?.code, busyOk: busyRes.ok, uiFromAgentErr,
        abortErr, postAbort,
        lookdevOk: applied.ok, lookdevAuditOk: applied.data?.audit?.ok,
        targetBeforeUndo, targetAfterUndo, targetAfterRedo,
        hadHdriAfterRedo: env.hdriEnabled,
      };
    };
    window.__ready = true;
    } catch (err) {
      window.__bootErr = err?.stack || String(err);
    }
  </script>
</body>
</html>`;

function verifyWithFfprobe(filePath, expectedW, expectedH, expectedCodecRe) {
  const raw = execFileSync('ffprobe', [
    '-v', 'error', '-select_streams', 'v:0',
    '-show_entries', 'stream=codec_name,width,height,r_frame_rate,nb_read_frames',
    '-count_frames', '-of', 'json', filePath,
  ], { encoding: 'utf8' });
  const info = JSON.parse(raw).streams?.[0];
  assert.ok(info, 'ffprobe returned no video stream');
  assert.equal(Number(info.width), expectedW);
  assert.equal(Number(info.height), expectedH);
  assert.match(info.codec_name || '', expectedCodecRe);
  assert.equal(Number(info.nb_read_frames), 6);
  const [num, den] = info.r_frame_rate.split('/').map(Number);
  assert.equal(num / den, 12);
  const hashes = execFileSync('ffmpeg', ['-v', 'error', '-xerror', '-i', filePath,
    '-map', '0:v:0', '-f', 'framemd5', '-'], { encoding: 'utf8' })
    .split('\n').filter(line => line && !line.startsWith('#')).map(line => line.split(',').at(-1));
  assert.equal(hashes.length, 6);
  assert.ok(new Set(hashes).size > 1, 'Animation decoded as identical frames');

  return info;
}

const server = await startStaticTestServer({
  rootDir: ROOT,
  coopCoep: true,
  onRequest(req, res) {
    const pathname = (req.url || '/').split('?')[0];
    if (pathname === '/test-45d2.html') {
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cross-Origin-Opener-Policy': 'same-origin',
        'Cross-Origin-Embedder-Policy': 'require-corp',
      });
      res.end(TEST_HTML);
      return true;
    }
    return false;
  },
});
const browser = await launchCdpBrowser({
  webgpu: false,
  startupTimeoutMs: 30000,
  extraArgs: ['--enable-unsafe-swiftshader'],
});
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-45d2-vid-'));
try {
  await browser.navigate(`${server.baseUrl}/test-45d2.html`, 400);
  await browser.evalAsync(`new Promise((resolve, reject) => {
    const deadline = Date.now() + 20000;
    const t = () => {
      if (window.__bootErr) return reject(new Error('Page boot error: ' + window.__bootErr));
      if (window.__ready) return resolve(true);
      if (Date.now() > deadline) return reject(new Error('Page failed to reach window.__ready within 20s'));
      setTimeout(t, 25);
    };
    t();
  })`, 25000);
  const out = await browser.evalAsync(`(async () => {
    const steps = [];
    window.__step = (s) => steps.push(s);
    try { return await window.__run45D2(); }
    catch (e) { throw new Error('__run45D2 failed at [' + steps.join(',') + ']: ' + (e?.stack || e?.message || e)); }
  })()`, 60000);

  assert.equal(out.appStudioUndefined, true, 'Test must NOT fake app.studio');
  assert.equal(out.webmRes.format, 'webm');
  assert.equal(out.webmRes.degraded, false);
  assert.equal(out.webmRes.frameExact, true);
  assert.ok(out.webmRes.downloadUrl?.startsWith('blob:'));
  assert.equal(out.discardOk, true);

  const webmBytes = Buffer.from(out.webmB64, 'base64');
  assert.deepEqual([...webmBytes.subarray(0, 4)], [0x1a, 0x45, 0xdf, 0xa3], 'WebM EBML magic bytes mismatch');
  if (HAS_FFMPEG) {
    const p = path.join(tmpDir, 'out.webm');
    fs.writeFileSync(p, webmBytes);
    const info = verifyWithFfprobe(p, 160, 120, /^(vp8|vp9)$/);
    console.log(`ok   ffprobe/ffmpeg decoded real WebM (${info.codec_name} ${info.width}x${info.height} frames=${info.nb_read_frames} fps=${info.r_frame_rate})`);
  } else {
    console.log('note ffprobe/ffmpeg not installed locally — EBML magic verified; CI runs full decode');
  }

  assert.equal(out.mp4Outcome.ok, true, JSON.stringify(out.mp4Outcome.message || 'MP4 required'));
  assert.equal(out.mp4Outcome.data.frameExact, true);
  {
    const mp4Bytes = Buffer.from(out.mp4Outcome.b64, 'base64');
    assert.equal(mp4Bytes.subarray(4, 8).toString('ascii'), 'ftyp', 'MP4 ftyp box mismatch');
    if (HAS_FFMPEG) {
      const p = path.join(tmpDir, 'out.mp4');
      fs.writeFileSync(p, mp4Bytes);
      const info = verifyWithFfprobe(p, 160, 120, /^h264$/);
      console.log(`ok   ffprobe/ffmpeg decoded real MP4 (${info.codec_name} ${info.width}x${info.height} frames=${info.nb_read_frames})`);
    }
  }

  assert.equal(out.fallbackRes.format, 'webm');
  assert.equal(out.fallbackRes.degraded, true);
  assert.equal(out.fallbackRes.fallbackReason, 'mp4-encoder-unsupported');
  assert.equal(out.busyOk, false);
  assert.equal(out.busyCode, 'E_BUSY');
  assert.equal(out.uiFromAgentErr, 'E_BUSY');
  assert.equal(out.abortErr.name, 'AbortError');
  assert.equal(out.abortErr.code, 'E_TIMEOUT');
  assert.equal(out.abortErr.typeErr, false);
  assert.deepEqual(out.postAbort, {
    lock: { locked: false, owner: null, label: null, startedAt: null },
    aspectMatch: true, frameMatch: true, playing: true, running: true, controls: true, suppress: false, overrideSize: null,
  });
  assert.equal(out.lookdevOk, true);
  assert.equal(out.lookdevAuditOk, true);
  assert.equal(out.targetBeforeUndo, true);
  assert.equal(out.targetAfterUndo, false);
  assert.equal(out.targetAfterRedo, true);
  assert.equal(out.hadHdriAfterRedo, true);
  // Exercise the real application entry point, including Mocap's live recorder path.
  await browser.navigate(server.baseUrl + '/index.html', 300);
  const appResult = await browser.evalAsync(`(async () => {
    for (let i = 0; i < 300 && !window.agent; i++) await new Promise(r => setTimeout(r, 100));
    const { agent, app, mocapUI } = window;
    const engine = app.engine;
    const { acquireVideoExportLock, getVideoExportLockState } = await import('/js/render/video-export.js');
    const ui = Object.create(mocapUI);
    ui._getAudioSource = () => null;
    ui._log = ui._stopSyncLoop = () => {};
    ui.retargeter = { currentClip: {duration: 0.2}, pause() {}, seek() {}, setLoopRepeat() {} };
    const opts = { format:'webm-vp9', liveStream:true, autoFrame:false };
    const key = {engineInstance:engine};
    const original = engine.renderer.setSize;
    let writes = 0;
    engine.renderer.setSize = function(...args) { writes++; return original.apply(this, args); };
    const lock = acquireVideoExportLock(key, 'agent-mcp');
    try {
      if (await ui.renderVideo(opts) || ui.lastRenderDiagnostics?.code !== 'E_BUSY' || writes) {
        throw new Error('Busy recorder touched viewport or missed E_BUSY');
      }
    } finally {
      lock.release();
      engine.renderer.setSize = original;
    }
    const capture = HTMLCanvasElement.prototype.captureStream;
    let held = false;
    HTMLCanvasElement.prototype.captureStream = () => {
      held = getVideoExportLockState(key).locked;
      throw new Error('capture setup failed');
    };
    try { await ui.renderVideo(opts); }
    finally { HTMLCanvasElement.prototype.captureStream = capture; }
    if (!held || ui.lastRenderDiagnostics.stage !== 'setup' || getVideoExportLockState(key).locked || ui._isRendering) {
      throw new Error('Mocap setup failure leaked ownership');
    }
    // Keep the real MediaRecorder and canvas. Only the motion source is synthetic.
    Object.assign(ui.retargeter, { playOnceFromStart() {}, currentClip: {duration: 1} });
    ui._updateFollowCamera = () => {};
    const abort = new AbortController();
    const live = ui.renderVideo({ ...opts, signal:abort.signal });
    for (let i = 0; i < 100 && !ui._isRendering; i++) await new Promise(r => setTimeout(r, 5));
    const busy = await agent.video.render({width:160,height:120,startFrame:1,endFrame:2});
    abort.abort();
    const recorded = await live;
    if (busy.error?.code !== 'E_BUSY' || recorded || ui.lastRenderDiagnostics.status !== 'cancelled'
        || getVideoExportLockState(key).locked || ui._isRendering) throw new Error('Live recorder contention / cancel failed');
    const rt = window.studio._getLookDevRuntime();
    const env = rt._getEnvStudio();
    env.enableHdri(false);
    env.setEnvironmentIntensity(0.37);
    env.setEnvironmentRotation(17);
    const snapshot = () => JSON.stringify(rt._captureEnvironmentState());
    const before = snapshot();
    const applied = await agent.lookdev.apply('studio_product', {audit:true});
    const after = snapshot();
    const undo = await agent.undo();
    if (snapshot() !== before) throw new Error('LookDev Undo changed environment parameters');
    if (!(await agent.redo()).ok || snapshot() !== after) throw new Error('LookDev Redo drift');
    if (!(await agent.undo()).ok || snapshot() !== before) throw new Error('Repeated LookDev Undo drift');
    let disposed = false;
    const source = { dispose() { disposed = true; } };
    env.customHdrSource = source;
    const blocked = await agent.lookdev.apply('studio_product');
    if (blocked.error?.code !== 'E_UNSUPPORTED' || disposed || env.customHdrSource !== source || snapshot() !== before) {
      throw new Error('LookDev may discard an imported HDR source');
    }
    env.customHdrSource = null;
    const video = await agent.video.render({width:160,height:120,fps:12,startFrame:1,endFrame:3,postProcess:false});
    return [applied.ok, applied.data?.audit?.ok, undo.ok, video.ok, video.data?.frameCount];
  })()`, 60000);
  assert.deepEqual(appResult, [true, true, true, true, 3]);
  console.log('ALL TRACK 4.5D-2 CHROMIUM VIDEO & LOOKDEV CHECKS PASSED');
} catch (err) {
  if (browser.pageErrors.length) console.error('PAGE_ERRORS:', browser.pageErrors);
  if (browser.consoleErrors.length) console.error('CONSOLE_ERRORS:', browser.consoleErrors);
  throw err;
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
  await browser.close().catch(() => {});
  await server.close().catch(() => {});
}

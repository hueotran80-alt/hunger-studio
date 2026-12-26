#!/usr/bin/env node
/**
 * Track 3.9 Core Stabilization Regression Suite
 * Verifies:
 *   - 3.9.3 (P1): SkinnedMesh world-transform parity vs Three.js r187 (Mannequin_CC0, Bot_CC0, VRM,
 *     1-bone + morph + negative scale Attached/Detached, Walk anim, ABI/refit/legacy, idempotence, 0 mutation)
 *   - 3.9.4 (P1): FrameSource helper hiding (WebGPU TSL + WebGL fallback), Bloom look-dev, transparent, ortho, throw restore
 *   - 3.9.6 (P2): PathTraceRenderManager real 4K dynamic resolution negotiation (3840x2160, not 1885x1060)
 *   - 3.9.8: Director WebM repeated recordings (portrait/landscape/ortho) & empty-blob rejection
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { startStaticTestServer, launchCdpBrowser, findChromeBinary, handlePrerequisiteMissing } from './helpers/chrome-cdp-harness.mjs';

await import('./three-resolve-hooks.mjs');
const THREE = await import('three');
const { GLTFLoader } = await import('three/addons/loaders/GLTFLoader.js');
const { packSceneForRust, packSceneToRustAbi, packSceneGeometryForRefit } = await import('../js/render/scene-abi-adapter.js');
const { RenderKernel, loadKernelBytes, renderRust } = await import('../js/render/rust-render-bridge.js');

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let passed = 0;

// --- Part 1: Offline Track 3.9.3 SkinnedMesh Transformation Invariants ---
const kernel = await RenderKernel.create(await loadKernelBytes());

function verifySkinnedFixture(label, scene, meshes) {
  scene.updateMatrixWorld(true);
  const cam = new THREE.PerspectiveCamera(45, 1, 0.1, 100);
  const snapshots = meshes.map((m) => ({
    mesh: m,
    bind: m.bindMatrix.elements.slice(),
    bindInv: m.bindMatrixInverse.elements.slice(),
    boneInvs: m.skeleton.boneInverses.map((b) => b.elements.slice()),
  }));

  const packed = packSceneForRust({ scene, camera: cam, width: 64, height: 64 });
  const packedRepeat = packSceneForRust({ scene, camera: cam, width: 64, height: 64 });
  const abiPacked = packSceneToRustAbi(kernel, { scene, camera: cam, width: 64, height: 64, buildCpuScene: true });
  const refit = packSceneGeometryForRefit({ scene, camera: cam, width: 64, height: 64, prevPacked: packed });

  for (const s of snapshots) {
    for (let i = 0; i < 16; i++) {
      assert.ok(Math.abs(s.mesh.bindMatrix.elements[i] - s.bind[i]) < 1e-6, `${label}: mutated bindMatrix`);
      assert.ok(Math.abs(s.mesh.bindMatrixInverse.elements[i] - s.bindInv[i]) < 1e-6, `${label}: mutated bindMatrixInverse`);
    }
    s.mesh.skeleton.boneInverses.forEach((b, bi) => {
      for (let i = 0; i < 16; i++) assert.ok(Math.abs(b.elements[i] - s.boneInvs[bi][i]) < 1e-6, `${label}: mutated boneInverse`);
    });
  }

  assert.strictEqual(abiPacked.triCount, packed.triCount, `${label}: ABI triCount mismatch`);
  assert.ok(refit && refit.pos.length === packed.pos.length, `${label}: refit len mismatch`);
  for (let i = 0; i < Math.min(36, packed.pos.length); i++) {
    assert.strictEqual(packedRepeat.pos[i], packed.pos[i], `${label}: pack not idempotent`);
    assert.ok(Math.abs(refit.pos[i] - packed.pos[i]) < 1e-4, `${label}: refit != full pack at [${i}]`);
  }

  // Verify first vertex of first skinned mesh against Three.js getVertexPosition().applyMatrix4(matrixWorld)
  const m0 = meshes[0];
  const vi0 = m0.geometry.index ? m0.geometry.index.getX(0) : 0;
  const expected = m0.getVertexPosition(vi0, new THREE.Vector3()).applyMatrix4(m0.matrixWorld);
  assert.ok(Math.abs(packed.pos[0] - expected.x) < 1e-4 && Math.abs(packed.pos[1] - expected.y) < 1e-4 && Math.abs(packed.pos[2] - expected.z) < 1e-4,
    `${label}: world pos [${packed.pos[0].toFixed(4)},${packed.pos[1].toFixed(4)},${packed.pos[2].toFixed(4)}] != expected [${expected.x.toFixed(4)},${expected.y.toFixed(4)},${expected.z.toFixed(4)}]`);

  passed++;
  console.log(`ok   3.9.3 SkinnedMesh (${label}) — exact Three.js parity & 0 mutation`);
}

async function loadGltf(rel) {
  const b = fs.readFileSync(path.join(ROOT, rel));
  return new GLTFLoader().parseAsync(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength), '');
}

// 1a. Mannequin_CC0 (translated +2, rotated, animated) & multi-character scene
{
  const g1 = await loadGltf('models/Mannequin_CC0.glb');
  const g2 = await loadGltf('models/Bot_CC0.glb');
  const s1 = [], s2 = [];
  g1.scene.traverse((o) => { if (o.isSkinnedMesh) s1.push(o); });
  g2.scene.traverse((o) => { if (o.isSkinnedMesh) s2.push(o); });
  g1.scene.position.set(2, 0.5, -1);
  g1.scene.rotation.set(0.15, 0.6, 0);
  if (g1.animations?.length) {
    const mx = new THREE.AnimationMixer(g1.scene); mx.clipAction(g1.animations[0]).play(); mx.update(0.35);
  }
  const scSingle = new THREE.Scene(); scSingle.add(g1.scene);
  verifySkinnedFixture('Mannequin_CC0 +2 translation + Walk anim', scSingle, s1);

  g2.scene.position.set(-3, 0, 1.5); g2.scene.scale.set(1.2, 0.85, 1.4);
  const scBot = new THREE.Scene(); scBot.add(g2.scene);
  verifySkinnedFixture('Bot_CC0 scaled + translated', scBot, s2);

  // Nested parent + multiple characters
  const scMulti = new THREE.Scene();
  const group = new THREE.Group(); group.position.set(1, 0, 0); group.add(g1.scene);
  scMulti.add(group, g2.scene);
  verifySkinnedFixture('Multi-character nested parent', scMulti, [...s1, ...s2]);
}

// 1b. Synthetic VRM fixture
if (fs.existsSync(path.join(ROOT, 'tests/fixtures/vrm1_synthetic.vrm'))) {
  const gv = await loadGltf('tests/fixtures/vrm1_synthetic.vrm');
  const sv = [];
  gv.scene.traverse((o) => { if (o.isSkinnedMesh) sv.push(o); });
  gv.scene.position.set(-1.5, 0.2, 0.8);
  const scVrm = new THREE.Scene(); scVrm.add(gv.scene);
  verifySkinnedFixture('VRM1 synthetic fixture translated', scVrm, sv);
}

// 1c. 1-bone + morph targets + negative non-uniform scale + DetachedBindMode + normals check
{
  const geo = new THREE.BoxGeometry(1, 1, 1);
  const nv = geo.attributes.position.count;
  const sw = new Float32Array(nv * 4); for (let i = 0; i < nv; i++) sw[i * 4] = 1;
  geo.setAttribute('skinIndex', new THREE.Uint16BufferAttribute(new Uint16Array(nv * 4), 4));
  geo.setAttribute('skinWeight', new THREE.Float32BufferAttribute(sw, 4));
  const mp = new Float32Array(nv * 3); for (let i = 0; i < nv; i++) mp[i * 3] = 0.25;
  geo.morphAttributes.position = [new THREE.BufferAttribute(mp, 3)];
  geo.morphTargetsRelative = true;
  const bone = new THREE.Bone(); bone.position.set(0, 1, 0);
  const mesh = new THREE.SkinnedMesh(geo, new THREE.MeshStandardMaterial());
  mesh.morphTargetInfluences = [0.5]; mesh.add(bone); mesh.bind(new THREE.Skeleton([bone]));
  const parent = new THREE.Group(); parent.position.set(2, 0, 0); parent.scale.set(-1, 2, 1); parent.add(mesh);
  const sc = new THREE.Scene(); sc.add(parent);
  verifySkinnedFixture('1-bone + morph + negative scale Attached', sc, [mesh]);
  mesh.bindMode = THREE.DetachedBindMode; mesh.position.set(3, -1, 0.5);
  verifySkinnedFixture('1-bone + morph + DetachedBindMode', sc, [mesh]);
}
kernel.free?.();

// The camera sees only the front of the cube. A lamp directly above it
// leaves that face black, so dimensions alone could pass on an empty image.
function tracingFixture(THREE) {
  const scene = new THREE.Scene();
  scene.add(new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial({ color: 0xdd3333 })));
  const light = new THREE.PointLight(0xffffff, 8);
  light.position.set(0, 3, 3);
  scene.add(light);
  const camera = new THREE.PerspectiveCamera(45, 16 / 9, 0.1, 100);
  camera.position.set(0, 0, 5);
  camera.updateMatrixWorld(true);
  return { scene, camera };
}

function checkCube(center, corner) {
  const [r, g, b, a] = center;
  assert.ok(a > 240 && r > 25 && r > Math.max(g, b) + 10 && r > corner[0] + 10,
    `Expected a lit red cube on a dark background, got center=${center}, corner=${corner}`);
}

// Exercise the same fixture on runners without hardware WebGPU.
{
  const width = 320, height = 180;
  const packed = packSceneForRust({ ...tracingFixture(THREE), width, height });
  const { rgba } = await renderRust(packed, { width, height, samples: 1, denoise: false, threads: 1 });
  const mid = 4 * (width * (height / 2) + width / 2);
  checkCube(rgba.slice(mid, mid + 4), rgba.slice(0, 4));
  passed++;
  console.log('ok   3.9.6 Rust 320x180 fixture — visible front face');
}

if (process.argv.includes('--offline')) {
  console.log(`\nALL ${passed} OFFLINE TRACK 3.9 CHECKS PASSED`);
  process.exit(0);
}

const chromeBin = findChromeBinary();
const findBin = (name) => [name, `/usr/local/bin/${name}`, `/opt/homebrew/bin/${name}`].find((p) => {
  try { execFileSync(p, ['-version'], { stdio: 'ignore' }); return true; } catch { return false; }
});
const ffprobeBin = findBin('ffprobe');
const ffmpegBin = findBin('ffmpeg');
if (!chromeBin || !ffprobeBin || !ffmpegBin) {
  handlePrerequisiteMissing(`Track 3.9 browser/FFmpeg prerequisites missing (Chrome=${Boolean(chromeBin)}, ffprobe=${Boolean(ffprobeBin)}, ffmpeg=${Boolean(ffmpegBin)})`);
}

const dirOut = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-t39-dir-'));
const uploads = [];
const srv = await startStaticTestServer({
  rootDir: ROOT,
  onRequest(req, res) {
    if (req.method === 'POST' && req.url === '/api/agent/upload') {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        const bytes = Buffer.from(parsed.fileData || '', 'base64');
        const dst = path.join(dirOut, path.basename(parsed.fileName || 'dir.webm'));
        fs.writeFileSync(dst, bytes);
        uploads.push({ fileName: parsed.fileName, bytes: bytes.length, filePath: dst });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, fileName: parsed.fileName }));
      });
      return true;
    }
    return false;
  },
});

const browser = await launchCdpBrowser({ chromeBin, prefix: 'wbs-t39-browser-' });
try {
  await browser.navigate(`${srv.baseUrl}/index.html`, 1500);

  // Part 2: Track 3.9.4 (WebGPU + WebGL helper hiding & look-dev), Track 3.9.6 (4K limits), Track 3.9.8 (Director WebM)
  const res = await browser.evalAsync(`(async () => {
    const THREE = await import('three');
    const THREE_GPU = await import('three/webgpu');
    const { RasterRenderer } = await import('/js/render/raster-renderer.js');
    const { FrameSource } = await import('/js/render/frame-source.js');
    const { PathTraceRenderManager } = await import('/js/render/pathtrace-render.js');
    const { RapidStudio } = await import('/js/scripting/rapid-api.js');

    // 3.9.4 WebGPU TSL helper hiding + Bloom glow + stage preservation + exception restore
    const c = document.createElement('canvas'); c.width = 96; c.height = 96;
    const gpuRenderer = new THREE_GPU.WebGPURenderer({ canvas: c, antialias: false, alpha: true });
    await gpuRenderer.init(); gpuRenderer.setPixelRatio(1); gpuRenderer.setSize(96, 96, false);
    const sc = new THREE_GPU.Scene(); sc.background = new THREE_GPU.Color(0x000000);
    const cam = new THREE_GPU.PerspectiveCamera(45, 1, 0.1, 100); cam.position.set(0, 0, 5);
    const grid = new THREE_GPU.Mesh(new THREE_GPU.PlaneGeometry(10, 10), new THREE_GPU.MeshBasicMaterial({ color: 0xff0000 }));
    grid.name = 'Floor_Grid'; grid.userData.isHelper = true; sc.add(grid);
    const stage = new THREE_GPU.Mesh(new THREE_GPU.PlaneGeometry(4, 4), new THREE_GPU.MeshBasicMaterial({ color: 0x002244 }));
    stage.name = 'Studio_Cyclorama_Backdrop'; stage.userData.isRenderableStage = true; stage.position.z = -2; sc.add(stage);
    const raster = new RasterRenderer({ renderer: gpuRenderer, scene: sc, camera: cam, preset: 'studio' });

    const sampleGpu = async (opts) => {
      const fsObj = new FrameSource({ renderer: gpuRenderer, scene: sc, camera: cam, rasterRenderer: raster, width: 96, height: 96, ...opts });
      await fsObj.init();
      const out = await fsObj.captureFrameAsync({ createVideoFrame: false, needPixels: true });
      const mid = Array.from(out.pixelBuffer.slice((48 * 96 + 48) * 4, (48 * 96 + 48) * 4 + 4));
      const near = Array.from(out.pixelBuffer.slice((48 * 96 + 34) * 4, (48 * 96 + 34) * 4 + 4));
      fsObj.dispose();
      return { mid, near };
    };
    const gpuOff = await sampleGpu({ postProcess: false, preset: 'fast' });
    const gpuOn = await sampleGpu({ postProcess: true, preset: 'studio' });

    const bloomBox = new THREE_GPU.Mesh(new THREE_GPU.BoxGeometry(0.8, 0.8, 0.8), new THREE_GPU.MeshBasicMaterial({ color: new THREE_GPU.Color(8, 8, 8) }));
    sc.add(bloomBox); sc.remove(stage);
    const fastBloom = await sampleGpu({ postProcess: false, preset: 'fast' });
    const studioBloom = await sampleGpu({ postProcess: true, preset: 'studio' });
    const transOut = await sampleGpu({ postProcess: true, transparent: true });
    raster.postProcessing?.dispose?.(); gpuRenderer.dispose();

    // 3.9.4 WebGL fallback helper hiding
    const glCanvas = document.createElement('canvas'); glCanvas.width = 64; glCanvas.height = 64;
    const glRenderer = new THREE.WebGLRenderer({ canvas: glCanvas, preserveDrawingBuffer: true, alpha: true });
    glRenderer.setClearColor(0x000000, 0);
    const glSc = new THREE.Scene(); glSc.background = null;
    const glGrid = new THREE.Mesh(new THREE.PlaneGeometry(10, 10), new THREE.MeshBasicMaterial({ color: 0xff0000 }));
    glGrid.name = 'Floor_Grid'; glGrid.userData.isHelper = true; glSc.add(glGrid);
    const glFs = new FrameSource({ renderer: glRenderer, scene: glSc, camera: cam, rasterRenderer: new RasterRenderer({ renderer: glRenderer, scene: glSc, camera: cam, preset: 'fast' }), width: 64, height: 64, postProcess: false, transparent: false });
    await glFs.init();
    const glCap = glFs.captureFrame({ createVideoFrame: false, needPixels: true });
    const glMid = Array.from(glCap.pixelBuffer.slice((32 * 64 + 32) * 4, (32 * 64 + 32) * 4 + 4));
    glFs.dispose(); glRenderer.dispose();

    // 3.9.6 Real PathTraceRenderManager 4K 1x resolution negotiation
    const { scene: ptSc, camera: ptCam } = (${tracingFixture.toString()})(THREE);
    const ptMgr = new PathTraceRenderManager({
      engine: { scene: ptSc, camera: ptCam, renderer: { getSize: (v) => v.set(3840, 2160), toneMapping: THREE.AgXToneMapping, toneMappingExposure: 1 } },
      sceneManager: { rootContainer: ptSc },
    });
    let pt;
    try {
      const out = await ptMgr.render({ engine: 'webgpu', scale: 1, samples: 1, denoise: false });
      const { width, height, renderWidth, renderHeight, upscaled, engine, canvas } = out;
      const ctx = canvas.getContext('2d');
      const pixel = (x, y) => Array.from(ctx.getImageData(x, y, 1, 1).data);
      pt = { width, height, renderWidth, renderHeight, upscaled, engine,
        center: pixel(width / 2, height / 2), corner: pixel(0, 0) };
    } finally {
      ptMgr.dispose();
    }

    // 3.9.8 Director WebM repeated stress (cold portrait, warm landscape, orthographic, short & long) with animated moving target
    const app = window.app;
    const api = window.studio || new RapidStudio();
    const movBox = new THREE.Mesh(new THREE.BoxGeometry(1.4, 1.4, 1.4), new THREE.MeshBasicMaterial({ color: 0xff3030 }));
    app.engine.scene.add(movBox);
    const dirRuns = [];
    for (const cfg of [
      { fileName: 'dir_cold_portrait.webm', duration: 0.25, fps: 12, width: 240, height: 320, ortho: false },
      { fileName: 'dir_warm_landscape.webm', duration: 0.25, fps: 12, width: 320, height: 240, ortho: false },
      { fileName: 'dir_ortho_portrait.webm', duration: 0.25, fps: 12, width: 240, height: 320, ortho: true },
      { fileName: 'dir_long_landscape.webm', duration: 1.0, fps: 15, width: 320, height: 240, ortho: false },
    ]) {
      const prevCam = app.engine.camera;
      const testCam = cfg.ortho
        ? new THREE.OrthographicCamera(-2, 2, 2, -2, 0.1, 100)
        : new THREE.PerspectiveCamera(45, cfg.width / cfg.height, 0.1, 100);
      testCam.position.set(0, 0, 5); testCam.lookAt(0, 0, 0);
      app.engine.camera = testCam;
      const r = await api.recordDirectorWebM({
        duration: cfg.duration, fps: cfg.fps, width: cfg.width, height: cfg.height, fileName: cfg.fileName,
        onFrame: (t) => { movBox.position.set(-1.5 + (3.0 * t) / cfg.duration, 0, 0); },
      });
      const orthoRestored = cfg.ortho ? (Math.abs(testCam.right - testCam.left - 4 * (cfg.width / cfg.height)) > 0.01) : true;
      app.engine.camera = prevCam;
      dirRuns.push({ ...cfg, ok: r.ok, size: r.size, frames: r.frames, orthoRestored });
    }
    app.engine.scene.remove(movBox); movBox.geometry.dispose(); movBox.material.dispose();

    // Verify recordDirectorWebM rejects if encoder produces 0-byte blob (never ok:true on empty blob)
    const { VideoEncoderClient } = await import('/js/render/video-encoder.js');
    const origFinalize = VideoEncoderClient.prototype.finalize;
    VideoEncoderClient.prototype.finalize = async () => new Blob([], { type: 'video/webm' });
    let rejectedEmpty = false;
    try { await api.recordDirectorWebM({ duration: 0.15, fps: 12, width: 128, height: 128, fileName: 'empty.webm' }); } catch { rejectedEmpty = true; }
    VideoEncoderClient.prototype.finalize = origFinalize;

    // Verify MocapUI._canRunLiveAudioContext rejects headless no-sink AudioContext (state='running', currentTime=0)
    const { MocapUI } = await import('/js/ui/mocap-ui.js');
    const origAudioCtx = window.AudioContext;
    const origWebkitAudioCtx = window.webkitAudioContext;
    let frozenRes = null;
    let tickingRes = null;
    try {
      const makeCtx = (advance) => class MockAudioCtx {
        constructor() { this.state = 'running'; this._t0 = performance.now(); this.destination = {}; }
        get currentTime() { return advance ? (performance.now() - this._t0) / 1000 : 0; }
        createGain() { return { gain: { value: 0 }, connect() {}, disconnect() {} }; }
        async resume() { return undefined; }
        async close() { this.state = 'closed'; }
      };
      window.AudioContext = makeCtx(false); window.webkitAudioCtx = window.AudioContext;
      frozenRes = await MocapUI.prototype._canRunLiveAudioContext();
      window.AudioContext = makeCtx(true); window.webkitAudioContext = window.AudioContext;
      tickingRes = await MocapUI.prototype._canRunLiveAudioContext();
    } finally {
      window.AudioContext = origAudioCtx;
      window.webkitAudioContext = origWebkitAudioCtx;
    }

    return {
      gpuOffMid: gpuOff.mid, gpuOnMid: gpuOn.mid, gridVisibleAfter: grid.visible,
      fastNear: fastBloom.near, studioNear: studioBloom.near, transCornerA: transOut.near[3],
      glMid, pt, dirRuns, rejectedEmpty,
      frozenRes, tickingRes,
    };
  })()`, 180000);

  assert.ok(res.gpuOffMid[0] < 10 && res.gpuOffMid[2] > 10, `Helper leaked on postProcess=false: ${res.gpuOffMid}`);
  assert.ok(res.gpuOnMid[0] < 10 && res.gpuOnMid[2] > 10, `Helper leaked on postProcess=true: ${res.gpuOnMid}`);
  assert.strictEqual(res.gridVisibleAfter, true);
  assert.ok(res.studioNear[0] > res.fastNear[0] + 20, `TSL Bloom failed: studio=${res.studioNear} fast=${res.fastNear}`);
  assert.strictEqual(res.transCornerA, 0, 'Transparent alpha failed');
  assert.deepStrictEqual(res.glMid, [0, 0, 0, 0], `WebGL helper leaked: ${res.glMid}`);
  passed++;
  console.log('ok   3.9.4 FrameSource helper hiding, stage preservation & WebGPU TSL Bloom parity');

  const { width, height, renderWidth, renderHeight, upscaled, engine, center, corner } = res.pt;
  assert.deepEqual([width, height, renderWidth, renderHeight, upscaled, engine], [3840, 2160, 3840, 2160, false, 'webgpu']);
  checkCube(center, corner);
  passed++;
  console.log(`ok   3.9.6 PathTraceRenderManager 4K 1x ${width}x${height}, center=${center}, corner=${corner}`);

  assert.strictEqual(res.rejectedEmpty, true, 'recordDirectorWebM must throw on 0-byte blob');
  assert.strictEqual(res.frozenRes, false, 'MocapUI._canRunLiveAudioContext must return false when currentTime stays 0');
  assert.strictEqual(res.tickingRes, true, 'MocapUI._canRunLiveAudioContext must return true when currentTime advances');
  assert.strictEqual(uploads.length, 4);
  for (let idx = 0; idx < res.dirRuns.length; idx++) {
    const d = res.dirRuns[idx];
    const up = uploads[idx];
    assert.ok(d.ok && d.size > 0 && d.frames === Math.round(d.duration * d.fps) && d.orthoRestored, `Director WebM failed: ${JSON.stringify(d)}`);
    const probe = JSON.parse(execFileSync(ffprobeBin, ['-v', 'error', '-show_streams', '-show_frames', '-of', 'json', up.filePath], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 }));
    const st = probe.streams.find((s) => s.codec_type === 'video');
    const vFrames = (probe.frames || []).filter((fr) => fr.media_type === 'video');
    assert.strictEqual(st.width, d.width); assert.strictEqual(st.height, d.height);
    assert.strictEqual(st.color_space, 'bt709'); assert.strictEqual(st.color_transfer, 'bt709'); assert.strictEqual(st.color_primaries, 'bt709');
    assert.strictEqual(vFrames.length, d.frames, `${d.fileName} FFprobe decoded ${vFrames.length} != reported ${d.frames}`);
    let prevPts = -1;
    for (const fr of vFrames) {
      const pts = Number(fr.pts_time ?? 0);
      assert.ok(Number.isFinite(pts) && pts > prevPts, `${d.fileName} non-monotonic PTS: ${pts} <= ${prevPts}`);
      prevPts = pts;
    }
    const raw = execFileSync(ffmpegBin, ['-v', 'error', '-i', up.filePath, '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'], { maxBuffer: 64 * 1024 * 1024 });
    const fb = d.width * d.height * 3;
    let firstLastDiff = 0;
    const step = Math.max(4, Math.floor(fb / 4000)) * 3;
    const lastBase = (vFrames.length - 1) * fb;
    for (let o = 0; o < fb; o += step) firstLastDiff += Math.abs(raw[o] - raw[lastBase + o]);
    assert.ok(firstLastDiff > 200, `${d.fileName} first/last frame frozen (diff=${firstLastDiff})`);
  }
  passed++;
  console.log(`ok   3.9.8 Director WebM 4/4 FFprobe-verified (${res.dirRuns.map((d) => `${d.fileName}:${d.frames}f`).join(', ')}) + motion + bt709 + empty-blob rejection + MocapUI live-audio clock guard`);
} finally {
  await browser.close();
  await srv.close();
  fs.rmSync(dirOut, { recursive: true, force: true });
}

console.log(`\nALL ${passed} TRACK 3.9 REGRESSION CHECKS PASSED`);

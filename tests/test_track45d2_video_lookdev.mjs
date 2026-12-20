#!/usr/bin/env node
/**
 * Track 4.5D-2 Runtime Verification Suite:
 *  - VID-01: Canonical shared VideoExportLock (two-way contention across VideoExportManager,
 *            RapidStudio.recordDirectorWebM, Agent), safe AbortError (no DOMException.code),
 *            post-await abort checks, playback/camera/viewport restoration even if cleanup throws.
 *  - VID-02: RapidLookDevRuntime reuse via window.studio (getStudio(), NO app.studio!),
 *            foreign-batch removal by identity + partial rollback + next-tx recovery,
 *            throw-on-ok:false inside TxManager, light.target Undo/Redo, explicit & backfill tx.
 *  - VID-03: Bounded VideoArtifactRegistry (E_TOO_LARGE, FIFO revoke, discard, honest audioStatus,
 *            default webm, rejects save_path).
 *  - VID-04: Independent CommandRegistry policy/txMode, adapter assertWritable probe, Python<->Edge parity.
 */
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as THREE from 'three';

import { createAgent as defaultCreateAgent } from '../js/agent/agent-api.js';
import { syncAgentToolsToRegistry } from '../js/agent/agent-registry-sync.js';
import { CommandRegistry } from '../js/core/command-registry.js';
import { SceneManager } from '../js/core/scene-manager.js';
import { LookDevRuntime as DefaultLookDevRuntime } from '../js/core/lookdev-runtime.js';
import {
  VideoExportManager as DefaultVideoExportManager,
  acquireVideoExportLock as defaultAcquireLock,
  getVideoExportLockState as defaultGetLockState,
  createVideoAbortError as defaultCreateAbortError,
} from '../js/render/video-export.js';
import { RapidStudio as DefaultRapidStudio } from '../js/scripting/rapid-api.js';
import { makeSceneFixture, withDomStubs, invokeEdgeMcp, runPythonJson } from './track4/test_helpers.mjs';

function makeEnvAndCameraMocks(scene) {
  const state = {
    hdriEnabled: false, hdriPreset: 'studio-softbox', environmentIntensity: 1, environmentRotation: 0,
    showHdriBackground: false, backgroundBlurriness: 0, skyEnabled: false, skyParams: { turbidity: 6, rayleigh: 1.5 },
    fogEnabled: false, fogParams: { density: 0.028, color: '#98b8d4' },
  };
  const env = {
    ...state,
    enableHdri(v) { this.hdriEnabled = Boolean(v); },
    setHdriPreset(p) { this.hdriPreset = p; },
    setEnvironmentIntensity(v) { this.environmentIntensity = v; },
    setEnvironmentRotation(v) { this.environmentRotation = v; },
    toggleHdriBackground(v) { this.showHdriBackground = Boolean(v); },
    setBackgroundBlurriness(v) { this.backgroundBlurriness = v; },
    enableSky(v, params) { this.skyEnabled = Boolean(v); if (params) this.skyParams = { ...this.skyParams, ...params }; },
    enableFog(v, params) { this.fogEnabled = Boolean(v); if (params) this.fogParams = { ...this.fogParams, ...params }; },
  };
  const cameras = [];
  const cm = {
    cameras,
    getActiveCameraObject: () => cameras[0]?.group || null,
    getCameraEntry: (g) => cameras.find((c) => c.group === g) || null,
    getOptics: () => ({ focalLengthMm: 50, focusDistance: 5, dof: false }),
  };
  return { env, cm };
}

function makeFakeEngine(scene) {
  const size = { x: 800, y: 600 };
  let pixelRatio = 2;
  const renderer = {
    toneMapping: THREE.AgXToneMapping,
    toneMappingExposure: 1.0,
    shadowMap: { needsUpdate: false },
    domElement: { width: 800, height: 600, clientWidth: 800, clientHeight: 600 },
    getSize(out) { out.set(size.x, size.y); return out; },
    setSize(w, h) { size.x = w; size.y = h; },
    getPixelRatio() { return pixelRatio; },
    setPixelRatio(r) { pixelRatio = r; },
    render() {},
  };
  const camera = new THREE.PerspectiveCamera(50, 800 / 600, 0.1, 100);
  const keyLight = new THREE.DirectionalLight(0xffffff, 1.5);
  const engine = {
    renderer,
    scene,
    camera,
    isRunning: true,
    _suppressRender: false,
    _renderOverrideSize: null,
    controls: { enabled: true },
    viewportGovernor: { enabled: true, isNavigating: false, lowFpsProtection: false, settleNow() {} },
    lights: { keyLight, fillLight: null, rimLight: null, ambient: null },
    rasterRenderer: {
      preset: 'studio',
      postProcessing: { settings: { ao: { enabled: true } }, configurePasses(s) { this.settings = { ...this.settings, ...s }; }, setSize() {}, updateCameraAndScene() {} },
      setPreset(p) { this.preset = p; },
    },
    start() { this.isRunning = true; },
    stop() { this.isRunning = false; },
    requestRender() {},
    markShadowDirty() {},
    onResize() {},
    setToneMapping(mode, exposure) {
      if (typeof mode === 'number') this.renderer.toneMapping = mode;
      else if (mode === 'aces') this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
      else if (mode === 'agx') this.renderer.toneMapping = THREE.AgXToneMapping;
      if (Number.isFinite(exposure)) this.renderer.toneMappingExposure = exposure;
    },
    getToneMapping() { return this.renderer.toneMapping === THREE.ACESFilmicToneMapping ? 'aces' : 'agx'; },
    setRenderQuality(preset, opts = {}) {
      this.rasterRenderer.setPreset(preset);
      if (Number.isFinite(opts.exposure)) this.renderer.toneMappingExposure = opts.exposure;
    },
    fitShadowFrustumToScene(opts = {}) {
      if (Number.isFinite(opts.intensity)) keyLight.intensity = opts.intensity;
    },
    _getSize: () => ({ ...size, pixelRatio }),
  };
  return engine;
}

async function setupRealWiring(deps = {}) {
  const fx = makeSceneFixture();
  const realScene = new THREE.Scene();
  const realSm = new SceneManager(realScene);
  const engine = makeFakeEngine(realScene);
  const { env, cm } = makeEnvAndCameraMocks(realScene);
  engine.environmentStudio = env;
  engine.cameraManager = cm;

  const StudioCtor = deps.RapidStudio || DefaultRapidStudio;
  const studio = new StudioCtor({
    scene: realScene, camera: engine.camera, renderer: engine.renderer,
    sceneManager: realSm, engine, THREE,
  });
  studio._lookdevRuntime = null;
  if (deps.LookDevRuntime) {
    // Allow mutation loader to inject mutated LookDevRuntime subclass while keeping RapidLookDevRuntime overrides.
    const rt = new deps.LookDevRuntime(studio, engine);
    rt._isMutatedLookDev = true;
    studio._getLookDevRuntime = () => rt;
  }
  const origAddCamera = studio.addCamera.bind(studio);
  studio.addCamera = (opts = {}) => {
    const g = new THREE.Group();
    g.name = opts.name || 'Camera_LookDev';
    g.position.set(opts.x || 0, opts.y || 0, opts.z || 0);
    realSm.addObject(g, realSm.rootContainer, false, true);
    cm.cameras.push({ group: g, camera: new THREE.PerspectiveCamera() });
    return g;
  };
  studio.addLight = (opts = {}) => {
    let l;
    if (opts.type === 'spot') l = new THREE.SpotLight(opts.color || '#ffffff', opts.intensity ?? 1);
    else if (opts.type === 'directional') l = new THREE.DirectionalLight(opts.color || '#ffffff', opts.intensity ?? 1);
    else if (opts.type === 'area') l = new THREE.RectAreaLight(opts.color || '#ffffff', opts.intensity ?? 1, 2, 2);
    else l = new THREE.PointLight(opts.color || '#ffffff', opts.intensity ?? 1);
    l.name = opts.name || 'LookDevLight';
    l.position.set(opts.x || 0, opts.y || 0, opts.z || 0);
    realSm.addObject(l, realSm.rootContainer, false, true);
    return l;
  };
  studio.auditExposure = () => ({ ok: true, clippedWhiteRatio: 0.001, clippedBlackRatio: 0.002 });
  void origAddCamera;

  // CRITICAL: Mirror production wiring — app.studio is UNDEFINED; window.studio IS set!
  globalThis.window.studio = studio;
  globalThis.window.engine = engine;
  globalThis.window.environmentStudio = env;
  globalThis.window.cameraManager = cm;
  globalThis.window.sceneManager = realSm;

  const timeline = {
    fps: 12, startFrame: 0, endFrame: 10, currentFrame: 3, isPlaying: true,
    pause() { this.isPlaying = false; },
    play() { this.isPlaying = true; },
    seekToFrame(f) { this.currentFrame = f; },
  };
  const app = { sceneManager: realSm, engine, cameraManager: cm, timelineEngine: timeline, currentShadingMode: 'solid' };
  const agent = await (deps.createAgent || defaultCreateAgent)(app);
  const registry = new CommandRegistry({ sceneManager: realSm, txManager: agent._tx, agent });
  const synced = await syncAgentToolsToRegistry({ commandRegistry: registry, sceneManager: realSm, agent });
  assert.equal(synced, 243, `Expected 243 synced tools, got ${synced}`);
  return { fx, realScene, realSm, engine, env, cm, studio, timeline, app, agent, registry };
}

async function runVid01(deps) {
  await withDomStubs(async () => {
    const VEM = deps.VideoExportManager || DefaultVideoExportManager;
    const acquireLock = deps.acquireVideoExportLock || defaultAcquireLock;
    const getLockState = deps.getVideoExportLockState || defaultGetLockState;
    const createAbort = deps.createVideoAbortError || defaultCreateAbortError;
    const { realScene, engine, studio, timeline } = await setupRealWiring(deps);

    // createVideoAbortError must NEVER throw TypeError on DOMException.code.
    const ac0 = new AbortController();
    ac0.abort({ code: 'E_TIMEOUT', message: 'deadline hit' });
    const abErr = createAbort(ac0.signal);
    assert.equal(abErr.name, 'AbortError');
    assert.equal(abErr.code, 'E_TIMEOUT', 'checkVideoAbort/createVideoAbortError must preserve E_TIMEOUT code');

    // Cross-instance lock contention: A holds canonical engine lock -> B rejects E_BUSY without touching state.
    const lockA = acquireLock({ engineInstance: engine }, 'ui-dialog', 'UI render');
    const expB = new VEM({ renderer: engine.renderer, scene: realScene, camera: engine.camera, timeline, engineInstance: engine });
    const snapRunning = engine.isRunning;
    const snapFrame = timeline.currentFrame;
    await assert.rejects(
      () => expB.renderVideo({ width: 64, height: 64, fps: 12, startFrame: 0, endFrame: 1, format: 'png-sequence', previewOnly: true }),
      (e) => e?.code === 'E_BUSY',
      'Second VideoExportManager sharing engine MUST fail with E_BUSY',
    );
    await assert.rejects(
      () => studio.recordDirectorWebM({ duration: 0.2, fps: 12, width: 64, height: 64 }),
      (e) => e?.code === 'E_BUSY',
      'recordDirectorWebM must respect shared engine export lock (E_BUSY)',
    );
    assert.equal(engine.isRunning, snapRunning, 'Loser must NOT mutate engine.isRunning');
    assert.equal(timeline.currentFrame, snapFrame, 'Loser must NOT mutate timeline.currentFrame');
    lockA.release();
    assert.equal(getLockState({ engineInstance: engine }).locked, false);

    const sizeReader = engine.renderer.getSize;
    engine.renderer.getSize = () => { throw new Error('snapshot failure'); };
    try { await assert.rejects(() => expB.renderVideo(), /snapshot failure/); }
    finally { engine.renderer.getSize = sizeReader; }
    assert.equal(getLockState({ engineInstance: engine }).locked, false);
    assert.equal(expB.isExporting, false);
    assert.equal(createAbort({reason:{name:'TimeoutError'}}).code, 'E_TIMEOUT');

    // Post-await abort inside simManager.ensureInit MUST reject E_TIMEOUT without mutating timeline/engine or leaving lock.
    const ac1 = new AbortController();
    let mutatedDuringAbort = false;
    const origPause = timeline.pause.bind(timeline);
    timeline.pause = () => { mutatedDuringAbort = true; return origPause(); };
    const sim = {
      ready: false,
      async ensureInit() { ac1.abort({ code: 'E_TIMEOUT', message: 'timeout in ensureInit' }); this.ready = true; },
      step() {},
    };
    const expAbort = new VEM({ renderer: engine.renderer, scene: realScene, camera: engine.camera, timeline, engineInstance: engine });
    await assert.rejects(
      () => expAbort.renderVideo({
        width: 64, height: 64, fps: 12, startFrame: 0, endFrame: 2,
        format: 'png-sequence', previewOnly: true, stepPhysics: true, simulationManager: sim, signal: ac1.signal,
      }),
      (e) => e?.name === 'AbortError' && e?.code === 'E_TIMEOUT',
      'Abort during ensureInit must reject with AbortError + E_TIMEOUT code',
    );
    assert.equal(mutatedDuringAbort, false, 'Abort after ensureInit must NOT mutate timeline before stopping');
    assert.equal(getLockState({ engineInstance: engine }).locked, false, 'Lock must be released after abort');
    timeline.pause = origPause;

    // Restore playback, camera.aspect, viewportGovernor & release lock even when onResize() throws.
    engine.onResize = () => { throw new Error('resize-boom'); };
    engine.camera.aspect = 16 / 9;
    engine.viewportGovernor.enabled = true;
    engine.controls.enabled = true;
    timeline.currentFrame = 4;
    timeline.isPlaying = true;
    const expThrow = new VEM({ renderer: engine.renderer, scene: realScene, camera: engine.camera, timeline, engineInstance: engine });
    await assert.rejects(
      () => expThrow.renderVideo({
        width: 64, height: 64, fps: 12, startFrame: 0, endFrame: 1, format: 'png-sequence', previewOnly: true,
        onBeforeFrame() { engine.camera.aspect = 0.5; throw new Error('mid-frame-boom'); },
      }),
      /mid-frame-boom/,
    );
    assert.equal(engine.camera.aspect, 16 / 9, 'finally must restore camera.aspect');
    assert.equal(engine.viewportGovernor.enabled, true, 'finally must restore viewportGovernor.enabled');
    assert.equal(engine.controls.enabled, true, 'finally must restore controls.enabled');
    assert.equal(engine.isRunning, true, 'finally must restart engine.isRunning');
    assert.equal(timeline.currentFrame, 4, 'finally must restore timeline.currentFrame');
    assert.equal(timeline.isPlaying, true, 'finally must restore timeline playback');
    assert.equal(getLockState({ engineInstance: engine }).locked, false, 'Lock must release even if onResize throws');
  });
}

async function runVid02(deps) {
  await withDomStubs(async () => {
    const { realSm, engine, env, studio, agent, registry } = await setupRealWiring(deps);
    assert.equal(agent._app?.studio, undefined, 'Must NOT rely on app.studio — reuse getStudio()/window.studio');

    // Foreign batch conflict + partial environment rollback + ownedBatch identity removal.
    const foreignBatch = realSm.beginBatch('ForeignUserBatch');
    foreignBatch.commands.push({ description: 'foreign-op', undo() { throw new Error('MUST NOT UNDO FOREIGN BATCH'); } });
    const origExposure = engine.renderer.toneMappingExposure;
    const origHdri = env.hdriEnabled;
    const origAddLight = studio.addLight;
    studio.addLight = (spec) => {
      // Push a foreign batch on top right before throwing to test removal by identity.
      realSm.beginBatch('InnerForeignBatch');
      void spec;
      throw new Error('light-boom');
    };
    const conflictOut = studio._getLookDevRuntime().apply('studio_product');
    studio.addLight = origAddLight;
    assert.equal(conflictOut.ok, false);
    assert.equal(conflictOut.code, 'E_TX_CONFLICT', 'Foreign batch conflict must return E_TX_CONFLICT');
    assert.deepEqual(
      realSm._batchStack.map((b) => b.description),
      ['ForeignUserBatch', 'InnerForeignBatch'],
      'Both outer and inner foreign batches must stay untouched after ownedBatch splice',
    );
    assert.equal(engine.renderer.toneMappingExposure, origExposure, 'Partial rollback must restore exposure');
    assert.equal(env.hdriEnabled, origHdri, 'Partial rollback must restore environmentStudio.hdriEnabled');
    realSm._batchStack.length = 0; // clear test batches so next tx runs cleanly

    // Apply via CommandRegistry -> pure JSON DTOs, light.target preserved across Undo/Redo, next tx works!
    const res = await registry.invokeTool('lookdev.apply', ['studio_product', { replace: true, audit: true }], { enforcePolicy: true });
    assert.equal(res.ok, true);
    assert.equal(res.data.camera?.isObject3D, undefined, 'lookdev.apply must return JSON DTO, not raw Object3D');
    assert.ok(res.data.lights.length === 3);
    assert.equal(res.data.audit.ok, true);
    const dirLight = res.data.lights.find((l) => l.type === 'directional');
    assert.ok(dirLight && Array.isArray(dirLight.target), 'Directional light DTO must include target');
    const findTargetObj = () => {
      let found = null;
      realSm.rootContainer.traverse((o) => {
        if (!found && o.userData?.lookdevOwned && o.userData?.lookdevRole === 'target') found = o;
      });
      return found;
    };
    const targetObj = findTargetObj();
    assert.ok(targetObj && targetObj.parent, 'LookDev-owned light.target must exist on scene');
    assert.equal(engine.renderer.toneMappingExposure, 1);
    assert.equal(env.hdriEnabled, true);

    await agent.undo();
    assert.equal(env.hdriEnabled, origHdri, 'Undo must restore environmentStudio.hdriEnabled');
    assert.equal(findTargetObj(), null, 'Undo must detach LookDev-owned light.target');
    await agent.redo();
    assert.equal(env.hdriEnabled, true, 'Redo must reapply environmentStudio.hdriEnabled');
    assert.equal(findTargetObj(), targetObj, 'Redo must restore LookDev-owned light.target');

    // Moving LookDev-owned light.target while parent light stays attached must still Undo/Redo!
    const origTargetPos = targetObj.position.toArray();
    await agent._tx.run('MoveLookDevTarget', () => { targetObj.position.set(9, 8, 7); }, { txMode: 'shallow' });
    assert.deepEqual(targetObj.position.toArray(), [9, 8, 7]);
    await agent.undo();
    assert.deepEqual(targetObj.position.toArray(), origTargetPos, 'Undo must restore LookDev-owned light.target position');

    // runtime.apply returning ok:false MUST throw inside reqCtx.mutate and roll back!
    const rt = studio._getLookDevRuntime();
    const origApply = rt.apply.bind(rt);
    rt.apply = (input, opts) => { env.enableFog(true, { density: 0.14 }); return { ok: false, code: 'E_LOOKDEV_APPLY', message: 'forced fail' }; };
    const undoLenBefore = realSm.undoStack.length;
    const failRes = await registry.invokeTool('lookdev.apply', ['archviz_day', {}], { enforcePolicy: true });
    rt.apply = origApply;
    assert.equal(failRes.ok, false);
    assert.equal(failRes.error.code, 'E_LOOKDEV_OP');
    assert.equal(env.fogEnabled, false, 'ok:false inside mutate must throw and trigger TxManager rollback');
    assert.equal(realSm.undoStack.length, undoLenBefore, 'Rolled-back lookdev.apply must not push undo command');

    // Non-explicit outer tx.run + nested lookdev.apply (verifies ancestor captureLookDev backfill!).
    const preHdri = env.hdriEnabled;
    await assert.rejects(() => agent._tx.run('OuterNonExpLookDev', async () => {
      await agent._invokeWithContext('lookdev.apply', ['archviz_day', {}], { ownerToken: agent._tx.activeOwnerToken });
      throw new Error('force-outer-rollback');
    }, { txMode: 'shallow' }), /force-outer-rollback/);
    assert.equal(env.hdriEnabled, preHdri, 'Rollback of non-explicit outer tx must revert LookDev environment state');
  });
}

async function runVid03(deps) {
  await withDomStubs(async () => {
    const { agent, registry } = await setupRealWiring(deps);
    // Reject save_path & invalid format through CommandRegistry.
    const badPath = await registry.invokeTool('video.render', [{ save_path: '/tmp/out.webm' }], { enforcePolicy: true });
    assert.equal(badPath.ok, false);
    assert.equal(badPath.error?.code, 'E_INVALID_ARG', 'save_path must be rejected in 4.5D-2');

    // Oversized / empty error normalization & video.status contract.
    const st = await registry.invokeTool('video.status', [], { enforcePolicy: true, readOnly: true });
    assert.equal(st.ok, true);
    assert.equal(st.data.locked, false);
    assert.equal(st.data.limits.MAX_ARTIFACTS, 8);
    assert.equal((await registry.invokeTool('video.discard', ['vid_missing'], { enforcePolicy: true })).error?.code, 'E_NOT_FOUND');

    // Verify honest audioStatus & default format='webm' via mocked VideoExportManager.renderVideo.
    const VEM = deps.VideoExportManager || DefaultVideoExportManager;
    const origRender = VEM.prototype.renderVideo;
    let seenFormat = null;
    const revoked = [];
    const origRevoke = URL.revokeObjectURL;
    URL.revokeObjectURL = (u) => { revoked.push(u); };
    try {
      VEM.prototype.renderVideo = async function mockRender(opts) {
        seenFormat = opts.format;
        const blob = new Blob([new Uint8Array(64)], { type: 'video/webm' });
        return {
          blob, filename: 'clip.webm', format: 'webm', mimeType: 'video/webm', bytes: 64,
          frameCount: 4, startFrame: 0, endFrame: 3, frameStep: 1, width: 64, height: 64,
          fps: 12, duration: 4 / 12, hasAudio: false, engine: 'raster', colorSpace: 'bt709', renderMs: 5, avgFps: 800,
        };
      };
      const r1 = await registry.invokeTool('video.render', [{ width: 64, height: 64, fps: 12, startFrame: 0, endFrame: 3, includeAudio: true }], { enforcePolicy: true });
      assert.equal(r1.ok, true);
      assert.equal(seenFormat, 'webm', 'Default video.render format must be webm');
      assert.equal(r1.data.audioRequested, true);
      assert.equal(r1.data.hasAudio, false);
      assert.equal(r1.data.audioStatus, 'no-audio-source');
      assert.equal('base64' in r1.data, false, 'video.render must NOT return raw base64');
      assert.equal((await registry.invokeTool('video.discard', [r1.data.artifactId], { enforcePolicy: true })).data.discarded, true);
      assert.equal(revoked.length, 1, 'video.discard must revoke blob URL');

      const ids = [];
      for (let i = 0; i < 9; i++) ids.push((await agent.video.render({})).data.artifactId);
      const active = (await agent.video.status()).data.activeArtifacts;
      assert.deepEqual(active.map(a => a.artifactId), ids.slice(1));
      assert.equal(revoked.length, 2, 'FIFO eviction must revoke the oldest URL');
      for (const id of ids.slice(1)) await agent.video.discard(id);

      // Oversized artifact must fail E_TOO_LARGE without retaining.
      VEM.prototype.renderVideo = async () => ({
        blob: { size: 200 * 1024 * 1024 }, filename: 'huge.webm', format: 'webm', mimeType: 'video/webm',
        bytes: 200 * 1024 * 1024, frameCount: 4, startFrame: 0, endFrame: 3, frameStep: 1,
        width: 64, height: 64, fps: 12, duration: 0.3, hasAudio: false, engine: 'raster',
      });
      const huge = await registry.invokeTool('video.render', [{ width: 64, height: 64, fps: 12 }], { enforcePolicy: true });
      assert.equal(huge.ok, false);
      assert.equal(huge.error?.code, 'E_TOO_LARGE');
      assert.equal((await agent.video.status()).data.artifactCount, 0);
    } finally {
      VEM.prototype.renderVideo = origRender;
      URL.revokeObjectURL = origRevoke;
    }
  });
}

async function runVid04(deps) {
  await withDomStubs(async () => {
    const { agent, registry } = await setupRealWiring(deps);
    const readOnlyIds = ['video.status', 'video.probe', 'lookdev.presets', 'lookdev.read', 'lookdev.validate', 'lookdev.audit'];
    for (const id of readOnlyIds) assert.equal(registry._tools.get(id)?.txMode, 'none', `${id} txMode must be none`);
    assert.equal(registry._tools.get('lookdev.apply')?.txMode, 'deep');
    assert.equal(registry._tools.get('video.render')?.txMode, 'external');
    assert.equal(registry._tools.get('video.discard')?.txMode, 'external');

    for (const id of ['video.render', 'video.discard', 'lookdev.apply']) {
      await assert.rejects(
        () => registry.invokeTool(id, ['x'], { enforcePolicy: true, readOnly: true }),
        (e) => e?.code === 'E_PERMISSION',
      );
    }
    // Adapter-level assertWritable probe bypassing CommandRegistry.
    const direct = await agent._invokeWithContext('video.render', [{ width: 'bad' }], { readOnly: true });
    assert.equal(direct.ok, false);
    assert.equal(direct.error?.code, 'E_PERMISSION', 'Adapter assertWritable must reject readOnly before validation');

    const samples = [
      { action: 'video_status' },
      { action: 'video_probe', options: { width: 640, height: 360, fps: 24 } },
      { action: 'video_render', options: { format: 'webm', width: 320, height: 240, fps: 12, allowWebmFallback: false } },
      { action: 'video_discard', artifact_id: 'vid_123' },
      { action: 'lookdev_presets' },
      { action: 'lookdev_read' },
      { action: 'lookdev_validate', preset: 'studio_product' },
      { action: 'lookdev_apply', preset: 'studio_product', options: { replace: true, audit: false } },
      { action: 'lookdev_audit' },
    ];
    for (const args of samples) {
      const edge = await invokeEdgeMcp('studio_video_lookdev', args);
      const dispatched = edge.dispatched[0];
      const py = runPythonJson(`
import json
import studio_mcp as mcp
a = json.loads(${JSON.stringify(JSON.stringify(args))})
mcp.studio_agent_call = lambda method, args: json.dumps(dict(method=method, args=args))
print(mcp.studio_video_lookdev(**a))
`);
      assert.equal(py.method, dispatched.method, `Method mismatch for ${args.action}`);
      assert.deepEqual(py.args, dispatched.args, `Args mismatch for ${args.action}`);
    }
    await assert.rejects(() => invokeEdgeMcp('studio_video_lookdev', { action: 'video_render', options: { save_path: '/tmp/x.webm' } }));
    await assert.rejects(() => invokeEdgeMcp('studio_video_lookdev', { action: 'video_render', options: { width: true } }));
  });
}

export function createTrack45D2Probes(deps = {}) {
  return [
    { id: 'VID-01', run: () => runVid01(deps) },
    { id: 'VID-02', run: () => runVid02(deps) },
    { id: 'VID-03', run: () => runVid03(deps) },
    { id: 'VID-04', run: () => runVid04(deps) },
  ];
}

if (path.resolve(process.argv[1] || '') === fileURLToPath(import.meta.url)) {
  let passed = 0;
  for (const probe of createTrack45D2Probes()) {
    try {
      await probe.run();
      console.log(`ok   ${probe.id}`);
      passed += 1;
    } catch (err) {
      console.error(`FAIL ${probe.id}\n${err?.stack || err}`);
      process.exitCode = 1;
    }
  }
  console.log(`\n${passed}/4 Track 4.5D-2 probes passed`);
}

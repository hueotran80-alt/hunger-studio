import { showPanel, hidePanel } from '../ui/panel-host.js';
import * as THREE from 'three';
import { buildTracingScene, cloneTracingCamera, getTracingSize } from './pathtrace-scene.js';
import { runWithRenderSubdiv } from '../core/render-subdiv.js';
import { TRACE_LIMITS } from './trace-geometry.js';
import { usesStudioRig } from './studio-lighting.js';

export const PATHTRACE_CAPS = Object.freeze({
  MAX_TRIANGLES: TRACE_LIMITS.maxTriangles,
  MAX_PIXELS: 3840 * 2160,
  MAX_DIMENSION: 3840,
  MAX_SAMPLES: 4096,
  MAX_DURATION_MS: 600000,
  HERO_FRAME_MAX_SAMPLES: 32,
});

// Clone synchronously, then release the live geometry before any GPU or worker wait.
function captureScene(engine, sceneManager, camera) {
  engine.viewportGovernor?.prepareCapture?.(camera || engine.camera);
  const savedLOD = engine.lodManager?.forceLOD0?.();
  try {
    const useRig = usesStudioRig(engine);
    return buildTracingScene({
      scene: engine.scene,
      rootContainer: sceneManager?.rootContainer,
      lightsGroup: useRig ? engine.lights?.group : null,
      fallbackLights: useRig,
      maxTriangles: PATHTRACE_CAPS.MAX_TRIANGLES,
      bakeShaderGraphs: false,
      preserveInstancing: true,
    });
  } finally {
    engine.lodManager?.restoreLODs?.(savedLOD);
  }
}

const VALID_TONEMAPS = new Set(['auto', 'agx', 'aces', 'neutral', 'linear', 'false_color']);

function resolveTonemapOption(tonemap, renderer) {
  const mode = typeof tonemap === 'string' && tonemap.length > 0 ? tonemap : 'auto';
  if (!VALID_TONEMAPS.has(mode)) {
    throw new Error(`Unsupported tonemap "${mode}"; expected auto, agx, aces, neutral, linear, or false_color.`);
  }
  if (mode !== 'auto') return mode;
  if (renderer?.toneMapping === THREE.ACESFilmicToneMapping) return 'aces';
  if (renderer?.toneMapping === THREE.NeutralToneMapping) return 'neutral';
  if (renderer?.toneMapping === THREE.NoToneMapping || renderer?.toneMapping === THREE.LinearToneMapping) return 'linear';
  return 'agx';
}

function resolveTargetDimensions(engine, scale, width, height, limits = null) {
  if (Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0) {
    const w = Math.floor(width);
    const h = Math.floor(height);
    if (w > PATHTRACE_CAPS.MAX_DIMENSION || h > PATHTRACE_CAPS.MAX_DIMENSION) {
      throw new Error(`Dimensions ${w}x${h} exceed the maximum dimension of ${PATHTRACE_CAPS.MAX_DIMENSION} px.`);
    }
    if (w * h > PATHTRACE_CAPS.MAX_PIXELS) {
      throw new Error(`Resolution ${w}x${h} (${w * h} px) exceeds the maximum limit of ${PATHTRACE_CAPS.MAX_PIXELS} px.`);
    }
    return { width: w, height: h };
  }
  const size = engine?.renderer?.getSize ? engine.renderer.getSize(new THREE.Vector2()) : new THREE.Vector2(1280, 720);
  return getTracingSize(size.x, size.y, scale, limits);
}

function linkAbortSignal(ac, signal) {
  if (!signal) return () => {};
  if (signal.aborted) {
    ac.abort();
    return () => {};
  }
  const onAbort = () => ac.abort();
  signal.addEventListener('abort', onAbort, { once: true });
  return () => signal.removeEventListener('abort', onAbort);
}

export class PathTraceRenderManager {
  constructor(app) {
    this.app = app;
    this.engine = app.engine;
    this.busy = false;
    this._cancelled = false;
    this._webgpuTracer = null;
  }

  cancel() {
    this._cancelled = true;
  }

  dispose() {
    try { this._webgpuTracer?.dispose?.(); } catch (_) {}
    this._webgpuTracer = null;
  }

  async render({
    samples = 64,
    scale = 0.5,
    width = null,
    height = null,
    denoise = false,
    onProgress = null,
    onPreview = null,
    engine: engineKind = 'auto',
    threads = 0,
    tonemap = 'auto',
    adaptiveThreshold = 0,
    camera = null,
    upscale = 'off',
    renderScale = null,
    upscaleSharpness = 0.35,
    signal = null,
  } = {}) {
    if (engineKind === 'gpu') {
      throw new Error('Legacy engine "gpu" (three-gpu-pathtracer) was removed in v1.0; use "auto", "webgpu", or "rust".');
    }
    if (!Number.isInteger(samples) || samples < 1 || samples > PATHTRACE_CAPS.MAX_SAMPLES) {
      throw new Error(`Samples must be an integer between 1 and ${PATHTRACE_CAPS.MAX_SAMPLES}.`);
    }
    if (typeof denoise !== 'boolean') {
      throw new Error('Denoise must be true or false.');
    }
    if (tonemap !== undefined && tonemap !== null && !VALID_TONEMAPS.has(tonemap)) {
      throw new Error(`Unsupported tonemap "${tonemap}"; expected auto, agx, aces, neutral, linear, or false_color.`);
    }
    if (this.engine?.renderer && !this.busy) {
      resolveTargetDimensions(this.engine, scale, width, height, this._webgpuTracer?.device?.limits || null);
    }
    if (signal?.aborted) {
      return null;
    }
    if (!this.busy) {
      this._cancelled = false;
    }

    if (engineKind === 'auto') {
      if (typeof navigator !== 'undefined' && navigator.gpu) {
        try {
          const wgpuRes = await this.render({
            samples, scale, width, height, denoise, onProgress, onPreview,
            engine: 'webgpu', threads, tonemap, adaptiveThreshold, camera,
            upscale, renderScale, upscaleSharpness, signal,
          });
          if (wgpuRes || this._cancelled || signal?.aborted) return wgpuRes;
        } catch (wgpuErr) {
          if (this._cancelled || signal?.aborted) return null;
          console.warn('[PathTrace] WebGPU unavailable/failed in auto mode — switching to Rust CPU Path Tracer:', wgpuErr?.message || wgpuErr);
          onProgress?.(0, 0, 'WebGPU unavailable — switching to Rust CPU Path Tracer…');
        }
      }
      const res = await this.render({
        samples, scale, width, height, denoise, onProgress, onPreview,
        engine: 'rust', threads, tonemap, adaptiveThreshold, camera, signal,
      });
      if (res) res.fallbackFrom = 'webgpu';
      return res;
    }

    if (engineKind !== 'webgpu' && engineKind !== 'rust') {
      throw new Error(`Unsupported path-tracing engine "${engineKind}"; use "auto", "webgpu", or "rust".`);
    }

    return runWithRenderSubdiv(this.engine?.scene, async () => {
      if (engineKind === 'webgpu') {
        return this.renderWebGPU({
          samples, scale, width, height, denoise, onProgress, onPreview,
          tonemap, adaptiveThreshold, camera, upscale, renderScale, upscaleSharpness, signal,
        });
      }
      return this.renderRust({
        samples, scale, width, height, denoise, onProgress, onPreview,
        threads, tonemap, adaptiveThreshold, camera, signal,
      });
    });
  }

  /**
   * Renders a single bounded hero frame (clamped <= 32 spp) on WebGPU Wavefront or Rust CPU fallback.
   */
  async renderHeroFrame({
    frameIndex = 0,
    samples = 16,
    scale = 1,
    width = null,
    height = null,
    denoise = true,
    signal = null,
    camera = null,
    timeline = null,
    engine = 'auto',
  } = {}) {
    const clampedSamples = Math.max(1, Math.min(PATHTRACE_CAPS.HERO_FRAME_MAX_SAMPLES, Math.round(Number(samples) || 16)));
    if (timeline && typeof timeline.seekToFrame === 'function') {
      timeline.seekToFrame(frameIndex, true);
    }
    console.warn(
      `[PathTrace] Rendering hero frame ${frameIndex} (samples=${clampedSamples}). ` +
      'Warning: Mixed hero frames inside video sequences may exhibit temporal flicker between frames.'
    );
    const res = await this.render({
      samples: clampedSamples,
      scale,
      width,
      height,
      denoise: Boolean(denoise),
      signal,
      camera,
      engine,
    });
    if (!res) return null;
    return { ...res, frameIndex };
  }

  /** GPU compute path tracer (WebGPU 1.0 Core Wavefront + Rust BVH). */
  async renderWebGPU({
    samples = 64,
    scale = 0.5,
    width: explicitW = null,
    height: explicitH = null,
    denoise = true,
    onProgress = null,
    onPreview = null,
    tonemap = 'auto',
    adaptiveThreshold = 0,
    camera = null,
    upscale = 'off',
    renderScale = null,
    upscaleSharpness = 0.35,
    signal = null,
  } = {}) {
    if (this.busy) throw new Error('A render job is already running.');
    if (!Number.isInteger(samples) || samples < 1 || samples > PATHTRACE_CAPS.MAX_SAMPLES) {
      throw new Error(`Samples must be an integer between 1 and ${PATHTRACE_CAPS.MAX_SAMPLES}.`);
    }
    const engine = this.engine;
    if (!engine?.renderer) throw new Error('Renderer is not ready.');
    if (explicitW !== null && explicitH !== null) {
      resolveTargetDimensions(engine, scale, explicitW, explicitH, null);
    }
    if (signal?.aborted) return null;

    this.busy = true;
    this._cancelled = false;
    let snapshot;
    let tracer;
    try {
      onProgress?.(0, 0, 'Initializing WebGPU Cycles X kernel…');
      const [{ packSceneForRust }, { WebGPUPathTracer }] = await Promise.all([
        import('./scene-abi-adapter.js'),
        import('./webgpu-pathtracer.js'),
      ]);
      if (this._cancelled || signal?.aborted) return null;
      if (this._webgpuTracer && !this._webgpuTracer._deviceLost && this._webgpuTracer.device) {
        tracer = this._webgpuTracer;
      } else {
        try { this._webgpuTracer?.dispose?.(); } catch (_) {}
        this._webgpuTracer = null;
        tracer = new WebGPUPathTracer();
        const ok = await tracer.init();
        if (!ok) {
          try { tracer.dispose?.(); } catch (_) {}
          tracer = null;
          throw new Error('Hardware WebGPU compute path tracing is unavailable.');
        }
        this._webgpuTracer = tracer;
      }
      const { width, height } = resolveTargetDimensions(engine, scale, explicitW, explicitH, tracer.device?.limits || null);

      snapshot = captureScene(engine, this.app.sceneManager, camera);
      if (!snapshot.meshCount) throw new Error('No visible PBR meshes found in scene to render.');
      const sourceCamera = camera || engine.camera;
      const tracingCamera = cloneTracingCamera(sourceCamera, width / height);
      const packed = packSceneForRust({ scene: snapshot.scene, camera: tracingCamera, width, height, supportTlas: true, kernel: tracer.kernel });

      const ac = new AbortController();
      const unlinkAbort = linkAbortSignal(ac, signal);
      const poll = setInterval(() => { if (this._cancelled) ac.abort(); }, 100);
      const resolvedTonemap = resolveTonemapOption(tonemap, engine.renderer);
      const outCanvas = document.createElement('canvas');
      outCanvas.width = width;
      outCanvas.height = height;
      const outCtx = outCanvas.getContext('2d');
      const previewCanvas = onPreview ? document.createElement('canvas') : null;
      if (previewCanvas) { previewCanvas.width = width; previewCanvas.height = height; }
      const previewCtx = previewCanvas ? previewCanvas.getContext('2d') : null;
      const startedAt = performance.now();
      let res;
      try {
        res = await tracer.renderFrame(packed, {
          width,
          height,
          samples,
          denoise,
          denoisePasses: 4,
          temporal: false,
          adaptiveThreshold,
          exposure: engine.renderer.toneMappingExposure || 1,
          tonemap: resolvedTonemap,
          upscale,
          renderScale,
          upscaleSharpness,
          signal: ac.signal,
          onChunkProgress: ({ samplesDone, samplesTarget }) => {
            onProgress?.(samplesTarget > 0 ? samplesDone / samplesTarget : 0, samplesDone, null);
          },
          onPreview: onPreview ? ({ canvas }) => {
            if (previewCtx && canvas) {
              previewCtx.clearRect(0, 0, width, height);
              previewCtx.drawImage(canvas, 0, 0);
              onPreview(previewCanvas.toDataURL('image/png'));
            }
          } : null,
        });
      } catch (err) {
        if (err?.name === 'AbortError' || this._cancelled || signal?.aborted) return null;
        throw err;
      } finally {
        clearInterval(poll);
        unlinkAbort();
      }
      if (!res || this._cancelled || signal?.aborted) return null;
      if (denoise) {
        onProgress?.(1, samples, 'Denoising…');
        await new Promise((r) => setTimeout(r, 0));
        if (this._cancelled || signal?.aborted) return null;
      }
      outCtx.drawImage(res.canvas, 0, 0);
      return {
        dataUrl: outCanvas.toDataURL('image/png'),
        canvas: outCanvas,
        width,
        height,
        renderWidth: res.renderWidth ?? width,
        renderHeight: res.renderHeight ?? height,
        upscaled: Boolean(res.upscaled),
        renderScale: res.renderScale ?? 1,
        samples,
        denoised: denoise,
        engine: 'webgpu',
        ms: performance.now() - startedAt,
        meshCount: snapshot.meshCount,
        triangleCount: packed.tlas?.effectiveTriCount || packed.abiViews?.gpuTriCount || packed.triCount || 0,
        uniqueTriangleCount: packed.tlas?.uniqueTriCount ?? packed.triCount,
        collapsedTriangles: snapshot.collapsedTriangles,
        bakedSkinned: snapshot.bakedSkinned,
        skippedSkinned: snapshot.skippedSkinned,
        skippedMaterial: snapshot.skippedMaterial,
        environmentSkipped: snapshot.environmentSkipped,
      };
    } finally {
      if (this._webgpuTracer && (this._webgpuTracer._deviceLost || !this._webgpuTracer.device)) {
        try { this._webgpuTracer.dispose?.(); } catch (_) {}
        this._webgpuTracer = null;
      }
      snapshot?.dispose();
      this.busy = false;
    }
  }

  /** CPU path tracer written in Rust (WASM), tiled over Web Workers. Shares the native geometry budget with WebGPU. */
  async renderRust({
    samples = 64,
    scale = 0.5,
    width: explicitW = null,
    height: explicitH = null,
    denoise = true,
    onProgress = null,
    onPreview = null,
    threads = 0,
    tonemap = 'auto',
    adaptiveThreshold = 0,
    camera = null,
    signal = null,
  } = {}) {
    if (this.busy) throw new Error('A render job is already running.');
    if (!Number.isInteger(samples) || samples < 1 || samples > PATHTRACE_CAPS.MAX_SAMPLES) {
      throw new Error(`Samples must be an integer between 1 and ${PATHTRACE_CAPS.MAX_SAMPLES}.`);
    }
    const engine = this.engine;
    if (!engine?.renderer) throw new Error('Renderer is not ready.');
    const { width, height } = resolveTargetDimensions(engine, scale, explicitW, explicitH, null);
    if (signal?.aborted) return null;

    this.busy = true;
    this._cancelled = false;
    try {
      onProgress?.(0, 0, 'Packing scene for Rust kernel…');
      const [{ packSceneForRust }, { renderRust }] = await Promise.all([
        import('./scene-abi-adapter.js'),
        import('./rust-render-bridge.js'),
      ]);
      if (this._cancelled || signal?.aborted) return null;
      const snapshot = captureScene(engine, this.app.sceneManager, camera);
      let packed;
      try {
        if (!snapshot.meshCount) throw new Error('No visible PBR meshes found in scene to render.');
        const tracingCamera = cloneTracingCamera(camera || engine.camera, width / height);
        packed = packSceneForRust({ scene: snapshot.scene, camera: tracingCamera, width, height, supportTlas: true });
      } finally {
        // CPU packing is complete. Only counters are needed while workers run.
        snapshot.dispose();
      }
      const ac = new AbortController();
      const unlinkAbort = linkAbortSignal(ac, signal);
      const poll = setInterval(() => { if (this._cancelled) ac.abort(); }, 100);
      const resolvedTonemap = resolveTonemapOption(tonemap, engine.renderer);
      const previewCanvas = onPreview ? document.createElement('canvas') : null;
      if (previewCanvas) { previewCanvas.width = width; previewCanvas.height = height; }
      let result;
      try {
        result = await renderRust(packed, {
          consumePacked: true,
          width,
          height,
          samples,
          denoise,
          threads,
          adaptiveThreshold,
          signal: ac.signal,
          exposure: engine.renderer.toneMappingExposure || 1,
          tonemap: resolvedTonemap,
          onProgress: (ratio, done) => onProgress?.(ratio, done, null),
          onPreview: onPreview ? ({ rgba }) => {
            previewCanvas.getContext('2d').putImageData(new ImageData(rgba, width, height), 0, 0);
            onPreview(previewCanvas.toDataURL('image/png'));
          } : null,
        });
      } finally {
        clearInterval(poll);
        unlinkAbort();
      }
      if (!result || this._cancelled || signal?.aborted) return null;
      if (denoise) {
        onProgress?.(1, samples, 'Denoising…');
        await new Promise((r) => setTimeout(r, 0));
        if (this._cancelled || signal?.aborted) return null;
      }
      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      canvas.getContext('2d').putImageData(new ImageData(result.rgba, width, height), 0, 0);
      return {
        dataUrl: canvas.toDataURL('image/png'),
        canvas,
        width,
        height,
        renderWidth: width,
        renderHeight: height,
        upscaled: false,
        renderScale: 1,
        samples,
        denoised: denoise,
        engine: 'rust',
        threadsUsed: result.threadsUsed,
        ms: result.ms,
        meshCount: snapshot.meshCount,
        triangleCount: packed.tlas?.effectiveTriCount || packed.abiViews?.gpuTriCount || packed.triCount || 0,
        uniqueTriangleCount: packed.tlas?.uniqueTriCount ?? packed.triCount,
        collapsedTriangles: snapshot.collapsedTriangles,
        bakedSkinned: snapshot.bakedSkinned,
        skippedSkinned: snapshot.skippedSkinned,
        skippedMaterial: snapshot.skippedMaterial,
        environmentSkipped: snapshot.environmentSkipped,
      };
    } finally {
      this.busy = false;
    }
  }

  bindUI() {
    document.getElementById('btn-render-pathtrace')?.addEventListener('click', () => this.openDialog());
  }

  _getCameraManager() {
    if (this.app?.cameraManager) return this.app.cameraManager;
    if (this.engine?.cameraManager) return this.engine.cameraManager;
    if (typeof window !== 'undefined' && (!window.engine || window.engine === this.engine)) {
      return window.cameraManager || null;
    }
    return null;
  }

  _syncCameraOptions() {
    const camSel = this._backdrop?.querySelector('#pt-camera');
    if (!camSel) return;
    const prevVal = camSel.value;
    const cm = this._getCameraManager();
    const activeCamObj = cm?.getActiveCameraObject?.() || null;
    const opts = [];
    if (activeCamObj) {
      opts.push({ value: 'active', label: `Active Camera (${activeCamObj.name})` });
    }
    opts.push({ value: 'viewport', label: 'Viewport (Current View)' });
    if (cm?.cameras?.length) {
      for (const entry of cm.cameras) {
        if (!entry?.group) continue;
        opts.push({ value: entry.group.uuid, label: `Camera: ${entry.group.name}` });
      }
    }
    camSel.textContent = '';
    for (const opt of opts) {
      const el = document.createElement('option');
      el.value = opt.value;
      el.textContent = opt.label;
      camSel.appendChild(el);
    }
    if (prevVal && opts.some((o) => o.value === prevVal)) {
      camSel.value = prevVal;
    } else {
      camSel.value = activeCamObj ? 'active' : 'viewport';
    }
  }

  _resolveSelectedCamera(mode) {
    const cm = this._getCameraManager();
    if (mode === 'viewport') return this.engine?.camera || null;
    if (mode === 'active') return cm?.getActiveCameraData?.() || this.engine?.camera || null;
    if (cm?.cameras?.length) {
      const entry = cm.cameras.find((c) => c.group?.uuid === mode);
      if (entry?.camera) return entry.camera;
    }
    return this.engine?.camera || null;
  }

  openDialog() {
    if (this._backdrop) {
      this._syncCameraOptions();
      const tmSelect = this._backdrop.querySelector('#pt-tonemap');
      if (tmSelect && this.app?.preferredPathTraceTonemap) {
        tmSelect.value = this.app.preferredPathTraceTonemap;
      }
      showPanel(this._backdrop, () => this._backdrop.querySelector('#pt-close').click());
      this._backdrop.querySelector('#pt-start').focus();
      return;
    }
    const backdrop = document.createElement('div');
    backdrop.className = 'ss-backdrop pt-backdrop';
    backdrop.style.cssText = 'position:fixed;inset:0;z-index:var(--z-modal,100065);background:rgba(0,0,0,.65);padding:16px;box-sizing:border-box;overflow:auto;';
    backdrop.innerHTML = `
      <div role="dialog" aria-modal="true" aria-labelledby="pt-title" style="background:var(--surface-0);border:1px solid var(--border-base);border-radius:10px;padding:18px 20px;width:420px;max-width:92vw;max-height:90vh;overflow:auto;color:var(--text-primary);font:13px/1.5 -apple-system,Segoe UI,Roboto,sans-serif;">
        <div id="pt-title" style="font-weight:600;font-size:14px;margin-bottom:10px;">Path Tracing — Render PNG</div>
        <div style="display:flex;gap:12px;flex-wrap:wrap;align-items:center;margin-bottom:10px;">
          <label>Engine <select id="pt-engine" style="background:var(--surface-2);color:var(--text-primary);border:1px solid var(--border-strong);padding:3px 6px;"><option value="auto" selected>Auto (WebGPU → Rust fallback)</option><option value="webgpu">WebGPU (Cycles X Compute)</option><option value="rust">Rust CPU (WASM, Multi-threaded)</option></select></label>
          <label>Samples <select id="pt-samples" style="background:var(--surface-2);color:var(--text-primary);border:1px solid var(--border-strong);padding:3px 6px;">
            <option value="32" selected>32 (fast)</option><option value="64">64</option><option value="128">128</option><option value="256">256</option>
          </select></label>
          <label>Resolution <select id="pt-scale" style="background:var(--surface-2);color:var(--text-primary);border:1px solid var(--border-strong);padding:3px 6px;">
            <option value="0.5">0.5× preview</option><option value="1" selected>1× viewport</option><option value="2">2× viewport</option>
            <option value="uhd">4K UHD · 3840×2160 native</option>
          </select></label>
          <label>CPU Threads <select id="pt-threads" style="background:var(--surface-2);color:var(--text-primary);border:1px solid var(--border-strong);padding:3px 6px;">
            <option value="0" selected>Auto</option><option value="1">1</option><option value="2">2</option><option value="4">4</option><option value="8">8</option>
          </select></label>
          <label>Tone Map <select id="pt-tonemap" style="background:var(--surface-2);color:var(--text-primary);border:1px solid var(--border-strong);padding:3px 6px;">
            <option value="auto" selected>Match Viewport</option><option value="agx">AgX</option><option value="aces">ACES</option><option value="neutral">Khronos Neutral</option><option value="linear">Linear</option><option value="false_color">AgX False Color (Exposure EV)</option>
          </select></label>
        </div>
        <label style="display:block;margin-bottom:10px;"><input id="pt-denoise" type="checkbox"> Denoise (SVGF / edge-preserving)</label>
        <label style="display:block;margin-bottom:10px;">Camera <select id="pt-camera" style="background:var(--surface-2);color:var(--text-primary);border:1px solid var(--border-strong);padding:3px 6px;max-width:100%;"></select></label>
        <div id="pt-status" role="status" style="color:#b0b6bd;margin-bottom:8px;">PBR still render (WebGPU Cycles X / Rust CPU WASM). Pause timeline to pick a frame.</div>
        <div style="background:var(--surface-2);height:6px;margin-bottom:12px;"><div id="pt-progress" style="background:#00d2d3;height:6px;width:0%;"></div></div>
        <img id="pt-preview" alt="Path tracing result" style="display:none;width:100%;max-height:35vh;object-fit:contain;border:1px solid var(--border-base);margin-bottom:10px;" />
        <div style="display:flex;gap:8px;flex-wrap:wrap;justify-content:flex-end;">
          <button id="pt-cancel" disabled>Cancel Render</button>
          <button id="pt-download" hidden>Download PNG</button>
          <button id="pt-start">Render</button>
          <button id="pt-close">Close</button>
        </div>
      </div>`;
    document.body.appendChild(backdrop);
    this._backdrop = backdrop;
    const tmSelect = backdrop.querySelector('#pt-tonemap');
    if (tmSelect && this.app?.preferredPathTraceTonemap) {
      tmSelect.value = this.app.preferredPathTraceTonemap;
    }
    this._syncCameraOptions();
    const status = backdrop.querySelector('#pt-status');
    const resolution = backdrop.querySelector('#pt-scale');
    resolution.addEventListener('change', () => {
      status.textContent = resolution.value === 'uhd'
        ? 'Native 4K · 16:9 · 8.3 MP. Framing may change. Rendering can take several minutes.'
        : 'Resolution relative to the viewport, subject to device limits.';
    });
    const progress = backdrop.querySelector('#pt-progress');
    const preview = backdrop.querySelector('#pt-preview');
    const startBtn = backdrop.querySelector('#pt-start');
    const cancelBtn = backdrop.querySelector('#pt-cancel');
    const downloadBtn = backdrop.querySelector('#pt-download');
    const denoiseInput = backdrop.querySelector('#pt-denoise');
    const cameraSelect = backdrop.querySelector('#pt-camera');
    const close = () => {
      if (this.busy) { this.cancel(); status.textContent = 'Cancelling…'; this._closeWhenDone = true; }
      else { hidePanel(backdrop); }
    };
    backdrop.querySelector('#pt-close').addEventListener('click', close);
    backdrop.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close(); }
      if (event.key === 'Tab') {
        const buttons = [...backdrop.querySelectorAll('select, input, button')].filter((el) => !el.disabled && !el.hidden);
        const first = buttons[0], last = buttons[buttons.length - 1];
        if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
        else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
      }
    });
    cancelBtn.addEventListener('click', () => { this.cancel(); status.textContent = 'Cancelling…'; });
    downloadBtn.addEventListener('click', () => {
      const link = document.createElement('a');
      link.href = preview.src;
      link.download = `pathtrace_${Date.now()}.png`;
      link.click();
    });
    startBtn.addEventListener('click', async () => {
      this._closeWhenDone = false;
      startBtn.disabled = true;
      cancelBtn.disabled = false;
      backdrop.querySelector('#pt-samples').disabled = true;
      backdrop.querySelector('#pt-scale').disabled = true;
      backdrop.querySelector('#pt-engine').disabled = true;
      backdrop.querySelector('#pt-threads').disabled = true;
      backdrop.querySelector('#pt-tonemap').disabled = true;
      denoiseInput.disabled = true;
      if (cameraSelect) cameraSelect.disabled = true;
      downloadBtn.hidden = true;
      preview.style.display = 'none';
      progress.style.width = '0%';
      const startedAt = performance.now();
      try {
        const selectedCam = this._resolveSelectedCamera(cameraSelect?.value || 'viewport');
        const result = await this.render({
          samples: Number(backdrop.querySelector('#pt-samples').value),
          ...(resolution.value === 'uhd'
            ? { width: 3840, height: 2160, upscale: 'off' }
            : { scale: Number(resolution.value) }),
          denoise: denoiseInput.checked,
          engine: backdrop.querySelector('#pt-engine')?.value || 'auto',
          threads: Number(backdrop.querySelector('#pt-threads')?.value || 0),
          tonemap: backdrop.querySelector('#pt-tonemap')?.value || 'auto',
          camera: selectedCam,
          onPreview: (dataUrl) => {
            preview.src = dataUrl;
            preview.style.display = 'block';
          },
          onProgress: (ratio, done, phase) => {
            progress.style.width = `${Math.round(ratio * 100)}%`;
            if (this._cancelled) { status.textContent = 'Cancelling…'; return; }
            if (phase) { status.textContent = phase; return; }
            const elapsed = (performance.now() - startedAt) / 1000;
            const eta = ratio > 0.05 ? Math.max(0, elapsed * (1 / ratio - 1)) : 0;
            status.textContent = `Sampling ${done}… (${elapsed.toFixed(1)}s` + (eta > 0.5 ? ` · ETA ~${eta.toFixed(0)}s)` : ')');
          }
        });
        if (!result) status.textContent = 'Render cancelled.';
        else {
          preview.src = result.dataUrl;
          preview.style.display = 'block';
          downloadBtn.hidden = false;
          progress.style.width = '100%';
          const sec = result.ms ? ` · ${(result.ms / 1000).toFixed(2)}s` : '';
          status.textContent = `Done: ${result.width}×${result.height} · ${result.samples} samples · ${result.meshCount} mesh` + sec +
            (result.threadsUsed ? ` · ${result.threadsUsed} CPU thread${result.threadsUsed === 1 ? '' : 's'}` : '') +
            (result.fallbackFrom ? ` · ${result.fallbackFrom.toUpperCase()}→Rust fallback` : '') +
            (result.denoised ? ' · denoised' : '') +
            (result.bakedSkinned ? ` · ${result.bakedSkinned} skinned mesh (current pose)` : '') +
            (result.skippedSkinned ? ` · skipped ${result.skippedSkinned} unrigged skinned mesh` : '') +
            (result.skippedMaterial ? ` · skipped ${result.skippedMaterial} non-PBR mesh` : '') +
            (result.environmentSkipped ? ' · without viewport HDR/PMREM' : '');
        }
      } catch (error) { status.textContent = `Error: ${error.message}`; }
      finally {
        startBtn.disabled = false;
        cancelBtn.disabled = true;
        backdrop.querySelector('#pt-samples').disabled = false;
        backdrop.querySelector('#pt-scale').disabled = false;
        backdrop.querySelector('#pt-engine').disabled = false;
        backdrop.querySelector('#pt-threads').disabled = false;
        backdrop.querySelector('#pt-tonemap').disabled = false;
        denoiseInput.disabled = false;
        if (cameraSelect) cameraSelect.disabled = false;
        if (this._closeWhenDone) { hidePanel(backdrop); }
      }
    });
    showPanel(backdrop, close);
    startBtn.focus();
  }
}

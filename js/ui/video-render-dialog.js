// Video render lifecycle. Keep preview, export, cancellation and job ownership together.
import './panel-strings.js';
import { showPanel, hidePanel } from './panel-host.js';
import { applyTranslations } from '../core/i18n.js';
import { VideoExportManager, VIDEO_BUDGET, formatTimecode, acquireVideoExportLock } from '../render/video-export.js';
import { VideoEncoderClient } from '../render/video-encoder.js';
import { formatBytes, formatSeconds } from './video-settings.js';
import { videoRenderViewMethods } from './video-render-view.js';
import { videoRenderControlsMethods } from './video-render-controls.js';

export class VideoRenderManager {
  constructor(app) {
    this.app = app;
    this.busy = false;
    this._abortController = null;
    this._backdrop = null;
    this._lastResult = null;
    this._lastBlobUrl = null;
    this._audioFile = null;
    this._audioLabel = '';
    this._capabilities = null;
    this._gpuAdapterInfo = null;
    this._closeWhenDone = false;
    this._settings = {
      engine: 'raster',
      postPreset: 'studio',
      rustSamples: 16,
      rustMaxBounces: 5,
      rustDenoise: true,
      rustTemporal: true,
      rustShutter: 0.0,
      rustThreads: 0,
      rustTonemap: 'agx',
      exposure: 1.0,
      resPreset: '720p',
      width: 1280,
      height: 720,
      scalePercent: 100,
      fps: 30,
      startFrame: 0,
      endFrame: 100,
      frameStep: 1,
      format: 'mp4',
      quality: 'standard',
      transparent: false,
      cameraMode: 'active',
      stepPhysics: false,
      metadataBurnIn: false,
      metadataPosition: 'bottom',
      contrast: 1.0,
      saturation: 1.0,
      vignette: 0.0,
      audioStartSec: 0,
      filename: 'animation_render',
    };
  }

  bindUI() {
    const ids = ['btn-render-animation', 'btn-file-render-animation'];
    for (const id of ids) {
      document.getElementById(id)?.addEventListener('click', (e) => {
        e?.stopPropagation?.();
        this.openDialog();
      });
    }
  }

  cancel() {
    if (this._abortController) {
      this._abortController.abort();
    }
  }

  _getTimeline() {
    return this.app?.timelineEngine || (typeof window !== 'undefined' ? window.timelineEngine : null);
  }

  _getEngine() {
    return this.app?.engine || (typeof window !== 'undefined' ? (window.engine || window.studioEngine) : null);
  }

  _getCameraManager() {
    return this.app?.cameraManager || (typeof window !== 'undefined' ? window.cameraManager : null);
  }

  _getSimulationManager() {
    return this.app?.simulationManager || (typeof window !== 'undefined' ? window.simulationManager : null);
  }

  _resolveCamera(mode) {
    const engine = this._getEngine();
    const cm = this._getCameraManager();
    if (!engine) return { camera: null, label: 'Viewport' };

    if (mode === 'viewport') {
      return { camera: engine.camera, label: 'Viewport' };
    }
    if (mode === 'active') {
      const activeData = cm?.getActiveCameraData?.();
      if (activeData) {
        const activeObj = cm.getActiveCameraObject?.();
        return { camera: activeData, label: activeObj?.name || 'Camera' };
      }
      return { camera: engine.camera, label: 'Viewport' };
    }
    if (cm?.cameras?.length) {
      const entry = cm.cameras.find((c) => c.group?.uuid === mode);
      if (entry?.camera) {
        return { camera: entry.camera, label: entry.group?.name || 'Camera' };
      }
    }
    return { camera: engine.camera, label: 'Viewport' };
  }

  _hasDynamicPhysics() {
    const sim = this._getSimulationManager();
    const root = this.app?.sceneManager?.rootContainer || this._getEngine()?.scene;
    if (!sim || !root) return false;
    let found = false;
    root.traverse?.((obj) => {
      if (obj?.userData?.physics?.body === 'dynamic') found = true;
    });
    return found;
  }

  _revokeLastUrl() {
    if (this._lastBlobUrl) {
      try { URL.revokeObjectURL(this._lastBlobUrl); } catch (_) {}
      this._lastBlobUrl = null;
    }
  }

  async openDialog(presetOverrides = null) {
    if (presetOverrides && typeof presetOverrides === 'object') {
      Object.assign(this._settings, presetOverrides);
    }

    const tl = this._getTimeline();
    if (tl && !this._backdrop) {
      this._settings.startFrame = Math.max(0, Math.round(tl.startFrame || 0));
      this._settings.endFrame = Math.max(this._settings.startFrame + 1, Math.round(tl.endFrame || 100));
      this._settings.fps = Math.round(tl.fps || 30);
    }

    if (!this._backdrop) {
      this._buildDialog();
    }

    applyTranslations(this._backdrop);
    showPanel(this._backdrop, () => this._q('#vr-btn-close').click(), 'video');
    this._syncDynamicOptions();
    this._refreshComputedReadout();

    // Probe browser WebCodecs & WebGPU hardware GPU adapter asynchronously
    if (!this._capabilities) {
      VideoEncoderClient.probeCapabilities(1280, 720, 30).then((caps) => {
        this._capabilities = caps;
        this._updateCapabilityBanner();
      }).catch(() => {});
    } else {
      this._updateCapabilityBanner();
    }
    if (!this._gpuAdapterInfo && typeof navigator !== 'undefined' && navigator.gpu) {
      import('../render/webgpu-pathtracer.js')
        .then(({ WebGPUPathTracer }) => WebGPUPathTracer.probeAdapter())
        .then((info) => {
          this._gpuAdapterInfo = info;
          this._updateCapabilityBanner();
        })
        .catch(() => {});
    }

    this._backdrop.querySelector('#vr-btn-start')?.focus();
  }

  _q(sel) {
    return this._backdrop?.querySelector(sel);
  }

  _refreshComputedReadout() {
    const opts = this._readOptionsFromUI();
    const dur = opts.totalFrames / opts.fps;
    this._q('#vr-summary-tag').textContent = `${opts.totalFrames}f · ${dur.toFixed(2)}s`;
    this._q('#vr-pill-right').textContent = `${opts.width}×${opts.height} · ${opts.fps} FPS`;

    const isPng = opts.format === 'png-sequence';
    this._q('#vr-quality-field').style.opacity = isPng ? '0.45' : '1';
    this._q('#vr-quality').disabled = isPng || this.busy;
    this._q('#vr-audio-section').style.display = isPng ? 'none' : 'block';

    const transInput = this._q('#vr-transparent');
    const transWrap = this._q('#vr-transparent-wrap');
    if (opts.format === 'mp4') {
      transInput.disabled = true;
      transWrap.style.opacity = '0.5';
      transWrap.title = 'H.264 MP4 does not support alpha transparency. Switch format to PNG Sequence (.zip) or WebM.';
    } else {
      transInput.disabled = this.busy;
      transWrap.style.opacity = '1';
      transWrap.title = '';
    }
  }

  _setControlsDisabled(disabled) {
    const inputs = this._backdrop.querySelectorAll('.vr-props-col input, .vr-props-col select, .vr-props-col button');
    inputs.forEach((el) => { el.disabled = disabled; });
    this._q('#vr-btn-start').disabled = disabled;
    this._q('#vr-btn-preview').disabled = disabled;
    this._q('#vr-btn-cancel').disabled = !disabled;
    if (!disabled) this._refreshComputedReadout();
  }

  _setStatus(text, tone = '', metrics = '') {
    const line = this._q('#vr-status-line');
    line.className = 'vr-status-line' + (tone ? ` ${tone}` : '');
    this._q('#vr-status-text').textContent = text;
    if (metrics !== undefined) this._q('#vr-status-metrics').textContent = metrics;
  }

  _paintPreviewCanvas(srcCanvas) {
    if (!srcCanvas) return;
    const dst = this._q('#vr-preview-canvas');
    const videoEl = this._q('#vr-result-video');
    const emptyEl = this._q('#vr-stage-empty');
    if (emptyEl) emptyEl.style.display = 'none';
    if (videoEl) {
      videoEl.pause?.();
      videoEl.style.display = 'none';
    }
    dst.style.display = 'block';
    if (dst.width !== srcCanvas.width || dst.height !== srcCanvas.height) {
      dst.width = srcCanvas.width;
      dst.height = srcCanvas.height;
    }
    const ctx = dst.getContext('2d');
    ctx.clearRect(0, 0, dst.width, dst.height);
    ctx.drawImage(srcCanvas, 0, 0);
  }

  _engineLabel(engine) {
    if (engine === 'webgpu') return 'WebGPU Cycles X';
    if (engine === 'rust') return 'Rust CPU Cycles';
    return 'EEVEE';
  }

  /**
   * Renders a single preview frame (current timeline frame) using the exact selected engine & settings.
   */
  async renderPreviewFrame() {
    if (this.busy) return;
    const engine = this._getEngine();
    const tl = this._getTimeline();
    if (!engine?.renderer || !engine?.scene) {
      this._setStatus('3D Engine is not ready.', 'err');
      return;
    }

    const opts = this._readOptionsFromUI();
    if (opts.exceedsBudget) {
      this._setStatus('Resolution exceeds the selected engine limit. Reduce dimensions or scale explicitly.', 'err');
      return;
    }
    const curFrame = tl ? Math.round(tl.currentFrame || 0) : opts.startFrame;
    const engLabel = this._engineLabel(opts.engine);

    let lockHandle = null;
    try {
      lockHandle = acquireVideoExportLock({ engineInstance: engine, renderer: engine.renderer, scene: engine.scene }, 'video-render-dialog', 'Preview frame');
    } catch (err) {
      this._setStatus(err?.code === 'E_BUSY' ? 'Another video render is already running (UI/Agent).' : (err?.message || String(err)), 'err');
      return;
    }

    try {
      this.busy = true;
      this._closeWhenDone = false;
      this._abortController = new AbortController();
      this._setControlsDisabled(true);
      this._q('#vr-progress-fill').style.width = '15%';
      this._q('#vr-pill-left').textContent = `Preview Frame ${curFrame} (${engLabel})`;
      this._setStatus(`Rendering preview frame ${curFrame} (${opts.width}×${opts.height})…`, '');

      const exporter = new VideoExportManager({
        renderer: engine.renderer,
        scene: engine.scene,
        camera: opts.camera || engine.camera,
        rasterRenderer: engine.rasterRenderer || null,
        timeline: tl,
        engineInstance: engine,
      });

      const res = await exporter.renderVideo({
        ...opts,
        _lockToken: lockHandle.token,
        startFrame: curFrame,
        endFrame: curFrame,
        frameStep: 1,
        format: 'png-sequence',
        previewOnly: true,
        includeAudio: false,
        audioSource: null,
        signal: this._abortController.signal,
        onFramePreview: ({ canvas, samplesDone, samplesTarget, progressive }) => {
          this._paintPreviewCanvas(canvas);
          if (progressive && samplesTarget) {
            const pct = Math.round((samplesDone / samplesTarget) * 100);
            this._q('#vr-progress-fill').style.width = `${pct}%`;
            this._q('#vr-pill-left').textContent = `Frame ${curFrame} · ${samplesDone}/${samplesTarget} spp`;
          }
        },
      });

      this._q('#vr-progress-fill').style.width = '100%';
      this._q('#vr-pill-left').textContent = `Preview Frame ${curFrame} · ${res.renderMs.toFixed(0)} ms`;
      const detail = (opts.engine === 'rust' || opts.engine === 'webgpu')
        ? `${engLabel} (${opts.rustSamples} spp)`
        : `EEVEE (${opts.postPreset})`;
      this._setStatus(
        `Preview complete: Frame ${curFrame} · ${opts.width}×${opts.height} · ${detail}.`,
        'ok',
        `${res.renderMs.toFixed(0)} ms`
      );
    } catch (err) {
      if (err?.name === 'AbortError') {
        this._setStatus('Preview cancelled.', '');
      } else if (err?.code === 'E_BUSY') {
        this._setStatus('Another video render is already running (UI/Agent).', 'err');
      } else {
        this._setStatus(`Preview error: ${err?.message || err}`, 'err');
      }
    } finally {
      try {
        this.busy = false;
        this._abortController = null;
        this._setControlsDisabled(false);
        if (this._closeWhenDone) hidePanel(this._backdrop);
      } finally {
        lockHandle.release();
      }
    }
  }

  /**
   * Executes full deterministic animation render (MP4 / WebM / PNG Sequence ZIP).
   */
  async startRender() {
    if (this.busy) return;
    const engine = this._getEngine();
    const tl = this._getTimeline();
    const sim = this._getSimulationManager();
    if (!engine?.renderer || !engine?.scene) {
      this._setStatus('3D Engine is not ready.', 'err');
      return;
    }

    const opts = this._readOptionsFromUI();
    if (opts.exceedsBudget) {
      this._setStatus('Resolution exceeds the selected engine limit. Reduce dimensions or scale explicitly.', 'err');
      return;
    }
    if (opts.totalFrames > VIDEO_BUDGET.MAX_FRAMES) {
      this._setStatus(`Frame count ${opts.totalFrames} exceeds maximum budget (${VIDEO_BUDGET.MAX_FRAMES} frames). Increase Step or reduce range.`, 'err');
      return;
    }

    const engLabel = this._engineLabel(opts.engine);
    let lockHandle = null;
    try {
      lockHandle = acquireVideoExportLock({ engineInstance: engine, renderer: engine.renderer, scene: engine.scene }, 'video-render-dialog', 'Video render');
    } catch (err) {
      this._setStatus(err?.code === 'E_BUSY' ? 'Another video render is already running (UI/Agent).' : (err?.message || String(err)), 'err');
      return;
    }

    try {
      this.busy = true;
      this._closeWhenDone = false;
      this._abortController = new AbortController();
      this._setControlsDisabled(true);
      this._q('#vr-btn-download').hidden = true;
      this._q('#vr-progress-fill').style.width = '0%';
      this._q('#vr-pill-left').textContent = `Starting ${engLabel}…`;
      this._setStatus(`Rendering ${opts.totalFrames} frames (${opts.width}×${opts.height} @ ${opts.fps} FPS · ${engLabel})…`, '');

      const exporter = new VideoExportManager({
        renderer: engine.renderer,
        scene: engine.scene,
        camera: opts.camera || engine.camera,
        rasterRenderer: engine.rasterRenderer || null,
        timeline: tl,
        engineInstance: engine,
      });

      let lastPreviewAt = 0;
      const res = await exporter.renderVideo({
        ...opts,
        _lockToken: lockHandle.token,
        allowWebmFallback: opts.format === 'mp4',
        simulationManager: sim,
        signal: this._abortController.signal,
        onFramePreview: ({ canvas, frame, frameIndex, totalFrames, samplesDone, samplesTarget, progressive }) => {
          const now = performance.now();
          // Paint every frame for Rust Cycles, or throttle to ~15fps during fast EEVEE renders
          if (opts.engine === 'rust' || opts.engine === 'webgpu' || frameIndex === 0 || frameIndex === totalFrames - 1 || now - lastPreviewAt >= 65) {
            lastPreviewAt = now;
            this._paintPreviewCanvas(canvas);
          }
          if (progressive && samplesTarget) {
            this._q('#vr-pill-left').textContent = `Frame ${frame} (${frameIndex + 1}/${totalFrames}) · ${samplesDone}/${samplesTarget} spp`;
          } else {
            this._q('#vr-pill-left').textContent = `Frame ${frame} (${frameIndex + 1}/${totalFrames}) · ${formatTimecode(frame, opts.fps)}`;
          }
        },
        onProgress: ({ progress, frame, frameIndex, totalFrames, elapsedMs, fpsRate, message }) => {
          const pct = Math.min(100, (progress || 0) * 100);
          this._q('#vr-progress-fill').style.width = `${pct.toFixed(1)}%`;
          const elapsedSec = (elapsedMs || 0) / 1000;
          const remaining = progress > 0.02 ? Math.max(0, elapsedSec * (1 / progress - 1)) : 0;
          const statusMsg = message
            ? `${message} · ${pct.toFixed(0)}%`
            : `Rendering frame ${frame} (${frameIndex + 1}/${totalFrames}) · ${pct.toFixed(0)}%`;
          this._setStatus(
            statusMsg,
            '',
            `${(fpsRate || 0).toFixed(1)} fps · ${formatSeconds(elapsedSec)}` + (remaining > 0.4 ? ` · ETA ~${formatSeconds(remaining)}` : '')
          );
        },
      });

      this._revokeLastUrl();
      this._lastResult = res;
      this._lastBlobUrl = URL.createObjectURL(res.blob);

      // Show inline video player for MP4 / WebM
      const videoEl = this._q('#vr-result-video');
      const canvasEl = this._q('#vr-preview-canvas');
      const emptyEl = this._q('#vr-stage-empty');
      if (res.format === 'mp4' || res.format === 'webm') {
        if (emptyEl) emptyEl.style.display = 'none';
        canvasEl.style.display = 'none';
        videoEl.src = this._lastBlobUrl;
        videoEl.style.display = 'block';
        videoEl.play().catch(() => {});
      }

      const dlBtn = this._q('#vr-btn-download');
      dlBtn.hidden = false;
      dlBtn.textContent = `Download ${res.format === 'png-sequence' ? 'PNG ZIP' : res.format.toUpperCase()} (${formatBytes(res.bytes)})`;

      this._q('#vr-progress-fill').style.width = '100%';
      const refitTag = res.bvhRefits > 0 ? ` · ${res.bvhRefits} BVH refits` : '';
      const audioTag = res.hasAudio ? ` + ${res.audioCodec || 'Audio'}` : '';
      this._q('#vr-pill-left').textContent = `Done · ${res.frameCount}f · ${res.duration.toFixed(2)}s`;
      this._setStatus(
        `Render complete: ${res.width}×${res.height} @ ${res.fps} FPS · ${res.format.toUpperCase()}${audioTag} · ${formatBytes(res.bytes)}${refitTag}`,
        'ok',
        `${formatSeconds(res.renderMs / 1000)} (${res.avgFps.toFixed(1)} fps)`
      );
    } catch (err) {
      if (err?.name === 'AbortError') {
        this._q('#vr-pill-left').textContent = 'Cancelled';
        this._setStatus('Render cancelled by user.', '');
      } else if (err?.code === 'E_BUSY') {
        this._q('#vr-pill-left').textContent = 'Busy';
        this._setStatus('Another video render is already running (UI/Agent).', 'err');
      } else {
        this._q('#vr-pill-left').textContent = 'Error';
        this._setStatus(`Render error: ${err?.message || err}`, 'err');
      }
    } finally {
      try {
        this.busy = false;
        this._abortController = null;
        this._setControlsDisabled(false);
        if (this._closeWhenDone) hidePanel(this._backdrop);
      } finally {
        lockHandle.release();
      }
    }
  }
}

Object.assign(VideoRenderManager.prototype, videoRenderViewMethods, videoRenderControlsMethods);
export { RESOLUTION_PRESETS, QUALITY_PRESETS, computeScaledResolution, computeRecommendedBitrate, detectAnimationFrameRange } from './video-settings.js';

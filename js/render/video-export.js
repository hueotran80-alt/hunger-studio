/**
 * Web Blender Studio - Deterministic Video & Animation Export Engine
 * Exports timeline animation frame-by-frame with zero dropped frames:
 * - MP4 (H.264 + AAC) via WebCodecs + mp4-muxer
 * - WebM (VP9/VP8 + Opus) via WebCodecs + EBML WebMMuxer
 * - PNG Sequence (.zip) via fflate (lossless, transparent alpha supported, works in all browsers)
 * Supports WebGL Look-Dev Raster (Fast/Studio/Cinematic), Rust CPU Path Tracer, and Hero Frames.
 * File: js/render/video-export.js
 */

import { VideoEncoderClient, BT709_VIDEO_COLOR_SPACE } from './video-encoder.js';
import { FrameSource } from './frame-source.js';
import { prepareAudioTrackForExport } from './audio-extractor.js';
import { runWithRenderSubdiv } from '../core/render-subdiv.js';
import { applyCameraProjectionForAspect } from '../core/camera-manager.js';
import {
  initVideoKernel,
  applyColorGradeInPlace,
  burnInMetadataInPlace,
  rgbaToYuv420pBt709,
} from './video-kernel-bridge.js';

const DEFAULT_VIDEO_LOCK_KEY = Object.freeze({ __wbsVideoLock: 'default' });
const _videoExportLocks = new WeakMap();

export function resolveVideoExportLockKey({ engineInstance = null, renderer = null, scene = null } = {}) {
  const winEngine = typeof window !== 'undefined' ? (window.engine || window.studioEngine || null) : null;
  return engineInstance || winEngine || renderer || scene || DEFAULT_VIDEO_LOCK_KEY;
}

export function getVideoExportLockState(target = null) {
  const key = (target && typeof target === 'object' && ('engineInstance' in target || 'renderer' in target || 'scene' in target))
    ? resolveVideoExportLockKey(target)
    : (target && typeof target === 'object' ? target : resolveVideoExportLockKey());
  const active = _videoExportLocks.get(key) || null;
  return active
    ? { locked: true, owner: active.owner, label: active.label, startedAt: active.startedAt }
    : { locked: false, owner: null, label: null, startedAt: null };
}

export function acquireVideoExportLock(target, owner = 'unknown', label = 'Video render') {
  const key = (target && typeof target === 'object' && ('engineInstance' in target || 'renderer' in target || 'scene' in target))
    ? resolveVideoExportLockKey(target)
    : (target && typeof target === 'object' ? target : resolveVideoExportLockKey());
  const existing = _videoExportLocks.get(key);
  if (existing) {
    const err = new Error(`Video export lock is already held by ${existing.owner} (${existing.label}).`);
    err.code = 'E_BUSY';
    err.activeOwner = existing.owner;
    err.startedAt = existing.startedAt;
    throw err;
  }
  const token = Symbol(`video-lock:${owner}`);
  _videoExportLocks.set(key, { token, owner, label, startedAt: Date.now() });
  let released = false;
  return Object.freeze({
    key,
    token,
    owner,
    release() {
      if (released) return;
      released = true;
      if (_videoExportLocks.get(key)?.token === token) {
        _videoExportLocks.delete(key);
      }
    },
  });
}

export function createVideoAbortError(signal, fallbackMsg = 'Video render cancelled by user') {
  const code = (signal?.reason?.code === 'E_TIMEOUT' || signal?.reason?.name === 'TimeoutError') ? 'E_TIMEOUT' : 'E_CANCELLED';
  const msg = signal?.reason?.message || (code === 'E_TIMEOUT' ? 'Video render timed out' : fallbackMsg);
  // Plain Error avoids TypeError on Chromium's read-only DOMException.code getter.
  const err = new Error(msg);
  err.name = 'AbortError';
  err.code = code;
  return err;
}

function checkVideoAbort(signal) {
  if (signal?.aborted) throw createVideoAbortError(signal);
}

export function formatTimecode(frame, fps = 30) {
  const rawFps = Number(fps);
  const safeFps = Number.isFinite(rawFps) && rawFps > 0 ? Math.max(1, Math.round(rawFps)) : 30;
  const rawFrame = Number(frame);
  const f = Number.isFinite(rawFrame) ? Math.max(0, Math.round(rawFrame)) : 0;
  const ff = f % safeFps;
  const totalSec = Math.floor(f / safeFps);
  const ss = totalSec % 60;
  const totalMin = Math.floor(totalSec / 60);
  const mm = totalMin % 60;
  const hh = Math.floor(totalMin / 60);
  const pad2 = (n) => String(n).padStart(2, '0');
  return `${pad2(hh)}:${pad2(mm)}:${pad2(ss)}:${pad2(ff)}`;
}

export const VIDEO_BUDGET = {
  MAX_WIDTH: 1920,
  MAX_HEIGHT: 1080,
  MAX_DIM: 1920,
  MAX_PIXELS: 1920 * 1080,
  MAX_WEBGPU_DIM: 3840,
  MAX_WEBGPU_PIXELS: 3840 * 2160,
  MAX_FRAMES: 1800,
  MAX_BYTES: 256 * 1024 * 1024, // 256 MiB
};

export function normalizeVideoFormat(rawFormat = 'mp4') {
  const f = String(rawFormat || 'mp4').toLowerCase().trim();
  if (f === 'webm' || f === 'vp9' || f === 'vp8') return 'webm';
  if (f === 'png' || f === 'png-sequence' || f === 'png_sequence' || f === 'zip' || f === 'frames') {
    return 'png-sequence';
  }
  if (f === 'auto') return 'auto';
  return 'mp4';
}

export function buildExportFilename(baseName, format, width, height) {
  const ext = format === 'webm' ? 'webm' : (format === 'png-sequence' ? 'zip' : 'mp4');
  const raw = String(baseName || '').trim();
  if (!raw) {
    return `blender_render_${width}x${height}_${Date.now()}.${ext}`;
  }
  const clean = raw
    .replace(/[<>:"/\\|?*\x00-\x1f]+/g, '_')
    .replace(/\.(mp4|webm|zip)$/i, '')
    .replace(/^\.+|\.+$/g, '')
    .trim();
  return `${clean || 'blender_render'}.${ext}`;
}

export class VideoExportManager {
  /**
   * @param {Object} options
   * @param {THREE.WebGLRenderer} options.renderer
   * @param {THREE.Scene} options.scene
   * @param {THREE.Camera} options.camera
   * @param {RasterRenderer} [options.rasterRenderer]
   * @param {TimelineEngine} options.timeline
   * @param {Object} [options.engineInstance] Optional BlenderEngine instance (paused during export to avoid rAF races)
   */
  constructor(options = {}) {
    this.renderer = options.renderer;
    this.scene = options.scene;
    this.camera = options.camera;
    this.rasterRenderer = options.rasterRenderer || null;
    this.timeline = options.timeline || null;
    this.engineInstance = options.engineInstance || null;
    this.isExporting = false;
    // Look-dev mặc định cho video: dùng đúng preset đang bật ở viewport.
    this.postProcess = options.postProcess !== false;
    this.postPreset = options.postPreset || null;
  }

  /**
   * Validates render request against resource budget.
   * Supports landscape (1920x1080), portrait (1080x1920), and square (1080x1080) up to 2.07 MP.
   */
  validateBudget(options = {}) {
    const format = normalizeVideoFormat(options.format || 'mp4');
    let width = Math.round(Number(options.width) || 1280);
    let height = Math.round(Number(options.height) || 720);
    const startFrame = options.startFrame !== undefined
      ? Math.round(Number(options.startFrame))
      : Math.round(this.timeline?.startFrame || 0);
    const rawEnd = options.endFrame !== undefined
      ? Math.round(Number(options.endFrame))
      : Math.round(this.timeline?.endFrame || 100);
    const endFrame = Math.max(startFrame, rawEnd);
    const frameStep = Math.max(1, Math.min(60, Math.round(Number(options.frameStep) || 1)));
    const totalFrames = Math.max(1, Math.floor((endFrame - startFrame) / frameStep) + 1);

    const isWebGpu = options.engine === 'webgpu';
    const maxDim = isWebGpu ? VIDEO_BUDGET.MAX_WEBGPU_DIM : VIDEO_BUDGET.MAX_DIM;
    const maxPixels = isWebGpu ? VIDEO_BUDGET.MAX_WEBGPU_PIXELS : VIDEO_BUDGET.MAX_PIXELS;
    if (width < 16 || height < 16) {
      throw new Error(`Video resolution ${width}x${height} is below minimum 16x16`);
    }
    if (
      width > maxDim ||
      height > maxDim ||
      (width * height) > maxPixels
    ) {
      throw new Error(
        `Video resolution ${width}x${height} exceeds budget maximum ${isWebGpu ? '3840x2160' : `${VIDEO_BUDGET.MAX_WIDTH}x${VIDEO_BUDGET.MAX_HEIGHT}`}`
      );
    }
    if (totalFrames > VIDEO_BUDGET.MAX_FRAMES) {
      throw new Error(
        `Frame count ${totalFrames} exceeds budget maximum ${VIDEO_BUDGET.MAX_FRAMES} frames`
      );
    }

    // H.264 / VP9 YUV420p requires even dimensions
    if (format !== 'png-sequence') {
      width = Math.max(16, width & ~1);
      height = Math.max(16, height & ~1);
    }

    return { width, height, startFrame, endFrame, frameStep, totalFrames, format };
  }

  /**
   * Renders the timeline animation frame-by-frame and exports to MP4, WebM, or PNG Sequence ZIP.
   * @param {Object} [options]
   * @param {number} [options.width=1280]
   * @param {number} [options.height=720]
   * @param {number} [options.fps=30]
   * @param {number} [options.bitrate=6000000]
   * @param {number} [options.startFrame]
   * @param {number} [options.endFrame]
   * @param {number} [options.frameStep=1]
   * @param {'mp4'|'webm'|'auto'|'png-sequence'} [options.format='mp4']
   * @param {string} [options.filename]
   * @param {'raster'|'rust'} [options.engine='raster']
   * @param {boolean} [options.postProcess=true]
   * @param {'fast'|'studio'|'cinematic'} [options.postPreset]
   * @param {boolean} [options.transparent=false] Transparent alpha background (PNG sequence / WebM)
   * @param {THREE.Camera} [options.camera] Override render camera
   * @param {Object} [options.engineInstance] Optional BlenderEngine instance to pause during export
   * @param {Object} [options.simulationManager] Optional Rapier SimulationManager
   * @param {boolean} [options.stepPhysics=false] Step physics deterministically per frame during export
   * @param {AbortSignal} [options.signal]
   * @param {Function} [options.onProgress] ({ progress, frame, frameIndex, totalFrames, elapsedMs, fpsRate }) => void
   * @param {Function} [options.onFramePreview] ({ canvas, frame, frameIndex, totalFrames, frameHash }) => void
   * @returns {Promise<Object>}
   */
  async renderVideo(options = {}) {
    if (this.isExporting) {
      const busyErr = new Error('A video render job is already running');
      busyErr.code = 'E_BUSY';
      throw busyErr;
    }

    const signal = options.signal || null;
    checkVideoAbort(signal);

    const engineInst = options.engineInstance || this.engineInstance || null;
    const lockKey = resolveVideoExportLockKey({ engineInstance: engineInst, renderer: this.renderer, scene: this.scene });
    let ownedLock = null;
    if (options._lockToken !== undefined) {
      if (_videoExportLocks.get(lockKey)?.token !== options._lockToken) {
        const busyErr = new Error('Video export lock token is invalid or no longer held.');
        busyErr.code = 'E_BUSY';
        throw busyErr;
      }
    } else {
      ownedLock = acquireVideoExportLock({ engineInstance: lockKey }, options._lockOwner || 'video-export', options._lockLabel || 'Video render');
    }

    this.isExporting = true;
    try {
      return await this._renderLocked(options, signal, engineInst);
    } finally {
      this.isExporting = false;
      ownedLock?.release();
    }
  }

  async _renderLocked(options, signal, engineInst) {
    const renderCamera = options.camera || this.camera;
    const origFrame = this.timeline ? this.timeline.currentFrame : 0;
    const origPlaying = Boolean(this.timeline?.isPlaying);
    const origTimelineStart = this.timeline ? this.timeline.startFrame : undefined;
    const origTimelineEnd = this.timeline ? this.timeline.endFrame : undefined;
    const hasPrevToneExposure = Boolean(this.renderer && typeof this.renderer.toneMappingExposure === 'number');
    const prevToneMappingExposure = hasPrevToneExposure ? this.renderer.toneMappingExposure : null;
    const prevEngineRunning = Boolean(engineInst?.isRunning);
    const prevOverrideSize = engineInst ? engineInst._renderOverrideSize : null;
    const prevControlsEnabled = engineInst?.controls ? engineInst.controls.enabled : null;
    const prevSuppressRender = engineInst ? Boolean(engineInst._suppressRender) : false;
    const prevGovEnabled = engineInst?.viewportGovernor ? Boolean(engineInst.viewportGovernor.enabled) : null;
    const prevGovNavigating = engineInst?.viewportGovernor ? Boolean(engineInst.viewportGovernor.isNavigating) : null;
    const prevGovLowFps = engineInst?.viewportGovernor ? Boolean(engineInst.viewportGovernor.lowFpsProtection) : null;
    const prevCamAspect = renderCamera?.isPerspectiveCamera ? renderCamera.aspect : undefined;
    const prevCamLeft = renderCamera?.isOrthographicCamera ? renderCamera.left : undefined;
    const prevCamRight = renderCamera?.isOrthographicCamera ? renderCamera.right : undefined;
    const prevRendererSize = (this.renderer && typeof this.renderer.getSize === 'function')
      ? (() => { const v = { x: 0, y: 0, set(x, y) { this.x = x; this.y = y; return this; } }; this.renderer.getSize(v); return { width: v.x, height: v.y }; })()
      : null;
    const prevPixelRatio = (this.renderer && typeof this.renderer.getPixelRatio === 'function')
      ? this.renderer.getPixelRatio()
      : null;

    let frameSource = null;
    let encoder = null;
    let preparedAudio = null;
    let pathtraceManager = null;
    let rustCache = null;
    let webgpuTracer = null;
    let stepPhysics = false;
    let simManager = null;
    let didMutateSharedState = false;

    try {
      const { width, height, startFrame, endFrame, frameStep, totalFrames, format: requestedFormat } =
        this.validateBudget(options);
      const fps = Math.max(1, Math.min(120, Math.round(Number(options.fps) || (this.timeline?.fps || 30))));
      const bitrate = Math.max(500_000, Math.min(40_000_000, Math.round(Number(options.bitrate) || 6_000_000)));
      const onProgress = typeof options.onProgress === 'function' ? options.onProgress : null;
      const onFramePreview = typeof options.onFramePreview === 'function' ? options.onFramePreview : null;
      simManager = options.simulationManager || null;
      stepPhysics = Boolean(
        options.stepPhysics &&
        simManager &&
        (typeof simManager.stepFrames === 'function' || typeof simManager.step === 'function')
      );
      if (stepPhysics && !simManager.ready && typeof simManager.ensureInit === 'function') {
        await simManager.ensureInit();
        checkVideoAbort(signal);
      }

      // Hero frames option: e.g. [0] or { frames: [0], samples: 16 }
      const heroConfig = options.heroFrames;
      const heroFramesSet = new Set(
        Array.isArray(heroConfig)
          ? heroConfig
          : (Array.isArray(heroConfig?.frames) ? heroConfig.frames : [])
      );
      const heroSamples = Math.min(
        typeof heroConfig?.samples === 'number' ? heroConfig.samples : 16,
        32
      );

      let engineKind = options.engine === 'webgpu' ? 'webgpu' : (options.engine === 'rust' ? 'rust' : 'raster');
      const isCycles = engineKind === 'rust' || engineKind === 'webgpu';
      const rustOpts = isCycles
        ? {
            samples: Math.max(1, Math.min(256, Math.round(Number(options.rustSamples) || 16))),
            maxBounces: Math.max(1, Math.min(12, Math.round(options.rustMaxBounces ?? 5))),
            denoise: options.rustDenoise !== false,
            adaptiveThreshold: options.rustAdaptive ?? 0.015,
            fixedSeed: options.rustFixedSeed !== false,
            temporalReproject: options.rustTemporal !== false,
            temporalBlend: options.rustTemporalBlend ?? 0.7,
            shutter: Math.max(0, Math.min(1, Number(options.rustShutter ?? options.motionBlurShutter ?? 0) || 0)),
            exposure: Number.isFinite(options.exposure) ? options.exposure : (this.renderer?.toneMappingExposure || 1),
            tonemap: options.tonemap || options.rustTonemap || 'agx',
            tonemapLook: options.rustTonemapLook || options.tonemapLook || 'base',
            threads: options.rustThreads || 0,
            upscale: options.upscale || 'off',
            renderScale: options.renderScale ?? null,
            upscaleSharpness: options.upscaleSharpness ?? 0.35,
          }
        : null;
      const colorGrade = options.colorGrade || null;
      const metadataBurnIn = options.metadataBurnIn || false;
      const metadataPosition = (typeof metadataBurnIn === 'object' && metadataBurnIn?.position) || 'bottom';
      const cameraLabel = options.cameraName || renderCamera?.parent?.name || renderCamera?.name || 'Viewport';

      checkVideoAbort(signal);

      let resolvedFormat = requestedFormat;
      if (resolvedFormat === 'auto') {
        const caps = await VideoEncoderClient.probeCapabilities(width, height, fps);
        checkVideoAbort(signal);
        resolvedFormat = caps.mp4 ? 'mp4' : (caps.webm ? 'webm' : 'png-sequence');
      }

      const previewOnly = Boolean(options.previewOnly);
      const isPngSequence = resolvedFormat === 'png-sequence';
      const needEncoder = !isPngSequence && !previewOnly;
      const transparent = Boolean(options.transparent && resolvedFormat !== 'mp4');

      const ensureFrameSource = async () => {
        if (!frameSource) {
          frameSource = new FrameSource({
            renderer: this.renderer,
            scene: this.scene,
            camera: renderCamera,
            rasterRenderer: this.rasterRenderer,
            width,
            height,
            transparent,
            postProcess: options.postProcess !== undefined ? options.postProcess : this.postProcess,
            preset: options.postPreset !== undefined ? options.postPreset : this.postPreset,
          });
          await frameSource.init();
          checkVideoAbort(signal);
        }
        return frameSource;
      };

      const toAudioEncoderOpts = (audio) => (audio ? {
        codec: audio.codec,
        webcodecsCodec: audio.webcodecsCodec,
        numberOfChannels: audio.numberOfChannels,
        sampleRate: audio.sampleRate,
        bitrate: audio.bitrate,
      } : null);
      const includeAudio = needEncoder && options.includeAudio !== false;
      const audioSource = includeAudio ? (options.audioSource || options.audioBuffer || null) : null;
      const audioStartSec = Number.isFinite(options.audioStartSec)
        ? Math.max(0, options.audioStartSec)
        : (startFrame / fps);
      const clipDurationSec = totalFrames / fps;

      didMutateSharedState = true;
      if (this.timeline && origPlaying) {
        this.timeline.pause();
      }
      if (this.timeline) {
        if (startFrame < this.timeline.startFrame) {
          this.timeline.startFrame = startFrame;
        }
        if (endFrame > this.timeline.endFrame) {
          this.timeline.endFrame = endFrame;
        }
      }

      if (!isCycles && hasPrevToneExposure && Number.isFinite(options.exposure)) {
        this.renderer.toneMappingExposure = Math.max(0, Number(options.exposure));
      }

      if (engineInst) {
        if (prevEngineRunning && typeof engineInst.stop === 'function') {
          engineInst.stop();
        }
        engineInst._suppressRender = true;
        if (engineInst.viewportGovernor) {
          engineInst.viewportGovernor.settleNow?.(false);
          engineInst.viewportGovernor.enabled = false;
          engineInst.viewportGovernor.isNavigating = false;
          engineInst.viewportGovernor.lowFpsProtection = false;
        }
        engineInst._renderOverrideSize = { width, height };
        if (engineInst.controls) engineInst.controls.enabled = false;
        engineInst.lodManager?.update?.(renderCamera, 1.0);
        engineInst.instancingSystem?.update?.(renderCamera, 1.0, 0);
      }

      const startedAt = typeof performance !== 'undefined' ? performance.now() : Date.now();
      const pngArchive = (isPngSequence && !previewOnly) ? {} : null;
      let zeroCopyFrames = 0;
      const zeroCopyRequested = options.zeroCopy === true;
      const allowUntaggedZeroCopy = options.allowUntaggedZeroCopy === true;
      const requireBt709I420 = !isPngSequence && !previewOnly && !transparent && !allowUntaggedZeroCopy && typeof VideoFrame !== 'undefined';
      const zeroCopyBypassReason = (zeroCopyRequested && requireBt709I420) ? 'bt709-color-contract' : null;
      let fallbackReason = null;
      let rustYuvBuffer = null;

      return await runWithRenderSubdiv(this.scene, async () => {
        if (!isCycles) {
          await ensureFrameSource();
        } else {
          await initVideoKernel();
          checkVideoAbort(signal);
        }

        const prepareAudioForCodec = async (codec) => {
          if (!audioSource || !needEncoder) return null;
          try {
            return await prepareAudioTrackForExport(audioSource, {
              startSec: audioStartSec,
              durationSec: clipDurationSec,
              bitrate: options.audioBitrate || 128_000,
              codec,
              signal,
            });
          } catch (err) {
            if (err?.name === 'AbortError') throw err;
            console.warn('[VideoExport] Audio decode/prepare skipped:', err?.message || err);
            return null;
          }
        };

        if (audioSource && needEncoder) {
          preparedAudio = await prepareAudioForCodec(resolvedFormat === 'webm' ? 'opus' : 'aac');
          checkVideoAbort(signal);
        }

        if (needEncoder) {
          const requestedVideoCodec = options.videoCodec ?? options.codec ?? 'auto';
          encoder = new VideoEncoderClient({
            width,
            height,
            fps,
            bitrate,
            format: resolvedFormat,
            videoCodec: requestedVideoCodec,
            audio: toAudioEncoderOpts(preparedAudio),
          });
          await encoder.init();
          checkVideoAbort(signal);

          // If MP4 failed to configure (e.g. open-source Chromium without H.264) and caller allowed fallback
          if (!encoder.canEncode() && options.allowWebmFallback && resolvedFormat === 'mp4' && requestedVideoCodec === 'auto') {
            fallbackReason = 'mp4-encoder-unsupported';
            encoder.dispose();
            resolvedFormat = 'webm';
            if (audioSource) {
              preparedAudio = await prepareAudioForCodec('opus');
              checkVideoAbort(signal);
            }
            encoder = new VideoEncoderClient({
              width,
              height,
              fps,
              bitrate,
              format: 'webm',
              videoCodec: 'auto',
              audio: toAudioEncoderOpts(preparedAudio),
            });
            await encoder.init();
            checkVideoAbort(signal);
          }

          if (!encoder.canEncode()) {
            const unsupportedErr = new Error(
              encoder.error?.message ||
              `This browser does not support WebCodecs ${resolvedFormat.toUpperCase()} encoding. ` +
              'Switch output format to WebM or PNG Sequence (.zip), or use Chrome/Edge.'
            );
            unsupportedErr.code = 'ENCODER_UNSUPPORTED';
            throw unsupportedErr;
          }
        }

        if (stepPhysics) {
          try {
            if (typeof simManager.init === 'function') await simManager.init();
            else if (typeof simManager.ensureReady === 'function') await simManager.ensureReady();
            checkVideoAbort(signal);
            if (typeof simManager.reset === 'function') simManager.reset();
          } catch (err) {
            if (err?.name === 'AbortError') throw err;
            console.warn('[VideoExport] Physics init warning:', err?.message || err);
          }
        }

        const padWidth = Math.max(4, String(endFrame).length);
        const yieldFrame = () => new Promise((resolve) => setTimeout(resolve, 0));
        let lastYieldAt = typeof performance !== 'undefined' ? performance.now() : Date.now();
        const frameDurationUs = Math.round(1_000_000 / fps);
        let physicsAccum = 0;

        for (let i = 0; i < totalFrames; i++) {
          checkVideoAbort(signal);

          const currentFrame = startFrame + i * frameStep;
          if (this.timeline) {
            this.timeline.seekToFrame(currentFrame, true);
          }
          if (engineInst && typeof engineInst.markShadowDirty === 'function') {
            engineInst.markShadowDirty();
          }
          if (this.renderer?.shadowMap) {
            this.renderer.shadowMap.needsUpdate = true;
          }
          if (stepPhysics && i > 0) {
            try {
              if (typeof simManager.stepFrames === 'function') {
                const fixedDt = simManager.fixedDt || (1 / 60);
                physicsAccum += frameStep / fps;
                const subSteps = Math.floor((physicsAccum + 1e-9) / fixedDt);
                if (subSteps > 0) {
                  simManager.stepFrames(subSteps);
                  physicsAccum -= subSteps * fixedDt;
                }
              } else {
                simManager.step(frameStep / fps);
              }
            } catch (_) {}
          }
          if (typeof options.onBeforeFrame === 'function') {
            await options.onBeforeFrame({
              frameIndex: i,
              currentFrame,
              timeSec: i / fps,
              totalFrames,
            });
          }

          checkVideoAbort(signal);
          const timestampUs = Math.round((i * 1_000_000) / fps);
          const engineTag = engineKind === 'webgpu'
            ? `WEBGPU CYCLES ${rustOpts.samples}SPP`
            : (engineKind === 'rust' ? `RUST CYCLES ${rustOpts.samples}SPP` : 'WEBGL EEVEE');
          const metadataText = metadataBurnIn
            ? (typeof metadataBurnIn === 'object' && typeof metadataBurnIn.format === 'function'
                ? metadataBurnIn.format({ frame: currentFrame, frameIndex: i, totalFrames, fps, width, height, cameraLabel, engine: engineKind })
                : `F:${String(currentFrame).padStart(padWidth, '0')} | ${formatTimecode(currentFrame, fps)} | CAM:${cameraLabel} | ${engineTag} | ${width}X${height}`)
            : null;

          let frameInput = null;
          let previewCanvas = null;
          let frameHash = 0n;
          let ownedVideoFrame = null;

          try {
            if (engineKind === 'webgpu' && rustOpts) {
              if (!rustCache) rustCache = { pool: null, kernel: null, bytes: null, basePacked: null, refitCount: 0, webgpu: null };
              if (!webgpuTracer) {
                try {
                  const { WebGPUPathTracer } = await import('./webgpu-pathtracer.js');
                  const tracer = await WebGPUPathTracer.create({ offscreen: true });
                  if (tracer) {
                    webgpuTracer = tracer;
                  } else {
                    fallbackReason = 'webgpu-unavailable';
                    console.warn('[VideoExport] WebGPU unavailable — falling back to Rust CPU Path Tracer.');
                    engineKind = 'rust';
                  }
                } catch (err) {
                  fallbackReason = err?.message || 'webgpu-init-failed';
                  console.warn('[VideoExport] WebGPU init failed — falling back to Rust CPU Path Tracer:', fallbackReason);
                  engineKind = 'rust';
                }
              }
              if (webgpuTracer) {
                try {
                  const gpuCanvas = await this._renderWebGpuFrame({
                    tracer: webgpuTracer,
                    camera: renderCamera,
                    width,
                    height,
                    transparent,
                    signal,
                    frameIdx: i,
                    totalFrames,
                    rustCache,
                    colorGrade,
                    metadataText,
                    metadataPosition,
                    onChunkProgress: onFramePreview
                      ? ({ samplesDone, samplesTarget }) => {
                          onFramePreview({
                            canvas: null,
                            frame: currentFrame,
                            frameIndex: i,
                            totalFrames,
                            samplesDone,
                            samplesTarget,
                            progressive: true,
                          });
                        }
                      : null,
                    ...rustOpts,
                  });
                  previewCanvas = gpuCanvas;
                  if (!isPngSequence && !previewOnly && typeof VideoFrame !== 'undefined') {
                    const encoded = this._encodeCanvasForFrameInput(
                      gpuCanvas,
                      width,
                      height,
                      timestampUs,
                      frameDurationUs,
                      rustYuvBuffer,
                      { requireBt709I420, allowUntaggedZeroCopy, colorGrade, metadataText }
                    );
                    if (encoded.yuvBuf) rustYuvBuffer = encoded.yuvBuf;
                    ownedVideoFrame = encoded.videoFrame;
                    frameInput = encoded.frameInput;
                    if (encoded.zeroCopy) zeroCopyFrames++;
                  } else {
                    frameInput = gpuCanvas;
                  }
                } catch (err) {
                  if (err?.name === 'WebGPUDeviceLostError') {
                    fallbackReason = err.message || 'webgpu-device-lost';
                    console.warn('[VideoExport] WebGPU device lost mid-render — seamlessly switching to Rust CPU Path Tracer:', err.message);
                    try { webgpuTracer.dispose(); } catch (_) {}
                    webgpuTracer = null;
                    if (rustCache) {
                      rustCache.basePacked = null;
                      rustCache.refitCount = 0;
                    }
                    engineKind = 'rust';
                  } else {
                    throw err;
                  }
                }
              }
            }

            if (engineKind === 'rust' && rustOpts && !frameInput) {
              if (!rustCache) rustCache = { pool: null, kernel: null, bytes: null, basePacked: null, refitCount: 0 };
              const wantRustI420 = !isPngSequence && !previewOnly && typeof VideoFrame !== 'undefined';
              const rustOut = await this._renderRustFrame({
                camera: renderCamera,
                width,
                height,
                transparent,
                signal,
                frameIdx: i,
                currentFrame,
                totalFrames,
                rustCache,
                colorGrade,
                metadataText,
                metadataPosition,
                returnResult: true,
                needCanvas: isPngSequence || previewOnly || Boolean(onFramePreview) || !wantRustI420,
                onPassPreview: onFramePreview
                  ? (passCanvas, doneSamples) => {
                      onFramePreview({
                        canvas: passCanvas,
                        frame: currentFrame,
                        frameIndex: i,
                        totalFrames,
                        samplesDone: doneSamples,
                        samplesTarget: rustOpts.samples,
                        progressive: true,
                      });
                    }
                  : null,
                ...rustOpts,
              });
              const rustRgba = rustOut?.rgba || null;
              let rustCanvas = (rustOut && typeof rustOut === 'object' && 'canvas' in rustOut) ? rustOut.canvas : rustOut;
              previewCanvas = onFramePreview ? rustCanvas : null;

              if (wantRustI420 && rustRgba) {
                const i420 = this._rgbaToBt709I420VideoFrame(
                  rustRgba,
                  width,
                  height,
                  timestampUs,
                  frameDurationUs,
                  rustYuvBuffer
                );
                rustYuvBuffer = i420.yuvBuf;
                ownedVideoFrame = i420.videoFrame;
                frameInput = ownedVideoFrame;
              } else {
                if (isPngSequence || previewOnly) previewCanvas = rustCanvas;
                frameInput = rustCanvas;
              }
            } else if (!frameInput && heroFramesSet.has(currentFrame)) {
              console.warn(
                `[VideoExport] Hero frame ${currentFrame} rendered with path-tracing (samples=${heroSamples}). ` +
                'Warning: Video animation sequences may exhibit temporal flicker between frames.'
              );
              if (!pathtraceManager) {
                const { PathTraceRenderManager } = await import('./pathtrace-render.js');
                pathtraceManager = new PathTraceRenderManager({
                  engine: engineInst || {
                    renderer: this.renderer,
                    scene: this.scene,
                    camera: renderCamera,
                    lights: engineInst?.lights || null,
                  },
                  sceneManager: engineInst?.sceneManager || null,
                });
              }
              const ptResult = await pathtraceManager.renderHeroFrame({
                frameIndex: currentFrame,
                samples: heroSamples,
                width,
                height,
                denoise: true,
                signal,
                camera: renderCamera,
                timeline: this.timeline,
              });
              const heroCanvas = ptResult?.canvas || null;
              let gradedHero = heroCanvas;
              if (gradedHero && (colorGrade || metadataText)) {
                gradedHero = this._applyPostGradeToCanvas(gradedHero, width, height, {
                  colorGrade,
                  metadataText,
                  metadataPosition,
                });
              }
              previewCanvas = gradedHero;
              if (gradedHero && !isPngSequence && !previewOnly && typeof VideoFrame !== 'undefined') {
                const encoded = this._encodeCanvasForFrameInput(
                  gradedHero,
                  width,
                  height,
                  timestampUs,
                  frameDurationUs,
                  rustYuvBuffer,
                  { requireBt709I420, allowUntaggedZeroCopy, colorGrade, metadataText }
                );
                if (encoded.yuvBuf) rustYuvBuffer = encoded.yuvBuf;
                ownedVideoFrame = encoded.videoFrame;
                frameInput = encoded.frameInput;
                if (encoded.zeroCopy) zeroCopyFrames++;
              } else {
                frameInput = gradedHero;
              }
            }

            if (!frameInput) {
              const fs = await ensureFrameSource();
              const wantRasterBt709I420 = requireBt709I420;
              const needPixels = isPngSequence || Boolean(previewOnly || colorGrade || metadataText || transparent || wantRasterBt709I420);
              const capOpts = {
                timestampUs,
                durationUs: frameDurationUs,
                createVideoFrame: needEncoder && !wantRasterBt709I420,
                zeroCopy: allowUntaggedZeroCopy && !needPixels,
                needPixels,
                drawToCanvas: Boolean(isPngSequence || previewOnly || onFramePreview),
                colorGrade,
                metadataText,
                metadataPosition,
              };
              const captured = fs.captureFrameAsync ? await fs.captureFrameAsync(capOpts) : fs.captureFrame(capOpts);
              frameHash = captured.frameHash;
              if (captured.zeroCopy) zeroCopyFrames++;
              ownedVideoFrame = captured.videoFrame || null;
              if (wantRasterBt709I420) {
                if (!captured.pixelBuffer) {
                  throw new Error('Rec.709 I420 export requires captured RGBA pixelBuffer from FrameSource.');
                }
                const i420 = this._rgbaToBt709I420VideoFrame(
                  captured.pixelBuffer,
                  width,
                  height,
                  timestampUs,
                  frameDurationUs,
                  rustYuvBuffer
                );
                rustYuvBuffer = i420.yuvBuf;
                ownedVideoFrame = i420.videoFrame;
              }
              frameInput = ownedVideoFrame || captured.canvas || fs.canvas;
              previewCanvas = captured.canvas || fs.canvas;
            }

            if (onFramePreview && previewCanvas) {
              try {
                onFramePreview({
                  canvas: previewCanvas,
                  frame: currentFrame,
                  frameIndex: i,
                  totalFrames,
                  frameHash,
                });
              } catch (_) {}
            }

            if (!previewOnly) {
              if (isPngSequence) {
                const pngEncoder = frameSource || FrameSource.prototype;
                const pngBytes = await pngEncoder.encodeCanvasToPngBytes(previewCanvas);
                const frameLabel = String(currentFrame).padStart(padWidth, '0');
                pngArchive[`frame_${frameLabel}.png`] = pngBytes;
              } else {
                const inputForEncoder = frameInput;
                if (ownedVideoFrame && inputForEncoder === ownedVideoFrame) {
                  // Clear reference before addFrame because VideoEncoderClient.addFrame closes it in finally.
                  ownedVideoFrame = null;
                }
                await encoder.addFrame(inputForEncoder, i, timestampUs);
              }
            }
          } finally {
            if (ownedVideoFrame && typeof ownedVideoFrame.close === 'function') {
              try {
                ownedVideoFrame.close();
              } catch (_) {}
            }
          }

          checkVideoAbort(signal);
          if (onProgress) {
            const elapsedMs = (typeof performance !== 'undefined' ? performance.now() : Date.now()) - startedAt;
            const fpsRate = elapsedMs > 0 ? ((i + 1) * 1000) / elapsedMs : 0;
            onProgress({
              progress: (i + 1) / totalFrames,
              frame: currentFrame,
              frameIndex: i,
              totalFrames,
              elapsedMs,
              fpsRate,
            });
          }

          // Yield periodically (~40ms cadence) so Cancel & preview stay responsive without 4ms/frame timer clamp penalty
          if (onFramePreview || onProgress) {
            const nowMs = typeof performance !== 'undefined' ? performance.now() : Date.now();
            if (nowMs - lastYieldAt >= 40) {
              lastYieldAt = nowMs;
              await yieldFrame();
            }
          }
        }

        checkVideoAbort(signal);
        let blob;
        let hasAudio = false;
        let videoCodec = null;
        let audioCodec = null;
        let mimeType = 'video/mp4';

        if (previewOnly) {
          blob = null;
          mimeType = 'image/png';
          videoCodec = 'preview';
        } else if (isPngSequence) {
          const { zipSync, strToU8 } = await import('three/addons/libs/fflate.module.js');
          const manifest = {
            studio: 'Web Blender Studio',
            format: 'png-sequence',
            width,
            height,
            fps,
            startFrame,
            endFrame,
            frameStep,
            frameCount: totalFrames,
            duration: totalFrames / fps,
            engine: engineKind,
            transparent,
            createdAt: new Date().toISOString(),
          };
          pngArchive['render_manifest.json'] = strToU8(JSON.stringify(manifest, null, 2));
          // PNGs are already deflated, level 0 makes zipping instant with zero CPU waste
          const zipped = zipSync(pngArchive, { level: 0 });
          mimeType = 'application/zip';
          blob = new Blob([zipped], { type: mimeType });
          videoCodec = 'png';
        } else {
          if (preparedAudio && encoder.audioEncoder) {
            await encoder.addAudioPcm(preparedAudio.channels, preparedAudio.sampleRate, signal);
          }
          checkVideoAbort(signal);
          blob = await encoder.finalize({ requireFrames: true });
          checkVideoAbort(signal);
          if (encoder.encodedChunkCount !== totalFrames) {
            throw new Error(`Encoded ${encoder.encodedChunkCount} of ${totalFrames} frames`);
          }
          hasAudio = encoder.hasAudio();
          videoCodec = encoder.activeVideoCodec;
          audioCodec = hasAudio ? encoder.activeAudioCodec : null;
          mimeType = encoder.mimeType || (resolvedFormat === 'webm' ? 'video/webm' : 'video/mp4');
        }

        checkVideoAbort(signal);
        const renderMs = (typeof performance !== 'undefined' ? performance.now() : Date.now()) - startedAt;
        if (blob && blob.size > VIDEO_BUDGET.MAX_BYTES) {
          throw new Error(
            `Exported video (${(blob.size / (1024 * 1024)).toFixed(1)} MB) exceeds 256 MB budget limit.`
          );
        }
        const duration = totalFrames / fps;
        const finalFilename = buildExportFilename(options.filename, resolvedFormat, width, height);

        return {
          blob,
          filename: finalFilename,
          frameExact: !previewOnly && (isPngSequence || encoder.encodedChunkCount === totalFrames),
          format: resolvedFormat,
          mimeType,
          duration,
          frameCount: totalFrames,
          startFrame,
          endFrame,
          frameStep,
          width,
          height,
          fps,
          hasAudio,
          videoCodec,
          muxerCodec: encoder?.muxerCodec || null,
          audioCodec,
          engine: engineKind,
          renderWidth: rustCache?.lastRenderInfo?.renderWidth ?? width,
          renderHeight: rustCache?.lastRenderInfo?.renderHeight ?? height,
          upscaleActive: Boolean(rustCache?.lastRenderInfo?.upscaleActive),
          fallbackReason,
          transparent,
          colorSpace: encoder?.colorSpace || 'unknown',
          colorSpaceInfo: encoder?.resolvedColorSpace ?? null,
          zeroCopyFrames,
          zeroCopyBypassReason,
          backpressureWaits: encoder?.backpressureWaits || 0,
          bvhRefits: rustCache?.refitCount || 0,
          renderMs,
          avgFps: renderMs > 0 ? (totalFrames * 1000) / renderMs : 0,
          bytes: blob?.size || 0,
        };
      });
    } finally {
      this._transferCanvas = null;
      try { webgpuTracer?.dispose(); } catch (_) {}
      try { pathtraceManager?.dispose?.(); } catch (_) {}
      try { rustCache?.pool?.dispose(); } catch (_) {}
      try { frameSource?.dispose(); } catch (_) {}
      try { encoder?.dispose(); } catch (_) {}

      if (didMutateSharedState) {
        if (stepPhysics && typeof simManager?.reset === 'function') {
          try { simManager.reset(); } catch (_) {}
        }
        if (this.timeline) {
          try {
            if (origTimelineStart !== undefined) this.timeline.startFrame = origTimelineStart;
            if (origTimelineEnd !== undefined) this.timeline.endFrame = origTimelineEnd;
            this.timeline.seekToFrame(origFrame, true);
            if (origPlaying && typeof this.timeline.play === 'function') this.timeline.play();
          } catch (_) {}
        }
        if (hasPrevToneExposure && prevToneMappingExposure !== null) {
          try { this.renderer.toneMappingExposure = prevToneMappingExposure; } catch (_) {}
        }
        if (renderCamera) {
          try {
            if (prevCamAspect !== undefined) renderCamera.aspect = prevCamAspect;
            if (prevCamLeft !== undefined) renderCamera.left = prevCamLeft;
            if (prevCamRight !== undefined) renderCamera.right = prevCamRight;
            renderCamera.updateProjectionMatrix?.();
          } catch (_) {}
        }
        if (this.renderer && prevRendererSize && typeof this.renderer.setSize === 'function') {
          try {
            if (prevPixelRatio !== null && typeof this.renderer.setPixelRatio === 'function') {
              this.renderer.setPixelRatio(prevPixelRatio);
            }
            this.renderer.setSize(prevRendererSize.width, prevRendererSize.height, false);
          } catch (_) {}
        }
        if (engineInst) {
          try { engineInst._suppressRender = prevSuppressRender; } catch (_) {}
          try {
            if (engineInst.viewportGovernor) {
              if (prevGovEnabled !== null) engineInst.viewportGovernor.enabled = prevGovEnabled;
              if (prevGovNavigating !== null) engineInst.viewportGovernor.isNavigating = prevGovNavigating;
              if (prevGovLowFps !== null) engineInst.viewportGovernor.lowFpsProtection = prevGovLowFps;
            }
          } catch (_) {}
          try { engineInst._renderOverrideSize = prevOverrideSize; } catch (_) {}
          try {
            if (engineInst.controls && prevControlsEnabled !== null) {
              engineInst.controls.enabled = prevControlsEnabled;
            }
          } catch (_) {}
          try {
            if (typeof engineInst.onResize === 'function') engineInst.onResize();
          } catch (_) {}
          try {
            if (prevEngineRunning && typeof engineInst.start === 'function') engineInst.start();
            else if (typeof engineInst.requestRender === 'function') engineInst.requestRender();
          } catch (_) {}
        }
      }
    }
  }

  _rgbaToBt709I420VideoFrame(rgba, width, height, timestampUs, durationUs, reusableBuf = null) {
    const yuvSize = (width * height) + 2 * ((width + 1) >> 1) * ((height + 1) >> 1);
    const outBuf = (reusableBuf && reusableBuf.length === yuvSize) ? reusableBuf : new Uint8Array(yuvSize);
    const yuv = rgbaToYuv420pBt709(rgba, width, height, outBuf);
    const videoFrame = new VideoFrame(yuv.contiguous, {
      format: 'I420',
      codedWidth: width,
      codedHeight: height,
      timestamp: timestampUs,
      duration: durationUs,
      colorSpace: BT709_VIDEO_COLOR_SPACE,
    });
    return { videoFrame, yuvBuf: outBuf };
  }

  _encodeCanvasForFrameInput(
    sourceCanvas,
    width,
    height,
    timestampUs,
    durationUs,
    reusableBuf = null,
    { requireBt709I420 = false, allowUntaggedZeroCopy = false, colorGrade = null, metadataText = null } = {}
  ) {
    if (requireBt709I420) {
      const i420 = this._canvasToBt709I420VideoFrame(
        sourceCanvas,
        width,
        height,
        timestampUs,
        durationUs,
        reusableBuf,
        { failClosed: true }
      );
      if (i420) {
        return {
          frameInput: i420.videoFrame,
          videoFrame: i420.videoFrame,
          yuvBuf: i420.yuvBuf,
          zeroCopy: false,
        };
      }
      throw new Error('Rec.709 I420 conversion unavailable in this environment.');
    }
    if (allowUntaggedZeroCopy && !colorGrade && !metadataText) {
      const vf = new VideoFrame(sourceCanvas, {
        timestamp: timestampUs,
        duration: durationUs,
      });
      return { frameInput: vf, videoFrame: vf, yuvBuf: reusableBuf, zeroCopy: true };
    }
    return { frameInput: sourceCanvas, videoFrame: null, yuvBuf: reusableBuf, zeroCopy: false };
  }

  _canvasToBt709I420VideoFrame(
    sourceCanvas,
    width,
    height,
    timestampUs,
    durationUs,
    reusableBuf = null,
    { failClosed = true } = {}
  ) {
    if (!sourceCanvas || typeof VideoFrame === 'undefined') return null;
    try {
      const isAliased = sourceCanvas === this._transferCanvas;
      const c2d = isAliased ? sourceCanvas : this._getTransferCanvas(width, height);
      const ctx = c2d.getContext?.('2d', { willReadFrequently: true });
      if (!ctx || typeof ctx.getImageData !== 'function') {
        if (failClosed) {
          throw new Error('2D canvas transfer context unavailable for Rec.709 I420 conversion.');
        }
        return null;
      }
      if (!isAliased) {
        if (typeof ctx.drawImage !== 'function') {
          if (failClosed) throw new Error('2D canvas drawImage unavailable for Rec.709 I420 conversion.');
          return null;
        }
        ctx.save?.();
        ctx.globalAlpha = 1;
        ctx.globalCompositeOperation = 'copy';
        ctx.clearRect?.(0, 0, width, height);
        ctx.drawImage(sourceCanvas, 0, 0, width, height);
        ctx.restore?.();
      }
      const img = ctx.getImageData(0, 0, width, height);
      return this._rgbaToBt709I420VideoFrame(img.data, width, height, timestampUs, durationUs, reusableBuf);
    } catch (err) {
      if (failClosed) {
        throw (err instanceof Error ? err : new Error(`Rec.709 I420 conversion failed: ${String(err)}`));
      }
      return null;
    }
  }

  _getTransferCanvas(width, height) {
    if (!this._transferCanvas) {
      this._transferCanvas = typeof OffscreenCanvas !== 'undefined'
        ? new OffscreenCanvas(width, height)
        : Object.assign(document.createElement('canvas'), { width, height });
    } else if (this._transferCanvas.width !== width || this._transferCanvas.height !== height) {
      this._transferCanvas.width = width;
      this._transferCanvas.height = height;
    }
    return this._transferCanvas;
  }

  _applyPostGradeToCanvas(sourceCanvas, width, height, { colorGrade, metadataText, metadataPosition = 'bottom' } = {}) {
    if (!sourceCanvas || (!colorGrade && !metadataText)) return sourceCanvas;
    const isAliased = sourceCanvas === this._transferCanvas;
    const c2d = isAliased ? sourceCanvas : this._getTransferCanvas(width, height);
    const ctx = c2d.getContext('2d', { willReadFrequently: true });
    if (!isAliased) {
      ctx.save?.();
      ctx.globalAlpha = 1;
      ctx.globalCompositeOperation = 'copy';
      ctx.clearRect?.(0, 0, width, height);
      ctx.drawImage(sourceCanvas, 0, 0, width, height);
      ctx.restore?.();
    }
    const img = ctx.getImageData(0, 0, width, height);
    if (colorGrade) applyColorGradeInPlace(img.data, width, height, colorGrade);
    if (metadataText) burnInMetadataInPlace(img.data, width, height, metadataText, { position: metadataPosition });
    ctx.putImageData(img, 0, 0);
    return c2d;
  }

  async _renderWebGpuFrame({
    tracer,
    camera: srcCamera = null,
    width,
    height,
    transparent = false,
    samples = 16,
    maxBounces = 5,
    denoise = true,
    signal = null,
    frameIdx = 0,
    totalFrames = 1,
    rustCache = null,
    adaptiveThreshold = 0.025,
    fixedSeed = true,
    temporalReproject = true,
    shutter = 0,
    exposure = 1,
    tonemap = 'agx',
    tonemapLook = 'base',
    upscale = 'off',
    renderScale = null,
    upscaleSharpness = 0.35,
    colorGrade = null,
    metadataText = null,
    metadataPosition = 'bottom',
    onChunkProgress = null,
  }) {
    checkVideoAbort(signal);
    const { packSceneForRust, packSceneGeometryForRefit } = await import('./scene-abi-adapter.js');
    const activeCam = srcCamera || this.camera;
    if (typeof this.scene?.updateMatrixWorld === 'function') this.scene.updateMatrixWorld(true);
    if (typeof activeCam?.updateMatrixWorld === 'function') activeCam.updateMatrixWorld(true);

    const camera = activeCam.clone();
    if (camera.isPerspectiveCamera) {
      applyCameraProjectionForAspect(camera, width / height);
    } else if (camera.isOrthographicCamera) {
      const halfH = (camera.top - camera.bottom) / 2;
      camera.left = -halfH * (width / height);
      camera.right = halfH * (width / height);
      camera.updateProjectionMatrix();
    }
    camera.matrixWorld.copy(activeCam.matrixWorld);

    let packed = null;
    if (rustCache?.basePacked) {
      packed = packSceneGeometryForRefit({
        scene: this.scene, camera, width, height,
        prevPacked: rustCache.basePacked, transparent, shutter, kernel: tracer?.kernel || null,
      });
      if (packed) {
        rustCache.refitCount = (rustCache.refitCount || 0) + 1;
        rustCache.basePacked = packed;
      }
    }
    if (!packed) {
      packed = packSceneForRust({ scene: this.scene, camera, width, height, transparent, shutter, supportTlas: true, kernel: tracer?.kernel || null });
      if (rustCache) rustCache.basePacked = packed;
    }

    const useTemporal = Boolean(temporalReproject && totalFrames > 1);
    const res = await tracer.renderFrame(packed, {
      width,
      height,
      samples,
      maxBounces,
      denoise,
      denoisePasses: 4,
      temporal: useTemporal,
      adaptiveThreshold,
      exposure: Number.isFinite(exposure) ? exposure : (this.renderer?.toneMappingExposure || 1),
      tonemap,
      tonemapLook,
      upscale,
      renderScale,
      upscaleSharpness,
      seed: useTemporal ? ((frameIdx + 1) * 131) : (fixedSeed ? 1 : (frameIdx + 1) * 97),
      signal,
      onChunkProgress,
    });
    checkVideoAbort(signal);
    if (rustCache) {
      rustCache.lastRenderInfo = {
        renderWidth: res.renderWidth ?? width,
        renderHeight: res.renderHeight ?? height,
        upscaleActive: Boolean(res.upscaled ?? res.upscaleActive),
      };
    }

    if (colorGrade || metadataText) {
      return this._applyPostGradeToCanvas(res.canvas, width, height, {
        colorGrade,
        metadataText,
        metadataPosition,
      });
    }
    return res.canvas;
  }

  async _renderRustFrame({
    camera: srcCamera = null,
    width,
    height,
    transparent = false,
    samples = 16,
    maxBounces = 5,
    denoise = true,
    signal = null,
    frameIdx = 0,
    totalFrames = 1,
    rustCache = null,
    adaptiveThreshold = 0.015,
    fixedSeed = true,
    temporalReproject = true,
    temporalBlend = 0.7,
    shutter = 0,
    exposure = 1,
    tonemap = 'agx',
    tonemapLook = 'base',
    threads = 0,
    colorGrade = null,
    metadataText = null,
    metadataPosition = 'bottom',
    onPassPreview = null,
    returnResult = false,
    needCanvas = true,
  }) {
    const [{ packSceneForRust, packSceneGeometryForRefit }, { renderRust, loadKernelBytes, RenderKernel, RenderPool }] = await Promise.all([
      import('./scene-abi-adapter.js'),
      import('./rust-render-bridge.js')
    ]);
    const activeCam = srcCamera || this.camera;
    if (typeof this.scene?.updateMatrixWorld === 'function') {
      this.scene.updateMatrixWorld(true);
    }
    if (typeof activeCam?.updateMatrixWorld === 'function') {
      activeCam.updateMatrixWorld(true);
    }
    const camera = activeCam.clone();
    if (camera.isPerspectiveCamera) {
      applyCameraProjectionForAspect(camera, width / height);
    } else if (camera.isOrthographicCamera) {
      const halfH = (camera.top - camera.bottom) / 2;
      camera.left = -halfH * (width / height);
      camera.right = halfH * (width / height);
      camera.updateProjectionMatrix();
    }
    camera.matrixWorld.copy(activeCam.matrixWorld);

    // Fast O(N) BVH + CpuTlas refit path for frames 1..N (skips texture extraction & worker texture IPC!)
    // Only use refit-only delta payloads once the active worker pool / kernel has already loaded basePacked.
    const useThreads = threads !== 1 && RenderPool.supported();
    const canRefitTarget = Boolean(
      rustCache?.basePacked && (
        useThreads ? (rustCache.pool?.workers?.length > 0) : Boolean(rustCache.kernel?.sceneLoaded)
      )
    );
    let packed = null;
    if (canRefitTarget) {
      packed = packSceneGeometryForRefit({
        scene: this.scene,
        camera,
        width,
        height,
        prevPacked: rustCache.basePacked,
        transparent,
        shutter,
      });
      if (packed) {
        rustCache.refitCount = (rustCache.refitCount || 0) + 1;
      }
    }
    if (!packed) {
      packed = packSceneForRust({ scene: this.scene, camera, width, height, transparent, shutter, supportTlas: true });
      if (rustCache) rustCache.basePacked = packed;
    }

    if (rustCache) {
      if (!rustCache.bytes) rustCache.bytes = await loadKernelBytes();
      if (!rustCache.kernel && !useThreads) rustCache.kernel = await RenderKernel.create(rustCache.bytes);
      if (!rustCache.pool && useThreads) {
        rustCache.pool = new RenderPool(threads > 0 ? threads : undefined);
      }
      if (temporalReproject && !rustCache.temporal) {
        rustCache.temporal = { blend: temporalBlend, state: null };
      }
    }

    // For multi-frame animation sequences (<= 32 spp), render in a single pass per frame to avoid
    // redundant mid-frame resolve/IPC sync barriers; keep progressive pass preview for single-frame Preview or >32 spp.
    const wantMidPassPreview = Boolean(onPassPreview && (totalFrames === 1 || samples > 32));
    const previewCanvas = wantMidPassPreview
      ? (typeof OffscreenCanvas !== 'undefined'
          ? new OffscreenCanvas(width, height)
          : Object.assign(document.createElement('canvas'), { width, height }))
      : null;

    const passSpp = wantMidPassPreview ? Math.min(samples, 8) : Math.min(samples, 32);
    const denoisePasses = totalFrames > 1 ? 3 : 4;
    const renderOpts = {
      width,
      height,
      samples,
      maxBounces,
      denoise,
      denoisePasses,
      signal,
      passSpp,
      adaptiveThreshold,
      seedOffset: fixedSeed ? 0 : frameIdx * 100,
      temporal: temporalReproject ? (rustCache?.temporal || null) : null,
      exposure: Number.isFinite(exposure) ? exposure : (this.renderer?.toneMappingExposure || 1),
      tonemap,
      tonemapLook,
      threads,
      pool: rustCache?.pool || null,
      kernel: rustCache?.kernel || null,
      onPreview: wantMidPassPreview && previewCanvas
        ? ({ rgba, samples: doneSamples }) => {
            previewCanvas.getContext('2d').putImageData(new ImageData(rgba, width, height), 0, 0);
            onPassPreview(previewCanvas, doneSamples);
          }
        : null,
    };
    let result = null;
    try {
      result = await renderRust(packed, renderOpts);
    } catch (err) {
      if (packed?.refitOnly && String(err?.message || '').includes('REFIT_FALLBACK_REQUIRED')) {
        packed = packSceneForRust({ scene: this.scene, camera, width, height, transparent, shutter, supportTlas: true });
        if (rustCache) rustCache.basePacked = packed;
        result = await renderRust(packed, renderOpts);
      } else {
        throw err;
      }
    }
    if (!result) throw new DOMException('Video render cancelled by user', 'AbortError');

    if (colorGrade) {
      applyColorGradeInPlace(result.rgba, width, height, colorGrade);
    }
    if (metadataText) {
      burnInMetadataInPlace(result.rgba, width, height, metadataText, { position: metadataPosition });
    }

    let canvas = null;
    if (needCanvas) {
      canvas = this._getTransferCanvas(width, height);
      const clamped = result.rgba instanceof Uint8ClampedArray
        ? result.rgba
        : new Uint8ClampedArray(result.rgba.buffer, result.rgba.byteOffset, result.rgba.byteLength);
      canvas.getContext('2d').putImageData(new ImageData(clamped, width, height), 0, 0);
    }
    return returnResult ? { rgba: result.rgba, canvas } : canvas;
  }

  /**
   * Helper to trigger a direct browser file download for a Blob.
   * @param {Blob} blob
   * @param {string} filename
   */
  downloadBlob(blob, filename) {
    if (typeof document === 'undefined' || !blob) return;
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    setTimeout(() => {
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
    }, 1000);
  }
}

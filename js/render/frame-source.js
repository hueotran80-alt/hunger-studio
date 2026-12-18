/**
 * Web Blender Studio - Deterministic Frame Source
 * Renders individual timeline frames off-screen at exact resolution, flips row lines
 * in-place with Rust WASM, and produces VideoFrames for encoding.
 * File: js/render/frame-source.js
 */

import * as THREE from 'three';
import { applyCameraProjectionForAspect } from '../core/camera-manager.js';
import { withHiddenViewportHelpers } from './raster-renderer.js';
import {
  flipYInPlace,
  computeFrameHash,
  initVideoKernel,
  applyColorGradeInPlace,
  burnInMetadataInPlace,
} from './video-kernel-bridge.js';

export class FrameSource {
  /**
   * @param {Object} options
   * @param {THREE.WebGLRenderer} options.renderer
   * @param {THREE.Scene} options.scene
   * @param {THREE.Camera} options.camera
   * @param {RasterRenderer} [options.rasterRenderer]
   * @param {number} [options.width=1280]
   * @param {number} [options.height=720]
   */
  constructor(options = {}) {
    this.renderer = options.renderer;
    this.scene = options.scene;
    this.camera = options.camera;
    this.rasterRenderer = options.rasterRenderer || null;

    this.width = options.width || 1280;
    this.height = options.height || 720;

    // Video phải dùng cùng look-dev (GTAO/Bloom/Bokeh) như viewport và ảnh still.
    this.postProcess = options.postProcess !== false;
    this.preset = options.preset || null;
    this.transparent = !!options.transparent;
    this._postState = null;

    this.renderTarget = null;
    this.pixelBuffer = null;
    this.canvas = null;
    this.ctx = null;
  }

  async init() {
    await initVideoKernel();
    this._preparePostProcessing();
  }

  /**
   * Video có đi qua post-processing không. Preset 'fast' hoặc postProcess:false
   * quay về đường render-target thô như trước.
   * @returns {boolean}
   */
  _usesPostProcessing() {
    if (this.transparent) return false;
    const raster = this.rasterRenderer;
    const post = raster && raster.postProcessing;
    if (!this.postProcess || !this.renderer || !raster || !post) return false;
    // Preset override (vd. xuất 'cinematic' từ viewport đang 'fast') phải thắng
    // trạng thái enabled hiện tại, vì _preparePostProcessing sẽ bật lại passes.
    const effectivePreset = this.preset || raster.preset;
    return effectivePreset !== 'fast';
  }

  /**
   * Returns true when we can encode directly from `renderer.domElement` on GPU
   * (zero `gl.readPixels`, zero CPU Y-flip memcpy) — 5x-15x faster for WebGL video export.
   */
  _canZeroCopyGpu(options = {}) {
    if (options.zeroCopy !== true) return false;
    if (!this._postState) return false;
    if (options.createVideoFrame === false) return false;
    if (options.needPixels) return false;
    if (this.transparent) return false;
    if (options.colorGrade || options.metadataText) return false;
    if (typeof VideoFrame === 'undefined') return false;
    const dom = this.renderer?.domElement;
    if (!dom || typeof dom.width !== 'number') return false;
    return true;
  }

  /**
   * Đổi renderer + composer sang đúng độ phân giải video một lần cho cả lần xuất.
   * Composer vẽ ra canvas nên frame được đọc từ framebuffer mặc định.
   */
  _preparePostProcessing() {
    if (this._postState || !this.renderer) return;
    const usesPost = this._usesPostProcessing();
    const hasDom = Boolean(this.renderer.domElement && typeof this.renderer.getSize === 'function' && typeof this.renderer.getPixelRatio === 'function');
    if (!usesPost && !hasDom) return;
    const raster = this.rasterRenderer;
    const size = new THREE.Vector2();
    this.renderer.getSize(size);
    this._postState = {
      width: size.x,
      height: size.y,
      pixelRatio: this.renderer.getPixelRatio(),
      preset: raster?.preset || null,
      camera: raster?.postProcessing?.camera || raster?.camera || null,
      scene: raster?.postProcessing?.scene || raster?.scene || null,
    };
    if (usesPost && this.preset && this.preset !== raster.preset && typeof raster.setPreset === 'function') {
      raster.setPreset(this.preset);
    } else if (!usesPost && raster && raster.preset !== 'fast' && typeof raster.setPreset === 'function') {
      raster.setPreset('fast');
    }
    this.renderer.setPixelRatio(1);
    this.renderer.setSize(this.width, this.height, false);
    if (usesPost && raster?.postProcessing) {
      raster.postProcessing.setSize(this.width, this.height, 1);
      if (typeof raster.postProcessing.updateCameraAndScene === 'function') {
        raster.postProcessing.updateCameraAndScene(this.camera, this.scene);
      }
    }
  }

  /**
   * Trả canvas/composer về kích thước và preset của viewport sau khi xuất.
   */
  _restorePostProcessing() {
    const state = this._postState;
    if (!state) return;
    this._postState = null;
    if (!this.renderer) return;
    const raster = this.rasterRenderer;
    this.renderer.setPixelRatio(state.pixelRatio);
    this.renderer.setSize(state.width, state.height, false);
    if (raster && raster.postProcessing && typeof raster.postProcessing.setSize === 'function') {
      raster.postProcessing.setSize(state.width, state.height, state.pixelRatio);
    }
    if (raster && raster.postProcessing && typeof raster.postProcessing.updateCameraAndScene === 'function' && state.camera) {
      raster.postProcessing.updateCameraAndScene(state.camera, state.scene || this.scene);
    }
    if (raster && state.preset && state.preset !== raster.preset && typeof raster.setPreset === 'function') {
      raster.setPreset(state.preset);
    }
  }

  _ensurePixelBuffers() {
    const w = this.width;
    const h = this.height;
    if (this.renderer && !this.renderTarget) {
      const RTClass = this.renderer.isWebGPURenderer ? THREE.RenderTarget : THREE.WebGLRenderTarget;
      this.renderTarget = new RTClass(w, h, {
        format: THREE.RGBAFormat,
        type: THREE.UnsignedByteType,
        colorSpace: THREE.SRGBColorSpace,
        depthBuffer: true,
        stencilBuffer: false,
      });
      // Three r160 WebGL skips tone mapping for render targets unless isXRRenderTarget is set;
      // on r187 WebGPURenderer, setting isXRRenderTarget=true skips GPU texture allocation.
      if (!this.renderer.isWebGPURenderer) {
        this.renderTarget.isXRRenderTarget = true;
      }
    }
    const byteLen = w * h * 4;
    if (this.renderer && (!this.pixelBuffer || this.pixelBuffer.length !== byteLen)) {
      this.pixelBuffer = new Uint8Array(byteLen);
    }
  }

  _ensureCanvas() {
    if (this.canvas && this.ctx) return this.canvas;
    const w = this.width;
    const h = this.height;
    if (typeof document !== 'undefined') {
      this.canvas = document.createElement('canvas');
      this.canvas.width = w;
      this.canvas.height = h;
      this.ctx = this.canvas.getContext('2d', { willReadFrequently: true });
    } else if (typeof OffscreenCanvas !== 'undefined') {
      this.canvas = new OffscreenCanvas(w, h);
      this.ctx = this.canvas.getContext('2d', { willReadFrequently: true });
    }
    return this.canvas;
  }

  _beginCapture(options, w, h) {
    const camera = this.camera;
    const targetAspect = w / h;
    const previousAspect = camera?.isPerspectiveCamera ? camera.aspect : null;
    const previousFov = camera?.isPerspectiveCamera ? camera.fov : null;
    const previousView = camera?.view ? { ...camera.view } : null;
    const previousOrtho = camera?.isOrthographicCamera ? { left: camera.left, right: camera.right } : null;

    if (previousAspect !== null && previousAspect !== targetAspect) {
      applyCameraProjectionForAspect(camera, targetAspect);
    } else if (previousOrtho) {
      const halfH = (camera.top - camera.bottom) / 2;
      camera.left = -halfH * targetAspect;
      camera.right = halfH * targetAspect;
      camera.updateProjectionMatrix();
    }

    this.scene?.updateMatrixWorld?.(true);
    camera?.updateMatrixWorld?.(true);
    if (this.renderer?.shadowMap) this.renderer.shadowMap.needsUpdate = true;

    const prevBg = this.transparent ? this.scene?.background : undefined;
    const prevClearAlpha = this.transparent && typeof this.renderer.getClearAlpha === 'function'
      ? this.renderer.getClearAlpha() : null;
    const prevClearColor = this.transparent && typeof this.renderer.getClearColor === 'function'
      ? this.renderer.getClearColor(new THREE.Color()) : null;

    if (this.transparent) {
      if (this.scene) this.scene.background = null;
      this.rasterRenderer?.postProcessing?.setDofSuppressed?.(true);
      if (typeof this.renderer.setClearColor === 'function') this.renderer.setClearColor(0x000000, 0);
      else this.renderer.setClearAlpha?.(0);
    }
    return {
      camera, targetAspect, previousAspect, previousFov, previousView, previousOrtho,
      prevBg, prevClearAlpha, prevClearColor,
      fromComposer: this._usesPostProcessing() && !!this._postState,
      zeroCopyGpu: this._canZeroCopyGpu(options),
    };
  }

  _endCapture(st) {
    if (this.transparent) {
      if (this.scene) this.scene.background = st.prevBg;
      this.rasterRenderer?.postProcessing?.setDofSuppressed?.(false);
      this.rasterRenderer?.postProcessing?._syncDofWithCamera?.(st.camera);
      if (st.prevClearColor !== null && typeof this.renderer.setClearColor === 'function') {
        this.renderer.setClearColor(st.prevClearColor, st.prevClearAlpha ?? 1);
      } else if (st.prevClearAlpha !== null) {
        this.renderer.setClearAlpha?.(st.prevClearAlpha);
      }
    }
    if (st.previousAspect !== null && st.previousAspect !== st.targetAspect) {
      st.camera.aspect = st.previousAspect;
      if (st.previousFov !== null) st.camera.fov = st.previousFov;
      st.camera.view = st.previousView;
      st.camera.updateProjectionMatrix();
    } else if (st.previousOrtho) {
      st.camera.left = st.previousOrtho.left;
      st.camera.right = st.previousOrtho.right;
      st.camera.updateProjectionMatrix();
    }
  }

  _makeZeroCopyResult(timestampUs, durationUs, w, h) {
    if (this._lastVideoFrame) {
      try { this._lastVideoFrame.close(); } catch (_) {}
      this._lastVideoFrame = null;
    }
    const vf = new VideoFrame(this.renderer.domElement, {
      timestamp: timestampUs,
      duration: durationUs || Math.round(1_000_000 / 30),
    });
    this._lastVideoFrame = vf;
    return { pixelBuffer: null, videoFrame: vf, frameHash: 0n, width: w, height: h, canvas: this.renderer.domElement, zeroCopy: true };
  }

  _finalizePixelResult(options, timestampUs, w, h, skipFlipY = false) {
    if (!skipFlipY) flipYInPlace(this.pixelBuffer, w, h);
    if (options.colorGrade) applyColorGradeInPlace(this.pixelBuffer, w, h, options.colorGrade);
    if (options.metadataText) {
      burnInMetadataInPlace(this.pixelBuffer, w, h, options.metadataText, { position: options.metadataPosition || 'bottom' });
    }
    const frameHash = computeFrameHash(this.pixelBuffer || new Uint8Array(16));
    if (options.drawToCanvas && this.pixelBuffer) {
      this._ensureCanvas();
      if (this.ctx) {
        const imgData = new ImageData(new Uint8ClampedArray(this.pixelBuffer.buffer, this.pixelBuffer.byteOffset, this.pixelBuffer.byteLength), w, h);
        this.ctx.putImageData(imgData, 0, 0);
      }
    }
    let videoFrame = null;
    if (options.createVideoFrame !== false && typeof VideoFrame !== 'undefined' && this.pixelBuffer) {
      if (this._lastVideoFrame) {
        try { this._lastVideoFrame.close(); } catch (_) {}
        this._lastVideoFrame = null;
      }
      try {
        videoFrame = new VideoFrame(this.pixelBuffer, {
          format: 'RGBA', codedWidth: w, codedHeight: h,
          timestamp: timestampUs, duration: options.durationUs || Math.round(1_000_000 / 30),
        });
      } catch (_) {
        this._ensureCanvas();
        if (this.ctx) {
          const slice = new Uint8ClampedArray(this.pixelBuffer.buffer, this.pixelBuffer.byteOffset, this.pixelBuffer.byteLength);
          this.ctx.putImageData(new ImageData(slice, w, h), 0, 0);
          videoFrame = new VideoFrame(this.canvas, { timestamp: timestampUs, duration: options.durationUs || Math.round(1_000_000 / 30) });
        }
      }
      this._lastVideoFrame = videoFrame;
    }
    return { pixelBuffer: this.pixelBuffer, videoFrame, frameHash, width: w, height: h, canvas: this.canvas };
  }

  /**
   * Async capture supporting WebGPURenderer (TSLPostPipeline canvas readback / readRenderTargetPixelsAsync)
   * and WebGLRenderer, with unified viewport helper hiding across every capture path.
   */
  async captureFrameAsync(options = {}) {
    if (!this.renderer?.isWebGPURenderer) return this.captureFrame(options);
    if (!this.renderer._initialized && typeof this.renderer.init === 'function') await this.renderer.init();
    const timestampUs = options.timestampUs || 0;
    const w = this.width;
    const h = this.height;
    const st = this._beginCapture(options, w, h);
    const readbackFromCanvas = Boolean(st.fromComposer && !st.zeroCopyGpu);
    if (!st.zeroCopyGpu && !readbackFromCanvas) this._ensurePixelBuffers();
    if (!st.zeroCopyGpu && !readbackFromCanvas && !this.renderTarget) {
      this._endCapture(st);
      return this._finalizePixelResult(options, timestampUs, w, h, true);
    }
    let rendered = false;
    let skipFlipY = !this.renderer.backend?.isWebGLBackend;
    try {
      const target = (st.zeroCopyGpu || st.fromComposer) ? null : this.renderTarget;
      if (this.rasterRenderer) {
        this.rasterRenderer.renderFrame({
          scene: this.scene,
          camera: this.camera,
          target,
          hideHelpers: true,
          delta: 1 / 30,
        });
      } else {
        const prevTarget = this.renderer.getRenderTarget();
        const prevAutoClear = this.renderer.autoClear;
        this.renderer.setRenderTarget(target);
        this.renderer.autoClear = true;
        try {
          withHiddenViewportHelpers(this.scene, [], () => {
            this.renderer.render(this.scene, this.camera);
          });
        } finally {
          this.renderer.autoClear = prevAutoClear;
          this.renderer.setRenderTarget(prevTarget);
        }
      }
      rendered = true;
      if (st.zeroCopyGpu) return this._makeZeroCopyResult(timestampUs, options.durationUs, w, h);
      if (readbackFromCanvas) {
        const byteLen = w * h * 4;
        if (!this.pixelBuffer || this.pixelBuffer.length !== byteLen) {
          this.pixelBuffer = new Uint8Array(byteLen);
        }
        this._ensureCanvas();
        if (!this.ctx || !this.renderer.domElement) {
          throw new Error('FrameSource 2D canvas context unavailable for post-processed WebGPU readback.');
        }
        this.ctx.clearRect(0, 0, w, h);
        this.ctx.drawImage(this.renderer.domElement, 0, 0, w, h);
        const imgData = this.ctx.getImageData(0, 0, w, h);
        this.pixelBuffer.set(imgData.data);
        skipFlipY = true;
      } else {
        const raw = await this.renderer.readRenderTargetPixelsAsync(this.renderTarget, 0, 0, w, h);
        this.pixelBuffer.set(
          raw instanceof Uint8Array
            ? raw
            : new Uint8Array(raw.buffer, raw.byteOffset, Math.min(raw.byteLength, this.pixelBuffer.byteLength))
        );
      }
    } finally {
      this._endCapture(st);
    }
    return rendered ? this._finalizePixelResult(options, timestampUs, w, h, skipFlipY) : null;
  }

  /**
   * Captures the current scene frame into pixel buffer and flips lines using Rust WASM.
   * @param {Object} [options]
   * @param {number} [options.timestampUs=0]
   * @returns {{ pixelBuffer: Uint8Array, videoFrame: VideoFrame|null, frameHash: bigint, width: number, height: number }}
   */
  captureFrame(options = {}) {
    const timestampUs = options.timestampUs || 0;
    const w = this.width;
    const h = this.height;

    if (this.renderer) {
      const st = this._beginCapture(options, w, h);
      if (!st.zeroCopyGpu) this._ensurePixelBuffers();
      if (st.zeroCopyGpu || this.renderTarget) {
        try {
          if (st.fromComposer) {
            this.rasterRenderer.postProcessing?.updateCameraAndScene?.(this.camera, this.scene);
            this.rasterRenderer.renderFrame({ scene: this.scene, camera: this.camera, hideHelpers: true, delta: 1 / 30 });
            if (!st.zeroCopyGpu) {
              const gl = this.renderer.getContext();
              gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, this.pixelBuffer);
            }
          } else if (st.zeroCopyGpu && this._postState) {
            if (this.rasterRenderer) {
              this.rasterRenderer.renderFrame({ scene: this.scene, camera: this.camera, target: null, hideHelpers: true, delta: 1 / 30 });
            } else {
              this.renderer.setRenderTarget(null);
              this.renderer.clear();
              withHiddenViewportHelpers(this.scene, [], () => {
                this.renderer.render(this.scene, this.camera);
              });
            }
          } else if (this.rasterRenderer) {
            this.rasterRenderer.renderFrame({ scene: this.scene, camera: this.camera, target: this.renderTarget, hideHelpers: true });
          } else {
            const prevTarget = this.renderer.getRenderTarget();
            this.renderer.setRenderTarget(this.renderTarget);
            this.renderer.clear();
            withHiddenViewportHelpers(this.scene, [], () => {
              this.renderer.render(this.scene, this.camera);
            });
            this.renderer.setRenderTarget(prevTarget);
          }

          if (st.zeroCopyGpu) return this._makeZeroCopyResult(timestampUs, options.durationUs, w, h);
          if (!st.fromComposer) this.renderer.readRenderTargetPixels(this.renderTarget, 0, 0, w, h, this.pixelBuffer);
        } finally {
          this._endCapture(st);
        }
      } else {
        this._endCapture(st);
      }
    }

    return this._finalizePixelResult(options, timestampUs, w, h, false);
  }

  /**
   * Draws the last captured RGBA pixelBuffer onto this.canvas and returns the canvas.
   * @returns {HTMLCanvasElement|null}
   */
  drawToCanvas() {
    if (!this.pixelBuffer) return this.canvas;
    this._ensureCanvas();
    if (!this.ctx) return this.canvas;
    const imgData = new ImageData(
      new Uint8ClampedArray(this.pixelBuffer.buffer, this.pixelBuffer.byteOffset, this.pixelBuffer.byteLength),
      this.width,
      this.height
    );
    this.ctx.putImageData(imgData, 0, 0);
    return this.canvas;
  }

  /**
   * Encodes the current frame (or given canvas) to PNG bytes (Uint8Array).
   * Works in browsers via canvas.toBlob / convertToBlob, with dataURL fallback.
   * @param {HTMLCanvasElement|OffscreenCanvas} [sourceCanvas]
   * @returns {Promise<Uint8Array>}
   */
  async encodeCanvasToPngBytes(sourceCanvas = null) {
    const target = sourceCanvas || this.drawToCanvas();
    if (!target) {
      throw new Error('Canvas unavailable for PNG sequence encoding');
    }
    if (typeof target.convertToBlob === 'function') {
      const blob = await target.convertToBlob({ type: 'image/png' });
      return new Uint8Array(await blob.arrayBuffer());
    }
    if (typeof target.toBlob === 'function') {
      const blob = await new Promise((resolve, reject) => {
        target.toBlob((b) => (b ? resolve(b) : reject(new Error('canvas.toBlob returned null'))), 'image/png');
      });
      return new Uint8Array(await blob.arrayBuffer());
    }
    if (typeof target.toDataURL === 'function') {
      const dataUrl = target.toDataURL('image/png');
      const base64 = dataUrl.split(',')[1] || '';
      const bin = atob(base64);
      const out = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
      return out;
    }
    throw new Error('Target canvas does not support PNG export');
  }

  dispose() {
    this._restorePostProcessing();
    if (this._lastVideoFrame) {
      try { this._lastVideoFrame.close(); } catch (_) {}
      this._lastVideoFrame = null;
    }
    if (this.renderTarget) {
      this.renderTarget.dispose();
      this.renderTarget = null;
    }
    this.pixelBuffer = null;
    this.canvas = null;
    this.ctx = null;
  }
}

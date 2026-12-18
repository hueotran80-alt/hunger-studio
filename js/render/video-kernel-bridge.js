/**
 * @file video-kernel-bridge.js
 * @description High-performance WebAssembly bridge connecting video frames to the Rust Video Kernel
 * (`crates/video_kernel`, compiled with +simd128) for:
 * - Zero-alloc persistent-buffer row inverting (flip_y_rgba)
 * - BT.601 & ITU-R BT.709 RGBA -> Planar YUV420p (I420) with persistent WASM scratch
 * - 64-bit FNV-1a deterministic frame hashing & frame-to-frame MAE motion diff
 * - Blender-style Metadata Burn-In Stamp (5x7 bitmap font rendered in Rust WASM)
 * - In-place color grading (exposure, contrast, saturation, vignette)
 * - Fast box-filter RGBA downscale for Render Window preview
 */

import {
  applyColorGradeJs,
  burnInMetadataJs,
  downscaleRgbaBoxJs,
} from './video-kernel-fallback.js';

let wasmInstance = null;
let wasmExports = null;
let isInitializing = false;
let initPromise = null;

export const BT709_COLOR_SPACE = Object.freeze({
  primaries: 'bt709',
  transfer: 'bt709',
  matrix: 'bt709',
  fullRange: false,
});

// Persistent WASM frame scratch buffers to avoid alloc/dealloc churn per frame
let scratchPtr = 0;
let scratchCap = 0;
let yuvScratchPtr = 0;
let yuvScratchCap = 0;

function ensureScratchBuffer(size, currentPtr, currentCap) {
  if (!wasmExports || !wasmExports.alloc_bytes || size <= 0) {
    return { ptr: 0, cap: currentCap };
  }
  if (currentPtr && currentCap >= size) {
    return { ptr: currentPtr, cap: currentCap };
  }
  if (currentPtr && wasmExports.dealloc_bytes) {
    wasmExports.dealloc_bytes(currentPtr, currentCap);
  }
  const ptr = wasmExports.alloc_bytes(size);
  return ptr ? { ptr, cap: size } : { ptr: 0, cap: 0 };
}

function ensureScratch(size) {
  const next = ensureScratchBuffer(size, scratchPtr, scratchCap);
  scratchPtr = next.ptr;
  scratchCap = next.cap;
  return scratchPtr;
}

function ensureYuvScratch(size) {
  const next = ensureScratchBuffer(size, yuvScratchPtr, yuvScratchCap);
  yuvScratchPtr = next.ptr;
  yuvScratchCap = next.cap;
  return yuvScratchPtr;
}

/**
 * Initializes the Rust Video Kernel WASM module.
 * @param {string|ArrayBuffer} [wasmSource]
 * @returns {Promise<boolean>}
 */
export async function initVideoKernel(wasmSource = null) {
  if (wasmExports) return true;
  if (isInitializing) return initPromise;

  isInitializing = true;
  initPromise = (async () => {
    try {
      let bytes = null;

      if (typeof process !== 'undefined' && process.versions && process.versions.node) {
        const fs = await import('fs');
        const path = await import('path');
        const defaultPath = path.resolve(process.cwd(), 'vendor/wasm/video_kernel.wasm');
        const targetPath = typeof wasmSource === 'string' ? wasmSource : defaultPath;
        bytes = fs.readFileSync(targetPath);
      } else {
        const defaultUrl = new URL('../../vendor/wasm/video_kernel.wasm', import.meta.url).href;
        const targetUrl = typeof wasmSource === 'string' ? wasmSource : defaultUrl;

        if (wasmSource instanceof ArrayBuffer || wasmSource instanceof Uint8Array) {
          bytes = wasmSource;
        } else {
          const response = await fetch(targetUrl);
          if (!response.ok) throw new Error(`HTTP ${response.status} loading ${targetUrl}`);
          bytes = await response.arrayBuffer();
        }
      }

      const { instance } = await WebAssembly.instantiate(bytes, {});
      wasmInstance = instance;
      wasmExports = instance.exports;
      scratchPtr = 0;
      scratchCap = 0;
      yuvScratchPtr = 0;
      yuvScratchCap = 0;

      return true;
    } catch (err) {
      console.warn('[VideoKernel] Failed to initialize Rust WASM Kernel; falling back to JS:', err.message);
      wasmExports = null;
      wasmInstance = null;
      return false;
    } finally {
      isInitializing = false;
    }
  })();

  return initPromise;
}

export function isVideoKernelReady() {
  return wasmExports !== null;
}

export function getVideoKernelVersion() {
  return wasmExports?.vk_version ? wasmExports.vk_version() : 0;
}

/**
 * Inverts RGBA row lines in-place (from WebGL bottom-to-top to video top-to-bottom).
 * Uses persistent Rust WASM memory buffer if available, otherwise fast JS fallback.
 */
export function flipYInPlace(rgba, width, height) {
  if (!rgba || width === 0 || height <= 1) return;

  if (wasmExports && wasmExports.alloc_bytes && wasmExports.flip_y_rgba) {
    const size = width * height * 4;
    const ptr = ensureScratch(size);
    if (ptr) {
      new Uint8Array(wasmExports.memory.buffer, ptr, size).set(rgba);
      wasmExports.flip_y_rgba(ptr, width, height);
      rgba.set(new Uint8Array(wasmExports.memory.buffer, ptr, size));
      return;
    }
  }

  // JS Fallback: row-by-row swap
  const rowBytes = width * 4;
  const temp = new Uint8Array(rowBytes);
  let top = 0;
  let bottom = height - 1;
  while (top < bottom) {
    const topStart = top * rowBytes;
    const bottomStart = bottom * rowBytes;
    temp.set(rgba.subarray(topStart, topStart + rowBytes));
    rgba.copyWithin(topStart, bottomStart, bottomStart + rowBytes);
    rgba.set(temp, bottomStart);
    top++;
    bottom--;
  }
}

function resolvePackedI420Buffer(totalI420, outBuffer) {
  if (outBuffer instanceof Uint8Array && outBuffer.length >= totalI420) {
    return outBuffer.length === totalI420 ? outBuffer : outBuffer.subarray(0, totalI420);
  }
  if (outBuffer instanceof ArrayBuffer && outBuffer.byteLength >= totalI420) {
    return new Uint8Array(outBuffer, 0, totalI420);
  }
  return new Uint8Array(totalI420);
}

function runWasmYuv420p(wasmFn, rgba, width, height, contiguous, ySize, totalI420) {
  if (!wasmFn || !wasmExports?.alloc_bytes || width <= 0 || height <= 0 || !rgba) {
    return false;
  }
  const rgbaSize = width * height * 4;
  if (rgba.length < rgbaSize) return false;
  const uvSize = ((width + 1) >> 1) * ((height + 1) >> 1);
  const basePtr = ensureYuvScratch(rgbaSize + totalI420);
  if (!basePtr) return false;

  const rgbaPtr = basePtr;
  const yPtr = basePtr + rgbaSize;
  const uPtr = yPtr + ySize;
  const vPtr = uPtr + uvSize;
  const srcRgba = rgba.length === rgbaSize ? rgba : rgba.subarray(0, rgbaSize);
  new Uint8Array(wasmExports.memory.buffer, rgbaPtr, rgbaSize).set(srcRgba);
  wasmFn(rgbaPtr, width, height, yPtr, uPtr, vPtr);
  contiguous.set(new Uint8Array(wasmExports.memory.buffer, yPtr, totalI420));
  return true;
}

/**
 * Converts RGBA to Planar YUV420p (I420) using ITU-R BT.709 studio-swing
 * (Y in 16..=235, Cb/Cr in 16..=240, matching WebCodecs BT.709 fullRange: false).
 * Uses persistent WASM scratch pointers (zero per-frame alloc/dealloc churn).
 * @param {Uint8Array|Uint8ClampedArray} rgba
 * @param {number} width
 * @param {number} height
 * @param {Uint8Array|ArrayBuffer|null} [outBuffer=null]
 * @returns {{ yPlane: Uint8Array, uPlane: Uint8Array, vPlane: Uint8Array, contiguous: Uint8Array }}
 */
export function rgbaToYuv420pBt709(rgba, width, height, outBuffer = null) {
  const w = Math.max(0, width | 0);
  const h = Math.max(0, height | 0);
  const ySize = w * h;
  const halfW = (w + 1) >> 1;
  const halfH = (h + 1) >> 1;
  const uvSize = halfW * halfH;
  const totalI420 = ySize + 2 * uvSize;

  const contiguous = resolvePackedI420Buffer(totalI420, outBuffer);
  const yPlane = contiguous.subarray(0, ySize);
  const uPlane = contiguous.subarray(ySize, ySize + uvSize);
  const vPlane = contiguous.subarray(ySize + uvSize, totalI420);

  if (!rgba || w === 0 || h === 0) {
    return { yPlane, uPlane, vPlane, contiguous };
  }

  if (runWasmYuv420p(wasmExports?.rgba_to_yuv420p_bt709, rgba, w, h, contiguous, ySize, totalI420)) {
    return { yPlane, uPlane, vPlane, contiguous };
  }

  for (let r = 0; r < h; r++) {
    const rowOffset = r * w;
    const rgbaRow = rowOffset * 4;
    for (let c = 0; c < w; c++) {
      const px = rgbaRow + c * 4;
      const y = ((47 * rgba[px] + 157 * rgba[px + 1] + 16 * rgba[px + 2] + 128) >> 8) + 16;
      yPlane[rowOffset + c] = y < 16 ? 16 : (y > 235 ? 235 : y);
    }
  }

  for (let uvY = 0; uvY < halfH; uvY++) {
    const yTop = uvY * 2;
    const yBot = Math.min(h - 1, yTop + 1);
    const uvRow = uvY * halfW;
    for (let uvX = 0; uvX < halfW; uvX++) {
      const xLeft = uvX * 2;
      const xRight = Math.min(w - 1, xLeft + 1);
      const p0 = (yTop * w + xLeft) * 4;
      const p1 = (yTop * w + xRight) * 4;
      const p2 = (yBot * w + xLeft) * 4;
      const p3 = (yBot * w + xRight) * 4;
      const avgR = (rgba[p0] + rgba[p1] + rgba[p2] + rgba[p3]) >> 2;
      const avgG = (rgba[p0 + 1] + rgba[p1 + 1] + rgba[p2 + 1] + rgba[p3 + 1]) >> 2;
      const avgB = (rgba[p0 + 2] + rgba[p1 + 2] + rgba[p2 + 2] + rgba[p3 + 2]) >> 2;
      const uvIdx = uvRow + uvX;
      const u = ((-26 * avgR - 86 * avgG + 112 * avgB + 128) >> 8) + 128;
      const v = ((112 * avgR - 102 * avgG - 10 * avgB + 128) >> 8) + 128;
      uPlane[uvIdx] = u < 16 ? 16 : (u > 240 ? 240 : u);
      vPlane[uvIdx] = v < 16 ? 16 : (v > 240 ? 240 : v);
    }
  }

  return { yPlane, uPlane, vPlane, contiguous };
}

/**
 * Converts RGBA to Planar YUV420p (I420). Defaults to BT.601; pass
 * `{ colorStandard: 'bt709' }` for ITU-R BT.709 studio-swing.
 * @param {Uint8Array|Uint8ClampedArray} rgba
 * @param {number} width
 * @param {number} height
 * @param {{ colorStandard?: 'bt601'|'bt709', outBuffer?: Uint8Array|ArrayBuffer|null }} [options]
 * @returns {{ yPlane: Uint8Array, uPlane: Uint8Array, vPlane: Uint8Array, contiguous: Uint8Array }}
 */
export function rgbaToYuv420p(rgba, width, height, options = {}) {
  if (options?.colorStandard === 'bt709') {
    return rgbaToYuv420pBt709(rgba, width, height, options.outBuffer ?? null);
  }

  const w = Math.max(0, width | 0);
  const h = Math.max(0, height | 0);
  const ySize = w * h;
  const halfW = (w + 1) >> 1;
  const halfH = (h + 1) >> 1;
  const uvSize = halfW * halfH;
  const totalI420 = ySize + 2 * uvSize;

  const contiguous = resolvePackedI420Buffer(totalI420, options?.outBuffer ?? null);
  const yPlane = contiguous.subarray(0, ySize);
  const uPlane = contiguous.subarray(ySize, ySize + uvSize);
  const vPlane = contiguous.subarray(ySize + uvSize, totalI420);

  if (!rgba || w === 0 || h === 0) {
    return { yPlane, uPlane, vPlane, contiguous };
  }

  if (runWasmYuv420p(wasmExports?.rgba_to_yuv420p, rgba, w, h, contiguous, ySize, totalI420)) {
    return { yPlane, uPlane, vPlane, contiguous };
  }

  for (let r = 0; r < h; r++) {
    const rowOffset = r * w;
    const rgbaRow = rowOffset * 4;
    for (let c = 0; c < w; c++) {
      const px = rgbaRow + c * 4;
      yPlane[rowOffset + c] = Math.min(255, Math.max(0, (77 * rgba[px] + 150 * rgba[px + 1] + 29 * rgba[px + 2]) >> 8));
    }
  }

  for (let uvY = 0; uvY < halfH; uvY++) {
    const yTop = uvY * 2;
    const yBot = Math.min(h - 1, yTop + 1);
    const uvRow = uvY * halfW;
    for (let uvX = 0; uvX < halfW; uvX++) {
      const xLeft = uvX * 2;
      const xRight = Math.min(w - 1, xLeft + 1);
      const p0 = (yTop * w + xLeft) * 4;
      const p1 = (yTop * w + xRight) * 4;
      const p2 = (yBot * w + xLeft) * 4;
      const p3 = (yBot * w + xRight) * 4;
      const avgR = (rgba[p0] + rgba[p1] + rgba[p2] + rgba[p3]) >> 2;
      const avgG = (rgba[p0 + 1] + rgba[p1 + 1] + rgba[p2 + 1] + rgba[p3 + 1]) >> 2;
      const avgB = (rgba[p0 + 2] + rgba[p1 + 2] + rgba[p2 + 2] + rgba[p3 + 2]) >> 2;
      const uvIdx = uvRow + uvX;
      uPlane[uvIdx] = Math.min(255, Math.max(0, ((-43 * avgR - 85 * avgG + 128 * avgB) >> 8) + 128));
      vPlane[uvIdx] = Math.min(255, Math.max(0, ((128 * avgR - 107 * avgG - 21 * avgB) >> 8) + 128));
    }
  }
  return { yPlane, uPlane, vPlane, contiguous };
}

/**
 * Computes 64-bit FNV-1a frame hash for determinism verification.
 * @returns {bigint}
 */
export function computeFrameHash(rgba) {
  if (!rgba || rgba.length === 0) return 0n;

  if (wasmExports && wasmExports.alloc_bytes && wasmExports.compute_frame_hash) {
    const size = rgba.length;
    const ptr = ensureScratch(size);
    if (ptr) {
      new Uint8Array(wasmExports.memory.buffer, ptr, size).set(rgba);
      const hash = wasmExports.compute_frame_hash(ptr, size);
      return BigInt.asUintN(64, BigInt(hash));
    }
  }

  let hash = 0xcbf29ce484222325n;
  const prime = 0x100000001b3n;
  for (let i = 0; i < rgba.length; i++) {
    hash ^= BigInt(rgba[i]);
    hash = (hash * prime) & 0xffffffffffffffffn;
  }
  return hash;
}

/**
 * Computes normalized Mean Absolute Error (0.0..1.0) between two equal-sized RGBA buffers in Rust WASM.
 */
export function computeFrameDiff(rgbaA, rgbaB) {
  if (!rgbaA || !rgbaB || rgbaA.length !== rgbaB.length || rgbaA.length < 4) return 0;
  const size = rgbaA.length;
  if (wasmExports && wasmExports.alloc_bytes && wasmExports.compute_frame_diff) {
    const pA = wasmExports.alloc_bytes(size);
    const pB = wasmExports.alloc_bytes(size);
    if (pA && pB) {
      const mem = new Uint8Array(wasmExports.memory.buffer);
      mem.set(rgbaA, pA);
      mem.set(rgbaB, pB);
      const diff = wasmExports.compute_frame_diff(pA, pB, size);
      wasmExports.dealloc_bytes(pA, size);
      wasmExports.dealloc_bytes(pB, size);
      return diff;
    }
  }
  let sum = 0;
  let count = 0;
  for (let i = 0; i + 3 < size; i += 4) {
    sum += Math.abs(rgbaA[i] - rgbaB[i]) + Math.abs(rgbaA[i + 1] - rgbaB[i + 1]) + Math.abs(rgbaA[i + 2] - rgbaB[i + 2]);
    count += 3;
  }
  return count ? sum / (count * 255) : 0;
}

/**
 * Applies Blender-style in-place color grading in Rust WASM (exposure, contrast, saturation, vignette).
 */
export function applyColorGradeInPlace(rgba, width, height, opts = {}) {
  if (!rgba || width <= 0 || height <= 0) return;
  const exposure = Number.isFinite(opts.exposure) ? opts.exposure : 1.0;
  const contrast = Number.isFinite(opts.contrast) ? opts.contrast : 1.0;
  const saturation = Number.isFinite(opts.saturation) ? opts.saturation : 1.0;
  const vignette = Number.isFinite(opts.vignette) ? opts.vignette : 0.0;
  if (
    Math.abs(exposure - 1) < 1e-4 &&
    Math.abs(contrast - 1) < 1e-4 &&
    Math.abs(saturation - 1) < 1e-4 &&
    vignette < 1e-4
  ) {
    return;
  }

  if (wasmExports && wasmExports.alloc_bytes && wasmExports.apply_color_grade_inplace) {
    const size = width * height * 4;
    const ptr = ensureScratch(size);
    if (ptr) {
      new Uint8Array(wasmExports.memory.buffer, ptr, size).set(rgba);
      wasmExports.apply_color_grade_inplace(ptr, width, height, exposure, contrast, saturation, vignette);
      rgba.set(new Uint8Array(wasmExports.memory.buffer, ptr, size));
      return;
    }
  }
  applyColorGradeJs(rgba, width, height, exposure, contrast, saturation, vignette);
}

/**
 * Renders Blender-style Metadata Burn-In Stamp directly into an RGBA buffer using Rust WASM.
 * @param {Uint8Array|Uint8ClampedArray} rgba
 * @param {number} width
 * @param {number} height
 * @param {string} text ASCII metadata string e.g. "F:0042 | 00:00:01:12 | CAM:Camera | RUST CYCLES"
 * @param {{ position?: 'bottom'|'top', scale?: number }} [opts]
 */
export function burnInMetadataInPlace(rgba, width, height, text, opts = {}) {
  if (!rgba || width < 32 || height < 24 || !text) return;
  const clean = String(text).replace(/[^\x20-\x7E]/g, ' ');
  if (!clean.length) return;

  if (wasmExports && wasmExports.alloc_bytes && wasmExports.burn_in_metadata_rgba) {
    const size = width * height * 4;
    const ptr = ensureScratch(size);
    const tPtr = wasmExports.alloc_bytes(clean.length);
    if (ptr && tPtr) {
      const mem = new Uint8Array(wasmExports.memory.buffer);
      mem.set(rgba, ptr);
      for (let i = 0; i < clean.length; i++) mem[tPtr + i] = clean.charCodeAt(i) & 0x7f;
      const pos = opts.position === 'top' ? 1 : 0;
      const scale = Math.max(0, Math.round(opts.scale || 0));
      wasmExports.burn_in_metadata_rgba(ptr, width, height, tPtr, clean.length, pos, scale);
      rgba.set(new Uint8Array(wasmExports.memory.buffer, ptr, size));
      wasmExports.dealloc_bytes(tPtr, clean.length);
      return;
    }
    if (tPtr) wasmExports.dealloc_bytes(tPtr, clean.length);
  }
  const pos = opts.position === 'top' ? 1 : 0;
  const scale = Math.max(0, Math.round(opts.scale || 0));
  burnInMetadataJs(rgba, width, height, clean, pos, scale);
}

/**
 * Fast box-filter RGBA downscale in Rust WASM for Render Window live preview.
 */
export function downscaleRgbaBox(src, sw, sh, dw, dh) {
  const dst = new Uint8ClampedArray(dw * dh * 4);
  if (!src || sw <= 0 || sh <= 0 || dw <= 0 || dh <= 0) return dst;

  if (wasmExports && wasmExports.alloc_bytes && wasmExports.downscale_rgba_box) {
    const sBytes = sw * sh * 4;
    const dBytes = dw * dh * 4;
    const sPtr = wasmExports.alloc_bytes(sBytes);
    const dPtr = wasmExports.alloc_bytes(dBytes);
    if (sPtr && dPtr) {
      new Uint8Array(wasmExports.memory.buffer, sPtr, sBytes).set(src);
      wasmExports.downscale_rgba_box(sPtr, sw, sh, dPtr, dw, dh);
      dst.set(new Uint8Array(wasmExports.memory.buffer, dPtr, dBytes));
      wasmExports.dealloc_bytes(sPtr, sBytes);
      wasmExports.dealloc_bytes(dPtr, dBytes);
      return dst;
    }
    if (sPtr) wasmExports.dealloc_bytes(sPtr, sBytes);
    if (dPtr) wasmExports.dealloc_bytes(dPtr, dBytes);
  }
  return downscaleRgbaBoxJs(src, sw, sh, dw, dh, dst);
}

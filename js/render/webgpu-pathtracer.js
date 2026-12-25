/**
 * Web Blender Studio - Cycles X-Grade Hybrid Rust BVH + WebGPU Compute Path Tracer
 * 100% Web-Native, Zero Server GPU — brings Blender 4.5 Cycles X algorithms to the browser:
 *
 * 1. Rust WASM (`render_kernel.wasm`) builds Binned-SAH 32B BVH2 on frame 0 and runs
 *    O(N) `rk_refit` on animation frames 1..N (~1-5 ms), plus exports 2D HDRI Marginal/Conditional
 *    Importance Sampling CDF and UV + TBN Tangent attributes.
 * 2. Owen-Scrambled Sobol QMC + R2 Screen-Space Blue-Noise Cranley-Patterson Shift (replacing
 *    white noise — cleaner convergence at 8-32 spp like Cycles PMJ02/Sobol).
 * 3. Cycles X Adaptive Sampling on GPU (per-pixel even/odd error estimation stopping converged
 *    sky & diffuse pixels early after minSamples = 4).
 * 4. Principled BSDF v2 on WGSL: Heitz GGX VNDF sampling + Turquin Multi-Scattering GGX energy
 *    compensation + Clearcoat + Sheen + Glass Transmission (Beer-Lambert) + full GPU Texture
 *    Atlas (BaseColor, Normal Map TBN, Roughness, Metalness, Emissive).
 * 5. 2D HDRI Importance Sampling (Marginal/Conditional CDF from Rust) + Power-Heuristic MIS
 *    combining HDRI NEE, Analytic Lights NEE (Point/Sun/Spot/RectArea), and BSDF bounces.
 * 6. SVGF (Spatiotemporal Variance-Guided Filtering) + Motion-Vector Temporal Reprojection with
 *    disocclusion rejection, 3x3 neighborhood clamping, albedo demod/remod, and variance-guided
 *    separable à-trous filtering in VRAM.
 * 7. Exact Blender 4.5 OCIO AgX / ACES / Khronos PBR Neutral / Linear tonemap directly onto a
 *    WebGPU `<canvas>` for Zero-Copy GPU `VideoFrame(canvas)` H.264/VP9 encoding.
 *
 * File: js/render/webgpu-pathtracer.js
 */

import { RenderKernel, loadKernelBytes, TONEMAP, AGX_LOOK, encodeTonemapMode, MAT_STRIDE, LIGHT_STRIDE, computePackedContentKey } from './rust-render-bridge.js';
import { evaluateShaderBytecodeCPU } from '../core/shader-graph.js';
import { packShaderVmTexture } from './webgpu-shader-vm.js';
import { ensureMipmapPipeline, dispatchMipmapCompute } from './mipmap-compute.js';
import { WGSL_TONEMAP_LIB } from './wgsl-tonemap.js';
import {
  WGSL_CORE_STRUCTS,
  WGSL_QMC_LIB,
  WGSL_TEX_SAMPLING_LIB,
  WGSL_ENV_EVAL_LIB,
  WGSL_ENV_CDF_LIB,
  WGSL_AABB_HELPER,
  WGSL_INST_PREV_LIB,
  WGSL_LIGHT_BVH_LIB,
  WGSL_BVH_TRAVERSAL_LIB,
  WGSL_PRINCIPLED_BSDF_LIB,
  WGSL_SHADOW_TERMINATOR_LIB,
  evalHenyeyGreensteinPhase,
  evalVolumeDensityAtPoint,
  packVolumeUniforms,
} from './webgpu-wgsl-core.js';
import {
  TARGET_GPU_BUFFER_LIMIT,
  DEFAULT_GPU_MAX_COMPUTE_WORKGROUPS_PER_DIMENSION,
  selectRequiredGpuLimits,
  assertDeviceBufferLimits,
  getSafeDeviceLimitsSnapshot,
} from './device-limits.js';
export {
  TARGET_GPU_BUFFER_LIMIT,
  selectRequiredGpuLimits,
  assertDeviceBufferLimits,
  getSafeDeviceLimitsSnapshot,
};
export {
  chiangSssSingleScatterAlbedo,
  evalShadowTerminatorFactor,
  evalShadowTerminatorOffset,
  evalHenyeyGreensteinPhase,
  evalVolumeDensityAtPoint,
  packVolumeUniforms,
} from './webgpu-wgsl-core.js';
export { resolveSceneVolumeParams } from './scene-abi-adapter.js';
import {
  MAX_WAVE_PATHS,
  WF_POOL_VEC4_PER_SLOT,
  WF_SHADOW_VEC4_PER_RAY,
  WF_CTRL_BYTES,
  WF_INDIRECT_BYTES,
  computeWaveTileCap,
  createWfStepBgl,
  createWavefrontPipelines,
  createWavefrontSssPipeline,
  createWavefrontVolumePipeline,
  encodeWavefrontTileChunk,
  encodeWavefrontPostAccum,
} from './webgpu-wavefront.js';
import {
  RESTIR_SURF_BYTES_PER_PIXEL,
  RESTIR_DI_BUF_BYTES_PER_PIXEL,
  RESTIR_PREV_BYTES_PER_PIXEL,
  RESTIR_PARAM_BYTES,
  shouldEnableRestirDi,
  computeRestirSuperTilePlan,
  createRestirDiPipelines,
  encodeRestirDiSample,
} from './webgpu-restir-di.js';
import { WavefrontScheduler } from './wf-scheduler.js';
import {
  SHARC_DEFAULT_CAPACITY,
  SHARC_UNIFORM_BYTES,
  SHARC_MAX_WARMUP_PASSES,
  shouldEnableSharcGi,
  computeSharcVoxelParams,
  createSharcPipelines,
  createSharcBindGroups,
  encodeSharcClear,
  encodeSharcUpdateAndResolve,
} from './sharc-cache.js';
import {
  UPSCALE_PRESETS,
  resolveUpscaleConfig,
  halton1D,
  halton2D,
  applyCameraSubpixelJitter,
  createUpscalerPipelines,
} from './webgpu-upscaler.js';
import {
  SvgfDecoupledDenoiser,
  TEX_TO_BUF_WGSL,
  SVGF_DECOUPLED_WGSL_SHADERS,
  loadSvgfDecoupledShaders,
  assembleSvgfDecoupledShadersSync,
  createTexToBufPipeline,
} from './svgf-decoupled.js';

export {
  computeWaveTileCap,
  MAX_WAVE_PATHS,
  UPSCALE_PRESETS,
  resolveUpscaleConfig,
  halton1D,
  halton2D,
  applyCameraSubpixelJitter,
  TEX_TO_BUF_WGSL,
  SVGF_DECOUPLED_WGSL_SHADERS,
  loadSvgfDecoupledShaders,
  assembleSvgfDecoupledShadersSync,
  SvgfDecoupledDenoiser,
};

const MAX_ATLAS_TEXTURES = 1024;
const DEFAULT_ATLAS_LAYERS = 256;
const MAX_ATLAS_DIM = 4096;
const DEFAULT_SAMPLES_PER_CHUNK = 8;

function fnv1aFloat32(arr, maxSamples = 1048576) {
  if (!arr || !arr.length) return '0';
  let u;
  if (arr instanceof Float32Array && (arr.byteOffset & 3) === 0) {
    u = new Uint32Array(arr.buffer, arr.byteOffset, arr.length);
  } else {
    const f = Float32Array.from(arr);
    u = new Uint32Array(f.buffer);
  }
  let h = (0x811c9dc5 ^ u.length) >>> 0;
  const step = u.length > maxSamples ? Math.max(1, Math.floor(u.length / maxSamples)) : 1;
  for (let i = 0; i < u.length; i += step) {
    const v = u[i] === 0x80000000 ? 0 : u[i];
    h = Math.imul(h ^ v, 0x01000193);
  }
  if (step > 1) {
    const tailStart = Math.max(0, u.length - 4096);
    for (let i = tailStart; i < u.length; i++) {
      const v = u[i] === 0x80000000 ? 0 : u[i];
      h = Math.imul(h ^ v, 0x01000193);
    }
  }
  return (h >>> 0).toString(16);
}

/**
 * Computes a deterministic content signature for ReSTIR DI/GI temporal light validity.
 * Tracks stable light/emissive/HDRI/material/ShaderVM state and mesh counts while
 * ignoring camera-only edits AND per-frame vertex/instance transform motion so moving
 * animated meshes preserve ReSTIR history instead of wiping reservoirs every frame.
 */
export function computeRestirTemporalContentSig({
  lightsF32 = null,
  lightStableIds = null,
  emCdfF32 = null,
  matsF32 = null,
  envParamsF32 = null,
  numLights = 0,
  emCount = 0,
  triCount = 0,
  hasTlas = false,
  sceneSig = '',
  envSig = '',
} = {}) {
  const lH = lightStableIds != null
    ? fnv1aFloat32(lightStableIds)
    : fnv1aFloat32(lightsF32);
  const eH = lightStableIds != null
    ? `${emCount >>> 0}`
    : fnv1aFloat32(emCdfF32);
  const mH = fnv1aFloat32(matsF32);
  const evH = fnv1aFloat32(envParamsF32);
  return `${numLights}:${emCount}:${triCount}:${hasTlas ? 1 : 0}:${sceneSig || ''}:ES${envSig || ''}:V${evH}:L${lH}:E${eH}:M${mH}`;
}

/**
 * Bake Rust-bytecode ShaderGraph programs into RGBA textures packed into the GPU atlas
 * so WebGPU Cycles X achieves full visual parity with Three.js GLSL & Rust CPU without
 * exceeding WebGPU's 8-storage-buffer limit.
 */
export function bakeShaderProgsForWebGPU(matsIn, texturesIn, shaderProgs, res = 128) {
  const mats = new Float32Array(matsIn);
  const srcData = texturesIn?.data instanceof Uint8Array ? texturesIn.data : new Uint8Array(0);
  const srcMetas = texturesIn?.metas instanceof Uint32Array ? texturesIn.metas : new Uint32Array(0);
  const metaStride = (srcMetas.length > 0 && srcMetas.length % 10 === 0) ? 10 : 4;
  const existingCount = Math.floor(srcMetas.length / metaStride);

  const srgbToLin = (c) => (c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4));
  const linToSrgbByte = (c) => {
    const cl = Math.max(0, Math.min(1, c));
    const s = cl <= 0.0031308 ? cl * 12.92 : 1.055 * Math.pow(cl, 1 / 2.4) - 0.055;
    return Math.round(Math.max(0, Math.min(1, s)) * 255);
  };
  const f32Bits = new Float32Array(1);
  const u32Bits = new Uint32Array(f32Bits.buffer);
  const u32ToF32 = (u) => { u32Bits[0] = u >>> 0; return f32Bits[0]; };
  const ONE_BITS = 0x3f800000;

  const samplePackedTex = (texId, u, v) => {
    if (texId < 0 || texId >= existingCount) return [1, 1, 1, 1];
    const mb = texId * metaStride;
    const pixelOffset = srcMetas[mb];
    const tw = srcMetas[mb + 1];
    const th = srcMetas[mb + 2];
    const srgb = (srcMetas[mb + 3] & 1) !== 0;
    if (!tw || !th) return [1, 1, 1, 1];
    let tu = u, tv = v;
    if (metaStride === 10) {
      const e0 = u32ToF32(srcMetas[mb + 4]), e1 = u32ToF32(srcMetas[mb + 5]);
      const e3 = u32ToF32(srcMetas[mb + 6]), e4 = u32ToF32(srcMetas[mb + 7]);
      const e6 = u32ToF32(srcMetas[mb + 8]), e7 = u32ToF32(srcMetas[mb + 9]);
      tu = e0 * u + e3 * v + e6;
      tv = e1 * u + e4 * v + e7;
    }
    const fu = ((tu % 1) + 1) % 1;
    const fv = ((tv % 1) + 1) % 1;
    const tx = Math.min(tw - 1, Math.floor(fu * tw));
    const ty = Math.min(th - 1, Math.floor(fv * th));
    const off = (pixelOffset + ty * tw + tx) * 4;
    if (off + 3 >= srcData.length) return [1, 1, 1, 1];
    let r = srcData[off] / 255, g = srcData[off + 1] / 255, b = srcData[off + 2] / 255;
    const a = srcData[off + 3] / 255;
    if (srgb) { r = srgbToLin(r); g = srgbToLin(g); b = srgbToLin(b); }
    return [r, g, b, a];
  };

  // Normalize existing metas to stride 10 so we can append new textures cleanly
  const metaRows = [];
  for (let i = 0; i < existingCount; i++) {
    const mb = i * metaStride;
    if (metaStride === 10) {
      metaRows.push(Array.from(srcMetas.subarray(mb, mb + 10)));
    } else {
      metaRows.push([srcMetas[mb], srcMetas[mb + 1], srcMetas[mb + 2], srcMetas[mb + 3], ONE_BITS, 0, 0, ONE_BITS, 0, 0]);
    }
  }
  const extraChunks = [];
  let pixelCursor = Math.floor(srcData.length / 4);
  const appendRgba = (rgba, w, h, srgb) => {
    if (metaRows.length >= MAX_ATLAS_TEXTURES) return -1;
    const id = metaRows.length;
    extraChunks.push(rgba);
    metaRows.push([pixelCursor, w, h, srgb ? 1 : 0, ONE_BITS, 0, 0, ONE_BITS, 0, 0]);
    pixelCursor += w * h;
    return id;
  };

  const size = Math.max(16, Math.min(256, res | 0));
  const nMats = Math.floor(mats.length / MAT_STRIDE);
  for (let mIdx = 0; mIdx < nMats; mIdx++) {
    const prog = shaderProgs[mIdx];
    if (!prog) continue;
    const baseData = new Uint8Array(size * size * 4);
    const roughData = new Uint8Array(size * size * 4);
    const metalData = new Uint8Array(size * size * 4);
    const emitRaw = new Float32Array(size * size * 3);
    const normData = new Uint8Array(size * size * 4);
    let hasAlpha = false, hasEmit = false, hasNorm = false;
    let maxEmit = 1.0;

    for (let y = 0; y < size; y++) {
      const v = (y + 0.5) / size;
      for (let x = 0; x < size; x++) {
        const u = (x + 0.5) / size;
        const ev = evaluateShaderBytecodeCPU(prog, { u, v, cosNV: 1.0, sampleTexture: samplePackedTex });
        const px = y * size + x;
        const off = px * 4;
        const alpha = Math.max(0, Math.min(1, ev.alpha ?? 1));
        if (alpha < 0.995) hasAlpha = true;
        baseData[off] = linToSrgbByte(ev.base[0]);
        baseData[off + 1] = linToSrgbByte(ev.base[1]);
        baseData[off + 2] = linToSrgbByte(ev.base[2]);
        baseData[off + 3] = Math.round(alpha * 255);

        const rb = Math.round(Math.max(0, Math.min(1, ev.rough)) * 255);
        roughData[off] = rb; roughData[off + 1] = rb; roughData[off + 2] = rb; roughData[off + 3] = 255;

        const mb2 = Math.round(Math.max(0, Math.min(1, ev.metal)) * 255);
        metalData[off] = mb2; metalData[off + 1] = mb2; metalData[off + 2] = mb2; metalData[off + 3] = 255;

        const em = ev.emit || [0, 0, 0];
        const er = Math.max(0, em[0] || 0);
        const eg = Math.max(0, em[1] || 0);
        const eb = Math.max(0, em[2] || 0);
        if (er > 0.001 || eg > 0.001 || eb > 0.001) hasEmit = true;
        if (er > maxEmit) maxEmit = er;
        if (eg > maxEmit) maxEmit = eg;
        if (eb > maxEmit) maxEmit = eb;
        emitRaw[px * 3] = er;
        emitRaw[px * 3 + 1] = eg;
        emitRaw[px * 3 + 2] = eb;

        if (ev.hasNormal && ev.normal) {
          hasNorm = true;
          normData[off] = Math.round(Math.max(0, Math.min(1, ev.normal[0] * 0.5 + 0.5)) * 255);
          normData[off + 1] = Math.round(Math.max(0, Math.min(1, ev.normal[1] * 0.5 + 0.5)) * 255);
          normData[off + 2] = Math.round(Math.max(0, Math.min(1, ev.normal[2] * 0.5 + 0.5)) * 255);
          normData[off + 3] = 255;
        } else {
          normData[off] = 128; normData[off + 1] = 128; normData[off + 2] = 255; normData[off + 3] = 255;
        }
      }
    }

    const b = mIdx * MAT_STRIDE;
    const baseId = appendRgba(baseData, size, size, true);
    const roughId = appendRgba(roughData, size, size, false);
    const metalId = appendRgba(metalData, size, size, false);
    if (baseId >= 0) {
      mats[b] = 1; mats[b + 1] = 1; mats[b + 2] = 1;
      mats[b + 11] = baseId;
      if (hasAlpha) mats[b + 10] = 1.0;
    }
    if (roughId >= 0) { mats[b + 4] = 1; mats[b + 13] = roughId; }
    if (metalId >= 0) { mats[b + 3] = 1; mats[b + 14] = metalId; }
    if (hasEmit) {
      const emitData = new Uint8Array(size * size * 4);
      const invMax = 1.0 / maxEmit;
      for (let px = 0; px < size * size; px++) {
        const off = px * 4;
        emitData[off] = linToSrgbByte(emitRaw[px * 3] * invMax);
        emitData[off + 1] = linToSrgbByte(emitRaw[px * 3 + 1] * invMax);
        emitData[off + 2] = linToSrgbByte(emitRaw[px * 3 + 2] * invMax);
        emitData[off + 3] = 255;
      }
      const emitId = appendRgba(emitData, size, size, true);
      if (emitId >= 0) {
        mats[b + 5] = maxEmit;
        mats[b + 6] = maxEmit;
        mats[b + 7] = maxEmit;
        mats[b + 15] = emitId;
      }
    }
    if (hasNorm) {
      const normId = appendRgba(normData, size, size, false);
      if (normId >= 0) { mats[b + 12] = normId; mats[b + 27] = 1; }
    }
  }

  let totalBytes = srcData.byteLength;
  for (const c of extraChunks) totalBytes += c.byteLength;
  const mergedData = new Uint8Array(totalBytes);
  mergedData.set(srcData, 0);
  let off = srcData.byteLength;
  for (const c of extraChunks) { mergedData.set(c, off); off += c.byteLength; }
  const mergedMetas = new Uint32Array(metaRows.length * 10);
  metaRows.forEach((r, i) => mergedMetas.set(r, i * 10));
  return { mats, textures: { count: metaRows.length, data: mergedData, metas: mergedMetas } };
}

export class WebGPUDeviceLostError extends Error {
  constructor(message = 'WebGPU device lost during rendering') {
    super(message);
    this.name = 'WebGPUDeviceLostError';
    this.kind = 'device-lost';
  }
}

export class WebGPURenderError extends Error {
  constructor(message = 'WebGPU rendering failed', { kind = 'validation', stage = 'renderFrame', errors = [] } = {}) {
    super(message);
    this.name = 'WebGPURenderError';
    this.kind = kind;
    this.stage = stage;
    this.errors = errors;
  }
}

/**
 * Splits a target sample count into TDR-safe progressive GPU batches (each <= chunkSize spp)
 * so Windows WDDM 2-second GPU watchdog never kills discrete NVIDIA/AMD drivers on heavy scenes.
 */
export function computeChunkSchedule(totalSamples, chunkSize = DEFAULT_SAMPLES_PER_CHUNK) {
  const total = Math.max(1, Math.round(Number(totalSamples) || 1));
  const step = Math.max(1, Math.min(64, Math.round(Number(chunkSize) || DEFAULT_SAMPLES_PER_CHUNK)));
  const chunks = [];
  for (let start = 0; start < total; start += step) {
    const end = Math.min(total, start + step);
    chunks.push({
      sampleStart: start,
      sampleEnd: end,
      isFirst: start === 0,
      isLast: end >= total,
    });
  }
  return chunks;
}

/**
 * Computes SVGF 2.0 roughness-aware demodulation albedo with exact WGSL parity.
 * Matte surfaces demodulate diffuse albedo cleanly (clamped >= 0.03); smooth glossy/clearcoat
 * surfaces blend smoothly toward 1.0 so low-albedo glossy reflections keep energy and contrast.
 */
export function computeSvgfDemodAlbedo(albedoRgb = [1, 1, 1], roughness = 0.5) {
  const r = Number.isFinite(Number(roughness)) ? Number(roughness) : 0.5;
  const u = Math.max(0, Math.min(1, (r - 0.12) / (0.45 - 0.12)));
  const t = u * u * (3 - 2 * u);
  const specBlend = 1.0 - t;
  const out = new Float32Array(3);
  for (let i = 0; i < 3; i++) {
    const a = Math.max(Number(albedoRgb?.[i]) || 0, 0.03);
    out[i] = a * (1.0 - specBlend) + 1.0 * specBlend;
  }
  return out;
}

/**
 * Plans the 2D 3x3 edge-avoiding À-Trous ping-pong schedule across denoiseA <-> denoiseB.
 * Clamps pass count to [1, 5] and guarantees exact demod/remod symmetry and final output buffer.
 */
export function computeSvgfPassSchedule(denoisePasses = 4) {
  const raw = Number(denoisePasses);
  const nPasses = Math.min(5, Math.max(1, Number.isFinite(raw) ? Math.round(raw) : 4));
  const passes = [];
  for (let p = 0; p < nPasses; p++) {
    const src = (p % 2 === 0) ? 'denoiseA' : 'denoiseB';
    const dst = (p % 2 === 0) ? 'denoiseB' : 'denoiseA';
    passes.push({
      passIdx: p,
      step: 1 << p,
      src,
      dst,
      demod: p === 0 ? 1.0 : 0.0,
      remod: p === nPasses - 1 ? 1.0 : 0.0,
      varDecay: Math.pow(0.62, p),
      phiColor: 3.2,
    });
  }
  const finalBuf = (nPasses % 2 === 1) ? 'denoiseB' : 'denoiseA';
  return { nPasses, finalBuf, passes };
}

/**
 * Classifies a WebGPU adapter's hardware info into a clean UI label and performance tier.
 */
export function classifyGpuAdapterInfo(info = {}, isFallback = false) {
  const vendor = String(info?.vendor || '').trim();
  const arch = String(info?.architecture || '').trim();
  const device = String(info?.device || '').trim();
  const desc = String(info?.description || '').trim();
  const combined = `${vendor} ${arch} ${device} ${desc}`.toLowerCase();

  const softwareRe = /(swiftshader|llvmpipe|softpipe|warp|microsoft basic|software|lavapipe)/;
  const discreteRe = /(nvidia|geforce|rtx|gtx|quadro|radeon rx|radeon pro|firepro|intel arc|b580|a770|a750|a380)/;

  let tier = 'integrated';
  if (isFallback || softwareRe.test(combined)) {
    tier = 'software';
  } else if (discreteRe.test(combined)) {
    tier = 'discrete';
  }

  let label = desc || [vendor, device || arch].filter(Boolean).join(' ') || 'WebGPU GPU';
  if (label.length > 42) label = `${label.slice(0, 39)}…`;
  return {
    label,
    vendor: vendor || 'unknown',
    architecture: arch || 'unknown',
    device: device || 'unknown',
    description: desc || '',
    isFallback: Boolean(isFallback || tier === 'software'),
    tier,
  };
}

// A Metal reset can occur before device.lost fires. MacIntel alone also
// describes Apple Silicon, so prefer explicit GPU evidence when available.
export function assertSafePathTraceSize(adapter, width, height) {
  const platform = globalThis.navigator?.userAgentData?.platform || globalThis.navigator?.platform || '';
  if (width * height <= 2 ** 21 || !/^mac/i.test(platform) || adapter?.tier !== 'integrated') return;
  const id = [adapter.vendor, adapter.architecture, adapter.device, adapter.description].join(' ');
  if (/intel|iris/i.test(id) || (!/apple|radeon|amd/i.test(id) && (!adapter.vendor || adapter.vendor === 'unknown'))) {
    throw new WebGPURenderError(
      'Native WebGPU resolution is unsafe on this Mac or its GPU is unidentified. Reduce internal resolution or select upscaling.',
      { kind: 'unsupported', stage: 'adapter' }
    );
  }
}


// ─── Decoupled SVGF 2.0 + ReLAX (0/8 storage buffers) lives in js/render/svgf-decoupled.wgsl & .js ───

// ─── Algorithm 6: Exact Blender 4.5 OCIO AgX / ACES / Khronos PBR Neutral / Linear Blit ───
const BLIT_WGSL = /* wgsl */ `
struct BlitParams {
  width: u32,
  height: u32,
  tonemapMode: u32,
  pad: u32,
  exposure: f32,
  pad1: f32,
  pad2: f32,
  pad3: f32,
};

@group(0) @binding(0) var<uniform> B: BlitParams;
@group(0) @binding(1) var<storage, read> pixels: array<vec4<f32>>;
@group(0) @binding(2) var<storage, read> stateBuf: array<vec4<f32>>;

struct VsOut {
  @builtin(position) pos: vec4<f32>,
};

@vertex
fn vsMain(@builtin(vertex_index) vid: u32) -> VsOut {
  var p = array<vec2<f32>, 3>(
    vec2<f32>(-1.0, -1.0),
    vec2<f32>(3.0, -1.0),
    vec2<f32>(-1.0, 3.0)
  );
  var out: VsOut;
  out.pos = vec4<f32>(p[vid], 0.0, 1.0);
  return out;
}

${WGSL_TONEMAP_LIB}

@fragment
fn fsMain(@builtin(position) fragPos: vec4<f32>) -> @location(0) vec4<f32> {
  let x = select(
    min(u32(fragPos.x), B.width - 1u),
    min(u32(fragPos.x * f32(B.width) / B.pad1), B.width - 1u),
    B.pad1 > 0.5
  );
  let y = select(
    min(u32(fragPos.y), B.height - 1u),
    min(u32(fragPos.y * f32(B.height) / B.pad2), B.height - 1u),
    B.pad2 > 0.5
  );
  let pxIdx = y * B.width + x;
  var s = pixels[pxIdx];
  if (B.pad != 0u) {
    let st = stateBuf[pxIdx];
    if (st.w < 1.5) {
      s = s / max(1.0, st.z);
    }
  }
  let a = clamp(s.a, 0.0, 1.0);
  let c = select(vec3<f32>(0.0), s.rgb / a, a > 1e-4);
  return applyTonemapAndOetf(c, B.exposure, B.tonemapMode, a);
}
`;

/**
 * Shelf-packs all extracted scene RGBA8 textures into a single GPU 2D texture atlas (<= 2048x2048)
 * and returns normalized UV rects for WGSL hardware bilinear sampling.
 */
const atlasU32F32ViewF = new Float32Array(1);
const atlasU32F32ViewU = new Uint32Array(atlasU32F32ViewF.buffer);
function u32BitsToFloat(bits) {
  atlasU32F32ViewU[0] = bits >>> 0;
  return atlasU32F32ViewF[0];
}

const SRGB8_TO_LIN = new Float32Array(256);
for (let i = 0; i < 256; i++) {
  const s = i / 255;
  SRGB8_TO_LIN[i] = s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
}
const LIN_TO_SRGB8 = new Uint8Array(4096);
for (let i = 0; i < 4096; i++) {
  const l = i / 4095;
  const s = l <= 0.0031308 ? l * 12.92 : 1.055 * Math.pow(l, 1 / 2.4) - 0.055;
  LIN_TO_SRGB8[i] = Math.round(Math.max(0, Math.min(1, s)) * 255);
}

function parseTextureAtlasInputs(textures, uniformData) {
  const uvCol0 = uniformData.subarray(MAX_ATLAS_TEXTURES * 4, MAX_ATLAS_TEXTURES * 8);
  const uvOff = uniformData.subarray(MAX_ATLAS_TEXTURES * 8, MAX_ATLAS_TEXTURES * 12);
  for (let i = 0; i < MAX_ATLAS_TEXTURES; i++) {
    uvCol0[i * 4] = 1;
    uvCol0[i * 4 + 3] = 1;
  }
  const metaArr = textures?.metas || textures?.meta;
  const inferredCount = textures?.count ?? (metaArr?.length ? Math.floor(metaArr.length / 10) : 0);
  if (!inferredCount || !textures.data?.byteLength || !metaArr?.length) {
    return { count: 0, items: [] };
  }

  const count = Math.min(inferredCount, MAX_ATLAS_TEXTURES);
  const metaStride = metaArr.length >= count * 10 ? 10 : 4;
  const items = [];
  for (let i = 0; i < count; i++) {
    const b = i * metaStride;
    const offset = metaArr[b];
    const sw = metaArr[b + 1];
    const sh = metaArr[b + 2];
    const flags = metaArr[b + 3];
    const srgb = (flags & 1) !== 0;
    const ch = (flags >> 1) & 7;
    const isNearest = (flags & 256) !== 0;
    const nearest = isNearest ? 16 : 0;
    const wrapBits = ((flags >> 4) & 3) | (((flags >> 6) & 3) << 2) | nearest;
    if (metaStride === 10) {
      uvCol0[i * 4] = u32BitsToFloat(metaArr[b + 4]);
      uvCol0[i * 4 + 1] = u32BitsToFloat(metaArr[b + 5]);
      uvCol0[i * 4 + 2] = u32BitsToFloat(metaArr[b + 6]);
      uvCol0[i * 4 + 3] = u32BitsToFloat(metaArr[b + 7]);
      uvOff[i * 4] = u32BitsToFloat(metaArr[b + 8]);
      uvOff[i * 4 + 1] = u32BitsToFloat(metaArr[b + 9]);
      uvOff[i * 4 + 2] = ch;
      uvOff[i * 4 + 3] = wrapBits;
    } else {
      uvOff[i * 4 + 2] = ch;
      uvOff[i * 4 + 3] = wrapBits;
    }
    if (!(sw > 0 && sh > 0)) continue;
    items.push({
      id: i,
      offset,
      sw,
      sh,
      srgb,
      ws: (flags >> 4) & 3,
      wt: (flags >> 6) & 3,
      nearest: isNearest,
    });
  }
  return { count, items };
}

export function buildTextureAtlas(textures, maxDimOverride = MAX_ATLAS_DIM) {
  const maxAtlasDim = Math.max(2048, Math.min(MAX_ATLAS_DIM, Number(maxDimOverride) || MAX_ATLAS_DIM));
  const uniformData = new Float32Array(MAX_ATLAS_TEXTURES * 12);
  const rects = uniformData.subarray(0, MAX_ATLAS_TEXTURES * 4);
  const { items: rawItems, count } = parseTextureAtlasInputs(textures, uniformData);
  if (rawItems.length === 0) {
    return { width: 4, height: 4, rgba: new Uint8Array(4 * 4 * 4).fill(255), rects, uniformData };
  }

  const baseCapPerTex = (maxAtlasDim >= 4096 && count > 64)
    ? 256
    : (count <= 4 ? 1024 : (count <= 16 ? 512 : (count <= 64 ? 256 : 128)));
  const maxInnerDim = Math.max(1, maxAtlasDim - 2);
  let sorted = [];
  let atlasW = 64;
  let atlasH = 4;

  for (const mult of [1.0, 0.75, 0.5, 0.35, 0.25, 0.125, 0.0625]) {
    const capPerTex = Math.max(8, Math.floor(baseCapPerTex * mult));
    const items = rawItems.map((it) => {
      const scale = Math.min(1, capPerTex / Math.max(it.sw, it.sh), maxInnerDim / Math.max(it.sw, it.sh));
      return {
        ...it,
        dw: Math.max(1, Math.round(it.sw * scale)),
        dh: Math.max(1, Math.round(it.sh * scale)),
        ax: 0,
        ay: 0,
        placed: false,
      };
    });
    items.sort((a, b) => b.dh - a.dh);

    let minW = 64;
    let totalArea = 0;
    for (const it of items) {
      minW = Math.max(minW, it.dw + 2);
      totalArea += (it.dw + 2) * (it.dh + 2);
    }
    const estW = Math.min(maxAtlasDim, Math.max(minW, 1 << Math.ceil(Math.log2(Math.sqrt(totalArea * 1.35)))));
    const widthCandidates = estW < maxAtlasDim ? [estW, maxAtlasDim] : [maxAtlasDim];

    let allPlaced = false;
    for (const candidateW of widthCandidates) {
      let curX = 0, curY = 0, shelfH = 0;
      let overflow = false;
      for (const it of items) {
        it.placed = false;
        if (curX + it.dw + 2 > candidateW) {
          curX = 0;
          curY += shelfH;
          shelfH = 0;
        }
        if (curY + it.dh + 2 > maxAtlasDim) {
          overflow = true;
          break;
        }
        it.ax = curX + 1;
        it.ay = curY + 1;
        it.placed = true;
        curX += it.dw + 2;
        shelfH = Math.max(shelfH, it.dh + 2);
      }
      sorted = items;
      atlasW = candidateW;
      atlasH = Math.min(maxAtlasDim, Math.max(4, Math.ceil((curY + shelfH) / 4) * 4));
      if (!overflow) {
        allPlaced = true;
        break;
      }
    }
    if (allPlaced) break;
  }

  const rgba = new Uint8Array(atlasW * atlasH * 4);
  const src = textures.data;

  const wrapGutterIdx = (idx, len, mode) => {
    if (idx >= 0 && idx < len) return idx;
    if (mode === 0) return ((idx % len) + len) % len;
    return idx < 0 ? 0 : len - 1;
  };

  for (const it of sorted) {
    if (!it.placed) continue;
    for (let y = 0; y < it.dh; y++) {
      const sy = Math.min(it.sh - 1, Math.floor((y + 0.5) * it.sh / it.dh));
      for (let x = 0; x < it.dw; x++) {
        const sx = Math.min(it.sw - 1, Math.floor((x + 0.5) * it.sw / it.dw));
        const si = (it.offset + sy * it.sw + sx) * 4;
        const di = ((it.ay + y) * atlasW + (it.ax + x)) * 4;
        rgba[di] = src[si];
        rgba[di + 1] = src[si + 1];
        rgba[di + 2] = src[si + 2];
        rgba[di + 3] = src[si + 3];
      }
    }
    // Fill 1-px gutter around every sub-rect per wrapS/wrapT so bilinear filtering never bleeds
    for (let y = -1; y <= it.dh; y++) {
      const wy = wrapGutterIdx(y, it.dh, it.wt);
      for (let x = -1; x <= it.dw; x++) {
        if (x >= 0 && x < it.dw && y >= 0 && y < it.dh) continue;
        const wx = wrapGutterIdx(x, it.dw, it.ws);
        const si = ((it.ay + wy) * atlasW + (it.ax + wx)) * 4;
        const di = ((it.ay + y) * atlasW + (it.ax + x)) * 4;
        rgba[di] = rgba[si];
        rgba[di + 1] = rgba[si + 1];
        rgba[di + 2] = rgba[si + 2];
        rgba[di + 3] = rgba[si + 3];
      }
    }
    const rb = it.id * 4;
    rects[rb] = it.ax / atlasW;
    rects[rb + 1] = it.ay / atlasH;
    // Sign of uScale encodes sRGB (+1) vs Linear (-1)
    rects[rb + 2] = (it.dw / atlasW) * (it.srgb ? 1 : -1);
    rects[rb + 3] = it.dh / atlasH;
  }

  return { width: atlasW, height: atlasH, rgba, rects, uniformData };
}

/**
 * Generates a complete mip chain from mip0 (dim x dim RGBA8) down to 1x1.
 * Averaging for sRGB textures is performed in linear space to avoid darkening over distance.
 */
export function generateMipChainRGBA8(mip0, dim, srgb = false) {
  const levels = [{ width: dim, height: dim, data: mip0 }];
  let prev = mip0;
  let w = dim;
  while (w > 1) {
    const nw = w >> 1;
    const dst = new Uint8Array(nw * nw * 4);
    for (let y = 0; y < nw; y++) {
      const sy0 = (y * 2) * w;
      const sy1 = (y * 2 + 1) * w;
      for (let x = 0; x < nw; x++) {
        const sx0 = x * 2;
        const sx1 = sx0 + 1;
        const i00 = (sy0 + sx0) * 4;
        const i10 = (sy0 + sx1) * 4;
        const i01 = (sy1 + sx0) * 4;
        const i11 = (sy1 + sx1) * 4;
        const di = (y * nw + x) * 4;
        if (srgb) {
          for (let c = 0; c < 3; c++) {
            const lin = (
              SRGB8_TO_LIN[prev[i00 + c]] +
              SRGB8_TO_LIN[prev[i10 + c]] +
              SRGB8_TO_LIN[prev[i01 + c]] +
              SRGB8_TO_LIN[prev[i11 + c]]
            ) * 0.25;
            dst[di + c] = LIN_TO_SRGB8[Math.min(4095, Math.max(0, Math.round(lin * 4095)))];
          }
          dst[di + 3] = (prev[i00 + 3] + prev[i10 + 3] + prev[i01 + 3] + prev[i11 + 3] + 2) >> 2;
        } else {
          for (let c = 0; c < 4; c++) {
            dst[di + c] = (prev[i00 + c] + prev[i10 + c] + prev[i01 + c] + prev[i11 + c] + 2) >> 2;
          }
        }
      }
    }
    levels.push({ width: nw, height: nw, data: dst });
    prev = dst;
    w = nw;
  }
  return levels;
}

function wrapTexIdx(idx, len, mode) {
  if (idx >= 0 && idx < len) return idx;
  if (mode === 0) return ((idx % len) + len) % len;
  if (mode === 2) {
    const period = len * 2;
    const m = ((idx % period) + period) % period;
    return m < len ? m : (period - 1 - m);
  }
  return idx < 0 ? 0 : len - 1;
}

function resampleTextureSquareRGBA8(src, offset, sw, sh, dim, ws, wt, nearest, srgb) {
  const dst = new Uint8Array(dim * dim * 4);
  const srcByteOff = offset * 4;
  if (sw === dim && sh === dim) {
    dst.set(src.subarray(srcByteOff, srcByteOff + dim * dim * 4));
    return dst;
  }
  if (nearest) {
    for (let y = 0; y < dim; y++) {
      const sy = Math.min(sh - 1, Math.floor((y + 0.5) * sh / dim));
      const rowOff = srcByteOff + sy * sw * 4;
      const dstRow = y * dim * 4;
      for (let x = 0; x < dim; x++) {
        const sx = Math.min(sw - 1, Math.floor((x + 0.5) * sw / dim));
        const si = rowOff + sx * 4;
        const di = dstRow + x * 4;
        dst[di] = src[si]; dst[di + 1] = src[si + 1]; dst[di + 2] = src[si + 2]; dst[di + 3] = src[si + 3];
      }
    }
    return dst;
  }
  const downX = sw > dim;
  const downY = sh > dim;
  const sampleBilinear = (fx, fy) => {
    const x0 = Math.floor(fx), y0 = Math.floor(fy);
    const tx = fx - x0, ty = fy - y0;
    const ix0 = wrapTexIdx(x0, sw, ws), ix1 = wrapTexIdx(x0 + 1, sw, ws);
    const iy0 = wrapTexIdx(y0, sh, wt), iy1 = wrapTexIdx(y0 + 1, sh, wt);
    const i00 = srcByteOff + (iy0 * sw + ix0) * 4;
    const i10 = srcByteOff + (iy0 * sw + ix1) * 4;
    const i01 = srcByteOff + (iy1 * sw + ix0) * 4;
    const i11 = srcByteOff + (iy1 * sw + ix1) * 4;
    const w00 = (1 - tx) * (1 - ty), w10 = tx * (1 - ty), w01 = (1 - tx) * ty, w11 = tx * ty;
    if (srgb) {
      return [
        SRGB8_TO_LIN[src[i00]] * w00 + SRGB8_TO_LIN[src[i10]] * w10 + SRGB8_TO_LIN[src[i01]] * w01 + SRGB8_TO_LIN[src[i11]] * w11,
        SRGB8_TO_LIN[src[i00 + 1]] * w00 + SRGB8_TO_LIN[src[i10 + 1]] * w10 + SRGB8_TO_LIN[src[i01 + 1]] * w01 + SRGB8_TO_LIN[src[i11 + 1]] * w11,
        SRGB8_TO_LIN[src[i00 + 2]] * w00 + SRGB8_TO_LIN[src[i10 + 2]] * w10 + SRGB8_TO_LIN[src[i01 + 2]] * w01 + SRGB8_TO_LIN[src[i11 + 2]] * w11,
        src[i00 + 3] * w00 + src[i10 + 3] * w10 + src[i01 + 3] * w01 + src[i11 + 3] * w11,
      ];
    }
    return [
      src[i00] * w00 + src[i10] * w10 + src[i01] * w01 + src[i11] * w11,
      src[i00 + 1] * w00 + src[i10 + 1] * w10 + src[i01 + 1] * w01 + src[i11 + 1] * w11,
      src[i00 + 2] * w00 + src[i10 + 2] * w10 + src[i01 + 2] * w01 + src[i11 + 2] * w11,
      src[i00 + 3] * w00 + src[i10 + 3] * w10 + src[i01 + 3] * w01 + src[i11 + 3] * w11,
    ];
  };
  for (let y = 0; y < dim; y++) {
    for (let x = 0; x < dim; x++) {
      let c0 = 0, c1 = 0, c2 = 0, c3 = 0;
      if (downX || downY) {
        for (const oy of [-0.25, 0.25]) {
          for (const ox of [-0.25, 0.25]) {
            const p = sampleBilinear(((x + 0.5 + ox) / dim) * sw - 0.5, ((y + 0.5 + oy) / dim) * sh - 0.5);
            c0 += p[0]; c1 += p[1]; c2 += p[2]; c3 += p[3];
          }
        }
        c0 *= 0.25; c1 *= 0.25; c2 *= 0.25; c3 *= 0.25;
      } else {
        const p = sampleBilinear(((x + 0.5) / dim) * sw - 0.5, ((y + 0.5) / dim) * sh - 0.5);
        c0 = p[0]; c1 = p[1]; c2 = p[2]; c3 = p[3];
      }
      const di = (y * dim + x) * 4;
      if (srgb) {
        dst[di] = LIN_TO_SRGB8[Math.min(4095, Math.max(0, Math.round(c0 * 4095)))];
        dst[di + 1] = LIN_TO_SRGB8[Math.min(4095, Math.max(0, Math.round(c1 * 4095)))];
        dst[di + 2] = LIN_TO_SRGB8[Math.min(4095, Math.max(0, Math.round(c2 * 4095)))];
        dst[di + 3] = Math.min(255, Math.max(0, Math.round(c3)));
      } else {
        dst[di] = Math.min(255, Math.max(0, Math.round(c0)));
        dst[di + 1] = Math.min(255, Math.max(0, Math.round(c1)));
        dst[di + 2] = Math.min(255, Math.max(0, Math.round(c2)));
        dst[di + 3] = Math.min(255, Math.max(0, Math.round(c3)));
      }
    }
  }
  return dst;
}

/**
 * Packs extracted scene textures into 3 power-of-2 WebGPU `texture_2d_array` tiers
 * (256, 512, 1024) with full linear-space mip chains and graceful VRAM/layer demotion.
 */
export function buildTieredTextureArrays(textures, opts = {}) {
  const maxTexDim = Math.max(256, Math.min(MAX_ATLAS_DIM, Number(opts.maxTextureDim) || 2048));
  const maxArrayLayers = Math.max(1, Math.min(MAX_ATLAS_TEXTURES, Number(opts.maxArrayLayers) || DEFAULT_ATLAS_LAYERS));
  const maxVramBytes = Math.max(1024 * 1024, Number(opts.maxVramBytes) || 256 * 1024 * 1024);
  const tier2Dim = maxTexDim >= 4096 ? 2048 : (maxTexDim >= 1024 ? 1024 : 512);
  const tierDims = [256, 512, tier2Dim];
  const mipBytesForDim = (d) => Math.ceil(d * d * 4 * 1.334);

  const uniformData = new Float32Array(MAX_ATLAS_TEXTURES * 12);
  const rects = uniformData.subarray(0, MAX_ATLAS_TEXTURES * 4);
  for (let i = 0; i < MAX_ATLAS_TEXTURES; i++) rects[i * 4] = -1;

  const { items } = parseTextureAtlasInputs(textures, uniformData);
  const tiers = tierDims.map((dim) => ({ dim, mipCount: Math.floor(Math.log2(dim)) + 1, layers: [] }));
  if (items.length === 0) {
    return { tiers, uniformData, rects, count: 0, droppedCount: 0, demotedCount: 0 };
  }

  const maxTotalLayers = Math.min(MAX_ATLAS_TEXTURES, maxArrayLayers * 3);
  const activeItems = items.length > maxTotalLayers ? items.slice(0, maxTotalLayers) : items;
  const droppedCount = items.length - activeItems.length;
  if (droppedCount > 0) {
    console.warn(`WebGPUPathTracer: ${droppedCount} texture(s) exceeded 3×maxArrayLayers (${maxTotalLayers}) limit and fell back to scalar material values.`);
  }

  for (const it of activeItems) {
    const m = Math.max(it.sw, it.sh);
    it.initialTier = m <= 256 ? 0 : (m <= 512 ? 1 : 2);
    it.tierIdx = it.initialTier;
  }

  const countInTier = (ti) => activeItems.filter((it) => it.tierIdx === ti).length;
  const totalVram = () => activeItems.reduce((s, it) => s + mipBytesForDim(tierDims[it.tierIdx]), 0);
  const pickVictim = (ti, preferLargest) => {
    let victim = null;
    for (const it of activeItems) {
      if (it.tierIdx !== ti) continue;
      const m = Math.max(it.sw, it.sh);
      if (!victim || (preferLargest ? m > Math.max(victim.sw, victim.sh) : m < Math.max(victim.sw, victim.sh))) {
        victim = it;
      }
    }
    return victim;
  };

  // Pass A1: Top-down per-tier layer cap (Tier 2 -> Tier 1 -> Tier 0)
  for (let ti = 2; ti >= 1; ti--) {
    while (countInTier(ti) > maxArrayLayers) {
      const victim = pickVictim(ti, false);
      if (!victim) break;
      victim.tierIdx = ti - 1;
    }
  }
  // Pass A2: Bottom-up per-tier layer spill (Tier 0 -> Tier 1 -> Tier 2) so Tier 0 never overflows
  for (let ti = 0; ti <= 1; ti++) {
    while (countInTier(ti) > maxArrayLayers) {
      const victim = pickVictim(ti, true);
      if (!victim) break;
      victim.tierIdx = ti + 1;
    }
  }
  // Pass B: Global VRAM budget demotion while strictly preserving countInTier(dst) <= maxArrayLayers
  while (totalVram() > maxVramBytes) {
    let moved = false;
    for (let ti = 2; ti >= 1; ti--) {
      if (countInTier(ti) === 0) continue;
      if (countInTier(ti - 1) < maxArrayLayers) {
        const victim = pickVictim(ti, false);
        if (victim) { victim.tierIdx = ti - 1; moved = true; break; }
      } else if (ti === 2 && countInTier(0) < maxArrayLayers) {
        const cascade = pickVictim(1, false);
        if (cascade) { cascade.tierIdx = 0; moved = true; break; }
      }
    }
    if (!moved) break;
  }

  const src = textures.data;
  const gpuMipmapsOnly = Boolean(opts.gpuMipmapsOnly);
  let demotedCount = 0;
  for (const it of activeItems) {
    if (it.tierIdx < it.initialTier) demotedCount++;
    const t = tiers[it.tierIdx];
    const layerIdx = t.layers.length;
    const mip0 = resampleTextureSquareRGBA8(src, it.offset, it.sw, it.sh, t.dim, it.ws, it.wt, it.nearest, it.srgb);
    if (gpuMipmapsOnly) {
      t.layers.push({ id: it.id, srgb: it.srgb, nearest: it.nearest, mip0, mips: [{ width: t.dim, height: t.dim, data: mip0 }] });
    } else {
      const mips = generateMipChainRGBA8(mip0, t.dim, it.srgb);
      t.layers.push({ id: it.id, srgb: it.srgb, nearest: it.nearest, mip0, mips });
    }

    const rb = it.id * 4;
    const maxMip = t.mipCount - 1;
    rects[rb] = it.tierIdx;
    rects[rb + 1] = layerIdx;
    rects[rb + 2] = (1 + maxMip) * (it.srgb ? 1 : -1);
    rects[rb + 3] = t.dim;
  }

  if (demotedCount > 0) {
    console.warn(`WebGPUPathTracer: stepped down ${demotedCount} high-res texture(s) to fit ${(maxVramBytes / 1048576).toFixed(0)} MiB GPU budget.`);
  }
  return { tiers, uniformData, rects, count: activeItems.length, droppedCount, demotedCount };
}

function computeEnvSignature(env) {
  if (!env || !env.w || !env.h || !env.rgb?.length) return '0';
  const rgb = env.rgb;
  let h = (env.w * 73856093) ^ (env.h * 19349663);
  const step = Math.max(1, Math.floor(rgb.length / 16));
  for (let i = 0; i < rgb.length; i += step) {
    h = Math.imul(h ^ Math.round((rgb[i] || 0) * 1000), 16777619);
  }
  return `${env.w}x${env.h}:${h >>> 0}`;
}

export class WebGPUPathTracer {
  /**
   * Probes for a hardware WebGPU adapter (preferring discrete high-performance GPUs such as
   * NVIDIA RTX / AMD Radeon / Apple Silicon) and returns detailed hardware info for UI & limits.
   */
  static async probeAdapter() {
    if (typeof navigator === 'undefined' || !navigator.gpu) {
      return { supported: false, label: 'WebGPU unavailable', isFallback: true, tier: 'none' };
    }
    try {
      let adapter = await navigator.gpu.requestAdapter({
        powerPreference: 'high-performance',
        forceFallbackAdapter: false,
      });
      if (!adapter) {
        adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' });
      }
      if (!adapter) {
        return { supported: false, label: 'No WebGPU adapter', isFallback: true, tier: 'none' };
      }
      const rawInfo = adapter.info || (typeof adapter.requestAdapterInfo === 'function' ? await adapter.requestAdapterInfo().catch(() => ({})) : {});
      const classified = classifyGpuAdapterInfo(rawInfo, Boolean(adapter.isFallbackAdapter));
      return {
        supported: true,
        ...classified,
        maxBufferSize: adapter.limits?.maxBufferSize || 256 * 1024 * 1024,
        maxStorageBufferBindingSize: adapter.limits?.maxStorageBufferBindingSize || 128 * 1024 * 1024,
      };
    } catch (_) {
      return { supported: false, label: 'WebGPU probe failed', isFallback: true, tier: 'none' };
    }
  }

  static async isSupported() {
    const info = await WebGPUPathTracer.probeAdapter();
    return Boolean(info.supported && !info.isFallback);
  }

  static async create(opts = {}) {
    const tracer = new WebGPUPathTracer(opts);
    const ok = await tracer.init(opts?.wasmBytes || null);
    if (!ok) {
      try { tracer.dispose(); } catch (_) {}
      return null;
    }
    return tracer;
  }

  constructor(deviceOrOpts = null, format = null, opts = {}) {
    let resolvedDevice = null;
    let resolvedFormat = 'bgra8unorm';
    let resolvedOpts = opts || {};
    if (
      deviceOrOpts &&
      typeof deviceOrOpts === 'object' &&
      !('createBuffer' in deviceOrOpts) &&
      !('createShaderModule' in deviceOrOpts) &&
      format === null
    ) {
      resolvedOpts = deviceOrOpts;
    } else {
      resolvedDevice = deviceOrOpts || null;
      if (typeof format === 'string' && format) {
        resolvedFormat = format;
      }
    }
    this.device = resolvedDevice;
    this.gpuInfo = null;
    this._deviceLost = false;
    this._deviceLostReason = '';
    this.format = resolvedFormat;
    this._preferOffscreen = Boolean(resolvedOpts?.offscreen);
    this.canvas = null;
    this.ctx = null;
    this.kernel = null;
    this.width = 0;
    this.height = 0;
    this._renderWidth = 0;
    this._renderHeight = 0;
    this._upscaleActive = false;
    this._upscalePipeline = null;
    this._upscaleBlitPipeline = null;
    this._upscalePipelinesPromise = null;
    this._wfPipelines = null;
    this._wfLayouts = null;
    this._wfSssPipe = null;
    this._wfSssPipePromise = null;
    this._wfVolumePipe = null;
    this._wfVolumeBGL = null;
    this._wfVolumePipePromise = null;
    try { this._mipmapUniformBuf?.destroy?.(); } catch (_) {}
    this._mipmapUniformBuf = null;
    this._mipmapPipeline = null;
    this._mipmapBgl = null;
    this._restirPipelines = null;
    this._restirLayouts = null;
    this._sharcPipelines = null;
    this._sharcLayouts = null;
    this._sharcReady = false;
    this._sharcFrameIdx = 0;
    this._sceneBounds = null;
    this._waveCap = 0;
    this._lastIntegrator = 'wavefront';
    this._svgfDecoupled = null;
    this._texToBufPipeline = null;
    this._texToBufBgl = null;
    this._blitPipeline = null;
    this._buffers = {};
    this._textures = {};
    this._bufferBytes?.clear?.();
    this._textureBytes?.clear?.();
    this._bufferBytes = new Map();
    this._textureBytes = new Map();
    this._peakGpuBytes = 0;
    this._restirTemporalDisabledByLimit = false;
    this._sampler = null;
    this._prevCam = null;
    this._prevUnjitteredCam = null;
    this._prevJitter = [0, 0];
    this._hasPrevHistory = false;
    this._hasUpscaleHistory = false;
    this._upscaleFrameIdx = 0;
    this._hasPrevRestir = false;
    this._restirLightSig = null;
    this._envLightHistorySig = null;
    this._geomContentSig = null;
    this._hasEnvCdf = false;
    this._emissiveCount = 0;
    this._lightBvhStats = { analyticNodeCount: 0, emissiveNodeCount: 0, distantCount: 0 };
    this._hasPrevTris = false;
    this._hasTlas = false;
    this._sceneEmpty = false;
    this._instPerRow = 1;
    this._gpuNodeCount = 0;
    this._worldTriCount = 0;
    this._gpuTriCount = 0;
    this._megaAccelOff = [0, 5, 8, 8];
    this._megaAttrOff = [0, 4, 18, 0];
    this._megaLightOff = [0, 4, 6, 7];
    this._cachedMatsF32 = null;
    this._cachedVmF32 = null;
    this._cachedEnvCdf = null;
    this._lastSchedulerStats = null;
    this._blasCache = new Map();
    this._tlasState = null;
    this._dummyKernelLoaded = false;
    this._lastUploadRecord = null;
    this._frameCounter = 0;
    this._sceneSig = null;
    this._shaderVmSig = null;
    this._hasAnyVm = false;
    this._lastUncapturedError = '';
    this._frameUncapturedErrors = [];
  }

  async _ensureWfSssPipeline() {
    if (this._wfSssPipe) return this._wfSssPipe;
    if (!this.device || !this._wfLayouts) throw new Error('WebGPUPathTracer: device not initialized');
    if (!this._wfSssPipePromise) {
      this._wfSssPipePromise = createWavefrontSssPipeline(
        this.device,
        async (label, code) => {
          const mod = this.device.createShaderModule({ label, code });
          const info = await mod.getCompilationInfo();
          const errs = info.messages.filter((m) => m.type === 'error');
          if (errs.length) {
            throw new Error(`WGSL compile error:\n${errs.map((e) => `${label}:${e.lineNum}:${e.linePos} ${e.message}`).join('\n')}`);
          }
          return mod;
        },
        this._wfLayouts
      ).then((pipe) => {
        this._wfSssPipe = pipe;
        return pipe;
      }).catch((err) => {
        this._wfSssPipePromise = null;
        throw err;
      });
    }
    return this._wfSssPipePromise;
  }

  async _ensureWfVolumePipeline() {
    if (this._wfVolumePipe && this._wfVolumeBGL) {
      return { pipeline: this._wfVolumePipe, volumeBGL: this._wfVolumeBGL };
    }
    if (!this.device || !this._wfLayouts) throw new Error('WebGPUPathTracer: device not initialized');
    if (!this._wfVolumePipePromise) {
      this._wfVolumePipePromise = createWavefrontVolumePipeline(
        this.device,
        async (label, code) => {
          const mod = this.device.createShaderModule({ label, code });
          const info = await mod.getCompilationInfo();
          const errs = info.messages.filter((m) => m.type === 'error');
          if (errs.length) {
            throw new Error(`WGSL compile error:\n${errs.map((e) => `${label}:${e.lineNum}:${e.linePos} ${e.message}`).join('\n')}`);
          }
          return mod;
        },
        this._wfLayouts.wfStepBGL
      ).then(({ pipeline, volumeBGL }) => {
        this._wfVolumePipe = pipeline;
        this._wfVolumeBGL = volumeBGL;
        this._ensureBuffer('volumeUniform', 112, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
        return { pipeline, volumeBGL };
      }).catch((err) => {
        this._wfVolumePipePromise = null;
        throw err;
      });
    }
    return this._wfVolumePipePromise;
  }

  async init(wasmBytes = null) {
    if (this.device && !this._deviceLost) return true;
    if (typeof navigator === 'undefined' || !navigator.gpu) return false;
    let adapter = await navigator.gpu.requestAdapter({
      powerPreference: 'high-performance',
      forceFallbackAdapter: false,
    });
    if (!adapter) {
      adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' });
    }
    if (!adapter) return false;

    const rawInfo = adapter.info || (typeof adapter.requestAdapterInfo === 'function' ? await adapter.requestAdapterInfo().catch(() => ({})) : {});
    this.gpuInfo = classifyGpuAdapterInfo(rawInfo, Boolean(adapter.isFallbackAdapter));
    if (this.gpuInfo.isFallback) {
      return false;
    }

    const requiredLimits = selectRequiredGpuLimits(adapter.limits);
    try {
      this.device = await adapter.requestDevice({ requiredLimits });
    } catch (_) {
      this.device = await adapter.requestDevice();
    }
    this._deviceLost = false;
    this._deviceLostReason = '';
    this._lastUncapturedError = '';
    this._frameUncapturedErrors = [];
    this.device.addEventListener?.('uncapturederror', (ev) => {
      const errObj = ev?.error || null;
      const ctor = errObj?.constructor?.name || '';
      const kind = ctor.includes('OutOfMemory')
        ? 'out-of-memory'
        : (ctor.includes('Internal') ? 'internal' : 'validation');
      const message = String(errObj?.message || errObj || 'WebGPU uncaptured error');
      if (!this._lastUncapturedError) {
        this._lastUncapturedError = message;
      }
      if (Array.isArray(this._frameUncapturedErrors) && this._frameUncapturedErrors.length < 16) {
        this._frameUncapturedErrors.push({ kind, message });
      }
    });
    this.device.lost.then((lostInfo) => {
      this._deviceLost = true;
      this._deviceLostReason = lostInfo?.message || lostInfo?.reason || 'GPU device lost';
    }).catch(() => {
      this._deviceLost = true;
    });
    this.format = navigator.gpu.getPreferredCanvasFormat();

    const bytes = wasmBytes || await loadKernelBytes();
    this.kernel = await RenderKernel.create(bytes);

    const compileAndCheck = async (label, code) => {
      const mod = this.device.createShaderModule({ label, code });
      const info = await mod.getCompilationInfo();
      const errs = info.messages.filter((m) => m.type === 'error');
      if (errs.length) {
        const msg = errs.map((e) => `${label}:${e.lineNum}:${e.linePos} ${e.message}`).join('\n');
        throw new Error(`WGSL compile error:\n${msg}`);
      }
      return mod;
    };

    const wfStepBGL = createWfStepBgl(this.device);
    const restirBuilt = await createRestirDiPipelines(this.device, compileAndCheck);
    const [
      wfBuilt,
      sharcBuilt,
      svgfDecoupled,
      texToBufBuilt,
      blitPipe,
    ] = await Promise.all([
      createWavefrontPipelines(this.device, compileAndCheck, wfStepBGL, restirBuilt.sections),
      createSharcPipelines(this.device, compileAndCheck, wfStepBGL),
      SvgfDecoupledDenoiser.create(this.device, compileAndCheck),
      createTexToBufPipeline(this.device, compileAndCheck),
      compileAndCheck('blit', BLIT_WGSL).then((blitMod) => this.device.createRenderPipelineAsync({
        layout: 'auto',
        vertex: { module: blitMod, entryPoint: 'vsMain' },
        fragment: {
          module: blitMod,
          entryPoint: 'fsMain',
          targets: [{ format: this.format }],
        },
        primitive: { topology: 'triangle-list' },
      })),
    ]);

    this._wfPipelines = wfBuilt.pipelines;
    this._wfLayouts = wfBuilt.layouts;
    this._wfSssPipe = null;
    this._wfSssPipePromise = null;
    this._wfVolumePipe = null;
    this._wfVolumeBGL = null;
    this._wfVolumePipePromise = null;
    this._restirPipelines = restirBuilt.pipelines;
    this._restirLayouts = restirBuilt.layouts;
    this._sharcPipelines = sharcBuilt.pipelines;
    this._sharcLayouts = sharcBuilt.layouts;
    this._svgfDecoupled = svgfDecoupled;
    this._texToBufPipeline = texToBufBuilt.pipeline;
    this._texToBufBgl = texToBufBuilt.bgl;
    this._blitPipeline = blitPipe;

    this._sampler = this.device.createSampler({
      magFilter: 'linear',
      minFilter: 'linear',
      mipmapFilter: 'linear',
      addressModeU: 'repeat',
      addressModeV: 'repeat',
    });
    this._clampSampler = this.device.createSampler({
      magFilter: 'linear',
      minFilter: 'linear',
      mipmapFilter: 'linear',
      addressModeU: 'clamp-to-edge',
      addressModeV: 'clamp-to-edge',
    });
    this._repeatClampSampler = this.device.createSampler({
      magFilter: 'linear',
      minFilter: 'linear',
      mipmapFilter: 'linear',
      addressModeU: 'repeat',
      addressModeV: 'clamp-to-edge',
    });
    this._clampRepeatSampler = this.device.createSampler({
      magFilter: 'linear',
      minFilter: 'linear',
      mipmapFilter: 'linear',
      addressModeU: 'clamp-to-edge',
      addressModeV: 'repeat',
    });

    this._buffers.uniform = this.device.createBuffer({
      size: 288,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    this._buffers.texRects = this.device.createBuffer({
      size: MAX_ATLAS_TEXTURES * 48,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    this._buffers.texToBufUniform = this.device.createBuffer({
      size: 16,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    this._buffers.blitUniform = this.device.createBuffer({
      size: 32,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    this._buffers.restirDummy = this.device.createBuffer({
      size: 128,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });

    // Initialize default 1x1x1 dummy texture arrays & env texture (CDF/VM/Inst/PrevTri live inside 3 Mega-Buffers)
    this._uploadTexture2DArray('texArr0', null);
    this._uploadTexture2DArray('texArr1', null);
    this._uploadTexture2DArray('texArr2', null);
    this._uploadTexture2D('env', 1, 1, 'rgba32float', new Float32Array([0, 0, 0, 1]), 16);

    if (typeof this.device.createComputePipeline === 'function') {
      await ensureMipmapPipeline(this.device, this).catch(() => null);
    }

    return true;
  }

  _uploadTexture2DArray(key, tier) {
    this._textures[key]?.destroy?.();
    if (!tier || !tier.layers?.length) {
      const tex = this.device.createTexture({
        size: { width: 1, height: 1, depthOrArrayLayers: 1 },
        mipLevelCount: 1,
        format: 'rgba8unorm',
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
      });
      this.device.queue.writeTexture(
        { texture: tex, mipLevel: 0, origin: { x: 0, y: 0, z: 0 } },
        new Uint8Array([255, 255, 255, 255]),
        { bytesPerRow: 4, rowsPerImage: 1 },
        { width: 1, height: 1, depthOrArrayLayers: 1 }
      );
      this._textures[key] = tex;
      return tex;
    }
    const useGpuMip = Boolean(
      this._mipmapPipeline &&
      this._mipmapBgl &&
      tier.mipCount > 1 &&
      tier.layers[0]?.mip0 &&
      (tier.layers[0]?.mips?.length || 1) === 1 &&
      typeof this.device.createCommandEncoder === 'function'
    );
    const usage = useGpuMip
      ? (GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.STORAGE_BINDING)
      : (GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST);
    const tex = this.device.createTexture({
      size: { width: tier.dim, height: tier.dim, depthOrArrayLayers: tier.layers.length },
      mipLevelCount: tier.mipCount,
      format: 'rgba8unorm',
      usage,
    });
    for (let layerIdx = 0; layerIdx < tier.layers.length; layerIdx++) {
      const layer = tier.layers[layerIdx];
      if (useGpuMip) {
        this.device.queue.writeTexture(
          { texture: tex, mipLevel: 0, origin: { x: 0, y: 0, z: layerIdx } },
          layer.mip0,
          { bytesPerRow: tier.dim * 4, rowsPerImage: tier.dim },
          { width: tier.dim, height: tier.dim, depthOrArrayLayers: 1 }
        );
      } else {
        const mips = layer.mips;
        for (let lv = 0; lv < mips.length; lv++) {
          const mip = mips[lv];
          this.device.queue.writeTexture(
            { texture: tex, mipLevel: lv, origin: { x: 0, y: 0, z: layerIdx } },
            mip.data,
            { bytesPerRow: mip.width * 4, rowsPerImage: mip.height },
            { width: mip.width, height: mip.height, depthOrArrayLayers: 1 }
          );
        }
      }
    }
    if (useGpuMip) {
      const nextBuf = dispatchMipmapCompute(
        this.device,
        { pipeline: this._mipmapPipeline, bgl: this._mipmapBgl, uniformBuf: this._mipmapUniformBuf },
        tex,
        tier.dim,
        tier.mipCount,
        tier.layers
      );
      if (nextBuf) this._mipmapUniformBuf = nextBuf;
    }
    this._textures[key] = tex;
    return tex;
  }

  _uploadTexture2D(key, width, height, format, dataView, bytesPerPixel) {
    this._textures[key]?.destroy?.();
    const tex = this.device.createTexture({
      size: { width, height, depthOrArrayLayers: 1 },
      format,
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    });
    this.device.queue.writeTexture(
      { texture: tex },
      dataView,
      { bytesPerRow: width * bytesPerPixel, rowsPerImage: height },
      { width, height, depthOrArrayLayers: 1 }
    );
    this._textures[key] = tex;
    return tex;
  }

  _destroyBuffer(key) {
    const existing = this._buffers[key];
    if (existing) {
      try { existing.destroy?.(); } catch (_) {}
      delete this._buffers[key];
    }
    this._bufferBytes?.delete(key);
  }

  _destroyTexture(key) {
    const existing = this._textures[key];
    if (existing) {
      try { existing.destroy?.(); } catch (_) {}
      delete this._textures[key];
    }
    this._textureBytes?.delete(key);
  }

  getGpuMemoryStats() {
    const buffers = {};
    let bufferBytes = 0;
    let maxBufferBytes = 0;
    for (const [k, buf] of Object.entries(this._buffers || {})) {
      const sz = Number(this._bufferBytes?.get(k) ?? buf?.size ?? 0);
      if (sz > 0) {
        buffers[k] = sz;
        bufferBytes += sz;
        if (sz > maxBufferBytes) maxBufferBytes = sz;
      }
    }
    const textures = {};
    let textureBytes = 0;
    for (const [k, bytes] of (this._textureBytes?.entries?.() || [])) {
      if (this._textures?.[k] && bytes > 0) {
        textures[k] = bytes;
        textureBytes += bytes;
      }
    }
    const svgfStats = this._svgfDecoupled?.getEstimatedMemoryStats?.() || { estimatedBytes: 0, mode: 'none', textureCount: 0 };
    const svgfTextureBytes = svgfStats.estimatedBytes || 0;
    const totalBytes = bufferBytes + textureBytes + svgfTextureBytes;
    if (totalBytes > this._peakGpuBytes) this._peakGpuBytes = totalBytes;
    const limits = this.device?.limits;
    return {
      estimated: true,
      bufferBytes,
      textureBytes,
      svgfTextureBytes,
      svgfMode: svgfStats.mode,
      totalBytes,
      peakBytes: this._peakGpuBytes,
      maxBufferBytes,
      limitStorageBinding: limits?.maxStorageBufferBindingSize ?? null,
      limitBufferSize: limits?.maxBufferSize ?? null,
      restirTemporalDisabledByLimit: Boolean(this._restirTemporalDisabledByLimit),
      buffers,
      textures,
    };
  }

  _updatePeakGpuBytes() {
    let total = this._svgfDecoupled?.getEstimatedMemoryStats?.()?.estimatedBytes || 0;
    for (const v of (this._bufferBytes?.values?.() || [])) total += v;
    for (const [k, v] of (this._textureBytes?.entries?.() || [])) {
      if (this._textures?.[k]) total += v;
    }
    if (total > this._peakGpuBytes) this._peakGpuBytes = total;
  }

  _ensureBuffer(key, byteLength, usage) {
    const minSize = Math.max(16, Math.ceil(byteLength / 16) * 16);
    assertDeviceBufferLimits(
      this.device,
      key,
      minSize,
      usage,
      typeof GPUBufferUsage !== 'undefined' ? GPUBufferUsage.STORAGE : 0
    );
    const existing = this._buffers[key];
    if (existing && existing.size >= minSize && existing.size <= Math.max(minSize * 2, 1024 * 1024)) {
      this._bufferBytes?.set(key, existing.size);
      this._updatePeakGpuBytes();
      return existing;
    }
    existing?.destroy?.();
    const buf = this.device.createBuffer({ size: minSize, usage });
    this._buffers[key] = buf;
    this._bufferBytes?.set(key, minSize);
    this._updatePeakGpuBytes();
    return buf;
  }

  async _ensureUpscalerPipelines() {
    if (this._upscalePipeline && this._upscaleBlitPipeline) {
      return { upscalePipeline: this._upscalePipeline, upscaleBlitPipeline: this._upscaleBlitPipeline };
    }
    if (!this.device) throw new Error('WebGPUPathTracer: device not initialized');
    if (!this._upscalePipelinesPromise) {
      this._upscalePipelinesPromise = (async () => {
        const compileAndCheck = async (label, code) => {
          const mod = this.device.createShaderModule({ label, code });
          const info = await mod.getCompilationInfo();
          const errs = info.messages.filter((m) => m.type === 'error');
          if (errs.length) {
            const msg = errs.map((e) => `${label}:${e.lineNum}:${e.linePos} ${e.message}`).join('\n');
            throw new Error(`WGSL compile error:\n${msg}`);
          }
          return mod;
        };
        const built = await createUpscalerPipelines(this.device, compileAndCheck, this.format);
        this._upscalePipeline = built.upscalePipeline;
        this._upscaleBlitPipeline = built.upscaleBlitPipeline;
        this._ensureBuffer('upscaleUniform', 176, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
        return built;
      })().catch((err) => {
        this._upscalePipelinesPromise = null;
        throw err;
      });
    }
    return this._upscalePipelinesPromise;
  }

  _ensureOutput(renderW, renderH, displayW = renderW, displayH = renderH, upscaleActive = false) {
    if (
      this.width === displayW &&
      this.height === displayH &&
      this._renderWidth === renderW &&
      this._renderHeight === renderH &&
      this._upscaleActive === upscaleActive &&
      this.canvas
    ) {
      return;
    }
    this.width = displayW;
    this.height = displayH;
    this._renderWidth = renderW;
    this._renderHeight = renderH;
    this._upscaleActive = upscaleActive;
    if (!this.canvas) {
      if (this._preferOffscreen && typeof OffscreenCanvas !== 'undefined') {
        const off = new OffscreenCanvas(displayW, displayH);
        const offCtx = off.getContext('webgpu');
        if (offCtx || typeof document === 'undefined') {
          this.canvas = off;
          this.ctx = offCtx;
        } else {
          this.canvas = document.createElement('canvas');
          this.ctx = null;
        }
      } else {
        this.canvas = typeof document !== 'undefined'
          ? document.createElement('canvas')
          : new OffscreenCanvas(displayW, displayH);
      }
    }
    if (this.canvas.width !== displayW) this.canvas.width = displayW;
    if (this.canvas.height !== displayH) this.canvas.height = displayH;
    if (!this.ctx || this.ctx.canvas !== this.canvas) {
      this.ctx = this.canvas.getContext('webgpu');
    }
    this.ctx.configure({
      device: this.device,
      format: this.format,
      alphaMode: 'premultiplied',
    });

    const n = renderW * renderH;
    const rw = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST;
    this._destroyBuffer('gbuf');
    this._destroyBuffer('prevGbuf');
    this._ensureBuffer('accum', n * 16, rw);
    this._ensureBuffer('gbufStats', n * 16, rw);
    this._ensureBuffer('stateBuf', n * 16, rw);
    this._ensureBuffer('denoiseA', n * 16, rw);

    if (upscaleActive) {
      this._destroyTexture('upscaleCur');
      this._destroyTexture('upscalePrev');
      const texUsage = (
        GPUTextureUsage.TEXTURE_BINDING |
        GPUTextureUsage.STORAGE_BINDING |
        GPUTextureUsage.COPY_SRC |
        GPUTextureUsage.COPY_DST
      );
      this._textures.upscaleCur = this.device.createTexture({
        size: { width: displayW, height: displayH, depthOrArrayLayers: 1 },
        format: 'rgba16float',
        usage: texUsage,
      });
      this._textures.upscalePrev = this.device.createTexture({
        size: { width: displayW, height: displayH, depthOrArrayLayers: 1 },
        format: 'rgba16float',
        usage: texUsage,
      });
      this._textureBytes?.set('upscaleCur', displayW * displayH * 8);
      this._textureBytes?.set('upscalePrev', displayW * displayH * 8);
    } else {
      this._destroyTexture('upscaleCur');
      this._destroyTexture('upscalePrev');
    }

    this._prevCam = null;
    this._prevUnjitteredCam = null;
    this._prevJitter = [0, 0];
    this._hasPrevHistory = false;
    this._hasUpscaleHistory = false;
    this._upscaleFrameIdx = 0;
    this._hasPrevRestir = false;
    this._svgfDecoupled?.resetHistory?.();
  }

  resetHistory() {
    this._prevCam = null;
    this._prevUnjitteredCam = null;
    this._prevJitter = [0, 0];
    this._hasPrevHistory = false;
    this._hasUpscaleHistory = false;
    this._upscaleFrameIdx = 0;
    this._hasPrevRestir = false;
    this._svgfDecoupled?.resetHistory?.();
    this._sharcReady = false;
    this._sharcFrameIdx = 0;
    this._restirLightSig = null;
    this._envLightHistorySig = null;
    this._geomContentSig = null;
    this._frameCounter = 0;
    this._lastUploadRecord = null;
    this._shaderVmSig = null;
  }

  _ensureStubKernelForEnv(packed) {
    if (!this.kernel.sceneLoaded || !this._dummyKernelLoaded) {
      this.kernel.loadScene({
        triCount: 1,
        pos: new Float32Array([0, 0, 0, 1e-6, 0, 0, 0, 1e-6, 0]),
        nrm: new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]),
        uvs: new Float32Array(6),
        matIds: new Uint32Array(1),
        mats: new Float32Array(MAT_STRIDE),
        lights: new Float32Array(16),
        env: packed.env,
        volume: packed.volume,
        camera: packed.camera,
      });
      this._dummyKernelLoaded = true;
    } else {
      this.kernel._applyEnvVolumeCamera(packed);
    }
  }

  /**
   * Uploads packed scene to Rust WASM (builds BVH2 on frame 0, O(N) refit on frames 1..N)
   * or builds Two-Level BLAS/TLAS for instanced WebGPU rendering, and syncs GPU buffers.
   */
  uploadScene(packed, shutter = 0) {
    if (
      this._lastUploadRecord &&
      this._lastUploadRecord.packed === packed &&
      Math.abs(this._lastUploadRecord.shutter - shutter) < 1e-6 &&
      !this._lastUploadRecord.consumed
    ) {
      return { ...this._lastUploadRecord.result };
    }
    let refitted = false;
    let blasRebuilt = false;
    let pendingSig = null;
    let effectiveMats = packed.mats;
    let effectiveTextures = packed.textures;
    const envSig = computeEnvSignature(packed.env);
    const isTlasMode = Boolean(packed.tlas || packed.tlasRefit);
    const matCount = Math.floor((packed.mats?.length || 0) / MAT_STRIDE);
    const vmPack = !packed.refitOnly
      ? packShaderVmTexture(packed.shaderProgs, matCount, packed.matInvWorlds || null)
      : null;
    if (vmPack) {
      this._hasAnyVm = Boolean(vmPack.hasAnyVm);
    }
    const vmSig = vmPack ? vmPack.sig : (this._shaderVmSig || '');
    const withVmEmissiveHints = (matsIn) => {
      if (!vmPack?.hasAnyVm || !matsIn) return matsIn;
      let cloned = null;
      for (let m = 0; m < matCount; m++) {
        const hint = vmPack.emissiveHints[m];
        if (hint > 1e-4) {
          const mb = m * MAT_STRIDE;
          if (Math.max(matsIn[mb + 5] || 0, matsIn[mb + 6] || 0, matsIn[mb + 7] || 0) < 1e-4) {
            if (!cloned) cloned = new Float32Array(matsIn);
            cloned[mb + 5] = hint;
            cloned[mb + 6] = hint;
            cloned[mb + 7] = hint;
          }
        }
      }
      return cloned || matsIn;
    };

    const hashStrPair = (str) => {
      let h1 = 2166136261 >>> 0;
      let h2 = 0x9e3779b9 >>> 0;
      for (let i = 0; i < str.length; i++) {
        const c = str.charCodeAt(i);
        h1 = Math.imul(h1 ^ c, 16777619) >>> 0;
        h2 = Math.imul(h2 ^ ((c << 7) | (i & 0xFF)), 2246822519) >>> 0;
      }
      return [BigInt(h1), BigInt(h2)];
    };

    let gpuNodesU32 = null;
    let gpuNodeCount = 0;
    let bvh2NodeCount = 0;
    let rootMin = [0, 0, 0];
    let rootMax = [0, 0, 0];
    let gpuGeomF32 = null;
    let gpuAttrUpload = null;
    let gpuTriCount = 0;
    let worldTriCount = 0;
    let instTexW = 12;
    let instTexH = 1;
    let instTexF32 = null;
    let instanceCount = 0;
    let uniqueBlasCount = 0;
    let instPerRow = 1;
    let nextHasTlas = false;
    let nextSceneEmpty = false;
    let lightBvh = null;
    let prevTris = null;
    let emCdf = null;
    const lightsArr = packed.lights?.byteLength ? packed.lights : new Float32Array(16);

    if (packed.isAbiPacked && packed.abiViews) {
      if (packed.env?.w > 0 && packed.env?.rgb) {
        this._ensureStubKernelForEnv(packed);
      }
      // Refresh zero-copy linear memory views in case _ensureStubKernelForEnv caused WebAssembly.Memory growth
      const v = (packed.abiKernel && typeof packed.abiKernel.getAbiGpuViews === 'function')
        ? (packed.abiViews = packed.abiKernel.getAbiGpuViews({ zeroCopy: true }))
        : packed.abiViews;
      const sig = `${computePackedContentKey(packed)}:${envSig}:${vmSig}`;
      refitted = (this._sceneSig === sig);
      if (!refitted) {
        pendingSig = sig;
        this.resetHistory();
        blasRebuilt = Boolean(v.hasTlas);
      }
      gpuNodesU32 = v.gpuNodesU32;
      gpuNodeCount = v.gpuNodeCount;
      bvh2NodeCount = v.bvh2NodeCount;
      rootMin = v.rootMin;
      rootMax = v.rootMax;
      gpuGeomF32 = v.gpuGeomF32;
      gpuAttrUpload = v.gpuAttrF32;
      gpuTriCount = v.gpuTriCount;
      worldTriCount = v.worldTriCount || 0;
      instTexW = v.instTexW;
      instTexH = v.instTexH;
      instTexF32 = v.instTexF32;
      instanceCount = v.instanceCount;
      uniqueBlasCount = packed.tlas?.blasList?.length || 0;
      instPerRow = v.instPerRow || 1;
      nextHasTlas = v.hasTlas;
      nextSceneEmpty = Boolean(packed._supportTlas && !v.hasTlas && worldTriCount === 0 && v.gpuTriCount === 0);
      lightBvh = v.lightBvh;
      if (v.prevGeomF32 && worldTriCount > 0 && v.prevGeomF32.length === worldTriCount * 12) {
        prevTris = { prevGeomF32: v.prevGeomF32, triCount: worldTriCount };
      }
      if (lightBvh?.emTriIndices?.length) {
        emCdf = { dataF32: lightBvh.emTriIndices, count: lightBvh.emCount };
      }
    } else if (isTlasMode && this.kernel.hasSceneAbi) {
      const contentKey = computePackedContentKey(packed);
      const sig = `${contentKey}:${envSig}:${vmSig}`;
      const isSameRefit = packed.refitOnly || (this._sceneSig === sig && this._tlasState);
      if (packed.env?.w > 0 && packed.env?.rgb) {
        this._ensureStubKernelForEnv(packed);
      }
      const prevMatrices = isSameRefit && this._tlasState ? this._tlasState.curMatrices : null;
      const curMats = isSameRefit && packed.tlasRefit
        ? new Float32Array(packed.tlasRefit.instanceMatrices)
        : new Float32Array(packed.tlas.instanceMatrices);
      const tlasBase = isSameRefit ? this._tlasState.baseSpec : packed.tlas;
      const kernelMats = withVmEmissiveHints(effectiveMats);
      if (!isSameRefit) {
        pendingSig = sig;
        this._sceneSig = null;
        this.resetHistory();
        blasRebuilt = true;
      } else {
        refitted = true;
      }

      const instCount = tlasBase.instanceCount | 0;
      this.kernel.pinAbi(Math.min(24 * 1024 * 1024, Math.max(2 * 1024 * 1024, ((packed.triCount || 0) + 8192) * 160)));
      this.kernel.beginAbi(packed.triCount || 0, instCount);

      if (packed.triCount > 0) {
        const nt = packed.triCount;
        const scr = this.kernel.allocAbiScratch(
          nt * 9,
          packed.nrm?.length ? nt * 9 : 0,
          packed.uvs?.length ? nt * 6 : 0,
          packed.uv1s?.length ? nt * 6 : 0,
          packed.vcols?.length ? nt * 12 : 0,
          0
        );
        scr.pos.set(packed.pos.subarray(0, nt * 9));
        if (scr.nrm && packed.nrm) scr.nrm.set(packed.nrm.subarray(0, nt * 9));
        if (scr.uv && packed.uvs) scr.uv.set(packed.uvs.subarray(0, nt * 6));
        if (scr.uv1 && packed.uv1s) scr.uv1.set(packed.uv1s.subarray(0, nt * 6));
        if (scr.col && packed.vcols) {
          for (let c = 0; c < nt * 3; c++) {
            const u = packed.vcols[c] >>> 0;
            scr.col[c * 4] = (u & 255) / 255;
            scr.col[c * 4 + 1] = ((u >>> 8) & 255) / 255;
            scr.col[c * 4 + 2] = ((u >>> 16) & 255) / 255;
            scr.col[c * 4 + 3] = ((u >>> 24) & 255) / 255;
          }
        }
        // Push world triangles preserving material runs
        let runStart = 0;
        const mids = packed.matIds;
        while (runStart < nt) {
          const curMat = mids ? mids[runStart] : 0;
          let runEnd = runStart + 1;
          while (runEnd < nt && (mids ? mids[runEnd] : 0) === curMat) runEnd++;
          const runCnt = runEnd - runStart;
          if (runStart > 0) {
            const sub = this.kernel.allocAbiScratch(
              runCnt * 9,
              packed.nrm?.length ? runCnt * 9 : 0,
              packed.uvs?.length ? runCnt * 6 : 0,
              packed.uv1s?.length ? runCnt * 6 : 0,
              packed.vcols?.length ? runCnt * 12 : 0,
              0
            );
            sub.pos.set(packed.pos.subarray(runStart * 9, runEnd * 9));
            if (sub.nrm && packed.nrm) sub.nrm.set(packed.nrm.subarray(runStart * 9, runEnd * 9));
            if (sub.uv && packed.uvs) sub.uv.set(packed.uvs.subarray(runStart * 6, runEnd * 6));
            if (sub.uv1 && packed.uv1s) sub.uv1.set(packed.uv1s.subarray(runStart * 6, runEnd * 6));
            if (sub.col && packed.vcols) {
              for (let c = runStart * 3, dst = 0; c < runEnd * 3; c++, dst += 4) {
                const u = packed.vcols[c] >>> 0;
                sub.col[dst] = (u & 255) / 255;
                sub.col[dst + 1] = ((u >>> 8) & 255) / 255;
                sub.col[dst + 2] = ((u >>> 16) & 255) / 255;
                sub.col[dst + 3] = ((u >>> 24) & 255) / 255;
              }
            }
          }
          if (runStart === 0 || runEnd <= nt) {
            this.kernel.pushAbiWorldPretransformed({
              triCount: runCnt,
              hasNrm: Boolean(packed.nrm?.length),
              hasUv: Boolean(packed.uvs?.length),
              hasUv1: Boolean(packed.uv1s?.length),
              colStride: packed.vcols?.length ? 4 : 0,
              matId: curMat,
              flat: false,
              useVcol: Boolean(packed.vcols?.length),
            });
          }
          runStart = runEnd;
        }
      }

      const blasIndices = [];
      for (const b of tlasBase.blasList) {
        const cacheKey = b.matSig ? `${b.key}|mids:${b.matSig}` : b.key;
        const [kLo, kHi] = hashStrPair(cacheKey);
        let bi = this.kernel.findAbiBlas(kLo, kHi);
        if (bi < 0) {
          const nt = b.triCount;
          const scr = this.kernel.allocAbiScratch(
            nt * 9,
            b.nrm?.length ? nt * 9 : 0,
            b.uvs?.length ? nt * 6 : 0,
            b.uv1s?.length ? nt * 6 : 0,
            b.vcols?.length ? nt * 12 : 0,
            0
          );
          scr.pos.set(b.pos.subarray(0, nt * 9));
          if (scr.nrm && b.nrm) scr.nrm.set(b.nrm.subarray(0, nt * 9));
          if (scr.uv && b.uvs) scr.uv.set(b.uvs.subarray(0, nt * 6));
          if (scr.uv1 && b.uv1s) scr.uv1.set(b.uv1s.subarray(0, nt * 6));
          if (scr.col && b.vcols) {
            for (let c = 0; c < nt * 3; c++) {
              const u = b.vcols[c] >>> 0;
              scr.col[c * 4] = (u & 255) / 255;
              scr.col[c * 4 + 1] = ((u >>> 8) & 255) / 255;
              scr.col[c * 4 + 2] = ((u >>> 16) & 255) / 255;
              scr.col[c * 4 + 3] = ((u >>> 24) & 255) / 255;
            }
          }
          const grpRuns = [];
          let rs = 0;
          while (rs < nt) {
            const cm = b.matIds ? b.matIds[rs] : 0;
            let re = rs + 1;
            while (re < nt && (b.matIds ? b.matIds[re] : 0) === cm) re++;
            grpRuns.push(rs * 3, re - rs, cm, 0, b.vcols?.length ? 1 : 0);
            rs = re;
          }
          bi = this.kernel.pushAbiBlasFromScratch(kLo, kHi, {
            hasNrm: Boolean(b.nrm?.length),
            hasUv: Boolean(b.uvs?.length),
            hasUv1: Boolean(b.uv1s?.length),
            colStride: b.vcols?.length ? 4 : 0,
            hasIdx: false,
            groupsU32: new Uint32Array(grpRuns),
          });
        }
        blasIndices.push(bi);
      }

      for (let i = 0; i < instCount; i++) {
        const bLocal = tlasBase.instanceBlasIdx[i] >>> 0;
        const rBlas = blasIndices[bLocal];
        const m16 = curMats.subarray(i * 16, i * 16 + 16);
        const pm16 = prevMatrices ? prevMatrices.subarray(i * 16, i * 16 + 16) : null;
        const mo = tlasBase.instanceMatOverrides ? tlasBase.instanceMatOverrides[i] : -1;
        const tint = tlasBase.instanceTints
          ? [tlasBase.instanceTints[i * 3], tlasBase.instanceTints[i * 3 + 1], tlasBase.instanceTints[i * 3 + 2]]
          : [1, 1, 1];
        this.kernel.pushAbiInstance(rBlas, m16, pm16, mo, tint);
      }

      this.kernel.setAbiMaterialsAndLights(kernelMats, lightsArr);
      this.kernel.commitAbi({ useTlas: true, shutter, maxLightTexDim: 2048, buildCpuScene: false });
      const v = this.kernel.getAbiGpuViews({ zeroCopy: true });
      this._tlasState = { baseSpec: tlasBase, curMatrices: curMats, prevMatrices };

      gpuNodesU32 = v.gpuNodesU32;
      gpuNodeCount = v.gpuNodeCount;
      bvh2NodeCount = v.bvh2NodeCount;
      rootMin = v.rootMin;
      rootMax = v.rootMax;
      gpuGeomF32 = v.gpuGeomF32;
      gpuAttrUpload = v.gpuAttrF32;
      gpuTriCount = v.gpuTriCount;
      worldTriCount = v.worldTriCount;
      instTexW = v.instTexW;
      instTexH = v.instTexH;
      instTexF32 = v.instTexF32;
      instanceCount = v.instanceCount;
      uniqueBlasCount = tlasBase.blasList.length;
      instPerRow = v.instPerRow;
      nextHasTlas = v.hasTlas;
      nextSceneEmpty = !v.hasTlas && worldTriCount === 0;
      lightBvh = v.lightBvh;
      if (v.prevGeomF32 && worldTriCount > 0 && v.prevGeomF32.length === worldTriCount * 12) {
        prevTris = { prevGeomF32: v.prevGeomF32, triCount: worldTriCount };
      }
      if (lightBvh?.emTriIndices?.length) {
        emCdf = { dataF32: lightBvh.emTriIndices, count: lightBvh.emCount };
      }
    } else {
      this._tlasState = null;
      if (packed.refitOnly) {
        refitted = this.kernel.refitScene(packed);
        if (!refitted) {
          throw new Error('WebGPUPathTracer: refitScene failed for refitOnly payload (full scene reload required).');
        }
      } else {
        const contentKey = computePackedContentKey(packed);
        const sig = `${contentKey}:${envSig}:${vmSig}`;
        if (this._sceneSig === sig && this.kernel.refitScene({ ...packed, refitOnly: true })) {
          refitted = true;
        } else {
          const kernelMats = withVmEmissiveHints(effectiveMats);
          const kernelPacked = kernelMats === effectiveMats ? packed : { ...packed, mats: kernelMats };
          this._dummyKernelLoaded = false;
          this.kernel.loadScene(kernelPacked);
          this._sceneSig = null;
          pendingSig = sig;
          this.resetHistory();
        }
      }
      const worldBvh = this.kernel.exportBvh2ForGpu(shutter);
      if (!worldBvh) throw new Error('Failed to export Rust BVH2 for WebGPU.');
      const wNodeCount = worldBvh.nodeCount ?? Math.floor((worldBvh.nodesF32?.length || 0) / 8);
      const worldCwbvh = this.kernel.collapseBvh2ToCwbvh(worldBvh.nodesF32, wNodeCount);
      gpuNodesU32 = worldCwbvh.nodesU32;
      gpuNodeCount = worldCwbvh.nodeCount;
      bvh2NodeCount = worldCwbvh.bvh2NodeCount;
      rootMin = [worldBvh.nodesF32[0], worldBvh.nodesF32[1], worldBvh.nodesF32[2]];
      rootMax = [worldBvh.nodesF32[4], worldBvh.nodesF32[5], worldBvh.nodesF32[6]];
      gpuGeomF32 = worldBvh.triGeomF32;
      gpuAttrUpload = new Float32Array(worldBvh.triAttrF32 || worldBvh.triNormF32);
      gpuTriCount = worldBvh.triCount;
      worldTriCount = worldBvh.triCount;
      const hasWorldTris = packed.triCount > 0 && worldBvh.triCount > 0;
      emCdf = hasWorldTris ? this.kernel.exportEmissiveCdfForGpu() : null;
      prevTris = hasWorldTris ? this.kernel.exportPrevTrisForGpu() : null;
      const maxLightTexW = Math.min(2048, this.device?.limits?.maxTextureDimension2D || 2048);
      lightBvh = this.kernel.buildLightBvhRaw({
        lightsF32: lightsArr,
        emCdfF32: emCdf?.dataF32 || null,
        emCount: emCdf?.count || 0,
        triGeomF32: hasWorldTris ? worldBvh.triGeomF32 : null,
        triAttrF32: hasWorldTris ? worldBvh.triAttrF32 : null,
        prevGeomF32: prevTris?.prevGeomF32 || null,
        worldTriCount: hasWorldTris ? worldBvh.triCount : 0,
        maxTexDim: maxLightTexW,
      });
      if (lightBvh.emCount > 0 && gpuAttrUpload?.length) {
        const clearCount = Math.min(worldBvh.triCount, Math.floor(gpuAttrUpload.length / 16));
        for (let i = 0; i < clearCount; i++) gpuAttrUpload[i * 16 + 11] = 0;
        for (let ei = 0; ei < lightBvh.emCount; ei++) {
          const ti = lightBvh.emTriIndices[ei];
          if (ti < clearCount) gpuAttrUpload[ti * 16 + 11] = ei + 1;
        }
      }
    }

    if (rootMin && rootMax && Number.isFinite(rootMin[0]) && Number.isFinite(rootMax[0])) {
      this._sceneBounds = { min: [rootMin[0], rootMin[1], rootMin[2]], max: [rootMax[0], rootMax[1], rootMax[2]] };
      const dx = rootMax[0] - rootMin[0];
      const dy = rootMax[1] - rootMin[1];
      const dz = rootMax[2] - rootMin[2];
      const sceneDiag = Math.hypot(dx, dy, dz);
      const maxCoord = Math.max(
        Math.abs(rootMin[0]), Math.abs(rootMin[1]), Math.abs(rootMin[2]),
        Math.abs(rootMax[0]), Math.abs(rootMax[1]), Math.abs(rootMax[2])
      );
      this._sceneEps = (Number.isFinite(sceneDiag) && Number.isFinite(maxCoord))
        ? Math.max(sceneDiag * 2e-6, maxCoord * 1e-6, 1e-5)
        : 1e-5;
    } else {
      this._sceneBounds = null;
      this._sceneEps = 1e-5;
    }

    const ro = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST;

    // ─── Mega-Buffer 1: AccelMegaBuf ([cwbvhNodes | triGeom | prevTris | instData]) ───
    const nodesVec4 = Math.max(5, Math.ceil((gpuNodesU32?.byteLength || 0) / 16));
    const geomVec4 = Math.max(3, Math.ceil((gpuGeomF32?.byteLength || 0) / 16));
    const hasPrevValid = Boolean(prevTris && prevTris.triCount === worldTriCount && prevTris.triCount > 0);
    let maxPrevTris = hasPrevValid ? prevTris.triCount : 0;
    if (hasPrevValid && lightBvh?.emTriIndices?.length) {
      const emIdx = lightBvh.emTriIndices;
      for (let i = 0; i < emIdx.length; i++) {
        if (emIdx[i] >= maxPrevTris) maxPrevTris = emIdx[i] + 1;
      }
      maxPrevTris = Math.min(maxPrevTris, gpuTriCount);
    }
    const prevVec4 = hasPrevValid ? (maxPrevTris * 3) : 3;
    const validTlas = Boolean(nextHasTlas && instTexF32 && instanceCount > 0);
    const instVec4 = validTlas ? (instanceCount * 12) : 12;
    const accelOff = [0, nodesVec4, nodesVec4 + geomVec4, nodesVec4 + geomVec4 + prevVec4];
    const totalAccelVec4 = accelOff[3] + instVec4;
    const bAccel = this._ensureBuffer('accelMega', Math.max(256, totalAccelVec4 * 16), ro);
    if (gpuNodesU32?.byteLength) this.device.queue.writeBuffer(bAccel, accelOff[0] * 16, gpuNodesU32);
    if (gpuGeomF32?.byteLength) this.device.queue.writeBuffer(bAccel, accelOff[1] * 16, gpuGeomF32);
    if (hasPrevValid) {
      this.device.queue.writeBuffer(bAccel, accelOff[2] * 16, prevTris.prevGeomF32);
      if (maxPrevTris > prevTris.triCount && gpuGeomF32?.length >= maxPrevTris * 12) {
        const tail = gpuGeomF32.subarray(prevTris.triCount * 12, maxPrevTris * 12);
        this.device.queue.writeBuffer(bAccel, accelOff[2] * 16 + prevTris.prevGeomF32.byteLength, tail);
      }
    } else {
      this.device.queue.writeBuffer(bAccel, accelOff[2] * 16, new Float32Array(12));
    }
    if (validTlas) {
      if (instanceCount <= instPerRow) {
        this.device.queue.writeBuffer(bAccel, accelOff[3] * 16, instTexF32, 0, instanceCount * 48);
      } else {
        const linearInst = new Float32Array(instanceCount * 48);
        for (let i = 0; i < instanceCount; i++) {
          const col = i % instPerRow;
          const row = Math.floor(i / instPerRow);
          const srcOff = (row * instTexW + col * 12) * 4;
          linearInst.set(instTexF32.subarray(srcOff, srcOff + 48), i * 48);
        }
        this.device.queue.writeBuffer(bAccel, accelOff[3] * 16, linearInst);
      }
      this._hasTlas = true;
      this._sceneEmpty = false;
      this._instPerRow = instPerRow;
    } else {
      this.device.queue.writeBuffer(bAccel, accelOff[3] * 16, new Float32Array(48));
      this._hasTlas = false;
      this._sceneEmpty = nextSceneEmpty;
      this._instPerRow = 1;
    }
    this._megaAccelOff = accelOff;
    this._gpuNodeCount = gpuNodeCount;
    this._worldTriCount = worldTriCount;
    this._gpuTriCount = gpuTriCount;
    this._hasPrevTris = hasPrevValid;
    this._emissiveCount = lightBvh.emCount;
    this._lightBvhStats = lightBvh.stats || lightBvh;

    // ─── Mega-Buffer 2: SceneAttrMegaBuf ([triAttr 64B | materials | shaderVm]) ───
    if (!packed.refitOnly && !refitted && effectiveMats) {
      const nMats = Math.max(1, Math.floor(effectiveMats.length / MAT_STRIDE));
      this._cachedMatsF32 = (effectiveMats.length === nMats * MAT_STRIDE
        ? effectiveMats
        : effectiveMats.subarray(0, nMats * MAT_STRIDE)).slice();
    } else if (!this._cachedMatsF32) {
      this._cachedMatsF32 = new Float32Array(MAT_STRIDE);
    }
    if (vmPack && this._shaderVmSig !== vmPack.sig) {
      this._cachedVmF32 = vmPack.texData.slice();
      this._shaderVmSig = vmPack.sig;
    } else if (!this._cachedVmF32) {
      this._cachedVmF32 = new Float32Array(256 * 4);
    }
    const matsUpload = this._cachedMatsF32;
    const vmUpload = this._cachedVmF32;
    const attrVec4 = Math.max(4, Math.ceil((gpuAttrUpload?.byteLength || 0) / 16));
    const matVec4 = Math.max(14, Math.ceil(matsUpload.byteLength / 16));
    const vmVec4 = Math.max(1, Math.ceil(vmUpload.byteLength / 16));
    const attrOff = [0, attrVec4, attrVec4 + matVec4, instanceCount >>> 0];
    const totalAttrBytes = Math.max(256, (attrOff[2] + vmVec4) * 16);
    const prevAttrBuf = this._buffers.sceneAttrMega;
    const prevAttrOff = this._megaAttrOff;
    const attrLayoutChanged = !prevAttrBuf || prevAttrBuf.size < totalAttrBytes ||
      prevAttrOff[1] !== attrOff[1] || prevAttrOff[2] !== attrOff[2];
    const bSceneAttr = this._ensureBuffer('sceneAttrMega', totalAttrBytes, ro);
    if (gpuAttrUpload?.byteLength) {
      this.device.queue.writeBuffer(bSceneAttr, attrOff[0] * 16, gpuAttrUpload);
    }
    if (attrLayoutChanged || (!packed.refitOnly && !refitted)) {
      this.device.queue.writeBuffer(bSceneAttr, attrOff[1] * 16, matsUpload);
      this.device.queue.writeBuffer(bSceneAttr, attrOff[2] * 16, vmUpload);
    }
    this._megaAttrOff = attrOff;

    if (!packed.refitOnly && !refitted) {
      // Upload Tiered Texture2DArrays (256, 512, 1024/2048): step down cleanly under device VRAM limits
      const maxDim = Math.min(MAX_ATLAS_DIM, this.device?.limits?.maxTextureDimension2D || MAX_ATLAS_DIM);
      const maxArrayLayers = Math.min(MAX_ATLAS_TEXTURES, this.device?.limits?.maxTextureArrayLayers || DEFAULT_ATLAS_LAYERS);
      const maxVramBytes = Math.min(512 * 1024 * 1024, Math.max(64 * 1024 * 1024, Math.floor((this.device?.limits?.maxBufferSize || 256 * 1024 * 1024) * 0.5)));
      const useGpuMipmapsOnly = Boolean(this._mipmapPipeline && this._mipmapBgl && typeof this.device?.createCommandEncoder === 'function');
      const tiered = buildTieredTextureArrays(effectiveTextures, {
        maxTextureDim: maxDim,
        maxArrayLayers,
        maxVramBytes,
        gpuMipmapsOnly: useGpuMipmapsOnly,
      });
      this._uploadTexture2DArray('texArr0', tiered.tiers[0]);
      this._uploadTexture2DArray('texArr1', tiered.tiers[1]);
      this._uploadTexture2DArray('texArr2', tiered.tiers[2]);
      this.device.queue.writeBuffer(this._buffers.texRects, 0, tiered.uniformData || tiered.rects);

      // Upload HDRI equirect texture + Rust-computed 2D Importance Sampling CDF into cache
      const ew = packed.env?.w || 0;
      const eh = packed.env?.h || 0;
      if (ew > 0 && eh > 0 && packed.env.rgb) {
        const envRgba = new Float32Array(ew * eh * 4);
        const src = packed.env.rgb;
        for (let i = 0; i < ew * eh; i++) {
          envRgba[i * 4] = src[i * 3];
          envRgba[i * 4 + 1] = src[i * 3 + 1];
          envRgba[i * 4 + 2] = src[i * 3 + 2];
          envRgba[i * 4 + 3] = 1.0;
        }
        this._uploadTexture2D('env', ew, eh, 'rgba32float', envRgba, 16);

        const cdf = this.kernel.exportEnvCdfForGpu();
        if (cdf && cdf.width === ew && cdf.height === eh) {
          this._cachedEnvCdf = {
            colCdfPdfF32: cdf.colCdfPdfF32.slice(),
            rowCdfF32: cdf.rowCdfF32.slice(),
          };
          this._hasEnvCdf = true;
        } else {
          this._cachedEnvCdf = null;
          this._hasEnvCdf = false;
        }
      } else {
        this._uploadTexture2D('env', 1, 1, 'rgba32float', new Float32Array([0, 0, 0, 1]), 16);
        this._cachedEnvCdf = null;
        this._hasEnvCdf = false;
      }
    }

    // ─── Mega-Buffer 3: LightTreeAndHdrBuf ([lights | lightBvh | envCdf | envRowCdf]) ───
    const envColData = this._cachedEnvCdf?.colCdfPdfF32 || new Float32Array([1, 0, 0, 0]);
    const envRowData = this._cachedEnvCdf?.rowCdfF32 || new Float32Array([1, 0, 0, 0]);
    const lightsVec4 = Math.max(4, Math.ceil(lightsArr.byteLength / 16));
    const lbvhVec4 = Math.max(2, Math.ceil((lightBvh?.texData?.byteLength || 0) / 16));
    const envColVec4 = Math.max(1, Math.ceil(envColData.byteLength / 16));
    const envRowVec4 = Math.max(1, Math.ceil(envRowData.byteLength / 16));
    const lightOff = [0, lightsVec4, lightsVec4 + lbvhVec4, lightsVec4 + lbvhVec4 + envColVec4];
    const totalLightBytes = Math.max(256, (lightOff[3] + envRowVec4) * 16);
    const prevLightBuf = this._buffers.lightTreeMega;
    const prevLightOff = this._megaLightOff;
    const lightLayoutChanged = !prevLightBuf || prevLightBuf.size < totalLightBytes ||
      prevLightOff[2] !== lightOff[2] || prevLightOff[3] !== lightOff[3];
    const bLightTree = this._ensureBuffer('lightTreeMega', totalLightBytes, ro);
    this.device.queue.writeBuffer(bLightTree, lightOff[0] * 16, lightsArr);
    if (lightBvh?.texData?.byteLength) {
      this.device.queue.writeBuffer(bLightTree, lightOff[1] * 16, lightBvh.texData);
    }
    if (lightLayoutChanged || (!packed.refitOnly && !refitted)) {
      this.device.queue.writeBuffer(bLightTree, lightOff[2] * 16, envColData);
      this.device.queue.writeBuffer(bLightTree, lightOff[3] * 16, envRowData);
    }
    this._megaLightOff = lightOff;

    if (pendingSig !== null) {
      this._sceneSig = pendingSig;
    }
    const numLightsCount = Math.floor((packed.lights?.length || 0) / 16);
    const nextLightSig = computeRestirTemporalContentSig({
      lightsF32: packed.lights,
      lightStableIds: packed.lightStableIds || new Uint32Array(0),
      emCdfF32: emCdf?.dataF32 || null,
      matsF32: matsUpload,
      envParamsF32: packed.env?.params || null,
      numLights: numLightsCount,
      emCount: this._emissiveCount,
      triCount: worldTriCount,
      hasTlas: this._hasTlas,
      sceneSig: `${this._sceneSig || ''}:${this._shaderVmSig || ''}`,
      envSig,
    });
    if (this._restirLightSig !== nextLightSig) {
      this._hasPrevRestir = false;
      this._sharcReady = false;
      this._restirLightSig = nextLightSig;
    }
    const nextEnvLightSig = `${envSig || ''}:${fnv1aFloat32(packed.env?.params || null)}:${fnv1aFloat32(packed.lights)}:${fnv1aFloat32(emCdf?.dataF32 || null)}:${this._shaderVmSig || ''}`;
    if (this._envLightHistorySig !== nextEnvLightSig) {
      this._hasPrevHistory = false;
      this._sharcReady = false;
      this._envLightHistorySig = nextEnvLightSig;
    }
    const nextGeomSig = `${fnv1aFloat32(packed.pos, 16384)}:${fnv1aFloat32(packed.tlasRefit?.instanceMatrices || packed.tlas?.instanceMatrices || null, 16384)}:${worldTriCount}:${instanceCount}`;
    if (packed.refitOnly || packed.tlasRefit || this._geomContentSig !== nextGeomSig) {
      this._sharcReady = false;
      this._geomContentSig = nextGeomSig;
    }
    const result = {
      refitted,
      nodeCount: gpuNodeCount,
      bvh2NodeCount,
      bvhFormat: 'cwbvh8',
      triCount: gpuTriCount,
      hasTlas: this._hasTlas,
      instanceCount,
      uniqueBlasCount,
      blasRebuilt,
      lightBvhAnalyticNodes: lightBvh.analyticNodeCount,
      lightBvhEmissiveNodes: lightBvh.emissiveNodeCount,
      lightBvhDistantCount: lightBvh.distantCount,
    };
    this._lastUploadRecord = { packed, shutter, consumed: false, result };
    return result;
  }

  _ensureWavefrontBuffers(waveCap, batchSpp, maxBounces) {
    const rw = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST;
    this._ensureBuffer('wfPool', waveCap * WF_POOL_VEC4_PER_SLOT * 16, rw);
    this._ensureBuffer('wfRayQueue', 3 * waveCap * 4, rw);
    this._ensureBuffer('wfShadowBuf', 3 * waveCap * WF_SHADOW_VEC4_PER_RAY * 16, rw);
    this._ensureBuffer('wfCtrl', WF_CTRL_BYTES, rw);
    this._ensureBuffer('wfIndirect', WF_INDIRECT_BYTES, rw | GPUBufferUsage.INDIRECT);
    this._waveCap = waveCap;
    const mb = Math.max(1, Math.round(Number(maxBounces) || 1));
    const stepAlign = Math.max(256, this.device?.limits?.minUniformBufferOffsetAlignment || 256);
    const perSampleSlots = 1 + (mb + 1) + 1;
    const totalSlots = 6 + Math.max(1, batchSpp) * perSampleSlots;
    this._ensureBuffer('wfStep', totalSlots * stepAlign, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
    return stepAlign;
  }

  _ensureRestirBuffers(maxSuperCount, fullPixelCount, waveCap, spatialPasses = 2, needTemporalBuf = true, extraBytes = 0) {
    const rw = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST;
    const clampedSpatial = Math.max(0, Math.min(2, Math.round(Number(spatialPasses) || 0)));
    const sup = Math.max(1, maxSuperCount | 0);
    const totalBytes = Math.max(128, sup * RESTIR_DI_BUF_BYTES_PER_PIXEL + Math.max(0, extraBytes | 0));
    this._ensureBuffer('restirDiBuf', totalBytes, rw);
    if (needTemporalBuf) {
      this._ensureBuffer('restirPrev', Math.max(128, fullPixelCount * RESTIR_PREV_BYTES_PER_PIXEL), rw);
    }
    const paramAlign = Math.max(256, this.device?.limits?.minUniformBufferOffsetAlignment || 256);
    const chunkCap = Math.max(64, 3 * Math.max(1, waveCap | 0));
    const maxShadeChunks = Math.max(1, Math.ceil(sup / chunkCap));
    const totalSlots = 2 + clampedSpatial + maxShadeChunks;
    this._ensureBuffer('restirParam', totalSlots * paramAlign, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
    return paramAlign;
  }

  _ensureSharcBuffers(capacity = SHARC_DEFAULT_CAPACITY) {
    const rw = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST;
    const cap = Math.max(64, capacity | 0);
    this._ensureBuffer('sharcHashKeys', cap * 4, rw);
    this._ensureBuffer('sharcHashAux', cap * 8, rw);
    this._ensureBuffer('sharcAccum', cap * 16, rw);
    this._ensureBuffer('sharcResolved', cap * 16, rw);
    const sharcAlign = Math.max(256, this.device?.limits?.minUniformBufferOffsetAlignment || 256);
    this._ensureBuffer('sharcUniform', SHARC_MAX_WARMUP_PASSES * sharcAlign, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
    return sharcAlign;
  }

  _createSharcBindGroups() {
    return createSharcBindGroups(
      this.device,
      this._sharcLayouts,
      this._buffers,
      this._textures,
      {
        atlas: this._sampler,
        clamp: this._clampSampler,
        repeatClamp: this._repeatClampSampler,
        clampRepeat: this._clampRepeatSampler,
      }
    );
  }

  _createRestirBindGroups() {
    const L = this._restirLayouts;
    const B = this._buffers;
    const T = this._textures;
    const arr0View = T.texArr0.createView({ dimension: '2d-array' });
    const arr1View = T.texArr1.createView({ dimension: '2d-array' });
    const arr2View = T.texArr2.createView({ dimension: '2d-array' });

    const commonTexEntries = (base) => [
      { binding: base, resource: { buffer: B.texRects } },
      { binding: base + 1, resource: arr0View },
      { binding: base + 2, resource: this._sampler },
      { binding: base + 3, resource: arr1View },
      { binding: base + 4, resource: arr2View },
      { binding: base + 5, resource: this._clampSampler },
      { binding: base + 6, resource: this._repeatClampSampler },
      { binding: base + 7, resource: this._clampRepeatSampler },
    ];
    const prevBuf = B.restirPrev || B.restirDummy;

    return {
      restirParamBG: this.device.createBindGroup({
        layout: L.restirParamBGL,
        entries: [{ binding: 0, resource: { buffer: B.restirParam, offset: 0, size: RESTIR_PARAM_BYTES } }],
      }),
      temporalBG: this.device.createBindGroup({
        layout: L.temporalBGL,
        entries: [
          { binding: 0, resource: { buffer: B.uniform } },
          { binding: 1, resource: { buffer: B.accelMega } },
          { binding: 2, resource: { buffer: B.sceneAttrMega } },
          { binding: 3, resource: { buffer: B.lightTreeMega } },
          { binding: 4, resource: { buffer: B.restirDiBuf } },
          { binding: 5, resource: { buffer: prevBuf } },
          ...commonTexEntries(6),
        ],
      }),
      spatialBG: this.device.createBindGroup({
        layout: L.spatialBGL,
        entries: [
          { binding: 0, resource: { buffer: B.uniform } },
          { binding: 1, resource: { buffer: B.accelMega } },
          { binding: 2, resource: { buffer: B.sceneAttrMega } },
          { binding: 3, resource: { buffer: B.lightTreeMega } },
          { binding: 4, resource: { buffer: B.restirDiBuf } },
          ...commonTexEntries(5),
        ],
      }),
      shadeBG: this.device.createBindGroup({
        layout: L.shadeBGL,
        entries: [
          { binding: 0, resource: { buffer: B.uniform } },
          { binding: 1, resource: { buffer: B.accelMega } },
          { binding: 2, resource: { buffer: B.sceneAttrMega } },
          { binding: 3, resource: { buffer: B.lightTreeMega } },
          { binding: 4, resource: { buffer: B.restirDiBuf } },
          { binding: 5, resource: { buffer: prevBuf } },
          { binding: 6, resource: { buffer: B.wfShadowBuf } },
          { binding: 7, resource: { buffer: B.wfCtrl } },
          ...commonTexEntries(8),
        ],
      }),
    };
  }

  _createWavefrontBindGroups(aovTextures = null, useSvgfBuf = false) {
    const L = this._wfLayouts;
    const B = this._buffers;
    const T = this._textures;
    const arr0View = T.texArr0.createView({ dimension: '2d-array' });
    const arr1View = T.texArr1.createView({ dimension: '2d-array' });
    const arr2View = T.texArr2.createView({ dimension: '2d-array' });
    const envView = T.env.createView();
    const diBuf = useSvgfBuf ? (B.restirDiBuf || B.restirDummy) : B.restirDummy;

    const groups = {
      wfStepBG: this.device.createBindGroup({
        layout: L.wfStepBGL,
        entries: [{ binding: 0, resource: { buffer: B.wfStep, offset: 0, size: 48 } }],
      }),
      prepBG: this.device.createBindGroup({
        layout: L.prepBGL,
        entries: [
          { binding: 0, resource: { buffer: B.wfCtrl } },
          { binding: 1, resource: { buffer: B.wfIndirect } },
        ],
      }),
      rayGenBG: this.device.createBindGroup({
        layout: L.rayGenBGL,
        entries: [
          { binding: 0, resource: { buffer: B.uniform } },
          { binding: 1, resource: { buffer: B.accelMega } },
          { binding: 2, resource: { buffer: B.accum } },
          { binding: 3, resource: { buffer: B.gbufStats } },
          { binding: 4, resource: { buffer: B.stateBuf } },
          { binding: 5, resource: { buffer: B.wfPool } },
          { binding: 6, resource: { buffer: B.wfRayQueue } },
          { binding: 7, resource: { buffer: B.wfCtrl } },
          { binding: 8, resource: envView },
          { binding: 9, resource: { buffer: diBuf } },
        ],
      }),
      intersectBG: this.device.createBindGroup({
        layout: L.intersectBGL,
        entries: [
          { binding: 0, resource: { buffer: B.uniform } },
          { binding: 1, resource: { buffer: B.accelMega } },
          { binding: 2, resource: { buffer: B.wfPool } },
          { binding: 3, resource: { buffer: B.wfRayQueue } },
          { binding: 4, resource: { buffer: B.wfCtrl } },
        ],
      }),
      shadeBG: this.device.createBindGroup({
        layout: L.shadeBGL,
        entries: [
          { binding: 0, resource: { buffer: B.uniform } },
          { binding: 1, resource: { buffer: B.accelMega } },
          { binding: 2, resource: { buffer: B.sceneAttrMega } },
          { binding: 3, resource: { buffer: B.lightTreeMega } },
          { binding: 4, resource: { buffer: B.wfPool } },
          { binding: 5, resource: { buffer: B.wfRayQueue } },
          { binding: 6, resource: { buffer: B.wfShadowBuf } },
          { binding: 7, resource: { buffer: B.wfCtrl } },
          { binding: 8, resource: { buffer: diBuf } },
          { binding: 9, resource: { buffer: B.texRects } },
          { binding: 10, resource: arr0View },
          { binding: 11, resource: this._sampler },
          { binding: 12, resource: envView },
          { binding: 13, resource: arr1View },
          { binding: 14, resource: arr2View },
          { binding: 15, resource: this._clampSampler },
          { binding: 16, resource: this._repeatClampSampler },
          { binding: 17, resource: this._clampRepeatSampler },
        ],
      }),
      shadowBG: this.device.createBindGroup({
        layout: L.shadowBGL,
        entries: [
          { binding: 0, resource: { buffer: B.uniform } },
          { binding: 1, resource: { buffer: B.accelMega } },
          { binding: 2, resource: { buffer: B.sceneAttrMega } },
          { binding: 3, resource: { buffer: B.wfShadowBuf } },
          { binding: 4, resource: { buffer: B.wfPool } },
          { binding: 5, resource: { buffer: B.wfCtrl } },
          { binding: 6, resource: { buffer: diBuf } },
          { binding: 7, resource: { buffer: B.texRects } },
          { binding: 8, resource: arr0View },
          { binding: 9, resource: this._sampler },
          { binding: 10, resource: arr1View },
          { binding: 11, resource: arr2View },
          { binding: 12, resource: this._clampSampler },
          { binding: 13, resource: this._repeatClampSampler },
          { binding: 14, resource: this._clampRepeatSampler },
        ],
      }),
      shadowReduceBG: L.shadowReduceBGL ? this.device.createBindGroup({
        layout: L.shadowReduceBGL,
        entries: [
          { binding: 0, resource: { buffer: B.wfPool } },
          { binding: 1, resource: { buffer: B.wfRayQueue } },
          { binding: 2, resource: { buffer: B.wfShadowBuf } },
          { binding: 3, resource: { buffer: diBuf } },
        ],
      }) : null,
    };
    const texSet = aovTextures || this._svgfDecoupled?.getDummyAovTextures?.();
    const baseAccumEntries = [
      { binding: 0, resource: { buffer: B.uniform } },
      { binding: 1, resource: { buffer: B.accum } },
      { binding: 2, resource: { buffer: B.gbufStats } },
      { binding: 3, resource: { buffer: B.stateBuf } },
      { binding: 4, resource: { buffer: B.wfPool } },
      { binding: 5, resource: { buffer: diBuf } },
      { binding: 6, resource: { buffer: B.denoiseA } },
    ];
    if (texSet) {
      groups.accumBGs = [0, 1].map((ping) => {
        const dst = ping ^ 1;
        return this.device.createBindGroup({
          layout: L.accumBGL,
          entries: [
            ...baseAccumEntries,
            { binding: 7, resource: texSet.curDiffTex[ping].createView() },
            { binding: 8, resource: texSet.curSpecTex[ping].createView() },
            { binding: 9, resource: texSet.curCleanTex[ping].createView() },
            { binding: 10, resource: texSet.curVolTex[ping].createView() },
            { binding: 11, resource: texSet.curDiffTex[dst].createView() },
            { binding: 12, resource: texSet.curSpecTex[dst].createView() },
            { binding: 13, resource: texSet.curCleanTex[dst].createView() },
            { binding: 14, resource: texSet.curVolTex[dst].createView() },
          ],
        });
      });
      groups.accumBG = groups.accumBGs[0];
    } else {
      groups.accumBG = this.device.createBindGroup({
        layout: L.accumBGL,
        entries: baseAccumEntries,
      });
    }
    if (L.accumGbufBGL && texSet) {
      groups.accumGbufBGs = [0, 1].map((ping) => {
        const dst = ping ^ 1;
        return this.device.createBindGroup({
          layout: L.accumGbufBGL,
          entries: [
            { binding: 0, resource: { buffer: B.uniform } },
            { binding: 1, resource: { buffer: B.gbufStats } },
            { binding: 2, resource: { buffer: B.stateBuf } },
            { binding: 3, resource: { buffer: B.wfPool } },
            { binding: 4, resource: { buffer: diBuf } },
            { binding: 5, resource: texSet.curGbuf0Tex[ping].createView() },
            { binding: 6, resource: texSet.curGbuf1Tex[ping].createView() },
            { binding: 7, resource: texSet.curGbuf2Tex[ping].createView() },
            { binding: 8, resource: texSet.curSpecAlbTex[ping].createView() },
            { binding: 9, resource: texSet.curGbuf0Tex[dst].createView() },
            { binding: 10, resource: texSet.curGbuf1Tex[dst].createView() },
            { binding: 11, resource: texSet.curGbuf2Tex[dst].createView() },
            { binding: 12, resource: texSet.curSpecAlbTex[dst].createView() },
          ],
        });
      });
      groups.accumGbufBG = groups.accumGbufBGs[0];
    }
    if (L.accumMotionBGL && texSet?.curMotionTex) {
      groups.accumMotionBGs = [0, 1].map((ping) => {
        const dst = ping ^ 1;
        return this.device.createBindGroup({
          layout: L.accumMotionBGL,
          entries: [
            { binding: 0, resource: { buffer: B.uniform } },
            { binding: 1, resource: { buffer: B.gbufStats } },
            { binding: 2, resource: { buffer: B.stateBuf } },
            { binding: 3, resource: { buffer: B.wfPool } },
            { binding: 4, resource: texSet.curMotionTex[ping].createView() },
            { binding: 5, resource: texSet.curMotionTex[dst].createView() },
            { binding: 6, resource: texSet.curGbuf2Tex[ping].createView() },
          ],
        });
      });
      groups.accumMotionBG = groups.accumMotionBGs[0];
    }
    return groups;
  }

  _invalidateTemporalHistory() {
    this._prevCam = null;
    this._prevUnjitteredCam = null;
    this._prevJitter = [0, 0];
    this._hasPrevHistory = false;
    this._hasUpscaleHistory = false;
    this._upscaleFrameIdx = 0;
    this._hasPrevRestir = false;
    this._sharcReady = false;
    this._svgfDecoupled?.resetHistory?.();
  }

  _pushFrameErrorScopes() {
    if (typeof this.device?.pushErrorScope !== 'function') return [];
    const pushed = [];
    for (const filter of ['internal', 'out-of-memory', 'validation']) {
      try {
        this.device.pushErrorScope(filter);
        pushed.push(filter);
      } catch (_) {
        break;
      }
    }
    return pushed;
  }

  async _popAndCollectFrameErrors(pushed) {
    const errors = [];
    if (Array.isArray(pushed) && pushed.length > 0 && typeof this.device?.popErrorScope === 'function') {
      const popPromises = [];
      for (let i = pushed.length - 1; i >= 0; i--) {
        const filter = pushed[i];
        popPromises.push(
          Promise.resolve(this.device.popErrorScope()).then((err) => ({ filter, err }))
        );
      }
      const settled = await Promise.allSettled(popPromises);
      for (const s of settled) {
        if (s.status === 'fulfilled' && s.value?.err) {
          const message = String(s.value.err?.message || s.value.err || `WebGPU ${s.value.filter} error`);
          errors.push({ kind: s.value.filter, message });
        }
      }
    }
    if (Array.isArray(this._frameUncapturedErrors)) {
      for (const u of this._frameUncapturedErrors) {
        if (u?.message && !errors.some((e) => e.message === u.message)) {
          errors.push(u);
        }
      }
    }
    return errors;
  }

  /**
   * Renders one frame on GPU (Wavefront Cycles X default with automatic tiling, or Megakernel ->
   * SVGF Temporal + Variance-Guided Separable À-Trous -> Blender 4.5 AgX/Neutral/ACES Blit).
   * Returns `{ canvas, width, height, refitted, integrator }` ready for Zero-Copy `VideoFrame(canvas)`.
   */
  async renderFrame(packed, opts = {}) {
    if (this._deviceLost || !this.device) {
      throw new WebGPUDeviceLostError(this._deviceLostReason || 'WebGPU device is not active');
    }
    this._lastUncapturedError = '';
    this._frameUncapturedErrors = [];
    const pushedScopes = this._pushFrameErrorScopes();
    try {
      return await this._renderFrameScoped(packed, opts, pushedScopes);
    } finally {
      if (pushedScopes.length > 0) {
        await this._popAndCollectFrameErrors(pushedScopes).catch(() => {});
        pushedScopes.length = 0;
      }
    }
  }

  async _renderFrameScoped(packed, opts = {}, pushedScopes = []) {
    const {
      width,
      height,
      samples = 16,
      maxBounces: maxBouncesOpt = 5,
      denoise = true,
      denoisePasses = 4,
      temporal = true,
      adaptiveThreshold = 0.025,
      exposure = 1.0,
      tonemap = 'agx',
      tonemapLook = 'base',
      seed = 1,
      clamp = 200.0,
      samplesPerChunk = DEFAULT_SAMPLES_PER_CHUNK,
      integrator: integratorOpt = 'wavefront',
      restirDi = 'auto',
      restirCandidates = 6,
      restirSpatialPasses = 2,
      restirSpatialNeighbors = 5,
      restirSpatialRadius = 20,
      sharcGi = undefined,
      restirGi = 'auto',
      upscale = 'off',
      renderScale = null,
      upscaleSharpness = 0.35,
      _waveCapOverride = 0,
      signal = null,
      onChunkProgress = null,
      onPreview = null,
    } = opts;
    const maxBounces = Math.max(1, Number.isFinite(Number(maxBouncesOpt)) ? Math.round(Number(maxBouncesOpt)) : 1);

    if (signal?.aborted) throw new DOMException('Render cancelled', 'AbortError');
    const upCfg = resolveUpscaleConfig({
      width,
      height,
      renderScale,
      upscale,
      upscaleSharpness,
      gpuTier: this.gpuInfo?.tier || '',
    });
    const rw = upCfg.renderWidth;
    const rh = upCfg.renderHeight;
    const dw = upCfg.displayWidth;
    const dh = upCfg.displayHeight;
    assertSafePathTraceSize(this.gpuInfo, rw, rh);
    this._ensureOutput(rw, rh, dw, dh, upCfg.active);
    if (upCfg.active) {
      await this._ensureUpscalerPipelines();
    }
    const cam = packed.camera;
    const useJitter = Boolean(upCfg.active && temporal);
    const [jx, jy] = useJitter ? halton2D(this._upscaleFrameIdx) : [0, 0];
    const traceCam = useJitter ? applyCameraSubpixelJitter(cam, rw, rh, jx, jy) : cam;
    const shutterVal = Math.max(0, Math.min(1, Number(cam?.[15]) || 0));
    const { refitted } = this.uploadScene(packed, shutterVal);
    if (this._lastUploadRecord && this._lastUploadRecord.packed === packed) {
      this._lastUploadRecord.consumed = true;
    }

    let sceneHasSss = false;
    if (maxBounces >= 2 && packed.mats?.length >= 56) {
      for (let mi = 29; mi < packed.mats.length; mi += 56) {
        if (packed.mats[mi] > 0) {
          sceneHasSss = true;
          break;
        }
      }
    }
    const sceneHasVolume = Boolean(packed.volume && Number(packed.volume.density) > 0);
    if (!this._wfPipelines) {
      throw new Error('WebGPUPathTracer: Wavefront compute pipelines are not initialized.');
    }
    if (integratorOpt != null && integratorOpt !== 'wavefront' && integratorOpt !== 'auto') {
      throw new Error(`WebGPUPathTracer: unsupported integrator '${integratorOpt}' (use 'wavefront' with restirDi/sharcGi flags; legacy 'megakernel' alias removed).`);
    }
    const integrator = 'wavefront';
    this._lastIntegrator = integrator;
    const wfSssPipe = sceneHasSss ? await this._ensureWfSssPipeline() : null;
    const wfVolBuilt = sceneHasVolume ? await this._ensureWfVolumePipeline() : null;
    const wfVolumePipe = wfVolBuilt?.pipeline || null;

    // Pack Trace Uniforms (288 bytes: camera, counts, chunk/restirFlags, extra, miscF2, 3 Mega-Buffer offsets)
    const uBuf = new ArrayBuffer(288);
    const f32 = new Float32Array(uBuf);
    const u32 = new Uint32Array(uBuf);
    const usePrevCam = Boolean(temporal && this._prevCam);
    const prev = usePrevCam ? this._prevCam : traceCam;
    const ep = packed.env.params;
    const toneMode = encodeTonemapMode(tonemap, tonemapLook);

    // 0..3: camOrigin+aperture, camFwd+focus, camRight+ortho, camUp+shutter
    f32.set([traceCam[0], traceCam[1], traceCam[2], traceCam[12]], 0);
    f32.set([traceCam[3], traceCam[4], traceCam[5], traceCam[13]], 4);
    f32.set([traceCam[6], traceCam[7], traceCam[8], traceCam[14]], 8);
    f32.set([traceCam[9], traceCam[10], traceCam[11], traceCam[15]], 12);
    // 4..7: prevCam + adaptiveThreshold + bgMode
    f32.set([prev[0], prev[1], prev[2], usePrevCam ? 1 : 0], 16);
    f32.set([prev[3], prev[4], prev[5], exposure], 20);
    f32.set([prev[6], prev[7], prev[8], adaptiveThreshold], 24);
    f32.set([prev[9], prev[10], prev[11], ep[11]], 28);
    // 8..9: bgColor + envIntensity, miscF (envRot, clamp, hasEnvCdf, frameIdx)
    f32.set([ep[12], ep[13], ep[14], ep[0]], 32);
    f32.set([ep[1], clamp, this._hasEnvCdf ? 1 : 0, this._frameCounter], 36);
    // 10..11: dims & counts (u32), 13: extra, 14: miscF2, 15..17: Mega-Buffer offsets
    u32.set([rw, rh, samples, maxBounces], 40);
    u32.set([seed >>> 0, Math.floor((packed.lights?.length || 0) / 16), packed.env?.w || 0, packed.env?.h || 0], 44);
    u32.set([this._emissiveCount, this._gpuNodeCount, this._hasPrevTris ? 1 : 0, this._gpuTriCount], 52);
    const tlasMode = this._sceneEmpty ? -1 : (this._hasTlas ? 1 : 0);
    const pxFilterScale = useJitter ? Math.max(0.25, Math.min(1.0, rw / dw)) : 1.0;
    f32.set([this._sceneEps || 1e-5, tlasMode, this._instPerRow || 1, pxFilterScale], 56);
    u32.set(this._megaAccelOff, 60);
    u32.set(this._megaAttrOff, 64);
    u32.set(this._megaLightOff, 68);

    const wx = Math.ceil(rw / 8);
    const wy = Math.ceil(rh / 8);
    const nPix = rw * rh;

    let wfBindGroups = null;
    let wfVolumeBG = null;
    let restirBindGroups = null;
    let sharcBindGroups = null;
    let wfWaveCap = 0;
    let wfStepAlign = 256;
    let restirParamAlign = 256;
    let sharcAlign = 256;
    let sharcUniformOffset = 0;
    const numAnalyticLights = Math.floor((packed.lights?.length || 0) / 16);
    const hasAnalyticLights = numAnalyticLights > 0;
    const hasEmissiveLights = this._emissiveCount > 0;
    const hasHdriLights = Boolean(this._hasEnvCdf && (ep?.[0] || 0) > 0);
    const rawMaxSbb = this.device?.limits?.maxStorageBufferBindingSize || (128 * 1024 * 1024);
    const rawMaxBuf = this.device?.limits?.maxBufferSize || rawMaxSbb;
    const maxSbb = Math.min(rawMaxSbb, rawMaxBuf);
    const maxWgDim = Math.max(
      1,
      Math.floor(
        Number(this.device?.limits?.maxComputeWorkgroupsPerDimension) ||
          DEFAULT_GPU_MAX_COMPUTE_WORKGROUPS_PER_DIMENSION
      )
    );
    const gpuTier = this.gpuInfo?.tier || '';
    const restirDiActive = Boolean(
      this._restirPipelines &&
      shouldEnableRestirDi({
        integrator,
        restirDiOpt: restirDi,
        numAnalytic: numAnalyticLights,
        numEmissive: this._emissiveCount,
      })
    );
    const sharcActive = Boolean(
      !sceneHasVolume &&
      this._sharcPipelines &&
      shouldEnableSharcGi({
        integrator,
        sharcGiOpt: sharcGi,
        restirGiOpt: restirGi,
        maxBounces,
        volumeDensity: sceneHasVolume ? 1 : 0,
      })
    );

    const useDenoise = Boolean(denoise);
    // The binding limit is not a time budget. On shared-memory GPUs bound
    // each submit independently of output resolution and sample count.
    const largeSharedFrame = gpuTier !== 'discrete' && nPix > 2 ** 21;
    const waveLimit = _waveCapOverride || (largeSharedFrame ? 32768 : 0);
    wfWaveCap = computeWaveTileCap(nPix, maxSbb, waveLimit, maxWgDim);
    const bandBudget = largeSharedFrame ? Math.min(maxSbb, 32 * 1024 * 1024) : maxSbb;
    const svgfReserveBytes = useDenoise ? (5 * wfWaveCap * 16) : 0;
    const superPlan = restirDiActive
      ? computeRestirSuperTilePlan(nPix, rw, rh, bandBudget, svgfReserveBytes, maxWgDim)
      : { tiled: false, maxSuperCount: 1, bands: [{ superStart: 0, superCount: nPix, y0: 0, y1: rh }] };
    const svgfSlotBase = restirDiActive ? (superPlan.maxSuperCount * 8) : 0;
    const restirPrevBytesNeeded = nPix * RESTIR_PREV_BYTES_PER_PIXEL;
    const restirTemporalAllowed = Boolean(restirDiActive && temporal && !superPlan.tiled && restirPrevBytesNeeded <= maxSbb);
    this._restirTemporalDisabledByLimit = Boolean(restirDiActive && temporal && !superPlan.tiled && !restirTemporalAllowed);
    const enableTemporalRestir = Boolean(restirTemporalAllowed && this._hasPrevRestir && usePrevCam);
    const clampedRestirSpatial = Math.max(0, Math.min(2, Math.round(Number(restirSpatialPasses) || 0)));
    const clampedCandidates = Math.max(4, Math.min(8, Math.round(Number(restirCandidates) || 6)));

    const scheduler = new WavefrontScheduler({
      pixelCount: nPix,
      waveCap: wfWaveCap,
      samples,
      samplesPerChunk,
      maxBounces,
      gpuTier,
      restirDiActive,
      triCount: this._worldTriCount,
    });
    const maxBatchSppForBuf = Math.max(1, Math.min(samples, scheduler.maxSamplesPerChunk));
    wfStepAlign = this._ensureWavefrontBuffers(wfWaveCap, maxBatchSppForBuf, maxBounces);
    if (restirDiActive) {
      restirParamAlign = this._ensureRestirBuffers(
        superPlan.maxSuperCount,
        nPix,
        wfWaveCap,
        clampedRestirSpatial,
        restirTemporalAllowed,
        svgfReserveBytes
      );
      if (!restirTemporalAllowed) {
        this._destroyBuffer('restirPrev');
      }
      restirBindGroups = this._createRestirBindGroups();
    } else {
      this._destroyBuffer('restirPrev');
      if (useDenoise) {
        const rwUsage = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST;
        this._ensureBuffer('restirDiBuf', Math.max(128, svgfReserveBytes), rwUsage);
      } else {
        this._destroyBuffer('restirDiBuf');
      }
    }
    if (sharcActive) {
      sharcAlign = this._ensureSharcBuffers(SHARC_DEFAULT_CAPACITY);
      sharcBindGroups = this._createSharcBindGroups();
    }
    const writeGbufTex = Boolean(useDenoise || upCfg.active);
    let aovTextures = null;
    if (this._svgfDecoupled) {
      if (useDenoise) {
        aovTextures = this._svgfDecoupled.ensureTextures(rw, rh);
      } else if (upCfg.active) {
        aovTextures = this._svgfDecoupled.ensureGbufTextures(rw, rh);
      } else {
        this._svgfDecoupled.releaseAllTextures();
      }
    }
    this._updatePeakGpuBytes();
    wfBindGroups = this._createWavefrontBindGroups(aovTextures, restirDiActive || useDenoise);
    if (wfVolBuilt) {
      this.device.queue.writeBuffer(this._buffers.volumeUniform, 0, packVolumeUniforms(packed.volume));
      wfVolumeBG = this.device.createBindGroup({
        layout: wfVolBuilt.volumeBGL,
        entries: [
          { binding: 0, resource: { buffer: this._buffers.uniform } },
          { binding: 1, resource: { buffer: this._buffers.accelMega } },
          { binding: 2, resource: { buffer: this._buffers.lightTreeMega } },
          { binding: 3, resource: { buffer: this._buffers.wfPool } },
          { binding: 4, resource: { buffer: this._buffers.wfRayQueue } },
          { binding: 5, resource: { buffer: this._buffers.wfCtrl } },
          { binding: 6, resource: { buffer: this._buffers.volumeUniform } },
          { binding: 7, resource: this._textures.env.createView() },
        ],
      });
    }

    // A separate fence for each tile bounds outstanding work on shared GPUs.
    const submitAndTime = async (enc) => {
      if (signal?.aborted) throw new DOMException('Render cancelled', 'AbortError');
      if (this._deviceLost) {
        throw new WebGPUDeviceLostError(this._deviceLostReason || 'WebGPU device lost mid-frame');
      }
      const start = performance.now();
      this.device.queue.submit([enc.finish()]);
      await this.device.queue.onSubmittedWorkDone();
      return Math.max(0, performance.now() - start);
    };

    const hasLightBvh = Boolean(this._buffers?.lightTreeMega);
    if (sharcActive) {
      const sharcWarmup = !this._sharcReady || !temporal;
      const voxelParams = computeSharcVoxelParams({
        sceneBounds: this._sceneBounds,
        width: rw,
        height: rh,
        maxBounces,
      });
      u32.set([0, 1, hasLightBvh ? 4 : 0, 0], 48);
      this.device.queue.writeBuffer(this._buffers.uniform, 0, uBuf);
      const baseFrameSeq = temporal ? this._sharcFrameIdx : (seed >>> 0);
      if (sharcWarmup) {
        const totalWarm = Math.min(SHARC_MAX_WARMUP_PASSES, Math.max(1, voxelParams.warmupPasses | 0));
        for (let wp = 0; wp < totalWarm; wp += 1) {
          const sharcEnc = this.device.createCommandEncoder();
          if (wp === 0) encodeSharcClear(sharcEnc, this._buffers);
          sharcUniformOffset = encodeSharcUpdateAndResolve({
            device: this.device,
            enc: sharcEnc,
            pipelines: this._sharcPipelines,
            bindGroups: sharcBindGroups,
            sharcUniformBuf: this._buffers.sharcUniform,
            sharcAlign,
            width: rw,
            height: rh,
            camOrigin: traceCam,
            voxelParams,
            capacity: SHARC_DEFAULT_CAPACITY,
            frameIdx: (baseFrameSeq + wp) >>> 0,
            isWarmup: true,
            passCountOverride: 1,
            hasResolvedHistory: wp > 0,
          });
          const dtW = await submitAndTime(sharcEnc);
          scheduler._recordCommon(dtW);
        }
        if (temporal) {
          this._sharcFrameIdx = (this._sharcFrameIdx + totalWarm) >>> 0;
        }
      } else {
        const sharcEnc = this.device.createCommandEncoder();
        sharcUniformOffset = encodeSharcUpdateAndResolve({
          device: this.device,
          enc: sharcEnc,
          pipelines: this._sharcPipelines,
          bindGroups: sharcBindGroups,
          sharcUniformBuf: this._buffers.sharcUniform,
          sharcAlign,
          width: rw,
          height: rh,
          camOrigin: traceCam,
          voxelParams,
          capacity: SHARC_DEFAULT_CAPACITY,
          frameIdx: baseFrameSeq,
          isWarmup: false,
          hasResolvedHistory: true,
        });
        const dtSharc = await submitAndTime(sharcEnc);
        scheduler._recordCommon(dtSharc);
        if (temporal) {
          this._sharcFrameIdx = (this._sharcFrameIdx + 1) >>> 0;
        }
      }
      this._sharcReady = Boolean(temporal);
    }

    const previewEvery = Math.max(1, Number(samplesPerChunk) || 8);
    let samplesDone = 0;
    const progressEvery = largeSharedFrame && restirDiActive ? 1 : previewEvery;
    let nextChunkAt = progressEvery;
    // Show the first expensive frame early, then resume normal preview cadence.
    // Never encode a UHD PNG on every sample just to update the progress bar.
    let nextPreviewAt = largeSharedFrame ? 1 : previewEvery;
    let chunkIndex = 0;
    const estTotalChunks = Math.max(1, Math.ceil(samples / progressEvery));

    while (samplesDone < samples) {
      if (signal?.aborted) throw new DOMException('Render cancelled', 'AbortError');
      if (this._deviceLost) {
        throw new WebGPUDeviceLostError(this._deviceLostReason || 'WebGPU device lost mid-frame');
      }

      const rem = samples - samplesDone;
      const reqBatch = restirDiActive
        ? 1
        : Math.max(1, Math.min(rem, scheduler.nextSampleBatchCount(rem), typeof onPreview === 'function' ? previewEvery : rem));
      const sStart = samplesDone;
      const sEnd = sStart + reqBatch;
      const isFirstBatch = sStart === 0;
      const isLastBatch = sEnd >= samples;
      const flags = (isFirstBatch ? 1 : 0) | (isLastBatch ? 2 : 0) | (hasLightBvh ? 4 : 0);

      if (restirDiActive) {
        const s = sStart;
        const enableTemporalSample = Boolean(enableTemporalRestir && s === 0);
        const sampleFinalBank = ((enableTemporalSample ? 1 : 0) + clampedRestirSpatial) & 1;
        const sampleDirectBank = sampleFinalBank ^ 1;
        const sampleRestirFlags = 1 | (sampleDirectBank << 1) | (clampedCandidates << 8);
        u32.set([sStart, sEnd, flags, sampleRestirFlags], 48);
        this.device.queue.writeBuffer(this._buffers.uniform, 0, uBuf);

        const activeBands = superPlan.bands;

        for (let bi = 0; bi < activeBands.length; bi++) {
          const band = activeBands[bi];
          const bEnd = band.superStart + band.superCount;

          // Pass A: Wavefront primary + bounce rays over tiles in [band.superStart, bEnd)
          for (let tileStart = band.superStart; tileStart < bEnd; tileStart += wfWaveCap) {
            const tileCount = Math.min(wfWaveCap, bEnd - tileStart);
            const tileEnc = this.device.createCommandEncoder();
            encodeWavefrontTileChunk({
              device: this.device,
              enc: tileEnc,
              pipelines: this._wfPipelines,
              bindGroups: wfBindGroups,
              wfIndirectBuf: this._buffers.wfIndirect,
              stepUniformBuf: this._buffers.wfStep,
              stepAlign: wfStepAlign,
              tileStart,
              tileCount,
              superStart: band.superStart,
              superCount: band.superCount,
              preAccum: true,
              waveCap: wfWaveCap,
              sampleStart: s,
              sampleEnd: s + 1,
              maxBounces,
              isFirstChunk: isFirstBatch,
              isLastChunk: isLastBatch,
              hasAnalytic: hasAnalyticLights,
              hasEmissive: hasEmissiveLights,
              hasHdri: hasHdriLights,
              hasSss: sceneHasSss,
              sssWalkPipe: wfSssPipe,
              hasVolume: sceneHasVolume,
              volPipe: wfVolumePipe,
              volBG: wfVolumeBG,
              sharcQueryPipe: sharcActive ? this._sharcPipelines.query : null,
              sharcQueryBG: sharcActive ? sharcBindGroups.queryBG : null,
              sharcUniformBG: sharcActive ? sharcBindGroups.sharcUniformBG : null,
              sharcUniformOffset,
              decoupledSvgf: useDenoise,
              writeGbufTex,
              svgfSlotBase,
            });
            scheduler.recordTileBatch(1, await submitAndTime(tileEnc));
          }

          // Pass B: Tiled WF-ReSTIR DI temporal -> spatial -> shade -> unified 1D wfShadow
          const restirEnc = this.device.createCommandEncoder();
          const resDi = encodeRestirDiSample({
            device: this.device,
            enc: restirEnc,
            pipelines: this._restirPipelines,
            bindGroups: restirBindGroups,
            paramUniformBuf: this._buffers.restirParam,
            paramAlign: restirParamAlign,
            width: rw,
            height: rh,
            superStart: band.superStart,
            superCount: band.superCount,
            waveCap: wfWaveCap,
            sampleIdx: s,
            isFirstSample: isFirstBatch,
            enableTemporal: enableTemporalSample,
            savePrev: Boolean(temporal && !superPlan.tiled && isLastBatch),
            prevCam: prev,
            hasAnalytic: hasAnalyticLights,
            hasEmissive: hasEmissiveLights,
            candidates: clampedCandidates,
            spatialPasses: clampedRestirSpatial,
            spatialNeighbors: restirSpatialNeighbors,
            spatialRadius: restirSpatialRadius,
            maxBounces,
            frameSeed: (temporal ? (this._frameCounter >>> 0) : (seed >>> 0)),
            wfPipelines: this._wfPipelines,
            wfBindGroups,
            wfIndirectBuf: this._buffers.wfIndirect,
            wfStepUniformBuf: this._buffers.wfStep,
            wfStepAlign,
            decoupledSvgf: useDenoise,
            svgfSlotBase,
          });
          const bandDirectBank = resDi.directBank;
          const dtB = await submitAndTime(restirEnc);
          scheduler._recordCommon(dtB);

          // Pass C: Combine denoiseA (indirect) + restirDiBuf[directBank] & normalize
          const postEnc = this.device.createCommandEncoder();
          encodeWavefrontPostAccum({
            device: this.device,
            enc: postEnc,
            accumPipe: this._wfPipelines.accum,
            accumBG: wfBindGroups.accumBGs ? wfBindGroups.accumBGs[1] : wfBindGroups.accumBG,
            wfStepBG: wfBindGroups.wfStepBG,
            stepUniformBuf: this._buffers.wfStep,
            stepAlign: wfStepAlign,
            waveCap: wfWaveCap,
            sampleIdx: s,
            isFinalSample: isLastBatch,
            superStart: band.superStart,
            superCount: band.superCount,
            directBank: bandDirectBank,
            decoupledSvgf: useDenoise,
            svgfSlotBase,
          });
          const dtC = await submitAndTime(postEnc);
          scheduler._recordCommon(dtC);
        }
      } else {
        // Plain Wavefront (+ optional SHaRC GI) with dynamic <150 ms sample batching & tile slicing
        u32.set([sStart, sEnd, flags, 0], 48);
        this.device.queue.writeBuffer(this._buffers.uniform, 0, uBuf);
        for (let tileStart = 0; tileStart < nPix; tileStart += wfWaveCap) {
          const tileCount = Math.min(wfWaveCap, nPix - tileStart);
          const tileEnc = this.device.createCommandEncoder();
          encodeWavefrontTileChunk({
            device: this.device,
            enc: tileEnc,
            pipelines: this._wfPipelines,
            bindGroups: wfBindGroups,
            wfIndirectBuf: this._buffers.wfIndirect,
            stepUniformBuf: this._buffers.wfStep,
            stepAlign: wfStepAlign,
            tileStart,
            tileCount,
            superStart: 0,
            superCount: nPix,
            preAccum: false,
            waveCap: wfWaveCap,
            sampleStart: sStart,
            sampleEnd: sEnd,
            maxBounces,
            isFirstChunk: isFirstBatch,
            isLastChunk: isLastBatch,
            hasAnalytic: hasAnalyticLights,
            hasEmissive: hasEmissiveLights,
            hasHdri: hasHdriLights,
            hasSss: sceneHasSss,
            sssWalkPipe: wfSssPipe,
            hasVolume: sceneHasVolume,
            volPipe: wfVolumePipe,
            volBG: wfVolumeBG,
            sharcQueryPipe: sharcActive ? this._sharcPipelines.query : null,
            sharcQueryBG: sharcActive ? sharcBindGroups.queryBG : null,
            sharcUniformBG: sharcActive ? sharcBindGroups.sharcUniformBG : null,
            sharcUniformOffset,
            decoupledSvgf: useDenoise,
            writeGbufTex,
            svgfSlotBase,
          });
          const dt = await submitAndTime(tileEnc);
          if (scheduler.totalTiles <= 1) {
            scheduler.recordSampleBatch(reqBatch, dt);
          } else {
            scheduler.recordTileBatch(1, dt);
            scheduler.samplesPerBatch = Math.max(1, scheduler.tilesPerSubmit === 1 && dt >= scheduler.targetSubmitMs ? 1 : scheduler.samplesPerBatch);
          }
        }
      }

      samplesDone = sEnd;

      if (typeof onChunkProgress === 'function' && (samplesDone >= nextChunkAt || samplesDone >= samples)) {
        chunkIndex += 1;
        while (nextChunkAt <= samplesDone) nextChunkAt += progressEvery;
        try {
          onChunkProgress({ samplesDone, samplesTarget: samples, chunkIndex, chunkCount: estTotalChunks });
        } catch (_) {}
      }
      if (typeof onPreview === 'function' && samplesDone < samples && samplesDone >= nextPreviewAt) {
        nextPreviewAt = (Math.floor(samplesDone / previewEvery) + 1) * previewEvery;
        const previewU = new ArrayBuffer(32);
        new Uint32Array(previewU, 0, 4).set([rw, rh, toneMode, 1]);
        new Float32Array(previewU, 16, 4).set([exposure, upCfg.active ? dw : 0, upCfg.active ? dh : 0, 0]);
        this.device.queue.writeBuffer(this._buffers.blitUniform, 0, previewU);
        const pBlitBG = this.device.createBindGroup({
          layout: this._blitPipeline.getBindGroupLayout(0),
          entries: [
            { binding: 0, resource: { buffer: this._buffers.blitUniform } },
            { binding: 1, resource: { buffer: this._buffers.accum } },
            { binding: 2, resource: { buffer: this._buffers.stateBuf } },
          ],
        });
        const pEnc = this.device.createCommandEncoder();
        const pPass = pEnc.beginRenderPass({
          colorAttachments: [{
            view: this.ctx.getCurrentTexture().createView(),
            clearValue: { r: 0, g: 0, b: 0, a: 0 },
            loadOp: 'clear',
            storeOp: 'store',
          }],
        });
        pPass.setPipeline(this._blitPipeline);
        pPass.setBindGroup(0, pBlitBG);
        pPass.draw(3);
        pPass.end();
        this.device.queue.submit([pEnc.finish()]);
        await this.device.queue.onSubmittedWorkDone();
        try {
          onPreview({ canvas: this.canvas, samplesDone, samplesTarget: samples });
        } catch (_) {}
      }
    }

    if (signal?.aborted) throw new DOMException('Render cancelled', 'AbortError');
    if (this._deviceLost) {
      throw new WebGPUDeviceLostError(this._deviceLostReason || 'WebGPU device lost before denoise');
    }

    const enc = this.device.createCommandEncoder();
    let finalBuf = this._buffers.accum;
    const finalGbufIndex = samples & 1;

    if (useDenoise && this._svgfDecoupled && this._texToBufPipeline && this._texToBufBgl) {
      const finalAovIndex = restirDiActive ? 0 : (samples & 1);
      const outFinalTex = this._svgfDecoupled.dispatch(enc, {
        width: rw,
        height: rh,
        aovIndex: finalAovIndex,
        gbufIndex: finalGbufIndex,
        curCam: traceCam,
        prevCam: prev,
        hasPrev: this._hasPrevHistory,
        temporal,
        hasVolume: sceneHasVolume,
        denoisePasses,
        deferGbufCopy: Boolean(upCfg.active),
      });
      this.device.queue.writeBuffer(this._buffers.texToBufUniform, 0, new Uint32Array([rw, rh, 0, 0]));
      const ttbBG = this.device.createBindGroup({
        layout: this._texToBufBgl,
        entries: [
          { binding: 0, resource: { buffer: this._buffers.texToBufUniform } },
          { binding: 1, resource: outFinalTex.createView() },
          { binding: 2, resource: { buffer: this._buffers.denoiseA } },
        ],
      });
      const ttbPass = enc.beginComputePass();
      ttbPass.setPipeline(this._texToBufPipeline);
      ttbPass.setBindGroup(0, ttbBG);
      ttbPass.dispatchWorkgroups(wx, wy);
      ttbPass.end();
      finalBuf = this._buffers.denoiseA;
    }

    // 4. Phase 3B Upscaler (EASU + Temporal Reprojection + YCoCg Clip) -> RCAS + OCIO Blit, or direct Native Blit
    const texView = this.ctx.getCurrentTexture().createView();
    if (upCfg.active) {
      const hasUpHist = Boolean(temporal && this._hasUpscaleHistory && this._prevUnjitteredCam);
      const prevUnj = hasUpHist ? this._prevUnjitteredCam : cam;
      const prLen2 = prevUnj[6] * prevUnj[6] + prevUnj[7] * prevUnj[7] + prevUnj[8] * prevUnj[8];
      const puLen2 = prevUnj[9] * prevUnj[9] + prevUnj[10] * prevUnj[10] + prevUnj[11] * prevUnj[11];
      const pfLen2 = prevUnj[3] * prevUnj[3] + prevUnj[4] * prevUnj[4] + prevUnj[5] * prevUnj[5];
      const prevJx = this._prevJitter?.[0] || 0;
      const prevJy = this._prevJitter?.[1] || 0;

      const upU = new ArrayBuffer(176);
      const upU32 = new Uint32Array(upU);
      const upF32 = new Float32Array(upU);
      upU32.set([rw, rh, dw, dh], 0);
      upU32.set([hasUpHist ? 1 : 0, temporal ? 1 : 0, cam[14] > 0.5 ? 1 : 0, this._upscaleFrameIdx >>> 0], 4);
      upF32.set([jx, jy, prevJx, prevJy], 8);
      upF32.set([cam[0], cam[1], cam[2], 0], 12);
      upF32.set([cam[3], cam[4], cam[5], 0], 16);
      upF32.set([cam[6], cam[7], cam[8], 0], 20);
      upF32.set([cam[9], cam[10], cam[11], 0], 24);
      upF32.set([prevUnj[0], prevUnj[1], prevUnj[2], prevUnj[14]], 28);
      upF32.set([prevUnj[3], prevUnj[4], prevUnj[5], prLen2], 32);
      upF32.set([prevUnj[6], prevUnj[7], prevUnj[8], puLen2], 36);
      upF32.set([prevUnj[9], prevUnj[10], prevUnj[11], pfLen2], 40);
      this.device.queue.writeBuffer(this._buffers.upscaleUniform, 0, upU);

      const svgfViews = this._svgfDecoupled?._views;
      const upBG = this.device.createBindGroup({
        layout: this._upscalePipeline.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: this._buffers.upscaleUniform } },
          { binding: 1, resource: { buffer: finalBuf } },
          { binding: 2, resource: svgfViews.curGbuf0[finalGbufIndex] },
          { binding: 3, resource: svgfViews.curGbuf1[finalGbufIndex] },
          { binding: 4, resource: svgfViews.curGbuf2[finalGbufIndex] },
          { binding: 5, resource: svgfViews.prevGbuf1 },
          { binding: 6, resource: svgfViews.prevGbuf2 },
          { binding: 7, resource: svgfViews.curMotion[finalGbufIndex] },
          { binding: 8, resource: this._textures.upscalePrev.createView() },
          { binding: 9, resource: this._clampSampler },
          { binding: 10, resource: this._textures.upscaleCur.createView() },
        ],
      });
      const upPass = enc.beginComputePass();
      upPass.setPipeline(this._upscalePipeline);
      upPass.setBindGroup(0, upBG);
      upPass.dispatchWorkgroups(Math.ceil(dw / 8), Math.ceil(dh / 8));
      upPass.end();

      // Copy G-buffers -> prevGbuf AFTER upscaler finishes reading frame t-1 prevGbuf
      if (this._svgfDecoupled) {
        this._svgfDecoupled.copyGbufToPrev(enc, finalGbufIndex);
        this._svgfDecoupled._hasValidPrevGbuf = true;
      }
      if (temporal) {
        enc.copyTextureToTexture(
          { texture: this._textures.upscaleCur },
          { texture: this._textures.upscalePrev },
          { width: dw, height: dh, depthOrArrayLayers: 1 }
        );
      }

      const upBlitU = new ArrayBuffer(32);
      new Uint32Array(upBlitU, 0, 4).set([dw, dh, toneMode, 0]);
      new Float32Array(upBlitU, 16, 4).set([exposure, upCfg.sharpness, 0, 0]);
      this.device.queue.writeBuffer(this._buffers.blitUniform, 0, upBlitU);

      const upBlitBG = this.device.createBindGroup({
        layout: this._upscaleBlitPipeline.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: this._buffers.blitUniform } },
          { binding: 1, resource: this._textures.upscaleCur.createView() },
        ],
      });
      const renderPass = enc.beginRenderPass({
        colorAttachments: [{
          view: texView,
          clearValue: { r: 0, g: 0, b: 0, a: 0 },
          loadOp: 'clear',
          storeOp: 'store',
        }],
      });
      renderPass.setPipeline(this._upscaleBlitPipeline);
      renderPass.setBindGroup(0, upBlitBG);
      renderPass.draw(3);
      renderPass.end();
    } else {
      const blitU = new ArrayBuffer(32);
      new Uint32Array(blitU, 0, 4).set([dw, dh, toneMode, 0]);
      new Float32Array(blitU, 16, 4).set([exposure, 0, 0, 0]);
      this.device.queue.writeBuffer(this._buffers.blitUniform, 0, blitU);

      const blitBG = this.device.createBindGroup({
        layout: this._blitPipeline.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: this._buffers.blitUniform } },
          { binding: 1, resource: { buffer: finalBuf } },
          { binding: 2, resource: { buffer: this._buffers.stateBuf } },
        ],
      });

      const renderPass = enc.beginRenderPass({
        colorAttachments: [{
          view: texView,
          clearValue: { r: 0, g: 0, b: 0, a: 0 },
          loadOp: 'clear',
          storeOp: 'store',
        }],
      });
      renderPass.setPipeline(this._blitPipeline);
      renderPass.setBindGroup(0, blitBG);
      renderPass.draw(3);
      renderPass.end();
    }

    this.device.queue.submit([enc.finish()]);
    await this.device.queue.onSubmittedWorkDone();

    const frameGpuErrors = await this._popAndCollectFrameErrors(pushedScopes);
    pushedScopes.length = 0;
    if (this._deviceLost) {
      this._invalidateTemporalHistory();
      throw new WebGPUDeviceLostError(this._deviceLostReason || 'WebGPU device lost after submit');
    }
    if (frameGpuErrors.length > 0) {
      this._invalidateTemporalHistory();
      const firstErr = frameGpuErrors[0];
      if (!this._lastUncapturedError) this._lastUncapturedError = firstErr.message;
      throw new WebGPURenderError(firstErr.message, {
        kind: firstErr.kind || 'validation',
        stage: 'renderFrame',
        errors: frameGpuErrors,
      });
    }

    if (temporal) {
      this._prevCam = new Float32Array(traceCam);
      this._prevUnjitteredCam = new Float32Array(cam);
      this._prevJitter = [jx, jy];
      this._hasPrevHistory = true;
      this._hasUpscaleHistory = upCfg.active;
      this._upscaleFrameIdx = upCfg.active ? ((this._upscaleFrameIdx + 1) >>> 0) : 0;
      this._hasPrevRestir = Boolean(restirTemporalAllowed);
    } else {
      this._invalidateTemporalHistory();
    }
    this._frameCounter += 1;
    this._lastGbufIndex = finalGbufIndex;
    this._lastSchedulerStats = scheduler.getStats();

    return {
      canvas: this.canvas,
      width: dw,
      height: dh,
      renderWidth: rw,
      renderHeight: rh,
      upscaled: upCfg.active,
      renderScale: rw / dw,
      refitted,
      integrator,
      restirDi: restirDiActive,
      restirGi: sharcActive,
      sharcGi: sharcActive,
      schedulerStats: this._lastSchedulerStats,
    };
  }

  /**
   * Diagnostic float-buffer readback BEFORE uint8 quantization/tonemapping.
   * Scans up to `maxVec4Count` vec4<f32> entries for NaN/Inf/luminance range and
   * destroys the temporary MAP_READ staging buffer immediately in `finally`.
   */
  async inspectFloatBuffer(bufKey = 'accum', maxVec4Count = 4096) {
    const src = this._buffers?.[bufKey];
    if (!this.device || !src) return null;
    const totalVec4 = Math.floor((src.size || 0) / 16);
    const vec4Count = Math.max(1, Math.min(totalVec4, Math.floor(maxVec4Count || 4096)));
    const copyBytes = vec4Count * 16;
    const staging = this.device.createBuffer({
      size: copyBytes,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
    });
    try {
      const enc = this.device.createCommandEncoder();
      enc.copyBufferToBuffer(src, 0, staging, 0, copyBytes);
      this.device.queue.submit([enc.finish()]);
      await this.device.queue.onSubmittedWorkDone();
      await staging.mapAsync(GPUMapMode.READ);
      const f32 = new Float32Array(staging.getMappedRange(0, copyBytes));
      let nanCount = 0;
      let infCount = 0;
      let finiteCount = 0;
      let minLum = Infinity;
      let maxLum = -Infinity;
      let sumLum = 0;
      for (let i = 0; i < f32.length; i += 4) {
        const r = f32[i], g = f32[i + 1], b = f32[i + 2];
        if (Number.isNaN(r) || Number.isNaN(g) || Number.isNaN(b)) {
          nanCount++;
        } else if (!Number.isFinite(r) || !Number.isFinite(g) || !Number.isFinite(b)) {
          infCount++;
        } else {
          finiteCount++;
          const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
          if (lum < minLum) minLum = lum;
          if (lum > maxLum) maxLum = lum;
          sumLum += lum;
        }
      }
      staging.unmap();
      return {
        bufKey,
        vec4Count,
        nanCount,
        infCount,
        finiteCount,
        minLum: finiteCount ? minLum : 0,
        maxLum: finiteCount ? maxLum : 0,
        meanLum: finiteCount ? (sumLum / finiteCount) : 0,
      };
    } finally {
      try { staging.destroy(); } catch (_) {}
    }
  }

  /**
   * Diagnostic float16 readback of `curMotionTex` for runtime SVGF motion vector verification.
   */
  async inspectSvgfMotion(gbufIndex = this._lastGbufIndex ?? 0) {
    const tex = this._svgfDecoupled?._tex?.curMotionTex?.[gbufIndex & 1];
    const w = this._renderWidth | 0;
    const h = this._renderHeight | 0;
    if (!this.device || !tex || w <= 0 || h <= 0) return null;
    const bytesPerRow = Math.ceil((w * 8) / 256) * 256;
    const totalBytes = bytesPerRow * h;
    const staging = this.device.createBuffer({
      size: totalBytes,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
    });
    const f16 = (u) => {
      const s = (u & 0x8000) ? -1 : 1;
      const e = (u >> 10) & 0x1f;
      const f = u & 0x3ff;
      if (e === 0) return s * Math.pow(2, -14) * (f / 1024);
      if (e === 31) return f ? NaN : s * Infinity;
      return s * Math.pow(2, e - 15) * (1 + f / 1024);
    };
    try {
      const enc = this.device.createCommandEncoder();
      enc.copyTextureToBuffer({ texture: tex }, { buffer: staging, bytesPerRow }, { width: w, height: h, depthOrArrayLayers: 1 });
      this.device.queue.submit([enc.finish()]);
      await this.device.queue.onSubmittedWorkDone();
      await staging.mapAsync(GPUMapMode.READ);
      const u16 = new Uint16Array(staging.getMappedRange(0, totalBytes));
      const rowStrideU16 = bytesPerRow >> 1;
      let nonZeroCount = 0, nanCount = 0, sumDx = 0, sumDy = 0, maxMag = 0;
      for (let y = 0; y < h; y++) {
        const base = y * rowStrideU16;
        for (let x = 0; x < w; x++) {
          const dx = f16(u16[base + x * 4]);
          const dy = f16(u16[base + x * 4 + 1]);
          if (!Number.isFinite(dx) || !Number.isFinite(dy)) { nanCount++; continue; }
          const mag = Math.hypot(dx, dy);
          if (mag > 1e-4) {
            nonZeroCount++;
            sumDx += dx;
            sumDy += dy;
            if (mag > maxMag) maxMag = mag;
          }
        }
      }
      const cy = h >> 1, cx = w >> 1;
      const cb = cy * rowStrideU16 + cx * 4;
      const centerPixel = [f16(u16[cb]), f16(u16[cb + 1]), f16(u16[cb + 2]), f16(u16[cb + 3])];
      staging.unmap();
      return {
        width: w,
        height: h,
        nonZeroCount,
        nanCount,
        meanDx: nonZeroCount ? +(sumDx / nonZeroCount).toFixed(4) : 0,
        meanDy: nonZeroCount ? +(sumDy / nonZeroCount).toFixed(4) : 0,
        maxMag: +maxMag.toFixed(4),
        centerPixel,
      };
    } finally {
      try { staging.destroy(); } catch (_) {}
    }
  }

  dispose() {
    try { this._svgfDecoupled?.dispose?.(); } catch (_) {}
    this._svgfDecoupled = null;
    this._texToBufPipeline = null;
    this._texToBufBgl = null;
    for (const buf of Object.values(this._buffers)) {
      try { buf?.destroy?.(); } catch (_) {}
    }
    for (const tex of Object.values(this._textures)) {
      try { tex?.destroy?.(); } catch (_) {}
    }
    this._buffers = {};
    this._textures = {};
    this._bufferBytes?.clear?.();
    this._textureBytes?.clear?.();
    this._sampler = null;
    this._clampSampler = null;
    this._repeatClampSampler = null;
    this._clampRepeatSampler = null;
    try { this.device?.destroy?.(); } catch (_) {}
    this.device = null;
    this.ctx = null;
    this.canvas = null;
    this.kernel = null;
    this._prevCam = null;
    this._prevUnjitteredCam = null;
    this._prevJitter = [0, 0];
    this._hasPrevHistory = false;
    this._hasUpscaleHistory = false;
    this._upscaleFrameIdx = 0;
    this._renderWidth = 0;
    this._renderHeight = 0;
    this._upscaleActive = false;
    this._hasTlas = false;
    this._sceneEmpty = false;
    this._instPerRow = 1;
    this._blasCache?.clear?.();
    this._tlasState = null;
    this._dummyKernelLoaded = false;
    this._lastUploadRecord = null;
    this._sceneSig = null;
    this._shaderVmSig = null;
    this._hasAnyVm = false;
    this._deviceLost = false;
    this._deviceLostReason = '';
    this._lastUncapturedError = '';
    this._frameUncapturedErrors = [];
    this._upscalePipeline = null;
    this._upscaleBlitPipeline = null;
    this._upscalePipelinesPromise = null;
    this._wfPipelines = null;
    this._wfLayouts = null;
    this._wfSssPipe = null;
    this._wfSssPipePromise = null;
    this._wfVolumePipe = null;
    this._wfVolumeBGL = null;
    this._wfVolumePipePromise = null;
    try { this._mipmapUniformBuf?.destroy?.(); } catch (_) {}
    this._mipmapUniformBuf = null;
    this._mipmapPipeline = null;
    this._mipmapBgl = null;
    this._restirPipelines = null;
    this._restirLayouts = null;
    this._sharcPipelines = null;
    this._sharcLayouts = null;
    this._hasPrevRestir = false;
    this._sharcReady = false;
    this._sharcFrameIdx = 0;
    this._sceneBounds = null;
    this._restirLightSig = null;
    this._envLightHistorySig = null;
    this._geomContentSig = null;
    this._waveCap = 0;
  }
}

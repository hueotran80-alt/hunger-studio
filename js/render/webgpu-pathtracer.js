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

import { RenderKernel, loadKernelBytes, TONEMAP, AGX_LOOK, encodeTonemapMode, MAT_STRIDE, computePackedContentKey } from './rust-render-bridge.js';
import { evaluateShaderBytecodeCPU } from '../core/shader-graph.js';
import { packShaderVmTexture } from './webgpu-shader-vm.js';
import { buildBlasForMesh, buildTwoLevelSceneForGpu } from './tlas-builder.js';
import { collapseBvh2ToCwbvh } from './cwbvh-builder.js';
import { buildSceneLightBvhTexture } from './light-bvh.js';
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
  WGSL_SHADOW_TRANSMITTANCE_LEGACY_LIB,
  WGSL_PRINCIPLED_BSDF_LIB,
  WGSL_SHADOW_TERMINATOR_LIB,
  evalHenyeyGreensteinPhase,
  evalVolumeDensityAtPoint,
  packVolumeUniforms,
} from './webgpu-wgsl-core.js';
export {
  chiangSssSingleScatterAlbedo,
  evalShadowTerminatorFactor,
  evalShadowTerminatorOffset,
  evalHenyeyGreensteinPhase,
  evalVolumeDensityAtPoint,
  packVolumeUniforms,
} from './webgpu-wgsl-core.js';
export { resolveSceneVolumeParams } from './rust-scene-pack.js';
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
} from './webgpu-wavefront.js';
import {
  RESTIR_SURF_BYTES_PER_PIXEL,
  RESTIR_PREV_BYTES_PER_PIXEL,
  RESTIR_PARAM_BYTES,
  shouldEnableRestirDi,
  createRestirDiPipelines,
  encodeRestirDiSample,
} from './webgpu-restir-di.js';
import {
  RESTIR_GI_RES_BYTES_PER_PIXEL,
  RESTIR_GI_PREV_BYTES_PER_PIXEL,
  RESTIR_GI_DIRECT_BYTES_PER_PIXEL,
  RESTIR_GI_PARAM_BYTES,
  shouldEnableRestirGi,
  createRestirGiPipelines,
  encodeRestirGiSample,
} from './webgpu-restir-gi.js';
import {
  UPSCALE_PRESETS,
  resolveUpscaleConfig,
  halton1D,
  halton2D,
  applyCameraSubpixelJitter,
  createUpscalerPipelines,
} from './webgpu-upscaler.js';

export {
  computeWaveTileCap,
  MAX_WAVE_PATHS,
  UPSCALE_PRESETS,
  resolveUpscaleConfig,
  halton1D,
  halton2D,
  applyCameraSubpixelJitter,
};

const MAX_ATLAS_TEXTURES = 256;
const MAX_ATLAS_DIM = 4096;
const DEFAULT_SAMPLES_PER_CHUNK = 8;
const TARGET_GPU_BUFFER_LIMIT = 1024 * 1024 * 1024; // Request up to 1 GiB (clamped by adapter.limits) for DCI 4K G-buffers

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
 * Computes a deterministic content signature for ReSTIR DI/GI temporal validity.
 * Ignores camera-only changes while invalidating on any light, emissive, HDRI/env, geometry,
 * instance-transform, or material edit so moving blockers/lights/HDRI never leave temporal lag.
 */
export function computeRestirTemporalContentSig({
  lightsF32 = null,
  emCdfF32 = null,
  posF32 = null,
  instanceMatricesF32 = null,
  matsF32 = null,
  envParamsF32 = null,
  numLights = 0,
  emCount = 0,
  triCount = 0,
  hasTlas = false,
  sceneSig = '',
  envSig = '',
} = {}) {
  const lH = fnv1aFloat32(lightsF32);
  const eH = fnv1aFloat32(emCdfF32);
  const pH = fnv1aFloat32(posF32);
  const iH = fnv1aFloat32(instanceMatricesF32);
  const mH = fnv1aFloat32(matsF32);
  const evH = fnv1aFloat32(envParamsF32);
  return `${numLights}:${emCount}:${triCount}:${hasTlas ? 1 : 0}:${sceneSig || ''}:ES${envSig || ''}:V${evH}:L${lH}:E${eH}:P${pH}:I${iH}:M${mH}`;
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
 * Selects safe elevated WebGPU device limits clamped to the user's actual GPU adapter capabilities.
 */
export function selectRequiredGpuLimits(adapterLimits) {
  if (!adapterLimits) return {};
  const required = {};
  if (typeof adapterLimits.maxBufferSize === 'number' && adapterLimits.maxBufferSize > 256 * 1024 * 1024) {
    required.maxBufferSize = Math.min(TARGET_GPU_BUFFER_LIMIT, adapterLimits.maxBufferSize);
  }
  if (typeof adapterLimits.maxStorageBufferBindingSize === 'number' && adapterLimits.maxStorageBufferBindingSize > 128 * 1024 * 1024) {
    required.maxStorageBufferBindingSize = Math.min(TARGET_GPU_BUFFER_LIMIT, adapterLimits.maxStorageBufferBindingSize);
  }
  return required;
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

const TRACE_WGSL = /* wgsl */ `
${WGSL_CORE_STRUCTS}

@group(0) @binding(0) var<uniform> U: Uniforms;
@group(0) @binding(1) var<storage, read> bvhNodes: array<CwbvhNode>;
@group(0) @binding(2) var<storage, read> triGeom: array<TriGeom>;
@group(0) @binding(3) var<storage, read> triAttr: array<TriAttr>;
@group(0) @binding(4) var<storage, read> materials: array<vec4<f32>>;
@group(0) @binding(5) var<storage, read> lights: array<vec4<f32>>;
@group(0) @binding(6) var<storage, read_write> accumBuf: array<vec4<f32>>;
@group(0) @binding(7) var<storage, read_write> gbuf: array<vec4<f32>>;
@group(0) @binding(8) var<storage, read_write> stateBuf: array<vec4<f32>>;
@group(0) @binding(9) var<uniform> texAtlas: TexAtlasUniforms;
@group(0) @binding(10) var texArr0: texture_2d_array<f32>;
@group(0) @binding(11) var atlasSampler: sampler;
@group(0) @binding(12) var envTex: texture_2d<f32>;
@group(0) @binding(13) var envCdfTex: texture_2d<f32>;
@group(0) @binding(14) var envRowCdfTex: texture_2d<f32>;
@group(0) @binding(15) var emissiveTex: texture_2d<f32>;
@group(0) @binding(16) var prevTriTex: texture_2d<f32>;
@group(0) @binding(17) var texArr1: texture_2d_array<f32>;
@group(0) @binding(18) var texArr2: texture_2d_array<f32>;
@group(0) @binding(19) var clampSampler: sampler;
@group(0) @binding(20) var repeatClampSampler: sampler;
@group(0) @binding(21) var clampRepeatSampler: sampler;
@group(0) @binding(22) var instTex: texture_2d<f32>;

${WGSL_QMC_LIB}
${WGSL_TEX_SAMPLING_LIB}
${WGSL_ENV_EVAL_LIB}
${WGSL_ENV_CDF_LIB}
${WGSL_AABB_HELPER}
${WGSL_INST_PREV_LIB}
${WGSL_LIGHT_BVH_LIB}
${WGSL_BVH_TRAVERSAL_LIB}
${WGSL_SHADOW_TRANSMITTANCE_LEGACY_LIB}
${WGSL_PRINCIPLED_BSDF_LIB}

fn evalDirectLights(pt: vec3<f32>, ng: vec3<f32>, sh: ShadeState, v: vec3<f32>, bounce: u32, tShut: f32, q: ptr<function, QmcSampler>) -> vec3<f32> {
  var sum = vec3<f32>(0.0);
  let sceneEps = max(U.miscF2.x, 1e-5);
  let hitEps = rayOriginEps(pt, sceneEps);
  let origin = pt + ng * hitEps;
  let originBack = pt - ng * hitEps;
  let nTree = decodeOctNormalF32(encodeOctNormalF32(sh.n));
  let hasSss = sh.subsurface > 0.0;
  let minCos = select(0.0, -0.5, hasSss);
  let nl = U.counts.y;
  let hasAnalytic = nl > 0u;
  let hasHdri = U.miscF.z > 0.5 && U.bgColor.w > 0.0;
  let emCount = U.extra.x;
  let hasEmissive = emCount > 0u;

  // Cycles-style stochastic light-group selection on secondary bounces (halves shadow rays on bounce >= 1)
  var doAnalytic = hasAnalytic;
  var doHdri = hasHdri;
  var groupScale: f32 = 1.0;
  if (bounce >= 1u && hasAnalytic && hasHdri) {
    if (qmc1D(q) < 0.5) {
      doHdri = false;
    } else {
      doAnalytic = false;
    }
    groupScale = 2.0;
  }

  // 1. Analytic scene lights (Light BVH importance + Distant CDF)
  if (doAnalytic) {
    let rLight = qmc1D(q);
    let r2 = qmc2D(q);
    let ls = sampleAnalyticLightBvh(origin, nTree, hasSss, rLight);
    if (ls.valid != 0u && ls.pmf > 0.0) {
    let li = ls.idx;
    let b = li * 4u;
    let l0 = lights[b];
    let l1 = lights[b + 1u];
    let l2 = lights[b + 2u];
    let l3 = lights[b + 3u];
    let kind = u32(round(l0.x));
    let lpos = vec3<f32>(l0.y, l0.z, l0.w);
    let lcol = vec3<f32>(l1.x, l1.y, l1.z);
    let ldirRaw = vec3<f32>(l1.w, l2.x, l2.y);
    let lrad = l2.z;
    let noShadow = (kind != 3u) && (l3.w > 0.5);
    var wi = vec3<f32>(0.0);
    var dist = 1e20;
    var rad = vec3<f32>(0.0);
    var valid = false;

    if (kind == 1u) {
      let baseDir = normalize(ldirRaw);
      wi = baseDir;
      if (lrad > 1e-5) {
        let basis = buildBasis(baseDir);
        let r = sqrt(r2.x) * sin(lrad);
        let phi = TWO_PI * r2.y;
        wi = normalize(baseDir + basis[0] * (r * cos(phi)) + basis[1] * (r * sin(phi)));
      }
      rad = lcol;
      valid = true;
    } else if (kind == 0u || kind == 2u) {
      var lightPt = lpos;
      if (lrad > 1e-5) {
        let z = 1.0 - 2.0 * r2.x;
        let r = sqrt(max(0.0, 1.0 - z * z));
        let phi = TWO_PI * r2.y;
        lightPt = lpos + vec3<f32>(r * cos(phi), r * sin(phi), z) * lrad;
      }
      let to = lightPt - origin;
      let d2 = dot(to, to);
      if (d2 > 1e-8) {
        dist = sqrt(d2);
        let rangeMax = l3.y;
        if (rangeMax <= 0.0 || dist < rangeMax) {
          wi = to / dist;
          var rangeWin = 1.0;
          if (rangeMax > 0.0) {
            let rNorm = dist / rangeMax;
            let r4 = rNorm * rNorm * rNorm * rNorm;
            let rf = clamp(1.0 - r4, 0.0, 1.0);
            rangeWin = rf * rf;
          }
          let rawDecay = l3.z;
          var decay = 2.0;
          if (rawDecay < 0.0) { decay = 0.0; }
          else if (rawDecay > 0.0) { decay = rawDecay; }
          var atten = rangeWin / max(pow(dist, decay), 1e-6);
          if (kind == 2u) {
            let cosA = dot(-wi, normalize(ldirRaw));
            let cosOuter = l2.w;
            let cosInner = l3.x;
            if (cosA <= cosOuter) { atten = 0.0; }
            else if (cosA < cosInner) {
              let t = clamp((cosA - cosOuter) / max(cosInner - cosOuter, 1e-5), 0.0, 1.0);
              atten *= t * t * (3.0 - 2.0 * t);
            }
          }
          rad = lcol * atten;
          valid = atten > 0.0;
        }
      }
    } else if (kind == 3u) {
      let lnorm = normalize(ldirRaw);
      let hw = l2.w;
      let hh = l3.x;
      let uAx = normalize(vec3<f32>(l3.y, l3.z, l3.w));
      let vAx = cross(lnorm, uAx);
      let lightPt = lpos + uAx * ((r2.x * 2.0 - 1.0) * hw) + vAx * ((r2.y * 2.0 - 1.0) * hh);
      let to = lightPt - origin;
      let d2 = dot(to, to);
      if (d2 > 1e-8) {
        dist = sqrt(d2);
        wi = to / dist;
        let cosL = dot(-wi, lnorm);
        if (cosL > 1e-4) {
          let area = 4.0 * hw * hh;
          rad = lcol * (area * cosL / d2);
          valid = true;
        }
      }
    }

    if (valid) {
      let cosS = dot(sh.n, wi);
      if (cosS > minCos) {
        let shOrg = select(originBack, origin, cosS > 0.0);
        let effCos = select(1.0, cosS, cosS > 0.0);
        var trSh = vec3<f32>(1.0);
        if (!noShadow) {
          trSh = shadowTransmittance(shOrg, wi, dist * 0.998, tShut);
        }
        if (trSh.x + trSh.y + trSh.z > 0.0) {
          sum = sum + evalBsdf(sh, v, wi) * rad * trSh * (effCos * groupScale / ls.pmf);
        }
      }
    }
    }
  }

  // 2. Emissive Mesh NEE (Power + Orientation-Cone Light BVH + Power-Heuristic MIS!)
  if (hasEmissive) {
    let rSel = qmc1D(q);
    let esL = sampleEmissiveLightBvh(origin, nTree, hasSss, rSel);
    if (esL.valid != 0u && esL.pmf > 0.0) {
    let ti = esL.idx;
    let areaPdf = esL.pmf / max(triAttr[ti].area, 1e-9);
    if (areaPdf > 1e-10) {
      let rTri = qmc2D(q);
      let s0 = sqrt(clamp(rTri.x, 0.0, 1.0));
      let bu = 1.0 - s0;
      let bv = rTri.y * s0;
      let tg = triGeom[ti];
      var p0 = tg.p0;
      var e1 = tg.e1;
      var e2 = tg.e2;
      if (tShut > 1e-4 && U.extra.z != 0u) {
        let pv = loadPrevTri(ti);
        p0 = mix(p0, pv[0], tShut);
        e1 = mix(e1, pv[1], tShut);
        e2 = mix(e2, pv[2], tShut);
      }
      let lp = p0 + e1 * bu + e2 * bv;
      let ngL = normalize(cross(e1, e2));
      let to = lp - origin;
      let d2 = dot(to, to);
      if (d2 > 1e-8) {
        let dist = sqrt(d2);
        let wi = to / dist;
        let cosS = dot(sh.n, wi);
        let cosL = abs(dot(-wi, ngL));
        if (cosS > minCos && cosL > 1e-4) {
          let shOrg = select(originBack, origin, cosS > 0.0);
          let effCos = select(1.0, cosS, cosS > 0.0);
          let trSh = shadowTransmittance(shOrg, wi, dist * 0.996, tShut);
          if (trSh.x + trSh.y + trSh.z > 0.0) {
            let mb = tg.mat * 14u;
            let m1 = materials[mb + 1u];
            let m3 = materials[mb + 3u];
            let m7 = materials[mb + 7u];
            var emCol = vec3<f32>(m1.y, m1.z, m1.w);
            if (m3.w >= -0.5) {
              let ta = triAttr[ti];
              let bw0 = 1.0 - bu - bv;
              let uvL = vec2<f32>(tg.uv0x, tg.uv0y) * bw0 + vec2<f32>(ta.uv1x, ta.uv1y) * bu + vec2<f32>(ta.uv2x, ta.uv2y) * bv;
              let uv1L = ta.uv1_01.xy * bw0 + ta.uv1_01.zw * bu + ta.uv1_2_vc12.xy * bv;
              let tEm = sampleAtlas(m3.w, uvL, uv1L, vec2<f32>(0.0));
              if (tEm.x >= 0.0) { emCol = emCol * tEm.rgb; }
            }
            let solidPdf = areaPdf * d2 / cosL;
            let misW = powerHeuristic(solidPdf, evalBsdfPdf(sh, v, wi));
            sum = sum + evalBsdf(sh, v, wi) * emCol * trSh * (effCos * misW / solidPdf);
          }
        }
      }
    }
    }
  }

  // 3. HDRI 2D CDF Importance Sampling + Power-Heuristic MIS (exact Cycles Env NEE!)
  if (doHdri) {
    let rEnv = qmc2D(q);
    let es = sampleEnvCdf(rEnv.x, rEnv.y);
    if (es.valid > 0.5) {
      let cosS = dot(sh.n, es.dir);
      if (cosS > minCos) {
        let shOrg = select(originBack, origin, cosS > 0.0);
        let effCos = select(1.0, cosS, cosS > 0.0);
        let trSh = shadowTransmittance(shOrg, es.dir, 1e20, tShut);
        if (trSh.x + trSh.y + trSh.z > 0.0) {
          let bsdfPdf = evalBsdfPdf(sh, v, es.dir);
          let effEnvPdf = es.pdf / groupScale;
          let misW = powerHeuristic(effEnvPdf, bsdfPdf);
          sum = sum + evalBsdf(sh, v, es.dir) * es.rad * trSh * (effCos * misW * groupScale / es.pdf);
        }
      }
    }
  }
  return sum;
}

@compute @workgroup_size(8, 8)
fn traceMain(@builtin(global_invocation_id) gid: vec3<u32>) {
  let w = U.dims.x;
  let h = U.dims.y;
  if (gid.x >= w || gid.y >= h) { return; }

  let idx = gid.y * w + gid.x;
  let gb = idx * 4u;
  let totalSpp = max(1u, U.dims.z);
  let sampleStart = U.chunk.x;
  let sampleEnd = min(totalSpp, U.chunk.y);
  let isFirst = (U.chunk.z & 1u) != 0u;
  let isLast = (U.chunk.z & 2u) != 0u;
  let maxBounces = max(1u, U.dims.w);
  let clampVal = select(1e20, max(1.0, U.miscF.y), U.miscF.y > 0.0);
  let bgMode = u32(round(U.prevUp.w));
  let isOrtho = U.camRight.w > 0.5;
  let aperture = U.camOrigin.w;
  let focusDist = max(0.01, U.camFwd.w);
  let shutter = clamp(U.camUp.w, 0.0, 1.0);
  let hasPrev = U.prevOrigin.w > 0.5;
  let adaptThresh = U.prevRight.w;
  let useAdaptive = adaptThresh > 0.0 && totalSpp >= 8u;
  let minSpp = min(max(12u, totalSpp / 4u), totalSpp);

  var accRad = vec3<f32>(0.0);
  var accAlpha: f32 = 0.0;
  var accAlb = vec3<f32>(0.0);
  var accNrm = vec3<f32>(0.0);
  var accHitPos = vec3<f32>(0.0);
  var accHitDist: f32 = 0.0;
  var accRough: f32 = 0.0;
  var primaryMatId: f32 = -1.0;
  var hitCount: f32 = 0.0;

  var lumSum: f32 = 0.0;
  var lumSqSum: f32 = 0.0;
  var evenLum: f32 = 0.0;
  var oddLum: f32 = 0.0;
  var actualSpp: u32 = 0u;
  var convergedFlag: f32 = 0.0;

  if (isFirst) {
    // Conservative Root-AABB Sky Cull (O(1) fast path for pure background pixels)
    let canSkyCull = aperture <= 0.0 && shutter <= 1e-4 && arrayLength(&bvhNodes) > 0u;
    if (canSkyCull) {
      let ndcX = ((f32(gid.x) + 0.5) / f32(w)) * 2.0 - 1.0;
      let ndcY = 1.0 - ((f32(gid.y) + 0.5) / f32(h)) * 2.0;
      var roC = U.camOrigin.xyz;
      var rdC = normalize(U.camFwd.xyz + U.camRight.xyz * ndcX + U.camUp.xyz * ndcY);
      if (isOrtho) {
        roC = U.camOrigin.xyz + U.camRight.xyz * ndcX + U.camUp.xyz * ndcY;
        rdC = normalize(U.camFwd.xyz);
      }
      let rb = cwbvhRootBounds(bvhNodes[0]);
      let rootMin = rb[0] - vec3<f32>(0.08);
      let rootMax = rb[1] + vec3<f32>(0.08);
      if (U.miscF2.y < -0.5 || hitAabb(rootMin, rootMax, roC, safeInvDir(rdC), 1e20) >= 1e29) {
        var bgRad = vec3<f32>(0.0);
        var bgA = 1.0;
        if (bgMode == 1u) { bgRad = U.bgColor.xyz; }
        else if (bgMode == 2u) { bgA = 0.0; }
        else { bgRad = evalEnv(rdC); }
        let lum = dot(bgRad, vec3<f32>(0.2126, 0.7152, 0.0722));
        accumBuf[idx] = vec4<f32>(bgRad, bgA);
        gbuf[gb] = vec4<f32>(0.0, 0.0, 0.0, 0.0);
        gbuf[gb + 1u] = vec4<f32>(0.0, 0.0, 0.0, 0.0);
        gbuf[gb + 2u] = vec4<f32>(0.0, 0.0, 0.0, -1.0);
        gbuf[gb + 3u] = vec4<f32>(lum, lum * lum, 1.0, 1.0);
        stateBuf[idx] = vec4<f32>(0.0, 0.0, 1.0, 2.0);
        return;
      }
    }
  } else {
    let prevSt = stateBuf[idx];
    if (prevSt.w >= 1.5) {
      // Sky pixel already finalized on chunk 0
      return;
    }
    if (prevSt.w >= 0.5 && !isLast) {
      // Surface pixel already converged in earlier chunk; wait for final normalization pass
      return;
    }
    let prevAcc = accumBuf[idx];
    accRad = prevAcc.rgb;
    accAlpha = prevAcc.a;
    let pg0 = gbuf[gb];
    let pg1 = gbuf[gb + 1u];
    let pg2 = gbuf[gb + 2u];
    let pg3 = gbuf[gb + 3u];
    accAlb = pg0.rgb;
    accHitDist = pg0.w;
    accNrm = pg1.rgb;
    hitCount = pg1.w;
    accHitPos = pg2.xyz;
    primaryMatId = pg2.w;
    lumSum = pg3.x;
    lumSqSum = pg3.y;
    accRough = pg3.w;
    evenLum = prevSt.x;
    oddLum = prevSt.y;
    actualSpp = u32(round(prevSt.z));
    convergedFlag = prevSt.w;
  }

  for (var s: u32 = sampleStart; s < sampleEnd; s += 1u) {
    if (convergedFlag >= 0.5) { break; }
    actualSpp = s + 1u;
    var q = makeQmc(gid.x, gid.y, s, U.counts.x);
    let j = qmc2D(&q);
    let pxFlt = clamp(U.miscF2.w, 0.25, 1.0);
    let jPx = vec2<f32>(0.5) + (j - vec2<f32>(0.5)) * pxFlt;
    let ndcX = ((f32(gid.x) + jPx.x) / f32(w)) * 2.0 - 1.0;
    let ndcY = 1.0 - ((f32(gid.y) + jPx.y) / f32(h)) * 2.0;

    // Camera & Deformation Shutter Motion Blur (shared shutter time tShut for camera + triangles)
    var cOrigin = U.camOrigin.xyz;
    var cFwd = U.camFwd.xyz;
    var cRight = U.camRight.xyz;
    var cUp = U.camUp.xyz;
    var tShut: f32 = 0.0;
    if (shutter > 1e-4 && (hasPrev || U.extra.z != 0u || U.miscF2.y >= 0.5)) {
      tShut = qmc1D(&q) * shutter;
      if (hasPrev) {
        cOrigin = mix(cOrigin, U.prevOrigin.xyz, tShut);
        cFwd = mix(cFwd, U.prevFwd.xyz, tShut);
        cRight = mix(cRight, U.prevRight.xyz, tShut);
        cUp = mix(cUp, U.prevUp.xyz, tShut);
      }
    }

    var ro = cOrigin;
    var rd = normalize(cFwd + cRight * ndcX + cUp * ndcY);
    if (isOrtho) {
      ro = cOrigin + cRight * ndcX + cUp * ndcY;
      rd = normalize(cFwd);
    } else if (aperture > 1e-5) {
      let dLens = qmc2D(&q);
      let lr = sqrt(dLens.x) * aperture;
      let lphi = TWO_PI * dLens.y;
      let focusPt = ro + rd * (focusDist / max(dot(rd, normalize(cFwd)), 1e-4));
      ro = ro + normalize(cRight) * (lr * cos(lphi)) + normalize(cUp) * (lr * sin(lphi));
      rd = normalize(focusPt - ro);
    }

    var thr = vec3<f32>(1.0);
    var rad = vec3<f32>(0.0);
    var alpha: f32 = 1.0;
    var aovDone = false;
    var lastBsdfPdf: f32 = 0.0;
    var specularBounce = true;
    var insideTrans = false;
    var prevHasSss = false;
    var prevShadeNOct: f32 = 0.0;
    var accumSkipT: f32 = 0.0;
    var mediumSigma = vec3<f32>(0.0);
    let pxSpread = min(length(U.camRight.xyz) / max(f32(w), 1.0), length(U.camUp.xyz) / max(f32(h), 1.0)) * 2.0;
    var coneWidth: f32 = select(0.0, pxSpread, isOrtho);
    var coneSpread: f32 = select(pxSpread, 0.0, isOrtho);
    let sceneEps = max(U.miscF2.x, 1e-5);

    for (var bounce: u32 = 0u; bounce <= maxBounces; bounce += 1u) {
      let hit = intersectBvh(ro, rd, 1e20, tShut);
      if (hit.tri == 0xFFFFFFFFu) {
        if (bounce == 0u) {
          if (bgMode == 1u) { rad = rad + thr * U.bgColor.xyz; }
          else if (bgMode == 2u) { alpha = 0.0; }
          else { rad = rad + thr * evalEnv(rd); }
        } else {
          var envMis = 1.0;
          if (!specularBounce && U.miscF.z > 0.5) {
            let epdf = envPdf(rd);
            if (epdf > 0.0) {
              // At bounce > 1 when both analytic lights & HDRI are present, HDRI NEE runs 50% stochastically
              let effEpdf = select(epdf, epdf * 0.5, U.counts.y > 0u && bounce >= 2u);
              envMis = powerHeuristic(lastBsdfPdf, effEpdf);
            }
          }
          let envCol = evalEnv(rd);
          rad = rad + thr * envCol * envMis;
          if (!aovDone) {
            accAlb = accAlb + clamp(envCol, vec3<f32>(0.0), vec3<f32>(1.0));
            accNrm = accNrm + (-rd);
            accHitPos = accHitPos + ro;
            accHitDist += 100.0;
            accRough += 0.1;
            hitCount += 1.0;
            aovDone = true;
          }
        }
        break;
      }

      let tg = triGeom[hit.tri];
      let ta = triAttr[hit.tri];
      let pt = ro + rd * hit.t;
      let hitEps = rayOriginEps(pt, sceneEps);
      let w0 = 1.0 - hit.u - hit.v;

      var instMatIdx = tg.mat;
      var instTint = vec3<f32>(1.0);
      var instFlags: u32 = 0u;
      var instDetSign: f32 = 1.0;
      var instIsIdentity = true;
      var instFwd = Affine3x4(vec4<f32>(1.0, 0.0, 0.0, 0.0), vec4<f32>(0.0, 1.0, 0.0, 0.0), vec4<f32>(0.0, 0.0, 1.0, 0.0));
      var instInv = instFwd;

      if (U.miscF2.y >= 0.5 && hit.inst != 0xFFFFFFFFu) {
        let iMeta = loadInstTexel(hit.inst, 6u);
        instFlags = bitcast<u32>(iMeta.y);
        instIsIdentity = (instFlags & 1u) != 0u;
        let matOv = bitcast<u32>(iMeta.z);
        if (matOv != 0xFFFFFFFFu) { instMatIdx = matOv; }
        instDetSign = iMeta.w;
        instTint = loadInstTexel(hit.inst, 7u).rgb;
        if (!instIsIdentity) {
          let xf = getInstanceXforms(hit.inst, instFlags, tShut > 1e-4, tShut);
          instFwd = xf.fwd;
          instInv = xf.inv;
        }
      }

      let ngL = cross(tg.e1, tg.e2);
      let nsL = ta.n0 * w0 + ta.n1 * hit.u + ta.n2 * hit.v;
      var ng = normalize(select(xformNormal(instInv, ngL), ngL, instIsIdentity));
      let nsMapped = select(xformNormal(instInv, nsL), nsL, instIsIdentity);
      var ns = select(ng, normalize(nsMapped), dot(nsMapped, nsMapped) > 1e-8);
      if (dot(ns, ng) < 0.0) { ns = -ns; }
      let front = dot(ng, rd) < 0.0;
      if (!front) { ng = -ng; ns = -ns; }

      let mb = instMatIdx * 14u;
      let m0 = materials[mb];
      let m1 = materials[mb + 1u];
      let m2 = materials[mb + 2u];
      let m3 = materials[mb + 3u];
      let m4 = materials[mb + 4u];
      let m5 = materials[mb + 5u];
      let m6 = materials[mb + 6u];
      let m7 = materials[mb + 7u];
      let m8 = materials[mb + 8u];
      let m9 = materials[mb + 9u];
      let m10 = materials[mb + 10u];
      let m11 = materials[mb + 11u];
      let m12 = materials[mb + 12u];
      let m13 = materials[mb + 13u];

      coneWidth = coneWidth + coneSpread * hit.t;
      let worldArea2 = select(
        length(cross(xformDir(instFwd, tg.e1), xformDir(instFwd, tg.e2))),
        length(ngL),
        instIsIdentity
      );
      let duv0_1 = vec2<f32>(ta.uv1x - tg.uv0x, ta.uv1y - tg.uv0y);
      let duv0_2 = vec2<f32>(ta.uv2x - tg.uv0x, ta.uv2y - tg.uv0y);
      let uv0Area2 = abs(duv0_1.x * duv0_2.y - duv0_1.y * duv0_2.x);
      let duv1_1 = ta.uv1_01.zw - ta.uv1_01.xy;
      let duv1_2 = ta.uv1_2_vc12.xy - ta.uv1_01.xy;
      let uv1Area2 = abs(duv1_1.x * duv1_2.y - duv1_1.y * duv1_2.x);
      let cosInc = max(abs(dot(rd, ng)), 0.15);
      let surfFp = coneWidth / cosInc;
      let uvFp0 = select(0.0, surfFp * sqrt(uv0Area2 / max(worldArea2, 1e-12)), worldArea2 > 1e-12);
      let uvFp1 = select(0.0, surfFp * sqrt(uv1Area2 / max(worldArea2, 1e-12)), worldArea2 > 1e-12);
      let uvFp = vec2<f32>(uvFp0, uvFp1);

      // Interpolate UV0, UV1 & per-vertex colors (per-texture UV transforms live in texAtlas.uvCol0/uvOff)
      let uv = vec2<f32>(tg.uv0x, tg.uv0y) * w0 + vec2<f32>(ta.uv1x, ta.uv1y) * hit.u + vec2<f32>(ta.uv2x, ta.uv2y) * hit.v;
      let uv1 = ta.uv1_01.xy * w0 + ta.uv1_01.zw * hit.u + ta.uv1_2_vc12.xy * hit.v;
      let vcol = unpackVcol(ta.vc0) * w0 + unpackVcol(ta.uv1_2_vc12.z) * hit.u + unpackVcol(ta.uv1_2_vc12.w) * hit.v;

      // Sample Tiered GPU Texture Arrays (all 19 PBR channels with Ray-Cone LOD + UV0/UV1 + Nearest/Linear)
      var base = m0.rgb * vcol * instTint;
      var opacity = m2.z;
      let texBase = sampleAtlas(m2.w, uv, uv1, uvFp);
      if (texBase.x >= 0.0) {
        base = base * texBase.rgb;
        opacity *= texBase.a;
      }

      var metal = clamp(m0.w, 0.0, 1.0);
      var rough = clamp(m1.x, 0.04, 1.0);
      let texRough = sampleAtlas(m3.y, uv, uv1, uvFp);
      if (texRough.x >= 0.0) { rough = clamp(rough * texRough.g, 0.04, 1.0); }
      let texMetal = sampleAtlas(m3.z, uv, uv1, uvFp);
      if (texMetal.x >= 0.0) { metal = clamp(metal * texMetal.b, 0.0, 1.0); }

      var emit = vec3<f32>(m1.y, m1.z, m1.w);
      let texEmit = sampleAtlas(m3.w, uv, uv1, uvFp);
      if (texEmit.x >= 0.0) { emit = emit * texEmit.rgb; }
      let texLight = sampleAtlas(m12.x, uv, uv1, uvFp);
      if (texLight.x >= 0.0) {
        emit = emit + base * texLight.rgb * ((1.0 - metal) * max(m12.y, 0.0));
      }

      var aoFactor: f32 = 1.0;
      let texAo = sampleAtlas(m10.x, uv, uv1, uvFp);
      if (texAo.x >= 0.0) {
        let aoVal = 1.0 - clamp(m10.y, 0.0, 1.0) * (1.0 - texAo.r);
        aoFactor *= clamp(aoVal, 0.0, 1.0);
      }
      var trans = clamp(m2.x, 0.0, 1.0);
      let texTrans = sampleAtlas(m10.z, uv, uv1, uvFp);
      if (texTrans.x >= 0.0) { trans = clamp(trans * texTrans.r, 0.0, 1.0); }
      var clearcoat = clamp(m4.x, 0.0, 1.0);
      let texCc = sampleAtlas(m10.w, uv, uv1, uvFp);
      if (texCc.x >= 0.0) { clearcoat = clamp(clearcoat * texCc.r, 0.0, 1.0); }
      let texAlp = sampleAtlas(m11.x, uv, uv1, uvFp);
      if (texAlp.x >= 0.0) { opacity *= texAlp.g; }
      var specInt = m8.x;
      let texSpec = sampleAtlas(m11.y, uv, uv1, uvFp);
      if (texSpec.x >= 0.0) { specInt *= texSpec.a; }
      var specColor = m8.yzw;
      let texSpecCol = sampleAtlas(m13.z, uv, uv1, uvFp);
      if (texSpecCol.x >= 0.0) { specColor = specColor * texSpecCol.rgb; }
      var ccRough = m4.y;
      let texCcRough = sampleAtlas(m11.z, uv, uv1, uvFp);
      if (texCcRough.x >= 0.0) { ccRough = clamp(ccRough * texCcRough.g, 0.04, 1.0); }
      var sheenRough = m4.w;
      let texSheenR = sampleAtlas(m12.w, uv, uv1, uvFp);
      if (texSheenR.x >= 0.0) { sheenRough = clamp(sheenRough * texSheenR.a, 0.04, 1.0); }
      var sheenColor = m5.xyz;
      let texSheenC = sampleAtlas(m12.z, uv, uv1, uvFp);
      if (texSheenC.x >= 0.0) { sheenColor = sheenColor * texSheenC.rgb; }
      var irid = m9.x;
      let texIrid = sampleAtlas(m13.x, uv, uv1, uvFp);
      if (texIrid.x >= 0.0) { irid = clamp(irid * texIrid.r, 0.0, 1.0); }
      var iridThick = m9.z;
      let texIridTh = sampleAtlas(m13.w, uv, uv1, uvFp);
      if (texIridTh.x >= 0.0) { iridThick = max(iridThick * texIridTh.g, 50.0); }
      var thickness = m9.w;
      let texThick = sampleAtlas(m13.y, uv, uv1, uvFp);
      if (texThick.x >= 0.0) { thickness = max(thickness * texThick.g, 0.0); }

      // TBN Normal Mapping (+ independent clearcoat normal map)
      let basis = buildBasis(ns);
      var t1 = basis[0];
      var t2 = basis[1];
      let geoTanW = select(xformDir(instFwd, ta.tan), ta.tan, instIsIdentity);
      let bSignW = select(ta.bSign * instDetSign, ta.bSign, instIsIdentity);
      let hasGeoTan = dot(geoTanW, geoTanW) > 1e-6;
      if (hasGeoTan) {
        let tOrtho = geoTanW - ns * dot(geoTanW, ns);
        if (dot(tOrtho, tOrtho) > 1e-6) {
          t1 = normalize(tOrtho);
          t2 = cross(ns, t1) * bSignW;
        }
      }
      let nsBase = ns;
      let t1Base = t1;
      let t2Base = t2;
      let nScale = m6.w;
      let texNorm = sampleAtlas(m3.x, uv, uv1, uvFp);
      if (texNorm.x >= 0.0) {
        let tn = vec3<f32>((texNorm.x * 2.0 - 1.0) * nScale, (texNorm.y * 2.0 - 1.0) * nScale, max(0.05, texNorm.z * 2.0 - 1.0));
        let nMap = normalize(t1 * tn.x + t2 * tn.y + ns * tn.z);
        ns = select(normalize(nMap + ng * 0.25), nMap, dot(nMap, ng) > 0.05);
        if (hasGeoTan) {
          let toOrtho = t1Base - ns * dot(ns, t1Base);
          if (dot(toOrtho, toOrtho) > 1e-6) {
            t1 = normalize(toOrtho);
            t2 = cross(ns, t1) * bSignW;
          } else {
            let b2 = buildBasis(ns);
            t1 = b2[0];
            t2 = b2[1];
          }
        } else {
          let b2 = buildBasis(ns);
          t1 = b2[0];
          t2 = b2[1];
        }
      }
      var nCc = ns;
      let texCcNorm = sampleAtlas(m11.w, uv, uv1, uvFp);
      if (texCcNorm.x >= 0.0) {
        let ctn = vec3<f32>((texCcNorm.x * 2.0 - 1.0) * nScale, (texCcNorm.y * 2.0 - 1.0) * nScale, max(0.05, texCcNorm.z * 2.0 - 1.0));
        let cnMap = normalize(t1Base * ctn.x + t2Base * ctn.y + nsBase * ctn.z);
        if (dot(cnMap, ng) > 0.0) { nCc = cnMap; }
      }

      // Beer-Lambert volume absorption inside transmissive dielectric
      if (insideTrans && max(mediumSigma.x, max(mediumSigma.y, mediumSigma.z)) > 0.0) {
        thr = thr * exp(-mediumSigma * hit.t);
      }

      // Alpha cutout: deterministic MASK when alphaCutoff > 0, else stochastic blend
      let alphaCutoff = clamp(m7.w, 0.0, 1.0);
      if (alphaCutoff > 0.0) {
        if (opacity < alphaCutoff) {
          accumSkipT += hit.t + hitEps;
          ro = pt + rd * hitEps;
          continue;
        }
      } else if (opacity < 0.999 && qmc1D(&q) > opacity) {
        accumSkipT += hit.t + hitEps;
        ro = pt + rd * hitEps;
        continue;
      }

      let ior = max(1.01, m2.y);

      let isDeltaForAov = (trans >= 0.5 && rough < 0.15) || (metal > 0.85 && rough < 0.12);
      if (!aovDone && (!isDeltaForAov || bounce >= maxBounces)) {
        accAlb = accAlb + base;
        accNrm = accNrm + ns;
        // Exact per-vertex or rigid-instance previous-frame world point for SVGF Motion Vectors!
        var prevWorldPt = pt;
        if (instIsIdentity) {
          if (U.extra.z != 0u) {
            let pv = loadPrevTri(hit.tri);
            prevWorldPt = pv[0] + pv[1] * hit.u + pv[2] * hit.v;
          }
        } else if ((instFlags & 2u) != 0u) {
          let p0R = loadInstTexel(hit.inst, 8u);
          let p1R = loadInstTexel(hit.inst, 9u);
          let p2R = loadInstTexel(hit.inst, 10u);
          let prevXf = Affine3x4(p0R, p1R, p2R);
          prevWorldPt = xformPoint(prevXf, tg.p0 + tg.e1 * hit.u + tg.e2 * hit.v);
        }
        accHitPos = accHitPos + prevWorldPt;
        accHitDist += hit.t + accumSkipT;
        accRough += rough;
        primaryMatId = f32(instMatIdx);
        hitCount += 1.0;
        aovDone = true;
      }

      if (dot(emit, emit) > 1e-6) {
        var emMis: f32 = 1.0;
        if (bounce > 0u && !specularBounce && U.extra.x > 0u && ta.emAreaPdf > 0.5) {
          let emEntryIdx = u32(round(ta.emAreaPdf)) - 1u;
          let prevN = decodeOctNormalF32(prevShadeNOct);
          let prevShadeOrg = ro - rd * accumSkipT;
          let effHitT = hit.t + accumSkipT;
          let areaPdf = evalEmissiveLightBvhPdf(emEntryIdx, prevShadeOrg, prevN, prevHasSss, ta.area);
          if (areaPdf > 1e-10) {
            let cosL = max(abs(dot(-rd, ng)), 1e-4);
            let solidPdf = areaPdf * (effHitT * effHitT) / cosL;
            emMis = powerHeuristic(lastBsdfPdf, solidPdf);
          }
        }
        rad = rad + thr * emit * emMis;
      }
      if (bounce >= maxBounces) { break; }

      let v = -rd;
      if (trans > 0.0 && qmc1D(&q) < trans * (1.0 - metal)) {
        let eta = select(ior, 1.0 / ior, front);
        let alphaG = clamp(rough, 0.02, 1.0) * clamp(rough, 0.02, 1.0);
        let a2G = alphaG * alphaG;
        let rG = qmc2D(&q);
        let vl = vec3<f32>(dot(v, t1), dot(v, t2), max(dot(v, ns), 1e-4));
        let hl = sampleGgxVndf(vl, alphaG, rG.x, rG.y);
        let hVec = normalize(t1 * hl.x + t2 * hl.y + ns * hl.z);
        let cosI = clamp(dot(v, hVec), 0.0, 1.0);
        let fr = fresnelDielectric(cosI, eta);
        let sin2t = eta * eta * (1.0 - cosI * cosI);
        var refracted = false;
        if (sin2t > 1.0 || qmc1D(&q) < fr) {
          rd = reflect(rd, hVec);
        } else {
          rd = normalize(eta * rd + (eta * cosI - sqrt(max(0.0, 1.0 - sin2t))) * hVec);
          refracted = true;
          if (front) { thr = thr * base; }
        }
        let entersSurface = dot(rd, ng) < 0.0;
        let offsetSign = select(1.0, -1.0, entersSurface);
        ro = pt + ng * (hitEps * offsetSign);
        accumSkipT = 0.0;
        insideTrans = select(!entersSurface, entersSurface, front);
        if (refracted) {
          if (front) {
            if (m6.z > 0.0) {
              let attCol = clamp(vec3<f32>(m5.w, m6.x, m6.y), vec3<f32>(1e-4), vec3<f32>(1.0));
              mediumSigma = -log(attCol) / m6.z;
            } else {
              mediumSigma = vec3<f32>(0.0);
            }
          } else {
            mediumSigma = vec3<f32>(0.0);
          }
        }
        let nlAbs = max(abs(dot(rd, ns)), 1e-4);
        thr = thr * smithG1(nlAbs, a2G);
        // Transmissive branch does not run direct-light NEE, so skip MIS on next hit.
        specularBounce = true;
        lastBsdfPdf = 1e6;
        coneSpread = min(coneSpread + rough * 0.5, 1.0);
      } else {
        let nv = dot(ns, v);
        if (nv <= 1e-4) {
          if (!aovDone) {
            accAlb = accAlb + base;
            accNrm = accNrm + ns;
            accHitPos = accHitPos + pt;
            accHitDist += hit.t + accumSkipT;
            accRough += rough;
            primaryMatId = f32(instMatIdx);
            hitCount += 1.0;
            aovDone = true;
          }
          break;
        }
        let sh = buildShade(
          ns, t1, t2, nCc, v, base, metal, rough, ior,
          clearcoat, ccRough, m4.z, sheenRough, sheenColor,
          specInt, specColor, irid, m9.y, iridThick, aoFactor,
          m7.x, m7.y
        );
        prevShadeNOct = encodeOctNormalF32(sh.n);
        prevHasSss = sh.subsurface > 0.0;
        rad = rad + thr * evalDirectLights(pt, ng, sh, v, bounce, tShut, &q);

        let rLobe = qmc1D(&q);
        let rBsdf = qmc2D(&q);
        var ndir = vec3<f32>(0.0);
        var bw = vec3<f32>(0.0);

        var bounceRough = 0.5;
        if (rLobe < sh.pCc) {
          let nvCc = max(dot(sh.nCc, v), 1e-4);
          let vl = vec3<f32>(dot(v, sh.t1Cc), dot(v, sh.t2Cc), nvCc);
          let hl = sampleGgxVndf(vl, sh.alphaCc, rBsdf.x, rBsdf.y);
          let hVec = normalize(sh.t1Cc * hl.x + sh.t2Cc * hl.y + sh.nCc * hl.z);
          ndir = reflect(-v, hVec);
          let nl = dot(ns, ndir);
          let nlCc = dot(sh.nCc, ndir);
          if (nl <= 1e-4 || nlCc <= 1e-4) { break; }
          let fc = sh.clearcoat * schlickScalar(0.04, max(dot(v, hVec), 0.0));
          bw = vec3<f32>(fc * smithG1(nlCc, sh.alphaCc * sh.alphaCc) / sh.pCc);
          specularBounce = false;
          bounceRough = ccRough;
        } else if (rLobe < sh.pCc + sh.ps) {
          let vl = vec3<f32>(dot(v, t1), dot(v, t2), nv);
          let hl = sampleVndfAniso(vl, sh.ax, sh.ay, rBsdf.x, rBsdf.y);
          let hVec = normalize(t1 * hl.x + t2 * hl.y + ns * hl.z);
          ndir = reflect(-v, hVec);
          let nl = dot(ns, ndir);
          if (nl <= 1e-4) { break; }
          let ll = vec3<f32>(dot(ndir, t1), dot(ndir, t2), nl);
          let vhSpec = max(dot(v, hVec), 0.0);
          var f = schlick(sh.f0, vhSpec);
          if (sh.irid > 0.0) {
            let iridCol = evalIridescence(vhSpec, sh.iridIor, sh.iridThick);
            f = mix(f, max(f, iridCol), sh.irid);
          }
          let coatAtten = 1.0 - sh.clearcoat * schlickScalar(0.04, max(dot(sh.nCc, v), 1e-4));
          bw = f * sh.msComp * (coatAtten * smithG1Aniso(ll, sh.ax, sh.ay) / sh.ps);
          specularBounce = false;
          bounceRough = rough;
        } else {
          let r = sqrt(rBsdf.x);
          let phi = TWO_PI * rBsdf.y;
          ndir = normalize(t1 * (r * cos(phi)) + t2 * (r * sin(phi)) + ns * sqrt(max(0.0, 1.0 - rBsdf.x)));
          let kd = vec3<f32>(1.0) - schlick(sh.f0, nv);
          let coatAtten = 1.0 - sh.clearcoat * schlickScalar(0.04, max(dot(sh.nCc, v), 1e-4));
          let pDiff = max(1.0 - sh.ps - sh.pCc, 1e-4);
          let sssFront = 1.0 - sh.subsurface * (1.0 / 6.0);
          var diffW = sh.base * kd * ((1.0 - sh.metal) * sh.ao * sssFront);
          if (sh.sheen > 0.0) {
            let sheenMax = max(sh.sheenColor.x, max(sh.sheenColor.y, sh.sheenColor.z));
            let sheenAtten = 1.0 - clamp(sh.sheen * sheenMax * 0.45, 0.0, 0.9);
            let hSheen = normalize(ndir + v);
            let nhSheen = max(dot(ns, hSheen), 0.0);
            let nlSheen = max(dot(ns, ndir), 1e-4);
            let sv = charlieD(nhSheen, sh.sheenRough) / max(4.0 * (nlSheen + nv - nlSheen * nv), 0.1);
            diffW = diffW * sheenAtten + sh.sheenColor * (sh.sheen * sv * PI);
          }
          bw = diffW * (coatAtten / pDiff);
          specularBounce = false;
        }
        coneSpread = min(coneSpread + bounceRough * 0.5, 1.0);
        lastBsdfPdf = evalBsdfPdf(sh, v, ndir);
        thr = thr * bw;
        ro = pt + ng * hitEps;
        rd = ndir;
        accumSkipT = 0.0;
      }

      // Russian Roulette after bounce 2
      if (bounce >= 2u) {
        let pSurv = clamp(max(thr.x, max(thr.y, thr.z)), 0.05, 0.95);
        if (qmc1D(&q) > pSurv) { break; }
        thr = thr / pSurv;
      }
    }

    let maxC = max(rad.x, max(rad.y, rad.z));
    if (maxC > clampVal) { rad = rad * (clampVal / maxC); }
    accRad = accRad + rad;
    accAlpha += alpha;

    let lum = dot(rad, vec3<f32>(0.2126, 0.7152, 0.0722));
    lumSum += lum;
    lumSqSum += lum * lum;
    if ((s & 1u) == 0u) { evenLum += lum; } else { oddLum += lum; }

    // ─── Algorithm 2: Cycles X Adaptive Sampling (early exit on converged pixels) ───
    if (useAdaptive && actualSpp >= minSpp && (actualSpp & 3u) == 0u) {
      let halfN = f32(actualSpp >> 1u);
      let eMean = evenLum / halfN;
      let oMean = oddLum / halfN;
      let err = abs(eMean - oMean) / max(eMean + oMean, 0.08);
      if (err < adaptThresh) {
        convergedFlag = 1.0;
        break;
      }
    }
  }

  if (!isLast) {
    // Store unnormalized progressive sums across TDR-safe GPU chunks
    accumBuf[idx] = vec4<f32>(accRad, accAlpha);
    gbuf[gb] = vec4<f32>(accAlb, accHitDist);
    gbuf[gb + 1u] = vec4<f32>(accNrm, hitCount);
    gbuf[gb + 2u] = vec4<f32>(accHitPos, primaryMatId);
    gbuf[gb + 3u] = vec4<f32>(lumSum, lumSqSum, f32(actualSpp), accRough);
    stateBuf[idx] = vec4<f32>(evenLum, oddLum, f32(actualSpp), convergedFlag);
    return;
  }

  let invS = 1.0 / f32(max(1u, actualSpp));
  accumBuf[idx] = vec4<f32>(accRad * invS, accAlpha * invS);
  if (hitCount > 0.5) {
    let invH = 1.0 / hitCount;
    let nAvg = accNrm * invH;
    let nLen = length(nAvg);
    gbuf[gb] = vec4<f32>(accAlb * invH, accHitDist * invH);
    gbuf[gb + 1u] = vec4<f32>(select(vec3<f32>(0.0, 1.0, 0.0), nAvg / nLen, nLen > 1e-5), 1.0);
    gbuf[gb + 2u] = vec4<f32>(accHitPos * invH, primaryMatId);
    gbuf[gb + 3u] = vec4<f32>(lumSum * invS, lumSqSum * invS, f32(actualSpp), accRough * invH);
  } else {
    gbuf[gb] = vec4<f32>(0.0, 0.0, 0.0, 0.0);
    gbuf[gb + 1u] = vec4<f32>(0.0, 0.0, 0.0, 0.0);
    gbuf[gb + 2u] = vec4<f32>(0.0, 0.0, 0.0, -1.0);
    gbuf[gb + 3u] = vec4<f32>(lumSum * invS, lumSqSum * invS, f32(actualSpp), 1.0);
  }
  stateBuf[idx] = vec4<f32>(evenLum, oddLum, f32(actualSpp), 2.0);
}
`;

// ─── Algorithm 5a: SVGF 2.0 Spatiotemporal Reprojection + YCoCg Variance Clipping + Disocclusion Pre-Filter ───
const SVGF_TEMPORAL_WGSL = /* wgsl */ `
struct TemporalParams {
  prevOrigin: vec4<f32>, // xyz, isOrtho
  prevFwd: vec4<f32>,    // xyz, rLen2
  prevRight: vec4<f32>,  // xyz, uLen2
  prevUp: vec4<f32>,     // xyz, fLen2
  dims: vec4<u32>,       // width, height, hasPrev, enableTemporal
  cfg: vec4<f32>,        // alphaMin, maxHist, demodAlbedo, pad
};

@group(0) @binding(0) var<uniform> T: TemporalParams;
@group(0) @binding(1) var<storage, read> curRad: array<vec4<f32>>;
@group(0) @binding(2) var<storage, read> curGbuf: array<vec4<f32>>;
@group(0) @binding(3) var<storage, read> prevRad: array<vec4<f32>>;
@group(0) @binding(4) var<storage, read> prevGbuf: array<vec4<f32>>;
@group(0) @binding(5) var<storage, read> prevMom: array<vec4<f32>>;
@group(0) @binding(6) var<storage, read_write> outRad: array<vec4<f32>>;
@group(0) @binding(7) var<storage, read_write> outMom: array<vec4<f32>>;

fn rgbToYCoCg(c: vec3<f32>) -> vec3<f32> {
  let co = c.r - c.b;
  let t = c.b + co * 0.5;
  let cg = c.g - t;
  let y = t + cg * 0.5;
  return vec3<f32>(y, co, cg);
}

fn yCoCgToRgb(ycc: vec3<f32>) -> vec3<f32> {
  let t = ycc.x - ycc.z * 0.5;
  let g = ycc.z + t;
  let b = t - ycc.y * 0.5;
  let r = b + ycc.y;
  return vec3<f32>(r, g, b);
}

@compute @workgroup_size(8, 8)
fn temporalMain(@builtin(global_invocation_id) gid: vec3<u32>) {
  let w = T.dims.x;
  let h = T.dims.y;
  if (gid.x >= w || gid.y >= h) { return; }

  let idx = gid.y * w + gid.x;
  let cRad = curRad[idx];
  let gb = idx * 4u;
  let g0 = curGbuf[gb];
  let g1 = curGbuf[gb + 1u];
  let g2 = curGbuf[gb + 2u];
  let g3 = curGbuf[gb + 3u];
  let hasSurf = g1.w > 0.5;

  let curM1 = g3.x;
  let curM2 = g3.y;
  let curVar = max(curM2 - curM1 * curM1, 0.0);

  if (!hasSurf) {
    outRad[idx] = cRad;
    outMom[idx] = vec4<f32>(curM1, curM2, 1.0, 0.0);
    return;
  }

  var blended = cRad.rgb;
  var m1 = curM1;
  var m2 = curM2;
  var histLen: f32 = 1.0;
  var wSum: f32 = 0.0;
  let wi = i32(w);
  let hi = i32(h);
  let hitP = g2.xyz;
  let zCur = max(g0.w, 0.1);
  let curRough = g3.w;

  // Motion-vector reprojection into previous frame using world hit position
  if (T.dims.z != 0u && T.dims.w != 0u) {
    let rel = hitP - T.prevOrigin.xyz;
    var ndcX: f32 = -10.0;
    var ndcY: f32 = -10.0;
    var validProj = false;
    if (T.prevOrigin.w > 0.5) {
      ndcX = dot(rel, T.prevRight.xyz) / max(T.prevFwd.w, 1e-8);
      ndcY = dot(rel, T.prevUp.xyz) / max(T.prevRight.w, 1e-8);
      validProj = true;
    } else {
      let rLen2 = max(T.prevFwd.w, 1e-8);
      let uLen2 = max(T.prevRight.w, 1e-8);
      let f0 = T.prevFwd.xyz
        - T.prevRight.xyz * (dot(T.prevFwd.xyz, T.prevRight.xyz) / rLen2)
        - T.prevUp.xyz * (dot(T.prevFwd.xyz, T.prevUp.xyz) / uLen2);
      let f0Len2 = max(dot(f0, f0), 1e-8);
      let z = dot(rel, f0) / f0Len2;
      if (z > 1e-4) {
        let dRel = rel / z - T.prevFwd.xyz;
        ndcX = dot(dRel, T.prevRight.xyz) / rLen2;
        ndcY = dot(dRel, T.prevUp.xyz) / uLen2;
        validProj = true;
      }
    }

    if (validProj && abs(ndcX) <= 1.0 && abs(ndcY) <= 1.0) {
      let pxF = (ndcX * 0.5 + 0.5) * f32(w) - 0.5;
      let pyF = (0.5 - ndcY * 0.5) * f32(h) - 0.5;
      let x0 = i32(floor(pxF));
      let y0 = i32(floor(pyF));
      let fx = clamp(pxF - f32(x0), 0.0, 1.0);
      let fy = clamp(pyF - f32(y0), 0.0, 1.0);

      var prevCol = vec3<f32>(0.0);
      var prevM1: f32 = 0.0;
      var prevM2: f32 = 0.0;
      var prevHist: f32 = 0.0;

      for (var ty: i32 = 0; ty <= 1; ty += 1) {
        let py = y0 + ty;
        if (py < 0 || py >= hi) { continue; }
        let wy = select(1.0 - fy, fy, ty == 1);
        for (var tx: i32 = 0; tx <= 1; tx += 1) {
          let px = x0 + tx;
          if (px < 0 || px >= wi) { continue; }
          let wt = wy * select(1.0 - fx, fx, tx == 1);
          if (wt <= 1e-6) { continue; }
          let pIdx = u32(py) * w + u32(px);
          let pGb = pIdx * 4u;
          let pg0 = prevGbuf[pGb];
          let pg1 = prevGbuf[pGb + 1u];
          let pg2 = prevGbuf[pGb + 2u];
          let qRough = prevGbuf[pGb + 3u].w;

          let nDot = dot(g1.xyz, pg1.xyz);
          let pDiff = hitP - pg2.xyz;
          let planeDist = abs(dot(pDiff, g1.xyz));
          let worldDist = length(pDiff);
          let matOk = abs(g2.w - pg2.w) < 0.5;
          if (pg1.w > 0.5 && nDot > 0.90 && planeDist < zCur * 0.025 + 0.012 && worldDist < zCur * 0.12 + 0.05 && matOk && abs(curRough - qRough) < 0.22 && length(g0.rgb - pg0.rgb) < 0.35) {
            let pm = prevMom[pIdx];
            prevCol = prevCol + prevRad[pIdx].rgb * wt;
            prevM1 += pm.x * wt;
            prevM2 += pm.y * wt;
            prevHist += pm.z * wt;
            wSum += wt;
          }
        }
      }

      if (wSum > 1e-4) {
        let invW = 1.0 / wSum;
        prevCol = prevCol * invW;
        prevM1 *= invW;
        prevM2 *= invW;
        prevHist *= invW;

        // 3x3 same-surface YCoCg Variance Clipping (Salvi 2016) to suppress temporal ghosting
        var sumY = vec3<f32>(0.0);
        var sumY2 = vec3<f32>(0.0);
        var yCnt: f32 = 0.0;
        for (var dy: i32 = -1; dy <= 1; dy += 1) {
          let yy = i32(gid.y) + dy;
          if (yy < 0 || yy >= hi) { continue; }
          for (var dx: i32 = -1; dx <= 1; dx += 1) {
            let xx = i32(gid.x) + dx;
            if (xx < 0 || xx >= wi) { continue; }
            let qi = u32(yy) * w + u32(xx);
            let qGb = qi * 4u;
            let qn = curGbuf[qGb + 1u];
            let q2 = curGbuf[qGb + 2u];
            if ((dx == 0 && dy == 0) || (qn.w > 0.5 && dot(g1.xyz, qn.xyz) > 0.85 && abs(g2.w - q2.w) < 0.5)) {
              let qy = rgbToYCoCg(curRad[qi].rgb);
              sumY += qy;
              sumY2 += qy * qy;
              yCnt += 1.0;
            }
          }
        }
        let invY = 1.0 / max(yCnt, 1.0);
        let muY = sumY * invY;
        let sigY = sqrt(max(sumY2 * invY - muY * muY, vec3<f32>(0.0)));
        let prevY = rgbToYCoCg(prevCol);
        let clampedY = clamp(prevY, muY - 1.35 * sigY, muY + 1.35 * sigY);
        let clampedPrev = max(yCoCgToRgb(clampedY), vec3<f32>(0.0));

        histLen = min(prevHist + 1.0, T.cfg.y);
        let alpha = max(1.0 / histLen, T.cfg.x);
        blended = mix(clampedPrev, cRad.rgb, alpha);
        m1 = mix(prevM1, curM1, alpha);
        m2 = mix(prevM2, curM2, alpha);
      }
    }
  }

  // Disocclusion Spatial 5x5 Pre-Filter when temporal history fails during fast camera motion
  var variance = max(m2 - m1 * m1, curVar * 0.25);
  let isDisoccluded = T.dims.z != 0u && T.dims.w != 0u && wSum <= 1e-4;
  if (isDisoccluded) {
    let a0 = g0.rgb;
    var spCol = vec3<f32>(0.0);
    var spM1: f32 = 0.0;
    var spM2: f32 = 0.0;
    var spLum1: f32 = 0.0;
    var spLum2: f32 = 0.0;
    var gwSum: f32 = 0.0;
    for (var dy: i32 = -2; dy <= 2; dy += 1) {
      let yy = i32(gid.y) + dy;
      if (yy < 0 || yy >= hi) { continue; }
      for (var dx: i32 = -2; dx <= 2; dx += 1) {
        let xx = i32(gid.x) + dx;
        if (xx < 0 || xx >= wi) { continue; }
        let qi = u32(yy) * w + u32(xx);
        let qGb = qi * 4u;
        let q0 = curGbuf[qGb];
        let qn = curGbuf[qGb + 1u];
        let q2 = curGbuf[qGb + 2u];
        let q3 = curGbuf[qGb + 3u];
        if (qn.w > 0.5 && dot(g1.xyz, qn.xyz) > 0.90 && abs(g2.w - q2.w) < 0.5 && abs(dot(q2.xyz - hitP, g1.xyz)) < zCur * 0.03 + 0.012) {
          let da2 = dot(a0 - q0.rgb, a0 - q0.rgb);
          let gw = exp(-f32(dx * dx + dy * dy) * 0.35 - da2 * 16.0);
          let qc = curRad[qi].rgb;
          let ql = dot(qc, vec3<f32>(0.2126, 0.7152, 0.0722));
          spCol += qc * gw;
          spM1 += q3.x * gw;
          spM2 += q3.y * gw;
          spLum1 += ql * gw;
          spLum2 += ql * ql * gw;
          gwSum += gw;
        }
      }
    }
    if (gwSum > 1e-4) {
      let invG = 1.0 / gwSum;
      blended = spCol * invG;
      m1 = spM1 * invG;
      m2 = spM2 * invG;
      let sm = spLum1 * invG;
      let spVar = max(spLum2 * invG - sm * sm, 0.0);
      variance = max(max(m2 - m1 * m1, curVar * 0.25), spVar * 2.0 + 0.03);
    } else {
      variance = max(variance, curVar + 0.03);
    }
  } else if (histLen < 4.0) {
    // Estimate spatial 3x3 variance boost when temporal history is short (SVGF §4.2)
    var s1: f32 = 0.0;
    var s2: f32 = 0.0;
    var cnt: f32 = 0.0;
    for (var dy: i32 = -1; dy <= 1; dy += 1) {
      let yy = i32(gid.y) + dy;
      if (yy < 0 || yy >= hi) { continue; }
      for (var dx: i32 = -1; dx <= 1; dx += 1) {
        let xx = i32(gid.x) + dx;
        if (xx < 0 || xx >= wi) { continue; }
        let qi = u32(yy) * w + u32(xx);
        let qGb = qi * 4u;
        let qn = curGbuf[qGb + 1u];
        let q2 = curGbuf[qGb + 2u];
        if (qn.w > 0.5 && dot(g1.xyz, qn.xyz) > 0.85 && abs(g2.w - q2.w) < 0.5 && abs(dot(q2.xyz - hitP, g1.xyz)) < zCur * 0.04 + 0.015) {
          let l = dot(curRad[qi].rgb, vec3<f32>(0.2126, 0.7152, 0.0722));
          s1 += l;
          s2 += l * l;
          cnt += 1.0;
        }
      }
    }
    if (cnt > 1.5) {
      let sm = s1 / cnt;
      let spVar = max(s2 / cnt - sm * sm, 0.0);
      variance = max(variance, spVar);
    }
  }

  // Keep outRad in modulated HDR radiance space so prevRad and raw output share one consistent space;
  // albedo demodulation happens at the start of the first spatial à-trous pass.
  outRad[idx] = vec4<f32>(blended, cRad.a);
  outMom[idx] = vec4<f32>(m1, m2, histLen, variance);
}
`;

// ─── Algorithm 5b: SVGF 2.0 2D 3x3 Edge-Avoiding À-Trous + Roughness-Aware Demod/Remod + Firefly Clamp ───
const DENOISE_WGSL = /* wgsl */ `
struct DenoiseParams {
  width: u32,
  height: u32,
  step: i32,
  passIdx: u32,
  phiColor: f32,
  remodAlbedo: f32,
  demodAlbedo: f32,
  varDecay: f32,
};

@group(0) @binding(0) var<uniform> D: DenoiseParams;
@group(0) @binding(1) var<storage, read> srcBuf: array<vec4<f32>>;
@group(0) @binding(2) var<storage, read> gbuf: array<vec4<f32>>;
@group(0) @binding(3) var<storage, read> moments: array<vec4<f32>>;
@group(0) @binding(4) var<storage, read_write> dstBuf: array<vec4<f32>>;

fn svgfDemodAlbedo(a0: vec3<f32>, rough: f32) -> vec3<f32> {
  let specBlend = 1.0 - smoothstep(0.12, 0.45, rough);
  return mix(max(a0, vec3<f32>(0.03)), vec3<f32>(1.0), specBlend);
}

@compute @workgroup_size(8, 8)
fn denoiseStep(@builtin(global_invocation_id) gid: vec3<u32>) {
  if (gid.x >= D.width || gid.y >= D.height) { return; }
  let ci = gid.y * D.width + gid.x;
  let c0 = srcBuf[ci];
  let gb = ci * 4u;
  let g0 = gbuf[gb];
  let n0 = gbuf[gb + 1u];
  if (n0.w < 0.5 || c0.a <= 1e-4) {
    dstBuf[ci] = c0;
    return;
  }

  let a0 = g0.rgb;
  let z0 = max(g0.w, 0.05);
  let p0 = gbuf[gb + 2u].xyz;
  let mId0 = gbuf[gb + 2u].w;
  let rough = gbuf[gb + 3u].w;
  let c0a = max(c0.a, 1e-4);
  let c0Unpremult = c0.rgb / c0a;
  let demod = D.demodAlbedo > 0.5;
  let demod0 = svgfDemodAlbedo(a0, rough);
  var c0Rgb = select(c0Unpremult, c0Unpremult / demod0, demod);

  let wi = i32(D.width);
  let hi = i32(D.height);
  let histLen = moments[ci].z;

  // Pass-0 Same-Surface 3x3 Firefly Suppression in demodulated space (preserves extended emissive lights)
  if (demod && histLen < 4.5) {
    var fSum: f32 = 0.0;
    var fSum2: f32 = 0.0;
    var fCnt: f32 = 0.0;
    for (var dy: i32 = -1; dy <= 1; dy += 1) {
      let yy = i32(gid.y) + dy;
      if (yy < 0 || yy >= hi) { continue; }
      for (var dx: i32 = -1; dx <= 1; dx += 1) {
        if (dx == 0 && dy == 0) { continue; }
        let xx = i32(gid.x) + dx;
        if (xx < 0 || xx >= wi) { continue; }
        let qi = u32(yy) * D.width + u32(xx);
        let qGb = qi * 4u;
        let qn = gbuf[qGb + 1u];
        let qmId = gbuf[qGb + 2u].w;
        let qSrc = srcBuf[qi];
        if (qn.w > 0.5 && qSrc.a > 1e-4 && dot(n0.xyz, qn.xyz) > 0.85 && abs(mId0 - qmId) < 0.5) {
          let q0 = gbuf[qGb];
          let qRough = gbuf[qGb + 3u].w;
          let qDemod = (qSrc.rgb / max(qSrc.a, 1e-4)) / svgfDemodAlbedo(q0.rgb, qRough);
          let qLum = dot(qDemod, vec3<f32>(0.2126, 0.7152, 0.0722));
          fSum += qLum;
          fSum2 += qLum * qLum;
          fCnt += 1.0;
        }
      }
    }
    if (fCnt >= 3.0) {
      let mL = fSum / fCnt;
      let sL = sqrt(max(fSum2 / fCnt - mL * mL, 0.0));
      let cLum = dot(c0Rgb, vec3<f32>(0.2126, 0.7152, 0.0722));
      let capLum = mL + max(3.5 * sL, 1.5 * mL + 0.35);
      if (cLum > capLum && cLum > 1e-4) {
        c0Rgb = c0Rgb * (capLum / cLum);
      }
    }
  }

  // SVGF §4.3 3x3 Gaussian-filtered variance scaled by pass decay
  var gW = array<f32, 3>(0.25, 0.5, 0.25);
  var varSum: f32 = 0.0;
  var varW: f32 = 0.0;
  for (var dy: i32 = -1; dy <= 1; dy += 1) {
    let yy = i32(gid.y) + dy;
    if (yy < 0 || yy >= hi) { continue; }
    for (var dx: i32 = -1; dx <= 1; dx += 1) {
      let xx = i32(gid.x) + dx;
      if (xx < 0 || xx >= wi) { continue; }
      let qi = u32(yy) * D.width + u32(xx);
      if (gbuf[qi * 4u + 1u].w > 0.5) {
        let wv = gW[dy + 1] * gW[dx + 1];
        varSum += max(moments[qi].w, 0.0) * wv;
        varW += wv;
      }
    }
  }
  let varF = select(max(moments[ci].w, 0.0), varSum / varW, varW > 1e-4) * D.varDecay;
  let demodLuma = max(dot(demod0, vec3<f32>(0.2126, 0.7152, 0.0722)), 0.03);
  let stdLum = sqrt(max(varF, 0.0)) / demodLuma;

  let lum0 = dot(c0Rgb, vec3<f32>(0.2126, 0.7152, 0.0722));
  let specDamp = select(1.0, 0.35, rough < 0.08);
  let sigmaL = max(max(D.phiColor * stdLum, 0.08 * (0.15 + lum0)) * specDamp, 1e-4);

  var sum = c0Rgb * 0.25;
  var wsum: f32 = 0.25;

  for (var dy: i32 = -1; dy <= 1; dy += 1) {
    let yy = i32(gid.y) + dy * D.step;
    if (yy < 0 || yy >= hi) { continue; }
    for (var dx: i32 = -1; dx <= 1; dx += 1) {
      if (dx == 0 && dy == 0) { continue; }
      let xx = i32(gid.x) + dx * D.step;
      if (xx < 0 || xx >= wi) { continue; }

      let qi = u32(yy) * D.width + u32(xx);
      let qGb = qi * 4u;
      let nq = gbuf[qGb + 1u];
      if (nq.w < 0.5) { continue; }
      let dn = max(dot(n0.xyz, nq.xyz), 0.0);
      if (dn < 0.78) { continue; }

      let q0 = gbuf[qGb];
      let q2 = gbuf[qGb + 2u];
      let qRough = gbuf[qGb + 3u].w;
      let planeDist = abs(dot(q2.xyz - p0, n0.xyz));
      let dz = planeDist / (z0 * 0.035 + 0.004);
      if (dz > 4.0) { continue; }

      let cqSrc = srcBuf[qi];
      if (cqSrc.a <= 1e-4) { continue; }
      let cqUnpremult = cqSrc.rgb / max(cqSrc.a, 1e-4);
      let cq = select(cqUnpremult, cqUnpremult / svgfDemodAlbedo(q0.rgb, qRough), demod);

      let wSpatial = select(0.0625, 0.125, (abs(dx) + abs(dy)) == 1);
      let dn2 = dn * dn;
      let dn4 = dn2 * dn2;
      let dn8 = dn4 * dn4;
      let dn16 = dn8 * dn8;
      let wN = dn16 * dn16; // pow(dn, 32.0)
      let wZ = exp(-dz);
      let wR = exp(-abs(rough - qRough) / 0.14);
      let wA = exp(-dot(a0 - q0.rgb, a0 - q0.rgb) * 18.0);
      let lumQ = dot(cq, vec3<f32>(0.2126, 0.7152, 0.0722));
      let wL = exp(-abs(lum0 - lumQ) / sigmaL);

      let wt = wSpatial * wN * wZ * wR * wA * wL;
      sum = sum + cq * wt;
      wsum += wt;
    }
  }

  var outCol = sum / wsum;
  if (D.remodAlbedo > 0.5) {
    outCol = outCol * demod0;
  }
  dstBuf[ci] = vec4<f32>(outCol * c0a, c0.a);
}
`;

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

fn agxContrast(x: vec3<f32>) -> vec3<f32> {
  let x2 = x * x;
  let x4 = x2 * x2;
  return 15.5 * x4 * x2 - 40.14 * x4 * x + 31.96 * x4 - 6.868 * x2 * x + 0.4298 * x2 + 0.1191 * x - 0.00232;
}

fn agxApplyLook(v: vec3<f32>, look: u32) -> vec3<f32> {
  if (look == 0u) { return v; }
  var slope: f32 = 1.0;
  var power: f32 = 1.0;
  var sat: f32 = 1.0;
  if (look == 1u) { slope = 1.0; power = 1.35; sat = 1.40; }
  else if (look == 2u) { slope = 1.04; power = 1.40; sat = 1.15; }
  else if (look == 3u) { slope = 1.0; power = 1.18; sat = 1.10; }
  else if (look == 4u) { slope = 1.0; power = 0.85; sat = 0.92; }
  let s = max(v * slope, vec3<f32>(0.0));
  let p = pow(s, vec3<f32>(power));
  let luma = dot(p, vec3<f32>(0.2126, 0.7152, 0.0722));
  return max(vec3<f32>(luma) + (p - vec3<f32>(luma)) * sat, vec3<f32>(0.0));
}

// Blender 4.x / Troy Sobotka Rec.2020 AgX + OCIO Looks (0=Base, 1=Punchy, 2=High, 3=MedHigh, 4=Low)
fn tonemapAgx(c: vec3<f32>, expVal: f32, look: u32) -> vec3<f32> {
  // WGSL mat3x3 is column-major — construct from exact row vectors transposed
  let to2020 = transpose(mat3x3<f32>(
    vec3<f32>(0.6274039, 0.3292830, 0.0433131),
    vec3<f32>(0.0690973, 0.9195404, 0.0113623),
    vec3<f32>(0.0163914, 0.0880133, 0.8955953)
  ));
  let to709 = transpose(mat3x3<f32>(
    vec3<f32>( 1.6604910, -0.5876411, -0.0728499),
    vec3<f32>(-0.1245505,  1.1328999, -0.0083494),
    vec3<f32>(-0.0181508, -0.1005789,  1.1187297)
  ));
  let inset = transpose(mat3x3<f32>(
    vec3<f32>(0.856627153315983, 0.0951212405381588, 0.0482516061458583),
    vec3<f32>(0.137318972929847, 0.761241990602591,  0.101439036467562),
    vec3<f32>(0.11189821299995,  0.0767994186031903, 0.811302368396859)
  ));
  let outset = transpose(mat3x3<f32>(
    vec3<f32>( 1.1271005818144368, -0.11060664309660323, -0.016493938717834573),
    vec3<f32>(-0.1413297634984383,  1.157823702216272,   -0.016493938717834257),
    vec3<f32>(-0.14132976349843826,-0.11060664309660294,  1.2519364065950405)
  ));
  var v = inset * (to2020 * max(c * expVal, vec3<f32>(0.0)));
  v = log2(max(v, vec3<f32>(1e-10)));
  v = clamp((v - vec3<f32>(-12.47393)) / (4.026069 - (-12.47393)), vec3<f32>(0.0), vec3<f32>(1.0));
  v = outset * agxContrast(v);
  v = agxApplyLook(v, look);
  v = pow(max(v, vec3<f32>(0.0)), vec3<f32>(2.2));
  return to709 * v;
}

fn tonemapAces(c: vec3<f32>, expVal: f32) -> vec3<f32> {
  let m1 = mat3x3<f32>(
    vec3<f32>(0.59719, 0.07600, 0.02840),
    vec3<f32>(0.35458, 0.90834, 0.13383),
    vec3<f32>(0.04823, 0.01566, 0.83777)
  );
  let m2 = mat3x3<f32>(
    vec3<f32>(1.60475, -0.10208, -0.00327),
    vec3<f32>(-0.53108, 1.10813, -0.07276),
    vec3<f32>(-0.07367, -0.00605, 1.07602)
  );
  let v = m1 * max(c * (expVal / 0.6), vec3<f32>(0.0));
  let a = v * (v + 0.0245786) - 0.000090537;
  let b = v * (0.983729 * v + 0.4329510) + 0.238081;
  return m2 * (a / b);
}

// Khronos PBR Neutral (exact Blender 4.2+ Khronos PBR Neutral)
fn tonemapNeutral(c: vec3<f32>, expVal: f32) -> vec3<f32> {
  let startComp = 0.76;
  let desat = 0.15;
  var color = max(c * expVal, vec3<f32>(0.0));
  let x = min(color.x, min(color.y, color.z));
  let offset = select(0.04, x - 6.25 * x * x, x < 0.08);
  color = color - vec3<f32>(offset);
  let peak = max(color.x, max(color.y, color.z));
  if (peak < startComp) { return color; }
  let d = 1.0 - startComp;
  let newPeak = 1.0 - d * d / (peak + d - startComp);
  color = color * (newPeak / peak);
  let g = 1.0 - 1.0 / (desat * (peak - newPeak) + 1.0);
  return mix(color, vec3<f32>(newPeak), g);
}

fn oetf(x: vec3<f32>) -> vec3<f32> {
  let c = clamp(x, vec3<f32>(0.0), vec3<f32>(1.0));
  let lo = 12.92 * c;
  let hi = 1.055 * pow(c, vec3<f32>(1.0 / 2.4)) - 0.055;
  return select(hi, lo, c <= vec3<f32>(0.0031308));
}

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
  let baseMode = B.tonemapMode & 0xFFu;
  let agxLook = (B.tonemapMode >> 8u) & 0xFFu;
  var t = c * B.exposure;
  if (baseMode == 1u) { t = tonemapAces(c, B.exposure); }
  else if (baseMode == 2u) { t = tonemapAgx(c, B.exposure, agxLook); }
  else if (baseMode == 3u) { t = tonemapNeutral(c, B.exposure); }
  return vec4<f32>(oetf(t) * a, a);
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
  const maxArrayLayers = Math.max(1, Math.min(MAX_ATLAS_TEXTURES, Number(opts.maxArrayLayers) || MAX_ATLAS_TEXTURES));
  const maxVramBytes = Math.max(1024 * 1024, Number(opts.maxVramBytes) || 256 * 1024 * 1024);
  const tier2Dim = maxTexDim >= 1024 ? 1024 : 512;
  const tierDims = [256, 512, tier2Dim];
  const mipBytesForDim = (d) => Math.ceil(d * d * 4 * 1.334);

  const uniformData = new Float32Array(MAX_ATLAS_TEXTURES * 12);
  const rects = uniformData.subarray(0, MAX_ATLAS_TEXTURES * 4);
  for (let i = 0; i < MAX_ATLAS_TEXTURES; i++) rects[i * 4] = -1;

  const { items } = parseTextureAtlasInputs(textures, uniformData);
  const tiers = tierDims.map((dim) => ({ dim, mipCount: Math.floor(Math.log2(dim)) + 1, layers: [] }));
  if (items.length === 0) {
    return { tiers, uniformData, rects, count: 0, droppedCount: 0 };
  }

  const maxTotalLayers = maxArrayLayers * 3;
  const activeItems = items.length > maxTotalLayers ? items.slice(0, maxTotalLayers) : items;
  const droppedCount = items.length - activeItems.length;
  if (droppedCount > 0) {
    console.warn(`WebGPUPathTracer: ${droppedCount} texture(s) exceeded 3×maxArrayLayers (${maxTotalLayers}) limit and fell back to scalar material values.`);
  }

  for (const it of activeItems) {
    const m = Math.max(it.sw, it.sh);
    it.tierIdx = m <= 256 ? 0 : (m <= 512 ? 1 : 2);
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
  for (const it of activeItems) {
    const t = tiers[it.tierIdx];
    const layerIdx = t.layers.length;
    const mip0 = resampleTextureSquareRGBA8(src, it.offset, it.sw, it.sh, t.dim, it.ws, it.wt, it.nearest, it.srgb);
    const mips = generateMipChainRGBA8(mip0, t.dim, it.srgb);
    t.layers.push({ id: it.id, srgb: it.srgb, mips });

    const rb = it.id * 4;
    const maxMip = mips.length - 1;
    rects[rb] = it.tierIdx;
    rects[rb + 1] = layerIdx;
    rects[rb + 2] = (1 + maxMip) * (it.srgb ? 1 : -1);
    rects[rb + 3] = t.dim;
  }

  return { tiers, uniformData, rects, count: activeItems.length, droppedCount };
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

  constructor() {
    this.device = null;
    this.gpuInfo = null;
    this._deviceLost = false;
    this._deviceLostReason = '';
    this.format = 'bgra8unorm';
    this.canvas = null;
    this.ctx = null;
    this.kernel = null;
    this.width = 0;
    this.height = 0;
    this._renderWidth = 0;
    this._renderHeight = 0;
    this._upscaleActive = false;
    this._tracePipeline = null;
    this._tracePipelinePromise = null;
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
    this._restirPipelines = null;
    this._restirLayouts = null;
    this._restirGiPipelines = null;
    this._restirGiLayouts = null;
    this._waveCap = 0;
    this._lastIntegrator = 'wavefront';
    this._temporalPipeline = null;
    this._denoisePipeline = null;
    this._blitPipeline = null;
    this._buffers = {};
    this._textures = {};
    this._sampler = null;
    this._prevCam = null;
    this._prevUnjitteredCam = null;
    this._prevJitter = [0, 0];
    this._hasPrevHistory = false;
    this._hasUpscaleHistory = false;
    this._upscaleFrameIdx = 0;
    this._hasPrevRestir = false;
    this._hasPrevGi = false;
    this._restirLightSig = null;
    this._envLightHistorySig = null;
    this._hasEnvCdf = false;
    this._emissiveCount = 0;
    this._emissiveTexW = 2;
    this._lightBvhStats = { analyticNodeCount: 0, emissiveNodeCount: 0, distantCount: 0 };
    this._hasPrevTris = false;
    this._prevTriTexW = 1;
    this._hasTlas = false;
    this._sceneEmpty = false;
    this._instPerRow = 1;
    this._blasCache = new Map();
    this._tlasState = null;
    this._dummyKernelLoaded = false;
    this._lastUploadRecord = null;
    this._frameCounter = 0;
    this._sceneSig = null;
    this._shaderVmSig = null;
    this._hasAnyVm = false;
  }

  async _ensureTracePipeline() {
    if (this._tracePipeline) return this._tracePipeline;
    if (!this.device) throw new Error('WebGPUPathTracer: device not initialized');
    if (!this._tracePipelinePromise) {
      this._tracePipelinePromise = (async () => {
        const mod = this.device.createShaderModule({ label: 'trace', code: TRACE_WGSL });
        const info = await mod.getCompilationInfo();
        const errs = info.messages.filter((m) => m.type === 'error');
        if (errs.length) {
          const msg = errs.map((e) => `trace:${e.lineNum}:${e.linePos} ${e.message}`).join('\n');
          throw new Error(`WGSL compile error:\n${msg}`);
        }
        const pipe = await this.device.createComputePipelineAsync({
          layout: 'auto',
          compute: { module: mod, entryPoint: 'traceMain' },
        });
        this._tracePipeline = pipe;
        return pipe;
      })().catch((err) => {
        this._tracePipelinePromise = null;
        throw err;
      });
    }
    return this._tracePipelinePromise;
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
    this.device.addEventListener?.('uncapturederror', (ev) => {
      this._lastUncapturedError = String(ev?.error?.message || ev?.error || 'WebGPU uncaptured error');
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
    const [
      wfBuilt,
      restirBuilt,
      giBuilt,
      temporalPipe,
      denoisePipe,
      blitPipe,
    ] = await Promise.all([
      createWavefrontPipelines(this.device, compileAndCheck, wfStepBGL),
      createRestirDiPipelines(this.device, compileAndCheck),
      createRestirGiPipelines(this.device, compileAndCheck, wfStepBGL),
      compileAndCheck('svgf_temporal', SVGF_TEMPORAL_WGSL).then((tempMod) => this.device.createComputePipelineAsync({
        layout: 'auto',
        compute: { module: tempMod, entryPoint: 'temporalMain' },
      })),
      compileAndCheck('svgf_denoise', DENOISE_WGSL).then((denoiseMod) => this.device.createComputePipelineAsync({
        layout: 'auto',
        compute: { module: denoiseMod, entryPoint: 'denoiseStep' },
      })),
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

    this._tracePipeline = null;
    this._tracePipelinePromise = null;
    this._wfPipelines = wfBuilt.pipelines;
    this._wfLayouts = wfBuilt.layouts;
    this._wfSssPipe = null;
    this._wfSssPipePromise = null;
    this._wfVolumePipe = null;
    this._wfVolumeBGL = null;
    this._wfVolumePipePromise = null;
    this._restirPipelines = restirBuilt.pipelines;
    this._restirLayouts = restirBuilt.layouts;
    this._restirGiPipelines = giBuilt.pipelines;
    this._restirGiLayouts = giBuilt.layouts;
    this._temporalPipeline = temporalPipe;
    this._denoisePipeline = denoisePipe;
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
      size: 240,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    this._buffers.texRects = this.device.createBuffer({
      size: MAX_ATLAS_TEXTURES * 48,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    this._buffers.temporalUniform = this.device.createBuffer({
      size: 96,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    this._buffers.blitUniform = this.device.createBuffer({
      size: 32,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    this._buffers.restirDummy = this.device.createBuffer({
      size: 32,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });

    // Initialize default 1x1x1 dummy texture arrays & scalar textures so bindings are always valid
    this._uploadTexture2DArray('texArr0', null);
    this._uploadTexture2DArray('texArr1', null);
    this._uploadTexture2DArray('texArr2', null);
    this._uploadTexture2D('env', 1, 1, 'rgba32float', new Float32Array([0, 0, 0, 1]), 16);
    this._uploadTexture2D('envCdf', 1, 1, 'rg32float', new Float32Array([1, 0]), 8);
    this._uploadTexture2D('envRowCdf', 1, 1, 'r32float', new Float32Array([1]), 4);
    this._uploadTexture2D('emissive', 2, 1, 'rgba32float', new Float32Array(8), 16);
    this._uploadTexture2D('prevTri', 1, 1, 'rgba32float', new Float32Array([0, 0, 0, 0]), 16);
    this._uploadTexture2D('instTex', 12, 1, 'rgba32float', new Float32Array(48), 16);
    this._uploadTexture2D('shaderVmTex', 256, 1, 'rgba32float', new Float32Array(256 * 4), 16);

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
    const tex = this.device.createTexture({
      size: { width: tier.dim, height: tier.dim, depthOrArrayLayers: tier.layers.length },
      mipLevelCount: tier.mipCount,
      format: 'rgba8unorm',
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    });
    for (let layerIdx = 0; layerIdx < tier.layers.length; layerIdx++) {
      const mips = tier.layers[layerIdx].mips;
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

  _ensureBuffer(key, byteLength, usage) {
    const minSize = Math.max(16, Math.ceil(byteLength / 16) * 16);
    const limits = this.device?.limits;
    if (limits) {
      if (typeof limits.maxBufferSize === 'number' && minSize > limits.maxBufferSize) {
        throw new Error(`WebGPU buffer "${key}" (${minSize} B) exceeds device maxBufferSize (${limits.maxBufferSize} B).`);
      }
      if ((usage & GPUBufferUsage.STORAGE) && typeof limits.maxStorageBufferBindingSize === 'number' && minSize > limits.maxStorageBufferBindingSize) {
        throw new Error(`WebGPU storage buffer "${key}" (${minSize} B) exceeds maxStorageBufferBindingSize (${limits.maxStorageBufferBindingSize} B).`);
      }
    }
    const existing = this._buffers[key];
    if (existing && existing.size >= minSize && existing.size <= Math.max(minSize * 2, 1024 * 1024)) {
      return existing;
    }
    existing?.destroy();
    const buf = this.device.createBuffer({ size: minSize, usage });
    this._buffers[key] = buf;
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
      this.canvas = typeof document !== 'undefined'
        ? document.createElement('canvas')
        : new OffscreenCanvas(displayW, displayH);
    }
    this.canvas.width = displayW;
    this.canvas.height = displayH;
    this.ctx = this.canvas.getContext('webgpu');
    this.ctx.configure({
      device: this.device,
      format: this.format,
      alphaMode: 'premultiplied',
    });

    const n = renderW * renderH;
    const rw = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST;
    this._ensureBuffer('accum', n * 16, rw);
    this._ensureBuffer('gbuf', n * 64, rw);
    this._ensureBuffer('stateBuf', n * 16, rw);
    this._ensureBuffer('prevRad', n * 16, rw);
    this._ensureBuffer('prevGbuf', n * 64, rw);
    this._ensureBuffer('prevMom', n * 16, rw);
    this._ensureBuffer('curMom', n * 16, rw);
    this._ensureBuffer('denoiseA', n * 16, rw);
    this._ensureBuffer('denoiseB', n * 16, rw);

    if (upscaleActive) {
      this._textures.upscaleCur?.destroy?.();
      this._textures.upscalePrev?.destroy?.();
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
    } else {
      this._textures.upscaleCur?.destroy?.();
      this._textures.upscalePrev?.destroy?.();
      delete this._textures.upscaleCur;
      delete this._textures.upscalePrev;
    }

    this._prevCam = null;
    this._prevUnjitteredCam = null;
    this._prevJitter = [0, 0];
    this._hasPrevHistory = false;
    this._hasUpscaleHistory = false;
    this._upscaleFrameIdx = 0;
    this._hasPrevRestir = false;
    this._hasPrevGi = false;
  }

  resetHistory() {
    this._prevCam = null;
    this._prevUnjitteredCam = null;
    this._prevJitter = [0, 0];
    this._hasPrevHistory = false;
    this._hasUpscaleHistory = false;
    this._upscaleFrameIdx = 0;
    this._hasPrevRestir = false;
    this._hasPrevGi = false;
    this._restirLightSig = null;
    this._envLightHistorySig = null;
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

    let worldBvh = null;
    let builtTlas = null;

    if (isTlasMode) {
      if (packed.refitOnly) {
        if (!this._tlasState) {
          throw new Error('WebGPUPathTracer: TLAS refit requested before initial scene upload.');
        }
        if (packed.triCount > 0) {
          refitted = this.kernel.refitScene(packed);
          if (!refitted) {
            throw new Error('WebGPUPathTracer: refitScene failed for refitOnly payload (full scene reload required).');
          }
          worldBvh = this.kernel.exportBvh2ForGpu(shutter);
          if (!worldBvh) throw new Error('Failed to export Rust BVH2 for WebGPU TLAS world BLAS.');
        } else {
          this._ensureStubKernelForEnv(packed);
          refitted = true;
        }
        const prevMatrices = this._tlasState.curMatrices;
        const curMatrices = new Float32Array(packed.tlasRefit.instanceMatrices);
        builtTlas = buildTwoLevelSceneForGpu({
          worldBvh,
          blasList: this._tlasState.blasList,
          tlasSpec: { ...this._tlasState.baseSpec, instanceMatrices: curMatrices },
          prevMatrices,
          shutter,
        });
        this._tlasState.prevMatrices = prevMatrices;
        this._tlasState.curMatrices = curMatrices;
      } else {
        const contentKey = computePackedContentKey(packed);
        const sig = `${contentKey}:${envSig}:${vmSig}`;
        if (this._sceneSig === sig && this._tlasState && (packed.triCount === 0 || this.kernel.refitScene({ ...packed, refitOnly: true }))) {
          refitted = true;
          if (packed.triCount > 0) {
            worldBvh = this.kernel.exportBvh2ForGpu(shutter);
            if (!worldBvh) throw new Error('Failed to export Rust BVH2 for WebGPU TLAS world BLAS.');
          } else {
            this._ensureStubKernelForEnv(packed);
          }
          const prevMatrices = this._tlasState.curMatrices;
          const curMatrices = new Float32Array(packed.tlas.instanceMatrices);
          builtTlas = buildTwoLevelSceneForGpu({
            worldBvh,
            blasList: this._tlasState.blasList,
            tlasSpec: packed.tlas,
            prevMatrices,
            shutter,
          });
          this._tlasState.prevMatrices = prevMatrices;
          this._tlasState.curMatrices = curMatrices;
        } else {
          const kernelMats = withVmEmissiveHints(effectiveMats);
          const kernelPacked = kernelMats === effectiveMats ? packed : { ...packed, mats: kernelMats };
          if (packed.triCount > 0) {
            this._dummyKernelLoaded = false;
            this.kernel.loadScene(kernelPacked);
            worldBvh = this.kernel.exportBvh2ForGpu(shutter);
            if (!worldBvh) throw new Error('Failed to export Rust BVH2 for WebGPU TLAS world BLAS.');
          } else {
            this._ensureStubKernelForEnv(kernelPacked);
          }

          if (this._blasCache.size > 256) this._blasCache.clear();
          const builtBlasList = [];
          for (const blasSpec of packed.tlas.blasList) {
            const cacheKey = blasSpec.matSig ? `${blasSpec.key}|mids:${blasSpec.matSig}` : blasSpec.key;
            let cached = this._blasCache.get(cacheKey);
            if (!cached) {
              cached = buildBlasForMesh(blasSpec);
              this._blasCache.set(cacheKey, cached);
            }
            builtBlasList.push(cached);
          }

          const curMatrices = new Float32Array(packed.tlas.instanceMatrices);
          builtTlas = buildTwoLevelSceneForGpu({
            worldBvh,
            blasList: builtBlasList,
            tlasSpec: packed.tlas,
            prevMatrices: null,
            shutter,
          });
          this._tlasState = {
            baseSpec: packed.tlas,
            blasList: builtBlasList,
            curMatrices,
            prevMatrices: null,
          };
          this._sceneSig = null;
          pendingSig = sig;
          this.resetHistory();
          blasRebuilt = true;
        }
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
      worldBvh = this.kernel.exportBvh2ForGpu(shutter);
      if (!worldBvh) throw new Error('Failed to export Rust BVH2 for WebGPU.');
    }

    let gpuNodesU32 = null;
    let gpuNodeCount = 0;
    let bvh2NodeCount = 0;
    let rootMin = null;
    let rootMax = null;
    if (builtTlas) {
      gpuNodesU32 = builtTlas.nodesU32;
      gpuNodeCount = builtTlas.totalNodeCount;
      bvh2NodeCount = builtTlas.bvh2NodeCount || 0;
      rootMin = builtTlas.rootMin;
      rootMax = builtTlas.rootMax;
    } else {
      const wNodeCount = worldBvh.nodeCount ?? Math.floor((worldBvh.nodesF32?.length || 0) / 8);
      const worldCwbvh = collapseBvh2ToCwbvh(worldBvh.nodesF32, wNodeCount);
      gpuNodesU32 = worldCwbvh.nodesU32;
      gpuNodeCount = worldCwbvh.nodeCount;
      bvh2NodeCount = worldCwbvh.bvh2NodeCount;
      rootMin = worldCwbvh.rootMin;
      rootMax = worldCwbvh.rootMax;
    }

    const gpuGeomF32 = builtTlas ? builtTlas.triGeomF32 : worldBvh.triGeomF32;
    const gpuAttrF32 = builtTlas ? builtTlas.triAttrF32 : (worldBvh.triAttrF32 || worldBvh.triNormF32);
    const gpuTriCount = builtTlas ? builtTlas.totalTriCount : worldBvh.triCount;

    if (rootMin && rootMax && Number.isFinite(rootMin[0]) && Number.isFinite(rootMax[0])) {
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
      this._sceneEps = 1e-5;
    }

    const lightsArr = packed.lights?.byteLength ? packed.lights : new Float32Array(16);
    const hasWorldTris = packed.triCount > 0 && worldBvh && worldBvh.triCount > 0;
    const emCdf = hasWorldTris ? this.kernel.exportEmissiveCdfForGpu() : null;
    const prevTris = hasWorldTris ? this.kernel.exportPrevTrisForGpu() : null;
    const maxLightTexW = Math.min(2048, this.device?.limits?.maxTextureDimension2D || 2048);
    const lightBvh = buildSceneLightBvhTexture({
      lightsF32: lightsArr,
      emCdfF32: emCdf?.dataF32 || null,
      emCount: emCdf?.count || 0,
      triGeomF32: hasWorldTris ? worldBvh.triGeomF32 : null,
      triAttrF32: hasWorldTris ? worldBvh.triAttrF32 : null,
      prevGeomF32: prevTris?.prevGeomF32 || null,
      worldTriCount: hasWorldTris ? worldBvh.triCount : 0,
      maxTexDim: maxLightTexW,
    });

    let gpuAttrUpload = gpuAttrF32;
    if (lightBvh.emCount > 0 && gpuAttrF32?.length) {
      gpuAttrUpload = builtTlas ? gpuAttrF32 : new Float32Array(gpuAttrF32);
      const clearCount = Math.min(worldBvh.triCount, Math.floor(gpuAttrUpload.length / 28));
      for (let i = 0; i < clearCount; i++) gpuAttrUpload[i * 28 + 18] = 0;
      for (let ei = 0; ei < lightBvh.emCount; ei++) {
        const ti = lightBvh.emTriIndices[ei];
        if (ti < clearCount) gpuAttrUpload[ti * 28 + 18] = ei + 1;
      }
    }

    const ro = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST;
    const bNodes = this._ensureBuffer('bvhNodes', gpuNodesU32.byteLength, ro);
    const bGeom = this._ensureBuffer('triGeom', gpuGeomF32.byteLength, ro);
    const bAttr = this._ensureBuffer('triAttr', gpuAttrUpload.byteLength, ro);
    this.device.queue.writeBuffer(bNodes, 0, gpuNodesU32);
    this.device.queue.writeBuffer(bGeom, 0, gpuGeomF32);
    this.device.queue.writeBuffer(bAttr, 0, gpuAttrUpload);

    if (builtTlas) {
      this._uploadTexture2D('instTex', builtTlas.instTexW, builtTlas.instTexH, 'rgba32float', builtTlas.instTexF32, 16);
      this._hasTlas = builtTlas.instanceCount > 0;
      this._sceneEmpty = builtTlas.instanceCount === 0;
      this._instPerRow = builtTlas.instPerRow;
    } else {
      if (this._hasTlas || this._sceneEmpty) {
        this._uploadTexture2D('instTex', 12, 1, 'rgba32float', new Float32Array(48), 16);
      }
      this._hasTlas = false;
      this._sceneEmpty = false;
      this._instPerRow = 1;
    }

    // Upload Unified Power + Orientation-Cone Light BVH texture (analytic + distant + emissive + MIS bit-trails)
    this._uploadTexture2D('emissive', lightBvh.texW, lightBvh.texH, 'rgba32float', lightBvh.texData, 16);
    this._emissiveCount = lightBvh.emCount;
    this._emissiveTexW = lightBvh.texW;
    this._lightBvhStats = lightBvh.stats;

    // Upload Previous-Frame BVH-ordered triangles for Per-Vertex SVGF Motion Vectors & Deformation Motion Blur
    if (prevTris && prevTris.triCount === worldBvh.triCount && prevTris.triCount > 0) {
      const nTexels = prevTris.triCount * 3;
      const pw = Math.min(2048, nTexels);
      const ph = Math.ceil(nTexels / pw);
      const padded = new Float32Array(pw * ph * 4);
      padded.set(prevTris.prevGeomF32);
      this._uploadTexture2D('prevTri', pw, ph, 'rgba32float', padded, 16);
      this._hasPrevTris = true;
      this._prevTriTexW = pw;
    } else {
      this._uploadTexture2D('prevTri', 1, 1, 'rgba32float', new Float32Array([0, 0, 0, 0]), 16);
      this._hasPrevTris = false;
      this._prevTriTexW = 1;
    }

    if (vmPack && this._shaderVmSig !== vmPack.sig) {
      this._uploadTexture2D('shaderVmTex', vmPack.width, vmPack.height, 'rgba32float', vmPack.texData, 16);
      this._shaderVmSig = vmPack.sig;
    }

    if (!packed.refitOnly && !refitted && effectiveMats) {
      const nMats = Math.max(1, Math.floor(effectiveMats.length / MAT_STRIDE));
      const gpuMats = effectiveMats.length === nMats * MAT_STRIDE
        ? effectiveMats
        : effectiveMats.subarray(0, nMats * MAT_STRIDE);
      const bMats = this._ensureBuffer('materials', Math.max(192, gpuMats.byteLength), ro);
      this.device.queue.writeBuffer(bMats, 0, gpuMats);
    }

    if (!packed.refitOnly && !refitted) {
      // Upload Tiered Texture2DArrays (256, 512, 1024) with linear-space mipmaps for Ray-Cone LOD
      const maxDim = Math.min(MAX_ATLAS_DIM, this.device?.limits?.maxTextureDimension2D || MAX_ATLAS_DIM);
      const maxArrayLayers = Math.min(MAX_ATLAS_TEXTURES, this.device?.limits?.maxTextureArrayLayers || MAX_ATLAS_TEXTURES);
      const tiered = buildTieredTextureArrays(effectiveTextures, { maxTextureDim: maxDim, maxArrayLayers });
      this._uploadTexture2DArray('texArr0', tiered.tiers[0]);
      this._uploadTexture2DArray('texArr1', tiered.tiers[1]);
      this._uploadTexture2DArray('texArr2', tiered.tiers[2]);
      this.device.queue.writeBuffer(this._buffers.texRects, 0, tiered.uniformData || tiered.rects);
    }

    const bLights = this._ensureBuffer('lights', lightsArr.byteLength, ro);
    this.device.queue.writeBuffer(bLights, 0, lightsArr);

    if (!packed.refitOnly && !refitted) {
      // Upload HDRI equirect texture + Rust-computed 2D Importance Sampling CDF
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
          this._uploadTexture2D('envCdf', ew, eh, 'rg32float', cdf.colCdfPdfF32, 8);
          this._uploadTexture2D('envRowCdf', eh, 1, 'r32float', cdf.rowCdfF32, 4);
          this._hasEnvCdf = true;
        } else {
          this._hasEnvCdf = false;
        }
      } else {
        this._uploadTexture2D('env', 1, 1, 'rgba32float', new Float32Array([0, 0, 0, 1]), 16);
        this._uploadTexture2D('envCdf', 1, 1, 'rg32float', new Float32Array([1, 0]), 8);
        this._uploadTexture2D('envRowCdf', 1, 1, 'r32float', new Float32Array([1]), 4);
        this._hasEnvCdf = false;
      }
    }

    if (pendingSig !== null) {
      this._sceneSig = pendingSig;
    }
    const numLightsCount = Math.floor((packed.lights?.length || 0) / 16);
    const instMats = packed.tlasRefit?.instanceMatrices || packed.tlas?.instanceMatrices || null;
    const nextLightSig = computeRestirTemporalContentSig({
      lightsF32: packed.lights,
      emCdfF32: emCdf?.dataF32 || null,
      posF32: packed.pos || null,
      instanceMatricesF32: instMats,
      matsF32: effectiveMats || packed.mats || null,
      envParamsF32: packed.env?.params || null,
      numLights: numLightsCount,
      emCount: this._emissiveCount,
      triCount: worldBvh?.triCount || 0,
      hasTlas: this._hasTlas,
      sceneSig: `${this._sceneSig || ''}:${this._shaderVmSig || ''}`,
      envSig,
    });
    if (this._restirLightSig !== nextLightSig) {
      this._hasPrevRestir = false;
      this._hasPrevGi = false;
      this._restirLightSig = nextLightSig;
    }
    const nextEnvLightSig = `${envSig || ''}:${fnv1aFloat32(packed.env?.params || null)}:${fnv1aFloat32(packed.lights)}:${fnv1aFloat32(emCdf?.dataF32 || null)}:${this._shaderVmSig || ''}`;
    if (this._envLightHistorySig !== nextEnvLightSig) {
      this._hasPrevHistory = false;
      this._envLightHistorySig = nextEnvLightSig;
    }
    const result = {
      refitted,
      nodeCount: gpuNodeCount,
      bvh2NodeCount,
      bvhFormat: 'cwbvh8',
      triCount: gpuTriCount,
      hasTlas: this._hasTlas,
      instanceCount: builtTlas ? builtTlas.instanceCount : 0,
      uniqueBlasCount: builtTlas ? builtTlas.uniqueBlasCount : 0,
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
    this._ensureBuffer('wfRayQueue', 2 * waveCap * 4, rw);
    this._ensureBuffer('wfShadowBuf', 3 * waveCap * WF_SHADOW_VEC4_PER_RAY * 16, rw);
    this._ensureBuffer('wfCtrl', WF_CTRL_BYTES, rw);
    this._ensureBuffer('wfIndirect', WF_INDIRECT_BYTES, rw | GPUBufferUsage.INDIRECT);
    this._waveCap = waveCap;
    const mb = Math.max(1, Math.round(Number(maxBounces) || 1));
    const stepAlign = Math.max(256, this.device?.limits?.minUniformBufferOffsetAlignment || 256);
    const perSampleSlots = 1 + (mb + 1) + 1;
    const totalSlots = 8 + Math.max(1, batchSpp) * perSampleSlots;
    this._ensureBuffer('wfStep', totalSlots * stepAlign, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
    return stepAlign;
  }

  _ensureRestirBuffers(nPix, spatialPasses = 1) {
    const rw = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST;
    const clampedSpatial = Math.max(0, Math.min(2, Math.round(Number(spatialPasses) || 0)));
    this._ensureBuffer('restirSurf', nPix * RESTIR_SURF_BYTES_PER_PIXEL, rw);
    this._ensureBuffer('restirRes', nPix * RESTIR_SURF_BYTES_PER_PIXEL, rw);
    this._ensureBuffer('restirPrev', nPix * RESTIR_PREV_BYTES_PER_PIXEL, rw);
    const paramAlign = Math.max(256, this.device?.limits?.minUniformBufferOffsetAlignment || 256);
    const totalSlots = 4 + clampedSpatial;
    this._ensureBuffer('restirParam', totalSlots * paramAlign, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
    return paramAlign;
  }

  _ensureRestirGiBuffers(nPix, spatialPasses = 2) {
    const rw = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST;
    const clampedSpatial = Math.max(0, Math.min(2, Math.round(Number(spatialPasses) || 0)));
    this._ensureBuffer('restirSurf', nPix * RESTIR_SURF_BYTES_PER_PIXEL, rw);
    this._ensureBuffer('giRes', nPix * RESTIR_GI_RES_BYTES_PER_PIXEL * 2, rw);
    this._ensureBuffer('giPrev', nPix * RESTIR_GI_PREV_BYTES_PER_PIXEL, rw);
    this._ensureBuffer('giDirect', nPix * RESTIR_GI_DIRECT_BYTES_PER_PIXEL, rw);
    const paramAlign = Math.max(256, this.device?.limits?.minUniformBufferOffsetAlignment || 256);
    const totalSlots = 4 + clampedSpatial;
    this._ensureBuffer('giParam', totalSlots * paramAlign, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
    return paramAlign;
  }

  _createRestirBindGroups() {
    const L = this._restirLayouts;
    const B = this._buffers;
    const T = this._textures;
    const arr0View = T.texArr0.createView({ dimension: '2d-array' });
    const arr1View = T.texArr1.createView({ dimension: '2d-array' });
    const arr2View = T.texArr2.createView({ dimension: '2d-array' });
    const emissiveView = T.emissive.createView();
    const prevTriView = T.prevTri.createView();
    const instView = T.instTex.createView();
    const shaderVmView = T.shaderVmTex.createView();

    const commonTexEntries = (base, withEmissive) => {
      const list = [
        { binding: base, resource: { buffer: B.texRects } },
        { binding: base + 1, resource: arr0View },
        { binding: base + 2, resource: this._sampler },
      ];
      let b = base + 3;
      if (withEmissive) list.push({ binding: b++, resource: emissiveView });
      list.push(
        { binding: b++, resource: prevTriView },
        { binding: b++, resource: arr1View },
        { binding: b++, resource: arr2View },
        { binding: b++, resource: this._clampSampler },
        { binding: b++, resource: this._repeatClampSampler },
        { binding: b++, resource: this._clampRepeatSampler },
        { binding: b++, resource: instView },
        { binding: b++, resource: shaderVmView },
      );
      return list;
    };

    return {
      restirParamBG: this.device.createBindGroup({
        layout: L.restirParamBGL,
        entries: [{ binding: 0, resource: { buffer: B.restirParam, offset: 0, size: RESTIR_PARAM_BYTES } }],
      }),
      initBG: this.device.createBindGroup({
        layout: L.initBGL,
        entries: [
          { binding: 0, resource: { buffer: B.uniform } },
          { binding: 1, resource: { buffer: B.bvhNodes } },
          { binding: 2, resource: { buffer: B.triGeom } },
          { binding: 3, resource: { buffer: B.triAttr } },
          { binding: 4, resource: { buffer: B.materials } },
          { binding: 5, resource: { buffer: B.lights } },
          { binding: 6, resource: { buffer: B.restirSurf } },
          { binding: 7, resource: { buffer: B.restirRes } },
          { binding: 8, resource: { buffer: B.stateBuf } },
          ...commonTexEntries(9, true),
        ],
      }),
      temporalBG: this.device.createBindGroup({
        layout: L.temporalBGL,
        entries: [
          { binding: 0, resource: { buffer: B.uniform } },
          { binding: 1, resource: { buffer: B.bvhNodes } },
          { binding: 2, resource: { buffer: B.triGeom } },
          { binding: 3, resource: { buffer: B.triAttr } },
          { binding: 4, resource: { buffer: B.materials } },
          { binding: 5, resource: { buffer: B.lights } },
          { binding: 6, resource: { buffer: B.restirSurf } },
          { binding: 7, resource: { buffer: B.restirRes } },
          { binding: 8, resource: { buffer: B.restirPrev } },
          ...commonTexEntries(9, false),
        ],
      }),
      spatialBG: this.device.createBindGroup({
        layout: L.spatialBGL,
        entries: [
          { binding: 0, resource: { buffer: B.uniform } },
          { binding: 1, resource: { buffer: B.bvhNodes } },
          { binding: 2, resource: { buffer: B.triGeom } },
          { binding: 3, resource: { buffer: B.triAttr } },
          { binding: 4, resource: { buffer: B.materials } },
          { binding: 5, resource: { buffer: B.lights } },
          { binding: 6, resource: { buffer: B.restirSurf } },
          { binding: 7, resource: { buffer: B.restirRes } },
          ...commonTexEntries(8, false),
        ],
      }),
      shadeBG: this.device.createBindGroup({
        layout: L.shadeBGL,
        entries: [
          { binding: 0, resource: { buffer: B.uniform } },
          { binding: 1, resource: { buffer: B.bvhNodes } },
          { binding: 2, resource: { buffer: B.triGeom } },
          { binding: 3, resource: { buffer: B.triAttr } },
          { binding: 4, resource: { buffer: B.materials } },
          { binding: 5, resource: { buffer: B.lights } },
          { binding: 6, resource: { buffer: B.restirSurf } },
          { binding: 7, resource: { buffer: B.restirRes } },
          { binding: 8, resource: { buffer: B.restirPrev } },
          ...commonTexEntries(9, true),
        ],
      }),
    };
  }

  _createRestirGiBindGroups() {
    const L = this._restirGiLayouts;
    const B = this._buffers;
    const T = this._textures;
    const arr0View = T.texArr0.createView({ dimension: '2d-array' });
    const arr1View = T.texArr1.createView({ dimension: '2d-array' });
    const arr2View = T.texArr2.createView({ dimension: '2d-array' });
    const prevTriView = T.prevTri.createView();
    const instView = T.instTex.createView();
    const shaderVmView = T.shaderVmTex.createView();

    const commonTexEntries = (base) => [
      { binding: base, resource: { buffer: B.texRects } },
      { binding: base + 1, resource: arr0View },
      { binding: base + 2, resource: this._sampler },
      { binding: base + 3, resource: prevTriView },
      { binding: base + 4, resource: arr1View },
      { binding: base + 5, resource: arr2View },
      { binding: base + 6, resource: this._clampSampler },
      { binding: base + 7, resource: this._repeatClampSampler },
      { binding: base + 8, resource: this._clampRepeatSampler },
      { binding: base + 9, resource: instView },
      { binding: base + 10, resource: shaderVmView },
    ];

    return {
      giParamBG: this.device.createBindGroup({
        layout: L.giParamBGL,
        entries: [{ binding: 0, resource: { buffer: B.giParam, offset: 0, size: RESTIR_GI_PARAM_BYTES } }],
      }),
      captureBG: this.device.createBindGroup({
        layout: L.captureBGL,
        entries: [
          { binding: 0, resource: { buffer: B.uniform } },
          { binding: 1, resource: { buffer: B.gbuf } },
          { binding: 2, resource: { buffer: B.stateBuf } },
          { binding: 3, resource: { buffer: B.wfPool } },
          { binding: 4, resource: { buffer: B.restirRes || B.restirDummy } },
          { binding: 5, resource: { buffer: B.restirSurf } },
          { binding: 6, resource: { buffer: B.giRes } },
          { binding: 7, resource: { buffer: B.giDirect } },
          { binding: 8, resource: { buffer: B.materials } },
        ],
      }),
      temporalBG: this.device.createBindGroup({
        layout: L.temporalBGL,
        entries: [
          { binding: 0, resource: { buffer: B.uniform } },
          { binding: 1, resource: { buffer: B.bvhNodes } },
          { binding: 2, resource: { buffer: B.triGeom } },
          { binding: 3, resource: { buffer: B.triAttr } },
          { binding: 4, resource: { buffer: B.materials } },
          { binding: 5, resource: { buffer: B.restirSurf } },
          { binding: 6, resource: { buffer: B.giRes } },
          { binding: 7, resource: { buffer: B.giPrev } },
          ...commonTexEntries(8),
        ],
      }),
      spatialBG: this.device.createBindGroup({
        layout: L.spatialBGL,
        entries: [
          { binding: 0, resource: { buffer: B.uniform } },
          { binding: 1, resource: { buffer: B.bvhNodes } },
          { binding: 2, resource: { buffer: B.triGeom } },
          { binding: 3, resource: { buffer: B.triAttr } },
          { binding: 4, resource: { buffer: B.materials } },
          { binding: 5, resource: { buffer: B.restirSurf } },
          { binding: 6, resource: { buffer: B.giRes } },
          ...commonTexEntries(7),
        ],
      }),
      shadeBG: this.device.createBindGroup({
        layout: L.shadeBGL,
        entries: [
          { binding: 0, resource: { buffer: B.uniform } },
          { binding: 1, resource: { buffer: B.bvhNodes } },
          { binding: 2, resource: { buffer: B.triGeom } },
          { binding: 3, resource: { buffer: B.triAttr } },
          { binding: 4, resource: { buffer: B.materials } },
          { binding: 5, resource: { buffer: B.restirSurf } },
          { binding: 6, resource: { buffer: B.giRes } },
          { binding: 7, resource: { buffer: B.giPrev } },
          ...commonTexEntries(8),
        ],
      }),
      accumBG: this.device.createBindGroup({
        layout: L.accumBGL,
        entries: [
          { binding: 0, resource: { buffer: B.uniform } },
          { binding: 1, resource: { buffer: B.accum } },
          { binding: 2, resource: { buffer: B.gbuf } },
          { binding: 3, resource: { buffer: B.stateBuf } },
          { binding: 4, resource: { buffer: B.giDirect } },
          { binding: 5, resource: { buffer: B.giRes } },
        ],
      }),
    };
  }

  _createWavefrontBindGroups() {
    const L = this._wfLayouts;
    const B = this._buffers;
    const T = this._textures;
    const arr0View = T.texArr0.createView({ dimension: '2d-array' });
    const arr1View = T.texArr1.createView({ dimension: '2d-array' });
    const arr2View = T.texArr2.createView({ dimension: '2d-array' });
    const envView = T.env.createView();
    const envCdfView = T.envCdf.createView();
    const envRowCdfView = T.envRowCdf.createView();
    const emissiveView = T.emissive.createView();
    const prevTriView = T.prevTri.createView();
    const instView = T.instTex.createView();
    const shaderVmView = T.shaderVmTex.createView();

    return {
      wfStepBG: this.device.createBindGroup({
        layout: L.wfStepBGL,
        entries: [{ binding: 0, resource: { buffer: B.wfStep, offset: 0, size: 32 } }],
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
          { binding: 1, resource: { buffer: B.bvhNodes } },
          { binding: 2, resource: { buffer: B.accum } },
          { binding: 3, resource: { buffer: B.gbuf } },
          { binding: 4, resource: { buffer: B.stateBuf } },
          { binding: 5, resource: { buffer: B.wfPool } },
          { binding: 6, resource: { buffer: B.wfRayQueue } },
          { binding: 7, resource: { buffer: B.wfCtrl } },
          { binding: 8, resource: envView },
        ],
      }),
      intersectBG: this.device.createBindGroup({
        layout: L.intersectBGL,
        entries: [
          { binding: 0, resource: { buffer: B.uniform } },
          { binding: 1, resource: { buffer: B.bvhNodes } },
          { binding: 2, resource: { buffer: B.triGeom } },
          { binding: 3, resource: { buffer: B.wfPool } },
          { binding: 4, resource: { buffer: B.wfRayQueue } },
          { binding: 5, resource: { buffer: B.wfCtrl } },
          { binding: 6, resource: prevTriView },
          { binding: 7, resource: instView },
        ],
      }),
      shadeBG: this.device.createBindGroup({
        layout: L.shadeBGL,
        entries: [
          { binding: 0, resource: { buffer: B.uniform } },
          { binding: 1, resource: { buffer: B.triGeom } },
          { binding: 2, resource: { buffer: B.triAttr } },
          { binding: 3, resource: { buffer: B.materials } },
          { binding: 4, resource: { buffer: B.lights } },
          { binding: 5, resource: { buffer: B.wfPool } },
          { binding: 6, resource: { buffer: B.wfRayQueue } },
          { binding: 7, resource: { buffer: B.wfShadowBuf } },
          { binding: 8, resource: { buffer: B.wfCtrl } },
          { binding: 9, resource: { buffer: B.texRects } },
          { binding: 10, resource: arr0View },
          { binding: 11, resource: this._sampler },
          { binding: 12, resource: envView },
          { binding: 13, resource: envCdfView },
          { binding: 14, resource: envRowCdfView },
          { binding: 15, resource: emissiveView },
          { binding: 16, resource: prevTriView },
          { binding: 17, resource: arr1View },
          { binding: 18, resource: arr2View },
          { binding: 19, resource: this._clampSampler },
          { binding: 20, resource: this._repeatClampSampler },
          { binding: 21, resource: this._clampRepeatSampler },
          { binding: 22, resource: instView },
          { binding: 23, resource: shaderVmView },
        ],
      }),
      shadowBG: this.device.createBindGroup({
        layout: L.shadowBGL,
        entries: [
          { binding: 0, resource: { buffer: B.uniform } },
          { binding: 1, resource: { buffer: B.bvhNodes } },
          { binding: 2, resource: { buffer: B.triGeom } },
          { binding: 3, resource: { buffer: B.triAttr } },
          { binding: 4, resource: { buffer: B.materials } },
          { binding: 5, resource: { buffer: B.wfShadowBuf } },
          { binding: 6, resource: { buffer: B.wfPool } },
          { binding: 7, resource: { buffer: B.wfCtrl } },
          { binding: 8, resource: { buffer: B.texRects } },
          { binding: 9, resource: arr0View },
          { binding: 10, resource: this._sampler },
          { binding: 11, resource: prevTriView },
          { binding: 12, resource: arr1View },
          { binding: 13, resource: arr2View },
          { binding: 14, resource: this._clampSampler },
          { binding: 15, resource: this._repeatClampSampler },
          { binding: 16, resource: this._clampRepeatSampler },
          { binding: 17, resource: instView },
          { binding: 18, resource: shaderVmView },
        ],
      }),
      accumBG: this.device.createBindGroup({
        layout: L.accumBGL,
        entries: [
          { binding: 0, resource: { buffer: B.uniform } },
          { binding: 1, resource: { buffer: B.accum } },
          { binding: 2, resource: { buffer: B.gbuf } },
          { binding: 3, resource: { buffer: B.stateBuf } },
          { binding: 4, resource: { buffer: B.wfPool } },
          { binding: 5, resource: { buffer: B.restirRes || B.restirDummy } },
        ],
      }),
    };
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
      restirCandidates = 32,
      restirSpatialPasses = 2,
      restirSpatialNeighbors = 5,
      restirSpatialRadius = 20,
      restirGi = 'auto',
      restirGiSpatialPasses = 2,
      restirGiSpatialNeighbors = 5,
      restirGiSpatialRadius = 24,
      restirGiMaxTemporalM = 20,
      restirGiMaxJacobian = 10.0,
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
    const upCfg = resolveUpscaleConfig({ width, height, renderScale, upscale, upscaleSharpness });
    const rw = upCfg.renderWidth;
    const rh = upCfg.renderHeight;
    const dw = upCfg.displayWidth;
    const dh = upCfg.displayHeight;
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
    const integrator = (integratorOpt === 'megakernel' && !this._hasAnyVm && !sceneHasSss && !sceneHasVolume) || !this._wfPipelines
      ? 'megakernel'
      : 'wavefront';
    this._lastIntegrator = integrator;
    const wfSssPipe = (integrator === 'wavefront' && sceneHasSss) ? await this._ensureWfSssPipeline() : null;
    const wfVolBuilt = (integrator === 'wavefront' && sceneHasVolume) ? await this._ensureWfVolumePipeline() : null;
    const wfVolumePipe = wfVolBuilt?.pipeline || null;

    // Pack Trace Uniforms (240 bytes, including chunk, emissive/prevTri slots & sceneEps)
    const uBuf = new ArrayBuffer(240);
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
    // 10..11: dims & counts (u32), 13: extra, 14: miscF2 (sceneEps)
    u32.set([rw, rh, samples, maxBounces], 40);
    u32.set([seed >>> 0, Math.floor((packed.lights?.length || 0) / 16), packed.env?.w || 0, packed.env?.h || 0], 44);
    u32.set([this._emissiveCount, this._emissiveTexW, this._hasPrevTris ? 1 : 0, this._prevTriTexW], 52);
    const tlasMode = this._sceneEmpty ? -1 : (this._hasTlas ? 1 : 0);
    const pxFilterScale = useJitter ? Math.max(0.25, Math.min(1.0, rw / dw)) : 1.0;
    f32.set([this._sceneEps || 1e-5, tlasMode, this._instPerRow || 1, pxFilterScale], 56);

    const wx = Math.ceil(rw / 8);
    const wy = Math.ceil(rh / 8);
    const nPix = rw * rh;
    const schedule = computeChunkSchedule(samples, samplesPerChunk);

    let traceBG = null;
    let wfBindGroups = null;
    let wfVolumeBG = null;
    let restirBindGroups = null;
    let giBindGroups = null;
    let wfWaveCap = 0;
    let wfStepAlign = 256;
    let restirParamAlign = 256;
    let giParamAlign = 256;
    const numAnalyticLights = Math.floor((packed.lights?.length || 0) / 16);
    const hasAnalyticLights = numAnalyticLights > 0;
    const hasEmissiveLights = this._emissiveCount > 0;
    const hasHdriLights = Boolean(this._hasEnvCdf && (ep?.[0] || 0) > 0);
    const maxSbb = this.device?.limits?.maxStorageBufferBindingSize || (128 * 1024 * 1024);
    const gpuTier = this.gpuInfo?.tier || '';
    const restirDiActive = Boolean(
      !sceneHasVolume &&
      this._restirPipelines &&
      shouldEnableRestirDi({
        integrator,
        restirDiOpt: restirDi,
        numAnalytic: numAnalyticLights,
        numEmissive: this._emissiveCount,
        aperture: cam[12],
        shutter: shutterVal,
        pixelCount: nPix,
        maxStorageBindingSize: maxSbb,
        gpuTier,
      })
    );
    const restirGiActive = Boolean(
      !sceneHasVolume &&
      this._restirGiPipelines &&
      shouldEnableRestirGi({
        integrator,
        restirGiOpt: restirGi,
        maxBounces,
        aperture: cam[12],
        shutter: shutterVal,
        pixelCount: nPix,
        maxStorageBindingSize: maxSbb,
        gpuTier,
      })
    );
    const enableTemporalRestir = Boolean(restirDiActive && temporal && this._hasPrevRestir && usePrevCam);
    const enableTemporalGi = Boolean(restirGiActive && temporal && this._hasPrevGi && usePrevCam);
    const clampedRestirSpatial = Math.max(0, Math.min(2, Math.round(Number(restirSpatialPasses) || 0)));
    const clampedGiSpatial = Math.max(0, Math.min(2, Math.round(Number(restirGiSpatialPasses) || 0)));
    const restirFinalBank = ((enableTemporalRestir ? 1 : 0) + clampedRestirSpatial) & 1;
    const restirDirectBank = restirFinalBank ^ 1;
    const giFlagBit = restirGiActive ? 4 : 0;
    const chunkRestirFlags = (restirDiActive ? (1 | (restirDirectBank << 1)) : 0) | giFlagBit;

    if (integrator === 'wavefront') {
      wfWaveCap = computeWaveTileCap(nPix, maxSbb, _waveCapOverride);
      const maxBatchSpp = schedule.reduce((m, c) => Math.max(m, c.sampleEnd - c.sampleStart), 1);
      wfStepAlign = this._ensureWavefrontBuffers(wfWaveCap, maxBatchSpp, maxBounces);
      if (restirDiActive) {
        restirParamAlign = this._ensureRestirBuffers(nPix, clampedRestirSpatial);
        restirBindGroups = this._createRestirBindGroups();
      }
      if (restirGiActive) {
        giParamAlign = this._ensureRestirGiBuffers(nPix, clampedGiSpatial);
        giBindGroups = this._createRestirGiBindGroups();
      }
      wfBindGroups = this._createWavefrontBindGroups();
      if (wfVolBuilt) {
        this.device.queue.writeBuffer(this._buffers.volumeUniform, 0, packVolumeUniforms(packed.volume));
        wfVolumeBG = this.device.createBindGroup({
          layout: wfVolBuilt.volumeBGL,
          entries: [
            { binding: 0, resource: { buffer: this._buffers.uniform } },
            { binding: 1, resource: { buffer: this._buffers.bvhNodes } },
            { binding: 2, resource: { buffer: this._buffers.triGeom } },
            { binding: 3, resource: { buffer: this._buffers.lights } },
            { binding: 4, resource: { buffer: this._buffers.wfPool } },
            { binding: 5, resource: { buffer: this._buffers.wfRayQueue } },
            { binding: 6, resource: { buffer: this._buffers.wfCtrl } },
            { binding: 7, resource: { buffer: this._buffers.volumeUniform } },
            { binding: 8, resource: this._textures.emissive.createView() },
            { binding: 9, resource: this._textures.env.createView() },
            { binding: 10, resource: this._textures.prevTri.createView() },
            { binding: 11, resource: this._textures.instTex.createView() },
          ],
        });
      }
    } else {
      // Megakernel fallback bind group (lazy-compiled only for legacy non-VM parity paths)
      await this._ensureTracePipeline();
      traceBG = this.device.createBindGroup({
        layout: this._tracePipeline.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: this._buffers.uniform } },
          { binding: 1, resource: { buffer: this._buffers.bvhNodes } },
          { binding: 2, resource: { buffer: this._buffers.triGeom } },
          { binding: 3, resource: { buffer: this._buffers.triAttr } },
          { binding: 4, resource: { buffer: this._buffers.materials } },
          { binding: 5, resource: { buffer: this._buffers.lights } },
          { binding: 6, resource: { buffer: this._buffers.accum } },
          { binding: 7, resource: { buffer: this._buffers.gbuf } },
          { binding: 8, resource: { buffer: this._buffers.stateBuf } },
          { binding: 9, resource: { buffer: this._buffers.texRects } },
          { binding: 10, resource: this._textures.texArr0.createView({ dimension: '2d-array' }) },
          { binding: 11, resource: this._sampler },
          { binding: 12, resource: this._textures.env.createView() },
          { binding: 13, resource: this._textures.envCdf.createView() },
          { binding: 14, resource: this._textures.envRowCdf.createView() },
          { binding: 15, resource: this._textures.emissive.createView() },
          { binding: 16, resource: this._textures.prevTri.createView() },
          { binding: 17, resource: this._textures.texArr1.createView({ dimension: '2d-array' }) },
          { binding: 18, resource: this._textures.texArr2.createView({ dimension: '2d-array' }) },
          { binding: 19, resource: this._clampSampler },
          { binding: 20, resource: this._repeatClampSampler },
          { binding: 21, resource: this._clampRepeatSampler },
          { binding: 22, resource: this._textures.instTex.createView() },
        ],
      });
    }

    for (let ci = 0; ci < schedule.length; ci++) {
      if (signal?.aborted) throw new DOMException('Render cancelled', 'AbortError');
      if (this._deviceLost) {
        throw new WebGPUDeviceLostError(this._deviceLostReason || 'WebGPU device lost mid-frame');
      }
      const ch = schedule[ci];
      const flags = (ch.isFirst ? 1 : 0) | (ch.isLast ? 2 : 0);
      const startTemporal = Boolean(enableTemporalRestir && ch.sampleStart === 0);
      const startFinalBank = ((startTemporal ? 1 : 0) + clampedRestirSpatial) & 1;
      const chunkStartRestirFlags = (restirDiActive ? (1 | ((startFinalBank ^ 1) << 1)) : 0) | giFlagBit;
      u32.set([ch.sampleStart, ch.sampleEnd, flags, chunkStartRestirFlags], 48);
      this.device.queue.writeBuffer(this._buffers.uniform, 0, uBuf);

      if (integrator === 'wavefront' && (restirDiActive || restirGiActive)) {
        for (let s = ch.sampleStart; s < ch.sampleEnd; s++) {
          if (signal?.aborted) throw new DOMException('Render cancelled', 'AbortError');
          if (this._deviceLost) {
            throw new WebGPUDeviceLostError(this._deviceLostReason || 'WebGPU device lost mid-sample');
          }
          const enableTemporalSample = Boolean(enableTemporalRestir && s === 0);
          const enableTemporalGiSample = Boolean(enableTemporalGi && s === 0);
          const sampleFinalBank = ((enableTemporalSample ? 1 : 0) + clampedRestirSpatial) & 1;
          const sampleDirectBank = sampleFinalBank ^ 1;
          const sampleRestirFlags = (restirDiActive ? (1 | (sampleDirectBank << 1)) : 0) | giFlagBit;
          if (u32[51] !== sampleRestirFlags) {
            u32[51] = sampleRestirFlags;
            this.device.queue.writeBuffer(this._buffers.uniform, 0, uBuf);
          }

          if (restirDiActive) {
            const restirEnc = this.device.createCommandEncoder();
            encodeRestirDiSample({
              device: this.device,
              enc: restirEnc,
              pipelines: this._restirPipelines,
              bindGroups: restirBindGroups,
              paramUniformBuf: this._buffers.restirParam,
              paramAlign: restirParamAlign,
              width: rw,
              height: rh,
              sampleIdx: s,
              isFirstSample: Boolean(ch.isFirst && s === ch.sampleStart),
              enableTemporal: enableTemporalSample,
              savePrev: Boolean(temporal && ch.isLast && s === ch.sampleEnd - 1),
              prevCam: prev,
              hasAnalytic: hasAnalyticLights,
              hasEmissive: hasEmissiveLights,
              candidates: restirCandidates,
              spatialPasses: clampedRestirSpatial,
              spatialNeighbors: restirSpatialNeighbors,
              spatialRadius: restirSpatialRadius,
              maxBounces,
              frameSeed: (temporal ? (this._frameCounter >>> 0) : (seed >>> 0)),
            });
            this.device.queue.submit([restirEnc.finish()]);
          }

          for (let tileStart = 0; tileStart < nPix; tileStart += wfWaveCap) {
            if (signal?.aborted) throw new DOMException('Render cancelled', 'AbortError');
            if (this._deviceLost) {
              throw new WebGPUDeviceLostError(this._deviceLostReason || 'WebGPU device lost mid-tile');
            }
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
              waveCap: wfWaveCap,
              sampleStart: s,
              sampleEnd: s + 1,
              maxBounces,
              isFirstChunk: Boolean(ch.isFirst && s === ch.sampleStart),
              isLastChunk: Boolean(ch.isLast && s === ch.sampleEnd - 1),
              hasAnalytic: hasAnalyticLights,
              hasEmissive: hasEmissiveLights,
              hasHdri: hasHdriLights,
              hasSss: sceneHasSss,
              sssWalkPipe: wfSssPipe,
              hasVolume: sceneHasVolume,
              volPipe: wfVolumePipe,
              volBG: wfVolumeBG,
              giCapturePipe: restirGiActive ? this._restirGiPipelines.wfGiCapture : null,
              giCaptureBG: restirGiActive ? giBindGroups.captureBG : null,
            });
            this.device.queue.submit([tileEnc.finish()]);
            await this.device.queue.onSubmittedWorkDone();
          }

          if (restirGiActive) {
            if (signal?.aborted) throw new DOMException('Render cancelled', 'AbortError');
            if (this._deviceLost) {
              throw new WebGPUDeviceLostError(this._deviceLostReason || 'WebGPU device lost mid-gi');
            }
            const giEnc = this.device.createCommandEncoder();
            encodeRestirGiSample({
              device: this.device,
              enc: giEnc,
              pipelines: this._restirGiPipelines,
              bindGroups: giBindGroups,
              paramUniformBuf: this._buffers.giParam,
              paramAlign: giParamAlign,
              width: rw,
              height: rh,
              sampleIdx: s,
              isFirstSample: Boolean(ch.isFirst && s === ch.sampleStart),
              isFinalSample: Boolean(ch.isLast && s === ch.sampleEnd - 1),
              enableTemporal: enableTemporalGiSample,
              savePrev: Boolean(temporal && ch.isLast && s === ch.sampleEnd - 1),
              prevCam: prev,
              spatialPasses: clampedGiSpatial,
              spatialNeighbors: restirGiSpatialNeighbors,
              spatialRadius: restirGiSpatialRadius,
              maxBounces,
              frameSeed: (temporal ? (this._frameCounter >>> 0) : (seed >>> 0)),
              maxTemporalM: restirGiMaxTemporalM,
              maxJacobian: restirGiMaxJacobian,
            });
            this.device.queue.submit([giEnc.finish()]);
            await this.device.queue.onSubmittedWorkDone();
          }
        }
      } else if (integrator === 'wavefront') {
        for (let tileStart = 0; tileStart < nPix; tileStart += wfWaveCap) {
          if (signal?.aborted) throw new DOMException('Render cancelled', 'AbortError');
          if (this._deviceLost) {
            throw new WebGPUDeviceLostError(this._deviceLostReason || 'WebGPU device lost mid-tile');
          }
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
            waveCap: wfWaveCap,
            sampleStart: ch.sampleStart,
            sampleEnd: ch.sampleEnd,
            maxBounces,
            isFirstChunk: ch.isFirst,
            isLastChunk: ch.isLast,
            hasAnalytic: hasAnalyticLights,
            hasEmissive: hasEmissiveLights,
            hasHdri: hasHdriLights,
            hasSss: sceneHasSss,
            sssWalkPipe: wfSssPipe,
            hasVolume: sceneHasVolume,
            volPipe: wfVolumePipe,
            volBG: wfVolumeBG,
          });
          this.device.queue.submit([tileEnc.finish()]);
          await this.device.queue.onSubmittedWorkDone();
        }
      } else {
        const chunkEnc = this.device.createCommandEncoder();
        const tracePass = chunkEnc.beginComputePass();
        tracePass.setPipeline(this._tracePipeline);
        tracePass.setBindGroup(0, traceBG);
        tracePass.dispatchWorkgroups(wx, wy);
        tracePass.end();
        this.device.queue.submit([chunkEnc.finish()]);
        await this.device.queue.onSubmittedWorkDone();
      }

      if (typeof onChunkProgress === 'function') {
        try {
          onChunkProgress({ samplesDone: ch.sampleEnd, samplesTarget: samples, chunkIndex: ci, chunkCount: schedule.length });
        } catch (_) {}
      }
      if (typeof onPreview === 'function' && !ch.isLast) {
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
          onPreview({ canvas: this.canvas, samplesDone: ch.sampleEnd, samplesTarget: samples });
        } catch (_) {}
      }
    }

    if (signal?.aborted) throw new DOMException('Render cancelled', 'AbortError');
    if (this._deviceLost) {
      throw new WebGPUDeviceLostError(this._deviceLostReason || 'WebGPU device lost before denoise');
    }

    // Pack SVGF Temporal Uniforms (96 bytes)
    const tBuf = new ArrayBuffer(96);
    const tf = new Float32Array(tBuf);
    const tu = new Uint32Array(tBuf);
    const rLen2 = prev[6] * prev[6] + prev[7] * prev[7] + prev[8] * prev[8];
    const uLen2 = prev[9] * prev[9] + prev[10] * prev[10] + prev[11] * prev[11];
    const fLen2 = prev[3] * prev[3] + prev[4] * prev[4] + prev[5] * prev[5];
    tf.set([prev[0], prev[1], prev[2], prev[14]], 0);
    tf.set([prev[3], prev[4], prev[5], rLen2], 4);
    tf.set([prev[6], prev[7], prev[8], uLen2], 8);
    tf.set([prev[9], prev[10], prev[11], fLen2], 12);
    const doDenoise = Boolean(denoise && denoisePasses > 0);
    tu.set([rw, rh, this._hasPrevHistory ? 1 : 0, temporal ? 1 : 0], 16);
    tf.set([0.1, 16.0, 0.0, 0.0], 20);
    this.device.queue.writeBuffer(this._buffers.temporalUniform, 0, tBuf);

    const enc = this.device.createCommandEncoder();

    // 2. SVGF 2.0 Temporal Reprojection + Moments (denoiseA stays modulated HDR radiance)
    const tempBG = this.device.createBindGroup({
      layout: this._temporalPipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: this._buffers.temporalUniform } },
        { binding: 1, resource: { buffer: this._buffers.accum } },
        { binding: 2, resource: { buffer: this._buffers.gbuf } },
        { binding: 3, resource: { buffer: this._buffers.prevRad } },
        { binding: 4, resource: { buffer: this._buffers.prevGbuf } },
        { binding: 5, resource: { buffer: this._buffers.prevMom } },
        { binding: 6, resource: { buffer: this._buffers.denoiseA } },
        { binding: 7, resource: { buffer: this._buffers.curMom } },
      ],
    });
    const tempPass = enc.beginComputePass();
    tempPass.setPipeline(this._temporalPipeline);
    tempPass.setBindGroup(0, tempBG);
    tempPass.dispatchWorkgroups(wx, wy);
    tempPass.end();

    // Save temporally-accumulated UN-FILTERED modulated radiance BEFORE spatial À-trous overwrites denoiseA
    enc.copyBufferToBuffer(this._buffers.denoiseA, 0, this._buffers.prevRad, 0, nPix * 16);
    if (!upCfg.active) {
      enc.copyBufferToBuffer(this._buffers.gbuf, 0, this._buffers.prevGbuf, 0, nPix * 64);
    }
    enc.copyBufferToBuffer(this._buffers.curMom, 0, this._buffers.prevMom, 0, nPix * 16);

    // 3. SVGF 2.0 2D 3x3 Edge-Avoiding À-Trous Passes (demodulate on pass 0; remodulate on final pass)
    let finalBuf = this._buffers.denoiseA;
    if (doDenoise) {
      const sched = computeSvgfPassSchedule(denoisePasses);
      for (const p of sched.passes) {
        this._dispatchDenoise(
          enc,
          this._buffers[p.src],
          this._buffers[p.dst],
          rw,
          rh,
          p.step,
          p.passIdx,
          p.phiColor,
          p.demod,
          p.remod,
          p.varDecay,
          wx,
          wy
        );
      }
      finalBuf = this._buffers[sched.finalBuf];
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

      const upBG = this.device.createBindGroup({
        layout: this._upscalePipeline.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: this._buffers.upscaleUniform } },
          { binding: 1, resource: { buffer: finalBuf } },
          { binding: 2, resource: { buffer: this._buffers.gbuf } },
          { binding: 3, resource: { buffer: this._buffers.prevGbuf } },
          { binding: 4, resource: this._textures.upscalePrev.createView() },
          { binding: 5, resource: this._clampSampler },
          { binding: 6, resource: this._textures.upscaleCur.createView() },
        ],
      });
      const upPass = enc.beginComputePass();
      upPass.setPipeline(this._upscalePipeline);
      upPass.setBindGroup(0, upBG);
      upPass.dispatchWorkgroups(Math.ceil(dw / 8), Math.ceil(dh / 8));
      upPass.end();

      // Copy gbuf -> prevGbuf AFTER upscaler finishes reading true prevGbuf
      enc.copyBufferToBuffer(this._buffers.gbuf, 0, this._buffers.prevGbuf, 0, nPix * 64);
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

    if (temporal) {
      this._prevCam = new Float32Array(traceCam);
      this._prevUnjitteredCam = new Float32Array(cam);
      this._prevJitter = [jx, jy];
      this._hasPrevHistory = true;
      this._hasUpscaleHistory = upCfg.active;
      this._upscaleFrameIdx = upCfg.active ? ((this._upscaleFrameIdx + 1) >>> 0) : 0;
      this._hasPrevRestir = restirDiActive;
      this._hasPrevGi = restirGiActive;
    } else {
      this._prevCam = null;
      this._prevUnjitteredCam = null;
      this._prevJitter = [0, 0];
      this._hasPrevHistory = false;
      this._hasUpscaleHistory = false;
      this._upscaleFrameIdx = 0;
      this._hasPrevRestir = false;
      this._hasPrevGi = false;
    }
    this._frameCounter += 1;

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
      restirGi: restirGiActive,
    };
  }

  _dispatchDenoise(enc, srcBuf, dstBuf, width, height, step, passIdx, phiColor, demodAlbedo, remodAlbedo, varDecay, wx, wy) {
    const uBuf = new ArrayBuffer(32);
    new Uint32Array(uBuf, 0, 4).set([width, height, step, passIdx]);
    new Float32Array(uBuf, 16, 4).set([phiColor, remodAlbedo, demodAlbedo, varDecay]);
    const passKey = `du_${step}_${passIdx}_${demodAlbedo > 0.5 ? 1 : 0}_${remodAlbedo > 0.5 ? 1 : 0}`;
    const du = this._ensureBuffer(passKey, 32, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
    this.device.queue.writeBuffer(du, 0, uBuf);

    const bg = this.device.createBindGroup({
      layout: this._denoisePipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: du } },
        { binding: 1, resource: { buffer: srcBuf } },
        { binding: 2, resource: { buffer: this._buffers.gbuf } },
        { binding: 3, resource: { buffer: this._buffers.curMom } },
        { binding: 4, resource: { buffer: dstBuf } },
      ],
    });
    const pass = enc.beginComputePass();
    pass.setPipeline(this._denoisePipeline);
    pass.setBindGroup(0, bg);
    pass.dispatchWorkgroups(wx, wy);
    pass.end();
  }

  dispose() {
    for (const buf of Object.values(this._buffers)) {
      try { buf?.destroy?.(); } catch (_) {}
    }
    for (const tex of Object.values(this._textures)) {
      try { tex?.destroy?.(); } catch (_) {}
    }
    this._buffers = {};
    this._textures = {};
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
    this._tracePipeline = null;
    this._tracePipelinePromise = null;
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
    this._restirPipelines = null;
    this._restirLayouts = null;
    this._restirGiPipelines = null;
    this._restirGiLayouts = null;
    this._hasPrevRestir = false;
    this._hasPrevGi = false;
    this._restirLightSig = null;
    this._envLightHistorySig = null;
    this._waveCap = 0;
  }
}

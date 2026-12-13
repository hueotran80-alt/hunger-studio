/**
 * Web Blender Studio - Stage 4: 3-Phase SHaRC 32-bit World-Space Radiance Cache
 *
 * Replaces per-pixel ReSTIR GI reservoirs (~400 MB at 4K) with a fixed ~11 MB resolution-independent
 * world-space radiance cache across 3 strict WebGPU 1.0 Core stages (<= 8 storage buffers each):
 *   1. SHARC_UPDATE  : 4% (5x5) sparse screen-space GI trace -> atomic fixed-point accum (7 storage)
 *   2. SHARC_RESOLVE : pack2x16float HDR resolve + stale tombstone eviction + clear (4 storage)
 *   3. SHARC_QUERY   : bounce >= 1 cache lookup in Pass A before wfShade (8 storage)
 *
 * File: js/render/sharc-cache.js
 */

import { assembleWgslSections } from './wf-shade-restir.js';
import { assertDispatchWorkgroups } from './device-limits.js';

export const SHARC_DEFAULT_CAPACITY = 262144; // 2^18 entries (~11 MB total VRAM regardless of resolution)
export const SHARC_UNIFORM_BYTES = 64; // 4 x vec4<f32|u32>
export const SHARC_SPARSE_STEP = 5; // 5x5 grid = 4.0% sparse update per pass
export const SHARC_RAD_SCALE = 1024.0;
export const SHARC_MAX_WARMUP_PASSES = 16;

let _sharcRawCache = null;
let _sharcRawPromise = null;

function _loadSharcRawSync() {
  if (_sharcRawCache !== null) return _sharcRawCache;
  if (typeof process !== 'undefined' && process.versions?.node && typeof process.getBuiltinModule === 'function') {
    const fs = process.getBuiltinModule('node:fs');
    const url = new URL('./sharc-cache.wgsl', import.meta.url);
    if (url.protocol === 'file:') {
      _sharcRawCache = fs.readFileSync(url, 'utf8');
      return _sharcRawCache;
    }
  }
  return '';
}

export async function loadSharcRaw() {
  if (_sharcRawCache !== null) return _sharcRawCache;
  if (_sharcRawPromise) return _sharcRawPromise;
  _sharcRawPromise = (async () => {
    const url = new URL('./sharc-cache.wgsl', import.meta.url);
    if (typeof process !== 'undefined' && process.versions?.node && url.protocol === 'file:') {
      const fs = await import('node:fs');
      _sharcRawCache = fs.readFileSync(url, 'utf8');
      return _sharcRawCache;
    }
    const res = await fetch(url.href);
    if (!res.ok) throw new Error(`Failed to fetch sharc-cache.wgsl: HTTP ${res.status}`);
    _sharcRawCache = await res.text();
    return _sharcRawCache;
  })();
  return _sharcRawPromise;
}

function _assembleSharcSections(raw) {
  if (!raw) return {};
  const rawCommonMatch = /\/\/\s*===\s*SECTION:\s*SHARC_COMMON\s*===\s*([\s\S]*?)(?=\/\/\s*===\s*SECTION:|$)/.exec(raw);
  const WGSL_SHARC_COMMON = rawCommonMatch ? rawCommonMatch[1].trim() : '';
  return assembleWgslSections(raw, { WGSL_SHARC_COMMON });
}

export function assembleSharcShadersSync() {
  return _assembleSharcSections(_loadSharcRawSync());
}

export const SHARC_WGSL_SHADERS = assembleSharcShadersSync();

export async function loadSharcShaders() {
  return _assembleSharcSections(await loadSharcRaw());
}

/**
 * Policy gate for Stage 4 SHaRC 32-bit Global Illumination.
 * Resolution-independent ~11 MB VRAM allows SHaRC to run cleanly at 4K on iGPUs,
 * and alongside DOF or motion blur (unlike screen-space ReSTIR GI reservoirs).
 */
export function shouldEnableSharcGi({
  integrator = 'wavefront',
  sharcGiOpt = undefined,
  restirGiOpt = undefined,
  maxBounces = 4,
  volumeDensity = 0,
} = {}) {
  if (integrator !== 'wavefront') return false;
  const opt = sharcGiOpt !== undefined ? sharcGiOpt : (restirGiOpt !== undefined ? restirGiOpt : 'auto');
  if (opt === false) return false;
  if ((Number(maxBounces) || 0) < 2) return false;
  if ((Number(volumeDensity) || 0) > 0) return false;
  return true;
}

/**
 * Computes scene-calibrated radial voxel LOD parameters and warmup schedule.
 */
export function computeSharcVoxelParams({
  sceneBounds = null,
  width = 640,
  height = 360,
  maxBounces = 3,
  baseVoxelSize = 0,
} = {}) {
  let sceneRadius = 5.0;
  if (sceneBounds?.min && sceneBounds?.max) {
    const dx = Math.max(0.01, (sceneBounds.max[0] ?? 5) - (sceneBounds.min[0] ?? -5));
    const dy = Math.max(0.01, (sceneBounds.max[1] ?? 5) - (sceneBounds.min[1] ?? -5));
    const dz = Math.max(0.01, (sceneBounds.max[2] ?? 5) - (sceneBounds.min[2] ?? -5));
    sceneRadius = Math.max(0.5, 0.5 * Math.hypot(dx, dy, dz));
  }
  const autoBase = Math.max(0.02, Math.min(0.22, sceneRadius * 0.036));
  const resolvedBase = Number(baseVoxelSize) > 0 ? Number(baseVoxelSize) : autoBase;
  const lodScale = 1.0 / Math.max(4.0, sceneRadius * 1.5);
  const nPix = Math.max(1, (width | 0) * (height | 0));
  const warmupPasses = nPix <= 32768 ? 16 : 6;
  return {
    baseVoxelSize: resolvedBase,
    lodScale,
    minQueryDistFactor: 1.0,
    temporalAlpha: 0.14,
    scaleRad: SHARC_RAD_SCALE,
    maxAgeFrames: 60,
    maxUpdateBounces: Math.min(3, Math.max(1, Math.round(Number(maxBounces) || 3))),
    sparseStep: SHARC_SPARSE_STEP,
    warmupPasses,
  };
}

/**
 * Generates deterministic bijective 5x5 sparse screen offsets using stride 7 mod 25 (gcd(7,25)=1).
 */
export function computeSharcSparseOffset(passIdx, sparseStep = SHARC_SPARSE_STEP) {
  const step = Math.max(1, sparseStep | 0);
  const total = step * step;
  const idx = ((passIdx >>> 0) * 7) % total;
  return {
    ox: idx % step,
    oy: Math.floor(idx / step),
  };
}

/**
 * Quantizes world normal onto 6 canonical directions (+X, -X, +Y, -Y, +Z, -Z),
 * matching WGSL `sharcQuantizeNormal`.
 */
export function quantizeSharcNormalCpu(n) {
  const nx = Number(n?.[0]) || 0;
  const ny = Number(n?.[1]) || 0;
  const nz = Number(n?.[2]) || 0;
  const ax = Math.abs(nx);
  const ay = Math.abs(ny);
  const az = Math.abs(nz);
  if (ax >= ay && ax >= az) return nx >= 0 ? 0 : 1;
  if (ay >= az) return ny >= 0 ? 2 : 3;
  return nz >= 0 ? 4 : 5;
}

/**
 * CPU reference float32 -> IEEE 754 binary16 round-trip matching WGSL `pack2x16float` / `unpack2x16float`.
 */
export function packHalfPairCpu(x, y) {
  const toHalf = (val) => {
    const f32 = new Float32Array(1);
    const u32 = new Uint32Array(f32.buffer);
    f32[0] = Math.max(0, Math.min(65504, Number(val) || 0));
    const bits = u32[0];
    const sign = (bits >>> 16) & 0x8000;
    const exp = ((bits >>> 23) & 0xff) - 127 + 15;
    let mant = bits & 0x007fffff;
    if (exp <= 0) {
      if (exp < -10) return sign;
      mant = (mant | 0x00800000) >>> (1 - exp);
      return sign | ((mant + 0x1000) >>> 13);
    }
    if (exp >= 31) return sign | 0x7bff;
    return sign | (exp << 10) | ((mant + 0x1000) >>> 13);
  };
  return (toHalf(x) | (toHalf(y) << 16)) >>> 0;
}

export function unpackHalfPairCpu(packed) {
  const fromHalf = (h) => {
    const s = (h & 0x8000) ? -1 : 1;
    const e = (h >>> 10) & 0x1f;
    const m = h & 0x03ff;
    if (e === 0) return s * Math.pow(2, -14) * (m / 1024);
    if (e === 31) return m ? NaN : s * Infinity;
    return s * Math.pow(2, e - 15) * (1 + m / 1024);
  };
  const p = packed >>> 0;
  return [fromHalf(p & 0xffff), fromHalf((p >>> 16) & 0xffff)];
}

export async function createSharcPipelines(device, compileAndCheck, wfStepBGL) {
  const shaders = Object.keys(SHARC_WGSL_SHADERS).length > 0
    ? SHARC_WGSL_SHADERS
    : await loadSharcShaders();

  const sharcUniformBGL = device.createBindGroupLayout({
    label: 'sharc_uniform_bgl',
    entries: [{
      binding: 0,
      visibility: GPUShaderStage.COMPUTE,
      buffer: { type: 'uniform', hasDynamicOffset: true, minBindingSize: SHARC_UNIFORM_BYTES },
    }],
  });

  const updateBGL = device.createBindGroupLayout({
    label: 'sharc_update_bgl',
    entries: [
      { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform' } },
      { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
      { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
      { binding: 3, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
      { binding: 4, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
      { binding: 5, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
      { binding: 6, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
      { binding: 7, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
      { binding: 9, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform' } },
      { binding: 10, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'float', viewDimension: '2d-array' } },
      { binding: 11, visibility: GPUShaderStage.COMPUTE, sampler: { type: 'filtering' } },
      { binding: 12, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'unfilterable-float', viewDimension: '2d' } },
      { binding: 13, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'float', viewDimension: '2d-array' } },
      { binding: 14, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'float', viewDimension: '2d-array' } },
      { binding: 15, visibility: GPUShaderStage.COMPUTE, sampler: { type: 'filtering' } },
      { binding: 16, visibility: GPUShaderStage.COMPUTE, sampler: { type: 'filtering' } },
      { binding: 17, visibility: GPUShaderStage.COMPUTE, sampler: { type: 'filtering' } },
    ],
  });

  const resolveBGL = device.createBindGroupLayout({
    label: 'sharc_resolve_bgl',
    entries: [
      { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
      { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
      { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
      { binding: 3, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
    ],
  });

  const queryBGL = device.createBindGroupLayout({
    label: 'sharc_query_bgl',
    entries: [
      { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform' } },
      { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
      { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
      { binding: 3, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
      { binding: 4, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
      { binding: 5, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
      { binding: 6, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
      { binding: 7, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
      { binding: 8, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
      { binding: 9, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform' } },
      { binding: 10, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'float', viewDimension: '2d-array' } },
      { binding: 11, visibility: GPUShaderStage.COMPUTE, sampler: { type: 'filtering' } },
      { binding: 12, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'float', viewDimension: '2d-array' } },
      { binding: 13, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'float', viewDimension: '2d-array' } },
      { binding: 14, visibility: GPUShaderStage.COMPUTE, sampler: { type: 'filtering' } },
      { binding: 15, visibility: GPUShaderStage.COMPUTE, sampler: { type: 'filtering' } },
      { binding: 16, visibility: GPUShaderStage.COMPUTE, sampler: { type: 'filtering' } },
    ],
  });

  const [updateMod, resolveMod, queryMod] = await Promise.all([
    compileAndCheck('sharc_update', shaders.SHARC_UPDATE),
    compileAndCheck('sharc_resolve', shaders.SHARC_RESOLVE),
    compileAndCheck('sharc_query', shaders.SHARC_QUERY),
  ]);

  const [updatePipe, resolvePipe, queryPipe] = await Promise.all([
    device.createComputePipelineAsync({
      layout: device.createPipelineLayout({ bindGroupLayouts: [updateBGL, sharcUniformBGL] }),
      compute: { module: updateMod, entryPoint: 'sharcUpdateMain' },
    }),
    device.createComputePipelineAsync({
      layout: device.createPipelineLayout({ bindGroupLayouts: [resolveBGL, sharcUniformBGL] }),
      compute: { module: resolveMod, entryPoint: 'sharcResolveMain' },
    }),
    device.createComputePipelineAsync({
      layout: device.createPipelineLayout({ bindGroupLayouts: [queryBGL, wfStepBGL, sharcUniformBGL] }),
      compute: { module: queryMod, entryPoint: 'sharcQueryMain' },
    }),
  ]);

  return {
    pipelines: { update: updatePipe, resolve: resolvePipe, query: queryPipe },
    layouts: { sharcUniformBGL, updateBGL, resolveBGL, queryBGL },
  };
}

export function createSharcBindGroups(device, layouts, buffers, textures, samplers) {
  const arr0View = textures.texArr0.createView({ dimension: '2d-array' });
  const arr1View = textures.texArr1.createView({ dimension: '2d-array' });
  const arr2View = textures.texArr2.createView({ dimension: '2d-array' });
  const envView = textures.env.createView();

  return {
    sharcUniformBG: device.createBindGroup({
      layout: layouts.sharcUniformBGL,
      entries: [{ binding: 0, resource: { buffer: buffers.sharcUniform, offset: 0, size: SHARC_UNIFORM_BYTES } }],
    }),
    updateBG: device.createBindGroup({
      layout: layouts.updateBGL,
      entries: [
        { binding: 0, resource: { buffer: buffers.uniform } },
        { binding: 1, resource: { buffer: buffers.accelMega } },
        { binding: 2, resource: { buffer: buffers.sceneAttrMega } },
        { binding: 3, resource: { buffer: buffers.lightTreeMega } },
        { binding: 4, resource: { buffer: buffers.sharcHashKeys } },
        { binding: 5, resource: { buffer: buffers.sharcHashAux } },
        { binding: 6, resource: { buffer: buffers.sharcAccum } },
        { binding: 7, resource: { buffer: buffers.sharcResolved } },
        { binding: 9, resource: { buffer: buffers.texRects } },
        { binding: 10, resource: arr0View },
        { binding: 11, resource: samplers.atlas },
        { binding: 12, resource: envView },
        { binding: 13, resource: arr1View },
        { binding: 14, resource: arr2View },
        { binding: 15, resource: samplers.clamp },
        { binding: 16, resource: samplers.repeatClamp },
        { binding: 17, resource: samplers.clampRepeat },
      ],
    }),
    resolveBG: device.createBindGroup({
      layout: layouts.resolveBGL,
      entries: [
        { binding: 0, resource: { buffer: buffers.sharcHashKeys } },
        { binding: 1, resource: { buffer: buffers.sharcHashAux } },
        { binding: 2, resource: { buffer: buffers.sharcAccum } },
        { binding: 3, resource: { buffer: buffers.sharcResolved } },
      ],
    }),
    queryBG: device.createBindGroup({
      layout: layouts.queryBGL,
      entries: [
        { binding: 0, resource: { buffer: buffers.uniform } },
        { binding: 1, resource: { buffer: buffers.accelMega } },
        { binding: 2, resource: { buffer: buffers.sceneAttrMega } },
        { binding: 3, resource: { buffer: buffers.wfPool } },
        { binding: 4, resource: { buffer: buffers.wfRayQueue } },
        { binding: 5, resource: { buffer: buffers.wfCtrl } },
        { binding: 6, resource: { buffer: buffers.sharcHashKeys } },
        { binding: 7, resource: { buffer: buffers.sharcHashAux } },
        { binding: 8, resource: { buffer: buffers.sharcResolved } },
        { binding: 9, resource: { buffer: buffers.texRects } },
        { binding: 10, resource: arr0View },
        { binding: 11, resource: samplers.atlas },
        { binding: 12, resource: arr1View },
        { binding: 13, resource: arr2View },
        { binding: 14, resource: samplers.clamp },
        { binding: 15, resource: samplers.repeatClamp },
        { binding: 16, resource: samplers.clampRepeat },
      ],
    }),
  };
}

export function encodeSharcClear(enc, buffers) {
  enc.clearBuffer(buffers.sharcHashKeys);
  enc.clearBuffer(buffers.sharcHashAux);
  enc.clearBuffer(buffers.sharcAccum);
  enc.clearBuffer(buffers.sharcResolved);
}

/**
 * Encodes either cold-start warmup passes or steady-state 4% sparse update -> resolve.
 * Writes dynamic uniform slots so multiple warmup iterations encode cleanly in one CommandEncoder.
 */
export function encodeSharcUpdateAndResolve({
  device,
  enc,
  pipelines,
  bindGroups,
  sharcUniformBuf,
  sharcAlign,
  width,
  height,
  camOrigin,
  voxelParams,
  capacity = SHARC_DEFAULT_CAPACITY,
  frameIdx = 0,
  isWarmup = false,
  hasResolvedHistory = true,
  passCountOverride = 0,
}) {
  const nPix = Math.max(1, (width | 0) * (height | 0));
  const stepN = (isWarmup && nPix <= 32768) ? 1 : Math.max(1, voxelParams.sparseStep | 0);
  const rawPassCount = passCountOverride > 0
    ? passCountOverride
    : (isWarmup ? Math.min(SHARC_MAX_WARMUP_PASSES, Math.max(1, voxelParams.warmupPasses | 0)) : 1);
  const passCount = Math.min(SHARC_MAX_WARMUP_PASSES, Math.max(1, rawPassCount | 0));
  const strideBytes = Math.max(256, sharcAlign | 0);
  const strideF32 = strideBytes >>> 2;
  const buf = new ArrayBuffer(passCount * strideBytes);
  const f32 = new Float32Array(buf);
  const u32 = new Uint32Array(buf);
  const mask = (Math.max(1, capacity | 0) - 1) >>> 0;

  for (let p = 0; p < passCount; p++) {
    const fOff = p * strideF32;
    const fSeq = ((frameIdx >>> 0) + p) >>> 0;
    const { ox, oy } = computeSharcSparseOffset(fSeq, stepN);
    const hasHist = isWarmup ? (hasResolvedHistory || p > 0 ? 1 : 0) : (hasResolvedHistory ? 1 : 0);

    f32[fOff] = Number(camOrigin?.[0]) || 0;
    f32[fOff + 1] = Number(camOrigin?.[1]) || 0;
    f32[fOff + 2] = Number(camOrigin?.[2]) || 0;
    f32[fOff + 3] = voxelParams.baseVoxelSize;

    f32[fOff + 4] = voxelParams.lodScale;
    f32[fOff + 5] = voxelParams.minQueryDistFactor;
    f32[fOff + 6] = isWarmup ? 0.02 : voxelParams.temporalAlpha;
    f32[fOff + 7] = voxelParams.scaleRad;

    u32[fOff + 8] = mask;
    u32[fOff + 9] = fSeq;
    u32[fOff + 10] = ox >>> 0;
    u32[fOff + 11] = oy >>> 0;

    u32[fOff + 12] = voxelParams.maxAgeFrames >>> 0;
    u32[fOff + 13] = hasHist >>> 0;
    u32[fOff + 14] = voxelParams.maxUpdateBounces >>> 0;
    u32[fOff + 15] = stepN >>> 0;
  }

  device.queue.writeBuffer(sharcUniformBuf, 0, buf);

  const sparseW = Math.ceil(Math.max(1, width | 0) / stepN);
  const sparseH = Math.ceil(Math.max(1, height | 0) / stepN);
  const updWgX = Math.max(1, Math.ceil(sparseW / 8));
  const updWgY = Math.max(1, Math.ceil(sparseH / 8));
  const resWgX = Math.max(1, Math.ceil((capacity | 0) / 64));
  assertDispatchWorkgroups(device, 'sharcUpdate', updWgX, updWgY, 1);
  assertDispatchWorkgroups(device, 'sharcResolve', resWgX, 1, 1);

  for (let p = 0; p < passCount; p++) {
    const dynOff = p * strideBytes;
    const uPass = enc.beginComputePass();
    uPass.setPipeline(pipelines.update);
    uPass.setBindGroup(0, bindGroups.updateBG);
    uPass.setBindGroup(1, bindGroups.sharcUniformBG, [dynOff]);
    uPass.dispatchWorkgroups(updWgX, updWgY, 1);
    uPass.end();

    const rPass = enc.beginComputePass();
    rPass.setPipeline(pipelines.resolve);
    rPass.setBindGroup(0, bindGroups.resolveBG);
    rPass.setBindGroup(1, bindGroups.sharcUniformBG, [dynOff]);
    rPass.dispatchWorkgroups(resWgX, 1, 1);
    rPass.end();
  }

  // Last written uniform slot (for subsequent Pass A query passes) is slot 0 when passCount === 1
  // or (passCount - 1) * strideBytes after warmup.
  return (passCount - 1) * strideBytes;
}

/**
 * Web Blender Studio - Wavefront Path Tracing Pipeline for WebGPU Cycles X
 *
 * Splits path tracing into 6 lean compute stages per bounce:
 *   1. wfPrepareIndirect : Computes GPU indirect workgroup counts & advances queues
 *   2. wfRayGen          : Primary QMC ray generation + O(1) Root-AABB Sky Cull
 *   3. wfIntersect       : Coherent BVH2/TLAS closest-hit traversal (reads/writes rays -> hits)
 *   4. wfShade           : Principled BSDF v2 + 19-ch tiered textures + Direct Light NEE emission + bounce compaction
 *   5. wfShadow          : Compacted 3-bank (Analytic/Emissive/HDRI) race-free shadow transmittance
 *   6. wfAccum           : Sample radiance + AOV accumulation + Cycles X adaptive convergence
 *
 * Strict WebGPU 1.0 Core compliance:
 *   - Every stage uses <= 8 storage buffers (counts: 2, 7, 5, 8, 7, 5)
 *   - Zero optional WebGPU features required
 *   - Automatic wave tiling caps scratch buffers safely below maxStorageBufferBindingSize at any resolution (even 4K+)
 *
 * File: js/render/webgpu-wavefront.js
 */

import {
  WGSL_CORE_STRUCTS,
  WGSL_WF_STEP_STRUCT,
  WGSL_QMC_LIB,
  WGSL_TEX_SAMPLING_LIB,
  WGSL_ENV_EVAL_LIB,
  WGSL_LIGHT_ACCESS_LIB,
  WGSL_ENV_CDF_LIB,
  WGSL_AABB_HELPER,
  WGSL_INST_PREV_LIB,
  WGSL_SCENE_ATTR_LIB,
  WGSL_LIGHT_BVH_LIB,
  WGSL_BVH_TRAVERSAL_LIB,
  WGSL_SHADOW_TRANSMITTANCE_LIB,
  WGSL_PRINCIPLED_BSDF_LIB,
  WGSL_SHADOW_TERMINATOR_LIB,
  WGSL_SSS_MATH_LIB,
  WGSL_RANDOM_WALK_SSS_LIB,
  WGSL_VOLUME_LIB,
  WGSL_AOV_PACK_LIB,
} from './webgpu-wgsl-core.js';
import { WGSL_SHADER_VM_CORE_LIB } from './webgpu-shader-vm.js';
import { getRestirDiIncludes } from './webgpu-restir-di.js';
import { loadWfShadeRestirShaders, assembleWfShadeRestirShadersSync } from './wf-shade-restir.js';
import {
  DEFAULT_GPU_MAX_COMPUTE_WORKGROUPS_PER_DIMENSION,
  assertDispatchWorkgroups,
} from './device-limits.js';

export const MAX_WAVE_PATHS = 131072; // 128K concurrent paths/tile
export const WF_POOL_VEC4_PER_SLOT = 12; // 192 B/slot across 4 SoA regions (Ray, Hit, PathState, SampleAov)
export const WF_SHADOW_VEC4_PER_RAY = 4; // 64 B/shadow ray in unified 1D ShadowRayQueue (s0..s2 + specFrac/isPrimary)
export const WF_CTRL_BYTES = 32; // 8 x u32 (active, next, shadowCnt, reserved, reserved, telemetry)
export const WF_INDIRECT_BYTES = 48; // 4 x 3 x u32 indirect dispatch args (separated for WebGPU sync scope)

/**
 * Computes a safe per-tile active path capacity that fits comfortably inside `maxStorageBufferBindingSize`,
 * `maxComputeWorkgroupsPerDimension` (including up to 3 shadow rays/path), and `MAX_WAVE_PATHS`.
 */
export function computeWaveTileCap(
  pixelCount,
  maxStorageBindingSize = 128 * 1024 * 1024,
  overrideCap = 0,
  maxComputeWorkgroupsPerDimension = DEFAULT_GPU_MAX_COMPUTE_WORKGROUPS_PER_DIMENSION
) {
  const nPix = Math.max(1, pixelCount | 0);
  const maxByBinding = Math.max(1, Math.floor((Number(maxStorageBindingSize) || (128 * 1024 * 1024)) / 256));
  const maxWg = Math.max(
    1,
    Math.floor(Number(maxComputeWorkgroupsPerDimension) || DEFAULT_GPU_MAX_COMPUTE_WORKGROUPS_PER_DIMENSION)
  );
  const maxByWorkgroups = Math.max(1, Math.floor((maxWg * 64) / 3));
  const hardMax = Math.min(MAX_WAVE_PATHS, maxByBinding, maxByWorkgroups);
  const ov = Number(overrideCap) | 0;
  if (ov > 0) {
    return Math.max(1, Math.min(nPix, hardMax, ov));
  }
  return Math.max(1, Math.min(nPix, hardMax));
}

// ─── Stage 1: Indirect Dispatch Preparation & Queue Swap (2 storage buffers) ───
export const WF_PREP_INDIRECT_WGSL = /* wgsl */ `
${WGSL_WF_STEP_STRUCT}

@group(0) @binding(0) var<storage, read_write> wfCtrl: array<u32>;
@group(0) @binding(1) var<storage, read_write> wfIndirect: array<u32>;
@group(1) @binding(0) var<uniform> wfStep: WfStep;

@compute @workgroup_size(1)
fn wfPrepIndirectMain() {
  let mode = wfStep.p1.z;
  if (mode == 3u) {
    // Reset per-sample / unified shadow queue counters
    wfCtrl[0] = 0u;
    wfCtrl[1] = 0u;
    wfCtrl[2] = 0u;
    wfCtrl[3] = 0u;
    wfCtrl[4] = 0u;
    if (wfStep.p1.w != 0u) {
      wfCtrl[5] = 0u;
      wfCtrl[6] = 0u;
      wfCtrl[7] = 0u;
    }
  } else if (mode == 0u) {
    // After wfRayGen: prepare indirectRay for bounce 0 and clear next/shadow counters
    let a = wfCtrl[0];
    wfIndirect[0] = (a + 63u) >> 6u;
    wfIndirect[1] = 1u;
    wfIndirect[2] = 1u;
    wfCtrl[1] = 0u;
    wfCtrl[2] = 0u;
    wfCtrl[3] = 0u;
    wfCtrl[4] = 0u;
    wfCtrl[5] = wfCtrl[5] + a;
  } else if (mode == 1u) {
    // Prepare unified 1D indirectShadow after wfShade or wfRestirShade
    let sc = wfCtrl[2];
    wfIndirect[3] = (sc + 63u) >> 6u;
    wfIndirect[4] = 1u;
    wfIndirect[5] = 1u;
    wfCtrl[7] = wfCtrl[7] + sc;
  } else if (mode == 2u) {
    // After wfShadow: promote nextCount -> activeCount and prepare next bounce indirectRay
    let n = wfCtrl[1];
    wfCtrl[0] = n;
    wfCtrl[1] = 0u;
    wfCtrl[2] = 0u;
    wfCtrl[3] = 0u;
    wfCtrl[4] = 0u;
    wfIndirect[0] = (n + 63u) >> 6u;
    wfIndirect[1] = 1u;
    wfIndirect[2] = 1u;
    wfCtrl[6] = wfCtrl[6] + n;
  }
}
`;

// ─── Stage 2: Primary QMC Ray Generation & Root-AABB Sky Cull (7 storage buffers) ───
export const WF_RAYGEN_WGSL = /* wgsl */ `
${WGSL_CORE_STRUCTS}
${WGSL_WF_STEP_STRUCT}

@group(0) @binding(0) var<uniform> U: Uniforms;
@group(0) @binding(1) var<storage, read> accelBuf: array<vec4<u32>>;
@group(0) @binding(2) var<storage, read_write> accumBuf: array<vec4<f32>>;
@group(0) @binding(3) var<storage, read_write> gbufStats: array<vec4<f32>>;
@group(0) @binding(4) var<storage, read_write> stateBuf: array<vec4<f32>>;
@group(0) @binding(5) var<storage, read_write> wfPool: array<vec4<f32>>;
@group(0) @binding(6) var<storage, read_write> wfRayQueue: array<u32>;
@group(0) @binding(7) var<storage, read_write> wfCtrl: array<atomic<u32>>;
@group(0) @binding(8) var envTex: texture_2d<f32>;
@group(0) @binding(9) var<storage, read_write> restirDiBuf: array<vec4<u32>>;

@group(1) @binding(0) var<uniform> wfStep: WfStep;

${WGSL_QMC_LIB}
${WGSL_AABB_HELPER}
${WGSL_ENV_EVAL_LIB}

fn clearRestirSlot(pixelIdx: u32) {
  if ((U.chunk.w & 1u) == 0u) { return; }
  let superStart = wfStep.p2.x;
  let superCount = max(1u, wfStep.p2.y);
  if (pixelIdx < superStart) { return; }
  let localIdx = pixelIdx - superStart;
  if (localIdx >= superCount) { return; }
  let sb = localIdx * 4u;
  restirDiBuf[sb] = vec4<u32>(0u);
  restirDiBuf[sb + 1u] = vec4<u32>(0u);
  restirDiBuf[sb + 2u] = vec4<u32>(0u);
  restirDiBuf[sb + 3u] = vec4<u32>(0u);
  let rb = 4u * superCount + localIdx * 2u;
  restirDiBuf[rb] = vec4<u32>(0u);
  restirDiBuf[rb + 1u] = vec4<u32>(0u);
}

fn clearSvgfSlot(slotIdx: u32) {
  if ((wfStep.p1.z & 32u) == 0u) { return; }
  let svBase = wfStep.p2.w + slotIdx * 5u;
  restirDiBuf[svBase] = vec4<u32>(0u);
  restirDiBuf[svBase + 1u] = vec4<u32>(0u);
  restirDiBuf[svBase + 2u] = vec4<u32>(0u);
  restirDiBuf[svBase + 3u] = bitcast<vec4<u32>>(vec4<f32>(0.0, 0.0, 0.0, 1.0));
  restirDiBuf[svBase + 4u] = vec4<u32>(0u);
}

@compute @workgroup_size(64)
fn wfRayGenMain(@builtin(global_invocation_id) gid: vec3<u32>) {
  let slotIdx = gid.x;
  let tileCount = wfStep.p0.w;
  if (slotIdx >= tileCount) { return; }

  let w = U.dims.x;
  let h = U.dims.y;
  let pixelIdx = wfStep.p0.z + slotIdx;
  if (pixelIdx >= w * h) { return; }

  let gx = pixelIdx % w;
  let gy = pixelIdx / w;
  let C = wfStep.p1.x;
  wfRayQueue[2u * C + slotIdx] = 0u;
  let sampleIdx = wfStep.p0.x;
  let initPixel = (wfStep.p1.z & 1u) != 0u;
  let isOrtho = U.camRight.w > 0.5;
  let aperture = U.camOrigin.w;
  let focusDist = max(0.01, U.camFwd.w);
  let shutter = clamp(U.camUp.w, 0.0, 1.0);
  let bgMode = u32(round(U.prevUp.w));

  if (initPixel) {
    // Conservative Frustum-Padded Root-AABB Sky Cull (matches Rust CPU; skips HDRI & scales pad by pixel footprint)
    let hasVol = (wfStep.p1.z & 4u) != 0u;
    let hasHdriBg = bgMode == 0u && U.miscF.z > 0.5;
    let canSkyCull = !hasVol && !hasHdriBg && aperture <= 0.0 && shutter <= 1e-4 && U.extra.y > 0u;
    if (canSkyCull) {
      let ndcX = ((f32(gx) + 0.5) / f32(w)) * 2.0 - 1.0;
      let ndcY = 1.0 - ((f32(gy) + 0.5) / f32(h)) * 2.0;
      var roC = U.camOrigin.xyz;
      var rdC = normalize(U.camFwd.xyz + U.camRight.xyz * ndcX + U.camUp.xyz * ndcY);
      if (isOrtho) {
        roC = U.camOrigin.xyz + U.camRight.xyz * ndcX + U.camUp.xyz * ndcY;
        rdC = normalize(U.camFwd.xyz);
      }
      let nb = U.megaAccelOff.x;
      let rb = cwbvhRootBounds(CwbvhNode(accelBuf[nb], accelBuf[nb + 1u], accelBuf[nb + 2u], accelBuf[nb + 3u], accelBuf[nb + 4u]));
      let maxD = max(max(length(rb[0] - U.camOrigin.xyz), length(rb[1] - U.camOrigin.xyz)), 1.0);
      let pxStep = length(U.camRight.xyz) * (2.0 / f32(max(1u, w))) + length(U.camUp.xyz) * (2.0 / f32(max(1u, h)));
      let pad = select(pxStep * maxD * 1.5 + 0.02, pxStep * 1.5 + 0.02, isOrtho);
      let rootMin = rb[0] - vec3<f32>(pad);
      let rootMax = rb[1] + vec3<f32>(pad);
      if (U.miscF2.y < -0.5 || hitAabb(rootMin, rootMax, roC, safeInvDir(rdC), 1e20) >= 1e29) {
        var bgRad = vec3<f32>(0.0);
        var bgA = 1.0;
        if (bgMode == 1u) { bgRad = U.bgColor.xyz; }
        else if (bgMode == 2u) { bgA = 0.0; }
        else { bgRad = evalEnv(rdC); }
        let lum = dot(bgRad, vec3<f32>(0.2126, 0.7152, 0.0722));
        accumBuf[pixelIdx] = vec4<f32>(bgRad, bgA);
        gbufStats[pixelIdx] = vec4<f32>(lum, lum * lum, 1.0, 1.0);
        stateBuf[pixelIdx] = vec4<f32>(0.0, 0.0, 1.0, 2.0);
        clearRestirSlot(pixelIdx);
        return;
      }
    }
    accumBuf[pixelIdx] = vec4<f32>(0.0);
    gbufStats[pixelIdx] = vec4<f32>(0.0);
    stateBuf[pixelIdx] = vec4<f32>(0.0);
  } else {
    let prevSt = stateBuf[pixelIdx];
    if (prevSt.w >= 0.5) {
      // Already sky-culled (>=1.5) or adaptively converged (>=0.5)
      clearRestirSlot(pixelIdx);
      return;
    }
  }

  let hasPrev = U.prevOrigin.w > 0.5;
  var q = makeQmc(gx, gy, sampleIdx, U.counts.x);
  let j = qmc2D(&q);
  let pxFlt = clamp(U.miscF2.w, 0.25, 1.0);
  let jPx = vec2<f32>(0.5) + (j - vec2<f32>(0.5)) * pxFlt;
  let ndcX = ((f32(gx) + jPx.x) / f32(w)) * 2.0 - 1.0;
  let ndcY = 1.0 - ((f32(gy) + jPx.y) / f32(h)) * 2.0;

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

  let pxSpread = min(length(U.camRight.xyz) / max(f32(w), 1.0), length(U.camUp.xyz) / max(f32(h), 1.0)) * 2.0;
  let coneWidth = select(0.0, pxSpread, isOrtho);
  let coneSpread = select(pxSpread, 0.0, isOrtho);

  let rBase = slotIdx * 2u;
  wfPool[rBase] = vec4<f32>(ro, tShut);
  wfPool[rBase + 1u] = vec4<f32>(rd, bitcast<f32>(pixelIdx));

  let pBase = 4u * C + slotIdx * 4u;
  wfPool[pBase] = vec4<f32>(1.0, 1.0, 1.0, 0.0);
  wfPool[pBase + 1u] = vec4<f32>(0.0, 0.0, 0.0, 1.0);
  wfPool[pBase + 2u] = vec4<f32>(0.0, 0.0, 0.0, coneWidth);
  wfPool[pBase + 3u] = vec4<f32>(coneSpread, bitcast<f32>(q.dim), bitcast<f32>(2u), 0.0);

  let aBase = 8u * C + slotIdx * 4u;
  wfPool[aBase] = vec4<f32>(0.0);
  wfPool[aBase + 1u] = vec4<f32>(0.0);
  wfPool[aBase + 2u] = vec4<f32>(0.0, 0.0, 0.0, -2.0);
  let initVol01 = bitcast<f32>(pack2x16float(vec2<f32>(0.0, 0.0)));
  let initVol23 = bitcast<f32>(pack2x16float(vec2<f32>(0.0, 1.0)));
  wfPool[aBase + 3u] = vec4<f32>(0.0, 0.0, initVol01, initVol23);
  clearSvgfSlot(slotIdx);

  let qPos = atomicAdd(&wfCtrl[0], 1u);
  wfRayQueue[qPos] = slotIdx;
}
`;

// ─── Stage 3: Coherent BVH2/TLAS Closest-Hit Traversal (4 storage buffers) ───
export const WF_INTERSECT_WGSL = /* wgsl */ `
${WGSL_CORE_STRUCTS}
${WGSL_WF_STEP_STRUCT}

@group(0) @binding(0) var<uniform> U: Uniforms;
@group(0) @binding(1) var<storage, read> accelBuf: array<vec4<u32>>;
@group(0) @binding(2) var<storage, read_write> wfPool: array<vec4<f32>>;
@group(0) @binding(3) var<storage, read> wfRayQueue: array<u32>;
@group(0) @binding(4) var<storage, read> wfCtrl: array<u32>;

@group(1) @binding(0) var<uniform> wfStep: WfStep;

${WGSL_AABB_HELPER}
${WGSL_INST_PREV_LIB}
${WGSL_BVH_TRAVERSAL_LIB}

@compute @workgroup_size(64)
fn wfIntersectMain(@builtin(global_invocation_id) gid: vec3<u32>) {
  let activeCount = wfCtrl[0];
  if (gid.x >= activeCount) { return; }

  let C = wfStep.p1.x;
  let readBank = wfStep.p1.y;
  let slotIdx = wfRayQueue[readBank * C + gid.x];
  let pBase = 4u * C + slotIdx * 4u;
  if ((bitcast<u32>(wfPool[pBase + 3u].z) & 64u) != 0u) { return; }

  let rBase = slotIdx * 2u;
  let r0 = wfPool[rBase];
  let r1 = wfPool[rBase + 1u];

  let hit = intersectBvh(r0.xyz, r1.xyz, 1e20, r0.w);

  let hBase = 2u * C + slotIdx * 2u;
  wfPool[hBase] = vec4<f32>(hit.t, hit.u, hit.v, 0.0);
  wfPool[hBase + 1u] = vec4<f32>(bitcast<f32>(hit.tri), bitcast<f32>(hit.inst), 0.0, 0.0);
}
`;

// ─── Stage 3b: Dedicated Random-Walk Subsurface Scattering Stage (4 storage buffers, lazy-compiled on SSS scenes) ───
export const WF_SSS_WALK_WGSL = /* wgsl */ `
${WGSL_CORE_STRUCTS}
${WGSL_WF_STEP_STRUCT}

@group(0) @binding(0) var<uniform> U: Uniforms;
@group(0) @binding(1) var<storage, read> accelBuf: array<vec4<u32>>;
@group(0) @binding(2) var<storage, read_write> wfPool: array<vec4<f32>>;
@group(0) @binding(3) var<storage, read> wfRayQueue: array<u32>;
@group(0) @binding(4) var<storage, read> wfCtrl: array<u32>;

@group(1) @binding(0) var<uniform> wfStep: WfStep;

${WGSL_QMC_LIB}
${WGSL_AABB_HELPER}
${WGSL_INST_PREV_LIB}
${WGSL_BVH_TRAVERSAL_LIB}
${WGSL_RANDOM_WALK_SSS_LIB}

@compute @workgroup_size(64)
fn wfSssWalkMain(@builtin(global_invocation_id) gid: vec3<u32>) {
  let activeCount = wfCtrl[0];
  if (gid.x >= activeCount) { return; }

  let C = wfStep.p1.x;
  let readBank = wfStep.p1.y;
  let slotIdx = wfRayQueue[readBank * C + gid.x];

  let pBase = 4u * C + slotIdx * 4u;
  let ps3 = wfPool[pBase + 3u];
  let flags = bitcast<u32>(ps3.z);
  if ((flags & 64u) == 0u) { return; }

  let rBase = slotIdx * 2u;
  let r0 = wfPool[rBase];
  let r1 = wfPool[rBase + 1u];
  let hBase = 2u * C + slotIdx * 2u;
  let w = U.dims.x;
  let pixelIdx = bitcast<u32>(r1.w);
  let sss0 = wfPool[hBase];
  let sss1 = wfPool[hBase + 1u];
  let packedSss = unpack4x8unorm(bitcast<u32>(sss1.x));
  let sssAniso = clamp(packedSss.x * 2.0 - 1.0, -0.85, 0.85);
  let entryU = packedSss.y;
  let entryV = packedSss.z;
  let entryMat = bitcast<u32>(sss1.y);
  let entryTri = bitcast<u32>(sss1.z);
  let entryInst = bitcast<u32>(sss1.w);
  let ps2 = wfPool[pBase + 2u];
  let baseAlbedo = ps2.xyz;

  var q = makeQmc(pixelIdx % w, pixelIdx / w, wfStep.p0.x, U.counts.x);
  q.dim = bitcast<u32>(ps3.y);
  let walk = runRandomWalkSss(
    r0.xyz, r1.xyz, entryMat, baseAlbedo,
    sss0.xyz, sss0.w, sssAniso, r0.w, &q
  );
  wfPool[pBase + 2u] = vec4<f32>(0.0, 0.0, 0.0, ps2.w);
  var outFlags = flags & ~(64u | 128u | 256u | 512u);
  let curPs0 = wfPool[pBase];
  if (walk.exitKind == 0u) {
    outFlags = outFlags | 512u;
    wfPool[pBase] = vec4<f32>(0.0, 0.0, 0.0, curPs0.w);
    wfPool[hBase] = vec4<f32>(1e20, 0.0, 0.0, 0.0);
    wfPool[hBase + 1u] = vec4<f32>(bitcast<f32>(walk.hit.tri), bitcast<f32>(walk.hit.inst), 0.0, 0.0);
  } else if (walk.exitKind == 1u) {
    outFlags = outFlags | 128u;
    wfPool[pBase] = vec4<f32>(curPs0.xyz * walk.throughput, curPs0.w);
    wfPool[rBase] = vec4<f32>(walk.prevPt, r0.w);
    wfPool[rBase + 1u] = vec4<f32>(walk.stepDir, r1.w);
    wfPool[hBase] = vec4<f32>(walk.hit.t, walk.hit.u, walk.hit.v, 0.0);
    wfPool[hBase + 1u] = vec4<f32>(bitcast<f32>(walk.hit.tri), bitcast<f32>(walk.hit.inst), 0.0, 0.0);
  } else {
    outFlags = outFlags | 256u;
    wfPool[pBase] = vec4<f32>(curPs0.xyz * walk.throughput, curPs0.w);
    wfPool[rBase] = vec4<f32>(r0.xyz, r0.w);
    wfPool[rBase + 1u] = vec4<f32>(walk.stepDir, r1.w);
    wfPool[hBase] = vec4<f32>(0.0, entryU, entryV, 0.0);
    wfPool[hBase + 1u] = vec4<f32>(bitcast<f32>(entryTri), bitcast<f32>(entryInst), 0.0, 0.0);
  }
  wfPool[pBase + 3u] = vec4<f32>(ps3.x, bitcast<f32>(q.dim), bitcast<f32>(outFlags), ps3.w);
}
`;

// ─── Stage 3c: Lazy WebGPU Heterogeneous Volumetrics (5 storage buffers, Woodcock Delta Tracking + God Rays NEE) ───
export const WF_VOLUME_WGSL = /* wgsl */ `
${WGSL_CORE_STRUCTS}
${WGSL_WF_STEP_STRUCT}

@group(0) @binding(0) var<uniform> U: Uniforms;
@group(0) @binding(1) var<storage, read> accelBuf: array<vec4<u32>>;
@group(0) @binding(2) var<storage, read> lightTreeBuf: array<vec4<u32>>;
@group(0) @binding(3) var<storage, read_write> wfPool: array<vec4<f32>>;
@group(0) @binding(4) var<storage, read> wfRayQueue: array<u32>;
@group(0) @binding(5) var<storage, read> wfCtrl: array<u32>;
@group(0) @binding(6) var<uniform> volU: VolumeUniforms;
@group(0) @binding(7) var envTex: texture_2d<f32>;

@group(1) @binding(0) var<uniform> wfStep: WfStep;

${WGSL_QMC_LIB}
${WGSL_AABB_HELPER}
${WGSL_AOV_PACK_LIB}
${WGSL_INST_PREV_LIB}
${WGSL_BVH_TRAVERSAL_LIB}
${WGSL_ENV_EVAL_LIB}
${WGSL_LIGHT_ACCESS_LIB}
${WGSL_LIGHT_BVH_LIB}
${WGSL_SSS_MATH_LIB}
${WGSL_VOLUME_LIB}

fn volEvalAnalyticLight(p: vec3<f32>, vDir: vec3<f32>, g: f32, tShut: f32, q: ptr<function, QmcSampler>) -> vec3<f32> {
  let numL = U.counts.y;
  if (numL == 0u) { return vec3<f32>(0.0); }
  var ls = LightBvhSample(0u, 1.0, 0u);
  if ((U.chunk.z & 4u) != 0u) {
    ls = sampleAnalyticLightBvh(p, vec3<f32>(0.0, 1.0, 0.0), true, qmc1D(q));
  } else {
    ls = LightBvhSample(min(u32(qmc1D(q) * f32(numL)), numL - 1u), 1.0 / f32(numL), 1u);
  }
  if (ls.valid == 0u || ls.pmf <= 0.0) { return vec3<f32>(0.0); }
  let lb = ls.idx * 4u;
  let l0 = loadLightVec4(lb);
  let l1 = loadLightVec4(lb + 1u);
  let l2 = loadLightVec4(lb + 2u);
  let l3 = loadLightVec4(lb + 3u);
  let kind = u32(round(l0.x));
  let lpos = vec3<f32>(l0.y, l0.z, l0.w);
  let lcol = vec3<f32>(l1.x, l1.y, l1.z);
  let ldirRaw = vec3<f32>(l1.w, l2.x, l2.y);
  let lrad = l2.z;
  let noShadow = (kind != 3u) && (l3.w > 0.5);
  let r2 = qmc2D(q);
  var wi = vec3<f32>(0.0);
  var dist: f32 = 1e20;
  var lradVal = vec3<f32>(0.0);
  var valid = false;

  if (kind == 1u) {
    let baseDir = normalize(ldirRaw);
    wi = baseDir;
    if (lrad > 1e-5) {
      let basisL = sssBuildBasis(baseDir);
      let r = sqrt(r2.x) * sin(lrad);
      let phi = TWO_PI * r2.y;
      wi = normalize(baseDir + basisL[0] * (r * cos(phi)) + basisL[1] * (r * sin(phi)));
    }
    lradVal = lcol;
    valid = true;
  } else if (kind == 0u || kind == 2u) {
    var lightPt = lpos;
    if (lrad > 1e-5) {
      let z = 1.0 - 2.0 * r2.x;
      let r = sqrt(max(0.0, 1.0 - z * z));
      let phi = TWO_PI * r2.y;
      lightPt = lpos + vec3<f32>(r * cos(phi), r * sin(phi), z) * lrad;
    }
    let to = lightPt - p;
    let d2 = dot(to, to);
    if (d2 > 1e-8) {
      dist = sqrt(d2);
      let rangeMax = l3.y;
      if (rangeMax <= 0.0 || dist < rangeMax) {
        wi = to / dist;
        var rangeWin: f32 = 1.0;
        if (rangeMax > 0.0) {
          let rNorm = dist / rangeMax;
          let r4 = rNorm * rNorm * rNorm * rNorm;
          let rf = clamp(1.0 - r4, 0.0, 1.0);
          rangeWin = rf * rf;
        }
        let rawDecay = l3.z;
        var decay: f32 = 2.0;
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
        lradVal = lcol * atten;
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
    let to = lightPt - p;
    let d2 = dot(to, to);
    if (d2 > 1e-8) {
      dist = sqrt(d2);
      wi = to / dist;
      let cosL = dot(-wi, lnorm);
      if (cosL > 1e-4) {
        let area = 4.0 * hw * hh;
        lradVal = lcol * (area * cosL / d2);
        valid = true;
      }
    }
  }

  if (!valid) { return vec3<f32>(0.0); }
  let tr = select(volShadowTransmittance(p, wi, dist, tShut, q), 1.0, noShadow);
  if (tr <= 0.0) { return vec3<f32>(0.0); }
  let phase = volPhaseHG(dot(vDir, wi), g);
  return lradVal * (phase * tr / ls.pmf);
}

@compute @workgroup_size(64)
fn wfVolumeMain(@builtin(global_invocation_id) gid: vec3<u32>) {
  let activeCount = wfCtrl[0];
  if (gid.x >= activeCount) { return; }
  let maj = max(volU.p0.x, 0.0);
  if (maj <= 1e-6) { return; }

  let sampleIdx = wfStep.p0.x;
  let bounce = wfStep.p0.y;
  let maxBounces = max(1u, U.dims.w);
  if (bounce >= maxBounces) { return; }
  let C = wfStep.p1.x;
  let readBank = wfStep.p1.y;
  let slotIdx = wfRayQueue[readBank * C + gid.x];

  let pBase = 4u * C + slotIdx * 4u;
  let ps3 = wfPool[pBase + 3u];
  let flags = bitcast<u32>(ps3.z);
  if ((flags & (4u | 64u | 128u | 256u | 512u)) != 0u) { return; }

  let rBase = slotIdx * 2u;
  let r0 = wfPool[rBase];
  let r1 = wfPool[rBase + 1u];
  let ro = r0.xyz;
  let tShut = r0.w;
  let rd = r1.xyz;
  let pixelIdx = bitcast<u32>(r1.w);

  let hBase = 2u * C + slotIdx * 2u;
  let h0 = wfPool[hBase];
  let h1 = wfPool[hBase + 1u];
  let hitTri = bitcast<u32>(h1.x);
  let surfDist = select(h0.x, volU.p0.z, hitTri == 0xFFFFFFFFu);

  let seg = volIntersectDomain(ro, rd, surfDist);
  if (seg.y <= seg.x + 1e-5) { return; }

  let w = U.dims.x;
  var q = makeQmc(pixelIdx % w, pixelIdx / w, sampleIdx, U.counts.x);
  q.dim = bitcast<u32>(ps3.y);

  var aovDone = (flags & 1u) != 0u;
  let isDecoupled = (wfStep.p1.z & 32u) != 0u;
  if (isDecoupled && bounce == 0u) {
    if (!aovDone && hitTri == 0xFFFFFFFFu) {
      let aBase = 8u * C + slotIdx * 4u;
      wfPool[aBase] = vec4<f32>(1.0, 1.0, 1.0, 12.0);
      wfPool[aBase + 1u] = packAovNormalMotion(-rd, vec3<f32>(0.0));
      wfPool[aBase + 2u] = vec4<f32>(ro + rd * 12.0, -3.0);
      wfPool[aBase + 3u].x = 1.0;
      wfPool[aBase + 3u].y = 0.0;
      aovDone = true;
    }
    let alb = clamp(volU.p1.xyz, vec3<f32>(0.0), vec3<f32>(1.0));
    let emitVol = max(volU.p2.xyz, vec3<f32>(0.0));
    let g = clamp(volU.p0.y, -0.85, 0.85);
    var tVol: f32 = 1.0;
    var lVol = vec3<f32>(0.0);
    var curP = ro;
    var curDir = rd;
    var curW: f32 = 0.0;
    var hasScatter = false;

    if (volU.p0.w <= 1e-5 && volU.p2.w <= 1e-4) {
      let segLen = max(0.0, seg.y - seg.x);
      tVol = clamp(exp(-maj * segLen), 0.0, 1.0);
      let scatterProb = 1.0 - tVol;
      if (scatterProb > 1e-6) {
        let uS = qmc1D(&q);
        let tScat = seg.x - log(max(1.0 - uS * scatterProb, 1e-7)) / maj;
        let pScat = ro + rd * tScat;
        var lScat = emitVol;
        if (U.counts.y > 0u) {
          lScat += alb * volEvalAnalyticLight(pScat, rd, g, tShut, &q);
        }
        if (U.bgColor.w > 0.0) {
          let wiEnv = sssSampleHenyeyGreenstein(rd, g, qmc2D(&q));
          let trEnv = volShadowTransmittance(pScat, wiEnv, max(volU.p0.z, 0.1), tShut, &q);
          lScat += alb * evalEnv(wiEnv) * trEnv;
        }
        lVol = lScat * scatterProb;
        curP = pScat;
        curW = scatterProb;
        hasScatter = true;
      }
    } else {
      var tRt = seg.x;
      var trRt: f32 = 1.0;
      var wSumRt: f32 = 0.0;
      var selPRt = ro + rd * seg.x;
      var stRt: u32 = 0u;
      while (stRt < 64u) {
        let dt = -log(max(1.0 - qmc1D(&q), 1e-7)) / maj;
        tRt += dt;
        if (tRt >= seg.y) { break; }
        let pRt = ro + rd * tRt;
        let dLoc = volEvalDensity(pRt);
        let prob = clamp(dLoc / maj, 0.0, 1.0);
        if (prob > 1e-5) {
          let wSc = trRt * prob;
          wSumRt += wSc;
          if (qmc1D(&q) * wSumRt < wSc) {
            selPRt = pRt;
          }
          trRt *= (1.0 - prob);
          if (trRt < 1e-4) {
            trRt = 0.0;
            break;
          }
        }
        stRt += 1u;
      }
      if (stRt >= 64u && tRt < seg.y) {
        trRt *= exp(-maj * (seg.y - tRt) * 0.5);
      }
      tVol = clamp(trRt, 0.0, 1.0);
      if (wSumRt > 1e-6) {
        var lScat = emitVol;
        if (U.counts.y > 0u) {
          lScat += alb * volEvalAnalyticLight(selPRt, rd, g, tShut, &q);
        }
        if (U.bgColor.w > 0.0) {
          let wiEnv = sssSampleHenyeyGreenstein(rd, g, qmc2D(&q));
          let trEnv = volShadowTransmittance(selPRt, wiEnv, max(volU.p0.z, 0.1), tShut, &q);
          lScat += alb * evalEnv(wiEnv) * trEnv;
        }
        lVol = lScat * wSumRt;
        curP = selPRt;
        curW = wSumRt;
        hasScatter = true;
      }
    }

    if (hasScatter && maxBounces >= 2u && curW > 1e-4) {
      var thrV = alb * curW;
      let maxVb = min(maxBounces, 3u);
      let isHomog = volU.p0.w <= 1e-5 && volU.p2.w <= 1e-4;
      for (var vb: u32 = 1u; vb < maxVb; vb += 1u) {
        let dirB = sssSampleHenyeyGreenstein(curDir, g, qmc2D(&q));
        let hB = intersectBvh(curP, dirB, max(volU.p0.z, 0.1), tShut);
        let dBMax = select(hB.t, volU.p0.z, hB.tri == 0xFFFFFFFFu);
        let segB = volIntersectDomain(curP, dirB, dBMax);
        if (segB.y <= segB.x + 1e-5) { break; }
        let lenB = segB.y - segB.x;
        var scatB: f32 = 0.0;
        var pNext = curP;
        if (isHomog) {
          let tVolB = clamp(exp(-maj * lenB), 0.0, 1.0);
          scatB = 1.0 - tVolB;
          if (scatB <= 1e-5) { break; }
          let tScatB = segB.x - log(max(1.0 - qmc1D(&q) * scatB, 1e-7)) / maj;
          pNext = curP + dirB * tScatB;
        } else {
          let midB = curP + dirB * (0.5 * (segB.x + segB.y));
          let dEff = max(volEvalDensity(midB), 0.0);
          let tVolB = clamp(exp(-dEff * lenB), 0.0, 1.0);
          scatB = 1.0 - tVolB;
          if (scatB <= 1e-5) { break; }
          let tScatB = segB.x + qmc1D(&q) * lenB;
          let dLocB = volEvalDensity(curP + dirB * tScatB);
          if (dLocB <= 1e-5) { break; }
          pNext = curP + dirB * tScatB;
          scatB = clamp(scatB * (dLocB / max(dEff, 1e-5)), 0.0, 1.0);
        }
        var lB = emitVol;
        if (U.counts.y > 0u) {
          lB += alb * volEvalAnalyticLight(pNext, dirB, g, tShut, &q);
        }
        if (U.bgColor.w > 0.0) {
          let wiEnvB = sssSampleHenyeyGreenstein(dirB, g, qmc2D(&q));
          let trEnvB = volShadowTransmittance(pNext, wiEnvB, max(volU.p0.z, 0.1), tShut, &q);
          lB += alb * evalEnv(wiEnvB) * trEnvB;
        }
        lVol += thrV * scatB * lB;
        thrV *= alb * scatB;
        if (thrV.x + thrV.y + thrV.z <= 1e-4) { break; }
        curP = pNext;
        curDir = dirB;
      }
    }

    let aBaseV = 8u * C + slotIdx * 4u;
    wfPool[aBaseV + 3u].z = bitcast<f32>(pack2x16float(clamp(lVol.xy, vec2<f32>(0.0), vec2<f32>(65000.0))));
    wfPool[aBaseV + 3u].w = bitcast<f32>(pack2x16float(vec2<f32>(clamp(lVol.z, 0.0, 65000.0), clamp(tVol, 0.0, 1.0))));
    let outFlagsVolP = (flags & ~1u) | (select(0u, 1u, aovDone));
    wfPool[pBase + 3u] = vec4<f32>(ps3.x, bitcast<f32>(q.dim), bitcast<f32>(outFlagsVolP), ps3.w);
    return;
  }

  var t = seg.x;
  var scattered = false;
  var step: u32 = 0u;
  if (volU.p0.w <= 1e-5 && volU.p2.w <= 1e-4) {
    let dt = -log(max(1.0 - qmc1D(&q), 1e-7)) / maj;
    t += dt;
    if (t < seg.y) { scattered = true; }
  } else {
    while (step < 64u) {
      let dt = -log(max(1.0 - qmc1D(&q), 1e-7)) / maj;
      t += dt;
      if (t >= seg.y) { break; }
      let dLoc = volEvalDensity(ro + rd * t);
      if (qmc1D(&q) < clamp(dLoc / maj, 0.0, 1.0)) {
        scattered = true;
        break;
      }
      step += 1u;
    }
  }

  if (!aovDone && bounce == 0u && hitTri == 0xFFFFFFFFu) {
    let aBase = 8u * C + slotIdx * 4u;
    wfPool[aBase] = vec4<f32>(1.0, 1.0, 1.0, 12.0);
    wfPool[aBase + 1u] = packAovNormalMotion(-rd, vec3<f32>(0.0));
    wfPool[aBase + 2u] = vec4<f32>(ro + rd * 12.0, -3.0);
    wfPool[aBase + 3u] = vec4<f32>(1.0, 0.0, 0.0, 0.0);
    aovDone = true;
  }

  let ps0 = wfPool[pBase];
  var thr = ps0.xyz;
  if (!scattered) {
    if (step >= 64u && t < seg.y) {
      thr = thr * exp(-maj * (seg.y - t) * 0.5);
      wfPool[pBase] = vec4<f32>(thr, ps0.w);
    }
    let outFlagsMiss = (flags & ~1u) | (select(0u, 1u, aovDone));
    wfPool[pBase + 3u] = vec4<f32>(ps3.x, bitcast<f32>(q.dim), bitcast<f32>(outFlagsMiss), ps3.w);
    return;
  }

  let p = ro + rd * t;
  let ps1 = wfPool[pBase + 1u];
  var rad = ps1.xyz;
  let alpha = ps1.w;
  let alb = clamp(volU.p1.xyz, vec3<f32>(0.0), vec3<f32>(1.0));
  let emitVol = max(volU.p2.xyz, vec3<f32>(0.0));
  let g = clamp(volU.p0.y, -0.85, 0.85);

  rad = rad + thr * emitVol;
  thr = thr * alb;

  if (U.counts.y > 0u) {
    rad = rad + thr * volEvalAnalyticLight(p, rd, g, tShut, &q);
  }
  if ((bounce + 1u) >= maxBounces && U.bgColor.w > 0.0) {
    let wiEnv = sssSampleHenyeyGreenstein(rd, g, qmc2D(&q));
    let trEnv = volShadowTransmittance(p, wiEnv, max(volU.p0.z, 0.1), tShut, &q);
    rad = rad + thr * evalEnv(wiEnv) * trEnv;
  }

  let newDir = sssSampleHenyeyGreenstein(rd, g, qmc2D(&q));
  let hgPdf = max(volPhaseHG(dot(rd, newDir), g), 1e-4);

  let stashPrimaryAov = (bounce == 0u) && (hitTri != 0xFFFFFFFFu) && !aovDone;
  if (stashPrimaryAov) {
    let aBaseVol = 8u * C + slotIdx * 4u;
    wfPool[aBaseVol] = vec4<f32>(p, tShut);
    wfPool[aBaseVol + 1u] = vec4<f32>(newDir, r1.w);
  } else {
    let invalidId = U.counts.x * 0u + 0xFFFFFFFFu;
    wfPool[rBase] = vec4<f32>(p, tShut);
    wfPool[rBase + 1u] = vec4<f32>(newDir, r1.w);
    wfPool[hBase] = vec4<f32>(1e20, 0.0, 0.0, 0.0);
    wfPool[hBase + 1u] = vec4<f32>(bitcast<f32>(invalidId), bitcast<f32>(invalidId), 0.0, 0.0);
  }
  wfPool[pBase] = vec4<f32>(thr, hgPdf);
  wfPool[pBase + 1u] = vec4<f32>(rad, select(alpha, 1.0, bounce == 0u));
  let outFlags = (select(0u, 1u, aovDone)) | 8u | 1024u | (flags & (48u | 0x7000u));
  wfPool[pBase + 3u] = vec4<f32>(ps3.x, bitcast<f32>(q.dim), bitcast<f32>(outFlags), ps3.w);
}
`;

// ─── Stage 5: Unified 1D ShadowRayQueue Transmittance (6 storage buffers) ───
export const WF_SHADOW_WGSL = /* wgsl */ `
${WGSL_CORE_STRUCTS}
${WGSL_WF_STEP_STRUCT}

@group(0) @binding(0) var<uniform> U: Uniforms;
@group(0) @binding(1) var<storage, read> accelBuf: array<vec4<u32>>;
@group(0) @binding(2) var<storage, read> sceneAttrBuf: array<vec4<u32>>;
@group(0) @binding(3) var<storage, read_write> wfShadowBuf: array<vec4<f32>>;
@group(0) @binding(4) var<storage, read_write> wfPool: array<vec4<f32>>;
@group(0) @binding(5) var<storage, read> wfCtrl: array<u32>;
@group(0) @binding(6) var<storage, read_write> restirDiBuf: array<vec4<u32>>;
@group(0) @binding(7) var<uniform> texAtlas: TexAtlasUniforms;
@group(0) @binding(8) var texArr0: texture_2d_array<f32>;
@group(0) @binding(9) var atlasSampler: sampler;
@group(0) @binding(10) var texArr1: texture_2d_array<f32>;
@group(0) @binding(11) var texArr2: texture_2d_array<f32>;
@group(0) @binding(12) var clampSampler: sampler;
@group(0) @binding(13) var repeatClampSampler: sampler;
@group(0) @binding(14) var clampRepeatSampler: sampler;

@group(1) @binding(0) var<uniform> wfStep: WfStep;

${WGSL_TEX_SAMPLING_LIB}
${WGSL_AABB_HELPER}
${WGSL_INST_PREV_LIB}
${WGSL_SCENE_ATTR_LIB}
${WGSL_BVH_TRAVERSAL_LIB}
${WGSL_SHADER_VM_CORE_LIB}
${WGSL_SHADOW_TRANSMITTANCE_LIB}

@compute @workgroup_size(64)
fn wfShadowMain(@builtin(global_invocation_id) gid: vec3<u32>) {
  let cnt = wfCtrl[2u];
  if (gid.x >= cnt) { return; }

  let C = wfStep.p1.x;
  let sBase = gid.x * 4u;
  let s0 = wfShadowBuf[sBase];
  let s1 = wfShadowBuf[sBase + 1u];
  let s2 = wfShadowBuf[sBase + 2u];
  let s3 = wfShadowBuf[sBase + 3u];
  let rawTarget = bitcast<u32>(s2.w);
  if (rawTarget == 0x40000000u) { return; }

  let trSh = shadowTransmittance(s0.xyz, s1.xyz, s0.w, s1.w);
  let hasVis = (trSh.x + trSh.y + trSh.z) > 0.0;
  let visContrib = select(vec3<f32>(0.0), s2.xyz * trSh, hasVis);
  if ((rawTarget & 0x80000000u) != 0u) {
    if (hasVis) {
      let sf = clamp(s3.xyz, vec3<f32>(0.0), vec3<f32>(1.0));
      let cDiff = visContrib * (vec3<f32>(1.0) - sf);
      let cSpec = visContrib * sf;
      let localIdx = rawTarget & 0x7FFFFFFFu;
      let superCount = max(1u, wfStep.p2.y);
      let directBank = wfStep.p2.z & 1u;
      let outOff = (4u + directBank * 2u) * superCount + localIdx * 2u;
      let cur0 = bitcast<vec4<f32>>(restirDiBuf[outOff]);
      let cur1 = bitcast<vec4<f32>>(restirDiBuf[outOff + 1u]);
      restirDiBuf[outOff] = bitcast<vec4<u32>>(vec4<f32>(cur0.rgb + cDiff, 1.0));
      restirDiBuf[outOff + 1u] = bitcast<vec4<u32>>(vec4<f32>(cur1.rgb + cSpec, 1.0));
    }
  } else {
    wfShadowBuf[sBase + 2u] = vec4<f32>(visContrib, s2.w);
  }
}
`;

// ─── Stage 6b: Deterministic Per-Slot Shadow Reduction (4 storage buffers, zero race) ───
export const WF_SHADOW_REDUCE_WGSL = /* wgsl */ `
${WGSL_WF_STEP_STRUCT}

@group(0) @binding(0) var<storage, read_write> wfPool: array<vec4<f32>>;
@group(0) @binding(1) var<storage, read_write> wfRayQueue: array<u32>;
@group(0) @binding(2) var<storage, read> wfShadowBuf: array<vec4<f32>>;
@group(0) @binding(3) var<storage, read_write> restirDiBuf: array<vec4<u32>>;

@group(1) @binding(0) var<uniform> wfStep: WfStep;

@compute @workgroup_size(64)
fn wfShadowReduceMain(@builtin(global_invocation_id) gid: vec3<u32>) {
  let slotIdx = gid.x;
  let tileCount = wfStep.p0.w;
  if (slotIdx >= tileCount) { return; }

  let C = wfStep.p1.x;
  let packedRange = wfRayQueue[2u * C + slotIdx];
  if (packedRange == 0u) { return; }
  wfRayQueue[2u * C + slotIdx] = 0u;

  let shCnt = min(packedRange & 3u, 3u);
  let shStart = packedRange >> 2u;
  let isDecoupled = (wfStep.p1.z & 32u) != 0u;

  var nonPrimaryRad = vec3<f32>(0.0);
  var primaryDiff = vec3<f32>(0.0);
  var primarySpec = vec3<f32>(0.0);
  var hasPrimary = false;

  for (var k = 0u; k < shCnt; k = k + 1u) {
    let sBase = (shStart + k) * 4u;
    let visContrib = wfShadowBuf[sBase + 2u].xyz;
    let s3 = wfShadowBuf[sBase + 3u];
    if (isDecoupled && s3.w > 0.5) {
      let sf = clamp(s3.xyz, vec3<f32>(0.0), vec3<f32>(1.0));
      primaryDiff = primaryDiff + visContrib * (vec3<f32>(1.0) - sf);
      primarySpec = primarySpec + visContrib * sf;
      hasPrimary = true;
    } else {
      nonPrimaryRad = nonPrimaryRad + visContrib;
    }
  }

  if (hasPrimary) {
    let svBase = wfStep.p2.w + slotIdx * 5u;
    let curD = bitcast<vec4<f32>>(restirDiBuf[svBase]);
    let curS = bitcast<vec4<f32>>(restirDiBuf[svBase + 1u]);
    restirDiBuf[svBase] = bitcast<vec4<u32>>(vec4<f32>(curD.rgb + primaryDiff, curD.w));
    restirDiBuf[svBase + 1u] = bitcast<vec4<u32>>(vec4<f32>(curS.rgb + primarySpec, curS.w));
  }
  if (nonPrimaryRad.x + nonPrimaryRad.y + nonPrimaryRad.z > 0.0) {
    let pBase = 4u * C + slotIdx * 4u;
    let cur = wfPool[pBase + 1u];
    wfPool[pBase + 1u] = vec4<f32>(cur.xyz + nonPrimaryRad, cur.w);
  }
}
`;

const _syncWfSections = assembleWfShadeRestirShadersSync(getRestirDiIncludes());
export const WAVEFRONT_WGSL_SHADERS = Object.freeze({
  wfPrepIndirect: WF_PREP_INDIRECT_WGSL,
  wfRayGen: WF_RAYGEN_WGSL,
  wfIntersect: WF_INTERSECT_WGSL,
  wfSssWalk: WF_SSS_WALK_WGSL,
  wfVolume: WF_VOLUME_WGSL,
  wfShade: _syncWfSections.WF_SHADE_RESTIR || '',
  wfShadow: WF_SHADOW_WGSL,
  wfShadowReduce: WF_SHADOW_REDUCE_WGSL,
  wfAccum: _syncWfSections.WF_ACCUM || '',
  wfAccumGbuf: _syncWfSections.WF_ACCUM_GBUF || '',
  wfAccumMotion: _syncWfSections.WF_ACCUM_MOTION || '',
});

export async function createWavefrontSssPipeline(device, compileAndCheck, layouts) {
  const mod = await compileAndCheck('wf_sss_walk', WF_SSS_WALK_WGSL);
  const layout = device.createPipelineLayout({ bindGroupLayouts: [layouts.intersectBGL, layouts.wfStepBGL] });
  return device.createComputePipelineAsync({ layout, compute: { module: mod, entryPoint: 'wfSssWalkMain' } });
}

export async function createWavefrontVolumePipeline(device, compileAndCheck, wfStepBGL) {
  const volumeBGL = makeBgl(device, [
    { binding: 0, kind: 'uniform' },
    { binding: 1, kind: 'ro-storage' },
    { binding: 2, kind: 'ro-storage' },
    { binding: 3, kind: 'rw-storage' },
    { binding: 4, kind: 'ro-storage' },
    { binding: 5, kind: 'ro-storage' },
    { binding: 6, kind: 'uniform' },
    { binding: 7, kind: 'tex-2d-unfilterable' },
  ]);
  const mod = await compileAndCheck('wf_volume', WF_VOLUME_WGSL);
  const layout = device.createPipelineLayout({ bindGroupLayouts: [volumeBGL, wfStepBGL] });
  const pipeline = await device.createComputePipelineAsync({ layout, compute: { module: mod, entryPoint: 'wfVolumeMain' } });
  return { volumeBGL, pipeline };
}

function makeBgl(device, specs) {
  return device.createBindGroupLayout({
    entries: specs.map((s) => {
      const entry = { binding: s.binding, visibility: GPUShaderStage.COMPUTE };
      if (s.kind === 'uniform') entry.buffer = { type: 'uniform' };
      else if (s.kind === 'ro-storage') entry.buffer = { type: 'read-only-storage' };
      else if (s.kind === 'rw-storage') entry.buffer = { type: 'storage' };
      else if (s.kind === 'sampler') entry.sampler = { type: 'filtering' };
      else if (s.kind === 'tex-2d-array') entry.texture = { sampleType: 'float', viewDimension: '2d-array' };
      else if (s.kind === 'tex-2d-unfilterable') entry.texture = { sampleType: 'unfilterable-float', viewDimension: '2d' };
      else if (s.kind === 'storage-tex-rgba16f') entry.storageTexture = { access: 'write-only', format: 'rgba16float', viewDimension: '2d' };
      else if (s.kind === 'storage-tex-rgba32f') entry.storageTexture = { access: 'write-only', format: 'rgba32float', viewDimension: '2d' };
      return entry;
    }),
  });
}

export function createWfStepBgl(device) {
  return device.createBindGroupLayout({
    entries: [{
      binding: 0,
      visibility: GPUShaderStage.COMPUTE,
      buffer: { type: 'uniform', hasDynamicOffset: true, minBindingSize: 48 },
    }],
  });
}

/**
 * Compiles all 6 Wavefront compute pipelines using explicit bind-group layouts compliant with
 * strict WebGPU 1.0 Core (<= 8 storage buffers/stage, unified 3 Mega-Buffers + 1D ShadowRayQueue).
 */
export async function createWavefrontPipelines(device, compileAndCheck, existingWfStepBGL = null, existingRestirSections = null) {
  const wfStepBGL = existingWfStepBGL || createWfStepBgl(device);
  const sections = existingRestirSections || await loadWfShadeRestirShaders(getRestirDiIncludes());

  // 2 storage buffers
  const prepBGL = makeBgl(device, [
    { binding: 0, kind: 'rw-storage' },
    { binding: 1, kind: 'rw-storage' },
  ]);
  // 8 storage buffers (accelBuf, accumBuf, gbuf, stateBuf, wfPool, wfRayQueue, wfCtrl, restirDiBuf)
  const rayGenBGL = makeBgl(device, [
    { binding: 0, kind: 'uniform' },
    { binding: 1, kind: 'ro-storage' },
    { binding: 2, kind: 'rw-storage' },
    { binding: 3, kind: 'rw-storage' },
    { binding: 4, kind: 'rw-storage' },
    { binding: 5, kind: 'rw-storage' },
    { binding: 6, kind: 'rw-storage' },
    { binding: 7, kind: 'rw-storage' },
    { binding: 8, kind: 'tex-2d-unfilterable' },
    { binding: 9, kind: 'rw-storage' },
  ]);
  // 4 storage buffers (accelBuf, wfPool, wfRayQueue, wfCtrl)
  const intersectBGL = makeBgl(device, [
    { binding: 0, kind: 'uniform' },
    { binding: 1, kind: 'ro-storage' },
    { binding: 2, kind: 'rw-storage' },
    { binding: 3, kind: 'ro-storage' },
    { binding: 4, kind: 'ro-storage' },
  ]);
  // 8 storage buffers (accelBuf, sceneAttrBuf, lightTreeBuf, wfPool, wfRayQueue, wfShadowBuf, wfCtrl, restirDiBuf)
  const shadeBGL = makeBgl(device, [
    { binding: 0, kind: 'uniform' },
    { binding: 1, kind: 'ro-storage' },
    { binding: 2, kind: 'ro-storage' },
    { binding: 3, kind: 'ro-storage' },
    { binding: 4, kind: 'rw-storage' },
    { binding: 5, kind: 'rw-storage' },
    { binding: 6, kind: 'rw-storage' },
    { binding: 7, kind: 'rw-storage' },
    { binding: 8, kind: 'rw-storage' },
    { binding: 9, kind: 'uniform' },
    { binding: 10, kind: 'tex-2d-array' },
    { binding: 11, kind: 'sampler' },
    { binding: 12, kind: 'tex-2d-unfilterable' },
    { binding: 13, kind: 'tex-2d-array' },
    { binding: 14, kind: 'tex-2d-array' },
    { binding: 15, kind: 'sampler' },
    { binding: 16, kind: 'sampler' },
    { binding: 17, kind: 'sampler' },
  ]);
  // 6 storage buffers (accelBuf, sceneAttrBuf, wfShadowBuf, wfPool, wfCtrl, restirDiBuf)
  const shadowBGL = makeBgl(device, [
    { binding: 0, kind: 'uniform' },
    { binding: 1, kind: 'ro-storage' },
    { binding: 2, kind: 'ro-storage' },
    { binding: 3, kind: 'rw-storage' },
    { binding: 4, kind: 'rw-storage' },
    { binding: 5, kind: 'ro-storage' },
    { binding: 6, kind: 'rw-storage' },
    { binding: 7, kind: 'uniform' },
    { binding: 8, kind: 'tex-2d-array' },
    { binding: 9, kind: 'sampler' },
    { binding: 10, kind: 'tex-2d-array' },
    { binding: 11, kind: 'tex-2d-array' },
    { binding: 12, kind: 'sampler' },
    { binding: 13, kind: 'sampler' },
    { binding: 14, kind: 'sampler' },
  ]);
  // 6 storage buffers (accumBuf, gbuf, stateBuf, wfPool, restirDiBuf, denoiseA) + 4 sampled + 4 storage write textures
  const accumBGL = makeBgl(device, [
    { binding: 0, kind: 'uniform' },
    { binding: 1, kind: 'rw-storage' },
    { binding: 2, kind: 'rw-storage' },
    { binding: 3, kind: 'rw-storage' },
    { binding: 4, kind: 'ro-storage' },
    { binding: 5, kind: 'ro-storage' },
    { binding: 6, kind: 'rw-storage' },
    { binding: 7, kind: 'tex-2d-unfilterable' },
    { binding: 8, kind: 'tex-2d-unfilterable' },
    { binding: 9, kind: 'tex-2d-unfilterable' },
    { binding: 10, kind: 'tex-2d-unfilterable' },
    { binding: 11, kind: 'storage-tex-rgba16f' },
    { binding: 12, kind: 'storage-tex-rgba16f' },
    { binding: 13, kind: 'storage-tex-rgba16f' },
    { binding: 14, kind: 'storage-tex-rgba16f' },
  ]);
  // 4 storage buffers (gbuf, stateBuf, wfPool, restirDiBuf) + 4 sampled + 4 storage write textures (3x rgba16f, 1x rgba32f)
  const accumGbufBGL = makeBgl(device, [
    { binding: 0, kind: 'uniform' },
    { binding: 1, kind: 'ro-storage' },
    { binding: 2, kind: 'ro-storage' },
    { binding: 3, kind: 'ro-storage' },
    { binding: 4, kind: 'ro-storage' },
    { binding: 5, kind: 'tex-2d-unfilterable' },
    { binding: 6, kind: 'tex-2d-unfilterable' },
    { binding: 7, kind: 'tex-2d-unfilterable' },
    { binding: 8, kind: 'tex-2d-unfilterable' },
    { binding: 9, kind: 'storage-tex-rgba16f' },
    { binding: 10, kind: 'storage-tex-rgba16f' },
    { binding: 11, kind: 'storage-tex-rgba32f' },
    { binding: 12, kind: 'storage-tex-rgba16f' },
  ]);
  // 4 storage buffers (wfPool, wfRayQueue, wfShadowBuf, restirDiBuf)
  const shadowReduceBGL = makeBgl(device, [
    { binding: 0, kind: 'rw-storage' },
    { binding: 1, kind: 'rw-storage' },
    { binding: 2, kind: 'ro-storage' },
    { binding: 3, kind: 'rw-storage' },
  ]);
  // 3 storage buffers (gbufStats, stateBuf, wfPool) + 2 sampled + 1 storage write texture (rgba16f)
  const accumMotionBGL = makeBgl(device, [
    { binding: 0, kind: 'uniform' },
    { binding: 1, kind: 'ro-storage' },
    { binding: 2, kind: 'ro-storage' },
    { binding: 3, kind: 'ro-storage' },
    { binding: 4, kind: 'tex-2d-unfilterable' },
    { binding: 5, kind: 'storage-tex-rgba16f' },
    { binding: 6, kind: 'tex-2d-unfilterable' },
  ]);

  const layouts = { wfStepBGL, prepBGL, rayGenBGL, intersectBGL, shadeBGL, shadowBGL, shadowReduceBGL, accumBGL, accumGbufBGL, accumMotionBGL };

  const makePipe = async (label, code, entryPoint, bgl) => {
    const mod = await compileAndCheck(label, code);
    const layout = device.createPipelineLayout({ bindGroupLayouts: [bgl, wfStepBGL] });
    return device.createComputePipelineAsync({ layout, compute: { module: mod, entryPoint } });
  };

  const [prepIndirect, rayGen, intersect, shade, shadow, shadowReduce, accum, accumGbuf, accumMotion] = await Promise.all([
    makePipe('wf_prep_indirect', WF_PREP_INDIRECT_WGSL, 'wfPrepIndirectMain', prepBGL),
    makePipe('wf_raygen', WF_RAYGEN_WGSL, 'wfRayGenMain', rayGenBGL),
    makePipe('wf_intersect', WF_INTERSECT_WGSL, 'wfIntersectMain', intersectBGL),
    makePipe('wf_shade', sections.WF_SHADE_RESTIR, 'wfShadeMain', shadeBGL),
    makePipe('wf_shadow', WF_SHADOW_WGSL, 'wfShadowMain', shadowBGL),
    makePipe('wf_shadow_reduce', WF_SHADOW_REDUCE_WGSL, 'wfShadowReduceMain', shadowReduceBGL),
    makePipe('wf_accum', sections.WF_ACCUM, 'wfAccumMain', accumBGL),
    makePipe('wf_accum_gbuf', sections.WF_ACCUM_GBUF, 'wfAccumGbufMain', accumGbufBGL),
    makePipe('wf_accum_motion', sections.WF_ACCUM_MOTION, 'wfAccumMotionMain', accumMotionBGL),
  ]);

  return {
    layouts,
    pipelines: { prepIndirect, rayGen, intersect, shade, shadow, shadowReduce, accum, accumGbuf, accumMotion },
  };
}

/**
 * Encodes one progressive sample chunk for a single screen tile `[tileStart, tileStart + tileCount)`
 * into `enc` and updates `wfStep` dynamic-offset buffer ahead of submission.
 */
export function encodeWavefrontTileChunk({
  device,
  enc,
  pipelines,
  bindGroups,
  wfIndirectBuf,
  stepUniformBuf,
  stepAlign,
  tileStart,
  tileCount,
  superStart = 0,
  superCount = 0,
  preAccum = false,
  waveCap,
  sampleStart,
  sampleEnd,
  maxBounces,
  isFirstChunk,
  isLastChunk,
  hasAnalytic,
  hasEmissive,
  hasHdri,
  hasSss = false,
  sssWalkPipe = null,
  hasVolume = false,
  volPipe = null,
  volBG = null,
  sharcQueryPipe = null,
  sharcQueryBG = null,
  sharcUniformBG = null,
  sharcUniformOffset = 0,
  decoupledSvgf = false,
  writeGbufTex = false,
  svgfSlotBase = 0,
}) {
  const mb = Math.max(1, Math.round(Number(maxBounces) || 1));
  const batchSpp = Math.max(1, sampleEnd - sampleStart);
  const perSampleSlots = 1 + (mb + 1) + 1;
  const totalSlots = 6 + batchSpp * perSampleSlots;
  const stepStrideU32 = stepAlign >> 2;
  const stepData = new Uint32Array(totalSlots * stepStrideU32);
  const sStart = Math.max(0, superStart | 0);
  const sCount = Math.max(1, (superCount | 0) || tileCount);
  const svBaseU32 = decoupledSvgf ? (svgfSlotBase >>> 0) : 0;
  const decFlag = decoupledSvgf ? 32 : 0;

  const writeSlot = (slotIdx, s, b, tStart, tCount, cap, readBank, modeFlags, shadowOrReset) => {
    const off = slotIdx * stepStrideU32;
    stepData[off] = s >>> 0;
    stepData[off + 1] = b >>> 0;
    stepData[off + 2] = tStart >>> 0;
    stepData[off + 3] = tCount >>> 0;
    stepData[off + 4] = cap >>> 0;
    stepData[off + 5] = readBank >>> 0;
    stepData[off + 6] = modeFlags >>> 0;
    stepData[off + 7] = shadowOrReset >>> 0;
    stepData[off + 8] = sStart >>> 0;
    stepData[off + 9] = sCount >>> 0;
    stepData[off + 10] = 0;
    stepData[off + 11] = svBaseU32;
  };

  // Static prep & unified shadow slots (0..5)
  writeSlot(0, 0, 0, tileStart, tileCount, waveCap, 0, 3, 1); // reset queue + telemetry
  writeSlot(1, 0, 0, tileStart, tileCount, waveCap, 0, 3, 0); // reset queue only
  writeSlot(2, 0, 0, tileStart, tileCount, waveCap, 0, 0, 0); // prep indirectRay after rayGen
  writeSlot(3, 0, 0, tileStart, tileCount, waveCap, 0, 1, 0); // prep unified 1D indirectShadow after shade
  writeSlot(4, 0, 0, tileStart, tileCount, waveCap, 0, 2, 0); // prep advance bounce after shadow
  writeSlot(5, 0, 0, tileStart, tileCount, waveCap, 0, decFlag, 0); // unified 1D wfShadowMain

  let cursor = 6;
  const sampleMeta = [];
  for (let s = sampleStart; s < sampleEnd; s++) {
    const rgSlot = cursor++;
    const initPixel = ((isFirstChunk && s === 0) ? 1 : 0) | (hasVolume ? 4 : 0) | decFlag;
    writeSlot(rgSlot, s, 0, tileStart, tileCount, waveCap, 0, initPixel, 0);

    const bounceSlots = [];
    for (let b = 0; b <= mb; b++) {
      const bSlot = cursor++;
      writeSlot(bSlot, s, b, tileStart, tileCount, waveCap, b & 1, decFlag, 0);
      bounceSlots.push(bSlot);
    }

    const accSlot = cursor++;
    const isFinalSample = (isLastChunk && s === sampleEnd - 1) ? 2 : 0;
    const accFlags = (preAccum ? 8 : isFinalSample) | decFlag;
    writeSlot(accSlot, s, 0, tileStart, tileCount, waveCap, 0, accFlags, 0);
    sampleMeta.push({ rgSlot, bounceSlots, accSlot, sampleIdx: s });
  }

  device.queue.writeBuffer(stepUniformBuf, 0, stepData);

  const { prepIndirect, rayGen, intersect, shade, shadow, shadowReduce, accum, accumGbuf, accumMotion } = pipelines;
  const { prepBG, rayGenBG, intersectBG, shadeBG, shadowBG, shadowReduceBG, accumBG, accumBGs, accumGbufBG, accumGbufBGs, accumMotionBG, accumMotionBGs, wfStepBG } = bindGroups;
  const tileWg = Math.ceil(tileCount / 64);

  const runCompute = (pipe, bg, slot, wgX, label = 'wfCompute') => {
    assertDispatchWorkgroups(device, label, wgX, 1, 1);
    const pass = enc.beginComputePass();
    pass.setPipeline(pipe);
    pass.setBindGroup(0, bg);
    pass.setBindGroup(1, wfStepBG, [slot * stepAlign]);
    pass.dispatchWorkgroups(wgX, 1, 1);
    pass.end();
  };
  const runIndirect = (pipe, bg, slot, indByteOff) => {
    const pass = enc.beginComputePass();
    pass.setPipeline(pipe);
    pass.setBindGroup(0, bg);
    pass.setBindGroup(1, wfStepBG, [slot * stepAlign]);
    pass.dispatchWorkgroupsIndirect(wfIndirectBuf, indByteOff);
    pass.end();
  };

  for (let si = 0; si < sampleMeta.length; si++) {
    const sm = sampleMeta[si];
    const resetSlot = (isFirstChunk && si === 0 && tileStart === 0) ? 0 : 1;
    runCompute(prepIndirect, prepBG, resetSlot, 1);
    runCompute(rayGen, rayGenBG, sm.rgSlot, tileWg);
    runCompute(prepIndirect, prepBG, 2, 1);

    for (let b = 0; b <= mb; b++) {
      const bSlot = sm.bounceSlots[b];
      runIndirect(intersect, intersectBG, bSlot, 0);
      if (hasSss && b >= 1 && sssWalkPipe) {
        runIndirect(sssWalkPipe, intersectBG, bSlot, 0);
      }
      if (hasVolume && b < mb && volPipe && volBG) {
        runIndirect(volPipe, volBG, bSlot, 0);
      }
      if ((b === 1 || b === 2) && sharcQueryPipe && sharcQueryBG && sharcUniformBG) {
        const qPass = enc.beginComputePass();
        qPass.setPipeline(sharcQueryPipe);
        qPass.setBindGroup(0, sharcQueryBG);
        qPass.setBindGroup(1, wfStepBG, [bSlot * stepAlign]);
        qPass.setBindGroup(2, sharcUniformBG, [sharcUniformOffset]);
        qPass.dispatchWorkgroupsIndirect(wfIndirectBuf, 0);
        qPass.end();
      }
      runIndirect(shade, shadeBG, bSlot, 0);
      if ((b < mb || hasSss) && (hasAnalytic || hasEmissive || hasHdri)) {
        runCompute(prepIndirect, prepBG, 3, 1);
        runIndirect(shadow, shadowBG, 5, 12);
        if (shadowReduce && shadowReduceBG) {
          runCompute(shadowReduce, shadowReduceBG, 5, tileWg);
        }
      }
      if (b < mb) {
        runCompute(prepIndirect, prepBG, 4, 1);
      }
    }

    if (writeGbufTex || decoupledSvgf) {
      const gbufPing = sm.sampleIdx & 1;
      const gbufBg = accumGbufBGs ? accumGbufBGs[gbufPing] : accumGbufBG;
      if (accumGbuf && gbufBg) {
        runCompute(accumGbuf, gbufBg, sm.accSlot, tileWg);
      }
      const motionBg = accumMotionBGs ? accumMotionBGs[gbufPing] : accumMotionBG;
      if (accumMotion && motionBg) {
        runCompute(accumMotion, motionBg, sm.accSlot, tileWg);
      }
    }
    if (decoupledSvgf) {
      const aovPing = preAccum ? 0 : (sm.sampleIdx & 1);
      const aovBg = accumBGs ? accumBGs[aovPing] : accumBG;
      runCompute(accum, aovBg, sm.accSlot, tileWg);
    } else {
      runCompute(accum, accumBG, sm.accSlot, tileWg);
    }
  }
}

/**
 * Encodes Pass C super-tile post-accumulation (combining `denoiseA` indirect + `restirDiBuf[directBank]`,
 * applying firefly clamping, adaptive convergence, and final normalization).
 */
export function encodeWavefrontPostAccum({
  device,
  enc,
  accumPipe,
  accumBG,
  wfStepBG,
  stepUniformBuf,
  stepAlign,
  waveCap,
  sampleIdx,
  isFinalSample,
  superStart,
  superCount,
  directBank,
  decoupledSvgf = false,
  svgfSlotBase = 0,
}) {
  const stepStrideU32 = stepAlign >> 2;
  const stepData = new Uint32Array(stepStrideU32);
  stepData[0] = sampleIdx >>> 0;
  stepData[1] = 0;
  stepData[2] = superStart >>> 0;
  stepData[3] = superCount >>> 0;
  stepData[4] = waveCap >>> 0;
  stepData[5] = 0;
  stepData[6] = (16 | (isFinalSample ? 2 : 0) | (decoupledSvgf ? 32 : 0)) >>> 0;
  stepData[7] = 0;
  stepData[8] = superStart >>> 0;
  stepData[9] = superCount >>> 0;
  stepData[10] = directBank & 1;
  stepData[11] = decoupledSvgf ? (svgfSlotBase >>> 0) : 0;
  device.queue.writeBuffer(stepUniformBuf, 0, stepData);

  const postWgX = Math.ceil(superCount / 64);
  assertDispatchWorkgroups(device, 'wfPostAccum', postWgX, 1, 1);
  const pass = enc.beginComputePass();
  pass.setPipeline(accumPipe);
  pass.setBindGroup(0, accumBG);
  pass.setBindGroup(1, wfStepBG, [0]);
  pass.dispatchWorkgroups(postWgX, 1, 1);
  pass.end();
}

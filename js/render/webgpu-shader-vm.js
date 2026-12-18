/**
 * Native WGSL ShaderGraph Bytecode VM & Zero-Storage-Buffer Texture Packer (Phase 2D).
 * Packs per-material ShaderGraph bytecode + constants + 3x4 invWorld matrices into a single
 * `rgba32float` 2D texture (`shaderVmTex`) and evaluates all 14 opcodes (0..13) on WebGPU.
 *
 * File: js/render/webgpu-shader-vm.js
 */

import { analyzeShaderProgramFlags, INSTR_STRIDE, OP } from '../core/shader-graph.js';

export const SHADER_VM_TEX_WIDTH = 256;
export const SHADER_VM_MAX_REGS = 64;

// vmFlags bitmask packed in material entry texel 0 (.w)
export const VM_FLAG_HAS_ALPHA = 1;
export const VM_FLAG_HAS_EMISSIVE = 2;
export const VM_FLAG_HAS_NORMAL = 4;
export const VM_FLAG_HAS_INV_WORLD = 8;
export const VM_FLAG_USES_3D_COORDS = 16;
export const VM_FLAG_ACTIVE = 32;

function fnvMixU32(h, v) {
  h ^= (v >>> 0);
  return Math.imul(h, 16777619) >>> 0;
}

function fnvMixF32(h, v, scratchF32, scratchU32) {
  scratchF32[0] = v;
  return fnvMixU32(h, scratchU32[0]);
}

/**
 * Packs per-material ShaderPrograms and optional inverse-world 3x4 transforms into a
 * single `rgba32float` 2D texture (`width = 256` texels).
 *
 * Layout (linear texel index `tid`, coords `(tid & 255, tid >> 8)`):
 *   Texel 0:                  (matCount, 1, height, hasAnyVm)
 *   Texel 1 + m*5 + 0:        (opTexBase, opCount, constTexBase, vmFlags)
 *   Texel 1 + m*5 + 1..3:     invWorld rows 0..2 (identity when unused)
 *   Texel 1 + m*5 + 4:        (emitHint, emitHint, emitHint, emitHint)
 *   Instructions (2 texels):  (op, dst, a0, a1), (a2, a3, fOff, flags)
 *   Constants (ceil(N/4)):    4 scalar f32 per texel
 *
 * Integer metadata are stored as exact small floats (no denormal/NaN bitcasts) so FTZ GPUs
 * never corrupt instruction words on textureLoad.
 */
export function packShaderVmTexture(shaderProgs, matCount, matInvWorlds = null) {
  const count = Math.max(0, matCount | 0);
  const emissiveHints = new Float32Array(count);
  const vmFlagsPerMat = new Uint32Array(count);
  let cursor = 1 + count * 5;
  let hasAnyVm = false;

  const progEntries = new Array(count);
  let sigHash = 0x811c9dc5;
  sigHash = fnvMixU32(sigHash, count);
  const scratchBuf = new ArrayBuffer(4);
  const scratchF32 = new Float32Array(scratchBuf);
  const scratchU32 = new Uint32Array(scratchBuf);

  for (let m = 0; m < count; m++) {
    const prog = shaderProgs?.[m] || null;
    const ops = prog?.ops;
    const consts = prog?.consts;
    const nInstr = (ops && ops.length >= INSTR_STRIDE) ? Math.floor(ops.length / INSTR_STRIDE) : 0;
    const invW = matInvWorlds?.[m] || null;
    const hasInvW = Boolean(invW && invW.length >= 12);

    if (nInstr > 0) {
      hasAnyVm = true;
      const meta = analyzeShaderProgramFlags(prog);
      emissiveHints[m] = meta.maxEmitHint;
      let flags = VM_FLAG_ACTIVE;
      if (meta.hasAlpha) flags |= VM_FLAG_HAS_ALPHA;
      if (meta.hasEmissive) flags |= VM_FLAG_HAS_EMISSIVE;
      if (meta.hasNormal) flags |= VM_FLAG_HAS_NORMAL;
      if (hasInvW) flags |= VM_FLAG_HAS_INV_WORLD;
      if (meta.uses3dCoords) flags |= VM_FLAG_USES_3D_COORDS;
      vmFlagsPerMat[m] = flags;

      const opTexBase = cursor;
      cursor += nInstr * 2;
      const constLen = consts ? consts.length : 0;
      const constTexBase = cursor;
      cursor += Math.max(1, Math.ceil(constLen / 4));
      progEntries[m] = { ops, consts, nInstr, opTexBase, constTexBase, flags, invW: hasInvW ? invW : null };

      sigHash = fnvMixU32(sigHash, flags);
      for (let i = 0; i < nInstr * INSTR_STRIDE; i++) {
        sigHash = fnvMixU32(sigHash, ops[i]);
      }
      for (let i = 0; i < constLen; i++) {
        sigHash = fnvMixF32(sigHash, consts[i], scratchF32, scratchU32);
      }
      if (hasInvW) {
        for (let k = 0; k < 12; k++) {
          sigHash = fnvMixF32(sigHash, invW[k], scratchF32, scratchU32);
        }
      }
    } else {
      progEntries[m] = { ops: null, consts: null, nInstr: 0, opTexBase: 0, constTexBase: 0, flags: 0, invW: null };
    }
  }

  const width = SHADER_VM_TEX_WIDTH;
  const height = Math.max(1, Math.ceil(cursor / width));
  const texData = new Float32Array(width * height * 4);

  // Header texel 0
  texData[0] = count;
  texData[1] = 1;
  texData[2] = height;
  texData[3] = hasAnyVm ? 1 : 0;

  for (let m = 0; m < count; m++) {
    const e = progEntries[m];
    const mb = (1 + m * 5) * 4;
    texData[mb + 0] = e.opTexBase;
    texData[mb + 1] = e.nInstr;
    texData[mb + 2] = e.constTexBase;
    texData[mb + 3] = e.flags;

    if (e.invW) {
      for (let k = 0; k < 12; k++) {
        texData[mb + 4 + k] = e.invW[k];
      }
    } else {
      // Identity 3x4 row-major
      texData[mb + 4] = 1;
      texData[mb + 9] = 1;
      texData[mb + 14] = 1;
    }

    const eh = emissiveHints[m] || 0;
    texData[mb + 16] = eh;
    texData[mb + 17] = eh;
    texData[mb + 18] = eh;
    texData[mb + 19] = eh;

    if (e.nInstr > 0) {
      const ops = e.ops;
      for (let i = 0; i < e.nInstr; i++) {
        const b = i * INSTR_STRIDE;
        const t0 = (e.opTexBase + i * 2) * 4;
        const op = ops[b];
        const rawFlags = ops[b + 7];
        // OP.TEX_IMAGE uses 0xFFFF_FFFF for missing texture -> map cleanly to -1.0 exact float
        const flagsF32 = (op === OP.TEX_IMAGE && rawFlags === 0xFFFF_FFFF)
          ? -1
          : (rawFlags & 0xFFFFFF);

        texData[t0 + 0] = op;
        texData[t0 + 1] = ops[b + 1];
        texData[t0 + 2] = ops[b + 2];
        texData[t0 + 3] = ops[b + 3];
        texData[t0 + 4] = ops[b + 4];
        texData[t0 + 5] = ops[b + 5];
        texData[t0 + 6] = ops[b + 6];
        texData[t0 + 7] = flagsF32;
      }

      if (e.consts && e.consts.length > 0) {
        const cb = e.constTexBase * 4;
        texData.set(e.consts, cb);
      }
    }
  }

  return {
    texData,
    width,
    height,
    sig: `vm:${count}:${hasAnyVm ? 1 : 0}:${sigHash.toString(16)}`,
    emissiveHints,
    vmFlagsPerMat,
    hasAnyVm,
  };
}

/**
 * Lightweight metadata-only ShaderGraph VM header (zero regs array / zero loop).
 * Safe for ReSTIR resampling stages without triggering Metal LLVM inlining blowups.
 */
export const WGSL_SHADER_VM_META_LIB = /* wgsl */ `
fn vmFetch(tid: u32) -> vec4<f32> {
  return bitcast<vec4<f32>>(sceneAttrBuf[U.megaAttrOff.z + tid]);
}

fn vmMatFlags(matIdx: u32) -> u32 {
  let hdr = vmFetch(0u);
  let cnt = u32(round(hdr.x));
  if (hdr.w < 0.5 || matIdx >= cnt) { return 0u; }
  let mMeta = vmFetch(1u + matIdx * 5u);
  return u32(round(mMeta.w));
}

fn vmEmitHint(matIdx: u32) -> vec3<f32> {
  let hdr = vmFetch(0u);
  let cnt = u32(round(hdr.x));
  if (hdr.w < 0.5 || matIdx >= cnt) { return vec3<f32>(0.0); }
  return vmFetch(1u + matIdx * 5u + 4u).xyz;
}

fn vmResolveObjPos(matIdx: u32, pWorld: vec3<f32>, pLocal: vec3<f32>, useWorldInv: bool) -> vec3<f32> {
  if (!useWorldInv) { return pLocal; }
  let flags = vmMatFlags(matIdx);
  if ((flags & 8u) == 0u) { return pLocal; }
  let mb = 1u + matIdx * 5u;
  let r0 = vmFetch(mb + 1u);
  let r1 = vmFetch(mb + 2u);
  let r2 = vmFetch(mb + 3u);
  return vec3<f32>(
    dot(r0.xyz, pWorld) + r0.w,
    dot(r1.xyz, pWorld) + r1.w,
    dot(r2.xyz, pWorld) + r2.w
  );
}
fn vmResolveObjDir(matIdx: u32, dirW: vec3<f32>) -> vec3<f32> {
  let flags = vmMatFlags(matIdx);
  if ((flags & 8u) == 0u) { return dirW; }
  let mb = 1u + matIdx * 5u;
  let r0 = vmFetch(mb + 1u);
  let r1 = vmFetch(mb + 2u);
  let r2 = vmFetch(mb + 3u);
  return vec3<f32>(dot(r0.xyz, dirW), dot(r1.xyz, dirW), dot(r2.xyz, dirW));
}
`;
/**
 * Core Shader VM library: evaluates per-hit surface channels.
 * Used by shadow transmittance & primary hit alpha/metal checks without pulling evalVmHeightAt.
 */
const WGSL_SHADER_VM_CORE_LIB_HEAD = /* wgsl */ `
${WGSL_SHADER_VM_META_LIB}
// ─── Native ShaderGraph Bytecode VM Core (Zero Storage Buffer, rgba32float) ───
const VM_OP_CONST_VEC4: u32 = 0u;
const VM_OP_UV: u32 = 1u;
const VM_OP_NOISE: u32 = 2u;
const VM_OP_VORONOI: u32 = 3u;
const VM_OP_COLOR_RAMP: u32 = 4u;
const VM_OP_MIX: u32 = 5u;
const VM_OP_MATH: u32 = 6u;
const VM_OP_FRESNEL: u32 = 7u;
const VM_OP_LAYER_WEIGHT: u32 = 8u;
const VM_OP_TEX_IMAGE: u32 = 9u;
const VM_OP_BUMP: u32 = 10u;
const VM_OP_NORMAL_MAP: u32 = 11u;
const VM_OP_SET_OUT: u32 = 12u;
const VM_OP_TEX_COORD: u32 = 13u;

struct ShaderVmOut {
  base: vec3<f32>,
  metal: f32,
  rough: f32,
  emit: vec3<f32>,
  normal: vec3<f32>,
  hasNormal: bool,
  alpha: f32,
};

fn vmConst1(cBase: u32, fOff: u32) -> f32 {
  let t = vmFetch(cBase + (fOff >> 2u));
  let lane = fOff & 3u;
  if (lane == 0u) { return t.x; }
  if (lane == 1u) { return t.y; }
  if (lane == 2u) { return t.z; }
  return t.w;
}

fn vmConst4(cBase: u32, fOff: u32) -> vec4<f32> {
  let ti = cBase + (fOff >> 2u);
  let lane = fOff & 3u;
  let t0 = vmFetch(ti);
  if (lane == 0u) { return t0; }
  let t1 = vmFetch(ti + 1u);
  if (lane == 1u) { return vec4<f32>(t0.yzw, t1.x); }
  if (lane == 2u) { return vec4<f32>(t0.zw, t1.xy); }
  return vec4<f32>(t0.w, t1.xyz);
}

fn vmFade(t: f32) -> f32 {
  return t * t * t * (t * (t * 6.0 - 15.0) + 10.0);
}

fn vmHash2i(ix: i32, iy: i32, seed: u32) -> u32 {
  var h = (bitcast<u32>(ix) * 374761393u) ^ (bitcast<u32>(iy) * 668265263u) ^ (seed * 2246822519u);
  h = (h ^ (h >> 13u)) * 1274126177u;
  return h ^ (h >> 16u);
}

fn vmHash3i(ix: i32, iy: i32, iz: i32, seed: u32) -> u32 {
  var h = (bitcast<u32>(ix) * 374761393u) ^ (bitcast<u32>(iy) * 668265263u) ^ (bitcast<u32>(iz) * 1442695041u) ^ (seed * 2246822519u);
  h = (h ^ (h >> 13u)) * 1274126177u;
  return h ^ (h >> 16u);
}

fn vmGrad2(h: u32, dx: f32, dy: f32) -> f32 {
  let g = h & 7u;
  if (g == 0u) { return dx + dy; }
  if (g == 1u) { return -dx + dy; }
  if (g == 2u) { return dx - dy; }
  if (g == 3u) { return -dx - dy; }
  if (g == 4u) { return dx; }
  if (g == 5u) { return -dx; }
  if (g == 6u) { return dy; }
  return -dy;
}

fn vmGrad3(h: u32, x: f32, y: f32, z: f32) -> f32 {
  let g = h & 15u;
  let u = select(y, x, g < 8u);
  let v = select(select(z, x, g == 12u || g == 14u), y, g < 4u);
  return select(-u, u, (g & 1u) == 0u) + select(-v, v, (g & 2u) == 0u);
}

fn vmFbmNoise2D(u: f32, v: f32, scale: f32, detail: f32, roughness: f32, seedF: f32) -> f32 {
  let octs = clamp(i32(floor(detail)), 1, 8);
  let r = clamp(roughness, 0.0, 1.0);
  let seedU = u32(max(0.0, floor(seedF)));
  var freq = scale;
  var amp: f32 = 1.0;
  var sum: f32 = 0.0;
  var norm: f32 = 0.0;
  for (var i: i32 = 0; i < octs; i += 1) {
    let x = u * freq;
    let y = v * freq;
    let fxF = floor(x);
    let fyF = floor(y);
    let fx = i32(fxF);
    let fy = i32(fyF);
    let dx = x - fxF;
    let dy = y - fyF;
    let fu = vmFade(dx);
    let fv = vmFade(dy);
    let s = seedU + u32(i) * 97u;
    let g00 = vmGrad2(vmHash2i(fx, fy, s), dx, dy);
    let g10 = vmGrad2(vmHash2i(fx + 1, fy, s), dx - 1.0, dy);
    let g01 = vmGrad2(vmHash2i(fx, fy + 1, s), dx, dy - 1.0);
    let g11 = vmGrad2(vmHash2i(fx + 1, fy + 1, s), dx - 1.0, dy - 1.0);
    let nx0 = mix(g00, g10, fu);
    let nx1 = mix(g01, g11, fu);
    sum += (mix(nx0, nx1, fv) * 0.5 + 0.5) * amp;
    norm += amp;
    freq *= 2.0;
    amp *= r;
  }
  return select(0.5, clamp(sum / norm, 0.0, 1.0), norm > 0.0);
}

fn vmFbmNoise3D(px: f32, py: f32, pz: f32, scale: f32, detail: f32, roughness: f32, seedF: f32) -> f32 {
  let octs = clamp(i32(floor(detail)), 1, 8);
  let r = clamp(roughness, 0.0, 1.0);
  let seedU = u32(max(0.0, floor(seedF)));
  var freq = scale;
  var amp: f32 = 1.0;
  var sum: f32 = 0.0;
  var norm: f32 = 0.0;
  for (var i: i32 = 0; i < octs; i += 1) {
    let x = px * freq;
    let y = py * freq;
    let z = pz * freq;
    let fxF = floor(x);
    let fyF = floor(y);
    let fzF = floor(z);
    let fx = i32(fxF);
    let fy = i32(fyF);
    let fz = i32(fzF);
    let dx = x - fxF;
    let dy = y - fyF;
    let dz = z - fzF;
    let fu = vmFade(dx);
    let fv = vmFade(dy);
    let fw = vmFade(dz);
    let s = seedU + u32(i) * 97u;
    let n000 = vmGrad3(vmHash3i(fx, fy, fz, s), dx, dy, dz);
    let n100 = vmGrad3(vmHash3i(fx + 1, fy, fz, s), dx - 1.0, dy, dz);
    let n010 = vmGrad3(vmHash3i(fx, fy + 1, fz, s), dx, dy - 1.0, dz);
    let n110 = vmGrad3(vmHash3i(fx + 1, fy + 1, fz, s), dx - 1.0, dy - 1.0, dz);
    let n001 = vmGrad3(vmHash3i(fx, fy, fz + 1, s), dx, dy, dz - 1.0);
    let n101 = vmGrad3(vmHash3i(fx + 1, fy, fz + 1, s), dx - 1.0, dy, dz - 1.0);
    let n011 = vmGrad3(vmHash3i(fx, fy + 1, fz + 1, s), dx, dy - 1.0, dz - 1.0);
    let n111 = vmGrad3(vmHash3i(fx + 1, fy + 1, fz + 1, s), dx - 1.0, dy - 1.0, dz - 1.0);
    let nx00 = mix(n000, n100, fu);
    let nx10 = mix(n010, n110, fu);
    let nx01 = mix(n001, n101, fu);
    let nx11 = mix(n011, n111, fu);
    let nxy0 = mix(nx00, nx10, fv);
    let nxy1 = mix(nx01, nx11, fv);
    sum += (mix(nxy0, nxy1, fw) * 0.5 + 0.5) * amp;
    norm += amp;
    freq *= 2.0;
    amp *= r;
  }
  return select(0.5, clamp(sum / norm, 0.0, 1.0), norm > 0.0);
}

fn vmVoronoi2D(u: f32, v: f32, scale: f32, randomness: f32) -> vec4<f32> {
  let px = u * scale;
  let py = v * scale;
  let ixF = floor(px);
  let iyF = floor(py);
  let ix = i32(ixF);
  let iy = i32(iyF);
  let fx = px - ixF;
  let fy = py - iyF;
  let rnd = clamp(randomness, 0.0, 1.0);
  var minD2: f32 = 1e30;
  var cellCol = vec3<f32>(0.5);
  let inv32: f32 = 1.0 / 4294967295.0;
  let inv16: f32 = 1.0 / 65535.0;
  for (var oy: i32 = -1; oy <= 1; oy += 1) {
    for (var ox: i32 = -1; ox <= 1; ox += 1) {
      let cx = ix + ox;
      let cy = iy + oy;
      let h1 = vmHash2i(cx, cy, 101u);
      let h2 = vmHash2i(cx, cy, 202u);
      let dx = f32(ox) + f32(h1) * inv32 * rnd - fx;
      let dy = f32(oy) + f32(h2) * inv32 * rnd - fy;
      let d2 = dx * dx + dy * dy;
      if (d2 < minD2) {
        minD2 = d2;
        let h3 = vmHash2i(cx, cy, 303u);
        cellCol = vec3<f32>(f32(h1 & 0xFFFFu), f32(h2 & 0xFFFFu), f32(h3 & 0xFFFFu)) * inv16;
      }
    }
  }
  return vec4<f32>(cellCol, clamp(sqrt(minD2), 0.0, 1.0));
}

fn vmVoronoi3D(pxIn: f32, pyIn: f32, pzIn: f32, scale: f32, randomness: f32) -> vec4<f32> {
  let px = pxIn * scale;
  let py = pyIn * scale;
  let pz = pzIn * scale;
  let ixF = floor(px);
  let iyF = floor(py);
  let izF = floor(pz);
  let ix = i32(ixF);
  let iy = i32(iyF);
  let iz = i32(izF);
  let fx = px - ixF;
  let fy = py - iyF;
  let fz = pz - izF;
  let rnd = clamp(randomness, 0.0, 1.0);
  var minD2: f32 = 1e30;
  var cellCol = vec3<f32>(0.5);
  let inv32: f32 = 1.0 / 4294967295.0;
  let inv16: f32 = 1.0 / 65535.0;
  for (var oz: i32 = -1; oz <= 1; oz += 1) {
    for (var oy: i32 = -1; oy <= 1; oy += 1) {
      for (var ox: i32 = -1; ox <= 1; ox += 1) {
        let cx = ix + ox;
        let cy = iy + oy;
        let cz = iz + oz;
        let h1 = vmHash3i(cx, cy, cz, 101u);
        let h2 = vmHash3i(cx, cy, cz, 202u);
        let h3 = vmHash3i(cx, cy, cz, 303u);
        let dx = f32(ox) + f32(h1) * inv32 * rnd - fx;
        let dy = f32(oy) + f32(h2) * inv32 * rnd - fy;
        let dz = f32(oz) + f32(h3) * inv32 * rnd - fz;
        let d2 = dx * dx + dy * dy + dz * dz;
        if (d2 < minD2) {
          minD2 = d2;
          cellCol = vec3<f32>(f32(h1 & 0xFFFFu), f32(h2 & 0xFFFFu), f32(h3 & 0xFFFFu)) * inv16;
        }
      }
    }
  }
  return vec4<f32>(cellCol, clamp(sqrt(minD2), 0.0, 1.0));
}

fn vmEvalColorRamp(cBase: u32, fOff: u32, count: u32, facIn: f32) -> vec4<f32> {
  let fac = clamp(facIn, 0.0, 1.0);
  let baseC = fOff + 1u;
  var col = vec4<f32>(
    vmConst1(cBase, baseC + 1u),
    vmConst1(cBase, baseC + 2u),
    vmConst1(cBase, baseC + 3u),
    vmConst1(cBase, baseC + 4u)
  );
  for (var s: u32 = 0u; s < count; s += 1u) {
    let p0 = vmConst1(cBase, baseC + s * 5u);
    if (s == 0u && fac <= p0) { break; }
    if (s + 1u < count) {
      let p1 = vmConst1(cBase, baseC + (s + 1u) * 5u);
      if (fac <= p1) {
        let t = select(0.0, clamp((fac - p0) / (p1 - p0), 0.0, 1.0), abs(p1 - p0) > 1e-6);
        let o0 = baseC + s * 5u + 1u;
        let o1 = baseC + (s + 1u) * 5u + 1u;
        let c0 = vmConst4(cBase, o0);
        let c1 = vmConst4(cBase, o1);
        col = mix(c0, c1, t);
        break;
      }
    } else {
      let o0 = baseC + s * 5u + 1u;
      col = vmConst4(cBase, o0);
    }
  }
  return col;
}

fn vmEvalMath(cBase: u32, fOff: u32, flagsU: u32, a: f32, bVal: f32, cVal: f32) -> f32 {
  let m = flagsU & 0xFFu;
  var val: f32 = 0.0;
  if (m == 0u) { val = a + bVal; }
  else if (m == 1u) { val = a - bVal; }
  else if (m == 2u) { val = a * bVal; }
  else if (m == 3u) { val = select(0.0, a / bVal, abs(bVal) > 1e-6); }
  else if (m == 4u) {
    if (a <= 0.0 && bVal <= 0.0) {
      val = select(1.0, 0.0, bVal < 0.0);
    } else {
      val = pow(max(0.0, a), bVal);
    }
  }
  else if (m == 5u) { val = sin(a); }
  else if (m == 6u) { val = min(a, bVal); }
  else if (m == 7u) { val = max(a, bVal); }
  else if (m == 8u) { val = select(0.0, 1.0, a < bVal); }
  else if (m == 9u) {
    let k = max(1e-5, cVal);
    let h = max(0.0, k - abs(a - bVal)) / k;
    val = min(a, bVal) - h * h * k * 0.25;
  } else if (m == 10u) {
    val = a * bVal + cVal;
  }
  if ((flagsU & 256u) != 0u) {
    val = clamp(val, 0.0, 1.0);
  }
  return val;
}

fn vmEvalMix(flagsU: u32, facIn: f32, ca: vec3<f32>, cb: vec3<f32>) -> vec4<f32> {
  let doClamp = (flagsU & 256u) != 0u;
  let t = select(facIn, clamp(facIn, 0.0, 1.0), doClamp);
  let m = flagsU & 0xFFu;
  var outRgb = mix(ca, cb, t);
  if (m == 1u) {
    outRgb = ca * (vec3<f32>(1.0 - t) + cb * t);
  } else if (m == 2u) {
    outRgb = ca + cb * t;
  } else if (m == 3u) {
    let scr = vec3<f32>(1.0) - (vec3<f32>(1.0) - ca) * (vec3<f32>(1.0) - cb);
    outRgb = mix(ca, scr, t);
  }
  if (doClamp) {
    outRgb = clamp(outRgb, vec3<f32>(0.0), vec3<f32>(1.0));
  }
  return vec4<f32>(outRgb, 1.0);
}
`;

function buildVmLoopOpsWGSL(mode) {
  const isHeight = mode === 'height';
  const hasBump = mode === 'bump';
  return /* wgsl */ `
    if (op != VM_OP_SET_OUT && op != VM_OP_TEX_COORD && dst >= 64u) { continue; }
    let rDst = min(dst, 63u);
    let rA0 = min(a0, 63u);
    let rA1 = min(a1, 63u);
    let rA2 = min(a2, 63u);
    if (op == VM_OP_CONST_VEC4) {
      regs[rDst] = vmConst4(cBase, fOff);
    } else if (op == VM_OP_UV) {
      let su = select(uv0.x, uv1.x, i32(round(flagsF)) == 1);
      let sv = select(uv0.y, uv1.y, i32(round(flagsF)) == 1);
      let c = vmConst4(cBase, fOff);
      regs[rDst] = vec4<f32>(su * c.x + c.z, sv * c.y + c.w, 0.0, 1.0);
    } else if (op == VM_OP_TEX_COORD) {
      let c0 = vmConst4(cBase, fOff);
      let c1 = vmConst4(cBase, fOff + 4u);
      let sc = vec3<f32>(c0.x, c0.y, c0.z);
      let coordOff = vec3<f32>(c0.w, c1.x, c1.y);
      if (dst < 64u) { regs[rDst] = vec4<f32>(pObj * sc + coordOff, 1.0); }
      if (a0 < 64u) { regs[rA0] = vec4<f32>(pWorld * sc + coordOff, 1.0); }
      if (a1 < 64u) { regs[rA1] = vec4<f32>(uv0.x * sc.x + coordOff.x, uv0.y * sc.y + coordOff.y, 0.0, 1.0); }
      if (a2 < 64u) { regs[rA2] = vec4<f32>(nsIn, 1.0); }
    } else if (op == VM_OP_TEX_IMAGE) {
      let coord = select(uv0, regs[rA0].xy, a0 < 64u);
      let smp = sampleAtlas(flagsF, coord, coord, uvFp);
      let rgba = select(vec4<f32>(1.0), smp, smp.x >= 0.0);
      regs[rDst] = rgba;
      if (a1 < 64u) { regs[rA1] = vec4<f32>(rgba.w, rgba.w, rgba.w, 1.0); }
    } else if (op == VM_OP_NOISE) {
      let is3d = (flagsU & 1u) != 0u;
      let defV = select(vec4<f32>(uv0, 0.0, 1.0), vec4<f32>(pObj, 1.0), is3d);
      let vec = select(defV, regs[rA0], a0 < 64u);
      let np = vmConst4(cBase, fOff);
      let val = select(
        vmFbmNoise2D(vec.x, vec.y, np.x, np.y, np.z, np.w),
        vmFbmNoise3D(vec.x, vec.y, vec.z, np.x, np.y, np.z, np.w),
        is3d
      );
      regs[rDst] = vec4<f32>(val, val, val, 1.0);
    } else if (op == VM_OP_VORONOI) {
      let is3d = (flagsU & 1u) != 0u;
      let defV = select(vec4<f32>(uv0, 0.0, 1.0), vec4<f32>(pObj, 1.0), is3d);
      let vec = select(defV, regs[rA0], a0 < 64u);
      let vp = vmConst4(cBase, fOff);
      let vor = select(
        vmVoronoi2D(vec.x, vec.y, vp.x, vp.y),
        vmVoronoi3D(vec.x, vec.y, vec.z, vp.x, vp.y),
        is3d
      );
      regs[rDst] = vec4<f32>(vor.w, vor.w, vor.w, 1.0);
      if (a1 < 64u) { regs[rA1] = vec4<f32>(vor.xyz, 1.0); }
    } else if (op == VM_OP_COLOR_RAMP) {
      let fac = select(vmConst1(cBase, fOff), regs[rA0].x, a0 < 64u);
      let count = max(1u, flagsU & 0xFFFFu);
      let col = vmEvalColorRamp(cBase, fOff, count, fac);
      regs[rDst] = col;
      if ((flagsU & 0x10000u) != 0u && a1 < 64u) {
        regs[rA1] = vec4<f32>(col.w, col.w, col.w, 1.0);
      }
    } else if (op == VM_OP_MATH) {
      let a = select(vmConst1(cBase, fOff), regs[rA0].x, a0 < 64u);
      let bVal = select(vmConst1(cBase, fOff + 1u), regs[rA1].x, a1 < 64u);
      let cVal = select(vmConst1(cBase, fOff + 2u), regs[rA2].x, a2 < 64u);
      let val = vmEvalMath(cBase, fOff, flagsU, a, bVal, cVal);
      regs[rDst] = vec4<f32>(val, val, val, 1.0);
    } else if (op == VM_OP_MIX) {
      let fac = select(vmConst1(cBase, fOff), regs[rA0].x, a0 < 64u);
      let ca = select(vmConst4(cBase, fOff + 1u), regs[rA1], a1 < 64u).xyz;
      let cb = select(vmConst4(cBase, fOff + 5u), regs[rA2], a2 < 64u).xyz;
      regs[rDst] = vmEvalMix(flagsU, fac, ca, cb);
    } else if (op == VM_OP_FRESNEL) {
      let ior = max(1.0, select(vmConst1(cBase, fOff), regs[rA0].x, a0 < 64u));
      let r0 = ((1.0 - ior) / (1.0 + ior)) * ((1.0 - ior) / (1.0 + ior));
      let f = r0 + (1.0 - r0) * pow(1.0 - cosNV, 5.0);
      regs[rDst] = vec4<f32>(f, f, f, 1.0);
    } else if (op == VM_OP_LAYER_WEIGHT) {
      let blend = clamp(select(vmConst1(cBase, fOff), regs[rA0].x, a0 < 64u), 0.0, 0.999);
      let expF = select(0.5 / max(1e-3, 1.0 - blend), 2.0 * max(1e-3, blend), blend < 0.5);
      let facing = 1.0 - pow(cosNV, expF);
      let eta = 1.0 / max(1e-3, 1.0 - blend);
      let r0 = ((1.0 - eta) / (1.0 + eta)) * ((1.0 - eta) / (1.0 + eta));
      let fresnel = r0 + (1.0 - r0) * pow(1.0 - cosNV, 5.0);
      regs[rDst] = vec4<f32>(fresnel, fresnel, fresnel, 1.0);
      if (a1 < 64u) { regs[rA1] = vec4<f32>(facing, facing, facing, 1.0); }
    } else if (op == VM_OP_BUMP) {
      ${hasBump ? /* wgsl */ `
      var nrm = vec3<f32>(0.0, 0.0, 1.0);
      if (a0 < 64u) {
        let strength = clamp(select(vmConst1(cBase, fOff), regs[rA1].x, a1 < 64u), 0.0, 4.0);
        let dist = vmConst1(cBase, fOff + 1u);
        let h0 = regs[rA0].x;
        if (strength > 1e-4) {
          let eps = 0.002;
          let subEnd = min(a2, i);
          let hDx = evalVmHeightAt(
            opBase, subEnd, cBase, rA0,
            uv0 + vec2<f32>(eps, 0.0), uv1 + vec2<f32>(eps, 0.0), uvFp,
            pObj + t1Obj * eps, pWorld + t1In * eps, nsIn, cosNV
          );
          let hDy = evalVmHeightAt(
            opBase, subEnd, cBase, rA0,
            uv0 + vec2<f32>(0.0, eps), uv1 + vec2<f32>(0.0, eps), uvFp,
            pObj + t2Obj * eps, pWorld + t2In * eps, nsIn, cosNV
          );
          let dhdu = (hDx - h0) / eps;
          let dhdv = (hDy - h0) / eps;
          let sc = strength * dist * 0.25;
          nrm = normalize(vec3<f32>(-dhdu * sc, -dhdv * sc, 1.0));
        }
      }
      regs[rDst] = vec4<f32>(nrm, 1.0);` : /* wgsl */ `regs[rDst] = vec4<f32>(0.0, 0.0, 1.0, 1.0);`}
    } else if (op == VM_OP_NORMAL_MAP) {
      let strength = max(0.0, select(vmConst1(cBase, fOff), regs[rA1].x, a1 < 64u));
      let nc = select(vmConst4(cBase, fOff + 1u), regs[rA0], a0 < 64u);
      let nrm = normalize(vec3<f32>((nc.x * 2.0 - 1.0) * strength, (nc.y * 2.0 - 1.0) * strength, max(0.05, nc.z * 2.0 - 1.0)));
      regs[rDst] = vec4<f32>(nrm, 1.0);
    }${isHeight ? '' : /* wgsl */ ` else if (op == VM_OP_SET_OUT) {
      if (flagsU == 0u) {
        out.base = select(vmConst4(cBase, fOff), regs[rA0], a0 < 64u).xyz;
      } else if (flagsU == 1u) {
        out.metal = clamp(select(vmConst1(cBase, fOff), regs[rA0].x, a0 < 64u), 0.0, 1.0);
      } else if (flagsU == 2u) {
        out.rough = clamp(select(vmConst1(cBase, fOff), regs[rA0].x, a0 < 64u), 0.04, 1.0);
      } else if (flagsU == 3u) {
        let ec = select(vmConst4(cBase, fOff), regs[rA0], a0 < 64u);
        let es = max(0.0, select(vmConst1(cBase, fOff + 4u), regs[rA1].x, a1 < 64u));
        out.emit = ec.xyz * es;
      } else if (flagsU == 4u && a0 < 64u) {
        let nv = regs[rA0].xyz;
        if (dot(nv, nv) > 1e-12) {
          out.normal = normalize(nv);
          out.hasNormal = true;
        }
      } else if (flagsU == 5u) {
        out.alpha = clamp(select(vmConst1(cBase, fOff), regs[rA0].x, a0 < 64u), 0.0, 1.0);
      }
    }`}`;
}

export const WGSL_SHADER_VM_CORE_LIB = /* wgsl */ `
${WGSL_SHADER_VM_CORE_LIB_HEAD}
fn evalShaderVmCore(
  matIdx: u32,
  uv0: vec2<f32>, uv1: vec2<f32>, uvFp: vec2<f32>,
  pObj: vec3<f32>, pWorld: vec3<f32>,
  nsIn: vec3<f32>, cosNVIn: f32
) -> ShaderVmOut {
  var out = ShaderVmOut(vec3<f32>(0.8), 0.0, 0.5, vec3<f32>(0.0), vec3<f32>(0.0, 0.0, 1.0), false, 1.0);
  let hdr = vmFetch(0u);
  let cnt = u32(round(hdr.x));
  if (hdr.w < 0.5 || matIdx >= cnt) { return out; }
  let mMeta = vmFetch(1u + matIdx * 5u);
  let opBase = u32(round(mMeta.x));
  let nInstr = u32(round(mMeta.y));
  let cBase = u32(round(mMeta.z));
  let mFlags = u32(round(mMeta.w));
  if ((mFlags & 32u) == 0u || nInstr == 0u) { return out; }

  let cosNV = clamp(cosNVIn, 0.0, 1.0);
  var regs: array<vec4<f32>, 64>;
  for (var i: u32 = 0u; i < nInstr; i += 1u) {
    let w0 = vmFetch(opBase + i * 2u);
    let w1 = vmFetch(opBase + i * 2u + 1u);
    let op = u32(round(w0.x));
    let dst = u32(round(w0.y));
    let a0 = u32(round(w0.z));
    let a1 = u32(round(w0.w));
    let a2 = u32(round(w1.x));
    let fOff = u32(round(w1.z));
    let flagsF = w1.w;
    let flagsU = select(0u, u32(round(flagsF)), flagsF >= 0.0);
${buildVmLoopOpsWGSL('core')}
  }
  return out;
}

fn evalShaderVmAlpha(matIdx: u32, uv0: vec2<f32>, uv1: vec2<f32>, pObj: vec3<f32>, pWorld: vec3<f32>, nsIn: vec3<f32>, cosNV: f32) -> f32 {
  return evalShaderVmCore(matIdx, uv0, uv1, vec2<f32>(0.0), pObj, pWorld, nsIn, cosNV).alpha;
}

fn evalShaderVmEmit(matIdx: u32, uv0: vec2<f32>, uv1: vec2<f32>, pObj: vec3<f32>, pWorld: vec3<f32>, nsIn: vec3<f32>, cosNV: f32) -> vec3<f32> {
  return evalShaderVmCore(matIdx, uv0, uv1, vec2<f32>(0.0), pObj, pWorld, nsIn, cosNV).emit;
}
`;

/**
 * Full WGSL ShaderGraph Bytecode VM including non-recursive OP_BUMP finite-difference evaluation.
 * Used by primary/secondary shading passes (Trace, Wavefront Shade, ReSTIR Shade, ReSTIR GI Shade).
 */
export const WGSL_SHADER_VM_LIB = /* wgsl */ `
${WGSL_SHADER_VM_CORE_LIB}
// Non-recursive scalar prefix evaluator for OP_BUMP finite differences (matches bumpDepth==1)
fn evalVmHeightAt(
  opBase: u32, subEnd: u32, cBase: u32, targetReg: u32,
  uv0: vec2<f32>, uv1: vec2<f32>, uvFp: vec2<f32>,
  pObj: vec3<f32>, pWorld: vec3<f32>, nsIn: vec3<f32>, cosNV: f32
) -> f32 {
  var regs: array<vec4<f32>, 64>;
  for (var i: u32 = 0u; i < subEnd; i += 1u) {
    let w0 = vmFetch(opBase + i * 2u);
    let w1 = vmFetch(opBase + i * 2u + 1u);
    let op = u32(round(w0.x));
    let dst = u32(round(w0.y));
    let a0 = u32(round(w0.z));
    let a1 = u32(round(w0.w));
    let a2 = u32(round(w1.x));
    let fOff = u32(round(w1.z));
    let flagsF = w1.w;
    let flagsU = select(0u, u32(round(flagsF)), flagsF >= 0.0);
${buildVmLoopOpsWGSL('height')}
  }
  return select(0.0, regs[min(targetReg, 63u)].x, targetReg < 64u);
}

fn evalShaderVmBump(
  matIdx: u32,
  uv0: vec2<f32>, uv1: vec2<f32>, uvFp: vec2<f32>,
  pObj: vec3<f32>, pWorld: vec3<f32>,
  nsIn: vec3<f32>, t1In: vec3<f32>, t2In: vec3<f32>,
  t1Obj: vec3<f32>, t2Obj: vec3<f32>,
  cosNVIn: f32
) -> ShaderVmOut {
  var out = ShaderVmOut(vec3<f32>(0.8), 0.0, 0.5, vec3<f32>(0.0), vec3<f32>(0.0, 0.0, 1.0), false, 1.0);
  let hdr = vmFetch(0u);
  let cnt = u32(round(hdr.x));
  if (hdr.w < 0.5 || matIdx >= cnt) { return out; }
  let mMeta = vmFetch(1u + matIdx * 5u);
  let opBase = u32(round(mMeta.x));
  let nInstr = u32(round(mMeta.y));
  let cBase = u32(round(mMeta.z));
  let mFlags = u32(round(mMeta.w));
  if ((mFlags & 32u) == 0u || nInstr == 0u) { return out; }

  let cosNV = clamp(cosNVIn, 0.0, 1.0);
  var regs: array<vec4<f32>, 64>;
  for (var i: u32 = 0u; i < nInstr; i += 1u) {
    let w0 = vmFetch(opBase + i * 2u);
    let w1 = vmFetch(opBase + i * 2u + 1u);
    let op = u32(round(w0.x));
    let dst = u32(round(w0.y));
    let a0 = u32(round(w0.z));
    let a1 = u32(round(w0.w));
    let a2 = u32(round(w1.x));
    let fOff = u32(round(w1.z));
    let flagsF = w1.w;
    let flagsU = select(0u, u32(round(flagsF)), flagsF >= 0.0);
${buildVmLoopOpsWGSL('bump')}
  }
  return out;
}

fn evalShaderVm(
  matIdx: u32,
  uv0: vec2<f32>, uv1: vec2<f32>, uvFp: vec2<f32>,
  pObj: vec3<f32>, pWorld: vec3<f32>,
  nsIn: vec3<f32>, t1In: vec3<f32>, t2In: vec3<f32>,
  t1Obj: vec3<f32>, t2Obj: vec3<f32>,
  cosNVIn: f32,
  doBump: bool
) -> ShaderVmOut {
  if (!doBump) {
    return evalShaderVmCore(matIdx, uv0, uv1, uvFp, pObj, pWorld, nsIn, cosNVIn);
  }
  return evalShaderVmBump(matIdx, uv0, uv1, uvFp, pObj, pWorld, nsIn, t1In, t2In, t1Obj, t2Obj, cosNVIn);
}
`;

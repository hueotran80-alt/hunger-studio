/**
 * @file tlas-builder.js
 * @description Pure-JS Two-Level CWBVH8 (BLAS / TLAS) builder and GPU `instTex` packer
 * for WebGPU Cycles X. Collapses 32-byte SA-BVH2 trees into 80-byte Quantized 8-Wide CWBVH
 * nodes (`nodesU32`) while preserving 1:1 Rust `TriGeom` (12 floats) & `TriAttr` (28 floats).
 */

import { CWBVH_NODE_U32, collapseBvh2ToCwbvh, copyBiasedCwbvh } from './cwbvh-builder.js';

export const INST_TEXELS_PER_INSTANCE = 12;
export const INST_FLOATS_PER_INSTANCE = 48;
export const INST_MAX_PER_ROW = 170; // 170 * 12 = 2040 texels <= 2048px GPU maxTextureDimension2D

const SAH_BINS = 16;
const _convBuf = new ArrayBuffer(4);
const _convF32 = new Float32Array(_convBuf);
const _convU32 = new Uint32Array(_convBuf);

function u32ToF32(u) {
  _convU32[0] = u >>> 0;
  return _convF32[0];
}

function f32ToU32(f) {
  _convF32[0] = f;
  return _convU32[0];
}

/**
 * Iterative 16-bin SAH BVH2 builder emitting 32-byte pre-order GPU nodes:
 * `[min.x, min.y, min.z, bits(a), max.x, max.y, max.z, bits(meta)]`
 * Leaf: `a = firstOrderedPrim`, `meta = count (>0)`.
 * Interior: left = `nodeIdx + 1`, right = `a`, `meta = axis << 30`.
 */
export function buildBvh2FromPrimitives(boundsMin, boundsMax, count, maxLeaf = 4) {
  const n = count | 0;
  if (n <= 0) {
    return {
      nodesF32: new Float32Array(0),
      nodeCount: 0,
      order: new Uint32Array(0),
      rootMin: [0, 0, 0],
      rootMax: [0, 0, 0],
    };
  }

  const leafCap = Math.max(1, maxLeaf | 0);
  const cents = new Float32Array(n * 3);
  const order = new Uint32Array(n);
  for (let i = 0; i < n; i++) {
    const b = i * 3;
    cents[b] = (boundsMin[b] + boundsMax[b]) * 0.5;
    cents[b + 1] = (boundsMin[b + 1] + boundsMax[b + 1]) * 0.5;
    cents[b + 2] = (boundsMin[b + 2] + boundsMax[b + 2]) * 0.5;
    order[i] = i;
  }

  const maxNodes = Math.max(2, n * 2);
  const nodesF32 = new Float32Array(maxNodes * 8);
  const nodesU32 = new Uint32Array(nodesF32.buffer);
  let nodeCount = 0;

  // Scratch bin arrays reused across all splits (zero GC)
  const binMinX = new Float32Array(SAH_BINS);
  const binMinY = new Float32Array(SAH_BINS);
  const binMinZ = new Float32Array(SAH_BINS);
  const binMaxX = new Float32Array(SAH_BINS);
  const binMaxY = new Float32Array(SAH_BINS);
  const binMaxZ = new Float32Array(SAH_BINS);
  const binCnt = new Uint32Array(SAH_BINS);
  const leftArea = new Float32Array(SAH_BINS - 1);
  const leftCnt = new Uint32Array(SAH_BINS - 1);

  const stackStart = new Int32Array(256);
  const stackEnd = new Int32Array(256);
  const stackParent = new Int32Array(256);
  let sp = 0;
  stackStart[sp] = 0;
  stackEnd[sp] = n;
  stackParent[sp] = -1;
  sp++;

  while (sp > 0) {
    sp--;
    const start = stackStart[sp];
    const end = stackEnd[sp];
    const parentIdx = stackParent[sp];
    const myIdx = nodeCount++;
    const nb = myIdx * 8;

    if (parentIdx >= 0) {
      nodesU32[parentIdx * 8 + 3] = myIdx >>> 0;
    }

    let bMinX = Infinity, bMinY = Infinity, bMinZ = Infinity;
    let bMaxX = -Infinity, bMaxY = -Infinity, bMaxZ = -Infinity;
    let cMinX = Infinity, cMinY = Infinity, cMinZ = Infinity;
    let cMaxX = -Infinity, cMaxY = -Infinity, cMaxZ = -Infinity;
    for (let i = start; i < end; i++) {
      const p3 = order[i] * 3;
      const x0 = boundsMin[p3], y0 = boundsMin[p3 + 1], z0 = boundsMin[p3 + 2];
      const x1 = boundsMax[p3], y1 = boundsMax[p3 + 1], z1 = boundsMax[p3 + 2];
      if (x0 < bMinX) bMinX = x0;
      if (y0 < bMinY) bMinY = y0;
      if (z0 < bMinZ) bMinZ = z0;
      if (x1 > bMaxX) bMaxX = x1;
      if (y1 > bMaxY) bMaxY = y1;
      if (z1 > bMaxZ) bMaxZ = z1;
      const cx = cents[p3], cy = cents[p3 + 1], cz = cents[p3 + 2];
      if (cx < cMinX) cMinX = cx;
      if (cy < cMinY) cMinY = cy;
      if (cz < cMinZ) cMinZ = cz;
      if (cx > cMaxX) cMaxX = cx;
      if (cy > cMaxY) cMaxY = cy;
      if (cz > cMaxZ) cMaxZ = cz;
    }

    nodesF32[nb] = bMinX;
    nodesF32[nb + 1] = bMinY;
    nodesF32[nb + 2] = bMinZ;
    nodesF32[nb + 4] = bMaxX;
    nodesF32[nb + 5] = bMaxY;
    nodesF32[nb + 6] = bMaxZ;

    const cnt = end - start;
    if (cnt <= leafCap || sp >= 253) {
      nodesU32[nb + 3] = start >>> 0;
      nodesU32[nb + 7] = (cnt & 0x3FFFFFFF) >>> 0;
      continue;
    }

    const extX = cMaxX - cMinX;
    const extY = cMaxY - cMinY;
    const extZ = cMaxZ - cMinZ;
    let bestAxis = extX >= extY && extX >= extZ ? 0 : (extY >= extZ ? 1 : 2);
    const parentDx = Math.max(0, bMaxX - bMinX);
    const parentDy = Math.max(0, bMaxY - bMinY);
    const parentDz = Math.max(0, bMaxZ - bMinZ);
    const parentArea = 2 * (parentDx * parentDy + parentDy * parentDz + parentDz * parentDx);

    let bestCost = Infinity;
    let bestPos = 0;

    for (let axis = 0; axis < 3; axis++) {
      const cMin = axis === 0 ? cMinX : (axis === 1 ? cMinY : cMinZ);
      const cMax = axis === 0 ? cMaxX : (axis === 1 ? cMaxY : cMaxZ);
      const span = cMax - cMin;
      if (span <= 1e-12) continue;

      binMinX.fill(Infinity); binMinY.fill(Infinity); binMinZ.fill(Infinity);
      binMaxX.fill(-Infinity); binMaxY.fill(-Infinity); binMaxZ.fill(-Infinity);
      binCnt.fill(0);
      const scale = SAH_BINS / span;

      for (let i = start; i < end; i++) {
        const prim = order[i];
        const p3 = prim * 3;
        let b = ((cents[p3 + axis] - cMin) * scale) | 0;
        if (b < 0) b = 0;
        else if (b >= SAH_BINS) b = SAH_BINS - 1;
        binCnt[b]++;
        const x0 = boundsMin[p3], y0 = boundsMin[p3 + 1], z0 = boundsMin[p3 + 2];
        const x1 = boundsMax[p3], y1 = boundsMax[p3 + 1], z1 = boundsMax[p3 + 2];
        if (x0 < binMinX[b]) binMinX[b] = x0;
        if (y0 < binMinY[b]) binMinY[b] = y0;
        if (z0 < binMinZ[b]) binMinZ[b] = z0;
        if (x1 > binMaxX[b]) binMaxX[b] = x1;
        if (y1 > binMaxY[b]) binMaxY[b] = y1;
        if (z1 > binMaxZ[b]) binMaxZ[b] = z1;
      }

      let aMinX = Infinity, aMinY = Infinity, aMinZ = Infinity;
      let aMaxX = -Infinity, aMaxY = -Infinity, aMaxZ = -Infinity;
      let aCount = 0;
      for (let s = 0; s < SAH_BINS - 1; s++) {
        if (binCnt[s] > 0) {
          if (binMinX[s] < aMinX) aMinX = binMinX[s];
          if (binMinY[s] < aMinY) aMinY = binMinY[s];
          if (binMinZ[s] < aMinZ) aMinZ = binMinZ[s];
          if (binMaxX[s] > aMaxX) aMaxX = binMaxX[s];
          if (binMaxY[s] > aMaxY) aMaxY = binMaxY[s];
          if (binMaxZ[s] > aMaxZ) aMaxZ = binMaxZ[s];
          aCount += binCnt[s];
        }
        leftCnt[s] = aCount;
        if (aCount > 0) {
          const dx = aMaxX - aMinX, dy = aMaxY - aMinY, dz = aMaxZ - aMinZ;
          leftArea[s] = 2 * (dx * dy + dy * dz + dz * dx);
        } else {
          leftArea[s] = 0;
        }
      }

      aMinX = Infinity; aMinY = Infinity; aMinZ = Infinity;
      aMaxX = -Infinity; aMaxY = -Infinity; aMaxZ = -Infinity;
      aCount = 0;
      for (let s = SAH_BINS - 2; s >= 0; s--) {
        const rs = s + 1;
        if (binCnt[rs] > 0) {
          if (binMinX[rs] < aMinX) aMinX = binMinX[rs];
          if (binMinY[rs] < aMinY) aMinY = binMinY[rs];
          if (binMinZ[rs] < aMinZ) aMinZ = binMinZ[rs];
          if (binMaxX[rs] > aMaxX) aMaxX = binMaxX[rs];
          if (binMaxY[rs] > aMaxY) aMaxY = binMaxY[rs];
          if (binMaxZ[rs] > aMaxZ) aMaxZ = binMaxZ[rs];
          aCount += binCnt[rs];
        }
        const lc = leftCnt[s];
        if (lc === 0 || aCount === 0) continue;
        const dx = aMaxX - aMinX, dy = aMaxY - aMinY, dz = aMaxZ - aMinZ;
        const rArea = 2 * (dx * dy + dy * dz + dz * dx);
        const cost = 1.0 + (lc * leftArea[s] + aCount * rArea) / Math.max(parentArea, 1e-12);
        if (cost < bestCost) {
          bestCost = cost;
          bestAxis = axis;
          bestPos = cMin + (s + 1) * (span / SAH_BINS);
        }
      }
    }

    let mid = start;
    if (bestCost < cnt && Number.isFinite(bestCost)) {
      let i = start;
      let j = end - 1;
      while (i <= j) {
        const c = cents[order[i] * 3 + bestAxis];
        if (c < bestPos) {
          i++;
        } else {
          const tmp = order[i];
          order[i] = order[j];
          order[j] = tmp;
          j--;
        }
      }
      mid = i;
    }

    // Fallback median split guarantees bounded depth & bounded leaf size on co-located centroids
    if (mid <= start || mid >= end) {
      mid = (start + end) >> 1;
    }

    nodesU32[nb + 3] = 0; // Patched when right child pops
    nodesU32[nb + 7] = ((bestAxis & 3) << 30) >>> 0;

    // Push right child first, then left child so left occupies `myIdx + 1` in pre-order
    stackStart[sp] = mid;
    stackEnd[sp] = end;
    stackParent[sp] = myIdx;
    sp++;

    stackStart[sp] = start;
    stackEnd[sp] = mid;
    stackParent[sp] = -1;
    sp++;
  }

  return {
    nodesF32: nodesF32.subarray(0, nodeCount * 8),
    nodeCount,
    order,
    rootMin: [nodesF32[0], nodesF32[1], nodesF32[2]],
    rootMax: [nodesF32[4], nodesF32[5], nodesF32[6]],
  };
}

/** Exact JS parity with `crates/render_kernel/src/lib.rs::compute_tangent`. */
export function computeTriangleTangent(e1x, e1y, e1z, e2x, e2y, e2z, u0, v0, u1, v1, u2, v2, ngx, ngy, ngz) {
  const du1 = u1 - u0;
  const dv1 = v1 - v0;
  const du2 = u2 - u0;
  const dv2 = v2 - v0;
  const det = du1 * dv2 - du2 * dv1;
  if (Math.abs(det) < 1e-8) return [0, 0, 0, 1];
  const inv = 1 / det;
  const tx = (e1x * dv2 - e2x * dv1) * inv;
  const ty = (e1y * dv2 - e2y * dv1) * inv;
  const tz = (e1z * dv2 - e2z * dv1) * inv;
  const bx = (e2x * du1 - e1x * du2) * inv;
  const by = (e2y * du1 - e1y * du2) * inv;
  const bz = (e2z * du1 - e1z * du2) * inv;
  const len = Math.hypot(tx, ty, tz);
  if (!(len > 1e-12)) return [0, 0, 0, 1];
  const nx = tx / len, ny = ty / len, nz = tz / len;
  const cx = ngy * nz - ngz * ny;
  const cy = ngz * nx - ngx * nz;
  const cz = ngx * ny - ngy * nx;
  const sign = (cx * bx + cy * by + cz * bz) < 0 ? -1 : 1;
  return [nx, ny, nz, sign];
}

/**
 * Builds a compact local-space Bottom-Level Acceleration Structure (BLAS) for one shared mesh.
 * Outputs `nodesF32`, `triGeomF32`, and `triAttrF32` matching Rust `rk_export_bvh2_tris_ext`.
 */
export function buildBlasForMesh(spec) {
  const triCount = spec?.triCount | 0;
  if (triCount <= 0 || !spec?.pos?.length) {
    return {
      key: spec?.key || '',
      nodeCount: 0,
      cwbvhNodeCount: 0,
      bvh2NodeCount: 0,
      triCount: 0,
      nodesF32: new Float32Array(0),
      cwbvhU32: new Uint32Array(0),
      triGeomF32: new Float32Array(0),
      triAttrF32: new Float32Array(0),
      localMin: [0, 0, 0],
      localMax: [0, 0, 0],
    };
  }

  const { pos, nrm, uvs, uv1s, vcols, matIds } = spec;
  const hasN = Boolean(nrm && nrm.length >= triCount * 9);
  const hasUv = Boolean(uvs && uvs.length >= triCount * 6);
  const hasUv1 = Boolean(uv1s && uv1s.length >= triCount * 6);
  const hasVc = Boolean(vcols && vcols.length >= triCount * 3);

  const boundsMin = new Float32Array(triCount * 3);
  const boundsMax = new Float32Array(triCount * 3);
  for (let i = 0; i < triCount; i++) {
    const p9 = i * 9;
    const x0 = pos[p9], y0 = pos[p9 + 1], z0 = pos[p9 + 2];
    const x1 = pos[p9 + 3], y1 = pos[p9 + 4], z1 = pos[p9 + 5];
    const x2 = pos[p9 + 6], y2 = pos[p9 + 7], z2 = pos[p9 + 8];
    const b3 = i * 3;
    boundsMin[b3] = Math.min(x0, x1, x2);
    boundsMin[b3 + 1] = Math.min(y0, y1, y2);
    boundsMin[b3 + 2] = Math.min(z0, z1, z2);
    boundsMax[b3] = Math.max(x0, x1, x2);
    boundsMax[b3 + 1] = Math.max(y0, y1, y2);
    boundsMax[b3 + 2] = Math.max(z0, z1, z2);
  }

  const bvh = buildBvh2FromPrimitives(boundsMin, boundsMax, triCount, 4);
  const triGeomF32 = new Float32Array(triCount * 12);
  const triAttrF32 = new Float32Array(triCount * 28);
  const order = bvh.order;

  for (let i = 0; i < triCount; i++) {
    const srcIdx = order[i];
    const p9 = srcIdx * 9;
    const p0x = pos[p9], p0y = pos[p9 + 1], p0z = pos[p9 + 2];
    const p1x = pos[p9 + 3], p1y = pos[p9 + 4], p1z = pos[p9 + 5];
    const p2x = pos[p9 + 6], p2y = pos[p9 + 7], p2z = pos[p9 + 8];
    const e1x = p1x - p0x, e1y = p1y - p0y, e1z = p1z - p0z;
    const e2x = p2x - p0x, e2y = p2y - p0y, e2z = p2z - p0z;
    const ngx = e1y * e2z - e1z * e2y;
    const ngy = e1z * e2x - e1x * e2z;
    const ngz = e1x * e2y - e1y * e2x;
    const ngLen = Math.hypot(ngx, ngy, ngz);
    const area = 0.5 * ngLen;
    const ngNx = ngLen > 1e-12 ? ngx / ngLen : 0;
    const ngNy = ngLen > 1e-12 ? ngy / ngLen : 1;
    const ngNz = ngLen > 1e-12 ? ngz / ngLen : 0;

    const u6 = srcIdx * 6;
    const u0 = hasUv ? uvs[u6] : 0, v0 = hasUv ? uvs[u6 + 1] : 0;
    const u1 = hasUv ? uvs[u6 + 2] : 0, v1 = hasUv ? uvs[u6 + 3] : 0;
    const u2 = hasUv ? uvs[u6 + 4] : 0, v2 = hasUv ? uvs[u6 + 5] : 0;

    const u1_0x = hasUv1 ? uv1s[u6] : u0, u1_0y = hasUv1 ? uv1s[u6 + 1] : v0;
    const u1_1x = hasUv1 ? uv1s[u6 + 2] : u1, u1_1y = hasUv1 ? uv1s[u6 + 3] : v1;
    const u1_2x = hasUv1 ? uv1s[u6 + 4] : u2, u1_2y = hasUv1 ? uv1s[u6 + 5] : v2;

    let n0x = ngNx, n0y = ngNy, n0z = ngNz;
    let n1x = ngNx, n1y = ngNy, n1z = ngNz;
    let n2x = ngNx, n2y = ngNy, n2z = ngNz;
    if (hasN) {
      const nl0 = Math.hypot(nrm[p9], nrm[p9 + 1], nrm[p9 + 2]);
      if (nl0 > 1e-12) { n0x = nrm[p9] / nl0; n0y = nrm[p9 + 1] / nl0; n0z = nrm[p9 + 2] / nl0; }
      const nl1 = Math.hypot(nrm[p9 + 3], nrm[p9 + 4], nrm[p9 + 5]);
      if (nl1 > 1e-12) { n1x = nrm[p9 + 3] / nl1; n1y = nrm[p9 + 4] / nl1; n1z = nrm[p9 + 5] / nl1; }
      const nl2 = Math.hypot(nrm[p9 + 6], nrm[p9 + 7], nrm[p9 + 8]);
      if (nl2 > 1e-12) { n2x = nrm[p9 + 6] / nl2; n2y = nrm[p9 + 7] / nl2; n2z = nrm[p9 + 8] / nl2; }
    }

    const tan = computeTriangleTangent(e1x, e1y, e1z, e2x, e2y, e2z, u0, v0, u1, v1, u2, v2, ngNx, ngNy, ngNz);
    const matBits = u32ToF32(matIds ? (matIds[srcIdx] >>> 0) : 0);
    const vcOff = srcIdx * 3;
    const vc0 = hasVc ? (vcols[vcOff] >>> 0) : 0xFFFFFFFF;
    const vc1 = hasVc ? (vcols[vcOff + 1] >>> 0) : 0xFFFFFFFF;
    const vc2 = hasVc ? (vcols[vcOff + 2] >>> 0) : 0xFFFFFFFF;

    const bg = i * 12;
    triGeomF32[bg] = p0x; triGeomF32[bg + 1] = p0y; triGeomF32[bg + 2] = p0z; triGeomF32[bg + 3] = matBits;
    triGeomF32[bg + 4] = e1x; triGeomF32[bg + 5] = e1y; triGeomF32[bg + 6] = e1z; triGeomF32[bg + 7] = u0;
    triGeomF32[bg + 8] = e2x; triGeomF32[bg + 9] = e2y; triGeomF32[bg + 10] = e2z; triGeomF32[bg + 11] = v0;

    const ba = i * 28;
    triAttrF32[ba] = n0x; triAttrF32[ba + 1] = n0y; triAttrF32[ba + 2] = n0z; triAttrF32[ba + 3] = u1;
    triAttrF32[ba + 4] = n1x; triAttrF32[ba + 5] = n1y; triAttrF32[ba + 6] = n1z; triAttrF32[ba + 7] = v1;
    triAttrF32[ba + 8] = n2x; triAttrF32[ba + 9] = n2y; triAttrF32[ba + 10] = n2z; triAttrF32[ba + 11] = u2;
    triAttrF32[ba + 12] = tan[0]; triAttrF32[ba + 13] = tan[1]; triAttrF32[ba + 14] = tan[2]; triAttrF32[ba + 15] = tan[3];
    triAttrF32[ba + 16] = v2; triAttrF32[ba + 17] = area; triAttrF32[ba + 18] = 0; triAttrF32[ba + 19] = u32ToF32(vc0);
    triAttrF32[ba + 20] = u1_0x; triAttrF32[ba + 21] = u1_0y; triAttrF32[ba + 22] = u1_1x; triAttrF32[ba + 23] = u1_1y;
    triAttrF32[ba + 24] = u1_2x; triAttrF32[ba + 25] = u1_2y; triAttrF32[ba + 26] = u32ToF32(vc1); triAttrF32[ba + 27] = u32ToF32(vc2);
  }

  const cwbvh = collapseBvh2ToCwbvh(bvh.nodesF32, bvh.nodeCount);

  return {
    key: spec.key || '',
    nodeCount: bvh.nodeCount,
    cwbvhNodeCount: cwbvh.nodeCount,
    bvh2NodeCount: bvh.nodeCount,
    triCount,
    nodesF32: bvh.nodesF32,
    cwbvhU32: cwbvh.nodesU32,
    triGeomF32,
    triAttrF32,
    localMin: bvh.rootMin,
    localMax: bvh.rootMax,
  };
}

/**
 * Inverts a Three.js column-major 4×4 affine matrix into row-major 3×4 (`out12`).
 * Rejects singular/zero-scale/non-finite matrices (`valid: false`).
 */
export function invertAffine4x4To3x4(m16, off16, out12, off12) {
  const a00 = m16[off16], a01 = m16[off16 + 4], a02 = m16[off16 + 8], tx = m16[off16 + 12];
  const a10 = m16[off16 + 1], a11 = m16[off16 + 5], a12 = m16[off16 + 9], ty = m16[off16 + 13];
  const a20 = m16[off16 + 2], a21 = m16[off16 + 6], a22 = m16[off16 + 10], tz = m16[off16 + 14];

  const c00 = a11 * a22 - a12 * a21;
  const c10 = a12 * a20 - a10 * a22;
  const c20 = a10 * a21 - a11 * a20;
  const det = a00 * c00 + a01 * c10 + a02 * c20;
  if (!Number.isFinite(det) || Math.abs(det) < 1e-18) {
    return { det: 0, valid: false };
  }
  const invDet = 1 / det;
  const i00 = c00 * invDet;
  const i01 = (a02 * a21 - a01 * a22) * invDet;
  const i02 = (a01 * a12 - a02 * a11) * invDet;
  const i10 = c10 * invDet;
  const i11 = (a00 * a22 - a02 * a20) * invDet;
  const i12 = (a02 * a10 - a00 * a12) * invDet;
  const i20 = c20 * invDet;
  const i21 = (a01 * a20 - a00 * a21) * invDet;
  const i22 = (a00 * a11 - a01 * a10) * invDet;

  out12[off12] = i00; out12[off12 + 1] = i01; out12[off12 + 2] = i02; out12[off12 + 3] = -(i00 * tx + i01 * ty + i02 * tz);
  out12[off12 + 4] = i10; out12[off12 + 5] = i11; out12[off12 + 6] = i12; out12[off12 + 7] = -(i10 * tx + i11 * ty + i12 * tz);
  out12[off12 + 8] = i20; out12[off12 + 9] = i21; out12[off12 + 10] = i22; out12[off12 + 11] = -(i20 * tx + i21 * ty + i22 * tz);
  return { det, valid: true };
}

function accumulateArvoAabb(localMin, localMax, m16, off16, dstMin, dstMax, dstOff, reset) {
  let minX = reset ? m16[off16 + 12] : dstMin[dstOff];
  let minY = reset ? m16[off16 + 13] : dstMin[dstOff + 1];
  let minZ = reset ? m16[off16 + 14] : dstMin[dstOff + 2];
  let maxX = reset ? minX : dstMax[dstOff];
  let maxY = reset ? minY : dstMax[dstOff + 1];
  let maxZ = reset ? minZ : dstMax[dstOff + 2];

  const lx0 = localMin[0], ly0 = localMin[1], lz0 = localMin[2];
  const lx1 = localMax[0], ly1 = localMax[1], lz1 = localMax[2];

  if (!reset) {
    let xMin = m16[off16 + 12], yMin = m16[off16 + 13], zMin = m16[off16 + 14];
    let xMax = xMin, yMax = yMin, zMax = zMin;
    for (let col = 0; col < 3; col++) {
      const lMin = col === 0 ? lx0 : (col === 1 ? ly0 : lz0);
      const lMax = col === 0 ? lx1 : (col === 1 ? ly1 : lz1);
      const cb = off16 + col * 4;
      const a0 = m16[cb] * lMin, b0 = m16[cb] * lMax;
      if (a0 < b0) { xMin += a0; xMax += b0; } else { xMin += b0; xMax += a0; }
      const a1 = m16[cb + 1] * lMin, b1 = m16[cb + 1] * lMax;
      if (a1 < b1) { yMin += a1; yMax += b1; } else { yMin += b1; yMax += a1; }
      const a2 = m16[cb + 2] * lMin, b2 = m16[cb + 2] * lMax;
      if (a2 < b2) { zMin += a2; zMax += b2; } else { zMin += b2; zMax += a2; }
    }
    dstMin[dstOff] = Math.min(minX, xMin);
    dstMin[dstOff + 1] = Math.min(minY, yMin);
    dstMin[dstOff + 2] = Math.min(minZ, zMin);
    dstMax[dstOff] = Math.max(maxX, xMax);
    dstMax[dstOff + 1] = Math.max(maxY, yMax);
    dstMax[dstOff + 2] = Math.max(maxZ, zMax);
    return;
  }

  for (let col = 0; col < 3; col++) {
    const lMin = col === 0 ? lx0 : (col === 1 ? ly0 : lz0);
    const lMax = col === 0 ? lx1 : (col === 1 ? ly1 : lz1);
    const cb = off16 + col * 4;
    const a0 = m16[cb] * lMin, b0 = m16[cb] * lMax;
    if (a0 < b0) { minX += a0; maxX += b0; } else { minX += b0; maxX += a0; }
    const a1 = m16[cb + 1] * lMin, b1 = m16[cb + 1] * lMax;
    if (a1 < b1) { minY += a1; maxY += b1; } else { minY += b1; maxY += a1; }
    const a2 = m16[cb + 2] * lMin, b2 = m16[cb + 2] * lMax;
    if (a2 < b2) { minZ += a2; maxZ += b2; } else { minZ += b2; maxZ += a2; }
  }
  dstMin[dstOff] = minX; dstMin[dstOff + 1] = minY; dstMin[dstOff + 2] = minZ;
  dstMax[dstOff] = maxX; dstMax[dstOff + 1] = maxY; dstMax[dstOff + 2] = maxZ;
}

const _lerpMat = new Float32Array(16);

/**
 * Transforms a local BLAS AABB using column-major 4×4 `m16`, optionally unioning with
 * `[t - shutter, t]` pose from `prevM16` for linear motion blur.
 */
export function transformAabb(localMin, localMax, m16, outMin, outMax, offset3 = 0, prevM16 = null, shutter = 0, mOff = 0, prevOff = 0) {
  accumulateArvoAabb(localMin, localMax, m16, mOff, outMin, outMax, offset3, true);
  if (prevM16 && shutter > 1e-4) {
    const s = Math.max(0, Math.min(1, shutter));
    for (let i = 0; i < 16; i++) {
      _lerpMat[i] = m16[mOff + i] + (prevM16[prevOff + i] - m16[mOff + i]) * s;
    }
    accumulateArvoAabb(localMin, localMax, _lerpMat, 0, outMin, outMax, offset3, false);
  }
}

function matrixChanged(a, aOff, b, bOff) {
  for (let i = 0; i < 15; i++) {
    if ((i & 3) === 3) continue;
    if (Math.abs((a[aOff + i] || 0) - (b[bOff + i] || 0)) > 1e-6) return true;
  }
  return false;
}

/**
 * Assembles TLAS + BLAS #0 (world) + shared BLAS #1..M into flat GPU storage arrays + `instTex`.
 */
export function buildTwoLevelSceneForGpu({
  worldBvh = null,
  blasList = [],
  tlasSpec,
  prevMatrices = null,
  shutter = 0,
}) {
  const hasWorld = Boolean(worldBvh && worldBvh.triCount > 0 && worldBvh.nodeCount > 0 && worldBvh.nodesF32?.length >= 8);
  const rawInstCount = tlasSpec?.instanceCount | 0;
  const maxActive = (hasWorld ? 1 : 0) + rawInstCount;

  const activeBoundsMin = new Float32Array(maxActive * 3);
  const activeBoundsMax = new Float32Array(maxActive * 3);
  const activeKind = new Uint8Array(maxActive); // 0 = world identity, 1 = instanced BLAS
  const activeSrcIdx = new Int32Array(maxActive);
  const activeBlasSlot = new Uint32Array(maxActive);
  const activeFlags = new Uint32Array(maxActive);
  const activeDetSign = new Float32Array(maxActive);
  const activeInv = new Float32Array(maxActive * 12);

  let activeCount = 0;
  if (hasWorld) {
    activeBoundsMin[0] = worldBvh.nodesF32[0];
    activeBoundsMin[1] = worldBvh.nodesF32[1];
    activeBoundsMin[2] = worldBvh.nodesF32[2];
    activeBoundsMax[0] = worldBvh.nodesF32[4];
    activeBoundsMax[1] = worldBvh.nodesF32[5];
    activeBoundsMax[2] = worldBvh.nodesF32[6];
    activeKind[0] = 0;
    activeSrcIdx[0] = -1;
    activeBlasSlot[0] = 0;
    activeFlags[0] = 1; // identity world BLAS
    activeDetSign[0] = 1;
    activeInv[0] = 1; activeInv[5] = 1; activeInv[10] = 1;
    activeCount = 1;
  }

  const instMatrices = tlasSpec?.instanceMatrices;
  const instBlasIdx = tlasSpec?.instanceBlasIdx;
  const instPrevOk = Boolean(prevMatrices && prevMatrices.length >= rawInstCount * 16);

  for (let i = 0; i < rawInstCount; i++) {
    const bIdx = instBlasIdx[i] >>> 0;
    const blas = blasList[bIdx];
    if (!blas || blas.triCount <= 0 || blas.nodeCount <= 0) continue;
    const invRes = invertAffine4x4To3x4(instMatrices, i * 16, activeInv, activeCount * 12);
    if (!invRes.valid) continue;

    const hasPrevInst = instPrevOk && matrixChanged(instMatrices, i * 16, prevMatrices, i * 16);
    transformAabb(
      blas.localMin,
      blas.localMax,
      instMatrices,
      activeBoundsMin,
      activeBoundsMax,
      activeCount * 3,
      hasPrevInst ? prevMatrices : null,
      shutter,
      i * 16,
      i * 16
    );
    activeKind[activeCount] = 1;
    activeSrcIdx[activeCount] = i;
    activeBlasSlot[activeCount] = (hasWorld ? 1 : 0) + bIdx;
    activeFlags[activeCount] = hasPrevInst ? 2 : 0;
    activeDetSign[activeCount] = invRes.det < 0 ? -1 : 1;
    activeCount++;
  }

  if (activeCount === 0) {
    return {
      nodesU32: new Uint32Array(CWBVH_NODE_U32),
      triGeomF32: new Float32Array(12),
      triAttrF32: new Float32Array(28),
      instTexF32: new Float32Array(48),
      instTexW: 12,
      instTexH: 1,
      instPerRow: 1,
      instanceCount: 0,
      tlasNodeCount: 0,
      totalNodeCount: 1,
      bvh2NodeCount: 0,
      bvhFormat: 'cwbvh8',
      rootMin: [0, 0, 0],
      rootMax: [0, 0, 0],
      totalTriCount: 0,
      uniqueBlasCount: blasList.length,
      worldTriCount: 0,
    };
  }

  const tlas = buildBvh2FromPrimitives(activeBoundsMin, activeBoundsMax, activeCount, 2);
  const tlasCwbvh = collapseBvh2ToCwbvh(tlas.nodesF32, tlas.nodeCount);
  const tlasNodeCount = tlasCwbvh.nodeCount;

  let worldCwbvh = null;
  let bvh2NodeCount = tlas.nodeCount;
  if (hasWorld) {
    const wNodeCount = worldBvh.nodeCount ?? Math.floor((worldBvh.nodesF32?.length || 0) / 8);
    worldCwbvh = collapseBvh2ToCwbvh(worldBvh.nodesF32, wNodeCount);
    bvh2NodeCount += worldCwbvh.bvh2NodeCount;
  }

  const blasNodeOffsets = [];
  const blasTriOffsets = [];
  let nodeCursor = tlasNodeCount;
  let triCursor = 0;
  if (hasWorld) {
    blasNodeOffsets.push(nodeCursor);
    blasTriOffsets.push(0); // Preserves world 0..worldTriCount-1 for emissiveTex & prevTriTex!
    nodeCursor += worldCwbvh.nodeCount;
    triCursor += worldBvh.triCount;
  }
  for (let b = 0; b < blasList.length; b++) {
    const blas = blasList[b];
    if (!blas.cwbvhU32 && blas.nodeCount > 0 && blas.nodesF32?.length) {
      const c = collapseBvh2ToCwbvh(blas.nodesF32, blas.nodeCount);
      blas.cwbvhU32 = c.nodesU32;
      blas.cwbvhNodeCount = c.nodeCount;
      blas.bvh2NodeCount = c.bvh2NodeCount;
    }
    const cNodeCount = blas.cwbvhNodeCount || 0;
    bvh2NodeCount += blas.bvh2NodeCount || blas.nodeCount || 0;
    blasNodeOffsets.push(nodeCursor);
    blasTriOffsets.push(triCursor);
    nodeCursor += cNodeCount;
    triCursor += blas.triCount;
  }

  const totalNodeCount = Math.max(1, nodeCursor);
  const totalTriCount = Math.max(1, triCursor);
  const nodesU32 = new Uint32Array(totalNodeCount * CWBVH_NODE_U32);
  const triGeomF32 = new Float32Array(totalTriCount * 12);
  const triAttrF32 = new Float32Array(totalTriCount * 28);

  if (tlasNodeCount > 0) {
    nodesU32.set(tlasCwbvh.nodesU32, 0);
  }

  const copyBiasedBlas = (srcCwbvhU32, srcNodeCount, srcTriGeomF32, srcTriAttrF32, nodeOff, triOff) => {
    if (!srcCwbvhU32 || srcNodeCount <= 0) return;
    copyBiasedCwbvh(srcCwbvhU32, srcNodeCount, nodesU32, nodeOff, triOff);
    if (srcTriGeomF32?.length) triGeomF32.set(srcTriGeomF32, triOff * 12);
    if (srcTriAttrF32?.length) triAttrF32.set(srcTriAttrF32, triOff * 28);
  };

  let slotCursor = 0;
  if (hasWorld) {
    copyBiasedBlas(
      worldCwbvh.nodesU32,
      worldCwbvh.nodeCount,
      worldBvh.triGeomF32,
      worldBvh.triAttrF32 || worldBvh.triNormF32,
      blasNodeOffsets[slotCursor],
      blasTriOffsets[slotCursor]
    );
    slotCursor++;
  }
  for (let b = 0; b < blasList.length; b++) {
    const blas = blasList[b];
    copyBiasedBlas(
      blas.cwbvhU32,
      blas.cwbvhNodeCount || 0,
      blas.triGeomF32,
      blas.triAttrF32 || blas.triNormF32,
      blasNodeOffsets[slotCursor],
      blasTriOffsets[slotCursor]
    );
    slotCursor++;
  }

  const instPerRow = Math.max(1, Math.min(Math.max(1, activeCount), INST_MAX_PER_ROW));
  const instTexW = instPerRow * INST_TEXELS_PER_INSTANCE;
  const instTexH = Math.max(1, Math.ceil(Math.max(1, activeCount) / instPerRow));
  const instTexF32 = new Float32Array(instTexW * instTexH * 4);
  const instTints = tlasSpec?.instanceTints;
  const instMatOverrides = tlasSpec?.instanceMatOverrides;

  for (let k = 0; k < activeCount; k++) {
    const aIdx = tlas.order[k];
    const row = Math.floor(k / instPerRow);
    const col = k % instPerRow;
    const baseF = (row * instTexW + col * INST_TEXELS_PER_INSTANCE) * 4;

    const invB = aIdx * 12;
    instTexF32.set(activeInv.subarray(invB, invB + 12), baseF);

    if (activeKind[aIdx] === 0) {
      // Identity world BLAS
      instTexF32[baseF + 12] = 1; instTexF32[baseF + 17] = 1; instTexF32[baseF + 22] = 1;
      instTexF32[baseF + 24] = u32ToF32(blasNodeOffsets[0]);
      instTexF32[baseF + 25] = u32ToF32(1);
      instTexF32[baseF + 26] = u32ToF32(0xFFFFFFFF);
      instTexF32[baseF + 27] = 1.0;
      instTexF32[baseF + 28] = 1; instTexF32[baseF + 29] = 1; instTexF32[baseF + 30] = 1; instTexF32[baseF + 31] = 1;
      instTexF32[baseF + 32] = 1; instTexF32[baseF + 37] = 1; instTexF32[baseF + 42] = 1;
    } else {
      const sIdx = activeSrcIdx[aIdx];
      const m16B = sIdx * 16;
      instTexF32[baseF + 12] = instMatrices[m16B];
      instTexF32[baseF + 13] = instMatrices[m16B + 4];
      instTexF32[baseF + 14] = instMatrices[m16B + 8];
      instTexF32[baseF + 15] = instMatrices[m16B + 12];
      instTexF32[baseF + 16] = instMatrices[m16B + 1];
      instTexF32[baseF + 17] = instMatrices[m16B + 5];
      instTexF32[baseF + 18] = instMatrices[m16B + 9];
      instTexF32[baseF + 19] = instMatrices[m16B + 13];
      instTexF32[baseF + 20] = instMatrices[m16B + 2];
      instTexF32[baseF + 21] = instMatrices[m16B + 6];
      instTexF32[baseF + 22] = instMatrices[m16B + 10];
      instTexF32[baseF + 23] = instMatrices[m16B + 14];

      const bSlot = activeBlasSlot[aIdx];
      const matOv = instMatOverrides ? instMatOverrides[sIdx] : -1;
      instTexF32[baseF + 24] = u32ToF32(blasNodeOffsets[bSlot]);
      instTexF32[baseF + 25] = u32ToF32(activeFlags[aIdx]);
      instTexF32[baseF + 26] = u32ToF32(matOv >= 0 ? (matOv >>> 0) : 0xFFFFFFFF);
      instTexF32[baseF + 27] = activeDetSign[aIdx];

      const tb = sIdx * 3;
      instTexF32[baseF + 28] = instTints ? instTints[tb] : 1;
      instTexF32[baseF + 29] = instTints ? instTints[tb + 1] : 1;
      instTexF32[baseF + 30] = instTints ? instTints[tb + 2] : 1;
      instTexF32[baseF + 31] = 1.0;

      const pm = instPrevOk ? prevMatrices : instMatrices;
      instTexF32[baseF + 32] = pm[m16B];
      instTexF32[baseF + 33] = pm[m16B + 4];
      instTexF32[baseF + 34] = pm[m16B + 8];
      instTexF32[baseF + 35] = pm[m16B + 12];
      instTexF32[baseF + 36] = pm[m16B + 1];
      instTexF32[baseF + 37] = pm[m16B + 5];
      instTexF32[baseF + 38] = pm[m16B + 9];
      instTexF32[baseF + 39] = pm[m16B + 13];
      instTexF32[baseF + 40] = pm[m16B + 2];
      instTexF32[baseF + 41] = pm[m16B + 6];
      instTexF32[baseF + 42] = pm[m16B + 10];
      instTexF32[baseF + 43] = pm[m16B + 14];
    }
  }

  // Keep f32ToU32 referenced cleanly for inspection helpers if needed
  void f32ToU32;

  return {
    nodesU32,
    triGeomF32,
    triAttrF32,
    instTexF32,
    instTexW,
    instTexH,
    instPerRow,
    instanceCount: activeCount,
    tlasNodeCount,
    totalNodeCount,
    bvh2NodeCount,
    bvhFormat: 'cwbvh8',
    rootMin: tlasCwbvh.rootMin,
    rootMax: tlasCwbvh.rootMax,
    totalTriCount: triCursor,
    uniqueBlasCount: blasList.length,
    worldTriCount: hasWorld ? worldBvh.triCount : 0,
  };
}

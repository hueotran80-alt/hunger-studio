/**
 * @file cwbvh-builder.js
 * @description Pure-JS Quantized 8-Wide Compressed Wide BVH (CWBVH, 80 bytes/node,
 * Ylitie/Karras/Laine 2017) converter from SA-BVH2 with strict IEEE-754 conservative bounds
 * and zero triangle/primitive reordering (preserving 1:1 Rust emissive & prevTri indexing).
 *
 * 80-Byte `CwbvhNode` Layout (20 × u32 = 5 × vec4<u32>, 16-byte aligned):
 *   w0: [ bits(p.x), bits(p.y), bits(p.z), ex | (ey << 8) | (ez << 16) | (imask << 24) ]
 *   w1: [ childBase, primBase, meta0 (slots 0..3), meta1 (slots 4..7) ]
 *   w2: [ qlox03, qlox47, qloy03, qloy47 ]
 *   w3: [ qloz03, qloz47, qhix03, qhix47 ]
 *   w4: [ qhiy03, qhiy47, qhiz03, qhiz47 ]
 *
 * `meta[slot]` byte encoding:
 *   0x00          : Empty slot
 *   code = meta>>5:
 *     code == 1   : Internal child node at `childBase + (meta & 7)` (`imask` bit set)
 *     code == 2..7: Inline leaf covering `cnt = code - 1` (1..6) prims from `primBase + (meta & 31)`
 */

export const CWBVH_NODE_U32 = 20;
export const CWBVH_NODE_BYTES = 80;
export const CWBVH_MAX_LEAF_PRIMS = 6;
export const CWBVH_MAX_LEAF_OFFSET = 31;
export const CWBVH_WRAPPER_SLICE_MAX = 36; // 6 inline slots × 6 prims (max offset 30 <= 31)

const _convBuf = new ArrayBuffer(4);
const _convF32 = new Float32Array(_convBuf);
const _convU32 = new Uint32Array(_convBuf);

function f32ToU32(f) {
  _convF32[0] = f;
  return _convU32[0];
}

function u32ToF32(u) {
  _convU32[0] = u >>> 0;
  return _convF32[0];
}

/**
 * Computes conservative IEEE-754 quantization origin `p` and biased power-of-2 exponent `exp`
 * such that `[p, Math.fround(p + 255 * scale)]` encloses `[pMin, pMax]`.
 */
export function quantizeAxisBounds(pMin, pMax) {
  let p = Math.fround(pMin);
  if (p > pMin && Number.isFinite(pMin)) {
    // Step down 1 float32 ULP if float64 pMin was infinitesimally below fround(pMin)
    let bits = f32ToU32(p);
    if (p === 0) {
      bits = 0x80000001; // step +0 or -0 down to smallest negative float32 subnormal
    } else {
      bits = p > 0 ? bits - 1 : bits + 1;
    }
    p = u32ToF32(bits);
  }
  const hi = pMax;
  if (!Number.isFinite(p) || !Number.isFinite(hi)) {
    return { p: 0, exp: 0, scale: 0 };
  }
  const ext = hi - p;
  if (!(ext > 0)) {
    return { p, exp: 0, scale: 0 };
  }
  const rawExp = Math.ceil(Math.log2(ext / 255));
  let biased = Math.max(1, Math.min(254, rawExp + 127));
  let scale = u32ToF32(biased << 23);
  while (biased < 254 && Math.fround(p + 255 * scale) < hi) {
    biased += 1;
    scale = u32ToF32(biased << 23);
  }
  return { p, exp: biased, scale };
}

/**
 * Quantizes a child box `[cMin, cMax]` along one axis into conservative `[qlo, qhi]` uint8 bounds.
 */
export function quantizeChildRange(p, scale, cMin, cMax) {
  if (!(scale > 0)) {
    return { qlo: 0, qhi: 0 };
  }
  let qlo = Math.max(0, Math.min(255, Math.floor((cMin - p) / scale)));
  let qhi = Math.max(0, Math.min(255, Math.ceil((cMax - p) / scale)));
  while (qlo > 0 && Math.fround(p + qlo * scale) > cMin) qlo -= 1;
  while (qhi < 255 && Math.fround(p + qhi * scale) < cMax) qhi += 1;
  if (qhi < qlo) qhi = qlo;
  return { qlo, qhi };
}

/**
 * Decodes `[minX, minY, minZ, maxX, maxY, maxZ]` for one slot `0..7` of a CWBVH node.
 */
export function decodeCwbvhChildAabb(nodesU32, nodeIdx, slot) {
  const nb = (nodeIdx | 0) * CWBVH_NODE_U32;
  const s = slot & 7;
  const shift = (s & 3) * 8;
  const wordOff = s >= 4 ? 1 : 0;

  const px = u32ToF32(nodesU32[nb]);
  const py = u32ToF32(nodesU32[nb + 1]);
  const pz = u32ToF32(nodesU32[nb + 2]);
  const ep = nodesU32[nb + 3];
  const sx = u32ToF32((ep & 0xFF) << 23);
  const sy = u32ToF32(((ep >> 8) & 0xFF) << 23);
  const sz = u32ToF32(((ep >> 16) & 0xFF) << 23);

  const qlox = (nodesU32[nb + 8 + wordOff] >>> shift) & 0xFF;
  const qloy = (nodesU32[nb + 10 + wordOff] >>> shift) & 0xFF;
  const qloz = (nodesU32[nb + 12 + wordOff] >>> shift) & 0xFF;
  const qhix = (nodesU32[nb + 14 + wordOff] >>> shift) & 0xFF;
  const qhiy = (nodesU32[nb + 16 + wordOff] >>> shift) & 0xFF;
  const qhiz = (nodesU32[nb + 18 + wordOff] >>> shift) & 0xFF;

  return [
    Math.fround(px + qlox * sx),
    Math.fround(py + qloy * sy),
    Math.fround(pz + qloz * sz),
    Math.fround(px + qhix * sx),
    Math.fround(py + qhiy * sy),
    Math.fround(pz + qhiz * sz),
  ];
}

function bvh2HalfArea(nodesF32, idx) {
  const b = idx * 8;
  const dx = Math.max(0, nodesF32[b + 4] - nodesF32[b]);
  const dy = Math.max(0, nodesF32[b + 5] - nodesF32[b + 1]);
  const dz = Math.max(0, nodesF32[b + 6] - nodesF32[b + 2]);
  return dx * dy + dy * dz + dz * dx;
}

/**
 * Converts a pre-order 32B SAH BVH2 (`nodesF32`) into an 80B Quantized 8-Wide CWBVH (`nodesU32`).
 * Never reorders primitives so Rust `triGeom`, `triAttr`, `emissiveTex`, and `prevTriTex` match 1:1.
 */
export function collapseBvh2ToCwbvh(bvh2NodesF32, bvh2NodeCount = null) {
  const nNodes = bvh2NodeCount !== null && bvh2NodeCount !== undefined
    ? (bvh2NodeCount | 0)
    : Math.floor((bvh2NodesF32?.length || 0) / 8);

  if (!bvh2NodesF32 || nNodes <= 0 || bvh2NodesF32.length < 8) {
    return {
      nodesU32: new Uint32Array(CWBVH_NODE_U32),
      nodeCount: 0,
      rootMin: [0, 0, 0],
      rootMax: [0, 0, 0],
      bvh2NodeCount: 0,
      bvh2Bytes: 0,
      cwbvhBytes: 0,
      maxDepth: 0,
      leafWrapperCount: 0,
    };
  }

  const bvh2U32 = new Uint32Array(bvh2NodesF32.buffer, bvh2NodesF32.byteOffset, nNodes * 8);
  const isBvh2Interior = (idx) => {
    if (idx < 0 || idx >= nNodes) return false;
    const nb = idx * 8;
    const cnt = bvh2U32[nb + 7] & 0x3FFFFFFF;
    if (cnt !== 0) return false;
    const left = idx + 1;
    const right = bvh2U32[nb + 3] >>> 0;
    return left < nNodes && right > idx && right < nNodes;
  };

  let cap = Math.max(4, Math.ceil(nNodes * 0.5) + 8);
  let outU32 = new Uint32Array(cap * CWBVH_NODE_U32);
  const ensureCap = (minNodes) => {
    if (minNodes <= cap) return;
    while (cap < minNodes) cap *= 2;
    const next = new Uint32Array(cap * CWBVH_NODE_U32);
    next.set(outU32);
    outU32 = next;
  };

  let nextNodeIdx = 1; // Root occupies slot 0
  let maxDepth = 1;
  let leafWrapperCount = 0;

  const rootMin = [bvh2NodesF32[0], bvh2NodesF32[1], bvh2NodesF32[2]];
  const rootMax = [bvh2NodesF32[4], bvh2NodesF32[5], bvh2NodesF32[6]];

  const emitNodeHeaderAndBoxes = (outIdx, pMinX, pMinY, pMinZ, pMaxX, pMaxY, pMaxZ, slots, imask, childBase, primBase) => {
    ensureCap(outIdx + 1);
    const nb = outIdx * CWBVH_NODE_U32;
    const qx = quantizeAxisBounds(pMinX, pMaxX);
    const qy = quantizeAxisBounds(pMinY, pMaxY);
    const qz = quantizeAxisBounds(pMinZ, pMaxZ);

    outU32[nb] = f32ToU32(qx.p);
    outU32[nb + 1] = f32ToU32(qy.p);
    outU32[nb + 2] = f32ToU32(qz.p);
    outU32[nb + 3] = ((qx.exp & 0xFF) | ((qy.exp & 0xFF) << 8) | ((qz.exp & 0xFF) << 16) | ((imask & 0xFF) << 24)) >>> 0;
    outU32[nb + 4] = childBase >>> 0;
    outU32[nb + 5] = primBase >>> 0;

    let meta0 = 0, meta1 = 0;
    let qlox0 = 0, qlox1 = 0, qloy0 = 0, qloy1 = 0, qloz0 = 0, qloz1 = 0;
    let qhix0 = 0, qhix1 = 0, qhiy0 = 0, qhiy1 = 0, qhiz0 = 0, qhiz1 = 0;

    for (let i = 0; i < slots.length; i++) {
      const s = slots[i];
      const rx = quantizeChildRange(qx.p, qx.scale, s.minX, s.maxX);
      const ry = quantizeChildRange(qy.p, qy.scale, s.minY, s.maxY);
      const rz = quantizeChildRange(qz.p, qz.scale, s.minZ, s.maxZ);
      const shift = (i & 3) * 8;
      if (i < 4) {
        meta0 |= (s.meta & 0xFF) << shift;
        qlox0 |= rx.qlo << shift; qloy0 |= ry.qlo << shift; qloz0 |= rz.qlo << shift;
        qhix0 |= rx.qhi << shift; qhiy0 |= ry.qhi << shift; qhiz0 |= rz.qhi << shift;
      } else {
        meta1 |= (s.meta & 0xFF) << shift;
        qlox1 |= rx.qlo << shift; qloy1 |= ry.qlo << shift; qloz1 |= rz.qlo << shift;
        qhix1 |= rx.qhi << shift; qhiy1 |= ry.qhi << shift; qhiz1 |= rz.qhi << shift;
      }
    }

    outU32[nb + 6] = meta0 >>> 0;
    outU32[nb + 7] = meta1 >>> 0;
    outU32[nb + 8] = qlox0 >>> 0;
    outU32[nb + 9] = qlox1 >>> 0;
    outU32[nb + 10] = qloy0 >>> 0;
    outU32[nb + 11] = qloy1 >>> 0;
    outU32[nb + 12] = qloz0 >>> 0;
    outU32[nb + 13] = qloz1 >>> 0;
    outU32[nb + 14] = qhix0 >>> 0;
    outU32[nb + 15] = qhix1 >>> 0;
    outU32[nb + 16] = qhiy0 >>> 0;
    outU32[nb + 17] = qhiy1 >>> 0;
    outU32[nb + 18] = qhiz0 >>> 0;
    outU32[nb + 19] = qhiz1 >>> 0;
  };

  const queue = [{ kind: 'bvh2', bvh2Idx: 0, outIdx: 0, depth: 1 }];
  let qHead = 0;

  while (qHead < queue.length) {
    const task = queue[qHead++];
    if (task.depth > maxDepth) maxDepth = task.depth;

    if (task.kind === 'leafWrap') {
      const { first, count, minX, minY, minZ, maxX, maxY, maxZ, outIdx, depth } = task;
      const slots = [];
      let imask = 0;
      let childBase = 0;
      let primBase = first >>> 0;

      if (count <= CWBVH_WRAPPER_SLICE_MAX) {
        let cur = 0;
        let slotIdx = 0;
        while (cur < count && slotIdx < 6) {
          const slice = Math.min(CWBVH_MAX_LEAF_PRIMS, count - cur);
          const meta = (((slice + 1) & 7) << 5) | (cur & 31);
          slots.push({ meta, minX, minY, minZ, maxX, maxY, maxZ });
          cur += slice;
          slotIdx++;
        }
      } else {
        // Recursive balanced split into <= 8 child wrappers cleanly covering arbitrary degenerate counts
        const k = Math.min(8, Math.ceil(count / CWBVH_WRAPPER_SLICE_MAX));
        const subCount = Math.ceil(count / k);
        const childTasks = [];
        let cursor = first;
        while (cursor < first + count) {
          const take = Math.min(subCount, (first + count) - cursor);
          childTasks.push({ first: cursor, count: take });
          cursor += take;
        }
        childBase = nextNodeIdx;
        nextNodeIdx += childTasks.length;
        primBase = 0;
        for (let i = 0; i < childTasks.length; i++) {
          imask |= 1 << i;
          slots.push({
            meta: 0x20 | (i & 7),
            minX, minY, minZ, maxX, maxY, maxZ,
          });
          leafWrapperCount += 1;
          queue.push({
            kind: 'leafWrap',
            first: childTasks[i].first,
            count: childTasks[i].count,
            minX, minY, minZ, maxX, maxY, maxZ,
            outIdx: childBase + i,
            depth: depth + 1,
          });
        }
      }

      emitNodeHeaderAndBoxes(outIdx, minX, minY, minZ, maxX, maxY, maxZ, slots, imask, childBase, primBase);
      continue;
    }

    // Standard BVH2 node expansion to up to 8 CWBVH children
    const bIdx = task.bvh2Idx;
    const nb = bIdx * 8;
    const pMinX = bvh2NodesF32[nb], pMinY = bvh2NodesF32[nb + 1], pMinZ = bvh2NodesF32[nb + 2];
    const pMaxX = bvh2NodesF32[nb + 4], pMaxY = bvh2NodesF32[nb + 5], pMaxZ = bvh2NodesF32[nb + 6];
    const rootCnt = bvh2U32[nb + 7] & 0x3FFFFFFF;

    if (rootCnt > 0) {
      // Root itself is a BVH2 leaf: emit inline if <= 36 prims, else cascade via leafWrap handler
      const first = bvh2U32[nb + 3] >>> 0;
      queue.push({
        kind: 'leafWrap',
        first,
        count: rootCnt,
        minX: pMinX, minY: pMinY, minZ: pMinZ,
        maxX: pMaxX, maxY: pMaxY, maxZ: pMaxZ,
        outIdx: task.outIdx,
        depth: task.depth,
      });
      continue;
    }

    if (!isBvh2Interior(bIdx)) {
      // Malformed / dummy 1-node BVH2 (e.g. unit test mocks): emit 1 valid empty CWBVH node
      emitNodeHeaderAndBoxes(task.outIdx, pMinX, pMinY, pMinZ, pMaxX, pMaxY, pMaxZ, [], 0, 0, 0);
      continue;
    }

    const work = [bIdx + 1, bvh2U32[nb + 3] >>> 0];
    while (work.length < 8) {
      let bestPos = -1;
      let bestArea = -1;
      for (let i = 0; i < work.length; i++) {
        if (!isBvh2Interior(work[i])) continue;
        const area = bvh2HalfArea(bvh2NodesF32, work[i]);
        if (area >= bestArea) {
          bestArea = area;
          bestPos = i;
        }
      }
      if (bestPos < 0) break;
      const expandIdx = work[bestPos];
      const leftC = expandIdx + 1;
      const rightC = bvh2U32[expandIdx * 8 + 3] >>> 0;
      work.splice(bestPos, 1, leftC, rightC);
    }

    // Determine primBase as minimum firstPrim among inline-eligible leaves (count <= 6)
    let minInlinePrim = Infinity;
    for (let i = 0; i < work.length; i++) {
      const ci = work[i];
      const cCnt = bvh2U32[ci * 8 + 7] & 0x3FFFFFFF;
      if (cCnt > 0 && cCnt <= CWBVH_MAX_LEAF_PRIMS) {
        const cFirst = bvh2U32[ci * 8 + 3] >>> 0;
        if (cFirst < minInlinePrim) minInlinePrim = cFirst;
      }
    }
    const primBase = Number.isFinite(minInlinePrim) ? (minInlinePrim >>> 0) : 0;

    // Count internal children needed (BVH2 interiors + large/gapped leaf wrappers)
    const childModes = [];
    let numInternal = 0;
    for (let i = 0; i < work.length; i++) {
      const ci = work[i];
      const cCnt = bvh2U32[ci * 8 + 7] & 0x3FFFFFFF;
      const cFirst = bvh2U32[ci * 8 + 3] >>> 0;
      if (cCnt > 0) {
        if (cCnt <= CWBVH_MAX_LEAF_PRIMS && (cFirst - primBase) <= CWBVH_MAX_LEAF_OFFSET) {
          childModes.push({ type: 'leaf', ci, cCnt, off: (cFirst - primBase) >>> 0 });
        } else {
          childModes.push({ type: 'leafWrap', ci, cCnt, cFirst, intSlot: numInternal++ });
        }
      } else {
        childModes.push({ type: 'interior', ci, intSlot: numInternal++ });
      }
    }

    const childBase = numInternal > 0 ? nextNodeIdx : 0;
    nextNodeIdx += numInternal;

    const slots = [];
    let imask = 0;
    for (let i = 0; i < childModes.length; i++) {
      const cm = childModes[i];
      const cb = cm.ci * 8;
      const minX = bvh2NodesF32[cb], minY = bvh2NodesF32[cb + 1], minZ = bvh2NodesF32[cb + 2];
      const maxX = bvh2NodesF32[cb + 4], maxY = bvh2NodesF32[cb + 5], maxZ = bvh2NodesF32[cb + 6];

      if (cm.type === 'leaf') {
        const meta = (((cm.cCnt + 1) & 7) << 5) | (cm.off & 31);
        slots.push({ meta, minX, minY, minZ, maxX, maxY, maxZ });
      } else if (cm.type === 'leafWrap') {
        imask |= 1 << i;
        slots.push({ meta: 0x20 | (cm.intSlot & 7), minX, minY, minZ, maxX, maxY, maxZ });
        leafWrapperCount += 1;
        queue.push({
          kind: 'leafWrap',
          first: cm.cFirst,
          count: cm.cCnt,
          minX, minY, minZ, maxX, maxY, maxZ,
          outIdx: childBase + cm.intSlot,
          depth: task.depth + 1,
        });
      } else {
        imask |= 1 << i;
        slots.push({ meta: 0x20 | (cm.intSlot & 7), minX, minY, minZ, maxX, maxY, maxZ });
        queue.push({
          kind: 'bvh2',
          bvh2Idx: cm.ci,
          outIdx: childBase + cm.intSlot,
          depth: task.depth + 1,
        });
      }
    }

    emitNodeHeaderAndBoxes(task.outIdx, pMinX, pMinY, pMinZ, pMaxX, pMaxY, pMaxZ, slots, imask, childBase, primBase);
  }

  return {
    nodesU32: outU32.subarray(0, nextNodeIdx * CWBVH_NODE_U32),
    nodeCount: nextNodeIdx,
    rootMin,
    rootMax,
    bvh2NodeCount: nNodes,
    bvh2Bytes: nNodes * 32,
    cwbvhBytes: nextNodeIdx * CWBVH_NODE_BYTES,
    maxDepth,
    leafWrapperCount,
  };
}

/**
 * Copies a CWBVH subtree into a unified Two-Level GPU buffer while biasing `childBase`
 * and `primBase` in-place (preserving exact local quantization).
 */
export function copyBiasedCwbvh(srcU32, srcNodeCount, dstU32, nodeOff, primOff) {
  if (!srcU32 || srcNodeCount <= 0) return;
  const n = srcNodeCount | 0;
  dstU32.set(srcU32.subarray(0, n * CWBVH_NODE_U32), nodeOff * CWBVH_NODE_U32);
  if (nodeOff === 0 && primOff === 0) return;

  for (let i = 0; i < n; i++) {
    const nb = (nodeOff + i) * CWBVH_NODE_U32;
    const imask = (dstU32[nb + 3] >>> 24) & 0xFF;
    const m0 = dstU32[nb + 6];
    const m1 = dstU32[nb + 7];
    let hasInternal = imask !== 0;
    let hasLeaf = false;
    for (let s = 0; s < 4; s++) {
      const b0 = (m0 >>> (s * 8)) & 0xFF;
      const b1 = (m1 >>> (s * 8)) & 0xFF;
      if ((b0 >= 0x20 && b0 < 0x40) || (b1 >= 0x20 && b1 < 0x40)) hasInternal = true;
      if (b0 >= 0x40 || b1 >= 0x40) hasLeaf = true;
    }
    if (hasInternal && nodeOff !== 0) {
      dstU32[nb + 4] = (dstU32[nb + 4] + nodeOff) >>> 0;
    }
    if (hasLeaf && primOff !== 0) {
      dstU32[nb + 5] = (dstU32[nb + 5] + primOff) >>> 0;
    }
  }
}

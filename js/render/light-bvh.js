/**
 * @file light-bvh.js
 * @description Phase 2C-1: Power-Weighted Spatial + Orientation-Cone Light BVH
 * (Conty & Kulla 2018 / Cycles 4.x Light Tree) for WebGPU Cycles X.
 *
 * Packs both Analytic Lights (Point/Sphere/Spot/RectArea/Distant) and Emissive Mesh
 * Triangles + bit-trail MIS lookup tables into a single `rgba32float` 2D texture so
 * `WF_SHADE_WGSL` stays strictly within WebGPU Core's 8-storage-buffer limit.
 */

export const LIGHT_BVH_NODE_TEXELS = 4;
export const LIGHT_BVH_NODE_FLOATS = 16;
export const LIGHT_BVH_MAX_DEPTH = 30;
export const LIGHT_BVH_HEADER_TEXELS = 2;

const SAOH_BINS = 12;
const PI = Math.PI;
const TWO_PI = Math.PI * 2;
const LIGHT_STRIDE = 16;

function normalize3(x, y, z) {
  const len = Math.hypot(x, y, z);
  if (len > 1e-12) {
    const inv = 1 / len;
    return [x * inv, y * inv, z * inv];
  }
  return [0, 1, 0];
}

/**
 * Exact spherical union of two orientation cones `(a1, thetaO1, thetaE1)` and `(a2, thetaO2, thetaE2)`
 * following Conty & Kulla 2018 §4.1.
 */
export function mergeCones(ax1, ay1, az1, thetaO1, thetaE1, ax2, ay2, az2, thetaO2, thetaE2) {
  let a = normalize3(ax1, ay1, az1);
  let b = normalize3(ax2, ay2, az2);
  let toA = Math.max(0, Math.min(PI, thetaO1));
  let toB = Math.max(0, Math.min(PI, thetaO2));
  const teMax = Math.max(0, Math.min(PI, Math.max(thetaE1, thetaE2)));

  if (toA >= PI - 1e-6 || toB >= PI - 1e-6) {
    return { axis: [0, 1, 0], thetaO: PI, thetaE: teMax };
  }

  if (toB > toA) {
    const tmpA = a; a = b; b = tmpA;
    const tmpO = toA; toA = toB; toB = tmpO;
  }

  const cosD = Math.max(-1, Math.min(1, a[0] * b[0] + a[1] * b[1] + a[2] * b[2]));
  const thetaD = Math.acos(cosD);

  if (Math.min(thetaD + toB, PI) <= toA + 1e-6) {
    return { axis: a, thetaO: toA, thetaE: teMax };
  }

  const thetaO = (toA + thetaD + toB) * 0.5;
  if (thetaO >= PI - 1e-6) {
    return { axis: [0, 1, 0], thetaO: PI, thetaE: teMax };
  }

  const thetaR = thetaO - toA;
  // Geodesic slerp from `a` toward `b` by angle `thetaR`
  let ux = b[0] - a[0] * cosD;
  let uy = b[1] - a[1] * cosD;
  let uz = b[2] - a[2] * cosD;
  const uLen = Math.hypot(ux, uy, uz);
  if (uLen > 1e-8) {
    const inv = 1 / uLen;
    ux *= inv; uy *= inv; uz *= inv;
  } else if (thetaD < 1e-4) {
    return { axis: a, thetaO, thetaE: teMax };
  } else {
    // Nearly antipodal directions: pick arbitrary orthogonal tangent
    const px = Math.abs(a[0]) < 0.9 ? 1 : 0;
    const py = Math.abs(a[0]) < 0.9 ? 0 : 1;
    ux = a[1] * 0 - a[2] * py;
    uy = a[2] * px - a[0] * 0;
    uz = a[0] * py - a[1] * px;
    const pl = Math.hypot(ux, uy, uz) || 1;
    ux /= pl; uy /= pl; uz /= pl;
  }
  const cosR = Math.cos(thetaR);
  const sinR = Math.sin(thetaR);
  const axis = normalize3(
    a[0] * cosR + ux * sinR,
    a[1] * cosR + uy * sinR,
    a[2] * cosR + uz * sinR
  );
  return { axis, thetaO, thetaE: teMax };
}

/**
 * Conty & Kulla 2018 Eq. 5 orientation measure `M_omega(thetaO, thetaE)`, extended cleanly
 * for `thetaE > PI/2` (isotropic / double-sided emitters) so it stays strictly positive and monotonic.
 */
export function orientationMeasure(thetaO, thetaE) {
  const to = Math.max(0, Math.min(PI, thetaO));
  const te = Math.max(0, Math.min(PI, thetaE));
  if (to >= PI - 1e-6) return 4 * PI;

  const teClamped = Math.min(te, PI * 0.5);
  const tw = Math.min(to + teClamped, PI);
  const cosO = Math.cos(to);
  const sinO = Math.sin(to);
  const hemiM = Math.max(
    0,
    TWO_PI * (1 - cosO) + (PI * 0.5) * (
      2 * tw * sinO - Math.cos(to - 2 * tw) - 2 * to * sinO + cosO
    )
  );
  if (te <= PI * 0.5) {
    return hemiM;
  }
  const tIso = (te - PI * 0.5) / (PI * 0.5);
  return hemiM + tIso * (4 * PI - hemiM);
}

/**
 * Builds a pre-order binary Light BVH (`4` vec4 texels = `16` floats per node) using 12-bin SAOH.
 * Also outputs per-entry `bitTrails` (uint32 path from root) and `leafRelPmfs` for exact MIS evaluation.
 */
export function buildLightBvh(prims, maxDepthCap = LIGHT_BVH_MAX_DEPTH) {
  const rawCount = Array.isArray(prims) ? prims.length : 0;
  const active = [];
  for (let i = 0; i < rawCount; i++) {
    const p = prims[i];
    if (!p || !(p.energy > 0) || !Number.isFinite(p.energy)) continue;
    const ax = normalize3(p.axis?.[0] ?? 0, p.axis?.[1] ?? 1, p.axis?.[2] ?? 0);
    active.push({
      entryIdx: p.entryIdx ?? i,
      primIdx: p.primIdx | 0,
      energy: p.energy,
      minX: p.bmin[0], minY: p.bmin[1], minZ: p.bmin[2],
      maxX: p.bmax[0], maxY: p.bmax[1], maxZ: p.bmax[2],
      cx: (p.bmin[0] + p.bmax[0]) * 0.5,
      cy: (p.bmin[1] + p.bmax[1]) * 0.5,
      cz: (p.bmin[2] + p.bmax[2]) * 0.5,
      ax: ax[0], ay: ax[1], az: ax[2],
      thetaO: Math.max(0, Math.min(PI, p.thetaO ?? PI)),
      thetaE: Math.max(0, Math.min(PI, p.thetaE ?? PI)),
    });
  }

  const n = active.length;
  const bitTrails = new Uint32Array(rawCount);
  const leafRelPmfs = new Float32Array(rawCount);
  if (n === 0) {
    return {
      nodeF32: new Float32Array(0),
      nodeCount: 0,
      leafEntriesF32: new Float32Array(0),
      leafEntryCount: 0,
      bitTrails,
      leafRelPmfs,
      totalEnergy: 0,
      maxDepth: 0,
    };
  }

  const order = new Int32Array(n);
  for (let i = 0; i < n; i++) order[i] = i;

  const nodes = []; // dynamic list of 16-float tuples, packed into Float32Array at end
  const leafEntries = []; // [primIdx, cdf, relPmf, 0]
  let maxDepth = 0;

  // Scratch bin arrays for 12-bin SAOH
  const bMinX = new Float32Array(SAOH_BINS);
  const bMinY = new Float32Array(SAOH_BINS);
  const bMinZ = new Float32Array(SAOH_BINS);
  const bMaxX = new Float32Array(SAOH_BINS);
  const bMaxY = new Float32Array(SAOH_BINS);
  const bMaxZ = new Float32Array(SAOH_BINS);
  const bEnergy = new Float64Array(SAOH_BINS);
  const bCount = new Int32Array(SAOH_BINS);
  const bAx = new Float32Array(SAOH_BINS);
  const bAy = new Float32Array(SAOH_BINS);
  const bAz = new Float32Array(SAOH_BINS);
  const bThetaO = new Float32Array(SAOH_BINS);
  const bThetaE = new Float32Array(SAOH_BINS);

  const sufMinX = new Float32Array(SAOH_BINS);
  const sufMinY = new Float32Array(SAOH_BINS);
  const sufMinZ = new Float32Array(SAOH_BINS);
  const sufMaxX = new Float32Array(SAOH_BINS);
  const sufMaxY = new Float32Array(SAOH_BINS);
  const sufMaxZ = new Float32Array(SAOH_BINS);
  const sufEnergy = new Float64Array(SAOH_BINS);
  const sufCount = new Int32Array(SAOH_BINS);
  const sufAx = new Float32Array(SAOH_BINS);
  const sufAy = new Float32Array(SAOH_BINS);
  const sufAz = new Float32Array(SAOH_BINS);
  const sufThetaO = new Float32Array(SAOH_BINS);
  const sufThetaE = new Float32Array(SAOH_BINS);

  function computeRangeStats(start, end) {
    let minX = Infinity, minY = Infinity, minZ = Infinity;
    let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
    let cMinX = Infinity, cMinY = Infinity, cMinZ = Infinity;
    let cMaxX = -Infinity, cMaxY = -Infinity, cMaxZ = -Infinity;
    let energy = 0;
    let ax = 0, ay = 1, az = 0, thetaO = 0, thetaE = 0;
    for (let k = start; k < end; k++) {
      const p = active[order[k]];
      if (p.minX < minX) minX = p.minX;
      if (p.minY < minY) minY = p.minY;
      if (p.minZ < minZ) minZ = p.minZ;
      if (p.maxX > maxX) maxX = p.maxX;
      if (p.maxY > maxY) maxY = p.maxY;
      if (p.maxZ > maxZ) maxZ = p.maxZ;
      if (p.cx < cMinX) cMinX = p.cx;
      if (p.cy < cMinY) cMinY = p.cy;
      if (p.cz < cMinZ) cMinZ = p.cz;
      if (p.cx > cMaxX) cMaxX = p.cx;
      if (p.cy > cMaxY) cMaxY = p.cy;
      if (p.cz > cMaxZ) cMaxZ = p.cz;
      energy += p.energy;
      if (k === start) {
        ax = p.ax; ay = p.ay; az = p.az;
        thetaO = p.thetaO; thetaE = p.thetaE;
      } else {
        const merged = mergeCones(ax, ay, az, thetaO, thetaE, p.ax, p.ay, p.az, p.thetaO, p.thetaE);
        ax = merged.axis[0]; ay = merged.axis[1]; az = merged.axis[2];
        thetaO = merged.thetaO; thetaE = merged.thetaE;
      }
    }
    return {
      minX, minY, minZ, maxX, maxY, maxZ,
      cMinX, cMinY, cMinZ, cMaxX, cMaxY, cMaxZ,
      energy, ax, ay, az, thetaO, thetaE,
    };
  }

  function partition(start, end, axis, pivot) {
    let i = start;
    let j = end - 1;
    while (i <= j) {
      const pi = active[order[i]];
      const c = axis === 0 ? pi.cx : (axis === 1 ? pi.cy : pi.cz);
      if (c < pivot) {
        i++;
      } else {
        const tmp = order[i];
        order[i] = order[j];
        order[j] = tmp;
        j--;
      }
    }
    return i;
  }

  function emitLeaf(nodeIdx, stats, start, end, trail) {
    const count = end - start;
    let dataIdx = 0;
    if (count === 1) {
      const p = active[order[start]];
      dataIdx = p.primIdx;
      bitTrails[p.entryIdx] = trail >>> 0;
      leafRelPmfs[p.entryIdx] = 1.0;
    } else {
      dataIdx = leafEntries.length >>> 2;
      const totE = Math.max(stats.energy, 1e-30);
      let acc = 0;
      for (let k = start; k < end; k++) {
        const p = active[order[k]];
        const rel = p.energy / totE;
        acc += rel;
        const cdf = (k + 1 === end) ? 1.0 : Math.min(1.0, acc);
        leafEntries.push(p.primIdx, cdf, rel, 0);
        bitTrails[p.entryIdx] = trail >>> 0;
        leafRelPmfs[p.entryIdx] = rel;
      }
    }
    nodes[nodeIdx] = [
      stats.minX, stats.minY, stats.minZ, stats.energy,
      stats.maxX, stats.maxY, stats.maxZ, Math.cos(stats.thetaO),
      stats.ax, stats.ay, stats.az, Math.cos(stats.thetaE),
      dataIdx, count, Math.sin(stats.thetaO), Math.sin(stats.thetaE),
    ];
  }

  function buildNode(start, end, depth, trail) {
    if (depth > maxDepth) maxDepth = depth;
    const nodeIdx = nodes.length;
    nodes.push(null);

    const count = end - start;
    const stats = computeRangeStats(start, end);
    if (count <= 1 || depth >= maxDepthCap) {
      emitLeaf(nodeIdx, stats, start, end, trail);
      return nodeIdx;
    }

    const dx = stats.maxX - stats.minX;
    const dy = stats.maxY - stats.minY;
    const dz = stats.maxZ - stats.minZ;
    const maxExt = Math.max(dx, dy, dz, 1e-6);
    const nodeSa = Math.max(2 * (dx * dy + dy * dz + dz * dx), 1e-12);
    const nodeMa = Math.max(orientationMeasure(stats.thetaO, stats.thetaE), 1e-4);

    let bestCost = Infinity;
    let bestAxis = -1;
    let bestBin = -1;
    let bestScale = 0;
    let bestCMin = 0;

    for (let axis = 0; axis < 3; axis++) {
      const cMin = axis === 0 ? stats.cMinX : (axis === 1 ? stats.cMinY : stats.cMinZ);
      const cMax = axis === 0 ? stats.cMaxX : (axis === 1 ? stats.cMaxY : stats.cMaxZ);
      const cSpan = cMax - cMin;
      if (!(cSpan > 1e-12)) continue;

      const extAxis = axis === 0 ? dx : (axis === 1 ? dy : dz);
      const kr = Math.min(maxExt / Math.max(extAxis, 1e-6 * maxExt + 1e-12), 1000);
      const invSpan = SAOH_BINS / cSpan;

      for (let b = 0; b < SAOH_BINS; b++) {
        bMinX[b] = Infinity; bMinY[b] = Infinity; bMinZ[b] = Infinity;
        bMaxX[b] = -Infinity; bMaxY[b] = -Infinity; bMaxZ[b] = -Infinity;
        bEnergy[b] = 0;
        bCount[b] = 0;
      }

      for (let k = start; k < end; k++) {
        const p = active[order[k]];
        const c = axis === 0 ? p.cx : (axis === 1 ? p.cy : p.cz);
        const bi = Math.max(0, Math.min(SAOH_BINS - 1, ((c - cMin) * invSpan) | 0));
        if (p.minX < bMinX[bi]) bMinX[bi] = p.minX;
        if (p.minY < bMinY[bi]) bMinY[bi] = p.minY;
        if (p.minZ < bMinZ[bi]) bMinZ[bi] = p.minZ;
        if (p.maxX > bMaxX[bi]) bMaxX[bi] = p.maxX;
        if (p.maxY > bMaxY[bi]) bMaxY[bi] = p.maxY;
        if (p.maxZ > bMaxZ[bi]) bMaxZ[bi] = p.maxZ;
        bEnergy[bi] += p.energy;
        if (bCount[bi] === 0) {
          bAx[bi] = p.ax; bAy[bi] = p.ay; bAz[bi] = p.az;
          bThetaO[bi] = p.thetaO; bThetaE[bi] = p.thetaE;
        } else {
          const m = mergeCones(bAx[bi], bAy[bi], bAz[bi], bThetaO[bi], bThetaE[bi], p.ax, p.ay, p.az, p.thetaO, p.thetaE);
          bAx[bi] = m.axis[0]; bAy[bi] = m.axis[1]; bAz[bi] = m.axis[2];
          bThetaO[bi] = m.thetaO; bThetaE[bi] = m.thetaE;
        }
        bCount[bi]++;
      }

      // Suffix scan from SAOH_BINS - 1 down to 1
      let sMinX = Infinity, sMinY = Infinity, sMinZ = Infinity;
      let sMaxX = -Infinity, sMaxY = -Infinity, sMaxZ = -Infinity;
      let sE = 0, sC = 0, sAx = 0, sAy = 1, sAz = 0, sTo = 0, sTe = 0;
      for (let b = SAOH_BINS - 1; b >= 1; b--) {
        if (bCount[b] > 0) {
          if (bMinX[b] < sMinX) sMinX = bMinX[b];
          if (bMinY[b] < sMinY) sMinY = bMinY[b];
          if (bMinZ[b] < sMinZ) sMinZ = bMinZ[b];
          if (bMaxX[b] > sMaxX) sMaxX = bMaxX[b];
          if (bMaxY[b] > sMaxY) sMaxY = bMaxY[b];
          if (bMaxZ[b] > sMaxZ) sMaxZ = bMaxZ[b];
          if (sC === 0) {
            sAx = bAx[b]; sAy = bAy[b]; sAz = bAz[b];
            sTo = bThetaO[b]; sTe = bThetaE[b];
          } else {
            const m = mergeCones(sAx, sAy, sAz, sTo, sTe, bAx[b], bAy[b], bAz[b], bThetaO[b], bThetaE[b]);
            sAx = m.axis[0]; sAy = m.axis[1]; sAz = m.axis[2];
            sTo = m.thetaO; sTe = m.thetaE;
          }
          sE += bEnergy[b];
          sC += bCount[b];
        }
        sufMinX[b] = sMinX; sufMinY[b] = sMinY; sufMinZ[b] = sMinZ;
        sufMaxX[b] = sMaxX; sufMaxY[b] = sMaxY; sufMaxZ[b] = sMaxZ;
        sufEnergy[b] = sE; sufCount[b] = sC;
        sufAx[b] = sAx; sufAy[b] = sAy; sufAz[b] = sAz;
        sufThetaO[b] = sTo; sufThetaE[b] = sTe;
      }

      // Prefix scan evaluating SAOH cost at splits 0..SAOH_BINS-2
      let lMinX = Infinity, lMinY = Infinity, lMinZ = Infinity;
      let lMaxX = -Infinity, lMaxY = -Infinity, lMaxZ = -Infinity;
      let lE = 0, lC = 0, lAx = 0, lAy = 1, lAz = 0, lTo = 0, lTe = 0;
      for (let b = 0; b < SAOH_BINS - 1; b++) {
        if (bCount[b] > 0) {
          if (bMinX[b] < lMinX) lMinX = bMinX[b];
          if (bMinY[b] < lMinY) lMinY = bMinY[b];
          if (bMinZ[b] < lMinZ) lMinZ = bMinZ[b];
          if (bMaxX[b] > lMaxX) lMaxX = bMaxX[b];
          if (bMaxY[b] > lMaxY) lMaxY = bMaxY[b];
          if (bMaxZ[b] > lMaxZ) lMaxZ = bMaxZ[b];
          if (lC === 0) {
            lAx = bAx[b]; lAy = bAy[b]; lAz = bAz[b];
            lTo = bThetaO[b]; lTe = bThetaE[b];
          } else {
            const m = mergeCones(lAx, lAy, lAz, lTo, lTe, bAx[b], bAy[b], bAz[b], bThetaO[b], bThetaE[b]);
            lAx = m.axis[0]; lAy = m.axis[1]; lAz = m.axis[2];
            lTo = m.thetaO; lTe = m.thetaE;
          }
          lE += bEnergy[b];
          lC += bCount[b];
        }
        const rC = sufCount[b + 1];
        if (lC === 0 || rC === 0) continue;

        const ldx = lMaxX - lMinX, ldy = lMaxY - lMinY, ldz = lMaxZ - lMinZ;
        const rdx = sufMaxX[b + 1] - sufMinX[b + 1];
        const rdy = sufMaxY[b + 1] - sufMinY[b + 1];
        const rdz = sufMaxZ[b + 1] - sufMinZ[b + 1];
        const lSa = Math.max(2 * (ldx * ldy + ldy * ldz + ldz * ldx), 1e-12);
        const rSa = Math.max(2 * (rdx * rdy + rdy * rdz + rdz * rdx), 1e-12);
        const lMa = Math.max(orientationMeasure(lTo, lTe), 1e-4);
        const rMa = Math.max(orientationMeasure(sufThetaO[b + 1], sufThetaE[b + 1]), 1e-4);
        const cost = kr * (lE * lSa * lMa + sufEnergy[b + 1] * rSa * rMa) / (nodeSa * nodeMa);
        if (cost < bestCost) {
          bestCost = cost;
          bestAxis = axis;
          bestBin = b + 1;
          bestScale = cSpan / SAOH_BINS;
          bestCMin = cMin;
        }
      }
    }

    let mid = start + (count >> 1);
    if (bestAxis >= 0) {
      const pivot = bestCMin + bestBin * bestScale;
      const pMid = partition(start, end, bestAxis, pivot);
      if (pMid > start && pMid < end) {
        mid = pMid;
      }
    }

    buildNode(start, mid, depth + 1, trail);
    const rightNodeIdx = buildNode(mid, end, depth + 1, (trail | (1 << depth)) >>> 0);
    nodes[nodeIdx] = [
      stats.minX, stats.minY, stats.minZ, stats.energy,
      stats.maxX, stats.maxY, stats.maxZ, Math.cos(stats.thetaO),
      stats.ax, stats.ay, stats.az, Math.cos(stats.thetaE),
      rightNodeIdx, 0, Math.sin(stats.thetaO), Math.sin(stats.thetaE),
    ];
    return nodeIdx;
  }

  buildNode(0, n, 0, 0);

  const nodeF32 = new Float32Array(nodes.length * LIGHT_BVH_NODE_FLOATS);
  for (let i = 0; i < nodes.length; i++) {
    nodeF32.set(nodes[i], i * LIGHT_BVH_NODE_FLOATS);
  }
  return {
    nodeF32,
    nodeCount: nodes.length,
    leafEntriesF32: new Float32Array(leafEntries),
    leafEntryCount: leafEntries.length >> 2,
    bitTrails,
    leafRelPmfs,
    totalEnergy: nodes[0][3],
    maxDepth,
  };
}

/**
 * Extracts analytic local lights, distant lights, and emissive world triangles, builds
 * SAOH Light BVHs for both domains, and packs everything into one `rgba32float` texture.
 */
export function buildSceneLightBvhTexture({
  lightsF32 = null,
  emCdfF32 = null,
  emCount = 0,
  triGeomF32 = null,
  triAttrF32 = null,
  prevGeomF32 = null,
  worldTriCount = 0,
  maxTexDim = 2048,
  maxDepth = LIGHT_BVH_MAX_DEPTH,
} = {}) {
  const localPrims = [];
  const distantLights = [];
  const numLights = lightsF32 ? Math.floor(lightsF32.length / LIGHT_STRIDE) : 0;

  for (let li = 0; li < numLights; li++) {
    const b = li * LIGHT_STRIDE;
    const kind = Math.round(lightsF32[b]);
    const r = lightsF32[b + 4];
    const g = lightsF32[b + 5];
    const bl = lightsF32[b + 6];
    const maxC = Math.max(r, g, bl);
    const lum = maxC > 0 ? Math.max(0.2126 * r + 0.7152 * g + 0.0722 * bl, maxC * 1e-3) : 0;
    if (!(lum > 0)) continue;

    if (kind === 1) {
      distantLights.push({ lightIdx: li, irrad: lum });
      continue;
    }

    const px = lightsF32[b + 1], py = lightsF32[b + 2], pz = lightsF32[b + 3];
    const ldx = lightsF32[b + 7], ldy = lightsF32[b + 8], ldz = lightsF32[b + 9];
    const lrad = Math.max(0, lightsF32[b + 10]);

    if (kind === 0) {
      localPrims.push({
        entryIdx: localPrims.length,
        primIdx: li,
        energy: 4 * PI * lum,
        bmin: [px - lrad, py - lrad, pz - lrad],
        bmax: [px + lrad, py + lrad, pz + lrad],
        axis: [0, 1, 0],
        thetaO: PI,
        thetaE: PI,
      });
    } else if (kind === 2) {
      const axis = normalize3(ldx, ldy, ldz);
      const cosOuter = Math.max(-1, Math.min(1, lightsF32[b + 11]));
      const thetaE = Math.acos(cosOuter);
      const solid = Math.max(TWO_PI * (1 - cosOuter), 0.1);
      localPrims.push({
        entryIdx: localPrims.length,
        primIdx: li,
        energy: solid * lum,
        bmin: [px - lrad, py - lrad, pz - lrad],
        bmax: [px + lrad, py + lrad, pz + lrad],
        axis,
        thetaO: 0,
        thetaE,
      });
    } else if (kind === 3) {
      const hw = lightsF32[b + 11];
      const hh = lightsF32[b + 12];
      if (!(hw > 0 && hh > 0)) continue;
      const lnorm = normalize3(ldx, ldy, ldz);
      const uAx = normalize3(lightsF32[b + 13], lightsF32[b + 14], lightsF32[b + 15]);
      const vx = lnorm[1] * uAx[2] - lnorm[2] * uAx[1];
      const vy = lnorm[2] * uAx[0] - lnorm[0] * uAx[2];
      const vz = lnorm[0] * uAx[1] - lnorm[1] * uAx[0];
      const ex = Math.abs(uAx[0] * hw) + Math.abs(vx * hh);
      const ey = Math.abs(uAx[1] * hw) + Math.abs(vy * hh);
      const ez = Math.abs(uAx[2] * hw) + Math.abs(vz * hh);
      const area = 4 * hw * hh;
      localPrims.push({
        entryIdx: localPrims.length,
        primIdx: li,
        energy: PI * area * lum,
        bmin: [px - ex, py - ey, pz - ez],
        bmax: [px + ex, py + ey, pz + ez],
        axis: lnorm,
        thetaO: 0,
        thetaE: PI * 0.5,
      });
    }
  }

  const analyticTree = buildLightBvh(localPrims, maxDepth);

  // Build Distant Lights CDF table
  let distantTotalIrrad = 0;
  for (let i = 0; i < distantLights.length; i++) distantTotalIrrad += distantLights[i].irrad;
  const distantTable = new Float32Array(distantLights.length * 4);
  if (distantLights.length > 0 && distantTotalIrrad > 0) {
    let acc = 0;
    for (let i = 0; i < distantLights.length; i++) {
      const d = distantLights[i];
      const pmf = d.irrad / distantTotalIrrad;
      acc += pmf;
      const o = i * 4;
      distantTable[o] = d.lightIdx;
      distantTable[o + 1] = (i + 1 === distantLights.length) ? 1.0 : Math.min(1.0, acc);
      distantTable[o + 2] = pmf;
      distantTable[o + 3] = 0;
    }
  }

  // Extract Emissive Mesh Triangles + previous-frame vertex expansion
  const emPrims = [];
  const emCdfU32 = emCdfF32 ? new Uint32Array(emCdfF32.buffer, emCdfF32.byteOffset, emCdfF32.byteLength >>> 2) : null;
  const safeEmCount = (emCount > 0 && emCdfF32 && triGeomF32 && triAttrF32) ? (emCount | 0) : 0;
  const hasPrev = Boolean(prevGeomF32 && prevGeomF32.length >= worldTriCount * 12 && worldTriCount > 0);

  for (let i = 0; i < safeEmCount; i++) {
    const ti = emCdfU32[i * 4];
    if (ti >= worldTriCount) continue;
    const areaPdf = emCdfF32[i * 4 + 2];
    const area = triAttrF32[ti * 28 + 17];
    if (!(areaPdf > 0) || !(area > 0)) continue;
    const energy = Math.max(areaPdf * area, 1e-12);

    const gb = ti * 12;
    const p0x = triGeomF32[gb], p0y = triGeomF32[gb + 1], p0z = triGeomF32[gb + 2];
    const p1x = p0x + triGeomF32[gb + 4], p1y = p0y + triGeomF32[gb + 5], p1z = p0z + triGeomF32[gb + 6];
    const p2x = p0x + triGeomF32[gb + 8], p2y = p0y + triGeomF32[gb + 9], p2z = p0z + triGeomF32[gb + 10];
    let minX = Math.min(p0x, p1x, p2x), minY = Math.min(p0y, p1y, p2y), minZ = Math.min(p0z, p1z, p2z);
    let maxX = Math.max(p0x, p1x, p2x), maxY = Math.max(p0y, p1y, p2y), maxZ = Math.max(p0z, p1z, p2z);

    if (hasPrev) {
      const q0x = prevGeomF32[gb], q0y = prevGeomF32[gb + 1], q0z = prevGeomF32[gb + 2];
      const q1x = q0x + prevGeomF32[gb + 4], q1y = q0y + prevGeomF32[gb + 5], q1z = q0z + prevGeomF32[gb + 6];
      const q2x = q0x + prevGeomF32[gb + 8], q2y = q0y + prevGeomF32[gb + 9], q2z = q0z + prevGeomF32[gb + 10];
      minX = Math.min(minX, q0x, q1x, q2x); minY = Math.min(minY, q0y, q1y, q2y); minZ = Math.min(minZ, q0z, q1z, q2z);
      maxX = Math.max(maxX, q0x, q1x, q2x); maxY = Math.max(maxY, q0y, q1y, q2y); maxZ = Math.max(maxZ, q0z, q1z, q2z);
    }

    emPrims.push({
      entryIdx: emPrims.length,
      primIdx: ti,
      energy,
      bmin: [minX, minY, minZ],
      bmax: [maxX, maxY, maxZ],
      axis: [0, 1, 0],
      thetaO: PI,
      thetaE: PI,
    });
  }

  const emissiveTree = buildLightBvh(emPrims, maxDepth);
  const actualEmCount = emPrims.length;

  // Compute global texel layout
  const analyticNodesTexels = analyticTree.nodeCount * LIGHT_BVH_NODE_TEXELS;
  const analyticLeafTexels = analyticTree.leafEntryCount;
  const distantTexels = distantLights.length;
  const emissiveNodesTexels = emissiveTree.nodeCount * LIGHT_BVH_NODE_TEXELS;
  const emissiveLeafTexels = emissiveTree.leafEntryCount;
  const emissiveLookupTexels = actualEmCount;

  const analyticRootTexel = analyticTree.nodeCount > 0 ? LIGHT_BVH_HEADER_TEXELS : 0;
  const analyticLeafOffTexel = LIGHT_BVH_HEADER_TEXELS + analyticNodesTexels;
  const distantOffTexel = analyticLeafOffTexel + analyticLeafTexels;
  const emissiveRootTexel = emissiveTree.nodeCount > 0 ? (distantOffTexel + distantTexels) : 0;
  const emissiveLeafOffTexel = (distantOffTexel + distantTexels) + emissiveNodesTexels;
  const emissiveLookupOffTexel = actualEmCount > 0 ? (emissiveLeafOffTexel + emissiveLeafTexels) : 0;
  const totalTexels = Math.max(2, emissiveLeafOffTexel + emissiveLeafTexels + emissiveLookupTexels);

  const safeMaxDim = Math.max(2, maxTexDim | 0);
  const texW = Math.min(safeMaxDim, totalTexels);
  const texH = Math.ceil(totalTexels / texW);
  const texData = new Float32Array(texW * texH * 4);

  // Header texels 0 & 1
  texData.set([analyticRootTexel, localPrims.length, distantTexels > 0 ? distantOffTexel : 0, distantTexels], 0);
  texData.set([emissiveRootTexel, emissiveLookupOffTexel, distantTotalIrrad, analyticTree.totalEnergy], 4);

  // Helper to copy BVH nodes and bias multi-light leaf overflow offsets to global texel indices
  const copyBvhNodesWithLeafOffset = (nodeF32, nodeCount, dstTexelStart, leafGlobalOff) => {
    if (nodeCount <= 0) return;
    texData.set(nodeF32, dstTexelStart * 4);
    for (let i = 0; i < nodeCount; i++) {
      const fBase = (dstTexelStart + i * LIGHT_BVH_NODE_TEXELS) * 4;
      const leafCnt = texData[fBase + 13];
      if (leafCnt > 1) {
        // leafDataOffset stored in indices (each leaf entry is 1 texel = 4 floats)
        texData[fBase + 12] += leafGlobalOff;
      }
    }
  };

  if (analyticTree.nodeCount > 0) {
    copyBvhNodesWithLeafOffset(analyticTree.nodeF32, analyticTree.nodeCount, analyticRootTexel, analyticLeafOffTexel);
  }
  if (analyticLeafTexels > 0) {
    texData.set(analyticTree.leafEntriesF32, analyticLeafOffTexel * 4);
  }
  if (distantTexels > 0) {
    texData.set(distantTable, distantOffTexel * 4);
  }
  if (emissiveTree.nodeCount > 0) {
    copyBvhNodesWithLeafOffset(emissiveTree.nodeF32, emissiveTree.nodeCount, emissiveRootTexel, emissiveLeafOffTexel);
  }
  if (emissiveLeafTexels > 0) {
    texData.set(emissiveTree.leafEntriesF32, emissiveLeafOffTexel * 4);
  }

  // Emissive bit-trail lookup table + triIndices mapping
  const emTriIndices = new Uint32Array(actualEmCount);
  for (let i = 0; i < actualEmCount; i++) {
    const p = emPrims[i];
    const trail = emissiveTree.bitTrails[i] >>> 0;
    const relPmf = emissiveTree.leafRelPmfs[i];
    const o = (emissiveLookupOffTexel + i) * 4;
    texData[o] = trail & 0xFFFF;
    texData[o + 1] = (trail >>> 16) & 0xFFFF;
    texData[o + 2] = relPmf;
    texData[o + 3] = p.primIdx;
    emTriIndices[i] = p.primIdx;
  }

  return {
    texData,
    texW,
    texH,
    emCount: actualEmCount,
    emTriIndices,
    analyticLocalCount: localPrims.length,
    distantCount: distantLights.length,
    analyticNodeCount: analyticTree.nodeCount,
    emissiveNodeCount: emissiveTree.nodeCount,
    stats: {
      analyticLocalCount: localPrims.length,
      distantCount: distantLights.length,
      analyticNodeCount: analyticTree.nodeCount,
      analyticMaxDepth: analyticTree.maxDepth,
      emCount: actualEmCount,
      emissiveNodeCount: emissiveTree.nodeCount,
      emissiveMaxDepth: emissiveTree.maxDepth,
      totalTexels,
    },
  };
}

// ─── Exact CPU Reference Parity Helpers (mirrors WGSL Light BVH math) ───

function cosSubClampedCpu(cosA, sinA, cosB, sinB) {
  return cosA >= cosB ? 1.0 : (cosA * cosB + sinA * sinB);
}

function angleSubClampedCpu(cosA, sinA, cosB, sinB) {
  if (cosA >= cosB) return [1.0, 0.0];
  return [
    cosA * cosB + sinA * sinB,
    Math.max(sinA * cosB - cosA * sinB, 0.0),
  ];
}

export function evalLightNodeImportanceCpu(dataF32, nodeTexel, pt, n, hasSss = false) {
  const b = nodeTexel * 4;
  const energy = dataF32[b + 3];
  if (!(energy > 0)) return 0;

  const minX = dataF32[b], minY = dataF32[b + 1], minZ = dataF32[b + 2];
  const maxX = dataF32[b + 4], maxY = dataF32[b + 5], maxZ = dataF32[b + 6];
  const cosThetaO = dataF32[b + 7];
  const ax = dataF32[b + 8], ay = dataF32[b + 9], az = dataF32[b + 10];
  const cosThetaE = dataF32[b + 11];
  const sinThetaO = dataF32[b + 14];

  const cx = (minX + maxX) * 0.5, cy = (minY + maxY) * 0.5, cz = (minZ + maxZ) * 0.5;
  const hx = (maxX - minX) * 0.5, hy = (maxY - minY) * 0.5, hz = (maxZ - minZ) * 0.5;
  const bRad = Math.hypot(hx, hy, hz) + 1e-4;
  const tx = cx - pt[0], ty = cy - pt[1], tz = cz - pt[2];
  const dist = Math.hypot(tx, ty, tz);
  const dEff = Math.max(dist - bRad, Math.max(0.5 * bRad, 0.1));

  let fSurf = 1.0;
  let fEmit = 1.0;
  if (dist > bRad * 1.001) {
    const invD = 1 / dist;
    const dx = tx * invD, dy = ty * invD, dz = tz * invD;
    // Widen uncertainty cone by ~0.005 rad (5x 12-bit oct normal error) for strict unbiasedness
    const sinRaw = Math.max(0, Math.min(1, bRad * invD));
    const cosRaw = Math.sqrt(Math.max(0, 1 - sinRaw * sinRaw));
    const sinThetaU = Math.min(1, sinRaw + 0.005 * cosRaw);
    const cosThetaU = Math.sqrt(Math.max(0, 1 - sinThetaU * sinThetaU));

    if (!hasSss) {
      const cosThetaI = Math.max(-1, Math.min(1, dx * n[0] + dy * n[1] + dz * n[2]));
      const sinThetaI = Math.sqrt(Math.max(0, 1 - cosThetaI * cosThetaI));
      const cosPrime = cosSubClampedCpu(cosThetaI, sinThetaI, cosThetaU, sinThetaU);
      fSurf = Math.max(cosPrime, 0.0);
    }
    if (cosThetaE >= -0.999) {
      const cosTheta = Math.max(-1, Math.min(1, -(ax * dx + ay * dy + az * dz)));
      const sinTheta = Math.sqrt(Math.max(0, 1 - cosTheta * cosTheta));
      const [c1, s1] = angleSubClampedCpu(cosTheta, sinTheta, cosThetaO, sinThetaO);
      const cosPrime = cosSubClampedCpu(c1, s1, cosThetaU, sinThetaU);
      fEmit = cosPrime <= cosThetaE ? 0.0 : Math.max(cosPrime, 0.05);
    }
  }
  return (energy * fSurf * fEmit) / (dEff * dEff);
}

function lightBranchProbLeftCpu(impL, impR, eL, eR) {
  const impSum = impL + impR;
  if (impSum > 1e-20) return impL / impSum;
  const eSum = eL + eR;
  return eSum > 1e-20 ? (eL / eSum) : 0.5;
}

export function sampleLightBvhTreeCpu(dataF32, rootTexel, pt, n, hasSss, uIn) {
  if (!(rootTexel >= 1.5)) return { idx: 0, pmf: 1, valid: false };
  let nodeIdx = 0;
  let pmf = 1.0;
  let u = Math.max(0, Math.min(0.9999999, uIn));

  for (let step = 0; step < 32; step++) {
    const nt = rootTexel + nodeIdx * LIGHT_BVH_NODE_TEXELS;
    const b = nt * 4;
    const dataIdx = Math.round(dataF32[b + 12]);
    const leafCount = Math.round(dataF32[b + 13]);
    if (leafCount > 0) {
      if (leafCount === 1) {
        return { idx: dataIdx, pmf, valid: pmf > 0 };
      }
      for (let k = 0; k < leafCount; k++) {
        const lb = (dataIdx + k) * 4;
        if (u <= dataF32[lb + 1] || k + 1 === leafCount) {
          const finalPmf = pmf * dataF32[lb + 2];
          return { idx: Math.round(dataF32[lb]), pmf: finalPmf, valid: finalPmf > 0 };
        }
      }
      return { idx: 0, pmf: 1, valid: false };
    }

    const leftIdx = nodeIdx + 1;
    const rightIdx = dataIdx;
    const leftTexel = rootTexel + leftIdx * LIGHT_BVH_NODE_TEXELS;
    const rightTexel = rootTexel + rightIdx * LIGHT_BVH_NODE_TEXELS;
    const impL = evalLightNodeImportanceCpu(dataF32, leftTexel, pt, n, hasSss);
    const impR = evalLightNodeImportanceCpu(dataF32, rightTexel, pt, n, hasSss);
    const pLeft = lightBranchProbLeftCpu(impL, impR, dataF32[leftTexel * 4 + 3], dataF32[rightTexel * 4 + 3]);

    if (pLeft > 0 && (u < pLeft || pLeft >= 1.0)) {
      pmf *= pLeft;
      u = Math.max(0, Math.min(0.9999999, u / pLeft));
      nodeIdx = leftIdx;
    } else {
      const pRight = Math.max(1.0 - pLeft, 1e-20);
      pmf *= pRight;
      u = Math.max(0, Math.min(0.9999999, (u - pLeft) / pRight));
      nodeIdx = rightIdx;
    }
  }
  return { idx: 0, pmf: 1, valid: false };
}

export function sampleAnalyticLightBvhCpu(dataF32, pt, n, hasSss, uIn) {
  const analyticRoot = Math.round(dataF32[0]);
  const analyticLocalCount = Math.round(dataF32[1]);
  const distantOff = Math.round(dataF32[2]);
  const distantCount = Math.round(dataF32[3]);
  const distantTotalIrrad = dataF32[6];
  const hasLocal = analyticRoot >= 2 && analyticLocalCount > 0;
  const hasDistant = distantOff >= 2 && distantCount > 0 && distantTotalIrrad > 0;
  if (!hasLocal && !hasDistant) return { idx: 0, pmf: 1, valid: false };

  let u = Math.max(0, Math.min(0.9999999, uIn));
  let domainProb = 1.0;
  let pickDistant = !hasLocal;

  if (hasLocal && hasDistant) {
    const impLocal = evalLightNodeImportanceCpu(dataF32, analyticRoot, pt, n, hasSss);
    const impDistant = 4 * PI * distantTotalIrrad;
    const pDistant = impLocal > 0 ? Math.max(0.02, Math.min(0.98, impDistant / (impDistant + impLocal))) : 1.0;
    if (u < pDistant) {
      pickDistant = true;
      domainProb = pDistant;
      u = Math.max(0, Math.min(0.9999999, u / pDistant));
    } else {
      pickDistant = false;
      domainProb = Math.max(1.0 - pDistant, 1e-20);
      u = Math.max(0, Math.min(0.9999999, (u - pDistant) / domainProb));
    }
  }

  if (pickDistant) {
    for (let i = 0; i < distantCount; i++) {
      const b = (distantOff + i) * 4;
      if (u <= dataF32[b + 1] || i + 1 === distantCount) {
        return {
          idx: Math.round(dataF32[b]),
          pmf: domainProb * dataF32[b + 2],
          valid: domainProb * dataF32[b + 2] > 0,
        };
      }
    }
    return { idx: 0, pmf: 1, valid: false };
  }

  const res = sampleLightBvhTreeCpu(dataF32, analyticRoot, pt, n, hasSss, u);
  if (!res.valid) return res;
  return { idx: res.idx, pmf: res.pmf * domainProb, valid: true };
}

export function evalEmissiveLightBvhPdfCpu(dataF32, entryIdx, pt, n, hasSss, area) {
  const emissiveRootTexel = Math.round(dataF32[4]);
  const entryOffTexel = Math.round(dataF32[5]);
  if (!(emissiveRootTexel >= 1.5) || !(entryOffTexel >= 1.5)) return 0;

  const eb = (entryOffTexel + entryIdx) * 4;
  const trail = (Math.round(dataF32[eb]) & 0xFFFF) | ((Math.round(dataF32[eb + 1]) & 0xFFFF) << 16);
  const leafRelPmf = dataF32[eb + 2];
  let nodeIdx = 0;
  let pmf = 1.0;

  for (let depth = 0; depth < LIGHT_BVH_MAX_DEPTH; depth++) {
    const nt = emissiveRootTexel + nodeIdx * LIGHT_BVH_NODE_TEXELS;
    const b = nt * 4;
    const dataIdx = Math.round(dataF32[b + 12]);
    const leafCount = Math.round(dataF32[b + 13]);
    if (leafCount > 0) {
      return (pmf * leafRelPmf) / Math.max(area, 1e-9);
    }
    const leftIdx = nodeIdx + 1;
    const rightIdx = dataIdx;
    const leftTexel = emissiveRootTexel + leftIdx * LIGHT_BVH_NODE_TEXELS;
    const rightTexel = emissiveRootTexel + rightIdx * LIGHT_BVH_NODE_TEXELS;
    const impL = evalLightNodeImportanceCpu(dataF32, leftTexel, pt, n, hasSss);
    const impR = evalLightNodeImportanceCpu(dataF32, rightTexel, pt, n, hasSss);
    const pLeft = lightBranchProbLeftCpu(impL, impR, dataF32[leftTexel * 4 + 3], dataF32[rightTexel * 4 + 3]);
    const goRight = ((trail >>> depth) & 1) !== 0;
    if (goRight) {
      pmf *= Math.max(1.0 - pLeft, 0.0);
      nodeIdx = rightIdx;
    } else {
      pmf *= Math.max(pLeft, 0.0);
      nodeIdx = leftIdx;
    }
  }
  const leafNt = emissiveRootTexel + nodeIdx * LIGHT_BVH_NODE_TEXELS;
  if (Math.round(dataF32[leafNt * 4 + 13]) > 0) {
    return (pmf * leafRelPmf) / Math.max(area, 1e-9);
  }
  return 0;
}

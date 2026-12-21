import { trianglePairs } from './scene-triangle-pairs.js';
/**
 * @file scene-geometry-narrowphase.js
 * @description Pure-math narrowphase geometry primitives for Track 4.7 Scene Intelligence:
 * 15-axis OBB SAT, triangle world extraction (budgeted), vertical support hit checks,
 * 3D triangle-triangle piercing intersection, 6-ray solid-vs-cavity classifier,
 * and decoupled Sutherland-Hodgman 2D coplanar overlap detection.
 * Zero DOM dependencies, zero scene mutation.
 */

const EPS = 1e-9;

export function makeAbortError(signal, fallback = 'Scene intelligence cancelled.') {
  const reason = signal?.reason;
  const code = reason?.code === 'E_TIMEOUT' ? 'E_TIMEOUT' : 'E_CANCELLED';
  const err = new Error(reason?.message || fallback);
  err.code = code;
  return err;
}

export function assertNotAborted(signal) {
  if (signal?.aborted) throw makeAbortError(signal);
}

export function aabbsOverlap(a, b, margin = 0) {
  return (
    a.maxX + margin >= b.minX && a.minX - margin <= b.maxX &&
    a.maxY + margin >= b.minY && a.minY - margin <= b.maxY &&
    a.maxZ + margin >= b.minZ && a.minZ - margin <= b.maxZ
  );
}

export function aabbIntersectionBox(a, b, margin = 0) {
  const minX = Math.max(a.minX, b.minX) - margin;
  const minY = Math.max(a.minY, b.minY) - margin;
  const minZ = Math.max(a.minZ, b.minZ) - margin;
  const maxX = Math.min(a.maxX, b.maxX) + margin;
  const maxY = Math.min(a.maxY, b.maxY) + margin;
  const maxZ = Math.min(a.maxZ, b.maxZ) + margin;
  if (minX > maxX || minY > maxY || minZ > maxZ) return null;
  return { minX, minY, minZ, maxX, maxY, maxZ };
}

export function aabbVolume(b) {
  if (!b) return 0;
  return Math.max(0, b.maxX - b.minX) * Math.max(0, b.maxY - b.minY) * Math.max(0, b.maxZ - b.minZ);
}

function dot3(ax, ay, az, bx, by, bz) {
  return ax * bx + ay * by + az * bz;
}

/**
 * 15-axis OBB Separating Axis Theorem.
 * Returns { overlap: boolean, minPenetration: number }.
 * Positive margin expands boxes; negative margin shrinks boxes to ignore boundary touch.
 */
export function testOBBOverlap(a, b, margin = 0) {
  if (!a || !b) return { overlap: false, minPenetration: -Infinity };
  const tX = b.center[0] - a.center[0];
  const tY = b.center[1] - a.center[1];
  const tZ = b.center[2] - a.center[2];
  const axesA = a.axes;
  const axesB = b.axes;
  const hA = [
    Math.max(0, a.halfSize[0] + margin),
    Math.max(0, a.halfSize[1] + margin),
    Math.max(0, a.halfSize[2] + margin),
  ];
  const hB = [
    Math.max(0, b.halfSize[0] + margin),
    Math.max(0, b.halfSize[1] + margin),
    Math.max(0, b.halfSize[2] + margin),
  ];

  let minPen = Infinity;
  const testAxis = (ax, ay, az) => {
    const lenSq = ax * ax + ay * ay + az * az;
    if (lenSq < 1e-12) return true;
    const inv = 1 / Math.sqrt(lenSq);
    const nx = ax * inv;
    const ny = ay * inv;
    const nz = az * inv;
    const dist = Math.abs(dot3(tX, tY, tZ, nx, ny, nz));
    const rA =
      hA[0] * Math.abs(dot3(axesA[0][0], axesA[0][1], axesA[0][2], nx, ny, nz)) +
      hA[1] * Math.abs(dot3(axesA[1][0], axesA[1][1], axesA[1][2], nx, ny, nz)) +
      hA[2] * Math.abs(dot3(axesA[2][0], axesA[2][1], axesA[2][2], nx, ny, nz));
    const rB =
      hB[0] * Math.abs(dot3(axesB[0][0], axesB[0][1], axesB[0][2], nx, ny, nz)) +
      hB[1] * Math.abs(dot3(axesB[1][0], axesB[1][1], axesB[1][2], nx, ny, nz)) +
      hB[2] * Math.abs(dot3(axesB[2][0], axesB[2][1], axesB[2][2], nx, ny, nz));
    const pen = rA + rB - dist;
    if (pen < 0) return false;
    if (pen < minPen) minPen = pen;
    return true;
  };

  for (let i = 0; i < 3; i += 1) {
    if (!testAxis(axesA[i][0], axesA[i][1], axesA[i][2])) return { overlap: false, minPenetration: 0 };
    if (!testAxis(axesB[i][0], axesB[i][1], axesB[i][2])) return { overlap: false, minPenetration: 0 };
  }
  for (let i = 0; i < 3; i += 1) {
    const u = axesA[i];
    for (let j = 0; j < 3; j += 1) {
      const v = axesB[j];
      const cx = u[1] * v[2] - u[2] * v[1];
      const cy = u[2] * v[0] - u[0] * v[2];
      const cz = u[0] * v[1] - u[1] * v[0];
      if (!testAxis(cx, cy, cz)) return { overlap: false, minPenetration: 0 };
    }
  }
  return { overlap: true, minPenetration: Number.isFinite(minPen) ? minPen : 0 };
}

function readAttrXYZ(pos, idx, out, offset) {
  if (typeof pos.getX === 'function') {
    out[offset] = pos.getX(idx);
    out[offset + 1] = pos.getY(idx);
    out[offset + 2] = pos.getZ(idx);
    return;
  }
  const stride = pos.itemSize || 3;
  const arr = pos.array;
  const base = idx * stride;
  out[offset] = arr[base];
  out[offset + 1] = arr[base + 1];
  out[offset + 2] = arr[base + 2];
}

function transformPt(m, x, y, z, out, o) {
  out[o] = m[0] * x + m[4] * y + m[8] * z + m[12];
  out[o + 1] = m[1] * x + m[5] * y + m[9] * z + m[13];
  out[o + 2] = m[2] * x + m[6] * y + m[10] * z + m[14];
}

/**
 * Extracts world-space triangles overlapping `clipBox` (optional), bounded by `budget.maxTriangleEvaluations`.
 * Returns { tris: Float64Array (9 per tri), count, totalTris, hasGeometry, truncated }.
 */
export function extractWorldTriangles(entry, clipBox = null, budget = null, signal = null) {
  const obj = entry?.rawObject;
  const geom = obj?.geometry;
  const pos = geom?.attributes?.position;
  if (!pos || !(pos.count >= 3) || (!pos.array && typeof pos.getX !== 'function')) {
    return { tris: new Float64Array(0), count: 0, totalTris: 0, hasGeometry: false, truncated: false };
  }
  if (obj.isInstancedMesh && obj.count > 0) {
    return { tris: new Float64Array(0), count: 0, totalTris: 0, hasGeometry: true, truncated: true, reason: 'INSTANCED_NARROWPHASE_DEFERRED' };
  }
  const m = entry.worldMatrix;
  const index = geom.index;
  const totalTris = index ? Math.floor(index.count / 3) : Math.floor(pos.count / 3);
  if (totalTris <= 0) {
    return { tris: new Float64Array(0), count: 0, totalTris: 0, hasGeometry: false, truncated: false };
  }
  const maxRem = budget
    ? Math.max(0, budget.maxTriangleEvaluations - budget.triangleEvaluations)
    : totalTris;
  if (budget && maxRem <= 0) {
    return { tris: new Float64Array(0), count: 0, totalTris, hasGeometry: true, truncated: true, reason: 'MAX_TRIANGLE_EVALUATIONS' };
  }
  const limit = Math.min(totalTris, maxRem);
  const truncated = limit < totalTris;
  const tmp = new Float64Array(9);
  const v = new Float64Array(9);
  const kept = [];
  const rawIdx = index?.array || null;

  for (let t = 0; t < limit; t += 1) {
    if ((t & 255) === 0 && signal) assertNotAborted(signal);
    const i0 = rawIdx ? rawIdx[t * 3] : (index ? index.getX(t * 3) : t * 3);
    const i1 = rawIdx ? rawIdx[t * 3 + 1] : (index ? index.getX(t * 3 + 1) : t * 3 + 1);
    const i2 = rawIdx ? rawIdx[t * 3 + 2] : (index ? index.getX(t * 3 + 2) : t * 3 + 2);
    readAttrXYZ(pos, i0, tmp, 0);
    readAttrXYZ(pos, i1, tmp, 3);
    readAttrXYZ(pos, i2, tmp, 6);
    transformPt(m, tmp[0], tmp[1], tmp[2], v, 0);
    transformPt(m, tmp[3], tmp[4], tmp[5], v, 3);
    transformPt(m, tmp[6], tmp[7], tmp[8], v, 6);

    if (clipBox) {
      const tMinX = Math.min(v[0], v[3], v[6]);
      const tMaxX = Math.max(v[0], v[3], v[6]);
      const tMinY = Math.min(v[1], v[4], v[7]);
      const tMaxY = Math.max(v[1], v[4], v[7]);
      const tMinZ = Math.min(v[2], v[5], v[8]);
      const tMaxZ = Math.max(v[2], v[5], v[8]);
      if (
        tMaxX < clipBox.minX || tMinX > clipBox.maxX ||
        tMaxY < clipBox.minY || tMinY > clipBox.maxY ||
        tMaxZ < clipBox.minZ || tMinZ > clipBox.maxZ
      ) continue;
    }
    for (let k = 0; k < 9; k += 1) kept.push(v[k]);
  }
  if (budget) budget.triangleEvaluations += limit;
  return {
    tris: Float64Array.from(kept),
    count: kept.length / 9,
    totalTris,
    hasGeometry: true,
    truncated,
    reason: truncated ? 'MAX_TRIANGLE_EVALUATIONS' : null,
  };
}

/**
 * Möller-Trumbore ray-triangle intersection returning { t, nx, ny, nz } or null.
 * Does NOT cull backfaces so 6-ray solid-vs-cavity can inspect winding orientation.
 */
export function rayHitTriangle(ox, oy, oz, dx, dy, dz, tris, o) {
  const ax = tris[o], ay = tris[o + 1], az = tris[o + 2];
  const e1x = tris[o + 3] - ax, e1y = tris[o + 4] - ay, e1z = tris[o + 5] - az;
  const e2x = tris[o + 6] - ax, e2y = tris[o + 7] - ay, e2z = tris[o + 8] - az;
  const px = dy * e2z - dz * e2y;
  const py = dz * e2x - dx * e2z;
  const pz = dx * e2y - dy * e2x;
  const det = e1x * px + e1y * py + e1z * pz;
  if (Math.abs(det) < EPS) return null;
  const invDet = 1 / det;
  const tx = ox - ax, ty = oy - ay, tz = oz - az;
  const u = (tx * px + ty * py + tz * pz) * invDet;
  if (u < -1e-6 || u > 1 + 1e-6) return null;
  const qx = ty * e1z - tz * e1y;
  const qy = tz * e1x - tx * e1z;
  const qz = tx * e1y - ty * e1x;
  const v = (dx * qx + dy * qy + dz * qz) * invDet;
  if (v < -1e-6 || u + v > 1 + 1e-6) return null;
  const t = (e2x * qx + e2y * qy + e2z * qz) * invDet;
  if (t < 0) return null;
  const nx = e1y * e2z - e1z * e2y;
  const ny = e1z * e2x - e1x * e2z;
  const nz = e1x * e2y - e1y * e2x;
  const nLen = Math.hypot(nx, ny, nz);
  if (nLen < EPS) return null;
  return { t, nx: nx / nLen, ny: ny / nLen, nz: nz / nLen };
}

/**
 * Tests vertical XZ point `(px, pz)` against world triangle `o` and returns hit `y`, or `null`.
 */
export function verticalTriangleHitY(px, pz, tris, o) {
  const ax = tris[o], az = tris[o + 2];
  const bx = tris[o + 3], bz = tris[o + 5];
  const cx = tris[o + 6], cz = tris[o + 8];
  const v0x = cx - ax, v0z = cz - az;
  const v1x = bx - ax, v1z = bz - az;
  const v2x = px - ax, v2z = pz - az;
  const denom = v0x * v1z - v1x * v0z;
  if (Math.abs(denom) < EPS) return null;
  const inv = 1 / denom;
  const u = (v2x * v1z - v1x * v2z) * inv;
  const v = (v0x * v2z - v2x * v0z) * inv;
  if (u < -1e-5 || v < -1e-5 || u + v > 1 + 1e-5) return null;
  const ay = tris[o + 1];
  const by = tris[o + 4];
  const cy = tris[o + 7];
  return ay + u * (cy - ay) + v * (by - ay);
}

/**
 * Tests whether segment P->Q strictly pierces triangle `o` (excluding endpoint touches within `eps`).
 */
function distPointToSegSq(px, py, pz, ax, ay, az, bx, by, bz) {
  const abx = bx - ax, aby = by - ay, abz = bz - az;
  const lenSq = abx * abx + aby * aby + abz * abz;
  let t = lenSq > EPS ? ((px - ax) * abx + (py - ay) * aby + (pz - az) * abz) / lenSq : 0;
  t = Math.max(0, Math.min(1, t));
  const dx = px - (ax + t * abx), dy = py - (ay + t * aby), dz = pz - (az + t * abz);
  return dx * dx + dy * dy + dz * dz;
}

function segmentPiercesTriangle(px, py, pz, qx, qy, qz, tris, o, eps) {
  const n = triNormal(tris, o);
  if (!n) return false;
  const ax = tris[o], ay = tris[o + 1], az = tris[o + 2];
  const dP = dot3(px - ax, py - ay, pz - az, n[0], n[1], n[2]);
  const dQ = dot3(qx - ax, qy - ay, qz - az, n[0], n[1], n[2]);
  // Require strict crossing of the triangle plane by > eps on BOTH sides.
  if (!((dP > eps && dQ < -eps) || (dP < -eps && dQ > eps))) return false;
  const dx = qx - px, dy = qy - py, dz = qz - pz;
  const len = Math.hypot(dx, dy, dz);
  if (len <= eps * 2) return false;
  const hit = rayHitTriangle(px, py, pz, dx / len, dy / len, dz / len, tris, o);
  if (!hit || hit.t <= eps || hit.t >= len - eps) return false;
  // Exclude resting/coplanar boundary edge grazes (e.g. floor diagonal grazing sofa bottom edge).
  const hx = px + (dx / len) * hit.t;
  const hy = py + (dy / len) * hit.t;
  const hz = pz + (dz / len) * hit.t;
  const epsSq = eps * eps;
  const bx = tris[o + 3], by = tris[o + 4], bz = tris[o + 5];
  const cx = tris[o + 6], cy = tris[o + 7], cz = tris[o + 8];
  if (
    distPointToSegSq(hx, hy, hz, ax, ay, az, bx, by, bz) <= epsSq ||
    distPointToSegSq(hx, hy, hz, bx, by, bz, cx, cy, cz) <= epsSq ||
    distPointToSegSq(hx, hy, hz, cx, cy, cz, ax, ay, az) <= epsSq
  ) return false;
  return true;
}

export function* trianglesPierceEachOther(trisA, countA, trisB, countB, eps, budget) {
  return yield* trianglePairs(trisA,countA,trisB,countB,0,budget,(a,b) => {
    return (
        segmentPiercesTriangle(trisA[a], trisA[a + 1], trisA[a + 2], trisA[a + 3], trisA[a + 4], trisA[a + 5], trisB, b, eps) ||
        segmentPiercesTriangle(trisA[a + 3], trisA[a + 4], trisA[a + 5], trisA[a + 6], trisA[a + 7], trisA[a + 8], trisB, b, eps) ||
        segmentPiercesTriangle(trisA[a + 6], trisA[a + 7], trisA[a + 8], trisA[a], trisA[a + 1], trisA[a + 2], trisB, b, eps) ||
        segmentPiercesTriangle(trisB[b], trisB[b + 1], trisB[b + 2], trisB[b + 3], trisB[b + 4], trisB[b + 5], trisA, a, eps) ||
        segmentPiercesTriangle(trisB[b + 3], trisB[b + 4], trisB[b + 5], trisB[b + 6], trisB[b + 7], trisB[b + 8], trisA, a, eps) ||
        segmentPiercesTriangle(trisB[b + 6], trisB[b + 7], trisB[b + 8], trisB[b], trisB[b + 1], trisB[b + 2], trisA, a, eps)
    );
  });
}

const AXIS_DIRS = Object.freeze([
  [1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1],
]);

/**
 * Distinguishes whether point `pt` lies inside a closed outward-winding solid box/mesh
 * vs inside a hollow room cavity (thickened walls or inward-facing room shell).
 */
export function classifyInteriorPoint(pt, shellTris, shellCount) {
  let solidVotes = 0;
  let cavityVotes = 0;
  let openRays = 0;
  let hitRays = 0;
  for (const [dx, dy, dz] of AXIS_DIRS) {
    let closest = null;
    const hitDistances = [];
    for (let i = 0; i < shellCount; i += 1) {
      const hit = rayHitTriangle(pt[0], pt[1], pt[2], dx, dy, dz, shellTris, i * 9);
      if (!hit || hit.t <= 1e-5) continue;
      hitDistances.push(hit.t);
      if (!closest || hit.t < closest.t) closest = hit;
    }
    if (!closest) {
      openRays += 1;
      continue;
    }
    hitRays += 1;
    const align = dot3(dx, dy, dz, closest.nx, closest.ny, closest.nz);
    hitDistances.sort((a,b)=>a-b);
    let n = 0, prev = -Infinity;
    for (const t of hitDistances) if (t-prev >= 1e-4) { n++; prev=t; }
    if (align < -0.05) cavityVotes += 1;
    else if (align > 0.05 && (n % 2 === 1)) solidVotes += 1;
  }
  if (solidVotes >= 4 && cavityVotes === 0 && openRays === 0) return 'solid';
  if (cavityVotes >= 3 && solidVotes === 0) return 'cavity';
  if (hitRays > 0 && cavityVotes >= 1 && openRays > 0 && solidVotes === 0) return 'cavity';
  return 'uncertain';
}

function triNormal(tris, o) {
  const e1x = tris[o + 3] - tris[o], e1y = tris[o + 4] - tris[o + 1], e1z = tris[o + 5] - tris[o + 2];
  const e2x = tris[o + 6] - tris[o], e2y = tris[o + 7] - tris[o + 1], e2z = tris[o + 8] - tris[o + 2];
  const nx = e1y * e2z - e1z * e2y;
  const ny = e1z * e2x - e1x * e2z;
  const nz = e1x * e2y - e1y * e2x;
  const len = Math.hypot(nx, ny, nz);
  if (len < EPS) return null;
  return [nx / len, ny / len, nz / len];
}

function clipPolygonAgainstEdge(poly, ax, ay, bx, by) {
  if (poly.length === 0) return poly;
  const ex = bx - ax, ey = by - ay;
  const inside = (p) => ex * (p[1] - ay) - ey * (p[0] - ax) >= -1e-9;
  const intersect = (p, q) => {
    const dx = q[0] - p[0], dy = q[1] - p[1];
    const denom = ex * dy - ey * dx;
    if (Math.abs(denom) < 1e-12) return q;
    const t = (ex * (ay - p[1]) - ey * (ax - p[0])) / denom;
    return [p[0] + t * dx, p[1] + t * dy];
  };
  const out = [];
  let prev = poly[poly.length - 1];
  let prevIn = inside(prev);
  for (const cur of poly) {
    const curIn = inside(cur);
    if (curIn) {
      if (!prevIn) out.push(intersect(prev, cur));
      out.push(cur);
    } else if (prevIn) {
      out.push(intersect(prev, cur));
    }
    prev = cur;
    prevIn = curIn;
  }
  return out;
}

function polygonArea2D(poly) {
  let sum = 0;
  for (let i = 0; i < poly.length; i += 1) {
    const p = poly[i];
    const q = poly[(i + 1) % poly.length];
    sum += p[0] * q[1] - q[0] * p[1];
  }
  return Math.abs(sum) * 0.5;
}

function triangleOverlapAreaOnPlane(trisA, a, trisB, b, nA) {
  const ox = trisA[a], oy = trisA[a + 1], oz = trisA[a + 2];
  let ux = trisA[a + 3] - ox, uy = trisA[a + 4] - oy, uz = trisA[a + 5] - oz;
  const uLen = Math.hypot(ux, uy, uz);
  if (uLen < EPS) return 0;
  ux /= uLen; uy /= uLen; uz /= uLen;
  const vx = nA[1] * uz - nA[2] * uy;
  const vy = nA[2] * ux - nA[0] * uz;
  const vz = nA[0] * uy - nA[1] * ux;
  const proj = (x, y, z) => [
    (x - ox) * ux + (y - oy) * uy + (z - oz) * uz,
    (x - ox) * vx + (y - oy) * vy + (z - oz) * vz,
  ];
  let polyA = [proj(trisA[a], trisA[a + 1], trisA[a + 2]), proj(trisA[a + 3], trisA[a + 4], trisA[a + 5]), proj(trisA[a + 6], trisA[a + 7], trisA[a + 8])];
  const signedA = (polyA[1][0] - polyA[0][0]) * (polyA[2][1] - polyA[0][1]) - (polyA[2][0] - polyA[0][0]) * (polyA[1][1] - polyA[0][1]);
  if (signedA < 0) polyA = [polyA[0], polyA[2], polyA[1]];
  let subject = [proj(trisB[b], trisB[b + 1], trisB[b + 2]), proj(trisB[b + 3], trisB[b + 4], trisB[b + 5]), proj(trisB[b + 6], trisB[b + 7], trisB[b + 8])];
  for (let i = 0; i < 3; i += 1) {
    const p = polyA[i];
    const q = polyA[(i + 1) % 3];
    subject = clipPolygonAgainstEdge(subject, p[0], p[1], q[0], q[1]);
    if (subject.length < 3) return 0;
  }
  return polygonArea2D(subject);
}

/**
 * Decoupled coplanar / near-coplanar Z-fighting detector.
 * Works on zero-thickness separated planes (e.g. 1.5 mm apart with disjoint 3D AABBs).
 */
export function* detectCoplanarOverlap(trisA, countA, trisB, countB, coplanarTol, minArea, budget) {
  let overlapArea = 0;
  let minSep = Infinity;
  const complete = yield* trianglePairs(trisA,countA,trisB,countB,coplanarTol,budget,(a,b) => {
      const nA = triNormal(trisA,a);
      if (!nA) return false;
      const nB = triNormal(trisB, b);
      if (!nB) return false;
      if (Math.abs(dot3(nA[0], nA[1], nA[2], nB[0], nB[1], nB[2])) < 0.995) return false;
      const d0 = Math.abs(dot3(trisB[b] - trisA[a], trisB[b + 1] - trisA[a + 1], trisB[b + 2] - trisA[a + 2], nA[0], nA[1], nA[2]));
      const d1 = Math.abs(dot3(trisB[b + 3] - trisA[a], trisB[b + 4] - trisA[a + 1], trisB[b + 5] - trisA[a + 2], nA[0], nA[1], nA[2]));
      const d2 = Math.abs(dot3(trisB[b + 6] - trisA[a], trisB[b + 7] - trisA[a + 1], trisB[b + 8] - trisA[a + 2], nA[0], nA[1], nA[2]));
      const maxD = Math.max(d0, d1, d2);
      if (maxD > coplanarTol) return false;
      const area = triangleOverlapAreaOnPlane(trisA, a, trisB, b, nA);
      if (area > 1e-6) {
        overlapArea += area;
        const avgSep = (d0 + d1 + d2) / 3;
        if (avgSep < minSep) minSep = avgSep;
      }
  });
  if (complete === null) return {hit:false, truncated:true};
  if (overlapArea >= minArea) {
    return { hit: true, overlapAreaSqM: Math.round(overlapArea * 10000) / 10000, separationMeters: Math.round(minSep * 100000) / 100000 };
  }
  return { hit: false, overlapAreaSqM: 0, separationMeters: null };
}

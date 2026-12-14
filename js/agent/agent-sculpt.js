import * as THREE from 'three';
import { AgentError, assertArg } from './agent-core.js';
import { ensureBVH } from '../core/bvh-accelerator.js';
import {
  initMeshKernel,
  isMeshKernelReady,
  sculptStrokeBatchInWasm,
  subdivideMesh,
  voxelRemeshInWasm
} from '../core/mesh-kernel-bridge.js';
import { SculptCommand, SculptRemeshCommand, SCULPT_BRUSHES } from '../core/sculpt-mode.js';
import { shrinkwrapMesh } from '../core/geometry/pro-modifiers.js';
import { subdivideCatmullClark } from '../core/geometry/catmull-clark.js';
import { ensureVertexColorAttribute, computeDirtyVertexColors } from '../core/paint-mode.js';

function sminPoly(a, b, k) {
  if (k <= 1e-6) return Math.min(a, b);
  const h = Math.max(k - Math.abs(a - b), 0.0) / k;
  return Math.min(a, b) - h * h * k * 0.25;
}

function smoothstep(edge0, edge1, x) {
  const t = Math.max(0, Math.min(1, (x - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
}

function srgbToLinear(c01) {
  return c01 <= 0.04045 ? c01 / 12.92 : Math.pow((c01 + 0.055) / 1.055, 2.4);
}

function parseColorRgb01(val) {
  if (Array.isArray(val) && val.length >= 3) {
    return [
      Math.max(0, Math.min(1, Number(val[0]) || 0)),
      Math.max(0, Math.min(1, Number(val[1]) || 0)),
      Math.max(0, Math.min(1, Number(val[2]) || 0))
    ];
  }
  const c = new THREE.Color(typeof val === 'string' ? val : '#ffffff');
  return [c.r, c.g, c.b];
}

function buildVertexNeighbors(vertCount, indices) {
  const neighbors = Array.from({ length: vertCount }, () => []);
  const seen = new Set();
  const useBigInt = vertCount >= 65536;
  const add = (u, v) => {
    if (u === v) return;
    const lo = u < v ? u : v;
    const hi = u < v ? v : u;
    const key = useBigInt ? ((BigInt(lo) << 24n) | BigInt(hi)) : (lo * 1048576 + hi);
    if (seen.has(key)) return;
    seen.add(key);
    neighbors[u].push(v);
    neighbors[v].push(u);
  };
  if (indices) {
    for (let t = 0; t < indices.length; t += 3) {
      add(indices[t], indices[t + 1]);
      add(indices[t + 1], indices[t + 2]);
      add(indices[t + 2], indices[t]);
    }
  } else {
    for (let t = 0; t + 2 < vertCount; t += 3) {
      add(t, t + 1);
      add(t + 1, t + 2);
      add(t + 2, t);
    }
  }
  return neighbors;
}

function taubinSmoothIndexed(positions, indices, iterations = 3, lambda = 0.45, mu = -0.47, weights = null, vertexSubset = null) {
  const vertCount = (positions.length / 3) | 0;
  if (vertCount === 0 || !indices || indices.length < 3 || iterations <= 0) return;

  const neighbors = buildVertexNeighbors(vertCount, indices);
  const tmp = new Float32Array(positions.length);
  const activeVerts = vertexSubset || null;

  const step = (factor) => {
    tmp.set(positions);
    const count = activeVerts ? activeVerts.length : vertCount;
    for (let idx = 0; idx < count; idx++) {
      const i = activeVerts ? activeVerts[idx] : idx;
      const w = weights ? weights[i] : 1.0;
      if (w <= 1e-5) continue;
      const nbrs = neighbors[i];
      if (!nbrs.length) continue;
      let sx = 0, sy = 0, sz = 0;
      for (let k = 0; k < nbrs.length; k++) {
        const j = nbrs[k] * 3;
        sx += tmp[j];
        sy += tmp[j + 1];
        sz += tmp[j + 2];
      }
      const inv = 1.0 / nbrs.length;
      const f = factor * w;
      const i3 = i * 3;
      positions[i3] = tmp[i3] + f * (sx * inv - tmp[i3]);
      positions[i3 + 1] = tmp[i3 + 1] + f * (sy * inv - tmp[i3 + 1]);
      positions[i3 + 2] = tmp[i3 + 2] + f * (sz * inv - tmp[i3 + 2]);
    }
  };

  for (let it = 0; it < iterations; it++) {
    step(lambda);
    step(mu);
  }
}

/**
 * Remove disconnected floating micro-islands from an indexed/non-indexed BufferGeometry.
 */
export function removeMeshIslands(geometry, options = {}) {
  const posAttr = geometry?.attributes?.position;
  if (!posAttr || posAttr.count < 3) {
    return { geometry, componentsFound: 0, keptComponents: 0, islandsRemoved: 0, beforeVerts: 0, afterVerts: 0 };
  }

  const keepTopN = options.keepTopN != null ? Math.max(1, Math.round(Number(options.keepTopN))) : Infinity;
  const minVerts = Math.max(1, Math.round(Number(options.minVerts ?? 16)));
  const vertCount = posAttr.count;
  const idxAttr = geometry.index;
  const triIndices = idxAttr ? idxAttr.array : null;
  const triCount = triIndices ? Math.floor(triIndices.length / 3) : Math.floor(vertCount / 3);
  if (triCount === 0) {
    return { geometry, componentsFound: 0, keptComponents: 0, islandsRemoved: 0, beforeVerts: vertCount, afterVerts: vertCount };
  }

  const parent = new Int32Array(vertCount);
  const rank = new Uint8Array(vertCount);
  for (let i = 0; i < vertCount; i++) parent[i] = i;

  const find = (x) => {
    let r = x;
    while (parent[r] !== r) r = parent[r];
    let cur = x;
    while (cur !== r) {
      const nxt = parent[cur];
      parent[cur] = r;
      cur = nxt;
    }
    return r;
  };
  const unite = (a, b) => {
    const ra = find(a);
    const rb = find(b);
    if (ra === rb) return;
    if (rank[ra] < rank[rb]) parent[ra] = rb;
    else if (rank[ra] > rank[rb]) parent[rb] = ra;
    else { parent[rb] = ra; rank[ra]++; }
  };

  for (let t = 0; t < triCount; t++) {
    const a = triIndices ? triIndices[t * 3] : t * 3;
    const b = triIndices ? triIndices[t * 3 + 1] : t * 3 + 1;
    const c = triIndices ? triIndices[t * 3 + 2] : t * 3 + 2;
    unite(a, b);
    unite(b, c);
  }

  const compCounts = new Map();
  for (let i = 0; i < vertCount; i++) {
    const r = find(i);
    compCounts.set(r, (compCounts.get(r) || 0) + 1);
  }
  // Only count components that own at least one triangle
  const triOwnedRoots = new Set();
  for (let t = 0; t < triCount; t++) {
    const a = triIndices ? triIndices[t * 3] : t * 3;
    triOwnedRoots.add(find(a));
  }

  const sortedComps = Array.from(triOwnedRoots)
    .map((root) => ({ root, verts: compCounts.get(root) || 0 }))
    .sort((x, y) => y.verts - x.verts);

  const componentsFound = sortedComps.length;
  if (componentsFound <= 1 && (keepTopN >= 1)) {
    return {
      geometry,
      componentsFound,
      keptComponents: componentsFound,
      islandsRemoved: 0,
      beforeVerts: vertCount,
      afterVerts: vertCount
    };
  }

  const keepRoots = new Set();
  for (let i = 0; i < sortedComps.length; i++) {
    if (i === 0) {
      keepRoots.add(sortedComps[i].root);
    } else if (keepRoots.size < keepTopN && sortedComps[i].verts >= minVerts) {
      keepRoots.add(sortedComps[i].root);
    }
  }

  const islandsRemoved = componentsFound - keepRoots.size;
  if (islandsRemoved <= 0) {
    return {
      geometry,
      componentsFound,
      keptComponents: keepRoots.size,
      islandsRemoved: 0,
      beforeVerts: vertCount,
      afterVerts: vertCount
    };
  }

  const oldToNew = new Int32Array(vertCount);
  oldToNew.fill(-1);
  const newIndices = [];

  let nextVert = 0;
  for (let t = 0; t < triCount; t++) {
    const ia = triIndices ? triIndices[t * 3] : t * 3;
    const ib = triIndices ? triIndices[t * 3 + 1] : t * 3 + 1;
    const ic = triIndices ? triIndices[t * 3 + 2] : t * 3 + 2;
    if (!keepRoots.has(find(ia))) continue;
    const remap = (oldIdx) => {
      let nv = oldToNew[oldIdx];
      if (nv < 0) {
        nv = nextVert++;
        oldToNew[oldIdx] = nv;
      }
      return nv;
    };
    newIndices.push(remap(ia), remap(ib), remap(ic));
  }

  const outGeom = new THREE.BufferGeometry();
  const copyAttr = (name, itemSize) => {
    const attr = geometry.attributes[name];
    if (!attr) return;
    const src = attr.array;
    const dst = new Float32Array(nextVert * itemSize);
    for (let i = 0; i < vertCount; i++) {
      const nv = oldToNew[i];
      if (nv < 0) continue;
      for (let c = 0; c < itemSize; c++) {
        dst[nv * itemSize + c] = src[i * itemSize + c];
      }
    }
    outGeom.setAttribute(name, new THREE.BufferAttribute(dst, itemSize));
  };

  copyAttr('position', 3);
  copyAttr('normal', 3);
  copyAttr('color', geometry.attributes.color?.itemSize || 3);
  copyAttr('uv', 2);

  const idxOut = nextVert > 65535 ? new Uint32Array(newIndices) : new Uint16Array(newIndices);
  outGeom.setIndex(new THREE.BufferAttribute(idxOut, 1));
  if (!outGeom.attributes.normal) outGeom.computeVertexNormals();
  outGeom.computeBoundingBox();
  outGeom.computeBoundingSphere();

  return {
    geometry: outGeom,
    componentsFound,
    keptComponents: keepRoots.size,
    islandsRemoved,
    beforeVerts: vertCount,
    afterVerts: nextVert
  };
}

/**
 * Deterministic pure-JS mesh topology, symmetry, normal, and edge-stretch diagnostic analyzer.
 */
export function diagnoseGeometry(geometry) {
  const posAttr = geometry?.attributes?.position;
  if (!posAttr || posAttr.count === 0) {
    return {
      verts: 0,
      tris: 0,
      bounds: { min: [0, 0, 0], max: [0, 0, 0], size: [0, 0, 0], center: [0, 0, 0] },
      connectedComponents: { total: 0, largestVerts: 0, largestSharePct: 0, floatingIslands: [] },
      openBoundaryEdges: 0,
      nonManifoldEdges: 0,
      degenerateTris: 0,
      invertedNormalRatio: 0,
      edgeLengthStats: { min: 0, median: 0, p95: 0, max: 0, stretchRatio: 1 },
      symmetryScoreX: 100,
      warnings: ['Geometry has zero vertices.']
    };
  }

  const pos = posAttr.array;
  const nrmAttr = geometry.attributes.normal;
  const nrm = nrmAttr ? nrmAttr.array : null;
  const vertCount = posAttr.count;
  const idx = geometry.index ? geometry.index.array : null;
  const triCount = idx ? Math.floor(idx.length / 3) : Math.floor(vertCount / 3);

  let minX = Infinity, minY = Infinity, minZ = Infinity;
  let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
  for (let i = 0; i < vertCount; i++) {
    const x = pos[i * 3], y = pos[i * 3 + 1], z = pos[i * 3 + 2];
    if (x < minX) minX = x; if (y < minY) minY = y; if (z < minZ) minZ = z;
    if (x > maxX) maxX = x; if (y > maxY) maxY = y; if (z > maxZ) maxZ = z;
  }
  const sizeX = Math.max(0, maxX - minX);
  const sizeY = Math.max(0, maxY - minY);
  const sizeZ = Math.max(0, maxZ - minZ);
  const centerX = 0.5 * (minX + maxX);
  const centerY = 0.5 * (minY + maxY);
  const centerZ = 0.5 * (minZ + maxZ);
  const boundRadius = Math.max(1e-4, 0.5 * Math.hypot(sizeX, sizeY, sizeZ));

  // Connected components + edge topology + degenerate tris + face normal accumulation
  const parent = new Int32Array(vertCount);
  const rank = new Uint8Array(vertCount);
  for (let i = 0; i < vertCount; i++) parent[i] = i;
  const find = (x) => {
    let r = x;
    while (parent[r] !== r) r = parent[r];
    let cur = x;
    while (cur !== r) {
      const nxt = parent[cur];
      parent[cur] = r;
      cur = nxt;
    }
    return r;
  };
  const unite = (a, b) => {
    const ra = find(a), rb = find(b);
    if (ra === rb) return;
    if (rank[ra] < rank[rb]) parent[ra] = rb;
    else if (rank[ra] > rank[rb]) parent[rb] = ra;
    else { parent[rb] = ra; rank[ra]++; }
  };

  const edgeCounts = new Map();
  const edgeLens = [];
  const useBigInt = vertCount >= 65536;
  const addEdge = (u, v) => {
    if (u === v) return;
    const lo = u < v ? u : v;
    const hi = u < v ? v : u;
    const key = useBigInt ? ((BigInt(lo) << 24n) | BigInt(hi)) : (lo * 1048576 + hi);
    const prev = edgeCounts.get(key) || 0;
    if (prev === 0) {
      const dx = pos[v * 3] - pos[u * 3];
      const dy = pos[v * 3 + 1] - pos[u * 3 + 1];
      const dz = pos[v * 3 + 2] - pos[u * 3 + 2];
      edgeLens.push(Math.hypot(dx, dy, dz));
    }
    edgeCounts.set(key, prev + 1);
  };

  const faceNormalAccum = nrm ? new Float32Array(vertCount * 3) : null;
  let degenerateTris = 0;

  for (let t = 0; t < triCount; t++) {
    const a = idx ? idx[t * 3] : t * 3;
    const b = idx ? idx[t * 3 + 1] : t * 3 + 1;
    const c = idx ? idx[t * 3 + 2] : t * 3 + 2;
    unite(a, b);
    unite(b, c);
    addEdge(a, b);
    addEdge(b, c);
    addEdge(c, a);

    const ax = pos[a * 3], ay = pos[a * 3 + 1], az = pos[a * 3 + 2];
    const e1x = pos[b * 3] - ax, e1y = pos[b * 3 + 1] - ay, e1z = pos[b * 3 + 2] - az;
    const e2x = pos[c * 3] - ax, e2y = pos[c * 3 + 1] - ay, e2z = pos[c * 3 + 2] - az;
    const fnx = e1y * e2z - e1z * e2y;
    const fny = e1z * e2x - e1x * e2z;
    const fnz = e1x * e2y - e1y * e2x;
    const area2 = Math.hypot(fnx, fny, fnz);
    if (area2 < 1e-10) degenerateTris++;

    if (faceNormalAccum) {
      for (const vi of [a, b, c]) {
        faceNormalAccum[vi * 3] += fnx;
        faceNormalAccum[vi * 3 + 1] += fny;
        faceNormalAccum[vi * 3 + 2] += fnz;
      }
    }
  }

  let openBoundaryEdges = 0;
  let nonManifoldEdges = 0;
  for (const cnt of edgeCounts.values()) {
    if (cnt === 1) openBoundaryEdges++;
    else if (cnt > 2) nonManifoldEdges++;
  }

  let invertedNormals = 0;
  if (nrm && faceNormalAccum) {
    for (let i = 0; i < vertCount; i++) {
      const i3 = i * 3;
      const fx = faceNormalAccum[i3], fy = faceNormalAccum[i3 + 1], fz = faceNormalAccum[i3 + 2];
      const fLen = Math.hypot(fx, fy, fz);
      if (fLen < 1e-10) continue;
      const dot = fx * nrm[i3] + fy * nrm[i3 + 1] + fz * nrm[i3 + 2];
      if (dot < 0) invertedNormals++;
    }
  }
  const invertedNormalRatio = vertCount > 0 ? Number((invertedNormals / vertCount).toFixed(4)) : 0;

  // Component stats
  const compMap = new Map();
  for (let i = 0; i < vertCount; i++) {
    const r = find(i);
    let rec = compMap.get(r);
    if (!rec) {
      rec = { verts: 0, min: [Infinity, Infinity, Infinity], max: [-Infinity, -Infinity, -Infinity] };
      compMap.set(r, rec);
    }
    rec.verts++;
    const x = pos[i * 3], y = pos[i * 3 + 1], z = pos[i * 3 + 2];
    if (x < rec.min[0]) rec.min[0] = x; if (y < rec.min[1]) rec.min[1] = y; if (z < rec.min[2]) rec.min[2] = z;
    if (x > rec.max[0]) rec.max[0] = x; if (y > rec.max[1]) rec.max[1] = y; if (z > rec.max[2]) rec.max[2] = z;
  }

  const comps = Array.from(compMap.values()).sort((a, b) => b.verts - a.verts);
  const largestVerts = comps[0]?.verts || 0;
  const largestSharePct = vertCount > 0 ? Number(((largestVerts * 100) / vertCount).toFixed(2)) : 0;
  const floatingIslands = comps.slice(1, 11).map((c) => ({
    verts: c.verts,
    center: [
      Number((0.5 * (c.min[0] + c.max[0])).toFixed(3)),
      Number((0.5 * (c.min[1] + c.max[1])).toFixed(3)),
      Number((0.5 * (c.min[2] + c.max[2])).toFixed(3))
    ],
    size: [
      Number((c.max[0] - c.min[0]).toFixed(3)),
      Number((c.max[1] - c.min[1]).toFixed(3)),
      Number((c.max[2] - c.min[2]).toFixed(3))
    ]
  }));

  // Edge length stats
  edgeLens.sort((a, b) => a - b);
  const elLen = edgeLens.length;
  const eMin = elLen ? edgeLens[0] : 0;
  const eMed = elLen ? edgeLens[Math.floor(elLen * 0.5)] : 0;
  const eP95 = elLen ? edgeLens[Math.min(elLen - 1, Math.floor(elLen * 0.95))] : 0;
  const eMax = elLen ? edgeLens[elLen - 1] : 0;
  const stretchRatio = eMed > 1e-6 ? Number((eP95 / eMed).toFixed(2)) : 1;

  // Bilateral X=0 symmetry score (spatial hash lookup)
  const symCell = Math.max(1e-4, boundRadius * 0.06);
  const invSymCell = 1.0 / symCell;
  const symGrid = new Map();
  for (let i = 0; i < vertCount; i++) {
    const ix = Math.floor(pos[i * 3] * invSymCell);
    const iy = Math.floor(pos[i * 3 + 1] * invSymCell);
    const iz = Math.floor(pos[i * 3 + 2] * invSymCell);
    const key = `${ix},${iy},${iz}`;
    let arr = symGrid.get(key);
    if (!arr) { arr = []; symGrid.set(key, arr); }
    arr.push(i);
  }

  const sampleStep = Math.max(1, Math.floor(vertCount / 5000));
  let symErrSum = 0;
  let symSampleCount = 0;
  for (let i = 0; i < vertCount; i += sampleStep) {
    const mx = -pos[i * 3];
    const my = pos[i * 3 + 1];
    const mz = pos[i * 3 + 2];
    const gx = Math.floor(mx * invSymCell);
    const gy = Math.floor(my * invSymCell);
    const gz = Math.floor(mz * invSymCell);
    let bestD2 = (symCell * 3.0) * (symCell * 3.0);
    for (let dz = -1; dz <= 1; dz++) {
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          const arr = symGrid.get(`${gx + dx},${gy + dy},${gz + dz}`);
          if (!arr) continue;
          for (let k = 0; k < arr.length; k++) {
            const j3 = arr[k] * 3;
            const d2 = (pos[j3] - mx) ** 2 + (pos[j3 + 1] - my) ** 2 + (pos[j3 + 2] - mz) ** 2;
            if (d2 < bestD2) bestD2 = d2;
          }
        }
      }
    }
    symErrSum += Math.sqrt(bestD2);
    symSampleCount++;
  }
  const meanSymErr = symSampleCount > 0 ? symErrSum / symSampleCount : 0;
  const symmetryScoreX = Number((100 * Math.exp(-3.5 * (meanSymErr / boundRadius))).toFixed(1));

  const warnings = [];
  if (comps.length > 1) {
    const smallCount = comps.length - 1;
    warnings.push(`Detected ${smallCount} detached floating island(s) (largest holds ${largestSharePct}% of vertices). Run sculpt.removeIslands() to remove debris.`);
  }
  if (openBoundaryEdges > 0) {
    warnings.push(`Found ${openBoundaryEdges} open boundary edge(s) — mesh is not watertight. Run sculpt.voxelRemesh() to seal holes.`);
  }
  if (nonManifoldEdges > 0) {
    warnings.push(`Found ${nonManifoldEdges} non-manifold edge(s). Run sculpt.voxelRemesh() to clean topology.`);
  }
  if (stretchRatio > 3.2) {
    warnings.push(`High triangle edge stretch ratio (${stretchRatio}x). Run sculpt.voxelRemesh() or sculpt.smoothMesh() before fine detail strokes.`);
  }
  if (invertedNormalRatio > 0.05) {
    warnings.push(`${(invertedNormalRatio * 100).toFixed(1)}% of vertices have inverted normals.`);
  }
  if (degenerateTris > 0) {
    warnings.push(`Found ${degenerateTris} degenerate zero-area triangle(s).`);
  }
  if (symmetryScoreX < 85 && Math.abs(centerX) > boundRadius * 0.12) {
    warnings.push(`Mesh is off-center in X (${centerX.toFixed(3)}) causing low X-symmetry (${symmetryScoreX}%).`);
  }

  return {
    verts: vertCount,
    tris: triCount,
    bounds: {
      min: [Number(minX.toFixed(4)), Number(minY.toFixed(4)), Number(minZ.toFixed(4))],
      max: [Number(maxX.toFixed(4)), Number(maxY.toFixed(4)), Number(maxZ.toFixed(4))],
      size: [Number(sizeX.toFixed(4)), Number(sizeY.toFixed(4)), Number(sizeZ.toFixed(4))],
      center: [Number(centerX.toFixed(4)), Number(centerY.toFixed(4)), Number(centerZ.toFixed(4))]
    },
    connectedComponents: {
      total: comps.length,
      largestVerts,
      largestSharePct,
      floatingIslands
    },
    openBoundaryEdges,
    nonManifoldEdges,
    degenerateTris,
    invertedNormalRatio,
    edgeLengthStats: {
      min: Number(eMin.toFixed(5)),
      median: Number(eMed.toFixed(5)),
      p95: Number(eP95.toFixed(5)),
      max: Number(eMax.toFixed(5)),
      stretchRatio
    },
    symmetryScoreX,
    warnings
  };
}

function makeInvRotationMatrix3(rotEuler) {
  if (!Array.isArray(rotEuler) || rotEuler.length < 3 || (rotEuler[0] === 0 && rotEuler[1] === 0 && rotEuler[2] === 0)) {
    return null;
  }
  const m = new THREE.Matrix4().makeRotationFromEuler(
    new THREE.Euler(Number(rotEuler[0]) || 0, Number(rotEuler[1]) || 0, Number(rotEuler[2]) || 0, 'XYZ')
  );
  // Transpose of orthonormal 3x3 = inverse rotation
  const e = m.elements;
  return [e[0], e[1], e[2], e[4], e[5], e[6], e[8], e[9], e[10]];
}

function mirrorEulerX(rot) {
  if (!Array.isArray(rot) || rot.length < 3) return [0, 0, 0];
  return [Number(rot[0]) || 0, -(Number(rot[1]) || 0), -(Number(rot[2]) || 0)];
}

function normalizeSdfPrimitives(primitives, options = {}) {
  const defaultSmoothK = Math.max(0, Math.min(0.5, Number(options.smoothK ?? 0.08)));
  const carveK = Math.max(0.002, Math.min(0.25, Number(options.carveK ?? 0.025)));
  const out = [];

  const pushSpec = (spec) => {
    out.push(spec);
    if (spec.symmetryX) {
      if (spec.type === 'sphere') {
        if (Math.abs(spec.cx) > 1e-4) {
          out.push({ ...spec, cx: -spec.cx, symmetryX: false });
        }
      } else if (spec.type === 'ellipsoid') {
        const hasRot = Array.isArray(spec.rotation) && spec.rotation.some((v) => Math.abs(v) > 1e-4);
        if (Math.abs(spec.cx) > 1e-4 || hasRot) {
          const rot = mirrorEulerX(spec.rotation);
          out.push({ ...spec, cx: -spec.cx, rotation: rot, invRot: makeInvRotationMatrix3(rot), symmetryX: false });
        }
      } else if (spec.type === 'capsule') {
        if (Math.abs(spec.ax) > 1e-4 || Math.abs(spec.bx) > 1e-4) {
          out.push({ ...spec, ax: -spec.ax, bx: -spec.bx, symmetryX: false });
        }
      } else if (spec.type === 'box') {
        const hasRot = Array.isArray(spec.rotation) && spec.rotation.some((v) => Math.abs(v) > 1e-4);
        if (Math.abs(spec.cx) > 1e-4 || hasRot) {
          const rot = mirrorEulerX(spec.rotation);
          out.push({ ...spec, cx: -spec.cx, rotation: rot, invRot: makeInvRotationMatrix3(rot), symmetryX: false });
        }
      }
    }
  };

  for (let i = 0; i < primitives.length; i++) {
    const p = primitives[i];
    if (Array.isArray(p)) {
      assertArg(p.length >= 4 && p.slice(0, 4).every(Number.isFinite) && p[3] > 0, `primitives[${i}] must be [x,y,z,r] with positive radius.`);
      pushSpec({
        type: 'sphere',
        cx: Number(p[0]), cy: Number(p[1]), cz: Number(p[2]), r: Number(p[3]),
        op: 'union', smoothK: defaultSmoothK, symmetryX: false
      });
      continue;
    }

    assertArg(p && typeof p === 'object' && !Array.isArray(p), `primitives[${i}] must be an object or [x,y,z,r].`);
    const type = String(p.type || 'sphere').trim().toLowerCase();
    const op = ['union', 'subtract', 'intersect'].includes(String(p.op || 'union').toLowerCase())
      ? String(p.op || 'union').toLowerCase()
      : 'union';
    const k = p.smoothK !== undefined ? Math.max(0, Math.min(0.5, Number(p.smoothK))) : (op === 'subtract' ? carveK : defaultSmoothK);
    const symX = Boolean(p.symmetryX);

    if (type === 'sphere') {
      const c = p.center || [p.x ?? 0, p.y ?? 0, p.z ?? 0];
      const r = Number(p.radius ?? p.r);
      assertArg(Array.isArray(c) && c.length >= 3 && c.slice(0, 3).every(Number.isFinite) && Number.isFinite(r) && r > 0, `primitives[${i}] sphere requires center & positive radius.`);
      pushSpec({ type: 'sphere', cx: Number(c[0]), cy: Number(c[1]), cz: Number(c[2]), r, op, smoothK: k, symmetryX: symX });
    } else if (type === 'ellipsoid') {
      const c = p.center;
      const rad = p.radii;
      assertArg(Array.isArray(c) && c.length >= 3 && c.slice(0, 3).every(Number.isFinite), `primitives[${i}] ellipsoid requires center.`);
      assertArg(Array.isArray(rad) && rad.length >= 3 && rad.slice(0, 3).every((v) => Number.isFinite(v) && v > 0), `primitives[${i}] ellipsoid requires positive radii [rx,ry,rz].`);
      const rot = Array.isArray(p.rotation) ? p.rotation.map(Number) : [0, 0, 0];
      pushSpec({
        type: 'ellipsoid',
        cx: Number(c[0]), cy: Number(c[1]), cz: Number(c[2]),
        rx: Number(rad[0]), ry: Number(rad[1]), rz: Number(rad[2]),
        rotation: rot, invRot: makeInvRotationMatrix3(rot),
        op, smoothK: k, symmetryX: symX
      });
    } else if (type === 'capsule') {
      const a = p.a;
      const b = p.b;
      const ra = Number(p.radiusA ?? p.radius ?? p.r);
      const rb = p.radiusB !== undefined ? Number(p.radiusB) : ra;
      assertArg(Array.isArray(a) && a.length >= 3 && a.slice(0, 3).every(Number.isFinite), `primitives[${i}] capsule requires a=[x,y,z].`);
      assertArg(Array.isArray(b) && b.length >= 3 && b.slice(0, 3).every(Number.isFinite), `primitives[${i}] capsule requires b=[x,y,z].`);
      assertArg(Number.isFinite(ra) && ra > 0 && Number.isFinite(rb) && rb > 0, `primitives[${i}] capsule requires positive radii.`);
      pushSpec({
        type: 'capsule',
        ax: Number(a[0]), ay: Number(a[1]), az: Number(a[2]),
        bx: Number(b[0]), by: Number(b[1]), bz: Number(b[2]),
        ra, rb, op, smoothK: k, symmetryX: symX
      });
    } else if (type === 'tube') {
      const pts = p.points;
      assertArg(Array.isArray(pts) && pts.length >= 2 && pts.length <= 256, `primitives[${i}] tube requires 2..256 [x,y,z,r] points.`);
      const tubeK = p.smoothK !== undefined ? k : Math.min(defaultSmoothK, 0.04);
      for (let j = 0; j < pts.length - 1; j++) {
        const pa = pts[j];
        const pb = pts[j + 1];
        assertArg(Array.isArray(pa) && pa.length >= 4 && pa.slice(0, 4).every(Number.isFinite) && pa[3] > 0, `primitives[${i}].points[${j}] invalid.`);
        assertArg(Array.isArray(pb) && pb.length >= 4 && pb.slice(0, 4).every(Number.isFinite) && pb[3] > 0, `primitives[${i}].points[${j + 1}] invalid.`);
        pushSpec({
          type: 'capsule',
          ax: Number(pa[0]), ay: Number(pa[1]), az: Number(pa[2]),
          bx: Number(pb[0]), by: Number(pb[1]), bz: Number(pb[2]),
          ra: Number(pa[3]), rb: Number(pb[3]),
          op, smoothK: tubeK, symmetryX: symX
        });
      }
    } else if (type === 'box') {
      const c = p.center;
      const sz = p.size;
      assertArg(Array.isArray(c) && c.length >= 3 && c.slice(0, 3).every(Number.isFinite), `primitives[${i}] box requires center.`);
      assertArg(Array.isArray(sz) && sz.length >= 3 && sz.slice(0, 3).every((v) => Number.isFinite(v) && v > 0), `primitives[${i}] box requires positive size [sx,sy,sz].`);
      const bevel = Math.max(0, Number(p.bevel ?? 0));
      const rot = Array.isArray(p.rotation) ? p.rotation.map(Number) : [0, 0, 0];
      pushSpec({
        type: 'box',
        cx: Number(c[0]), cy: Number(c[1]), cz: Number(c[2]),
        hx: Math.max(1e-4, Number(sz[0]) * 0.5 - bevel),
        hy: Math.max(1e-4, Number(sz[1]) * 0.5 - bevel),
        hz: Math.max(1e-4, Number(sz[2]) * 0.5 - bevel),
        bevel, rotation: rot, invRot: makeInvRotationMatrix3(rot),
        op, smoothK: k, symmetryX: symX
      });
    } else {
      throw new AgentError('E_INVALID_ARG', `Unsupported clay primitive type '${type}'. Use sphere, ellipsoid, capsule, tube, or box.`);
    }
  }

  // Optional carveEllipsoids compatibility
  const carveEllipsoids = Array.isArray(options.carveEllipsoids) ? options.carveEllipsoids : [];
  for (let ei = 0; ei < carveEllipsoids.length; ei++) {
    const e = carveEllipsoids[ei];
    if (!Array.isArray(e) || e.length < 6 || !e.slice(0, 6).every(Number.isFinite)) continue;
    const [cx, cy, cz, rx, ry, rz] = e.map(Number);
    if (rx <= 0 || ry <= 0 || rz <= 0) continue;
    out.push({ type: 'ellipsoid', cx, cy, cz, rx, ry, rz, rotation: [0, 0, 0], invRot: null, op: 'subtract', smoothK: carveK, symmetryX: false });
  }

  return out;
}

function getSpecBounds(s) {
  if (s.type === 'sphere') {
    return [s.cx - s.r, s.cy - s.r, s.cz - s.r, s.cx + s.r, s.cy + s.r, s.cz + s.r];
  }
  if (s.type === 'ellipsoid') {
    const rMax = s.invRot ? Math.max(s.rx, s.ry, s.rz) : null;
    const rx = rMax || s.rx, ry = rMax || s.ry, rz = rMax || s.rz;
    return [s.cx - rx, s.cy - ry, s.cz - rz, s.cx + rx, s.cy + ry, s.cz + rz];
  }
  if (s.type === 'capsule') {
    const rm = Math.max(s.ra, s.rb);
    return [
      Math.min(s.ax, s.bx) - rm, Math.min(s.ay, s.by) - rm, Math.min(s.az, s.bz) - rm,
      Math.max(s.ax, s.bx) + rm, Math.max(s.ay, s.by) + rm, Math.max(s.az, s.bz) + rm
    ];
  }
  // box
  const rx = s.hx + s.bevel, ry = s.hy + s.bevel, rz = s.hz + s.bevel;
  const rMax = s.invRot ? Math.hypot(rx, ry, rz) : null;
  const ex = rMax || rx, ey = rMax || ry, ez = rMax || rz;
  return [s.cx - ex, s.cy - ey, s.cz - ez, s.cx + ex, s.cy + ey, s.cz + ez];
}

function evalSpecSdf(s, x, y, z) {
  if (s.type === 'sphere') {
    const dx = x - s.cx, dy = y - s.cy, dz = z - s.cz;
    return Math.sqrt(dx * dx + dy * dy + dz * dz) - s.r;
  }
  if (s.type === 'ellipsoid') {
    let dx = x - s.cx, dy = y - s.cy, dz = z - s.cz;
    if (s.invRot) {
      const m = s.invRot;
      const lx = m[0] * dx + m[1] * dy + m[2] * dz;
      const ly = m[3] * dx + m[4] * dy + m[5] * dz;
      const lz = m[6] * dx + m[7] * dy + m[8] * dz;
      dx = lx; dy = ly; dz = lz;
    }
    const qx = dx / s.rx, qy = dy / s.ry, qz = dz / s.rz;
    const k0 = Math.sqrt(qx * qx + qy * qy + qz * qz + 1e-12);
    const k1 = Math.sqrt((qx * qx) / (s.rx * s.rx) + (qy * qy) / (s.ry * s.ry) + (qz * qz) / (s.rz * s.rz) + 1e-12);
    return k0 * (k0 - 1.0) / k1;
  }
  if (s.type === 'capsule') {
    const bax = s.bx - s.ax, bay = s.by - s.ay, baz = s.bz - s.az;
    const l2 = bax * bax + bay * bay + baz * baz;
    const rr = s.ra - s.rb;
    const a2 = l2 - rr * rr;
    if (l2 < 1e-10 || a2 <= 1e-10) {
      const mx = 0.5 * (s.ax + s.bx), my = 0.5 * (s.ay + s.by), mz = 0.5 * (s.az + s.bz);
      return Math.hypot(x - mx, y - my, z - mz) - Math.max(s.ra, s.rb);
    }
    const il2 = 1.0 / l2;
    const pax = x - s.ax, pay = y - s.ay, paz = z - s.az;
    const yDot = pax * bax + pay * bay + paz * baz;
    const zDot = yDot - l2;
    const x2x = pax * l2 - bax * yDot;
    const x2y = pay * l2 - bay * yDot;
    const x2z = paz * l2 - baz * yDot;
    const x2 = x2x * x2x + x2y * x2y + x2z * x2z;
    const y2 = yDot * yDot * l2;
    const z2 = zDot * zDot * l2;
    const signRr = rr >= 0 ? 1 : -1;
    const k = signRr * rr * rr * x2;
    if ((zDot >= 0 ? 1 : -1) * a2 * z2 > k) return Math.sqrt(x2 + z2) * il2 - s.rb;
    if ((yDot >= 0 ? 1 : -1) * a2 * y2 < k) return Math.sqrt(x2 + y2) * il2 - s.ra;
    return (Math.sqrt(x2 * a2 * il2) + yDot * rr) * il2 - s.ra;
  }
  // box
  let dx = x - s.cx, dy = y - s.cy, dz = z - s.cz;
  if (s.invRot) {
    const m = s.invRot;
    const lx = m[0] * dx + m[1] * dy + m[2] * dz;
    const ly = m[3] * dx + m[4] * dy + m[5] * dz;
    const lz = m[6] * dx + m[7] * dy + m[8] * dz;
    dx = lx; dy = ly; dz = lz;
  }
  const qx = Math.abs(dx) - s.hx;
  const qy = Math.abs(dy) - s.hy;
  const qz = Math.abs(dz) - s.hz;
  const mx = Math.max(qx, 0), my = Math.max(qy, 0), mz = Math.max(qz, 0);
  const outD = Math.sqrt(mx * mx + my * my + mz * mz);
  const inD = Math.min(Math.max(qx, qy, qz), 0);
  return outD + inD - s.bevel;
}

/**
 * Generalized organic SDF clay block-in builder using Surface-Nets + Taubin smooth + optional island removal.
 * Supports sphere, ellipsoid, capsule, tube, and box descriptors with union/subtract/intersect and symmetryX.
 */
export function buildClayGeometry(primitives, options = {}) {
  assertArg(Array.isArray(primitives) && primitives.length >= 1 && primitives.length <= 3000, 'primitives must be an array of 1..3000 items.');
  const specs = normalizeSdfPrimitives(primitives, options);

  let minX = Infinity, minY = Infinity, minZ = Infinity;
  let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
  let maxSmoothK = 0.02;
  for (let i = 0; i < specs.length; i++) {
    const s = specs[i];
    if (s.smoothK > maxSmoothK) maxSmoothK = s.smoothK;
    if (s.op !== 'union') continue;
    const b = getSpecBounds(s);
    if (b[0] < minX) minX = b[0]; if (b[1] < minY) minY = b[1]; if (b[2] < minZ) minZ = b[2];
    if (b[3] > maxX) maxX = b[3]; if (b[4] > maxY) maxY = b[4]; if (b[5] > maxZ) maxZ = b[5];
  }
  assertArg(Number.isFinite(minX), 'At least one union primitive is required to define clay volume bounds.');

  const gridRes = Math.max(16, Math.min(128, Math.round(Number(options.gridRes ?? 88))));
  const smoothIterations = Math.max(0, Math.min(12, Math.round(Number(options.smoothIterations ?? 3))));

  const spanX = Math.max(1e-3, maxX - minX);
  const spanY = Math.max(1e-3, maxY - minY);
  const spanZ = Math.max(1e-3, maxZ - minZ);
  const maxSpan = Math.max(spanX, spanY, spanZ);
  const step = maxSpan / Math.max(8, gridRes - 6);
  const pad = step * 3.0 + maxSmoothK * 0.5;

  const ox = minX - pad;
  const oy = minY - pad;
  const oz = minZ - pad;
  const nx = Math.max(8, Math.ceil((spanX + pad * 2) / step) + 1);
  const ny = Math.max(8, Math.ceil((spanY + pad * 2) / step) + 1);
  const nz = Math.max(8, Math.ceil((spanZ + pad * 2) / step) + 1);

  const phi = new Float32Array(nx * ny * nz);
  phi.fill(1e6);

  for (let si = 0; si < specs.length; si++) {
    const s = specs[si];
    const margin = s.smoothK + step * 3.5;
    let ix0 = 0, ix1 = nx - 1, iy0 = 0, iy1 = ny - 1, iz0 = 0, iz1 = nz - 1;
    if (s.op !== 'intersect') {
      const b = getSpecBounds(s);
      ix0 = Math.max(0, Math.floor((b[0] - margin - ox) / step));
      ix1 = Math.min(nx - 1, Math.ceil((b[3] + margin - ox) / step));
      iy0 = Math.max(0, Math.floor((b[1] - margin - oy) / step));
      iy1 = Math.min(ny - 1, Math.ceil((b[4] + margin - oy) / step));
      iz0 = Math.max(0, Math.floor((b[2] - margin - oz) / step));
      iz1 = Math.min(nz - 1, Math.ceil((b[5] + margin - oz) / step));
    }

    for (let iz = iz0; iz <= iz1; iz++) {
      const z = oz + iz * step;
      const zBase = iz * ny * nx;
      for (let iy = iy0; iy <= iy1; iy++) {
        const y = oy + iy * step;
        const rowBase = zBase + iy * nx;
        for (let ix = ix0; ix <= ix1; ix++) {
          const x = ox + ix * step;
          const d = evalSpecSdf(s, x, y, z);
          const idx = rowBase + ix;
          const cur = phi[idx];
          if (s.op === 'union') {
            phi[idx] = cur > 1e5 ? d : sminPoly(cur, d, s.smoothK);
          } else if (s.op === 'subtract') {
            phi[idx] = cur > 1e5 ? cur : -sminPoly(-cur, d, s.smoothK);
          } else {
            // intersect
            phi[idx] = cur > 1e5 ? cur : -sminPoly(-cur, -d, s.smoothK);
          }
        }
      }
    }
  }

  // Surface-Nets dual vertex extraction
  const cnx = nx - 1, cny = ny - 1, cnz = nz - 1;
  const cellVert = new Int32Array(cnx * cny * cnz);
  cellVert.fill(-1);

  const vertCoords = [];
  const cornerOffsets = [
    [0, 0, 0], [1, 0, 0], [0, 1, 0], [1, 1, 0],
    [0, 0, 1], [1, 0, 1], [0, 1, 1], [1, 1, 1]
  ];
  const cubeEdges = [
    [0, 1], [2, 3], [4, 5], [6, 7],
    [0, 2], [1, 3], [4, 6], [5, 7],
    [0, 4], [1, 5], [2, 6], [3, 7]
  ];
  const cornerVals = new Float32Array(8);
  const gid = (ix, iy, iz) => (iz * ny + iy) * nx + ix;
  const cid = (ix, iy, iz) => (iz * cny + iy) * cnx + ix;

  for (let iz = 0; iz < cnz; iz++) {
    for (let iy = 0; iy < cny; iy++) {
      for (let ix = 0; ix < cnx; ix++) {
        let mask = 0;
        for (let c = 0; c < 8; c++) {
          const co = cornerOffsets[c];
          const val = phi[gid(ix + co[0], iy + co[1], iz + co[2])];
          cornerVals[c] = val;
          if (val < 0) mask |= (1 << c);
        }
        if (mask === 0 || mask === 255) continue;

        let sx = 0, sy = 0, sz = 0, hits = 0;
        for (let e = 0; e < 12; e++) {
          const [a, b] = cubeEdges[e];
          const va = cornerVals[a];
          const vb = cornerVals[b];
          if ((va < 0) === (vb < 0)) continue;
          const denom = va - vb;
          const t = Math.abs(denom) > 1e-8 ? Math.max(0, Math.min(1, va / denom)) : 0.5;
          const oa = cornerOffsets[a];
          const ob = cornerOffsets[b];
          sx += oa[0] + (ob[0] - oa[0]) * t;
          sy += oa[1] + (ob[1] - oa[1]) * t;
          sz += oa[2] + (ob[2] - oa[2]) * t;
          hits++;
        }
        if (hits === 0) continue;
        const invH = 1.0 / hits;
        const vIdx = vertCoords.length / 3;
        vertCoords.push(
          ox + (ix + sx * invH) * step,
          oy + (iy + sy * invH) * step,
          oz + (iz + sz * invH) * step
        );
        cellVert[cid(ix, iy, iz)] = vIdx;
      }
    }
  }

  const indices = [];
  const pushQuad = (a, b, c, d, flip) => {
    if (a < 0 || b < 0 || c < 0 || d < 0) return;
    if (flip) {
      indices.push(a, c, b, a, d, c);
    } else {
      indices.push(a, b, c, a, c, d);
    }
  };

  for (let iz = 1; iz < nz - 1; iz++) {
    for (let iy = 1; iy < ny - 1; iy++) {
      for (let ix = 0; ix < nx - 1; ix++) {
        const v0 = phi[gid(ix, iy, iz)] < 0;
        const v1 = phi[gid(ix + 1, iy, iz)] < 0;
        if (v0 === v1) continue;
        pushQuad(
          cellVert[cid(ix, iy - 1, iz - 1)],
          cellVert[cid(ix, iy, iz - 1)],
          cellVert[cid(ix, iy, iz)],
          cellVert[cid(ix, iy - 1, iz)],
          !v0
        );
      }
    }
  }

  for (let iz = 1; iz < nz - 1; iz++) {
    for (let iy = 0; iy < ny - 1; iy++) {
      for (let ix = 1; ix < nx - 1; ix++) {
        const v0 = phi[gid(ix, iy, iz)] < 0;
        const v1 = phi[gid(ix, iy + 1, iz)] < 0;
        if (v0 === v1) continue;
        pushQuad(
          cellVert[cid(ix - 1, iy, iz - 1)],
          cellVert[cid(ix - 1, iy, iz)],
          cellVert[cid(ix, iy, iz)],
          cellVert[cid(ix, iy, iz - 1)],
          !v0
        );
      }
    }
  }

  for (let iz = 0; iz < nz - 1; iz++) {
    for (let iy = 1; iy < ny - 1; iy++) {
      for (let ix = 1; ix < nx - 1; ix++) {
        const v0 = phi[gid(ix, iy, iz)] < 0;
        const v1 = phi[gid(ix, iy, iz + 1)] < 0;
        if (v0 === v1) continue;
        pushQuad(
          cellVert[cid(ix - 1, iy - 1, iz)],
          cellVert[cid(ix, iy - 1, iz)],
          cellVert[cid(ix, iy, iz)],
          cellVert[cid(ix - 1, iy, iz)],
          !v0
        );
      }
    }
  }

  const posArray = new Float32Array(vertCoords);
  const idxArray = new Uint32Array(indices);
  if (smoothIterations > 0 && posArray.length >= 9 && idxArray.length >= 3) {
    taubinSmoothIndexed(posArray, idxArray, smoothIterations);
  }

  let geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(posArray, 3));
  geometry.setIndex(new THREE.BufferAttribute(idxArray, 1));

  if (options.removeIslands !== false && posArray.length >= 9 && idxArray.length >= 3) {
    const cleaned = removeMeshIslands(geometry, {
      keepTopN: options.keepTopN != null ? options.keepTopN : Infinity,
      minVerts: Math.round(Number(options.minIslandVerts ?? 16))
    });
    if (cleaned.geometry !== geometry) {
      geometry.dispose();
      geometry = cleaned.geometry;
    }
  }

  geometry.computeVertexNormals();
  geometry.computeBoundingBox();
  geometry.computeBoundingSphere();
  return geometry;
}

/**
 * Backward-compatible alias accepting [[x,y,z,r], ...] spheres + optional carveEllipsoids.
 */
export function buildClayGeometryFromBalls(balls, options = {}) {
  assertArg(Array.isArray(balls) && balls.length >= 1 && balls.length <= 2000, 'balls must be an array of 1..2000 [x,y,z,r] entries.');
  return buildClayGeometry(balls, options);
}

class SpatialVertexGrid {
  constructor(positions, cellSize) {
    this.positions = positions;
    this.vertCount = (positions.length / 3) | 0;
    this.cellSize = Math.max(1e-4, cellSize);
    this.invCell = 1.0 / this.cellSize;
    this.buckets = new Map();
    for (let i = 0; i < this.vertCount; i++) {
      const ix = Math.floor(positions[i * 3] * this.invCell);
      const iy = Math.floor(positions[i * 3 + 1] * this.invCell);
      const iz = Math.floor(positions[i * 3 + 2] * this.invCell);
      const key = `${ix},${iy},${iz}`;
      let arr = this.buckets.get(key);
      if (!arr) {
        arr = [];
        this.buckets.set(key, arr);
      }
      arr.push(i);
    }
  }

  querySphere(cx, cy, cz, radius) {
    const r = Math.max(1e-4, radius);
    const ix0 = Math.floor((cx - r) * this.invCell);
    const ix1 = Math.floor((cx + r) * this.invCell);
    const iy0 = Math.floor((cy - r) * this.invCell);
    const iy1 = Math.floor((cy + r) * this.invCell);
    const iz0 = Math.floor((cz - r) * this.invCell);
    const iz1 = Math.floor((cz + r) * this.invCell);
    const rSq = r * r;
    const out = [];
    const pos = this.positions;
    for (let iz = iz0; iz <= iz1; iz++) {
      for (let iy = iy0; iy <= iy1; iy++) {
        for (let ix = ix0; ix <= ix1; ix++) {
          const arr = this.buckets.get(`${ix},${iy},${iz}`);
          if (!arr) continue;
          for (let k = 0; k < arr.length; k++) {
            const vi = arr[k];
            const i3 = vi * 3;
            const dx = pos[i3] - cx;
            const dy = pos[i3 + 1] - cy;
            const dz = pos[i3 + 2] - cz;
            if (dx * dx + dy * dy + dz * dz <= rSq) {
              out.push(vi);
            }
          }
        }
      }
    }
    return out;
  }
}

function loadImageElement(url, signal) {
  return new Promise((resolve, reject) => {
    if (typeof Image === 'undefined') {
      reject(new AgentError('E_UNSUPPORTED', 'Image loading requires a browser DOM environment.'));
      return;
    }
    const img = new Image();
    img.crossOrigin = 'anonymous';
    const cleanup = () => {
      img.onload = img.onerror = null;
      signal?.removeEventListener('abort', abort);
    };
    const abort = () => {
      cleanup();
      img.removeAttribute?.('src');
      reject(signal.reason);
    };
    if (signal?.aborted) return abort();
    signal?.addEventListener('abort', abort, { once: true });
    img.onload = () => { cleanup(); resolve(img); };
    img.onerror = () => { cleanup(); reject(new AgentError('E_NOT_FOUND', `Failed to load image: ${url}`)); };
    img.src = url;
  });
}

export function createSculptTools(ctx) {
  const sm = ctx.sceneManager;
  const getSculptMode = () => ctx.app?.sculptMode || (typeof window !== 'undefined' ? window.sculptMode : null);

  const syncSculptGeometryChange = (mesh) => {
    const geom = mesh?.geometry;
    if (!geom) return;
    geom.computeVertexNormals();
    geom.computeBoundingBox();
    geom.computeBoundingSphere();
    ensureBVH(mesh);
    const sculptMode = getSculptMode();
    if (sculptMode?.isActive && sculptMode.targetMesh === mesh) {
      sculptMode._buildSculptTopology(geom);
      const vertCount = geom.attributes.position?.count || 0;
      if (!mesh.userData) mesh.userData = {};
      if (!mesh.userData.sculptMask || mesh.userData.sculptMask.length !== vertCount) {
        mesh.userData.sculptMask = new Float32Array(vertCount);
      }
    }
    ctx.changed();
  };

  const spawnClayMesh = (geometry, opts = {}, extra = {}) => {
    const material = new THREE.MeshStandardMaterial({
      color: new THREE.Color(opts.color || '#d8d4cc'),
      roughness: Number.isFinite(Number(opts.roughness)) ? Number(opts.roughness) : 0.62,
      metalness: Number.isFinite(Number(opts.metalness)) ? Number(opts.metalness) : 0.04
    });
    const mesh = new THREE.Mesh(geometry, material);
    mesh.name = typeof opts.name === 'string' && opts.name.trim() ? opts.name.trim() : 'Clay_Sculpt';
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    sm.addObject(mesh, null, false, false);
    ctx.assignHierarchy(mesh);
    ensureBVH(mesh);
    sm.setSelection([mesh]);
    ctx.changed();

    return {
      agentId: ctx.ids.assign(mesh),
      name: mesh.name,
      verts: geometry.attributes.position.count,
      tris: Math.floor((geometry.index?.count ?? geometry.attributes.position.count) / 3),
      ...extra
    };
  };

  const sculpt = {
    enter: async (agentId) => {
      const mesh = ctx.mesh(agentId);
      const sculptMode = getSculptMode();
      if (!sculptMode) throw new AgentError('E_UNSUPPORTED', 'SculptMode is not initialized on this Studio session.');
      const wasmReady = await initMeshKernel();
      ctx.assertActive?.();
      const entered = sculptMode.enter(mesh);
      const geom = mesh.geometry;
      return {
        active: Boolean(entered && sculptMode.isActive),
        agentId: ctx.ids.assign(mesh),
        wasmReady: Boolean(wasmReady || isMeshKernelReady()),
        verts: geom.attributes.position?.count || 0,
        tris: Math.floor((geom.index?.count ?? geom.attributes.position?.count ?? 0) / 3)
      };
    },

    exit: () => {
      const sculptMode = getSculptMode();
      if (!sculptMode) return { active: false };
      sculptMode.exit();
      ctx.changed();
      return { active: Boolean(sculptMode.isActive) };
    },

    buildClay: async (primitives, options = {}) => {
      assertArg(options === undefined || options === null || (typeof options === 'object' && !Array.isArray(options)), 'options must be an object.');
      const t0 = performance.now();
      const opts = options || {};
      const geometry = buildClayGeometry(primitives, opts);
      return spawnClayMesh(geometry, opts, {
        primitivesCount: primitives.length,
        elapsedMs: Math.round(performance.now() - t0)
      });
    },

    buildClayFromBalls: async (balls, options = {}) => {
      assertArg(options === undefined || options === null || (typeof options === 'object' && !Array.isArray(options)), 'options must be an object.');
      const t0 = performance.now();
      const opts = options || {};
      const geometry = buildClayGeometryFromBalls(balls, opts);
      return spawnClayMesh(geometry, opts, {
        ballsCount: balls.length,
        elapsedMs: Math.round(performance.now() - t0)
      });
    },

    fuseMeshes: async (agentIds, options = {}) => {
      assertArg(Array.isArray(agentIds) && agentIds.length >= 2 && agentIds.length <= 32, 'agentIds must be an array of 2..32 mesh IDs.');
      assertArg(options === undefined || options === null || (typeof options === 'object' && !Array.isArray(options)), 'options must be an object.');
      const t0 = performance.now();
      const opts = options || {};
      const meshes = agentIds.map((id) => ctx.mesh(id));

      const wasmReady = await initMeshKernel();
      ctx.assertActive?.();
      if (!wasmReady) throw new AgentError('E_UNSUPPORTED', 'Rust WASM mesh kernel is required for fuseMeshes.');

      // Merge world-space positions + indices
      let totalVerts = 0;
      let totalTris = 0;
      const parts = [];
      const minB = new THREE.Vector3(Infinity, Infinity, Infinity);
      const maxB = new THREE.Vector3(-Infinity, -Infinity, -Infinity);
      const vTmp = new THREE.Vector3();

      for (const m of meshes) {
        m.updateMatrixWorld(true);
        const g = m.geometry;
        const pAttr = g?.attributes?.position;
        if (!pAttr || pAttr.count < 3) continue;
        const vc = pAttr.count;
        const idx = g.index ? g.index.array : null;
        const tc = idx ? Math.floor(idx.length / 3) : Math.floor(vc / 3);
        parts.push({ m, pAttr, vc, idx, tc, vertOffset: totalVerts });
        totalVerts += vc;
        totalTris += tc;
      }
      assertArg(totalVerts >= 3 && totalTris >= 1, 'No valid geometry found in agentIds.');

      const mergedPos = new Float32Array(totalVerts * 3);
      const mergedIdx = new Uint32Array(totalTris * 3);
      let idxWrite = 0;
      for (const part of parts) {
        const mw = part.m.matrixWorld;
        const pa = part.pAttr;
        for (let i = 0; i < part.vc; i++) {
          vTmp.set(pa.getX(i), pa.getY(i), pa.getZ(i)).applyMatrix4(mw);
          const off = (part.vertOffset + i) * 3;
          mergedPos[off] = vTmp.x;
          mergedPos[off + 1] = vTmp.y;
          mergedPos[off + 2] = vTmp.z;
          minB.min(vTmp);
          maxB.max(vTmp);
        }
        if (part.idx) {
          for (let i = 0; i < part.tc * 3; i++) {
            mergedIdx[idxWrite++] = part.vertOffset + part.idx[i];
          }
        } else {
          for (let i = 0; i < part.tc * 3; i++) {
            mergedIdx[idxWrite++] = part.vertOffset + i;
          }
        }
      }

      const diag = minB.distanceTo(maxB) || 1.0;
      const voxelSize = Number.isFinite(Number(opts.voxelSize)) && Number(opts.voxelSize) > 0
        ? Number(opts.voxelSize)
        : Math.max(1e-4, diag * 0.018);

      const remeshed = voxelRemeshInWasm(mergedPos, mergedIdx, voxelSize);
      if (!remeshed || !remeshed.vertices || remeshed.vertices.length < 9) {
        throw new AgentError('E_INTERNAL', 'Rust WASM voxel remesh failed during mesh fusion.');
      }

      const smoothIters = Math.max(0, Math.min(12, Math.round(Number(opts.smoothIterations ?? 2))));
      if (smoothIters > 0) {
        taubinSmoothIndexed(remeshed.vertices, remeshed.indices, smoothIters);
      }

      let geom = new THREE.BufferGeometry();
      geom.setAttribute('position', new THREE.BufferAttribute(remeshed.vertices, 3));
      geom.setIndex(new THREE.BufferAttribute(remeshed.indices, 1));

      let islandsRemoved = 0;
      if (opts.removeIslands !== false) {
        const cleaned = removeMeshIslands(geom, {
          keepTopN: opts.keepTopN != null ? opts.keepTopN : Infinity,
          minVerts: Math.round(Number(opts.minIslandVerts ?? 16))
        });
        islandsRemoved = cleaned.islandsRemoved;
        if (cleaned.geometry !== geom) {
          geom.dispose();
          geom = cleaned.geometry;
        }
      }
      geom.computeVertexNormals();
      geom.computeBoundingBox();
      geom.computeBoundingSphere();

      if (opts.keepOriginals === false) {
        for (const m of meshes) {
          sm.removeObject(m, false);
        }
      }

      return spawnClayMesh(geom, { name: opts.name || 'Fused_Sculpt', ...opts }, {
        fusedCount: parts.length,
        voxelSize: Number(voxelSize.toFixed(5)),
        islandsRemoved,
        elapsedMs: Math.round(performance.now() - t0)
      });
    },

    voxelRemesh: async (agentId, options = {}) => {
      assertArg(options === undefined || options === null || (typeof options === 'object' && !Array.isArray(options)), 'options must be an object.');
      const mesh = ctx.mesh(agentId);
      const sculptMode = getSculptMode();
      if (!sculptMode) throw new AgentError('E_UNSUPPORTED', 'SculptMode is not initialized.');
      await initMeshKernel();
      ctx.assertActive?.();

      const wasActive = Boolean(sculptMode.isActive);
      const prevTarget = sculptMode.targetMesh;
      if (!wasActive || prevTarget !== mesh) {
        sculptMode.enter(mesh);
      }
      const voxelSize = Number(options?.voxelSize ?? 0.06);
      const okRemesh = sculptMode.voxelRemesh(voxelSize);
      if (!wasActive) {
        sculptMode.exit();
      } else if (prevTarget && prevTarget !== mesh) {
        sculptMode.enter(prevTarget);
      }
      ctx.changed();

      const geom = mesh.geometry;
      return {
        ok: Boolean(okRemesh),
        agentId: ctx.ids.assign(mesh),
        verts: geom.attributes.position?.count || 0,
        tris: Math.floor((geom.index?.count ?? geom.attributes.position?.count ?? 0) / 3),
        voxelSize: sculptMode.voxelSize
      };
    },

    subdivide: async (agentId, options = {}) => {
      assertArg(options === undefined || options === null || (typeof options === 'object' && !Array.isArray(options)), 'options must be an object.');
      const mesh = ctx.mesh(agentId);
      const levels = Math.max(1, Math.min(2, Math.round(Number(options?.levels ?? 1))));
      const smooth = options?.smooth !== false;
      const wasmReady = await initMeshKernel();
      ctx.assertActive?.();
      const oldGeom = mesh.geometry;
      const oldMask = mesh.userData?.sculptMask ? new Float32Array(mesh.userData.sculptMask) : null;

      let curGeom = oldGeom;
      let wasmUsed = false;

      if (wasmReady && curGeom.index) {
        for (let lv = 0; lv < levels; lv++) {
          const posAttr = curGeom.attributes.position;
          const posArr = posAttr.array instanceof Float32Array ? posAttr.array : new Float32Array(posAttr.array);
          const idxArr = curGeom.index.array;
          const sub = subdivideMesh(posArr, idxArr, smooth);
          if (!sub || !sub.vertices || sub.vertices.length < 9) {
            wasmUsed = false;
            curGeom = oldGeom;
            break;
          }
          const nextG = new THREE.BufferGeometry();
          nextG.setAttribute('position', new THREE.BufferAttribute(sub.vertices, 3));
          nextG.setIndex(new THREE.BufferAttribute(sub.indices, 1));
          nextG.computeVertexNormals();
          if (curGeom !== oldGeom) curGeom.dispose();
          curGeom = nextG;
          wasmUsed = true;
        }
      }

      if (!wasmUsed) {
        curGeom = subdivideCatmullClark(oldGeom, {
          levels,
          subdivisionType: smooth ? 'catmull-clark' : 'simple',
          uvSmooth: true
        });
      }

      mesh.geometry = curGeom;
      const newMask = new Float32Array(curGeom.attributes.position.count);
      if (!mesh.userData) mesh.userData = {};
      mesh.userData.sculptMask = newMask;
      syncSculptGeometryChange(mesh);

      if (sm) {
        const cmd = new SculptRemeshCommand(mesh, oldGeom, curGeom, oldMask, newMask, () => syncSculptGeometryChange(mesh));
        cmd.description = 'Agent Sculpt Subdivide';
        sm.executeCommand(cmd);
      }

      return {
        agentId: ctx.ids.assign(mesh),
        verts: curGeom.attributes.position.count,
        tris: Math.floor((curGeom.index?.count ?? curGeom.attributes.position.count) / 3),
        levels,
        wasmUsed
      };
    },

    smoothMesh: (agentId, options = {}) => {
      assertArg(options === undefined || options === null || (typeof options === 'object' && !Array.isArray(options)), 'options must be an object.');
      const t0 = performance.now();
      const mesh = ctx.mesh(agentId);
      const geom = mesh.geometry;
      const posAttr = geom?.attributes?.position;
      if (!posAttr) throw new AgentError('E_NOT_FOUND', 'Mesh has no position attribute.');
      if (!geom.index) throw new AgentError('E_INVALID_ARG', 'smoothMesh requires indexed geometry.');

      const opts = options || {};
      const iterations = Math.max(1, Math.min(20, Math.round(Number(opts.iterations ?? 3))));
      const lambda = Number.isFinite(Number(opts.lambda)) ? Number(opts.lambda) : 0.45;
      const mu = Number.isFinite(Number(opts.mu)) ? Number(opts.mu) : -0.47;

      const posArr = posAttr.array instanceof Float32Array ? posAttr.array : new Float32Array(posAttr.array);
      const oldPositions = new Float32Array(posArr);
      const vertCount = posAttr.count;

      let weights = null;
      let subset = null;
      if (opts.region && typeof opts.region === 'object') {
        const c = opts.region.center;
        const r = opts.region.radii;
        assertArg(Array.isArray(c) && c.length >= 3 && c.every(Number.isFinite), 'region.center must be [x,y,z].');
        assertArg(Array.isArray(r) && r.length >= 3 && r.every((v) => Number.isFinite(v) && v > 0), 'region.radii must be positive [rx,ry,rz].');
        const symX = Boolean(opts.region.symmetryX);
        weights = new Float32Array(vertCount);
        subset = [];
        for (let i = 0; i < vertCount; i++) {
          const vx = posArr[i * 3], vy = posArr[i * 3 + 1], vz = posArr[i * 3 + 2];
          let d = Math.hypot((vx - c[0]) / r[0], (vy - c[1]) / r[1], (vz - c[2]) / r[2]);
          if (symX && Math.abs(c[0]) > 1e-4) {
            const dSym = Math.hypot((vx + c[0]) / r[0], (vy - c[1]) / r[1], (vz - c[2]) / r[2]);
            if (dSym < d) d = dSym;
          }
          if (d < 1.0) {
            weights[i] = smoothstep(1.0, 0.25, d);
            subset.push(i);
          }
        }
      }

      taubinSmoothIndexed(posArr, geom.index.array, iterations, lambda, mu, weights, subset);

      if (!(posAttr.array instanceof Float32Array)) posAttr.array.set(posArr);
      posAttr.needsUpdate = true;
      syncSculptGeometryChange(mesh);

      if (sm && opts.recordUndo !== false) {
        const cmd = new SculptCommand(mesh, oldPositions, posArr, () => syncSculptGeometryChange(mesh));
        cmd.description = 'Agent Taubin Smooth';
        sm.executeCommand(cmd);
      }

      return {
        agentId: ctx.ids.assign(mesh),
        iterations,
        verticesAffected: subset ? subset.length : vertCount,
        elapsedMs: Math.round(performance.now() - t0)
      };
    },

    removeIslands: (agentId, options = {}) => {
      assertArg(options === undefined || options === null || (typeof options === 'object' && !Array.isArray(options)), 'options must be an object.');
      const mesh = ctx.mesh(agentId);
      const opts = options || {};
      const keepTopN = opts.keepTopN != null ? Math.max(1, Math.round(Number(opts.keepTopN))) : 1;
      const minVerts = Math.max(1, Math.round(Number(opts.minVerts ?? 24)));
      const oldGeom = mesh.geometry;
      const oldMask = mesh.userData?.sculptMask ? new Float32Array(mesh.userData.sculptMask) : null;

      const res = removeMeshIslands(oldGeom, { keepTopN, minVerts });
      if (res.islandsRemoved > 0 && res.geometry !== oldGeom) {
        mesh.geometry = res.geometry;
        const newMask = new Float32Array(res.afterVerts);
        if (!mesh.userData) mesh.userData = {};
        mesh.userData.sculptMask = newMask;
        syncSculptGeometryChange(mesh);
        if (sm && opts.recordUndo !== false) {
          const cmd = new SculptRemeshCommand(mesh, oldGeom, res.geometry, oldMask, newMask, () => syncSculptGeometryChange(mesh));
          cmd.description = 'Agent Remove Floating Islands';
          sm.executeCommand(cmd);
        }
      }

      return {
        agentId: ctx.ids.assign(mesh),
        beforeVerts: res.beforeVerts,
        afterVerts: res.afterVerts,
        componentsFound: res.componentsFound,
        keptComponents: res.keptComponents,
        islandsRemoved: res.islandsRemoved
      };
    },

    diagnose: (agentId) => {
      const mesh = ctx.mesh(agentId);
      return {
        agentId: ctx.ids.assign(mesh),
        name: mesh.name,
        ...diagnoseGeometry(mesh.geometry)
      };
    },

    strokeBatch: async (agentId, strokes, options = {}) => {
      assertArg(Array.isArray(strokes), 'strokes must be an array.');
      assertArg(strokes.length <= 10000, 'strokes batch cannot exceed 10,000 entries.');
      const t0 = performance.now();
      const mesh = ctx.mesh(agentId);
      const geom = mesh.geometry;
      const posAttr = geom?.attributes?.position;
      if (!posAttr) throw new AgentError('E_NOT_FOUND', 'Mesh has no position attribute.');

      const wasmReady = await initMeshKernel();
      ctx.assertActive?.();
      if (!geom.attributes.normal) geom.computeVertexNormals();
      const normAttr = geom.attributes.normal;
      const posArr = posAttr.array instanceof Float32Array ? posAttr.array : new Float32Array(posAttr.array);
      const normArr = normAttr?.array instanceof Float32Array ? normAttr.array : null;
      const oldPositions = new Float32Array(posArr);

      let maxRadius = 0.05;
      for (const s of strokes) {
        const r = Number(s?.radius ?? 0.2);
        if (Number.isFinite(r) && r > maxRadius) maxRadius = r;
      }
      const grid = new SpatialVertexGrid(posArr, maxRadius);
      const getCandidates = (s) => {
        const c = s.center || s.point || [0, 0, 0];
        const cx = Array.isArray(c) ? c[0] : (c.x || 0);
        const cy = Array.isArray(c) ? c[1] : (c.y || 0);
        const cz = Array.isArray(c) ? c[2] : (c.z || 0);
        return grid.querySphere(cx, cy, cz, Number(s.radius ?? 0.2));
      };

      let applied = 0;
      let modifiedVerts = 0;
      let wasmUsed = false;
      const sculptMode = getSculptMode();

      if (wasmReady) {
        const batchRes = sculptStrokeBatchInWasm({
          positions: posArr,
          normals: normArr,
          mask: mesh.userData?.sculptMask || null,
          strokes,
          getCandidates
        });
        if (batchRes) {
          applied = batchRes.applied;
          modifiedVerts = batchRes.modifiedVerts;
          wasmUsed = true;
        }
      }

      if (!wasmUsed && sculptMode?._evalBrushJS) {
        for (const s of strokes) {
          const brush = SCULPT_BRUSHES.includes(s?.brush) ? s.brush : 'draw';
          const c = s.center || s.point || [0, 0, 0];
          const n = s.normal || [0, 1, 0];
          const d = s.delta || [0, 0, 0];
          const mod = sculptMode._evalBrushJS({
            positions: posArr,
            normals: normArr,
            mask: mesh.userData?.sculptMask || null,
            basePositions: null,
            candidates: getCandidates(s),
            brush,
            center: Array.isArray(c) ? c : [c.x || 0, c.y || 0, c.z || 0],
            normal: Array.isArray(n) ? n : [n.x || 0, n.y || 0, n.z || 0],
            delta: Array.isArray(d) ? d : [d.x || 0, d.y || 0, d.z || 0],
            radius: Number(s.radius ?? 0.2),
            strength: Number(s.strength ?? 0.5),
            dir: s.dir != null ? Number(s.dir) : (s.invert ? -1.0 : 1.0)
          });
          if (mod > 0) {
            applied++;
            modifiedVerts += mod;
          }
        }
      }

      if (!(posAttr.array instanceof Float32Array)) {
        posAttr.array.set(posArr);
      }
      posAttr.needsUpdate = true;
      syncSculptGeometryChange(mesh);

      if (sm && options?.recordUndo !== false && modifiedVerts > 0) {
        const cmd = new SculptCommand(mesh, oldPositions, posArr, () => syncSculptGeometryChange(mesh));
        cmd.description = 'Agent Sculpt Stroke Batch';
        sm.executeCommand(cmd);
      }

      return {
        agentId: ctx.ids.assign(mesh),
        applied,
        modifiedVerts,
        wasmUsed,
        elapsedMs: Math.round(performance.now() - t0)
      };
    },

    strokePaths: async (agentId, paths, options = {}) => {
      assertArg(Array.isArray(paths), 'paths must be an array.');
      assertArg(paths.length <= 500, 'paths cannot exceed 500 entries per call.');
      const t0 = performance.now();
      const mesh = ctx.mesh(agentId);
      const geom = mesh.geometry;
      const posAttr = geom?.attributes?.position;
      if (!posAttr) throw new AgentError('E_NOT_FOUND', 'Mesh has no position attribute.');

      const wasmReady = await initMeshKernel();
      ctx.assertActive?.();
      if (!geom.attributes.normal) geom.computeVertexNormals();
      const normAttr = geom.attributes.normal;
      const posArr = posAttr.array instanceof Float32Array ? posAttr.array : new Float32Array(posAttr.array);
      const normArr = normAttr.array instanceof Float32Array ? normAttr.array : new Float32Array(normAttr.array);
      const oldPositions = new Float32Array(posArr);

      let maxRadius = 0.06;
      for (const p of paths) {
        const r0 = Number(p?.radius ?? 0.06);
        const r1 = Number(p?.radiusEnd ?? r0);
        if (Number.isFinite(r0) && r0 > maxRadius) maxRadius = r0;
        if (Number.isFinite(r1) && r1 > maxRadius) maxRadius = r1;
      }

      const defaultSymX = Boolean(options?.symmetryX);
      const relaxStrength = Math.max(0, Math.min(0.5, Number(options?.relaxStrength ?? 0)));

      const grid = new SpatialVertexGrid(posArr, Math.max(0.03, maxRadius));
      const findNearestSurface = (px, py, pz, searchR) => {
        let cands = grid.querySphere(px, py, pz, searchR);
        if (!cands.length) cands = grid.querySphere(px, py, pz, searchR * 2.5);
        if (!cands.length) return null;
        let bestVi = cands[0];
        let bestD2 = Infinity;
        for (let i = 0; i < cands.length; i++) {
          const vi = cands[i];
          const i3 = vi * 3;
          const dx = posArr[i3] - px;
          const dy = posArr[i3 + 1] - py;
          const dz = posArr[i3 + 2] - pz;
          const d2 = dx * dx + dy * dy + dz * dz;
          if (d2 < bestD2) {
            bestD2 = d2;
            bestVi = vi;
          }
        }
        const b3 = bestVi * 3;
        return {
          point: [posArr[b3], posArr[b3 + 1], posArr[b3 + 2]],
          normal: [normArr[b3], normArr[b3 + 1], normArr[b3 + 2]]
        };
      };

      const dabs = [];
      for (let pi = 0; pi < paths.length; pi++) {
        const p = paths[pi];
        if (!p || !Array.isArray(p.points) || p.points.length === 0) continue;
        const brush = SCULPT_BRUSHES.includes(p.brush) ? p.brush : 'draw';
        const rStart = Math.max(0.004, Number(p.radius ?? 0.06));
        const rEnd = p.radiusEnd != null && Number.isFinite(Number(p.radiusEnd))
          ? Math.max(0.004, Number(p.radiusEnd))
          : rStart;
        const baseStrength = Math.max(0.01, Math.min(1.0, Number(p.strength ?? 0.45)));
        const dir = p.invert ? -1.0 : 1.0;
        const symX = p.symmetryX !== undefined ? Boolean(p.symmetryX) : defaultSymX;
        const spacing = Math.max(0.12, Math.min(1.2, Number(p.spacing ?? 0.28)));
        const snap = p.snapToSurface !== false;
        const taper = p.taper !== false;
        const pullScale = Number.isFinite(Number(p.pullScale)) ? Number(p.pullScale) : 1.0;

        const pts = p.points;
        const cumLen = [0];
        for (let i = 1; i < pts.length; i++) {
          const d = Math.hypot(
            pts[i][0] - pts[i - 1][0],
            pts[i][1] - pts[i - 1][1],
            pts[i][2] - pts[i - 1][2]
          );
          cumLen.push(cumLen[i - 1] + d);
        }
        const totalLen = cumLen[cumLen.length - 1];
        const avgR = 0.5 * (rStart + rEnd);
        const stepLen = Math.max(0.005, avgR * spacing);
        const sampleCount = totalLen < 1e-5 ? 1 : Math.max(2, Math.min(160, Math.ceil(totalLen / stepLen) + 1));

        for (let si = 0; si < sampleCount; si++) {
          const t = sampleCount === 1 ? 0.5 : si / (sampleCount - 1);
          const targetS = t * totalLen;
          let seg = 0;
          while (seg < cumLen.length - 2 && cumLen[seg + 1] < targetS) seg++;
          const segLen = Math.max(1e-6, cumLen[seg + 1] - cumLen[seg]);
          const lt = pts.length === 1 ? 0 : Math.max(0, Math.min(1, (targetS - cumLen[seg]) / segLen));

          const pA = pts[seg];
          const pB = pts[Math.min(pts.length - 1, seg + 1)];
          const px = pA[0] + (pB[0] - pA[0]) * lt;
          const py = pA[1] + (pB[1] - pA[1]) * lt;
          const pz = pA[2] + (pB[2] - pA[2]) * lt;

          let tx = pB[0] - pA[0];
          let ty = pB[1] - pA[1];
          let tz = pB[2] - pA[2];
          const tLen = Math.hypot(tx, ty, tz);
          if (tLen > 1e-6) {
            tx /= tLen; ty /= tLen; tz /= tLen;
          }

          const localR = rStart + (rEnd - rStart) * t;
          const env = taper ? (0.35 + 0.65 * Math.sin(Math.PI * t)) : 1.0;
          const localStr = Math.max(0.02, Math.min(1.0, baseStrength * env));

          let cx = px, cy = py, cz = pz;
          let nx = 0, ny = 0, nz = 1;
          if (snap) {
            const hit = findNearestSurface(px, py, pz, Math.max(localR * 1.4, 0.08));
            if (hit) {
              [cx, cy, cz] = hit.point;
              [nx, ny, nz] = hit.normal;
            }
          } else {
            const l = Math.hypot(px, py, pz) || 1;
            nx = px / l; ny = py / l; nz = pz / l;
          }

          const delta = Array.isArray(p.pullDir) && p.pullDir.length >= 3
            ? [Number(p.pullDir[0]) * localR * localStr, Number(p.pullDir[1]) * localR * localStr, Number(p.pullDir[2]) * localR * localStr]
            : (brush === 'grab' || brush === 'snake_hook')
              ? [tx * localR * localStr * 0.55 * pullScale, ty * localR * localStr * 0.55 * pullScale, tz * localR * localStr * 0.55 * pullScale]
              : [0, 0, 0];

          dabs.push({ brush, center: [cx, cy, cz], normal: [nx, ny, nz], delta, radius: localR, strength: localStr, dir });
          if (symX && Math.abs(cx) > localR * 0.15) {
            dabs.push({
              brush,
              center: [-cx, cy, cz],
              normal: [-nx, ny, nz],
              delta: [-delta[0], delta[1], delta[2]],
              radius: localR,
              strength: localStr,
              dir
            });
          }
          if (dabs.length >= 24000) break;
        }
        if (dabs.length >= 24000) break;
      }

      const touchedSet = relaxStrength > 0 ? new Set() : null;
      const getCandidates = (s) => {
        const cands = grid.querySphere(s.center[0], s.center[1], s.center[2], s.radius);
        if (touchedSet) {
          for (let k = 0; k < cands.length; k++) touchedSet.add(cands[k]);
        }
        return cands;
      };
      let applied = 0;
      let modifiedVerts = 0;
      let wasmUsed = false;
      const sculptMode = getSculptMode();

      if (wasmReady && dabs.length > 0) {
        const batchRes = sculptStrokeBatchInWasm({
          positions: posArr,
          normals: normArr,
          mask: mesh.userData?.sculptMask || null,
          strokes: dabs,
          getCandidates
        });
        if (batchRes) {
          applied = batchRes.applied;
          modifiedVerts = batchRes.modifiedVerts;
          wasmUsed = true;
        }
      } else if (sculptMode?._evalBrushJS && dabs.length > 0) {
        for (const s of dabs) {
          const mod = sculptMode._evalBrushJS({
            positions: posArr,
            normals: normArr,
            mask: mesh.userData?.sculptMask || null,
            basePositions: null,
            candidates: getCandidates(s),
            brush: s.brush,
            center: s.center,
            normal: s.normal,
            delta: s.delta,
            radius: s.radius,
            strength: s.strength,
            dir: s.dir
          });
          if (mod > 0) {
            applied++;
            modifiedVerts += mod;
          }
        }
      }

      if (relaxStrength > 0 && touchedSet && touchedSet.size > 0 && geom.index) {
        taubinSmoothIndexed(
          posArr,
          geom.index.array,
          2,
          relaxStrength,
          -relaxStrength * 1.04,
          null,
          Array.from(touchedSet)
        );
      }

      if (!(posAttr.array instanceof Float32Array)) {
        posAttr.array.set(posArr);
      }
      posAttr.needsUpdate = true;
      syncSculptGeometryChange(mesh);

      if (sm && options?.recordUndo !== false && modifiedVerts > 0) {
        const cmd = new SculptCommand(mesh, oldPositions, posArr, () => syncSculptGeometryChange(mesh));
        cmd.description = 'Agent Sculpt Stroke Paths';
        sm.executeCommand(cmd);
      }

      return {
        agentId: ctx.ids.assign(mesh),
        pathsCount: paths.length,
        dabsExecuted: applied,
        modifiedVerts,
        wasmUsed,
        elapsedMs: Math.round(performance.now() - t0)
      };
    },

    guidedPass: async (agentId, targetId, options = {}) => {
      assertArg(options === undefined || options === null || (typeof options === 'object' && !Array.isArray(options)), 'options must be an object.');
      const t0 = performance.now();
      const srcMesh = ctx.mesh(agentId);
      const tgtMesh = ctx.mesh(targetId);
      const srcGeom = srcMesh.geometry;
      const tgtGeom = tgtMesh.geometry;
      const posAttr = srcGeom.attributes.position;
      if (!posAttr) throw new AgentError('E_NOT_FOUND', 'Source mesh has no positions.');

      const opts = options || {};
      const brush = SCULPT_BRUSHES.includes(opts.brush) ? opts.brush : 'draw';
      const radius = Math.max(0.005, Math.min(2.0, Number(opts.radius ?? 0.07)));
      const strength = Math.max(0.01, Math.min(1.0, Number(opts.strength ?? 0.35)));
      const passes = Math.max(1, Math.min(10, Math.round(Number(opts.passes ?? 2))));
      const maxStrokesPerPass = Math.max(16, Math.min(8000, Math.round(Number(opts.maxStrokesPerPass ?? 1800))));
      const errorThreshold = Math.max(1e-5, Number(opts.errorThreshold ?? 0.002));

      const wasmReady = await initMeshKernel();
      ctx.assertActive?.();
      const bvh = ensureBVH(tgtMesh);
      srcMesh.updateMatrixWorld(true);
      tgtMesh.updateMatrixWorld(true);

      const mSrcToTgt = new THREE.Matrix4().copy(tgtMesh.matrixWorld).invert().multiply(srcMesh.matrixWorld);
      const mTgtToSrc = new THREE.Matrix4().copy(mSrcToTgt).invert();

      if (!srcGeom.attributes.normal) srcGeom.computeVertexNormals();
      const posArr = posAttr.array instanceof Float32Array ? posAttr.array : new Float32Array(posAttr.array);
      const oldPositions = new Float32Array(posArr);
      const vertCount = (posArr.length / 3) | 0;

      const neighbors = (brush === 'smooth' || brush === 'crease')
        ? buildVertexNeighbors(vertCount, srcGeom.index ? srcGeom.index.array : null)
        : null;

      const ptTmp = new THREE.Vector3();
      const hitTmp = { point: new THREE.Vector3(), distance: 0, faceIndex: 0 };
      const tgtPtSrc = new THREE.Vector3();

      const measureMeanError = () => {
        let sum = 0;
        const stepSample = Math.max(1, Math.floor(vertCount / 4000));
        let cnt = 0;
        for (let i = 0; i < vertCount; i += stepSample) {
          ptTmp.set(posArr[i * 3], posArr[i * 3 + 1], posArr[i * 3 + 2]).applyMatrix4(mSrcToTgt);
          const hit = bvh.closestPointToPoint(ptTmp, hitTmp);
          if (hit) {
            tgtPtSrc.copy(hit.point).applyMatrix4(mTgtToSrc);
            sum += Math.hypot(tgtPtSrc.x - posArr[i * 3], tgtPtSrc.y - posArr[i * 3 + 1], tgtPtSrc.z - posArr[i * 3 + 2]);
            cnt++;
          }
        }
        return cnt > 0 ? sum / cnt : 0;
      };

      const meanErrorBefore = measureMeanError();
      const signedErrors = new Float32Array(vertCount);
      const driftVecs = new Float32Array(vertCount * 3);
      const roughnessScores = (brush === 'smooth' || brush === 'crease') ? new Float32Array(vertCount) : null;

      let totalStrokes = 0;
      let totalModifiedVerts = 0;
      let wasmUsed = false;
      const sculptMode = getSculptMode();

      const strideCell = Math.max(0.004, radius * 0.42);
      const invStride = 1.0 / strideCell;

      for (let passIdx = 0; passIdx < passes; passIdx++) {
        srcGeom.computeVertexNormals();
        const normAttr = srcGeom.attributes.normal;
        const normArr = normAttr.array instanceof Float32Array ? normAttr.array : new Float32Array(normAttr.array);

        for (let i = 0; i < vertCount; i++) {
          const vx = posArr[i * 3];
          const vy = posArr[i * 3 + 1];
          const vz = posArr[i * 3 + 2];
          ptTmp.set(vx, vy, vz).applyMatrix4(mSrcToTgt);
          const hit = bvh.closestPointToPoint(ptTmp, hitTmp);
          if (!hit) {
            signedErrors[i] = 0;
            driftVecs[i * 3] = 0;
            driftVecs[i * 3 + 1] = 0;
            driftVecs[i * 3 + 2] = 0;
            continue;
          }
          tgtPtSrc.copy(hit.point).applyMatrix4(mTgtToSrc);
          const dx = tgtPtSrc.x - vx;
          const dy = tgtPtSrc.y - vy;
          const dz = tgtPtSrc.z - vz;

          const nx = normArr[i * 3];
          const ny = normArr[i * 3 + 1];
          const nz = normArr[i * 3 + 2];
          const err = dx * nx + dy * ny + dz * nz;
          signedErrors[i] = err;

          driftVecs[i * 3] = dx - err * nx;
          driftVecs[i * 3 + 1] = dy - err * ny;
          driftVecs[i * 3 + 2] = dz - err * nz;
        }

        const candidatesIdx = [];
        if (roughnessScores && neighbors) {
          for (let i = 0; i < vertCount; i++) {
            const nbrs = neighbors[i];
            if (!nbrs.length) {
              roughnessScores[i] = 0;
              continue;
            }
            if (brush === 'smooth') {
              let sx = 0, sy = 0, sz = 0;
              for (let k = 0; k < nbrs.length; k++) {
                const j = nbrs[k] * 3;
                sx += posArr[j]; sy += posArr[j + 1]; sz += posArr[j + 2];
              }
              const inv = 1.0 / nbrs.length;
              const ldx = sx * inv - posArr[i * 3];
              const ldy = sy * inv - posArr[i * 3 + 1];
              const ldz = sz * inv - posArr[i * 3 + 2];
              roughnessScores[i] = Math.hypot(ldx, ldy, ldz);
            } else {
              let maxDiff = 0;
              const e0 = signedErrors[i];
              for (let k = 0; k < nbrs.length; k++) {
                const d = Math.abs(signedErrors[nbrs[k]] - e0);
                if (d > maxDiff) maxDiff = d;
              }
              roughnessScores[i] = maxDiff + Math.abs(e0) * 0.5;
            }
          }
        }

        for (let i = 0; i < vertCount; i++) {
          let score = 0;
          if (brush === 'smooth') {
            score = roughnessScores ? roughnessScores[i] : Math.abs(signedErrors[i]);
            if (score > errorThreshold * 0.25) candidatesIdx.push([score, i]);
          } else if (brush === 'grab') {
            const dLen = Math.hypot(driftVecs[i * 3], driftVecs[i * 3 + 1], driftVecs[i * 3 + 2]);
            const totalLen = Math.hypot(
              driftVecs[i * 3] + signedErrors[i] * normArr[i * 3],
              driftVecs[i * 3 + 1] + signedErrors[i] * normArr[i * 3 + 1],
              driftVecs[i * 3 + 2] + signedErrors[i] * normArr[i * 3 + 2]
            );
            score = Math.max(dLen, totalLen * 0.7);
            if (score > errorThreshold) candidatesIdx.push([score, i]);
          } else if (brush === 'crease') {
            score = roughnessScores ? roughnessScores[i] : Math.abs(signedErrors[i]);
            if (Math.abs(signedErrors[i]) > errorThreshold && score > errorThreshold * 0.6) {
              candidatesIdx.push([score, i]);
            }
          } else {
            score = Math.abs(signedErrors[i]);
            if (score > errorThreshold) candidatesIdx.push([score, i]);
          }
        }

        if (!candidatesIdx.length) break;
        candidatesIdx.sort((a, b) => b[0] - a[0]);

        const occupied = new Set();
        const strokes = [];
        for (let k = 0; k < candidatesIdx.length && strokes.length < maxStrokesPerPass; k++) {
          const vi = candidatesIdx[k][1];
          const px = posArr[vi * 3];
          const py = posArr[vi * 3 + 1];
          const pz = posArr[vi * 3 + 2];
          const cellKey = `${Math.floor(px * invStride)},${Math.floor(py * invStride)},${Math.floor(pz * invStride)}`;
          if (occupied.has(cellKey)) continue;
          occupied.add(cellKey);

          const nx = normArr[vi * 3];
          const ny = normArr[vi * 3 + 1];
          const nz = normArr[vi * 3 + 2];
          const err = signedErrors[vi];

          if (brush === 'grab') {
            const gx = driftVecs[vi * 3] + err * nx * 0.65;
            const gy = driftVecs[vi * 3 + 1] + err * ny * 0.65;
            const gz = driftVecs[vi * 3 + 2] + err * nz * 0.65;
            const gain = Math.min(1.0, strength);
            strokes.push({
              brush: 'grab',
              center: [px, py, pz],
              normal: [nx, ny, nz],
              delta: [gx * gain, gy * gain, gz * gain],
              radius,
              strength,
              dir: 1.0
            });
          } else if (brush === 'smooth') {
            strokes.push({
              brush: 'smooth',
              center: [px, py, pz],
              normal: [nx, ny, nz],
              delta: [0, 0, 0],
              radius,
              strength,
              dir: 1.0
            });
          } else {
            const absErr = Math.abs(err);
            const denom = Math.max(radius * 0.15, 0.004);
            const calStrength = Math.max(0.05, Math.min(strength, absErr / denom));
            strokes.push({
              brush,
              center: [px, py, pz],
              normal: [nx, ny, nz],
              delta: [0, 0, 0],
              radius,
              strength: calStrength,
              dir: err >= 0 ? 1.0 : -1.0
            });
          }
        }

        if (!strokes.length) break;

        const grid = new SpatialVertexGrid(posArr, radius);
        const getCandidates = (s) => grid.querySphere(s.center[0], s.center[1], s.center[2], s.radius);

        if (wasmReady) {
          const batchRes = sculptStrokeBatchInWasm({
            positions: posArr,
            normals: normArr,
            mask: srcMesh.userData?.sculptMask || null,
            strokes,
            getCandidates
          });
          if (batchRes) {
            totalStrokes += batchRes.applied;
            totalModifiedVerts += batchRes.modifiedVerts;
            wasmUsed = true;
          }
        } else if (sculptMode?._evalBrushJS) {
          for (const s of strokes) {
            const mod = sculptMode._evalBrushJS({
              positions: posArr,
              normals: normArr,
              mask: srcMesh.userData?.sculptMask || null,
              basePositions: null,
              candidates: getCandidates(s),
              brush: s.brush,
              center: s.center,
              normal: s.normal,
              delta: s.delta,
              radius: s.radius,
              strength: s.strength,
              dir: s.dir
            });
            if (mod > 0) {
              totalStrokes++;
              totalModifiedVerts += mod;
            }
          }
        }
      }

      if (!(posAttr.array instanceof Float32Array)) {
        posAttr.array.set(posArr);
      }
      posAttr.needsUpdate = true;
      syncSculptGeometryChange(srcMesh);

      if (sm && totalModifiedVerts > 0) {
        const cmd = new SculptCommand(srcMesh, oldPositions, posArr, () => syncSculptGeometryChange(srcMesh));
        cmd.description = `Agent Guided Sculpt (${brush})`;
        sm.executeCommand(cmd);
      }

      const meanErrorAfter = measureMeanError();
      return {
        agentId: ctx.ids.assign(srcMesh),
        targetId: ctx.ids.assign(tgtMesh),
        brush,
        radius,
        passes,
        strokesExecuted: totalStrokes,
        modifiedVerts: totalModifiedVerts,
        meanErrorBefore: Number(meanErrorBefore.toFixed(5)),
        meanErrorAfter: Number(meanErrorAfter.toFixed(5)),
        wasmUsed,
        elapsedMs: Math.round(performance.now() - t0)
      };
    },

    shrinkwrap: async (sourceId, targetId, options = {}) => {
      assertArg(options === undefined || options === null || (typeof options === 'object' && !Array.isArray(options)), 'options must be an object.');
      const srcMesh = ctx.mesh(sourceId);
      const tgtMesh = ctx.mesh(targetId);
      const opts = options || {};
      const mode = String(opts.mode || 'nearest_surface');
      const offset = Number(opts.offset ?? 0);
      const mix = Math.max(0, Math.min(1, Number(opts.mix ?? 1.0)));

      srcMesh.updateMatrixWorld(true);
      tgtMesh.updateMatrixWorld(true);
      const rel = new THREE.Matrix4().copy(srcMesh.matrixWorld).invert().multiply(tgtMesh.matrixWorld);

      const oldGeom = srcMesh.geometry;
      const oldPos = new Float32Array(oldGeom.attributes.position.array);

      const wrapped = shrinkwrapMesh(oldGeom, {
        targetGeometry: tgtMesh.geometry,
        mode,
        offset,
        _relativeMatrix: Array.from(rel.elements)
      });

      const wrappedPos = wrapped.attributes.position.array;
      if (mix < 1.0 && wrappedPos.length === oldPos.length) {
        for (let i = 0; i < wrappedPos.length; i++) {
          wrappedPos[i] = oldPos[i] + (wrappedPos[i] - oldPos[i]) * mix;
        }
      }

      if (wrappedPos.length === oldGeom.attributes.position.array.length) {
        oldGeom.attributes.position.array.set(wrappedPos);
        oldGeom.attributes.position.needsUpdate = true;
        wrapped.dispose();
        syncSculptGeometryChange(srcMesh);
        if (sm) {
          const cmd = new SculptCommand(srcMesh, oldPos, new Float32Array(oldGeom.attributes.position.array), () => syncSculptGeometryChange(srcMesh));
          cmd.description = 'Agent Shrinkwrap';
          sm.executeCommand(cmd);
        }
      } else {
        const oldMask = srcMesh.userData?.sculptMask ? new Float32Array(srcMesh.userData.sculptMask) : null;
        srcMesh.geometry = wrapped;
        const newMask = new Float32Array(wrapped.attributes.position.count);
        if (!srcMesh.userData) srcMesh.userData = {};
        srcMesh.userData.sculptMask = newMask;
        syncSculptGeometryChange(srcMesh);
        if (sm) {
          const cmd = new SculptRemeshCommand(srcMesh, oldGeom, wrapped, oldMask, newMask, () => syncSculptGeometryChange(srcMesh));
          cmd.description = 'Agent Shrinkwrap';
          sm.executeCommand(cmd);
        }
      }

      return {
        agentId: ctx.ids.assign(srcMesh),
        targetId: ctx.ids.assign(tgtMesh),
        verts: srcMesh.geometry.attributes.position.count,
        tris: Math.floor((srcMesh.geometry.index?.count ?? srcMesh.geometry.attributes.position.count) / 3),
        mode,
        mix
      };
    }
  };

  const finalizeVertexColorMaterials = (mesh, opts = {}) => {
    const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
    const nextMats = mats.map((m) => {
      const next = m ? m.clone() : new THREE.MeshStandardMaterial();
      next.color = new THREE.Color(0xffffff);
      next.vertexColors = true;
      if (opts.roughness !== undefined && Number.isFinite(Number(opts.roughness))) {
        next.roughness = Number(opts.roughness);
      }
      if (opts.metalness !== undefined && Number.isFinite(Number(opts.metalness))) {
        next.metalness = Number(opts.metalness);
      }
      next.needsUpdate = true;
      ctx.materials.assign(next);
      return next;
    });
    ctx.setMaterials(mesh, nextMats);
    ctx.changed();
  };

  const paint = {
    dirtyVertexColors: (agentId, options = {}) => {
      assertArg(options === undefined || options === null || (typeof options === 'object' && !Array.isArray(options)), 'options must be an object.');
      const mesh = ctx.mesh(agentId);
      const strength = Math.max(0, Math.min(1, Number(options?.strength ?? 0.65)));
      const contrast = Math.max(0.2, Math.min(3.0, Number(options?.contrast ?? 1.25)));
      const res = computeDirtyVertexColors(mesh, { strength, contrast });
      if (!res) throw new AgentError('E_INVALID_ARG', 'Failed to compute dirty vertex colors.');
      ctx.changed();
      return {
        agentId: ctx.ids.assign(mesh),
        verts: mesh.geometry.attributes.position.count,
        strength,
        contrast
      };
    },

    projectGuideColors: async (agentId, options = {}) => {
      assertArg(options && typeof options === 'object' && !Array.isArray(options), 'options must be an object.');
      assertArg(typeof options.imageUrl === 'string' && options.imageUrl.trim().length > 0, 'imageUrl is required.');
      const mesh = ctx.mesh(agentId);
      const geom = mesh.geometry;
      const img = await loadImageElement(options.imageUrl.trim(), ctx.execCtx?.signal);
      ctx.assertActive?.();
      if (ctx.mesh(agentId) !== mesh || mesh.geometry !== geom) {
        throw new AgentError('E_TX_CONFLICT', 'Guide target changed while loading the image.');
      }
      const w = img.naturalWidth || img.width;
      const h = img.naturalHeight || img.height;
      const canvas = document.createElement('canvas');
      canvas.width = w;
      canvas.height = h;
      const g2d = canvas.getContext('2d');
      g2d.drawImage(img, 0, 0, w, h);
      const imgData = g2d.getImageData(0, 0, w, h).data;

      const apply = () => {
        const pos = geom.attributes.position;
        if (!pos) throw new AgentError('E_NOT_FOUND', 'Mesh has no positions.');
        if (!geom.attributes.normal) geom.computeVertexNormals();
        const nrm = geom.attributes.normal;

        geom.computeBoundingBox();
        const bb = geom.boundingBox;
        const b = options.bounds || {};
        const minX = Number.isFinite(Number(b.minX)) ? Number(b.minX) : bb.min.x;
        const maxX = Number.isFinite(Number(b.maxX)) ? Number(b.maxX) : bb.max.x;
        const minY = Number.isFinite(Number(b.minY)) ? Number(b.minY) : bb.min.y;
        const maxY = Number.isFinite(Number(b.maxY)) ? Number(b.maxY) : bb.max.y;
        const spanX = Math.max(1e-5, maxX - minX);
        const spanY = Math.max(1e-5, maxY - minY);

        const backArr = Array.isArray(options.backColor) && options.backColor.length >= 3
          ? options.backColor.map(Number)
          : [0.16, 0.16, 0.17];
        const backLin = [srgbToLinear(backArr[0]), srgbToLinear(backArr[1]), srgbToLinear(backArr[2])];
        const ridgeHighlight = Number.isFinite(Number(options.ridgeHighlight)) ? Number(options.ridgeHighlight) : 0.06;

        if (mesh.userData) {
          delete mesh.userData.__sculptOrigColorArray;
          delete mesh.userData.__sculptOrigVertexColors;
        }

        const ensured = ensureVertexColorAttribute(mesh, true);
        if (!ensured) throw new AgentError('E_INVALID_ARG', 'Failed to initialize vertex color attribute.');
        const colAttr = ensured.attr;
        const colArr = colAttr.array;

        const sampleBilinearLin = (u, v) => {
          const px = Math.max(0, Math.min(w - 1.001, u * (w - 1)));
          const py = Math.max(0, Math.min(h - 1.001, (1.0 - v) * (h - 1)));
          const x0 = Math.floor(px), y0 = Math.floor(py);
          const x1 = Math.min(w - 1, x0 + 1), y1 = Math.min(h - 1, y0 + 1);
          const fx = px - x0, fy = py - y0;
          const i00 = (y0 * w + x0) * 4, i10 = (y0 * w + x1) * 4;
          const i01 = (y1 * w + x0) * 4, i11 = (y1 * w + x1) * 4;
          const out = [0, 0, 0];
          for (let c = 0; c < 3; c++) {
            const top = imgData[i00 + c] * (1 - fx) + imgData[i10 + c] * fx;
            const bot = imgData[i01 + c] * (1 - fx) + imgData[i11 + c] * fx;
            out[c] = srgbToLinear((top * (1 - fy) + bot * fy) / 255.0);
          }
          return out;
        };

        const zMid = 0.5 * (bb.min.z + bb.max.z);
        const zHalf = Math.max(1e-4, 0.5 * (bb.max.z - bb.min.z));

        for (let i = 0; i < pos.count; i++) {
          const x = pos.getX(i), y = pos.getY(i), z = pos.getZ(i);
          const nz = nrm.getZ(i), ny = nrm.getY(i);
          const u = Math.max(0, Math.min(1, (x - minX) / spanX));
          const v = Math.max(0, Math.min(1, (y - minY) / spanY));
          const frontCol = sampleBilinearLin(u, v);

          const zNorm = (z - zMid) / zHalf;
          const wFront = smoothstep(-0.22, 0.38, nz) * smoothstep(-0.35, 0.25, zNorm);

          // Subtle upward rim/ridge tonal variation on back-facing regions
          const backShade = Math.max(0.4, 1.0 + ridgeHighlight * ny);
          const br = backLin[0] * backShade;
          const bg = backLin[1] * backShade;
          const bbCol = backLin[2] * backShade;

          const off = i * 3;
          colArr[off] = br + (frontCol[0] - br) * wFront;
          colArr[off + 1] = bg + (frontCol[1] - bg) * wFront;
          colArr[off + 2] = bbCol + (frontCol[2] - bbCol) * wFront;
        }

        colAttr.needsUpdate = true;

        const cavityStrength = Math.max(0, Math.min(1, Number(options.cavityStrength ?? 0.55)));
        const cavityContrast = Math.max(0.2, Math.min(3.0, Number(options.cavityContrast ?? 1.35)));
        if (cavityStrength > 0) {
          computeDirtyVertexColors(mesh, { strength: cavityStrength, contrast: cavityContrast });
        }
        finalizeVertexColorMaterials(mesh, options);

        return {
          agentId: ctx.ids.assign(mesh),
          verts: pos.count,
          imageSize: [w, h],
          cavityStrength
        };
      };
      return ctx.mutate ? ctx.mutate('Project guide colors', apply, { deep: true, targetObjects: [mesh] }) : apply();
    },

    curvatureTint: (agentId, options = {}) => {
      assertArg(options === undefined || options === null || (typeof options === 'object' && !Array.isArray(options)), 'options must be an object.');
      const mesh = ctx.mesh(agentId);
      const geom = mesh.geometry;
      const pos = geom.attributes.position;
      if (!pos) throw new AgentError('E_NOT_FOUND', 'Mesh has no positions.');
      if (!geom.attributes.normal) geom.computeVertexNormals();
      const nrm = geom.attributes.normal;
      const vertCount = pos.count;

      if (mesh.userData) {
        delete mesh.userData.__sculptOrigColorArray;
        delete mesh.userData.__sculptOrigVertexColors;
      }

      const ensured = ensureVertexColorAttribute(mesh, true);
      if (!ensured) throw new AgentError('E_INVALID_ARG', 'Failed to initialize vertex colors.');
      const colAttr = ensured.attr;
      const colArr = colAttr.array;

      const neighbors = buildVertexNeighbors(vertCount, geom.index ? geom.index.array : null);
      const kappaRaw = new Float32Array(vertCount);

      for (let i = 0; i < vertCount; i++) {
        const nbrs = neighbors[i];
        if (!nbrs.length) continue;
        const px = pos.getX(i), py = pos.getY(i), pz = pos.getZ(i);
        let sx = 0, sy = 0, sz = 0, edgeSum = 0;
        for (let k = 0; k < nbrs.length; k++) {
          const j = nbrs[k];
          const nx = pos.getX(j), ny = pos.getY(j), nz = pos.getZ(j);
          sx += nx; sy += ny; sz += nz;
          edgeSum += Math.hypot(nx - px, ny - py, nz - pz);
        }
        const inv = 1.0 / nbrs.length;
        const avgEdge = Math.max(1e-5, edgeSum * inv);
        const dot = (sx * inv - px) * nrm.getX(i) + (sy * inv - py) * nrm.getY(i) + (sz * inv - pz) * nrm.getZ(i);
        kappaRaw[i] = -dot / avgEdge;
      }

      const kappa = new Float32Array(vertCount);
      for (let i = 0; i < vertCount; i++) {
        const nbrs = neighbors[i];
        if (!nbrs.length) { kappa[i] = kappaRaw[i]; continue; }
        let sum = kappaRaw[i] * 2.0;
        for (let k = 0; k < nbrs.length; k++) sum += kappaRaw[nbrs[k]];
        kappa[i] = sum / (nbrs.length + 2.0);
      }

      const opts = options || {};
      const cCrevice = (Array.isArray(opts.creviceColor) && opts.creviceColor.length >= 3)
        ? opts.creviceColor.map(Number) : [0.04, 0.04, 0.05];
      const cMid = (Array.isArray(opts.midColor) && opts.midColor.length >= 3)
        ? opts.midColor.map(Number) : [0.16, 0.165, 0.18];
      const cRidge = (Array.isArray(opts.ridgeColor) && opts.ridgeColor.length >= 3)
        ? opts.ridgeColor.map(Number) : [0.36, 0.37, 0.40];
      const kRange = Math.max(0.04, Number(opts.curvatureRange ?? 0.22));
      const regions = Array.isArray(opts.regions) ? opts.regions : [];

      const lCrev = cCrevice.map(srgbToLinear);
      const lMid = cMid.map(srgbToLinear);
      const lRidge = cRidge.map(srgbToLinear);

      for (let i = 0; i < vertCount; i++) {
        const k = kappa[i];
        let r, g, b;
        if (k < 0) {
          const t = smoothstep(-kRange, 0.0, k);
          r = lCrev[0] + (lMid[0] - lCrev[0]) * t;
          g = lCrev[1] + (lMid[1] - lCrev[1]) * t;
          b = lCrev[2] + (lMid[2] - lCrev[2]) * t;
        } else {
          const t = smoothstep(0.0, kRange, k);
          r = lMid[0] + (lRidge[0] - lMid[0]) * t;
          g = lMid[1] + (lRidge[1] - lMid[1]) * t;
          b = lMid[2] + (lRidge[2] - lMid[2]) * t;
        }

        const vx = pos.getX(i), vy = pos.getY(i), vz = pos.getZ(i);
        for (let ri = 0; ri < regions.length; ri++) {
          const reg = regions[ri];
          if (!reg?.center || !reg?.radii || !reg?.color) continue;
          const [cx, cy, cz] = reg.center;
          const [rx, ry, rz] = reg.radii;
          const rStr = Number(reg.strength ?? 0.85);
          const regLin = reg.color.map(srgbToLinear);
          const checkSide = (sx) => {
            const d = Math.hypot((vx - sx) / rx, (vy - cy) / ry, (vz - cz) / rz);
            if (d < 1.0) {
              const w = smoothstep(1.0, 0.28, d) * rStr;
              r = r + (regLin[0] - r) * w;
              g = g + (regLin[1] - g) * w;
              b = b + (regLin[2] - b) * w;
            }
          };
          checkSide(cx);
          if (reg.symmetryX && Math.abs(cx) > 1e-4) checkSide(-cx);
        }

        const off = i * 3;
        colArr[off] = r;
        colArr[off + 1] = g;
        colArr[off + 2] = b;
      }

      colAttr.needsUpdate = true;

      const cavityStrength = Math.max(0, Math.min(1, Number(opts.cavityStrength ?? 0.45)));
      const cavityContrast = Math.max(0.2, Math.min(3.0, Number(opts.cavityContrast ?? 1.25)));
      if (cavityStrength > 0) {
        computeDirtyVertexColors(mesh, { strength: cavityStrength, contrast: cavityContrast });
      }
      finalizeVertexColorMaterials(mesh, opts);

      return {
        agentId: ctx.ids.assign(mesh),
        verts: vertCount,
        regionsApplied: regions.length,
        cavityStrength
      };
    },

    strokePaths: (agentId, paths, options = {}) => {
      assertArg(Array.isArray(paths), 'paths must be an array.');
      assertArg(paths.length <= 500, 'paths cannot exceed 500 entries per call.');
      const t0 = performance.now();
      const mesh = ctx.mesh(agentId);
      const geom = mesh.geometry;
      const posAttr = geom?.attributes?.position;
      if (!posAttr) throw new AgentError('E_NOT_FOUND', 'Mesh has no positions.');

      if (mesh.userData) {
        delete mesh.userData.__sculptOrigColorArray;
        delete mesh.userData.__sculptOrigVertexColors;
      }
      const ensured = ensureVertexColorAttribute(mesh, false);
      if (!ensured) throw new AgentError('E_INVALID_ARG', 'Failed to initialize vertex colors.');
      const colAttr = ensured.attr;
      const colArr = colAttr.array;
      const posArr = posAttr.array instanceof Float32Array ? posAttr.array : new Float32Array(posAttr.array);

      let maxRadius = 0.06;
      for (const p of paths) {
        const r = Number(p?.radius ?? 0.06);
        if (Number.isFinite(r) && r > maxRadius) maxRadius = r;
      }
      const grid = new SpatialVertexGrid(posArr, Math.max(0.02, maxRadius));
      const opts = options || {};
      const defaultSymX = Boolean(opts.symmetryX);
      const touched = new Set();
      let dabsApplied = 0;

      const blendColor = (off, cr, cg, cb, alpha, mode) => {
        const r0 = colArr[off], g0 = colArr[off + 1], b0 = colArr[off + 2];
        let rt = cr, gt = cg, bt = cb;
        if (mode === 'multiply') {
          rt = r0 * cr; gt = g0 * cg; bt = b0 * cb;
        } else if (mode === 'add') {
          rt = Math.min(1, r0 + cr); gt = Math.min(1, g0 + cg); bt = Math.min(1, b0 + cb);
        } else if (mode === 'overlay') {
          const ov = (b, f) => (b < 0.5 ? 2 * b * f : 1 - 2 * (1 - b) * (1 - f));
          rt = ov(r0, cr); gt = ov(g0, cg); bt = ov(b0, cb);
        }
        colArr[off] = r0 + (rt - r0) * alpha;
        colArr[off + 1] = g0 + (gt - g0) * alpha;
        colArr[off + 2] = b0 + (bt - b0) * alpha;
      };

      const paintDab = (cx, cy, cz, radius, strength, hardness, cr, cg, cb, mode) => {
        const cands = grid.querySphere(cx, cy, cz, radius);
        if (!cands.length) return;
        dabsApplied++;
        const hardStart = Math.max(0, Math.min(0.95, hardness));
        for (let k = 0; k < cands.length; k++) {
          const vi = cands[k];
          const i3 = vi * 3;
          const dist = Math.hypot(posArr[i3] - cx, posArr[i3 + 1] - cy, posArr[i3 + 2] - cz) / radius;
          if (dist >= 1.0) continue;
          const falloff = dist <= hardStart ? 1.0 : (1.0 - smoothstep(hardStart, 1.0, dist));
          const alpha = Math.max(0, Math.min(1, strength * falloff));
          if (alpha > 1e-4) {
            blendColor(i3, cr, cg, cb, alpha, mode);
            touched.add(vi);
          }
        }
      };

      for (let pi = 0; pi < paths.length; pi++) {
        const p = paths[pi];
        if (!p || !Array.isArray(p.points) || p.points.length === 0) continue;
        const rgb = parseColorRgb01(p.color ?? opts.color ?? '#ffffff');
        const lr = srgbToLinear(rgb[0]), lg = srgbToLinear(rgb[1]), lb = srgbToLinear(rgb[2]);
        const rStart = Math.max(0.003, Number(p.radius ?? 0.06));
        const rEnd = p.radiusEnd != null && Number.isFinite(Number(p.radiusEnd)) ? Math.max(0.003, Number(p.radiusEnd)) : rStart;
        const strength = Math.max(0.01, Math.min(1.0, Number(p.strength ?? opts.strength ?? 0.65)));
        const hardness = Math.max(0.0, Math.min(0.95, Number(p.hardness ?? opts.hardness ?? 0.4)));
        const mode = String(p.blendMode || opts.blendMode || 'mix').toLowerCase();
        const symX = p.symmetryX !== undefined ? Boolean(p.symmetryX) : defaultSymX;
        const spacing = Math.max(0.15, Math.min(1.2, Number(p.spacing ?? 0.32)));

        const pts = p.points;
        const cumLen = [0];
        for (let i = 1; i < pts.length; i++) {
          cumLen.push(cumLen[i - 1] + Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1], pts[i][2] - pts[i - 1][2]));
        }
        const totalLen = cumLen[cumLen.length - 1];
        const avgR = 0.5 * (rStart + rEnd);
        const stepLen = Math.max(0.004, avgR * spacing);
        const sampleCount = totalLen < 1e-5 ? 1 : Math.max(2, Math.min(200, Math.ceil(totalLen / stepLen) + 1));

        for (let si = 0; si < sampleCount; si++) {
          const t = sampleCount === 1 ? 0.5 : si / (sampleCount - 1);
          const targetS = t * totalLen;
          let seg = 0;
          while (seg < cumLen.length - 2 && cumLen[seg + 1] < targetS) seg++;
          const segLen = Math.max(1e-6, cumLen[seg + 1] - cumLen[seg]);
          const lt = pts.length === 1 ? 0 : Math.max(0, Math.min(1, (targetS - cumLen[seg]) / segLen));
          const pA = pts[seg], pB = pts[Math.min(pts.length - 1, seg + 1)];
          const cx = pA[0] + (pB[0] - pA[0]) * lt;
          const cy = pA[1] + (pB[1] - pA[1]) * lt;
          const cz = pA[2] + (pB[2] - pA[2]) * lt;
          const localR = rStart + (rEnd - rStart) * t;

          paintDab(cx, cy, cz, localR, strength, hardness, lr, lg, lb, mode);
          if (symX && Math.abs(cx) > localR * 0.1) {
            paintDab(-cx, cy, cz, localR, strength, hardness, lr, lg, lb, mode);
          }
        }
      }

      colAttr.needsUpdate = true;
      finalizeVertexColorMaterials(mesh, opts);

      return {
        agentId: ctx.ids.assign(mesh),
        pathsApplied: paths.length,
        dabsApplied,
        verticesTouched: touched.size,
        elapsedMs: Math.round(performance.now() - t0)
      };
    }
  };

  return { sculpt, paint };
}

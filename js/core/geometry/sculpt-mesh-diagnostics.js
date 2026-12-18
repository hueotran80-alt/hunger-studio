/**
 * @file sculpt-mesh-diagnostics.js
 * @description Pure geometry diagnostics, island removal, Taubin smoothing & color conversion helpers.
 * Zero DOM dependencies, zero js/agent/ imports.
 */
import * as THREE from 'three';

export function srgbToLinear(c01) {
  return c01 <= 0.04045 ? c01 / 12.92 : Math.pow((c01 + 0.055) / 1.055, 2.4);
}

export function parseColorRgb01(val) {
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

export function buildVertexNeighbors(vertCount, indices) {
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

export function taubinSmoothIndexed(positions, indices, iterations = 3, lambda = 0.45, mu = -0.47, weights = null, vertexSubset = null) {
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

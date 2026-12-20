/**
 * @file mesh-repair-topology.js
 * @description Pure triangle topology helpers for `mesh-repair.js` (Track 4.5D-1 / Gap #4a):
 * degenerate triangle filtering, seam-aware welding, group-preserving island removal,
 * simple boundary hole filling, and typed-array/morph attribute compaction.
 */

import { Vector3 } from 'three';

function quantize(v, invTol) {
  return Math.round(v * invTol) || 0;
}

export function isFloatTypedArray(Ctor) {
  return Ctor === Float32Array || Ctor === Float64Array;
}

// Preserve hard normals, weights, custom channels and morphs even when UV welding is requested.
export function weldChannels(geometry, preserveUvSeams) {
  const channels = Object.entries(geometry.attributes)
    .filter(([name]) => name !== 'position' && (preserveUvSeams || !/^uv[0-9]*$/.test(name)))
    .map(([, attr]) => attr);
  return channels.concat(Object.values(geometry.morphAttributes).flat());
}

function compatible(channels, i, j) {
  for (const { array, itemSize } of channels) {
    for (let c = 0; c < itemSize; c++) {
      if (array[i * itemSize + c] !== array[j * itemSize + c]) return false;
    }
  }
  return true;
}

// WASM returns dense cluster IDs, not offsets into the source attributes.
export function sourceRepresentatives(map, channels) {
  const first = new Int32Array(map.length).fill(-1);
  const source = new Uint32Array(map.length);
  for (let i = 0; i < map.length; i++) {
    const cluster = map[i];
    if (cluster >= map.length) return null;
    if (first[cluster] < 0) first[cluster] = i;
    else if (!compatible(channels, i, first[cluster])) return null;
    source[i] = first[cluster];
  }
  return source;
}

export function filterDegenerateTris(posArr, triVerts, triMats, eps) {
  const triCount = Math.floor(triVerts.length / 3);
  const outV = [];
  const outM = triMats ? [] : null;
  const twiceEps = eps * 2;
  let removed = 0;
  for (let t = 0; t < triCount; t++) {
    const a = triVerts[t * 3];
    const b = triVerts[t * 3 + 1];
    const c = triVerts[t * 3 + 2];
    if (a === b || b === c || c === a) { removed++; continue; }
    const ax = posArr[a * 3], ay = posArr[a * 3 + 1], az = posArr[a * 3 + 2];
    const e1x = posArr[b * 3] - ax, e1y = posArr[b * 3 + 1] - ay, e1z = posArr[b * 3 + 2] - az;
    const e2x = posArr[c * 3] - ax, e2y = posArr[c * 3 + 1] - ay, e2z = posArr[c * 3 + 2] - az;
    const cx = e1y * e2z - e1z * e2y;
    const cy = e1z * e2x - e1x * e2z;
    const cz = e1x * e2y - e1y * e2x;
    if (Math.hypot(cx, cy, cz) <= twiceEps) { removed++; continue; }
    outV.push(a, b, c);
    if (outM) outM.push(triMats[t]);
  }
  return { triVerts: new Uint32Array(outV), triMats: outM ? new Int32Array(outM) : null, removed };
}

// Match mesh_kernel_weld's f32 tolerance, floor grid and neighbour traversal order.
export function weldVerticesSeamAware(geometry, triVerts, tolerance, channels) {
  const pos = geometry.attributes.position;
  const tol = Math.fround(tolerance), inv = 1 / tol;
  const grid = new Map(), map = new Uint32Array(pos.count);
  let welded = 0;
  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i), y = pos.getY(i), z = pos.getZ(i);
    const cx = Math.floor(x * inv), cy = Math.floor(y * inv), cz = Math.floor(z * inv);
    let match = -1;
    search: for (let dz = -1; dz <= 1; dz++) {
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          const candidates = grid.get([cx + dx, cy + dy, cz + dz].join(','));
          if (!candidates) continue;
          for (const j of candidates) {
            const d2 = (pos.getX(j)-x)**2 + (pos.getY(j)-y)**2 + (pos.getZ(j)-z)**2;
            if (d2 <= tol * tol && compatible(channels, i, j)) { match = j; break search; }
          }
        }
      }
    }
    if (match < 0) {
      const key = [cx, cy, cz].join(',');
      if (!grid.has(key)) grid.set(key, []);
      grid.get(key).push(i);
      map[i] = i;
    } else { map[i] = match; welded++; }
  }
  return { triVerts: triVerts.map(i => map[i]), welded };
}

export function removeSmallIslandsPreservingGroups(vertCount, triVerts, triMats, minVerts, keepTopN, posArr = null, weldTolerance = 1e-4) {
  const triCount = Math.floor(triVerts.length / 3);
  if (triCount <= 1) return { triVerts, triMats, removedIslands: 0 };
  const parent = new Int32Array(vertCount);
  const rank = new Uint8Array(vertCount);
  for (let i = 0; i < vertCount; i++) parent[i] = i;
  const find = (x) => {
    let r = x;
    while (parent[r] !== r) r = parent[r];
    let cur = x;
    while (cur !== r) { const nxt = parent[cur]; parent[cur] = r; cur = nxt; }
    return r;
  };
  const unite = (a, b) => {
    const ra = find(a), rb = find(b);
    if (ra === rb) return;
    if (rank[ra] < rank[rb]) parent[ra] = rb;
    else if (rank[ra] > rank[rb]) parent[rb] = ra;
    else { parent[rb] = ra; rank[ra]++; }
  };
  for (let t = 0; t < triCount; t++) {
    unite(triVerts[t * 3], triVerts[t * 3 + 1]);
    unite(triVerts[t * 3 + 1], triVerts[t * 3 + 2]);
  }
  // Keep faces meeting across UV/material seams in the same 3D connected component.
  if (posArr && weldTolerance > 0) {
    const invTol = 1 / Math.max(1e-9, weldTolerance);
    const posRep = new Map();
    const used = new Set();
    for (let i = 0; i < triVerts.length; i++) used.add(triVerts[i]);
    for (const v of used) {
      const k = `${quantize(posArr[v * 3], invTol)},${quantize(posArr[v * 3 + 1], invTol)},${quantize(posArr[v * 3 + 2], invTol)}`;
      const prev = posRep.get(k);
      if (prev === undefined) posRep.set(k, v);
      else unite(v, prev);
    }
  }
  const compVerts = new Map();
  const seen = new Set();
  for (let t = 0; t < triCount; t++) {
    for (let k = 0; k < 3; k++) {
      const v = triVerts[t * 3 + k];
      if (!seen.has(v)) {
        seen.add(v);
        const r = find(v);
        compVerts.set(r, (compVerts.get(r) || 0) + 1);
      }
    }
  }
  const comps = [...compVerts.entries()].map(([root, verts]) => ({ root, verts })).sort((a, b) => b.verts - a.verts);
  if (comps.length <= 1) return { triVerts, triMats, removedIslands: 0 };
  const keepRoots = new Set();
  for (let i = 0; i < comps.length; i++) {
    if (i === 0) keepRoots.add(comps[i].root);
    else if (keepRoots.size < keepTopN && comps[i].verts >= minVerts) keepRoots.add(comps[i].root);
  }
  const removedIslands = comps.length - keepRoots.size;
  if (removedIslands <= 0) return { triVerts, triMats, removedIslands: 0 };
  const outV = [];
  const outM = triMats ? [] : null;
  for (let t = 0; t < triCount; t++) {
    if (!keepRoots.has(find(triVerts[t * 3]))) continue;
    outV.push(triVerts[t * 3], triVerts[t * 3 + 1], triVerts[t * 3 + 2]);
    if (outM) outM.push(triMats[t]);
  }
  return { triVerts: new Uint32Array(outV), triMats: outM ? new Int32Array(outM) : null, removedIslands };
}

function edgeKey(u, v) {
  return u < v ? `${u}:${v}` : `${v}:${u}`;
}

// A centroid fan is safe for a convex planar opening. Reject ambiguous loops,
// including the exterior perimeter of an already triangulated flat surface.
function safeFan(loop, outgoing, position, eps) {
  const point = i => new Vector3().fromBufferAttribute(position, i);
  const pts = loop.map(point);
  const center = pts.reduce((sum,p) => sum.add(p), new Vector3()).divideScalar(pts.length);
  const scale = Math.max(...pts.map(p => p.distanceTo(center)));
  const tolerance = scale * 1e-6;
  const normal = new Vector3().subVectors(pts[0], center)
    .cross(new Vector3().subVectors(pts[1], center)).normalize();
  for (let i = 0; i < pts.length; i++) {
    const p = pts[i], q = pts[(i + 1) % pts.length];
    const inward = new Vector3().subVectors(q, p);
    inward.crossVectors(normal, inward);
    const side = r => inward.dot(new Vector3().subVectors(r, p));
    if (side(center) <= 2 * eps || pts.some(r => side(r) < -tolerance * scale)) return false;
    const height = r => Math.abs(normal.dot(new Vector3().subVectors(r, center)));
    if (height(p) > tolerance) return false;
    const adjacent = point(outgoing.get(loop[i])[0].opposite);
    if (height(adjacent) <= tolerance && side(adjacent) >= 0) return false;
  }
  return true;
}

export function fillSimpleBoundaryHoles(position, triVerts, triMats, hasGroups, maxHoleEdges, warnings, eps) {
  const vertCount = position.count;
  // Count edges by coincident positions so hard normals and UV splits do not create holes.
  const positions = new Map(), ids = new Uint32Array(vertCount);
  for (let i = 0; i < vertCount; i++) {
    const key = [position.getX(i), position.getY(i), position.getZ(i)].join(',');
    if (!positions.has(key)) positions.set(key, i);
    ids[i] = positions.get(key);
  }
  const triCount = Math.floor(triVerts.length / 3);
  const edgeUses = new Map();
  const addDir = (u, v, matIdx, opposite) => {
    const k = edgeKey(ids[u], ids[v]);
    let rec = edgeUses.get(k);
    if (!rec) { rec = { count: 0, u, v, opposite, mats: new Set() }; edgeUses.set(k, rec); }
    rec.count += 1;
    rec.u = u;
    rec.v = v;
    if (hasGroups) rec.mats.add(matIdx);
  };
  for (let t = 0; t < triCount; t++) {
    const a = triVerts[t * 3], b = triVerts[t * 3 + 1], c = triVerts[t * 3 + 2];
    const mi = triMats ? triMats[t] : 0;
    addDir(a, b, mi, c);
    addDir(b, c, mi, a);
    addDir(c, a, mi, b);
  }
  const outgoing = new Map();
  const degree = new Map();
  for (const rec of edgeUses.values()) {
    if (rec.count !== 1) continue;
    // Reverse directed edge so the new fan matches outward winding.
    const from = rec.v, to = rec.u;
    if (!outgoing.has(from)) outgoing.set(from, []);
    outgoing.get(from).push({ to, mats: rec.mats, opposite: rec.opposite });
    degree.set(from, (degree.get(from) || 0) + 1);
    degree.set(to, (degree.get(to) || 0) + 1);
  }
  const visited = new Set();
  const newTris = [];
  const newMats = [];
  const newCentroids = [];
  let filled = 0;

  for (const start of outgoing.keys()) {
    if (visited.has(start) || degree.get(start) !== 2) continue;
    const loop = [];
    const loopMats = new Set();
    let cur = start;
    let simple = true;
    while (loop.length <= maxHoleEdges) {
      if (visited.has(cur) || degree.get(cur) !== 2) { simple = false; break; }
      const nexts = outgoing.get(cur);
      if (!nexts || nexts.length !== 1) { simple = false; break; }
      const { to, mats } = nexts[0];
      for (const m of mats) loopMats.add(m);
      loop.push(cur);
      visited.add(cur);
      if (to === start) break;
      cur = to;
    }
    if (!simple || loop.length < 3 || loop.length > maxHoleEdges || outgoing.get(cur)?.[0]?.to !== start) continue;
    if (hasGroups && loopMats.size > 1) {
      warnings.push(`Skipped multi-material hole loop (${loop.length} edges, ${loopMats.size} material groups).`);
      continue;
    }
    if (!safeFan(loop, outgoing, position, eps)) {
      warnings.push('Skipped an exterior or ambiguous boundary loop.');
      continue;
    }
    const matIdx = hasGroups ? ([...loopMats][0] ?? 0) : 0;
    const centroidIdx = vertCount + newCentroids.length;
    newCentroids.push(loop);
    for (let i = 0; i < loop.length; i++) {
      const a = loop[i];
      const b = loop[(i + 1) % loop.length];
      newTris.push(a, b, centroidIdx);
      if (triMats) newMats.push(matIdx);
    }
    filled += 1;
  }

  if (filled === 0) return { triVerts, triMats, newCentroids: [], filled: 0 };
  const mergedV = new Uint32Array(triVerts.length + newTris.length);
  mergedV.set(triVerts);
  mergedV.set(newTris, triVerts.length);
  let mergedM = null;
  if (triMats) {
    mergedM = new Int32Array(triMats.length + newMats.length);
    mergedM.set(triMats);
    mergedM.set(newMats, triMats.length);
  }
  return { triVerts: mergedV, triMats: mergedM, newCentroids, filled };
}

export function buildCompactAttributeArray(spec, oldVertCount, oldToNew, nextVert, newCentroids, isFloat) {
  const { attr, itemSize, Ctor } = spec;
  const src = attr.array;
  const dst = new Ctor(nextVert * itemSize);
  for (let i = 0; i < oldVertCount; i++) {
    const nv = oldToNew[i];
    if (nv < 0) continue;
    for (let c = 0; c < itemSize; c++) dst[nv * itemSize + c] = src[i * itemSize + c];
  }
  for (let k = 0; k < newCentroids.length; k++) {
    const loop = newCentroids[k];
    const nv = oldToNew[oldVertCount + k];
    if (nv < 0) continue;
    for (let c = 0; c < itemSize; c++) {
      if (isFloat) {
        let sum = 0;
        for (const vi of loop) sum += src[vi * itemSize + c];
        dst[nv * itemSize + c] = sum / loop.length;
      } else {
        dst[nv * itemSize + c] = src[loop[0] * itemSize + c];
      }
    }
  }
  return dst;
}

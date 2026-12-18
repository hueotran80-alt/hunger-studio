/**
 * Dynamic Topology (Dyntopo) Conformal Longest-Edge Bisection & Short-Edge Collapse
 * Subdivides and refines triangle density locally under a sculpt brush without T-junction cracks.
 * File: js/core/geometry/dyntopo.js
 */

import * as THREE from 'three';
import { weldMesh } from './pro-modifiers.js';

function edgeKey(a, b) {
  return a < b ? `${a}_${b}` : `${b}_${a}`;
}

/**
 * Ensures geometry is indexed & welded cleanly for conformal edge-sharing bisection.
 */
export function prepareIndexedSculptMesh(geometry, mask = null) {
  let geom = geometry;
  let maskOut = mask ? new Float32Array(mask) : null;

  if (!geom.index) {
    // Weld coincident vertices cleanly while transferring mask
    const srcPos = geom.attributes.position;
    const welded = weldMesh(geom, { distance: 1e-5 });
    if (maskOut && maskOut.length === srcPos.count) {
      const dstPos = welded.attributes.position;
      const newMask = new Float32Array(dstPos.count);
      const map = new Map();
      const inv = 1e5;
      for (let i = 0; i < srcPos.count; i++) {
        const k = `${Math.round(srcPos.getX(i) * inv)}_${Math.round(srcPos.getY(i) * inv)}_${Math.round(srcPos.getZ(i) * inv)}`;
        if (!map.has(k)) map.set(k, maskOut[i]);
      }
      for (let i = 0; i < dstPos.count; i++) {
        const k = `${Math.round(dstPos.getX(i) * inv)}_${Math.round(dstPos.getY(i) * inv)}_${Math.round(dstPos.getZ(i) * inv)}`;
        newMask[i] = map.get(k) || 0;
      }
      maskOut = newMask;
    }
    geom = welded;
  } else {
    geom = geom.clone();
  }
  return { geom, mask: maskOut };
}

/**
 * Conformal local edge bisection + optional short-edge collapse within `(center, radius)`.
 * Preserves vertex mask, UV, normals cleanly with zero T-junctions.
 */
export function refineDyntopoRegion(geometry, localCenter, localRadius, detailSize = 0.08, sculptMask = null, options = {}) {
  const maxSplits = Math.max(4, Math.min(256, options.maxSplits ?? 80));
  const detail = Math.max(0.004, Number(detailSize) || 0.08);
  const splitThreshSq = (detail * 1.35) ** 2;
  const collapseThreshSq = (detail * 0.40) ** 2;
  const maxVertBudget = options.maxVertices ?? 120000;

  const prepared = prepareIndexedSculptMesh(geometry, sculptMask);
  const geom = prepared.geom;
  const posAttr = geom.attributes.position;
  const idxAttr = geom.index;
  if (!posAttr || !idxAttr) {
    return { geometry: geom, mask: prepared.mask, splitCount: 0, collapseCount: 0, changed: false };
  }

  const pos = Array.from(posAttr.array);
  const hasUv = Boolean(geom.attributes.uv);
  const uv = hasUv ? Array.from(geom.attributes.uv.array) : null;
  const mask = prepared.mask ? Array.from(prepared.mask) : new Array(posAttr.count).fill(0);
  const tris = [];
  for (let i = 0; i + 2 < idxAttr.count; i += 3) {
    const a = idxAttr.getX(i), b = idxAttr.getX(i + 1), c = idxAttr.getX(i + 2);
    if (a !== b && b !== c && c !== a) tris.push([a, b, c]);
  }

  const r2 = localRadius * localRadius;
  const cx = localCenter.x, cy = localCenter.y, cz = localCenter.z;

  const distSqVert = (vi) => {
    const dx = pos[vi * 3] - cx;
    const dy = pos[vi * 3 + 1] - cy;
    const dz = pos[vi * 3 + 2] - cz;
    return dx * dx + dy * dy + dz * dz;
  };
  const edgeLenSq = (a, b) => {
    const dx = pos[a * 3] - pos[b * 3];
    const dy = pos[a * 3 + 1] - pos[b * 3 + 1];
    const dz = pos[a * 3 + 2] - pos[b * 3 + 2];
    return dx * dx + dy * dy + dz * dz;
  };

  // Build edge -> incident tri list dynamically
  const buildEdgeMap = () => {
    const map = new Map();
    for (let ti = 0; ti < tris.length; ti++) {
      const tr = tris[ti];
      if (!tr) continue;
      for (let e = 0; e < 3; e++) {
        const u = tr[e], v = tr[(e + 1) % 3];
        const k = edgeKey(u, v);
        let list = map.get(k);
        if (!list) { list = []; map.set(k, list); }
        list.push(ti);
      }
    }
    return map;
  };

  let splitCount = 0;
  let edgeMap = buildEdgeMap();

  // Localize active triangles near brush sphere so Pass 1 doesn't scan O(3T) on unaffected distant geometry
  const activeSearchR2 = (Math.max(localRadius, detail * 2.0) * 1.5) ** 2;
  const activeTriSet = new Set();
  for (let ti = 0; ti < tris.length; ti++) {
    const tr = tris[ti];
    if (!tr) continue;
    const [a, b, c] = tr;
    if (distSqVert(a) <= activeSearchR2 || distSqVert(b) <= activeSearchR2 || distSqVert(c) <= activeSearchR2) {
      activeTriSet.add(ti);
    }
  }

  // Pass 1: Conformal longest-edge bisection across active triangles inside brush sphere
  for (let pass = 0; pass < 3 && splitCount < maxSplits && (pos.length / 3) < maxVertBudget; pass++) {
    let passSplits = 0;
    const passTris = Array.from(activeTriSet);
    for (let pi = 0; pi < passTris.length && splitCount < maxSplits; pi++) {
      const ti = passTris[pi];
      const tr = tris[ti];
      if (!tr) continue;
      const [a, b, c] = tr;
      if (distSqVert(a) > r2 && distSqVert(b) > r2 && distSqVert(c) > r2) {
        const mx = (pos[a * 3] + pos[b * 3] + pos[c * 3]) / 3 - cx;
        const my = (pos[a * 3 + 1] + pos[b * 3 + 1] + pos[c * 3 + 1]) / 3 - cy;
        const mz = (pos[a * 3 + 2] + pos[b * 3 + 2] + pos[c * 3 + 2]) / 3 - cz;
        if (mx * mx + my * my + mz * mz > r2) continue;
      }

      const l01 = edgeLenSq(a, b);
      const l12 = edgeLenSq(b, c);
      const l20 = edgeLenSq(c, a);
      const maxL = Math.max(l01, l12, l20);
      if (maxL <= splitThreshSq) continue;

      let ea = a, eb = b;
      if (l12 >= l01 && l12 >= l20) { ea = b; eb = c; }
      else if (l20 >= l01 && l20 >= l12) { ea = c; eb = a; }

      const k = edgeKey(ea, eb);
      const inc = edgeMap.get(k);
      if (!inc || inc.length === 0) continue;

      // Allocate midpoint vertex
      const mIdx = pos.length / 3;
      pos.push(
        0.5 * (pos[ea * 3] + pos[eb * 3]),
        0.5 * (pos[ea * 3 + 1] + pos[eb * 3 + 1]),
        0.5 * (pos[ea * 3 + 2] + pos[eb * 3 + 2])
      );
      if (uv) {
        uv.push(0.5 * (uv[ea * 2] + uv[eb * 2]), 0.5 * (uv[ea * 2 + 1] + uv[eb * 2 + 1]));
      }
      mask.push(0.5 * (mask[ea] + mask[eb]));

      // Split EVERY triangle touching (ea, eb) simultaneously -> ZERO T-junction cracks!
      const affectedTris = inc.slice();
      edgeMap.delete(k);
      for (const adjTi of affectedTris) {
        const atr = tris[adjTi];
        if (!atr) continue;
        // Find vertex order matching (u, v, opp) preserving winding!
        let u = -1, v = -1, opp = -1;
        for (let e = 0; e < 3; e++) {
          const p = atr[e], q = atr[(e + 1) % 3], r = atr[(e + 2) % 3];
          if ((p === ea && q === eb) || (p === eb && q === ea)) {
            u = p; v = q; opp = r; break;
          }
        }
        if (u === -1) continue;
        // Replace adjTi with (u, mIdx, opp) and append (mIdx, v, opp)
        tris[adjTi] = [u, mIdx, opp];
        const newTi = tris.length;
        tris.push([mIdx, v, opp]);
        activeTriSet.add(newTi);

        // Update edge map entries
        const registerEdge = (x, y, idx) => {
          const ek = edgeKey(x, y);
          let arr = edgeMap.get(ek);
          if (!arr) { arr = []; edgeMap.set(ek, arr); }
          arr.push(idx);
        };
        const replaceTriRef = (x, y, oldIdx, nextIdx) => {
          const arr = edgeMap.get(edgeKey(x, y));
          if (arr) {
            const p = arr.indexOf(oldIdx);
            if (p !== -1) arr[p] = nextIdx;
          }
        };
        replaceTriRef(v, opp, adjTi, newTi);
        registerEdge(u, mIdx, adjTi);
        registerEdge(mIdx, opp, adjTi);
        registerEdge(mIdx, v, newTi);
        registerEdge(opp, mIdx, newTi);
      }

      splitCount++;
      passSplits++;
    }
    if (passSplits === 0) break;
  }

  // Pass 2: Safe interior short-edge collapse with link-condition manifold check
  let collapseCount = 0;
  if (splitCount === 0 && tris.length > 16) {
    const remap = new Int32Array(pos.length / 3);
    for (let i = 0; i < remap.length; i++) remap[i] = i;
    const findRoot = (x) => { while (remap[x] !== x) x = remap[x]; return x; };

    const vertNbrs = new Map();
    const vertTris = new Map();
    const boundaryVerts = new Set();
    for (let ti = 0; ti < tris.length; ti++) {
      const tr = tris[ti];
      if (!tr) continue;
      for (const v of tr) {
        let vt = vertTris.get(v);
        if (!vt) { vt = new Set(); vertTris.set(v, vt); }
        vt.add(ti);
        if (!vertNbrs.has(v)) vertNbrs.set(v, new Set());
      }
      for (let e = 0; e < 3; e++) {
        const u = tr[e], v = tr[(e + 1) % 3];
        vertNbrs.get(u).add(v);
        vertNbrs.get(v).add(u);
      }
    }
    for (const [k, inc] of edgeMap.entries()) {
      if (inc.length !== 2) {
        const [uStr, vStr] = k.split('_');
        boundaryVerts.add(Number(uStr));
        boundaryVerts.add(Number(vStr));
      }
    }

    const vertPosKey = (vi) => `${Math.round(pos[vi * 3] * 1e4)},${Math.round(pos[vi * 3 + 1] * 1e4)},${Math.round(pos[vi * 3 + 2] * 1e4)}`;
    const seamCounts = new Map();
    const posVertCount = pos.length / 3;
    for (let i = 0; i < posVertCount; i++) {
      const pk = vertPosKey(i);
      seamCounts.set(pk, (seamCounts.get(pk) || 0) + 1);
    }
    for (let i = 0; i < posVertCount; i++) {
      const pk = vertPosKey(i);
      if ((seamCounts.get(pk) || 0) > 1) boundaryVerts.add(i);
    }

    const triCross = (p0x, p0y, p0z, p1x, p1y, p1z, p2x, p2y, p2z) => {
      const ux = p1x - p0x, uy = p1y - p0y, uz = p1z - p0z;
      const vx = p2x - p0x, vy = p2y - p0y, vz = p2z - p0z;
      return [uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx];
    };

    for (const [, inc] of edgeMap.entries()) {
      if (collapseCount >= 24) break;
      if (inc.length !== 2) continue; // Only manifold interior edges
      const t0 = tris[inc[0]], t1 = tris[inc[1]];
      if (!t0 || !t1) continue;
      const shared = [];
      for (const v of t0) if (t1.includes(v)) shared.push(v);
      if (shared.length !== 2) continue;
      const a = shared[0], b = shared[1];
      if (a === b) continue;
      if (boundaryVerts.has(a) || boundaryVerts.has(b)) continue;
      if (distSqVert(a) > r2 || distSqVert(b) > r2) continue;
      if (edgeLenSq(a, b) >= collapseThreshSq) continue;
      if (mask[a] > 0.5 || mask[b] > 0.5) continue;

      // Link condition (index + 3D geometric space): N(a) ∩ N(b) MUST contain exactly 2 opposite vertices
      const nbrsA = vertNbrs.get(a);
      const nbrsB = vertNbrs.get(b);
      if (!nbrsA || !nbrsB) continue;
      const common = [];
      for (const nv of nbrsA) {
        if (nbrsB.has(nv)) {
          common.push(nv);
          if (common.length > 2) break;
        }
      }
      if (common.length !== 2) continue;
      const keyA = vertPosKey(a);
      const keyB = vertPosKey(b);
      const keyC0 = vertPosKey(common[0]);
      const keyC1 = vertPosKey(common[1]);
      if (keyA === keyB || keyC0 === keyC1) continue;
      const geomA = new Set();
      for (const nv of nbrsA) {
        if (nv !== b) geomA.add(vertPosKey(nv));
      }
      const geomB = new Set();
      for (const nv of nbrsB) {
        if (nv !== a) geomB.add(vertPosKey(nv));
      }
      let geomConflict = false;
      for (const nv of nbrsA) {
        if (nv !== b && !nbrsB.has(nv) && geomB.has(vertPosKey(nv))) {
          geomConflict = true;
          break;
        }
      }
      if (!geomConflict) {
        for (const nv of nbrsB) {
          if (nv !== a && !nbrsA.has(nv) && geomA.has(vertPosKey(nv))) {
            geomConflict = true;
            break;
          }
        }
      }
      if (geomConflict) continue;

      const mx = 0.5 * (pos[a * 3] + pos[b * 3]);
      const my = 0.5 * (pos[a * 3 + 1] + pos[b * 3 + 1]);
      const mz = 0.5 * (pos[a * 3 + 2] + pos[b * 3 + 2]);

      // Reject collapse if any surviving incident triangle would invert or degenerate
      let flipInvalid = false;
      const checkSets = [vertTris.get(a), vertTris.get(b)];
      for (const vts of checkSets) {
        if (!vts) continue;
        for (const ti of vts) {
          const tr = tris[ti];
          if (!tr) continue;
          const r0 = tr[0], r1 = tr[1], r2v = tr[2];
          if (r0 === r1 || r1 === r2v || r2v === r0) continue;
          const hasA = r0 === a || r1 === a || r2v === a;
          const hasB = r0 === b || r1 === b || r2v === b;
          if (hasA && hasB) continue; // Collapsing shared face
          const oldN = triCross(
            pos[r0 * 3], pos[r0 * 3 + 1], pos[r0 * 3 + 2],
            pos[r1 * 3], pos[r1 * 3 + 1], pos[r1 * 3 + 2],
            pos[r2v * 3], pos[r2v * 3 + 1], pos[r2v * 3 + 2]
          );
          const p0 = (r0 === a || r0 === b) ? [mx, my, mz] : [pos[r0 * 3], pos[r0 * 3 + 1], pos[r0 * 3 + 2]];
          const p1 = (r1 === a || r1 === b) ? [mx, my, mz] : [pos[r1 * 3], pos[r1 * 3 + 1], pos[r1 * 3 + 2]];
          const p2 = (r2v === a || r2v === b) ? [mx, my, mz] : [pos[r2v * 3], pos[r2v * 3 + 1], pos[r2v * 3 + 2]];
          const newN = triCross(p0[0], p0[1], p0[2], p1[0], p1[1], p1[2], p2[0], p2[1], p2[2]);
          const lenOldSq = oldN[0] ** 2 + oldN[1] ** 2 + oldN[2] ** 2;
          const lenNewSq = newN[0] ** 2 + newN[1] ** 2 + newN[2] ** 2;
          const dot = oldN[0] * newN[0] + oldN[1] * newN[1] + oldN[2] * newN[2];
          if (lenNewSq < 1e-16 || dot <= 0.1 * Math.sqrt(lenOldSq * lenNewSq)) {
            flipInvalid = true;
            break;
          }
        }
        if (flipInvalid) break;
      }
      if (flipInvalid) continue;

      // Merge b -> midpoint into a and atomically update live triangles, neighbor sets, & vertTris
      pos[a * 3] = mx;
      pos[a * 3 + 1] = my;
      pos[a * 3 + 2] = mz;
      remap[b] = a;

      const trisA = vertTris.get(a);
      const trisB = vertTris.get(b);
      if (trisB) {
        for (const ti of Array.from(trisB)) {
          const tr = tris[ti];
          if (!tr) continue;
          const n0 = tr[0] === b ? a : tr[0];
          const n1 = tr[1] === b ? a : tr[1];
          const n2 = tr[2] === b ? a : tr[2];
          if (n0 === n1 || n1 === n2 || n2 === n0) {
            for (const tv of tr) vertTris.get(tv)?.delete(ti);
            tris[ti] = null;
          } else {
            tris[ti] = [n0, n1, n2];
            trisA?.add(ti);
          }
        }
        trisB.clear();
      }

      nbrsA.delete(b);
      nbrsB.delete(a);
      for (const nv of nbrsB) {
        if (nv !== a) {
          nbrsA.add(nv);
          const nvSet = vertNbrs.get(nv);
          if (nvSet) {
            nvSet.delete(b);
            nvSet.add(a);
          }
        }
      }
      nbrsB.clear();
      collapseCount++;
    }

    // Pass 2 already updates `tris` and edge adjacency atomically per collapse.
  }

  if (splitCount === 0 && collapseCount === 0) {
    geom.dispose();
    return { geometry: null, mask: null, splitCount: 0, collapseCount: 0, changed: false };
  }

  const finalIndices = [];
  for (let ti = 0; ti < tris.length; ti++) {
    const tr = tris[ti];
    if (tr) finalIndices.push(tr[0], tr[1], tr[2]);
  }

  const out = new THREE.BufferGeometry();
  out.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  if (uv) out.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  out.setIndex(finalIndices);
  out.computeVertexNormals();
  out.computeBoundingBox();
  out.computeBoundingSphere();

  geom.dispose();
  return {
    geometry: out,
    mask: new Float32Array(mask),
    splitCount,
    collapseCount,
    changed: true,
  };
}

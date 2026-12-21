/**
 * @file scene-bounds-math.js
 * @description Pure non-mutating matrix & world-bounds math helpers for Track 4.7 Scene Intelligence:
 * out-of-place local/world matrix composition, live SkinnedMesh bone-transformed bounds,
 * capped InstancedMesh bounds, and tight OBB/AABB extraction.
 * Zero DOM dependencies, zero scene mutation.
 */
import * as THREE from 'three';

export function makeAabb() {
  return { minX: Infinity, minY: Infinity, minZ: Infinity, maxX: -Infinity, maxY: -Infinity, maxZ: -Infinity };
}

export function expandAabb(box, x, y, z) {
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return;
  if (x < box.minX) box.minX = x; if (x > box.maxX) box.maxX = x;
  if (y < box.minY) box.minY = y; if (y > box.maxY) box.maxY = y;
  if (z < box.minZ) box.minZ = z; if (z > box.maxZ) box.maxZ = z;
}

export function unionAabb(dst, src) {
  if (!src || !Number.isFinite(src.minX)) return;
  if (src.minX < dst.minX) dst.minX = src.minX;
  if (src.minY < dst.minY) dst.minY = src.minY;
  if (src.minZ < dst.minZ) dst.minZ = src.minZ;
  if (src.maxX > dst.maxX) dst.maxX = src.maxX;
  if (src.maxY > dst.maxY) dst.maxY = src.maxY;
  if (src.maxZ > dst.maxZ) dst.maxZ = src.maxZ;
}

export function finalizeAabb(box) {
  return Number.isFinite(box.minX) ? box : null;
}

export function readLocalMatrixElements(node, outMat) {
  if (node.matrixAutoUpdate === false && node.matrix?.elements) {
    outMat.fromArray(node.matrix.elements);
    return outMat;
  }
  const pos = new THREE.Vector3(node.position?.x ?? 0, node.position?.y ?? 0, node.position?.z ?? 0);
  const quat = new THREE.Quaternion();
  if (node.quaternion && Number.isFinite(node.quaternion.w)) {
    quat.set(node.quaternion.x ?? 0, node.quaternion.y ?? 0, node.quaternion.z ?? 0, node.quaternion.w);
  } else if (node.rotation) {
    const euler = new THREE.Euler(
      node.rotation.x ?? 0, node.rotation.y ?? 0, node.rotation.z ?? 0, node.rotation.order || 'XYZ',
    );
    quat.setFromEuler(euler);
  }
  const scl = new THREE.Vector3(node.scale?.x ?? 1, node.scale?.y ?? 1, node.scale?.z ?? 1);
  return outMat.compose(pos, quat, scl);
}

/**
 * Computes world matrix of any node iteratively into `cache` without mutating Three.js objects.
 */
export function ensureWorldMatrixOutOfPlace(node, cache, scratchLocal) {
  if (!node) return new THREE.Matrix4().identity().elements;
  const hit = cache.get(node);
  if (hit) return hit;

  const chain = [];
  const seen = new Set();
  let cur = node;
  while (cur && !seen.has(cur) && !cache.has(cur)) {
    seen.add(cur);
    chain.push(cur);
    cur = cur.parent;
  }
  const running = new THREE.Matrix4();
  if (cur && cache.has(cur)) {
    running.fromArray(cache.get(cur));
  }
  for (let i = chain.length - 1; i >= 0; i -= 1) {
    const n = chain[i];
    readLocalMatrixElements(n, scratchLocal);
    running.multiply(scratchLocal);
    cache.set(n, Float64Array.from(running.elements));
  }
  return cache.get(node) || new Float64Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
}

function readAttrTuple(attr, i, out) {
  if (typeof attr.getX === 'function') {
    out[0] = attr.getX(i); out[1] = attr.getY(i); out[2] = attr.getZ(i);
    if (out.length > 3 && typeof attr.getW === 'function') out[3] = attr.getW(i);
    return;
  }
  const s = attr.itemSize || 3;
  const arr = attr.array;
  const base = i * s;
  for (let k = 0; k < Math.min(out.length, s); k += 1) out[k] = arr[base + k];
}

export function buildObbFromLocalBoxAndMatrix(localBox, m) {
  if (!localBox || !Number.isFinite(localBox.minX)) return null;
  const lcx = (localBox.minX + localBox.maxX) * 0.5;
  const lcy = (localBox.minY + localBox.maxY) * 0.5;
  const lcz = (localBox.minZ + localBox.maxZ) * 0.5;
  const lhx = (localBox.maxX - localBox.minX) * 0.5;
  const lhy = (localBox.maxY - localBox.minY) * 0.5;
  const lhz = (localBox.maxZ - localBox.minZ) * 0.5;
  const center = [
    m[0] * lcx + m[4] * lcy + m[8] * lcz + m[12],
    m[1] * lcx + m[5] * lcy + m[9] * lcz + m[13],
    m[2] * lcx + m[6] * lcy + m[10] * lcz + m[14],
  ];
  const sx = Math.hypot(m[0], m[1], m[2]) || 1;
  const sy = Math.hypot(m[4], m[5], m[6]) || 1;
  const sz = Math.hypot(m[8], m[9], m[10]) || 1;
  return {
    center,
    axes: [
      [m[0] / sx, m[1] / sx, m[2] / sx],
      [m[4] / sy, m[5] / sy, m[6] / sy],
      [m[8] / sz, m[9] / sz, m[10] / sz],
    ],
    halfSize: [lhx * sx, lhy * sy, lhz * sz],
  };
}

export function computeAabbObb(aabb) {
  if (!aabb) return null;
  return {
    center: [(aabb.minX + aabb.maxX) * 0.5, (aabb.minY + aabb.maxY) * 0.5, (aabb.minZ + aabb.maxZ) * 0.5],
    axes: [[1, 0, 0], [0, 1, 0], [0, 0, 1]],
    halfSize: [(aabb.maxX - aabb.minX) * 0.5, (aabb.maxY - aabb.minY) * 0.5, (aabb.maxZ - aabb.minZ) * 0.5],
  };
}

function computeSkinnedLiveBounds(mesh, meshWorld, worldMatrices, stats, budget, truncationReasons) {
  const geom = mesh.geometry;
  const pos = geom?.attributes?.position;
  const skinIdx = geom?.attributes?.skinIndex;
  const skinW = geom?.attributes?.skinWeight;
  const skel = mesh.skeleton;
  if (!pos || !skinIdx || !skinW || !skel?.bones?.length || !skel?.boneInverses?.length) return null;

  const scratchLocal = new THREE.Matrix4();
  const bindMat = new THREE.Matrix4();
  if (mesh.bindMatrix?.elements) bindMat.fromArray(mesh.bindMatrix.elements);
  const detached = mesh.bindMode === 'detached';
  const meshWMat = new THREE.Matrix4().fromArray(meshWorld);
  const bindInv = detached
    ? (mesh.bindMatrixInverse?.elements ? new THREE.Matrix4().fromArray(mesh.bindMatrixInverse.elements) : bindMat.clone().invert())
    : null;

  const boneSkinMats = skel.bones.map((bone, bi) => {
    const bw = ensureWorldMatrixOutOfPlace(bone, worldMatrices, scratchLocal);
    const mat = new THREE.Matrix4().fromArray(bw);
    const bInv = skel.boneInverses[bi];
    if (bInv?.elements) mat.multiply(new THREE.Matrix4().fromArray(bInv.elements));
    mat.multiply(bindMat);
    if (detached) {
      return Float64Array.from(meshWMat.clone().multiply(bindInv).multiply(mat).elements);
    }
    return Float64Array.from(mat.elements);
  });

  const count = pos.count;
  const maxVerts = Math.min(count, budget.maxSkinnedVerticesPerMesh, budget.maxVertexEvaluations - stats.vertexEvaluations);
  const step = count > maxVerts ? Math.ceil(count / maxVerts) : 1;
  const aabb = makeAabb();
  const p = [0, 0, 0], idx = [0, 0, 0, 0], w = [0, 0, 0, 0];
  let evaluated = 0;

  for (let i = 0; i < count; i += step) {
    readAttrTuple(pos, i, p);
    readAttrTuple(skinIdx, i, idx);
    readAttrTuple(skinW, i, w);
    let vx = 0, vy = 0, vz = 0, wSum = 0;
    for (let k = 0; k < 4; k += 1) {
      const wk = w[k];
      if (!wk) continue;
      const bm = boneSkinMats[idx[k]];
      if (!bm) continue;
      vx += (bm[0] * p[0] + bm[4] * p[1] + bm[8] * p[2] + bm[12]) * wk;
      vy += (bm[1] * p[0] + bm[5] * p[1] + bm[9] * p[2] + bm[13]) * wk;
      vz += (bm[2] * p[0] + bm[6] * p[1] + bm[10] * p[2] + bm[14]) * wk;
      wSum += wk;
    }
    if (wSum > 0) expandAabb(aabb, vx, vy, vz);
    else expandAabb(
      aabb,
      meshWorld[0] * p[0] + meshWorld[4] * p[1] + meshWorld[8] * p[2] + meshWorld[12],
      meshWorld[1] * p[0] + meshWorld[5] * p[1] + meshWorld[9] * p[2] + meshWorld[13],
      meshWorld[2] * p[0] + meshWorld[6] * p[1] + meshWorld[10] * p[2] + meshWorld[14],
    );
    evaluated += 1;
  }
  stats.vertexEvaluations += evaluated;
  const exact = step === 1;
  if (!exact) truncationReasons.add('MAX_VERTEX_EVALUATIONS');
  const fin = finalizeAabb(aabb);
  if (!fin) return null;
  return { aabb: fin, obb: computeAabbObb(fin), boundsMode: 'skinned_live', boundsConfidence: exact ? 'exact' : 'approx' };
}

/**
 * Computes world-space AABB/OBB for Mesh, SkinnedMesh (live bone-transformed), or InstancedMesh (capped).
 * Never mutates mesh.boundingBox or geom.boundingBox.
 */
export function computeMeshWorldBounds(node, m, worldMatrices, stats, budget, truncationReasons) {
  const remaining = budget.maxVertexEvaluations - stats.vertexEvaluations;
  if (remaining <= 0) {
    truncationReasons.add('MAX_VERTEX_EVALUATIONS');
    return { aabb: null, obb: null, boundsMode: 'budget_exhausted', boundsConfidence: 'insufficient_data' };
  }
  if (node.isSkinnedMesh) {
    const live = computeSkinnedLiveBounds(node, m, worldMatrices, stats, budget, truncationReasons);
    if (live) return live;
  }
  const geom = node.geometry;
  const pos = geom?.attributes?.position;
  const localBox = makeAabb();
  let boundsConfidence = 'exact';
  const hasPos = Boolean(pos && pos.count > 0 && (pos.array || typeof pos.getX === 'function'));

  if (hasPos) {
    const count = pos.count;
    const maxV = Math.max(1, Math.min(count, budget.maxVerticesPerMesh, remaining));
    const step = count > maxV ? Math.ceil(count / maxV) : 1;
    const p = [0, 0, 0];
    for (let i = 0; i < count; i += step) {
      readAttrTuple(pos, i, p);
      expandAabb(localBox, p[0], p[1], p[2]);
      stats.vertexEvaluations += 1;
    }
    if (step > 1) { boundsConfidence = 'approx'; truncationReasons.add('MAX_VERTEX_EVALUATIONS'); }
  } else if (geom?.boundingBox?.min && geom?.boundingBox?.max) {
    expandAabb(localBox, geom.boundingBox.min.x, geom.boundingBox.min.y, geom.boundingBox.min.z);
    expandAabb(localBox, geom.boundingBox.max.x, geom.boundingBox.max.y, geom.boundingBox.max.z);
    boundsConfidence = 'approx';
  } else {
    return { aabb: null, obb: null, boundsMode: 'missing_geometry', boundsConfidence: 'insufficient_data' };
  }

  if (node.isInstancedMesh && node.count > 0 && node.instanceMatrix?.array) {
    const total = Math.max(0, Number(node.count) || 0);
    const rem = Math.max(0, budget.maxInstanceEvaluations - stats.instanceEvaluations);
    const samples = Math.min(total, rem);
    const wBox = makeAabb();
    const mw = new THREE.Matrix4().fromArray(m);
    const instM = new THREE.Matrix4();
    const comb = new THREE.Matrix4();
    const arr = node.instanceMatrix.array;
    const corners = [
      [localBox.minX, localBox.minY, localBox.minZ], [localBox.maxX, localBox.minY, localBox.minZ],
      [localBox.minX, localBox.maxY, localBox.minZ], [localBox.maxX, localBox.maxY, localBox.minZ],
      [localBox.minX, localBox.minY, localBox.maxZ], [localBox.maxX, localBox.minY, localBox.maxZ],
      [localBox.minX, localBox.maxY, localBox.maxZ], [localBox.maxX, localBox.maxY, localBox.maxZ],
    ];
    for (let sample = 0; sample < samples; sample++) {
      const i = samples === 1 ? 0 : Math.round(sample * (total - 1) / (samples - 1));
      instM.fromArray(arr, i * 16);
      comb.multiplyMatrices(mw, instM);
      const ce = comb.elements;
      for (const [cx, cy, cz] of corners) {
        expandAabb(wBox, ce[0] * cx + ce[4] * cy + ce[8] * cz + ce[12], ce[1] * cx + ce[5] * cy + ce[9] * cz + ce[13], ce[2] * cx + ce[6] * cy + ce[10] * cz + ce[14]);
      }
    }
    stats.instanceEvaluations += samples;
    const isExact = samples === total;
    if (!isExact) truncationReasons.add('MAX_INSTANCE_EVALUATIONS');
    const fin = finalizeAabb(wBox);
    return { aabb: fin, obb: computeAabbObb(fin), boundsMode: 'instanced', boundsConfidence: isExact ? 'exact' : 'approx' };
  }

  const obb = buildObbFromLocalBoxAndMatrix(localBox, m);
  const wBox = makeAabb();
  if (hasPos && pos.count <= 4096) {
    const count = pos.count;
    const p = [0, 0, 0];
    for (let i = 0; i < count; i += 1) {
      readAttrTuple(pos, i, p);
      expandAabb(wBox, m[0] * p[0] + m[4] * p[1] + m[8] * p[2] + m[12], m[1] * p[0] + m[5] * p[1] + m[9] * p[2] + m[13], m[2] * p[0] + m[6] * p[1] + m[10] * p[2] + m[14]);
    }
  } else if (obb) {
    const c = obb.center, ax = obb.axes, hs = obb.halfSize;
    for (const sx of [-1, 1]) for (const sy of [-1, 1]) for (const sz of [-1, 1]) {
      expandAabb(wBox, c[0] + ax[0][0] * hs[0] * sx + ax[1][0] * hs[1] * sy + ax[2][0] * hs[2] * sz, c[1] + ax[0][1] * hs[0] * sx + ax[1][1] * hs[1] * sy + ax[2][1] * hs[2] * sz, c[2] + ax[0][2] * hs[0] * sx + ax[1][2] * hs[1] * sy + ax[2][2] * hs[2] * sz);
    }
    if (boundsConfidence === 'exact') boundsConfidence = 'approx';
  }
  return { aabb: finalizeAabb(wBox), obb, boundsMode: node.isSkinnedMesh ? 'skinned_rest' : 'mesh_world', boundsConfidence: node.isSkinnedMesh ? 'approx' : boundsConfidence };
}

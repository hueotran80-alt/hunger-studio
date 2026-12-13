/**
 * meshoptimizer Simplifier Adapter for Three.js BufferGeometry (MIT WASM, zero DOM).
 * Provides deterministic, topology-aware polygon reduction preserving UVs & normals.
 * File: js/core/geometry/meshopt-adapter.js
 */
import { remapVertexData } from './vertex-data.js';
import * as THREE from 'three';
import { MeshoptSimplifier } from 'meshoptimizer/simplifier';

let _ready = false;
let _initPromise = null;

/**
 * Ensure MeshoptSimplifier WASM is ready (Browser, Worker, or Node).
 * @returns {Promise<Object>}
 */
export async function initMeshopt() {
  if (_ready) return MeshoptSimplifier;
  if (_initPromise) return _initPromise;
  _initPromise = MeshoptSimplifier.ready.then(() => {
    _ready = true;
    return MeshoptSimplifier;
  }).catch((err) => {
    _initPromise = null;
    throw err;
  });
  return _initPromise;
}

/** @returns {boolean} */
export function isMeshoptReady() {
  return _ready || Boolean(MeshoptSimplifier?.supported);
}

// Keep existing indices. For triangle soup, merge only identical full vertex
// records, including morphs and skin influences. Never weld across UV seams.
function sourceIndices(g) {
  if (g.index) return new Uint32Array(g.index.array);
  const attrs = [...Object.values(g.attributes), ...Object.values(g.morphAttributes).flat()];
  const ids = new Map();
  return Uint32Array.from({ length: g.attributes.position.count }, (_, i) => {
    let key = '';
    for (const a of attrs) {
      const start = i * (a.data?.stride ?? a.itemSize) + (a.offset ?? 0);
      for (let k = 0; k < a.itemSize; k++) key += a.array[start + k] + ',';
    }
    if (!ids.has(key)) ids.set(key, i);
    return ids.get(key);
  });
}

/**
 * Simplify geometry via MeshoptSimplifier (lock borders / seams, zero inverted faces).
 * Returns null if MeshoptSimplifier WASM is not ready yet.
 * @param {THREE.BufferGeometry} geometry
 * @param {{ ratio?: number, error?: number, lockBorder?: boolean }} [params]
 * @returns {THREE.BufferGeometry|null}
 */
export function simplifyGeometryMeshopt(geometry, params = {}) {
  if (!geometry?.attributes?.position) return null;
  if (!_ready) return null;

  const ratio = Math.max(0.05, Math.min(1.0, Number(params.ratio ?? params.targetRatio ?? 0.5)));
  const maxError = Math.max(1e-4, Number(params.error ?? params.errorThreshold ?? 0.05));
  const lockBorder = params.lockBorder !== false;

  const pos = geometry.attributes.position;
  const ids = sourceIndices(geometry);
  if (ids.length < 12 || ratio >= 0.999) return geometry.clone();
  const positions = new Float32Array(pos.count * 3);
  for (let i = 0; i < pos.count; i++) {
    positions[i*3] = pos.getX(i);
    positions[i*3+1] = pos.getY(i);
    positions[i*3+2] = pos.getZ(i);
  }
  const out = new THREE.BufferGeometry();
  const remap = new Map();
  const compact = [];
  const groups = geometry.groups.length ? geometry.groups : [{ start: 0, count: ids.length }];
  for (const { start, count, materialIndex } of groups) {
    const src = ids.subarray(start, start + count);
    const target = Math.max(3, Math.floor(src.length * ratio / 3) * 3);
    const flags = lockBorder || groups.length > 1 ? ['LockBorder'] : [];
    const [reduced] = src.length > target
      ? MeshoptSimplifier.simplify(src, positions, 3, target, maxError, flags)
      : [src];
    const chosen = reduced.length ? reduced : src;
    if (geometry.groups.length) out.addGroup(compact.length, chosen.length, materialIndex);
    for (const vi of chosen) {
      if (!remap.has(vi)) remap.set(vi, remap.size);
      compact.push(remap.get(vi));
    }
  }
  remapVertexData(geometry, out, [...remap.keys()]);
  out.setIndex(compact);
  if (!out.attributes.normal) out.computeVertexNormals();
  out.computeBoundingBox();
  out.computeBoundingSphere();
  return out;
}

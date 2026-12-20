/**
 * @file mesh-repair.js
 * @description Non-destructive BufferGeometry repair engine (Track 4.5D-1 / Gap #4a).
 * Pure Three.js + optional Rust WASM weld (`mesh_kernel_weld`). Zero DOM, zero `js/agent/` imports.
 * Preserves ALL vertex attributes (typed arrays, itemSize, normalized), morphAttributes,
 * multi-material geometry.groups, UV seams, and userData metadata; fail-closed on unsupported rigs/CAD.
 */
import { recalculateNormals } from './normals.js';
import * as THREE from 'three';
import { isMeshKernelReady, weldAndExtractTopology } from '../mesh-kernel-bridge.js';
import {
  isFloatTypedArray,
  sourceRepresentatives, weldChannels,
  filterDegenerateTris,
  weldVerticesSeamAware,
  removeSmallIslandsPreservingGroups,
  fillSimpleBoundaryHoles,
  buildCompactAttributeArray,
} from './mesh-repair-topology.js';

const DEFAULT_OPTIONS = Object.freeze({
  removeDegenerate: true,
  degenerateAreaEps: 1e-12,
  weld: true,
  weldTolerance: 1e-4,
  preserveUvSeams: true,
  removeSmallIslands: false,
  minIslandVerts: 4,
  keepTopN: 1,
  fillSmallHoles: false,
  maxHoleEdges: 32,
  fixNormals: true,
  forceJs: false,
});

function hasOcctBrepMetadata(geometry) {
  const ud = geometry?.userData;
  if (!ud || typeof ud !== 'object') return false;
  if (typeof ud.occtBrep === 'string' && ud.occtBrep.trim().length > 0) return true;
  if (ud.sourceFormat === 'occt-brep') return true;
  return false;
}

function hasAutoLodAncestor(obj) {
  let cur = obj;
  while (cur) {
    if (cur.userData?.autoLOD?.enabled === true) return true;
    cur = cur.parent || null;
  }
  return false;
}

function isTopologyChanging(opts) {
  return Boolean(opts.removeDegenerate || opts.weld || opts.removeSmallIslands || opts.fillSmallHoles);
}

/**
 * Checks whether a mesh can safely undergo the requested repair options without corrupting
 * B-Rep CAD history, modifier stacks, active Auto-LOD tiers, or SkinnedMesh bindings.
 */
export function checkMeshRepairCompatibility(mesh, rawOptions = {}) {
  const opts = { ...DEFAULT_OPTIONS, ...(rawOptions || {}) };
  const geo = mesh?.geometry;
  if (!geo?.isBufferGeometry || !geo.attributes?.position) {
    return { ok: false, code: 'E_INVALID_ARG', message: 'Target object has no valid BufferGeometry position attribute.' };
  }
  if (hasOcctBrepMetadata(geo)) {
    return {
      ok: false,
      code: 'E_UNSUPPORTED',
      message: 'Cannot mesh-repair an exact OCCT B-Rep mesh (geometry.userData.occtBrep). Use cad.* operations to preserve B-Rep integrity.',
    };
  }
  if (Array.isArray(mesh?.userData?.modifierStack) && mesh.userData.modifierStack.length > 0) {
    return {
      ok: false,
      code: 'E_UNSUPPORTED',
      message: 'Cannot mesh-repair an object with an active modifierStack. Apply or clear modifiers first.',
    };
  }
  if (hasAutoLodAncestor(mesh) || Array.isArray(mesh?.userData?._autoLodGeoms)) {
    return {
      ok: false,
      code: 'E_UNSUPPORTED',
      message: 'Cannot mesh-repair an object with Auto-LOD enabled. Disable Auto-LOD first.',
    };
  }
  if (mesh.userData?.baseGeometry && mesh.userData.baseGeometry !== geo && mesh.userData.meshDetailFactor !== 1) {
    return { ok: false, code: 'E_TX_CONFLICT', message: 'Restore base detail before mesh repair.' };
  }
  const hasSkin = Boolean(mesh?.isSkinnedMesh || geo.attributes.skinIndex || geo.attributes.skinWeight);
  if (hasSkin && isTopologyChanging(opts)) {
    return {
      ok: false,
      code: 'E_UNSUPPORTED',
      message: 'Cannot run topology-changing repair on a SkinnedMesh (skinIndex/skinWeight). Only fixNormals with topology options disabled is allowed.',
    };
  }
  return { ok: true };
}

function cloneGeometryUserData(ud) {
  if (!ud || typeof ud !== 'object') return {};
  const out = {};
  for (const [k, v] of Object.entries(ud)) {
    if (v === undefined) continue;
    try {
      out[k] = structuredClone(v);
    } catch (_) {
      out[k] = v;
    }
  }
  return out;
}

function collectAttributeSpecs(geometry) {
  const attrs = [];
  for (const [name, attr] of Object.entries(geometry.attributes || {})) {
    if (!attr?.array) continue;
    attrs.push({ name, attr, itemSize: attr.itemSize, normalized: Boolean(attr.normalized), Ctor: attr.array.constructor });
  }
  const morphs = {};
  for (const [key, list] of Object.entries(geometry.morphAttributes || {})) {
    if (!Array.isArray(list) || list.length === 0) continue;
    morphs[key] = list.map((attr) => ({
      attr,
      itemSize: attr.itemSize,
      normalized: Boolean(attr.normalized),
      Ctor: attr.array.constructor,
    }));
  }
  return { attrs, morphs };
}

function buildTriangleList(geometry) {
  const pos = geometry.attributes.position;
  const idx = geometry.index?.array || null;
  const refCount = idx ? idx.length : pos.count;
  const triCount = Math.floor(refCount / 3);
  const hasGroups = Array.isArray(geometry.groups) && geometry.groups.length > 0;
  const triVerts = new Uint32Array(triCount * 3);
  const triMats = hasGroups ? new Int32Array(triCount) : null;
  if (triMats) {
    for (const g of geometry.groups) {
      const tStart = Math.max(0, Math.floor((g.start || 0) / 3));
      const tEnd = Math.min(triCount, Math.floor(((g.start || 0) + (g.count || 0)) / 3));
      const mi = Number.isInteger(g.materialIndex) ? g.materialIndex : 0;
      for (let t = tStart; t < tEnd; t++) triMats[t] = mi;
    }
  }
  for (let t = 0; t < triCount; t++) {
    triVerts[t * 3] = idx ? idx[t * 3] : t * 3;
    triVerts[t * 3 + 1] = idx ? idx[t * 3 + 1] : t * 3 + 1;
    triVerts[t * 3 + 2] = idx ? idx[t * 3 + 2] : t * 3 + 2;
  }
  return { triVerts, triMats, triCount, hasGroups };
}

/**
 * Repairs a BufferGeometry non-destructively while preserving attributes, morph targets,
 * multi-material groups, UV seams, and metadata.
 */
export function repairMeshGeometry(geometry, rawOptions = {}) {
  const opts = { ...DEFAULT_OPTIONS, ...(rawOptions || {}) };
  const warnings = [];
  const srcPos = geometry.attributes.position;
  const oldVertCount = srcPos.count;
  const count = geometry.index?.count ?? oldVertCount;
  const reject = (message, code = 'E_UNSUPPORTED') => { throw Object.assign(new Error(message), { code }); };
  if (hasOcctBrepMetadata(geometry)) reject('Cannot repair OCCT B-Rep geometry.');
  if (!count || count % 3 || srcPos.itemSize !== 3) reject('Expected a triangle mesh.', 'E_INVALID_ARG');
  if (geometry.drawRange.start !== 0 || geometry.drawRange.count < count) reject('Partial draw range cannot be rebuilt.');
  const inputs = [...Object.values(geometry.attributes), ...Object.values(geometry.morphAttributes).flat()];
  for (const attr of inputs) {
    if (!attr.isBufferAttribute || attr.isInterleavedBufferAttribute || attr.isInstancedBufferAttribute ||
        attr.isFloat16BufferAttribute || attr.count !== oldVertCount) reject('Unsupported vertex attribute layout.');
  }
  if (!isFloatTypedArray(srcPos.array.constructor) || !srcPos.array.every(Number.isFinite)) reject('Expected finite floating-point positions.', 'E_INVALID_ARG');
  if (geometry.index && !geometry.index.array.every(i => Number.isInteger(i) && i >= 0 && i < oldVertCount)) {
    reject('Triangle index outside position array.', 'E_INVALID_ARG');
  }
  if (geometry.groups.length) {
    let end = 0;
    for (const g of [...geometry.groups].sort((a,b) => a.start - b.start)) {
      if (g.start !== end || g.count < 0 || g.count % 3) reject('Invalid or overlapping material groups.');
      end += g.count;
    }
    if (end !== count) reject('Incomplete material groups.');
  }
  const initial = buildTriangleList(geometry);
  let { triVerts, triMats } = initial;
  const { hasGroups } = initial;

  const before = {
    verts: oldVertCount,
    tris: initial.triCount,
    attributes: Object.keys(geometry.attributes || {}),
    morphKeys: Object.keys(geometry.morphAttributes || {}),
    groups: Array.isArray(geometry.groups) ? geometry.groups.length : 0,
  };

  let removedDegenerateTris = 0;
  let weldedVertices = 0;
  let removedIslands = 0;
  let filledHoles = 0;
  let accelBackend = 'js';

  if (opts.weld && triVerts.length >= 3) {
    const channels = weldChannels(geometry, opts.preserveUvSeams);
    const canUseRust = !opts.forceJs && isMeshKernelReady() && srcPos.array instanceof Float32Array;
    if (canUseRust) {
      const res = weldAndExtractTopology(srcPos.array, triVerts, opts.weldTolerance);
      const source = res?.map?.length === oldVertCount && sourceRepresentatives(res.map, channels);
      if (source) {
        triVerts = triVerts.map(i => source[i]);
        weldedVertices = oldVertCount - res.vertices.length / 3;
        accelBackend = 'rust-wasm';
      }
    }
    if (accelBackend === 'js') {
      const wRes = weldVerticesSeamAware(geometry, triVerts, opts.weldTolerance, channels);
      triVerts = wRes.triVerts;
      weldedVertices = wRes.welded;
    }
  }

  if (opts.removeDegenerate && triVerts.length >= 3) {
    const dRes = filterDegenerateTris(srcPos.array, triVerts, triMats, opts.degenerateAreaEps);
    triVerts = dRes.triVerts;
    triMats = dRes.triMats;
    removedDegenerateTris = dRes.removed;
  }

  if (opts.removeSmallIslands && triVerts.length >= 3) {
    const iRes = removeSmallIslandsPreservingGroups(oldVertCount, triVerts, triMats, opts.minIslandVerts, opts.keepTopN, srcPos.array, opts.weldTolerance);
    triVerts = iRes.triVerts;
    triMats = iRes.triMats;
    removedIslands = iRes.removedIslands;
  }

  if (!triVerts.length) reject('Repair would remove all triangles.', 'E_INVALID_ARG');
  let newCentroids = [];
  if (opts.fillSmallHoles && triVerts.length >= 3) {
    const hRes = fillSimpleBoundaryHoles(srcPos, triVerts, triMats, hasGroups, opts.maxHoleEdges, warnings, opts.degenerateAreaEps);
    triVerts = hRes.triVerts;
    triMats = hRes.triMats;
    newCentroids = hRes.newCentroids;
    filledHoles = hRes.filled;
  }

  const oldToNew = new Int32Array(oldVertCount + newCentroids.length).fill(-1);
  const newIndices = new Uint32Array(triVerts.length);
  let nextVert = 0;
  if (!isTopologyChanging(opts)) {
    for (let i = 0; i < oldVertCount; i++) oldToNew[i] = nextVert++;
  }
  for (let i = 0; i < triVerts.length; i++) {
    const oldV = triVerts[i];
    let nv = oldToNew[oldV];
    if (nv < 0) { nv = nextVert++; oldToNew[oldV] = nv; }
    newIndices[i] = nv;
  }

  const outGeom = new THREE.BufferGeometry();
  const { attrs, morphs } = collectAttributeSpecs(geometry);
  for (const spec of attrs) {
    const dst = buildCompactAttributeArray(spec, oldVertCount, oldToNew, nextVert, newCentroids, isFloatTypedArray(spec.Ctor));
    const attr = new THREE.BufferAttribute(dst, spec.itemSize, spec.normalized);
    attr.name = spec.attr.name;
    attr.gpuType = spec.attr.gpuType;
    attr.setUsage(spec.attr.usage);
    outGeom.setAttribute(spec.name, attr);
  }
  for (const [mKey, list] of Object.entries(morphs)) {
    outGeom.morphAttributes[mKey] = list.map((spec) => {
      const dst = buildCompactAttributeArray(spec, oldVertCount, oldToNew, nextVert, newCentroids, isFloatTypedArray(spec.Ctor));
      const attr = new THREE.BufferAttribute(dst, spec.itemSize, spec.normalized);
      attr.name = spec.attr.name || '';
      return attr;
    });
  }
  outGeom.morphTargetsRelative = Boolean(geometry.morphTargetsRelative);
  outGeom.setIndex(new THREE.BufferAttribute(nextVert > 65535 ? newIndices : new Uint16Array(newIndices), 1));

  if (hasGroups && triMats) {
    const triCount = Math.floor(newIndices.length / 3);
    if (triCount > 0) {
      let curMat = triMats[0];
      let gStart = 0;
      for (let t = 1; t < triCount; t++) {
        if (triMats[t] !== curMat) {
          outGeom.addGroup(gStart * 3, (t - gStart) * 3, curMat);
          curMat = triMats[t];
          gStart = t;
        }
      }
      outGeom.addGroup(gStart * 3, (triCount - gStart) * 3, curMat);
    }
  }

  outGeom.name = geometry.name;
  if ((opts.fixNormals || !outGeom.attributes.normal) && nextVert > 0 && newIndices.length >= 3) {
    if (opts.fixNormals && isTopologyChanging(opts)) {
      const fixed = recalculateNormals(outGeom);
      outGeom.setIndex(fixed.index);
      outGeom.setAttribute('normal', fixed.attributes.normal);
      fixed.dispose();
    } else outGeom.computeVertexNormals();
  }
  outGeom.userData = cloneGeometryUserData(geometry.userData);
  outGeom.computeBoundingBox();
  outGeom.computeBoundingSphere();

  const after = {
    verts: nextVert,
    tris: Math.floor(newIndices.length / 3),
    attributes: Object.keys(outGeom.attributes || {}),
    morphKeys: Object.keys(outGeom.morphAttributes || {}),
    groups: outGeom.groups.length,
  };
  return {
    geometry: outGeom,
    report: {
      before,
      after,
      removedDegenerateTris,
      weldedVertices,
      removedIslands,
      filledHoles,
      preservedAttributes: after.attributes,
      preservedMorphTargets: after.morphKeys,
      preservedGroups: after.groups,
      accelBackend,
      warnings,
    },
  };
}

/**
 * Manifold-3D Adapter for Three.js BufferGeometry (Apache-2.0 WASM, zero DOM).
 * Provides guaranteed-manifold CSG booleans (Union, Difference, Intersect, XOR)
 * preserving multi-material groups, normals, and UVs without WASM heap leaks.
 * File: js/core/geometry/manifold-adapter.js
 */
import * as THREE from 'three';

let _mod = null;
let _initPromise = null;

function _isNodeEnv() {
  return typeof process !== 'undefined' && Boolean(process.versions?.node);
}

function _resolveWasmPath(file = 'manifold.wasm') {
  if (typeof self !== 'undefined' && self.location?.origin && /^https?:\/\//i.test(self.location.origin)) {
    return `${self.location.origin}/vendor/manifold-3d/${file}`;
  }
  if (typeof window !== 'undefined' && window.location && /^https?:$/i.test(window.location.protocol)) {
    return `/vendor/manifold-3d/${file}`;
  }
  return new URL(`../../../vendor/manifold-3d/${file}`, import.meta.url).href;
}

/**
 * Initialize Manifold-3D WASM module (idempotent across main thread, Workers, and Node).
 * @returns {Promise<Object>}
 */
export async function initManifold() {
  if (_mod) return _mod;
  if (_initPromise) return _initPromise;
  _initPromise = (async () => {
    try {
      const opts = {};
      if (_isNodeEnv()) {
        const [{ readFile }, { fileURLToPath }] = await Promise.all([
          import('node:fs/promises'),
          import('node:url'),
        ]);
        const wasmPath = fileURLToPath(new URL('../../../vendor/manifold-3d/manifold.wasm', import.meta.url));
        opts.wasmBinary = await readFile(wasmPath);
      } else {
        opts.locateFile = (file) => _resolveWasmPath(file);
      }
      const { default:createManifoldModule } = await import('manifold-3d');
      const mod = await createManifoldModule(opts);
      mod.setup();
      _mod = mod;
      return mod;
    } catch (err) {
      _initPromise = null;
      throw err;
    }
  })();
  return _initPromise;
}

/** @returns {boolean} */
export function isManifoldReady() {
  return Boolean(_mod);
}

// Editing a plain tessellation (no UVs, color layers or groups) is distinct
// from editing the exact CAD solid. Do not carry stale B-Rep data into it.
export function trimSolid(geometry, planes) {
  const spec = { includeNormals:false, includeUVs:false, extras:[] };
  const input = _geometryToManifoldMesh(_mod, geometry, spec);
  if (!input) throw new Error('No solid to bevel.');
  let solid = new _mod.Manifold(input.mesh);
  try {
    const volume = solid.volume();
    for (const { normal, offset } of planes) {
      const next = solid.trimByPlane(normal.toArray(), offset);
      solid.delete();
      solid = next;
    }
    if (solid.status() !== 'NoError' || !(solid.volume() > 0 && solid.volume() < volume)) {
      throw new Error('This cut cannot produce a smaller closed solid.');
    }
    const indexed = _manifoldMeshToGeometry(solid.getMesh(), input.idToMaterial, spec);
    // Face corners need separate normals along the chamfer.
    const result = indexed.toNonIndexed();
    indexed.dispose();
    result.computeVertexNormals();
    result.computeBoundingBox();
    result.computeBoundingSphere();
    return result;
  } finally {
    solid.delete();
  }
}

/**
 * Convert Three.js BufferGeometry into a merged Manifold MeshGL specification.
 * Supports multi-material groups via Manifold.reserveIDs + runOriginalID.
 */
function _geometryToManifoldMesh(mod, geometry, { includeNormals = true, includeUVs = true, extras = [] } = {}) {
  const src = geometry.index ? geometry.toNonIndexed() : geometry;
  const posAttr = src.attributes.position;
  const normAttr = includeNormals ? src.attributes.normal : null;
  const uvAttr = includeUVs ? src.attributes.uv : null;

  const vertCount = posAttr ? posAttr.count : 0;
  const triCount = Math.floor(vertCount / 3);
  if (triCount === 0) {
    if (src !== geometry) src.dispose();
    return null;
  }

  // Build canonical position map to detect degenerate pole triangles while keeping
  // distinct corner normals/UVs separate (mesh.merge(tol) connects coincident positions).
  const numProp = 3 + (includeNormals ? 3 : 0) + (includeUVs ? 2 : 0) + extras.reduce((sum, [, size]) => sum + size, 0);
  const vertProperties = new Float32Array(vertCount * numProp);
  // Keep the original Float32 coordinates. A fixed 1e-5 world grid
  // changes small CAD parts before the library can examine their topology.
  const posKey = (x, y, z) => `${x}_${y}_${z}`;
  const canonPos = new Map();
  const triPosId = new Uint32Array(vertCount);

  const uvOffset = includeNormals ? 6 : 3;
  for (let i = 0; i < vertCount; i += 1) {
    const o = i * numProp;
    const x = posAttr.getX(i), y = posAttr.getY(i), z = posAttr.getZ(i);
    const pk = posKey(x, y, z);
    let canon = canonPos.get(pk);
    if (!canon) { canon = [x, y, z, canonPos.size]; canonPos.set(pk, canon); }
    triPosId[i] = canon[3];
    vertProperties[o] = canon[0];
    vertProperties[o + 1] = canon[1];
    vertProperties[o + 2] = canon[2];
    if (includeNormals) {
      if (normAttr) {
        vertProperties[o + 3] = normAttr.getX(i);
        vertProperties[o + 4] = normAttr.getY(i);
        vertProperties[o + 5] = normAttr.getZ(i);
      } else {
        vertProperties[o + 3] = 0;
        vertProperties[o + 4] = 1;
        vertProperties[o + 5] = 0;
      }
    }
    let offset = o + uvOffset + (includeUVs ? 2 : 0);
    for (const [key, size] of extras) {
      const attr = src.attributes[key];
      for (let c = 0; c < size; ++c) vertProperties[offset++] = attr?.getComponent(i, c) ?? (key === 'color' ? 1 : 0);
    }
    if (includeUVs) {
      vertProperties[o + uvOffset] = uvAttr ? uvAttr.getX(i) : 0;
      vertProperties[o + uvOffset + 1] = uvAttr ? uvAttr.getY(i) : 0;
    }
  }

  // Group non-degenerate triangles by materialIndex so Manifold runOriginalID tracks materials cleanly
  const rawGroups = (src.groups && src.groups.length > 0)
    ? src.groups
    : [{ start: 0, count: triCount * 3, materialIndex: 0 }];

  const triMatIndex = new Uint32Array(triCount);
  for (const g of rawGroups) {
    const tStart = Math.max(0, Math.floor((g.start || 0) / 3));
    const tEnd = Math.min(triCount, Math.floor(((g.start || 0) + (g.count || 0)) / 3));
    const matIdx = Math.max(0, g.materialIndex | 0);
    for (let t = tStart; t < tEnd; t += 1) triMatIndex[t] = matIdx;
  }

  const trisByMat = new Map();
  let validTriCount = 0;
  for (let t = 0; t < triCount; t += 1) {
    const p0 = triPosId[t * 3], p1 = triPosId[t * 3 + 1], p2 = triPosId[t * 3 + 2];
    if (p0 === p1 || p1 === p2 || p2 === p0) continue;
    const m = triMatIndex[t];
    let list = trisByMat.get(m);
    if (!list) { list = []; trisByMat.set(m, list); }
    list.push(t);
    validTriCount += 1;
  }

  if (validTriCount === 0) {
    if (src !== geometry) src.dispose();
    return null;
  }

  const triVerts = new Uint32Array(validTriCount * 3);
  const runIndex = [];
  const runOriginalID = [];
  const idToMaterial = new Map();
  const baseId = mod.Manifold.reserveIDs(Math.max(1, trisByMat.size));
  let writeTri = 0;
  let idOffset = 0;

  for (const [matIdx, triList] of trisByMat.entries()) {
    const origId = baseId + idOffset;
    idOffset += 1;
    idToMaterial.set(origId, matIdx);
    runOriginalID.push(origId);
    runIndex.push(writeTri * 3);
    for (let i = 0; i < triList.length; i += 1) {
      const t = triList[i];
      triVerts[writeTri * 3] = t * 3;
      triVerts[writeTri * 3 + 1] = t * 3 + 1;
      triVerts[writeTri * 3 + 2] = t * 3 + 2;
      writeTri += 1;
    }
  }
  runIndex.push(writeTri * 3);

  if (src !== geometry) src.dispose();

  const rawMesh = new mod.Mesh({
    numProp,
    vertProperties,
    triVerts,
    runIndex: new Uint32Array(runIndex),
    runOriginalID: new Uint32Array(runOriginalID),
  });
  const mesh = rawMesh.merge();
  return { mesh, idToMaterial, numProp, includeNormals, includeUVs };
}

// 3MF uses a topological index, whereas UV/normal seams duplicate the
// vertices of display meshes. Weld in local coordinates before world placement.
// Manifold keeps the original material ID per run even when triangles reorder.
export function closedPrintMesh(geometry) {
  if (!_mod) throw new Error('Manifold has not been initialized.');
  const prep = _geometryToManifoldMesh(_mod, geometry, { includeNormals:false, includeUVs:false });
  if (!prep) throw new Error('Empty 3MF mesh.');
  let solid;
  try {
    solid = new _mod.Manifold(prep.mesh);
    const volume = solid.volume();
    if (solid.status() !== 'NoError' || !Number.isFinite(volume) || !volume) {
      throw new Error('The solid has an open boundary or zero volume.');
    }
    const mesh = solid.getMesh();
    if (mesh.mergeFromVert?.length) throw new Error('Unresolved seams after knitting the solid.');
    const slots = new Uint32Array(mesh.triVerts.length / 3);
    for (let r = 0; r < mesh.runOriginalID.length; r++) {
      const slot = prep.idToMaterial.get(mesh.runOriginalID[r]);
      if (slot == null) throw new Error('Missing material ID for a print face.');
      slots.fill(slot, mesh.runIndex[r]/3, mesh.runIndex[r+1]/3);
    }
    return { positions:mesh.vertProperties, indices:mesh.triVerts, slots, volume };
  } finally {
    solid?.delete();
  }
}

function _manifoldMeshToGeometry(mesh, idToMaterial, { includeNormals, includeUVs, extras, preserveGroups = false }) {
  const { numProp, vertProperties, triVerts, runIndex, runOriginalID } = mesh;
  const numVerts = vertProperties ? Math.floor(vertProperties.length / numProp) : 0;
  const out = new THREE.BufferGeometry();
  if (numVerts === 0 || !triVerts || triVerts.length === 0) return out;

  const positions = new Float32Array(numVerts * 3);
  const normals = includeNormals ? new Float32Array(numVerts * 3) : null;
  const uvs = includeUVs ? new Float32Array(numVerts * 2) : null;
  const uvOffset = includeNormals ? 6 : 3;

  for (let i = 0; i < numVerts; i += 1) {
    const o = i * numProp;
    positions[i * 3] = vertProperties[o];
    positions[i * 3 + 1] = vertProperties[o + 1];
    positions[i * 3 + 2] = vertProperties[o + 2];
    if (normals) {
      normals[i * 3] = vertProperties[o + 3];
      normals[i * 3 + 1] = vertProperties[o + 4];
      normals[i * 3 + 2] = vertProperties[o + 5];
    }
    if (uvs) {
      uvs[i * 2] = vertProperties[o + uvOffset];
      uvs[i * 2 + 1] = vertProperties[o + uvOffset + 1];
    }
  }

  out.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  if (normals) out.setAttribute('normal', new THREE.BufferAttribute(normals, 3));
  else out.computeVertexNormals();
  if (uvs) out.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
  let offset = uvOffset + (includeUVs ? 2 : 0);
  for (const [key, size] of extras) {
    const array = new Float32Array(numVerts * size);
    for (let i = 0; i < numVerts; ++i) {
      const start = i * numProp + offset;
      array.set(vertProperties.subarray(start, start + size), i * size);
    }
    out.setAttribute(key, new THREE.BufferAttribute(array, size));
    offset += size;
  }
  out.setIndex(new THREE.BufferAttribute(new Uint32Array(triVerts), 1));

  if (preserveGroups && runIndex && runOriginalID && runOriginalID.length > 0) {
    out.clearGroups();
    for (let r = 0; r < runOriginalID.length; r += 1) {
      const start = runIndex[r] ?? 0;
      const end = runIndex[r + 1] ?? triVerts.length;
      const count = end - start;
      if (count > 0) {
        const matIdx = idToMaterial.get(runOriginalID[r]) ?? 0;
        out.addGroup(start, count, matIdx);
      }
    }
  }

  out.computeBoundingBox();
  out.computeBoundingSphere();
  return out;
}

/**
 * Perform guaranteed-manifold CSG boolean operation synchronously (after initManifold()).
 * @param {THREE.BufferGeometry} geoA
 * @param {THREE.BufferGeometry} geoB
 * @param {'difference'|'subtract'|'union'|'intersect'|'xor'} [op='difference']
 * @param {{ preserveGroups?: boolean }} [options]
 * @returns {THREE.BufferGeometry|null} Returns null if Manifold is uninitialized or inputs are non-manifold.
 */
export function booleanManifold(geoA, geoB, op = 'difference', options = {}) {
  const mod = _mod;
  if (!mod || !geoA?.attributes?.position || !geoB?.attributes?.position) return null;

  const includeNormals = Boolean(geoA.attributes.normal || geoB.attributes.normal);
  const includeUVs = Boolean(geoA.attributes.uv || geoB.attributes.uv);

  const extras = ['uv1', 'uv2', 'uv3', 'color'].filter(k => geoA.attributes[k]).map(k => [k, geoA.attributes[k].itemSize]);
  const prepA = _geometryToManifoldMesh(mod, geoA, { includeNormals, includeUVs, extras });
  const prepB = _geometryToManifoldMesh(mod, geoB, { includeNormals, includeUVs, extras });
  if (!prepA || !prepB) return null;

  const mergedIds = new Map(prepA.idToMaterial);
  const offsetMatB = options.cutterMaterialOffset ?? 0;
  for (const [k, v] of prepB.idToMaterial.entries()) mergedIds.set(k, v + offsetMatB);

  let mA = null;
  let mB = null;
  let mOut = null;
  try {
    mA = new mod.Manifold(prepA.mesh);
    mB = new mod.Manifold(prepB.mesh);
    if (mA.status?.() && mA.status() !== 'NoError') return null;
    if (mB.status?.() && mB.status() !== 'NoError') return null;

    const normOp = String(op || 'difference').toLowerCase();
    if (normOp === 'union' || normOp === 'addition') {
      mOut = mA.add(mB);
    } else if (normOp === 'intersect' || normOp === 'intersection') {
      mOut = mA.intersect(mB);
    } else if (normOp === 'xor') {
      const ab = mA.subtract(mB);
      const ba = mB.subtract(mA);
      try {
        mOut = ab.add(ba);
      } finally {
        ab.delete();
        ba.delete();
      }
    } else {
      mOut = mA.subtract(mB);
    }

    const outMesh = mOut.getMesh();
    const result = _manifoldMeshToGeometry(outMesh, mergedIds, {
      includeNormals,
      includeUVs,
      extras, preserveGroups: Boolean(options.preserveGroups),
    });
    return result;
  } catch (_) {
    return null;
  } finally {
    try { mOut?.delete?.(); } catch (_) { /* ignore */ }
    try { mB?.delete?.(); } catch (_) { /* ignore */ }
    try { mA?.delete?.(); } catch (_) { /* ignore */ }
  }
}

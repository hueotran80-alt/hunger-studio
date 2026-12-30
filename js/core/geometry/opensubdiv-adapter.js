/**
 * Pixar OpenSubdiv WASM Adapter for Three.js BufferGeometry (zero DOM dependencies).
 * Supports Catmull-Clark level 1..4 on mixed quad/triangle meshes with
 * face-varying UV interpolation, automatic quad pairing from triangle meshes,
 * and deterministic WASM cleanup.
 * File: js/core/geometry/opensubdiv-adapter.js
 */
import { refineVertexData, remapAttribute } from './vertex-data.js';
import * as THREE from 'three';

let _osd = null;
let _initPromise = null;

function _isNodeEnv() {
  return typeof process !== 'undefined' && Boolean(process.versions?.node);
}

function _resolveWasmPath(file = 'opensubdiv.wasm') {
  if (typeof self !== 'undefined' && self.location?.origin && /^https?:\/\//i.test(self.location.origin)) {
    return `${self.location.origin}/vendor/opensubdiv/${file}`;
  }
  if (typeof window !== 'undefined' && window.location && /^https?:$/i.test(window.location.protocol)) {
    return `/vendor/opensubdiv/${file}`;
  }
  return new URL(`../../../vendor/opensubdiv/${file}`, import.meta.url).href;
}

/**
 * Initialize Pixar OpenSubdiv WASM module once (Browser, Worker, or Node).
 * @returns {Promise<Object>}
 */
export async function initOpenSubdiv() {
  if (_osd) return _osd;
  if (_initPromise) return _initPromise;
  _initPromise = (async () => {
    try {
      const opts = {};
      if (_isNodeEnv()) {
        const [{ readFile }, { fileURLToPath }] = await Promise.all([
          import('node:fs/promises'),
          import('node:url'),
        ]);
        const wasmPath = fileURLToPath(new URL('../../../vendor/opensubdiv/opensubdiv.wasm', import.meta.url));
        const wasmBytes = await readFile(wasmPath);
        opts.instantiateWasm = (info, cb) => {
          WebAssembly.instantiate(wasmBytes, info).then((res) => cb(res.instance));
          return {};
        };
      } else {
        opts.locateFile = (file) => _resolveWasmPath(file);
      }
      const { default:OpenSubdivFactory } = await import('@nasedkinpv/opensubdiv-wasm');
      _osd = await OpenSubdivFactory(opts);
      return _osd;
    } catch (err) {
      _initPromise = null;
      throw err;
    }
  })();
  return _initPromise;
}

/** @returns {boolean} */
export function isOpenSubdivReady() {
  return Boolean(_osd);
}

export function buildSubdivisionCage(geometry) {
  const { position: posAttr, uv: uvAttr } = geometry.attributes;
  const vertCount = geometry.index?.count ?? posAttr.count;
  const triCount = Math.floor(vertCount / 3);

  const sources = [];
  const material = new Uint32Array(triCount);
  for (const group of geometry.groups) material.fill(group.materialIndex, group.start/3, (group.start+group.count)/3);
  const faceMaterials = [];
  const extra = Object.entries(geometry.attributes).filter(([key]) => !['position','normal','uv'].includes(key)).map(([,a]) => a);
  extra.push(...Object.values(geometry.morphAttributes).flat());
  const pMap = new Map();
  const positions = [];
  const uvMap = new Map();
  const uvs = [];

  const triPos = new Int32Array(triCount * 3);
  const triUV = uvAttr ? new Int32Array(triCount * 3) : null;
  const triNormals = new Float32Array(triCount * 3);

  const qKey = (a, b, c) => `${Math.round(a * 1e5)}_${Math.round(b * 1e5)}_${Math.round(c * 1e5)}`;
  const uvKey = (u, v) => `${Math.round(u * 1e6)}_${Math.round(v * 1e6)}`;

  for (let t = 0; t < triCount; t += 1) {
    for (let c = 0; c < 3; c += 1) {
      const i = t * 3 + c;
      const src = geometry.index ? geometry.index.array[i] : i;
      const x = posAttr.getX(src), y = posAttr.getY(src), z = posAttr.getZ(src);
      let k = qKey(x, y, z);
      for (const attr of extra) {
        for (let j = 0; j < attr.itemSize; j++) k += ',' + attr.getComponent(src,j);
      }
      let vi = pMap.get(k);
      if (vi === undefined) {
        vi = positions.length / 3;
        positions.push(x, y, z);
        sources.push(src);
        pMap.set(k, vi);
      }
      triPos[i] = vi;

      if (triUV && uvAttr) {
        const u = uvAttr.getX(src), v = uvAttr.getY(src);
        const uk = uvKey(u, v);
        let ui = uvMap.get(uk);
        if (ui === undefined) {
          ui = uvs.length / 2;
          uvs.push(u, v);
          uvMap.set(uk, ui);
        }
        triUV[i] = ui;
      }
    }

    const i0 = triPos[t * 3] * 3, i1 = triPos[t * 3 + 1] * 3, i2 = triPos[t * 3 + 2] * 3;
    const ax = positions[i1] - positions[i0], ay = positions[i1 + 1] - positions[i0 + 1], az = positions[i1 + 2] - positions[i0 + 2];
    const bx = positions[i2] - positions[i0], by = positions[i2 + 1] - positions[i0 + 1], bz = positions[i2 + 2] - positions[i0 + 2];
    let nx = ay * bz - az * by, ny = az * bx - ax * bz, nz = ax * by - ay * bx;
    const len = Math.hypot(nx, ny, nz) || 1;
    triNormals[t * 3] = nx / len;
    triNormals[t * 3 + 1] = ny / len;
    triNormals[t * 3 + 2] = nz / len;
  }

  // Pair adjacent coplanar triangles into true CCW quads for clean Catmull-Clark topology
  const edgeToTris = new Map();
  for (let t = 0; t < triCount; t += 1) {
    const a = triPos[t * 3], b = triPos[t * 3 + 1], c = triPos[t * 3 + 2];
    for (const [u, v] of [[a, b], [b, c], [c, a]]) {
      const ek = u < v ? `${u}_${v}` : `${v}_${u}`;
      let list = edgeToTris.get(ek);
      if (!list) { list = []; edgeToTris.set(ek, list); }
      list.push(t);
    }
  }

  const used = new Uint8Array(triCount);
  const faceIndices = [];
  const faceUVIndices = triUV ? [] : null;
  const faceSizes = [];

  for (let t = 0; t < triCount; t += 1) {
    if (used[t]) continue;
    faceMaterials.push(material[t]);
    const a = triPos[t * 3], b = triPos[t * 3 + 1], c = triPos[t * 3 + 2];
    const edges = [[a, b, c, 0, 1, 2], [b, c, a, 1, 2, 0], [c, a, b, 2, 0, 1]];
    let paired = false;

    for (const [e0, e1, oppA, iA0, iA1, iOppA] of edges) {
      const ek = e0 < e1 ? `${e0}_${e1}` : `${e1}_${e0}`;
      const list = edgeToTris.get(ek);
      if (!list || list.length !== 2) continue;
      const other = list[0] === t ? list[1] : list[0];
      if (other <= t || used[other] || material[t] !== material[other]) continue;

      const dot = triNormals[t * 3] * triNormals[other * 3] +
                  triNormals[t * 3 + 1] * triNormals[other * 3 + 1] +
                  triNormals[t * 3 + 2] * triNormals[other * 3 + 2];
      if (dot < 0.999) continue;

      const oVerts = [triPos[other * 3], triPos[other * 3 + 1], triPos[other * 3 + 2]];
      let iOppB = -1;
      for (let k = 0; k < 3; k += 1) {
        if (oVerts[k] !== e0 && oVerts[k] !== e1) { iOppB = k; break; }
      }
      if (iOppB === -1) continue;
      if (triUV && (triUV[t*3+iA0] !== triUV[other*3+oVerts.indexOf(e0)] ||
                    triUV[t*3+iA1] !== triUV[other*3+oVerts.indexOf(e1)])) continue;
      const oppB = oVerts[iOppB];

      // Quad winding: oppA -> e0 -> oppB -> e1 preserves triangle (oppA, e0, e1) winding
      faceIndices.push(oppA, e0, oppB, e1);
      if (faceUVIndices && triUV) {
        faceUVIndices.push(
          triUV[t * 3 + iOppA],
          triUV[t * 3 + iA0],
          triUV[other * 3 + iOppB],
          triUV[t * 3 + iA1]
        );
      }
      faceSizes.push(4);
      used[t] = 1;
      used[other] = 1;
      paired = true;
      break;
    }

    if (!paired) {
      used[t] = 1;
      faceIndices.push(a, b, c);
      if (faceUVIndices && triUV) {
        faceUVIndices.push(triUV[t * 3], triUV[t * 3 + 1], triUV[t * 3 + 2]);
      }
      faceSizes.push(3);
    }
  }

  return {
    sources, faceMaterials,
    positions: new Float32Array(positions),
    faceIndices: new Int32Array(faceIndices),
    faceSizes: new Int32Array(faceSizes),
    uvs: uvs.length ? new Float32Array(uvs) : null,
    faceUVIndices: faceUVIndices ? new Int32Array(faceUVIndices) : null,
  };
}

// Three uses one index for all attributes. Share an output vertex only when
// both OpenSubdiv indices agree, so a UV seam still has two distinct vertices.
function indexFaceVaryingUVs(positions, normals, indices, uvs, uvIndices) {
  const out = new THREE.BufferGeometry();
  const pairs = new Map();
  const corners = [], texCoords = [];
  const triangles = new Uint32Array(indices.length);
  for (let i = 0; i < indices.length; i++) {
    const vi = indices[i], ui = uvIndices[i];
    const key = vi + '/' + ui;
    let index = pairs.get(key);
    if (index === undefined) {
      index = corners.length;
      pairs.set(key, index);
      corners.push(vi);
      texCoords.push(ui);
    }
    triangles[i] = index;
  }
  out.setIndex(new THREE.BufferAttribute(triangles, 1));
  out.setAttribute('position', remapAttribute(new THREE.BufferAttribute(positions, 3), corners));
  out.setAttribute('normal', remapAttribute(new THREE.BufferAttribute(normals, 3), corners));
  out.setAttribute('uv', remapAttribute(new THREE.BufferAttribute(uvs, 2), texCoords));
  out.computeBoundingBox();
  out.computeBoundingSphere();
  return {out, corners};
}

/**
 * Subdivide geometry using Pixar OpenSubdiv WASM (Catmull-Clark + face-varying UV).
 * Returns null if OpenSubdiv is not yet initialized, or for simple/crease modes handled elsewhere.
 * @param {THREE.BufferGeometry} geometry
 * @param {Object} [params]
 * @returns {THREE.BufferGeometry|null}
 */
export function subdivideOpenSubdiv(geometry, params = {}) {
  const mod = _osd;
  if (!mod || !geometry?.attributes?.position) return null;
  if (params.subdivisionType === 'simple') return null;

  const crease = params.crease ?? 0;
  if ((typeof crease === 'number' && crease > 0.001) || (crease instanceof Map && crease.size > 0)) {
    return null;
  }

  const levels = Math.max(1, Math.min(4, Math.floor(params.levels ?? 1)));
  const uvSmooth = params.uvSmooth !== false;
  const prep = buildSubdivisionCage(geometry);
  if (prep.faceSizes.length === 0) return geometry.clone();

  const boundaryInterp = uvSmooth ? mod.BOUNDARY_EDGE_ONLY : mod.BOUNDARY_NONE;
  const allQuads = prep.faceSizes.every((s) => s === 4);
  const subMesh = new mod.SubdivisionMesh();

  try {
    let ok = false;
    if (allQuads) {
      if (prep.uvs && prep.faceUVIndices) {
        ok = subMesh.initFromQuadsWithUVs(
          prep.positions, prep.faceIndices, prep.faceSizes.length, levels, boundaryInterp,
          prep.uvs, prep.faceUVIndices, prep.uvs.length / 2
        );
      } else {
        ok = subMesh.initFromQuads(prep.positions, prep.faceIndices, prep.faceSizes.length, levels, boundaryInterp);
      }
    } else if (prep.uvs && prep.faceUVIndices) {
      ok = subMesh.initFromPolygonsWithUVs(
        prep.positions, prep.faceIndices, prep.faceSizes, levels, boundaryInterp,
        prep.uvs, prep.faceUVIndices, prep.uvs.length / 2
      );
    } else {
      ok = subMesh.initFromPolygons(prep.positions, prep.faceIndices, prep.faceSizes, levels, boundaryInterp);
    }

    if (!ok) return null;

    const positions = subMesh.getPositions().slice();
    const normals = subMesh.getNormals().slice();
    const indices = subMesh.getIndices().slice();

    function finish(out, corners) {
      if (geometry.groups.length) {
        // Each polygon yields one child quad per corner, then four per level.
        let start = 0;
        for (let i = 0; i < prep.faceSizes.length; i++) {
          const count = prep.faceSizes[i] * 6 * 4 ** (levels - 1);
          const last = out.groups.at(-1);
          if (last && last.materialIndex === prep.faceMaterials[i]) last.count += count;
          else out.addGroup(start, count, prep.faceMaterials[i]);
          start += count;
        }
        if (start !== indices.length) throw new Error('Unexpected subdivision face order');
      }
      refineVertexData(geometry, out, subMesh, prep.sources, corners);
      return out;
    }

    if (subMesh.hasUVData()) {
      const uvs = subMesh.getUVs().slice();
      const uvIndices = subMesh.getUVIndices().slice();
      if (uvIndices.length === indices.length && uvs.length > 0) {
        const {out, corners} = indexFaceVaryingUVs(positions, normals, indices, uvs, uvIndices);
        return finish(out, corners);
      }
    }

    const out = new THREE.BufferGeometry();
    out.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    out.setAttribute('normal', new THREE.BufferAttribute(normals, 3));
    out.setIndex(new THREE.BufferAttribute(indices, 1));
    out.computeBoundingBox();
    out.computeBoundingSphere();
    return finish(out, null);
  } finally {
    try { subMesh.delete(); } catch (_) { /* ignore */ }
  }
}

import { remapVertexData } from './vertex-data.js';
import * as THREE from 'three';
import createXAtlas from 'xatlas-wasm';

let _xatlasMod = null;
let _xatlasInitPromise = null;

function _isNodeEnv() {
  return typeof process !== 'undefined' && Boolean(process.versions?.node);
}

function _resolveWasmPath(file = 'xatlas.wasm') {
  if (!_isNodeEnv()) {
    if (typeof self !== 'undefined' && self.location?.origin && /^https?:\/\//i.test(self.location.origin)) {
      return `${self.location.origin}/vendor/xatlas/${file}`;
    }
    if (typeof window !== 'undefined' && window.location && /^https?:$/i.test(window.location.protocol)) {
      return `/vendor/xatlas/${file}`;
    }
  }
  return new URL(`../../../vendor/xatlas/${file}`, import.meta.url).href;
}

/**
 * Initialize xatlas-wasm singleton once (browser, worker, or Node headless).
 * @returns {Promise<object>}
 */
export async function initXatlas() {
  if (_xatlasMod) return _xatlasMod;
  if (_xatlasInitPromise) return _xatlasInitPromise;

  _xatlasInitPromise = (async () => {
    const opts = {
      locateFile: (path) => _resolveWasmPath(path),
    };
    if (_isNodeEnv()) {
      const { readFile } = await import(/* @vite-ignore */ 'node:fs/promises');
      const { fileURLToPath } = await import(/* @vite-ignore */ 'node:url');
      opts.wasmBinary = await readFile(fileURLToPath(_resolveWasmPath('xatlas.wasm')));
    }
    _xatlasMod = await createXAtlas(opts);
    return _xatlasMod;
  })().catch((err) => {
    _xatlasInitPromise = null;
    throw err;
  });

  return _xatlasInitPromise;
}

export function isXatlasReady() {
  return _xatlasMod !== null;
}

export function getXatlasSync() {
  return _xatlasMod;
}

function _extractTightFloat32(attr, itemSize) {
  const count = attr.count;
  if (!attr.isInterleavedBufferAttribute && attr.array instanceof Float32Array && attr.itemSize === itemSize) {
    return attr.array;
  }
  const out = new Float32Array(count * itemSize);
  for (let i = 0; i < count; i++) {
    const base = i * itemSize;
    out[base] = attr.getX(i);
    if (itemSize >= 2) out[base + 1] = attr.getY(i);
    if (itemSize >= 3) out[base + 2] = attr.getZ(i);
  }
  return out;
}

function _buildFaceMaterialData(geometry, triCount) {
  if (!geometry.groups?.length) return undefined;
  const faceMat = new Uint32Array(triCount);
  for (const g of geometry.groups) {
    const startTri = Math.max(0, Math.floor(g.start / 3));
    const endTri = Number.isFinite(g.count)
      ? Math.min(triCount, Math.ceil((g.start + g.count) / 3))
      : triCount;
    const matIdx = Math.max(0, g.materialIndex || 0);
    for (let t = startTri; t < endTri; t++) {
      faceMat[t] = matIdx;
    }
  }
  return faceMat;
}

function _runXatlas(mod, geometry, options = {}) {
  const posAttr = geometry?.attributes?.position;
  if (!posAttr || posAttr.count < 3) {
    return {
      geometry: geometry ? geometry.clone() : new THREE.BufferGeometry(),
      chartCount: 0,
      utilization: 0,
      width: 0,
      height: 0,
    };
  }

  const normAttr = geometry.attributes.normal;
  const uvAttr = geometry.attributes.uv;
  const positions = _extractTightFloat32(posAttr, 3);
  const normals = normAttr ? _extractTightFloat32(normAttr, 3) : undefined;
  const useInputMeshUvs = Boolean(options.useInputMeshUvs && uvAttr);
  const uvs = useInputMeshUvs ? _extractTightFloat32(uvAttr, 2) : undefined;

  let indices;
  if (geometry.index) {
    const arr = geometry.index.array;
    indices = (arr instanceof Uint16Array || arr instanceof Uint32Array) ? arr : new Uint32Array(arr);
  }
  const triCount = indices ? Math.floor(indices.length / 3) : Math.floor(posAttr.count / 3);
  const faceMaterialData = _buildFaceMaterialData(geometry, triCount);

  const atlas = mod.createAtlas();
  try {
    const addErr = atlas.addMesh({
      positions,
      normals,
      uvs,
      indices,
      faceMaterialData,
      meshCountHint: 1,
    });
    if (addErr !== mod.AddMeshError.Success) {
      throw new Error(`xatlas addMesh failed: ${mod.addMeshErrorString(addErr)}`);
    }

    const chartOptions = {
      maxChartArea: options.maxChartArea ?? 0,
      maxBoundaryLength: options.maxBoundaryLength ?? 0,
      normalDeviationWeight: options.normalDeviationWeight ?? 2.0,
      roundnessWeight: options.roundnessWeight ?? 0.01,
      straightnessWeight: options.straightnessWeight ?? 6.0,
      normalSeamWeight: options.normalSeamWeight ?? 4.0,
      textureSeamWeight: options.textureSeamWeight ?? 0.5,
      maxCost: options.maxCost ?? 2.0,
      maxIterations: options.maxIterations ?? 1,
      useInputMeshUvs,
      fixWinding: Boolean(options.fixWinding),
    };

    const packOptions = {
      maxChartSize: options.maxChartSize ?? 0,
      padding: options.padding ?? 2,
      texelsPerUnit: options.texelsPerUnit ?? 0,
      resolution: options.resolution ?? 0,
      bilinear: options.bilinear ?? true,
      blockAlign: options.blockAlign ?? false,
      bruteForce: options.bruteForce ?? false,
      createImage: false,
      rotateChartsToAxis: options.rotateChartsToAxis ?? true,
      rotateCharts: options.rotateCharts ?? true,
    };

    atlas.generate(chartOptions, packOptions);

    const outMesh = atlas.getMesh(0);
    const width = atlas.width || 0;
    const height = atlas.height || 0;
    if (!outMesh || outMesh.vertexCount === 0 || outMesh.indexCount === 0 || width <= 0 || height <= 0) {
      return {
        geometry: geometry.clone(),
        chartCount: 0,
        utilization: 0,
        width: 0,
        height: 0,
      };
    }

    const outCount = outMesh.vertexCount;
    const xref = new Uint32Array(outCount);
    const outUv = new Float32Array(outCount * 2);
    for (let i = 0; i < outCount; i++) {
      const v = outMesh.vertices[i];
      xref[i] = v.xref;
      if (v.atlasIndex >= 0) {
        outUv[i * 2] = v.uv[0] / width;
        outUv[i * 2 + 1] = v.uv[1] / height;
      }
    }

    const outGeom = new THREE.BufferGeometry();
    remapVertexData(geometry, outGeom, xref, true);
    outGeom.setAttribute('uv', new THREE.BufferAttribute(outUv, 2));

    // xatlas keeps triangle order and splits corners. Its chart.material can be
    // zero even for distinct source materials. Verify lineage before copying.
    const ids = outMesh.indices;
    if (ids.length !== triCount * 3) throw new Error('Unexpected xatlas index count');
    for (let i = 0; i < ids.length; ++i) {
      if (xref[ids[i]] !== (indices ? indices[i] : i)) throw new Error('Unexpected xatlas face order');
    }
    const Index = outCount < 65535 ? Uint16Array : Uint32Array;
    outGeom.setIndex(new THREE.BufferAttribute(new Index(ids), 1));
    outGeom.groups = geometry.groups.map(g => ({ ...g }));
    outGeom.drawRange = { ...geometry.drawRange };

    if (!outGeom.attributes.normal) {
      outGeom.computeVertexNormals();
    }
    outGeom.computeBoundingBox();
    outGeom.computeBoundingSphere();

    const utilization = typeof atlas.getUtilization === 'function' ? atlas.getUtilization(0) : 0;
    return {
      geometry: outGeom,
      chartCount: outMesh.chartCount || atlas.chartCount || 0,
      utilization,
      width,
      height,
    };
  } finally {
    atlas.destroy();
  }
}

/**
 * Unwrap & pack BufferGeometry UVs via xatlas-wasm (async).
 * Preserves positions, normals, colors, groups, skinIndex/skinWeight, and morphAttributes.
 */
export async function unwrapGeometryXatlas(geometry, options = {}) {
  const mod = await initXatlas();
  return _runXatlas(mod, geometry, options);
}

/**
 * Synchronous xatlas unwrap when xatlas-wasm has already been pre-warmed.
 */
export function unwrapGeometryXatlasSync(geometry, options = {}) {
  if (!_xatlasMod) {
    throw new Error('xatlas-wasm is not initialized; call initXatlas() first.');
  }
  return _runXatlas(_xatlasMod, geometry, options);
}

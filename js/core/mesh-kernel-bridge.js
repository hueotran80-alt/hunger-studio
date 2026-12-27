/**
 * @file mesh-kernel-bridge.js
 * @description High-performance WebAssembly bridge connecting Three.js BufferGeometry
 * to the Rust Mesh Kernel for fast vertex welding, half-edge topology, and subdivision.
 * Works both in the main browser thread, inside Web Workers, and in Node.js test runners.
 */

import { MeshoptSimplifier } from 'meshoptimizer/simplifier';

let wasmInstance = null;
let wasmExports = null;
let isInitializing = false;
let initPromise = null;

/**
 * Initializes the Rust Mesh Kernel WASM module.
 * @param {string|ArrayBuffer} [wasmSource] URL, relative path, or ArrayBuffer of the .wasm file.
 * @returns {Promise<boolean>} True if initialized successfully, false otherwise.
 */
export async function initMeshKernel(wasmSource = null) {
  if (wasmExports) return true;
  if (isInitializing) return initPromise;

  isInitializing = true;
  initPromise = (async () => {
    try {
      let bytes = null;

      if (wasmSource instanceof ArrayBuffer || wasmSource instanceof Uint8Array) {
        bytes = wasmSource;
      } else if (typeof process !== 'undefined' && process.versions && process.versions.node) {
        // Node.js environment (for tests)
        const fs = await import('fs');
        const path = await import('path');
        const defaultPath = path.resolve(process.cwd(), 'vendor/wasm/mesh_kernel.wasm');
        const targetPath = typeof wasmSource === 'string' ? wasmSource : defaultPath;
        bytes = fs.readFileSync(targetPath);
      } else {
        // Browser / Web Worker environment
        const defaultUrl = new URL('../../vendor/wasm/mesh_kernel.wasm', import.meta.url).href;
        const targetUrl = typeof wasmSource === 'string' ? wasmSource : defaultUrl;
        const response = await fetch(targetUrl);
        if (!response.ok) throw new Error(`HTTP ${response.status} loading ${targetUrl}`);
        bytes = await response.arrayBuffer();
      }

      const { instance } = await WebAssembly.instantiate(bytes, {});
      wasmInstance = instance;
      wasmExports = instance.exports;

      const version = wasmExports.mesh_kernel_version ? wasmExports.mesh_kernel_version() : 0;
      console.log(`[MeshKernel] Rust WASM Kernel initialized (version: ${version})`);
      await MeshoptSimplifier.ready.catch(() => {});
      return true;
    } catch (err) {
      console.warn('[MeshKernel] Failed to initialize Rust WASM Kernel; falling back to JS:', err.message);
      wasmExports = null;
      wasmInstance = null;
      return false;
    } finally {
      isInitializing = false;
    }
  })();

  return initPromise;
}

/**
 * Checks if the Rust WASM kernel is loaded and ready.
 * @returns {boolean}
 */
export function isMeshKernelReady() {
  return wasmExports !== null;
}

export function getMeshKernelVersion() {
  return wasmExports && typeof wasmExports.mesh_kernel_version === 'function'
    ? (wasmExports.mesh_kernel_version() >>> 0)
    : 0;
}

/**
 * Welds vertices within tolerance and extracts unique edges and clean index buffer in Rust WASM.
 * @param {Float32Array} positions Contiguous x, y, z vertex coordinates
 * @param {Uint32Array|Uint16Array|null} [indices] Triangle indices (null if non-indexed)
 * @param {number} [tolerance=0.0001] Spatial welding distance threshold
 * @returns {{
 *   vertices: Float32Array,
 *   indices: Uint32Array,
 *   edges: Uint32Array,
 *   normals: Float32Array,
 *   map: Uint32Array
 * }|null}
 */
export function weldAndExtractTopology(positions, indices = null, tolerance = 0.0001) {
  if (!wasmExports) return null;
  if (!positions || positions.length < 3) return null;

  const posBytes = positions.byteLength;
  const posPtr = wasmExports.mesh_kernel_alloc(posBytes);
  if (!posPtr) return null;

  const memoryBuffer = wasmExports.memory.buffer;
  new Float32Array(memoryBuffer, posPtr, positions.length).set(positions);

  let indexPtr = 0;
  let indexLen = 0;
  let indexBytes = 0;

  if (indices && indices.length >= 3) {
    indexLen = indices.length;
    indexBytes = indexLen * 4;
    indexPtr = wasmExports.mesh_kernel_alloc(indexBytes);
    if (!indexPtr) {
      wasmExports.mesh_kernel_free(posPtr, posBytes);
      return null;
    }
    const idxTarget = new Uint32Array(wasmExports.memory.buffer, indexPtr, indexLen);
    if (indices instanceof Uint32Array) {
      idxTarget.set(indices);
    } else {
      for (let i = 0; i < indexLen; i++) idxTarget[i] = indices[i];
    }
  }

  const ok = wasmExports.mesh_kernel_weld(posPtr, positions.length, indexPtr, indexLen, tolerance);

  // Free input buffers immediately
  wasmExports.mesh_kernel_free(posPtr, posBytes);
  if (indexPtr) wasmExports.mesh_kernel_free(indexPtr, indexBytes);

  if (!ok) return null;

  // Read output buffers from WASM linear memory
  const mem = wasmExports.memory.buffer;

  const outVertsPtr = wasmExports.mesh_kernel_get_out_vertices_ptr();
  const outVertsLen = wasmExports.mesh_kernel_get_out_vertices_len();
  const vertices = new Float32Array(mem, outVertsPtr, outVertsLen).slice();

  const outIdxPtr = wasmExports.mesh_kernel_get_out_indices_ptr();
  const outIdxLen = wasmExports.mesh_kernel_get_out_indices_len();
  const outIndices = new Uint32Array(mem, outIdxPtr, outIdxLen).slice();

  const outEdgesPtr = wasmExports.mesh_kernel_get_out_edges_ptr();
  const outEdgesLen = wasmExports.mesh_kernel_get_out_edges_len();
  const edges = new Uint32Array(mem, outEdgesPtr, outEdgesLen).slice();

  const outNormalsPtr = wasmExports.mesh_kernel_get_out_normals_ptr();
  const outNormalsLen = wasmExports.mesh_kernel_get_out_normals_len();
  const normals = new Float32Array(mem, outNormalsPtr, outNormalsLen).slice();

  const outMapPtr = wasmExports.mesh_kernel_get_out_map_ptr();
  const outMapLen = wasmExports.mesh_kernel_get_out_map_len();
  const map = new Uint32Array(mem, outMapPtr, outMapLen).slice();

  return {
    vertices,
    indices: outIndices,
    edges,
    normals,
    map
  };
}

/**
 * Subdivides a mesh in Rust WASM (splits each triangle into 4).
 * @param {Float32Array} positions
 * @param {Uint32Array|Uint16Array} indices
 * @param {boolean} [smooth=false] If true, applies Laplacian smoothing
 * @returns {{
 *   vertices: Float32Array,
 *   indices: Uint32Array,
 *   edges: Uint32Array
 * }|null}
 */
export function subdivideMesh(positions, indices, smooth = false) {
  if (!wasmExports) return null;
  if (!positions || positions.length < 3 || !indices || indices.length < 3) return null;

  const posBytes = positions.byteLength;
  const posPtr = wasmExports.mesh_kernel_alloc(posBytes);
  if (!posPtr) return null;

  new Float32Array(wasmExports.memory.buffer, posPtr, positions.length).set(positions);

  const indexLen = indices.length;
  const indexBytes = indexLen * 4;
  const indexPtr = wasmExports.mesh_kernel_alloc(indexBytes);
  if (!indexPtr) {
    wasmExports.mesh_kernel_free(posPtr, posBytes);
    return null;
  }

  const idxTarget = new Uint32Array(wasmExports.memory.buffer, indexPtr, indexLen);
  if (indices instanceof Uint32Array) {
    idxTarget.set(indices);
  } else {
    for (let i = 0; i < indexLen; i++) idxTarget[i] = indices[i];
  }

  const ok = wasmExports.mesh_kernel_subdivide(posPtr, positions.length, indexPtr, indexLen, smooth ? 1 : 0);

  wasmExports.mesh_kernel_free(posPtr, posBytes);
  wasmExports.mesh_kernel_free(indexPtr, indexBytes);

  if (!ok) return null;

  const mem = wasmExports.memory.buffer;

  const outVertsPtr = wasmExports.mesh_kernel_get_out_vertices_ptr();
  const outVertsLen = wasmExports.mesh_kernel_get_out_vertices_len();
  const vertices = new Float32Array(mem, outVertsPtr, outVertsLen).slice();

  const outIdxPtr = wasmExports.mesh_kernel_get_out_indices_ptr();
  const outIdxLen = wasmExports.mesh_kernel_get_out_indices_len();
  const outIndices = new Uint32Array(mem, outIdxPtr, outIdxLen).slice();

  const outEdgesPtr = wasmExports.mesh_kernel_get_out_edges_ptr();
  const outEdgesLen = wasmExports.mesh_kernel_get_out_edges_len();
  const edges = new Uint32Array(mem, outEdgesPtr, outEdgesLen).slice();

  return {
    vertices,
    indices: outIndices,
    edges
  };
}

/**
 * Mapping from SculptMode brush names to Rust kernel `brush_id` integers.
 */
export const SCULPT_BRUSH_IDS = Object.freeze({
  draw: 0,
  grab: 1,
  inflate: 2,
  smooth: 3,
  flatten: 4,
  clay: 5,
  pinch: 6,
  crease: 7,
  snake_hook: 8,
  mask: 9
});

/**
 * Execute a Sculpt Mode 2.0 brush stroke in Rust WASM on `positions` (and `mask` when painting masks).
 * Mutates `positions` (and `mask` when brush is `'mask'`) in-place and returns the count of modified
 * vertices, or `null` if the WASM kernel is not initialized or inputs are invalid.
 *
 * @param {object} params
 * @param {Float32Array} params.positions
 * @param {Float32Array|null} [params.normals]
 * @param {Float32Array|null} [params.mask]
 * @param {Float32Array|null} [params.basePositions]
 * @param {Uint32Array|Int32Array|number[]|null} [params.candidates]
 * @param {string|number} [params.brush='draw']
 * @param {number[]|{x:number,y:number,z:number}} params.center
 * @param {number[]|{x:number,y:number,z:number}} [params.normal]
 * @param {number[]|{x:number,y:number,z:number}} [params.delta]
 * @param {number} [params.radius=0.4]
 * @param {number} [params.strength=0.5]
 * @param {number} [params.dir=1]
 * @returns {number|null}
 */
export function sculptStrokeInWasm({
  positions,
  normals = null,
  mask = null,
  basePositions = null,
  candidates = null,
  brush = 'draw',
  center,
  normal = [0, 1, 0],
  delta = [0, 0, 0],
  radius = 0.4,
  strength = 0.5,
  dir = 1.0
}) {
  if (!wasmExports || !positions || positions.length < 3) return null;
  if (typeof wasmExports.mesh_kernel_sculpt_stroke !== 'function') return null;

  const brushId = typeof brush === 'number'
    ? brush
    : (SCULPT_BRUSH_IDS[brush] ?? 0);

  const vertCount = (positions.length / 3) | 0;
  if (vertCount === 0) return 0;

  const posArr = positions instanceof Float32Array ? positions : new Float32Array(positions);
  const posBytes = posArr.byteLength;
  const normBytes = normals && normals.length >= posArr.length ? posArr.length * 4 : 0;
  const maskBytes = mask && mask.length >= vertCount ? vertCount * 4 : 0;
  const baseBytes = basePositions && basePositions.length >= posArr.length ? posArr.length * 4 : 0;

  let candArr = null;
  if (candidates && candidates.length > 0) {
    candArr = candidates instanceof Uint32Array ? candidates : new Uint32Array(candidates);
  }
  const candBytes = candArr ? candArr.byteLength : 0;

  let posPtr = 0;
  let normPtr = 0;
  let maskPtr = 0;
  let basePtr = 0;
  let candPtr = 0;

  try {
    posPtr = wasmExports.mesh_kernel_alloc(posBytes);
    normPtr = normBytes ? wasmExports.mesh_kernel_alloc(normBytes) : 0;
    maskPtr = maskBytes ? wasmExports.mesh_kernel_alloc(maskBytes) : 0;
    basePtr = baseBytes ? wasmExports.mesh_kernel_alloc(baseBytes) : 0;
    candPtr = candBytes ? wasmExports.mesh_kernel_alloc(candBytes) : 0;
    if (!posPtr || (normBytes && !normPtr) || (maskBytes && !maskPtr) || (baseBytes && !basePtr) || (candBytes && !candPtr)) {
      return null;
    }

    // Fetch buffer after all alloc calls in case WASM memory grew.
    const memIn = wasmExports.memory.buffer;
    new Float32Array(memIn, posPtr, posArr.length).set(posArr);
    if (normPtr) {
      const nSrc = normals instanceof Float32Array ? normals : new Float32Array(normals);
      new Float32Array(memIn, normPtr, posArr.length).set(nSrc.subarray(0, posArr.length));
    }
    if (maskPtr) {
      const mSrc = mask instanceof Float32Array ? mask : new Float32Array(mask);
      new Float32Array(memIn, maskPtr, vertCount).set(mSrc.subarray(0, vertCount));
    }
    if (basePtr) {
      const bSrc = basePositions instanceof Float32Array ? basePositions : new Float32Array(basePositions);
      new Float32Array(memIn, basePtr, posArr.length).set(bSrc.subarray(0, posArr.length));
    }
    if (candPtr && candArr) {
      new Uint32Array(memIn, candPtr, candArr.length).set(candArr);
    }

    const cx = Array.isArray(center) ? center[0] : center.x;
    const cy = Array.isArray(center) ? center[1] : center.y;
    const cz = Array.isArray(center) ? center[2] : center.z;
    const nx = Array.isArray(normal) ? normal[0] : normal.x;
    const ny = Array.isArray(normal) ? normal[1] : normal.y;
    const nz = Array.isArray(normal) ? normal[2] : normal.z;
    const dx = Array.isArray(delta) ? delta[0] : delta.x;
    const dy = Array.isArray(delta) ? delta[1] : delta.y;
    const dz = Array.isArray(delta) ? delta[2] : delta.z;

    const modified = wasmExports.mesh_kernel_sculpt_stroke(
      posPtr,
      normPtr,
      maskPtr,
      basePtr,
      vertCount,
      candPtr,
      candArr ? candArr.length : 0,
      brushId,
      cx, cy, cz,
      nx, ny, nz,
      dx, dy, dz,
      radius,
      strength,
      dir
    );

    const memOut = wasmExports.memory.buffer;
    if (brushId === 9) {
      if (maskPtr && mask) {
        const updatedMask = new Float32Array(memOut, maskPtr, vertCount);
        mask.set(updatedMask);
      }
    } else if (modified > 0) {
      const updatedPos = new Float32Array(memOut, posPtr, posArr.length);
      positions.set(updatedPos);
    }

    return modified >>> 0;
  } finally {
    if (candPtr) wasmExports.mesh_kernel_free(candPtr, candBytes);
    if (basePtr) wasmExports.mesh_kernel_free(basePtr, baseBytes);
    if (maskPtr) wasmExports.mesh_kernel_free(maskPtr, maskBytes);
    if (normPtr) wasmExports.mesh_kernel_free(normPtr, normBytes);
    if (posPtr) wasmExports.mesh_kernel_free(posPtr, posBytes);
  }
}

/**
 * Execute a batch of Sculpt Mode 2.0 brush strokes in Rust WASM with a single
 * resident allocation for `positions`, `normals`, and `mask` (zero per-stroke memcpy).
 *
 * @param {object} params
 * @param {Float32Array} params.positions
 * @param {Float32Array|null} [params.normals]
 * @param {Float32Array|null} [params.mask]
 * @param {Array<object>} params.strokes
 * @param {function(object): (Uint32Array|Int32Array|number[]|null)} [params.getCandidates]
 * @returns {{ applied: number, modifiedVerts: number } | null}
 */
export function sculptStrokeBatchInWasm({
  positions,
  normals = null,
  mask = null,
  strokes = [],
  getCandidates = null
}) {
  if (!wasmExports || !positions || positions.length < 3) return null;
  if (typeof wasmExports.mesh_kernel_sculpt_stroke !== 'function') return null;
  if (!Array.isArray(strokes) || strokes.length === 0) return { applied: 0, modifiedVerts: 0 };

  const vertCount = (positions.length / 3) | 0;
  if (vertCount === 0) return { applied: 0, modifiedVerts: 0 };

  const posArr = positions instanceof Float32Array ? positions : new Float32Array(positions);
  const posBytes = posArr.byteLength;
  const normBytes = normals && normals.length >= posArr.length ? posArr.length * 4 : 0;
  const maskBytes = mask && mask.length >= vertCount ? vertCount * 4 : 0;

  let maxCandLen = 0;
  const resolvedCands = new Array(strokes.length);
  for (let i = 0; i < strokes.length; i++) {
    const s = strokes[i];
    const raw = s?.candidates ?? (typeof getCandidates === 'function' ? getCandidates(s) : null);
    if (raw && raw.length > 0) {
      const arr = raw instanceof Uint32Array ? raw : new Uint32Array(raw);
      resolvedCands[i] = arr;
      if (arr.length > maxCandLen) maxCandLen = arr.length;
    } else {
      resolvedCands[i] = null;
    }
  }
  const candBytes = maxCandLen * 4;

  let posPtr = 0;
  let normPtr = 0;
  let maskPtr = 0;
  let candPtr = 0;

  try {
    posPtr = wasmExports.mesh_kernel_alloc(posBytes);
    normPtr = normBytes ? wasmExports.mesh_kernel_alloc(normBytes) : 0;
    maskPtr = maskBytes ? wasmExports.mesh_kernel_alloc(maskBytes) : 0;
    candPtr = candBytes ? wasmExports.mesh_kernel_alloc(candBytes) : 0;
    if (!posPtr || (normBytes && !normPtr) || (maskBytes && !maskPtr) || (candBytes && !candPtr)) {
      return null;
    }

    const memIn = wasmExports.memory.buffer;
    new Float32Array(memIn, posPtr, posArr.length).set(posArr);
    if (normPtr) {
      const nSrc = normals instanceof Float32Array ? normals : new Float32Array(normals);
      new Float32Array(memIn, normPtr, posArr.length).set(nSrc.subarray(0, posArr.length));
    }
    if (maskPtr) {
      const mSrc = mask instanceof Float32Array ? mask : new Float32Array(mask);
      new Float32Array(memIn, maskPtr, vertCount).set(mSrc.subarray(0, vertCount));
    }

    let applied = 0;
    let modifiedVerts = 0;
    let hasMaskChanges = false;

    for (let i = 0; i < strokes.length; i++) {
      const s = strokes[i];
      if (!s) continue;
      const brushId = typeof s.brush === 'number'
        ? s.brush
        : (SCULPT_BRUSH_IDS[s.brush] ?? 0);
      const c = s.center || s.point || [0, 0, 0];
      const n = s.normal || [0, 1, 0];
      const d = s.delta || [0, 0, 0];
      const cx = Array.isArray(c) ? c[0] : (c.x || 0);
      const cy = Array.isArray(c) ? c[1] : (c.y || 0);
      const cz = Array.isArray(c) ? c[2] : (c.z || 0);
      const nx = Array.isArray(n) ? n[0] : (n.x || 0);
      const ny = Array.isArray(n) ? n[1] : (n.y || 0);
      const nz = Array.isArray(n) ? n[2] : (n.z || 0);
      const dx = Array.isArray(d) ? d[0] : (d.x || 0);
      const dy = Array.isArray(d) ? d[1] : (d.y || 0);
      const dz = Array.isArray(d) ? d[2] : (d.z || 0);
      const radius = Number(s.radius ?? 0.4);
      const strength = Number(s.strength ?? 0.5);
      const dir = s.dir != null ? Number(s.dir) : (s.invert ? -1.0 : 1.0);

      const candArr = resolvedCands[i];
      const candLen = candArr ? candArr.length : 0;
      if (candPtr && candLen > 0) {
        new Uint32Array(wasmExports.memory.buffer, candPtr, candLen).set(candArr);
      }

      const mod = wasmExports.mesh_kernel_sculpt_stroke(
        posPtr,
        normPtr,
        maskPtr,
        0,
        vertCount,
        candPtr,
        candLen,
        brushId,
        cx, cy, cz,
        nx, ny, nz,
        dx, dy, dz,
        radius,
        strength,
        dir
      ) >>> 0;

      if (mod > 0) {
        applied++;
        modifiedVerts += mod;
        if (brushId === 9) hasMaskChanges = true;
      }
    }

    const memOut = wasmExports.memory.buffer;
    if (modifiedVerts > 0) {
      positions.set(new Float32Array(memOut, posPtr, posArr.length));
    }
    if (hasMaskChanges && maskPtr && mask) {
      mask.set(new Float32Array(memOut, maskPtr, vertCount));
    }

    return { applied, modifiedVerts };
  } finally {
    if (candPtr) wasmExports.mesh_kernel_free(candPtr, candBytes);
    if (maskPtr) wasmExports.mesh_kernel_free(maskPtr, maskBytes);
    if (normPtr) wasmExports.mesh_kernel_free(normPtr, normBytes);
    if (posPtr) wasmExports.mesh_kernel_free(posPtr, posBytes);
  }
}

/**
 * Remesh geometry to uniform edge density around `voxelSize` using Rust WASM.
 *
 * @param {Float32Array} positions
 * @param {Uint32Array|Int32Array|null} [indices]
 * @param {number} [voxelSize=0.1]
 * @returns {{ vertices: Float32Array, indices: Uint32Array, edges: Uint32Array, normals: Float32Array } | null}
 */
export function voxelRemeshInWasm(positions, indices = null, voxelSize = 0.1) {
  if (!wasmExports || !positions || positions.length < 9) return null;
  if (typeof wasmExports.mesh_kernel_voxel_remesh !== 'function') return null;

  const posArr = positions instanceof Float32Array ? positions : new Float32Array(positions);
  const posBytes = posArr.byteLength;
  const idxArr = indices && indices.length > 0
    ? (indices instanceof Uint32Array ? indices : new Uint32Array(indices))
    : null;
  const idxBytes = idxArr ? idxArr.byteLength : 0;

  let posPtr = 0;
  let idxPtr = 0;

  try {
    posPtr = wasmExports.mesh_kernel_alloc(posBytes);
    idxPtr = idxBytes ? wasmExports.mesh_kernel_alloc(idxBytes) : 0;
    if (!posPtr || (idxBytes && !idxPtr)) return null;

    const memIn = wasmExports.memory.buffer;
    new Float32Array(memIn, posPtr, posArr.length).set(posArr);
    if (idxPtr && idxArr) {
      new Uint32Array(memIn, idxPtr, idxArr.length).set(idxArr);
    }

    const ok = wasmExports.mesh_kernel_voxel_remesh(
      posPtr,
      posArr.length,
      idxPtr,
      idxArr ? idxArr.length : 0,
      voxelSize
    );

    if (!ok) return null;

    const memOut = wasmExports.memory.buffer;
    const vertices = new Float32Array(
      memOut,
      wasmExports.mesh_kernel_get_out_vertices_ptr(),
      wasmExports.mesh_kernel_get_out_vertices_len()
    ).slice();
    const outIndices = new Uint32Array(
      memOut,
      wasmExports.mesh_kernel_get_out_indices_ptr(),
      wasmExports.mesh_kernel_get_out_indices_len()
    ).slice();
    const edges = new Uint32Array(
      memOut,
      wasmExports.mesh_kernel_get_out_edges_ptr(),
      wasmExports.mesh_kernel_get_out_edges_len()
    ).slice();
    const normals = new Float32Array(
      memOut,
      wasmExports.mesh_kernel_get_out_normals_ptr(),
      wasmExports.mesh_kernel_get_out_normals_len()
    ).slice();

    return {
      vertices,
      indices: outIndices,
      edges,
      normals
    };
  } finally {
    if (idxPtr) wasmExports.mesh_kernel_free(idxPtr, idxBytes);
    if (posPtr) wasmExports.mesh_kernel_free(posPtr, posBytes);
  }
}

/**
 * Simplifies a triangle mesh in Rust WASM using Garland-Heckbert Quadric Error Metrics (QEM),
 * preserving UVs, silhouette boundaries, and recomputing smooth vertex normals.
 *
 * @param {Float32Array} positions Contiguous x,y,z vertex positions
 * @param {Uint32Array|Uint16Array|null} [indices=null] Optional triangle indices
 * @param {Object} [options]
 * @param {Float32Array|null} [options.uvs=null] Optional u,v coordinates (2 floats per input vertex)
 * @param {number} [options.ratio=0.35] Target triangle ratio (0.01 .. 1.0)
 * @param {boolean} [options.lockBorders=true] Strongly preserve open borders & UV seams
 * @returns {{ vertices: Float32Array, indices: Uint32Array, normals: Float32Array, uvs: Float32Array|null } | null}
 */
export function simplifyMeshQEMInWasm(positions, indices = null, options = {}) {
  if (!MeshoptSimplifier?.supported || !positions || positions.length < 9) return null;

  const posArr = positions instanceof Float32Array ? positions : new Float32Array(positions);
  const inVerts = (posArr.length / 3) | 0;
  const rawUvs = options.uvs;
  const uvArr = rawUvs && rawUvs.length === inVerts * 2
    ? (rawUvs instanceof Float32Array ? rawUvs : new Float32Array(rawUvs))
    : null;

  let idxArr;
  if (indices && indices.length >= 3) {
    idxArr = indices instanceof Uint32Array ? indices : new Uint32Array(indices);
  } else {
    idxArr = new Uint32Array(inVerts);
    for (let i = 0; i < inVerts; i++) idxArr[i] = i;
  }

  const ratio = Number.isFinite(options.ratio) ? Math.max(0.01, Math.min(1.0, options.ratio)) : 0.35;
  const lockBorder = options.lockBorders !== false;
  const targetCount = Math.max(12, Math.floor((idxArr.length * ratio) / 3) * 3);
  const targetError = Number.isFinite(options.error) ? Math.max(1e-4, options.error) : 0.25;
  const flags = lockBorder ? ['LockBorder'] : [];

  let dstIndices;
  try {
    [dstIndices] = MeshoptSimplifier.simplify(idxArr, posArr, 3, targetCount, targetError, flags);
  } catch (_) {
    return null;
  }
  if (!dstIndices || dstIndices.length < 3) return null;

  // Compact referenced vertices + attributes
  const remap = new Int32Array(inVerts).fill(-1);
  const outIndices = new Uint32Array(dstIndices.length);
  const sources = options.trackSources ? new Uint32Array(Math.min(inVerts, dstIndices.length)) : null;
  const cPos = [];
  const cUV = uvArr ? [] : null;
  let nextId = 0;

  for (let i = 0; i < dstIndices.length; i++) {
    const oldV = dstIndices[i];
    let nv = remap[oldV];
    if (nv === -1) {
      nv = nextId++;
      remap[oldV] = nv;
      if (sources) sources[nv] = oldV;
      cPos.push(posArr[oldV * 3], posArr[oldV * 3 + 1], posArr[oldV * 3 + 2]);
      if (cUV) cUV.push(uvArr[oldV * 2], uvArr[oldV * 2 + 1]);
    }
    outIndices[i] = nv;
  }

  const vertices = new Float32Array(cPos);
  const normals = new Float32Array(nextId * 3);
  for (let t = 0; t < outIndices.length; t += 3) {
    const a = outIndices[t], b = outIndices[t + 1], c = outIndices[t + 2];
    const ax = vertices[a * 3], ay = vertices[a * 3 + 1], az = vertices[a * 3 + 2];
    const ux = vertices[b * 3] - ax, uy = vertices[b * 3 + 1] - ay, uz = vertices[b * 3 + 2] - az;
    const vx = vertices[c * 3] - ax, vy = vertices[c * 3 + 1] - ay, vz = vertices[c * 3 + 2] - az;
    const nx = uy * vz - uz * vy;
    const ny = uz * vx - ux * vz;
    const nz = ux * vy - uy * vx;
    for (const k of [a, b, c]) {
      normals[k * 3] += nx;
      normals[k * 3 + 1] += ny;
      normals[k * 3 + 2] += nz;
    }
  }
  for (let v = 0; v < nextId; v++) {
    const b = v * 3;
    const len = Math.hypot(normals[b], normals[b + 1], normals[b + 2]);
    if (len > 1e-8) {
      normals[b] /= len;
      normals[b + 1] /= len;
      normals[b + 2] /= len;
    } else {
      normals[b + 1] = 1;
    }
  }

  return {
    vertices,
    indices: outIndices,
    normals,
    uvs: cUV ? new Float32Array(cUV) : null,
    ...(sources && { sources: sources.subarray(0, nextId) }),
  };
}

/**
 * Generates up to 100,000 column-major `Matrix4` instance transforms scattered evenly
 * by triangle surface area in world space using Rust WASM.
 *
 * @param {Float32Array} positions
 * @param {Uint32Array|Uint16Array|null} [indices=null]
 * @param {Object} [options]
 * @returns {{ matrices: Float32Array, count: number } | null}
 */
export function scatterSurfaceInWasm(positions, indices = null, options = {}) {
  if (!wasmExports || typeof wasmExports.mesh_kernel_scatter_surface !== 'function') return null;
  if (!positions || positions.length < 9) return null;

  const posArr = positions instanceof Float32Array ? positions : new Float32Array(positions);
  const posBytes = posArr.byteLength;
  const idxArr = indices && indices.length >= 3
    ? (indices instanceof Uint32Array ? indices : new Uint32Array(indices))
    : null;
  const idxBytes = idxArr ? idxArr.byteLength : 0;
  const matArr = options.surfaceMatrix && options.surfaceMatrix.length === 16
    ? (options.surfaceMatrix instanceof Float32Array ? options.surfaceMatrix : new Float32Array(options.surfaceMatrix))
    : null;
  const matBytes = matArr ? 64 : 0;

  const count = Math.max(1, Math.min(100000, Math.floor(Number(options.count) || 1000)));
  const seed = BigInt(Math.floor(Number(options.seed ?? 1337)));
  const minScale = Number.isFinite(options.minScale) ? options.minScale : 0.8;
  const maxScale = Number.isFinite(options.maxScale) ? options.maxScale : 1.25;
  const alignNormal = Number.isFinite(options.alignNormal) ? options.alignNormal : 0.7;
  const minNormalY = Number.isFinite(options.minNormalY) ? options.minNormalY : 0.35;
  const minSpacing = Number.isFinite(options.minSpacing) ? Math.max(0, options.minSpacing) : 0.0;

  let posPtr = 0;
  let idxPtr = 0;
  let matPtr = 0;

  try {
    posPtr = wasmExports.mesh_kernel_alloc(posBytes);
    if (!posPtr) return null;
    if (idxBytes > 0) {
      idxPtr = wasmExports.mesh_kernel_alloc(idxBytes);
      if (!idxPtr) return null;
    }
    if (matBytes > 0) {
      matPtr = wasmExports.mesh_kernel_alloc(matBytes);
      if (!matPtr) return null;
    }

    const memIn = wasmExports.memory.buffer;
    new Float32Array(memIn, posPtr, posArr.length).set(posArr);
    if (idxPtr && idxArr) new Uint32Array(memIn, idxPtr, idxArr.length).set(idxArr);
    if (matPtr && matArr) new Float32Array(memIn, matPtr, 16).set(matArr);

    const spawned = wasmExports.mesh_kernel_scatter_surface(
      posPtr,
      posArr.length,
      idxPtr,
      idxArr ? idxArr.length : 0,
      matPtr,
      count,
      seed,
      minScale,
      maxScale,
      alignNormal,
      minNormalY,
      minSpacing
    ) >>> 0;

    const memOut = wasmExports.memory.buffer;
    const matLen = wasmExports.mesh_kernel_get_out_matrices_len();
    const matrices = matLen > 0
      ? new Float32Array(memOut, wasmExports.mesh_kernel_get_out_matrices_ptr(), matLen).slice()
      : new Float32Array(0);

    return { matrices, count: spawned };
  } finally {
    if (matPtr) wasmExports.mesh_kernel_free(matPtr, matBytes);
    if (idxPtr) wasmExports.mesh_kernel_free(idxPtr, idxBytes);
    if (posPtr) wasmExports.mesh_kernel_free(posPtr, posBytes);
  }
}

/**
 * Frustum-culls and partitions N instance matrices into 3 contiguous LOD slices
 * `[LOD0 | LOD1 | LOD2]` in Rust WASM.
 *
 * @param {Float32Array} allMatrices N * 16 column-major floats
 * @param {Object} [options]
 * @returns {{ packedMatrices: Float32Array, counts: [number, number, number, number], totalVisible: number } | null}
 */
export function cullAndLodInstancesInWasm(allMatrices, options = {}) {
  if (!wasmExports || typeof wasmExports.mesh_kernel_cull_and_lod_instances !== 'function') return null;
  if (!allMatrices || allMatrices.length < 16) {
    return { packedMatrices: new Float32Array(0), counts: [0, 0, 0, 0], totalVisible: 0 };
  }

  const matArr = allMatrices instanceof Float32Array ? allMatrices : new Float32Array(allMatrices);
  const instanceCount = (matArr.length / 16) | 0;
  const matBytes = instanceCount * 64;

  const planesArr = options.frustumPlanes && options.frustumPlanes.length === 24
    ? (options.frustumPlanes instanceof Float32Array ? options.frustumPlanes : new Float32Array(options.frustumPlanes))
    : null;
  const planesBytes = planesArr ? 96 : 0;

  const cam = options.cameraPosition || [0, 0, 0];
  const baseRadius = Number.isFinite(options.boundingRadius) ? options.boundingRadius : 1.0;
  const lod1Dist = Number.isFinite(options.lod1Distance) ? options.lod1Distance : 15.0;
  const lod2Dist = Number.isFinite(options.lod2Distance) ? options.lod2Distance : 35.0;
  const maxDist = Number.isFinite(options.maxDistance) ? options.maxDistance : 120.0;
  const lodBias = Number.isFinite(options.lodBias) ? options.lodBias : 1.0;

  let matPtr = 0;
  let planesPtr = 0;

  try {
    matPtr = wasmExports.mesh_kernel_alloc(matBytes);
    if (!matPtr) return null;
    if (planesBytes > 0) {
      planesPtr = wasmExports.mesh_kernel_alloc(planesBytes);
      if (!planesPtr) return null;
    }

    const memIn = wasmExports.memory.buffer;
    new Float32Array(memIn, matPtr, instanceCount * 16).set(matArr.subarray(0, instanceCount * 16));
    if (planesPtr && planesArr) new Float32Array(memIn, planesPtr, 24).set(planesArr);

    const totalVisible = wasmExports.mesh_kernel_cull_and_lod_instances(
      matPtr,
      instanceCount,
      planesPtr,
      cam[0] || 0,
      cam[1] || 0,
      cam[2] || 0,
      baseRadius,
      lod1Dist,
      lod2Dist,
      maxDist,
      lodBias
    ) >>> 0;

    const memOut = wasmExports.memory.buffer;
    const outLen = wasmExports.mesh_kernel_get_out_matrices_len();
    const packedMatrices = outLen > 0
      ? new Float32Array(memOut, wasmExports.mesh_kernel_get_out_matrices_ptr(), outLen).slice()
      : new Float32Array(0);
    const countsView = new Uint32Array(memOut, wasmExports.mesh_kernel_get_out_lod_counts_ptr(), 4);
    const counts = [countsView[0], countsView[1], countsView[2], countsView[3]];

    return { packedMatrices, counts, totalVisible };
  } finally {
    if (planesPtr) wasmExports.mesh_kernel_free(planesPtr, planesBytes);
    if (matPtr) wasmExports.mesh_kernel_free(matPtr, matBytes);
  }
}

export const DCC_FORMAT_IDS = Object.freeze({
  obj: 1,
  '3ds': 2,
  vox: 3,
  usda: 4,
  usd: 4,
  dxf: 5,
  '3mf': 6,
  off: 7,
  coff: 7,
  dae: 8,
});

/**
 * Parses a DCC / Studio / CAD 3D file (`obj`+`mtl`, `3ds`, `vox`, `usda`, `dxf`, `3mf`, `off`, `dae`)
 * directly inside Rust WASM (`mesh_kernel_import_dcc`).
 *
 * @param {string|number} format Format key (`'obj'`, `'3ds'`, `'vox'`, `'usda'`, `'dxf'`, `'3mf'`, `'off'`, `'dae'`) or numeric ID
 * @param {Uint8Array|ArrayBuffer} dataBytes Primary model file bytes
 * @param {Uint8Array|ArrayBuffer|null} [auxBytes=null] Optional companion bytes (e.g. `.mtl` for `.obj`)
 * @returns {{
 *   triangleCount: number,
 *   positions: Float32Array,
 *   normals: Float32Array,
 *   uvs: Float32Array,
 *   colors: Float32Array,
 *   indices: Uint32Array,
 *   meta: { format: string, materials: Array<Object>, submeshes: Array<Object> }
 * } | null}
 */
export function parseDccModelInWasm(format, dataBytes, auxBytes = null) {
  if (!wasmExports || typeof wasmExports.mesh_kernel_import_dcc !== 'function') return null;
  const formatId = typeof format === 'number'
    ? format
    : DCC_FORMAT_IDS[String(format || '').toLowerCase()];
  if (!formatId || !dataBytes) return null;

  const mainArr = dataBytes instanceof Uint8Array ? dataBytes : new Uint8Array(dataBytes);
  if (mainArr.byteLength === 0) return null;
  const auxArr = auxBytes
    ? (auxBytes instanceof Uint8Array ? auxBytes : new Uint8Array(auxBytes))
    : null;

  let dataPtr = 0;
  let auxPtr = 0;
  const mainLen = mainArr.byteLength;
  const auxLen = auxArr ? auxArr.byteLength : 0;

  try {
    dataPtr = wasmExports.mesh_kernel_alloc(mainLen);
    if (!dataPtr) return null;
    if (auxLen > 0) {
      auxPtr = wasmExports.mesh_kernel_alloc(auxLen);
      if (!auxPtr) return null;
    }

    const memIn = wasmExports.memory.buffer;
    new Uint8Array(memIn, dataPtr, mainLen).set(mainArr);
    if (auxPtr && auxArr) {
      new Uint8Array(memIn, auxPtr, auxLen).set(auxArr);
    }

    const triangleCount = wasmExports.mesh_kernel_import_dcc(
      formatId,
      dataPtr,
      mainLen,
      auxPtr,
      auxLen
    ) >>> 0;

    if (triangleCount === 0) return null;

    const memOut = wasmExports.memory.buffer;
    const posLen = wasmExports.mesh_kernel_import_get_positions_len();
    const normLen = wasmExports.mesh_kernel_import_get_normals_len();
    const uvLen = wasmExports.mesh_kernel_import_get_uvs_len();
    const colLen = wasmExports.mesh_kernel_import_get_colors_len();
    const idxLen = wasmExports.mesh_kernel_import_get_indices_len();
    const metaLen = wasmExports.mesh_kernel_import_get_meta_len();

    const positions = posLen > 0
      ? new Float32Array(memOut, wasmExports.mesh_kernel_import_get_positions_ptr(), posLen).slice()
      : new Float32Array(0);
    const normals = normLen > 0
      ? new Float32Array(memOut, wasmExports.mesh_kernel_import_get_normals_ptr(), normLen).slice()
      : new Float32Array(0);
    const uvs = uvLen > 0
      ? new Float32Array(memOut, wasmExports.mesh_kernel_import_get_uvs_ptr(), uvLen).slice()
      : new Float32Array(0);
    const colors = colLen > 0
      ? new Float32Array(memOut, wasmExports.mesh_kernel_import_get_colors_ptr(), colLen).slice()
      : new Float32Array(0);
    const indices = idxLen > 0
      ? new Uint32Array(memOut, wasmExports.mesh_kernel_import_get_indices_ptr(), idxLen).slice()
      : new Uint32Array(0);

    let meta = { format: String(format), materials: [], submeshes: [] };
    if (metaLen > 0) {
      const metaBytes = new Uint8Array(memOut, wasmExports.mesh_kernel_import_get_meta_ptr(), metaLen);
      const jsonText = new TextDecoder('utf-8').decode(metaBytes);
      meta = JSON.parse(jsonText);
    }

    return {
      triangleCount,
      positions,
      normals,
      uvs,
      colors,
      indices,
      meta,
    };
  } finally {
    if (auxPtr) wasmExports.mesh_kernel_free(auxPtr, auxLen);
    if (dataPtr) wasmExports.mesh_kernel_free(dataPtr, mainLen);
  }
}

function _asFloat32(arr) {
  if (!arr) return null;
  return arr instanceof Float32Array ? arr : new Float32Array(arr);
}

function _asUint32(arr) {
  if (!arr) return null;
  return arr instanceof Uint32Array ? arr : new Uint32Array(arr);
}

/**
 * Single-pass fused SOTA UV diagnostics in Rust WASM.
 * Returns null if WASM kernel or export is unavailable.
 */
export function diagnoseUVInWasm(positions, uvs, indices = null, textureResolution = 1024) {
  if (!wasmExports || typeof wasmExports.mesh_kernel_uv_diagnose !== 'function') return null;
  const posArr = _asFloat32(positions);
  const uvArr = _asFloat32(uvs);
  const idxArr = indices ? _asUint32(indices) : null;
  if (!posArr || !uvArr || posArr.length < 9 || uvArr.length < 6) return null;

  let posPtr = 0;
  let uvPtr = 0;
  let idxPtr = 0;
  try {
    posPtr = wasmExports.mesh_kernel_alloc(posArr.byteLength);
    uvPtr = wasmExports.mesh_kernel_alloc(uvArr.byteLength);
    if (!posPtr || !uvPtr) return null;
    if (idxArr && idxArr.length >= 3) {
      idxPtr = wasmExports.mesh_kernel_alloc(idxArr.byteLength);
      if (!idxPtr) return null;
    }

    const memIn = wasmExports.memory.buffer;
    new Float32Array(memIn, posPtr, posArr.length).set(posArr);
    new Float32Array(memIn, uvPtr, uvArr.length).set(uvArr);
    if (idxPtr && idxArr) {
      new Uint32Array(memIn, idxPtr, idxArr.length).set(idxArr);
    }

    const ok = wasmExports.mesh_kernel_uv_diagnose(
      posPtr,
      posArr.length,
      uvPtr,
      uvArr.length,
      idxPtr,
      idxArr ? idxArr.length : 0,
      Number(textureResolution) || 1024,
    ) >>> 0;
    if (!ok) return null;

    const memOut = wasmExports.memory.buffer;
    const metricsPtr = wasmExports.mesh_kernel_get_out_uv_metrics_ptr();
    const m = new Float64Array(memOut, metricsPtr, 16);
    return {
      triangleCount: Math.round(m[0]),
      islands: Math.round(m[1]),
      flippedTriangles: Math.round(m[2]),
      outOfBoundsCount: Math.round(m[3]),
      bounds: { min: [m[4], m[5]], max: [m[6], m[7]] },
      utilization: m[8],
      angleStretch: { mean: m[9], max: m[10] },
      areaStretch: { mean: m[11], max: m[12] },
      texelDensity: {
        textureResolution: Math.max(1, Number(textureResolution) || 1024),
        meanPxPerUnit: m[13],
        minPxPerUnit: m[14],
        maxPxPerUnit: m[15],
      },
      accelBackend: 'rust-wasm',
    };
  } finally {
    if (idxPtr && idxArr) wasmExports.mesh_kernel_free(idxPtr, idxArr.byteLength);
    if (uvPtr) wasmExports.mesh_kernel_free(uvPtr, uvArr.byteLength);
    if (posPtr) wasmExports.mesh_kernel_free(posPtr, posArr.byteLength);
  }
}

/**
 * Solves a single LSCM island in Rust WASM (CSR normal equations + Jacobi-PCG f64).
 */
export function solveLSCMIslandInWasm(positions3d, flatTris, pinFlags, pinUvs, usedUserPins = false) {
  if (!wasmExports || typeof wasmExports.mesh_kernel_uv_lscm_island !== 'function') return null;
  const posArr = _asFloat32(positions3d);
  const triArr = _asUint32(flatTris);
  const flagArr = pinFlags ? (pinFlags instanceof Uint8Array ? pinFlags : new Uint8Array(pinFlags)) : null;
  const pinUvArr = _asFloat32(pinUvs);
  if (!posArr || !triArr || !flagArr || !pinUvArr) return null;
  const vCount = Math.floor(posArr.length / 3);
  const triCount = Math.floor(triArr.length / 3);
  if (vCount === 0 || triCount === 0 || flagArr.length !== vCount || pinUvArr.length !== vCount * 2) {
    return null;
  }

  let posPtr = 0;
  let triPtr = 0;
  let flagPtr = 0;
  let pinUvPtr = 0;
  try {
    posPtr = wasmExports.mesh_kernel_alloc(posArr.byteLength);
    triPtr = wasmExports.mesh_kernel_alloc(triArr.byteLength);
    flagPtr = wasmExports.mesh_kernel_alloc(flagArr.byteLength);
    pinUvPtr = wasmExports.mesh_kernel_alloc(pinUvArr.byteLength);
    if (!posPtr || !triPtr || !flagPtr || !pinUvPtr) return null;

    const memIn = wasmExports.memory.buffer;
    new Float32Array(memIn, posPtr, posArr.length).set(posArr);
    new Uint32Array(memIn, triPtr, triArr.length).set(triArr);
    new Uint8Array(memIn, flagPtr, flagArr.length).set(flagArr);
    new Float32Array(memIn, pinUvPtr, pinUvArr.length).set(pinUvArr);

    const ok = wasmExports.mesh_kernel_uv_lscm_island(
      posPtr,
      vCount,
      triPtr,
      triCount,
      flagPtr,
      pinUvPtr,
      usedUserPins ? 1 : 0,
    ) >>> 0;
    if (!ok) return null;

    const memOut = wasmExports.memory.buffer;
    const outLen = wasmExports.mesh_kernel_get_out_uvs_len();
    if (outLen !== vCount * 2) return null;
    const raw = new Float32Array(memOut, wasmExports.mesh_kernel_get_out_uvs_ptr(), outLen);
    const u = new Float64Array(vCount);
    const v = new Float64Array(vCount);
    for (let i = 0; i < vCount; i++) {
      u[i] = raw[i * 2];
      v[i] = raw[i * 2 + 1];
    }
    return { u, v, usedUserPins: Boolean(usedUserPins), accelBackend: 'rust-wasm' };
  } finally {
    if (pinUvPtr) wasmExports.mesh_kernel_free(pinUvPtr, pinUvArr.byteLength);
    if (flagPtr) wasmExports.mesh_kernel_free(flagPtr, flagArr.byteLength);
    if (triPtr) wasmExports.mesh_kernel_free(triPtr, triArr.byteLength);
    if (posPtr) wasmExports.mesh_kernel_free(posPtr, posArr.byteLength);
  }
}

/**
 * High-speed UV island packing + optional texel-density equalization in Rust WASM.
 */
export function packUVsInWasm(positions, uvs, indices = null, { margin = 0.02, rotate = true, averageScale = false } = {}) {
  if (!wasmExports || typeof wasmExports.mesh_kernel_uv_pack !== 'function') return null;
  const posArr = _asFloat32(positions);
  const uvArr = _asFloat32(uvs);
  const idxArr = indices ? _asUint32(indices) : null;
  if (!posArr || !uvArr || posArr.length < 9 || uvArr.length < 6) return null;

  let posPtr = 0;
  let uvPtr = 0;
  let idxPtr = 0;
  try {
    posPtr = wasmExports.mesh_kernel_alloc(posArr.byteLength);
    uvPtr = wasmExports.mesh_kernel_alloc(uvArr.byteLength);
    if (!posPtr || !uvPtr) return null;
    if (idxArr && idxArr.length >= 3) {
      idxPtr = wasmExports.mesh_kernel_alloc(idxArr.byteLength);
      if (!idxPtr) return null;
    }

    const memIn = wasmExports.memory.buffer;
    new Float32Array(memIn, posPtr, posArr.length).set(posArr);
    new Float32Array(memIn, uvPtr, uvArr.length).set(uvArr);
    if (idxPtr && idxArr) {
      new Uint32Array(memIn, idxPtr, idxArr.length).set(idxArr);
    }

    const flags = (rotate ? 1 : 0) | (averageScale ? 2 : 0);
    const islands = wasmExports.mesh_kernel_uv_pack(
      posPtr,
      posArr.length,
      uvPtr,
      uvArr.length,
      idxPtr,
      idxArr ? idxArr.length : 0,
      Number(margin) || 0,
      flags,
    ) >>> 0;
    if (!islands) return null;

    const memOut = wasmExports.memory.buffer;
    const outLen = wasmExports.mesh_kernel_get_out_uvs_len();
    const packedUvs = new Float32Array(memOut, wasmExports.mesh_kernel_get_out_uvs_ptr(), outLen).slice();
    const m = new Float64Array(memOut, wasmExports.mesh_kernel_get_out_uv_metrics_ptr(), 1);
    return {
      uvs: packedUvs,
      charts: islands,
      packingScale: m[0],
      margin,
      rotate: Boolean(rotate),
      averageScale: Boolean(averageScale),
      accelBackend: 'rust-wasm',
    };
  } finally {
    if (idxPtr && idxArr) wasmExports.mesh_kernel_free(idxPtr, idxArr.byteLength);
    if (uvPtr) wasmExports.mesh_kernel_free(uvPtr, uvArr.byteLength);
    if (posPtr) wasmExports.mesh_kernel_free(posPtr, posArr.byteLength);
  }
}

/**
 * High-speed spatial/normal triangle face selection in Rust WASM.
 * @param {Float32Array} positions
 * @param {Uint32Array|Uint16Array|null} indices
 * @param {{ mode: 'box'|'sphere'|'normal', min?: number[], max?: number[], center?: number[], radius?: number, normal?: number[], cosLimit?: number, handedness?: number }} descriptor
 * @returns {number[]|null}
 */
export function selectFacesSpatialInWasm(positions, indices = null, descriptor = {}) {
  if (!wasmExports || typeof wasmExports.mesh_kernel_select_faces_spatial !== 'function') return null;
  const posArr = _asFloat32(positions);
  const idxArr = indices ? _asUint32(indices) : null;
  if (!posArr || posArr.length < 9) return null;

  let modeId = -1;
  let params;
  if (descriptor.mode === 'box' && Array.isArray(descriptor.min) && Array.isArray(descriptor.max)) {
    modeId = 0;
    params = new Float32Array([
      descriptor.min[0], descriptor.min[1], descriptor.min[2],
      descriptor.max[0], descriptor.max[1], descriptor.max[2],
    ]);
  } else if (descriptor.mode === 'sphere' && Array.isArray(descriptor.center)) {
    modeId = 1;
    params = new Float32Array([
      descriptor.center[0], descriptor.center[1], descriptor.center[2],
      Number(descriptor.radius) || 0,
    ]);
  } else if (descriptor.mode === 'normal' && Array.isArray(descriptor.normal)) {
    modeId = 2;
    params = new Float32Array([
      descriptor.normal[0], descriptor.normal[1], descriptor.normal[2],
      Number.isFinite(descriptor.cosLimit) ? descriptor.cosLimit : Math.cos(Math.PI / 6),
      descriptor.handedness < 0 ? -1 : 1,
    ]);
  } else {
    return null;
  }

  let posPtr = 0;
  let idxPtr = 0;
  let paramsPtr = 0;
  try {
    posPtr = wasmExports.mesh_kernel_alloc(posArr.byteLength);
    paramsPtr = wasmExports.mesh_kernel_alloc(params.byteLength);
    if (!posPtr || !paramsPtr) return null;
    if (idxArr && idxArr.length >= 3) {
      idxPtr = wasmExports.mesh_kernel_alloc(idxArr.byteLength);
      if (!idxPtr) return null;
    }

    const memIn = wasmExports.memory.buffer;
    new Float32Array(memIn, posPtr, posArr.length).set(posArr);
    new Float32Array(memIn, paramsPtr, params.length).set(params);
    if (idxPtr && idxArr) {
      new Uint32Array(memIn, idxPtr, idxArr.length).set(idxArr);
    }

    const ok = wasmExports.mesh_kernel_select_faces_spatial(
      posPtr,
      posArr.length,
      idxPtr,
      idxArr ? idxArr.length : 0,
      modeId,
      paramsPtr,
      params.length,
    ) >>> 0;
    if (!ok) return null;

    const memOut = wasmExports.memory.buffer;
    const len = wasmExports.mesh_kernel_get_out_map_len();
    if (len === 0) return [];
    return Array.from(new Uint32Array(memOut, wasmExports.mesh_kernel_get_out_map_ptr(), len));
  } finally {
    if (paramsPtr) wasmExports.mesh_kernel_free(paramsPtr, params.byteLength);
    if (idxPtr && idxArr) wasmExports.mesh_kernel_free(idxPtr, idxArr.byteLength);
    if (posPtr) wasmExports.mesh_kernel_free(posPtr, posArr.byteLength);
  }
}

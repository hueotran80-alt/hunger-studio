import { extractTightFloat32, remapVertexData, initUvTangents, refreshUvTangents } from './vertex-data.js';
import * as THREE from 'three';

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
    const [atlas] = await Promise.all([
      import('xatlas-wasm').then(({default:createXAtlas}) => createXAtlas(opts)),
      initUvTangents().catch(cause => {
        const error = new Error('UV tangent generator unavailable.', {cause});
        error.code = 'E_UV_TANGENTS';
        throw error;
      }),
    ]);
    _xatlasMod = atlas;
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

function invalidAtlas(message) {
  throw Object.assign(new Error(message),{code:'E_INVALID_ARG'});
}

// In automatic mode xatlas floors the surface area used for estimating
// texel density. A small physical label then gets only a few texels. Scale
// just the solver input, never the shared position attribute or its outputs.
function autoScale(positions,indices) {
  const n = indices?.length ?? positions.length/3;
  const t = new THREE.Triangle();
  let area = 0;
  for (let i=0; i+2<n; i+=3) {
    t.a.fromArray(positions,3*(indices?.[i] ?? i));
    t.b.fromArray(positions,3*(indices?.[i+1] ?? (i+1)));
    t.c.fromArray(positions,3*(indices?.[i+2] ?? (i+2)));
    area += t.getArea();
    if (area >= 1) return 1;
  }
  if (!(area > 0)) invalidAtlas('No surface with nonzero area to unwrap.');
  return 1 / Math.sqrt(area);
}

// xatlas returns a tight rectangle unless both scale and size were fixed.
// Place that rectangle in a square UV tile without stretching either axis.
function packSquare(atlas, options, margin) {
  const target = options.resolution;
  const fixed = target > 0 && options.texelsPerUnit > 0;
  if (margin != null && !(margin >= 0 && margin < .5)) invalidAtlas('Invalid UV margin.');
  if (margin != null) options.padding = Math.ceil(margin * (target || 1024));
  if (fixed) {
    // Reserve the requested border without reducing the user's texel density.
    options.resolution = target - 2 * options.padding;
    if (options.resolution < 2) invalidAtlas('UV padding does not fit this resolution.');
  }
  for (let attempt = 0; attempt < 3; attempt++) {
    atlas.packCharts(options);
    if (atlas.atlasCount > 1) {
      invalidAtlas('Unwrap needs ' + atlas.atlasCount + ' atlas pages. Increase resolution or reduce texels per unit for a single map.');
    }
    const extent = Math.max(atlas.width,atlas.height);
    if (!extent) invalidAtlas('No surface with nonzero area to unwrap.');
    const border = margin == null || fixed ? options.padding : Math.ceil(extent*margin/(1-2*margin));
    if (border <= options.padding) return fixed ? target : extent + 2*border;
    if (2*border >= (target || 1024)) break;
    // Reuse the computed charts if the actual packing is larger than the estimate.
    options.padding = Math.ceil(border*1.15);
  }
  invalidAtlas('Unable to maintain this UV margin. Reduce the margin or split the model.');
}

// Even with one atlas, xatlas may silently downscale a chart to fit the
// resolution. Its density is defined by the ratio of UV area to surface area.
function checkChartDensity(mesh,positions,density) {
  if (!(density > 0)) return;
  const a = new THREE.Vector3(), b = a.clone(), c = a.clone();
  for (const chart of mesh.charts) {
    let surface = 0, texels = 0;
    for (const f of chart.faces) {
      const i = f*3, v = mesh.vertices, ids = mesh.indices;
      const p = v[ids[i]], q = v[ids[i+1]], r = v[ids[i+2]];
      a.fromArray(positions,3*p.xref);
      b.fromArray(positions,3*q.xref).sub(a);
      c.fromArray(positions,3*r.xref).sub(a);
      surface += b.cross(c).length();
      texels += Math.abs((q.uv[0]-p.uv[0])*(r.uv[1]-p.uv[1]) - (q.uv[1]-p.uv[1])*(r.uv[0]-p.uv[0]));
    }
    if (texels < surface*density*density*(1-1e-5)) {
      invalidAtlas('UV chart cannot maintain ' + density + ' texels per unit. Increase resolution or reduce density.');
    }
  }
}

function _runXatlas(mod, geometry, options = {}) {
  const { aspect = 1, vDown = false } = options;
  if (!Number.isFinite(aspect) || aspect <= 0) invalidAtlas('Invalid UV atlas aspect ratio.');
  const posAttr = geometry?.attributes?.position;
  if (!posAttr || posAttr.count < 3) invalidAtlas('Select a surface to unwrap.');

  const normAttr = geometry.attributes.normal;
  const uvAttr = geometry.attributes.uv;
  const positions = extractTightFloat32(posAttr, 3);
  const normals = normAttr ? extractTightFloat32(normAttr, 3) : undefined;
  const useInputMeshUvs = Boolean(options.useInputMeshUvs && uvAttr);
  const uvs = useInputMeshUvs ? extractTightFloat32(uvAttr, 2) : undefined;

  let indices;
  if (geometry.index) {
    const arr = geometry.index.array;
    indices = (arr instanceof Uint16Array || arr instanceof Uint32Array) ? arr : new Uint32Array(arr);
  }
  const triCount = indices ? Math.floor(indices.length / 3) : Math.floor(posAttr.count / 3);
  const faceMaterialData = _buildFaceMaterialData(geometry, triCount);
  const scale = options.texelsPerUnit > 0 ? 1 : autoScale(positions,indices);

  const atlas = mod.createAtlas();
  try {
    const addErr = atlas.addMesh({
      positions: scale === 1 ? positions : positions.map(v => v*scale),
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
      maxChartArea: (options.maxChartArea ?? 0) * scale * scale,
      maxBoundaryLength: (options.maxBoundaryLength ?? 0) * scale,
      normalDeviationWeight: options.normalDeviationWeight ?? 2.0,
      roundnessWeight: options.roundnessWeight ?? 0.01,
      straightnessWeight: options.straightnessWeight ?? 6.0,
      normalSeamWeight: options.normalSeamWeight ?? 4.0,
      textureSeamWeight: options.textureSeamWeight ?? 0.5,
      maxCost: options.maxCost ?? 2.0,
      maxIterations: options.maxIterations ?? 1,
      useInputMeshUvs,
      fixWinding: options.fixWinding ?? !useInputMeshUvs,
    };

    const packOptions = {
      maxChartSize: options.maxChartSize ?? 0,
      padding: Math.ceil(options.padding ?? 2),
      texelsPerUnit: options.texelsPerUnit ?? 0,
      resolution: options.resolution ?? 0,
      bilinear: options.bilinear ?? true,
      blockAlign: options.blockAlign ?? false,
      bruteForce: options.bruteForce ?? false,
      createImage: false,
      rotateChartsToAxis: options.rotateChartsToAxis ?? options.rotateCharts ?? true,
      // The pinned xatlas packer "rotates" by swapping U and V, a
      // reflection even with fixWinding. Keep proper axis rotation only.
      rotateCharts: false,
    };

    atlas.computeCharts(chartOptions);
    const side = packSquare(atlas,packOptions,options.padding == null ? options.margin : undefined);
    // Retain xatlas's absolute texel density and border on the short side.
    const pageWidth = side * Math.max(1,aspect), pageHeight = side * Math.max(1,1/aspect);
    const outMesh = atlas.getMesh(0);
    const width = atlas.width || 0;
    const height = atlas.height || 0;
    if (!outMesh || outMesh.vertexCount === 0 || outMesh.indexCount === 0 || width <= 0 || height <= 0) {
      invalidAtlas('No surface with nonzero area to unwrap.');
    }

    // One texture channel cannot encode an atlas page number. Normalizing
    // all pages into [0,1] would paint several unrelated islands at once.
    checkChartDensity(outMesh,positions,packOptions.texelsPerUnit);
    const outCount = outMesh.vertexCount;
    const xref = new Uint32Array(outCount);
    const outUv = new Float32Array(outCount * 2);
    for (let i = 0; i < outCount; i++) {
      const v = outMesh.vertices[i];
      if (v.atlasIndex > 0) invalidAtlas('UV needs multiple pages. Increase resolution or reduce texels per unit.');
      xref[i] = v.xref;
      if (v.atlasIndex >= 0) {
        outUv[i * 2] = (v.uv[0] + (pageWidth-width)/2) / pageWidth;
        const y = (v.uv[1] + (pageHeight-height)/2) / pageHeight;
        outUv[i * 2 + 1] = vDown ? 1-y : y;
      } else if (uvAttr) {
        // xatlas ignores zero-area faces. Don't erase their source UVs.
        outUv[i*2] = uvAttr.getX(v.xref);
        outUv[i*2+1] = uvAttr.getY(v.xref);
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
    if (!options.deferTangents && !geometry.hasAttribute('__uv0_stash')) refreshUvTangents(outGeom);
    outGeom.computeBoundingBox();
    outGeom.computeBoundingSphere();

    const utilization = typeof atlas.getUtilization === 'function' ? atlas.getUtilization(0) : 0;
    return {
      geometry: outGeom,
      chartCount: outMesh.chartCount || atlas.chartCount || 0,
      utilization:utilization * width * height / (pageWidth*pageHeight),
      width:pageWidth,
      height:pageHeight,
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

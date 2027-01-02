/**
 * Standalone OpenCASCADE WASM CAD Worker (strict LGPL-2.1 boundary).
 * Loaded lazily ONLY when STEP/BREP CAD import/export or B-Rep ops run.
 * Communicates 100% via postMessage + Transferable TypedArrays.
 * File: js/workers/cad-occt-worker.js
 */
import { makeSolid, readAssembly, writeAssembly } from './cad-step-assembly.js';
import { normalizeCadMesh } from './cad-tessellation.js';

let _kernelPromise = null;

function _resolveVendorEntry() {
  if (typeof self !== 'undefined' && self.location?.origin && /^https?:\/\//i.test(self.location.origin)) {
    return `${self.location.origin}/vendor/occt-worker/index.js`;
  }
  const rel = ['..', '..', 'vendor', 'occt-worker', 'index.js'].join('/');
  return new URL(rel, import.meta.url).href;
}

async function _getKernel() {
  if (!_kernelPromise) {
    _kernelPromise = (async () => {
      const entryUrl = _resolveVendorEntry();
      const mod = await import(/* @vite-ignore */ entryUrl);
      return mod.OcctKernel.init();
    })().catch((err) => {
      _kernelPromise = null;
      throw err;
    });
  }
  return _kernelPromise;
}

function _tessellateShape(kernel, shape, opts = {}) {
  const linearDeflection = Number.isFinite(opts.linearDeflection) ? opts.linearDeflection : 0.08;
  const angularDeflection = Number.isFinite(opts.angularDeflection) ? opts.angularDeflection : 0.4;
  const params = { linearDeflection, angularDeflection };
  const mesh = opts.checkSurface ? kernel.meshShape(shape, params) : kernel.tessellate(shape, params);
  const bounds = typeof kernel.getBoundingBox === 'function'
    ? kernel.getBoundingBox(shape, true)
    : null;
  const brep = opts.includeBrep ? kernel.toBREP(shape) : null;
  const valid = typeof kernel.isValid === 'function' ? Boolean(kernel.isValid(shape)) : true;
  if (valid && mesh.triangleCount && mesh.triangleCount <= (opts.maxTriangles ?? Infinity)) {
    normalizeCadMesh(kernel, shape, mesh, opts.checkSurface);
  }
  return {
    positions: mesh.positions,
    normals: mesh.normals,
    indices: mesh.indices,
    vertexCount: mesh.vertexCount,
    triangleCount: mesh.triangleCount,
    removedPoles: mesh.removedPoles,
    surfaceSamples: mesh.surfaceSamples,
    linearDeflection,
    bounds,
    brep,
    valid,
  };
}

function _postTessellated(id, payload, extra = {}) {
  const transfer = [];
  if (payload.positions?.buffer) transfer.push(payload.positions.buffer);
  if (payload.normals?.buffer) transfer.push(payload.normals.buffer);
  if (payload.indices?.buffer) transfer.push(payload.indices.buffer);
  self.postMessage({ id, ok: true, ...payload, ...extra }, transfer);
}

function _buildPrimitive(kernel, primitive, params = {}) {
  const kind = String(primitive || 'box').toLowerCase();
  function length(v, fallback, zero = false) {
    const x = Number(v ?? fallback);
    if (!Number.isFinite(x) || x < 0 || (!zero && !x)) throw new Error('Invalid ' + kind + ' dimension');
    return x;
  }
  switch (kind) {
    case 'box': return kernel.makeBox(length(params.width ?? params.dx, 1),
      length(params.height ?? params.dy, 1), length(params.depth ?? params.dz, 1));
    case 'cylinder': return kernel.makeCylinder(length(params.radius, .5), length(params.height, 1));
    case 'sphere': return kernel.makeSphere(length(params.radius, .5));
    case 'cone': return kernel.makeCone(length(params.radiusBottom ?? params.r1, .5, true),
      length(params.radiusTop ?? params.r2, 0, true), length(params.height, 1));
    case 'torus': return kernel.makeTorus(length(params.majorRadius, 1), length(params.minorRadius, .3));
    default: throw new Error('Unsupported CAD primitive: ' + kind);
  }
}

function _releaseSafe(kernel, ...handles) {
  for (const h of handles) {
    if (Array.isArray(h)) {
      for (const item of h) {
        if (item != null) {
          try { kernel.release(item); } catch (_) { /* ignore */ }
        }
      }
    } else if (h != null) {
      try { kernel.release(h); } catch (_) { /* ignore */ }
    }
  }
}

function _normalizeVec3(v) {
  if (!v) return null;
  const x = Array.isArray(v) ? Number(v[0]) : Number(v.x);
  const y = Array.isArray(v) ? Number(v[1]) : Number(v.y);
  const z = Array.isArray(v) ? Number(v[2]) : Number(v.z);
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return null;
  const len = Math.hypot(x, y, z);
  if (len <= 1e-12) return null;
  return { x: x / len, y: y / len, z: z / len };
}

function _vec3Point(v, fallback = { x: 0, y: 0, z: 0 }) {
  if (!v) return { ...fallback };
  const x = Array.isArray(v) ? Number(v[0]) : Number(v.x);
  const y = Array.isArray(v) ? Number(v[1]) : Number(v.y);
  const z = Array.isArray(v) ? Number(v[2]) : Number(v.z);
  return {
    x: Number.isFinite(x) ? x : fallback.x,
    y: Number.isFinite(y) ? y : fallback.y,
    z: Number.isFinite(z) ? z : fallback.z,
  };
}

function _axisVector(axis) {
  const a = String(axis || '').toLowerCase();
  if (a === 'x' || a === '+x') return { x: 1, y: 0, z: 0 };
  if (a === '-x') return { x: -1, y: 0, z: 0 };
  if (a === 'y' || a === '+y') return { x: 0, y: 1, z: 0 };
  if (a === '-y') return { x: 0, y: -1, z: 0 };
  if (a === 'z' || a === '+z') return { x: 0, y: 0, z: 1 };
  if (a === '-z') return { x: 0, y: 0, z: -1 };
  return null;
}

function _describeEdge(kernel, edge, index) {
  const curveType = String(kernel.curveType(edge) || 'unknown').toLowerCase();
  const length = Number(kernel.curveLength(edge)) || 0;
  let midpoint = { x: 0, y: 0, z: 0 };
  let tangent = null;
  try {
    const params = kernel.curveParameters(edge);
    const midParam = 0.5 * (params.first + params.last);
    midpoint = kernel.curvePointAtParam(edge, midParam);
    tangent = _normalizeVec3(kernel.curveTangent(edge, midParam));
  } catch (_) {
    try {
      midpoint = kernel.getLinearCenterOfMass(edge);
    } catch (_) { /* keep origin */ }
  }
  return {
    index,
    handle: edge,
    curveType,
    length,
    midpoint: [midpoint.x, midpoint.y, midpoint.z],
    tangent: tangent ? [tangent.x, tangent.y, tangent.z] : null,
  };
}

function _describeFace(kernel, face, index) {
  const surfaceType = String(kernel.surfaceType(face) || 'unknown').toLowerCase();
  let centroid = { x: 0, y: 0, z: 0 };
  let normal = null;
  let area = 0;
  try {
    area = Number(kernel.getSurfaceArea(face)) || 0;
  } catch (_) { /* ignore */ }
  try {
    centroid = kernel.getSurfaceCenterOfMass(face);
    const uv = kernel.uvFromPoint(face, centroid);
    normal = _normalizeVec3(kernel.surfaceNormal(face, uv.u, uv.v));
  } catch (_) {
    try {
      const sd = kernel.surfaceData(face);
      if (sd?.normal) normal = _normalizeVec3(sd.normal);
      else if (sd?.axis) normal = _normalizeVec3(sd.axis);
    } catch (_) { /* ignore */ }
  }
  return {
    index,
    handle: face,
    surfaceType,
    area,
    centroid: [centroid.x, centroid.y, centroid.z],
    normal: normal ? [normal.x, normal.y, normal.z] : null,
  };
}

function _matchesPlane(point, bounds, plane, tol) {
  if (!bounds || !plane) return true;
  const p = String(plane).toLowerCase();
  if (p === 'top' || p === 'maxz') return Math.abs(point[2] - bounds.zmax) <= tol;
  if (p === 'bottom' || p === 'minz') return Math.abs(point[2] - bounds.zmin) <= tol;
  if (p === 'maxx' || p === 'right') return Math.abs(point[0] - bounds.xmax) <= tol;
  if (p === 'minx' || p === 'left') return Math.abs(point[0] - bounds.xmin) <= tol;
  if (p === 'maxy' || p === 'front') return Math.abs(point[1] - bounds.ymax) <= tol;
  if (p === 'miny' || p === 'back') return Math.abs(point[1] - bounds.ymin) <= tol;
  return false;
}

function _matchesBox(point, box) {
  if (!box) return true;
  const min = box.min;
  const max = box.max;
  if (!Array.isArray(min) || !Array.isArray(max) || min.length !== 3 || max.length !== 3) return false;
  return point[0] >= min[0] - 1e-6 && point[0] <= max[0] + 1e-6
    && point[1] >= min[1] - 1e-6 && point[1] <= max[1] + 1e-6
    && point[2] >= min[2] - 1e-6 && point[2] <= max[2] + 1e-6;
}

const ALLOWED_SELECTOR_KEYS = new Set([
  'all', 'indices', 'axis', 'normal', 'angleToleranceDeg', 'plane', 'planeTolerance',
  'box', 'curveType', 'surfaceType', 'minLength', 'maxLength',
]);

/**
 * SOTA Semantic Topological Selector evaluated directly on exact B-Rep curves/surfaces.
 * Returns { selectedHandles, allHandles, matchedIndices } — caller MUST release `allHandles` in finally.
 */
function _resolveSubShapes(kernel, shape, subType, selector = 'all', unitsPerMetre = 1) {
  const allHandles = kernel.getSubShapes(shape, subType);
  if (!allHandles.length) {
    return { selectedHandles: [], allHandles, matchedIndices: [] };
  }

  try {
    if (selector == null || selector === 'all') {
      return {
        selectedHandles: [...allHandles],
        allHandles,
        matchedIndices: allHandles.map((_, idx) => idx),
      };
    }

    if (Array.isArray(selector)) {
      const uniq = [...new Set(selector.map((n) => Number(n)))];
      const selectedHandles = [];
      const matchedIndices = [];
      for (const idx of uniq) {
        if (!Number.isInteger(idx) || idx < 0 || idx >= allHandles.length) {
          throw new Error(`Invalid ${subType} index ${idx} (valid range: 0..${allHandles.length - 1})`);
        }
        selectedHandles.push(allHandles[idx]);
        matchedIndices.push(idx);
      }
      return { selectedHandles, allHandles, matchedIndices };
    }

    if (typeof selector !== 'object') {
      throw new Error(`Invalid ${subType}Selector: expected 'all', index array, or semantic selector object.`);
    }

    const keys = Object.keys(selector);
    for (const k of keys) {
      if (!ALLOWED_SELECTOR_KEYS.has(k)) {
        throw new Error(`Unknown ${subType}Selector key '${k}'.`);
      }
    }
    if (selector.all === false) {
      return { selectedHandles: [], allHandles, matchedIndices: [] };
    }
    if (selector.all === true && keys.length === 1) {
      return {
        selectedHandles: [...allHandles],
        allHandles,
        matchedIndices: allHandles.map((_, idx) => idx),
      };
    }

    const bounds = selector.plane ? kernel.getBoundingBox(shape, true) : null;
    if (bounds && unitsPerMetre !== 1) {
      for (const key of ['xmin','xmax','ymin','ymax','zmin','zmax']) bounds[key] /= unitsPerMetre;
    }
    const diag = bounds
      ? Math.hypot(bounds.xmax - bounds.xmin, bounds.ymax - bounds.ymin, bounds.zmax - bounds.zmin)
      : 1;
    const planeTol = Number.isFinite(selector.planeTolerance)
      ? Math.max(1e-6, Number(selector.planeTolerance))
      : Math.max(1e-6, diag * 1e-6);
    const angleDeg = Number.isFinite(selector.angleToleranceDeg) ? Number(selector.angleToleranceDeg) : 10;
    const cosTol = Math.cos((Math.max(0.01, Math.min(89.9, angleDeg)) * Math.PI) / 180);

    const indexSet = Array.isArray(selector.indices)
      ? new Set(selector.indices.map((n) => {
        const idx = Number(n);
        if (!Number.isInteger(idx) || idx < 0 || idx >= allHandles.length) {
          throw new Error(`Invalid ${subType} index ${idx} (valid range: 0..${allHandles.length - 1})`);
        }
        return idx;
      }))
      : null;

    const axisDir = selector.axis ? _axisVector(selector.axis) : null;
    if (selector.axis && !axisDir) {
      throw new Error(`Invalid selector.axis '${selector.axis}'. Use x, y, z, +x, -x, +y, -y, +z, or -z.`);
    }
    const signedAxis = typeof selector.axis === 'string' && /^[+-]/.test(selector.axis.trim());
    const normalDir = selector.normal ? _normalizeVec3(selector.normal) : null;
    if (selector.normal && !normalDir) {
      throw new Error('selector.normal must be a nonzero 3D vector.');
    }

    const wantedCurve = selector.curveType ? String(selector.curveType).toLowerCase() : null;
    const wantedSurface = selector.surfaceType ? String(selector.surfaceType).toLowerCase() : null;
    const minLen = Number.isFinite(selector.minLength) ? Number(selector.minLength) : null;
    const maxLen = Number.isFinite(selector.maxLength) ? Number(selector.maxLength) : null;

    const selectedHandles = [];
    const matchedIndices = [];

    for (let i = 0; i < allHandles.length; i++) {
      if (indexSet && !indexSet.has(i)) continue;
      const h = allHandles[i];
      const meta = subType === 'edge' ? _describeEdge(kernel, h, i) : _describeFace(kernel, h, i);
      const pt = (subType === 'edge' ? meta.midpoint : meta.centroid).map(v => v / unitsPerMetre);
      if (subType === 'edge') meta.length /= unitsPerMetre;
      const dir = subType === 'edge' ? meta.tangent : meta.normal;

      if (selector.plane && !_matchesPlane(pt, bounds, selector.plane, planeTol)) continue;
      if (selector.box && !_matchesBox(pt, selector.box)) continue;

      if (subType === 'edge') {
        if (wantedCurve && meta.curveType !== wantedCurve) continue;
        if (minLen !== null && meta.length < minLen - 1e-9) continue;
        if (maxLen !== null && meta.length > maxLen + 1e-9) continue;
      } else {
        if (wantedSurface && meta.surfaceType !== wantedSurface) continue;
      }

      if (axisDir) {
        if (!dir) continue;
        const dot = dir[0] * axisDir.x + dir[1] * axisDir.y + dir[2] * axisDir.z;
        const score = (subType === 'edge' || !signedAxis) ? Math.abs(dot) : dot;
        if (score < cosTol - 1e-9) continue;
      }

      if (normalDir) {
        if (!dir) continue;
        const dot = dir[0] * normalDir.x + dir[1] * normalDir.y + dir[2] * normalDir.z;
        const score = subType === 'edge' ? Math.abs(dot) : dot;
        if (score < cosTol - 1e-9) continue;
      }

      selectedHandles.push(h);
      matchedIndices.push(i);
    }

    return { selectedHandles, allHandles, matchedIndices };
  } catch (err) {
    _releaseSafe(kernel, allHandles);
    throw err;
  }
}

// OCCT uses absolute modelling tolerances. After a non-uniform transform,
// even a flat face is a B-spline. Work at STEP's millimetre scale for the
// edge builder. The public selector, mesh and serialized B-Rep stay in metres.
function edgeMillimetres(value) {
  if (Array.isArray(value)) return value.map(edgeMillimetres);
  if (typeof value === 'number') return value * 1000;
  if (value?.start != null) return { start:value.start * 1000, end:value.end * 1000 };
  return { distance1:value.distance1 * 1000, distance2:value.distance2 * 1000 };
}

function _edgeFeature(kernel, source, type, payload) {
  const origin = { x:0, y:0, z:0 };
  const mm = kernel.scale(source, origin, 1000);
  let edges, faces, result, metres;
  try {
    edges = _resolveSubShapes(kernel, mm, 'edge', payload.edgeSelector ?? 'all', 1000);
    const selected = edges.selectedHandles;
    if (!selected.length) throw new Error(type + ' edgeSelector matched 0 edges.');
    if (type === 'cadFillet') {
      result = kernel.fillet(mm, selected, edgeMillimetres(payload.radius));
    } else {
      const distance = edgeMillimetres(payload.distance);
      if (Number.isFinite(payload.angleDeg)) {
        if (payload.faceSelector != null) faces = _resolveSubShapes(kernel, mm, 'face', payload.faceSelector, 1000);
        result = kernel.chamferDistAngle(mm, selected, distance, payload.angleDeg, faces?.selectedHandles);
      } else {
        result = kernel.chamfer(mm, selected, distance);
      }
    }
    metres = kernel.scale(result, origin, 0.001);
    const mesh = _tessellateShape(kernel, metres, { ...payload, includeBrep:true });
    if (!mesh.valid || !mesh.triangleCount) throw new Error(type + ' produced an empty or invalid solid.');
    return { mesh, matchedEdges:edges.matchedIndices };
  } finally {
    _releaseSafe(kernel, metres, result, faces?.allHandles, edges?.allHandles, mm);
  }
}

function _map2DToPlane(pt2, plane = 'xy', origin = { x: 0, y: 0, z: 0 }) {
  const u = Number(pt2[0]) || 0;
  const v = Number(pt2[1]) || 0;
  const p = String(plane || 'xy').toLowerCase();
  if (p === 'xz') return { x: origin.x + u, y: origin.y, z: origin.z + v };
  if (p === 'yz') return { x: origin.x, y: origin.y + u, z: origin.z + v };
  return { x: origin.x + u, y: origin.y + v, z: origin.z };
}

function _buildPolygonWire(kernel, pts2d, plane, origin, temps) {
  if (!Array.isArray(pts2d) || pts2d.length < 3) {
    throw new Error('Polygon profile requires at least 3 2D points.');
  }
  const pts3 = pts2d.map((p) => _map2DToPlane(p, plane, origin));
  const edges = [];
  for (let i = 0; i < pts3.length; i++) {
    const a = pts3[i];
    const b = pts3[(i + 1) % pts3.length];
    if (Math.hypot(b.x - a.x, b.y - a.y, b.z - a.z) <= 1e-9) continue;
    const edge = kernel.makeLineEdge(a, b);
    edges.push(edge);
    temps.push(edge);
  }
  if (edges.length < 3) {
    throw new Error('Polygon profile has fewer than 3 non-degenerate edges.');
  }
  const wire = kernel.makeWire(edges);
  temps.push(wire);
  return wire;
}

function _applyProfileHoles(kernel, face, holes, plane, origin, temps) {
  if (!Array.isArray(holes) || holes.length === 0) return face;
  try {
    const holeWires = holes.map((hole) => {
      if (hole && !Array.isArray(hole) && hole.kind === 'circle') {
        const r = Math.max(1e-4, Number(hole.radius) || 0.1);
        const hc = _map2DToPlane(hole.center || [0, 0], plane, origin);
        const hn = plane === 'xz' ? { x: 0, y: 1, z: 0 } : plane === 'yz' ? { x: 1, y: 0, z: 0 } : { x: 0, y: 0, z: 1 };
        const ce = kernel.makeCircleEdge(hc, hn, r);
        temps.push(ce);
        const cw = kernel.makeWire([ce]);
        temps.push(cw);
        return cw;
      }
      return _buildPolygonWire(kernel, hole, plane, origin, temps);
    });
    const holed = kernel.addHolesInFace(face, holeWires);
    _releaseSafe(kernel, face);
    return holed;
  } catch (err) {
    _releaseSafe(kernel, face);
    throw err;
  }
}

function _buildProfileShape(kernel, profile, temps) {
  if (!profile || typeof profile !== 'object') {
    throw new Error('Profile descriptor must be an object.');
  }
  const kind = String(profile.kind || 'rectangle').toLowerCase();
  const plane = String(profile.plane || 'xy').toLowerCase();
  const origin = _vec3Point(profile.origin || profile.center, { x: 0, y: 0, z: 0 });

  if (kind === 'rectangle' || kind === 'rect') {
    const w = Math.max(1e-4, Number(profile.width) || 1.0);
    const h = Math.max(1e-4, Number(profile.height) || 1.0);
    const hw = w * 0.5;
    const hh = h * 0.5;
    const outer = _buildPolygonWire(
      kernel,
      [[-hw, -hh], [hw, -hh], [hw, hh], [-hw, hh]],
      plane,
      origin,
      temps,
    );
    const face = kernel.makeFace(outer);
    return _applyProfileHoles(kernel, face, profile.holes, plane, origin, temps);
  }

  if (kind === 'circle') {
    const radius = Math.max(1e-4, Number(profile.radius) || 0.5);
    const normal = _normalizeVec3(profile.normal)
      || (plane === 'xz' ? { x: 0, y: 1, z: 0 } : plane === 'yz' ? { x: 1, y: 0, z: 0 } : { x: 0, y: 0, z: 1 });
    const edge = kernel.makeCircleEdge(origin, normal, radius);
    temps.push(edge);
    const wire = kernel.makeWire([edge]);
    temps.push(wire);
    const face = kernel.makeFace(wire);
    return _applyProfileHoles(kernel, face, profile.holes, plane, origin, temps);
  }

  if (kind === 'polygon') {
    const outer = _buildPolygonWire(kernel, profile.points, plane, origin, temps);
    const face = kernel.makeFace(outer);
    return _applyProfileHoles(kernel, face, profile.holes, plane, origin, temps);
  }

  throw new Error(`Unsupported profile kind '${profile.kind}'. Use rectangle, circle, or polygon.`);
}

self.onmessage = async (event) => {
  const { id, type, ...payload } = event.data || {};
  try {
    const kernel = await _getKernel();

    if (type === 'importAssembly') {
      const { roots, parts, transfer } = readAssembly(kernel, payload, _tessellateShape);
      self.postMessage({ id, ok:true, roots, parts }, transfer);
      return;
    }

    if (type === 'transformBrep') {
      const shape = makeSolid(kernel, payload, _buildPrimitive);
      try {
        self.postMessage({ id, ok:true, brep:kernel.toBREP(shape) });
      } finally {
        kernel.release(shape);
      }
      return;
    }

    if (type === 'importStep' || type === 'importBrep') {
      // Both exchange readers resolve source units to OCCT millimetres.
      // Internal BREP (including saved edits) is already in scene metres.
      const step = type === 'importStep';
      const shape = step ? kernel.importStep(payload.data) : payload.binary
        ? kernel.fromBREPBinary(new Uint8Array(payload.data))
        : kernel.fromBREP(typeof payload.data === 'string' ? payload.data : new TextDecoder().decode(payload.data));
      let metres;
      try {
        if (step || payload.fromIges) metres = kernel.scale(shape, { x:0, y:0, z:0 }, 0.001);
        _postTessellated(id, _tessellateShape(kernel, metres ?? shape, payload));
      } finally {
        _releaseSafe(kernel, metres, shape);
      }
      return;
    }

    if (type === 'exportStep') {
      const doc = payload.tree ? payload : { ...payload, tree:{prototype:0}, prototypes:[payload] };
      const stepText = writeAssembly(kernel, doc, _buildPrimitive);
      self.postMessage({ id, ok: true, stepText });
      return;
    }

    if (type === 'cadPrimitive') {
      const shape = _buildPrimitive(kernel, payload.primitive, payload.params);
      try {
        const radius = Number(payload.filletRadius);
        const mesh = radius > 0
          ? _edgeFeature(kernel, shape, 'cadFillet', { ...payload, radius, edgeSelector:'all' }).mesh
          : _tessellateShape(kernel, shape, { ...payload, includeBrep:true });
        _postTessellated(id, mesh);
      } finally {
        _releaseSafe(kernel, shape);
      }
      return;
    }

    if (type === 'cadBoolean') {
      let shapeA = null;
      let shapeB = null;
      let transformedB = null;
      let out = null;
      try {
        shapeA = kernel.fromBREP(payload.brepA);
        shapeB = kernel.fromBREP(payload.brepB);
        if (payload.matrixB) {
          transformedB = payload.affineB
            ? kernel.generalTransform(shapeB, payload.matrixB)
            : kernel.transform(shapeB, payload.matrixB);
        }
        const activeB = transformedB ?? shapeB;
        const op = String(payload.op || 'cut').toLowerCase();
        if (op === 'fuse' || op === 'union') out = kernel.fuse(shapeA, activeB);
        else if (op === 'common' || op === 'intersect') out = kernel.common(shapeA, activeB);
        else out = kernel.cut(shapeA, activeB);
        const mesh = _tessellateShape(kernel, out, { ...payload, includeBrep: true });
        _postTessellated(id, mesh);
      } finally {
        _releaseSafe(kernel, out, transformedB, shapeB, shapeA);
      }
      return;
    }

    if (type === 'cadFillet' || type === 'cadChamfer') {
      const shape = kernel.fromBREP(payload.brep);
      try {
        const { mesh, matchedEdges } = _edgeFeature(kernel, shape, type, payload);
        _postTessellated(id, mesh, { matchedEdges });
      } finally {
        _releaseSafe(kernel, shape);
      }
      return;
    }

    if (type === 'cadExtrude') {
      const temps = [];
      let base = null;
      let out = null;
      try {
        base = payload.brep
          ? kernel.fromBREP(payload.brep)
          : _buildProfileShape(kernel, payload.profile, temps);
        const vec = Array.isArray(payload.vector) && payload.vector.length === 3
          ? payload.vector.map(Number)
          : (() => {
            const dir = _normalizeVec3(payload.direction || [0, 0, 1]) || { x: 0, y: 0, z: 1 };
            const dist = Number.isFinite(payload.distance) ? Number(payload.distance) : 1.0;
            return [dir.x * dist, dir.y * dist, dir.z * dist];
          })();
        if (!vec.every(Number.isFinite) || Math.hypot(vec[0], vec[1], vec[2]) <= 1e-9) {
          throw new Error('cadExtrude requires a finite nonzero extrusion vector.');
        }
        out = kernel.extrude(base, vec[0], vec[1], vec[2]);
        const mesh = _tessellateShape(kernel, out, { ...payload, includeBrep: true });
        _postTessellated(id, mesh, { vector: vec });
      } finally {
        _releaseSafe(kernel, out, base, temps);
      }
      return;
    }

    if (type === 'cadRevolve') {
      const temps = [];
      let base = null;
      let out = null;
      try {
        base = payload.brep
          ? kernel.fromBREP(payload.brep)
          : _buildProfileShape(kernel, payload.profile, temps);
        const axisPt = _vec3Point(payload.axis?.point || payload.axisPoint, { x: 0, y: 0, z: 0 });
        const axisDir = _normalizeVec3(payload.axis?.direction || payload.axisDirection || [0, 1, 0]);
        if (!axisDir) throw new Error('cadRevolve requires a nonzero axis direction.');
        const angleRad = Number.isFinite(payload.angleRad)
          ? Number(payload.angleRad)
          : ((Number.isFinite(payload.angleDeg) ? Number(payload.angleDeg) : 360) * Math.PI) / 180;
        if (!Number.isFinite(angleRad) || Math.abs(angleRad) <= 1e-6) {
          throw new Error('cadRevolve requires a nonzero angle.');
        }
        out = kernel.revolve(base, { point: axisPt, direction: axisDir }, angleRad);
        const mesh = _tessellateShape(kernel, out, { ...payload, includeBrep: true });
        _postTessellated(id, mesh, { angleRad });
      } finally {
        _releaseSafe(kernel, out, base, temps);
      }
      return;
    }

    if (type === 'cadShell') {
      const shape = kernel.fromBREP(payload.brep);
      let allFaces = [];
      let out = null;
      try {
        const resolvedFaces = payload.faceSelector == null
          ? { selectedHandles: [], allHandles: [], matchedIndices: [] }
          : _resolveSubShapes(kernel, shape, 'face', payload.faceSelector);
        allFaces = resolvedFaces.allHandles;
        const thickness = Number(payload.thickness);
        if (!Number.isFinite(thickness) || Math.abs(thickness) <= 1e-7) {
          throw new Error('cadShell requires a finite nonzero thickness.');
        }
        const tolerance = Number.isFinite(payload.tolerance) ? Number(payload.tolerance) : 1e-4;
        const joinType = payload.joinType === 'intersection' ? 'intersection' : 'arc';
        out = kernel.shell(shape, resolvedFaces.selectedHandles, thickness, tolerance, joinType);
        const mesh = _tessellateShape(kernel, out, { ...payload, includeBrep: true });
        _postTessellated(id, mesh, { matchedFaces: resolvedFaces.matchedIndices });
      } finally {
        _releaseSafe(kernel, out, allFaces, shape);
      }
      return;
    }

    if (type === 'cadInspect') {
      const shape = kernel.fromBREP(payload.brep);
      let allEdges = [];
      let allFaces = [];
      let allSolids = [];
      let allShells = [];
      let allVerts = [];
      try {
        const shapeType = kernel.getShapeType(shape);
        const valid = Boolean(kernel.isValid(shape));
        const bounds = kernel.getBoundingBox(shape, true);
        let volume = 0;
        let surfaceArea = 0;
        let centerOfMass = null;
        try { volume = Number(kernel.getVolume(shape)) || 0; } catch (_) { /* non-solid */ }
        try { surfaceArea = Number(kernel.getSurfaceArea(shape)) || 0; } catch (_) { /* wire/edge */ }
        try {
          const com = kernel.getCenterOfMass(shape);
          centerOfMass = [com.x, com.y, com.z];
        } catch (_) { /* ignore */ }

        allSolids = kernel.getSubShapes(shape, 'solid');
        allShells = kernel.getSubShapes(shape, 'shell');
        allFaces = kernel.getSubShapes(shape, 'face');
        allEdges = kernel.getSubShapes(shape, 'edge');
        allVerts = kernel.getSubShapes(shape, 'vertex');

        const maxItems = Math.max(1, Math.min(256, Number(payload.maxItems) || 64));
        const includeEdges = payload.includeEdges !== false;
        const includeFaces = payload.includeFaces !== false;

        const edges = includeEdges
          ? allEdges.slice(0, maxItems).map((e, idx) => {
            const { handle: _h, ...rest } = _describeEdge(kernel, e, idx);
            return rest;
          })
          : [];
        const faces = includeFaces
          ? allFaces.slice(0, maxItems).map((f, idx) => {
            const { handle: _h, ...rest } = _describeFace(kernel, f, idx);
            return rest;
          })
          : [];

        self.postMessage({
          id,
          ok: true,
          shapeType,
          valid,
          volume,
          surfaceArea,
          centerOfMass,
          bounds,
          counts: {
            solids: allSolids.length,
            shells: allShells.length,
            faces: allFaces.length,
            edges: allEdges.length,
            vertices: allVerts.length,
          },
          edges,
          faces,
        });
      } finally {
        _releaseSafe(kernel, allVerts, allEdges, allFaces, allShells, allSolids, shape);
      }
      return;
    }

    if (type === 'cadHeal') {
      const shape = kernel.fromBREP(payload.brep);
      let fixed = null;
      let unified = null;
      try {
        const validBefore = Boolean(kernel.isValid(shape));
        fixed = kernel.fixShape(shape);
        let finalShape = fixed;
        if (payload.unifySameDomain) {
          unified = kernel.unifySameDomain(fixed);
          finalShape = unified;
        }
        const mesh = _tessellateShape(kernel, finalShape, { ...payload, includeBrep: true });
        _postTessellated(id, mesh, { validBefore, validAfter: mesh.valid });
      } finally {
        _releaseSafe(kernel, unified, fixed, shape);
      }
      return;
    }

    if (type === 'dispose') {
      kernel.releaseAll();
      self.postMessage({ id, ok: true });
      return;
    }

    self.postMessage({ id, ok: false, error: `Unknown OCCT task: ${type}` });
  } catch (err) {
    self.postMessage({ id, ok: false, error: String(err?.message || err) });
  }
};

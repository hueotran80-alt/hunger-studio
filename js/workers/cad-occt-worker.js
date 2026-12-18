/**
 * Standalone OpenCASCADE WASM CAD Worker (strict LGPL-2.1 boundary).
 * Loaded lazily ONLY when STEP/BREP CAD import/export or B-Rep ops run.
 * Communicates 100% via postMessage + Transferable TypedArrays.
 * File: js/workers/cad-occt-worker.js
 */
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
  const mesh = kernel.tessellate(shape, { linearDeflection, angularDeflection });
  const bounds = typeof kernel.getBoundingBox === 'function'
    ? kernel.getBoundingBox(shape, true)
    : null;
  const brep = opts.includeBrep ? kernel.toBREP(shape) : null;
  return {
    positions: mesh.positions,
    normals: mesh.normals,
    indices: mesh.indices,
    vertexCount: mesh.vertexCount,
    triangleCount: mesh.triangleCount,
    bounds,
    brep,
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
  if (kind === 'cylinder') {
    return kernel.makeCylinder(
      Math.max(1e-4, Number(params.radius) || 0.5),
      Math.max(1e-4, Number(params.height) || 1.0)
    );
  }
  if (kind === 'sphere') {
    return kernel.makeSphere(Math.max(1e-4, Number(params.radius) || 0.5));
  }
  if (kind === 'cone') {
    return kernel.makeCone(
      Math.max(0, Number(params.radiusBottom ?? params.r1 ?? 0.5)),
      Math.max(0, Number(params.radiusTop ?? params.r2 ?? 0)),
      Math.max(1e-4, Number(params.height) || 1.0)
    );
  }
  if (kind === 'torus') {
    return kernel.makeTorus(
      Math.max(1e-4, Number(params.majorRadius) || 1.0),
      Math.max(1e-4, Number(params.minorRadius) || 0.3)
    );
  }
  return kernel.makeBox(
    Math.max(1e-4, Number(params.width ?? params.dx) || 1.0),
    Math.max(1e-4, Number(params.height ?? params.dy) || 1.0),
    Math.max(1e-4, Number(params.depth ?? params.dz) || 1.0)
  );
}

function _releaseSafe(kernel, ...handles) {
  for (const h of handles) {
    if (h != null) {
      try { kernel.release(h); } catch (_) { /* ignore */ }
    }
  }
}

self.onmessage = async (event) => {
  const { id, type, ...payload } = event.data || {};
  try {
    const kernel = await _getKernel();

    if (type === 'importStep') {
      const shape = kernel.importStep(payload.data);
      try {
        const mesh = _tessellateShape(kernel, shape, payload);
        _postTessellated(id, mesh);
      } finally {
        _releaseSafe(kernel, shape);
      }
      return;
    }

    if (type === 'importBrep') {
      const shape = payload.binary
        ? kernel.fromBREPBinary(new Uint8Array(payload.data))
        : kernel.fromBREP(typeof payload.data === 'string' ? payload.data : new TextDecoder().decode(payload.data));
      try {
        const mesh = _tessellateShape(kernel, shape, payload);
        _postTessellated(id, mesh);
      } finally {
        _releaseSafe(kernel, shape);
      }
      return;
    }

    if (type === 'exportStep') {
      const shape = payload.brep
        ? kernel.fromBREP(payload.brep)
        : _buildPrimitive(kernel, payload.primitive, payload.params);
      let transformed;
      try {
        if (payload.matrix) {
          transformed = payload.affine
            ? kernel.generalTransform(shape, payload.matrix)
            : kernel.transform(shape, payload.matrix);
        }
        const stepText = kernel.exportStep(transformed ?? shape, {
          unit: payload.unit,
          schema: payload.schema,
        });
        self.postMessage({ id, ok: true, stepText });
      } finally {
        _releaseSafe(kernel, transformed, shape);
      }
      return;
    }

    if (type === 'cadPrimitive') {
      let shape = _buildPrimitive(kernel, payload.primitive, payload.params);
      try {
        const filletRadius = Number(payload.filletRadius) || 0;
        if (filletRadius > 0 && typeof kernel.getEdges === 'function') {
          const edges = kernel.getEdges(shape);
          if (edges?.length) {
            const filleted = kernel.fillet(shape, edges, filletRadius);
            _releaseSafe(kernel, shape);
            shape = filleted;
          }
        }
        const mesh = _tessellateShape(kernel, shape, { ...payload, includeBrep: true });
        _postTessellated(id, mesh);
      } finally {
        _releaseSafe(kernel, shape);
      }
      return;
    }

    if (type === 'cadBoolean') {
      const shapeA = kernel.fromBREP(payload.brepA);
      const shapeB = kernel.fromBREP(payload.brepB);
      let out = null;
      try {
        const op = String(payload.op || 'cut').toLowerCase();
        if (op === 'fuse' || op === 'union') out = kernel.fuse(shapeA, shapeB);
        else if (op === 'common' || op === 'intersect') out = kernel.common(shapeA, shapeB);
        else out = kernel.cut(shapeA, shapeB);
        const mesh = _tessellateShape(kernel, out, { ...payload, includeBrep: true });
        _postTessellated(id, mesh);
      } finally {
        _releaseSafe(kernel, out, shapeB, shapeA);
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

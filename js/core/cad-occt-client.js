/**
 * Lazy-loaded main-thread client for the isolated LGPL-2.1 OCCT CAD Worker.
 * Spawns ONLY on first STEP/BREP/B-Rep call and auto-terminates after idle timeout.
 * Zero direct dependency on LGPL-2.1 kernel modules (pure postMessage + Transferable buffers).
 * File: js/core/cad-occt-client.js
 */
import * as THREE from 'three';

const DEFAULT_TIMEOUT_MS = 120_000;
const DEFAULT_IDLE_TERMINATE_MS = 120_000;

let _worker = null;
let _nextId = 1;
let _idleTimer = null;
const _pending = new Map();

export function isOcctWorkerActive() {
  return _worker !== null;
}

export function terminateOcctWorker(reason = 'OCCT CAD Worker terminated') {
  if (_idleTimer) {
    clearTimeout(_idleTimer);
    _idleTimer = null;
  }
  for (const [, entry] of _pending) {
    clearTimeout(entry.timer);
    entry.detach?.();
    entry.reject(new Error(reason));
  }
  _pending.clear();
  if (_worker) {
    try { _worker.terminate(); } catch (_) { /* noop */ }
    _worker = null;
  }
}

function _scheduleIdleTerminate() {
  if (_idleTimer) clearTimeout(_idleTimer);
  if (_pending.size > 0 || !_worker) return;
  _idleTimer = setTimeout(() => {
    if (_pending.size === 0) terminateOcctWorker('OCCT CAD Worker idle shutdown');
  }, DEFAULT_IDLE_TERMINATE_MS);
}

function _getWorker() {
  if (typeof Worker === 'undefined') return null;
  if (_idleTimer) {
    clearTimeout(_idleTimer);
    _idleTimer = null;
  }
  if (!_worker) {
    _worker = new Worker(new URL('../workers/cad-occt-worker.js', import.meta.url), { type: 'module' });
    _worker.onmessage = (event) => {
      const { id, ok, error, ...rest } = event.data || {};
      const entry = _pending.get(id);
      if (!entry) return;
      _pending.delete(id);
      clearTimeout(entry.timer);
      entry.detach?.();
      if (ok) entry.resolve(rest);
      else entry.reject(new Error(error || 'OCCT CAD Worker operation failed'));
      _scheduleIdleTerminate();
    };
    _worker.onerror = (ev) => {
      terminateOcctWorker(ev?.message || 'OCCT CAD Worker crashed');
    };
  }
  return _worker;
}

function _request(type, payload = {}, transfer = [], { signal, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const w = _getWorker();
  if (!w) {
    return Promise.reject(new Error('Web Worker is unavailable in this runtime for OCCT CAD operations.'));
  }
  if (signal?.aborted) {
    return Promise.reject(Object.assign(new Error('OCCT CAD operation aborted'), { name: 'AbortError' }));
  }

  const id = _nextId++;
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      if (!_pending.has(id)) return;
      _pending.delete(id);
      clearTimeout(timer);
      detach();
      reject(Object.assign(new Error('OCCT CAD operation aborted'), { name: 'AbortError' }));
      _scheduleIdleTerminate();
    };
    const detach = () => {
      signal?.removeEventListener('abort', onAbort);
    };
    const timer = setTimeout(() => {
      if (!_pending.has(id)) return;
      _pending.delete(id);
      detach();
      reject(new Error(`OCCT CAD Worker timeout after ${timeoutMs}ms`));
      terminateOcctWorker('OCCT CAD Worker timeout reset');
    }, timeoutMs);

    _pending.set(id, { resolve, reject, timer, detach });
    signal?.addEventListener('abort', onAbort, { once: true });
    w.postMessage({ id, type, ...payload }, transfer);
  });
}

function _buildGeometryFromTessellation(res) {
  const geom = new THREE.BufferGeometry();
  const positions = res.positions instanceof Float32Array ? res.positions : new Float32Array(res.positions);
  geom.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  if (res.normals?.length === positions.length) {
    const normals = res.normals instanceof Float32Array ? res.normals : new Float32Array(res.normals);
    geom.setAttribute('normal', new THREE.BufferAttribute(normals, 3));
  } else {
    geom.computeVertexNormals();
  }
  if (res.indices?.length) {
    const indices = res.indices instanceof Uint32Array ? res.indices : new Uint32Array(res.indices);
    const maxV = positions.length / 3;
    geom.setIndex(new THREE.BufferAttribute(maxV < 65535 ? new Uint16Array(indices) : indices, 1));
  }
  geom.computeBoundingBox();
  geom.computeBoundingSphere();
  geom.userData = {
    sourceFormat: 'occt-brep',
    triangleCount: res.triangleCount || (res.indices ? res.indices.length / 3 : positions.length / 9),
    bounds: res.bounds || null,
    ...(res.brep ? { occtBrep: res.brep } : {}),
  };
  return geom;
}

/** Import STEP text/bytes in isolated OCCT Worker -> THREE.BufferGeometry. */
export async function importStepToGeometry(data, options = {}) {
  const transfer = data instanceof ArrayBuffer ? [data] : [];
  const res = await _request('importStep', {
    data,
    linearDeflection: options.linearDeflection ?? 0.08,
    angularDeflection: options.angularDeflection ?? 0.4,
    includeBrep: Boolean(options.includeBrep),
  }, transfer, options);
  return _buildGeometryFromTessellation(res);
}

/** Import BREP ASCII/binary data in isolated OCCT Worker -> THREE.BufferGeometry. */
export async function importBrepToGeometry(data, options = {}) {
  const transfer = data instanceof ArrayBuffer ? [data] : [];
  const res = await _request('importBrep', {
    data,
    binary: Boolean(options.binary),
    linearDeflection: options.linearDeflection ?? 0.08,
    angularDeflection: options.angularDeflection ?? 0.4,
    includeBrep: Boolean(options.includeBrep),
  }, transfer, options);
  return _buildGeometryFromTessellation(res);
}

/** Create exact B-Rep primitive (box/cylinder/sphere/cone/torus) + optional edge fillet. */
export async function createCadPrimitiveGeometry(primitive, params = {}, options = {}) {
  const res = await _request('cadPrimitive', {
    primitive,
    params,
    filletRadius: options.filletRadius || 0,
    linearDeflection: options.linearDeflection ?? 0.08,
    angularDeflection: options.angularDeflection ?? 0.4,
  }, [], options);
  return _buildGeometryFromTessellation(res);
}

/** Exact B-Rep Boolean ('fuse' | 'cut' | 'common') on two OCCT BREP strings. */
export async function booleanCadBrep(brepA, brepB, op = 'cut', options = {}) {
  const res = await _request('cadBoolean', {
    brepA,
    brepB,
    op,
    linearDeflection: options.linearDeflection ?? 0.08,
    angularDeflection: options.angularDeflection ?? 0.4,
  }, [], options);
  return _buildGeometryFromTessellation(res);
}

/** Export an OCCT BREP string (or primitive) as STEP AP214/AP203 text. */
export async function exportCadToStep(payload = {}, options = {}) {
  const res = await _request('exportStep', payload, [], options);
  return res.stepText;
}

/** Release the separate IGES runtime before opening its BREP in the CAD kernel. */
export async function importIgesToGeometry(data, options = {}) {
  const {signal, timeoutMs = DEFAULT_TIMEOUT_MS} = options;
  const brep = await new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const reader = new Worker(new URL('../workers/iges-worker.js', import.meta.url), {type:'module'});
    const finish = (error, value) => {
      reader.terminate();
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      if (error) reject(error);
      else resolve(value);
    };
    const abort = () => finish(signal.reason);
    const timer = setTimeout(() => finish(new Error('IGES import timeout')), timeoutMs);
    signal?.addEventListener('abort', abort, {once:true});
    reader.onerror = e => finish(new Error(e.message || 'IGES worker failed'));
    reader.onmessage = ({data}) => data.brep ? finish(null,data.brep) : finish(new Error(data.error));
    try { reader.postMessage(data, data instanceof ArrayBuffer ? [data] : []); }
    catch (err) { finish(err); }
  });
  return importBrepToGeometry(brep, {...options, binary:false});
}

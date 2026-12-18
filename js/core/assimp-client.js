/**
 * Lazy-loaded client for AssimpJS Classic Web Worker.
 * Auto-terminates after idle timeout to free the 4 MB WASM heap.
 * File: js/core/assimp-client.js
 */
const DEFAULT_TIMEOUT_MS = 90_000;
const DEFAULT_IDLE_TERMINATE_MS = 60_000;

export const ASSIMP_SUPPORTED_EXTENSIONS = new Set([
  '3ds', 'dae', 'lwo', 'lws', 'off', 'x', 'ifc', 'ase',
  'ac', 'b3d', 'cob', 'irrmesh', 'mdl', 'md2', 'md3', 'md5mesh', 'nff', 'ply', 'stl', 'fbx',
]);

let _worker = null;
let _nextId = 1;
let _idleTimer = null;
const _pending = new Map();

export function isAssimpWorkerActive() {
  return _worker !== null;
}

export function terminateAssimpWorker(reason = 'AssimpJS Worker terminated') {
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
    if (_pending.size === 0) terminateAssimpWorker('AssimpJS Worker idle shutdown');
  }, DEFAULT_IDLE_TERMINATE_MS);
}

function _getWorker() {
  if (typeof Worker === 'undefined') return null;
  if (_idleTimer) {
    clearTimeout(_idleTimer);
    _idleTimer = null;
  }
  if (!_worker) {
    _worker = new Worker(new URL('../workers/assimp-worker.js', import.meta.url));
    _worker.onmessage = (event) => {
      const { id, ok, error, glbBuffer, fileName } = event.data || {};
      const entry = _pending.get(id);
      if (!entry) return;
      _pending.delete(id);
      clearTimeout(entry.timer);
      entry.detach?.();
      if (ok && glbBuffer) entry.resolve({ glbBuffer, fileName });
      else entry.reject(new Error(error || 'AssimpJS conversion failed'));
      _scheduleIdleTerminate();
    };
    _worker.onerror = (ev) => {
      terminateAssimpWorker(ev?.message || 'AssimpJS Worker crashed');
    };
  }
  return _worker;
}

/**
 * Convert an array of `{ name, data }` file buffers into a binary glTF 2.0 (.glb) ArrayBuffer.
 * @param {Array<{ name: string, data: ArrayBuffer|Uint8Array }>} files
 * @param {{ targetFormat?: string, signal?: AbortSignal, timeoutMs?: number }} [options]
 * @returns {Promise<{ glbBuffer: ArrayBuffer, fileName: string }>}
 */
export function convertFilesToGlbWithAssimp(files, options = {}) {
  const w = _getWorker();
  if (!w) {
    return Promise.reject(new Error('Web Worker unavailable for AssimpJS conversion.'));
  }
  const { targetFormat = 'glb2', signal, timeoutMs = DEFAULT_TIMEOUT_MS } = options;
  if (signal?.aborted) {
    return Promise.reject(Object.assign(new Error('AssimpJS conversion aborted'), { name: 'AbortError' }));
  }

  const normalized = [];
  const transfer = [];
  for (const f of files || []) {
    if (!f?.name || !f?.data) continue;
    const u8 = f.data instanceof Uint8Array
      ? f.data.slice()
      : new Uint8Array(f.data).slice();
    normalized.push({ name: String(f.name), data: u8.buffer });
    transfer.push(u8.buffer);
  }

  const id = _nextId++;
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      if (!_pending.has(id)) return;
      _pending.delete(id);
      clearTimeout(timer);
      detach();
      reject(Object.assign(new Error('AssimpJS conversion aborted'), { name: 'AbortError' }));
      _scheduleIdleTerminate();
    };
    const detach = () => {
      signal?.removeEventListener('abort', onAbort);
    };
    const timer = setTimeout(() => {
      if (!_pending.has(id)) return;
      _pending.delete(id);
      detach();
      reject(new Error(`AssimpJS Worker timeout after ${timeoutMs}ms`));
      terminateAssimpWorker('AssimpJS Worker timeout reset');
    }, timeoutMs);

    _pending.set(id, { resolve, reject, timer, detach });
    signal?.addEventListener('abort', onAbort, { once: true });
    w.postMessage({ id, type: 'convertToGlb', files: normalized, targetFormat }, transfer);
  });
}

/**
 * @file execution-lifecycle.js
 * @description Shared deadline clamping, clock-skew-safe remaining budget calculation,
 * request AbortController context, and Worker staged/transferable execution helper.
 */

export const DEFAULT_TOOL_TIMEOUT_MS = 20000;
export const MIN_TOOL_TIMEOUT_MS = 1000;
export const MAX_TOOL_TIMEOUT_MS = 120000;
export const TRANSPORT_HEADROOM_MS = 250;

export function clampTimeoutMs(
  rawMs,
  {
    defaultMs = DEFAULT_TOOL_TIMEOUT_MS,
    minMs = MIN_TOOL_TIMEOUT_MS,
    maxMs = MAX_TOOL_TIMEOUT_MS,
  } = {},
) {
  const safeMax = Math.max(1, Number(maxMs) || MAX_TOOL_TIMEOUT_MS);
  const safeMin = Math.max(1, Math.min(safeMax, Number(minMs) || MIN_TOOL_TIMEOUT_MS));
  const num = Number(rawMs);
  if (!Number.isFinite(num) || num <= 0) {
    return Math.max(safeMin, Math.min(safeMax, Number(defaultMs) || DEFAULT_TOOL_TIMEOUT_MS));
  }
  return Math.max(safeMin, Math.min(safeMax, Math.round(num)));
}

/**
 * Computes remaining timeout budget using monotonic elapsed duration (no cross-host wall clock trust)
 * and never extends beyond the requested budget.
 */
export function computeRemainingMs({
  requestedMs,
  elapsedMs = 0,
  headroomMs = 0,
  defaultMs = DEFAULT_TOOL_TIMEOUT_MS,
  minMs = MIN_TOOL_TIMEOUT_MS,
  maxMs = MAX_TOOL_TIMEOUT_MS,
} = {}) {
  const cap = clampTimeoutMs(requestedMs, { defaultMs, minMs, maxMs });
  const elapsed = Math.max(0, Number.isFinite(Number(elapsedMs)) ? Number(elapsedMs) : 0);
  const headroom = Math.max(0, Number.isFinite(Number(headroomMs)) ? Number(headroomMs) : 0);
  return Math.max(1, Math.min(cap, Math.round(cap - elapsed - headroom)));
}

export function createExecutionContext({
  requestId = null,
  timeoutMs = DEFAULT_TOOL_TIMEOUT_MS,
  signal = null,
  caller = 'internal',
  txMode = 'shallow',
  confirmed = false,
  onCancel = null,
} = {}) {
  const effectiveTimeoutMs = clampTimeoutMs(timeoutMs, { minMs: 1, maxMs: MAX_TOOL_TIMEOUT_MS });
  const startedAt = typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
  const controller = new AbortController();
  let timer = null;
  let disposed = false;
  let dispatched = false;

  const cancel = (reason = 'cancelled') => {
    if (controller.signal.aborted) return;
    const err = reason instanceof Error ? reason : Object.assign(new Error(String(reason || 'Operation cancelled')), {
      code: reason === 'timeout' ? 'E_TIMEOUT' : 'E_CANCELLED',
    });
    controller.abort(err);
    if (typeof onCancel === 'function') {
      try { onCancel(err); } catch (_) {}
    }
  };

  let parentAbortHandler = null;
  if (signal) {
    if (signal.aborted) {
      cancel(signal.reason || 'cancelled');
    } else {
      parentAbortHandler = () => cancel(signal.reason || 'cancelled');
      signal.addEventListener('abort', parentAbortHandler, { once: true });
    }
  }

  if (effectiveTimeoutMs > 0 && !controller.signal.aborted) {
    timer = setTimeout(() => cancel('timeout'), effectiveTimeoutMs);
  }

  const now = () => (typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now());

  const remainingMs = () => {
    if (controller.signal.aborted) return 0;
    return Math.max(0, Math.round(effectiveTimeoutMs - (now() - startedAt)));
  };

  const assertActive = () => {
    if (controller.signal.aborted) {
      const reason = controller.signal.reason;
      if (reason instanceof Error) throw reason;
      const err = new Error(String(reason || 'Operation aborted.'));
      err.code = 'E_CANCELLED';
      throw err;
    }
  };

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    if (timer) { clearTimeout(timer); timer = null; }
    if (signal && parentAbortHandler) {
      signal.removeEventListener('abort', parentAbortHandler);
      parentAbortHandler = null;
    }
  };

  return {
    requestId,
    timeoutMs: effectiveTimeoutMs,
    deadlineAtMs: Date.now() + effectiveTimeoutMs,
    signal: controller.signal,
    caller,
    txMode,
    confirmed,
    workerCapabilities: Object.freeze({ transferable: true, typedArrays: true }),
    remainingMs,
    markDispatched: () => { dispatched = true; },
    hasDispatched: () => dispatched,
    isCancelled: () => controller.signal.aborted,
    assertActive,
    cancel,
    dispose,
  };
}

/**
 * Executes an isolated Worker computation with transferable ArrayBuffers, abort-driven termination,
 * and pre-commit validity barrier (reusable across Track 4.1 DSL, 4.4 Rust Sculpt, 4.5D Diagnostics).
 */
export async function runStagedWorkerOp({
  workerFactory,
  payload,
  transferables = [],
  signal = null,
  timeoutMs = 30000,
  onCommit = null,
} = {}) {
  if (typeof workerFactory !== 'function') throw new TypeError('workerFactory is required');
  if (signal?.aborted) {
    const err = new Error('Operation cancelled before worker launch.');
    err.code = 'E_CANCELLED';
    throw err;
  }

  const worker = workerFactory();
  let timer = null;
  let abortHandler = null;
  let settled = false;

  const cleanup = (terminate = false) => {
    if (timer) { clearTimeout(timer); timer = null; }
    if (signal && abortHandler) {
      signal.removeEventListener('abort', abortHandler);
      abortHandler = null;
    }
    if (terminate) {
      try { worker.terminate?.(); } catch (_) {}
    }
  };

  const rawResult = await new Promise((resolve, reject) => {
    const finishErr = (code, msg) => {
      if (settled) return;
      settled = true;
      cleanup(true);
      const err = new Error(msg);
      err.code = code;
      reject(err);
    };

    if (signal) {
      abortHandler = () => {
        const isTimeout = signal.reason?.code === 'E_TIMEOUT';
        finishErr(isTimeout ? 'E_TIMEOUT' : 'E_CANCELLED', signal.reason?.message || 'Worker operation cancelled.');
      };
      signal.addEventListener('abort', abortHandler, { once: true });
    }

    const effTimeout = clampTimeoutMs(timeoutMs, { defaultMs: 30000, minMs: 1, maxMs: MAX_TOOL_TIMEOUT_MS });
    timer = setTimeout(() => finishErr('E_TIMEOUT', `Worker timed out after ${effTimeout}ms.`), effTimeout);

    worker.onmessage = (ev) => {
      const msg = ev?.data;
      if (msg?.kind === 'error') {
        finishErr(msg.code || 'E_EXEC_FAILED', msg.error || 'Worker reported error.');
        return;
      }
      if (settled) return;
      settled = true;
      cleanup(true);
      resolve(msg);
    };
    worker.onerror = (ev) => finishErr('E_EXEC_FAILED', ev?.message || 'Worker crashed.');

    try {
      worker.postMessage(payload, transferables);
    } catch (err) {
      finishErr('E_EXEC_FAILED', err?.message || 'Worker postMessage failed.');
    }
  });

  if (signal?.aborted) {
    const err = new Error('Staged worker result discarded after cancellation.');
    err.code = 'E_CANCELLED';
    throw err;
  }
  if (typeof onCommit === 'function') {
    return await onCommit(rawResult);
  }
  return rawResult;
}

const TRANSIENT_NO_CACHE_CODES = new Set([
  'E_TIMEOUT', 'E_CANCELLED', 'E_DISCONNECTED', 'E_DUPLICATE_REQUEST', 'E_IDEMPOTENCY_CONFLICT', 'E_TX_CONFLICT',
]);
const FINGERPRINT_SKIP_KEYS = new Set([
  'id', 'requestId', 'token', 'authorization', 'secret', 'apiKey', 'timeoutMs', 'remainingMs', 'timestamp', 'session', 'sessionId',
]);

export async function computePayloadFingerprint(value) {
  // Envelope metadata is volatile. Every nested key and array element is data.
  const canonical = (v, depth = 0) => {
    if (depth > 128) throw new RangeError('Payload nesting exceeds 128 levels.');
    if (Array.isArray(v)) return v.map(item => canonical(item, depth + 1));
    if (v === null || typeof v !== 'object') return v;
    const out = Object.create(null);
    for (const key of Object.keys(v).sort()) {
      if (depth === 0 && FINGERPRINT_SKIP_KEYS.has(key)) continue;
      out[key] = canonical(v[key], depth + 1);
    }
    return out;
  };
  const bytes = new TextEncoder().encode(JSON.stringify(canonical(value)));
  const hash = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(hash), b => b.toString(16).padStart(2, '0')).join('');
}

export class RequestIdempotencyStore {
  constructor({ maxEntries = 256, ttlMs = 300000, maxResultBytes = 65536 } = {}) {
    this.maxEntries = Math.max(1, Number(maxEntries) || 256);
    this.ttlMs = Math.max(1000, Number(ttlMs) || 300000);
    this.maxResultBytes = Math.max(512, Number(maxResultBytes) || 65536);
    this._entries = new Map();
  }

  get size() {
    this.prune();
    return this._entries.size;
  }

  prune(now = Date.now()) {
    for (const [k, entry] of this._entries) {
      if (now >= entry.expiresAt) this._entries.delete(k);
    }
    while (this._entries.size > this.maxEntries) {
      const oldest = this._entries.keys().next().value;
      if (oldest === undefined) break;
      this._entries.delete(oldest);
    }
  }

  lookup(requestId, fingerprint, now = Date.now()) {
    const key = String(requestId || '').trim();
    if (!key) return { status: 'miss' };
    this.prune(now);
    const entry = this._entries.get(key);
    if (!entry) return { status: 'miss' };
    if (entry.fingerprint !== fingerprint) {
      return {
        status: 'conflict',
        error: {
          code: 'E_IDEMPOTENCY_CONFLICT',
          message: `requestId "${key}" was already used with a different payload.`,
          hint: 'Use a fresh unique requestId when changing arguments or target method.',
        },
      };
    }
    const clone = JSON.parse(JSON.stringify(entry.response));
    return { status: 'hit', response: { ...clone, deduplicated: true } };
  }

  record(requestId, fingerprint, response, now = Date.now()) {
    const key = String(requestId || '').trim();
    if (!key || !response || typeof response !== 'object') return false;
    const errCode = response.error?.code || response.code;
    if ((response.ok === false || response.success === false) && TRANSIENT_NO_CACHE_CODES.has(errCode)) {
      return false;
    }
    let serialized = '';
    try {
      serialized = JSON.stringify(response);
    } catch {
      return false;
    }
    const stored = serialized.length <= this.maxResultBytes
      ? JSON.parse(serialized)
      : { ok: Boolean(response.ok ?? response.success), success: Boolean(response.success ?? response.ok), summary: 'Cached oversized response omitted' };
    if (this._entries.has(key)) this._entries.delete(key);
    this._entries.set(key, { fingerprint, response: stored, expiresAt: now + this.ttlMs });
    this.prune(now);
    return true;
  }
}

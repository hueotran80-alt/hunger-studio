/**
 * @file agent-observation.js
 * @description Compact deterministic observation serializer and turn-trace builder
 * for the Track 4.3.3 Agent Vertical Slice. Zero DOM dependencies.
 */

export const DEFAULT_MAX_OBSERVATION_CHARS = 8000;
const MAX_OBSERVATION_DEPTH = 6;
const DATA_URL_IMAGE_RE = /^data:(image\/[a-zA-Z0-9.+-]+);base64,([A-Za-z0-9+/=\s]+)$/;

export function bindSceneRevision() {
  const manager = globalThis.window?.sceneManager;
  const epoch = manager?._sceneEpoch;
  const revision = manager?.revision;
  const root = manager?.rootContainer;
  return () => manager === globalThis.window?.sceneManager && manager?._sceneEpoch === epoch
    && manager?.revision === revision && manager?.rootContainer === root;
}

export function redactImageUrls(text) {
  return text.replace(/data:image\/[\w.+-]+;base64,[A-Za-z0-9+/=\r\n]+/gi, '[image omitted]');
}

function safeToString(value) {
  if (typeof value === 'string') return value;
  if (typeof value === 'bigint') return value.toString();
  if (value === null) return 'null';
  if (value === undefined) return '';
  try {
    return String(value);
  } catch (_) {
    try {
      return Object.prototype.toString.call(value);
    } catch (_) {
      return '[Unstringifiable]';
    }
  }
}

function summarizeDataUrl(raw) {
  if (typeof raw !== 'string') return null;
  const m = raw.match(DATA_URL_IMAGE_RE);
  if (!m) return null;
  const mimeType = m[1].toLowerCase();
  const b64Len = m[2].replace(/\s+/g, '').length;
  const approxBytes = Math.floor((b64Len * 3) / 4);
  return {
    kind: 'image_observation',
    mimeType,
    approxBytes,
    summary: `Captured ${mimeType} image (~${approxBytes} bytes); base64 body omitted from text history.`,
  };
}

function compactObservationData(data, depth = 0, seen = new WeakSet()) {
  if (data === null || data === undefined) return null;
  if (typeof data === 'string') {
    const img = summarizeDataUrl(data);
    return img || redactImageUrls(data);
  }
  if (typeof data === 'boolean') return data;
  if (typeof data === 'number') return Number.isFinite(data) ? data : safeToString(data);
  if (typeof data === 'bigint') return data.toString();
  if (typeof data === 'function' || typeof data === 'symbol') return safeToString(data);

  if (typeof data === 'object') {
    if (seen.has(data)) return '[Circular]';
    if (depth >= MAX_OBSERVATION_DEPTH) return '[MaxDepth]';
    seen.add(data);
    try {
      if (Array.isArray(data)) {
        return data.map((item) => compactObservationData(item, depth + 1, seen));
      }
      if (typeof data.dataUrl === 'string' && DATA_URL_IMAGE_RE.test(data.dataUrl)) {
        const img = summarizeDataUrl(data.dataUrl);
        const rest = {};
        for (const [k, v] of Object.entries(data)) {
          if (k === 'dataUrl') continue;
          rest[k] = compactObservationData(v, depth + 1, seen);
        }
        return { ...img, ...rest };
      }
      const out = {};
      for (const [k, v] of Object.entries(data)) {
        out[k] = compactObservationData(v, depth + 1, seen);
      }
      return out;
    } finally {
      seen.delete(data);
    }
  }
  return safeToString(data);
}

const FORWARDABLE_VISUAL_TOOLS = new Set([
  'observe.screenshot',
  'observe.inspectSheet',
]);

/**
 * Extracts a raw base64 image data URL ONLY from explicitly approved observation tools
 * matching their production contracts:
 *  - observe.screenshot -> data is a `data:image/...;base64,...` string
 *  - observe.inspectSheet -> data is an object containing `dataUrl`
 */
export function extractForwardableObservationImage(toolId, result) {
  const id = typeof toolId === 'string' ? toolId.trim() : '';
  if (!FORWARDABLE_VISUAL_TOOLS.has(id) || result?.ok !== true) return null;
  if (id === 'observe.screenshot') {
    const raw = typeof result.data === 'string' ? result.data.trim() : '';
    if (!raw || !DATA_URL_IMAGE_RE.test(raw)) return null;
    return { toolId: id, dataUrl: raw, preset: null };
  }
  const raw = typeof result?.data?.dataUrl === 'string' ? result.data.dataUrl.trim() : '';
  if (!raw || !DATA_URL_IMAGE_RE.test(raw)) return null;
  return {
    toolId: id,
    dataUrl: raw,
    preset: typeof result.data.preset === 'string' ? result.data.preset : null,
  };
}

/**
 * Returns a sanitized observation clone with all embedded `data:image/...` strings
 * replaced by compact summaries so base64 never leaks into history, trace, events, or errors.
 */
export function stripImageDataFromObservation(result) {
  if (!result || typeof result !== 'object') return result;
  const { data, error, ...meta } = result;
  return {
    ...compactObservationData(meta),
    data: compactObservationData(data ?? null),
    error: compactObservationData(error ?? null),
  };
}

function normalizeErrorPayload(error, maxErrMsgChars = 512) {
  if (error === null || error === undefined) return null;
  const safe = compactObservationData(error, 0, new WeakSet());
  if (safe && typeof safe === 'object' && !Array.isArray(safe)) {
    const out = {
      ...(safe.code !== undefined ? { code: safeToString(safe.code).slice(0, 64) } : {}),
      ...(safe.message !== undefined ? { message: safeToString(safe.message).slice(0, maxErrMsgChars) } : {}),
    };
    if (Object.keys(out).length > 0) return out;
  }
  return { code: 'E_TOOL', message: safeToString(safe).slice(0, maxErrMsgChars) };
}

/**
 * Serializes a single structured tool result into compact deterministic JSON
 * strictly bounded to `<= maxChars`, resilient to cycles, BigInt, null-prototype
 * objects, deep base64 data URLs, and oversized errors.
 */
export function serializeToolObservation(result, { maxChars = DEFAULT_MAX_OBSERVATION_CHARS } = {}) {
  const limit = Number.isFinite(maxChars) && maxChars >= 512 ? Math.floor(maxChars) : DEFAULT_MAX_OBSERVATION_CHARS;
  const compacted = compactObservationData(result?.data ?? null, 0, new WeakSet());
  const normalizedErr = normalizeErrorPayload(result?.error ?? null, Math.max(128, Math.floor(limit * 0.4)));
  const txField = result?.committedTxId ? { committedTxId: safeToString(result.committedTxId).slice(0, 128) } : {};

  const payload = {
    tool: safeToString(result?.tool || '').slice(0, 128),
    ok: Boolean(result?.ok),
    data: compacted,
    error: normalizedErr,
    ...txField,
  };

  let json = JSON.stringify(payload);
  if (json.length <= limit) return json;

  const rawData = typeof compacted === 'string'
    ? compacted
    : JSON.stringify(compacted);

  let previewLen = Math.max(64, limit - 320);
  while (previewLen >= 0) {
    const candidate = JSON.stringify({
      tool: payload.tool,
      ok: payload.ok,
      data: {
        truncated: true,
        originalChars: rawData.length,
        preview: rawData.slice(0, previewLen),
      },
      error: normalizedErr,
      ...txField,
    });
    if (candidate.length <= limit) return candidate;
    const overshoot = candidate.length - limit;
    previewLen = previewLen - Math.max(32, Math.ceil(overshoot * 0.85));
  }

  // Final tight fallback when even error + envelope exceeded limit
  const tinyErr = normalizedErr
    ? { code: normalizedErr.code || 'E_TOOL', message: safeToString(normalizedErr.message || '').slice(0, 96) }
    : null;
  return JSON.stringify({
    tool: payload.tool,
    ok: payload.ok,
    data: { truncated: true, originalChars: rawData.length, preview: '' },
    error: tinyErr,
    ...txField,
  }).slice(0, limit);
}

/**
 * Builds an immutable per-turn trace capturing executed structured tools,
 * committed transactions, CommandRegistry routing proof, and undo bounds.
 */
export function buildAgentTurnTrace({
  steps = 0,
  toolCalls = [],
  observations = [],
  undoDepthBefore = null,
  undoDepthAfter = null,
  execPolicy = null,
  routedViaRegistry = false,
} = {}) {
  const committedTxIds = [];
  const seenTxIds = new Set();
  for (const obs of (Array.isArray(observations) ? observations : [])) {
    if (obs?.ok === true && typeof obs?.committedTxId === 'string') {
      const txId = obs.committedTxId.trim();
      if (txId && !seenTxIds.has(txId)) {
        seenTxIds.add(txId);
        committedTxIds.push(txId);
      }
    }
  }
  const canUndo = Boolean(!execPolicy?.readOnly && committedTxIds.length > 0);
  return Object.freeze({
    steps: Number.isInteger(steps) ? steps : 0,
    toolCount: Array.isArray(toolCalls) ? toolCalls.length : 0,
    tools: Object.freeze((Array.isArray(toolCalls) ? toolCalls : []).map((c) => String(c?.tool || ''))),
    committedTxIds: Object.freeze(committedTxIds),
    undoDepthBefore: Number.isInteger(undoDepthBefore) ? undoDepthBefore : null,
    undoDepthAfter: Number.isInteger(undoDepthAfter) ? undoDepthAfter : null,
    undoSteps: committedTxIds.length,
    canUndo,
    executionMode: execPolicy?.mode || 'full',
    routedViaRegistry: Boolean(routedViaRegistry),
  });
}

/**
 * Track 4.12A — Browser-direct Local Companion Adapter (Ollama / LM Studio).
 * Fixed loopback presets ONLY (no arbitrary custom URL), zero server proxy changes,
 * zero auth/cookie/BYOK forwarding, text-only (no tools, no DSL, no images).
 */
import { validateNonStreamJsonResponse } from './bridge-stream-transport.js';
import { parseOpenAiSseStream } from './sse-stream-parser.js';

export const MAX_LOCAL_MODELS_BYTES = 512 * 1024;
export const MAX_LOCAL_OUTPUT_BYTES = 512 * 1024;
export const DEFAULT_LOCAL_PROBE_TIMEOUT_MS = 8000;
export const DEFAULT_LOCAL_CHAT_TIMEOUT_MS = 60000;

export const LOCAL_LOOPBACK_PRESETS = Object.freeze([
  Object.freeze({ id: 'ollama_127', kind: 'ollama', label: 'Ollama · 127.0.0.1:11434', origin: 'http://127.0.0.1:11434' }),
  Object.freeze({ id: 'ollama_localhost', kind: 'ollama', label: 'Ollama · localhost:11434', origin: 'http://localhost:11434' }),
  Object.freeze({ id: 'lmstudio_127', kind: 'lmstudio', label: 'LM Studio · 127.0.0.1:1234', origin: 'http://127.0.0.1:1234' }),
  Object.freeze({ id: 'lmstudio_localhost', kind: 'lmstudio', label: 'LM Studio · localhost:1234', origin: 'http://localhost:1234' }),
]);

export const LOCAL_LOOPBACK_CSP_ORIGINS = Object.freeze(LOCAL_LOOPBACK_PRESETS.map((p) => p.origin));
const PRESET_BY_ID = new Map(LOCAL_LOOPBACK_PRESETS.map((p) => [p.id, p]));
const ALLOWED_ORIGINS = new Set(LOCAL_LOOPBACK_CSP_ORIGINS);
const ALLOWED_PATHS = new Set(['/v1/models', '/api/tags', '/v1/chat/completions']);

export function resolveLoopbackPreset(presetId) {
  const clean = String(presetId || '').trim();
  return PRESET_BY_ID.get(clean) || null;
}

export function validateLocalLoopbackUrl(rawUrl, expectedPath = null) {
  const text = String(rawUrl || '').trim();
  if (!text) return null;
  let parsed;
  try {
    parsed = new URL(text);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:') return null;
  if (parsed.username || parsed.password || parsed.search || parsed.hash) return null;
  if (!ALLOWED_ORIGINS.has(parsed.origin)) return null;
  if (!ALLOWED_PATHS.has(parsed.pathname)) return null;
  if (expectedPath && parsed.pathname !== expectedPath) return null;
  return `${parsed.origin}${parsed.pathname}`;
}

/**
 * Detects models known to route inference to remote cloud backends (e.g. Ollama `:cloud` / `-cloud`
 * or `remote_model`/`remote_host` metadata returned by Ollama `/api/tags`).
 */
export function isKnownCloudBackedModel(modelId, meta = null) {
  const id = String(modelId || '').trim().toLowerCase();
  if (id) {
    if (/(?:^|:|-)cloud(?:$|:|-)/.test(id)) return true;
    if (/\bollama\.com\//.test(id)) return true;
  }
  if (meta && typeof meta === 'object') {
    if (meta.cloudBacked === true || meta.remote === true || meta.cloud === true || meta.is_cloud === true) return true;
    if (typeof meta.remote_model === 'string' && meta.remote_model.trim()) return true;
    if (typeof meta.remote_host === 'string' && meta.remote_host.trim()) return true;
    if (typeof meta.details?.remote_model === 'string' && meta.details.remote_model.trim()) return true;
    if (typeof meta.details?.remote_host === 'string' && meta.details.remote_host.trim()) return true;
    if (typeof meta.owned_by === 'string' && /\b(?:cloud|ollama\.com|remote)\b/i.test(meta.owned_by)) return true;
  }
  return false;
}

function makeLocalError(code, message, { retryableToCloud = false, cause = null, category = 'local' } = {}) {
  const err = new Error(message);
  err.code = code;
  err.category = category;
  err.retryableToCloud = Boolean(retryableToCloud);
  err.retryableSafe = false;
  if (cause) err.cause = cause;
  return err;
}

export function formatLocalCompanionError(err, { preset = null, pageOrigin = '' } = {}) {
  const origin = preset?.origin || 'http://127.0.0.1:11434';
  const kind = preset?.kind === 'lmstudio' ? 'LM Studio' : 'Ollama';
  const code = String(err?.code || '');
  const isHttpsPage = /^https:\/\//i.test(String(pageOrigin || ''));
  if (code === 'E_CLOUD_MODEL_FORBIDDEN') {
    return err.message || 'Model này được đánh dấu dùng dịch vụ cloud qua localhost nên bị chặn ở chế độ Local Only.';
  }
  if (code === 'E_LOCAL_MODEL_MISSING') {
    return err.message || `Chưa tìm thấy model đã chọn trên ${kind}. Hãy bấm "Kiểm tra kết nối" và chọn model đang có.`;
  }
  if (code === 'E_LOCAL_RESPONSE_TOO_LARGE' || code === 'E_SSE_OUTPUT_TOO_LARGE') {
    return `Phản hồi từ ${kind} vượt quá giới hạn dung lượng an toàn.`;
  }
  if (code === 'E_STREAM_INCOMPLETE') {
    return `Luồng phản hồi từ ${kind} bị ngắt trước khi hoàn tất. Vui lòng thử lại.`;
  }
  if (code === 'E_UNSUPPORTED_TOOL_PROTOCOL') {
    return `${kind} trả về yêu cầu gọi tool — phiên bản 4.12A chỉ hỗ trợ hỏi đáp văn bản thuần.`;
  }
  if (code === 'E_TIMEOUT') {
    return `Quá thời gian chờ phản hồi từ ${kind} (${origin}). Model có thể đang nạp lần đầu hoặc máy đang bận.`;
  }
  if (code === 'E_ABORTED') {
    return 'Đã dừng yêu cầu Local AI theo thao tác của bạn.';
  }
  const corsHint = kind === 'Ollama'
    ? `Bật CORS cho Ollama bằng \`OLLAMA_ORIGINS="${pageOrigin || 'http://localhost:8080'}"\``
    : 'Bật Local Server + CORS trong LM Studio (cổng 1234)';
  const httpsHint = isHttpsPage
    ? ' Trên trang HTTPS, trình duyệt có thể yêu cầu quyền Chrome Local Network Access ("Apps on device") hoặc chặn Mixed Content (Firefox/Safari); khi đó hãy chạy bản dev/self-host tại `http://localhost:8080`.'
    : '';
  return `Không kết nối được tới ${kind} tại ${origin}. Hãy kiểm tra dịch vụ đang chạy, ${corsHint}.${httpsHint}`;
}

function linkAbortSignals(parentSignal, timeoutMs) {
  const controller = new AbortController();
  let timedOut = false;
  let parentAborted = false;
  const onParentAbort = () => {
    parentAborted = true;
    controller.abort(parentSignal?.reason || makeLocalError('E_ABORTED', 'Đã dừng yêu cầu Local AI.', { category: 'aborted' }));
  };
  if (parentSignal) {
    if (parentSignal.aborted) {
      onParentAbort();
    } else {
      parentSignal.addEventListener('abort', onParentAbort, { once: true });
    }
  }
  const timer = timeoutMs > 0
    ? setTimeout(() => {
        timedOut = true;
        controller.abort(makeLocalError('E_TIMEOUT', 'Quá thời gian chờ Local Companion.', { category: 'timeout' }));
      }, timeoutMs)
    : null;
  const cleanup = () => {
    if (timer) clearTimeout(timer);
    if (parentSignal) parentSignal.removeEventListener('abort', onParentAbort);
  };
  return {
    signal: controller.signal,
    wasTimedOut: () => timedOut,
    wasParentAborted: () => parentAborted,
    cleanup,
  };
}

async function readBoundedText(response, maxBytes) {
  if (!response?.body || typeof response.body.getReader !== 'function') {
    const text = await response.text();
    const byteLen = new TextEncoder().encode(text).byteLength;
    if (byteLen > maxBytes) {
      throw makeLocalError('E_LOCAL_RESPONSE_TOO_LARGE', 'Phản hồi Local AI vượt quá giới hạn dung lượng.', { retryableToCloud: false });
    }
    return text;
  }
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        try { await reader.cancel(); } catch {}
        throw makeLocalError('E_LOCAL_RESPONSE_TOO_LARGE', 'Phản hồi Local AI vượt quá giới hạn dung lượng.', { retryableToCloud: false });
      }
      chunks.push(value);
    }
  } finally {
    try { reader.releaseLock(); } catch {}
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    merged.set(c, offset);
    offset += c.byteLength;
  }
  return new TextDecoder('utf-8', { fatal: true }).decode(merged);
}

function classifyLoopbackFetchError(err, linked, preset, pageOrigin) {
  if (linked.wasParentAborted() || err?.code === 'E_ABORTED') {
    return makeLocalError('E_ABORTED', 'Đã dừng yêu cầu Local AI.', { retryableToCloud: false, category: 'aborted', cause: err });
  }
  if (linked.wasTimedOut() || err?.code === 'E_TIMEOUT') {
    return makeLocalError('E_TIMEOUT', formatLocalCompanionError({ code: 'E_TIMEOUT' }, { preset, pageOrigin }), {
      retryableToCloud: false,
      category: 'timeout',
      cause: err,
    });
  }
  if (err?.code === 'E_SSE_OUTPUT_TOO_LARGE') {
    return makeLocalError('E_LOCAL_RESPONSE_TOO_LARGE', formatLocalCompanionError({ code: 'E_LOCAL_RESPONSE_TOO_LARGE' }, { preset, pageOrigin }), {
      retryableToCloud: false,
      category: 'local',
      cause: err,
    });
  }
  if (err?.code && String(err.code).startsWith('E_')) {
    return err;
  }
  const msg = String(err?.message || '');
  const looksCorsOrLna = /cors|network|failed to fetch|load failed|opaque|redirect|private/i.test(msg) || err?.name === 'TypeError';
  const code = looksCorsOrLna ? 'E_LOCAL_CORS_OR_LNA' : 'E_LOCAL_UNREACHABLE';
  return makeLocalError(code, formatLocalCompanionError({ code }, { preset, pageOrigin }), {
    retryableToCloud: false, // Fetch TypeError also covers rejected redirects and interrupted requests.
    category: 'local_unreachable',
    cause: err,
  });
}

function buildLoopbackFetchInit(method, signal, { accept = 'application/json', body = undefined } = {}) {
  const headers = { Accept: accept };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  return { method, mode: 'cors', cache: 'no-store', referrerPolicy: 'no-referrer', credentials: 'omit', redirect: 'error', headers, ...(body !== undefined ? { body } : {}), signal };
}

// Ollama aliases can change independently of Studio. Recheck at submit, even after reload.
async function readOllamaTags(preset, doFetch, signal) {
  const url = validateLocalLoopbackUrl(`${preset.origin}/api/tags`, '/api/tags');
  const response = await doFetch(url, buildLoopbackFetchInit('GET', signal));
  if (response.status === 503) throw makeLocalError('E_LOCAL_UNAVAILABLE', 'Ollama đang bận.', { retryableToCloud: true });
  if (!response.ok) throw makeLocalError('E_LOCAL_INVALID_RESPONSE', 'Không thể kiểm tra model Ollama.');
  const { models } = JSON.parse(await readBoundedText(response, MAX_LOCAL_MODELS_BYTES));
  if (!Array.isArray(models)) throw makeLocalError('E_LOCAL_INVALID_RESPONSE', 'Thiếu danh sách model Ollama.');
  const map = new Map();
  for (const entry of models) {
    for (const raw of [entry?.name, entry?.model]) {
      const name = String(raw || '').trim();
      if (!name) continue;
      if (!map.has(name) || isKnownCloudBackedModel(name, entry)) map.set(name, entry);
      if (name.endsWith(':latest')) map.set(name.slice(0, -7), entry);
    }
  }
  return map;
}

/**
 * Explicit user-triggered probe (NEVER called automatically at boot).
 */
export async function probeLocalCompanion({
  presetId,
  signal = null,
  timeoutMs = DEFAULT_LOCAL_PROBE_TIMEOUT_MS,
  fetchFn = null,
  pageOrigin = '',
} = {}) {
  const preset = resolveLoopbackPreset(presetId);
  if (!preset) {
    return {
      ok: false,
      code: 'E_INVALID_LOOPBACK_PRESET',
      message: 'Preset Local Companion không hợp lệ (chỉ hỗ trợ 4 preset Ollama/LM Studio cố định).',
      models: [],
    };
  }
  const modelsUrl = validateLocalLoopbackUrl(`${preset.origin}/v1/models`, '/v1/models');
  if (!modelsUrl) {
    return { ok: false, code: 'E_INVALID_LOOPBACK_PRESET', message: 'Địa chỉ loopback không hợp lệ.', models: [] };
  }
  const doFetch = fetchFn || globalThis.fetch;
  if (typeof doFetch !== 'function') {
    return { ok: false, code: 'E_LOCAL_UNREACHABLE', message: 'Môi trường không hỗ trợ fetch.', models: [] };
  }
  const linked = linkAbortSignals(signal, timeoutMs);
  try {
    const resp = await doFetch(modelsUrl, buildLoopbackFetchInit('GET', linked.signal, { accept: 'application/json' }));
    if (resp.type === 'opaqueredirect' || (resp.status >= 300 && resp.status < 400)) {
      throw makeLocalError('E_LOCAL_REDIRECT_BLOCKED', 'Đã chặn chuyển hướng từ endpoint loopback.', { retryableToCloud: false });
    }
    if (!resp.ok) {
      throw makeLocalError('E_LOCAL_UNREACHABLE', `Local Companion trả HTTP ${resp.status}.`, { retryableToCloud: true });
    }
    const raw = await readBoundedText(resp, MAX_LOCAL_MODELS_BYTES);
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw makeLocalError('E_LOCAL_INVALID_RESPONSE', 'Phản hồi /v1/models không phải JSON hợp lệ.', { retryableToCloud: true });
    }
    const items = Array.isArray(parsed?.data) ? parsed.data : [];
    const tagMap = preset.kind === 'ollama' ? await readOllamaTags(preset, doFetch, linked.signal) : new Map();
    const seen = new Set();
    const models = [];
    for (const item of items) {
      const id = String(item?.id || '').trim();
      if (!id || id.length > 160 || seen.has(id)) continue;
      seen.add(id);
      const tagMeta = tagMap.get(id) || null;
      const cloudBacked = isKnownCloudBackedModel(id, item) || isKnownCloudBackedModel(id, tagMeta);
      models.push({
        id,
        cloudBacked,
        cloudReason: cloudBacked ? 'detected_cloud_backend' : '',
        family: String(tagMeta?.details?.family || item?.owned_by || '').slice(0, 64),
      });
    }
    return { ok: true, presetId: preset.id, kind: preset.kind, origin: preset.origin, label: preset.label, models, cloudBackedCount: models.filter((m) => m.cloudBacked).length, hasOfflineModel: models.some((m) => !m.cloudBacked) };
  } catch (err) {
    const norm = classifyLoopbackFetchError(err, linked, preset, pageOrigin);
    return { ok: false, presetId: preset.id, kind: preset.kind, origin: preset.origin, code: norm.code, message: norm.message, models: [] };
  } finally {
    linked.cleanup();
  }
}

function assertTextOnlyMessages(messages) {
  if (!Array.isArray(messages) || messages.length === 0) {
    throw makeLocalError('E_INVALID_ARG', 'Danh sách tin nhắn Local AI không hợp lệ.', { retryableToCloud: false });
  }
  const clean = [];
  for (const m of messages) {
    if (!m || !['system', 'user', 'assistant'].includes(m.role)) continue;
    if (Array.isArray(m.content)) {
      if (m.content.some((p) => p && (p.type === 'image_url' || p.image_url))) {
        throw makeLocalError('E_CAPABILITY_UNSUPPORTED', 'Local AI 4.12A chỉ hỗ trợ văn bản thuần (không gửi ảnh).', { retryableToCloud: true });
      }
      const text = m.content.filter((p) => p?.type === 'text' && typeof p.text === 'string').map((p) => p.text).join('\n');
      clean.push({ role: m.role, content: text });
    } else if (typeof m.content === 'string') {
      clean.push({ role: m.role, content: m.content });
    }
  }
  return clean;
}

/**
 * Plain-text-only chat against a fixed loopback preset.
 * Never sends tools, images, cookies, Authorization, or X-AI-Provider-Key.
 * Never parses tool JSON or JS code blocks from the response.
 */
export async function callLocalCompanionChat({
  presetId,
  model,
  modelMeta = null,
  messages,
  signal = null,
  onTextDelta = null,
  onStreamStart = null,
  timeoutMs = DEFAULT_LOCAL_CHAT_TIMEOUT_MS,
  maxOutputBytes = MAX_LOCAL_OUTPUT_BYTES,
  fetchFn = null,
  pageOrigin = '',
} = {}) {
  const preset = resolveLoopbackPreset(presetId);
  if (!preset) {
    throw makeLocalError('E_INVALID_LOOPBACK_PRESET', 'Preset Local Companion không hợp lệ.', { retryableToCloud: false });
  }
  const cleanModel = String(model || '').trim();
  if (!cleanModel || cleanModel.length > 160) {
    throw makeLocalError('E_LOCAL_MODEL_MISSING', 'Chưa chọn model Local AI hợp lệ.', { retryableToCloud: true });
  }
  const cloudBacked = isKnownCloudBackedModel(cleanModel, modelMeta);
  if (cloudBacked) {
    throw makeLocalError(
      'E_CLOUD_MODEL_FORBIDDEN',
      `Model "${cleanModel}" là model cloud-backed qua localhost (không chạy suy luận hoàn toàn cục bộ) nên bị chặn ở chế độ Local Only.`,
      { retryableToCloud: false, category: 'policy' },
    );
  }
  const textMessages = assertTextOnlyMessages(messages);
  const chatUrl = validateLocalLoopbackUrl(`${preset.origin}/v1/chat/completions`, '/v1/chat/completions');
  if (!chatUrl) {
    throw makeLocalError('E_INVALID_LOOPBACK_PRESET', 'Endpoint Local Companion không hợp lệ.', { retryableToCloud: false });
  }
  const doFetch = fetchFn || globalThis.fetch;
  if (typeof doFetch !== 'function') {
    throw makeLocalError('E_LOCAL_UNREACHABLE', 'Môi trường không hỗ trợ fetch.', { retryableToCloud: true });
  }
  const bodyJson = JSON.stringify({
    model: cleanModel,
    messages: textMessages,
    temperature: 0.3,
    stream: true,
  });
  const linked = linkAbortSignals(signal, timeoutMs);
  let streamStarted = false;
  const markStreamStarted = () => {
    if (!streamStarted) {
      streamStarted = true;
      onStreamStart?.();
    }
  };
  try {
    if (preset.kind === 'ollama') {
      const tags = await readOllamaTags(preset, doFetch, linked.signal);
      const entry = tags.get(cleanModel);
      if (!entry) throw makeLocalError('E_LOCAL_MODEL_MISSING', 'Model không có trong danh sách Ollama. Hãy kiểm tra lại kết nối.');
      if (isKnownCloudBackedModel(cleanModel, entry)) {
        throw makeLocalError('E_CLOUD_MODEL_FORBIDDEN', 'Model Ollama này sử dụng dịch vụ Cloud. Hãy chọn model cục bộ.');
      }
    }
    linked.signal.throwIfAborted();
    const resp = await doFetch(chatUrl, buildLoopbackFetchInit('POST', linked.signal, {
      accept: 'text/event-stream, application/json',
      body: bodyJson,
    }));
    if (resp.type === 'opaqueredirect' || (resp.status >= 300 && resp.status < 400)) {
      throw makeLocalError('E_LOCAL_REDIRECT_BLOCKED', 'Đã chặn chuyển hướng từ endpoint loopback.', { retryableToCloud: false });
    }
    if (!resp.ok) {
      if (resp.status === 404) {
        throw makeLocalError('E_LOCAL_MODEL_MISSING', `Model "${cleanModel}" không tồn tại trên ${preset.label}.`, { retryableToCloud: true });
      }
      if (resp.status === 503) {
        throw makeLocalError('E_LOCAL_UNAVAILABLE', `${preset.label} đang bận hoặc chưa sẵn sàng (HTTP 503).`, { retryableToCloud: true });
      }
      throw makeLocalError('E_LOCAL_UNREACHABLE', formatLocalCompanionError({ code: 'E_LOCAL_UNREACHABLE' }, { preset, pageOrigin }), {
        retryableToCloud: false,
      });
    }
    const ctype = String(resp.headers?.get?.('content-type') || '').toLowerCase();
    if (ctype.includes('text/event-stream')) {
      if (!resp.body) {
        throw makeLocalError('E_STREAM_INCOMPLETE', 'Phản hồi SSE từ Local Companion không có dữ liệu.', { retryableToCloud: false });
      }
      const wrappedBody = typeof TransformStream === 'function' && typeof resp.body.pipeThrough === 'function'
        ? resp.body.pipeThrough(new TransformStream({
            transform(chunk, ctrl) {
              if (chunk && chunk.byteLength > 0) markStreamStarted();
              ctrl.enqueue(chunk);
            },
          }))
        : resp.body;
      const parsed = await parseOpenAiSseStream(wrappedBody, {
        signal: linked.signal,
        protocol: 'openai',
        maxOutputBytes,
        maxStreamBytes: maxOutputBytes * 2,
        onTextDelta: (delta) => {
          if (linked.signal.aborted) return;
          markStreamStarted();
          onTextDelta?.(delta);
        },
      });
      if (!parsed?.completed) {
        throw makeLocalError('E_STREAM_INCOMPLETE', 'Luồng SSE từ Local Companion bị ngắt trước khi hoàn tất.', {
          retryableToCloud: false,
          category: 'upstream_stream_error',
        });
      }
      const text = String(parsed.cleanText ?? parsed.rawText ?? '');
      if (!text.trim()) throw makeLocalError('E_EMPTY_RESPONSE', 'Local AI trả về nội dung rỗng.');
      return { ok: true, text, model: cleanModel, presetId: preset.id, kind: preset.kind, origin: preset.origin, cloudBacked, completed: true, executed: false };
    }
    // Bounded JSON fallback (non-stream OpenAI-compatible response)
    const raw = await readBoundedText(resp, maxOutputBytes);
    markStreamStarted();
    let json;
    try {
      json = JSON.parse(raw);
    } catch {
      throw makeLocalError('E_STREAM_INCOMPLETE', 'Phản hồi JSON từ Local Companion không hợp lệ.', { retryableToCloud: false });
    }
    const { text: content } = validateNonStreamJsonResponse(json);
    linked.signal.throwIfAborted();
    onTextDelta?.(content);
    return { ok: true, text: content, model: cleanModel, presetId: preset.id, kind: preset.kind, origin: preset.origin, cloudBacked, completed: true, executed: false };
  } catch (err) {
    const norm = classifyLoopbackFetchError(err, linked, preset, pageOrigin);
    if (streamStarted) {
      norm.retryableToCloud = false;
    }
    throw norm;
  } finally {
    linked.cleanup();
  }
}

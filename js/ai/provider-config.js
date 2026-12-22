/**
 * Shared AI provider configuration, validation, redaction, and routing guards.
 * Consumed directly by browser client (ai-copilot.js, agent-tool-bridge.js)
 * and Cloudflare Edge Worker (cloudflare/cloud-bff.js).
 */
import AI_PROVIDER_CATALOG from './ai-provider-catalog.json' with { type: 'json' };
import { MAX_API_KEY_LEN, MIN_API_KEY_LEN, redactSecrets } from './secret-stream-redactor.js';
import {
  resolveTrustedAiApiUrl,
  resolveTrustedRealtimeSessionUrl,
  executeAuthorizedAiFetch,
  classifyUpstreamHttpError,
  parseClientErrorMetadata,
} from './ai-request-policy.js';
import { buildAnthropicMessagesPayload } from './anthropic-adapter.js';
import { validateChatMessageImages } from './ai-image-policy.js';

export {
  AI_PROVIDER_CATALOG,
  MAX_API_KEY_LEN,
  MIN_API_KEY_LEN,
  redactSecrets,
  resolveTrustedAiApiUrl,
  resolveTrustedRealtimeSessionUrl,
  executeAuthorizedAiFetch,
  classifyUpstreamHttpError,
  parseClientErrorMetadata,
};

export const MAX_MANAGED_KEY_ATTEMPTS = 3;
export const MAX_MODEL_ID_LEN = 128;

export const SETTINGS_SECRET_FIELDS = Object.freeze([
  'geminiKey', 'openAiKey', 'anthropicKey', 'customKey', 'customEndpoint',
]);

export const LEGACY_STORAGE_KEYS = Object.freeze([
  'wbs_ai_byok_key', 'custom_key', 'gemini_api_key', 'copilot_gemini_key',
  'openai_api_key', 'copilot_openai_key', 'anthropic_api_key', 'copilot_anthropic_key', 'claude_api_key',
  'motapis_api_key', 'motapis_key', 'custom_api_key',
]);

const FORBIDDEN_HOST_RE = /^(?:localhost|127\.\d+\.\d+\.\d+|0\.0\.0\.0|::1|169\.254\.\d+\.\d+|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(?:1[6-9]|2\d|3[01])\.\d+\.\d+|.*\.internal|.*\.local|motapis\.com|.*\.motapis\.com)$/i;

export function parseKeyPool(...sources) {
  const seen = new Set();
  const out = [];
  for (const src of sources) {
    if (!src) continue;
    let items;
    if (Array.isArray(src)) {
      items = src;
    } else {
      const s = String(src).trim();
      if (!s) continue;
      if (s.startsWith('[')) {
        try {
          const parsed = JSON.parse(s);
          items = Array.isArray(parsed) ? parsed : [s];
        } catch (_) {
          items = s.split(/[\n,;]+/);
        }
      } else {
        items = s.split(/[\n,;]+/);
      }
    }
    for (const raw of items) {
      const k = String(raw || '').trim();
      if (!k || k.length < MIN_API_KEY_LEN || k.length > MAX_API_KEY_LEN || k.startsWith('sk-DIEN_') || k.startsWith('sk-YOUR_') || seen.has(k)) continue;
      seen.add(k);
      out.push(k);
    }
  }
  return out;
}

export function parseModelList(raw) {
  if (!raw) return [];
  const arr = Array.isArray(raw) ? raw : String(raw).split(/[\n,;]+/);
  const seen = new Set();
  const out = [];
  for (const item of arr) {
    const id = String(item || '').trim();
    if (!id || id.length > MAX_MODEL_ID_LEN || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

export function validateCustomEndpointUrl(raw) {
  const text = String(raw || '').trim();
  if (!text) return null;
  let parsed;
  try {
    parsed = new URL(text);
  } catch (_) {
    return null;
  }
  if (parsed.protocol !== 'https:' || !parsed.hostname) return null;
  if (parsed.username || parsed.password || parsed.search || parsed.hash) return null;
  if (FORBIDDEN_HOST_RE.test(parsed.hostname)) return null;
  const basePath = parsed.pathname.replace(/\/+$/, '');
  const chatPath = basePath.endsWith('/chat/completions') ? basePath : `${basePath}/chat/completions`;
  return `${parsed.origin}${chatPath}`;
}

export function resolveCustomRuntimeConfig(env = {}) {
  const endpoint = validateCustomEndpointUrl(env.CUSTOM_API_ENDPOINT);
  // Mandatory independent endpoint binding: never infer boundEndpoint from endpoint.
  const boundEndpoint = validateCustomEndpointUrl(env.CUSTOM_API_BOUND_ENDPOINT);
  const keys = (endpoint && boundEndpoint && endpoint === boundEndpoint)
    ? parseKeyPool(env.CUSTOM_API_KEYS, env.CUSTOM_API_KEY)
    : [];
  const allowedIds = endpoint ? parseModelList(env.CUSTOM_ALLOWED_MODELS) : [];
  const visionSet = new Set(endpoint ? parseModelList(env.CUSTOM_VISION_MODELS) : []);
  const explicitDefault = String(env.CUSTOM_MODEL || '').trim();
  const defaultModel = allowedIds.includes(explicitDefault) ? explicitDefault : (allowedIds[0] || '');
  const available = Boolean(endpoint && keys.length > 0 && allowedIds.length > 0);
  return {
    available,
    endpoint,
    keys,
    defaultModel: available ? defaultModel : '',
    models: available
      ? allowedIds.map((id) => ({ id, vision: visionSet.has(id), streaming: true, maxOutputTokens: 16384 }))
      : [],
    byokAllowed: false,
  };
}

export function messagesContainImage(messages) {
  if (!Array.isArray(messages)) return false;
  for (const msg of messages) {
    if (!msg || !Array.isArray(msg.content)) continue;
    for (const part of msg.content) {
      if (part && (part.type === 'image_url' || part.image_url)) return true;
    }
  }
  return false;
}

export function getProviderModels(provider, serverCustomModels = null) {
  const entry = AI_PROVIDER_CATALOG.providers[provider];
  if (!entry) return [];
  if (provider === 'custom') {
    return Array.isArray(serverCustomModels) ? serverCustomModels : [];
  }
  return entry.models || [];
}

export function modelSupportsVision(provider, modelId, serverCustomModels = null) {
  const models = getProviderModels(provider, serverCustomModels);
  const found = models.find((m) => m.id === modelId);
  return Boolean(found && found.vision === true);
}

export function realtimeModelSupportsVideo(modelId, serverCapabilities = null) {
  const cleanId = String(modelId || '').trim().replace(/^models\//, '');
  if (!cleanId) return false;
  const catModels = AI_PROVIDER_CATALOG.providers.gemini?.realtime?.models || [];
  const found = catModels.find((m) => m && m.id === cleanId);
  if (found?.supportsVideoInput !== true) return false;
  const live = serverCapabilities?.providers?.gemini?.realtime;
  if (live === undefined) return true; // Legacy config without a realtime catalog
  return live?.supported !== false && Array.isArray(live?.models)
    && live.models.some((m) => m?.id === cleanId && m.supportsVideoInput === true);
}

export function buildPublicProviderConfig(env = {}) {
  const custom = resolveCustomRuntimeConfig(env);
  const geminiKeys = parseKeyPool(env.GEMINI_API_KEYS, env.GEMINI_API_KEY);
  const openAiKeys = parseKeyPool(env.OPENAI_API_KEYS, env.OPENAI_API_KEY);
  const anthropicKeys = parseKeyPool(env.ANTHROPIC_API_KEYS, env.ANTHROPIC_API_KEY);

  const geminiEntry = AI_PROVIDER_CATALOG.providers.gemini;
  const openAiEntry = AI_PROVIDER_CATALOG.providers.openai;
  const anthropicEntry = AI_PROVIDER_CATALOG.providers.anthropic;
  const geminiDefault = geminiEntry.models.some((m) => m.id === env.GEMINI_MODEL)
    ? env.GEMINI_MODEL : geminiEntry.defaultModel;
  const openAiDefault = openAiEntry.models.some((m) => m.id === env.OPENAI_MODEL)
    ? env.OPENAI_MODEL : openAiEntry.defaultModel;
  const anthropicDefault = anthropicEntry.models.some((m) => m.id === env.ANTHROPIC_MODEL)
    ? env.ANTHROPIC_MODEL : anthropicEntry.defaultModel;

  const rawDefault = String(env.AI_PROVIDER || '').trim().toLowerCase();
  let defaultProvider = AI_PROVIDER_CATALOG.defaultProvider;
  if (rawDefault === 'openai' || rawDefault === 'gemini' || rawDefault === 'anthropic' || (rawDefault === 'custom' && custom.available)) {
    defaultProvider = rawDefault;
  } else if (!geminiKeys.length && openAiKeys.length) {
    defaultProvider = 'openai';
  } else if (!geminiKeys.length && !openAiKeys.length && anthropicKeys.length) {
    defaultProvider = 'anthropic';
  } else if (!geminiKeys.length && !openAiKeys.length && !anthropicKeys.length && custom.available) {
    defaultProvider = 'custom';
  }

  return {
    provider: defaultProvider,
    geminiModel: geminiDefault,
    openAiModel: openAiDefault,
    anthropicModel: anthropicDefault,
    customModel: custom.defaultModel,
    geminiConfigured: geminiKeys.length > 0,
    openAiConfigured: openAiKeys.length > 0,
    anthropicConfigured: anthropicKeys.length > 0,
    customConfigured: custom.available,
    providers: {
      gemini: {
        displayName: geminiEntry.displayName,
        available: true,
        byokAllowed: true,
        serverKeysAvailable: geminiKeys.length > 0,
        defaultModel: geminiDefault,
        models: geminiEntry.models,
        realtime: geminiEntry.realtime ? {
          supported: true,
          apiVersion: geminiEntry.realtime.apiVersion,
          defaultModel: geminiEntry.realtime.defaultModel,
          models: geminiEntry.realtime.models.map((m) => ({
            id: m.id,
            audioInputRateHz: m.audioInputRateHz,
            audioOutputRateHz: m.audioOutputRateHz,
            supportsVideoInput: Boolean(m.supportsVideoInput),
          })),
          voices: geminiEntry.realtime.voices,
          defaultVoice: geminiEntry.realtime.defaultVoice,
        } : { supported: false },
      },
      openai: {
        displayName: openAiEntry.displayName,
        available: true,
        byokAllowed: true,
        serverKeysAvailable: openAiKeys.length > 0,
        defaultModel: openAiDefault,
        models: openAiEntry.models,
      },
      custom: {
        displayName: AI_PROVIDER_CATALOG.providers.custom.displayName,
        available: custom.available,
        byokAllowed: false,
        serverKeysAvailable: custom.available,
        defaultModel: custom.defaultModel,
        models: custom.models,
      },
      anthropic: {
        displayName: anthropicEntry.displayName,
        available: anthropicEntry.available === true,
        byokAllowed: anthropicEntry.byokAllowed === true,
        serverKeysAvailable: anthropicKeys.length > 0,
        defaultModel: anthropicDefault,
        models: anthropicEntry.models,
      },
    },
  };
}

export function validateAiChatRequest({ body, byokHeaderPresent, byokHeaderRaw, env = {} }) {
  if (!body || typeof body !== 'object') {
    return { ok: false, status: 400, code: 'E_INVALID_ARG', message: 'Request body must be a JSON object.' };
  }
  if ('endpoint' in body) {
    return { ok: false, status: 400, code: 'E_ENDPOINT_OVERRIDE_FORBIDDEN', message: 'Không được ghi đè endpoint từ client.' };
  }

  const publicCfg = buildPublicProviderConfig(env);
  const rawProvider = body.provider === undefined || body.provider === null || body.provider === ''
    ? publicCfg.provider
    : body.provider;
  if (typeof rawProvider !== 'string') {
    return { ok: false, status: 400, code: 'E_INVALID_PROVIDER', message: 'Nguồn AI không hợp lệ.' };
  }
  const provider = rawProvider.trim().toLowerCase();
  if (!['gemini', 'openai', 'anthropic', 'custom'].includes(provider)) {
    return { ok: false, status: 400, code: 'E_INVALID_PROVIDER', message: 'Nguồn AI không hợp lệ.' };
  }
  if (provider === 'anthropic' && AI_PROVIDER_CATALOG.providers.anthropic?.available !== true) {
    return { ok: false, status: 400, code: 'E_INVALID_ARG', message: 'Nguồn AI không hợp lệ.' };
  }

  const customCfg = provider === 'custom' ? resolveCustomRuntimeConfig(env) : null;
  if (provider === 'custom' && !customCfg.available) {
    if (byokHeaderPresent || String(body.authMode || '').trim().toLowerCase() === 'byok') {
      return { ok: false, status: 400, code: 'E_BYOK_FORBIDDEN', message: 'Không cho phép dùng BYOK với nguồn Custom.' };
    }
    return { ok: false, status: 503, code: 'E_PROVIDER_UNCONFIGURED', message: 'Nguồn AI Custom chưa được quản trị viên cấu hình.' };
  }

  const byokKey = String(byokHeaderRaw || '').trim();
  if (byokHeaderPresent && !byokKey) {
    return { ok: false, status: 400, code: 'E_BYOK_KEY_MISSING', message: 'Header X-AI-Provider-Key không được để trống.' };
  }
  if (byokKey && (byokKey.length < MIN_API_KEY_LEN || byokKey.length > MAX_API_KEY_LEN)) {
    return { ok: false, status: 400, code: 'E_INVALID_BYOK_KEY', message: 'Độ dài BYOK API key không hợp lệ.' };
  }
  const rawAuthMode = body.authMode === undefined || body.authMode === null || body.authMode === ''
    ? (byokHeaderPresent ? 'byok' : 'managed')
    : body.authMode;
  if (typeof rawAuthMode !== 'string' || !['byok', 'managed'].includes(rawAuthMode.trim().toLowerCase())) {
    return { ok: false, status: 400, code: 'E_INVALID_AUTH_MODE', message: 'Chế độ xác thực AI không hợp lệ.' };
  }
  const authMode = rawAuthMode.trim().toLowerCase();
  if (authMode === 'byok' && provider === 'custom') {
    return { ok: false, status: 400, code: 'E_BYOK_FORBIDDEN', message: 'Không cho phép dùng BYOK với nguồn Custom.' };
  }
  if (authMode === 'byok' && !byokKey) {
    return { ok: false, status: 400, code: 'E_BYOK_KEY_MISSING', message: 'Thiếu BYOK API key cho lượt chạy BYOK.' };
  }
  if (authMode === 'managed' && byokHeaderPresent) {
    return { ok: false, status: 400, code: 'E_AUTH_MODE_CONFLICT', message: 'Lượt managed không được kèm header X-AI-Provider-Key.' };
  }

  const providerEntry = provider === 'custom' ? customCfg : AI_PROVIDER_CATALOG.providers[provider];
  const models = providerEntry.models || [];
  let modelId;
  if (body.model === undefined || body.model === null || body.model === '') {
    modelId = provider === 'gemini'
      ? publicCfg.geminiModel
      : (provider === 'openai'
          ? publicCfg.openAiModel
          : (provider === 'anthropic' ? publicCfg.anthropicModel : customCfg.defaultModel));
  } else if (typeof body.model !== 'string') {
    return { ok: false, status: 400, code: 'E_INVALID_MODEL', message: 'Tên model phải là chuỗi hợp lệ.' };
  } else {
    const trimmed = body.model.trim();
    if (!trimmed || trimmed.length > MAX_MODEL_ID_LEN) {
      return { ok: false, status: 400, code: 'E_INVALID_MODEL', message: 'Tên model không hợp lệ hoặc quá dài.' };
    }
    modelId = trimmed;
  }

  const modelSpec = models.find((m) => m.id === modelId);
  if (!modelSpec) {
    return { ok: false, status: 400, code: 'E_INVALID_MODEL', message: `Model "${modelId}" không thuộc danh mục hợp lệ của nguồn "${provider}".` };
  }

  if (messagesContainImage(body.messages) && !modelSpec.vision) {
    return { ok: false, status: 400, code: 'E_CAPABILITY_UNSUPPORTED', message: `Model "${modelId}" không hỗ trợ đầu vào hình ảnh.` };
  }
  if (provider !== 'anthropic' && Array.isArray(body.messages)) {
    const imgValidation = validateChatMessageImages(body.messages, { requireSignature: true });
    if (!imgValidation.ok) return imgValidation;
  }

  const maxTemp = provider === 'anthropic' ? 1 : 2;
  const temperature = typeof body.temperature === 'number' && Number.isFinite(body.temperature)
    ? Math.max(0, Math.min(maxTemp, body.temperature))
    : 0.35;
  const maxLimit = Math.min(16384, Number(modelSpec.maxOutputTokens) || 16384);
  const maxTokens = typeof body.max_tokens === 'number' && Number.isFinite(body.max_tokens)
    ? Math.max(256, Math.min(maxLimit, Math.round(body.max_tokens)))
    : Math.min(12288, maxLimit);

  let anthropicPayload = null;
  if (provider === 'anthropic' && Array.isArray(body.messages)) {
    const built = buildAnthropicMessagesPayload({
      model: modelId,
      messages: body.messages,
      temperature,
      maxTokens,
      stream: body.stream === true,
    });
    if (!built.ok) return built;
    anthropicPayload = built.payload;
  }

  const endpoint = provider === 'custom'
    ? customCfg.endpoint
    : (provider === 'anthropic'
        ? providerEntry.endpoint.replace(/\/+$/, '')
        : `${providerEntry.endpoint.replace(/\/+$/, '')}/chat/completions`);
  const managedKeys = provider === 'gemini'
    ? parseKeyPool(env.GEMINI_API_KEYS, env.GEMINI_API_KEY)
    : (provider === 'openai'
        ? parseKeyPool(env.OPENAI_API_KEYS, env.OPENAI_API_KEY)
        : (provider === 'anthropic'
            ? parseKeyPool(env.ANTHROPIC_API_KEYS, env.ANTHROPIC_API_KEY)
            : customCfg.keys));
  const keys = authMode === 'byok' ? [byokKey] : managedKeys.slice(0, MAX_MANAGED_KEY_ATTEMPTS);

  return {
    ok: true,
    provider,
    model: modelId,
    authMode,
    byokKey,
    endpoint,
    keys,
    temperature,
    maxTokens,
    vision: modelSpec.vision,
    anthropicPayload,
  };
}

export function getRealtimeModels(provider = 'gemini') {
  const p = String(provider || '').trim().toLowerCase();
  const rt = AI_PROVIDER_CATALOG.providers[p]?.realtime;
  return rt?.supported && Array.isArray(rt.models) ? rt.models : [];
}

export function validateRealtimeSessionRequest({ body, byokHeaderPresent, byokHeaderRaw }) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { ok: false, status: 400, code: 'E_INVALID_ARG', message: 'Request body must be a JSON object.' };
  }
  for (const forbidden of ['endpoint', 'wsUrl', 'wsBaseUrl', 'upstreamUrl', 'url', 'authTokensEndpoint']) {
    if (forbidden in body) {
      return { ok: false, status: 400, code: 'E_ENDPOINT_OVERRIDE_FORBIDDEN', message: 'Không được ghi đè endpoint từ client.' };
    }
  }
  const rawProvider = body.provider === undefined || body.provider === null || body.provider === ''
    ? 'gemini'
    : body.provider;
  if (typeof rawProvider !== 'string') {
    return { ok: false, status: 400, code: 'E_INVALID_PROVIDER', message: 'Nguồn AI không hợp lệ.' };
  }
  const provider = rawProvider.trim().toLowerCase();
  if (!['gemini', 'openai', 'anthropic', 'custom'].includes(provider)) {
    return { ok: false, status: 400, code: 'E_INVALID_PROVIDER', message: 'Nguồn AI không hợp lệ.' };
  }
  if (provider === 'custom' && (byokHeaderPresent || String(body.authMode || '').trim().toLowerCase() === 'byok')) {
    return { ok: false, status: 400, code: 'E_BYOK_FORBIDDEN', message: 'Không cho phép dùng BYOK với nguồn Custom.' };
  }
  const rt = AI_PROVIDER_CATALOG.providers[provider]?.realtime;
  if (provider !== 'gemini' || !rt?.supported) {
    return { ok: false, status: 400, code: 'E_PROVIDER_UNSUPPORTED', message: `Realtime Voice 4.8A chỉ hỗ trợ Google Gemini (không hỗ trợ "${provider}").` };
  }

  const rawAuthMode = body.authMode === undefined || body.authMode === null || body.authMode === ''
    ? 'byok'
    : body.authMode;
  if (typeof rawAuthMode !== 'string') {
    return { ok: false, status: 400, code: 'E_INVALID_AUTH_MODE', message: 'Chế độ xác thực Realtime không hợp lệ.' };
  }
  const authMode = rawAuthMode.trim().toLowerCase();
  if (authMode !== 'byok') {
    return { ok: false, status: 400, code: 'E_BYOK_REQUIRED', message: 'Realtime Voice 4.8A yêu cầu authMode="byok" và Gemini BYOK key.' };
  }
  const byokKey = String(byokHeaderRaw || '').trim();
  if (!byokHeaderPresent || !byokKey) {
    return { ok: false, status: 400, code: 'E_BYOK_KEY_MISSING', message: 'Thiếu header X-AI-Provider-Key cho Gemini Live BYOK.' };
  }
  if (byokKey.length < MIN_API_KEY_LEN || byokKey.length > MAX_API_KEY_LEN) {
    return { ok: false, status: 400, code: 'E_INVALID_BYOK_KEY', message: 'Độ dài BYOK API key không hợp lệ.' };
  }

  const models = Array.isArray(rt.models) ? rt.models : [];
  let modelId = rt.defaultModel;
  if (body.model !== undefined && body.model !== null && body.model !== '') {
    if (typeof body.model !== 'string') {
      return { ok: false, status: 400, code: 'E_INVALID_MODEL', message: 'Tên model Live phải là chuỗi hợp lệ.' };
    }
    const trimmed = body.model.trim();
    if (!trimmed || trimmed.length > MAX_MODEL_ID_LEN) {
      return { ok: false, status: 400, code: 'E_INVALID_MODEL', message: 'Tên model Live không hợp lệ hoặc quá dài.' };
    }
    modelId = trimmed;
  }
  const modelSpec = models.find((m) => m.id === modelId);
  if (!modelSpec) {
    return { ok: false, status: 400, code: 'E_INVALID_MODEL', message: `Model Live không nằm trong danh sách cho phép của Gemini.` };
  }

  const allowedVoices = Array.isArray(rt.voices) && rt.voices.length ? rt.voices : ['Kore'];
  const rawVoice = body.voice === undefined || body.voice === null || body.voice === '' ? (rt.defaultVoice || allowedVoices[0]) : String(body.voice).trim();
  if (Array.isArray(body.voice) || !allowedVoices.includes(rawVoice)) {
    return { ok: false, status: 400, code: 'E_INVALID_ARG', message: `Giọng nói không thuộc danh mục cho phép.` };
  }
  const rawLang = body.lang === undefined || body.lang === null || body.lang === '' ? 'vi-VN' : String(body.lang).trim();
  if (Array.isArray(body.lang) || !['vi-VN', 'en-US'].includes(rawLang)) {
    return { ok: false, status: 400, code: 'E_INVALID_ARG', message: 'Ngôn ngữ phải là vi-VN hoặc en-US.' };
  }

  return {
    ok: true,
    provider: 'gemini',
    model: modelId,
    apiVersion: rt.apiVersion || 'v1beta',
    authMode: 'byok',
    byokKey,
    authTokensEndpoint: rt.authTokensEndpoint,
    wsBaseUrl: rt.wsBaseUrl,
    voice: rawVoice,
    lang: rawLang,
    modelSpec,
  };
}

export function normalizeClientProvider(rawProvider, serverCapabilities = null) {
  const p = String(rawProvider || '').trim().toLowerCase();
  if (p === 'gemini' || p === 'openai' || p === 'anthropic') return p;
  if (p === 'custom' && serverCapabilities?.custom) return 'custom';
  return AI_PROVIDER_CATALOG.defaultProvider;
}

export function normalizeClientModel(provider, rawModel, serverCustomModels = null) {
  const models = getProviderModels(provider, serverCustomModels);
  const trimmed = typeof rawModel === 'string' ? rawModel.trim() : '';
  if (trimmed && models.some((m) => m.id === trimmed)) return trimmed;
  if (provider === 'custom') return models[0]?.id || '';
  return AI_PROVIDER_CATALOG.providers[provider]?.defaultModel || AI_PROVIDER_CATALOG.providers.gemini.defaultModel;
}

export function canManagedCrossProviderFailover({
  turnCtx,
  error,
  images = [],
  secondaryProvider,
  secondaryModel,
  serverCapabilities = null,
}) {
  if (!turnCtx || turnCtx.authMode !== 'managed') return false;
  if (turnCtx.allowAutoFailover !== true || turnCtx.failoverUsed === true) return false;
  if (turnCtx.streamStarted || turnCtx.toolDispatched) return false;
  if (!error || error.retryableSafe !== true || error.category !== 'upstream_transient' || error.refunded === false) return false;
  if (error.code && error.code !== 'E_PROVIDER_TRANSIENT') return false;
  if (!['openai', 'gemini'].includes(secondaryProvider) || secondaryProvider === turnCtx.provider) return false;
  if (!serverCapabilities?.[secondaryProvider]) return false;
  if (Array.isArray(images) && images.length > 0 && !modelSupportsVision(secondaryProvider, secondaryModel)) {
    return false;
  }
  return true;
}

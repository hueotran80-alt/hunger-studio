/**
 * Shared AI request destination allowlist, zero-microtask synchronous pre-fetch
 * auth/BYOK execution barrier, and strict structured-only error classification.
 * Consumed directly by js/ai/ai-copilot.js, js/ai/agent-tool-bridge.js,
 * js/ai/provider-config.js, and cloudflare/cloud-bff.js.
 */

const TRUSTED_AI_PATHS = new Set(['/api/ai/chat', '/api/cloud/ai/chat', '/api/ai/realtime/session']);
const TRUSTED_REALTIME_SESSION_PATH = '/api/ai/realtime/session';

export function resolveTrustedRealtimeSessionUrl({ location = null, trustedOrigins = null } = {}) {
  return resolveTrustedAiApiUrl({
    path: TRUSTED_REALTIME_SESSION_PATH,
    cloudClient: null,
    location,
    trustedOrigins,
  });
}

const TRANSIENT_429_CODES = new Set([
  'rate_limit_exceeded',
  'rate_limit',
  'too_many_requests',
  'tokens_per_minute',
  'requests_per_minute',
]);
const ALLOWED_429_WRAPPER_TYPES = new Set([
  'rate_limit_error',
  'requests',
  'tokens',
  ...TRANSIENT_429_CODES,
]);
const QUOTA_ERROR_CODES = new Set([
  'insufficient_quota',
  'quota_exceeded',
  'billing_hard_limit_reached',
  'account_quota_exceeded',
  'billing_not_active',
  'credit_balance_too_low',
]);
const AUTH_ERROR_CODES = new Set([
  'invalid_api_key',
  'authentication_error',
  'permission_error',
  'permission_denied',
  'unauthenticated',
  'unauthorized',
  'forbidden',
  'account_deactivated',
  'invalid_auth',
]);
const VALIDATION_ERROR_CODES = new Set([
  'invalid_request_error',
  'invalid_argument',
  'bad_request',
  'model_not_found',
  'context_length_exceeded',
  'content_policy_violation',
  'unsupported_parameter',
  'failed_precondition',
]);
const TRANSIENT_503_CODES = new Set([
  'service_unavailable',
  'overloaded',
  'overloaded_error',
  'unavailable',
  'capacity_exceeded',
  'engine_overloaded_error',
  'model_overloaded',
  'server_overloaded',
  'temporarily_unavailable',
]);
const ALLOWED_503_WRAPPER_TYPES = new Set([
  'server_error',
  'api_error',
  ...TRANSIENT_503_CODES,
]);

function isLoopbackHost(hostname) {
  return ['127.0.0.1', 'localhost', '[::1]'].includes(String(hostname || '').toLowerCase());
}

function parseAllowedOriginSet(location = null, trustedOrigins = null) {
  const allowed = new Set();
  let pageOrigin = '';
  if (location?.origin && location.origin !== 'null') {
    try {
      const u = new URL(location.origin);
      if (u.protocol === 'https:' || u.protocol === 'http:') {
        pageOrigin = u.origin;
        allowed.add(u.origin);
      }
    } catch (_) {}
  }
  const extra = Array.isArray(trustedOrigins)
    ? trustedOrigins
    : (Array.isArray(globalThis.__WBS_TRUSTED_AI_ORIGINS__) ? globalThis.__WBS_TRUSTED_AI_ORIGINS__ : []);
  for (const entry of extra) {
    try {
      const u = new URL(String(entry || '').trim());
      if (u.protocol === 'https:' || (u.protocol === 'http:' && isLoopbackHost(u.hostname))) {
        allowed.add(u.origin);
      }
    } catch (_) {}
  }
  return { allowed, pageOrigin };
}

export function resolveTrustedAiApiUrl({ path, cloudClient = null, location = null, trustedOrigins = null }) {
  if (!TRUSTED_AI_PATHS.has(path)) {
    throw Object.assign(new Error('Đích API AI không hợp lệ.'), { code: 'E_UNTRUSTED_DESTINATION', category: 'validation', retryableSafe: false });
  }
  const resolved = cloudClient?.absoluteUrl ? cloudClient.absoluteUrl(path) : path;
  const raw = String(resolved || '').trim();
  if (raw === path) return raw;
  let parsed;
  try {
    parsed = new URL(raw);
  } catch (_) {
    throw Object.assign(new Error('URL máy chủ AI không hợp lệ.'), { code: 'E_UNTRUSTED_DESTINATION', category: 'validation', retryableSafe: false });
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash || parsed.pathname !== path) {
    throw Object.assign(new Error('Đích máy chủ AI bị từ chối vì không đúng chính sách.'), { code: 'E_UNTRUSTED_DESTINATION', category: 'validation', retryableSafe: false });
  }
  const { allowed, pageOrigin } = parseAllowedOriginSet(location, trustedOrigins);
  const sameOrigin = Boolean(pageOrigin && parsed.origin === pageOrigin);
  if (!allowed.has(parsed.origin)) {
    throw Object.assign(new Error('Đích máy chủ AI chưa nằm trong danh sách origin được tin cậy.'), { code: 'E_UNTRUSTED_DESTINATION', category: 'validation', retryableSafe: false });
  }
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && (isLoopbackHost(parsed.hostname) || sameOrigin))) {
    throw Object.assign(new Error('Chỉ chấp nhận đích AI HTTPS tin cậy hoặc same-origin/loopback.'), { code: 'E_UNTRUSTED_DESTINATION', category: 'validation', retryableSafe: false });
  }
  return parsed.toString();
}

/**
 * Shared auth/BYOK fetch execution barrier used by BOTH Raw (ai-copilot.js)
 * and Bridged (agent-tool-bridge.js) transports.
 * Executes final synchronous verification (abort, origin/path, sessionVersion,
 * accountId, revocable BYOK key) AND invokes `fetch()` in the SAME synchronous
 * turn with ZERO microtask gap between validation and network dispatch.
 */
export async function executeAuthorizedAiFetch({
  turnPlan,
  copilot = null,
  cloudClient = null,
  location = null,
  signal = null,
  acceptHeader = '',
  body,
}) {
  const isTurnAborted = () => Boolean(
    signal?.aborted
    || (turnPlan?.turn ? !turnPlan.turn.isActive() : copilot?._userAborted)
  );
  if (isTurnAborted()) {
    throw Object.assign(new Error('Đã dừng yêu cầu AI theo thao tác của bạn.'), { code: 'E_ABORTED', category: 'aborted', retryableSafe: false });
  }
  const assertCloudRoute = () => {
    if (copilot?.isLocalOnlyMode?.() || turnPlan?.routeMode === 'local_only' || turnPlan?.routeScope === 'local') {
      throw Object.assign(
        new Error('Đang bật chế độ Local Only — đã chặn yêu cầu gửi tới Cloud của Studio.'),
        { code: 'E_LOCAL_ONLY_BLOCKED', category: 'policy', retryableSafe: false },
      );
    }
    if (turnPlan?.routeDecision?.fallbackFrom === 'local' && !copilot?.isHybridCloudAllowed?.()) {
      throw Object.assign(new Error('Quyền chuyển sang Cloud đã bị thu hồi.'), {
        code: 'E_LOCAL_CLOUD_FALLBACK_DISABLED', category: 'policy', retryableSafe: false,
      });
    }
  };
  assertCloudRoute();
  const useCloudRoute = Boolean(turnPlan.useCloudRoute);
  const apiPath = turnPlan.apiPath || (useCloudRoute ? '/api/cloud/ai/chat' : '/api/ai/chat');
  const preUrl = resolveTrustedAiApiUrl({
    path: apiPath,
    cloudClient: useCloudRoute ? cloudClient : null,
    location,
  });
  if (turnPlan.trustedUrl && preUrl !== turnPlan.trustedUrl) {
    throw Object.assign(new Error('Đích máy chủ AI đã thay đổi ngoài kế hoạch lượt hiện tại.'), { code: 'E_UNTRUSTED_DESTINATION', category: 'validation', retryableSafe: false });
  }
  if (useCloudRoute && typeof cloudClient?._ensureFresh === 'function') {
    await cloudClient._ensureFresh();
  }
  // === FINAL SYNCHRONOUS BARRIER + IMMEDIATE fetch() DISPATCH (ZERO MICROTASK GAP) ===
  assertCloudRoute();
  if (isTurnAborted()) {
    throw Object.assign(new Error('Đã dừng yêu cầu AI theo thao tác của bạn.'), { code: 'E_ABORTED', category: 'aborted', retryableSafe: false });
  }
  const postUrl = resolveTrustedAiApiUrl({
    path: apiPath,
    cloudClient: useCloudRoute ? cloudClient : null,
    location,
  });
  if (turnPlan.trustedUrl && postUrl !== turnPlan.trustedUrl) {
    throw Object.assign(new Error('Đích máy chủ AI đã thay đổi trong lúc xác thực phiên.'), { code: 'E_UNTRUSTED_DESTINATION', category: 'validation', retryableSafe: false });
  }
  const nowSignedIn = Boolean(cloudClient?.isSignedIn?.());
  const nowAccountId = (nowSignedIn && cloudClient?.session?.user?.id) ? String(cloudClient.session.user.id) : 'anon';
  const expectedAccountId = turnPlan.expectedAccountId || 'anon';
  const nowSessionVer = typeof cloudClient?.sessionVersion === 'number' ? cloudClient.sessionVersion : 0;
  const expectedSessionVer = typeof turnPlan.expectedSessionVersion === 'number' ? turnPlan.expectedSessionVersion : nowSessionVer;
  if (useCloudRoute) {
    if (
      !nowSignedIn
      || nowAccountId !== expectedAccountId
      || nowSessionVer !== expectedSessionVer
      || !cloudClient?.session?.accessToken
    ) {
      throw Object.assign(
        new Error('Phiên đăng nhập đã thay đổi hoặc hết hạn trong lúc chuẩn bị yêu cầu AI.'),
        { code: 'E_AUTH_SESSION_CHANGED', category: 'auth', retryableSafe: false },
      );
    }
  } else if (nowSignedIn || nowAccountId !== expectedAccountId || nowSessionVer !== expectedSessionVer) {
    throw Object.assign(
      new Error('Trạng thái đăng nhập đã thay đổi trong lúc chuẩn bị yêu cầu AI.'),
      { code: 'E_AUTH_SESSION_CHANGED', category: 'auth', retryableSafe: false },
    );
  }
  let byokKey = '';
  if (turnPlan.authMode === 'byok') {
    byokKey = turnPlan.credentialRef?.readKey?.() || '';
    if (!byokKey) {
      throw Object.assign(
        new Error('Khóa BYOK đã bị thu hồi hoặc phiên đăng nhập đã thay đổi.'),
        { code: 'E_BYOK_REVOKED', category: 'auth', retryableSafe: false },
      );
    }
  }
  const headers = { 'Content-Type': 'application/json' };
  if (acceptHeader) headers.Accept = acceptHeader;
  if (useCloudRoute && cloudClient?.session?.accessToken) {
    headers.Authorization = `Bearer ${cloudClient.session.accessToken}`;
  }
  if (turnPlan.authMode === 'byok' && byokKey) {
    headers['X-AI-Provider-Key'] = byokKey;
  }
  const fetchPromise = fetch(postUrl, {
    method: 'POST',
    redirect: 'manual',
    headers,
    body,
    signal: signal || undefined,
  });
  const resp = await fetchPromise;
  return { resp, url: postUrl, activeSecrets: byokKey ? [byokKey] : [] };
}

/**
 * Strict structured-only classifier for upstream HTTP errors (status >= 400).
 * Only marks retryableSafe/canRotateKey=true when structured provider JSON proves
 * pre-processing transient rejection (503 service_unavailable/overloaded or
 * 429 explicit non-quota rate_limit). Bare 503, 502 Bad Gateway, 500, 504,
 * plain-text 429, and quota errors ALL fail closed.
 */
export function classifyUpstreamHttpError(status, bodyText = '', provider = '') {
  let parsed = null;
  try { parsed = JSON.parse(String(bodyText || '')); } catch (_) {}
  const hasErrObj = Boolean(parsed && typeof parsed === 'object' && parsed.error && typeof parsed.error === 'object');
  const errObj = hasErrObj ? parsed.error : {};
  const errType = String(errObj.type || '').trim().toLowerCase();
  const errCode = String(errObj.code ?? '').trim().toLowerCase();
  const errStatus = String(errObj.status || '').trim().toLowerCase();
  const errMsg = String(errObj.message || '').toLowerCase();
  const rawLower = String(bodyText || '').toLowerCase();
  const fields = [errType, errCode, errStatus].filter(Boolean);
  const statusStr = String(status);
  const prov = String(provider || '').trim().toLowerCase();

  const isQuota = fields.some((f) => QUOTA_ERROR_CODES.has(f))
    || /insufficient_quota|quota|billing|credit|payment|plan limit/.test(errMsg || rawLower);
  const isAuth = fields.some((f) => AUTH_ERROR_CODES.has(f))
    || /invalid_api_key|invalid api key|unauthorized|forbidden|permission denied|unauthenticated/.test(errMsg);
  const isValidation = fields.some((f) => VALIDATION_ERROR_CODES.has(f));

  if (status === 401 || status === 403) {
    return { status, outStatus: status, code: 'E_PROVIDER_AUTH', category: 'auth', canRotateKey: false, retryableSafe: false };
  }
  if (status === 404) {
    return { status, outStatus: 404, code: 'E_PROVIDER', category: 'upstream_rejected', canRotateKey: false, retryableSafe: false };
  }
  if (status === 429) {
    if (isQuota) {
      return { status, outStatus: 429, code: 'E_PROVIDER_QUOTA', category: 'provider_quota', canRotateKey: false, retryableSafe: false };
    }
    if (isAuth) {
      return { status, outStatus: 429, code: 'E_PROVIDER_AUTH', category: 'auth', canRotateKey: false, retryableSafe: false };
    }
    if (isValidation) {
      return { status, outStatus: 429, code: 'E_UPSTREAM_UNCERTAIN', category: 'upstream_uncertain', canRotateKey: false, retryableSafe: false };
    }
    const noConflict429 = (!errCode || errCode === statusStr || TRANSIENT_429_CODES.has(errCode))
      && (!errType || ALLOWED_429_WRAPPER_TYPES.has(errType))
      && (!errStatus || errStatus === 'resource_exhausted' || TRANSIENT_429_CODES.has(errStatus));
    const isStructuredRateLimit = hasErrObj && noConflict429 && (
      TRANSIENT_429_CODES.has(errType)
      || TRANSIENT_429_CODES.has(errCode)
      || (prov === 'anthropic' && errType === 'rate_limit_error' && !errCode && !errStatus)
      || (errStatus === 'resource_exhausted' && /rate|rpm|tpm|limit|too many/.test(errMsg))
    );
    if (isStructuredRateLimit) {
      return { status, outStatus: 429, code: 'E_PROVIDER_TRANSIENT', category: 'upstream_transient', canRotateKey: true, retryableSafe: true };
    }
    return { status, outStatus: 429, code: 'E_UPSTREAM_UNCERTAIN', category: 'upstream_uncertain', canRotateKey: false, retryableSafe: false };
  }
  if (status === 503) {
    if (isQuota) {
      return { status, outStatus: 502, code: 'E_PROVIDER_QUOTA', category: 'provider_quota', canRotateKey: false, retryableSafe: false };
    }
    if (isAuth) {
      return { status, outStatus: 502, code: 'E_PROVIDER_AUTH', category: 'auth', canRotateKey: false, retryableSafe: false };
    }
    if (isValidation) {
      return { status, outStatus: 502, code: 'E_UPSTREAM_UNCERTAIN', category: 'upstream_uncertain', canRotateKey: false, retryableSafe: false };
    }
    const noConflict503 = (!errCode || errCode === statusStr || TRANSIENT_503_CODES.has(errCode))
      && (!errType || ALLOWED_503_WRAPPER_TYPES.has(errType))
      && (!errStatus || TRANSIENT_503_CODES.has(errStatus));
    const isStructured503 = hasErrObj && noConflict503 && (
      TRANSIENT_503_CODES.has(errCode)
      || TRANSIENT_503_CODES.has(errType)
      || TRANSIENT_503_CODES.has(errStatus)
    );
    if (isStructured503) {
      return { status, outStatus: 502, code: 'E_PROVIDER_TRANSIENT', category: 'upstream_transient', canRotateKey: true, retryableSafe: true };
    }
    return { status, outStatus: 502, code: 'E_UPSTREAM_UNCERTAIN', category: 'upstream_uncertain', canRotateKey: false, retryableSafe: false };
  }
  if (status === 529 && prov === 'anthropic') {
    if (isQuota) {
      return { status, outStatus: 502, code: 'E_PROVIDER_QUOTA', category: 'provider_quota', canRotateKey: false, retryableSafe: false };
    }
    if (isAuth) {
      return { status, outStatus: 502, code: 'E_PROVIDER_AUTH', category: 'auth', canRotateKey: false, retryableSafe: false };
    }
    if (isValidation) {
      return { status, outStatus: 502, code: 'E_UPSTREAM_UNCERTAIN', category: 'upstream_uncertain', canRotateKey: false, retryableSafe: false };
    }
    if (hasErrObj && errType === 'overloaded_error' && !errCode && !errStatus) {
      return { status, outStatus: 502, code: 'E_PROVIDER_TRANSIENT', category: 'upstream_transient', canRotateKey: true, retryableSafe: true };
    }
    return { status, outStatus: 502, code: 'E_UPSTREAM_UNCERTAIN', category: 'upstream_uncertain', canRotateKey: false, retryableSafe: false };
  }
  if (status >= 500) {
    return { status, outStatus: 502, code: 'E_UPSTREAM_UNCERTAIN', category: 'upstream_uncertain', canRotateKey: false, retryableSafe: false };
  }
  return { status, outStatus: status === 400 ? 400 : 502, code: 'E_PROVIDER', category: 'upstream_rejected', canRotateKey: false, retryableSafe: false };
}

/**
 * Fail-closed verification of error metadata received by the browser client from Local/Edge.
 * Never trusts status or message regex alone; rejects missing or contradictory metadata.
 */
export function parseClientErrorMetadata(httpStatus, errObj = {}) {
  const code = typeof errObj?.code === 'string' && errObj.code.trim() ? errObj.code.trim() : `HTTP_${httpStatus}`;
  const rawCategory = typeof errObj?.category === 'string' ? errObj.category : 'unknown';
  let category = rawCategory;
  if (httpStatus === 401 || httpStatus === 403) category = 'auth';
  else if (httpStatus === 400 && category === 'upstream_transient') category = 'validation';
  const refunded = errObj?.refunded;
  const consistentStatus = httpStatus === 429 || httpStatus === 502 || httpStatus === 503;
  const consistentCode = code === 'E_PROVIDER_TRANSIENT';
  const consistentRefund = refunded === undefined || refunded === true;
  const retryableSafe = errObj?.retryableSafe === true
    && category === 'upstream_transient'
    && consistentCode
    && consistentRefund
    && consistentStatus;
  if ((!consistentStatus || !consistentCode || !consistentRefund) && category === 'upstream_transient') {
    category = (code === 'E_PROVIDER_AUTH' || code === 'E_AUTH' || code === 'E_AUTH_REQUIRED')
      ? 'auth'
      : (code === 'E_PROVIDER_QUOTA' || code === 'E_CREDITS_EXHAUSTED' ? 'provider_quota' : 'upstream_rejected');
  }
  return {
    status: httpStatus,
    code,
    category,
    retryableSafe,
    refunded,
  };
}

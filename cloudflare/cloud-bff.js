/**
 * Hunger 3D Studio — Serverless Cloud BFF, Billing & AI Proxy for Cloudflare Workers
 *
 * Runs 100% on Cloudflare Workers + R2 (`HUNGER_ASSETS`) + Supabase Postgres/Auth
 * with zero separate Python/VPS server required.
 *
 * Required Cloudflare Worker Secrets (set via `cf` / `wrangler secret put`):
 *   - SUPABASE_SERVICE_KEY  (server-only; never exposed to browser)
 * Optional Secrets:
 *   - GEMINI_API_KEY, GEMINI_API_KEYS, OPENAI_API_KEY, OPENAI_API_KEYS, CUSTOM_API_KEYS
 *   - SEPAY_WEBHOOK_SECRET, SEPAY_API_KEY, LEMONSQUEEZY_API_KEY, LEMONSQUEEZY_SIGNING_SECRET
 */

import { getBridgeConnectedCount } from './mcp-endpoint.js';
import { TELEMETRY_RELEASE } from '../js/core/version.js';
import {
  buildPublicProviderConfig,
  classifyUpstreamHttpError,
  parseKeyPool,
  redactSecrets,
  validateAiChatRequest,
  validateRealtimeSessionRequest,
} from '../js/ai/provider-config.js';
import {
  buildAnthropicUpstreamHeaders,
  buildAnthropicMessagesPayload,
  normalizeAnthropicJsonResponse,
} from '../js/ai/anthropic-adapter.js';
import {
  createSecretRedactingStream,
  redactJsonText,
  redactJsonValue,
} from '../js/ai/secret-stream-redactor.js';

const COMMUNITY_CATEGORIES = Object.freeze([
  'environments', 'vegetation', 'materials', 'architecture', 'characters', 'props', 'scenes',
  'vehicles', 'nature', 'furniture', 'scifi', 'other',
]);
const AI_RATE_BUCKETS = new Map();

async function checkEdgeRateLimit(request, env, scope = 'ai', user = null, overrideLimit = null) {
  const limit = overrideLimit !== null
    ? Math.max(1, Number(overrideLimit) || 10)
    : Math.max(1, parseIntEnv(env?.AI_RATE_LIMIT_PER_MIN, 30));
  const windowMs = 60_000;
  const ip = request.headers.get('cf-connecting-ip')
    || (request.headers.get('x-forwarded-for') || '').split(',')[0].trim()
    || 'anon';
  const key = `${scope}:${user?.id || ip}`;

  // Prefer globally consistent Durable Object rate limiting when BRIDGE_HUB is bound.
  const hub = env?.BRIDGE_HUB;
  if (hub) {
    try {
      const stub = typeof hub.getByName === 'function'
        ? hub.getByName('__ratelimit__')
        : (typeof hub.idFromName === 'function' ? hub.get(hub.idFromName('__ratelimit__')) : null);
      if (stub) {
        const resp = await stub.fetch(new Request('https://bridge.internal/rate-limit', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ key, limit, windowMs }),
        }));
        if (resp.ok) {
          const data = await resp.json().catch(() => null);
          if (data && typeof data.allowed === 'boolean') {
            if (!data.allowed) {
              const retryAfterSec = Math.max(1, Number(data.retryAfterSec) || 60);
              throw new CloudError(
                'E_RATE_LIMIT',
                `Bạn đã vượt giới hạn ${limit} lượt/phút. Vui lòng thử lại sau ${retryAfterSec} giây.`,
                429,
                `Retry-After: ${retryAfterSec}s`,
                { category: 'app_rate_limit', retryableSafe: false },
              );
            }
            return;
          }
        }
      }
    } catch (e) {
      if (e instanceof CloudError) throw e;
      // Fall back to per-isolate bucket if DO mock doesn't support /rate-limit
    }
  }

  const now = Date.now();
  let bucket = AI_RATE_BUCKETS.get(key);
  if (!bucket || now - bucket.windowStart >= windowMs) {
    bucket = { windowStart: now, count: 0 };
  }
  bucket.count += 1;
  AI_RATE_BUCKETS.set(key, bucket);
  if (AI_RATE_BUCKETS.size > 4000) {
    for (const [k, b] of AI_RATE_BUCKETS) {
      if (now - b.windowStart >= windowMs) AI_RATE_BUCKETS.delete(k);
    }
  }
  if (bucket.count > limit) {
    const retryAfterSec = Math.max(1, Math.ceil((windowMs - (now - bucket.windowStart)) / 1000));
    throw new CloudError(
      'E_RATE_LIMIT',
      `Bạn đã vượt giới hạn ${limit} lượt/phút. Vui lòng thử lại sau ${retryAfterSec} giây.`,
      429,
      `Retry-After: ${retryAfterSec}s`,
      { category: 'app_rate_limit', retryableSafe: false },
    );
  }
}
const DEFAULT_PLANS = Object.freeze([
  { id: 'starter', label: 'Starter', credits: 300, priceVnd: 69000 },
  { id: 'pro', label: 'Pro', credits: 1200, priceVnd: 199000 },
  { id: 'studio', label: 'Studio', credits: 4000, priceVnd: 499000 },
]);
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const ROUTE_PROJECT = /^\/api\/cloud\/projects\/([A-Za-z0-9_-]{8,64})(\/delete)?$/;
const ROUTE_ASSET = /^\/api\/cloud\/assets\/([A-Za-z0-9_-]{8,64})(\/delete|\/download)?$/;
const ROUTE_PUBLIC_ASSET = /^\/api\/cloud\/public\/assets\/([A-Za-z0-9_-]{8,64})$/;
const ROUTE_PUBLIC_THUMB = /^\/api\/cloud\/public\/thumbs\/([A-Za-z0-9_-]{8,64})$/;
const ROUTE_PAYMENT = /^\/api\/cloud\/payments\/(WBS[A-Z0-9]{8})$/;
const SEPAY_CODE_RE = /(WBS[A-Z0-9]{8})/i;
const SAFE_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
const SAFE_BANK_RE = /^[A-Za-z0-9_-]{1,40}$/;
const SAFE_ACCOUNT_RE = /^[A-Za-z0-9]{4,40}$/;

class CloudError extends Error {
  constructor(code, message, status = 400, hint = '', meta = null) {
    super(message);
    this.code = code;
    this.status = status;
    this.hint = hint;
    this.meta = meta;
  }
  toResponse() {
    return jsonResponse(
      { success: false, error: { code: this.code, message: this.message, hint: this.hint, ...(this.meta || {}) } },
      this.status,
      { 'Cache-Control': 'no-store' },
    );
  }
}

function jsonResponse(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'X-Content-Type-Options': 'nosniff',
      ...extraHeaders,
    },
  });
}

function parseIntEnv(val, fallback) {
  if (val === undefined || val === null || val === '') return fallback;
  const n = Number.parseInt(String(val), 10);
  return Number.isFinite(n) ? n : fallback;
}

// Amounts are positive int4s in the provider's original units. Never convert FX here.
function validAmount(value) {
  return Number.isInteger(value) && value > 0 && value <= 2147483647;
}

function providerId(value) {
  return typeof value === 'string' ? value.trim() : Number.isSafeInteger(value) && value > 0 ? String(value) : '';
}

function lemonOffers(env) {
  const offers = new Map();
  const currency = String(env.LEMONSQUEEZY_CURRENCY || '').trim().toUpperCase();
  if (!/^[A-Z]{3}$/.test(currency)) return offers;
  for (const plan of DEFAULT_PLANS) {
    const key = plan.id.toUpperCase();
    const variant = providerId(env[`LEMONSQUEEZY_VARIANT_${key}`]);
    if (!variant) continue;
    const raw = String(env[`LEMONSQUEEZY_MIN_${key}`] || '').trim();
    const minimum = currency === 'VND' ? plan.priceVnd : (/^[1-9][0-9]*$/.test(raw) ? Number(raw) : 0);
    if (validAmount(minimum)) offers.set(plan.id, { currency, minimum_amount: minimum, variant_id: variant });
  }
  return offers;
}

function getConfig(env = {}) {
  const supabaseUrl = String(env.SUPABASE_URL || '').trim().replace(/\/+$/, '');
  const supabaseAnonKey = String(env.SUPABASE_ANON_KEY || '').trim();
  const supabaseServiceKey = String(env.SUPABASE_SERVICE_KEY || '').trim();
  const costs = {
    save_project: Math.max(0, parseIntEnv(env.COST_SAVE_PROJECT, 0)),
    upload_asset: Math.max(0, parseIntEnv(env.COST_UPLOAD_ASSET, 0)),
    ai_chat: Math.max(0, parseIntEnv(env.COST_AI_CHAT, 0)),
  };
  const sepayBank = String(env.SEPAY_BANK || '').trim();
  const sepayAccount = String(env.SEPAY_ACCOUNT || '').trim();
  const sepayHolder = String(env.SEPAY_HOLDER || '').trim();
  const sepayWebhookSecret = String(env.SEPAY_WEBHOOK_SECRET || '').trim();
  const sepayApiKey = String(env.SEPAY_API_KEY || '').trim();
  const lemonApiKey = String(env.LEMONSQUEEZY_API_KEY || '').trim();
  const lemonStoreId = String(env.LEMONSQUEEZY_STORE_ID || '').trim();
  const lemonSigningSecret = String(env.LEMONSQUEEZY_SIGNING_SECRET || '').trim();
  const offers = lemonOffers(env);
  const sepayReady = Boolean(
    SAFE_BANK_RE.test(sepayBank) && SAFE_ACCOUNT_RE.test(sepayAccount) && (sepayWebhookSecret || sepayApiKey),
  );
  const lemonReady = Boolean(
    lemonApiKey && lemonStoreId && lemonSigningSecret && offers.size > 0,
  );
  return {
    enabled: Boolean(supabaseUrl && supabaseAnonKey && supabaseServiceKey),
    supabaseUrl,
    supabaseAnonKey,
    supabaseServiceKey,
    assetBucket: String(env.SUPABASE_ASSET_BUCKET || 'shared-models').trim(),
    freeCredits: Math.max(0, parseIntEnv(env.FREE_CREDITS, 100)),
    maxProjectBytes: parseIntEnv(env.MAX_PROJECT_BYTES, 16 * 1024 * 1024),
    maxAssetBytes: parseIntEnv(env.MAX_ASSET_BYTES, 50 * 1024 * 1024),
    maxProjects: parseIntEnv(env.MAX_PROJECTS, 100),
    maxAssets: parseIntEnv(env.MAX_ASSETS, 500),
    maxTotalBytes: parseIntEnv(env.MAX_TOTAL_BYTES, 512 * 1024 * 1024),
    paymentTtlSeconds: parseIntEnv(env.PAYMENT_TTL_SECONDS, 1800),
    sessionTtlSeconds: parseIntEnv(env.SESSION_TTL_SECONDS, 7 * 24 * 3600),
    allowTestBilling: String(env.ALLOW_TEST_BILLING || '').toLowerCase() === 'true',
    costs,
    plans: DEFAULT_PLANS,
    sepay: { bank: sepayBank, account: sepayAccount, holder: sepayHolder, webhookSecret: sepayWebhookSecret, apiKey: sepayApiKey, qrTemplate: String(env.SEPAY_QR_TEMPLATE || 'compact2').trim(), ready: sepayReady },
    lemon: { apiKey: lemonApiKey, storeId: lemonStoreId, signingSecret: lemonSigningSecret, offers, ready: lemonReady },
  };
}

function getCookie(request, name) {
  const raw = request.headers.get('cookie') || '';
  for (const part of raw.split(';')) {
    const idx = part.indexOf('=');
    if (idx < 0) continue;
    const k = part.slice(0, idx).trim();
    if (k === name) return decodeURIComponent(part.slice(idx + 1).trim());
  }
  return '';
}

function isSecureRequest(request, url) {
  return url.protocol === 'https:' || (request.headers.get('x-forwarded-proto') || '').toLowerCase() === 'https';
}

function buildSessionCookie(token, maxAge, secure) {
  const parts = [`wbs_session=${encodeURIComponent(token)}`, `Max-Age=${maxAge}`, 'Path=/api/cloud', 'HttpOnly', 'SameSite=Lax'];
  if (secure) parts.push('Secure');
  return parts.join('; ');
}

function sameOriginCsrfOk(request, url) {
  const fetchSite = (request.headers.get('sec-fetch-site') || '').toLowerCase();
  if (fetchSite === 'same-origin' || fetchSite === 'none') return true;
  if (request.headers.get('x-requested-with')) return true;
  const origin = request.headers.get('origin') || '';
  if (origin) {
    try {
      return new URL(origin).host.toLowerCase() === url.host.toLowerCase();
    } catch {
      return false;
    }
  }
  return false;
}

function base64ToBytes(b64) {
  const clean = String(b64 || '').includes(',') ? String(b64).split(',', 2)[1] : String(b64 || '');
  const trimmed = clean.replace(/\s+/g, '');
  if (!trimmed || trimmed.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(trimmed)) {
    throw new CloudError('E_INVALID_ARG', 'Dữ liệu base64 không hợp lệ.', 400);
  }
  const binary = atob(trimmed);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) out[i] = binary.charCodeAt(i);
  return out;
}

function validateGlbBytes(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength < 20) {
    throw new CloudError('E_UNSUPPORTED', 'Tệp GLB không hợp lệ.', 415);
  }
  if (bytes[0] !== 0x67 || bytes[1] !== 0x6c || bytes[2] !== 0x54 || bytes[3] !== 0x46) {
    throw new CloudError('E_UNSUPPORTED', 'Tệp không phải định dạng GLB (glTF binary).', 415);
  }
  return bytes;
}

function validatePngBytes(bytes) {
  const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (!(bytes instanceof Uint8Array) || bytes.byteLength < 24 || bytes.byteLength > 2 * 1024 * 1024) {
    throw new CloudError('E_INVALID_ARG', 'Ảnh thumbnail PNG không hợp lệ (tối đa 2 MB).', 400);
  }
  for (let i = 0; i < sig.length; i += 1) {
    if (bytes[i] !== sig[i]) throw new CloudError('E_INVALID_ARG', 'Thumbnail phải là ảnh PNG.', 400);
  }
  return bytes;
}

function safeName(raw, fallback = 'Untitled') {
  const clean = String(raw || '').replace(/[\x00-\x1f<>:"/\\|?*]+/g, ' ').trim().slice(0, 120);
  return clean || fallback;
}

function validateCategory(raw) {
  const c = String(raw || 'props').trim().toLowerCase();
  return COMMUNITY_CATEGORIES.includes(c) ? c : 'props';
}

function validateTags(raw) {
  if (!Array.isArray(raw)) return [];
  return [...new Set(raw.map((t) => String(t || '').trim().toLowerCase().slice(0, 24)).filter(Boolean))].slice(0, 10);
}

function authorDisplayName(email) {
  const local = String(email || '').split('@')[0] || 'Creator';
  return safeName(local, 'Creator').slice(0, 40);
}

function generatePaymentCode() {
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  let out = 'WBS';
  for (let i = 0; i < 8; i += 1) out += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length];
  return out;
}

function timingSafeEqualStr(a, b) {
  const sa = String(a || '');
  const sb = String(b || '');
  const enc = new TextEncoder();
  const ba = enc.encode(sa);
  const bb = enc.encode(sb);
  const maxLen = Math.max(ba.length, bb.length);
  let diff = ba.length ^ bb.length;
  for (let i = 0; i < maxLen; i += 1) {
    diff |= (ba[i] || 0) ^ (bb[i] || 0);
  }
  return diff === 0;
}

async function hmacSha256Hex(secret, rawBytes) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    enc.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, rawBytes));
  return Array.from(sig, (b) => b.toString(16).padStart(2, '0')).join('');
}

async function sbFetch(cfg, method, path, { body, token, apiKey, prefer } = {}) {
  const headers = {
    apikey: apiKey || cfg.supabaseServiceKey,
    Authorization: `Bearer ${token || cfg.supabaseServiceKey}`,
    Accept: 'application/json',
  };
  if (prefer) headers.Prefer = prefer;
  const init = { method, headers };
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  const resp = await fetch(`${cfg.supabaseUrl}${path}`, init);
  const text = await resp.text();
  let parsed = null;
  if (text) {
    try { parsed = JSON.parse(text); } catch { parsed = text; }
  }
  if (!resp.ok) {
    const detail = (parsed && typeof parsed === 'object')
      ? (parsed.message || parsed.error_description || parsed.error || '')
      : String(parsed || '').slice(0, 200);
    if (String(detail).includes('insufficient_credits')) {
      throw new CloudError('E_INSUFFICIENT_CREDITS', 'Không đủ credit.', 402);
    }
    if (String(detail).includes('quota_max_assets')) {
      throw new CloudError('E_QUOTA', 'Đã đạt số tệp tối đa.', 413);
    }
    if (String(detail).includes('quota_max_bytes')) {
      throw new CloudError('E_QUOTA', 'Vượt hạn mức dung lượng Cloud.', 413);
    }
    if (String(detail).includes('payment_not_found')) {
      throw new CloudError('E_NOT_FOUND', 'Không tìm thấy giao dịch.', 404);
    }
    if (String(detail).includes('payment_provider_mismatch')) {
      throw new CloudError('E_INVALID_ARG', 'Provider không khớp giao dịch.', 400);
    }
    if (resp.status === 401 || resp.status === 403) {
      throw new CloudError('E_AUTH_INVALID', `Supabase HTTP ${resp.status}: ${String(detail).slice(0, 160)}`, 401);
    }
    if (resp.status === 404) {
      if (path.startsWith('/auth/v1/admin/users/') && (parsed?.error_code || parsed?.code) === 'user_not_found') {
        throw new CloudError('E_AUTH_USER_MISSING', 'Tài khoản đã bị xoá.', 404);
      }
      throw new CloudError('E_NOT_FOUND', 'Không tìm thấy tài nguyên.', 404);
    }
    if (resp.status === 409 && path === '/rest/v1/cloud_projects') throw new CloudError('E_CONFLICT', 'Project already exists.', 409);
    throw new CloudError('E_PROVIDER', `Supabase HTTP ${resp.status}: ${String(detail).slice(0, 180)}`, 502);
  }
  // Normalize a completed 204, but never treat JSON null or an accepted 202 as completion.
  if (method === 'DELETE' && path.startsWith('/auth/v1/admin/users/')) {
    if (resp.status === 204) return {};
    if (resp.status !== 200) throw new Error('Auth deletion not completed');
  }
  return parsed;
}

async function sbRpc(cfg, name, args) {
  const res = await sbFetch(cfg, 'POST', `/rest/v1/rpc/${encodeURIComponent(name)}`, { body: args });
  return Array.isArray(res) && res.length === 1 ? res[0] : res;
}

async function sbStorageUpload(cfg, storagePath, bytes, contentType) {
  const encodedPath = storagePath.split('/').map(encodeURIComponent).join('/');
  const resp = await fetch(`${cfg.supabaseUrl}/storage/v1/object/${encodeURIComponent(cfg.assetBucket)}/${encodedPath}`, {
    method: 'POST',
    headers: {
      apikey: cfg.supabaseServiceKey,
      Authorization: `Bearer ${cfg.supabaseServiceKey}`,
      'Content-Type': contentType,
      'x-upsert': 'true',
    },
    body: bytes,
  });
  if (!resp.ok) {
    const txt = await resp.text().catch(() => '');
    throw new CloudError('E_PROVIDER', `Supabase Storage upload HTTP ${resp.status}: ${txt.slice(0, 160)}`, 502);
  }
}

async function sbStorageDelete(cfg, paths, strict = false) {
  const prefixes = paths.filter(Boolean);
  if (!prefixes.length) return;
  try {
    await sbFetch(cfg, 'DELETE', `/storage/v1/object/${encodeURIComponent(cfg.assetBucket)}`, { body: { prefixes } });
  } catch (err) {
    if (strict) throw err; // Only upload rollback and individual asset removal are best-effort.
  }
}

async function clearDeletedAssets(cfg, env, userId, queue) {
  const rows = await sbFetch(cfg, 'GET', queue + '&select=paths');
  if (!Array.isArray(rows)) throw new Error('Missing cleanup manifest');
  if (!rows.length) return;
  const paths = rows[0].paths;
  const r2 = [], storage = [];
  if (!Array.isArray(paths)) throw new Error('Invalid cleanup manifest');
  // Old Supabase uploads and newer R2 uploads can coexist on the same account.
  for (const key of paths) {
    if (key.startsWith(`user_uploads/${userId}/`)) r2.push(key);
    else if (key.startsWith(userId + '/')) storage.push(key);
    else throw new Error('Invalid owner');
  }
  for (let i = 0; i < r2.length; i += 1000) await env.HUNGER_ASSETS.delete(r2.slice(i, i + 1000));
  for (let i = 0; i < storage.length; i += 500) await sbStorageDelete(cfg, storage.slice(i, i + 500), true);
  await sbFetch(cfg, 'DELETE', queue, { prefer: 'return=minimal' });
}

async function deleteAccount(request, cfg, env, identity, secure) {
  const { data } = await readJsonBody(request, 16 * 1024);
  const email = String(data.email || '').trim().toLowerCase();
  if (data.confirm !== 'DELETE' && (!email || email !== identity.email.toLowerCase())) {
    throw new CloudError('E_INVALID_ARG', 'Cần xác nhận xoá tài khoản (confirm="DELETE" hoặc nhập đúng email).', 400);
  }
  const id = encodeURIComponent(identity.id);
  const profile = `/rest/v1/cloud_users?id=eq.${id}`;
  const queue = `/rest/v1/cloud_storage_cleanup?user_id=eq.${id}`;
  try {
    // Refuse to delete Auth on an un-migrated database.
    const check = await sbFetch(cfg, 'GET', queue + '&select=paths&limit=0');
    if (!Array.isArray(check)) throw new Error('Missing cleanup table');
  } catch {
    throw new CloudError('E_PROVIDER', 'Chức năng xoá tài khoản chưa sẵn sàng.', 503);
  }

  let missing = false;
  try {
    const removed = await sbFetch(cfg, 'DELETE', `/auth/v1/admin/users/${id}`);
    // GoTrue returns an empty JSON object on a successful hard delete.
    if (!removed || typeof removed !== 'object' || Array.isArray(removed) || removed.error || removed.error_code
      || (Object.keys(removed).length && removed.id !== identity.id)) throw new Error('Unexpected Auth response');
  } catch (err) {
    if (err.code !== 'E_AUTH_USER_MISSING') {
      throw new CloudError('E_AUTH_DELETE', 'Không xác nhận được việc xoá tài khoản đăng nhập.', 502);
    }
    missing = true;
  }
  const headers = { 'Set-Cookie': buildSessionCookie('', 0, secure), 'Cache-Control': 'no-store' };
  try {
    // Auth deletion cascades the profile and records storage paths in one DB transaction.
    // A missing Auth user can have an orphaned profile from before the migration.
    if (missing) await sbFetch(cfg, 'DELETE', profile, { prefer: 'return=minimal' });
    const remaining = await sbFetch(cfg, 'GET', profile + '&select=id&limit=1');
    if (!Array.isArray(remaining) || remaining.length) throw new Error('Profile still exists');
    await clearDeletedAssets(cfg, env, identity.id, queue);
  } catch {
    return jsonResponse({ success: false, error: {
      code: 'E_CLEANUP_PENDING', message: 'Tài khoản đăng nhập đã xoá. Việc dọn dữ liệu Cloud chưa hoàn tất.',
    } }, 502, headers);
  }
  return jsonResponse({ success: true, deleted: true }, 200, headers);
}

async function sbSignedUrl(cfg, storagePath, expiresIn = 300) {
  const ttl = Math.max(60, Math.min(3600, Math.round(expiresIn)));
  const encodedPath = storagePath.split('/').map(encodeURIComponent).join('/');
  const res = await sbFetch(cfg, 'POST', `/storage/v1/object/sign/${encodeURIComponent(cfg.assetBucket)}/${encodedPath}`, {
    body: { expiresIn: ttl },
  });
  let signedPath = res?.signedURL || '';
  if (signedPath.startsWith('/object/')) signedPath = `/storage/v1${signedPath}`;
  if (!signedPath.startsWith('/storage/v1/object/sign/')) {
    throw new CloudError('E_PROVIDER', 'Supabase trả signed URL không hợp lệ.', 502);
  }
  return `${cfg.supabaseUrl}${signedPath}`;
}

async function verifySupabaseToken(cfg, token) {
  if (!token) throw new CloudError('E_AUTH_REQUIRED', 'Cần đăng nhập Cloud.', 401);
  const user = await sbFetch(cfg, 'GET', '/auth/v1/user', { token, apiKey: cfg.supabaseAnonKey });
  if (!user || !user.id) throw new CloudError('E_AUTH_INVALID', 'Phiên đăng nhập không hợp lệ.', 401);
  return { id: String(user.id), email: String(user.email || '') };
}

async function authenticateRequest(request, url, cfg) {
  const authHeader = request.headers.get('authorization') || '';
  if (authHeader.toLowerCase().startsWith('bearer ')) {
    const token = authHeader.slice(7).trim();
    return verifySupabaseToken(cfg, token);
  }
  const cookieToken = getCookie(request, 'wbs_session');
  if (cookieToken) {
    const method = request.method.toUpperCase();
    if (method !== 'GET' && method !== 'HEAD' && !sameOriginCsrfOk(request, url)) {
      throw new CloudError('E_FORBIDDEN', 'CSRF verification failed for cookie session.', 403);
    }
    return verifySupabaseToken(cfg, cookieToken);
  }
  throw new CloudError('E_AUTH_REQUIRED', 'Cần đăng nhập Cloud.', 401);
}

async function ensureUser(cfg, identity) {
  const now = new Date().toISOString();
  await sbFetch(cfg, 'POST', '/rest/v1/cloud_users?on_conflict=id', {
    body: { id: identity.id, email: identity.email, created_at: now },
    prefer: 'resolution=merge-duplicates,return=minimal',
  });
  if (cfg.freeCredits > 0) {
    await sbRpc(cfg, 'cloud_grant_free', { p_user_id: identity.id, p_amount: cfg.freeCredits });
  }
  const rows = await sbFetch(cfg, 'GET', `/rest/v1/cloud_users?id=eq.${encodeURIComponent(identity.id)}&select=id,email,created_at&limit=1`);
  const row = Array.isArray(rows) && rows[0] ? rows[0] : { id: identity.id, email: identity.email, created_at: now };
  const credits = Number(await sbRpc(cfg, 'cloud_balance', { p_user_id: identity.id })) || 0;
  return { id: row.id, email: row.email || identity.email, createdAt: row.created_at, credits };
}

function mapAssetRow(row, viewerUserId = null, includePrivateUrl = false) {
  const isPublic = Boolean(row.public);
  const isOwner = Boolean(viewerUserId && row.user_id === viewerUserId);
  const thumbPath = row.thumb_path || '';
  let url = isPublic ? `/api/cloud/public/assets/${row.id}` : null;
  let thumbUrl = isPublic && thumbPath ? `/api/cloud/public/thumbs/${row.id}` : null;
  if (!isPublic && isOwner && includePrivateUrl) {
    url = `/api/cloud/assets/${row.id}/download`;
  }
  return {
    id: row.id,
    name: row.name || '',
    title: row.title || String(row.name || 'model').replace(/\.[^.]+$/, ''),
    category: row.category || 'props',
    tags: Array.isArray(row.tags) ? row.tags : [],
    description: row.description || '',
    authorName: row.author_name || 'Creator',
    contentType: row.content_type || 'model/gltf-binary',
    sizeBytes: Number(row.size_bytes) || 0,
    public: isPublic,
    createdAt: row.created_at,
    url,
    thumbUrl,
    isOwner,
  };
}

function isTimestampExpired(raw) {
  if (!raw) return false;
  const ms = Date.parse(String(raw));
  return Number.isFinite(ms) && ms < Date.now();
}

function mapPaymentRow(row) {
  const rawStatus = row.status || '';
  const effectiveStatus = rawStatus === 'pending' && isTimestampExpired(row.expires_at)
    ? 'expired'
    : rawStatus;
  return {
    id: row.id,
    code: row.code || '',
    provider: row.provider || '',
    planId: row.plan_id || '',
    amountVnd: Number(row.amount_vnd) || 0,
    credits: Number(row.credits) || 0,
    status: effectiveStatus,
    createdAt: row.created_at,
    expiresAt: row.expires_at || null,
    paidAt: row.paid_at || null,
  };
}

async function readJsonBody(request, maxBytes) {
  const contentLen = Number(request.headers.get('content-length') || 0);
  if (contentLen > maxBytes) throw new CloudError('E_TOO_LARGE', 'Request body vượt giới hạn dung lượng.', 413);
  const buf = new Uint8Array(await request.arrayBuffer());
  if (buf.byteLength > maxBytes) throw new CloudError('E_TOO_LARGE', 'Request body vượt giới hạn dung lượng.', 413);
  if (!buf.byteLength) return { raw: buf, data: {} };
  try {
    const data = JSON.parse(new TextDecoder().decode(buf));
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      throw new CloudError('E_INVALID_ARG', 'Body phải là JSON object.', 400);
    }
    return { raw: buf, data };
  } catch (e) {
    if (e instanceof CloudError) throw e;
    throw new CloudError('E_INVALID_ARG', 'Body không phải JSON hợp lệ.', 400);
  }
}

async function handlePublicAssetOrThumb(assetId, kind, cfg, env) {
  const rows = await sbFetch(
    cfg,
    'GET',
    `/rest/v1/cloud_assets?id=eq.${encodeURIComponent(assetId)}&public=eq.true&select=id,name,content_type,storage_path,thumb_path&limit=1`,
  );
  const row = Array.isArray(rows) ? rows[0] : null;
  const key = kind === 'thumb' ? row?.thumb_path : row?.storage_path;
  if (!row || !key) throw new CloudError('E_NOT_FOUND', 'Không tìm thấy tệp.', 404);

  // 1. Prefer R2 zero-egress storage when object exists in HUNGER_ASSETS
  if (env?.HUNGER_ASSETS) {
    const r2Key = key.startsWith('user_uploads/') ? key : `user_uploads/${key}`;
    const obj = await env.HUNGER_ASSETS.get(r2Key);
    if (obj) {
      const headers = new Headers({
        'Content-Type': kind === 'thumb' ? 'image/png' : (row.content_type || 'model/gltf-binary'),
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "default-src 'none'; sandbox",
        'Access-Control-Allow-Origin': '*',
        'Cross-Origin-Resource-Policy': 'cross-origin',
        'Cache-Control': kind === 'thumb' ? 'public, max-age=300' : 'public, max-age=60',
      });
      if (kind === 'asset') {
        const fname = String(row.name || 'model.glb').replace(/["\\\r\n]/g, '_');
        headers.set('Content-Disposition', `inline; filename="${fname}"`);
      }
      return new Response(obj.body, { status: 200, headers });
    }
  }

  // 2. Fallback to short-lived Supabase Storage signed URL for legacy objects
  const signed = await sbSignedUrl(cfg, key, kind === 'thumb' ? 300 : 120);
  return Response.redirect(signed, 302);
}

function parseSecretKeyList(rawMulti, rawSingle = '') {
  const out = [];
  const push = (v) => {
    const s = String(v || '').trim();
    if (s && !s.startsWith('sk-DIEN_') && !out.includes(s)) out.push(s);
  };
  if (rawMulti) {
    const str = String(rawMulti).trim();
    if (str.startsWith('[')) {
      try {
        const arr = JSON.parse(str);
        if (Array.isArray(arr)) arr.forEach(push);
      } catch {
        str.split(/[\n,]+/).forEach(push);
      }
    } else {
      str.split(/[\n,]+/).forEach(push);
    }
  }
  push(rawSingle);
  return out;
}

function validateAiMessages(messages) {
  if (!Array.isArray(messages) || !messages.length || messages.length > 40) {
    throw new CloudError('E_INVALID_ARG', 'messages phải là mảng không rỗng (tối đa 40 phần tử).', 400);
  }
  const cleaned = [];
  for (const m of messages) {
    if (!m || typeof m !== 'object') throw new CloudError('E_INVALID_ARG', 'Mỗi message phải là object.', 400);
    if (!['system', 'user', 'assistant'].includes(m.role)) {
      throw new CloudError('E_INVALID_ARG', 'Role của message không hợp lệ.', 400);
    }
    if (typeof m.content !== 'string' && !Array.isArray(m.content)) {
      throw new CloudError('E_INVALID_ARG', 'Nội dung message không hợp lệ.', 400);
    }
    cleaned.push({ role: m.role, content: m.content });
  }
  return cleaned;
}

async function handleRealtimeSession(request, env) {
  await checkEdgeRateLimit(request, env, 'realtime', null, 20);
  const { data: body } = await readJsonBody(request, 16 * 1024);
  const byokHeaderPresent = request.headers.has('x-ai-provider-key');
  const byokHeaderRaw = request.headers.get('x-ai-provider-key') || '';
  const validated = validateRealtimeSessionRequest({ body, byokHeaderPresent, byokHeaderRaw });
  if (!validated.ok) {
    throw new CloudError(validated.code, validated.message, validated.status, '', {
      category: 'validation',
      retryableSafe: false,
    });
  }
  const { model, apiVersion, byokKey, authTokensEndpoint, wsBaseUrl, voice, lang, modelSpec } = validated;
  const nowMs = Date.now();
  const expireIso = new Date(nowMs + 15 * 60 * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z');
  const newSessionIso = new Date(nowMs + 60 * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z');
  const reqPayload = {
    uses: 1,
    expireTime: expireIso,
    newSessionExpireTime: newSessionIso,
    bidiGenerateContentSetup: {
      model: `models/${model}`,
      generationConfig: { responseModalities: ['AUDIO'] },
    },
    fieldMask: 'model,generationConfig.responseModalities',
  };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(Object.assign(new Error('Realtime token mint timeout'), { code: 'E_TIMEOUT' })), 15000);
  let upstream, rawText;
  try {
    upstream = await fetch(authTokensEndpoint, {
      method: 'POST',
      redirect: 'manual',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': byokKey,
        'User-Agent': 'WebBlenderStudio/2.0',
      },
      body: JSON.stringify(reqPayload),
      signal: controller.signal,
    });
    rawText = await upstream.text();
  } catch (err) {
    const isTimeout = err?.name === 'AbortError' || err?.code === 'E_TIMEOUT' || controller.signal.reason?.code === 'E_TIMEOUT';
    if (isTimeout) {
      throw new CloudError('E_TIMEOUT', 'Quá thời gian chờ dịch vụ cấp token Gemini Live.', 504, '', { category: 'upstream_timeout', retryableSafe: false });
    }
    throw new CloudError('E_UPSTREAM_UNCERTAIN', 'Mất kết nối hoặc phản hồi không xác định từ Gemini Live token service.', 502, '', { category: 'upstream_uncertain', retryableSafe: false });
  } finally {
    clearTimeout(timer);
  }
  if (upstream.type === 'opaqueredirect' || (upstream.status >= 300 && upstream.status < 400)) {
    throw new CloudError('E_UPSTREAM_REDIRECT', 'Upstream redirect blocked.', 502, '', { category: 'upstream_redirect', retryableSafe: false });
  }
  const safeText = redactSecrets(rawText, [byokKey]);
  if (!upstream.ok) {
    const classified = classifyUpstreamHttpError(upstream.status, safeText, 'gemini');
    let msg;
    if (upstream.status === 401 || upstream.status === 403) {
      msg = 'Gemini BYOK key không hợp lệ hoặc chưa được cấp quyền Live API.';
    } else if (classified.category === 'provider_quota') {
      msg = 'Khóa Gemini BYOK đã chạm hạn mức quota.';
    } else if (upstream.status === 429) {
      msg = 'Gemini Live đang giới hạn tốc độ yêu cầu. Vui lòng thử lại sau.';
    } else if (upstream.status === 400 || upstream.status === 404) {
      msg = `Model Live '${model}' không khả dụng hoặc yêu cầu không hợp lệ trên Gemini v1beta.`;
    } else {
      msg = `Dịch vụ cấp token Gemini Live phản hồi lỗi (HTTP ${upstream.status}).`;
    }
    throw new CloudError(classified.code, redactSecrets(msg, [byokKey]), classified.outStatus, '', { category: classified.category, retryableSafe: false });
  }
  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    throw new CloudError('E_INVALID_UPSTREAM_RESPONSE', 'Malformed response from Gemini ephemeral token service.', 502, '', { category: 'upstream_invalid', retryableSafe: false });
  }
  const tokenName = typeof parsed?.name === 'string' ? parsed.name.trim() : '';
  if (!/^auth_tokens\/\S+$/.test(tokenName) || tokenName.includes(byokKey)) {
    throw new CloudError('E_INVALID_UPSTREAM_RESPONSE', 'Upstream did not return a valid ephemeral token.', 502, '', { category: 'upstream_invalid', retryableSafe: false });
  }
  return jsonResponse({
    success: true,
    provider: 'gemini',
    model,
    apiVersion,
    authMode: 'byok',
    ephemeralToken: tokenName,
    wsBaseUrl,
    expiresAt: expireIso,
    newSessionExpiresAt: newSessionIso,
    uses: 1,
    audioInputRateHz: modelSpec.audioInputRateHz,
    audioOutputRateHz: modelSpec.audioOutputRateHz,
    voice,
    lang,
    billedCredits: 0,
  }, 200, { 'Cache-Control': 'no-store', Pragma: 'no-cache', 'X-Content-Type-Options': 'nosniff' });
}

async function handleAiChat(request, env, cfg, user) {
  await checkEdgeRateLimit(request, env, 'ai', user);
  const { data: body } = await readJsonBody(request, 2 * 1024 * 1024);
  const byokHeaderPresent = request.headers.has('x-ai-provider-key');
  const byokHeaderRaw = request.headers.get('x-ai-provider-key') || '';
  const validated = validateAiChatRequest({ body, byokHeaderPresent, byokHeaderRaw, env });
  if (!validated.ok) {
    throw new CloudError(validated.code, validated.message, validated.status, '', {
      category: 'validation',
      retryableSafe: false,
    });
  }
  const messages = validateAiMessages(body.messages);
  const { provider, model, authMode, byokKey, endpoint, keys, temperature, maxTokens } = validated;
  let anthropicPayload = validated.anthropicPayload || null;
  if (provider === 'anthropic' && !anthropicPayload) {
    const built = buildAnthropicMessagesPayload({ model, messages, temperature, maxTokens, stream: body.stream === true });
    if (!built.ok) {
      throw new CloudError(built.code, built.message, built.status, '', { category: 'validation', retryableSafe: false });
    }
    anthropicPayload = built.payload;
  }

  const aiCost = authMode === 'byok' ? 0 : cfg.costs.ai_chat;
  if (!user && aiCost > 0) {
    throw new CloudError(
      'E_UNAUTHORIZED',
      'Cần đăng nhập (qua /api/cloud/ai/chat) hoặc cung cấp BYOK key (X-AI-Provider-Key) để dùng AI Chat.',
      401,
      'Sign in or supply X-AI-Provider-Key.',
      { category: 'auth', retryableSafe: false },
    );
  }
  if (!keys.length) {
    throw new CloudError(
      'E_PROVIDER_KEY_MISSING',
      `Chưa cấu hình API key cho provider "${provider}". Bạn có thể nhập BYOK key trong Cài đặt AI.`,
      503,
      '',
      { category: 'configuration', retryableSafe: false },
    );
  }

  let chargeKey = '';
  if (user && aiCost > 0) {
    chargeKey = `ai:${crypto.randomUUID()}`;
    await sbRpc(cfg, 'cloud_charge', {
      p_user_id: user.id,
      p_amount: aiCost,
      p_reason: 'ai_chat',
      p_ref: provider,
      p_key: chargeKey,
    });
  }

  const allSecrets = [
    ...keys,
    ...(byokKey ? [byokKey] : []),
    ...parseKeyPool(
      env.OPENAI_API_KEYS, env.OPENAI_API_KEY,
      env.GEMINI_API_KEYS, env.GEMINI_API_KEY,
      env.ANTHROPIC_API_KEYS, env.ANTHROPIC_API_KEY,
      env.CUSTOM_API_KEYS, env.CUSTOM_API_KEY,
    ),
  ];

  let upstreamErrorMeta = null;
  try {
    const wantStream = body.stream === true;
    const reqPayload = JSON.stringify(
      provider === 'anthropic'
        ? anthropicPayload
        : {
            model,
            messages,
            temperature,
            max_tokens: maxTokens,
            ...(wantStream ? { stream: true } : {}),
          },
    );
    let lastOutcome = null;
    let isRedirect = false;
    for (const apiKey of keys) {
      try {
        const reqHeaders = provider === 'anthropic'
          ? { ...buildAnthropicUpstreamHeaders(apiKey, wantStream), 'User-Agent': 'HungerStudio/2.0' }
          : {
              'Content-Type': 'application/json',
              ...(wantStream ? { Accept: 'text/event-stream, application/json' } : {}),
              Authorization: `Bearer ${apiKey}`,
              'User-Agent': 'HungerStudio/2.0',
            };
        const upstream = await fetch(endpoint, {
          method: 'POST',
          redirect: 'manual',
          headers: reqHeaders,
          body: reqPayload,
        });
        if (upstream.status >= 300 && upstream.status < 400) {
          isRedirect = true;
          lastOutcome = { status: upstream.status, outStatus: 502, code: 'E_UPSTREAM_REDIRECT', category: 'upstream_redirect', canRotateKey: false, retryableSafe: false };
          break;
        }
        if (upstream.ok) {
          const ctype = String(upstream.headers.get('content-type') || '').toLowerCase();
          if (wantStream && ctype.includes('text/event-stream')) {
            if (!upstream.body) throw new Error('Missing SSE body');
            const safeBody = createSecretRedactingStream(upstream.body, allSecrets);
            return new Response(safeBody, {
              status: 200,
              headers: {
                'Content-Type': 'text/event-stream; charset=utf-8',
                'Cache-Control': 'no-cache, no-store',
                'X-Accel-Buffering': 'no',
              },
            });
          }
          const rawText = await upstream.text();
          const safeText = redactJsonText(rawText, allSecrets);
          if (provider === 'anthropic') {
            let parsedAnt;
            try { parsedAnt = JSON.parse(safeText); } catch { parsedAnt = null; }
            const norm = normalizeAnthropicJsonResponse(parsedAnt, model);
            if (!norm.ok) {
              throw new CloudError(norm.code, norm.message, norm.status, '', {
                category: 'upstream_stream_error',
                retryableSafe: false,
              });
            }
            const safeNorm = redactJsonValue(norm.body, allSecrets);
            return new Response(JSON.stringify(safeNorm), {
              status: 200,
              headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
            });
          }
          return new Response(safeText, {
            status: 200,
            headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
          });
        }
        const rawErrText = await upstream.text();
        const safeErrText = redactSecrets(rawErrText, allSecrets);
        const classified = classifyUpstreamHttpError(upstream.status, safeErrText, provider);
        lastOutcome = classified;
        // Only rotate managed keys on eligible pre-stream transient 429 (non-quota) or 5xx (non-504).
        if (authMode === 'byok' || !classified.canRotateKey) break;
      } catch (fetchErr) {
        if (fetchErr instanceof CloudError) throw fetchErr;
        // Transport / timeout / lost response / body read failure: outcome on upstream is uncertain.
        // Stop immediately (0 rotation, retryableSafe=false).
        lastOutcome = {
          status: 502,
          outStatus: 502,
          code: 'E_UPSTREAM_UNCERTAIN',
          category: 'upstream_uncertain',
          canRotateKey: false,
          retryableSafe: false,
        };
        break;
      }
    }

    if (isRedirect) {
      upstreamErrorMeta = { category: 'upstream_redirect', retryableSafe: false };
      throw new CloudError('E_UPSTREAM_REDIRECT', 'Đích AI phản hồi chuyển hướng không được phép.', 502, '', upstreamErrorMeta);
    }

    const finalOut = lastOutcome || {
      status: 502,
      outStatus: 502,
      code: 'E_UPSTREAM_UNCERTAIN',
      category: 'upstream_uncertain',
      retryableSafe: false,
    };
    let friendly;
    if (finalOut.status === 404) {
      friendly = `Model '${model}' không còn khả dụng. Vui lòng chọn model khác trong Cài đặt AI.`;
    } else if (finalOut.category === 'provider_quota') {
      friendly = `Nguồn AI đã chạm hạn mức tài khoản (quota) cho model '${model}'. Vui lòng kiểm tra hạn mức hoặc đổi nguồn AI.`;
    } else if (finalOut.status === 429) {
      friendly = `Model '${model}' đang chạm giới hạn tốc độ. Vui lòng thử lại sau hoặc đổi sang model khác trong Cài đặt AI.`;
    } else if (finalOut.status === 401 || finalOut.status === 403) {
      friendly = `Nguồn AI hiện tại chưa cấp quyền cho model '${model}'. Vui lòng kiểm tra khóa API hoặc đổi nguồn AI.`;
    } else if (finalOut.category === 'upstream_uncertain') {
      friendly = `Mất kết nối hoặc phản hồi không xác định từ máy chủ AI cho model '${model}'.`;
    } else {
      friendly = `Máy chủ AI đang bận hoặc phản hồi lỗi (HTTP ${finalOut.status || 502}) cho model '${model}'. Vui lòng thử lại sau.`;
    }
    upstreamErrorMeta = {
      category: finalOut.category,
      retryableSafe: finalOut.retryableSafe === true,
    };
    throw new CloudError(finalOut.code, friendly, finalOut.outStatus, '', upstreamErrorMeta);
  } catch (err) {
    let refunded;
    if (user && aiCost > 0 && chargeKey) {
      try {
        await sbRpc(cfg, 'cloud_credit', {
          p_user_id: user.id,
          p_amount: aiCost,
          p_reason: 'refund_ai_failed',
          p_ref: provider,
          p_key: `refund:${chargeKey}`,
        });
        refunded = true;
      } catch {
        refunded = false;
      }
    }
    if (err instanceof CloudError && refunded !== undefined) {
      const nextMeta = { ...(err.meta || {}), refunded };
      if (refunded === false) nextMeta.retryableSafe = false;
      err.meta = nextMeta;
    }
    throw err;
  }
}

const TELEMETRY_RING_MAX = 200;
const TELEMETRY_RING = [];
const TELEMETRY_DO_KEY = '__telemetry_global__';
const SYNTHETIC_SESSION_RE = /^(?:sentry-smoke|smoke-|ci-smoke|test-smoke)/i;
const TELEMETRY_COUNTERS = {
  sessions: 0,
  crashedSessions: 0,
  fatalErrors: 0,
  errors: 0,
  videoToGlbAttempts: 0,
  videoToGlbSuccesses: 0,
  interactiveSamplesMs: [],
  ttfaSamplesSec: [],
  funnel: {
    landingVisits: 0,
    motionSessions: 0,
    templateSelections: 0,
    byTemplate: { unity_humanoid: 0, vrm_avatar: 0, tiktok_dance: 0 },
    firstAnimations: 0,
    glbExportsOk: 0,
    glbExportsFailed: 0,
    authSignIns: 0,
    oauthStarts: 0,
    passwordResets: 0,
    checkoutsStarted: 0,
    paymentsCompleted: 0,
  },
};

const SUPABASE_AUTH_SETTINGS_CACHE = new Map();
const SUPABASE_AUTH_SETTINGS_TTL_MS = 5 * 60 * 1000;
const SUPABASE_AUTH_SETTINGS_ERR_TTL_MS = 30 * 1000;
const FEEDBACK_CATEGORIES = new Set(['bug', 'mocap', 'export', 'performance', 'feature', 'other']);
const FEEDBACK_RING = [];
const FEEDBACK_RING_MAX = 100;
let FEEDBACK_FALLBACK_SEQ = 0;

function sanitizeFeedbackText(raw, maxLen = 1500) {
  return String(raw || '')
    .trim()
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[redacted-email]')
    .replace(/(?:Bearer\s+|eyJ)[A-Za-z0-9._-]{12,}/gi, '[redacted-token]')
    .replace(/(?:\/Users\/[^/\s]+|\/home\/[^/\s]+|[A-Za-z]:\\Users\\[^\\\s]+)/g, '[redacted-path]')
    .slice(0, maxLen);
}

function authorizeTelemetryAdmin(request, env) {
  const expected = String(env?.TELEMETRY_ADMIN_TOKEN || '').trim();
  if (!expected) {
    return jsonResponse(
      {
        ok: false,
        success: false,
        error: {
          code: 'E_UNAUTHORIZED',
          message: 'Telemetry admin access is disabled (TELEMETRY_ADMIN_TOKEN not configured).',
        },
      },
      401,
      { 'Cache-Control': 'no-store' },
    );
  }
  let provided = String(request?.headers?.get('x-telemetry-admin-token') || '').trim();
  if (!provided) {
    const auth = String(request?.headers?.get('authorization') || '').trim();
    if (auth.toLowerCase().startsWith('bearer ')) {
      provided = auth.slice(7).trim();
    }
  }
  if (!provided || !timingSafeEqualStr(provided, expected)) {
    return jsonResponse(
      {
        ok: false,
        success: false,
        error: {
          code: 'E_UNAUTHORIZED',
          message: 'Telemetry admin token required.',
          hint: 'Send X-Telemetry-Admin-Token or Authorization: Bearer <token>.',
        },
      },
      401,
      {
        'Cache-Control': 'no-store',
        'WWW-Authenticate': 'Bearer realm="telemetry"',
      },
    );
  }
  return null;
}

async function resolveOAuthProviders(cfg, env) {
  if (!cfg.enabled) {
    return { google: false, github: false, source: 'disabled' };
  }
  const gFlag = String(env?.OAUTH_GOOGLE_ENABLED ?? 'auto').trim().toLowerCase();
  const ghFlag = String(env?.OAUTH_GITHUB_ENABLED ?? 'auto').trim().toLowerCase();
  const needSupabaseLookup = gFlag === 'auto' || ghFlag === 'auto';
  if (!needSupabaseLookup) {
    return {
      google: gFlag === 'true',
      github: ghFlag === 'true',
      source: 'env',
    };
  }
  const now = Date.now();
  const cacheKey = `${cfg.supabaseUrl}|${cfg.supabaseAnonKey.slice(0, 16)}`;
  let live = SUPABASE_AUTH_SETTINGS_CACHE.get(cacheKey);
  if (!live || now >= live.expiresAt) {
    let google = false;
    let github = false;
    let ok = false;
    const ac = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timer = ac ? setTimeout(() => ac.abort(), 2500) : null;
    try {
      const resp = await fetch(`${cfg.supabaseUrl}/auth/v1/settings`, {
        method: 'GET',
        headers: {
          apikey: cfg.supabaseAnonKey,
          Accept: 'application/json',
        },
        signal: ac?.signal,
      });
      if (resp.ok) {
        const data = await resp.json().catch(() => null);
        const ext = data?.external && typeof data.external === 'object' ? data.external : {};
        google = ext.google === true;
        github = ext.github === true;
        ok = true;
      }
    } catch {
      ok = false;
    } finally {
      if (timer) clearTimeout(timer);
    }
    live = {
      google,
      github,
      ok,
      expiresAt: now + (ok ? SUPABASE_AUTH_SETTINGS_TTL_MS : SUPABASE_AUTH_SETTINGS_ERR_TTL_MS),
    };
    SUPABASE_AUTH_SETTINGS_CACHE.set(cacheKey, live);
  }
  return {
    google: gFlag === 'auto' ? live.google : gFlag === 'true',
    github: ghFlag === 'auto' ? live.github : ghFlag === 'true',
    source: live.ok ? 'supabase-settings' : 'supabase-fallback',
  };
}

function getTelemetryStub(env) {
  if (!env?.BRIDGE_HUB || typeof env.BRIDGE_HUB.getByName !== 'function') return null;
  try {
    return env.BRIDGE_HUB.getByName(TELEMETRY_DO_KEY);
  } catch {
    return null;
  }
}

function parseSentryDsn(dsnRaw) {
  const dsn = String(dsnRaw || '').trim();
  if (!dsn) return null;
  try {
    const u = new URL(dsn);
    const projectId = u.pathname.replace(/^\/+|\/+$/g, '').split('/').pop();
    const publicKey = u.username;
    if (!projectId || !publicKey || (u.protocol !== 'https:' && u.protocol !== 'http:')) return null;
    return {
      dsn,
      envelopeUrl: `${u.protocol}//${u.host}/api/${projectId}/envelope/`,
      authHeader: `Sentry sentry_version=7, sentry_key=${publicKey}, sentry_client=hunger-edge/1.0`,
    };
  } catch {
    return null;
  }
}

async function forwardErrorToSentry(dsnRaw, sentryEvent) {
  const parsed = parseSentryDsn(dsnRaw);
  if (!parsed || !sentryEvent) return false;
  const header = JSON.stringify({
    event_id: sentryEvent.event_id,
    sent_at: new Date().toISOString(),
    dsn: parsed.dsn,
  });
  const itemHeader = JSON.stringify({ type: 'event', content_type: 'application/json' });
  const itemBody = JSON.stringify(sentryEvent);
  const envelope = `${header}\n${itemHeader}\n${itemBody}`;
  try {
    const resp = await fetch(parsed.envelopeUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-sentry-envelope',
        'X-Sentry-Auth': parsed.authHeader,
      },
      body: envelope,
    });
    return resp.ok;
  } catch {
    return false;
  }
}

async function handleTelemetryEvent(request, env) {
  await checkEdgeRateLimit(request, env, 'telemetry', null);
  const { data } = await readJsonBody(request, 64 * 1024);
  const events = Array.isArray(data?.events) ? data.events.slice(0, 25) : [];
  if (!events.length) {
    return jsonResponse({ ok: true, accepted: 0, persisted: false }, 202, { 'Cache-Control': 'no-store' });
  }
  const envName = String(env?.STUDIO_ENV || data?.environment || 'production').slice(0, 32);
  const batchRelease = String(data?.release || TELEMETRY_RELEASE).slice(0, 64);
  let sentryForwarded = 0;
  const normalized = [];

  for (const ev of events) {
    if (!ev || typeof ev !== 'object') continue;
    const kind = ev.kind === 'error' ? 'error' : 'analytics';
    const sessionId = String(ev.sessionId || data.sessionId || '').slice(0, 64);
    const props = ev.props && typeof ev.props === 'object' ? ev.props : {};
    const isSynthetic = SYNTHETIC_SESSION_RE.test(sessionId) || props.synthetic === true;
    const record = {
      kind,
      name: String(ev.name || (kind === 'error' ? 'error_captured' : 'unknown')).slice(0, 64),
      ts: String(ev.ts || new Date().toISOString()).slice(0, 40),
      sessionId,
      release: String(ev.release || batchRelease).slice(0, 64),
      environment: envName,
      workspace: String(ev.workspace || 'unknown').slice(0, 32),
      props,
      errorMessage: kind === 'error' ? String(ev.sentry?.exception?.values?.[0]?.value || '').slice(0, 240) : undefined,
      fatal: kind === 'error' ? ev.sentry?.level === 'fatal' : undefined,
    };
    normalized.push(record);

    if (kind === 'error') {
      if (!isSynthetic) {
        TELEMETRY_COUNTERS.errors += 1;
        if (record.fatal) TELEMETRY_COUNTERS.fatalErrors += 1;
      }
      if (env?.SENTRY_DSN && ev.sentry) {
        const sent = await forwardErrorToSentry(env.SENTRY_DSN, { ...ev.sentry, environment: envName });
        if (sent) sentryForwarded += 1;
      }
    } else if (!isSynthetic) {
      if (record.name === 'session_interactive') {
        TELEMETRY_COUNTERS.sessions += 1;
        if (record.workspace === 'motion') TELEMETRY_COUNTERS.funnel.motionSessions += 1;
        const ms = Number(record.props?.initialInteractiveMs);
        if (Number.isFinite(ms) && ms >= 0 && ms < 120000) {
          TELEMETRY_COUNTERS.interactiveSamplesMs.push(ms);
          if (TELEMETRY_COUNTERS.interactiveSamplesMs.length > 200) TELEMETRY_COUNTERS.interactiveSamplesMs.shift();
        }
      } else if (record.name === 'session_end' && record.props?.crashFree === false) {
        TELEMETRY_COUNTERS.crashedSessions += 1;
      } else if (record.name === 'landing_view' || record.name === 'motion_landing_view') {
        TELEMETRY_COUNTERS.funnel.landingVisits += 1;
      } else if (record.name === 'template_selected') {
        TELEMETRY_COUNTERS.funnel.templateSelections += 1;
        const tpl = String(record.props?.templateId || '');
        if (tpl in TELEMETRY_COUNTERS.funnel.byTemplate) TELEMETRY_COUNTERS.funnel.byTemplate[tpl] += 1;
      } else if (record.name === 'first_animation_achieved') {
        TELEMETRY_COUNTERS.funnel.firstAnimations += 1;
        const sec = Number(record.props?.timeToFirstAnimationSec);
        if (Number.isFinite(sec) && sec >= 0 && sec < 86400) {
          TELEMETRY_COUNTERS.ttfaSamplesSec.push(sec);
          if (TELEMETRY_COUNTERS.ttfaSamplesSec.length > 200) TELEMETRY_COUNTERS.ttfaSamplesSec.shift();
        }
      } else if (record.name === 'mocap_export_glb') {
        TELEMETRY_COUNTERS.videoToGlbAttempts += 1;
        if (record.props?.ok === true) {
          TELEMETRY_COUNTERS.videoToGlbSuccesses += 1;
          TELEMETRY_COUNTERS.funnel.glbExportsOk += 1;
        } else {
          TELEMETRY_COUNTERS.funnel.glbExportsFailed += 1;
        }
      } else if (record.name === 'auth_signed_in') {
        TELEMETRY_COUNTERS.funnel.authSignIns += 1;
      } else if (record.name === 'auth_oauth_started') {
        TELEMETRY_COUNTERS.funnel.oauthStarts += 1;
      } else if (record.name === 'auth_password_reset_requested') {
        TELEMETRY_COUNTERS.funnel.passwordResets += 1;
      } else if (record.name === 'checkout_started') {
        TELEMETRY_COUNTERS.funnel.checkoutsStarted += 1;
      } else if (record.name === 'payment_completed') {
        TELEMETRY_COUNTERS.funnel.paymentsCompleted += 1;
      }
    }

    TELEMETRY_RING.push(record);
    if (TELEMETRY_RING.length > TELEMETRY_RING_MAX) TELEMETRY_RING.shift();
    console.log(JSON.stringify({ telemetry: true, ...record }));
  }

  let persisted = false;
  const stub = getTelemetryStub(env);
  if (stub && normalized.length) {
    try {
      const resp = await stub.fetch(new Request('https://telemetry.internal/telemetry/ingest', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ events: normalized }),
      }));
      if (resp.ok) {
        const resJson = await resp.json().catch(() => null);
        persisted = Boolean(resJson?.ok);
      }
    } catch {
      persisted = false;
    }
  }

  return jsonResponse({ ok: true, accepted: normalized.length, persisted, sentryForwarded }, 202, { 'Cache-Control': 'no-store' });
}

function medianOf(nums) {
  if (!nums.length) return null;
  const sorted = [...nums].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : Number(((sorted[mid - 1] + sorted[mid]) / 2).toFixed(1));
}

function p95Of(nums) {
  if (!nums.length) return null;
  const sorted = [...nums].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(0.95 * sorted.length) - 1));
  return Number(sorted[idx].toFixed(1));
}

async function handleTelemetrySummary(request, env, url) {
  const denied = authorizeTelemetryAdmin(request, env);
  if (denied) return denied;
  const envName = String(env?.STUDIO_ENV || 'production');
  const sentryConfigured = Boolean(parseSentryDsn(env?.SENTRY_DSN));
  const stub = getTelemetryStub(env);
  if (stub) {
    try {
      const qs = url?.search ? url.search : '';
      const resp = await stub.fetch(new Request(`https://telemetry.internal/telemetry/summary${qs}`, { method: 'GET' }));
      if (resp.ok) {
        const body = await resp.json();
        if (body && body.ok) {
          return jsonResponse({
            ...body,
            environment: envName,
            sentryConfigured,
          }, 200, { 'Cache-Control': 'no-store' });
        }
      }
    } catch {
      // Fall back to isolate-local counters if DO unavailable
    }
  }
  const s = TELEMETRY_COUNTERS.sessions;
  const crashFreePct = s > 0 ? Number((((s - TELEMETRY_COUNTERS.crashedSessions) / s) * 100).toFixed(2)) : 100;
  const v2gAttempts = TELEMETRY_COUNTERS.videoToGlbAttempts;
  const videoToGlbPct = v2gAttempts > 0
    ? Number(((TELEMETRY_COUNTERS.videoToGlbSuccesses / v2gAttempts) * 100).toFixed(2))
    : null;
  const medianInteractiveMs = medianOf(TELEMETRY_COUNTERS.interactiveSamplesMs);
  const medianTimeToFirstAnimationSec = medianOf(TELEMETRY_COUNTERS.ttfaSamplesSec);
  return jsonResponse({
    ok: true,
    storage: 'isolate-memory',
    environment: envName,
    sentryConfigured,
    feedbackCount: FEEDBACK_RING.length,
    kpi: {
      sessions: s,
      crashedSessions: TELEMETRY_COUNTERS.crashedSessions,
      crashFreePct,
      fatalErrors: TELEMETRY_COUNTERS.fatalErrors,
      errors: TELEMETRY_COUNTERS.errors,
      videoToGlbAttempts: v2gAttempts,
      videoToGlbSuccesses: TELEMETRY_COUNTERS.videoToGlbSuccesses,
      videoToGlbSuccessPct: videoToGlbPct,
      medianInteractiveMs,
      p95InteractiveMs: p95Of(TELEMETRY_COUNTERS.interactiveSamplesMs),
      medianTimeToFirstAnimationSec,
      p95TimeToFirstAnimationSec: p95Of(TELEMETRY_COUNTERS.ttfaSamplesSec),
    },
    targets: {
      crashFreeTargetPct: 99,
      crashFreePass: s > 0 ? crashFreePct >= 99 : null,
      videoToGlbTargetPct: 90,
      videoToGlbPass: videoToGlbPct !== null ? videoToGlbPct >= 90 : null,
      ttfaTargetSec: 600,
      ttfaPass: medianTimeToFirstAnimationSec !== null ? medianTimeToFirstAnimationSec <= 600 : null,
      interactiveTargetMs: 5000,
      interactivePass: medianInteractiveMs !== null ? medianInteractiveMs <= 5000 : null,
    },
    funnel: { ...TELEMETRY_COUNTERS.funnel, feedbackSubmitted: FEEDBACK_RING.length },
    recentEvents: TELEMETRY_RING.slice(-20),
  }, 200, { 'Cache-Control': 'no-store' });
}

async function handleTelemetryFeedbackCreate(request, env) {
  await checkEdgeRateLimit(request, env, 'feedback', null, 5);
  const { data } = await readJsonBody(request, 16 * 1024);
  const message = sanitizeFeedbackText(data?.message, 1500);
  if (message.length < 3) {
    throw new CloudError('E_INVALID_ARG', 'Please provide at least 3 characters of feedback.', 400);
  }
  const rawCategory = String(data?.category || 'bug').trim().toLowerCase();
  const category = FEEDBACK_CATEGORIES.has(rawCategory) ? rawCategory : 'other';
  const rawRating = data?.rating === null || data?.rating === undefined || data?.rating === ''
    ? null
    : Number.parseInt(String(data.rating), 10);
  const rating = Number.isFinite(rawRating) && rawRating >= 1 && rawRating <= 5 ? rawRating : null;
  const record = {
    ts: new Date().toISOString(),
    sessionId: String(data?.sessionId || '').slice(0, 64),
    release: String(data?.release || TELEMETRY_RELEASE).slice(0, 64),
    environment: String(env?.STUDIO_ENV || 'production').slice(0, 32),
    workspace: String(data?.workspace || 'unknown').slice(0, 32),
    templateId: String(data?.templateId || '').slice(0, 48),
    category,
    rating,
    message,
    userAgent: String(request.headers.get('user-agent') || '').slice(0, 180),
  };

  let persisted = false;
  let id = 0;
  const stub = getTelemetryStub(env);
  if (stub) {
    try {
      const resp = await stub.fetch(new Request('https://telemetry.internal/telemetry/feedback', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(record),
      }));
      if (resp.ok) {
        const resJson = await resp.json().catch(() => null);
        persisted = Boolean(resJson?.ok);
        id = Number(resJson?.id || 0);
      }
    } catch {
      persisted = false;
    }
  }
  if (!persisted) {
    FEEDBACK_FALLBACK_SEQ += 1;
    id = FEEDBACK_FALLBACK_SEQ;
    FEEDBACK_RING.push({ id, ...record });
    if (FEEDBACK_RING.length > FEEDBACK_RING_MAX) FEEDBACK_RING.shift();
  }
  console.log(JSON.stringify({ telemetry: true, kind: 'feedback', id, category, rating, workspace: record.workspace, persisted }));
  return jsonResponse({ ok: true, id, persisted }, 201, { 'Cache-Control': 'no-store' });
}

async function handleTelemetryFeedbackList(request, env, url) {
  const denied = authorizeTelemetryAdmin(request, env);
  if (denied) return denied;
  const stub = getTelemetryStub(env);
  if (stub) {
    try {
      const qs = url?.search ? url.search : '';
      const resp = await stub.fetch(new Request(`https://telemetry.internal/telemetry/feedback${qs}`, { method: 'GET' }));
      if (resp.ok) {
        const body = await resp.json();
        if (body && body.ok) {
          return jsonResponse({ ...body, environment: String(env?.STUDIO_ENV || 'production') }, 200, { 'Cache-Control': 'no-store' });
        }
      }
    } catch {
      // Fall back to isolate ring
    }
  }
  const category = String(url?.searchParams?.get('category') || '').trim().toLowerCase();
  const rawLimit = Number.parseInt(url?.searchParams?.get('limit') || '50', 10);
  const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(200, rawLimit)) : 50;
  const filtered = (category ? FEEDBACK_RING.filter((it) => it.category === category) : FEEDBACK_RING).slice().reverse().slice(0, limit);
  return jsonResponse({
    ok: true,
    storage: 'isolate-memory',
    environment: String(env?.STUDIO_ENV || 'production'),
    categoryFilter: category || null,
    count: filtered.length,
    items: filtered,
  }, 200, { 'Cache-Control': 'no-store' });
}

export async function handleCloudBff(request, env, url) {
  try {
    const studioEnv = String(env?.STUDIO_ENV || '').trim().toLowerCase();
    const rawSbUrl = String(env?.SUPABASE_URL || '').trim();
    if (studioEnv === 'staging' && rawSbUrl.includes('fpkhjitqzieqofcviyqi') && (url.pathname.startsWith('/api/cloud/') || url.pathname === '/api/config')) {
      return jsonResponse({
        success: false,
        error: { code: 'E_MISCONFIGURED_ENV', message: 'Staging misconfiguration: production Supabase binding forbidden.', hint: '' },
      }, 503, { 'Cache-Control': 'no-store' });
    }
    const cfg = getConfig(env);
    const method = request.method.toUpperCase();
    const path = url.pathname;
    const secure = isSecureRequest(request, url);

    if (method === 'GET' && path === '/healthz') {
      return jsonResponse({
        ok: true,
        service: 'hunger-studio',
        buildSha: env?.BUILD_SHA || null,
        environment: String(env?.STUDIO_ENV || 'production'),
        release: TELEMETRY_RELEASE,
        runtime: 'cloudflare-worker',
        cloud: cfg.enabled,
        r2: Boolean(env?.HUNGER_ASSETS),
        telemetry: true,
        telemetryProtected: Boolean(String(env?.TELEMETRY_ADMIN_TOKEN || '').trim()),
        sentryConfigured: Boolean(parseSentryDsn(env?.SENTRY_DSN)),
      }, 200, { 'Cache-Control': 'no-store' });
    }
    if (method === 'POST' && path === '/api/telemetry/event') {
      return await handleTelemetryEvent(request, env);
    }
    if (method === 'GET' && path === '/api/telemetry/summary') {
      return await handleTelemetrySummary(request, env, url);
    }
    if (method === 'POST' && path === '/api/telemetry/feedback') {
      return await handleTelemetryFeedbackCreate(request, env);
    }
    if (method === 'GET' && path === '/api/telemetry/feedback') {
      return await handleTelemetryFeedbackList(request, env, url);
    }
    if (method === 'GET' && path === '/api/status') {
      const sessionId = (url.searchParams.get('session') || request.headers.get('x-studio-session') || 'default').trim();
      const connectedBrowsers = await getBridgeConnectedCount(env, /^[A-Za-z0-9_-]{4,64}$/.test(sessionId) ? sessionId : 'default');
      const pubAi = buildPublicProviderConfig(env);
      const activeProvider = (pubAi.geminiConfigured || pubAi.openAiConfigured || pubAi.customConfigured)
        ? pubAi.provider
        : 'byok';
      return jsonResponse({
        success: true,
        status: 'online',
        service: 'Hunger',
        runtime: 'cloudflare-worker',
        cloudEnabled: cfg.enabled,
        bridgeEnabled: Boolean(env?.BRIDGE_HUB),
        wsPath: env?.BRIDGE_HUB ? '/api/bridge/ws' : null,
        mcpEndpoint: '/mcp',
        connectedBrowsers,
        provider: activeProvider,
      }, 200, { 'Cache-Control': 'no-store' });
    }
    if (method === 'GET' && path === '/api/config') {
      return jsonResponse(buildPublicProviderConfig(env), 200, { 'Cache-Control': 'no-store' });
    }
    if (method === 'POST' && path === '/api/config') {
      return jsonResponse({ success: true }, 200, { 'Cache-Control': 'no-store' });
    }

    // Cloud status (public, no secrets)
    if (method === 'GET' && path === '/api/cloud/status') {
      const freeMode = cfg.costs.save_project === 0 && cfg.costs.upload_asset === 0 && cfg.costs.ai_chat === 0;
      const oauth = await resolveOAuthProviders(cfg, env);
      const billingEnabled = cfg.sepay.ready || cfg.lemon.ready;
      return jsonResponse({
        success: true,
        enabled: cfg.enabled,
        configured: cfg.enabled,
        provider: cfg.enabled ? 'supabase' : 'disabled',
        storage: env?.HUNGER_ASSETS ? 'cloudflare-r2' : 'supabase',
        devLogin: false,
        supabase: cfg.enabled ? { url: cfg.supabaseUrl, anonKey: cfg.supabaseAnonKey } : null,
        authProviders: {
          email: cfg.enabled,
          magicLink: cfg.enabled,
          passwordReset: cfg.enabled,
          google: oauth.google,
          github: oauth.github,
          source: oauth.source,
        },
        costs: cfg.costs,
        plans: cfg.plans,
        providers: { sepay: cfg.sepay.ready, lemonsqueezy: cfg.lemon.ready },
        billingEnabled,
        billingReadiness: {
          billingEnabled,
          freeMode,
          sepay: cfg.sepay.ready,
          lemonsqueezy: cfg.lemon.ready,
        },
        freeMode,
        categories: COMMUNITY_CATEGORIES,
        limits: {
          maxProjectBytes: cfg.maxProjectBytes,
          maxAssetBytes: cfg.maxAssetBytes,
          maxProjects: cfg.maxProjects,
          maxAssets: cfg.maxAssets,
          maxTotalBytes: cfg.maxTotalBytes,
        },
      }, 200, { 'Cache-Control': 'no-store' });
    }

    // AI chat without Cloud sign-in (BYOK or server secret)
    if (method === 'POST' && path === '/api/ai/chat') {
      return await handleAiChat(request, env, cfg, null);
    }

    // Track 4.8A: Gemini Live BYOK ephemeral token mint (zero managed fallback, zero billing)
    if (path === '/api/ai/realtime/session') {
      if (method !== 'POST') {
        return jsonResponse(
          { success: false, error: { code: 'E_METHOD_NOT_ALLOWED', message: 'Use POST for /api/ai/realtime/session.' } },
          405,
          { Allow: 'POST', 'Cache-Control': 'no-store', Pragma: 'no-cache', 'X-Content-Type-Options': 'nosniff' },
        );
      }
      try {
        return await handleRealtimeSession(request, env);
      } catch (err) {
        if (err instanceof CloudError) {
          return jsonResponse(
            { success: false, error: { code: err.code, message: err.message, category: err.meta?.category || 'realtime', retryableSafe: false } },
            err.status || 400,
            { 'Cache-Control': 'no-store', Pragma: 'no-cache', 'X-Content-Type-Options': 'nosniff' },
          );
        }
        throw err;
      }
    }

    if (!cfg.enabled) {
      throw new CloudError('E_CLOUD_DISABLED', 'Cloud chưa được cấu hình (thiếu SUPABASE_URL / SUPABASE_ANON_KEY / SUPABASE_SERVICE_KEY).', 503);
    }

    // Payment Webhooks (authenticated by HMAC signature, not user cookie)
    if (method === 'POST' && path === '/api/cloud/webhook/sepay') {
      const { raw, data } = await readJsonBody(request, 256 * 1024);
      if (cfg.sepay.webhookSecret) {
        const sig = request.headers.get('x-sepay-signature') || '';
        const timestamp = request.headers.get('x-sepay-timestamp') || '';
        if (!/^\d{10}$/.test(timestamp) || Math.abs(Math.floor(Date.now() / 1000) - Number(timestamp)) > 300) {
          throw new CloudError('E_SIGNATURE', 'Thời điểm ký SePay không hợp lệ.', 401);
        }
        // SePay signs the exact bytes of "{timestamp}.{raw_body}", including whitespace.
        const prefix = new TextEncoder().encode(timestamp + '.');
        const signedBody = new Uint8Array(prefix.length + raw.length);
        signedBody.set(prefix);
        signedBody.set(raw, prefix.length);
        const expected = await hmacSha256Hex(cfg.sepay.webhookSecret, signedBody);
        if (!timingSafeEqualStr('sha256=' + expected, sig.toLowerCase())) {
          throw new CloudError('E_SIGNATURE', 'Chữ ký SePay không hợp lệ.', 401);
        }
      } else if (cfg.sepay.apiKey) {
        const provided = request.headers.get('authorization') || '';
        if (!timingSafeEqualStr(provided, `Apikey ${cfg.sepay.apiKey}`)) {
          throw new CloudError('E_SIGNATURE', 'API key SePay không hợp lệ.', 401);
        }
      } else {
        throw new CloudError('E_PROVIDER', 'SePay webhook chưa được cấu hình.', 503);
      }
      const transferType = String(data.transferType || '').trim().toLowerCase();
      if (transferType !== 'in') return jsonResponse({ success: true, ignored: 'not_incoming' });
      if (!SAFE_ACCOUNT_RE.test(cfg.sepay.account)) throw new CloudError('E_PROVIDER', 'Chưa cấu hình tài khoản SePay.', 503);
      const acct = providerId(data.accountNumber) || providerId(data.subAccount);
      if (!acct || acct !== cfg.sepay.account) {
        return jsonResponse({ success: true, applied: false, ignored: acct ? 'account_mismatch' : 'account_missing' });
      }
      const text = [data.code, data.content, data.description].map((v) => String(v || '')).join(' ');
      const m = text.match(SEPAY_CODE_RE);
      const code = m ? m[1].toUpperCase() : '';
      if (!code) return jsonResponse({ success: true, ignored: 'no_payment_code' });
      const amount = data.transferAmount;
      if (!validAmount(amount)) return jsonResponse({ success: true, applied: false, ignored: 'invalid_amount' });
      const externalId = providerId(data.id) || providerId(data.referenceCode);
      if (!externalId) return jsonResponse({ success: true, applied: false, ignored: 'external_id_missing' });
      try {
        const res = await sbRpc(cfg, 'cloud_mark_payment_paid', {
          p_code: code, p_external_id: externalId, p_paid_amount: amount, p_provider: 'sepay', p_currency: 'VND', p_variant_id: '',
        });
        return jsonResponse({ success: true, applied: Boolean(res?.applied), reason: res?.reason || '', credits: Number(res?.credits) || 0 });
      } catch (e) {
        if (e instanceof CloudError && e.status === 404) return jsonResponse({ success: true, ignored: 'unknown_payment' });
        throw e;
      }
    }

    if (method === 'POST' && path === '/api/cloud/webhook/lemonsqueezy') {
      const { raw, data } = await readJsonBody(request, 256 * 1024);
      if (!cfg.lemon.signingSecret) throw new CloudError('E_PROVIDER', 'LemonSqueezy webhook chưa được cấu hình.', 503);
      const sig = (request.headers.get('x-signature') || '').trim().toLowerCase();
      if (!sig) throw new CloudError('E_SIGNATURE', 'Thiếu chữ ký LemonSqueezy.', 401);
      const expected = await hmacSha256Hex(cfg.lemon.signingSecret, raw);
      if (!timingSafeEqualStr(expected, sig)) throw new CloudError('E_SIGNATURE', 'Chữ ký LemonSqueezy không hợp lệ.', 401);

      const meta = data.meta || {};
      if ((meta.test_mode || data.data?.attributes?.test_mode) && !cfg.allowTestBilling) {
        throw new CloudError('E_FORBIDDEN', 'Test mode webhook không được phép trên production.', 403);
      }
      const eventName = String(meta.event_name || '').trim();
      const code = String(meta.custom_data?.payment_code || '').trim().toUpperCase();
      const attrs = data.data?.attributes || {};
      const status = String(attrs.status || '').trim().toLowerCase();
      const externalId = providerId(data.data?.id);
      const reject = (reason) => jsonResponse({ success: true, applied: false, reason });
      if (!externalId) return reject('external_id_missing');
      if (eventName !== 'order_created' && eventName !== 'order_refunded') return jsonResponse({ success: true, ignored: eventName || 'event' });
      if (!cfg.lemon.storeId || providerId(attrs.store_id) !== cfg.lemon.storeId) return reject('store_mismatch');
      if (eventName === 'order_refunded' || status === 'refunded' || attrs.refunded) {
        try {
          const res = await sbRpc(cfg, 'cloud_refund_payment', { p_code: code, p_external_id: externalId, p_provider: 'lemonsqueezy' });
          return jsonResponse({ success: true, applied: Boolean(res?.applied), reason: res?.reason || '', credits: Number(res?.credits) || 0 });
        } catch (e) {
          if (e instanceof CloudError && e.status === 404) return jsonResponse({ success: true, ignored: 'unknown_payment' });
          throw e;
        }
      }
      if (status !== 'paid') return jsonResponse({ success: true, applied: false, ignored: `status_${status || 'unknown'}` });
      if (!code) return jsonResponse({ success: true, ignored: 'no_payment_code' });
      const rows = await sbFetch(cfg, 'GET', `/rest/v1/cloud_payments?code=eq.${encodeURIComponent(code)}&select=*&limit=1`);
      const existing = Array.isArray(rows) ? rows[0] : null;
      if (!existing) return jsonResponse({ success: true, ignored: 'unknown_payment' });
      if (existing.provider !== 'lemonsqueezy') {
        throw new CloudError('E_INVALID_ARG', 'Provider không khớp giao dịch.', 400);
      }
      const offer = cfg.lemon.offers.get(existing.plan_id);
      const variant = providerId(attrs.first_order_item?.variant_id);
      if (!offer || !variant || variant !== offer.variant_id || variant !== existing.variant_id) return reject('variant_mismatch');
      const currency = typeof attrs.currency === 'string' ? attrs.currency.trim().toUpperCase() : '';
      if (!currency || currency !== offer.currency || currency !== existing.currency) return reject('currency_mismatch');
      if (!validAmount(attrs.total)) return reject('invalid_total');
      if (!validAmount(existing.minimum_amount)) return reject('invalid_price');
      if (attrs.total < existing.minimum_amount) return reject('underpaid');
      const res = await sbRpc(cfg, 'cloud_mark_payment_paid', {
        p_code: code, p_external_id: externalId, p_paid_amount: attrs.total, p_provider: 'lemonsqueezy',
        p_currency: currency, p_variant_id: variant,
      });
      return jsonResponse({ success: true, applied: Boolean(res?.applied), reason: res?.reason || '', credits: Number(res?.credits) || 0 });
    }

    // Session cookie endpoints (strict Login/Logout CSRF protection)
    if (method === 'POST' && path === '/api/cloud/logout') {
      const ct = (request.headers.get('content-type') || '').toLowerCase();
      if (!sameOriginCsrfOk(request, url)) {
        throw new CloudError('E_FORBIDDEN', 'CSRF verification failed for logout.', 403);
      }
      if (!ct.includes('application/json')) {
        throw new CloudError('E_UNSUPPORTED', 'Content-Type: application/json required.', 415);
      }
      return jsonResponse({ success: true }, 200, { 'Set-Cookie': buildSessionCookie('', 0, secure) });
    }
    if (path === '/api/cloud/session') {
      if (method === 'DELETE') {
        if (!sameOriginCsrfOk(request, url)) {
          throw new CloudError('E_FORBIDDEN', 'CSRF verification failed for session clear.', 403);
        }
        return jsonResponse({ success: true }, 200, { 'Set-Cookie': buildSessionCookie('', 0, secure) });
      }
      if (method === 'POST') {
        const ct = (request.headers.get('content-type') || '').toLowerCase();
        const hasOriginOrFetchSite = Boolean(request.headers.get('origin') || request.headers.get('sec-fetch-site'));
        if (hasOriginOrFetchSite && !sameOriginCsrfOk(request, url)) {
          throw new CloudError('E_FORBIDDEN', 'CSRF verification failed for session login.', 403);
        }
        if (!ct.includes('application/json')) {
          throw new CloudError('E_UNSUPPORTED', 'Content-Type: application/json required.', 415);
        }
        const { data } = await readJsonBody(request, 64 * 1024);
        const authHeader = request.headers.get('authorization') || '';
        const token = authHeader.toLowerCase().startsWith('bearer ') ? authHeader.slice(7).trim() : String(data.token || '').trim();
        const identity = await verifySupabaseToken(cfg, token);
        const user = await ensureUser(cfg, identity);
        return jsonResponse({ success: true, user }, 200, {
          'Set-Cookie': buildSessionCookie(token, cfg.sessionTtlSeconds, secure),
          'Cache-Control': 'no-store',
        });
      }
      throw new CloudError('E_INVALID_ARG', 'Method không hỗ trợ.', 405);
    }

    // Public community & asset routes
    if (method === 'GET' && path === '/api/cloud/community') {
      const cat = (url.searchParams.get('category') || 'all').trim().toLowerCase();
      const q = (url.searchParams.get('q') || '').trim().toLowerCase();
      const limit = Math.max(1, Math.min(100, parseIntEnv(url.searchParams.get('limit'), 48)));
      const offset = Math.max(0, parseIntEnv(url.searchParams.get('offset'), 0));
      let viewerId = null;
      try { viewerId = (await authenticateRequest(request, url, cfg)).id; } catch { viewerId = null; }
      const params = new URLSearchParams({
        public: 'eq.true',
        select: 'id,user_id,name,title,category,tags,description,author_name,thumb_path,content_type,size_bytes,public,storage_path,created_at',
        order: 'created_at.desc',
        limit: String(q ? 200 : limit),
        offset: q ? '0' : String(offset),
      });
      if (cat && cat !== 'all') params.set('category', `eq.${validateCategory(cat)}`);
      const rows = await sbFetch(cfg, 'GET', `/rest/v1/cloud_assets?${params.toString()}`);
      let items = (Array.isArray(rows) ? rows : []).map((r) => mapAssetRow(r, viewerId, false));
      if (q) {
        items = items
          .filter((it) => `${it.title} ${it.name} ${it.description} ${it.authorName} ${it.tags.join(' ')}`.toLowerCase().includes(q))
          .slice(offset, offset + limit);
      }
      return jsonResponse({ success: true, items });
    }
    const pubAssetMatch = path.match(ROUTE_PUBLIC_ASSET);
    if (method === 'GET' && pubAssetMatch) {
      return await handlePublicAssetOrThumb(pubAssetMatch[1], 'asset', cfg, env);
    }
    const pubThumbMatch = path.match(ROUTE_PUBLIC_THUMB);
    if (method === 'GET' && pubThumbMatch) {
      return await handlePublicAssetOrThumb(pubThumbMatch[1], 'thumb', cfg, env);
    }

    // Authenticated routes below
    const identity = await authenticateRequest(request, url, cfg);
    if (method === 'POST' && path === '/api/cloud/me/delete') {
      return await deleteAccount(request, cfg, env, identity, secure);
    }
    const user = await ensureUser(cfg, identity);

    if (method === 'POST' && path === '/api/cloud/ai/chat') {
      return await handleAiChat(request, env, cfg, user);
    }
    if (method === 'GET' && path === '/api/cloud/me') {
      const statsRaw = (await sbRpc(cfg, 'cloud_stats', { p_user_id: user.id })) || {};
      return jsonResponse({
        success: true,
        user,
        provider: 'supabase',
        storage: env?.HUNGER_ASSETS ? 'cloudflare-r2' : 'supabase',
        limits: {
          maxProjectBytes: cfg.maxProjectBytes,
          maxAssetBytes: cfg.maxAssetBytes,
          maxProjects: cfg.maxProjects,
          maxAssets: cfg.maxAssets,
          maxTotalBytes: cfg.maxTotalBytes,
        },
        costs: cfg.costs,
        stats: {
          projects: Number(statsRaw.projects) || 0,
          assets: Number(statsRaw.assets) || 0,
          usedBytes: Number(statsRaw.used_bytes) || 0,
          maxTotalBytes: cfg.maxTotalBytes,
        },
        plans: cfg.plans,
      });
    }
    if (method === 'GET' && path === '/api/cloud/me/export') {
      const [statsRaw, projects, assets, ledger, payments] = await Promise.all([
        sbRpc(cfg, 'cloud_stats', { p_user_id: user.id }),
        sbFetch(cfg, 'GET', `/rest/v1/cloud_projects?user_id=eq.${encodeURIComponent(user.id)}&select=*&order=updated_at.desc&limit=500`),
        sbFetch(cfg, 'GET', `/rest/v1/cloud_assets?user_id=eq.${encodeURIComponent(user.id)}&select=id,name,title,category,description,size_bytes,public,created_at&order=created_at.desc&limit=500`),
        sbFetch(cfg, 'GET', `/rest/v1/cloud_ledger?user_id=eq.${encodeURIComponent(user.id)}&select=delta,reason,ref,balance_after,created_at&order=id.desc&limit=200`),
        sbFetch(cfg, 'GET', `/rest/v1/cloud_payments?user_id=eq.${encodeURIComponent(user.id)}&select=*&order=created_at.desc&limit=100`),
      ]);
      const archive = {
        exportedAt: new Date().toISOString(),
        user,
        stats: { projects: Number(statsRaw?.projects) || 0, assets: Number(statsRaw?.assets) || 0, usedBytes: Number(statsRaw?.used_bytes) || 0, maxTotalBytes: cfg.maxTotalBytes },
        projects: (projects || []).map((r) => ({ id: r.id, name: r.name, sizeBytes: Number(r.size_bytes) || 0, createdAt: r.created_at, updatedAt: r.updated_at, data: r.data })),
        assets: (assets || []).map((r) => ({ id: r.id, name: r.name, title: r.title, category: r.category, description: r.description, sizeBytes: Number(r.size_bytes) || 0, public: Boolean(r.public), createdAt: r.created_at })),
        ledger: (ledger || []).map((r) => ({ delta: Number(r.delta) || 0, reason: r.reason, ref: r.ref, balanceAfter: Number(r.balance_after) || 0, createdAt: r.created_at })),
        payments: (payments || []).map(mapPaymentRow),
      };
      return jsonResponse(archive, 200, {
        'Content-Disposition': 'attachment; filename="hunger-data.json"',
        'Cache-Control': 'no-store',
      });
    }
    if (method === 'GET' && path === '/api/cloud/credits') {
      const [credits, rows] = await Promise.all([
        sbRpc(cfg, 'cloud_balance', { p_user_id: user.id }),
        sbFetch(cfg, 'GET', `/rest/v1/cloud_ledger?user_id=eq.${encodeURIComponent(user.id)}&select=delta,reason,ref,balance_after,created_at&order=id.desc&limit=50`),
      ]);
      return jsonResponse({
        success: true,
        credits: Number(credits) || 0,
        ledger: (rows || []).map((r) => ({ delta: Number(r.delta) || 0, reason: r.reason || '', ref: r.ref || '', balanceAfter: Number(r.balance_after) || 0, createdAt: r.created_at })),
      });
    }
    if (method === 'GET' && path === '/api/cloud/plans') {
      return jsonResponse({ success: true, plans: cfg.plans, costs: cfg.costs, providers: { sepay: cfg.sepay.ready, lemonsqueezy: cfg.lemon.ready } });
    }
    if (method === 'GET' && path === '/api/cloud/projects') {
      const rows = await sbFetch(cfg, 'GET', `/rest/v1/cloud_projects?user_id=eq.${encodeURIComponent(user.id)}&select=id,name,size_bytes,created_at,updated_at&order=updated_at.desc`);
      return jsonResponse({
        success: true,
        projects: (rows || []).map((r) => ({ id: r.id, name: r.name || '', sizeBytes: Number(r.size_bytes) || 0, createdAt: r.created_at, updatedAt: r.updated_at })),
      });
    }
    if (method === 'POST' && path === '/api/cloud/projects') {
      const { data } = await readJsonBody(request, cfg.maxProjectBytes + 65536);
      if (!data.data || typeof data.data !== 'object') throw new CloudError('E_INVALID_ARG', 'Thiếu dữ liệu dự án.', 400);
      const serialized = JSON.stringify(data.data);
      const sizeBytes = new TextEncoder().encode(serialized).byteLength;
      if (sizeBytes > cfg.maxProjectBytes) throw new CloudError('E_TOO_LARGE', 'Dự án vượt giới hạn dung lượng.', 413);
      const projectId = data.id ? String(data.id).trim() : crypto.randomUUID();
      if (!SAFE_ID_RE.test(projectId)) throw new CloudError('E_INVALID_ARG', 'projectId không hợp lệ.', 400);
      const name = safeName(data.name, 'Dự án không tên');
      if (data.overwrite !== undefined && typeof data.overwrite !== 'boolean') {
        throw new CloudError('E_INVALID_ARG', 'Trường overwrite phải là boolean.', 400);
      }
      if (data.expectedUpdatedAt !== undefined && (typeof data.expectedUpdatedAt !== 'string' || !data.expectedUpdatedAt.trim())) {
        throw new CloudError('E_INVALID_ARG', 'Trường expectedUpdatedAt không hợp lệ.', 400);
      }
      const existingRows = await sbFetch(cfg, 'GET', `/rest/v1/cloud_projects?id=eq.${encodeURIComponent(projectId)}&select=id,user_id,size_bytes,created_at,updated_at&limit=1`);
      const existing = Array.isArray(existingRows) ? existingRows[0] : null;
      if (existing && existing.user_id !== user.id) throw new CloudError('E_NOT_FOUND', 'Không tìm thấy dự án.', 404);
      if (data.id && !existing) throw new CloudError('E_NOT_FOUND', 'Không tìm thấy dự án.', 404);
      if (existing && data.overwrite !== true) {
        throw new CloudError('E_CONFLICT', 'Truyền overwrite:true để ghi đè.', 409);
      }
      if (!data.id && (data.overwrite || data.expectedUpdatedAt)) throw new CloudError('E_INVALID_ARG', 'Thiếu projectId.', 400);
      // PostgREST returns timestamptz with +00:00, JS uses Z. Compare instants at the write boundary.
      if (existing && (!data.expectedUpdatedAt || !Number.isFinite(Date.parse(data.expectedUpdatedAt)) ||
          Date.parse(existing.updated_at) !== Date.parse(data.expectedUpdatedAt))) {
        throw new CloudError('E_CONFLICT', 'Dự án đã thay đổi trên server. Tải lại trước khi ghi đè.', 409);
      }
      const statsRaw = (await sbRpc(cfg, 'cloud_stats', { p_user_id: user.id })) || {};
      const used = (Number(statsRaw.used_bytes) || 0) - (existing ? Number(existing.size_bytes) || 0 : 0);
      if (!existing && (Number(statsRaw.projects) || 0) >= cfg.maxProjects) throw new CloudError('E_QUOTA', 'Đã đạt số dự án tối đa.', 413);
      if (used + sizeBytes > cfg.maxTotalBytes) throw new CloudError('E_QUOTA', 'Vượt hạn mức dung lượng Cloud.', 413);
      const cost = cfg.costs.save_project;
      const chargeKey = `save:${projectId}:${crypto.randomUUID()}`;
      const balance = cost > 0
        ? Number(await sbRpc(cfg, 'cloud_charge', { p_user_id: user.id, p_amount: cost, p_reason: 'save_project', p_ref: projectId, p_key: chargeKey }))
        : Number(await sbRpc(cfg, 'cloud_balance', { p_user_id: user.id }));
      const now = new Date(existing ? Math.max(Date.now(), Date.parse(existing.updated_at) + 1) : Date.now()).toISOString();
      const refundCharge = async () => {
        if (cost > 0) {
          try { await sbRpc(cfg, 'cloud_credit', { p_user_id: user.id, p_amount: cost, p_reason: 'refund_save_failed', p_ref: projectId, p_key: `refund:${chargeKey}` }); } catch {}
        }
      };
      try {
        if (!existing) {
          const row = { id: projectId, user_id: user.id, name, data: data.data, size_bytes: sizeBytes, created_at: now, updated_at: now };
          await sbFetch(cfg, 'POST', '/rest/v1/cloud_projects', { body: row, prefer: 'return=minimal' });
        } else {
          const filter = `id=eq.${encodeURIComponent(projectId)}&user_id=eq.${encodeURIComponent(user.id)}&updated_at=eq.${encodeURIComponent(existing.updated_at)}`;
          const patched = await sbFetch(cfg, 'PATCH', `/rest/v1/cloud_projects?${filter}`, {
            body: { name, data: data.data, size_bytes: sizeBytes, updated_at: now },
            prefer: 'return=representation',
          });
          if (!Array.isArray(patched) || patched.length === 0) {
            throw new CloudError('E_CONFLICT', 'Dự án đã thay đổi đồng thời. Hãy tải lại trước khi ghi đè.', 409);
          }
        }
      } catch (err) {
        await refundCharge();
        throw err;
      }
      return jsonResponse({
        success: true,
        created: !existing,
        project: { id: projectId, name, sizeBytes, createdAt: existing?.created_at || now, updatedAt: now, objectCount: Array.isArray(data.data.objects) ? data.data.objects.length : 0, credits: balance },
      });
    }
    const projMatch = path.match(ROUTE_PROJECT);
    if (projMatch) {
      const [, projectId, del] = projMatch;
      if (del) {
        if (method !== 'POST') throw new CloudError('E_INVALID_ARG', 'Method không hỗ trợ.', 405);
        await sbFetch(cfg, 'DELETE', `/rest/v1/cloud_projects?id=eq.${encodeURIComponent(projectId)}&user_id=eq.${encodeURIComponent(user.id)}`, { prefer: 'return=minimal' });
        return jsonResponse({ success: true });
      }
      if (method === 'GET') {
        const rows = await sbFetch(cfg, 'GET', `/rest/v1/cloud_projects?id=eq.${encodeURIComponent(projectId)}&user_id=eq.${encodeURIComponent(user.id)}&select=*&limit=1`);
        const row = Array.isArray(rows) ? rows[0] : null;
        if (!row) throw new CloudError('E_NOT_FOUND', 'Không tìm thấy dự án.', 404);
        return jsonResponse({ success: true, project: { id: row.id, name: row.name, sizeBytes: Number(row.size_bytes) || 0, createdAt: row.created_at, updatedAt: row.updated_at, data: row.data || {} } });
      }
      throw new CloudError('E_INVALID_ARG', 'Method không hỗ trợ.', 405);
    }

    if (method === 'GET' && path === '/api/cloud/assets') {
      const rows = await sbFetch(cfg, 'GET', `/rest/v1/cloud_assets?user_id=eq.${encodeURIComponent(user.id)}&select=id,user_id,name,title,category,tags,description,author_name,thumb_path,content_type,size_bytes,public,storage_path,created_at&order=created_at.desc`);
      return jsonResponse({ success: true, assets: (rows || []).map((r) => mapAssetRow(r, user.id, false)) });
    }
    if (method === 'POST' && path === '/api/cloud/assets') {
      const useR2 = Boolean(env?.HUNGER_ASSETS);
      const { data } = await readJsonBody(request, Math.ceil(cfg.maxAssetBytes * 1.38) + 65536);
      const glbBytes = validateGlbBytes(base64ToBytes(data.dataBase64 || data.fileData));
      if (glbBytes.byteLength > cfg.maxAssetBytes) throw new CloudError('E_TOO_LARGE', 'GLB vượt giới hạn dung lượng.', 413);
      const thumbBytes = data.thumbnailBase64 ? validatePngBytes(base64ToBytes(data.thumbnailBase64)) : null;

      let fileName = safeName(data.fileName, 'model.glb');
      if (!fileName.toLowerCase().endsWith('.glb')) fileName += '.glb';
      const assetId = crypto.randomUUID();
      const storagePath = useR2 ? `user_uploads/${user.id}/${assetId}.glb` : `${user.id}/${assetId}.glb`;
      const thumbPath = thumbBytes ? (useR2 ? `user_uploads/${user.id}/${assetId}.png` : `${user.id}/${assetId}.png`) : '';
      if (data.public !== undefined && typeof data.public !== 'boolean') {
        throw new CloudError('E_INVALID_ARG', 'Trường public phải là boolean (true/false).', 400);
      }
      const isPublic = data.public === true;
      const cost = cfg.costs.upload_asset;
      const chargeKey = `asset:${assetId}:${crypto.randomUUID()}`;

      // Atomic quota + credit + DB row reservation via Postgres RPC
      const reserved = await sbRpc(cfg, 'cloud_reserve_asset', {
        p_user_id: user.id,
        p_asset_id: assetId,
        p_name: fileName,
        p_title: safeName(data.title, fileName.replace(/\.glb$/i, '')),
        p_category: validateCategory(data.category),
        p_tags: validateTags(data.tags),
        p_description: String(data.description || '').trim().slice(0, 500),
        p_author_name: safeName(data.authorName, authorDisplayName(user.email)).slice(0, 40),
        p_thumb_path: thumbPath,
        p_content_type: 'model/gltf-binary',
        p_size_bytes: glbBytes.byteLength,
        p_storage_path: storagePath,
        p_public: isPublic,
        p_max_assets: cfg.maxAssets,
        p_max_total_bytes: cfg.maxTotalBytes,
        p_cost: cost,
        p_charge_key: chargeKey,
      });

      try {
        if (useR2) {
          await env.HUNGER_ASSETS.put(storagePath, glbBytes, { httpMetadata: { contentType: 'model/gltf-binary' } });
          if (thumbBytes && thumbPath) {
            await env.HUNGER_ASSETS.put(thumbPath, thumbBytes, { httpMetadata: { contentType: 'image/png' } });
          }
        } else {
          await sbStorageUpload(cfg, storagePath, glbBytes, 'model/gltf-binary');
          if (thumbBytes && thumbPath) {
            await sbStorageUpload(cfg, thumbPath, thumbBytes, 'image/png');
          }
        }
      } catch (err) {
        try { await sbFetch(cfg, 'DELETE', `/rest/v1/cloud_assets?id=eq.${encodeURIComponent(assetId)}&user_id=eq.${encodeURIComponent(user.id)}`, { prefer: 'return=minimal' }); } catch {}
        if (useR2) {
          try { await env.HUNGER_ASSETS.delete(storagePath); if (thumbPath) await env.HUNGER_ASSETS.delete(thumbPath); } catch {}
        } else {
          await sbStorageDelete(cfg, [storagePath, thumbPath]);
        }
        if (cost > 0) {
          try { await sbRpc(cfg, 'cloud_credit', { p_user_id: user.id, p_amount: cost, p_reason: 'refund_upload_failed', p_ref: assetId, p_key: `refund:${chargeKey}` }); } catch {}
        }
        throw new CloudError('E_PROVIDER', `Lưu tệp lên Storage thất bại: ${err?.message || err}`, 502);
      }

      const row = {
        id: assetId, user_id: user.id, name: fileName,
        title: safeName(data.title, fileName.replace(/\.glb$/i, '')),
        category: validateCategory(data.category), tags: validateTags(data.tags),
        description: String(data.description || '').trim().slice(0, 500),
        author_name: safeName(data.authorName, authorDisplayName(user.email)).slice(0, 40),
        thumb_path: thumbPath, content_type: 'model/gltf-binary', size_bytes: glbBytes.byteLength,
        storage_path: storagePath, public: isPublic, created_at: reserved?.created_at || new Date().toISOString(),
      };
      return jsonResponse({ success: true, asset: { ...mapAssetRow(row, user.id, true), credits: Number(reserved?.credits) || 0 } });
    }

    const assetMatch = path.match(ROUTE_ASSET);
    if (assetMatch) {
      const [, assetId, action] = assetMatch;
      const rows = await sbFetch(cfg, 'GET', `/rest/v1/cloud_assets?id=eq.${encodeURIComponent(assetId)}&user_id=eq.${encodeURIComponent(user.id)}&select=*&limit=1`);
      const row = Array.isArray(rows) ? rows[0] : null;
      if (!row) throw new CloudError('E_NOT_FOUND', 'Không tìm thấy tệp.', 404);
      if (action === '/delete') {
        if (method !== 'POST') throw new CloudError('E_INVALID_ARG', 'Method không hỗ trợ.', 405);
        await sbFetch(cfg, 'DELETE', `/rest/v1/cloud_assets?id=eq.${encodeURIComponent(assetId)}&user_id=eq.${encodeURIComponent(user.id)}`, { prefer: 'return=minimal' });
        if (env?.HUNGER_ASSETS) {
          for (const k of [row.storage_path, row.thumb_path]) {
            if (k) { try { await env.HUNGER_ASSETS.delete(k.startsWith('user_uploads/') ? k : `user_uploads/${k}`); } catch {} }
          }
        } else {
          await sbStorageDelete(cfg, [row.storage_path, row.thumb_path]);
        }
        return jsonResponse({ success: true });
      }
      if (action === '/download' && method === 'GET') {
        if (env?.HUNGER_ASSETS && row.storage_path) {
          const r2Key = row.storage_path.startsWith('user_uploads/') ? row.storage_path : `user_uploads/${row.storage_path}`;
          const obj = await env.HUNGER_ASSETS.get(r2Key);
          if (obj) {
            return new Response(obj.body, {
              status: 200,
              headers: {
                'Content-Type': row.content_type || 'model/gltf-binary',
                'X-Content-Type-Options': 'nosniff',
                'Cache-Control': 'private, no-store',
              },
            });
          }
        }
        const signed = await sbSignedUrl(cfg, row.storage_path, 120);
        return Response.redirect(signed, 302);
      }
      if (!action && method === 'GET') {
        return jsonResponse({ success: true, asset: mapAssetRow(row, user.id, true) });
      }
      throw new CloudError('E_INVALID_ARG', 'Method không hỗ trợ.', 405);
    }

    if (method === 'GET' && path === '/api/cloud/payments') {
      const rows = await sbFetch(cfg, 'GET', `/rest/v1/cloud_payments?user_id=eq.${encodeURIComponent(user.id)}&select=*&order=created_at.desc&limit=30`);
      return jsonResponse({ success: true, payments: (rows || []).map(mapPaymentRow) });
    }
    const payMatch = path.match(ROUTE_PAYMENT);
    if (method === 'GET' && payMatch) {
      const code = payMatch[1].toUpperCase();
      const rows = await sbFetch(cfg, 'GET', `/rest/v1/cloud_payments?code=eq.${encodeURIComponent(code)}&user_id=eq.${encodeURIComponent(user.id)}&select=*&limit=1`);
      const row = Array.isArray(rows) ? rows[0] : null;
      if (!row) throw new CloudError('E_NOT_FOUND', 'Không tìm thấy giao dịch.', 404);
      const credits = Number(await sbRpc(cfg, 'cloud_balance', { p_user_id: user.id })) || 0;
      return jsonResponse({ success: true, payment: mapPaymentRow(row), credits });
    }
    if (method === 'POST' && path === '/api/cloud/checkout') {
      await checkEdgeRateLimit(request, env, 'checkout', user, 10);
      const { data } = await readJsonBody(request, 16 * 1024);
      const plan = cfg.plans.find((p) => p.id === String(data.plan || '').trim().toLowerCase());
      if (!plan) throw new CloudError('E_INVALID_ARG', 'Gói credit không hợp lệ.', 400);
      const provider = String(data.provider || 'sepay').trim().toLowerCase();
      if (provider !== 'sepay' && provider !== 'lemonsqueezy') throw new CloudError('E_INVALID_ARG', 'Cổng thanh toán không hợp lệ.', 400);
      if (provider === 'sepay' && !cfg.sepay.ready) throw new CloudError('E_PROVIDER', 'SePay/VietQR chưa được cấu hình.', 503);
      if (provider === 'lemonsqueezy' && !cfg.lemon.ready) throw new CloudError('E_PROVIDER', 'LemonSqueezy chưa được cấu hình.', 503);

      const price = provider === 'sepay'
        ? { currency: 'VND', minimum_amount: plan.priceVnd, variant_id: '' }
        : cfg.lemon.offers.get(plan.id);
      if (!price) throw new CloudError('E_PROVIDER', 'Chưa cấu hình giá và variant cho gói này.', 503);

      const paymentId = crypto.randomUUID();
      const code = generatePaymentCode();
      const now = new Date().toISOString();
      const expiresAt = new Date(Date.now() + cfg.paymentTtlSeconds * 1000).toISOString();
      await sbFetch(cfg, 'POST', '/rest/v1/cloud_payments', {
        body: {
          id: paymentId, user_id: user.id, provider, plan_id: plan.id, code,
          amount_vnd: plan.priceVnd, credits: plan.credits, status: 'pending',
          ...price, created_at: now, expires_at: expiresAt,
        },
        prefer: 'return=minimal',
      });
      const payment = { id: paymentId, code, provider, planId: plan.id, amountVnd: plan.priceVnd, credits: plan.credits, status: 'pending', createdAt: now, expiresAt, paidAt: null };
      let checkout;
      if (provider === 'sepay') {
        const qs = new URLSearchParams({ amount: String(plan.priceVnd), addInfo: code, accountName: cfg.sepay.holder });
        const tpl = ['compact', 'compact2', 'qr_only', 'print'].includes(cfg.sepay.qrTemplate) ? cfg.sepay.qrTemplate : 'compact2';
        checkout = {
          type: 'vietqr', provider: 'sepay', code, amountVnd: plan.priceVnd, credits: plan.credits,
          bank: cfg.sepay.bank, account: cfg.sepay.account, holder: cfg.sepay.holder,
          transferContent: code,
          qrUrl: `https://img.vietqr.io/image/${encodeURIComponent(cfg.sepay.bank)}-${encodeURIComponent(cfg.sepay.account)}-${tpl}.png?${qs}`,
          expiresInSeconds: cfg.paymentTtlSeconds, expiresAt,
        };
      } else {
        const resp = await fetch('https://api.lemonsqueezy.com/v1/checkouts', {
          method: 'POST',
          headers: {
            Accept: 'application/vnd.api+json', 'Content-Type': 'application/vnd.api+json',
            Authorization: `Bearer ${cfg.lemon.apiKey}`, 'User-Agent': 'HungerStudio/2.0',
          },
          body: JSON.stringify({
            data: {
              type: 'checkouts',
              attributes: {
                checkout_data: { email: user.email, custom: { payment_code: code } },
                product_options: { name: `Hunger — ${plan.credits} credits`, redirect_url: `${url.origin}/?cloud=paid&code=${encodeURIComponent(code)}` },
              },
              relationships: {
                store: { data: { type: 'stores', id: cfg.lemon.storeId } },
                variant: { data: { type: 'variants', id: price.variant_id } },
              },
            },
          }),
        });
        const lsData = await resp.json().catch(() => null);
        const checkoutUrl = lsData?.data?.attributes?.url;
        if (!resp.ok || !String(checkoutUrl || '').startsWith('https://')) {
          throw new CloudError('E_PROVIDER', `LemonSqueezy trả HTTP ${resp.status}.`, 502);
        }
        checkout = { type: 'checkout_url', provider: 'lemonsqueezy', code, amountVnd: plan.priceVnd, credits: plan.credits, checkoutUrl };
      }
      return jsonResponse({ success: true, payment, checkout, providers: { sepay: cfg.sepay.ready, lemonsqueezy: cfg.lemon.ready } });
    }

    throw new CloudError('E_NOT_FOUND', 'Endpoint cloud không tồn tại.', 404);
  } catch (err) {
    if (err instanceof CloudError) return err.toResponse();
    return jsonResponse({ success: false, error: { code: 'E_INTERNAL', message: 'Cloud request failed.', hint: '' } }, 500, { 'Cache-Control': 'no-store' });
  }
}

export const __cloudBffInternals = {
  hmacSha256Hex,
  timingSafeEqualStr,
  validateGlbBytes,
  validatePngBytes,
  sanitizeFeedbackText,
  clearAuthSettingsCache: () => SUPABASE_AUTH_SETTINGS_CACHE.clear(),
};

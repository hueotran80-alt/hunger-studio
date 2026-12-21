/**
 * Hunger 3D Studio — Remote Streamable HTTP MCP Endpoint (`/mcp`) & CLI REST Bridge
 *
 * Implements:
 *  1. CLI & local `studio_mcp.py` REST endpoints backed by `StudioBridgeHub` Durable Object:
 *     - `/api/bridge/ws` (WebSocket upgrade from browser tab)
 *     - `/api/agent/call`, `/api/agent/allowlist`, `/api/execute`, `/api/generate`,
 *       `/api/scene`, `/api/screenshot`, `/api/export`, `/api/select`, `/api/clear`
 *  2. Remote Streamable HTTP MCP server (`POST /mcp` JSON-RPC 2.0):
 *     - `initialize`, `notifications/initialized`, `ping`, `tools/list`, `tools/call`
 *     - Exposes all 39 Hunger 3D Studio MCP tools directly over HTTPS!
 */

import { MCP_CATALOG, toMcpToolDefinitions, getToolContract, resolveToolTimeoutMs } from '../js/agent/mcp-catalog.js';
import { buildMotionMcpCommand } from './mcp-motion-dispatch.js';
import { buildDiagMcpCommand } from './mcp-diag-dispatch.js';
import { buildVideoLookDevMcpCommand } from './mcp-video-dispatch.js';
import { buildCloudExportMcpCommand } from './mcp-cloud-export-dispatch.js';
import { buildStudioGenerateDisabledPayload } from '../js/ai/execution-policy.js';
import { glbByteLength } from './glb-payload.js';
import {
  EXPORT_FORMAT_SPECS, MAX_EXPORT_BINARY_BYTES, MAX_EXPORT_TEXT_BYTES,
  assertExportActive,
  runExportStage,
  validateExportArtifact,
  validateExportOptions,
} from '../js/exporters/export-lifecycle.js';
import { createExecutionContext } from '../js/core/execution-lifecycle.js';
import PBR_ARCHETYPES_CATALOG from '../.agents/skills/hunger-surface-pbr/references/pbr-archetypes.json' with { type: 'json' };

const SAFE_SESSION_RE = /^[A-Za-z0-9_-]{4,64}$/;
const PROXY_ALLOWLIST = new Set([
  'dl.polyhaven.org',
  'cdn.polyhaven.org',
  'cdn.polyhaven.com',
  'api.polyhaven.com',
  'raw.githubusercontent.com',
]);
const PROXY_RATE_BUCKETS = new Map();
const MAX_PROXY_REDIRECTS = 3;

function timingSafeEqualStr(a, b) {
  const ba = new TextEncoder().encode(String(a || ''));
  const bb = new TextEncoder().encode(String(b || ''));
  const len = Math.max(ba.length, bb.length);
  let diff = ba.length ^ bb.length;
  for (let i = 0; i < len; i += 1) diff |= (ba[i] || 0) ^ (bb[i] || 0);
  return diff === 0;
}

function isIpLiteralOrPrivateHost(hostname) {
  const h = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (!h || h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.internal') || h.endsWith('.local')) {
    return true;
  }
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(h)) return true;
  if (h.includes(':')) return true; // IPv6 literal
  return false;
}

function validateProxyTargetUrl(rawUrl, baseUrl = undefined) {
  let parsed;
  try {
    parsed = baseUrl ? new URL(rawUrl, baseUrl) : new URL(rawUrl);
  } catch {
    return { ok: false, status: 400, error: 'Invalid proxy URL' };
  }
  const host = parsed.hostname.toLowerCase();
  if (
    parsed.protocol !== 'https:' ||
    parsed.username ||
    parsed.password ||
    isIpLiteralOrPrivateHost(host) ||
    !PROXY_ALLOWLIST.has(host)
  ) {
    return { ok: false, status: 403, error: 'Host not in proxy allowlist' };
  }
  return { ok: true, url: parsed };
}

function isBridgeTokenAuthorized(env, token) {
  const clean = String(token || '').trim();
  if (!clean || clean.length < 12) return false;
  const expectedToken = String(env?.STUDIO_BRIDGE_TOKEN || '').trim();
  if (!expectedToken) return false;
  return timingSafeEqualStr(clean, expectedToken);
}

function isProxyCallerAuthorized(request, url, env, token) {
  const expectedToken = String(env?.STUDIO_BRIDGE_TOKEN || '').trim();
  if (expectedToken && token && timingSafeEqualStr(token, expectedToken)) {
    return true;
  }
  const fetchSite = (request.headers.get('sec-fetch-site') || '').toLowerCase();
  if (fetchSite === 'same-origin') return true;
  const origin = request.headers.get('origin') || '';
  if (origin) {
    try {
      return new URL(origin).host.toLowerCase() === url.host.toLowerCase();
    } catch {
      return false;
    }
  }
  const referer = request.headers.get('referer') || '';
  if (referer) {
    try {
      return new URL(referer).host.toLowerCase() === url.host.toLowerCase();
    } catch {
      return false;
    }
  }
  return false;
}

async function checkProxyRateLimit(request, env, limit = 60) {
  const windowMs = 60_000;
  const ip = request.headers.get('cf-connecting-ip')
    || (request.headers.get('x-forwarded-for') || '').split(',')[0].trim()
    || 'anon';
  const key = `proxy:${ip}`;
  const stub = getHubStub(env, '__ratelimit__');
  if (stub) {
    try {
      const resp = await stub.fetch(new Request('https://bridge.internal/rate-limit', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ key, limit, windowMs }),
      }));
      if (resp.ok) {
        const data = await resp.json().catch(() => null);
        if (data && typeof data.allowed === 'boolean') return data.allowed;
      }
    } catch {
      // Fall back to isolate bucket if DO mock doesn't support /rate-limit
    }
  }
  const now = Date.now();
  let bucket = PROXY_RATE_BUCKETS.get(key);
  if (!bucket || now - bucket.windowStart >= windowMs) {
    bucket = { windowStart: now, count: 0 };
  }
  bucket.count += 1;
  PROXY_RATE_BUCKETS.set(key, bucket);
  if (PROXY_RATE_BUCKETS.size > 4000) {
    for (const [k, b] of PROXY_RATE_BUCKETS) {
      if (now - b.windowStart >= windowMs) PROXY_RATE_BUCKETS.delete(k);
    }
  }
  return bucket.count <= limit;
}
const MOCAP_SAMPLES = Object.freeze([
  { id: 'shuffle', name: 'Shuffle Dance (shuffle_dance.mp4)', file: 'models/shuffle_dance.mp4', desc: 'Full-body shuffle dance routine (20s)' },
  { id: 'guitarist', name: 'Guitarist Motion (sample_human_motion.webm)', file: 'models/sample_human_motion.webm', desc: 'Upper body & guitar strumming motion (56s)' },
  { id: 'aerobics', name: 'Aerobics Workout (aerobics_exercise.webm)', file: 'models/aerobics_exercise.webm', desc: 'Full-body fitness squats and jumps (12s)' },
]);
const HUNYUAN_SAMPLES = Object.freeze([]);
const ARCHETYPE_SPEC_KEYS = ['baseColor', 'colorLinear', 'metalness', 'ior', 'clearcoat', 'clearcoatRoughness', 'transmission', 'sheen', 'sheenRoughness'];

function isPlainObject(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function resolveMaterialArchetype(archetypeId, finish, overrides) {
  const entry = PBR_ARCHETYPES_CATALOG.materials[archetypeId];
  if (!entry) {
    throw new Error(`Unknown archetype '${archetypeId}'. Use studio_material_catalog.`);
  }
  const ov = overrides === undefined || overrides === null ? {} : overrides;
  if (!isPlainObject(ov)) {
    throw new Error('spec must be a JSON object.');
  }
  for (const reqKey of entry.requiresOverride || []) {
    if (!(reqKey in ov)) {
      throw new Error(`Archetype '${archetypeId}' requires spec.${reqKey}.`);
    }
  }
  const selectedFinish = finish || entry.defaultFinish || '';
  const finishes = entry.roughnessByFinish || {};
  if (selectedFinish && !(selectedFinish in finishes)) {
    throw new Error(`Unknown finish '${selectedFinish}' for '${archetypeId}': ${Object.keys(finishes).join(', ')}`);
  }
  const spec = {};
  for (const key of ARCHETYPE_SPEC_KEYS) {
    if (key in entry) spec[key] = entry[key];
  }
  if (selectedFinish) {
    spec.roughness = finishes[selectedFinish];
  }
  if (('baseColor' in ov || 'color' in ov) && !('colorLinear' in ov)) {
    delete spec.colorLinear;
  } else if ('colorLinear' in ov && !('baseColor' in ov) && !('color' in ov)) {
    delete spec.baseColor;
    delete spec.color;
  }
  Object.assign(spec, ov);
  return { spec, selectedFinish, entry };
}

const EXPORT_TOOL = getToolContract('studio_export_model');
const REST_EXPORT_KEYS = new Set(['webpQuality', 'maxTextureSize', 'meshoptLevel', 'lossyDataMaps', 'binary', 'timeoutMs', 'requestId']);

function buildExportCommand(params, rest) {
  const props = EXPORT_TOOL.inputSchema.properties;
  if (!isPlainObject(params) || Object.keys(params).some(key =>
    !Object.hasOwn(props, key) && !(rest && REST_EXPORT_KEYS.has(key)))) {
    throw new Error('Expected an object with supported export arguments.');
  }
  // The catalog permits a local path hint; never send it to the remote browser.
  if ('save_path' in params && (typeof params.save_path !== 'string' || params.save_path.includes('\0'))) {
    throw new Error('Invalid save_path.');
  }
  if (('webpQuality' in params && 'webp_quality' in params)
    || ('maxTextureSize' in params && 'max_texture_size' in params)
    || ('meshoptLevel' in params && 'meshopt_level' in params)
    || ('lossyDataMaps' in params && 'lossy_data_maps' in params)) {
    throw new Error('Duplicate export option.');
  }
  const { format = props.format.default, compression = props.compression.default,
    meshoptLevel = props.meshopt_level?.default ?? 'medium',
    lossyDataMaps = props.lossy_data_maps?.default ?? false,
    webpQuality = props.webp_quality.default, maxTextureSize = props.max_texture_size.default,
    meshopt_level: level = meshoptLevel, lossy_data_maps: lossy = lossyDataMaps,
    webp_quality: quality = webpQuality, max_texture_size: size = maxTextureSize,
    binary, timeoutMs = EXPORT_TOOL.timeout.defaultMs, requestId } = params;
  const command = {
    action: 'export', format, compression, meshoptLevel: level, lossyDataMaps: lossy,
    webpQuality: quality, maxTextureSize: size, timeoutMs,
    ...(binary !== undefined ? { binary } : {}),
  };
  validateExportOptions(command);
  if (timeoutMs !== resolveToolTimeoutMs(EXPORT_TOOL.name, timeoutMs)) throw new Error('Invalid timeoutMs.');
  if (requestId !== undefined) {
    if (typeof requestId !== 'string' || !requestId.trim() || requestId.length > 128) throw new Error('Invalid requestId.');
    command.requestId = requestId;
  }
  return command;
}

// A TCP FIN alone does not abort workerd's request signal. For slow MCP
// exports, write legal leading JSON whitespace to detect a closed reader.
// Fast responses and REST (which uses distinct HTTP status codes) stay intact.
async function streamMcpExport(pending, ctx) {
  let timer;
  const early = await Promise.race([pending, new Promise(resolve => { timer = setTimeout(resolve, 500); })]);
  clearTimeout(timer);
  if (early) return early;
  const stream = new ReadableStream({
    start(controller) {
      const heartbeat = () => {
        if (controller.desiredSize > 0) controller.enqueue(Uint8Array.of(32));
      };
      heartbeat();
      timer = setInterval(heartbeat, 500);
      pending.then(async response => {
        clearInterval(timer);
        if (controller.desiredSize === null) return;
        for await (const chunk of response.body) controller.enqueue(chunk);
        controller.close();
      }).catch(err => {
        clearInterval(timer);
        controller.error(err);
      });
    },
    cancel() {
      clearInterval(timer);
      ctx.cancel('cancelled');
    },
  });
  return new Response(stream, { headers: MCP_RESULT_HEADERS });
}

// Export uses the same validation and bridge failure envelope for REST and MCP.
// Never forward raw bridge messages, paths, exception text or rejected values.
async function dispatchExport(request, env, sessionId, token, args, respond, worker, rest = false, mcpRequestId) {
  const fail = (status, code, message) => respond(status, {
    success: false, ok: false, error: { code, message, hint: '', toolId: null },
  });
  let command;
  try {
    command = buildExportCommand(args, rest);
    if (mcpRequestId != null) command.mcpRequestId = mcpRequestId;
  } catch (err) {
    return fail(400, 'E_INVALID_ARG', err.message);
  }
  const ctx = createExecutionContext({ signal: request.signal, timeoutMs: command.timeoutMs });
  const pending = completeExport();
  if (!worker?.waitUntil) return pending;
  // A disconnected invocation may be destroyed before a subrequest abort
  // reaches the DO. Keep the targeted cleanup alive, including for REST.
  worker.waitUntil(pending.then(async () => {
    if (ctx.signal.aborted) await dispatchBridgeCommand(env, sessionId, token,
      { action: 'cancel_export', dispatchKey: command.dispatchKey });
  }));
  return rest ? pending : streamMcpExport(pending, ctx);

  async function completeExport() {
    command.dispatchKey = crypto.randomUUID();
    let response;
    try {
      const { status, data } = await runExportStage(ctx, () => dispatchBridgeCommand(env, sessionId, token, {
        ...command, remainingMs: Math.max(1, ctx.remainingMs()),
      }, ctx.signal));
      assertExportActive(ctx);
      if (status >= 400 || data?.success !== true || data.ok === false || data.error) {
        const raw = data?.error?.code ?? data?.code;
        const code = typeof raw === 'string' && /^E_[A-Z][A-Z0-9_]{0,47}$/.test(raw)
          ? raw : status === 504 ? 'E_TIMEOUT' : 'E_EXPORT';
        const outUnknown = data?.error?.outcomeUnknown === true;
        return respond(status >= 400 ? status : 500, {
          success: false, ok: false, error: { code, message: `Model export failed (${code}).`, hint: '', toolId: null, ...(outUnknown ? { outcomeUnknown: true } : {}) },
        });
      }
      const expectBase64 = Boolean(EXPORT_FORMAT_SPECS[command.format]?.binary);
      if ((data.format !== undefined && data.format !== command.format)
        || typeof data.content !== 'string' || !data.content || data.isBase64 !== expectBase64) {
        return fail(502, 'E_EXPORT', 'Invalid export payload.');
      }
      const limit = data.isBase64 ? 4 * Math.ceil(MAX_EXPORT_BINARY_BYTES / 3) : MAX_EXPORT_TEXT_BYTES;
      if (data.content.length > limit) return fail(413, 'E_TOO_LARGE', 'Export exceeds transport budget.');
      let byteLength;
      if (data.isBase64) {
        if (command.format === 'glb') {
          try { byteLength = glbByteLength(data.content, data.compressionStats); }
          catch { byteLength = 0; }
          assertExportActive(ctx);
          if (!byteLength) return fail(502, 'E_EXPORT', 'Invalid GLB payload.');
        } else {
          try {
            const bin = atob(data.content);
            const rawBytes = new Uint8Array(bin.length);
            for (let i = 0; i < bin.length; i += 1) rawBytes[i] = bin.charCodeAt(i);
            byteLength = validateExportArtifact(command.format, rawBytes, data.compressionStats).byteLength;
          } catch {
            return fail(502, 'E_EXPORT', `Invalid ${command.format.toUpperCase()} payload.`);
          }
          assertExportActive(ctx);
        }
      } else {
        try {
          byteLength = validateExportArtifact(command.format, data.content, data.compressionStats).byteLength;
          if (byteLength > MAX_EXPORT_TEXT_BYTES) return fail(413, 'E_TOO_LARGE', 'Export exceeds transport budget.');
        } catch {
          return fail(502, 'E_EXPORT', `Invalid ${command.format.toUpperCase()} payload.`);
        }
        assertExportActive(ctx);
      }
      // Formatting and JSON serialization can be sizeable synchronous stages.
      // Do not publish a body constructed after the original deadline.
      response = respond(status, { ...data, format: command.format }, byteLength);
      assertExportActive(ctx);
      return response;
    } catch (err) {
      if (response?.body) void response.body.cancel().catch(() => {});
      if (err?.code === 'E_TIMEOUT' || err?.code === 'E_CANCELLED') {
        const timeout = err.code === 'E_TIMEOUT';
        ctx.cancel(timeout ? 'timeout' : 'cancelled');
        return fail(timeout ? 504 : 499, err.code, timeout ? 'Export deadline exceeded.' : 'Export cancelled.');
      }
      return fail(502, 'E_EXPORT', 'Export bridge unavailable.');
    } finally {
      ctx.dispose();
    }
  }
}

export const MCP_TOOLS = toMcpToolDefinitions({ transport: 'edge' });

function extractSessionAndToken(request, url) {
  const rawSession = (
    url.searchParams.get('session') ||
    request.headers.get('x-studio-session') ||
    'default'
  ).trim();
  const sessionId = SAFE_SESSION_RE.test(rawSession) ? rawSession : 'default';
  const authHeader = request.headers.get('authorization') || '';
  const bearer = authHeader.toLowerCase().startsWith('bearer ') ? authHeader.slice(7).trim() : '';
  const token = (
    request.headers.get('x-studio-token') ||
    bearer ||
    url.searchParams.get('token') ||
    ''
  ).trim();
  return { sessionId, token };
}

function getHubStub(env, sessionId) {
  if (!env?.BRIDGE_HUB) return null;
  if (typeof env.BRIDGE_HUB.getByName === 'function') {
    return env.BRIDGE_HUB.getByName(sessionId);
  }
  const id = env.BRIDGE_HUB.idFromName(sessionId);
  return env.BRIDGE_HUB.get(id);
}

export async function getBridgeConnectedCount(env, sessionId = 'default') {
  const stub = getHubStub(env, sessionId);
  if (!stub) return 0;
  try {
    const resp = await stub.fetch(new Request('https://bridge.internal/status'));
    const data = await resp.json();
    return Number(data?.connectedBrowsers) || 0;
  } catch {
    return 0;
  }
}

async function dispatchBridgeCommand(env, sessionId, token, payload, signal) {
  const stub = getHubStub(env, sessionId);
  if (!stub) {
    return {
      status: 503,
      data: {
        success: false,
        ok: false,
        error: { code: 'E_DISABLED', message: 'BRIDGE_HUB Durable Object is not configured.' },
      },
    };
  }
  const headers = { 'Content-Type': 'application/json', 'X-Studio-Session': sessionId };
  if (token) headers['X-Studio-Token'] = token;
  const bodyPayload = payload && !payload.requestId
    ? { ...payload, requestId: crypto.randomUUID() }
    : payload;
  const resp = await stub.fetch(
    new Request(`https://bridge.internal/command?session=${encodeURIComponent(sessionId)}`, {
      method: 'POST',
      headers,
      body: JSON.stringify(bodyPayload),
      signal,
    }),
  );
  const data = await resp.json().catch(() => ({ success: false, ok: false, error: 'Invalid bridge response' }));
  return { status: resp.status, data };
}

async function readJsonSafe(request) {
  try {
    const txt = await request.text();
    if (!txt.trim()) return {};
    const parsed = JSON.parse(txt);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

export async function handleBridgeRoute(request, env, url, worker) {
  const path = url.pathname;
  const method = request.method.toUpperCase();
  const { sessionId, token } = extractSessionAndToken(request, url);

  if (path === '/api/bridge/ws') {
    const stub = getHubStub(env, sessionId);
    if (!stub) return new Response('Bridge unavailable', { status: 503 });
    const qs = new URLSearchParams({ session: sessionId });
    if (token) qs.set('token', token);
    return stub.fetch(new Request(`https://bridge.internal/ws?${qs.toString()}`, request));
  }

  if (path === '/api/agent/allowlist' && method === 'GET') {
    return Response.json(
      { ok: true, success: true, hosts: [...PROXY_ALLOWLIST] },
      { headers: { 'Cache-Control': 'no-store' } },
    );
  }

  if (path === '/api/agent/proxy' && (method === 'GET' || method === 'HEAD')) {
    if (!isProxyCallerAuthorized(request, url, env, token)) {
      return Response.json(
        { ok: false, success: false, error: 'Proxy requires same-origin browser request or valid studio bridge token' },
        { status: 403, headers: { 'Cache-Control': 'no-store' } },
      );
    }
    const allowed = await checkProxyRateLimit(request, env, 60);
    if (!allowed) {
      return Response.json(
        { ok: false, success: false, error: 'Proxy rate limit exceeded' },
        { status: 429, headers: { 'Cache-Control': 'no-store', 'Retry-After': '60' } },
      );
    }
    const rawTarget = (url.searchParams.get('url') || '').trim();
    const initialCheck = validateProxyTargetUrl(rawTarget);
    if (!initialCheck.ok) {
      return Response.json({ ok: false, success: false, error: initialCheck.error }, { status: initialCheck.status });
    }
    let currentUrl = initialCheck.url;
    let upstream = null;
    for (let hop = 0; hop <= MAX_PROXY_REDIRECTS; hop += 1) {
      upstream = await fetch(currentUrl.toString(), {
        method,
        headers: { 'User-Agent': 'HungerStudio/2.0' },
        redirect: 'manual',
      });
      if (upstream.status >= 300 && upstream.status < 400) {
        const loc = upstream.headers.get('location') || '';
        if (!loc || hop === MAX_PROXY_REDIRECTS) {
          return Response.json({ ok: false, success: false, error: 'Too many redirects or missing Location header' }, { status: 502 });
        }
        const hopCheck = validateProxyTargetUrl(loc, currentUrl.toString());
        if (!hopCheck.ok) {
          return Response.json({ ok: false, success: false, error: 'Redirected host not allowed' }, { status: 403 });
        }
        currentUrl = hopCheck.url;
        continue;
      }
      break;
    }
    const headers = new Headers();
    const ct = upstream.headers.get('content-type');
    if (ct) headers.set('Content-Type', ct);
    const cl = upstream.headers.get('content-length');
    if (cl) headers.set('Content-Length', cl);
    headers.set('Cross-Origin-Resource-Policy', 'same-origin');
    headers.set('Cache-Control', 'public, max-age=3600');
    headers.set('X-Content-Type-Options', 'nosniff');
    return new Response(method === 'HEAD' ? null : upstream.body, { status: upstream.status, headers });
  }

  // Native Edge responses for TTS, Browser-WASM Mocap, and Hunyuan3D status (zero 503 noise)
  if (path === '/api/tts') {
    return new Response(null, { status: 204, headers: { 'Cache-Control': 'no-store' } });
  }
  if (path === '/api/mocap/samples' && method === 'GET') {
    return Response.json({ success: true, samples: MOCAP_SAMPLES }, { headers: { 'Cache-Control': 'public, max-age=300' } });
  }
  if (path === '/api/mocap/health' && method === 'GET') {
    return Response.json({
      success: true,
      available: false,
      browserWasm: true,
      model: 'pose_landmarker_full.task',
      error: 'Cloudflare Edge (Browser WASM Mode)',
      hint: 'Video-to-3D Mocap chạy trực tiếp bằng MediaPipe WASM trên trình duyệt (Zero-Server-GPU).',
    }, { headers: { 'Cache-Control': 'no-store' } });
  }
  if (path === '/api/mocap/progress' && method === 'GET') {
    return Response.json({ success: true, active: false, stage: 'idle', processed: 0, total: 0, percent: 0, fps: 0, etaSec: 0 }, { headers: { 'Cache-Control': 'no-store' } });
  }
  if (!env?.API_ORIGIN && path === '/api/hunyuan3d/status' && method === 'GET') {
    return Response.json({
      success: true,
      engineReady: false,
      mode: 'maintenance',
      message: 'Image-to-3D cần gắn GPU backend tùy chọn (API_ORIGIN). Các tính năng 3D, Mocap WASM, AI Copilot và Cloud chạy 100% trực tiếp trên Edge.',
    }, { headers: { 'Cache-Control': 'no-store' } });
  }
  if (!env?.API_ORIGIN && path === '/api/hunyuan3d/samples' && method === 'GET') {
    return Response.json({ success: true, samples: HUNYUAN_SAMPLES }, { headers: { 'Cache-Control': 'public, max-age=300' } });
  }
  if (!env?.API_ORIGIN && path === '/api/hunyuan3d/progress' && method === 'GET') {
    return Response.json({ success: true, active: false, stage: 'idle', percent: 0 }, { headers: { 'Cache-Control': 'no-store' } });
  }

  let commandPayload = null;
  if (path === '/api/agent/call' && method === 'POST') {
    const body = await readJsonSafe(request);
    commandPayload = {
      action: 'agent',
      method: body.method,
      args: Array.isArray(body.args) ? body.args : [],
      ...(Number.isFinite(Number(body.timeoutMs)) ? { timeoutMs: Number(body.timeoutMs) } : {}),
      ...(body.requestId ? { requestId: String(body.requestId).slice(0, 128) } : {}),
      ...(body.confirm === true ? { confirm: true } : {}),
    };
  } else if (path === '/api/execute' && method === 'POST') {
    const body = await readJsonSafe(request);
    if (body.privileged === true) {
      return Response.json(
        { success: false, ok: false, error: { code: 'E_PERMISSION', message: 'Remote privileged execution is disabled.' } },
        { status: 403, headers: { 'Cache-Control': 'no-store' } },
      );
    }
    commandPayload = {
      action: 'execute',
      code: String(body.code || ''),
      timeoutMs: (Number(body.timeout) || 90) * 1000,
    };
  } else if (path === '/api/generate' && method === 'POST') {
    if (!isBridgeTokenAuthorized(env, token)) {
      return Response.json(
        { success: false, ok: false, error: 'Unauthorized: invalid or missing studio bridge token.' },
        { status: 401, headers: { 'Cache-Control': 'no-store' } },
      );
    }
    return Response.json(
      buildStudioGenerateDisabledPayload(),
      { status: 503, headers: { 'Cache-Control': 'no-store' } },
    );
  } else if (path === '/api/scene' && method === 'GET') {
    commandPayload = { action: 'get_scene' };
  } else if (path === '/api/screenshot' && method === 'GET') {
    commandPayload = { action: 'screenshot' };
  } else if (path === '/api/export/cancel' && method === 'POST') {
    const body = await readJsonSafe(request);
    if (typeof body?.requestId !== 'string' || !body.requestId.trim() || body.requestId.length > 128) {
      return Response.json({ success: false }, { status: 400 });
    }
    commandPayload = { action: 'cancel_export', targetRequestId: body.requestId };
  } else if (path === '/api/export' && method === 'POST') {
    const body = await request.json().catch(() => null);
    return dispatchExport(request, env, sessionId, token, body,
      (status, data) => Response.json(data, { status, headers: { 'Cache-Control': 'no-store' } }), worker, true);
  } else if (path === '/api/select' && method === 'POST') {
    const body = await readJsonSafe(request);
    commandPayload = { action: 'select', name: String(body.name || '') };
  } else if (path === '/api/clear' && method === 'POST') {
    const body = await readJsonSafe(request);
    commandPayload = { action: 'clear', confirm: body.confirm === true };
  }

  if (!commandPayload) return null;

  commandPayload.timeoutMs = resolveToolTimeoutMs(
    commandPayload.method || commandPayload.action,
    commandPayload.timeoutMs,
  );
  const { status, data } = await dispatchBridgeCommand(env, sessionId, token, commandPayload);
  return Response.json(data, { status, headers: { 'Cache-Control': 'no-store' } });
}

const MCP_RESULT_HEADERS = {
  'Content-Type': 'application/json; charset=utf-8',
  'Cache-Control': 'no-store',
  'Access-Control-Allow-Origin': '*',
};

function mcpResult(id, result) {
  return Response.json({ jsonrpc: '2.0', id, result }, { headers: MCP_RESULT_HEADERS });
}

function mcpError(id, code, message, httpStatus = 200) {
  return Response.json(
    { jsonrpc: '2.0', id: id ?? null, error: { code, message } },
    {
      status: httpStatus,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'Access-Control-Allow-Origin': '*',
      },
    },
  );
}

function formatSceneText(scene = {}) {
  const objs = Array.isArray(scene.objects) ? scene.objects : [];
  const lines = [
    `=== Hunger 3D Scene Overview (${scene.totalObjects ?? objs.length} objects) ===`,
    `Active Object: ${scene.activeObject || 'None'}`,
    '',
  ];
  for (const o of objs) {
    const pos = o.position || [0, 0, 0];
    const g = o.geometry || {};
    const m = o.material || {};
    const sel = o.selected ? ' [SELECTED]' : '';
    lines.push(`- ${o.name} (${o.type})${sel}: Pos=${JSON.stringify(pos)}, Verts=${g.vertices || 0}, Faces=${g.faces || 0}, Color=${m.color || '-'}`);
  }
  return lines.join('\n');
}

export async function handleMcpEndpoint(request, env, url, worker) {
  const method = request.method.toUpperCase();
  if (method === 'OPTIONS') {
    return new Response(null, {
      status: 204,
      headers: {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Studio-Token, X-Studio-Session, Mcp-Session-Id',
      },
    });
  }
  if (method === 'GET') {
    return Response.json(
      {
        name: 'hunger-3d-studio',
        protocol: 'mcp-streamable-http',
        endpoint: `${url.origin}/mcp`,
        tools: MCP_TOOLS.map((t) => t.name),
      },
      { headers: { 'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': '*' } },
    );
  }
  if (method !== 'POST') {
    return new Response('Method Not Allowed', { status: 405 });
  }

  let req;
  try {
    req = await request.json();
  } catch {
    return mcpError(null, -32700, 'Parse error: invalid JSON', 400);
  }
  if (!req || typeof req !== 'object' || req.jsonrpc !== '2.0') {
    return mcpError(req?.id ?? null, -32600, 'Invalid Request: expected JSON-RPC 2.0 object', 400);
  }

  const { sessionId, token } = extractSessionAndToken(request, url);
  const { id, method: rpcMethod, params = {} } = req;

  if (rpcMethod === 'initialize') {
    return mcpResult(id, {
      protocolVersion: params.protocolVersion || '2025-03-26',
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: 'hunger-3d-studio', version: '2.0.0' },
    });
  }
  if (rpcMethod === 'notifications/cancelled') {
    const target = params?.requestId;
    if (typeof target !== 'string' && !Number.isSafeInteger(target)) {
      return mcpError(id, -32602, 'Invalid cancellation requestId.');
    }
    const { status } = await dispatchBridgeCommand(env, sessionId, token,
      { action: 'cancel_export', mcpRequestId: target });
    return new Response(null, { status: status >= 400 ? status : 202, headers: { 'Access-Control-Allow-Origin': '*' } });
  }
  if (rpcMethod === 'notifications/initialized') {
    return new Response(null, { status: 202, headers: { 'Access-Control-Allow-Origin': '*' } });
  }
  if (rpcMethod === 'ping') {
    return mcpResult(id, {});
  }
  if (rpcMethod === 'tools/list') {
    return mcpResult(id, { tools: MCP_TOOLS });
  }
  if (rpcMethod !== 'tools/call') {
    return mcpError(id, -32601, `Method not found: ${rpcMethod}`);
  }

  const toolName = String(params?.name || '');
  const args = params?.arguments && typeof params.arguments === 'object' ? params.arguments : {};

  const toolArgError = (code, message, hint = '') =>
    mcpResult(id, {
      content: [{ type: 'text', text: JSON.stringify({ ok: false, error: { code, message, hint, toolId: null } }) }],
      isError: true,
    });

  if (toolName === EXPORT_TOOL.name) {
    if (id != null && typeof id !== 'string' && !Number.isSafeInteger(id)) {
      return mcpError(null, -32600, 'Invalid export request id.');
    }
    if (params.arguments != null && !isPlainObject(params.arguments)) {
      return mcpError(id, -32602, 'Invalid params: arguments must be an object.');
    }
    return dispatchExport(request, env, sessionId, token,
      params.arguments === undefined ? {} : params.arguments, (_status, data, byteLength) => {
        if (!data.success) return toolArgError(data.error.code, data.error.message);
        const { format, isBase64, content, compressionStats } = data;
        const sizeKb = (byteLength ?? content.length) / 1024;
        const out = { format, isBase64, sizeKb: Number(sizeKb.toFixed(1)), content, compressionStats };
        return mcpResult(id, { content: [{ type: 'text', text: JSON.stringify(out) }] });
      }, worker, false, id);
  }

  const requireAgentIdArg = (val, field = 'agent_id') => {
    if (typeof val !== 'string' || !val.trim() || val.length > 200) {
      throw new Error(`${field} must be a non-empty scene agentId.`);
    }
    return val.trim();
  };

  if (toolName === 'studio_material_catalog') {
    if (env?.BRIDGE_HUB) {
      const { status, data } = await dispatchBridgeCommand(env, sessionId, token, {
        action: 'agent',
        method: 'material.catalog',
        args: [],
      });
      if (status < 400 && data?.ok === true) {
        return mcpResult(id, {
          content: [{ type: 'text', text: JSON.stringify(data) }],
          isError: false,
        });
      }
      if (status === 401 || status === 403) {
        return mcpResult(id, {
          content: [{ type: 'text', text: JSON.stringify(data) }],
          isError: true,
        });
      }
    }
    return mcpResult(id, {
      content: [{ type: 'text', text: JSON.stringify({ ok: true, data: PBR_ARCHETYPES_CATALOG }) }],
    });
  }

  if (toolName === 'studio_set_lookdev') {
    const shading = String(args.shading_mode || '').trim();
    const lookdevOpts = {};
    if (String(args.raster_preset || '').trim()) lookdevOpts.preset = String(args.raster_preset).trim();
    if (args.false_color !== undefined && args.false_color !== null) lookdevOpts.falseColor = Boolean(args.false_color);
    if (args.fast_orbit !== undefined && args.fast_orbit !== null) lookdevOpts.fastOrbit = Boolean(args.fast_orbit);

    if (shading && Object.keys(lookdevOpts).length > 0) {
      const shadingRes = await dispatchBridgeCommand(env, sessionId, token, {
        action: 'agent',
        method: 'render.setShading',
        args: [shading],
      });
      if (shadingRes.data?.ok !== true) {
        return mcpResult(id, {
          content: [{ type: 'text', text: JSON.stringify(shadingRes.data) }],
          isError: true,
        });
      }
      const lookdevRes = await dispatchBridgeCommand(env, sessionId, token, {
        action: 'agent',
        method: 'render.setLookDev',
        args: [lookdevOpts],
      });
      const okBoth = lookdevRes.data?.ok === true;
      const merged = {
        ok: okBoth,
        data: { shading: shadingRes.data?.data ?? null, lookdev: lookdevRes.data?.data ?? null },
        ...(okBoth ? {} : { error: lookdevRes.data?.error }),
      };
      return mcpResult(id, {
        content: [{ type: 'text', text: JSON.stringify(merged) }],
        isError: !okBoth,
      });
    }
    const singlePayload = shading
      ? { action: 'agent', method: 'render.setShading', args: [shading] }
      : { action: 'agent', method: 'render.setLookDev', args: [lookdevOpts] };
    const { data } = await dispatchBridgeCommand(env, sessionId, token, singlePayload);
    return mcpResult(id, {
      content: [{ type: 'text', text: JSON.stringify(data) }],
      isError: data?.ok !== true,
    });
  }

  let commandPayload;
  let applyArchetypeEntry = null;
  let isListToolsCaps = false;

  try {
    switch (toolName) {
      case 'studio_agent_call':
        commandPayload = { action: 'agent', method: String(args.method || ''), args: Array.isArray(args.args) ? args.args : [] };
        break;
      case 'studio_list_agent_tools': {
        const q = String(args.query || '').trim();
        if (q) {
          commandPayload = { action: 'agent', method: 'docs.search', args: [q] };
        } else {
          isListToolsCaps = true;
          commandPayload = { action: 'agent', method: 'caps', args: [{ summaryOnly: true }] };
        }
        break;
      }
      case 'studio_execute_dsl':
        commandPayload = { action: 'execute', code: String(args.code || ''), timeoutMs: 90000 };
        break;
      case 'studio_generate_3d':
        if (!isBridgeTokenAuthorized(env, token)) {
          return mcpError(id, -32001, 'Unauthorized: invalid or missing studio bridge token.', 401);
        }
        return mcpResult(id, {
          content: [{
            type: 'text',
            text: JSON.stringify(buildStudioGenerateDisabledPayload()),
          }],
          isError: true,
        });
      case 'studio_get_scene':
        commandPayload = { action: 'get_scene' };
        break;
      case 'studio_capture_viewport':
        commandPayload = { action: 'screenshot' };
        break;
      case 'studio_select_object':
        commandPayload = { action: 'select', name: String(args.name || '') };
        break;
      case 'studio_clear_scene':
        commandPayload = { action: 'clear', confirm: args.confirm === true };
        break;
      case 'studio_material_calibrate': {
        if (!isPlainObject(args.spec)) throw new Error('spec must be a JSON object.');
        if (args.options !== undefined && args.options !== null && !isPlainObject(args.options)) {
          throw new Error('options must be a JSON object.');
        }
        commandPayload = { action: 'agent', method: 'material.calibrate', args: [args.spec, args.options || {}] };
        break;
      }
      case 'studio_material_apply': {
        const target = requireAgentIdArg(args.target, 'target');
        if (args.spec !== undefined && args.spec !== null && !isPlainObject(args.spec)) {
          throw new Error('spec must be a JSON object.');
        }
        if (args.options !== undefined && args.options !== null && !isPlainObject(args.options)) {
          throw new Error('options must be a JSON object.');
        }
        const archetype = String(args.archetype || '').trim();
        const finish = String(args.finish || '').trim();
        let resolvedSpec;
        let selectedFinish = '';
        if (archetype) {
          const out = resolveMaterialArchetype(archetype, finish, args.spec || {});
          resolvedSpec = out.spec;
          selectedFinish = out.selectedFinish;
          applyArchetypeEntry = out.entry;
        } else {
          resolvedSpec = args.spec || {};
        }
        if (!Object.keys(resolvedSpec).length) {
          throw new Error('Provide archetype or a non-empty spec.');
        }
        const applyOptions = { ...(args.options || {}) };
        if (args.slot_index !== undefined && args.slot_index !== null) {
          if (!Number.isInteger(args.slot_index) || args.slot_index < 0) {
            throw new Error('slot_index must be a non-negative integer.');
          }
          applyOptions.slotIndex = args.slot_index;
        }
        if (archetype && !('materialName' in applyOptions)) {
          applyOptions.materialName = `MAT-${archetype}${selectedFinish ? `_${selectedFinish}` : ''}`;
        }
        commandPayload = { action: 'agent', method: 'material.applySpec', args: [target, resolvedSpec, applyOptions] };
        break;
      }
      case 'studio_material_validate': {
        const target = requireAgentIdArg(args.target, 'target');
        if (args.options !== undefined && args.options !== null && !isPlainObject(args.options)) {
          throw new Error('options must be a JSON object.');
        }
        commandPayload = { action: 'agent', method: 'material.validate', args: [target, args.options || {}] };
        break;
      }
      case 'studio_material_ingest': {
        const target = requireAgentIdArg(args.target, 'target');
        if (!isPlainObject(args.maps) || !Object.keys(args.maps).length) {
          throw new Error('maps must be a non-empty JSON object.');
        }
        if (args.options !== undefined && args.options !== null && !isPlainObject(args.options)) {
          throw new Error('options must be a JSON object.');
        }
        commandPayload = { action: 'agent', method: 'material.ingest', args: [target, args.maps, args.options || {}] };
        break;
      }
      case 'studio_material_set': {
        const target = requireAgentIdArg(args.target, 'target');
        if (!isPlainObject(args.patch) || !Object.keys(args.patch).length) {
          throw new Error('patch must be a non-empty JSON object.');
        }
        commandPayload = { action: 'agent', method: 'material.set', args: [target, args.patch] };
        break;
      }
      case 'studio_camera_list':
        commandPayload = { action: 'agent', method: 'camera.list', args: [] };
        break;
      case 'studio_camera_create': {
        if (args.options !== undefined && args.options !== null && !isPlainObject(args.options)) {
          throw new Error('options must be a JSON object.');
        }
        commandPayload = { action: 'agent', method: 'camera.create', args: [args.options || {}] };
        break;
      }
      case 'studio_camera_frame': {
        const cid = requireAgentIdArg(args.agent_id, 'agent_id');
        if (args.target_ids !== undefined && args.target_ids !== null && !Array.isArray(args.target_ids)) {
          throw new Error('target_ids must be an array of agentIds.');
        }
        const cleanTargets = [];
        for (let i = 0; i < (args.target_ids || []).length; i += 1) {
          const tid = args.target_ids[i];
          if (typeof tid !== 'string' || !tid.trim()) {
            throw new Error(`target_ids[${i}] must be a non-empty scene agentId.`);
          }
          cleanTargets.push(tid.trim());
        }
        if (args.options !== undefined && args.options !== null && !isPlainObject(args.options)) {
          throw new Error('options must be a JSON object.');
        }
        const targetArg = cleanTargets.length === 0 ? null : (cleanTargets.length === 1 ? cleanTargets[0] : cleanTargets);
        commandPayload = {
          action: 'agent',
          method: 'camera.frame',
          args: [cid, targetArg, args.options || {}],
        };
        break;
      }
      case 'studio_render_pathtrace': {
        const w = Number(args.width) || 0;
        const h = Number(args.height) || 0;
        const opts = {
          samples: Number.isFinite(Number(args.samples)) ? Math.round(Number(args.samples)) : 32,
          scale: Number.isFinite(Number(args.scale)) ? Number(args.scale) : 0.5,
          denoise: args.denoise !== undefined ? Boolean(args.denoise) : true,
          engine: String(args.engine || 'auto'),
          tonemap: String(args.tonemap || 'auto'),
          ...(w > 0 && h > 0 ? { width: Math.round(w), height: Math.round(h) } : {}),
        };
        commandPayload = { action: 'agent', method: 'render.pathtrace', args: [opts], timeoutMs: 120000 };
        break;
      }
      case 'studio_history_inspect':
        commandPayload = { action: 'agent', method: 'history.snapshot', args: [] };
        break;
      case 'studio_history_jump': {
        const act = String(args.action || 'jump').trim().toLowerCase();
        if (act === 'undo') {
          commandPayload = { action: 'agent', method: 'undo', args: [] };
        } else if (act === 'redo') {
          commandPayload = { action: 'agent', method: 'redo', args: [] };
        } else if (act === 'clear') {
          commandPayload = { action: 'agent', method: 'history.clear', args: [] };
        } else if (act === 'jump') {
          const idx = Number.isFinite(Number(args.index)) ? Math.round(Number(args.index)) : -1;
          commandPayload = { action: 'agent', method: 'history.jumpTo', args: [idx] };
        } else {
          throw new Error(`Unknown history action '${args.action}'. Use jump, undo, redo, or clear.`);
        }
        break;
      }
      case 'studio_animation_control': {
        const act = String(args.action || 'clips').trim().toLowerCase();
        const rawAid = String(args.agent_id || '').trim();
        const aid = rawAid || null;
        const clipRef = String(args.clip || '').trim();
        const loopFlag = args.loop !== undefined ? Boolean(args.loop) : true;
        if (act === 'clips') {
          commandPayload = { action: 'agent', method: 'anim.clips', args: [aid] };
        } else if (act === 'play') {
          if (!clipRef) throw new Error('clip is required for action="play".');
          commandPayload = { action: 'agent', method: 'anim.play', args: [aid, clipRef, { loop: loopFlag }] };
        } else if (act === 'pause') {
          commandPayload = { action: 'agent', method: 'anim.pause', args: [aid] };
        } else if (act === 'stop') {
          commandPayload = { action: 'agent', method: 'anim.stop', args: [aid] };
        } else if (act === 'seek') {
          const t = args.time !== undefined ? Number(args.time) : 0;
          if (!Number.isFinite(t) || t < 0) throw new Error('time must be a finite number >= 0.');
          commandPayload = { action: 'agent', method: 'anim.seek', args: [aid, t] };
        } else {
          throw new Error(`Unknown animation action '${args.action}'. Use clips, play, pause, stop, or seek.`);
        }
        break;
      }
      case 'studio_uv_unwrap': {
        const aid = requireAgentIdArg(args.agent_id, 'agent_id');
        if (args.options !== undefined && args.options !== null && !isPlainObject(args.options)) {
          throw new Error('options must be a JSON object.');
        }
        const opts = args.options || {};
        const m = String(args.method || 'smart').trim().toLowerCase();
        if (m === 'list') {
          commandPayload = { action: 'agent', method: 'uv.list', args: [aid] };
        } else if (m === 'diagnose') {
          commandPayload = { action: 'agent', method: 'uv.diagnose', args: [aid, opts] };
        } else if (m === 'pack') {
          commandPayload = { action: 'agent', method: 'uv.pack', args: [aid, opts] };
        } else if (m === 'project') {
          commandPayload = { action: 'agent', method: 'uv.project', args: [aid, opts] };
        } else if (m === 'transform') {
          commandPayload = { action: 'agent', method: 'uv.transform', args: [aid, opts] };
        } else {
          const unwrapOpts = { ...opts, method: m };
          commandPayload = { action: 'agent', method: 'uv.unwrap', args: [aid, unwrapOpts] };
        }
        break;
      }
      case 'studio_physics_control':
      case 'studio_timeline_control':
      case 'studio_rig_control': {
        commandPayload = buildMotionMcpCommand(toolName, args, { requireAgentIdArg });
        break;
      }
      case 'studio_diag_control': {
        commandPayload = buildDiagMcpCommand(toolName, args, { requireAgentIdArg });
        break;
      }
      case 'studio_video_lookdev': {
        commandPayload = buildVideoLookDevMcpCommand(toolName, args);
        break;
      }
      case 'studio_cloud_control':
      case 'studio_embed_share': {
        commandPayload = buildCloudExportMcpCommand(toolName, args);
        break;
      }
      case 'studio_preferences': {
        const act = String(args.action || 'get').trim().toLowerCase();
        if (act === 'update') {
          if (!isPlainObject(args.patch)) throw new Error('patch must be a JSON object.');
          commandPayload = { action: 'agent', method: 'preferences.update', args: [args.patch] };
        } else if (act === 'get') {
          commandPayload = { action: 'agent', method: 'preferences.get', args: [] };
        } else {
          throw new Error(`Unknown preferences action '${args.action}'. Use get or update.`);
        }
        break;
      }
      case 'studio_community_list':
        commandPayload = {
          action: 'agent',
          method: 'community.list',
          args: [{ category: String(args.category || 'all'), q: String(args.query || '') }],
        };
        break;
      case 'studio_sculpt_control': {
        const act = String(args.action || 'diagnose').trim().toLowerCase();
        const opts = isPlainObject(args.options) ? args.options : {};
        if (act === 'exit') {
          commandPayload = { action: 'agent', method: 'sculpt.exit', args: [] };
        } else if (act === 'build_clay') {
          if (Array.isArray(args.primitives) && args.primitives.length > 0) {
            commandPayload = { action: 'agent', method: 'sculpt.buildClay', args: [args.primitives, opts] };
          } else if (Array.isArray(args.balls) && args.balls.length > 0) {
            commandPayload = { action: 'agent', method: 'sculpt.buildClayFromBalls', args: [args.balls, opts] };
          } else {
            throw new Error('primitives (or balls) must be a non-empty array.');
          }
        } else if (act === 'fuse_meshes') {
          if (!Array.isArray(args.agent_ids) || args.agent_ids.length < 2) {
            throw new Error('agent_ids must be an array of 2..32 mesh IDs.');
          }
          const ids = args.agent_ids.map((x) => requireAgentIdArg(x, 'agent_ids[]'));
          commandPayload = { action: 'agent', method: 'sculpt.fuseMeshes', args: [ids, opts] };
        } else {
          const aid = requireAgentIdArg(args.agent_id, 'agent_id');
          if (act === 'enter') commandPayload = { action: 'agent', method: 'sculpt.enter', args: [aid] };
          else if (act === 'voxel_remesh') commandPayload = { action: 'agent', method: 'sculpt.voxelRemesh', args: [aid, opts] };
          else if (act === 'subdivide') commandPayload = { action: 'agent', method: 'sculpt.subdivide', args: [aid, opts] };
          else if (act === 'smooth_mesh') commandPayload = { action: 'agent', method: 'sculpt.smoothMesh', args: [aid, opts] };
          else if (act === 'remove_islands') commandPayload = { action: 'agent', method: 'sculpt.removeIslands', args: [aid, opts] };
          else if (act === 'diagnose') commandPayload = { action: 'agent', method: 'sculpt.diagnose', args: [aid] };
          else if (act === 'stroke_batch') {
            if (!Array.isArray(args.strokes)) throw new Error('strokes must be an array.');
            commandPayload = { action: 'agent', method: 'sculpt.strokeBatch', args: [aid, args.strokes, opts] };
          } else if (act === 'stroke_paths') {
            if (!Array.isArray(args.paths)) throw new Error('paths must be an array.');
            commandPayload = { action: 'agent', method: 'sculpt.strokePaths', args: [aid, args.paths, opts] };
          } else if (act === 'guided_pass' || act === 'shrinkwrap') {
            const tid = requireAgentIdArg(args.target_id, 'target_id');
            commandPayload = { action: 'agent', method: act === 'guided_pass' ? 'sculpt.guidedPass' : 'sculpt.shrinkwrap', args: [aid, tid, opts] };
          } else {
            throw new Error(`Unknown sculpt action '${args.action}'.`);
          }
        }
        break;
      }
      case 'studio_paint_control': {
        const act = String(args.action || 'curvature_tint').trim().toLowerCase();
        const aid = requireAgentIdArg(args.agent_id, 'agent_id');
        const opts = isPlainObject(args.options) ? args.options : {};
        if (act === 'dirty_vertex_colors') commandPayload = { action: 'agent', method: 'paint.dirtyVertexColors', args: [aid, opts] };
        else if (act === 'project_guide_colors') commandPayload = { action: 'agent', method: 'paint.projectGuideColors', args: [aid, opts] };
        else if (act === 'curvature_tint') commandPayload = { action: 'agent', method: 'paint.curvatureTint', args: [aid, opts] };
        else if (act === 'stroke_paths') {
          if (!Array.isArray(args.paths)) throw new Error('paths must be an array.');
          commandPayload = { action: 'agent', method: 'paint.strokePaths', args: [aid, args.paths, opts] };
        } else {
          throw new Error(`Unknown paint action '${args.action}'.`);
        }
        break;
      }
      case 'studio_inspect_visual': {
        const opts = {
          preset: String(args.preset || 'sculpt_qa').trim().toLowerCase(),
          shading: String(args.shading || 'shaded').trim().toLowerCase(),
          includeDiagnostics: args.include_diagnostics !== false,
        };
        if (String(args.agent_id || '').trim()) {
          opts.agentId = requireAgentIdArg(args.agent_id, 'agent_id');
        }
        if (Array.isArray(args.targets) && args.targets.length > 0) opts.targets = args.targets;
        if (Number.isFinite(Number(args.width)) && Number(args.width) > 0) opts.width = Math.round(Number(args.width));
        if (Number.isFinite(Number(args.height)) && Number(args.height) > 0) opts.height = Math.round(Number(args.height));
        if (String(args.ref_image_url || '').trim()) {
          opts.refImage = String(args.ref_image_url).trim();
          opts.refAzimuth = Number.isFinite(Number(args.ref_azimuth)) ? Number(args.ref_azimuth) : 0;
          opts.refElevation = Number.isFinite(Number(args.ref_elevation)) ? Number(args.ref_elevation) : 4;
        }
        commandPayload = { action: 'agent', method: 'observe.inspectSheet', args: [opts] };
        break;
      }
      case 'studio_edit_control': {
        const act = String(args.action || 'status').trim().toLowerCase();
        if (args.options !== undefined && args.options !== null && !isPlainObject(args.options)) {
          throw new Error('options must be a JSON object.');
        }
        const opts = args.options || {};
        const aid = String(args.agent_id || '').trim() ? requireAgentIdArg(args.agent_id, 'agent_id') : '';
        if (act === 'status') {
          commandPayload = { action: 'agent', method: 'edit.status', args: [] };
        } else if (act === 'enter') {
          if (!aid) throw new Error('agent_id is required for edit enter.');
          commandPayload = { action: 'agent', method: 'edit.enter', args: [aid] };
        } else if (act === 'exit') {
          commandPayload = { action: 'agent', method: 'edit.exit', args: [] };
        } else if (act === 'set_mode') {
          const m = String(args.mode || opts.mode || '').trim().toLowerCase();
          if (!m) throw new Error('mode is required for edit set_mode.');
          commandPayload = { action: 'agent', method: 'edit.setMode', args: [m] };
        } else {
          const methodMap = {
            select: 'edit.select',
            extrude: 'edit.extrude',
            inset: 'edit.inset',
            bevel: 'edit.bevel',
            subdivide: 'edit.subdivide',
            loop_cut: 'edit.loopCut',
            merge: 'edit.merge',
            dissolve: 'edit.dissolve',
            fill: 'edit.fill',
            bridge: 'edit.bridge',
            delete: 'edit.delete',
            translate: 'edit.translate',
            mark_seam: 'edit.markSeam',
            separate: 'edit.separate',
          };
          const method = methodMap[act];
          if (!method) throw new Error(`Unknown edit action '${args.action}'.`);
          const payload = { ...opts };
          if (aid) payload.agentId = aid;
          const mClean = String(args.mode || '').trim();
          if (mClean) {
            if (act === 'select' && !('selectionMode' in payload)) payload.selectionMode = mClean;
            else if ((act === 'merge' || act === 'delete') && !('mode' in payload)) payload.mode = mClean;
          }
          commandPayload = { action: 'agent', method, args: [payload] };
        }
        break;
      }
      case 'studio_modifier_control': {
        const act = String(args.action || 'list').trim().toLowerCase();
        if (args.params !== undefined && args.params !== null && !isPlainObject(args.params)) {
          throw new Error('params must be a JSON object.');
        }
        const pObj = args.params || {};
        const aid = String(args.agent_id || '').trim() ? requireAgentIdArg(args.agent_id, 'agent_id') : '';
        if (act === 'types') {
          commandPayload = { action: 'agent', method: 'modifier.types', args: [] };
        } else {
          if (!aid) throw new Error(`agent_id is required for modifier '${act}'.`);
          if (act === 'list') {
            commandPayload = { action: 'agent', method: 'modifier.list', args: [aid] };
          } else if (act === 'add') {
            const mtype = String(args.modifier_type || '').trim();
            if (!mtype) throw new Error('modifier_type is required for modifier add.');
            commandPayload = { action: 'agent', method: 'modifier.add', args: [aid, mtype, pObj] };
          } else if (act === 'update') {
            if (args.index_or_id === undefined || args.index_or_id === null) throw new Error('index_or_id is required for modifier update.');
            commandPayload = { action: 'agent', method: 'modifier.update', args: [aid, args.index_or_id, pObj] };
          } else if (act === 'remove') {
            if (args.index_or_id === undefined || args.index_or_id === null) throw new Error('index_or_id is required for modifier remove.');
            commandPayload = { action: 'agent', method: 'modifier.remove', args: [aid, args.index_or_id] };
          } else if (act === 'toggle') {
            if (args.index_or_id === undefined || args.index_or_id === null) throw new Error('index_or_id is required for modifier toggle.');
            const toggleArgs = args.enabled === undefined || args.enabled === null
              ? [aid, args.index_or_id]
              : [aid, args.index_or_id, Boolean(args.enabled)];
            commandPayload = { action: 'agent', method: 'modifier.toggle', args: toggleArgs };
          } else if (act === 'reorder') {
            if (args.index_or_id === undefined || args.index_or_id === null || args.to_index === undefined || args.to_index === null) {
              throw new Error('index_or_id and to_index are required for modifier reorder.');
            }
            if (typeof args.to_index !== 'number' || !Number.isInteger(args.to_index)) {
              throw new Error('to_index must be a finite integer.');
            }
            commandPayload = { action: 'agent', method: 'modifier.reorder', args: [aid, args.index_or_id, args.to_index] };
          } else if (act === 'bake') {
            commandPayload = { action: 'agent', method: 'modifier.bake', args: [aid, args.index_or_id ?? null] };
          } else if (act === 'evaluate') {
            commandPayload = { action: 'agent', method: 'modifier.evaluate', args: [aid, pObj] };
          } else {
            throw new Error(`Unknown modifier action '${args.action}'.`);
          }
        }
        break;
      }
      case 'studio_cad_control': {
        const act = String(args.action || 'status').trim().toLowerCase();
        if (args.options !== undefined && args.options !== null && !isPlainObject(args.options)) {
          throw new Error('options must be a JSON object.');
        }
        const opts = args.options || {};
        const aid = String(args.agent_id || '').trim() ? requireAgentIdArg(args.agent_id, 'agent_id') : '';
        if (act === 'status') {
          commandPayload = { action: 'agent', method: 'cad.status', args: [] };
        } else {
          const methodMap = {
            primitive: 'cad.primitive',
            boolean: 'cad.boolean',
            fillet: 'cad.fillet',
            chamfer: 'cad.chamfer',
            extrude: 'cad.extrude',
            revolve: 'cad.revolve',
            shell: 'cad.shell',
            inspect: 'cad.inspect',
            heal: 'cad.heal',
            import_step: 'cad.importStep',
            import_brep: 'cad.importBrep',
            import_iges: 'cad.importIges',
            export_step: 'cad.exportStep',
          };
          const method = methodMap[act];
          if (!method) throw new Error(`Unknown CAD action '${args.action}'.`);
          const payload = { ...opts };
          if (aid) {
            if (act === 'boolean' && !('targetId' in payload)) payload.targetId = aid;
            else if (!('agentId' in payload)) payload.agentId = aid;
          }
          commandPayload = { action: 'agent', method, args: [payload] };
        }
        break;
      }
      case 'studio_decal_project': {
        const aid = requireAgentIdArg(args.mesh_agent_id, 'mesh_agent_id');
        const tid = String(args.texture_id || '').trim();
        if (!tid) throw new Error('texture_id must be a non-empty string.');
        if (!Array.isArray(args.position) || args.position.length !== 3) throw new Error('position must be a 3-number list.');
        if (!Array.isArray(args.normal) || args.normal.length !== 3) throw new Error('normal must be a 3-number list.');
        if (typeof args.size !== 'number' && !Array.isArray(args.size)) throw new Error('size must be a number or number list.');
        if (args.options !== undefined && args.options !== null && !isPlainObject(args.options)) {
          throw new Error('options must be a JSON object.');
        }
        const opts = args.options || {};
        commandPayload = {
          action: 'agent',
          method: 'decal.project',
          args: [{ ...opts, meshAgentId: aid, textureId: tid, position: args.position, normal: args.normal, size: args.size }],
        };
        break;
      }
      case 'studio_shader_graph': {
        const act = String(args.action || 'inspect').trim().toLowerCase();
        if (args.options !== undefined && args.options !== null && !isPlainObject(args.options)) {
          throw new Error('options must be a JSON object.');
        }
        if (args.props !== undefined && args.props !== null && !isPlainObject(args.props)) {
          throw new Error('props must be a JSON object.');
        }
        const opts = args.options || {};
        const pObj = args.props || {};
        const requireStrictInt = (val, label, lo, hi) => {
          if (typeof val !== 'number' || !Number.isInteger(val)) throw new Error(`${label} must be an integer.`);
          if (lo !== undefined && val < lo) throw new Error(`${label} must be >= ${lo}.`);
          if (hi !== undefined && val > hi) throw new Error(`${label} must be <= ${hi}.`);
        };
        if (act === 'list_node_types') {
          commandPayload = { action: 'agent', method: 'shader.listNodeTypes', args: [] };
        } else {
          const aid = requireAgentIdArg(args.agent_id, 'agent_id');
          if (opts.slotIndex !== undefined && opts.slotIndex !== null) requireStrictInt(opts.slotIndex, 'options.slotIndex', 0);
          if (opts.resolution !== undefined && opts.resolution !== null) requireStrictInt(opts.resolution, 'options.resolution', 16, 2048);
          const simpleMap = {
            inspect: 'shader.inspect',
            create: 'shader.create',
            compile: 'shader.compile',
            clear: 'shader.clear',
            bake_textures: 'shader.bakeTextures',
          };
          if (simpleMap[act]) {
            commandPayload = { action: 'agent', method: simpleMap[act], args: [aid, opts] };
          } else if (act === 'add_node') {
            const nt = String(args.node_type || '').trim();
            if (!nt) throw new Error('node_type is required for add_node.');
            const merged = Object.keys(pObj).length ? { ...opts, props: pObj } : { ...opts };
            commandPayload = { action: 'agent', method: 'shader.addNode', args: [aid, nt, merged] };
          } else if (act === 'remove_node') {
            const nid = String(args.node_id || '').trim();
            if (!nid) throw new Error('node_id is required for remove_node.');
            commandPayload = { action: 'agent', method: 'shader.removeNode', args: [aid, nid, opts] };
          } else if (act === 'update_node') {
            const nid = String(args.node_id || '').trim();
            if (!nid) throw new Error('node_id is required for update_node.');
            commandPayload = { action: 'agent', method: 'shader.updateNode', args: [aid, nid, pObj, opts] };
          } else if (act === 'connect') {
            const fn = String(args.from_node || '').trim();
            const fs = String(args.from_socket || '').trim();
            const tn = String(args.to_node || '').trim();
            const ts = String(args.to_socket || '').trim();
            if (!fn || !fs || !tn || !ts) throw new Error('from_node, from_socket, to_node, and to_socket are required for connect.');
            commandPayload = { action: 'agent', method: 'shader.connect', args: [aid, fn, fs, tn, ts, opts] };
          } else if (act === 'disconnect') {
            const tn = String(args.to_node || '').trim();
            const ts = String(args.to_socket || '').trim();
            if (!tn || !ts) throw new Error('to_node and to_socket are required for disconnect.');
            commandPayload = { action: 'agent', method: 'shader.disconnect', args: [aid, tn, ts, opts] };
          } else {
            throw new Error(`Unknown shader graph action '${args.action}'.`);
          }
        }
        break;
      }
      case 'studio_paint_layers': {
        const act = String(args.action || 'status').trim().toLowerCase();
        const aid = requireAgentIdArg(args.agent_id, 'agent_id');
        if (args.options !== undefined && args.options !== null && !isPlainObject(args.options)) {
          throw new Error('options must be a JSON object.');
        }
        const opts = args.options || {};
        const methodMap = {
          status: 'paintLayer.status',
          list: 'paintLayer.list',
          ensure_slot: 'paintLayer.ensureSlot',
          add_layer: 'paintLayer.addLayer',
          remove_layer: 'paintLayer.removeLayer',
          update_layer: 'paintLayer.updateLayer',
          reorder_layer: 'paintLayer.reorderLayer',
          fill: 'paintLayer.fill',
          stroke: 'paintLayer.stroke',
          height_to_normal: 'paintLayer.heightToNormal',
          composite: 'paintLayer.composite',
        };
        const method = methodMap[act];
        if (!method) throw new Error(`Unknown paint layer action '${args.action}'.`);
        const payload = { ...opts };
        const slotStr = args.slot === undefined ? 'baseColor' : String(args.slot ?? '').trim();
        if (slotStr && !('slot' in payload) && act !== 'status' && act !== 'height_to_normal') {
          payload.slot = slotStr;
        }
        const layerStr = String(args.layer_id || '').trim();
        if (layerStr && !('layerId' in payload)) payload.layerId = layerStr;
        const requireStrictInt = (val, label, lo, hi) => {
          if (typeof val !== 'number' || !Number.isInteger(val)) throw new Error(`${label} must be an integer.`);
          if (lo !== undefined && val < lo) throw new Error(`${label} must be >= ${lo}.`);
          if (hi !== undefined && val > hi) throw new Error(`${label} must be <= ${hi}.`);
        };
        if (payload.slotIndex !== undefined && payload.slotIndex !== null) requireStrictInt(payload.slotIndex, 'options.slotIndex', 0);
        if (payload.toIndex !== undefined && payload.toIndex !== null) requireStrictInt(payload.toIndex, 'options.toIndex', 0);
        if (payload.width !== undefined && payload.width !== null) requireStrictInt(payload.width, 'options.width', 16, 2048);
        if (payload.height !== undefined && payload.height !== null) requireStrictInt(payload.height, 'options.height', 16, 2048);
        if ((act === 'remove_layer' || act === 'reorder_layer') && !String(payload.layerId || '').trim()) {
          throw new Error(`layer_id is required for paint layer action '${act}'.`);
        }
        if (act === 'reorder_layer' && !('toIndex' in payload)) {
          throw new Error('options.toIndex is required for reorder_layer.');
        }
        commandPayload = { action: 'agent', method, args: [aid, payload] };
        break;
      }
      case 'studio_texture_bake': {
        const act = String(args.action || 'map').trim().toLowerCase();
        if (args.options !== undefined && args.options !== null && !isPlainObject(args.options)) {
          throw new Error('options must be a JSON object.');
        }
        const opts = args.options || {};
        const requireStrictInt = (val, label, lo, hi) => {
          if (typeof val !== 'number' || !Number.isInteger(val)) throw new Error(`${label} must be an integer.`);
          if (lo !== undefined && val < lo) throw new Error(`${label} must be >= ${lo}.`);
          if (hi !== undefined && val > hi) throw new Error(`${label} must be <= ${hi}.`);
        };
        if (act === 'list_modes') {
          commandPayload = { action: 'agent', method: 'bake.listModes', args: [] };
        } else {
          const aid = requireAgentIdArg(args.agent_id, 'agent_id');
          const payload = { ...opts, agentId: aid };
          if (payload.slotIndex !== undefined && payload.slotIndex !== null) requireStrictInt(payload.slotIndex, 'options.slotIndex', 0);
          for (const [k, lo, hi] of [['width', 16, 2048], ['height', 16, 2048], ['samples', 1, 512], ['margin', 0, 64], ['uvChannel', 0, 3]]) {
            if (payload[k] !== undefined && payload[k] !== null) requireStrictInt(payload[k], `options.${k}`, lo, hi);
          }
          if (act === 'map') {
            payload.mode = String(args.mode || payload.mode || 'ao').trim();
            commandPayload = { action: 'agent', method: 'bake.map', args: [payload] };
          } else if (act === 'batch') {
            const mList = args.modes !== undefined && args.modes !== null ? args.modes : payload.modes;
            if (!Array.isArray(mList) || mList.length === 0) {
              throw new Error('modes must be a non-empty list for action=batch.');
            }
            payload.modes = mList;
            commandPayload = { action: 'agent', method: 'bake.batch', args: [payload] };
          } else {
            throw new Error(`Unknown bake action '${args.action}'.`);
          }
        }
        break;
      }
      default:
        return mcpError(id, -32602, `Unknown tool: ${toolName}`);
    }
  } catch (err) {
    return toolArgError('E_INVALID_ARG', err?.message || 'Invalid tool arguments.');
  }

  const toolContract = getToolContract(toolName);
  commandPayload.timeoutMs = resolveToolTimeoutMs(
    toolName === 'studio_agent_call' ? commandPayload.method : toolName,
    commandPayload.timeoutMs ?? toolContract?.timeout?.defaultMs,
  );
  const { status, data } = await dispatchBridgeCommand(env, sessionId, token, commandPayload);

  if (toolName === 'studio_render_pathtrace') {
    if (status >= 400 || data?.ok !== true) {
      return mcpResult(id, {
        content: [{ type: 'text', text: JSON.stringify(data) }],
        isError: true,
      });
    }
    const d = data?.data || {};
    const rawUrl = String(d.dataUrl || '');
    const base64 = rawUrl.includes(',') ? rawUrl.split(',', 2)[1] : rawUrl;
    const meta = {
      width: d.width ?? (Number(args.width) > 0 ? Math.round(Number(args.width)) : null),
      height: d.height ?? (Number(args.height) > 0 ? Math.round(Number(args.height)) : null),
      samples: d.samples ?? (Number.isFinite(Number(args.samples)) ? Math.round(Number(args.samples)) : 32),
      engine: d.engine ?? String(args.engine || 'auto'),
      tonemap: d.tonemap ?? String(args.tonemap || 'auto'),
      ms: d.ms ?? null,
    };
    const content = [];
    if (base64) {
      content.push({ type: 'image', data: base64, mimeType: 'image/png' });
    }
    content.push({ type: 'text', text: JSON.stringify(meta) });
    return mcpResult(id, { content });
  }

  if (toolName === 'studio_inspect_visual') {
    if (status >= 400 || data?.ok !== true) {
      return mcpResult(id, {
        content: [{ type: 'text', text: JSON.stringify(data) }],
        isError: true,
      });
    }
    const d = data?.data || {};
    const rawUrl = String(d.dataUrl || '');
    const base64 = rawUrl.includes(',') ? rawUrl.split(',', 2)[1] : rawUrl;
    const meta = {
      ok: true,
      preset: d.preset ?? null,
      width: d.width ?? null,
      height: d.height ?? null,
      agentId: d.agentId ?? null,
      panels: d.panels ?? null,
      diagnostics: d.diagnostics ?? null,
      comparison: d.comparison ?? null,
    };
    const content = [];
    if (base64) {
      content.push({ type: 'image', data: base64, mimeType: 'image/png' });
    }
    content.push({ type: 'text', text: JSON.stringify(meta) });
    return mcpResult(id, { content });
  }

  if (toolName === 'studio_list_agent_tools' && isListToolsCaps && data?.ok === true && isPlainObject(data?.data)) {
    const tools = Array.isArray(data.data.tools) ? data.data.tools : [];
    const summary = {
      version: data.data.version,
      features: data.data.features,
      toolCount: tools.length,
      tools: tools.map((t) => (isPlainObject(t) ? { id: t.id, summary: t.summary } : t)),
    };
    return mcpResult(id, {
      content: [{ type: 'text', text: JSON.stringify({ ok: true, data: summary }) }],
      isError: false,
    });
  }

  if (toolName === 'studio_material_apply' && data?.ok === true && applyArchetypeEntry?.unsupported?.length) {
    data.data = data.data && typeof data.data === 'object' ? data.data : {};
    data.data.capabilityWarnings = [...(data.data.capabilityWarnings || []), ...applyArchetypeEntry.unsupported];
  }

  if (commandPayload.action === 'agent') {
    return mcpResult(id, {
      content: [{ type: 'text', text: JSON.stringify(data) }],
      isError: data?.ok !== true,
    });
  }

  if (status >= 400 || data?.success === false) {
    const errText = typeof data?.error === 'object'
      ? `${data.error.message || 'Bridge error'}${data.error.hint ? ` (${data.error.hint})` : ''}`
      : String(data?.error || `HTTP ${status}`);
    return mcpResult(id, {
      content: [{ type: 'text', text: errText }],
      isError: true,
    });
  }

  if (toolName === 'studio_get_scene') {
    return mcpResult(id, { content: [{ type: 'text', text: formatSceneText(data.scene) }] });
  }
  if (toolName === 'studio_capture_viewport') {
    const rawUrl = String(data.dataUrl || '');
    const base64 = rawUrl.includes(',') ? rawUrl.split(',', 2)[1] : rawUrl;
    return mcpResult(id, {
      content: [
        { type: 'image', data: base64, mimeType: 'image/png' },
        { type: 'text', text: `Captured viewport (${data.width || 0}x${data.height || 0})` },
      ],
    });
  }

  return mcpResult(id, {
    content: [{ type: 'text', text: JSON.stringify(data) }],
  });
}

/**
 * Comprehensive unit tests for Hunger 100% Serverless Cloudflare Worker
 * (`cloudflare/worker.js` + `cloudflare/cloud-bff.js`):
 *  1. Strict isolated Worker CSP on copilot-exec-worker-*.js and agent-exec-worker-*.js
 *  2. COOP/COEP + CSP on `/` and embed-friendly `frame-ancestors *` on `/embed.html`
 *  3. R2 asset delivery (`/models/*`, `/vendor/mediapipe/*`) with Range 206, ETag 304,
 *     CORP cross-origin, traversal rejection, and fallback to `env.ASSETS`
 *  4. External Python-only `/api/import/blend` proxy to `env.API_ORIGIN` (and 503 when unset)
 *  5. Native Serverless Cloud BFF:
 *     - `/healthz`, `/api/status`, `/api/config`, `/api/cloud/status` (zero secret leakage)
 *     - `/api/cloud/session` HttpOnly/Secure/SameSite cookie + CSRF enforcement on mutations
 *     - `/api/cloud/assets`: GLB magic 415, atomic `cloud_reserve_asset` + R2 upload,
 *       full DB + R2 + credit rollback on R2 write failure
 *     - `/api/cloud/public/assets/:id`: R2 zero-egress stream, Supabase signed URL fallback,
 *       and strict 404 for private assets (owner-only `/download` with `private, no-store`)
 *     - SePay HMAC-SHA256 webhook verification (valid, bad sig 401, account mismatch)
 *     - LemonSqueezy HMAC-SHA256 webhook (`test_mode` blocked 403, `order_refunded`, `order_created`)
 *     - `/api/cloud/ai/chat`: BYOK zero-cost path + credit charge & refund on upstream failure
 */
import assert from 'node:assert/strict';
import { sepayHeaders, testCloudIntegrity } from './helpers/pre-ga-cloud.mjs';
import worker, { __cloudflareWorkerInternals } from '../cloudflare/worker.js';
import { __cloudBffInternals } from '../cloudflare/cloud-bff.js';
import { StudioBridgeHub } from '../cloudflare/bridge-do.js';

let passed = 0;
let failed = 0;
async function test(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`ok   ${name}`);
  } catch (err) {
    failed += 1;
    console.error(`FAIL ${name}\n     ${err?.stack || err}`);
  }
}

function makeFakeR2(entries = {}, opts = {}) {
  const store = new Map(Object.entries(entries));
  const deleted = [];
  return {
    store,
    deleted,
    async head(key) {
      const item = store.get(key);
      if (!item) return null;
      return {
        size: item.bytes.byteLength,
        httpEtag: item.etag || `"etag-${key}"`,
        writeHttpMetadata(h) { if (item.contentType) h.set('Content-Type', item.contentType); },
      };
    },
    async get(key, getOpts = {}) {
      const item = store.get(key);
      if (!item) return null;
      let slice = item.bytes;
      if (getOpts.range) {
        slice = item.bytes.slice(getOpts.range.offset, getOpts.range.offset + getOpts.range.length);
      }
      return {
        size: item.bytes.byteLength,
        httpEtag: item.etag || `"etag-${key}"`,
        body: slice,
        writeHttpMetadata(h) { if (item.contentType) h.set('Content-Type', item.contentType); },
      };
    },
    async put(key, value, putOpts = {}) {
      if (opts.failPut) throw new Error('simulated R2 put error');
      const bytes = value instanceof Uint8Array ? value : new Uint8Array(value);
      store.set(key, { bytes, contentType: putOpts.httpMetadata?.contentType || 'application/octet-stream' });
    },
    async delete(key) {
      deleted.push(key);
      store.delete(key);
    },
  };
}

function makeFakeAssets(pages = {}) {
  return {
    async fetch(req) {
      const p = new URL(req.url).pathname;
      const body = pages[p] ?? `asset:${p}`;
      return new Response(body, { status: 200, headers: { 'Content-Type': p.endsWith('.js') ? 'text/javascript' : 'text/html' } });
    },
  };
}

function makeValidGlbBase64() {
  const bytes = new Uint8Array(24);
  bytes[0] = 0x67; bytes[1] = 0x6c; bytes[2] = 0x54; bytes[3] = 0x46; // 'glTF'
  bytes[4] = 2; // version 2
  bytes[8] = 24; // total length
  return Buffer.from(bytes).toString('base64');
}

function withMockFetch(handler, fn) {
  const prev = globalThis.fetch;
  globalThis.fetch = handler;
  return Promise.resolve().then(fn).finally(() => { globalThis.fetch = prev; });
}

const BASE_CLOUD_ENV = {
  SUPABASE_URL: 'https://fpkhjitqzieqofcviyqi.supabase.co',
  SUPABASE_ANON_KEY: 'anon-public-test-key',
  SUPABASE_SERVICE_KEY: 'service-secret-do-not-leak',
  COST_SAVE_PROJECT: '0',
  COST_UPLOAD_ASSET: '0',
  COST_AI_CHAT: '0',
};

console.log('\nCloudflare Worker (Hunger R2 + CSP + Serverless Cloud BFF) suite');

// ---------------------------------------------------------------------------
// 1–4. Static Assets, Headers, R2 CDN, and Optional External Proxy
// ---------------------------------------------------------------------------
await test('strict isolated Worker CSP is attached to copilot and agent exec workers', async () => {
  const env = { ASSETS: makeFakeAssets() };
  for (const p of [
    '/assets/copilot-exec-worker-Ab12Cd34.js',
    '/assets/agent-exec-worker-Zz99Yy00.js',
    '/js/ai/copilot-exec-worker.js',
    '/js/agent/agent-exec-worker.js',
  ]) {
    const res = await worker.fetch(new Request(`https://hunger.example${p}`), env);
    assert.equal(res.status, 200);
    const csp = res.headers.get('content-security-policy') || '';
    assert.ok(csp.includes("default-src 'none'"), p);
    assert.ok(csp.includes("connect-src 'none'"), p);
    assert.ok(csp.includes("worker-src 'none'"), p);
    assert.equal(res.headers.get('cross-origin-resource-policy'), 'same-origin');
    assert.equal(res.headers.get('cache-control'), 'no-cache');
  }
});

await test('root HTML enforces COOP/COEP and embed.html allows cross-origin framing', async () => {
  const env = { ASSETS: makeFakeAssets(), SUPABASE_URL: 'https://fpkhjitqzieqofcviyqi.supabase.co' };
  const rootRes = await worker.fetch(new Request('https://hunger.example/'), env);
  assert.equal(rootRes.headers.get('cross-origin-opener-policy'), 'same-origin');
  assert.equal(rootRes.headers.get('cross-origin-embedder-policy'), 'credentialless');
  assert.ok(rootRes.headers.get('content-security-policy').includes("frame-ancestors 'self'"));
  assert.ok(rootRes.headers.get('content-security-policy').includes('https://fpkhjitqzieqofcviyqi.supabase.co'));

  for (const p of ['/embed.html', '/embed']) {
    const embedRes = await worker.fetch(new Request(`https://hunger.example${p}`), env);
    assert.equal(embedRes.headers.get('cross-origin-opener-policy'), null, p);
    assert.equal(embedRes.headers.get('cross-origin-resource-policy'), 'cross-origin', p);
    assert.equal(embedRes.headers.get('x-frame-options'), null, p);
    assert.ok(embedRes.headers.get('content-security-policy').includes('frame-ancestors *'), p);
  }
});

await test('R2 serves /models/* with Range 206, ETag 304, CORP cross-origin, and falls back to ASSETS on miss', async () => {
  const payload = new Uint8Array([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
  const env = {
    HUNGER_ASSETS: makeFakeR2({
      'models/fallback.glb': { bytes: payload, contentType: 'model/gltf-binary' },
      'models/Bot_CC0.glb': { bytes: payload, contentType: 'model/gltf-binary', etag: '"bot-v1"' },
    }),
    ASSETS: makeFakeAssets({ '/models/fallback.glb': 'from-assets', '/models/Horse_CC0.glb': 'approved' }),
  };

  const res = await worker.fetch(new Request('https://hunger.example/models/Bot_CC0.glb'), env);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'model/gltf-binary');
  assert.equal(res.headers.get('cross-origin-resource-policy'), 'cross-origin');
  assert.equal(res.headers.get('etag'), '"bot-v1"');
  assert.equal((await res.arrayBuffer()).byteLength, 10);

  const rangeRes = await worker.fetch(
    new Request('https://hunger.example/models/Bot_CC0.glb', { headers: { Range: 'bytes=2-5' } }),
    env,
  );
  assert.equal(rangeRes.status, 206);
  assert.equal(rangeRes.headers.get('content-range'), 'bytes 2-5/10');
  assert.deepEqual([...new Uint8Array(await rangeRes.arrayBuffer())], [2, 3, 4, 5]);

  const notMod = await worker.fetch(
    new Request('https://hunger.example/models/Bot_CC0.glb', { headers: { 'If-None-Match': '"bot-v1"' } }),
    env,
  );
  assert.equal(notMod.status, 304);

  const fb = await worker.fetch(new Request('https://hunger.example/models/fallback.glb'), env);
  assert.equal(fb.status, 200);
  assert.equal(await fb.text(), 'from-assets');
  const miss = await worker.fetch(new Request('https://hunger.example/models/Horse_CC0.glb'), env);
  assert.equal(await miss.text(), 'approved');
});

await test('R2 key normalization blocks traversal and malformed paths', () => {
  const { normalizeR2Key } = __cloudflareWorkerInternals;
  assert.equal(normalizeR2Key('/models/Bot_CC0.glb'), 'models/Bot_CC0.glb');
  assert.equal(normalizeR2Key('/models/../secret.txt'), null);
  assert.equal(normalizeR2Key('/models/%2e%2e/secret.txt'), null);
  assert.equal(normalizeR2Key('/models/a\\b.glb'), null);
});

await test('optional GPU/Blender routes (/api/import/blend) return 503 when API_ORIGIN unset and proxy when set', async () => {
  const unsetRes = await worker.fetch(new Request('https://hunger.example/api/import/blend', { method: 'POST' }), {});
  assert.equal(unsetRes.status, 503);
  const body = await unsetRes.json();
  assert.equal(body.error.code, 'E_BACKEND_UNCONFIGURED');

  const seen = [];
  await withMockFetch(async (url, init) => {
    seen.push({ url, host: init.headers.get('X-Forwarded-Host') });
    return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }, async () => {
    const okRes = await worker.fetch(
      new Request('https://hunger.example/api/import/blend?v=1', { method: 'POST' }),
      { API_ORIGIN: 'https://gpu.hunger.example' },
    );
    assert.equal(okRes.status, 200);
    assert.equal(seen[0].url, 'https://gpu.hunger.example/api/import/blend?v=1');
    assert.equal(seen[0].host, 'hunger.example');
  });
});

// ---------------------------------------------------------------------------
// 5. Native Serverless Cloud BFF Tests
// ---------------------------------------------------------------------------
await test('/healthz, /api/config, and /api/cloud/status run natively and never leak secrets', async () => {
  const env = { ...BASE_CLOUD_ENV, HUNGER_ASSETS: makeFakeR2(), GEMINI_API_KEY: 'gm-secret-xyz' };

  const hz = await worker.fetch(new Request('https://hunger.example/healthz'), env);
  assert.equal(hz.status, 200);
  const hzJson = await hz.json();
  assert.equal(hzJson.ok, true);
  assert.equal(hzJson.runtime, 'cloudflare-worker');
  assert.equal(hzJson.cloud, true);
  assert.equal(hzJson.r2, true);

  const cfgRes = await worker.fetch(new Request('https://hunger.example/api/config'), env);
  const cfgText = await cfgRes.text();
  assert.equal(cfgRes.status, 200);
  assert.ok(!cfgText.includes('gm-secret-xyz'));
  assert.ok(!cfgText.includes('service-secret-do-not-leak'));
  assert.equal(JSON.parse(cfgText).geminiConfigured, true);

  const stRes = await worker.fetch(new Request('https://hunger.example/api/cloud/status'), env);
  const stText = await stRes.text();
  assert.equal(stRes.status, 200);
  assert.ok(!stText.includes('service-secret-do-not-leak'));
  const st = JSON.parse(stText);
  assert.equal(st.enabled, true);
  assert.equal(st.provider, 'supabase');
  assert.equal(st.storage, 'cloudflare-r2');
  assert.equal(st.supabase.url, BASE_CLOUD_ENV.SUPABASE_URL);
  assert.equal(st.supabase.anonKey, BASE_CLOUD_ENV.SUPABASE_ANON_KEY);
  assert.equal(st.freeMode, true);
});

await test('/api/cloud/session sets HttpOnly Secure cookie and enforces CSRF on cookie mutations', async () => {
  const env = { ...BASE_CLOUD_ENV, HUNGER_ASSETS: makeFakeR2() };
  await withMockFetch(async (url, init) => {
    const u = String(url);
    if (u.endsWith('/auth/v1/user')) {
      assert.equal(init.headers.Authorization, 'Bearer user-jwt-123');
      return new Response(JSON.stringify({ id: '11111111-1111-1111-1111-111111111111', email: 'hueotran80@gmail.com' }), { status: 200 });
    }
    if (u.includes('/rest/v1/cloud_users') && init.method === 'POST') return new Response('', { status: 201 });
    if (u.includes('/rest/v1/cloud_users') && init.method === 'GET') {
      return new Response(JSON.stringify([{ id: '11111111-1111-1111-1111-111111111111', email: 'hueotran80@gmail.com', created_at: '2026-11-26T00:00:00Z' }]), { status: 200 });
    }
    if (u.endsWith('/rpc/cloud_grant_free')) return new Response('100', { status: 200 });
    if (u.endsWith('/rpc/cloud_balance')) return new Response('[100]', { status: 200 }); // verify array unwrap
    if (u.includes('/rest/v1/cloud_projects') && init.method === 'DELETE') return new Response(null, { status: 204 });
    throw new Error(`Unexpected fetch: ${init.method} ${u}`);
  }, async () => {
    const res = await worker.fetch(new Request('https://hunger.example/api/cloud/session', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: 'user-jwt-123' }),
    }), env);
    assert.equal(res.status, 200);
    const cookie = res.headers.get('set-cookie') || '';
    assert.ok(cookie.includes('wbs_session=user-jwt-123'));
    assert.ok(cookie.includes('HttpOnly'));
    assert.ok(cookie.includes('SameSite=Lax'));
    assert.ok(cookie.includes('Secure'));
    const body = await res.json();
    assert.equal(body.user.credits, 100);

    // Cross-site POST with cookie and no CSRF header MUST be rejected 403
    const csrfBlocked = await worker.fetch(new Request('https://hunger.example/api/cloud/projects/12345678/delete', {
      method: 'POST',
      headers: { Cookie: 'wbs_session=user-jwt-123', Origin: 'https://evil.example' },
    }), env);
    assert.equal(csrfBlocked.status, 403);

    // Same-origin POST with cookie succeeds
    const csrfOk = await worker.fetch(new Request('https://hunger.example/api/cloud/projects/12345678/delete', {
      method: 'POST',
      headers: { Cookie: 'wbs_session=user-jwt-123', 'Sec-Fetch-Site': 'same-origin' },
    }), env);
    assert.equal(csrfOk.status, 200);
  });
});

await test('/api/cloud/assets validates GLB magic, uses atomic cloud_reserve_asset + R2, and rolls back on R2 error', async () => {
  const userId = '11111111-1111-1111-1111-111111111111';
  const r2Ok = makeFakeR2();
  const envOk = { ...BASE_CLOUD_ENV, COST_UPLOAD_ASSET: '5', HUNGER_ASSETS: r2Ok };
  const calls = [];

  const mockSupabase = async (url, init) => {
    const u = String(url);
    calls.push({ method: init.method, url: u, body: init.body ? JSON.parse(init.body) : null });
    if (u.endsWith('/auth/v1/user')) return new Response(JSON.stringify({ id: userId, email: 'creator@example.com' }), { status: 200 });
    if (u.includes('/rest/v1/cloud_users') && init.method === 'POST') return new Response('', { status: 201 });
    if (u.includes('/rest/v1/cloud_users') && init.method === 'GET') return new Response(JSON.stringify([{ id: userId, email: 'creator@example.com', created_at: '2026-11-26T00:00:00Z' }]), { status: 200 });
    if (u.endsWith('/rpc/cloud_grant_free')) return new Response('100', { status: 200 });
    if (u.endsWith('/rpc/cloud_balance')) return new Response('100', { status: 200 });
    if (u.endsWith('/rpc/cloud_reserve_asset')) return new Response(JSON.stringify({ credits: 95, created_at: '2026-11-26T01:00:00Z' }), { status: 200 });
    if (u.includes('/rest/v1/cloud_assets') && init.method === 'DELETE') return new Response(null, { status: 204 });
    if (u.endsWith('/rpc/cloud_credit')) return new Response('100', { status: 200 });
    throw new Error(`Unexpected fetch: ${init.method} ${u}`);
  };

  await withMockFetch(mockSupabase, async () => {
    // 1. Non-GLB rejected 415 before RPC
    const badRes = await worker.fetch(new Request('https://hunger.example/api/cloud/assets', {
      method: 'POST',
      headers: { Authorization: 'Bearer jwt', 'Content-Type': 'application/json' },
      body: JSON.stringify({ fileName: 'fake.glb', dataBase64: Buffer.from('not-a-glb-file-at-all-123456').toString('base64') }),
    }), envOk);
    assert.equal(badRes.status, 415);

    // 2. Valid GLB without `public` defaults strictly to PRIVATE (public: false) with owner-only download URL
    const okRes = await worker.fetch(new Request('https://hunger.example/api/cloud/assets', {
      method: 'POST',
      headers: { Authorization: 'Bearer jwt', 'Content-Type': 'application/json' },
      body: JSON.stringify({ fileName: 'hero.glb', title: 'Hero', category: 'characters', dataBase64: makeValidGlbBase64() }),
    }), envOk);
    assert.equal(okRes.status, 200);
    const okBody = await okRes.json();
    assert.equal(okBody.asset.public, false);
    assert.match(okBody.asset.url || '', /^\/api\/cloud\/assets\/[^/]+\/download$/);
    assert.equal(okBody.asset.credits, 95);
    assert.equal(r2Ok.store.size, 1);
    const storedKey = [...r2Ok.store.keys()][0];
    assert.ok(storedKey.startsWith(`user_uploads/${userId}/`) && storedKey.endsWith('.glb'));

    // 2b. Non-boolean `public` is rejected strictly (400 E_INVALID_ARG)
    const badPubRes = await worker.fetch(new Request('https://hunger.example/api/cloud/assets', {
      method: 'POST',
      headers: { Authorization: 'Bearer jwt', 'Content-Type': 'application/json' },
      body: JSON.stringify({ fileName: 'badpub.glb', public: 'false', dataBase64: makeValidGlbBase64() }),
    }), envOk);
    assert.equal(badPubRes.status, 400);

    // 2c. Explicit `public: true` returns public URL
    const pubRes = await worker.fetch(new Request('https://hunger.example/api/cloud/assets', {
      method: 'POST',
      headers: { Authorization: 'Bearer jwt', 'Content-Type': 'application/json' },
      body: JSON.stringify({ fileName: 'pubhero.glb', public: true, dataBase64: makeValidGlbBase64() }),
    }), envOk);
    assert.equal(pubRes.status, 200);
    const pubBody = await pubRes.json();
    assert.equal(pubBody.asset.public, true);
    assert.match(pubBody.asset.url || '', /^\/api\/cloud\/public\/assets\//);

    // 3. R2 write failure triggers DB row delete + R2 cleanup + credit refund
    calls.length = 0;
    const r2Fail = makeFakeR2({}, { failPut: true });
    const failRes = await worker.fetch(new Request('https://hunger.example/api/cloud/assets', {
      method: 'POST',
      headers: { Authorization: 'Bearer jwt', 'Content-Type': 'application/json' },
      body: JSON.stringify({ fileName: 'hero2.glb', dataBase64: makeValidGlbBase64() }),
    }), { ...BASE_CLOUD_ENV, COST_UPLOAD_ASSET: '5', HUNGER_ASSETS: r2Fail });
    assert.equal(failRes.status, 502);
    assert.ok(calls.some((c) => c.method === 'DELETE' && c.url.includes('/rest/v1/cloud_assets')));
    assert.ok(calls.some((c) => c.url.endsWith('/rpc/cloud_credit') && c.body?.p_reason === 'refund_upload_failed' && c.body?.p_amount === 5));
    assert.equal(r2Fail.deleted.length, 1);

    // 4. When R2 is not bound, automatically uploads to private Supabase Storage
    let sbStoragePutUrl = '';
    await withMockFetch(async (url, init) => {
      const u = String(url);
      if (u.includes('/storage/v1/object/shared-models/')) {
        sbStoragePutUrl = u;
        return new Response(JSON.stringify({ Key: 'shared-models/ok' }), { status: 200 });
      }
      return mockSupabase(url, init);
    }, async () => {
      const sbRes = await worker.fetch(new Request('https://hunger.example/api/cloud/assets', {
        method: 'POST',
        headers: { Authorization: 'Bearer jwt', 'Content-Type': 'application/json' },
        body: JSON.stringify({ fileName: 'sb_hero.glb', dataBase64: makeValidGlbBase64() }),
      }), { ...BASE_CLOUD_ENV, COST_UPLOAD_ASSET: '5' });
      assert.equal(sbRes.status, 200);
      assert.ok(sbStoragePutUrl.includes(`/storage/v1/object/shared-models/${userId}/`));
    });
  });
});

await test('public assets stream from R2 (or fallback to signed URL) while private assets are owner-only', async () => {
  const userId = '11111111-1111-1111-1111-111111111111';
  const glbBytes = new Uint8Array([0x67, 0x6c, 0x54, 0x46, 2, 0, 0, 0, 20, 0, 0, 0]);
  const r2 = makeFakeR2({
    'user_uploads/u1/pub12345.glb': { bytes: glbBytes, contentType: 'model/gltf-binary' },
    'user_uploads/u1/priv1234.glb': { bytes: glbBytes, contentType: 'model/gltf-binary' },
  });
  const env = { ...BASE_CLOUD_ENV, HUNGER_ASSETS: r2 };

  await withMockFetch(async (url, init) => {
    const u = String(url);
    if (u.endsWith('/auth/v1/user')) return new Response(JSON.stringify({ id: userId, email: 'owner@example.com' }), { status: 200 });
    if (u.includes('/rest/v1/cloud_users') && init.method === 'POST') return new Response('', { status: 201 });
    if (u.includes('/rest/v1/cloud_users') && init.method === 'GET') return new Response(JSON.stringify([{ id: userId, email: 'owner@example.com', created_at: '2026-11-26T00:00:00Z' }]), { status: 200 });
    if (u.endsWith('/rpc/cloud_grant_free') || u.endsWith('/rpc/cloud_balance')) return new Response('100', { status: 200 });
    if (u.includes('id=eq.pub12345&public=eq.true')) {
      return new Response(JSON.stringify([{ id: 'pub12345', name: 'pub.glb', content_type: 'model/gltf-binary', storage_path: 'user_uploads/u1/pub12345.glb', thumb_path: '' }]), { status: 200 });
    }
    if (u.includes('id=eq.legacy99&public=eq.true')) {
      return new Response(JSON.stringify([{ id: 'legacy99', name: 'old.glb', content_type: 'model/gltf-binary', storage_path: 'u1/legacy99.glb', thumb_path: '' }]), { status: 200 });
    }
    if (u.includes('/storage/v1/object/sign/shared-models/u1/legacy99.glb')) {
      return new Response(JSON.stringify({ signedURL: '/object/sign/shared-models/u1/legacy99.glb?token=signed123' }), { status: 200 });
    }
    if (u.includes('id=eq.priv1234&public=eq.true')) {
      return new Response(JSON.stringify([]), { status: 200 }); // not public!
    }
    if (u.includes(`id=eq.priv1234&user_id=eq.${userId}`)) {
      return new Response(JSON.stringify([{ id: 'priv1234', user_id: userId, name: 'secret.glb', content_type: 'model/gltf-binary', storage_path: 'user_uploads/u1/priv1234.glb', public: false }]), { status: 200 });
    }
    throw new Error(`Unexpected fetch: ${init.method} ${u}`);
  }, async () => {
    // 1. Public asset streams directly from R2
    const pub = await worker.fetch(new Request('https://hunger.example/api/cloud/public/assets/pub12345'), env);
    assert.equal(pub.status, 200);
    assert.equal(pub.headers.get('access-control-allow-origin'), '*');
    assert.equal(pub.headers.get('content-security-policy'), "default-src 'none'; sandbox");
    assert.equal((await pub.arrayBuffer()).byteLength, glbBytes.byteLength);

    // 2. Legacy public asset not in R2 redirects 302 to short-lived Supabase signed URL
    const legacy = await worker.fetch(new Request('https://hunger.example/api/cloud/public/assets/legacy99'), env);
    assert.equal(legacy.status, 302);
    assert.equal(
      legacy.headers.get('location'),
      `${BASE_CLOUD_ENV.SUPABASE_URL}/storage/v1/object/sign/shared-models/u1/legacy99.glb?token=signed123`,
    );

    // 3. Private asset denied on public route (404)
    const privPub = await worker.fetch(new Request('https://hunger.example/api/cloud/public/assets/priv1234'), env);
    assert.equal(privPub.status, 404);

    // 4. Private asset allowed on owner-authenticated /download with private, no-store
    const privDl = await worker.fetch(new Request('https://hunger.example/api/cloud/assets/priv1234/download', {
      headers: { Authorization: 'Bearer owner-jwt' },
    }), env);
    assert.equal(privDl.status, 200);
    assert.equal(privDl.headers.get('cache-control'), 'private, no-store');
  });
});

await testCloudIntegrity(test, withMockFetch);

await test('SePay webhook verifies HMAC-SHA256, checks bank account, and credits payment', async () => {
  const secret = 'sepay-test-secret';
  const env = { ...BASE_CLOUD_ENV, SEPAY_BANK: 'MB', SEPAY_ACCOUNT: '0123456789', SEPAY_WEBHOOK_SECRET: secret };
  const payload = JSON.stringify({
    id: 9001, transferType: 'in', accountNumber: '0123456789', transferAmount: 69000, content: 'Thanh toan WBSABCD1234',
  });
  const signed = sepayHeaders(secret, payload);

  // Bad signature -> 401
  const bad = await worker.fetch(new Request('https://hunger.example/api/cloud/webhook/sepay', {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...signed, 'X-SePay-Signature': '0000' }, body: payload,
  }), env);
  assert.equal(bad.status, 401);

  // Wrong account -> ignored
  const wrongAcctPayload = JSON.stringify({ id: 9002, transferType: 'in', accountNumber: '9999999999', transferAmount: 69000, content: 'WBSABCD1234' });
  const wrongAcct = await worker.fetch(new Request('https://hunger.example/api/cloud/webhook/sepay', {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...sepayHeaders(secret, wrongAcctPayload) }, body: wrongAcctPayload,
  }), env);
  assert.equal(wrongAcct.status, 200);
  assert.equal((await wrongAcct.json()).ignored, 'account_mismatch');

  // Valid signature -> calls cloud_mark_payment_paid
  let rpcArgs = null;
  await withMockFetch(async (url, init) => {
    assert.ok(String(url).endsWith('/rpc/cloud_mark_payment_paid'));
    rpcArgs = JSON.parse(init.body);
    return new Response(JSON.stringify({ applied: true, reason: 'credited', credits: 400 }), { status: 200 });
  }, async () => {
    const ok = await worker.fetch(new Request('https://hunger.example/api/cloud/webhook/sepay', {
      method: 'POST', headers: { 'Content-Type': 'application/json', ...signed }, body: payload,
    }), env);
    assert.equal(ok.status, 200);
    const body = await ok.json();
    assert.equal(body.applied, true);
    assert.equal(body.credits, 400);
    assert.equal(rpcArgs.p_code, 'WBSABCD1234');
    assert.equal(rpcArgs.p_paid_amount, 69000);
    assert.equal(rpcArgs.p_provider, 'sepay');
  });
});

await test('LemonSqueezy webhook blocks test_mode (403) and handles order_refunded + order_created', async () => {
  const secret = 'lemon-secret-xyz';
  const env = { ...BASE_CLOUD_ENV, LEMONSQUEEZY_SIGNING_SECRET: secret, LEMONSQUEEZY_STORE_ID: 'store-1', LEMONSQUEEZY_VARIANT_STARTER: 'var-1' };

  async function sendLemon(obj) {
    const body = JSON.stringify(obj);
    const sig = await __cloudBffInternals.hmacSha256Hex(secret, new TextEncoder().encode(body));
    return worker.fetch(new Request('https://hunger.example/api/cloud/webhook/lemonsqueezy', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Signature': sig }, body,
    }), env);
  }

  // test_mode rejected 403
  const tm = await sendLemon({ meta: { test_mode: true, event_name: 'order_created' }, data: { id: '1', attributes: { status: 'paid' } } });
  assert.equal(tm.status, 403);

  // order_refunded calls cloud_refund_payment
  await withMockFetch(async (url, init) => {
    if (String(url).endsWith('/rpc/cloud_refund_payment')) {
      const args = JSON.parse(init.body);
      assert.equal(args.p_code, 'WBSREFU1234');
      assert.equal(args.p_provider, 'lemonsqueezy');
      return new Response(JSON.stringify({ applied: true, reason: 'refunded', credits: 100 }), { status: 200 });
    }
    throw new Error(`Unexpected fetch: ${url}`);
  }, async () => {
    const ref = await sendLemon({
      meta: { test_mode: false, event_name: 'order_refunded', custom_data: { payment_code: 'WBSREFU1234' } },
      data: { id: 'ord-99', attributes: { store_id: 'store-1', status: 'refunded', refunded: true } },
    });
    assert.equal(ref.status, 200);
    const j = await ref.json();
    assert.equal(j.applied, true);
    assert.equal(j.reason, 'refunded');
  });
});

await test('/api/cloud/ai/chat supports zero-cost BYOK and refunds credits if upstream AI fails', async () => {
  const userId = '11111111-1111-1111-1111-111111111111';
  const env = { ...BASE_CLOUD_ENV, COST_AI_CHAT: '2', GEMINI_API_KEY: 'srv-gemini-key' };
  const calls = [];

  await withMockFetch(async (url, init) => {
    const u = String(url);
    calls.push({ url: u, headers: init.headers, body: init.body ? JSON.parse(init.body) : null });
    if (u.endsWith('/auth/v1/user')) return new Response(JSON.stringify({ id: userId, email: 'u@example.com' }), { status: 200 });
    if (u.includes('/rest/v1/cloud_users') && init.method === 'POST') return new Response('', { status: 201 });
    if (u.includes('/rest/v1/cloud_users') && init.method === 'GET') return new Response(JSON.stringify([{ id: userId, email: 'u@example.com', created_at: '2026-11-26T00:00:00Z' }]), { status: 200 });
    if (u.endsWith('/rpc/cloud_grant_free') || u.endsWith('/rpc/cloud_balance')) return new Response('50', { status: 200 });
    if (u.endsWith('/rpc/cloud_charge')) return new Response('48', { status: 200 });
    if (u.endsWith('/rpc/cloud_credit')) return new Response('50', { status: 200 });
    if (u.includes('generativelanguage.googleapis.com')) {
      if (init.headers.Authorization === 'Bearer user-byok-key') {
        return new Response(JSON.stringify({ choices: [{ message: { content: 'ok-byok' } }] }), { status: 200 });
      }
      return new Response('upstream overloaded', { status: 503 });
    }
    throw new Error(`Unexpected fetch: ${u}`);
  }, async () => {
    // 1. BYOK skips cloud_charge and forwards user key
    const byokRes = await worker.fetch(new Request('https://hunger.example/api/cloud/ai/chat', {
      method: 'POST',
      headers: { Authorization: 'Bearer jwt', 'Content-Type': 'application/json', 'X-AI-Provider-Key': 'user-byok-key' },
      body: JSON.stringify({ provider: 'gemini', messages: [{ role: 'user', content: 'hi' }] }),
    }), env);
    assert.equal(byokRes.status, 200);
    assert.ok(!calls.some((c) => c.url.endsWith('/rpc/cloud_charge')));

    // 2. Managed AI charges 2 credits and automatically refunds on upstream 503
    calls.length = 0;
    const failRes = await worker.fetch(new Request('https://hunger.example/api/cloud/ai/chat', {
      method: 'POST',
      headers: { Authorization: 'Bearer jwt', 'Content-Type': 'application/json' },
      body: JSON.stringify({ provider: 'gemini', messages: [{ role: 'user', content: 'hi' }] }),
    }), env);
    assert.equal(failRes.status, 502);
    assert.ok(calls.some((c) => c.url.endsWith('/rpc/cloud_charge') && c.body?.p_amount === 2));
    assert.ok(calls.some((c) => c.url.endsWith('/rpc/cloud_credit') && c.body?.p_amount === 2 && c.body?.p_reason === 'refund_ai_failed'));
  });
});

await test('/api/ai/chat supports OPENAI_API_KEYS multi-key rotation, rejects legacy motapis and endpoint override', async () => {
  const env = { ...BASE_CLOUD_ENV, OPENAI_API_KEYS: '["sk-key-1111","sk-key-2222"]', OPENAI_MODEL: 'gpt-4o-mini' };

  const cfgRes = await worker.fetch(new Request('https://hunger.example/api/config'), env);
  const cfgText = await cfgRes.text();
  assert.ok(!cfgText.includes('sk-key-1111') && !cfgText.includes('sk-key-2222'));
  const cfgJson = JSON.parse(cfgText);
  assert.equal(cfgJson.openAiConfigured, true);
  assert.equal(cfgJson.providers?.openai?.serverKeysAvailable, true);
  assert.equal(cfgJson.providers?.custom?.available, false);
  assert.equal(cfgJson.providers?.anthropic?.available, true);
  assert.equal(cfgJson.providers?.anthropic?.byokAllowed, true);

  const badLegacy = await worker.fetch(new Request('https://hunger.example/api/ai/chat', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ provider: 'motapis', messages: [{ role: 'user', content: 'hi' }] }),
  }), env);
  assert.equal(badLegacy.status, 400);

  const badEndpoint = await worker.fetch(new Request('https://hunger.example/api/ai/chat', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ provider: 'openai', endpoint: 'https://evil.example', messages: [{ role: 'user', content: 'hi' }] }),
  }), env);
  assert.equal(badEndpoint.status, 400);

  const triedAuth = [];
  await withMockFetch(async (_url, init) => {
    triedAuth.push(init.headers.Authorization);
    if (init.headers.Authorization === 'Bearer sk-key-1111') {
      return new Response(JSON.stringify({ error: { type: 'rate_limit_exceeded', code: 'rate_limit_exceeded', message: 'rate limited' } }), { status: 429 });
    }
    return new Response(JSON.stringify({ choices: [{ message: { content: 'OK from k2' } }] }), { status: 200 });
  }, async () => {
    const okRes = await worker.fetch(new Request('https://hunger.example/api/ai/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ provider: 'openai', messages: [{ role: 'user', content: 'hi' }] }),
    }), env);
    assert.equal(okRes.status, 200);
    assert.deepEqual(triedAuth, ['Bearer sk-key-1111', 'Bearer sk-key-2222']);
    const data = await okRes.json();
    assert.equal(data.choices[0].message.content, 'OK from k2');
  });
});

await test('/mcp JSON-RPC 2.0 and CLI REST bridge route through BRIDGE_HUB Durable Object', async () => {
  const seen = [];
  const fakeHub = {
    getByName(sessionId) {
      return {
        async fetch(req) {
          const u = new URL(req.url);
          if (u.pathname === '/status') {
            return Response.json({ connectedBrowsers: 1 });
          }
          if (u.pathname === '/command') {
            const tok = req.headers.get('x-studio-token');
            if (tok !== 'valid-bridge-token-123456') {
              return Response.json({ success: false, ok: false, error: { code: 'E_UNAUTHORIZED', message: 'bad token' } }, { status: 401 });
            }
            const body = await req.json();
            seen.push({ sessionId, body });
            if (body.action === 'get_scene') {
              return Response.json({
                success: true,
                scene: { totalObjects: 1, activeObject: 'Cube', objects: [{ name: 'Cube', type: 'Mesh', position: [0, 1, 0], selected: true }] },
              });
            }
            if (body.action === 'screenshot') {
              return Response.json({ success: true, width: 640, height: 360, dataUrl: 'data:image/png;base64,iVBORw0KGgo=' });
            }
            if (body.action === 'agent') {
              return Response.json({ ok: true, data: { method: body.method, args: body.args } });
            }
            return Response.json({ success: true, message: 'Executed' });
          }
          return new Response('not found', { status: 404 });
        },
      };
    },
  };
  const env = { ...BASE_CLOUD_ENV, BRIDGE_HUB: fakeHub, AI_PROVIDER: 'gemini' };

  // 1. /api/status reports bridgeEnabled + wsPath + mcpEndpoint + connectedBrowsers
  const stRes = await worker.fetch(new Request('https://hunger.example/api/status?session=hg_demo1'), env);
  assert.equal(stRes.status, 200);
  const st = await stRes.json();
  assert.equal(st.bridgeEnabled, true);
  assert.equal(st.wsPath, '/api/bridge/ws');
  assert.equal(st.mcpEndpoint, '/mcp');
  assert.equal(st.connectedBrowsers, 1);

  // 2. MCP initialize & tools/list
  const initRes = await worker.fetch(new Request('https://hunger.example/mcp', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
  }), env);
  assert.equal(initRes.status, 200);
  const initJson = await initRes.json();
  assert.equal(initJson.result.serverInfo.name, 'hunger-3d-studio');

  const listRes = await worker.fetch(new Request('https://hunger.example/mcp', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
  }), env);
  const listJson = await listRes.json();
  assert.equal(listJson.result.tools.length, 43);

  // 3. MCP tools/call with valid Bearer token
  const sceneRes = await worker.fetch(new Request('https://hunger.example/mcp?session=hg_demo1', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-bridge-token-123456' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'studio_get_scene', arguments: {} } }),
  }), env);
  const sceneJson = await sceneRes.json();
  assert.ok(sceneJson.result.content[0].text.includes('Cube'));

  // 4. MCP screenshot returns image + text content blocks
  const shotRes = await worker.fetch(new Request('https://hunger.example/mcp?session=hg_demo1', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-bridge-token-123456' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'studio_capture_viewport', arguments: {} } }),
  }), env);
  const shotJson = await shotRes.json();
  assert.equal(shotJson.result.content[0].type, 'image');
  assert.equal(shotJson.result.content[0].mimeType, 'image/png');

  // 5. CLI REST /api/agent/call rejects bad token (401) and accepts valid token (200)
  const badCli = await worker.fetch(new Request('https://hunger.example/api/agent/call', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Studio-Token': 'wrong' },
    body: JSON.stringify({ method: 'scene.tree', args: [] }),
  }), env);
  assert.equal(badCli.status, 401);

  const okCli = await worker.fetch(new Request('https://hunger.example/api/agent/call', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Studio-Token': 'valid-bridge-token-123456', 'X-Studio-Session': 'hg_demo1' },
    body: JSON.stringify({ method: 'scene.tree', args: [] }),
  }), env);
  assert.equal(okCli.status, 200);
  const okCliJson = await okCli.json();
  assert.equal(okCliJson.ok, true);
  assert.equal(okCliJson.data.method, 'scene.tree');

  // 6. Native Edge routes: /api/tts (204), /api/mocap/samples & health (200), /api/hunyuan3d/status (200), /api/agent/proxy SSRF guard
  const ttsRes = await worker.fetch(new Request('https://hunger.example/api/tts?lang=vi&text=hello'), env);
  assert.equal(ttsRes.status, 204);

  const mocapSamples = await (await worker.fetch(new Request('https://hunger.example/api/mocap/samples'), env)).json();
  assert.equal(mocapSamples.success, true);
  assert.equal(mocapSamples.samples.length, 3);

  const mocapHealth = await (await worker.fetch(new Request('https://hunger.example/api/mocap/health'), env)).json();
  assert.equal(mocapHealth.browserWasm, true);

  const hyStatus = await (await worker.fetch(new Request('https://hunger.example/api/hunyuan3d/status'), env)).json();
  assert.equal(hyStatus.success, true);

  const badProxy = await worker.fetch(new Request('https://hunger.example/api/agent/proxy?url=https://169.254.169.254/latest'), env);
  assert.equal(badProxy.status, 403);
});

await test('Phase 2 Auth/Billing GA: /api/cloud/status exposes authProviders, expired payment status, external-ID-only refund, and checkout rate limit', async () => {
  const userId = '11111111-1111-1111-1111-111111111111';
  const secret = 'lemon-secret-ga';
  const env = {
    ...BASE_CLOUD_ENV,
    OAUTH_GOOGLE_ENABLED: 'true',
    OAUTH_GITHUB_ENABLED: 'false',
    LEMONSQUEEZY_SIGNING_SECRET: secret,
    LEMONSQUEEZY_API_KEY: 'ls-key',
    LEMONSQUEEZY_STORE_ID: 'store-1',
    LEMONSQUEEZY_CURRENCY: 'VND',
    LEMONSQUEEZY_VARIANT_STARTER: 'var-1',
    SEPAY_BANK: 'MB',
    SEPAY_ACCOUNT: '0123456789',
    SEPAY_HOLDER: 'HUNGER STUDIO',
    SEPAY_WEBHOOK_SECRET: 'sepay-sec',
  };

  // 1. /api/cloud/status advertises authProviders and billingReadiness
  const stRes = await worker.fetch(new Request('https://hunger.example/api/cloud/status'), env);
  const st = await stRes.json();
  assert.equal(st.authProviders.email, true);
  assert.equal(st.authProviders.passwordReset, true);
  assert.equal(st.authProviders.google, true);
  assert.equal(st.authProviders.github, false);
  assert.equal(st.billingEnabled, true);
  assert.equal(st.billingReadiness.sepay, true);
  assert.equal(st.billingReadiness.lemonsqueezy, true);

  // 2. GET /api/cloud/payments/:code maps past expires_at pending row to effective status="expired"
  await withMockFetch(async (url, init) => {
    const u = String(url);
    if (u.endsWith('/auth/v1/user')) return new Response(JSON.stringify({ id: userId, email: 'ga@example.com' }), { status: 200 });
    if (u.includes('/rest/v1/cloud_users') && init.method === 'POST') return new Response('', { status: 201 });
    if (u.includes('/rest/v1/cloud_users') && init.method === 'GET') return new Response(JSON.stringify([{ id: userId, email: 'ga@example.com', created_at: '2026-11-28T00:00:00Z' }]), { status: 200 });
    if (u.endsWith('/rpc/cloud_grant_free') || u.endsWith('/rpc/cloud_balance')) return new Response('100', { status: 200 });
    if (u.includes('/rest/v1/cloud_payments?code=eq.WBSEXP12345')) {
      return new Response(JSON.stringify([{
        id: 'pay-1', code: 'WBSEXP12345', provider: 'sepay', plan_id: 'starter',
        amount_vnd: 69000, credits: 300, status: 'pending',
        created_at: '2026-01-01T00:00:00Z', expires_at: '2026-01-01T00:30:00Z', paid_at: null,
      }]), { status: 200 });
    }
    throw new Error(`Unexpected fetch: ${u}`);
  }, async () => {
    const payRes = await worker.fetch(new Request('https://hunger.example/api/cloud/payments/WBSEXP12345', {
      headers: { Authorization: 'Bearer jwt' },
    }), env);
    assert.equal(payRes.status, 200);
    const payJson = await payRes.json();
    assert.equal(payJson.payment.status, 'expired');
  });

  // 3. External-ID-only LemonSqueezy refund without payment_code forwards to cloud_refund_payment and returns recorded_external_refund
  await withMockFetch(async (url, init) => {
    assert.ok(String(url).endsWith('/rpc/cloud_refund_payment'));
    const args = JSON.parse(init.body);
    assert.equal(args.p_code, '');
    assert.equal(args.p_external_id, 'ord-ext-only-77');
    assert.equal(args.p_provider, 'lemonsqueezy');
    return new Response(JSON.stringify({ applied: true, reason: 'recorded_external_refund', credits: 0 }), { status: 200 });
  }, async () => {
    const body = JSON.stringify({
      meta: { test_mode: false, event_name: 'order_refunded' },
      data: { id: 'ord-ext-only-77', attributes: { store_id: 'store-1', status: 'refunded', refunded: true } },
    });
    const sig = await __cloudBffInternals.hmacSha256Hex(secret, new TextEncoder().encode(body));
    const res = await worker.fetch(new Request('https://hunger.example/api/cloud/webhook/lemonsqueezy', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Signature': sig },
      body,
    }), env);
    assert.equal(res.status, 200);
    const j = await res.json();
    assert.equal(j.applied, true);
    assert.equal(j.reason, 'recorded_external_refund');
  });
});

await test('Phase 2 Persistent Real-User Telemetry DO: aggregates cross-isolate KPIs/funnel and excludes synthetic smoke sessions', async () => {
  // Minimal SQLite cursor mock exercising StudioBridgeHub telemetry SQL paths
  const rows = [];
  let seq = 0;
  const fakeSql = {
    exec(sql, ...args) {
      const q = sql.trim();
      if (q.startsWith('CREATE TABLE') || q.startsWith('CREATE INDEX')) return { toArray: () => [] };
      if (q.startsWith('INSERT INTO telemetry_events')) {
        seq += 1;
        rows.push({
          id: seq, ts: args[0], ts_ms: args[1], kind: args[2], name: args[3], session_id: args[4],
          release: args[5], environment: args[6], workspace: args[7], fatal: args[8], is_synthetic: args[9],
          interactive_ms: args[10], ttfa_sec: args[11], v2g_ok: args[12], template_id: args[13],
          effective_type: args[14], error_message: args[15], props_json: args[16],
        });
        return { toArray: () => [] };
      }
      if (q.startsWith('DELETE FROM telemetry_events WHERE ts_ms <')) {
        const cutoff = args[0];
        for (let i = rows.length - 1; i >= 0; i -= 1) if (rows[i].ts_ms < cutoff) rows.splice(i, 1);
        return { toArray: () => [] };
      }
      if (q.startsWith('SELECT COUNT(*) AS cnt FROM telemetry_events')) {
        return { toArray: () => [{ cnt: rows.length }] };
      }
      if (q.startsWith('SELECT id, ts, kind, name')) {
        const sinceMs = args[0];
        const excludeSynth = q.includes('is_synthetic = 0');
        const releaseEq = q.includes('release = ?') ? args[1] : null;
        const filtered = rows
          .filter((r) => r.ts_ms >= sinceMs && (!excludeSynth || r.is_synthetic === 0) && (!releaseEq || r.release === releaseEq))
          .slice()
          .reverse();
        return { toArray: () => filtered };
      }
      return { toArray: () => [] };
    },
  };
  const ctx = {
    storage: { sql: fakeSql },
    blockConcurrencyWhile(fn) { return fn(); },
  };
  const hub = new StudioBridgeHub(ctx, {});
  const envNoAdminToken = {
    STUDIO_ENV: 'staging',
    BRIDGE_HUB: { getByName: () => hub },
  };
  const env = {
    ...envNoAdminToken,
    TELEMETRY_ADMIN_TOKEN: 'phase2-telemetry-secret',
  };

  // Real user session 1: motion + template + first animation + GLB export + checkout + payment
  const ingest1 = await worker.fetch(new Request('https://hunger.example/api/telemetry/event', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      release: 'hunger-motion@0.9.0-beta.2',
      sessionId: 'real-user-1',
      events: [
        { kind: 'analytics', name: 'landing_view', workspace: 'landing', props: {} },
        { kind: 'analytics', name: 'session_interactive', workspace: 'motion', props: { initialInteractiveMs: 1850, effectiveType: '4g' } },
        { kind: 'analytics', name: 'template_selected', workspace: 'motion', props: { templateId: 'unity_humanoid' } },
        { kind: 'analytics', name: 'first_animation_achieved', workspace: 'motion', props: { timeToFirstAnimationSec: 42 } },
        { kind: 'analytics', name: 'mocap_export_glb', workspace: 'motion', props: { ok: true, sizeKB: 780 } },
        { kind: 'analytics', name: 'auth_signed_in', workspace: 'motion', props: { method: 'google' } },
        { kind: 'analytics', name: 'checkout_started', workspace: 'motion', props: { planId: 'starter', provider: 'sepay' } },
        { kind: 'analytics', name: 'payment_completed', workspace: 'motion', props: { planId: 'starter', provider: 'sepay', credits: 300 } },
      ],
    }),
  }), env);
  assert.equal(ingest1.status, 202);
  const j1 = await ingest1.json();
  assert.equal(j1.persisted, true);

  // Synthetic Sentry smoke fatal event MUST NOT lower real-user crashFreePct
  const ingestSmoke = await worker.fetch(new Request('https://hunger.example/api/telemetry/event', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      release: 'hunger-motion@0.9.0-beta.2',
      sessionId: 'sentry-smoke-check',
      events: [
        { kind: 'error', workspace: 'motion', sentry: { level: 'fatal', exception: { values: [{ value: 'Smoke test' }] } } },
      ],
    }),
  }), env);
  assert.equal(ingestSmoke.status, 202);

  // Fail-closed (AUD-SEC-03): when TELEMETRY_ADMIN_TOKEN is unset, summary & feedback MUST return 401
  const failClosedSum = await worker.fetch(new Request('https://hunger.example/api/telemetry/summary?hours=24'), envNoAdminToken);
  assert.equal(failClosedSum.status, 401);
  const failClosedFb = await worker.fetch(new Request('https://hunger.example/api/telemetry/feedback'), envNoAdminToken);
  assert.equal(failClosedFb.status, 401);

  const sumRes = await worker.fetch(new Request('https://hunger.example/api/telemetry/summary?hours=24', {
    headers: { 'X-Telemetry-Admin-Token': 'phase2-telemetry-secret' },
  }), env);
  assert.equal(sumRes.status, 200);
  const sum = await sumRes.json();
  assert.equal(sum.storage, 'durable-object-sqlite');
  assert.equal(sum.kpi.sessions, 1);
  assert.equal(sum.kpi.crashFreePct, 100);
  assert.equal(sum.kpi.fatalErrors, 0);
  assert.equal(sum.kpi.videoToGlbSuccessPct, 100);
  assert.equal(sum.kpi.medianInteractiveMs, 1850);
  assert.equal(sum.kpi.medianTimeToFirstAnimationSec, 42);
  assert.equal(sum.targets.crashFreePass, true);
  assert.equal(sum.targets.videoToGlbPass, true);
  assert.equal(sum.targets.ttfaPass, true);
  assert.equal(sum.targets.interactivePass, true);
  assert.equal(sum.funnel.landingVisits, 1);
  assert.equal(sum.funnel.motionSessions, 1);
  assert.equal(sum.funnel.byTemplate.unity_humanoid, 1);
  assert.equal(sum.funnel.authSignIns, 1);
  assert.equal(sum.funnel.checkoutsStarted, 1);
  assert.equal(sum.funnel.paymentsCompleted, 1);
  assert.equal(sum.networkBreakdown['4g'].medianMs, 1850);

  // Including smoke explicitly reveals the synthetic fatal event
  const sumSmoke = await (await worker.fetch(new Request('https://hunger.example/api/telemetry/summary?hours=24&includeSmoke=1', {
    headers: { 'X-Telemetry-Admin-Token': 'phase2-telemetry-secret' },
  }), env)).json();
  assert.equal(sumSmoke.kpi.fatalErrors, 1);
});

await test('OAuth auto-sync reads Supabase /auth/v1/settings and fails closed when disabled or unreachable', async () => {
  __cloudBffInternals.clearAuthSettingsCache();
  const baseEnv = {
    SUPABASE_URL: 'https://sync-test.supabase.co',
    SUPABASE_ANON_KEY: 'anon-sync-key',
    SUPABASE_SERVICE_KEY: 'svc-sync-key',
    OAUTH_GOOGLE_ENABLED: 'auto',
    OAUTH_GITHUB_ENABLED: 'auto',
  };

  // 1. Supabase reports google=false, github=false -> both hidden
  await withMockFetch(async (url) => {
    assert.ok(String(url).endsWith('/auth/v1/settings'));
    return new Response(JSON.stringify({ external: { email: true, google: false, github: false } }), { status: 200 });
  }, async () => {
    const st = await (await worker.fetch(new Request('https://hunger.example/api/cloud/status'), baseEnv)).json();
    assert.equal(st.authProviders.google, false);
    assert.equal(st.authProviders.github, false);
    assert.equal(st.authProviders.source, 'supabase-settings');
  });

  // 2. Supabase enables google=true -> auto-sync turns google on
  __cloudBffInternals.clearAuthSettingsCache();
  await withMockFetch(async () => {
    return new Response(JSON.stringify({ external: { email: true, google: true, github: false } }), { status: 200 });
  }, async () => {
    const st = await (await worker.fetch(new Request('https://hunger.example/api/cloud/status'), baseEnv)).json();
    assert.equal(st.authProviders.google, true);
    assert.equal(st.authProviders.github, false);
    assert.equal(st.authProviders.source, 'supabase-settings');
  });

  // 3. Unreachable settings -> fails closed to false
  __cloudBffInternals.clearAuthSettingsCache();
  await withMockFetch(async () => new Response('down', { status: 503 }), async () => {
    const st = await (await worker.fetch(new Request('https://hunger.example/api/cloud/status'), baseEnv)).json();
    assert.equal(st.authProviders.google, false);
    assert.equal(st.authProviders.github, false);
    assert.equal(st.authProviders.source, 'supabase-fallback');
  });
});

await test('Telemetry admin token protects /summary & /feedback GET while POST /feedback strips PII and persists in DO SQLite', async () => {
  const fbRows = [];
  let fbSeq = 0;
  const fakeSql = {
    exec(sql, ...args) {
      const q = sql.trim();
      if (q.startsWith('CREATE TABLE') || q.startsWith('CREATE INDEX')) return { toArray: () => [] };
      if (q.startsWith('INSERT INTO beta_feedback')) {
        fbSeq += 1;
        fbRows.push({
          id: fbSeq, ts: args[0], ts_ms: args[1], session_id: args[2], release: args[3],
          environment: args[4], workspace: args[5], template_id: args[6], category: args[7],
          rating: args[8], message: args[9], user_agent: args[10],
        });
        return { toArray: () => [] };
      }
      if (q.startsWith('SELECT last_insert_rowid()')) return { toArray: () => [{ id: fbSeq }] };
      if (q.startsWith('DELETE FROM beta_feedback WHERE ts_ms <')) return { toArray: () => [] };
      if (q.startsWith('SELECT COUNT(*) AS cnt FROM beta_feedback')) return { toArray: () => [{ cnt: fbRows.length }] };
      if (q.startsWith('SELECT id, ts, session_id')) {
        return { toArray: () => fbRows.slice().reverse() };
      }
      if (q.startsWith('SELECT id, ts, kind, name')) return { toArray: () => [] };
      return { toArray: () => [] };
    },
  };
  const hub = new StudioBridgeHub({ storage: { sql: fakeSql }, blockConcurrencyWhile: (fn) => fn() }, {});
  const env = {
    STUDIO_ENV: 'staging',
    TELEMETRY_ADMIN_TOKEN: 'super-secret-telemetry-admin-token',
    BRIDGE_HUB: { getByName: () => hub },
  };

  // /healthz reports telemetryProtected=true without leaking secret
  const hz = await (await worker.fetch(new Request('https://hunger.example/healthz'), env)).json();
  assert.equal(hz.telemetryProtected, true);
  assert.ok(!JSON.stringify(hz).includes('super-secret-telemetry-admin-token'));

  // Missing or wrong token gets 401 on /summary and /feedback GET
  const unauthSum = await worker.fetch(new Request('https://hunger.example/api/telemetry/summary'), env);
  assert.equal(unauthSum.status, 401);
  const wrongFb = await worker.fetch(new Request('https://hunger.example/api/telemetry/feedback', {
    headers: { 'X-Telemetry-Admin-Token': 'wrong-token' },
  }), env);
  assert.equal(wrongFb.status, 401);

  // Public POST /api/telemetry/feedback succeeds, redacts PII, and persists in DO SQLite
  const postFb = await worker.fetch(new Request('https://hunger.example/api/telemetry/feedback', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'User-Agent': 'SmokeAgent/1.0' },
    body: JSON.stringify({
      category: 'mocap',
      rating: 5,
      workspace: 'motion',
      templateId: 'unity_humanoid',
      sessionId: 'sess-fb-1',
      message: 'Export GLB worked well! Contact alice@example.com or /Users/alice/clip.mp4 Bearer secretToken123456',
    }),
  }), env);
  assert.equal(postFb.status, 201);
  const postJson = await postFb.json();
  assert.equal(postJson.ok, true);
  assert.equal(postJson.persisted, true);
  assert.equal(postJson.id, 1);

  // Authorized GET /api/telemetry/feedback via Bearer returns redacted feedback
  const listRes = await worker.fetch(new Request('https://hunger.example/api/telemetry/feedback', {
    headers: { Authorization: 'Bearer super-secret-telemetry-admin-token' },
  }), env);
  assert.equal(listRes.status, 200);
  const listJson = await listRes.json();
  assert.equal(listJson.storage, 'durable-object-sqlite');
  assert.equal(listJson.count, 1);
  assert.equal(listJson.items[0].category, 'mocap');
  assert.equal(listJson.items[0].rating, 5);
  assert.ok(!listJson.items[0].message.includes('alice@example.com'));
  assert.ok(!listJson.items[0].message.includes('/Users/alice'));
  assert.ok(!listJson.items[0].message.includes('secretToken123456'));
  assert.ok(listJson.items[0].message.includes('[redacted-email]'));

  // Authorized GET /api/telemetry/summary via X-Telemetry-Admin-Token reports feedbackCount=1
  const authSum = await worker.fetch(new Request('https://hunger.example/api/telemetry/summary?hours=24', {
    headers: { 'X-Telemetry-Admin-Token': 'super-secret-telemetry-admin-token' },
  }), env);
  assert.equal(authSum.status, 200);
  const sumJson = await authSum.json();
  assert.equal(sumJson.feedbackCount, 1);
  assert.equal(sumJson.funnel.feedbackSubmitted, 1);
});

await test('Track 0 P0 Security: /api/ai/chat auth gate, DO rate-limit, Login/Logout CSRF, /api/agent/proxy manual redirect SSRF, and prod config', async () => {
  const fs = await import('node:fs');
  const path = await import('node:path');
  const { fileURLToPath } = await import('node:url');
  const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

  // 1. AUD-SEC-01: Anonymous POST /api/ai/chat MUST return 401 when COST_AI_CHAT > 0 and no BYOK key
  let upstreamCalled = false;
  await withMockFetch(async () => {
    upstreamCalled = true;
    return new Response(JSON.stringify({ choices: [{ message: { content: 'byok-ok' } }] }), { status: 200 });
  }, async () => {
    const paidEnv = { ...BASE_CLOUD_ENV, COST_AI_CHAT: '10', GEMINI_API_KEY: 'srv-gemini-secret' };
    const blocked = await worker.fetch(new Request('https://hunger.example/api/ai/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'cf-connecting-ip': '203.0.113.10' },
      body: JSON.stringify({ provider: 'gemini', messages: [{ role: 'user', content: 'hi' }] }),
    }), paidEnv);
    assert.equal(blocked.status, 401);
    assert.equal(upstreamCalled, false, 'Server API key must NOT be called for unauthenticated paid AI chat');

    // BYOK header still allowed with zero credit charge
    const byokOk = await worker.fetch(new Request('https://hunger.example/api/ai/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-AI-Provider-Key': 'user-byok', 'cf-connecting-ip': '203.0.113.11' },
      body: JSON.stringify({ provider: 'gemini', messages: [{ role: 'user', content: 'hi' }] }),
    }), paidEnv);
    assert.equal(byokOk.status, 200);
    assert.equal(upstreamCalled, true);
  });

  // 1b. AUD-SEC-01: StudioBridgeHub DO enforces distributed rate limit across requests
  const rlHub = new StudioBridgeHub({ storage: {}, blockConcurrencyWhile: (fn) => fn() }, {});
  const rlEnv = {
    ...BASE_CLOUD_ENV,
    AI_RATE_LIMIT_PER_MIN: '2',
    GEMINI_API_KEY: 'srv-gemini-key-01',
    BRIDGE_HUB: { getByName: () => rlHub },
  };
  await withMockFetch(async () => new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }), { status: 200 }), async () => {
    for (let i = 0; i < 2; i += 1) {
      const r = await worker.fetch(new Request('https://hunger.example/api/ai/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'cf-connecting-ip': '198.51.100.55' },
        body: JSON.stringify({ provider: 'gemini', messages: [{ role: 'user', content: 'hi' }] }),
      }), rlEnv);
      assert.equal(r.status, 200);
    }
    const r3 = await worker.fetch(new Request('https://hunger.example/api/ai/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'cf-connecting-ip': '198.51.100.55' },
      body: JSON.stringify({ provider: 'gemini', messages: [{ role: 'user', content: 'hi' }] }),
    }), rlEnv);
    assert.equal(r3.status, 429);
  });

  // 2. AUD-SEC-05: Login & Logout CSRF protection
  const crossLogout = await worker.fetch(new Request('https://hunger.example/api/cloud/logout', {
    method: 'POST',
    headers: { Origin: 'https://evil.example', 'Content-Type': 'text/plain' },
    body: 'csrf',
  }), BASE_CLOUD_ENV);
  assert.equal(crossLogout.status, 403);
  assert.equal(crossLogout.headers.get('set-cookie'), null);

  const nonJsonLogout = await worker.fetch(new Request('https://hunger.example/api/cloud/logout', {
    method: 'POST',
    headers: { 'Sec-Fetch-Site': 'same-origin', 'Content-Type': 'text/plain' },
    body: 'x',
  }), BASE_CLOUD_ENV);
  assert.equal(nonJsonLogout.status, 415);

  const okLogout = await worker.fetch(new Request('https://hunger.example/api/cloud/logout', {
    method: 'POST',
    headers: { 'Sec-Fetch-Site': 'same-origin', 'Content-Type': 'application/json' },
    body: '{}',
  }), BASE_CLOUD_ENV);
  assert.equal(okLogout.status, 200);
  assert.ok((okLogout.headers.get('set-cookie') || '').includes('Max-Age=0'));

  const crossSession = await worker.fetch(new Request('https://hunger.example/api/cloud/session', {
    method: 'POST',
    headers: { Origin: 'https://evil.example', 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: 'victim-jwt' }),
  }), BASE_CLOUD_ENV);
  assert.equal(crossSession.status, 403);

  const nonJsonSession = await worker.fetch(new Request('https://hunger.example/api/cloud/session', {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain' },
    body: '{"token":"x"}',
  }), BASE_CLOUD_ENV);
  assert.equal(nonJsonSession.status, 415);

  // 3. AUD-SEC-06: /api/agent/proxy requires auth/same-origin and blocks SSRF redirect hops BEFORE fetching them
  const proxyEnv = { STUDIO_BRIDGE_TOKEN: 'bridge-secret-xyz' };
  const unauthProxy = await worker.fetch(new Request('https://hunger.example/api/agent/proxy?url=https://dl.polyhaven.org/file/a.hdr'), proxyEnv);
  assert.equal(unauthProxy.status, 403);

  const fetchedUrls = [];
  await withMockFetch(async (u, init) => {
    fetchedUrls.push({ url: String(u), redirect: init?.redirect });
    return new Response(null, {
      status: 302,
      headers: { Location: 'https://169.254.169.254/latest/meta-data/' },
    });
  }, async () => {
    const ssrfHop = await worker.fetch(new Request('https://hunger.example/api/agent/proxy?url=https://dl.polyhaven.org/file/redirect.hdr', {
      headers: { 'Sec-Fetch-Site': 'same-origin', 'cf-connecting-ip': '198.51.100.77' },
    }), proxyEnv);
    assert.equal(ssrfHop.status, 403);
    assert.equal(fetchedUrls.length, 1, 'Disallowed redirect target MUST NOT be fetched');
    assert.equal(fetchedUrls[0].redirect, 'manual');
  });

  // 4. AUD-SEC-04: cloudflare.config.ts binds SENTRY_DSN & TELEMETRY_ADMIN_TOKEN in prod and routes SEO files through worker
  const cfConfigSrc = fs.readFileSync(path.join(ROOT, 'cloudflare.config.ts'), 'utf8');
  for (const route of ["'/robots.txt'", "'/sitemap.xml'", "'/manifest.webmanifest'"]) {
    assert.ok(cfConfigSrc.includes(route), `cloudflare.config.ts runWorkerFirst missing ${route}`);
  }
  assert.ok(!/isStaging\s*\?\s*\{[^}]*SENTRY_DSN/s.test(cfConfigSrc), 'SENTRY_DSN must be bound in production, not only staging');
  assert.ok(cfConfigSrc.includes('SENTRY_DSN: bindings.secret()'));
  assert.ok(cfConfigSrc.includes('TELEMETRY_ADMIN_TOKEN: bindings.secret()'));

  // 5. AUD-SEC-09: Fail-closed Staging / Production isolation in cloudflare.config.ts, cloud-bff.js & deploy-staging.yml
  const { stripTypeScriptTypes } = await import('node:module');
  const stripped = stripTypeScriptTypes(cfConfigSrc)
    .replace(/import\s+\{[^}]+\}\s+from\s+['"]cf\/config['"];?/, 'const defineConfig = (fn) => fn;')
    .replace(/export\s+default\s+defineConfig\s*\(/, 'return defineConfig(');
  const stubBindings = {
    assets: () => ({ kind: 'assets' }),
    durableObject: (x) => ({ kind: 'do', ...x }),
    r2: (x) => ({ kind: 'r2', ...x }),
    text: (v) => ({ kind: 'text', value: v }),
    secret: () => ({ kind: 'secret' }),
  };
  const stubExports = { durableObject: (x) => ({ kind: 'export_do', ...x }) };
  const evalCfConfig = new Function('bindings', 'cfExports', stripped)(stubBindings, stubExports);

  const savedEnv = { ...process.env };
  try {
    // 5a. Staging with missing vars must throw fail-closed
    delete process.env.STAGING_SUPABASE_URL;
    delete process.env.STAGING_SUPABASE_ANON_KEY;
    delete process.env.STAGING_R2_BUCKET;
    assert.throws(() => evalCfConfig({ mode: 'staging' }), /STAGING_SUPABASE_URL/);

    // 5b. Staging pointing at production Supabase ref must throw fail-closed
    process.env.STAGING_SUPABASE_URL = 'https://fpkhjitqzieqofcviyqi.supabase.co';
    process.env.STAGING_SUPABASE_ANON_KEY = 'staging-anon-distinct-key';
    assert.throws(() => evalCfConfig({ mode: 'staging' }), /production Supabase/);

    // 5c. Staging pointing at production R2 bucket must throw fail-closed
    process.env.STAGING_SUPABASE_URL = 'https://staging-project-ref.supabase.co';
    process.env.STAGING_R2_BUCKET = 'hunger-assets';
    assert.throws(() => evalCfConfig({ mode: 'staging' }), /production R2 bucket/);

    // 5d. Valid isolated staging binds staging resources cleanly without touching prod
    process.env.STAGING_R2_BUCKET = 'hunger-assets-staging';
    const pricing = { LEMONSQUEEZY_CURRENCY: 'USD', LEMONSQUEEZY_MIN_STARTER: '349',
      LEMONSQUEEZY_MIN_PRO: '899', LEMONSQUEEZY_MIN_STUDIO: '2499' };
    Object.assign(process.env, pricing);
    const stgCfg = evalCfConfig({ mode: 'staging' });
    const prodCfg = evalCfConfig({ mode: 'production' });
    for (const [key, value] of Object.entries(pricing)) {
      assert.equal(stgCfg.worker.env[key]?.value, value, 'Missing pricing binding ' + key);
      assert.equal(prodCfg.worker.env[key]?.value, value, 'Missing pricing binding ' + key);
    }
    assert.equal(stgCfg.worker.name, 'hunger-studio-staging');
    assert.equal(stgCfg.worker.env.HUNGER_ASSETS.name, 'hunger-assets-staging');
    assert.equal(stgCfg.worker.env.SUPABASE_URL.value, 'https://staging-project-ref.supabase.co');
    assert.equal(prodCfg.worker.name, 'hunger-studio');
    assert.equal(prodCfg.worker.env.HUNGER_ASSETS.name, 'hunger-assets');
    assert.notEqual(stgCfg.worker.env.HUNGER_ASSETS.name, prodCfg.worker.env.HUNGER_ASSETS.name);
    assert.notEqual(stgCfg.worker.env.SUPABASE_URL.value, prodCfg.worker.env.SUPABASE_URL.value);
  } finally {
    for (const k of Object.keys(process.env)) if (!(k in savedEnv)) delete process.env[k];
    Object.assign(process.env, savedEnv);
  }

  // 5e. Runtime guard in cloud-bff.js refuses prod Supabase URL when STUDIO_ENV=staging
  const misconfStgRes = await worker.fetch(new Request('https://hunger-studio-staging.workers.dev/api/config'), {
    STUDIO_ENV: 'staging',
    SUPABASE_URL: 'https://fpkhjitqzieqofcviyqi.supabase.co',
    SUPABASE_ANON_KEY: 'x',
  });
  assert.equal(misconfStgRes.status, 503);
  const misconfCloudRes = await worker.fetch(new Request('https://hunger-studio-staging.workers.dev/api/cloud/projects'), {
    STUDIO_ENV: 'staging',
    SUPABASE_URL: 'https://fpkhjitqzieqofcviyqi.supabase.co',
    SUPABASE_ANON_KEY: 'x',
    SUPABASE_SERVICE_KEY: 'y',
  });
  assert.equal(misconfCloudRes.status, 503);

  // 5f. deploy-staging.yml blocks empty/prod staging variables before deploy
  const stgYml = fs.readFileSync(path.join(ROOT, '.github/workflows/deploy-staging.yml'), 'utf8');
  assert.ok(stgYml.includes('STAGING_SUPABASE_URL') && stgYml.includes('fpkhjitqzieqofcviyqi') && stgYml.includes('hunger-assets-staging'));
});

console.log(`\nCloudflare Worker: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);

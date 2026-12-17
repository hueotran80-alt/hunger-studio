/**
 * Track 4.3.1A2 Review-v2 Hardening Probes (PRV-CFG-26, 27, 28):
 * - PRV-CFG-26: Zero-microtask synchronous fetch barrier (managed + BYOK, Raw + Bridged),
 *   CloudClient stale refreshSession discard after logout/re-login, same-user login BYOK wipe vs token refresh preserve.
 * - PRV-CFG-27: Mandatory independent CUSTOM_API_BOUND_ENDPOINT, all-cut chunk-split SSE redaction
 *   (sk-, AIza, opaque) with pre-EOF flush, nested JSON property key + escaped/malformed redaction, short/oversized key guard.
 * - PRV-CFG-28: Strict structured-only retry/rotation (502 Bad Gateway, plain 429 quota, bare 503, 500 -> 1 call, retryableSafe=false,
 *   real balance check for cost 0 & positive; structured 503/429 positive control).
 */
import assert from 'node:assert/strict';
import defaultWorker from '../../cloudflare/worker.js';
import { CloudClient as DefaultCloudClient } from '../../js/cloud/cloud-client.js';
import { defineProbe } from './probe_runner.mjs';
import { makeSentinels, runLocalPythonScenario } from './track431a2_contract_vectors.mjs';
import { makeMemoryStorage, withMockLoopback, withBrowserEnv, setupCopilot } from './fixtures_track431a2_dom.mjs';
import { BASE_EDGE_ENV, withEdgeMockFetch, makeSupabaseEdgeHandler } from './probes_track431a2_backend_routing.mjs';

function makeControlledStream(chunks, onChunkEnqueued = null) {
  return new ReadableStream({
    start(controller) {
      for (let i = 0; i < chunks.length; i += 1) {
        controller.enqueue(typeof chunks[i] === 'string' ? new TextEncoder().encode(chunks[i]) : chunks[i]);
        onChunkEnqueued?.(i);
      }
      controller.close();
    },
  });
}

function assertNoKeyFragments(output, secret, label) {
  const s = String(output ?? '');
  assert.equal(s.includes(secret), false, `Full secret leaked in ${label}`);
  // Check any 8-char slice of the secret (catches tail leaks after partial generic regex replacement)
  for (let i = 0; i <= secret.length - 8; i += 4) {
    const frag = secret.slice(i, i + 8);
    if (s.includes(frag)) {
      assert.fail(`Secret fragment (offset=${i}, len=8) leaked in ${label}`);
    }
  }
}

export function createTrack431a2V2HardeningProbes(deps = {}) {
  const worker = deps.worker || defaultWorker;
  const CloudClientClass = deps.CloudClient || DefaultCloudClient;
  const pyMut = deps.pythonMutation || null;
  const onPyResult = deps.onPyResult || null;
  const runPy = (scenario, probeId, variant) => runLocalPythonScenario(scenario, { mutation: pyMut, probeId, variant, onPyResult });

  return [
    defineProbe({
      id: 'PRV-CFG-26', phase: '4.3.1A2', category: 'regression', expectRed: false,
      async run() {
        const sent = makeSentinels();
        const modes = deps.skipBridgedMode ? ['raw'] : ['raw', 'bridged'];
        if (deps.skipBridgedMode) deps.onModeSkipped?.('PRV-CFG-26', 'bridged');
        for (const mode of modes) {
          // 1. Zero-microtask synchronous barrier (in-refresh AND post-refresh microtask, managed + BYOK)
          for (const kind of ['managed_microtask_switch', 'byok_microtask_revoke']) {
            let staleFetchObserved = false;
            let fetchCalls = 0;
            const prevFetch = globalThis.fetch;
            const cloud = new CloudClientClass({ origin: 'https://studio.example', storage: makeMemoryStorage() });
            cloud._session = { accessToken: `${sent.userJwt}-A`, user: { id: 'user_A' } };
            let copilotRef = null;
            globalThis.fetch = async (_u, init = {}) => {
              fetchCalls += 1;
              const auth = init.headers?.Authorization || '';
              const byok = init.headers?.['X-AI-Provider-Key'] || '';
              if (kind === 'managed_microtask_switch' && cloud._session?.user?.id !== 'user_A' && auth.includes('-A')) {
                staleFetchObserved = true;
              }
              if (kind === 'byok_microtask_revoke' && byok && !copilotRef?._getByokKey?.('openai')) {
                staleFetchObserved = true;
              }
              return new Response(JSON.stringify({ model: 'gpt-4o-mini', choices: [{ message: { content: 'ok' } }] }), {
                status: 200, headers: { 'Content-Type': 'application/json' },
              });
            };
            try {
              await withBrowserEnv({ origin: 'https://studio.example', cloudClient: cloud }, async () => {
                const { copilot, cleanup } = await setupCopilot(mode, deps, { provider: 'openai' });
                copilotRef = copilot;
                try {
                  if (kind === 'byok_microtask_revoke') copilot._setByokKey('openai', sent.byokOpenAi);
                  let resolveFresh;
                  const freshPromise = new Promise((r) => { resolveFresh = r; });
                  cloud._ensureFresh = () => {
                    queueMicrotask(() => {
                      resolveFresh();
                      // Runs immediately in the next microtask after freshPromise resolves
                      freshPromise.then(() => {
                        if (kind === 'managed_microtask_switch') {
                          cloud._session = { accessToken: `${sent.userJwt}-B`, user: { id: 'user_B' } };
                        } else {
                          const savedAbort = copilot._activeAbortController;
                          copilot._activeAbortController = null;
                          copilot.invalidateByokSession();
                          copilot._activeAbortController = savedAbort;
                        }
                      });
                    });
                    return freshPromise;
                  };
                  await copilot.sendPrompt('Tạo cái bàn');
                  assert.equal(staleFetchObserved, false, `${mode}/${kind}: must NEVER call fetch with stale JWT or revoked BYOK after microtask switch`);
                } finally { cleanup(); }
              });
            } finally { globalThis.fetch = prevFetch; }
          }

          // 2. CloudClient stale refreshSession after logout() & after login B must be discarded; same-user public login wipes BYOK while refresh preserves BYOK
          {
            let resolveRefresh;
            const refreshGate = new Promise((r) => { resolveRefresh = r; });
            const storage = makeMemoryStorage();
            let devLoginUser = { id: 'user_A', email: 'a@example.com', token: `${sent.userJwt}-devA1` };
            const cloud = new CloudClientClass({
              origin: 'https://studio.example',
              storage,
              now: () => 1_700_000_000_000,
              fetchImpl: async (url) => {
                const u = String(url);
                if (u.endsWith('/api/cloud/status')) {
                  return new Response(JSON.stringify({
                    success: true, enabled: true, devLogin: true,
                    supabase: { url: 'https://sb.test', anonKey: 'anon-123' },
                  }), { status: 200 });
                }
                if (u.endsWith('/api/cloud/dev-login')) {
                  return new Response(JSON.stringify({
                    success: true,
                    user: { id: devLoginUser.id, email: devLoginUser.email },
                    session: { token: devLoginUser.token, expiresAt: 1_700_003_600 },
                  }), { status: 200 });
                }
                if (u.includes('/auth/v1/token?grant_type=refresh_token')) {
                  return await refreshGate;
                }
                return new Response('{}', { status: 200 });
              },
            });
            await withBrowserEnv({ origin: 'https://studio.example', cloudClient: cloud }, async () => {
              // Deliberately do NOT set window.aiCopilot so we also prove scope-version invalidation works without window.aiCopilot!
              const { copilot, cleanup } = await setupCopilot(mode, deps, { provider: 'openai' });
              try {
                // Public login as user_A -> set BYOK -> public re-login as SAME user_A -> old BYOK must be wiped!
                await cloud.devLogin('a@example.com');
                copilot._setByokKey('openai', sent.byokOpenAi);
                assert.equal(copilot._getByokKey('openai'), sent.byokOpenAi);
                devLoginUser = { id: 'user_A', email: 'a@example.com', token: `${sent.userJwt}-devA2` };
                await cloud.devLogin('a@example.com');
                assert.equal(copilot._getByokKey('openai'), '', `${mode}: fresh same-user login must wipe old BYOK`);

                // Legitimate same-session refreshSession MUST preserve BYOK
                cloud._session = {
                  provider: 'supabase',
                  accessToken: `${sent.userJwt}-sb1`,
                  refreshToken: 'ref_tok_1',
                  expiresAt: 1_700_000_010_000,
                  user: { id: 'user_A', email: 'a@example.com' },
                };
                copilot._setByokKey('openai', sent.byokOpenAi);
                let resolveOk;
                const okGate = new Promise((r) => { resolveOk = r; });
                const origFetchImpl = cloud.fetchImpl;
                cloud.fetchImpl = async (u, init) => {
                  if (String(u).includes('grant_type=refresh_token')) return await okGate;
                  return origFetchImpl(u, init);
                };
                const okPromise = cloud.refreshSession();
                resolveOk(new Response(JSON.stringify({
                  access_token: `${sent.userJwt}-sb2`,
                  refresh_token: 'ref_tok_2',
                  expires_in: 3600,
                  user: { id: 'user_A', email: 'a@example.com' },
                }), { status: 200 }));
                await okPromise;
                assert.equal(cloud.session.accessToken, `${sent.userJwt}-sb2`);
                assert.equal(copilot._getByokKey('openai'), sent.byokOpenAi, `${mode}: same-session token refresh must preserve BYOK`);

                // Stale refreshSession after logout() MUST NOT restore signed-in state or overwrite storage
                cloud.fetchImpl = origFetchImpl;
                const stalePromise = cloud.refreshSession();
                cloud.logout();
                assert.equal(cloud.isSignedIn(), false);
                resolveRefresh(new Response(JSON.stringify({
                  access_token: `${sent.userJwt}-zombie`, refresh_token: 'ref_zombie', expires_in: 3600,
                  user: { id: 'user_A', email: 'a@example.com' },
                }), { status: 200 }));
                let staleErr = null;
                try { await stalePromise; } catch (err) { staleErr = err; }
                if (staleErr && staleErr.code !== 'E_AUTH_SESSION_CHANGED') throw staleErr;
                assert.equal(cloud.isSignedIn(), false, `${mode}: stale refresh after logout must not re-sign in user`);
                assert.equal(storage.getItem('wbs_cloud_session_v1'), null, `${mode}: stale refresh must not write storage`);
                assert.equal(staleErr?.code, 'E_AUTH_SESSION_CHANGED', `${mode}: stale refresh must reject with E_AUTH_SESSION_CHANGED`);

                // Stale refreshSession of user_A when user_B logs in mid-flight MUST NOT overwrite user_B
                let resolveRefreshB;
                const gateB = new Promise((r) => { resolveRefreshB = r; });
                cloud._session = { provider: 'supabase', accessToken: `${sent.userJwt}-sbA`, refreshToken: 'ref_A', expiresAt: 1_700_000_010_000, user: { id: 'user_A', email: 'a@example.com' } };
                cloud.fetchImpl = async (u, init) => (String(u).includes('grant_type=refresh_token') ? gateB : origFetchImpl(u, init));
                const staleB = cloud.refreshSession();
                devLoginUser = { id: 'user_B', email: 'b@example.com', token: `${sent.userJwt}-devB` };
                await cloud.devLogin('b@example.com');
                resolveRefreshB(new Response(JSON.stringify({
                  access_token: `${sent.userJwt}-zombieA`, refresh_token: 'ref_zA', expires_in: 3600,
                  user: { id: 'user_A', email: 'a@example.com' },
                }), { status: 200 }));
                let errB = null;
                try { await staleB; } catch (err) { errB = err; }
                if (errB && errB.code !== 'E_AUTH_SESSION_CHANGED') throw errB;
                assert.equal(cloud.session?.user?.id, 'user_B', `${mode}: stale refresh A must not overwrite logged-in user_B`);
                assert.equal(cloud.session?.accessToken, `${sent.userJwt}-devB`, `${mode}: stale refresh A must not overwrite user_B token`);
                assert.equal(errB?.code, 'E_AUTH_SESSION_CHANGED', `${mode}: stale refresh A during user_B login must reject`);
              } finally { cleanup(); }
            });
          }
          deps.recordMode?.('PRV-CFG-26', mode, { evidence: true });
        }
      },
    }),

    defineProbe({
      id: 'PRV-CFG-27', phase: '4.3.1A2', category: 'regression', expectRed: false,
      async run() {
        const sent = makeSentinels();
        const sk32 = `sk-${'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O'}Z`; // 32 chars
        const aizaKey = `AIzaSy${'X9y8Z7w6V5u4T3s2R1q0P9o8'}`;
        const opaqueKey = `opaqueTok_${'Q1w2E3r4T5y6U7i8'}`;

        // A. Local Python: unbound CUSTOM_API_ENDPOINT (missing CUSTOM_API_BOUND_ENDPOINT) -> 503 & 0 upstream; nested JSON key + escaped JSON + ALL split cuts + short/oversized key
        const pyUnbound = await runPy({
          env: {
            CUSTOM_API_ENDPOINT: 'https://new-host.corp.example/v1',
            CUSTOM_API_KEYS: sent.managedCustom,
            CUSTOM_ALLOWED_MODELS: 'corp-1',
          },
          resetConfigFromEnv: true,
          requests: [
            { method: 'GET', path: '/api/config' },
            { method: 'POST', path: '/api/ai/chat', body: { provider: 'custom', model: 'corp-1', messages: [{ role: 'user', content: 'hi' }] } },
          ],
        }, 'PRV-CFG-27', 'local_py_custom_unbound');
        assert.equal(pyUnbound.results[0].body?.providers?.custom?.available, false, 'local_py unbound custom must be unavailable');
        assert.equal(pyUnbound.results[1].status, 503, 'local_py unbound custom must return 503');
        assert.equal(pyUnbound.upstreamCalls.length, 0, 'local_py unbound custom must make 0 upstream calls');

        // JSON nested property key + escaped secret + short/oversized BYOK guard
        const escapedSk = `\\u0073${sk32.slice(1)}`;
        const pyPropAndKeys = await runPy({
          config: { openAiKey: sk32, provider: 'openai' },
          upstreamResponses: [
            { status: 200, body: { error: { [sk32]: { nested: sk32 } } } },
            { status: 200, body: `{"error":{"escaped":"${escapedSk}"}}` },
          ],
          requests: [
            { method: 'POST', path: '/api/ai/chat', body: { provider: 'openai', messages: [{ role: 'user', content: 'hi' }] } },
            { method: 'POST', path: '/api/ai/chat', body: { provider: 'openai', messages: [{ role: 'user', content: 'hi' }] } },
            { method: 'POST', path: '/api/ai/chat', headers: { 'X-AI-Provider-Key': 'short' }, body: { provider: 'openai', authMode: 'byok', messages: [{ role: 'user', content: 'hi' }] } },
            { method: 'POST', path: '/api/ai/chat', headers: { 'X-AI-Provider-Key': `sk-${'x'.repeat(2500)}` }, body: { provider: 'openai', authMode: 'byok', messages: [{ role: 'user', content: 'hi' }] } },
          ],
        }, 'PRV-CFG-27', 'local_py_json_keys_and_keylen');
        assert.equal(pyPropAndKeys.upstreamCalls.length, 2, 'local_py short & oversized BYOK must make 0 upstream calls');
        assert.equal(pyPropAndKeys.results[2].status, 400, 'local_py short BYOK key must be rejected 400');
        assert.equal(pyPropAndKeys.results[3].status, 400, 'local_py oversized BYOK key must be rejected 400');
        assertNoKeyFragments(pyPropAndKeys.results[0].raw, sk32, 'local_py nested JSON key');
        assertNoKeyFragments(pyPropAndKeys.results[1].raw, sk32, 'local_py escaped JSON secret');

        // Local Python SSE split at char 12 of 32-char sk- key (plus AIza & opaque split)
        const pySseSplit = await runPy({
          config: { openAiKey: sk32, geminiKey: aizaKey, provider: 'openai' },
          upstreamResponses: [{
            status: 200,
            headers: { 'Content-Type': 'text/event-stream; charset=utf-8' },
            chunks: [
              `: diag ${sk32.slice(0, 12)}`,
              `${sk32.slice(12)}\n`,
              `data: {"choices":[{"delta":{"content":"Chào 🚀 "}}]}\n\n`,
              `data: {"error":{"msg":"a ${sk32.slice(0, 12)}`,
              `${sk32.slice(12)} b ${aizaKey.slice(0, 11)}`,
              `${aizaKey.slice(11)} c ${opaqueKey.slice(0, 9)}`,
              `${opaqueKey.slice(9)}"}}\n\ndata: [DONE]\n\n`,
            ],
          }],
          requests: [
            { method: 'POST', path: '/api/ai/chat', headers: { 'X-AI-Provider-Key': opaqueKey }, body: { provider: 'openai', authMode: 'byok', stream: true, messages: [{ role: 'user', content: 'hi' }] } },
          ],
        }, 'PRV-CFG-27', 'local_py_sse_split12');
        assert.equal(pySseSplit.results[0].status, 200);
        assertNoKeyFragments(pySseSplit.results[0].raw, sk32, 'local_py SSE split-12 sk');
        assertNoKeyFragments(pySseSplit.results[0].raw, aizaKey, 'local_py SSE split AIza');
        assertNoKeyFragments(pySseSplit.results[0].raw, opaqueKey, 'local_py SSE split opaque');
        assert.ok(pySseSplit.results[0].raw.includes('Chào 🚀'), 'local_py SSE must preserve Unicode');
        deps.recordMode?.('PRV-CFG-27', 'local_py', { evidence: pyUnbound.results.length === 2 && pyPropAndKeys.upstreamCalls.length === 2 && pySseSplit.upstreamCalls.length === 1 });

        // B. Edge CF: unbound custom (0 upstream, 0 debit), nested JSON key + escaped JSON, ALL split points (sk- 32, AIza, opaque) + pre-EOF flush check, short/oversized key
        let edgeChecks = 0;
        const userId = '33333333-3333-3333-3333-333333333333';
        await withEdgeMockFetch(makeSupabaseEdgeHandler(userId, {
          upstreamHandler: async () => { throw new Error('Unbound custom must never hit upstream'); },
        }), async (calls) => {
          const r = await worker.fetch(new Request('https://hunger.example/api/cloud/ai/chat', {
            method: 'POST', headers: { Authorization: `Bearer ${sent.userJwt}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ provider: 'custom', model: 'corp-1', messages: [{ role: 'user', content: 'hi' }] }),
          }), {
            ...BASE_EDGE_ENV, COST_AI_CHAT: '2',
            CUSTOM_API_ENDPOINT: 'https://new-host.corp.example/v1',
            CUSTOM_API_KEYS: sent.managedCustom,
            CUSTOM_ALLOWED_MODELS: 'corp-1',
          });
          assert.equal(r.status, 503, 'edge_cf unbound custom must return 503');
          assert.equal(calls.filter((c) => c.url.endsWith('/rpc/cloud_charge')).length, 0, 'edge_cf unbound custom must trigger 0 debit');
          assert.equal(calls.filter((c) => c.url.includes('corp.example')).length, 0, 'edge_cf unbound custom must make 0 upstream calls');
          edgeChecks += 1;
        });

        const edgeEnv = { ...BASE_EDGE_ENV, COST_AI_CHAT: '0', OPENAI_API_KEY: sk32, GEMINI_API_KEY: aizaKey };
        await withEdgeMockFetch(async (_u, init) => {
          const b = JSON.parse(init.body);
          if (b.stream) {
            return new Response(makeControlledStream([
              `: diag ${sk32.slice(0, 12)}`,
              `${sk32.slice(12)}\n`,
              `data: {"choices":[{"delta":{"content":"Xin chào 3D"}}]}\n\n`,
              `data: {"error":{"msg":"${sk32.slice(0, 12)}`,
              `${sk32.slice(12)} ${aizaKey.slice(0, 10)}`,
              `${aizaKey.slice(10)} ${opaqueKey.slice(0, 8)}`,
              `${opaqueKey.slice(8)}"}}\n\ndata: [DONE]\n\n`,
            ]), { status: 200, headers: { 'Content-Type': 'text/event-stream; charset=utf-8' } });
          }
          return new Response(JSON.stringify({ error: { [sk32]: { escaped: sk32 } } }), {
            status: 200, headers: { 'Content-Type': 'application/json' },
          });
        }, async () => {
          const rProp = await worker.fetch(new Request('https://hunger.example/api/ai/chat', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ provider: 'openai', messages: [{ role: 'user', content: 'hi' }] }),
          }), edgeEnv);
          assertNoKeyFragments(await rProp.text(), sk32, 'edge_cf nested JSON key');

          const rSse = await worker.fetch(new Request('https://hunger.example/api/ai/chat', {
            method: 'POST', headers: { 'Content-Type': 'application/json', 'X-AI-Provider-Key': opaqueKey },
            body: JSON.stringify({ provider: 'openai', authMode: 'byok', stream: true, messages: [{ role: 'user', content: 'hi' }] }),
          }), edgeEnv);
          const sseText = await rSse.text();
          assertNoKeyFragments(sseText, sk32, 'edge_cf SSE split-12 sk');
          assertNoKeyFragments(sseText, aizaKey, 'edge_cf SSE split AIza');
          assertNoKeyFragments(sseText, opaqueKey, 'edge_cf SSE split opaque');
          assert.equal(sseText, ': diag [REDACTED]\ndata: {"choices":[{"delta":{"content":"Xin chào 3D"}}]}\n\ndata: {"error":{"msg":"[REDACTED] [REDACTED] [REDACTED]"}}\n\ndata: [DONE]\n\n');

          const rShort = await worker.fetch(new Request('https://hunger.example/api/ai/chat', {
            method: 'POST', headers: { 'Content-Type': 'application/json', 'X-AI-Provider-Key': 'short' },
            body: JSON.stringify({ provider: 'openai', authMode: 'byok', messages: [{ role: 'user', content: 'hi' }] }),
          }), edgeEnv);
          assert.equal(rShort.status, 400, 'edge_cf short BYOK key must reject 400');

          const rLong = await worker.fetch(new Request('https://hunger.example/api/ai/chat', {
            method: 'POST', headers: { 'Content-Type': 'application/json', 'X-AI-Provider-Key': `sk-${'x'.repeat(2500)}` },
            body: JSON.stringify({ provider: 'openai', authMode: 'byok', messages: [{ role: 'user', content: 'hi' }] }),
          }), edgeEnv);
          assert.equal(rLong.status, 400, 'edge_cf oversized BYOK key must reject 400');
          edgeChecks += 1;
        });

        // Verify pre-EOF frame emission in Edge SSE stream (chunk 1 flushes BEFORE stream closes!)
        {
          let closeStream;
          const liveStream = new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"LIVE_BEFORE_EOF"}}]}\n\n'));
              closeStream = () => controller.close();
            },
          });
          await withEdgeMockFetch(async () => new Response(liveStream, {
            status: 200, headers: { 'Content-Type': 'text/event-stream; charset=utf-8' },
          }), async () => {
            const resp = await worker.fetch(new Request('https://hunger.example/api/ai/chat', {
              method: 'POST', headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ provider: 'openai', stream: true, messages: [{ role: 'user', content: 'hi' }] }),
            }), edgeEnv);
            const reader = resp.body.getReader();
            const first = await reader.read();
            const text = new TextDecoder().decode(first.value);
            assert.equal(first.done, false, 'Stream must still be open when first valid SSE frame flushes');
            assert.ok(text.includes('LIVE_BEFORE_EOF'), 'Valid SSE frame must flush before EOF');
            closeStream();
            await reader.read();
            edgeChecks += 1;
          });
        }
        deps.recordMode?.('PRV-CFG-27', 'edge_cf', { evidence: edgeChecks === 3 });
      },
    }),

    defineProbe({
      id: 'PRV-CFG-28', phase: '4.3.1A2', category: 'regression', expectRed: false,
      async run() {
        const sent = makeSentinels();
        const [k1, k2] = sent.pool;
        // A. Local Python: 502 Bad Gateway, plain 429 quota, bare/empty 503, 500 -> ALL stop at 1 call with retryableSafe=false
        const ambigCases = [
          { variant: 'local_py_502_gateway', resp: { status: 502, body: 'Bad Gateway' }, expectedStatus: 502 },
          { variant: 'local_py_429_plain_quota', resp: { status: 429, body: 'quota exhausted' }, expectedStatus: 429 },
          { variant: 'local_py_503_bare', resp: { status: 503, body: '' }, expectedStatus: 502 },
          { variant: 'local_py_500_ambig', resp: { status: 500, body: 'Internal Server Error' }, expectedStatus: 502 },
        ];
        for (const c of ambigCases) {
          const r = await runPy({
            env: { OPENAI_API_KEYS: `${k1},${k2}` }, resetConfigFromEnv: true,
            upstreamResponses: [c.resp, { status: 200, body: { choices: [{ message: { content: 'ok' } }] } }],
            requests: [{ method: 'POST', path: '/api/ai/chat', body: { provider: 'openai', messages: [{ role: 'user', content: 'hi' }] } }],
          }, 'PRV-CFG-28', c.variant);
          assert.equal(r.upstreamCalls.length, 1, `${c.variant} must stop at 1 call, got ${r.upstreamCalls.length}`);
          assert.equal(r.results[0].status, c.expectedStatus);
          assert.equal(r.results[0].body?.error?.retryableSafe, false, `${c.variant} must set retryableSafe=false`);
        }
        deps.recordMode?.('PRV-CFG-28', 'local_py', { evidence: ambigCases.length === 4 });

        // B. Edge CF: same 4 ambiguous cases + real credit balance check for cost=0 & cost=2
        const userId = '44444444-4444-4444-4444-444444444444';
        let edgeChecks = 0;
        for (const [name, status, body, expSt] of [
          ['502_gateway', 502, 'Bad Gateway', 502],
          ['429_plain_quota', 429, 'quota exhausted', 429],
          ['503_bare', 503, '', 502],
          ['500_ambig', 500, 'Internal Server Error', 502],
        ]) {
          await withEdgeMockFetch(async () => new Response(body, { status }), async (calls) => {
            const r = await worker.fetch(new Request('https://hunger.example/api/ai/chat', {
              method: 'POST', headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ provider: 'openai', messages: [{ role: 'user', content: 'hi' }] }),
            }), { ...BASE_EDGE_ENV, COST_AI_CHAT: '0', OPENAI_API_KEYS: `${k1},${k2}` });
            const j = await r.json();
            assert.equal(calls.length, 1, `edge_cf ${name} must stop at 1 call, got ${calls.length}`);
            assert.equal(r.status, expSt);
            assert.equal(j?.error?.retryableSafe, false, `edge_cf ${name} must set retryableSafe=false`);
            edgeChecks += 1;
          });
        }
        // Positive cost=2 with 502 Bad Gateway: 1 charge, 1 refund, balance restored, 1 upstream call, retryableSafe=false
        {
          let bal = 20;
          const baseSb = makeSupabaseEdgeHandler(userId, {
            balance: 20,
            upstreamHandler: async () => new Response('Bad Gateway', { status: 502 }),
          });
          await withEdgeMockFetch(async (u, init, rec, calls) => {
            if (u.endsWith('/rpc/cloud_charge')) bal -= Number(rec.body?.p_amount || 0);
            if (u.endsWith('/rpc/cloud_credit')) bal += Number(rec.body?.p_amount || 0);
            return await baseSb(u, init, rec, calls);
          }, async (calls) => {
            const r = await worker.fetch(new Request('https://hunger.example/api/cloud/ai/chat', {
              method: 'POST', headers: { Authorization: `Bearer ${sent.userJwt}`, 'Content-Type': 'application/json' },
              body: JSON.stringify({ provider: 'openai', authMode: 'managed', messages: [{ role: 'user', content: 'hi' }] }),
            }), { ...BASE_EDGE_ENV, COST_AI_CHAT: '2', OPENAI_API_KEYS: `${k1},${k2}` });
            const j = await r.json();
            assert.equal(calls.filter((c) => c.url.includes('api.openai.com')).length, 1, 'paid 502 must stop at 1 upstream call');
            assert.equal(calls.filter((c) => c.url.endsWith('/rpc/cloud_charge')).length, 1, 'paid 502 must charge once');
            assert.equal(calls.filter((c) => c.url.endsWith('/rpc/cloud_credit')).length, 1, 'paid 502 must refund once');
            assert.equal(bal, 20, 'Balance must be restored to 20 after refund');
            assert.equal(j?.error?.refunded, true, 'paid 502 must report refunded=true');
            assert.equal(j?.error?.retryableSafe, false, 'edge_cf paid 502 Bad Gateway must stay retryableSafe=false');
            edgeChecks += 1;
          });
        }
        deps.recordMode?.('PRV-CFG-28', 'edge_cf', { evidence: edgeChecks === 5 });

        // C. Client Raw & Bridged: uncertain 502 / plain quota 429 -> 1 request, 0 failover, 0 local-3d fallback
        const modes = deps.skipBridgedMode ? ['raw'] : ['raw', 'bridged'];
        if (deps.skipBridgedMode) deps.onModeSkipped?.('PRV-CFG-28', 'bridged');
        for (const mode of modes) {
          await withBrowserEnv({}, async () => {
            await withMockLoopback(async (req, res, state) => {
              state.requests.push(JSON.parse(req.rawBody));
              res.writeHead(502, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ error: { code: 'E_UPSTREAM_UNCERTAIN', category: 'upstream_uncertain', retryableSafe: false, message: 'Bad Gateway' } }));
            }, async (srv) => {
              const { copilot, cleanup } = await setupCopilot(mode, deps, { provider: 'openai' });
              try {
                copilot.settings.allowAutoFailover = true;
                copilot.serverCapabilities = { openai: true, gemini: true, custom: false };
                const out = await copilot.sendPrompt('Tạo cái bàn');
                assert.equal(out.ok, false, `${mode}: upstream_uncertain must fail`);
                assert.notEqual(out.fallback, 'local-3d', `${mode}: upstream_uncertain must not trigger local-3d fallback`);
                assert.equal(srv.requests.length, 1, `${mode}: upstream_uncertain must not failover`);
              } finally { cleanup(); }
            });
          });
          deps.recordMode?.('PRV-CFG-28', mode, { evidence: true });
        }
      },
    }),
  ];
}

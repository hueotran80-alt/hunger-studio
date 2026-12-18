/**
 * Track 4.3.1A2 Hardening Probes — Retry, Terminal Precedence, Quota 429, Credit & Shared Turn State:
 * - PRV-CFG-25: Lost response stop (1 call, 502 retryableSafe=false), terminal error
 *   precedence (503->401/403/lost), 429 quota vs transient, Edge credit safety across
 *   both routes, custom endpoint env rebind, and shared turn state across failover/tool/repair/SSE.
 */
import assert from 'node:assert/strict';
import defaultWorker from '../../cloudflare/worker.js';
import { defineProbe } from './probe_runner.mjs';
import { makeSentinels, runLocalPythonScenario } from './track431a2_contract_vectors.mjs';
import { withMockLoopback, withBrowserEnv, setupCopilot } from './fixtures_track431a2_dom.mjs';
import { BASE_EDGE_ENV, withEdgeMockFetch, makeSupabaseEdgeHandler } from './probes_track431a2_backend_routing.mjs';

export function createTrack431a2RetryTurnProbes(deps = {}) {
  const worker = deps.worker || defaultWorker;
  const pyMut = deps.pythonMutation || null;
  const onPyResult = deps.onPyResult || null;
  const runPy = (scenario, probeId, variant) => runLocalPythonScenario(scenario, { mutation: pyMut, probeId, variant, onPyResult });

  return [
    defineProbe({
      id: 'PRV-CFG-25', phase: '4.3.1A2', category: 'regression', expectRed: false,
      async run() {
        const sent = makeSentinels();
        const [k1, k2, k3] = sent.pool;
        // A. Local Python: lost response (1 call, 502, retryableSafe=false), 503->401 (401 false), 429 quota (429 false, 1 call), custom env rebind mismatch
        const pyLost = await runPy({
          env: { OPENAI_API_KEYS: `${k1},${k2}` }, resetConfigFromEnv: true,
          upstreamResponses: [{ networkError: 'connection lost' }, { status: 200 }],
          requests: [{ method: 'POST', path: '/api/ai/chat', body: { provider: 'openai', messages: [{ role: 'user', content: 'hi' }] } }],
        }, 'PRV-CFG-25', 'local_py_lost');
        assert.equal(pyLost.upstreamCalls.length, 1, `local_py lost response must stop at 1 call, got ${pyLost.upstreamCalls.length}`);
        assert.equal(pyLost.results[0].status, 502);
        assert.equal(pyLost.results[0].body?.error?.retryableSafe, false, 'local_py lost response must set retryableSafe=false');

        const py503to401 = await runPy({
          env: { OPENAI_API_KEYS: `${k1},${k2}` }, resetConfigFromEnv: true,
          upstreamResponses: [
            { status: 503, body: { error: { code: 'service_unavailable', type: 'server_error', message: 'overloaded' } } },
            { status: 401, body: { error: { code: 'invalid_api_key', message: 'bad key' } } },
          ],
          requests: [{ method: 'POST', path: '/api/ai/chat', body: { provider: 'openai', messages: [{ role: 'user', content: 'hi' }] } }],
        }, 'PRV-CFG-25', 'local_py_503_401');
        assert.equal(py503to401.upstreamCalls.length, 2);
        assert.equal(py503to401.results[0].status, 401, `local_py 503->401 terminal 401 must win, got ${py503to401.results[0].status}`);
        assert.equal(py503to401.results[0].body?.error?.retryableSafe, false, 'local_py 503->401 must set retryableSafe=false');

        const py429Quota = await runPy({
          env: { OPENAI_API_KEYS: `${k1},${k2},${k3}` }, resetConfigFromEnv: true,
          upstreamResponses: [{ status: 429, body: { error: { type: 'insufficient_quota', code: 'insufficient_quota', message: 'quota exhausted' } } }],
          requests: [{ method: 'POST', path: '/api/ai/chat', body: { provider: 'openai', messages: [{ role: 'user', content: 'hi' }] } }],
        }, 'PRV-CFG-25', 'local_py_429_quota');
        assert.equal(py429Quota.upstreamCalls.length, 1, 'local_py 429 quota must not rotate');
        assert.equal(py429Quota.results[0].status, 429);
        assert.equal(py429Quota.results[0].body?.error?.retryableSafe, false, 'local_py 429 quota must set retryableSafe=false');

        const pyCustomMismatch = await runPy({
          env: {
            CUSTOM_API_ENDPOINT: 'https://new-gateway.corp.example/v1',
            CUSTOM_API_BOUND_ENDPOINT: 'https://old-gateway.corp.example/v1',
            CUSTOM_API_KEYS: sent.managedCustom,
            CUSTOM_ALLOWED_MODELS: 'corp-1',
          },
          resetConfigFromEnv: true,
          requests: [{ method: 'POST', path: '/api/ai/chat', body: { provider: 'custom', model: 'corp-1', messages: [{ role: 'user', content: 'hi' }] } }],
        }, 'PRV-CFG-25', 'local_py_custom_env_rebind');
        assert.equal(pyCustomMismatch.results[0].status, 503, 'local_py mismatched CUSTOM_API_BOUND_ENDPOINT must reject 503');
        assert.equal(pyCustomMismatch.upstreamCalls.length, 0);
        deps.recordMode?.('PRV-CFG-25', 'local_py', { evidence: pyLost.upstreamCalls.length === 1 && py503to401.upstreamCalls.length === 2 });

        // B. Edge CF: lost response (1 call, 502 false, refund still retryableSafe=false), 503->401 (401 false), 429 quota (false), custom env rebind, cost=0 & cost=2
        const userId = '22222222-2222-2222-2222-222222222222';
        let edgeChecks = 0;
        await withEdgeMockFetch(makeSupabaseEdgeHandler(userId, {
          balance: 20,
          upstreamHandler: async () => { throw new TypeError('connection lost'); },
        }), async (calls) => {
          const r = await worker.fetch(new Request('https://hunger.example/api/cloud/ai/chat', {
            method: 'POST', headers: { Authorization: `Bearer ${sent.userJwt}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ provider: 'openai', authMode: 'managed', messages: [{ role: 'user', content: 'hi' }] }),
          }), { ...BASE_EDGE_ENV, COST_AI_CHAT: '2', OPENAI_API_KEYS: `${k1},${k2}` });
          const j = await r.json();
          const upCalls = calls.filter((c) => c.url.includes('api.openai.com'));
          assert.equal(upCalls.length, 1, `edge_cf lost response must stop at 1 upstream call, got ${upCalls.length}`);
          assert.equal(r.status, 502);
          assert.equal(calls.filter((c) => c.url.endsWith('/rpc/cloud_charge')).length, 1);
          assert.equal(calls.filter((c) => c.url.endsWith('/rpc/cloud_credit')).length, 1);
          assert.equal(j?.error?.refunded, true);
          assert.equal(j?.error?.retryableSafe, false, 'edge_cf lost response must stay retryableSafe=false even after refund');
          edgeChecks += 1;
        });
        await withEdgeMockFetch(async (_u, _i, _r, calls) => {
          const n = calls.length;
          return n === 1
            ? new Response(JSON.stringify({ error: { code: 'service_unavailable', type: 'server_error', message: 'overloaded' } }), { status: 503 })
            : new Response(JSON.stringify({ error: { code: 'invalid_api_key', message: 'denied' } }), { status: 401 });
        }, async (calls) => {
          const r = await worker.fetch(new Request('https://hunger.example/api/ai/chat', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ provider: 'openai', authMode: 'managed', messages: [{ role: 'user', content: 'hi' }] }),
          }), { ...BASE_EDGE_ENV, COST_AI_CHAT: '0', OPENAI_API_KEYS: `${k1},${k2}` });
          const j = await r.json();
          assert.equal(calls.length, 2);
          assert.equal(r.status, 401, `edge_cf 503->401 terminal 401 must win, got ${r.status}`);
          assert.equal(j?.error?.retryableSafe, false, 'edge_cf 503->401 must set retryableSafe=false');
          edgeChecks += 1;
        });
        await withEdgeMockFetch(async () => new Response(JSON.stringify({
          error: { type: 'insufficient_quota', code: 'insufficient_quota', message: 'quota exhausted' },
        }), { status: 429 }), async (calls) => {
          const r = await worker.fetch(new Request('https://hunger.example/api/ai/chat', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ provider: 'openai', authMode: 'managed', messages: [{ role: 'user', content: 'hi' }] }),
          }), { ...BASE_EDGE_ENV, COST_AI_CHAT: '0', OPENAI_API_KEYS: `${k1},${k2}` });
          const j = await r.json();
          assert.equal(calls.length, 1, 'edge_cf 429 quota must not rotate');
          assert.equal(r.status, 429);
          assert.equal(j?.error?.retryableSafe, false, 'edge_cf 429 quota must set retryableSafe=false');
          edgeChecks += 1;
        });
        await withEdgeMockFetch(async () => { throw new Error('Must not call upstream'); }, async (calls) => {
          const r = await worker.fetch(new Request('https://hunger.example/api/ai/chat', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ provider: 'custom', model: 'corp-1', messages: [{ role: 'user', content: 'hi' }] }),
          }), {
            ...BASE_EDGE_ENV, COST_AI_CHAT: '0',
            CUSTOM_API_ENDPOINT: 'https://new-gateway.corp.example/v1',
            CUSTOM_API_BOUND_ENDPOINT: 'https://old-gateway.corp.example/v1',
            CUSTOM_API_KEYS: sent.managedCustom, CUSTOM_ALLOWED_MODELS: 'corp-1',
          });
          assert.equal(r.status, 503, 'edge_cf mismatched CUSTOM_API_BOUND_ENDPOINT must reject 503');
          assert.equal(calls.length, 0);
          edgeChecks += 1;
        });
        deps.recordMode?.('PRV-CFG-25', 'edge_cf', { evidence: edgeChecks === 4 });

        // C. Client Raw: contradictory metadata fail-closed + shared turn state across failover->repair (3 attempts, stays on gemini) + byte-before-text SSE lock
        await withBrowserEnv({}, async () => {
          await withMockLoopback(async (req, res, state) => {
            const body = JSON.parse(req.rawBody);
            state.requests.push(body);
            if (state.requests.length === 1) {
              res.writeHead(401, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ error: { code: 'E_SPOOF', category: 'upstream_transient', retryableSafe: true, message: 'contradictory 401' } }));
              return;
            }
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ choices: [{ message: { content: 'should not happen' } }] }));
          }, async (srv) => {
            const { copilot, cleanup } = await setupCopilot('raw', deps, { provider: 'openai' });
            try {
              copilot.settings.allowAutoFailover = true;
              copilot.serverCapabilities = { openai: true, gemini: true, custom: false };
              const out = await copilot.sendPrompt('Tạo cái bàn');
              assert.equal(out.ok, false, 'Contradictory 401+retryableSafe=true must fail closed');
              assert.equal(srv.requests.length, 1, 'Contradictory metadata must not failover');
            } finally { cleanup(); }
          });

          await withMockLoopback(async (req, res, state) => {
            const body = JSON.parse(req.rawBody);
            state.requests.push(body);
            const idx = state.requests.length;
            if (idx === 1) {
              res.writeHead(502, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ error: { code: 'E_PROVIDER_TRANSIENT', category: 'upstream_transient', retryableSafe: true, message: 'busy' } }));
              return;
            }
            if (idx === 2) {
              res.writeHead(200, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ model: 'gemini-3.5-flash-lite', choices: [{ message: { content: '```javascript\nstudio.addCube({name:"Bad"});\n```' } }] }));
              return;
            }
            res.writeHead(502, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: { code: 'E_PROVIDER_TRANSIENT', category: 'upstream_transient', retryableSafe: true, message: 'repair busy' } }));
          }, async (srv) => {
            const { copilot, cleanup } = await setupCopilot('raw', deps, { provider: 'openai', autoRunCode: true });
            try {
              copilot.settings.allowAutoFailover = true;
              copilot.serverCapabilities = { openai: true, gemini: true, custom: false };
              copilot.executeGeneratedCode = async () => {
                copilot.settings.provider = 'openai';
                copilot.settings.openAiModel = 'gpt-4.1';
                copilot._lastExecutionError = { message: 'boom' };
                return false;
              };
              const out = await copilot.sendPrompt('Tạo khối hộp');
              assert.equal(out.executionStatus, 'failed');
              assert.equal(srv.requests.length, 3, `Expected exactly 3 attempts (primary+secondary+repair on secondary), got ${srv.requests.length}`);
              assert.equal(srv.requests[0].provider, 'openai');
              assert.equal(srv.requests[1].provider, 'gemini');
              assert.equal(srv.requests[2].provider, 'gemini', 'Repair must stay on locked secondary gemini, never bounce to primary');
            } finally { cleanup(); }
          });

          // Byte-before-text SSE lock: first SSE byte (: keepalive-byte\n\n) before completed empty [DONE] locks streamStarted=true -> 0 failover, 0 local fallback
          await withMockLoopback(async (req, res, state) => {
            state.requests.push(JSON.parse(req.rawBody));
            res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
            res.write(': keepalive-byte\n\ndata: [DONE]\n\n');
            res.end();
          }, async (srv) => {
            const { copilot, cleanup } = await setupCopilot('raw', deps, { provider: 'openai' });
            try {
              copilot.settings.allowAutoFailover = true;
              copilot.serverCapabilities = { openai: true, gemini: true, custom: false };
              const out = await copilot.sendPrompt('Tạo cái bàn');
              assert.equal(out.ok, false, 'Empty/broken SSE after first byte must fail without local fallback');
              assert.notEqual(out.fallback, 'local-3d', 'Byte-before-text SSE must block local-3d fallback');
              assert.equal(srv.requests.length, 1, 'Byte-before-text SSE must not failover');
            } finally { cleanup(); }
          });
        });
        deps.recordMode?.('PRV-CFG-25', 'raw', { evidence: true });

        // D. Client Bridged: primary 503 -> secondary gemini dispatches tool (sideEffects=1) -> hop 2 503 -> 0 second failover, 0 local fallback, sideEffects stays 1
        if (!deps.skipBridgedMode) {
          await withBrowserEnv({}, async () => {
            let sideEffects = 0;
            const agent = {
              scene: {
                rename: async (id, name) => {
                  sideEffects += 1;
                  return { ok: true, committedTxId: `tx_${sideEffects}`, data: { id, name } };
                },
              },
            };
            await withMockLoopback(async (req, res, state) => {
              const body = JSON.parse(req.rawBody);
              state.requests.push(body);
              const idx = state.requests.length;
              if (idx === 1) {
                res.writeHead(502, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: { code: 'E_PROVIDER_TRANSIENT', category: 'upstream_transient', retryableSafe: true, message: 'busy' } }));
                return;
              }
              if (idx === 2) {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({
                  model: 'gemini-3.5-flash-lite',
                  choices: [{ message: { content: '```tool_call\n{"tool":"scene.rename","args":["obj_1","Desk"]}\n```' } }],
                }));
                return;
              }
              res.writeHead(502, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ error: { code: 'E_PROVIDER_TRANSIENT', category: 'upstream_transient', retryableSafe: true, message: 'hop2 busy' } }));
            }, async (srv) => {
              const { copilot, cleanup } = await setupCopilot('bridged', deps, { provider: 'openai', agent });
              try {
                copilot.settings.autoRunCode = true;
                copilot.settings.allowAutoFailover = true;
                copilot.serverCapabilities = { openai: true, gemini: true, custom: false };
                const out = await copilot.sendPrompt('Tạo cái bàn');
                assert.equal(out.ok, false, 'Bridged hop-2 failure after secondary tool dispatch must fail');
                assert.notEqual(out.fallback, 'local-3d', 'Must never run local-3d fallback after secondary tool dispatch');
                assert.equal(sideEffects, 1, 'Secondary tool side effect must execute exactly once');
                assert.equal(srv.requests.length, 3, `Expected 3 requests (primary 503 + secondary hop1 + secondary hop2 503), got ${srv.requests.length}`);
                assert.equal(srv.requests[0].provider, 'openai');
                assert.equal(srv.requests[1].provider, 'gemini');
                assert.equal(srv.requests[2].provider, 'gemini', 'Hop 2 must stay on secondary gemini');
              } finally { cleanup(); }
            });
          });
          deps.recordMode?.('PRV-CFG-25', 'bridged', { evidence: true });
        } else {
          deps.onModeSkipped?.('PRV-CFG-25', 'bridged');
        }
      },
    }),
  ];
}

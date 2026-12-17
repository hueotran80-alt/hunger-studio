/**
 * Track 4.3.1A2 Backend Routing, Validation & Vision Probes
 * (PRV-CFG-09, 10, 11, 12-BE, 13-BE, 15-BE).
 */
import assert from 'node:assert/strict';
import defaultWorker from '../../cloudflare/worker.js';
import { defineProbe } from './probe_runner.mjs';
import {
  makeSentinels,
  assertNoSentinelLeak,
  TINY_PNG_DATA_URL,
  SHARED_INVALID_VECTORS,
  runLocalPythonScenario,
} from './track431a2_contract_vectors.mjs';

export const BASE_EDGE_ENV = Object.freeze({
  ENVIRONMENT: 'staging',
  SUPABASE_URL: 'https://test-proj.supabase.co',
  SUPABASE_ANON_KEY: 'anon-key',
  SUPABASE_SERVICE_KEY: 'service-key',
  COST_AI_CHAT: '2',
  AI_RATE_LIMIT_PER_MIN: '500',
  ASSETS: { fetch: async () => new Response('not found', { status: 404 }) },
});

export async function withEdgeMockFetch(handler, fn) {
  const orig = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    const bodyText = typeof init.body === 'string' ? init.body : '';
    let parsedBody = null;
    try { parsedBody = bodyText ? JSON.parse(bodyText) : null; } catch (_) { parsedBody = bodyText; }
    const rec = { url: u, method: init.method || 'GET', redirect: init.redirect, headers: init.headers || {}, body: parsedBody };
    calls.push(rec);
    return await handler(u, init, rec, calls);
  };
  try {
    return await fn(calls);
  } finally {
    globalThis.fetch = orig;
  }
}

export function makeSupabaseEdgeHandler(userId, { balance = 50, chargeStatus = 200, refundStatus = 200, upstreamHandler }) {
  return async (u, init, rec, calls) => {
    if (u.endsWith('/auth/v1/user')) return new Response(JSON.stringify({ id: userId, email: 'u@example.com' }), { status: 200 });
    if (u.includes('/rest/v1/cloud_users') && init.method === 'GET') {
      return new Response(JSON.stringify([{ id: userId, email: 'u@example.com', created_at: '2026-12-01T00:00:00Z' }]), { status: 200 });
    }
    if (u.includes('/rest/v1/cloud_users') && init.method === 'POST') return new Response('', { status: 201 });
    if (u.endsWith('/rpc/cloud_grant_free') || u.endsWith('/rpc/cloud_balance')) return new Response(String(balance), { status: 200 });
    if (u.endsWith('/rpc/cloud_charge')) {
      if (chargeStatus !== 200) return new Response(JSON.stringify({ message: 'insufficient' }), { status: chargeStatus });
      balance -= Number(rec.body?.p_amount || 0);
      return new Response(String(balance), { status: 200 });
    }
    if (u.endsWith('/rpc/cloud_credit')) {
      if (refundStatus !== 200) return new Response(JSON.stringify({ message: 'refund db error' }), { status: refundStatus });
      balance += Number(rec.body?.p_amount || 0);
      return new Response(String(balance), { status: 200 });
    }
    return await upstreamHandler(u, init, rec, calls);
  };
}

export function createTrack431a2BackendRoutingProbes(deps = {}) {
  const worker = deps.worker || defaultWorker;
  const pyMut = deps.pythonMutation || null;
  const onPyResult = deps.onPyResult || null;
  const runPy = (scenario, probeId, variant) => runLocalPythonScenario(scenario, { mutation: pyMut, probeId, variant, onPyResult });

  return [
    defineProbe({
      id: 'PRV-CFG-09', phase: '4.3.1A2', category: 'regression', expectRed: false,
      async run() {
        const sent = makeSentinels();
        const reqs = [
          { provider: 'openai', model: 'gpt-4o-mini', expectedHost: 'api.openai.com', expectedAuth: `Bearer ${sent.managedOpenAi}`, expectedModel: 'gpt-4o-mini' },
          { provider: 'openai', expectedHost: 'api.openai.com', expectedAuth: `Bearer ${sent.managedOpenAi}`, expectedModel: 'gpt-4o-mini' },
          { provider: 'gemini', model: 'gemini-4-hydrogen', expectedHost: 'generativelanguage.googleapis.com', expectedAuth: `Bearer ${sent.managedGemini}`, expectedModel: 'gemini-4-hydrogen' },
          { provider: 'gemini', expectedHost: 'generativelanguage.googleapis.com', expectedAuth: `Bearer ${sent.managedGemini}`, expectedModel: 'gemini-3.5-flash-lite' },
        ];
        const pyRes = await runPy({
          config: { openAiKey: sent.managedOpenAi, openAiModel: 'gpt-4o-mini', geminiKey: sent.managedGemini, geminiModel: 'gemini-3.5-flash-lite', provider: 'gemini' },
          requests: reqs.map((r) => ({
            method: 'POST', path: '/api/ai/chat',
            body: { provider: r.provider, ...(r.model ? { model: r.model } : {}), messages: [{ role: 'user', content: 'hi' }] },
          })),
        }, 'PRV-CFG-09', 'local_py_routing');
        assert.equal(pyRes.upstreamCalls.length, reqs.length);
        reqs.forEach((r, i) => {
          assert.equal(pyRes.results[i].status, 200, `local_py[${i}] failed: ${pyRes.results[i].raw}`);
          assert.equal(pyRes.upstreamCalls[i].host, r.expectedHost);
          assert.equal(pyRes.upstreamCalls[i].headers.authorization, r.expectedAuth, `local_py[${i}] Bearer auth mismatch`);
          assert.equal(pyRes.upstreamCalls[i].body.model, r.expectedModel);
        });
        deps.recordMode?.('PRV-CFG-09', 'local_py', { evidence: pyRes.upstreamCalls.length === reqs.length });
        const env = { ...BASE_EDGE_ENV, COST_AI_CHAT: '0', OPENAI_API_KEY: sent.managedOpenAi, GEMINI_API_KEY: sent.managedGemini };
        let edgeCalls = 0;
        await withEdgeMockFetch(async () => new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }), { status: 200 }), async (calls) => {
          for (const r of reqs) {
            const resp = await worker.fetch(new Request('https://hunger.example/api/ai/chat', {
              method: 'POST', headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ provider: r.provider, ...(r.model ? { model: r.model } : {}), messages: [{ role: 'user', content: 'hi' }] }),
            }), env);
            assert.equal(resp.status, 200, `edge_cf ${r.provider} failed`);
          }
          assert.equal(calls.length, reqs.length);
          reqs.forEach((r, i) => {
            assert.equal(new URL(calls[i].url).hostname, r.expectedHost);
            assert.equal(calls[i].headers.Authorization, r.expectedAuth);
            assert.equal(calls[i].body.model, r.expectedModel);
          });
          edgeCalls = calls.length;
        });
        deps.recordMode?.('PRV-CFG-09', 'edge_cf', { evidence: edgeCalls === reqs.length });
      },
    }),
    defineProbe({
      id: 'PRV-CFG-10', phase: '4.3.1A2', category: 'regression', expectRed: false,
      async run() {
        const sent = makeSentinels();
        const pyConfigured = await runPy({
          env: {
            CUSTOM_API_ENDPOINT: 'https://gateway.corp.example/v1',
            CUSTOM_API_BOUND_ENDPOINT: 'https://gateway.corp.example/v1',
            CUSTOM_API_KEYS: sent.managedCustom, CUSTOM_ALLOWED_MODELS: 'corp-llm-1', CUSTOM_MODEL: 'corp-llm-1',
          },
          resetConfigFromEnv: true,
          requests: [{ method: 'POST', path: '/api/ai/chat', body: { provider: 'custom', model: 'corp-llm-1', messages: [{ role: 'user', content: 'hi' }] } }],
        }, 'PRV-CFG-10', 'local_py_custom_configured');
        assert.equal(pyConfigured.results[0].status, 200);
        assert.equal(pyConfigured.upstreamCalls.length, 1);
        assert.equal(pyConfigured.upstreamCalls[0].host, 'gateway.corp.example');
        assert.equal(pyConfigured.upstreamCalls[0].headers.authorization, `Bearer ${sent.managedCustom}`);

        const pyUnconf = await runPy({
          resetConfigFromEnv: true,
          requests: [{ method: 'POST', path: '/api/ai/chat', body: { provider: 'custom', messages: [{ role: 'user', content: 'hi' }] } }],
        }, 'PRV-CFG-10', 'local_py_custom_unconfigured');
        assert.equal(pyUnconf.results[0].status, 503, `Expected 503 for unconfigured custom, got ${pyUnconf.results[0].status}`);
        assert.equal(pyUnconf.upstreamCalls.length, 0);
        deps.recordMode?.('PRV-CFG-10', 'local_py', { evidence: pyConfigured.results.length === 1 && pyUnconf.results.length === 1 });

        const envConf = {
          ...BASE_EDGE_ENV, COST_AI_CHAT: '0',
          CUSTOM_API_ENDPOINT: 'https://gateway.corp.example/v1',
          CUSTOM_API_BOUND_ENDPOINT: 'https://gateway.corp.example/v1',
          CUSTOM_API_KEYS: sent.managedCustom,
          CUSTOM_ALLOWED_MODELS: 'corp-llm-1', CUSTOM_MODEL: 'corp-llm-1',
        };
        let edgeRan = 0;
        await withEdgeMockFetch(async () => new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }), { status: 200 }), async (calls) => {
          const r1 = await worker.fetch(new Request('https://hunger.example/api/ai/chat', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ provider: 'custom', model: 'corp-llm-1', messages: [{ role: 'user', content: 'hi' }] }),
          }), envConf);
          assert.equal(r1.status, 200);
          assert.equal(calls.length, 1);
          assert.equal(new URL(calls[0].url).hostname, 'gateway.corp.example');
          assert.equal(calls[0].headers.Authorization, `Bearer ${sent.managedCustom}`);
          edgeRan += 1;
        });
        await withEdgeMockFetch(async () => { throw new Error('Must not call upstream'); }, async (calls) => {
          const r2 = await worker.fetch(new Request('https://hunger.example/api/ai/chat', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ provider: 'custom', messages: [{ role: 'user', content: 'hi' }] }),
          }), { ...BASE_EDGE_ENV, COST_AI_CHAT: '0' });
          assert.equal(r2.status, 503, `edge_cf unconfigured custom expected 503, got ${r2.status}`);
          assert.equal(calls.length, 0);
          edgeRan += 1;
        });
        deps.recordMode?.('PRV-CFG-10', 'edge_cf', { evidence: edgeRan === 2 });
      },
    }),
    defineProbe({
      id: 'PRV-CFG-11', phase: '4.3.1A2', category: 'regression', expectRed: false,
      async run() {
        const sent = makeSentinels();
        const pyRes = await runPy({
          env: {
            OPENAI_API_KEY: sent.managedOpenAi, GEMINI_API_KEY: sent.managedGemini,
            CUSTOM_API_ENDPOINT: 'https://gateway.corp.example/v1',
            CUSTOM_API_BOUND_ENDPOINT: 'https://gateway.corp.example/v1',
            CUSTOM_API_KEYS: sent.managedCustom, CUSTOM_ALLOWED_MODELS: 'corp-llm-1',
          },
          resetConfigFromEnv: true,
          requests: SHARED_INVALID_VECTORS.map((v) => ({ method: 'POST', path: '/api/ai/chat', headers: v.headers || {}, body: v.body })),
        }, 'PRV-CFG-11', 'local_py_invalid_vectors');
        assert.equal(pyRes.upstreamCalls.length, 0, 'Invalid vectors must trigger 0 local_py upstream calls');
        SHARED_INVALID_VECTORS.forEach((v, i) => {
          assert.equal(pyRes.results[i].status, v.status, `local_py ${v.name}: expected ${v.status}, got ${pyRes.results[i].status}`);
        });
        deps.recordMode?.('PRV-CFG-11', 'local_py', { evidence: pyRes.results.length === SHARED_INVALID_VECTORS.length });
        const userId = '11111111-1111-1111-1111-111111111111';
        const env = {
          ...BASE_EDGE_ENV, OPENAI_API_KEY: sent.managedOpenAi, GEMINI_API_KEY: sent.managedGemini,
          CUSTOM_API_ENDPOINT: 'https://gateway.corp.example/v1',
          CUSTOM_API_BOUND_ENDPOINT: 'https://gateway.corp.example/v1',
          CUSTOM_API_KEYS: sent.managedCustom, CUSTOM_ALLOWED_MODELS: 'corp-llm-1',
        };
        let edgeChecked = 0;
        await withEdgeMockFetch(makeSupabaseEdgeHandler(userId, {
          upstreamHandler: async () => { throw new Error('Invalid vector must never hit upstream'); },
        }), async (calls) => {
          for (const v of SHARED_INVALID_VECTORS) {
            const resp = await worker.fetch(new Request('https://hunger.example/api/cloud/ai/chat', {
              method: 'POST',
              headers: { Authorization: `Bearer ${sent.userJwt}`, 'Content-Type': 'application/json', ...(v.headers || {}) },
              body: JSON.stringify(v.body),
            }), env);
            assert.equal(resp.status, v.status, `edge_cf ${v.name}: expected ${v.status}, got ${resp.status}`);
            edgeChecked += 1;
          }
          assert.ok(!calls.some((c) => c.url.endsWith('/rpc/cloud_charge')), 'Invalid inputs must trigger 0 cloud_charge');
          assert.ok(!calls.some((c) => c.url.includes('openai.com') || c.url.includes('googleapis.com') || c.url.includes('gateway.corp.example')), '0 upstream calls');
        });
        deps.recordMode?.('PRV-CFG-11', 'edge_cf', { evidence: edgeChecked === SHARED_INVALID_VECTORS.length });
      },
    }),
    defineProbe({
      id: 'PRV-CFG-12-BACKEND', phase: '4.3.1A2', category: 'regression', expectRed: false,
      async run() {
        const sent = makeSentinels();
        const imgPayload = {
          provider: 'gemini', model: 'gemma-4-31b-it',
          messages: [{ role: 'user', content: [{ type: 'text', text: 'describe' }, { type: 'image_url', image_url: { url: TINY_PNG_DATA_URL } }] }],
        };
        const pyRes = await runPy({
          config: { geminiKey: sent.managedGemini, geminiModel: 'gemini-3.5-flash-lite', provider: 'gemini' },
          requests: [{ method: 'POST', path: '/api/ai/chat', body: imgPayload }],
        }, 'PRV-CFG-12', 'local_py_non_vision');
        assert.equal(pyRes.results[0].status, 400);
        assert.equal(pyRes.upstreamCalls.length, 0);
        deps.recordMode?.('PRV-CFG-12-BACKEND', 'local_py', { evidence: pyRes.results.length === 1 });
        const env = { ...BASE_EDGE_ENV, COST_AI_CHAT: '0', GEMINI_API_KEY: sent.managedGemini };
        let edgeStatus = 0;
        await withEdgeMockFetch(async () => { throw new Error('Must not reach upstream'); }, async (calls) => {
          const resp = await worker.fetch(new Request('https://hunger.example/api/ai/chat', {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(imgPayload),
          }), env);
          edgeStatus = resp.status;
          assert.equal(resp.status, 400);
          assert.equal(calls.length, 0);
        });
        deps.recordMode?.('PRV-CFG-12-BACKEND', 'edge_cf', { evidence: edgeStatus === 400 });
      },
    }),
    defineProbe({
      id: 'PRV-CFG-13-BACKEND', phase: '4.3.1A2', category: 'regression', expectRed: false,
      async run() {
        const sent = makeSentinels();
        const pyRes = await runPy({
          config: { openAiKey: sent.managedOpenAi, geminiKey: sent.managedGemini, provider: 'openai' },
          upstreamResponses: [{ status: 500, body: { error: `upstream echoed ${sent.byokOpenAi} and ${sent.managedOpenAi}` } }],
          requests: [
            { method: 'GET', path: '/api/config' },
            { method: 'POST', path: '/api/ai/chat', headers: { 'X-AI-Provider-Key': sent.byokOpenAi }, body: { provider: 'openai', authMode: 'byok', messages: [{ role: 'user', content: 'hi' }] } },
          ],
        }, 'PRV-CFG-13', 'local_py_redaction');
        assert.equal(pyRes.results[0].status, 200);
        assertNoSentinelLeak(pyRes.results[0].raw, sent, 'local_py /api/config');
        assertNoSentinelLeak(pyRes.results[1].raw, sent, 'local_py error body');
        assertNoSentinelLeak(pyRes.logs.join('\n'), sent, 'local_py logs');
        deps.recordMode?.('PRV-CFG-13-BACKEND', 'local_py', { evidence: pyRes.results.length === 2 });

        const env = { ...BASE_EDGE_ENV, COST_AI_CHAT: '0', OPENAI_API_KEY: sent.managedOpenAi, GEMINI_API_KEY: sent.managedGemini };
        let edgeChecked = 0;
        await withEdgeMockFetch(async () => new Response(`echo ${sent.byokOpenAi} ${sent.managedOpenAi}`, { status: 500 }), async () => {
          const cfgR = await worker.fetch(new Request('https://hunger.example/api/config'), env);
          assertNoSentinelLeak(await cfgR.text(), sent, 'edge_cf /api/config');
          const chatR = await worker.fetch(new Request('https://hunger.example/api/ai/chat', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-AI-Provider-Key': sent.byokOpenAi },
            body: JSON.stringify({ provider: 'openai', authMode: 'byok', messages: [{ role: 'user', content: 'hi' }] }),
          }), env);
          assert.equal(chatR.status, 502);
          assertNoSentinelLeak(await chatR.text(), sent, 'edge_cf error body');
          edgeChecked = 2;
        });
        deps.recordMode?.('PRV-CFG-13-BACKEND', 'edge_cf', { evidence: edgeChecked === 2 });
      },
    }),
    defineProbe({
      id: 'PRV-CFG-15-BACKEND', phase: '4.3.1A2', category: 'regression', expectRed: false,
      async run() {
        const sent = makeSentinels();
        const pyRes = await runPy({
          config: { openAiKey: sent.managedOpenAi, geminiKey: sent.managedGemini, provider: 'openai' },
          upstreamResponses: [
            { status: 503, body: { error: { code: 'service_unavailable', type: 'server_error', message: 'overloaded' } } },
            { status: 200, body: { model: 'gemini-3.5-flash-lite', choices: [{ message: { content: 'ok' } }] } },
          ],
          requests: [
            { method: 'POST', path: '/api/ai/chat', body: { provider: 'openai', authMode: 'managed', messages: [{ role: 'user', content: 'hi' }] } },
            { method: 'POST', path: '/api/ai/chat', body: { provider: 'gemini', authMode: 'managed', messages: [{ role: 'user', content: 'hi' }] } },
          ],
        }, 'PRV-CFG-15', 'local_py_failover');
        assert.equal(pyRes.results[0].status, 502);
        assert.equal(pyRes.results[0].body?.error?.retryableSafe, true);
        assert.equal(pyRes.results[1].status, 200);
        assert.equal(pyRes.upstreamCalls.length, 2);
        assert.equal(pyRes.upstreamCalls[0].host, 'api.openai.com');
        assert.equal(pyRes.upstreamCalls[0].headers.authorization, `Bearer ${sent.managedOpenAi}`);
        assert.equal(pyRes.upstreamCalls[1].host, 'generativelanguage.googleapis.com');
        assert.equal(pyRes.upstreamCalls[1].headers.authorization, `Bearer ${sent.managedGemini}`);
        deps.recordMode?.('PRV-CFG-15-BACKEND', 'local_py', { evidence: pyRes.upstreamCalls.length === 2 });

        const env = { ...BASE_EDGE_ENV, COST_AI_CHAT: '0', OPENAI_API_KEY: sent.managedOpenAi, GEMINI_API_KEY: sent.managedGemini };
        let edgeCalls = 0;
        await withEdgeMockFetch(async (u) => {
          if (u.includes('api.openai.com')) {
            return new Response(JSON.stringify({ error: { code: 'service_unavailable', type: 'server_error', message: 'overloaded' } }), { status: 503 });
          }
          return new Response(JSON.stringify({ model: 'gemini-3.5-flash-lite', choices: [{ message: { content: 'ok' } }] }), { status: 200 });
        }, async (calls) => {
          const r1 = await worker.fetch(new Request('https://hunger.example/api/ai/chat', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ provider: 'openai', authMode: 'managed', messages: [{ role: 'user', content: 'hi' }] }),
          }), env);
          const j1 = await r1.json();
          assert.equal(r1.status, 502);
          assert.equal(j1?.error?.retryableSafe, true);
          const r2 = await worker.fetch(new Request('https://hunger.example/api/ai/chat', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ provider: 'gemini', authMode: 'managed', messages: [{ role: 'user', content: 'hi' }] }),
          }), env);
          assert.equal(r2.status, 200);
          assert.equal(calls.length, 2);
          assert.equal(new URL(calls[0].url).hostname, 'api.openai.com');
          assert.equal(calls[0].headers.Authorization, `Bearer ${sent.managedOpenAi}`);
          assert.equal(new URL(calls[1].url).hostname, 'generativelanguage.googleapis.com');
          assert.equal(calls[1].headers.Authorization, `Bearer ${sent.managedGemini}`);
          edgeCalls = calls.length;
        });
        deps.recordMode?.('PRV-CFG-15-BACKEND', 'edge_cf', { evidence: edgeCalls === 2 });
      },
    }),
  ];
}

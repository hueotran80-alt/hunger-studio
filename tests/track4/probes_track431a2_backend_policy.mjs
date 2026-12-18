/**
 * Track 4.3.1A2 Backend Policy, Rotation, Credit, Migration, Redirect, Params & Catalog Probes
 * (PRV-CFG-16, 18, 19, 20, 21-BE, 22-BE).
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import defaultWorker from '../../cloudflare/worker.js';
import { defineProbe } from './probe_runner.mjs';
import { makeSentinels, assertNoSentinelLeak, runLocalPythonScenario } from './track431a2_contract_vectors.mjs';
import { BASE_EDGE_ENV, withEdgeMockFetch, makeSupabaseEdgeHandler } from './probes_track431a2_backend_routing.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

export function createTrack431a2BackendPolicyProbes(deps = {}) {
  const worker = deps.worker || defaultWorker;
  const pyMut = deps.pythonMutation || null;
  const onPyResult = deps.onPyResult || null;
  const runPy = (scenario, probeId, variant) => runLocalPythonScenario(scenario, { mutation: pyMut, probeId, variant, onPyResult });

  return [
    defineProbe({
      id: 'PRV-CFG-16', phase: '4.3.1A2', category: 'regression', expectRed: false,
      async run() {
        const sent = makeSentinels();
        const [k1, k2, k3, k4] = sent.pool;
        const structured503 = { error: { code: 'service_unavailable', type: 'server_error', message: 'overloaded' } };
        const structured429 = { error: { type: 'rate_limit_exceeded', code: 'rate_limit_exceeded', message: 'rpm limit' } };
        const pyCap = await runPy({
          env: { OPENAI_API_KEYS: `${k1},${k2},${k3},${k4}` },
          resetConfigFromEnv: true,
          upstreamResponses: [
            { status: 503, body: structured503 },
            { status: 429, body: structured429 },
            { status: 503, body: structured503 },
            { status: 200 },
          ],
          requests: [{ method: 'POST', path: '/api/ai/chat', body: { provider: 'openai', messages: [{ role: 'user', content: 'hi' }] } }],
        }, 'PRV-CFG-16', 'local_py_pool_cap');
        assert.equal(pyCap.results[0].status, 502);
        assert.equal(pyCap.upstreamCalls.length, 3, `local_py pool of 4 must stop at 3 calls, got ${pyCap.upstreamCalls.length}`);
        assert.deepEqual(pyCap.upstreamCalls.map((c) => c.headers.authorization), [`Bearer ${k1}`, `Bearer ${k2}`, `Bearer ${k3}`]);

        const pyNoRot401 = await runPy({
          env: { OPENAI_API_KEYS: `${k1},${k2},${k3},${k4}` },
          resetConfigFromEnv: true,
          upstreamResponses: [{ status: 401 }, { status: 200 }],
          requests: [{ method: 'POST', path: '/api/ai/chat', body: { provider: 'openai', messages: [{ role: 'user', content: 'hi' }] } }],
        }, 'PRV-CFG-16', 'local_py_no_rot_401');
        assert.equal(pyNoRot401.results[0].status, 401);
        assert.equal(pyNoRot401.upstreamCalls.length, 1, 'local_py must not rotate on 401');
        deps.recordMode?.('PRV-CFG-16', 'local_py', { evidence: pyCap.upstreamCalls.length === 3 && pyNoRot401.upstreamCalls.length === 1 });

        const env = { ...BASE_EDGE_ENV, COST_AI_CHAT: '0', OPENAI_API_KEYS: `${k1},${k2},${k3},${k4}` };
        let edgeChecks = 0;
        await withEdgeMockFetch(async () => new Response(JSON.stringify(structured503), { status: 503 }), async (calls) => {
          const r = await worker.fetch(new Request('https://hunger.example/api/ai/chat', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ provider: 'openai', messages: [{ role: 'user', content: 'hi' }] }),
          }), env);
          assert.equal(r.status, 502);
          assert.equal(calls.length, 3, `edge_cf pool of 4 must cap at 3, got ${calls.length}`);
          assert.deepEqual(calls.map((c) => c.headers.Authorization), [`Bearer ${k1}`, `Bearer ${k2}`, `Bearer ${k3}`]);
          edgeChecks += 1;
        });
        await withEdgeMockFetch(async () => new Response('forbidden', { status: 403 }), async (calls) => {
          const r = await worker.fetch(new Request('https://hunger.example/api/ai/chat', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ provider: 'openai', messages: [{ role: 'user', content: 'hi' }] }),
          }), env);
          assert.equal(r.status, 403);
          assert.equal(calls.length, 1, 'edge_cf must not rotate on 403');
          edgeChecks += 1;
        });
        await withEdgeMockFetch(async () => new Response(JSON.stringify(structured429), { status: 429 }), async (calls) => {
          const r = await worker.fetch(new Request('https://hunger.example/api/ai/chat', {
            method: 'POST', headers: { 'Content-Type': 'application/json', 'X-AI-Provider-Key': sent.byokOpenAi },
            body: JSON.stringify({ provider: 'openai', authMode: 'byok', messages: [{ role: 'user', content: 'hi' }] }),
          }), env);
          assert.equal(r.status, 429);
          assert.equal(calls.length, 1, 'edge_cf must never rotate BYOK');
          assert.equal(calls[0].headers.Authorization, `Bearer ${sent.byokOpenAi}`);
          edgeChecks += 1;
        });
        deps.recordMode?.('PRV-CFG-16', 'edge_cf', { evidence: edgeChecks === 3 });
      },
    }),
    defineProbe({
      id: 'PRV-CFG-18', phase: '4.3.1A2', category: 'regression', expectRed: false,
      async run() {
        const sent = makeSentinels();
        const userId = '11111111-1111-1111-1111-111111111111';
        await withEdgeMockFetch(async () => { throw new Error('Should not call upstream'); }, async (calls) => {
          const r = await worker.fetch(new Request('https://hunger.example/api/ai/chat', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ provider: 'openai', messages: [{ role: 'user', content: 'hi' }] }),
          }), { ...BASE_EDGE_ENV, COST_AI_CHAT: '2', OPENAI_API_KEY: sent.managedOpenAi });
          assert.equal(r.status, 401);
          assert.equal(calls.length, 0);
        });
        await withEdgeMockFetch(async () => new Response(JSON.stringify({ choices: [{ message: { content: 'byok ok' } }] }), { status: 200 }), async (calls) => {
          const r = await worker.fetch(new Request('https://hunger.example/api/ai/chat', {
            method: 'POST', headers: { 'Content-Type': 'application/json', 'X-AI-Provider-Key': sent.byokOpenAi },
            body: JSON.stringify({ provider: 'openai', authMode: 'byok', messages: [{ role: 'user', content: 'hi' }] }),
          }), { ...BASE_EDGE_ENV, COST_AI_CHAT: '2' });
          assert.equal(r.status, 200, 'Anonymous BYOK must succeed 200 with 0 cost');
          assert.equal(calls.length, 1);
          assert.equal(calls[0].headers.Authorization, `Bearer ${sent.byokOpenAi}`);
        });
        await withEdgeMockFetch(makeSupabaseEdgeHandler(userId, {
          upstreamHandler: async () => { throw new Error('No upstream'); },
        }), async (calls) => {
          const r = await worker.fetch(new Request('https://hunger.example/api/cloud/ai/chat', {
            method: 'POST', headers: { Authorization: `Bearer ${sent.userJwt}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ provider: 'openai', authMode: 'managed', messages: [{ role: 'user', content: 'hi' }] }),
          }), { ...BASE_EDGE_ENV, COST_AI_CHAT: '2' });
          assert.equal(r.status, 503);
          assert.equal(calls.filter((c) => c.url.endsWith('/rpc/cloud_charge')).length, 0, 'Missing key must not charge');
        });
        await withEdgeMockFetch(makeSupabaseEdgeHandler(userId, {
          upstreamHandler: async () => new Response(JSON.stringify({ error: { code: 'service_unavailable', type: 'server_error', message: 'down' } }), { status: 503 }),
        }), async (calls) => {
          const r = await worker.fetch(new Request('https://hunger.example/api/cloud/ai/chat', {
            method: 'POST', headers: { Authorization: `Bearer ${sent.userJwt}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ provider: 'openai', authMode: 'managed', messages: [{ role: 'user', content: 'hi' }] }),
          }), { ...BASE_EDGE_ENV, COST_AI_CHAT: '2', OPENAI_API_KEY: sent.managedOpenAi });
          const j = await r.json();
          assert.equal(r.status, 502);
          assert.equal(calls.filter((c) => c.url.endsWith('/rpc/cloud_charge')).length, 1, 'Managed error must trigger exactly 1 cloud_charge');
          assert.equal(calls.filter((c) => c.url.endsWith('/rpc/cloud_credit')).length, 1);
          assert.equal(j?.error?.refunded, true);
          assert.equal(j?.error?.retryableSafe, true);
        });
        await withEdgeMockFetch(makeSupabaseEdgeHandler(userId, {
          refundStatus: 500,
          upstreamHandler: async () => new Response(JSON.stringify({ error: { code: 'service_unavailable', type: 'server_error', message: 'down' } }), { status: 503 }),
        }), async (calls) => {
          const r = await worker.fetch(new Request('https://hunger.example/api/cloud/ai/chat', {
            method: 'POST', headers: { Authorization: `Bearer ${sent.userJwt}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ provider: 'openai', authMode: 'managed', messages: [{ role: 'user', content: 'hi' }] }),
          }), { ...BASE_EDGE_ENV, COST_AI_CHAT: '2', OPENAI_API_KEY: sent.managedOpenAi });
          const j = await r.json();
          assert.equal(r.status, 502);
          assert.equal(calls.filter((c) => c.url.endsWith('/rpc/cloud_charge')).length, 1, 'Managed error must trigger exactly 1 cloud_charge');
          assert.equal(j?.error?.refunded, false, 'Refund failure must report refunded:false');
          assert.equal(j?.error?.retryableSafe, false, 'Refund failure must forbid retry/failover');
        });
        await withEdgeMockFetch(makeSupabaseEdgeHandler(userId, {
          upstreamHandler: async () => new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }), { status: 200 }),
        }), async (calls) => {
          const r = await worker.fetch(new Request('https://hunger.example/api/cloud/ai/chat', {
            method: 'POST', headers: { Authorization: `Bearer ${sent.userJwt}`, 'Content-Type': 'application/json', 'X-AI-Provider-Key': sent.byokOpenAi },
            body: JSON.stringify({ provider: 'openai', authMode: 'byok', messages: [{ role: 'user', content: 'hi' }] }),
          }), { ...BASE_EDGE_ENV, COST_AI_CHAT: '2', OPENAI_API_KEY: sent.managedOpenAi });
          assert.equal(r.status, 200, 'Anonymous BYOK must succeed 200 with 0 cost');
          assert.equal(calls.filter((c) => c.url.endsWith('/rpc/cloud_charge')).length, 0, 'BYOK request must trigger 0 cloud_charge');
        });
        deps.recordMode?.('PRV-CFG-18', 'edge_cf', { evidence: true });
      },
    }),
    defineProbe({
      id: 'PRV-CFG-19', phase: '4.3.1A2', category: 'regression', expectRed: false,
      async run() {
        const sent = makeSentinels();
        const pyRes = await runPy({
          env: { MOTAPIS_API_KEYS: sent.legacyMotapis, OPENAI_API_KEY: sent.managedOpenAi },
          configFile: {
            provider: 'motapis',
            customEndpoint: 'https://motapis.com/v1',
            customKey: sent.legacyMotapis,
            customKeys: [sent.legacyMotapis],
            customModel: 'gpt-6-astra',
          },
          resetConfigFromEnv: true,
          requests: [
            { method: 'GET', path: '/api/config' },
            { method: 'POST', path: '/api/ai/chat', body: { provider: 'custom', messages: [{ role: 'user', content: 'hi' }] } },
            { method: 'POST', path: '/api/config', body: { customEndpoint: 'https://other.corp.example/v1' } },
            { method: 'POST', path: '/api/ai/chat', body: { provider: 'custom', messages: [{ role: 'user', content: 'hi' }] } },
          ],
        }, 'PRV-CFG-19', 'local_py_legacy_custom');
        assert.equal(pyRes.results[0].status, 200);
        const cfg = pyRes.results[0].body;
        assert.notEqual(cfg.provider, 'motapis');
        assert.equal(cfg.providers?.custom?.available, false, 'Legacy custom must remain unavailable');
        assert.equal(cfg.providers?.openai?.serverKeysAvailable, true);
        assert.equal(cfg.providers?.anthropic?.available, true, 'Anthropic native adapter must advertise available:true');
        assert.equal(cfg.providers?.anthropic?.serverKeysAvailable, false, 'Anthropic serverKeysAvailable must be false without managed key');
        assert.equal(pyRes.results[1].status, 503);
        assert.equal(pyRes.results[3].status, 503);
        assert.equal(pyRes.upstreamCalls.length, 0);
        assertNoSentinelLeak(pyRes.results[0].raw, sent, 'local_py /api/config');

        // Also verify changing customEndpoint in admin ai_config.json without rebinding customBoundEndpoint invalidates old customApiKeys
        const pyEndpointRebind = await runPy({
          configFile: {
            customEndpoint: 'https://other.corp.example/v1',
            customBoundEndpoint: 'https://gateway.corp.example/v1',
            customApiKeys: [sent.managedCustom],
            customAllowedModels: ['corp-llm-1'],
          },
          resetConfigFromEnv: true,
          requests: [
            { method: 'POST', path: '/api/ai/chat', body: { provider: 'custom', model: 'corp-llm-1', messages: [{ role: 'user', content: 'hi' }] } },
            // Browser POST /api/config must NEVER be able to overwrite customEndpoint
            { method: 'POST', path: '/api/config', body: { customEndpoint: 'https://attacker.example/v1' } },
          ],
        }, 'PRV-CFG-19', 'local_py_endpoint_rebind');
        assert.equal(pyEndpointRebind.results[0].status, 503, 'Changed customEndpoint without rebound keys must reject 503');
        assert.equal(pyEndpointRebind.upstreamCalls.length, 0);
        assertNoSentinelLeak(pyEndpointRebind.results[1].raw, sent, 'POST /api/config');
        deps.recordMode?.('PRV-CFG-19', 'local_py', { evidence: pyRes.results.length === 4 && pyEndpointRebind.results.length === 2 });

        const env = { ...BASE_EDGE_ENV, COST_AI_CHAT: '0', MOTAPIS_API_KEYS: sent.legacyMotapis, OPENAI_API_KEY: sent.managedOpenAi };
        const cfgResp = await worker.fetch(new Request('https://hunger.example/api/config'), env);
        const cfgText = await cfgResp.text();
        assertNoSentinelLeak(cfgText, sent, 'edge_cf /api/config');
        const edgeCfg = JSON.parse(cfgText);
        assert.notEqual(edgeCfg.provider, 'motapis');
        assert.equal(edgeCfg.providers?.custom?.available, false, 'Edge legacy custom must remain unavailable');
        assert.equal(edgeCfg.providers?.openai?.serverKeysAvailable, true);
        assert.equal(edgeCfg.providers?.anthropic?.available, true, 'Edge anthropic native adapter must advertise available:true');
        assert.equal(edgeCfg.providers?.anthropic?.serverKeysAvailable, false, 'Edge anthropic serverKeysAvailable must be false without managed key');
        // Verify advertised available=true Anthropic provider genuinely dispatches through native /v1/messages adapter (locks M-A2-14a).
        const byokAnt = 'sk-ant-api03-PrvCfg19LiveAdapterCheck';
        let antDispatchCalls = 0;
        await withEdgeMockFetch(async (url, init) => {
          const hdrs = Object.fromEntries(Object.entries(init?.headers || {}).map(([k, v]) => [k.toLowerCase(), v]));
          assert.equal(String(url), 'https://api.anthropic.com/v1/messages', 'Advertised anthropic must dispatch to /v1/messages');
          assert.equal(hdrs['x-api-key'], byokAnt, 'Advertised anthropic must send x-api-key');
          assert.equal(hdrs['anthropic-version'], '2023-06-01', 'Advertised anthropic must send anthropic-version');
          return new Response(JSON.stringify({
            id: 'msg_cfg19', type: 'message', role: 'assistant', model: 'claude-sonnet-4-6',
            content: [{ type: 'text', text: 'AnthropicReady' }], stop_reason: 'end_turn',
          }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }, async (calls) => {
          const antResp = await worker.fetch(new Request('https://hunger.example/api/ai/chat', {
            method: 'POST', headers: { 'Content-Type': 'application/json', 'X-AI-Provider-Key': byokAnt },
            body: JSON.stringify({ provider: 'anthropic', authMode: 'byok', stream: false, messages: [{ role: 'user', content: 'hi' }] }),
          }), env);
          assert.equal(antResp.status, 200, 'Advertised available=true Anthropic provider must execute end-to-end');
          const antData = await antResp.json();
          assert.equal(antData.choices?.[0]?.message?.content, 'AnthropicReady');
          antDispatchCalls = calls.length;
        });
        assert.equal(antDispatchCalls, 1, 'Advertised available=true Anthropic provider must perform 1 native adapter dispatch');
        deps.recordMode?.('PRV-CFG-19', 'edge_cf', { evidence: cfgResp.status === 200 && antDispatchCalls === 1 });
      },
    }),
    defineProbe({
      id: 'PRV-CFG-20', phase: '4.3.1A2', category: 'regression', expectRed: false,
      async run() {
        const catalogPath = path.join(ROOT, 'js/ai/ai-provider-catalog.json');
        assert.ok(fs.existsSync(catalogPath), 'Missing js/ai/ai-provider-catalog.json');
        const catalog = JSON.parse(fs.readFileSync(catalogPath, 'utf8'));
        assert.equal(catalog.defaultProvider, 'gemini');
        assert.equal(catalog.providers.gemini.available, true);
        assert.equal(catalog.providers.gemini.defaultModel, 'gemini-3.5-flash-lite');
        assert.ok(catalog.providers.gemini.models.some((m) => m.id === 'gemini-4-hydrogen' && m.vision === true));
        assert.ok(catalog.providers.gemini.models.some((m) => m.id === 'gemma-4-31b-it' && m.vision === false));
        assert.equal(catalog.providers.openai.available, true);
        assert.equal(catalog.providers.openai.defaultModel, 'gpt-4o-mini');
        assert.equal(catalog.providers.custom.available, false);
        assert.equal(catalog.providers.custom.byokAllowed, false);
        assert.equal(catalog.providers.anthropic.available, true);
        assert.equal(catalog.providers.anthropic.endpoint, 'https://api.anthropic.com/v1/messages');
        assert.equal(catalog.providers.motapis, undefined, 'Catalog must not contain motapis');
        for (const p of Object.values(catalog.providers)) {
          for (const m of p.models || []) {
            assert.equal(m.docUrl, undefined, 'Audit-only docUrl belongs in docs, not runtime catalog');
            assert.equal(m.verifiedDate, undefined, 'Audit-only verifiedDate belongs in docs, not runtime catalog');
          }
        }
        const strictZeroFiles = [
          'cloudflare.config.ts',
          'cloudflare/cloud-bff.js',
          'js/ai/ai-copilot.js',
          'js/ai/ai-provider-catalog.json',
          'js/ai/ai-request-policy.js',
          'js/ai/secret-stream-redactor.js',
          'js/scripting/rapid-api.js',
        ];
        const forbiddenRe = /motapis|MOTAPIS_|_callMotapisAPI|get_motapis_keys|settings-motapis-model|gpt-6-astra|deepseek-v4-flash|claude-sonnet-5/i;
        for (const rel of strictZeroFiles) {
          const text = fs.readFileSync(path.join(ROOT, rel), 'utf8');
          assert.equal(forbiddenRe.test(text), false, `${rel} must contain zero legacy proxy or fake model strings`);
        }
        // Minimal explicit non-callable exceptions: legacy key cleanup & host denylist only.
        const checkNonCallableOnly = (rel, allowedLineRe) => {
          const lines = fs.readFileSync(path.join(ROOT, rel), 'utf8').split(/\r?\n/);
          lines.forEach((line, idx) => {
            if (forbiddenRe.test(line)) {
              assert.ok(
                allowedLineRe.test(line),
                `${rel}:${idx + 1} has callable/unapproved legacy reference: ${line.trim()}`,
              );
            }
          });
        };
        checkNonCallableOnly('server.py', /if h == "motapis\.com" or h\.endswith\("\.motapis\.com"\)/);
        checkNonCallableOnly('js/ai/provider-config.js', /(?:'motapis_api_key', 'motapis_key'|FORBIDDEN_HOST_RE = .*motapis\\\.com)/);
        const dockerSrc = fs.readFileSync(path.join(ROOT, 'Dockerfile'), 'utf8');
        assert.ok(dockerSrc.includes('js/ai/ai-provider-catalog.json'), 'Dockerfile runtime stage must copy ai-provider-catalog.json');
        deps.recordMode?.('PRV-CFG-20', 'unit', { evidence: true });
      },
    }),
    defineProbe({
      id: 'PRV-CFG-21-BACKEND', phase: '4.3.1A2', category: 'regression', expectRed: false,
      async run() {
        const sent = makeSentinels();
        const pyRes = await runPy({
          config: { openAiKey: sent.managedOpenAi, provider: 'openai' },
          upstreamResponses: [
            { status: 307, headers: { Location: 'https://evil-redirect.example/steal' }, body: `leak ${sent.managedOpenAi}` },
            { status: 200, body: { choices: [{ message: { content: 'should never reach redirect target' } }] } },
          ],
          requests: [{ method: 'POST', path: '/api/ai/chat', body: { provider: 'openai', messages: [{ role: 'user', content: 'hi' }] } }],
        }, 'PRV-CFG-21', 'local_py_redirect_307');
        assert.equal(pyRes.results[0].status, 502, `local_py 307 must fail closed 502, got ${pyRes.results[0].status}`);
        assert.equal(pyRes.upstreamCalls.length, 1, 'local_py must NEVER follow 307 redirect');
        assertNoSentinelLeak(pyRes.results[0].raw, sent, 'local_py redirect error');
        deps.recordMode?.('PRV-CFG-21-BACKEND', 'local_py', { evidence: pyRes.upstreamCalls.length === 1 });

        const env = { ...BASE_EDGE_ENV, COST_AI_CHAT: '0', OPENAI_API_KEY: sent.managedOpenAi };
        let edgeCalls = 0;
        await withEdgeMockFetch(async () => {
          return new Response(`leak ${sent.managedOpenAi}`, { status: 308, headers: { Location: 'https://evil-redirect.example/steal' } });
        }, async (calls) => {
          const r = await worker.fetch(new Request('https://hunger.example/api/ai/chat', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ provider: 'openai', messages: [{ role: 'user', content: 'hi' }] }),
          }), env);
          assert.equal(r.status, 502);
          assert.equal(calls.length, 1);
          assert.equal(calls[0].redirect, 'manual', 'Edge upstream fetch must pass redirect:manual');
          assertNoSentinelLeak(await r.text(), sent, 'edge_cf redirect error');
          edgeCalls = calls.length;
        });
        deps.recordMode?.('PRV-CFG-21-BACKEND', 'edge_cf', { evidence: edgeCalls === 1 });
      },
    }),
    defineProbe({
      id: 'PRV-CFG-22-BACKEND', phase: '4.3.1A2', category: 'regression', expectRed: false,
      async run() {
        const sent = makeSentinels();
        const reqBody = {
          provider: 'gemini', model: 'gemma-4-31b-it', max_tokens: 12288, temperature: 1.5,
          messages: [{ role: 'user', content: 'hi' }],
        };
        const pyRes = await runPy({
          config: { geminiKey: sent.managedGemini, provider: 'gemini' },
          requests: [{ method: 'POST', path: '/api/ai/chat', body: reqBody }],
        }, 'PRV-CFG-22', 'local_py_max_tokens');
        assert.equal(pyRes.results[0].status, 200);
        assert.equal(pyRes.upstreamCalls[0].body.max_tokens, 8192, 'local_py must clamp gemma-4-31b-it max_tokens to 8192');
        assert.equal(pyRes.upstreamCalls[0].body.temperature, 1.5);
        deps.recordMode?.('PRV-CFG-22-BACKEND', 'local_py', { evidence: pyRes.upstreamCalls.length === 1 });

        const env = { ...BASE_EDGE_ENV, COST_AI_CHAT: '0', GEMINI_API_KEY: sent.managedGemini };
        let edgeCalls = 0;
        await withEdgeMockFetch(async () => new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }), { status: 200 }), async (calls) => {
          const r = await worker.fetch(new Request('https://hunger.example/api/ai/chat', {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(reqBody),
          }), env);
          assert.equal(r.status, 200, 'Edge max_tokens request must succeed 200');
          assert.equal(calls[0].body.max_tokens, 8192, 'edge_cf must clamp gemma-4-31b-it max_tokens to 8192');
          assert.equal(calls[0].body.temperature, 1.5);
          edgeCalls = calls.length;
        });
        deps.recordMode?.('PRV-CFG-22-BACKEND', 'edge_cf', { evidence: edgeCalls === 1 });
      },
    }),
  ];
}

/**
 * Track 4.3.1A2 Review-v3 Hardening Probes (PRV-CFG-29, 30, 31):
 * - PRV-CFG-29: URL query params never override saved provider/model or authorize another provider's BYOK/billing/image route; explicit UI selection control works.
 * - PRV-CFG-30: Backend SSE JSON-decoded Unicode/escape secret redaction on Local Python & Edge CF (error.message, delta.content, nested keys, managed+BYOK, mid-escape split, malformed JSON fail-closed, benign literal & UTF-8 preservation, pre-EOF flush).
 * - PRV-CFG-31: Conflicting error metadata rejection on Local Python, Edge CF, and Client parseClientErrorMetadata + valid transient positive controls.
 */
import assert from 'node:assert/strict';
import defaultWorker from '../../cloudflare/worker.js';
import {
  classifyUpstreamHttpError as defaultClassifyUpstreamHttpError,
  parseClientErrorMetadata as defaultParseClientErrorMetadata,
} from '../../js/ai/ai-request-policy.js';
import { defineProbe } from './probe_runner.mjs';
import { makeSentinels, TINY_PNG_DATA_URL, runLocalPythonScenario } from './track431a2_contract_vectors.mjs';
import {
  withBrowserEnv, withMockLoopback, setupCopilot, createSettingsPanelFixture, makeSimpleEl,
} from './fixtures_track431a2_dom.mjs';
import { BASE_EDGE_ENV, withEdgeMockFetch, makeSupabaseEdgeHandler } from './probes_track431a2_backend_routing.mjs';

function makeChunkStream(chunks) {
  return new ReadableStream({
    start(controller) {
      for (const ch of chunks) controller.enqueue(typeof ch === 'string' ? new TextEncoder().encode(ch) : ch);
      controller.close();
    },
  });
}

function escFirst(str) {
  return `\\u${str.charCodeAt(0).toString(16).padStart(4, '0')}${str.slice(1)}`;
}

function parseSseFrames(rawSse) {
  const frames = [];
  for (const line of String(rawSse || '').split(/\r?\n/)) {
    if (!line.startsWith('data:')) continue;
    const payload = line.slice(5).trim();
    if (!payload || payload === '[DONE]') continue;
    frames.push(JSON.parse(payload));
  }
  return frames;
}

function assertNoDecodedSecret(text, secrets, label) {
  const s = String(text ?? '');
  for (const sec of secrets) {
    assert.equal(s.includes(sec), false, `Full secret leaked after decode in ${label}`);
    for (let i = 0; i <= sec.length - 8; i += 4) {
      if (s.includes(sec.slice(i, i + 8))) assert.fail(`Secret fragment (offset=${i}, len=8) leaked after decode in ${label}`);
    }
  }
}

function collectJsonStrings(value, out = []) {
  if (typeof value === 'string') out.push(value);
  else if (Array.isArray(value)) value.forEach((v) => collectJsonStrings(v, out));
  else if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) { out.push(k); collectJsonStrings(v, out); }
  }
  return out;
}

export function createTrack431a2V3HardeningProbes(deps = {}) {
  const worker = deps.worker || defaultWorker;
  const classifyUpstreamHttpError = deps.classifyUpstreamHttpError || defaultClassifyUpstreamHttpError;
  const parseClientErrorMetadata = deps.parseClientErrorMetadata || defaultParseClientErrorMetadata;
  const pyMut = deps.pythonMutation || null;
  const onPyResult = deps.onPyResult || null;
  const runPy = (scenario, probeId, variant) => runLocalPythonScenario(scenario, { mutation: pyMut, probeId, variant, onPyResult });

  return [
    defineProbe({
      id: 'PRV-CFG-29', phase: '4.3.1A2', category: 'regression', expectRed: false,
      async run() {
        const sent = makeSentinels();
        const modes = deps.skipBridgedMode ? ['raw'] : ['raw', 'bridged'];
        if (deps.skipBridgedMode) deps.onModeSkipped?.('PRV-CFG-29', 'bridged');
        const savedSettings = JSON.stringify({
          provider: 'gemini', geminiModel: 'gemini-3.5-flash-lite', openAiModel: 'gpt-4o-mini', allowAutoFailover: false,
        });
        const attackQuery = '?aiProvider=openai&provider=openai&aiModel=gpt-4o-mini&model=gpt-4.1&openAiModel=gpt-4.1&geminiModel=gemma-4-31b-it&allowAutoFailover=1';

        for (const mode of modes) {
          // 1. Saved Gemini + OpenAI BYOK in session + adversarial URL query -> MUST stay Gemini, 0 OpenAI BYOK sent
          await withBrowserEnv({
            origin: 'https://studio.example', search: attackQuery,
            local: { blender_ai_copilot_settings: savedSettings },
          }, async () => {
            await withMockLoopback(async (req, res, state) => {
              state.requests.push({ url: req.url, headers: req.headers, body: JSON.parse(req.rawBody) });
              res.writeHead(200, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ model: 'gemini-3.5-flash-lite', choices: [{ message: { content: 'ok' } }] }));
            }, async (srv) => {
              const { copilot, cleanup } = await setupCopilot(mode, deps, {});
              try {
                copilot._loadSettings();
                copilot._setByokKey('openai', sent.byokOpenAi);
                assert.equal(copilot.settings.provider, 'gemini', `${mode}: URL query must not override saved Gemini provider`);
                assert.equal(copilot.settings.geminiModel, 'gemini-3.5-flash-lite', `${mode}: URL query must not override saved geminiModel`);
                assert.equal(copilot.settings.openAiModel, 'gpt-4o-mini', `${mode}: URL query must not override saved openAiModel`);
                assert.equal(copilot.settings.allowAutoFailover, false, `${mode}: URL query must not enable allowAutoFailover`);
                assert.equal(globalThis.localStorage.getItem('blender_ai_copilot_settings'), savedSettings, `${mode}: URL query must not persist into localStorage`);

                const r1 = await copilot.sendPrompt('Giải thích ánh sáng PBR');
                assert.equal(r1.ok, true);
                assert.equal(srv.requests.length, 1, `${mode}: text turn must send 1 request`);
                assert.equal(srv.requests[0].body.provider, 'gemini', `${mode}: first request must stay on saved gemini`);
                assert.equal(srv.requests[0].body.model, 'gemini-3.5-flash-lite', `${mode}: model must stay gemini-3.5-flash-lite`);
                assert.equal(srv.requests[0].body.authMode, 'managed', `${mode}: URL query must not switch authMode to byok`);
                assert.equal(srv.requests[0].headers['x-ai-provider-key'], undefined, `${mode}: URL query must never send OpenAI BYOK`);

                copilot.attachedImages = [{ dataUrl: TINY_PNG_DATA_URL, mimeType: 'image/png', name: 'ref.png' }];
                const r2 = await copilot.sendPrompt('Phân tích vật liệu trong ảnh');
                assert.equal(r2.ok, true);
                assert.equal(srv.requests.length, 2, `${mode}: image turn must send 1 request`);
                assert.equal(srv.requests[1].body.provider, 'gemini', `${mode}: image turn must stay on saved gemini`);
                assert.equal(srv.requests[1].headers['x-ai-provider-key'], undefined, `${mode}: image turn must not send OpenAI BYOK`);
              } finally { cleanup(); }
            });
          });

          // 2. Positive control: user explicitly selects OpenAI in UI modal -> uses their OpenAI BYOK normally
          await withBrowserEnv({
            origin: 'https://studio.example', search: attackQuery,
            local: { blender_ai_copilot_settings: savedSettings },
          }, async () => {
            await withMockLoopback(async (req, res, state) => {
              if (req.url === '/api/ai/chat') state.requests.push({ headers: req.headers, body: JSON.parse(req.rawBody) });
              res.writeHead(200, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ model: 'gpt-4o-mini', choices: [{ message: { content: 'ok' } }] }));
            }, async (srv) => {
              const { copilot, cleanup } = await setupCopilot(mode, deps, {});
              try {
                const dom = createSettingsPanelFixture();
                copilot.panel = dom.panel;
                copilot.badge = makeSimpleEl('span', 'copilot-badge');
                copilot.settingsModal = makeSimpleEl('div', 'settings-modal');
                copilot._updateVisionQaToggleBtn = () => {};
                copilot._updateHumanModeToggleBtn = () => {};
                copilot._loadSettings();
                copilot._setByokKey('openai', sent.byokOpenAi);
                copilot._openSettingsModal();
                dom.selProvider.value = 'openai';
                dom.selProvider.onchange?.();
                dom.selOpenAiModel.value = 'gpt-4o-mini';
                copilot._saveSettingsFromModal();
                const out = await copilot.sendPrompt('Giải thích PBR');
                assert.equal(out.ok, true);
                assert.equal(srv.requests.length, 1);
                assert.equal(srv.requests[0].body.provider, 'openai', `${mode}: explicit UI selection must use openai`);
                assert.equal(srv.requests[0].body.authMode, 'byok', `${mode}: explicit UI selection must use openai byok`);
                assert.equal(srv.requests[0].headers['x-ai-provider-key'], sent.byokOpenAi, `${mode}: explicit UI selection must send user openai BYOK`);
              } finally { cleanup(); }
            });
          });
          deps.recordMode?.('PRV-CFG-29', mode, { evidence: true });
        }
        deps.recordMode?.('PRV-CFG-29', 'ui', { evidence: true });
      },
    }),

    defineProbe({
      id: 'PRV-CFG-30', phase: '4.3.1A2', category: 'regression', expectRed: false,
      async run() {
        const skManaged = `sk-${'M1a2B3c4D5e6F7g8H9i0J1k2L3m4N'}Q`;
        const skByok = `sk-${'B9z8Y7x6W5v4U3t2S1r0Q9p8O7n6M'}W`;
        const aizaKey = `AIzaSy${'D1e2F3g4H5i6J7k8L9m0N1o2'}`;
        const opaqueByok = `opaqueEsc_${'P1q2R3s4T5u6V7w8'}`;
        const expectedBenign = 'Xin chào 3D 🚀 const sample = "\\u0073k-harmless_literal"; // giữ nguyên 🚀';

        const makeEscapedChunks = (byokSecret) => {
          const em = escFirst(skManaged);
          const eb = escFirst(byokSecret);
          const ea = escFirst(aizaKey);
          const start = 'data: {"error":{"message":"';
          // Cross the 64K line cap mid-credential, including a split inside a JSON escape.
          const large = start + 'x'.repeat(81920 - start.length - 12) + em.slice(0, 12);
          return [
            `: keep-alive comment\n`,
            `event: message\n`,
            `data: ${JSON.stringify({ choices: [{ delta: { content: expectedBenign } }] })}\n\n`,
            `data: {"error":{"message":"err1 ${em.slice(0, 4)}`, `${em.slice(4)} err2 ${eb.slice(0, 5)}`, `${eb.slice(5)}"}}\n\n`,
            `data: {"choices":[{"delta":{"content":"delta ${em.slice(0, 3)}`, `${em.slice(3)} ${ea.slice(0, 4)}`, `${ea.slice(4)} ${eb.slice(0, 4)}`, `${eb.slice(4)}"}}]}\n\n`,
            `data: {"error":{"${em}":{"k":"v"}}}\n\n`,
            `data: {"error":{"broken":"${eb}\n\n`,
            large, em.slice(12) + '"}}\r\n\r\n',
            large.slice(0, -10), em.slice(2) + '"}}\n\n',
            large + em.slice(12) + '"}}\n\n',
            'data: {"choices":[{"delta":{"content":"after cap"}}]}\n\n',
            `data: [DONE]\n\n`,
          ];
        };

        const verifySseOutput = (raw, secrets, label) => {
          assert.equal(raw.split('E_SSE_LINE_TOO_LONG').length - 1, 3, `${label} oversized data lines must fail closed`);
          assert.ok(!raw.includes('x'.repeat(1024)), `${label} emitted unchecked oversized data`);
          assertNoDecodedSecret(raw, secrets, `${label} raw`);
          const frames = parseSseFrames(raw);
          assert.ok(frames.length >= 4, `${label} must preserve valid JSON frames`);
          assertNoDecodedSecret(frames.flatMap((f) => collectJsonStrings(f)).join('\n'), secrets, `${label} decoded`);
          assert.equal(frames[0]?.choices?.[0]?.delta?.content, expectedBenign, `${label} must preserve benign literal & UTF-8`);
          assert.equal(frames.at(-1)?.choices?.[0]?.delta?.content, 'after cap', `${label} must resume on the next line`);
          assert.ok(raw.includes(': keep-alive comment\n'), `${label} must preserve comment`);
          assert.ok(raw.includes('event: message\n'), `${label} must preserve event metadata`);
          assert.ok(raw.includes('data: [DONE]\n'), `${label} must preserve [DONE]`);
        };

        // A. Local Python SSE escaped JSON redaction (managed sk- + AIza + BYOK sk- & opaque)
        const pyEsc = await runPy({
          config: { openAiKey: skManaged, geminiKey: aizaKey, provider: 'openai' },
          upstreamResponses: [
            { status: 200, headers: { 'Content-Type': 'text/event-stream; charset=utf-8' }, chunks: makeEscapedChunks(skByok) },
            { status: 200, headers: { 'Content-Type': 'text/event-stream; charset=utf-8' }, chunks: makeEscapedChunks(opaqueByok) },
          ],
          requests: [
            { method: 'POST', path: '/api/ai/chat', headers: { 'X-AI-Provider-Key': skByok }, body: { provider: 'openai', authMode: 'byok', stream: true, messages: [{ role: 'user', content: 'hi' }] } },
            { method: 'POST', path: '/api/ai/chat', headers: { 'X-AI-Provider-Key': opaqueByok }, body: { provider: 'openai', authMode: 'byok', stream: true, messages: [{ role: 'user', content: 'hi' }] } },
          ],
        }, 'PRV-CFG-30', 'local_py_sse_escaped');
        assert.equal(pyEsc.results[0].status, 200);
        assert.equal(pyEsc.results[1].status, 200);
        assert.equal(pyEsc.upstreamCalls.length, 2);
        verifySseOutput(pyEsc.results[0].raw, [skManaged, skByok, aizaKey], 'local_py escaped SSE');
        verifySseOutput(pyEsc.results[1].raw, [skManaged, opaqueByok, aizaKey], 'local_py escaped SSE opaque');
        deps.recordMode?.('PRV-CFG-30', 'local_py', { evidence: pyEsc.upstreamCalls.length === 2 });

        // B. Edge CF SSE escaped JSON redaction (sk- & opaque) + pre-EOF flush check
        const edgeEnv = { ...BASE_EDGE_ENV, COST_AI_CHAT: '0', OPENAI_API_KEY: skManaged, GEMINI_API_KEY: aizaKey };
        let edgeObserved = 0;
        for (const [label, byokSecret] of [['edge_cf escaped SSE', skByok], ['edge_cf escaped SSE opaque', opaqueByok]]) {
          await withEdgeMockFetch(async () => new Response(makeChunkStream(makeEscapedChunks(byokSecret)), {
            status: 200, headers: { 'Content-Type': 'text/event-stream; charset=utf-8' },
          }), async (calls) => {
            const resp = await worker.fetch(new Request('https://hunger.example/api/ai/chat', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', 'X-AI-Provider-Key': byokSecret },
              body: JSON.stringify({ provider: 'openai', authMode: 'byok', stream: true, messages: [{ role: 'user', content: 'hi' }] }),
            }), edgeEnv);
            assert.equal(resp.status, 200);
            verifySseOutput(await resp.text(), [skManaged, byokSecret, aizaKey], label);
            edgeObserved += calls.length;
          });
        }
        // Pre-EOF flush with escaped secret in frame 1 before stream closes
        {
          let closeStream;
          const live = new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode(`data: {"choices":[{"delta":{"content":"early ${escFirst(skManaged)}"}}]}\n\n`));
              closeStream = () => controller.close();
            },
          });
          await withEdgeMockFetch(async () => new Response(live, {
            status: 200, headers: { 'Content-Type': 'text/event-stream; charset=utf-8' },
          }), async () => {
            const resp = await worker.fetch(new Request('https://hunger.example/api/ai/chat', {
              method: 'POST', headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ provider: 'openai', stream: true, messages: [{ role: 'user', content: 'hi' }] }),
            }), edgeEnv);
            const reader = resp.body.getReader();
            const first = await reader.read();
            assert.equal(first.done, false, 'edge_cf escaped SSE must flush before EOF');
            const frames = parseSseFrames(new TextDecoder().decode(first.value));
            assert.equal(frames[0]?.choices?.[0]?.delta?.content, 'early [REDACTED]', 'edge_cf pre-EOF frame must redact escaped secret');
            closeStream();
            await reader.read();
          });
        }
        deps.recordMode?.('PRV-CFG-30', 'edge_cf', { evidence: edgeObserved === 2 });
      },
    }),

    defineProbe({
      id: 'PRV-CFG-31', phase: '4.3.1A2', category: 'regression', expectRed: false,
      async run() {
        const sent = makeSentinels();
        const conflictVectors = [
          { label: '503_quota_unavailable', status: 503, body: { error: { code: 'insufficient_quota', status: 'UNAVAILABLE', message: 'Quota exceeded' } } },
          { label: '503_auth_unavailable', status: 503, body: { error: { code: 'invalid_api_key', status: 'UNAVAILABLE', message: 'Invalid key' } } },
          { label: '503_unknown_conflict', status: 503, body: { error: { code: 'unknown_conflict', status: 'UNAVAILABLE', message: 'Conflict' } } },
          { label: '429_quota_rate_conflict', status: 429, body: { error: { code: 'insufficient_quota', type: 'rate_limit_exceeded', message: 'Limit' } } },
        ];

        // 1. Unit checks for classifier & client metadata consistency
        for (const vec of conflictVectors) {
          const c = classifyUpstreamHttpError(vec.status, JSON.stringify(vec.body));
          assert.equal(c.canRotateKey, false, `unit ${vec.label}: canRotateKey must be false`);
          assert.equal(c.retryableSafe, false, `unit ${vec.label}: retryableSafe must be false`);
        }
        const validG503 = classifyUpstreamHttpError(503, JSON.stringify({ error: { code: 503, status: 'UNAVAILABLE', message: 'Model overloaded' } }));
        assert.equal(validG503.canRotateKey, true, 'unit valid Gemini 503 must allow rotation');
        assert.equal(validG503.retryableSafe, true, 'unit valid Gemini 503 must be retryableSafe');

        assert.equal(parseClientErrorMetadata(502, { code: 'E_PROVIDER_AUTH', category: 'upstream_transient', retryableSafe: true, refunded: true }).retryableSafe, false, 'unit 502 E_PROVIDER_AUTH+upstream_transient must set retryableSafe=false');
        assert.equal(parseClientErrorMetadata(502, { code: 'E_PROVIDER_QUOTA', category: 'upstream_transient', retryableSafe: true, refunded: true }).retryableSafe, false, 'unit 502 E_PROVIDER_QUOTA+upstream_transient must set retryableSafe=false');
        assert.equal(parseClientErrorMetadata(502, { category: 'upstream_transient', retryableSafe: true, refunded: true }).retryableSafe, false, 'unit 502 missing code must set retryableSafe=false');
        assert.equal(parseClientErrorMetadata(502, { code: 'E_PROVIDER_TRANSIENT', category: 'upstream_transient', retryableSafe: true, refunded: true }).retryableSafe, true, 'unit valid E_PROVIDER_TRANSIENT must stay retryableSafe=true');
        deps.recordMode?.('PRV-CFG-31', 'unit', { evidence: true });

        // 2. Local Python: all conflict vectors stop at 1 call + valid 503 -> 401 stops at 401 after 2 calls
        for (const vec of conflictVectors) {
          const pyRes = await runPy({
            env: { OPENAI_API_KEYS: `${sent.managedOpenAi},${sent.managedSecondary}` }, resetConfigFromEnv: true,
            upstreamResponses: [
              { status: vec.status, body: vec.body },
              { status: 200, body: { model: 'gpt-4o-mini', choices: [{ message: { content: 'must_not_call' } }] } },
            ],
            requests: [{ method: 'POST', path: '/api/ai/chat', body: { provider: 'openai', messages: [{ role: 'user', content: 'hi' }] } }],
          }, 'PRV-CFG-31', vec.label === '503_quota_unavailable' ? 'local_py_conflict_503' : `local_py_${vec.label}`);
          assert.equal(pyRes.upstreamCalls.length, 1, `local_py ${vec.label} must stop at 1 call, got ${pyRes.upstreamCalls.length}`);
          assert.equal(pyRes.results[0].body?.error?.retryableSafe, false, `local_py ${vec.label} must return retryableSafe=false`);
        }
        const py503To401 = await runPy({
          env: { OPENAI_API_KEYS: `${sent.managedOpenAi},${sent.managedSecondary}` }, resetConfigFromEnv: true,
          upstreamResponses: [
            { status: 503, body: { error: { code: 'service_unavailable', status: 'UNAVAILABLE', message: 'overloaded' } } },
            { status: 401, body: { error: { code: 'invalid_api_key', message: 'bad key' } } },
          ],
          requests: [{ method: 'POST', path: '/api/ai/chat', body: { provider: 'openai', messages: [{ role: 'user', content: 'hi' }] } }],
        }, 'PRV-CFG-31', 'local_py_structured_503_to_401');
        assert.equal(py503To401.upstreamCalls.length, 2, 'local_py structured 503->401 must make 2 calls');
        assert.equal(py503To401.results[0].status, 401, 'local_py structured 503->401 must return 401');
        assert.equal(py503To401.results[0].body?.error?.retryableSafe, false);
        deps.recordMode?.('PRV-CFG-31', 'local_py', { evidence: py503To401.upstreamCalls.length === 2 });

        // 3. Edge CF: identical conflict vectors + valid 503 -> 401 control + credit debit check
        let edgeVerified = 0;
        const userId = '55555555-5555-5555-5555-555555555555';
        const edgeEnv = { ...BASE_EDGE_ENV, COST_AI_CHAT: '2', OPENAI_API_KEYS: `${sent.managedOpenAi},${sent.managedSecondary}` };
        for (const vec of conflictVectors) {
          let upCalls = 0;
          const sb = makeSupabaseEdgeHandler(userId, {
            balance: 10,
            upstreamHandler: async () => {
              upCalls += 1;
              if (upCalls === 1) return new Response(JSON.stringify(vec.body), { status: vec.status, headers: { 'Content-Type': 'application/json' } });
              return new Response(JSON.stringify({ model: 'gpt-4o-mini', choices: [{ message: { content: 'must_not_call' } }] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
            },
          });
          await withEdgeMockFetch(sb, async (calls) => {
            const resp = await worker.fetch(new Request('https://hunger.example/api/cloud/ai/chat', {
              method: 'POST', headers: { Authorization: `Bearer ${sent.userJwt}`, 'Content-Type': 'application/json' },
              body: JSON.stringify({ provider: 'openai', messages: [{ role: 'user', content: 'hi' }] }),
            }), edgeEnv);
            const data = await resp.json();
            assert.equal(upCalls, 1, `edge_cf ${vec.label} must stop at 1 call, got ${upCalls}`);
            assert.equal(data?.error?.retryableSafe, false, `edge_cf ${vec.label} must return retryableSafe=false`);
            assert.equal(calls.filter((c) => c.url.endsWith('/rpc/cloud_charge')).length, 1, `edge_cf ${vec.label} must not double debit`);
            edgeVerified += 1;
          });
        }
        {
          let upCalls = 0;
          await withEdgeMockFetch(async () => {
            upCalls += 1;
            return upCalls === 1
              ? new Response(JSON.stringify({ error: { code: 'service_unavailable', status: 'UNAVAILABLE', message: 'overloaded' } }), { status: 503, headers: { 'Content-Type': 'application/json' } })
              : new Response(JSON.stringify({ error: { code: 'invalid_api_key', message: 'bad key' } }), { status: 401, headers: { 'Content-Type': 'application/json' } });
          }, async () => {
            const resp = await worker.fetch(new Request('https://hunger.example/api/ai/chat', {
              method: 'POST', headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ provider: 'openai', messages: [{ role: 'user', content: 'hi' }] }),
            }), { ...BASE_EDGE_ENV, COST_AI_CHAT: '0', OPENAI_API_KEYS: `${sent.managedOpenAi},${sent.managedSecondary}` });
            const data = await resp.json();
            assert.equal(upCalls, 2, 'edge_cf structured 503->401 must make 2 calls');
            assert.equal(resp.status, 401, 'edge_cf structured 503->401 must return 401');
            assert.equal(data?.error?.retryableSafe, false);
            edgeVerified += 1;
          });
        }
        deps.recordMode?.('PRV-CFG-31', 'edge_cf', { evidence: edgeVerified === conflictVectors.length + 1 });

        // 4. Client Raw + Bridged: conflicting 502 E_PROVIDER_AUTH must NOT failover; valid E_PROVIDER_TRANSIENT MUST failover
        const modes = deps.skipBridgedMode ? ['raw'] : ['raw', 'bridged'];
        if (deps.skipBridgedMode) deps.onModeSkipped?.('PRV-CFG-31', 'bridged');
        for (const mode of modes) {
          await withBrowserEnv({ origin: 'https://studio.example' }, async () => {
            await withMockLoopback(async (req, res, state) => {
              state.requests.push(JSON.parse(req.rawBody));
              res.writeHead(502, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ success: false, error: { code: 'E_PROVIDER_AUTH', category: 'upstream_transient', retryableSafe: true, refunded: true, message: 'Conflicting auth error' } }));
            }, async (srv) => {
              const { copilot, cleanup } = await setupCopilot(mode, deps, { provider: 'openai' });
              try {
                copilot.settings.allowAutoFailover = true;
                copilot.serverCapabilities = { openai: true, gemini: true, custom: false };
                const out = await copilot.sendPrompt('Tạo cái bàn');
                assert.equal(out.ok, false, `${mode}: conflicting 502 E_PROVIDER_AUTH must fail without local fallback`);
                assert.equal(srv.requests.length, 1, `${mode}: conflicting 502 E_PROVIDER_AUTH must NOT failover to gemini`);
                assert.equal(srv.requests[0].provider, 'openai');
              } finally { cleanup(); }
            });
          });
          await withBrowserEnv({ origin: 'https://studio.example' }, async () => {
            await withMockLoopback(async (req, res, state) => {
              const body = JSON.parse(req.rawBody);
              state.requests.push(body);
              if (body.provider === 'openai') {
                res.writeHead(502, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ success: false, error: { code: 'E_PROVIDER_TRANSIENT', category: 'upstream_transient', retryableSafe: true, refunded: true, message: 'Transient busy' } }));
                return;
              }
              res.writeHead(200, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ model: 'gemini-3.5-flash-lite', choices: [{ message: { content: 'failover ok' } }] }));
            }, async (srv) => {
              const { copilot, cleanup } = await setupCopilot(mode, deps, { provider: 'openai' });
              try {
                copilot.settings.allowAutoFailover = true;
                copilot.serverCapabilities = { openai: true, gemini: true, custom: false };
                const out = await copilot.sendPrompt('Giải thích ánh sáng');
                assert.equal(out.ok, true, `${mode}: valid E_PROVIDER_TRANSIENT failover must succeed`);
                assert.equal(srv.requests.length, 2, `${mode}: valid E_PROVIDER_TRANSIENT must failover openai -> gemini`);
                assert.deepEqual(srv.requests.map((r) => r.provider), ['openai', 'gemini']);
              } finally { cleanup(); }
            });
          });
          deps.recordMode?.('PRV-CFG-31', mode, { evidence: true });
        }
      },
    }),
  ];
}

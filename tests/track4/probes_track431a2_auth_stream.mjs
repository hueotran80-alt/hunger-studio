/**
 * Track 4.3.1A2 Hardening Probes — Auth, Trusted Origin, BYOK Revocation & Stream Redaction:
 * - PRV-CFG-23: Strict trusted destination allowlist, BYOK permanent revocation ref,
 *   same-ID re-login & query safety, and post-await account-switch / refresh race (Raw + Bridged).
 * - PRV-CFG-24: Backend HTTP 200 JSON error & SSE chunk-split secret redaction with
 *   UTF-8/code/image preservation and zero post-stream retry (Local Python + Edge CF).
 */
import assert from 'node:assert/strict';
import defaultWorker from '../../cloudflare/worker.js';
import { CloudClient as DefaultCloudClient } from '../../js/cloud/cloud-client.js';
import { defineProbe } from './probe_runner.mjs';
import {
  makeSentinels,
  assertNoSentinelLeak,
  TINY_PNG_DATA_URL,
  runLocalPythonScenario,
} from './track431a2_contract_vectors.mjs';
import {
  makeMemoryStorage,
  withBrowserEnv,
  setupCopilot,
  createSettingsPanelFixture,
  makeSimpleEl,
} from './fixtures_track431a2_dom.mjs';
import { BASE_EDGE_ENV, withEdgeMockFetch } from './probes_track431a2_backend_routing.mjs';

function makeStreamFromChunks(chunks) {
  return new ReadableStream({
    start(controller) {
      for (const ch of chunks) {
        controller.enqueue(typeof ch === 'string' ? new TextEncoder().encode(ch) : ch);
      }
      controller.close();
    },
  });
}

export function createTrack431a2AuthStreamProbes(deps = {}) {
  const worker = deps.worker || defaultWorker;
  const CloudClientClass = deps.CloudClient || DefaultCloudClient;
  const pyMut = deps.pythonMutation || null;
  const onPyResult = deps.onPyResult || null;
  const runPy = (scenario, probeId, variant) => runLocalPythonScenario(scenario, { mutation: pyMut, probeId, variant, onPyResult });

  return [
    defineProbe({
      id: 'PRV-CFG-23', phase: '4.3.1A2', category: 'regression', expectRed: false,
      async run() {
        const sent = makeSentinels();
        const modes = deps.skipBridgedMode ? ['raw'] : ['raw', 'bridged'];
        if (deps.skipBridgedMode) deps.onModeSkipped?.('PRV-CFG-23', 'bridged');
        for (const mode of modes) {
          // 1. Strict trusted destination: HTTPS other.invalid, wrong port, untrusted __WBS_API_BASE__ -> 0 fetches
          for (const badOrigin of ['https://other.invalid', 'https://studio.example:8443']) {
            const cloudBad = new CloudClientClass({ origin: badOrigin, storage: makeMemoryStorage() });
            cloudBad._session = { accessToken: sent.userJwt, user: { id: 'u1' } };
            let fetchCount = 0;
            const prevFetch = globalThis.fetch;
            globalThis.fetch = async () => { fetchCount += 1; return new Response('{}', { status: 200 }); };
            try {
              await withBrowserEnv({ origin: 'https://studio.example', cloudClient: cloudBad }, async () => {
                const { copilot, cleanup } = await setupCopilot(mode, deps, { provider: 'openai' });
                try {
                  copilot._setByokKey('openai', sent.byokOpenAi);
                  const out = await copilot.sendPrompt('Chào bạn');
                  assert.equal(out.ok, false, `${mode}: untrusted origin ${badOrigin} must be blocked`);
                  assert.equal(fetchCount, 0, `${mode}: untrusted origin ${badOrigin} must make 0 fetches`);
                } finally { cleanup(); }
              });
            } finally { globalThis.fetch = prevFetch; }
          }
          // Untrusted __WBS_API_BASE__ HTTPS must not be trusted just because it is HTTPS
          {
            let fetchCount = 0;
            const prevFetch = globalThis.fetch;
            globalThis.fetch = async () => { fetchCount += 1; return new Response('{}', { status: 200 }); };
            try {
              await withBrowserEnv({ origin: 'https://studio.example', apiBase: 'https://evil.invalid' }, async () => {
                const cloudFromBase = new CloudClientClass({ storage: makeMemoryStorage() });
                cloudFromBase._session = { accessToken: sent.userJwt, user: { id: 'u1' } };
                globalThis.window.cloudClient = cloudFromBase;
                globalThis.window.app = { cloud: cloudFromBase };
                const { copilot, cleanup } = await setupCopilot(mode, deps, { provider: 'openai' });
                try {
                  copilot._setByokKey('openai', sent.byokOpenAi);
                  const out = await copilot.sendPrompt('Chào bạn');
                  assert.equal(out.ok, false, `${mode}: untrusted __WBS_API_BASE__ HTTPS must be blocked`);
                  assert.equal(fetchCount, 0, `${mode}: untrusted __WBS_API_BASE__ must make 0 fetches`);
                } finally { cleanup(); }
              });
            } finally { globalThis.fetch = prevFetch; }
          }
          // Legitimate explicitly configured trustedOrigins allows HTTPS origin independently of __WBS_API_BASE__
          {
            const cloudTrusted = new CloudClientClass({ origin: 'https://api.studio.example', storage: makeMemoryStorage() });
            cloudTrusted._session = { accessToken: sent.userJwt, user: { id: 'u1' } };
            let fetchedUrl = '';
            const prevFetch = globalThis.fetch;
            globalThis.fetch = async (u) => {
              fetchedUrl = String(u);
              return new Response(JSON.stringify({ model: 'gpt-4o-mini', choices: [{ message: { content: 'ok' } }] }), {
                status: 200, headers: { 'Content-Type': 'application/json' },
              });
            };
            try {
              await withBrowserEnv({
                origin: 'https://studio.example',
                cloudClient: cloudTrusted,
                trustedOrigins: ['https://api.studio.example'],
              }, async () => {
                const { copilot, cleanup } = await setupCopilot(mode, deps, { provider: 'openai' });
                try {
                  const out = await copilot.sendPrompt('Chào bạn');
                  assert.equal(out.ok, true, `${mode}: explicitly trusted origin must succeed`);
                  assert.equal(fetchedUrl, 'https://api.studio.example/api/cloud/ai/chat');
                } finally { cleanup(); }
              });
            } finally { globalThis.fetch = prevFetch; }
          }

          // 2. BYOK revocation ref: clear+replace or direct overwrite makes OLD ref permanently null
          await withBrowserEnv({ origin: 'https://studio.example' }, async () => {
            const { copilot, cleanup } = await setupCopilot(mode, deps, { provider: 'openai' });
            try {
              copilot._setByokKey('openai', sent.byokOpenAi);
              const plan1 = copilot._createTurnExecutionPlan([], 'openai');
              assert.ok(plan1.credentialRef && plan1.credentialRef.readKey(), `${mode}: initial ref must read key`);
              copilot._setByokKey('openai', '');
              copilot._setByokKey('openai', sent.byokSecondary);
              assert.equal(plan1.credentialRef.readKey(), null, `${mode}: old ref must return null permanently after clear+replace`);
              const plan2 = copilot._createTurnExecutionPlan([], 'openai');
              copilot._setByokKey('openai', sent.byokOpenAi);
              assert.equal(plan2.credentialRef.readKey(), null, `${mode}: old ref must return null permanently after direct overwrite`);
              assert.equal(JSON.stringify(plan1.credentialRef), '"[RevocableCredentialRef]"', 'ref must never serialize key');
            } finally { cleanup(); }
          });

          // 3. Re-login same ID after logout must not restore old BYOK; query params must not grant key or trigger fetch
          {
            const storage = makeMemoryStorage();
            const cloud = new CloudClientClass({ origin: 'https://studio.example', storage });
            cloud._session = { accessToken: sent.userJwt, user: { id: 'u_same' } };
            await withBrowserEnv({ origin: 'https://studio.example', search: '?aiProvider=openai&aiModel=gpt-4.1', cloudClient: cloud }, async () => {
              let bootFetch = 0;
              const prevFetch = globalThis.fetch;
              globalThis.fetch = async (u) => {
                if (String(u).includes('/ai/chat')) bootFetch += 1;
                return new Response('{}', { status: 200 });
              };
              try {
                const { copilot, cleanup } = await setupCopilot(mode, deps, { provider: 'openai' });
                try {
                  assert.equal(bootFetch, 0, `${mode}: query params must trigger 0 AI chat fetches`);
                  assert.equal(copilot.settings.allowAutoFailover, false, `${mode}: query params must not enable failover`);
                  const dom = createSettingsPanelFixture();
                  copilot.panel = dom.panel;
                  copilot.settingsModal = makeSimpleEl('div', 'settings-modal');
                  copilot._setByokKey('openai', sent.byokOpenAi);
                  copilot._openSettingsModal();
                  cloud.logout();
                  copilot.invalidateByokSession();
                  // Even if a stale sessionStorage entry somehow persisted for u_same, fresh login via _saveSession must wipe it
                  globalThis.sessionStorage.setItem(
                    `wbs_ai_byok_v2:https://studio.example:https://studio.example:u_same:openai`,
                    sent.byokOpenAi,
                  );
                  cloud._saveSession({ accessToken: `${sent.userJwt}-new`, user: { id: 'u_same' } });
                  assert.equal(copilot._getByokKey('openai'), '', `${mode}: re-login same ID must not restore wiped BYOK`);
                  copilot._saveSettingsFromModal();
                  assert.equal(copilot._getByokKey('openai'), '', `${mode}: saving stale modal must not restore wiped BYOK`);
                } finally { cleanup(); }
              } finally { globalThis.fetch = prevFetch; }
            });
          }

          // 4. Post-await identity race during _ensureFresh: BYOK A->B (0 fetch), Managed A->B (0 fetch), same-user refresh A1->A2 (succeeds)
          for (const scenario of ['byok_switch', 'managed_switch', 'same_user_refresh']) {
            let fetchCalls = 0;
            let lastAuthHeader = '';
            let lastByokHeader = '';
            const prevFetch = globalThis.fetch;
            globalThis.fetch = async (_u, init = {}) => {
              fetchCalls += 1;
              lastAuthHeader = init.headers?.Authorization || '';
              lastByokHeader = init.headers?.['X-AI-Provider-Key'] || '';
              return new Response(JSON.stringify({ model: 'gpt-4o-mini', choices: [{ message: { content: 'ok' } }] }), {
                status: 200, headers: { 'Content-Type': 'application/json' },
              });
            };
            try {
              const cloud = new CloudClientClass({ origin: 'https://studio.example', storage: makeMemoryStorage() });
              cloud._session = { accessToken: `${sent.userJwt}-A1`, user: { id: 'user_A' } };
              await withBrowserEnv({ origin: 'https://studio.example', cloudClient: cloud }, async () => {
                const { copilot, cleanup } = await setupCopilot(mode, deps, { provider: 'openai' });
                try {
                  if (scenario === 'byok_switch' || scenario === 'same_user_refresh') {
                    copilot._setByokKey('openai', sent.byokOpenAi);
                  }
                  cloud._ensureFresh = async () => {
                    await Promise.resolve();
                    if (scenario === 'byok_switch') {
                      cloud._session = { accessToken: `${sent.userJwt}-B`, user: { id: 'user_B' } };
                      copilot.invalidateByokSession();
                    } else if (scenario === 'managed_switch') {
                      cloud._session = { accessToken: `${sent.userJwt}-B`, user: { id: 'user_B' } };
                    } else {
                      cloud._session = { accessToken: `${sent.userJwt}-A2`, user: { id: 'user_A' } };
                    }
                  };
                  const out = await copilot.sendPrompt('Chào bạn');
                  if (scenario === 'same_user_refresh') {
                    assert.equal(out.ok, true, `${mode}: same-user token refresh must succeed`);
                    assert.equal(fetchCalls, 1, `${mode}: same-user refresh must make 1 fetch`);
                    assert.equal(lastAuthHeader, `Bearer ${sent.userJwt}-A2`, `${mode}: must attach refreshed JWT`);
                    assert.equal(lastByokHeader, sent.byokOpenAi, `${mode}: must preserve same-session BYOK`);
                  } else {
                    assert.equal(out.ok, false, `${mode}/${scenario}: account switch during await must abort`);
                    assert.equal(fetchCalls, 0, `${mode}/${scenario}: account switch during await must make 0 fetches`);
                  }
                } finally { cleanup(); }
              });
            } finally { globalThis.fetch = prevFetch; }
          }
          deps.recordMode?.('PRV-CFG-23', mode, { evidence: true });
        }
      },
    }),

    defineProbe({
      id: 'PRV-CFG-24', phase: '4.3.1A2', category: 'regression', expectRed: false,
      async run() {
        const sent = makeSentinels();
        const splitMgrA = sent.managedOpenAi.slice(0, 9);
        const splitMgrB = sent.managedOpenAi.slice(9);
        const splitByokA = sent.byokOpenAi.slice(0, 8);
        const splitByokB = sent.byokOpenAi.slice(8);
        const utf8Text = 'Thiết kế khối hộp 3D 🚀 `const x = 1;`';
        const utf8Bytes = new TextEncoder().encode(`data: {"choices":[{"delta":{"content":"${utf8Text} img:${TINY_PNG_DATA_URL}"}}]}\n\n`);
        const utf8Part1 = utf8Bytes.slice(0, 44);
        const utf8Part2 = utf8Bytes.slice(44);
        const sseChunks = [
          new TextEncoder().encode(`: diag ${splitMgrA}`),
          new TextEncoder().encode(`${splitMgrB}\n`),
          new TextEncoder().encode(`data: {"error":{"message":"bad managed ${splitMgrA}`),
          new TextEncoder().encode(`${splitMgrB} and byok ${splitByokA}`),
          new TextEncoder().encode(`${splitByokB}"}}\n\n`),
          utf8Part1,
          utf8Part2,
          new TextEncoder().encode('data: [DONE]\n\n'),
        ];

        const pyJson200 = await runPy({
          config: { openAiKey: sent.managedOpenAi, provider: 'openai' },
          upstreamResponses: [
            { status: 200, body: { error: { message: `Invalid key ${sent.managedOpenAi}` } } },
            { status: 200, body: { error: { message: `Invalid byok ${sent.byokOpenAi}` } } },
          ],
          requests: [
            { method: 'POST', path: '/api/ai/chat', body: { provider: 'openai', authMode: 'managed', messages: [{ role: 'user', content: 'hi' }] } },
            { method: 'POST', path: '/api/ai/chat', headers: { 'X-AI-Provider-Key': sent.byokOpenAi }, body: { provider: 'openai', authMode: 'byok', messages: [{ role: 'user', content: 'hi' }] } },
          ],
        }, 'PRV-CFG-24', 'local_py_json200');
        assert.equal(pyJson200.results.length, 2);
        assertNoSentinelLeak(pyJson200.results[0].raw, sent, 'local_py 200 JSON managed error');
        assertNoSentinelLeak(pyJson200.results[1].raw, sent, 'local_py 200 JSON byok error');
        assertNoSentinelLeak(pyJson200.logs.join('\n'), sent, 'local_py 200 JSON logs');

        const pySse200 = await runPy({
          config: { openAiKey: sent.managedOpenAi, provider: 'openai' },
          upstreamResponses: [
            {
              status: 200,
              headers: { 'Content-Type': 'text/event-stream; charset=utf-8' },
              chunksB64: sseChunks.map((u) => Buffer.from(u).toString('base64')),
            },
          ],
          requests: [
            { method: 'POST', path: '/api/ai/chat', headers: { 'X-AI-Provider-Key': sent.byokOpenAi }, body: { provider: 'openai', authMode: 'byok', stream: true, messages: [{ role: 'user', content: 'hi' }] } },
          ],
        }, 'PRV-CFG-24', 'local_py_sse200');
        assert.equal(pySse200.results[0].status, 200);
        assert.equal(pySse200.upstreamCalls.length, 1, 'local_py SSE must make 1 call (no retry)');
        assertNoSentinelLeak(pySse200.results[0].raw, sent, 'local_py 200 SSE chunk-split');
        assert.ok(pySse200.results[0].raw.includes(utf8Text), 'local_py SSE must preserve split UTF-8 and code');
        assert.ok(pySse200.results[0].raw.includes(TINY_PNG_DATA_URL), 'local_py SSE must preserve image data URL');
        deps.recordMode?.('PRV-CFG-24', 'local_py', { evidence: pyJson200.upstreamCalls.length === 2 && pySse200.upstreamCalls.length === 1 });

        const env = { ...BASE_EDGE_ENV, COST_AI_CHAT: '0', OPENAI_API_KEY: sent.managedOpenAi };
        let edgeObserved = 0;
        await withEdgeMockFetch(async (_u, init) => {
          const b = JSON.parse(init.body);
          if (b.stream) {
            return new Response(makeStreamFromChunks(sseChunks), {
              status: 200, headers: { 'Content-Type': 'text/event-stream; charset=utf-8' },
            });
          }
          return new Response(JSON.stringify({
            error: { message: `bad ${sent.managedOpenAi} / ${sent.byokOpenAi}` },
            note: utf8Text,
          }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }, async (calls) => {
          const rManaged = await worker.fetch(new Request('https://hunger.example/api/ai/chat', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ provider: 'openai', authMode: 'managed', messages: [{ role: 'user', content: 'hi' }] }),
          }), env);
          const txtManaged = await rManaged.text();
          assertNoSentinelLeak(txtManaged, sent, 'edge_cf 200 JSON managed error');
          assert.ok(txtManaged.includes(utf8Text), 'edge_cf 200 JSON must preserve Unicode/code');

          const rByok = await worker.fetch(new Request('https://hunger.example/api/ai/chat', {
            method: 'POST', headers: { 'Content-Type': 'application/json', 'X-AI-Provider-Key': sent.byokOpenAi },
            body: JSON.stringify({ provider: 'openai', authMode: 'byok', messages: [{ role: 'user', content: 'hi' }] }),
          }), env);
          assertNoSentinelLeak(await rByok.text(), sent, 'edge_cf 200 JSON byok error');

          const rSse = await worker.fetch(new Request('https://hunger.example/api/ai/chat', {
            method: 'POST', headers: { 'Content-Type': 'application/json', 'X-AI-Provider-Key': sent.byokOpenAi },
            body: JSON.stringify({ provider: 'openai', authMode: 'byok', stream: true, messages: [{ role: 'user', content: 'hi' }] }),
          }), env);
          assert.equal(rSse.status, 200);
          const txtSse = await rSse.text();
          assertNoSentinelLeak(txtSse, sent, 'edge_cf 200 SSE chunk-split');
          assert.ok(txtSse.includes(utf8Text), 'edge_cf SSE must preserve split UTF-8 and code');
          assert.ok(txtSse.includes(TINY_PNG_DATA_URL), 'edge_cf SSE must preserve image data URL');
          edgeObserved = calls.length;
          assert.equal(calls.length, 3);
        });
        deps.recordMode?.('PRV-CFG-24', 'edge_cf', { evidence: edgeObserved === 3 });
      },
    }),
  ];
}

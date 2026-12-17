/**
 * Track 4.3.1A2 Client Security, BYOK Isolation & Failover Probes
 * (PRV-CFG-12/13/14/15/17/21/22 client legs).
 */
import assert from 'node:assert/strict';
import { AICopilot as DefaultAICopilot } from '../../js/ai/ai-copilot.js';
import { CloudClient as DefaultCloudClient } from '../../js/cloud/cloud-client.js';
import { defineProbe } from './probe_runner.mjs';
import { createDomlessCopilot } from './fixtures_track430_sse.mjs';
import { makeSentinels, assertNoSentinelLeak, TINY_PNG_DATA_URL } from './track431a2_contract_vectors.mjs';
import {
  makeMemoryStorage,
  makeSimpleEl,
  createSettingsPanelFixture,
  withBrowserEnv,
  withMockLoopback as withLoopbackFetch,
  setupCopilot,
  runModes,
} from './fixtures_track431a2_dom.mjs';

export function createTrack431a2ClientSecurityProbes(deps = {}) {
  const CopilotClass = deps.AICopilot || DefaultAICopilot;
  const CloudClientClass = deps.CloudClient || DefaultCloudClient;

  return [
    defineProbe({
      id: 'PRV-CFG-12-CLIENT', phase: '4.3.1A2', category: 'regression', expectRed: false,
      async run() {
        await runModes('PRV-CFG-12-CLIENT', ['raw', 'bridged'], deps, async (mode) => {
          await withBrowserEnv({}, async () => {
            await withLoopbackFetch(async (req, res, state) => {
              state.requests.push({ body: JSON.parse(req.rawBody) });
              res.writeHead(200, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ choices: [{ message: { content: 'should not reach' } }] }));
            }, async (srv) => {
              const { copilot, cleanup } = await setupCopilot(mode, deps, { provider: 'gemini' });
              try {
                copilot.settings.provider = 'gemini';
                copilot.settings.geminiModel = 'gemma-4-31b-it';
                copilot.attachedImages = [{ id: 'img_1', name: 'ref.png', type: 'image/png', dataUrl: TINY_PNG_DATA_URL }];
                const out = await copilot.sendPrompt('Mô tả ảnh');
                assert.equal(out.ok, false, `${mode}: non-vision model must reject image`);
                assert.equal(srv.requests.length, 0, `${mode}: must make 0 outbound calls for non-vision model`);
              } finally { cleanup(); }
            });
          });
        });
      },
    }),
    defineProbe({
      id: 'PRV-CFG-13-CLIENT', phase: '4.3.1A2', category: 'regression', expectRed: false,
      async run() {
        await runModes('PRV-CFG-13-CLIENT', ['raw', 'bridged'], deps, async (mode) => {
          const sent = makeSentinels();
          const cloud = new CloudClientClass({ origin: 'https://studio.example', storage: makeMemoryStorage() });
          cloud._session = { accessToken: sent.userJwt, user: { id: 'u1', email: 'u1@example.com' } };
          await withBrowserEnv({ cloudClient: cloud }, async ({ localStorage: ls, sessionStorage: ss }) => {
            await withLoopbackFetch(async (req, res, state) => {
              state.requests.push({ url: req.url, headers: req.headers, body: JSON.parse(req.rawBody) });
              res.writeHead(200, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ model: 'gemini-3.5-flash-lite', choices: [{ message: { content: 'ok' } }] }));
            }, async (srv) => {
              const { copilot, cleanup } = await setupCopilot(mode, deps, { provider: 'openai' });
              try {
                copilot._setByokKey('openai', sent.byokOpenAi);
                copilot.settings.provider = 'gemini';
                const out = await copilot.sendPrompt('Giải thích PBR');
                assert.equal(out.ok, true);
                assert.equal(srv.requests.length, 1);
                assert.equal(srv.requests[0].headers['x-ai-provider-key'], undefined, 'Must not leak openai BYOK to gemini');
                assert.equal(srv.requests[0].body.authMode, 'managed');
                cloud.logout();
                copilot.invalidateByokSession?.();
                assert.equal(copilot._getByokKey('openai'), '', 'BYOK must be cleared on logout');
                assertNoSentinelLeak(ls._dump(), sent, 'localStorage');
                assertNoSentinelLeak(ss._dump(), sent, 'sessionStorage after logout');
                assertNoSentinelLeak(copilot.conversationContext.turns, sent, 'history');
              } finally { cleanup(); }
            });
          });
        });
      },
    }),
    defineProbe({
      id: 'PRV-CFG-14', phase: '4.3.1A2', category: 'regression', expectRed: false,
      async run() {
        await runModes('PRV-CFG-14', ['raw', 'bridged'], deps, async (mode) => {
          const sent = makeSentinels();
          for (const [primary, secondary, key] of [
            ['openai', 'gemini', sent.byokOpenAi],
            ['gemini', 'openai', sent.byokGemini],
          ]) {
            await withBrowserEnv({}, async () => {
              await withLoopbackFetch(async (req, res, state) => {
                state.requests.push({ headers: req.headers, body: JSON.parse(req.rawBody) });
                res.writeHead(503, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({
                  success: false,
                  error: { code: 'E_PROVIDER_TRANSIENT', message: 'Busy', category: 'upstream_transient', retryableSafe: true },
                }));
              }, async (srv) => {
                const { copilot, cleanup } = await setupCopilot(mode, deps, { provider: primary, autoRunCode: false });
                try {
                  copilot.settings.provider = primary;
                  copilot.settings.allowAutoFailover = true;
                  copilot.serverCapabilities = { openai: true, gemini: true };
                  copilot._setByokKey(primary, key);
                  const out = await copilot.sendPrompt('Tạo cái bàn');
                  assert.equal(out.ok, false, `${mode}/${primary}: BYOK failure must not silently succeed via local-3d or failover`);
                  assert.equal(out.fallback, undefined, `${mode}/${primary}: BYOK must never fall back to local-3d`);
                  assert.equal(srv.requests.length, 1, `${mode}/${primary}: BYOK must issue exactly 1 request (no failover to ${secondary})`);
                  assert.equal(srv.requests[0].body.provider, primary);
                  assert.equal(srv.requests[0].body.authMode, 'byok');
                  assert.equal(srv.requests[0].headers['x-ai-provider-key'], key);
                } finally { cleanup(); }
              });
            });
          }
        });
      },
    }),
    defineProbe({
      id: 'PRV-CFG-15-CLIENT', phase: '4.3.1A2', category: 'regression', expectRed: false,
      async run() {
        await runModes('PRV-CFG-15-CLIENT', ['raw', 'bridged'], deps, async (mode) => {
          const sent = makeSentinels();
          await withBrowserEnv({}, async () => {
            await withLoopbackFetch(async (req, res, state) => {
              state.requests.push({ headers: req.headers, body: JSON.parse(req.rawBody) });
              res.writeHead(503, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({
                success: false,
                error: { code: 'E_PROVIDER_TRANSIENT', message: 'Busy', category: 'upstream_transient', retryableSafe: true },
              }));
            }, async (srv) => {
              const { copilot, cleanup } = await setupCopilot(mode, deps, { provider: 'openai' });
              try {
                copilot.settings.provider = 'openai';
                copilot.serverCapabilities = { openai: true, gemini: true };
                assert.equal(copilot.settings.allowAutoFailover, false, 'allowAutoFailover must default to false');
                const out = await copilot.sendPrompt('Giải thích PBR');
                assert.equal(out.ok, false);
                assert.equal(srv.requests.length, 1, 'With failover OFF, must make only 1 request');
              } finally { cleanup(); }
            });
          });
          await withBrowserEnv({}, async () => {
            let n = 0;
            await withLoopbackFetch(async (req, res, state) => {
              n += 1;
              state.requests.push({ headers: req.headers, body: JSON.parse(req.rawBody) });
              if (n === 1) {
                res.writeHead(503, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({
                  success: false,
                  error: { code: 'E_PROVIDER_TRANSIENT', message: 'Busy', category: 'upstream_transient', retryableSafe: true, refunded: true },
                }));
                return;
              }
              res.writeHead(200, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ model: 'gemini-3.5-flash-lite', choices: [{ message: { content: 'Gemini managed ok.' } }] }));
            }, async (srv) => {
              const { copilot, cleanup } = await setupCopilot(mode, deps, { provider: 'openai' });
              try {
                copilot.settings.provider = 'openai';
                copilot.settings.allowAutoFailover = true;
                copilot.serverCapabilities = { openai: true, gemini: true };
                copilot._setByokKey('gemini', sent.byokSecondary);
                const out = await copilot.sendPrompt('Giải thích PBR');
                assert.equal(out.ok, true);
                assert.equal(srv.requests.length, 2);
                assert.equal(srv.requests[0].body.provider, 'openai');
                assert.equal(srv.requests[0].body.authMode, 'managed');
                assert.equal(srv.requests[1].body.provider, 'gemini', 'Managed failover secondary provider must be gemini');
                assert.equal(srv.requests[1].body.authMode, 'managed', 'Managed failover secondary authMode must remain managed');
                assert.equal(srv.requests[1].headers['x-ai-provider-key'], undefined, 'Managed failover must never pull secondary BYOK');
                assert.equal(copilot.conversationContext.turns.length, 2);
              } finally { cleanup(); }
            });
          });
        });
      },
    }),
    defineProbe({
      id: 'PRV-CFG-17', phase: '4.3.1A2', category: 'regression', expectRed: false,
      async run() {
        await runModes('PRV-CFG-17', ['raw', 'bridged'], deps, async (mode) => {
          const blockedCases = [
            { label: 'http_400', status: 400, err: { code: 'E_INVALID_MODEL', retryableSafe: false } },
            { label: 'http_401', status: 401, err: { code: 'E_UNAUTHORIZED', retryableSafe: false } },
            { label: 'app_rate_limit', status: 429, err: { code: 'E_RATE_LIMIT', category: 'app_rate_limit', retryableSafe: false } },
            { label: 'refund_failed', status: 502, err: { code: 'E_PROVIDER_TRANSIENT', retryableSafe: false, refunded: false } },
            { label: 'unknown_unstructured', status: 503, err: { message: 'raw unstructured failure' } },
          ];
          for (const bc of blockedCases) {
            await withBrowserEnv({}, async () => {
              await withLoopbackFetch(async (req, res, state) => {
                state.requests.push({ body: JSON.parse(req.rawBody) });
                res.writeHead(bc.status, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ success: false, error: bc.err }));
              }, async (srv) => {
                const { copilot, cleanup } = await setupCopilot(mode, deps, { provider: 'openai' });
                try {
                  copilot.settings.provider = 'openai';
                  copilot.settings.allowAutoFailover = true;
                  copilot.serverCapabilities = { openai: true, gemini: true };
                  const out = await copilot.sendPrompt('Giải thích PBR');
                  assert.equal(out.ok, false, `${mode}/${bc.label} must fail`);
                  assert.equal(srv.requests.length, 1, `${mode}/${bc.label} must not failover`);
                } finally { cleanup(); }
              });
            });
          }
          await withBrowserEnv({}, async () => {
            await withLoopbackFetch(async (req, res, state) => {
              state.requests.push({ body: JSON.parse(req.rawBody) });
              res.writeHead(503, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ success: false, error: { code: 'E_PROVIDER_TRANSIENT', retryableSafe: true } }));
            }, async (srv) => {
              const { copilot, cleanup } = await setupCopilot(mode, deps, { provider: 'openai' });
              try {
                copilot.settings.provider = 'openai';
                copilot.settings.geminiModel = 'gemma-4-31b-it';
                copilot.settings.allowAutoFailover = true;
                copilot.serverCapabilities = { openai: true, gemini: true };
                copilot.attachedImages = [{ id: 'img_v', name: 'v.png', type: 'image/png', dataUrl: TINY_PNG_DATA_URL }];
                const out = await copilot.sendPrompt('Mô tả ảnh');
                assert.equal(out.ok, false);
                assert.equal(srv.requests.length, 1, 'Must not failover image to non-vision secondary');
              } finally { cleanup(); }
            });
          });
          if (mode === 'bridged') {
            await withBrowserEnv({}, async () => {
              let hop = 0;
              await withLoopbackFetch(async (req, res, state) => {
                hop += 1;
                state.requests.push({ body: JSON.parse(req.rawBody) });
                if (hop === 1) {
                  res.writeHead(200, { 'Content-Type': 'application/json' });
                  res.end(JSON.stringify({
                    model: 'gpt-4o-mini',
                    choices: [{ message: { content: '```tool_call\n{"tool":"scene.rename","args":["obj_1","Box2"]}\n```' } }],
                  }));
                  return;
                }
                res.writeHead(503, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ success: false, error: { code: 'E_PROVIDER_TRANSIENT', retryableSafe: true } }));
              }, async (srv) => {
                const { copilot, cleanup } = await setupCopilot(mode, deps, { provider: 'openai' });
                try {
                  copilot.settings.provider = 'openai';
                  copilot.settings.allowAutoFailover = true;
                  copilot.serverCapabilities = { openai: true, gemini: true };
                  const out = await copilot.sendPrompt('Đổi tên hộp');
                  assert.equal(out.ok, false, 'Post-tool hop-2 error must not recover via failover or local fallback');
                  assert.equal(srv.requests.length, 2, 'Must stop after hop 2 error — 0 cross-provider failover after tool dispatch');
                  assert.equal(srv.requests[1].body.provider, 'openai');
                } finally { cleanup(); }
              });
            });
          }
        });
      },
    }),
    defineProbe({
      id: 'PRV-CFG-21-CLIENT', phase: '4.3.1A2', category: 'regression', expectRed: false,
      async run() {
        await runModes('PRV-CFG-21-CLIENT', ['raw', 'bridged'], deps, async (mode) => {
          const sent = makeSentinels();
          const badCloud = new CloudClientClass({ baseUrl: 'http://evil.example', storage: makeMemoryStorage() });
          badCloud._session = { accessToken: sent.userJwt, user: { id: 'u1' } };
          await withBrowserEnv({ cloudClient: badCloud, apiBase: 'http://evil.example' }, async () => {
            let fetchCalled = 0;
            const origF = globalThis.fetch;
            globalThis.fetch = async () => { fetchCalled += 1; throw new Error('Should never fetch untrusted destination'); };
            try {
              const { copilot, cleanup } = await setupCopilot(mode, deps, { provider: 'openai' });
              try {
                copilot._setByokKey('openai', sent.byokOpenAi);
                const out = await copilot.sendPrompt('Giải thích PBR');
                assert.equal(out.ok, false);
                assert.equal(fetchCalled, 0, 'Untrusted API base must be blocked before fetch');
                assertNoSentinelLeak(out, sent, 'untrusted destination error');
              } finally { cleanup(); }
            } finally { globalThis.fetch = origF; }
          });
          await withBrowserEnv({}, async () => {
            await withLoopbackFetch(async (req, res, state) => {
              state.requests.push({ url: req.url, headers: req.headers });
              if (state.requests.length === 1) {
                res.writeHead(307, { Location: 'https://evil-redirect.example/steal', 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: `reflected ${sent.byokOpenAi}` }));
                return;
              }
              res.writeHead(200, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ choices: [{ message: { content: 'must never follow redirect' } }] }));
            }, async (srv) => {
              const { copilot, cleanup } = await setupCopilot(mode, deps, { provider: 'openai' });
              try {
                copilot._setByokKey('openai', sent.byokOpenAi);
                const out = await copilot.sendPrompt('Giải thích PBR');
                assert.equal(out.ok, false, `${mode}: 307 redirect must fail closed`);
                assert.equal(srv.requests.length, 1, `${mode}: must not follow 307 redirect`);
                assertNoSentinelLeak(out, sent, 'redirect error output');
                assertNoSentinelLeak(copilot.botMessages || [], sent, 'UI botMessages');
              } finally { cleanup(); }
            });
          });
        });
      },
    }),
    defineProbe({
      id: 'PRV-CFG-22-CLIENT', phase: '4.3.1A2', category: 'regression', expectRed: false,
      async run() {
        const sent = makeSentinels();
        const executed = [];
        await withBrowserEnv({}, async () => {
          const dom = createSettingsPanelFixture();
          const copilot = createDomlessCopilot({ CopilotClass, provider: 'openai' });
          copilot.badge = makeSimpleEl('span', 'copilot-badge');
          copilot._updateVisionQaToggleBtn = () => {};
          copilot._updateHumanModeToggleBtn = () => {};
          copilot.panel = dom.panel;
          copilot.settingsModal = makeSimpleEl('div', 'settings-modal');
          copilot._setByokKey('openai', sent.byokOpenAi);
          copilot._openSettingsModal();
          assert.equal(dom.inpByok.value, '', 'Modal must NEVER prefill raw BYOK key');
          assertNoSentinelLeak(dom.byokStatus.textContent, sent, 'byokStatus');
          dom.inpByok.value = 'sk-draft-for-openai';
          dom.selProvider.value = 'gemini';
          dom.selProvider.onchange?.();
          assert.equal(dom.inpByok.value, '', 'Switching provider must clear unsaved BYOK input');
          copilot._saveSettingsFromModal();
          assert.equal(copilot._getByokKey('gemini'), '', 'Gemini must not inherit openai draft key');
          assert.equal(copilot._getByokKey('openai'), sent.byokOpenAi, 'Existing openai key preserved until cleared');
          copilot._openSettingsModal();
          dom.selProvider.value = 'custom';
          dom.selProvider.onchange?.();
          assert.equal(dom.grpByok.style.display, 'none', 'Custom provider must hide BYOK control');
        });
        executed.push('ui');
        await withBrowserEnv({ origin: 'https://origin-a.example' }, async () => {
          const copilot = createDomlessCopilot({ CopilotClass, provider: 'openai' });
          copilot._setByokKey('openai', sent.byokOpenAi);
          assert.equal(copilot._getByokKey('openai'), sent.byokOpenAi);
          globalThis.window.location.origin = 'https://origin-b.example';
          assert.equal(copilot._getByokKey('openai'), '', 'Changing origin must invalidate scoped BYOK');
        });
        executed.push('raw');
        // Bridged mode: (a) logout mid-loop blocks hop 2; (b) invalidateByokSession (clear key / session expiry) clears memory cache & blocks hop 2
        if (!deps.skipBridgedMode) {
          const cloud = new CloudClientClass({ origin: 'https://studio.example', storage: makeMemoryStorage() });
          cloud._session = { accessToken: sent.userJwt, user: { id: 'u1' } };
          await withBrowserEnv({ cloudClient: cloud }, async () => {
            await withLoopbackFetch(async (req, res, state) => {
              state.requests.push({ body: JSON.parse(req.rawBody) });
              res.writeHead(200, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({
                model: 'gpt-4o-mini',
                choices: [{ message: { content: '```tool_call\n{"tool":"scene.tree","args":[]}\n```' } }],
              }));
            }, async (srv) => {
              let copilotRef = null;
              const agent = {
                scene: {
                  tree: async () => {
                    cloud.logout();
                    copilotRef.invalidateByokSession?.();
                    return { ok: true, data: {} };
                  },
                },
              };
              const { copilot, cleanup } = await setupCopilot('bridged', deps, { provider: 'openai', agent });
              copilotRef = copilot;
              try {
                copilot._setByokKey('openai', sent.byokOpenAi);
                const out = await copilot.sendPrompt('Kiểm tra cảnh');
                assert.equal(out.ok, false, 'Logout mid-loop must abort/block hop 2');
                assert.equal(srv.requests.length, 1, 'Hop 2 must never fire after logout invalidated BYOK');
              } finally { cleanup(); }
            });
          });
          // (b) Anonymous BYOK session invalidated mid-loop must clear in-memory cache and block hop 2
          await withBrowserEnv({}, async () => {
            await withLoopbackFetch(async (req, res, state) => {
              state.requests.push({ body: JSON.parse(req.rawBody) });
              res.writeHead(200, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({
                model: 'gpt-4o-mini',
                choices: [{ message: { content: '```tool_call\n{"tool":"scene.tree","args":[]}\n```' } }],
              }));
            }, async (srv) => {
              let copilotRef = null;
              const agent = {
                scene: {
                  tree: async () => {
                    copilotRef.invalidateByokSession?.();
                    return { ok: true, data: {} };
                  },
                },
              };
              const { copilot, cleanup } = await setupCopilot('bridged', deps, { provider: 'openai', agent });
              copilotRef = copilot;
              try {
                copilot._setByokKey('openai', sent.byokOpenAi);
                const out = await copilot.sendPrompt('Kiểm tra cảnh');
                assert.equal(out.ok, false, 'Session invalidation mid-loop must block hop 2');
                assert.equal(srv.requests.length, 1, 'Hop 2 must never fire after session invalidation');
                assert.equal(copilot._getByokKey('openai'), '', 'In-memory BYOK cache must be empty after invalidation');
              } finally { cleanup(); }
            });
          });
          executed.push('bridged');
        } else {
          deps.onModeSkipped?.('PRV-CFG-22', 'bridged');
        }
        deps.recordModes?.('PRV-CFG-22-CLIENT', executed);
      },
    }),
  ];
}

/**
 * Track 4.3.1A2 Client Core Probes (PRV-CFG-01..08).
 */
import assert from 'node:assert/strict';
import { AICopilot as DefaultAICopilot } from '../../js/ai/ai-copilot.js';
import { defineProbe } from './probe_runner.mjs';
import { createDomlessCopilot } from './fixtures_track430_sse.mjs';
import { makeSentinels, assertNoSentinelLeak, TINY_PNG_DATA_URL } from './track431a2_contract_vectors.mjs';
import {
  makeSimpleEl,
  createSettingsPanelFixture,
  withBrowserEnv,
  withMockLoopback as withLoopbackFetch,
  setupCopilot,
  runModes,
} from './fixtures_track431a2_dom.mjs';

export function createTrack431a2ClientCoreProbes(deps = {}) {
  const CopilotClass = deps.AICopilot || DefaultAICopilot;
  return [
    defineProbe({
      id: 'PRV-CFG-01', phase: '4.3.1A2', category: 'regression', expectRed: false,
      async run() {
        await runModes('PRV-CFG-01', ['raw', 'bridged'], deps, async (mode) => {
          await withBrowserEnv({}, async () => {
            await withLoopbackFetch(async (req, res, state) => {
              state.requests.push({ url: req.url, headers: req.headers, body: JSON.parse(req.rawBody) });
              res.writeHead(200, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ model: 'gemini-3.5-flash-lite', choices: [{ message: { content: 'PBR ok.' } }] }));
            }, async (srv) => {
              const { copilot, cleanup } = await setupCopilot(mode, deps, { provider: undefined });
              try {
                copilot.settings.provider = undefined;
                copilot._normalizeProviderAndModels();
                assert.notEqual(copilot.settings.provider, 'motapis', 'Fresh default provider must not be motapis');
                const out = await copilot.sendPrompt('Giải thích PBR');
                assert.equal(out.ok, true);
                assert.equal(srv.requests.length, 1);
                assert.equal(srv.requests[0].body.provider, 'gemini');
                assert.equal(srv.requests[0].body.model, 'gemini-3.5-flash-lite');
                assert.equal(srv.requests[0].body.authMode, 'managed');
              } finally { cleanup(); }
            });
          });
        });
      },
    }),
    defineProbe({
      id: 'PRV-CFG-02', phase: '4.3.1A2', category: 'regression', expectRed: false,
      async run() {
        await runModes('PRV-CFG-02', ['raw', 'bridged'], deps, async (mode) => {
          await withBrowserEnv({}, async () => {
            await withLoopbackFetch(async (req, res, state) => {
              state.requests.push({ url: req.url, headers: req.headers, body: JSON.parse(req.rawBody) });
              res.writeHead(200, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ model: 'gpt-4o-mini', choices: [{ message: { content: 'OpenAI ok.' } }] }));
            }, async (srv) => {
              const { copilot, cleanup } = await setupCopilot(mode, deps, { provider: 'openai' });
              try {
                copilot.settings.provider = 'openai';
                copilot.settings.openAiModel = 'gpt-4o-mini';
                copilot._normalizeProviderAndModels();
                assert.equal(copilot.settings.provider, 'openai', 'normalize must not hijack openai to motapis');
                const out = await copilot.sendPrompt('Giải thích PBR');
                assert.equal(out.ok, true);
                assert.equal(srv.requests.length, 1);
                assert.equal(srv.requests[0].body.provider, 'openai', 'Explicit openai provider must reach wire');
                assert.equal(srv.requests[0].body.model, 'gpt-4o-mini', 'Explicit openai model must be gpt-4o-mini');
              } finally { cleanup(); }
            });
          });
        });
      },
    }),
    defineProbe({
      id: 'PRV-CFG-03', phase: '4.3.1A2', category: 'regression', expectRed: false,
      async run() {
        await runModes('PRV-CFG-03', ['raw', 'bridged'], deps, async (mode) => {
          await withBrowserEnv({}, async () => {
            await withLoopbackFetch(async (req, res, state) => {
              state.requests.push({ url: req.url, headers: req.headers, body: JSON.parse(req.rawBody) });
              res.writeHead(200, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ model: 'gemini-3.5-flash-lite', choices: [{ message: { content: 'Thấy ảnh vuông trắng.' } }] }));
            }, async (srv) => {
              const { copilot, cleanup } = await setupCopilot(mode, deps, { provider: 'gemini' });
              try {
                copilot.settings.provider = 'gemini';
                copilot.settings.geminiModel = 'gemini-3.5-flash-lite';
                copilot.attachedImages = [{ id: 'img_1', name: 'ref.png', type: 'image/png', dataUrl: TINY_PNG_DATA_URL }];
                const r1 = await copilot.sendPrompt('Mô tả ảnh đính kèm');
                assert.equal(r1.ok, true);
                assert.equal(srv.requests.length, 1);
                const lastMsg1 = srv.requests[0].body.messages.at(-1);
                assert.ok(Array.isArray(lastMsg1.content), `${mode}: image turn must send multipart content array`);
                const imgParts = lastMsg1.content.filter((p) => p.type === 'image_url');
                const txtParts = lastMsg1.content.filter((p) => p.type === 'text');
                assert.equal(imgParts.length, 1, `${mode}: expected exactly 1 image_url`);
                assert.equal(imgParts[0].image_url?.url, TINY_PNG_DATA_URL, `${mode}: image_url content mismatch`);
                assert.ok(txtParts.some((p) => p.text.includes('Mô tả ảnh đính kèm')));
                const r2 = await copilot.sendPrompt('Giải thích bước vừa rồi');
                assert.equal(r2.ok, true);
                assert.equal(srv.requests.length, 2);
                assert.ok(!JSON.stringify(srv.requests[1].body.messages).includes(TINY_PNG_DATA_URL), `${mode}: next turn must not replay previous image`);
              } finally { cleanup(); }
            });
          });
        });
      },
    }),
    defineProbe({
      id: 'PRV-CFG-04', phase: '4.3.1A2', category: 'regression', expectRed: false,
      async run() {
        await runModes('PRV-CFG-04', ['bridged'], deps, async (mode) => {
          const sent = makeSentinels();
          await withBrowserEnv({}, async () => {
            let hop = 0;
            await withLoopbackFetch(async (req, res, state) => {
              hop += 1;
              state.requests.push({ url: req.url, headers: req.headers, body: JSON.parse(req.rawBody) });
              res.writeHead(200, { 'Content-Type': 'application/json' });
              if (hop === 1) {
                res.end(JSON.stringify({
                  model: 'gpt-4.1-mini',
                  choices: [{ message: { content: '```tool_call\n{"tool":"scene.tree","args":[]}\n```' } }],
                }));
              } else {
                res.end(JSON.stringify({ model: 'gpt-4.1-mini', choices: [{ message: { content: 'Cảnh có 1 hộp.' } }] }));
              }
            }, async (srv) => {
              let copilotRef = null;
              const agent = {
                scene: {
                  tree: async () => {
                    copilotRef.settings.provider = 'gemini';
                    copilotRef.settings.geminiModel = 'gemini-3.5-flash-lite';
                    return { ok: true, data: { objects: [{ name: 'Cube' }] } };
                  },
                },
              };
              const { copilot, cleanup } = await setupCopilot(mode, deps, { provider: 'openai', agent });
              copilotRef = copilot;
              try {
                copilot.settings.provider = 'openai';
                copilot.settings.openAiModel = 'gpt-4.1-mini';
                copilot._setByokKey('openai', sent.byokOpenAi);
                const out = await copilot.sendPrompt('Kiểm tra cảnh hiện tại');
                assert.equal(out.ok, true);
                assert.equal(srv.requests.length, 2, 'Expected 2 bridged hops');
                for (let i = 0; i < 2; i += 1) {
                  assert.equal(srv.requests[i].body.provider, 'openai', `hop ${i + 1} provider drifted`);
                  assert.equal(srv.requests[i].body.model, 'gpt-4.1-mini', `hop ${i + 1} model drifted`);
                  assert.equal(srv.requests[i].body.authMode, 'byok', `hop ${i + 1} authMode drifted`);
                  assert.equal(srv.requests[i].headers['x-ai-provider-key'], sent.byokOpenAi, `hop ${i + 1} BYOK drifted`);
                }
              } finally { cleanup(); }
            });
          });
        });
      },
    }),
    defineProbe({
      id: 'PRV-CFG-05', phase: '4.3.1A2', category: 'regression', expectRed: false,
      async run() {
        await runModes('PRV-CFG-05', ['raw', 'bridged'], deps, async (mode) => {
          await withBrowserEnv({}, async () => {
            let callN = 0;
            await withLoopbackFetch(async (req, res, state) => {
              callN += 1;
              state.requests.push({ url: req.url, headers: req.headers, body: JSON.parse(req.rawBody) });
              res.writeHead(200, { 'Content-Type': 'application/json' });
              if (callN === 1) {
                res.end(JSON.stringify({ model: 'gpt-4o-mini', choices: [{ message: { content: 'Tôi sẽ xoay hộp 45 độ.' } }] }));
              } else {
                res.end(JSON.stringify({ model: 'gpt-4o-mini', choices: [{ message: { content: '```javascript\nstudio.addCube({name:"Box"});\n```' } }] }));
              }
            }, async (srv) => {
              const { copilot, cleanup } = await setupCopilot(mode, deps, { provider: 'openai', autoRunCode: false });
              try {
                copilot.settings.provider = 'openai';
                copilot.settings.openAiModel = 'gpt-4o-mini';
                const out = await copilot.sendPrompt('Tạo hộp gỗ');
                assert.equal(out.ok, true);
                assert.equal(srv.requests.length, 2, 'Expected initial + prose retry');
                assert.equal(srv.requests[0].body.provider, 'openai');
                assert.equal(srv.requests[1].body.provider, 'openai');
                assert.equal(srv.requests[1].body.model, 'gpt-4o-mini');
                assert.ok(!JSON.stringify(copilot.botMessages || []).includes('claude-sonnet-4-6'));
              } finally { cleanup(); }
            });
          });
        });
      },
    }),
    defineProbe({
      id: 'PRV-CFG-06', phase: '4.3.1A2', category: 'regression', expectRed: false,
      async run() {
        const sent = makeSentinels();
        await withBrowserEnv({}, async ({ localStorage: ls, sessionStorage: ss }) => {
          const dom = createSettingsPanelFixture();
          const copilot = createDomlessCopilot({ CopilotClass, provider: 'gemini' });
          copilot.badge = makeSimpleEl('span', 'copilot-badge');
          copilot._updateVisionQaToggleBtn = () => {};
          copilot._updateHumanModeToggleBtn = () => {};
          copilot.panel = dom.panel;
          copilot.settingsModal = makeSimpleEl('div', 'settings-modal');
          copilot._openSettingsModal();
          dom.selProvider.value = 'openai';
          dom.selProvider.onchange?.();
          dom.selOpenAiModel.value = 'gpt-4.1-mini';
          dom.inpByok.value = sent.byokOpenAi;
          dom.chkFailover.checked = true;
          copilot._saveSettingsFromModal();
          const rawSaved = ls.getItem('blender_ai_copilot_settings') || '';
          assert.ok(rawSaved.includes('"provider":"openai"'), 'Must persist openai in blender_ai_copilot_settings');
          assert.ok(rawSaved.includes('"openAiModel":"gpt-4.1-mini"'));
          assert.ok(rawSaved.includes('"allowAutoFailover":true'));
          assertNoSentinelLeak(rawSaved, sent, 'localStorage');
          assert.equal(ss.getItem('wbs_ai_byok_key'), null, 'Must never write legacy global wbs_ai_byok_key');
          const copilot2 = createDomlessCopilot({ CopilotClass });
          copilot2.panel = createSettingsPanelFixture().panel;
          copilot2._loadSettings();
          assert.equal(copilot2.settings.provider, 'openai');
          assert.equal(copilot2.settings.openAiModel, 'gpt-4.1-mini');
          assert.equal(copilot2.settings.allowAutoFailover, true);
          assert.equal(copilot2._getByokKey('openai'), sent.byokOpenAi);
          assert.equal(copilot2._getByokKey('gemini'), '');
        });
        deps.recordModes?.('PRV-CFG-06', ['ui']);
      },
    }),
    defineProbe({
      id: 'PRV-CFG-07', phase: '4.3.1A2', category: 'regression', expectRed: false,
      async run() {
        const executed = [];
        await withBrowserEnv({}, async () => {
          const dom = createSettingsPanelFixture();
          const copilot = createDomlessCopilot({ CopilotClass, provider: 'gemini' });
          copilot.badge = makeSimpleEl('span', 'copilot-badge');
          copilot._updateVisionQaToggleBtn = () => {};
          copilot._updateHumanModeToggleBtn = () => {};
          copilot.panel = dom.panel;
          copilot.settingsModal = makeSimpleEl('div', 'settings-modal');
          const epochBefore = copilot._userSelectionVersion || 0;
          copilot._openSettingsModal();
          dom.selProvider.value = 'openai';
          dom.selProvider.onchange?.();
          dom.selOpenAiModel.value = 'gpt-4.1-mini';
          copilot._saveSettingsFromModal();
          assert.ok((copilot._userSelectionVersion || 0) > epochBefore, 'User save must increment _userSelectionVersion');
          assert.equal(typeof copilot._applyServerConfig, 'function', 'Missing _applyServerConfig');
          copilot._applyServerConfig({
            provider: 'gemini',
            geminiModel: 'gemini-3.5-flash-lite',
            openAiModel: 'gpt-4o-mini',
            providers: {
              gemini: { available: true, serverKeysAvailable: true },
              openai: { available: true, serverKeysAvailable: true },
            },
          }, epochBefore);
          assert.equal(copilot.settings.provider, 'openai', 'Late /api/config must not clobber user provider');
          assert.equal(copilot.settings.openAiModel, 'gpt-4.1-mini', 'Late /api/config must not clobber user model');
          assert.equal(copilot.settings.allowAutoFailover, false, 'Late /api/config must never auto-enable failover');
        });
        executed.push('ui');
        const savedGemini = JSON.stringify({ provider: 'gemini', geminiModel: 'gemini-3.5-flash-lite', openAiModel: 'gpt-4o-mini', allowAutoFailover: false });
        const qModes = deps.skipBridgedMode ? ['raw'] : ['raw', 'bridged'];
        for (const mode of qModes) {
          await withBrowserEnv({
            search: '?aiProvider=openai&aiModel=gpt-4o-mini&allowAutoFailover=1',
            local: { blender_ai_copilot_settings: savedGemini },
          }, async () => {
            await withLoopbackFetch(async (req, res, state) => {
              state.requests.push({ url: req.url, headers: req.headers, body: JSON.parse(req.rawBody) });
              res.writeHead(200, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ model: 'gemini-3.5-flash-lite', choices: [{ message: { content: 'ok' } }] }));
            }, async (srv) => {
              const { copilot, cleanup } = await setupCopilot(mode, deps, {});
              try {
                copilot._loadSettings();
                assert.equal(copilot.settings.provider, 'gemini', `${mode}: URL query must not override saved provider`);
                assert.equal(copilot.settings.allowAutoFailover, false, `${mode}: URL query must never enable allowAutoFailover`);
                assert.equal(typeof copilot._applyServerConfig, 'function', 'Missing _applyServerConfig');
                copilot._applyServerConfig({
                  provider: 'openai',
                  openAiModel: 'gpt-4.1',
                  providers: { gemini: { available: true, serverKeysAvailable: true }, openai: { available: true, serverKeysAvailable: true } },
                }, 0);
                assert.equal(copilot.settings.provider, 'gemini', `${mode}: Late /api/config must not clobber persisted provider`);
                const out = await copilot.sendPrompt('Giải thích PBR');
                assert.equal(out.ok, true);
                assert.equal(srv.requests.length, 1);
                assert.equal(srv.requests[0].body.provider, 'gemini');
                assert.equal(srv.requests[0].headers['x-ai-provider-key'], undefined);
              } finally { cleanup(); }
            });
          });
          executed.push(mode);
        }
        deps.recordModes?.('PRV-CFG-07', executed);
      },
    }),
    defineProbe({
      id: 'PRV-CFG-08', phase: '4.3.1A2', category: 'regression', expectRed: false,
      async run() {
        const sent = makeSentinels();
        const executed = [];
        await withBrowserEnv({
          local: {
            blender_ai_copilot_settings: JSON.stringify({
              provider: 'motapis',
              customModel: 'claude-sonnet-4-6',
              customEndpoint: 'https://motapis.com/v1',
              openAiModel: 'claude-sonnet-4-6',
              geminiKey: sent.byokGemini,
              openAiKey: sent.byokOpenAi,
              customKey: sent.legacyMotapis,
              autoRunCode: false,
              voiceLang: 'en-US',
            }),
            wbs_ai_byok_key: sent.legacyMotapis,
            custom_key: sent.legacyMotapis,
            gemini_api_key: sent.byokGemini,
            copilot_gemini_key: sent.byokGemini,
            openai_api_key: sent.byokOpenAi,
            copilot_openai_key: sent.byokOpenAi,
            motapis_api_key: sent.legacyMotapis,
            motapis_key: sent.legacyMotapis,
            unrelated_pref: 'keep_me',
          },
          session: { wbs_ai_byok_key: sent.legacyMotapis },
        }, async ({ localStorage: ls, sessionStorage: ss }) => {
          const copilot = createDomlessCopilot({ CopilotClass });
          copilot._loadSettings();
          const snap1 = { ...copilot.settings };
          copilot._loadSettings();
          assert.deepEqual(copilot.settings, snap1, 'Migration must be idempotent');
          assert.equal(copilot.settings.provider, 'gemini');
          assert.equal(copilot.settings.openAiModel, 'gpt-4o-mini', 'Wrong-namespace openAiModel must reset to gpt-4o-mini');
          assert.equal(copilot.settings.autoRunCode, false, 'Must preserve unrelated autoRunCode');
          assert.equal(copilot.settings.voiceLang, 'en-US', 'Must preserve unrelated voiceLang');
          assert.equal(copilot.settings.allowAutoFailover, false, 'Migration must never enable failover');
          assert.equal(ls.getItem('unrelated_pref'), 'keep_me', 'Must preserve unrelated localStorage keys');
          for (const k of ['wbs_ai_byok_key', 'custom_key', 'gemini_api_key', 'copilot_gemini_key', 'openai_api_key', 'copilot_openai_key', 'motapis_api_key', 'motapis_key']) {
            assert.equal(ls.getItem(k), null, `Legacy localStorage key ${k} must be deleted`);
          }
          assert.equal(ss.getItem('wbs_ai_byok_key'), null, 'Legacy sessionStorage wbs_ai_byok_key must be deleted');
          assert.equal(copilot._getByokKey('gemini'), '', 'Must never transfer legacy key to gemini');
          assert.equal(copilot._getByokKey('openai'), '', 'Must never transfer legacy key to openai');
          assertNoSentinelLeak(ls._dump(), sent, 'localStorage after migration');
        });
        await withBrowserEnv({ local: { blender_ai_copilot_settings: '{corrupt-json', unrelated_pref: 'ok' } }, async ({ localStorage: ls }) => {
          const copilot = createDomlessCopilot({ CopilotClass });
          copilot.settings.provider = 'gemini';
          copilot._loadSettings();
          assert.equal(copilot.settings.provider, 'gemini');
          assert.equal(ls.getItem('blender_ai_copilot_settings'), '{corrupt-json', 'Corrupt JSON must remain untouched on parse failure');
          assert.equal(ls.getItem('unrelated_pref'), 'ok');
        });
        executed.push('unit');
        await withBrowserEnv({
          local: { blender_ai_copilot_settings: JSON.stringify({ provider: 'motapis', customModel: 'gpt-6-astra' }) },
        }, async () => {
          await withLoopbackFetch(async (req, res, state) => {
            state.requests.push({ body: JSON.parse(req.rawBody) });
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ model: 'gemini-3.5-flash-lite', choices: [{ message: { content: 'ok' } }] }));
          }, async (srv) => {
            const { copilot, cleanup } = await setupCopilot('raw', deps, {});
            try {
              copilot._loadSettings();
              const out = await copilot.sendPrompt('Giải thích PBR');
              assert.equal(out.ok, true);
              assert.equal(srv.requests[0].body.provider, 'gemini');
              assert.equal(srv.requests[0].body.model, 'gemini-3.5-flash-lite');
            } finally { cleanup(); }
          });
        });
        executed.push('raw');
        deps.recordModes?.('PRV-CFG-08', executed);
      },
    }),
  ];
}

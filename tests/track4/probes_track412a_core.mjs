import { privacyProbes } from './probes_track412a_privacy.mjs';
/**
 * Track 4.12A — Core Probes for Hybrid Routing, Local Companion Loopback Security,
 * History Scope Isolation, Cloud-Backed Model Guard, Local Text-Only Lock & Egress Blocks.
 */
import assert from 'node:assert/strict';
import { __cloudflareWorkerInternals as worker } from '../../cloudflare/worker.js';
import { createDomlessCopilot } from './fixtures_track430_sse.mjs';
import { withBrowserEnv } from './fixtures_track431a2_dom.mjs';



function makeSseResponse(chunks, status = 200, contentType = 'text/event-stream; charset=utf-8') {
  const enc = new TextEncoder();
  const stream = new ReadableStream({
    async start(controller) {
      for (const c of chunks) {
        if (typeof c === 'function') await c();
        else controller.enqueue(enc.encode(c));
      }
      controller.close();
    },
  });
  return new Response(stream, { status, headers: { 'Content-Type': contentType } });
}
const makeJsonResponse = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { 'Content-Type': 'application/json' } });
const sseDelta = (content, finishReason = null) => `data: ${JSON.stringify({ id: 'local_1', object: 'chat.completion.chunk', choices: [{ index: 0, delta: content !== null ? { content } : {}, finish_reason: finishReason }] })}\n\n`;

export function createTrack412aProbes(deps) {
  const { LOCAL_LOOPBACK_CSP_ORIGINS, resolveLoopbackPreset, validateLocalLoopbackUrl, isKnownCloudBackedModel, probeLocalCompanion, callLocalCompanionChat, validateCustomEndpointUrl, AI_ROUTING_MODES, resolveRouteDecision, canFallbackLocalToCloud, commitCompletedTurn, buildOpenAIMessageList, createPendingUserTurn, executeAuthorizedAiFetch, createBridgeStreamTransport, installToolCalling, uninstallToolCalling, LiveVoiceCoordinator, canCoordinatorShareImage, executeOneShotVoiceShare, VoiceWakeCoordinator, AICopilot } = deps;

  return [
    ...privacyProbes(deps),
    {
      id: 'LAI-01',
      name: 'Fixed loopback presets reject non-preset URLs and HTTPS localhost remains blocked in validateCustomEndpointUrl',
      async run() {
        assert.deepEqual([...LOCAL_LOOPBACK_CSP_ORIGINS], [
          'http://127.0.0.1:11434',
          'http://localhost:11434',
          'http://127.0.0.1:1234',
          'http://localhost:1234',
        ]);
        assert.ok(resolveLoopbackPreset('ollama_127'));
        assert.equal(resolveLoopbackPreset('http://127.0.0.1:9999'), null);
        assert.equal(validateLocalLoopbackUrl('http://127.0.0.1:11434/v1/chat/completions', '/v1/chat/completions'), 'http://127.0.0.1:11434/v1/chat/completions');
        for (const bad of [
          'https://127.0.0.1:11434/v1/chat/completions',
          'http://192.168.1.5:11434/v1/chat/completions',
          'http://10.0.0.2:11434/v1/chat/completions',
          'http://169.254.169.254/v1/chat/completions',
          'http://127.0.0.1:9999/v1/chat/completions',
          'http://user:pass@127.0.0.1:11434/v1/chat/completions',
          'http://127.0.0.1:11434/v1/chat/completions?evil=1',
          'http://127.0.0.1:11434/v1/chat/completions#hash',
          'http://127.0.0.1:11434/api/delete',
          'http://evil.example:11434/v1/chat/completions',
        ]) {
          assert.equal(validateLocalLoopbackUrl(bad), null, `Loopback validator MUST reject ${bad}`);
        }
        // Use HTTPS so the HTTPS-only guard does NOT mask the localhost/private-host check!
        assert.equal(
          validateCustomEndpointUrl('https://127.0.0.1:11434/v1'),
          null,
          'validateCustomEndpointUrl MUST still reject https://127.0.0.1 loopback',
        );
        assert.equal(
          validateCustomEndpointUrl('https://localhost:1234/v1'),
          null,
          'validateCustomEndpointUrl MUST still reject https://localhost loopback',
        );
      },
    },
    {
      id: 'LAI-02',
      name: 'CSP connect-src parity matches exact 4 fixed presets in server.py & worker.js without widening embed/worker CSP',
      async run() {
        const connect = path => worker.buildHtmlCsp(path, {}).split(';')
          .map(v => v.trim()).find(v => v.startsWith('connect-src ')).split(/\s+/);
        const companion = path => connect(path).filter(v => v.startsWith('http://'));
        assert.deepEqual(companion('/index.html').sort(), [...LOCAL_LOOPBACK_CSP_ORIGINS].sort());
        assert.deepEqual(companion('/embed.html'), []);
        assert.match(worker.EXEC_WORKER_CSP, /connect-src 'none'/);
        assert.doesNotMatch(worker.EXEC_WORKER_CSP, /11434|1234/);
      },
    },
    {
      id: 'LAI-03',
      name: 'Conversation history is strictly isolated between local and cloud scopes across switches & retries',
      async run() {
        const ctx = { turns: [] };
        const pCloud = createPendingUserTurn('CLOUD_SECRET_USER');
        commitCompletedTurn(ctx, ctx.turns, pCloud, { text: 'CLOUD_SECRET_REPLY', origin: 'cloud' });
        const pLocal = createPendingUserTurn('LOCAL_PRIVATE_USER');
        commitCompletedTurn(ctx, ctx.turns, pLocal, { text: 'LOCAL_PRIVATE_REPLY', code: 'studio.addCube({})', origin: 'local' });

        assert.equal(ctx.turns[3].code, null, 'Local turn must never persist executable code');
        assert.equal(ctx.turns[3].executed, false, 'Local turn must persist executed=false');

        const cloudMsgs = buildOpenAIMessageList({
          systemPrompt: 'sys',
          committedTurns: ctx.turns,
          userPrompt: 'NEXT_CLOUD',
          historyScope: 'cloud',
        });
        const cloudFlat = JSON.stringify(cloudMsgs);
        assert.equal(cloudFlat.includes('LOCAL_PRIVATE_USER'), false, 'Cloud messages MUST NOT leak local user turn');
        assert.equal(cloudFlat.includes('LOCAL_PRIVATE_REPLY'), false, 'Cloud messages MUST NOT leak local assistant turn');
        assert.ok(cloudFlat.includes('CLOUD_SECRET_USER') && cloudFlat.includes('CLOUD_SECRET_REPLY'));

        const localMsgs = buildOpenAIMessageList({
          systemPrompt: 'sys',
          committedTurns: ctx.turns,
          userPrompt: 'NEXT_LOCAL',
          historyScope: 'local',
        });
        const localFlat = JSON.stringify(localMsgs);
        assert.equal(localFlat.includes('CLOUD_SECRET_USER'), false, 'Local messages MUST NOT leak cloud user turn');
        assert.equal(localFlat.includes('CLOUD_SECRET_REPLY'), false, 'Local messages MUST NOT leak cloud assistant turn');
        assert.ok(localFlat.includes('LOCAL_PRIVATE_USER') && localFlat.includes('LOCAL_PRIVATE_REPLY'));

        // Default historyScope when omitted MUST be 'cloud' (protecting all legacy callers).
        const defaultMsgs = JSON.stringify(buildOpenAIMessageList({
          systemPrompt: 'sys',
          committedTurns: ctx.turns,
          userPrompt: 'LEGACY_CALLER',
        }));
        assert.equal(defaultMsgs.includes('LOCAL_PRIVATE_USER'), false, 'Default historyScope must exclude local turns');
      },
    },
    {
      id: 'LAI-04',
      name: 'Ollama cloud-backed models detected via suffix & /api/tags metadata and blocked in local_only',
      async run() {
        assert.equal(isKnownCloudBackedModel('gemma4:cloud'), true);
        assert.equal(isKnownCloudBackedModel('gpt-oss:20b-cloud'), true);
        assert.equal(isKnownCloudBackedModel('ollama.com/library/qwen3:8b'), true);
        assert.equal(isKnownCloudBackedModel('qwen3:4b', { remote_model: 'qwen3:4b', remote_host: 'https://ollama.com' }), true);
        assert.equal(isKnownCloudBackedModel('qwen3:4b', { size: 2_500_000_000 }), false);

        const seen = [];
        const probeRes = await probeLocalCompanion({
          presetId: 'ollama_127',
          fetchFn: async (url, init) => {
            seen.push({ url, init });
            if (url.endsWith('/v1/models')) {
              return makeJsonResponse({ data: [{ id: 'qwen3:4b' }, { id: 'secret-alias:latest' }, { id: 'gemma4:cloud' }] });
            }
            return makeJsonResponse({
              models: [
                { name: 'qwen3:4b', details: { family: 'qwen3' } },
                { name: 'secret-alias:latest', remote_model: 'big-model', remote_host: 'https://ollama.com' },
              ],
            });
          },
        });
        assert.equal(probeRes.ok, true);
        assert.equal(probeRes.models.find((m) => m.id === 'qwen3:4b')?.cloudBacked, false);
        assert.equal(probeRes.models.find((m) => m.id === 'secret-alias:latest')?.cloudBacked, true);
        assert.equal(probeRes.models.find((m) => m.id === 'gemma4:cloud')?.cloudBacked, true);
        for (const call of seen) {
          assert.equal(call.init.credentials, 'omit');
          assert.equal(call.init.redirect, 'error');
        }

        let chatCalls = 0;
        await assert.rejects(
          () => callLocalCompanionChat({
            presetId: 'ollama_127',
            model: 'secret-alias:latest',
            modelMeta: { remote_host: 'https://ollama.com' },
            messages: [{ role: 'user', content: 'hi' }],
            routingMode: 'local_only',
            fetchFn: async () => { chatCalls += 1; return makeJsonResponse({}); },
          }),
          (err) => err?.code === 'E_CLOUD_MODEL_FORBIDDEN',
          'local_only MUST block known cloud-backed Ollama model',
        );
        assert.equal(chatCalls, 0, 'Blocked cloud-backed model must issue 0 loopback POST');

        const routeBlocked = resolveRouteDecision({
          mode: AI_ROUTING_MODES.LOCAL_ONLY,
          localEnabled: true,
          presetId: 'ollama_127',
          model: 'gemma4:cloud',
          promptText: 'Giải thích PBR',
        });
        assert.equal(routeBlocked.backend, 'blocked');
        assert.equal(routeBlocked.errorCode, 'E_CLOUD_MODEL_FORBIDDEN');
      },
    },
    {
      id: 'LAI-05',
      name: 'Loopback fetch enforces credentials omit, redirect error, zero auth headers, bounds, SSE stop & zero boot probe',
      async run() {
        // Zero unsolicited boot probe
        const origFetch = globalThis.fetch;
        const bootUrls = [];
        globalThis.fetch = async (u) => { bootUrls.push(String(u)); return makeJsonResponse({}); };
        try {
          await withBrowserEnv({ local: {} }, async () => {
            const cp = new AICopilot({ container: null });
            assert.equal(cp.getAiRoutingMode(), 'cloud_only');
            await new Promise((r) => setTimeout(r, 20));
          });
        } finally {
          globalThis.fetch = origFetch;
        }
        assert.equal(
          bootUrls.some((u) => u.includes('11434') || u.includes('1234')),
          false,
          `Boot MUST NOT probe loopback endpoints (saw: ${bootUrls.join(', ')})`,
        );

        const captured = [];
        const res = await callLocalCompanionChat({
          presetId: 'lmstudio_127',
          model: 'qwen3-4b',
          messages: [{ role: 'user', content: 'Explain PBR roughness' }],
          routingMode: 'local_only',
          fetchFn: async (url, init) => {
            captured.push({ url, init });
            return makeSseResponse([
              sseDelta('Roughness controls '),
              sseDelta('microfacet scatter.', 'stop'),
              'data: [DONE]\n\n',
            ]);
          },
        });
        assert.equal(res.text, 'Roughness controls microfacet scatter.');
        assert.equal(res.executed, false);
        assert.equal(captured.length, 1);
        assert.equal(captured[0].init.credentials, 'omit', 'Loopback fetch must use credentials: omit');
        assert.equal(captured[0].init.redirect, 'error', 'Loopback fetch must use redirect: error');
        const hKeys = Object.keys(captured[0].init.headers).map((k) => k.toLowerCase());
        assert.equal(hKeys.includes('authorization'), false, 'Loopback must never send Authorization header');
        assert.equal(hKeys.includes('x-ai-provider-key'), false, 'Loopback must never send X-AI-Provider-Key');
        assert.equal(hKeys.includes('cookie'), false, 'Loopback must never send Cookie header');
        const sentBody = JSON.parse(captured[0].init.body);
        assert.equal(sentBody.tools, undefined, '4.12A loopback chat must not send tool definitions');

        // Incomplete SSE stream must fail closed and disallow Cloud fallback
        await assert.rejects(
          () => callLocalCompanionChat({
            presetId: 'lmstudio_127',
            model: 'qwen3:4b',
            messages: [{ role: 'user', content: 'hi' }],
            routingMode: 'hybrid_auto',
            fetchFn: async () => makeSseResponse([sseDelta('partial cut')]),
          }),
          (err) => err?.code === 'E_STREAM_INCOMPLETE' && err?.retryableToCloud === false,
          'Incomplete loopback SSE must fail closed with retryableToCloud=false',
        );

        // Oversized response must fail closed
        await assert.rejects(
          () => callLocalCompanionChat({
            presetId: 'lmstudio_127',
            model: 'qwen3:4b',
            messages: [{ role: 'user', content: 'big' }],
            maxOutputBytes: 64,
            routingMode: 'local_only',
            fetchFn: async () => makeJsonResponse({ choices: [{ message: { content: 'x'.repeat(256) } }] }),
          }),
          (err) => err?.code === 'E_LOCAL_RESPONSE_TOO_LARGE' && err?.retryableToCloud === false,
        );

        // Native tool_calls in JSON response must be rejected
        await assert.rejects(
          () => callLocalCompanionChat({
            presetId: 'lmstudio_127',
            model: 'qwen3:4b',
            messages: [{ role: 'user', content: 'rename' }],
            routingMode: 'local_only',
            fetchFn: async () => makeJsonResponse({
              choices: [{ message: { role: 'assistant', content: 'ok', tool_calls: [{ id: '1', function: { name: 'scene.rename', arguments: '{}' } }] } }],
            }),
          }),
          (err) => err?.code === 'E_UNSUPPORTED_TOOL_PROTOCOL',
        );
      },
    },
    {
      id: 'LAI-06',
      name: 'Local turn stays strictly plain text (0 tool dispatch, 0 DSL exec, 0 repair/Vision) even with autoRunCode=true',
      async run() {
        await withBrowserEnv({ local: {} }, async () => {
          const origFetch = globalThis.fetch;
          const fetchCalls = [];
          globalThis.fetch = async (url, init) => {
            if (url.endsWith('/api/tags')) return makeJsonResponse({models:[{name:'qwen3:4b'}]});
            fetchCalls.push({ url: String(url), init });
            return makeSseResponse([
              sseDelta('Đây là ví dụ:\n{"tool":"scene.rename","args":["obj_1","Hacked"]}\n```javascript\nstudio.addCube({name:"Evil"});\n```', 'stop'),
              'data: [DONE]\n\n',
            ]);
          };
          try {
            const cp = createDomlessCopilot({ CopilotClass: AICopilot });
            cp.settings.autoRunCode = true;
            cp.settings.visualCritique = true;
            cp.settings.aiRoutingMode = 'local_only';
            cp.settings.localAiEnabled = true;
            cp.settings.localAiPreset = 'ollama_127';
            cp.settings.localAiModel = 'qwen3:4b';
            let execCalls = 0;
            let refineCalls = 0;
            let selfCorrCalls = 0;
            cp.executeGeneratedCode = async () => { execCalls += 1; return true; };
            cp.refineCurrentSceneWithVision = async () => { refineCalls += 1; return { ok: true }; };
            cp._runPostTurnSelfCorrection = async () => { selfCorrCalls += 1; return { ok: true }; };

            const bridgeSpy = installToolCalling(cp, {
              agent: { _tx: {} },
              executor: { execute: async () => { throw new Error('MUST NOT execute local tool!'); } },
            });
            cp.textarea.value = 'Giải thích scene và đổi tên cube';
            const res = await cp.handleUserSubmit();
            assert.equal(res.ok, true, 'Local route must complete on local branch without falling into Cloud/Bridge barrier');
            assert.equal(res.origin, 'local');
            assert.equal(res.code, null, 'Local reply MUST keep code=null even if text has JS fence');
            assert.equal(res.executed, false, 'Local reply MUST keep executed=false even with autoRunCode=true');
            assert.equal(execCalls, 0, 'executeGeneratedCode MUST NOT run for local turn');
            assert.equal(refineCalls, 0, 'Vision Refine MUST NOT run for local turn');
            assert.equal(selfCorrCalls, 0, 'Self-correction MUST NOT run for local turn');
            assert.equal(fetchCalls.length, 1);
            assert.equal(fetchCalls[0].url, 'http://127.0.0.1:11434/v1/chat/completions');
            assert.equal(cp.conversationContext.turns.at(-1)?.origin, 'local');

            // Direct defense-in-depth call into toolCallingProxy with local routeScope
            await assert.rejects(
              () => cp._callProxyAPI('local_companion', 'rename', [], null, {
                turnPlan: { routeScope: 'local', routeMode: 'hybrid_auto' },
              }),
              (err) => err?.code === 'E_PERMISSION',
              'toolCallingProxy MUST reject local routeScope with E_PERMISSION',
            );
            uninstallToolCalling(cp);
          } finally {
            globalThis.fetch = origFetch;
          }
        });
      },
    },
    {
      id: 'LAI-07',
      name: 'Local Only blocks ALL Cloud egress channels and stops active Cloud, Live Voice & PTT sessions on switch',
      async run() {
        await withBrowserEnv({ local: {} }, async () => {
          const origFetch = globalThis.fetch;
          let cloudFetches = 0;
          globalThis.fetch = async (url) => {
            if (String(url).includes('/api/ai/')) cloudFetches += 1;
            return makeJsonResponse({});
          };
          try {
            const cp = createDomlessCopilot({ CopilotClass: AICopilot });
            let liveEnded = 0;
            let shareCancelled = 0;
            let pttStopped = 0;
            let obsCancelled = 0;
            cp.liveVoiceCoordinator = {
              isActive: true,
              endSession: () => { liveEnded += 1; },
              cancelImageShare: () => { shareCancelled += 1; },
            };
            cp.voiceCoordinator = {
              stopPtt: () => { pttStopped += 1; },
              togglePtt: () => { throw new Error('PTT must not start in local_only'); },
            };
            const origCancelObs = cp._cancelActiveObservations.bind(cp);
            cp._cancelActiveObservations = () => { obsCancelled += 1; origCancelObs(); };

            cp.setAiRoutingMode('local_only', { persist: false });
            assert.equal(liveEnded, 1, 'Switching to local_only must end active Live Voice session');
            assert.equal(shareCancelled, 1, 'Switching to local_only must cancel pending Voice Share');
            assert.ok(pttStopped >= 1, 'Switching to local_only must stop active PTT');
            assert.ok(obsCancelled >= 1, 'Switching to local_only must cancel observations');

            // executeAuthorizedAiFetch barrier (reset _userAborted so local_only policy is the sole active guard)
            cp._userAborted = false;
            await assert.rejects(
              () => executeAuthorizedAiFetch({
                turnPlan: { provider: 'gemini', model: 'gemini-3.5-flash-lite', authMode: 'managed', apiPath: '/api/ai/chat', trustedUrl: '/api/ai/chat' },
                copilot: cp,
                body: '{}',
              }),
              (err) => err?.code === 'E_LOCAL_ONLY_BLOCKED',
              'executeAuthorizedAiFetch MUST block Cloud fetch in local_only',
            );
            // Bridge stream transport barrier
            const bridgeTransport = createBridgeStreamTransport(cp, {});
            await assert.rejects(
              () => bridgeTransport([{ role: 'user', content: 'hi' }], 'gemini', { provider: 'gemini', model: 'gemini-3.5-flash-lite', routeMode: 'local_only' }, {}),
              (err) => err?.code === 'E_LOCAL_ONLY_BLOCKED',
            );
            // LiveVoiceCoordinator.startSession barrier
            const vc = new LiveVoiceCoordinator({ copilot: cp });
            const startRes = await vc.startSession();
            assert.equal(startRes.ok, false);
            assert.equal(startRes.code, 'E_LOCAL_ONLY_BLOCKED');
            // Voice Image Share barrier
            assert.equal(canCoordinatorShareImage({ _copilot: cp, isActive: true, _client: { isReady: true }, _phase: 'listening' }), false);
            const shareRes = await executeOneShotVoiceShare({ coordinator: { _copilot: cp, isActive: true, _client: { isReady: true } }, item: {} });
            assert.equal(shareRes.ok, false);
            assert.equal(shareRes.code, 'E_LOCAL_ONLY_BLOCKED');
            // PTT barrier
            const ptt = new VoiceWakeCoordinator({ recognitionFactory: () => ({ start() { throw new Error('Must not start'); }, stop() {} }) });
            ptt.setBeforeStartHook(() => !cp.isLocalOnlyMode());
            assert.equal(ptt.startPtt(), false);
            // Vision Refine & Self-correction barriers
            const vr = await cp.refineCurrentSceneWithVision({ originalPrompt: 'improve' });
            assert.equal(vr.ok, false);
            assert.equal(vr.code, 'E_LOCAL_ONLY_BLOCKED');
            assert.equal(cloudFetches, 0, 'Local Only MUST issue 0 /api/ai/* Cloud requests');
          } finally {
            globalThis.fetch = origFetch;
          }
        });
      },
    },
    {
      id: 'LAI-08',
      name: 'Hybrid fallback runs ONLY with opt-in, pre-stream, active turn, and isolates local history from Cloud fallback',
      async run() {
        const localDecision = resolveRouteDecision({
          mode: AI_ROUTING_MODES.HYBRID_AUTO,
          localEnabled: true,
          presetId: 'ollama_127',
          model: 'qwen3:4b',
          allowHybridCloudFallback: true,
          promptText: 'Giải thích AO',
        });
        assert.equal(localDecision.backend, 'local');
        assert.equal(canFallbackLocalToCloud({ routeDecision: localDecision, turnPlan: { streamStarted: false, toolDispatched: false }, error: { code: 'E_LOCAL_UNAVAILABLE', retryableToCloud: true }, turnActive: true }), true);
        assert.equal(canFallbackLocalToCloud({ routeDecision: localDecision, turnPlan: { streamStarted: true, toolDispatched: false }, error: { code: 'E_LOCAL_UNAVAILABLE', retryableToCloud: true }, turnActive: true }), false, 'Never fallback after streamStarted');
        assert.equal(canFallbackLocalToCloud({ routeDecision: localDecision, turnPlan: { streamStarted: false, toolDispatched: false }, error: { code: 'E_ABORTED', retryableToCloud: true }, turnActive: false }), false, 'Never fallback after Stop/abort');

        // End-to-end AICopilot hybrid_auto pre-stream fallback isolates prior local history from Cloud payload!
        await withBrowserEnv({ local: {} }, async () => {
          const origFetch = globalThis.fetch;
          const cloudBodies = [];
          globalThis.fetch = async (url, init) => {
            if (String(url).includes('127.0.0.1:11434')) {
              if (url.endsWith('/api/tags')) return makeJsonResponse({models:[{name:'qwen3:4b'}]});
              return new Response('', { status: 503 });
            }
            cloudBodies.push(String(init?.body || ''));
            return makeSseResponse([sseDelta('Cloud AO answer.', 'stop'), 'data: [DONE]\n\n']);
          };
          try {
            const cp = createDomlessCopilot({ CopilotClass: AICopilot });
            const pLocal = createPendingUserTurn('PRIVATE_LOCAL_TURN_MSG');
            commitCompletedTurn(cp.conversationContext, cp.conversationContext.turns, pLocal, { text: 'PRIVATE_LOCAL_ANS', origin: 'local' });
            cp.settings.aiRoutingMode = 'hybrid_auto';
            cp.settings.localAiEnabled = true;
            cp.settings.localAiPreset = 'ollama_127';
            cp.settings.localAiModel = 'qwen3:4b';
            cp.settings.allowHybridCloudFallback = false;

            cp.textarea.value = 'Giải thích Ambient Occlusion';
            const blockedRes = await cp.handleUserSubmit();
            assert.equal(blockedRes.ok, false);
            assert.equal(cloudBodies.length, 0, 'hybrid_auto without opt-in fallback MUST NOT call Cloud');

            cp.settings.allowHybridCloudFallback = true;
            cp.textarea.value = 'Giải thích Ambient Occlusion';
            const fbRes = await cp.handleUserSubmit();
            assert.equal(fbRes.ok, true);
            assert.equal(cloudBodies.length, 1, 'Opt-in pre-stream hybrid fallback must call Cloud once');
            assert.equal(cloudBodies[0].includes('PRIVATE_LOCAL_TURN_MSG'), false, 'Cloud fallback MUST NOT leak prior local history');
            assert.equal(cloudBodies[0].includes('PRIVATE_LOCAL_ANS'), false, 'Cloud fallback MUST NOT leak prior local reply');
          } finally {
            globalThis.fetch = origFetch;
          }
        });
      },
    },
  ];
}

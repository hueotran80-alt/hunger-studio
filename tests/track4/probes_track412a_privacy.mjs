// Real turn admission, with in-memory HTTP and synthetic (never live) credentials.
import assert from 'node:assert/strict';
import { createDomlessCopilot } from './fixtures_track430_sse.mjs';
import { withBrowserEnv } from './fixtures_track431a2_dom.mjs';

const model = 'example:latest';
const key = 'fixture-' + 'x'.repeat(36);
const config = {
  aiRoutingMode: 'hybrid_auto', localAiEnabled: true, localAiPreset: 'lmstudio_127',
  localAiModel: model, allowHybridCloudFallback: true,
};
function reply(content, finish_reason = 'stop') {
  return Response.json({ choices: [{ message: { content }, finish_reason }] });
}

async function scenario(AICopilot, test) {
  await withBrowserEnv({}, async () => {
    const orig = globalThis.fetch;
    try {
      const cp = createDomlessCopilot({ CopilotClass: AICopilot, autoRunCode: true });
      Object.assign(cp.settings, config);
      cp._setByokKey('openai', key);
      cp.textarea.value = 'Giải thích PBR';
      await test(cp);
    } finally { globalThis.fetch = orig; }
  });
}

export function privacyProbes({ AICopilot, resolveRouteDecision, callLocalCompanionChat,
  executeAuthorizedAiFetch, createBridgeStreamTransport }) {
  return [
    {
      id: 'LAI-09', name: 'An alias marked remote by Ollama cannot receive the prompt, including after reload',
      async run() {
        await scenario(AICopilot, async cp => {
          Object.assign(cp.settings, { aiRoutingMode: 'local_only', localAiPreset: 'ollama_127' });
          let posts = 0;
          globalThis.fetch = async (url, init) => {
            if (init.method === 'POST') { posts++; return reply('unexpected'); }
            if (url.endsWith('/v1/models')) return Response.json({ data: [{ id: model }] });
            return Response.json({ models: [{ name: model, remote_host: 'https://ollama.com' }] });
          };
          const entry = (await cp.probeLocalCompanion()).models[0];
          assert.equal(entry.cloudBacked, true);
          const route = resolveRouteDecision({ mode: 'local_only', localEnabled: true, model, modelMeta: entry });
          assert.equal(route.errorCode, 'E_CLOUD_MODEL_FORBIDDEN', 'Normalized cloudBacked flag must survive probe → route');
          for (const reload of [false,true]) {
            if (reload) cp._localModelCatalog.clear();
            cp.textarea.value = 'PRIVATE LOCAL';
            const result = await cp.handleUserSubmit();
            assert.equal(posts, 0, 'No prompt to remote alias after catalog reset');
            assert.equal(result.errorCode ?? result.code, 'E_CLOUD_MODEL_FORBIDDEN');
          }
        });
      },
    },
    {
      id: 'LAI-10', name: 'Live fallback consent, BYOK, provider, session, context and Stop survive an async boundary',
      async run() {
        for (const [name, change] of Object.entries({
          revoke: cp => { cp.settings.allowHybridCloudFallback = false; },
          removeKey: cp => cp._setByokKey('openai', ''),
          replaceKey: cp => cp._setByokKey('openai', 'replacement-' + key),
          account: cp => cp.invalidateByokSession(),
          provider: cp => { cp.settings.provider = 'gemini'; },
          context: cp => { cp._conversationEpoch++; },
          stop: cp => cp.stopGeneration(),
          localOnly: cp => cp.setAiRoutingMode('local_only', { persist: false }),
          unknown: () => { throw new TypeError('Failed to fetch'); },
          failedStream: () => new Response(new ReadableStream({
            start(c) { c.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n')); },
            pull(c) { c.error(new TypeError('network error')); },
          }), { headers: { 'Content-Type': 'text/event-stream' } }),
          postError: () => new Response('', { status: 502 }),
        })) {
          await scenario(AICopilot, async cp => {
            let cloud = 0, local = 0;
            globalThis.fetch = async (url, init) => {
              if (!String(url).includes(':1234/')) { cloud++; return reply('unexpected'); }
              local++;
              assert.ok(!JSON.stringify(init).includes(key));
              await Promise.resolve();
              return change(cp) || new Response('', { status: 503 });
            };
            const result = await cp.handleUserSubmit();
            assert.equal(local, 1, name);
            assert.equal(cloud, 0, 'No cloud dispatch after ' + name);
            assert.equal(result.ok, false, name);
            assert.equal(cp.conversationContext.turns.length, 0, name);
          });
        }
      },
    },
    {
      id: 'LAI-11', name: 'Invalid terminal stream and malformed JSON are rejected before committing history',
      async run() {
        for (const response of [
          reply('partial', 'length'), reply('partial', 'content_filter'),
          Response.json({ error: { message: 'invalid' }, choices: [{ message: { content: 'oops' } }] }),
          new Response('data: [DONE]\n\n', { headers: { 'Content-Type': 'text/event-stream' } }),
          new Response('data: {"choices":[{"delta":{"tool_calls":[{}]}}]}\n\n', { headers: { 'Content-Type': 'text/event-stream' } }),
        ]) {
          await assert.rejects(callLocalCompanionChat({
            presetId: 'lmstudio_127', model, messages: [{role:'user',content:'test'}], fetchFn: async () => response,
          }), e => /^E_(STREAM|EMPTY|UNSUPPORTED)/.test(e.code) && !e.retryableToCloud,
          'Local response must be complete, nonempty and free of native tools');
        }
      },
    },
    {
      id: 'LAI-12', name: 'Pre-stream 503 fallback keeps the original BYOK and remains a text-only answer',
      async run() {
        await scenario(AICopilot, async cp => {
          let cloud = 0, local = 0, exec = 0, cloudKey;
          cp.executeGeneratedCode = async () => { exec++; return true; };
          globalThis.fetch = async (url, init) => {
            if (String(url).includes(':1234/')) {
              local++;
              assert.ok(!JSON.stringify(init).includes(key));
              return new Response('', {status:503});
            }
            cloud++;
            cloudKey = new Headers(init.headers).get('X-AI-Provider-Key');
            return reply('```javascript\nstudio.addCube({});\n```');
          };
          const result = await cp.handleUserSubmit();
          assert.equal(exec, 0, 'Text fallback must not run DSL');
          assert.equal(local, 1);
          assert.equal(cloud, 1);
          assert.equal(cloudKey, key);
          assert.ok(result.ok && !result.executed && !result.code);
          assert.equal(cp.conversationContext.turns.at(-1).origin, 'cloud');
          cp.settings.localAiEnabled = false;
          cp.textarea.value = 'Giải thích vật liệu';
          const direct = await cp.handleUserSubmit();
          assert.equal(cloud, 2);
          assert.equal(exec, 0, 'Unconfigured companion must not escalate a question into DSL');
          assert.ok(direct.ok && !direct.executed && !direct.code);
        });
      },
    },
    {
      id: 'LAI-13', name: 'Vietnamese word boundaries do not misroute a drawing or edit as a question',
      async run() {
        for (const [text, action] of [['Vẽ hình cầu',true],['Đổi màu Cube',true],['Tóm tắt cách tạo khối',false],['Giải thích cách xoay',false],['Explain how to move',false]]) {
          const d = resolveRouteDecision({mode:'hybrid_auto',localEnabled:true,model,allowHybridCloudFallback:true,promptText:text});
          assert.equal(d.backend, action ? 'cloud':'local', text);
        }
      },
    },
    {
      id: 'LAI-14', name: 'Hybrid local plan cannot be passed to a cloud transport, including after refresh',
      async run() {
        await scenario(AICopilot, async cp => {
          let calls = 0;
          globalThis.fetch = async () => { calls++; return reply('unexpected'); };
          const turnPlan = { ...cp._createTurnExecutionPlan([]), routeScope:'local', routeMode:'hybrid_auto' };
          await assert.rejects(createBridgeStreamTransport(cp)([], 'openai', turnPlan), e => e.code === 'E_LOCAL_ONLY_BLOCKED');
          await assert.rejects(executeAuthorizedAiFetch({copilot:cp,turnPlan,body:'{}',location:window.location}), e => e.code === 'E_LOCAL_ONLY_BLOCKED');
          const plan = {
            routeMode: 'hybrid_auto', routeDecision: { fallbackFrom: 'local' },
            useCloudRoute: true, apiPath: '/api/cloud/ai/chat', authMode: 'managed',
          };
          let refresh = 0;
          const cloudClient = {
            session: { user: { id: 'test' }, accessToken: 'fixture' }, isSignedIn: () => true,
            async _ensureFresh() { refresh++; cp.settings.allowHybridCloudFallback = false; },
          };
          const request = () => executeAuthorizedAiFetch({ copilot: cp, cloudClient, turnPlan: plan, body: '{}' });
          await assert.rejects(request, e => e.code === 'E_LOCAL_CLOUD_FALLBACK_DISABLED',
            'Fallback permission must be checked again after token refresh');
          assert.equal(refresh, 1);
          cp.setAiRoutingMode('local_only', { persist: false });
          cp._userAborted = false;
          await assert.rejects(request, e => e.code === 'E_LOCAL_ONLY_BLOCKED');
          assert.equal(refresh, 1, 'Local Only must prevent even an auth refresh');
          assert.equal(calls,0);
        });
      },
    },
  ];
}

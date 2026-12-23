import assert from 'node:assert/strict';
import { makeExactSizeValidPngDataUrl } from './helpers_track49b.mjs';
import { createHost } from './fixtures_agent_integrity.mjs';
import { withBrowserEnv } from './fixtures_track431a2_dom.mjs';
import { createDomlessCopilot } from './fixtures_track430_sse.mjs';
import { installAgentOrchestrator } from '../../js/ai/agent-orchestrator.js';

export function createReviewProbes(mods, harness) {
  const { AICopilot, installToolCalling, stripImageDataFromObservation } = mods;
  const png = makeExactSizeValidPngDataUrl(300);
  return [
    {
      id: 'OBS-LIMIT', name: 'Reject oversized first geometry before topology analysis and reject unknown roles',
      async run() {
        const h = harness();
        try {
          const sc = await mods.computeSceneQualityScorecard(h.scene, { maxTopologyTriangles: 1 });
          assert.equal(sc.topology.analyzedMeshes, 0, 'First mesh must respect triangle budget');
          assert.ok(sc.truncationReasons.includes('MAX_TOPOLOGY_TRIANGLES'));
          assert.equal(mods.mapReferenceRoleToView('unknown').eligible, false);
        } finally { h.restoreDoc(); }
      },
    },
    {
      id: 'OBS-ALLOC', name: 'Canvas allocation failure must not hide helpers or leave backing stores',
      async run() {
        for (const failAt of [1, 2]) {
          const h = harness();
          try {
            const create = document.createElement;
            let n = 0;
            document.createElement = (tag) => {
              const c = create(tag);
              if (++n === failAt) c.getContext = () => null;
              return c;
            };
            await assert.rejects(async () => mods.createInspectTools(h.ctx).inspectSheet({ preset: 'turnaround' }));
            assert.ok(h.helper.visible && h.vpGhost.visible, 'Invisible helpers after allocation failure');
            assert.ok(h.state.createdCanvases.every(c => !c.width && !c.height));
          } finally { h.restoreDoc(); }
        }
      },
    },
    {
      id: 'OBS-PRIVACY', name: 'Live revocation, stale scene and embedded image errors',
      async run() {
        for (const scenario of ['off', 'stale', 'on']) {
          const prev = globalThis.window;
          const sm = { revision: 2, _sceneEpoch: 1 };
          globalThis.window = { sceneManager: sm };
          try {
            const cp = { settings: { visualCritique: true, autoRunCode: true }, _callProxyAPI() {}, _conversationEpoch: 1 };
            const requests = [];
            await installToolCalling(cp, {
              agent: {}, definitions: [{ id: 'observe.screenshot', summary: 'shot', params: [] }],
              executor: { async execute(call) {
                if (scenario === 'off') cp.settings.visualCritique = false;
                if (scenario === 'stale') sm.revision++;
                return { tool: call.tool, ok: true, data: png };
              } },
              transport: async (msgs) => {
                requests.push(JSON.stringify(msgs));
                return requests.length === 1 ? '{"tool":"observe.screenshot","args":[{}]}' : 'done';
              },
            });
            await cp._callProxyAPI('gemini', 'test', [], null, { turnPlan: {
              provider: 'gemini', model: 'gemini-3.5-flash-lite', authMode: 'managed', visualCritiqueEnabled: true,
            } });
            assert.equal(requests.length, 2);
            assert.equal(requests[1].includes(png), scenario === 'on', 'Image forwarding mismatch: ' + scenario);
          } finally { globalThis.window = prev; }
        }
        const safe = stripImageDataFromObservation({ ok: false, debug: png, error: { message: 'capture ' + png } });
        assert.ok(!JSON.stringify(safe).includes(png), 'Embedded image escaped redaction');
      },
    },
    {
      id: 'OBS-REVISION', name: 'A fresh capture after a write replaces stale pixels within the same turn',
      async run() {
        await withBrowserEnv({}, async () => {
          window.sceneManager = { revision: 1 };
          const newer = makeExactSizeValidPngDataUrl(340);
          const steps = ['observe.screenshot', 'object.create', 'observe.screenshot'];
          const requests = [];
          await mods.runToolLoop({
            messages: [{ role: 'user', content: 'observe, change, observe' }],
            catalog: { text: '', defs: new Map() },
            visionForwarding: { enabled: true },
            chat: async msgs => {
              requests.push(JSON.stringify(msgs));
              return steps.length ? JSON.stringify({ tool: steps.shift(), args: [{}] }) : 'done';
            },
            executor: { async execute({ tool }) {
              if (tool === 'object.create') {
                window.sceneManager.revision++;
                return { ok: true, tool, data: {} };
              }
              return { ok: true, tool, data: window.sceneManager.revision === 1 ? png : newer };
            } },
          });
          assert.deepEqual(requests.map(req => req.includes(png)), [false, true, false, false]);
          assert.deepEqual(requests.map(req => req.includes(newer)), [false, false, false, true]);
        });
      },
    },
    {
      id: 'OBS-REFS', name: 'Pass 2 keeps all user references and refuses late code after scene revision',
      async run() {
        await withBrowserEnv({}, async () => {
          const cp = new AICopilot();
          window.sceneManager = { revision: 1 };
          const refs = [0, 1, 2, 3].map(id => ({ id, dataUrl: png }));
          cp._captureDiagnosticSnapshot = () => ({ metrics: {}, dataUrl: png });
          let executed = false;
          cp.executeGeneratedCode = async () => { executed = true; return true; };
          cp._callWithFailover = async (_a, _b, images) => {
            assert.deepEqual(images.map(im => im.id), [0, 1, 2, 3, 'viewport_qa'], 'Lost reference images');
            window.sceneManager.revision++;
            return { code: 'studio.clearScene();' };
          };
          const res = await cp.refineCurrentSceneWithVision({ turnPlan: { provider: 'gemini', execPolicy: { allowCodeExecution: true } }, referenceImages: refs });
          assert.equal(executed, false);
          assert.equal(res.aborted, true);
        });
      },
    },
    {
      id: 'OBS-PLAN', name: 'Pass 2 must not commit a structured tool while asking for an upgrade',
      async run() {
        await withBrowserEnv({}, async () => {
          const { sm, commandRegistry, agent } = await createHost();
          const cp = createDomlessCopilot({ autoRunCode: true, CopilotClass: AICopilot });
          cp.settings.visualCritique = true;
          cp.settings.provider = 'openai';
          cp.serverCapabilities = { openai: true };
          cp._captureDiagnosticSnapshot = () => ({ dataUrl: png, metrics: {} });
          let hop = 0, requestReadOnly;
          await installAgentOrchestrator(cp, { agent, commandRegistry, maxSteps: 4, transport: async (_messages, _provider, plan) => {
            requestReadOnly = plan.execPolicy.readOnly;
            return ++hop === 1 ? JSON.stringify({ tool: 'object.create', args: [{ type: 'cube', name: 'QAAdded' }] }) : 'done';
          } });
          const depth = sm.undoStack.length;
          const res = await cp.refineCurrentSceneWithVision({ turnPlan: { provider: 'openai', execPolicy: { allowCodeExecution: true, readOnly: false } } });
          assert.equal(hop, 1, 'Pass 2 must not reenter the tool loop');
          assert.equal(requestReadOnly, true, 'Pass 2 request lost read-only policy');
          assert.equal(sm.undoStack.length, depth, 'Unexpected Pass 2 tool mutation');
          assert.equal(res.ok, false);
        });
      },
    },
  ];
}

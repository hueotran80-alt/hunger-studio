/**
 * Track 4.3.1C Bridged SSE Parity, Multi-Round/Multi-Tool Lifecycle, Abort/Timeout & Anthropic UI Probes
 * (ANT-07, ANT-08, ANT-09, ANT-10, ANT-11, ANT-12).
 */
import assert from 'node:assert/strict';
import { AICopilot as DefaultAICopilot } from '../../js/ai/ai-copilot.js';
import {
  installToolCalling as defaultInstallToolCalling,
  uninstallToolCalling as defaultUninstallToolCalling,
} from '../../js/ai/agent-tool-bridge.js';
import { defineProbe } from './probe_runner.mjs';
import { withBoundedTimeout } from './track430_harness.mjs';
import { withDomStubs } from './test_helpers.mjs';
import { createDomlessCopilot, createRealSceneHost, startSseLoopbackServer, withLoopbackFetch } from './fixtures_track430_sse.mjs';
import { withBrowserEnv, makeSimpleEl } from './fixtures_track431a2_dom.mjs';

function createAnthropicSettingsPanelFixture() {
  const byId = new Map();
  const reg = (id, tag) => { const el = makeSimpleEl(tag, id); byId.set(`#${id}`, el); return el; };
  const panel = makeSimpleEl('div', 'copilot-panel');
  const selProvider = reg('settings-provider', 'select');
  selProvider.options = [
    { value: 'gemini', disabled: false, hidden: false }, { value: 'openai', disabled: false, hidden: false },
    { value: 'anthropic', disabled: false, hidden: false }, { value: 'custom', disabled: true, hidden: true },
  ];
  const selGemini = reg('settings-gemini-model', 'select');
  selGemini.options = [{ value: 'gemini-3.5-flash-lite' }]; selGemini.value = 'gemini-3.5-flash-lite';
  const selOpenAi = reg('settings-openai-model', 'select');
  selOpenAi.options = [{ value: 'gpt-4o-mini' }]; selOpenAi.value = 'gpt-4o-mini';
  const selAnthropic = reg('settings-anthropic-model', 'select');
  selAnthropic.options = [{ value: 'claude-sonnet-4-6' }, { value: 'claude-haiku-4-5-20251001' }, { value: 'claude-opus-4-6' }];
  selAnthropic.value = 'claude-sonnet-4-6';
  const selCustom = reg('settings-custom-model', 'select'); selCustom.options = [];
  for (const id of ['group-gemini-model', 'group-openai-model', 'group-anthropic-model', 'group-custom-model', 'group-byok-key']) reg(id, 'div');
  const inpByok = reg('settings-byok-key', 'input');
  reg('settings-byok-status', 'span'); reg('settings-byok-clear', 'button'); reg('settings-allow-failover', 'input');
  panel.querySelector = (s) => byId.get(s) || null;
  return { panel, selProvider, selAnthropic, inpByok, byId };
}

function makeFakeToolAgent() {
  const log = [];
  let txCounter = 0;
  const agent = {
    scene: {
      tree: async (opts) => {
        log.push({ tool: 'scene.tree', args: [opts] });
        return { ok: true, data: { objects: ['CubeA'] } };
      },
      rename: async (id, name) => {
        txCounter += 1;
        log.push({ tool: 'scene.rename', args: [id, name] });
        return { ok: true, data: { id, name }, committedTxId: `tx_${txCounter}` };
      },
      delete: async (id) => {
        txCounter += 1;
        log.push({ tool: 'scene.delete', args: [id] });
        return { ok: true, data: { deleted: id }, committedTxId: `tx_${txCounter}` };
      },
    },
  };
  const defs = [
    { id: 'scene.tree', description: 'List scene objects', argsSchema: { prefixItems: [{ type: 'object' }], minItems: 0 } },
    { id: 'scene.rename', description: 'Rename object', argsSchema: { prefixItems: [{ type: 'string' }, { type: 'string' }], minItems: 2 } },
    { id: 'scene.delete', description: 'Delete object', requiresConfirm: true, argsSchema: { prefixItems: [{ type: 'string' }], minItems: 1 } },
  ];
  return { agent, defs, log };
}

export function createTrack431cBridgedSseProbes(deps = {}) {
  const CopilotClass = deps.AICopilot || DefaultAICopilot;
  const installBridge = deps.installToolCalling || defaultInstallToolCalling;
  const uninstallBridge = deps.uninstallToolCalling || defaultUninstallToolCalling;

  return [
    defineProbe({
      id: 'ANT-07', phase: '4.3.1C', category: 'regression', expectRed: false,
      async run() {
        // Bridged SSE text-only parity (OpenAI + Anthropic): stream=true, delta BEFORE EOF, streamStarted=true, 1 req, 2 turns, 0 replay
        let sawDeltaBeforeClose = false;
        let releaseClose = null;
        let reqCount = 0;
        const srv = await startSseLoopbackServer(async (_req, res, { body }) => {
          reqCount += 1;
          assert.equal(body?.stream, true, `ANT-07 req #${reqCount}: Bridged must send stream=true`);
          res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
          if (body.provider === 'anthropic') {
            res.write('event: message_start\ndata: {"type":"message_start","message":{"id":"m_b7","model":"claude-sonnet-4-6"}}\n\n');
            res.write('event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n');
            res.write('event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"AnthBridge1"}}\n\n');
            await new Promise((r) => { releaseClose = r; setTimeout(r, 400); });
            res.write('event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"_End"}}\n\n');
            res.write('event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n');
            res.write('event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"}}\n\n');
            res.write('event: message_stop\ndata: {"type":"message_stop"}\n\n');
          } else {
            res.write('data: {"choices":[{"delta":{"content":"OaiBridge1"}}]}\n\n');
            await new Promise((r) => { releaseClose = r; setTimeout(r, 400); });
            res.write('data: {"choices":[{"delta":{"content":"_End"}}]}\n\ndata: [DONE]\n\n');
          }
          res.end();
        });
        const host = await createRealSceneHost();
        try {
          for (const mode of ['bridged', 'raw']) {
            for (const prov of ['openai', 'anthropic']) {
              sawDeltaBeforeClose = false;
              const copilot = createDomlessCopilot({ autoRunCode: false, CopilotClass });
              copilot.settings.provider = prov;
              if (prov === 'anthropic') copilot.settings.anthropicModel = 'claude-sonnet-4-6';
              const deltas = [];
              copilot._createStreamUiController = () => ({
                hooks: {
                  onTextDelta: (d) => {
                    deltas.push(d);
                    if (!sawDeltaBeforeClose && d.includes('Bridge1')) {
                      sawDeltaBeforeClose = true;
                      releaseClose?.();
                    }
                  },
                },
                destroy() {},
              });
              await withDomStubs(async () => {
                if (mode === 'bridged') await installBridge(copilot, { agent: host.agent });
                try {
                  await withLoopbackFetch(srv.baseUrl, async () => {
                    const out = await copilot.sendPrompt('Giải thích PBR');
                    assert.equal(out.ok, true, `${mode}/${prov}: expected ok=true`);
                    const expected = prov === 'anthropic' ? 'AnthBridge1_End' : 'OaiBridge1_End';
                    assert.equal(out.explanation, expected, `${mode}/${prov}: explanation mismatch`);
                    assert.equal(deltas.join(''), expected, `${mode}/${prov}: zero duplicate delta required`);
                    assert.equal(sawDeltaBeforeClose, true, `${mode}/${prov}: first delta must arrive BEFORE stream closes`);
                    assert.equal(copilot.conversationContext.turns.length, 2, `${mode}/${prov}: must commit exactly 2 turns`);
                  });
                } finally {
                  if (mode === 'bridged') uninstallBridge(copilot);
                }
              });
            }
            deps.recordMode?.('ANT-07', mode, { evidence: true });
          }
        } finally {
          await srv.close();
          host.cleanup();
        }
      },
    }),

    defineProbe({
      id: 'ANT-08', phase: '4.3.1C', category: 'regression', expectRed: false,
      async run() {
        // Bridged SSE multi-round (tool-only hop 1 + mixed text/tool hop 2 + final answer hop 3), locked BYOK across hops, no delta replay
        const antByok = 'sk-ant-api03-BridgedLockedHopKey777';
        const { agent, defs, log } = makeFakeToolAgent();
        let hop = 0;
        const srv = await startSseLoopbackServer(async (_req, res, { body }) => {
          hop += 1;
          assert.equal(body?.stream, true, `ANT-08 hop ${hop}: must keep stream=true`);
          res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
          const text = hop === 1
            ? '```json\n{"tool":"scene.tree","args":[{"compact":true}]}\n```'
            : (hop === 2
              ? 'Đang đổi tên...\n```json\n{"tool":"scene.rename","args":["CubeA","HeroBox"]}\n```'
              : 'Hoàn tất đổi tên HeroBox.');
          res.write('event: message_start\ndata: {"type":"message_start","message":{"id":"m8","model":"claude-sonnet-4-6"}}\n\n');
          res.write('event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n');
          res.write(`event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":${JSON.stringify(text)}}}\n\n`);
          res.write('event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n');
          res.write('event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"}}\n\n');
          res.write('event: message_stop\ndata: {"type":"message_stop"}\n\n');
          res.end();
        });
        try {
          await withBrowserEnv({ origin: 'https://studio.example' }, async () => {
            const copilot = createDomlessCopilot({ autoRunCode: true, CopilotClass });
            copilot.settings.provider = 'anthropic';
            copilot.settings.anthropicModel = 'claude-sonnet-4-6';
            copilot._setByokKey('anthropic', antByok);
            const deltas = [];
            copilot._createStreamUiController = () => ({ hooks: { onTextDelta: (d) => deltas.push(d) }, destroy() {} });
            await installBridge(copilot, { agent, definitions: defs, maxSteps: 5 });
            try {
              await withLoopbackFetch(srv.baseUrl, async () => {
                const out = await copilot.sendPrompt('Kiểm tra và đổi tên hộp');
                assert.equal(out.ok, true, `ANT-08 expected ok=true, got ${JSON.stringify(out)}`);
                assert.equal(out.explanation, 'Hoàn tất đổi tên HeroBox.');
                assert.equal(out.toolCommitId, 'tx_1');
              });
            } finally { uninstallBridge(copilot); }
            assert.equal(srv.requests.length, 3, 'ANT-08 must execute 3 streamed hops');
            for (const r of srv.requests) {
              assert.equal(r.body.provider, 'anthropic', 'locked provider must stay anthropic across hops');
              assert.equal(r.body.model, 'claude-sonnet-4-6', 'locked model must stay claude-sonnet-4-6 across hops');
              assert.equal(r.headers['x-ai-provider-key'], antByok, 'locked BYOK must stay consistent across hops');
            }
            assert.equal(log.length, 2, 'must execute exactly 2 tools (zero duplicate execution)');
            const joined = deltas.join('');
            assert.equal(joined.includes('"tool":"scene.tree"'), false, 'raw JSON tool payload must not leak to UI deltas');
            assert.equal(joined.split('Đang đổi tên...').length - 1, 1, 'hop 2 text must not be replayed');
            assert.ok(joined.includes('Hoàn tất đổi tên HeroBox.'));
            assert.equal(copilot.conversationContext.turns.length, 2, 'multi-round turn must commit exactly 1 user/assistant pair');
          });
        } finally { await srv.close(); }
        deps.recordMode?.('ANT-08', 'bridged', { evidence: srv.requests.length === 3 });
      },
    }),

    defineProbe({
      id: 'ANT-09', phase: '4.3.1C', category: 'regression', expectRed: false,
      async run() {
        // Multi-tool JSON-in-content batch + pre-validation before side effects + E_MAX_STEPS fail-closed + destructive approve guard
        const { agent, defs, log } = makeFakeToolAgent();
        let phase = 0;
        const srv = await startSseLoopbackServer(async (_req, res) => {
          res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
          let txt = '';
          if (phase === 0) {
            txt = '```json\n{"tool_calls":[{"tool":"scene.tree","args":[{}]},{"tool":"scene.rename","args":["CubeA","Box2"]}]}\n```';
            phase = 1;
          } else if (phase === 1) {
            txt = 'Batch done.';
            phase = 2;
          } else if (phase === 2) {
            // Batch with 1 valid tool + 1 forbidden exec tool -> validate ALL up front -> 0 side effects!
            txt = '```json\n{"tool_calls":[{"tool":"scene.rename","args":["Box2","ShouldNotRun"]},{"tool":"exec","args":["alert(1)"]}]}\n```';
            phase = 3;
          } else {
            // Infinite tool loop -> E_MAX_STEPS must fail closed (ok=false, 0 history commit)
            txt = '```json\n{"tool":"scene.tree","args":[{}]}\n```';
          }
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: txt } }] })}\n\ndata: [DONE]\n\n`);
          res.end();
        });
        try {
          const copilot = createDomlessCopilot({ autoRunCode: true, CopilotClass });
          await withDomStubs(async () => {
            await installBridge(copilot, { agent, definitions: defs, maxSteps: 2, approve: () => false });
            try {
              await withLoopbackFetch(srv.baseUrl, async () => {
                const r1 = await copilot.sendPrompt('Chạy 2 bước');
                assert.equal(r1.ok, true);
                assert.equal(r1.explanation, 'Batch done.');
                assert.deepEqual(log.map((x) => x.tool), ['scene.tree', 'scene.rename'], 'both tools in valid batch must execute sequentially');

                const beforeBad = log.length;
                const r2 = await copilot.sendPrompt('Batch có lệnh cấm');
                assert.equal(r2.ok, false, 'invalid batch with forbidden tool must fail closed');
                assert.equal(log.length, beforeBad, 'pre-validation failure must execute 0 tools in the batch');

                const turnsBeforeMax = structuredClone(copilot.conversationContext.turns);
                const requestsBeforeMax = srv.requests.length;
                const r3 = await copilot.sendPrompt('Lặp vô hạn');
                // Check the cause first. A JSON tool reply is display-only, so bypassing
                // the step bound now produces a false success instead of a JS syntax error.
                assert.equal(r3.errorCode, 'E_MAX_STEPS', 'Tool loop must report E_MAX_STEPS before parsing or executing the last call');
                assert.equal(r3.ok, false, 'E_MAX_STEPS must NOT return ok=true fake success');
                assert.equal(srv.requests.length - requestsBeforeMax, 2, 'Exactly two model steps, no repair');
                assert.deepEqual(log.slice(beforeBad).map(x => x.tool), ['scene.tree', 'scene.tree']);
                assert.deepEqual(copilot.conversationContext.turns, turnsBeforeMax, 'E_MAX_STEPS must not commit fake assistant turn');
              });
            } finally { uninstallBridge(copilot); }
          });
        } finally { await srv.close(); }
        deps.recordMode?.('ANT-09', 'bridged', { evidence: srv.requests.length >= 4 });
      },
    }),

    defineProbe({
      id: 'ANT-10', phase: '4.3.1C', category: 'regression', expectRed: false,
      async run() {
        // Bridged SSE abort mid-stream, abort between parallel tools, credential revoke between hops, and stalled-reader timeout AFTER headers
        const antByok = 'sk-ant-api03-RevokeMidHopKey888';
        let scenario = 'mid_stream';
        let openRes = null;
        const srv = await startSseLoopbackServer(async (_req, res) => {
          res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
          if (scenario === 'mid_stream') {
            res.write('data: {"choices":[{"delta":{"content":"FirstPart"}}]}\n\n');
            openRes = res;
            return; // hold open until aborted
          }
          if (scenario === 'mid_tools') {
            res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: '```json\n{"tool_calls":[{"tool":"scene.tree","args":[{}]},{"tool":"scene.rename","args":["A","B"]}]}\n```' } }] })}\n\ndata: [DONE]\n\n`);
            res.end();
            return;
          }
          if (scenario === 'revoke_hop') {
            const hopTxt = '```json\n{"tool":"scene.tree","args":[{}]}\n```';
            res.write('event: message_start\ndata: {"type":"message_start","message":{"id":"m10r","model":"claude-sonnet-4-6"}}\n\n');
            res.write('event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n');
            res.write(`event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":${JSON.stringify(hopTxt)}}}\n\n`);
            res.write('event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n');
            res.write('event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"}}\n\n');
            res.write('event: message_stop\ndata: {"type":"message_stop"}\n\n');
            res.end();
            return;
          }
          if (scenario === 'stalled_after_headers') {
            res.write(': keepalive\n\n');
            openRes = res;
            return; // never finishes -> must hit body read timeout!
          }
        });
        try {
          await withBrowserEnv({ origin: 'https://studio.example' }, async () => {
            const { agent: a1, defs } = makeFakeToolAgent();
            const c1 = createDomlessCopilot({ autoRunCode: true, CopilotClass });
            const c2 = createDomlessCopilot({ autoRunCode: true, CopilotClass });
            const c3 = createDomlessCopilot({ autoRunCode: true, CopilotClass });
            const c4 = createDomlessCopilot({ autoRunCode: true, CopilotClass });
            // 1. Mid-stream abort
            c1._createStreamUiController = () => ({
              hooks: { onTextDelta: () => { c1.stopGeneration(); } },
              destroy() {},
            });
            await installBridge(c1, { agent: a1, definitions: defs });
            try {
              await withLoopbackFetch(srv.baseUrl, async () => {
                let r1;
                try {
                  r1 = await withBoundedTimeout(c1.sendPrompt('Giải thích PBR'), 1200, 'mid-stream abort hung or never received onTextDelta');
                } catch (e) { assert.fail(e.message); }
                assert.equal(r1.ok, false, 'mid-stream abort must return ok=false');
                assert.equal(r1.aborted, true, 'mid-stream abort must set aborted=true');
              });
            } finally { uninstallBridge(c1); openRes?.end(); openRes = null; }
            assert.equal(c1.conversationContext.turns.length, 0);

            // 2. Abort between 2 parallel tools -> 2nd tool MUST NOT run
            scenario = 'mid_tools';
            const ranTools = [];
            const a2 = {
              scene: {
                tree: async () => { ranTools.push('tree'); c2.stopGeneration(); return { ok: true, data: {} }; },
                rename: async () => { ranTools.push('rename'); return { ok: true, data: {} }; },
              },
            };
            await installBridge(c2, { agent: a2, definitions: defs });
            try {
              await withLoopbackFetch(srv.baseUrl, async () => {
                const r2 = await c2.sendPrompt('Chạy 2 công cụ');
                assert.equal(r2.ok, false);
                assert.equal(r2.aborted, true);
              });
            } finally { uninstallBridge(c2); }
            assert.deepEqual(ranTools, ['tree'], 'abort between tools must skip remaining tools');

            // 3. BYOK revoke between hop 1 and hop 2 -> hop 2 sends 0 fetch
            scenario = 'revoke_hop';
            c3.settings.provider = 'anthropic';
            c3._setByokKey('anthropic', antByok);
            const reqBeforeRevoke = srv.requests.length;
            let revokeRan = false;
            const a3 = {
              scene: {
                tree: async () => { revokeRan = true; c3._setByokKey('anthropic', ''); return { ok: true, data: {} }; },
              },
            };
            await installBridge(c3, { agent: a3, definitions: defs });
            try {
              await withLoopbackFetch(srv.baseUrl, async () => {
                const r3 = await c3.sendPrompt('Kiểm tra cảnh');
                assert.equal(r3.ok, false, 'revoked BYOK between hops must fail closed');
              });
            } finally { uninstallBridge(c3); }
            assert.equal(revokeRan, true, 'hop 1 tool must run and revoke Anthropic BYOK before hop 2');
            assert.equal(srv.requests.length - reqBeforeRevoke, 1, 'hop 2 after BYOK revoke must trigger 0 fetch');

            // 4. Stalled reader timeout AFTER headers (short transportTimeoutMs proves timer stays active through body read!)
            scenario = 'stalled_after_headers';
            await installBridge(c4, { agent: a1, definitions: defs, transportTimeoutMs: 80 });
            try {
              await withLoopbackFetch(srv.baseUrl, async () => {
                const t0 = Date.now();
                let r4;
                try {
                  r4 = await withBoundedTimeout(c4.sendPrompt('Giải thích'), 1200, 'stalled body timeout did not fire after headers');
                } catch (e) {
                  assert.fail(e.message);
                }
                assert.equal(r4.ok, false, 'stalled body after headers must time out');
                assert.ok(Date.now() - t0 < 1200, 'timeout must fire promptly while reading body');
              });
            } finally { uninstallBridge(c4); openRes?.end(); openRes = null; }
          });
        } finally { await srv.close(); }
        deps.recordMode?.('ANT-10', 'bridged', { evidence: srv.requests.length >= 4 });
      },
    }),

    defineProbe({
      id: 'ANT-11', phase: '4.3.1C', category: 'regression', expectRed: false,
      async run() {
        // Bridged SSE upstream error after partial delta & truncated stream -> 0 tool exec, 0 commit, 0 local fallback, 0 retry
        // AND hop 2 error after hop 1 tool executed -> 0 tool replay, 0 commit, 0 local fallback
        let caseIdx = 0;
        const srv = await startSseLoopbackServer(async (_req, res) => {
          res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
          if (caseIdx === 0) {
            // Partial JSON tool call + finish_reason=length -> MUST NOT execute tool!
            res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: '```json\n{"tool":"scene.rename","args":["A","B"]}\n```' }, finish_reason: 'length' }] })}\n\ndata: [DONE]\n\n`);
          } else if (caseIdx === 1) {
            // Keepalive byte-1 + mid-stream error (0 text deltas -> proves byte-1 streamStarted=true!)
            res.write(': keepalive\n\nevent: error\ndata: {"error":{"message":"mid_stream_boom"}}\n\n');
          } else if (caseIdx === 2) {
            // Hop 1 valid tool call -> hop 2 stream interrupted
            res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: '```json\n{"tool":"scene.rename","args":["A","B"]}\n```' } }] })}\n\ndata: [DONE]\n\n`);
            caseIdx = 3;
          } else {
            res.write('data: {"choices":[{"delta":{"content":"hop2 partial"}}]}\n\n');
            // EOF without [DONE] -> incomplete!
          }
          res.end();
        });
        try {
          const { agent, defs, log } = makeFakeToolAgent();
          const copilot = createDomlessCopilot({ autoRunCode: true, CopilotClass });
          let codeExecs = 0;
          copilot.executeGeneratedCode = async () => { codeExecs += 1; return true; };
          await withDomStubs(async () => {
            await installBridge(copilot, { agent, definitions: defs });
            try {
              await withLoopbackFetch(srv.baseUrl, async () => {
                caseIdx = 0;
                const observedPlans = [];
                const origCreatePlan = copilot._createTurnExecutionPlan.bind(copilot);
                copilot._createTurnExecutionPlan = (...a) => { const p = origCreatePlan(...a); observedPlans.push(p); return p; };
                const r0 = await copilot.sendPrompt('Tạo cái bàn');
                assert.equal(r0.ok, false, 'truncated Bridged SSE must fail closed');
                assert.equal(log.length, 0, 'truncated Bridged SSE must execute 0 tools');
                assert.equal(codeExecs, 0, 'truncated Bridged SSE must NOT fall back to local-3d');
                caseIdx = 1;
                const r1 = await copilot.sendPrompt('Tạo cái bàn');
                assert.equal(r1.ok, false, 'mid-stream error Bridged SSE must fail closed');
                assert.equal(observedPlans[1]?.streamStarted, true, 'byte-1 keepalive must set plan.streamStarted=true before any text delta');
                assert.equal(log.length, 0);
                assert.equal(codeExecs, 0);

                caseIdx = 2;
                const r2 = await copilot.sendPrompt('Tạo cái bàn');
                assert.equal(r2.ok, false, 'hop 2 incomplete SSE after hop 1 tool must fail closed');
                assert.equal(log.length, 1, 'hop 1 tool must execute exactly once and never replay');
                assert.equal(codeExecs, 0, 'must not trigger local-3d fallback after tool dispatch');
                assert.equal(copilot.conversationContext.turns.length, 0, 'failed turns must commit 0 history');
              });
            } finally { uninstallBridge(copilot); }
          });
        } finally { await srv.close(); }
        deps.recordMode?.('ANT-11', 'bridged', { evidence: srv.requests.length === 4 });
      },
    }),

    defineProbe({
      id: 'ANT-12', phase: '4.3.1C', category: 'regression', expectRed: false,
      async run() {
        // UI settings modal selects Anthropic + saves session-scoped BYOK + reload preserves choice + logout revokes key
        const antByok = 'sk-ant-api03-UiModalSessionKey12345';
        await withBrowserEnv({ origin: 'https://studio.example' }, async () => {
          const dom = createAnthropicSettingsPanelFixture();
          const copilot = createDomlessCopilot({ autoRunCode: false, CopilotClass });
          copilot.panel = dom.panel;
          copilot.badge = makeSimpleEl('span', 'copilot-badge');
          copilot.settingsModal = makeSimpleEl('div', 'settings-modal');
          copilot._updateVisionQaToggleBtn = () => {};
          copilot._updateHumanModeToggleBtn = () => {};
          copilot._openSettingsModal();
          dom.selProvider.value = 'anthropic';
          dom.selProvider.onchange?.();
          assert.equal(dom.byId.get('#group-anthropic-model').style.display, 'flex', 'UI must show Anthropic model selector');
          dom.selAnthropic.value = 'claude-haiku-4-5-20251001';
          dom.inpByok.value = antByok;
          copilot._saveSettingsFromModal();
          assert.equal(copilot.settings.provider, 'anthropic');
          assert.equal(copilot.settings.anthropicModel, 'claude-haiku-4-5-20251001');
          assert.equal(copilot._getByokKey('anthropic'), antByok, 'Anthropic BYOK must be stored in session scope');
          assert.equal(dom.inpByok.value, '', 'UI modal must clear raw BYOK input after save');
          assert.equal(globalThis.localStorage.getItem('blender_ai_copilot_settings').includes(antByok), false, 'localStorage must never contain Anthropic BYOK');

          // Reload preserves provider/model + session BYOK
          const c2 = createDomlessCopilot({ autoRunCode: false, CopilotClass });
          // Run the deferred config read inside this fixture, never in the next probe.
          const idle = Object.getOwnPropertyDescriptor(globalThis, 'requestIdleCallback');
          Object.defineProperty(globalThis, 'requestIdleCallback', { configurable: true, value: cb => cb() });
          try { c2._loadSettings(); } finally {
            if (idle) Object.defineProperty(globalThis, 'requestIdleCallback', idle);
            else delete globalThis.requestIdleCallback;
          }
          assert.equal(c2.settings.provider, 'anthropic', 'reload must keep anthropic provider');
          assert.equal(c2.settings.anthropicModel, 'claude-haiku-4-5-20251001', 'reload must keep anthropicModel');
          assert.equal(c2._getByokKey('anthropic'), antByok);

          // Logout invalidates Anthropic BYOK
          c2.invalidateByokSession();
          assert.equal(c2._getByokKey('anthropic'), '', 'logout/invalidate must clear Anthropic BYOK');
        });
        deps.recordMode?.('ANT-12', 'ui', { evidence: true });
      },
    }),
  ];
}

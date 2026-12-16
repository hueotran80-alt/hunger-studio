/**
 * Track 4.3.0 Chat Isolation, Concurrency Lifecycle & Positive Controls.
 *
 * Strictly separates:
 *  - Raw AICopilot vs bridged AICopilot (installToolCalling as in js/app.js:747)
 *  - Real SceneManager + AgentAPI + CommandRegistry + StudioBridge flows
 *  - Normal Stop unwind vs permanently stuck Stop vs preventive A/B guard contract
 *  - Static SKILL.md check vs runtime RED-09c
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { installToolCalling, uninstallToolCalling } from '../js/ai/agent-tool-bridge.js';
import { defineProbe, runProbes, formatSummary, parseCliArgs } from './track4/probe_runner.mjs';
import { ROOT, withDomStubs } from './track4/test_helpers.mjs';
import {
  createBarrier,
  startSseLoopbackServer,
  createRealSceneHost,
  createDomlessCopilot,
  withLoopbackFetch,
} from './track4/fixtures_track430_sse.mjs';

const PROBES = [
  defineProbe({
    id: 'CHAT-SSE-01',
    phase: '4.3.0',
    category: 'sse_positive_control',
    expectRed: false,
    async run() {
      const token1SeenBarrier = createBarrier();
      let token1BeforeClose = false;
      const srv = await startSseLoopbackServer(async (_req, res) => {
        res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
        res.write('data: {"model":"gpt-4o-mini","choices":[{"delta":{"content":"Xin chào "}}]}\n\n');
        await token1SeenBarrier.promise;
        res.write('data: {"choices":[{"delta":{"content":"Studio"}}]}\n\ndata: [DONE]\n\n');
        res.end();
      });

      const copilot = createDomlessCopilot();
      const deltas = [];
      try {
        await withLoopbackFetch(srv.baseUrl, async () => {
          const out = await copilot._callProxyAPI('openai', 'hello', [], {
            onTextDelta: (d) => {
              deltas.push(d);
              if (d === 'Xin chào ') {
                token1BeforeClose = srv.resCloseEvents.length === 0;
                token1SeenBarrier.resolve();
              }
            },
          });
          assert.equal(token1BeforeClose, true, 'First token must arrive at UI callback before server closes SSE stream');
          assert.equal(out.explanation, 'Xin chào Studio');
          assert.equal(out._streamed, true);
          assert.equal(srv.requests[0].body.stream, true);
        });
      } finally {
        await srv.close();
      }
      assert.equal(srv.activeSocketCount, 0);
      assert.equal(deltas.join(''), 'Xin chào Studio');
    },
  }),

  defineProbe({
    id: 'CHAT-SSE-02',
    phase: '4.3.0',
    category: 'integration_bug',
    expectRed: true,
    expectedFailureMatch: /installToolCalling stripped SSE/,
    async run() {
      const srv = await startSseLoopbackServer(async (_req, res) => {
        res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
        res.write('data: {"choices":[{"delta":{"content":"Streamed"}}]}\n\ndata: [DONE]\n\n');
        res.end();
      });
      const host = await createRealSceneHost();
      const copilot = createDomlessCopilot({ autoRunCode: false });
      const deltas = [];
      copilot._createStreamUiController = () => ({
        hooks: { onTextDelta: (d) => deltas.push(d) },
        destroy() {},
      });
      try {
        await withDomStubs(async () => {
          await installToolCalling(copilot, { agent: host.agent });
          await withLoopbackFetch(srv.baseUrl, async () => {
            try {
              await copilot.sendPrompt('hello');
            } catch {}
          });
        });
        assert.equal(srv.requests[0]?.body?.stream, true, 'installToolCalling stripped SSE stream: true');
        assert.ok(deltas.length > 0, 'installToolCalling stripped SSE onTextDelta');
      } finally {
        uninstallToolCalling(copilot);
        await srv.close();
        host.cleanup();
      }
    },
  }),

  defineProbe({
    id: 'CHAT-ISO-01',
    phase: '4.3.0',
    category: 'chat_isolation',
    expectRed: false,
    async run() {
      const srv = await startSseLoopbackServer(async (_req, res) => {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({
          choices: [{
            message: {
              content: 'Here is a cube:\n```javascript\nstudio.addCube({ name: "RawChatCube" });\n```',
            },
          }],
        }));
      });
      const host = await createRealSceneHost({ withCube: true });
      const copilot = createDomlessCopilot({ autoRunCode: false });
      copilot.studio = host.studio;
      const epochBefore = host.sm._sceneEpoch;
      try {
        await withDomStubs(async () => {
          globalThis.window.sceneManager = host.sm;
          globalThis.window.scene = host.scene;
          globalThis.window.studio = host.studio;
          await withLoopbackFetch(srv.baseUrl, async () => {
            const res = await copilot.sendPrompt('explain adding a cube');
            assert.equal(res.ok, true);
            assert.match(res.code || '', /studio\.addCube/);
            assert.equal(host.sm.objects.size, 1, 'autoRunCode=false without bridge must not mutate SceneManager');
            assert.equal(host.sm.undoStack.length, 0);
            assert.equal(host.sm._sceneEpoch, epochBefore);
            assert.equal(copilot._lastExecutionError, null);

            // Contrast: raw AICopilot with autoRunCode=true attempts executeGeneratedCode (reaches CopilotRuntime).
            copilot.settings.autoRunCode = true;
            const resAuto = await copilot.sendPrompt('add cube now');
            assert.equal(resAuto.ok, true);
            assert.ok(copilot._lastExecutionError !== null || host.sm.objects.size >= 1,
              'autoRunCode=true must enter executeGeneratedCode path');
          });
        });
      } finally {
        await srv.close();
        host.cleanup();
      }
    },
  }),

  defineProbe({
    id: 'CHAT-ISO-02',
    phase: '4.3.0',
    category: 'chat_isolation',
    expectRed: true,
    expectedFailureMatch: /autoRunCode=false did not prevent AgentToolBridge/,
    async run() {
      const host = await createRealSceneHost({ withCube: true });
      const copilot = createDomlessCopilot({ autoRunCode: false });
      const toolEvents = [];
      let approveMode = 'deny';
      let step = 0;

      // Mirror app.js:747-789 approve + onConfirmedDestructive against real SceneManager.
      const onConfirmedDestructive = async (tool, args = []) => {
        if (tool === 'scene.clear') {
          host.studio.clearScene();
          if (copilot.conversationContext) {
            copilot.conversationContext.createdObjects = [];
            copilot.conversationContext.lastModelType = null;
          }
          return { cleared: true };
        }
        if (tool === 'scene.delete' && args[0]) {
          const targetId = String(args[0]);
          const obj = [...host.sm.objects.values()].find(
            (o) => o?.userData?.agentId === targetId || o?.uuid === targetId || o?.name === targetId,
          );
          if (obj) {
            host.sm.removeObject(obj, true, false);
            return { agentId: targetId, deleted: true };
          }
        }
        return null;
      };

      try {
        await withDomStubs(async () => {
          await installToolCalling(copilot, {
            agent: host.agent,
            approve: () => approveMode === 'allow',
            onConfirmedDestructive,
            onEvent: (ev) => {
              if (ev.type === 'tool') toolEvents.push(ev.result);
            },
            transport: async () => {
              step += 1;
              if (step === 1) return '```json\n{"tool":"scene.tree","args":[{"compact":true}]}\n```';
              if (step === 2) return `\`\`\`json\n{"tool":"scene.rename","args":["${host.cubeId}","BridgeMutatedCube"]}\n\`\`\``;
              if (step === 3) return `\`\`\`json\n{"tool":"scene.delete","args":["${host.cubeId}"]}\n\`\`\``;
              if (step === 4) {
                approveMode = 'allow';
                return `\`\`\`json\n{"tool":"scene.delete","args":["${host.cubeId}"]}\n\`\`\``;
              }
              return 'Tools finished.';
            },
          });

          const res = await copilot.sendPrompt('inspect, rename and delete cube');
          assert.equal(res.ok, true);
        });

        assert.equal(toolEvents.length, 4);
        assert.equal(toolEvents[0].tool, 'scene.tree');
        assert.equal(toolEvents[0].ok, true);
        assert.equal(toolEvents[1].tool, 'scene.rename');
        assert.equal(toolEvents[1].ok, true);
        assert.equal(host.cube.name, 'BridgeMutatedCube');
        assert.equal(toolEvents[2].tool, 'scene.delete');
        assert.equal(toolEvents[2].error?.code, 'E_CONFIRM_REQUIRED');
        assert.equal(toolEvents[3].tool, 'scene.delete');
        assert.equal(toolEvents[3].ok, true);
        assert.equal(host.sm.objects.size, 0);

        const mutatedByBridge = host.cube.name === 'BridgeMutatedCube' && host.sm.objects.size === 0;
        assert.equal(
          mutatedByBridge,
          false,
          'autoRunCode=false did not prevent AgentToolBridge from mutating and deleting via real SceneManager',
        );
      } finally {
        uninstallToolCalling(copilot);
        host.cleanup();
      }
    },
  }),

  defineProbe({
    id: 'CHAT-MCP-01',
    phase: '4.3.0',
    category: 'mcp_isolation',
    expectRed: false,
    async run() {
      const streamEntered = createBarrier();
      const releaseChat = createBarrier();
      const srv = await startSseLoopbackServer(async (_req, res) => {
        res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
        res.write('data: {"choices":[{"delta":{"content":"Chat "}}]}\n\n');
        streamEntered.resolve();
        await releaseChat.promise;
        res.write('data: {"choices":[{"delta":{"content":"Done"}}]}\n\ndata: [DONE]\n\n');
        res.end();
      });

      const host = await createRealSceneHost({ withCube: true });
      const copilot = createDomlessCopilot({ autoRunCode: false });
      try {
        await withDomStubs(async () => {
          globalThis.window.commandRegistry = host.commandRegistry;
          globalThis.window.sceneManager = host.sm;
          await withLoopbackFetch(srv.baseUrl, async () => {
            const beforeScene = await host.bridge.handleRequest({ action: 'get_scene' });
            assert.equal(beforeScene.success, true);
            assert.equal(beforeScene.scene.totalObjects, 1);

            const chatPromise = copilot.sendPrompt('chat question');
            await streamEntered.promise;

            const midRename = await host.bridge.handleRequest({
              action: 'agent',
              method: 'scene.rename',
              args: [host.cubeId, 'McpRenamedMidChat'],
            });
            assert.equal(midRename.ok, true);
            assert.equal(host.cube.name, 'McpRenamedMidChat');

            releaseChat.resolve();
            const chatRes = await chatPromise;
            assert.equal(chatRes.ok, true);

            const afterScene = await host.bridge.handleRequest({ action: 'get_scene' });
            assert.equal(afterScene.scene.objects[0].name, 'McpRenamedMidChat');
          });
        });
      } finally {
        releaseChat.resolve();
        await srv.close();
        host.cleanup();
      }
    },
  }),

  defineProbe({
    id: 'CHAT-CONC-01a',
    phase: '4.3.0',
    category: 'concurrency_lifecycle',
    expectRed: false,
    async run() {
      const aArrived = createBarrier();
      let reqN = 0;
      const srv = await startSseLoopbackServer(async (_req, res) => {
        reqN += 1;
        if (reqN === 1) {
          aArrived.resolve();
          // Request A stays open until client aborts.
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ message: { content: 'Response_B' } }] }));
      });
      const copilot = createDomlessCopilot();
      try {
        await withLoopbackFetch(srv.baseUrl, async () => {
          const pA = copilot.sendPrompt('A');
          await aArrived.promise;
          copilot.stopGeneration();

          // While A has not finished unwinding, B is guarded.
          const duringUnwind = await copilot.sendPrompt('B_early');
          assert.equal(duringUnwind.ok, false);
          assert.match(duringUnwind.error, /already in progress/);

          const resA = await pA;
          assert.equal(resA.aborted, true);

          // After A settles cleanly, B succeeds normally.
          const resB = await copilot.sendPrompt('B_after_settle');
          assert.equal(resB.ok, true);
          assert.equal(resB.explanation, 'Response_B');
        });
      } finally {
        await srv.close();
      }
    },
  }),

  defineProbe({
    id: 'CHAT-CONC-01b',
    phase: '4.3.0',
    category: 'concurrency_lifecycle',
    expectRed: true,
    expectedFailureMatch: /Stop stuck blocked subsequent sendPrompt/,
    async run() {
      const proxyEntered = createBarrier();
      const stuckBarrier = createBarrier();
      const copilot = createDomlessCopilot();
      copilot._callProxyAPI = () => {
        proxyEntered.resolve();
        return stuckBarrier.promise;
      };
      try {
        const pA = copilot.sendPrompt('A_stuck');
        await proxyEntered.promise;
        copilot.stopGeneration();
        const resB = await copilot.sendPrompt('B_blocked');
        assert.equal(resB.ok, true, `Stop stuck blocked subsequent sendPrompt: ${resB.error}`);
        stuckBarrier.resolve({ explanation: 'released', code: null });
        await pA;
      } finally {
        stuckBarrier.resolve({ explanation: 'released', code: null });
      }
    },
  }),

  defineProbe({
    id: 'CHAT-CONC-02',
    phase: '4.3.0',
    category: 'preventive',
    expectRed: true,
    expectedFailureMatch: /preventive: no per-request generation token/,
    async run() {
      // Preventive contract for 4.3.2: NOT enforced by current production (must NOT report PASS).
      const copilot = createDomlessCopilot();
      assert.equal(
        '_activeRequestId' in copilot || '_generationToken' in copilot,
        true,
        'preventive: no per-request generation token guard on AICopilot yet',
      );
    },
  }),

  defineProbe({
    id: 'POS-CTRL-01',
    phase: '4.3.0',
    category: 'positive_control',
    expectRed: false,
    async run() {
      // Positive control for RED-09a replacement: undo through external_mcp policy & real StudioBridge.
      const host = await createRealSceneHost({ withCube: true });
      try {
        await withDomStubs(async () => {
          globalThis.window.commandRegistry = host.commandRegistry;
          globalThis.window.sceneManager = host.sm;

          await host.commandRegistry.invokeTool(
            'scene.rename',
            [host.cubeId, 'BeforeUndoName'],
            { caller: 'external_mcp', enforcePolicy: true },
          );
          assert.equal(host.cube.name, 'BeforeUndoName');

          const undoDirect = await host.commandRegistry.invokeTool(
            'undo',
            [],
            { caller: 'external_mcp', enforcePolicy: true },
          );
          assert.equal(undoDirect.ok, true);
          assert.equal(host.cube.name, 'ExistingCube', 'CommandRegistry external_mcp undo reverted name');

          await host.bridge.handleRequest({
            action: 'agent',
            method: 'scene.rename',
            args: [host.cubeId, 'BridgeRename'],
          });
          assert.equal(host.cube.name, 'BridgeRename');

          const undoBridge = await host.bridge.handleRequest({
            action: 'agent',
            method: 'undo',
            args: [],
          });
          assert.equal(undoBridge.ok, true);
          assert.equal(host.cube.name, 'ExistingCube', 'StudioBridge undo reverted name');
        });
      } finally {
        host.cleanup();
      }
    },
  }),

  defineProbe({
    id: 'POS-CTRL-02',
    phase: '4.3.0',
    category: 'positive_control',
    expectRed: false,
    async run() {
      // Positive control for RED-09b replacement: raw _callProxyAPI preserves stream: true & SSE hooks.
      const srv = await startSseLoopbackServer(async (_req, res) => {
        res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
        res.write('data: {"choices":[{"delta":{"content":"Streamed"}}]}\n\ndata: [DONE]\n\n');
        res.end();
      });
      const copilot = createDomlessCopilot();
      const deltas = [];
      try {
        await withLoopbackFetch(srv.baseUrl, async () => {
          const out = await copilot._callProxyAPI('openai', 'hi', [], {
            onTextDelta: (d) => deltas.push(d),
          });
          assert.equal(srv.requests[0].body.stream, true);
          assert.equal(out.explanation, 'Streamed');
          assert.deepEqual(deltas, ['Streamed']);
        });
      } finally {
        await srv.close();
      }
    },
  }),

  defineProbe({
    id: 'STAT-SKILL-01',
    phase: '4.3.0',
    category: 'static_only',
    expectRed: false,
    run() {
      // Static file presence only; does NOT prove runtime discovery or resolve RED-09c.
      for (const name of ['hunger-camera-look', 'hunger-parametric-cad', 'hunger-surface-pbr']) {
        const p = path.join(ROOT, '.agents', 'skills', name, 'SKILL.md');
        assert.ok(fs.existsSync(p), `Missing static skill file ${p}`);
        assert.ok(fs.statSync(p).size > 500, `Unexpectedly small skill file ${p}`);
      }
    },
  }),
];

const cli = parseCliArgs(process.argv.slice(2));
const report = await runProbes(PROBES, cli);
console.log('=== Track 4.3.0 Chat Isolation, Concurrency & Positive Controls ===');
console.log(formatSummary(report));

if (report.exitCode !== 0) {
  console.error('FAIL: Track 4.3.0 chat isolation suite had unexpected failures/errors/passes.');
  process.exit(1);
}
assert.equal(report.counts.ERROR, 0);
assert.equal(report.counts.FAIL, 0);
if (cli.mode === 'baseline') {
  assert.equal(report.counts.UNEXPECTED_PASS, 0);
}

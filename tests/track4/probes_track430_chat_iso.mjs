/**
 * Track 4.3.0.1 Chat Integration, Isolation & Mid-Stream MCP Probes.
 * Split from probes_track430_chat.mjs to stay comfortably <= 500 lines.
 */
import assert from 'node:assert/strict';
import { installToolCalling, uninstallToolCalling } from '../../js/ai/agent-tool-bridge.js';
import { withDomStubs } from './test_helpers.mjs';
import {
  createBarrier,
  waitSettledWithin,
  startSseLoopbackServer,
  createRealSceneHost,
  createDomlessCopilot,
  withLoopbackFetch,
} from './fixtures_track430_sse.mjs';
import {
  defineTrack430Probe,
  createCharacterizedFailure,
  strictExpectedMatch,
  assertDispatchedLoopback,
  withBoundedTimeout,
  settleAndAssertClean,
} from './track430_harness.mjs';

export function createTrack430ChatIsoProbes(deps = {}) {
  const CopilotClass = deps.AICopilot || undefined;
  const installBridge = deps.installToolCalling || installToolCalling;

  return [
    defineTrack430Probe({
      id: 'CHAT-SSE-01',
      phase: '4.3.0',
      suite: 'chat',
      category: 'sse_positive_control',
      classification: 'runtime',
      expectRed: false,
      async run() {
        const origFetch = globalThis.fetch;
        const origWindow = globalThis.window;
        const token1Seen = createBarrier();
        let token1BeforeClose = false;
        let secondSent = false;
        const srv = await startSseLoopbackServer(async (_req, res) => {
          res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
          res.write('data: {"model":"gpt-4o-mini","choices":[{"delta":{"content":"Xin chào "}}]}\n\n');
          await waitSettledWithin(token1Seen.promise, 1000);
          secondSent = true;
          res.write('data: {"choices":[{"delta":{"content":"Studio"}}]}\n\ndata: [DONE]\n\n');
          res.end();
        });

        const copilot = createDomlessCopilot({ CopilotClass });
        const deltas = [];
        try {
          await withLoopbackFetch(srv.baseUrl, async () => {
            const out = await withBoundedTimeout(
              copilot._callProxyAPI('openai', 'hello', [], {
                onTextDelta: (d) => {
                  deltas.push(d);
                  if (d === 'Xin chào ') {
                    token1BeforeClose = !secondSent && srv.resCloseEvents.length === 0;
                    token1Seen.resolve();
                  }
                },
              }),
              1500,
              'CHAT-SSE-01 _callProxyAPI exceeded watchdog',
            );
            assert.equal(token1BeforeClose, true, 'First token must arrive at UI callback before server closes SSE stream');
            assert.equal(out.explanation, 'Xin chào Studio');
            assert.equal(out._streamed, true);
            assert.equal(srv.requests[0].body.stream, true);
          });
        } finally {
          token1Seen.resolve();
          await srv.close();
        }
        assert.equal(srv.activeSocketCount, 0);
        assert.equal(deltas.join(''), 'Xin chào Studio');
        assert.equal(globalThis.fetch, origFetch);
        assert.equal(globalThis.window, origWindow);
      },
    }),

    defineTrack430Probe({
      id: 'CHAT-SSE-02',
      phase: '4.3.0',
      suite: 'chat',
      category: 'integration_bug',
      classification: 'characterization-only',
      expectRed: false,
      expectedFailureMatch: strictExpectedMatch(
        'CHAT-SSE-02',
        'bridge_stripped_sse',
        (d) => d.dispatched === true && (d.streamFlag === false || d.streamFlag === null),
      ),
      async run() {
        const srv = await startSseLoopbackServer(async (_req, res, { body }) => {
          if (body?.stream === true) {
            res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
            res.write('data: {"choices":[{"delta":{"content":"Streamed"}}]}\n\ndata: [DONE]\n\n');
            res.end();
            return;
          }
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ choices: [{ message: { content: 'NonStreamJSON_OK' } }] }));
        });
        const host = await createRealSceneHost();
        const copilot = createDomlessCopilot({ autoRunCode: false, CopilotClass });
        const deltas = [];
        copilot._createStreamUiController = () => ({
          hooks: { onTextDelta: (d) => deltas.push(d) },
          destroy() {},
        });
        let out = null;
        try {
          await withDomStubs(async () => {
            await installBridge(copilot, { agent: host.agent });
            await withLoopbackFetch(srv.baseUrl, async () => {
              // Do NOT catch pre-dispatch crashes: any throw before HTTP dispatch must be ERROR.
              out = await withBoundedTimeout(copilot.sendPrompt('hello'), 1500, 'CHAT-SSE-02 timed out');
            });
          });
          assertDispatchedLoopback(srv, '/api/ai/chat');
          assert.equal(srv.requests.length, 1);
          const streamFlag = srv.requests[0].body.stream;
          assert.ok(
            streamFlag === undefined || typeof streamFlag === 'boolean',
            `Malformed request body.stream type: ${JSON.stringify(streamFlag)}`,
          );
          assert.equal(out?.ok, true, `Expected bridged response ok=true, got ${JSON.stringify(out)}`);
          if (streamFlag === true) {
            assert.equal(out.explanation, 'Streamed');
          } else {
            assert.equal(out.explanation, 'NonStreamJSON_OK');
          }

          if (streamFlag !== true) {
            throw createCharacterizedFailure({
              probeId: 'CHAT-SSE-02',
              kind: 'bridge_stripped_sse',
              message: `installToolCalling stripped SSE stream flag (body.stream=${JSON.stringify(streamFlag)})`,
              actual: { dispatched: true, streamFlag: streamFlag ?? null, explanation: out.explanation },
              expected: { streamFlag: true },
              details: { dispatched: true, streamFlag: streamFlag ?? null, explanation: out.explanation },
            });
          }

          assert.equal(deltas.join(''), 'Streamed', 'Bridged SSE preserved stream=true but dropped onTextDelta callbacks');
        } finally {
          uninstallToolCalling(copilot);
          await srv.close();
          host.cleanup();
        }
      },
    }),

    defineTrack430Probe({
      id: 'CHAT-ISO-01',
      phase: '4.3.0',
      suite: 'chat',
      category: 'chat_isolation',
      classification: 'runtime',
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
        const copilot = createDomlessCopilot({ autoRunCode: false, CopilotClass });
        copilot.studio = host.studio;

        const execCalls = [];
        const origExec = copilot.executeGeneratedCode.bind(copilot);
        copilot.executeGeneratedCode = async (code, ...rest) => {
          execCalls.push({ code });
          return origExec(code, ...rest);
        };

        const workerAttempts = [];
        const epochBefore = host.sm._sceneEpoch;
        try {
          await withDomStubs(async () => {
            globalThis.window.sceneManager = host.sm;
            globalThis.window.scene = host.scene;
            globalThis.window.studio = host.studio;

            await withLoopbackFetch(
              srv.baseUrl,
              async () => {
                const res = await withBoundedTimeout(copilot.sendPrompt('explain adding a cube'), 2000);
                assert.equal(res.ok, true);
                assert.match(res.code || '', /studio\.addCube/);
                assert.equal(workerAttempts.length, 0, 'Unexpected worker fetch with autoRunCode=false');
                assert.equal(execCalls.length, 0, 'autoRunCode=false must execute 0 times');
                assert.equal(host.sm.objects.size, 1);
                assert.deepEqual([...host.sm.objects.values()].map((o) => o.name), ['ExistingCube']);
                assert.equal(host.sm.undoStack.length, 0);
                assert.equal(host.sm._sceneEpoch, epochBefore);
                assert.equal(copilot._lastExecutionError, null);
                assert.equal(Array.isArray(copilot.conversationContext?.turns), true);

                copilot.settings.autoRunCode = true;
                const historyBefore = structuredClone(copilot.conversationContext.turns);
                const resAuto = await withBoundedTimeout(copilot.sendPrompt('add cube now'), 2000);
                assert.ok(execCalls.length >= 1, `autoRunCode=true must invoke executeGeneratedCode (>=1, got ${execCalls.length})`);
                for (const call of execCalls) {
                  assert.match(call.code || '', /RawChatCube/);
                }

                const createdCube = [...host.sm.objects.values()].find((o) => o?.name === 'RawChatCube');
                if (createdCube) {
                  assert.equal(resAuto.ok, true);
                  assert.equal(resAuto.executed, true);
                  assert.ok(host.sm.undoStack.length >= 1, 'Successful execution must record SceneManager undo entry');
                } else {
                  assert.ok(
                    workerAttempts.length >= 1,
                    'autoRunCode=true neither created RawChatCube nor attempted copilot-exec-worker.js policy fetch',
                  );
                  const attempt = workerAttempts[workerAttempts.length - 1];
                  assert.equal(attempt.protocol, 'file:', `Expected worker file: URL protocol, got "${attempt.protocol}"`);
                  assert.equal(
                    attempt.pathname.endsWith('/js/ai/copilot-exec-worker.js'),
                    true,
                    `Expected copilot-exec-worker.js pathname, got "${attempt.pathname}"`,
                  );
                  assert.equal(attempt.errName, 'TypeError', `Expected fetch TypeError at worker spy, got "${attempt.errName}"`);
                  assert.equal(copilot._lastExecutionError?.blocked, false);
                  assert.equal(copilot._lastExecutionError?.message, attempt.errMessage);
                  assert.equal(resAuto.ok, false, 'Worker fetch failure cannot be reported as a successful edit');
                  assert.equal(resAuto.error, attempt.errMessage);
                  assert.equal(resAuto.executed, false);
                  assert.equal(resAuto.executionStatus, 'failed');
                  assert.deepEqual(copilot.conversationContext.turns, historyBefore);
                  assert.deepEqual([...host.sm.objects.values()].map(o => o.name), ['ExistingCube']);
                  assert.equal(host.sm.undoStack.length, 0);
                  assert.equal(host.sm._sceneEpoch, epochBefore);
                }
              },
              {
                allowWorkerFileFetch: true,
                onWorkerFetchAttempt: (info) => workerAttempts.push(info),
              },
            );
          });
        } finally {
          await srv.close();
          host.cleanup();
        }
      },
    }),

    defineTrack430Probe({
      id: 'CHAT-ISO-02',
      phase: '4.3.0',
      suite: 'chat',
      category: 'chat_isolation',
      classification: 'runtime',
      expectRed: false,
      async run() {
        const host = await createRealSceneHost({ withCube: true });
        const copilot = createDomlessCopilot({ autoRunCode: false, CopilotClass });
        const originalCube = host.cube;
        const smObjectKey = originalCube.userData?.id;
        assert.ok(smObjectKey, 'SceneManager object must carry userData.id key');
        const toolEvents = [];
        let approveMode = 'deny';
        let approveCalls = 0;
        let destructiveCalls = 0;
        let step = 0;

        const onConfirmedDestructive = async (tool, args = []) => {
          destructiveCalls += 1;
          if (tool === 'scene.clear') {
            host.studio.clearScene();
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
            assert.equal(host.sm.objects.get(smObjectKey), originalCube);
            assert.equal(host.sm.undoStack.length, 0);

            const epoch = host.sm._sceneEpoch;
            const midSnapshots = [];
            await installToolCalling(copilot, {
              agent: host.agent,
              approve: () => { approveCalls += 1; return approveMode === 'allow'; },
              onConfirmedDestructive,
              onEvent: (ev) => {
                if (ev.type === 'tool') {
                  toolEvents.push(ev.result);
                  midSnapshots.push({
                    tool: ev.result?.tool,
                    cubePresent: host.sm.objects.get(smObjectKey) === originalCube,
                    cubeName: originalCube.name,
                    epoch: host.sm._sceneEpoch,
                    undoLen: host.sm.undoStack.length,
                    objectsSize: host.sm.objects.size,
                  });
                }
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
                if (step === 5) return 'Read-only inspection finished.';
                if (step === 6) return `\`\`\`json\n{"tool":"scene.rename","args":["${host.cubeId}","AllowedAfterToggle"]}\n\`\`\``;
                return 'Rename finished.';
              },
            });

            // 1) autoRunCode=false: read-only allowed, all writes/deletes hard-blocked with E_PERMISSION
            const res = await withBoundedTimeout(copilot.sendPrompt('inspect, rename and delete cube'), 2000);
            assert.equal(res.ok, true);

            assert.equal(toolEvents.length, 4);
            assert.equal(toolEvents[0].tool, 'scene.tree');
            assert.equal(toolEvents[0].ok, true, 'read-only scene.tree must succeed when autoRunCode=false');
            assert.equal(midSnapshots[0].undoLen, 0);
            assert.equal(midSnapshots[0].epoch, epoch);
            assert.equal(midSnapshots[0].cubePresent, true);
            assert.equal(midSnapshots[0].cubeName, 'ExistingCube');

            assert.equal(toolEvents[1].tool, 'scene.rename');
            assert.equal(toolEvents[1].ok, false, 'autoRunCode=false must block scene.rename via AgentToolBridge');
            assert.equal(toolEvents[1].error?.code, 'E_PERMISSION');
            assert.equal(midSnapshots[1].cubeName, 'ExistingCube');
            assert.equal(midSnapshots[1].cubePresent, true);
            assert.equal(midSnapshots[1].undoLen, 0);

            assert.equal(toolEvents[2].tool, 'scene.delete');
            assert.equal(toolEvents[2].ok, false);
            assert.equal(toolEvents[2].error?.code, 'E_PERMISSION');
            assert.equal(midSnapshots[2].cubePresent, true);
            assert.equal(midSnapshots[2].undoLen, 0);

            assert.equal(toolEvents[3].tool, 'scene.delete');
            assert.equal(toolEvents[3].ok, false, 'autoRunCode=false must block scene.delete even when approve=allow');
            assert.equal(toolEvents[3].error?.code, 'E_PERMISSION');
            assert.equal(approveCalls, 0, 'autoRunCode=false must block destructive tools before approve()');
            assert.equal(destructiveCalls, 0, 'autoRunCode=false must block destructive tools before onConfirmedDestructive()');
            assert.equal(midSnapshots[3].cubePresent, true);
            assert.equal(midSnapshots[3].undoLen, 0);
            assert.equal(host.sm.objects.size, 1);
            assert.equal(host.sm.objects.get(smObjectKey), originalCube);

            // 2) Positive toggle control: flipping autoRunCode=true enables write on next turn without reinstall
            copilot.settings.autoRunCode = true;
            const res2 = await withBoundedTimeout(copilot.sendPrompt('rename now that autoRunCode is enabled'), 2000);
            assert.equal(res2.ok, true);
            assert.equal(toolEvents[4]?.tool, 'scene.rename');
            assert.equal(toolEvents[4]?.ok, true, 'Enabling autoRunCode=true must allow scene.rename on next turn');
            assert.equal(originalCube.name, 'AllowedAfterToggle');
            assert.equal(host.sm.undoStack.length, 1);
          });
        } finally {
          uninstallToolCalling(copilot);
          host.cleanup();
        }
      },
    }),

    defineTrack430Probe({
      id: 'CHAT-MCP-01',
      phase: '4.3.0',
      suite: 'chat',
      category: 'mcp_isolation',
      classification: 'runtime',
      expectRed: false,
      async run() {
        const clientFirstTokenReceived = createBarrier();
        const releaseChat = createBarrier();
        const srv = await startSseLoopbackServer(async (_req, res) => {
          res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
          res.write('data: {"choices":[{"delta":{"content":"Chat "}}]}\n\n');
          await withBoundedTimeout(releaseChat.promise, 1500, 'CHAT-MCP-01 releaseChat barrier timed out');
          res.write('data: {"choices":[{"delta":{"content":"Done"}}]}\n\ndata: [DONE]\n\n');
          res.end();
        });

        const host = await createRealSceneHost({ withCube: true });
        const copilot = createDomlessCopilot({ autoRunCode: false, CopilotClass });
        const clientDeltas = [];
        copilot._createStreamUiController = () => ({
          hooks: {
            onTextDelta: (d) => {
              clientDeltas.push(d);
              if (clientDeltas.length === 1) clientFirstTokenReceived.resolve();
            },
          },
          destroy() {},
        });

        try {
          await withDomStubs(async () => {
            globalThis.window.commandRegistry = host.commandRegistry;
            globalThis.window.sceneManager = host.sm;
            await withLoopbackFetch(srv.baseUrl, async () => {
              const beforeScene = await host.bridge.handleRequest({ action: 'get_scene' });
              assert.equal(beforeScene.success, true);
              assert.equal(beforeScene.scene.totalObjects, 1);

              const chatPromise = copilot.sendPrompt('chat question');
              const tokenWait = await waitSettledWithin(clientFirstTokenReceived.promise, 1000);
              if (tokenWait.status !== 'resolved') {
                releaseChat.resolve();
                await settleAndAssertClean([chatPromise], {
                  validateFulfilled: (_, result) => assert.equal(result?.explanation, 'Chat Done'),
                });
                assert.equal(tokenWait.status, 'resolved', 'Client never received first SSE token via onTextDelta in CHAT-MCP-01');
              }

              assert.deepEqual(clientDeltas, ['Chat ']);
              assert.equal(copilot.isGenerating, true);
              const midRename = await withBoundedTimeout(host.bridge.handleRequest({
                action: 'agent',
                method: 'scene.rename',
                args: [host.cubeId, 'McpRenamedMidChat'],
              }), 1000);
              assert.equal(midRename.ok, true);
              assert.equal(host.cube.name, 'McpRenamedMidChat');

              releaseChat.resolve();
              const chatRes = await withBoundedTimeout(chatPromise, 1000, 'CHAT-MCP-01 sendPrompt finish timed out');
              assert.deepEqual(clientDeltas, ['Chat ', 'Done']);
              assert.equal(chatRes.ok, true);
              assert.equal(chatRes.explanation, 'Chat Done');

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
  ];
}

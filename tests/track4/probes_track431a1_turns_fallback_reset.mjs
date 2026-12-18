/**
 * Fallback, StudioBridge consumer, in-flight history reset, and double-commit probes (DUP-TURN-09..10).
 */
import assert from 'node:assert/strict';
import * as THREE from 'three';
import { StudioBridge } from '../../js/core/studio-bridge.js';
import { withBoundedTimeout } from './track430_harness.mjs';
import { startSseLoopbackServer, withLoopbackFetch, createBarrier } from './fixtures_track430_sse.mjs';
import { resolveConversationTurns, makeCoreProbe, withCopilotMode, nonSystemMessages, jsonChat } from './probes_track431a1_turns_core.mjs';

function assertPriorPair(request, snapshot) {
  assert.equal(snapshot.length, 2);
  assert.deepEqual(nonSystemMessages(request.body.messages), [
    ...snapshot.map(({ role, text }) => ({ role, content: text })),
    { role: 'user', content: 'Câu hỏi tiếp theo' },
  ]);
}

export function createTrack431a1FallbackResetProbes(deps = {}) {
  const probe = (id, fn) => makeCoreProbe(id, fn, deps);
  const BridgeClass = deps.StudioBridge || StudioBridge;

  return [
    probe('DUP-TURN-09a', async (mode) => {
      let step = 0;
      const srv = await startSseLoopbackServer(async (_req, res) => {
        step += 1;
        if (step === 2) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'Cloud down' } }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(jsonChat(`Ok_${step}`)));
      });
      try {
        await withCopilotMode(mode, { deps, autoRunCode: false }, async ({ copilot }) => {
          const execCalls = [];
          copilot.executeGeneratedCode = async (c) => { execCalls.push(c); return true; };
          await withLoopbackFetch(srv.baseUrl, async () => {
            await withBoundedTimeout(copilot.sendPrompt('SeedTurn'), 2000);
            const snap1 = structuredClone(copilot.conversationContext.turns);
            const res2 = await withBoundedTimeout(copilot.sendPrompt('Tạo cái bàn'), 2000);
            assert.equal(execCalls.length, 0);
            assert.equal(res2.fallback, 'local-3d');
            assert.equal(res2.executed, false, `${mode}: autoRunCode=false local-3d must report executed=false`);
            assert.equal(res2.executionStatus, 'not_executed');
            assert.deepEqual(copilot.conversationContext.turns, snap1);

            await withBoundedTimeout(copilot.sendPrompt('Câu hỏi tiếp theo'), 2000);
            assert.equal(srv.requests.length, 3);
            assertPriorPair(srv.requests[2], snap1);
          });
        });
      } finally { await srv.close(); }
    }),

    probe('DUP-TURN-09b', async (mode) => {
      let step = 0;
      const srv = await startSseLoopbackServer(async (_req, res) => {
        step += 1;
        if (step === 1) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'Cloud down' } }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(jsonChat('Đã dùng fallback.')));
      });
      try {
        await withCopilotMode(mode, { deps, autoRunCode: true }, async ({ copilot }) => {
          const execCalls = [];
          copilot.executeGeneratedCode = async (c) => { execCalls.push(c); return true; };
          await withLoopbackFetch(srv.baseUrl, async () => {
            const res1 = await withBoundedTimeout(copilot.sendPrompt('Tạo cái bàn'), 2000);
            assert.equal(res1.ok, true);
            assert.equal(res1.fallback, 'local-3d');
            assert.equal(res1.executed, true);
            assert.equal(res1.executionStatus, 'executed');
            assert.equal(execCalls.length, 1);
            assert.equal(copilot.conversationContext.turns.length, 2);

            await withBoundedTimeout(copilot.sendPrompt('Tóm tắt đoạn mã vừa rồi'), 2000);
            assert.equal(srv.requests.length, 2);
            const req1Asst = srv.requests[1].body.messages.find((m) => m.role === 'assistant');
            assert.ok(req1Asst?.content.includes('Ban_Go_Fallback'));
            assert.doesNotMatch(req1Asst.content, /Proposed code only/);
          });
        });
      } finally { await srv.close(); }
    }),

    probe('DUP-TURN-09c', async (mode) => {
      let step = 0;
      const srv = await startSseLoopbackServer(async (_req, res) => {
        step += 1;
        if (step === 2) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'Cloud down' } }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(jsonChat(`Ok_${step}`)));
      });
      try {
        await withCopilotMode(mode, { deps, autoRunCode: true }, async ({ copilot }) => {
          const execCalls = [];
          copilot.executeGeneratedCode = async (c) => {
            execCalls.push(c);
            copilot._lastExecutionError = { blocked: false, message: 'LocalErr' };
            return false;
          };
          await withLoopbackFetch(srv.baseUrl, async () => {
            await withBoundedTimeout(copilot.sendPrompt('SeedTurn'), 2000);
            const snap1 = structuredClone(copilot.conversationContext.turns);
            const res2 = await withBoundedTimeout(copilot.sendPrompt('Tạo cái bàn'), 2000);
            assert.equal(execCalls.length, 1);
            assert.deepEqual(copilot.conversationContext.turns, snap1,
              `${mode}: history mutated after local-3d execution failure`);
            assert.equal(res2.ok, false);
            assert.equal(res2.executed, false);
            assert.equal(res2.executionStatus, 'failed');

            await withBoundedTimeout(copilot.sendPrompt('Câu hỏi tiếp theo'), 2000);
            assert.equal(srv.requests.length, 3);
            assertPriorPair(srv.requests[2], snap1);
          });
        });
      } finally { await srv.close(); }
    }),

    probe('DUP-TURN-09d', async (mode) => {
      let step = 0;
      const srv = await startSseLoopbackServer(async (_req, res) => {
        step += 1;
        if (step === 2) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'Cloud down' } }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(jsonChat(`Ok_${step}`)));
      });
      try {
        await withCopilotMode(mode, { deps, autoRunCode: true }, async ({ copilot }) => {
          const execEntered = createBarrier();
          const releaseExec = createBarrier();
          copilot.executeGeneratedCode = async () => {
            execEntered.resolve();
            await releaseExec.promise;
            return true;
          };
          await withLoopbackFetch(srv.baseUrl, async () => {
            await withBoundedTimeout(copilot.sendPrompt('SeedTurn'), 2000);
            const snap1 = structuredClone(copilot.conversationContext.turns);

            const p2 = copilot.sendPrompt('Tạo cái bàn');
            await withBoundedTimeout(execEntered.promise, 1500);
            copilot.stopGeneration();
            releaseExec.resolve();
            const res2 = await withBoundedTimeout(p2, 2000);
            assert.equal(res2.aborted, true, `${mode}: abort during local-3d must return aborted=true`);
            assert.equal(res2.ok, false);
            assert.equal(res2.executed, false);
            assert.equal(res2.executionStatus, 'aborted');
            assert.deepEqual(copilot.conversationContext.turns, snap1);

            await withBoundedTimeout(copilot.sendPrompt('Câu hỏi tiếp theo'), 2000);
            assert.equal(srv.requests.length, 3);
            assertPriorPair(srv.requests[2], snap1);
          });
        });
      } finally { await srv.close(); }
    }),

    probe('DUP-TURN-09e1', async (mode) => {
      let step = 0;
      const srv = await startSseLoopbackServer(async (_req, res) => {
        step += 1;
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        if (step === 2) res.end(JSON.stringify(jsonChat('```javascript\nfetch("http://evil.invalid");\n```')));
        else res.end(JSON.stringify(jsonChat(`Ok_${step}`)));
      });
      try {
        await withCopilotMode(mode, { deps, autoRunCode: true }, async ({ copilot }) => {
          const sm = { objects: new Map(), _sceneEpoch: 0 };
          const prev = {
            sceneManager: globalThis.window.sceneManager,
            scene: globalThis.window.scene,
            THREE: globalThis.window.THREE,
            studio: globalThis.window.studio,
          };
          Object.assign(globalThis.window, { sceneManager: sm, scene: new THREE.Scene(), THREE, studio: {} });
          try {
            await withLoopbackFetch(srv.baseUrl, async () => {
              await withBoundedTimeout(copilot.sendPrompt('SeedTurn'), 2000);
              const snap1 = structuredClone(copilot.conversationContext.turns);
              const res2 = await withBoundedTimeout(copilot.sendPrompt('Thử fetch ngoài'), 2000);
              assert.deepEqual(copilot.conversationContext.turns, snap1,
                'blocked code must not be committed');
              assert.equal(res2.ok, false);
              assert.equal(res2.blocked, true);
              assert.equal(res2.executed, false);
              assert.equal(res2.executionStatus, 'blocked');

              await withBoundedTimeout(copilot.sendPrompt('Câu hỏi tiếp theo'), 2000);
              assert.equal(srv.requests.length, 3);
              assertPriorPair(srv.requests[2], snap1);
            });
          } finally {
            for (const [k, v] of Object.entries(prev)) {
              if (v === undefined) delete globalThis.window[k];
              else globalThis.window[k] = v;
            }
          }
        });
      } finally { await srv.close(); }
    }),

    probe('DUP-TURN-09e2', async (mode) => {
      let step = 0;
      const srv = await startSseLoopbackServer(async (_req, res) => {
        step += 1;
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        if (step === 2) res.end(JSON.stringify(jsonChat('```javascript\nbad1();\n```')));
        else if (step === 3) res.end(JSON.stringify(jsonChat('```javascript\nbad2();\n```')));
        else res.end(JSON.stringify(jsonChat(`Ok_${step}`)));
      });
      try {
        await withCopilotMode(mode, { deps, autoRunCode: true }, async ({ copilot }) => {
          const execCalls = [];
          copilot.executeGeneratedCode = async (c) => {
            execCalls.push(c);
            copilot._lastExecutionError = { blocked: false, message: 'StillBroken' };
            return false;
          };
          await withLoopbackFetch(srv.baseUrl, async () => {
            await withBoundedTimeout(copilot.sendPrompt('SeedTurn'), 2000);
            const snap1 = structuredClone(copilot.conversationContext.turns);
            const res2 = await withBoundedTimeout(copilot.sendPrompt('Viết script lỗi'), 2000);
            assert.equal(execCalls.length, 2);
            assert.deepEqual(copilot.conversationContext.turns, snap1,
              'repair-failed code must not be committed');
            assert.equal(res2.executed, false);
            assert.equal(res2.executionStatus, 'failed');

            await withBoundedTimeout(copilot.sendPrompt('Câu hỏi tiếp theo'), 2000);
            assert.equal(srv.requests.length, 4);
            assertPriorPair(srv.requests[3], snap1);
          });
        });
      } finally { await srv.close(); }
    }),

    probe('DUP-TURN-09f', async (mode) => {
      let step = 0;
      const srv = await startSseLoopbackServer(async (_req, res) => {
        step += 1;
        if (step === 2) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'Cloud down' } }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(jsonChat(`Ok_${step}`)));
      });
      try {
        await withCopilotMode(mode, { deps }, async ({ copilot }) => {
          const prevTutor = globalThis.window.stemTutor;
          globalThis.window.stemTutor = {
            _buildSmartLocalModelingCoachPlan: () => ({ title: 'LocalCoach', steps: [{ title: '1' }] }),
            executeAICommand: async () => true,
          };
          try {
            await withLoopbackFetch(srv.baseUrl, async () => {
              await withBoundedTimeout(copilot.sendPrompt('SeedTurn'), 2000);
              const snap1 = structuredClone(copilot.conversationContext.turns);
              const res2 = await withBoundedTimeout(copilot.sendPrompt('Hướng dẫn tạo khối'), 2000);
              assert.equal(res2.ok, true);
              assert.equal(res2.fallback, 'stem-local');
              assert.equal(res2.executed, false);
              assert.deepEqual(copilot.conversationContext.turns, snap1,
                `${mode}: stem-local must not mutate 3D turns`);

              await withBoundedTimeout(copilot.sendPrompt('Câu hỏi tiếp theo'), 2000);
              assert.equal(srv.requests.length, 3);
              assertPriorPair(srv.requests[2], snap1);
            });
          } finally {
            if (prevTutor === undefined) delete globalThis.window.stemTutor;
            else globalThis.window.stemTutor = prevTutor;
          }
        });
      } finally { await srv.close(); }
    }),

    probe('DUP-TURN-09g', async () => {
      const prevWin = globalThis.window;
      const bridge = Object.create(BridgeClass.prototype);
      bridge.ws = null;
      bridge._inflightRequests = new Map();
      const sm = { _sceneEpoch: 10, objects: new Map() };
      let nextMock = null;
      globalThis.window = { sceneManager: sm, aiCopilot: { sendPrompt: async () => await nextMock() } };
      try {
        const variants = [
          ['failed', () => ({ ok: true, code: 'studio.addCube();', executed: false, executionStatus: 'failed', executionError: 'RuntimeError' }), false],
          ['blocked', () => ({ ok: false, blocked: true, executed: false, executionStatus: 'blocked', error: 'Blocked' }), false],
          ['aborted', () => ({ ok: false, aborted: true, executed: false, executionStatus: 'aborted' }), false],
          ['generated_only', () => ({ ok: true, code: 'studio.addCube();', executed: false, executionStatus: 'not_executed' }), false],
          ['prose_only', () => ({ ok: true, code: null, explanation: 'Done', executed: false, executionStatus: 'not_executed' }), false],
          ['missing_executed', () => ({ ok: true, code: 'studio.addCube();' }), false],
          ['contradictory_A', () => ({ ok: true, code: 'studio.addCube();', executed: true, executionStatus: 'failed' }), false],
          ['contradictory_B', () => ({ ok: true, code: 'studio.addCube();', executed: false, executionStatus: 'executed' }), false],
          ['readonly_tool', () => ({ ok: true, code: null, explanation: 'Tree', executed: false, executionStatus: 'not_executed', sceneMutated: false, toolCalls: [{ tool: 'scene.tree', ok: true }] }), false],
          ['spoofed_tool', () => ({ ok: true, code: null, explanation: 'Spoof', sceneMutated: true, toolCalls: [{ tool: 'scene.rename', ok: true }] }), false],
          ['executed_true', () => ({ ok: true, code: 'studio.addCube();', executed: true, executionStatus: 'executed' }), true],
          ['repaired_true', () => ({ ok: true, code: 'studio.addCube();', executed: true, executionStatus: 'repaired' }), true],
          ['failed_tool_claim', () => ({ ok: true, executionStatus: 'failed', executed: false, toolCommitId: 'tx_1' }), false],
          ['aborted_code', () => ({ ok: true, aborted: true, code: 'code', executionStatus: 'executed', executed: true }), false],
          ['mutating_tool', () => ({ ok: true, code: null, explanation: 'Renamed', executed: false, executionStatus: 'not_executed', toolCommitId: 'tx_1' }), true],
        ];
        for (const [label, fn, expectedSuccess] of variants) {
          nextMock = fn;
          const out = await bridge.handleRequest({ action: 'generate', prompt: 'Make cube' });
          assert.equal(out.success, expectedSuccess,
            `StudioBridge must return success=${expectedSuccess} for variant "${label}", got ${JSON.stringify(out)}`);
          if (!expectedSuccess) assert.notEqual(out.explanation, 'Generated 3D asset');
        }
      } finally {
        if (prevWin === undefined) delete globalThis.window;
        else globalThis.window = prevWin;
      }
    }),

    ...[['10a', 'clearConversationOnly'], ['10b', 'clearSceneAndContext']].map(([suffix, methodName]) =>
      probe(`DUP-TURN-${suffix}`, async (mode) => {
        let step = 0;
        const t2Entered = createBarrier();
        const t2Release = createBarrier();
        const srv = await startSseLoopbackServer(async (_req, res) => {
          step += 1;
          if (step === 2) {
            t2Entered.resolve();
            await withBoundedTimeout(t2Release.promise, 1500);
          }
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify(jsonChat(`Ans_${step}`)));
        });
        try {
          await withCopilotMode(mode, { deps }, async ({ copilot }) => {
            await withLoopbackFetch(srv.baseUrl, async () => {
              await withBoundedTimeout(copilot.sendPrompt('Turn1'), 2000);
              const p2 = copilot.sendPrompt('Turn2_BeforeReset');
              await withBoundedTimeout(t2Entered.promise, 1500);
              copilot[methodName]();
              assert.equal(copilot.conversationContext.turns.length, 0);
              t2Release.resolve();
              await withBoundedTimeout(p2, 2000);
              assert.equal(copilot.conversationContext.turns.length, 0,
                `in-flight response resurrected cleared ${methodName} turns`);

              await withBoundedTimeout(copilot.sendPrompt('Câu mới'), 2000);
              assert.equal(srv.requests.length, 3);
              assert.deepEqual(nonSystemMessages(srv.requests[2].body.messages).map((m) => m.content), ['Câu mới']);
            });
          });
        } finally {
          t2Release.resolve();
          await srv.close();
        }
      })),

    probe('DUP-TURN-10c', async () => {
      const turnsMod = await resolveConversationTurns(deps);
      const ctx = { turns: [] };
      const turnsRef = ctx.turns;
      const pending = turnsMod.createPendingUserTurn('U1');
      assert.equal(turnsMod.commitCompletedTurn(ctx, turnsRef, pending, { text: 'A1', code: null }), true);
      assert.equal(ctx.turns.length, 2);
      assert.equal(turnsMod.commitCompletedTurn(ctx, turnsRef, pending, { text: 'A1_dup', code: null }), false,
        'double-commit must return false and keep turns.length === 2');
      assert.equal(ctx.turns.length, 2, 'double-commit must return false and keep turns.length === 2');
    }),
  ];
}

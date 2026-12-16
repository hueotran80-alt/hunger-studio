/**
 * Track 4.3.0.1 Concurrency Lifecycle & Positive/Static Control Probes.
 * Split from probes_track430_chat.mjs to keep every module <= 500 lines.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { ROOT, withDomStubs } from './test_helpers.mjs';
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
  withBoundedTimeout,
  settleAndAssertClean,
} from './track430_harness.mjs';

export function createTrack430ChatConcProbes(deps = {}) {
  const CopilotClass = deps.AICopilot || undefined;
  const conc02SettlePhase = deps.conc02SettlePhase || 'during_b';
  const conc01aLateTransport = Boolean(deps.conc01aLateTransport);

  return [
    defineTrack430Probe({
      id: 'CHAT-CONC-01a',
      phase: '4.3.0',
      suite: 'chat',
      category: 'concurrency_lifecycle',
      classification: 'runtime',
      expectRed: false,
      async run() {
        const aArrived = createBarrier();
        const srv = await startSseLoopbackServer(async (_req, res, { body }) => {
          const msgs = body?.messages || [];
          const lastPrompt = String(msgs[msgs.length - 1]?.content || '');
          if (lastPrompt.includes('Prompt_A')) {
            aArrived.resolve();
            return;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ choices: [{ message: { content: 'Response_B' } }] }));
        });
        const copilot = createDomlessCopilot({ CopilotClass });
        try {
          await withLoopbackFetch(srv.baseUrl, async () => {
            const innerFetch = globalThis.fetch;
            if (conc01aLateTransport) {
              let callIdx = 0;
              globalThis.fetch = async (url, init) => {
                if (String(url).startsWith('/') || String(url).startsWith(srv.baseUrl)) {
                  callIdx += 1;
                  if (callIdx === 1) {
                    aArrived.resolve();
                    await new Promise((r) => setTimeout(r, 20));
                    return new Response(
                      JSON.stringify({ choices: [{ message: { content: 'Late_NonCoop_A' } }] }),
                      { status: 200, headers: { 'content-type': 'application/json' } },
                    );
                  }
                }
                return innerFetch(url, init);
              };
            }

            try {
              const pA = copilot.sendPrompt('Prompt_A');
              await withBoundedTimeout(aArrived.promise, 1000, 'CHAT-CONC-01a request A never arrived');
              copilot.stopGeneration();

              if (!conc01aLateTransport) {
                const duringUnwind = await withBoundedTimeout(copilot.sendPrompt('B_early'), 500, 'B_early hung');
                assert.equal(duringUnwind.ok, false);
                assert.match(duringUnwind.error, /already in progress/);
              }

              await settleAndAssertClean([pA], {
                timeoutMs: 1000,
                validateFulfilled: (_, val) => {
                  assert.equal(val?.aborted, true, `Expected A aborted=true, got ${JSON.stringify(val)}`);
                },
              });
              assert.equal(copilot.isGenerating, false);

              const resB = await withBoundedTimeout(copilot.sendPrompt('B_after_settle'), 1000, 'B_after_settle hung');
              assert.equal(resB.ok, true);
              assert.equal(resB.explanation, 'Response_B');
              assert.equal(Array.isArray(copilot.conversationContext?.turns), true);
              assert.ok(
                copilot.conversationContext.turns.some((t) => t.role === 'assistant' && t.text === 'Response_B'),
                'conversationContext.turns must contain Response_B',
              );
            } finally {
              globalThis.fetch = innerFetch;
            }
          });
        } finally {
          await srv.close();
        }
        assert.equal(srv.activeSocketCount, 0);
      },
    }),

    defineTrack430Probe({
      id: 'CHAT-CONC-01b',
      phase: '4.3.0',
      suite: 'chat',
      category: 'concurrency_lifecycle',
      classification: 'preventive',
      expectRed: true,
      expectedFailureMatch: strictExpectedMatch(
        'CHAT-CONC-01b',
        'non_cooperative_transport_blocks_stop',
        (d) => d.transportBoundary === 'globalThis.fetch' && d.syntheticNonCoop === true && d.bRejected === true,
      ),
      async run() {
        const aFetchEntered = createBarrier();
        const releaseA = createBarrier();
        const srv = await startSseLoopbackServer(async (_req, res) => {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ choices: [{ message: { content: 'Unexpected' } }] }));
        });
        const copilot = createDomlessCopilot({ CopilotClass });
        let pA = null;
        try {
          await withLoopbackFetch(srv.baseUrl, async () => {
            const innerFetch = globalThis.fetch;
            let idx = 0;
            globalThis.fetch = async (url, init) => {
              if (String(url).startsWith('/') || String(url).startsWith(srv.baseUrl)) {
                idx += 1;
                if (idx === 1) {
                  aFetchEntered.resolve();
                  return await withBoundedTimeout(releaseA.promise, 1500, 'CHAT-CONC-01b releaseA timed out');
                }
              }
              return innerFetch(url, init);
            };
            try {
              pA = copilot.sendPrompt('A_non_coop_transport');
              await withBoundedTimeout(aFetchEntered.promise, 1000, 'A never reached fetch boundary');
              copilot.stopGeneration();
              assert.equal(copilot.isGenerating, true);
              const resB = await withBoundedTimeout(copilot.sendPrompt('B_while_stuck'), 500, 'B_while_stuck hung');
              releaseA.resolve(new Response(JSON.stringify({ choices: [{ message: { content: 'A_released' } }] }), {
                status: 200,
                headers: { 'content-type': 'application/json' },
              }));
              await settleAndAssertClean([pA], {
                timeoutMs: 1000,
                validateFulfilled: (_, v) => assert.equal(typeof v?.ok, 'boolean'),
              });
              if (resB.ok !== true) {
                throw createCharacterizedFailure({
                  probeId: 'CHAT-CONC-01b',
                  kind: 'non_cooperative_transport_blocks_stop',
                  message: `Non-cooperative transport blocked Stop from clearing isGenerating: ${resB.error}`,
                  actual: { ok: resB.ok, error: resB.error },
                  expected: { ok: true },
                  details: {
                    transportBoundary: 'globalThis.fetch',
                    syntheticNonCoop: true,
                    bRejected: true,
                  },
                });
              }
            } finally {
              globalThis.fetch = innerFetch;
            }
          });
        } finally {
          releaseA.resolve(new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } }));
          if (pA) await Promise.allSettled([pA]);
          await srv.close();
        }
      },
    }),

    defineTrack430Probe({
      id: 'CHAT-CONC-02',
      phase: '4.3.0',
      suite: 'chat',
      category: 'preventive',
      classification: 'preventive',
      expectRed: true,
      expectedFailureMatch: strictExpectedMatch(
        'CHAT-CONC-02',
        'preventive_ab_overlap_blocked',
        (d) => d.bAcceptedWhileASettling === false,
      ),
      async run() {
        const aFetchEntered = createBarrier();
        const aRelease = createBarrier();
        const bEntered = createBarrier();
        const bHold = createBarrier();
        const srv = await startSseLoopbackServer(async (_req, res) => {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ choices: [{ message: { content: 'Fallback' } }] }));
        });
        const copilot = createDomlessCopilot({ CopilotClass });
        const botMessages = [];
        copilot._addBotMessage = (msg) => botMessages.push(msg);

        let signalA = null;
        let signalB = null;
        let pA = null;
        let pB = null;

        try {
          await withLoopbackFetch(srv.baseUrl, async () => {
            const innerFetch = globalThis.fetch;
            let reqIdx = 0;
            globalThis.fetch = async (url, init) => {
              if (String(url).startsWith('/') || String(url).startsWith(srv.baseUrl)) {
                reqIdx += 1;
                if (reqIdx === 1) {
                  signalA = init?.signal || null;
                  aFetchEntered.resolve();
                  const textA = conc02SettlePhase === 'after_b' ? 'A_LATE_AFTER_B' : 'A_LATE_DURING_B';
                  await withBoundedTimeout(aRelease.promise, 1500, 'CHAT-CONC-02 aRelease timed out');
                  return new Response(JSON.stringify({ choices: [{ message: { content: textA } }] }), {
                    status: 200,
                    headers: { 'content-type': 'application/json' },
                  });
                }
                if (reqIdx === 2) {
                  signalB = init?.signal || null;
                  bEntered.resolve();
                  await withBoundedTimeout(bHold.promise, 1500, 'CHAT-CONC-02 bHold timed out');
                  if (signalB?.aborted) {
                    throw new DOMException('The operation was aborted', 'AbortError');
                  }
                  return new Response(JSON.stringify({ choices: [{ message: { content: 'Response_B' } }] }), {
                    status: 200,
                    headers: { 'content-type': 'application/json' },
                  });
                }
              }
              return innerFetch(url, init);
            };

            try {
              pA = copilot.sendPrompt('Prompt_A');
              await withBoundedTimeout(aFetchEntered.promise, 1000, 'Prompt_A never entered fetch');
              copilot.stopGeneration();
              assert.equal(signalA?.aborted, true, 'Stop must abort signalA');

              pB = copilot.sendPrompt('Prompt_B');
              const earlyB = await waitSettledWithin(pB, 50);
              if (earlyB.status === 'resolved' && earlyB.value?.ok === false && /already in progress/.test(earlyB.value?.error || '')) {
                aRelease.resolve();
                await settleAndAssertClean([pA], {
                  timeoutMs: 1000,
                  validateFulfilled: (_, v) => assert.equal(typeof v?.ok, 'boolean'),
                });
                assert.equal(copilot.isGenerating, false);
                throw createCharacterizedFailure({
                  probeId: 'CHAT-CONC-02',
                  kind: 'preventive_ab_overlap_blocked',
                  message: 'preventive: public API blocks overlapping B before A finishes unwinding',
                  actual: { bAcceptedWhileASettling: false, error: earlyB.value.error },
                  expected: { bAcceptedWhileASettling: true },
                  details: { bAcceptedWhileASettling: false },
                });
              }

              await withBoundedTimeout(bEntered.promise, 1000, 'Prompt_B never entered fetch');
              assert.ok(signalB && signalB !== signalA, 'B must own a fresh AbortSignal distinct from signalA');
              assert.equal(Array.isArray(copilot.conversationContext?.turns), true);

              if (conc02SettlePhase === 'during_b') {
                // M18 path: A settles WHILE B is active; gather ALL evidence before asserting.
                aRelease.resolve();
                await settleAndAssertClean([pA], {
                  timeoutMs: 1000,
                  validateFulfilled: (_, v) => assert.equal(typeof v?.ok, 'boolean'),
                });
                const evDuringB = {
                  isGeneratingAfterASettle: copilot.isGenerating,
                  activeControllerPresent: Boolean(copilot._activeAbortController),
                  contaminatedBotMsgs: botMessages.filter((m) => String(m).includes('A_LATE_')),
                  contaminatedTurns: structuredClone(copilot.conversationContext.turns)
                    .filter((t) => t.role === 'assistant' && String(t.text).includes('A_LATE_')),
                };
                copilot.stopGeneration();
                evDuringB.signalBAbortedOnStop = Boolean(signalB?.aborted);
                bHold.resolve();
                await settleAndAssertClean([pB], {
                  timeoutMs: 1000,
                  validateFulfilled: (_, v) => assert.equal(typeof v?.ok, 'boolean'),
                });

                assert.equal(evDuringB.isGeneratingAfterASettle, true,
                  `M18: A finally reset isGenerating while B active (${JSON.stringify(evDuringB)})`);
                assert.equal(evDuringB.activeControllerPresent, true,
                  `M18: A finally cleared controller ownership while B active (${JSON.stringify(evDuringB)})`);
                assert.equal(evDuringB.contaminatedBotMsgs.length, 0,
                  `M18: A contaminated botMessages while B active (${JSON.stringify(evDuringB)})`);
                assert.equal(evDuringB.contaminatedTurns.length, 0,
                  `M18: A contaminated conversationContext.turns (${JSON.stringify(evDuringB)})`);
                assert.equal(evDuringB.signalBAbortedOnStop, true,
                  `M18: Stop after A settle did not abort signalB (${JSON.stringify(evDuringB)})`);
              } else {
                // M19 path: B settles FIRST, then A settles late via non-cooperative JSON response.
                bHold.resolve();
                await settleAndAssertClean([pB], {
                  timeoutMs: 1000,
                  validateFulfilled: (_, v) => {
                    assert.equal(v?.ok, true, `Expected Response_B ok=true, got ${JSON.stringify(v)}`);
                    assert.equal(v?.explanation, 'Response_B');
                  },
                });
                assert.equal(copilot.isGenerating, false);
                assert.ok(
                  copilot.conversationContext.turns.some((t) => t.role === 'assistant' && t.text === 'Response_B'),
                  'Positive evidence missing: Response_B not recorded in conversationContext.turns before late A',
                );
                const turnsAfterB = structuredClone(copilot.conversationContext.turns);
                const botMsgsAfterB = structuredClone(botMessages);

                aRelease.resolve();
                await settleAndAssertClean([pA], {
                  timeoutMs: 1000,
                  validateFulfilled: (_, v) => assert.equal(typeof v?.ok, 'boolean'),
                });
                const lateSnapshot = {
                  isGeneratingAfterLateA: copilot.isGenerating,
                  botMsgsAfterLateA: structuredClone(botMessages),
                  turnsAfterLateA: structuredClone(copilot.conversationContext.turns),
                };
                assert.equal(lateSnapshot.isGeneratingAfterLateA, false);
                assert.deepEqual(lateSnapshot.botMsgsAfterLateA, botMsgsAfterB,
                  `M19: late A mutated botMessages after B completed (${JSON.stringify(lateSnapshot.botMsgsAfterLateA)})`);
                assert.deepEqual(lateSnapshot.turnsAfterLateA, turnsAfterB,
                  `M19: late A mutated conversationContext.turns after B completed (${JSON.stringify(lateSnapshot.turnsAfterLateA)})`);
              }
            } finally {
              globalThis.fetch = innerFetch;
            }
          });
        } finally {
          bHold.resolve();
          aRelease.resolve();
          await Promise.allSettled([pA, pB].filter(Boolean));
          await srv.close();
        }
      },
    }),

    defineTrack430Probe({
      id: 'POS-CTRL-01',
      phase: '4.3.0',
      suite: 'chat',
      category: 'positive_control',
      classification: 'runtime',
      expectRed: false,
      async run() {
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

    defineTrack430Probe({
      id: 'POS-CTRL-02',
      phase: '4.3.0',
      suite: 'chat',
      category: 'positive_control',
      classification: 'runtime',
      expectRed: false,
      async run() {
        const srv = await startSseLoopbackServer(async (_req, res) => {
          res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
          res.write('data: {"choices":[{"delta":{"content":"Streamed"}}]}\n\ndata: [DONE]\n\n');
          res.end();
        });
        const copilot = createDomlessCopilot({ CopilotClass });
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

    defineTrack430Probe({
      id: 'STAT-SKILL-01',
      phase: '4.3.0',
      suite: 'chat',
      category: 'static_only',
      classification: 'static',
      expectRed: false,
      run() {
        for (const name of ['hunger-camera-look', 'hunger-parametric-cad', 'hunger-surface-pbr']) {
          const p = path.join(ROOT, '.agents', 'skills', name, 'SKILL.md');
          assert.ok(fs.existsSync(p), `Missing static skill file ${p}`);
          assert.ok(fs.statSync(p).size > 500, `Unexpectedly small skill file ${p}`);
        }
      },
    }),
  ];
}

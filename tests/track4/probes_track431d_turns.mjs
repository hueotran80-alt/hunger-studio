/**
 * Track 4.3.1D Probes — Turn-Epoch Core Lifecycle, Schedules (during_b / after_b), and Chained Stops.
 */
import assert from 'node:assert/strict';
import { installToolCalling as defaultInstallToolCalling } from '../../js/ai/agent-tool-bridge.js';
import {
  createBarrier,
  startSseLoopbackServer,
  createDomlessCopilot,
  withLoopbackFetch,
} from './fixtures_track430_sse.mjs';
import {
  defineTrack430Probe,
  withBoundedTimeout,
  settleAndAssertClean,
} from './track430_harness.mjs';

const SIMPLE_TOOL_DEFS = [
  { id: 'scene.tree', summary: 'Read scene tree', params: [], returns: 'array' },
];

export async function createModeCopilot(mode, { CopilotClass, installToolCalling, onToolCall, onEvent } = {}) {
  const copilot = createDomlessCopilot({ CopilotClass, autoRunCode: false });
  const botMessages = [];
  const thinkingSteps = [];
  copilot._addBotMessage = (msg) => botMessages.push(String(msg || ''));
  copilot._updateThinkingStep = (msg) => thinkingSteps.push(String(msg || ''));
  if (mode === 'bridged') {
    const install = installToolCalling || defaultInstallToolCalling;
    await install(copilot, {
      agent: {
        scene: {
          tree: async () => {
            onToolCall?.();
            return { ok: true, data: [{ name: 'Cube' }] };
          },
        },
      },
      definitions: SIMPLE_TOOL_DEFS,
      onEvent: (ev) => onEvent?.(ev),
    });
  }
  return { copilot, botMessages, thinkingSteps };
}

export function makeNonCoopFetch(baseUrl, handler) {
  const orig = globalThis.fetch;
  return async (url, init) => {
    const raw = String(url);
    if (raw.startsWith('/') || raw.startsWith(baseUrl)) {
      return handler(url, init, orig);
    }
    return orig(url, init);
  };
}

export function createTrack431dTurnProbes(deps = {}) {
  const CopilotClass = deps.AICopilot || undefined;
  const installToolCalling = deps.installToolCalling || defaultInstallToolCalling;
  const recordMode = deps.recordMode || (() => {});
  const skipModes = deps.skipModes || {};
  const onModeSkipped = deps.onModeSkipped || null;

  return [
    defineTrack430Probe({
      id: 'CONC-D-01',
      phase: '4.3.1D',
      suite: 'track431d',
      category: 'turn_epoch',
      classification: 'runtime',
      expectRed: false,
      async run() {
        for (const mode of ['raw', 'bridged']) {
          if (skipModes['CONC-D-01']?.includes(mode)) {
            onModeSkipped?.('CONC-D-01', mode);
            continue;
          }
          const srv = await startSseLoopbackServer(async (_req, res) => {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ choices: [{ message: { content: 'Fallback' } }] }));
          });
          let toolExecs = 0;
          const { copilot, botMessages } = await createModeCopilot(mode, {
            CopilotClass,
            installToolCalling,
            onToolCall: () => { toolExecs += 1; },
          });
          const aEntered = createBarrier();
          const aRelease = createBarrier();
          let signalA = null;
          let signalB = null;
          let fetchCount = 0;
          let pA = null;
          try {
            await withLoopbackFetch(srv.baseUrl, async () => {
              const innerFetch = globalThis.fetch;
              globalThis.fetch = makeNonCoopFetch(srv.baseUrl, async (_url, init) => {
                fetchCount += 1;
                if (fetchCount === 1) {
                  signalA = init?.signal || null;
                  aEntered.resolve();
                  await withBoundedTimeout(aRelease.promise, 1500, 'CONC-D-01 aRelease timeout');
                  const lateContent = mode === 'bridged'
                    ? '```json\n{"tool":"scene.tree","args":[]}\n```'
                    : 'A_LATE_CONTENT';
                  return new Response(JSON.stringify({ choices: [{ message: { content: lateContent } }] }), {
                    status: 200,
                    headers: { 'content-type': 'application/json' },
                  });
                }
                signalB = init?.signal || null;
                return new Response(JSON.stringify({ choices: [{ message: { content: 'B_CLEAN_OK' } }] }), {
                  status: 200,
                  headers: { 'content-type': 'application/json' },
                });
              });
              try {
                pA = copilot.sendPrompt('Prompt_A');
                await withBoundedTimeout(aEntered.promise, 1000, 'Prompt_A never entered fetch');
                assert.equal(copilot.isGenerating, true);

                // Active A before Stop MUST block B with 0 extra fetch
                const blockedB = await withBoundedTimeout(copilot.sendPrompt('B_before_stop'), 1000);
                assert.equal(blockedB.ok, false, `${mode}: Active A before Stop must block B`);
                assert.equal(blockedB.error, 'Empty prompt or generation already in progress');
                assert.equal(fetchCount, 1, `${mode}: Blocked B must issue 0 fetch`);

                // Stop A -> immediately unlocks B
                copilot.stopGeneration();
                assert.equal(signalA?.aborted, true, `${mode}: Stop must abort signalA`);
                assert.equal(copilot.isGenerating, false, `${mode}: Stop must release isGenerating immediately`);

                const resB = await withBoundedTimeout(copilot.sendPrompt('B_after_stop'), 1000, `${mode}: B_after_stop hung`);
                assert.equal(resB.ok, true, `${mode}: B after Stop must succeed immediately, got ${JSON.stringify(resB)}`);
                assert.equal(resB.explanation, 'B_CLEAN_OK');
                assert.ok(signalB && signalB !== signalA, `${mode}: B must use fresh AbortSignal distinct from signalA`);
                assert.equal(signalB.aborted, false);

                // Release late A -> must settle aborted with 0 tool exec & 0 UI/history leak
                aRelease.resolve();
                const [resA] = await settleAndAssertClean([pA], { timeoutMs: 1000 });
                assert.equal(resA.value?.ok, false);
                assert.equal(resA.value?.aborted, true, `${mode}: Late A must settle aborted=true`);
                assert.equal(toolExecs, 0, `${mode}: Late A must execute 0 tools`);
                assert.deepEqual(botMessages, ['B_CLEAN_OK'], `${mode}: Late A leaked into botMessages`);
                assert.equal(copilot.conversationContext.turns.length, 2, `${mode}: Only B pair may exist in history`);
                assert.equal(copilot.conversationContext.turns[1].text, 'B_CLEAN_OK');
                recordMode('CONC-D-01', mode, { evidence: true });
              } finally {
                globalThis.fetch = innerFetch;
              }
            });
          } finally {
            aRelease.resolve();
            await settleAndAssertClean([pA].filter(Boolean));
            await srv.close();
          }
        }
      },
    }),

    defineTrack430Probe({
      id: 'CONC-D-02a',
      phase: '4.3.1D',
      suite: 'track431d',
      category: 'turn_epoch',
      classification: 'runtime',
      expectRed: false,
      async run() {
        for (const mode of ['raw', 'bridged']) {
          const srv = await startSseLoopbackServer(async (_req, res) => {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ choices: [{ message: { content: 'Fallback' } }] }));
          });
          let lateEvents = 0;
          const { copilot, botMessages } = await createModeCopilot(mode, {
            CopilotClass,
            installToolCalling,
            onEvent: (ev) => {
              if (String(ev?.text || '').includes('A_LATE_DURING_B')) lateEvents += 1;
            },
          });
          const aEntered = createBarrier();
          const aRelease = createBarrier();
          const bEntered = createBarrier();
          const bHold = createBarrier();
          let signalA = null;
          let signalB = null;
          let reqIdx = 0;
          let pA = null;
          let pB = null;
          try {
            await withLoopbackFetch(srv.baseUrl, async () => {
              const innerFetch = globalThis.fetch;
              globalThis.fetch = makeNonCoopFetch(srv.baseUrl, async (_url, init) => {
                reqIdx += 1;
                if (reqIdx === 1) {
                  signalA = init?.signal || null;
                  aEntered.resolve();
                  await withBoundedTimeout(aRelease.promise, 1500);
                  return new Response(JSON.stringify({ choices: [{ message: { content: 'A_LATE_DURING_B' } }] }), {
                    status: 200,
                    headers: { 'content-type': 'application/json' },
                  });
                }
                signalB = init?.signal || null;
                bEntered.resolve();
                await withBoundedTimeout(bHold.promise, 1500);
                if (signalB?.aborted) throw new DOMException('Aborted', 'AbortError');
                return new Response(JSON.stringify({ choices: [{ message: { content: 'B_SHOULD_ABORT' } }] }), {
                  status: 200,
                  headers: { 'content-type': 'application/json' },
                });
              });
              try {
                pA = copilot.sendPrompt('Prompt_A_during');
                await withBoundedTimeout(aEntered.promise, 1000);
                copilot.stopGeneration();
                pB = copilot.sendPrompt('Prompt_B_during');
                await withBoundedTimeout(bEntered.promise, 1000, `${mode}: Prompt_B never entered fetch`);

                const planBeforeASettle = copilot._activeTurnPlan;
                const acBeforeASettle = copilot._activeAbortController;
                assert.ok(planBeforeASettle, `${mode}: B must own _activeTurnPlan`);
                assert.ok(acBeforeASettle, `${mode}: B must own _activeAbortController`);

                // Schedule: A settles WHILE B is active
                aRelease.resolve();
                const [resA] = await settleAndAssertClean([pA], { timeoutMs: 1000 });
                assert.equal(resA.value?.aborted, true, `${mode}: Late A during B must return aborted=true`);
                assert.equal(copilot.isGenerating, true, `${mode}: during_b — late A finally must NOT reset isGenerating of B`);
                assert.equal(copilot._activeTurnPlan, planBeforeASettle, `${mode}: during_b — late A must NOT clear B _activeTurnPlan`);
                assert.equal(copilot._activeAbortController, acBeforeASettle, `${mode}: during_b — late A must NOT clear B _activeAbortController`);
                assert.equal(signalB.aborted, false, `${mode}: during_b — late A must NOT abort signalB`);
                assert.equal(botMessages.filter((m) => m.includes('A_LATE_DURING_B')).length, 0);
                assert.equal(copilot.conversationContext.turns.length, 0);
                assert.equal(lateEvents, 0, `${mode}: during_b — late A must NOT fire onEvent`);

                // Stop B cleanly
                copilot.stopGeneration();
                assert.equal(signalB.aborted, true, `${mode}: during_b — Stop B must abort signalB`);
                bHold.resolve();
                const [resB] = await settleAndAssertClean([pB], { timeoutMs: 1000 });
                assert.equal(resB.value?.aborted, true);
                assert.equal(copilot.isGenerating, false);
                recordMode('CONC-D-02a', mode, { evidence: true });
              } finally {
                globalThis.fetch = innerFetch;
              }
            });
          } finally {
            aRelease.resolve();
            bHold.resolve();
            await settleAndAssertClean([pA, pB].filter(Boolean));
            await srv.close();
          }
        }
      },
    }),

    defineTrack430Probe({
      id: 'CONC-D-02b',
      phase: '4.3.1D',
      suite: 'track431d',
      category: 'turn_epoch',
      classification: 'runtime',
      expectRed: false,
      async run() {
        for (const mode of ['raw', 'bridged']) {
          const srv = await startSseLoopbackServer(async (_req, res) => {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ choices: [{ message: { content: 'Fallback' } }] }));
          });
          const { copilot, botMessages } = await createModeCopilot(mode, { CopilotClass, installToolCalling });
          const aEntered = createBarrier();
          const aRelease = createBarrier();
          let reqIdx = 0;
          let pA = null;
          try {
            await withLoopbackFetch(srv.baseUrl, async () => {
              const innerFetch = globalThis.fetch;
              globalThis.fetch = makeNonCoopFetch(srv.baseUrl, async () => {
                reqIdx += 1;
                if (reqIdx === 1) {
                  aEntered.resolve();
                  await withBoundedTimeout(aRelease.promise, 1500);
                  return new Response(JSON.stringify({ choices: [{ message: { content: 'A_LATE_AFTER_B' } }] }), {
                    status: 200,
                    headers: { 'content-type': 'application/json' },
                  });
                }
                return new Response(JSON.stringify({ choices: [{ message: { content: 'B_COMPLETED_FIRST' } }] }), {
                  status: 200,
                  headers: { 'content-type': 'application/json' },
                });
              });
              try {
                pA = copilot.sendPrompt('Prompt_A_after');
                await withBoundedTimeout(aEntered.promise, 1000);
                copilot.stopGeneration();

                const resB = await withBoundedTimeout(copilot.sendPrompt('Prompt_B_after'), 1000);
                assert.equal(resB.ok, true, `${mode}: after_b — B must succeed`);
                assert.equal(resB.explanation, 'B_COMPLETED_FIRST');
                assert.equal(copilot.isGenerating, false);
                const turnsAfterB = structuredClone(copilot.conversationContext.turns);
                const msgsAfterB = [...botMessages];
                assert.deepEqual(msgsAfterB, ['B_COMPLETED_FIRST']);

                // Schedule: A settles AFTER B already completed
                aRelease.resolve();
                const [resA] = await settleAndAssertClean([pA], { timeoutMs: 1000 });
                assert.equal(resA.value?.aborted, true, `${mode}: after_b — late A must settle aborted=true`);
                assert.deepEqual(botMessages, msgsAfterB, `${mode}: after_b — late A contaminated botMessages`);
                assert.deepEqual(copilot.conversationContext.turns, turnsAfterB, `${mode}: after_b — late A contaminated history`);
                assert.equal(copilot.isGenerating, false);
                recordMode('CONC-D-02b', mode, { evidence: true });
              } finally {
                globalThis.fetch = innerFetch;
              }
            });
          } finally {
            aRelease.resolve();
            await settleAndAssertClean([pA].filter(Boolean));
            await srv.close();
          }
        }
      },
    }),

    defineTrack430Probe({
      id: 'CONC-D-03',
      phase: '4.3.1D',
      suite: 'track431d',
      category: 'turn_epoch',
      classification: 'runtime',
      expectRed: false,
      async run() {
        for (const mode of ['raw', 'bridged']) {
          const srv = await startSseLoopbackServer(async (_req, res) => {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ choices: [{ message: { content: 'Fallback' } }] }));
          });
          const { copilot, botMessages } = await createModeCopilot(mode, { CopilotClass, installToolCalling });
          const entered = [createBarrier(), createBarrier(), createBarrier()];
          const release = [createBarrier(), createBarrier(), createBarrier()];
          let reqIdx = 0;
          let pA = null;
          let pB = null;
          let pC = null;
          try {
            await withLoopbackFetch(srv.baseUrl, async () => {
              const innerFetch = globalThis.fetch;
              globalThis.fetch = makeNonCoopFetch(srv.baseUrl, async () => {
                const idx = reqIdx++;
                entered[idx].resolve();
                await withBoundedTimeout(release[idx].promise, 1500);
                const label = idx === 0 ? 'LATE_A' : (idx === 1 ? 'LATE_B' : 'FINAL_C');
                return new Response(JSON.stringify({ choices: [{ message: { content: label } }] }), {
                  status: 200,
                  headers: { 'content-type': 'application/json' },
                });
              });
              try {
                pA = copilot.sendPrompt('Chain_A');
                await withBoundedTimeout(entered[0].promise, 1000);
                copilot.stopGeneration();

                pB = copilot.sendPrompt('Chain_B');
                await withBoundedTimeout(entered[1].promise, 1000);
                copilot.stopGeneration();

                pC = copilot.sendPrompt('Chain_C');
                await withBoundedTimeout(entered[2].promise, 1000);

                // Reverse order settlement: B during C, then C completes, then A after C
                release[1].resolve();
                const [resB] = await settleAndAssertClean([pB], { timeoutMs: 1000 });
                assert.equal(resB.value?.aborted, true);
                assert.equal(copilot.isGenerating, true, `${mode}: Late B must not reset C`);

                release[2].resolve();
                const [resC] = await settleAndAssertClean([pC], { timeoutMs: 1000 });
                assert.equal(resC.value?.ok, true);
                assert.equal(resC.value?.explanation, 'FINAL_C');

                release[0].resolve();
                const [resA] = await settleAndAssertClean([pA], { timeoutMs: 1000 });
                assert.equal(resA.value?.aborted, true);

                assert.deepEqual(botMessages, ['FINAL_C'], `${mode}: Only FINAL_C may appear in botMessages`);
                assert.equal(copilot.conversationContext.turns.length, 2, `${mode}: Only C user/assistant pair may commit`);
                assert.equal(copilot.conversationContext.turns[1].text, 'FINAL_C');
                assert.equal(copilot.isGenerating, false);
                recordMode('CONC-D-03', mode, { evidence: true });
              } finally {
                globalThis.fetch = innerFetch;
              }
            });
          } finally {
            release.forEach((b) => b.resolve());
            await settleAndAssertClean([pA, pB, pC].filter(Boolean));
            await srv.close();
          }
        }
      },
    }),
  ];
}

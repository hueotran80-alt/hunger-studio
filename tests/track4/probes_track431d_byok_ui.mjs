/**
 * Track 4.3.1D Probes — BYOK/Auth Policy Barrier, Stop Reentrancy & Stream UI Isolation.
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { installToolCalling as defaultInstallToolCalling } from '../../js/ai/agent-tool-bridge.js';
import { executeAuthorizedAiFetch as defaultExecuteAuthorizedAiFetch } from '../../js/ai/ai-request-policy.js';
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
import { createModeCopilot, makeNonCoopFetch } from './probes_track431d_turns.mjs';

export function createTrack431dByokUiProbes(deps = {}) {
  const CopilotClass = deps.AICopilot || undefined;
  const installToolCalling = deps.installToolCalling || defaultInstallToolCalling;
  const executeAuthorizedAiFetch = deps.executeAuthorizedAiFetch || defaultExecuteAuthorizedAiFetch;
  const recordMode = deps.recordMode || (() => {});

  return [
    defineTrack430Probe({
      id: 'CONC-D-04a',
      phase: '4.3.1D',
      suite: 'track431d',
      category: 'byok_isolation',
      classification: 'runtime',
      expectRed: false,
      async run() {
        for (const mode of ['raw', 'bridged']) {
          const sentinel = `sk-d4a-${crypto.randomBytes(12).toString('hex')}`;
          const srv = await startSseLoopbackServer(async (_req, res) => {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ choices: [{ message: { content: 'BYOK_B_OK' } }] }));
          });
          const { copilot } = await createModeCopilot(mode, { CopilotClass, installToolCalling });
          const origWindow = globalThis.window;
          const refreshGate = createBarrier();
          const refreshEntered = createBarrier();
          let refreshCount = 0;
          const cloudClient = {
            sessionVersion: 1,
            session: { user: { id: 'usr_d4a' }, accessToken: 'jwt_d4a_tok' },
            isSignedIn: () => true,
            absoluteUrl: (p) => `${srv.baseUrl}${p}`,
            _ensureFresh: async () => {
              refreshCount += 1;
              if (refreshCount === 1) {
                refreshEntered.resolve();
                await withBoundedTimeout(refreshGate.promise, 1500);
              }
            },
          };
          globalThis.window = {
            location: { origin: srv.baseUrl, href: `${srv.baseUrl}/` },
            app: { cloud: cloudClient },
            cloudClient,
          };
          copilot._setByokKey('openai', sentinel);
          let pA = null;
          let seenByokOnB = false;
          try {
            await withLoopbackFetch(srv.baseUrl, async () => {
              const innerFetch = globalThis.fetch;
              globalThis.fetch = makeNonCoopFetch(srv.baseUrl, async (url, init) => {
                if (init?.headers?.['X-AI-Provider-Key'] === sentinel) seenByokOnB = true;
                return innerFetch(url, init);
              });
              try {
                pA = copilot.sendPrompt('BYOK_Turn_A');
                await withBoundedTimeout(refreshEntered.promise, 1000, `${mode}: A never reached _ensureFresh`);
                const planA = copilot._activeTurnPlan;
                assert.ok(planA?.credentialRef, `${mode}: Turn A must carry revocable credentialRef`);

                // Stop A: MUST revoke planA.credentialRef while preserving saved user BYOK for Turn B
                copilot.stopGeneration();
                assert.equal(planA.credentialRef.readKey(), null, `${mode}: Stop must immediately revoke Turn A credentialRef`);

                const resB = await withBoundedTimeout(copilot.sendPrompt('BYOK_Turn_B'), 1000);
                assert.equal(resB.ok, true, `${mode}: Turn B must succeed with preserved BYOK`);
                assert.equal(seenByokOnB, true, `${mode}: Turn B must send saved BYOK key`);
                assert.equal(srv.requests.length, 1, `${mode}: Only Turn B may hit network before A resumes`);

                refreshGate.resolve();
                const [resA] = await settleAndAssertClean([pA], { timeoutMs: 1000 });
                assert.equal(resA.value?.aborted, true, `${mode}: Stopped A must settle aborted=true`);
                assert.equal(srv.requests.length, 1, `${mode}: Stopped A must issue 0 fetch after B reset _userAborted`);
                recordMode('CONC-D-04a', mode, { evidence: true });
              } finally {
                globalThis.fetch = innerFetch;
              }
            });
          } finally {
            refreshGate.resolve();
            await settleAndAssertClean([pA].filter(Boolean));
            globalThis.window = origWindow;
            await srv.close();
          }
        }
      },
    }),

    defineTrack430Probe({
      id: 'CONC-D-04b',
      phase: '4.3.1D',
      suite: 'track431d',
      category: 'byok_isolation',
      classification: 'runtime',
      expectRed: false,
      async run() {
        // Isolated managed-turn policy test: signal=null, no credentialRef -> ONLY turnPlan.turn.isActive() blocks fetch!
        const copilot = createDomlessCopilot({ CopilotClass, autoRunCode: false });
        assert.ok(copilot._turnController, 'AICopilot must expose _turnController for Turn-Epoch policy');
        const turnA = copilot._turnController.beginTurn();
        assert.ok(turnA && turnA.isActive(), 'turnA must be active');
        copilot.stopGeneration();
        assert.equal(turnA.isActive(), false, 'turnA must become inactive after Stop');

        const turnB = copilot._turnController.beginTurn();
        copilot._userAborted = false;
        assert.ok(turnB && turnB.isActive());

        let fetches = 0;
        const origFetch = globalThis.fetch;
        globalThis.fetch = async () => {
          fetches += 1;
          return new Response('{}', { status: 200 });
        };
        try {
          await assert.rejects(
            () => executeAuthorizedAiFetch({
              turnPlan: {
                provider: 'openai',
                model: 'gpt-4o-mini',
                authMode: 'managed',
                useCloudRoute: false,
                apiPath: '/api/ai/chat',
                trustedUrl: 'http://127.0.0.1:8080/api/ai/chat',
                expectedAccountId: 'anon',
                expectedSessionVersion: 0,
                turn: turnA,
              },
              copilot,
              cloudClient: null,
              location: { origin: 'http://127.0.0.1:8080', href: 'http://127.0.0.1:8080/' },
              signal: null,
              body: '{}',
            }),
            (err) => err?.code === 'E_ABORTED',
            'Managed turnPlan with cancelled turn must fail with E_ABORTED even when signal=null and copilot._userAborted=false',
          );
          assert.equal(fetches, 0, 'Cancelled managed turnPlan must issue 0 fetch');
          copilot._turnController.finishTurn(turnB);
          recordMode('CONC-D-04b', 'unit', { evidence: true });
        } finally {
          globalThis.fetch = origFetch;
        }
      },
    }),

    defineTrack430Probe({
      id: 'CONC-D-08',
      phase: '4.3.1D',
      suite: 'track431d',
      category: 'ui_reentrancy',
      classification: 'runtime',
      expectRed: false,
      async run() {
        // Part 1 (unit): Stop synchronous reentrancy + test_dist_production manual _activeAbortController fallback
        {
          const srv = await startSseLoopbackServer(async (_req, res) => {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ choices: [{ message: { content: 'Reentered_B' } }] }));
          });
          const copilot = createDomlessCopilot({ CopilotClass, autoRunCode: false });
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
                  signalA?.addEventListener('abort', () => {
                    pB = copilot.sendPrompt('Sync_Reentry_B');
                  }, { once: true });
                  aEntered.resolve();
                  await withBoundedTimeout(aRelease.promise, 1500);
                  return new Response(JSON.stringify({ choices: [{ message: { content: 'Late_A' } }] }), {
                    status: 200,
                    headers: { 'content-type': 'application/json' },
                  });
                }
                signalB = init?.signal || null;
                bEntered.resolve();
                await withBoundedTimeout(bHold.promise, 1500);
                if (signalB?.aborted) throw new DOMException('Aborted', 'AbortError');
                return new Response(JSON.stringify({ choices: [{ message: { content: 'Reentered_B_OK' } }] }), {
                  status: 200,
                  headers: { 'content-type': 'application/json' },
                });
              });
              try {
                pA = copilot.sendPrompt('Prompt_A_reentry');
                await withBoundedTimeout(aEntered.promise, 1000);
                copilot.stopGeneration();

                assert.ok(pB, 'Synchronous abort listener must have started Turn B');
                await withBoundedTimeout(bEntered.promise, 1000, 'Reentered B never reached fetch');
                assert.equal(copilot.isGenerating, true, 'Stop reentrancy must NOT clobber B isGenerating');
                assert.equal(signalB?.aborted, false, 'Stop reentrancy must NOT abort B newly created AbortController');
                assert.ok(copilot._activeAbortController, 'Stop reentrancy must preserve B _activeAbortController');

                bHold.resolve();
                const [resB] = await settleAndAssertClean([pB], { timeoutMs: 1000 });
                assert.equal(resB.value?.ok, true, `Reentered B must succeed, got ${JSON.stringify(resB.value)}`);
                assert.equal(resB.value?.explanation, 'Reentered_B_OK');

                aRelease.resolve();
                const [resA] = await settleAndAssertClean([pA], { timeoutMs: 1000 });
                assert.equal(resA.value?.aborted, true);

                const manualAc = new AbortController();
                copilot._activeAbortController = manualAc;
                copilot.stopGeneration();
                assert.equal(copilot._userAborted, true);
                assert.equal(manualAc.signal.aborted, true);
                recordMode('CONC-D-08', 'unit', { evidence: true });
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

        // Part 2 (ui): Stream UI Controller & rAF isolation between Turn A and Turn B
        {
          const copilot = createDomlessCopilot({ CopilotClass, autoRunCode: false });
          const bubbles = [];
          const rafQueue = [];
          const origRaf = globalThis.requestAnimationFrame;
          const origCaf = globalThis.cancelAnimationFrame;
          let rafId = 0;
          globalThis.requestAnimationFrame = (cb) => {
            const id = ++rafId;
            rafQueue.push({ id, cb, cancelled: false });
            return id;
          };
          globalThis.cancelAnimationFrame = (id) => {
            const item = rafQueue.find((r) => r.id === id);
            if (item) item.cancelled = true;
          };
          const origDoc = globalThis.document;
          globalThis.document = {
            createElement: () => {
              const el = {
                className: '',
                innerHTML: '',
                textContent: '',
                removed: false,
                parentNode: {
                  removeChild(child) { child.removed = true; },
                },
                querySelector(sel) {
                  if (sel === '.copilot-stream-prose') return el._prose;
                  if (sel === '.copilot-stream-model') return el._model;
                  return null;
                },
                remove() { el.removed = true; },
              };
              el._prose = { innerHTML: '', textContent: '', hidden: true };
              el._model = { textContent: '' };
              bubbles.push(el);
              return el;
            },
          };
          try {
            const flushRafs = () => {
              const pending = rafQueue.splice(0);
              for (const entry of pending) {
                if (!entry.cancelled) entry.cb();
              }
            };
            assert.ok(copilot._turnController, 'AICopilot must have _turnController');
            const turnA = copilot._turnController.beginTurn();
            const uiA = copilot._createStreamUiController(turnA);
            turnA.attachStreamUi(uiA);
            uiA.hooks.onTextDelta('Delta_From_A');
            flushRafs();
            assert.equal(bubbles.length, 1, 'Expected 1 bubble after Turn A delta');
            const bubbleA = bubbles[0];

            copilot.stopGeneration();
            assert.equal(bubbleA.removed, true, 'Stop A must remove bubbleA');

            const turnB = copilot._turnController.beginTurn();
            const uiB = copilot._createStreamUiController(turnB);
            turnB.attachStreamUi(uiB);
            uiB.hooks.onTextDelta('Delta_From_B');
            flushRafs();
            assert.equal(bubbles.length, 2, 'Expected 2 bubbles after Turn B delta');
            const bubbleB = bubbles[1];

            uiA.hooks.onTextDelta('LATE_DELTA_A');
            flushRafs();
            uiA.destroy?.();
            assert.equal(bubbles.length, 2, 'Late A delta must NOT spawn a new stream bubble');
            assert.equal(bubbleB.removed, false, 'Late A cleanup must NOT destroy live bubbleB');
            assert.ok(!String(bubbleB._prose.innerHTML).includes('LATE_DELTA_A'), 'Late A delta must NOT render into bubbleB');
            assert.ok(String(bubbleB._prose.innerHTML).includes('Delta_From_B'), 'bubbleB must preserve Delta_From_B');
            uiB.destroy?.();
            copilot._turnController.finishTurn(turnB);
            recordMode('CONC-D-08', 'ui', { evidence: true });
          } finally {
            globalThis.requestAnimationFrame = origRaf;
            globalThis.cancelAnimationFrame = origCaf;
            globalThis.document = origDoc;
          }
        }
      },
    }),
  ];
}

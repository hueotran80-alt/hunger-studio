/**
 * Track 4.3.1D Probes — Bridged Tool Cancellation, Approve/E_NEEDS_CONFIRM Guards,
 * Real app.js:758 Confirmed Destructive Handler, and Public partialSideEffects Metadata.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as bridgeMod from '../../js/ai/agent-tool-bridge.js';
import { createRealSceneHostWithAgent } from './probes_track431d_runtime.mjs';
import { ROOT } from './test_helpers.mjs';
import {
  createBarrier,
  startSseLoopbackServer,
  createRealSceneHost,
  createDomlessCopilot,
  withLoopbackFetch,
} from './fixtures_track430_sse.mjs';
import {
  defineTrack430Probe,
  withBoundedTimeout,
  settleAndAssertClean,
} from './track430_harness.mjs';

const DESTRUCTIVE_DEFS = [
  { id: 'scene.delete', summary: 'Delete object', params: [{ name: 'id', type: 'string' }], requiresConfirm: true },
  { id: 'scene.clear', summary: 'Clear scene', params: [], requiresConfirm: true },
];

const BATCH_DEFS = [
  { id: 'scene.rename', summary: 'Rename object', params: [{ name: 'id', type: 'string' }, { name: 'name', type: 'string' }] },
  { id: 'scene.tree', summary: 'Read tree', params: [] },
];

export function createTrack431dToolProbes(deps = {}) {
  const CopilotClass = deps.AICopilot || undefined;
  const installToolCalling = deps.installToolCalling || bridgeMod.installToolCalling;
  const createAgentExecutor = deps.createAgentExecutor || bridgeMod.createAgentExecutor;
  const createConfirmedDestructiveHandler = deps.createConfirmedDestructiveHandler || bridgeMod.createConfirmedDestructiveHandler;
  const recordMode = deps.recordMode || (() => {});

  return [
    defineTrack430Probe({
      id: 'CONC-D-06a',
      phase: '4.3.1D',
      suite: 'track431d',
      category: 'tool_cancellation',
      classification: 'runtime',
      expectRed: false,
      async run() {
        // Batch [tool1 (commits tx_1), tool2]: Stop during tool1 -> tool2 NEVER runs, hop2 0 fetch,
        // public sendPrompt returns aborted=true + partialSideEffects=true + committedTxIds=['tx_1'] with 0 raw args/secrets!
        const srv = await startSseLoopbackServer(async (_req, res) => {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            choices: [{
              message: {
                content: '```json\n[{"tool":"scene.rename","args":["obj_1","TOP_SECRET_ARG_VAL"]},{"tool":"scene.tree","args":[]}]\n```',
              },
            }],
          }));
        });
        const copilot = createDomlessCopilot({ CopilotClass, autoRunCode: false });
        const tool1Entered = createBarrier();
        const tool1Release = createBarrier();
        let tool1Calls = 0;
        let tool2Calls = 0;
        let onEventAfterStop = 0;
        let stopped = false;

        await installToolCalling(copilot, {
          agent: {
            scene: {
              rename: async () => {
                tool1Calls += 1;
                tool1Entered.resolve();
                await withBoundedTimeout(tool1Release.promise, 1500);
                const r = { ok: true, data: { renamed: true } };
                Object.defineProperty(r, 'committedTxId', { value: 'tx_commit_06a', enumerable: true });
                return r;
              },
              tree: async () => {
                tool2Calls += 1;
                return { ok: true, data: [] };
              },
            },
          },
          definitions: BATCH_DEFS,
          onEvent: () => {
            if (stopped) onEventAfterStop += 1;
          },
        });

        let pA = null;
        try {
          await withLoopbackFetch(srv.baseUrl, async () => {
            pA = copilot.sendPrompt('Rename and inspect');
            await withBoundedTimeout(tool1Entered.promise, 1000, 'Tool #1 never started');
            stopped = true;
            copilot.stopGeneration();
            tool1Release.resolve();

            const [resA] = await settleAndAssertClean([pA], { timeoutMs: 1000 });
            const out = resA.value;
            assert.equal(out?.ok, false);
            assert.equal(out?.aborted, true, `Expected aborted=true, got ${JSON.stringify(out)}`);
            assert.equal(out?.partialSideEffects, true, `Public sendPrompt must preserve partialSideEffects=true, got ${JSON.stringify(out)}`);
            assert.deepEqual(out?.committedTxIds, ['tx_commit_06a'], `Public sendPrompt must preserve committedTxIds, got ${JSON.stringify(out)}`);
            assert.ok(!JSON.stringify(out).includes('TOP_SECRET_ARG_VAL'), 'Public aborted response must NEVER leak raw tool args');
            assert.equal(tool1Calls, 1);
            assert.equal(tool2Calls, 0, 'Tool #2 must NEVER execute after Stop');
            assert.equal(srv.requests.length, 1, 'Hop #2 must issue 0 fetch after Stop');
            assert.equal(onEventAfterStop, 0, 'Late tool onEvent must NOT fire after Stop');
            assert.equal(copilot.conversationContext.turns.length, 0);
          });
        } finally {
          tool1Release.resolve();
          await settleAndAssertClean([pA].filter(Boolean));
          await srv.close();
        }

        // Case 2: Real Agent + HTTP loopback + default transport:
        // Hop 1 commits real scene.rename (tx_1); Stop during Hop 2 causes await chat() to reject AbortError
        // AND late-resolve variant -> BOTH must preserve partialSideEffects=true & committedTxIds without leaking args/secrets!
        for (const hop2Mode of ['reject', 'late_resolve']) {
          const host = await createRealSceneHostWithAgent({ withCube: true, createAgent: deps.createAgent });
          const hop2Entered = createBarrier();
          const hop2Release = createBarrier();
          const secretArg = `SECRET_RENAME_${hop2Mode}_sk-fake-999999999999`;
          let reqCount = 0;
          const srv2 = await startSseLoopbackServer(async (_req, res) => {
            reqCount += 1;
            if (reqCount === 1) {
              res.writeHead(200, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({
                choices: [{
                  message: {
                    content: `\`\`\`json\n{"tool":"scene.rename","args":[${JSON.stringify(host.cubeId)},${JSON.stringify(secretArg)}]}\n\`\`\``,
                  },
                }],
              }));
              return;
            }
            hop2Entered.resolve();
            await withBoundedTimeout(hop2Release.promise, 1500).catch(() => {});
            if (!res.writableEnded) {
              res.writeHead(200, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ choices: [{ message: { content: 'Late hop 2 reply' } }] }));
            }
          });
          const copilot2 = createDomlessCopilot({ CopilotClass, autoRunCode: false });
          let pHop2 = null;
          try {
            if (hop2Mode === 'reject') {
              await installToolCalling(copilot2, {
                agent: host.agent,
                definitions: BATCH_DEFS,
              });
            } else {
              await installToolCalling(copilot2, {
                agent: host.agent,
                definitions: BATCH_DEFS,
                transport: async (_messages, _provider, _plan, stepOpts) => {
                  if (stepOpts.step === 1) {
                    const r = await fetch(`${srv2.baseUrl}/api/ai/chat`, { method: 'POST', body: '{}' });
                    const j = await r.json();
                    return j.choices[0].message.content;
                  }
                  hop2Entered.resolve();
                  await withBoundedTimeout(hop2Release.promise, 1500);
                  return 'Late resolved hop 2 text';
                },
              });
            }
            await withLoopbackFetch(srv2.baseUrl, async () => {
              pHop2 = copilot2.sendPrompt(`Rename cube (${hop2Mode})`);
              await withBoundedTimeout(hop2Entered.promise, 1500, `${hop2Mode}: Hop 2 never started`);
              assert.equal(host.cube.name, secretArg, `${hop2Mode}: Hop 1 real agent scene.rename must have committed before Hop 2`);
              copilot2.stopGeneration();
              hop2Release.resolve();

              const [res2] = await settleAndAssertClean([pHop2], { timeoutMs: 1500 });
              const out2 = res2.value;
              assert.equal(out2?.ok, false, `${hop2Mode}: aborted sendPrompt must return ok=false`);
              assert.equal(out2?.aborted, true, `${hop2Mode}: aborted sendPrompt must return aborted=true`);
              assert.equal(
                out2?.partialSideEffects,
                true,
                `${hop2Mode}: Hop 2 abort after committed Hop 1 must preserve partialSideEffects=true, got ${JSON.stringify(out2)}`,
              );
              assert.ok(
                Array.isArray(out2?.committedTxIds) && out2.committedTxIds.length === 1 && /^tx_\d+$/.test(out2.committedTxIds[0]),
                `${hop2Mode}: Hop 2 abort must preserve real committedTxIds=['tx_N'], got ${JSON.stringify(out2)}`,
              );
              assert.ok(!JSON.stringify(out2).includes(secretArg), `${hop2Mode}: must NEVER leak tool args or secrets`);
              assert.equal(copilot2.conversationContext.turns.length, 0, `${hop2Mode}: aborted turn must not commit to conversationContext`);
            });
          } finally {
            hop2Release.resolve();
            await settleAndAssertClean([pHop2].filter(Boolean));
            await srv2.close();
            host.cleanup();
          }
        }
        recordMode('CONC-D-06a', 'bridged', { evidence: true });
      },
    }),

    defineTrack430Probe({
      id: 'CONC-D-06b',
      phase: '4.3.1D',
      suite: 'track431d',
      category: 'tool_cancellation',
      classification: 'runtime',
      expectRed: false,
      async run() {
        const defs = new Map(DESTRUCTIVE_DEFS.map((d) => [d.id, d]));

        // Case 1: Stop during await approve, approve later resolves true -> fn runs 0 times!
        const approveEntered = createBarrier();
        const approveRelease = createBarrier();
        let fnCalls = 0;
        const ac1 = new AbortController();
        const exec1 = createAgentExecutor(
          { scene: { delete: async () => { fnCalls += 1; return { ok: true, data: { deleted: true } }; } } },
          {
            defs,
            approve: async () => {
              approveEntered.resolve();
              await withBoundedTimeout(approveRelease.promise, 1500);
              return true;
            },
          },
        );
        const p1 = exec1.execute({ tool: 'scene.delete', args: ['obj_1'] }, { signal: ac1.signal });
        await withBoundedTimeout(approveEntered.promise, 1000);
        ac1.abort();
        approveRelease.resolve();
        const r1 = await withBoundedTimeout(p1, 1000);
        assert.equal(r1.ok, false, 'Aborted during approve must fail');
        assert.equal(r1.error?.code, 'E_ABORTED', `Expected E_ABORTED, got ${JSON.stringify(r1)}`);
        assert.equal(fnCalls, 0, 'Late approve=true after Stop must execute fn 0 times');

        // Case 2: Abort queued in microtask before dispatch of non-destructive tool -> fn runs 0 times!
        let fn2Calls = 0;
        const ac2 = new AbortController();
        const defs2 = new Map(BATCH_DEFS.map((d) => [d.id, d]));
        const exec2 = createAgentExecutor(
          { scene: { tree: () => { fn2Calls += 1; return { ok: true, data: [] }; } } },
          { defs: defs2 },
        );
        const p2 = exec2.execute({ tool: 'scene.tree', args: [] }, { signal: ac2.signal });
        // Abort synchronously BEFORE Promise.resolve().then(...) microtask dispatches fn!
        ac2.abort();
        const r2 = await withBoundedTimeout(p2, 1000);
        assert.equal(r2.ok, false);
        assert.equal(r2.error?.code, 'E_ABORTED', `Microtask abort before fn must return E_ABORTED, got ${JSON.stringify(r2)}`);
        assert.equal(fn2Calls, 0, 'Microtask abort before dispatch must execute fn 0 times');
        recordMode('CONC-D-06b', 'unit', { evidence: true });
      },
    }),

    defineTrack430Probe({
      id: 'CONC-D-06c',
      phase: '4.3.1D',
      suite: 'track431d',
      category: 'tool_cancellation',
      classification: 'runtime',
      expectRed: false,
      async run() {
        const defs = new Map(DESTRUCTIVE_DEFS.map((d) => [d.id, d]));

        // Branch 1: Tool RETURNS { ok: false, error: { code: 'E_NEEDS_CONFIRM' } } after Stop -> 0 onConfirmedDestructive
        for (const mode of ['return_err', 'throw_err']) {
          const ac = new AbortController();
          const toolEntered = createBarrier();
          const toolRelease = createBarrier();
          let fallbackCalls = 0;
          const exec = createAgentExecutor(
            {
              scene: {
                delete: async () => {
                  toolEntered.resolve();
                  await withBoundedTimeout(toolRelease.promise, 1500);
                  if (mode === 'throw_err') {
                    throw Object.assign(new Error('Needs confirm'), { code: 'E_NEEDS_CONFIRM' });
                  }
                  return { ok: false, error: { code: 'E_NEEDS_CONFIRM', message: 'Needs confirm' } };
                },
              },
            },
            {
              defs,
              approve: () => true,
              onConfirmedDestructive: async () => {
                fallbackCalls += 1;
                return { deleted: true };
              },
            },
          );
          const p = exec.execute({ tool: 'scene.delete', args: ['obj_1'] }, { signal: ac.signal });
          await withBoundedTimeout(toolEntered.promise, 1000);
          ac.abort();
          toolRelease.resolve();
          const res = await withBoundedTimeout(p, 1000);
          assert.equal(res.ok, false, `${mode}: Aborted E_NEEDS_CONFIRM must fail`);
          assert.equal(res.error?.code, 'E_ABORTED', `${mode}: Expected E_ABORTED, got ${JSON.stringify(res)}`);
          assert.equal(fallbackCalls, 0, `${mode}: onConfirmedDestructive must run 0 times after Stop`);
        }

        recordMode('CONC-D-06c', 'unit', { evidence: true });
      },
    }),

    defineTrack430Probe({
      id: 'CONC-D-06d',
      phase: '4.3.1D',
      suite: 'track431d',
      category: 'tool_cancellation',
      classification: 'runtime',
      expectRed: false,
      async run() {
        // Verify js/app.js wires the shared production handler (no drifting duplicate)
        const appSrc = fs.readFileSync(path.join(ROOT, 'js/app.js'), 'utf8');
        assert.ok(
          appSrc.includes('createConfirmedDestructiveHandler'),
          'js/app.js must wire createConfirmedDestructiveHandler for onConfirmedDestructive',
        );
        assert.equal(
          typeof createConfirmedDestructiveHandler,
          'function',
          'agent-tool-bridge.js must export createConfirmedDestructiveHandler',
        );

        const host = await createRealSceneHost({ withCube: true });
        const origWindow = globalThis.window;
        const infoEntered = createBarrier();
        const infoRelease = createBarrier();
        let removeCalls = 0;
        let clearCalls = 0;
        const origRemove = host.sm.removeObject.bind(host.sm);
        host.sm.removeObject = (...args) => {
          removeCalls += 1;
          return origRemove(...args);
        };
        const origClear = host.studio.clearScene.bind(host.studio);
        host.studio.clearScene = (...args) => {
          clearCalls += 1;
          return origClear(...args);
        };
        globalThis.window = {
          agent: {
            scene: {
              info: async () => {
                infoEntered.resolve();
                await withBoundedTimeout(infoRelease.promise, 1500);
                return { ok: true, data: { uuid: host.cube.uuid } };
              },
            },
          },
          dispatchEvent: () => {},
        };
        try {
          const handler = createConfirmedDestructiveHandler({
            sceneManager: host.sm,
            studio: host.studio,
            aiCopilot: { conversationContext: { createdObjects: ['ExistingCube'], lastModelType: 'cube' } },
            outliner: { render: () => {} },
          });

          // 1) scene.delete: target lookup falls through to await window.agent.scene.info(targetId);
          //    Stop during await scene.info -> sm.removeObject MUST run 0 times!
          const acDel = new AbortController();
          const pDel = handler('scene.delete', ['lookup_via_info_id'], { signal: acDel.signal });
          await withBoundedTimeout(infoEntered.promise, 1000, 'scene.info was never awaited');
          acDel.abort();
          infoRelease.resolve();
          const resDel = await withBoundedTimeout(pDel, 1000).catch((err) => {
            assert.fail(`Aborted scene.delete after await scene.info must return null cleanly, threw ${err?.code || err?.message}`);
          });
          assert.equal(resDel, null, 'Aborted scene.delete after await scene.info must return null');
          assert.equal(removeCalls, 0, 'Aborted scene.delete after await scene.info must call sm.removeObject 0 times');
          assert.ok(host.scene.getObjectByName('ExistingCube'), 'ExistingCube must remain intact');

          // 2) scene.clear when already aborted -> studio.clearScene runs 0 times!
          const acClr = new AbortController();
          acClr.abort();
          const resClr = await handler('scene.clear', [], { signal: acClr.signal });
          assert.equal(resClr, null);
          assert.equal(clearCalls, 0, 'Aborted scene.clear must call studio.clearScene 0 times');

          recordMode('CONC-D-06d', 'unit', { evidence: true });
        } finally {
          infoRelease.resolve();
          host.sm.removeObject = origRemove;
          host.studio.clearScene = origClear;
          globalThis.window = origWindow;
          host.cleanup();
        }
      },
    }),
  ];
}

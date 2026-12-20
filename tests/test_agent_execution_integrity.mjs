/**
 * Track 4 — Agent Execution Integrity & Inspect Cleanup Regression Suite (F01–F05).
 * Tests production orchestration (installAgentOrchestrator + AICopilot.sendPrompt),
 * real SceneManager, real CommandRegistry, real TxManager/MutationGuard, and
 * both RegistryToolExecutor and legacy createAgentExecutor.
 */
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AICopilot as DefaultAICopilot } from '../js/ai/ai-copilot.js';
import {
  installAgentOrchestrator as defaultInstallAgentOrchestrator,
  undoAgentTurnTrace as defaultUndoAgentTurnTrace,
} from '../js/ai/agent-orchestrator.js';
import {
  uninstallToolCalling as defaultUninstallToolCalling,
} from '../js/ai/agent-tool-bridge.js';
import { buildAgentTurnTrace as defaultBuildAgentTurnTrace } from '../js/ai/agent-observation.js';
import { createDomlessCopilot } from './track4/fixtures_track430_sse.mjs';
import { withBrowserEnv, withMockLoopback } from './track4/fixtures_track431a2_dom.mjs';
import { createHost, sendOpenAiSse, makeManualBox } from './track4/fixtures_agent_integrity.mjs';
import { createExecutionProbes } from './track4/agent_execution_probes.mjs';

export function createAgentIntegrityProbes(deps = {}) {
  const AICopilotClass = deps.AICopilot || DefaultAICopilot;
  const installAgentOrchestrator = deps.installAgentOrchestrator || defaultInstallAgentOrchestrator;
  const undoAgentTurnTrace = deps.undoAgentTurnTrace || defaultUndoAgentTurnTrace;
  const uninstallToolCalling = deps.uninstallToolCalling || defaultUninstallToolCalling;
  const buildAgentTurnTrace = deps.buildAgentTurnTrace || defaultBuildAgentTurnTrace;

  return [
    {
      id: 'INT-01',
      title: 'F01: Agent Undo strictly enforces per-command ownership (no undoDelta fallback, fail-closed, per-step re-check)',
      async run() {
        // (a) Production sendPrompt only calls scene.tree; user adds manual object between hop 1 and hop 2
        const host = await createHost(deps, { withCube: true });
        await withBrowserEnv({}, async () => {
          await withMockLoopback(async (req, res, state) => {
            state.requests.push(JSON.parse(req.rawBody));
            if (state.requests.length === 1) {
              sendOpenAiSse(res, ['```json\n{"tool":"scene.tree","args":[{}]}\n```']);
              return;
            }
            // User performs manual edit between hop 1 and hop 2
            host.sm.addObject(makeManualBox('UserManualBox'), null, true, true);
            sendOpenAiSse(res, ['Scene hiện có ExistingCube.']);
          }, async () => {
            const copilot = createDomlessCopilot({ autoRunCode: true, CopilotClass: AICopilotClass });
            copilot.settings.provider = 'openai';
            copilot.serverCapabilities = { openai: true };
            await installAgentOrchestrator(copilot, {
              agent: host.agent,
              commandRegistry: host.commandRegistry,
              maxSteps: 4,
            });
            try {
              const out = await copilot.sendPrompt('Xem cấu trúc scene');
              assert.equal(out.ok, true, `sendPrompt should succeed, got ${JSON.stringify(out)}`);
              assert.deepEqual(out.turnTrace.committedTxIds, [], 'Read-only scene.tree must have empty committedTxIds');
              assert.equal(out.turnTrace.undoSteps, 0, 'turnTrace.undoSteps must reflect owned committed transactions only (0)');
              assert.equal(out.turnTrace.canUndo, false, 'turnTrace.canUndo must be false when committedTxIds is empty even if undoDelta=1');

              const undoRes = await copilot.undoLastAgentTurn();
              assert.equal(undoRes.ok, false, 'undoLastAgentTurn must refuse when no agent tx was committed');
              assert.equal(undoRes.code, 'E_NOTHING_TO_UNDO', `Expected E_NOTHING_TO_UNDO, got ${JSON.stringify(undoRes)}`);
              assert.ok(host.scene.getObjectByName('UserManualBox'), 'UserManualBox must NEVER be removed by agent undo');
              assert.equal(host.sm.undoStack.length, 1, 'User undoStack entry must remain untouched');
            } finally {
              uninstallToolCalling(copilot);
            }
          });
        });

        // (b) Forged/legacy trace with empty committedTxIds but undoSteps=1 & canUndo=true MUST fail closed
        const forgedTrace = Object.freeze({
          steps: 1,
          toolCount: 1,
          tools: ['scene.tree'],
          committedTxIds: [],
          undoDepthBefore: 0,
          undoDepthAfter: 1,
          undoSteps: 1,
          canUndo: true,
          executionMode: 'full',
          routedViaRegistry: true,
        });
        const forgedRes = await undoAgentTurnTrace({
          trace: forgedTrace,
          commandRegistry: host.commandRegistry,
          agent: host.agent,
        });
        assert.equal(forgedRes.ok, false, 'undoAgentTurnTrace must fail closed on empty committedTxIds even if undoSteps=1');
        assert.equal(forgedRes.code, 'E_NOTHING_TO_UNDO', `Expected E_NOTHING_TO_UNDO for empty committedTxIds, got ${JSON.stringify(forgedRes)}`);
        assert.ok(host.scene.getObjectByName('UserManualBox'), 'UserManualBox must survive forged trace');

        // Direct buildAgentTurnTrace sanity check
        const roDeltaTrace = buildAgentTurnTrace({
          steps: 2,
          toolCalls: [{ tool: 'scene.tree' }],
          observations: [{ tool: 'scene.tree', ok: true, data: [] }],
          undoDepthBefore: 0,
          undoDepthAfter: 1,
        });
        assert.equal(roDeltaTrace.canUndo, false, 'buildAgentTurnTrace must NOT set canUndo=true from undoDelta alone');
        assert.equal(roDeltaTrace.undoSteps, 0, 'buildAgentTurnTrace must NOT set undoSteps from unowned undoDelta');

        // Missing SceneManager/undoStack must fail closed (never fail open!)
        const missingSmRes = await undoAgentTurnTrace({
          trace: Object.freeze({
            steps: 1,
            toolCount: 1,
            tools: ['scene.rename'],
            committedTxIds: ['tx_99'],
            undoDepthBefore: 0,
            undoDepthAfter: 1,
            undoSteps: 1,
            canUndo: true,
            executionMode: 'full',
            routedViaRegistry: true,
          }),
          commandRegistry: { invokeTool: async () => ({ ok: true }), getTool: () => ({ id: 'undo' }) },
          agent: null,
        });
        assert.equal(missingSmRes.ok, false, 'undoAgentTurnTrace must fail closed when SceneManager.undoStack is missing');
        assert.equal(missingSmRes.code, 'E_HISTORY_DRIFT', `Expected E_HISTORY_DRIFT when undoStack missing, got ${JSON.stringify(missingSmRes)}`);

        // Invalid/blank txId must fail closed
        const blankTxRes = await undoAgentTurnTrace({
          trace: Object.freeze({
            steps: 1,
            toolCount: 1,
            tools: ['scene.rename'],
            committedTxIds: ['   '],
            undoDepthBefore: 0,
            undoDepthAfter: 1,
            undoSteps: 1,
            canUndo: true,
            executionMode: 'full',
            routedViaRegistry: true,
          }),
          commandRegistry: host.commandRegistry,
          agent: host.agent,
        });
        assert.equal(blankTxRes.ok, false, 'undoAgentTurnTrace must fail closed on blank txId');
        assert.equal(blankTxRes.code, 'E_HISTORY_DRIFT', `Expected E_HISTORY_DRIFT for blank txId, got ${JSON.stringify(blankTxRes)}`);

        // (c) Manual edit between hop 1 and hop 2 BEFORE agent commits object.create:
        //     undoLastAgentTurn reverts ONLY the agent object and preserves manual object.
        const hostC = await createHost(deps, { withCube: true });
        await withBrowserEnv({}, async () => {
          await withMockLoopback(async (req, res, state) => {
            state.requests.push(JSON.parse(req.rawBody));
            if (state.requests.length === 1) {
              sendOpenAiSse(res, ['```json\n{"tool":"scene.tree","args":[{}]}\n```']);
              return;
            }
            if (state.requests.length === 2) {
              hostC.sm.addObject(makeManualBox('ManualBeforeAgent'), null, true, true);
              sendOpenAiSse(res, ['```json\n{"tool":"object.create","args":[{"type":"cube","name":"AgentBox"}]}\n```']);
              return;
            }
            sendOpenAiSse(res, ['Đã tạo AgentBox.']);
          }, async () => {
            const copilot = createDomlessCopilot({ autoRunCode: true, CopilotClass: AICopilotClass });
            copilot.settings.provider = 'openai';
            copilot.serverCapabilities = { openai: true };
            await installAgentOrchestrator(copilot, {
              agent: hostC.agent,
              commandRegistry: hostC.commandRegistry,
              maxSteps: 4,
            });
            try {
              const out = await copilot.sendPrompt('Xem rồi tạo AgentBox');
              assert.equal(out.ok, true);
              assert.equal(out.turnTrace.committedTxIds.length, 1);
              assert.equal(out.turnTrace.canUndo, true);
              assert.ok(hostC.scene.getObjectByName('ManualBeforeAgent'));
              assert.ok(hostC.scene.getObjectByName('AgentBox'));

              const undoRes = await copilot.undoLastAgentTurn();
              assert.equal(undoRes.ok, true, `Expected undo of owned AgentBox to succeed, got ${JSON.stringify(undoRes)}`);
              assert.equal(undoRes.undoneSteps, 1);
              assert.equal(hostC.scene.getObjectByName('AgentBox'), undefined, 'AgentBox must be undone');
              assert.ok(hostC.scene.getObjectByName('ManualBeforeAgent'), 'ManualBeforeAgent must remain intact');

              // Redo restores AgentBox cleanly
              hostC.sm.redo();
              assert.ok(hostC.scene.getObjectByName('AgentBox'), 'Redo must restore AgentBox');
            } finally {
              uninstallToolCalling(copilot);
            }
          });
        });

        // (d) Mid-turn drift (manual edit between agent tx_1 and tx_2) MUST fail closed
        const hostD = await createHost(deps, { withCube: true });
        await withBrowserEnv({}, async () => {
          await withMockLoopback(async (req, res, state) => {
            state.requests.push(JSON.parse(req.rawBody));
            if (state.requests.length === 1) {
              sendOpenAiSse(res, ['```json\n{"tool":"object.create","args":[{"type":"cube","name":"AgentOne"}]}\n```']);
              return;
            }
            if (state.requests.length === 2) {
              hostD.sm.addObject(makeManualBox('ManualMiddle'), null, true, true);
              sendOpenAiSse(res, ['```json\n{"tool":"object.create","args":[{"type":"cube","name":"AgentTwo"}]}\n```']);
              return;
            }
            sendOpenAiSse(res, ['Done.']);
          }, async () => {
            const copilot = createDomlessCopilot({ autoRunCode: true, CopilotClass: AICopilotClass });
            copilot.settings.provider = 'openai';
            copilot.serverCapabilities = { openai: true };
            await installAgentOrchestrator(copilot, {
              agent: hostD.agent,
              commandRegistry: hostD.commandRegistry,
              maxSteps: 5,
            });
            try {
              const out = await copilot.sendPrompt('Tạo 2 hộp');
              assert.equal(out.ok, true);
              assert.equal(out.turnTrace.committedTxIds.length, 2);
              const undoRes = await copilot.undoLastAgentTurn();
              assert.equal(undoRes.ok, false, 'Mid-turn manual edit between tx_1 and tx_2 must fail closed');
              assert.equal(undoRes.code, 'E_HISTORY_DRIFT');
              assert.ok(hostD.scene.getObjectByName('ManualMiddle'), 'ManualMiddle must remain untouched');
              assert.ok(hostD.scene.getObjectByName('AgentOne'));
              assert.ok(hostD.scene.getObjectByName('AgentTwo'));
            } finally {
              uninstallToolCalling(copilot);
            }
          });
        });

        // A manual edit after preflight but before the registry handler runs must survive.
        const race = await createHost(deps, { withCube: true });
        await race.agent.scene.rename(race.cubeId, 'AgentRename');
        const pending = undoAgentTurnTrace({
          trace: { canUndo: true, committedTxIds: [race.sm.undoStack.at(-1).txId], undoDepthBefore: 0, undoDepthAfter: 1 },
          agent: race.agent, commandRegistry: race.commandRegistry,
        });
        race.sm.addObject(makeManualBox('ManualAfterCheck'), null, true, true);
        assert.equal((await pending).code, 'E_HISTORY_DRIFT');
        assert.ok(race.scene.getObjectByName('ManualAfterCheck'));
        assert.ok(race.scene.getObjectByName('AgentRename'));

        // (e) Mid-undo ownership drift: after step 1 succeeds, top of undoStack changes before step 2
        const hostE = await createHost(deps, { withCube: true });
        await hostE.agent.scene.rename(hostE.cubeId, 'Step1Name');
        const tx1 = hostE.sm.undoStack[hostE.sm.undoStack.length - 1].txId;
        await hostE.agent.scene.rename(hostE.cubeId, 'Step2Name');
        const tx2 = hostE.sm.undoStack[hostE.sm.undoStack.length - 1].txId;
        const multiTrace = Object.freeze({
          steps: 2,
          toolCount: 2,
          tools: ['scene.rename', 'scene.rename'],
          committedTxIds: [tx1, tx2],
          undoDepthBefore: 0,
          undoDepthAfter: 2,
          undoSteps: 2,
          canUndo: true,
          executionMode: 'full',
          routedViaRegistry: true,
        });
        let stepCount = 0;
        const origInvoke = hostE.commandRegistry.invokeTool.bind(hostE.commandRegistry);
        hostE.commandRegistry.invokeTool = async (id, args, ctx) => {
          const r = await origInvoke(id, args, ctx);
          stepCount += 1;
          if (id === 'undo' && stepCount === 1) {
            // Simulate concurrent manual edit slipped onto undoStack right before step 2
            hostE.sm.addObject(makeManualBox('SlipInManual'), null, true, true);
          }
          return r;
        };
        const midUndoRes = await undoAgentTurnTrace({
          trace: multiTrace,
          commandRegistry: hostE.commandRegistry,
          agent: hostE.agent,
        });
        assert.equal(midUndoRes.ok, false, 'Per-step ownership re-check must abort step 2 after mid-undo drift');
        assert.equal(midUndoRes.code, 'E_HISTORY_DRIFT', `Expected E_HISTORY_DRIFT on mid-undo drift, got ${JSON.stringify(midUndoRes)}`);
        assert.equal(stepCount, 1, 'Per-step ownership re-check must abort step 2 after mid-undo drift');
        assert.equal(midUndoRes.undoneSteps, 1);
        assert.ok(hostE.scene.getObjectByName('SlipInManual'), 'SlipInManual added mid-undo must NEVER be deleted by step 2');
      },
    },
    ...createExecutionProbes(deps, { AICopilotClass, installAgentOrchestrator, uninstallToolCalling }),
  ];
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const probes = createAgentIntegrityProbes();
  let failed = 0;
  for (const probe of probes) {
    try {
      await probe.run();
      console.log(`PASS  ${probe.id}  ${probe.title}`);
    } catch (err) {
      failed += 1;
      console.error(`FAIL  ${probe.id}  ${err?.message || err}`);
    }
  }
  if (failed > 0) {
    console.error(`\nFAILED ${failed}/${probes.length}`);
    process.exit(1);
  }
  console.log(`\nALL PASS (${probes.length}/${probes.length})`);
}

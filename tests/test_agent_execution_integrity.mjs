/**
 * Track 4 — Agent Execution Integrity & Inspect Cleanup Regression Suite (F01–F05).
 * Tests production orchestration (installAgentOrchestrator + AICopilot.sendPrompt),
 * real SceneManager, real CommandRegistry, real TxManager/MutationGuard, and
 * both RegistryToolExecutor and legacy createAgentExecutor.
 */
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as THREE from 'three';

import { SceneManager } from '../js/core/scene-manager.js';
import { CommandRegistry as DefaultCommandRegistry } from '../js/core/command-registry.js';
import { createAgent as defaultCreateAgent } from '../js/agent/agent-api.js';
import { syncAgentToolsToRegistry as defaultSyncAgentToolsToRegistry } from '../js/agent/agent-registry-sync.js';
import { RapidStudio } from '../js/scripting/rapid-api.js';
import { AICopilot as DefaultAICopilot } from '../js/ai/ai-copilot.js';
import {
  installAgentOrchestrator as defaultInstallAgentOrchestrator,
  undoAgentTurnTrace as defaultUndoAgentTurnTrace,
} from '../js/ai/agent-orchestrator.js';
import {
  uninstallToolCalling as defaultUninstallToolCalling,
  createAgentExecutor as defaultCreateAgentExecutor,
  buildToolCatalog as defaultBuildToolCatalog,
} from '../js/ai/agent-tool-bridge.js';
import { buildAgentTurnTrace as defaultBuildAgentTurnTrace } from '../js/ai/agent-observation.js';
import { createRegistryToolExecutor as defaultCreateRegistryToolExecutor } from '../js/ai/registry-tool-executor.js';
import { terminateOcctWorker } from '../js/core/cad-occt-client.js';
import {
  loadImageElement as defaultLoadImageElement,
  createInspectTools as defaultCreateInspectTools,
} from '../js/agent/agent-inspect.js';
import { createDomlessCopilot } from './track4/fixtures_track430_sse.mjs';
import { withBrowserEnv, withMockLoopback } from './track4/fixtures_track431a2_dom.mjs';
import { withDomStubs } from './track4/test_helpers.mjs';

const VALID_PNG_DATA_URL = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=';

function sendOpenAiSse(res, chunks) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
  for (const delta of chunks) {
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: delta } }] })}\n\n`);
  }
  res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n`);
  res.write('data: [DONE]\n\n');
  res.end();
}

async function createHost(deps = {}, { withCube = true } = {}) {
  const CommandRegistryClass = deps.CommandRegistry || DefaultCommandRegistry;
  const createAgentFn = deps.createAgent || defaultCreateAgent;
  const syncFn = deps.syncAgentToolsToRegistry || defaultSyncAgentToolsToRegistry;

  const scene = new THREE.Scene();
  const sm = new SceneManager(scene);
  const camera = new THREE.PerspectiveCamera(45, 1.33, 0.1, 100);
  camera.name = 'MainCam';
  camera.position.set(0, 2, 6);
  const target = new THREE.Vector3(0, 0, 0);
  const controls = { target, update: () => camera.lookAt(target) };
  const engine = {
    scene,
    camera,
    controls,
    sceneManager: sm,
    transformControls: { object: null, detach() {} },
    markShadowDirty() {},
    requestRender() {},
    focusOnObject() {},
    renderer: {
      domElement: { width: 512, height: 512 },
      autoClear: true,
      render() {},
      capabilities: { maxTextureSize: 4096 },
      info: { render: { drawCalls: 1, triangles: 12 }, memory: { textures: 0 } },
    },
  };
  const cameraManager = {
    cameras: [],
    getCamera: () => null,
    getCameraEntry: () => null,
    listCameras: () => [],
    frameSelection: () => true,
  };
  const studio = new RapidStudio({ scene, camera, sceneManager: sm, engine, THREE });
  sm.studio = studio;
  const app = { sceneManager: sm, engine, cameraManager, currentShadingMode: 'solid', studio };

  let agent = null;
  let commandRegistry = null;
  await withDomStubs(async () => {
    agent = await createAgentFn(app);
    commandRegistry = new CommandRegistryClass({ sceneManager: sm, txManager: agent._tx, agent });
    await syncFn({ commandRegistry, sceneManager: sm, agent });
  });

  let cube = null;
  let cubeId = null;
  if (withCube) {
    cube = new THREE.Mesh(
      new THREE.BoxGeometry(1, 1, 1),
      new THREE.MeshStandardMaterial({ color: 0x3b82f6 }),
    );
    cube.name = 'ExistingCube';
    sm.addObject(cube, null, false, false);
    const found = await agent.scene.find({ name: 'ExistingCube' });
    cubeId = found?.data?.[0]?.agentId || null;
  }

  return { scene, sm, camera, controls, engine, studio, app, agent, commandRegistry, cube, cubeId };
}

function makeManualBox(name = 'UserManualBox') {
  const m = new THREE.Mesh(
    new THREE.BoxGeometry(0.5, 0.5, 0.5),
    new THREE.MeshStandardMaterial({ color: 0x22c55e }),
  );
  m.name = name;
  return m;
}

export function createAgentIntegrityProbes(deps = {}) {
  const AICopilotClass = deps.AICopilot || DefaultAICopilot;
  const installAgentOrchestrator = deps.installAgentOrchestrator || defaultInstallAgentOrchestrator;
  const undoAgentTurnTrace = deps.undoAgentTurnTrace || defaultUndoAgentTurnTrace;
  const uninstallToolCalling = deps.uninstallToolCalling || defaultUninstallToolCalling;
  const createAgentExecutor = deps.createAgentExecutor || defaultCreateAgentExecutor;
  const createRegistryToolExecutor = deps.createRegistryToolExecutor || defaultCreateRegistryToolExecutor;
  const buildAgentTurnTrace = deps.buildAgentTurnTrace || defaultBuildAgentTurnTrace;
  const loadImageElement = deps.loadImageElement || defaultLoadImageElement;
  const createInspectTools = deps.createInspectTools || defaultCreateInspectTools;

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
    {
      id: 'INT-02',
      title: 'F02: Per-tool cancellation revokes mutation rights on timeout so late OCCT/async handlers never commit',
      async run() {
        // (a) Production installAgentOrchestrator(timeoutMs=20) with delayed OCCT Worker mock posting LateBox after 80ms
        const host = await createHost(deps, { withCube: true });
        const prevWorker = globalThis.Worker;
        let latePosted = false;
        let lateWorkerInstance = null;
        globalThis.Worker = class DelayedOcctWorker {
          constructor() {
            this.onmessage = null;
            this.onerror = null;
            lateWorkerInstance = this;
          }
          postMessage(msg) {
            setTimeout(() => {
              latePosted = true;
              const positions = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]);
              const normals = new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]);
              const indices = new Uint32Array([0, 1, 2]);
              this.onmessage?.({
                data: {
                  id: msg.id,
                  ok: true,
                  positions,
                  normals,
                  indices,
                  triangleCount: 1,
                  bounds: { min: [0, 0, 0], max: [1, 1, 0] },
                  valid: true,
                  brep: 'MOCK_BREP',
                },
              });
            }, 80);
          }
          terminate() {}
        };
        try {
          await withBrowserEnv({}, async () => {
            const observedErrors = [];
            await withMockLoopback(async (req, res, state) => {
              const body = JSON.parse(req.rawBody);
              state.requests.push(body);
              if (state.requests.length === 1) {
                sendOpenAiSse(res, ['```json\n{"tool":"cad.primitive","args":[{"shape":"box","name":"LateBox","size":[1,1,1]}]}\n```']);
                return;
              }
              const lastMsg = body.messages?.[body.messages.length - 1]?.content || '';
              if (lastMsg.includes('TOOL_RESULT')) observedErrors.push(lastMsg);
              sendOpenAiSse(res, ['Lệnh tạo LateBox bị timeout.']);
            }, async () => {
              const copilot = createDomlessCopilot({ autoRunCode: true, CopilotClass: AICopilotClass });
              copilot.settings.provider = 'openai';
              copilot.serverCapabilities = { openai: true };
              await installAgentOrchestrator(copilot, {
                agent: host.agent,
                commandRegistry: host.commandRegistry,
                timeoutMs: 20,
                maxSteps: 4,
              });
              try {
                const out = await copilot.sendPrompt('Tạo hộp LateBox bằng CAD');
                assert.equal(out.ok, true);
                assert.ok(observedErrors.some((m) => m.includes('E_TIMEOUT')), `Tool observation must report E_TIMEOUT, got ${JSON.stringify(observedErrors)}`);
                assert.equal(out.turnTrace.canUndo, false, 'Timed-out turn must finish with canUndo=false');

                // Wait until after delayed worker message settles
                await new Promise((r) => setTimeout(r, 140));
                assert.equal(latePosted, true, 'Delayed worker response should have settled during observation window');
                assert.equal(host.scene.getObjectByName('LateBox'), undefined, 'LateBox must NEVER commit after E_TIMEOUT');
                assert.equal(host.sm.undoStack.length, 0, 'undoStack must remain empty after late worker settle');
              } finally {
                uninstallToolCalling(copilot);
                void lateWorkerInstance;
              }
            });
          });
        } finally {
          terminateOcctWorker('INT-02 test cleanup');
          if (prevWorker === undefined) delete globalThis.Worker;
          else globalThis.Worker = prevWorker;
        }

        // (b) Custom async tool ignoring signal completely + trying to mutate AFTER timeout
        //     Tested on BOTH RegistryToolExecutor AND legacy createAgentExecutor!
        const hostB = await createHost(deps, { withCube: true });
        let lateResolved = false;
        let lateMutateErrorCode = null;
        let midTxMutateErrorCode = null;
        hostB.commandRegistry.registerTool({
          id: 'test.slowWrite',
          public: true,
          readOnly: false,
          txMode: 'shallow',
          timeoutMs: 5000,
          handler: async (_args, execCtx) => {
            await new Promise((r) => setTimeout(r, 70));
            lateResolved = true;
            const res = await hostB.agent._invokeWithContext('scene.rename', [hostB.cubeId, 'LateRenamedReg'], execCtx);
            if (!res.ok) lateMutateErrorCode = res.error?.code || 'ERR';
            return res;
          },
        }, { replace: true });
        hostB.commandRegistry.registerTool({
          id: 'test.midTxSlowWrite',
          public: true,
          readOnly: false,
          txMode: 'shallow',
          timeoutMs: 5000,
          handler: async (_args, execCtx) => {
            try {
              return await hostB.agent._tx.run('MidTxSlow', async () => {
                hostB.cube.name = 'MidTxMutated';
                await new Promise((r) => setTimeout(r, 70));
                return { renamed: true };
              }, { signal: execCtx.signal, guard: execCtx.guard, ownerToken: execCtx.ownerToken });
            } catch (e) {
              midTxMutateErrorCode = e?.code || 'ERR';
              throw e;
            }
          },
        }, { replace: true });

        const regExec = createRegistryToolExecutor({
          commandRegistry: hostB.commandRegistry,
          agent: hostB.agent,
          defs: new Map([
            ['test.slowWrite', { id: 'test.slowWrite' }],
            ['test.midTxSlowWrite', { id: 'test.midTxSlowWrite' }],
          ]),
          timeoutMs: 20,
        });
        const slowRes = await regExec.execute({ tool: 'test.slowWrite', args: [] });
        assert.equal(slowRes.ok, false);
        assert.equal(slowRes.error?.code, 'E_TIMEOUT', `RegistryToolExecutor must return E_TIMEOUT, got ${JSON.stringify(slowRes)}`);
        await new Promise((r) => setTimeout(r, 110));
        assert.equal(lateResolved, true);
        assert.equal(lateMutateErrorCode, 'E_TIMEOUT', `Late handler mutation must be blocked with E_TIMEOUT, got ${lateMutateErrorCode}`);
        assert.equal(hostB.cube.name, 'ExistingCube', 'Late RegistryToolExecutor handler must NOT mutate scene');
        assert.equal(hostB.sm.undoStack.length, 0);

        const midRes = await regExec.execute({ tool: 'test.midTxSlowWrite', args: [] });
        assert.equal(midRes.ok, false);
        assert.equal(midRes.error?.code, 'E_TIMEOUT');
        // Rolled back immediately on timeout before late resume!
        assert.equal(hostB.cube.name, 'ExistingCube', 'Mid-transaction mutation must roll back immediately on timeout');
        await new Promise((r) => setTimeout(r, 110));
        assert.equal(midTxMutateErrorCode, 'E_TIMEOUT', `Mid-tx resume must see E_TIMEOUT, got ${midTxMutateErrorCode}`);
        assert.equal(hostB.cube.name, 'ExistingCube');
        assert.equal(hostB.sm.undoStack.length, 0);

        // Legacy createAgentExecutor must also revoke mutation rights on timeout
        const hostLegacy = await createHost(deps, { withCube: true });
        let legacyLateSettled = false;
        const fakeAgent = {
          _tx: hostLegacy.agent._tx,
          async _invokeWithContext(_toolId, _args, execCtx) {
            await new Promise((r) => setTimeout(r, 70));
            legacyLateSettled = true;
            return hostLegacy.agent._invokeWithContext('scene.rename', [hostLegacy.cubeId, 'LegacyLate'], execCtx);
          },
          scene: { rename: async () => ({ ok: true }) },
        };
        const legacyExec = createAgentExecutor(fakeAgent, {
          defs: new Map([['scene.rename', { id: 'scene.rename' }]]),
          timeoutMs: 20,
        });
        const legRes = await legacyExec.execute({ tool: 'scene.rename', args: [hostLegacy.cubeId, 'LegacyLate'] });
        assert.equal(legRes.ok, false);
        assert.equal(legRes.error?.code, 'E_TIMEOUT', `Legacy createAgentExecutor must return E_TIMEOUT, got ${JSON.stringify(legRes)}`);
        await new Promise((r) => setTimeout(r, 110));
        assert.equal(legacyLateSettled, true);
        assert.equal(hostLegacy.cube.name, 'ExistingCube', 'Legacy createAgentExecutor late handler must NOT mutate scene');
        assert.equal(hostLegacy.sm.undoStack.length, 0);

        // (c) Hop 1 commits object.create; Hop 2 times out via delayed mock -> Hop 1 stays committed, Hop 2 reports E_TIMEOUT
        const hostC = await createHost(deps, { withCube: true });
        const slowExecDefs = new Map([
          ['object.create', { id: 'object.create' }],
          ['test.slowNoop', { id: 'test.slowNoop' }],
        ]);
        hostC.commandRegistry.registerTool({
          id: 'test.slowNoop',
          public: true,
          readOnly: false,
          txMode: 'shallow',
          timeoutMs: 5000,
          handler: async (_args, execCtx) => {
            await new Promise((r) => setTimeout(r, 80));
            return hostC.agent._invokeWithContext('scene.rename', [hostC.cubeId, 'ShouldNotHappen'], execCtx);
          },
        }, { replace: true });
        const regExecC = createRegistryToolExecutor({
          commandRegistry: hostC.commandRegistry,
          agent: hostC.agent,
          defs: slowExecDefs,
          timeoutMs: 25,
        });
        const c1 = await regExecC.execute({ tool: 'object.create', args: [{ type: 'cube', name: 'CommittedFirst' }] });
        assert.equal(c1.ok, true);
        assert.ok(c1.committedTxId);
        const c2 = await regExecC.execute({ tool: 'test.slowNoop', args: [] });
        assert.equal(c2.ok, false);
        assert.equal(c2.error?.code, 'E_TIMEOUT');
        await new Promise((r) => setTimeout(r, 110));
        assert.ok(hostC.scene.getObjectByName('CommittedFirst'), 'Prior committed object must stay intact');
        assert.equal(hostC.cube.name, 'ExistingCube', 'Timed-out second tool must not mutate scene');
        assert.equal(hostC.sm.undoStack.length, 1);

        // Parent AbortController abort must map to E_ABORTED (not E_TIMEOUT)
        const ac = new AbortController();
        const abortP = regExecC.execute({ tool: 'test.slowNoop', args: [] }, { signal: ac.signal });
        setTimeout(() => ac.abort(), 5);
        const abRes = await abortP;
        assert.equal(abRes.ok, false);
        assert.equal(abRes.error?.code, 'E_ABORTED', `Parent abort must map to E_ABORTED, got ${JSON.stringify(abRes)}`);
      },
    },
    {
      id: 'INT-03',
      title: 'F03: compare_ref loads image before snapshotting/mutating camera, controls, materials, or helpers',
      async run() {
        const host = await createHost(deps, { withCube: true });
        const helper = new THREE.Mesh(new THREE.BoxGeometry(0.2, 0.2, 0.2), new THREE.MeshBasicMaterial());
        helper.name = 'Floor_Grid';
        helper.visible = true;
        host.scene.add(helper);

        const origCam = host.camera.position.clone();
        const origMat = host.cube.material;
        const userNewMat = new THREE.MeshStandardMaterial({ color: 0xff00aa });

        const prevImage = globalThis.Image;
        let pendingImg = null;
        globalThis.Image = class SlowImage {
          constructor() {
            this.onload = null;
            this.onerror = null;
            this._src = '';
            this.removedSrc = false;
            pendingImg = this;
          }
          set src(v) { this._src = v; }
          get src() { return this._src; }
          removeAttribute(n) { if (n === 'src') { this._src = ''; this.removedSrc = true; } }
        };
        try {
          const ac = new AbortController();
          let res;
          await withDomStubs(async () => {
            const origCreateEl = globalThis.document.createElement;
            globalThis.document.createElement = (tag) => {
              const el = origCreateEl(tag);
              if (tag === 'canvas') {
                el.width = 512;
                el.height = 512;
                el.getContext = () => ({
                  fillStyle: '', font: '', textBaseline: '',
                  fillRect() {}, clearRect() {}, drawImage() {}, fillText() {},
                  getImageData: () => ({ data: new Uint8ClampedArray(4) }),
                  putImageData() {},
                });
                el.toDataURL = () => VALID_PNG_DATA_URL;
              }
              return el;
            };
            const p = host.agent._invokeWithContext(
              'observe.inspectSheet',
              [{ preset: 'compare_ref', agentId: host.cubeId, refImage: VALID_PNG_DATA_URL }],
              { toolId: 'observe.inspectSheet', signal: ac.signal },
            );
            await new Promise((r) => setTimeout(r, 10));
            assert.ok(pendingImg, 'Image load must have started');
            // User changes camera, target, helper visibility & mesh material while image is still loading
            host.camera.position.set(21, 22, 23);
            host.controls.target.set(1, 2, 3);
            helper.visible = false;
            host.cube.material = userNewMat;
            ac.abort();
            res = await p;
          });
          assert.equal(res.ok, false);
          assert.equal(res.error?.code, 'E_CANCELLED');
          assert.equal(pendingImg.removedSrc, true, 'Aborted compare_ref must clear img src');
          assert.deepEqual(
            host.camera.position.toArray(),
            [21, 22, 23],
            `Aborting compare_ref must NOT overwrite user camera [21,22,23] (got ${JSON.stringify(host.camera.position.toArray())}, orig=${JSON.stringify(origCam.toArray())})`,
          );
          assert.deepEqual(host.controls.target.toArray(), [1, 2, 3], 'Aborting compare_ref must preserve user controls.target');
          assert.equal(helper.visible, false, 'Aborting compare_ref must preserve user helper visibility change');
          assert.equal(host.cube.material, userNewMat, 'Aborting compare_ref must preserve user material swap');
          assert.notEqual(host.cube.material, origMat);
        } finally {
          userNewMat.dispose();
          if (prevImage === undefined) delete globalThis.Image;
          else globalThis.Image = prevImage;
        }
      },
    },
    {
      id: 'INT-04',
      title: 'F04: No ambient _scopedOwnerToken leak across await while preserving explicit, nested-with-ctx, and session isolation',
      async run() {
        const host = await createHost(deps, { withCube: true });
        let handlerEnteredResolve;
        let handlerReleaseResolve;
        const handlerEntered = new Promise((r) => { handlerEnteredResolve = r; });
        const handlerRelease = new Promise((r) => { handlerReleaseResolve = r; });

        const ownerA = Symbol('ownerA');
        const txA = host.agent._tx.begin('NonExplicitA', { explicit: false, ownerToken: ownerA });

        host.commandRegistry.registerTool({
          id: 'test.sameOwnerAwait',
          public: true,
          readOnly: false,
          txMode: 'shallow',
          handler: async (_args, execCtx) => {
            // Same-owner nested call passing execCtx explicitly MUST succeed inside txA
            const nestedOk = await host.agent._invokeWithContext('scene.rename', [host.cubeId, 'InsideOwnerA'], execCtx);
            assert.equal(nestedOk.ok, true, `Explicit same-owner nested call must succeed: ${JSON.stringify(nestedOk)}`);
            handlerEnteredResolve();
            await handlerRelease;
            return { ok: true, data: { step: 'done' } };
          },
        }, { replace: true });

        const handlerP = host.commandRegistry.invokeTool('test.sameOwnerAwait', [], {
          enforcePolicy: true,
          caller: 'copilot_agent',
          ownerToken: ownerA,
        });
        await handlerEntered;

        // Independent ambient call WITHOUT ownerToken/sessionToken MUST fail closed E_TX_CONFLICT!
        const leakedRes = await host.agent.scene.rename(host.cubeId, 'OutsideLeaked');
        assert.equal(leakedRes.ok, false, `Independent ambient call during awaited non-explicit tx MUST fail closed, got ${JSON.stringify(leakedRes)}`);
        assert.equal(leakedRes.error?.code, 'E_TX_CONFLICT', `Expected E_TX_CONFLICT, got ${JSON.stringify(leakedRes)}`);
        assert.equal(host.cube.name, 'InsideOwnerA', 'Leaked call must NOT mutate scene');

        handlerReleaseResolve();
        await handlerP;
        // Rolling back A reverts InsideOwnerA cleanly and leaves undoStack empty
        host.agent._tx.rollback(txA.txId);
        assert.equal(host.cube.name, 'ExistingCube');
        assert.equal(host.sm.undoStack.length, 0);

        // Explicit local transaction + single Undo/Redo still works
        const beg = await host.agent.tx.begin('ExplicitOK');
        assert.equal(beg.ok, true);
        assert.equal((await host.agent.scene.rename(host.cubeId, 'InExplicit')).ok, true);
        assert.equal((await host.agent.tx.commit(beg.data)).ok, true);
        assert.equal(host.cube.name, 'InExplicit');
        assert.equal(host.sm.undoStack.length, 1);
        host.sm.undo();
        assert.equal(host.cube.name, 'ExistingCube');
        host.sm.redo();
        assert.equal(host.cube.name, 'InExplicit');
      },
    },
    {
      id: 'INT-05',
      title: 'F05: Image URL policy rejects cross-origin/non-image URLs before creating Image and allows data:image/* + same-origin',
      async run() {
        const prevImage = globalThis.Image;
        const prevLocation = globalThis.location;
        const prevFetch = globalThis.fetch;
        const requests = [];
        globalThis.fetch = async (url, opts) => {
          requests.push(url);
          assert.equal(opts.redirect, 'error');
          assert.equal(opts.mode, 'same-origin');
          return new Response(new Uint8Array([0]), { headers: { 'Content-Type': 'image/png' } });
        };
        let createdCount = 0;
        const requestedUrls = [];
        globalThis.Image = class SpyImage {
          constructor() {
            createdCount += 1;
            this.onload = null;
            this.onerror = null;
            this._src = '';
          }
          set src(v) {
            requestedUrls.push(v);
            this._src = v;
            queueMicrotask(() => this.onload?.());
          }
          get src() { return this._src; }
        };
        globalThis.location = new URL('http://127.0.0.1:8080/index.html');
        try {
          const deniedUrls = [
            'https://evil.example/ref.png',
            'http://127.0.0.1:9999/cross.png',
            '//evil.example/proto-rel.png',
            '/\\evil.example/backslash.png',
            'data:text/html,<script>alert(1)</script>',
            'javascript:alert(1)',
            'file:///etc/passwd',
          ];
          for (const url of deniedUrls) {
            const before = createdCount;
            await assert.rejects(
              () => loadImageElement(url),
              (err) => err?.code === 'E_PERMISSION',
              `Denied URL "${url}" must reject with E_PERMISSION`,
            );
            assert.equal(createdCount, before, `Denied URL "${url}" must construct 0 Image elements`);
          }
          assert.equal(requestedUrls.length, 0, `Denied URLs must issue 0 requests, got ${JSON.stringify(requestedUrls)}`);

          // Valid URLs pass
          const allowedUrls = [
            VALID_PNG_DATA_URL,
            '/assets/ref.png',
            'http://127.0.0.1:8080/assets/same-origin.png',
          ];
          for (const url of allowedUrls) {
            const img = await loadImageElement(url);
            assert.ok(img, `Allowed URL "${url}" must load`);
          }
          assert.equal(requestedUrls.length, 3);
          assert.equal(requests.length, 2);
        } finally {
          if (prevImage === undefined) delete globalThis.Image;
          else globalThis.Image = prevImage;
          globalThis.fetch = prevFetch;
          if (prevLocation === undefined) delete globalThis.location;
          else globalThis.location = prevLocation;
        }
      },
    },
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

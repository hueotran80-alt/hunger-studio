/**
 * Track 4.3.3 — Minimal Working Agent Vertical Slice Regression Suite (SLICE-01..SLICE-06).
 * Proves: Text -> Structured Tools -> CommandRegistry -> Real SceneManager -> Observation -> SSE Streaming -> Undo.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import * as THREE from 'three';
import { SceneManager } from '../js/core/scene-manager.js';
import { CommandRegistry as DefaultCommandRegistry } from '../js/core/command-registry.js';
import { createAgent as defaultCreateAgent } from '../js/agent/agent-api.js';
import { syncAgentToolsToRegistry as defaultSyncAgentToolsToRegistry } from '../js/agent/agent-registry-sync.js';
import { RapidStudio } from '../js/scripting/rapid-api.js';
import { StudioBridge as DefaultStudioBridge } from '../js/core/studio-bridge.js';
import { AICopilot as DefaultAICopilot } from '../js/ai/ai-copilot.js';
import {
  installToolCalling as defaultInstallToolCalling,
  uninstallToolCalling as defaultUninstallToolCalling,
  createAgentExecutor as defaultCreateAgentExecutor,
  buildToolCatalog as defaultBuildToolCatalog,
  loadToolDefinitions as defaultLoadToolDefinitions,
} from '../js/ai/agent-tool-bridge.js';
import { createDomlessCopilot } from './track4/fixtures_track430_sse.mjs';
import { withBrowserEnv, withMockLoopback } from './track4/fixtures_track431a2_dom.mjs';
import { ROOT, withDomStubs } from './track4/test_helpers.mjs';

async function loadOptionalModule(relPath) {
  try {
    return await import(relPath);
  } catch (_) {
    return null;
  }
}

async function createVerticalHost(deps = {}, { withCube = true } = {}) {
  const CommandRegistryClass = deps.CommandRegistry || DefaultCommandRegistry;
  const createAgentFn = deps.createAgent || defaultCreateAgent;
  const syncFn = deps.syncAgentToolsToRegistry || defaultSyncAgentToolsToRegistry;
  const StudioBridgeClass = deps.StudioBridge || DefaultStudioBridge;

  const scene = new THREE.Scene();
  const sm = new SceneManager(scene);
  const camera = new THREE.PerspectiveCamera(45, 1.33, 0.1, 100);
  camera.name = 'MainCam';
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
    renderer: { capabilities: { maxTextureSize: 4096 }, info: { render: { drawCalls: 1, triangles: 12 }, memory: { textures: 0 } } },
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

  const bridge = Object.create(StudioBridgeClass.prototype);
  bridge.ws = null;
  bridge._inflightRequests = new Map();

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

  return { scene, sm, engine, studio, app, agent, commandRegistry, bridge, cube, cubeId };
}

function sendOpenAiSse(res, chunks) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
  for (const delta of chunks) {
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: delta }, finish_reason: null }] })}\n\n`);
  }
  res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n`);
  res.write('data: [DONE]\n\n');
  res.end();
}

function sendAnthropicSse(res, chunks) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
  res.write(`event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-sonnet-4-6', content: [], stop_reason: null } })}\n\n`);
  res.write(`event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })}\n\n`);
  for (const delta of chunks) {
    res.write(`event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: delta } })}\n\n`);
  }
  res.write(`event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: 0 })}\n\n`);
  res.write(`event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 16 } })}\n\n`);
  res.write(`event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`);
  res.end();
}

export function createTrack433Probes(deps = {}) {
  const CopilotClass = deps.AICopilot || DefaultAICopilot;
  const installToolCalling = deps.installToolCalling || defaultInstallToolCalling;
  const uninstallToolCalling = deps.uninstallToolCalling || defaultUninstallToolCalling;
  const createAgentExecutor = deps.createAgentExecutor || defaultCreateAgentExecutor;
  const buildToolCatalog = deps.buildToolCatalog || defaultBuildToolCatalog;

  return [
    {
      id: 'SLICE-01',
      title: 'Full Vertical Slice: Text -> Structured Tools -> CommandRegistry -> Scene -> Observation -> SSE Streaming -> Turn Undo',
      async run() {
        const host = await createVerticalHost(deps, { withCube: true });
        assert.equal(typeof host.agent.object?.create, 'function', 'agent.object.create must be registered');
        assert.equal(typeof host.agent.object?.transform, 'function', 'agent.object.transform must be registered');
        assert.ok(host.commandRegistry.getTool('object.create')?.public, 'object.create must be public on CommandRegistry');
        assert.ok(host.commandRegistry.getTool('object.transform')?.public, 'object.transform must be public on CommandRegistry');

        // Verify js/app.js passes commandRegistry into installAgentOrchestrator (no silent bypass in production boot)
        const appSrc = fs.readFileSync(path.join(ROOT, 'js/app.js'), 'utf8');
        const installCallMatch = appSrc.match(/(?:installAgentOrchestrator|installToolCalling)\([\s\S]{0,400}?commandRegistry\s*:\s*this\.commandRegistry/);
        assert.ok(installCallMatch, 'js/app.js must pass commandRegistry: this.commandRegistry into installAgentOrchestrator');

        const registryExecEvents = [];
        const offExec = host.commandRegistry.on('execute', (ev) => {
          if (ev.kind === 'tool') registryExecEvents.push(ev);
        });

        let createdAgentId = null;
        await withBrowserEnv({}, async () => {
          await withMockLoopback(async (req, res, state) => {
            const body = JSON.parse(req.rawBody);
            state.requests.push(body);
            const hop = state.requests.length;
            if (hop === 1) {
              // Step 1: create sphere via structured tool (no JS code-gen!)
              sendOpenAiSse(res, [
                '```json\n{"tool":"object.create","args":[{"type":"sphere","name":"HeroSphere","position":[2,1,0],"dimensions":{"radius":0.75},"color":"#ff4422"}]}\n```',
              ]);
              return;
            }
            const lastMsg = String(body.messages?.[body.messages.length - 1]?.content || '');
            if (hop === 2) {
              const m = lastMsg.match(/"agentId":"([^"]+)"/);
              assert.ok(m, `Hop 2 must receive created agentId observation, got: ${lastMsg.slice(0, 300)}`);
              createdAgentId = m[1];
              // Step 2: transform created sphere via structured tool
              sendOpenAiSse(res, [
                `\`\`\`json\n{"tool":"object.transform","args":["${createdAgentId}",{"position":[4,2,-1],"scale":[2,2,2]}]}\n\`\`\``,
              ]);
              return;
            }
            if (hop === 3) {
              // Step 3: update PBR material via structured tool
              sendOpenAiSse(res, [
                `\`\`\`json\n{"tool":"material.set","args":["${createdAgentId}",{"roughness":0.2,"metalness":0.85}]}\n\`\`\``,
              ]);
              return;
            }
            if (hop === 4) {
              // Step 4: read observation via scene.info
              sendOpenAiSse(res, [
                `\`\`\`json\n{"tool":"scene.info","args":["${createdAgentId}"]}\n\`\`\``,
              ]);
              return;
            }
            if (hop >= 6) {
              sendOpenAiSse(res, ['Trả lời ngắn gọn.']);
              return;
            }
            // Step 5: final streamed explanation (no ```javascript``` block)
            assert.ok(lastMsg.includes('"HeroSphere"'), `Final hop must receive scene.info observation for HeroSphere: ${lastMsg.slice(0, 300)}`);
            sendOpenAiSse(res, ['Đã tạo ', 'HeroSphere ', 'và hoàn tất vật liệu kim loại.']);
          }, async (srv) => {
            const copilot = createDomlessCopilot({ autoRunCode: true, CopilotClass });
            copilot.settings.provider = 'openai';
            copilot.serverCapabilities = { openai: true, gemini: false };
            const uiDeltas = [];
            copilot._createStreamUiController = () => ({
              hooks: { onTextDelta: (d) => uiDeltas.push(d) },
              destroy() {},
            });

            // Put an initial user action on undoStack BEFORE agent turn to verify turn-undo doesn't over-undo user history
            host.cube.position.x = 0.5;
            host.sm.executeCommand({
              description: 'PreExistingUserAction',
              execute() { host.cube.position.x = 0.5; },
              undo() { host.cube.position.x = 0; },
            });
            const undoBeforeTurn = host.sm.undoStack.length;
            assert.equal(undoBeforeTurn, 1, 'Pre-existing user undo entry must exist');

            await installToolCalling(copilot, {
              agent: host.agent,
              commandRegistry: host.commandRegistry,
              maxSteps: 6,
            });
            try {
              const out = await copilot.sendPrompt('Tạo quả cầu kim loại đỏ HeroSphere ở vị trí 4,2,-1');
              assert.equal(out.ok, true, `Vertical slice turn must succeed, got: ${JSON.stringify(out)}`);
              assert.equal(out.code, null, 'Pure structured-tool turn must NOT require JS code-gen');
              assert.equal(srv.requests.length, 5, 'Expected 5 streaming hops (4 tools + final answer)');

              // Verify real SSE streaming deltas arrived without raw tool JSON leaking
              const streamedUi = uiDeltas.join('');
              assert.ok(streamedUi.includes('HeroSphere'), `UI stream must receive final SSE text, got: ${streamedUi}`);
              assert.ok(!streamedUi.includes('"object.create"') && !streamedUi.includes('"object.transform"'), `Raw tool JSON must not leak to UI stream: ${streamedUi}`);

              // Verify ALL 4 structured tools routed through CommandRegistry
              const executedToolIds = registryExecEvents.map((e) => e.id);
              assert.deepEqual(executedToolIds, ['object.create', 'object.transform', 'material.set', 'scene.info'],
                `All vertical-slice tools must execute through CommandRegistry, got: ${JSON.stringify(executedToolIds)}`);
              assert.ok(registryExecEvents.every((e) => e.ok === true));

              // Verify real SceneManager mutations
              assert.equal(host.sm.objects.size, 2, 'SceneManager must now hold ExistingCube + HeroSphere');
              const heroMesh = [...host.sm.objects.values()].find((o) => o.name === 'HeroSphere');
              assert.ok(heroMesh, 'HeroSphere mesh must exist in SceneManager');
              assert.deepEqual([heroMesh.position.x, heroMesh.position.y, heroMesh.position.z], [4, 2, -1]);
              assert.deepEqual([heroMesh.scale.x, heroMesh.scale.y, heroMesh.scale.z], [2, 2, 2]);
              assert.equal(heroMesh.material.roughness, 0.2);
              assert.equal(heroMesh.material.metalness, 0.85);

              // Verify Turn Trace metadata
              assert.ok(out.turnTrace, 'sendPrompt must return structured turnTrace');
              assert.equal(out.turnTrace.routedViaRegistry, true, 'turnTrace must prove CommandRegistry routing');
              assert.equal(out.turnTrace.canUndo, true, 'turnTrace must be undoable');
              assert.equal(out.turnTrace.committedTxIds.length, 3, `Expected 3 committedTxIds (create+transform+material), got: ${JSON.stringify(out.turnTrace.committedTxIds)}`);
              assert.equal(host.sm.undoStack.length, undoBeforeTurn + 3);

              // Verify concurrent undoLastAgentTurn() is re-entrancy-safe (second call fails E_BUSY)
              // and reverts ALL 3 agent steps without touching PreExistingUserAction
              const [undoRes, concurrentUndo] = await Promise.all([
                copilot.undoLastAgentTurn(),
                copilot.undoLastAgentTurn(),
              ]);
              assert.equal(undoRes.ok, true, `undoLastAgentTurn must succeed, got: ${JSON.stringify(undoRes)}`);
              assert.equal(concurrentUndo.ok, false, `Concurrent undoLastAgentTurn must fail closed, got: ${JSON.stringify(concurrentUndo)}`);
              assert.equal(concurrentUndo.code, 'E_BUSY', `Concurrent undoLastAgentTurn must return E_BUSY, got: ${JSON.stringify(concurrentUndo)}`);
              assert.equal(undoRes.undoneSteps, 3, `undoLastAgentTurn must revert all 3 steps, got ${undoRes.undoneSteps}`);
              assert.equal(host.sm.objects.size, 1, 'After turn undo, HeroSphere must be removed and ExistingCube preserved');
              assert.equal(host.sm.undoStack.length, undoBeforeTurn, 'Pre-existing user undo entry must remain untouched');
              assert.equal(host.cube.position.x, 0.5, 'Pre-existing user scene edit must stay intact');

              // Calling undoLastAgentTurn a second time (even if user later makes new manual edits reaching same depth)
              // must fail closed and never touch user history
              assert.equal(copilot._lastAgentTurnTrace, null, 'undoLastAgentTurn must clear _lastAgentTurnTrace after undo');
              for (let k = 0; k < 3; k += 1) {
                host.sm.executeCommand({ description: `ManualEdit_${k}`, execute() {}, undo() {} });
              }
              const secondUndo = await copilot.undoLastAgentTurn();
              assert.equal(secondUndo.ok, false, 'Repeated undoLastAgentTurn must not undo prior or new user history');
              assert.equal(host.sm.undoStack.length, undoBeforeTurn + 3, 'Repeated undoLastAgentTurn must leave user undoStack untouched');
              assert.equal(host.cube.position.x, 0.5);

              // Verify stack-identity check: even with a non-null trace matching exact depth,
              // manual user edits replacing agent txIds must fail closed with E_HISTORY_DRIFT
              copilot._lastAgentTurnTrace = out.turnTrace;
              const originalInvoke = host.commandRegistry.invokeTool;
              let dispatched = false;
              host.commandRegistry.invokeTool = function (...args) {
                dispatched = true;
                return originalInvoke.apply(this, args);
              };
              const driftUndo = await copilot.undoLastAgentTurn();
              host.commandRegistry.invokeTool = originalInvoke;
              assert.equal(dispatched, false, 'Mismatched undoStack txIds must fail closed before dispatch');
              assert.equal(driftUndo.ok, false, 'Mismatched undoStack txIds must fail closed');
              assert.equal(driftUndo.code, 'E_HISTORY_DRIFT', `Stack identity mismatch must return E_HISTORY_DRIFT, got: ${JSON.stringify(driftUndo)}`);
              assert.equal(host.sm.undoStack.length, undoBeforeTurn + 3, 'E_HISTORY_DRIFT must leave user undoStack untouched');

              // Verify starting a new turn invalidates any stale _lastAgentTurnTrace immediately
              const out2 = await copilot.sendPrompt('Trả lời ngắn gọn');
              assert.equal(out2.ok, true);
              assert.equal(copilot._lastAgentTurnTrace?.canUndo ?? false, false, 'New non-mutating turn must not retain stale canUndo trace');
            } finally {
              uninstallToolCalling(copilot);
              offExec();
            }
          });
        });
      },
    },
    {
      id: 'SLICE-02',
      title: 'Top-level undo/redo/caps dispatch (AUD-AGT-08) & readOnly blocking of undo/redo/object.*',
      async run() {
        const host = await createVerticalHost(deps, { withCube: true });
        const docs = (await host.agent.docs.all()).data || [];
        const catalog = defaultBuildToolCatalog(docs, { allowExec: false });

        // 1) Direct createAgentExecutor must support 1-segment tools (undo, redo, caps) — fixes AUD-AGT-08 E_NOT_IMPLEMENTED
        const directExec = createAgentExecutor(host.agent, { defs: catalog.defs });
        const capsRes = await withDomStubs(() => directExec.execute({ tool: 'caps', args: [] }));
        assert.equal(capsRes.ok, true, `createAgentExecutor("caps") must succeed, got: ${JSON.stringify(capsRes)}`);

        const renameRes = await directExec.execute({ tool: 'scene.rename', args: [host.cubeId, 'RenamedOnce'] });
        assert.equal(renameRes.ok, true);
        assert.equal(host.cube.name, 'RenamedOnce');

        const undoDirect = await directExec.execute({ tool: 'undo', args: [] });
        assert.equal(undoDirect.ok, true, `createAgentExecutor("undo") must NOT fail E_NOT_IMPLEMENTED, got: ${JSON.stringify(undoDirect)}`);
        assert.equal(host.cube.name, 'ExistingCube');

        const redoDirect = await directExec.execute({ tool: 'redo', args: [] });
        assert.equal(redoDirect.ok, true, `createAgentExecutor("redo") must succeed, got: ${JSON.stringify(redoDirect)}`);
        assert.equal(host.cube.name, 'RenamedOnce');

        // 2) Layer-3 readOnly guard directly on agent._invokeWithContext('undo' / 'redo')
        const roUndoDirect = await host.agent._invokeWithContext('undo', [], { readOnly: true, toolId: 'undo' });
        assert.equal(roUndoDirect.ok, false, 'agent._invokeWithContext("undo", readOnly:true) must fail');
        assert.equal(roUndoDirect.error?.code, 'E_PERMISSION');
        assert.equal(host.cube.name, 'RenamedOnce', 'readOnly undo must not mutate scene');

        const roRedoDirect = await host.agent._invokeWithContext('redo', [], { readOnly: true, toolId: 'redo' });
        assert.equal(roRedoDirect.ok, false, 'agent._invokeWithContext("redo", readOnly:true) must fail');
        assert.equal(roRedoDirect.error?.code, 'E_PERMISSION');

        // 3) RegistryToolExecutor under readOnly=true blocks object.create, object.transform, undo, redo & destructive before approve()
        const regExecMod = deps.registryToolExecutorMod || await loadOptionalModule('../js/ai/registry-tool-executor.js');
        assert.ok(regExecMod?.createRegistryToolExecutor, 'js/ai/registry-tool-executor.js must export createRegistryToolExecutor');
        let approveCalled = 0;
        const regExec = regExecMod.createRegistryToolExecutor({
          commandRegistry: host.commandRegistry,
          agent: host.agent,
          defs: catalog.defs,
          approve: () => { approveCalled += 1; return true; },
        });
        for (const call of [
          { tool: 'object.create', args: [{ type: 'cube', name: 'Blocked' }] },
          { tool: 'object.transform', args: [host.cubeId, { position: [9, 9, 9] }] },
          { tool: 'undo', args: [] },
          { tool: 'redo', args: [] },
          { tool: 'scene.delete', args: [host.cubeId] },
        ]) {
          const r = await regExec.execute(call, { readOnly: true });
          assert.equal(r.ok, false, `readOnly RegistryToolExecutor must reject ${call.tool}`);
          assert.equal(r.error?.code, 'E_PERMISSION', `readOnly rejection for ${call.tool} must return E_PERMISSION, got ${JSON.stringify(r)}`);
        }
        assert.equal(approveCalled, 0, 'readOnly mode must reject destructive tools before approve()');
        assert.equal(host.sm.objects.size, 1);

        // 4) copilot.undoLastAgentTurn() must fail closed with E_PERMISSION when autoRunCode=false
        const copilot = createDomlessCopilot({ autoRunCode: true, CopilotClass });
        await installToolCalling(copilot, { agent: host.agent, commandRegistry: host.commandRegistry });
        try {
          const topTxId = host.sm.undoStack[host.sm.undoStack.length - 1]?.txId || 'tx_fake';
          copilot._lastAgentTurnTrace = Object.freeze({
            steps: 1,
            toolCount: 1,
            tools: ['scene.rename'],
            committedTxIds: [topTxId],
            undoDepthBefore: host.sm.undoStack.length - 1,
            undoDepthAfter: host.sm.undoStack.length,
            undoSteps: 1,
            canUndo: true,
            executionMode: 'full',
            routedViaRegistry: true,
          });
          copilot.settings.autoRunCode = false;
          const roTurnUndo = await copilot.undoLastAgentTurn();
          assert.equal(roTurnUndo.ok, false, 'undoLastAgentTurn must fail when autoRunCode=false');
          assert.equal(roTurnUndo.code, 'E_PERMISSION');
          assert.equal(host.cube.name, 'RenamedOnce', 'Blocked undoLastAgentTurn must not mutate scene');
        } finally {
          uninstallToolCalling(copilot);
        }
      },
    },
    {
      id: 'SLICE-03',
      title: 'Multi-provider SSE Vertical Slice Parity (OpenAI, Gemini, Anthropic native /v1/messages)',
      async run() {
        for (const provider of ['openai', 'gemini', 'anthropic']) {
          const host = await createVerticalHost(deps, { withCube: true });
          const execLog = [];
          host.commandRegistry.on('execute', (ev) => {
            if (ev.kind === 'tool') execLog.push(ev.id);
          });

          await withBrowserEnv({}, async () => {
            await withMockLoopback(async (req, res, state) => {
              const body = JSON.parse(req.rawBody);
              state.requests.push(body);
              const hop = state.requests.length;
              const emit = provider === 'anthropic' ? sendAnthropicSse : sendOpenAiSse;
              if (hop === 1) {
                emit(res, [
                  `\`\`\`json\n{"tool":"object.create","args":[{"type":"cube","name":"Box_${provider}","position":[1,0,0]}]}\n\`\`\``,
                ]);
                return;
              }
              emit(res, [`Hoàn tất tạo Box_${provider} qua ${provider}.`]);
            }, async () => {
              const copilot = createDomlessCopilot({ autoRunCode: true, CopilotClass });
              copilot.settings.provider = provider;
              copilot.serverCapabilities = { openai: true, gemini: true, anthropic: true };
              const deltas = [];
              copilot._createStreamUiController = () => ({
                hooks: { onTextDelta: (d) => deltas.push(d) },
                destroy() {},
              });
              await installToolCalling(copilot, { agent: host.agent, commandRegistry: host.commandRegistry });
              try {
                const out = await copilot.sendPrompt(`Tạo hộp Box_${provider}`);
                assert.equal(out.ok, true, `${provider} vertical slice must succeed: ${JSON.stringify(out)}`);
                assert.deepEqual(execLog, ['object.create'], `${provider} must route object.create through CommandRegistry`);
                assert.ok(deltas.join('').includes(`Box_${provider}`), `${provider} must stream final text`);
                assert.equal(host.sm.objects.size, 2, `${provider} must create Box_${provider} in SceneManager`);
                const undone = await copilot.undoLastAgentTurn();
                assert.equal(undone.ok, true, `${provider} undoLastAgentTurn must succeed`);
                assert.equal(host.sm.objects.size, 1, `${provider} turn undo must remove Box_${provider}`);
              } finally {
                uninstallToolCalling(copilot);
              }
            });
          });
        }
      },
    },
    {
      id: 'SLICE-04',
      title: 'CommandRegistry Policy Enforcement Parity (allowlist, schema validation, destructive confirm, tx conflict)',
      async run() {
        const host = await createVerticalHost(deps, { withCube: true });
        const defsList = await defaultLoadToolDefinitions({ agent: host.agent });
        const catalog = defaultBuildToolCatalog(defsList, { allowExec: false, exclude: ['exec', 'scene.focus'] });
        const regExecMod = deps.registryToolExecutorMod || await loadOptionalModule('../js/ai/registry-tool-executor.js');
        assert.ok(regExecMod?.createRegistryToolExecutor, 'Missing createRegistryToolExecutor');

        let confirmPrompts = 0;
        let allowConfirm = false;
        const regExec = regExecMod.createRegistryToolExecutor({
          commandRegistry: host.commandRegistry,
          agent: host.agent,
          defs: catalog.defs,
          approve: () => { confirmPrompts += 1; return allowConfirm; },
        });

        // 1) Non-public tool & excluded catalog tool (incl. public MCP `exec`) rejected fail-closed
        const nonPub = await regExec.execute({ tool: 'scene.get', args: [] });
        assert.equal(nonPub.ok, false);
        assert.ok(['E_PERMISSION', 'E_UNKNOWN_TOOL'].includes(nonPub.error?.code), `Non-public scene.get must fail closed, got: ${JSON.stringify(nonPub)}`);

        const execBlocked = await regExec.execute({ tool: 'exec', args: ['1+1'] });
        assert.equal(execBlocked.ok, false, 'Public MCP exec must remain blocked in Copilot RegistryToolExecutor when excluded from catalog.defs');
        assert.ok(['E_PERMISSION', 'E_UNKNOWN_TOOL'].includes(execBlocked.error?.code), `Excluded exec must fail closed, got: ${JSON.stringify(execBlocked)}`);

        const excludedFocus = await regExec.execute({ tool: 'scene.focus', args: [host.cubeId] });
        assert.equal(excludedFocus.ok, false, 'Excluded catalog tool scene.focus must remain blocked in RegistryToolExecutor');
        assert.equal(excludedFocus.error?.code, 'E_UNKNOWN_TOOL', `Excluded scene.focus must fail E_UNKNOWN_TOOL, got: ${JSON.stringify(excludedFocus)}`);

        // Direct invokeTool with caller='copilot_agent' must enforcePolicy & readOnly even if enforcePolicy flag omitted
        await assert.rejects(
          () => host.commandRegistry.invokeTool('scene.get', [], { caller: 'copilot_agent' }),
          (err) => err?.code === 'E_PERMISSION',
          'CommandRegistry must enforce policy automatically for caller="copilot_agent"',
        );
        await assert.rejects(
          () => host.commandRegistry.invokeTool('object.create', [{ type: 'cube' }], { caller: 'copilot_agent', readOnly: true }),
          (err) => err?.code === 'E_PERMISSION',
          'CommandRegistry must reject mutating tool when ctx.readOnly=true',
        );
        await assert.rejects(
          () => host.commandRegistry.invokeTool('undo', [], { caller: 'copilot_agent', readOnly: true }),
          (err) => err?.code === 'E_PERMISSION',
          'CommandRegistry must reject undo when ctx.readOnly=true',
        );

        // 2) Invalid schema args rejected E_INVALID_ARG
        const badType = await regExec.execute({ tool: 'object.create', args: [{ type: 'invalid_primitive' }] });
        assert.equal(badType.ok, false, 'object.create with invalid type must fail');
        assert.equal(badType.error?.code, 'E_INVALID_ARG', `Invalid object.create type must return E_INVALID_ARG, got ${JSON.stringify(badType)}`);

        const unknownProp = await regExec.execute({ tool: 'object.create', args: [{ type: 'cube', unknownBogusField: 123 }] });
        assert.equal(unknownProp.ok, false, 'CommandRegistry enforcePolicy must reject unexpected schema properties on object.create');
        assert.equal(unknownProp.error?.code, 'E_INVALID_ARG', `Unexpected schema property must return E_INVALID_ARG, got ${JSON.stringify(unknownProp)}`);

        const badScale = await regExec.execute({ tool: 'object.transform', args: [host.cubeId, { scale: [-1, 1, 1] }] });
        assert.equal(badScale.ok, false, 'object.transform with non-positive scale must fail');
        assert.equal(badScale.error?.code, 'E_INVALID_ARG', `Non-positive scale must return E_INVALID_ARG, got ${JSON.stringify(badScale)}`);

        // Direct Layer-3 validation on agent.object.transform must also reject non-positive scale
        const directBadScale = await host.agent.object.transform(host.cubeId, { scale: [-1, 1, 1] });
        assert.equal(directBadScale.ok, false, 'Direct agent.object.transform with non-positive scale must fail');
        assert.equal(directBadScale.error?.code, 'E_INVALID_ARG');

        const nanPos = await regExec.execute({ tool: 'object.transform', args: [host.cubeId, { position: [NaN, 0, 0] }] });
        assert.equal(nanPos.ok, false);
        assert.equal(nanPos.error?.code, 'E_INVALID_ARG');

        // 3) Destructive tool denied when approve() returns false — even when LLM injects {confirm:true} in args!
        allowConfirm = false;
        host.sm.executeCommand({ description: 'KeepUndoHistory', execute() {}, undo() {} });
        const undoLenBeforeClear = host.sm.undoStack.length;
        const spoofedClear = await withDomStubs(() => regExec.execute({ tool: 'history.clear', args: [{ confirm: true }] }));
        assert.equal(spoofedClear.ok, false, 'LLM-supplied {confirm:true} must NOT bypass approve() for history.clear');
        assert.equal(spoofedClear.error?.code, 'E_CONFIRM_REQUIRED', `history.clear with spoofed confirm must return E_CONFIRM_REQUIRED, got: ${JSON.stringify(spoofedClear)}`);
        assert.equal(host.sm.undoStack.length, undoLenBeforeClear, 'Spoofed history.clear must not wipe undoStack');
        assert.equal(confirmPrompts, 1, 'Spoofed history.clear must still require approve()');

        const delDenied = await regExec.execute({ tool: 'scene.delete', args: [host.cubeId, { confirm: true }] });
        assert.equal(delDenied.ok, false);
        assert.equal(delDenied.error?.code, 'E_CONFIRM_REQUIRED', `Destructive scene.delete must require approve() with E_CONFIRM_REQUIRED, got ${delDenied.error?.code}`);
        assert.equal(confirmPrompts, 2, 'Destructive scene.delete must invoke approve() even when args contain {confirm:true}');
        assert.equal(host.sm.objects.size, 1);

        // 4) Foreign explicit TxManager write causes E_TX_CONFLICT
        const beginRes = await host.agent._invokeWithContext('tx.begin', ['ForeignTx'], {
          ownerToken: Symbol('foreign_owner'),
          sessionToken: 'foreign_session',
        });
        assert.equal(beginRes.ok, true);
        try {
          const conflict = await regExec.execute({ tool: 'object.create', args: [{ type: 'cube', name: 'BlockedByTx' }] });
          assert.equal(conflict.ok, false, 'Concurrent write during foreign tx must fail');
          assert.equal(conflict.error?.code, 'E_TX_CONFLICT', `Expected E_TX_CONFLICT, got: ${JSON.stringify(conflict)}`);
        } finally {
          await host.agent._invokeWithContext('tx.rollback', [], {
            ownerToken: host.agent._tx.activeOwnerToken,
            sessionToken: 'foreign_session',
          });
        }
      },
    },
    {
      id: 'SLICE-05',
      title: 'Observation compression for image/large payloads & mid-slice abort preserves partialSideEffects',
      async run() {
        const obsMod = deps.agentObservationMod || await loadOptionalModule('../js/ai/agent-observation.js');
        assert.ok(obsMod?.serializeToolObservation, 'js/ai/agent-observation.js must export serializeToolObservation');

        // 1) Base64 PNG screenshot observation must be summarized compactly without raw base64 bloat
        const fakePng = `data:image/png;base64,${'A'.repeat(24000)}`;
        const obsJson = obsMod.serializeToolObservation({
          tool: 'observe.screenshot',
          ok: true,
          data: fakePng,
        });
        assert.ok(obsJson.length <= 2000, `Image observation must be compact, got ${obsJson.length} chars`);
        assert.ok(!obsJson.includes('AAAAAAAAAAAAAAAAAAAA'), 'Image observation must strip raw base64 payload');
        const parsedObs = JSON.parse(obsJson);
        assert.equal(parsedObs.ok, true);
        assert.equal(parsedObs.data?.kind, 'image_observation');
        assert.equal(parsedObs.data?.mimeType, 'image/png');
        assert.ok(parsedObs.data?.approxBytes > 10000);

        // 1b) Adversarial observation payloads: circular null-proto, BigInt in error, quote-heavy/huge error truncation, depth-7 dataUrl
        const nullProto = Object.create(null);
        nullProto.self = nullProto;
        const circJson = obsMod.serializeToolObservation({ tool: 'scene.info', ok: true, data: nullProto }, { maxChars: 1000 });
        assert.ok(circJson.length <= 1000 && JSON.parse(circJson).data.self === '[Circular]', `Circular null-proto must serialize safely: ${circJson}`);

        const bigErrJson = obsMod.serializeToolObservation({
          tool: 'scene.info',
          ok: false,
          error: { code: 'E_TOOL', message: 'X'.repeat(15000), detail: 9999999999999999999n },
        }, { maxChars: 1000 });
        assert.ok(bigErrJson.length <= 1000, `Oversized BigInt error must respect maxChars=1000, got ${bigErrJson.length}`);
        assert.equal(JSON.parse(bigErrJson).ok, false);

        const quoteHeavy = obsMod.serializeToolObservation({ tool: 'scene.info', ok: true, data: '"\\'.repeat(2000) }, { maxChars: 1000 });
        assert.ok(quoteHeavy.length <= 1000, `Quote-heavy truncation must strictly respect maxChars=1000, got ${quoteHeavy.length}`);

        let deepImg = { dataUrl: fakePng };
        for (let d = 0; d < 8; d += 1) deepImg = { nested: deepImg };
        const deepJson = obsMod.serializeToolObservation({ tool: 'observe.state', ok: true, data: deepImg }, { maxChars: 1000 });
        assert.ok(deepJson.length <= 1000 && !deepJson.includes('AAAAAAAAAAAAAAAAAAAA'), `Depth-8 dataUrl must never leak raw base64: ${deepJson}`);

        // 2) Mid-slice abort after step 1 commits object.create preserves partialSideEffects & committedTxIds, skips step 2
        const host = await createVerticalHost(deps, { withCube: true });
        const execIds = [];
        host.commandRegistry.on('execute', (ev) => {
          if (ev.kind === 'tool') execIds.push(ev.id);
        });

        await withBrowserEnv({}, async () => {
          let copilotRef = null;
          await withMockLoopback(async (req, res, state) => {
            state.requests.push(JSON.parse(req.rawBody));
            const hop = state.requests.length;
            if (hop === 1) {
              sendOpenAiSse(res, [
                '```json\n{"tool":"object.create","args":[{"type":"cube","name":"CommittedBeforeAbort"}]}\n```',
              ]);
              return;
            }
            // Abort during hop 2 before any step-2 tool runs
            copilotRef.stopGeneration();
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ choices: [{ message: { content: 'Late reply after stop' } }] }));
          }, async () => {
            const copilot = createDomlessCopilot({ autoRunCode: true, CopilotClass });
            copilotRef = copilot;
            copilot.settings.provider = 'openai';
            copilot.serverCapabilities = { openai: true };
            await installToolCalling(copilot, { agent: host.agent, commandRegistry: host.commandRegistry });
            try {
              const out = await copilot.sendPrompt('Tạo hộp rồi dừng');
              assert.equal(out.ok, false);
              assert.equal(out.aborted, true);
              assert.equal(out.partialSideEffects, true, `Mid-slice abort after commit must preserve partialSideEffects=true, got: ${JSON.stringify(out)}`);
              assert.ok(Array.isArray(out.committedTxIds) && out.committedTxIds.length === 1,
                `Mid-slice abort must preserve committedTxIds, got: ${JSON.stringify(out)}`);
              assert.deepEqual(execIds, ['object.create']);
            } finally {
              uninstallToolCalling(copilot);
            }
          });
        });
      },
    },
    {
      id: 'SLICE-06',
      title: 'External MCP (StudioBridge studio_agent_call) parity for object.create & object.transform + undo',
      async run() {
        const host = await createVerticalHost(deps, { withCube: true });
        const prevApp = globalThis.app;
        const prevWindow = globalThis.window;
        const win = prevWindow || {};
        win.agent = host.agent;
        win.commandRegistry = host.commandRegistry;
        win.sceneManager = host.sm;
        globalThis.window = win;
        globalThis.app = host.app;
        try {
          const createRes = await host.bridge.handleRequest({
            action: 'agent',
            method: 'object.create',
            args: [{ type: 'cylinder', name: 'McpPillar', position: [0, 1.5, -2], dimensions: { radius: 0.4, height: 3 } }],
            requestId: 'mcp_slice_create_1',
          });
          assert.equal(createRes.ok, true, `External MCP object.create must succeed: ${JSON.stringify(createRes)}`);
          const pillarId = createRes.data?.agentId;
          assert.ok(pillarId, 'object.create must return stable agentId');

          const xformRes = await host.bridge.handleRequest({
            action: 'agent',
            method: 'object.transform',
            args: [pillarId, { position: [0, 1, 0], relative: true }],
            requestId: 'mcp_slice_xform_2',
          });
          assert.equal(xformRes.ok, true, `External MCP object.transform must succeed: ${JSON.stringify(xformRes)}`);
          assert.deepEqual(xformRes.data?.transform?.pos, [0, 2.5, -2], 'Relative transform must add to existing position');

          // Undo via External MCP studio_agent_call("undo")
          const undo1 = await host.bridge.handleRequest({
            action: 'agent',
            method: 'undo',
            args: [],
            requestId: 'mcp_slice_undo_3',
          });
          assert.equal(undo1.ok, true);
          const undo2 = await host.bridge.handleRequest({
            action: 'agent',
            method: 'undo',
            args: [],
            requestId: 'mcp_slice_undo_4',
          });
          assert.equal(undo2.ok, true);
          assert.equal(host.sm.objects.size, 1, 'External MCP undo x2 must cleanly revert McpPillar');
        } finally {
          globalThis.app = prevApp;
          globalThis.window = prevWindow;
        }
      },
    },
  ];
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname);
if (isMain) {
  const probes = createTrack433Probes();
  let pass = 0;
  let fail = 0;
  for (const probe of probes) {
    const t0 = Date.now();
    try {
      await probe.run();
      pass += 1;
      console.log(`PASS  ${probe.id} (${Date.now() - t0}ms) — ${probe.title}`);
    } catch (err) {
      fail += 1;
      console.error(`FAIL  ${probe.id} (${Date.now() - t0}ms) — ${err?.message || err}`);
    }
  }
  console.log(`\nSUMMARY (4.3.3): total=${probes.length} PASS=${pass} FAIL=${fail}`);
  if (fail > 0) process.exit(1);
}

/**
 * Track 4.3.4 — Legacy Consolidation & Basic PTT Voice Regression Suite (CONSOL-01..CONSOL-06).
 * Proves:
 *  - Dead STEM/Tutor branches (`window.stemTutor`, `studio.tutor.*`) and dead same-realm `createSandboxScope` are gone.
 *  - `js/app.js` routes production boot through `installAgentOrchestrator` (`js/ai/agent-orchestrator.js`),
 *    with parser/catalog cleanly split into `js/ai/tool-call-parser.js` (<= 500L).
 *  - Basic Push-To-Talk (PTT) Voice in `js/ai/voice-wake-router.js` (<= 500L) works end-to-end
 *    with the real In-App Agent (`AICopilot` -> `AgentOrchestrator` -> `CommandRegistry` -> `SceneManager`),
 *    respects `readOnly`, never auto-starts background mic, and cleans up mic handles on stop/hide/dispose.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as THREE from 'three';
import { SceneManager } from '../js/core/scene-manager.js';
import { CommandRegistry } from '../js/core/command-registry.js';
import { createAgent } from '../js/agent/agent-api.js';
import { syncAgentToolsToRegistry } from '../js/agent/agent-registry-sync.js';
import { RapidStudio } from '../js/scripting/rapid-api.js';
import { AICopilot as DefaultAICopilot } from '../js/ai/ai-copilot.js';
import * as defaultGuardMod from '../js/ai/copilot-guard.js';
import { __copilotRuntimeInternals as defaultRuntimeInternals } from '../js/ai/copilot-runtime.js';
import * as defaultVoiceMod from '../js/ai/voice-wake-router.js';
import * as defaultOrchMod from '../js/ai/agent-orchestrator.js';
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

async function createVerticalHost() {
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
  const cameraManager = { cameras: [], getCamera: () => null, getCameraEntry: () => null, listCameras: () => [], frameSelection: () => true };
  const studio = new RapidStudio({ scene, camera, sceneManager: sm, engine, THREE });
  sm.studio = studio;
  const app = { sceneManager: sm, engine, cameraManager, currentShadingMode: 'solid', studio };

  let agent = null;
  let commandRegistry = null;
  await withDomStubs(async () => {
    agent = await createAgent(app);
    commandRegistry = new CommandRegistry({ sceneManager: sm, txManager: agent._tx, agent });
    await syncAgentToolsToRegistry({ commandRegistry, sceneManager: sm, agent });
  });

  const cube = new THREE.Mesh(
    new THREE.BoxGeometry(1, 1, 1),
    new THREE.MeshStandardMaterial({ color: 0x3b82f6 }),
  );
  cube.name = 'ExistingCube';
  sm.addObject(cube, null, false, false);
  const found = await agent.scene.find({ name: 'ExistingCube' });
  const cubeId = found?.data?.[0]?.agentId || null;
  return { scene, sm, engine, studio, app, agent, commandRegistry, cube, cubeId };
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

function createFakeRecognitionHarness({ deferOnEnd = false } = {}) {
  const instances = [];
  const factory = () => {
    const rec = {
      lang: 'vi-VN',
      continuous: false,
      interimResults: true,
      started: false,
      stopped: false,
      startCalls: 0,
      stopCalls: 0,
      onresult: null,
      onerror: null,
      onend: null,
      start() {
        this.started = true;
        this.stopped = false;
        this.startCalls += 1;
      },
      stop() {
        this.started = false;
        this.stopped = true;
        this.stopCalls += 1;
        if (!deferOnEnd) this.onend?.();
      },
      emitTranscript(text, isFinal = true) {
        this.onresult?.({
          resultIndex: 0,
          results: [{ isFinal, 0: { transcript: text } }],
        });
      },
    };
    instances.push(rec);
    return rec;
  };
  return { factory, instances };
}

export function createTrack434Probes(deps = {}) {
  const CopilotClass = deps.AICopilot || DefaultAICopilot;
  const guardMod = deps.guardMod || defaultGuardMod;
  const runtimeInternals = deps.runtimeInternals || defaultRuntimeInternals;
  const voiceMod = deps.voiceMod || defaultVoiceMod;
  const orchMod = deps.orchMod || defaultOrchMod;

  return [
    {
      id: 'CONSOL-01',
      title: 'Zero dead STEM/Tutor branches & dead createSandboxScope removed',
      async run() {
        // 1) Dead same-realm sandbox removed from copilot-guard.js
        assert.equal(guardMod.createSandboxScope, undefined, 'createSandboxScope must be removed from copilot-guard.js');
        assert.equal(guardMod.compileSandboxed, undefined, 'compileSandboxed must be removed from copilot-guard.js');
        assert.equal(typeof guardMod.scanGeneratedCode, 'function', 'scanGeneratedCode must remain intact');

        // 2) studio.tutor.* removed from CopilotRuntime LIVE_COMMANDS
        const { resolveLiveCommand } = runtimeInternals;
        const fakeCtx = { studio: { tutor: { pointAt: () => 'LEAK' }, setShadingMode: (m) => `OK:${m}` } };
        assert.throws(() => resolveLiveCommand('studio.tutor.pointAt', fakeCtx), (e) => e?.code === 'E_PERMISSION', 'studio.tutor.pointAt must be rejected from LIVE_COMMANDS');
        assert.throws(() => resolveLiveCommand('studio.tutor.guideSteps', fakeCtx), (e) => e?.code === 'E_PERMISSION', 'studio.tutor.guideSteps must be rejected from LIVE_COMMANDS');
        assert.equal(resolveLiveCommand('studio.setShadingMode', fakeCtx)('solid'), 'OK:solid');

        // 3) RapidStudio no longer exposes dead studio.tutor getter
        const host = await createVerticalHost();
        assert.equal(host.studio.tutor, undefined, 'RapidStudio.tutor dead STEM getter must be removed');

        // 4) Spoofed window.stemTutor must NEVER activate stem-local fallback or walkthrough in AICopilot
        let tutorCalled = 0;
        await withBrowserEnv({}, async () => {
          globalThis.window.stemTutor = {
            _buildSmartLocalModelingCoachPlan: () => { tutorCalled += 1; return { title: 'DeadCoach', steps: [{ title: '1' }] }; },
            executeAICommand: async () => { tutorCalled += 1; return true; },
            askAICoach: async () => { tutorCalled += 1; return { stepsCount: 1 }; },
            speak: () => { tutorCalled += 1; },
          };
          await withMockLoopback(async (_req, res) => {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: { message: 'Cloud down' } }));
          }, async () => {
            const copilot = createDomlessCopilot({ autoRunCode: false, CopilotClass });
            copilot.settings.provider = 'openai';
            copilot.serverCapabilities = { openai: true };
            const out = await copilot.sendPrompt('Hướng dẫn từng bước cách dùng UV Unwrap');
            assert.equal(out.ok, false, 'Dead stem-local fallback must NOT return ok=true');
            assert.notEqual(out.fallback, 'stem-local', 'stem-local fallback must be removed');
            assert.equal(tutorCalled, 0, 'window.stemTutor must never be invoked by AICopilot');
          });
        });
      },
    },
    {
      id: 'CONSOL-02',
      title: 'Canonical AgentOrchestrator production boot & standalone tool-call-parser.js',
      async run() {
        // 1) app.js must import installAgentOrchestrator from agent-orchestrator.js (no direct agent-tool-bridge import)
        const appSrc = fs.readFileSync(path.join(ROOT, 'js/app.js'), 'utf8');
        assert.ok(!appSrc.includes('./ai/agent-tool-bridge.js'), 'js/app.js must no longer import legacy agent-tool-bridge.js directly');
        assert.ok(appSrc.includes('./ai/agent-orchestrator.js'), 'js/app.js must import agent-orchestrator.js');
        assert.ok(/installAgentOrchestrator\([\s\S]{0,400}?commandRegistry\s*:\s*this\.commandRegistry/.test(appSrc),
          'js/app.js must boot in-app agent via installAgentOrchestrator with commandRegistry');

        // 2) installAgentOrchestrator requires commandRegistry (fail closed without it)
        assert.equal(typeof orchMod.installAgentOrchestrator, 'function', 'agent-orchestrator.js must export installAgentOrchestrator');
        const host = await createVerticalHost();
        const copilot = createDomlessCopilot({ autoRunCode: true, CopilotClass });
        await assert.rejects(
          () => orchMod.installAgentOrchestrator(copilot, { agent: host.agent }),
          /commandRegistry/i,
          'installAgentOrchestrator must require commandRegistry',
        );

        // 3) Standalone tool-call-parser.js parses fenced/bare/batch JSON & strips <think>
        const parserMod = deps.parserMod || await loadOptionalModule('../js/ai/tool-call-parser.js');
        assert.ok(parserMod?.extractToolCalls, 'js/ai/tool-call-parser.js must export extractToolCalls');
        const thinkOnly = parserMod.extractToolCalls('<think>{"tool":"scene.delete","args":["x"]}</think>Chỉ trả lời văn bản.');
        assert.equal(thinkOnly, null, 'extractToolCalls must strip <think> tag before parsing');
        const stripped = parserMod.extractToolCalls('<think>```json\n{"tool":"scene.delete","args":["x"]}\n```</think>```json\n{"tool":"scene.tree","args":[{}]}\n```');
        assert.equal(Array.isArray(stripped) && stripped.length, 1, 'extractToolCalls must ignore <think> block and parse real tool call');
        assert.equal(stripped[0].tool, 'scene.tree', 'extractToolCalls must strip <think> tag before parsing');
        const batch = parserMod.extractToolCalls('{"tool_calls":[{"tool":"scene.tree","args":[]},{"tool":"observe.state","args":[]}]}');
        assert.equal(Array.isArray(batch) && batch.length, 2);
      },
    },
    {
      id: 'CONSOL-03',
      title: 'Basic PTT Voice end-to-end real consumer -> AICopilot -> AgentOrchestrator -> CommandRegistry -> Scene',
      async run() {
        const host = await createVerticalHost();
        const { factory, instances } = createFakeRecognitionHarness();
        const executedViaRegistry = [];
        host.commandRegistry.on('execute', (ev) => {
          if (ev.kind === 'tool') executedViaRegistry.push(ev.id);
        });

        await withBrowserEnv({}, async () => {
          await withMockLoopback(async (req, res, state) => {
            state.requests.push(JSON.parse(req.rawBody));
            if (state.requests.length === 1) {
              sendOpenAiSse(res, [
                '```json\n{"tool":"object.create","args":[{"type":"cube","name":"PTTBox","position":[1,1,0],"color":"#ef4444"}]}\n```',
              ]);
              return;
            }
            sendOpenAiSse(res, ['Đã tạo PTTBox bằng giọng nói.']);
          }, async () => {
            const copilot = createDomlessCopilot({ autoRunCode: true, CopilotClass });
            copilot.settings.provider = 'openai';
            copilot.serverCapabilities = { openai: true };
            const coord = new voiceMod.VoiceWakeCoordinator({ lang: 'vi-VN', recognitionFactory: factory });
            copilot.voiceCoordinator = coord;
            copilot._initSpeechRecognition();

            const handle = await orchMod.installAgentOrchestrator(copilot, {
              agent: host.agent,
              commandRegistry: host.commandRegistry,
              maxSteps: 4,
            });
            try {
              assert.equal(instances.length, 0, 'Mic must NOT start before explicit PTT click');
              const started = coord.startPtt();
              assert.equal(started, true, 'Explicit startPtt() must start recognition');
              assert.equal(instances.length, 1);

              let sendPromptCalls = 0;
              let resolveFinalSubmit;
              const submitPromise = new Promise((resolve) => {
                resolveFinalSubmit = resolve;
              });
              const origSend = copilot.sendPrompt.bind(copilot);
              copilot.sendPrompt = async (txt) => {
                sendPromptCalls += 1;
                const r = await origSend(txt);
                resolveFinalSubmit(r);
                return r;
              };

              // Interim transcript populates textarea WITHOUT prematurely submitting
              instances[0].emitTranscript('Tạo hộp đỏ', false);
              assert.equal(sendPromptCalls, 0, 'Interim PTT transcript must NOT invoke sendPrompt early');
              assert.equal(copilot.textarea.value, 'Tạo hộp đỏ', 'Interim PTT transcript must update textarea');
              assert.equal(executedViaRegistry.length, 0, 'Interim PTT transcript must NOT invoke sendPrompt early');

              // Final transcript dispatches cleanly through AICopilot -> CommandRegistry -> SceneManager
              instances[0].emitTranscript('Tạo hộp đỏ PTTBox', true);
              const out = await submitPromise;

              assert.equal(out.ok, true, `PTT voice query must succeed: ${JSON.stringify(out)}`);
              assert.deepEqual(executedViaRegistry, ['object.create'], 'PTT voice query must route through CommandRegistry');
              assert.equal(host.sm.objects.size, 2, 'PTTBox must be created in SceneManager');
              assert.equal(instances[0].stopped, true, 'PTT mic must stop cleanly after final utterance');
            } finally {
              coord.dispose();
              handle.uninstall();
            }
          });
        });
      },
    },
    {
      id: 'CONSOL-04',
      title: 'PTT quick commands (stop_generation, undo_last) respect readOnly & zero STEM routing',
      async run() {
        // 1) Dead STEM wake words & commands must never route to 'stem'
        assert.equal(voiceMod.STEM_WAKE_WORDS, undefined, 'STEM_WAKE_WORDS must be removed');
        assert.equal(voiceMod.parseQuickVoiceCommand('chấm điểm bài'), null, 'Dead STEM grade command must return null');
        assert.equal(voiceMod.parseQuickVoiceCommand('mở giáo viên'), null, 'Dead STEM open_stem command must return null');
        const stemUtterance = voiceMod.routeVoiceUtterance('Thầy ơi hướng dẫn tạo khối', { requireWakeWord: false });
        assert.notEqual(stemUtterance.target, 'stem', 'routeVoiceUtterance must never route to removed stem target');

        // 2) Active Copilot quick commands recognized cleanly (and modeling sentences NOT hijacked)
        assert.equal(voiceMod.parseQuickVoiceCommand('dừng lại'), 'stop_generation', 'Vietnamese stop must map to stop_generation');
        assert.equal(voiceMod.parseQuickVoiceCommand('stop'), 'stop_generation', 'English stop must map to stop_generation');
        assert.equal(voiceMod.parseQuickVoiceCommand('hoàn tác'), 'undo_last', 'Vietnamese undo must map to undo_last');
        assert.equal(voiceMod.parseQuickVoiceCommand('undo'), 'undo_last', 'English undo must map to undo_last');
        assert.equal(voiceMod.parseQuickVoiceCommand('stop rotating the cube'), null, 'Modeling sentence starting with stop must NOT be hijacked');
        assert.equal(voiceMod.parseQuickVoiceCommand('dừng lại rồi tạo khối hộp'), null, 'Compound modeling sentence must NOT be hijacked as stop_generation');

        // 3) Real consumer: PTT 'hoàn tác' respects autoRunCode=false (readOnly -> E_PERMISSION, 0 mutation) and works when autoRunCode=true
        const host = await createVerticalHost();
        const { factory, instances } = createFakeRecognitionHarness();
        const copilot = createDomlessCopilot({ autoRunCode: true, CopilotClass });
        const coord = new voiceMod.VoiceWakeCoordinator({ lang: 'vi-VN', recognitionFactory: factory });
        copilot.voiceCoordinator = coord;
        copilot._initSpeechRecognition();

        const handle = await orchMod.installAgentOrchestrator(copilot, {
          agent: host.agent,
          commandRegistry: host.commandRegistry,
        });
        try {
          // Create an object through CommandRegistry and attach realistic turnTrace
          const createRes = await host.commandRegistry.invokeTool('object.create', [{ type: 'cube', name: 'VoiceUndoTarget' }], {
            enforcePolicy: true,
            caller: 'copilot_agent',
          });
          assert.equal(createRes.ok, true);
          assert.equal(host.sm.objects.size, 2);
          const txId = createRes.committedTxId || host.sm.undoStack[host.sm.undoStack.length - 1]?.txId;
          copilot._lastAgentTurnTrace = Object.freeze({
            steps: 1,
            toolCount: 1,
            tools: ['object.create'],
            committedTxIds: [txId],
            undoDepthBefore: 0,
            undoDepthAfter: host.sm.undoStack.length,
            undoSteps: 1,
            canUndo: true,
            executionMode: 'full',
            routedViaRegistry: true,
          });

          // Under readOnly (autoRunCode=false), PTT 'hoàn tác' must NOT mutate scene
          copilot.settings.autoRunCode = false;
          coord.startPtt();
          instances[0].emitTranscript('hoàn tác', true);
          await new Promise((r) => setTimeout(r, 20));
          assert.equal(host.sm.objects.size, 2, 'PTT undo_last must fail closed when autoRunCode=false (readOnly)');

          // Under write mode (autoRunCode=true), PTT 'hoàn tác' reverts VoiceUndoTarget cleanly
          copilot.settings.autoRunCode = true;
          coord.startPtt();
          instances[1].emitTranscript('hoàn tác', true);
          await new Promise((r) => setTimeout(r, 20));
          assert.equal(host.sm.objects.size, 1, 'PTT undo_last must revert last agent turn when autoRunCode=true');

          // PTT 'dừng lại' invokes copilot.stopGeneration()
          let stopCalls = 0;
          const origStop = copilot.stopGeneration.bind(copilot);
          copilot.stopGeneration = () => { stopCalls += 1; return origStop(); };
          coord.startPtt();
          instances[2].emitTranscript('dừng lại', false);
          assert.equal(copilot.textarea.value, 'dừng lại');
          instances[2].emitTranscript('dừng lại', true);
          await new Promise((r) => setTimeout(r, 10));
          assert.equal(stopCalls, 1, 'PTT stop_generation must invoke copilot.stopGeneration()');
          assert.equal(copilot.textarea.value, '', 'Quick command must clear interim transcript from textarea');
        } finally {
          coord.dispose();
          handle.uninstall();
        }
      },
    },
    {
      id: 'CONSOL-05',
      title: 'Explicit gesture only (zero background auto-arm mic) & clean mic lifecycle on hide/stop/async-onend/dispose',
      async run() {
        const { factory, instances } = createFakeRecognitionHarness({ deferOnEnd: true });
        const copilot = createDomlessCopilot({ autoRunCode: true, CopilotClass });
        const coord = new voiceMod.VoiceWakeCoordinator({ lang: 'vi-VN', recognitionFactory: factory });
        copilot.voiceCoordinator = coord;
        copilot._initSpeechRecognition();

        const listeners = [];
        const fakeWin = {
          addEventListener: (ev, fn) => listeners.push({ ev, fn }),
          removeEventListener: () => {},
        };

        // 1) armAutoStartOnGesture, maybeAutoStartOnAssistantOpen, and panel open must NEVER arm/start mic
        coord.armAutoStartOnGesture(fakeWin);
        coord.maybeAutoStartOnAssistantOpen(fakeWin);
        copilot.toggleVisibility(true);
        assert.equal(listeners.length, 0, 'Basic PTT must NEVER attach hidden global click/keydown auto-mic listeners');
        assert.equal(instances.length, 0, 'Opening assistant must NEVER silently start microphone');

        // 2) Panel hide stops active PTT recognition immediately
        assert.equal(coord.startPtt(), true);
        assert.equal(instances.length, 1);
        const rec1 = instances[0];
        const staleRec1OnEnd = rec1.onend;
        copilot.toggleVisibility(false);
        assert.equal(rec1.stopped, true, 'toggleVisibility(false) must stop active PTT recognition');
        assert.equal(rec1.onend, null, 'stop() must detach stale onend handler');

        // 3) Async stale rec1.onend firing after rec2 starts must NOT clobber rec2 or leak mic
        assert.equal(coord.startPtt(), true);
        assert.equal(instances.length, 2);
        const rec2 = instances[1];
        staleRec1OnEnd?.();
        assert.equal(coord.getSnapshot().isActive, true, 'Stale rec1.onend must NOT deactivate active rec2');
        rec2.emitTranscript('tạo cầu xanh', false);
        assert.equal(copilot.textarea.value, 'tạo cầu xanh', 'Active rec2 must still process transcripts after stale rec1.onend');

        // 4) stopGeneration() stops active PTT recognition
        copilot.stopGeneration();
        assert.equal(rec2.stopped, true, 'stopGeneration() must stop active PTT recognition');
        assert.equal(coord.getSnapshot().isActive, false);

        // 5) dispose() stops active PTT recognition cleanly
        assert.equal(coord.startPtt(), true);
        assert.equal(instances.length, 3);
        const rec3 = instances[2];
        coord.dispose();
        assert.equal(rec3.stopped, true, 'dispose() must immediately stop active SpeechRecognition');
        assert.equal(coord.getSnapshot().isActive, false);
      },
    },
    {
      id: 'CONSOL-06',
      title: 'File-size hygiene (<= 500L), zero dead STEM/wake refs & acyclic orchestrator/bridge ESM graph',
      async run() {
        const sizeCheckedFiles = [
          'js/ai/tool-call-parser.js',
          'js/ai/agent-orchestrator.js',
          'js/ai/voice-wake-router.js',
          'js/ai/copilot-guard.js',
        ];
        for (const rel of sizeCheckedFiles) {
          const full = path.join(ROOT, rel);
          assert.ok(fs.existsSync(full), `Expected module ${rel} to exist`);
          const lines = fs.readFileSync(full, 'utf8').split('\n').length;
          assert.ok(lines <= 500, `${rel} exceeds 500-line limit (${lines} lines)`);
        }

        const aiDir = path.join(ROOT, 'js/ai');
        for (const file of fs.readdirSync(aiDir).filter((f) => f.endsWith('.js'))) {
          const src = fs.readFileSync(path.join(aiDir, file), 'utf8');
          assert.ok(!/\bstemTutor\b/.test(src), `Dead stemTutor reference still found in js/ai/${file}`);
          assert.ok(!/\bstudio\.tutor\b/.test(src), `Dead studio.tutor reference still found in js/ai/${file}`);
          assert.ok(!/\bstartWakeMode\b/.test(src), `Removed startWakeMode reference still found in js/ai/${file}`);
          assert.ok(!/settings-wake-listen/.test(src), `Removed settings-wake-listen checkbox still found in js/ai/${file}`);
        }

        const bridgeSrc = fs.readFileSync(path.join(ROOT, 'js/ai/agent-tool-bridge.js'), 'utf8');
        assert.ok(
          !/^import\s+[\s\S]*?from\s+['"]\.\/agent-orchestrator\.js['"]/m.test(bridgeSrc),
          'agent-tool-bridge.js must not statically import agent-orchestrator.js (no circular ESM cycle)',
        );
      },
    },
  ];
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname);
if (isMain) {
  const probes = createTrack434Probes();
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
  console.log(`\nSUMMARY (4.3.4): total=${probes.length} PASS=${pass} FAIL=${fail}`);
  if (fail > 0) process.exit(1);
}

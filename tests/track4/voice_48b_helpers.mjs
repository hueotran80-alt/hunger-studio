/**
 * Track 4.8B Real Production Scene + CommandRegistry + AgentAPI + LiveVoiceCoordinator Test Harness.
 * Supports dependency injection (`deps`) for causal ESM mutation testing.
 */
import * as THREE from 'three';
import { SceneManager } from '../../js/core/scene-manager.js';
import { CommandRegistry } from '../../js/core/command-registry.js';
import { createAgent as defaultCreateAgent } from '../../js/agent/agent-api.js';
import { syncAgentToolsToRegistry } from '../../js/agent/agent-registry-sync.js';
import { RapidStudio } from '../../js/scripting/rapid-api.js';
import * as audioIoDefault from '../../js/ai/voice/audio-io.js';
import * as geminiLiveDefault from '../../js/ai/voice/gemini-live.js';
import * as dispatcherDefault from '../../js/ai/voice/voice-tool-dispatcher.js';
import * as coordinatorDefault from '../../js/ai/voice/voice-coordinator.js';
import * as approvalDefault from '../../js/ai/voice/voice-approval-authority.js';
import * as planMgrDefault from '../../js/ai/voice/voice-plan-manager.js';
import * as previewDefault from '../../js/ai/voice/voice-preview.js';
import * as historyDefault from '../../js/ai/voice/voice-turn-history.js';
import * as specsDefault from '../../js/ai/voice/voice-action-specs.js';
import * as execDefault from '../../js/ai/voice/voice-plan-executor.js';
import { withDomStubs } from './test_helpers.mjs';
import {
  makeFakeWsHarness,
  makeFakeMicAudioHarness,
  makeFakeCopilot,
  okMintFetch,
} from '../test_track48a_session_and_tools.mjs';

export async function makeHost48b(deps = {}, options = {}) {
  const createAgent = deps.agentApiMod?.createAgent || defaultCreateAgent;
  const audioMod = deps.audioMod || audioIoDefault;
  const liveMod = deps.liveMod || geminiLiveDefault;
  const dispMod = deps.dispMod || dispatcherDefault;
  const coordMod = deps.coordMod || coordinatorDefault;
  const approvalMod = deps.approvalMod || approvalDefault;
  const planMgrMod = deps.planMgrMod || planMgrDefault;
  const previewMod = deps.previewMod || previewDefault;
  const historyMod = deps.historyMod || historyDefault;
  const specsMod = deps.specsMod || specsDefault;
  const execMod = deps.execMod || execDefault;

  const scene = new THREE.Scene();
  const sm = new SceneManager(scene);
  const camera = new THREE.PerspectiveCamera(45, 1.33, 0.1, 100);
  camera.name = 'MainCam';
  camera.position.set(0, 2, 6);
  const target = new THREE.Vector3(0, 0, 0);
  const engine = {
    scene, camera, sceneManager: sm,
    controls: { target, update: () => camera.lookAt(target) },
    transformControls: { object: null, detach() {} },
    markShadowDirty() {}, requestRender() {}, focusOnObject() {},
    renderer: {
      domElement: { width: 512, height: 512 }, autoClear: true, render() {},
      capabilities: { maxTextureSize: 4096 },
      info: { render: { drawCalls: 1, triangles: 12 }, memory: { textures: 0 } },
    },
  };
  const studio = new RapidStudio({ scene, camera, sceneManager: sm, engine, THREE });
  sm.studio = studio;
  const app = { sceneManager: sm, engine, currentShadingMode: 'rendered', studio };
  const uiConfirmCalls = [];
  const windowConfirmCalls = [];

  const initialMeshes = {};
  if (options.withCube !== false) {
    const cube = new THREE.Mesh(
      new THREE.BoxGeometry(1, 1, 1),
      new THREE.MeshStandardMaterial({ color: 0x8899aa, roughness: 0.5, metalness: 0.1 }),
    );
    cube.name = 'ExistingCube';
    cube.position.set(0, 0.5, 0);
    sm.addObject(cube, null, false, false);
    initialMeshes.cube = cube;
  }
  if (options.withSecondBox) {
    const box2 = new THREE.Mesh(
      new THREE.BoxGeometry(1, 1, 1),
      new THREE.MeshStandardMaterial({ color: 0x336699, roughness: 0.4, metalness: 0.2 }),
    );
    box2.name = 'ExistingCube_2';
    box2.position.set(3, 0.5, 0);
    sm.addObject(box2, null, false, false);
    initialMeshes.box2 = box2;
  }
  sm.undoStack.length = 0;
  sm.redoStack.length = 0;

  let uiConfirmImpl = options.uiConfirmImpl || (async (msg) => {
    uiConfirmCalls.push(msg);
    return false;
  });

  const registry = new CommandRegistry({ sceneManager: sm });
  const agent = await withDomStubs(async () => {
    const ag = await createAgent(app);
    ag._tx.ctx.ui.confirm = (msg) => uiConfirmImpl(msg);
    await syncAgentToolsToRegistry({ commandRegistry: registry, sceneManager: sm, agent: ag });
    return ag;
  });

  const wsHarness = makeFakeWsHarness();
  const audioHarness = makeFakeMicAudioHarness(audioMod.VoiceAudioPipeline);
  const copilot = makeFakeCopilot(undefined, {
    autoRunCode: options.autoRunCode !== false,
    ...(options.copilotSettings || {}),
  });
  copilot.commandRegistry = registry;
  copilot.studio = { engine, sceneManager: sm };

  const transcripts = [];
  const states = [];
  let nowVal = options.startTime || 1_000_000;
  const nowFn = options.useRealClock ? () => Date.now() : () => nowVal;

  const click = Symbol();
  const coord = new coordMod.LiveVoiceCoordinator({
    copilot,
    commandRegistry: registry,
    agent,
    fetchImpl: okMintFetch(),
    audioFactory: audioHarness.factory,
    clientFactory: (opts) => new liveMod.GeminiLiveClient({ ...opts, wsFactory: wsHarness.wsFactory }),
    dispatcherFactory: (opts) => dispMod.createVoiceToolDispatcher(opts),
    previewManager: new previewMod.VoicePreviewManager(),
    isConfirmationClick: (ev) => ev === click,
    turnHistory: new historyMod.VoiceTurnHistory(),
    planManager: new planMgrMod.VoicePlanManager({
      nowFn,
      onDriftDetected: (drift) => coord._handleExternalDrift(drift),
      onExpired: plan => coord._handlePlanExpired(plan),
    }),
    nowFn,
    planTtlMs: options.planTtlMs || 30_000,
    destructiveTtlMs: options.destructiveTtlMs || 15_000,
    inactivityMs: 600_000,
    onTranscriptEntry: (e) => transcripts.push(e),
    onStateChange: (s) => states.push(s),
  });

  const getCubeId = () => initialMeshes.cube?.userData?.agentId || null;
  const getBox2Id = () => initialMeshes.box2?.userData?.agentId || null;

  async function start(actionMode = 'actions') {
    const p = coord.startSession({ actionMode });
    for (let i = 0; i < 40 && wsHarness.sockets.length === 0; i += 1) await tick(2);
    const ws = wsHarness.sockets.at(-1);
    ws.openAndReady();
    const res = await p;
    return { res, ws };
  }

  function emitToolCall(ws, calls) {
    ws.emit('message', { data: JSON.stringify({ toolCall: { functionCalls: calls } }) });
  }

  function emitTurnComplete(ws) {
    ws.emit('message', { data: JSON.stringify({ serverContent: { turnComplete: true } }) });
  }

  function emitOutputTranscript(ws, text) {
    ws.emit('message', { data: JSON.stringify({ serverContent: { outputTranscription: { text } } }) });
  }

  function emitInputTranscript(ws, text, finished = true) {
    const payload = { text };
    if (finished !== null && finished !== undefined) payload.finished = finished;
    ws.emit('message', { data: JSON.stringify({ serverContent: { inputTranscription: payload } }) });
  }

  function emitInterrupted(ws) {
    ws.emit('message', { data: JSON.stringify({ serverContent: { interrupted: true } }) });
  }

  function emitToolCancellation(ws, ids) {
    ws.emit('message', { data: JSON.stringify({ toolCallCancellation: { ids } }) });
  }

  function lastToolResponses(ws) {
    return ws.sent.filter((m) => m.toolResponse).flatMap((m) => m.toolResponse.functionResponses || []);
  }

  return {
    sm, engine, agent, registry, copilot, coord, wsHarness, audioHarness,
    initialMeshes, getCubeId, getBox2Id, transcripts, states,
    uiConfirmCalls, windowConfirmCalls,
    setUiConfirm: (fn) => { uiConfirmImpl = fn; },
    advanceTime: (ms) => { nowVal += ms; },
    confirm: () => coord.confirmPendingPlan({ event: click, challenge: coord.planManager.activePlan?.challenge }),
    start, emitToolCall, emitTurnComplete, emitOutputTranscript, emitInputTranscript,
    emitInterrupted, emitToolCancellation, lastToolResponses,
    mods: { audioMod, liveMod, dispMod, coordMod, approvalMod, planMgrMod, previewMod, historyMod, specsMod, execMod },
  };
}

export function tick(ms = 10) {
  return new Promise((r) => setTimeout(r, ms));
}

export async function waitFor(predicate, timeoutMs = 1500) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (predicate()) return true;
    await tick(5);
  }
  return Boolean(predicate());
}

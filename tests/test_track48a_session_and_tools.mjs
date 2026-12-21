/**
 * Track 4.8A Session Lifecycle, Gemini Live Protocol, Read-Only Tool Dispatch & Scene Grounding Probes.
 * Exported via createTrack48aProbes(deps) so test_track48a_mutation_gate.mjs runs identical assertions.
 */
import assert from 'node:assert/strict';
import * as THREE from 'three';
import { CommandRegistry } from '../js/core/command-registry.js';
import { createAgent } from '../js/agent/agent-api.js';
import { syncAgentToolsToRegistry } from '../js/agent/agent-registry-sync.js';
import { VoiceWakeCoordinator } from '../js/ai/voice-wake-router.js';
import * as audioIoDefault from '../js/ai/voice/audio-io.js';
import * as geminiLiveDefault from '../js/ai/voice/gemini-live.js';
import * as dispatcherDefault from '../js/ai/voice/voice-tool-dispatcher.js';
import * as coordinatorDefault from '../js/ai/voice/voice-coordinator.js';
import { makeSceneFixture, withDomStubs } from './track4/test_helpers.mjs';

const FAKE_BYOK = 'AIzaSyFakeByokLongLivedKey_48A_Test';
const FAKE_EPHEM = 'auth_tokens/ephem_48a_001';
const WS_BASE = 'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContentConstrained';

function makePcmChunkB64(samples = 480) {
  const arr = new Int16Array(samples);
  for (let i = 0; i < samples; i += 1) arr[i] = Math.round(12000 * Math.sin((2 * Math.PI * 440 * i) / 24000));
  return Buffer.from(arr.buffer).toString('base64');
}

export function makeFakeWsHarness() {
  const sockets = [];
  const wsFactory = (url) => {
    const listeners = new Map();
    const sent = [];
    const ws = {
      url,
      readyState: 0,
      binaryType: 'arraybuffer',
      sent,
      closed: false,
      addEventListener(type, fn) { if (!listeners.has(type)) listeners.set(type, new Set()); listeners.get(type).add(fn); },
      send(raw) { sent.push(JSON.parse(raw)); },
      close(code = 1000, reason = '') { this.closed = true; this.readyState = 3; this.emit('close', { code, reason }); },
      emit(type, ev = {}) { for (const fn of [...(listeners.get(type) || [])]) fn(ev); },
      openAndReady() { this.readyState = 1; this.emit('open'); this.emit('message', { data: JSON.stringify({ setupComplete: {} }) }); },
    };
    sockets.push(ws);
    return ws;
  };
  return { sockets, wsFactory };
}

export function makeFakeMicAudioHarness(VoiceAudioPipelineClass, { deferred = false } = {}) {
  const tracks = [];
  const audioContexts = [];
  let pendingResolve = null;
  let getUserMediaCalls = 0;
  let workletPort = null;
  const mediaDevices = {
    getUserMedia() {
      getUserMediaCalls += 1;
      const track = {
        readyState: 'live', enabled: true, stopped: false, label: `Mic_${getUserMediaCalls}`,
        stop() { this.stopped = true; this.readyState = 'ended'; },
        addEventListener() {}, removeEventListener() {},
      };
      tracks.push(track);
      const stream = { getTracks: () => [track], getAudioTracks: () => [track] };
      if (deferred) return new Promise((r) => { pendingResolve = () => r(stream); });
      return Promise.resolve(stream);
    },
  };
  const audioContextFactory = (opts = {}) => {
    const sources = [];
    const ctx = {
      sampleRate: opts.sampleRate || 48000,
      state: 'running',
      currentTime: 0,
      destination: {},
      sources,
      resume: async () => {},
      close: async () => { ctx.state = 'closed'; },
      audioWorklet: { addModule: async () => {} },
      createMediaStreamSource: () => ({ connect() {}, disconnect() {} }),
      createBuffer: (c, l, r) => {
        const d = new Float32Array(l);
        return { numberOfChannels: c, length: l, sampleRate: r, getChannelData: () => d };
      },
      createBufferSource: () => {
        const s = { buffer: null, onended: null, stopped: false, disconnected: false, connect() {}, disconnect() { s.disconnected = true; }, start() {}, stop() { s.stopped = true; } };
        sources.push(s);
        return s;
      },
    };
    audioContexts.push(ctx);
    return ctx;
  };
  const factory = (opts) => new VoiceAudioPipelineClass({
    ...opts, mediaDevices, audioContextFactory,
    workletNodeFactory: () => ({ port: (workletPort = { postMessage() {}, onmessage: null }), disconnect() {} }),
  });
  return {
    factory, tracks, audioContexts, getUserMediaCalls: () => getUserMediaCalls,
    resolveDeferred: () => pendingResolve?.(),
    emitFrame: (pcm, rms = 0.25) => workletPort?.onmessage?.({ data: { type: "frame", pcm, rms, samples: 320, sampleRate: 16000 } }),
  };
}

export function makeFakeCopilot(byokKey = FAKE_BYOK, extraSettings = {}) {
  let key = byokKey;
  return {
    settings: { provider: 'gemini', voiceLang: 'vi-VN', voiceLiveModel: 'gemini-4-live', voiceName: 'Kore', autoRunCode: true, ...extraSettings },
    setKey(next) { key = next; },
    _createTurnExecutionPlan() {
      if (!key) return { authMode: 'managed', credentialRef: null };
      let refRevoked = false;
      return {
        authMode: 'byok', provider: 'gemini',
        credentialRef: { readKey: () => (refRevoked ? null : key), revoke: () => { refRevoked = true; } },
      };
    },
  };
}

export function okMintFetch(token = FAKE_EPHEM) {
  return async () => ({
    ok: true, status: 200, type: 'basic',
    json: async () => ({
      success: true, provider: 'gemini', model: 'gemini-4-live', ephemeralToken: token,
      wsBaseUrl: WS_BASE, audioInputRateHz: 16000, audioOutputRateHz: 24000, voice: 'Kore', lang: 'vi-VN', billedCredits: 0,
    }),
  });
}

async function makeRealSceneAgent() {
  const fx = makeSceneFixture();
  const floor = new THREE.Mesh(new THREE.BoxGeometry(10, 0.2, 10), new THREE.MeshStandardMaterial());
  floor.name = 'Floor'; floor.position.set(0, -0.1, 0);
  const floater = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial());
  floater.name = 'FloatBox'; floater.position.set(3, 2.5, 0);
  fx.sm.addObject(floor, null, false, false);
  fx.sm.addObject(floater, null, false, false);
  const reg = new CommandRegistry({ sceneManager: fx.sm });
  const agent = await createAgent(fx.app);
  await syncAgentToolsToRegistry({ commandRegistry: reg, sceneManager: fx.sm, agent });
  return { fx, floor, floater, reg, agent };
}

export function createTrack48aProbes(deps = {}) {
  const audioMod = deps.audioMod || audioIoDefault;
  const liveMod = deps.liveMod || geminiLiveDefault;
  const dispMod = deps.dispMod || dispatcherDefault;
  const coordMod = deps.coordMod || coordinatorDefault;

  return [
    {
      id: 'V48A-01',
      async run() {
        assert.throws(
          () => liveMod.buildGeminiLiveWsUrl({ wsBaseUrl: WS_BASE, ephemeralToken: FAKE_BYOK, forbiddenSecrets: [FAKE_BYOK] }),
          /API key|E_SECRET_IN_WS_URL/,
          'buildGeminiLiveWsUrl must reject long-lived API key in WebSocket URL',
        );
        const copilot = makeFakeCopilot(FAKE_BYOK);
        const transcripts = [];
        const mic = makeFakeMicAudioHarness(audioMod.VoiceAudioPipeline);
        const wsH = makeFakeWsHarness();
        const coord = new coordMod.LiveVoiceCoordinator({
          copilot, fetchImpl: okMintFetch(FAKE_BYOK), audioFactory: mic.factory,
          clientFactory: (opts) => new liveMod.GeminiLiveClient({ ...opts, wsFactory: wsH.wsFactory }),
          onTranscriptEntry: (e) => transcripts.push(e),
        });
        const badRes = await coord.startSession();
        assert.equal(badRes.ok, false, 'Coordinator must refuse server token matching raw BYOK key');
        assert.equal(wsH.sockets.length, 0, 'WebSocket must not open when token equals BYOK key');
        assert.equal(JSON.stringify(transcripts).includes(FAKE_BYOK), false);
        assert.equal(JSON.stringify(coord.getSnapshot()).includes(FAKE_BYOK), false);
        coord.dispose();
      },
    },
    {
      id: 'V48A-02',
      async run() {
        const mic = makeFakeMicAudioHarness(audioMod.VoiceAudioPipeline);
        const wsH = makeFakeWsHarness();
        let fetchCount = 0;
        const ptt = new VoiceWakeCoordinator({ recognitionFactory: () => ({ start() {}, stop() {}, abort() {} }) });
        assert.equal(ptt.armAutoStartOnGesture(), false, '4.3.4 PTT must never arm background mic listeners');
        const copilot = makeFakeCopilot(FAKE_BYOK);
        const coord = new coordMod.LiveVoiceCoordinator({
          copilot, pttCoordinator: ptt, fetchImpl: async () => { fetchCount += 1; return okMintFetch()(); },
          audioFactory: mic.factory, clientFactory: (opts) => new liveMod.GeminiLiveClient({ ...opts, wsFactory: wsH.wsFactory }),
          sceneContextFn: () => 'Scene empty',
        });
        await new Promise((r) => setTimeout(r, 15));
        assert.equal(mic.getUserMediaCalls(), 0, 'Live Voice must NOT auto-start microphone on init');
        assert.equal(fetchCount, 0, 'Live Voice must NOT mint tokens before user gesture');
        assert.equal(wsH.sockets.length, 0, 'Live Voice must NOT open WebSocket before user gesture');
        coord.dispose();
        ptt.dispose();
      },
    },
    {
      id: 'V48A-03',
      async run() {
        // Late mic grant after endSession() must stop track immediately
        const deferredMic = makeFakeMicAudioHarness(audioMod.VoiceAudioPipeline, { deferred: true });
        const wsH = makeFakeWsHarness();
        const coord = new coordMod.LiveVoiceCoordinator({
          copilot: makeFakeCopilot(FAKE_BYOK), fetchImpl: okMintFetch(), audioFactory: deferredMic.factory,
          clientFactory: (opts) => new liveMod.GeminiLiveClient({ ...opts, wsFactory: wsH.wsFactory }), sceneContextFn: () => 'Scene ok',
        });
        const p = coord.startSession();
        await new Promise((r) => setTimeout(r, 10));
        coord.endSession();
        deferredMic.resolveDeferred();
        const res = await p;
        assert.equal(res.ok, false);
        assert.equal(deferredMic.tracks[0]?.stopped, true, 'Late granted microphone track must be stopped after End Voice');
        assert.equal(wsH.sockets.length, 0);

        // Full session cleanup after ready
        const mic2 = makeFakeMicAudioHarness(audioMod.VoiceAudioPipeline);
        const wsH2 = makeFakeWsHarness();
        const coord2 = new coordMod.LiveVoiceCoordinator({
          copilot: makeFakeCopilot(FAKE_BYOK), fetchImpl: okMintFetch(), audioFactory: mic2.factory,
          clientFactory: (opts) => new liveMod.GeminiLiveClient({ ...opts, wsFactory: wsH2.wsFactory }), sceneContextFn: () => 'Scene ok',
        });
        const sp = coord2.startSession();
        await new Promise((r) => setTimeout(r, 10));
        wsH2.sockets[0].openAndReady();
        const started = await sp;
        assert.equal(started.ok, true);
        coord2.endSession();
        assert.equal(mic2.tracks[0].stopped, true, 'End Voice must stop microphone track');
        assert.equal(wsH2.sockets[0].closed, true, 'End Voice must close WebSocket');
        assert.equal(coord2.phase, 'idle');
      },
    },
    {
      id: 'V48A-04',
      async run() {
        const mic = makeFakeMicAudioHarness(audioMod.VoiceAudioPipeline);
        const wsH = makeFakeWsHarness();
        const coord = new coordMod.LiveVoiceCoordinator({
          copilot: makeFakeCopilot(FAKE_BYOK), fetchImpl: okMintFetch(), audioFactory: mic.factory,
          clientFactory: (opts) => new liveMod.GeminiLiveClient({ ...opts, wsFactory: wsH.wsFactory }), sceneContextFn: () => 'Scene ok',
        });
        const sp = coord.startSession();
        await new Promise((r) => setTimeout(r, 10));
        const ws = wsH.sockets[0];
        ws.openAndReady();
        await sp;

        const chunk = makePcmChunkB64(480);
        ws.emit('message', { data: JSON.stringify({ serverContent: { modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: chunk } }] } } }) });
        assert.equal(coord.stats.pcmChunksPlayed, 1);
        const pbCtx = mic.audioContexts[1];
        assert.equal(pbCtx.sources.length, 1);

        // Interruption (barge-in) must flush playback immediately
        ws.emit('message', { data: JSON.stringify({ serverContent: { interrupted: true } }) });
        assert.equal(pbCtx.sources[0].stopped, true, 'Interrupted turn must stop active audio source');
        assert.equal(pbCtx.sources[0].disconnected, true, 'Interrupted turn must disconnect audio source');
        assert.equal(coord.stats.bargeIns, 1);

        // Stop Turn must suppress trailing audio until turnComplete
        ws.emit('message', { data: JSON.stringify({ serverContent: { modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: chunk } }] } } }) });
        assert.equal(coord.stats.pcmChunksPlayed, 2);
        coord.stopTurn();
        ws.emit('message', { data: JSON.stringify({ serverContent: { modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: chunk } }] } } }) });
        assert.equal(coord.stats.pcmChunksPlayed, 2, 'Trailing audio after Stop must be suppressed');
        ws.emit('message', { data: JSON.stringify({ serverContent: { turnComplete: true } }) });
        ws.emit('message', { data: JSON.stringify({ serverContent: { modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: chunk } }] } } }) });
        assert.equal(coord.stats.pcmChunksPlayed, 3, 'New turn after turnComplete must play audio normally');
        coord.dispose();
      },
    },
    {
      id: 'V48A-05',
      async run() {
        // Stop A -> B -> stale A -> C isolation + PTT mutex + credential race
        const mic = makeFakeMicAudioHarness(audioMod.VoiceAudioPipeline);
        const wsH = makeFakeWsHarness();
        const ptt = new VoiceWakeCoordinator({ recognitionFactory: () => ({ start() {}, stop() {}, abort() {} }) });
        const copilot = makeFakeCopilot(FAKE_BYOK);
        const capturedHandlers = [];
        const coord = new coordMod.LiveVoiceCoordinator({
          copilot, pttCoordinator: ptt, fetchImpl: okMintFetch(), audioFactory: mic.factory,
          clientFactory: (opts) => { capturedHandlers.push(opts.handlers); return new liveMod.GeminiLiveClient({ ...opts, wsFactory: wsH.wsFactory }); }, sceneContextFn: () => 'Scene ok',
        });
        ptt.setBeforeStartHook(() => coord.endSession());

        // Start A
        const pA = coord.startSession();
        await new Promise((r) => setTimeout(r, 10));
        const wsA = wsH.sockets[0];
        wsA.openAndReady();
        await pA;
        // Double-start blocked
        const dup = await coord.startSession();
        assert.equal(dup.ok, false);
        assert.equal(dup.code, 'E_BUSY');
        coord.endSession();

        // Start B
        const pB = coord.startSession();
        await new Promise((r) => setTimeout(r, 10));
        const wsB = wsH.sockets[1];
        wsB.openAndReady();
        await pB;

        // Stale A events must NEVER leak into B (both WS layer and coordinator session-epoch layer)
        wsA.emit('message', { data: JSON.stringify({ serverContent: { outputTranscription: { text: 'STALE_FROM_A' } } }) });
        wsA.emit('message', { data: JSON.stringify({ serverContent: { modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: makePcmChunkB64(240) } }] } } }) });
        capturedHandlers[0]?.onOutputTranscript?.({ text: 'STALE_FROM_A' });
        assert.equal(coord.getSnapshot().lastAssistantTranscript.includes('STALE_FROM_A'), false, 'Stale callback from session A must not pollute session B');
        assert.equal(coord.stats.pcmChunksPlayed, 0, 'Stale audio from session A must not play during session B');
        assert.equal(coord.phase, 'listening');

        // PTT start stops Live B (mutex)
        ptt.startPtt();
        assert.equal(coord.phase, 'idle', 'Starting PTT must end active Live Voice session');
        assert.equal(ptt.getSnapshot().isActive, true);
        // Live C stops PTT (mutex)
        const pC = coord.startSession();
        await new Promise((r) => setTimeout(r, 10));
        assert.equal(ptt.getSnapshot().isActive, false, 'Starting Live Voice must stop active PTT session');
        wsH.sockets[2].openAndReady();
        await pC;
        assert.equal(coord.isActive, true);
        // Credential rotation closes C
        coord.handleCredentialChange('gemini');
        assert.equal(coord.phase, 'error');
        assert.equal(coord.getSnapshot().error?.code, 'E_BYOK_REVOKED');
        coord.dispose();
        ptt.dispose();
      },
    },
    {
      id: 'V48A-06',
      async run() {
        await withDomStubs(async () => {
          const { fx, floater, reg, agent } = await makeRealSceneAgent();
          let llmCalls = 0;
          const copilot = {
            ...makeFakeCopilot(FAKE_BYOK, { autoRunCode: true }),
            _callProxyAPI: () => { llmCalls += 1; throw new Error('Must NOT trigger second LLM call'); },
          };
          const calls = [];
          const invoke = reg.invokeTool.bind(reg);
          reg.invokeTool = (id,args,ctx) => {
            calls.push({id,readOnly:ctx?.readOnly});
            return invoke(id,args,ctx);
          };
          const disp = dispMod.createVoiceToolDispatcher({ copilot, commandRegistry: reg, agent });
          const decls = disp.getDeclarations();
          const names = decls.map((d) => d.name).sort();
          assert.deepEqual(names, ['diag_framing', 'diag_intel', 'diag_spatial', 'docs_search', 'scene_find', 'scene_info']);

          const undoBefore = fx.sm.undoStack.length;
          const childBefore = fx.sm.scene.children.length;

          // Mutation / destructive / exec / undo MUST be blocked even when autoRunCode=true
          for (const badName of ['scene.clear', 'scene.rename', 'cad.primitive', 'undo', 'exec', 'studio_call_tool']) {
            const blocked = await disp.dispatchOne({ id: `bad_${badName}`, name: badName, args: {} });
            assert.equal(blocked.response.ok, false, `Mutating tool ${badName} must be blocked in read-only Voice 4.8A`);
            assert.equal(blocked.response.error.code, 'E_PERMISSION');
          }

          assert.deepEqual(calls, []);
          // Real read-only queries work & produce zero side effects
          const sp = await disp.dispatchOne({ id: 'sp_1', name: 'diag_spatial', args: {} });
          assert.equal(sp.response.ok, true);
          assert.deepEqual(calls[0], {id:'diag.spatial',readOnly:true});
          const fObj = sp.response.data.objects.find((o) => o.name === 'FloatBox');
          assert.equal(fObj?.supportStatus, 'floating');
          const fr = await disp.dispatchOne({ id: 'fr_1', name: 'diag_framing', args: {} });
          assert.equal(fr.response.ok, true);
          const found = await disp.dispatchOne({ id: 'fi_1', name: 'scene_find', args: { name: 'Float' } });
          assert.equal(found.response.ok, true);
          assert.equal(found.response.data.length, 1);
          assert.equal(found.response.data[0].agentId, floater.userData.agentId);
          for (const [name,args] of [['scene_info',{agentId:floater.userData.agentId}],['diag_intel',{}],['docs_search',{query:'mesh'}]]) {
            const response = await disp.dispatchOne({id:name,name,args});
            assert.equal(response.response.ok,true,name);
            assert.ok(response.response.data != null,name);
          }
          assert.equal(new Set(calls.map(c=>c.id)).size,6);
          assert.ok(calls.every(c=>c.readOnly === true));
          assert.equal(llmCalls, 0, 'Voice tool call must never trigger second LLM request');
          assert.equal(fx.sm.undoStack.length, undoBefore, 'Read-only voice queries must not mutate undoStack');
          assert.equal(fx.sm.scene.children.length, childBefore, 'Read-only voice queries must not add/remove scene nodes');

          // Payload truncation honors incomplete metadata without injecting strings into arrays
          const big = dispMod.serializeVoiceToolPayload({ ok: true, objects: Array.from({ length: 400 }, (_, i) => ({ id: i, name: `Mesh_${i}_${'x'.repeat(60)}` })) }, { maxBytes: 2048 });
          assert.equal(big.incomplete, true);
          assert.equal(big.truncated, true);
          assert.ok(big.omittedCounts.objects > 0);
          assert.ok(big.objects.every((item) => typeof item === 'object' && item !== null), 'Must never inject strings into object arrays');
        });
      },
    },
    {
      id: 'V48A-07',
      async run() {
        let execCount = 0;
        let resolveSlow;
        const slowExec = {
          execute: async ({ tool }, { signal }) => {
            execCount += 1;
            if (tool === 'diag.spatial') {
              return new Promise((resolve) => {
                resolveSlow = () => resolve({ ok: true, data: { done: true } });
                signal?.addEventListener?.('abort', () => resolve({ ok: false, error: { code: 'E_ABORTED' } }), { once: true });
              });
            }
            return { ok: true, data: { quick: true } };
          },
        };
        const disp = dispMod.createVoiceToolDispatcher({ executor: slowExec, copilot: makeFakeCopilot() });
        const d1 = await disp.dispatchOne({ id: 'dup_1', name: 'scene_find', args: {} });
        const d2 = await disp.dispatchOne({ id: 'dup_1', name: 'scene_find', args: {} });
        assert.equal(d1.response.ok, true);
        assert.equal(d2.skipped, true, 'Duplicate functionCall ID must execute exactly once (skipped)');
        assert.equal(d2.duplicate, true, 'Duplicate functionCall ID must set duplicate: true');
        assert.equal(execCount, 1, 'Duplicate functionCall ID must execute exactly once');

        const slowP = disp.dispatchOne({ id: 'c_slow', name: 'diag_spatial', args: {} });
        const fastP = disp.dispatchOne({ id: 'c_fast', name: 'scene_find', args: {} });
        const cancelledCount = disp.cancelCallIds(['c_slow']);
        assert.equal(cancelledCount, 1);
        const [slowRes, fastRes] = await Promise.all([slowP, fastP]);
        assert.equal(slowRes.skipped, true);
        assert.equal(slowRes.cancelled, true);
        assert.equal(fastRes.response.ok, true, 'Sibling non-cancelled call must finish normally');
        resolveSlow?.();
      },
    },
    {
      id: 'V48A-08',
      async run() {
        let ctxText = 'Scene: Box_A selected';
        const mic = makeFakeMicAudioHarness(audioMod.VoiceAudioPipeline);
        const wsH = makeFakeWsHarness();
        const coord = new coordMod.LiveVoiceCoordinator({
          copilot: makeFakeCopilot(FAKE_BYOK), fetchImpl: okMintFetch(), audioFactory: mic.factory,
          clientFactory: (opts) => new liveMod.GeminiLiveClient({ ...opts, wsFactory: wsH.wsFactory, maxReconnects: 1 }),
          sceneContextFn: () => ctxText, inactivityMs: 250,
        });
        const sp = coord.startSession();
        await new Promise((r) => setTimeout(r, 10));
        const ws1 = wsH.sockets[0];
        ws1.openAndReady();
        await sp;

        // Resumption handle + dynamic scene context update between turns
        ws1.emit('message', { data: JSON.stringify({ sessionResumptionUpdate: { resumable: true, newHandle: 'handle_mem_only_1' } }) });
        ctxText = 'Scene: Sphere_B selected';
        ws1.emit('message', { data: JSON.stringify({ serverContent: { turnComplete: true } }) });
        const ctxMsg = ws1.sent.find((m) => m.clientContent?.turnComplete === false);
        assert.ok(ctxMsg && JSON.stringify(ctxMsg).includes('Sphere_B'), 'Turn boundary must send updated live scene context');

        // GoAway triggers bounded reconnect using in-memory resumption handle
        ws1.emit('message', { data: JSON.stringify({ goAway: { timeLeft: '1s' } }) });
        await new Promise((r) => setTimeout(r, 280));
        assert.equal(wsH.sockets.length, 2, 'goAway must reconnect with resumption handle');
        assert.equal(wsH.sockets[1].sent.length, 0);
        wsH.sockets[1].openAndReady();
        assert.equal(wsH.sockets[1].sent[0]?.setup?.sessionResumption?.handle, 'handle_mem_only_1');

        // Inactivity auto-closes cleanly with zero fake silent PCM keepalive
        await new Promise((r) => setTimeout(r, 320));
        assert.equal(coord.phase, 'error');
        assert.equal(coord.getSnapshot().error?.code, 'E_INACTIVITY');
        assert.equal(wsH.sockets[1].closed, true);
        assert.equal(coord.stats.pcmFramesSent, 0, 'Must never send fake silent PCM keepalive');
        coord.dispose();
      },
    },
  ];
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const probes = createTrack48aProbes();
  for (const probe of probes) {
    await probe.run();
    console.log(`PASS  ${probe.id}`);
  }
  console.log(`\nok   Track 4.8A session/protocol/read-only tool suite (${probes.length}/${probes.length})`);
}

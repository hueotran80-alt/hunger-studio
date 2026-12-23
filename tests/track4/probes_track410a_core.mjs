import { createReviewProbes } from './probes_track410a_review.mjs';
/**
 * Track 4.10A — Core Probes (Multi-view Observation, Deterministic Scorecard,
 * Ephemeral Vision Forwarding, Budget Enforcement & Geometry-Only Cancellation).
 * Shared by tests/test_track410a_observation_scorecard.mjs and tests/test_track410a_mutation_gate.mjs.
 */
import assert from 'node:assert/strict';
import * as THREE from 'three';

// Valid 1x1 PNG fixtures (67 bytes, valid magic + IHDR + IDAT + IEND)
export const TINY_PNG_URL = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
export const TINY_PNG_RED_URL = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==';

export function createFloatingAndOutOfFrustumScene() {
  const root = new THREE.Group(); root.name = 'Scene_Collection';
  const floor = new THREE.Mesh(new THREE.BoxGeometry(20, 0.2, 20), new THREE.MeshStandardMaterial({ color: 0x444444 }));
  floor.name = 'Ground_Floor'; floor.position.set(0, -0.1, 0); root.add(floor);
  for (let i = 0; i < 17; i += 1) {
    const m = new THREE.Mesh(new THREE.BoxGeometry(0.5, 0.5, 0.5), new THREE.MeshStandardMaterial({ color: 0xff8800 }));
    m.name = `FloatingCube_${i + 1}`; m.position.set(-8 + i, 2.5, 0); root.add(m);
  }
  const offCam = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial({ color: 0x3399ff }));
  offCam.name = 'OffFrustumCrate'; offCam.position.set(60, 0.5, 0); root.add(offCam);
  const camera = new THREE.PerspectiveCamera(45, 16 / 9, 0.1, 100);
  camera.position.set(0, 3, 12); camera.lookAt(0, 1, 0); camera.updateMatrixWorld(true); camera.updateProjectionMatrix();
  const light = new THREE.DirectionalLight(0xffffff, 1.5); light.position.set(5, 10, 5); root.add(light);
  return { root, camera, floor, offCam };
}

export function createDegenerateAndBoxScene() {
  const root = new THREE.Group(); root.name = 'Scene_Collection';
  const box = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial({ color: 0x88ccff }));
  box.name = 'WatertightBox'; box.position.set(0, 0.5, 0); root.add(box);
  const degGeo = new THREE.BufferGeometry();
  degGeo.setAttribute('position', new THREE.BufferAttribute(new Float32Array([0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 1, 0, 0, 0, 1, 0]), 3));
  const badMesh = new THREE.Mesh(degGeo, new THREE.MeshStandardMaterial({ color: 0xff3333 }));
  badMesh.name = 'DegenerateMesh'; badMesh.position.set(3, 0, 0); root.add(badMesh);
  return { root, box, badMesh };
}

function makeFakeCanvasDom(width = 320, height = 240, fillRgba = [40, 140, 220, 255]) {
  const ctx2d = {
    fillStyle: '#000', strokeStyle: '#000', lineWidth: 1, font: '', textBaseline: 'middle',
    fillRect() {}, strokeRect() {}, clearRect() {}, drawImage() {}, fillText() {}, putImageData() {},
    getImageData(_x, _y, w, h) {
      const data = new Uint8ClampedArray(w * h * 4);
      for (let i = 0; i < w * h; i += 1) {
        const isFg = i % 5 === 0, off = i * 4;
        data[off] = isFg ? fillRgba[0] : 20; data[off + 1] = isFg ? fillRgba[1] : 24;
        data[off + 2] = isFg ? fillRgba[2] : 32; data[off + 3] = 255;
      }
      return { data, width: w, height: h };
    },
  };
  return { width, height, getContext: () => ctx2d, toDataURL: () => TINY_PNG_URL };
}

export function createMockInspectHarness({ throwOnRenderCall = -1, abortOnRenderCall = -1 } = {}) {
  const scene = new THREE.Scene();
  scene.background = new THREE.Color('#223344');
  const mesh = new THREE.Mesh(new THREE.BoxGeometry(2, 2, 2), new THREE.MeshStandardMaterial({ color: 0xff6600 }));
  mesh.name = 'HeroCube'; scene.add(mesh);
  const helper = new THREE.Object3D(); helper.name = 'Blender_3D_Cursor'; helper.visible = true; scene.add(helper);
  const vpGhost = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshBasicMaterial({ color: 0xff00ff }));
  vpGhost.name = 'VoicePreview_Ghost'; vpGhost.userData.isVoicePreview = true; vpGhost.visible = true; scene.add(vpGhost);

  const camera = new THREE.PerspectiveCamera(50, 1.5, 0.25, 500);
  camera.position.set(4, 5, 6); camera.lookAt(0, 0, 0); camera.updateProjectionMatrix(); camera.updateMatrixWorld(true);
  const controls = { target: new THREE.Vector3(1, 2, 3), update() {} };

  const state = {
    viewport: new THREE.Vector4(10, 12, 300, 200), scissor: new THREE.Vector4(10, 12, 300, 200),
    scissorTest: true, renderTarget: { id: 'saved_rt_410a' }, autoClear: false,
    renderCalls: 0, createdCanvases: [], assignCalls: 0,
  };
  const ac = new AbortController();
  const renderer = {
    domElement: { width: 640, height: 480 },
    get autoClear() { return state.autoClear; }, set autoClear(v) { state.autoClear = v; },
    getViewport(out) { out.copy(state.viewport); return out; },
    setViewport(x, y, w, h) { if (x && typeof x === 'object') state.viewport.copy(x); else state.viewport.set(x, y, w, h); },
    getScissor(out) { out.copy(state.scissor); return out; },
    setScissor(x, y, w, h) { if (x && typeof x === 'object') state.scissor.copy(x); else state.scissor.set(x, y, w, h); },
    getScissorTest() { return state.scissorTest; }, setScissorTest(v) { state.scissorTest = Boolean(v); },
    getRenderTarget() { return state.renderTarget; }, setRenderTarget(rt) { state.renderTarget = rt; },
    render() {
      state.renderCalls += 1;
      state.viewport.set(0, 0, 640, 480); state.scissorTest = false; state.renderTarget = null; camera.aspect = 2.5;
      if (state.renderCalls === abortOnRenderCall) ac.abort(Object.assign(new Error('Aborted'), { code: 'E_CANCELLED' }));
      if (state.renderCalls === throwOnRenderCall) throw new Error('Simulated WebGL context error');
    },
  };
  const origDoc = globalThis.document;
  globalThis.document = {
    createElement(tag) {
      if (tag === 'canvas') { const c = makeFakeCanvasDom(); state.createdCanvases.push(c); return c; }
      return {};
    },
  };
  const ctx = {
    app: { engine: { renderer, scene, camera, controls, markShadowDirty() {}, requestRender() {} } },
    sceneManager: { getSelectedObjects: () => [] },
    execCtx: { signal: ac.signal },
    assertActive() { if (ac.signal.aborted) throw Object.assign(new Error('Cancelled'), { code: 'E_CANCELLED' }); },
    scan: () => [mesh], mesh: () => mesh,
    ids: {
      assign(obj) { state.assignCalls += 1; obj.userData.agentId = 'mutated_id'; return 'mutated_id'; },
      getId() { return null; },
    },
  };
  return { ctx, scene, mesh, helper, vpGhost, camera, controls, renderer, state, ac, restoreDoc: () => { globalThis.document = origDoc; } };
}

export function createTrack410aProbes(mods = {}) {
  const {
    computeSceneQualityScorecard,
    formatScorecardForPrompt,
    analyzePanelPixels,
    mapReferenceRoleToView,
    createInspectTools,
    runToolLoop,
    installToolCalling,
    stripImageDataFromObservation,
    extractForwardableObservationImage,
    fitEphemeralVisionHistory,
    AICopilot,
  } = mods;

  return [
    ...createReviewProbes(mods, createMockInspectHarness),
    {
      id: 'OBS-SC-01',
      name: 'Scorecard counts all 17 floating meshes and outOfFrustum without topAnomalies truncation or fabricated off_screen',
      async run() {
        const { root, camera } = createFloatingAndOutOfFrustumScene();
        const beforeIds = [];
        root.traverse((o) => { if (o.isMesh) beforeIds.push(o.userData?.agentId ?? null); });
        const sc = await computeSceneQualityScorecard(root, { camera, viewport: { width: 1280, height: 720 } });
        assert.equal(sc.incomplete, false, 'Scene within budget must have incomplete=false');
        assert.equal(sc.spatial.counts.floating, 17, 'Must count all 17 floating meshes (not capped at 15 topAnomalies)');
        const floatFinding = sc.geometricFindings.find((f) => f.code === 'FLOATING');
        assert.ok(floatFinding, 'Must emit FLOATING geometric finding');
        assert.equal(floatFinding.count, 17, 'FLOATING finding count must be exact 17');
        assert.equal(sc.framing.counts.outOfFrustum, 1, 'Must read exact production framingSummary.outOfFrustum=1');
        const frustumFinding = sc.geometricFindings.find((f) => f.code === 'OUT_OF_FRUSTUM');
        assert.ok(frustumFinding && frustumFinding.count === 1, 'Must emit OUT_OF_FRUSTUM finding even when framing.issues=[]');
        assert.equal(sc.geometricFindings.some((f) => f.code === 'OFF_SCREEN'), false, 'Must NOT fabricate non-existent off_screen code');
        const afterIds = [];
        root.traverse((o) => { if (o.isMesh) afterIds.push(o.userData?.agentId ?? null); });
        assert.deepEqual(afterIds, beforeIds, 'Scorecard must NOT mutate userData.agentId');
      },
    },
    {
      id: 'OBS-SC-02',
      name: 'Scorecard does NOT treat BoxGeometry UV/normal seam openBoundaryEdges=24 as definitive hole, while catching real degenerate tris',
      async run() {
        const { root } = createDegenerateAndBoxScene();
        const sc = await computeSceneQualityScorecard(root, {});
        assert.ok(sc.topology.indexedOpenBoundaryEdges >= 24, `BoxGeometry has 24 indexed seam edges (got ${sc.topology.indexedOpenBoundaryEdges})`);
        assert.equal(sc.geometricFindings.some((f) => f.code === 'OPEN_BOUNDARY_HOLE'), false, 'BoxGeometry seam must NOT be flagged as definitive hole');
        const seamNote = sc.artisticAdvisories.find((a) => a.code === 'INDEXED_OPEN_BOUNDARY_SEAMS');
        assert.ok(seamNote && seamNote.confidence === 'approx' && seamNote.isDefinitiveHole === false, 'Indexed open boundary must be surfaced as approx seam advisory only');
        const degFinding = sc.geometricFindings.find((f) => f.code === 'DEGENERATE_TRIS');
        assert.ok(degFinding && degFinding.count >= 1, 'Real degenerate triangle must be flagged as definitive geometric finding');
        const text = formatScorecardForPrompt(sc);
        assert.ok(text.includes('DEGENERATE_TRIS'), 'Formatted scorecard must surface definitive defect');
      },
    },
    {
      id: 'OBS-SC-03',
      name: 'Scorecard preserves incomplete/uncertainty on tight budget and gates Silhouette IoU by reference role',
      async run() {
        const { root } = createFloatingAndOutOfFrustumScene();
        const capped = await computeSceneQualityScorecard(root, { maxNodes: 5 });
        assert.equal(capped.incomplete, true, 'Tight maxNodes must set incomplete=true');
        assert.ok(capped.truncationReasons.includes('MAX_NODES'), 'Must preserve MAX_NODES truncation reason');
        assert.equal(mapReferenceRoleToView('material_swatch').eligible, false, 'material_swatch must NOT be eligible for silhouette IoU');
        assert.equal(mapReferenceRoleToView('viewport').eligible, false, 'viewport role must NOT be eligible for silhouette IoU');
        assert.equal(mapReferenceRoleToView('blueprint_side_right').az, 90, 'blueprint_side_right must map to az=90');
        assert.equal(mapReferenceRoleToView('blueprint_front').az, 0, 'blueprint_front must map to az=0');
        const scNoRef = await computeSceneQualityScorecard(root, { comparison: { role: 'material_swatch', iouPct: 20 } });
        assert.equal(scNoRef.referenceComparison, null, 'Scorecard must ignore silhouette comparison from ineligible role');
        const scRef = await computeSceneQualityScorecard(root, { comparison: { role: 'blueprint_front', iouPct: 82.5, missingPct: 10, excessPct: 7.5, az: 0, el: 0 } });
        assert.equal(scRef.referenceComparison?.iouPct, 82.5, 'Scorecard must preserve eligible reference silhouette comparison');
      },
    },
    {
      id: 'OBS-CAP-01',
      name: 'analyzePanelPixels catches black/flat panels and accepts real rendered panels',
      async run() {
        const w = 32, h = 32;
        const black = new Uint8ClampedArray(w * h * 4);
        for (let i = 0; i < w * h; i += 1) black[i * 4 + 3] = 255;
        const bRes = analyzePanelPixels(black, w, h);
        assert.equal(bRes.allBlack, true, 'All-black RGBA must flag allBlack=true');
        assert.equal(bRes.blankOrFlat, true, 'All-black RGBA must flag blankOrFlat=true');

        const flatGray = new Uint8ClampedArray(w * h * 4);
        for (let i = 0; i < w * h; i += 1) {
          flatGray[i * 4] = 80; flatGray[i * 4 + 1] = 80; flatGray[i * 4 + 2] = 80; flatGray[i * 4 + 3] = 255;
        }
        const gRes = analyzePanelPixels(flatGray, w, h);
        assert.equal(gRes.allBlack, false, 'Mid-gray must not be allBlack');
        assert.equal(gRes.blankOrFlat, true, 'Uniform flat gray must flag blankOrFlat=true');

        const real = new Uint8ClampedArray(w * h * 4);
        for (let y = 0; y < h; y += 1) {
          for (let x = 0; x < w; x += 1) {
            const off = (y * w + x) * 4;
            const fg = x >= 8 && x < 24 && y >= 8 && y < 24;
            real[off] = fg ? 240 : 22;
            real[off + 1] = fg ? 120 : 26;
            real[off + 2] = fg ? 40 : 34;
            real[off + 3] = 255;
          }
        }
        const rRes = analyzePanelPixels(real, w, h);
        assert.equal(rRes.allBlack, false, 'Real object panel must not be allBlack');
        assert.equal(rRes.blankOrFlat, false, 'Real object panel must not be blankOrFlat');
        assert.ok(rRes.nonBgRatio >= 0.2, `Expected nonBgRatio >= 0.2, got ${rRes.nonBgRatio}`);
      },
    },
    {
      id: 'OBS-CAP-02',
      name: 'agent-inspect restores viewport/scissor/renderTarget/camera.aspect/helpers/VoicePreview on normal, throw, and abort; readOnlyIdentity assigns 0 agentIds',
      async run() {
        for (const mode of ['normal', 'throw', 'abort']) {
          const h = createMockInspectHarness({
            throwOnRenderCall: mode === 'throw' ? 2 : -1,
            abortOnRenderCall: mode === 'abort' ? 2 : -1,
          });
          try {
            const tools = createInspectTools(h.ctx);
            if (mode === 'normal') {
              await assert.rejects(
                () => tools.inspectSheet({ preset: 'overview_2x2' }),
                /Unknown inspectSheet preset/,
                'Public inspectSheet MUST reject internal overview_2x2 preset',
              );
            }
            const runCall = () => tools.inspectSheetInternal(
              { preset: 'overview_2x2', width: 512, height: 512 },
              { includePanelPixelStats: true },
            );
            if (mode === 'normal') {
              const out = await runCall();
              assert.equal(out.panels.length, 4, 'overview_2x2 must render 4 panels');
              assert.ok(out.panels.every((p) => p.pixelStats && p.pixelStats.blankOrFlat === false), 'Each panel must carry valid pixelStats');
              assert.ok(out.framingSpec && Array.isArray(out.framingSpec.center) && out.framingSpec.radius > 0, 'Must return reusable framingSpec');
            } else {
              await assert.rejects(runCall, mode === 'abort' ? /Cancel|Abort/i : /WebGL/);
            }
            assert.deepEqual(h.state.viewport.toArray(), [10, 12, 300, 200], `[${mode}] viewport must be restored in finally`);
            assert.deepEqual(h.state.scissor.toArray(), [10, 12, 300, 200], `[${mode}] scissor must be restored in finally`);
            assert.equal(h.state.scissorTest, true, `[${mode}] scissorTest must be restored in finally`);
            assert.equal(h.state.renderTarget?.id, 'saved_rt_410a', `[${mode}] renderTarget must be restored in finally`);
            assert.equal(h.camera.aspect, 1.5, `[${mode}] camera.aspect must be restored in finally`);
            assert.equal(h.helper.visible, true, `[${mode}] helper visibility must be restored`);
            assert.equal(h.vpGhost.visible, true, `[${mode}] VoicePreview visibility must be restored`);
            assert.equal(h.state.assignCalls, 0, `[${mode}] readOnlyIdentity must NOT call ids.assign`);
            assert.equal(h.mesh.userData.agentId, undefined, `[${mode}] readOnlyIdentity must NOT mutate userData.agentId`);
            assert.ok(h.state.createdCanvases.length >= 2);
            assert.ok(h.state.createdCanvases.every((c) => c.width === 0 && c.height === 0), `[${mode}] temp canvas must be zeroed in finally`);
          } finally {
            h.restoreDoc();
          }
        }
      },
    },
    {
      id: 'OBS-VIS-01',
      name: 'Ephemeral vision forwarding handles both observe.screenshot (string) and observe.inspectSheet (object), ignores other tools, strips base64 from observations/events/errors',
      async run() {
        assert.ok(extractForwardableObservationImage('observe.screenshot', { ok: true, data: TINY_PNG_URL }), 'Must extract string from observe.screenshot');
        assert.ok(extractForwardableObservationImage('observe.inspectSheet', { ok: true, data: { dataUrl: TINY_PNG_RED_URL } }), 'Must extract dataUrl from observe.inspectSheet');
        assert.equal(extractForwardableObservationImage('scene.info', { ok: true, data: TINY_PNG_URL }), null, 'Must reject non-observe tool even if returning data URL');

        const seenRequests = [];
        const events = [];
        let attachedCount = 0;
        let step = 0;
        const loop = await runToolLoop({
          chat: async (messages) => {
            seenRequests.push(JSON.parse(JSON.stringify(messages)));
            step += 1;
            if (step === 1) return '{"tool":"observe.screenshot","args":[{}]}';
            if (step === 2) return '{"tool":"observe.inspectSheet","args":[{"preset":"turnaround"}]}';
            if (step === 3) return '{"tool":"scene.info","args":["obj_1"]}';
            return 'Observed both views cleanly.';
          },
          messages: [{ role: 'system', content: 'sys' }, { role: 'user', content: 'check scene' }],
          catalog: { text: '', defs: new Map() },
          executor: {
            execute: async (call) => {
              if (call.tool === 'observe.screenshot') return { tool: call.tool, ok: true, data: TINY_PNG_URL, error: null };
              if (call.tool === 'observe.inspectSheet') return { tool: call.tool, ok: true, data: { dataUrl: TINY_PNG_RED_URL, preset: 'turnaround', panels: [] }, error: null };
              return { tool: call.tool, ok: true, data: { rawLeak: TINY_PNG_URL }, error: null };
            },
          },
          maxSteps: 6,
          onEvent: (ev) => events.push(ev),
          visionForwarding: {
            enabled: true,
            isAllowed: () => true,
            onImageForwarded: () => { attachedCount += 1; },
          },
        });

        assert.equal(attachedCount, 3, 'Hops 2, 3, and 4 should invoke onImageForwarded while keeping observe slots active');
        const hop2User = seenRequests[1].at(-1);
        assert.ok(Array.isArray(hop2User.content) && hop2User.content.some((p) => p.type === 'image_url' && p.image_url?.url === TINY_PNG_URL), 'Hop 2 must receive observe.screenshot pixel');
        const hop3User = seenRequests[2].at(-1);
        assert.ok(Array.isArray(hop3User.content) && hop3User.content.some((p) => p.type === 'image_url' && p.image_url?.url === TINY_PNG_RED_URL), 'Hop 3 must receive observe.inspectSheet pixel');
        const hop4User = seenRequests[3].at(-1);
        assert.equal(Array.isArray(hop4User.content), false, 'Non-observe tool result must NOT attach image_url part');
        assert.equal(JSON.stringify(loop.observations).includes('data:image/'), false, 'loop.observations must contain 0 raw base64');
        assert.equal(JSON.stringify(events).includes('data:image/'), false, 'onEvent payloads must contain 0 raw base64');

        // Also check E_MAX_STEPS error object contains 0 raw base64
        const fakeCopilot = {
          settings: { provider: 'gemini', geminiModel: 'gemini-3.5-flash-lite', visualCritique: true, autoRunCode: true },
          serverCapabilities: { gemini: true },
          _serverCustomModels: [],
          _conversationEpoch: 1,
          _activeTurnHasImages: false,
          _modelForProvider: () => 'gemini-3.5-flash-lite',
          _callProxyAPI: async () => ({ explanation: '' }),
        };
        await installToolCalling(fakeCopilot, {
          agent: { observe: { screenshot: async () => TINY_PNG_URL } },
          definitions: [{ id: 'observe.screenshot', summary: 'shot', params: [] }],
          executor: { execute: async (call) => ({ tool: call.tool, ok: true, data: TINY_PNG_URL, error: null }) },
          transport: async () => '{"tool":"observe.screenshot","args":[{}]}',
          maxSteps: 1,
        });
        let caughtErr = null;
        try {
          await fakeCopilot._callProxyAPI('gemini', 'loop forever', [], null, {
            turnPlan: { provider: 'gemini', model: 'gemini-3.5-flash-lite', authMode: 'managed' },
          });
        } catch (err) {
          caughtErr = err;
        }
        assert.equal(caughtErr?.code, 'E_MAX_STEPS', 'Must hit E_MAX_STEPS');
        assert.equal(JSON.stringify(caughtErr?.observations || []).includes('data:image/'), false, 'E_MAX_STEPS error.observations must contain 0 raw base64');
      },
    },
    {
      id: 'OBS-VIS-02',
      name: 'Budget enforces 6-image cap (7 tiny PNGs), 1.5 MiB image cap, and 2 MiB JSON cap while preserving all user images and text',
      async run() {
        const userParts = [{ type: 'text', text: 'Keep all 5 user refs' }];
        for (let i = 0; i < 5; i += 1) userParts.push({ type: 'image_url', image_url: { url: TINY_PNG_URL } });
        const baseHistory = [
          { role: 'system', content: 'sys' },
          { role: 'user', content: userParts },
          { role: 'assistant', content: '{"tool":"observe.screenshot"}' },
          { role: 'user', content: '[TOOL_RESULT] {"tool":"observe.screenshot","ok":true}' },
          { role: 'assistant', content: '{"tool":"observe.inspectSheet"}' },
          { role: 'user', content: '[TOOL_RESULT] {"tool":"observe.inspectSheet","ok":true}' },
        ];
        const slots = [
          { msgIndex: 3, dataUrl: TINY_PNG_URL, toolId: 'observe.screenshot' },
          { msgIndex: 5, dataUrl: TINY_PNG_RED_URL, toolId: 'observe.inspectSheet' },
        ];
        const fitted = fitEphemeralVisionHistory(baseHistory, slots, {
          reqEnvelopeMeta: { provider: 'gemini', model: 'gemini-3.5-flash-lite', authMode: 'managed' },
        });
        let totalImgs = 0;
        for (const m of fitted.messages) {
          if (Array.isArray(m.content)) totalImgs += m.content.filter((p) => p.type === 'image_url').length;
        }
        assert.equal(totalImgs, 6, '5 user + 2 obs (7 tiny PNGs) must clamp to <= 6 images total');
        assert.equal(fitted.messages[1].content.filter((p) => p.type === 'image_url').length, 5, 'All 5 user images must be preserved');
        assert.equal(Array.isArray(fitted.messages[3].content), false, 'Oldest observation image must be dropped first');
        assert.ok(Array.isArray(fitted.messages[5].content) && fitted.messages[5].content.some((p) => p.image_url?.url === TINY_PNG_RED_URL), 'Newest observation image must be kept');

        // 1.5 MiB per-image raw byte cap: oversized PNG header + 1.51 MiB payload must be dropped cleanly
        const oversizedBytes = Buffer.alloc(1_510_000, 0x41);
        Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]).copy(oversizedBytes, 0);
        const oversizedUrl = `data:image/png;base64,${oversizedBytes.toString('base64')}`;
        const fittedOver = fitEphemeralVisionHistory(
          [{ role: 'user', content: 'hi' }, { role: 'user', content: '[TOOL_RESULT] ok' }],
          [{ msgIndex: 1, dataUrl: oversizedUrl, toolId: 'observe.inspectSheet' }],
        );
        assert.equal(fittedOver.attachedCount, 0, 'Must drop single observation image exceeding 1.5 MiB raw bytes');
        assert.ok(fittedOver.droppedReasons.includes('E_IMAGE_TOO_LARGE'), 'Must record E_IMAGE_TOO_LARGE drop reason');

        // 2 MiB JSON body cap test: large user prompt leaves room for text but not an observation image
        const bigPrompt = 'A'.repeat(2 * 1024 * 1024 - 300);
        const tightHistory = [
          { role: 'system', content: 's' },
          { role: 'user', content: bigPrompt },
          { role: 'user', content: '[TOOL_RESULT] ok' },
        ];
        const fittedTight = fitEphemeralVisionHistory(tightHistory, [{ msgIndex: 2, dataUrl: TINY_PNG_URL, toolId: 'observe.screenshot' }], {
          reqEnvelopeMeta: { provider: 'gemini', model: 'gemini-3.5-flash-lite', authMode: 'managed' },
        });
        assert.equal(fittedTight.attachedCount, 0, 'Must drop observation image when serialized JSON would exceed 2 MiB');
        assert.equal(fittedTight.messages[1].content, bigPrompt, 'User prompt must NEVER be truncated');
      },
    },
    {
      id: 'OBS-VIS-03',
      name: 'Gating blocks pixel forwarding when visualCritique=false, model is non-vision, or BYOK key missing',
      async run() {
        for (const scenario of ['qa_disabled', 'non_vision', 'byok_missing']) {
          const seenMsgs = [];
          const copilot = {
            settings: {
              provider: 'gemini',
              geminiModel: scenario === 'non_vision' ? 'gemma-4-31b-it' : 'gemini-3.5-flash-lite',
              visualCritique: true,
              autoRunCode: true,
            },
            serverCapabilities: { gemini: true },
            _serverCustomModels: [],
            _conversationEpoch: 1,
            _activeTurnHasImages: false,
            _modelForProvider: () => (scenario === 'non_vision' ? 'gemma-4-31b-it' : 'gemini-3.5-flash-lite'),
            _callProxyAPI: async () => ({ explanation: '' }),
          };
          let step = 0;
          await installToolCalling(copilot, {
            agent: { observe: { screenshot: async () => TINY_PNG_URL } },
            definitions: [{ id: 'observe.screenshot', summary: 'shot', params: [] }],
            executor: { execute: async (call) => ({ tool: call.tool, ok: true, data: TINY_PNG_URL, error: null }) },
            transport: async (messages) => {
              seenMsgs.push(JSON.parse(JSON.stringify(messages)));
              step += 1;
              return step === 1 ? '{"tool":"observe.screenshot","args":[{}]}' : 'Done.';
            },
            maxSteps: 3,
          });
          const turnPlan = {
            provider: 'gemini',
            model: scenario === 'non_vision' ? 'gemma-4-31b-it' : 'gemini-3.5-flash-lite',
            authMode: scenario === 'byok_missing' ? 'byok' : 'managed',
            credentialRef: scenario === 'byok_missing' ? { readKey: () => null } : null,
            visualCritiqueEnabled: scenario !== 'qa_disabled',
          };
          await copilot._callProxyAPI('gemini', 'check', [], null, { turnPlan });
          assert.equal(seenMsgs.length, 2, `[${scenario}] expected 2 hops`);
          const hop2 = seenMsgs[1].at(-1);
          assert.equal(Array.isArray(hop2.content), false, `[${scenario}] must NOT forward image_url`);
          assert.equal(copilot._activeTurnHasImages, false, `[${scenario}] must NOT flip _activeTurnHasImages`);
        }
      },
    },
    {
      id: 'OBS-CAN-01',
      name: 'Clear/Stop cancels active Geometry-only observation even when _activeTurnHasImages is false',
      async run() {
        const { root } = createFloatingAndOutOfFrustumScene();
        const origWindow = globalThis.window;
        globalThis.window = {
          THREE,
          sceneManager: { rootContainer: root, scene: root, undoStack: [], getSelectedObjects: () => [] },
          engine: { scene: root, camera: null, renderer: null },
        };
        try {
          for (const cancelAction of ['clearConversationOnly', 'clearSceneAndContext', 'stopGeneration']) {
            const copilot = new AICopilot({});
            copilot._addBotMessage = () => {};
            copilot._updateContextBadge = () => {};
            copilot._renderAttachmentsTray = () => {};
            assert.equal(copilot._activeTurnHasImages, false, 'Geometry-only starts with _activeTurnHasImages=false');
            const delayedObs = copilot.observeCurrentScene({ includeVisual: false });
            const capturedSignal = [...copilot._activeObservationControllers][0]?.signal;
            assert.ok(capturedSignal && capturedSignal.aborted === false, `[${cancelAction}] observation signal must be active before cancel`);
            copilot[cancelAction]();
            assert.equal(capturedSignal.aborted, true, `[${cancelAction}] MUST abort active Geometry-only observation signal`);
            const res = await delayedObs;
            assert.equal(res.aborted, true, `[${cancelAction}] cancelled observation must resolve as aborted=true`);
            assert.equal(copilot._lastObservationSummary, null, `[${cancelAction}] stale cancelled observation must NOT overwrite _lastObservationSummary`);
          }
          // Non-cancelled read-only observeCurrentScene populates base64-free summary with 0 scene mutations
          const copilot = new AICopilot({});
          const okObs = await copilot.observeCurrentScene({ includeVisual: false });
          assert.equal(okObs.ok, true, 'Read-only Geometry-only observation must succeed');
          assert.equal(okObs.scorecard.spatial.counts.floating, 17, 'observeCurrentScene must report exact 17 floating meshes');
          assert.equal(JSON.stringify(copilot._lastObservationSummary).includes('data:image/'), false, '_lastObservationSummary must never contain base64');
        } finally {
          globalThis.window = origWindow;
        }
      },
    },
  ];
}

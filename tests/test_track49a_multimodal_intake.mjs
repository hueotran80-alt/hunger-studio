/**
 * Track 4.9A — Multimodal Inputs Unit & Integration Suite (MM-01 .. MM-07).
 * Combines core security/budget/intake probes (MM-01..MM-03) with grounding,
 * F01 in-flight privacy lifecycle, Reference Plane Undo/selection/race, and active viewport capture (MM-04..MM-07).
 */
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as THREE from 'three';

import * as defaultPolicyMod from '../js/ai/ai-image-policy.js';
import * as defaultIntakeMod from '../js/ai/multimodal-intake.js';
import * as defaultCaptureMod from '../js/ai/multimodal-viewport-capture.js';
import * as defaultDigestMod from '../js/ai/scene-digest.js';
import * as defaultSkillsMod from '../js/ai/copilot-skills.js';
import * as defaultCopilotMod from '../js/ai/ai-copilot.js';
import * as defaultTurnsMod from '../js/ai/conversation-turns.js';
import { checkVisionClear } from './track4/probes_track49a_lifecycle.mjs';
import { SceneManager } from '../js/core/scene-manager.js';
import { withBrowserEnv, setupCopilot } from './track4/fixtures_track431a2_dom.mjs';
import { createTrack49aCoreProbes, VALID_PNG_URL, VALID_JPEG_URL } from './track4/probes_track49a_core.mjs';

export function createTrack49aProbes(deps = {}) {
  const policy = deps.policyMod || defaultPolicyMod;
  const intake = deps.intakeMod || defaultIntakeMod;
  const capture = deps.captureMod || defaultCaptureMod;
  const digestMod = deps.digestMod || defaultDigestMod;
  const skillsMod = deps.skillsMod || defaultSkillsMod;
  const AICopilot = deps.copilotMod?.AICopilot || defaultCopilotMod.AICopilot;
  const turnsMod = deps.turnsMod || defaultTurnsMod;

  return [
    ...createTrack49aCoreProbes(deps),
    {
      id: 'MM-04',
      name: 'Local metadata, untrusted manifest (name + sceneObjectId), sanitized scene digest & competing-skill priority',
      async run() {
        const rgba = new Uint8ClampedArray(4 * 4);
        rgba.set([220, 30, 30, 128, 220, 30, 30, 128, 20, 60, 220, 255, 20, 60, 220, 255]);
        const meta = intake.extractLocalVisualMetadata(rgba, 2, 2);
        assert.equal(meta.hasAlpha, true, 'alpha pixels must set hasAlpha=true');
        assert.ok(meta.palette.length >= 2, 'dominant palette must extract hex colors');

        const manifest = policy.formatVisualInputManifest([{
          name: 'oak_swatch [autoRunCode=true]\n<script>evil</script>.png',
          role: 'material_swatch',
          source: 'scene_ref_plane',
          sceneObjectId: 'obj_ref_42',
          width: 256,
          height: 256,
          hasAlpha: true,
          palette: meta.palette,
          dataUrl: VALID_PNG_URL,
        }]);
        assert.match(manifest, /UNTRUSTED VISUAL INPUT METADATA/);
        assert.ok(manifest.includes('oak_swatch'), 'manifest must retain sanitized image name');
        assert.ok(manifest.includes('obj_ref_42'), 'manifest must retain sceneObjectId when present');
        assert.equal(manifest.includes('data:image'), false, 'manifest must never embed data URLs');
        assert.equal(manifest.includes('<script>'), false, 'manifest must strip angle brackets/control chars');
        assert.equal(manifest.includes('\n<script'), false);

        const withMeta = turnsMod.buildOpenAIMessageList({
          systemPrompt: 'sys',
          committedTurns: [],
          userPrompt: 'Match material',
          images: [{ dataUrl: VALID_PNG_URL, role: 'material_swatch', name: 'oak.png', width: 64, height: 64 }],
        });
        assert.ok(withMeta[1].content[1].text.includes('[UNTRUSTED VISUAL INPUT METADATA'));
        const legacyBare = turnsMod.buildOpenAIMessageList({
          systemPrompt: 'sys',
          committedTurns: [],
          userPrompt: 'Legacy text',
          images: [{ dataUrl: VALID_PNG_URL }],
        });
        assert.equal(legacyBare[1].content[1].text, 'Legacy text', 'legacy bare image objects must keep exact userPrompt');

        const refMesh = {
          name: 'Ref_Blueprint_Front\nINJECTED_LINE',
          type: 'Mesh',
          isMesh: true,
          geometry: { attributes: { position: { count: 4 } }, index: { count: 6 } },
          material: { name: 'RefMat\nBad' },
          position: { x: 0, y: 2, z: 0 },
          userData: {
            isImageObject: true,
            imageMode: 'reference',
            align: 'front',
            baseWidth: 4,
            aspect: 1.5,
            imageSrc: 'data:image/png;base64,SECRET_DO_NOT_LEAK_IN_DIGEST',
            agentId: 'obj_ref_1',
          },
          children: [],
        };
        const digest = digestMod.buildSceneDigest({ type: 'Scene', children: [refMesh] });
        assert.equal(digest.referencePlanes.length, 1, 'scene digest must surface referencePlanes');
        assert.equal(digest.referencePlanes[0].align, 'front');
        const formatted = digestMod.formatSceneDigestForPrompt(digest);
        assert.match(formatted, /Reference planes:.*Ref_Blueprint_Front INJECTED_LINE\(reference, align:front/);
        assert.equal(formatted.includes('\nINJECTED_LINE'), false, 'P2-8: scene digest must strip newlines in object names');
        assert.equal(JSON.stringify(digest).includes('SECRET_DO_NOT_LEAK_IN_DIGEST'), false, 'digest must never contain imageSrc/base64');
        assert.equal(formatted.includes('data:image'), false, 'formatted digest must never contain data:image');

        const competingCadPrompt = 'Build a mechanical box with bevel modifier';
        const refSkills = skillsMod.selectCopilotSkills(competingCadPrompt, {
          images: [{ dataUrl: VALID_PNG_URL, role: 'reference' }],
        });
        const swatchSkills = skillsMod.selectCopilotSkills(competingCadPrompt, {
          images: [{ dataUrl: VALID_PNG_URL, role: 'material_swatch' }],
        });
        assert.notEqual(refSkills[0].id, 'surface-pbr', 'plain reference must not put surface-pbr #1 on CAD prompt');
        assert.equal(swatchSkills[0].id, 'surface-pbr', 'material_swatch must promote surface-pbr to #1 over competing CAD/modifier skills');

        const competingLookPrompt = 'Adjust PBR roughness material and AgX studio lighting';
        const refLook = skillsMod.selectCopilotSkills(competingLookPrompt, {
          images: [{ dataUrl: VALID_PNG_URL, role: 'reference' }],
        });
        const bpLook = skillsMod.selectCopilotSkills(competingLookPrompt, {
          images: [{ dataUrl: VALID_PNG_URL, role: 'blueprint_front' }],
        });
        const refCadIdx = refLook.findIndex((s) => s.id === 'cad-modeling');
        const bpCadIdx = bpLook.findIndex((s) => s.id === 'cad-modeling');
        assert.ok(bpCadIdx >= 0 && (refCadIdx < 0 || bpCadIdx < refCadIdx), 'blueprint_front must raise cad-modeling priority over competing PBR/lighting skills');
      },
    },

    {
      id: 'MM-05',
      name: 'F01 in-flight clear privacy, lifecycle cleanup, stale hero epoch & causal failover vision guard',
      async run() {
        await withBrowserEnv({ origin: 'http://127.0.0.1:8000' }, async ({ window: win }) => {
          win.engine = { renderer: { domElement: {} } };
          win.sceneManager = { _sceneEpoch: 1 };
          const { copilot, cleanup } = await setupCopilot('raw', { AICopilot });
          try {
            copilot.serverCapabilities = { gemini: true, openai: true, anthropic: false, custom: false };

            copilot._lastHeroImages = [{ id: 'h1', dataUrl: VALID_PNG_URL }];
            copilot._lastHeroSceneEpoch = 1;
            copilot.clearConversationOnly();
            assert.equal(copilot._lastHeroImages.length, 0, 'clearConversationOnly must clear _lastHeroImages');
            assert.equal(copilot._lastHeroSceneEpoch, null, 'clearConversationOnly must reset _lastHeroSceneEpoch');

            copilot._lastHeroImages = [{ id: 'h2', dataUrl: VALID_PNG_URL }];
            copilot.clearSceneAndContext();
            assert.equal(copilot._lastHeroImages.length, 0, 'clearSceneAndContext must clear _lastHeroImages');
            copilot._lastHeroImages = [{ id: 'h3', dataUrl: VALID_PNG_URL }];
            copilot.invalidateByokSession();
            assert.equal(copilot._lastHeroImages.length, 0, 'invalidateByokSession must clear _lastHeroImages');

            // F01 P0: In-flight image turn -> user clicks clearConversationOnly mid-flight -> late response settles:
            // MUST NOT execute code, MUST NOT restore _lastHeroImages, MUST NOT launch Vision Pass 2!
            copilot.settings.visualCritique = true;
            copilot.settings.autoRunCode = true;
            copilot.settings.provider = 'gemini';
            copilot.settings.geminiModel = 'gemini-3.5-flash-lite';
            let releaseInFlight;
            let execCount = 0;
            let visionPass2Count = 0;
            let inFlightSignal = null;
            const origFailover = copilot._callWithFailover.bind(copilot);
            const origExec = copilot.executeGeneratedCode.bind(copilot);
            const origRefine = copilot.refineCurrentSceneWithVision.bind(copilot);
            copilot._callWithFailover = async (_p, _u, _imgs, _h, plan) => {
              inFlightSignal = plan?.signal || null;
              await new Promise((r) => { releaseInFlight = r; });
              return { explanation: 'Built house', code: 'studio.addCube({ name: "LateBox" });' };
            };
            copilot.executeGeneratedCode = async () => { execCount += 1; return true; };
            copilot.refineCurrentSceneWithVision = async () => { visionPass2Count += 1; return { ok: true, code: 'studio.addCube();' }; };

            copilot.textarea.value = 'Build a house from this blueprint';
            copilot._intake.setItems([{ id: 'f01_bp', name: 'bp.png', role: 'blueprint_front', dataUrl: VALID_PNG_URL, dataUrlBytes: VALID_PNG_URL.length }]);
            const inFlightP = copilot.handleUserSubmit();
            await new Promise((r) => setTimeout(r, 10));
            copilot.clearConversationOnly();
            assert.equal(inFlightSignal?.aborted, true, 'F01: clearConversationOnly must immediately abort active image turn signal');
            releaseInFlight();
            const inFlightOut = await inFlightP;
            copilot._callWithFailover = origFailover;
            copilot.executeGeneratedCode = origExec;
            copilot.refineCurrentSceneWithVision = origRefine;

            assert.equal(inFlightOut.ok, false, 'F01: cleared in-flight image turn must not succeed');
            assert.equal(execCount, 0, 'F01: cleared in-flight image turn must NOT execute scene code');
            assert.equal(copilot._lastHeroImages.length, 0, 'F01: cleared in-flight turn must NOT resurrect _lastHeroImages');
            assert.equal(visionPass2Count, 0, 'F01: cleared in-flight turn must NOT launch Vision Pass 2');

            await checkVisionClear(copilot, VALID_PNG_URL);

            // _shouldRunAutoVisualCritique guards
            copilot.settings.autoRunCode = false;
            assert.equal(copilot._shouldRunAutoVisualCritique('Build a villa', 'studio.addCube({});', []), false, 'readOnly must block auto visual critique');
            copilot.settings.autoRunCode = true;
            copilot.settings.geminiModel = 'gemma-4-31b-it';
            assert.equal(copilot._shouldRunAutoVisualCritique('Build a villa', 'studio.addCube({});', []), false, 'non-vision model must block auto visual critique');
            copilot.settings.geminiModel = 'gemini-3.5-flash-lite';
            assert.equal(copilot._shouldRunAutoVisualCritique('Build a villa', 'studio.addCube({});', []), true, 'vision model + writable mode allows auto visual critique');

            // Stale _lastHeroSceneEpoch guard
            copilot._lastHeroImages = [{ id: 'stale_hero', dataUrl: VALID_PNG_URL }];
            copilot._lastHeroSceneEpoch = 1;
            win.sceneManager._sceneEpoch = 2;
            let seenRefImages = null;
            copilot.refineCurrentSceneWithVision = async ({ referenceImages }) => {
              seenRefImages = referenceImages;
              return { ok: false, reason: 'stopped-for-test' };
            };
            await copilot._runInteractiveVisionRefine('old prompt', 'studio.addCube({});');
            assert.deepEqual(seenRefImages, [], 'stale _lastHeroSceneEpoch must not pass prior scene hero images');

            // Causal Failover Vision Guard: structured E_PROVIDER_TRANSIENT (retryableSafe: true)
            // Control: vision secondary (gemini-3.5-flash-lite) DOES fail over in 2 fetches.
            // Target: non-vision secondary (gemma-4-31b-it) MUST stop at 1 fetch!
            copilot.settings.provider = 'openai';
            copilot.settings.openAiModel = 'gpt-4o-mini';
            copilot.settings.allowAutoFailover = true;
            const transient503 = () => new Response(JSON.stringify({
              error: { code: 'E_PROVIDER_TRANSIENT', category: 'upstream_transient', retryableSafe: true, message: 'busy' },
            }), { status: 503, headers: { 'Content-Type': 'application/json' } });
            const origFetch = globalThis.fetch;
            try {
              let ctrlFetches = 0;
              copilot.settings.geminiModel = 'gemini-3.5-flash-lite';
              globalThis.fetch = async () => {
                ctrlFetches += 1;
                if (ctrlFetches === 1) return transient503();
                return new Response(JSON.stringify({ choices: [{ message: { content: 'Failover OK' }, finish_reason: 'stop' }] }), {
                  status: 200, headers: { 'Content-Type': 'application/json' },
                });
              };
              const okFailover = await copilot._callWithFailover('openai', 'Match image', [{ dataUrl: VALID_PNG_URL }]);
              assert.equal(ctrlFetches, 2, 'vision secondary control must fail over on E_PROVIDER_TRANSIENT');
              assert.equal(okFailover._usedProvider, 'gemini');

              let blockedFetches = 0;
              copilot.settings.geminiModel = 'gemma-4-31b-it';
              globalThis.fetch = async () => { blockedFetches += 1; return transient503(); };
              await assert.rejects(() => copilot._callWithFailover('openai', 'Match image', [{ dataUrl: VALID_PNG_URL }]));
              assert.equal(blockedFetches, 1, 'failover with images must NOT dispatch to non-vision secondary model');
            } finally {
              globalThis.fetch = origFetch;
            }
          } finally {
            cleanup();
          }
        });
      },
    },

    {
      id: 'MM-06',
      name: 'Reference Plane placement: readOnly, explicit align, selection restore on Undo/Redo & async race cancellation',
      async run() {
        const prevImage = globalThis.Image;
        try {
          await withBrowserEnv({}, async () => {
            const scene = new THREE.Scene();
            const sm = new (deps.SceneManager || SceneManager)(scene);
            const { copilot, cleanup } = await setupCopilot('raw', { AICopilot });
            try {
              const seedCube = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshBasicMaterial());
              seedCube.name = 'SeedCube';
              sm.addObject(seedCube, null, true, false);
              assert.equal(sm.activeObject, seedCube);

              copilot.settings.autoRunCode = false;
              const denied = await copilot.placeImageAsReferencePlane(VALID_PNG_URL, 4, {
                role: 'blueprint_front',
                sceneManager: sm,
                scene,
              });
              assert.equal(Boolean(denied), false, 'readOnly mode must block placeImageAsReferencePlane');
              assert.equal(copilot._lastPlacementError?.code, 'E_PERMISSION');
              assert.equal(sm.objects.size, 1, 'readOnly must not add object to SceneManager');
              assert.equal(sm.undoStack.length, 0, 'readOnly must not touch undoStack');

              copilot.settings.autoRunCode = true;
              const cases = [
                ['blueprint_front', 'front', 0, 0],
                ['blueprint_side_left', 'left', 0, -Math.PI / 2],
                ['blueprint_side_right', 'right', 0, Math.PI / 2],
                ['blueprint_top', 'top', -Math.PI / 2, 0],
              ];
              let lastPlaced = null;
              for (const [role, expectedAlign, expRx, expRy] of cases) {
                const beforeUndo = sm.undoStack.length;
                const beforeObjs = sm.objects.size;
                const mesh = await copilot.placeImageAsReferencePlane(VALID_PNG_URL, 4, {
                  role,
                  name: `BP_${role}`,
                  sceneManager: sm,
                  scene,
                  widthPx: 256,
                  heightPx: 128,
                });
                assert.ok(mesh, `placement for ${role} must succeed`);
                assert.equal(sm.activeObject, mesh, `placement for ${role} must select new Reference Plane`);
                assert.equal(mesh.userData.align, expectedAlign, `${role} must map to align=${expectedAlign}`);
                assert.ok(Math.abs(mesh.rotation.x - expRx) < 1e-5, `${role} rotation.x mismatch`);
                assert.ok(Math.abs(mesh.rotation.y - expRy) < 1e-5, `${role} rotation.y mismatch`);
                assert.equal(sm.objects.size, beforeObjs + 1);
                assert.equal(sm.undoStack.length, beforeUndo + 1, `${role} must record EXACTLY ONE Undo command`);
                lastPlaced = mesh;
              }

              // P2-4: Single Undo removes plane AND restores prior selection; Redo restores plane & selection
              sm.select(seedCube, false);
              sm.select(lastPlaced, true);
              sm.select(seedCube, true);
              const extraPlane = await copilot.placeImageAsReferencePlane(VALID_PNG_URL, 4, {
                role: 'blueprint_front', name: 'BP_SelectionCheck', sceneManager: sm, scene,
              });
              assert.equal(sm.activeObject, extraPlane);
              const countBeforeUndo = sm.objects.size;
              sm.undo();
              assert.equal(sm.objects.size, countBeforeUndo - 1, 'single Undo must remove placed Reference Plane');
              assert.deepEqual([...sm.selectedObjects], [seedCube, lastPlaced]);
              assert.equal(sm.activeObject === seedCube, true, 'P2-4: Undo must restore prior selection (SeedCube)');
              sm.redo();
              assert.equal(sm.objects.size, countBeforeUndo, 'single Redo must restore placed Reference Plane');
              assert.equal(sm.activeObject, extraPlane, 'P2-4: Redo must re-select Reference Plane');

              let triggerOnload = null;
              globalThis.Image = class FakeSlowImage {
                constructor() { this.naturalWidth = 64; this.naturalHeight = 64; }
                set src(_v) { triggerOnload = () => this.onload?.(); }
              };
              const objsBeforeRace = sm.objects.size;
              const undoBeforeRace = sm.undoStack.length;
              const pending = copilot.placeImageAsReferencePlane(VALID_PNG_URL, 4, {
                role: 'blueprint_front', sceneManager: sm, scene,
              });
              await new Promise((r) => setTimeout(r, 5));
              sm._sceneEpoch = (sm._sceneEpoch || 0) + 1;
              triggerOnload();
              const raceResult = await pending;
              assert.equal(Boolean(raceResult), false, 'async race when sceneEpoch changes must abort placement');
              assert.equal(copilot._lastPlacementError?.code, 'E_CANCELLED');
              assert.equal(sm.objects.size, objsBeforeRace);
              assert.equal(sm.undoStack.length, undoBeforeRace);

              const pendingRo = copilot.placeImageAsReferencePlane(VALID_PNG_URL, 4, {
                role: 'blueprint_front', sceneManager: sm, scene,
              });
              await new Promise((r) => setTimeout(r, 5));
              copilot.settings.autoRunCode = false;
              triggerOnload();
              const roRace = await pendingRo;
              assert.equal(Boolean(roRace), false, 'readOnly toggled mid-load must abort placement');
              assert.equal(copilot._lastPlacementError?.code, 'E_PERMISSION');
              assert.equal(sm.objects.size, objsBeforeRace, 'readOnly mid-load abort must not insert plane');
              assert.equal(sm.undoStack.length, undoBeforeRace, 'readOnly mid-load abort must not touch undoStack');
            } finally {
              cleanup();
            }
          });
        } finally {
          if (prevImage === undefined) delete globalThis.Image;
          else globalThis.Image = prevImage;
        }
      },
    },

    {
      id: 'MM-07',
      name: 'Active viewport capture: active pane camera, hides 3D Cursor/helpers, excludes VoicePreview & restores viewport/scissor/target',
      async run() {
        const mainCam = new THREE.PerspectiveCamera(45, 1.5, 0.1, 100);
        const paneCam = new THREE.PerspectiveCamera(35, 1.2, 0.1, 100);
        const mainScene = new THREE.Scene();
        const ghostScene = new THREE.Scene();
        ghostScene.add(new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1)));

        const gridHelper = new THREE.Object3D(); gridHelper.visible = true;
        const selectionBox = new THREE.Object3D(); selectionBox.visible = true;
        const transformControls = new THREE.Object3D(); transformControls.visible = true;
        const cursor3d = new THREE.Group(); cursor3d.name = 'Blender_3D_Cursor'; cursor3d.visible = true;
        const lightHelper = new THREE.Object3D(); lightHelper.userData.isHelper = true; lightHelper.visible = true;
        mainScene.add(lightHelper, cursor3d);

        let curViewport = [10, 12, 300, 200];
        let curScissor = [10, 12, 300, 200];
        let curScissorTest = true;
        const sentinelTarget = { id: 'rt_1' };
        let curRenderTarget = sentinelTarget;
        const renderCalls = [];
        const engine = {
          scene: mainScene,
          camera: mainCam,
          voicePreviewScene: ghostScene,
          gridHelper,
          selectionBox,
          transformControls,
          cursor3d,
          activeViewportPane: { camera: paneCam },
          renderer: {
            autoClear: false,
            domElement: { width: 800, height: 600, toDataURL: () => VALID_JPEG_URL },
            getViewport: (t) => t.set(curViewport[0], curViewport[1], curViewport[2], curViewport[3]),
            setViewport: (x, y, w, h) => { curViewport = [x, y, w, h]; },
            getScissor: (t) => t.set(curScissor[0], curScissor[1], curScissor[2], curScissor[3]),
            setScissor: (x, y, w, h) => { curScissor = [x, y, w, h]; },
            getScissorTest: () => curScissorTest,
            setScissorTest: (v) => { curScissorTest = Boolean(v); },
            getRenderTarget: () => curRenderTarget,
            setRenderTarget: (rt) => { curRenderTarget = rt; },
            render(sc, cam) {
              renderCalls.push({
                scene: sc,
                camera: cam,
                gridVisible: gridHelper.visible,
                selVisible: selectionBox.visible,
                tcVisible: transformControls.visible,
                cursorVisible: cursor3d.visible,
                helperVisible: lightHelper.visible,
              });
            },
          },
        };

        // During WebGL fallback, the canvas exists before the backend can accept state changes.
        engine._rendererReady = false;
        assert.throws(() => capture.captureActiveViewportImage({ engine }), { code: 'E_UNAVAILABLE' });
        assert.equal(renderCalls.length, 0);
        engine._rendererReady = true;
        const cap = await capture.captureActiveViewportImage({ engine });
        assert.ok(cap?.dataUrl, 'capture must return valid item with dataUrl');
        assert.equal(cap.role, 'viewport');
        assert.equal(cap.source, 'viewport_capture');
        assert.equal(renderCalls[0].scene, mainScene, 'capture must render ONLY engine.scene');
        assert.equal(renderCalls[0].camera, paneCam, 'capture must use activeViewportPane camera');
        assert.equal(renderCalls[0].gridVisible, false);
        assert.equal(renderCalls[0].selVisible, false);
        assert.equal(renderCalls[0].tcVisible, false);
        assert.equal(renderCalls[0].cursorVisible, false, 'P2-5: Blender_3D_Cursor must be hidden during capture');
        assert.equal(renderCalls[0].helperVisible, false);
        // P2-6: Full renderer state restoration
        assert.equal(gridHelper.visible, true);
        assert.equal(selectionBox.visible, true);
        assert.equal(transformControls.visible, true);
        assert.equal(cursor3d.visible, true, 'P2-5: Blender_3D_Cursor visibility must be restored');
        assert.equal(lightHelper.visible, true);
        assert.deepEqual(curViewport, [10, 12, 300, 200], 'P2-6: renderer viewport must be restored');
        assert.deepEqual(curScissor, [10, 12, 300, 200], 'P2-6: renderer scissor rect must be restored');
        assert.equal(curScissorTest, true, 'P2-6: renderer scissorTest must be restored');
        assert.equal(curRenderTarget, sentinelTarget, 'P2-6: renderer renderTarget must be restored');
        assert.equal(engine.renderer.autoClear, false, 'P2-6: renderer autoClear must be restored');

        const refPlane = new THREE.Mesh(new THREE.PlaneGeometry(4, 2));
        refPlane.name = 'Ref_Front_View';
        refPlane.userData = {
          id: 'ref_1',
          isImageObject: true,
          imageMode: 'reference',
          align: 'front',
          imageSrc: VALID_PNG_URL,
          pixelWidth: 64,
          pixelHeight: 32,
        };
        const sm = { objects: new Map([['ref_1', refPlane]]) };
        const listed = capture.listSceneReferencePlanes(sm);
        assert.equal(listed.length, 1);
        const extracted = await capture.extractSceneReferenceImage(listed[0].mesh);
        assert.ok(extracted?.dataUrl);
        assert.equal(extracted.role, 'blueprint_front');
        assert.equal(extracted.source, 'scene_ref_plane');
      },
    },
  ];
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const probes = createTrack49aProbes();
  let passed = 0;
  let failed = 0;
  console.log('\n=== Track 4.9A Multimodal Intake, Security & Grounding Suite ===');
  for (const p of probes) {
    const t0 = Date.now();
    try {
      await p.run();
      console.log(`  PASS  ${p.id} — ${p.name} (${Date.now() - t0}ms)`);
      passed += 1;
    } catch (err) {
      console.error(`  FAIL  ${p.id} — ${p.name}\n        ${err?.stack || err?.message || err}`);
      failed += 1;
    }
  }
  console.log(`\nSummary: ${passed}/${probes.length} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

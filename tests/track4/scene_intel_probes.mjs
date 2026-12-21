/**
 * @file scene_intel_probes.mjs
 * @description Shared Track 4.7 Scene Intelligence probes (used by both regression & causal mutation gate).
 */
import assert from 'node:assert/strict';
import * as THREE from 'three';
import { inspectSceneBudget as defaultInspectBudget } from '../../js/core/scene-budget.js';
import { extractSceneGraphSnapshot as defaultExtractSnap, analyzeSceneIntelligence as defaultAnalyzeIntel } from '../../js/core/scene-intelligence.js';
import { analyzeSceneSpatialGraph as defaultAnalyzeSpatial } from '../../js/core/scene-spatial-analysis.js';
import { analyzeCameraFraming as defaultAnalyzeFraming } from '../../js/core/scene-camera-intelligence.js';
import { buildSceneDigest as defaultBuildDigest, formatSceneDigestForPrompt as defaultFormatDigest } from '../../js/ai/scene-digest.js';
import { buildToolCatalog as defaultBuildCatalog } from '../../js/ai/tool-call-parser.js';
import { AICopilot as DefaultAICopilot } from '../../js/ai/ai-copilot.js';
import { installAgentOrchestrator as defaultInstallOrch, uninstallToolCalling as defaultUninstall } from '../../js/ai/agent-orchestrator.js';
import { createAgent as defaultCreateAgent } from '../../js/agent/agent-api.js';
import { API_TOOL_DEFS } from '../../js/agent/agent-manifest.js';
import { CommandRegistry } from '../../js/core/command-registry.js';
import { syncAgentToolsToRegistry } from '../../js/agent/agent-registry-sync.js';
import { withDomStubs, makeSceneFixture } from './test_helpers.mjs';
import { createDomlessCopilot } from './fixtures_track430_sse.mjs';
import { makeBox, makeHollowFrameRing, makeHollowRoomMesh, snapshotNodeStates } from './scene_intel_fixtures.mjs';
export function createTrack47Probes(deps = {}) {
  const createAgent = deps.createAgent || defaultCreateAgent;
  const inspectBudget = deps.inspectSceneBudget || defaultInspectBudget;
  const extractSnap = deps.extractSceneGraphSnapshot || defaultExtractSnap;
  const analyzeIntel = deps.analyzeSceneIntelligence || defaultAnalyzeIntel;
  const analyzeSpatial = deps.analyzeSceneSpatialGraph || defaultAnalyzeSpatial;
  const analyzeFraming = deps.analyzeCameraFraming || defaultAnalyzeFraming;
  const buildDigest = deps.buildSceneDigest || defaultBuildDigest;
  const formatDigest = deps.formatSceneDigestForPrompt || defaultFormatDigest;
  const buildCatalog = deps.buildToolCatalog || defaultBuildCatalog;
  const AICopilot = deps.AICopilot || DefaultAICopilot;
  const installOrch = deps.installAgentOrchestrator || defaultInstallOrch;
  const uninstallOrch = deps.uninstallToolCalling || defaultUninstall;
  return [
    {
      id: 'CAT-47-01',
      async run() {
        const copilot = createDomlessCopilot({ autoRunCode: true, CopilotClass: AICopilot });
        await withDomStubs(async () => {
          const { app, sm } = makeSceneFixture();
          const hero = makeBox('TargetCube', 1, 1, 1, [0, 0.5, 0]);
          sm.addObject(hero, null, false, false);
          const registry = app.commandRegistry = new CommandRegistry({ sceneManager: sm });
          const agent = await createAgent(app);
          registry.setRuntime({ txManager: agent._tx, agent });
          await syncAgentToolsToRegistry({ commandRegistry: registry, sceneManager: sm, agent });
          const prevWin = { sm: window.sceneManager, scene: window.scene, agent: window.agent, app: window.app };
          window.sceneManager = sm; window.scene = sm.scene; window.agent = agent; window.app = app;
          try {
            const seenSystems = [];
            const seenToolResults = [];
            let callCount = 0;
            await installOrch(copilot, {
              agent,
              commandRegistry: registry,
              maxCatalogChars: 12000,
              maxSteps: 4,
              transport: async (messages) => {
                callCount += 1;
                const sys = String(messages[0]?.content || '');
                seenSystems.push(sys);
                const lastMsg = String(messages[messages.length - 1]?.content || '');
                if (lastMsg.startsWith('TOOL_RESULT')) seenToolResults.push(lastMsg);
                if (callCount === 1) return '```json\n{"tool":"docs.search","args":["active dock popover",{"limit":1}]}\n```';
                if (callCount === 2) {
                  const found = JSON.parse(lastMsg.slice('TOOL_RESULT '.length));
                  assert.equal(found.tool, 'docs.search');
                  assert.equal(found.ok, true);
                  const tool = found.data?.truncated
                    ? found.data.preview.match(/"toolId":"([^"]+)"/)?.[1]
                    : found.data?.[0]?.toolId;
                  assert.equal(tool, 'ui.activePanel', 'docs.search must discover omitted tool ID');
                  return JSON.stringify({tool, args:[]});
                }
                if (callCount === 3) return 'Turn 1 shader done.';
                if (callCount === 4) {
                  // Extract dynamic obj_<N> directly from LIVE SCENE DIGEST (no hardcoded ID!).
                  const m = sys.match(/TargetCube \[Mesh, id:(obj_\d+)/);
                  assert.ok(m, 'LIVE SCENE DIGEST must include dynamic agentId for TargetCube');
                  return `\`\`\`json\n{"tool":"object.transform","args":["${m[1]}",{"position":[3,0.5,-2]}]}\n\`\`\``;
                }
                return 'Turn 2 moved.';
              },
            });
            try {
              // Turn 1 (full mode): Shader Graph + Paint Bake, plus calling omitted permitted tool ui.activePanel
              await copilot._callProxyAPI('gemini', 'Build a shader graph and bake AO map', []);
              const tools1 = seenSystems[0].split('Available tools:')[1] || '';
              assert.match(tools1, /- diag\.intel\(/, 'Core Foundation diag.intel must appear in 12k catalog');
              assert.match(tools1, /- shader\.listNodeTypes\(/, 'Turn 1 must prioritize shader.* domain in 12k catalog');
              assert.match(tools1, /## omitted_domains/, 'Truncated catalog must list omitted domains');
              assert.doesNotMatch(tools1, /- ui\.activePanel\(/, 'ui.activePanel should be omitted from Turn 1 prompt');
              assert.ok(seenToolResults.some((r) => r.includes('"tool":"ui.activePanel"') && r.includes('"ok":true')),
                'Orchestrator MUST execute omitted permitted tool via CommandRegistry and return TOOL_RESULT ok:true');
              // Turn 2 (full mode, domain switch on same instance): Cloud Export + Video LookDev
              await copilot._callProxyAPI('gemini', 'Export GLB to cloud and render video', []);
              const tools2 = seenSystems[3].split('Available tools:')[1] || '';
              assert.match(tools2, /- cloud\.status\(/, 'Turn 2 must dynamically switch catalog to cloud.* domain');
              assert.match(tools2, /- video\.render\(/, 'Turn 2 must dynamically switch catalog to video.* domain');
              assert.equal(hero.position.x, 3, 'One-hop dynamic agentId transform must succeed');
              assert.equal(hero.position.z, -2);
              // Omitted permitted tool MUST remain in catalog.defs.
              const fullCat = buildCatalog(API_TOOL_DEFS, { maxCatalogChars: 12000, activeSkillIds: ['shader-graph'] });
              assert.ok(fullCat.omittedIds.length > 0 && fullCat.defs.has('ui.activePanel'), 'Omitted tool remains in defs');
              // Two consecutive read_only domain-switching turns on the SAME Copilot/Orchestrator instance.
              const roSystems = [];
              uninstallOrch(copilot);
              await installOrch(copilot, {
                agent, commandRegistry: registry, maxCatalogChars: 12000, maxSteps: 2,
                transport: async (messages) => { roSystems.push(String(messages[0]?.content || '')); return 'OK'; },
              });
              const roPolicy = { mode: 'read_only', readOnly: true, allowCodeExecution: false, allowSceneWrites: false, allowDestructive: false, allowExternalSideEffects: false };
              await copilot._callProxyAPI('gemini', 'Inspect shader graph nodes', [], null, { execPolicy: roPolicy });
              await copilot._callProxyAPI('gemini', 'Check cloud export formats and status', [], null, { execPolicy: roPolicy });
              const roToolsA = roSystems[0].split('Available tools:')[1] || '';
              const roToolsB = roSystems[1].split('Available tools:')[1] || '';
              assert.match(roToolsA, /- diag\.intel\(/, 'read_only Turn A must keep diag.intel');
              assert.match(roToolsA, /- shader\.listNodeTypes\(/, 'read_only Turn A must prioritize shader.*');
              assert.ok(roToolsA.indexOf('## shader-graph') < roToolsA.indexOf('## cloud-export-assets'), 'read_only Turn A must place shader-graph before cloud-export-assets');
              assert.match(roToolsB, /- export\.formats\(/, 'read_only Turn B must include export.formats');
              assert.ok(roToolsB.indexOf('## cloud-export-assets') < roToolsB.indexOf('## shader-graph'), 'read_only Turn B must dynamically reorder cloud-export-assets before shader-graph');
              assert.doesNotMatch(roToolsA, /- object\.transform\(/, 'read_only must omit object.transform');
              assert.doesNotMatch(roToolsB, /- cloud\.saveProject\(/, 'read_only must omit cloud.saveProject');
            } finally {
              uninstallOrch(copilot);
            }
          } finally {
            window.sceneManager = prevWin.sm; window.scene = prevWin.scene; window.agent = prevWin.agent; window.app = prevWin.app;
          }
        });
      },
    },
    {
      id: 'DEEP-47-01',
      run() {
        const scene = new THREE.Scene();
        let cur = scene;
        for (let i = 0; i < 10000; i += 1) {
          const g = new THREE.Group();
          g.position.set(i < 50 ? 1 : 0, 0, 0);
          cur.add(g);
          cur = g;
        }
        cur.add(makeBox('DeepLeaf', 1, 1, 1, [0, 0.5, 0]));
        const budget = inspectBudget(scene, { tier: 'architecture' });
        assert.equal(budget.meshCount, 1);
        const snap = extractSnap(scene, { maxDepth: 10005, maxNodes: 10050 });
        assert.equal(snap.meshes.length, 1);
        assert.equal(snap.meshes[0].effectiveVisible, true, 'Leaf under 10,000 visible Groups must inherit effectiveVisible=true');
        assert.equal(Math.round((snap.meshes[0].aabb.minX + snap.meshes[0].aabb.maxX) * 0.5), 50);
        const capped = extractSnap(scene, { maxDepth: 500, maxNodes: 10000 });
        assert.equal(capped.workStats.incomplete, true);
        assert.ok(capped.workStats.truncationReasons.includes('MAX_DEPTH'));
        assert.equal(buildDigest(scene, { maxDepth: 10005 }).counts.meshes, 1);
      },
    },
    {
      id: 'RO-47-01',
      async run() {
        await withDomStubs(async () => {
          const { app, sm } = makeSceneFixture();
          const scene = sm.scene;
          const regObj = makeBox('Registered', 1, 1, 1, [0, 0.5, 0]);
          sm.addObject(regObj, null, false, false);
          const registry = app.commandRegistry = new CommandRegistry({ sceneManager: sm });
          const agent = await createAgent(app);
          registry.setRuntime({ txManager: agent._tx, agent });
          await syncAgentToolsToRegistry({ commandRegistry: registry, sceneManager: sm, agent });
          const regId = regObj.userData.agentId;
          const rawObj = makeBox('UnassignedRaw', 1, 1, 1, [3, 0.5, 0]);
          const dupClone = makeBox('DupClone', 1, 1, 1, [6, 0.5, 0]);
          dupClone.userData.agentId = regId;
          const deletedObj = makeBox('DeletedGhost', 1, 1, 1, [9, 0.5, 0]);
          deletedObj.userData.agentId = 'obj_99';
          agent._tx.ctx.ids.map.set('obj_99', deletedObj);
          scene.add(rawObj, dupClone);
          delete rawObj.userData.agentId;
          sm.setSelection([regObj]);
          sm.undoStack.push({ id: 'seed_undo', undo: () => {}, redo: () => {} });
          const beforeNodes = JSON.stringify(snapshotNodeStates(scene));
          const beforeSel = sm.getSelectedObjects().map((o) => o.uuid);
          const beforeUndoLen = sm.undoStack.length;
          const beforeRedoLen = sm.redoStack.length;
          const snap = extractSnap(scene, { idRegistry: agent._tx.ctx.ids });
          const intelRes = await registry.invokeTool('diag.intel', [{}], { enforcePolicy: true, caller: 'copilot_agent', readOnly: true });
          const spatialRes = await registry.invokeTool('diag.spatial', [{}], { enforcePolicy: true, caller: 'copilot_agent', readOnly: true });
          const framingRes = await registry.invokeTool('diag.framing', [null, {}], { enforcePolicy: true, caller: 'copilot_agent', readOnly: true });
          const deletedRes = await registry.invokeTool('diag.spatial', [{ targetId: 'obj_99' }], { enforcePolicy: true, caller: 'copilot_agent', readOnly: true });
          const dig = buildDigest(scene, { idRegistry: agent._tx.ctx.ids, snapshot: snap });
          assert.equal(intelRes.ok, true);
          assert.equal(spatialRes.ok, true);
          assert.equal(framingRes.ok, true);
          assert.equal(deletedRes.ok, false, 'Deleted object still in IdRegistry must fail closed');
          assert.equal(deletedRes.error?.code, 'E_NOT_FOUND');
          assert.equal(JSON.stringify(snapshotNodeStates(scene)), beforeNodes, 'Read-only Scene Intelligence must NEVER mutate userData/transforms/matrixWorld/boundingBox');
          assert.deepEqual(sm.getSelectedObjects().map((o) => o.uuid), beforeSel);
          assert.equal(sm.undoStack.length, beforeUndoLen);
          assert.equal(sm.redoStack.length, beforeRedoLen);
          assert.equal(rawObj.userData.agentId, undefined, 'Unassigned object must remain without userData.agentId');
          assert.equal(snap.entryByNode.get(regObj).agentId, regId);
          assert.equal(snap.entryByNode.get(rawObj).agentId, null);
          assert.equal(snap.entryByNode.get(rawObj).idStatus, 'unassigned');
          assert.equal(snap.entryByNode.get(dupClone).agentId, null, 'Duplicate clone must NOT steal registered owner agentId');
          assert.equal(snap.entryByNode.get(dupClone).idStatus, 'duplicate_conflict');
          assert.equal(intelRes.data.identitySummary.duplicateConflictCount, 1);
          assert.ok(intelRes.data.identitySummary.unassignedCount >= 1);
          assert.equal(dig.objects.find((o) => o.name === 'DupClone').agentId, null);
        });
      },
    },

    {
      id: 'GEOM-47-01',
      run() {
        const scene = new THREE.Scene();
        const floor = makeBox('Floor', 20, 0.2, 20, [0, -0.1, 0]);
        const ring = makeHollowFrameRing('HollowTable', 4, 2, 0.2, 0.8);
        const leg = makeBox('Leg', 0.4, 0.8, 0.4, [1.5, 0.4, 1.5]);
        const rimBox = makeBox('RimBox', 0.4, 0.4, 0.4, [1.5, 1.2, 0]);
        const holeBox = makeBox('HoleBox', 0.4, 0.4, 0.4, [0, 1.2, 0]);
        scene.add(floor, ring, leg, rimBox, holeBox);
        const byName = Object.fromEntries(analyzeSpatial(extractSnap(scene)).objects.map((o) => [o.name, o]));
        assert.equal(byName.RimBox.supportStatus, 'supported', 'Block on solid rim must be supported');
        assert.equal(byName.HoleBox.supportStatus, 'floating', 'Block hovering over center hole must be floating');
        assert.equal(byName.HoleBox.confidence, 'exact');

        const s2 = new THREE.Scene();
        s2.add(makeBox('FloatTable', 2, 0.2, 2, [0, 2.0, 0]), makeBox('FloatCup', 0.3, 0.3, 0.3, [0, 2.25, 0]));
        const m2 = Object.fromEntries(analyzeSpatial(extractSnap(s2)).objects.map((o) => [o.name, o]));
        assert.equal(m2.FloatTable.supportStatus, 'floating');
        assert.equal(m2.FloatCup.supportStatus, 'floating', 'Cup on floating table must NOT be marked supported');
        assert.equal(m2.FloatCup.floatingCluster, true);
      },
    },

    {
      id: 'GEOM-47-02',
      run() {
        const scene = new THREE.Scene();
        scene.add(
          makeBox('Floor', 10, 0.2, 10, [0, -0.1, 0]),
          makeBox('JambL', 0.2, 2.4, 0.2, [-0.8, 1.2, 0]),
          makeBox('JambR', 0.2, 2.4, 0.2, [0.8, 1.2, 0]),
          makeBox('Lintel', 1.8, 0.2, 0.2, [0, 2.5, 0]),
          makeBox('HoverInDoor', 0.4, 0.4, 0.4, [0, 0.7, 0]),
        );
        const sp = analyzeSpatial(extractSnap(scene));
        assert.equal(sp.objects.find((o) => o.name === 'HoverInDoor').supportStatus, 'floating', 'Object hovering inside doorway must be floating');
        assert.equal(sp.relations.filter((r) => r.relation === 'interpenetrating').length, 0);
      },
    },

    {
      id: 'GEOM-47-03',
      run() {
        const scene = new THREE.Scene();
        const barA = makeBox('BarA', 4, 0.2, 0.2, [0, 1, 0]);
        barA.rotation.y = Math.PI / 4;
        const barB = makeBox('BarB', 4, 0.2, 0.2, [0, 1, 0.6]);
        barB.rotation.y = Math.PI / 4;
        scene.add(barA, barB);
        assert.equal(analyzeSpatial(extractSnap(scene)).relations.filter((r) => r.relation === 'interpenetrating').length, 0,
          'Separated 45-degree bars with overlapping AABBs must NOT report interpenetration');
      },
    },

    {
      id: 'GEOM-47-04',
      run() {
        const hollowScene = new THREE.Scene();
        hollowScene.add(makeHollowRoomMesh('Room', 8, 4, 8), makeBox('Sofa', 1.5, 0.8, 0.8, [0, 0.4, 0]));
        const spHollow = analyzeSpatial(extractSnap(hollowScene));
        assert.equal(spHollow.relations.filter((r) => r.relation === 'interpenetrating').length, 0, 'Sofa inside hollow room must NOT report interpenetration');
        assert.ok(spHollow.relations.some((r) => r.relation === 'enclosed_in_cavity'), 'Sofa inside hollow room must be enclosed_in_cavity');

        const solidScene = new THREE.Scene();
        solidScene.add(makeBox('SolidBlock', 8, 4, 8, [0, 2, 0]), makeBox('Embedded', 1.5, 0.8, 0.8, [0, 2, 0]));
        const pen = analyzeSpatial(extractSnap(solidScene)).relations.find((r) => r.relation === 'interpenetrating');
        assert.ok(pen && pen.kind === 'embedded_in_solid' && pen.confidence === 'exact', 'Object embedded inside closed solid box MUST report interpenetrating/embedded_in_solid');
      },
    },

    {
      id: 'GEOM-47-05',
      run() {
        const scene = new THREE.Scene();
        const p1 = new THREE.Mesh(new THREE.PlaneGeometry(4, 4), new THREE.MeshStandardMaterial());
        p1.name = 'GlassA'; p1.position.set(0, 2, 0);
        const p2 = new THREE.Mesh(new THREE.PlaneGeometry(4, 4), new THREE.MeshStandardMaterial());
        p2.name = 'GlassB'; p2.position.set(0, 2, 0.0015);
        scene.add(p1, p2);
        const zf = analyzeSpatial(extractSnap(scene)).relations.find((r) => r.relation === 'coplanar_zfight_risk');
        assert.ok(zf, 'Two zero-thickness planes 1.5 mm apart MUST be flagged coplanar_zfight_risk');
        assert.ok(Math.abs(zf.separationMeters - 0.0015) < 0.0005, `Expected ~0.0015m sep, got ${zf.separationMeters}`);
        assert.equal(zf.confidence, 'exact');
      },
    },

    {
      id: 'GEOM-47-06',
      run() {
        const scene = new THREE.Scene();
        const emptyMesh = new THREE.Mesh(new THREE.BufferGeometry(), new THREE.MeshStandardMaterial());
        emptyMesh.name = 'EmptyGeo';
        scene.add(emptyMesh, makeBox('A', 2, 2, 2, [0, 1, 0]), makeBox('B', 2, 2, 2, [0.5, 1, 0]));
        const sp = analyzeSpatial(extractSnap(scene), { maxTriangleEvaluations: 4 });
        assert.equal(sp.incomplete, true);
        assert.ok(sp.truncationReasons.includes('MAX_TRIANGLE_EVALUATIONS'));
        assert.equal(sp.objects.find((o) => o.name === 'EmptyGeo').confidence, 'insufficient_data');
      },
    },

    {
      id: 'CAM-47-01',
      run() {
        const scene = new THREE.Scene();
        const rig = new THREE.Group();
        rig.position.set(0, 0, 10);
        const ortho = new THREE.OrthographicCamera(-5, 5, 5, -5, 1.0, 20.0);
        const persp = new THREE.PerspectiveCamera(50, 1.0, 1.0, 20.0);
        rig.add(ortho, persp);
        scene.add(
          rig,
          makeBox('Behind', 1, 1, 1, [0, 0, 15]),
          makeBox('BeforeNear', 0.2, 0.2, 0.2, [0, 0, 9.5]),
          makeBox('CrossNear', 1, 1, 1.8, [0, 0, 8.7]),
          makeBox('CrossFar', 1, 1, 2, [0, 0, -10.0]),
          makeBox('Wall', 6, 6, 0.2, [0, 0, 4]),
          makeBox('HiddenBox', 0.5, 0.5, 0.5, [0, 0, 0]),
          makeBox('Tiny', 0.002, 0.002, 0.002, [3, 3, 2]),
        );
        const snap = extractSnap(scene);
        const oMap = Object.fromEntries(analyzeFraming(snap, ortho, { viewport: { width: 1000, height: 1000 } }).objects.map((o) => [o.name, o]));
        assert.equal(oMap.Behind.status, 'behind_camera', 'Orthographic behind camera MUST be behind_camera (not flipped by clip.w=1)');
        assert.equal(oMap.BeforeNear.status, 'before_near_plane', 'Object in [0, near) must be before_near_plane');
        assert.equal(oMap.CrossNear.status, 'near_clipped');
        assert.equal(oMap.CrossFar.status, 'far_clipped');
        assert.equal(oMap.HiddenBox.occluded, true);
        assert.equal(oMap.Tiny.status, 'sub_pixel');

        const oNoVp = Object.fromEntries(analyzeFraming(snap, ortho, { viewport: null }).objects.map((o) => [o.name, o]));
        assert.equal(oNoVp.Tiny.viewportKnown, false);
        assert.notEqual(oNoVp.Tiny.status, 'sub_pixel', 'sub_pixel must NOT be emitted without real viewport dimensions');

        const pMap = Object.fromEntries(analyzeFraming(snap, persp, { viewport: { width: 1000, height: 1000 } }).objects.map((o) => [o.name, o]));
        assert.equal(pMap.Behind.status, 'behind_camera');
        assert.equal(pMap.BeforeNear.status, 'before_near_plane');

        // Rotated + translated parent rig (looking along -X world axis).
        const sRot = new THREE.Scene();
        const rotRig = new THREE.Group();
        rotRig.position.set(10, 0, 0);
        rotRig.rotation.y = Math.PI / 2;
        const rOrtho = new THREE.OrthographicCamera(-5, 5, 5, -5, 1.0, 20.0);
        const rPersp = new THREE.PerspectiveCamera(50, 1.0, 1.0, 20.0);
        rotRig.add(rOrtho, rPersp);
        sRot.add(rotRig, makeBox('InFrontRot', 1, 1, 1, [4, 0, 0]), makeBox('BehindRot', 1, 1, 1, [14, 0, 0]));
        const snapRot = extractSnap(sRot);
        for (const cam of [rOrtho, rPersp]) {
          const rm = Object.fromEntries(analyzeFraming(snapRot, cam, { viewport: { width: 800, height: 600 } }).objects.map((o) => [o.name, o]));
          assert.equal(rm.InFrontRot.status, 'framed', `Rotated ${cam.type} should frame [4,0,0]`);
          assert.equal(rm.BehindRot.status, 'behind_camera', `Rotated ${cam.type} should classify [14,0,0] as behind_camera`);
        }

        const insideRoom = makeHollowRoomMesh('CamRoom', 10, 10, 10);
        insideRoom.position.set(0, 0, 10);
        const sIn = new THREE.Scene(); sIn.add(rig.clone(), insideRoom);
        assert.equal(analyzeFraming(extractSnap(sIn), sIn.children[0].children[1]).objects[0].status, 'camera_inside');
      },
    },

    {
      id: 'DIG-47-01',
      run() {
        const scene = new THREE.Scene();
        for (let i = 0; i < 30; i += 1) {
          const heavy = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1, 4, 4, 4), new THREE.MeshStandardMaterial());
          heavy.name = `Heavy_${i}`; scene.add(heavy);
        }
        const p1 = makeBox('Pillar', 1, 1, 1, [0, 0, 0]);
        const p2 = makeBox('Pillar', 1, 1, 1, [5, 0, 0]);
        scene.add(p1, p2);
        const dig = buildDigest(scene, { selectedObjects: [p2], activeObject: p2, maxObjects: 24 });
        assert.equal(dig.objects[0].name, 'Pillar');
        assert.equal(dig.objects[0].selected, true);
        assert.equal(dig.objects[0].position[0], 5, 'Must promote the exact selected duplicate-name instance');
        assert.equal(dig.objects.filter((o) => o.selected).length, 1);

        const geom = new THREE.BoxGeometry(1, 1, 1);
        const posCount = geom.attributes.position.count;
        const si = new Uint16Array(posCount * 4);
        const sw = new Float32Array(posCount * 4);
        for (let i = 0; i < posCount; i += 1) sw[i * 4] = 1.0;
        geom.setAttribute('skinIndex', new THREE.BufferAttribute(si, 4));
        geom.setAttribute('skinWeight', new THREE.BufferAttribute(sw, 4));
        const bone = new THREE.Bone();
        const sk = new THREE.SkinnedMesh(geom, new THREE.MeshStandardMaterial());
        sk.name = 'RigActor'; sk.add(bone);
        sk.bind(new THREE.Skeleton([bone], [new THREE.Matrix4().identity()]));
        sk.boundingBox = new THREE.Box3(new THREE.Vector3(-0.5, -0.5, -0.5), new THREE.Vector3(0.5, 0.5, 0.5));
        bone.position.set(4, 0, 0);
        const sSk = new THREE.Scene(); sSk.add(sk);
        const eSk = extractSnap(sSk).entryByNode.get(sk);
        assert.equal(eSk.boundsMode, 'skinned_live', 'SkinnedMesh must compute live bone-transformed bounds');
        assert.ok(eSk.aabb.minX > 3.0, `Expected live minX > 3.0 after bone translation, got ${eSk.aabb.minX}`);
        assert.equal(sk.boundingBox.min.x, -0.5, 'Must NOT mutate cached mesh.boundingBox');

        const txt = formatDigest(dig, { maxChars: 600 });
        assert.ok(txt.length <= 600);
        const lines = txt.split('\n');
        assert.equal(lines[lines.length - 1], '…', 'Should truncate at whole-line boundary ending with ellipsis line');
      },
    },

    {
      id: 'PERF-47-01',
      run() {
        // True mid-run cancellation during extractSnap (aborts inside getter on node #300 while signal starts un-aborted).
        const cancelScene = new THREE.Scene();
        const acSnap = new AbortController();
        const seenNodes = new Set();
        for (let i = 0; i < 1000; i += 1) {
          const m = makeBox(`C_${i}`, 1, 1, 1, [i, 0, 0]);
          const origUd = m.userData;
          Object.defineProperty(m, 'userData', {
            configurable: true,
            get() {
              seenNodes.add(i);
              if (seenNodes.size === 300 && !acSnap.signal.aborted) {
                acSnap.abort(Object.assign(new Error('Mid-run snap cancel'), { code: 'E_CANCELLED' }));
              }
              return origUd;
            },
          });
          cancelScene.add(m);
        }
        assert.throws(() => extractSnap(cancelScene, { signal: acSnap.signal }), (err) => err?.code === 'E_CANCELLED');
        assert.ok(seenNodes.size >= 300 && seenNodes.size < 700, `Expected mid-run abort before 700 nodes, got ${seenNodes.size}`);

        // Dense pile hits MAX_BROADPHASE_COMPARISONS & mid-run cancel during spatial.
        const pile = new THREE.Scene();
        for (let i = 0; i < 400; i += 1) pile.add(makeBox(`B_${i}`, 2, 2, 2, [0, 0, 0]));
        const snapPile = extractSnap(pile);
        const acSp = new AbortController();
        let triAccess = 0;
        const origPos = snapPile.meshes[0].rawObject.geometry.attributes.position;
        const proxyAttr = new Proxy(origPos, {
          get(target, prop) {
            if (prop === 'getX') {
              return (idx) => {
                triAccess += 1;
                if (triAccess === 50 && !acSp.signal.aborted) {
                  acSp.abort(Object.assign(new Error('Mid-run spatial cancel'), { code: 'E_CANCELLED' }));
                }
                return target.getX(idx);
              };
            }
            const v = target[prop];
            return typeof v === 'function' ? v.bind(target) : v;
          },
        });
        snapPile.meshes[0].rawObject.geometry.setAttribute('position', proxyAttr);
        assert.throws(() => analyzeSpatial(snapPile, { signal: acSp.signal }), (err) => err?.code === 'E_CANCELLED');
        snapPile.meshes[0].rawObject.geometry.setAttribute('position', origPos);

        const dense = analyzeSpatial(snapPile, { maxBroadphaseComparisons: 500, includeSymmetry: false });
        assert.equal(dense.incomplete, true);
        assert.ok(dense.truncationReasons.includes('MAX_BROADPHASE_COMPARISONS'));

        const instScene = new THREE.Scene();
        const inst = new THREE.InstancedMesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial(), 50000);
        const dummy = new THREE.Matrix4();
        for (let i = 0; i < 50000; i += 1) { dummy.makeTranslation(i * 0.1, 0, 0); inst.setMatrixAt(i, dummy); }
        instScene.add(inst);
        const instSnap = extractSnap(instScene, { maxInstanceEvaluations: 1000 });
        assert.equal(instSnap.workStats.incomplete, true);
        assert.ok(instSnap.workStats.truncationReasons.includes('MAX_INSTANCE_EVALUATIONS'));
        assert.ok(instSnap.workStats.instanceEvaluations === 1000);

        const deep = new THREE.Scene();
        let dCur = deep;
        for (let i = 0; i < 10000; i += 1) { const g = new THREE.Group(); dCur.add(g); dCur = g; }
        dCur.add(makeBox('Leaf10k', 1, 1, 1, [0, 0, 0]));
        const deepSnap = extractSnap(deep, { maxDepth: 10005, maxNodes: 10050 });

        const sparse = new THREE.Scene();
        for (let i = 0; i < 1000; i += 1) sparse.add(makeBox(`S_${i}`, 1, 1, 1, [(i % 50) * 4, 0.5, Math.floor(i / 50) * 4]));
        const spSnap = extractSnap(sparse);
        const spRes = analyzeSpatial(spSnap, { includeSymmetry: false });
        console.log(`    [BENCH] sparse1000: snap=${spSnap.workStats.elapsedMs}ms spatial=${spRes.workStats.elapsedMs}ms cmp=${spRes.workStats.broadphaseComparisons} | dense400(cap=500): ${dense.workStats.elapsedMs}ms | deep10k: ${deepSnap.workStats.elapsedMs}ms | inst50k(cap=1k): ${instSnap.workStats.elapsedMs}ms`);
      },
    },
  ];
}

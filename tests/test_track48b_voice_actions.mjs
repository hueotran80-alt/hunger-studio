/**
 * Track 4.8B Realtime Voice Actions, Confirmation, Preview & Undo Regression Suite.
 * Exported via createTrack48bProbes(deps) so test_track48b_mutation_gate.mjs runs identical assertions.
 * Uses real THREE, real SceneManager, real CommandRegistry, real AgentAPI, and real LiveVoiceCoordinator.
 */
import { adversarialVoiceProbes } from './track4/voice_48b_adversarial.mjs';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as THREE from 'three';
import { makeHost48b, tick, waitFor } from './track4/voice_48b_helpers.mjs';

export function createTrack48bProbes(deps = {}) {
  return [
    ...adversarialVoiceProbes(deps),
    {
      id: 'V48B-01',
      title: 'Multi-step plan (create 2m box on floor + orange material) stages -> previews -> 1 confirm -> real mesh -> confirmed Undo',
      async run() {
        const h = await makeHost48b(deps);
        const { res, ws } = await h.start('actions');
        assert.equal(res.ok, true);
        const setupDecl = ws.sent[0]?.setup?.tools?.[0]?.functionDeclarations || [];
        assert.ok(setupDecl.length === 22, `Expected 22 declarations in actions mode, got ${setupDecl.length}`);
        assert.ok(setupDecl.every((d) => d.behavior === 'BLOCKING'), 'Actions mode declarations must explicitly set behavior=BLOCKING');
        assert.ok(!setupDecl.some((d) => ['exec', 'studio_call_tool', 'studio_generate_3d', 'voice_redo'].includes(d.name)), 'Forbidden/deferred tools must not be declared');

        const baseObjCount = h.sm.objects.size;
        h.emitToolCall(ws, [
          { id: 'c1', name: 'object_create', args: { type: 'cube', name: 'OrangeBox', dimensions: { size: 2 }, position: [0, 1, 0] } },
          { id: 'c2', name: 'material_set', args: { agentId: '$step_1.agentId', baseColor: '#e67e22', roughness: 0.35 } },
        ]);
        await waitFor(() => h.lastToolResponses(ws).length >= 2);
        const stagedResps = h.lastToolResponses(ws);
        assert.equal(stagedResps[0].response.executed, false, 'Tier 2 create must be staged, never executed immediately');
        assert.equal(stagedResps[0].response.status, 'staged_in_plan');
        assert.equal(stagedResps[0].response.code, 'E_APPROVAL_REQUIRED');
        assert.equal(stagedResps[0].response.stepRef, '$step_1.agentId');
        assert.equal(stagedResps[1].response.executed, false, 'Tier 2 material_set must be staged');
        assert.equal(stagedResps[1].response.status, 'staged_in_plan');
        // Zero production mutation before confirmation!
        assert.equal(h.sm.objects.size, baseObjCount, 'SceneManager.objects must remain unchanged before human confirmation');
        assert.equal(h.sm.undoStack.length, 0, 'undoStack must remain 0 before confirmation');
        assert.ok(h.coord.previewManager.isVisible, 'Visual preview must be active before confirmation');
        assert.equal(h.coord.previewManager.summary.items[0].precision, 'exact_ghost');
        assert.equal(h.coord.previewManager.summary.swatchColor, '#e67e22');

        h.emitTurnComplete(ws);
        assert.equal(h.coord.planManager.state, 'AWAITING_APPROVAL');
        assert.equal(h.coord.phase, 'confirming');

        // Confirm whole plan ONCE via trusted UI click
        const execRes = await h.confirm();
        assert.equal(execRes.ok, true, `Plan execution should succeed: ${JSON.stringify(execRes)}`);
        assert.equal(execRes.status, 'COMPLETED');
        assert.equal(h.coord.previewManager.isVisible, false, 'Preview must be disposed after commit');
        const created = h.sm.scene.getObjectByName('OrangeBox');
        assert.ok(created, 'OrangeBox mesh must exist in production scene after confirmation');
        const box = new THREE.Box3().setFromObject(created);
        assert.ok(Math.abs(box.min.y - 0) < 1e-3 && Math.abs(box.max.y - 2) < 1e-3, `Box must sit on floor y=[0,2], got [${box.min.y},${box.max.y}]`);
        assert.equal(created.material.color.getHexString(), 'e67e22', 'Material color must be committed orange #e67e22');
        assert.equal(h.coord.turnHistory.canUndo, true);
        assert.equal(h.coord.turnHistory.latest.trace.committedTxIds.length, 2);

        // Request Undo -> MUST ALSO stage confirmation (Decision 1A)!
        const undoStage = h.coord.requestUndoLastTurn();
        assert.equal(undoStage.ok, true);
        assert.ok(h.sm.scene.getObjectByName('OrangeBox'), 'Undo must NOT execute before human confirmation');
        const undoExec = await h.confirm();
        assert.equal(undoExec.ok, true);
        assert.equal(h.sm.scene.getObjectByName('OrangeBox'), undefined, 'Confirmed Undo must restore scene cleanly');
        assert.equal(h.sm.objects.size, baseObjCount);
        h.coord.dispose();
      },
    },
    {
      id: 'V48B-02',
      title: 'Spoken revision ("đồng ý, nhưng đổi sang màu xanh") revokes old approval, bumps revision, never commits orange',
      async run() {
        const h = await makeHost48b(deps);
        const { ws } = await h.start('actions');
        h.emitToolCall(ws, [
          { id: 'r1', name: 'object_create', args: { type: 'cube', name: 'RevBox', dimensions: { size: 2 }, position: [0, 1, 0], color: '#e67e22' } },
        ]);
        await waitFor(() => h.lastToolResponses(ws).length >= 1);
        h.emitTurnComplete(ws);
        const planBefore = h.coord.planManager.activePlan;
        const planId = planBefore.planId;
        assert.equal(planBefore.revision, 1);

        // Arm post-presentation speech and send compound revise clause
        h.emitInputTranscript(ws, 'đồng ý, nhưng đổi sang màu xanh', true);
        await tick(25);
        assert.equal(h.sm.scene.getObjectByName('RevBox'), undefined, 'Compound clause with "nhưng đổi" must NEVER auto-commit orange!');
        assert.equal(h.coord.planManager.activePlan.revision, 2, 'Revision must bump to 2 on revision request');
        assert.equal(h.coord.planManager.activePlan.planId, planId);

        // Stage revised blue plan
        h.emitToolCall(ws, [
          { id: 'r2', name: 'object_create', args: { type: 'cube', name: 'RevBox', dimensions: { size: 3 }, position: [0, 1.5, 0], color: '#3b82f6' } },
        ]);
        await waitFor(() => h.lastToolResponses(ws).length >= 2);
        h.emitTurnComplete(ws);
        assert.equal(h.coord.planManager.activePlan.revision, 2);
        assert.equal(h.coord.previewManager.summary.swatchColor, '#3b82f6');

        // Spoken confirmation after presentation commits revised blue 3m box
        h.emitInputTranscript(ws, 'xác nhận ' + h.coord.planManager.activePlan.challenge, true);
        await waitFor(() => Boolean(h.sm.scene.getObjectByName('RevBox')));
        const box = h.sm.scene.getObjectByName('RevBox');
        assert.equal(box.material.color.getHexString(), '3b82f6', 'Committed mesh must be blue, never orange');
        h.coord.dispose();
      },
    },
    {
      id: 'V48B-03',
      title: 'Trusted Approval Boundary (P0): forged WeakMap proof, fake approve callback, External MCP confirmed:true & double-consume all fail closed',
      async run() {
        const h = await makeHost48b(deps);
        const cubeId = h.getCubeId();
        let uiConfirmCalled = 0;
        h.setUiConfirm(async () => { uiConfirmCalled += 1; return false; });

        // 1. Forged plain-object proof MUST fail closed on scene.delete without calling ui.confirm
        const forged = await h.registry.invokeTool('scene.delete', [cubeId, { confirm: true }], {
          caller: 'copilot_agent',
          confirmed: true,
          voiceApprovalProof: { kind: 'wbs_voice_approval', scope: 'destructive', toolId: 'scene.delete' },
        });
        assert.equal(forged.ok, false, 'Forged plain-object voiceApprovalProof must fail closed');
        assert.equal(forged.error?.code, 'E_PERMISSION');
        assert.equal(uiConfirmCalled, 0, 'Forged proof must fail closed without falling back to ui.confirm');
        assert.ok(h.sm.scene.getObjectByName('ExistingCube'), 'Cube must survive forged proof');

        // 2. External MCP caller with confirmed:true + {confirm:true} (no proof) STILL goes through ctx.ui.confirm()!
        const mcpRes = await h.registry.invokeTool('scene.delete', [cubeId, { confirm: true }], {
          caller: 'external_mcp',
          confirmed: true,
        });
        assert.equal(mcpRes.ok, false, 'External MCP destructive call must fail when ctx.ui.confirm returns false');
        assert.equal(mcpRes.error?.code, 'E_PERMISSION');
        assert.equal(uiConfirmCalled, 1, 'External MCP must still invoke ctx.ui.confirm()');
        assert.ok(h.sm.scene.getObjectByName('ExistingCube'), 'Cube must survive declined External MCP delete');

        // Observe a genuine proof only inside dispatch, before the coordinator revokes it.
        const { ws } = await h.start('actions');
        h.emitToolCall(ws, [{ id: 'clear', name: 'scene_clear', args: {} }]);
        await waitFor(() => h.lastToolResponses(ws).length);
        h.emitTurnComplete(ws);
        assert.equal(h.coord.planManager.state, 'AWAITING_APPROVAL');
        await h.confirm();
        const proof = h.coord.planManager.activePlan.approvedPlanProof;
        const misuse = await h.registry.invokeTool('scene.delete', [cubeId], {
          caller: 'copilot_agent', confirmed: true, voiceApprovalProof: proof,
        });
        assert.equal(misuse.ok, false, 'Plan proof must NEVER authorize destructive action');
        const invoke = h.registry.invokeTool.bind(h.registry);
        let external, replay;
        h.registry.invokeTool = async (tool, args, ctx) => {
          if (tool !== 'scene.clear') return invoke(tool, args, ctx);
          external = await invoke(tool, args, { ...ctx, caller: 'external_mcp' });
          const first = await invoke(tool, args, ctx);
          await h.agent.object.create({ type: 'cube', name: 'SecondCube' });
          replay = await invoke(tool, args, { caller: 'copilot_agent', confirmed: true, voiceApprovalProof: ctx.voiceApprovalProof });
          return first;
        };
        const result = await h.confirm();
        assert.equal(external?.ok, false, 'External caller must not consume a live proof');
        assert.equal(result.ok, true, 'Genuine proof must work once');
        assert.equal(replay?.ok, false, 'Consumed destructive proof MUST fail closed on second use');
        assert.equal(replay.error?.code, 'E_PERMISSION');
        assert.ok(h.sm.scene.getObjectByName('SecondCube'));
        h.coord.dispose();
      },
    },
    {
      id: 'V48B-04',
      title: 'Spoken confirmation evidence (P0): rejects finished!=true, pre-presentation OK, negation, generic OK for destructive, and scene.clear via voice/untrusted UI',
      async run() {
        const h = await makeHost48b(deps);
        const cubeId = h.getCubeId();
        const { ws } = await h.start('actions');

        // Stage scene_delete
        h.emitToolCall(ws, [{ id: 'd1', name: 'scene_delete', args: { agentId: cubeId } }]);
        await waitFor(() => h.lastToolResponses(ws).length >= 1);
        h.emitTurnComplete(ws);
        assert.equal(h.coord.planManager.state, 'AWAITING_APPROVAL');
        await h.confirm();
        assert.equal(h.coord.planManager.state, 'AWAITING_DESTRUCTIVE_APPROVAL');
        const phrase = 'xác nhận xóa ExistingCube ' + h.coord.planManager.activePlan.challenge;
        // (a) Stale transcript without current challenge -> MUST be ignored!
        h.emitInputTranscript(ws, 'xác nhận xóa ExistingCube', true);
        await tick(20);
        assert.ok(h.sm.scene.getObjectByName('ExistingCube'), 'Stale pre-presentation transcript must NOT execute delete');

        // (b) Current challenge but finished=false OR omitted finished -> MUST be ignored!
        h.emitInputTranscript(ws, phrase, false);
        h.emitInputTranscript(ws, phrase, null);
        await tick(20);
        assert.ok(h.sm.scene.getObjectByName('ExistingCube'), 'Missing explicit finished===true must NOT approve');

        // (c) Generic "OK" / "có" / "ừ" / "làm đi" for destructive -> MUST be rejected (not confirm_destructive)!
        for (const phrase of ['OK', 'có', 'ừ', 'làm đi', 'ừm đợi chút']) {
          h.emitInputTranscript(ws, phrase, true);
          await tick(15);
          assert.ok(h.sm.scene.getObjectByName('ExistingCube'), `Generic/ambiguous "${phrase}" must NOT confirm delete`);
        }

        // (d) Explicit target-matched spoken confirmation -> executes delete!
        h.emitInputTranscript(ws, phrase, true);
        await waitFor(() => !h.sm.scene.getObjectByName('ExistingCube'));
        assert.equal(h.sm.scene.getObjectByName('ExistingCube'), undefined, 'Target-matched spoken destructive confirm must delete ExistingCube');

        // (e) scene.clear -> voice AND untrusted UI click MUST FAIL; ONLY trusted UI click succeeds!
        await h.agent.object.create({ type: 'cube', name: 'KeepMe' });
        h.emitToolCall(ws, [{ id: 'clr1', name: 'scene_clear', args: {} }]);
        await waitFor(() => h.lastToolResponses(ws).length >= 2);
        h.emitTurnComplete(ws);
        await h.confirm();
        h.emitInputTranscript(ws, 'xác nhận xóa toàn cảnh ' + h.coord.planManager.activePlan.challenge, true);
        await tick(20);
        assert.ok(h.sm.scene.getObjectByName('KeepMe'), 'scene.clear must NEVER be confirmed by voice');

        const untrustedRes = await h.coord.confirmPendingPlan({ challenge: h.coord.planManager.activePlan.challenge, event: { isTrusted: false } });
        assert.equal(untrustedRes.ok, false, 'scene.clear must reject untrusted synthetic UI click');
        assert.equal(untrustedRes.code, 'E_UI_CONFIRM_REQUIRED');
        assert.ok(h.sm.scene.getObjectByName('KeepMe'));

        const trustedRes = await h.confirm();
        assert.equal(trustedRes.ok, true, `Trusted UI click must execute scene.clear: ${JSON.stringify(trustedRes)}`);
        assert.equal(h.sm.scene.getObjectByName('KeepMe'), undefined);
        h.coord.dispose();
      },
    },
    {
      id: 'V48B-05',
      title: 'Whole-plan confirm pauses before destructive step; rejecting destructive preserves earlier commits & skips dependents; cad.boolean(removeTool:true) escalates',
      async run() {
        const h = await makeHost48b(deps, { withSecondBox: true });
        const cubeId = h.getCubeId();
        const box2Id = h.getBox2Id();
        const { ws } = await h.start('actions');

        // Risk escalation check: cad.boolean with removeTool:true MUST require separate destructive confirmation!
        const boolSpec = h.mods.specsMod.lookupVoiceToolSpec('cad_boolean');
        const safeRisk = h.mods.specsMod.classifyVoiceActionRisk(boolSpec, [{ targetId: cubeId, toolId: box2Id, op: 'cut', removeTool: false }]);
        const destRisk = h.mods.specsMod.classifyVoiceActionRisk(boolSpec, [{ targetId: cubeId, toolId: box2Id, op: 'cut', removeTool: true }]);
        assert.equal(safeRisk.requiresSeparateDestructive, false);
        assert.equal(destRisk.requiresSeparateDestructive, true, 'cad.boolean(removeTool:true) must escalate to destructive');

        // Mixed plan: step 1 create -> step 2 delete (destructive) -> step 3 material_set
        h.emitToolCall(ws, [
          { id: 'm1', name: 'object_create', args: { type: 'sphere', name: 'KeptSphere', position: [2, 1, 0] } },
          { id: 'm2', name: 'scene_delete', args: { agentId: cubeId } },
          { id: 'm3', name: 'material_set', args: { agentId: '$step_1.agentId', baseColor: '#22c55e' } },
        ]);
        await waitFor(() => h.lastToolResponses(ws).length >= 3);
        h.emitTurnComplete(ws);

        // Confirm whole plan -> executes step 1, then PAUSES at step 2!
        const pauseRes = await h.confirm();
        assert.equal(pauseRes.status, 'AWAITING_DESTRUCTIVE_APPROVAL', 'Plan confirmation must NOT auto-execute destructive step 2');
        assert.ok(h.sm.scene.getObjectByName('KeptSphere'), 'Step 1 should have committed');
        assert.ok(h.sm.scene.getObjectByName('ExistingCube'), 'Step 2 destructive delete must wait for separate confirmation');

        // Reject destructive step 2 via spoken "không, đừng xóa"
        h.emitInputTranscript(ws, 'không, đừng xóa', true);
        await tick(25);
        assert.ok(h.sm.scene.getObjectByName('ExistingCube'), 'Rejected delete must keep ExistingCube');
        assert.ok(h.sm.scene.getObjectByName('KeptSphere'), 'Step 1 stays committed');
        assert.equal(h.coord.turnHistory.canUndo, true, 'Already-committed step 1 must be recorded in VoiceTurnHistory for Undo');
        h.coord.dispose();
      },
    },
    {
      id: 'V48B-06',
      title: 'Multi-signal drift (listener + sync checkDriftSync without listener) rejects stale plan; viewport camera orbit does NOT false-drift',
      async run() {
        const h = await makeHost48b(deps);
        const cubeId = h.getCubeId();
        const { ws } = await h.start('actions');

        h.emitToolCall(ws, [{ id: 'dr1', name: 'object_transform', args: { agentId: cubeId, position: [5, 0.5, 0] } }]);
        await waitFor(() => h.lastToolResponses(ws).length >= 1);
        h.emitTurnComplete(ws);

        // Viewport camera orbit must NOT cause drift!
        h.engine.camera.position.set(12, 8, 12);
        h.engine.camera.updateMatrixWorld(true);
        const noDrift = h.coord.planManager.checkDriftSync({ sceneManager: h.sm, agent: h.agent, mode: 'actions' });
        assert.equal(noDrift.ok, true, 'Unrelated viewport camera orbit must not invalidate plan');

        // Direct mesh property mutation WITHOUT firing SceneManager event -> checkDriftSync MUST catch it!
        h.initialMeshes.cube.position.set(9, 0.5, 0);
        const syncDrift = await h.confirm();
        assert.equal(syncDrift.ok, false, 'Synchronous drift revalidation must catch direct transform change even without event');
        assert.equal(syncDrift.code, 'E_CONFIRM_STALE');
        assert.equal(h.initialMeshes.cube.position.x, 9, 'Stale plan must NOT overwrite user edit');
        h.coord.dispose();
      },
    },
    {
      id: 'V48B-07',
      title: 'Preview isolation (3B): 0 SceneManager/undo/SceneIntelligence/raycast/export leakage & 0 GPU disposal leak over 10 cycles',
      async run() {
        const h = await makeHost48b(deps);
        const cubeId = h.getCubeId();
        const { ws } = await h.start('actions');
        const origGeo = h.initialMeshes.cube.geometry;
        const origMat = h.initialMeshes.cube.material;
        let origGeoDisposed = 0; let origMatDisposed = 0;
        const origGeoDispose = origGeo.dispose.bind(origGeo);
        const origMatDispose = origMat.dispose.bind(origMat);
        origGeo.dispose = () => { origGeoDisposed += 1; origGeoDispose(); };
        origMat.dispose = () => { origMatDisposed += 1; origMatDispose(); };

        const baseCount = h.sm.objects.size;
        for (let i = 0; i < 10; i += 1) {
          h.emitToolCall(ws, [
            { id: `pv_a_${i}`, name: 'object_create', args: { type: 'cube', name: `Ghost_${i}`, position: [i, 1, 0], color: '#ff6600' } },
            { id: `pv_b_${i}`, name: 'scene_delete', args: { agentId: cubeId } },
          ]);
          await waitFor(() => h.coord.previewManager.isVisible);
          // Inspect live production surfaces WHILE preview is active!
          assert.equal(h.sm.objects.size, baseCount, 'Preview must NEVER insert into SceneManager.objects');
          assert.equal(h.sm.undoStack.length, 0, 'Preview must NEVER touch undoStack');
          const intel = await h.agent.diag.intel({});
          assert.equal(intel.ok, true);
          assert.equal(intel.data.budget.meshCount, baseCount, 'diag.intel must exclude preview meshes');
          const spatial = await h.agent.diag.spatial({});
          assert.equal(spatial.ok, true);
          assert.equal(spatial.data.objects.length, baseCount, 'diag.spatial must ignore preview ghosts');
          const framing = await h.agent.diag.framing(null, {});
          assert.equal(framing.ok, true);
          assert.equal(framing.data.objects.length, baseCount, 'diag.framing must ignore preview ghosts');
          const findRes = await h.agent.scene.find({ name: 'Ghost_' });
          assert.equal(findRes.ok, true);
          assert.equal(findRes.data.length, 0, 'scene.find must never see preview ghosts');
          assert.ok(!JSON.stringify(h.sm.scene.toJSON()).includes('__WBS_VOICE_PREVIEW_ROOT__'), 'Preview leaked into export');
          const root = h.engine.voicePreviewScene.getObjectByName('__WBS_VOICE_PREVIEW_ROOT__');
          assert.ok(root && root.userData.isHelper === true && root.userData.isSystemObject === true && root.userData.excludeFromAgent === true, 'Preview root must carry strict isolation tags');
          // Raycast must return 0 hits on preview meshes
          const rc = new THREE.Raycaster(new THREE.Vector3(i, 1, 5), new THREE.Vector3(0, 0, -1));
          assert.equal(rc.intersectObject(root, true).length, 0, 'Preview meshes must disable raycast');

          h.coord.cancelPendingPlan();
          assert.equal(h.coord.previewManager.isVisible, false);
        }
        assert.equal(origGeoDisposed, 0, 'Preview cleanup must NEVER dispose production geometry');
        assert.equal(origMatDisposed, 0, 'Preview cleanup must NEVER dispose production material');
        assert.equal(h.coord.previewManager.stats.liveOwnedGeos, 0, '0 leaked preview geometries after 10 cycles');
        assert.equal(h.coord.previewManager.stats.liveOwnedMats, 0, '0 leaked preview materials after 10 cycles');
        h.coord.dispose();
      },
    },
    {
      id: 'V48B-08',
      title: 'Concurrency, Barge-in, Stop during slow async op (0 late commit), Non-evicting callId replay (513+), Undo drift & Readonly/Tier1',
      async run() {
        const h = await makeHost48b(deps);
        const cubeId = h.getCubeId();
        const { ws } = await h.start('actions');

        // 1. Tier 1 navigation (scene.select) executes immediately with zero fake committedTxId
        h.emitToolCall(ws, [{ id: 'nav1', name: 'scene_select', args: { ids: [cubeId] } }]);
        await waitFor(() => h.lastToolResponses(ws).length >= 1);
        const navResp = h.lastToolResponses(ws).at(-1).response;
        assert.equal(navResp.ok, true);
        assert.equal(navResp.data.committedTxId, undefined, 'Tier 1 scene.select must NOT emit fake committedTxId');
        assert.equal(h.coord.turnHistory.canUndo, false, 'Tier 1 select must NOT push VoiceTurnHistory');

        // 2. Two back-to-back toolCall batches serialize strictly via FIFO _opQueue (start A -> end A -> start B -> end B)
        const order = [];
        const origDispatch = h.coord._dispatcher.dispatchOne.bind(h.coord._dispatcher);
        h.coord._dispatcher.dispatchOne = async (call, opts) => {
          order.push(`start:${call.id}`);
          await tick(call.id === 'qA' ? 35 : 5);
          const out = await origDispatch(call, opts);
          order.push(`end:${call.id}`);
          return out;
        };
        h.emitToolCall(ws, [{ id: 'qA', name: 'scene_info', args: { agentId: cubeId } }]);
        h.emitToolCall(ws, [{ id: 'qB', name: 'scene_info', args: { agentId: cubeId } }]);
        await waitFor(() => order.length >= 4);
        assert.deepEqual(order.slice(0, 4), ['start:qA', 'end:qA', 'start:qB', 'end:qB'], `FIFO batch serialization broken: ${JSON.stringify(order)}`);
        h.coord._dispatcher.dispatchOne = origDispatch;

        // 3. Barge-in while AI asks confirmation preserves pending plan and its challenge
        h.emitToolCall(ws, [{ id: 'bi1', name: 'scene_rename', args: { agentId: cubeId, name: 'RenamedCube' } }]);
        await waitFor(() => Boolean(h.coord.planManager.activePlan));
        h.emitTurnComplete(ws);
        assert.equal(h.coord.planManager.state, 'AWAITING_APPROVAL');
        h.emitInterrupted(ws);
        assert.equal(h.coord.planManager.state, 'AWAITING_APPROVAL', 'Barge-in while confirming must keep pending plan alive');
        assert.match(h.coord.planManager.activePlan.challenge, /^\d{4}$/);
        h.coord.cancelPendingPlan();

        // 4. Stop during slow async tool execution -> revokes execution & 0 late commit after settle
        let releaseSlow = null;
        h.registry.registerTool({
          id: 'cad.primitive', category: 'cad', public: true, readOnly: false, destructive: false, txMode: 'shallow',
          handler: async (_args, execCtx) => {
            await new Promise((r) => { releaseSlow = r; });
            return h.agent._invokeWithContext('object.create', [{ type: 'cube', name: 'LateGhostCad' }], execCtx);
          },
        }, { replace: true });
        h.emitToolCall(ws, [{ id: 'slow1', name: 'cad_primitive', args: { primitive: 'box', name: 'LateGhostCad' } }]);
        await waitFor(() => Boolean(h.coord.planManager.activePlan));
        h.emitTurnComplete(ws);
        const execPromise = h.confirm();
        await waitFor(() => typeof releaseSlow === 'function');
        h.coord.stopTurn();
        releaseSlow();
        await execPromise;
        await tick(60);
        assert.equal(h.sm.scene.getObjectByName('LateGhostCad'), undefined, 'Stop during slow async op must NEVER allow late scene commit');
        h.emitTurnComplete(ws); // close cancelled turn boundary before next turn

        // 5. Non-evicting write callId Set (513+ calls NEVER replay call #1)
        const pm = h.coord.planManager;
        assert.equal(pm.recordWriteCallId('w_replay_1').ok, true);
        for (let i = 2; i <= 520; i += 1) assert.equal(pm.recordWriteCallId(`w_replay_${i}`).ok, true);
        const replayCheck = pm.recordWriteCallId('w_replay_1');
        assert.equal(replayCheck.ok, false);
        assert.equal(replayCheck.duplicate, true, 'Write callId #1 must NEVER be evicted after 520 calls');

        // 6. Undo after manual edit fails with E_HISTORY_DRIFT and preserves manual edit + Text Copilot trace isolation
        h.emitToolCall(ws, [{ id: 'u1', name: 'object_create', args: { type: 'cube', name: 'VoiceCube' } }]);
        await waitFor(() => Boolean(h.coord.planManager.activePlan));
        h.emitTurnComplete(ws);
        await h.confirm();
        assert.ok(h.sm.scene.getObjectByName('VoiceCube'));
        assert.equal(h.copilot._lastAgentTurnTrace, undefined, 'Voice turn must NOT overwrite Text Copilot _lastAgentTurnTrace');

        // Manual edit pushed on top of undoStack
        const manualMesh = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial());
        manualMesh.name = 'ManualUserMesh';
        h.sm.addObject(manualMesh, null, true, true);
        const undoStage = h.coord.requestUndoLastTurn();
        assert.equal(undoStage.ok, true);
        const undoFail = await h.confirm();
        assert.equal(undoFail.ok, false, 'Voice Undo must fail closed when manual edit is on top of undoStack');
        assert.equal(undoFail.observations[0].error.code, 'E_HISTORY_DRIFT');
        assert.ok(h.sm.scene.getObjectByName('ManualUserMesh'), 'Manual user mesh must be preserved');

        // 7. toolCallCancellation rolls back consecutive owned txId via expectedUndoTxId; non-owned blocks cleanly
        const rbBlocked = await h.coord.turnHistory.rollbackCancelledCalls({
          cancelledCallIds: ['u1'],
          callTxEntries: [{ callId: 'u1', txId: h.coord.turnHistory.latest.trace.committedTxIds[0] }],
          commandRegistry: h.registry, agent: h.agent, execPolicy: { readOnly: false },
        });
        assert.equal(rbBlocked.ok, false);
        assert.equal(rbBlocked.code, 'E_HISTORY_DRIFT', 'rollbackCancelledCalls must not cross manual edit');

        // 8. Switching back to readonly / BYOK revoke clears preview & revokes approvals; autoRunCode=false locks Actions
        h.emitToolCall(ws, [{ id: 'pv_rev', name: 'scene_rename', args: { agentId: cubeId, name: 'TmpName' } }]);
        await waitFor(() => h.coord.previewManager.isVisible);
        const modePromise = h.coord.setActionMode('readonly');
        const prevWsCount = h.wsHarness.sockets.length;
        await waitFor(() => h.wsHarness.sockets.length > prevWsCount);
        h.wsHarness.sockets.at(-1).openAndReady();
        await modePromise;
        assert.equal(h.coord.actionMode, 'readonly');
        assert.equal(h.coord.previewManager.isVisible, false, 'Switching to readonly must clear preview');
        h.coord.handleCredentialChange('gemini');
        assert.equal(h.coord.phase, 'error');
        h.copilot.settings.autoRunCode = false;
        const locked = await h.coord.setActionMode('actions');
        assert.equal(locked.ok, false);
        assert.equal(locked.code, 'E_PERMISSION');
        h.coord.dispose();
      },
    },
  ];
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const probes = createTrack48bProbes();
  for (const probe of probes) {
    await probe.run();
    console.log(`PASS  ${probe.id}  ${probe.title}`);
  }
  console.log(`\nok   Track 4.8B voice actions/confirmation/preview/undo suite (${probes.length}/${probes.length})`);
}

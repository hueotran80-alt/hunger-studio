import assert from 'node:assert/strict';
import { makeHost48b } from './voice_48b_helpers.mjs';

const create = (id, name = 'NewBox') => ({ id, name: 'object_create', args: { type: 'cube', name } });
const del = (id, agentId) => ({ id, name: 'scene_delete', args: { agentId } });

export function adversarialVoiceProbes(deps) {
  function probe(id, title, run) {
    return { id: 'V48B-' + id, title, async run() {
      const h = await makeHost48b(deps, { withSecondBox: true });
      try {
        const { ws } = await h.start('actions');
        const stage = async (...calls) => {
          h.emitToolCall(ws, calls);
          h.emitTurnComplete(ws); // same tick, before dispatcher starts
          await h.coord._opQueue;
          return h.coord.planManager.activePlan;
        };
        await run(h, ws, stage);
      } finally { h.coord.dispose(); }
    } };
  }

  return [
    probe('09', 'Strict VN/EN confirmation, target equality, replay and fake UI', async (h, ws, stage) => {
      const cube = h.initialMeshes.cube;
      cube.name = 'Box';
      const plan = await stage(del('x', h.getCubeId()));
      assert.equal(plan.state, 'AWAITING_APPROVAL', 'Standalone destructive bypassed whole plan');
      const old = plan.challenge;
      assert.equal((await h.coord.confirmPendingPlan({ trustedUiEvent: true, challenge: old })).ok, false);
      h.emitInputTranscript(ws, 'đồng ý', true);
      await h.coord._opQueue;
      assert.equal(plan.state, 'AWAITING_APPROVAL', 'Stale final approved plan without presentation code');
      h.emitInputTranscript(ws, 'Xác nhận ' + old, true);
      await h.coord._opQueue;
      assert.equal(plan.state, 'AWAITING_DESTRUCTIVE_APPROVAL');
      assert.notEqual(plan.challenge, old);
      for (const phrase of ['xóa Box ' + old, 'xóa Box2 ' + plan.challenge, 'delete Box or Camera ' + plan.challenge,
        'đừng xóa Box ' + plan.challenge]) {
        h.emitInputTranscript(ws, phrase, true);
        await h.coord._opQueue;
        assert.ok(cube.parent, 'Incorrect approval for ' + phrase);
      }
      assert.equal(h.coord.planManager.activePlan, null, 'Vietnamese negation must cancel');
      assert.equal(h.sm.undoStack.length, 0);
    }),
    probe('10', 'Cancelled FIFO entry, draft revalidation, signature and TTL', async (h, ws, stage) => {
      h.emitToolCall(ws, [create('queued')]);
      h.emitToolCancellation(ws, ['queued']);
      await h.coord._opQueue;
      assert.equal(h.coord.planManager.state, 'IDLE', 'Cancelled pending batch was dispatched');
      const p = await stage(create('frozen'));
      p.steps[0].canonicalArgs[0].name = 'Changed';
      assert.equal((await h.confirm()).code, 'E_CONFIRM_STALE', 'Mutated proposal must not be approved');
      h.emitToolCall(ws, [del('draft', h.getCubeId())]);
      await h.coord._opQueue;
      h.initialMeshes.cube.position.x += 0.000001;
      h.emitTurnComplete(ws);
      assert.equal((await h.confirm()).code, 'E_CONFIRM_STALE');
      const timed = await stage(create('late'));
      h.advanceTime(timed.expiresAt - timed.presentedAt);
      assert.equal((await h.confirm()).code, 'E_CONFIRM_EXPIRED');
      assert.equal(h.sm.undoStack.length, 0);
      assert.equal(h.engine.voicePreviewScene, undefined);
    }),
    probe('11', 'Partial stop preserves Voice Undo, provider cancellation rolls back only owned commits', async (h, ws, stage) => {
      await stage(create('a'), del('b', h.getCubeId()));
      assert.equal((await h.confirm()).status, 'AWAITING_DESTRUCTIVE_APPROVAL');
      assert.ok(h.sm.scene.getObjectByName('NewBox'));
      h.emitToolCancellation(ws, ['a']);
      await h.coord._opQueue;
      assert.ok(!h.sm.scene.getObjectByName('NewBox'), 'Cancelled prefix must roll back');
      assert.equal(h.coord.turnHistory.canUndo, false);
      await stage(create('c'), del('d', h.getCubeId()));
      await h.confirm();
      h.coord.stopTurn();
      h.emitTurnComplete(ws);
      assert.equal(h.coord.turnHistory.canUndo, true);
      assert.equal(h.coord.requestUndoLastTurn().ok, true);
      assert.ok(h.sm.scene.getObjectByName('NewBox'));
      assert.equal((await h.confirm()).ok, true);
      assert.ok(!h.sm.scene.getObjectByName('NewBox'));
      assert.ok(h.initialMeshes.cube.parent);
    }),
    probe('12', 'No incomplete material revision or direct dispatcher write', async (h, ws, stage) => {
      const p = await stage(create('m1'), { id: 'm2', name: 'material_set',
        args: { agentId: '$step_1.agentId', baseColor: '#e67e22', roughness: 0.35 } });
      const step = p.steps[0];
      const fake = await h.coord._dispatcher.executeApprovedStep({ step, resolvedArgs: step.canonicalArgs, execPolicy: { readOnly: false } });
      assert.equal(fake.ok, false, 'Direct dispatch bypasses approval');
      h.emitInputTranscript(ws, 'đồng ý, nhưng đổi màu xanh', true);
      const revised = create('m3');
      revised.args.color = '#3b82f6';
      await stage(revised);
      assert.equal(h.coord.planManager.state, 'IDLE', 'Revision dropped roughness');
      assert.equal(h.sm.undoStack.length, 0);
    }),
    probe('13', 'Policy loss between steps; CAD destructive operand name', async (h, ws, stage) => {
      const p = await stage({ id: 'bool', name: 'cad_boolean', args: {
        targetId: h.getCubeId(), toolId: h.getBox2Id(), op: 'cut', removeTool: true } });
      assert.equal(p.steps[0].targetName, h.initialMeshes.box2.name, 'Wrong removal operand');
      h.coord.cancelPendingPlan();
      await stage(create('x1', 'Keep'), create('x2', 'Forbid'));
      const dispatch = h.coord._dispatcher.executeApprovedStep;
      h.coord._dispatcher.executeApprovedStep = async opts => {
        const result = await dispatch(opts);
        h.copilot.settings.autoRunCode = false;
        return result;
      };
      const out = await h.confirm();
      assert.equal(out.code, 'E_PERMISSION');
      assert.ok(h.sm.scene.getObjectByName('Keep'));
      assert.ok(!h.sm.scene.getObjectByName('Forbid'));
    }),
    probe('14', 'Two deletions need distinct approvals, skip late audio after a stalled render', async (h, ws, stage) => {
      const pipeline = h.coord._audio;
      const capture = pipeline._captureCtx;
      capture.currentTime = 3;
      const send = capturedAt => pipeline._workletNode.port.onmessage({ data: {
        type: 'frame', capturedAt, pcm: new ArrayBuffer(640), sampleRate: 16000 } });
      send(1);
      assert.equal(h.coord.stats.pcmFramesSent, 0, 'Late audio must be dropped');
      send(2.98);
      assert.equal(h.coord.stats.pcmFramesSent, 1);
      const p = await stage(del('one', h.getCubeId()), del('two', h.getBox2Id()));
      await h.confirm();
      const old = p.challenge;
      await h.confirm();
      assert.ok(!h.initialMeshes.cube.parent && h.initialMeshes.box2.parent);
      assert.notEqual(p.challenge, old);
      assert.equal((await h.confirm()).ok, true);
      assert.ok(!h.initialMeshes.box2.parent);
    }),
    probe('15', 'BYOK invalidation without event and replay after End', async (h, ws, stage) => {
      const plan = await stage(create('secret'));
      h.copilot.setKey(null);
      const out = await h.confirm();
      assert.equal(out.code, 'E_BYOK_REVOKED');
      assert.equal(h.coord.phase, 'error');
      h.emitInputTranscript(ws, 'Xác nhận ' + plan.challenge, true);
      await h.coord._opQueue;
      assert.equal(h.sm.undoStack.length, 0);
      assert.equal(h.engine.voicePreviewScene, undefined);
      assert.equal(h.coord.actionMode, 'readonly');
    }),
    probe('16', 'All eleven mutation declarations stage without any write or history', async (h, ws, stage) => {
      const agentId = h.getCubeId();
      const samples = {
        object_create: { type: 'group' }, object_transform: { agentId, scale: [2, 2, 2] },
        cad_primitive: { primitive: 'box' }, cad_boolean: { targetId: agentId, toolId: h.getBox2Id(), op: 'cut' },
        modifier_add: { agentId, type: 'bevel' }, modifier_remove: { agentId, indexOrId: 0 },
        scene_rename: { agentId, name: 'Later' }, material_set: { agentId, roughness: 0.35 },
        material_apply_spec: { agentId, spec: { baseColor: '#eeaa99' } },
        lookdev_apply: { contract: 'studio_product' }, camera_frame: { agentId, targetId: h.getBox2Id() },
      };
      assert.deepEqual(h.mods.specsMod.VOICE_MUTATION_SPECS.map(s => s.geminiName).sort(), Object.keys(samples).sort());
      h.sm.scene.updateMatrixWorld(true); // Match the renderer's first frame before comparing stored matrices.
      const original = JSON.stringify(h.sm.scene.toJSON());
      for (const [name, args] of Object.entries(samples)) {
        const plan = await stage({ id: name, name, args });
        assert.equal(plan?.state, 'AWAITING_APPROVAL', name);
        assert.equal(h.lastToolResponses(ws).at(-1).response.executed, false, name);
        assert.equal(h.sm.undoStack.length, 0, name);
        assert.equal(JSON.stringify(h.sm.scene.toJSON()), original, name);
        h.coord.cancelPendingPlan();
      }
      assert.equal(await stage({ id: 'unknown', name: 'lookdev_apply', args: { contract: 'dramatic_rim' } }), null);
    }),
    probe('17', 'Case-insensitive name collisions before and after presentation force UI', async (h, ws, stage) => {
      const { cube, box2 } = h.initialMeshes;
      cube.name = 'Box';
      for (const late of [false, true]) {
        box2.name = late ? 'Other' : 'box';
        const plan = await stage(del('collision_' + late, h.getCubeId()));
        await h.confirm();
        if (late) box2.name = 'Box';
        h.emitInputTranscript(ws, 'delete box ' + plan.challenge, true);
        await h.coord._opQueue;
        assert.ok(cube.parent && box2.parent, 'Ambiguous name must not authorize deletion');
        assert.equal(plan.uiOnly, true);
        h.coord.cancelPendingPlan();
      }
    }),
    probe('18', 'Lost nested fields and success without a transaction cannot claim completion', async (h, ws, stage) => {
      const old = create('old');
      old.args.dimensions = { width: 2, height: 4 };
      await stage(old);
      h.coord.revisePendingPlan();
      const next = create('revision');
      next.args.dimensions = { width: 3 };
      assert.equal(await stage(next), null, 'Missing height was silently accepted');
      await stage(create('noop'));
      h.coord._dispatcher.executeApprovedStep = async () => ({ ok: true, data: { agentId: 'fake' } });
      const outcome = await h.confirm();
      assert.equal(outcome.status, 'FAILED');
      assert.equal(outcome.observations[0].error.code, 'E_COMMIT_UNVERIFIED');
      assert.equal(h.coord.turnHistory.canUndo, false);
    }),
    probe('19', 'Ending a paused turn retains only the verified prefix for Undo', async (h, ws, stage) => {
      await stage(create('prefix'), del('delete', h.getCubeId()));
      await h.confirm();
      h.coord.endSession();
      assert.equal(h.coord.turnHistory.latest.trace.committedTxIds.length, 1);
      assert.equal(h.coord.actionMode, 'readonly');
      assert.ok(h.initialMeshes.cube.parent);
      assert.ok(h.sm.scene.getObjectByName('NewBox'));
      assert.equal(h.engine.voicePreviewScene, undefined);
    }),
  ];
}

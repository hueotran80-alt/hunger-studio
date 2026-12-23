// Behavioral probes shared with the causal mutation runner.
import assert from 'node:assert/strict';
import * as THREE from 'three';
import {
  createReal410bHost,
  populateFloatingScene,
  createDomlessCopilot410b,
  makeSelfCorrectionMockWorkerFactory,
  withMockCspAndWorker,
} from './fixtures_track410b.mjs';

export { createReal410bHost, populateFloatingScene };

export function createTrack410bProbes(mods = {}) {
  const {
    computeSceneQualityScorecardSync,
    captureTargetIntegritySnapshot,
    extractFullCorrectionTargets,
    evaluateCorrectionDelta,
    isIntentionalFloatingPrompt,
    validateSelfCorrectionProposal,
    runBoundedSelfCorrection,
    createRegistryToolExecutor,
    undoAgentTurnTrace,
    CopilotRuntime,
    AICopilot,
    createAgent,
  } = mods;
  const makeHost = () => createReal410bHost({ createAgentOverride: createAgent || null });

  return [
    {
      id: 'SCB-08', name: 'Missing scope must skip and stalled proposals must be aborted at the deadline',
      async run() {
        const h = await makeHost();
        const { floater } = populateFloatingScene(h.sm, h.agent);
        const config = {
          root: h.rootContainer, sceneManager: h.sm, agent: h.agent, engine: h.engine, camera: h.camera,
          executor: createRegistryToolExecutor({ commandRegistry: h.commandRegistry, agent: h.agent, defs: h.catalog.defs }),
        };
        let calls = 0;
        const res = await runBoundedSelfCorrection({ ...config, scopedTargetIds: [], propose: () => { calls++; } });
        assert.equal(calls, 0, 'Empty scope must never request a proposal');
        assert.equal(res.status, 'SKIPPED_NO_TARGET');
        let pending;
        const timeout = await runBoundedSelfCorrection({ ...config, scopedTargetIds: [floater.userData.agentId],
          timeoutMs: 250, propose: ({ signal }) => { pending = signal; return new Promise(() => {}); } });
        assert.equal(timeout.status, 'ABORTED_TIMEOUT');
        assert.equal(pending?.aborted, true);
        assert.equal(h.agent._tx.open, false);
      },
    },
    {
      id: 'SCB-01',
      name: 'Positive allowlist admits ONLY object.transform with position on scoped targets and rejects scale/rotation/visible/repairMesh/undo/delete',
      async run() {
        const host = await makeHost();
        const { floater, bystander } = populateFloatingScene(host.sm);
        const fId = floater.userData.agentId;
        const bId = bystander.userData.agentId;
        const allowedTargets = new Map([[fId, floater]]);
        const ctx = { allowedTargets, commandRegistry: host.commandRegistry, defs: host.catalog.defs };

        const good = validateSelfCorrectionProposal(
          { action: 'propose_corrections', corrections: [{ tool: 'object.transform', args: [fId, { position: [0, 0.5, 0] }] }] },
          ctx,
        );
        assert.equal(good.ok, true, 'Valid position-only object.transform on scoped target must pass');

        const rejectedCases = [
          ['scale', { tool: 'object.transform', args: [fId, { scale: [0.16, 0.16, 0.16] }] }],
          ['position+scale', { tool: 'object.transform', args: [fId, { position: [0, 0.5, 0], scale: [0.16, 0.16, 0.16] }] }],
          ['rotation', { tool: 'object.transform', args: [fId, { rotation: [0, 1, 0] }] }],
          ['visible:false', { tool: 'object.transform', args: [fId, { visible: false }] }],
          ['out_of_scope', { tool: 'object.transform', args: [bId, { position: [4, 0.5, 0] }] }],
          ['diag.repairMesh', { tool: 'diag.repairMesh', args: [fId, {}] }],
          ['undo', { tool: 'undo', args: [] }],
          ['redo', { tool: 'redo', args: [] }],
          ['edit.delete', { tool: 'edit.delete', args: ['faces'] }],
          ['collection.remove', { tool: 'collection.remove', args: ['col_1'] }],
          ['shader.clear', { tool: 'shader.clear', args: [fId] }],
          ['timeline.deleteKeyframe', { tool: 'timeline.deleteKeyframe', args: [fId, 'position', 0] }],
          ['scene.delete', { tool: 'scene.delete', args: [[fId]] }],
          ['export.model', { tool: 'export.model', args: [{}] }],
        ];
        for (const [label, call] of rejectedCases) {
          const v = validateSelfCorrectionProposal({ action: 'propose_corrections', corrections: [call] }, ctx);
          assert.equal(v.ok, false, `Must reject disallowed proposal [${label}] before opening TX`);
        }
        const tooMany = validateSelfCorrectionProposal({
          action: 'propose_corrections',
          corrections: Array.from({ length: 7 }, () => ({ tool: 'object.transform', args: [fId, { position: [0, 0.5, 0] }] })),
        }, ctx);
        assert.equal(tooMany.ok, false, 'Must reject > 6 tool calls in one correction round');
      },
    },
    {
      id: 'SCB-02',
      name: 'Foreign-write isolation across queueMicrotask preserves ManualCube, its Undo entry, partial Cube.x=7, and user material edit',
      async run() {
        const origWin = globalThis.window;
        try {
          // Case A: queueMicrotask injects ManualCube during Phase 3 RegistryToolExecutor commit
          const hostA = await makeHost();
          const { floater } = populateFloatingScene(hostA.sm);
          const fId = floater.userData.agentId;
          globalThis.window = { THREE, sceneManager: hostA.sm, engine: hostA.engine, agent: hostA.agent };
          const executorA = createRegistryToolExecutor({ commandRegistry: hostA.commandRegistry, agent: hostA.agent, defs: hostA.catalog.defs });
          let injectedA = false;
          hostA.sm.on('objectTransformed', () => {
            if (injectedA) return;
            injectedA = true;
            queueMicrotask(() => {
              const mc = new THREE.Mesh(new THREE.BoxGeometry(0.5, 0.5, 0.5), new THREE.MeshStandardMaterial());
              mc.name = 'ManualCube_Microtask';
              hostA.sm.addObject(mc, null, false, true);
            });
          });
          const resA = await runBoundedSelfCorrection({
            root: hostA.rootContainer, camera: hostA.camera, sceneManager: hostA.sm, engine: hostA.engine,
            agent: hostA.agent, commandRegistry: hostA.commandRegistry, executor: executorA, defs: hostA.catalog.defs,
            scopedTargetIds: [fId], promptText: 'Place cube on floor', includeVisual: false,
            propose: async () => JSON.stringify({ action: 'propose_corrections', corrections: [{ tool: 'object.transform', args: [fId, { position: [0, 0.5, 0] }] }] }),
          });
          assert.equal(resA.status, 'ABORTED_SCENE_CHANGED', 'Microtask ManualCube must trigger ABORTED_SCENE_CHANGED');
          assert.ok(hostA.rootContainer.getObjectByName('ManualCube_Microtask'), 'ManualCube added via queueMicrotask must NEVER be deleted on rollback');
          assert.ok(hostA.sm.undoStack.some((c) => c?.object?.name === 'ManualCube_Microtask'), 'ManualCube Undo entry must NOT be swallowed');
          assert.equal(Number(floater.position.y.toFixed(2)), 2.5, 'AI y=0.5 change must be reverted back to 2.5');
          // Case B: queueMicrotask mutates Cube.position.x = 7 and material color after AI sets y = 0.5 -> must end at [7, 2.5, 0] + green!
          const hostB = await makeHost();
          const { floater: fB } = populateFloatingScene(hostB.sm);
          const fBId = fB.userData.agentId;
          globalThis.window = { THREE, sceneManager: hostB.sm, engine: hostB.engine, agent: hostB.agent };
          const executorB = createRegistryToolExecutor({ commandRegistry: hostB.commandRegistry, agent: hostB.agent, defs: hostB.catalog.defs });
          const origExecB = executorB.execute;
          const wrappedExecB = {
            ...executorB,
            async execute(call, opts) {
              const out = await origExecB(call, opts);
              // Simulate user modifying X=7 and recoloring immediately after AI tool applied Y=0.5
              fB.position.x = 7;
              fB.material.color.setHex(0x00ff00);
              fB.updateWorldMatrix(true, true);
              return out;
            },
          };
          const resB = await runBoundedSelfCorrection({
            root: hostB.rootContainer, camera: hostB.camera, sceneManager: hostB.sm, engine: hostB.engine,
            agent: hostB.agent, commandRegistry: hostB.commandRegistry, executor: wrappedExecB, defs: hostB.catalog.defs,
            scopedTargetIds: [fBId], promptText: 'Place cube on floor', includeVisual: false,
            propose: async () => JSON.stringify({ action: 'propose_corrections', corrections: [{ tool: 'object.transform', args: [fBId, { position: [0, 0.5, 0] }] }] }),
          });
          assert.equal(resB.status, 'ABORTED_SCENE_CHANGED', 'External X=7/color edit must abort self-correction');
          assert.deepEqual(
            [Number(fB.position.x.toFixed(2)), Number(fB.position.y.toFixed(2)), Number(fB.position.z.toFixed(2))],
            [7, 2.5, 0],
            'Per-axis revert must preserve user X=7 while reverting AI Y=0.5 back to 2.5 ([7, 2.5, 0])',
          );
          assert.equal(fB.material.color.getHex(), 0x00ff00, 'Rollback must NEVER overwrite user material color edit');
          // Case C: Phase 1 camera/selection drift aborts BEFORE Phase 2
          const hostC = await makeHost();
          const { floater: fC } = populateFloatingScene(hostC.sm);
          const fCId = fC.userData.agentId;
          globalThis.window = { THREE, sceneManager: hostC.sm, engine: hostC.engine, agent: hostC.agent };
          const resC = await runBoundedSelfCorrection({
            root: hostC.rootContainer, camera: hostC.camera, sceneManager: hostC.sm, engine: hostC.engine,
            agent: hostC.agent, commandRegistry: hostC.commandRegistry,
            executor: createRegistryToolExecutor({ commandRegistry: hostC.commandRegistry, agent: hostC.agent, defs: hostC.catalog.defs }),
            defs: hostC.catalog.defs, scopedTargetIds: [fCId], promptText: 'Place cube on floor', includeVisual: false,
            propose: async () => {
              hostC.camera.position.set(9, 9, 9); hostC.camera.updateMatrixWorld(true);
              return JSON.stringify({ action: 'propose_corrections', corrections: [{ tool: 'object.transform', args: [fCId, { position: [0, 0.5, 0] }] }] });
            },
          });
          assert.equal(resC.status, 'ABORTED_SCENE_CHANGED', 'Camera change during Phase 1 must abort before Phase 2');
          assert.equal(Number(fC.position.y.toFixed(2)), 2.5, 'Cube must remain untouched after Phase 1 camera drift');
        } finally {
          globalThis.window = origWin;
        }
      },
    },
    {
      id: 'SCB-03',
      name: 'DSL selfCorrectionMode blocks exportModel, setupSunLight(withSky), applyProceduralPBR, and assetRequest BEFORE dispatch/stageAsset, and rolls back rejected sync candidate',
      async run() {
        const host = await makeHost();
        const { floater } = populateFloatingScene(host.sm);
        let exportCalls = 0;
        let skyCalls = 0;
        let pbrCalls = 0;
        let prefabCalls = 0;
        const mockStudio = {
          exportModel: async () => { exportCalls += 1; return { ok: true }; },
          setupSunLight: () => { skyCalls += 1; return {}; },
          applyProceduralPBR: async () => { pbrCalls += 1; return {}; },
          placePrefab: async () => { prefabCalls += 1; return new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1)); },
          setColor: (obj, hex) => { if (obj?.material?.color) obj.material.color.setHex(hex); },
        };

        const makeMockWorkerFactory = (behavior) => makeSelfCorrectionMockWorkerFactory(floater, behavior);

        for (const bad of ['exportModel', 'setupSunLight', 'applyProceduralPBR', 'assetRequest']) {
          await withMockCspAndWorker(makeMockWorkerFactory(bad), async () => {
            const rt = new CopilotRuntime({ sceneManager: host.sm, studio: mockStudio, THREE, engine: host.engine, camera: host.camera });
            await assert.rejects(
              () => rt.execute('studio.noop();', { selfCorrectionMode: true }),
              /disallowed|self-correction|E_SELF_CORRECTION_DISALLOWED_EFFECT/i,
              `DSL selfCorrectionMode must reject [${bad}] before dispatch/stageAsset`,
            );
          });
        }
        assert.equal(exportCalls, 0, 'exportModel stub must NEVER be called in selfCorrectionMode');
        assert.equal(skyCalls, 0, 'setupSunLight(withSky) must NEVER be called in selfCorrectionMode');
        assert.equal(pbrCalls, 0, 'applyProceduralPBR must NEVER be called in selfCorrectionMode');
        assert.equal(prefabCalls, 0, 'stageAsset/placePrefab must NEVER be called on assetRequest in selfCorrectionMode');
        // Rejected candidate must roll back synchronously BEFORE sm.endBatch() (0 undoStack entry)
        const undoBefore = host.sm.undoStack.length;
        let seenDuringValidateY = null;
        await withMockCspAndWorker(makeMockWorkerFactory('rejectCandidate'), async () => {
          const rtReject = new CopilotRuntime({ sceneManager: host.sm, studio: mockStudio, THREE, engine: host.engine, camera: host.camera });
          await assert.rejects(
            () => rtReject.execute('studio.noop();', {
              selfCorrectionMode: true,
              validateCandidate: () => { seenDuringValidateY = floater.position.y; return { accept: false, reason: 'REGRESSED_ROLLED_BACK' }; },
            }),
            /REGRESSED_ROLLED_BACK/,
            'Rejected DSL candidate must throw structured rollback rejection',
          );
        });
        assert.equal(seenDuringValidateY, 9, 'validateCandidate must observe applied candidate before rollback');
        assert.equal(Number(floater.position.y.toFixed(2)), 2.5, 'Rejected DSL candidate must restore exact Pass 1 position');
        assert.equal(host.sm.undoStack.length, undoBefore, 'Rejected DSL candidate must push 0 entries onto undoStack');
      },
    },
    {
      id: 'SCB-04',
      name: 'RegistryToolExecutor forwards Symbol txContext cleanly and runBoundedSelfCorrection commits 1 atomic tx_corr on genuine floating fix',
      async run() {
        const origWin = globalThis.window;
        try {
          const host = await makeHost();
          const { floater } = populateFloatingScene(host.sm, host.agent);
          const fId = floater.userData.agentId;
          globalThis.window = { THREE, sceneManager: host.sm, engine: host.engine, agent: host.agent, commandRegistry: host.commandRegistry };
          const executor = createRegistryToolExecutor({ commandRegistry: host.commandRegistry, agent: host.agent, defs: host.catalog.defs });
          // String-forged txContext must fail closed (never join explicit outerTx)
          const ownTok = Symbol('own');
          const sessTok = Symbol('sess');
          const probeTx = host.agent._tx.begin('Probe', { explicit: true, ownerToken: ownTok, sessionToken: sessTok });
          try {
            const forged = await executor.execute(
              { tool: 'object.transform', args: [fId, { position: [0, 1.5, 0] }] },
              { txContext: { ownerToken: 'fake', sessionToken: 'fake' } },
            );
            assert.equal(forged.ok, false, 'Forged non-Symbol txContext must fail closed');
            const legit = await executor.execute(
              { tool: 'object.transform', args: [fId, { position: [0, 1.5, 0] }] },
              { txContext: { ownerToken: ownTok, sessionToken: sessTok } },
            );
            assert.equal(legit.ok, true, 'Legitimate Symbol txContext must execute object.transform inside explicit outerTx');
          } finally {
            host.agent._tx.rollback(probeTx.txId);
          }
          assert.equal(Number(floater.position.y.toFixed(2)), 2.5, 'Rollback restores 2.5');

          const undoBefore = host.sm.undoStack.length;
          let proposeCalls = 0, proposedIds;
          const res = await runBoundedSelfCorrection({
            root: host.rootContainer, camera: host.camera, sceneManager: host.sm, engine: host.engine,
            agent: host.agent, commandRegistry: host.commandRegistry, executor, defs: host.catalog.defs,
            scopedTargetIds: [fId], promptText: 'Put the orange cube cleanly on the floor', includeVisual: false,
            propose: async ({ allowedTargetIds }) => {
              proposedIds = allowedTargetIds;
              proposeCalls += 1;
              return JSON.stringify({
                action: 'propose_corrections',
                rationale: 'Lower FloatingCube to rest on Floor_410B (y=0.5).',
                corrections: [{ tool: 'object.transform', args: [fId, { position: [0, 0.5, 0] }] }],
              });
            },
          });
          assert.equal(res.status, 'IMPROVED_ACCEPTED', `Expected IMPROVED_ACCEPTED, got ${res.status}`);
          assert.deepEqual(proposedIds, [fId], 'Only the current target may be proposed');
          assert.equal(proposeCalls, 1, 'Strict 1-round/1-request budget');
          assert.equal(Number(floater.position.y.toFixed(2)), 0.5, 'FloatingCube must now rest on floor at y=0.5');
          assert.equal(host.sm.undoStack.length, undoBefore + 1, 'Accepted self-correction commits exactly 1 atomic Undo entry');
          assert.ok(res.committedTxId && host.sm.undoStack.at(-1)?.txId === res.committedTxId, 'Top undo entry must carry committedTxId');
        } finally {
          globalThis.window = origWin;
        }
      },
    },
    {
      id: 'SCB-05',
      name: 'Undo after ACCEPT works on full 50/50 stack, handles 64 MiB/eviction cleanly, and preserves ManualCube on historyChanged reentrancy',
      async run() {
        const origWin = globalThis.window;
        try {
          const host = await makeHost();
          const { floater } = populateFloatingScene(host.sm, host.agent);
          const fId = floater.userData.agentId;
          globalThis.window = { THREE, sceneManager: host.sm, engine: host.engine, agent: host.agent, commandRegistry: host.commandRegistry };
          // Fill undoStack to exact maxHistory = 50
          for (let i = 0; i < 50; i += 1) {
            host.sm.executeCommand({ description: `Seed_${i}`, execute() {}, undo() {} });
          }
          assert.equal(host.sm.undoStack.length, 50, 'Undo stack must start full at 50/50');

          const executor = createRegistryToolExecutor({ commandRegistry: host.commandRegistry, agent: host.agent, defs: host.catalog.defs });
          const res = await runBoundedSelfCorrection({
            root: host.rootContainer, camera: host.camera, sceneManager: host.sm, engine: host.engine,
            agent: host.agent, commandRegistry: host.commandRegistry, executor, defs: host.catalog.defs,
            scopedTargetIds: [fId], promptText: 'Put cube on floor', includeVisual: false,
            propose: async () => JSON.stringify({ action: 'propose_corrections', corrections: [{ tool: 'object.transform', args: [fId, { position: [0, 0.5, 0] }] }] }),
          });
          assert.equal(res.status, 'IMPROVED_ACCEPTED', 'Must accept on 50/50 stack');
          assert.equal(host.sm.undoStack.length, 50, 'Stack stays capped at 50 after eviction');
          const corrTrace = {
            canUndo: true,
            committedTxIds: [res.committedTxId],
            undoDepthBefore: 50,
            undoDepthAfter: 50,
            undoSteps: 1,
          };
          const undoRes = await undoAgentTurnTrace({
            trace: corrTrace, commandRegistry: host.commandRegistry, agent: host.agent, isGenerating: false,
          });
          assert.equal(undoRes.ok, true, `Undo on full 50/50 stack must SUCCEED (got ${JSON.stringify(undoRes)})`);
          assert.equal(undoRes.undoneSteps, 1);
          assert.equal(Number(floater.position.y.toFixed(2)), 2.5, 'Undo on 50/50 stack must restore y=2.5');
          assert.equal(host.sm.redoStack.length, 1, 'Redo stack must receive undone correction');
          // Multi-step trace with historyChanged listener injecting ManualCube after step 1 -> fail-closed E_HISTORY_DRIFT, undoneSteps=1
          host.sm.redo(); // re-apply tx_corr
          const secondTx = await executor.execute({ tool: 'object.transform', args: [fId, { position: [0, 0.6, 0] }] });
          assert.equal(secondTx.ok, true);
          let injectedOnUndo = false;
          const onHist = (ev) => {
            if (ev?.action === 'undo' && !injectedOnUndo) {
              injectedOnUndo = true;
              const mc = new THREE.Mesh(new THREE.BoxGeometry(0.4, 0.4, 0.4), new THREE.MeshStandardMaterial());
              mc.name = 'ManualCube_Reentry';
              host.sm.addObject(mc, null, true);
            }
          };
          host.sm.on('historyChanged', onHist);
          const mergedTrace = {
            canUndo: true,
            committedTxIds: [res.committedTxId, secondTx.committedTxId],
            undoDepthBefore: 49,
            undoDepthAfter: host.sm.undoStack.length,
            undoSteps: 2,
          };
          const multiUndo = await undoAgentTurnTrace({
            trace: mergedTrace, commandRegistry: host.commandRegistry, agent: host.agent, isGenerating: false,
          });
          host.sm.off('historyChanged', onHist);
          assert.equal(multiUndo.ok, false);
          assert.equal(multiUndo.code, 'E_HISTORY_DRIFT', 'Reentrant ManualCube must stop step 2 with E_HISTORY_DRIFT');
          assert.equal(multiUndo.undoneSteps, 1, 'Must report exact undoneSteps=1');
          assert.ok(host.rootContainer.getObjectByName('ManualCube_Reentry'), 'ManualCube added in historyChanged must survive');
        } finally {
          globalThis.window = origWin;
        }
      },
    },
    {
      id: 'SCB-06',
      name: 'Anti-gaming invariants reject visibility hiding, scale 0.16 collapse, out-of-scope edits, incomplete degradation; sync scorecard returns non-Promise and tracks all 17 floating targets',
      async run() {
        const host = await makeHost();
        const { floater, bystander } = populateFloatingScene(host.sm);
        const fId = floater.userData.agentId;
        // Truly synchronous scorecard (NOT a Promise!)
        const scSync = computeSceneQualityScorecardSync(host.rootContainer, { camera: host.camera, idRegistry: host.agent._identityLookup });
        assert.equal(typeof scSync?.then, 'undefined', 'computeSceneQualityScorecardSync MUST return a plain object, NOT a Promise');
        assert.equal(scSync.spatial.counts.floating, 2);

        const intBefore = captureTargetIntegritySnapshot(host.rootContainer, host.agent._identityLookup);
        // Fake improvement #1: hide floater via visible=false
        floater.visible = false;
        const scHidden = computeSceneQualityScorecardSync(host.rootContainer, { camera: host.camera, idRegistry: host.agent._identityLookup });
        const intHidden = captureTargetIntegritySnapshot(host.rootContainer, host.agent._identityLookup);
        const vHidden = evaluateCorrectionDelta(scSync, scHidden, {
          integrityBefore: intBefore, integrityAfter: intHidden, allowedTargetKeys: new Set([fId]), mode: 'objective_auto',
        });
        assert.equal(vHidden.accept, false, 'Hiding object with visible=false MUST be rejected even though floating dropped 2->1');
        assert.equal(vHidden.reason, 'REGRESSED_ROLLED_BACK');
        floater.visible = true;
        // Fake improvement #2: scale collapse 0.16
        floater.scale.set(0.16, 0.16, 0.16);
        floater.position.set(0, 0.08, 0);
        const scScaled = computeSceneQualityScorecardSync(host.rootContainer, { camera: host.camera, idRegistry: host.agent._identityLookup });
        const intScaled = captureTargetIntegritySnapshot(host.rootContainer, host.agent._identityLookup);
        const vScaled = evaluateCorrectionDelta(scSync, scScaled, {
          integrityBefore: intBefore, integrityAfter: intScaled, allowedTargetKeys: new Set([fId]), mode: 'objective_auto',
        });
        assert.equal(vScaled.accept, false, 'Scale collapse 0.16 MUST be rejected');
        floater.scale.set(1, 1, 1); floater.position.set(0, 2.5, 0);
        // Fake improvement #3: out-of-scope bystander mutated
        bystander.position.set(4, 0.5, 0);
        const scByst = computeSceneQualityScorecardSync(host.rootContainer, { camera: host.camera, idRegistry: host.agent._identityLookup });
        const intByst = captureTargetIntegritySnapshot(host.rootContainer, host.agent._identityLookup);
        const vByst = evaluateCorrectionDelta(scSync, scByst, {
          integrityBefore: intBefore, integrityAfter: intByst, allowedTargetKeys: new Set([fId]), mode: 'objective_auto',
        });
        assert.equal(vByst.accept, false, 'Mutating out-of-scope bystander MUST be rejected');
        bystander.position.set(4, 2.5, 0);
        // Measurement degradation: B0 incomplete=false -> B1 incomplete=true
        const vDeg = evaluateCorrectionDelta(scSync, { ...scSync, incomplete: true, truncationReasons: ['MAX_NODES'] }, {
          integrityBefore: intBefore, integrityAfter: intBefore, allowedTargetKeys: new Set([fId]), mode: 'objective_auto',
        });
        assert.equal(vDeg.accept, false, 'B0 complete -> B1 incomplete MUST be rejected');
        // Intentional floating prompt guard
        assert.equal(isIntentionalFloatingPrompt('Create a floating lantern above the courtyard'), true);
        assert.equal(isIntentionalFloatingPrompt('Đặt chiếc bàn gỗ trên sàn nhà'), false);
        // 17 floating meshes: full target set must contain all 17 (not truncated to 12 preview!)
        for (let i = 0; i < 15; i += 1) {
          const m = new THREE.Mesh(new THREE.BoxGeometry(0.4, 0.4, 0.4), new THREE.MeshStandardMaterial());
          m.name = `ExtraFloat_${i}`; m.position.set(-6 + i * 0.8, 3.0, -2);
          host.sm.addObject(m, null, false);
        }
        const sc17 = computeSceneQualityScorecardSync(host.rootContainer, { camera: host.camera, idRegistry: host.agent._identityLookup });
        const fullTargets = extractFullCorrectionTargets(sc17);
        assert.equal(sc17.spatial.counts.floating, 17);
        assert.equal(fullTargets.size, 17, `extractFullCorrectionTargets must return all 17 targets, not 12 preview (got ${fullTargets.size})`);
      },
    },
    {
      id: 'SCB-07',
      name: 'Geometry-only clearConversationOnly aborts active self-correction and non-vision model fixes floating with 0 image_url',
      async run() {
        const origWin = globalThis.window;
        try {
          const host = await makeHost();
          const { floater } = populateFloatingScene(host.sm, host.agent);
          const fId = floater.userData.agentId;
          globalThis.window = { THREE, sceneManager: host.sm, engine: host.engine, agent: host.agent, commandRegistry: host.commandRegistry };

          const cp = createDomlessCopilot410b(AICopilot);
          cp.settings.autoRunCode = true; cp.settings.visualCritique = true;
          assert.equal(cp._activeTurnHasImages, false, 'Geometry-only starts with _activeTurnHasImages=false');

          let releasePropose;
          let proposeSignal = null;
          cp._callWithFailover = (_provider, _prompt, _images, _hooks, { signal }) =>
            new Promise(r => { proposeSignal = signal; releasePropose = r; });
          const p = cp._runPostTurnSelfCorrection({
            promptText: 'Place cube on floor',
            scopedTargetIds: [fId],
            turnPlan: { provider: 'gemini', model: 'gemma-4-31b-it', authMode: 'managed', visualCritiqueEnabled: true, execPolicy: { readOnly: false, allowCodeExecution: true } },
          });
          await new Promise((r) => setTimeout(r, 15));
          cp.clearConversationOnly();
          const abortedBeforeRelease = proposeSignal?.aborted;
          releasePropose(JSON.stringify({
            action: 'propose_corrections',
            corrections: [{ tool: 'object.transform', args: [fId, { position: [0, 0.5, 0] }] }],
          }));
          const cancelled = await p;
          assert.equal(abortedBeforeRelease, true, 'Geometry-only clearConversationOnly MUST immediately abort in-flight self-correction signal');
          assert.equal(cancelled.status, 'ABORTED_STOP_OR_CLEAR', 'Geometry-only clearConversationOnly MUST abort self-correction');
          assert.equal(Number(floater.position.y.toFixed(2)), 2.5, 'Cancelled self-correction must leave cube at y=2.5');
          // Non-vision model (gemma-4-31b-it) MUST run Geometry-only (0 images sent) and still fix floating!
          let capturedImages = null;
          cp._callWithFailover = async (_prov, _prompt, imgs) => {
            capturedImages = imgs;
            return {
              explanation: JSON.stringify({
                action: 'propose_corrections',
                rationale: 'Rest cube on floor',
                corrections: [{ tool: 'object.transform', args: [fId, { position: [0, 0.5, 0] }] }],
              }),
            };
          };
          globalThis.window.commandRegistry = host.commandRegistry;
          const nonVis = await cp._runPostTurnSelfCorrection({
            promptText: 'Place cube on floor',
            scopedTargetIds: [fId],
            turnPlan: { provider: 'gemini', model: 'gemma-4-31b-it', authMode: 'managed', visualCritiqueEnabled: true, execPolicy: { readOnly: false, allowCodeExecution: true } },
          });
          assert.equal(nonVis.status, 'IMPROVED_ACCEPTED', `Non-vision Geometry-only must succeed (got ${nonVis.status})`);
          assert.deepEqual(capturedImages, [], 'Non-vision model gemma-4-31b-it must send 0 image_url parts');
          assert.equal(Number(floater.position.y.toFixed(2)), 0.5, 'Non-vision Geometry-only must fix floating cube');
          const undoCorr = await cp.undoLastSelfCorrection();
          assert.equal(undoCorr.ok, true, 'undoLastSelfCorrection must revert the self-correction cleanly');
          assert.equal(Number(floater.position.y.toFixed(2)), 2.5, 'undoLastSelfCorrection must restore y=2.5');
        } finally {
          globalThis.window = origWin;
        }
      },
    },
  ];
}

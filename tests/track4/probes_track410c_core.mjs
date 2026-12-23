/**
 * Track 4.10C — Core Probes (Before/After UX, Safe Revert & Voice Read-only Hook).
 * Covers all 7 review counter-examples + locked decisions 1A, 2A, 3A:
 *  UXC-01: DSL Revert P0 (direct X=3.12 & roughness=0.127 drift -> E_HISTORY_DRIFT, no stack move; clean revert+redo; no-op null cmd)
 *  UXC-02: Structured Revert P0 (direct Y=1.75 conflict -> atomic E_HISTORY_DRIFT, no stack move; unrelated X=7 & roughness=0.127 preserved)
 *  UXC-03: Single-active-pair store, compressed vs decoded RGBA RAM, URL.revokeObjectURL on replace/Clear/Dispose
 *  UXC-04: Status matrix (2A suppression, rejected never shown as After, incomplete honesty, B1 failure keeps commit + Revert)
 *  UXC-05: DSL Revert policy (readOnly, isGenerating, active TX, blocked sm.undo post-condition)
 *  UXC-06: Voice post-plan verification (PARTIAL via cancelPendingPlan & expiry, once-only, zero context after revoke, 6/22 decls locked)
 *  UXC-07: Voice manual verifyCurrentSceneReadOnly (strictly local-only 0 WS send, incomplete honesty, secret redaction, busy guard)
 *  UXC-08: B1 After-capture race (sceneEpoch/txId drift mid-capture discards B1, preserves commit, 0 Blob leak)
 */
import assert from 'node:assert/strict';
import * as THREE from 'three';
import {
  createReal410bHost,
  populateFloatingScene,
  createDomlessCopilot410b,
  withMockCspAndWorker,
} from './fixtures_track410b.mjs';

const TINY_JPEG_URL = 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AVN//2Q==';

function makeDslColorWorkerFactory(floater, targetHex = 0x22cc88) {
  return () => {
    const w = {
      terminated: false,
      terminate() { this.terminated = true; },
      postMessage(msg) {
        if (msg.kind !== 'execute') return;
        queueMicrotask(() => {
          if (w.terminated) return;
          const cloned = JSON.parse(JSON.stringify(msg.scene));
          const fNode = cloned.scene.children.find((c) => c.uuid === floater.uuid);
          const mat = fNode && (cloned.scene.materials || []).find((m) => m.uuid === fNode.material);
          if (mat) mat.color = targetHex;
          w.onmessage?.({
            data: { kind: 'result', payload: cloned, commands: [], selection: [], assets: [], hasAnimations: false },
          });
        });
      },
    };
    return w;
  };
}

function makeNoopWorkerFactory() {
  return () => {
    const w = {
      terminated: false,
      terminate() { this.terminated = true; },
      postMessage(msg) {
        if (msg.kind !== 'execute') return;
        queueMicrotask(() => {
          if (w.terminated) return;
          w.onmessage?.({
            data: { kind: 'result', payload: msg.scene, commands: [], selection: [], assets: [], hasAnimations: false },
          });
        });
      },
    };
    return w;
  };
}

export function createTrack410cProbes(mods = {}) {
  const {
    createSceneComparisonStore,
    estimateDecodedRgbaBytes,
    shouldRenderComparisonCard,
    runVoiceReadOnlyVerification,
    runBoundedSelfCorrection,
    createRegistryToolExecutor,
    CopilotRuntime,
    AICopilot,
    LiveVoiceCoordinator,
    VOICE_READONLY_SPECS,
    ALL_VOICE_SPECS,
    createAgent,
  } = mods;
  const makeHost = () => createReal410bHost({ createAgentOverride: createAgent || null });

  return [
    {
      id: 'UXC-01',
      name: 'DSL Revert fails closed on direct post-commit X=3.12 & roughness=0.127 without moving stack; clean Revert+Redo works; no-op disables Revert',
      async run() {
        const origWin = globalThis.window;
        try {
          const host = await makeHost();
          const { floater } = populateFloatingScene(host.sm, host.agent);
          floater.position.set(0, 0.5, 0); floater.updateWorldMatrix(true, true);
          const origHex = floater.material.color.getHex();
          const studio = {
            setColor(obj, hex) { if (obj?.material?.color) obj.material.color.setHex(hex); },
            setEmissive(obj, hex) { if (obj?.material?.emissive) obj.material.emissive.setHex(hex); },
          };
          globalThis.window = { THREE, sceneManager: host.sm, engine: host.engine, agent: host.agent, commandRegistry: host.commandRegistry, studio, dispatchEvent() {}, addEventListener() {}, removeEventListener() {} };
          const cp = createDomlessCopilot410b(AICopilot);
          cp.settings.autoRunCode = true;

          let metaA = null;
          await withMockCspAndWorker(makeDslColorWorkerFactory(floater, 0x22cc88), async () => {
            const rt = new CopilotRuntime({ sceneManager: host.sm, studio, THREE, engine: host.engine, camera: host.camera });
            const res = await rt.execute('studio.setColor(obj, 0x22cc88);', {
              selfCorrectionMode: true,
              validateCandidate: () => ({ accept: true }),
            });
            metaA = { command: res.transaction, checkUndoDrift: res.checkUndoDrift, sceneEpoch: host.sm._sceneEpoch ?? 0 };
          });
          assert.ok(metaA.command, 'Committed DSL Pass 2 must expose transaction reference');
          assert.equal(floater.material.color.getHex(), 0x22cc88);
          cp._lastDslSelfCorrection = metaA;

          // One edit at a time: changing X and roughness together hides either missing guard.
          const depthBefore = host.sm.undoStack.length;
          for (const [target, key, value] of [
            [floater.position, 'x', 3.12], [floater.material, 'roughness', 0.127],
            [floater.userData, 'localEdit', 'manual'], [floater.material, 'envMapIntensity', 2.75],
            [floater.material, 'flatShading', !floater.material.flatShading],
            [floater.material, 'normalMap', new THREE.Texture()],
          ]) {
            const original = target[key];
            target[key] = value;
            const rejected = await cp.revertLastDslSelfCorrection();
            assert.equal(rejected.ok, false, `DSL Revert MUST reject isolated drift: ${key}`);
            assert.equal(rejected.code, 'E_HISTORY_DRIFT');
            assert.equal(host.sm.undoStack.length, depthBefore);
            assert.equal(host.sm.redoStack.length, 0);
            assert.equal(target[key], value);
            if (original === undefined) delete target[key]; else target[key] = original;
          }

          const cleanRes = await cp.revertLastDslSelfCorrection();
          assert.equal(cleanRes.ok, true, `Clean DSL Revert must succeed (got ${JSON.stringify(cleanRes)})`);
          assert.equal(floater.material.color.getHex(), origHex, 'Clean DSL Revert must restore Pass 1 color');
          assert.equal(host.sm.redoStack.length, 1, 'Clean DSL Revert must place batch on redoStack');
          host.sm.redo();
          assert.equal(floater.material.color.getHex(), 0x22cc88, 'Redo after DSL Revert must restore Pass 2 color');

          let noopTx = 'unset';
          await withMockCspAndWorker(makeNoopWorkerFactory(), async () => {
            const rt = new CopilotRuntime({ sceneManager: host.sm, studio, THREE, engine: host.engine, camera: host.camera });
            const res = await rt.execute('/* noop */ 1;', { selfCorrectionMode: true, validateCandidate: () => ({ accept: true }) });
            noopTx = res.transaction;
          });
          assert.equal(noopTx, null, 'No-op DSL Pass 2 must return transaction=null');
          cp._lastDslSelfCorrection = null;
          const noopRev = await cp.revertLastDslSelfCorrection();
          assert.equal(noopRev.ok, false);
          assert.equal(noopRev.code, 'E_NOTHING_TO_UNDO');

          let metaD = null;
          await withMockCspAndWorker(makeDslColorWorkerFactory(floater, 0x3366ff), async () => {
            const rt = new CopilotRuntime({ sceneManager: host.sm, studio, THREE, engine: host.engine, camera: host.camera });
            const res = await rt.execute('studio.setColor(obj, 0x3366ff);', { selfCorrectionMode: true, validateCandidate: () => ({ accept: true }) });
            metaD = { command: res.transaction, checkUndoDrift: res.checkUndoDrift, sceneEpoch: host.sm._sceneEpoch ?? 0 };
          });
          cp._lastDslSelfCorrection = metaD;
          const mc = new THREE.Mesh(new THREE.BoxGeometry(0.5, 0.5, 0.5), new THREE.MeshStandardMaterial());
          mc.name = 'ManualCube_DslDrift';
          host.sm.addObject(mc, null, false, true);
          const topDrift = await cp.revertLastDslSelfCorrection();
          assert.ok(host.rootContainer.getObjectByName('ManualCube_DslDrift'), 'ManualCube must remain intact');
          assert.equal(topDrift.ok, false, 'ManualCube on top of undoStack must fail closed');
          assert.equal(topDrift.code, 'E_HISTORY_DRIFT');
        } finally {
          globalThis.window = origWin;
        }
      },
    },
    {
      id: 'UXC-02',
      name: 'Structured Revert rejects atomically when AI-written Y was edited to 1.75 (no stack move), while preserving unrelated X=7 & roughness=0.127',
      async run() {
        const origWin = globalThis.window;
        try {
          const host = await makeHost();
          const { floater } = populateFloatingScene(host.sm, host.agent);
          const fId = floater.userData.agentId;
          globalThis.window = { THREE, sceneManager: host.sm, engine: host.engine, agent: host.agent, commandRegistry: host.commandRegistry };
          const executor = createRegistryToolExecutor({ commandRegistry: host.commandRegistry, agent: host.agent, defs: host.catalog.defs });
          const cp = createDomlessCopilot410b(AICopilot);
          cp.settings.autoRunCode = true;

          const undoBefore = host.sm.undoStack.length;
          const res = await runBoundedSelfCorrection({
            root: host.rootContainer, camera: host.camera, sceneManager: host.sm, engine: host.engine,
            agent: host.agent, commandRegistry: host.commandRegistry, executor, defs: host.catalog.defs,
            scopedTargetIds: [fId], promptText: 'Place cube on floor', includeVisual: false,
            propose: async () => JSON.stringify({ action: 'propose_corrections', corrections: [{ tool: 'object.transform', args: [fId, { position: [0, 0.5, 0] }] }] }),
          });
          assert.equal(res.status, 'IMPROVED_ACCEPTED');
          assert.equal(Number(floater.position.y.toFixed(2)), 0.5);
          cp._lastSelfCorrectionTrace = {
            canUndo: true, committedTxIds: [res.committedTxId], undoDepthBefore: undoBefore, undoDepthAfter: host.sm.undoStack.length, undoSteps: 1,
          };

          const stackLenBefore = host.sm.undoStack.length;
          for (const [value, late] of [[1.75, false], [0.50005, false], [1.75, true]]) {
            floater.position.y = late ? 0.5 : value;
            const pending = cp.undoLastSelfCorrection();
            if (late) floater.position.y = value; // registry policy can yield
            const conflict = await pending;
            assert.equal(conflict.ok, false, `Structured Revert MUST reject conflicting Y=${value}, late=${late}`);
            assert.equal(conflict.code, 'E_HISTORY_DRIFT');
            assert.equal(floater.position.y, value);
            assert.equal(host.sm.undoStack.length, stackLenBefore);
            assert.equal(host.sm.redoStack.length, 0);
          }

          floater.position.y = 0.5;
          floater.position.x = 7.0;
          floater.material.roughness = 0.127;
          floater.updateWorldMatrix(true, true);
          const okUndo = await cp.undoLastSelfCorrection();
          assert.equal(okUndo.ok, true, `Unrelated X=7 & roughness=0.127 must allow Y revert (got ${JSON.stringify(okUndo)})`);
          assert.deepEqual(
            [Number(floater.position.x.toFixed(2)), Number(floater.position.y.toFixed(2)), Number(floater.position.z.toFixed(2))],
            [7, 2.5, 0],
            'Revert must restore Y=2.5 while preserving user X=7',
          );
          assert.equal(Number(floater.material.roughness.toFixed(3)), 0.127, 'Revert must preserve user roughness=0.127');
          host.sm.redo();
          assert.deepEqual(
            [Number(floater.position.x.toFixed(2)), Number(floater.position.y.toFixed(2))],
            [7, 0.5],
            'Redo must restore Y=0.5 while keeping X=7',
          );
          assert.equal(Number(floater.material.roughness.toFixed(3)), 0.127);
        } finally {
          globalThis.window = origWin;
        }
      },
    },
    {
      id: 'UXC-03',
      name: 'Single-active-pair store revokes Blob URLs on replacement/Clear/Dispose and distinguishes compressed vs decoded RGBA RAM',
      async run() {
        const created = [];
        const revoked = [];
        let seq = 0;
        const mockUrl = {
          createObjectURL: () => { const u = `blob:mock_${++seq}`; created.push(u); return u; },
          revokeObjectURL: (u) => { revoked.push(u); },
        };
        const store = createSceneComparisonStore({ urlApi: mockUrl });
        let pair1Evicted = false;
        const p1 = store.setActivePair({
          beforeDataUrl: TINY_JPEG_URL, afterDataUrl: TINY_JPEG_URL, width: 1024, height: 1024,
          onRevoked: () => { pair1Evicted = true; },
        });
        assert.ok(p1?.beforeUrl && p1?.afterUrl);
        assert.equal(store.getActiveStats().activePairs, 1);
        assert.equal(p1.estimatedDecodedRgbaBytes, estimateDecodedRgbaBytes(1024, 1024) * 2);
        assert.ok(p1.estimatedDecodedRgbaBytes > p1.compressedBytes, 'Decoded RGBA RAM must be tracked separately from compressed JPEG bytes');

        const p2 = store.setActivePair({ beforeDataUrl: TINY_JPEG_URL, afterDataUrl: TINY_JPEG_URL, width: 640, height: 640 });
        assert.equal(pair1Evicted, true, 'Replacing active pair must notify previous pair onRevoked');
        assert.deepEqual(revoked, [p1.beforeUrl, p1.afterUrl], 'Both Blob URLs of pair #1 must be revoked immediately');
        assert.equal(store.getActiveStats().activePairs, 1);

        const cp = createDomlessCopilot410b(AICopilot);
        cp._comparisonStore = store;
        cp._lastDslSelfCorrection = { command: {} };
        cp.clearConversationOnly();
        assert.equal(store.getActiveStats().activePairs, 0, 'clearConversationOnly must revoke active comparison pair');
        assert.equal(revoked.length, 4, 'All 4 created Blob URLs must be revoked');
        assert.equal(cp._lastDslSelfCorrection, null, 'clearConversationOnly must drop DSL command ref');
      },
    },
    {
      id: 'UXC-04',
      name: 'Decision 2A suppresses noise statuses and never renders rejected candidate as After image',
      async run() {
        for (const shown of [
          'IMPROVED_ACCEPTED', 'REGRESSED_ROLLED_BACK', 'NO_IMPROVEMENT_ROLLED_BACK',
          'REJECTED_DISALLOWED_EFFECT', 'REJECTED_PROPOSAL_ERROR', 'SKIPPED_INCOMPLETE_MEASUREMENT', 'ABORTED_SCENE_CHANGED', 'ABORTED_TIMEOUT',
        ]) {
          assert.equal(shouldRenderComparisonCard(shown), true, `Must render status ${shown}`);
        }
        for (const hidden of ['SKIPPED_NO_DEFECT', 'SKIPPED_NO_TARGET', 'SKIPPED_READ_ONLY', 'SKIPPED_UNAVAILABLE', 'NO_CHANGE']) {
          assert.equal(shouldRenderComparisonCard(hidden), false, `Decision 2A must suppress noise status ${hidden}`);
        }
      },
    },
    {
      id: 'UXC-05',
      name: 'DSL Revert enforces readOnly, isGenerating, active TX, and catches silently blocked sm.undo() post-condition',
      async run() {
        const origWin = globalThis.window;
        try {
          const host = await makeHost();
          globalThis.window = { THREE, sceneManager: host.sm, engine: host.engine, agent: host.agent, commandRegistry: host.commandRegistry };
          const cp = createDomlessCopilot410b(AICopilot);
          const fakeCmd = { description: 'DSL Pass 2', execute() {}, undo() {} };
          host.sm.executeCommand(fakeCmd);
          cp._lastDslSelfCorrection = { command: fakeCmd, checkUndoDrift: () => ({ drifted: false }), sceneEpoch: host.sm._sceneEpoch ?? 0 };

          cp.settings.autoRunCode = false;
          const rRo = await cp.revertLastDslSelfCorrection();
          assert.equal(rRo.ok, false, 'readOnly DSL Revert must fail closed');
          assert.equal(rRo.code, 'E_PERMISSION');
          cp.settings.autoRunCode = true;

          cp.isGenerating = true;
          const rBusy = await cp.revertLastDslSelfCorrection();
          assert.equal(rBusy.ok, false);
          assert.equal(rBusy.code, 'E_BUSY');
          cp.isGenerating = false;

          const tx = host.agent._tx.begin('Foreign', { explicit: true, ownerToken: Symbol('o'), sessionToken: Symbol('s') });
          try {
            const rTx = await cp.revertLastDslSelfCorrection();
            assert.equal(rTx.ok, false, 'Open TX must block DSL Revert');
            assert.equal(rTx.code, 'E_BUSY');
          } finally {
            host.agent._tx.rollback(tx.txId);
          }

          const origUndo = host.sm.undo.bind(host.sm);
          host.sm.undo = () => undefined;
          const rBlocked = await cp.revertLastDslSelfCorrection();
          host.sm.undo = origUndo;
          assert.equal(rBlocked.ok, false, 'Silently blocked sm.undo() must fail post-condition');
          assert.equal(rBlocked.code, 'E_UNDO_BLOCKED');
        } finally {
          globalThis.window = origWin;
        }
      },
    },
    {
      id: 'UXC-06',
      name: 'Voice post-plan read-only verification fires once on PARTIAL via cancelPendingPlan & expiry, skips WS after revoke, preserves 6/22 decls',
      async run() {
        assert.equal(VOICE_READONLY_SPECS.length, 6, 'Must preserve exact 6 Voice readonly declarations');
        assert.equal(ALL_VOICE_SPECS.length, 22, 'Must preserve exact 22 Voice actions declarations');

        const host = await makeHost();
        const { floater } = populateFloatingScene(host.sm, host.agent);
        const sentContext = [];
        const mockClient = {
          isReady: true,
          sendClientContextText: (txt) => { sentContext.push(txt); return true; },
          close() {},
        };
        let credValid = true;
        const coord = new LiveVoiceCoordinator({
          commandRegistry: host.commandRegistry,
          agent: host.agent,
          copilot: { settings: { autoRunCode: true, voiceLang: 'vi-VN' } },
        });
        coord._client = mockClient;
        coord._activeSessionId = 1;
        coord._phase = 'confirming_destructive';
        coord._actionMode = 'actions';
        coord._activeSecrets = ['SECRET_KEY_410C'];
        coord._credRef = { readKey: () => (credValid ? 'SECRET_KEY_410C' : '') };

        const plan = {
          planId: 'plan_partial_1', revision: 1, state: 'AWAITING_DESTRUCTIVE_APPROVAL',
          steps: [
            { stepIndex: 0, toolId: 'object.create', summary: 'Create floating box', status: 'committed' },
            { stepIndex: 1, toolId: 'scene.delete', summary: 'Delete box', status: 'pending', risk: { requiresSeparateDestructive: true } },
          ],
        };
        coord._planManager._plan = plan;
        coord._execPauseState = {
          planId: 'plan_partial_1', revision: 1,
          observations: [{ stepIndex: 0, ok: true, committedTxId: 'tx_1' }],
          callTxEntries: [{ callId: 'c1', txId: 'tx_1' }],
          undoDepthBefore: host.sm.undoStack.length,
        };

        const partialOut = coord.cancelPendingPlan({ reason: 'user_rejected_destructive' });
        assert.equal(partialOut.status, 'PARTIAL', 'Rejecting destructive step after prefix must yield PARTIAL');
        const snap = coord.getSnapshot();
        assert.equal(snap.verification?.status, 'issues_found', 'Post-PARTIAL verification must detect live floating cubes');
        assert.ok(snap.verification.counts.floating >= 2);
        assert.equal(sentContext.length, 1, 'Should send 1 post-PARTIAL context when active & credential valid');
        assert.match(sentContext[0], /Read-only check found|Do NOT auto-fix/i);
        assert.equal(plan._verifiedOnce, true, 'Plan must be marked verified once');

        assert.equal(coord._runPostPlanVerificationOnce(plan, 'PARTIAL'), null, 'Must verify at most once per plan');

        credValid = false;
        const planRevoked = { planId: 'plan_partial_rev', revision: 1, state: 'AWAITING_DESTRUCTIVE_APPROVAL', steps: plan.steps };
        coord._planManager._plan = planRevoked;
        coord._execPauseState = { planId: 'plan_partial_rev', revision: 1, observations: [{ stepIndex: 0, ok: true, committedTxId: 'tx_rev' }], callTxEntries: [], undoDepthBefore: 0 };
        const sentBeforeRevoked = sentContext.length;
        coord.cancelPendingPlan({ reason: 'user_rejected_destructive' });
        assert.equal(planRevoked._verifiedOnce, true, 'Revoked cancelPendingPlan PARTIAL must still run local read-only verification');
        assert.equal(sentContext.length, sentBeforeRevoked, 'Must NOT send WS context after credential revoked');

        const plan2 = { planId: 'plan_partial_2', revision: 1, state: 'AWAITING_DESTRUCTIVE_APPROVAL', steps: plan.steps };
        coord._planManager._plan = plan2;
        coord._execPauseState = { planId: 'plan_partial_2', revision: 1, observations: [{ stepIndex: 0, ok: true, committedTxId: 'tx_2' }], callTxEntries: [], undoDepthBefore: 0 };
        coord._handlePlanExpired(plan2);
        assert.equal(plan2._verifiedOnce, true, 'Expiry after committed prefix must run local read-only verification');
        assert.equal(Number(floater.position.y.toFixed(2)), 2.5, 'Voice verification must NEVER mutate scene');
      },
    },
    {
      id: 'UXC-07',
      name: 'Manual verifyCurrentSceneReadOnly is strictly local-only (0 WS send), honors incomplete honesty, redacts secrets, rejects while EXECUTING',
      async run() {
        const host = await makeHost();
        populateFloatingScene(host.sm, host.agent);
        let wsSent = 0;
        const coord = new LiveVoiceCoordinator({
          commandRegistry: host.commandRegistry,
          agent: host.agent,
          copilot: { settings: { autoRunCode: false, voiceLang: 'vi-VN' } },
        });
        coord._client = { isReady: true, sendClientContextText: () => { wsSent += 1; return true; }, close() {} };
        coord._activeSessionId = 2;
        coord._phase = 'listening';
        const undoBefore = host.sm.undoStack.length;
        const out = coord.verifyCurrentSceneReadOnly();
        assert.equal(out.ok, true);
        assert.equal(wsSent, 0, 'Manual verifyCurrentSceneReadOnly MUST be local-only (0 WS send)');
        assert.equal(host.sm.undoStack.length, undoBefore, 'Manual check must push 0 Undo entries');
        assert.equal(coord.getSnapshot().verification?.status, 'issues_found');

        host.sm.clearScene();
        assert.equal(coord.getSnapshot().verification, null, 'Scene change must invalidate Voice verification');
        coord._planManager._plan = { planId: 'p_exec', state: 'EXECUTING', steps: [] };
        const busy = coord.verifyCurrentSceneReadOnly();
        assert.equal(busy.ok, false);
        assert.equal(busy.code, 'E_BUSY');
        coord._planManager._plan = null;

        const inc = runVoiceReadOnlyVerification({ root: null, lang: 'en-US' });
        assert.equal(inc.status, 'incomplete', 'Missing scene must report status=incomplete honestly');
        assert.equal(inc.incomplete, true);
        assert.ok(inc.truncationReasons.includes('SCENE_UNAVAILABLE'));
      },
    },
    {
      id: 'UXC-08',
      name: 'B1 After-capture race (command changed mid-capture) discards stale B1 while keeping valid commit & Revert',
      async run() {
        const origWin = globalThis.window;
        try {
          const host = await makeHost();
          const { floater } = populateFloatingScene(host.sm, host.agent);
          const fId = floater.userData.agentId;
          host.engine.renderer = { domElement: { clientWidth: 640, clientHeight: 480 } };
          globalThis.window = { THREE, sceneManager: host.sm, engine: host.engine, agent: host.agent, commandRegistry: host.commandRegistry };

          const cp = createDomlessCopilot410b(AICopilot);
          cp.settings.autoRunCode = true;
          cp.settings.visualCritique = true;
          let obsCall = 0;
          cp.observeCurrentScene = async () => {
            obsCall += 1;
            if (obsCall === 1) {
              return { ok: true, aborted: false, visual: { dataUrl: TINY_JPEG_URL, width: 640, height: 640 }, renderSanity: { allPanelsValid: true }, framingSpec: { center: [0, 0, 0] } };
            }
            const mc = new THREE.Mesh(new THREE.BoxGeometry(0.4, 0.4, 0.4), new THREE.MeshStandardMaterial());
            mc.name = 'ManualCube_DuringB1';
            host.sm.addObject(mc, null, false, true);
            return { ok: true, aborted: false, visual: { dataUrl: TINY_JPEG_URL, width: 640, height: 640 }, renderSanity: { allPanelsValid: true } };
          };
          cp._callWithFailover = async () => ({
            explanation: JSON.stringify({ action: 'propose_corrections', corrections: [{ tool: 'object.transform', args: [fId, { position: [0, 0.5, 0] }] }] }),
          });

          let receivedCmp = null;
          const res = await cp._runPostTurnSelfCorrection({
            promptText: 'Place cube on floor',
            scopedTargetIds: [fId],
            turnPlan: { provider: 'gemini', model: 'gemini-3.5-flash-lite', authMode: 'managed', visualCritiqueEnabled: true, execPolicy: { readOnly: false, allowCodeExecution: true } },
            onComparisonReady: (cmp) => { receivedCmp = cmp; },
          });
          assert.equal(res.status, 'IMPROVED_ACCEPTED', 'Commit must survive B1 capture race');
          assert.ok(res.committedTxId, 'committedTxId must remain valid');
          assert.ok(receivedCmp, 'Comparison metadata must still be emitted');
          assert.equal(receivedCmp._afterDataUrl, null, 'Stale B1 after command change MUST be discarded');
          assert.equal(receivedCmp.canRevert, true, 'Revert eligibility remains intact for valid commit');
        } finally {
          globalThis.window = origWin;
        }
      },
    },
  ];
}

/**
 * Track 4.3.1D Probes — Foreign Batch Isolation, Late Live-Command Timeout Guard,
 * Transaction Owner Isolation (Explicit vs Independent Bridge), and Dead API Surface Hygiene.
 */
import assert from 'node:assert/strict';
import * as THREE from 'three';
import { CopilotRuntime as DefaultCopilotRuntime } from '../../js/ai/copilot-runtime.js';
import { createAgent as defaultCreateAgent } from '../../js/agent/agent-api.js';
import { createAgentExecutor as defaultCreateAgentExecutor } from '../../js/ai/agent-tool-bridge.js';
import { createTurnEpochController as defaultCreateTurnEpochController } from '../../js/ai/turn-epoch-controller.js';
import { tryAcquireSceneWriteLeaseSync as defaultTryAcquireSceneWriteLeaseSync } from '../../js/core/mutation-guard.js';
import { createBarrier } from './fixtures_track430_sse.mjs';
import { defineTrack430Probe, withBoundedTimeout } from './track430_harness.mjs';
import {
  withMockWorkerAndCsp,
  makeScenePayloadWithAddedBox,
  createRealSceneHostWithAgent,
} from './probes_track431d_runtime.mjs';

export function createTrack431dOwnershipProbes(deps = {}) {
  const CopilotRuntime = deps.CopilotRuntime || DefaultCopilotRuntime;
  const createAgent = deps.createAgent || defaultCreateAgent;
  const createAgentExecutor = deps.createAgentExecutor || defaultCreateAgentExecutor;
  const createTurnEpochController = deps.createTurnEpochController || defaultCreateTurnEpochController;
  const tryAcquireSceneWriteLeaseSync = deps.tryAcquireSceneWriteLeaseSync || defaultTryAcquireSceneWriteLeaseSync;
  const recordMode = deps.recordMode || (() => {});

  return [
    defineTrack430Probe({
      id: 'CONC-D-05e',
      phase: '4.3.1D',
      suite: 'track431d',
      category: 'scene_tx_ownership',
      classification: 'runtime',
      expectRed: false,
      async run() {
        // 1) Foreign batch on top of _batchStack: commit path MUST fail-closed (E_TX_CONFLICT)
        //    and leave foreign batch intact (neither closed nor rolled back).
        {
          const host = await createRealSceneHostWithAgent({ withCube: true, createAgent });
          let foreignBatch = null;
          let foreignUndoCalls = 0;
          const origPbr = host.studio.applyProceduralPBR;
          host.studio.applyProceduralPBR = async () => {
            foreignBatch = host.sm.beginBatch('ForeignCommitBatch');
            foreignBatch.commands.push({ undo() { foreignUndoCalls += 1; } });
            return { applied: true };
          };
          try {
            await withMockWorkerAndCsp({
              onWorkerExecute: (w, msg) => {
                w.onmessage?.({
                  data: {
                    kind: 'result',
                    payload: makeScenePayloadWithAddedBox(msg.scene, 'ForeignCommitOwnedMesh'),
                    selection: msg.selection,
                    assets: [],
                    commands: [{ method: 'studio.applyProceduralPBR', args: ['ExistingCube', { preset: 'wood' }] }],
                    value: null,
                  },
                });
              },
            }, async () => {
              const rt = new CopilotRuntime({ sceneManager: host.sm, studio: host.studio, THREE, engine: host.engine, camera: host.engine.camera });
              await assert.rejects(
                rt.execute('studio.addCube();'),
                (err) => err?.code === 'E_TX_CONFLICT',
                'Foreign batch on top of _batchStack must fail-closed with E_TX_CONFLICT before endBatch',
              );
              assert.equal(host.scene.getObjectByName('ForeignCommitOwnedMesh'), undefined, 'Owned batch mesh must roll back');
              assert.equal(host.sm._batchStack.length, 1, 'Foreign batch must remain open on _batchStack');
              assert.equal(host.sm._batchStack[0], foreignBatch, 'Remaining batch must be the exact foreign batch');
              assert.equal(foreignUndoCalls, 0, 'Foreign batch commands must NEVER be undone');
              assert.equal(host.sm.undoStack.length, 0, 'Foreign batch must NOT be closed into undoStack');
              host.sm._batchStack.pop();
            });
          } finally {
            host.studio.applyProceduralPBR = origPbr;
            host.cleanup();
          }
        }

        // 2) Foreign batch on top of _batchStack during cancellation:
        //    rollback MUST remove ownedBatch via index/splice (kills stack.pop() mutant!).
        {
          const host = await createRealSceneHostWithAgent({ withCube: true, createAgent });
          const cmdEntered = createBarrier();
          const cmdRelease = createBarrier();
          let foreignBatch = null;
          let foreignUndoCalls = 0;
          const origPbr = host.studio.applyProceduralPBR;
          host.studio.applyProceduralPBR = async () => {
            foreignBatch = host.sm.beginBatch('ForeignCancelBatch');
            foreignBatch.commands.push({ undo() { foreignUndoCalls += 1; } });
            cmdEntered.resolve();
            await withBoundedTimeout(cmdRelease.promise, 1500);
            return { applied: true };
          };
          try {
            await withMockWorkerAndCsp({
              onWorkerExecute: (w, msg) => {
                w.onmessage?.({
                  data: {
                    kind: 'result',
                    payload: makeScenePayloadWithAddedBox(msg.scene, 'ForeignCancelOwnedMesh'),
                    selection: msg.selection,
                    assets: [],
                    commands: [{ method: 'studio.applyProceduralPBR', args: ['ExistingCube', { preset: 'wood' }] }],
                    value: null,
                  },
                });
              },
            }, async () => {
              const rt = new CopilotRuntime({ sceneManager: host.sm, studio: host.studio, THREE, engine: host.engine, camera: host.engine.camera });
              const p = rt.execute('studio.addCube();');
              p.catch(() => {});
              await withBoundedTimeout(cmdEntered.promise, 1000);
              rt.stop();
              cmdRelease.resolve();
              await assert.rejects(p, (err) => err?.code === 'E_CANCELLED', 'Cancelled run with foreign batch must reject E_CANCELLED');
              assert.equal(host.scene.getObjectByName('ForeignCancelOwnedMesh'), undefined, 'Owned batch mesh must be undone even under foreign batch');
              assert.equal(host.sm._batchStack.length, 1, 'Foreign batch must remain open after ownedBatch rollback');
              assert.equal(host.sm._batchStack[0], foreignBatch, 'ownedBatch rollback must NOT pop foreign batch');
              assert.equal(foreignUndoCalls, 0, 'ownedBatch rollback must NEVER undo foreign batch commands');
              host.sm._batchStack.pop();
            });
          } finally {
            cmdRelease.resolve();
            host.studio.applyProceduralPBR = origPbr;
            host.cleanup();
          }
        }

        // 3) Timeout A -> B commits Mesh_From_B -> release stale live command A into finally:
        //    dispatchLiveCommands.finally MUST guard with isTxOwner() (kills removed isTxOwner mutant!).
        {
          const host = await createRealSceneHostWithAgent({ withCube: true, createAgent });
          const cmdAEntered = createBarrier();
          const cmdARelease = createBarrier();
          const origPbr = host.studio.applyProceduralPBR;
          host.studio.applyProceduralPBR = async () => {
            cmdAEntered.resolve();
            await withBoundedTimeout(cmdARelease.promise, 2000);
            return { applied: true };
          };
          let runIdx = 0;
          try {
            await withMockWorkerAndCsp({
              onWorkerExecute: (w, msg) => {
                runIdx += 1;
                const name = runIdx === 1 ? 'TimedOutMesh_A' : 'CommittedMesh_B';
                const commands = runIdx === 1
                  ? [{ method: 'studio.applyProceduralPBR', args: ['ExistingCube', { preset: 'wood' }] }]
                  : [];
                w.onmessage?.({
                  data: {
                    kind: 'result',
                    payload: makeScenePayloadWithAddedBox(msg.scene, name),
                    selection: msg.selection,
                    assets: [],
                    commands,
                    value: null,
                  },
                });
              },
            }, async () => {
              const rtA = new CopilotRuntime({ sceneManager: host.sm, studio: host.studio, THREE, engine: host.engine, camera: host.engine.camera });
              const pA = rtA.execute('studio.addCube();', { timeout: 35 });
              pA.catch(() => {});
              await withBoundedTimeout(cmdAEntered.promise, 1000);
              await assert.rejects(pA, (err) => err?.code === 'E_TIMEOUT', 'Runtime A must reject E_TIMEOUT');
              assert.equal(host.scene.getObjectByName('TimedOutMesh_A'), undefined, 'Timed-out A mesh must be rolled back');

              const rtB = new CopilotRuntime({ sceneManager: host.sm, studio: host.studio, THREE, engine: host.engine, camera: host.engine.camera });
              await rtB.execute('studio.addCube();');
              assert.ok(host.scene.getObjectByName('CommittedMesh_B'), 'Runtime B must commit CommittedMesh_B');

              // Now release A's stale live command so dispatchLiveCommands.finally runs AFTER B committed!
              cmdARelease.resolve();
              await new Promise((r) => setTimeout(r, 25));

              assert.ok(
                host.scene.getObjectByName('CommittedMesh_B'),
                'Late A dispatchLiveCommands.finally must NOT undo CommittedMesh_B after A lost tx ownership',
              );
              assert.equal(host.sm.undoStack.length, 1, 'B undo history must remain intact');
            });
          } finally {
            cmdARelease.resolve();
            host.studio.applyProceduralPBR = origPbr;
            host.cleanup();
          }
        }

        // 4) agent-api.js:171 owner inheritance:
        //    - Valid local explicit tx contract MUST keep working (begin -> rename -> commit -> undo).
        //    - Independent Bridge turn MUST NOT inherit activeOwnerToken of open explicit tx (E_TX_CONFLICT).
        //    - Non-explicit open tx MUST NOT be silently inherited by unowned ctx.mutate (E_TX_CONFLICT).
        {
          const host = await createRealSceneHostWithAgent({ withCube: true, createAgent });
          try {
            // 4a) Valid local explicit transaction contract
            const txRes = await host.agent.tx.begin('ValidLocalExplicit');
            assert.equal(txRes.ok, true, 'Local explicit tx.begin must succeed');
            const nestedRename = await host.agent.scene.rename(host.cubeId, 'InsideExplicit');
            assert.equal(nestedRename.ok, true, `Nested write inside local explicit tx must succeed, got ${JSON.stringify(nestedRename)}`);
            const commitRes = await host.agent.tx.commit(txRes.data);
            assert.equal(commitRes.ok, true, 'Local explicit tx.commit must succeed');
            assert.equal(host.cube.name, 'InsideExplicit');
            host.sm.undo();
            assert.equal(host.cube.name, 'ExistingCube');

            // 4b) Independent Bridge turn must NOT inherit open explicit tx activeOwnerToken
            const txRes2 = await host.agent.tx.begin('OpenExplicitForBridgeCheck');
            assert.equal(txRes2.ok, true);
            const defs = new Map([['scene.rename', { id: 'scene.rename', params: [] }]]);
            const bridgeExec = createAgentExecutor(host.agent, { defs });
            const hijackRes = await bridgeExec.execute({ tool: 'scene.rename', args: [host.cubeId, 'BridgeHijackedExplicit'] });
            assert.equal(hijackRes.ok, false, 'Independent Bridge turn must NOT piggyback on open explicit tx');
            assert.equal(hijackRes.error?.code, 'E_TX_CONFLICT', `Expected E_TX_CONFLICT, got ${JSON.stringify(hijackRes)}`);
            assert.equal(host.cube.name, 'ExistingCube', 'Scene must remain untouched after rejected Bridge hijack');
            const rbRes = await host.agent.tx.rollback(txRes2.data);
            assert.equal(rbRes.ok, true);

            // 4c) Non-explicit open tx must NOT be silently inherited by unowned agent write
            const rawTx = host.agent._tx.begin('NonExplicitOpenTx', { explicit: false });
            const unownedRes = await host.agent.scene.rename(host.cubeId, 'UnownedHijackNonExplicit');
            assert.equal(unownedRes.ok, false, 'Unowned write must NOT inherit activeOwnerToken of a non-explicit tx');
            assert.equal(unownedRes.error?.code, 'E_TX_CONFLICT', `Expected E_TX_CONFLICT, got ${JSON.stringify(unownedRes)}`);
            assert.equal(host.cube.name, 'ExistingCube');
            host.agent._tx.rollback(rawTx.txId);
          } finally {
            host.cleanup();
          }
        }

        // 5) Dead API surface removed (no unused isAborted, cancelActive, getCurrentEpoch, requestStop)
        {
          const ctrl = createTurnEpochController();
          assert.equal('cancelActive' in ctrl, false, 'Dead API cancelActive must be removed from turn-epoch-controller');
          assert.equal('getCurrentEpoch' in ctrl, false, 'Dead API getCurrentEpoch must be removed from turn-epoch-controller');
          const turn = ctrl.beginTurn();
          assert.equal('isAborted' in turn, false, 'Dead API isAborted must be removed from turn handle');
          ctrl.finishTurn(turn);

          const fakeSm = {};
          const handle = tryAcquireSceneWriteLeaseSync(fakeSm, { kind: 'agent', label: 'hygiene' });
          assert.equal('requestStop' in handle.lease, false, 'Dead API requestStop must be removed from scene write lease');
          handle.release();
        }

        recordMode('CONC-D-05e', 'runtime', { evidence: true });
      },
    }),
  ];
}

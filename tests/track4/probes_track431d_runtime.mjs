/**
 * Track 4.3.1D Probes — CopilotRuntime Cancellation & Scene Transaction Ownership (All 4 Directions).
 */
import assert from 'node:assert/strict';
import * as THREE from 'three';
import { SceneManager } from '../../js/core/scene-manager.js';
import { RapidStudio } from '../../js/scripting/rapid-api.js';
import { createAgent as defaultCreateAgent } from '../../js/agent/agent-api.js';
import { CopilotRuntime as DefaultCopilotRuntime } from '../../js/ai/copilot-runtime.js';
import { serializeScene } from '../../js/ai/copilot-serialization.js';
import { createAgentExecutor as defaultCreateAgentExecutor } from '../../js/ai/agent-tool-bridge.js';
import { withDomStubs } from './test_helpers.mjs';
import { createBarrier } from './fixtures_track430_sse.mjs';
import { defineTrack430Probe, withBoundedTimeout } from './track430_harness.mjs';

const VALID_CSP = "default-src 'none'; connect-src 'none'; worker-src 'none'; script-src 'self'";

export function withMockWorkerAndCsp({ onWorkerExecute, onCspFetch } = {}, fn) {
  const origFetch = globalThis.fetch;
  const origWorker = globalThis.Worker;
  globalThis.fetch = async (url, init) => {
    if (String(url).includes('copilot-exec-worker.js')) {
      if (onCspFetch) return onCspFetch(url, init);
      return new Response('', { status: 200, headers: { 'content-security-policy': VALID_CSP } });
    }
    return origFetch(url, init);
  };
  globalThis.Worker = class MockCopilotWorker {
    constructor() {
      this.terminated = false;
      this.onmessage = null;
      this.onerror = null;
    }
    postMessage(msg) {
      if (msg?.kind === 'execute' && onWorkerExecute) {
        queueMicrotask(() => onWorkerExecute(this, msg));
      }
    }
    terminate() {
      this.terminated = true;
    }
  };
  return Promise.resolve().then(fn).finally(() => {
    globalThis.fetch = origFetch;
    globalThis.Worker = origWorker;
  });
}

export function makeScenePayloadWithAddedBox(beforePayload, name = 'RuntimeBox') {
  const tempRoot = new THREE.Group();
  const mesh = new THREE.Mesh(
    new THREE.BoxGeometry(1, 1, 1),
    new THREE.MeshStandardMaterial({ color: 0x22c55e }),
  );
  mesh.name = name;
  tempRoot.add(mesh);
  const serialized = serializeScene(tempRoot);
  const payload = structuredClone(beforePayload);
  payload.scene.geometries = [...(payload.scene.geometries || []), ...(serialized.scene.geometries || [])];
  payload.scene.materials = [...(payload.scene.materials || []), ...(serialized.scene.materials || [])];
  payload.scene.children = [...(payload.scene.children || []), ...(serialized.scene.children || [])];
  return payload;
}

export async function createRealSceneHostWithAgent({ withCube = true, createAgent = defaultCreateAgent } = {}) {
  const scene = new THREE.Scene();
  const sm = new SceneManager(scene);
  const camera = new THREE.PerspectiveCamera(45, 1.33, 0.1, 100);
  camera.name = 'MainCam';
  const target = new THREE.Vector3(0, 0, 0);
  const controls = { target, update: () => camera.lookAt(target) };
  const engine = {
    scene, camera, controls, sceneManager: sm,
    transformControls: { object: null, detach() {} },
    markShadowDirty() {}, requestRender() {}, focusOnObject() {},
  };
  const cameraManager = { cameras: [], getCamera: () => null, getCameraEntry: () => null, listCameras: () => [], frameSelection: () => true };
  const studio = new RapidStudio({ scene, camera, sceneManager: sm, engine, THREE });
  sm.studio = studio;
  const app = { sceneManager: sm, engine, cameraManager, currentShadingMode: 'solid', studio };
  let agent = null;
  await withDomStubs(async () => {
    agent = await createAgent(app);
  });
  let cube = null;
  let cubeId = null;
  if (withCube) {
    cube = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial({ color: 0x3b82f6 }));
    cube.name = 'ExistingCube';
    sm.addObject(cube, null, false, false);
    const found = await agent.scene.find({ name: 'ExistingCube' });
    cubeId = found?.data?.[0]?.agentId || null;
  }
  return { scene, sm, engine, studio, app, agent, cube, cubeId, cleanup() { try { sm.clearScene(); } catch {} } };
}

export function createTrack431dRuntimeProbes(deps = {}) {
  const CopilotRuntime = deps.CopilotRuntime || DefaultCopilotRuntime;
  const createAgentExecutor = deps.createAgentExecutor || defaultCreateAgentExecutor;
  const createAgent = deps.createAgent || defaultCreateAgent;
  const recordMode = deps.recordMode || (() => {});

  return [
    defineTrack430Probe({
      id: 'CONC-D-05a',
      phase: '4.3.1D',
      suite: 'track431d',
      category: 'runtime_cancellation',
      classification: 'runtime',
      expectRed: false,
      async run() {
        const host = await createRealSceneHostWithAgent({ withCube: true, createAgent });
        try {
          const cspEntered = createBarrier();
          const cspRelease = createBarrier();
          const ac1 = new AbortController();
          let workerCreated = 0;
          let cspSignal = null;
          await withMockWorkerAndCsp({
            onCspFetch: async (_url, init) => {
              cspSignal = init?.signal || null;
              cspEntered.resolve();
              if (init?.signal?.aborted) throw new DOMException('Aborted', 'AbortError');
              await withBoundedTimeout(cspRelease.promise, 1500);
              if (init?.signal?.aborted) throw new DOMException('Aborted', 'AbortError');
              return new Response('', { status: 200, headers: { 'content-security-policy': VALID_CSP } });
            },
            onWorkerExecute: () => { workerCreated += 1; },
          }, async () => {
            const rt = new CopilotRuntime({ sceneManager: host.sm, studio: host.studio, THREE, engine: host.engine, camera: host.engine.camera });
            const p = rt.execute('studio.addCube();', { signal: ac1.signal });
            p.catch(() => {});
            await withBoundedTimeout(cspEntered.promise, 1000);
            assert.ok(cspSignal, 'CSP fetch must receive AbortSignal');
            ac1.abort();
            rt.stop();
            assert.equal(cspSignal.aborted, true, 'CSP fetch signal must abort on Stop');
            cspRelease.resolve();
            await assert.rejects(p, (e) => e?.code === 'E_CANCELLED', 'Stop at CSP fetch must reject E_CANCELLED');
            assert.equal(workerCreated, 0, 'Worker must never start when stopped during CSP fetch');
          });

          const workerEntered = createBarrier();
          let workerInst = null;
          const ac2 = new AbortController();
          await withMockWorkerAndCsp({
            onWorkerExecute: (w) => {
              workerInst = w;
              workerEntered.resolve();
            },
          }, async () => {
            const rt = new CopilotRuntime({ sceneManager: host.sm, studio: host.studio, THREE, engine: host.engine, camera: host.engine.camera });
            const p = rt.execute('studio.addCube();', { signal: ac2.signal });
            await withBoundedTimeout(workerEntered.promise, 1000);
            ac2.abort();
            await assert.rejects(p, (e) => e?.code === 'E_CANCELLED', 'Stop during Worker must reject E_CANCELLED');
            assert.equal(workerInst?.terminated, true, 'Worker must be terminated on Stop');
            assert.equal(host.sm.undoStack.length, 0);
          });
          recordMode('CONC-D-05a', 'runtime', { evidence: true });
        } finally {
          host.cleanup();
        }
      },
    }),

    defineTrack430Probe({
      id: 'CONC-D-05b',
      phase: '4.3.1D',
      suite: 'track431d',
      category: 'runtime_cancellation',
      classification: 'runtime',
      expectRed: false,
      async run() {
        const host = await createRealSceneHostWithAgent({ withCube: true, createAgent });
        const cmd1Entered = createBarrier();
        const cmd1Release = createBarrier();
        let cmd1Calls = 0;
        let cmd2Calls = 0;
        let cmd1Signal = null;
        const origPbr = host.studio.applyProceduralPBR;
        const origSetColor = host.studio.setColor;
        host.studio.applyProceduralPBR = async (_target, opts) => {
          cmd1Calls += 1;
          cmd1Signal = opts?.signal || null;
          cmd1Entered.resolve();
          await withBoundedTimeout(cmd1Release.promise, 1500);
          return { applied: true };
        };
        host.studio.setColor = () => {
          cmd2Calls += 1;
          return true;
        };
        try {
          await withMockWorkerAndCsp({
            onWorkerExecute: (w, msg) => {
              const payload = makeScenePayloadWithAddedBox(msg.scene, 'TempLiveBox');
              w.onmessage?.({
                data: {
                  kind: 'result',
                  payload,
                  selection: msg.selection,
                  assets: [],
                  commands: [
                    { method: 'studio.applyProceduralPBR', args: ['ExistingCube', { preset: 'wood' }] },
                    { method: 'studio.setColor', args: ['ExistingCube', '#ff0000'] },
                  ],
                  value: null,
                },
              });
            },
          }, async () => {
            const rt = new CopilotRuntime({ sceneManager: host.sm, studio: host.studio, THREE, engine: host.engine, camera: host.engine.camera });
            const p = rt.execute('studio.addCube();');
            p.catch(() => {});
            await withBoundedTimeout(cmd1Entered.promise, 1000, 'Live command #1 never started');
            rt.stop();
            assert.equal(cmd1Signal?.aborted, true, 'Stop must abort liveAbort signal passed to live command #1');
            cmd1Release.resolve();

            await assert.rejects(p, (err) => err?.code === 'E_CANCELLED', 'Stop during live command #1 must reject E_CANCELLED (not fulfill)');
            assert.equal(cmd1Calls, 1);
            assert.equal(cmd2Calls, 0, 'Live command #2 must NEVER run after Stop');
            assert.equal(host.sm._batchStack.length, 0, 'batchStack must be empty after rollback');
            assert.equal(host.sm.undoStack.length, 0, 'No transaction may commit after Stop');
            assert.equal(host.scene.getObjectByName('TempLiveBox'), undefined, 'Added mesh must be rolled back');
            recordMode('CONC-D-05b', 'runtime', { evidence: true });
          });
        } finally {
          cmd1Release.resolve();
          host.studio.applyProceduralPBR = origPbr;
          host.studio.setColor = origSetColor;
          host.cleanup();
        }
      },
    }),

    defineTrack430Probe({
      id: 'CONC-D-05c',
      phase: '4.3.1D',
      suite: 'track431d',
      category: 'runtime_cancellation',
      classification: 'runtime',
      expectRed: false,
      async run() {
        const host = await createRealSceneHostWithAgent({ withCube: true, createAgent });
        try {
          await withMockWorkerAndCsp({
            onWorkerExecute: (w, msg) => {
              const payload = makeScenePayloadWithAddedBox(msg.scene, 'PreCommitBox');
              w.onmessage?.({
                data: { kind: 'result', payload, selection: msg.selection, assets: [], commands: [], value: null },
              });
            },
          }, async () => {
            const rt = new CopilotRuntime({ sceneManager: host.sm, studio: host.studio, THREE, engine: host.engine, camera: host.engine.camera });
            const origBeginBatch = host.sm.beginBatch.bind(host.sm);
            let stoppedBeforeCommit = false;
            host.sm.beginBatch = (...args) => {
              const b = origBeginBatch(...args);
              if (!stoppedBeforeCommit) {
                stoppedBeforeCommit = true;
                queueMicrotask(() => rt.stop());
              }
              return b;
            };
            try {
              await assert.rejects(
                rt.execute('studio.addCube();'),
                (err) => err?.code === 'E_CANCELLED',
                'Stop right before sm.endBatch() must reject E_CANCELLED and roll back',
              );
              assert.equal(host.sm.undoStack.length, 0, 'Pre-commit stop must commit 0 transactions');
              assert.equal(host.sm._batchStack.length, 0);
              assert.equal(host.scene.getObjectByName('PreCommitBox'), undefined);
              recordMode('CONC-D-05c', 'runtime', { evidence: true });
            } finally {
              host.sm.beginBatch = origBeginBatch;
            }
          });
        } finally {
          host.cleanup();
        }
      },
    }),

    defineTrack430Probe({
      id: 'CONC-D-05d',
      phase: '4.3.1D',
      suite: 'track431d',
      category: 'scene_tx_ownership',
      classification: 'runtime',
      expectRed: false,
      async run() {
        // 0) Direct TxManager.begin() defense-in-depth against any open SceneManager._batchStack
        {
          const host = await createRealSceneHostWithAgent({ withCube: true, createAgent });
          try {
            host.sm.beginBatch('ExternalOpenBatch');
            assert.throws(
              () => host.agent._tx.begin('ShouldBlockOpenBatch'),
              (e) => e?.code === 'E_TX_CONFLICT',
              'TxManager.begin must reject while SceneManager._batchStack is open',
            );
            host.sm.endBatch();
          } finally {
            host.cleanup();
          }
        }

        // 1) Runtime -> Bridge (non-stopped conflict + Stop A unwind -> B rename & undoStack intact)
        {
          const host = await createRealSceneHostWithAgent({ withCube: true, createAgent });
          const cmd1Entered = createBarrier();
          const cmd1Release = createBarrier();
          const origPbr = host.studio.applyProceduralPBR;
          host.studio.applyProceduralPBR = async () => {
            cmd1Entered.resolve();
            await withBoundedTimeout(cmd1Release.promise, 1500);
            return { applied: true };
          };
          try {
            await withMockWorkerAndCsp({
              onWorkerExecute: (w, msg) => {
                const payload = makeScenePayloadWithAddedBox(msg.scene, 'AbortedRuntimeMesh');
                w.onmessage?.({
                  data: {
                    kind: 'result', payload, selection: msg.selection, assets: [],
                    commands: [{ method: 'studio.applyProceduralPBR', args: ['ExistingCube', { preset: 'wood' }] }],
                    value: null,
                  },
                });
              },
            }, async () => {
              const rtA = new CopilotRuntime({ sceneManager: host.sm, studio: host.studio, THREE, engine: host.engine, camera: host.engine.camera });
              const pA = rtA.execute('studio.addCube();');
              await withBoundedTimeout(cmd1Entered.promise, 1000);

              const defs = new Map([['scene.rename', { id: 'scene.rename', params: [] }]]);
              const exec = createAgentExecutor(host.agent, { defs });
              const conflictRes = await exec.execute({ tool: 'scene.rename', args: [host.cubeId, 'ShouldFailConflict'] });
              assert.equal(conflictRes.ok, false, 'Non-stopped Runtime -> Bridge must reject concurrent write');
              assert.equal(conflictRes.error?.code, 'E_TX_CONFLICT');
              assert.equal(host.cube.name, 'ExistingCube');

              rtA.stop();
              const pB = exec.execute({ tool: 'scene.rename', args: [host.cubeId, 'Renamed_By_B'] });
              await new Promise((r) => setTimeout(r, 15));
              cmd1Release.resolve();

              const [resA, resB] = await Promise.allSettled([pA, pB]);
              assert.equal(resA.status, 'rejected');
              assert.equal(resA.reason?.code, 'E_CANCELLED');
              assert.equal(resB.status, 'fulfilled');
              assert.equal(resB.value?.ok, true, `Runtime->Bridge B must succeed after A unwind, got ${JSON.stringify(resB.value)}`);
              assert.ok(resB.value?.committedTxId, 'Runtime->Bridge B must preserve committedTxId');
              assert.equal(host.cube.name, 'Renamed_By_B', 'A rollback must NOT undo B rename');
              assert.equal(host.scene.getObjectByName('AbortedRuntimeMesh'), undefined);
              assert.equal(host.sm._batchStack.length, 0);
              assert.equal(host.sm.undoStack.length, 1, 'undoStack must contain B rename command');
            });
          } finally {
            cmd1Release.resolve();
            host.studio.applyProceduralPBR = origPbr;
            host.cleanup();
          }
        }

        // 2) Runtime -> Runtime
        {
          const host = await createRealSceneHostWithAgent({ withCube: true, createAgent });
          const cmd1Entered = createBarrier();
          const cmd1Release = createBarrier();
          const origPbr = host.studio.applyProceduralPBR;
          host.studio.applyProceduralPBR = async () => {
            cmd1Entered.resolve();
            await withBoundedTimeout(cmd1Release.promise, 1500);
            return { applied: true };
          };
          let runIdx = 0;
          try {
            await withMockWorkerAndCsp({
              onWorkerExecute: (w, msg) => {
                runIdx += 1;
                const name = runIdx === 1 ? 'Mesh_From_A' : 'Mesh_From_B';
                const commands = runIdx === 1
                  ? [{ method: 'studio.applyProceduralPBR', args: ['ExistingCube', { preset: 'wood' }] }]
                  : [];
                w.onmessage?.({
                  data: { kind: 'result', payload: makeScenePayloadWithAddedBox(msg.scene, name), selection: msg.selection, assets: [], commands, value: null },
                });
              },
            }, async () => {
              const rtA = new CopilotRuntime({ sceneManager: host.sm, studio: host.studio, THREE, engine: host.engine, camera: host.engine.camera });
              const rtB = new CopilotRuntime({ sceneManager: host.sm, studio: host.studio, THREE, engine: host.engine, camera: host.engine.camera });
              const pA = rtA.execute('studio.addCube();');
              await withBoundedTimeout(cmd1Entered.promise, 1000);
              rtA.stop();
              const pB = rtB.execute('studio.addCube();');
              await new Promise((r) => setTimeout(r, 15));
              cmd1Release.resolve();

              const [resA, resB] = await Promise.allSettled([pA, pB]);
              assert.equal(resA.status, 'rejected');
              assert.equal(resA.reason?.code, 'E_CANCELLED');
              assert.equal(resB.status, 'fulfilled', `Runtime->Runtime B must succeed, got ${resB.reason?.message}`);
              assert.equal(host.scene.getObjectByName('Mesh_From_A'), undefined);
              assert.ok(host.scene.getObjectByName('Mesh_From_B'), 'Mesh_From_B must exist in scene');
              assert.equal(host.sm._batchStack.length, 0);
              assert.equal(host.sm.undoStack.length, 1);
            });
          } finally {
            cmd1Release.resolve();
            host.studio.applyProceduralPBR = origPbr;
            host.cleanup();
          }
        }

        // 3) Bridge -> Runtime & 4) Bridge -> Bridge
        for (const direction of ['bridge_to_runtime', 'bridge_to_bridge']) {
          const host = await createRealSceneHostWithAgent({ withCube: true, createAgent });
          const txEntered = createBarrier();
          const txRelease = createBarrier();
          const acA = new AbortController();
          try {
            const pA = host.agent._tx.run('SlowAgentWriteA', async () => {
              host.cube.name = 'Dirty_By_A';
              txEntered.resolve();
              await withBoundedTimeout(txRelease.promise, 1500);
            }, { signal: acA.signal });
            await withBoundedTimeout(txEntered.promise, 1000);
            acA.abort(Object.assign(new Error('Stopped A'), { code: 'E_CANCELLED' }));

            let pB;
            if (direction === 'bridge_to_runtime') {
              pB = withMockWorkerAndCsp({
                onWorkerExecute: (w, msg) => {
                  w.onmessage?.({
                    data: { kind: 'result', payload: makeScenePayloadWithAddedBox(msg.scene, 'AfterBridgeRuntimeMesh'), selection: msg.selection, assets: [], commands: [], value: null },
                  });
                },
              }, async () => {
                const rtB = new CopilotRuntime({ sceneManager: host.sm, studio: host.studio, THREE, engine: host.engine, camera: host.engine.camera });
                return rtB.execute('studio.addCube();');
              });
            } else {
              const defs = new Map([['scene.rename', { id: 'scene.rename', params: [] }]]);
              const exec = createAgentExecutor(host.agent, { defs });
              pB = exec.execute({ tool: 'scene.rename', args: [host.cubeId, 'Bridge_B_Name'] });
            }

            await new Promise((r) => setTimeout(r, 15));
            txRelease.resolve();
            const [resA, resB] = await Promise.allSettled([pA, pB]);
            assert.equal(resA.status, 'rejected', `${direction}: Aborted Bridge A must reject`);
            assert.equal(resB.status, 'fulfilled', `${direction}: B must succeed after Bridge A unwind, got ${resB.reason?.message}`);
            if (direction === 'bridge_to_runtime') {
              assert.ok(host.scene.getObjectByName('AfterBridgeRuntimeMesh'), 'Bridge->Runtime mesh must survive');
              assert.equal(host.cube.name, 'ExistingCube', 'Bridge A rollback must revert Dirty_By_A');
            } else {
              assert.equal(resB.value?.ok, true, `Bridge->Bridge B failed: ${JSON.stringify(resB.value)}`);
              assert.ok(resB.value?.committedTxId, 'Bridge->Bridge B must have committedTxId');
              assert.equal(host.cube.name, 'Bridge_B_Name');
            }
            assert.equal(host.sm._batchStack.length, 0);
            assert.equal(host.sm.undoStack.length, 1, `${direction}: undoStack must hold B command`);
          } finally {
            txRelease.resolve();
            host.cleanup();
          }
        }
        recordMode('CONC-D-05d', 'runtime', { evidence: true });
      },
    }),
  ];
}

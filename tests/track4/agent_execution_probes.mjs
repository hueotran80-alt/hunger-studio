import assert from 'node:assert/strict';
import http from 'node:http';
import * as THREE from 'three';
import {
  createAgentExecutor as defaultCreateAgentExecutor,
} from '../../js/ai/agent-tool-bridge.js';
import { createRegistryToolExecutor as defaultCreateRegistryToolExecutor } from '../../js/ai/registry-tool-executor.js';
import { terminateOcctWorker } from '../../js/core/cad-occt-client.js';
import {
  loadImageElement as defaultLoadImageElement,
} from '../../js/agent/agent-inspect.js';
import { createDomlessCopilot } from './fixtures_track430_sse.mjs';
import { withBrowserEnv, withMockLoopback } from './fixtures_track431a2_dom.mjs';
import { withDomStubs } from './test_helpers.mjs';
import { createHost, sendOpenAiSse } from './fixtures_agent_integrity.mjs';

const VALID_PNG_DATA_URL = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=';

export function createExecutionProbes(deps, { AICopilotClass, installAgentOrchestrator, uninstallToolCalling }) {
  const createAgentExecutor = deps.createAgentExecutor || defaultCreateAgentExecutor;
  const createRegistryToolExecutor = deps.createRegistryToolExecutor || defaultCreateRegistryToolExecutor;
  const loadImageElement = deps.loadImageElement || defaultLoadImageElement;

  return [
    {
      id: 'INT-02',
      title: 'F02: Per-tool cancellation revokes mutation rights on timeout so late OCCT/async handlers never commit',
      async run() {
        // (a) Production installAgentOrchestrator(timeoutMs=20) with delayed OCCT Worker mock posting LateBox after 80ms
        const host = await createHost(deps, { withCube: true });
        const prevWorker = globalThis.Worker;
        let latePosted = false;
        let lateWorkerInstance = null;
        globalThis.Worker = class DelayedOcctWorker {
          constructor() {
            this.onmessage = null;
            this.onerror = null;
            lateWorkerInstance = this;
          }
          postMessage(msg) {
            setTimeout(() => {
              latePosted = true;
              const positions = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]);
              const normals = new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]);
              const indices = new Uint32Array([0, 1, 2]);
              this.onmessage?.({
                data: {
                  id: msg.id,
                  ok: true,
                  positions,
                  normals,
                  indices,
                  triangleCount: 1,
                  bounds: { min: [0, 0, 0], max: [1, 1, 0] },
                  valid: true,
                  brep: 'MOCK_BREP',
                },
              });
            }, 80);
          }
          terminate() {}
        };
        try {
          await withBrowserEnv({}, async () => {
            const observedErrors = [];
            await withMockLoopback(async (req, res, state) => {
              const body = JSON.parse(req.rawBody);
              state.requests.push(body);
              if (state.requests.length === 1) {
                sendOpenAiSse(res, ['```json\n{"tool":"cad.primitive","args":[{"shape":"box","name":"LateBox","size":[1,1,1]}]}\n```']);
                return;
              }
              const lastMsg = body.messages?.[body.messages.length - 1]?.content || '';
              if (lastMsg.includes('TOOL_RESULT')) observedErrors.push(lastMsg);
              sendOpenAiSse(res, ['Lệnh tạo LateBox bị timeout.']);
            }, async () => {
              const copilot = createDomlessCopilot({ autoRunCode: true, CopilotClass: AICopilotClass });
              copilot.settings.provider = 'openai';
              copilot.serverCapabilities = { openai: true };
              await installAgentOrchestrator(copilot, {
                agent: host.agent,
                commandRegistry: host.commandRegistry,
                timeoutMs: 20,
                maxSteps: 4,
              });
              try {
                const out = await copilot.sendPrompt('Tạo hộp LateBox bằng CAD');
                assert.equal(out.ok, true);
                assert.ok(observedErrors.some((m) => m.includes('E_TIMEOUT')), `Tool observation must report E_TIMEOUT, got ${JSON.stringify(observedErrors)}`);
                assert.equal(out.turnTrace.canUndo, false, 'Timed-out turn must finish with canUndo=false');

                // Wait until after delayed worker message settles
                await new Promise((r) => setTimeout(r, 140));
                assert.equal(latePosted, true, 'Delayed worker response should have settled during observation window');
                assert.equal(host.scene.getObjectByName('LateBox'), undefined, 'LateBox must NEVER commit after E_TIMEOUT');
                assert.equal(host.sm.undoStack.length, 0, 'undoStack must remain empty after late worker settle');
              } finally {
                uninstallToolCalling(copilot);
                void lateWorkerInstance;
              }
            });
          });
        } finally {
          terminateOcctWorker('INT-02 test cleanup');
          if (prevWorker === undefined) delete globalThis.Worker;
          else globalThis.Worker = prevWorker;
        }

        // (b) Custom async tool ignoring signal completely + trying to mutate AFTER timeout
        //     Tested on BOTH RegistryToolExecutor AND legacy createAgentExecutor!
        const hostB = await createHost(deps, { withCube: true });
        let lateResolved = false;
        let lateMutateErrorCode = null;
        let midTxMutateErrorCode = null;
        hostB.commandRegistry.registerTool({
          id: 'test.slowWrite',
          public: true,
          readOnly: false,
          txMode: 'shallow',
          timeoutMs: 5000,
          handler: async (_args, execCtx) => {
            await new Promise((r) => setTimeout(r, 70));
            lateResolved = true;
            const res = await hostB.agent._invokeWithContext('scene.rename', [hostB.cubeId, 'LateRenamedReg'], execCtx);
            if (!res.ok) lateMutateErrorCode = res.error?.code || 'ERR';
            return res;
          },
        }, { replace: true });
        hostB.commandRegistry.registerTool({
          id: 'test.midTxSlowWrite',
          public: true,
          readOnly: false,
          txMode: 'shallow',
          timeoutMs: 5000,
          handler: async (_args, execCtx) => {
            try {
              return await hostB.agent._tx.run('MidTxSlow', async () => {
                hostB.cube.name = 'MidTxMutated';
                await new Promise((r) => setTimeout(r, 70));
                return { renamed: true };
              }, { signal: execCtx.signal, guard: execCtx.guard, ownerToken: execCtx.ownerToken });
            } catch (e) {
              midTxMutateErrorCode = e?.code || 'ERR';
              throw e;
            }
          },
        }, { replace: true });

        const regExec = createRegistryToolExecutor({
          commandRegistry: hostB.commandRegistry,
          agent: hostB.agent,
          defs: new Map([
            ['test.slowWrite', { id: 'test.slowWrite' }],
            ['test.midTxSlowWrite', { id: 'test.midTxSlowWrite' }],
          ]),
          timeoutMs: 20,
        });
        const slowRes = await regExec.execute({ tool: 'test.slowWrite', args: [] });
        assert.equal(slowRes.ok, false);
        assert.equal(slowRes.error?.code, 'E_TIMEOUT', `RegistryToolExecutor must return E_TIMEOUT, got ${JSON.stringify(slowRes)}`);
        await new Promise((r) => setTimeout(r, 110));
        assert.equal(lateResolved, true);
        assert.equal(lateMutateErrorCode, 'E_TIMEOUT', `Late handler mutation must be blocked with E_TIMEOUT, got ${lateMutateErrorCode}`);
        assert.equal(hostB.cube.name, 'ExistingCube', 'Late RegistryToolExecutor handler must NOT mutate scene');
        assert.equal(hostB.sm.undoStack.length, 0);

        const midRes = await regExec.execute({ tool: 'test.midTxSlowWrite', args: [] });
        assert.equal(midRes.ok, false);
        assert.equal(midRes.error?.code, 'E_TIMEOUT');
        // Rolled back immediately on timeout before late resume!
        assert.equal(hostB.cube.name, 'ExistingCube', 'Mid-transaction mutation must roll back immediately on timeout');
        await new Promise((r) => setTimeout(r, 110));
        assert.equal(midTxMutateErrorCode, 'E_TIMEOUT', `Mid-tx resume must see E_TIMEOUT, got ${midTxMutateErrorCode}`);
        assert.equal(hostB.cube.name, 'ExistingCube');
        assert.equal(hostB.sm.undoStack.length, 0);

        // Legacy createAgentExecutor must also revoke mutation rights on timeout
        const hostLegacy = await createHost(deps, { withCube: true });
        let legacyLateSettled = false;
        const fakeAgent = {
          _tx: hostLegacy.agent._tx,
          async _invokeWithContext(_toolId, _args, execCtx) {
            await new Promise((r) => setTimeout(r, 70));
            legacyLateSettled = true;
            return hostLegacy.agent._invokeWithContext('scene.rename', [hostLegacy.cubeId, 'LegacyLate'], execCtx);
          },
          scene: { rename: async () => ({ ok: true }) },
        };
        const legacyExec = createAgentExecutor(fakeAgent, {
          defs: new Map([['scene.rename', { id: 'scene.rename' }]]),
          timeoutMs: 20,
        });
        const legRes = await legacyExec.execute({ tool: 'scene.rename', args: [hostLegacy.cubeId, 'LegacyLate'] });
        assert.equal(legRes.ok, false);
        assert.equal(legRes.error?.code, 'E_TIMEOUT', `Legacy createAgentExecutor must return E_TIMEOUT, got ${JSON.stringify(legRes)}`);
        await new Promise((r) => setTimeout(r, 110));
        assert.equal(legacyLateSettled, true);
        assert.equal(hostLegacy.cube.name, 'ExistingCube', 'Legacy createAgentExecutor late handler must NOT mutate scene');
        assert.equal(hostLegacy.sm.undoStack.length, 0);

        // (c) Hop 1 commits object.create; Hop 2 times out via delayed mock -> Hop 1 stays committed, Hop 2 reports E_TIMEOUT
        const hostC = await createHost(deps, { withCube: true });
        const slowExecDefs = new Map([
          ['object.create', { id: 'object.create' }],
          ['test.slowNoop', { id: 'test.slowNoop' }],
        ]);
        hostC.commandRegistry.registerTool({
          id: 'test.slowNoop',
          public: true,
          readOnly: false,
          txMode: 'shallow',
          timeoutMs: 5000,
          handler: async (_args, execCtx) => {
            await new Promise((r) => setTimeout(r, 80));
            return hostC.agent._invokeWithContext('scene.rename', [hostC.cubeId, 'ShouldNotHappen'], execCtx);
          },
        }, { replace: true });
        const regExecC = createRegistryToolExecutor({
          commandRegistry: hostC.commandRegistry,
          agent: hostC.agent,
          defs: slowExecDefs,
          timeoutMs: 25,
        });
        const c1 = await regExecC.execute({ tool: 'object.create', args: [{ type: 'cube', name: 'CommittedFirst' }] });
        assert.equal(c1.ok, true);
        assert.ok(c1.committedTxId);
        const c2 = await regExecC.execute({ tool: 'test.slowNoop', args: [] });
        assert.equal(c2.ok, false);
        assert.equal(c2.error?.code, 'E_TIMEOUT');
        await new Promise((r) => setTimeout(r, 110));
        assert.ok(hostC.scene.getObjectByName('CommittedFirst'), 'Prior committed object must stay intact');
        assert.equal(hostC.cube.name, 'ExistingCube', 'Timed-out second tool must not mutate scene');
        assert.equal(hostC.sm.undoStack.length, 1);

        // Parent AbortController abort must map to E_ABORTED (not E_TIMEOUT)
        const ac = new AbortController();
        const abortP = regExecC.execute({ tool: 'test.slowNoop', args: [] }, { signal: ac.signal });
        setTimeout(() => ac.abort(), 5);
        const abRes = await abortP;
        assert.equal(abRes.ok, false);
        assert.equal(abRes.error?.code, 'E_ABORTED', `Parent abort must map to E_ABORTED, got ${JSON.stringify(abRes)}`);
      },
    },
    {
      id: 'INT-03',
      title: 'F03: compare_ref loads image before snapshotting/mutating camera, controls, materials, or helpers',
      async run() {
        const host = await createHost(deps, { withCube: true });
        const helper = new THREE.Mesh(new THREE.BoxGeometry(0.2, 0.2, 0.2), new THREE.MeshBasicMaterial());
        helper.name = 'Floor_Grid';
        helper.visible = true;
        host.scene.add(helper);

        const origCam = host.camera.position.clone();
        const origMat = host.cube.material;
        const userNewMat = new THREE.MeshStandardMaterial({ color: 0xff00aa });

        const prevImage = globalThis.Image;
        let pendingImg = null;
        globalThis.Image = class SlowImage {
          constructor() {
            this.onload = null;
            this.onerror = null;
            this._src = '';
            this.removedSrc = false;
            pendingImg = this;
          }
          set src(v) { this._src = v; }
          get src() { return this._src; }
          removeAttribute(n) { if (n === 'src') { this._src = ''; this.removedSrc = true; } }
        };
        try {
          const ac = new AbortController();
          let res;
          await withDomStubs(async () => {
            const origCreateEl = globalThis.document.createElement;
            globalThis.document.createElement = (tag) => {
              const el = origCreateEl(tag);
              if (tag === 'canvas') {
                el.width = 512;
                el.height = 512;
                el.getContext = () => ({
                  fillStyle: '', font: '', textBaseline: '',
                  fillRect() {}, clearRect() {}, drawImage() {}, fillText() {},
                  getImageData: () => ({ data: new Uint8ClampedArray(4) }),
                  putImageData() {},
                });
                el.toDataURL = () => VALID_PNG_DATA_URL;
              }
              return el;
            };
            const p = host.agent._invokeWithContext(
              'observe.inspectSheet',
              [{ preset: 'compare_ref', agentId: host.cubeId, refImage: VALID_PNG_DATA_URL }],
              { toolId: 'observe.inspectSheet', signal: ac.signal },
            );
            await new Promise((r) => setTimeout(r, 10));
            assert.ok(pendingImg, 'Image load must have started');
            // User changes camera, target, helper visibility & mesh material while image is still loading
            host.camera.position.set(21, 22, 23);
            host.controls.target.set(1, 2, 3);
            helper.visible = false;
            host.cube.material = userNewMat;
            ac.abort();
            res = await p;
          });
          assert.equal(res.ok, false);
          assert.equal(res.error?.code, 'E_CANCELLED');
          assert.equal(pendingImg.removedSrc, true, 'Aborted compare_ref must clear img src');
          assert.deepEqual(
            host.camera.position.toArray(),
            [21, 22, 23],
            `Aborting compare_ref must NOT overwrite user camera [21,22,23] (got ${JSON.stringify(host.camera.position.toArray())}, orig=${JSON.stringify(origCam.toArray())})`,
          );
          assert.deepEqual(host.controls.target.toArray(), [1, 2, 3], 'Aborting compare_ref must preserve user controls.target');
          assert.equal(helper.visible, false, 'Aborting compare_ref must preserve user helper visibility change');
          assert.equal(host.cube.material, userNewMat, 'Aborting compare_ref must preserve user material swap');
          assert.notEqual(host.cube.material, origMat);
        } finally {
          userNewMat.dispose();
          if (prevImage === undefined) delete globalThis.Image;
          else globalThis.Image = prevImage;
        }
      },
    },
    {
      id: 'INT-04',
      title: 'F04: No ambient _scopedOwnerToken leak across await while preserving explicit, nested-with-ctx, and session isolation',
      async run() {
        const host = await createHost(deps, { withCube: true });
        let handlerEnteredResolve;
        let handlerReleaseResolve;
        const handlerEntered = new Promise((r) => { handlerEnteredResolve = r; });
        const handlerRelease = new Promise((r) => { handlerReleaseResolve = r; });

        const ownerA = Symbol('ownerA');
        const txA = host.agent._tx.begin('NonExplicitA', { explicit: false, ownerToken: ownerA });

        host.commandRegistry.registerTool({
          id: 'test.sameOwnerAwait',
          public: true,
          readOnly: false,
          txMode: 'shallow',
          handler: async (_args, execCtx) => {
            // Same-owner nested call passing execCtx explicitly MUST succeed inside txA
            const nestedOk = await host.agent._invokeWithContext('scene.rename', [host.cubeId, 'InsideOwnerA'], execCtx);
            assert.equal(nestedOk.ok, true, `Explicit same-owner nested call must succeed: ${JSON.stringify(nestedOk)}`);
            handlerEnteredResolve();
            await handlerRelease;
            return { ok: true, data: { step: 'done' } };
          },
        }, { replace: true });

        const handlerP = host.commandRegistry.invokeTool('test.sameOwnerAwait', [], {
          enforcePolicy: true,
          caller: 'copilot_agent',
          ownerToken: ownerA,
        });
        await handlerEntered;

        // Independent ambient call WITHOUT ownerToken/sessionToken MUST fail closed E_TX_CONFLICT!
        const leakedRes = await host.agent.scene.rename(host.cubeId, 'OutsideLeaked');
        assert.equal(leakedRes.ok, false, `Independent ambient call during awaited non-explicit tx MUST fail closed, got ${JSON.stringify(leakedRes)}`);
        assert.equal(leakedRes.error?.code, 'E_TX_CONFLICT', `Expected E_TX_CONFLICT, got ${JSON.stringify(leakedRes)}`);
        assert.equal(host.cube.name, 'InsideOwnerA', 'Leaked call must NOT mutate scene');

        handlerReleaseResolve();
        await handlerP;
        // Rolling back A reverts InsideOwnerA cleanly and leaves undoStack empty
        host.agent._tx.rollback(txA.txId);
        assert.equal(host.cube.name, 'ExistingCube');
        assert.equal(host.sm.undoStack.length, 0);

        // Explicit local transaction + single Undo/Redo still works
        const beg = await host.agent.tx.begin('ExplicitOK');
        assert.equal(beg.ok, true);
        assert.equal((await host.agent.scene.rename(host.cubeId, 'InExplicit')).ok, true);
        assert.equal((await host.agent.tx.commit(beg.data)).ok, true);
        assert.equal(host.cube.name, 'InExplicit');
        assert.equal(host.sm.undoStack.length, 1);
        host.sm.undo();
        assert.equal(host.cube.name, 'ExistingCube');
        host.sm.redo();
        assert.equal(host.cube.name, 'InExplicit');
      },
    },
    {
      id: 'INT-05',
      title: 'F05: Image URL policy rejects cross-origin/non-image URLs before creating Image and allows data:image/* + same-origin',
      async run() {
        const prevImage = globalThis.Image;
        const prevLocation = globalThis.location;
        const prevFetch = globalThis.fetch;
        const requests = [];
        globalThis.fetch = async (url, opts) => {
          requests.push(url);
          assert.equal(opts.redirect, 'error');
          assert.equal(opts.mode, 'same-origin');
          return new Response(new Uint8Array([0]), { headers: { 'Content-Type': 'image/png' } });
        };
        let createdCount = 0;
        const requestedUrls = [];
        globalThis.Image = class SpyImage {
          constructor() {
            createdCount += 1;
            this.onload = null;
            this.onerror = null;
            this._src = '';
          }
          set src(v) {
            requestedUrls.push(v);
            this._src = v;
            queueMicrotask(() => this.onload?.());
          }
          get src() { return this._src; }
        };
        globalThis.location = new URL('http://127.0.0.1:8080/index.html');
        try {
          const deniedUrls = [
            'https://evil.example/ref.png',
            'http://127.0.0.1:9999/cross.png',
            '//evil.example/proto-rel.png',
            '/\\evil.example/backslash.png',
            'data:text/html,<script>alert(1)</script>',
            'javascript:alert(1)',
            'file:///etc/passwd',
          ];
          for (const url of deniedUrls) {
            const before = createdCount;
            await assert.rejects(
              () => loadImageElement(url),
              (err) => err?.code === 'E_PERMISSION',
              `Denied URL "${url}" must reject with E_PERMISSION`,
            );
            assert.equal(createdCount, before, `Denied URL "${url}" must construct 0 Image elements`);
          }
          assert.equal(requestedUrls.length, 0, `Denied URLs must issue 0 requests, got ${JSON.stringify(requestedUrls)}`);

          // Valid URLs pass
          const allowedUrls = [
            VALID_PNG_DATA_URL,
            '/assets/ref.png',
            'http://127.0.0.1:8080/assets/same-origin.png',
          ];
          for (const url of allowedUrls) {
            const img = await loadImageElement(url);
            assert.ok(img, `Allowed URL "${url}" must load`);
          }
          assert.equal(requestedUrls.length, 3);
          assert.equal(requests.length, 2);
        } finally {
          if (prevImage === undefined) delete globalThis.Image;
          else globalThis.Image = prevImage;
          globalThis.fetch = prevFetch;
          if (prevLocation === undefined) delete globalThis.location;
          else globalThis.location = prevLocation;
        }
      },
    },
  ];
}

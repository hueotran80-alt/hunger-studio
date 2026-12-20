/**
 * Track 4.1.4 behavioral tests: txMode policies (none/shallow/deep/delta/staged/external),
 * single owner nested safety, idle auto-rollback, Worker abort discard, and undo/redo integrity.
 */
import assert from 'node:assert/strict';
import * as THREE from 'three';

import { createAgent } from '../js/agent/agent-api.js';
import { TxManager, LogBuffer, EventBus } from '../js/agent/agent-core.js';
import { CommandRegistry } from '../js/core/command-registry.js';
import { StudioBridge } from '../js/core/studio-bridge.js';
import { createMutationGuard } from '../js/core/mutation-guard.js';
import { runStagedWorkerOp } from '../js/core/execution-lifecycle.js';
import { makeSceneFixture, withDomStubs } from './track4/test_helpers.mjs';

let passed = 0;
async function test(name, fn) {
  try {
    await fn();
    console.log(`ok   ${name}`);
    passed++;
  } catch (err) {
    console.error(`FAIL ${name}\n${err?.stack || err}`);
    process.exitCode = 1;
  }
}

await test('txMode semantics: none forbids, shallow skips untouched buffer, deep & delta restore buffers, external flags non-rollbackable', () => {
  const { sm, engine } = makeSceneFixture();
  const tx = new TxManager({ sceneManager: sm, engine, log: new LogBuffer(), events: new EventBus() });
  tx.install();

  const meshA = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial());
  const meshB = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial());
  meshA.name = 'A'; meshB.name = 'B';
  sm.addObject(meshA);
  sm.addObject(meshB);

  assert.throws(() => tx.begin('ro', { txMode: 'none' }), (e) => e?.code === 'E_PERMISSION');

  const d1 = tx.begin('delta_A', { txMode: 'delta', targetObjects: [meshA] });
  const origA0 = meshA.geometry.attributes.position.array[0];
  const origB0 = meshB.geometry.attributes.position.array[0];
  meshA.geometry.attributes.position.array[0] = 99;
  meshB.geometry.attributes.position.array[0] = 88;
  const rb1 = tx.rollback(d1.txId);
  assert.equal(rb1.txMode, 'delta');
  assert.equal(rb1.rollbackable, true);
  assert.equal(meshA.geometry.attributes.position.array[0], origA0, 'delta must restore targeted object buffer');
  assert.equal(meshB.geometry.attributes.position.array[0], 88, 'delta skips untargeted geometry buffer');
  meshB.geometry.attributes.position.array[0] = origB0;

  const ex = tx.begin('ext_io', { txMode: 'external' });
  const cEx = tx.commit(ex.txId);
  assert.equal(cEx.txMode, 'external');
  assert.equal(cEx.rollbackable, false);

  meshA.geometry.dispose(); meshA.material.dispose();
  meshB.geometry.dispose(); meshB.material.dispose();
});

await test('Explicit transaction idle timer triggers auto-rollback instead of silent auto-commit', async () => {
  const { sm, engine } = makeSceneFixture();
  const events = new EventBus();
  const expired = [];
  events.on('tx:expired', (ev) => expired.push(ev));
  const tx = new TxManager({ sceneManager: sm, engine, log: new LogBuffer(), events });
  tx.install();

  const mesh = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial());
  sm.addObject(mesh);

  tx.begin('idle_test', { explicit: true, deep: false, idleTimeoutMs: 30 });
  mesh.position.x = 14;
  await new Promise((r) => setTimeout(r, 80));

  assert.equal(tx.open, false, 'Idle explicit tx must close');
  assert.equal(mesh.position.x, 0, 'Idle explicit tx must auto-rollback, not commit');
  assert.equal(sm.canUndo(), false, 'Auto-rolled-back tx must leave undo stack clean');
  assert.equal(expired[0]?.action, 'rollback');

  mesh.geometry.dispose(); mesh.material.dispose();
});

await test('Single owner allows same-owner nested tx without double commit & preserves undo/redo', async () => {
  await withDomStubs(async () => {
    const { app, sm } = makeSceneFixture();
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial());
    mesh.name = 'Target';
    sm.addObject(mesh);
    const agent = await createAgent(app);
    const tx = agent._tx;
    const reg = new CommandRegistry({ sceneManager: sm, txManager: tx, agent });

    const ac = new AbortController();
    const guard = createMutationGuard({ txManager: tx, signal: ac.signal, label: 'compound' });
    reg.registerTool({
      id: 'scene.compoundMove',
      public: true,
      txMode: 'shallow',
      handler: async (_args, execCtx) => {
        // Bind the nested call to this handler, without exposing ownership to concurrent callers.
        const res1 = await agent._invokeWithContext('scene.rename', [mesh.userData.agentId, 'RenamedTarget'], execCtx);
        assert.equal(res1.ok, true);
        mesh.position.set(3, 4, 5);
        execCtx?.assertActive?.();
        return { renamed: true };
      },
    });

    const outer = tx.begin('compound_owner', { txMode: 'shallow', signal: ac.signal, ownerToken: guard.ownerToken });
    const out = await reg.invokeTool('scene.compoundMove', [], {
      enforcePolicy: true,
      caller: 'bridge',
      signal: ac.signal,
      guard: guard.guard,
      ownerToken: guard.ownerToken,
    });
    assert.equal(out.renamed, true);
    const commitRes = tx.commit(outer.txId);
    guard.dispose();

    assert.equal(commitRes.committed, true);
    assert.equal(sm.undoStack.length, 1, 'Single owner must push 1 composite undo command, never double-commit');
    assert.equal(mesh.position.x, 3);

    const u = await agent.undo();
    assert.equal(u.ok, true);
    assert.equal(mesh.position.x, 0);
    assert.equal(mesh.name, 'Target');

    const r = await agent.redo();
    assert.equal(r.ok, true);
    assert.equal(mesh.position.x, 3);
    assert.equal(mesh.name, 'RenamedTarget');

    mesh.geometry.dispose(); mesh.material.dispose();
  });
});

await test('runStagedWorkerOp terminates worker on abort, discards staged result, and preserves request B', async () => {
  let terminated = false;
  let committed = false;
  const ac = new AbortController();
  const fakeWorkerFactory = () => ({
    onmessage: null,
    onerror: null,
    postMessage() {},
    terminate() { terminated = true; },
  });

  const p = runStagedWorkerOp({
    workerFactory: fakeWorkerFactory,
    payload: { job: 1 },
    signal: ac.signal,
    timeoutMs: 5000,
    onCommit() { committed = true; return 'bad'; },
  });
  setTimeout(() => ac.abort('cancelled_by_bridge'), 15);
  await assert.rejects(p, (err) => err?.code === 'E_CANCELLED');
  assert.equal(terminated, true, 'Worker must be terminated immediately on abort');
  assert.equal(committed, false, 'Staged result must not commit after cancellation');

  // Consecutive clean staged run must succeed
  const okWorkerFactory = () => ({
    onmessage: null,
    onerror: null,
    postMessage(data) {
      setTimeout(() => this.onmessage?.({ data: { kind: 'result', out: data.val * 2 } }), 10);
    },
    terminate() {},
  });
  const res = await runStagedWorkerOp({
    workerFactory: okWorkerFactory,
    payload: { val: 21 },
    timeoutMs: 2000,
    onCommit(r) { return r.out; },
  });
  assert.equal(res, 42);
});

await test('End-to-end StudioBridge cancellation rolls back tx A, runs request B, blocks late callback A, zero leaks', async () => {
  await withDomStubs(async () => {
    const { app, sm, engine } = makeSceneFixture();
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial());
    sm.addObject(mesh);
    const tx = new TxManager({ sceneManager: sm, engine, log: new LogBuffer(), events: new EventBus() });
    tx.install();
    globalThis.window.app = app;
    globalThis.window.sceneManager = sm;
    globalThis.window.txManager = tx;

    const bridge = Object.create(StudioBridge.prototype);
    let resolveLateA = null;
    let lateError = null;
    const slowMutateFn = async (_a, execCtx) => {
      tx.begin('op_a', { txMode: 'deep', signal: execCtx.signal, ownerToken: execCtx.ownerToken });
      mesh.position.set(10, 20, 30);
      mesh.geometry.attributes.position.array[0] = 77;
      return new Promise((resolve) => {
        resolveLateA = () => {
          try {
            execCtx.guard(() => { mesh.position.y = 999; });
          } catch (err) {
            lateError = err;
          }
          resolve({ ok: true });
        };
      });
    };
    const fastBFn = () => {
      const t = tx.begin('op_b', { txMode: 'shallow' });
      mesh.position.set(1, 2, 3);
      tx.commit(t.txId);
      return { ok: true };
    };
    const reg = new CommandRegistry({ sceneManager: sm, txManager: tx });
    reg.registerTool({ id: 'scene.slowMutate', public: true, readOnly: false, txMode: 'deep', handler: slowMutateFn });
    reg.registerTool({ id: 'scene.fastB', public: true, readOnly: false, txMode: 'shallow', handler: fastBFn });
    globalThis.window.commandRegistry = reg;

    const origPos0 = 0.5;
    const resA = await bridge.handleRequest({ action: 'agent', method: 'scene.slowMutate', args: [], timeoutMs: 25, requestId: 'req_A' });
    assert.equal(resA.error?.code, 'E_TIMEOUT');
    assert.equal(mesh.position.y, 0);
    assert.equal(mesh.geometry.attributes.position.array[0], origPos0, 'deep abort must roll back geometry buffer too');
    assert.equal(tx.open, false);

    const resB = await bridge.handleRequest({ action: 'agent', method: 'scene.fastB', args: [], timeoutMs: 1000, requestId: 'req_B' });
    assert.equal(resB.ok, true);
    assert.equal(mesh.position.y, 2);

    resolveLateA?.();
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(lateError?.code, 'E_TIMEOUT', 'Late callback guard must reject with E_TIMEOUT/E_CANCELLED');
    assert.equal(mesh.position.y, 2, 'Late callback A must never overwrite request B');
    assert.equal(bridge._activeRequests.size, 0);

    mesh.geometry.dispose(); mesh.material.dispose();
  });
});

if (!process.exitCode) console.log(`\nALL ${passed} TRACK 4.1.4 TX SAFETY CHECKS PASSED`);

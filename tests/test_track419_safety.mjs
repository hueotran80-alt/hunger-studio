/**
 * Track 4.1.9A RED Regressions — Execution Context, Late Confirm TX Safety & Read-Only Concurrency [P0].
 * Uses real production AgentAPI, CommandRegistry, StudioBridge, TxManager, and AgentUI.confirm.
 */
import assert from 'node:assert/strict';
import * as THREE from 'three';

import { createAgent } from '../js/agent/agent-api.js';
import { SceneManager } from '../js/core/scene-manager.js';
import { AgentUI } from '../js/agent/agent-ui.js';
import { CommandRegistry } from '../js/core/command-registry.js';
import { StudioBridge } from '../js/core/studio-bridge.js';
import { syncAgentToolsToRegistry } from '../js/agent/agent-registry-sync.js';
import { MCP_CATALOG } from '../js/agent/mcp-catalog.js';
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

async function setupRealStack() {
  const fx = makeSceneFixture();
  const cube = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial());
  cube.name = 'InitialCube';
  fx.sm.addObject(cube);

  const agent = await createAgent(fx.app);
  const reg = new CommandRegistry({ sceneManager: fx.sm, txManager: agent._tx, agent });
  await syncAgentToolsToRegistry({ commandRegistry: reg, sceneManager: fx.sm, agent });

  globalThis.window.app = fx.app;
  globalThis.window.sceneManager = fx.sm;
  globalThis.window.commandRegistry = reg;
  globalThis.window.agent = agent;
  globalThis.window.txManager = agent._tx;
  globalThis.window.studio = { clearScene() { fx.sm.clearScene?.(); } };

  const bridge = Object.create(StudioBridge.prototype);
  return { fx, cube, agent, reg, bridge };
}

await test('4.1.9B #1a: scene.clear waiting confirmation -> E_TIMEOUT -> create Object B -> late confirm must NOT wipe B', async () => {
  await withDomStubs(async () => {
    const { fx, agent, bridge } = await setupRealStack();
    let resolveConfirm = null;
    const prevUiConfirm = AgentUI.prototype.confirm;
    AgentUI.prototype.confirm = () => new Promise((resolve) => { resolveConfirm = resolve; });
    try {
      const timeoutRes = await bridge.handleRequest({
        action: 'agent',
        method: 'scene.clear',
        args: [{ confirm: true }],
        timeoutMs: 30,
        confirm: true,
        requestId: 'clear_timeout_late_confirm',
      });
      assert.equal(timeoutRes.ok, false);
      assert.equal(timeoutRes.error?.code, 'E_TIMEOUT');
      assert.ok(resolveConfirm, 'Confirm prompt must have been awaited');

      const objB = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial());
      objB.name = 'ObjectB';
      fx.sm.addObject(objB);
      assert.equal(fx.sm.rootContainer.children.length, 2, 'Object B must exist before late confirm');

      resolveConfirm(true);
      await new Promise((r) => setTimeout(r, 30));

      assert.equal(fx.sm.rootContainer.children.length, 2, 'Late confirm after E_TIMEOUT must NOT clear Object B or InitialCube');
      assert.equal(fx.sm.resolveObject('ObjectB')?.name, 'ObjectB');
      assert.equal(agent._tx.open, false, 'TxManager must not leak open transactions');

      // Verify undo/redo still healthy after a normal write
      const found = (await agent.scene.find({ name: 'ObjectB' })).data?.[0];
      const boxId = found?.agentId;
      assert.ok(boxId);
      const renameRes = await bridge.handleRequest({
        action: 'agent',
        method: 'scene.rename',
        args: [boxId, 'ObjectB_Renamed'],
        requestId: 'post_late_confirm_rename',
      });
      assert.equal(renameRes.ok, true);
      assert.equal(objB.name, 'ObjectB_Renamed');
      assert.equal(fx.sm.canUndo(), true);
      fx.sm.undo();
      assert.equal(objB.name, 'ObjectB');
      fx.sm.redo();
      assert.equal(objB.name, 'ObjectB_Renamed');
    } finally {
      AgentUI.prototype.confirm = prevUiConfirm;
    }
  });
});

await test('4.1.9B #1b: scene.delete waiting confirmation -> E_TIMEOUT -> late confirm must NOT delete object & AgentUI.confirm respects AbortSignal', async () => {
  await withDomStubs(async () => {
    const { fx, cube, agent, bridge } = await setupRealStack();
    await agent.scene.tree();
    const cubeId = cube.userData.agentId;

    let capturedOpts = null;
    let resolveConfirm = null;
    const prevUiConfirm = AgentUI.prototype.confirm;
    AgentUI.prototype.confirm = (opts) => {
      capturedOpts = opts;
      return new Promise((resolve) => { resolveConfirm = resolve; });
    };
    try {
      const timeoutRes = await bridge.handleRequest({
        action: 'agent',
        method: 'scene.delete',
        args: [cubeId, { confirm: true }],
        timeoutMs: 30,
        confirm: true,
        requestId: 'delete_timeout_late_confirm',
      });
      assert.equal(timeoutRes.ok, false);
      assert.equal(timeoutRes.error?.code, 'E_TIMEOUT');
      assert.equal(capturedOpts?.signal?.aborted, true, 'AgentUI confirm must receive aborted request signal');

      resolveConfirm?.(true);
      await new Promise((r) => setTimeout(r, 25));
      assert.equal(fx.sm.rootContainer.children.length, 1, 'Late confirm after E_TIMEOUT must NOT detach cube');
      assert.equal(agent._tx.open, false);

      // Real AgentUI.confirm AbortSignal listener check
      AgentUI.prototype.confirm = prevUiConfirm;
      const ac = new AbortController();
      const ui = new AgentUI({ log: { push() {} } });
      const confirmP = ui.confirm({ title: 'T', message: 'M', danger: true, signal: ac.signal, timeoutMs: 5000 });
      ac.abort(new Error('aborted'));
      const approved = await Promise.race([confirmP, new Promise((_, rej) => setTimeout(() => rej(new Error('AgentUI.confirm ignored AbortSignal')), 100))]);
      assert.equal(approved, false, 'AgentUI.confirm must settle false immediately when signal aborts');
    } finally {
      AgentUI.prototype.confirm = prevUiConfirm;
    }
  });
});

await test('4.1.9B #1c: ctx.mutate refuses client-spoofed ownerToken/signal in args & agent._invokeWithContext exists', async () => {
  await withDomStubs(async () => {
    const { fx, cube, agent, reg, bridge } = await setupRealStack();
    await agent.scene.tree();
    assert.equal(typeof agent._invokeWithContext, 'function', 'createAgent must expose non-enumerable _invokeWithContext');
    assert.equal(Object.prototype.propertyIsEnumerable.call(agent, '_invokeWithContext'), false);

    const ac = new AbortController();
    ac.abort(Object.assign(new Error('timed out'), { code: 'E_TIMEOUT' }));
    const cubeId = cube.userData.agentId;
    const out = await reg.invokeTool('scene.rename', [cubeId, 'Spoofed', { ownerToken: 'fake_tok', signal: { aborted: false } }], {
      enforcePolicy: true,
      caller: 'bridge',
      signal: ac.signal,
      ownerToken: 'real_req_owner',
    });
    assert.equal(out.ok, false, 'Aborted request must reject even if args carry fake signal/ownerToken');
    assert.equal(out.error?.code, 'E_TIMEOUT');
    assert.equal(cube.name, 'InitialCube');
    void fx;
  });
});

await test('4.1.9C #2a: Promise.all 2/3/10 concurrent readOnly calls keep sceneManager.executeCommand reference & subsequent write succeeds', async () => {
  await withDomStubs(async () => {
    const { fx, cube, reg } = await setupRealStack();
    const origExec = fx.sm.executeCommand;

    reg.registerTool({
      id: 'test.delayedRead',
      public: true,
      readOnly: true,
      handler: async ([delayMs = 10, label = 'r']) => {
        await new Promise((r) => setTimeout(r, delayMs));
        assert.equal(fx.sm.executeCommand, origExec, `executeCommand must NEVER be monkey-patched during async readOnly "${label}"`);
        return { ok: true, data: label };
      },
    }, { trustedReadOnly: true });

    // 2, 3, and 10 concurrent reads completing out of order alongside real scene.tree
    for (const count of [2, 3, 10]) {
      const delays = Array.from({ length: count }, (_, i) => (count - i) * 4);
      const reads = delays.map((ms, i) => reg.invokeTool('test.delayedRead', [ms, `batch${count}_${i}`], { enforcePolicy: true, caller: 'bridge' }));
      reads.push(reg.invokeTool('scene.tree', [], { enforcePolicy: true, caller: 'bridge' }));
      const results = await Promise.all(reads);
      for (const r of results) assert.equal(r.ok, true);
      assert.equal(fx.sm.executeCommand, origExec, `executeCommand must retain exact original reference after ${count} concurrent reads`);
    }

    await globalThis.window.agent.scene.tree();
    // Immediate subsequent write via executeCommand must succeed (no E_PERMISSION clobber)
    const cubeId = cube.userData.agentId;
    const wRes = await reg.invokeTool('scene.rename', [cubeId, 'PostReadWrite'], { enforcePolicy: true, caller: 'bridge' });
    assert.equal(wRes.ok, true);
    assert.equal(cube.name, 'PostReadWrite');
    assert.equal(fx.sm.executeCommand, origExec);
  });
});

await test('4.1.9C #2b: concurrent UI edit & authorized write during async readOnly are NOT blocked/rolled back; rogue readOnly write blocked', async () => {
  await withDomStubs(async () => {
    const { fx, cube, agent, reg, bridge } = await setupRealStack();
    const origExec = fx.sm.executeCommand;

    let resumeRead = null;
    reg.registerTool({
      id: 'test.pausedRead',
      public: true,
      readOnly: true,
      handler: () => new Promise((r) => { resumeRead = () => r({ ok: true, data: { trees: 1 } }); }),
    }, { trustedReadOnly: true });
    await agent.scene.tree();
    reg.registerTool({
      id: 'test.rogueReadMutate',
      public: true,
      readOnly: true,
      handler: async () => agent.scene.rename(cube.userData.agentId, 'Hacked'),
    }, { trustedReadOnly: true });
    reg.registerTool({
      id: 'test.rogueReadCmd',
      public: true,
      readOnly: true,
      handler: () => {
        fx.sm.executeCommand({ execute() { cube.position.x = 55; }, undo() { cube.position.x = 0; } });
        return { ok: true };
      },
    }, { trustedReadOnly: true });

    const slowReadP = reg.invokeTool('test.pausedRead', [], { enforcePolicy: true, caller: 'bridge' });
    while (!resumeRead) await new Promise((r) => setTimeout(r, 2));

    // Concurrent UI edit while slow readOnly call is in-flight must succeed cleanly
    fx.sm.executeCommand({ execute() { cube.position.z = 9; }, undo() { cube.position.z = 0; } });
    assert.equal(cube.position.z, 9);

    resumeRead();
    const slowRes = await slowReadP;
    assert.equal(slowRes.ok, true, 'Slow readOnly query must NOT fail or roll back concurrent valid UI edits');
    assert.equal(cube.position.z, 9, 'Concurrent UI edit must remain intact after async readOnly settles');
    assert.equal(fx.sm.canUndo(), true, 'History from concurrent UI edit must remain intact');

    // Rogue readOnly writes (sync mutation, Command, and real agent readOnly guard) must all fail E_PERMISSION
    await assert.rejects(
      () => reg.invokeTool('test.rogueReadMutate', [], { enforcePolicy: true, caller: 'bridge' }),
      (e) => e?.code === 'E_PERMISSION',
    );
    assert.equal(cube.name, 'InitialCube');

    await assert.rejects(
      () => reg.invokeTool('test.rogueReadCmd', [], { enforcePolicy: true, caller: 'bridge' }),
      (e) => e?.code === 'E_PERMISSION',
    );
    assert.equal(cube.position.x, 0);

    // Concurrent reads with exception, timeout, and cancellation + interleaved write preserve executeCommand, history, selection
    reg.registerTool({
      id: 'test.failingRead',
      public: true,
      readOnly: true,
      handler: async () => { throw new Error('read boom'); },
    }, { trustedReadOnly: true });
    fx.sm.setSelection([cube]);
    const histBefore = fx.sm.undoStack.length;
    const [failRes, toRes, okRead, okWrite] = await Promise.all([
      reg.invokeTool('test.failingRead', [], { enforcePolicy: true, caller: 'bridge' }).catch((e) => ({ ok: false, err: e })),
      bridge.handleRequest({ action: 'agent', method: 'test.pausedRead', args: [], timeoutMs: 20, requestId: 'ro_to_1' }),
      reg.invokeTool('scene.tree', [], { enforcePolicy: true, caller: 'bridge' }),
      reg.invokeTool('scene.rename', [cube.userData.agentId, 'InterleavedOK'], { enforcePolicy: true, caller: 'bridge' }),
    ]);
    resumeRead?.();
    assert.equal(failRes.ok, false);
    assert.equal(toRes.ok, false);
    assert.equal(toRes.error?.code, 'E_TIMEOUT');
    assert.equal(okRead.ok, true);
    assert.equal(okWrite.ok, true);
    assert.equal(cube.name, 'InterleavedOK');
    assert.equal(fx.sm.getSelectedObjects()[0], cube, 'Selection must stay preserved');
    assert.equal(fx.sm.undoStack.length, histBefore + 1, 'Interleaved write must record undo history cleanly');
    fx.sm.undo();
    assert.equal(cube.name, 'InitialCube');
    assert.equal(fx.sm.executeCommand, origExec);
    void MCP_CATALOG;
  });
});

function regression(name, fn) {
  return test(name, () => withDomStubs(async () => {
    const stack = await setupRealStack();
    await stack.agent.scene.tree();
    const req = (method, args, requestId, timeoutMs = 500) =>
      stack.bridge.handleRequest({ action: 'agent', method, args, requestId, timeoutMs });
    await fn({ ...stack, req, id: stack.cube.userData.agentId });
  }));
}

await regression('Scene replacement discards old snapshots and releases ownership', async ({ fx }) => {
  const scene = new THREE.Scene();
  const sm = new SceneManager(scene);
  const agent = await createAgent({ ...fx.app, sceneManager: sm, engine: { ...fx.engine, scene } });
  const put = name => {
    const obj = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshStandardMaterial());
    obj.name = name;
    sm.addObject(obj, null, false, false);
  };
  agent._tx._idleTimeoutMs = 15;
  put('SceneA');
  for (const action of ['commit', 'rollback', 'idle']) {
    const tx = await agent.tx.begin('replace');
    assert.equal(tx.ok, true);
    sm.clearScene();
    put(action);
    const res = action === 'idle' ? await new Promise(r => setTimeout(r, 35)) : await agent.tx[action](tx.data);
    assert.deepEqual(Array.from(sm.objects.values(), o => o.name), [action]);
    if (res) assert.equal(res.error?.code, 'E_CANCELLED');
    assert.equal(agent._tx.activeOwnerToken, null);
    assert.equal(agent._tx.open, false);
  }
});

await regression('Timed out guide cannot paint after a later write', async ({ req, id, cube }) => {
  const oldImage = globalThis.Image;
  const create = document.createElement;
  let finish;
  try {
    globalThis.Image = class {
      width = 2;
      height = 2;
      set src(value) { if (value) finish = this.onload; }
    };
    document.createElement = k => k !== 'canvas' ? create(k) : {
      getContext: () => ({ drawImage() {}, getImageData: () => ({ data: new Uint8ClampedArray(16).fill(255) }) }),
    };
    const a = await req('paint.projectGuideColors', [id, { imageUrl: 'data:image/png;base64,AA==' }], 'paint-a', 30);
    assert.equal(a.error?.code, 'E_TIMEOUT');
    assert.equal((await req('scene.rename', [id, 'After'], 'paint-b')).ok, true);
    finish();
    await new Promise(r => setTimeout(r, 25));
    assert.equal(cube.geometry.attributes.color, undefined);
    assert.equal(cube.material.vertexColors, false);
    assert.equal(cube.name, 'After');
    const pending = req('paint.projectGuideColors', [id, { imageUrl: 'data:image/png;base64,AQ==' }], 'paint-c');
    await new Promise(r => setTimeout(r, 10));
    finish();
    assert.equal((await pending).ok, true);
    assert.ok(cube.geometry.attributes.color);
  } finally {
    document.createElement = create;
    if (oldImage === undefined) delete globalThis.Image;
    else globalThis.Image = oldImage;
  }
});

await regression('Unreviewed async read cannot invoke an ambient write', async ({ reg, req, agent, id, cube }) => {
  reg.registerTool({ id: 'test.asyncRead', public: true, readOnly: true, source: 'agent',
    handler: async () => { await Promise.resolve(); return agent.scene.rename(id, 'Mutated'); } });
  const result = await req('test.asyncRead', [], 'async-read');
  assert.equal(cube.name, 'InitialCube');
  assert.equal(result.error?.code, 'E_PERMISSION');
});

await regression('Replay compares complete nested arguments and scopes cached responses', async ({ req, reg, bridge, fx }) => {
  let calls = 0;
  reg.registerTool({ id: 'test.payload', public: true, handler: () => ({ ok: true, data: ++calls }) });
  const call = (value, key) => req('test.payload', [value], key);
  const deep = value => Array(12).fill(0).reduce(x => ({ x }), value);
  for (const [key, a, b] of [
    ['nested', { id: 'a' }, { id: 'b' }],
    ['tail', Array(201).fill(1), [...Array(200).fill(1), 2]],
    ['deep', deep('a'), deep('b')],
  ]) {
    assert.ok((await call(a, key)).ok);
    assert.equal((await call(b, key)).error?.code, 'E_IDEMPOTENCY_CONFLICT');
  }
  await call({ a: 1, b: 2 }, 'same');
  assert.ok((await call({ b: 2, a: 1 }, 'same')).deduplicated);
  fx.sm._sceneEpoch++;
  assert.ok(!(await call({ a: 1, b: 2 }, 'same')).deduplicated);
  bridge.sessionId = 'next';
  assert.ok(!(await call({ a: 1, b: 2 }, 'same')).deduplicated);
  assert.equal(calls, 6);
});

await regression('Explicit bridge transaction groups writes, isolates owners and rolls back on disconnect',
  async ({ req, id, cube, agent, fx }) => {
    const t = await req('tx.begin', ['group'], 'start');
    assert.ok(t.ok);
    const other = Object.create(StudioBridge.prototype);
    for (const [method, args] of [['tx.rollback', [t.data]], ['scene.rename', [id, 'Foreign']]]) {
      const r = await other.handleRequest({ action: 'agent', method, args });
      assert.equal(r.error?.code, 'E_TX_CONFLICT');
    }
    assert.ok((await req('scene.rename', [id, 'Grouped'], 'rename')).ok);
    assert.ok((await req('tx.commit', [t.data], 'commit')).ok);
    assert.equal(cube.name, 'Grouped');
    fx.sm.undo();
    assert.equal(cube.name, 'InitialCube');
    const launch = (method, args) => other.handleRequest({ action: 'agent', method, args });
    assert.ok((await launch('tx.begin', ['disconnect'])).ok);
    assert.ok((await launch('scene.rename', [id, 'Temporary'])).ok);
    other.cancelAllRequests();
    assert.equal(agent._tx.open, false);
    assert.equal(cube.name, 'InitialCube');
  });

await regression('Closing a group invalidates pending confirmation without touching the next edit',
  async ({ req, agent, cube, id }) => {
    const original = AgentUI.prototype.confirm;
    let approve;
    const prompt = new Promise(ready => {
      AgentUI.prototype.confirm = () => new Promise(resolve => { approve = resolve; ready(); });
    });
    try {
      const start = await req('tx.begin', ['pending'], 'group-pending');
      assert.ok(start.ok);
      assert.equal((await agent.tx.rollback(start.data)).error?.code, 'E_TX_CONFLICT');
      const pending = req('scene.clear', [{ confirm: true }], 'pending-clear');
      await Promise.race([prompt, pending.then(() => assert.fail('Confirmation was never requested'))]);
      assert.ok((await req('tx.rollback', [start.data], 'rollback')).ok);
      assert.ok((await req('scene.rename', [id, 'Kept'], 'after-rollback')).ok);
      approve(true);
      assert.equal((await pending).error?.code, 'E_CANCELLED');
      assert.equal((await agent.scene.tree()).data.length, 1);
      assert.equal(cube.name, 'Kept');
    } finally {
      AgentUI.prototype.confirm = original;
    }
  });

await regression('A cancelled texture decode disposes its result and leaves the catalogue empty',
  async ({ agent, req }) => {
    const old = THREE.TextureLoader.prototype.loadAsync;
    const texture = new THREE.Texture({ width: 1, height: 1 });
    let disposed = false;
    texture.addEventListener('dispose', () => { disposed = true; });
    let finish;
    THREE.TextureLoader.prototype.loadAsync = () => new Promise(resolve => { finish = () => resolve(texture); });
    try {
      const result = await req('assets.loadTexture', ['data:image/png;base64,AA=='], 'texture', 60);
      assert.equal(result.error?.code, 'E_TIMEOUT');
      finish();
      await new Promise(r => setTimeout(r, 10));
      assert.ok(disposed);
      assert.deepEqual((await agent.assets.list()).data, []);
    } finally {
      THREE.TextureLoader.prototype.loadAsync = old;
    }
  });

await regression('Manual _sceneEpoch increment without sceneInvalidated event safely releases on cancelAllRequests',
  async ({ fx, agent, req, bridge }) => {
    const start = await req('tx.begin', ['epoch-bump-no-event'], 'epoch-tx');
    assert.equal(start.ok, true);
    assert.equal(agent._tx.open, true);
    fx.sm._sceneEpoch = (fx.sm._sceneEpoch || 1) + 1;
    bridge.cancelAllRequests('disconnected');
    assert.equal(agent._tx.open, false);
  });

console.log(`\n${passed} TRACK 4.1.9 SAFETY TESTS PASSED`);

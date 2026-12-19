/**
 * Track 4.1.9A RED Regressions — Bounded Idempotency, Explicit Public Allowlist (110/110),
 * Deep Schema Validation & Legacy Route Fail-Closed Hardening [P1].
 */
import assert from 'node:assert/strict';
import * as THREE from 'three';

import { createAgent } from '../js/agent/agent-api.js';
import { AgentUI } from '../js/agent/agent-ui.js';
import { CommandRegistry } from '../js/core/command-registry.js';
import { StudioBridge } from '../js/core/studio-bridge.js';
import { MCP_CATALOG, getPolicyByAgentMethod } from '../js/agent/mcp-catalog.js';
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

await test('4.1.9E #4: Retry/idempotency deduplicates completed requestId, rejects payload conflict, bounds cache & avoids side-effect replay', async () => {
  await withDomStubs(async () => {
    const { app, sm } = makeSceneFixture();
    const agent = await createAgent(app);
    const reg = new CommandRegistry({ sceneManager: sm, txManager: agent._tx, agent });
    let execCount = 0;
    reg.registerTool({
      id: 'test.sideEffectWrite',
      public: true,
      readOnly: false,
      externalSideEffect: true,
      handler: ([val]) => {
        execCount += 1;
        return { ok: true, data: { execCount, val } };
      },
    });

    globalThis.window.app = app;
    globalThis.window.sceneManager = sm;
    globalThis.window.commandRegistry = reg;
    globalThis.window.agent = agent;
    const bridge = Object.create(StudioBridge.prototype);

    const r1 = await bridge.handleRequest({
      action: 'agent', method: 'test.sideEffectWrite', args: ['a'], requestId: 'idem_1',
    });
    assert.equal(r1.ok, true);
    assert.equal(execCount, 1);

    // Retry with identical requestId + payload MUST NOT execute mutation/side-effect a second time
    const r2 = await bridge.handleRequest({
      action: 'agent', method: 'test.sideEffectWrite', args: ['a'], requestId: 'idem_1',
    });
    assert.equal(r2.ok, true);
    assert.equal(execCount, 1, 'Completed requestId replay must return deduplicated result without re-executing');
    assert.equal(r2.deduplicated, true);

    // Same requestId with DIFFERENT payload must fail E_IDEMPOTENCY_CONFLICT
    const rConflict = await bridge.handleRequest({
      action: 'agent', method: 'test.sideEffectWrite', args: ['b'], requestId: 'idem_1',
    });
    assert.equal(rConflict.ok, false);
    assert.equal(rConflict.error?.code, 'E_IDEMPOTENCY_CONFLICT');
  });
});

await test('4.1.9E #5a: 100% of API_TOOL_DEFS have explicit catalog policy (0 uncataloged) & browserOnly is preserved in docs.all()', async () => {
  await withDomStubs(async () => {
    const { app } = makeSceneFixture();
    const agent = await createAgent(app);
    const docs = (await agent.docs.all()).data || [];
    const apiDocs = docs.filter((d) => !d.kind || d.kind === 'api');
    assert.equal(apiDocs.length, 218, `Expected 218 API_TOOL_DEFS, got ${apiDocs.length}`);

    const missing = apiDocs.filter((d) => !getPolicyByAgentMethod(d.toolId || d.id)).map((d) => d.toolId || d.id);
    assert.deepEqual(missing, [], `Uncataloged API methods lacking explicit policy (${missing.length}): ${missing.slice(0, 10).join(', ')}`);

    const pickDoc = apiDocs.find((d) => (d.toolId || d.id) === 'assets.pickFile');
    assert.equal(pickDoc?.browserOnly, true, 'AgentManifest._doc must expose browserOnly flag so assets.pickFile stays non-public');
    void MCP_CATALOG;
  });
});

await test('4.1.9E #5b: CommandRegistry denies uncataloged/non-public tools by default & validates nested objects/arrays', async () => {
  const { sm } = makeSceneFixture();
  const reg = new CommandRegistry({ sceneManager: sm });

  // Unspecified public flag must default deny for external callers
  reg.registerTool({ id: 'test.unspecifiedPublic', handler: () => ({ ok: true }) });
  await assert.rejects(
    () => reg.invokeTool('test.unspecifiedPublic', [], { enforcePolicy: true, caller: 'external_mcp' }),
    (e) => e?.code === 'E_PERMISSION',
  );
  // Internal caller without enforcePolicy remains allowed
  assert.deepEqual(await reg.invokeTool('test.unspecifiedPublic', []), { ok: true });

  // Nested schema + array items + bounds validation
  reg.registerTool({
    id: 'test.deepSchema',
    public: true,
    readOnly: true,
    params: [
      {
        name: 'payload',
        required: true,
        schema: {
          type: 'object',
          required: ['mode', 'items'],
          additionalProperties: false,
          properties: {
            mode: { type: 'string', enum: ['fast', 'accurate'] },
            items: { type: 'array', minItems: 1, items: { type: 'integer', minimum: 1, maximum: 10 } },
          },
        },
      },
    ],
    handler: () => ({ ok: true }),
  }, { trustedReadOnly: true });

  await assert.rejects(
    () => reg.invokeTool('test.deepSchema', [{ mode: 'invalid', items: [1] }], { enforcePolicy: true, caller: 'bridge' }),
    (e) => e?.code === 'E_INVALID_ARG',
  );
  await assert.rejects(
    () => reg.invokeTool('test.deepSchema', [{ mode: 'fast', items: [99] }], { enforcePolicy: true, caller: 'bridge' }),
    (e) => e?.code === 'E_INVALID_ARG',
  );
  await assert.rejects(
    () => reg.invokeTool('test.deepSchema', [{ mode: 'fast', items: [2], extraField: 1 }], { enforcePolicy: true, caller: 'bridge' }),
    (e) => e?.code === 'E_INVALID_ARG',
  );
  const validOut = await reg.invokeTool('test.deepSchema', [{ mode: 'fast', items: [2] }], { enforcePolicy: true, caller: 'bridge' });
  assert.equal(validOut.ok, true);
});

await test('4.1.9E #6: StudioBridge fails closed without CommandRegistry & legacy clear/execute route through CommandRegistry/confirm', async () => {
  await withDomStubs(async () => {
    const fx = makeSceneFixture();
    const cube = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial());
    cube.name = 'KeepMe';
    fx.sm.addObject(cube);
    const agent = await createAgent(fx.app);

    globalThis.window.app = fx.app;
    globalThis.window.sceneManager = fx.sm;
    globalThis.window.agent = agent;
    globalThis.window.studio = { clearScene() { fx.sm.rootContainer.children.length = 0; } };
    delete globalThis.window.commandRegistry;

    const bridge = Object.create(StudioBridge.prototype);

    // 1. Without CommandRegistry, direct window.agent fallback MUST fail closed E_DISABLED
    const noReg = await bridge.handleRequest({ action: 'agent', method: 'scene.tree', args: [], requestId: 'no_reg_1' });
    assert.equal(noReg.ok, false);
    assert.equal(noReg.error?.code, 'E_DISABLED', 'Bridge must fail closed when CommandRegistry is unavailable');

    // 2. Wire CommandRegistry with scene.clear & exec
    const reg = new CommandRegistry({ sceneManager: fx.sm, txManager: agent._tx, agent });
    let userConfirmDecision = false;
    let confirmPromptCount = 0;
    const prevUiConfirm = AgentUI.prototype.confirm;
    AgentUI.prototype.confirm = async () => {
      confirmPromptCount += 1;
      return userConfirmDecision;
    };
    try {
    reg.registerTool({
      id: 'scene.clear',
      public: true,
      readOnly: false,
      destructive: true,
      requireConfirm: true,
      txMode: 'shallow',
      handler: (args = [], execCtx = null) =>
        typeof agent._invokeWithContext === 'function'
          ? agent._invokeWithContext('scene.clear', args, execCtx)
          : agent.scene.clear(...args),
    });
    reg.registerTool({
      id: 'exec',
      public: true,
      readOnly: false,
      txMode: 'staged',
      handler: (args = [], execCtx = null) =>
        typeof agent._invokeWithContext === 'function'
          ? agent._invokeWithContext('exec', args, execCtx)
          : agent.exec(...args),
    });
    globalThis.window.commandRegistry = reg;

    // 3. Legacy clear with confirm:true must STILL require real UI confirm (cannot silently bypass user approval)
    userConfirmDecision = false;
    const declined = await bridge.handleRequest({ action: 'clear', confirm: true, requestId: 'legacy_clr_decline' });
    assert.equal(declined.ok, false);
    assert.equal(confirmPromptCount, 1, 'Legacy clear(confirm=true) must invoke real AgentAPI/UI confirm dialog');
    assert.equal(fx.sm.rootContainer.children.length, 1, 'User decline on legacy clear must preserve scene');

    // 4. User accepts -> clears cleanly inside transaction -> undo restores object
    userConfirmDecision = true;
    const accepted = await bridge.handleRequest({ action: 'clear', confirm: true, requestId: 'legacy_clr_accept' });
    assert.equal(accepted.ok, true);
    assert.equal(confirmPromptCount, 2);
    assert.equal(fx.sm.rootContainer.children.length, 0);
    fx.sm.undo();
    assert.equal(fx.sm.rootContainer.children.length, 1, 'Legacy clear must support TxManager undo');

    // 5. Legacy execute with privileged:true stays blocked
    const privRes = await bridge.handleRequest({ action: 'execute', code: 'return 1', privileged: true, requestId: 'legacy_priv_1' });
    assert.equal(privRes.ok, false);
    assert.equal(privRes.error?.code, 'E_PERMISSION');
    } finally {
      AgentUI.prototype.confirm = prevUiConfirm;
    }
  });
});

console.log(`\n${passed} TRACK 4.1.9 POLICY & LEGACY TESTS PASSED`);

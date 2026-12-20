/**
 * Track 4 — Causal Mutation Gate for Agent Execution Integrity (F01 & F02 only).
 * Verifies exact causal FAIL (rejecting survivors, 0-hit, TypeError/ReferenceError/SyntaxError).
 */
import assert from 'node:assert/strict';
import { createAgentIntegrityProbes } from './test_agent_execution_integrity.mjs';
import { disposeMutationLoader, withMutatedEsmCase } from './track4/esm_mutation_loader.mjs';
import { withBoundedTimeout } from './track4/track430_harness.mjs';

const MUTATABLE_SUFFIXES = Object.freeze([
  '/js/ai/agent-observation.js',
  '/js/ai/agent-orchestrator.js',
  '/js/ai/registry-tool-executor.js',
  '/js/ai/agent-tool-bridge.js',
  '/js/ai/ai-copilot.js',
]);

async function loadMutatedDeps(importMut) {
  const [obsMod, orchMod, regExecMod, bridgeMod, copilotMod] = await Promise.all([
    importMut('js/ai/agent-observation.js'),
    importMut('js/ai/agent-orchestrator.js'),
    importMut('js/ai/registry-tool-executor.js'),
    importMut('js/ai/agent-tool-bridge.js'),
    importMut('js/ai/ai-copilot.js'),
  ]);
  return {
    buildAgentTurnTrace: obsMod.buildAgentTurnTrace,
    installAgentOrchestrator: orchMod.installAgentOrchestrator,
    undoAgentTurnTrace: orchMod.undoAgentTurnTrace,
    createRegistryToolExecutor: regExecMod.createRegistryToolExecutor,
    uninstallToolCalling: bridgeMod.uninstallToolCalling,
    createAgentExecutor: bridgeMod.createAgentExecutor,
    AICopilot: copilotMod.AICopilot,
  };
}

function esm(id, targetFile, targetProbe, reason, anchor, replace) {
  return Object.freeze({ id, targetFile, targetProbe, reason, anchor, replace });
}

const MUTATIONS = [
  // F01: Agent Undo Ownership (4 causal mutations)
  esm(
    'M-INT-01',
    'js/ai/agent-observation.js',
    'INT-01',
    /turnTrace\.canUndo must be false when committedTxIds is empty|buildAgentTurnTrace must NOT set canUndo=true/,
    /const canUndo = Boolean\(!execPolicy\?\.readOnly && committedTxIds\.length > 0\);/,
    (hit) => `const canUndo = Boolean(!execPolicy?.readOnly && (((${hit}), committedTxIds.length > 0) || (Number.isInteger(undoDepthBefore) && Number.isInteger(undoDepthAfter) && undoDepthAfter > undoDepthBefore)));`,
  ),
  esm(
    'M-INT-02',
    'js/ai/agent-orchestrator.js',
    'INT-01',
    /Expected E_NOTHING_TO_UNDO for empty committedTxIds/,
    /const expected = extractExpectedTxIds\(trace\);\n\s*if \(!expected\.ok\) \{\n\s*return \{ ok: false, code: expected\.code, error: expected\.error, undoneSteps: 0 \};\n\s*\}\n\s*const stepsToUndo = expected\.txIds\.length;/,
    (hit) => `const expected = extractExpectedTxIds(trace); const stepsToUndo = expected.ok ? ((${hit}), expected.txIds.length) : ((${hit}), Number.isInteger(trace?.undoSteps) && trace.undoSteps > 0 ? trace.undoSteps : 0); if (stepsToUndo <= 0) return { ok: false, code: expected.code, error: expected.error, undoneSteps: 0 };`,
  ),
  esm(
    'M-INT-03',
    'js/ai/agent-orchestrator.js',
    'INT-01',
    /AgentTwo|Mid-turn manual edit between tx_1 and tx_2 must fail closed/,
    /if \(!cmd \|\| cmd\.isAgentCommand !== true \|\| String\(cmd\.txId \|\| ''\)\.trim\(\) !== expectedTxIds\[i\]\) \{/,
    (hit) => `if (((${hit}), false)) {`,
  ),
  esm(
    'M-INT-04',
    'js/ai/agent-orchestrator.js',
    'INT-01',
    /Per-step ownership re-check must abort step 2 after mid-undo drift|SlipInManual added mid-undo must NEVER be deleted/,
    /if \(!liveStack \|\| !liveTop \|\| liveTop\.isAgentCommand !== true \|\| String\(liveTop\.txId \|\| ''\)\.trim\(\) !== expectedTxId\n\s*\|\| \(Number\.isInteger\(trace\.undoDepthAfter\) && liveStack\.length !== trace\.undoDepthAfter - i\)\) \{/,
    (hit) => `if (((${hit}), false)) {`,
  ),

  // F02: Timeout Late-Commit Cancellation (2 causal mutations: Registry + Legacy executor)
  esm(
    'M-INT-05',
    'js/ai/registry-tool-executor.js',
    'INT-02',
    /LateBox must NEVER commit after E_TIMEOUT|Late handler mutation must be blocked with E_TIMEOUT/,
    /signal: toolExecCtx\.signal,\n\s*guard: mutationGuard\.guard,/,
    (hit) => `signal: ((${hit}), signal), guard: null,`,
  ),
  esm(
    'M-INT-06',
    'js/ai/agent-tool-bridge.js',
    'INT-02',
    /Legacy createAgentExecutor late handler must NOT mutate scene/,
    /signal: toolExecCtx\.signal,\n\s*guard: mutationGuard\.guard,\n\s*timeoutMs: effectiveTimeoutMs,/,
    (hit) => `signal: ((${hit}), signal), guard: null, timeoutMs: effectiveTimeoutMs,`,
  ),
];

async function runSingleProbe(targetId, deps = {}) {
  const probe = createAgentIntegrityProbes(deps).find((p) => p.id === targetId);
  assert.ok(probe, `Missing probe ${targetId}`);
  try {
    await withBoundedTimeout(probe.run(), 25000, `${targetId} timed out`);
    return { status: 'PASS', detail: 'OK' };
  } catch (err) {
    const isAssert = err instanceof assert.AssertionError || err?.code === 'ERR_ASSERTION';
    return { status: isAssert ? 'FAIL' : 'ERROR', detail: err?.message || String(err) };
  }
}

try {
  for (const probeId of [...new Set(MUTATIONS.map((m) => m.targetProbe))]) {
    const clean = await runSingleProbe(probeId);
    assert.equal(clean.status, 'PASS', `Clean baseline ${probeId} failed: ${clean.detail}`);
  }

  let killed = 0;
  for (const spec of MUTATIONS) {
    let hits = 0;
    const result = await withMutatedEsmCase(
      spec,
      async ({ deps, getActivationCount }) => {
        const r = await runSingleProbe(spec.targetProbe, deps);
        hits = getActivationCount();
        return r;
      },
      { mutatableSuffixes: MUTATABLE_SUFFIXES, loadDeps: loadMutatedDeps },
    );
    assert.ok(hits >= 1, `${spec.id}: mutant had 0 execution hits`);
    assert.equal(result.status, 'FAIL', `${spec.id}: expected causal FAIL, got ${result.status} (${result.detail})`);
    assert.ok(!/TypeError|ReferenceError|SyntaxError/.test(result.detail), `${spec.id}: crash is not valid kill: ${result.detail}`);
    assert.match(result.detail, spec.reason, `${spec.id}: FAIL reason mismatch: ${result.detail}`);
    killed += 1;
    console.log(`${spec.id}  ${spec.targetProbe}  hits=${hits} PASS -> FAIL | ${result.detail.slice(0, 110)}`);
  }

  assert.equal(killed, MUTATIONS.length, `Expected ${MUTATIONS.length}/${MUTATIONS.length} killed, got ${killed}`);
  console.log(`\nok   Agent execution integrity mutation gate (${killed}/${MUTATIONS.length} killed)`);
} finally {
  disposeMutationLoader();
}

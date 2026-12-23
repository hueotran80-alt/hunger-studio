/**
 * Track 4.10B — Behavioral Causal Mutation Gate (11 targeted non-equivalent mutants).
 * Verifies clean baseline PASS, activation hits >= 1, exact causal failure reason,
 * and never counts crashes or timeouts as killed.
 */
import assert from 'node:assert/strict';
import { createTrack410bProbes } from './track4/probes_track410b_core.mjs';
import { disposeMutationLoader, withMutatedEsmCase } from './track4/esm_mutation_loader.mjs';
import { withBoundedTimeout } from './track4/track430_harness.mjs';

const MUTATABLE_SUFFIXES = Object.freeze([
  '/js/agent/agent-core.js',
  '/js/agent/agent-api.js',
  '/js/ai/scene-quality-scorecard.js',
  '/js/ai/scene-correction-evaluator.js',
  '/js/ai/scene-self-correction.js',
  '/js/ai/registry-tool-executor.js',
  '/js/ai/agent-orchestrator.js',
  '/js/ai/copilot-runtime.js',
  '/js/ai/ai-copilot.js',
]);

async function loadMods(importMut) {
  const [sc, ev, selfCorr, exec, orch, rt, cp, agentApi] = await Promise.all([
    importMut('js/ai/scene-quality-scorecard.js'),
    importMut('js/ai/scene-correction-evaluator.js'),
    importMut('js/ai/scene-self-correction.js'),
    importMut('js/ai/registry-tool-executor.js'),
    importMut('js/ai/agent-orchestrator.js'),
    importMut('js/ai/copilot-runtime.js'),
    importMut('js/ai/ai-copilot.js'),
    importMut('js/agent/agent-api.js'),
  ]);
  return {
    computeSceneQualityScorecardSync: sc.computeSceneQualityScorecardSync,
    captureTargetIntegritySnapshot: ev.captureTargetIntegritySnapshot,
    extractFullCorrectionTargets: ev.extractFullCorrectionTargets,
    evaluateCorrectionDelta: ev.evaluateCorrectionDelta,
    isIntentionalFloatingPrompt: ev.isIntentionalFloatingPrompt,
    validateSelfCorrectionProposal: selfCorr.validateSelfCorrectionProposal,
    runBoundedSelfCorrection: selfCorr.runBoundedSelfCorrection,
    createRegistryToolExecutor: exec.createRegistryToolExecutor,
    undoAgentTurnTrace: orch.undoAgentTurnTrace,
    CopilotRuntime: rt.CopilotRuntime,
    AICopilot: cp.AICopilot,
    createAgent: agentApi.createAgent,
  };
}

const esm = (id, targetFile, targetProbe, reason, anchor, replace) =>
  Object.freeze({ id, targetFile, targetProbe, reason, anchor, replace });

const MUTATIONS = [
  esm('M-410B-01', 'js/ai/scene-self-correction.js', 'SCB-01',
    /Must reject disallowed proposal \[scale\]|Must reject disallowed proposal/,
    /if \(keys\.length !== 1 \|\| keys\[0\] !== 'position'\) \{/,
    (hit) => `if ((${hit}, false) && (keys.length !== 1 || keys[0] !== 'position')) {`),

  esm('M-410B-02', 'js/agent/agent-core.js', 'SCB-02',
    /ManualCube Undo entry must NOT be swallowed|ManualCube/,
    /if \(this\.current\.positionEdits\) \{/,
    (hit) => `if ((${hit}, false) && this.current.positionEdits) {`),

  esm('M-410B-03', 'js/agent/agent-core.js', 'SCB-02',
    /Per-axis revert must preserve user X=7/,
    /if \(source\[axis\] !== destination\[axis\] && object\.position\.getComponent\(axis\) === source\[axis\]\) \{/,
    (hit) => `if ((${hit}, true)) {`),

  esm('M-410B-04', 'js/ai/copilot-runtime.js', 'SCB-03',
    /DSL selfCorrectionMode must reject \[exportModel\]|exportModel stub must NEVER be called/,
    /if \(response\.commands\?\.length\) \{/,
    (hit) => `if ((${hit}, false) && response.commands?.length) {`),

  esm('M-410B-05', 'js/ai/copilot-runtime.js', 'SCB-03',
    /DSL selfCorrectionMode must reject \[assetRequest\]|stageAsset\/placePrefab must NEVER be called/,
    /if \(selfCorrectionMode\) \{\n\s*worker\.terminate\(\);/,
    (hit) => `if ((${hit}, false) && selfCorrectionMode) { worker.terminate();`),

  esm('M-410B-06', 'js/ai/registry-tool-executor.js', 'SCB-04',
    /Legitimate Symbol txContext must execute object\.transform inside explicit outerTx/,
    /\.\.\.\(txContext\?\.sessionToken \? \{ sessionToken: txContext\.sessionToken \} : \{\}\),/,
    (hit) => `...((${hit}, false) && txContext?.sessionToken ? { sessionToken: txContext.sessionToken } : {}),`),

  esm('M-410B-07', 'js/ai/agent-orchestrator.js', 'SCB-05',
    /Undo on full 50\/50 stack must SUCCEED/,
    /const identityCheck = verifyUndoStackMatchesTrace\(sm, trace, stepsToUndo\);/,
    (hit) => `if (Number.isInteger(currentDepth) && Number.isInteger(trace.undoDepthBefore) && currentDepth <= trace.undoDepthBefore) { (${hit}); return { ok: false, code: 'E_NOTHING_TO_UNDO', error: 'depth check bug', undoneSteps: 0 }; }\n  const identityCheck = verifyUndoStackMatchesTrace(sm, trace, stepsToUndo);`),

  esm('M-410B-08', 'js/ai/scene-correction-evaluator.js', 'SCB-06',
    /Hiding object with visible=false MUST be rejected/,
    /if \(b\.effectiveVisible && !a\.effectiveVisible\) \{/,
    (hit) => `if ((${hit}, false) && b.effectiveVisible && !a.effectiveVisible) {`),

  esm('M-410B-09', 'js/ai/scene-correction-evaluator.js', 'SCB-06',
    /Scale collapse 0\.16 MUST be rejected/,
    /if \(vecChanged\(b\.scale, a\.scale, SCALE_EPS\)\) \{\n\s*violations\.push\(`scale_mutated:\$\{key\}`\);\n\s*\}\n\s*if \(b\.minDim > 1e-4 && a\.minDim < b\.minDim \* 0\.99\) \{/,
    (hit) => `if ((${hit}, false)) { violations.push('x'); } if (false) {`),

  esm('M-410B-11', 'js/ai/scene-correction-evaluator.js', 'SCB-04',
    /Only the current target may be proposed/,
    /if \(scopedTargetKeys instanceof Set\) \{/,
    (hit) => `if ((${hit}, false) && scopedTargetKeys instanceof Set) {`),

  esm('M-410B-10', 'js/ai/ai-copilot.js', 'SCB-07',
    /Geometry-only clearConversationOnly MUST immediately abort in-flight self-correction signal/,
    /this\.conversationContext\.turns = \[\];\n\s*this\._cancelActiveSelfCorrection\(\);/,
    (hit) => `this.conversationContext.turns = [];\n    (${hit});`),
];

async function runSingleProbe(targetId, mods) {
  const probe = createTrack410bProbes(mods).find((p) => p.id === targetId);
  assert.ok(probe, `Missing probe ${targetId}`);
  try {
    await withBoundedTimeout(probe.run(), 20_000, `${targetId} timed out`);
    return { status: 'PASS', detail: 'OK' };
  } catch (err) {
    const isAssert = err instanceof assert.AssertionError || err?.code === 'ERR_ASSERTION';
    return { status: isAssert ? 'FAIL' : 'ERROR', detail: err?.message || String(err) };
  }
}

try {
  console.log(`\n=== Track 4.10B Behavioral Causal Mutation Gate (${MUTATIONS.length} mutants) ===`);
  const baselineMods = await loadMods((rel) => import(`../${rel}`));
  const uniqueProbes = [...new Set(MUTATIONS.map((m) => m.targetProbe))];
  for (const pid of uniqueProbes) {
    const clean = await runSingleProbe(pid, baselineMods);
    assert.equal(clean.status, 'PASS', `Clean baseline ${pid} failed: ${clean.detail}`);
  }
  console.log(`  BASELINE  all ${uniqueProbes.length} targeted probes PASS`);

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
      { mutatableSuffixes: MUTATABLE_SUFFIXES, loadDeps: (importMut) => loadMods(importMut) },
    );
    assert.ok(hits >= 1, `${spec.id}: mutant had 0 execution hits`);
    assert.equal(result.status, 'FAIL', `${spec.id}: expected causal FAIL, got ${result.status} (${result.detail})`);
    assert.ok(!/TypeError|ReferenceError|SyntaxError/.test(result.detail), `${spec.id}: crash is not valid kill: ${result.detail}`);
    assert.match(result.detail, spec.reason, `${spec.id}: FAIL reason mismatch: ${result.detail}`);
    killed += 1;
    console.log(`  KILLED    ${spec.id} [${spec.targetProbe}] hits=${hits} PASS -> FAIL | ${result.detail.replace(/\s+/g, ' ').slice(0, 105)}`);
  }

  assert.equal(killed, MUTATIONS.length, `Expected ${MUTATIONS.length}/${MUTATIONS.length} killed, got ${killed}`);
  console.log(`\nok   Track 4.10B behavioral causal mutation gate (${killed}/${MUTATIONS.length} killed)`);
} finally {
  disposeMutationLoader();
}

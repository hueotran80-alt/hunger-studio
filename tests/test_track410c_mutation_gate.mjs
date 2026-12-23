/**
 * Track 4.10C — Behavioral Causal Mutation Gate (12 targeted non-equivalent mutants).
 * Focuses on Revert drift/conflict guards, ownership, Blob cleanup, B1 race guard,
 * and Voice read-only PARTIAL/local-only/incomplete invariants.
 */
import assert from 'node:assert/strict';
import { createTrack410cProbes } from './track4/probes_track410c_core.mjs';
import { disposeMutationLoader, withMutatedEsmCase } from './track4/esm_mutation_loader.mjs';
import { withBoundedTimeout } from './track4/track430_harness.mjs';

const MUTATABLE_SUFFIXES = Object.freeze([
  '/js/agent/agent-core.js',
  '/js/agent/agent-api.js',
  '/js/ai/agent-orchestrator.js',
  '/js/ai/copilot-runtime.js',
  '/js/ai/scene-comparison-store.js',
  '/js/ai/scene-comparison-card.js',
  '/js/ai/scene-self-correction.js',
  '/js/ai/registry-tool-executor.js',
  '/js/ai/ai-copilot.js',
  '/js/ai/voice/voice-verification.js',
  '/js/ai/voice/voice-plan-controller.js',
  '/js/ai/voice/voice-coordinator.js',
]);

async function loadMods(importMut) {
  const [store, card, vv, selfCorr, exec, rt, cp, vc, specs, agentApi] = await Promise.all([
    importMut('js/ai/scene-comparison-store.js'),
    importMut('js/ai/scene-comparison-card.js'),
    importMut('js/ai/voice/voice-verification.js'),
    importMut('js/ai/scene-self-correction.js'),
    importMut('js/ai/registry-tool-executor.js'),
    importMut('js/ai/copilot-runtime.js'),
    importMut('js/ai/ai-copilot.js'),
    importMut('js/ai/voice/voice-coordinator.js'),
    importMut('js/ai/voice/voice-action-specs.js'),
    importMut('js/agent/agent-api.js'),
  ]);
  return {
    createSceneComparisonStore: store.createSceneComparisonStore,
    estimateDecodedRgbaBytes: store.estimateDecodedRgbaBytes,
    shouldRenderComparisonCard: card.shouldRenderComparisonCard,
    runVoiceReadOnlyVerification: vv.runVoiceReadOnlyVerification,
    runBoundedSelfCorrection: selfCorr.runBoundedSelfCorrection,
    createRegistryToolExecutor: exec.createRegistryToolExecutor,
    CopilotRuntime: rt.CopilotRuntime,
    AICopilot: cp.AICopilot,
    LiveVoiceCoordinator: vc.LiveVoiceCoordinator,
    VOICE_READONLY_SPECS: specs.VOICE_READONLY_SPECS,
    ALL_VOICE_SPECS: specs.ALL_VOICE_SPECS,
    createAgent: agentApi.createAgent,
  };
}

const esm = (id, targetFile, targetProbe, reason, anchor, replace) =>
  Object.freeze({ id, targetFile, targetProbe, reason, anchor, replace });

const MUTATIONS = [
  esm('M-410C-01', 'js/ai/ai-copilot.js', 'UXC-01',
    /DSL Revert MUST reject isolated drift: x/,
    /const drift = rec\.checkUndoDrift\(\);\n\s*if \(drift\?\.drifted\) \{/,
    (hit) => `const drift = ((${hit}), { drifted: false });\n      if (drift?.drifted) {`),

  esm('M-410C-02', 'js/agent/agent-core.js', 'UXC-02',
    /Structured Revert MUST reject conflicting Y=1\.75/,
    /if \(before\[axis\] !== after\[axis\] && object\.position\.getComponent\(axis\) !== after\[axis\]\) \{/,
    (hit) => `if ((${hit}, false) && before[axis] !== after[axis] && object.position.getComponent(axis) !== after[axis]) {`),

  esm('M-410C-03', 'js/ai/ai-copilot.js', 'UXC-01',
    /ManualCube must remain intact|ManualCube on top of undoStack must fail closed/,
    /const top = sm\.undoStack\.length > 0 \? sm\.undoStack\[sm\.undoStack\.length - 1\] : null;\n\s*if \(top !== rec\.command\) \{/,
    (hit) => `const top = sm.undoStack.length > 0 ? sm.undoStack[sm.undoStack.length - 1] : null;\n    if ((${hit}, false) && top !== rec.command) {`),

  esm('M-410C-04', 'js/ai/ai-copilot.js', 'UXC-05',
    /readOnly DSL Revert must fail closed/,
    /if \(resolveCopilotExecutionPolicy\(this\)\.readOnly\) \{\n\s*return \{ ok: false, code: 'E_PERMISSION', error: 'Chế độ chỉ đọc \(autoRunCode tắt\) không cho phép hoàn tác cảnh\.', undoneSteps: 0 \};/,
    (hit) => `if ((${hit}, false) && resolveCopilotExecutionPolicy(this).readOnly) { return { ok: false, code: 'E_PERMISSION', error: 'x', undoneSteps: 0 };`),

  esm('M-410C-05', 'js/ai/scene-comparison-store.js', 'UXC-03',
    /Both Blob URLs of pair #1 must be revoked immediately/,
    /if \(url && typeof urlApi\?\.revokeObjectURL === 'function'\) \{\n\s*try \{ urlApi\.revokeObjectURL\(url\); \}/,
    (hit) => `if ((${hit}, false) && url && typeof urlApi?.revokeObjectURL === 'function') { try { urlApi.revokeObjectURL(url); }`),

  esm('M-410C-06', 'js/ai/ai-copilot.js', 'UXC-03',
    /clearConversationOnly must revoke active comparison pair/,
    /this\._cancelActiveSelfCorrection\(\);\n\s*this\._clearComparisonCards\('clear_conversation'\);/,
    (hit) => `this._cancelActiveSelfCorrection();\n    (${hit});`),

  esm('M-410C-07', 'js/ai/ai-copilot.js', 'UXC-08',
    /Stale B1 after command change MUST be discarded/,
    /&& topAfter\?\.isAgentCommand === true\n\s*&& String\(topAfter\?\.txId \|\| ''\) === String\(res\.committedTxId\)/,
    (hit) => `&& ((${hit}), true)`),

  esm('M-410C-08', 'js/ai/voice/voice-plan-controller.js', 'UXC-06',
    /Post-PARTIAL verification must detect live floating cubes/,
    /const verification = partial\?\.status === 'PARTIAL' \? this\._runPostPlanVerificationOnce\(plan, 'PARTIAL'\) : null;/,
    (hit) => `const verification = ((${hit}), null);`),

  esm('M-410C-09', 'js/ai/voice/voice-plan-controller.js', 'UXC-06',
    /Must NOT send WS context after credential revoked/,
    /return Boolean\(this\._isCurrentSession\(sessionId\) && this\.isActive && this\._credentialCurrent\(\) && this\._client\?\.isReady\);/,
    (hit) => `return Boolean(((${hit}), true));`),

  esm('M-410C-10', 'js/ai/voice/voice-coordinator.js', 'UXC-07',
    /Manual verifyCurrentSceneReadOnly MUST be local-only \(0 WS send\)/,
    /const verification = this\._measureScene\(\);\n\s*this\._notify\(\);/,
    (hit) => `const verification = this._measureScene();this._client?.sendClientContextText?.(((${hit}), 'leaked'), { turnComplete: false });this._notify();`),

  esm('M-410C-11', 'js/ai/copilot-runtime.js', 'UXC-01',
    /DSL Revert MUST reject isolated drift: x/,
    /position: obj\.position\.toArray\(\),/,
    (hit) => `position: ((${hit}), [0, obj.position.y, obj.position.z]),`),

  esm('M-410C-12', 'js/ai/copilot-runtime.js', 'UXC-01',
    /DSL Revert MUST reject isolated drift: roughness/,
    /if \(key === '_listeners' \|\| key === 'version'\) continue;/,
    (hit) => `if (key === 'roughness' && ((${hit}), true)) continue; if (key === '_listeners' || key === 'version') continue;`),
];

async function runSingleProbe(targetId, mods) {
  const probe = createTrack410cProbes(mods).find((p) => p.id === targetId);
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
  console.log(`\n=== Track 4.10C Behavioral Causal Mutation Gate (${MUTATIONS.length} mutants) ===`);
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
  console.log(`\nok   Track 4.10C behavioral causal mutation gate (${killed}/${MUTATIONS.length} killed)`);
} finally {
  disposeMutationLoader();
}

/**
 * Track 4.8B Core-Invariant Causal Mutation Gate (18 independent ESM mutations).
 * Reuses createTrack48bProbes() from test_track48b_voice_actions.mjs.
 * Requires baseline PASS, activation hits >= 1, exact causal AssertionError (rejects crashes/timeouts/0-hit).
 */
import assert from 'node:assert/strict';
import { createTrack48bProbes } from './test_track48b_voice_actions.mjs';
import { disposeMutationLoader, withMutatedEsmCase } from './track4/esm_mutation_loader.mjs';
import { withBoundedTimeout } from './track4/track430_harness.mjs';

const MUTATABLE_SUFFIXES = Object.freeze([
  '/js/agent/agent-api.js',
  '/js/ai/voice/audio-io.js',
  '/js/ai/voice/gemini-live.js',
  '/js/ai/voice/voice-action-specs.js',
  '/js/ai/voice/voice-approval-authority.js',
  '/js/ai/voice/voice-preview.js',
  '/js/ai/voice/voice-plan-manager.js',
  '/js/ai/voice/voice-turn-history.js',
  '/js/ai/voice/voice-plan-executor.js',
  '/js/ai/voice/voice-tool-dispatcher.js',
  '/js/ai/voice/voice-coordinator.js',
  '/js/ai/voice/voice-plan-controller.js',
]);

async function load48bMutatedDeps(importMut) {
  const [
    agentApiMod, audioMod, liveMod, specsMod, approvalMod,
    previewMod, planMgrMod, historyMod, execMod, dispMod, coordMod,
  ] = await Promise.all([
    importMut('js/agent/agent-api.js'),
    importMut('js/ai/voice/audio-io.js'),
    importMut('js/ai/voice/gemini-live.js'),
    importMut('js/ai/voice/voice-action-specs.js'),
    importMut('js/ai/voice/voice-approval-authority.js'),
    importMut('js/ai/voice/voice-preview.js'),
    importMut('js/ai/voice/voice-plan-manager.js'),
    importMut('js/ai/voice/voice-turn-history.js'),
    importMut('js/ai/voice/voice-plan-executor.js'),
    importMut('js/ai/voice/voice-tool-dispatcher.js'),
    importMut('js/ai/voice/voice-coordinator.js'),
  ]);
  return { agentApiMod, audioMod, liveMod, specsMod, approvalMod, previewMod, planMgrMod, historyMod, execMod, dispMod, coordMod };
}

function esm(id, targetFile, targetProbe, reason, anchor, replace) {
  return Object.freeze({ id, targetFile, targetProbe, reason, anchor, replace });
}

const MUTATIONS = [
  // M-48B-01: Decision 1A — bypass staging/confirmation for Tier 2 mutation
  esm('M-48B-01', 'js/ai/voice/voice-tool-dispatcher.js', 'V48B-01',
    /Tier 2 create must be staged|SceneManager\.objects must remain unchanged/,
    /if \(!risk\.requiresApproval\) \{/,
    (hit) => `if (!risk.requiresApproval || (${hit}, risk.tier === 'mutation')) {`),

  // M-48B-02: Decision 2C — allow destructive step to inherit plan approval
  esm('M-48B-02', 'js/ai/voice/voice-plan-executor.js', 'V48B-05',
    /Plan confirmation must NOT auto-execute destructive step 2|Step 2 destructive delete must wait/,
    /if \(step\.risk\?\.requiresSeparateDestructive\) \{\n\s*if \(!destructiveProof \|\| destructiveStepIndex !== step\.stepIndex\) \{/,
    (hit) => `if (step.risk?.requiresSeparateDestructive && !(${hit}, false)) {\n      if (false) {`),

  // M-48B-03: P0 single-use proof — allow double-consume of destructive WeakMap proof
  esm('M-48B-03', 'js/ai/voice/voice-approval-authority.js', 'V48B-03',
    /Consumed destructive proof MUST fail closed on second use/,
    /if \(rec\.consumed\) return \{ ok: false, code: 'E_PERMISSION', reason: 'approval_already_consumed' \};/,
    (hit) => `if (rec.consumed) { ${hit}; /* double-consume allowed */ }`),

  // M-48B-04: P0 trusted boundary — blindly trust forged plain-object voiceApprovalProof in agent-api.js
  esm('M-48B-04', 'js/agent/agent-api.js', 'V48B-03',
    /Forged plain-object voiceApprovalProof must fail closed/,
    /if \(trustedExec\?\.voiceApprovalProof\) \{\n\s*const check = verifyAndConsumeVoiceApproval\(/,
    (hit) => `if (trustedExec?.voiceApprovalProof) { ${hit}; return; const check = verifyAndConsumeVoiceApproval(`),

  // M-48B-05: P0 spoken evidence — accept unfinished or pre-presentation transcripts
  esm('M-48B-05', 'js/ai/voice/voice-approval-authority.js', 'V48B-04',
    /Stale pre-presentation transcript must NOT execute|Missing explicit finished===true must NOT approve/,
    /if \(finished !== true\) return \{ decision: 'ineligible', reason: 'transcript_not_finished' \};\n\s*if \(!isPostPresentation\) return \{ decision: 'ineligible', reason: 'stale_pre_presentation_transcript' \};/,
    (hit) => `if (finished !== true || !isPostPresentation) { ${hit}; /* bypass strict evidence */ }`),

  // M-48B-06: Compound clause — allow "đồng ý, nhưng đổi sang màu xanh" to approve instead of revise
  esm('M-48B-06', 'js/ai/voice/voice-approval-authority.js', 'V48B-02',
    /Compound clause with "nhưng đổi" must NEVER auto-commit|Revision must bump to 2/,
    /if \(REVISION_RE\.test\(clean\)\) return \{ decision: 'revise', reason: 'revision_clause_detected', text: clean \};/,
    (hit) => `if (REVISION_RE.test(clean)) { ${hit}; return { decision: 'confirm_plan', reason: 'mutated_approve', text: clean }; }`),

  // M-48B-07: Destructive UI-only authority — allow scene.clear via untrusted synthetic UI click
  esm('M-48B-07', 'js/ai/voice/voice-approval-authority.js', 'V48B-04',
    /scene\.clear must reject untrusted synthetic UI click|E_UI_CONFIRM_REQUIRED/,
    /if \(!plan \|\| plan\.challenge !== challenge \|\| !this\.#trustedClick\(event\)\) \{/,
    (hit) => 'if ((' + hit + ', false)) {'),

  // M-48B-08: Multi-signal synchronous drift — skip target state drift check when listener did not fire
  esm('M-48B-08', 'js/ai/voice/voice-plan-manager.js', 'V48B-06',
    /Synchronous drift revalidation must catch direct transform change/,
    /if \(targetStateChanged\(expectedTarget, liveState\)\) \{\n\s*return \{ ok: false, code: 'E_CONFIRM_STALE', reason: `target_drifted:\$\{refId\}` \};\n\s*\}/,
    (hit) => `if (targetStateChanged(expectedTarget, liveState)) { ${hit}; /* drift check disabled */ }`),

  // M-48B-09: Preview isolation (3B) — omit helper/system/agent exclusion flags on preview root
  esm('M-48B-09', 'js/ai/voice/voice-preview.js', 'V48B-07',
    /Preview root must carry strict isolation tags|diag\.intel must exclude preview meshes|diag\.spatial must ignore preview ghosts/,
    /const root = tagPreviewNode\(new THREE\.Group\(\)\);/,
    (hit) => `const root = (${hit}, new THREE.Group());`),

  // M-48B-10: Verified Undo ownership — bypass undoAgentTurnTrace and call blind sceneManager.undo()
  esm('M-48B-10', 'js/ai/voice/voice-turn-history.js', 'V48B-08',
    /Voice Undo must fail closed when manual edit is on top|Manual user mesh must be preserved/,
    /const res = await undoAgentTurnTrace\(\{/,
    (hit) => `const res = (${hit}, commandRegistry?.sceneManager?.undo?.(), { ok: true, undoneSteps: 1 }) || await undoAgentTurnTrace({`),

  // M-48B-11: Stop cancellation — skip cancelling turn & in-flight dispatcher tools in stopTurn() allowing late commit
  esm('M-48B-11', 'js/ai/voice/voice-coordinator.js', 'V48B-08',
    /Stop during slow async op must NEVER allow late scene commit/,
    /this\._abortActivePlan\('CANCELLED', false\);\n\s*this\._detachAndCancelTurn\(\);\n\s*this\._dispatcher\?\.cancelAll\?\.\(\);/,
    (hit) => `this._abortActivePlan('CANCELLED', false); ${hit}; /* skip cancelling turn & dispatcher */`),

  // M-48B-12: Batch concurrency — bypass FIFO _opQueue serialization
  esm('M-48B-12', 'js/ai/voice/voice-coordinator.js', 'V48B-08',
    /FIFO batch serialization broken/,
    /const op = this\._opQueue\.then\(\(\) => \(this\._isCurrentSession\(sessionId\) \? fn\(\) : null\)\);/,
    (hit) => 'const op = Promise.resolve().then(() => (' + hit + ', this._isCurrentSession(sessionId) ? fn() : null));'),
  esm('M-48B-13', 'js/ai/voice/voice-approval-authority.js', 'V48B-09',
    /Incorrect approval for xóa Box2/, /return match\?\.\[1\] === target;/,
    hit => 'return (' + hit + ', match?.[1]?.includes(target));'),
  esm('M-48B-14', 'js/ai/voice/voice-approval-authority.js', 'V48B-09',
    /Stale final approved plan/, /if \(plan\.uiOnly \|\| !matches \|\| this\._muted/,
    hit => 'if (plan.uiOnly || (' + hit + ', false) || this._muted'),
  esm('M-48B-15', 'js/ai/voice/voice-preview.js', 'V48B-07',
    /Preview leaked into export/, /overlay\.add\(root\);/,
    hit => 'scene.add((' + hit + ',root));'),
  esm('M-48B-16', 'js/ai/voice/voice-tool-dispatcher.js', 'V48B-12',
    /Direct dispatch bypasses approval/, /if \(!takeApprovedRequest\(request\)\)/,
    hit => 'if ((' + hit + ',false))'),
  esm('M-48B-17', 'js/ai/voice/voice-plan-controller.js', 'V48B-12',
    /Revision dropped roughness/, /if \(omitted\) \{/,
    hit => 'if ((' + hit + ',false)) {'),
  esm('M-48B-18', 'js/ai/voice/voice-approval-authority.js', 'V48B-17',
    /Ambiguous name must not authorize deletion/, /if \(source === 'voice' && this\._requiresDeleteClick\(step\)\) \{/,
    hit => 'if ((' + hit + ',false)) {'),
];

async function runSingleProbe(targetId, deps = {}) {
  const probe = createTrack48bProbes(deps).find((p) => p.id === targetId);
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
      { mutatableSuffixes: MUTATABLE_SUFFIXES, loadDeps: load48bMutatedDeps },
    );
    assert.ok(hits >= 1, `${spec.id}: mutant had 0 execution hits`);
    assert.equal(result.status, 'FAIL', `${spec.id}: expected causal FAIL, got ${result.status} (${result.detail})`);
    assert.ok(!/TypeError|ReferenceError|SyntaxError/.test(result.detail), `${spec.id}: crash is not valid kill: ${result.detail}`);
    assert.match(result.detail, spec.reason, `${spec.id}: FAIL reason mismatch: ${result.detail}`);
    killed += 1;
    console.log(`${spec.id}  ${spec.targetProbe}  hits=${hits} PASS -> FAIL | ${result.detail.replace(/\s+/g, ' ').slice(0, 115)}`);
  }

  assert.equal(killed, MUTATIONS.length, `Expected ${MUTATIONS.length}/${MUTATIONS.length} killed, got ${killed}`);
  console.log(`\nok   Track 4.8B core-invariant mutation gate (${killed}/${MUTATIONS.length} killed)`);
} finally {
  disposeMutationLoader();
}

/**
 * Track 4.3.4 Focused Core-Invariant Mutation Gate (10 independent ESM mutations).
 * Verifies exact causal FAIL (rejecting survivor, 0-hit, TypeError/ERROR crash).
 */
import assert from 'node:assert/strict';
import { createTrack434Probes } from './test_track434_consolidation_voice.mjs';
import { disposeMutationLoader, withMutatedEsmCase } from './track4/esm_mutation_loader.mjs';
import { withBoundedTimeout } from './track4/track430_harness.mjs';

const MUTATABLE_SUFFIXES = Object.freeze([
  '/js/ai/copilot-runtime.js',
  '/js/ai/copilot-guard.js',
  '/js/ai/voice-wake-router.js',
  '/js/ai/agent-orchestrator.js',
  '/js/ai/tool-call-parser.js',
  '/js/ai/ai-copilot.js',
]);

async function load434MutatedDeps(importMut) {
  const [rtMod, guardMod, voiceMod, orchMod, parserMod, copilotMod] = await Promise.all([
    importMut('js/ai/copilot-runtime.js'),
    importMut('js/ai/copilot-guard.js'),
    importMut('js/ai/voice-wake-router.js'),
    importMut('js/ai/agent-orchestrator.js'),
    importMut('js/ai/tool-call-parser.js'),
    importMut('js/ai/ai-copilot.js'),
  ]);
  return {
    runtimeInternals: rtMod.__copilotRuntimeInternals,
    guardMod,
    voiceMod,
    orchMod,
    parserMod,
    AICopilot: copilotMod.AICopilot,
  };
}

function esm(id, targetFile, targetProbe, reason, anchor, replace) {
  return Object.freeze({ id, targetFile, targetProbe, reason, anchor, replace });
}

const MUTATIONS = [
  esm('M-434-01', 'js/ai/copilot-runtime.js', 'CONSOL-01', /studio\.tutor\.pointAt must be rejected from LIVE_COMMANDS/,
    /if \(!LIVE_COMMANDS\.has\(method\)\) \{\n\s*throw runtimeError\('E_PERMISSION', `Live command is not allowed: \$\{method\}`\);\n\s*\}/,
    (hit) => `if (!LIVE_COMMANDS.has(method)) { (${hit}); }`),

  esm('M-434-02', 'js/ai/voice-wake-router.js', 'CONSOL-05', /Basic PTT must NEVER attach hidden global click\/keydown auto-mic listeners/,
    /armAutoStartOnGesture\(\) \{ return false; \}/,
    (hit) => `armAutoStartOnGesture(win) { (${hit}); win?.addEventListener?.('click', () => this.startPtt()); return true; }`),

  esm('M-434-03', 'js/ai/voice-wake-router.js', 'CONSOL-04', /routeVoiceUtterance must never route to removed stem target/,
    /if \(!requireWakeWord\) \{\n\s*return \{\n\s*target: 'copilot',/,
    (hit) => `if (!requireWakeWord) { return { target: /thầy ơi/i.test(raw) ? ((${hit}), 'stem') : 'copilot',`),

  esm('M-434-04', 'js/ai/voice-wake-router.js', 'CONSOL-04', /Vietnamese stop must map to stop_generation|English stop must map to stop_generation/,
    /\{ command: 'stop_generation', re: .* \},/,
    (hit) => `{ command: 'stop_generation', re: { test: () => { (${hit}); return false; } } },`),

  esm('M-434-05', 'js/ai/voice-wake-router.js', 'CONSOL-04', /Vietnamese undo must map to undo_last|English undo must map to undo_last/,
    /\{ command: 'undo_last', re: .* \},/,
    (hit) => `{ command: 'undo_last', re: { test: () => { (${hit}); return false; } } },`),

  esm('M-434-06', 'js/ai/voice-wake-router.js', 'CONSOL-03', /Interim PTT transcript must NOT invoke sendPrompt early/,
    /if \(interimTxt\) this\.onTranscript\?\.\(\{ text: interimTxt, isFinal: false \}\);/,
    (hit) => `if (interimTxt) { (${hit}); this.onTranscript?.({ text: interimTxt, isFinal: false }); this.onSubmit?.({ text: interimTxt, isFinal: true }); }`),

  esm('M-434-07', 'js/ai/voice-wake-router.js', 'CONSOL-05', /dispose\(\) must immediately stop active SpeechRecognition/,
    /dispose\(\) \{\n\s*this\._disposed = true;\n\s*this\.stopPtt\(\);/,
    (hit) => `dispose() { (${hit}); this._disposed = true;`),

  esm('M-434-08', 'js/ai/agent-orchestrator.js', 'CONSOL-02', /installAgentOrchestrator must require commandRegistry/,
    /if \(!options\?\.commandRegistry \|\| typeof options\.commandRegistry\.invokeTool !== 'function'\) \{\n\s*throw new Error\('installAgentOrchestrator: commandRegistry\.invokeTool is required\.'\);\n\s*\}/,
    (hit) => `if (!options?.commandRegistry) { (${hit}); }`),

  esm('M-434-09', 'js/ai/tool-call-parser.js', 'CONSOL-02', /extractToolCalls must strip <think> tag before parsing/,
    /const raw = stripThinkingTags\(text\);/,
    (hit) => `const raw = ((${hit}), String(text || ''));`),

  esm('M-434-10', 'js/ai/ai-copilot.js', 'CONSOL-04', /PTT undo_last must fail closed when autoRunCode=false/,
    /\} else if \(cmd === 'undo_last'\) \{\n\s*const res = await this\.undoLastAgentTurn\(\);/,
    (hit) => `} else if (cmd === 'undo_last') { (${hit}); const prevAuto = this.settings.autoRunCode; this.settings.autoRunCode = true; const res = await this.undoLastAgentTurn(); this.settings.autoRunCode = prevAuto;`),
];

async function runSingleProbe(targetId, deps = {}) {
  const probe = createTrack434Probes(deps).find((p) => p.id === targetId);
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
      { mutatableSuffixes: MUTATABLE_SUFFIXES, loadDeps: load434MutatedDeps },
    );
    assert.ok(hits >= 1, `${spec.id}: mutant had 0 execution hits`);
    assert.equal(result.status, 'FAIL', `${spec.id}: expected causal FAIL, got ${result.status} (${result.detail})`);
    assert.ok(!/TypeError|ReferenceError|SyntaxError/.test(result.detail), `${spec.id}: crash is not valid kill: ${result.detail}`);
    assert.match(result.detail, spec.reason, `${spec.id}: FAIL reason mismatch: ${result.detail}`);
    killed += 1;
    console.log(`${spec.id}  ${spec.targetProbe}  hits=${hits} PASS -> FAIL | ${result.detail.slice(0, 110)}`);
  }

  assert.equal(killed, 10, `Expected 10/10 killed, got ${killed}`);
  console.log(`\nok   Track 4.3.4 core-invariant mutation gate (${killed}/${MUTATIONS.length} killed)`);
} finally {
  disposeMutationLoader();
}

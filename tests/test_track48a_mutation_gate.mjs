/**
 * Track 4.8A Core-Invariant Mutation Gate (8 independent causal ESM mutations).
 * Reuses createTrack48aProbes() from test_track48a_session_and_tools.mjs.
 * Requires baseline PASS, activation hit >= 1, exact causal AssertionError (rejects crashes/timeouts/0-hit).
 */
import assert from 'node:assert/strict';
import { createTrack48aProbes } from './test_track48a_session_and_tools.mjs';
import { disposeMutationLoader, withMutatedEsmCase } from './track4/esm_mutation_loader.mjs';
import { withBoundedTimeout } from './track4/track430_harness.mjs';

const MUTATABLE_SUFFIXES = Object.freeze([
  '/js/ai/voice/audio-io.js',
  '/js/ai/voice/gemini-live.js',
  '/js/ai/voice/voice-tool-dispatcher.js',
  '/js/ai/voice/voice-coordinator.js',
]);

async function load48aMutatedDeps(importMut) {
  const [audioMod, liveMod, dispMod, coordMod] = await Promise.all([
    importMut('js/ai/voice/audio-io.js'),
    importMut('js/ai/voice/gemini-live.js'),
    importMut('js/ai/voice/voice-tool-dispatcher.js'),
    importMut('js/ai/voice/voice-coordinator.js'),
  ]);
  return { audioMod, liveMod, dispMod, coordMod };
}

function esm(id, targetFile, targetProbe, reason, anchor, replace) {
  return Object.freeze({ id, targetFile, targetProbe, reason, anchor, replace });
}

const MUTATIONS = [
  esm('M-48A-01', 'js/ai/voice/gemini-live.js', 'V48A-01', /reject long-lived API key in WebSocket URL/,
    /if \(s && s\.length >= 6 && \(cleanToken === s \|\| cleanToken\.includes\(s\)\)\) \{\n\s*throw Object\.assign\(new Error\('Từ chối gắn API key dài hạn vào WebSocket URL\.'\), \{ code: 'E_SECRET_IN_WS_URL' \}\);\n\s*\}/,
    (hit) => `if (s && s.length >= 6 && (cleanToken === s || cleanToken.includes(s))) { ${hit}; /* secret check disabled */ }`),

  esm('M-48A-02', 'js/ai/voice/voice-coordinator.js', 'V48A-02', /must NOT auto-start microphone|must NOT mint tokens/,
    /this\._disposed = false;\n\s*this\._stats =/,
    (hit, match) => match.replace('this._stats =', `${hit}; Promise.resolve().then(() => this.startSession()); this._stats =`)),

  esm('M-48A-03', 'js/ai/voice/audio-io.js', 'V48A-03', /Late granted microphone track must be stopped/,
    /if \(stale\(\)\) \{\n\s*stopStreamTracks\(stream\);\n\s*return \{ ok: false, aborted: true/,
    (hit) => `if (stale()) { ${hit}; /* skip stopStreamTracks */ return { ok: false, aborted: true`),

  esm('M-48A-04', 'js/ai/voice/voice-coordinator.js', 'V48A-04', /Interrupted turn must stop active audio source/,
    /const flushed = audio\.flushPlayback\(\);/,
    (hit) => `${hit}; const flushed = { epoch: this._activePlaybackEpoch };`),

  esm('M-48A-05', 'js/ai/voice/voice-coordinator.js', 'V48A-05', /Stale callback from session A must not pollute session B/,
    /onOutputTranscript: \(\{ text \}\) => \{\n\s*if \(!this\._isCurrentSession\(sessionId\) \|\| this\._suppressAudioUntilTurnBoundary\) return;/,
    (hit) => `onOutputTranscript: ({ text }) => { ${hit}; if (this._suppressAudioUntilTurnBoundary) return;`),

  esm('M-48A-06', 'js/ai/voice/voice-tool-dispatcher.js', 'V48A-06', /E_CONFIRM_REQUIRED|Mutating tool .* must be blocked/,
    /const spec = SPEC_BY_GEMINI_NAME\.get\(geminiName\) \|\| SPEC_BY_TOOL_ID\.get\(geminiName\);\n\s*if \(!spec\) \{\n\s*return buildResponse\(callId, geminiName, \{ ok: false, error: \{ code: 'E_PERMISSION', message: `Tool "\$\{geminiName\}" is not allowed in read-only Voice 4\.8A\.` \} \}\);\n\s*\}\n\n\s*const roPolicy = resolveCopilotExecutionPolicy\(copilot, \{ readOnly: true, autoRunCode: false \}\);/,
    (hit) => `const spec = SPEC_BY_GEMINI_NAME.get(geminiName) || SPEC_BY_TOOL_ID.get(geminiName) || (${hit}, { geminiName, toolId: geminiName, allowedKeys: [], mapArgs: () => [] });\n    const roPolicy = resolveCopilotExecutionPolicy(copilot);`),

  esm('M-48A-07', 'js/ai/voice/voice-tool-dispatcher.js', 'V48A-07', /Duplicate functionCall ID must execute exactly once/,
    /if \(seenCallIds\.has\(callId\)\) \{\n\s*return \{ skipped: true, duplicate: true, id: callId, name: geminiName \};\n\s*\}/,
    (hit) => `if (seenCallIds.has(callId)) { ${hit}; /* dedup disabled */ }`),

  esm('M-48A-08', 'js/ai/voice/voice-coordinator.js', 'V48A-03', /End Voice must close WebSocket|End Voice must stop microphone track/,
    /try \{ this\._client\.close\(\); \} catch \(_\) \{\}/,
    (hit) => `try { ${hit}; /* disabled close */ } catch (_) {}`),
];

async function runSingleProbe(targetId, deps = {}) {
  const probe = createTrack48aProbes(deps).find((p) => p.id === targetId);
  assert.ok(probe, `Missing probe ${targetId}`);
  try {
    await withBoundedTimeout(probe.run(), 20000, `${targetId} timed out`);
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
      { mutatableSuffixes: MUTATABLE_SUFFIXES, loadDeps: load48aMutatedDeps },
    );
    assert.ok(hits >= 1, `${spec.id}: mutant had 0 execution hits`);
    assert.equal(result.status, 'FAIL', `${spec.id}: expected causal FAIL, got ${result.status} (${result.detail})`);
    assert.ok(!/TypeError|ReferenceError|SyntaxError/.test(result.detail), `${spec.id}: crash is not valid kill: ${result.detail}`);
    assert.match(result.detail, spec.reason, `${spec.id}: FAIL reason mismatch: ${result.detail}`);
    killed += 1;
    console.log(`${spec.id}  ${spec.targetProbe}  hits=${hits} PASS -> FAIL | ${result.detail.slice(0, 110)}`);
  }

  assert.equal(killed, 8, `Expected 8/8 killed, got ${killed}`);
  console.log(`\nok   Track 4.8A core-invariant mutation gate (${killed}/${MUTATIONS.length} killed)`);
} finally {
  disposeMutationLoader();
}

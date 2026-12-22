/**
 * Track 4.9B — Causal Mutation Gate (9 non-redundant ESM mutations).
 * Covers exact 350,000B/MIME guard, realtimeInput.video contract, backpressure drain window
 * and pre-send cap, socketGeneration reconnect isolation, pending 4.8B plan block,
 * connected-model capability gate, annotation survival on role switch & manifest sanitization.
 */
import assert from 'node:assert/strict';
import { createTrack49bProbes } from './test_track49b_annotation_and_voice_share.mjs';
import { disposeMutationLoader, withMutatedEsmCase } from './track4/esm_mutation_loader.mjs';
import { withBoundedTimeout } from './track4/track430_harness.mjs';

const MUTATABLE_SUFFIXES = Object.freeze([
  '/js/ai/ai-image-policy.js',
  '/js/ai/multimodal-intake.js',
  '/js/ai/multimodal-annotation.js',
  '/js/ai/provider-config.js',
  '/js/ai/voice/gemini-live.js',
  '/js/ai/voice/voice-image-share.js',
  '/js/ai/voice/voice-coordinator.js',
]);

async function loadDepsForProbe(probeId, importMut) {
  const deps = {};
  if (probeId === 'AN-01') {
    const [p, a] = await Promise.all([importMut('js/ai/ai-image-policy.js'), importMut('js/ai/multimodal-annotation.js')]);
    deps.policyMod = p; deps.annMod = a;
  } else if (probeId === 'AN-02') {
    const [i, a] = await Promise.all([importMut('js/ai/multimodal-intake.js'), importMut('js/ai/multimodal-annotation.js')]);
    deps.intakeMod = i; deps.annMod = a;
  } else if (probeId === 'VS-01' || probeId === 'VS-02') {
    const [p, l] = await Promise.all([importMut('js/ai/ai-image-policy.js'), importMut('js/ai/voice/gemini-live.js')]);
    deps.policyMod = p; deps.liveMod = l; deps.shareMod = await importMut('js/ai/voice/voice-image-share.js');
  } else if (probeId === 'VS-03') {
    const [p, l, s, c, pr] = await Promise.all([
      importMut('js/ai/ai-image-policy.js'),
      importMut('js/ai/voice/gemini-live.js'),
      importMut('js/ai/voice/voice-image-share.js'),
      importMut('js/ai/voice/voice-coordinator.js'),
      importMut('js/ai/provider-config.js'),
    ]);
    deps.policyMod = p; deps.liveMod = l; deps.shareMod = s; deps.coordMod = c; deps.providerMod = pr;
  }
  return deps;
}

const esm = (id, targetFile, targetProbe, reason, anchor, replace) =>
  Object.freeze({ id, targetFile, targetProbe, reason, anchor, replace });

const MUTATIONS = [
  // M-49B-01a: Re-introduce off-by-2 base64 padding bug in validateImageDataUrl (rejects 349,999B & 350,000B)
  esm('M-49B-01a', 'js/ai/ai-image-policy.js', 'VS-01',
    /349,999 bytes .* must pass|350,000 bytes .* must pass/,
    /const padLen = cleanB64\.endsWith\('=='\) \? 2 : \(cleanB64\.endsWith\('='\) \? 1 : 0\);/,
    (hit) => `const padLen = (${hit}, 0);`),

  // M-49B-01b: Bypass binary container structure check in validateVoiceShareImage (allows 8-byte truncated PNG)
  esm('M-49B-01b', 'js/ai/ai-image-policy.js', 'VS-01',
    /8-byte truncated PNG must fail closed/,
    /const struct = inspectBinaryImageStructure\(base\.bytes, base\.mimeType\);\n\s*if \(!struct\.ok\) \{/,
    (hit) => `const struct = inspectBinaryImageStructure(base.bytes, base.mimeType);\n  if (!struct.ok && (${hit}, false)) {`),

  // M-49B-02: Emit deprecated mediaChunks instead of realtimeInput.video in gemini-live.js
  esm('M-49B-02', 'js/ai/voice/gemini-live.js', 'VS-01',
    /sendVideoFrame must emit realtimeInput\.video/,
    /const payload = JSON\.stringify\(\{ realtimeInput: \{ video: \{ mimeType, data \} \} \}\);/,
    (hit) => `const payload = (${hit}, JSON.stringify({ realtimeInput: { mediaChunks: [{ mimeType, data }] } }));`),

  // M-49B-03: Remove bounded _mediaDrainBytes allowance in sendAudioChunk (causes false E_BACKPRESSURE)
  esm('M-49B-03', 'js/ai/voice/gemini-live.js', 'VS-02',
    /PCM #1 after max image must NOT trigger false E_BACKPRESSURE/,
    /if \(buffered > AUDIO_BACKPRESSURE_LIMIT \+ this\._mediaDrainBytes\) \{/,
    (hit) => `if (buffered > AUDIO_BACKPRESSURE_LIMIT + ((${hit}), 0)) {`),

  // M-49B-04: Bypass pre-image backpressure & stacking guard in sendVideoFrame
  esm('M-49B-04', 'js/ai/voice/gemini-live.js', 'VS-02',
    /must reject image when bufferedAmount > 32 KiB|must NOT stack drain allowance/,
    /if \(this\._mediaDrainBytes > 0 \|\| buffered > PRE_IMAGE_BACKPRESSURE_LIMIT\) \{/,
    (hit) => `if ((${hit}, false)) {`),

  // M-49B-05: Drop socketGeneration ownership check after await (allows stale share onto reconnected socket!)
  esm('M-49B-05', 'js/ai/voice/voice-image-share.js', 'VS-03',
    /share started before reconnect must NOT send on new socket/,
    /&& client\.socketGeneration === socketGen\n\s*&& coordinator\._shareGen === shareGen/,
    (hit) => `&& ((${hit}), true)`),

  // M-49B-06: Drop pending 4.8B plan approval block in voice-image-share.js
  esm('M-49B-06', 'js/ai/voice/voice-image-share.js', 'VS-03',
    /pending 4\.8B approval must block image share/,
    /if \(coordinator\._planManager\?\.activePlan \|\| BLOCKED_VOICE_SHARE_PLAN_STATES\.includes\(coordinator\._planManager\?\.state\)\) \{/,
    (hit) => `if ((${hit}, false)) {`),

  // M-49B-07: Drop connected-model supportsVideoInput capability check in voice-image-share.js
  esm('M-49B-07', 'js/ai/voice/voice-image-share.js', 'VS-03',
    /unsupported live model must fail capability check|E_CAPABILITY_UNSUPPORTED/,
    /if \(!realtimeModelSupportsVideo\(coordinator\._connectedModel, coordinator\._copilot\?\.serverCapabilities\)\) \{/,
    (hit) => `if (!realtimeModelSupportsVideo(coordinator._connectedModel, coordinator._copilot?.serverCapabilities) && (${hit}, false)) {`),

  // M-49B-08: Drop annotation recomposition on role switch in multimodal-intake.js
  esm('M-49B-08', 'js/ai/multimodal-intake.js', 'AN-02',
    /role switch on annotated slot must recomposite annotations|annotations must survive role switch/,
    /if \(slot\.annotations\?\.length > 0 && typeof composeAnnotationsFn === 'function'\) \{/,
    (hit) => `if (slot.annotations?.length > 0 && typeof composeAnnotationsFn === 'function' && (${hit}, false)) {`),

  // M-49B-09: Drop sanitizeUntrustedLabel on callout labels in formatVisualInputManifest
  esm('M-49B-09', 'js/ai/ai-image-policy.js', 'AN-01',
    /callout label .* must be sanitized in manifest/,
    /\.map\(\(l\) => sanitizeUntrustedLabel\(l, 40\)\)/,
    (hit) => `.map((l) => (${hit}, String(l)))`),
  esm('M-49B-10', 'js/ai/voice/voice-image-share.js', 'VS-03',
    /cancel during decode must abort/, /&& coordinator\._shareGen === shareGen/,
    (hit) => `&& (${hit}, true)`),
  esm('M-49B-11', 'js/ai/voice/voice-image-share.js', 'VS-03',
    /source during decode must abort/, /&& isSourceCurrent\(\)/,
    (hit) => `&& (${hit}, true)`),
  esm('M-49B-12', 'js/ai/voice/voice-image-share.js', 'VS-03',
    /capability during decode must abort/, /&& realtimeModelSupportsVideo\(coordinator\._connectedModel, coordinator\._copilot\?\.serverCapabilities\)/,
    (hit) => `&& (${hit}, true)`),
  esm('M-49B-13', 'js/ai/multimodal-annotation.js', 'AN-01',
    /reopen must undo a saved stroke/, /const undoStack = Array\.from\(.*\);/,
    (hit) => `const undoStack = (${hit}, [seed]);`),
  esm('M-49B-14', 'js/ai/voice/voice-image-share.js', 'VS-02',
    /2 Mbps uplink with 200 ms stall must preserve PCM/, /VOICE_SHARE_TARGET_BYTES = 240_000/,
    (hit) => `VOICE_SHARE_TARGET_BYTES = (${hit}, 350_000)`),
];

async function runSingleProbe(targetId, deps = {}) {
  const probe = createTrack49bProbes(deps).find((p) => p.id === targetId);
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
  console.log(`\n=== Track 4.9B Causal Mutation Gate (${MUTATIONS.length} mutants) ===`);
  for (const probeId of [...new Set(MUTATIONS.map((m) => m.targetProbe))]) {
    const clean = await runSingleProbe(probeId);
    assert.equal(clean.status, 'PASS', `Clean baseline ${probeId} failed: ${clean.detail}`);
  }
  console.log('  BASELINE  all targeted probes PASS');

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
      { mutatableSuffixes: MUTATABLE_SUFFIXES, loadDeps: (importMut) => loadDepsForProbe(spec.targetProbe, importMut) },
    );
    assert.ok(hits >= 1, `${spec.id}: mutant had 0 execution hits`);
    assert.equal(result.status, 'FAIL', `${spec.id}: expected causal FAIL, got ${result.status} (${result.detail})`);
    assert.ok(!/TypeError|ReferenceError|SyntaxError/.test(result.detail), `${spec.id}: crash is not valid kill: ${result.detail}`);
    assert.match(result.detail, spec.reason, `${spec.id}: FAIL reason mismatch: ${result.detail}`);
    killed += 1;
    console.log(`  KILLED    ${spec.id} [${spec.targetProbe}] hits=${hits} PASS -> FAIL | ${result.detail.replace(/\s+/g, ' ').slice(0, 105)}`);
  }
  assert.equal(killed, MUTATIONS.length, `Expected ${MUTATIONS.length}/${MUTATIONS.length} killed, got ${killed}`);
  console.log(`\nok   Track 4.9B causal mutation gate (${killed}/${MUTATIONS.length} killed)`);
} finally {
  disposeMutationLoader();
}

/**
 * Track 4.12A — Behavioral Causal Mutation Gate (targeted non-equivalent mutants).
 * No gpuBusy mutant (no browser GPU inference in 4.12A). Localhost guard tested via HTTPS.
 */
import assert from 'node:assert/strict';
import { createTrack412aProbes } from './track4/probes_track412a_core.mjs';
import { disposeMutationLoader, withMutatedEsmCase } from './track4/esm_mutation_loader.mjs';
import { withBoundedTimeout } from './track4/track430_harness.mjs';

const MUTATABLE_SUFFIXES = Object.freeze([
  '/js/ai/local-loopback-adapter.js',
  '/js/ai/hybrid-router.js',
  '/js/ai/conversation-turns.js',
  '/js/ai/provider-config.js',
  '/js/ai/ai-request-policy.js',
  '/js/ai/bridge-stream-transport.js',
  '/js/ai/agent-tool-bridge.js',
  '/js/ai/ai-copilot.js',
  '/js/ai/voice/voice-coordinator.js',
  '/js/ai/voice/voice-image-share.js',
]);

async function loadMods(importMut) {
  const [lb, hr, ct, pc, rp, bt, br, vc, vis, vwr, cp] = await Promise.all([
    importMut('js/ai/local-loopback-adapter.js'),
    importMut('js/ai/hybrid-router.js'),
    importMut('js/ai/conversation-turns.js'),
    importMut('js/ai/provider-config.js'),
    importMut('js/ai/ai-request-policy.js'),
    importMut('js/ai/bridge-stream-transport.js'),
    importMut('js/ai/agent-tool-bridge.js'),
    importMut('js/ai/voice/voice-coordinator.js'),
    importMut('js/ai/voice/voice-image-share.js'),
    importMut('js/ai/voice-wake-router.js'),
    importMut('js/ai/ai-copilot.js'),
  ]);
  return {
    ...lb, ...hr, ...ct,
    validateCustomEndpointUrl: pc.validateCustomEndpointUrl,
    executeAuthorizedAiFetch: rp.executeAuthorizedAiFetch,
    createBridgeStreamTransport: bt.createBridgeStreamTransport,
    installToolCalling: br.installToolCalling,
    uninstallToolCalling: br.uninstallToolCalling,
    LiveVoiceCoordinator: vc.LiveVoiceCoordinator,
    canCoordinatorShareImage: vis.canCoordinatorShareImage,
    executeOneShotVoiceShare: vis.executeOneShotVoiceShare,
    VoiceWakeCoordinator: vwr.VoiceWakeCoordinator,
    AICopilot: cp.AICopilot,
  };
}

const esm = (id, targetFile, targetProbe, reason, anchor, replace) =>
  Object.freeze({ id, targetFile, targetProbe, reason, anchor, replace });

const MUTATIONS = [
  esm('M-412A-01', 'js/ai/conversation-turns.js', 'LAI-03',
    /Cloud messages MUST NOT leak local user turn/,
    /if \(historyScope === 'cloud' \|\| historyScope === 'local'\) \{/,
    (hit) => `if (((${hit}), false)) {`),

  esm('M-412A-02', 'js/ai/provider-config.js', 'LAI-01',
    /validateCustomEndpointUrl MUST still reject https:\/\/127\.0\.0\.1 loopback/,
    /if \(FORBIDDEN_HOST_RE\.test\(parsed\.hostname\)\) return null;/,
    (hit) => `if (((${hit}), false)) return null;`),

  esm('M-412A-03', 'js/ai/local-loopback-adapter.js', 'LAI-01',
    /Loopback validator MUST reject http:\/\/192\.168\.1\.5:11434/,
    /if \(!ALLOWED_ORIGINS\.has\(parsed\.origin\)\) return null;/,
    (hit) => `if (((${hit}), false)) return null;`),

  esm('M-412A-04', 'js/ai/local-loopback-adapter.js', 'LAI-04',
    /local_only MUST block known cloud-backed Ollama model/,
    /if \(cloudBacked\) \{/,
    (hit) => `if (((${hit}), false)) {`),

  esm('M-412A-05', 'js/ai/local-loopback-adapter.js', 'LAI-05',
    /Loopback fetch must use credentials: omit/,
    /credentials: 'omit',/,
    (hit) => `credentials: ((${hit}), 'include'),`),

  esm('M-412A-06', 'js/ai/local-loopback-adapter.js', 'LAI-05',
    /Incomplete loopback SSE must fail closed/,
    /if \(!parsed\?\.completed\) \{/,
    (hit) => `if (((${hit}), false)) {`),

  esm('M-412A-07', 'js/ai/hybrid-router.js', 'LAI-08',
    /Never fallback after streamStarted/,
    /if \(turnPlan\?\.streamStarted \|\| turnPlan\?\.toolDispatched\) return false;/,
    (hit) => `if (((${hit}), false)) return false;`),

  esm('M-412A-08', 'js/ai/ai-request-policy.js', 'LAI-07',
    /executeAuthorizedAiFetch MUST block Cloud fetch in local_only/,
    /if \(copilot\?\.isLocalOnlyMode\?\.\(\) \|\| turnPlan\?\.routeMode === 'local_only' \|\| turnPlan\?\.routeScope === 'local'\) \{/,
    (hit) => `if (((${hit}), false)) {`),

  esm('M-412A-09', 'js/ai/ai-copilot.js', 'LAI-06',
    /Local route must complete on local branch/,
    /if \(isLocalRoute\) \{/,
    (hit) => `if (((${hit}), false)) {`),

  esm('M-412A-10', 'js/ai/ai-copilot.js', 'LAI-07',
    /Switching to local_only must end active Live Voice session/,
    /this\.settings\.aiRoutingMode = mode;\n\s*if \(mode === AI_ROUTING_MODES\.LOCAL_ONLY\) \{/,
    (hit) => `this.settings.aiRoutingMode = mode;\n    if (((${hit}), false)) {`),

  esm('M-412A-11', 'js/ai/agent-tool-bridge.js', 'LAI-06',
    /toolCallingProxy MUST reject local routeScope with E_PERMISSION/,
    /if \(turnPlan\?\.routeScope === 'local'\) \{/,
    (hit) => `if (((${hit}), false)) {`),

  esm('M-412A-12', 'js/ai/local-loopback-adapter.js', 'LAI-09',
    /Normalized cloudBacked flag must survive probe/,
    /meta\.cloudBacked === true \|\|/,
    (hit) => `((${hit}), false) ||`),
  esm('M-412A-13', 'js/ai/local-loopback-adapter.js', 'LAI-09',
    /No prompt to remote alias after catalog reset/,
    /if \(isKnownCloudBackedModel\(cleanModel, entry\)\) \{/,
    (hit) => `if (((${hit}), false)) {`),
  esm('M-412A-14', 'js/ai/ai-copilot.js', 'LAI-10',
    /No cloud dispatch after removeKey/,
    /fallbackIdentity === this\._fallbackIdentity\(\)/,
    (hit) => `((${hit}), true)`),
  esm('M-412A-15', 'js/ai/local-loopback-adapter.js', 'LAI-11',
    /Local response must be complete/,
    /if \(!text\.trim\(\)\) throw makeLocalError/,
    (hit) => `if (((${hit}), false)) throw makeLocalError`),

  esm('M-412A-16', 'js/ai/ai-request-policy.js', 'LAI-14',
    /Fallback permission must be checked again after token refresh/,
    /assertCloudRoute\(\);\n  if \(isTurnAborted\(\)\) \{/,
    (hit) => `(${hit});\n  if (isTurnAborted()) {`),

  esm('M-412A-17', 'js/ai/ai-copilot.js', 'LAI-12',
    /Text fallback must not run DSL/,
    /if \(fallbackFromLocalReason && turnPlan\.routeDecision\.taskClass === 'text_qa_explain'\) \{/,
    (hit) => `if (((${hit}), false)) {`),
];

async function runSingleProbe(targetId, mods) {
  const probe = createTrack412aProbes(mods).find((p) => p.id === targetId);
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
  console.log(`\n=== Track 4.12A Behavioral Causal Mutation Gate (${MUTATIONS.length} mutants) ===`);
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
  assert.equal(killed, MUTATIONS.length);
  console.log(`\nALL ${killed}/${MUTATIONS.length} TRACK 4.12A CAUSAL MUTATIONS KILLED (0 survivor, 0 zero-hit)`);
} finally {
  disposeMutationLoader();
}

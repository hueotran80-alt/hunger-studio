/**
 * Track 4.10A — Causal Mutation Gate (12 targeted non-redundant ESM mutations).
 * Verifies baseline PASS, activation hits > 0, exact expected failure reason,
 * and never counts crashes or timeouts as killed.
 */
import assert from 'node:assert/strict';
import { createTrack410aProbes } from './track4/probes_track410a_core.mjs';
import { disposeMutationLoader, withMutatedEsmCase } from './track4/esm_mutation_loader.mjs';
import { withBoundedTimeout } from './track4/track430_harness.mjs';

const MUTATABLE_SUFFIXES = Object.freeze([
  '/js/agent/agent-inspect.js',
  '/js/ai/scene-observation-capture.js',
  '/js/ai/scene-quality-scorecard.js',
  '/js/ai/agent-observation.js',
  '/js/ai/agent-tool-bridge.js',
  '/js/ai/ai-copilot.js',
]);

async function loadMods(importMut) {
  const [sc, cap, ins, br, obs, cp] = await Promise.all([
    importMut('js/ai/scene-quality-scorecard.js'),
    importMut('js/ai/scene-observation-capture.js'),
    importMut('js/agent/agent-inspect.js'),
    importMut('js/ai/agent-tool-bridge.js'),
    importMut('js/ai/agent-observation.js'),
    importMut('js/ai/ai-copilot.js'),
  ]);
  return {
    computeSceneQualityScorecard: sc.computeSceneQualityScorecard,
    formatScorecardForPrompt: sc.formatScorecardForPrompt,
    analyzePanelPixels: cap.analyzePanelPixels,
    mapReferenceRoleToView: cap.mapReferenceRoleToView,
    createInspectTools: ins.createInspectTools,
    runToolLoop: br.runToolLoop,
    installToolCalling: br.installToolCalling,
    fitEphemeralVisionHistory: br.fitEphemeralVisionHistory,
    stripImageDataFromObservation: obs.stripImageDataFromObservation,
    extractForwardableObservationImage: obs.extractForwardableObservationImage,
    AICopilot: cp.AICopilot,
  };
}

const esm = (id, targetFile, targetProbe, reason, anchor, replace) =>
  Object.freeze({ id, targetFile, targetProbe, reason, anchor, replace });

const MUTATIONS = [
  esm('M-410A-01', 'js/agent/agent-inspect.js', 'OBS-CAP-02',
    /viewport must be restored in finally/,
    /if \(hasSavedViewport && typeof renderer\.setViewport === 'function'\) \{\n\s*renderer\.setViewport\(savedViewport\);/,
    (hit) => `if (hasSavedViewport && typeof renderer.setViewport === 'function' && (${hit}, false)) {\n        renderer.setViewport(savedViewport);`),

  esm('M-410A-02', 'js/agent/agent-inspect.js', 'OBS-CAP-02',
    /readOnlyIdentity must NOT call ids\.assign|readOnlyIdentity must NOT mutate userData\.agentId/,
    /const resolvedAgentId = targetMesh\?\.userData\?\.agentId \?\? null;/,
    (hit) => `const resolvedAgentId = (${hit}, ctx.ids.assign(targetMesh));`),

  esm('M-410A-03', 'js/agent/agent-inspect.js', 'OBS-CAP-02',
    /Public inspectSheet MUST reject internal overview_2x2 preset/,
    /const validPresets = allowInternal\n\s*\? \['sculpt_qa', 'closeup', 'turnaround', 'compare_ref', 'overview_2x2'\]\n\s*: \['sculpt_qa', 'closeup', 'turnaround', 'compare_ref'\];/,
    (hit) => `const validPresets = ((${hit}, true)) ? ['sculpt_qa', 'closeup', 'turnaround', 'compare_ref', 'overview_2x2'] : ['sculpt_qa'];`),

  esm('M-410A-04', 'js/ai/scene-quality-scorecard.js', 'OBS-SC-01',
    /FLOATING finding count must be exact 17/,
    /category: 'spatial', code: 'FLOATING', severity: 'warning', confidence: confidenceRank\(floatingObjs\),\n\s*count: spatial\.supportSummary\.floating,/,
    (hit) => `category: 'spatial', code: 'FLOATING', severity: 'warning', confidence: confidenceRank(floatingObjs),\n      count: (${hit}, Math.min(15, spatial.supportSummary.floating)),`),

  esm('M-410A-05', 'js/ai/scene-quality-scorecard.js', 'OBS-SC-01',
    /Must emit OUT_OF_FRUSTUM finding/,
    /\['out_of_frustum', 'OUT_OF_FRUSTUM', framingCounts\.outOfFrustum, 'warning'\],/,
    (hit) => `['out_of_frustum', 'OUT_OF_FRUSTUM', (${hit}, 0), 'warning'],`),

  esm('M-410A-06', 'js/ai/scene-quality-scorecard.js', 'OBS-SC-02',
    /BoxGeometry seam must NOT be flagged as definitive hole/,
    /if \(topology\.indexedOpenBoundaryEdges > 0\) \{\n\s*artisticAdvisories\.push\(\{/,
    (hit) => `if (topology.indexedOpenBoundaryEdges > 0) {\n    (${hit}); geometricFindings.push({ category: 'topology', code: 'OPEN_BOUNDARY_HOLE', severity: 'error', confidence: 'exact', count: topology.indexedOpenBoundaryEdges, items: summarizeRefs([]) });\n    artisticAdvisories.push({`),

  esm('M-410A-07', 'js/ai/agent-observation.js', 'OBS-VIS-01',
    /Must reject non-observe tool/,
    /if \(!FORWARDABLE_VISUAL_TOOLS\.has\(id\) \|\| result\?\.ok !== true\) return null;\n\s*if \(id === 'observe\.screenshot'\) \{/,
    (hit) => `if (result?.ok !== true) return null;\n  if ((${hit}, typeof result.data === 'string')) {`),

  esm('M-410A-08', 'js/ai/agent-tool-bridge.js', 'OBS-VIS-01',
    /observations must contain 0 raw base64/,
    /toolCalls\.push\(call\);\n\s*observations\.push\(safeResult\);\n\s*emit\(onEvent/,
    (hit) => `toolCalls.push(call);\n        (${hit}); observations.push(rawResult);\n        emit(onEvent`),

  esm('M-410A-09', 'js/ai/agent-tool-bridge.js', 'OBS-VIS-02',
    /must clamp to <= 6 images total/,
    /const availableSlots = Math\.max\(0, maxImages - baseImageCount\);/,
    (hit) => `const availableSlots = (${hit}, maxImages);`),

  esm('M-410A-10', 'js/ai/agent-tool-bridge.js', 'OBS-VIS-02',
    /Must drop observation image when serialized JSON would exceed 2 MiB/,
    /while \(kept\.length > 0 && measureEnvelope\(candidate\) > maxBodyBytes\) \{/,
    (hit) => `while (kept.length > 0 && (${hit}, false) && measureEnvelope(candidate) > maxBodyBytes) {`),

  esm('M-410A-11', 'js/ai/agent-tool-bridge.js', 'OBS-VIS-03',
    /\[qa_disabled\] must NOT forward image_url/,
    /const lockedVisionQa = turnPlan\?\.visualCritiqueEnabled === true;/,
    (hit) => `const lockedVisionQa = (${hit}, true);`),

  esm('M-410A-12', 'js/ai/ai-copilot.js', 'OBS-CAN-01',
    /\[clearConversationOnly\] MUST abort active Geometry-only observation signal/,
    /if \(this\._activeTurnHasImages\) this\.stopGeneration\(\);\n\s*this\._cancelActiveObservations\(\);\n\s*this\.conversationContext\.turns = \[\];/,
    (hit) => `if (this._activeTurnHasImages) this.stopGeneration();\n    (${hit});\n    this.conversationContext.turns = [];`),

  esm('M-410A-13', 'js/ai/agent-tool-bridge.js', 'OBS-PRIVACY',
    /Image forwarding mismatch: off/,
    /&& copilot\.settings\?\.visualCritique !== false/,
    (hit) => '&& (' + hit + ', true)'),

  esm('M-410A-14', 'js/ai/scene-quality-scorecard.js', 'OBS-LIMIT',
    /First mesh must respect triangle budget/,
    /if \(analyzedTriangles \+ estTris > maxTopologyTriangles\)/,
    (hit) => 'if ((' + hit + ', analyzedMeshes > 0) && analyzedTriangles + estTris > maxTopologyTriangles)'),

  esm('M-410A-15', 'js/ai/ai-copilot.js', 'OBS-PLAN',
    /Pass 2 request lost read-only policy/,
    /execPolicy: resolveCopilotExecutionPolicy\(this, \{ readOnly: true \}\), allowAutoFailover: false,/,
    (hit) => 'execPolicy: (' + hit + ', sourcePlan.execPolicy), allowAutoFailover: false,'),
];

async function runSingleProbe(targetId, mods) {
  const probe = createTrack410aProbes(mods).find((p) => p.id === targetId);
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
  console.log(`\n=== Track 4.10A Causal Mutation Gate (${MUTATIONS.length} mutants) ===`);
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
    console.log(`  KILLED    ${spec.id} [${spec.targetProbe}] hits=${hits} PASS -> FAIL | ${result.detail.replace(/\s+/g, ' ').slice(0, 110)}`);
  }

  assert.equal(killed, MUTATIONS.length, `Expected ${MUTATIONS.length}/${MUTATIONS.length} killed, got ${killed}`);
  console.log(`\nok   Track 4.10A causal mutation gate (${killed}/${MUTATIONS.length} killed)`);
} finally {
  disposeMutationLoader();
}

/**
 * Track 4.7 Focused Causal Mutation Gate (7 mutants sharing tests/track4/scene_intel_probes.mjs).
 */
import assert from 'node:assert/strict';
import { createTrack47Probes } from './track4/scene_intel_probes.mjs';
import { withMutatedEsmCase, disposeMutationLoader } from './track4/esm_mutation_loader.mjs';

const MUTATABLE_SUFFIXES = Object.freeze([
  '/js/agent/agent-api.js',
  '/js/agent/agent-manifest.js',
  '/js/ai/agent-tool-bridge.js',
  '/js/core/scene-intelligence.js',
  '/js/core/scene-bounds-math.js',
  '/js/core/scene-spatial-analysis.js',
  '/js/core/scene-geometry-narrowphase.js',
  '/js/core/scene-camera-intelligence.js',
]);

async function loadDeps(importMut) {
  const [br, intel, sp, cam] = await Promise.all([
    importMut('js/ai/agent-tool-bridge.js'),
    importMut('js/core/scene-intelligence.js'),
    importMut('js/core/scene-spatial-analysis.js'),
    importMut('js/core/scene-camera-intelligence.js'),
  ]);
  return {
    createAgent: (await importMut('js/agent/agent-api.js')).createAgent,
    installAgentOrchestrator: async (copilot, opts) => br.installToolCalling(copilot, opts),
    uninstallToolCalling: br.uninstallToolCalling,
    extractSceneGraphSnapshot: intel.extractSceneGraphSnapshot,
    analyzeSceneIntelligence: intel.analyzeSceneIntelligence,
    analyzeSceneSpatialGraph: sp.analyzeSceneSpatialGraph,
    analyzeCameraFraming: cam.analyzeCameraFraming,
  };
}

const MUTATIONS = [
  {
    id: 'M-47-01',
    targetFile: 'js/ai/agent-tool-bridge.js',
    targetProbe: 'CAT-47-01',
    reason: /Turn 2 must dynamically switch catalog to cloud\.\* domain/,
    anchor: /const turnCatalog = execPolicy\?\.readOnly\n\s*\? policyScoped\n\s*: buildToolCatalog\(\[\.\.\.policyScoped\.defs\.values\(\)\], \{[\s\S]*?liveScene: freshLiveScene,\n\s*\}\);/,
    replace: (hit) => `const turnCatalog = execPolicy?.readOnly ? policyScoped : ((${hit.replace(/^const turnCatalog = /, '')}), catalog);`,
  },
  {
    id: 'M-47-02',
    targetFile: 'js/core/scene-intelligence.js',
    targetProbe: 'RO-47-01',
    reason: /Duplicate clone must NOT steal registered owner agentId/,
    anchor: /return \{ agentId: null, idStatus: 'duplicate_conflict', conflictingAgentId: rawId \};/,
    replace: (hit) => `return ((${hit}), { agentId: rawId, idStatus: 'duplicate_conflict', conflictingAgentId: rawId });`,
  },
  {
    id: 'M-47-03',
    targetFile: 'js/core/scene-spatial-analysis.js',
    targetProbe: 'GEOM-47-01',
    reason: /Block hovering over center hole must be floating/,
    anchor: /supported: hit,/,
    replace: (hit) => `supported: ((${hit}), true),`,
  },
  {
    id: 'M-47-04',
    targetFile: 'js/core/scene-geometry-narrowphase.js',
    targetProbe: 'GEOM-47-04',
    reason: /Object embedded inside closed solid box MUST report interpenetrating/,
    anchor: /if \(solidVotes >= 4 && cavityVotes === 0 && openRays === 0\) return 'solid';/,
    replace: (hit) => `if (solidVotes >= 4 && cavityVotes === 0 && openRays === 0) return ((${hit}), 'cavity');`,
  },
  {
    id: 'M-47-05',
    targetFile: 'js/core/scene-spatial-analysis.js',
    targetProbe: 'GEOM-47-05',
    reason: /Two zero-thickness planes 1\.5 mm apart MUST be flagged coplanar_zfight_risk/,
    anchor: /const expBox = aabbIntersectionBox\(a\.aabb, b\.aabb, coplanarTol\);/,
    replace: (hit) => `const expBox = ((${hit}), aabbIntersectionBox(a.aabb, b.aabb, 0));`,
  },
  {
    id: 'M-47-06',
    targetFile: 'js/core/scene-camera-intelligence.js',
    targetProbe: 'CAM-47-01',
    reason: /Orthographic behind camera MUST be behind_camera/,
    anchor: /\} else if \(maxDepth <= 0\) \{/,
    replace: (hit) => `} else if (((${hit}), false)) {`,
  },
  {
    id: 'M-47-07',
    targetFile: 'js/core/scene-bounds-math.js',
    targetProbe: 'DIG-47-01',
    reason: /SkinnedMesh must compute live bone-transformed bounds/,
    anchor: /const live = computeSkinnedLiveBounds\(node, m, worldMatrices, stats, budget, truncationReasons\);/,
    replace: (hit) => `const live = ((${hit}), null);`,
  },
  {
    id: 'M-47-08',
    targetFile: 'js/agent/agent-manifest.js',
    targetProbe: 'CAT-47-01',
    reason: /docs.search must discover omitted tool ID/,
    anchor: /search\(query, \{ limit = 50, kind \} = \{\}\) \{/,
    replace: (hit, match) => match + ' return (' + hit + ', []);',
  },
];

async function runProbe(id, deps) {
  const probe = createTrack47Probes(deps).find((p) => p.id === id);
  assert.ok(probe, `Missing probe ${id}`);
  try {
    await probe.run();
    return { status: 'PASS', detail: 'OK' };
  } catch (err) {
    const isAssert = err instanceof assert.AssertionError || err?.code === 'ERR_ASSERTION';
    return { status: isAssert ? 'FAIL' : 'ERROR', detail: err?.message || String(err) };
  }
}

try {
  for (const m of MUTATIONS) {
    const base = await runProbe(m.targetProbe, {});
    assert.equal(base.status, 'PASS', `${m.id}: baseline failed: ${base.detail}`);
    let hits = 0;
    const res = await withMutatedEsmCase(m, async ({ deps, getActivationCount }) => {
      const r = await runProbe(m.targetProbe, deps);
      hits = getActivationCount();
      return r;
    }, { mutatableSuffixes: MUTATABLE_SUFFIXES, loadDeps });
    assert.ok(hits >= 1, `${m.id}: zero activation hits`);
    assert.equal(res.status, 'FAIL', `${m.id}: expected FAIL, got ${res.status} (${res.detail})`);
    assert.match(res.detail, m.reason, `${m.id}: unexpected kill reason "${res.detail}"`);
    console.log(`KILLED ${m.id} [${m.targetProbe}] hits=${hits} | ${res.detail.slice(0, 90)}`);
  }
} finally {
  disposeMutationLoader();
}
console.log(`\nPASS ${MUTATIONS.length}/${MUTATIONS.length} Track 4.7 causal mutants killed`);

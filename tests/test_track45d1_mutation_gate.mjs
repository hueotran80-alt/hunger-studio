#!/usr/bin/env node
/**
 * Track 4.5D-1 Focused Core-Invariant Mutation Gate (8 causal ESM mutants).
 * Verifies exact causal FAIL on target probe (no 0-hit, no survivor, no TypeError/ERROR crash).
 */
import assert from 'node:assert/strict';
import { createTrack45D1Probes } from './test_track45d1_diag_lod_col.mjs';
import { disposeMutationLoader, withMutatedEsmCase } from './track4/esm_mutation_loader.mjs';
import { withBoundedTimeout } from './track4/track430_harness.mjs';

const MUTATABLE_SUFFIXES = Object.freeze([
  '/js/core/geometry/mesh-repair.js',
  '/js/core/lod-manager.js',
  '/js/agent/agent-core.js',
  '/js/agent/agent-validators.js',
  '/js/agent/agent-diagnostics.js',
  '/js/agent/agent-api.js',
]);

async function loadMutatedDeps(importMut) {
  const [apiMod, lodMod] = await Promise.all([
    importMut('js/agent/agent-api.js'),
    importMut('js/core/lod-manager.js'),
  ]);
  return {
    createAgent: apiMod.createAgent,
    repairMeshGeometry: (await importMut('js/core/geometry/mesh-repair.js')).repairMeshGeometry,
    LODManager: lodMod.LODManager,
  };
}

function esm(id, targetFile, targetProbe, reason, anchor, replace) {
  return Object.freeze({ id, targetFile, targetProbe, reason, anchor, replace });
}

const MUTATIONS = [
  esm('M-45D1-08', 'js/core/geometry/mesh-repair.js', 'DIAG-05',
    /Weld must read original vertex representatives/,
    /triVerts = triVerts.map\(i => source\[i\]\);/,
    hit => `triVerts = triVerts.map(i => (${hit}, res.map[i]));`),
  esm(
    'M-45D1-01',
    'js/agent/agent-diagnostics.js',
    'DIAG-04',
    /Adapter assertWritable must reject readOnly before requireObject\/lookup/,
    /repairMesh: async \(reqCtx, agentId, options = \{\}\) => \{[\s\S]*?assertWritable\(reqCtx, toolId, 'mesh'\);/,
    (hit, full) => full.replace("assertWritable(reqCtx, toolId, 'mesh');", `${hit};`),
  ),
  esm(
    'M-45D1-02',
    'js/core/geometry/mesh-repair.js',
    'DIAG-01',
    /repairMesh must preserve uv1 attribute/,
    /for \(const spec of attrs\) \{/,
    (hit) => `for (const spec of attrs) { if (spec.name === 'uv1') { ${hit}; continue; }`,
  ),
  esm(
    'M-45D1-03',
    'js/core/geometry/mesh-repair.js',
    'DIAG-01',
    /geometry\.userData\.occtBrep must fail-closed with E_UNSUPPORTED/,
    /if \(typeof ud\.occtBrep === 'string' && ud\.occtBrep\.trim\(\)\.length > 0\) return true;/,
    (hit) => `if ((${hit}, typeof ud.cadMeta?.occtBrep === "string")) return true;`,
  ),
  esm(
    'M-45D1-04',
    'js/core/geometry/mesh-repair.js',
    'DIAG-01',
    /forceJs=true must report accelBackend=js/,
    /const canUseRust = !opts\.forceJs/,
    (hit) => `const canUseRust = (${hit}, true)`,
  ),
  esm(
    'M-45D1-05',
    'js/core/lod-manager.js',
    'DIAG-02',
    /setDetail must NOT dispose previous detGeoA while in Undo/,
    /const root = this\.engine\?\.sceneManager\?\.rootContainer \|\| this\.engine\?\.scene \|\| null;\n\s*const disposeReplaced = options\.disposeReplaced !== false;/,
    (hit, full) => full.replace('options.disposeReplaced !== false', `(${hit}, true)`),
  ),
  esm(
    'M-45D1-06',
    'js/core/lod-manager.js',
    'DIAG-02',
    /setMeshDetailLevel must abort when signal fires during ensureKernel/,
    /if \(options\?\.signal\?\.aborted\) \{/,
    (hit) => `if ((${hit}, false) && options?.signal?.aborted) {`,
  ),
  esm(
    'M-45D1-07',
    'js/agent/agent-core.js',
    'DIAG-03',
    /Rollback of non-explicit outer tx must revert nested collection/,
    /if \(wantCollections && !ancestor\.before\.captureCollections\) \{/,
    (hit) => `if ((${hit}, false) && wantCollections && !ancestor.before.captureCollections) {`,
  ),
];

async function runSingleProbe(targetId, deps = {}) {
  const probe = createTrack45D1Probes(deps).find((p) => p.id === targetId);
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
  for (const probe of createTrack45D1Probes()) {
    const res = await runSingleProbe(probe.id);
    assert.equal(res.status, 'PASS', `Baseline probe ${probe.id} failed: ${res.detail}`);
  }

  let killed = 0;
  for (const spec of MUTATIONS) {
    const { out, hits } = await withMutatedEsmCase(
      spec,
      async ({ deps, getActivationCount }) => {
        const res = await runSingleProbe(spec.targetProbe, deps);
        return { out: res, hits: getActivationCount() };
      },
      { mutatableSuffixes: MUTATABLE_SUFFIXES, loadDeps: loadMutatedDeps },
    );
    assert.ok(hits > 0, `${spec.id}: 0 activation hits on ${spec.targetFile}`);
    assert.equal(out.status, 'FAIL', `${spec.id}: expected causal FAIL, got ${out.status} (${out.detail})`);
    assert.match(out.detail, spec.reason, `${spec.id}: wrong kill reason: ${out.detail}`);
    killed += 1;
    console.log(`${spec.id.padEnd(10)} ${spec.targetProbe.padEnd(8)} hits=${String(hits).padEnd(2)} PASS -> FAIL | ${out.detail.slice(0, 80)}`);
  }
  console.log(`\n${killed}/${MUTATIONS.length} Track 4.5D-1 mutations killed causally (0 survivors, 0 0-hit, 0 crashes)`);
} finally {
  disposeMutationLoader();
}

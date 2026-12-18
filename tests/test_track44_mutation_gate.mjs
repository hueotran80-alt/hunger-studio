#!/usr/bin/env node
/**
 * Track 4.4 Focused Core-Invariant Mutation Gate (10 independent ESM mutations).
 * Verifies exact causal FAIL (rejecting survivor, 0-hit, TypeError/ERROR crash).
 */
import assert from 'node:assert/strict';
import { createTrack44Probes } from './test_track44_sculpt_inspect_parity.mjs';
import { disposeMutationLoader, withMutatedEsmCase } from './track4/esm_mutation_loader.mjs';
import { withBoundedTimeout } from './track4/track430_harness.mjs';

const MUTATABLE_SUFFIXES = Object.freeze([
  '/js/agent/agent-api.js',
  '/js/agent/agent-sculpt-tools.js',
  '/js/agent/agent-polypaint-tools.js',
  '/js/agent/agent-inspect.js',
  '/js/core/geometry/sculpt-clay-ops.js',
  '/js/core/geometry/sculpt-mesh-diagnostics.js',
  '/js/core/geometry/silhouette-diff.js',
  '/js/ai/copilot-runtime.js',
]);

async function load44MutatedDeps(importMut) {
  const [apiMod, inspectMod, clayMod, diagMod, silMod, rtMod] = await Promise.all([
    importMut('js/agent/agent-api.js'),
    importMut('js/agent/agent-inspect.js'),
    importMut('js/core/geometry/sculpt-clay-ops.js'),
    importMut('js/core/geometry/sculpt-mesh-diagnostics.js'),
    importMut('js/core/geometry/silhouette-diff.js'),
    importMut('js/ai/copilot-runtime.js'),
  ]);
  return {
    createAgent: apiMod.createAgent,
    inspectMod,
    clayMod,
    diagMod,
    silMod,
    runtimeInternals: rtMod.__copilotRuntimeInternals,
  };
}

function esm(id, targetFile, targetProbe, reason, anchor, replace) {
  return Object.freeze({ id, targetFile, targetProbe, reason, anchor, replace });
}

const MUTATIONS = [
  esm('M-44-01', 'js/agent/agent-sculpt-tools.js', 'SCULPT-02', /sculpt\.enter must fail closed under readOnly=true/,
    /const assertWritable = \(toolId\) => \{\n\s*if \(ctx\.execCtx\?\.readOnly\) \{\n\s*throw new AgentError\('E_PERMISSION', `readOnly context forbids \$\{toolId\}\.`, '', toolId\);\n\s*\}\n\s*\};/,
    (hit) => `const assertWritable = (toolId) => { if (ctx.execCtx?.readOnly) { (${hit}); } };`),

  esm('M-44-02', 'js/agent/agent-polypaint-tools.js', 'SCULPT-02', /paint\.projectGuideColors under readOnly=true must NOT load image before failing closed/,
    /const assertWritable = \(toolId\) => \{\n\s*if \(ctx\.execCtx\?\.readOnly\) \{\n\s*throw new AgentError\('E_PERMISSION', `readOnly context forbids \$\{toolId\}\.`, '', toolId\);\n\s*\}\n\s*\};/,
    (hit) => `const assertWritable = (toolId) => { if (ctx.execCtx?.readOnly) { (${hit}); } };`),

  esm('M-44-03', 'js/agent/agent-sculpt-tools.js', 'SCULPT-03', /sculpt\.buildClay must commit a TxManager AgentCommand with txId/,
    /return await \(ctx\.mutate \? ctx\.mutate\('Sculpt buildClay', apply, \{ txMode: 'shallow' \}\) : apply\(\)\);/,
    (hit) => `return await ((${hit}), apply());`),

  esm('M-44-04', 'js/agent/agent-sculpt-tools.js', 'SCULPT-03', /sculpt\.fuseMeshes must commit a TxManager AgentCommand with txId/,
    /return await \(ctx\.mutate \? ctx\.mutate\('Sculpt fuseMeshes', apply, \{ txMode: 'shallow' \}\) : apply\(\)\);/,
    (hit) => `return await ((${hit}), apply());`),

  esm('M-44-05', 'js/agent/agent-polypaint-tools.js', 'SCULPT-03', /paint\.curvatureTint must commit a TxManager AgentCommand with txId/,
    /return ctx\.mutate \? ctx\.mutate\('Curvature tint', apply, \{ deep: true, txMode: 'deep', targetObjects: \[mesh\] \}\) : apply\(\);/,
    (hit) => `return ((${hit}), apply());`),

  esm('M-44-06', 'js/agent/agent-polypaint-tools.js', 'SCULPT-03', /paint\.strokePaths must commit a TxManager AgentCommand with txId/,
    /return ctx\.mutate \? ctx\.mutate\('Paint stroke paths', apply, \{ deep: true, txMode: 'deep', targetObjects: \[mesh\] \}\) : apply\(\);/,
    (hit) => `return ((${hit}), apply());`),

  esm('M-44-07', 'js/agent/agent-polypaint-tools.js', 'SCULPT-03', /paint\.dirtyVertexColors must commit a TxManager AgentCommand with txId/,
    /return ctx\.mutate \? ctx\.mutate\('Dirty vertex colors', apply, \{ deep: true, txMode: 'deep', targetObjects: \[mesh\] \}\) : apply\(\);/,
    (hit) => `return ((${hit}), apply());`),

  esm('M-44-08', 'js/agent/agent-sculpt-tools.js', 'SCULPT-04', /voxelRemesh finally must exit sculptMode when it was inactive before/,
    /\} finally \{\n\s*if \(!wasActive\) \{\n\s*sculptMode\.exit\(\);\n\s*\} else if \(prevTarget && prevTarget !== mesh\) \{\n\s*sculptMode\.enter\(prevTarget\);\n\s*\}\n\s*\}/,
    (hit) => `} finally { (${hit}); }`),

  esm('M-44-09', 'js/agent/agent-inspect.js', 'SCULPT-04', /loadImageElement abort must clear img src attribute/,
    /img\.removeAttribute\?\.\('src'\);/,
    (hit) => `(${hit});`),

  esm('M-44-10', 'js/ai/copilot-runtime.js', 'SCULPT-06', /resolveLiveCommand must reject removed sculptMode\.enter with E_PERMISSION/,
    /if \(!LIVE_COMMANDS\.has\(method\)\) \{\n\s*throw runtimeError\('E_PERMISSION', `Live command is not allowed: \$\{method\}`\);\n\s*\}/,
    (hit) => `if (!LIVE_COMMANDS.has(method)) { (${hit}); return () => 'LEAK'; }`),
];

async function runSingleProbe(targetId, deps = {}) {
  const probe = createTrack44Probes(deps).find((p) => p.id === targetId);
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
      { mutatableSuffixes: MUTATABLE_SUFFIXES, loadDeps: load44MutatedDeps },
    );
    assert.ok(hits >= 1, `${spec.id}: mutant had 0 execution hits`);
    assert.equal(result.status, 'FAIL', `${spec.id}: expected causal FAIL, got ${result.status} (${result.detail})`);
    assert.ok(!/TypeError|ReferenceError|SyntaxError/.test(result.detail), `${spec.id}: crash is not valid kill: ${result.detail}`);
    assert.match(result.detail, spec.reason, `${spec.id}: FAIL reason mismatch: ${result.detail}`);
    killed += 1;
    console.log(`${spec.id}  ${spec.targetProbe}  hits=${hits} PASS -> FAIL | ${result.detail.slice(0, 110)}`);
  }

  assert.equal(killed, 10, `Expected 10/10 killed, got ${killed}`);
  console.log(`\nok   Track 4.4 core-invariant mutation gate (${killed}/${MUTATIONS.length} killed)`);
} finally {
  disposeMutationLoader();
}

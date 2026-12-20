#!/usr/bin/env node
/**
 * Track 4.5D-2 Focused Core-Invariant Mutation Gate (9 causal ESM mutants).
 * Verifies exact causal FAIL on target probe (no 0-hit, no survivor, no crash).
 */
import assert from 'node:assert/strict';
import { createTrack45D2Probes } from './test_track45d2_video_lookdev.mjs';
import { disposeMutationLoader, withMutatedEsmCase } from './track4/esm_mutation_loader.mjs';
import { withBoundedTimeout } from './track4/track430_harness.mjs';

const MUTATABLE_SUFFIXES = Object.freeze([
  '/js/render/video-export.js',
  '/js/scripting/rapid-api.js',
  '/js/core/lookdev-runtime.js',
  '/js/agent/agent-core.js',
  '/js/agent/agent-validators.js',
  '/js/agent/agent-video-lookdev.js',
  '/js/agent/agent-api.js',
]);

async function loadMutatedDeps(importMut) {
  const [apiMod, vemMod, rapidMod] = await Promise.all([
    importMut('js/agent/agent-api.js'),
    importMut('js/render/video-export.js'),
    importMut('js/scripting/rapid-api.js'),
  ]);
  return {
    createAgent: apiMod.createAgent,
    VideoExportManager: vemMod.VideoExportManager,
    acquireVideoExportLock: vemMod.acquireVideoExportLock,
    getVideoExportLockState: vemMod.getVideoExportLockState,
    createVideoAbortError: vemMod.createVideoAbortError,
    RapidStudio: rapidMod.RapidStudio,
  };
}

function esm(id, targetFile, targetProbe, reason, anchor, replace) {
  return Object.freeze({ id, targetFile, targetProbe, reason, anchor, replace });
}

const MUTATIONS = [
  esm(
    'M-45D2-01',
    'js/render/video-export.js',
    'VID-01',
    /Second VideoExportManager sharing engine MUST fail with E_BUSY/,
    /const existing = _videoExportLocks\.get\(key\);\n\s*if \(existing\) \{/,
    (hit) => `const existing = (${hit}, null); if (existing) {`,
  ),
  esm(
    'M-45D2-02',
    'js/render/video-export.js',
    'VID-01',
    /checkVideoAbort\/createVideoAbortError must preserve E_TIMEOUT code/,
    /err\.code = code;/,
    (hit) => `${hit}; err.code = 'E_CANCELLED';`,
  ),
  esm(
    'M-45D2-03',
    'js/render/video-export.js',
    'VID-01',
    /Abort during ensureInit must reject with AbortError \+ E_TIMEOUT code|Abort after ensureInit must NOT mutate timeline/,
    /function checkVideoAbort\(signal\) \{\n\s*if \(signal\?\.aborted\) throw createVideoAbortError\(signal\);\n\}/,
    (hit) => `function checkVideoAbort(signal) { if ((${hit}, false) && signal?.aborted) throw createVideoAbortError(signal); }`,
  ),
  esm(
    'M-45D2-04',
    'js/core/lookdev-runtime.js',
    'VID-02',
    /Foreign batch conflict must return E_TX_CONFLICT|both outer and inner foreign batches/i,
    /if \(idx !== -1\) sm\._batchStack\.splice\(idx, 1\);/,
    (hit) => `if (idx !== -1) { ${hit}; sm._batchStack.pop(); }`,
  ),
  esm(
    'M-45D2-05',
    'js/core/lookdev-runtime.js',
    'VID-02',
    /Partial rollback must restore exposure|Partial rollback must restore environmentStudio\.hdriEnabled/,
    /if \(beforeEnvironment\) \{\n\s*try \{ this\._applyEnvironmentState\(beforeEnvironment\); \} catch \(_\) \{\}\n\s*\}/,
    (hit) => `if ((${hit}, false) && beforeEnvironment) { try { this._applyEnvironmentState(beforeEnvironment); } catch (_) {} }`,
  ),
  esm(
    'M-45D2-06',
    'js/agent/agent-core.js',
    'VID-02',
    /Rollback of non-explicit outer tx must revert LookDev environment state/,
    /if \(wantLookDev && !ancestor\.before\.captureLookDev\) \{/,
    (hit) => `if ((${hit}, false) && wantLookDev && !ancestor.before.captureLookDev) {`,
  ),
  esm(
    'M-45D2-07',
    'js/agent/agent-video-lookdev.js',
    'VID-04',
    /Adapter assertWritable must reject readOnly before validation/,
    /render: async \(reqCtx, options = \{\}\) => \{\n\s*const toolId = 'video\.render';\n\s*try \{\n\s*assertWritable\(reqCtx, toolId, 'video'\);/,
    (hit, full) => full.replace("assertWritable(reqCtx, toolId, 'video');", `${hit};`),
  ),
  esm(
    'M-45D2-08',
    'js/agent/agent-core.js',
    'VID-02',
    // RapidStudio parents the target to its light. Only a target-only edit isolates this mutation.
    /^Undo must restore LookDev-owned light\.target position/,
    /if \(o\.userData\?\.lookdevOwned && o\.userData\?\.lookdevRole === 'target'\) return false;/,
    (hit) => `if ((${hit}, false) && o.userData?.lookdevOwned && o.userData?.lookdevRole === 'target') return false;`,
  ),
  esm(
    'M-45D2-09',
    'js/agent/agent-video-lookdev.js',
    'VID-02',
    /A failed LookDev apply must not commit/,
    /if \(!out\?\.ok\) \{/,
    (hit) => `if ((${hit}, false)) {`,
  ),
];

async function runSingleProbe(targetId, deps = {}) {
  const probe = createTrack45D2Probes(deps).find((p) => p.id === targetId);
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
  for (const probe of createTrack45D2Probes()) {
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
    console.log(`${spec.id.padEnd(10)} ${spec.targetProbe.padEnd(8)} hits=${String(hits).padEnd(2)} PASS -> FAIL | ${out.detail.slice(0, 82)}`);
  }
  console.log(`\n${killed}/${MUTATIONS.length} Track 4.5D-2 mutations killed causally (0 survivors, 0 0-hit, 0 crashes)`);
} finally {
  disposeMutationLoader();
}

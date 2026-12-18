/**
 * Track 4.3.1A2 Adversarial Mutation Gate:
 * - Verifies all 31 groups / 78 independent mutations (58 ESM + 19 Python + 1 Runner omission)
 * - Binds Python activation hits directly to the exact failing probe invocation (zero separate scenario)
 * - Runs 10 strict CLI & inventory negative checks
 * - Runs 7 gate self-failure checks (survivor, 0 hits, wrong ERROR/reason, incomplete table, runner missing mode, cross-scenario Python hit mismatch, broken TypeError M-A2-25b false-green rejection)
 */
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { AICopilot } from '../js/ai/ai-copilot.js';
import { runProbes } from './track4/probe_runner.mjs';
import { withBoundedTimeout } from './track4/track430_harness.mjs';
import { EXPECTED_TRACK431A2_INVENTORY, validateTrack431a2Inventory } from './track4/track431a2_inventory.mjs';
import { createTrack431a2Probes } from './test_track431a2_provider_config.mjs';
import { disposeMutationLoader, withMutatedEsmCase } from './track4/esm_mutation_loader.mjs';
import {
  A2_MUTATABLE_SUFFIXES,
  EXPECTED_TRACK431A2_MUTATION_COUNT,
  EXPECTED_TRACK431A2_MUTATION_GROUPS,
  buildTrack431a2Mutations,
} from './track4/mutations_track431a2_provider.mjs';

const exec = promisify(execFile);
const origFetch = globalThis.fetch;
const origWindow = globalThis.window;
const origProtoDesc = Object.getOwnPropertyDescriptor(AICopilot.prototype, '_callProxyAPI');

function validateMutationTable(mutations, expectedCount = EXPECTED_TRACK431A2_MUTATION_COUNT) {
  assert.equal(mutations.length, expectedCount, `Expected ${expectedCount} mutations, got ${mutations.length}`);
  const ids = mutations.map((m) => m.id);
  assert.equal(new Set(ids).size, ids.length, 'Duplicate mutation ID detected');
  const groups = new Set(ids.map((id) => id.slice(0, 7)));
  assert.equal(groups.size, EXPECTED_TRACK431A2_MUTATION_GROUPS, `Expected ${EXPECTED_TRACK431A2_MUTATION_GROUPS} groups, got ${groups.size}`);
  for (const spec of mutations) {
    assert.ok(['esm', 'py', 'runner'].includes(spec.kind), `Unknown mutation kind ${spec.kind}`);
    assert.equal(spec.expectedStatus, 'FAIL');
    if (spec.kind === 'py') {
      assert.ok(spec.expectedVariant, `${spec.id}: Python mutation must declare expectedVariant`);
    }
  }
}

async function runSingleProbe(targetId, deps = {}, { enforceInventory = false } = {}) {
  const { probes, modeMap } = createTrack431a2Probes(deps);
  const probe = probes.find((p) => p.id === targetId);
  assert.ok(probe, `Missing target probe "${targetId}"`);
  const report = await withBoundedTimeout(runProbes([probe], { mode: 'verify' }), 25000, `${targetId} timed out`);
  assert.equal(globalThis.fetch, origFetch, `${targetId} leaked fetch`);
  assert.equal(globalThis.window, origWindow, `${targetId} leaked window`);
  assert.deepEqual(Object.getOwnPropertyDescriptor(AICopilot.prototype, '_callProxyAPI'), origProtoDesc, `${targetId} mutated prototype`);
  assert.equal(report.total, 1);
  if (enforceInventory && report.exitCode === 0) {
    try {
      validateTrack431a2Inventory([probe], { modeMap, selectedIds: [targetId] });
    } catch (invErr) {
      return {
        ...report,
        exitCode: 1,
        results: [{ ...report.results[0], status: 'FAIL', detail: invErr.message }],
      };
    }
  }
  return report;
}

async function loadA2MutatedDeps(importMut) {
  const [copilotMod, bridgeMod, workerMod, cloudMod, policyMod] = await Promise.all([
    importMut('js/ai/ai-copilot.js'),
    importMut('js/ai/agent-tool-bridge.js'),
    importMut('cloudflare/worker.js'),
    importMut('js/cloud/cloud-client.js'),
    importMut('js/ai/ai-request-policy.js'),
  ]);
  return {
    AICopilot: copilotMod.AICopilot,
    installToolCalling: bridgeMod.installToolCalling,
    worker: workerMod.default,
    CloudClient: cloudMod.CloudClient,
    classifyUpstreamHttpError: policyMod.classifyUpstreamHttpError,
    parseClientErrorMetadata: policyMod.parseClientErrorMetadata,
  };
}

function assertPyInvocationMatchesFailure(spec, pyInvocations) {
  assert.ok(pyInvocations.length >= 1, `${spec.id}: no local_py invocation recorded during failing probe`);
  const failingInv = pyInvocations[pyInvocations.length - 1];
  assert.equal(
    failingInv.probeId,
    spec.targetProbe,
    `${spec.id}: failing Python invocation probe mismatch (${failingInv.probeId} !== ${spec.targetProbe})`,
  );
  assert.equal(failingInv.mode, 'local_py', `${spec.id}: expected mode local_py`);
  if (spec.expectedVariant) {
    assert.equal(
      failingInv.variant,
      spec.expectedVariant,
      `${spec.id}: failing Python invocation variant mismatch (actual=${failingInv.variant}, expected=${spec.expectedVariant})`,
    );
  }
  assert.ok(
    failingInv.mutationHits >= 1,
    `${spec.id}: failing invocation (${failingInv.variant}) had 0 mutation hits (cross-scenario hit rejected)`,
  );
  return failingInv.mutationHits;
}

async function verifyMutationCase(spec) {
  // 1. Clean baseline MUST pass before mutation
  const cleanBefore = await runSingleProbe(spec.targetProbe, {}, { enforceInventory: true });
  assert.equal(cleanBefore.exitCode, 0, `${spec.id} clean baseline failed: ${cleanBefore.results[0].detail}`);
  assert.equal(cleanBefore.results[0].status, 'PASS');

  // 2. Run with mutation & verify exact activation + exact assertion FAIL
  let activationCount = 0;
  let mutReport;
  if (spec.kind === 'runner') {
    mutReport = await runSingleProbe(
      spec.targetProbe,
      { skipBridgedMode: true, onModeSkipped: () => { activationCount += 1; } },
      { enforceInventory: true },
    );
  } else if (spec.kind === 'py') {
    const pyInvocations = [];
    const wrappedMut = { id: spec.id, anchor: spec.anchor, replacement: spec.replacement };
    mutReport = await runSingleProbe(spec.targetProbe, {
      pythonMutation: wrappedMut,
      onPyResult: (rec) => { pyInvocations.push(rec); },
    });
    activationCount = assertPyInvocationMatchesFailure(spec, pyInvocations);
  } else {
    mutReport = await withMutatedEsmCase(
      spec,
      async ({ deps, getActivationCount }) => {
        const rep = await runSingleProbe(spec.targetProbe, deps, { enforceInventory: true });
        activationCount = getActivationCount();
        return rep;
      },
      { mutatableSuffixes: A2_MUTATABLE_SUFFIXES, loadDeps: loadA2MutatedDeps },
    );
  }

  assert.ok(activationCount >= 1, `${spec.id}: mutation never activated (activationCount=${activationCount})`);
  const res = mutReport.results[0];
  assert.notEqual(res.status, 'ERROR', `${spec.id}: unexpected ERROR treated as non-kill: ${res.detail}`);
  assert.equal(res.status, spec.expectedStatus, `${spec.id}: expected ${spec.expectedStatus}, got ${JSON.stringify(res)}`);
  assert.equal(mutReport.exitCode, 1, `${spec.id}: surviving mutation exitCode=0`);
  assert.match(res.detail, spec.reason, `${spec.id}: detail "${res.detail}" did not match ${spec.reason}`);

  // 3. Clean baseline MUST pass after restore
  const cleanAfter = await runSingleProbe(spec.targetProbe, {}, { enforceInventory: true });
  assert.equal(cleanAfter.exitCode, 0, `${spec.id} clean-after failed`);
  assert.equal(cleanAfter.results[0].status, 'PASS');
  return { id: spec.id, target: spec.targetProbe, kind: spec.kind, activationCount, detail: res.detail };
}

const mutations = buildTrack431a2Mutations();
validateMutationTable(mutations);

try {
  for (const m of mutations) {
    const out = await verifyMutationCase(m);
    console.log(`${out.id} [${out.kind}] ${out.target} PASS -> FAIL (hits=${out.activationCount}) | ${out.detail.split('\n')[0]}`);
  }

  // 10 CLI & Inventory Negative Checks
  let cliChecks = 0;
  const cliCases = [
    [['--phase=4.3.1A2'], EXPECTED_TRACK431A2_INVENTORY.length, 0],
    [['--probe=PRV-CFG-02'], 1, 0],
    [['--probe=DOES-NOT-EXIST'], 0, 2],
    [['--phase=9.9.9'], 0, 2],
    [['--probe', 'PRV-CFG-02'], 0, 1],
    [['--unknown-flag'], 0, 1],
    [['--probe=PRV-CFG-02', '--probe=PRV-CFG-03'], 0, 1],
  ];
  for (const [args, totalExpected, codeExpected] of cliCases) {
    const cmd = ['--import', './tests/three-resolve-hooks.mjs', 'tests/test_track431a2_provider_config.mjs', ...args];
    const res = await exec(process.execPath, cmd, { timeout: 60000 }).catch((err) => {
      if (err.killed || err.signal || typeof err.code !== 'number') throw err;
      return err;
    });
    assert.equal(res.code ?? 0, codeExpected, `CLI ${args.join(' ')} exit mismatch: ${res.stderr}`);
    if (codeExpected === 0) {
      const actual = [...res.stdout.matchAll(/^PASS\s+(PRV-CFG-\d+)/gm)];
      assert.equal(actual.length, totalExpected, `CLI ${args.join(' ')} count mismatch`);
    }
    cliChecks += 1;
  }
  const { probes: fullProbes } = createTrack431a2Probes();
  assert.throws(() => validateTrack431a2Inventory(fullProbes.slice(1)), /mismatch/);
  cliChecks += 1;
  assert.throws(() => validateTrack431a2Inventory([...fullProbes, fullProbes[0]]), /Duplicate/);
  cliChecks += 1;
  const incompleteModes = new Map(EXPECTED_TRACK431A2_INVENTORY.map((e) => [e.id, e.id === 'PRV-CFG-02' ? ['raw'] : [...e.modes]]));
  assert.throws(() => validateTrack431a2Inventory(fullProbes, { modeMap: incompleteModes }), /executedModes mismatch/);
  cliChecks += 1;
  assert.equal(cliChecks, 10);

  // 6 Mutation-Gate Self-Failure Checks
  let selfChecks = 0;
  // (1) Surviving mutation rejected
  await assert.rejects(() => verifyMutationCase({
    id: 'SELF-SURVIVE', kind: 'esm', targetFile: 'js/ai/provider-config.js', targetProbe: 'PRV-CFG-02',
    expectedStatus: 'FAIL', reason: /never/,
    anchor: /export const MAX_MANAGED_KEY_ATTEMPTS = 3;/,
    replace: (hit) => `export const MAX_MANAGED_KEY_ATTEMPTS = ((${hit}), 3);`,
  }), /surviving|expected FAIL|never activated/);
  selfChecks += 1;
  // (2) Zero activation hits rejected
  await assert.rejects(() => verifyMutationCase({
    id: 'SELF-ZERO-HIT', kind: 'esm', targetFile: 'js/ai/provider-config.js', targetProbe: 'PRV-CFG-02',
    expectedStatus: 'FAIL', reason: /anything/,
    anchor: /if \(!turnCtx \|\| turnCtx\.authMode !== 'managed'\) return false;/,
    replace: (hit) => `if (!turnCtx || turnCtx.authMode !== 'managed') { if (false) (${hit}); return false; }`,
  }), /never activated/);
  selfChecks += 1;
  // (3) Unexpected ERROR treated as non-kill
  await assert.rejects(() => verifyMutationCase({
    id: 'SELF-WRONG-ERROR', kind: 'esm', targetFile: 'js/ai/ai-copilot.js', targetProbe: 'PRV-CFG-02',
    expectedStatus: 'FAIL', reason: /normalize must not hijack/,
    anchor: /this\.settings\.provider = normalizeClientProvider\(this\.settings\.provider, this\.serverCapabilities\);/,
    replace: (hit) => `(${hit}); throw new TypeError('Synthetic non-assertion crash');`,
  }), /unexpected ERROR treated as non-kill/);
  selfChecks += 1;
  // (4) Incomplete mutation table rejected
  assert.throws(() => validateMutationTable(mutations.slice(1)), new RegExp(`Expected ${EXPECTED_TRACK431A2_MUTATION_COUNT} mutations`));
  selfChecks += 1;
  // (5) Runner mode omission self-verified
  const omitted = await runSingleProbe('PRV-CFG-02', { skipBridgedMode: true }, { enforceInventory: true });
  assert.equal(omitted.exitCode, 1);
  assert.match(omitted.results[0].detail, /executedModes mismatch/);
  selfChecks += 1;
  // (6) Cross-scenario Python hit mismatch rejected (hit in scenario A cannot validate failure in scenario B)
  assert.throws(() => assertPyInvocationMatchesFailure(
    { id: 'SELF-PY-CROSS', targetProbe: 'PRV-CFG-25', expectedVariant: 'local_py_503_401' },
    [
      { probeId: 'PRV-CFG-25', mode: 'local_py', variant: 'local_py_lost', mutationHits: 2 },
      { probeId: 'PRV-CFG-25', mode: 'local_py', variant: 'local_py_503_401', mutationHits: 0 },
    ],
  ), /0 mutation hits \(cross-scenario hit rejected\)/);
  assert.throws(() => assertPyInvocationMatchesFailure(
    { id: 'SELF-PY-VARIANT', targetProbe: 'PRV-CFG-25', expectedVariant: 'local_py_503_401' },
    [{ probeId: 'PRV-CFG-25', mode: 'local_py', variant: 'local_py_lost', mutationHits: 1 }],
  ), /variant mismatch/);
  selfChecks += 1;
  // (7) Old broken M-A2-25b mutant causing TypeError on null._session.user MUST be rejected as ERROR (never false-green kill)
  await assert.rejects(() => verifyMutationCase({
    id: 'SELF-M25B-TYPEERROR', kind: 'esm', targetFile: 'js/cloud/cloud-client.js', targetProbe: 'PRV-CFG-26',
    expectedStatus: 'FAIL', reason: /stale refresh after logout must not re-sign in user/,
    anchor: /this\._sessionVersion !== expectedVersion\n\s*\|\| !this\._session/,
    replace: (hit) => `((${hit}), false)`,
  }), /unexpected ERROR treated as non-kill/);
  selfChecks += 1;
  assert.equal(selfChecks, 7);

  console.log(`\nPASS: Track 4.3.1A2 mutation gate — ${EXPECTED_TRACK431A2_MUTATION_GROUPS} groups / ${mutations.length} mutations killed + ${cliChecks} CLI/inventory + ${selfChecks} self-checks.`);
} finally {
  disposeMutationLoader();
}

/**
 * Track 4.3.1D Adversarial Mutation Gate:
 * - Verifies all 9 groups / 25 independent single-cause mutations (24 ESM + 1 runner)
 * - Runs 10 strict CLI & inventory negative checks
 * - Runs 6 gate self-failure checks (survivor, 0 hits, TypeError non-kill, incomplete table,
 *   runner missing mode, suite omission self-check)
 */
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { AICopilot } from '../js/ai/ai-copilot.js';
import { runProbes } from './track4/probe_runner.mjs';
import { withBoundedTimeout } from './track4/track430_harness.mjs';
import { EXPECTED_TRACK431D_INVENTORY, validateTrack431dInventory } from './track4/track431d_inventory.mjs';
import { createTrack431dProbes } from './test_track431d_turn_epoch.mjs';
import { disposeMutationLoader, withMutatedEsmCase } from './track4/esm_mutation_loader.mjs';
import {
  D_MUTATABLE_SUFFIXES,
  EXPECTED_TRACK431D_MUTATION_COUNT,
  EXPECTED_TRACK431D_MUTATION_GROUPS,
  buildTrack431dMutations,
} from './track4/mutations_track431d_turn_epoch.mjs';

const exec = promisify(execFile);
const origFetch = globalThis.fetch;
const origWindow = globalThis.window;
const origProtoDesc = Object.getOwnPropertyDescriptor(AICopilot.prototype, '_callProxyAPI');

function validateMutationTable(mutations, expectedCount = EXPECTED_TRACK431D_MUTATION_COUNT) {
  assert.equal(mutations.length, expectedCount, `Expected ${expectedCount} mutations, got ${mutations.length}`);
  const ids = mutations.map((m) => m.id);
  assert.equal(new Set(ids).size, ids.length, 'Duplicate mutation ID detected');
  const groups = new Set(ids.map((id) => id.slice(0, 6)));
  assert.equal(groups.size, EXPECTED_TRACK431D_MUTATION_GROUPS, `Expected ${EXPECTED_TRACK431D_MUTATION_GROUPS} groups, got ${groups.size}`);
  for (const spec of mutations) {
    assert.ok(['esm', 'runner'].includes(spec.kind), `Unknown mutation kind ${spec.kind}`);
    assert.equal(spec.expectedStatus, 'FAIL');
  }
}

async function runSingleProbe(targetId, deps = {}, { enforceInventory = false } = {}) {
  const { probes, modeMap } = createTrack431dProbes(deps);
  const probe = probes.find((p) => p.id === targetId);
  assert.ok(probe, `Missing target probe "${targetId}"`);
  const report = await withBoundedTimeout(runProbes([probe], { mode: 'verify' }), 25000, `${targetId} timed out`);
  assert.equal(globalThis.fetch, origFetch, `${targetId} leaked fetch`);
  assert.equal(globalThis.window, origWindow, `${targetId} leaked window`);
  assert.deepEqual(Object.getOwnPropertyDescriptor(AICopilot.prototype, '_callProxyAPI'), origProtoDesc, `${targetId} mutated prototype`);
  assert.equal(report.total, 1);
  if (enforceInventory && report.exitCode === 0) {
    try {
      validateTrack431dInventory([probe], { modeMap, selectedIds: [targetId] });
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

async function loadDMutatedDeps(importMut) {
  const [copilotMod, bridgeMod, policyMod, runtimeMod, agentApiMod, tcMod, mgMod] = await Promise.all([
    importMut('js/ai/ai-copilot.js'),
    importMut('js/ai/agent-tool-bridge.js'),
    importMut('js/ai/ai-request-policy.js'),
    importMut('js/ai/copilot-runtime.js'),
    importMut('js/agent/agent-api.js'),
    importMut('js/ai/turn-epoch-controller.js'),
    importMut('js/core/mutation-guard.js'),
  ]);
  return {
    AICopilot: copilotMod.AICopilot,
    installToolCalling: bridgeMod.installToolCalling,
    createAgentExecutor: bridgeMod.createAgentExecutor,
    createConfirmedDestructiveHandler: bridgeMod.createConfirmedDestructiveHandler,
    executeAuthorizedAiFetch: policyMod.executeAuthorizedAiFetch,
    CopilotRuntime: runtimeMod.CopilotRuntime,
    createAgent: agentApiMod.createAgent,
    createTurnEpochController: tcMod.createTurnEpochController,
    tryAcquireSceneWriteLeaseSync: mgMod.tryAcquireSceneWriteLeaseSync,
  };
}

async function verifyMutationCase(spec) {
  const cleanBefore = await runSingleProbe(spec.targetProbe, {}, { enforceInventory: true });
  assert.equal(cleanBefore.exitCode, 0, `${spec.id} clean baseline failed: ${cleanBefore.results[0].detail}`);
  assert.equal(cleanBefore.results[0].status, 'PASS');

  let activationCount = 0;
  let mutReport;
  if (spec.kind === 'runner') {
    mutReport = await runSingleProbe(
      spec.targetProbe,
      { skipModes: { [spec.targetProbe]: ['bridged'] }, onModeSkipped: () => { activationCount += 1; } },
      { enforceInventory: true },
    );
  } else {
    mutReport = await withMutatedEsmCase(
      spec,
      async ({ deps, getActivationCount }) => {
        const rep = await runSingleProbe(spec.targetProbe, deps, { enforceInventory: true });
        activationCount = getActivationCount();
        return rep;
      },
      { mutatableSuffixes: D_MUTATABLE_SUFFIXES, loadDeps: loadDMutatedDeps },
    );
  }

  assert.ok(activationCount >= 1, `${spec.id}: mutation never activated (hits=${activationCount})`);
  assert.equal(mutReport.exitCode, 1, `${spec.id}: mutant SURVIVED (exitCode=0)`);
  const actual = mutReport.results[0];
  assert.equal(actual.status, spec.expectedStatus, `${spec.id}: expected ${spec.expectedStatus}, got ${actual.status} (${actual.detail})`);
  assert.ok(!/TypeError|ReferenceError|SyntaxError|ERR_MODULE_NOT_FOUND/.test(actual.detail), `${spec.id}: crash/import error is not a valid kill: ${actual.detail}`);
  assert.match(actual.detail, spec.reason, `${spec.id}: unexpected kill reason "${actual.detail}"`);

  const cleanAfter = await runSingleProbe(spec.targetProbe, {}, { enforceInventory: true });
  assert.equal(cleanAfter.exitCode, 0, `${spec.id} clean-after failed: ${cleanAfter.results[0].detail}`);
  console.log(`${spec.id.padEnd(8)} ${spec.targetProbe.padEnd(10)} hits=${activationCount} PASS -> ${actual.status} | ${actual.detail.slice(0, 100)}`);
}

async function runCliCheck(args, expectedExit, label) {
  let exitCode = 0;
  let stdout = '';
  let stderr = '';
  try {
    const res = await exec(process.execPath, ['--import', './tests/three-resolve-hooks.mjs', 'tests/test_track431d_turn_epoch.mjs', ...args], {
      cwd: process.cwd(),
      timeout: 30000,
    });
    stdout = res.stdout;
    stderr = res.stderr;
  } catch (err) {
    exitCode = err.code ?? 1;
    stdout = err.stdout || '';
    stderr = err.stderr || '';
  }
  assert.equal(exitCode, expectedExit, `CLI ${label}: expected exit=${expectedExit}, got ${exitCode}\n${stdout}\n${stderr}`);
  console.log(`CLI ${label.padEnd(28)} exit=${exitCode} OK`);
}

async function runCliAndInventoryChecks() {
  // 7 strict CLI checks
  await runCliCheck(['--probe=CONC-D-04b'], 0, 'single-probe-pass');
  await runCliCheck(['--phase=4.3.1D', '--probe=CONC-D-06b'], 0, 'phase-and-probe-pass');
  await runCliCheck(['--probe=DOES-NOT-EXIST'], 2, 'unknown-probe-exit2');
  await runCliCheck(['--phase=9.9.9'], 2, 'unknown-phase-exit2');
  await runCliCheck(['--probe', 'CONC-D-04b'], 1, 'space-separated-flag-reject');
  await runCliCheck(['--unknown-flag=1'], 1, 'unknown-flag-reject');
  await runCliCheck(['--probe=CONC-D-04b', '--probe=CONC-D-06b'], 1, 'duplicate-flag-reject');

  // 3 inventory negative checks (missing ID, extra ID, missing mode)
  const { probes } = createTrack431dProbes();
  assert.throws(
    () => validateTrack431dInventory(probes.filter((p) => p.id !== 'CONC-D-01')),
    /inventory mismatch/,
    'Missing inventory ID must fail',
  );
  assert.throws(
    () => validateTrack431dInventory([...probes, { ...probes[0], id: 'CONC-D-99' }]),
    /inventory mismatch/,
    'Extra inventory ID must fail',
  );
  const badMap = new Map(EXPECTED_TRACK431D_INVENTORY.map((e) => [e.id, e.id === 'CONC-D-01' ? ['raw'] : [...e.modes]]));
  assert.throws(
    () => validateTrack431dInventory(probes, { modeMap: badMap }),
    /CONC-D-01: executedModes mismatch/,
    'Missing required mode must fail',
  );
  console.log('INVENTORY 3/3 negative checks (missing ID, extra ID, missing mode) OK');
}

async function runGateSelfFailureChecks() {
  // 1) Survivor rejected
  await assert.rejects(
    () => verifyMutationCase({
      id: 'SELF-SURV',
      kind: 'esm',
      targetFile: 'js/ai/turn-epoch-controller.js',
      targetProbe: 'CONC-D-04b',
      expectedStatus: 'FAIL',
      reason: /anything/,
      anchor: /const epoch = \+\+nextEpoch;/,
      replace: (hit) => `(${hit}); const epoch = ++nextEpoch;`,
    }),
    /mutant SURVIVED/,
  );
  // 2) Zero-hit mutation rejected
  await assert.rejects(
    () => verifyMutationCase({
      id: 'SELF-0HIT',
      kind: 'esm',
      targetFile: 'js/ai/turn-epoch-controller.js',
      targetProbe: 'CONC-D-04b',
      expectedStatus: 'FAIL',
      reason: /anything/,
      anchor: /if \(activeTurn !== null\) return null;/,
      replace: (hit) => `if (activeTurn !== null) { (${hit}); return null; }`,
    }),
    /never activated|SURVIVED/,
  );
  // 3) TypeError / ERROR rejected as non-kill
  await assert.rejects(
    () => verifyMutationCase({
      id: 'SELF-TYPEERR',
      kind: 'esm',
      targetFile: 'js/ai/turn-epoch-controller.js',
      targetProbe: 'CONC-D-04b',
      expectedStatus: 'FAIL',
      reason: /anything/,
      anchor: /const epoch = \+\+nextEpoch;/,
      replace: (hit) => `(${hit}); throw new TypeError('synthetic_crash');`,
    }),
    /expected FAIL, got ERROR/,
  );
  // 4) Incomplete table rejected
  const full = buildTrack431dMutations();
  assert.throws(() => validateMutationTable(full.slice(0, -1)), new RegExp(`Expected ${EXPECTED_TRACK431D_MUTATION_COUNT} mutations`));
  // 5) Missing runner mode self-check
  const omitted = await runSingleProbe('CONC-D-01', { skipModes: { 'CONC-D-01': ['raw'] } }, { enforceInventory: true });
  assert.equal(omitted.exitCode, 1);
  assert.match(omitted.results[0].detail, /executedModes mismatch/);
  // 6) Suite omission self-check (dropping an inventory entry from probes must fail)
  const { probes } = createTrack431dProbes();
  assert.throws(() => validateTrack431dInventory(probes.slice(1)), /inventory mismatch/);
  console.log('SELF-CHECKS 6/6 (survivor, 0-hit, TypeError non-kill, table size, runner mode, suite omission) OK');
}

async function main() {
  const mutations = buildTrack431dMutations();
  validateMutationTable(mutations);
  try {
    for (const spec of mutations) {
      await verifyMutationCase(spec);
    }
    await runCliAndInventoryChecks();
    await runGateSelfFailureChecks();
  } finally {
    disposeMutationLoader();
  }
  console.log(`\nok   Track 4.3.1D adversarial mutation gate (${EXPECTED_TRACK431D_MUTATION_GROUPS} groups, ${mutations.length} cases + 10 CLI/inventory + 6 self-checks)`);
}

await main();

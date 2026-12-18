/**
 * Track 4.3.1A1 Adversarial ESM Mutation Gate:
 * - Verifies all 14 groups / 41 independent mutation cases (40 ESM production + 1 runner mode omission)
 * - Runs 11 CLI & inventory negative checks
 * - Runs 4 gate self-failure checks (survivor, unactivated, wrong ERROR failure, incomplete table)
 */
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { AICopilot } from '../js/ai/ai-copilot.js';
import { runProbes } from './track4/probe_runner.mjs';
import { parseTrack430Cli, validateTrack430Inventory, withBoundedTimeout } from './track4/track430_harness.mjs';
import { EXPECTED_TRACK431A1_INVENTORY, validateTrack431a1Inventory } from './track4/track431a1_inventory.mjs';
import { createTrack431a1Probes } from './test_track431a1_turn_integrity.mjs';
import { disposeMutationLoader, withMutatedEsmCase } from './track4/esm_mutation_loader.mjs';
import {
  EXPECTED_TRACK431A1_MUTATION_COUNT,
  EXPECTED_TRACK431A1_MUTATION_GROUPS,
  buildTrack431a1Mutations,
} from './track4/mutations_track431a1_turns.mjs';

const exec = promisify(execFile);
const origFetch = globalThis.fetch;
const origWindow = globalThis.window;
const origProtoDesc = Object.getOwnPropertyDescriptor(AICopilot.prototype, '_callProxyAPI');

function validateMutationTable(mutations, expectedCount = EXPECTED_TRACK431A1_MUTATION_COUNT) {
  assert.equal(mutations.length, expectedCount, `Expected ${expectedCount} mutations, got ${mutations.length}`);
  const ids = mutations.map((m) => m.id);
  assert.equal(new Set(ids).size, ids.length, 'Duplicate mutation ID detected');
  const suffixes = ['abc','ab','ab','ab','abcd','a','abcde','ab','a','abcdef','ab','abc','abcdefg','a'];
  assert.equal(suffixes.length, EXPECTED_TRACK431A1_MUTATION_GROUPS);
  const expected = suffixes.flatMap((letters, i) => [...letters].map(letter =>
    'M-A1-' + String(i+1).padStart(2, '0') + letter));
  assert.deepEqual([...ids].sort(), expected, 'Mutation ID drift');
  for (const spec of mutations) {
    assert.equal(spec.kind, spec.id === 'M-A1-14a' ? 'runner' : 'esm');
    assert.equal(spec.expectedStatus, 'FAIL');
  }
}

async function runSingleProbe(targetId, deps) {
  const probes = createTrack431a1Probes(deps);
  const probe = probes.find((p) => p.id === targetId);
  assert.ok(probe, `Missing target probe "${targetId}"`);
  const report = await withBoundedTimeout(runProbes([probe]), 10000, `${targetId} timed out`);
  assert.equal(globalThis.fetch, origFetch, `${targetId} leaked fetch`);
  assert.equal(globalThis.window, origWindow, `${targetId} leaked window`);
  assert.deepEqual(Object.getOwnPropertyDescriptor(AICopilot.prototype, '_callProxyAPI'), origProtoDesc, `${targetId} mutated prototype`);
  assert.equal(report.total, 1);
  return report;
}

async function verifyMutationCase(spec) {
  // 1. Clean baseline MUST pass before mutation
  const cleanBefore = await runSingleProbe(spec.targetProbe, {});
  assert.equal(cleanBefore.exitCode, 0, `${spec.id} clean baseline failed`);
  assert.equal(cleanBefore.results[0].status, 'PASS', `${spec.id} clean baseline not PASS`);

  // 2. Run with mutation & verify exact activation + exact assertion FAIL
  let activationCount = 0;
  let mutReport;
  if (spec.kind === 'runner') {
    mutReport = await runSingleProbe(spec.targetProbe, {
      skipBridgedMode: true,
      onModeSkipped: () => { activationCount += 1; },
    });
  } else {
    mutReport = await withMutatedEsmCase(spec, async ({ deps, getActivationCount }) => {
      const rep = await runSingleProbe(spec.targetProbe, deps);
      activationCount = getActivationCount();
      return rep;
    });
  }

  assert.ok(activationCount >= 1, `${spec.id}: mutation never activated (activationCount=${activationCount})`);
  const res = mutReport.results[0];
  assert.notEqual(res.status, 'ERROR', `${spec.id}: unexpected ERROR treated as non-kill: ${res.detail}`);
  assert.equal(res.status, spec.expectedStatus, `${spec.id}: expected ${spec.expectedStatus}, got ${JSON.stringify(res)}`);
  assert.equal(mutReport.exitCode, 1, `${spec.id}: surviving mutation exitCode=0`);
  assert.match(res.detail, spec.reason, `${spec.id}: detail "${res.detail}" did not match ${spec.reason}`);

  // 3. Clean baseline MUST pass after restore
  const cleanAfter = await runSingleProbe(spec.targetProbe, {});
  assert.equal(cleanAfter.exitCode, 0, `${spec.id} clean-after failed`);
  assert.equal(cleanAfter.results[0].status, 'PASS', `${spec.id} clean-after not PASS`);
  return { id: spec.id, target: spec.targetProbe, activationCount, detail: res.detail };
}

const mutations = buildTrack431a1Mutations();
validateMutationTable(mutations);

try {
  for (const m of mutations) {
    const out = await verifyMutationCase(m);
    console.log(`${out.id} ${out.target} PASS -> FAIL (hits=${out.activationCount}) | ${out.detail}`);
  }

  // 11 CLI & Inventory Negative Checks
  let cliChecks = 0;
  const cliCases = [
    [['--phase=4.3.1A1'], 32, 0],
    [['--probe=DUP-TURN-01a'], 1, 0],
    [['--probe=DOES-NOT-EXIST'], 0, 2],
    [['--phase=9.9.9'], 0, 2],
    [['--probe', 'DUP-TURN-01a'], 0, 1],
    [['--unknown-flag'], 0, 1],
    [['--probe=DUP-TURN-01a', '--probe=DUP-TURN-02'], 0, 1],
  ];
  for (const [args, totalExpected, codeExpected] of cliCases) {
    const cmd = ['--import', './tests/three-resolve-hooks.mjs', 'tests/test_track431a1_turn_integrity.mjs', ...args];
    const res = await exec(process.execPath, cmd, { timeout: 30000 }).catch((err) => {
      if (err.killed || err.signal || typeof err.code !== 'number') throw err;
      return err;
    });
    assert.equal(res.code ?? 0, codeExpected, `CLI ${args.join(' ')} exit mismatch: ${res.stderr}`);
    if (codeExpected === 0) {
      const actual = [...res.stdout.matchAll(/^PASS\s+(\S+) \[/gm)];
      assert.ok(res.stdout.includes(totalExpected === 1 ? 'MODES=2 (http=2, unit=0)' : 'MODES=51 (http=48, unit=3)'));
      assert.equal(actual.length, totalExpected, `CLI ${args.join(' ')} count mismatch`);
    } else if (codeExpected === 1) {
      assert.match(res.stderr, /Invalid Track 4\.3\.0 option|Duplicate option/);
    }
    cliChecks += 1;
  }

  const baseProbes = createTrack431a1Probes();
  assert.throws(() => validateTrack430Inventory({
    suite: 'turns', probes: baseProbes.filter((p) => p.id !== 'DUP-TURN-10c'), expectedInventory: EXPECTED_TRACK431A1_INVENTORY,
  }), /Missing expected inventory ID.*DUP-TURN-10c/);
  assert.throws(() => validateTrack430Inventory({
    suite: 'turns', probes: [...baseProbes, baseProbes[0]], expectedInventory: EXPECTED_TRACK431A1_INVENTORY,
  }), /Duplicate inventory ID.*DUP-TURN-01a/);
  assert.throws(() => validateTrack430Inventory({
    suite: 'turns', probes: [...baseProbes, { ...baseProbes[0], id: 'EXTRA-99' }], expectedInventory: EXPECTED_TRACK431A1_INVENTORY,
  }), /Unexpected inventory ID.*EXTRA-99/);
  assert.throws(() => validateTrack431a1Inventory({
    probes: baseProbes.map((p) => (p.id === 'DUP-TURN-01a' ? { ...p, requiredModes: ['raw'] } : p)),
  }), /Inventory metadata drift for DUP-TURN-01a\.requiredModes/);
  cliChecks += 4;
  assert.equal(cliChecks, 11);

  // 4 Gate Self-Failure Checks (prove gate rejects silent failures / incomplete suites)
  let selfChecks = 0;
  await assert.rejects(() => verifyMutationCase({
    id: 'SELF-SURVIVE', kind: 'esm', targetFile: 'js/ai/conversation-turns.js', targetProbe: 'DUP-TURN-10c',
    expectedStatus: 'FAIL', reason: /.*/,
    anchor: /export function createPendingUserTurn\(text\) \{/,
    replace: (hit) => `export function createPendingUserTurn(text) { (${hit});`,
  }), /SELF-SURVIVE: expected FAIL, got/);
  selfChecks += 1;

  await assert.rejects(() => verifyMutationCase({
    id: 'SELF-UNACTIVATED', kind: 'esm', targetFile: 'js/ai/conversation-turns.js', targetProbe: 'DUP-TURN-10c',
    expectedStatus: 'FAIL', reason: /.*/,
    anchor: /if \(!conversationContext \|\| !Array\.isArray\(conversationContext\.turns\)\) return false;/,
    replace: (hit) => `if (!conversationContext || !Array.isArray(conversationContext.turns)) { (${hit}); return false; }`,
  }), /SELF-UNACTIVATED: mutation never activated/);
  selfChecks += 1;

  await assert.rejects(() => verifyMutationCase({
    id: 'SELF-WRONG-ERROR', kind: 'esm', targetFile: 'js/ai/conversation-turns.js', targetProbe: 'DUP-TURN-10c',
    expectedStatus: 'FAIL', reason: /double-commit must return false/,
    anchor: /conversationContext\.turns\.push\(userEntry, assistantEntry\);/,
    replace: (hit) => `(${hit}); throw new TypeError('synthetic_typeerror_not_kill');`,
  }), /SELF-WRONG-ERROR: unexpected ERROR treated as non-kill/);
  selfChecks += 1;

  assert.throws(() => validateMutationTable(mutations.slice(0, -1)), /Expected 41 mutations, got 40/);
  selfChecks += 1;
  assert.equal(selfChecks, 4);

  // Also ensure parseTrack430Cli rejects invalid args identically
  assert.throws(() => parseTrack430Cli(['--unknown']), /Invalid Track 4\.3\.0 option/);

  console.log(
    `ok   Track 4.3.1A1 adversarial mutation gate (${EXPECTED_TRACK431A1_MUTATION_GROUPS} groups, ` +
    `${mutations.length} cases + ${cliChecks} CLI/inventory checks + ${selfChecks} self-failure checks, clean fetch/window/proto)`,
  );
} finally {
  disposeMutationLoader();
}

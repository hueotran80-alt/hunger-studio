/**
 * Track 4.3.1C Adversarial Mutation Gate:
 * - Verifies all 15 groups / 58 independent mutations across ESM, Python and the runner
 * - Binds Python activation hits directly to the exact failing probe invocation
 * - Runs 10 strict CLI & inventory negative checks
 * - Runs 7 gate self-failure checks (survivor, 0 hits, TypeError non-kill, incomplete table,
 *   runner missing mode, suite omission self-check, Python cross-scenario hit rejection)
 */
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { AICopilot } from '../js/ai/ai-copilot.js';
import { runProbes } from './track4/probe_runner.mjs';
import { withBoundedTimeout } from './track4/track430_harness.mjs';
import { EXPECTED_TRACK431C_INVENTORY, validateTrack431cInventory } from './track4/track431c_inventory.mjs';
import { createTrack431cProbes } from './test_track431c_anthropic_bridged_sse.mjs';
import { disposeMutationLoader, withMutatedEsmCase } from './track4/esm_mutation_loader.mjs';
import {
  C_MUTATABLE_SUFFIXES,
  EXPECTED_TRACK431C_MUTATION_COUNT,
  EXPECTED_TRACK431C_MUTATION_GROUPS,
  buildTrack431cMutations,
} from './track4/mutations_track431c_anthropic.mjs';

const exec = promisify(execFile);
const origFetch = globalThis.fetch;
const origWindow = globalThis.window;
const origProtoDesc = Object.getOwnPropertyDescriptor(AICopilot.prototype, '_callProxyAPI');

function validateMutationTable(mutations, expectedCount = EXPECTED_TRACK431C_MUTATION_COUNT) {
  assert.equal(mutations.length, expectedCount, `Expected ${expectedCount} mutations, got ${mutations.length}`);
  const ids = mutations.map((m) => m.id);
  assert.equal(new Set(ids).size, ids.length, 'Duplicate mutation ID detected');
  const groups = new Set(ids.map((id) => id.slice(0, 6)));
  assert.equal(groups.size, EXPECTED_TRACK431C_MUTATION_GROUPS, `Expected ${EXPECTED_TRACK431C_MUTATION_GROUPS} groups, got ${groups.size}`);
  for (const spec of mutations) {
    assert.ok(['esm', 'py', 'runner'].includes(spec.kind), `Unknown mutation kind ${spec.kind}`);
    assert.equal(spec.expectedStatus, 'FAIL');
    if (spec.kind === 'py') {
      assert.ok(spec.expectedVariant, `${spec.id}: Python mutation must declare expectedVariant`);
    }
  }
}

async function runSingleProbe(targetId, deps = {}, { enforceInventory = false } = {}) {
  const { probes, modeMap } = createTrack431cProbes(deps);
  const probe = probes.find((p) => p.id === targetId);
  assert.ok(probe, `Missing target probe "${targetId}"`);
  const report = await withBoundedTimeout(runProbes([probe], { mode: 'verify' }), 25000, `${targetId} timed out`);
  assert.equal(globalThis.fetch, origFetch, `${targetId} leaked fetch`);
  assert.equal(globalThis.window, origWindow, `${targetId} leaked window`);
  assert.deepEqual(Object.getOwnPropertyDescriptor(AICopilot.prototype, '_callProxyAPI'), origProtoDesc, `${targetId} mutated prototype`);
  assert.equal(report.total, 1);
  if (enforceInventory && report.exitCode === 0) {
    try {
      validateTrack431cInventory([probe], { modeMap, selectedIds: [targetId] });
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

async function loadCMutatedDeps(importMut) {
  const [parserMod, redactorMod, transportMod, copilotMod, bridgeMod, policyMod, workerMod] = await Promise.all([
    importMut('js/ai/sse-stream-parser.js'),
    importMut('js/ai/secret-stream-redactor.js'),
    importMut('js/ai/bridge-stream-transport.js'),
    importMut('js/ai/ai-copilot.js'),
    importMut('js/ai/agent-tool-bridge.js'),
    importMut('js/ai/ai-request-policy.js'),
    importMut('cloudflare/worker.js'),
  ]);
  return {
    parseOpenAiSseStream: parserMod.parseOpenAiSseStream,
    redactJsonValue: redactorMod.redactJsonValue,
    validateNonStreamJsonResponse: transportMod.validateNonStreamJsonResponse,
    AICopilot: copilotMod.AICopilot,
    installToolCalling: bridgeMod.installToolCalling,
    uninstallToolCalling: bridgeMod.uninstallToolCalling,
    createAgentExecutor: bridgeMod.createAgentExecutor,
    classifyUpstreamHttpError: policyMod.classifyUpstreamHttpError,
    worker: workerMod.default,
  };
}

function assertPyInvocationMatchesFailure(spec, pyInvocations) {
  assert.ok(pyInvocations.length >= 1, `${spec.id}: no local_py invocation recorded during failing probe`);
  const failingInv = pyInvocations[pyInvocations.length - 1];
  assert.equal(failingInv.probeId, spec.targetProbe, `${spec.id}: failing Python invocation probe mismatch`);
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
  const cleanBefore = await runSingleProbe(spec.targetProbe, {}, { enforceInventory: true });
  assert.equal(cleanBefore.exitCode, 0, `${spec.id} clean baseline failed: ${cleanBefore.results[0].detail}`);
  assert.equal(cleanBefore.results[0].status, 'PASS');

  let activationCount = 0;
  let mutReport;
  if (spec.kind === 'runner') {
    mutReport = await runSingleProbe(
      spec.targetProbe,
      { skipEdgeMode: true, onModeSkipped: () => { activationCount += 1; } },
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
      { mutatableSuffixes: C_MUTATABLE_SUFFIXES, loadDeps: loadCMutatedDeps },
    );
  }

  assert.ok(activationCount >= 1, `${spec.id}: mutation never activated (activationCount=${activationCount})`);
  const res = mutReport.results[0];
  assert.notEqual(res.status, 'ERROR', `${spec.id}: unexpected ERROR treated as non-kill: ${res.detail}`);
  assert.equal(res.status, spec.expectedStatus, `${spec.id}: expected ${spec.expectedStatus}, got ${JSON.stringify(res)}`);
  assert.equal(mutReport.exitCode, 1, `${spec.id}: surviving mutation exitCode=0`);
  assert.match(res.detail, spec.reason, `${spec.id}: detail "${res.detail}" did not match ${spec.reason}`);

  const cleanAfter = await runSingleProbe(spec.targetProbe, {}, { enforceInventory: true });
  assert.equal(cleanAfter.exitCode, 0, `${spec.id} clean-after failed`);
  assert.equal(cleanAfter.results[0].status, 'PASS');
  return { id: spec.id, target: spec.targetProbe, kind: spec.kind, activationCount, detail: res.detail };
}

const mutations = buildTrack431cMutations();
validateMutationTable(mutations);

try {
  for (const m of mutations) {
    const out = await verifyMutationCase(m);
    console.log(`${out.id} [${out.kind}] ${out.target} PASS -> FAIL (hits=${out.activationCount}) | ${out.detail.split('\n')[0]}`);
  }

  // 10 CLI & Inventory Negative Checks
  let cliChecks = 0;
  const cliCases = [
    [['--phase=4.3.1C'], EXPECTED_TRACK431C_INVENTORY.length, 0],
    [['--probe=ANT-04'], 1, 0],
    [['--probe=DOES-NOT-EXIST'], 0, 2],
    [['--phase=9.9.9'], 0, 2],
    [['--probe', 'ANT-04'], 0, 1],
    [['--unknown-flag'], 0, 1],
    [['--probe=ANT-04', '--probe=ANT-05'], 0, 1],
  ];
  for (const [args, totalExpected, codeExpected] of cliCases) {
    const cmd = ['--import', './tests/three-resolve-hooks.mjs', 'tests/test_track431c_anthropic_bridged_sse.mjs', ...args];
    const res = await exec(process.execPath, cmd, { timeout: 60000 }).catch((err) => {
      if (err.killed || err.signal || typeof err.code !== 'number') throw err;
      return err;
    });
    assert.equal(res.code ?? 0, codeExpected, `CLI ${args.join(' ')} exit mismatch: ${res.stderr}`);
    if (codeExpected === 0) {
      const actual = [...res.stdout.matchAll(/^PASS\s+(ANT-\d+)/gm)];
      assert.equal(actual.length, totalExpected, `CLI ${args.join(' ')} count mismatch`);
    }
    cliChecks += 1;
  }
  const { probes: fullProbes } = createTrack431cProbes();
  assert.throws(() => validateTrack431cInventory(fullProbes.slice(1)), /mismatch/);
  cliChecks += 1;
  assert.throws(() => validateTrack431cInventory([...fullProbes, fullProbes[0]]), /Duplicate/);
  cliChecks += 1;
  const incompleteModes = new Map(EXPECTED_TRACK431C_INVENTORY.map((e) => [e.id, e.id === 'ANT-01' ? ['local_py'] : [...e.modes]]));
  assert.throws(() => validateTrack431cInventory(fullProbes, { modeMap: incompleteModes }), /executedModes mismatch/);
  cliChecks += 1;
  assert.equal(cliChecks, 10);

  // 7 Mutation-Gate Self-Failure Checks (including suite omission self-check)
  let selfChecks = 0;
  await assert.rejects(() => verifyMutationCase({
    id: 'SELF-SURVIVE', kind: 'esm', targetFile: 'js/ai/anthropic-adapter.js', targetProbe: 'ANT-01',
    expectedStatus: 'FAIL', reason: /never/,
    anchor: /export const ANTHROPIC_API_VERSION = '2023-06-01';/,
    replace: (hit) => `export const ANTHROPIC_API_VERSION = ((${hit}), '2023-06-01');`,
  }), /surviving|expected FAIL|never activated/);
  selfChecks += 1;

  await assert.rejects(() => verifyMutationCase({
    id: 'SELF-ZERO-HIT', kind: 'esm', targetFile: 'js/ai/anthropic-adapter.js', targetProbe: 'ANT-01',
    expectedStatus: 'FAIL', reason: /anything/,
    anchor: /if \(!imgBlock\) \{/,
    replace: (hit) => `if (!imgBlock) { if (false) (${hit});`,
  }), /never activated/);
  selfChecks += 1;

  await assert.rejects(() => verifyMutationCase({
    id: 'SELF-WRONG-ERROR', kind: 'esm', targetFile: 'js/ai/sse-anthropic-events.js', targetProbe: 'ANT-04',
    expectedStatus: 'FAIL', reason: /E_SSE_PROTOCOL_MISMATCH/,
    anchor: /if \(evType === 'ping'\) return \{ sawDone: false \};/,
    replace: (hit) => `(${hit}); throw new TypeError('Synthetic non-assertion crash');`,
  }), /unexpected ERROR treated as non-kill/);
  selfChecks += 1;

  assert.throws(() => validateMutationTable(mutations.slice(1)), new RegExp(`Expected ${EXPECTED_TRACK431C_MUTATION_COUNT} mutations`));
  selfChecks += 1;

  const omitted = await runSingleProbe('ANT-01', { skipEdgeMode: true }, { enforceInventory: true });
  assert.equal(omitted.exitCode, 1);
  assert.match(omitted.results[0].detail, /executedModes mismatch/);
  selfChecks += 1;

  // Suite omission self-check: omitting a probe from the full suite must fail inventory validation
  assert.throws(() => validateTrack431cInventory(fullProbes.filter((p) => p.id !== 'ANT-12')), /mismatch/);
  selfChecks += 1;

  assert.throws(() => assertPyInvocationMatchesFailure(
    { id: 'SELF-PY-CROSS', targetProbe: 'ANT-05', expectedVariant: 'local_py_cross_event_redaction' },
    [
      { probeId: 'ANT-01', mode: 'local_py', variant: 'local_py_anthropic_happy', mutationHits: 2 },
      { probeId: 'ANT-05', mode: 'local_py', variant: 'local_py_cross_event_redaction', mutationHits: 0 },
    ],
  ), /0 mutation hits \(cross-scenario hit rejected\)/);
  assert.throws(() => assertPyInvocationMatchesFailure(
    { id: 'SELF-PY-VARIANT', targetProbe: 'ANT-05', expectedVariant: 'local_py_cross_event_redaction' },
    [{ probeId: 'ANT-05', mode: 'local_py', variant: 'local_py_anthropic_happy', mutationHits: 1 }],
  ), /variant mismatch/);
  selfChecks += 1;
  assert.equal(selfChecks, 7);

  console.log(`\nPASS: Track 4.3.1C mutation gate — ${EXPECTED_TRACK431C_MUTATION_GROUPS} groups / ${mutations.length} mutations killed + ${cliChecks} CLI/inventory + ${selfChecks} self-checks.`);
} finally {
  disposeMutationLoader();
}

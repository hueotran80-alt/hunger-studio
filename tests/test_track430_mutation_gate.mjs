/**
 * Track 4.3.0.1 Adversarial Mutation Gate (M01-M20 + CLI-01..06).
 * Proves baseline unmutated targets stay green/expected-red and every injected defect fails for its exact reason.
 */
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { buildSseMutations } from './track4/track430_mutations_sse.mjs';
import { buildChatMutations } from './track4/track430_mutations_chat.mjs';

const execFileAsync = promisify(execFile);

async function runCliSubprocess(scriptPath, args = []) {
  try {
    const { stdout, stderr } = await execFileAsync(
      process.execPath,
      ['--import', './tests/three-resolve-hooks.mjs', scriptPath, ...args],
      { cwd: process.cwd(), timeout: 15000 },
    );
    return { exitCode: 0, stdout, stderr };
  } catch (err) {
    return {
      exitCode: typeof err.code === 'number' ? err.code : 1,
      stdout: err.stdout || '',
      stderr: err.stderr || err.message || '',
    };
  }
}

const origFetch = globalThis.fetch;
const origWindow = globalThis.window;

const mutations = [...buildSseMutations(), ...buildChatMutations()];
const rows = [];

for (const m of mutations) {
  const baseRep = await m.runBaseline();
  assert.equal(baseRep.exitCode, 0, `Baseline pre-check failed for ${m.id}: ${JSON.stringify(baseRep.results)}`);

  const mutRep = await m.runMutated();
  assert.equal(mutRep.exitCode, m.expectedExitCode, `${m.id}: expected exitCode=${m.expectedExitCode}, got ${mutRep.exitCode}`);

  const statuses = mutRep.results.map((r) => r.status).join(' / ');
  const details = mutRep.results.map((r) => r.detail).join(' | ');
  assert.match(details, m.reasonCheck, `${m.id}: failure detail "${details}" did not match ${m.reasonCheck}`);

  rows.push({
    id: m.id,
    target: m.targetProbe,
    baseline: m.expectedBaselineStatus,
    mutated: statuses,
    reason: details.slice(0, 72),
    exitCode: mutRep.exitCode,
  });
}

// CLI-01..06 subprocess verification using exact parseCliArgs `--phase=` / `--probe=` syntax.
const cliChecks = [
  {
    id: 'CLI-01',
    script: 'tests/test_track430_sse_characterization.mjs',
    args: ['--phase=4.3.0'],
    expectedExit: 0,
    expectedSummary: /total=24 PASS=12 EXPECTED_RED=12 FAIL=0 UNEXPECTED_PASS=0 ERROR=0/,
  },
  {
    id: 'CLI-02',
    script: 'tests/test_track430_sse_characterization.mjs',
    args: ['--probe=SSE-FRM-01'],
    expectedExit: 0,
    expectedSummary: /total=1 PASS=1 EXPECTED_RED=0/,
    expectedIdLine: /^PASS\s+SSE-FRM-01 /m,
  },
  {
    id: 'CLI-03',
    script: 'tests/test_track430_sse_characterization.mjs',
    args: ['--probe=DOES-NOT-EXIST'],
    expectedNonZero: true,
    expectedSummary: /total=0/,
  },
  {
    id: 'CLI-04',
    script: 'tests/test_track430_chat_isolation.mjs',
    args: ['--phase=4.3.0'],
    expectedExit: 0,
    expectedSummary: /total=11 PASS=7 EXPECTED_RED=4 FAIL=0 UNEXPECTED_PASS=0 ERROR=0/,
  },
  {
    id: 'CLI-05',
    script: 'tests/test_track430_chat_isolation.mjs',
    args: ['--probe=CHAT-SSE-01'],
    expectedExit: 0,
    expectedSummary: /total=1 PASS=1 EXPECTED_RED=0/,
    expectedIdLine: /^PASS\s+CHAT-SSE-01 /m,
  },
  {
    id: 'CLI-06',
    script: 'tests/test_track430_chat_isolation.mjs',
    args: ['--probe=DOES-NOT-EXIST'],
    expectedNonZero: true,
    expectedSummary: /total=0/,
  },
];

for (const c of cliChecks) {
  const res = await runCliSubprocess(c.script, c.args);
  if (c.expectedNonZero) {
    assert.notEqual(res.exitCode, 0, `${c.id}: expected non-zero exit code, got 0`);
  } else {
    assert.equal(res.exitCode, c.expectedExit, `${c.id}: expected exit ${c.expectedExit}, got ${res.exitCode}\n${res.stderr}`);
  }
  assert.match(res.stdout, c.expectedSummary, `${c.id}: unexpected stdout summary:\n${res.stdout}`);
  if (c.expectedIdLine) {
    assert.match(res.stdout, c.expectedIdLine, `${c.id}: missing expected probe line`);
  }
  rows.push({
    id: c.id,
    target: `${c.script} ${c.args.join(' ')}`,
    baseline: 'N/A',
    mutated: c.expectedNonZero ? 'REJECTED_EMPTY_FILTER' : 'MATCHED_EXACT_SUBSET',
    reason: res.stdout.match(c.expectedSummary)?.[0] || 'ok',
    exitCode: res.exitCode,
  });
}

assert.equal(globalThis.fetch, origFetch, 'Mutation gate polluted globalThis.fetch');
assert.equal(globalThis.window, origWindow, 'Mutation gate polluted globalThis.window');

console.log('=== Track 4.3.0.1 Adversarial Mutation & CLI Gate ===');
for (const r of rows) {
  console.log(`${r.id.padEnd(7)} | ${r.target.padEnd(36)} | base=${r.baseline.padEnd(19)} | mut=${r.mutated.padEnd(14)} | exit=${r.exitCode} | ${r.reason}`);
}
console.log(`ok   Track 4.3.0.1 adversarial mutation gate (${mutations.length} mutations + ${cliChecks.length} CLI checks, clean fetch/window)`);

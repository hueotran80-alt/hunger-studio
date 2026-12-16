/**
 * Track 4.3.0 SSE & Lifecycle Characterization Gate.
 * Reuses tests/track4/probe_runner.mjs without duplicating runner logic.
 * Also validates negative controls so crash/syntax/mismatch never fake-pass as EXPECTED_RED.
 */
import assert from 'node:assert/strict';
import { defineProbe, runProbes, formatSummary, parseCliArgs } from './track4/probe_runner.mjs';
import { TRACK430_SSE_PROBES } from './track4/probes_track430_sse_chat.mjs';

const cli = parseCliArgs(process.argv.slice(2));
const report = await runProbes(TRACK430_SSE_PROBES, cli);

console.log('=== Track 4.3.0 SSE & Lifecycle Characterization ===');
console.log(formatSummary(report));

if (report.exitCode !== 0) {
  console.error('FAIL: Track 4.3.0 SSE characterization had unexpected failures/errors/passes.');
  process.exit(1);
}
assert.equal(report.total, TRACK430_SSE_PROBES.length);
assert.equal(report.counts.ERROR, 0);
assert.equal(report.counts.FAIL, 0);
if (cli.mode === 'baseline') {
  assert.equal(report.counts.UNEXPECTED_PASS, 0);
}

// Negative control: ensure TypeError/crash or mismatched expectedFailureMatch classifies as ERROR, never EXPECTED_RED.
const negProbes = [
  defineProbe({
    id: 'NEG-430-CRASH',
    phase: '4.3.0',
    expectedFailureMatch: /.*/,
    run() {
      const missing = undefined;
      return missing.value;
    },
  }),
  defineProbe({
    id: 'NEG-430-MISMATCH',
    phase: '4.3.0',
    expectedFailureMatch: /exact-expected-reason/,
    run() {
      assert.fail('different unrelated failure');
    },
  }),
];
const negReport = await runProbes(negProbes, { mode: 'baseline' });
assert.equal(negReport.counts.ERROR, 2, 'Crash and mismatch must both classify as ERROR');
assert.equal(negReport.counts.EXPECTED_RED, 0);
assert.equal(negReport.exitCode, 1);

console.log(`ok   Track 4.3.0 SSE characterization (${report.counts.PASS} PASS, ${report.counts.EXPECTED_RED} EXPECTED_RED) + 2 negative controls`);

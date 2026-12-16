/**
 * Track 4.3.0.1 SSE & Lifecycle Characterization Gate.
 * Reuses tests/track4/probe_runner.mjs without duplicating runner logic.
 * Validates full unfiltered inventory BEFORE filtering, enforces CLI filter parity,
 * and self-tests structured matchers against same-sentinel wrong error types.
 */
import assert from 'node:assert/strict';
import { runProbes, formatSummary } from './track4/probe_runner.mjs';
import { TRACK430_SSE_PROBES } from './track4/probes_track430_sse_chat.mjs';
import { EXPECTED_TRACK430_SSE_INVENTORY } from './track4/track430_inventory.mjs';
import {
  createCharacterizedFailure,
  strictExpectedMatch,
  parseTrack430Cli,
  validateTrack430Inventory,
  validateCliFilterExpectation,
  formatClassificationSummary,
} from './track4/track430_harness.mjs';

// 1. Validate FULL unfiltered inventory BEFORE applying any CLI filter.
validateTrack430Inventory({
  suite: 'sse',
  probes: TRACK430_SSE_PROBES,
  expectedInventory: EXPECTED_TRACK430_SSE_INVENTORY,
});

const cli = parseTrack430Cli(process.argv.slice(2));
const report = await runProbes(TRACK430_SSE_PROBES, cli);

console.log('=== Track 4.3.0.1 SSE & Lifecycle Characterization ===');
console.log(formatSummary(report));
console.log(`CLASSIFICATION: ${formatClassificationSummary(report, EXPECTED_TRACK430_SSE_INVENTORY)}`);

validateCliFilterExpectation({
  suite: 'sse',
  cli,
  report,
  expectedInventory: EXPECTED_TRACK430_SSE_INVENTORY,
});

if (report.exitCode !== 0) {
  console.error('FAIL: Track 4.3.0.1 SSE characterization had unexpected failures/errors/passes.');
  process.exit(report.exitCode);
}
assert.equal(report.counts.ERROR, 0);
assert.equal(report.counts.FAIL, 0);
if (cli.mode === 'baseline') {
  assert.equal(report.counts.UNEXPECTED_PASS, 0);
}

// 2. Positive & negative matcher self-tests (same-message sentinel rejection + wrong kind/details).
const matcher = strictExpectedMatch('SSE-FRM-08', 'unbounded_sse_line', (d) => d.threwCap === false);
const validErr = createCharacterizedFailure({
  probeId: 'SSE-FRM-08',
  kind: 'unbounded_sse_line',
  message: 'unbounded SSE lineBuffer accepted 1 MiB unterminated line without explicit cap',
  actual: { threwCap: false },
  expected: { threwCap: true },
  details: { threwCap: false },
});
assert.equal(matcher(validErr), true, 'Valid structured ProbeAssertionError must match');
assert.equal(validErr.details.probeId, 'SSE-FRM-08');

const sameSentinelTypeError = new TypeError(validErr.message);
assert.equal(matcher(sameSentinelTypeError), false, 'TypeError with identical message MUST NOT match');

const sameSentinelAssertion = new assert.AssertionError({ message: validErr.message });
assert.equal(matcher(sameSentinelAssertion), false, 'Plain AssertionError with identical message MUST NOT match');

const wrongKindErr = createCharacterizedFailure({
  probeId: 'SSE-FRM-08',
  kind: 'wrong_kind',
  message: validErr.message,
  actual: { threwCap: false },
  expected: { threwCap: true },
  details: { threwCap: false },
});
assert.equal(matcher(wrongKindErr), false, 'ProbeAssertionError with wrong kind MUST NOT match');

console.log(`ok   Track 4.3.0.1 SSE characterization (${report.counts.PASS} PASS, ${report.counts.EXPECTED_RED} EXPECTED_RED) + inventory & matcher self-tests`);

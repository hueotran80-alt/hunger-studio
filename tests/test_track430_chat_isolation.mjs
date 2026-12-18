/**
 * Track 4.3.0.1 Chat Isolation, Concurrency Lifecycle & Positive Controls.
 * Reuses probe_runner.mjs, validates full unfiltered inventory before filtering,
 * and enforces CLI filter expectations.
 */
import assert from 'node:assert/strict';
import { runProbes, formatSummary } from './track4/probe_runner.mjs';
import { TRACK430_CHAT_PROBES } from './track4/probes_track430_chat.mjs';
import { EXPECTED_TRACK430_CHAT_INVENTORY } from './track4/track430_inventory.mjs';
import {
  parseTrack430Cli,
  validateTrack430Inventory,
  validateCliFilterExpectation,
  formatClassificationSummary,
} from './track4/track430_harness.mjs';

validateTrack430Inventory({
  suite: 'chat',
  probes: TRACK430_CHAT_PROBES,
  expectedInventory: EXPECTED_TRACK430_CHAT_INVENTORY,
});

const cli = parseTrack430Cli(process.argv.slice(2));
const report = await runProbes(TRACK430_CHAT_PROBES, cli);

console.log('=== Track 4.3.0.1 Chat Isolation, Concurrency & Positive Controls ===');
console.log(formatSummary(report));
console.log(`CLASSIFICATION: ${formatClassificationSummary(report, EXPECTED_TRACK430_CHAT_INVENTORY)}`);

validateCliFilterExpectation({
  suite: 'chat',
  cli,
  report,
  expectedInventory: EXPECTED_TRACK430_CHAT_INVENTORY,
});

if (report.exitCode !== 0) {
  console.error('FAIL: Track 4.3.0.1 chat isolation suite had unexpected failures/errors/passes.');
  process.exit(report.exitCode);
}
assert.equal(report.counts.ERROR, 0);
assert.equal(report.counts.FAIL, 0);
if (cli.mode === 'baseline') {
  assert.equal(report.counts.UNEXPECTED_PASS, 0);
}

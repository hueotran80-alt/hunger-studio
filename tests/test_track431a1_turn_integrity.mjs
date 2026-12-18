/**
 * Track 4.3.1A1 Conversation Turn Integrity test entrypoint.
 * Uses strict parseTrack430Cli so malformed/unknown CLI options fail with non-zero exit.
 */
import { pathToFileURL } from 'node:url';
import { runProbes } from './track4/probe_runner.mjs';
import {
  formatClassificationSummary,
  parseTrack430Cli,
  validateCliFilterExpectation,
  withBoundedTimeout,
} from './track4/track430_harness.mjs';
import {
  assertRequiredModesExecuted,
  EXPECTED_TRACK431A1_COUNTS,
  EXPECTED_TRACK431A1_INVENTORY,
  summarizeInventoryCounts,
  validateTrack431a1Inventory,
} from './track4/track431a1_inventory.mjs';
import { createTrack431a1CoreProbes } from './track4/probes_track431a1_turns_core.mjs';
import { createTrack431a1AdvancedProbes } from './track4/probes_track431a1_turns_advanced.mjs';
import { createTrack431a1FallbackResetProbes } from './track4/probes_track431a1_turns_fallback_reset.mjs';

export function createTrack431a1Probes(deps = {}) {
  return [
    ...createTrack431a1CoreProbes(deps),
    ...createTrack431a1AdvancedProbes(deps),
    ...createTrack431a1FallbackResetProbes(deps),
  ];
}

export async function runTrack431a1Suite(argv = process.argv.slice(2), deps = {}) {
  let cli;
  try {
    cli = parseTrack430Cli(argv);
  } catch (err) {
    console.error(err?.message || err);
    return { exitCode: 1, cliError: true };
  }

  const completed = new Map();
  const probes = createTrack431a1Probes({ ...deps, onModeCompleted(id, mode) {
    if (!completed.has(id)) completed.set(id, []);
    completed.get(id).push(mode);
  } });
  validateTrack431a1Inventory({ probes, expectedInventory: EXPECTED_TRACK431A1_INVENTORY });
  const report = await withBoundedTimeout(
    runProbes(probes, { mode: cli.mode, phase: cli.phase, probe: cli.probe }),
    60000,
    'Track 4.3.1A1 probe suite exceeded bounded watchdog',
  );
  const { expectedFiltered } = validateCliFilterExpectation({
    suite: 'turns',
    cli,
    report,
    expectedInventory: EXPECTED_TRACK431A1_INVENTORY,
  });
  const actual = expectedFiltered.map(entry => {
    const requiredModes = completed.get(entry.id) || [];
    if (report.exitCode === 0) assertRequiredModesExecuted(entry, requiredModes);
    return { id: entry.id, requiredModes };
  });
  report.executedModes = Object.fromEntries(completed);
  const modeCounts = summarizeInventoryCounts(actual.filter(e => e.requiredModes.length));
  if (cli.json) {
    console.log(JSON.stringify({ ...report, expectedCounts: EXPECTED_TRACK431A1_COUNTS, modeCounts }, null, 2));
    return { ...report, modeCounts };
  }

  for (const r of report.results) {
    const tag = r.status.padEnd(13);
    console.log(`${tag} ${r.id} [${r.phase}/${r.category}] (${r.elapsedMs}ms) — ${r.detail}`);
  }
  const c = report.counts;
  console.log(
    `\nSUMMARY (${report.mode}): total=${report.total} PASS=${c.PASS} EXPECTED_RED=${c.EXPECTED_RED} ` +
    `UNEXPECTED_PASS=${c.UNEXPECTED_PASS} FAIL=${c.FAIL} ERROR=${c.ERROR} ` +
    `MODES=${modeCounts.requiredModeExecutions} (http=${modeCounts.httpModeExecutions}, unit=${modeCounts.unitExecutions})`,
  );
  console.log(`BY_CLASSIFICATION: ${formatClassificationSummary(report, expectedFiltered)}`);
  return { ...report, modeCounts };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const res = await runTrack431a1Suite();
  process.exit(res.exitCode ?? 1);
}

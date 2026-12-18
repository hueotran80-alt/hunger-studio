/**
 * Track 4.3.1D Turn-Epoch, Abort & Concurrency — Regression Runner.
 */
import { pathToFileURL } from 'node:url';
import { runProbes } from './track4/probe_runner.mjs';
import { parseTrack430Cli, withBoundedTimeout } from './track4/track430_harness.mjs';
import { validateTrack431dInventory } from './track4/track431d_inventory.mjs';
import { createTrack431dTurnProbes } from './track4/probes_track431d_turns.mjs';
import { createTrack431dByokUiProbes } from './track4/probes_track431d_byok_ui.mjs';
import { createTrack431dRuntimeProbes } from './track4/probes_track431d_runtime.mjs';
import { createTrack431dOwnershipProbes } from './track4/probes_track431d_ownership.mjs';
import { createTrack431dVisionProbes } from './track4/probes_track431d_vision.mjs';
import { createTrack431dToolProbes } from './track4/probes_track431d_tools.mjs';

export function createTrack431dProbes(deps = {}) {
  const modeMap = deps.modeMap || new Map();
  const recordMode = (id, mode, { evidence = false } = {}) => {
    if (evidence !== true) {
      throw new Error(`${id}/${mode}: recordMode requires verified handler execution evidence`);
    }
    const existing = modeMap.get(id) || [];
    modeMap.set(id, [...existing, mode]);
  };
  const wiredDeps = { ...deps, recordMode };
  const probes = [
    ...createTrack431dTurnProbes(wiredDeps),
    ...createTrack431dByokUiProbes(wiredDeps),
    ...createTrack431dRuntimeProbes(wiredDeps),
    ...createTrack431dOwnershipProbes(wiredDeps),
    ...createTrack431dVisionProbes(wiredDeps),
    ...createTrack431dToolProbes(wiredDeps),
  ].sort((a, b) => a.id.localeCompare(b.id));
  return { probes, modeMap };
}

export async function runTrack431dSuite(argv = process.argv.slice(2), deps = {}) {
  let cli;
  try {
    cli = parseTrack430Cli(argv);
  } catch (err) {
    console.error(err?.message || err);
    return { exitCode: 1, cliError: true };
  }
  const { probes, modeMap } = createTrack431dProbes(deps);
  validateTrack431dInventory(probes);

  let selected = probes;
  if (cli.phase) selected = selected.filter((p) => p.phase === cli.phase);
  if (cli.probe) selected = selected.filter((p) => p.id === cli.probe);
  if (selected.length === 0) {
    console.error(`No Track 4.3.1D probe matched filter (phase=${cli.phase || '*'}, probe=${cli.probe || '*'})`);
    return { exitCode: 2 };
  }

  const report = await withBoundedTimeout(
    runProbes(selected, { mode: 'verify' }),
    60000,
    'Track 4.3.1D probe suite exceeded watchdog',
  );
  let summary = null;
  if (report.exitCode === 0) {
    summary = validateTrack431dInventory(selected, {
      modeMap,
      selectedIds: selected.map((p) => p.id),
    });
  }

  if (cli.json) {
    console.log(JSON.stringify({ ...report, inventory: summary, executedModes: Object.fromEntries(modeMap) }, null, 2));
    return { ...report, inventory: summary };
  }
  for (const r of report.results) {
    console.log(`${r.status.padEnd(13)} ${r.id} [${r.phase}/${r.category}] (${r.elapsedMs}ms) — ${r.detail}`);
  }
  const c = report.counts;
  const modeStr = summary
    ? ` MODES=${summary.totalModes} (unit=${summary.counts.unit}, raw=${summary.counts.raw}, bridged=${summary.counts.bridged}, runtime=${summary.counts.runtime}, ui=${summary.counts.ui})`
    : '';
  console.log(`\nSUMMARY (verify): total=${report.total} PASS=${c.PASS} FAIL=${c.FAIL} ERROR=${c.ERROR}${modeStr}`);
  return { ...report, inventory: summary };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const res = await runTrack431dSuite();
  process.exit(res.exitCode ?? 1);
}

/**
 * Track 4.3.1B SSE Framing, Error & Completion Integrity — Regression Runner.
 */
import { pathToFileURL } from 'node:url';
import { runProbes } from './track4/probe_runner.mjs';
import { parseTrack430Cli, withBoundedTimeout } from './track4/track430_harness.mjs';
import { validateTrack431bInventory } from './track4/track431b_inventory.mjs';
import { createTrack431bCoreProbes } from './track4/probes_track431b_sse_core.mjs';
import { createTrack431bE2eProbes } from './track4/probes_track431b_e2e_copilot.mjs';

export function createTrack431bProbes(deps = {}) {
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
    ...createTrack431bCoreProbes(wiredDeps),
    ...createTrack431bE2eProbes(wiredDeps),
  ].sort((a, b) => a.id.localeCompare(b.id));
  return { probes, modeMap };
}

export async function runTrack431bSuite(argv = process.argv.slice(2), deps = {}) {
  let cli;
  try {
    cli = parseTrack430Cli(argv);
  } catch (err) {
    console.error(err?.message || err);
    return { exitCode: 1, cliError: true };
  }
  const { probes, modeMap } = createTrack431bProbes(deps);
  validateTrack431bInventory(probes);

  let selected = probes;
  if (cli.phase) selected = selected.filter((p) => p.phase === cli.phase);
  if (cli.probe) selected = selected.filter((p) => p.id === cli.probe);
  if (selected.length === 0) {
    console.error(`No Track 4.3.1B probe matched filter (phase=${cli.phase || '*'}, probe=${cli.probe || '*'})`);
    return { exitCode: 2 };
  }

  const report = await withBoundedTimeout(
    runProbes(selected, { mode: 'verify' }),
    60000,
    'Track 4.3.1B probe suite exceeded watchdog',
  );
  let summary = null;
  if (report.exitCode === 0) {
    summary = validateTrack431bInventory(selected, {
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
    ? ` MODES=${summary.totalModes} (unit=${summary.counts.unit}, raw=${summary.counts.raw}, local_py=${summary.counts.local_py}, edge_cf=${summary.counts.edge_cf})`
    : '';
  console.log(`\nSUMMARY (verify): total=${report.total} PASS=${c.PASS} FAIL=${c.FAIL} ERROR=${c.ERROR}${modeStr}`);
  return { ...report, inventory: summary };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const res = await runTrack431bSuite();
  process.exit(res.exitCode ?? 1);
}

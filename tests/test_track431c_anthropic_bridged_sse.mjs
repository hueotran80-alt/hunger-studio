/**
 * Track 4.3.1C Native Anthropic Adapter & Local/Edge/Bridged SSE Parity — Regression Runner.
 */
import { pathToFileURL } from 'node:url';
import { runProbes } from './track4/probe_runner.mjs';
import { parseTrack430Cli, withBoundedTimeout } from './track4/track430_harness.mjs';
import { validateTrack431cInventory } from './track4/track431c_inventory.mjs';
import { createTrack431cRedactionProbes } from './track4/probes_track431c_redaction.mjs';
import { createTrack431cAnthropicProbes } from './track4/probes_track431c_anthropic.mjs';
import { createTrack431cBridgedSseProbes } from './track4/probes_track431c_bridged_sse.mjs';
import { createTrack431cHardeningProbes } from './track4/probes_track431c_hardening.mjs';

export function createTrack431cProbes(deps = {}) {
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
    ...createTrack431cRedactionProbes(wiredDeps),
    ...createTrack431cAnthropicProbes(wiredDeps),
    ...createTrack431cBridgedSseProbes(wiredDeps),
    ...createTrack431cHardeningProbes(wiredDeps),
  ].sort((a, b) => a.id.localeCompare(b.id));
  return { probes, modeMap };
}

export async function runTrack431cSuite(argv = process.argv.slice(2), deps = {}) {
  let cli;
  try {
    cli = parseTrack430Cli(argv);
  } catch (err) {
    console.error(err?.message || err);
    return { exitCode: 1, cliError: true };
  }
  const { probes, modeMap } = createTrack431cProbes(deps);
  validateTrack431cInventory(probes);

  let selected = probes;
  if (cli.phase) selected = selected.filter((p) => p.phase === cli.phase);
  if (cli.probe) selected = selected.filter((p) => p.id === cli.probe);
  if (selected.length === 0) {
    console.error(`No Track 4.3.1C probe matched filter (phase=${cli.phase || '*'}, probe=${cli.probe || '*'})`);
    return { exitCode: 2 };
  }

  const report = await withBoundedTimeout(
    runProbes(selected, { mode: 'verify' }),
    60000,
    'Track 4.3.1C probe suite exceeded watchdog',
  );
  let summary = null;
  if (report.exitCode === 0) {
    summary = validateTrack431cInventory(selected, {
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
    ? ` MODES=${summary.totalModes} (unit=${summary.counts.unit}, raw=${summary.counts.raw}, bridged=${summary.counts.bridged}, local_py=${summary.counts.local_py}, edge_cf=${summary.counts.edge_cf}, ui=${summary.counts.ui})`
    : '';
  console.log(`\nSUMMARY (verify): total=${report.total} PASS=${c.PASS} FAIL=${c.FAIL} ERROR=${c.ERROR}${modeStr}`);
  return { ...report, inventory: summary };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const res = await runTrack431cSuite();
  process.exit(res.exitCode ?? 1);
}

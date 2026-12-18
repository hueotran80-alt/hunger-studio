/**
 * Track 4.3.1A2 Provider Configuration & Legacy Proxy Removal — Regression Runner.
 */
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { defineProbe, runProbes } from './track4/probe_runner.mjs';
import { parseTrack430Cli, withBoundedTimeout } from './track4/track430_harness.mjs';
import { validateTrack431a2Inventory } from './track4/track431a2_inventory.mjs';
import { createTrack431a2ClientCoreProbes } from './track4/probes_track431a2_client_core.mjs';
import { createTrack431a2ClientSecurityProbes } from './track4/probes_track431a2_client_security.mjs';
import { createTrack431a2BackendRoutingProbes } from './track4/probes_track431a2_backend_routing.mjs';
import { createTrack431a2BackendPolicyProbes } from './track4/probes_track431a2_backend_policy.mjs';
import { createTrack431a2AuthStreamProbes } from './track4/probes_track431a2_auth_stream.mjs';
import { createTrack431a2RetryTurnProbes } from './track4/probes_track431a2_retry_turn.mjs';
import { createTrack431a2V2HardeningProbes } from './track4/probes_track431a2_v2_hardening.mjs';
import { createTrack431a2V3HardeningProbes } from './track4/probes_track431a2_v3_hardening.mjs';

const MERGED_IDS = ['PRV-CFG-12', 'PRV-CFG-13', 'PRV-CFG-15', 'PRV-CFG-21', 'PRV-CFG-22'];

export function createTrack431a2Probes(deps = {}) {
  const modeMap = deps.modeMap || new Map();
  const recordMode = (rawId, mode, { evidence = false } = {}) => {
    if (evidence !== true) {
      throw new Error(`${rawId}/${mode}: recordMode requires verified handler execution evidence`);
    }
    const id = rawId.replace(/-(?:CLIENT|BACKEND)$/, '');
    const existing = modeMap.get(id) || [];
    modeMap.set(id, [...existing, mode]);
  };
  const recordModes = (rawId, modes) => {
    const id = rawId.replace(/-(?:CLIENT|BACKEND)$/, '');
    const existing = modeMap.get(id) || [];
    modeMap.set(id, [...existing, ...modes]);
  };
  const wiredDeps = { ...deps, recordMode, recordModes };
  const allParts = [
    ...createTrack431a2ClientCoreProbes(wiredDeps),
    ...createTrack431a2ClientSecurityProbes(wiredDeps),
    ...createTrack431a2BackendRoutingProbes(wiredDeps),
    ...createTrack431a2BackendPolicyProbes(wiredDeps),
    ...createTrack431a2AuthStreamProbes(wiredDeps),
    ...createTrack431a2RetryTurnProbes(wiredDeps),
    ...createTrack431a2V2HardeningProbes(wiredDeps),
    ...createTrack431a2V3HardeningProbes(wiredDeps),
  ];
  const byId = new Map();
  for (const p of allParts) byId.set(p.id, p);

  const merged = [];
  for (const baseId of MERGED_IDS) {
    const c = byId.get(`${baseId}-CLIENT`);
    const b = byId.get(`${baseId}-BACKEND`);
    byId.delete(`${baseId}-CLIENT`);
    byId.delete(`${baseId}-BACKEND`);
    merged.push(defineProbe({
      id: baseId,
      phase: '4.3.1A2',
      category: 'regression',
      expectRed: false,
      async run() {
        await c.run();
        await b.run();
      },
    }));
  }
  const probes = [...byId.values(), ...merged].sort((a, b) => a.id.localeCompare(b.id));
  return { probes, modeMap };
}

export async function runTrack431a2Suite(argv = process.argv.slice(2), deps = {}) {
  let cli;
  try {
    cli = parseTrack430Cli(argv);
  } catch (err) {
    console.error(err?.message || err);
    return { exitCode: 1, cliError: true };
  }
  const { probes, modeMap } = createTrack431a2Probes(deps);
  validateTrack431a2Inventory(probes);

  let selected = probes;
  if (cli.phase) selected = selected.filter((p) => p.phase === cli.phase);
  if (cli.probe) selected = selected.filter((p) => p.id === cli.probe);
  if (selected.length === 0) {
    console.error(`No Track 4.3.1A2 probe matched filter (phase=${cli.phase || '*'}, probe=${cli.probe || '*'})`);
    return { exitCode: 2 };
  }

  const report = await withBoundedTimeout(
    runProbes(selected, { mode: 'verify' }),
    90000,
    'Track 4.3.1A2 probe suite exceeded watchdog',
  );
  let summary = null;
  if (report.exitCode === 0) {
    summary = validateTrack431a2Inventory(selected, {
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
    ? ` MODES=${summary.totalModes} (raw=${summary.counts.raw}, bridged=${summary.counts.bridged}, ui=${summary.counts.ui}, local_py=${summary.counts.local_py}, edge_cf=${summary.counts.edge_cf}, unit=${summary.counts.unit})`
    : '';
  console.log(`\nSUMMARY (verify): total=${report.total} PASS=${c.PASS} FAIL=${c.FAIL} ERROR=${c.ERROR}${modeStr}`);
  return { ...report, inventory: summary };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const res = await runTrack431a2Suite();
  process.exit(res.exitCode ?? 1);
}

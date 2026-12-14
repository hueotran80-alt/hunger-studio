#!/usr/bin/env node
/**
 * CLI entrypoint for Track 4 Harness² RED probes.
 * Modes: --mode=baseline (default) | --mode=verify | --phase=<p> | --probe=<id> | --json
 */
import { parseCliArgs, runProbes, formatSummary } from './probe_runner.mjs';
import { MCP_CORE_PROBES } from './probes_mcp_and_core.mjs';
import { POLICY_RUNTIME_PROBES } from './probes_policy_runtime.mjs';
import { AI_SKILLS_PROBES } from './probes_ai_skills.mjs';

const opts = parseCliArgs(process.argv.slice(2));
const report = await runProbes([...MCP_CORE_PROBES, ...POLICY_RUNTIME_PROBES, ...AI_SKILLS_PROBES], opts);

if (opts.json) {
  console.log(JSON.stringify(report, null, 2));
} else {
  console.log(formatSummary(report));
}
process.exitCode = report.exitCode;

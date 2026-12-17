import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

export function checkHealth(h, sha, release, environment = 'staging') {
  if (!/^[0-9a-f]{40}$/.test(sha) || !release || h?.buildSha !== sha || h.release !== release
      || h.environment !== environment || h.service !== 'hunger-studio'
      || !['ok', 'cloud', 'r2', 'sentryConfigured'].every(key => h[key] === true)) {
    throw Error('Unexpected Worker build, environment or missing service');
  }
}

export function checkMain(sha, api) {
  if (!/^[0-9a-f]{40}$/.test(sha) || api('branches/main').commit.sha !== sha) {
    throw Error('Deployment must target current main');
  }
  const runs = api('actions/workflows/ci.yml/runs?branch=main&event=push&head_sha=' + sha).workflow_runs;
  const run = runs[0];
  if (run?.head_sha !== sha || run.head_branch !== 'main' || run.event !== 'push'
      || run.status !== 'completed' || run.conclusion !== 'success') {
    throw Error('No successful main push CI for this commit');
  }
  const { jobs, total_count } = api('actions/runs/' + run.id + '/jobs?per_page=100');
  const required = ['Python, Node, P1 Hardening & CDN Build Gate', 'Rust WASM Kernels',
    'Build and verify the production image', 'Headless Chromium Browser & Production Gate'];
  if (jobs.length !== total_count || jobs.some(job => job.conclusion !== 'success')
      || required.some(name => !jobs.some(job => job.name === name))) {
    throw Error('Required CI jobs missing, skipped or failed');
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [mode, payload, release] = process.argv.slice(2);
  const sha = process.env.GITHUB_SHA;
  if (mode === 'health') checkHealth(JSON.parse(payload), sha, release);
  else if (mode === 'production') checkHealth(JSON.parse(payload), sha, release, 'production');
  else if (mode === 'ci') checkMain(sha, endpoint => JSON.parse(execFileSync('gh',
    ['api', 'repos/' + process.env.GITHUB_REPOSITORY + '/' + endpoint], {encoding: 'utf8'})));
  else throw Error('Expected ci or health');
}

// A/B against the pre-change dist. Only this run's temporary tree is disposable.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  accessSync, closeSync, cpSync, existsSync, mkdirSync, mkdtempSync, openSync, renameSync, rmSync, statSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const [mode, ...args] = process.argv.slice(2);
if (!['startup', 'phases', 'heavy'].includes(mode)) {
  throw Error('Usage: npm run bench:compare -- <startup|phases|heavy> [benchmark arguments]');
}
if (process.env.CANDIDATE_DIST) throw Error('Unset CANDIDATE_DIST. This command builds the candidate.');
accessSync('dist/index.html');
const out = mode === 'heavy' ? 'bench_out/track5/heavy' : 'bench_out/track5';
mkdirSync(out, { recursive: true });

let active, stopped;
function stop(signal) {
  stopped = signal;
  // On POSIX include the benchmark's local servers and browser processes.
  if (!active?.pid) return;
  if (process.platform === 'win32') active.kill();
  else {
    try { process.kill(-active.pid, signal); }
    catch (e) { if (e.code !== 'ESRCH') throw e; }
  }
}
async function run(argv, stdout = 1) {
  if (stopped) throw Error(stopped);
  active = spawn(process.execPath, argv, {
    detached: process.platform !== 'win32',
    env: { ...process.env, CANDIDATE_DIST: current },
    stdio: ['ignore', stdout, 2],
  });
  const [code, signal] = await once(active, 'close');
  active = undefined;
  if (stopped || signal || code !== 0) {
    process.exitCode = code || 1;
    throw Error(argv[0] + ' stopped (' + (stopped || signal || code) + ')');
  }
}

const root = mkdtempSync(join(tmpdir(), 'studio-bench-'));
const reference = join(root, 'reference'), current = join(root, 'candidate');
const label = mode + '-' + Date.now() + '-' + root.slice(-6);
const result = join(out, label + (mode === 'startup' ? '.jsonl' : '.json'));
const partial = result + '.partial';
for (const s of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(s, stop);
try {
  // Both builds must be outside dist so server.py applies the same compression rules.
  cpSync('dist', reference, { recursive: true });
  await run(['node_modules/vite/bin/vite.js', 'build', '--outDir', current], 2);
  accessSync(join(current, 'index.html'));
  if (mode === 'startup') {
    const fd = openSync(partial, 'wx');
    try { await run(['tests/bench_track52_startup.mjs', reference, ...args], fd); }
    finally { closeSync(fd); }
  } else if (mode === 'phases') {
    await run(['tests/bench_track50.mjs', label, reference, ...args]);
  } else {
    await run(['tests/bench_track50_heavy.mjs', label, reference, current, ...args]);
  }
  if (!statSync(mode === 'startup' ? partial : result).size) throw Error('No benchmark samples');
  if (mode === 'startup') renameSync(partial, result);
  console.error('Results: ' + result);
} catch (error) {
  // The two older runners checkpoint their JSON after every sample.
  if (mode !== 'startup' && existsSync(result)) renameSync(result, partial);
  console.error(error.message);
  process.exitCode ||= 1;
} finally {
  rmSync(root, { recursive: true, force: true, maxRetries: 3 });
}

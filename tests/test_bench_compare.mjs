// Exercise the real launcher with tiny child processes. No Chromium, GPU or network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';

const launcher = resolve('scripts/bench-compare.mjs');
async function compare(t, mode, fail = '') {
  const cwd = mkdtempSync(join(tmpdir(), 'studio fixture '));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const temp = join(cwd, 'scratch');
  const out = mode === 'heavy' ? 'bench_out/track5/heavy' : 'bench_out/track5';
  for (const folder of ['dist', 'node_modules/vite/bin', 'tests', 'scratch/studio-bench-old', out]) {
    mkdirSync(join(cwd, folder), { recursive: true });
  }
  const put = (name, data) => writeFileSync(join(cwd, name), data);
  const read = name => readFileSync(join(cwd, name), 'utf8');
  put('dist/index.html', 'baseline');
  put(out + '/proof.png', 'keep');
  put('scratch/studio-bench-old/index.html', 'other run');
  put('node_modules/vite/bin/vite.js', `
    const fs = require('node:fs');
    const [, , action, flag, target] = process.argv;
    if (action !== 'build' || flag !== '--outDir') process.exit(2);
    fs.mkdirSync(target);
    fs.writeFileSync(target + '/index.html', 'new');
    if (process.env.FAIL === 'build') process.exit(17);
  `);
  const script = { startup:'bench_track52_startup', heavy:'bench_track50_heavy', phases:'bench_track50' }[mode];
  put('tests/' + script + '.mjs', `
    import assert from 'node:assert/strict';
    import { readFileSync, writeFileSync } from 'node:fs';
    const args = process.argv.slice(2);
    const mode = process.env.MODE;
    const ref = mode === 'startup' ? args.shift() : args.splice(1, 1)[0];
    const candidate = mode === 'heavy' ? args.splice(1, 1)[0] : process.env.CANDIDATE_DIST;
    assert.equal(readFileSync(ref + '/index.html', 'utf8'), 'baseline');
    assert.equal(readFileSync(candidate + '/index.html', 'utf8'), 'new');
    writeFileSync(ref + '/index.html', 'changed copy');
    assert.equal(args.pop(), mode === 'phases' ? '--steady' : '1');
    if (process.env.FAIL === 'empty') process.exit(0);
    if (mode === 'startup') console.log('{"sample":1}');
    else writeFileSync(process.env.OUT + '/' + args[0] + '.json', '[1]');
    if (process.env.FAIL === 'bench') process.exit(19);
    if (process.env.FAIL === 'interrupt') {
      console.error('ready-for-signal');
      setInterval(() => {}, 1000);
    }
  `);
  const env = { ...process.env, TMPDIR:temp, TEMP:temp, TMP:temp, FAIL:fail, MODE:mode, OUT:out };
  delete env.CANDIDATE_DIST;
  const child = spawn(process.execPath, [launcher, mode, mode === 'phases' ? '--steady' : '1'],
    { cwd, env, timeout:15000, stdio:['ignore','ignore','pipe'] });
  let log = '';
  child.stderr.on('data', chunk => {
    log += chunk;
    if (fail === 'interrupt' && log.includes('ready-for-signal') && !child.killed) child.kill('SIGTERM');
  });
  const [code] = await once(child, 'close');
  assert.equal(code, { build:17, bench:19, interrupt:1, empty:1 }[fail] ?? 0, log);
  assert.deepEqual(readdirSync(temp).filter(x => x.startsWith('studio-bench-')), ['studio-bench-old']);
  assert.equal(read('scratch/studio-bench-old/index.html'), 'other run');
  assert.equal(read('dist/index.html'), 'baseline');
  assert.equal(read(out + '/proof.png'), 'keep');
  const files = readdirSync(join(cwd, out)).filter(f => f !== 'proof.png');
  assert.equal(files.length, fail === 'build' ? 0 : 1);
  if (files.length) {
    assert.ok(files[0].endsWith((mode === 'startup' ? '.jsonl' : '.json') + (fail ? '.partial' : '')));
    if (fail === 'empty') return assert.equal(read(out + '/' + files[0]), '');
    assert.deepEqual(JSON.parse(read(out + '/' + files[0])), mode === 'startup' ? { sample:1 } : [1]);
  }
}
for (const mode of ['startup','phases','heavy']) {
  test(mode + ' keeps results and removes only its own builds', t => compare(t, mode));
}
test('incomplete checkpoint stays partial', t => compare(t, 'heavy', 'bench'));
for (const fail of ['build','bench','interrupt','empty']) {
  test('cleanup on ' + fail, { skip:fail === 'interrupt' && process.platform === 'win32' },
    t => compare(t, 'startup', fail));
}

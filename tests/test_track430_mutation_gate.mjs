/** Each injected fault must fail its real target for the specified reason. */
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { buildSseMutations } from './track4/track430_mutations_sse.mjs';
import { buildChatMutations } from './track4/track430_mutations_chat.mjs';
import { createTrack430ChatProbes } from './track4/probes_track430_chat.mjs';
import { createTrack430SseProbes } from './track4/probes_track430_sse_chat.mjs';
import { EXPECTED_TRACK430_CHAT_INVENTORY as chat, EXPECTED_TRACK430_SSE_INVENTORY as sse } from './track4/track430_inventory.mjs';
import { runProbes } from './track4/probe_runner.mjs';
import { validateTrack430Inventory, withBoundedTimeout } from './track4/track430_harness.mjs';

const origFetch = globalThis.fetch;
const origWindow = globalThis.window;
const mutations = [...buildSseMutations(), ...buildChatMutations()].sort((a, b) => a.id.localeCompare(b.id));
const counts = [5, 9, 2, 1, 1, 2, 1, 1, 1, 3, 5, 1, 1, 2, 1, 2, 4, 1, 1, 4];
assert.deepEqual(mutations.map(m => m.id), counts.flatMap((n, i) =>
  Array(n).fill('M' + String(i + 1).padStart(2, '0'))), 'Missing or duplicate mutation cases');

async function execute(m, inject) {
  const deps = inject ? m.deps : undefined;
  const probes = m.target.startsWith('SSE-') ? createTrack430SseProbes(deps) : createTrack430ChatProbes(deps);
  const probe = m.mutate ? {
    id: m.target, expectRed: false,
    run: () => validateTrack430Inventory({
      suite: 'chat', probes: inject ? m.mutate(probes) : probes, expectedInventory: chat,
    }),
  } : probes.find(p => p.id === m.target);
  assert.ok(probe, `Missing target ${m.target}`);
  const report = await withBoundedTimeout(runProbes([probe]), 6000, m.id + ' timed out');
  assert.equal(globalThis.fetch, origFetch, m.id + ' leaked fetch');
  assert.equal(globalThis.window, origWindow, m.id + ' leaked window');
  assert.equal(report.total, 1);
  const [result] = report.results;
  assert.equal(result.id, m.target);
  assert.equal(report.exitCode, inject ? 1 : 0, JSON.stringify(result));
  return result;
}

for (const m of mutations) {
  const reference = [...chat, ...sse].find(p => p.id === m.target);
  assert.ok(reference || m.mutate);
  const base = await execute(m, false);
  assert.equal(base.status, reference?.expectRed ? 'EXPECTED_RED' : 'PASS', JSON.stringify(base));
  const mutated = await execute(m, true);
  assert.equal(mutated.status, m.status, JSON.stringify(mutated));
  assert.match(mutated.detail, m.reason, `${m.id}: ${mutated.detail} did not match ${m.reason}`);
  console.log(`${m.id} ${m.target} ${base.status} -> ${mutated.status} exit=1 | ${mutated.detail}`);
}

const exec = promisify(execFile);
let cliCount = 0;
for (const [suite, inventory] of [['sse_characterization', sse], ['chat_isolation', chat]]) {
  const single = inventory[0].id;
  for (const [args, expected, code] of [
    [['--phase=4.3.0'], inventory, 0],
    [[`--probe=${single}`], [inventory[0]], 0],
    [['--probe=DOES-NOT-EXIST'], [], 2],
    [['--phase=9.9.9'], [], 2],
    [['--probe', single], [], 1],
  ]) {
    const command = ['--import', './tests/three-resolve-hooks.mjs', 'tests/test_track430_' + suite + '.mjs', ...args];
    const result = await exec(process.execPath, command, { timeout: 20000 }).catch(err => {
      if (err.killed || err.signal || typeof err.code !== 'number') throw err;
      return err;
    });
    assert.equal(result.code ?? 0, code, result.stderr);
    const actual = [...result.stdout.matchAll(/^(PASS|EXPECTED_RED|FAIL|UNEXPECTED_PASS|ERROR)\s+(\S+) \[/gm)];
    assert.deepEqual(actual.map(m => [m[2], m[1]]), expected.map(p => [p.id, p.expectRed ? 'EXPECTED_RED' : 'PASS']));
    if (code === 1) assert.match(result.stderr, /Invalid Track 4.3.0 option/);
    else assert.ok(result.stdout.includes(`SUMMARY (baseline): total=${expected.length} `));
    console.log(`CLI ${suite} ${args.join(' ')} total=${expected.length} exit=${code}`);
    cliCount++;
  }
}
console.log(`ok   Track 4.3.0.1 adversarial mutation gate (20 groups, ${mutations.length} cases + ${cliCount} CLI checks, clean fetch/window)`);

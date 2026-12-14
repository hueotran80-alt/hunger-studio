import assert from 'node:assert/strict';
import * as THREE from 'three';

import { defineProbe, runProbes, parseCliArgs, ProbeAssertionError } from './track4/probe_runner.mjs';
import { invokeEdgeMcp, makeSceneFixture, optionalImport } from './track4/test_helpers.mjs';
import { TxManager, LogBuffer, EventBus } from '../js/agent/agent-core.js';
import { calibratePBR } from '../js/core/pbr-calibrator.js';

let passed = 0;
async function test(name, fn) {
  try {
    await fn();
    console.log(`ok   ${name}`);
    passed++;
  } catch (err) {
    console.error(`FAIL ${name}\n${err?.stack || err}`);
    process.exitCode = 1;
  }
}

await test('Self-test 1: EXPECTED_RED vs TypeError/SyntaxError false-positive guard in baseline mode', async () => {
  const expectedRed = defineProbe({
    id: 'P-RED',
    phase: '4.1',
    expectedFailureMatch: /missing foo/,
    run() { assert.fail('missing foo bug'); },
  });
  const badTypeError = defineProbe({
    id: 'P-TYPEERR',
    phase: '4.1',
    expectedFailureMatch: /.*/,
    run() { const x = undefined; return x.searchParams; },
  });
  const wrongReason = defineProbe({
    id: 'P-MISMATCH',
    phase: '4.1',
    expectedFailureMatch: /exact bug reason/,
    run() { assert.fail('unrelated failure'); },
  });

  const okReport = await runProbes([expectedRed], { mode: 'baseline' });
  assert.equal(okReport.counts.EXPECTED_RED, 1);
  assert.equal(okReport.counts.ERROR, 0);
  assert.equal(okReport.exitCode, 0);

  const errReport = await runProbes([expectedRed, badTypeError, wrongReason], { mode: 'baseline' });
  assert.equal(errReport.counts.EXPECTED_RED, 1);
  assert.equal(errReport.counts.ERROR, 2);
  assert.equal(errReport.results[1].status, 'ERROR');
  assert.equal(errReport.results[2].status, 'ERROR');
  assert.equal(errReport.exitCode, 1);
});

await test('Self-test 2: UNEXPECTED_PASS false-negative guard, verify mode, filter & CLI parser', async () => {
  const stealthPass = defineProbe({ id: 'P-UNEXP', phase: '4.2', expectRed: true, run() {} });
  const legitPass = defineProbe({ id: 'P-OK', phase: '4.2', expectRed: false, run() {} });
  const stillBroken = defineProbe({ id: 'P-BROKEN', phase: '4.3', expectRed: true, run() { throw new ProbeAssertionError({ message: 'still broken' }); } });

  const base = await runProbes([stealthPass, legitPass], { mode: 'baseline' });
  assert.equal(base.counts.UNEXPECTED_PASS, 1);
  assert.equal(base.counts.PASS, 1);
  assert.equal(base.exitCode, 1);

  const verFail = await runProbes([legitPass, stillBroken], { mode: 'verify' });
  assert.equal(verFail.counts.PASS, 1);
  assert.equal(verFail.counts.FAIL, 1);
  assert.equal(verFail.exitCode, 1);

  const verPass = await runProbes([legitPass, stealthPass], { mode: 'verify', phase: '4.2' });
  assert.equal(verPass.counts.PASS, 2);
  assert.equal(verPass.exitCode, 0);

  const emptyFilter = await runProbes([legitPass], { mode: 'baseline', phase: '9.9' });
  assert.equal(emptyFilter.total, 0);
  assert.equal(emptyFilter.exitCode, 2);

  const parsed = parseCliArgs(['--mode=verify', '--phase=4.1', '--probe=RED-07', '--json']);
  assert.deepEqual(parsed, { mode: 'verify', phase: '4.1', probe: 'RED-07', json: true });
});

await test('Negative control 1: invokeEdgeMcp classifies HTTP 500 & empty/wrong dispatch cleanly (never EXPECTED_RED)', async () => {
  const http500Probe = defineProbe({
    id: 'NC-HTTP500',
    phase: '4.1',
    expectedFailureMatch: /.*/,
    async run() {
      await invokeEdgeMcp('studio_get_scene', {}, {
        bridgeHandler: async () => new Response('Internal Server Error', { status: 500 }),
      });
    },
  });
  const r500 = await runProbes([http500Probe], { mode: 'baseline' });
  assert.equal(r500.results[0].status, 'ERROR', 'HTTP 500 must classify as ERROR, never EXPECTED_RED');
  assert.equal(r500.exitCode, 1);

  // Empty dispatch (silent no-op bridge) caught
  const noCmdRes = await invokeEdgeMcp('studio_get_scene', {}, {
    bridgeHandler: async () => Response.json({ ok: true, data: {} }),
  });
  assert.equal(noCmdRes.dispatched.length, 0);
  assert.throws(() => assert.equal(noCmdRes.dispatched.length, 1), { code: 'ERR_ASSERTION' });

  // Wrong method/args caught
  const wrongMethod = await invokeEdgeMcp('studio_uv_unwrap', { agent_id: 'obj_1', method: 'cube' });
  assert.throws(() => assert.equal(wrongMethod.dispatched[0]?.method, 'uv.unwrap'), { code: 'ERR_ASSERTION' });
});

await test('Negative control 2: Corrupted fixture JSON classifies as ERROR, optionalImport checks ENOENT only', async () => {
  const badJson = defineProbe({
    id: 'NC-BADJSON',
    phase: '4.2',
    expectedFailureMatch: /.*/,
    run() { JSON.parse('{not_valid_json'); },
  });
  const rep = await runProbes([badJson], { mode: 'baseline' });
  assert.equal(rep.results[0].status, 'ERROR', 'Corrupted fixture SyntaxError must be ERROR, never EXPECTED_RED');
  assert.equal(rep.exitCode, 1);

  const missingMod = await optionalImport('./does_not_exist_track4_mod.mjs');
  assert.equal(missingMod.missing, true);
  assert.equal(missingMod.mod, null);
});

await test('Negative control 3: Stale colorLinear & post-rollback callback mutation are detected accurately', async () => {
  const cal = calibratePBR({ baseColor: '#ff0000', colorLinear: [1.0, 0.773, 0.307] });
  assert.notEqual(cal.spec.baseColor, '#ff0000', 'Must detect stale colorLinear winning over baseColor');

  const { sm, engine } = makeSceneFixture();
  const mesh = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial());
  sm.addObject(mesh);
  const tx = new TxManager({ sceneManager: sm, engine, log: new LogBuffer(), events: new EventBus() });
  tx.install();
  const t = tx.begin('nc_late', { deep: false });
  const p = Promise.resolve().then(() => { mesh.position.y = 99; });
  tx.rollback(t.txId);
  await p;
  assert.equal(mesh.position.y, 99, 'Must detect late callback mutation after rollback');
  mesh.geometry.dispose();
  mesh.material.dispose();
});

console.log(`\nALL ${passed} TRACK 4 RUNNER SELF-TEST & NEGATIVE CONTROL CHECKS PASSED`);

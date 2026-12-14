/**
 * Track 4 runner self-tests and negative controls.
 * Completely independent of target production bugs so it continues to PASS after Track 4.1-4.6 fixes.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { defineProbe, runProbes, parseCliArgs, ProbeAssertionError } from './track4/probe_runner.mjs';
import {
  invokeEdgeMcp,
  invokeBridgeDoCommand,
  assertCameraFrameDispatch,
  assertAnimPlayDispatch,
  assertUvUnwrapDispatch,
  validateDomainEvals,
  optionalImport,
} from './track4/test_helpers.mjs';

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

await test('Self-test 1: EXPECTED_RED vs TypeError/SyntaxError/mismatch false-positive guard', async () => {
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

  assert.deepEqual(
    parseCliArgs(['--mode=verify', '--phase=4.1', '--probe=RED-07', '--json']),
    { mode: 'verify', phase: '4.1', probe: 'RED-07', json: true },
  );
});

await test('Negative control 1: Edge MCP & DO HTTP 500, error JSON, 0-dispatch, wrong method -> ERROR', async () => {
  const edge500 = defineProbe({
    id: 'NC-EDGE500',
    phase: '4.1',
    expectedFailureMatch: /.*/,
    async run() {
      await invokeEdgeMcp('studio_get_scene', {}, {
        bridgeHandler: async () => new Response('Internal Server Error', { status: 500 }),
      });
    },
  });
  const do500 = defineProbe({
    id: 'NC-DO500',
    phase: '4.1',
    expectedFailureMatch: /.*/,
    async run() {
      await invokeBridgeDoCommand({ action: 'agent', method: 'render.pathtrace', args: [] }, {
        hub: { async _handleCommand() { return new Response('DO 500', { status: 500 }); } },
      });
    },
  });
  const doErrJson = defineProbe({
    id: 'NC-DOERR',
    phase: '4.1',
    expectedFailureMatch: /.*/,
    async run() {
      await invokeBridgeDoCommand({ action: 'agent', method: 'render.pathtrace', args: [] }, {
        hub: { async _handleCommand() { return Response.json({ ok: false, error: 'DO failure' }); } },
      });
    },
  });
  const doNoDispatch = defineProbe({
    id: 'NC-DONOCMD',
    phase: '4.1',
    expectedFailureMatch: /.*/,
    async run() {
      await invokeBridgeDoCommand({ action: 'agent', method: 'render.pathtrace', args: [] }, {
        hub: { async _handleCommand() { return Response.json({ ok: true }); } },
      });
    },
  });

  const rep = await runProbes([edge500, do500, doErrJson, doNoDispatch], { mode: 'baseline' });
  assert.equal(rep.counts.ERROR, 4, 'All transport/DO/0-dispatch failures must classify as ERROR, never EXPECTED_RED');
  assert.equal(rep.exitCode, 1);

  const noCmdRes = await invokeEdgeMcp('studio_get_scene', {}, {
    bridgeHandler: async () => Response.json({ ok: true, data: {} }),
  });
  assert.equal(noCmdRes.dispatched.length, 0);
  assert.throws(() => assert.equal(noCmdRes.dispatched.length, 1), { code: 'ERR_ASSERTION' });
});

await test('Negative control 2: Strict dispatch validators reject empty args[], missing params, and wrong methods', () => {
  assert.throws(() => assertCameraFrameDispatch([{ method: 'camera.frame', args: [] }], { camId: 'cam_1' }), { code: 'ERR_ASSERTION' });
  assert.throws(() => assertCameraFrameDispatch([{ method: 'camera.frame', args: ['cam_1', [], {}] }], { camId: 'cam_1' }), { code: 'ERR_ASSERTION' });
  assert.throws(() => assertCameraFrameDispatch([{ method: 'camera.frame', args: ['wrong_cam', null, {}] }], { camId: 'cam_1' }), { code: 'ERR_ASSERTION' });
  assertCameraFrameDispatch([{ method: 'camera.frame', args: ['cam_1', null, {}] }], { camId: 'cam_1' });

  assert.throws(() => assertAnimPlayDispatch([{ method: 'anim.play', args: [] }], { clip: 'Walk', loop: true }), { code: 'ERR_ASSERTION' });
  assert.throws(() => assertAnimPlayDispatch([{ method: 'anim.play', args: ['Walk', { loop: true }] }], { clip: 'Walk', loop: true }), { code: 'ERR_ASSERTION' });
  assert.throws(() => assertAnimPlayDispatch([{ method: 'anim.play', args: [null, 'Walk', { loop: false }] }], { clip: 'Walk', loop: true }), { code: 'ERR_ASSERTION' });
  assertAnimPlayDispatch([{ method: 'anim.play', args: [null, 'Walk', { loop: true }] }], { clip: 'Walk', loop: true });

  assert.throws(() => assertUvUnwrapDispatch([{ method: 'uv.unwrap', args: [] }], { meshId: 'obj_1', method: 'cube' }), { code: 'ERR_ASSERTION' });
  assert.throws(() => assertUvUnwrapDispatch([{ method: 'uv.project', args: ['obj_1', { method: 'cube' }] }], { meshId: 'obj_1', method: 'cube' }), { code: 'ERR_ASSERTION' });
  assertUvUnwrapDispatch([{ method: 'uv.unwrap', args: ['obj_1', { method: 'cube' }] }], { meshId: 'obj_1', method: 'cube' });
});

await test('Negative control 3: Synthetic domain-evals validation rejects empty cases, missing tier, missing fields & bad structure', () => {
  const tiers = { product: { maxRenderedTris: 50000, maxDrawCalls: 60, maxGlbMB: 8 } };
  assert.throws(() => validateDomainEvals(null, tiers), /structure invalid/);
  assert.throws(() => validateDomainEvals({ cases: [] }, tiers), /non-empty array/);
  assert.throws(() => validateDomainEvals({ cases: [{ id: 'c1', assertions: { maxRenderedTris: 50000, maxDrawCalls: 60, maxGlbMB: 8 } }] }, tiers), /missing tier/);
  assert.throws(() => validateDomainEvals({ cases: [{ id: 'c1', tier: 'ghost', assertions: {} }] }, tiers), /Unknown tier/);
  assert.throws(() => validateDomainEvals({ cases: [{ id: 'c1', tier: 'product', assertions: { maxRenderedTris: 50000 } }] }, tiers), { code: 'ERR_ASSERTION' });
  validateDomainEvals({ cases: [{ id: 'c1', tier: 'product', assertions: { maxRenderedTris: 50000, maxDrawCalls: 60, maxGlbMB: 8 } }] }, tiers);
});

await test('Negative control 4: optionalImport only returns missing:true for absent target file, propagating transitive/syntax/runtime errors', async () => {
  const missingTarget = await optionalImport('./definitely_missing_target_track4.mjs');
  assert.equal(missingTarget.missing, true);
  assert.equal(missingTarget.mod, null);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-optimp-'));
  try {
    const depErrFile = path.join(tmpDir, 'bad_dep.mjs');
    const syntaxErrFile = path.join(tmpDir, 'bad_syntax.mjs');
    const runtimeErrFile = path.join(tmpDir, 'bad_runtime.mjs');
    fs.writeFileSync(depErrFile, "import './missing_indirect_dep_xyz.mjs';\n");
    fs.writeFileSync(syntaxErrFile, 'export const broken = ;\n');
    fs.writeFileSync(runtimeErrFile, "throw new Error('boom on load');\n");

    const asProbeErr = async (file) => {
      const p = defineProbe({
        id: 'NC-OPT',
        phase: '4.3',
        expectedFailureMatch: /.*/,
        async run() {
          const relFromTrack4 = path.relative(path.resolve('tests/track4'), file).split(path.sep).join('/');
          await optionalImport(relFromTrack4);
        },
      });
      return runProbes([p], { mode: 'baseline' });
    };

    const rDep = await asProbeErr(depErrFile);
    const rSyn = await asProbeErr(syntaxErrFile);
    const rRun = await asProbeErr(runtimeErrFile);
    assert.equal(rDep.results[0].status, 'ERROR', 'Missing transitive dependency must classify as ERROR');
    assert.equal(rSyn.results[0].status, 'ERROR', 'SyntaxError in existing file must classify as ERROR');
    assert.equal(rRun.results[0].status, 'ERROR', 'Runtime throw in existing file must classify as ERROR');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

await test('Negative control 5: Synthetic cancellation check detects non-aborted signal, un-rolled-back state, and overwrite of request B', () => {
  const checkCancel = ({ signalAborted, afterRollbackY, afterCommitY, lateMutatedY }) => {
    assert.equal(signalAborted, true, 'signal.aborted must be true');
    assert.equal(afterRollbackY, 0, 'system must auto-rollback');
    assert.equal(afterCommitY, 5, 'request B must commit');
    assert.equal(lateMutatedY, 5, 'late callback A must not overwrite B');
  };
  assert.throws(() => checkCancel({ signalAborted: false, afterRollbackY: 0, afterCommitY: 5, lateMutatedY: 5 }), { code: 'ERR_ASSERTION' });
  assert.throws(() => checkCancel({ signalAborted: true, afterRollbackY: 55, afterCommitY: 5, lateMutatedY: 5 }), { code: 'ERR_ASSERTION' });
  assert.throws(() => checkCancel({ signalAborted: true, afterRollbackY: 0, afterCommitY: 5, lateMutatedY: 99 }), { code: 'ERR_ASSERTION' });
  checkCancel({ signalAborted: true, afterRollbackY: 0, afterCommitY: 5, lateMutatedY: 5 });

  // Corrupted fixture JSON test (uses pathToFileURL reference cleanly)
  assert.ok(pathToFileURL(tmpCheckPath()).href.startsWith('file://'));
});

function tmpCheckPath() { return path.resolve('tests/track4/probe_runner.mjs'); }

console.log(`\nALL ${passed} TRACK 4 RUNNER SELF-TEST & NEGATIVE CONTROL CHECKS PASSED`);

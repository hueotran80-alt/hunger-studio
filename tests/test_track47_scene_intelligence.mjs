/**
 * Track 4.7 Scene Intelligence — Runtime Regression & Python/Edge MCP Dispatch Parity Suite.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import * as THREE from 'three';
import { ROOT } from './track4/test_helpers.mjs';
import { createTrack47Probes } from './track4/scene_intel_probes.mjs';
import { makeBox } from './track4/scene_intel_fixtures.mjs';
import { extractSceneGraphSnapshot } from '../js/core/scene-intelligence.js';
import { analyzeSceneSpatialGraph } from '../js/core/scene-spatial-analysis.js';
import { analyzeCameraFraming } from '../js/core/scene-camera-intelligence.js';
import { buildDiagMcpCommand } from '../cloudflare/mcp-diag-dispatch.js';

let passed = 0;
async function test(name, fn) {
  await fn();
  console.log(`  PASS  ${name}`);
  passed += 1;
}

console.log('\nTrack 4.7 Scene Intelligence Suite');
for (const probe of createTrack47Probes()) {
  await test(probe.id, () => probe.run());
}

await test('GROUP-VIS-47-01: nested Group children inherit effectiveVisible cleanly', () => {
  const scene = new THREE.Scene();
  const sysCol = new THREE.Group();
  sysCol.name = 'Scene_Collection';
  sysCol.userData.isSystemObject = true;
  const visGrp = new THREE.Group();
  visGrp.name = 'VisibleGroup';
  const subGrp = new THREE.Group();
  subGrp.name = 'NestedSubGroup';
  subGrp.add(makeBox('Floor', 10, 0.2, 10, [0, -0.1, 0]), makeBox('NestedBlock', 1, 1, 1, [0, 0.5, 0]));
  visGrp.add(subGrp);
  const hidGrp = new THREE.Group();
  hidGrp.visible = false;
  hidGrp.add(makeBox('HiddenChildMesh', 1, 1, 1, [3, 0.5, 0]));
  sysCol.add(visGrp, hidGrp);
  scene.add(sysCol);

  const snap = extractSceneGraphSnapshot(scene);
  assert.equal(snap.meshes.find((m) => m.label === 'NestedBlock')?.effectiveVisible, true);
  assert.equal(snap.meshes.find((m) => m.label === 'HiddenChildMesh')?.effectiveVisible, false);
  const spVis = analyzeSceneSpatialGraph(snap);
  assert.ok(spVis.objects.some((o) => o.name === 'NestedBlock'), 'Visible nested Group child must enter spatial graph');
  assert.ok(!spVis.objects.some((o) => o.name === 'HiddenChildMesh'), 'Hidden Group child must be excluded when onlyVisible=true');
  const cam = new THREE.PerspectiveCamera(50, 1, 0.1, 100);
  cam.position.set(0, 2, 8);
  cam.lookAt(0, 0.5, 0);
  const frVis = analyzeCameraFraming(snap, cam, { viewport: { width: 800, height: 600 } });
  assert.ok(frVis.objects.some((o) => o.name === 'NestedBlock'));
  assert.ok(!frVis.objects.some((o) => o.name === 'HiddenChildMesh'));
});

await test('MCP-PARITY-47: Python mcp_diag_tools.py <-> Edge mcp-diag-dispatch.js 1:1 strict validation', () => {
  const pyBin = fs.existsSync(path.join(ROOT, '.venv/bin/python')) ? path.join(ROOT, '.venv/bin/python') : 'python3';
  const cases = [
    { action: 'diag_intel', camera_id: 'obj_2', options: { tier: 'product', groundY: 0.5, viewport: { width: 1280, height: 720 } } },
    { action: 'diag_spatial', agent_id: 'obj_1', options: { includeSymmetry: false, maxPairs: 25, coplanarTolerance: 0.004 } },
    { action: 'diag_framing', camera_id: 'obj_2', options: { targetIds: ['obj_1'], viewport: { width: 800, height: 600 } } },
    { action: 'diag_framing', camera_id: '', options: {} },
    // Invalid cases that BOTH Python and Edge MUST reject:
    { action: 'diag_intel', camera_id: 123, expectError: true },
    { action: 'diag_intel', camera_id: 'obj_1', options: { cameraId: 'obj_2' }, expectError: true },
    { action: 'diag_spatial', agent_id: 'obj_1', options: { targetId: 'obj_2' }, expectError: true },
    { action: 'diag_spatial', options: { includeSymmetry: 'false' }, expectError: true },
    { action: 'diag_intel', options: { bogusOption: 1 }, expectError: true },
    { action: 'diag_framing', options: { viewport: { width: 100.5, height: 100 } }, expectError: true },
    { action: 'diag_framing', options: { targetIds: [''] }, expectError: true },
  ];

  const pyScript = `
import json, sys
from mcp_diag_tools import build_diag_dispatch
def req_obj(v, label):
    if not isinstance(v, dict): raise ValueError(label)
    return v
def val_id(v, label):
    if not isinstance(v, str) or not v.strip(): raise ValueError(label)
    return v.strip()
cases = json.loads(sys.argv[1])
out = []
for c in cases:
    try:
        m, a = build_diag_dispatch(c.get("action","diag_budget"), c.get("agent_id",""), "", "", "", None, c.get("options"), req_obj, val_id, camera_id=c.get("camera_id",""))
        out.append({"ok": True, "method": m, "args": a})
    except ValueError as e:
        out.append({"ok": False, "error": str(e)})
print(json.dumps(out))
`;
  const pyOut = JSON.parse(execFileSync(pyBin, ['-c', pyScript, JSON.stringify(cases)], { cwd: ROOT, encoding: 'utf8' }));
  assert.equal(pyOut.length, cases.length);

  const reqAgentId = (v, label) => {
    if (typeof v !== 'string' || !v.trim()) throw new Error(label);
    return v.trim();
  };
  for (let i = 0; i < cases.length; i += 1) {
    const c = cases[i];
    let jsRes;
    try {
      const cmd = buildDiagMcpCommand('studio_diag_control', c, { requireAgentIdArg: reqAgentId });
      jsRes = { ok: true, method: cmd.method, args: cmd.args };
    } catch (e) {
      jsRes = { ok: false, error: e.message };
    }
    if (c.expectError) {
      assert.equal(pyOut[i].ok, false, `Python must reject case ${i}: ${JSON.stringify(c)}`);
      assert.equal(jsRes.ok, false, `Edge must reject case ${i}: ${JSON.stringify(c)}`);
    } else {
      assert.equal(pyOut[i].ok, true, `Python rejected valid case ${i}: ${pyOut[i].error}`);
      assert.equal(jsRes.ok, true, `Edge rejected valid case ${i}: ${jsRes.error}`);
      assert.deepEqual(jsRes.method, pyOut[i].method, `Method mismatch on case ${i}`);
      assert.deepEqual(jsRes.args, pyOut[i].args, `Args mismatch on case ${i}`);
    }
  }
});

console.log(`\nALL ${passed} TRACK 4.7 SCENE INTELLIGENCE TESTS PASSED`);

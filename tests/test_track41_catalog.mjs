import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import {
  MCP_CATALOG,
  MCP_TOOL_MAP,
  ALLOWED_TX_MODES,
  toMcpToolDefinitions,
  getToolContract,
  getPolicyByAgentMethod,
  resolveToolTimeoutMs,
  validateCatalogEntries,
} from '../js/agent/mcp-catalog.js';
import { MCP_TOOLS } from '../cloudflare/mcp-endpoint.js';
import { API_TOOL_DEFS } from '../js/agent/agent-manifest.js';
import { ROOT, runPythonJson } from './track4/test_helpers.mjs';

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

await test('Catalog JSON chunks stay <= 500 lines and contain exact 43 valid unique tools', () => {
  const dir = path.join(ROOT, 'js/agent/catalog');
  const files = fs.readdirSync(dir).filter((f) => f.endsWith('.json')).sort();
  assert.deepEqual(files, ['agent-policies.json', 'cloud-export.json', 'core.json', 'diagnostics.json', 'material-render.json', 'modeling-sculpt-anim.json', 'timeline-rig-physics.json', 'video-lookdev.json']);
  for (const f of files) {
    const lines = fs.readFileSync(path.join(dir, f), 'utf8').split('\n').length;
    assert.ok(lines <= 500, `${f} exceeded 500 lines (${lines})`);
  }
  assert.equal(MCP_CATALOG.length, 43);
  assert.equal(MCP_TOOL_MAP.size, 43);
  assert.equal(MCP_TOOLS.length, 43);
  assert.deepEqual(MCP_TOOLS.map((t) => t.name), MCP_CATALOG.map((t) => t.name));
  assert.deepEqual(toMcpToolDefinitions().map((t) => t.name), MCP_CATALOG.map((t) => t.name));
});

await test('Python studio_mcp and Cloudflare Edge consume identical shared JSON catalog', () => {
  const py = runPythonJson(`
import json, studio_mcp
fast_names = [t.name for t in studio_mcp.mcp._tool_manager.list_tools()]
print(json.dumps({
    "catalogNames": [e["name"] for e in studio_mcp.MCP_CATALOG],
    "fastNames": fast_names,
    "pathtraceTimeout": studio_mcp.get_tool_timeout_ms("studio_render_pathtrace"),
    "cappedTimeout": studio_mcp.get_tool_timeout_ms("studio_render_pathtrace", 999999),
    "clearTimeout": studio_mcp.get_tool_timeout_ms("studio_clear_scene"),
    "txModes": sorted(list({e["policy"]["txMode"] for e in studio_mcp.MCP_CATALOG})),
}))
`);
  assert.deepEqual(py.catalogNames, MCP_CATALOG.map((t) => t.name));
  assert.deepEqual([...py.fastNames].sort(), MCP_CATALOG.map((t) => t.name).sort());
  assert.equal(py.pathtraceTimeout, resolveToolTimeoutMs('studio_render_pathtrace'));
  assert.equal(py.cappedTimeout, 120000);
  assert.equal(py.clearTimeout, resolveToolTimeoutMs('studio_clear_scene'));
  for (const m of py.txModes) assert.ok(ALLOWED_TX_MODES.includes(m));
});

await test('Mapped agent methods in catalog exist in AgentManifest and resolve consistent policies', () => {
  const manifestIds = new Set(API_TOOL_DEFS.map((d) => d.id));
  const missing = [];
  for (const entry of MCP_CATALOG) {
    for (const method of entry.target?.methods || []) {
      if (!manifestIds.has(method)) missing.push(`${entry.name} -> ${method}`);
      const policy = getPolicyByAgentMethod(method);
      assert.ok(policy, `Missing method policy for ${method}`);
      assert.ok(policy.maxMs <= 120000);
    }
  }
  assert.deepEqual(missing, [], `Missing handlers in agent-manifest.js: ${missing.join(', ')}`);

  assert.equal(getToolContract('studio_clear_scene')?.policy.requireConfirm, true);
  assert.equal(getToolContract('studio_get_scene')?.policy.readOnly, true);
  assert.equal(getPolicyByAgentMethod('history.clear')?.destructive, true);
  assert.equal(getPolicyByAgentMethod('sculpt.diagnose')?.readOnly, true);
  assert.equal(getPolicyByAgentMethod('sculpt.voxelRemesh')?.readOnly, false);
  assert.equal(getPolicyByAgentMethod('uv.diagnose')?.readOnly, true);
  assert.equal(getPolicyByAgentMethod('edit.status')?.readOnly, true);
  assert.equal(getPolicyByAgentMethod('edit.extrude')?.readOnly, false);
  assert.equal(getPolicyByAgentMethod('modifier.types')?.readOnly, true);
  assert.equal(getPolicyByAgentMethod('modifier.add')?.readOnly, false);
  assert.equal(getPolicyByAgentMethod('cad.inspect')?.readOnly, true);
  assert.equal(getPolicyByAgentMethod('timeline.status')?.readOnly, true);
  assert.equal(getPolicyByAgentMethod('timeline.evalCurve')?.readOnly, true);
  assert.equal(getPolicyByAgentMethod('timeline.insertKeyframe')?.readOnly, false);
  assert.equal(getPolicyByAgentMethod('timeline.simplifyCurve')?.readOnly, false);
  assert.equal(getPolicyByAgentMethod('physics.listJoints')?.readOnly, true);
  assert.equal(getPolicyByAgentMethod('physics.createJoint')?.readOnly, false);
  assert.equal(getPolicyByAgentMethod('physics.bake')?.readOnly, false);
  assert.equal(getPolicyByAgentMethod('rig.status')?.readOnly, true);
  assert.equal(getPolicyByAgentMethod('rig.inspectWeights')?.readOnly, true);
  assert.equal(getPolicyByAgentMethod('rig.inspectSpringBones')?.readOnly, true);
  assert.equal(getPolicyByAgentMethod('rig.solveTwoBoneIK')?.readOnly, false);
  assert.equal(getPolicyByAgentMethod('rig.updateSpringBone')?.readOnly, false);
  assert.equal(getPolicyByAgentMethod('cad.fillet')?.readOnly, false);
  assert.equal(getPolicyByAgentMethod('shader.listNodeTypes')?.readOnly, true);
  assert.equal(getPolicyByAgentMethod('shader.inspect')?.readOnly, true);
  assert.equal(getPolicyByAgentMethod('shader.create')?.readOnly, false);
  assert.equal(getPolicyByAgentMethod('paintLayer.status')?.readOnly, true);
  assert.equal(getPolicyByAgentMethod('paintLayer.list')?.readOnly, true);
  assert.equal(getPolicyByAgentMethod('paintLayer.stroke')?.readOnly, false);
  assert.equal(getPolicyByAgentMethod('bake.listModes')?.readOnly, true);
  assert.equal(getPolicyByAgentMethod('bake.map')?.readOnly, false);
  assert.equal(getPolicyByAgentMethod('diag.budget')?.readOnly, true);
  assert.equal(getPolicyByAgentMethod('diag.mesh')?.readOnly, true);
  assert.equal(getPolicyByAgentMethod('diag.scene')?.readOnly, true);
  assert.equal(getPolicyByAgentMethod('diag.repairMesh')?.readOnly, false);
  assert.equal(getPolicyByAgentMethod('diag.repairMesh')?.txMode, 'deep');
  assert.equal(getPolicyByAgentMethod('lod.status')?.readOnly, true);
  assert.equal(getPolicyByAgentMethod('lod.enableAutoLOD')?.txMode, 'deep');
  assert.equal(getPolicyByAgentMethod('lod.setDetail')?.txMode, 'deep');
  assert.equal(getPolicyByAgentMethod('lod.disableAutoLOD')?.txMode, 'deep');
  assert.equal(getPolicyByAgentMethod('collection.tree')?.readOnly, true);
  assert.equal(getPolicyByAgentMethod('collection.create')?.txMode, 'shallow');
  assert.equal(getPolicyByAgentMethod('video.status')?.readOnly, true);
  assert.equal(getPolicyByAgentMethod('video.probe')?.readOnly, true);
  assert.equal(getPolicyByAgentMethod('video.render')?.txMode, 'external');
  assert.equal(getPolicyByAgentMethod('video.render')?.externalSideEffect, true);
  assert.equal(getPolicyByAgentMethod('video.discard')?.txMode, 'external');
  assert.equal(getPolicyByAgentMethod('lookdev.presets')?.readOnly, true);
  assert.equal(getPolicyByAgentMethod('lookdev.read')?.readOnly, true);
  assert.equal(getPolicyByAgentMethod('lookdev.validate')?.readOnly, true);
  assert.equal(getPolicyByAgentMethod('lookdev.audit')?.readOnly, true);
  assert.equal(getPolicyByAgentMethod('lookdev.apply')?.txMode, 'deep');
});

await test('Negative controls: duplicate ID, bad txMode, timeout > 120000, missing target throw', () => {
  const valid = structuredClone(MCP_CATALOG[0]);
  assert.throws(() => validateCatalogEntries([valid, valid]), /Duplicate tool name/);

  const badTx = structuredClone(MCP_CATALOG[0]);
  badTx.policy.txMode = 'yolo';
  assert.throws(() => validateCatalogEntries([badTx]), /invalid txMode/);

  const badMax = structuredClone(MCP_CATALOG[0]);
  badMax.timeout.maxMs = 999999;
  assert.throws(() => validateCatalogEntries([badMax]), /invalid timeout bounds/);

  const noTarget = structuredClone(MCP_CATALOG[0]);
  delete noTarget.target;
  assert.throws(() => validateCatalogEntries([noTarget]), /missing target definition/);
});

console.log(`\nALL ${passed} TRACK 4.1.1 SHARED CATALOG CHECKS PASSED`);

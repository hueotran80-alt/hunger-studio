/**
 * Track 4.2.2 Behavioral Regressions — AUD-AGT-03 (studio_uv_unwrap / uv.unwrap)
 * & AUD-AGT-04 (PBR archetypes SSOT, gold <= 1.0, baseColor override & slot applySpec).
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as THREE from 'three';

import { createAgent } from '../js/agent/agent-api.js';
import { CommandRegistry } from '../js/core/command-registry.js';
import { syncAgentToolsToRegistry } from '../js/agent/agent-registry-sync.js';
import { calibratePBR, hexToLinearRgb } from '../js/core/pbr-calibrator.js';
import {
  ROOT,
  withDomStubs,
  makeSceneFixture,
  invokeEdgeMcp,
  invokeEdgeMcpRpc,
  runPythonJson,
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

await test('AUD-AGT-03 MCP parity: studio_uv_unwrap routes cube and smart to uv.unwrap across Python & Edge', async () => {
  const edgeCube = await invokeEdgeMcp('studio_uv_unwrap', { agent_id: 'obj_1', method: 'cube', options: { margin: 0.04, method: 'smart' } });
  const edgeSmart = await invokeEdgeMcp('studio_uv_unwrap', { agent_id: 'obj_1', method: 'smart', options: { angleLimit: 55 } });
  const edgePack = await invokeEdgeMcp('studio_uv_unwrap', { agent_id: 'obj_1', method: 'pack', options: { margin: 0.03 } });
  const edgeList = await invokeEdgeMcp('studio_uv_unwrap', { agent_id: 'obj_1', method: 'list' });

  assert.equal(edgeCube.dispatched[0].method, 'uv.unwrap');
  assert.deepEqual(edgeCube.dispatched[0].args, ['obj_1', { margin: 0.04, method: 'cube' }]);
  assert.equal(edgeSmart.dispatched[0].method, 'uv.unwrap');
  assert.deepEqual(edgeSmart.dispatched[0].args, ['obj_1', { angleLimit: 55, method: 'smart' }]);
  assert.equal(edgePack.dispatched[0].method, 'uv.pack');
  assert.equal(edgeList.dispatched[0].method, 'uv.list');

  const py = runPythonJson(`
import json, studio_mcp
captured = []
orig = studio_mcp._request
def fake_req(path, payload=None, method="GET", **kwargs):
    captured.append(payload)
    return {"ok": True, "data": {}}
studio_mcp._request = fake_req
try:
    studio_mcp.studio_uv_unwrap("obj_1", method="cube", options={"margin": 0.04, "method": "smart"})
    studio_mcp.studio_uv_unwrap("obj_1", method="smart", options={"angleLimit": 55})
    studio_mcp.studio_uv_unwrap("obj_1", method="pack", options={"margin": 0.03})
    studio_mcp.studio_uv_unwrap("obj_1", method="list")
finally:
    studio_mcp._request = orig
print(json.dumps([{"method": c["method"], "args": c["args"]} for c in captured]))
`);
  assert.deepEqual(py, [
    { method: 'uv.unwrap', args: ['obj_1', { margin: 0.04, method: 'cube' }] },
    { method: 'uv.unwrap', args: ['obj_1', { angleLimit: 55, method: 'smart' }] },
    { method: 'uv.pack', args: ['obj_1', { margin: 0.03 }] },
    { method: 'uv.list', args: ['obj_1'] },
  ]);
});

await test('AUD-AGT-03 runtime: uv.unwrap generates finite [0,1] UVs, preserves tris, supports undo/redo, keeps xatlas in 4.5A', async () => {
  await withDomStubs(async () => {
    const fx = makeSceneFixture();
    const geom = new THREE.BoxGeometry(1, 1, 1);
    const origUv = new Float32Array(geom.attributes.uv.array);
    const mesh = new THREE.Mesh(geom, new THREE.MeshStandardMaterial());
    mesh.name = 'UvMesh';
    fx.sm.addObject(mesh);

    const agent = await createAgent(fx.app);
    const reg = new CommandRegistry({ sceneManager: fx.sm, txManager: agent._tx, agent });
    await syncAgentToolsToRegistry({ commandRegistry: reg, sceneManager: fx.sm, agent });

    const id = (await agent.scene.find({ name: 'UvMesh' })).data[0].agentId;
    const cubeRes = await reg.invokeTool('uv.unwrap', [id, { method: 'cube', margin: 0.02 }], { enforcePolicy: true, caller: 'bridge' });
    assert.equal(cubeRes.ok, true, `uv.unwrap(cube) failed: ${JSON.stringify(cubeRes)}`);
    assert.ok(cubeRes.data.charts >= 1);

    const uvAttr = mesh.geometry.getAttribute('uv');
    assert.ok(uvAttr && uvAttr.count === 36, 'Cube unwrap must preserve 12 triangles = 36 non-indexed vertices');
    for (let i = 0; i < uvAttr.array.length; i += 1) {
      assert.ok(Number.isFinite(uvAttr.array[i]) && uvAttr.array[i] >= 0 && uvAttr.array[i] <= 1, `UV[${i}] out of [0,1]: ${uvAttr.array[i]}`);
    }

    const afterCubeUv = new Float32Array(uvAttr.array);
    fx.sm.undo();
    assert.deepEqual(new Float32Array(mesh.geometry.getAttribute('uv').array), origUv, 'undo must restore pre-unwrap UV buffer');
    fx.sm.redo();
    assert.deepEqual(new Float32Array(mesh.geometry.getAttribute('uv').array), afterCubeUv, 'redo must restore unwrapped UV buffer');

    // Track 4.5A wires xatlas into uv.unwrap while angle (ABF++) stays E_UNSUPPORTED
    const xatRes = await reg.invokeTool('uv.unwrap', [id, { method: 'xatlas', margin: 0.02 }], { enforcePolicy: true, caller: 'bridge' });
    assert.equal(xatRes.ok, true, `uv.unwrap(xatlas) failed: ${JSON.stringify(xatRes)}`);
    assert.equal(xatRes.data.method, 'xatlas');
    assert.ok(xatRes.data.charts >= 1);
    const angRes = await reg.invokeTool('uv.unwrap', [id, { method: 'angle' }], { enforcePolicy: true, caller: 'bridge' });
    assert.equal(angRes.error?.code, 'E_UNSUPPORTED');
  });
});

await test('AUD-AGT-04 parity: pbr-archetypes JSON SSOT matches Python & Edge, gold <= 1.0, overrides win over stale colorLinear', async () => {
  const archPath = path.join(ROOT, '.agents/skills/hunger-surface-pbr/references/pbr-archetypes.json');
  const arch = JSON.parse(fs.readFileSync(archPath, 'utf8'));
  assert.ok(arch.materials.gold.colorLinear.every((c) => c <= 1.0), `gold.colorLinear exceeds 1.0: ${JSON.stringify(arch.materials.gold.colorLinear)}`);

  // Edge /mcp studio_material_catalog local fallback matches file SSOT exactly (provenance + normalized gold)
  const edgeCatRpc = await invokeEdgeMcpRpc('tools/call', { name: 'studio_material_catalog', arguments: {} }, {
    bridgeHandler: () => Response.json({ ok: false, error: { code: 'E_DISABLED' } }, { status: 503 }),
  });
  const edgeCat = JSON.parse(edgeCatRpc.json.result.content[0].text).data;
  assert.deepEqual(edgeCat.materials.gold, arch.materials.gold);

  // Edge override baseColor drops stale colorLinear from archetype; HDR colorLinear drops stale baseColor
  const edgeOverride = await invokeEdgeMcp('studio_material_calibrate', {
    archetype: 'gold',
    spec: { baseColor: '#ff0000' },
  });
  const dispatchedSpec = edgeOverride.dispatched[0].args[0];
  assert.equal(dispatchedSpec.baseColor, '#ff0000');
  assert.equal(dispatchedSpec.colorLinear, undefined, 'Edge resolveMaterialArchetype must drop stale colorLinear on baseColor override');

  const edgeHdr = await invokeEdgeMcp('studio_material_calibrate', {
    archetype: 'gold',
    spec: { colorLinear: [2.2, 1.5, 0.8] },
  });
  assert.deepEqual(edgeHdr.dispatched[0].args[0].colorLinear, [2.2, 1.5, 0.8]);
  assert.equal(edgeHdr.dispatched[0].args[0].baseColor, undefined, 'Edge must drop stale baseColor when colorLinear override is supplied');

  // Python _resolve_archetype mirrors Edge identically
  const py = runPythonJson(`
import json, studio_mcp
ov = studio_mcp._resolve_archetype("gold", None, {"baseColor": "#ff0000"})[0]
hdr = studio_mcp._resolve_archetype("gold", None, {"colorLinear": [2.2, 1.5, 0.8]})[0]
cat = json.loads(studio_mcp.studio_material_catalog())["data"]
print(json.dumps({"ov": ov, "hdr": hdr, "gold": cat["materials"]["gold"]}))
`);
  assert.deepEqual(py.gold, arch.materials.gold);
  assert.equal(py.ov.baseColor, '#ff0000');
  assert.equal(py.ov.colorLinear, undefined);
  assert.deepEqual(py.hdr.colorLinear, [2.2, 1.5, 0.8]);
  assert.equal(py.hdr.baseColor, undefined);

  // calibratePBR direct: baseColor wins over mismatched colorLinear; HDR colorLinear alone stays > 1.0
  const cal = calibratePBR({ baseColor: '#ff0000', colorLinear: [1.0, 0.773, 0.307] });
  assert.equal(cal.spec.baseColor, '#ff0000');
  assert.deepEqual(cal.spec.colorLinear, hexToLinearRgb('#ff0000'));
  const hdrCal = calibratePBR({ colorLinear: [2.5, 1.2, 0.4], metalness: 1 });
  assert.deepEqual(hdrCal.spec.colorLinear, [2.5, 1.2, 0.4]);
});

await test('AUD-AGT-04 runtime: agent.material.applySpec overrides archetype gold with #ff0000 per slot and supports undo/redo', async () => {
  await withDomStubs(async () => {
    const fx = makeSceneFixture();
    const m0 = new THREE.MeshStandardMaterial({ color: 0xffffff });
    const m1 = new THREE.MeshStandardMaterial({ color: 0x0000ff });
    const geom = new THREE.BoxGeometry(1, 1, 1);
    const mesh = new THREE.Mesh(geom, [m0, m1]);
    mesh.name = 'MultiSlotMesh';
    fx.sm.addObject(mesh);

    const agent = await createAgent(fx.app);
    const reg = new CommandRegistry({ sceneManager: fx.sm, txManager: agent._tx, agent });
    await syncAgentToolsToRegistry({ commandRegistry: reg, sceneManager: fx.sm, agent });

    const id = (await agent.scene.find({ name: 'MultiSlotMesh' })).data[0].agentId;
    const edgeCal = await invokeEdgeMcp('studio_material_apply', {
      target: id,
      archetype: 'gold',
      spec: { baseColor: '#ff0000' },
      options: { slotIndex: 0 },
    });
    const [targetId, spec, opts] = edgeCal.dispatched[0].args;
    const applied = await reg.invokeTool('material.applySpec', [targetId, spec, opts], { enforcePolicy: true, caller: 'bridge' });
    assert.equal(applied.ok, true, `applySpec failed: ${JSON.stringify(applied)}`);
    assert.equal(mesh.material[0].color.getHex(), 0xff0000, 'Slot 0 must apply #ff0000 override instead of stale gold');
    assert.equal(mesh.material[1].color.getHex(), 0x0000ff, 'Untargeted slot 1 must stay untouched');

    fx.sm.undo();
    assert.equal(mesh.material[0].color.getHex(), 0xffffff, 'undo must restore slot 0 color');
    fx.sm.redo();
    assert.equal(mesh.material[0].color.getHex(), 0xff0000, 'redo must reapply slot 0 override');
  });
});

console.log(`\n${passed} TRACK 4.2.2 UV & PBR TESTS PASSED`);

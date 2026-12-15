/**
 * Track 4.2.1 Behavioral Regressions — AUD-AGT-01 (camera.frame) & AUD-AGT-02 (studio_animation_control / anim.*).
 */
import assert from 'node:assert/strict';
import * as THREE from 'three';

import { createAgent } from '../js/agent/agent-api.js';
import { CommandRegistry } from '../js/core/command-registry.js';
import { syncAgentToolsToRegistry } from '../js/agent/agent-registry-sync.js';
import { CameraManager } from '../js/core/camera-manager.js';
import {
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

function makeAnimatedMesh(name, clipNames = ['Walk']) {
  const mesh = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial());
  mesh.name = name;
  mesh.animations = clipNames.map(
    (clipName) => new THREE.AnimationClip(clipName, 1.0, [new THREE.NumberKeyframeTrack('.position[x]', [0, 1], [0, 2])]),
  );
  return mesh;
}

await test('AUD-AGT-01 MCP parity: studio_camera_frame normalizes target_ids across Python & Edge and rejects bad items', async () => {
  const edgeOmit = await invokeEdgeMcp('studio_camera_frame', { agent_id: 'cam_1' });
  const edgeNull = await invokeEdgeMcp('studio_camera_frame', { agent_id: 'cam_1', target_ids: null });
  const edgeEmpty = await invokeEdgeMcp('studio_camera_frame', { agent_id: 'cam_1', target_ids: [] });
  const edgeOne = await invokeEdgeMcp('studio_camera_frame', { agent_id: 'cam_1', target_ids: ['obj_1'] });
  const edgeMany = await invokeEdgeMcp('studio_camera_frame', { agent_id: 'cam_1', target_ids: ['obj_1', 'obj_2'] });

  assert.deepEqual(edgeOmit.dispatched[0].args, ['cam_1', null, {}]);
  assert.deepEqual(edgeNull.dispatched[0].args, ['cam_1', null, {}]);
  assert.deepEqual(edgeEmpty.dispatched[0].args, ['cam_1', null, {}]);
  assert.deepEqual(edgeOne.dispatched[0].args, ['cam_1', 'obj_1', {}]);
  assert.deepEqual(edgeMany.dispatched[0].args, ['cam_1', ['obj_1', 'obj_2'], {}]);

  await assert.rejects(() => invokeEdgeMcpRpc('tools/call', {
    name: 'studio_camera_frame',
    arguments: { agent_id: 'cam_1', target_ids: [''] },
  }));

  const py = runPythonJson(`
import json, studio_mcp
captured = []
orig = studio_mcp._request
def fake_req(path, payload=None, method="GET", **kwargs):
    captured.append(payload)
    return {"ok": True, "data": {"framed": True}}
studio_mcp._request = fake_req
try:
    studio_mcp.studio_camera_frame("cam_1")
    studio_mcp.studio_camera_frame("cam_1", [])
    studio_mcp.studio_camera_frame("cam_1", ["obj_1"])
    studio_mcp.studio_camera_frame("cam_1", ["obj_1", "obj_2"])
    bad = studio_mcp.studio_camera_frame("cam_1", [""])
finally:
    studio_mcp._request = orig
print(json.dumps({"calls": [{"method": c["method"], "args": c["args"]} for c in captured], "bad": json.loads(bad)}))
`);
  assert.deepEqual(py.calls, [
    { method: 'camera.frame', args: ['cam_1', null, {}] },
    { method: 'camera.frame', args: ['cam_1', null, {}] },
    { method: 'camera.frame', args: ['cam_1', 'obj_1', {}] },
    { method: 'camera.frame', args: ['cam_1', ['obj_1', 'obj_2'], {}] },
  ]);
  assert.equal(py.bad.ok, false);
  assert.equal(py.bad.error.code, 'E_INVALID_ARG');
});

await test('AUD-AGT-01 runtime: camera.frame frames selection on []/null, single target, multi-target union & undo/redo', async () => {
  await withDomStubs(async () => {
    const fx = makeSceneFixture();
    fx.engine.scene = fx.scene;
    fx.engine.viewport = { clientWidth: 800, clientHeight: 600 };
    const cm = new CameraManager(fx.engine, { sceneManager: fx.sm });
    fx.app.cameraManager = cm;

    const camGroup = cm.createCamera({ name: 'ShotCam', position: { x: 0, y: 0, z: 5 }, target: { x: 0, y: 0, z: 0 } });
    const b1 = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial());
    b1.name = 'LeftBox';
    b1.position.set(-5, 0, 0);
    const b2 = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial());
    b2.name = 'RightBox';
    b2.position.set(5, 0, 0);
    fx.sm.addObject(b1);
    fx.sm.addObject(b2);

    const agent = await createAgent(fx.app);
    const reg = new CommandRegistry({ sceneManager: fx.sm, txManager: agent._tx, agent });
    await syncAgentToolsToRegistry({ commandRegistry: reg, sceneManager: fx.sm, agent });

    const cams = await agent.camera.list();
    const camId = cams.data[0].agentId;
    const found1 = await agent.scene.find({ name: 'LeftBox' });
    const found2 = await agent.scene.find({ name: 'RightBox' });
    const id1 = found1.data[0].agentId;
    const id2 = found2.data[0].agentId;

    // 0 selection + [] -> E_NOT_FOUND
    const emptySel = await reg.invokeTool('camera.frame', [camId, [], {}], { enforcePolicy: true, caller: 'bridge' });
    assert.equal(emptySel.ok, false);
    assert.equal(emptySel.error?.code, 'E_NOT_FOUND');

    // Selection fallback when targetId is [] or null
    fx.sm.setSelection([b1]);
    const origPos = camGroup.position.clone();
    const frameSel = await reg.invokeTool('camera.frame', [camId, [], {}], { enforcePolicy: true, caller: 'bridge' });
    assert.equal(frameSel.ok, true);
    assert.equal(frameSel.data.targetId, null);
    assert.ok(camGroup.position.distanceTo(origPos) > 0.1);
    const singlePos = camGroup.position.clone();

    // Multi-target union moves camera farther back to encompass [-5..5]
    const frameUnion = await reg.invokeTool('camera.frame', [camId, [id1, id2], { fillRatio: 0.8 }], { enforcePolicy: true, caller: 'bridge' });
    assert.equal(frameUnion.ok, true, `Multi-target frame failed: ${JSON.stringify(frameUnion)}`);
    assert.deepEqual(frameUnion.data.targetIds, [id1, id2]);
    assert.ok(camGroup.position.distanceTo(new THREE.Vector3(0, 0, 0)) > singlePos.distanceTo(b1.position), 'Union framing must stand back to fit both spaced targets');

    // Undo / redo preserves camera transform
    const unionPos = camGroup.position.clone();
    fx.sm.undo();
    assert.ok(camGroup.position.distanceTo(singlePos) < 1e-4, 'Undo must restore prior framed camera position');
    fx.sm.redo();
    assert.ok(camGroup.position.distanceTo(unionPos) < 1e-4, 'Redo must restore union framed camera position');

    // Bad scalar/array target rejection
    await assert.rejects(
      () => reg.invokeTool('camera.frame', [camId, '', {}], { enforcePolicy: true, caller: 'bridge' }),
      (err) => err?.code === 'E_INVALID_ARG',
    );
    await assert.rejects(
      () => reg.invokeTool('camera.frame', [camId, [''], {}], { enforcePolicy: true, caller: 'bridge' }),
      (err) => err?.code === 'E_INVALID_ARG',
    );
  });
});

await test('AUD-AGT-02 MCP parity: studio_animation_control keeps agentId at arg[0] for all 5 actions across Python & Edge', async () => {
  const cases = [
    [{ action: 'clips' }, 'anim.clips', [null]],
    [{ action: 'clips', agent_id: 'obj_1' }, 'anim.clips', ['obj_1']],
    [{ action: 'play', clip: 'Walk', loop: false }, 'anim.play', [null, 'Walk', { loop: false }]],
    [{ action: 'play', agent_id: 'obj_1', clip: 'Walk', loop: true }, 'anim.play', ['obj_1', 'Walk', { loop: true }]],
    [{ action: 'pause' }, 'anim.pause', [null]],
    [{ action: 'stop', agent_id: 'obj_2' }, 'anim.stop', ['obj_2']],
    [{ action: 'seek', time: 1.5 }, 'anim.seek', [null, 1.5]],
  ];

  for (const [input, method, expectedArgs] of cases) {
    const edge = await invokeEdgeMcp('studio_animation_control', input);
    assert.equal(edge.dispatched[0].method, method);
    assert.deepEqual(edge.dispatched[0].args, expectedArgs);
  }
  await assert.rejects(() => invokeEdgeMcpRpc('tools/call', {
    name: 'studio_animation_control',
    arguments: { action: 'seek', time: -1 },
  }));
  await assert.rejects(() => invokeEdgeMcpRpc('tools/call', {
    name: 'studio_animation_control',
    arguments: { action: 'play', clip: '' },
  }));

  const py = runPythonJson(`
import json, studio_mcp
captured = []
orig = studio_mcp._request
def fake_req(path, payload=None, method="GET", **kwargs):
    captured.append(payload)
    return {"ok": True, "data": {}}
studio_mcp._request = fake_req
try:
    studio_mcp.studio_animation_control(action="clips")
    studio_mcp.studio_animation_control(action="clips", agent_id="obj_1")
    studio_mcp.studio_animation_control(action="play", clip="Walk", loop=False)
    studio_mcp.studio_animation_control(action="play", agent_id="obj_1", clip="Walk", loop=True)
    studio_mcp.studio_animation_control(action="pause")
    studio_mcp.studio_animation_control(action="stop", agent_id="obj_2")
    studio_mcp.studio_animation_control(action="seek", time=1.5)
    bad_seek = json.loads(studio_mcp.studio_animation_control(action="seek", time=-1))
    bad_play = json.loads(studio_mcp.studio_animation_control(action="play", clip=""))
finally:
    studio_mcp._request = orig
print(json.dumps({"calls": [{"method": c["method"], "args": c["args"]} for c in captured], "badSeek": bad_seek, "badPlay": bad_play}))
`);
  assert.deepEqual(
    py.calls,
    cases.map(([, method, args]) => ({ method, args })),
  );
  assert.equal(py.badSeek.error.code, 'E_INVALID_ARG');
  assert.equal(py.badPlay.error.code, 'E_INVALID_ARG');
});

await test('AUD-AGT-02 runtime: anim.* resolves 0 / 1 / ambiguous / selected animated objects safely across actions', async () => {
  await withDomStubs(async () => {
    const fx = makeSceneFixture();
    fx.engine.addRenderCallback = () => () => {};
    const agent = await createAgent(fx.app);
    const reg = new CommandRegistry({ sceneManager: fx.sm, txManager: agent._tx, agent });
    await syncAgentToolsToRegistry({ commandRegistry: reg, sceneManager: fx.sm, agent });

    // 0 animated objects -> clear E_NOT_FOUND across actions
    for (const [m, a] of [['anim.clips', [null]], ['anim.play', [null, 'Walk']], ['anim.pause', [null]], ['anim.stop', [null]], ['anim.seek', [null, 0.2]]]) {
      const r = await reg.invokeTool(m, a, { enforcePolicy: true, caller: 'bridge' });
      assert.equal(r.ok, false, `${m} must fail on 0 animated objects`);
      assert.equal(r.error?.code, 'E_NOT_FOUND', `${m} returned ${r.error?.code}`);
    }

    // 1 animated object -> resolves automatically with concrete agentId
    const bot1 = makeAnimatedMesh('BotA', ['Walk', 'Idle']);
    fx.sm.addObject(bot1);
    const clips1 = await reg.invokeTool('anim.clips', [null], { enforcePolicy: true, caller: 'bridge' });
    assert.equal(clips1.ok, true);
    assert.equal(clips1.data.length, 2);
    const bot1Id = bot1.userData.agentId;
    const played = await reg.invokeTool('anim.play', [null, 'Walk', { loop: false }], { enforcePolicy: true, caller: 'bridge' });
    assert.equal(played.ok, true);
    assert.equal(played.data.id, bot1Id);
    const sought = await reg.invokeTool('anim.seek', [null, 0.4], { enforcePolicy: true, caller: 'bridge' });
    assert.equal(sought.ok, true);
    assert.equal(sought.data.id, bot1Id);
    const paused = await reg.invokeTool('anim.pause', [null], { enforcePolicy: true, caller: 'bridge' });
    assert.equal(paused.ok, true);
    assert.equal(paused.data.paused, true);
    const blended = await reg.invokeTool('anim.blend', [null, [{ clipId: 'Idle', weight: 0.5 }], {}], { enforcePolicy: true, caller: 'bridge' });
    assert.equal(blended.ok, true);
    const stopped = await reg.invokeTool('anim.stop', [null], { enforcePolicy: true, caller: 'bridge' });
    assert.equal(stopped.ok, true);
    assert.equal(stopped.data.stopped, true);

    // 2 animated objects + no selection -> E_INVALID_ARG (never silently picks first)
    const bot2 = makeAnimatedMesh('BotB', ['Walk']);
    fx.sm.addObject(bot2);
    fx.sm.setSelection([]);
    const ambig = await reg.invokeTool('anim.play', [null, 'Walk', {}], { enforcePolicy: true, caller: 'bridge' });
    assert.equal(ambig.ok, false);
    assert.equal(ambig.error?.code, 'E_INVALID_ARG');

    // Selecting exactly 1 animated object disambiguates!
    fx.sm.setSelection([bot2]);
    const resolvedSel = await reg.invokeTool('anim.play', [null, 'Walk', {}], { enforcePolicy: true, caller: 'bridge' });
    assert.equal(resolvedSel.ok, true);
    assert.equal(resolvedSel.data.id, bot2.userData.agentId);

    // Selecting both animated objects is still ambiguous -> E_INVALID_ARG
    fx.sm.setSelection([bot1, bot2]);
    const ambigSel = await reg.invokeTool('anim.clips', [null], { enforcePolicy: true, caller: 'bridge' });
    assert.equal(ambigSel.ok, false);
    assert.equal(ambigSel.error?.code, 'E_INVALID_ARG');
  });
});

console.log(`\n${passed} TRACK 4.2.1 CAMERA & ANIMATION TESTS PASSED`);

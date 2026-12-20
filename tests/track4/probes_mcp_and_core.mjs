/**
 * Track 4.0.1 RED probes: MCP parity, PBR calibration, Export, RapidAPI & Core gaps.
 */
import { glb1024 } from './glb-fixture.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as THREE from 'three';

import { createAgent } from '../../js/agent/agent-api.js';
import { calibratePBR } from '../../js/core/pbr-calibrator.js';
import { RapidStudio } from '../../js/scripting/rapid-api.js';
import { defineProbe } from './probe_runner.mjs';
import { ROOT, withFileReaderStub, withDomStubs, makeSceneFixture, invokeEdgeMcp, invokeEdgeMcpRpc, runPythonJson, assertCameraFrameDispatch, assertAnimPlayDispatch, assertUvUnwrapDispatch } from './test_helpers.mjs';

export const MCP_CORE_PROBES = [
  defineProbe({
    id: 'RED-01a',
    phase: '4.2',
    expectRed: false,
    expectedFailureMatch: /raw empty array|target_ids|\[\]/,
    async run() {
      const res = await invokeEdgeMcp('studio_camera_frame', { agent_id: 'cam_1' });
      assertCameraFrameDispatch(res.dispatched, { camId: 'cam_1' });
    },
  }),

  defineProbe({
    id: 'RED-01b',
    phase: '4.2',
    expectRed: false,
    expectedFailureMatch: /E_NOT_FOUND Object '' is not in the scene/,
    run: () => withDomStubs(async () => {
      const { app, sm, cm, cam } = makeSceneFixture();
      const camGroup = new THREE.Group();
      camGroup.name = 'ShotCam';
      camGroup.add(cam);
      sm.addObject(camGroup);
      cm.cameras = [{ group: camGroup, camera: cam }];
      const agent = await createAgent(app);
      const cams = await agent.camera.list();
      const camId = cams.data?.[0]?.agentId;
      assert.ok(camId, 'Camera ID must exist in fixture');
      const res = await agent.camera.frame(camId, [], {});
      assert.equal(res.ok, true, `agent.camera.frame(camId, [], {}) failed: ${res.error?.code} ${res.error?.message}`);
    }),
  }),

  defineProbe({
    id: 'RED-02a',
    phase: '4.2',
    expectRed: false,
    expectedFailureMatch: /pushed clip "Walk" into arg 0/,
    async run() {
      const res = await invokeEdgeMcp('studio_animation_control', { action: 'play', clip: 'Walk', loop: true });
      assertAnimPlayDispatch(res.dispatched, { clip: 'Walk', loop: true });
    },
  }),

  defineProbe({
    id: 'RED-02b',
    phase: '4.2',
    expectRed: false,
    expectedFailureMatch: /anim\.play.*failed|E_NOT_FOUND|E_INVALID_ARG/,
    run: () => withDomStubs(async () => {
      const { app, sm, engine } = makeSceneFixture();
      engine.addRenderCallback = () => () => {};
      const actor = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial());
      actor.name = 'Actor';
      actor.animations = [new THREE.AnimationClip('Walk', 1, [new THREE.NumberKeyframeTrack('.position[x]', [0, 1], [0, 1])])];
      sm.addObject(actor);
      const agent = await createAgent(app);
      const res = await agent.anim.play(null, 'Walk');
      assert.notEqual(res.error?.code, 'E_NOT_FOUND', `agent.anim.play(null, 'Walk') failed with E_NOT_FOUND: ${res.error?.message}`);
      assert.equal(res.ok, true, `agent.anim.play(null, 'Walk') failed: ${res.error?.code} ${res.error?.message}`);
    }),
  }),

  defineProbe({
    id: 'RED-03a',
    phase: '4.2',
    expectRed: false,
    expectedFailureMatch: /Expected uv\.unwrap, got uv\.project/,
    async run() {
      const res = await invokeEdgeMcp('studio_uv_unwrap', { agent_id: 'obj_1', method: 'cube' });
      assertUvUnwrapDispatch(res.dispatched, { meshId: 'obj_1', method: 'cube' });
    },
  }),

  defineProbe({
    id: 'RED-03b',
    phase: '4.5A',
    expectRed: false,
    category: 'capability_gap',
    expectedFailureMatch: /agent\.uv\.unwrap.*xatlas|E_UNSUPPORTED/,
    run: () => withDomStubs(async () => {
      const { app, sm } = makeSceneFixture();
      const mesh = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial());
      sm.addObject(mesh);
      const agent = await createAgent(app);
      const listed = await agent.scene.find({ name: mesh.name });
      const res = await agent.uv.unwrap(listed.data[0].agentId, { method: 'xatlas' });
      assert.equal(res.ok, true, `agent.uv.unwrap({method:"xatlas"}) failed: ${res.error?.code} ${res.error?.message}`);
    }),
  }),

  defineProbe({
    id: 'RED-04a',
    phase: '4.2',
    expectRed: false,
    expectedFailureMatch: /gold\.colorLinear exceeds 1\.0/,
    run() {
      const arch = JSON.parse(fs.readFileSync(path.join(ROOT, '.agents/skills/hunger-surface-pbr/references/pbr-archetypes.json'), 'utf8'));
      const gold = arch.materials.gold.colorLinear;
      assert.ok(gold.every((c) => c <= 1.0), `gold.colorLinear exceeds 1.0: ${JSON.stringify(gold)}`);
    },
  }),

  defineProbe({
    id: 'RED-04b',
    phase: '4.2',
    expectRed: false,
    expectedFailureMatch: /stale colorLinear/,
    run() {
      const data = runPythonJson(`
import json, studio_mcp
spec, selected_finish, entry = studio_mcp._resolve_archetype("gold", None, {"baseColor": "#ff0000"})
print(json.dumps({"spec": spec, "finish": selected_finish}))
`);
      assert.equal(data.spec.baseColor, '#ff0000');
      assert.equal(data.spec.colorLinear, undefined, 'baseColor override must clear stale colorLinear from archetype');
    },
  }),

  defineProbe({
    id: 'RED-04c',
    phase: '4.2',
    expectRed: false,
    expectedFailureMatch: /baseColor override.*win over stale colorLinear/,
    run() {
      const cal = calibratePBR({ baseColor: '#ff0000', colorLinear: [1.0, 0.773, 0.307] });
      assert.equal(cal.spec.baseColor, '#ff0000', `baseColor override must win over stale colorLinear, got ${cal.spec.baseColor}`);
      assert.ok(cal.spec.colorLinear[1] < 0.05, 'baseColor override must win over stale colorLinear');
    },
  }),

  defineProbe({
    id: 'RED-05a',
    phase: '4.2',
    expectRed: false,
    expectedFailureMatch: /unsupported compression|draco|webp/i,
    async run() {
      const rpc = await invokeEdgeMcpRpc('tools/list', {});
      const tools = rpc.json?.result?.tools || [];
      const exp = tools.find((t) => t.name === 'studio_export_model');
      assert.ok(exp, 'studio_export_model missing from tools/list');
      const desc = String(exp.inputSchema?.properties?.compression?.description || '');
      const enumVals = exp.inputSchema?.properties?.compression?.enum || [];
      assert.ok(!/\bdraco\b/i.test(desc) && !enumVals.includes('draco'), `tools/list advertises unsupported draco: "${desc}"`);
      assert.ok(!/,\s*webp\b/i.test(desc) && !enumVals.includes('webp'), `tools/list advertises unsupported standalone webp: "${desc}"`);
    },
  }),

  defineProbe({
    id: 'RED-05b',
    phase: '4.2',
    expectRed: false,
    expectedFailureMatch: /studio_export_model dropped stats\.rawBytes/,
    run() {
      const data = runPythonJson(`
import json, os, uuid, studio_mcp
calls = []
orig_req = studio_mcp._request
def fake_req(path, payload=None, method="GET", **kwargs):
    calls.append((path, payload))
    return {"success": True, "format": "glb", "isBase64": True, "content": "${glb1024}", "compressionStats": {"rawBytes": 2048, "compressedBytes": 1024, "savingsPct": 50}}
studio_mcp._request = fake_req
out_path = os.path.join(studio_mcp.WORKSPACE_ROOT, f".track4_probe_{uuid.uuid4().hex}.glb")
try:
    text = studio_mcp.studio_export_model(format="glb", compression="meshopt", save_path=out_path)
finally:
    studio_mcp._request = orig_req
    if os.path.exists(out_path):
        os.unlink(out_path)
print(json.dumps({"text": text, "calls": calls}))
`);
      assert.match(data.text, /2048\s*->\s*1024 B/, `studio_export_model dropped stats.rawBytes: ${data.text}`);
    },
  }),

  defineProbe({
    id: 'RED-05c',
    phase: '4.2',
    expectRed: false,
    expectedFailureMatch: /agent\.export\.glb.*meshopt|E_INVALID_ARG/,
    run: () => withFileReaderStub(() => withDomStubs(async () => {
      const { app, scene, sm, engine } = makeSceneFixture();
      const { StudioExporter } = await import('../../js/exporters/export-import.js');
      const { CommandRegistry } = await import('../../js/core/command-registry.js');
      const { registerCoreExporters } = await import('../../js/exporters/export-pipeline.js');
      sm.addObject(new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshStandardMaterial()));
      app.exporter = new StudioExporter({scene, sceneManager: sm, engine});
      app.commandRegistry = new CommandRegistry({sceneManager: sm});
      registerCoreExporters(app.commandRegistry, {getExporter: () => app.exporter});
      const agent = await createAgent(app);
      const res = await agent.export.glb({ compression: 'meshopt' });
      assert.equal(res.data?.compressionStats?.meshoptCompressed, true, JSON.stringify(res.error));
      assert.equal(res.ok, true, `agent.export.glb({compression:'meshopt'}) failed: ${res.error?.code} ${res.error?.message}`);
    })),
  }),

  defineProbe({
    id: 'RED-06a',
    phase: '4.2',
    expectRed: false,
    expectedFailureMatch: /setColor\("MyCube"\)|THREE\.Group/,
    run() {
      const { scene, sm, engine } = makeSceneFixture();
      const studio = new RapidStudio({ scene, sceneManager: sm, engine, THREE });
      const box = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial({ color: 0xffffff }));
      box.name = 'MyCube';
      sm.addObject(box);
      studio.setColor('MyCube', '#ff0000');
      assert.equal(box.material.color.getHex(), 0xff0000, 'setColor("MyCube") must resolve name and recolor mesh');
      const grp = new THREE.Group();
      const child = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial({ color: 0xffffff }));
      grp.add(child);
      studio.setColor(grp, '#00ff00');
      assert.equal(child.material.color.getHex(), 0x00ff00, 'setColor(THREE.Group) must traverse children');
    },
  }),

  defineProbe({
    id: 'RED-06b',
    phase: '4.2',
    expectRed: false,
    expectedFailureMatch: /setEmissive/,
    run() {
      const { scene, sm, engine } = makeSceneFixture();
      const studio = new RapidStudio({ scene, sceneManager: sm, engine, THREE });
      const box = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial({ color: 0xffffff }));
      box.name = 'EmissiveCube';
      sm.addObject(box);
      studio.setEmissive('EmissiveCube', '#00ff00', 2.0);
      assert.equal(box.material.emissive.getHex(), 0x00ff00, 'setEmissive("EmissiveCube") must resolve name and set emissive');
      studio.setEmissive(box, undefined, 1.0);
      assert.equal(box.material.emissive.getHex(), 0x000000, 'setEmissive missing color must default to 0x000000');
    },
  }),

  defineProbe({
    id: 'RED-06c',
    phase: '4.2',
    expectRed: false,
    expectedFailureMatch: /must NOT call clearScene/,
    async run() {
      const { scene, sm, engine } = makeSceneFixture();
      const studio = new RapidStudio({ scene, sceneManager: sm, engine, THREE });
      let cleared = false;
      studio.clearScene = () => { cleared = true; };
      studio._exporter = { importGLTF: async () => new THREE.Group() };
      studio.showSkeletonHelper = () => {};
      studio.playCharacterAnimation = () => {};
      await studio.loadHumanWithAnimation({ clipName: 'Walk', keepScene: true });
      assert.equal(cleared, false, 'loadHumanWithAnimation({ keepScene: true }) must NOT call clearScene()');
    },
  }),

  defineProbe({
    id: 'RED-06d',
    phase: '4.2',
    expectRed: false,
    expectedFailureMatch: /must preserve existing camera/,
    async run() {
      const { scene, sm, engine, cam } = makeSceneFixture();
      cam.position.set(9, 8, 7);
      engine.controls = { target: new THREE.Vector3(1, 2, 3), update() {} };
      const studio = new RapidStudio({ scene, sceneManager: sm, engine, THREE });
      studio.clearScene = () => {};
      studio._exporter = { importGLTF: async () => new THREE.Group() };
      studio.showSkeletonHelper = () => {};
      studio.playCharacterAnimation = () => {};
      await studio.loadHumanWithAnimation({ clipName: 'Walk', keepScene: true });
      assert.equal(cam.position.x, 9, 'loadHumanWithAnimation({ keepScene: true }) must preserve existing camera position');
      assert.equal(engine.controls.target.x, 1, 'loadHumanWithAnimation({ keepScene: true }) must preserve controls target');
    },
  }),
];

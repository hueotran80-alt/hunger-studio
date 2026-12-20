import * as THREE from 'three';

import { SceneManager } from '../../js/core/scene-manager.js';
import { CommandRegistry as DefaultCommandRegistry } from '../../js/core/command-registry.js';
import { createAgent as defaultCreateAgent } from '../../js/agent/agent-api.js';
import { syncAgentToolsToRegistry as defaultSyncAgentToolsToRegistry } from '../../js/agent/agent-registry-sync.js';
import { RapidStudio } from '../../js/scripting/rapid-api.js';
import { withDomStubs } from './test_helpers.mjs';

export function sendOpenAiSse(res, chunks) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
  for (const delta of chunks) {
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: delta } }] })}\n\n`);
  }
  res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n`);
  res.write('data: [DONE]\n\n');
  res.end();
}

export async function createHost(deps = {}, { withCube = true } = {}) {
  const CommandRegistryClass = deps.CommandRegistry || DefaultCommandRegistry;
  const createAgentFn = deps.createAgent || defaultCreateAgent;
  const syncFn = deps.syncAgentToolsToRegistry || defaultSyncAgentToolsToRegistry;

  const scene = new THREE.Scene();
  const sm = new SceneManager(scene);
  const camera = new THREE.PerspectiveCamera(45, 1.33, 0.1, 100);
  camera.name = 'MainCam';
  camera.position.set(0, 2, 6);
  const target = new THREE.Vector3(0, 0, 0);
  const controls = { target, update: () => camera.lookAt(target) };
  const engine = {
    scene,
    camera,
    controls,
    sceneManager: sm,
    transformControls: { object: null, detach() {} },
    markShadowDirty() {},
    requestRender() {},
    focusOnObject() {},
    renderer: {
      domElement: { width: 512, height: 512 },
      autoClear: true,
      render() {},
      capabilities: { maxTextureSize: 4096 },
      info: { render: { drawCalls: 1, triangles: 12 }, memory: { textures: 0 } },
    },
  };
  const cameraManager = {
    cameras: [],
    getCamera: () => null,
    getCameraEntry: () => null,
    listCameras: () => [],
    frameSelection: () => true,
  };
  const studio = new RapidStudio({ scene, camera, sceneManager: sm, engine, THREE });
  sm.studio = studio;
  const app = { sceneManager: sm, engine, cameraManager, currentShadingMode: 'solid', studio };

  let agent = null;
  let commandRegistry = null;
  await withDomStubs(async () => {
    agent = await createAgentFn(app);
    commandRegistry = new CommandRegistryClass({ sceneManager: sm, txManager: agent._tx, agent });
    await syncFn({ commandRegistry, sceneManager: sm, agent });
  });

  let cube = null;
  let cubeId = null;
  if (withCube) {
    cube = new THREE.Mesh(
      new THREE.BoxGeometry(1, 1, 1),
      new THREE.MeshStandardMaterial({ color: 0x3b82f6 }),
    );
    cube.name = 'ExistingCube';
    sm.addObject(cube, null, false, false);
    const found = await agent.scene.find({ name: 'ExistingCube' });
    cubeId = found?.data?.[0]?.agentId || null;
  }

  return { scene, sm, camera, controls, engine, studio, app, agent, commandRegistry, cube, cubeId };
}

export function makeManualBox(name = 'UserManualBox') {
  const m = new THREE.Mesh(
    new THREE.BoxGeometry(0.5, 0.5, 0.5),
    new THREE.MeshStandardMaterial({ color: 0x22c55e }),
  );
  m.name = name;
  return m;
}

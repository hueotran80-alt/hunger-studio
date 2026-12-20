/**
 * Track 4.2.4 (AUD-AGT-06, AUD-AGT-07, AUD-HYG-06):
 * DSL worker boundary & docs alignment + RapidAPI setColor/setEmissive/loadHumanWithAnimation regression tests.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as THREE from 'three';
import { createAgent } from '../js/agent/agent-api.js';
import { RapidStudio } from '../js/scripting/rapid-api.js';
import { withDomStubs, makeSceneFixture, runPythonJson } from './track4/test_helpers.mjs';

const EXPECTED_STUDIO_METHODS = [
  'addGroup', 'addCube', 'addSphere', 'addPlane', 'addCylinder', 'addCone', 'addTorus',
  'sampleContour', 'addExtrude', 'addSweep', 'addLathe', 'addSurfaceGrid', 'addLoft',
  'sampleCurve3D', 'createCurve3D', 'addInstancedMesh', 'scatterOnCurve', 'scatter',
  'boolean', 'applyProceduralPBR', 'exportModel', 'inspectSceneBudget', 'calibratePBR',
  'validatePBRMaterial', 'indexGeometry', 'mergeMeshes', 'modifyGeometry',
  'clearScene', 'setColor', 'setEmissive', 'getObject',
];

async function runCase(name, fn) {
  await fn();
  console.log(`PASS ${name}`);
}

async function runInIsolatedExecWorker(code) {
  const prevSelf = globalThis.self;
  const hadSelf = Object.prototype.hasOwnProperty.call(globalThis, 'self');
  const messages = [];
  const fakeSelf = {
    postMessage(msg) {
      messages.push(msg);
    },
  };
  globalThis.self = fakeSelf;
  try {
    const workerUrl = new URL(`../js/agent/agent-exec-worker.js?t=${Date.now()}_${Math.random()}`, import.meta.url).href;
    await import(workerUrl);
    await fakeSelf.onmessage({ data: { code, nodes: [], selection: [] } });
    return messages.find((m) => m.kind === 'result' || m.kind === 'error');
  } finally {
    if (hadSelf) globalThis.self = prevSelf;
    else delete globalThis.self;
  }
}

// 1. caps.features.execStudioMethods + catalog/Python/Skill docs accuracy (AUD-AGT-06)
await runCase('1. caps.features.execStudioMethods & docs match isolated worker capabilities', async () => {
  await withDomStubs(async () => {
    const { app } = makeSceneFixture();
    app.engine.renderer = app.engine.renderer || { capabilities: { maxTextureSize: 8192 } };
    const agent = await createAgent(app);
    const capsRes = await agent.caps();
    assert.equal(capsRes.ok, true, `agent.caps() failed: ${capsRes.error?.code} ${capsRes.error?.message}`);
    const methods = capsRes.data?.features?.execStudioMethods || [];
    const actual = await runInIsolatedExecWorker('return ' + JSON.stringify(methods) +
      '.filter(name => typeof studio[name] === "function");');
    assert.equal(actual?.kind, 'result', JSON.stringify(actual?.error));
    assert.deepEqual(actual.value, methods, 'Every advertised exec method must exist in the isolated worker');
    for (const m of EXPECTED_STUDIO_METHODS) {
      assert.ok(methods.includes(m), `caps.features.execStudioMethods missing "${m}"`);
    }
    assert.equal(methods.length, EXPECTED_STUDIO_METHODS.length, `Unexpected execStudioMethods count: ${methods.length}`);
    assert.ok(capsRes.data?.features?.glbCompression?.includes('EXT_meshopt_compression'), 'caps missing EXT_meshopt_compression');
  });

  const pyDoc = runPythonJson(`
import json, studio_mcp
print(json.dumps({"doc": studio_mcp.studio_execute_dsl.__doc__ or ""}))
`).doc;
  assert.match(pyDoc, /isolated|worker/i, `Python studio_execute_dsl docstring must state isolated worker boundary: ${pyDoc}`);
  for (const forbidden of ['addLight', 'createTree', 'Window.Modifiers', 'window.Modifiers', 'sceneManager']) {
    assert.ok(!pyDoc.includes(forbidden), `Python docstring still advertises unsupported worker symbol "${forbidden}"`);
  }

  const coreCatalog = JSON.parse(fs.readFileSync(path.resolve('js/agent/catalog/core.json'), 'utf8'));
  const execTool = coreCatalog.find((t) => t.name === 'studio_execute_dsl');
  assert.match(execTool?.description || '', /isolated|worker/i, 'core.json studio_execute_dsl must note isolated worker');
  assert.ok(execTool?.resultContract?.errorCodes?.includes('E_UNSUPPORTED'), 'core.json studio_execute_dsl must declare E_UNSUPPORTED');

  const skillText = fs.readFileSync(path.resolve('.agents/skills/hunger-orchestrator/SKILL.md'), 'utf8');
  assert.ok(!/Remote MCP `studio_execute_dsl`.*Modifiers/i.test(skillText), 'SKILL.md must not pair studio_execute_dsl with main-thread Modifiers');
});

// 2. Worker isolation enforces structured E_UNSUPPORTED on unknown studio.* & main-thread globals
await runCase('2. agent-exec-worker enforces structured E_UNSUPPORTED without breaking supported DSL', async () => {
  const okMsg = await runInIsolatedExecWorker('const c = studio.addCube({ name: "WorkerCube" }); return c.name;');
  assert.equal(okMsg?.kind, 'result', `Supported studio.addCube failed: ${JSON.stringify(okMsg)}`);
  assert.equal(okMsg?.value, 'WorkerCube');

  for (const code of [
    'return studio.addLight({ type: "point" });',
    'return studio.createTree({});',
    'return Modifiers.Bevel;',
    'return sceneManager.scene;',
    'return Physics.step();',
  ]) {
    const errMsg = await runInIsolatedExecWorker(code);
    assert.equal(errMsg?.kind, 'error', `Expected error for "${code}"`);
    assert.equal(errMsg?.error?.code, 'E_UNSUPPORTED', `Expected E_UNSUPPORTED for "${code}", got ${JSON.stringify(errMsg)}`);
  }
});

// 3. RapidStudio setColor & setEmissive: name, Mesh, Group, multi-mat, shared-mat isolation, plain obj, defaults
await runCase('3. RapidStudio setColor & setEmissive handle name, Group, multi-material, shared isolation & defaults', () => {
  const { scene, sm, engine } = makeSceneFixture();
  const studio = new RapidStudio({ scene, sceneManager: sm, engine, THREE });

  const box = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial({ color: 0xffffff }));
  box.name = 'HeroBox';
  sm.addObject(box);

  // String name + default color
  assert.equal(studio.setColor('HeroBox', '#ff1122'), box);
  assert.equal(box.material.color.getHex(), 0xff1122);
  studio.setColor('HeroBox');
  assert.equal(box.material.color.getHex(), 0x95a5a6);

  // Emissive + default 0x000000
  assert.equal(studio.setEmissive('HeroBox', '#00ff88', 2.5), box);
  assert.equal(box.material.emissive.getHex(), 0x00ff88);
  assert.equal(box.material.emissiveIntensity, 2.5);
  studio.setEmissive('HeroBox');
  assert.equal(box.material.emissive.getHex(), 0x000000);
  assert.equal(box.material.emissiveIntensity, 1.0);

  // THREE.Group recursive
  const grp = new THREE.Group();
  grp.name = 'RigGroup';
  const childA = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial({ color: 0xffffff }));
  const childB = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), [
    new THREE.MeshStandardMaterial({ color: 0xffffff }),
    new THREE.MeshStandardMaterial({ color: 0xffffff }),
  ]);
  grp.add(childA, childB);
  sm.addObject(grp);
  studio.setColor('RigGroup', '#112233');
  assert.equal(childA.material.color.getHex(), 0x112233);
  assert.equal(childB.material[0].color.getHex(), 0x112233);
  assert.equal(childB.material[1].color.getHex(), 0x112233);
  studio.setEmissive('RigGroup', '#334455', 1.8);
  assert.equal(childA.material.emissive.getHex(), 0x334455);
  assert.equal(childB.material[1].emissive.getHex(), 0x334455);
  assert.equal(childB.material[1].emissiveIntensity, 1.8);

  // Shared material isolation
  const sharedMat = new THREE.MeshStandardMaterial({ color: 0xffffff });
  const peerA = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), sharedMat);
  const peerB = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), sharedMat);
  peerA.name = 'PeerA';
  peerB.name = 'PeerB';
  sm.addObject(peerA);
  sm.addObject(peerB);
  studio.setColor(peerA, '#ff9900');
  assert.equal(peerA.material.color.getHex(), 0xff9900);
  assert.equal(peerB.material.color.getHex(), 0xffffff, 'setColor must not mutate sibling sharing material');
  studio.setEmissive(peerA, '#0099ff', 3.0);
  assert.equal(peerA.material.emissive.getHex(), 0x0099ff);
  assert.equal(peerB.material.emissive.getHex(), 0x000000, 'setEmissive must not mutate sibling sharing material');

  // Plain object & MeshBasicMaterial (no emissive crash)
  const plain = { material: new THREE.MeshStandardMaterial({ color: 0xffffff }) };
  studio.setColor(plain, '#445566');
  assert.equal(plain.material.color.getHex(), 0x445566);
  const basic = { material: new THREE.MeshBasicMaterial({ color: 0xffffff }) };
  studio.setEmissive(basic, '#ff8800', 2.0);
  assert.equal('emissiveIntensity' in basic.material, false);
});

// 4. RapidStudio.loadHumanWithAnimation: keepScene, error safety, cancellation & copilot parity
await runCase('4. loadHumanWithAnimation respects keepScene, error safety, camera/controls/selection & abort', async () => {
  await withDomStubs(async () => {
    const { scene, sm, engine } = makeSceneFixture();
    engine.camera.position.set(5, 6, 7);
    engine.camera.lookAt(1, 2, 3);
    const savedCamPos = engine.camera.position.clone();
    const savedCamQuat = engine.camera.quaternion.clone();
    engine.controls = {
      target: new THREE.Vector3(1, 2, 3),
      updateCalls: 0,
      update() { this.updateCalls += 1; },
    };
    const existing = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial());
    existing.name = 'KeepMe';
    sm.addObject(existing);
    sm.setSelection([existing]);

    const imported = new THREE.Group();
    imported.name = 'BotModel';
    imported.animations = [new THREE.AnimationClip('Walk', 1, [])];
    const exp = {
      async importGLTF() {
        sm.addObject(imported);
        sm.setSelection([imported]);
        return imported;
      },
    };
    window.exporter = exp;

    const studio = new RapidStudio({ scene, sceneManager: sm, engine, THREE });
    const loadedKeep = await studio.loadHumanWithAnimation({ animation: 'Walk', keepScene: true, showSkeleton: false, x: 2, y: 0, z: -1 });
    assert.equal(loadedKeep, imported);
    assert.ok(sm.objects.has(existing.uuid), 'keepScene:true wiped existing scene object');
    assert.equal(existing.parent !== null, true);
    assert.ok(engine.camera.position.distanceTo(savedCamPos) < 1e-6, 'keepScene:true mutated camera position');
    assert.ok(engine.camera.quaternion.angleTo(savedCamQuat) < 1e-6, 'keepScene:true mutated camera rotation');
    assert.deepEqual(engine.controls.target.toArray(), [1, 2, 3], 'keepScene:true mutated controls target');
    assert.equal(engine.controls.updateCalls, 0, 'keepScene:true called controls.update');
    assert.deepEqual(sm.getSelectedObjects(), [existing], 'keepScene:true lost selection');
    assert.deepEqual(imported.position.toArray(), [2, 0, -1], 'keepScene:true failed to apply x,y,z');

    // Load failure with keepScene:false must NOT wipe pre-existing scene objects
    window.exporter = { async importGLTF() { throw new Error('network boom'); } };
    await assert.rejects(
      () => studio.loadHumanWithAnimation({ animation: 'Walk', keepScene: false, showSkeleton: false }),
      /network boom/,
    );
    assert.ok(sm.objects.has(existing.uuid), 'keepScene:false wiped existing scene before import succeeded');

    // Pre-aborted AbortSignal must abort cleanly without wiping
    const ac = new AbortController();
    ac.abort();
    await assert.rejects(
      () => studio.loadHumanWithAnimation({ animation: 'Walk', keepScene: false, signal: ac.signal }),
      (e) => e?.name === 'AbortError',
    );
    assert.ok(sm.objects.has(existing.uuid), 'Aborted loadHumanWithAnimation must preserve scene');

    // Successful keepScene:false DOES replace previous scene objects and updates camera/controls
    window.exporter = exp;
    await studio.loadHumanWithAnimation({ animation: 'Walk', keepScene: false, showSkeleton: false });
    assert.equal(sm.objects.has(existing.uuid), false, 'keepScene:false must clear previous objects after successful load');
    assert.ok(engine.controls.updateCalls > 0, 'keepScene:false should frame loaded character');

    // Copilot runtime + worker preserve x/y/z and keepScene flags
    const runtimeSrc = fs.readFileSync(path.resolve('js/ai/copilot-runtime.js'), 'utf8');
    assert.match(runtimeSrc, /method === 'studio\.loadHumanWithAnimation'[\s\S]{0,600}options\.x/, 'copilot-runtime drops x/y/z for loadHumanWithAnimation');
    const copilotWorkerSrc = fs.readFileSync(path.resolve('js/ai/copilot-exec-worker.js'), 'utf8');
    assert.match(copilotWorkerSrc, /opts\.keepScene[\s\S]{0,120}clearScene === false/, 'copilot-exec-worker must support clearScene === false alias');
  });
});

// 5. Consecutive agent._invokeWithContext('exec') calls must NOT clobber toolInvokers
await runCase('5. Consecutive agent._invokeWithContext("exec") invokes execute distinct scripts without closure clobber', async () => {
  await withDomStubs(async () => {
    const { app } = makeSceneFixture();
    const agent = await createAgent(app);
    const prevFetch = globalThis.fetch;
    const prevWorker = globalThis.Worker;
    const receivedCodes = [];
    globalThis.fetch = async () => ({
      headers: new Headers({ 'content-security-policy': "connect-src 'none'; worker-src 'none'" }),
    });
    globalThis.Worker = class MockWorker {
      terminate() {}
      postMessage(msg) {
        receivedCodes.push(msg.code);
        queueMicrotask(() => {
          this.onmessage?.({
            data: { kind: 'result', nodes: [], selection: [], value: msg.code, logs: [], commands: [] },
          });
        });
      }
    };
    try {
      const r1 = await agent._invokeWithContext('exec', ['return "CallOne";']);
      const r2 = await agent._invokeWithContext('exec', ['return "CallTwo";']);
      assert.equal(r1.ok, true);
      assert.equal(r2.ok, true);
      assert.deepEqual(receivedCodes, ['return "CallOne";', 'return "CallTwo";']);
      assert.equal(r2.value, 'return "CallTwo";');
    } finally {
      globalThis.fetch = prevFetch;
      if (prevWorker === undefined) delete globalThis.Worker;
      else globalThis.Worker = prevWorker;
    }
  });
});

/**
 * Test bản vá camera-guard & animate-bridge (Giai đoạn 2.2 follow-up).
 *   node --import ./tests/three-resolve-hooks.mjs tests/test_copilot_camera_guard.mjs
 *
 * Kiểm chứng:
 * 1. executeGeneratedCode cách ly lệnh chỉnh camera khỏi góc nhìn của
 *    người dùng / bật turntable.
 * 2. studio.animate() đăng ký vào engine render loop khi engine đang chạy
 *    (không còn RAF riêng bị đè nhịp).
 */
import assert from 'node:assert/strict';
import * as THREE from 'three';

import { AICopilot } from '../js/ai/ai-copilot.js';
import { runWorker } from './helpers/copilot-worker.mjs';
import { withDomStubs } from './track4/test_helpers.mjs';
import { createRealSceneHostWithAgent, withMockWorkerAndCsp } from './track4/probes_track431d_runtime.mjs';

const failures = [];
async function test(name, fn) {
  try {
    await fn();
    console.log('ok   ' + name);
  } catch (err) {
    failures.push(name);
    console.error('FAIL ' + name + '\n  ' + err.message);
  }
}

await test('Only a complete JS block is parsed as executable code', () => {
  const parse = raw => AICopilot.prototype._parseLLMResponse(raw);
  const fence = String.fromCharCode(96).repeat(3);
  const block = (lang, body) => fence + lang + '\n' + body + '\n' + fence;
  const script = 'studio.addCube({name:"Box"});';
  const json = block('json', '{"tool":"scene.tree","args":[]}');
  for (const lang of ['js','javascript','JavaScript','']) {
    assert.deepEqual(parse('Done\n' + block(lang,script)), { explanation: 'Done', code: script });
    assert.deepEqual(parse(block(lang,'')), { explanation: '', code: null }, 'AGT11_EMPTY');
    assert.deepEqual(parse(fence+lang+'\n'+fence), { explanation: '', code: null }, 'AGT11_EMPTY');
  }
  for (const raw of [json,block('python',script),block('jsonc',script),
    fence+'js\n'+script, block('js',script)+'\n'+block('js','studio.clearScene();')]) {
    assert.deepEqual(parse(raw), { explanation: raw, code: null }, 'AGT11_FENCE');
  }
});

await test('Pinned CAD and camera guidance both reach the actual bounded prompt', () => {
  const cp = new AICopilot({ studio: {} });
  cp.setPinnedSkills(['camera-lighting', 'cad-modeling']);
  const prompt = cp._buildOpenAIMessages('Thiết kế sản phẩm cơ khí và chiếu sáng studio')[0].content;
  assert.ok(cp.lastSkillReport.usedChars <= 3400);
  for (const id of ['camera-lighting', 'cad-modeling']) {
    const card = cp.getSkills().find(s => s.id === id);
    assert.ok(cp.lastSkillReport.includedIds.includes(id) && prompt.includes(card.summary), id);
  }
  assert.match(prompt, /NEVER move the user/);
  assert.match(prompt, /ANIMATION HONESTY RULES/);
  assert.ok(prompt.length < 23500, 'AGT11_PROMPT_SIZE');
  console.log('System prompt characters', prompt.length);
});

await test('Stop or a scene switch during runtime loading cannot replace the active Worker', async () => {
  const cp = new AICopilot({ studio: {} });
  let stops = 0;
  const prior = cp._copilotRuntime = { stop() { ++stops; throw new Error('stale runtime swap'); } };
  await withDomStubs(async () => {
    const sm = { _sceneEpoch: 1 };
    globalThis.window = { sceneManager: sm, scene: new THREE.Scene(), THREE };
    const run = (turn = null) => cp.executeGeneratedCode('studio.addCube();', { turn, suppressErrorMessage:true });
    const pending = run(cp._turnController.beginTurn());
    cp.stopGeneration();
    assert.equal(await pending, false);
    assert.equal(stops, 0, 'cancelled AI turn replaced the active runtime');
    const manual = run();
    cp.stopGeneration();
    assert.equal(await manual, false);
    assert.equal(stops, 0, 'cancelled manual run replaced the active runtime');
    const stale = run();
    sm._sceneEpoch++;
    assert.equal(await stale, false);
    assert.equal(cp._lastExecutionError?.code, 'E_TX_CONFLICT');
    assert.equal(stops, 0, 'scene switch replaced the active runtime');
    assert.equal(cp._copilotRuntime, prior);
  });
});

await test('Scene edits survive camera calls and only the Worker camera moves', async () => {
  const { engine, studio, sm, scene, cleanup } = await createRealSceneHostWithAgent({ withCube: false });
  const cp = new AICopilot({ studio });
  cp._addBotMessage = () => {};
  const before = [6, 4, 8];
  engine.camera.position.fromArray(before);
  engine.controls.enabled = true;
  let commands;
  const script = [
    'window.engine.camera.position.set(10, 20, 30)',
    'studio.addCube({name:"KeepCube"});',
    'engine.controls.target.set(7,8,9); engine.controls.enabled = false;',
    'camera.lookAt(new THREE.Vector3(0,1,0));',
    'studio.addCube({ name: "camera.position.set(4,5,6)" });',
    'studio.setupProStudio({ withTurntable: true });',
  ].join('\n');
  const keys = ['sceneManager','studio','engine','camera','scene','THREE'];
  const prev = keys.map(k => Object.getOwnPropertyDescriptor(globalThis, k));
  try {
    await withDomStubs(async () => {
      Object.assign(globalThis, { sceneManager: sm, scene, camera: engine.camera, engine, studio, THREE });
      await withMockWorkerAndCsp({
        async onWorkerExecute(port, msg) {
          try {
            const result = await runWorker(msg.code, msg);
            commands = result.commands;
            port.onmessage({ data: result });
          } catch (err) {
            port.onmessage({ data: { kind: 'error', error: { message: err.message, code: err.code } } });
          }
        },
      }, async () => {
        assert.equal(await cp.executeGeneratedCode(script, { skipHumanAnimation: true }), true,
          'AGT11_SCENE ' + cp._lastExecutionError?.message);
      });
      assert.ok(sm.rootContainer.getObjectByName('KeepCube'), 'AGT11_FOLLOWING_EDIT');
      assert.ok(sm.rootContainer.getObjectByName('camera.position.set(4,5,6)'), 'AGT11_LITERAL');
      assert.deepEqual(engine.camera.position.toArray(), before);
      assert.deepEqual(engine.camera.quaternion.toArray(), [0, 0, 0, 1]);
      assert.deepEqual(engine.controls.target.toArray(), [0, 0, 0]);
      assert.equal(engine.controls.enabled, true);
      assert.equal(commands.find(c => c.method === 'studio.setupProStudio')?.args?.[0]?.withTurntable, false);
    });
  } finally {
    cp._copilotRuntime?.stop();
    cleanup();
    keys.forEach((k, i) => { if (prev[i]) Object.defineProperty(globalThis, k, prev[i]); else delete globalThis[k]; });
  }
});

// ---- 2. ANIMATE ENGINE BRIDGE ----
await test('studio.animate() đăng ký engine render callback khi engine đang chạy', async () => {
  const { RapidStudio } = await import('../js/scripting/rapid-api.js');

  const registrations = [];
  const fakeEngine = {
    isRunning: true,
    addRenderCallback: (cb) => { registrations.push(cb); return () => { }; },
  };
  globalThis.window = {
    engine: fakeEngine,
  };

  const studioInst = new RapidStudio();
  let ticks = 0;
  studioInst.animate(function cb(time, delta, mesh) { ticks++; });

  assert.equal(registrations.length, 1, 'animate phải đăng ký qua engine.addRenderCallback');
  assert.equal(studioInst._animationFrameId ?? null, null, 'không được dùng RAF riêng khi engine chạy');

  // Mô phỏng vài frame render của engine
  registrations[0](0.016);
  registrations[0](0.032);
  assert.ok(ticks >= 2, `callback không được gọi bởi engine loop (ticks=${ticks})`);

  // stopAnimations phải gỡ sạch callback khỏi engine
  studioInst.stopAnimations();
  const ticksBefore = ticks;
  registrations[0](0.1);
  assert.equal(ticks, ticksBefore, 'callback vẫn chạy sau stopAnimations — chưa gỡ');
});

await test('studio.animate() fallback RAF khi engine chưa sẵn sàng', async () => {
  delete globalThis.window.engine;
  globalThis.window = {};
  globalThis.requestAnimationFrame = () => 999;   // stub cho môi trường Node
  globalThis.cancelAnimationFrame = () => {};
  const { RapidStudio } = await import('../js/scripting/rapid-api.js');
  const studioInst = new RapidStudio();
  studioInst.animate(() => { });
  assert.ok(studioInst._animationFrameId !== null && studioInst._animationFrameId !== undefined,
    'fallback RAF phải chạy');
  studioInst.stopAnimations();
});

if (failures.length) {
  console.error(`\n${failures.length} test FAIL`);
  process.exit(1);
}
console.log('\nALL CAMERA-GUARD / ANIMATE-BRIDGE TESTS PASSED');

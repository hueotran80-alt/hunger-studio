// Track 4.10B Browser E2E: real Chromium dev/dist, real WebGL/Three scene, real Worker CSP,
// loopback /api/ai/chat, structured self-correction + 50/50 Undo + non-vision fallback + DSL Pass 2 gate.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { launchCdpBrowser, startStaticTestServer } from './helpers/chrome-cdp-harness.mjs';

const ROOT = process.cwd();
const DIST_DIR = path.join(ROOT, 'dist');
const SHOT_DIR = process.env.SHOT_DIR || '';
const DEV_CSP =
  "default-src 'self'; script-src 'self' 'unsafe-inline' 'unsafe-eval' 'wasm-unsafe-eval' blob:; " +
  "style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; " +
  "media-src 'self' blob: data:; worker-src 'self' blob:; connect-src 'self' ws: wss: blob: data:; " +
  "object-src 'none'; base-uri 'self'; frame-ancestors 'self'";
const WORKER_CSP = "default-src 'none'; script-src 'self' 'unsafe-eval'; connect-src 'none'; worker-src 'none'; child-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'";

async function waitFor(fn, label, timeoutMs = 15_000, stepMs = 60) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const v = await fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

function saveDataUrlArtifact(dataUrl, baseName) {
  const m = /^data:image\/([a-z0-9+.-]+);base64,([A-Za-z0-9+/=]+)$/i.exec(String(dataUrl || ''));
  assert.ok(m, `${baseName}: invalid dataUrl`);
  const ext = m[1].toLowerCase() === 'jpeg' ? 'jpg' : m[1].toLowerCase();
  const buf = Buffer.from(m[2], 'base64');
  assert.ok(buf.length > 2000, `${baseName}: encoded image too small (${buf.length} bytes)`);
  if (SHOT_DIR) {
    fs.mkdirSync(SHOT_DIR, { recursive: true });
    fs.writeFileSync(path.join(SHOT_DIR, `${baseName}.${ext}`), buf);
  }
  return { name: `${baseName}.${ext}`, bytes: buf.length };
}

function countRequestImages(body) {
  let count = 0;
  for (const m of (Array.isArray(body?.messages) ? body.messages : [])) {
    if (!Array.isArray(m?.content)) continue;
    for (const p of m.content) {
      if (p?.type === 'image_url' && p.image_url?.url) count += 1;
    }
  }
  return count;
}

function makeChatReplyJson(content, model = 'gemini-3.5-flash-lite') {
  return JSON.stringify({
    id: `chatcmpl_410b_${Date.now()}`,
    object: 'chat.completion',
    model,
    choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
  });
}

function allowedIds(body) {
  const msgs = Array.isArray(body?.messages) ? body.messages : [];
  for (const m of msgs) {
    const txt = typeof m?.content === 'string'
      ? m.content
      : (Array.isArray(m?.content) ? m.content.map((p) => p?.text || '').join('\n') : '');
    const match = txt.match(/Allowed target IDs[^:]*:\s*(\[[^\]]+\])/i);
    if (match) {
      try {
        const arr = JSON.parse(match[1]);
        if (Array.isArray(arr)) return arr;
      } catch (_) {}
    }
  }
  return [];
}

async function runBrowserMode(mode) {
  const rootDir = mode === 'dist' ? DIST_DIR : ROOT;
  assert.ok(fs.existsSync(path.join(rootDir, 'index.html')), `Missing ${rootDir}/index.html`);

  const chatLog = [];
  let bystanderId;
  let scenario = 'structured_fix';
  let step = 0;
  let delayedResolver = null;

  const srv = await startStaticTestServer({
    rootDir,
    coopCoep: true,
    onRequest(req, res) {
      const clean = (req.url || '/').split('?')[0];
      if (clean === '/api/config') {
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({
          provider: 'gemini',
          geminiModel: 'gemini-3.5-flash-lite',
          openAiModel: 'gpt-4o-mini',
          anthropicModel: 'claude-sonnet-4-6',
          capabilities: { gemini: true, openai: true, anthropic: false, custom: false },
          customModels: [],
        }));
        return true;
      }
      if (clean === '/api/ai/chat' && req.method === 'POST') {
        let rawText = '';
        req.on('data', (c) => { rawText += c; });
        req.on('end', async () => {
          const body = JSON.parse(rawText);
          const imageCount = countRequestImages(body);
          step += 1;
          chatLog.push({ scenario, step, model: body.model, imageCount, ids: allowedIds(body) });

          let reply = 'Done.';
          if (scenario === 'structured_fix') {
            if (step === 1) {
              reply = '```json\n{"tool":"object.create","args":[{"type":"cube","name":"FloatingCube_410B","position":[0,2.5,0],"color":"#ff6a00"}]}\n```';
            } else if (step === 2) {
              reply = 'Đã tạo khối FloatingCube_410B theo yêu cầu.';
            } else {
              const targetId = allowedIds(body)[0];
              reply = JSON.stringify({
                action: 'propose_corrections',
                rationale: 'Lower FloatingCube_410B onto Floor_410B (y=0.5).',
                corrections: [{ tool: 'object.transform', args: [targetId, { position: [0, 0.5, 0] }] }],
              });
            }
          } else if (scenario === 'fix_once' || scenario === 'non_vision') {
            const targetId = allowedIds(body)[0];
            reply = JSON.stringify({
              action: 'propose_corrections',
              rationale: 'Ground FloatingCube_410B cleanly at y=0.5.',
              corrections: [{ tool: 'object.transform', args: [targetId, { position: [0, 0.5, 0] }] }],
            });
          } else if (scenario === 'delayed_clear') {
            await new Promise((r) => { delayedResolver = r; });
            const targetId = allowedIds(body)[0];
            reply = JSON.stringify({
              action: 'propose_corrections',
              corrections: [{ tool: 'object.transform', args: [targetId, { position: [0, 0.5, 0] }] }],
            });
          } else if (scenario === 'bad_target') {
            reply = JSON.stringify({ action: 'propose_corrections', corrections: [
              { tool: 'object.transform', args: [bystanderId, { position: [4, 0.5, 0] }] },
            ] });
          } else if (scenario === 'tool_reply') {
            reply = JSON.stringify({ tool: 'scene.tree', args: [] });
          } else if (scenario.startsWith('dsl_')) {
            const script = {
              dsl_regress: 'studio.getObject("FloatingCube_410B").position.y = 4.5;',
              dsl_floor: 'studio.clearScene(); studio.addCube({name: "Floor_Pass2", y: -0.1, width: 14, height: 0.2, depth: 14});',
              dsl_color: 'studio.setColor("FloatingCube_410B", 0x22cc88);',
            }[scenario];
            reply = '```javascript\n' + script + '\n```';
          }

          if (res.destroyed || res.writableEnded) return;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(makeChatReplyJson(reply, body.model));
        });
        return true;
      }
      if (/copilot-exec-worker.*\.js$/.test(clean)) {
        res.setHeader('Content-Security-Policy', WORKER_CSP);
      } else if (mode === 'dev' && (clean === '/' || clean === '/index.html')) {
        res.setHeader('Content-Security-Policy', DEV_CSP);
      }
      return false;
    },
  });

  const software = process.platform === 'linux' || process.argv.includes('--swiftshader');
  const flags = software ? ['--use-gl=angle', '--use-angle=swiftshader-webgl', '--enable-unsafe-swiftshader'] : [];
  const browser = await launchCdpBrowser({ webgpu: !software, extraArgs: ['--window-size=1280,820', ...flags] });

  try {
    await browser.call('Emulation.setDeviceMetricsOverride', {
      width: 1280, height: 820, deviceScaleFactor: 1, mobile: false,
    });
    await browser.navigate(`${srv.baseUrl}/index.html`, 1500);
    await waitFor(
      () => browser.evalAsync('Boolean(window.app && window.engine?.scene && window.sceneManager && window.aiCopilot && window.THREE)'),
      `Studio boot (${mode})`,
      25_000,
    );
    const ready = await browser.evalAsync('window.engine.rendererReadyPromise.then(() => window.engine._rendererReady)');
    assert.equal(ready, true, `${mode}: renderer init failed`);
    await browser.evalAsync('window.app._ensureAdvancedLoaded?.()');
    await waitFor(
      () => browser.evalAsync('Boolean(window.agent && window.aiCopilot.__agentToolBridge)'),
      `Agent orchestrator ready (${mode})`,
      20_000,
    );

    // Setup clean scene: Floor + out-of-scope blue BystanderCube floating at [4, 2.5, 0]
    await browser.evalAsync(`(async () => {
      const THREE = window.THREE;
      const sm = window.sceneManager;
      const eng = window.engine;
      sm.clearScene();
      const floor = new THREE.Mesh(new THREE.BoxGeometry(16, 0.2, 16), new THREE.MeshStandardMaterial({ color: 0x333844, roughness: 0.8 }));
      floor.name = 'Floor_410B'; floor.position.set(0, -0.1, 0); sm.addObject(floor, null, false, false);
      const bystander = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial({ color: 0x3b82f6, roughness: 0.4 }));
      bystander.name = 'BystanderCube_410B'; bystander.position.set(4, 2.5, 0); sm.addObject(bystander, null, false, false);
      eng.camera.position.set(5.5, 4.2, 8.5);
      eng.camera.lookAt(1, 1.0, 0);
      eng.camera.updateProjectionMatrix();
      eng.camera.updateMatrixWorld(true);
      window.aiCopilot.settings.autoRunCode = true;
      window.aiCopilot.settings.visualCritique = true;
      window.aiCopilot.settings.provider = 'gemini';
      window.aiCopilot.settings.geminiModel = 'gemini-3.5-flash-lite';
      await new Promise((r) => setTimeout(r, 120));
    })()`);

    // 1. Structured Agent creates FloatingCube_410B at y=2.5 -> post-turn 4.10B self-corrects to y=0.5!
    scenario = 'structured_fix';
    step = 0;
    const turnRes = await browser.evalAsync(`(async () => {
      const cp = window.aiCopilot;
      const sm = window.sceneManager;
      const old = sm.rootContainer.getObjectByName('BystanderCube_410B');
      let changed = false;
      sm.on('objectTransformed', () => {
        if (changed || !window.agent._tx.open) return;
        changed = true;
        queueMicrotask(() => { old.material.roughness = 0.213; });
      });
      const res = await cp.sendPrompt('Create an orange cube resting cleanly on the floor');
      const cube = window.sceneManager.rootContainer.getObjectByName('FloatingCube_410B');
      const byst = window.sceneManager.rootContainer.getObjectByName('BystanderCube_410B');
      const obsB1 = await cp.observeCurrentScene({ includeVisual: true, preset: 'overview_2x2' });
      return {
        ok: res?.ok,
        id: cube?.userData.agentId, oldId: byst?.userData.agentId, roughness: byst?.material.roughness,
        scStatus: res?.selfCorrection?.status || null,
        scTxId: res?.selfCorrection?.committedTxId || null,
        cubeY: cube ? Number(cube.position.y.toFixed(2)) : null,
        bystY: byst ? Number(byst.position.y.toFixed(2)) : null,
        b1Url: obsB1?.visual?.dataUrl || null,
        b1Valid: Boolean(obsB1?.renderSanity?.allPanelsValid),
      };
    })()`);
    assert.equal(turnRes.ok, true, `${mode}: structured turn must succeed`);
    assert.equal(turnRes.scStatus, 'IMPROVED_ACCEPTED', `${mode}: self-correction must be IMPROVED_ACCEPTED (got ${turnRes.scStatus})`);
    bystanderId = turnRes.oldId;
    assert.ok(bystanderId && bystanderId !== turnRes.id);
    assert.deepEqual(chatLog.at(-1).ids, [turnRes.id], 'Wire scope must contain only the committed creation');
    assert.equal(turnRes.roughness, 0.213);
    assert.ok(turnRes.scTxId, `${mode}: self-correction must commit tx_corr`);
    assert.equal(turnRes.cubeY, 0.5, `${mode}: FloatingCube_410B must be grounded at y=0.5`);
    assert.equal(turnRes.bystY, 2.5, `${mode}: out-of-scope BystanderCube_410B must remain untouched at y=2.5`);
    assert.equal(turnRes.b1Valid, true, `${mode}: B1 2x2 preview must have all valid panels`);
    const b1Art = saveDataUrlArtifact(turnRes.b1Url, `track410b_${mode}_02_b1_grounded`);

    // 2. Level-1 Undo reverts ONLY self-correction back to B0 (y=2.5), capture B0 preview!
    const undoRes = await browser.evalAsync(`(async () => {
      const cp = window.aiCopilot;
      const u = await cp.undoLastSelfCorrection();
      const cube = window.sceneManager.rootContainer.getObjectByName('FloatingCube_410B');
      const obsB0 = await cp.observeCurrentScene({ includeVisual: true, preset: 'overview_2x2' });
      return {
        ok: u?.ok,
        undoneSteps: u?.undoneSteps,
        cubeY: cube ? Number(cube.position.y.toFixed(2)) : null,
        b0Url: obsB0?.visual?.dataUrl || null,
        b0Valid: Boolean(obsB0?.renderSanity?.allPanelsValid),
      };
    })()`);
    assert.equal(undoRes.ok, true, `${mode}: undoLastSelfCorrection must succeed`);
    assert.equal(undoRes.undoneSteps, 1);
    assert.equal(await browser.evalAsync("window.sceneManager.rootContainer.getObjectByName('BystanderCube_410B').material.roughness"),
      0.213, 'Undo must preserve the unrelated material edit');
    const requestFix = () => browser.evalAsync(`(async () => {
      const sm = window.sceneManager;
      const cube = sm.rootContainer.getObjectByName('FloatingCube_410B');
      const old = sm.rootContainer.getObjectByName('BystanderCube_410B');
      const result = await window.aiCopilot._runPostTurnSelfCorrection({
        scopedTargetIds: [cube.userData.agentId], promptText: 'Put the orange cube on the floor',
      });
      return [result.status, cube.position.y, old.position.y];
    })()`);
    for (const invalid of ['bad_target', 'tool_reply']) {
      scenario = invalid;
      step = 0;
      assert.deepEqual(await requestFix(), ['REJECTED_INVALID_PROPOSAL', 2.5, 2.5]);
      assert.equal(step, 1, 'A tool-shaped response must not cause a second request');
    }
    scenario = 'fix_once';
    await browser.evalAsync(`(() => {
      const sm = window.sceneManager;
      let injected = false;
      sm.on('objectTransformed', () => {
        if (injected || !window.agent._tx.open) return;
        injected = true;
        queueMicrotask(() => {
          const manual = new window.THREE.Mesh(new window.THREE.BoxGeometry(), new window.THREE.MeshStandardMaterial());
          manual.name = 'ManualCube';
          sm.addObject(manual, null, false, true);
          window.aiCopilot.clearConversationOnly();
        });
      });
    })()`);
    assert.deepEqual(await requestFix(), ['ABORTED_STOP_OR_CLEAR', 2.5, 2.5]);
    assert.deepEqual(await browser.evalAsync(`(() => {
      const sm = window.sceneManager;
      const obj = sm.rootContainer.getObjectByName('ManualCube');
      const own = !!obj && sm.undoStack.at(-1)?.object === obj;
      sm.undo();
      return [own, !!sm.rootContainer.getObjectByName('ManualCube'), window.agent._tx.open];
    })()`), [true, false, false], 'Clear must preserve ManualCube and its Undo entry');
    assert.equal(undoRes.cubeY, 2.5, `${mode}: Level-1 Undo must restore cube back to y=2.5`);
    assert.equal(undoRes.b0Valid, true, `${mode}: B0 2x2 preview must have all valid panels`);
    const b0Art = saveDataUrlArtifact(undoRes.b0Url, `track410b_${mode}_01_b0_floating`);

    // 3. Full 50/50 Undo stack + non-vision gemma-4-31b-it Geometry-only fallback (0 image_url)!
    scenario = 'non_vision';
    step = 0;
    const nonVisLogBefore = chatLog.length;
    const nonVisRes = await browser.evalAsync(`(async () => {
      const sm = window.sceneManager;
      const cp = window.aiCopilot;
      while (sm.undoStack.length < 50) {
        sm.executeCommand({ description: 'Fill_' + sm.undoStack.length, execute() {}, undo() {} });
      }
      const cube = sm.rootContainer.getObjectByName('FloatingCube_410B');
      const fId = cube.userData.agentId || cube.name;
      const res = await cp._runPostTurnSelfCorrection({
        promptText: 'Place cube on floor',
        scopedTargetIds: [fId],
        turnPlan: { provider: 'gemini', model: 'gemma-4-31b-it', authMode: 'managed', visualCritiqueEnabled: true, execPolicy: { readOnly: false, allowCodeExecution: true } },
      });
      const depthAfterAccept = sm.undoStack.length;
      const yAfterAccept = Number(cube.position.y.toFixed(2));
      const u50 = await cp.undoLastSelfCorrection();
      const yAfterUndo50 = Number(cube.position.y.toFixed(2));
      return { status: res?.status, depthAfterAccept, yAfterAccept, u50Ok: u50?.ok, yAfterUndo50 };
    })()`);
    const nonVisCalls = chatLog.slice(nonVisLogBefore);
    assert.equal(nonVisRes.status, 'IMPROVED_ACCEPTED', `${mode}: non-vision Geometry-only must succeed`);
    assert.equal(nonVisCalls.length, 1, `${mode}: strict 1-request budget`);
    assert.equal(nonVisCalls[0].imageCount, 0, `${mode}: non-vision model must send 0 images`);
    assert.equal(nonVisRes.depthAfterAccept, 50, `${mode}: stack stays capped at 50/50`);
    assert.equal(nonVisRes.yAfterAccept, 0.5, `${mode}: non-vision self-correction grounded cube to y=0.5`);
    assert.equal(nonVisRes.u50Ok, true, `${mode}: Undo on full 50/50 stack must SUCCEED`);
    assert.equal(nonVisRes.yAfterUndo50, 2.5, `${mode}: 50/50 Undo restored cube to y=2.5`);

    // 4. Geometry-only clearConversationOnly aborts active self-correction mid-flight
    scenario = 'delayed_clear';
    step = 0;
    delayedResolver = null;
    await browser.evalAsync(`(() => {
      const cp = window.aiCopilot;
      const cube = window.sceneManager.rootContainer.getObjectByName('FloatingCube_410B');
      const fId = cube.userData.agentId || cube.name;
      window.__sc410bClearPromise = cp._runPostTurnSelfCorrection({
        promptText: 'Place cube on floor',
        scopedTargetIds: [fId],
        turnPlan: { provider: 'gemini', model: 'gemma-4-31b-it', authMode: 'managed', visualCritiqueEnabled: true, execPolicy: { readOnly: false, allowCodeExecution: true } },
      });
    })()`);
    await waitFor(() => Boolean(delayedResolver), `${mode}: delayed_clear request`, 8000);
    await browser.evalAsync('window.aiCopilot.clearConversationOnly()');
    delayedResolver?.();
    const clearRes = await browser.evalAsync(`(async () => {
      const r = await window.__sc410bClearPromise;
      delete window.__sc410bClearPromise;
      const cube = window.sceneManager.rootContainer.getObjectByName('FloatingCube_410B');
      return { status: r?.status, cubeY: Number(cube.position.y.toFixed(2)) };
    })()`);
    assert.equal(clearRes.status, 'ABORTED_STOP_OR_CLEAR', `${mode}: clearConversationOnly must abort Geometry-only self-correction`);
    assert.equal(clearRes.cubeY, 2.5, `${mode}: cancelled self-correction must leave cube at y=2.5`);

    // 5. Real Worker DSL Pass 2: block exportModel & setupSunLight(withSky), and rollback regressed Pass 2 candidate
    scenario = 'dsl_regress';
    step = 0;
    const dslRes = await browser.evalAsync(`(async () => {
      const cp = window.aiCopilot;
      const sm = window.sceneManager;
      // Ground the scene cleanly first as Pass 1 baseline
      const cube = sm.rootContainer.getObjectByName('FloatingCube_410B');
      const byst = sm.rootContainer.getObjectByName('BystanderCube_410B');
      cube.position.set(0, 0.5, 0); cube.updateWorldMatrix(true, true);
      byst.position.set(4, 0.5, 0); byst.updateWorldMatrix(true, true);
      const undoBefore = sm.undoStack.length;

      let exportCalled = false;
      const origExport = window.studio?.exportModel;
      if (window.studio) window.studio.exportModel = async () => { exportCalled = true; return { ok: true }; };
      const blockedExport = await cp.executeGeneratedCode('studio.exportModel({ format: "glb" });', { selfCorrectionMode: true, skipHumanAnimation: true });
      const errExport = cp._lastExecutionError?.code || cp._lastExecutionError?.message || '';
      if (window.studio && origExport) window.studio.exportModel = origExport;

      const blockedSky = await cp.executeGeneratedCode('studio.setupSunLight({ withSky: true });', { selfCorrectionMode: true, skipHumanAnimation: true });
      const errSky = cp._lastExecutionError?.code || cp._lastExecutionError?.message || '';

      const refineRes = await cp.refineCurrentSceneWithVision({
        originalPrompt: 'Build grounded cubes on a floor',
        previousCode: 'studio.addCube({ name: "FloatingCube_410B", x: 0, y: 0.5, z: 0 });',
        turnPlan: { provider: 'gemini', model: 'gemini-3.5-flash-lite', authMode: 'managed', visualCritiqueEnabled: true, execPolicy: { readOnly: false, allowCodeExecution: true } },
      });
      const stillHasOrig = Boolean(sm.rootContainer.getObjectByName('FloatingCube_410B'));
      const hasRegressed = Boolean(sm.rootContainer.getObjectByName('RegressedFloaterA'));
      const obsRollback = await cp.observeCurrentScene({ includeVisual: true, preset: 'overview_2x2' });
      return {
        blockedExport,
        exportCalled,
        errExport,
        blockedSky,
        errSky,
        refineOk: Boolean(refineRes?.ok),
        refineReason: refineRes?.reason || '',
        stillHasOrig,
        hasRegressed,
        undoDelta: sm.undoStack.length - undoBefore,
        rbUrl: obsRollback?.visual?.dataUrl || null,
        rbValid: Boolean(obsRollback?.renderSanity?.allPanelsValid),
      };
    })()`);
    assert.equal(dslRes.blockedExport, false, `${mode}: exportModel must be blocked in DSL selfCorrectionMode`);
    assert.equal(dslRes.exportCalled, false, `${mode}: exportModel stub must have 0 calls`);
    assert.match(dslRes.errExport, /E_SELF_CORRECTION_DISALLOWED_EFFECT|forbids/i);
    assert.equal(dslRes.blockedSky, false, `${mode}: setupSunLight(withSky) must be blocked in DSL selfCorrectionMode`);
    assert.match(dslRes.errSky, /E_SELF_CORRECTION_DISALLOWED_EFFECT|forbids/i);
    assert.equal(dslRes.refineOk, false, `${mode}: regressed DSL Pass 2 must be rejected and rolled back`);
    assert.equal(dslRes.stillHasOrig, true, `${mode}: Pass 1 FloatingCube_410B must survive DSL Pass 2 rollback`);
    assert.equal(dslRes.hasRegressed, false, `${mode}: rejected RegressedFloaterA must not remain in scene`);
    assert.equal(dslRes.undoDelta, 0, `${mode}: rolled back DSL Pass 2 must push 0 entries onto undoStack`);
    assert.equal(dslRes.rbValid, true, `${mode}: post-rollback 2x2 preview must be valid`);
    assert.match(dslRes.refineReason, /REGRESSED_ROLLED_BACK/, 'Must reach the evaluator rollback');
    const refine = () => browser.evalAsync(`(async () => {
      const sm = window.sceneManager;
      const before = sm.undoStack.length;
      const result = await window.aiCopilot.refineCurrentSceneWithVision({
        originalPrompt: 'Retain the cubes and update the orange material',
        turnPlan: { provider: 'gemini', model: 'gemini-3.5-flash-lite', authMode: 'managed',
          visualCritiqueEnabled: true, execPolicy: { allowCodeExecution: true } },
      });
      const cube = sm.rootContainer.getObjectByName('FloatingCube_410B');
      const count = sm.rootContainer.children.length;
      return { ok: result.ok, reason: result.reason, color: cube?.material?.color?.getHex(), count, delta: sm.undoStack.length - before };
    })()`);
    scenario = 'dsl_floor';
    const floorOnly = await refine();
    assert.match(floorOnly.reason, /preserve existing objects/);
    assert.deepEqual([floorOnly.ok, floorOnly.count, floorOnly.delta], [false, 3, 0]);
    scenario = 'dsl_color';
    const color = await refine();
    assert.deepEqual([color.ok, color.count, color.delta, color.color], [true, 3, 1, 0x22cc88], JSON.stringify(color));
    const rbArt = saveDataUrlArtifact(dslRes.rbUrl, `track410b_${mode}_03_dsl_rollback`);

    console.log(`PASS  Track 4.10B Chromium (${mode}): B0=${b0Art.bytes}B B1=${b1Art.bytes}B RB=${rbArt.bytes}B | 50/50 Undo + non-vision(0 imgs) + Clear + DSL gate OK`);
  } finally {
    await browser.close();
    await srv.close();
  }
}

const args = process.argv.slice(2);
const wantDev = args.includes('--dev') || (!args.includes('--dev') && !args.includes('--dist'));
const wantDist = args.includes('--dist');

if (wantDev) await runBrowserMode('dev');
if (wantDist) await runBrowserMode('dist');
console.log(`ok   Track 4.10B browser E2E (${[wantDev && 'dev', wantDist && 'dist'].filter(Boolean).join('+')})`);

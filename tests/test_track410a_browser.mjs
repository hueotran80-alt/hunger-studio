import { checkObservationLifecycle } from './track4/probes_track410a_browser.mjs';
// Track 4.10A: real Studio rendering, vision requests and cancellation against a loopback provider.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { launchCdpBrowser, startStaticTestServer } from './helpers/chrome-cdp-harness.mjs';
import { TINY_PNG_URL, TINY_PNG_RED_URL } from './track4/probes_track410a_core.mjs';

const ROOT = process.cwd();
const DIST_DIR = path.join(ROOT, 'dist');
const SHOT_DIR = process.env.SHOT_DIR || '';
const DEV_CSP =
  "default-src 'self'; script-src 'self' 'unsafe-inline' 'unsafe-eval' 'wasm-unsafe-eval' blob:; " +
  "style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; " +
  "media-src 'self' blob: data:; worker-src 'self' blob:; connect-src 'self' ws: wss: blob: data:; " +
  "object-src 'none'; base-uri 'self'; frame-ancestors 'self'";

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
  const urls = [];
  for (const m of (Array.isArray(body?.messages) ? body.messages : [])) {
    if (!Array.isArray(m?.content)) continue;
    for (const p of m.content) {
      if (p?.type === 'image_url' && p.image_url?.url) {
        count += 1;
        urls.push(p.image_url.url);
      }
    }
  }
  return { count, urls };
}

function makeChatReplyJson(content) {
  return JSON.stringify({
    id: `chatcmpl_410a_${Date.now()}`,
    object: 'chat.completion',
    model: 'gemini-3.5-flash-lite',
    choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
  });
}

async function runBrowserMode(mode) {
  const rootDir = mode === 'dist' ? DIST_DIR : ROOT;
  assert.ok(fs.existsSync(path.join(rootDir, 'index.html')), `Missing ${rootDir}/index.html`);

  const chatLog = [];
  let chatScenario = 'vision_forward';
  let scenarioStep = 0;
  let delayedHopResolver = null;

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
          const imgStats = countRequestImages(body);
          scenarioStep += 1;
          chatLog.push({
            scenario: chatScenario,
            step: scenarioStep,
            model: body.model,
            bodyBytes: Buffer.byteLength(rawText, 'utf8'),
            imageCount: imgStats.count,
            imageUrls: imgStats.urls,
            hasStream: Boolean(body.stream),
          });

          let reply = 'Done.';
          if (chatScenario === 'vision_forward') {
            if (scenarioStep === 1) reply = '```json\n{"tool":"observe.inspectSheet","args":[{"preset":"turnaround","width":640,"height":512}]}\n```';
            else if (scenarioStep === 2) reply = '```json\n{"tool":"observe.screenshot","args":[{"width":320,"height":240,"format":"jpeg"}]}\n```';
            else reply = 'Đã quan sát xong cảnh 3D đa góc.';
          } else if (chatScenario === 'qa_off' || chatScenario === 'non_vision') {
            if (scenarioStep === 1) reply = '```json\n{"tool":"observe.screenshot","args":[{"width":320,"height":240,"format":"jpeg"}]}\n```';
            else reply = 'Hoàn tất kiểm tra không kèm pixel.';
          } else if (chatScenario === 'budget_7_imgs') {
            if (scenarioStep === 1) reply = '```json\n{"tool":"observe.screenshot","args":[{"width":320,"height":240,"format":"jpeg"}]}\n```';
            else if (scenarioStep === 2) reply = '```json\n{"tool":"observe.inspectSheet","args":[{"preset":"turnaround","width":640,"height":512}]}\n```';
            else reply = 'Đã tôn trọng ngân sách 6 ảnh.';
          } else if (chatScenario === 'post_commit') {
            if (scenarioStep === 1) reply = '{"tool":"object.create","args":[{"type":"cube","name":"ScorecardProbe"}]}';
          } else if (chatScenario === 'live_revoke') {
            if (scenarioStep === 1) {
              await new Promise(r => { delayedHopResolver = r; });
              reply = '{"tool":"observe.screenshot","args":[{"width":320,"height":240}]}';
            }
          } else if (chatScenario === 'stale_clear') {
            if (scenarioStep === 1) reply = '```json\n{"tool":"observe.screenshot","args":[{"width":320,"height":240,"format":"jpeg"}]}\n```';
            else {
              await new Promise((r) => { delayedHopResolver = r; });
              reply = 'Stale reply should never land.';
            }
          }
          if (res.destroyed || res.writableEnded) return;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(makeChatReplyJson(reply));
        });
        return true;
      }
      if (mode === 'dev' && (clean === '/' || clean === '/index.html')) {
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
    assert.equal(ready, true, `${mode}: renderer initialization failed`);
    await browser.evalAsync('window.app._ensureAdvancedLoaded?.()');
    await waitFor(
      () => browser.evalAsync('Boolean(window.agent && window.aiCopilot.__agentToolBridge)'),
      `Agent orchestrator ready (${mode})`,
      20_000,
    );

    // 1. Setup real scene: Floor + bright OrangeHeroCube + FloatingCube + OutOfFrustumCube + VoicePreview ghost + Cursor + custom viewport
    const setupRes = await browser.evalAsync(`(async () => {
      const THREE = window.THREE;
      const sm = window.sceneManager;
      const eng = window.engine;
      sm.clearScene();
      const floor = new THREE.Mesh(new THREE.BoxGeometry(16, 0.2, 16), new THREE.MeshStandardMaterial({ color: 0x333844, roughness: 0.8 }));
      floor.name = 'Floor_410A'; floor.position.set(0, -0.1, 0); sm.addObject(floor, false);
      const hero = new THREE.Mesh(new THREE.BoxGeometry(2.2, 2.2, 2.2), new THREE.MeshStandardMaterial({ color: 0xff6a00, roughness: 0.35 }));
      hero.name = 'OrangeHeroCube'; hero.position.set(0, 1.1, 0); sm.addObject(hero, false);
      const floater = new THREE.Mesh(new THREE.BoxGeometry(0.8, 0.8, 0.8), new THREE.MeshStandardMaterial({ color: 0x22cc88, roughness: 0.4 }));
      floater.name = 'FloatingBox_410A'; floater.position.set(3.2, 3.0, 0); sm.addObject(floater, false);
      const farCube = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial({ color: 0x3388ff }));
      farCube.name = 'OutOfFrustum_410A'; farCube.position.set(18, 0.5, 0); sm.addObject(farCube, false);

      // VoicePreview ghost inside scene + visible cursor helper to prove exclusion
      const ghost = new THREE.Mesh(new THREE.BoxGeometry(4, 4, 4), new THREE.MeshBasicMaterial({ color: 0xff00ff }));
      ghost.name = 'VoicePreview_Ghost410A'; ghost.userData.isVoicePreview = true; ghost.position.set(0, 1.1, 0);
      eng.scene.add(ghost);
      const cursor = new THREE.Mesh(new THREE.BoxGeometry(3, 3, 3), new THREE.MeshBasicMaterial({ color: 0x00ffff }));
      cursor.name = 'Blender_3D_Cursor'; cursor.position.set(0, 1.1, 0);
      eng.scene.add(cursor);

      sm.setSelection([hero]);
      // Wait for Outliner MutationObserver / AgentUI.tagAll from sm.addObject above to settle
      await new Promise((r) => setTimeout(r, 120));
      const unassignedProbe = new THREE.Mesh(new THREE.BoxGeometry(0.4, 0.4, 0.4), new THREE.MeshStandardMaterial({ color: 0xffaa00 }));
      unassignedProbe.name = 'UnassignedProbeMesh'; unassignedProbe.position.set(-2.5, 0.2, 0);
      (sm.rootContainer || eng.scene).add(unassignedProbe);
      eng.camera.position.set(5, 4, 8);
      eng.camera.lookAt(0, 1, 0);
      eng.camera.aspect = 1.45;
      eng.camera.updateProjectionMatrix();
      eng.camera.updateMatrixWorld(true);
      eng.renderer.setViewport(10, 12, 300, 200);
      eng.renderer.setScissor(10, 12, 300, 200);
      eng.renderer.setScissorTest(true);
      return {
        undoLen: sm.undoStack.length,
        probeAgentIdBefore: unassignedProbe.userData.agentId ?? null,
        selectedName: sm.getActiveObject()?.name || null,
      };
    })()`);
    assert.equal(setupRes.probeAgentIdBefore, null, `[${mode}] UnassignedProbeMesh starts without agentId`);

    // 2. Run read-only observeCurrentScene (2x2 sheet + Deterministic Scorecard) & decode real RGBA pixels in Chromium
    const obsRes = await browser.evalAsync(`(async () => {
      const eng = window.engine;
      const sm = window.sceneManager;
      const cp = window.aiCopilot;
      const probeMesh = (sm.rootContainer || eng.scene).getObjectByName('UnassignedProbeMesh');
      // Set custom viewport/scissor/aspect immediately before capture (zero RAF gap before inspectSheet snapshots them)
      eng.camera.aspect = 1.45;
      eng.camera.updateProjectionMatrix();
      eng.renderer.setViewport(10, 12, 300, 200);
      eng.renderer.setScissor(10, 12, 300, 200);
      eng.renderer.setScissorTest(true);
      // Record exact renderer state synchronously when inspectSheet's finally calls requestRender()
      let restoredInFinally = null;
      const origReqRender = eng.requestRender?.bind(eng);
      eng.requestRender = (...args) => {
        if (!restoredInFinally) {
          const vp = new window.THREE.Vector4();
          const sc = new window.THREE.Vector4();
          eng.renderer.getViewport(vp);
          eng.renderer.getScissor(sc);
          restoredInFinally = {
            viewport: vp.toArray(),
            scissor: sc.toArray(),
            scissorTest: eng.renderer.getScissorTest(),
            aspect: Number(eng.camera.aspect.toFixed(2)),
          };
        }
        return origReqRender?.(...args);
      };
      const obs = await cp.observeCurrentScene({ includeVisual: true, preset: 'overview_2x2' });
      if (origReqRender) eng.requestRender = origReqRender;

      // Decode real multi-view JPEG via Chromium Image.decode + 2D canvas getImageData
      const img = new Image();
      img.src = obs.visual.dataUrl;
      await img.decode();
      const c = document.createElement('canvas');
      c.width = img.naturalWidth; c.height = img.naturalHeight;
      const ctx = c.getContext('2d', { willReadFrequently: true });
      ctx.drawImage(img, 0, 0);
      const data = ctx.getImageData(0, 0, c.width, c.height).data;
      let orangePx = 0, magentaPx = 0;
      const byPanel = [0, 0, 0, 0];
      for (let i = 0; i < data.length; i += 4) {
        const r = data[i], g = data[i + 1], b = data[i + 2];
        if (r > 160 && r - g > 45 && g - b > 25 && g > 50) {
          orangePx++;
          const x = (i / 4) % c.width, y = Math.floor(i / 4 / c.width);
          if (y % (c.height / 2) > 40) byPanel[Number(x >= c.width / 2) + 2 * Number(y >= c.height / 2)]++;
        }
        if (r > 210 && g < 40 && b > 210) magentaPx += 1;
      }
      c.width = 0; c.height = 0;
      return {
        ok: obs.ok,
        dataUrl: obs.visual.dataUrl,
        panelCount: obs.visual.panels.length,
        renderSanity: obs.renderSanity,
        framingSpec: obs.framingSpec,
        scorecardFloating: obs.scorecard.spatial.counts.floating,
        scorecardOutOfFrustum: obs.scorecard.framing?.counts?.outOfFrustum ?? -1,
        scorecardDefinitiveTopo: obs.scorecard.topology.definitiveDefectCount,
        scorecardSeamEdges: obs.scorecard.topology.indexedOpenBoundaryEdges,
        hasBase64InSummary: JSON.stringify(cp._lastObservationSummary).includes('data:image/'),
        orangePx, byPanel,
        magentaPx,
        viewportAfter: restoredInFinally?.viewport || null,
        scissorAfter: restoredInFinally?.scissor || null,
        scissorTestAfter: restoredInFinally?.scissorTest ?? null,
        aspectAfter: restoredInFinally?.aspect ?? null,
        undoLenAfter: sm.undoStack.length,
        probeAgentIdAfter: probeMesh?.userData?.agentId ?? null,
        selectedAfter: sm.getActiveObject()?.name || null,
      };
    })()`);

    assert.equal(obsRes.ok, true, `[${mode}] observeCurrentScene must succeed`);
    assert.equal(obsRes.panelCount, 4, `[${mode}] overview_2x2 must produce 4 panels`);
    assert.equal(obsRes.renderSanity.allPanelsValid, true, `[${mode}] all 4 panels must pass pixel sanity`);
    assert.ok(obsRes.orangePx > 500, `[${mode}] decoded 2x2 sheet must contain real OrangeHeroCube pixels (got ${obsRes.orangePx})`);
    assert.ok(obsRes.byPanel.every(n => n > 50), 'Missing hero in one or more panels ' + obsRes.byPanel);
    assert.equal(obsRes.magentaPx, 0, `[${mode}] VoicePreview magenta ghost must be excluded (got ${obsRes.magentaPx})`);
    assert.deepEqual(obsRes.viewportAfter, [10, 12, 300, 200], `[${mode}] renderer viewport must be restored`);
    assert.deepEqual(obsRes.scissorAfter, [10, 12, 300, 200], `[${mode}] renderer scissor must be restored`);
    assert.equal(obsRes.scissorTestAfter, true, `[${mode}] renderer scissorTest must be restored`);
    assert.equal(obsRes.aspectAfter, 1.45, `[${mode}] camera.aspect must be restored`);
    assert.equal(obsRes.undoLenAfter, setupRes.undoLen, `[${mode}] observation must NOT touch undoStack`);
    assert.equal(obsRes.probeAgentIdAfter, null, `[${mode}] observation must NOT assign userData.agentId`);
    assert.equal(obsRes.selectedAfter, 'OrangeHeroCube', `[${mode}] observation must NOT mutate selection`);
    assert.ok(obsRes.scorecardFloating >= 1, `[${mode}] Scorecard must detect floating box`);
    assert.equal(obsRes.scorecardOutOfFrustum, 1, `[${mode}] Scorecard must detect outOfFrustum=1`);
    assert.equal(obsRes.scorecardDefinitiveTopo, 0, `[${mode}] BoxGeometry must have 0 definitive topology holes`);
    assert.ok(obsRes.scorecardSeamEdges >= 24, `[${mode}] BoxGeometry seam edges recorded honestly`);
    assert.equal(obsRes.hasBase64InSummary, false, `[${mode}] _lastObservationSummary must hold 0 base64`);

    const savedSheet = saveDataUrlArtifact(obsRes.dataUrl, `track410a_${mode}_01_multiview_2x2`);

    // Keep overlays visible through wire capture to exercise both exclusion paths.
    await browser.evalAsync(`(() => {
      const eng = window.engine;
      eng.renderer.setScissorTest(false);
      const el = eng.renderer.domElement;
      eng.renderer.setViewport(0, 0, el.clientWidth || el.width, el.clientHeight || el.height);
      eng.camera.aspect = (el.clientWidth || 1280) / Math.max(1, el.clientHeight || 820);
      eng.camera.updateProjectionMatrix();
      eng.render?.();
      window.aiCopilot.settings.provider = 'gemini';
      window.aiCopilot.settings.geminiModel = 'gemini-3.5-flash-lite';
      window.aiCopilot.settings.visualCritique = true;
      window.aiCopilot.settings.autoRunCode = true;
      return true;
    })()`);

    // 3. Structured Agent Ephemeral Vision Forwarding over real loopback /api/ai/chat (Vision QA ON)
    chatScenario = 'vision_forward'; scenarioStep = 0;
    const fwdRes = await browser.evalAsync(`(async () => {
      const cp = window.aiCopilot;
      const sm = window.sceneManager;
      const undoBefore = sm.undoStack.length;
      cp.textarea.value = 'Hãy quan sát cảnh hiện tại';
      const r = await cp.handleUserSubmit();
      return {
        ok: r?.ok,
        undoBefore,
        undoAfter: sm.undoStack.length,
        turnsHasBase64: JSON.stringify(cp.conversationContext.turns).includes('data:image/'),
        traceHasBase64: JSON.stringify(cp._lastAgentTurnTrace || {}).includes('data:image/'),
        lsHasBase64: Object.values(localStorage).some((v) => String(v).includes('data:image/')),
      };
    })()`);
    assert.equal(fwdRes.ok, true, `[${mode}] vision_forward turn must succeed`);
    assert.equal(fwdRes.undoAfter, fwdRes.undoBefore, `[${mode}] observe-only turn must NOT mutate undoStack`);
    assert.equal(fwdRes.turnsHasBase64, false, `[${mode}] conversationContext.turns must hold 0 base64`);
    assert.equal(fwdRes.traceHasBase64, false, `[${mode}] turnTrace must hold 0 base64`);
    assert.equal(fwdRes.lsHasBase64, false, `[${mode}] localStorage must hold 0 base64`);

    const vfLogs = chatLog.filter((l) => l.scenario === 'vision_forward');
    assert.equal(vfLogs.length, 3, `[${mode}] expected 3 hops in vision_forward`);
    assert.equal(vfLogs[0].imageCount, 0, `[${mode}] hop 1 has 0 images`);
    assert.equal(vfLogs[1].imageCount, 1, `[${mode}] hop 2 MUST receive inspectSheet pixel`);
    assert.equal(vfLogs[2].imageCount, 2, `[${mode}] hop 3 MUST receive inspectSheet + screenshot pixels`);

    // Decode actual wire image received by loopback server inside Chromium to verify real orange pixels!
    const pixels = async (url) => browser.evalAsync(`(async () => {
      const img = new Image();
      img.src = ${JSON.stringify(url)};
      await img.decode();
      const c = document.createElement('canvas'); c.width = img.naturalWidth; c.height = img.naturalHeight;
      const ctx = c.getContext('2d', { willReadFrequently: true }); ctx.drawImage(img, 0, 0);
      const d = ctx.getImageData(0, 0, c.width, c.height).data;
      let orange = 0, overlay = 0;
      for (let i = 0; i < d.length; i += 4) {
        if (d[i] > 160 && d[i] - d[i+1] > 45 && d[i+1] - d[i+2] > 25 && d[i+1] > 50) orange++;
        if (d[i+2] > 200 && Math.abs(d[i] - d[i+1]) > 175) overlay++;
      }
      c.width = 0; c.height = 0;
      return { w: img.naturalWidth, h: img.naturalHeight, orange, overlay };
    })()`);
    const wirePixelCheck = await pixels(vfLogs[1].imageUrls[0]);
    const shot = await pixels(vfLogs[2].imageUrls[1]);
    assert.deepEqual([shot.w, shot.h], [320, 240]);
    assert.ok(shot.orange > 200 && shot.overlay < 20, JSON.stringify(shot));
    saveDataUrlArtifact(vfLogs[2].imageUrls[1], 'track410a_' + mode + '_03_wire_screenshot');
    assert.ok(wirePixelCheck.orange > 200, `[${mode}] wire inspectSheet image must contain real orange pixels (got ${wirePixelCheck.orange})`);
    const savedWire = saveDataUrlArtifact(vfLogs[1].imageUrls[0], `track410a_${mode}_02_wire_forwarded_sheet`);

    // 4. Vision QA OFF -> 0 image forwarded
    chatScenario = 'qa_off'; scenarioStep = 0;
    await browser.evalAsync(`(async () => {
      const cp = window.aiCopilot;
      cp.settings.visualCritique = false;
      cp.textarea.value = 'Kiểm tra khi tắt Vision QA';
      await cp.handleUserSubmit();
      return true;
    })()`);
    const qaOffLogs = chatLog.filter((l) => l.scenario === 'qa_off');
    assert.equal(qaOffLogs.length, 2, `[${mode}] qa_off expected 2 hops`);
    assert.equal(qaOffLogs[1].imageCount, 0, `[${mode}] Vision QA OFF must forward 0 images`);

    // 5. Non-vision model (gemma-4-31b-it) -> 0 image forwarded even when Vision QA ON
    chatScenario = 'non_vision'; scenarioStep = 0;
    await browser.evalAsync(`(async () => {
      const cp = window.aiCopilot;
      cp.settings.visualCritique = true;
      cp.settings.geminiModel = 'gemma-4-31b-it';
      cp.textarea.value = 'Kiểm tra non-vision model';
      await cp.handleUserSubmit();
      cp.settings.geminiModel = 'gemini-3.5-flash-lite';
      return true;
    })()`);
    const nvLogs = chatLog.filter((l) => l.scenario === 'non_vision');
    assert.equal(nvLogs.length, 2, `[${mode}] non_vision expected 2 hops`);
    assert.equal(nvLogs[1].imageCount, 0, `[${mode}] non-vision model must forward 0 images`);

    // 6. Budget: 5 user images + 2 observe calls -> <= 6 images on wire, all 5 user refs preserved
    chatScenario = 'budget_7_imgs'; scenarioStep = 0;
    await browser.evalAsync(`(async () => {
      const cp = window.aiCopilot;
      cp.attachedImages = [0, 1, 2, 3, 4].map((i) => ({
        id: 'u_' + i, name: 'ref_' + i + '.png', type: 'image/png', role: 'reference',
        dataUrl: i % 2 === 0 ? ${JSON.stringify(TINY_PNG_URL)} : ${JSON.stringify(TINY_PNG_RED_URL)},
      }));
      cp.textarea.value = 'Kiểm tra giới hạn 6 ảnh';
      await cp.handleUserSubmit();
      return true;
    })()`);
    const budLogs = chatLog.filter((l) => l.scenario === 'budget_7_imgs');
    assert.equal(budLogs.length, 3, `[${mode}] budget_7_imgs expected 3 hops`);
    assert.deepEqual(budLogs[2].imageUrls.slice(0, 5), budLogs[0].imageUrls);
    assert.equal(budLogs[2].imageCount, 6, `[${mode}] 5 user + 2 obs must clamp to 6 images on wire`);
    assert.ok(budLogs[2].bodyBytes <= 2 * 1024 * 1024, `[${mode}] wire JSON body must be <= 2 MiB`);

    await checkObservationLifecycle(browser, chatLog, waitFor, (value) => {
      chatScenario = value; scenarioStep = 0;
    }, () => delayedHopResolver);
    delayedHopResolver = null;

    // 7. Geometry-only cancellation via clearConversationOnly (_activeTurnHasImages=false) + stale visual clear
    const cancelRes = await browser.evalAsync(`(async () => {
      const cp = window.aiCopilot;
      cp._activeTurnHasImages = false;
      const p = cp.observeCurrentScene({ includeVisual: false });
      const sig = [...cp._activeObservationControllers][0].signal;
      cp.clearConversationOnly();
      const sigAborted = sig.aborted;
      const out = await p;
      return { aborted: out.aborted, sigAborted, summary: cp._lastObservationSummary };
    })()`);
    assert.equal(cancelRes.aborted, true, `[${mode}] clearConversationOnly must cancel Geometry-only observation`);
    assert.equal(cancelRes.sigAborted, true, `[${mode}] Geometry-only AbortSignal must be aborted`);
    assert.equal(cancelRes.summary, null, `[${mode}] cancelled observation must leave _lastObservationSummary=null`);

    chatScenario = 'stale_clear'; scenarioStep = 0;
    const stalePromise = browser.evalAsync(`(async () => {
      const cp = window.aiCopilot;
      cp.textarea.value = 'Quan sát rồi xóa hội thoại';
      return await cp.handleUserSubmit();
    })()`);
    await waitFor(() => Boolean(delayedHopResolver), `stale_clear hop 2 (${mode})`);
    const midClear = await browser.evalAsync(`(() => {
      const hadImgs = window.aiCopilot._activeTurnHasImages;
      window.aiCopilot.clearConversationOnly();
      return { hadImgs };
    })()`);
    assert.equal(midClear.hadImgs, true, `[${mode}] forwarded observation image must flip _activeTurnHasImages=true`);
    delayedHopResolver();
    const staleOut = await stalePromise;
    assert.equal(staleOut?.aborted, true, `[${mode}] cleared visual turn must resolve aborted=true`);

    const pageErrors = Array.isArray(browser.pageErrors) ? browser.pageErrors : [];
    assert.equal(pageErrors.length, 0, `[${mode}] unexpected page errors: ${pageErrors.join('; ')}`);
    console.log(`PASS Track 4.10A Browser (${mode}): multiview=${savedSheet.name} (${savedSheet.bytes}B), wire=${savedWire.name} (${savedWire.bytes}B), orangePx=${obsRes.orangePx}, wireOrange=${wirePixelCheck.orange}`);
  } finally {
    await browser.close();
    await srv.close();
  }
}

const args = new Set(process.argv.slice(2));
const runDev = args.has('--dev') || (!args.has('--dist'));
const runDist = args.has('--dist');
if (runDev) await runBrowserMode('dev');
if (runDist) await runBrowserMode('dist');

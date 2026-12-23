// Track 4.10C Browser E2E: real Chromium dev/dist, real WebGL/Three scene, real Worker CSP,
// Before/After UI card + pixel diff + slider + Revert + Redo + direct-drift P0 + Voice local verify.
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

async function savePageScreenshot(browser, baseName) {
  if (!SHOT_DIR) return null;
  fs.mkdirSync(SHOT_DIR, { recursive: true });
  const shot = await browser.call('Page.captureScreenshot', { format: 'png' });
  const buf = Buffer.from(shot.data, 'base64');
  assert.ok(buf.length > 5000, `${baseName}: screenshot too small (${buf.length}B)`);
  fs.writeFileSync(path.join(SHOT_DIR, `${baseName}.png`), buf);
  return { name: `${baseName}.png`, bytes: buf.length };
}

function makeChatReplyJson(content, model = 'gemini-3.5-flash-lite') {
  return JSON.stringify({
    id: `chatcmpl_410c_${Date.now()}`,
    object: 'chat.completion',
    model,
    choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
  });
}

function extractFirstAllowedId(body) {
  for (const m of (Array.isArray(body?.messages) ? body.messages : [])) {
    const txt = typeof m?.content === 'string'
      ? m.content
      : (Array.isArray(m?.content) ? m.content.map((p) => p?.text || '').join('\n') : '');
    const match = txt.match(/Allowed target IDs[^:]*:\s*(\[[^\]]+\])/i);
    if (match) {
      try {
        const arr = JSON.parse(match[1]);
        if (Array.isArray(arr) && arr.length > 0) return arr[0];
      } catch (_) {}
    }
  }
  return null;
}

async function runBrowserMode(mode) {
  const rootDir = mode === 'dist' ? DIST_DIR : ROOT;
  assert.ok(fs.existsSync(path.join(rootDir, 'index.html')), `Missing ${rootDir}/index.html`);

  let scenario = 'structured_fix';
  let step = 0;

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
        let raw = '';
        req.on('data', (c) => { raw += c; });
        req.on('end', () => {
          const body = JSON.parse(raw);
          step += 1;
          let reply = 'Done.';
          if (scenario === 'structured_fix') {
            if (step === 1) {
              reply = '```json\n{"tool":"object.create","args":[{"type":"cube","name":"FloatingCube_410C","position":[0,2.5,0],"color":"#ff6a00"}]}\n```';
            } else if (step === 2) {
              reply = 'Đã tạo khối FloatingCube_410C theo yêu cầu.';
            } else {
              const targetId = extractFirstAllowedId(body) || 'FloatingCube_410C';
              reply = JSON.stringify({
                action: 'propose_corrections',
                rationale: 'Hạ FloatingCube_410C xuống sát mặt sàn (y=0.5).',
                corrections: [{ tool: 'object.transform', args: [targetId, { position: [0, 0.5, 0] }] }],
              });
            }
          } else if (scenario === 'dsl_recolor') {
            reply = 'Đã tinh chỉnh màu xanh ngọc nổi bật cho khối chính.\n```javascript\nconst obj = studio.getObject("FloatingCube_410C");\nif (obj && obj.material && obj.material.color) obj.material.color.setHex(0x22cc88);\n```';
          }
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

    // Setup scene: Floor + out-of-scope blue BystanderCube, open Copilot panel
    await browser.evalAsync(`(async () => {
      const THREE = window.THREE;
      const sm = window.sceneManager;
      const eng = window.engine;
      sm.clearScene();
      const floor = new THREE.Mesh(new THREE.BoxGeometry(16, 0.2, 16), new THREE.MeshStandardMaterial({ color: 0x333844, roughness: 0.8 }));
      floor.name = 'Floor_410C'; floor.position.set(0, -0.1, 0); sm.addObject(floor, null, false, false);
      const byst = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial({ color: 0x3b82f6, roughness: 0.4 }));
      byst.name = 'BystanderCube_410C'; byst.position.set(4, 2.5, 0); sm.addObject(byst, null, false, false);
      eng.camera.position.set(5.5, 4.2, 8.5);
      eng.camera.lookAt(1, 1.0, 0);
      eng.camera.updateProjectionMatrix();
      eng.camera.updateMatrixWorld(true);
      const cp = window.aiCopilot;
      cp.show();
      cp.settings.autoRunCode = true;
      cp.settings.visualCritique = true;
      cp.settings.provider = 'gemini';
      cp.settings.geminiModel = 'gemini-3.5-flash-lite';
      await new Promise((r) => setTimeout(r, 120));
    })()`);

    // 1. Structured Agent turn -> Before/After card + real pixel diff + slider/tabs
    scenario = 'structured_fix';
    step = 0;
    const scRes = await browser.evalAsync(`(async () => {
      const cp = window.aiCopilot;
      const res = await cp.sendPrompt('Create an orange cube resting cleanly on the floor');
      const card = document.querySelector('.wbs-cmp-card');
      const bImg = card?.querySelector('.wbs-cmp-before');
      const aImg = card?.querySelector('.wbs-cmp-after');
      const waitImg = (img) => !img ? Promise.resolve(false) : (img.complete && img.naturalWidth > 0 ? Promise.resolve(true) : new Promise((r) => { img.onload = () => r(true); img.onerror = () => r(false); }));
      const [bOk, aOk] = await Promise.all([waitImg(bImg), waitImg(aImg)]);
      let diffPixels = 0;
      if (bOk && aOk) {
        const c1 = document.createElement('canvas'); c1.width = 128; c1.height = 128;
        const c2 = document.createElement('canvas'); c2.width = 128; c2.height = 128;
        const g1 = c1.getContext('2d'); const g2 = c2.getContext('2d');
        g1.drawImage(bImg, 0, 0, 128, 128); g2.drawImage(aImg, 0, 0, 128, 128);
        const d1 = g1.getImageData(0, 0, 128, 128).data;
        const d2 = g2.getImageData(0, 0, 128, 128).data;
        for (let i = 0; i < d1.length; i += 4) {
          if (Math.abs(d1[i] - d2[i]) + Math.abs(d1[i + 1] - d2[i + 1]) + Math.abs(d1[i + 2] - d2[i + 2]) > 24) diffPixels += 1;
        }
      }
      const slider = card?.querySelector('.wbs-cmp-slider');
      if (slider) { slider.value = '35'; slider.dispatchEvent(new Event('input', { bubbles: true })); }
      const clipAfterSlide = aImg?.style?.clipPath || '';
      const tabBefore = card?.querySelector('.wbs-cmp-tab[data-mode="before"]');
      tabBefore?.click();
      const afterHiddenInBefore = Boolean(aImg?.hidden);
      card?.querySelector('.wbs-cmp-tab[data-mode="slider"]')?.click();
      const cube = window.sceneManager.rootContainer.getObjectByName('FloatingCube_410C');
      return {
        ok: res?.ok,
        hasBase64InReturn: JSON.stringify(res || {}).includes('data:image/'),
        cardStatus: card?.dataset?.status || null,
        beforeBlob: Boolean(bImg?.src?.startsWith('blob:')),
        afterBlob: Boolean(aImg?.src?.startsWith('blob:')),
        diffPixels,
        clipAfterSlide,
        afterHiddenInBefore,
        revertDisabled: Boolean(card?.querySelector('.wbs-cmp-revert-btn')?.disabled),
        cubeY: cube ? Number(cube.position.y.toFixed(2)) : null,
      };
    })()`);
    assert.equal(scRes.ok, true);
    assert.equal(scRes.hasBase64InReturn, false, `${mode}: sendPrompt return must contain 0 base64`);
    assert.equal(scRes.cardStatus, 'IMPROVED_ACCEPTED', `${mode}: Before/After card must show IMPROVED_ACCEPTED`);
    assert.equal(scRes.beforeBlob, true, `${mode}: Before image must use Blob URL`);
    assert.equal(scRes.afterBlob, true, `${mode}: After image must use Blob URL`);
    assert.ok(scRes.diffPixels > 40, `${mode}: Before & After images must genuinely differ in RGBA pixels (got ${scRes.diffPixels})`);
    assert.equal(scRes.clipAfterSlide, 'inset(0px 0px 0px 35%)', `${mode}: slider input must update clip-path`);
    assert.equal(scRes.afterHiddenInBefore, true, `${mode}: Before toggle must hide After image`);
    assert.equal(scRes.revertDisabled, false, `${mode}: Revert button must be enabled`);
    assert.equal(scRes.cubeY, 0.5);
    const shot1 = await savePageScreenshot(browser, `track410c_${mode}_01_before_after_card`);

    // Use trusted input: calling sm.redo() would bypass focus and keyboard routing.
    const point = await browser.evalAsync(`(() => {
      const btn = document.querySelector('.wbs-cmp-revert-btn');
      btn.scrollIntoView({ block: 'center' });
      const r = btn.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    })()`);
    for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) {
      await browser.call('Input.dispatchMouseEvent', { type, button: 'left', clickCount: 1, ...point });
    }
    const readCard = () => browser.evalAsync(`(() => {
      const card = document.querySelector('.wbs-cmp-card');
      const cube = window.sceneManager.rootContainer.getObjectByName('FloatingCube_410C');
      return [cube.position.y, card.dataset.status, card.querySelector('.wbs-cmp-revert-btn').disabled];
    })()`);
    await waitFor(async () => (await readCard())[1] === 'REVERTED', 'trusted Revert click');
    assert.deepEqual(await readCard(), [2.5, 'REVERTED', true]);
    await browser.evalAsync("document.querySelector('.wbs-cmp-card').scrollIntoView({block:'start'});true");
    const shot2 = await savePageScreenshot(browser, `track410c_${mode}_02_reverted_card`);
    for (const type of ['rawKeyDown', 'keyUp']) {
      await browser.call('Input.dispatchKeyEvent', { type, modifiers: 2, key: 'y', code: 'KeyY', windowsVirtualKeyCode: 89 });
    }
    assert.deepEqual(await readCard(), [0.5, 'IMPROVED_ACCEPTED', false], 'Redo must restore card and receipt');
    await savePageScreenshot(browser, `track410c_${mode}_04_redo`);

    scenario = 'dsl_recolor';
    step = 0;
    const driftAndDslRes = await browser.evalAsync(`(async () => {
      const sm = window.sceneManager;
      const cp = window.aiCopilot;
      const cube = sm.rootContainer.getObjectByName('FloatingCube_410C');
      const yAfterRedo = Number(cube.position.y.toFixed(2));
      // Ground bystander too so scene is clean for DSL Pass 2
      const byst = sm.rootContainer.getObjectByName('BystanderCube_410C');
      byst.position.set(4, 0.5, 0); byst.updateWorldMatrix(true, true);

      // Run real manual Vision Refine Pass 2 (recolor cube to 0x22cc88)
      await cp._runInteractiveVisionRefine('Make the orange cube bright emerald green', 'studio.addCube({ name: "FloatingCube_410C" });');
      const hexAfterDsl = cube.material.color.getHex();
      const dslCard = document.querySelectorAll('.wbs-cmp-card[data-kind="dsl"]');
      const activePairs = cp._comparisonStore?.getActiveStats?.()?.activePairs ?? -1;

      const isolated = [];
      const top = sm.undoStack.at(-1);
      for (const [obj, key, value] of [
        [cube.position, 'x', 3.12], [cube.material, 'roughness', 0.127],
        [cube.userData, 'localEdit', 'manual'], [cube.material, 'envMapIntensity', 2.75],
        [cube.material, 'flatShading', !cube.material.flatShading], [cube.material, 'normalMap', new window.THREE.Texture()],
      ]) {
        const original = obj[key];
        obj[key] = value;
        const out = await cp.revertLastDslSelfCorrection();
        isolated.push([key, out?.code, obj[key] === value, sm.undoStack.at(-1) === top]);
        if (original === undefined) delete obj[key]; else obj[key] = original;
      }
      const lastDslCard = dslCard[dslCard.length - 1];
      lastDslCard?.querySelector('.wbs-cmp-revert-btn')?.click();
      await new Promise((r) => setTimeout(r, 120));
      const hexAfterDslRevert = cube.material.color.getHex();
      sm.redo();
      const hexAfterDslRedo = cube.material.color.getHex();

      const dslRedo = [lastDslCard.dataset.status, lastDslCard.querySelector('.wbs-cmp-revert-btn').disabled];
      const oldImages = [...lastDslCard.querySelectorAll('img')];
      cp.stopGeneration();
      const stopped = [cp._comparisonStore.getActiveStats().activePairs, cp._activeComparisonCard,
        oldImages.some(img => img.hasAttribute('src')), cp._lastDslSelfCorrection];
      // Same Worker edit on the already-green cube must not claim an improvement.
      await cp._runInteractiveVisionRefine('Keep the current green', 'studio.addCube({ name: "FloatingCube_410C" });');
      const noop = [sm.undoStack.at(-1) === top, cp._comparisonStore.getActiveStats().activePairs,
        document.querySelectorAll('.wbs-cmp-card[data-kind="dsl"]').length,
        cp.messageList.innerText.includes('Vision Refine giữ nguyên cảnh hiện tại.')];
      cp.clearConversationOnly();
      return {
        yAfterRedo, hexAfterDsl, dslCardCount: dslCard.length, activePairs,
        isolated, hexAfterDslRevert, hexAfterDslRedo, dslRedo, stopped, noop,
        cardsAfterClear: document.querySelectorAll('.wbs-cmp-card').length,
        pairsAfterClear: cp._comparisonStore.getActiveStats().activePairs,
      };
    })()`);
    assert.equal(driftAndDslRes.yAfterRedo, 0.5, `${mode}: Redo must restore cube to y=0.5`);
    assert.equal(driftAndDslRes.hexAfterDsl, 0x22cc88, `${mode}: DSL Pass 2 must recolor cube to 0x22cc88`);
    assert.ok(driftAndDslRes.dslCardCount >= 1, `${mode}: DSL Pass 2 must mount Before/After card`);
    assert.equal(driftAndDslRes.activePairs, 1, `${mode}: Only 1 active Blob pair may remain in RAM`);
    for (const [key, code, preserved, sameCommand] of driftAndDslRes.isolated) {
      assert.deepEqual([code, preserved, sameCommand], ['E_HISTORY_DRIFT', true, true], 'isolated ' + key);
    }
    assert.deepEqual(driftAndDslRes.dslRedo, ['IMPROVED_ACCEPTED', false]);
    assert.deepEqual(driftAndDslRes.stopped, [0, null, false, null]);
    assert.deepEqual(driftAndDslRes.noop, [true, 0, 1, true], 'no-op cannot report improvement');
    assert.equal(driftAndDslRes.hexAfterDslRevert, 0xff6a00, `${mode}: Clean DSL Revert must restore orange 0xff6a00`);
    assert.equal(driftAndDslRes.hexAfterDslRedo, 0x22cc88, `${mode}: Redo after DSL Revert must restore green 0x22cc88`);
    assert.equal(driftAndDslRes.cardsAfterClear, 0, `${mode}: clearConversationOnly must remove all cards`);
    assert.equal(driftAndDslRes.pairsAfterClear, 0, `${mode}: clearConversationOnly must revoke all Blob URLs`);

    // 3. Live Voice local-only "✓ Kiểm tra" button & pill (with floating cube present, 0 mutations, 0 WS sends)
    const voiceRes = await browser.evalAsync(`(async () => {
      const sm = window.sceneManager;
      const cp = window.aiCopilot;
      const cube = sm.rootContainer.getObjectByName('FloatingCube_410C');
      cube.position.set(0, 2.8, 0); cube.updateWorldMatrix(true, true);
      const live = cp._getLiveVoiceCoordinator();
      let wsSends = 0;
      live._client = { isReady: true, sendClientContextText: () => { wsSends += 1; return true; }, close() {} };
      live._activeSessionId = 99;
      live._setPhase('listening');
      const undoBefore = sm.undoStack.length;
      document.getElementById('copilot-lv-verify')?.click();
      await new Promise((r) => setTimeout(r, 80));
      const pill = document.getElementById('copilot-lv-verify-pill');
      return {
        pillHidden: Boolean(pill?.hidden),
        pillStatus: pill?.dataset?.status || null,
        pillText: pill?.textContent || '',
        wsSends,
        undoDelta: sm.undoStack.length - undoBefore,
        cubeY: Number(cube.position.y.toFixed(2)),
      };
    })()`);
    assert.equal(voiceRes.pillHidden, false, `${mode}: Voice verify pill must be visible after clicking Check`);
    assert.equal(voiceRes.pillStatus, 'issues_found', `${mode}: Voice verify must detect floating cube`);
    assert.match(voiceRes.pillText, /1 nổi|1 floating/i);
    assert.equal(voiceRes.wsSends, 0, `${mode}: Manual Voice verify button must be strictly local-only (0 WS sends)`);
    assert.equal(voiceRes.undoDelta, 0, `${mode}: Voice verify must push 0 Undo entries`);
    assert.equal(voiceRes.cubeY, 2.8, `${mode}: Voice verify must never mutate scene`);
    const shot3 = await savePageScreenshot(browser, `track410c_${mode}_03_voice_verify_pill`);

    assert.deepEqual(await browser.evalAsync(`(() => {
      window.sceneManager.clearScene();
      return [window.aiCopilot.liveVoiceCoordinator.getSnapshot().verification,
        document.getElementById('copilot-lv-verify-pill').hidden];
    })()`), [null, true], 'Voice verification must not survive a scene replacement');
    console.log(`PASS  Track 4.10C Chromium (${mode}): diffPx=${scRes.diffPixels} | Structured+DSL Revert/Redo/Drift + Clear + Voice local check OK` + (shot1 ? ` | shots=${shot1.bytes}/${shot2.bytes}/${shot3.bytes}B` : ''));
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
console.log(`ok   Track 4.10C browser E2E (${[wantDev && 'dev', wantDist && 'dist'].filter(Boolean).join('+')})`);

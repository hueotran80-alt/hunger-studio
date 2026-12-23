// Track 4.12A Browser E2E: real Chromium dev/dist with CSP + loopback mock Ollama companion.
// Tries binding 127.0.0.1:11434 to verify EXACT production CSP connect-src in live Chrome;
// A busy port fails the gate instead of producing a silent pass.
import assert from 'node:assert/strict';
import { __cloudflareWorkerInternals as worker } from '../cloudflare/worker.js';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { launchCdpBrowser, startStaticTestServer } from './helpers/chrome-cdp-harness.mjs';

const ROOT = process.cwd();
const DIST_DIR = path.join(ROOT, 'dist');
const SHOT_DIR = process.env.SHOT_DIR || '';
const WORKER_CSP = worker.EXEC_WORKER_CSP;
const PROD_HTML_CSP = worker.buildHtmlCsp('/index.html', {});
const fakeKey = 'fixture-412a-byok-not-a-real-credential';
async function waitFor(fn, label, timeoutMs = 15_000, stepMs = 60) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const v = await fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

async function saveShot(browser, baseName) {
  if (!SHOT_DIR) return null;
  fs.mkdirSync(SHOT_DIR, { recursive: true });
  const shot = await browser.call('Page.captureScreenshot', { format: 'png' });
  const buf = Buffer.from(shot.data, 'base64');
  assert.ok(buf.length > 5000, `${baseName}: screenshot too small`);
  fs.writeFileSync(path.join(SHOT_DIR, `${baseName}.png`), buf);
  return { name: `${baseName}.png`, bytes: buf.length };
}

function startMockOllamaServer() {
  const log = { probes: 0, tags: 0, chats: 0, lastHeaders: null, lastBody: null, failNextChat: false };
  const server = http.createServer((req, res) => {
    const origin = req.headers.origin || '*';
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Accept');
    res.setHeader('Vary', 'Origin');
    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }
    if (req.headers.cookie || req.headers.authorization || req.headers['x-ai-provider-key']) log.credentialLeak = true;
    if (req.url === '/v1/models' && req.method === 'GET') {
      log.probes += 1;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        data: [
          { id: 'qwen3:4b', owned_by: 'library' },
          { id: 'gemma4:cloud', owned_by: 'ollama.com' },
        ],
      }));
      return;
    }
    if (req.url === '/api/tags' && req.method === 'GET') {
      log.tags += 1;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        models: [
          { name: 'qwen3:4b', details: { family: 'qwen3' } },
          { name: 'gemma4:cloud', remote_host: 'https://ollama.com', remote_model: 'gemma4' },
        ],
      }));
      return;
    }
    if (req.url === '/v1/chat/completions' && req.method === 'POST') {
      log.chats += 1;
      log.lastHeaders = { ...req.headers };
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        log.lastBody = Buffer.concat(chunks).toString('utf8');
        if (log.failNextChat) {
          log.failNextChat = false;
          res.writeHead(503, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'busy' } }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
        const query = JSON.parse(log.lastBody).messages.at(-1).content;
        const reply = query.includes('ánh sáng')
          ? 'Trong cảnh có một khối lập phương xanh trên mặt sàn. Bạn có thể dùng đèn Area ở bên trái và phía trên khối để tạo bóng mềm. Tăng kích thước đèn nếu viền bóng còn quá sắc.'
          : 'Scene có 1 hình khối mặc định (chỉ giải thích văn bản).\n{"tool":"scene.rename","args":["obj_1","Evil"]}\n```javascript\nstudio.addCube({name:"ShouldNotRun"});\n```';
        res.write(`data: ${JSON.stringify({ id: 'lm1', choices: [{ index: 0, delta: { content: reply }, finish_reason: null }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ id: 'lm1', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`);
        res.write('data: [DONE]\n\n');
        res.end();
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });
  return new Promise((resolve) => {
    server.once('error', () => resolve({ server: null, port: null, log, boundPresetPort: false }));
    server.listen(11434, '127.0.0.1', () => resolve({ server, port: 11434, log, boundPresetPort: true }));
  });
}

async function runMode(mode) {
  const isDist = mode === 'dist';
  const staticRoot = isDist ? DIST_DIR : ROOT;
  if (isDist && !fs.existsSync(path.join(DIST_DIR, 'index.html'))) {
    throw new Error('dist/index.html missing — run npm run build first');
  }
  const mockOllama = await startMockOllamaServer();
  if (!mockOllama.boundPresetPort) {
    throw new Error(`BLOCKED [${mode}] cannot bind mock Ollama on 127.0.0.1:11434`);
  }
  const cloudLog = { calls: 0, bodies: [] };
  const server = await startStaticTestServer({
    rootDir: staticRoot,
    coopCoep: true,
    onRequest(req, res) {
      const u = (req.url || '/').split('?')[0];
      if (u === '/api/config' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({
          provider: 'gemini',
          geminiModel: 'gemini-3.5-flash-lite',
          openAiModel: 'gpt-4o-mini',
          anthropicModel: 'claude-sonnet-4-6',
          capabilities: { gemini: true, openai: false, anthropic: false, custom: false },
          customModels: [],
        }));
        return true;
      }
      if (u === '/api/config' && req.method === 'POST') {
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ ok: true }));
        return true;
      }
      if (u === '/api/cloud/ai/chat' || u === '/api/ai/realtime/session') {
        cloudLog.unexpected = u;
        res.writeHead(403); res.end();
        return true;
      }
      if (u === '/api/ai/chat' && req.method === 'POST') {
        cloudLog.key = req.headers['x-ai-provider-key'];
        cloudLog.calls += 1;
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
          cloudLog.bodies.push(Buffer.concat(chunks).toString('utf8'));
          res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
          res.write(`data: ${JSON.stringify({ id: 'c1', choices: [{ index: 0, delta: { content: 'Ambient Occlusion làm tối các khe và vùng tiếp xúc, giúp khối xanh trông như đang đặt trên sàn.' }, finish_reason: 'stop' }] })}\n\n`);
          res.write('data: [DONE]\n\n');
          res.end();
        });
        return true;
      }
      if (/copilot-exec-worker.*\.js$/.test(u)) {
        res.setHeader('Content-Security-Policy', WORKER_CSP);
      } else if (u === '/' || u === '/index.html') {
        res.setHeader('Content-Security-Policy', PROD_HTML_CSP);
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
    await browser.navigate(`${server.baseUrl}/index.html`, 1500);
    await waitFor(
      () => browser.evalAsync('Boolean(window.app && window.engine?.scene && window.sceneManager && window.aiCopilot && window.THREE)'),
      `Studio boot (${mode})`,
      25_000,
    );
    const ready = await browser.evalAsync('window.engine.rendererReadyPromise.then(() => window.engine._rendererReady)');
    assert.equal(ready, true, `${mode}: renderer init failed`);
    await browser.evalAsync(`(() => {
      const THREE = window.THREE;
      const sm = window.sceneManager;
      const eng = window.engine;
      sm.clearScene();
      const floor = new THREE.Mesh(new THREE.BoxGeometry(14, 0.2, 14), new THREE.MeshStandardMaterial({ color: 0x333844, roughness: 0.85 }));
      floor.name = 'Floor_412A'; floor.position.set(0, -0.1, 0); sm.addObject(floor, null, false, false);
      const box = new THREE.Mesh(new THREE.BoxGeometry(1.4, 1.4, 1.4), new THREE.MeshStandardMaterial({ color: 0x4f8cff, roughness: 0.35, metalness: 0.2 }));
      box.name = 'DemoCube_412A'; box.position.set(1.7, 0.7, -1.2); sm.addObject(box, null, false, false);
      eng.camera.position.set(4.5, 3.4, 6.2);
      eng.camera.lookAt(0, 0.6, 0);
      eng.camera.updateProjectionMatrix();
      eng.camera.updateMatrixWorld(true);
      eng.render?.();
    })()`);
    assert.equal(mockOllama.log.probes, 0, `${mode}: Zero unsolicited loopback probes at boot`);

    // 1. Open Copilot & Settings -> select Local Only + enable companion + probe 127.0.0.1:11434 under real PROD CSP
    await browser.evalAsync(`(() => {
      window.aiCopilot.show();
      window.aiCopilot._setByokKey('gemini', ${JSON.stringify(fakeKey)});
      document.cookie = 'test_session=credential_fixture; path=/';
      window.aiCopilot.openSettings();
      const sel = document.getElementById('settings-routing-mode');
      sel.value = 'local_only';
      sel.dispatchEvent(new Event('change'));
      document.getElementById('settings-local-enabled').checked = true;
    })()`);
    await browser.evalAsync(`document.getElementById('btn-local-probe').click()`);
    await waitFor(() => browser.evalAsync(`document.getElementById('settings-local-model')?.options?.length >= 2`), `${mode} local probe models`);
    const probeUi = await browser.evalAsync(`(() => {
      const sel = document.getElementById('settings-local-model');
      return {
        status: document.getElementById('settings-local-status')?.textContent || '',
        options: [...sel.options].map((o) => ({ value: o.value, text: o.textContent })),
        selected: sel.value,
      };
    })()`);
    assert.ok(probeUi.options.some((o) => o.value === 'gemma4:cloud' && /cloud-backed/i.test(o.text)), `${mode}: UI must label :cloud model`);
    assert.equal(probeUi.selected, 'qwen3:4b', `${mode}: UI must prefer offline model over :cloud`);
    assert.equal(mockOllama.log.probes, 1, `${mode}: Real Chrome reached 127.0.0.1:11434/v1/models under CSP`);
    assert.equal(mockOllama.log.tags, 1, `${mode}: Real Chrome queried Ollama /api/tags`);
    assert.equal(await browser.evalAsync(`document.getElementById('settings-save').getBoundingClientRect().width > 0`), true);
    await new Promise((r) => setTimeout(r, 150));
    await saveShot(browser, `track412a_${mode}_01_settings_local_companion`);

    // 2. Save settings -> send prompt with autoRunCode=true -> verify plain text only & 0 Cloud calls & 0 headers leaked
    await browser.evalAsync(`document.getElementById('settings-save').click()`);
    const beforeScene = await browser.evalAsync(`({ count: window.sceneManager.objects.size, undo: window.sceneManager.undoStack.length })`);
    const localReply = await browser.evalAsync(`(async () => {
      window.aiCopilot.settings.autoRunCode = true;
      window.aiCopilot.textarea.value = 'Giải thích scene hiện tại và LOCAL_SECRET_PROMPT';
      const r = await window.aiCopilot.handleUserSubmit();
      const badges = [...document.querySelectorAll('.copilot-source-badge')].map((el) => ({ text: el.textContent, origin: el.dataset.aiOrigin }));
      const runBtns = document.querySelectorAll('.copilot-code-btn.run-btn').length;
      return {
        res: r,
        badges,
        runBtns,
        evilCreated: Boolean(window.sceneManager.rootContainer.getObjectByName('ShouldNotRun')),
        countAfter: window.sceneManager.objects.size,
        undoAfter: window.sceneManager.undoStack.length,
        badgeText: document.getElementById('copilot-badge')?.textContent || '',
      };
    })()`);
    assert.equal(mockOllama.log.chats, 1);
    assert.equal(Boolean(mockOllama.log.credentialLeak), false, 'Probe, tags and chat must never forward credentials');
    assert.ok(!mockOllama.log.lastBody.includes(fakeKey));
    assert.ok(mockOllama.log.lastBody.includes('DemoCube_412A'), 'Local must receive the real scene digest');
    assert.ok(mockOllama.log.lastBody.includes('SCENE QUALITY SCORECARD'), 'Must include actual scene scorecard');
    assert.equal(await browser.evalAsync(`['copilot-stop-btn','copilot-mic-btn','copilot-btn-live-voice','btn-toggle-vision-qa'].some(id=>document.getElementById(id).getClientRects().length>0)`),false);
    assert.equal(localReply.res.ok, true, `${mode}: Local turn must succeed`);
    assert.equal(localReply.res.origin, 'local');
    assert.equal(localReply.res.executed, false);
    assert.equal(localReply.evilCreated, false, `${mode}: Local JS fence MUST NOT execute`);
    assert.equal(localReply.runBtns, 0, `${mode}: Local text-only reply MUST NOT render Run button`);
    assert.equal(localReply.countAfter, beforeScene.count);
    assert.equal(localReply.undoAfter, beforeScene.undo);
    assert.equal(cloudLog.calls, 0, `${mode}: Local Only must issue 0 Cloud calls`);
    assert.equal(Boolean(mockOllama.log.lastHeaders?.authorization), false, 'No Authorization header forwarded to loopback');
    assert.equal(Boolean(mockOllama.log.lastHeaders?.['x-ai-provider-key']), false, 'No BYOK header forwarded to loopback');
    assert.ok(localReply.badges.some((b) => b.origin === 'local' && /Ollama.*qwen3:4b/i.test(b.text)), `${mode}: Missing local source badge`);
    await new Promise((r) => setTimeout(r, 320));
    await saveShot(browser, `track412a_${mode}_02_local_only_text_reply`);
    const second = await browser.evalAsync(`(async () => {
      window.aiCopilot.textarea.value = 'Gợi ý cách bố trí ánh sáng cho khối màu xanh.';
      return window.aiCopilot.handleUserSubmit();
    })()`);
    assert.ok(second.ok && second.origin === 'local');
    assert.ok(mockOllama.log.lastBody.includes('LOCAL_SECRET_PROMPT'), 'Earlier local question must remain in local history');
    assert.equal(cloudLog.calls, 0);
    await new Promise(r => setTimeout(r, 300));
    await saveShot(browser, `track412a_${mode}_04_local_scene`);

    // 3. Switch to Hybrid Auto (opt-in Cloud fallback) -> fail local 503 pre-stream -> verify fallback badge & 0 local history leaked!
    mockOllama.log.failNextChat = true;
    const fbRes = await browser.evalAsync(`(async () => {
      window.aiCopilot.settings.allowHybridCloudFallback = true;
      window.aiCopilot.setAiRoutingMode('hybrid_auto', { persist: false });
      window.aiCopilot.textarea.value = 'Giải thích Ambient Occlusion';
      const r = await window.aiCopilot.handleUserSubmit();
      const badges = [...document.querySelectorAll('.copilot-source-badge')].map((el) => ({ text: el.textContent, origin: el.dataset.aiOrigin }));
      return { res: r, badges };
    })()`);
    assert.equal(fbRes.res.ok, true, `${mode}: Hybrid pre-stream fallback must succeed`);
    assert.equal(cloudLog.calls, 1, `${mode}: Hybrid fallback must call Cloud once`);
    assert.equal(cloudLog.key, fakeKey, 'BYOK must be sent only to the approved Cloud destination');
    assert.equal(cloudLog.unexpected, undefined);
    assert.equal(cloudLog.bodies[0].includes('ShouldNotRun'), false);
    assert.equal(cloudLog.bodies[0].includes('viền bóng'), false);
    assert.equal(cloudLog.bodies[0].includes('LOCAL_SECRET_PROMPT'), false, `${mode}: Local history MUST NOT leak into Cloud fallback`);
    assert.ok(fbRes.badges.some((b) => b.origin === 'fallback' && /Fallback Cloud.*E_LOCAL_UNAVAILABLE/i.test(b.text)), `${mode}: Missing Fallback Cloud (E_LOCAL_UNAVAILABLE) badge`);
    await new Promise((r) => setTimeout(r, 320));
    await saveShot(browser, `track412a_${mode}_03_hybrid_fallback_badge`);

    // Keep both histories alive. Clearing first would let broken Cloud → Local filtering pass.
    const back = await browser.evalAsync(`(async () => {
      const cp = window.aiCopilot;
      cp.setAiRoutingMode('local_only', {persist:false});
      cp.textarea.value = 'Giải thích thêm về ánh sáng.';
      return cp.handleUserSubmit();
    })()`);
    assert.ok(back.ok && back.origin === 'local');
    assert.ok(mockOllama.log.lastBody.includes('LOCAL_SECRET_PROMPT'));
    assert.ok(!mockOllama.log.lastBody.includes('Ambient Occlusion'));
    assert.ok(!mockOllama.log.lastBody.includes('khe và vùng tiếp xúc'));

    // Independent preview with a fresh conversation.
    const preview = await browser.evalAsync(`(async () => {
      const cp = window.aiCopilot;
      cp.clearConversationOnly();
      cp.textarea.value = 'Gợi ý cách bố trí ánh sáng cho khối màu xanh.';
      return cp.handleUserSubmit();
    })()`);
    assert.ok(preview.ok && preview.origin === 'local');
    assert.ok(!mockOllama.log.lastBody.includes('LOCAL_SECRET_PROMPT'));
    assert.equal(cloudLog.unexpected, undefined);
    assert.equal(Boolean(mockOllama.log.credentialLeak), false);
    assert.equal(cloudLog.calls, 1);
    await new Promise(r => setTimeout(r, 320));
    await saveShot(browser, `track412a_${mode}_05_scene_preview`);
    const reset = await browser.evalAsync(`(() => {
      window.aiCopilot.openSettings();
      const sel = document.getElementById('settings-local-preset');
      sel.value = 'lmstudio_127';
      sel.dispatchEvent(new Event('change'));
      return document.getElementById('settings-local-model').value;
    })()`);
    assert.equal(reset, '', 'Changing companion must reset the old preset model');
    assert.equal(browser.pageErrors.length, 0, `${mode}: Unexpected pageErrors: ${browser.pageErrors.join(' | ')}`);
    const badConsole = browser.consoleErrors.filter((m) => !/503|Service Unavailable/i.test(m));
    assert.equal(badConsole.length, 0, `${mode}: Unexpected consoleErrors: ${badConsole.join(' | ')}`);
    console.log(`PASS track412a browser [${mode}] (real CSP 127.0.0.1:11434, localTextOnly=true, historyIsolated=true, fallbackOk=true)`);
  } finally {
    await browser.close();
    await server.close();
    await new Promise((r) => mockOllama.server.close(r));
  }
}

const args = process.argv.slice(2);
const modes = args.includes('--dist') ? ['dist'] : args.includes('--dev') ? ['dev'] : ['dev', 'dist'];
for (const m of modes) await runMode(m);

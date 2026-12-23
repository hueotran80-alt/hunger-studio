/**
 * Track 4.8B — Real Chromium E2E (dev root + production dist/) over real wss:// Gemini Live loopback.
 * Verifies Readonly -> Actions toggle, 22 BLOCKING declarations, visual ghost preview (0 scene mutation),
 * compound spoken revision, trusted CDP mouse click confirmation, destructive UI-only / spoken target-match,
 * confirmed Undo, cancellation, 0 window.confirm, 0 /api/ai/chat, and captures 8 runtime screenshots.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { WebSocketServer } from 'ws';
import { launchCdpBrowser, startStaticTestServer } from './helpers/chrome-cdp-harness.mjs';

const ROOT = process.cwd();
const WS_BASE = 'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContentConstrained';
const DIST_DIR = path.join(ROOT, 'dist');
const SHOT_DIR = process.env.SHOT_DIR || '';
const DEV_CSP =
  "default-src 'self'; script-src 'self' 'unsafe-inline' 'unsafe-eval' 'wasm-unsafe-eval' blob:; " +
  "style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; " +
  "media-src 'self' blob: data:; worker-src 'self' blob:; connect-src 'self' ws: wss: blob: data:; " +
  "object-src 'none'; base-uri 'self'; frame-ancestors 'self'";

function createSelfSignedCert() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-48b-tls-'));
  const keyPath = path.join(dir, 'key.pem');
  const certPath = path.join(dir, 'cert.pem');
  execFileSync('openssl', [
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
    '-keyout', keyPath, '-out', certPath, '-days', '1',
    '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1',
  ], { stdio: 'ignore' });
  return { key: fs.readFileSync(keyPath), cert: fs.readFileSync(certPath), cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

function startMockGeminiLiveWss(tls) {
  const server = https.createServer({ key: tls.key, cert: tls.cert });
  const wss = new WebSocketServer({ server });
  const connections = [];
  const toolResponses = [];
  const wire = [];
  wss.on('connection', (socket, req) => {
    const url = new URL(req.url || '/', 'https://127.0.0.1');
    const conn = {
      id: connections.length + 1, token: url.searchParams.get('access_token'),
      setup: null, socket, closed: false,
      sendJson(obj) { if (socket.readyState === 1) socket.send(JSON.stringify(obj)); },
    };
    connections.push(conn);
    socket.on('message', (raw) => {
      let msg; try { msg = JSON.parse(raw.toString('utf8')); } catch { return; }
      if (!msg.realtimeInput?.audio) wire.push(msg);
      if (msg.setup) { conn.setup = msg.setup; conn.sendJson({ setupComplete: {} }); }
      else if (msg.toolResponse?.functionResponses) { for (const fr of msg.toolResponse.functionResponses) toolResponses.push(fr); }
    });
    socket.on('close', () => { conn.closed = true; });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        wsBaseUrl: `wss://127.0.0.1:${port}/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContentConstrained`,
        connections, toolResponses, wire,
        close: async () => {
          for (const c of connections) { try { c.socket.close(); } catch {} }
          await new Promise((r) => wss.close(() => r()));
          await new Promise((r) => server.close(() => r()));
        },
      });
    });
  });
}

async function waitFor(fn, label, timeoutMs = 12000, stepMs = 45) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const v = await fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

async function cdpTrustedClick(browser, selector) {
  const rect = await browser.evalAsync(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el || el.hidden) return null;
    el.scrollIntoView({ block: 'center', inline: 'center' });
    const r = el.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2, w: r.width, h: r.height };
  })()`);
  assert.ok(rect && rect.w > 0 && rect.h > 0, `Clickable element ${selector} not visible`);
  await browser.call('Input.dispatchMouseEvent', { type: 'mouseMoved', x: rect.x, y: rect.y });
  await browser.call('Input.dispatchMouseEvent', { type: 'mousePressed', x: rect.x, y: rect.y, button: 'left', clickCount: 1 });
  await browser.call('Input.dispatchMouseEvent', { type: 'mouseReleased', x: rect.x, y: rect.y, button: 'left', clickCount: 1 });
}

const pendingShotChecks = [];

async function saveShot(browser, fileName) {
  if (SHOT_DIR) fs.mkdirSync(SHOT_DIR, { recursive: true });
  await browser.evalAsync('window.engine?.render?.(); new Promise((r) => requestAnimationFrame(r))');
  const shot = await browser.call('Page.captureScreenshot', { format: 'png' });
  const buf = Buffer.from(shot.data, 'base64');
  assert.ok(buf.length > 12_000, `Screenshot ${fileName} too small (${buf.length} bytes)`);
  const outPath = path.join(SHOT_DIR, fileName);
  if (SHOT_DIR) fs.writeFileSync(outPath, buf);
  const entry = { fileName, outPath, bytes: buf.length, b64: shot.data };
  pendingShotChecks.push(entry);
}

async function verifyCapturedShots(browser) {
  const results = {};
  for (const s of pendingShotChecks.splice(0)) {
    const lum = await browser.evalAsync(`(async () => {
      const img = new Image(); img.src = 'data:image/png;base64,${s.b64}'; await img.decode();
      const c = document.createElement('canvas'); c.width = 160; c.height = 90;
      const ctx = c.getContext('2d'); ctx.drawImage(img, 0, 0, 160, 90);
      const d = ctx.getImageData(0, 0, 160, 90).data;
      let sum = 0; let varSum = 0; const n = 160 * 90;
      for (let i = 0; i < d.length; i += 4) sum += (0.2126 * d[i] + 0.7152 * d[i + 1] + 0.0722 * d[i + 2]);
      const mean = sum / n;
      for (let i = 0; i < d.length; i += 4) { const y = 0.2126 * d[i] + 0.7152 * d[i + 1] + 0.0722 * d[i + 2]; varSum += (y - mean) ** 2; }
      // Inside the viewport, excluding Copilot, gizmo, toolbar and Outliner.
      let blue = 0, orange = 0;
      for (let y = 23; y < 54; y++) for (let x = 66; x < 101; x++) {
        const i = (y * 160 + x) * 4;
        if (d[i+2] > d[i] + 48 && d[i+2] > d[i+1] + 25) blue++;
        if (d[i] > d[i+2] + 48 && d[i] > d[i+1] + 25) orange++;
      }
      return { mean, std: Math.sqrt(varSum / n), blue, orange };
    })()`);
    assert.ok(lum.mean > 8 && lum.std > 8, `Screenshot ${s.fileName} looks blank (mean=${lum.mean.toFixed(1)}, std=${lum.std.toFixed(1)})`);
    if (s.fileName.includes('_03_')) assert.ok(lum.orange > 150 && lum.blue < 60, JSON.stringify(lum));
    if (s.fileName.includes('_04_')) assert.ok(lum.blue > 150 && lum.orange < 60, JSON.stringify(lum));
    if (s.fileName.includes('_08_')) assert.ok(lum.blue < 60 && lum.orange < 60, JSON.stringify(lum));
    results[s.fileName] = { orange: lum.orange, blue: lum.blue, bytes: s.bytes, mean: Number(lum.mean.toFixed(1)), std: Number(lum.std.toFixed(1)) };
  }
  return results;
}

async function runBrowserMode(mode, rootDir, tls) {
  const mockWs = await startMockGeminiLiveWss(tls);
  let chatRequests = 0;
  const fakeByok = 'AIzaSyFakeBrowserE2E_Key_48B_Test';
  const ephemTok = 'auth_tokens/ephem_e2e_48b_001';

  const srv = await startStaticTestServer({
    rootDir,
    coopCoep: true,
    onRequest(req, res) {
      const clean = (req.url || '/').split('?')[0];
      if (clean === '/api/config') {
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({
          success: true,
          providers: {
            gemini: {
              configured: false,
              models: [{ id: 'gemini-2.5-flash', label: 'Gemini 2.5 Flash', vision: true }],
              realtime: {
                supported: true, defaultModel: 'gemini-4-live',
                models: [{ id: 'gemini-4-live', label: 'Gemini 4 Live' }],
                voices: ['Kore'], defaultVoice: 'Kore',
              },
            },
          },
        }));
        return true;
      }
      if (clean === '/api/ai/chat') {
        chatRequests += 1;
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: false, error: 'Must NOT call /api/ai/chat during Live Voice 4.8B' }));
        return true;
      }
      if (clean === '/api/ai/realtime/session') {
        let raw = '';
        req.on('data', (c) => { raw += c; });
        req.on('end', () => {
          const key = String(req.headers['x-ai-provider-key'] || '');
          const body = JSON.parse(raw || '{}');
          if (key !== fakeByok || raw.includes(fakeByok) || body.authMode !== 'byok') {
            res.writeHead(400, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
            res.end(JSON.stringify({ success: false, error: { code: 'E_BYOK_REQUIRED' } }));
            return;
          }
          res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
          res.end(JSON.stringify({
            success: true, provider: 'gemini', model: body.model || 'gemini-4-live',
            ephemeralToken: ephemTok, wsBaseUrl: WS_BASE,
            audioInputRateHz: 16000, audioOutputRateHz: 24000, voice: 'Kore', lang: body.lang || 'vi-VN', billedCredits: 0,
          }));
        });
        return true;
      }
      if (clean === '/' || clean === '/index.html') {
        const html = fs.readFileSync(path.join(rootDir, 'index.html'));
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store',
          'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Embedder-Policy': 'require-corp',
          'Content-Security-Policy': DEV_CSP,
        });
        res.end(html);
        return true;
      }
      return false;
    },
  });

  const browser = await launchCdpBrowser({
    webgpu: false,
    extraArgs: [
      '--window-size=1280,800', '--ignore-certificate-errors',
      '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream',
      '--autoplay-policy=no-user-gesture-required',
      '--use-gl=angle', '--use-angle=swiftshader-webgl', '--enable-unsafe-swiftshader',
    ],
  });

  try {
    await browser.call('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
    await browser.call('Page.addScriptToEvaluateOnNewDocument', { source: `(() => {
      const origGum = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
      window.__tracks48b = [];
      window.__winConfirmCalls = 0;
      window.confirm = () => { window.__winConfirmCalls++; return false; };
      navigator.mediaDevices.getUserMedia = async (c) => {
        const s = await origGum(c); window.__tracks48b.push(...s.getTracks()); return s;
      };
      const NativeWS = window.WebSocket;
      window.WebSocket = class extends NativeWS {
        constructor(url, ...rest) {
          if (String(url).startsWith(${JSON.stringify(WS_BASE)} + '?')) url = ${JSON.stringify(mockWs.wsBaseUrl)} + new URL(url).search;
          super(url, ...rest);
        }
      };
    })()` });

    await browser.navigate(`${srv.baseUrl}/index.html`, 1500);
    await browser.evalAsync(`(async () => {
      const deadline = Date.now() + 30000;
      while (!(window.aiCopilot && window.sceneManager && window.commandRegistry?.getTool?.('object.create'))) {
        if (Date.now() > deadline) throw new Error('Timed out waiting for Studio boot');
        await new Promise((r) => setTimeout(r, 120));
      }
      if (window.engine?.camera) { window.engine.camera.position.set(5.2, 4.0, 6.2); window.engine.camera.lookAt(0, 1.0, 0); }
      window.engine?.render?.();
      window.aiCopilot.show();
      window.aiCopilot.settings.provider = 'gemini';
      window.aiCopilot.settings.autoRunCode = true;
      window.aiCopilot._setByokKey('gemini', ${JSON.stringify(fakeByok)});
      return true;
    })()`, 60000);


    // 1. Start Live Voice -> MUST default to Readonly (6 declarations)
    await cdpTrustedClick(browser, '#copilot-btn-live-voice');
    const conn1 = await waitFor(() => mockWs.connections[0]?.setup && mockWs.connections[0], `${mode} conn1 setup`);
    assert.equal(conn1.setup.tools[0].functionDeclarations.length, 6, `${mode}: Live Voice must start in readonly (6 decls)`);
    await waitFor(() => browser.evalAsync(`window.aiCopilot.liveVoiceCoordinator.phase === 'listening'`), `${mode} readonly listening`);
    await saveShot(browser, 'track48b_01_readonly.png');

    // 2. User explicitly clicks Mode Badge -> switches to Actions mode (<= 22 BLOCKING declarations)
    await cdpTrustedClick(browser, '#copilot-lv-mode-badge');
    const conn2 = await waitFor(() => mockWs.connections[1]?.setup && mockWs.connections[1], `${mode} conn2 actions setup`);
    const decls2 = conn2.setup.tools[0].functionDeclarations;
    assert.ok(decls2.length === 22, `${mode}: expected 22 actions decls, got ${decls2.length}`);
    assert.ok(decls2.every((d) => d.behavior === 'BLOCKING'), `${mode}: actions decls must set behavior=BLOCKING`);
    await waitFor(() => browser.evalAsync(`window.aiCopilot.liveVoiceCoordinator.actionMode === 'actions' && window.aiCopilot.liveVoiceCoordinator.phase === 'listening'`), `${mode} actions listening`);
    await saveShot(browser, 'track48b_02_actions.png');

    // 3. Stage 2-step plan (2m box on floor + orange material) -> ghost preview visible, 0 real scene mutation!
    const beforeObjs = await browser.evalAsync(`({ count: window.sceneManager.objects.size, undo: window.sceneManager.undoStack.length })`);
    conn2.sendJson({ toolCall: { functionCalls: [
      { id: 'b1', name: 'object_create', args: { type: 'cube', name: 'VoiceHeroBox', dimensions: { size: 2 }, position: [2.2, 1, 0] } },
      { id: 'b2', name: 'material_set', args: { agentId: '$step_1.agentId', baseColor: '#e67e22', roughness: 0.35 } },
    ] } });
    await waitFor(() => mockWs.toolResponses.length >= 2, `${mode} staged responses`);
    conn2.sendJson({ serverContent: { turnComplete: true } });
    await waitFor(() => browser.evalAsync(`window.aiCopilot.liveVoiceCoordinator.phase === 'confirming' && !document.getElementById('copilot-lv-plan')?.hidden`), `${mode} confirming card`);
    const preConfirmState = await browser.evalAsync(`({
      count: window.sceneManager.objects.size,
      undo: window.sceneManager.undoStack.length,
      phase: window.aiCopilot.liveVoiceCoordinator.phase,
      planState: window.aiCopilot.liveVoiceCoordinator.planManager.state,
      lastAssist: window.aiCopilot.liveVoiceCoordinator.getSnapshot().lastAssistantTranscript,
      err: window.aiCopilot.liveVoiceCoordinator.getSnapshot().error,
      previewVis: window.aiCopilot.liveVoiceCoordinator.previewManager.isVisible,
      previewSummary: window.aiCopilot.liveVoiceCoordinator.previewManager.summary,
      hasScene: Boolean(window.aiCopilot.liveVoiceCoordinator._getSceneManager()?.scene),
      hasEngineScene: Boolean(window.aiCopilot.liveVoiceCoordinator._getEngine()?.scene),
      swatch: document.getElementById('copilot-lv-plan-swatch')?.style?.backgroundColor || '',
    })`);
    assert.equal(preConfirmState.count, beforeObjs.count, `${mode}: preview must NOT mutate SceneManager.objects`);
    assert.equal(preConfirmState.undo, beforeObjs.undo, `${mode}: preview must NOT mutate undoStack`);
    assert.equal(preConfirmState.previewVis, true, `${mode}: ghost preview must be visible (state=${JSON.stringify(preConfirmState)}, resps=${JSON.stringify(mockWs.toolResponses)})`);
    await saveShot(browser, 'track48b_03_preview.png');

    // 4. Spoken revision ("đồng ý, nhưng đổi sang màu xanh") -> bumps rev 2, never commits orange!
    await browser.evalAsync(`document.querySelector('#copilot-lv-plan-confirm').click()`);
    const oldCode = await browser.evalAsync(`window.aiCopilot.liveVoiceCoordinator.getSnapshot().plan?.challenge`);
    assert.match(oldCode, /^\d{4}$/, 'Synthetic click must not approve ordinary writes');
    conn2.sendJson({ serverContent: { inputTranscription: { text: 'đồng ý, nhưng đổi sang màu xanh', finished: true } } });
    await waitFor(() => browser.evalAsync(`window.aiCopilot.liveVoiceCoordinator.planManager.activePlan?.revision === 2`), `${mode} revision 2`);
    conn2.sendJson({ toolCall: { functionCalls: [
      { id: 'b3', name: 'object_create', args: { type: 'cube', name: 'VoiceHeroBox', dimensions: { size: 2 }, position: [2.2, 1, 0] } },
      { id: 'b4', name: 'material_set', args: { agentId: '$step_1.agentId', baseColor: '#3b82f6', roughness: 0.35 } },
    ] } });
    await waitFor(() => mockWs.toolResponses.length >= 4, `${mode} revised staged response`);
    conn2.sendJson({ serverContent: { turnComplete: true } });
    await waitFor(() => browser.evalAsync(`window.aiCopilot.liveVoiceCoordinator.phase === 'confirming' && window.aiCopilot.liveVoiceCoordinator.previewManager.summary?.swatchColor === '#3b82f6'`), `${mode} blue preview`);
    await saveShot(browser, 'track48b_04_revised_preview.png');

    conn2.sendJson({ serverContent: { inputTranscription: { text: 'Xác nhận ' + oldCode, finished: true } } });
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(await browser.evalAsync(`window.aiCopilot.liveVoiceCoordinator.phase`), 'confirming', 'Expired phrase must not commit');
    // 5. Real trusted CDP click on Confirm -> commits blue 2m box, clears preview, shows Undo chip!
    await cdpTrustedClick(browser, '#copilot-lv-plan-confirm');
    const committed = await waitFor(() => browser.evalAsync(`(() => {
      const m = window.sceneManager.scene.getObjectByName('VoiceHeroBox');
      if (!m) return null;
      return { roughness: m.material.roughness, hex: m.material?.color?.getHexString?.(), y: Number(m.position.y.toFixed(2)), agentId: m.userData?.agentId, undoHidden: document.getElementById('copilot-lv-undo')?.hidden, previewVis: window.aiCopilot.liveVoiceCoordinator.previewManager.isVisible };
    })()`), `${mode} committed blue box`);
    assert.equal(committed.roughness, 0.35, 'Revision lost material properties');
    assert.equal(committed.hex, '3b82f6', `${mode}: committed mesh must be revised blue`);
    assert.equal(committed.y, 1, `${mode}: box must sit at y=1`);
    assert.equal(committed.previewVis, false, `${mode}: preview must clear after commit`);
    assert.equal(committed.undoHidden, false, `${mode}: Undo chip must appear after real commit`);
    // Track 4.10C: the existing execution summary carries one check. A manual
    // check must not start another model turn, transmit an image or push Undo.
    const executionReports = () => mockWs.wire.filter(m => JSON.stringify(m.clientContent || {}).includes('Executed voice plan'));
    await waitFor(() => executionReports().length, 'voice execution summary');
    assert.equal(JSON.stringify(executionReports()).match(/Read-only check/g)?.length, 1);
    const beforeCheck = mockWs.wire.length;
    const undoDepth = await browser.evalAsync('window.sceneManager.undoStack.length');
    await cdpTrustedClick(browser, '#copilot-lv-verify');
    await browser.evalAsync('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))');
    assert.equal(await browser.evalAsync("document.querySelector('#copilot-lv-verify-pill').hidden"), false);
    assert.equal(await browser.evalAsync('window.sceneManager.undoStack.length'), undoDepth);
    assert.ok(!mockWs.wire.slice(beforeCheck).some(m => m.clientContent || m.realtimeInput?.video), 'Local check sent context or video');
    await saveShot(browser, 'track48b_06_completed.png');

    // 6. Stage scene_clear (UI-only destructive!) -> verify untrusted .click() AND voice BOTH rejected!
    conn2.sendJson({ toolCall: { functionCalls: [{ id: 'b_clr', name: 'scene_clear', args: {} }] } });
    await waitFor(() => mockWs.toolResponses.length >= 5, `${mode} staged clear`);
    conn2.sendJson({ serverContent: { turnComplete: true } });
    await waitFor(() => browser.evalAsync(`window.aiCopilot.liveVoiceCoordinator.phase === 'confirming'`), 'plan before clear');
    await cdpTrustedClick(browser, '#copilot-lv-plan-confirm');
    await waitFor(() => browser.evalAsync(`window.aiCopilot.liveVoiceCoordinator.phase === 'confirming_destructive'`), `${mode} destructive card`);
    await saveShot(browser, 'track48b_05_destructive_confirm.png');
    await browser.evalAsync(`document.getElementById('copilot-lv-plan-confirm')?.click()`); // untrusted synthetic click (isTrusted=false)!
    await new Promise((r) => setTimeout(r, 120));
    const clearCode = await browser.evalAsync(`window.aiCopilot.liveVoiceCoordinator.getSnapshot().plan?.challenge`);
    conn2.sendJson({ serverContent: { inputTranscription: { text: 'Xác nhận xóa toàn cảnh ' + clearCode, finished: true } } });
    await new Promise((r) => setTimeout(r, 120));
    const clearAudit = await browser.evalAsync(`window.aiCopilot.liveVoiceCoordinator.getSnapshot()`);
    assert.equal(clearAudit.lastUserTranscript.includes(clearCode), true, 'Clear voice negative control never received');
    assert.equal(clearAudit.phase, 'confirming_destructive', JSON.stringify(clearAudit.error));
    const stillAliveAfterFakeClick = await browser.evalAsync(`Boolean(window.sceneManager.scene.getObjectByName('VoiceHeroBox'))`);
    assert.equal(stillAliveAfterFakeClick, true, `${mode}: untrusted synthetic .click() MUST NOT execute scene.clear`);
    await cdpTrustedClick(browser, '#copilot-lv-plan-cancel');
    await waitFor(() => browser.evalAsync(`!window.aiCopilot.liveVoiceCoordinator.planManager.activePlan`), `${mode} cancel clear`);

    // A valid challenge alone cannot authorize a different target or a negated instruction.
    assert.ok(committed.agentId, 'Committed mesh needs a stable id');
    conn2.sendJson({ toolCall: { functionCalls: [{ id: 'b_del', name: 'scene_delete', args: { agentId: committed.agentId } }] } });
    await waitFor(() => mockWs.toolResponses.find(r => r.id === 'b_del'), 'stage named deletion');
    conn2.sendJson({ serverContent: { turnComplete: true } });
    const readPhase = () => browser.evalAsync(`window.aiCopilot.liveVoiceCoordinator.phase`);
    await waitFor(async () => (await readPhase()) === 'confirming', 'standalone deletion plan');
    await cdpTrustedClick(browser, '#copilot-lv-plan-confirm');
    await waitFor(async () => (await readPhase()) === 'confirming_destructive', 'second approval for deletion');
    const deleteCode = await browser.evalAsync(`window.aiCopilot.liveVoiceCoordinator.getSnapshot().plan.challenge`);
    for (const phrase of ['xóa VoiceHeroBox2 ', 'đừng xóa VoiceHeroBox ']) {
      const text = phrase + deleteCode;
      conn2.sendJson({ serverContent: { inputTranscription: { text, finished: true } } });
      await waitFor(() => browser.evalAsync(`window.aiCopilot.liveVoiceCoordinator.getSnapshot().lastUserTranscript === ${JSON.stringify(text)}`), 'spoken rejection');
      assert.equal(await browser.evalAsync(`Boolean(window.sceneManager.scene.getObjectByName('VoiceHeroBox'))`), true, phrase);
    }
    assert.equal(await browser.evalAsync(`window.aiCopilot.liveVoiceCoordinator.getSnapshot().plan`), null);
    // 7. Click [↩ Hoàn tác] -> stages Undo confirmation card (scene NOT undone yet!) -> spoken code confirms Undo!
    await cdpTrustedClick(browser, '#copilot-lv-undo');
    await waitFor(() => browser.evalAsync(`window.aiCopilot.liveVoiceCoordinator.phase === 'confirming' && !document.getElementById('copilot-lv-plan')?.hidden`), `${mode} undo confirm card`);
    assert.equal(await browser.evalAsync(`Boolean(window.sceneManager.scene.getObjectByName('VoiceHeroBox'))`), true, `${mode}: Undo must wait for confirmation`);
    await saveShot(browser, 'track48b_07_undo_confirm.png');
    const undoCode = await browser.evalAsync(`window.aiCopilot.liveVoiceCoordinator.getSnapshot().plan.challenge`);
    conn2.sendJson({ serverContent: { inputTranscription: { text: 'Confirm ' + undoCode, finished: true } } });
    await waitFor(() => browser.evalAsync(`!window.sceneManager.scene.getObjectByName('VoiceHeroBox')`), `${mode} undo executed`);

    // Positive control in the isolated browser scene. Two trusted clicks must actually clear.
    conn2.sendJson({ toolCall: { functionCalls: [{ id: 'clear_ok', name: 'scene_clear', args: {} }] } });
    await waitFor(() => mockWs.toolResponses.find(r => r.id === 'clear_ok'), 'stage clear positive');
    conn2.sendJson({ serverContent: { turnComplete: true } });
    await waitFor(async () => (await readPhase()) === 'confirming', 'approve plan before clear');
    await cdpTrustedClick(browser, '#copilot-lv-plan-confirm');
    await waitFor(async () => (await readPhase()) === 'confirming_destructive', 'clear needs separate click');
    const hasCube = () => browser.evalAsync(`Boolean(window.sceneManager.scene.getObjectByName('Cube'))`);
    assert.equal(await hasCube(), true, 'First click alone cleared scene');
    await cdpTrustedClick(browser, '#copilot-lv-plan-confirm');
    await waitFor(async () => !(await hasCube()), 'trusted clear actually removes Cube');
    await cdpTrustedClick(browser, '#copilot-lv-undo');
    await waitFor(async () => (await readPhase()) === 'confirming', 'ask to undo clear');
    await cdpTrustedClick(browser, '#copilot-lv-plan-confirm');
    await waitFor(hasCube, 'undo clear restores Cube');

    // 8. Revoke BYOK -> clean error recovery state + screenshot 8 + zero leaked tracks/confirm/chat/pageErrors
    await browser.evalAsync(`window.aiCopilot._setByokKey('gemini', '')`);
    await waitFor(() => browser.evalAsync(`window.aiCopilot.liveVoiceCoordinator.phase === 'error' && !document.getElementById('copilot-lv-error')?.hidden`), `${mode} error state`);
    await saveShot(browser, 'track48b_08_cancelled_error.png');

    const finalAudit = await browser.evalAsync(`({
      winConfirmCalls: window.__winConfirmCalls,
      tracks: window.__tracks48b.map((t) => t.readyState),
      previewVis: window.aiCopilot.liveVoiceCoordinator.previewManager.isVisible,
      code: window.aiCopilot.liveVoiceCoordinator.getSnapshot().error?.code,
      localLeaked: [...Object.values(localStorage), ...Object.values(sessionStorage), document.body.innerText]
        .some(v => v.includes(${JSON.stringify(fakeByok)}) || v.includes(${JSON.stringify(ephemTok)})),
    })`);
    assert.equal(finalAudit.winConfirmCalls, 0, `${mode}: window.confirm must NEVER be called`);
    assert.equal(chatRequests, 0, `${mode}: /api/ai/chat must NEVER be called`);
    assert.equal(finalAudit.previewVis, false);
    assert.equal(finalAudit.code, 'E_BYOK_REVOKED', 'Different error masked credential revocation');
    assert.equal(finalAudit.localLeaked, false);
    assert.ok(finalAudit.tracks.length >= 2, 'Expected captured tracks for both sessions');
    assert.ok(mockWs.connections.every(c => c.token === ephemTok), 'Socket must authenticate with ephemeral token');
    const wire = JSON.stringify(mockWs.wire);
    assert.ok(!wire.includes(fakeByok) && !wire.includes(ephemTok), 'Secret leaked into WSS content');
    assert.ok(finalAudit.tracks.every((s) => s === 'ended'), `${mode}: leaked mic tracks: ${JSON.stringify(finalAudit.tracks)}`);
    assert.equal(browser.pageErrors.length, 0, `${mode} pageErrors: ${browser.pageErrors.join('; ')}`);
    const cspErrors = browser.consoleErrors.filter((m) => /Content Security Policy|Refused to|AudioWorklet/i.test(m));
    assert.equal(cspErrors.length, 0, `${mode} CSP/worklet errors: ${cspErrors.join('; ')}`);

    const verifiedShots = await verifyCapturedShots(browser);
    assert.equal(Object.keys(verifiedShots).length, 8);
    console.log(`PASS  Track 4.8B Chromium E2E (${mode})`, JSON.stringify({
      declsReadonly: 6,
      declsActions: decls2.length,
      toolResponses: mockWs.toolResponses.length,
      shots: verifiedShots,
    }));
  } finally {
    await browser.close();
    await srv.close();
    await mockWs.close();
  }
}

const tls = createSelfSignedCert();
try {
  if (!process.argv.includes('--dist')) await runBrowserMode('dev', ROOT, tls);
  if (!process.argv.includes('--dev')) {
    assert.ok(fs.existsSync(path.join(DIST_DIR, 'index.html')), 'Build dist before testing');
    await runBrowserMode('dist', DIST_DIR, tls);
  }
} finally {
  tls.cleanup();
}

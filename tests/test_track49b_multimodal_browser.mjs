import { checkReopen, checkShareLifecycle } from './track4/probes_track49b_browser.mjs';
/**
 * Track 4.9B — Real Chromium E2E (dev root + production dist/) over real wss:// Gemini Live loopback.
 * Verifies:
 *  - Exact 350,000B PNG boundary passes real Chromium Image.decode(), 8B truncated PNG fails decode.
 *  - Native <dialog>.showModal() Annotation Overlay: pointer-drawn red arrow + green ellipse + numbered
 *    callout #1 ("bo góc 2cm"), Ctrl+Z/Ctrl+Y isolated from SceneManager.undoStack, Ctrl+K blocked from
 *    opening Command Palette, non-destructive re-open, pixel-verified annotated composite & /api/ai/chat send.
 *  - One-shot Live Voice Share over real wss:// loopback + fake mic AudioWorklet:
 *    0 auto-frames on start, capture + annotate + Send Once -> WSS receives EXACTLY 1 realtimeInput.video
 *    frame (<= 350,000B, decodable with orange box + red arrow pixels) AND PCM16 continues streaming AFTER
 *    image share (no false E_BACKPRESSURE), Cancel sends 0 frames, pending 4.8B plan disables Share button.
 *  - Captures 4 real preview artifacts when SHOT_DIR is set (including WSS-decoded wire JPEG).
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { WebSocketServer } from 'ws';
import { launchCdpBrowser, startStaticTestServer } from './helpers/chrome-cdp-harness.mjs';
import { makeExactSizeValidPngDataUrl } from './track4/helpers_track49b.mjs';

const ROOT = process.cwd();
const DIST_DIR = path.join(ROOT, 'dist');
const SHOT_DIR = process.env.SHOT_DIR || '';
const WS_BASE = 'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContentConstrained';
const DEV_CSP =
  "default-src 'self'; script-src 'self' 'unsafe-inline' 'unsafe-eval' 'wasm-unsafe-eval' blob:; " +
  "style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; " +
  "media-src 'self' blob: data:; worker-src 'self' blob:; connect-src 'self' ws: wss: blob: data:; " +
  "object-src 'none'; base-uri 'self'; frame-ancestors 'self'";

function createSelfSignedCert() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-49b-tls-'));
  const keyPath = path.join(dir, 'key.pem'), certPath = path.join(dir, 'cert.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', keyPath, '-out', certPath, '-days', '1', '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1'], { stdio: 'ignore' });
  return { key: fs.readFileSync(keyPath), cert: fs.readFileSync(certPath), cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

function startMockLiveWss(tls) {
  const server = https.createServer({ key: tls.key, cert: tls.cert });
  const wss = new WebSocketServer({ server });
  const connections = [], audioFrames = [], videoFrames = [], clientContents = [];
  wss.on('connection', (socket) => {
    const conn = { id: connections.length + 1, socket, sendJson: (o) => { if (socket.readyState === 1) socket.send(JSON.stringify(o)); } };
    connections.push(conn);
    socket.on('message', (raw) => {
      let msg; try { msg = JSON.parse(raw.toString('utf8')); } catch { return; }
      if (msg.setup) conn.sendJson({ setupComplete: {} });
      else if (msg.realtimeInput?.audio?.data) audioFrames.push({ ts: Date.now(), bytes: Buffer.from(msg.realtimeInput.audio.data, 'base64').length });
      else if (msg.realtimeInput?.video?.data) {
        const buf = Buffer.from(msg.realtimeInput.video.data, 'base64');
        videoFrames.push({ ts: Date.now(), mimeType: msg.realtimeInput.video.mimeType, data: msg.realtimeInput.video.data, bytes: buf.length, buf, audioCountAtSend: audioFrames.length });
      } else if (msg.clientContent) clientContents.push(msg.clientContent);
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({
    port: server.address().port,
    wsBaseUrl: `wss://127.0.0.1:${server.address().port}/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContentConstrained`,
    connections, audioFrames, videoFrames, clientContents,
    close: () => new Promise((done) => { wss.close(); server.close(() => done()); }),
  })));
}

async function waitFor(fn, label, timeoutMs = 15_000, stepMs = 60) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) { const v = await fn(); if (v) return v; await new Promise((r) => setTimeout(r, stepMs)); }
  throw new Error(`Timed out waiting for ${label}`);
}

const extForMime = (m) => (m === 'image/jpeg' ? '.jpg' : (m === 'image/webp' ? '.webp' : '.png'));
function saveDataUrl(dataUrl, dir, baseName) {
  if (!dir || !dataUrl) return null;
  const m = /^data:(image\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/=]+)$/i.exec(dataUrl);
  if (!m) return null;
  const fileName = `${baseName}${extForMime(m[1].toLowerCase())}`;
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, fileName), Buffer.from(m[2], 'base64'));
  return fileName;
}

async function runMode(mode) {
  const isDist = mode === 'dist';
  const rootDir = isDist ? DIST_DIR : ROOT;
  if (isDist) assert.ok(fs.existsSync(path.join(DIST_DIR, 'index.html')), 'dist/ missing — run npm run build first');

  const tls = createSelfSignedCert();
  const wss = await startMockLiveWss(tls);
  const chatRequests = [];
  const server = await startStaticTestServer({
    rootDir,
    coopCoep: true,
    onRequest(req, res) {
      const clean = (req.url || '/').split('?')[0];
      if (clean === '/api/config' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({
          provider: 'gemini',
          defaultProvider: 'gemini',
          geminiModel: 'gemini-3.5-flash-lite',
          capabilities: { gemini: true, openai: false, anthropic: false, custom: false },
          customModels: [],
          providers: {
            gemini: {
              available: true, byokAllowed: true, serverKeysAvailable: true, defaultModel: 'gemini-3.5-flash-lite',
              models: [{ id: 'gemini-3.5-flash-lite', vision: true, streaming: true, maxOutputTokens: 65536 }],
              realtime: {
                supported: true, apiVersion: 'v1beta', defaultModel: 'gemini-4-live',
                models: [{ id: 'gemini-4-live', audioInputRateHz: 16000, audioOutputRateHz: 24000, supportsVideoInput: true }],
                voices: ['Kore'], defaultVoice: 'Kore',
              },
            },
          },
        }));
        return true;
      }
      if (clean === '/api/ai/realtime/session' && req.method === 'POST') {
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({
          success: true, provider: 'gemini', model: 'gemini-4-live', apiVersion: 'v1beta', authMode: 'byok',
          ephemeralToken: 'auth_tokens/e2e_49b_tok', wsBaseUrl: WS_BASE,
          audioInputRateHz: 16000, audioOutputRateHz: 24000, voice: 'Kore', lang: 'vi-VN', uses: 1, billedCredits: 0,
        }));
        return true;
      }
      if (clean === '/api/ai/chat' && req.method === 'POST') {
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
          chatRequests.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
          res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
          res.end('data: {"choices":[{"delta":{"content":"Da xem anh chu thich."},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
        });
        return true;
      }
      if (!isDist && (clean === '/' || clean === '/index.html')) {
        res.setHeader('Content-Security-Policy', DEV_CSP);
      }
      return false;
    },
  });

  const browser = await launchCdpBrowser({
    webgpu: false,
    extraArgs: [
      '--window-size=1280,820',
      '--ignore-certificate-errors',
      '--use-fake-device-for-media-stream',
      '--use-fake-ui-for-media-stream',
      '--autoplay-policy=no-user-gesture-required',
      '--use-gl=angle',
      '--use-angle=swiftshader-webgl',
      '--enable-unsafe-swiftshader',
    ],
  });

  const shots = [];
  const shotPrefix = isDist ? 'track49b_dist' : 'track49b';
  try {
    const send = (m, p = {}) => browser.call(m, p);
    await send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 820, deviceScaleFactor: 1, mobile: false });
    await send('Page.enable');
    // Redirect only Google Gemini Live WSS URL to local loopback WSS (production URL builder still validated!)
    await send('Page.addScriptToEvaluateOnNewDocument', {
      source: `(() => {
        const NativeSocket = window.WebSocket;
        const LOOP_BASE = ${JSON.stringify(wss.wsBaseUrl)};
        const PROD_BASE = ${JSON.stringify(WS_BASE)};
        window.WebSocket = class extends NativeSocket {
          constructor(url, ...rest) {
            const s = String(url || '');
            const next = s.startsWith(PROD_BASE + '?') ? LOOP_BASE + new URL(s).search : s;
            super(next, ...rest);
          }
        };
      })();`,
    });
    await send('Page.navigate', { url: `${server.baseUrl}/index.html` });
    await waitFor(
      () => browser.evalAsync(`Boolean(window.aiCopilot && window.engine?.scene && window.sceneManager && window.THREE)`),
      `${mode} studio boot`,
      20_000,
    );
    const ready = await browser.evalAsync('window.engine.rendererReadyPromise.then(() => window.engine._rendererReady)');
    assert.equal(ready, true, `${mode}: renderer initialization failed`);

    // 1. Exact 350,000B PNG passes Chromium Image.decode(); 8B truncated PNG fails!
    const exact350k = makeExactSizeValidPngDataUrl(350_000);
    const trunc8 = `data:image/png;base64,${Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]).toString('base64')}`;
    const decCheck = await browser.evalAsync(`(async () => {
      const decode = async (u) => {
        const img = new Image(); img.src = u;
        try { await img.decode(); return { ok: true, w: img.naturalWidth, h: img.naturalHeight }; }
        catch (e) { return { ok: false, name: e?.name || 'Error' }; }
      };
      return { exact350k: await decode(${JSON.stringify(exact350k)}), trunc8: await decode(${JSON.stringify(trunc8)}) };
    })()`);
    assert.equal(decCheck.exact350k.ok, true, '350,000B PNG must pass real Chromium Image.decode()');
    assert.equal(decCheck.trunc8.ok, false, '8B truncated PNG must fail real Chromium Image.decode()');

    // 2. Build visible OrangeHeroBox in real scene + capture viewport + open native <dialog> Annotation Overlay
    const prepScene = await browser.evalAsync(`(async () => {
      const THREE = window.THREE;
      const sm = window.sceneManager;
      const eng = window.engine;
      sm.clearScene();
      const box = new THREE.Mesh(
        new THREE.BoxGeometry(2.4, 2.4, 2.4),
        new THREE.MeshBasicMaterial({ color: 0xf97316 }),
      );
      box.name = 'OrangeHeroBox';
      box.position.set(0, 1.2, 0);
      sm.addObject(box, null, true);
      eng.camera.position.set(4, 3.2, 5.2);
      eng.controls?.target?.set(0, 1.2, 0);
      eng.controls?.update?.();
      eng.renderer.render(eng.scene, eng.camera);
      const cp = window.aiCopilot;
      cp.show();
      cp.settings.visualCritique = false;
      const cap = await cp.captureViewportAttachment();
      return { capOk: cap?.ok, undoBefore: sm.undoStack.length, itemId: cap?.item?.id };
    })()`);
    assert.equal(prepScene.capOk, true, 'viewport capture must succeed');
    assert.ok(prepScene.undoBefore >= 1);

    // Click ✏️ Annotate button on attachment chip -> opens native <dialog>
    const dlgInfo = await browser.evalAsync(`(async () => {
      const btn = document.querySelector('.copilot-thumb-annotate');
      if (!btn) return { ok: false, reason: 'missing_btn' };
      btn.focus();
      btn.click();
      const dl = Date.now() + 4000;
      while (Date.now() < dl) {
        const d = document.querySelector('dialog.wbs-annotation-dialog[open]');
        const apply = d?.querySelector('[data-act="apply"]');
        if (d && apply && !apply.disabled) {
          const r = d.querySelector('.wbs-ann-canvas').getBoundingClientRect();
          return { ok: true, isDialog: d.tagName === 'DIALOG', rect: { left: r.left, top: r.top, width: r.width, height: r.height } };
        }
        await new Promise((r) => setTimeout(r, 40));
      }
      return { ok: false, reason: 'dialog_timeout' };
    })()`);
    assert.equal(dlgInfo.ok, true, `native annotation dialog must open: ${JSON.stringify(dlgInfo)}`);
    assert.equal(dlgInfo.isDialog, true);

    // Draw real red arrow via CDP mouse events, then switch to ellipse (key '2'), draw green ellipse, then callout (key '5')
    const { left, top, width, height } = dlgInfo.rect;
    const drag = async (x1, y1, x2, y2) => {
      await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: x1, y: y1 });
      await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: x1, y: y1, button: 'left', clickCount: 1 });
      await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: (x1 + x2) / 2, y: (y1 + y2) / 2, buttons: 1 });
      await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: x2, y: y2, buttons: 1 });
      await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: x2, y: y2, button: 'left', clickCount: 1 });
    };
    await drag(left + width * 0.2, top + height * 0.25, left + width * 0.55, top + height * 0.55);

    // Switch to green color + ellipse tool, drag ellipse, then add callout #1 "bo goc 2cm"
    await browser.evalAsync(`(() => {
      const d = document.querySelector('dialog.wbs-annotation-dialog[open]');
      d.querySelector('[data-tool="ellipse"]').click();
      d.querySelector('[data-color="#22c55e"]').click();
      return true;
    })()`);
    await drag(left + width * 0.52, top + height * 0.3, left + width * 0.78, top + height * 0.68);

    // Place callout #1 via UI + type Vietnamese label
    await browser.evalAsync(`(() => {
      const d = document.querySelector('dialog.wbs-annotation-dialog[open]');
      d.querySelector('[data-tool="callout"]').click();
      d.querySelector('[data-color="#f59e0b"]').click();
      return true;
    })()`);
    const cx = left + width * 0.64, cy = top + height * 0.42;
    await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: cx, y: cy, button: 'left', clickCount: 1 });
    await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: cx, y: cy, button: 'left', clickCount: 1 });
    await browser.evalAsync(`(() => {
      const d = document.querySelector('dialog.wbs-annotation-dialog[open]');
      const inp = d.querySelector('.wbs-ann-callout-input');
      inp.value = 'bo goc 2cm';
      d.querySelector('[data-callout="ok"]').click();
      return true;
    })()`);

    // Keyboard isolation check: Ctrl+K must NOT open Command Palette; Ctrl+Z must ONLY undo annotation (NOT SceneManager!)
    const keyIso = await browser.evalAsync(`(() => {
      const d = document.querySelector('dialog.wbs-annotation-dialog[open]');
      const undoBefore = window.sceneManager.undoStack.length;
      const objsBefore = window.sceneManager.objects.size;
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', code: 'KeyK', ctrlKey: true, bubbles: true, cancelable: true }));
      const paletteOpen = Boolean(document.querySelector('#hunger-command-palette:not([hidden])'));
      d.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', code: 'KeyZ', ctrlKey: true, bubbles: true, cancelable: true }));
      const countAfterUndo = window.aiCopilot._activeAnnotationOverlay.getHistory().getCount();
      d.dispatchEvent(new KeyboardEvent('keydown', { key: 'y', code: 'KeyY', ctrlKey: true, bubbles: true, cancelable: true }));
      const countAfterRedo = window.aiCopilot._activeAnnotationOverlay.getHistory().getCount();
      return {
        paletteOpen,
        undoAfter: window.sceneManager.undoStack.length,
        undoBefore,
        objsAfter: window.sceneManager.objects.size,
        objsBefore,
        countAfterUndo,
        countAfterRedo,
      };
    })()`);
    assert.equal(keyIso.paletteOpen, false, 'Ctrl+K inside native <dialog> must NOT open Command Palette');
    assert.equal(keyIso.undoAfter, keyIso.undoBefore, 'Ctrl+Z inside overlay must NOT pop SceneManager.undoStack');
    assert.equal(keyIso.objsAfter, keyIso.objsBefore, 'OrangeHeroBox must remain intact');
    assert.equal(keyIso.countAfterUndo, 2);
    assert.equal(keyIso.countAfterRedo, 3);

    // Screenshot 1: Annotation Overlay with 3 drawings
    if (SHOT_DIR) {
      fs.mkdirSync(SHOT_DIR, { recursive: true });
      const { data } = await send('Page.captureScreenshot', { format: 'png' });
      const fn = `${shotPrefix}_01_annotation_overlay.png`;
      fs.writeFileSync(path.join(SHOT_DIR, fn), Buffer.from(data, 'base64'));
      shots.push(fn);
    }

    // Apply annotations, inspect real pixels (orange box + red arrow + green ellipse), verify non-destructive reopen & chat submit
    const applied = await browser.evalAsync(`(async () => {
      const d = document.querySelector('dialog.wbs-annotation-dialog[open]');
      d.querySelector('[data-act="apply"]').click();
      const dl = Date.now() + 4000;
      while (document.querySelector('dialog.wbs-annotation-dialog[open]') && Date.now() < dl) {
        await new Promise((r) => setTimeout(r, 30));
      }
      const item = window.aiCopilot.attachedImages[0];
      const st = window.aiCopilot._intake.getAnnotationState(item.id);
      const img = new Image();
      img.src = item.dataUrl;
      await img.decode();
      const c = document.createElement('canvas');
      c.width = img.naturalWidth; c.height = img.naturalHeight;
      const ctx = c.getContext('2d');
      ctx.drawImage(img, 0, 0);
      const px = ctx.getImageData(0, 0, c.width, c.height).data;
      let redPx = 0, greenPx = 0, orangePx = 0;
      for (let i = 0; i < px.length; i += 4) {
        const r = px[i], g = px[i + 1], b = px[i + 2];
        if (r > 200 && g < 95 && b < 95) redPx += 1;
        if (g > 170 && r < 95 && b < 130) greenPx += 1;
        if (r > 180 && g > 75 && g < 165 && b < 110) orangePx += 1;
      }
      c.width = 0; c.height = 0;
      return {
        dialogClosed: !document.querySelector('dialog.wbs-annotation-dialog'),
        annCount: item.annotationSummary?.count || 0,
        savedVectors: st?.annotations?.length || 0,
        nonDestructive: Boolean(st?.originalDataUrl && st.originalDataUrl !== item.dataUrl),
        redPx, greenPx, orangePx,
        dataUrl: item.dataUrl,
      };
    })()`);
    assert.equal(applied.dialogClosed, true);
    assert.equal(applied.annCount, 3);
    assert.equal(applied.savedVectors, 3);
    assert.equal(applied.nonDestructive, true, 'original clean image must stay distinct from annotated composite');
    assert.ok(applied.redPx > 40 && applied.greenPx > 40 && applied.orangePx > 200, `pixel proof failed: ${JSON.stringify(applied)}`);
    const shot2 = saveDataUrl(applied.dataUrl, SHOT_DIR, `${shotPrefix}_02_annotated_output`);
    if (shot2) shots.push(shot2);

    await checkReopen(browser, waitFor);
    // Submit annotated chat turn -> verify manifest + 0 persisted data:image
    await browser.evalAsync(`(async () => {
      const cp = window.aiCopilot;
      cp.textarea.value = 'Xem cho mui ten do va ghi chu so 1';
      await cp.handleUserSubmit();
      return true;
    })()`);
    assert.equal(chatRequests.length, 1);
    const userMsg = chatRequests[0].messages.find((m) => m.role === 'user');
    const txtPart = Array.isArray(userMsg?.content) ? userMsg.content.find((p) => p.type === 'text')?.text : '';
    assert.match(txtPart, /annotated=true annotations=3/, 'chat wire manifest must include annotation metadata');
    const storageLeak = await browser.evalAsync(`(() => {
      const ls = JSON.stringify(localStorage);
      const ss = JSON.stringify(sessionStorage);
      const turns = JSON.stringify(window.aiCopilot.conversationContext.turns);
      return ls.includes('data:image') || ss.includes('data:image') || turns.includes('data:image');
    })()`);
    assert.equal(storageLeak, false, '0 data:image allowed in storage or conversationContext');

    // 3. One-shot Live Voice Share over real wss:// loopback + fake mic AudioWorklet
    await browser.evalAsync(`(async () => {
      const cp = window.aiCopilot;
      cp._setByokKey('gemini', 'AIzaSyTestE2EKey49B000000000');
      await cp.toggleLiveVoice();
      const dl = Date.now() + 8000;
      while (cp.liveVoiceCoordinator?.phase !== 'listening' && Date.now() < dl) {
        await new Promise((r) => setTimeout(r, 50));
      }
      return cp.liveVoiceCoordinator?.phase;
    })()`);
    await waitFor(() => wss.audioFrames.length >= 2, 'initial PCM16 audio frames on WSS');
    assert.equal(wss.videoFrames.length, 0, '0 auto-frames may be sent when Live Voice starts');

    // Open Voice Share composer, capture viewport, annotate with 1 red arrow, screenshot composer, then click Send Once!
    await browser.evalAsync(`(async () => {
      document.querySelector('#copilot-lv-share').click();
      document.querySelector('[data-share-src="viewport"]').click();
      const dl = Date.now() + 3000;
      while (document.querySelector('#copilot-lv-share-preview')?.hidden && Date.now() < dl) {
        await new Promise((r) => setTimeout(r, 40));
      }
      document.querySelector('#copilot-lv-share-annotate').click();
      const dl2 = Date.now() + 4000;
      while (Date.now() < dl2) {
        const apply = document.querySelector('dialog.wbs-annotation-dialog[open] [data-act="apply"]');
        if (apply && !apply.disabled) break;
        await new Promise((r) => setTimeout(r, 40));
      }
      return true;
    })()`);
    const vRect = await browser.evalAsync(`(() => {
      const r = document.querySelector('dialog.wbs-annotation-dialog[open] .wbs-ann-canvas').getBoundingClientRect();
      return { left: r.left, top: r.top, width: r.width, height: r.height };
    })()`);
    await drag(vRect.left + vRect.width * 0.2, vRect.top + vRect.height * 0.25, vRect.left + vRect.width * 0.55, vRect.top + vRect.height * 0.52);
    await browser.evalAsync(`(async () => {
      document.querySelector('dialog.wbs-annotation-dialog[open] [data-act="apply"]').click();
      const dl = Date.now() + 3000;
      while (document.querySelector('dialog.wbs-annotation-dialog[open]') && Date.now() < dl) await new Promise((r) => setTimeout(r, 30));
      const note = document.querySelector('#copilot-lv-share-note');
      note.value = 'Xem chỗ mũi tên';
      note.dispatchEvent(new Event('input'));
      return true;
    })()`);
    if (SHOT_DIR) {
      const { data } = await send('Page.captureScreenshot', { format: 'png' });
      const fn = `${shotPrefix}_03_voice_share_composer.png`;
      fs.writeFileSync(path.join(SHOT_DIR, fn), Buffer.from(data, 'base64'));
      shots.push(fn);
    }

    // Click Send Once -> verify WSS gets EXACTLY 1 frame AND PCM16 continues streaming AFTER the frame!
    await browser.evalAsync(`(() => { document.querySelector('#copilot-lv-share-send').click(); return true; })()`);
    await waitFor(() => wss.videoFrames.length === 1, 'WSS receive 1 realtimeInput.video frame');
    const vf = wss.videoFrames[0];
    assert.ok(vf.mimeType === 'image/jpeg' || vf.mimeType === 'image/png');
    assert.ok(vf.bytes <= 350_000, `WSS frame ${vf.bytes} exceeds 350,000B limit`);
    await waitFor(() => wss.audioFrames.length >= vf.audioCountAtSend + 3, 'PCM16 audio frames must continue streaming AFTER image share');
    assert.equal(wss.videoFrames.length, 1, 'must send EXACTLY 1 frame (no continuous stream)');

    // Decode the exact WSS-received frame in Chromium and verify orange box + red arrow pixels!
    const prompts = wss.clientContents.filter((c) => c.turnComplete);
    assert.equal(prompts.length, 1, 'one explicit question must produce exactly one completed prompt');
    assert.match(prompts[0].turns[0].parts[0].text, /Xem chỗ mũi tên/);
    assert.doesNotMatch(JSON.stringify(prompts), /data:image|AIzaSyTest/);
    const wireUrl = `data:${vf.mimeType};base64,${vf.data}`;
    const wirePx = await browser.evalAsync(`(async () => {
      const img = new Image(); img.src = ${JSON.stringify(wireUrl)};
      await img.decode();
      const c = document.createElement('canvas'); c.width = img.naturalWidth; c.height = img.naturalHeight;
      const ctx = c.getContext('2d'); ctx.drawImage(img, 0, 0);
      const d = ctx.getImageData(0, 0, c.width, c.height).data;
      let red = 0, orange = 0;
      for (let i = 0; i < d.length; i += 4) {
        if (d[i] > 195 && d[i + 1] < 95 && d[i + 2] < 95) red += 1;
        if (d[i] > 175 && d[i + 1] > 70 && d[i + 1] < 165 && d[i + 2] < 110) orange += 1;
      }
      c.width = 0; c.height = 0;
      return { w: img.naturalWidth, h: img.naturalHeight, red, orange, phase: window.aiCopilot.liveVoiceCoordinator.phase };
    })()`);
    assert.ok(wirePx.red > 25 && wirePx.orange > 150, `WSS decoded frame missing expected pixels: ${JSON.stringify(wirePx)}`);
    assert.equal(wirePx.phase, 'listening', 'Voice session must remain healthy listening after image share');
    const shot4 = saveDataUrl(wireUrl, SHOT_DIR, `${shotPrefix}_04_voice_share_sent_wire`);
    if (shot4) shots.push(shot4);

    await checkShareLifecycle({ browser, send, waitFor, wss });
    console.log(`PASS  Track 4.9B Chromium E2E (${mode}) ${JSON.stringify({ annRedPx: applied.redPx, annGreenPx: applied.greenPx, wireBytes: vf.bytes, wireRedPx: wirePx.red, pcmAfterShare: wss.audioFrames.length - vf.audioCountAtSend, shots })}`);
  } finally {
    await browser.close();
    await server.close();
    await wss.close();
    tls.cleanup();
  }
}

const args = new Set(process.argv.slice(2));
const runDev = args.has('--dev') || (!args.has('--dev') && !args.has('--dist'));
const runDist = args.has('--dist');
if (runDev) await runMode('dev');
if (runDist) await runMode('dist');

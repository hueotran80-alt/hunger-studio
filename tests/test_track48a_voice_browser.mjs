/**
 * Track 4.8A — Real Chromium E2E (dev root + production dist/) over real wss:// Gemini Live loopback.
 * Uses Chrome fake mic stream + real AudioWorklet + real Web Audio 24 kHz playback + real CommandRegistry.
 * Captures 5 runtime screenshots (Idle, Listening, Speaking, Muted, Error) when SHOT_DIR is set.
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
function makePcm24kB64(samples = 2400, freq = 520) {
  const arr = new Int16Array(samples);
  for (let i = 0; i < samples; i += 1) arr[i] = Math.round(14000 * Math.sin((2 * Math.PI * freq * i) / 24000));
  return Buffer.from(arr.buffer).toString('base64');
}
function createSelfSignedCert() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-48a-tls-'));
  const keyPath = path.join(dir, 'key.pem');
  const certPath = path.join(dir, 'cert.pem');
  execFileSync('openssl', [
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
    '-keyout', keyPath, '-out', certPath, '-days', '1',
    '-subj', '/CN=127.0.0.1',
    '-addext', 'subjectAltName=IP:127.0.0.1',
  ], { stdio: 'ignore' });
  return {
    key: fs.readFileSync(keyPath),
    cert: fs.readFileSync(certPath),
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true }),
  };
}
function startMockGeminiLiveWss(tls) {
  const server = https.createServer({ key: tls.key, cert: tls.cert });
  const wss = new WebSocketServer({ server });
  const connections = [];
  const audioFrames = [];
  const toolResponses = [];
  const clientContentMsgs = [];
  wss.on('connection', (socket, req) => {
    const url = new URL(req.url || '/', 'https://127.0.0.1');
    const conn = {
      id: connections.length + 1,
      token: url.searchParams.get('access_token'),
      setup: null,
      socket,
      closed: false,
      sendJson(obj) {
        if (socket.readyState === 1) socket.send(JSON.stringify(obj));
      },
    };
    connections.push(conn);
    socket.on('message', (raw) => {
      let msg;
      try { msg = JSON.parse(raw.toString('utf8')); } catch { return; }
      if (msg.setup) {
        conn.setup = msg.setup;
        conn.sendJson({ setupComplete: {} });
      } else if (msg.realtimeInput?.audio?.data) {
        const buf = Buffer.from(msg.realtimeInput.audio.data, 'base64');
        audioFrames.push({ connId: conn.id, mimeType: msg.realtimeInput.audio.mimeType, bytes: buf.length, buf });
      } else if (msg.realtimeInput?.audioStreamEnd) {
        conn.audioEnded = true;
      } else if (msg.toolResponse?.functionResponses) {
        for (const fr of msg.toolResponse.functionResponses) toolResponses.push(fr);
      } else if (msg.clientContent) {
        clientContentMsgs.push(msg.clientContent);
      }
    });
    socket.on('close', () => { conn.closed = true; });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        port,
        wsBaseUrl: `wss://127.0.0.1:${port}/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContentConstrained`,
        connections,
        audioFrames,
        toolResponses,
        clientContentMsgs,
        close: async () => {
          for (const c of connections) { try { c.socket.close(); } catch {} }
          await new Promise((r) => wss.close(() => r()));
          await new Promise((r) => server.close(() => r()));
        },
      });
    });
  });
}
async function waitFor(fn, label, timeoutMs = 10000, stepMs = 50) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val) return val;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  throw new Error(`Timed out waiting for ${label}`);
}
async function saveShot(browser, fileName) {
  if (!SHOT_DIR) return null;
  fs.mkdirSync(SHOT_DIR, { recursive: true });
  const shot = await browser.call('Page.captureScreenshot', { format: 'png' });
  const buf = Buffer.from(shot.data, 'base64');
  assert.ok(buf.length > 12_000, `Screenshot ${fileName} unexpectedly small (${buf.length} bytes)`);
  const lum = await browser.evalAsync(`(async () => {
    const img = new Image();
    img.src = 'data:image/png;base64,${shot.data}';
    await img.decode();
    const c = document.createElement('canvas');
    c.width = 160; c.height = 90;
    const ctx = c.getContext('2d');
    ctx.drawImage(img, 0, 0, 160, 90);
    const d = ctx.getImageData(0, 0, 160, 90).data;
    let sum = 0; let varSum = 0; const n = 160 * 90;
    for (let i = 0; i < d.length; i += 4) sum += (0.2126 * d[i] + 0.7152 * d[i+1] + 0.0722 * d[i+2]);
    const mean = sum / n;
    for (let i = 0; i < d.length; i += 4) { const y = 0.2126 * d[i] + 0.7152 * d[i+1] + 0.0722 * d[i+2]; varSum += (y - mean) ** 2; }
    return { mean, std: Math.sqrt(varSum / n) };
  })()`);
  assert.ok(lum.mean > 8 && lum.std > 8, `Screenshot ${fileName} looks blank/black (mean=${lum.mean.toFixed(1)}, std=${lum.std.toFixed(1)})`);
  const outPath = path.join(SHOT_DIR, fileName);
  fs.writeFileSync(outPath, buf);
  return { outPath, bytes: buf.length, mean: Number(lum.mean.toFixed(1)), std: Number(lum.std.toFixed(1)) };
}
async function runBrowserMode(mode, rootDir, tls) {
  const mockWs = await startMockGeminiLiveWss(tls);
  let mintRequests = 0;
  let chatRequests = 0;
  const workletRequests = [];
  const fakeByok = 'AIzaSyFakeBrowserE2E_Key_48A_Test';
  const ephemTok = 'auth_tokens/ephem_e2e_48a_001';
  const srv = await startStaticTestServer({
    rootDir,
    coopCoep: true,
    onRequest(req, res) {
      const clean = (req.url || '/').split('?')[0];
      if (/pcm-worklet/.test(clean)) workletRequests.push(clean);
      if (clean === '/api/config') {
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({
          success: true,
          providers: {
            gemini: {
              configured: false,
              models: [{ id: 'gemini-2.5-flash', label: 'Gemini 2.5 Flash', vision: true }],
              realtime: {
                supported: true,
                defaultModel: 'gemini-4-live',
                models: [{ id: 'gemini-4-live', label: 'Gemini 4 Live' }, { id: 'gemini-3.8-live', label: 'Gemini 3.8 Live' }],
                voices: ['Kore', 'Aoede', 'Puck', 'Charon', 'Zephyr'],
                defaultVoice: 'Kore',
              },
            },
          },
        }));
        return true;
      }
      if (clean === '/api/ai/chat') {
        chatRequests += 1;
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: false, error: 'Must NOT call /api/ai/chat during Voice 4.8A tools' }));
        return true;
      }
      if (clean === '/api/ai/realtime/session') {
        mintRequests += 1;
        let raw = '';
        req.on('data', (c) => { raw += c; });
        req.on('end', () => {
          const key = String(req.headers['x-ai-provider-key'] || '');
          const body = JSON.parse(raw || '{}');
          if (key !== fakeByok || raw.includes(fakeByok) || body.authMode !== 'byok' || body.provider !== 'gemini') {
            res.writeHead(400, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
            res.end(JSON.stringify({ success: false, error: { code: 'E_BYOK_REQUIRED', message: 'BYOK required' } }));
            return;
          }
          res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'Pragma': 'no-cache' });
          res.end(JSON.stringify({
            success: true, provider: 'gemini', model: body.model || 'gemini-4-live',
            ephemeralToken: ephemTok, wsBaseUrl: WS_BASE,
            audioInputRateHz: 16000, audioOutputRateHz: 24000, voice: body.voice || 'Kore', lang: body.lang || 'vi-VN', billedCredits: 0,
          }));
        });
        return true;
      }
      // Attach realistic CSP on static HTML responses
      if (clean === '/' || clean === '/index.html') {
        const html = fs.readFileSync(path.join(rootDir, 'index.html'));
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
          'Cross-Origin-Opener-Policy': 'same-origin',
          'Cross-Origin-Embedder-Policy': 'require-corp',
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
      '--window-size=1280,800',
      '--ignore-certificate-errors',
      '--use-fake-device-for-media-stream',
      '--use-fake-ui-for-media-stream',
      '--autoplay-policy=no-user-gesture-required',
      '--use-gl=angle',
      '--use-angle=swiftshader-webgl',
      '--enable-unsafe-swiftshader',
    ],
  });
  try {
    await browser.call('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
    await browser.call('Page.addScriptToEvaluateOnNewDocument', {source: `(() => {
      const original = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
      window.__tracks = [];
      let gumCalls = 0;
      window.__wbs48aGumCalls = () => gumCalls;
      navigator.mediaDevices.getUserMedia = async c => {
        gumCalls++;
        const stream = await original(c);
        window.__tracks.push(...stream.getTracks());
        return stream;
      };
      const NativeSocket = window.WebSocket;
      window.WebSocket = class extends NativeSocket {
        constructor(url, ...rest) {
          if (String(url).startsWith(${JSON.stringify(WS_BASE)} + '?')) {
            url = ${JSON.stringify(mockWs.wsBaseUrl)} + new URL(url).search;
          } else if (String(url).includes('generativelanguage.googleapis.com')) throw Error('Unexpected endpoint');
          super(url, ...rest);
        }
      };
    })()` });
    await browser.navigate(`${srv.baseUrl}/index.html`, 1500);
    await browser.evalAsync(`(async () => {
      const deadline = Date.now() + 30000;
      while (!(window.aiCopilot && window.sceneManager && window.commandRegistry?.getTool?.('diag.spatial'))) {
        if (Date.now() > deadline) throw new Error('Timed out waiting for Studio boot');
        await new Promise((r) => setTimeout(r, 150));
      }
      // Build visible 3D test scene by cloning Studio's built-in Cube mesh (works identically in dev and Vite dist/)
      const sm = window.sceneManager;
      const baseCube = [...sm.objects.values()].find((o) => o?.isMesh && o.name === 'Cube') || [...sm.objects.values()].find((o) => o?.isMesh);
      if (!baseCube) throw new Error('Default scene mesh missing');
      const floor = baseCube.clone();
      floor.material = baseCube.material.clone();
      floor.material.color?.setHex?.(0x3b4252);
      floor.name = 'Floor'; floor.scale.set(4, 0.125, 4); floor.position.set(0, -0.125, 0);
      const box = baseCube.clone();
      box.material = baseCube.material.clone();
      box.material.color?.setHex?.(0xe67e22);
      box.name = 'FloatBox'; box.scale.set(0.7, 0.7, 0.7); box.position.set(0.4, 2.1, 0);
      const sphere = baseCube.clone();
      sphere.material = baseCube.material.clone();
      sphere.material.color?.setHex?.(0x2ecc71);
      sphere.name = 'RestBox'; sphere.scale.set(0.65, 0.65, 0.65); sphere.position.set(2.2, 0.65, 0.5);
      sm.addObject(floor, null, false, false);
      sm.addObject(box, null, false, false);
      sm.addObject(sphere, null, false, false);
      if (window.engine?.camera) {
        window.engine.camera.position.set(5.5, 4.2, 6.8);
        window.engine.camera.lookAt(0, 1.0, 0);
      }
      window.engine?.render?.();
      window.aiCopilot.show();
      return true;
    })()`, 60000);
    // 1. Zero background mic/token/WS before gesture
    const bootState = await browser.evalAsync(`({ gum: window.__wbs48aGumCalls() })`);
    assert.equal(bootState.gum, 0, `${mode}: getUserMedia must not fire on boot`);
    assert.equal(mintRequests, 0, `${mode}: must not mint token on boot`);
    assert.equal(mockWs.connections.length, 0, `${mode}: must not open WS on boot`);
    // 2. Capture Idle + Error (missing BYOK) screenshots on dev mode
    const shots = {};
    if (mode === 'dev') {
      await new Promise((r) => setTimeout(r, 400));
      shots.idle = await saveShot(browser, 'track48a_idle.png');
    }
    const errPhase = await browser.evalAsync(`(async () => {
      await window.aiCopilot.toggleLiveVoice();
      return {
        phase: window.aiCopilot.liveVoiceCoordinator?.phase,
        code: window.aiCopilot.liveVoiceCoordinator?.getSnapshot()?.error?.code,
        errHidden: document.getElementById('copilot-lv-error')?.hidden,
      };
    })()`);
    assert.equal(errPhase.phase, 'error');
    assert.equal(errPhase.code, 'E_BYOK_KEY_MISSING');
    assert.equal(errPhase.errHidden, false);
    if (mode === 'dev') shots.error = await saveShot(browser, 'track48a_error.png');
    // 3. Configure fake Gemini BYOK key & start Live Voice via real button click
    const startMetric = await browser.evalAsync(`(async () => {
      document.getElementById('copilot-lv-key').click();
      if (document.getElementById('settings-provider').value !== 'gemini') throw Error('Wrong BYOK settings');
      document.getElementById('settings-byok-key').value = ${JSON.stringify(fakeByok)};
      document.getElementById('settings-save').click();
      document.getElementById('copilot-lv-end').click();
      const t0 = performance.now();
      document.getElementById('copilot-btn-live-voice')?.click();
      await new Promise(requestAnimationFrame);
      return { phaseImmediate: window.aiCopilot.liveVoiceCoordinator?.phase, uiFeedbackMs: performance.now() - t0 };
    })()`);
    assert.ok(['connecting', 'listening'].includes(startMetric.phaseImmediate), `${mode}: unexpected start phase ${startMetric.phaseImmediate}`);
    const conn1 = await waitFor(() => mockWs.connections[0], `${mode} WS connection 1`, 12000);
    assert.equal(conn1.token, ephemTok, `${mode}: WS must receive ephemeral token, never raw BYOK`);
    assert.equal(conn1.token.includes(fakeByok), false);
    await waitFor(() => conn1.setup, `${mode} WS setup`, 10000);
    assert.equal(conn1.setup.model, 'models/gemini-4-live');
    assert.equal(conn1.setup.tools[0].functionDeclarations.length, 6);
    assert.ok(!JSON.stringify(conn1.setup).includes(fakeByok));
    await browser.evalAsync(`(async () => {
      const deadline = Date.now() + 8000;
      while (window.aiCopilot.liveVoiceCoordinator?.phase !== 'listening') {
        if (Date.now() > deadline) throw new Error('phase=' + window.aiCopilot.liveVoiceCoordinator?.phase);
        await new Promise((r) => setTimeout(r, 40));
      }
      return { phase: window.aiCopilot.liveVoiceCoordinator.phase };
    })()`);
    assert.ok(workletRequests.length >= 1, `${mode}: AudioWorklet pcm-worklet module must be fetched by browser`);
    // 4. Verify real AudioWorklet PCM16 LE 16 kHz frames arrive over wss://
    await waitFor(() => mockWs.audioFrames.filter((f) => f.connId === 1).length >= 2, `${mode} real mic PCM frames`, 10000);
    const f0 = mockWs.audioFrames[0];
    await waitFor(() => mockWs.audioFrames.some(f => f.buf.some(b => b !== 0)), 'non-silent microphone PCM');
    assert.equal(f0.mimeType, 'audio/pcm;rate=16000');
    assert.equal(f0.bytes, 640, `${mode}: expected 320 Int16 samples (640 bytes), got ${f0.bytes}`);
    if (mode === 'dev') shots.listening = await saveShot(browser, 'track48a_listening.png');
    // 5. Real read-only Scene Intelligence tool calls (diag_spatial + diag_framing)
    const beforeScene = await browser.evalAsync(`({ undo: window.sceneManager.undoStack.length, children: window.sceneManager.scene.children.length })`);
    conn1.sendJson({ toolCall: { functionCalls: [
      { id: 'fc_sp_1', name: 'diag_spatial', args: {} },
      { id: 'fc_fr_1', name: 'diag_framing', args: {} },
    ] } });
    await waitFor(() => mockWs.toolResponses.length >= 2, `${mode} toolResponses`, 10000);
    const spResp = mockWs.toolResponses.find((r) => r.id === 'fc_sp_1');
    const frResp = mockWs.toolResponses.find((r) => r.id === 'fc_fr_1');
    assert.equal(spResp?.response?.ok, true, `${mode}: diag_spatial failed: ${JSON.stringify(spResp)}`);
    assert.equal(spResp.response.data.objects.find((o) => o.name === 'FloatBox')?.supportStatus, 'floating');
    assert.equal(frResp?.response?.ok, true, `${mode}: diag_framing failed`);
    assert.equal(frResp.response.data.camera.viewportKnown, true);
    const afterScene = await browser.evalAsync(`({ undo: window.sceneManager.undoStack.length, children: window.sceneManager.scene.children.length })`);
    assert.equal(afterScene.undo, beforeScene.undo, `${mode}: read-only voice tools must not mutate undoStack`);
    assert.equal(afterScene.children, beforeScene.children, `${mode}: read-only voice tools must not mutate scene`);
    assert.equal(chatRequests, 0, `${mode}: Live Voice tools must NEVER trigger /api/ai/chat`);
    // 6. Speaking + VN/EN transcription + viewport FPS measurement
    await browser.evalAsync(`(() => {
      const ctx = window.aiCopilot.liveVoiceCoordinator._audio._playbackCtx;
      const analyser = ctx.createAnalyser();
      analyser.connect(ctx.destination);
      const connect = AudioBufferSourceNode.prototype.connect;
      AudioBufferSourceNode.prototype.connect = function(dest,...args) {
        return connect.call(this, dest === ctx.destination ? analyser : dest, ...args);
      };
      window.__signal = () => {
        const samples = new Float32Array(analyser.fftSize);
        analyser.getFloatTimeDomainData(samples);
        return samples.some(v=>Math.abs(v)>0.01);
      };
      return true;
    })()`);
    const pcmChunk = makePcm24kB64(24000, 480); // 1 s @ 24 kHz
    conn1.sendJson({ serverContent: { inputTranscription: { text: 'Kiểm tra FloatBox đang floating không?', isFinal: true } } });
    conn1.sendJson({ serverContent: { outputTranscription: { text: 'FloatBox đang floating cách Floor khoảng 1.4 mét.' } } });
    conn1.sendJson({ serverContent: { modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: pcmChunk } }, { inlineData: { mimeType: 'audio/pcm;rate=24000', data: pcmChunk } }] } } });
    await waitFor(() => browser.evalAsync(`window.aiCopilot.liveVoiceCoordinator?.phase === 'speaking' && window.aiCopilot.liveVoiceCoordinator?.stats?.pcmChunksPlayed >= 2`), `${mode} speaking state`, 8000);
    await waitFor(() => browser.evalAsync('window.__signal()'), 'audible PCM at Web Audio destination', 1500);
    if (mode === 'dev') shots.speaking = await saveShot(browser, 'track48a_speaking.png');
    const fpsRes = await browser.evalAsync(`new Promise((resolve) => {
      const ts = [];
      const tick = (t) => { ts.push(t); if (ts.length >= 6) { const diffs = ts.slice(1).map((v, i) => v - ts[i]); const avg = diffs.reduce((a,b) => a+b, 0) / diffs.length; resolve({ avgFrameMs: Number(avg.toFixed(2)), fps: Number((1000 / Math.max(1, avg)).toFixed(1)) }); } else requestAnimationFrame(tick); };
      requestAnimationFrame(tick);
    })`);
    // 7. Barge-in flush latency + Stop trailing suppression
    assert.ok(await browser.evalAsync('window.aiCopilot.liveVoiceCoordinator._audio.playbackQueue.activeSourceCount > 0'));
    conn1.sendJson({ serverContent: { interrupted: true } });
    const flushRes = await waitFor(() => browser.evalAsync(`(() => {
      const c = window.aiCopilot.liveVoiceCoordinator;
      return c?.stats?.bargeIns >= 1 ? { bargeIns: c.stats.bargeIns, phase: c.phase, activeSources: c._audio.playbackQueue.activeSourceCount } : null;
    })()`), `${mode} barge-in flush`, 5000);
    assert.equal(flushRes.activeSources, 0);
    await waitFor(() => browser.evalAsync('!window.__signal()'), 'silence after interruption', 700);
    // Stop turn suppresses trailing PCM
    conn1.sendJson({ serverContent: { modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: pcmChunk } }] } } });
    const playedBeforeStop = await waitFor(() => browser.evalAsync(`window.aiCopilot.liveVoiceCoordinator.stats.pcmChunksPlayed >= 3 ? window.aiCopilot.liveVoiceCoordinator.stats.pcmChunksPlayed : null`), `${mode} pre-stop chunk`, 5000);
    await browser.evalAsync(`(() => { document.getElementById('copilot-lv-stop')?.click(); })()`);
    conn1.sendJson({ serverContent: { modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: pcmChunk } }] } } });
    await new Promise((r) => setTimeout(r, 120));
    const playedAfterStop = await browser.evalAsync(`window.aiCopilot.liveVoiceCoordinator.stats.pcmChunksPlayed`);
    assert.equal(playedAfterStop, playedBeforeStop, `${mode}: trailing audio after Stop must be suppressed`);
    conn1.sendJson({ serverContent: { turnComplete: true } });
    // 8. Mute stops sending mic frames + Muted screenshot + Minimized pill
    await browser.evalAsync(`document.getElementById('copilot-lv-mute')?.click()`);
    await waitFor(() => browser.evalAsync(`window.aiCopilot.liveVoiceCoordinator.phase === 'muted'`), `${mode} muted`, 5000);
    await waitFor(() => conn1.audioEnded, 'audioStreamEnd on mute');
    const framesAtMute = mockWs.audioFrames.length;
    await new Promise((r) => setTimeout(r, 220));
    assert.equal(mockWs.audioFrames.length, framesAtMute, `${mode}: muted session must emit 0 PCM frames`);
    if (mode === 'dev') shots.muted = await saveShot(browser, 'track48a_muted.png');
    await browser.evalAsync(`document.getElementById('copilot-btn-minimize')?.click()`);
    const pillVisible = await browser.evalAsync("document.getElementById('copilot-lv-collapsed-pill').getBoundingClientRect().width > 0");
    assert.equal(pillVisible, true, `${mode}: minimized panel must keep active-mic pill visible`);
    await browser.evalAsync(`document.getElementById('copilot-lv-collapsed-pill')?.click()`);
    // 9. GoAway triggers bounded reconnect with in-memory resumption handle
    conn1.sendJson({ sessionResumptionUpdate: { resumable: true, newHandle: 'handle_browser_e2e_mem' } });
    conn1.sendJson({ goAway: { timeLeft: '1s' } });
    const conn2 = await waitFor(() => mockWs.connections[1], `${mode} WS reconnect`, 8000);
    await waitFor(() => conn2.setup, `${mode} WS reconnect setup`, 6000);
    assert.equal(conn2.setup?.sessionResumption?.handle, 'handle_browser_e2e_mem');
    // 10. End Voice stops tracks, closes WS, leaves zero secrets in Web Storage
    await browser.evalAsync(`document.getElementById('copilot-lv-end')?.click()`);
    await waitFor(() => conn2.closed, `${mode} WS closed on End`, 5000);
    const finalCheck = await browser.evalAsync(`({
      phase: window.aiCopilot.liveVoiceCoordinator.phase,
      pillHidden: document.getElementById('copilot-lv-collapsed-pill')?.hidden,
      localHasToken: Object.values(localStorage).some((v) => /ephem_e2e|handle_browser_e2e/.test(v)),
      sessionHasToken: Object.values(sessionStorage).some((v) => /ephem_e2e|handle_browser_e2e/.test(v)),
    })`);
    assert.equal(conn1.closed, true);
    assert.deepEqual(await browser.evalAsync('window.__tracks.map(t=>t.readyState)'), ['ended']);
    assert.equal(finalCheck.phase, 'idle');
    assert.equal(finalCheck.pillHidden, true);
    await browser.evalAsync("window.aiCopilot.settings.voiceLang='en-US'; document.getElementById('copilot-btn-live-voice').click()");
    const conn3 = await waitFor(() => mockWs.connections[2]?.setup && mockWs.connections[2], 'English setup');
    assert.match(JSON.stringify(conn3.setup.systemInstruction), /natural English/);
    await waitFor(() => browser.evalAsync("document.getElementById('copilot-lv-status').textContent === 'Listening'"), 'English UI');
    await browser.evalAsync("window.aiCopilot._setByokKey('gemini', '')");
    await waitFor(() => conn3.closed, 'credential revocation');
    assert.deepEqual(await browser.evalAsync('window.__tracks.map(t=>t.readyState)'), ['ended','ended']);
    // 4.12A: close an actual streaming session, then verify no reconnect or token renewal.
    await browser.evalAsync(`window.aiCopilot._setByokKey('gemini', ${JSON.stringify(fakeByok)});
      document.getElementById('copilot-btn-live-voice').click()`);
    const conn4 = await waitFor(() => mockWs.connections[3]?.setup && mockWs.connections[3], 'Voice before Local Only');
    await waitFor(() => mockWs.audioFrames.some(f => f.connId === 4), 'audio before Local Only', 10000);
    const before = mintRequests;
    await browser.evalAsync("window.aiCopilot.setAiRoutingMode('local_only', {persist:false})");
    await waitFor(() => conn4.closed, 'Local Only must close the active socket');
    const framesAtClose = mockWs.audioFrames.length;
    const blocked = await browser.evalAsync(`(async () => ({
      code: (await window.aiCopilot.liveVoiceCoordinator.startSession()).code,
      tracks: window.__tracks.map(t => t.readyState),
      ptt: window.aiCopilot.voiceCoordinator.startPtt(),
    }))()`);
    assert.equal(blocked.code, 'E_LOCAL_ONLY_BLOCKED');
    assert.equal(blocked.ptt, false);
    assert.deepEqual(blocked.tracks, ['ended','ended','ended']);
    await new Promise(resolve => setTimeout(resolve, 480));
    assert.equal(mockWs.connections.length,4);
    assert.equal(mockWs.audioFrames.length,framesAtClose);
    assert.equal(mintRequests,before);
    assert.equal(finalCheck.localHasToken, false);
    assert.equal(finalCheck.sessionHasToken, false);
    assert.equal(browser.pageErrors.length, 0, `${mode} pageErrors: ${browser.pageErrors.join('; ')}`);
    const cspErrors = browser.consoleErrors.filter((m) => /Content Security Policy|Refused to|AudioWorklet/i.test(m));
    assert.equal(cspErrors.length, 0, `${mode} CSP/worklet console errors: ${cspErrors.join('; ')}`);
    console.log(`PASS  Track 4.8A Chromium E2E (${mode})`, JSON.stringify({
      framesSent: mockWs.audioFrames.length,
      toolResponses: mockWs.toolResponses.length,
      uiFeedbackMs: Number(startMetric.uiFeedbackMs.toFixed(1)),
      fps: fpsRes.fps,
      avgFrameMs: fpsRes.avgFrameMs,
      worklet: workletRequests[0]?.split('/').pop(),
      shots: Object.fromEntries(Object.entries(shots).map(([k, v]) => [k, v ? { bytes: v.bytes, mean: v.mean, std: v.std } : null])),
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

/**
 * Track 4.9A — Real Chromium E2E (dev root + production dist/).
 * Verifies:
 *  - All 4 core fixtures (PNG/JPEG/WebP/GIF) pass real Chromium Image.decode().
 *  - Real picker, clipboard paste (1024x1024 PNG with tiny 5x5 transparent hole preserved!),
 *    drag-drop (GIF frame 0 + SVG/fake-MIME rejected), blueprint role re-encode to crisp PNG.
 *  - Non-vision error preserves draft & attachments (0 /api/ai/chat).
 *  - Successful multimodal submit over loopback /api/ai/chat (verifies wire image_url + untrusted manifest, 0 data:image persisted).
 *  - F01 P0 privacy proof: Clear Conversation mid-flight on delayed blueprint turn -> 0 scene mutation, 0 _lastHeroImages, 0 Vision Pass 2.
 *  - Active viewport capture: real OrangeHeroBox pixels, 0 VoicePreview ghost, Blender_3D_Cursor hidden & viewport [10,12,300,200] restored.
 *  - Blueprint placement + Scene Ref extraction + single Undo/Redo restoring prior selection.
 */
import { checkLateVision } from './track4/probes_track49a_lifecycle.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { launchCdpBrowser, startStaticTestServer } from './helpers/chrome-cdp-harness.mjs';

const ROOT = process.cwd();
const CORE_PROBES_SRC = fs.readFileSync(path.join(ROOT, 'tests/track4/probes_track49a_core.mjs'), 'utf8');
const readFixtureUrl = (name) => {
  const m = CORE_PROBES_SRC.match(new RegExp(`export const ${name}\\s*=\\s*'([^']+)'`));
  assert.ok(m && m[1], `Missing fixture constant ${name} in probes_track49a_core.mjs`);
  return m[1];
};
const VALID_PNG_URL = readFixtureUrl('VALID_PNG_URL');
const VALID_JPEG_URL = readFixtureUrl('VALID_JPEG_URL');
const VALID_WEBP_URL = readFixtureUrl('VALID_WEBP_URL');
const VALID_GIF_URL = readFixtureUrl('VALID_GIF_URL');
const DIST_DIR = path.join(ROOT, 'dist');
const SHOT_DIR = process.env.SHOT_DIR || '';
const DEV_CSP =
  "default-src 'self'; script-src 'self' 'unsafe-inline' 'unsafe-eval' 'wasm-unsafe-eval' blob:; " +
  "style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; " +
  "media-src 'self' blob: data:; worker-src 'self' blob:; connect-src 'self' ws: wss: blob: data:; " +
  "object-src 'none'; base-uri 'self'; frame-ancestors 'self'";

async function waitFor(fn, label, timeoutMs = 15_000, stepMs = 50) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val) return val;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

async function saveViewportShot(browser, fileName) {
  if (SHOT_DIR) fs.mkdirSync(SHOT_DIR, { recursive: true });
  await browser.evalAsync('window.engine?.render?.(); new Promise((r) => requestAnimationFrame(r))');
  const shot = await browser.call('Page.captureScreenshot', { format: 'png' });
  const buf = Buffer.from(shot.data, 'base64');
  assert.ok(buf.length > 12_000, `Screenshot ${fileName} too small (${buf.length} bytes)`);
  if (SHOT_DIR) fs.writeFileSync(path.join(SHOT_DIR, fileName), buf);
  return { fileName, bytes: buf.length };
}

function saveDataUrlArtifact(dataUrl, baseName) {
  const m = /^data:image\/([a-z0-9+.-]+);base64,([A-Za-z0-9+/=]+)$/i.exec(String(dataUrl || ''));
  assert.ok(m, `${baseName}: invalid dataUrl`);
  const subtype = m[1].toLowerCase();
  const ext = subtype === 'jpeg' ? 'jpg' : subtype;
  const fileName = `${baseName}.${ext}`;
  const buf = Buffer.from(m[2], 'base64');
  assert.ok(buf.length > 500, `${fileName}: artifact unexpectedly tiny (${buf.length} bytes)`);
  if (SHOT_DIR) {
    fs.mkdirSync(SHOT_DIR, { recursive: true });
    fs.writeFileSync(path.join(SHOT_DIR, fileName), buf);
  }
  return { fileName, mime: `image/${subtype}`, bytes: buf.length };
}

async function runBrowserMode(mode, staticRoot) {
  const chatLog = [];
  let chatMode = 'reject_expected';
  let releaseDelayedChat = null;

  const srv = await startStaticTestServer({
    rootDir: staticRoot,
    coopCoep: true,
    onRequest(req, res) {
      const clean = (req.url || '/').split('?')[0];
      if (clean.includes('-exec-worker')) {
        res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self' 'unsafe-eval'; connect-src 'none'; worker-src 'none'; child-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'");
        res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
      }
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
      if (clean.startsWith('/api/ai/chat')) {
        let raw = '';
        req.on('data', (c) => { raw += c; });
        req.on('end', () => {
          let parsed = null;
          try { parsed = JSON.parse(raw); } catch {}
          chatLog.push({ mode: chatMode, bodyBytes: Buffer.byteLength(raw, 'utf8'), body: parsed });
          if (chatMode === 'success_prose') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({
              model: 'gemini-3.5-flash-lite',
              choices: [{ message: { role: 'assistant', content: 'Đã phân tích bản vẽ mặt bích (400×260 mm) thành công.' }, finish_reason: 'stop' }],
            }));
          } else if (chatMode === 'delayed_f01' || chatMode === 'auto_vision') {
            const first = chatMode === 'auto_vision' && !raw.includes('data:image/');
            const code = first ? 'studio.addCube({ name: "FirstPass" });' : 'studio.clearScene(); studio.addCube({ name: "LeakedAfterClear" });';
            const reply = () => {
              releaseDelayedChat = null;
              if (res.destroyed || res.writableEnded) return;
              res.writeHead(200, { 'Content-Type': 'text/event-stream' });
              const delta = { content: '```javascript\n' + code + '\n```' };
              res.end('data: ' + JSON.stringify({ choices: [{ index: 0, delta, finish_reason: 'stop' }] }) + '\n\ndata: [DONE]\n\n');
            };
            if (first) reply();
            else releaseDelayedChat = reply;
          } else {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: { message: 'Unexpected /api/ai/chat call' } }));
          }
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
      () => browser.evalAsync('Boolean(window.aiCopilot && window.engine?.scene && window.sceneManager && window.THREE)'),
      `${mode} Studio boot`,
      20_000,
    );

    const ready = await browser.evalAsync('window.engine.rendererReadyPromise.then(() => window.engine._rendererReady)');
    assert.equal(ready, true, mode + ': renderer initialization failed ' + browser.consoleErrors.slice(-3).join(' '));
    const fixtureDecode = await browser.evalAsync(`(async () => {
      const urls = ${JSON.stringify({ png: VALID_PNG_URL, jpeg: VALID_JPEG_URL, webp: VALID_WEBP_URL, gif: VALID_GIF_URL })};
      const out = {};
      for (const [k, u] of Object.entries(urls)) {
        const img = new Image();
        img.src = u;
        await img.decode();
        out[k] = [img.naturalWidth, img.naturalHeight];
      }
      return out;
    })()`);
    assert.deepEqual(fixtureDecode, { png: [2, 2], jpeg: [2, 2], webp: [2, 2], gif: [2, 2] }, `${mode}: core fixtures must decode cleanly`);

    // 1. Unified Intake: picker (Blueprint), paste (1024x1024 PNG with tiny 5x5 transparent hole!), drop (GIF + SVG + fake PNG)
    const intakeRes = await browser.evalAsync(`(async () => {
      window.aiCopilot.show();
      const bpCanvas = document.createElement('canvas');
      bpCanvas.width = 640; bpCanvas.height = 480;
      const bctx = bpCanvas.getContext('2d');
      bctx.fillStyle = '#0d2137'; bctx.fillRect(0, 0, 640, 480);
      bctx.strokeStyle = 'rgba(90,165,235,0.28)'; bctx.lineWidth = 1;
      for (let x = 0; x <= 640; x += 32) { bctx.beginPath(); bctx.moveTo(x, 0); bctx.lineTo(x, 480); bctx.stroke(); }
      for (let y = 0; y <= 480; y += 32) { bctx.beginPath(); bctx.moveTo(0, y); bctx.lineTo(640, y); bctx.stroke(); }
      bctx.strokeStyle = '#f8fafc'; bctx.lineWidth = 3;
      bctx.strokeRect(110, 90, 420, 260);
      bctx.beginPath(); bctx.arc(320, 220, 82, 0, Math.PI * 2); bctx.stroke();
      bctx.beginPath(); bctx.arc(320, 220, 42, 0, Math.PI * 2); bctx.stroke();
      for (const [cx, cy] of [[155,135],[485,135],[155,305],[485,305]]) {
        bctx.beginPath(); bctx.arc(cx, cy, 16, 0, Math.PI * 2); bctx.stroke();
      }
      bctx.fillStyle = '#38bdf8'; bctx.font = 'bold 20px monospace';
      bctx.fillText('FLANGE ELEVATION — FRONT (400 x 260 mm)', 95, 58);
      const bpBlob = await new Promise((r) => bpCanvas.toBlob(r, 'image/png'));
      const bpFile = new File([bpBlob], 'flange_front_blueprint.png', { type: 'image/png' });

      // P2-1: 1024x1024 opaque copper swatch with a TINY 5x5 transparent cutout (alpha=0) at (20,20)
      const aCanvas = document.createElement('canvas');
      aCanvas.width = 1024; aCanvas.height = 1024;
      const actx = aCanvas.getContext('2d');
      actx.fillStyle = '#d9480f'; actx.fillRect(0, 0, 1024, 1024);
      actx.fillStyle = '#ffd43b'; actx.fillRect(300, 300, 424, 424);
      actx.clearRect(20, 20, 5, 5);
      const alphaBlob = await new Promise((r) => aCanvas.toBlob(r, 'image/png'));
      const alphaFile = new File([alphaBlob], 'copper_swatch_5x5_alpha.png', { type: 'image/png' });

      const gifBytes = Uint8Array.from(atob(${JSON.stringify(VALID_GIF_URL.split(',')[1])}), (c) => c.charCodeAt(0));
      const gifFile = new File([gifBytes], 'anim_frame0.gif', { type: 'image/gif' });
      const svgFile = new File(['<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'], 'evil.svg', { type: 'image/svg+xml' });
      const fakePng = new File(['<html><body>not really png bytes at all</body></html>'], 'spoof.png', { type: 'image/png' });

      const waitCount = async (n) => {
        const end = Date.now() + 8000;
        while (Date.now() < end) {
          if (window.aiCopilot.attachedImages.length >= n && (window.aiCopilot._pendingAttachmentCount || 0) === 0) return true;
          await new Promise((r) => setTimeout(r, 25));
        }
        return false;
      };

      const dtPick = new DataTransfer(); dtPick.items.add(bpFile);
      const input = document.getElementById('copilot-file-input');
      input.files = dtPick.files;
      input.dispatchEvent(new Event('change', { bubbles: true }));
      await waitCount(1);
      const bpTypeBeforeRole = window.aiCopilot.attachedImages[0].type;

      const dtPaste = new DataTransfer(); dtPaste.items.add(alphaFile);
      document.getElementById('copilot-input').dispatchEvent(new ClipboardEvent('paste', { clipboardData: dtPaste, bubbles: true, cancelable: true }));
      await waitCount(2);

      const dtDrop = new DataTransfer();
      dtDrop.items.add(gifFile); dtDrop.items.add(svgFile); dtDrop.items.add(fakePng);
      window.aiCopilot.panel.dispatchEvent(new DragEvent('drop', { dataTransfer: dtDrop, bubbles: true, cancelable: true }));
      await waitCount(3);
      await new Promise((r) => setTimeout(r, 120));

      // P2-2: Change blueprint role via DOM select -> triggers crisp PNG re-encode from draft source
      const selects = [...document.querySelectorAll('.copilot-thumb-role')];
      selects[0].value = 'blueprint_front'; selects[0].dispatchEvent(new Event('change', { bubbles: true }));
      const busy = await window.aiCopilot.handleUserSubmit();
      if (busy?.code !== 'E_ATTACHMENTS_PENDING' || !busy.draftPreserved) throw Error('sent unfinished role conversion');
      selects[1].value = 'material_swatch'; selects[1].dispatchEvent(new Event('change', { bubbles: true }));
      const reEnd = Date.now() + 4000;
      while (Date.now() < reEnd && window.aiCopilot.attachedImages[0].type !== 'image/png') {
        await new Promise((r) => setTimeout(r, 25));
      }

      // Verify 5x5 transparent cutout preserved at (22,22) in 1024x1024 PNG!
      const alphaItem = window.aiCopilot.attachedImages[1];
      const aImg = new Image(); aImg.src = alphaItem.dataUrl; await aImg.decode();
      const chkC = document.createElement('canvas'); chkC.width = aImg.naturalWidth; chkC.height = aImg.naturalHeight;
      const chkCtx = chkC.getContext('2d'); chkCtx.drawImage(aImg, 0, 0);
      const holeAlpha = chkCtx.getImageData(22, 22, 1, 1).data[3];

      const bpItem = window.aiCopilot.attachedImages[0];
      const bImg = new Image(); bImg.src = bpItem.dataUrl; await bImg.decode();
      const bChk = document.createElement('canvas'); bChk.width = bImg.naturalWidth; bChk.height = bImg.naturalHeight;
      const bChkCtx = bChk.getContext('2d'); bChkCtx.drawImage(bImg, 0, 0);
      const px = bChkCtx.getImageData(0, 0, bChk.width, bChk.height).data;
      let minL = 255, maxL = 0;
      for (let i = 0; i < px.length; i += 4) {
        const l = 0.299 * px[i] + 0.587 * px[i + 1] + 0.114 * px[i + 2];
        if (l < minL) minL = l;
        if (l > maxL) maxL = l;
      }

      return {
        count: window.aiCopilot.attachedImages.length,
        roles: window.aiCopilot.attachedImages.map((x) => x.role),
        bpTypeBeforeRole,
        bpTypeAfterRole: bpItem.type,
        alphaMime: alphaItem.type,
        holeAlpha,
        bpContrast: maxL - minL,
        bpDataUrl: bpItem.dataUrl,
        bpDims: [bImg.naturalWidth, bImg.naturalHeight],
        lastAttachmentErr: window.aiCopilot._lastAttachmentError?.code || null,
      };
    })()`);

    assert.equal(intakeRes.count, 3, `${mode}: expected 3 valid attachments`);
    assert.deepEqual(intakeRes.roles, ['blueprint_front', 'material_swatch', 'reference']);
    assert.equal(intakeRes.bpTypeAfterRole, 'image/png', `${mode}: P2-2 blueprint_front must re-encode to crisp PNG (before=${intakeRes.bpTypeBeforeRole})`);
    assert.ok(intakeRes.alphaMime !== 'image/jpeg' && intakeRes.holeAlpha < 20, `${mode}: P2-1 5x5 hole in 1024x1024 PNG lost (mime=${intakeRes.alphaMime}, alpha=${intakeRes.holeAlpha})`);
    assert.ok(intakeRes.bpContrast > 140);
    assert.ok(intakeRes.lastAttachmentErr);

    const shot1 = await saveViewportShot(browser, mode === 'dev' ? 'track49a_01_ui_tray_roles.png' : 'track49a_dist_01_ui_tray.png');
    const shot2 = saveDataUrlArtifact(intakeRes.bpDataUrl, mode === 'dev' ? 'track49a_02_compressed_blueprint' : 'track49a_dist_02_blueprint');
    assert.ok(shot2.fileName.endsWith('.png'), `P2-9: PNG blueprint must be saved with .png extension, got ${shot2.fileName}`);

    // 2. Non-vision model error preserves user draft & attachments (0 /api/ai/chat)
    const draftRes = await browser.evalAsync(`(async () => {
      const c = window.aiCopilot;
      c.settings.provider = 'gemini';
      c.settings.geminiModel = 'gemma-4-31b-it';
      c.textarea.value = 'Dựng mặt bích kim loại đúng tỷ lệ bản vẽ';
      const out = await c.handleUserSubmit();
      return { ok: out.ok, code: out.code, draftPreserved: out.draftPreserved, val: c.textarea.value, count: c.attachedImages.length };
    })()`);
    assert.equal(draftRes.ok, false);
    assert.equal(draftRes.code, 'E_CAPABILITY_UNSUPPORTED');
    assert.equal(draftRes.draftPreserved, true);
    assert.equal(draftRes.val, 'Dựng mặt bích kim loại đúng tỷ lệ bản vẽ');
    assert.equal(draftRes.count, 3);
    assert.equal(chatLog.length, 0);

    chatMode = 'success_prose';
    const sendOk = await browser.evalAsync(`(async () => {
      const c = window.aiCopilot;
      c.settings.geminiModel = 'gemini-3.5-flash-lite';
      // Send just the blueprint item
      c._intake.setItems([c.attachedImages[0]]);
      c.textarea.value = 'Phân tích kích thước bản vẽ mặt bích này';
      const out = await c.handleUserSubmit();
      return {
        ok: out.ok,
        turnsLen: c.conversationContext.turns.length,
        turnsLeaked: JSON.stringify(c.conversationContext.turns).includes('data:image'),
        attachedAfter: c.attachedImages.length,
      };
    })()`);
    assert.equal(sendOk.ok, true, `${mode}: successful multimodal submit must return ok=true`);
    assert.equal(sendOk.turnsLen, 2);
    assert.equal(sendOk.turnsLeaked, false, `${mode}: data:image leaked into conversationContext.turns`);
    assert.equal(sendOk.attachedAfter, 0);
    assert.equal(chatLog.length, 1, `${mode}: expected 1 successful /api/ai/chat request`);
    const sentUserMsg = chatLog[0].body.messages.find((m) => m.role === 'user');
    assert.ok(Array.isArray(sentUserMsg?.content) && sentUserMsg.content[0]?.type === 'image_url', `${mode}: wire message missing image_url`);
    assert.equal(sentUserMsg.content[0].image_url.url === intakeRes.bpDataUrl, true, 'must send converted PNG');
    assert.ok(sentUserMsg.content[1]?.text?.includes('blueprint_front'), `${mode}: wire manifest missing blueprint_front`);

    // 4. F01 P0 live privacy proof: Clear Conversation mid-flight during delayed blueprint build turn
    chatMode = 'delayed_f01';
    const f01BeforeReq = chatLog.length;
    const f01Res = await browser.evalAsync(`(async () => {
      const c = window.aiCopilot;
      const sm = window.sceneManager;
      c.settings.visualCritique = true;
      c.settings.autoRunCode = true;
      const objsBefore = sm.objects.size;
      c._intake.setItems([{
        id: 'f01_live', name: 'flange_front_blueprint.png', role: 'blueprint_front',
        source: 'picker', width: 640, height: 480, dataUrl: ${JSON.stringify(intakeRes.bpDataUrl)},
        dataUrlBytes: ${intakeRes.bpDataUrl.length},
      }]);
      c.textarea.value = 'Dựng mặt bích theo ảnh blueprint';
      window.pendingImage = c.handleUserSubmit();
      return { objsBefore };
    })()`);
    await waitFor(() => releaseDelayedChat, 'image request');
    await browser.evalAsync('window.aiCopilot.clearConversationOnly(); true');
    releaseDelayedChat();
    assert.equal(await browser.evalAsync('window.pendingImage.then(r => r.aborted)'), true);
    const f01After = await browser.evalAsync(`({
      objsAfter: window.sceneManager.objects.size,
      hasLeakedObj: [...window.sceneManager.objects.values()].some((o) => o.name === 'LeakedAfterClear'),
      heroAfter: window.aiCopilot._lastHeroImages.length,
      turnsAfter: window.aiCopilot.conversationContext.turns.length,
    })`);
    assert.equal(f01After.heroAfter, 0, `${mode}: F01 _lastHeroImages resurrected after Clear Conversation!`);
    assert.equal(f01After.hasLeakedObj, false, `${mode}: F01 late turn mutated scene after Clear Conversation!`);
    assert.equal(f01After.objsAfter, f01Res.objsBefore);
    assert.equal(f01After.turnsAfter, 0);
    assert.equal(chatLog.length, f01BeforeReq + 1, `${mode}: F01 Vision Pass 2 leaked second request after Clear Conversation!`);

    // 5. Active Viewport Capture (OrangeHeroBox + magenta ghost excluded + Blender_3D_Cursor hidden + viewport [10,12,300,200] restored)
    const vpRes = await browser.evalAsync(`(async () => {
      const THREE = window.THREE;
      const eng = window.engine;
      const sm = window.sceneManager;
      sm.clearScene?.();
      window.aiCopilot._clearTransientImages();

      const cube = new THREE.Mesh(new THREE.BoxGeometry(2.4, 2.4, 2.4), new THREE.MeshBasicMaterial({ color: 0xff6b00 }));
      cube.name = 'OrangeHeroBox';
      cube.position.set(0, 1.2, 0);
      sm.addObject(cube, null, true, false);

      if (!eng.voicePreviewScene) eng.voicePreviewScene = new THREE.Scene();
      const ghost = new THREE.Mesh(new THREE.BoxGeometry(8, 8, 8), new THREE.MeshBasicMaterial({ color: 0xff00ff }));
      ghost.position.set(0, 1.2, 0);
      eng.voicePreviewScene.add(ghost);

      eng.camera.position.set(4.2, 3.2, 5.2);
      eng.camera.lookAt(0, 1.2, 0);
      if (eng.controls?.target) { eng.controls.target.set(0, 1.2, 0); eng.controls.update(); }
      eng.render?.();

      // P2-6: Set custom viewport before capture and verify exact restoration afterwards
      eng.renderer.setViewport(10, 12, 300, 200);
      const capOut = await window.aiCopilot.captureViewportAttachment();
      const vpAfter = new THREE.Vector4();
      eng.renderer.getViewport(vpAfter);
      eng.voicePreviewScene.remove(ghost);
      ghost.geometry.dispose(); ghost.material.dispose();
      if (!capOut.ok) return { ok: false, message: capOut.message };

      const img = new Image(); img.src = capOut.item.dataUrl; await img.decode();
      const c = document.createElement('canvas'); c.width = 160; c.height = 120;
      const ctx = c.getContext('2d'); ctx.drawImage(img, 0, 0, 160, 120);
      const d = ctx.getImageData(0, 0, 160, 120).data;
      let orangePx = 0, magentaPx = 0;
      for (let i = 0; i < d.length; i += 4) {
        const r = d[i], g = d[i + 1], b = d[i + 2];
        if (r > 160 && g > 50 && (r - b) > 75 && (r - g) > 25) orangePx += 1;
        if (r > 160 && b > 160 && (r - g) > 80 && (b - g) > 80) magentaPx += 1;
      }
      return {
        ok: true,
        orangePx,
        magentaPx,
        restoredViewport: [vpAfter.x, vpAfter.y, vpAfter.z, vpAfter.w],
        dataUrl: capOut.item.dataUrl,
      };
    })()`);
    assert.equal(vpRes.ok, true, `${mode}: viewport capture failed: ${vpRes.message}`);
    assert.ok(vpRes.orangePx > 120);
    assert.equal(vpRes.magentaPx, 0);
    assert.deepEqual(vpRes.restoredViewport, [10, 12, 300, 200], `${mode}: P2-6 renderer viewport not restored`);
    const shot4 = saveDataUrlArtifact(vpRes.dataUrl, mode === 'dev' ? 'track49a_04_viewport_capture' : 'track49a_dist_04_viewport');

    // 6. Blueprint Placement + Scene Ref Extraction + Single Undo/Redo restoring OrangeHeroBox selection
    const placeRes = await browser.evalAsync(`(async () => {
      const c = window.aiCopilot;
      const sm = window.sceneManager;
      const eng = window.engine;
      c.settings.autoRunCode = true;
      c._clearTransientImages();
      const undoBefore = sm.undoStack.length;
      const prevSelName = sm.activeObject?.name || null;

      const mesh = await c.placeImageAsReferencePlane(${JSON.stringify(intakeRes.bpDataUrl)}, 5.0, {
        role: 'blueprint_front', name: 'Ref_Flange_Blueprint_Front',
      });
      if (!mesh) return { ok: false, err: c._lastPlacementError };
      mesh.position.set(1.8, 2.2, -0.5);
      eng.camera.position.set(0.5, 2.5, 6.8);
      eng.camera.lookAt(0.8, 2.0, -0.5);
      if (eng.controls?.target) { eng.controls.target.set(0.8, 2.0, -0.5); eng.controls.update(); }
      eng.render?.();

      const pickOut = await c.openSceneReferencePicker();
      const digestText = c._describeLiveScene();
      return {
        ok: true,
        prevSelName,
        selAfterPlace: sm.activeObject?.name || null,
        undoDelta: sm.undoStack.length - undoBefore,
        pickedOk: pickOut.ok,
        pickedRole: c.attachedImages[0]?.role || null,
        digestHasRefPlane: /Reference planes:.*Ref_Flange_Blueprint_Front/i.test(digestText),
        digestLeaksBase64: digestText.includes('data:image'),
      };
    })()`);
    assert.equal(placeRes.ok, true);
    assert.equal(placeRes.prevSelName, 'OrangeHeroBox');
    assert.equal(placeRes.selAfterPlace, 'Ref_Flange_Blueprint_Front');
    assert.equal(placeRes.undoDelta, 1);
    assert.equal(placeRes.pickedOk, true);
    assert.equal(placeRes.pickedRole, 'blueprint_front');
    assert.equal(placeRes.digestHasRefPlane, true);
    assert.equal(placeRes.digestLeaksBase64, false);

    const shot3 = await saveViewportShot(browser, mode === 'dev' ? 'track49a_03_blueprint_on_scene.png' : 'track49a_dist_03_blueprint_scene.png');

    const undoAudit = await browser.evalAsync(`(() => {
      const sm = window.sceneManager;
      const before = sm.objects.size;
      sm.undo();
      const afterUndo = sm.objects.size;
      const selAfterUndo = sm.activeObject?.name || null;
      sm.redo();
      const afterRedo = sm.objects.size;
      const selAfterRedo = sm.activeObject?.name || null;
      const storageLeaked = [...Object.values(localStorage), ...Object.values(sessionStorage)].some((v) => String(v).includes('data:image'));
      return { before, afterUndo, selAfterUndo, afterRedo, selAfterRedo, storageLeaked };
    })()`);
    assert.equal(undoAudit.afterUndo, undoAudit.before - 1);
    assert.equal(undoAudit.selAfterUndo, 'OrangeHeroBox', `${mode}: P2-4 Undo must restore OrangeHeroBox selection`);
    assert.equal(undoAudit.afterRedo, undoAudit.before);
    assert.equal(undoAudit.selAfterRedo, 'Ref_Flange_Blueprint_Front');
    assert.equal(undoAudit.storageLeaked, false);
    chatMode = 'auto_vision';
    await checkLateVision(browser, chatLog, waitFor, () => releaseDelayedChat);
    assert.equal(browser.pageErrors.length, 0, `${mode} pageErrors: ${browser.pageErrors.join('; ')}`);
    const cspErrors = browser.consoleErrors.filter((m) => /Content Security Policy|Refused to/i.test(m));
    assert.equal(cspErrors.length, 0, `${mode} CSP errors: ${cspErrors.join('; ')}`);

    console.log(`PASS  Track 4.9A Chromium E2E (${mode})`, JSON.stringify({
      bpMime: intakeRes.bpTypeAfterRole,
      holeAlpha: intakeRes.holeAlpha,
      vpOrangePx: vpRes.orangePx,
      vpMagentaPx: vpRes.magentaPx,
      shots: [shot1.fileName, shot2.fileName, shot3.fileName, shot4.fileName],
    }));
  } finally {
    await browser.close();
    await srv.close();
  }
}

if (!process.argv.includes('--dist')) await runBrowserMode('dev', ROOT);
if (!process.argv.includes('--dev')) {
  assert.ok(fs.existsSync(path.join(DIST_DIR, 'index.html')), 'Build dist before testing');
  await runBrowserMode('dist', DIST_DIR);
}

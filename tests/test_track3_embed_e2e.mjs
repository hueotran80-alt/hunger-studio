#!/usr/bin/env node
/**
 * Track 3.7 Cross-Origin Embed 1-Click E2E Verification Suite
 * Covers: same-origin & genuine cross-origin (127.0.0.1 -> localhost) built dist/,
 * COEP/CORP/CSP headers, postMessage contract & allowedOrigin enforcement,
 * SkinnedMesh + MorphTarget + multi-clip GLB, transparent bg, mobile 375x667,
 * missing-asset error + retry recovery, 2 simultaneous embeds, dispose cleanup,
 * and zero editor / CAD / AI / three-webgpu chunk requests.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as THREE from 'three';

await import('./three-resolve-hooks.mjs');
const { GLTFExporter } = await import('../vendor/three/addons/exporters/GLTFExporter.js');
const { sanitizeAllowedOrigin, readEmbedOptions, buildHostedEmbedUrl } = await import('../js/embed/embed-core.js');

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIST = path.join(ROOT, 'dist');
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.wasm': 'application/wasm',
  '.png': 'image/png', '.glb': 'model/gltf-binary', '.svg': 'image/svg+xml',
};

let passed = 0;
async function check(label, fn) {
  const detail = await fn();
  passed++;
  console.log(`ok   ${label} — ${detail || 'ok'}`);
}

await check('Track 3.7 static contracts: embed.html a11y, origin allowlist, clip-play preservation, AbortController & server /embed', () => {
  const html = fs.readFileSync(path.join(ROOT, 'embed.html'), 'utf8');
  const viewer = fs.readFileSync(path.join(ROOT, 'js/embed/embed-viewer.js'), 'utf8');
  const srvPy = fs.readFileSync(path.join(ROOT, 'server.py'), 'utf8');
  assert.ok(html.includes('<html lang="en">'), 'embed.html must declare lang="en"');
  assert.ok(!html.includes('user-scalable=no') && !html.includes('maximum-scale=1.0'), 'embed.html must allow mobile zoom');
  assert.ok(html.includes('id="embed-badge" class="overlay"'), '#embed-badge must use .overlay');
  assert.ok(viewer.includes('this.allowedOrigin') && viewer.includes('_uiAbort'), 'EmbedViewer must enforce allowedOrigin & AbortController');
  assert.ok(viewer.includes("this.currentClip === null"), 'setClip must preserve play state on subsequent clips');
  assert.ok(viewer.includes("this._els.controls.hidden = true"), 'showError must hide embed-controls');
  assert.ok(srvPy.includes("req_path in ('/embed.html', '/embed', '/embed/')"), 'server.py must apply embed headers to /embed & /embed/');

  assert.equal(sanitizeAllowedOrigin('https://Partner.Example.com:8443/page?a=1'), 'https://partner.example.com:8443');
  assert.equal(sanitizeAllowedOrigin('javascript:alert(1)'), '');
  const opts = readEmbedOptions(new URLSearchParams('origin=https://host.example/foo&ui=0'));
  assert.equal(opts.origin, 'https://host.example');
  const url = buildHostedEmbedUrl('https://cdn.example/embed.html', 'https://cdn.example/m.glb', { origin: 'https://host.example' });
  assert.ok(url.includes('origin=https%3A%2F%2Fhost.example'));
  return 'static + origin allowlist OK';
});

if (process.argv.includes('--offline')) {
  console.log(`\nALL ${passed} OFFLINE TRACK 3.7 EMBED CHECKS PASSED`);
  process.exit(0);
}

assert.ok(fs.existsSync(path.join(DIST, 'embed.html')), 'dist/embed.html missing — run npm run build first');
const distHtml = fs.readFileSync(path.join(DIST, 'embed.html'), 'utf8');
assert.ok(!distHtml.includes('three-webgpu') && !distHtml.includes('cad-occt') && !distHtml.includes('agent/'), 'dist/embed.html must stay isolated from editor/WebGPU/CAD/AI');

// Build a real SkinnedMesh + MorphTarget + 2-clip GLB in memory for cross-origin embed E2E
async function buildAnimatedSkinnedMorphGlb() {
  const prevFR = globalThis.FileReader;
  globalThis.FileReader = class {
    readAsArrayBuffer(blob) {
      blob.arrayBuffer().then((buf) => {
        this.result = buf;
        this.onloadend?.({ target: this });
        this.onload?.({ target: this });
      });
    }
  };
  try {
    const geo = new THREE.BoxGeometry(0.8, 1.2, 0.8, 1, 2, 1);
    const pos = geo.attributes.position;
    const nrm = geo.attributes.normal;
    const morphPos = new Float32Array(pos.count * 3);
    const si = new Uint16Array(pos.count * 4);
    const sw = new Float32Array(pos.count * 4);
    for (let i = 0; i < pos.count; i++) {
      const y = pos.getY(i);
      morphPos[i * 3] = pos.getX(i) * (y > 0 ? 1.6 : 1.0);
      morphPos[i * 3 + 1] = y + (y > 0 ? 0.35 : 0.0);
      morphPos[i * 3 + 2] = pos.getZ(i);
      si[i * 4] = 0; si[i * 4 + 1] = 1;
      const w1 = y > 0 ? 0.85 : 0.15;
      sw[i * 4] = 1 - w1; sw[i * 4 + 1] = w1;
    }
    geo.morphAttributes.position = [new THREE.BufferAttribute(morphPos, 3)];
    geo.setAttribute('skinIndex', new THREE.BufferAttribute(si, 4));
    geo.setAttribute('skinWeight', new THREE.BufferAttribute(sw, 4));
    const rootBone = new THREE.Bone(); rootBone.name = 'RootBone';
    const topBone = new THREE.Bone(); topBone.name = 'TopBone'; topBone.position.y = 0.6;
    rootBone.add(topBone);
    const skeleton = new THREE.Skeleton([rootBone, topBone]);
    const mat = new THREE.MeshStandardMaterial({ color: 0xe68a3c, roughness: 0.45, metalness: 0.15 });
    const mesh = new THREE.SkinnedMesh(geo, mat);
    mesh.name = 'CharMesh';
    mesh.add(rootBone);
    mesh.bind(skeleton);
    mesh.morphTargetInfluences = [0];

    const sc = new THREE.Scene();
    sc.add(mesh);
    const q0 = new THREE.Quaternion().toArray();
    const q1 = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 0, 1), 0.5).toArray();
    const clipIdle = new THREE.AnimationClip('Idle', 1.0, [
      new THREE.QuaternionKeyframeTrack('TopBone.quaternion', [0, 0.5, 1], [...q0, ...q1, ...q0]),
      new THREE.NumberKeyframeTrack('CharMesh.morphTargetInfluences[0]', [0, 0.5, 1], [0, 0.9, 0]),
    ]);
    const clipWave = new THREE.AnimationClip('Wave', 0.8, [
      new THREE.QuaternionKeyframeTrack('TopBone.quaternion', [0, 0.4, 0.8], [...q0, ...q1, ...q0]),
    ]);
    const exp = new GLTFExporter();
    const ab = await new Promise((resolve, reject) => {
      exp.parse(sc, (res) => resolve(res), reject, { binary: true, animations: [clipIdle, clipWave] });
    });
    return Buffer.from(ab);
  } finally {
    globalThis.FileReader = prevFR;
  }
}

const chromeBin = [
  process.env.CHROME_BIN,
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/google-chrome', '/usr/bin/chromium',
].find((p) => p && fs.existsSync(p));
if (!chromeBin) { console.log('SKIP: Chrome not found'); process.exit(0); }

const animGlb = await buildAnimatedSkinnedMorphGlb();
const requestedEmbedUrls = [];

// Server B (localhost:<portB>) acts as Hunger Studio Embed Origin serving built dist/
const embedServer = http.createServer((req, res) => {
  const cleanUrl = (req.url || '/').split('?')[0];
  requestedEmbedUrls.push(cleanUrl);
  if (cleanUrl === '/fixture-anim.glb') {
    res.writeHead(200, {
      'Content-Type': 'model/gltf-binary',
      'Access-Control-Allow-Origin': '*',
      'Cross-Origin-Resource-Policy': 'cross-origin',
      'Cache-Control': 'no-store',
    });
    res.end(animGlb);
    return;
  }
  const rel = cleanUrl === '/' || cleanUrl === '/embed' || cleanUrl === '/embed/' ? 'embed.html' : cleanUrl.replace(/^\/+/, '');
  const full = path.resolve(DIST, rel);
  if (!full.startsWith(DIST) || !fs.existsSync(full) || fs.statSync(full).isDirectory()) {
    res.writeHead(404, { 'Cross-Origin-Resource-Policy': 'cross-origin', 'Access-Control-Allow-Origin': '*' });
    res.end('Not found');
    return;
  }
  const headers = {
    'Content-Type': MIME[path.extname(full).toLowerCase()] || 'application/octet-stream',
    'Cross-Origin-Resource-Policy': 'cross-origin',
    'Cache-Control': 'no-store',
  };
  if (rel === 'embed.html') {
    headers['Cross-Origin-Embedder-Policy'] = 'credentialless';
    headers['Content-Security-Policy'] = "default-src 'self'; script-src 'self' 'unsafe-inline' 'unsafe-eval' 'wasm-unsafe-eval' blob:; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https:; font-src 'self' data:; media-src 'self' blob: data: https:; worker-src 'self' blob:; connect-src 'self' blob: data: http: https:; object-src 'none'; base-uri 'self'; frame-ancestors *";
  }
  res.writeHead(200, headers);
  fs.createReadStream(full).pipe(res);
});
const embedPort = await new Promise((r) => embedServer.listen(0, '127.0.0.1', () => r(embedServer.address().port)));
const embedOrigin = `http://localhost:${embedPort}`;

// Server A (127.0.0.1:<portA>) acts as external customer blog (NO COEP, genuine different origin vs localhost!)
const hostServer = http.createServer((req, res) => {
  const cleanUrl = (req.url || '/').split('?')[0];
  if (cleanUrl === '/host.html') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(`<!DOCTYPE html><html><body style="margin:0;background:#fff">
      <iframe id="f1" src="${embedOrigin}/embed.html?glb=${encodeURIComponent(embedOrigin + '/fixture-anim.glb')}&transparent=1&origin=${encodeURIComponent('http://127.0.0.1:' + hostPort)}" width="400" height="300" style="border:0"></iframe>
      <iframe id="f2" src="${embedOrigin}/embed.html?glb=${encodeURIComponent(embedOrigin + '/fixture-anim.glb')}&autoplay=0" width="260" height="200" style="border:0"></iframe>
      <iframe id="fWrongOrigin" src="${embedOrigin}/embed.html?glb=${encodeURIComponent(embedOrigin + '/fixture-anim.glb')}&origin=${encodeURIComponent('https://only-other.example')}" width="220" height="160" style="border:0"></iframe>
      <iframe id="fErr" src="${embedOrigin}/embed.html?glb=${encodeURIComponent(embedOrigin + '/missing-does-not-exist.glb')}" width="220" height="160" style="border:0"></iframe>
      <script>
        window.__events = [];
        window.addEventListener('message', (ev) => {
          if (ev.data?.type === 'studio-embed') window.__events.push({ origin: ev.origin, data: ev.data });
        });
      </script></body></html>`);
    return;
  }
  res.writeHead(404); res.end();
});
const hostPort = await new Promise((r) => hostServer.listen(0, '127.0.0.1', () => r(hostServer.address().port)));
const hostOrigin = `http://127.0.0.1:${hostPort}`;

const cdpPort = await new Promise((resolve, reject) => {
  const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close((e) => (e ? reject(e) : resolve(p))); });
});
const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-t3-embed-'));
const cleanProfile = () => { try { fs.rmSync(profileDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch (_) {} };
const chrome = spawn(chromeBin, [
  '--headless=new', '--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu-sandbox',
  '--no-first-run', '--no-default-browser-check', '--use-gl=angle', '--enable-webgl',
  `--user-data-dir=${profileDir}`, `--remote-debugging-port=${cdpPort}`, '--window-size=900,600', 'about:blank',
], { stdio: ['ignore', 'ignore', 'ignore'] });
const watchdog = setTimeout(() => {
  console.error('FATAL: test_track3_embed_e2e watchdog timeout (120s)');
  try { chrome.kill('SIGKILL'); } catch {}
  try { embedServer.close(); hostServer.close(); } catch {}
  cleanProfile();
  process.exit(1);
}, 120000);
watchdog.unref();

let ws = null;
try {
  let page = null;
  for (let i = 0; i < 120; i++) {
    try { const r = await fetch(`http://127.0.0.1:${cdpPort}/json/list`); if (r.ok) { page = (await r.json()).find((t) => t.type === 'page'); if (page) break; } } catch (_) {}
    await new Promise((r) => setTimeout(r, 200));
  }
  assert.ok(page);
  ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  let msgId = 0; const pending = new Map();
  const pageErrors = [];
  ws.onmessage = (ev) => {
    const m = JSON.parse(ev.data);
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); return; }
    if (m.method === 'Runtime.exceptionThrown') pageErrors.push(m.params?.exceptionDetails?.exception?.description || m.params?.exceptionDetails?.text);
  };
  const call = (method, params = {}, timeoutMs = 60000) => Promise.race([
    new Promise((r) => { const id = ++msgId; pending.set(id, r); ws.send(JSON.stringify({ id, method, params })); }),
    new Promise((_, rej) => setTimeout(() => rej(new Error(`CDP call timeout (${method}, ${timeoutMs}ms)`)), timeoutMs)),
  ]);
  const evalAsync = async (expression, contextId, timeoutMs = 60000) => {
    const params = { expression, awaitPromise: true, returnByValue: true, timeout: timeoutMs };
    if (contextId) params.contextId = contextId;
    const res = await call('Runtime.evaluate', params, timeoutMs);
    if (res.error) throw new Error(res.error.message);
    if (res.result?.exceptionDetails) throw new Error(res.result.exceptionDetails.exception?.description || res.result.exceptionDetails.text);
    return res.result?.result?.value;
  };
  await call('Runtime.enable'); await call('Page.enable');
  await call('Page.navigate', { url: `${hostOrigin}/host.html` });

  // Wait for 2 ready postMessages (from f1 & f2 — fWrongOrigin posts only to https://only-other.example so host won't receive it!)
  const hostState = await evalAsync(`(async () => {
    const deadline = Date.now() + 25000;
    while (Date.now() < deadline) {
      const readyEvs = window.__events.filter((e) => e.data?.event === 'ready');
      if (readyEvs.length >= 2) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    const readyEvs = window.__events.filter((e) => e.data?.event === 'ready');
    // Test cross-origin postMessage commands on f1 (allowedOrigin matches hostOrigin)
    const f1 = document.getElementById('f1').contentWindow;
    const beforeCmds = window.__events.length;
    f1.postMessage({ type: 'studio-embed', action: 'pause' }, '*');
    f1.postMessage({ type: 'studio-embed', action: 'setClip', clip: 'Wave' }, '*');
    f1.postMessage({ type: 'studio-embed', action: 'setCamera', position: [2, 2, 2], target: [0, 0.5, 0] }, '*');
    f1.postMessage({ type: 'studio-embed', action: 'state' }, '*');
    // Also test wrongOrigin iframe rejects host postMessage (should NOT trigger event)
    document.getElementById('fWrongOrigin').contentWindow.postMessage({ type: 'studio-embed', action: 'play' }, '*');
    await new Promise((r) => setTimeout(r, 350));
    const afterEvs = window.__events.slice(beforeCmds);
    // Test iframe removal
    document.getElementById('f2').remove();
    return {
      readyCount: readyEvs.length,
      readyOrigin: readyEvs[0]?.origin,
      readyClips: readyEvs[0]?.data?.clips,
      afterEvs,
      remainingIframes: document.querySelectorAll('iframe').length,
    };
  })()`, undefined, 45000);

  await check('Track 3.7 Cross-origin Chrome E2E: dual iframes, SkinnedMesh+Morph GLB, postMessage controls & allowedOrigin', () => {
    assert.equal(hostState.readyCount, 2, `Expected 2 ready embeds (fWrongOrigin blocked by targetOrigin), got ${hostState.readyCount}`);
    assert.equal(hostState.readyOrigin, embedOrigin);
    assert.ok(hostState.readyClips?.includes('Idle') && hostState.readyClips?.includes('Wave'), `Clips missing: ${hostState.readyClips}`);
    const pausedEv = hostState.afterEvs.find((e) => e.data?.event === 'pause');
    const clipEv = hostState.afterEvs.find((e) => e.data?.event === 'clipchange');
    const finalStateEv = [...hostState.afterEvs].reverse().find((e) => e.data?.event === 'state');
    assert.ok(pausedEv && clipEv?.data?.clip === 'Wave', `Missing pause/clipchange events: ${JSON.stringify(hostState.afterEvs)}`);
    assert.equal(finalStateEv?.data?.playing, false, 'Switching clip while paused must keep playing=false');
    assert.equal(finalStateEv?.data?.clip, 'Wave');
    assert.equal(hostState.remainingIframes, 3);
    assert.equal(pageErrors.length, 0, `Page errors: ${pageErrors.join(' | ')}`);
    return `ready=2 (${embedOrigin}), clips=[Idle,Wave], pause+setClip=ok, wrongOrigin=blocked`;
  });

  // Also test standalone error UI + retry + transparent mobile 375x667 direct navigation on built dist/embed.html
  await call('Emulation.setDeviceMetricsOverride', { width: 375, height: 667, deviceScaleFactor: 2, mobile: true });
  await call('Page.navigate', { url: `${embedOrigin}/embed.html?glb=${encodeURIComponent(embedOrigin + '/missing-does-not-exist.glb')}&transparent=1` });
  const errUi = await evalAsync(`(async () => {
    for (let i = 0; i < 80; i++) {
      const box = document.getElementById('embed-error');
      if (box && !box.hidden && document.getElementById('embed-host')?.dataset?.state === 'error') break;
      await new Promise((r) => setTimeout(r, 100));
    }
    const v = window.studioEmbed;
    const ctrlHidden = Boolean(document.getElementById('embed-controls')?.hidden);
    const bodyAlpha = getComputedStyle(document.body).backgroundColor;
    // Swap src on viewer then click #embed-retry to verify live recovery without full page reload!
    v.src = ${JSON.stringify(embedOrigin + '/fixture-anim.glb')};
    document.getElementById('embed-retry').click();
    for (let i = 0; i < 80; i++) {
      if (document.getElementById('embed-host')?.dataset?.state === 'ready') break;
      await new Promise((r) => setTimeout(r, 100));
    }
    const readyState = document.getElementById('embed-host')?.dataset?.state;
    const canvasRect = v?.renderer?.domElement?.getBoundingClientRect();
    v?.dispose();
    const afterDispose = document.getElementById('embed-host')?.dataset?.state;
    return { ctrlHidden, bodyAlpha, readyState, canvasW: Math.round(canvasRect?.width || 0), afterDispose, globalCleared: window.studioEmbed === null };
  })()`, undefined, 45000);

  await check('Track 3.7 Mobile 375x667, transparent bg, error UI -> retry recovery, dispose & isolation', () => {
    assert.equal(errUi.ctrlHidden, true, 'Controls must stay hidden in error state');
    assert.ok(errUi.bodyAlpha.includes('0, 0, 0, 0') || errUi.bodyAlpha === 'transparent', `Expected transparent bg, got ${errUi.bodyAlpha}`);
    assert.equal(errUi.readyState, 'ready', '#embed-retry must recover viewer without reload');
    assert.equal(errUi.canvasW, 375);
    assert.equal(errUi.afterDispose, 'disposed');
    assert.equal(errUi.globalCleared, true);
    const forbidden = requestedEmbedUrls.filter((u) => /webgpu|cad-occt|iges-worker|three\.webgpu|shader-graph|agent\//i.test(u));
    assert.equal(forbidden.length, 0, `Embed must not request heavy editor chunks: ${forbidden.join(', ')}`);
    return `mobile=375px, retry->ready=ok, dispose=clean, requests=${requestedEmbedUrls.length} (0 heavy chunks)`;
  });
} finally {
  clearTimeout(watchdog);
  if (ws) try { ws.close(); } catch {}
  try { chrome.kill('SIGKILL'); } catch {}
  embedServer.close();
  hostServer.close();
  cleanProfile();
}

console.log(`\nALL ${passed} TRACK 3.7 EMBED E2E CHECKS PASSED`);

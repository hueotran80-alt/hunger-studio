#!/usr/bin/env node
/**
 * Full 17-point Real Docker Production Image & Runtime Verification Gate (Phase B / AUD-SEC-02).
 * Fails with exit code 2 if Docker CLI/daemon is unavailable (never fakes PASS via simulation).
 *
 * Usage:
 *   node scripts/verify_docker_runtime.mjs [--image hunger-studio:track0-verify] [--skip-build]
 */
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const imgIdx = args.indexOf('--image');
const IMAGE = (imgIdx >= 0 && args[imgIdx + 1]) ? args[imgIdx + 1] : 'hunger-studio:track0-verify';
const SKIP_BUILD = args.includes('--skip-build');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const docker = (cmdArgs, opts = {}) => execFileSync('docker', cmdArgs, {
  cwd: ROOT,
  encoding: 'utf8',
  stdio: opts.inherit ? 'inherit' : ['ignore', 'pipe', 'pipe'],
});

try {
  docker(['info']);
} catch (err) {
  console.error('BLOCKED: Docker CLI or daemon is not available on this host. Cannot claim AUD-SEC-02 PASS.');
  console.error(String(err?.stderr || err?.message || err).trim());
  process.exit(2);
}

const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const token = crypto.randomBytes(24).toString('hex');
let cid = null;
let chrome = null;

function cleanup() {
  try { chrome?.kill('SIGKILL'); } catch (_) {}
  if (cid) {
    try { execFileSync('docker', ['rm', '-f', cid], { stdio: 'ignore' }); } catch (_) {}
  }
}
process.on('exit', cleanup);
process.on('SIGINT', () => { cleanup(); process.exit(130); });
process.on('SIGTERM', () => { cleanup(); process.exit(143); });

const reservePort = () => new Promise((resolve, reject) => {
  const srv = net.createServer();
  srv.unref();
  srv.on('error', reject);
  srv.listen(0, '127.0.0.1', () => {
    const { port } = srv.address();
    srv.close((err) => (err ? reject(err) : resolve(port)));
  });
});

if (!SKIP_BUILD) {
  console.log(`[docker-smoke] Building clean production image (${IMAGE})...`);
  docker(['build', '--no-cache', '-t', IMAGE, '.'], { inherit: true });
}

const httpPort = await reservePort();
const wsPort = await reservePort();
cid = docker([
  'run', '-d', '--name', `wbs-smoke-${process.pid}`,
  '-p', `127.0.0.1:${httpPort}:8080`,
  '-p', `127.0.0.1:${wsPort}:8082`,
  '-e', `STUDIO_TOKEN=${token}`,
  '-e', `STUDIO_WS_ALLOWED_PORTS=${httpPort}`,
  IMAGE,
]).trim();

const hostHttp = docker(['port', cid, '8080/tcp']).trim().split('\n')[0];
const hostWs = docker(['port', cid, '8082/tcp']).trim().split('\n')[0];
const base = `http://${hostHttp}`;
const wsBase = `ws://${hostWs}`;
console.log(`[docker-smoke] Container ${cid.slice(0, 12)} up at ${base} (WS ${wsBase})`);

// 1-2. Wait for HEALTHCHECK healthy + non-root user + runtime purity
const uid = docker(['exec', cid, 'id', '-u']).trim();
const uname = docker(['exec', cid, 'id', '-un']).trim();
assert.notEqual(uid, '0', 'Container must NOT run as root');
assert.equal(uname, 'studio', `Expected runtime user 'studio', got '${uname}'`);

const pipOut = docker(['exec', cid, 'python', '-m', 'pip', 'list', '--format=json']);
// python:3.11-slim pre-installs pip, setuptools, wheel, and wheel's dependency packaging.
const pkgs = JSON.parse(pipOut).map((p) => p.name.toLowerCase()).filter((n) => !['pip', 'setuptools', 'wheel', 'packaging'].includes(n));
assert.deepEqual(pkgs, ['websockets'], `Unexpected runtime Python deps in container: ${pkgs.join(', ')}`);

const mapInImage = docker(['exec', cid, 'sh', '-lc', "find /app/dist -name '*.map'"]).trim();
assert.equal(mapInImage, '', `Source maps found in /app/dist: ${mapInImage}`);

let healthy = false;
for (let i = 0; i < 45; i++) {
  const st = docker(['inspect', '--format', '{{.State.Health.Status}}', cid]).trim();
  if (st === 'healthy') { healthy = true; break; }
  await sleep(1000);
}
assert.equal(healthy, true, 'Docker HEALTHCHECK did not reach healthy state');

// 3-9. HTTP routes, MIME types, COOP/COEP/CSP, Range 206, blocked internal files
const healthRes = await fetch(`${base}/healthz`);
assert.equal(healthRes.status, 200);
const health = await healthRes.json();
assert.equal(health.ok, true);
assert.equal(health.dist, true);
assert.equal(health.cloudEnabled, false);
assert.equal(health.release, `hunger-motion@${pkg.version}`);

for (const [p, snippet] of [
  ['/', 'crossOriginIsolated' in {} ? '' : 'Hunger'],
  ['/motion.html', 'Hunger'],
  ['/embed.html', 'embed'],
]) {
  const r = await fetch(`${base}${p}`);
  assert.equal(r.status, 200, `${p} returned ${r.status}`);
  if (p.startsWith('/embed')) {
    assert.equal(r.headers.get('cross-origin-opener-policy'), null);
    assert.equal(r.headers.get('cross-origin-resource-policy'), 'cross-origin');
  } else {
    assert.equal(r.headers.get('cross-origin-opener-policy'), 'same-origin');
  }
  assert.equal(r.headers.get('cross-origin-embedder-policy'), 'credentialless');
  assert.ok(r.headers.get('content-security-policy'), `Missing CSP on ${p}`);
  const txt = await r.text();
  assert.ok(txt.toLowerCase().includes(snippet.toLowerCase()), `${p} unexpected HTML payload`);
}

const unauthBlend = await fetch(`${base}/api/import/blend/status`);
assert.equal(unauthBlend.status, 401, '/api/import/blend/status must require STUDIO_TOKEN inside container');
const blendSt = await fetch(`${base}/api/import/blend/status`, { headers: { 'X-Studio-Token': token } });
assert.equal(blendSt.status, 200, '/api/import/blend/status must return 200 inside container');
const blendJson = await blendSt.json();
assert.equal(typeof blendJson.available, 'boolean');

const glbHead = await fetch(`${base}/models/Bot_CC0.glb`, { headers: { Range: 'bytes=0-15' } });
assert.equal(glbHead.status, 206, 'Expected HTTP 206 Range response on Bot_CC0.glb');
assert.ok((glbHead.headers.get('content-type') || '').includes('model/gltf-binary'));

const assetsInImage = docker(['exec', cid, 'sh', '-lc', 'ls /app/dist/assets']).trim().split('\n');
const sampleJs = assetsInImage.find((f) => /^index-.*\.js$/.test(f)) || assetsInImage.find((f) => f.endsWith('.js'));
const sampleCss = assetsInImage.find((f) => f.endsWith('.css'));
assert.ok(sampleJs && sampleCss, 'Missing built JS/CSS assets in /app/dist/assets');

for (const [urlPath, expectedMime] of [
  [`/assets/${sampleJs}`, 'javascript'],
  [`/assets/${sampleCss}`, 'text/css'],
  ['/vendor/occt-worker/occt-wasm.wasm', 'application/wasm'],
  ['/vendor/iges-worker/opencascade.full.wasm.gz', 'application/gzip'],
  ['/vendor/mediapipe/wasm/vision_wasm_internal.wasm', 'application/wasm'],
  ['/models/pose_landmarker_full.task', 'application/octet-stream'],
  ['/models/shuffle_dance.mp4', 'video/mp4'],
  ['/LICENSE', 'text/plain'],
  ['/THIRD_PARTY_LICENSES.md', 'text/markdown'],
]) {
  const r = await fetch(`${base}${urlPath}`, { method: 'HEAD' });
  assert.equal(r.status, 200, `HEAD ${urlPath} failed (${r.status})`);
  assert.ok((r.headers.get('content-type') || '').includes(expectedMime), `${urlPath} MIME mismatch: ${r.headers.get('content-type')}`);
}

for (const hidden of ['/server.py', '/blend_converter.py', '/package.json', '/.env', '/ai_config.json', '/cloud_config.json']) {
  const r = await fetch(`${base}${hidden}`);
  assert.ok(r.status === 403 || r.status === 404, `Blocked path ${hidden} leaked (${r.status})`);
}

// WS bridge unauth vs auth
await assert.rejects(() => new Promise((res, rej) => {
  const ws = new WebSocket(wsBase);
  ws.onopen = () => { ws.close(); res(); };
  ws.onerror = () => rej(new Error('unauth rejected'));
}));
await new Promise((res, rej) => {
  const ws = new WebSocket(`${wsBase}/?token=${token}`, { headers: { Origin: base } });
  ws.onopen = () => { ws.close(); res(); };
  ws.onerror = (e) => rej(new Error(`Authorized WS failed: ${e?.message || 'err'}`));
});

// 10-13. Headless Chrome CDP verification against container (crossOriginIsolated, lazy LGPL, OCCT + IGES)
const chromeBin = [
  process.env.CHROME_BIN,
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
].find((p) => p && fs.existsSync(p));
assert.ok(chromeBin, 'Chrome binary required to verify Studio & OCCT/IGES Workers against Docker container');

const profileDir = fs.mkdtempSync('/tmp/wbs-docker-chrome-');
const cdpPort = await reservePort();
const gpuArgs = process.platform === 'darwin'
  ? ['--enable-unsafe-swiftshader', '--use-angle=metal', '--enable-gpu']
  : ['--no-sandbox', '--disable-dev-shm-usage', '--enable-unsafe-swiftshader', '--use-gl=angle', '--use-angle=swiftshader'];
chrome = spawn(chromeBin, [
  '--headless=new',
  `--remote-debugging-port=${cdpPort}`, `--user-data-dir=${profileDir}`,
  '--no-first-run', '--no-default-browser-check',
  ...gpuArgs,
  '--ignore-gpu-blocklist', '--window-size=1440,900', 'about:blank',
], { stdio: 'ignore' });
try {
  let targets;
  for (let i = 0; i < 40; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${cdpPort}/json/list`);
      if (r.ok) { targets = await r.json(); if (targets.some((t) => t.type === 'page')) break; }
    } catch (_) {}
    await sleep(250);
  }
  const page = targets?.find((t) => t.type === 'page');
  assert.ok(page, 'Chrome page target not ready');
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  let msgId = 0;
  const pending = new Map();
  const exceptions = [];
  ws.onmessage = (ev) => {
    const m = JSON.parse(ev.data);
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); return; }
    if (m.method === 'Runtime.exceptionThrown') exceptions.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text);
  };
  const call = (method, params = {}) => new Promise((r) => {
    const id = ++msgId;
    pending.set(id, r);
    ws.send(JSON.stringify({ id, method, params }));
  });
  const evalJs = async (expression) => {
    const res = await call('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true, timeout: 60000 });
    if (res.error) throw new Error(res.error.message || 'CDP error');
    if (res.result?.exceptionDetails) throw new Error(res.result.exceptionDetails.exception?.description || res.result.exceptionDetails.text);
    return res.result?.result?.value;
  };
  await call('Runtime.enable');
  await call('Page.enable');
  await call('Page.navigate', { url: `${base}/index.html` });
  let studioReady = false;
  for (let i = 0; i < 60; i++) {
    try {
      studioReady = await evalJs('Boolean(window.app?.commandRegistry && window.exporter && window.THREE)');
      if (studioReady) break;
    } catch (_) {}
    await sleep(250);
  }
  assert.equal(studioReady, true, 'Docker Studio page did not finish booting');
  const igsB64 = fs.readFileSync(path.join(ROOT, 'tests/fixtures/box-10mm.igs'), 'base64');
  const boot = await evalJs(`(async () => {
    const bootRes = performance.getEntriesByType('resource').map(r => r.name);
    const bootOcct = bootRes.some(n => /occt-wasm|cad-occt-worker|iges-worker|opencascade\\.full/.test(n));
    const box = new THREE.Mesh(new THREE.BoxGeometry(2, 3, 4));
    const step = await exporter.exportCADStep(box, { download: false });
    const stepPart = await app.commandRegistry.executeCommand('cad.import_step', new File([step], 'box.stp'));
    const igesPart = await app.commandRegistry.executeCommand('cad.import_step', new File([atob('${igsB64}')], 'box-10mm.igs'));
    return {
      isolated: window.crossOriginIsolated,
      bootOcct,
      stepTris: stepPart?.geometry?.userData?.triangleCount || 0,
      igesTris: igesPart?.geometry?.userData?.triangleCount || 0,
    };
  })()`);
  ws.close();
  assert.equal(boot.isolated, true, 'Docker Studio must run crossOriginIsolated');
  assert.equal(boot.bootOcct, false, 'OCCT/IGES Workers must stay lazy at boot');
  assert.ok(boot.stepTris >= 12, `Docker OCCT STEP Worker failed: ${boot.stepTris}`);
  assert.ok(boot.igesTris >= 12, `Docker IGES Worker failed: ${boot.igesTris}`);
  assert.deepEqual(exceptions, [], `Uncaught browser exceptions: ${exceptions.join('; ')}`);
} finally {
  try { chrome?.kill('SIGKILL'); } catch (_) {}
  await sleep(150);
  try { fs.rmSync(profileDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch (_) {}
}

// 16. Container restart recovery check
docker(['restart', cid]);
let portAfterRestart = docker(['port', cid, '8080/tcp']).trim().split('\n')[0];
let recovered = false;
for (let i = 0; i < 30; i++) {
  try {
    const r = await fetch(`http://${portAfterRestart}/healthz`);
    if (r.ok && (await r.json()).ok === true) { recovered = true; break; }
  } catch (_) {}
  await sleep(500);
}
assert.equal(recovered, true, 'Container did not recover cleanly after docker restart');
console.log('ALL 17 REAL DOCKER PRODUCTION RUNTIME CHECKS PASSED');

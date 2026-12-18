/**
 * Track 4.3.1A2 Reproducible Post-Build Artifact, Bundled Worker & Live Headless Chromium Smoke.
 * Run after `npm run build`:
 *   node tests/test_track431a2_dist_worker_smoke.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';
import { launchCdpBrowser } from './helpers/chrome-cdp-harness.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIST = path.join(ROOT, 'dist');
const localPython = path.join(ROOT, '.venv', 'bin', 'python');
const PYTHON_BIN = process.env.PYTHON || (fs.existsSync(localPython) ? localPython : 'python3');

function getFreePort() {
  return new Promise((res, rej) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); });
    s.on('error', rej);
  });
}

// 1. Verify built dist/ artifact (0 .map, 0 active proxy/fake models)
assert.ok(fs.existsSync(path.join(DIST, 'index.html')), 'dist/index.html missing — run `npm run build` first');
const allDistFiles = [];
(function walk(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p);
    else allDistFiles.push(p);
  }
})(DIST);
const maps = allDistFiles.filter((p) => p.endsWith('.map'));
assert.equal(maps.length, 0, `dist/ leaked .map files: ${maps.join(', ')}`);
const activeLegacyRe = /https?:\/\/[^"'\s]*motapis\.com|_callMotapisAPI|get_motapis_keys|settings-motapis-model|gpt-6-astra|deepseek-v4-flash|claude-sonnet-5/i;
for (const p of allDistFiles) {
  if (!p.endsWith('.js') && !p.endsWith('.html')) continue;
  const txt = fs.readFileSync(p, 'utf8');
  assert.equal(activeLegacyRe.test(txt), false, `dist artifact ${path.relative(ROOT, p)} contains active legacy proxy/fake model`);
}
console.log(`ok   1. dist/ scan clean (${allDistFiles.length} files, 0 .map, 0 active legacy proxy)`);

// 2. Verify esbuild-bundled Cloudflare Worker
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-a2-worker-'));
try {
  const outFile = path.join(tmpDir, 'worker.bundle.mjs');
  await esbuild.build({
    entryPoints: [path.join(ROOT, 'cloudflare/worker.js')],
    bundle: true,
    format: 'esm',
    platform: 'browser',
    outfile: outFile,
  });
  const bundled = (await import(pathToFileURL(outFile).href)).default;
  const env = {
    ENVIRONMENT: 'staging',
    COST_AI_CHAT: '0',
    OPENAI_API_KEY: 'sk-bundled-sentinel-123456',
    AI_RATE_LIMIT_PER_MIN: '100',
    ASSETS: { fetch: async () => new Response('not found', { status: 404 }) },
  };
  const cfgResp = await bundled.fetch(new Request('https://hunger.example/api/config'), env);
  assert.equal(cfgResp.status, 200);
  const cfgText = await cfgResp.text();
  assert.equal(cfgText.includes('sk-bundled-sentinel-123456'), false, 'Bundled worker leaked secret in /api/config');
  const cfgJson = JSON.parse(cfgText);
  assert.equal(cfgJson.providers?.motapis, undefined);
  assert.equal(cfgJson.providers?.anthropic?.available, true);
  assert.equal(cfgJson.providers?.anthropic?.serverKeysAvailable, false);
  assert.equal(cfgJson.providers?.openai?.available, true);
  const badResp = await bundled.fetch(new Request('https://hunger.example/api/ai/chat', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ provider: 'motapis', messages: [{ role: 'user', content: 'hi' }] }),
  }), env);
  assert.equal(badResp.status, 400);
  // Also verify 200 JSON secret redaction in bundled worker
  const origFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({ error: { message: 'bad sk-bundled-sentinel-123456' } }), {
    status: 200, headers: { 'Content-Type': 'application/json' },
  });
  try {
    const redResp = await bundled.fetch(new Request('https://hunger.example/api/ai/chat', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ provider: 'openai', messages: [{ role: 'user', content: 'hi' }] }),
    }), env);
    assert.equal(redResp.status, 200);
    const redTxt = await redResp.text();
    assert.equal(redTxt.includes('sk-bundled-sentinel-123456'), false, 'Bundled worker leaked secret in 200 JSON');

    // Verify bundled Worker native Anthropic /v1/messages + cross-event SSE secret redaction
    const antSentinel = 'sk-ant-api03-BundledSmokeKey987654';
    const envAnt = { ...env, ANTHROPIC_API_KEY: antSentinel };
    const antCfg = await (await bundled.fetch(new Request('https://hunger.example/api/config'), envAnt)).json();
    assert.equal(antCfg.providers?.anthropic?.available, true);
    assert.equal(antCfg.providers?.anthropic?.serverKeysAvailable, true);
    let antCall = null;
    globalThis.fetch = async (u, init) => {
      antCall = { url: String(u), headers: init?.headers || {}, body: JSON.parse(String(init?.body || '{}')) };
      const enc = new TextEncoder();
      const s = new ReadableStream({
        start(ctrl) {
          ctrl.enqueue(enc.encode('event: message_start\ndata: {"type":"message_start","message":{"id":"m_smoke","model":"claude-sonnet-4-6"}}\n\n'));
          ctrl.enqueue(enc.encode('event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n'));
          ctrl.enqueue(enc.encode(`event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Key: ' + antSentinel.slice(0, 7) } })}\n\n`));
          ctrl.enqueue(enc.encode(`event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: antSentinel.slice(7) + ' ok' } })}\n\n`));
          ctrl.enqueue(enc.encode('event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n'));
          ctrl.enqueue(enc.encode('event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"}}\n\n'));
          ctrl.enqueue(enc.encode('event: message_stop\ndata: {"type":"message_stop"}\n\n'));
          ctrl.close();
        },
      });
      return new Response(s, { status: 200, headers: { 'Content-Type': 'text/event-stream; charset=utf-8' } });
    };
    const antResp = await bundled.fetch(new Request('https://hunger.example/api/ai/chat', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ provider: 'anthropic', model: 'claude-sonnet-4-6', stream: true, messages: [{ role: 'user', content: 'hi' }] }),
    }), envAnt);
    assert.equal(antResp.status, 200);
    const antRaw = await antResp.text();
    assert.equal(antCall?.url, 'https://api.anthropic.com/v1/messages');
    assert.equal(antCall?.headers['x-api-key'], antSentinel);
    assert.equal(antCall?.headers['anthropic-version'], '2023-06-01');
    assert.equal(antCall?.headers.Authorization, undefined);
    assert.equal(antRaw.includes(antSentinel), false, 'Bundled worker leaked Anthropic secret in raw SSE');
    assert.equal(antRaw.includes('BundledSmokeKey987654'), false, 'Bundled worker leaked Anthropic secret tail in raw SSE');
    const decodedAnt = antRaw.split('\n').filter((l) => l.startsWith('data:')).map((l) => {
      try { return JSON.parse(l.slice(5))?.delta?.text || ''; } catch (_) { return ''; }
    }).join('');
    assert.equal(decodedAnt.includes('BundledSmokeKey987654'), false, 'Bundled worker leaked Anthropic secret after cross-event join');
    assert.ok(decodedAnt.includes('[REDACTED]'), 'Bundled worker must redact split Anthropic secret');
  } finally { globalThis.fetch = origFetch; }
  console.log('ok   2. Bundled Cloudflare Worker (esbuild) config, deny, Anthropic SSE & cross-event redaction PASS');
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

// 3. Verify live Headless Chromium UI / BYOK / Logout / Vision against `server.py --dist`
const port = await getFreePort();
const wsPort = await getFreePort();
const srv = spawn(PYTHON_BIN, ['server.py', '--dist', '--port', String(port), '--ws-port', String(wsPort)], { cwd: ROOT, stdio: 'ignore' });
let browser = null;
try {
  for (let i = 0; i < 40; i += 1) {
    try { const r = await fetch(`http://127.0.0.1:${port}/api/config`); if (r.ok) break; } catch (_) {}
    await new Promise((r) => setTimeout(r, 200));
  }
  const cfg = await (await fetch(`http://127.0.0.1:${port}/api/config`)).json();
  assert.equal(cfg.providers?.motapis, undefined);
  assert.equal(cfg.providers?.gemini?.available, true);
  assert.equal(cfg.providers?.openai?.available, true);
  assert.equal(cfg.providers?.anthropic?.available, true);
  assert.equal(cfg.providers?.anthropic?.serverKeysAvailable, false);

  browser = await launchCdpBrowser({ webgpu: false, prefix: 'wbs-a2-dist-smoke-' });
  await browser.navigate(`http://127.0.0.1:${port}/?studio=1`, 1500);
  const res = await browser.evalAsync(`(async () => {
    const wait = (ms) => new Promise(r => setTimeout(r, ms));
    for (let i = 0; i < 80; i++) {
      if (window.aiCopilot && document.getElementById('ai-settings-modal')) break;
      await wait(150);
    }
    const copilot = window.aiCopilot;
    if (!copilot) throw new Error('window.aiCopilot not mounted');
    const sentinel = 'sk-smoke-' + Math.random().toString(36).slice(2, 10);
    const unsaved = 'sk-unsaved-' + Math.random().toString(36).slice(2, 10);

    copilot.openSettings();
    const selProv = document.getElementById('settings-provider');
    const selOpenAiModel = document.getElementById('settings-openai-model');
    const inpByok = document.getElementById('settings-byok-key');
    const grpByok = document.getElementById('group-byok-key');
    const chkFailover = document.getElementById('settings-allow-failover');
    const btnSave = document.getElementById('settings-save');
    const provValues = [...selProv.options].map(o => ({ v: o.value, disabled: o.disabled }));
    const defaultFailover = chkFailover.checked;

    selProv.value = 'openai';
    selProv.dispatchEvent(new Event('change'));
    selOpenAiModel.value = 'gpt-4.1-mini';
    inpByok.value = sentinel;
    btnSave.click();

    const rawLs = localStorage.getItem('blender_ai_copilot_settings') || '';
    const lsParsed = JSON.parse(rawLs);
    const lsContainsSentinel = rawLs.includes(sentinel);
    const ssKeysAfterSave = Object.keys(sessionStorage).filter(k => k.startsWith('wbs_ai_byok_'));

    copilot.openSettings();
    const prefillAfterReopen = inpByok.value;

    inpByok.value = unsaved;
    selProv.value = 'gemini';
    selProv.dispatchEvent(new Event('change'));
    const draftAfterSwitch = inpByok.value;

    const customOpt = [...selProv.options].find(o => o.value === 'custom');
    const customDisabled = customOpt ? customOpt.disabled : true;
    if (customOpt) { customOpt.disabled = false; selProv.value = 'custom'; selProv.dispatchEvent(new Event('change')); }
    const byokHiddenForCustom = grpByok ? (grpByok.style.display === 'none') : false;

    if (window.cloudClient && typeof window.cloudClient.logout === 'function') await window.cloudClient.logout();
    else copilot.invalidateByokSession();
    const ssKeysAfterLogout = Object.keys(sessionStorage).filter(k => k.startsWith('wbs_ai_byok_'));
    const byokAfterLogout = copilot._getByokKey('openai');

    // Anthropic UI selection, session BYOK, live native Anthropic SSE streaming & logout revocation
    const antSentinel = 'sk-ant-smoke-' + Math.random().toString(36).slice(2, 12);
    copilot.openSettings();
    const selAntModel = document.getElementById('settings-anthropic-model');
    const grpAntModel = document.getElementById('group-anthropic-model');
    selProv.value = 'anthropic';
    selProv.dispatchEvent(new Event('change'));
    const antGroupVisible = grpAntModel ? (grpAntModel.style.display !== 'none') : false;
    selAntModel.value = 'claude-haiku-4-5-20251001';
    inpByok.value = antSentinel;
    btnSave.click();
    const rawLsAnt = localStorage.getItem('blender_ai_copilot_settings') || '';
    const lsAntParsed = JSON.parse(rawLsAnt);
    const lsAntLeaked = rawLsAnt.includes(antSentinel);
    const antByokSaved = copilot._getByokKey('anthropic') === antSentinel;

    let antReqMeta = null;
    const origFetchAnt = window.fetch;
    window.fetch = function(u, init) {
      if (String(u).includes('/api/ai/chat') || String(u).includes('/api/cloud/ai/chat')) {
        antReqMeta = { body: JSON.parse(String(init?.body || '{}')), hasKey: Boolean(init?.headers?.['X-AI-Provider-Key']) };
        const enc = new TextEncoder();
        const stream = new ReadableStream({
          start(ctrl) {
            ctrl.enqueue(enc.encode('event: message_start\\ndata: {"type":"message_start","message":{"id":"m_ui","model":"claude-haiku-4-5-20251001"}}\\n\\n'));
            ctrl.enqueue(enc.encode('event: content_block_start\\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\\n\\n'));
            ctrl.enqueue(enc.encode('event: content_block_delta\\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Anthropic UI SSE OK"}}\\n\\n'));
            ctrl.enqueue(enc.encode('event: content_block_stop\\ndata: {"type":"content_block_stop","index":0}\\n\\n'));
            ctrl.enqueue(enc.encode('event: message_delta\\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"}}\\n\\n'));
            ctrl.enqueue(enc.encode('event: message_stop\\ndata: {"type":"message_stop"}\\n\\n'));
            ctrl.close();
          },
        });
        return Promise.resolve(new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream; charset=utf-8' } }));
      }
      return origFetchAnt.apply(this, arguments);
    };
    let antChatRes;
    try { antChatRes = await copilot.sendPrompt('Giải thích ngắn về PBR'); }
    finally { window.fetch = origFetchAnt; }
    if (window.cloudClient && typeof window.cloudClient.logout === 'function') await window.cloudClient.logout();
    else copilot.invalidateByokSession();
    const antByokAfterLogout = copilot._getByokKey('anthropic');

    copilot.settings.provider = 'gemini';
    copilot.settings.geminiModel = 'gemma-4-31b-it';
    let aiFetchCount = 0;
    const origFetch = window.fetch;
    window.fetch = function(u) {
      if (String(u).includes('/api/ai/chat') || String(u).includes('/api/cloud/ai/chat')) aiFetchCount++;
      return origFetch.apply(this, arguments);
    };
    copilot.attachedImages = [{
      id: 'img_smoke_1', name: 't.png', type: 'image/png', size: 68,
      dataUrl: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    }];
    let visionRes;
    try { visionRes = await copilot.sendPrompt('Describe this'); }
    finally { window.fetch = origFetch; copilot.attachedImages = []; }

    return {
      provValues, defaultFailover, savedProvider: lsParsed.provider, savedOpenAiModel: lsParsed.openAiModel,
      lsContainsSentinel, ssKeysAfterSaveCount: ssKeysAfterSave.length, prefillAfterReopen, draftAfterSwitch,
      customDisabled, byokHiddenForCustom, ssKeysAfterLogoutCount: ssKeysAfterLogout.length, byokAfterLogout,
      antGroupVisible, savedAntProvider: lsAntParsed.provider, savedAntModel: lsAntParsed.anthropicModel,
      lsAntLeaked, antByokSaved, antReqMeta, antChatOk: antChatRes?.ok, antChatExpl: antChatRes?.explanation, antByokAfterLogout,
      visionOk: visionRes?.ok, visionFetchCount: aiFetchCount,
    };
  })()`);

  assert.equal(res.provValues.some((p) => p.v === 'motapis'), false);
  assert.equal(res.provValues.find((p) => p.v === 'gemini')?.disabled, false);
  assert.equal(res.provValues.find((p) => p.v === 'openai')?.disabled, false);
  assert.equal(res.provValues.find((p) => p.v === 'anthropic')?.disabled, false);
  assert.equal(res.defaultFailover, false);
  assert.equal(res.savedProvider, 'openai');
  assert.equal(res.savedOpenAiModel, 'gpt-4.1-mini');
  assert.equal(res.lsContainsSentinel, false);
  assert.equal(res.ssKeysAfterSaveCount, 1);
  assert.equal(res.prefillAfterReopen, '');
  assert.equal(res.draftAfterSwitch, '');
  assert.equal(res.customDisabled, true);
  assert.equal(res.byokHiddenForCustom, true);
  assert.equal(res.ssKeysAfterLogoutCount, 0);
  assert.equal(res.byokAfterLogout, '');
  assert.equal(res.antGroupVisible, true);
  assert.equal(res.savedAntProvider, 'anthropic');
  assert.equal(res.savedAntModel, 'claude-haiku-4-5-20251001');
  assert.equal(res.lsAntLeaked, false);
  assert.equal(res.antByokSaved, true);
  assert.equal(res.antReqMeta?.body?.provider, 'anthropic');
  assert.equal(res.antReqMeta?.body?.model, 'claude-haiku-4-5-20251001');
  assert.equal(res.antReqMeta?.body?.stream, true);
  assert.equal(res.antReqMeta?.hasKey, true);
  assert.equal(res.antChatOk, true);
  assert.equal(res.antChatExpl, 'Anthropic UI SSE OK');
  assert.equal(res.antByokAfterLogout, '');
  assert.equal(res.visionOk, false);
  assert.equal(res.visionFetchCount, 0);
  assert.equal(browser.pageErrors.length, 0, `pageErrors: ${browser.pageErrors.join('; ')}`);
  console.log('ok   3. Live Headless Chromium dist/ A2 UI/BYOK/Logout/Vision smoke PASS (0 pageErrors)');
  console.log('\nPASS: Track 4.3.1A2 dist + bundled Worker + Chromium smoke (3/3)');
} finally {
  if (browser) await browser.close();
  srv.kill('SIGTERM');
}

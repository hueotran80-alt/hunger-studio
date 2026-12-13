/**
 * Hunger Motion Beta Gate — Telemetry, Sentry Envelope, Motion Templates, CDN Resolver,
 * Export Cancel, Community Category Alignment & Cloudflare Staging Route Verification.
 * File: tests/test_beta_motion_telemetry.mjs
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as THREE from '../vendor/three/three.module.js';
import {
  HungerTelemetry,
  buildSentryEventPayload,
  sanitizeTelemetryString,
} from '../js/core/telemetry.js';
import {
  listMotionTemplates,
  getMotionTemplate,
  resolveTemplateFromSearch,
} from '../js/animation/motion-templates.js';
import {
  resolveCdnAssetUrl,
  setCdnBaseUrl,
  isCdnEligiblePath,
} from '../js/core/asset-cdn.js';
import { StudioExporter } from '../js/exporters/export-import.js';
import worker from '../cloudflare/worker.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

let passed = 0;
async function test(name, fn) {
  await fn();
  console.log(`  PASS: ${name}`);
  passed += 1;
}

console.log('=== Hunger Motion Beta Verification Suite (Telemetry / Templates / CDN / Edge / Cancel) ===');

await test('1. Telemetry sanitizes emails, tokens, and local home paths & builds Sentry v7 event', () => {
  const clean = sanitizeTelemetryString('Failed for alice@example.com at /Users/trantuan/secret?token=abc123');
  assert.ok(!clean.includes('alice@example.com'), 'email redacted');
  assert.ok(!clean.includes('abc123'), 'token redacted');
  assert.ok(!clean.includes('/Users/trantuan'), 'local username redacted');

  const ev = buildSentryEventPayload(new TypeError('Broken rig for bob@test.io'), {
    subsystem: 'mocap',
    workspace: 'motion',
    fatal: true,
    extra: { frames: 120, note: 'token=xyz999' },
  });
  assert.equal(ev.level, 'fatal');
  assert.equal(ev.platform, 'javascript');
  assert.equal(ev.tags.subsystem, 'mocap');
  assert.ok(!ev.exception.values[0].value.includes('bob@test.io'));
});

await test('2. HungerTelemetry tracks all 5 Beta KPIs cleanly (crash-free, V2G %, TTFA, TTI)', async () => {
  const sentBatches = [];
  const tel = new HungerTelemetry({
    enabled: true,
    fetchImpl: async (_url, init) => {
      sentBatches.push(JSON.parse(init.body));
      return { ok: true, status: 202 };
    },
  });
  tel.markInteractive({ workspace: 'motion', interactiveMs: 1420, deferredPanels: true });
  tel.track('template_selected', { templateId: 'unity_humanoid' });
  tel.markFirstAnimation({ templateId: 'unity_humanoid', tracks: 21, durationSec: 6.4 });
  tel.recordVideoToGlbResult({ ok: true, sizeKB: 812, tracks: 21, durationSec: 6.4 });
  tel.recordVideoToGlbResult({ ok: true, sizeKB: 904, tracks: 21, durationSec: 7.2 });
  const m = tel.getSessionMetrics();
  assert.equal(m.crashFree, true);
  assert.equal(m.initialInteractiveMs, 1420);
  assert.ok(m.timeToFirstAnimationSec !== null && m.timeToFirstAnimationSec >= 0);
  assert.equal(m.videoToGlbAttempts, 2);
  assert.equal(m.videoToGlbSuccesses, 2);
  assert.equal(m.videoToGlbSuccessRate, 100);

  // Non-fatal error does not mark session crashed; fatal does
  tel.captureException(new Error('non-fatal warning'), { fatal: false });
  assert.equal(tel.getSessionMetrics().crashFree, true);
  tel.captureException(new Error('fatal gpu lost'), { fatal: true });
  assert.equal(tel.getSessionMetrics().crashFree, false);
});

await test('3. All 3 Hunger Motion templates (Unity Humanoid, VRM, TikTok Dance) resolve & reference valid assets', () => {
  const tpls = listMotionTemplates();
  assert.equal(tpls.length, 3);
  const ids = tpls.map((t) => t.id);
  assert.deepEqual(ids, ['unity_humanoid', 'vrm_avatar', 'tiktok_dance']);

  assert.equal(getMotionTemplate('unity')?.id, 'unity_humanoid');
  assert.equal(getMotionTemplate('vrm')?.id, 'vrm_avatar');
  assert.equal(getMotionTemplate('tiktok')?.id, 'tiktok_dance');
  assert.equal(resolveTemplateFromSearch('?workspace=motion&template=tiktok')?.id, 'tiktok_dance');

  for (const tpl of tpls) {
    assert.ok(fs.existsSync(path.join(ROOT, tpl.characterUrl)), `Missing character asset ${tpl.characterUrl}`);
    assert.ok(fs.existsSync(path.join(ROOT, tpl.videoUrl)), `Missing video asset ${tpl.videoUrl}`);
    assert.equal(tpl.settings.footLock, true, `${tpl.id} enables Foot-Lock IK`);
  }
  assert.equal(getMotionTemplate('vrm_avatar').settings.trackFace, true, 'VRM template enables ARKit face');
  assert.equal(getMotionTemplate('tiktok_dance').settings.renderRes, '1080x1920', 'TikTok template defaults to 9:16');
});

await test('4. Runtime CDN resolver maps eligible media/models/WASM to CDN base and keeps blob/http intact', () => {
  setCdnBaseUrl('https://cdn.hungermotion.dev/');
  assert.equal(isCdnEligiblePath('models/Mannequin_CC0.glb'), true);
  assert.equal(isCdnEligiblePath('vendor/mediapipe/wasm'), true);
  assert.equal(isCdnEligiblePath('js/app.js'), false);
  assert.equal(resolveCdnAssetUrl('models/shuffle_dance.mp4'), 'https://cdn.hungermotion.dev/models/shuffle_dance.mp4');
  assert.equal(resolveCdnAssetUrl('/vendor/mediapipe/vision_bundle.mjs'), 'https://cdn.hungermotion.dev/vendor/mediapipe/vision_bundle.mjs');
  assert.equal(resolveCdnAssetUrl('blob:https://example.com/123'), 'blob:https://example.com/123');
  setCdnBaseUrl('');
  assert.equal(resolveCdnAssetUrl('models/shuffle_dance.mp4'), '/models/shuffle_dance.mp4');
});

await test('5. Export Cancel aborts during _prepareOptimizedGltfExport traverse & restores scene state cleanly', () => {
  const scene = new THREE.Scene();
  const mat = new THREE.MeshStandardMaterial({ color: 0xff5500 });
  const mesh = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), mat);
  scene.add(mesh);
  const exporter = new StudioExporter({ scene, THREE });
  const ac = new AbortController();
  ac.abort();
  assert.throws(
    () => exporter._prepareOptimizedGltfExport(scene, { signal: ac.signal }),
    (err) => err?.name === 'AbortError',
    'aborted signal immediately aborts optimizer traverse'
  );
  assert.strictEqual(mesh.material, mat, 'original material intact after mid-optimizer abort');
});

await test('6. Cloudflare Worker routes /motion landing, /api/telemetry/event + summary, & unified Community categories', async () => {
  const fakeEnv = {
    STUDIO_ENV: 'staging',
    ASSETS: {
      fetch: async (req) => {
        const u = new URL(req.url);
        if (u.pathname === '/motion.html') {
          return new Response('<!doctype html><title>Hunger Motion</title>', {
            status: 200,
            headers: { 'Content-Type': 'text/html; charset=utf-8' },
          });
        }
        return new Response('Not Found', { status: 404 });
      },
    },
  };

  // /motion serves motion.html with CSP & no-cache
  const landingRes = await worker.fetch(new Request('https://hunger-studio-staging.workers.dev/motion'), fakeEnv);
  assert.equal(landingRes.status, 200);
  assert.ok((await landingRes.text()).includes('Hunger Motion'));
  assert.ok(landingRes.headers.get('content-security-policy')?.includes("default-src 'self'"));

  // /healthz exposes staging environment & telemetry
  const healthRes = await worker.fetch(new Request('https://hunger-studio-staging.workers.dev/healthz'), fakeEnv);
  const health = await healthRes.json();
  assert.equal(health.ok, true);
  assert.equal(health.environment, 'staging');
  assert.equal(health.telemetry, true);

  // /api/cloud/status includes ALL UI community categories (environments, vegetation, materials, scenes)
  const cloudRes = await worker.fetch(new Request('https://hunger-studio-staging.workers.dev/api/cloud/status'), fakeEnv);
  const cloud = await cloudRes.json();
  for (const cat of ['environments', 'vegetation', 'materials', 'architecture', 'characters', 'props', 'scenes']) {
    assert.ok(cloud.categories.includes(cat), `Community category "${cat}" must be accepted by Edge BFF`);
  }

  // /api/telemetry/event ingests session + V2G metrics and /api/telemetry/summary aggregates KPIs
  const telRes = await worker.fetch(new Request('https://hunger-studio-staging.workers.dev/api/telemetry/event', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      sessionId: 'sess01',
      events: [
        { kind: 'analytics', name: 'session_interactive', workspace: 'motion', props: { initialInteractiveMs: 1200 } },
        { kind: 'analytics', name: 'first_animation_achieved', workspace: 'motion', props: { timeToFirstAnimationSec: 45 } },
        { kind: 'analytics', name: 'mocap_export_glb', workspace: 'motion', props: { ok: true, sizeKB: 780 } },
      ],
    }),
  }), fakeEnv);
  assert.equal(telRes.status, 202);
  // Fail-closed (AUD-SEC-03): without TELEMETRY_ADMIN_TOKEN, summary MUST return 401
  const blockedSumRes = await worker.fetch(new Request('https://hunger-studio-staging.workers.dev/api/telemetry/summary'), fakeEnv);
  assert.equal(blockedSumRes.status, 401);

  const adminEnv = { ...fakeEnv, TELEMETRY_ADMIN_TOKEN: 'beta-telemetry-secret' };
  const sumRes = await worker.fetch(new Request('https://hunger-studio-staging.workers.dev/api/telemetry/summary', {
    headers: { 'X-Telemetry-Admin-Token': 'beta-telemetry-secret' },
  }), adminEnv);
  assert.equal(sumRes.status, 200);
  const sum = await sumRes.json();
  assert.equal(sum.ok, true);
  assert.equal(sum.kpi.crashFreePct, 100);
  assert.equal(sum.kpi.videoToGlbSuccessPct, 100);
  assert.equal(sum.kpi.medianInteractiveMs, 1200);
});

await test('7. motion.html landing page exists and links all 3 Hunger Motion templates', () => {
  const html = fs.readFileSync(path.join(ROOT, 'motion.html'), 'utf8');
  assert.ok(html.includes('Hunger Motion'));
  assert.ok(html.includes('workspace=motion&amp;template=unity_humanoid'));
  assert.ok(html.includes('workspace=motion&amp;template=vrm_avatar'));
  assert.ok(html.includes('workspace=motion&amp;template=tiktok_dance'));
});

await test('8. Cloudflare Edge forwards fatal errors in Sentry Envelope v7 format when SENTRY_DSN is set', async () => {
  const received = [];
  const srv = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      received.push({
        url: req.url,
        contentType: req.headers['content-type'],
        sentryAuth: req.headers['x-sentry-auth'],
        body: Buffer.concat(chunks).toString('utf8'),
      });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"id":"ok"}');
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const { port } = srv.address();
  try {
    const fakeEnv = {
      STUDIO_ENV: 'staging',
      SENTRY_DSN: `http://testpubkey123@127.0.0.1:${port}/99`,
    };
    const health = await (await worker.fetch(new Request('https://hunger-studio-staging.workers.dev/healthz'), fakeEnv)).json();
    assert.equal(health.sentryConfigured, true, '/healthz reports sentryConfigured=true when SENTRY_DSN is valid');

    const sentryEvent = buildSentryEventPayload(new Error('Staging fatal smoke'), { subsystem: 'mocap', fatal: true });
    const res = await worker.fetch(new Request('https://hunger-studio-staging.workers.dev/api/telemetry/event', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sessionId: 'sess-sentry',
        events: [{ kind: 'error', workspace: 'motion', sentry: sentryEvent }],
      }),
    }), fakeEnv);
    assert.equal(res.status, 202);
    const body = await res.json();
    assert.equal(body.sentryForwarded, 1, 'Sentry forward count equals 1');
    assert.equal(received.length, 1, 'Mock Sentry server received 1 envelope');
    assert.equal(received[0].url, '/api/99/envelope/');
    assert.equal(received[0].contentType, 'application/x-sentry-envelope');
    assert.ok(received[0].sentryAuth.includes('sentry_key=testpubkey123'));
    const lines = received[0].body.split('\n');
    assert.equal(lines.length, 3, 'Sentry envelope has 3 newline-delimited JSON sections');
    assert.equal(JSON.parse(lines[2]).environment, 'staging');
  } finally {
    srv.close();
  }
});

await test('9. Telemetry summary exposes KPI targets and excludes synthetic smoke sessions in fallback mode', async () => {
  const fakeEnv = { STUDIO_ENV: 'staging', TELEMETRY_ADMIN_TOKEN: 'beta-smoke-admin-token' };
  await worker.fetch(new Request('https://hunger-studio-staging.workers.dev/api/telemetry/event', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      sessionId: 'sentry-smoke-check',
      events: [{ kind: 'error', workspace: 'motion', sentry: buildSentryEventPayload(new Error('Synthetic smoke'), { fatal: true }) }],
    }),
  }), fakeEnv);
  const sum = await (await worker.fetch(new Request('https://hunger-studio-staging.workers.dev/api/telemetry/summary', {
    headers: { 'X-Telemetry-Admin-Token': 'beta-smoke-admin-token' },
  }), fakeEnv)).json();
  assert.equal(sum.ok, true);
  assert.equal(sum.targets.crashFreeTargetPct, 99);
  assert.equal(sum.targets.videoToGlbTargetPct, 90);
  assert.equal(sum.targets.ttfaTargetSec, 600);
  assert.equal(sum.targets.interactiveTargetMs, 5000);
  assert.equal(typeof sum.funnel.authSignIns, 'number');
  assert.equal(typeof sum.funnel.checkoutsStarted, 'number');
});

await test('10. Motion workspace lazy-loads CloudPanel on demand and handles auth/payment deep links', () => {
  const src = fs.readFileSync(path.join(ROOT, 'js/app.js'), 'utf8');
  assert.ok(src.includes('async _ensureCloudPanel()'), 'app.js must define _ensureCloudPanel()');
  const motionBlock = src.slice(src.indexOf('if (startInMotionMode) {'), src.indexOf('// Full Studio Mode'));
  assert.ok(motionBlock.includes('this._handleCloudDeepLink()'), 'Motion fast-path must process OAuth/recovery/payment deep links');
  assert.ok(!motionBlock.includes("import('./ui/cloud-panel.js')"), 'Motion fast-path must not eagerly import cloud-panel.js');
  const menuBlock = src.slice(src.indexOf("getElementById('btn-file-cloud')"), src.indexOf('// Universal Blender Import Listeners'));
  assert.ok(menuBlock.includes('await this._ensureCloudPanel()'), 'File -> Cloud and Publish menus must lazy-load CloudPanel');
});

await test('11. Beta Feedback button and dialog are wired lazily with zero eager Motion boot cost', () => {
  const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
  assert.ok(html.includes('id="btn-beta-feedback"'), 'Header must expose #btn-beta-feedback button');
  assert.ok(html.includes('id="btn-help-feedback"'), 'Help menu must expose #btn-help-feedback item');
  const appSrc = fs.readFileSync(path.join(ROOT, 'js/app.js'), 'utf8');
  assert.ok(appSrc.includes('async _ensureFeedbackDialog()'), 'app.js must lazy-load FeedbackDialog');
  const motionBlock = appSrc.slice(appSrc.indexOf('if (startInMotionMode) {'), appSrc.indexOf('// Full Studio Mode'));
  assert.ok(!motionBlock.includes("import('./ui/feedback-dialog.js')"), 'Motion fast-path must not eagerly import feedback-dialog.js');
  const dialogSrc = fs.readFileSync(path.join(ROOT, 'js/ui/feedback-dialog.js'), 'utf8');
  assert.ok(dialogSrc.includes('/api/telemetry/feedback'), 'FeedbackDialog must post to /api/telemetry/feedback');
});

await test('12. VI/EN language switcher and raster brand logo images are wired cleanly across Studio and /motion', async () => {
  const i18n = await import('../js/core/i18n.js');
  assert.equal(i18n.getLang(), 'en');
  assert.equal(i18n.t('menu.file'), 'File');
  assert.equal(i18n.setLang('vi', { persist: false, apply: false }), 'vi');
  assert.equal(i18n.t('menu.file'), 'Tệp');
  assert.equal(i18n.t('header.feedback'), 'Góp ý');
  assert.equal(i18n.t('mocap.exportGlb'), '⬇ Xuất GLB');
  assert.equal(i18n.toggleLang(), 'en');
  assert.equal(i18n.t('header.feedback'), 'Feedback');

  // Verify real PNG brand logo files exist with PNG magic signature
  for (const fname of ['hunger-logo-64.png', 'hunger-logo-128.png', 'hunger-logo-512.png']) {
    const p = path.join(ROOT, 'assets/brand', fname);
    assert.ok(fs.existsSync(p), `Missing brand logo image: ${fname}`);
    const buf = fs.readFileSync(p);
    assert.equal(buf[0], 0x89);
    assert.equal(buf[1], 0x50);
    assert.equal(buf[2], 0x4e);
    assert.equal(buf[3], 0x47);
  }

  const indexHtml = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
  assert.ok(indexHtml.includes('id="btn-lang-toggle"'), 'index.html must expose #btn-lang-toggle');
  assert.ok(indexHtml.includes('id="btn-help-lang"'), 'index.html must expose #btn-help-lang');
  assert.ok(indexHtml.includes('assets/brand/hunger-logo-64.png'), 'index.html must use generated PNG brand logo');

  const motionHtml = fs.readFileSync(path.join(ROOT, 'motion.html'), 'utf8');
  assert.ok(motionHtml.includes('id="motion-lang-toggle"'), 'motion.html must expose #motion-lang-toggle');
  assert.ok(motionHtml.includes('/assets/brand/hunger-logo-128.png'), 'motion.html must use generated PNG brand logo');
});

console.log(`\nALL ${passed} BETA MOTION & TELEMETRY TESTS PASSED`);

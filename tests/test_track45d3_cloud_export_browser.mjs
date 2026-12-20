#!/usr/bin/env node
/**
 * Track 4.5D-3 Real Headless Chromium E2E Gate (wired into `npm run test:browser` & CI).
 * Verifies:
 *  1. Real app wiring (`CommandRegistry.runExporter` + `StudioExporter` + `CloudClient` + `window.agent`).
 *  2. Multi-format exports: GLB meshopt, STL ASCII, USDZ 64-byte aligned, 3MF OPC XML,
 *     WBS manifest.json + blobs/<ref> round-trip, and REAL OCCT Worker STEP export + re-import.
 *  3. Loopback Cloud BFF: private-by-default upload (`public: false`), owner-only `/download` (200 vs 401),
 *     mid-flight abort preserving `outcomeUnknown: true`.
 *  4. Embed policy + REAL `embed.html` iframe loading a same-origin hosted GLB (`studio-embed:loaded`).
 */
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { launchCdpBrowser, startStaticTestServer } from './helpers/chrome-cdp-harness.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const TEST_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <title>Track 4.5D-3 Cloud, Embed & Export Browser Test</title>
  <script type="importmap">
  {
    "imports": {
      "three": "./vendor/three/three.module.js",
      "three/webgpu": "./vendor/three/three.webgpu.js",
      "three/tsl": "./vendor/three/three.tsl.js",
      "three/addons/": "./vendor/three/addons/",
      "@pixiv/three-vrm": "./vendor/three-vrm/three-vrm.module.js",
      "@pixiv/three-vrm/nodes": "./vendor/three-vrm/three-vrm-nodes.module.js",
      "three-mesh-bvh": "./vendor/three-mesh-bvh/index.module.js",
      "three-bvh-csg": "./vendor/three-bvh-csg/index.module.js",
      "three/examples/jsm/": "./vendor/three/addons/",
      "rapier": "./vendor/rapier/rapier.mjs",
      "mp4-muxer": "./vendor/mp4-muxer/mp4-muxer.mjs",
      "manifold-3d": "./vendor/manifold-3d/manifold.js",
      "@nasedkinpv/opensubdiv-wasm": "./vendor/opensubdiv/opensubdiv.mjs",
      "xatlas-wasm": "./vendor/xatlas/index.mjs",
      "meshoptimizer": "./vendor/meshoptimizer/index.js",
      "meshoptimizer/decoder": "./vendor/meshoptimizer/meshopt_decoder.mjs",
      "meshoptimizer/encoder": "./vendor/meshoptimizer/meshopt_encoder.js",
      "meshoptimizer/simplifier": "./vendor/meshoptimizer/meshopt_simplifier.js",
      "@gltf-transform/core": "./vendor/gltf-transform/core.mjs",
      "@gltf-transform/extensions": "./vendor/gltf-transform/extensions.mjs",
      "@gltf-transform/functions": "./vendor/gltf-transform/functions.mjs"
    }
  }
  </script>
</head>
<body>
  <canvas id="gl" width="160" height="120"></canvas>
  <script type="module">
    import * as THREE from 'three';
    import { unzipSync, strFromU8 } from './vendor/three/addons/libs/fflate.module.js';
    import { SceneManager } from './js/core/scene-manager.js';
    import { CommandRegistry } from './js/core/command-registry.js';
    import { StudioExporter } from './js/exporters/export-import.js';
    import { registerCoreExporters } from './js/exporters/export-pipeline.js';
    import { CloudClient } from './js/cloud/cloud-client.js';
    import { createAgent } from './js/agent/agent-api.js';
    import { syncAgentToolsToRegistry } from './js/agent/agent-registry-sync.js';
    import { importStepToGeometry } from './js/core/cad-occt-client.js';
    import { validateExportArtifact } from './js/exporters/export-lifecycle.js';

    try {
      const canvas = document.getElementById('gl');
      const renderer = new THREE.WebGLRenderer({ canvas, antialias: false });
      const scene = new THREE.Scene();
      const camera = new THREE.PerspectiveCamera(50, 160 / 120, 0.1, 100);
      const sm = new SceneManager(scene);
      const box = new THREE.Mesh(new THREE.BoxGeometry(2, 2, 2), new THREE.MeshStandardMaterial({ color: 0x3b82f6 }));
      box.name = 'ExportBox';
      box.position.set(1, 1, 0);
      sm.addObject(box, sm.rootContainer, false, false);

      const engine = { renderer, scene, camera, sceneManager: sm, controls: { enabled: true }, lights: {}, requestRender() {} };
      const exporter = new StudioExporter({ scene, sceneManager: sm, engine });
      const registry = new CommandRegistry({ sceneManager: sm });
      registerCoreExporters(registry, { getExporter: () => exporter, getSceneManager: () => sm });
      const cloud = new CloudClient({ origin: window.location.origin });
      cloud._session = { provider: 'local', accessToken: 'tok_owner_A', expiresAt: Date.now() + 3600_000, user: { id: 'ownerA', email: 'a@test' } };
      const app = { sceneManager: sm, engine, exporter, commandRegistry: registry, cloud, currentShadingMode: 'solid' };
      const agent = await createAgent(app);
      registry.setRuntime({ txManager: agent._tx, agent });
      const synced = await syncAgentToolsToRegistry({ commandRegistry: registry, sceneManager: sm, agent });

      window.__run45D3 = async () => {
        // 1. Multi-format exports through CommandRegistry.runExporter
        const glb = await registry.invokeTool('export.model', [{ format: 'glb', compression: 'meshopt', includeBase64: true }], { enforcePolicy: true });
        if (!glb.ok) throw new Error('glb failed: ' + JSON.stringify(glb));
        const stl = await registry.invokeTool('export.model', [{ format: 'stl', targetId: box.userData.agentId }], { enforcePolicy: true });
        if (!stl.ok) throw new Error('stl failed: ' + JSON.stringify(stl));
        const usdz = await registry.invokeTool('export.model', [{ format: 'usdz', targetId: box.userData.agentId }], { enforcePolicy: true });
        if (!usdz.ok) throw new Error('usdz failed: ' + JSON.stringify(usdz));
        const tmf = await registry.invokeTool('export.model', [{ format: '3mf', targetId: box.userData.agentId }], { enforcePolicy: true });
        if (!tmf.ok) throw new Error('3mf failed: ' + JSON.stringify(tmf));
        const wbs = await registry.invokeTool('export.model', [{ format: 'wbs' }], { enforcePolicy: true });
        if (!wbs.ok) throw new Error('wbs failed: ' + JSON.stringify(wbs));

        const toU8 = (b64) => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
        const usdzValid = validateExportArtifact('usdz', toU8(usdz.data.content)).valid;
        const tmfEntries = Object.keys(unzipSync(toU8(tmf.data.content)));
        const wbsZip = unzipSync(toU8(wbs.data.content));
        const wbsManifest = JSON.parse(strFromU8(wbsZip['manifest.json']));
        const wbsRoundScene = new THREE.Scene();
        const wbsRound = new StudioExporter({ scene: wbsRoundScene, sceneManager: new SceneManager(wbsRoundScene), engine });
        await wbsRound.importProjectPackage(toU8(wbs.data.content), { clearScene: true });

        // 2. Real OCCT Worker STEP export & re-import round-trip!
        const step = await registry.invokeTool('export.model', [{ format: 'step', targetId: box.userData.agentId }], { enforcePolicy: true });
        if (!step.ok) throw new Error('step failed: ' + JSON.stringify(step));
        const stepText = step.data.content;
        const stepValid = validateExportArtifact('step', stepText).valid;
        const reGeom = await importStepToGeometry(stepText);
        const reMesh = new THREE.Mesh(reGeom);
        reMesh.name = 'ReStepBox';
        const reSize = new THREE.Box3().setFromObject(reMesh).getSize(new THREE.Vector3());

        // 3. Real Cloud HTTP loopback upload (default private!) + owner 200 vs unauth 401
        const up = await registry.invokeTool('cloud.uploadAsset', [{ fileName: 'browser.glb' }], { enforcePolicy: true });
        const privUrl = up.data.asset.url;
        const ownerDl = await fetch(privUrl, { headers: { Authorization: 'Bearer tok_owner_A' } });
        const anonDl = await fetch(privUrl);

        // 4. Mid-flight abort preserving outcomeUnknown
        const ac = new AbortController();
        // Abort only once the server has received the mutation, independent of encode speed.
        const cancelWhenDispatched = async () => {
          for (let i = 0; i < 250 && !ac.signal.aborted; i++) {
            if ((await fetch('/slow-received')).status === 204) { ac.abort(); return; }
            await new Promise(r => setTimeout(r, 10));
          }
        };
        const cancellation = cancelWhenDispatched();
        const abortRes = await agent._invokeWithContext('cloud.uploadAsset', [{ fileName: 'slow.glb' }], { signal: ac.signal, timeoutMs: 5000 });

        await cancellation;
        // 5. Embed security policy + REAL embed.html iframe loading same-origin GLB!
        const deniedUserinfo = await registry.invokeTool('embed.buildUrl', ['https://u:p@' + window.location.host + '/models/Bot_CC0.glb'], { enforcePolicy: true });
        const deniedPriv = await registry.invokeTool('embed.buildUrl', [privUrl], { enforcePolicy: true });
        const okEmbed = await registry.invokeTool('embed.buildUrl', ['/models/Bot_CC0.glb', { ui: false, grid: false }], { enforcePolicy: true });

        const iframeLoaded = await new Promise((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error('embed iframe load timed out')), 15000);
          const onMsg = (ev) => {
            if (ev.source === iframe.contentWindow && ev.origin === location.origin && ev.data?.type === 'studio-embed' && ev.data.event === 'loaded') {
              clearTimeout(timer);
              window.removeEventListener('message', onMsg);
              resolve({ event: ev.data.event, state: iframe.contentDocument?.getElementById('embed-host')?.dataset?.state || null });
            }
          };
          window.addEventListener('message', onMsg);
          const iframe = document.createElement('iframe');
          iframe.src = okEmbed.data.url;
          iframe.width = '240';
          iframe.height = '180';
          document.body.appendChild(iframe);
        });

        return {
          synced,
          glbOk: glb.ok && glb.data.compressionStats?.rawBytes > 0,
          stlAscii: stl.data.isBase64 === false && stl.data.content.startsWith('solid'),
          usdzValid,
          tmfOk: tmfEntries.includes('3D/3dmodel.model') && tmfEntries.includes('[Content_Types].xml'),
          wbsPkg: wbsManifest.meta.packaging,
          wbsRestored: Boolean(wbsRoundScene.getObjectByName('ExportBox')),
          stepOk: step.ok && stepValid,
          stepSize: [reSize.x, reSize.y, reSize.z],
          uploadPublic: up.data.asset.public,
          ownerStatus: ownerDl.status,
          anonStatus: anonDl.status,
          abortCode: abortRes.error?.code,
          abortOutcomeUnknown: abortRes.error?.outcomeUnknown,
          deniedUserinfoOk: deniedUserinfo.ok,
          deniedPrivOk: deniedPriv.ok,
          iframeLoaded,
        };
      };
      window.__ready = true;
    } catch (err) {
      window.__bootErr = err?.stack || String(err);
    }
  </script>
</body>
</html>`;

const uploadedStore = new Map();
const seenUploadBodies = [];
const server = await startStaticTestServer({
  rootDir: ROOT,
  coopCoep: true,
  onRequest(req, res) {
    const pathname = (req.url || '/').split('?')[0];
    if (pathname === '/slow-received') {
      res.writeHead(seenUploadBodies.some(b=>b.fileName==='slow.glb') ? 204 : 200, {'Cache-Control':'no-store'});
      res.end(); return true;
    }
    if (pathname === '/test-45d3.html') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Embedder-Policy': 'require-corp' });
      res.end(TEST_HTML);
      return true;
    }
    if (pathname === '/api/cloud/status') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: true, enabled: true, freeMode: true, limits: { maxAssetBytes: 50 * 1024 * 1024, maxProjectBytes: 16 * 1024 * 1024 } }));
      return true;
    }
    if (pathname === '/api/cloud/assets' && req.method === 'POST') {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        seenUploadBodies.push(body);
        const delay = body.fileName === 'slow.glb' ? 400 : 0;
        setTimeout(() => {
          if (res.writableEnded) return;
          const id = `asset_${uploadedStore.size + 1}`;
          uploadedStore.set(id, { public: body.public === true, bytes: Buffer.from(body.dataBase64, 'base64') });
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            success: true,
            asset: { id, name: body.fileName, title: body.fileName, sizeBytes: uploadedStore.get(id).bytes.byteLength, public: body.public === true, isOwner: true, url: body.public === true ? `/api/cloud/public/assets/${id}` : `/api/cloud/assets/${id}/download` },
          }));
        }, delay);
      });
      return true;
    }
    const dlMatch = pathname.match(/^\/api\/cloud\/assets\/([^/]+)\/download$/);
    if (dlMatch) {
      const auth = String(req.headers.authorization || '');
      if (!auth.includes('tok_owner_A')) { res.writeHead(401, { 'Content-Type': 'application/json' }); res.end('{"error":"auth"}'); return true; }
      const entry = uploadedStore.get(dlMatch[1]);
      if (!entry) { res.writeHead(404); res.end('Not found'); return true; }
      res.writeHead(200, { 'Content-Type': 'model/gltf-binary' });
      res.end(entry.bytes);
      return true;
    }
    return false;
  },
});

const browser = await launchCdpBrowser({ webgpu: false, startupTimeoutMs: 30000, extraArgs: ['--enable-unsafe-swiftshader'] });
try {
  await browser.navigate(`${server.baseUrl}/test-45d3.html`, 400);
  await browser.evalAsync(`new Promise((resolve, reject) => {
    const deadline = Date.now() + 25000;
    const tick = () => {
      if (window.__bootErr) return reject(new Error('Boot error: ' + window.__bootErr));
      if (window.__ready) return resolve(true);
      if (Date.now() > deadline) return reject(new Error('Timed out waiting for __ready'));
      setTimeout(tick, 25);
    };
    tick();
  })`, 30000);
  const out = await browser.evalAsync('window.__run45D3()', 90000);
  assert.equal(out.synced, 256);
  assert.equal(out.glbOk, true);
  assert.equal(out.stlAscii, true);
  assert.equal(out.usdzValid, true);
  assert.equal(out.tmfOk, true);
  assert.equal(out.wbsPkg, 'wbs-zip-v1');
  assert.equal(out.wbsRestored, true);
  assert.equal(out.stepOk, true);
  assert.ok(Math.abs(out.stepSize[0] - 2) < 1e-2 && Math.abs(out.stepSize[1] - 2) < 1e-2 && Math.abs(out.stepSize[2] - 2) < 1e-2, `STEP bounds mismatch: ${JSON.stringify(out.stepSize)}`);
  assert.equal(out.uploadPublic, false);
  assert.equal(seenUploadBodies[0].public, false, 'HTTP upload payload MUST carry explicit public:false');
  assert.equal(out.ownerStatus, 200);
  assert.equal(out.anonStatus, 401);
  assert.equal(out.abortCode, 'E_CANCELLED');
  assert.equal(out.abortOutcomeUnknown, true);
  assert.equal(out.deniedUserinfoOk, false);
  assert.equal(out.deniedPrivOk, false);
  assert.equal(out.iframeLoaded.event, 'loaded');
  assert.equal(out.iframeLoaded.state, 'ready');
  await browser.navigate(server.baseUrl + '/index.html', 300);
  const live = await browser.evalAsync(`(async () => {
    for (let i=0; i<300 && !window.agent; i++) await new Promise(r=>setTimeout(r,100));
    const formats = await window.agent.export.formats();
    const project = await window.agent.export.model({ format:'json' });
    const embed = await window.agent.embed.buildUrl('/models/Bot_CC0.glb');
    return [formats.data.formats.filter(f=>f.registered).length, !!JSON.parse(project.data.content).meta, embed.ok];
  })()`, 45000);
  assert.deepEqual(live, [12, true, true]);
  console.log('ALL TRACK 4.5D-3 CHROMIUM CLOUD, EMBED & MULTI-FORMAT EXPORT CHECKS PASSED');
} catch (err) {
  if (browser.pageErrors.length) console.error('PAGE_ERRORS:', browser.pageErrors);
  if (browser.consoleErrors.length) console.error('CONSOLE_ERRORS:', browser.consoleErrors);
  throw err;
} finally {
  await browser.close().catch(() => {});
  await server.close().catch(() => {});
}

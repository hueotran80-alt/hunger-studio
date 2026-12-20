/**
 * Targeted Headless Chromium Regression for Track 4 — Agent Execution Integrity (F01, F02, F03, F05).
 * Uses real SceneManager, real CommandRegistry, real TxManager/MutationGuard,
 * real installAgentOrchestrator + AICopilot, real OCCT Worker (cad-occt-worker.js),
 * and TWO loopback HTTP servers (originA + originB) for cross-origin verification.
 * Zero paid API calls.
 */
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { launchCdpBrowser, startStaticTestServer } from './helpers/chrome-cdp-harness.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ONE_PX_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=',
  'base64',
);

const TEST_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <title>Agent Execution Integrity Browser Test</title>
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
  <script type="module">
    import * as THREE from 'three';
    import { SceneManager } from './js/core/scene-manager.js';
    import { CommandRegistry } from './js/core/command-registry.js';
    import { createAgent } from './js/agent/agent-api.js';
    import { syncAgentToolsToRegistry } from './js/agent/agent-registry-sync.js';
    import { RapidStudio } from './js/scripting/rapid-api.js';
    import { AICopilot } from './js/ai/ai-copilot.js';
    import { installAgentOrchestrator, uninstallToolCalling } from './js/ai/agent-orchestrator.js';
    import { loadImageElement } from './js/agent/agent-inspect.js';
    import { terminateOcctWorker } from './js/core/cad-occt-client.js';

    function makeCopilot(sceneManager) {
      const copilot = new AICopilot({ container: null });
      copilot.studio = { sceneManager };
      copilot.textarea = { value: '', style: {}, focus() {} };
      copilot.attachedImages = [];
      copilot.sendBtn = { disabled: false };
      copilot.stopBtn = { hidden: true };
      copilot.messageList = { scrollTop: 0, scrollHeight: 0, appendChild() {} };
      copilot.panel = { querySelector: () => null };
      copilot._renderAttachmentsTray = () => {};
      copilot._addUserMessage = () => {};
      copilot._addBotMessage = () => {};
      copilot._showThinking = () => {};
      copilot._updateThinkingStep = () => {};
      copilot._hideThinking = () => {};
      copilot._updateContextBadge = () => {};
      copilot._updateStreamingBotMessage = () => {};
      copilot._finishStreamingBotMessage = () => {};
      copilot._startStreamingBotMessage = () => ({ update() {}, finish() {} });
      copilot.settings.provider = 'openai';
      copilot.settings.autoRunCode = true;
      copilot.settings.visualCritique = false;
      copilot.serverCapabilities = { openai: true };
      return copilot;
    }

    async function makeHost() {
      const scene = new THREE.Scene();
      const sm = new SceneManager(scene);
      const camera = new THREE.PerspectiveCamera(45, 1.33, 0.1, 100);
      camera.position.set(0, 2, 6);
      const controls = { target: new THREE.Vector3(0, 0, 0), update() { camera.lookAt(this.target); } };
      const canvas = document.createElement('canvas');
      canvas.width = 256;
      canvas.height = 256;
      const engine = {
        scene,
        camera,
        controls,
        sceneManager: sm,
        transformControls: { object: null, detach() {} },
        markShadowDirty() {},
        requestRender() {},
        focusOnObject() {},
        renderer: {
          domElement: canvas,
          autoClear: true,
          render() {},
          capabilities: { maxTextureSize: 4096 },
          info: { render: { drawCalls: 1, triangles: 12 }, memory: { textures: 0 } },
        },
      };
      const cameraManager = {
        cameras: [],
        getCamera: () => null,
        getCameraEntry: () => null,
        listCameras: () => [],
        frameSelection: () => true,
      };
      const studio = new RapidStudio({ scene, camera, sceneManager: sm, engine, THREE });
      sm.studio = studio;
      const app = { sceneManager: sm, engine, cameraManager, currentShadingMode: 'solid', studio };
      const agent = await createAgent(app);
      const commandRegistry = new CommandRegistry({ sceneManager: sm, txManager: agent._tx, agent });
      await syncAgentToolsToRegistry({ commandRegistry, sceneManager: sm, agent });
      const cube = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial({ color: 0x3b82f6 }));
      cube.name = 'ExistingCube';
      sm.addObject(cube, null, false, false);
      const cubeId = (await agent.scene.find({ name: 'ExistingCube' })).data[0].agentId;
      return { scene, sm, camera, controls, engine, studio, app, agent, commandRegistry, cube, cubeId };
    }

    function makeSseResponse(text) {
      const encoder = new TextEncoder();
      const payload =
        'data: ' + JSON.stringify({ choices: [{ delta: { content: text } }] }) + '\\n\\n' +
        'data: ' + JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] }) + '\\n\\n' +
        'data: [DONE]\\n\\n';
      return new Response(new ReadableStream({
        start(ctrl) {
          ctrl.enqueue(encoder.encode(payload));
          ctrl.close();
        },
      }), { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
    }

    window.__runIntegrityBrowserTests = async (crossOriginUrl) => {
      const results = {};

      // F01: sendPrompt calls scene.tree; user adds object between hop 1 and hop 2
      {
        const host = await makeHost();
        const copilot = makeCopilot(host.sm);
        const origFetch = window.fetch.bind(window);
        let hop = 0;
        window.fetch = async (url, init) => {
          if (String(url).includes('/api/ai/chat')) {
            hop += 1;
            if (hop === 1) {
              return makeSseResponse('\`\`\`json\\n{"tool":"scene.tree","args":[{}]}\\n\`\`\`');
            }
            const manual = new THREE.Mesh(new THREE.BoxGeometry(0.5, 0.5, 0.5), new THREE.MeshStandardMaterial());
            manual.name = 'UserManualBox';
            host.sm.addObject(manual, null, true, true);
            return makeSseResponse('Đã xem scene.');
          }
          return origFetch(url, init);
        };
        try {
          await installAgentOrchestrator(copilot, { agent: host.agent, commandRegistry: host.commandRegistry, maxSteps: 4 });
          const out = await copilot.sendPrompt('Xem scene');
          const undoRes = await copilot.undoLastAgentTurn();
          results.f01 = {
            ok: out.ok,
            committedTxIds: out.turnTrace?.committedTxIds,
            canUndo: out.turnTrace?.canUndo,
            undoSteps: out.turnTrace?.undoSteps,
            undoRes,
            manualPresent: Boolean(host.scene.getObjectByName('UserManualBox')),
            undoStackLen: host.sm.undoStack.length,
          };
        } finally {
          uninstallToolCalling(copilot);
          window.fetch = origFetch;
        }
      }

      // A command can land while the registry awaits policy validation.
      {
        const host = await makeHost();
        const copilot = makeCopilot(host.sm);
        await installAgentOrchestrator(copilot, { agent: host.agent, commandRegistry: host.commandRegistry });
        try {
          await host.agent.scene.rename(host.cubeId, 'OwnedRename');
          const top = host.sm.undoStack.at(-1);
          copilot._lastAgentTurnTrace = { canUndo: true, committedTxIds: [top.txId], undoDepthBefore: 0, undoDepthAfter: 1 };
          const pending = copilot.undoLastAgentTurn();
          const manual = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshStandardMaterial());
          host.sm.addObject(manual, null, true, true);
          const undo = await pending;
          results.race = { code: undo.code, kept: Boolean(manual.parent), depth: host.sm.undoStack.length };
        } finally {
          uninstallToolCalling(copilot);
        }
      }

      // F02: Real OCCT Worker cad.primitive LateBox with timeoutMs=20
      {
        const host = await makeHost();
        const copilot = makeCopilot(host.sm);
        const origFetch = window.fetch.bind(window);
        let workerMessageSettled = false;
        const origPostMessage = Worker.prototype.postMessage;
        let seenWorkerReplies = 0;
        let wrappedCount = 0;
        Worker.prototype.postMessage = function(data, transfer) {
          if (data?.type === 'cadPrimitive') {
            wrappedCount += 1;
            const onResult = ({ data: reply }) => {
              if (reply?.id !== data.id) return;
              this.removeEventListener('message', onResult);
              seenWorkerReplies += 1;
              workerMessageSettled = reply.ok === true && reply.positions?.length > 0;
            };
            this.addEventListener('message', onResult);
          }
          return origPostMessage.call(this, data, transfer);
        };
        let hop = 0;
        const toolResults = [];
        window.fetch = async (url, init) => {
          if (String(url).includes('/api/ai/chat')) {
            hop += 1;
            if (hop === 1) {
              return makeSseResponse('\`\`\`json\\n{"tool":"cad.primitive","args":[{"shape":"box","name":"LateBox","size":[1,1,1]}]}\\n\`\`\`');
            }
            toolResults.push(String(init?.body || ''));
            return makeSseResponse('Timeout.');
          }
          return origFetch(url, init);
        };
        try {
          await installAgentOrchestrator(copilot, { agent: host.agent, commandRegistry: host.commandRegistry, timeoutMs: 20, maxSteps: 4 });
          const out = await copilot.sendPrompt('Tạo hộp LateBox');
          // Wait up to 8s for real OCCT Worker to finish computing and post back
          const waitStart = performance.now();
          while (!workerMessageSettled && performance.now() - waitStart < 8000) {
            await new Promise((r) => setTimeout(r, 100));
          }
          await new Promise((r) => setTimeout(r, 150));
          results.f02 = {
            ok: out.ok,
            sawTimeoutObservation: toolResults.some((s) => s.includes('E_TIMEOUT')),
            canUndo: out.turnTrace?.canUndo,
            wrappedCount,
            workerMessageSettled,
            seenWorkerReplies,
            lateBoxPresent: Boolean(host.scene.getObjectByName('LateBox')),
            undoStackLen: host.sm.undoStack.length,
          };
        } finally {
          Worker.prototype.postMessage = origPostMessage;
          uninstallToolCalling(copilot);
          terminateOcctWorker('test done');
          window.fetch = origFetch;
        }
      }

      // F03: compare_ref delayed same-origin image; user moves camera to [21,22,23] then abort
      {
        const host = await makeHost();
        const ac = new AbortController();
        const p = host.agent._invokeWithContext(
          'observe.inspectSheet',
          [{ preset: 'compare_ref', agentId: host.cubeId, refImage: '/slow-ref.png' }],
          { toolId: 'observe.inspectSheet', signal: ac.signal },
        );
        await new Promise((r) => setTimeout(r, 40));
        host.camera.position.set(21, 22, 23);
        host.controls.target.set(1, 2, 3);
        ac.abort();
        const res = await p;
        results.f03 = {
          ok: res.ok,
          code: res.error?.code,
          camPos: host.camera.position.toArray(),
          target: host.controls.target.toArray(),
        };
      }

      // F05: Cross-origin URLs denied with 0 HTTP requests; same-origin & data URL succeed
      {
        const host = await makeHost();
        let directErr = null;
        try { await loadImageElement(crossOriginUrl); } catch (e) { directErr = e?.code || String(e); }
        const sheetRes = await host.agent._invokeWithContext(
          'observe.inspectSheet',
          [{ preset: 'compare_ref', agentId: host.cubeId, refImage: crossOriginUrl }],
          { toolId: 'observe.inspectSheet' },
        );
        const paintRes = await host.agent._invokeWithContext(
          'paint.projectGuideColors',
          [host.cubeId, { imageUrl: crossOriginUrl }],
          { toolId: 'paint.projectGuideColors' },
        );
        let redirectDenied = false;
        try { await loadImageElement('/redirect.png'); } catch { redirectDenied = true; }
        const sameOriginImg = await loadImageElement('/same-ref.png');
        const dataImg = await loadImageElement('data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=');
        results.f05 = {
          directErr, redirectDenied,
          sheetErr: sheetRes?.error?.code,
          paintErr: paintRes?.error?.code,
          sameOriginLoaded: Boolean(sameOriginImg && sameOriginImg.naturalWidth === 1),
          dataUrlLoaded: Boolean(dataImg && dataImg.naturalWidth === 1),
        };
      }

      return results;
    };
  </script>
</body>
</html>`;

function assertWorkerEvidence(worker) {
  assert.equal(worker.wrappedCount, 1, 'Expected one OCCT primitive request');
  assert.equal(worker.seenWorkerReplies, 1, 'Missing matching OCCT response');
  assert.equal(worker.workerMessageSettled, true, 'Worker must return actual geometry');
}

let crossOriginHits = 0;
const originB = http.createServer((req, res) => {
  crossOriginHits += 1;
  res.writeHead(200, {
    'Content-Type': 'image/png',
    'Access-Control-Allow-Origin': '*',
    'Cross-Origin-Resource-Policy': 'cross-origin',
  });
  res.end(ONE_PX_PNG);
});
await new Promise((resolve) => originB.listen(0, '127.0.0.1', resolve));
const crossOriginUrl = `http://127.0.0.1:${originB.address().port}/cross.png`;

const originA = await startStaticTestServer({
  rootDir: ROOT,
  coopCoep: true,
  onRequest(req, res) {
    const pathname = (req.url || '/').split('?')[0];
    if (pathname === '/integrity.html') {
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cross-Origin-Opener-Policy': 'same-origin',
        'Cross-Origin-Embedder-Policy': 'require-corp',
      });
      res.end(TEST_HTML);
      return true;
    }
    if (pathname === '/redirect.png') {
      res.writeHead(302, { Location: crossOriginUrl });
      res.end();
      return true;
    }
    if (pathname === '/same-ref.png') {
      res.writeHead(200, {
        'Content-Type': 'image/png',
        'Cross-Origin-Resource-Policy': 'same-origin',
      });
      res.end(ONE_PX_PNG);
      return true;
    }
    if (pathname === '/slow-ref.png') {
      setTimeout(() => {
        if (!res.writableEnded) {
          res.writeHead(200, {
            'Content-Type': 'image/png',
            'Cross-Origin-Resource-Policy': 'same-origin',
          });
          res.end(ONE_PX_PNG);
        }
      }, 600);
      return true;
    }
    return false;
  },
});

const browser = await launchCdpBrowser({ webgpu: false, startupTimeoutMs: 30000 });
try {
  await browser.navigate(`${originA.baseUrl}/integrity.html`, 400);
  const readyStart = Date.now();
  while (Date.now() - readyStart < 15000) {
    const ok = await browser.evalAsync('typeof window.__runIntegrityBrowserTests === "function"', 5000);
    if (ok) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  const results = await browser.evalAsync(`window.__runIntegrityBrowserTests(${JSON.stringify(crossOriginUrl)})`, 45000);
  console.log('BROWSER_RESULTS', JSON.stringify({ results, crossOriginHits }, null, 2));

  assert.deepEqual(results.race, { code: 'E_HISTORY_DRIFT', kept: true, depth: 2 });
  // F01 assertions
  assert.deepEqual(results.f01.committedTxIds, [], 'Browser F01: scene.tree committedTxIds must be empty');
  assert.equal(results.f01.canUndo, false, 'Browser F01: canUndo must be false');
  assert.equal(results.f01.undoRes.ok, false, 'Browser F01: undoLastAgentTurn must fail closed');
  assert.equal(results.f01.manualPresent, true, 'Browser F01: UserManualBox must survive');
  assert.equal(results.f01.undoStackLen, 1, 'Browser F01: undoStack must keep user edit');

  // F02 assertions
  assertWorkerEvidence(results.f02);
  assert.throws(() => assertWorkerEvidence({ ...results.f02, seenWorkerReplies: 0, workerMessageSettled: false }), /Missing matching OCCT response/);
  assert.equal(results.f02.sawTimeoutObservation, true, 'Browser F02: must report E_TIMEOUT');
  assert.equal(results.f02.canUndo, false, 'Browser F02: canUndo must be false');
  assert.equal(results.f02.lateBoxPresent, false, 'Browser F02: LateBox must NEVER appear after real OCCT worker settles');
  assert.equal(results.f02.undoStackLen, 0, 'Browser F02: undoStack must stay 0');

  // F03 assertions
  assert.equal(results.f03.ok, false, 'Browser F03: aborted inspectSheet must return ok=false');
  assert.equal(results.f03.code, 'E_CANCELLED', 'Browser F03: must return E_CANCELLED');
  assert.deepEqual(results.f03.camPos, [21, 22, 23], 'Browser F03: must preserve user camera [21,22,23]');
  assert.deepEqual(results.f03.target, [1, 2, 3], 'Browser F03: must preserve user controls.target');

  // F05 assertions
  assert.equal(results.f05.redirectDenied, true);
  assert.equal(crossOriginHits, 0, `Browser F05: cross-origin server must receive 0 requests, got ${crossOriginHits}`);
  assert.equal(results.f05.directErr, 'E_PERMISSION', 'Browser F05: loadImageElement must reject cross-origin with E_PERMISSION');
  assert.equal(results.f05.sheetErr, 'E_PERMISSION', 'Browser F05: compare_ref must reject cross-origin with E_PERMISSION');
  assert.equal(results.f05.paintErr, 'E_PERMISSION', 'Browser F05: projectGuideColors must reject cross-origin with E_PERMISSION');
  assert.equal(results.f05.sameOriginLoaded, true, 'Browser F05: same-origin image must load');
  assert.equal(results.f05.dataUrlLoaded, true, 'Browser F05: data URL image must load');

  console.log('\nPASS  Browser Chromium regression (F01, F02 real OCCT, F03, F05 cross-origin)');
} finally {
  await browser.close();
  await originA.close();
  originB.closeAllConnections?.();
  await new Promise((r) => originB.close(() => r()));
}

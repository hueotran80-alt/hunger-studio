/**
 * Deterministic SSE, HTTP loopback, and real SceneManager fixtures for Track 4.3.0.
 * Zero paid APIs, zero secrets, strict cleanup of sockets, timers, and DOM stubs.
 */
import http from 'node:http';
import * as THREE from 'three';
import { SceneManager } from '../../js/core/scene-manager.js';
import { CommandRegistry } from '../../js/core/command-registry.js';
import { syncAgentToolsToRegistry } from '../../js/agent/agent-registry-sync.js';
import { createAgent } from '../../js/agent/agent-api.js';
import { RapidStudio } from '../../js/scripting/rapid-api.js';
import { StudioBridge } from '../../js/core/studio-bridge.js';
import { AICopilot } from '../../js/ai/ai-copilot.js';
import { withDomStubs } from './test_helpers.mjs';

const encoder = new TextEncoder();

export function makeChunkedStream(chunks) {
  return new ReadableStream({
    start(ctrl) {
      for (const ch of chunks) {
        ctrl.enqueue(typeof ch === 'string' ? encoder.encode(ch) : ch);
      }
      ctrl.close();
    },
  });
}

export function makeByteStream(text) {
  const bytes = encoder.encode(text);
  return makeChunkedStream([...bytes].map((b) => new Uint8Array([b])));
}

export function createBarrier() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

export async function startSseLoopbackServer(handler) {
  const sockets = new Set();
  const requests = [];
  const resCloseEvents = [];
  const resClosedBarrier = createBarrier();
  let headersSentCount = 0;

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (d) => chunks.push(d));
    req.on('end', async () => {
      const rawBody = Buffer.concat(chunks).toString('utf8');
      let parsedBody = null;
      try {
        parsedBody = rawBody ? JSON.parse(rawBody) : null;
      } catch {
        parsedBody = rawBody;
      }
      requests.push({
        method: req.method,
        url: req.url,
        headers: { ...req.headers },
        body: parsedBody,
      });

      const origWriteHead = res.writeHead.bind(res);
      res.writeHead = (...args) => {
        headersSentCount += 1;
        return origWriteHead(...args);
      };
      res.on('close', () => {
        resCloseEvents.push({
          writableFinished: Boolean(res.writableFinished),
          writableEnded: Boolean(res.writableEnded),
        });
        resClosedBarrier.resolve(resCloseEvents[resCloseEvents.length - 1]);
      });

      try {
        await handler(req, res, { rawBody, body: parsedBody });
      } catch (err) {
        if (!res.headersSent) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { message: err?.message || String(err) } }));
        } else {
          res.destroy();
        }
      }
    });
  });

  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  return {
    port,
    baseUrl: `http://127.0.0.1:${port}`,
    requests,
    resCloseEvents,
    async waitForResClose(timeoutMs = 1000) {
      if (resCloseEvents.length > 0) return resCloseEvents[resCloseEvents.length - 1];
      let timer;
      try {
        return await Promise.race([
          resClosedBarrier.promise,
          new Promise((_, rej) => {
            timer = setTimeout(() => rej(new Error('Timed out waiting for server res.close')), timeoutMs);
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    },
    get headersSentCount() {
      return headersSentCount;
    },
    get activeSocketCount() {
      return sockets.size;
    },
    async close() {
      const waitSockets = [...sockets].map((s) => new Promise((resolve) => {
        if (s.destroyed) {
          sockets.delete(s);
          resolve();
          return;
        }
        s.once('close', resolve);
        try { s.destroy(); } catch { resolve(); }
      }));
      server.closeAllConnections?.();
      await Promise.all([
        ...waitSockets,
        new Promise((resolve) => server.close(() => resolve())),
      ]);
      sockets.clear();
    },
  };
}

/**
 * Real SceneManager + AgentAPI + CommandRegistry + StudioBridge host.
 * Provides real sm.removeObject, sm._sceneEpoch, sm.undo()/redo(), and policy enforcement.
 */
export async function createRealSceneHost({ withCube = true } = {}) {
  const scene = new THREE.Scene();
  const sm = new SceneManager(scene);
  const camera = new THREE.PerspectiveCamera(45, 1.33, 0.1, 100);
  camera.name = 'MainCam';
  const target = new THREE.Vector3(0, 0, 0);
  const controls = { target, update: () => camera.lookAt(target) };
  const engine = {
    scene,
    camera,
    controls,
    sceneManager: sm,
    transformControls: { object: null, detach() {} },
    markShadowDirty() {},
    requestRender() {},
    focusOnObject() {},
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

  let agent = null;
  let commandRegistry = null;
  await withDomStubs(async () => {
    agent = await createAgent(app);
    commandRegistry = new CommandRegistry({ sceneManager: sm, txManager: agent._tx, agent });
    await syncAgentToolsToRegistry({ commandRegistry, sceneManager: sm, agent });
  });

  const bridge = Object.create(StudioBridge.prototype);
  bridge.ws = null;
  bridge._inflightRequests = new Map();

  let cube = null;
  let cubeId = null;
  if (withCube) {
    cube = new THREE.Mesh(
      new THREE.BoxGeometry(1, 1, 1),
      new THREE.MeshStandardMaterial({ color: 0x3b82f6 }),
    );
    cube.name = 'ExistingCube';
    sm.addObject(cube, null, false, false);
    const found = await agent.scene.find({ name: 'ExistingCube' });
    cubeId = found?.data?.[0]?.agentId || null;
  }

  return {
    scene,
    sm,
    engine,
    studio,
    app,
    agent,
    commandRegistry,
    bridge,
    cube,
    cubeId,
    cleanup() {
      try { sm.clearScene(); } catch {}
    },
  };
}

/**
 * Creates a real AICopilot instance without DOM mount, preserving real
 * _callProxyAPI, sendPrompt, handleUserSubmit, stopGeneration, and executeGeneratedCode.
 */
export function createDomlessCopilot({ autoRunCode = false } = {}) {
  const origFetch = globalThis.fetch;
  // Suppress _loadSettings()'s 1500ms /api/config background poll timer during headless test construction.
  globalThis.fetch = undefined;
  let copilot;
  try {
    copilot = new AICopilot({ container: null });
  } finally {
    globalThis.fetch = origFetch;
  }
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
  copilot.settings.autoRunCode = autoRunCode;
  copilot.settings.visualCritique = false;
  copilot.settings.humanConstructionMode = false;
  copilot.settings.provider = 'openai';
  return copilot;
}

/**
 * Routes Copilot /api/ai/chat fetches to a local HTTP loopback server URL
 * while keeping real fetch, AbortController, Headers, and ReadableStream intact.
 */
export async function withLoopbackFetch(baseUrl, fn) {
  const origFetch = globalThis.fetch;
  const origWindow = globalThis.window;
  globalThis.fetch = (url, init) => {
    const raw = String(url);
    const target = raw.startsWith('/') ? `${baseUrl}${raw}` : raw;
    return origFetch(target, init);
  };
  if (typeof globalThis.window === 'undefined') {
    globalThis.window = { location: { origin: baseUrl } };
  }
  try {
    return await fn();
  } finally {
    globalThis.fetch = origFetch;
    if (origWindow === undefined) delete globalThis.window;
    else globalThis.window = origWindow;
  }
}

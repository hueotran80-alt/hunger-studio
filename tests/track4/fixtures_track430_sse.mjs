/**
 * Deterministic SSE, HTTP loopback, native Anthropic fixtures, and real SceneManager fixtures.
 * Zero paid APIs, zero secrets, strict cleanup of sockets, timers, and DOM/fetch globals.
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
import { FixtureContractError, UnexpectedExternalFetchError } from './track430_harness.mjs';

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

export async function waitSettledWithin(promise, windowMs) {
  let timer = null;
  try {
    return await Promise.race([
      promise.then(
        (value) => ({ status: 'resolved', value }),
        (error) => ({ status: 'rejected', error }),
      ),
      new Promise((resolve) => {
        timer = setTimeout(() => resolve({ status: 'pending' }), windowMs);
      }),
    ]);
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

/**
 * Validates and builds authentic Anthropic Messages API SSE event chunks.
 * Rejects any contamination from OpenAI `choices[]`, missing `text_delta`, or invalid event ordering.
 */
export function buildAnthropicSseChunks(events) {
  return events.map((ev) => `event: ${ev.event}\ndata: ${JSON.stringify(ev.data)}\n\n`);
}

export function assertNativeAnthropicEvents(
  events,
  { requireTextDelta = false, requireMessageStop = false, allowedOrder = null } = {},
) {
  if (!Array.isArray(events) || events.length === 0) {
    throw new FixtureContractError('Anthropic fixture must be a non-empty event list');
  }
  const seenNames = [];
  let sawTextDelta = false;
  let sawMessageStop = false;
  const serializedAll = JSON.stringify(events);
  if (/["']choices["']/.test(serializedAll)) {
    throw new FixtureContractError('Anthropic fixture must never contain OpenAI "choices" payload');
  }

  for (const ev of events) {
    if (!ev || typeof ev.event !== 'string' || !ev.data || typeof ev.data !== 'object') {
      throw new FixtureContractError('Malformed Anthropic SSE event entry');
    }
    if (ev.event !== ev.data.type) throw new FixtureContractError('Anthropic event/type mismatch');
    if (ev.data.delta && (typeof ev.data.delta !== 'object' || 'content' in ev.data.delta)) {
      throw new FixtureContractError('Anthropic fixture must use delta.text, never OpenAI delta.content');
    }
    seenNames.push(ev.event);
    if (ev.event === 'content_block_delta') {
      if (ev.data?.type === 'content_block_delta' && ev.data?.delta?.type === 'text_delta' && typeof ev.data.delta.text === 'string') {
        if (!ev.data.delta.text) throw new FixtureContractError('Empty native text_delta');
        sawTextDelta = true;
      } else {
        throw new FixtureContractError('Invalid native text_delta');
      }
    }
    if (ev.event === 'message_stop') {
      sawMessageStop = true;
    }
  }

  if (requireTextDelta && !sawTextDelta) {
    throw new FixtureContractError('Anthropic fixture requires native content_block_delta/text_delta event');
  }
  if (requireMessageStop && !sawMessageStop) {
    throw new FixtureContractError('Anthropic fixture requires native message_stop event');
  }
  if (seenNames[0] !== 'message_start') {
    throw new FixtureContractError(`Anthropic stream must begin with message_start, got "${seenNames[0]}"`);
  }
  if (allowedOrder && (seenNames.length !== allowedOrder.length ||
      seenNames.some((name, i) => name !== allowedOrder[i]))) {
    throw new FixtureContractError(`Unexpected Anthropic event order: ${seenNames.join(',')}`);
  }
  return seenNames;
}

export async function startSseLoopbackServer(handler) {
  const sockets = new Set();
  let handlerError;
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
        handlerError ??= err;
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
      if (handlerError) throw handlerError;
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
 * Creates a real AICopilot instance (or subclass) without DOM mount, preserving real
 * _callProxyAPI, sendPrompt, handleUserSubmit, stopGeneration, and executeGeneratedCode.
 */
export function createDomlessCopilot({ autoRunCode = false, CopilotClass = AICopilot } = {}) {
  const origFetch = globalThis.fetch;
  globalThis.fetch = undefined;
  let copilot;
  try {
    copilot = new CopilotClass({ container: null });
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
 * Routes Copilot /api/ai/chat fetches to local HTTP loopback while strictly blocking unexpected
 * outbound network calls (and optionally observing worker `file:` fetches).
 */
export async function withLoopbackFetch(baseUrl, fn, { allowWorkerFileFetch = false, onWorkerFetchAttempt = null } = {}) {
  const origFetch = globalThis.fetch;
  const origWindow = globalThis.window;
  globalThis.fetch = async (url, init) => {
    const raw = String(url);
    if (raw.startsWith('/')) {
      return origFetch(`${baseUrl}${raw}`, init);
    }
    if (new URL(raw, baseUrl).origin === baseUrl && raw.startsWith(baseUrl)) {
      return origFetch(raw, init);
    }
    if (allowWorkerFileFetch && raw.startsWith('file:')) {
      const parsed = new URL(raw);
      try {
        const res = await origFetch(raw, init);
        onWorkerFetchAttempt?.({
          url: raw,
          protocol: parsed.protocol,
          pathname: parsed.pathname,
          status: res.status,
          errName: null,
          errMessage: null,
        });
        return res;
      } catch (err) {
        onWorkerFetchAttempt?.({
          url: raw,
          protocol: parsed.protocol,
          pathname: parsed.pathname,
          status: null,
          errName: err?.name || null,
          errMessage: err?.message || String(err),
        });
        throw err;
      }
    }
    throw new UnexpectedExternalFetchError(raw);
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

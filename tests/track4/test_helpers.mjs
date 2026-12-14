/**
 * Shared behavioral helpers for Track 4 characterization, self-test, and RED probes.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import * as THREE from 'three';
import { handleMcpEndpoint } from '../../cloudflare/mcp-endpoint.js';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const PYTHON_BIN = process.env.PYTHON
  || (fs.existsSync(path.join(ROOT, '.venv/bin/python')) ? path.join(ROOT, '.venv/bin/python') : 'python3');

/** Runs an async callback with minimal DOM/window stubs, restoring globals on exit. */
export async function withDomStubs(fn) {
  const keys = ['window', 'document', 'MutationObserver', 'addEventListener', 'removeEventListener', 'dispatchEvent'];
  const prev = Object.fromEntries(keys.map((k) => [k, globalThis[k]]));
  const el = () => ({
    id: '', style: {}, dataset: {}, value: '', textContent: '', innerHTML: '',
    classList: { add() {}, remove() {}, contains: () => false },
    setAttribute() {}, appendChild() {}, remove() {}, addEventListener() {}, removeEventListener() {},
  });
  globalThis.window = globalThis;
  globalThis.addEventListener = () => {};
  globalThis.removeEventListener = () => {};
  globalThis.dispatchEvent = () => {};
  globalThis.MutationObserver = class { observe() {} disconnect() {} };
  globalThis.document = {
    getElementById: () => null,
    createElement: el,
    head: el(),
    body: el(),
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener() {},
  };
  try {
    return await fn();
  } finally {
    for (const k of keys) {
      if (prev[k] === undefined) delete globalThis[k];
      else globalThis[k] = prev[k];
    }
  }
}

/** Builds a Three.js scene + minimal SceneManager/CameraManager/Engine fixture. */
export function makeSceneFixture() {
  const scene = new THREE.Scene();
  const rootContainer = new THREE.Group();
  rootContainer.name = 'Root';
  scene.add(rootContainer);

  const selected = new Set();
  const objects = new Map();
  const cam = new THREE.PerspectiveCamera(45, 1.33, 0.1, 100);
  cam.name = 'MainCam';

  const sm = {
    scene, rootContainer, objects, selectedObjects: selected, activeObject: null,
    undoStack: [], redoStack: [], _listeners: new Map(),
    on(e, f) { if (!this._listeners.has(e)) this._listeners.set(e, new Set()); this._listeners.get(e).add(f); },
    emit(e, p) { this._listeners.get(e)?.forEach((f) => f(p)); },
    getSelectedObjects() { return [...selected]; },
    setSelection(list) {
      selected.clear();
      for (const o of list || []) selected.add(o);
      this.activeObject = (list && list[list.length - 1]) || null;
    },
    getActiveObject() { return this.activeObject; },
    addObject(o, parent = null) {
      const target = parent || rootContainer;
      target.add(o);
      if (!o.userData) o.userData = {};
      if (!o.userData.id) o.userData.id = o.uuid;
      objects.set(o.userData.id, o);
      this.emit('objectAdded', { object: o, parent: target });
      return o;
    },
    resolveObject(k) { return objects.get(k) || scene.getObjectByName(String(k)) || null; },
    executeCommand(cmd) { cmd?.execute?.(); this.undoStack.push(cmd); this.redoStack.length = 0; },
    canUndo() { return this.undoStack.length > 0; },
    canRedo() { return this.redoStack.length > 0; },
    undo() { const c = this.undoStack.pop(); c?.undo?.(); if (c) this.redoStack.push(c); },
    redo() { const c = this.redoStack.pop(); c?.execute?.(); if (c) this.undoStack.push(c); },
    clearHistory() { this.undoStack.length = 0; this.redoStack.length = 0; },
    requestRender() {},
  };

  const cm = {
    cameras: [{ group: rootContainer, camera: cam }],
    getCamera: (id) => cm.cameras.find((e) => e.group.uuid === id || e.group.name === id) || null,
    getCameraEntry: (o) => cm.cameras.find((e) => e.group === o || e.camera === o) || null,
    listCameras: () => [],
    frameSelection() { return true; },
  };
  const engine = { camera: cam, transformControls: { object: null, detach() {} }, markShadowDirty() {}, requestRender() {}, focusOnObject() {} };
  const app = { sceneManager: sm, engine, cameraManager: cm, currentShadingMode: 'solid' };
  const ctx = {
    app, engine, sceneManager: sm, log: null, events: null, ids: null, changed() {},
    assignHierarchy() {},
    node(id) {
      let found = null;
      rootContainer.traverse((o) => { if (ctx.ids?.assign(o) === id || o.userData?.agentId === id) found = o; });
      if (!found) throw new Error(`Not found: ${id}`);
      return found;
    },
    mesh(id) { return ctx.node(id); },
  };
  return { scene, rootContainer, sm, cm, engine, app, ctx, cam };
}

/**
 * Calls real Cloudflare handleMcpEndpoint JSON-RPC and verifies HTTP 200 + JSON-RPC 2.0 envelope.
 * Non-200 HTTP or JSON-RPC errors throw standard Errors (ERROR status, never false EXPECTED_RED).
 */
export async function invokeEdgeMcpRpc(rpcMethod, params = {}, opts = {}) {
  const dispatched = [];
  const bridgeHandler = opts.bridgeHandler || (async (req) => {
    const payload = await req.json();
    dispatched.push(payload);
    return Response.json({ ok: true, data: { mocked: true, payload } });
  });
  const fakeEnv = {
    BRIDGE_HUB: {
      getByName() {
        return { fetch: bridgeHandler };
      },
    },
  };
  const req = new Request('https://edge.test/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-studio-token': 'tok' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: rpcMethod, params }),
  });
  const res = await handleMcpEndpoint(req, fakeEnv, new URL(req.url));
  const text = await res.text();
  if (res.status !== 200) {
    throw new Error(`Edge MCP HTTP ${res.status}: ${text.slice(0, 200)}`);
  }
  const json = JSON.parse(text);
  if (json.jsonrpc !== '2.0' || json.id !== 1 || json.error || json.result?.isError) {
    throw new Error(`Invalid JSON-RPC / MCP error response: ${text.slice(0, 200)}`);
  }
  return { status: res.status, json, dispatched };
}

export function invokeEdgeMcp(name, args = {}, opts = {}) {
  return invokeEdgeMcpRpc('tools/call', { name, arguments: args }, opts);
}

export function runPythonJson(pySnippet, env = {}) {
  const out = execFileSync(PYTHON_BIN, ['-c', pySnippet], {
    cwd: ROOT,
    encoding: 'utf8',
    env: { ...process.env, ...env },
  });
  return JSON.parse(out.trim());
}

/** Imports an optional module slated for Phase 4.3 removal; surfaces non-ENOENT errors. */
export async function optionalImport(relPathFromTrack4) {
  try {
    return { missing: false, mod: await import(relPathFromTrack4) };
  } catch (err) {
    if (err?.code === 'ERR_MODULE_NOT_FOUND') return { missing: true, mod: null };
    throw err;
  }
}

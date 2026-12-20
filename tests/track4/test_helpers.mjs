/**
 * Shared behavioral helpers and strict validators for Track 4 tests and RED probes.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as THREE from 'three';
import { StudioBridgeHub } from '../../cloudflare/bridge-do.js';
import { handleMcpEndpoint } from '../../cloudflare/mcp-endpoint.js';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const PYTHON_BIN = process.env.PYTHON
  || (fs.existsSync(path.join(ROOT, '.venv/bin/python')) ? path.join(ROOT, '.venv/bin/python') : 'python3');

export async function withDomStubs(fn) {
  const keys = ['window', 'document', 'MutationObserver', 'addEventListener', 'removeEventListener', 'dispatchEvent'];
  const prev = Object.fromEntries(keys.map((k) => [k, globalThis[k]]));
  const el = () => {
    const node = {
      id: '', style: {}, dataset: {}, value: '', textContent: '', innerHTML: '',
      classList: { add() {}, remove() {}, contains: () => false },
      setAttribute() {}, appendChild() {}, remove() {}, addEventListener() {}, removeEventListener() {}, focus() {},
      querySelector: () => node,
      querySelectorAll: () => [],
    };
    return node;
  };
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
    isSelected(o) { return selected.has(o); },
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
    renameObject(o, name) { if (o) { o.name = name; this.emit('objectRenamed', { object: o, name }); } },
    executeCommand(cmd) {
      if (this._syncReadOnlyTool) {
        const err = new Error(`readOnly tool "${this._syncReadOnlyTool}" cannot execute scene commands.`);
        err.code = 'E_PERMISSION';
        err.toolId = this._syncReadOnlyTool;
        throw err;
      }
      cmd?.execute?.();
      this.undoStack.push(cmd);
      this.redoStack.length = 0;
    },
    canUndo() { return this.undoStack.length > 0; },
    canRedo() { return this.redoStack.length > 0; },
    undo() { const c = this.undoStack.pop(); c?.undo?.(); if (c) { this.redoStack.push(c); this.emit('historyChanged', { action: 'undo', command: c }); } },
    redo() { const c = this.redoStack.pop(); c?.execute?.(); if (c) { this.undoStack.push(c); this.emit('historyChanged', { action: 'redo', command: c }); } },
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

export async function invokeEdgeMcpRpc(rpcMethod, params = {}, opts = {}) {
  const dispatched = [];
  const bridgeHandler = opts.bridgeHandler || (async (req) => {
    const payload = await req.json();
    dispatched.push(payload);
    return Response.json({ ok: true, data: { mocked: true, payload } });
  });
  const fakeEnv = {
    BRIDGE_HUB: { getByName: () => ({ fetch: bridgeHandler }) },
  };
  const req = new Request('https://edge.test/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-studio-token': 'tok' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: rpcMethod, params }),
  });
  const res = await handleMcpEndpoint(req, fakeEnv, new URL(req.url));
  const text = await res.text();
  if (res.status !== 200) throw new Error(`Edge MCP HTTP ${res.status}: ${text.slice(0, 200)}`);
  const json = JSON.parse(text);
  if (json.jsonrpc !== '2.0' || json.id !== 1 || json.error || json.result?.isError) {
    throw new Error(`Invalid JSON-RPC / MCP error response: ${text.slice(0, 200)}`);
  }
  return { status: res.status, json, dispatched };
}

export function invokeEdgeMcp(name, args = {}, opts = {}) {
  return invokeEdgeMcpRpc('tools/call', { name, arguments: args }, opts);
}

/**
 * Executes a command via real StudioBridgeHub DO handler and verifies transport/dispatch
 * integrity (throws standard Error -> ERROR status on HTTP !== 200, error JSON, 0/wrong dispatch).
 */
export async function invokeBridgeDoCommand(body, opts = {}) {
  const dispatched = [];
  const token = opts.token || 'tok_test_bridge_1234';
  const hub = opts.hub || new StudioBridgeHub({ blockConcurrencyWhile() {} }, { STUDIO_BRIDGE_TOKEN: token });
  if (!opts.hub) {
    const customSend = opts.onSend;
    const socket = {
      readyState: 1,
      send(raw) {
        const msg = JSON.parse(raw);
        dispatched.push(msg);
        if (customSend) { customSend(msg, hub); return; }
        // Reply through the real socket handler; the DO owns settlement and cleanup.
        hub._handleBrowserMessage(socket, JSON.stringify({ id: msg.id, ok: true }));
      },
    };
    hub.sockets.add(socket);
  }
  const url = new URL(`https://bridge.internal/command?session=default&token=${token}`);
  const res = await hub._handleCommand(new Request(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-studio-token': token },
    body: JSON.stringify(body),
  }), url);
  const text = await res.text();
  if (res.status !== 200) throw new Error(`Bridge DO HTTP ${res.status}: ${text.slice(0, 200)}`);
  const json = JSON.parse(text);
  if (json.ok !== true && json.success !== true) {
    throw new Error(`Bridge DO returned error response: ${text.slice(0, 200)}`);
  }
  if (dispatched.length !== 1) {
    throw new Error(`Bridge DO expected 1 dispatched WS command, got ${dispatched.length}`);
  }
  if (dispatched[0].action !== body.action || (body.method && dispatched[0].method !== body.method)) {
    throw new Error(`Bridge DO dispatched wrong target: expected ${body.action}/${body.method}, got ${dispatched[0].action}/${dispatched[0].method}`);
  }
  return { status: res.status, json, msg: dispatched[0], dispatched };
}

export function assertCameraFrameDispatch(dispatched, { camId }) {
  assert.equal(dispatched.length, 1, 'Expected 1 dispatched bridge command');
  assert.equal(dispatched[0].method, 'camera.frame');
  const args = dispatched[0].args;
  assert.ok(Array.isArray(args) && args.length >= 2, `camera.frame args must include [camId, target]: ${JSON.stringify(args)}`);
  assert.equal(args[0], camId, `camera.frame arg[0] must equal "${camId}": ${JSON.stringify(args)}`);
  const target = args[1];
  const validTarget = target === null || target === undefined
    || (typeof target === 'string' && target.trim().length > 0)
    || (Array.isArray(target) && target.length > 0);
  assert.ok(validTarget, `Edge MCP sent raw empty array [] or invalid target for scalar targetId: ${JSON.stringify(args)}`);
  if (args.length >= 3 && args[2] !== undefined) {
    assert.ok(typeof args[2] === 'object' && !Array.isArray(args[2]), `camera.frame options must be an object: ${JSON.stringify(args)}`);
  }
}

export function assertAnimPlayDispatch(dispatched, { clip, loop }) {
  assert.equal(dispatched.length, 1, 'Expected 1 dispatched bridge command');
  assert.equal(dispatched[0].method, 'anim.play');
  const args = dispatched[0].args;
  assert.notEqual(args?.[0], clip, `Edge MCP pushed clip "${clip}" into arg 0 (agentId): ${JSON.stringify(args)}`);
  assert.ok(Array.isArray(args) && args.length >= 3, `anim.play args must include [agentId, clip, options]: ${JSON.stringify(args)}`);
  assert.ok(args[0] === null || (typeof args[0] === 'string' && args[0].length > 0), `anim.play arg[0] must be null or agentId: ${JSON.stringify(args)}`);
  assert.equal(args[1], clip, `anim.play arg[1] must equal clip "${clip}": ${JSON.stringify(args)}`);
  assert.equal(args[2]?.loop, loop, `anim.play options.loop must equal ${loop}: ${JSON.stringify(args)}`);
}

export function assertUvUnwrapDispatch(dispatched, { meshId, method }) {
  assert.equal(dispatched.length, 1, 'Expected 1 dispatched bridge command');
  assert.equal(dispatched[0].method, 'uv.unwrap', `Expected uv.unwrap, got ${dispatched[0].method}`);
  const args = dispatched[0].args;
  assert.ok(Array.isArray(args) && args.length >= 2, `uv.unwrap args must include [meshId, options]: ${JSON.stringify(args)}`);
  assert.equal(args[0], meshId, `uv.unwrap arg[0] must equal "${meshId}": ${JSON.stringify(args)}`);
  assert.equal(args[1]?.method, method, `uv.unwrap options.method must equal "${method}": ${JSON.stringify(args)}`);
}

export function validateDomainEvals(evals, budgetTiers) {
  if (!evals || typeof evals !== 'object' || Array.isArray(evals)) {
    throw new Error('domain-evals structure invalid: root must be a plain object');
  }
  if (!Array.isArray(evals.cases) || evals.cases.length === 0) {
    throw new Error('domain-evals structure invalid: cases must be a non-empty array');
  }
  const requiredFields = ['maxRenderedTris', 'maxDrawCalls', 'maxGlbMB'];
  const mismatches = [];
  for (let i = 0; i < evals.cases.length; i++) {
    const c = evals.cases[i];
    if (!c || typeof c !== 'object') throw new Error(`domain-evals case[${i}] is not an object`);
    if (typeof c.id !== 'string' || !c.id.trim()) throw new Error(`domain-evals case[${i}] missing id`);
    if (typeof c.tier !== 'string' || !c.tier.trim()) throw new Error(`domain-evals case "${c.id}" missing tier`);
    const tier = budgetTiers[c.tier];
    if (!tier) throw new Error(`Unknown tier "${c.tier}" in domain-evals case "${c.id}"`);
    if (!c.assertions || typeof c.assertions !== 'object' || Array.isArray(c.assertions)) {
      throw new Error(`domain-evals case "${c.id}" missing assertions object`);
    }
    for (const key of requiredFields) {
      const actual = c.assertions[key];
      if (typeof actual !== 'number' || !Number.isFinite(actual)) {
        mismatches.push(`${c.id}.${key} missing or invalid`);
      } else if (actual !== tier[key]) {
        mismatches.push(`${c.id}.${key}=${actual} (expected ${tier[key]})`);
      }
    }
  }
  assert.equal(mismatches.length, 0, `domain-evals mismatch vs scene-budget.js: ${mismatches.join('; ')}`);
}

export function runPythonJson(pySnippet, env = {}) {
  const out = execFileSync(PYTHON_BIN, ['-c', pySnippet], {
    cwd: ROOT,
    encoding: 'utf8',
    env: { ...process.env, ...env },
  });
  return JSON.parse(out.trim());
}

/**
 * Only treats a missing direct target file as { missing: true }.
 * Broken transitive dependencies, syntax errors, and runtime errors propagate as ERROR.
 */
export async function optionalImport(relPathFromTrack4) {
  const targetPath = fileURLToPath(new URL(relPathFromTrack4, import.meta.url));
  if (!fs.existsSync(targetPath)) {
    return { missing: true, mod: null };
  }
  return { missing: false, mod: await import(pathToFileURL(targetPath).href) };
}

export async function withFileReaderStub(fn) {
  const hadFR = Object.prototype.hasOwnProperty.call(globalThis, 'FileReader');
  const prevFR = globalThis.FileReader;
  if (typeof globalThis.FileReader !== 'function') {
    globalThis.FileReader = class NodeFileReader {
      readAsArrayBuffer(blob) {
        blob.arrayBuffer().then((buf) => {
          this.result = buf;
          if (typeof this.onloadend === 'function') this.onloadend({ target: this });
        }, (err) => {
          this.error = err;
          if (typeof this.onerror === 'function') this.onerror(err);
        });
      }
      readAsDataURL(blob) {
        blob.arrayBuffer().then((buf) => {
          const b64 = Buffer.from(buf).toString('base64');
          this.result = `data:${blob.type || 'application/octet-stream'};base64,${b64}`;
          if (typeof this.onloadend === 'function') this.onloadend({ target: this });
        }, (err) => {
          this.error = err;
          if (typeof this.onerror === 'function') this.onerror(err);
        });
      }
    };
  }
  try {
    return await fn();
  } finally {
    if (hadFR) globalThis.FileReader = prevFR;
    else delete globalThis.FileReader;
  }
}

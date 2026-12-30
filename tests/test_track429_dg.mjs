/** Track 4.2.9 D–E: exercise real exporters and MCP dispatch. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';
import * as THREE from 'three';
import { GLTFExporter } from 'three/addons/exporters/GLTFExporter.js';
import { MToonMaterial } from '@pixiv/three-vrm';
import { WebIO } from '@gltf-transform/core';
import { disposals, fixture, makeGLB } from './track4/gltf-import-fixture.mjs';
import { getEventListeners } from 'node:events';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, unlinkSync } from 'node:fs';
import { exportTool, pythonStdio } from './track4/mcp-export-stdio.mjs';
import { StudioBridgeHub } from '../cloudflare/bridge-do.js';
import { handleMcpEndpoint } from '../cloudflare/mcp-endpoint.js';
import { ROOT, withDomStubs } from './track4/test_helpers.mjs';
import { createAgent } from '../js/agent/agent-api.js';
import { syncAgentToolsToRegistry } from '../js/agent/agent-registry-sync.js';
import { StudioBridge } from '../js/core/studio-bridge.js';
import { registerCoreExporters } from '../js/exporters/export-pipeline.js';
import { CommandRegistry } from '../js/core/command-registry.js';
import { compressGlbBuffer, packGlb } from '../js/exporters/glb-compressor.js';

function exportFixture(t) {
  const f = fixture(t);
  const { exp } = f;
  // Browser FileReader adapter only; Three's real GLTFExporter writes the GLB.
  expose(t, { FileReader: class {
    async readAsArrayBuffer(blob) {
      this.result = await blob.arrayBuffer();
      this.onloadend({ target: this });
    }
  } });
  const downloads = [], toasts = [];
  t.mock.method(exp, 'triggerDownload', blob => downloads.push(blob));
  t.mock.method(exp, 'showToast', (msg, kind) => toasts.push(kind));
  return { ...f, downloads, toasts };
}

// Hold a real compressed result after encode, while the exporter is still awaiting it.
function holdCompression(t) {
  const started = Promise.withResolvers(), resume = Promise.withResolvers();
  const write = WebIO.prototype.writeBinary;
  t.mock.method(WebIO.prototype, 'writeBinary', async function (...args) {
    try {
      const bytes = await write.apply(this, args);
      assert.equal(Buffer.from(bytes).toString('ascii', 0, 4), 'glTF');
      started.resolve();
      await resume.promise;
      return bytes;
    } catch (error) {
      started.reject(error);
      throw error;
    }
  }, { times: 1 });
  return { started: started.promise, release: resume.resolve };
}

test('D: valid meshopt abort after parse must settle and never publish a late file', async t => {
  const { exp, old, downloads, toasts } = exportFixture(t);
  const gate = holdCompression(t), ac = new AbortController();
  const counts = disposals(old.geometry, old.material);
  const pending = exp.exportGLTF(null, { compression: 'meshopt', signal: ac.signal })
    .then(value => ({ value }), error => ({ error }));
  await Promise.race([gate.started, pending.then(r => { throw r.error || Error('encoder bypassed'); })]);
  ac.abort();
  const immediate = await Promise.race([pending, nextTurn()]);
  gate.release();
  const outcome = await Promise.race([pending, nextTurn().then(() => ({ stuck: true }))]);
  await nextTurn();
  assert.deepEqual(downloads, []);
  assert.ok(!toasts.includes('success'));
  assert.equal(Boolean(exp._exportInProgress), false);
  assert.deepEqual(counts, [0, 0]);
  assert.ok(!outcome.stuck, 'export promise left pending after compression settled');
  assert.equal(outcome.error?.code, 'E_CANCELLED');
  assert.equal(immediate?.error?.code, 'E_CANCELLED');
  assert.equal(getEventListeners(ac.signal, 'abort').length, 0);
});
function expose(t, fields) {
  for (const [key, value] of Object.entries(fields)) {
    const before = Object.getOwnPropertyDescriptor(globalThis, key);
    globalThis[key] = value;
    t.after(() => { if (before) Object.defineProperty(globalThis, key, before); else delete globalThis[key]; });
  }
}

async function bridgeFixture(t) {
  const f = exportFixture(t);
  const { sceneManager, engine } = f.exp;
  const app = { sceneManager, engine, exporter: f.exp };
  const agent = await createAgent(app);
  const registry = new CommandRegistry({ sceneManager, txManager: agent._tx, agent });
  app.commandRegistry = registry;
  registerCoreExporters(registry, { getExporter: () => f.exp, getSceneManager: () => sceneManager });
  await syncAgentToolsToRegistry({ commandRegistry: registry, sceneManager, agent });
  expose(t, { app, agent, commandRegistry: registry, sceneManager, exporter: f.exp });
  const bridge = new StudioBridge({ sceneManager, engine, autoConnect: false });
  return { ...f, bridge };
}

const direct = { action: 'export', format: 'glb', compression: 'meshopt', quiet: false };
const registered = { action: 'agent', method: 'export.glb', args: [{ compression: 'meshopt' }] };
for (const route of [direct, registered]) {
  test('D: ' + route.action + ' cancellation while encoding survives late completion and permits a fresh retry', t => withDomStubs(async () => {
    const { bridge, downloads, exp, toasts } = await bridgeFixture(t);
    const exports = t.mock.method(exp, 'exportGLTF');
    const gate = holdCompression(t);
    const req = { ...route, requestId: 'dg-cancel' };
    const pending = bridge.handleRequest(req);
    await Promise.race([gate.started, pending.then(r => { throw Error('premature return: ' + r.error?.code); })]);
    try {
      assert.equal(bridge.cancelRequest(req.requestId), true);
      const result = await pending;
      assert.equal(result.error?.code, 'E_CANCELLED');
      assert.ok(!result.content && !result.data);
      const underlying = exports.mock.calls[0].result;
      assert.equal(await Promise.race([underlying.catch(e => e.code), nextTurn()]), 'E_CANCELLED');
    } finally { gate.release(); }
    await nextTurn();
    assert.deepEqual(downloads, []);
    assert.ok(!toasts.includes('success'));
    // Transient cancellation is not cached. Only an explicit retry may start a second export.
    assert.equal(exports.mock.callCount(), 1);
    const retry = await bridge.handleRequest(req);
    assert.ok(retry.success || retry.ok);
    assert.equal(exports.mock.callCount(), 2);
  }));

  test('D: ' + route.action + ' distinguishes a genuine Three exporter error from cancellation', t => withDomStubs(async () => {
    const { bridge, old, exp, downloads, toasts } = await bridgeFixture(t);
    const attr = old.geometry.getAttribute('position');
    old.geometry.setAttribute('position', new THREE.BufferAttribute(new Float64Array(attr.array), 3));
    await assert.rejects(exp.exportGLTF(null, { quiet: true }), /Unsupported bufferAttribute component type: Float64Array/);
    const res = await bridge.handleRequest(route);
    assert.equal(res.error?.code, 'E_EXPORT');
    assert.ok(!res.content && !res.data);
    assert.deepEqual(downloads, []);
    assert.ok(!toasts.includes('success'));
    assert.equal(Boolean(exp._exportInProgress), false);
  }));
}

test('D: deadline crossing before timer callback blocks the final compressed result', async t => {
  const { exp, downloads, toasts } = exportFixture(t);
  const gate = holdCompression(t), deadlineAtMs = Date.now() + 30000;
  const pending = exp.exportGLTF(null, { compression: 'meshopt', deadlineAtMs });
  await Promise.race([gate.started, pending.then(() => assert.fail('encoder bypassed'))]);
  t.mock.method(Date, 'now', () => deadlineAtMs);
  gate.release();
  await assert.rejects(pending, { code: 'E_TIMEOUT' });
  assert.deepEqual(downloads, []);
  assert.ok(!toasts.includes('success'));
});

test('D: WebP bitmap arriving late closes once; no second image starts after cancellation', async t => {
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
  const source = packGlb({
    asset: { version: '2.0' }, buffers: [{ byteLength: png.length }],
    bufferViews: [{ buffer: 0, byteLength: png.length }],
    images: [0, 1].map(() => ({ mimeType: 'image/png', bufferView: 0 })),
    textures: [{ source: 0 }, { source: 1 }],
  }, png);
  const start = Promise.withResolvers(), finish = Promise.withResolvers(), ac = new AbortController();
  let opens = 0, closes = 0;
  expose(t, { createImageBitmap: async () => { opens++; start.resolve(); return finish.promise; } });
  const pending = compressGlbBuffer(source, { webp: true, quantize: false, signal: ac.signal });
  await Promise.race([start.promise, pending.then(() => assert.fail('WebP not exercised'))]);
  ac.abort();
  const outcome = await Promise.race([pending.catch(e => e.code), nextTurn()]);
  finish.resolve({ width: 1, height: 1, close() { closes++; } });
  await nextTurn();
  assert.equal(outcome, 'E_CANCELLED');
  assert.deepEqual([opens, closes], [1, 1]);
});

test('D: a real PLY callback arriving after abort cannot publish a file', async t => {
  const { exp, downloads, toasts } = exportFixture(t);
  const frame = Promise.withResolvers(), ac = new AbortController();
  expose(t, { requestAnimationFrame: frame.resolve });
  const pending = exp.exportPLY(null, { signal: ac.signal });
  const deliver = await Promise.race([frame.promise, pending.then(() => assert.fail('callback bypassed'))]);
  ac.abort();
  const outcome = await Promise.race([pending.catch(e => e.code), nextTurn()]);
  deliver();
  await nextTurn();
  assert.equal(outcome, 'E_CANCELLED');
  assert.deepEqual(downloads, []);
  assert.ok(!toasts.includes('success'));
});

test('D: all five supported modes emit valid GLB, exact byte stats, no source disposal', async t => {
  const { exp, downloads, old } = exportFixture(t);
  const counts = disposals(old.geometry, old.material);
  let raw;
  for (const compression of ['none', 'quantize', 'quantize_webp', 'meshopt', 'meshopt_webp']) {
    const result = await exp.exportGLTF(null, { compression, download: false, quiet: true });
    const { buffer, compressionStats: stats } = result;
    assert.equal(Buffer.from(buffer).toString('ascii', 0, 4), 'glTF');
    assert.equal(new DataView(buffer).getUint32(8, true), result.blob.size);
    if (compression === 'none') { raw = buffer.byteLength; continue; }
    assert.equal(stats.rawBytes, raw);
    assert.equal(stats.compressedBytes, buffer.byteLength);
    assert.ok(Number.isFinite(stats.savingsPct));
    if (compression.startsWith('meshopt')) assert.equal(stats.meshoptCompressed, true);
  }
  assert.deepEqual(counts, [0, 0]);
  assert.deepEqual(downloads, []);
});

test('D: cancellation rejects promptly but GLTFExporter keeps its borrowed state until completion', async t => {
  const { exp, old, downloads, toasts } = exportFixture(t);
  const gate = holdGlbRead(t), ac = new AbortController();
  const original = old.material;
  const pending = exp.exportGLTF(null, { signal: ac.signal }).catch(e => e.code);
  await Promise.race([gate.started, pending.then(() => assert.fail('did not reach GLB writer'))]);
  try {
    ac.abort();
    assert.equal(await Promise.race([pending, nextTurn()]), 'E_CANCELLED');
    assert.ok(exp._exportInProgress);
    await assert.rejects(exp.exportGLTF(), { code: 'E_BUSY' });
  } finally { gate.release(); await nextTurn(); }
  assert.equal(exp._exportInProgress, false);
  assert.ok(old.material === original);
  assert.ok(!toasts.includes('success'));
  assert.deepEqual(downloads, []);
});

function edgeRpc(backend) {
  const hub = { fetch: async req => Response.json(backend(await req.json())) };
  const env = { BRIDGE_HUB: { getByName: () => hub } };
  return async args => {
    const req = new Request('https://edge.test/mcp', {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-studio-token': 'dg-local' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: exportTool(args) }),
    });
    const res = await handleMcpEndpoint(req, env, new URL(req.url));
    assert.equal(res.status, 200);
    return res.json();
  };
}

function assertToolError(msg, code) {
  assert.equal(msg.error, undefined, 'expected a tool failure, not a JSON-RPC failure');
  assert.equal(msg.result.isError, true);
  const data = JSON.parse(msg.result.content[0].text);
  assert.equal(data.ok, false);
  assert.equal(data.error.code, code);
  assert.ok(data.error.message?.trim());
  assert.doesNotMatch(JSON.stringify(msg.result), /Successfully exported|Traceback/);
}
const invalid = [
  { format: 'unknown' }, { format: 'fbx', compression: 'meshopt' }, { compression: 'draco' }, { compression: 'webp' },
  { format: 'obj', compression: 'meshopt' }, { format: 1 }, { compression: null },
  { max_texture_size: 12 }, { max_texture_size: 100.5 }, { webp_quality: '0.7' },
  { webp_quality: 1.1 }, { max_texture_size: 4097 }, { save_path: false }, { not_a_parameter: true },
];

for (const transport of ['Python stdio', 'Edge']) {
  test('E: ' + transport + ' tools/call validates export end to end before dispatch', { timeout: 20000 }, async t => {
    const calls = [];
    let code, success;
    const backend = payload => {
      calls.push(payload);
      return success || { success: false, ok: false, error: { code, message: 'Export interrupted' } };
    };
    const rpc = transport === 'Edge' ? edgeRpc(backend) : await pythonStdio(t, backend);
    const file = ROOT + '/.dg-' + randomUUID() + '.glb';
    t.after(() => { if (existsSync(file)) unlinkSync(file); });
    for (const params of invalid) {
      await t.test('invalid ' + JSON.stringify(params), async () => {
        const n = calls.length;
        const msg = await rpc({ save_path: file, ...params });
        assert.equal(calls.length, n, 'invalid argument reached backend');
        assertToolError(msg, 'E_INVALID_ARG');
        assert.ok(!existsSync(file));
      });
    }
    for (code of ['E_CANCELLED', 'E_TIMEOUT', 'E_EXPORT']) {
      await t.test('backend ' + code, async () => {
        const n = calls.length;
        const msg = await rpc({ format: 'glb', compression: 'meshopt', save_path: file });
        assert.equal(calls.length, n + 1);
        assertToolError(msg, code);
        assert.ok(!existsSync(file));
      });
    }
    await t.test('null arguments are invalid, unlike omitted defaults', async () => {
      const n = calls.length;
      assertToolError(await rpc(null), 'E_INVALID_ARG');
      assert.equal(calls.length, n);
      code = 'E_TIMEOUT';
      assertToolError(await rpc(), code);
      assert.equal(calls.length, n + 1);
    });
    await t.test('wrong JSON-RPC argument containers fail at the protocol boundary', async () => {
      const n = calls.length;
      for (const body of [[], false, 43, 'format']) {
        const msg = await rpc(body);
        assert.equal(msg.error?.code, -32602);
      }
      assert.equal(calls.length, n);
    });
    await t.test('malformed base64 from a successful GLB backend is not accepted or saved', async () => {
      success = { success: true, format: 'glb', isBase64: true, content: 'not valid base64' };
      assertToolError(await rpc({ format: 'glb', save_path: file }), 'E_EXPORT');
      assert.ok(!existsSync(file));
    });
    await t.test('valid meshopt survives transport and preserves byte stats', async () => {
      const { exp } = exportFixture(t);
      const { buffer, compressionStats } = await exp.exportGLTF(null, { compression: 'meshopt', download: false, quiet: true });
      success = { success: true, format: 'glb', isBase64: true, content: Buffer.from(buffer).toString('base64'), compressionStats };
      const msg = await rpc({ format: 'glb', compression: 'meshopt', save_path: file });
      assert.ok(!msg.error && !msg.result.isError);
      const text = msg.result.content[0].text;
      if (transport === 'Edge') {
        const output = JSON.parse(text);
        assert.equal(output.content, success.content);
        assert.equal(output.compressionStats.rawBytes, compressionStats.rawBytes);
        assert.ok(!existsSync(file));
      } else {
        assert.deepEqual(readFileSync(file), Buffer.from(buffer));
        assert.ok(text.includes(String(compressionStats.rawBytes)));
      }
    });
  });
}

test('E: direct StudioBridge invalid arguments must not fall back to OBJ or GLB', t => withDomStubs(async () => {
  const { bridge, exp } = await bridgeFixture(t);
  const obj = t.mock.method(exp, 'generateOBJString');
  const gltf = t.mock.method(exp, 'exportGLTF');
  for (const args of [{ format: 'fbx' }, { compression: 'draco' }, { format: 'gltf' }, { maxTextureSize: 4097 }]) {
    const res = await bridge.handleRequest({ ...direct, ...args });
    assert.equal(res.success, false);
    assert.equal(res.error?.code, 'E_INVALID_ARG');
  }
  assert.equal(obj.mock.callCount() + gltf.mock.callCount(), 0);
}));

test('E: real stdio cancellation while HTTP is pending never publishes a late file', { timeout: 20000 }, async t => {
  const held = Promise.withResolvers(), release = Promise.withResolvers(), delivered = Promise.withResolvers();
  const success = { success: true, format: 'glb', isBase64: true, content: Buffer.from(makeGLB()).toString('base64') };
  let count = 0;
  const rpc = await pythonStdio(t, async (params, res) => {
    if (++count === 1) {
      held.resolve(params);
      res.once('finish', delivered.resolve);
      await release.promise;
    }
    return success;
  });
  const path = ROOT + '/.dg-' + randomUUID();
  const target = path + '.glb', control = path + '-control.glb';
  t.after(() => {
    release.resolve();
    for (const file of [target, control]) if (existsSync(file)) unlinkSync(file);
  });
  const id = rpc.begin({ format: 'glb', save_path: target });
  assert.equal((await held.promise).format, 'glb');
  // The SDK processes notifications/cancelled in receive order and suppresses
  // the original response. A subsequent pong is the barrier, not a delay.
  await rpc.cancelAndPing(id);
  release.resolve();
  await delivered.promise;
  const positive = await rpc({ format: 'glb', save_path: control });
  assert.ok(!positive.error && !positive.result.isError);
  assert.deepEqual(readFileSync(control), Buffer.from(makeGLB()));
  await rpc.drain();
  assert.equal(count, 2);
  assert.ok(!existsSync(target), 'cancelled worker published the first file');
  assert.equal(rpc.responses.some(msg => msg.id === id && msg.result && !msg.result.isError), false);
});
function holdGlbRead(t) {
  const started = Promise.withResolvers(), resumed = Promise.withResolvers();
  const read = FileReader.prototype.readAsArrayBuffer;
  t.mock.method(FileReader.prototype, 'readAsArrayBuffer', async function (blob) {
    started.resolve();
    await resumed.promise;
    return read.call(this, blob);
  }, { times: 1 });
  return { started: started.promise, release: resumed.resolve };
}

function captureParsedMesh(t, name) {
  let snapshot;
  const parse = GLTFExporter.prototype.parse;
  t.mock.method(GLTFExporter.prototype, 'parse', function (input, ...callbacks) {
    snapshot = input.getObjectByName(name);
    return parse.call(this, input, ...callbacks);
  }, { times: 1 });
  return () => snapshot;
}

test('D: a late cancelled VRM binary export cannot stomp a newer material edit or poison Undo', async t => {
  const f = exportFixture(t), { exp, old, studio, sm, downloads, toasts } = f;
  old.material.dispose();
  const original = old.material = new MToonMaterial({ color: new THREE.Color(0x224466) });
  const gate = holdGlbRead(t), parsedMesh = captureParsedMesh(t, old.name), ac = new AbortController();
  const pending = exp.exportGLTF(null, { signal: ac.signal }).catch(e => e.code);
  await Promise.race([gate.started, pending.then(() => assert.fail('did not reach GLB writer'))]);
  const staged = parsedMesh().material;
  const counts = disposals(original, staged);
  assert.ok(staged.isMeshStandardMaterial && staged !== original);
  try {
    ac.abort();
    assert.equal(await pending, 'E_CANCELLED');
    assert.deepEqual(counts, [0, 0]);
    studio.setColor(old, 0xf13219);
    assert.equal(old.material.color.getHex(), 0xf13219);
  } finally { gate.release(); await nextTurn(); }
  assert.equal(old.material.color.getHex(), 0xf13219, 'late VRM restore overwrote the accepted edit');
  assert.ok(old.material instanceof MToonMaterial && old.material !== staged);
  sm.undo();
  assert.ok(old.material === original && original.color.getHex() === 0x224466);
  sm.redo();
  assert.ok(old.material !== staged && old.material.color.getHex() === 0xf13219);
  assert.deepEqual(counts, [0, 1], 'only parser-owned standard material may be disposed');
  assert.deepEqual(downloads, []);
  assert.ok(!toasts.includes('success'));
});

test('D: clearScene during a cancelled GLB parse disposes both source and staged index once', async t => {
  const { exp, old, sm, downloads, toasts } = exportFixture(t);
  old.geometry.dispose();
  const source = old.geometry = new THREE.SphereGeometry(1, 16, 12).toNonIndexed();
  const gate = holdGlbRead(t), parsedMesh = captureParsedMesh(t, old.name), ac = new AbortController();
  const pending = exp.exportGLTF(null, { signal: ac.signal, indexGeometries: true }).catch(e => e.code);
  await Promise.race([gate.started, pending.then(() => assert.fail('did not reach GLB writer'))]);
  const indexed = parsedMesh().geometry;
  assert.ok(indexed !== source && indexed.index, 'optimization did not stage indexed geometry');
  const counts = disposals(source, indexed);
  let onClear;
  try {
    ac.abort();
    assert.equal(await pending, 'E_CANCELLED');
    sm.clearScene();
    onClear = counts.slice();
  } finally { gate.release(); await nextTurn(); }
  assert.deepEqual(counts, [1, 1], 'source leaked or staged index disposed twice');
  assert.deepEqual(onClear, [1, 0], 'clearScene must never dispose parser-owned index while parser is pending');
  assert.equal(Boolean(exp._exportInProgress), false);
  assert.equal(old.parent, null);
  assert.ok(!toasts.includes('success'));
  assert.deepEqual(downloads, []);
});

test('E: incoming MCP abort cancels the pending DO and browser export before GLB may publish', t =>
  withDomStubs(async () => {
    const { bridge, downloads, toasts } = await bridgeFixture(t);
    const hub = new StudioBridgeHub({ blockConcurrencyWhile() {} }, { STUDIO_BRIDGE_TOKEN: 'dg-local-bridge-fixture' });
    const gate = holdGlbRead(t), ac = new AbortController();
    const fromHub = [], fromBrowser = [], handling = [];
    const ws = {
      readyState: 1,
      send(raw) {
        const cmd = JSON.parse(raw);
        fromHub.push(cmd);
        handling.push(bridge.handleRequest(cmd).then(result => {
          fromBrowser.push({ action: cmd.action, result });
          hub._handleBrowserMessage(ws, JSON.stringify({ id: cmd.id, ...result }));
        }));
      },
    };
    hub.sockets.add(ws);
    const env = { BRIDGE_HUB: { getByName: () => hub } };
    const request = new Request('https://edge.test/mcp', {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-studio-token': 'dg-local-bridge-fixture' }, signal: ac.signal,
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: exportTool({ format: 'glb' }) }),
    });
    const pending = handleMcpEndpoint(request, env, new URL(request.url));
    await Promise.race([gate.started, pending.then(async res => assert.fail('browser GLB export did not start: ' + await res.clone().text()))]);
    assert.equal(hub.pending.size, 1);
    let middle, response;
    try {
      ac.abort();
      response = await pending;
      await nextTurn();
      middle = [hub.pending.size, hub.activeRequestIds.size, bridge._activeRequests.size];
    } finally { gate.release(); await Promise.all(handling); await nextTurn(); }
    assertToolError(await response.json(), 'E_CANCELLED');
    assert.deepEqual(middle, [0, 0, 0], 'transport returned cancel but leaked active/pending browser work');
    const [exportReq, cancelReq] = fromHub;
    assert.equal(cancelReq?.action, 'cancel');
    assert.equal(cancelReq.requestId, exportReq.requestId);
    assert.equal(fromBrowser.find(msg => msg.action === 'export')?.result.error?.code, 'E_CANCELLED');
    assert.ok(!fromBrowser.some(({ result }) => result.content || result.data?.base64));
    assert.deepEqual(downloads, []);
    assert.ok(!toasts.includes('success'));
  }));

test('E: MCP payload validation crossing deadline cannot publish a successful GLB', async t => {
  const content = Buffer.from(makeGLB()).toString('base64'), suffix = String.prototype.endsWith;
  const now = Date.now; let elapsed = 0;
  t.mock.method(Date, 'now', () => now() + elapsed);
  t.mock.method(String.prototype, 'endsWith', function (...args) {
    if (String(this) === content) elapsed = 91000; // Simulate CPU time after the bridge returns.
    return suffix.apply(this, args);
  });
  const msg = await edgeRpc(() => ({ success: true, format: 'glb', isBase64: true, content }))({ format: 'glb' });
  assert.equal(elapsed, 91000); assertToolError(msg, 'E_TIMEOUT');
  assert.ok(!JSON.stringify(msg).includes(content));
});

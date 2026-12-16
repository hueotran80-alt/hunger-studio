import assert from 'node:assert/strict';
import test from 'node:test';
import { once } from 'node:events';
import { readFileSync, writeFileSync, rmSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import * as THREE from 'three';
import { handleMcpEndpoint } from '../cloudflare/mcp-endpoint.js';
import { bootRealWorkerDO } from './test_track41_do_integration.mjs';
import { exportTool, pythonStdio } from './track4/mcp-export-stdio.mjs';
import { ROOT, withDomStubs } from './track4/test_helpers.mjs';
import { fixture, makeGLB, disposals } from './track4/gltf-import-fixture.mjs';
import { MatCapStudio } from '../js/core/matcap-studio.js';

const token = 'local-h-export-test';
const post = (url, body, signal) => new Request(url, {
  method: 'POST', signal, headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
  body: JSON.stringify(body.method ? { jsonrpc: '2.0', ...body } : body),
});

for (const transport of ['Python', 'Edge']) {
  test(transport + ' rejects corrupt GLB before publication', async t => {
    const file = ROOT + '/.h-' + crypto.randomUUID() + '.glb';
    t.after(() => rmSync(file, { force: true }));
    const valid = Buffer.from(makeGLB());
    writeFileSync(file, valid);
    let payload;
    const env = { BRIDGE_HUB: { getByName: () => ({ fetch: () => Response.json(payload) }) } };
    const rpc = transport === 'Python' ? await pythonStdio(t, () => payload) : async args => {
      const req = post('https://edge.test/mcp', { method: 'tools/call', id: 4, params: exportTool(args) });
      return (await handleMcpEndpoint(req, env, new URL(req.url))).json();
    };
    const corrupt = (offset, n) => {
      const bytes = Buffer.from(valid);
      bytes.writeUInt32LE(n, offset);
      return bytes;
    };
    const bin = 20 + valid.readUInt32LE(12);
    const noBin = corrupt(8, bin).subarray(0, bin);
    const badBuffer = Buffer.from(valid);
    const start = valid.indexOf('"buffers":[') + '"buffers":['.length;
    badBuffer.write('null'.padEnd(valid.indexOf(']', start) - start), start);
    assert.deepEqual(JSON.parse(badBuffer.toString('utf8', 20, bin)).buffers, [null]);

    for (const [label, bytes] of [
      ['garbage', Buffer.from('not glb')], ['version', corrupt(4, 1)], ['magic', corrupt(0, 1)],
      ['truncated', valid.subarray(0, -4)], ['chunk size', corrupt(12, 5)], ['json', corrupt(20, 0)],
      ['bin size', corrupt(bin, valid.length)], ['missing BIN', noBin],
      ['bad buffers', badBuffer], ['stats', valid],
    ]) {
      payload = { success: true, format: 'glb', isBase64: true, content: bytes.toString('base64') };
      if (label === 'stats') payload.compressionStats = { compressedBytes: bytes.length + 1 };
      const msg = await rpc({ format: 'glb', save_path: file });
      assert.equal(msg.result.isError, true, label);
      assert.equal(JSON.parse(msg.result.content[0].text).error.code, 'E_EXPORT');
      assert.deepEqual(readFileSync(file), valid);
    }
  });
}

test('MatCap protects multi-slot PBR across generation, undo, redo and eviction', t => withDomStubs(async () => {
  const { old, sm, scene, studio } = fixture(t);
  const cap = new MatCapStudio({ scene, sceneManager: sm });
  t.after(() => { cap.dispose(); studio._procTexClient?.dispose(); });
  document.createElement = () => ({ getContext: () => ({
    createImageData: (w, h) => ({ data: new Uint8ClampedArray(w * h * 4) }), putImageData() {},
  }) });
  const first = old.material, second = new THREE.MeshStandardMaterial();
  old.material = [first, second];
  const peer = new THREE.Mesh(new THREE.BoxGeometry(), second);
  sm.addObject(peer, null, false, false);
  const pending = studio.applyProceduralPBR(old, { slotIndex: 1, resolution: 64 });
  cap.toggleMatCapMode(true);
  const preview = old.material;
  assert.equal((await pending).updatedMeshes, 1);
  assert.ok(old.material === preview);
  const edited = old.userData.__originalMaterial[1];
  assert.ok(edited?.map && edited !== second);
  const counts = disposals(edited, edited.map, second, preview);
  cap.toggleMatCapMode(false);
  assert.ok(old.material.length === 2 && old.material[0] === first && old.material[1] === edited);
  assert.ok(peer.material === second);
  sm.undo();
  assert.ok(old.material[0] === first && old.material[1] === second);
  cap.toggleMatCapMode(true);
  sm.redo();
  assert.ok(old.material === preview && old.userData.__originalMaterial[1] === edited);
  sm.undo();
  sm.clearHistory();
  assert.deepEqual(counts, [1, 1, 0, 0]);
}));

for (const mode of ['notification', 'disconnect']) {
  test('real Worker + DO + WS stops export on ' + mode, { timeout: 15000 }, async t => {
    const edge = await bootRealWorkerDO({ token });
    const ws = new WebSocket(edge.wsBaseUrl + '/api/bridge/ws?session=h&token=' + token);
    t.after(async () => { ws.close(); await edge.close(); });
    const frames = [];
    ws.onmessage = event => frames.push(JSON.parse(event.data));
    await once(ws, 'open');
    const call = (id, signal) => fetch(post(edge.baseUrl + '/mcp?session=h', {
      id, method: 'tools/call', params: exportTool({ format: 'glb' }),
    }, signal), { signal }).then(r => r.json(), e => e.name);
    const cancel = (id, session = 'h') => fetch(post(edge.baseUrl + '/mcp?session=' + session, {
      method: 'notifications/cancelled', params: { requestId: id },
    }));
    const until = async fn => {
      for (let i = 0; i < 200 && !fn(); i++) await sleep(15);
      assert.ok(fn(), JSON.stringify(frames.map(f => f.action)));
    };
    const ac = new AbortController();
    const a = call(17, ac.signal);
    await until(() => frames.length === 1);
    const b = call('17');
    await until(() => frames.length === 2);
    if (mode === 'notification') {
      const duplicate = await call(17);
      assert.equal(JSON.parse(duplicate.result.content[0].text).error.code, 'E_DUPLICATE_REQUEST');
      await cancel(17, 'other');
      assert.equal((await cancel(17)).status, 202);
    } else ac.abort();
    await until(() => frames.some(m => m.action === 'cancel'));
    assert.equal(frames[2].requestId, frames[0].requestId);
    const stopped = await a;
    if (mode === 'notification') {
      assert.equal(stopped.result.isError, true);
      assert.equal(JSON.parse(stopped.result.content[0].text).error.code, 'E_CANCELLED');
    } else assert.equal(stopped, 'AbortError');
    // Also parse the slow streaming path after at least one heartbeat.
    if (mode === 'disconnect') await sleep(600);
    ws.send(JSON.stringify({ id: frames[1].id, success: true, format: 'glb', isBase64: true,
      content: Buffer.from(makeGLB()).toString('base64') }));
    assert.ok((await b).result.content[0].text.includes('isBase64'));
    assert.equal(frames.length, 3);
  });
}

test('PBR rejects a stale scene or slot before mutating any target', async t => {
  const { studio, sm, old } = fixture(t);
  t.after(() => studio._procTexClient?.dispose());
  const peer = new THREE.Mesh(new THREE.BoxGeometry(), [new THREE.MeshStandardMaterial()]);
  sm.addObject(peer, null, false, false);
  const first = old.material, replacement = new THREE.MeshStandardMaterial();
  const apply = () => studio.applyProceduralPBR([old, peer], { resolution: 64 });
  const pending = apply();
  peer.material[0] = replacement;
  await assert.rejects(pending, { code: 'E_TX_CONFLICT' });
  const pending2 = apply();
  sm._sceneEpoch++;
  await assert.rejects(pending2, { code: 'E_CANCELLED' });
  assert.equal(old.material, first);
  assert.equal(peer.material[0], replacement);
  assert.equal(sm.undoStack.length, 0);
});

test('PBR publishes generated attributes and leases atomically with history', async t => {
  const { studio, sm, old } = fixture(t);
  t.after(() => studio._procTexClient?.dispose());
  const original = old.material;
  const geom = old.geometry;
  geom.deleteAttribute('uv');
  geom.deleteAttribute('normal');
  const apply = () => studio.applyProceduralPBR(old, { resolution: 64, ior: 1.6 });
  const record = t.mock.method(sm, 'recordExecutedCommand', () => { throw new Error('accounting failed'); });
  await assert.rejects(apply(), /accounting failed/);
  record.mock.restore();
  const entry = [...studio._procTexClient.cache.values()][0];
  assert.equal(entry.leases, 0);
  assert.equal(old.material, original);
  assert.ok(!geom.attributes.uv && !geom.attributes.normal);
  await apply();
  const { uv, normal } = geom.attributes;
  assert.ok(uv && normal && old.material.isMeshPhysicalMaterial);
  const first = old.material;
  await apply();
  assert.equal(entry.leases, 2);
  sm.undo();
  assert.equal(old.material, first);
  sm.undo();
  assert.ok(!geom.attributes.uv && !geom.attributes.normal);
  sm.redo();
  assert.equal(geom.attributes.uv, uv);
  assert.equal(geom.attributes.normal, normal);
  sm.clearHistory();
  assert.equal(entry.leases, 1);
});

test('REST cancellation through real Edge is scoped and idempotent', { timeout: 6000 }, async t => {
  const edge = await bootRealWorkerDO({ token });
  const ws = new WebSocket(edge.wsBaseUrl + '/api/bridge/ws?session=h&token=' + token);
  t.after(async () => { ws.close(); await edge.close(); });
  await once(ws, 'open');
  const nextFrame = once(ws, 'message');
  const requestId = crypto.randomUUID();
  const pending = fetch(post(edge.baseUrl + '/api/export?session=h', { format: 'glb', requestId }));
  const first = JSON.parse((await nextFrame)[0].data);
  assert.equal(first.requestId, requestId);
  const cancel = async session => (await fetch(post(edge.baseUrl + '/api/export/cancel?session=' + session,
    { requestId }))).json();
  assert.equal((await cancel('other')).cancelled, false);
  const stopped = once(ws, 'message');
  assert.equal((await cancel('h')).cancelled, true);
  assert.equal(JSON.parse((await stopped)[0].data).action, 'cancel');
  assert.equal((await (await pending).json()).error.code, 'E_CANCELLED');
  assert.equal((await cancel('h')).cancelled, false);
});

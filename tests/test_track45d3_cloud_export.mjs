#!/usr/bin/env node
/**
 * Track 4.5D-3 Runtime Verification Suite (Export Pipeline, Cloud Privacy/CAS/Cancel, Embed, MCP Parity).
 * File: tests/test_track45d3_cloud_export.mjs
 */
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as THREE from 'three';
import { unzipSync, strFromU8 } from '../vendor/three/addons/libs/fflate.module.js';
import { MeshoptDecoder } from 'meshoptimizer/decoder';
import { OBJLoader } from 'three/addons/loaders/OBJLoader.js';
import { STLLoader } from 'three/addons/loaders/STLLoader.js';
import { PLYLoader } from 'three/addons/loaders/PLYLoader.js';
import defaultWorker from '../cloudflare/worker.js';
import { createAgent as defaultCreateAgent } from '../js/agent/agent-api.js';
import { AgentError as DefaultAgentError, toErrorObject as defaultToErrorObject } from '../js/agent/agent-core.js';
import { syncAgentToolsToRegistry } from '../js/agent/agent-registry-sync.js';
import { CommandRegistry } from '../js/core/command-registry.js';
import { StudioBridge as DefaultStudioBridge } from '../js/core/studio-bridge.js';
import { StudioExporter } from '../js/exporters/export-import.js';
import * as defaultExportLifecycle from '../js/exporters/export-lifecycle.js';
import { registerCoreExporters as defaultRegisterCoreExporters } from '../js/exporters/export-pipeline.js';
import { withGLTFLoader } from '../js/core/gltf-loader-factory.js';
import { CloudClient as DefaultCloudClient } from '../js/cloud/cloud-client.js';
import * as defaultEmbedCore from '../js/embed/embed-core.js';
import { makeSceneFixture, withDomStubs, invokeEdgeMcp, runPythonJson } from './track4/test_helpers.mjs';
await MeshoptDecoder.ready;
const BASE_CLOUD_ENV = {
  STUDIO_ENV: 'test', SUPABASE_URL: 'https://sb.test',
  SUPABASE_SERVICE_KEY: 'svc-key-test', SUPABASE_ANON_KEY: 'anon-key-test',
  COST_UPLOAD_ASSET: '5', COST_SAVE_PROJECT: '2',
};
function makeGlbBytes() {
  const doc = JSON.stringify({ asset: { version: '2.0' }, buffers: [{ byteLength: 4 }], scenes: [{ nodes: [] }], nodes: [] });
  const jb = Buffer.from(doc + ' '.repeat((4 - (doc.length % 4)) % 4));
  const total = 20 + jb.length + 12;
  const buf = Buffer.alloc(total);
  buf.write('glTF', 0); buf.writeUInt32LE(2, 4); buf.writeUInt32LE(total, 8);
  buf.writeUInt32LE(jb.length, 12); buf.write('JSON', 16); jb.copy(buf, 20);
  buf.writeUInt32LE(4, 20 + jb.length); buf.write('BIN\x00', 24 + jb.length);
  return new Uint8Array(buf);
}
async function withNodeExportStubs(fn) {
  const prevFR = globalThis.FileReader;
  const prevRaf = globalThis.requestAnimationFrame;
  globalThis.requestAnimationFrame = (cb) => setTimeout(cb, 0);
  globalThis.FileReader = class {
    readAsArrayBuffer(blob) { blob.arrayBuffer().then((buf) => { this.result = buf; this.onloadend?.({ target: this }); }); }
    readAsDataURL(blob) { blob.arrayBuffer().then((buf) => { this.result = `data:${blob.type || 'application/octet-stream'};base64,${Buffer.from(buf).toString('base64')}`; this.onloadend?.({ target: this }); }); }
  };
  try { return await fn(); } finally { globalThis.FileReader = prevFR; globalThis.requestAnimationFrame = prevRaf; }
}
function makeRichExportScene(scene, sm) {
  const geo = new THREE.BoxGeometry(1, 2, 1, 1, 2, 1);
  const n = geo.attributes.position.count;
  const si = new Uint16Array(n * 4);
  const sw = new Float32Array(n * 4);
  const mp = new Float32Array(n * 3);
  for (let i = 0; i < n; i += 1) { si[i * 4] = 0; si[i * 4 + 1] = 1; sw[i * 4] = 0.6; sw[i * 4 + 1] = 0.4; mp[i * 3 + 1] = 0.1; }
  geo.setAttribute('skinIndex', new THREE.BufferAttribute(si, 4));
  geo.setAttribute('skinWeight', new THREE.BufferAttribute(sw, 4));
  geo.morphAttributes.position = [new THREE.BufferAttribute(mp, 3)];
  const b0 = new THREE.Bone(); b0.name = 'Root';
  const b1 = new THREE.Bone(); b1.name = 'Tip'; b1.position.y = 1; b0.add(b1);
  const mesh = new THREE.SkinnedMesh(geo, new THREE.MeshStandardMaterial({ color: 0x4488ff, roughness: 0.4 }));
  mesh.name = 'HeroSkinned'; mesh.add(b0); mesh.bind(new THREE.Skeleton([b0, b1]));
  const q0 = new THREE.Quaternion();
  const q1 = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 0, 1), 0.4);
  const clip = new THREE.AnimationClip('Walk', 0.5, [new THREE.QuaternionKeyframeTrack('Tip.quaternion', [0, 0.5], [q0.x, q0.y, q0.z, q0.w, q1.x, q1.y, q1.z, q1.w])]);
  mesh.animations = [clip]; scene.animations = [clip];
  sm.addObject(mesh);
  const box = new THREE.Mesh(new THREE.BoxGeometry(2, 1, 3), new THREE.MeshStandardMaterial({ color: 0xcc6633 }));
  box.name = 'StaticBox'; box.position.set(3, 0.5, 0);
  sm.addObject(box);
  return { mesh, box, clip };
}
async function setupStudio(deps = {}) {
  const fx = makeSceneFixture();
  const { scene, sm, app, engine } = fx;
  const exporter = new StudioExporter({ scene, sceneManager: sm, engine });
  const registry = new CommandRegistry({ sceneManager: sm });
  (deps.registerCoreExporters || defaultRegisterCoreExporters)(registry, { getExporter: () => exporter, getSceneManager: () => sm, getTimelineEngine: () => app.timelineEngine });
  app.exporter = exporter; app.commandRegistry = registry; app.cloud = deps.cloud || null;
  globalThis.window.exporter = exporter; globalThis.window.commandRegistry = registry;
  globalThis.window.location = { origin: 'https://studio.test', protocol: 'https:', pathname: '/', search: '' };
  globalThis.window.__WBS_TRUSTED_EMBED_ORIGINS__ = ['https://cdn.trusted.test'];
  const agent = await (deps.createAgent || defaultCreateAgent)(app);
  registry.setRuntime({ txManager: agent._tx, agent });
  const synced = await syncAgentToolsToRegistry({ commandRegistry: registry, sceneManager: sm, agent });
  assert.equal(synced, 256, `Expected 256 synced tools, got ${synced}`);
  return { ...fx, exporter, registry, agent };
}
async function runExp01(deps) {
  await withNodeExportStubs(() => withDomStubs(async () => {
    const { scene, sm, engine, registry, agent } = await setupStudio(deps);
    const { box, mesh, clip } = makeRichExportScene(scene, sm);
    const BridgeCtor = deps.StudioBridge || DefaultStudioBridge;
    const bridge = new BridgeCtor({ sceneManager: sm, engine, autoConnect: false });
    bridge._sessionToken = 'tok_exp01';
    let runExporterCalls = 0;
    const origRun = registry.runExporter.bind(registry);
    registry.runExporter = (...a) => { runExporterCalls += 1; return origRun(...a); };
    const glbRes = await agent.export.model({ format: 'glb', compression: 'meshopt', meshoptLevel: 'medium', includeBase64: true });
    assert.equal(glbRes.ok, true, glbRes.error?.message);
    assert.equal(glbRes.data.isBase64, true);
    assert.ok(glbRes.data.compressionStats?.rawBytes > 0);
    assert.ok(runExporterCalls >= 1, 'export.model must route through CommandRegistry.runExporter');
    const glbBytes = Uint8Array.from(Buffer.from(glbRes.data.content, 'base64'));
    const gltf = await withGLTFLoader((l) => new Promise((res, rej) => l.parse(glbBytes.buffer, '', res, rej)));
    let sk = null;
    gltf.scene.traverse((o) => { if (o.isSkinnedMesh) sk = o; });
    assert.ok(sk && sk.skeleton.bones.length === 2 && sk.geometry.morphAttributes.position?.length > 0);
    assert.ok(gltf.animations.some((a) => a.name === clip.name));
    const preBridgeCalls = runExporterCalls;
    const brUsdz = await bridge.handleRequest({ action: 'export', format: 'usdz' });
    assert.equal(brUsdz.success, true, brUsdz.error?.message);
    assert.equal(brUsdz.isBase64, true, 'USDZ StudioBridge export must return isBase64=true');
    assert.ok(runExporterCalls > preBridgeCalls, 'StudioBridge case export must route through CommandRegistry.runExporter');
    assert.equal(defaultExportLifecycle.validateExportArtifact('usdz', Uint8Array.from(Buffer.from(brUsdz.content, 'base64'))).valid, true);
    const gltfRes = await agent.export.model({ format: 'gltf' });
    assert.equal(gltfRes.ok, true); assert.equal(gltfRes.data.isBase64, false);
    const gltfDoc = JSON.parse(gltfRes.data.content);
    assert.ok(gltfDoc.asset.version === '2.0' && gltfDoc.meshes.length >= 2);
    const objRes = await agent.export.model({ format: 'obj', targetId: box.userData.agentId });
    assert.equal(objRes.ok, true);
    const objSize = new THREE.Box3().setFromObject(new OBJLoader().parse(objRes.data.content)).getSize(new THREE.Vector3());
    assert.ok(Math.abs(objSize.x - 2) < 1e-3 && Math.abs(objSize.z - 3) < 1e-3);
    const stlRes = await agent.export.model({ format: 'stl', targetId: box.userData.agentId });
    assert.equal(stlRes.ok, true); assert.equal(stlRes.data.isBase64, false);
    assert.equal(new STLLoader().parse(stlRes.data.content).attributes.position.count, 36);

    const plyRes = await agent.export.model({ format: 'ply', targetId: box.userData.agentId });
    assert.equal(plyRes.ok, true, plyRes.error?.message); assert.equal(plyRes.data.isBase64, false);
    assert.ok(new PLYLoader().parse(plyRes.data.content).attributes.position.count >= 8);

    const jsonRes = await agent.export.model({ format: 'json' });
    assert.equal(jsonRes.ok, true);
    const proj = JSON.parse(jsonRes.data.content);
    assert.ok(proj.meta && Array.isArray(proj.objects) && proj.objects.length >= 2);

    const fbxRes = await agent.export.model({ format: 'fbx' });
    assert.equal(fbxRes.ok, true); assert.equal(fbxRes.data.isBase64, true);
    assert.equal(Buffer.from(fbxRes.data.content, 'base64').subarray(0, 21).toString('latin1'), 'Kaydara FBX Binary  \x00');

    const tmfRes = await agent.export.model({ format: '3mf', targetId: box.userData.agentId });
    assert.equal(tmfRes.ok, true);
    const tmfZip = unzipSync(Uint8Array.from(Buffer.from(tmfRes.data.content, 'base64')));
    assert.ok(tmfZip['[Content_Types].xml'] && tmfZip['_rels/.rels'] && tmfZip['3D/3dmodel.model']);
    assert.equal((strFromU8(tmfZip['3D/3dmodel.model']).match(/<triangle /g) || []).length, 12);

    const bvhRes = await agent.export.model({ format: 'bvh', targetId: mesh.userData.agentId });
    assert.equal(bvhRes.ok, true, bvhRes.error?.message);
    assert.ok(bvhRes.data.content.includes('HIERARCHY') && bvhRes.data.content.includes('MOTION'));

    const wbsRes = await agent.export.model({ format: 'wbs' });
    assert.equal(wbsRes.ok, true);
    const wbsBytes = Uint8Array.from(Buffer.from(wbsRes.data.content, 'base64'));
    const wbsZip = unzipSync(wbsBytes);
    assert.equal(JSON.parse(strFromU8(wbsZip['manifest.json'])).meta.packaging, 'wbs-zip-v1');
    const fx2 = makeSceneFixture();
    await new StudioExporter({ scene: fx2.scene, sceneManager: fx2.sm, engine: fx2.engine }).importProjectPackage(wbsBytes, { clearScene: true });
    assert.ok(fx2.scene.getObjectByName('StaticBox'), 'WBS round-trip must restore StaticBox');
  }));
}

async function runExp02(deps) {
  await withDomStubs(async () => {
    const lifecycle = deps.exportLifecycle || defaultExportLifecycle;
    const { scene, sm, agent, registry } = await setupStudio(deps);
    const { box } = makeRichExportScene(scene, sm);
    sm.setSelection([box]);
    const selected = await agent.export.model({ format: 'obj', selectionOnly: true });
    assert.equal(selected.ok, true, 'selected object must be exportable');
    assert.ok(!selected.data.content.includes('HeroSkinned'));
    for (const format of ['json', 'wbs']) assert.equal((await agent.export.model({format, selectionOnly:true})).ok, false);
    const meta = await agent.export.model({format:'obj', includeBase64:false});
    assert.ok(meta.ok && !('text' in meta.data) && !('content' in meta.data));
    let btoaCalls = 0;
    const origBtoa = globalThis.btoa;
    globalThis.btoa = (...a) => { btoaCalls += 1; return origBtoa(...a); };
    try {
      assert.throws(
        () => lifecycle.exportBase64(new Uint8Array(lifecycle.MAX_EXPORT_BINARY_BYTES + 1), {}, lifecycle.MAX_EXPORT_BINARY_BYTES),
        (e) => e?.code === 'E_TOO_LARGE',
        'exportBase64 must reject payload > MAX_EXPORT_BINARY_BYTES BEFORE calling btoa',
      );
      assert.equal(btoaCalls, 0, 'btoa must NOT run when payload exceeds budget');
    } finally { globalThis.btoa = origBtoa; }
    assert.throws(() => lifecycle.validateExportOptions({ format: 'stl', binary: true }), (e) => e?.code === 'E_INVALID_ARG');
    assert.throws(() => lifecycle.validateExportOptions({ format: 'bogus' }), (e) => e?.code === 'E_INVALID_ARG');
    assert.equal((await agent.export.model({ format: 'obj', targetId: 'obj_missing' })).ok, false);
    sm.setSelection([]);
    assert.equal((await agent.export.model({ format: 'obj', selectionOnly: true })).error?.code, 'E_NOT_FOUND');

    const badSamples = [
      ['gltf', JSON.stringify({ asset: { version: '2.0' } })],
      ['obj', '# header only\n'],
      ['stl', 'solid empty\nendsolid empty'],
      ['ply', 'ply\nformat ascii 1.0\nelement vertex 0\nend_header\n'],
      ['step', 'ISO-10303-21;\nHEADER;\nDATA;\nEND-ISO-10303-21;'],
      ['bvh', 'HIERARCHY\nROOT H\nMOTION\nFrames: 5\nFrame Time: 0.033\n'],
      ['fbx', Uint8Array.from(Buffer.concat([Buffer.from('Kaydara FBX Binary  \x00'), Buffer.alloc(16)]))],
      ['json', JSON.stringify({ bogus: 1 })],
    ];
    for (const [fmt, payload] of badSamples) {
      assert.throws(() => lifecycle.validateExportArtifact(fmt, payload), (e) => e?.code === 'E_EXPORT', `Negative control failed for ${fmt}`);
    }
    assert.equal((await agent.export.formats()).data.formats.length, 12);
    assert.equal(registry.listExporters().length, 12);
  });
}

async function runCld01(deps) {
  await withNodeExportStubs(() => withDomStubs(async () => {
    const CloudCtor = deps.CloudClient || DefaultCloudClient;
    const bffFetch = (deps.worker || defaultWorker).fetch;
    const uidA = '11111111-1111-1111-1111-111111111111';
    const uidB = '22222222-2222-2222-2222-222222222222';
    const projects = new Map();
    const assets = new Map();
    const refunds = [];
    const r2 = new Map();
    const mockEnv = { ...BASE_CLOUD_ENV, HUNGER_ASSETS: { async put(k, v) { r2.set(k, v); }, async get(k) { return r2.has(k) ? { body: r2.get(k) } : null; }, async delete(k) { r2.delete(k); } } };
    let injectConcurrentUpdateBeforePatch = false;
    const origFetch = globalThis.fetch;
    globalThis.fetch = async (url, init = {}) => {
      const u = String(url);
      const method = String(init.method || 'GET').toUpperCase();
      if (u.endsWith('/auth/v1/user')) {
        const tok = new Headers(init.headers).get('authorization') || '';
        if (tok.includes('userB')) return new Response(JSON.stringify({ id: uidB, email: 'b@x.io' }), { status: 200 });
        if (tok.includes('userA')) return new Response(JSON.stringify({ id: uidA, email: 'a@x.io' }), { status: 200 });
        return new Response('{}', { status: 401 });
      }
      if (u.includes('/rest/v1/cloud_users')) {
        const isB = u.includes(uidB);
        return new Response(JSON.stringify([{ id: isB ? uidB : uidA, email: isB ? 'b@x.io' : 'a@x.io' }]), { status: 200 });
      }
      if (u.endsWith('/rpc/cloud_balance')) return new Response('100', { status: 200 });
      if (u.endsWith('/rpc/cloud_stats')) return new Response(JSON.stringify({ projects: projects.size, assets: assets.size, used_bytes: 0 }), { status: 200 });
      if (u.endsWith('/rpc/cloud_charge')) return new Response('95', { status: 200 });
      if (u.endsWith('/rpc/cloud_credit')) { refunds.push(JSON.parse(init.body)); return new Response('100', { status: 200 }); }
      if (u.endsWith('/rpc/cloud_reserve_asset')) {
        const p = JSON.parse(init.body);
        assets.set(p.p_asset_id, { id: p.p_asset_id, user_id: p.p_user_id, name: p.p_name, title: p.p_title, storage_path: p.p_storage_path, content_type: p.p_content_type, size_bytes: p.p_size_bytes, public: p.p_public, created_at: new Date().toISOString() });
        return new Response(JSON.stringify({ credits: 95, created_at: new Date().toISOString() }), { status: 200 });
      }
      if (u.includes('/rest/v1/cloud_assets')) {
        const idM = u.match(/id=eq\.([^&]+)/);
        const pubOnly = u.includes('public=eq.true');
        const ownerM = u.match(/user_id=eq\.([^&]+)/);
        const rows = [...assets.values()].filter((r) => (!idM || r.id === decodeURIComponent(idM[1])) && (!pubOnly || r.public === true) && (!ownerM || r.user_id === decodeURIComponent(ownerM[1])));
        return new Response(JSON.stringify(rows), { status: 200 });
      }
      if (u.includes('/rest/v1/cloud_projects')) {
        const idM = u.match(/id=eq\.([^&]+)/);
        const updM = u.match(/updated_at=eq\.([^&]+)/);
        if (method === 'GET') { const r = idM ? projects.get(decodeURIComponent(idM[1])) : null; return new Response(JSON.stringify(r ? [r] : []), { status: 200 }); }
        if (method === 'POST') { const row = JSON.parse(init.body); if (projects.has(row.id)) return new Response('duplicate key', { status: 409 }); projects.set(row.id, row); return new Response('', { status: 201 }); }
        if (method === 'PATCH') {
          const row = projects.get(decodeURIComponent(idM[1]));
          if (injectConcurrentUpdateBeforePatch && row) { row.updated_at = '2099-01-01T00:00:00.000Z'; injectConcurrentUpdateBeforePatch = false; }
          if (!row || (updM && row.updated_at !== decodeURIComponent(updM[1]))) return new Response('[]', { status: 200 });
          Object.assign(row, JSON.parse(init.body));
          return new Response(JSON.stringify([row]), { status: 200 });
        }
      }
      return new Response('[]', { status: 200 });
    };
    try {
      const privUp = await bffFetch(new Request('https://studio.test/api/cloud/assets', {
        method: 'POST', headers: { Authorization: 'Bearer userA', 'Content-Type': 'application/json' },
        body: JSON.stringify({ fileName: 'secret.glb', dataBase64: Buffer.from(makeGlbBytes()).toString('base64') }),
      }), mockEnv);
      assert.equal(privUp.status, 200);
      const privAsset = (await privUp.json()).asset;
      assert.equal(privAsset.public, false, 'BFF MUST default public to false (private)');
      assert.equal(privAsset.url, `/api/cloud/assets/${privAsset.id}/download`);
      assert.equal((await bffFetch(new Request(`https://studio.test/api/cloud/public/assets/${privAsset.id}`), mockEnv)).status, 404);
      assert.equal((await bffFetch(new Request(`https://studio.test${privAsset.url}`, { headers: { Authorization: 'Bearer userA' } }), mockEnv)).status, 200);
      assert.equal((await bffFetch(new Request(`https://studio.test${privAsset.url}`), mockEnv)).status, 401);
      assert.equal((await bffFetch(new Request(`https://studio.test${privAsset.url}`, { headers: { Authorization: 'Bearer userB' } }), mockEnv)).status, 404);

      const created = await (await bffFetch(new Request('https://studio.test/api/cloud/projects', {
        method: 'POST', headers: { Authorization: 'Bearer userA', 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'P1', data: { meta: {}, objects: [] } }),
      }), mockEnv)).json();
      assert.equal(created.created, true);
      const denyOverwrite = await bffFetch(new Request('https://studio.test/api/cloud/projects', {
        method: 'POST', headers: { Authorization: 'Bearer userA', 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: created.project.id, name: 'P1b', overwrite: false, expectedUpdatedAt: created.project.updatedAt, data: { meta: {}, objects: [] } }),
      }), mockEnv);
      assert.equal(denyOverwrite.status, 409, 'overwrite:false on existing project MUST return 409 E_CONFLICT');
      const update = (fields, token='userA') => bffFetch(new Request('https://studio.test/api/cloud/projects', {
        method:'POST', headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},
        body:JSON.stringify({id:created.project.id, name:'Edited', data:{}, ...fields}),
      }), mockEnv);
      const revision = {expectedUpdatedAt: created.project.updatedAt, overwrite:true};
      assert.equal((await update({overwrite:true})).status,409);
      assert.equal((await update(revision,'userB')).status,404);
      assert.equal((await update({...revision,id:'missing_project'})).status,404);
      injectConcurrentUpdateBeforePatch = true;
      const casFail = await bffFetch(new Request('https://studio.test/api/cloud/projects', {
        method: 'POST', headers: { Authorization: 'Bearer userA', 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: created.project.id, name: 'P1c', overwrite: true, expectedUpdatedAt: created.project.updatedAt.replace('Z','+00:00'), data: { meta: {}, objects: [] } }),
      }), mockEnv);
      assert.equal(casFail.status, 409, 'Concurrent update between read and PATCH MUST return 409 E_CONFLICT');
      assert.equal(refunds.length, 1, 'Failed CAS update must refund credit exactly once');
      assert.equal((await update(revision)).status,409);
      assert.equal((await update({...revision,expectedUpdatedAt:'2099-01-01T00:00:00.000Z'})).status,200);

      const seenBodies = [];
      const client = new CloudCtor({
        origin: 'https://studio.test',
        fetchImpl: async (url, init) => {
          if (String(url).endsWith('/api/cloud/status')) return new Response(JSON.stringify({ success: true, enabled: true, limits: { maxAssetBytes: 64 } }), { status: 200 });
          seenBodies.push(JSON.parse(init.body));
          return new Response(JSON.stringify({ success: true, asset: { id: 'a_cli', public: false, url: '/api/cloud/assets/a_cli/download' } }), { status: 200 });
        },
      });
      client._session = { provider: 'local', accessToken: 'tok', expiresAt: 9e12, user: { id: uidA, email: 'a@x.io' } };
      await client.uploadAsset(makeGlbBytes().subarray(0, 32), 'tiny.glb');
      assert.equal(seenBodies[0].public, false, 'CloudClient.uploadAsset MUST always send explicit public:false');
      await assert.rejects(() => client.uploadAsset(new Uint8Array(128), 'big.glb', {}, { maxBytes: 64 }), (e) => e?.code === 'E_TOO_LARGE', 'Oversize upload must stop before encoding');

      const { scene, sm, agent, app } = await setupStudio(deps);
      makeRichExportScene(scene, sm);
      app.cloud = client;
      let confirms = 0;
      const origCreate = globalThis.document.createElement;
      const listeners = new Map();
      const origAppend = globalThis.document.body.append;
      const origAppendChild = globalThis.document.body.appendChild;
      globalThis.document.createElement = (tag) => {
        const node = origCreate(tag);
        node.querySelector = (sel) => {
          const child = origCreate('button');
          child.addEventListener = (ev, fn) => listeners.set(`${sel}:${ev}`, fn);
          return child;
        };
        return node;
      };
      const onModal = (el) => {
        if (String(el?.className || '').includes('agent-confirm-backdrop')) {
          confirms += 1;
          setTimeout(() => listeners.get('.agent-confirm-deny:click')?.({ isTrusted: true }), 0);
        }
      };
      globalThis.document.body.append = onModal;
      globalThis.document.body.appendChild = onModal;
      try {
        const denyPub = await agent.cloud.uploadAsset({ public: true, confirm: true });
        assert.equal(denyPub.ok, false, 'public:true upload MUST invoke real UI confirm');
        assert.equal(denyPub.error?.code, 'E_PERMISSION');
        assert.equal(confirms, 1, 'public:true upload MUST invoke real UI confirm');
      } finally {
        globalThis.document.createElement = origCreate;
        globalThis.document.body.append = origAppend;
        globalThis.document.body.appendChild = origAppendChild;
      }
    } finally { globalThis.fetch = origFetch; }
  }));
}

async function runCld02(deps) {
  await withDomStubs(async () => {
    const CloudCtor = deps.CloudClient || DefaultCloudClient;
    const AgentErr = deps.AgentError || DefaultAgentError;
    const toErr = deps.toErrorObject || defaultToErrorObject;
    const BridgeCtor = deps.StudioBridge || DefaultStudioBridge;
    let fetchCalls = 0;
    const ac = new AbortController();
    const client = new CloudCtor({
      origin: 'https://studio.test',
      fetchImpl: (url, init) => {
        if (String(url).endsWith('/api/cloud/status')) {
          return Promise.resolve(new Response(JSON.stringify({ success: true, enabled: true, freeMode: true }), { status: 200 }));
        }
        fetchCalls += 1;
        return new Promise((_res, rej) => { init?.signal?.addEventListener('abort', () => rej(new Error('aborted'))); });
      },
    });
    client._session = { provider: 'local', accessToken: 'tok_secret_123', expiresAt: 9e12, user: { id: 'u1', email: 'a@b.c' } };
    const preAc = new AbortController(); preAc.abort();
    await assert.rejects(() => client.deleteProject('proj_1234', { signal: preAc.signal }), (e) => e?.code === 'E_CANCELLED' && !e.outcomeUnknown);
    assert.equal(fetchCalls, 0, 'Pre-aborted mutation must send 0 HTTP requests');
    const p = client.deleteProject('proj_1234', { signal: ac.signal });
    setTimeout(() => ac.abort(), 15);
    await assert.rejects(() => p, (e) => e?.code === 'E_CANCELLED' && e?.outcomeUnknown === true, 'Post-dispatch abort MUST preserve outcomeUnknown:true');

    let resolveRefresh = null;
    const refreshClient = new CloudCtor({
      origin: 'https://studio.test',
      fetchImpl: (url) => {
        if (String(url).endsWith('/api/cloud/status')) return Promise.resolve(new Response(JSON.stringify({ success: true, enabled: true, supabase: { url: 'https://sb.test', anonKey: 'k' } }), { status: 200 }));
        return new Promise((r) => { resolveRefresh = r; });
      },
    });
    refreshClient._session = { provider: 'supabase', accessToken: 'old', refreshToken: 'ref', expiresAt: Date.now() - 1000, user: { id: 'u1', email: 'a@b.c' } };
    const acB = new AbortController();
    const callA = refreshClient.refreshSession();
    const callB = refreshClient.refreshSession({ signal: acB.signal });
    for (let i = 0; i < 50 && !resolveRefresh; i += 1) await new Promise((r) => setTimeout(r, 2));
    assert.equal(typeof resolveRefresh, 'function', 'refresh fetch must start');
    acB.abort();
    await assert.rejects(() => callB, (e) => e?.code === 'E_CANCELLED');
    resolveRefresh(new Response(JSON.stringify({ access_token: 'newA', refresh_token: 'ref2', expires_in: 3600, user: { id: 'u1', email: 'a@b.c' } }), { status: 200 }));
    assert.equal((await callA).accessToken, 'newA', 'Aborting caller B must NOT cancel caller A refresh');

    const errObj = toErr(new AgentErr('E_TIMEOUT', 'late', '', 'cloud.saveProject', { outcomeUnknown: true }), 'cloud.saveProject');
    assert.equal(errObj.outcomeUnknown, true, 'toErrorObject MUST preserve outcomeUnknown:true');
    const { sm, engine, agent, registry } = await setupStudio({ ...deps, cloud: client });
    const bridge = new BridgeCtor({ sceneManager: sm, engine, autoConnect: false });
    bridge._sessionToken = 'tok_br';
    registry.registerTool({
      id: 'test.slowDispatch', public: true, readOnly: false, txMode: 'external',
      handler: async (_a, execCtx) => { execCtx.markDispatched?.(); await new Promise((r) => setTimeout(r, 200)); return { ok: true }; },
    }, { replace: true });
    const brRes = await bridge.handleRequest({ action: 'agent', method: 'test.slowDispatch', args: [], timeoutMs: 25 });
    assert.equal(brRes.error?.code, 'E_TIMEOUT');
    assert.equal(brRes.error?.outcomeUnknown, true, 'StudioBridge timeout after markDispatched MUST keep outcomeUnknown:true');
    assert.equal(JSON.stringify((await agent.cloud.status()).data).includes('tok_secret_123'), false, 'cloud.status must NEVER leak session token');
  });
}

async function runEmb01(deps) {
  await withDomStubs(async () => {
    const emb = deps.embedCore || defaultEmbedCore;
    assert.equal(emb.sanitizeModelUrl('https://user:pass@studio.test/m.glb'), null, 'sanitizeModelUrl MUST reject userinfo');
    assert.equal(emb.sanitizeModelUrl('blob:https://studio.test/1', { allowBlob: false, allowExternal: false, baseOrigin: 'https://studio.test' }), null);
    assert.equal(emb.sanitizeModelUrl('/api/cloud/assets/abc123/download', { allowBlob: false, allowExternal: false, blockPrivateEndpoint: true, baseOrigin: 'https://studio.test' }), null);
    const { agent } = await setupStudio(deps);
    assert.equal((await agent.embed.validateUrl('/models/Bot_CC0.glb')).data.valid, true);
    assert.equal((await agent.embed.validateUrl('https://evil.test/m.glb')).data.valid, false);
    assert.equal((await agent.embed.buildUrl('https://user:pass@studio.test/m.glb')).ok, false);
    assert.equal((await agent.embed.buildUrl('/api/cloud/assets/a1/download')).ok, false);
    assert.equal((await agent.embed.buildUrl('https://evil.test/m.glb', { allowedOrigins: ['https://evil.test'] })).ok, false, 'Caller must NOT expand trusted origins');
    const built = await agent.embed.buildSnippet('/models/Bot_CC0.glb', { title: 'Test "Model"' });
    assert.equal(built.ok, true);
    assert.ok(built.data.url.includes('https%3A%2F%2Fstudio.test%2Fmodels%2FBot_CC0.glb'));
    assert.ok(built.data.iframe.includes('&quot;Model&quot;'));
  });
}

async function runPar01(deps) {
  await withDomStubs(async () => {
    const { agent, registry } = await setupStudio(deps);
    assert.equal(registry._tools.get('cloud.deleteProject')?.destructive, true);
    assert.equal(registry._tools.get('cloud.deleteAsset')?.requireConfirm, true);
    assert.equal(registry._tools.get('embed.buildUrl')?.readOnly, true);
    assert.equal(registry._tools.get('export.model')?.txMode, 'none');
    assert.equal(registry._tools.get('export.model')?.externalSideEffect, true);
    const direct = await agent._invokeWithContext('cloud.uploadAsset', [{ public: 'bad' }], { readOnly: true });
    assert.equal(direct.ok, false);
    assert.equal(direct.error?.code, 'E_PERMISSION', 'Adapter assertWritable must block readOnly before arg validation');
    const samples = [
      ['studio_cloud_control', { action: 'status' }],
      ['studio_cloud_control', { action: 'save_project', name: 'Demo', id: 'proj_1234', options: { overwrite: true, confirm: true } }],
      ['studio_cloud_control', { action: 'upload_asset', options: { fileName: 'a.glb' } }],
      ['studio_cloud_control', { action: 'delete_asset', id: 'asset_1234', options: { confirm: true } }],
      ['studio_embed_share', { action: 'validate_url', model_url: '/models/Bot_CC0.glb' }],
      ['studio_embed_share', { action: 'build_snippet', model_url: '/models/Bot_CC0.glb', options: { grid: false } }],
    ];
    for (const [tool, args] of samples) {
      const disp = (await invokeEdgeMcp(tool, args)).dispatched[0];
      const py = runPythonJson(`
import json
from mcp_cloud_export_tools import build_cloud_export_dispatch
from studio_mcp import _require_object
a = json.loads(${JSON.stringify(JSON.stringify(args))})
m, argv, cf = build_cloud_export_dispatch(${JSON.stringify(tool)}, a.get("action",""), a.get("id",""), a.get("name",""), a.get("model_url",""), a.get("options"), _require_object)
print(json.dumps({"method": m, "args": argv, "confirm": cf}))
`);
      assert.equal(py.method, disp.method, `Method mismatch for ${tool}/${args.action}`);
      assert.deepEqual(py.args, disp.args, `Args mismatch for ${tool}/${args.action}`);
    }
    await assert.rejects(() => invokeEdgeMcp('studio_cloud_control', { action: 'upload_asset', options: { public: 'true' } }));
  });
}

export function createTrack45D3Probes(deps = {}) {
  return [
    { id: 'EXP-01', run: () => runExp01(deps) },
    { id: 'EXP-02', run: () => runExp02(deps) },
    { id: 'CLD-01', run: () => runCld01(deps) },
    { id: 'CLD-02', run: () => runCld02(deps) },
    { id: 'EMB-01', run: () => runEmb01(deps) },
    { id: 'PAR-01', run: () => runPar01(deps) },
  ];
}

if (path.resolve(process.argv[1] || '') === fileURLToPath(import.meta.url)) {
  let passed = 0;
  for (const p of createTrack45D3Probes()) {
    try { await p.run(); console.log(`ok   ${p.id}`); passed += 1; }
    catch (err) { console.error(`FAIL ${p.id}\n${err?.stack || err}`); process.exitCode = 1; }
  }
  console.log(`\n${passed}/6 Track 4.5D-3 probes passed`);
}

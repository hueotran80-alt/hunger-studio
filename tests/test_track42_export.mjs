/**
 * Track 4.2.3 (AUD-AGT-05): Dedicated GLB compression, meshopt round-trip,
 * rawBytes stats, and strict rejection regression tests.
 */
import { glb1024 } from './track4/glb-fixture.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as THREE from 'three';
import { MeshoptDecoder } from 'meshoptimizer/decoder';
import { StudioExporter } from '../js/exporters/export-import.js';
import { optimizeGlbWithTransform } from '../js/exporters/gltf-transform-pipeline.js';
import { compressGlbBuffer } from '../js/exporters/glb-compressor.js';
import { withGLTFLoader } from '../js/core/gltf-loader-factory.js';
import { createAgent } from '../js/agent/agent-api.js';
import { StudioBridge } from '../js/core/studio-bridge.js';
import { handleMcpEndpoint } from '../cloudflare/mcp-endpoint.js';
import {
  withDomStubs,
  makeSceneFixture,
  invokeEdgeMcpRpc,
  runPythonJson,
} from './track4/test_helpers.mjs';

const ALLOWED_MODES = ['none', 'quantize', 'quantize_webp', 'meshopt', 'meshopt_webp'];

async function runCase(name, fn) {
  await fn();
  console.log(`PASS ${name}`);
}

function buildSkinnedMorphAnimatedScene(scene, sm) {
  const geo = new THREE.SphereGeometry(0.8, 32, 24);
  const posCount = geo.attributes.position.count;
  const skinIndices = new Uint16Array(posCount * 4);
  const skinWeights = new Float32Array(posCount * 4);
  const morphDelta = new Float32Array(posCount * 3);
  for (let i = 0; i < posCount; i++) {
    const y = geo.attributes.position.getY(i);
    const w1 = y > 0 ? 0.8 : 0.2;
    skinIndices[i * 4] = 0;
    skinIndices[i * 4 + 1] = 1;
    skinWeights[i * 4] = w1;
    skinWeights[i * 4 + 1] = 1 - w1;
    morphDelta[i * 3] = 0.05;
    morphDelta[i * 3 + 1] = 0.12;
  }
  geo.setAttribute('skinIndex', new THREE.BufferAttribute(skinIndices, 4));
  geo.setAttribute('skinWeight', new THREE.BufferAttribute(skinWeights, 4));
  geo.morphAttributes.position = [new THREE.BufferAttribute(morphDelta, 3)];

  const mat = new THREE.MeshStandardMaterial({ color: 0x3a86ff, roughness: 0.35, metalness: 0.25 });
  const rootBone = new THREE.Bone();
  rootBone.name = 'RootBone';
  const childBone = new THREE.Bone();
  childBone.name = 'ChildBone';
  childBone.position.set(0, 0.5, 0);
  rootBone.add(childBone);

  const skinned = new THREE.SkinnedMesh(geo, mat);
  skinned.name = 'HeroSkinned';
  skinned.add(rootBone);
  const skeleton = new THREE.Skeleton([rootBone, childBone]);
  skinned.bind(skeleton);
  skinned.morphTargetInfluences = [0.3];

  const rig = new THREE.Group();
  rig.name = 'CharacterRig';
  rig.add(skinned);
  const q0 = new THREE.Quaternion();
  const q1 = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 0, 1), Math.PI / 4);
  const clip = new THREE.AnimationClip('Walk', 1.0, [
    new THREE.QuaternionKeyframeTrack('ChildBone.quaternion', [0, 1], [q0.x, q0.y, q0.z, q0.w, q1.x, q1.y, q1.z, q1.w]),
    new THREE.NumberKeyframeTrack('HeroSkinned.morphTargetInfluences[0]', [0, 1], [0.1, 0.7]),
  ]);
  rig.animations = [clip];
  scene.animations = [clip];
  sm.addObject(rig);
  return { rig, skinned, skeleton, clip };
}

async function withFileReaderStub(fn) {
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

await MeshoptDecoder.ready;

// 1. Catalog + Edge tools/list + Python parity: exact 5 supported compression modes, zero draco/webp
await runCase('1. Catalog, Edge tools/list & Python expose only 5 supported compression modes', async () => {
  const catalogPath = path.resolve('js/agent/catalog/material-render.json');
  const catalog = JSON.parse(fs.readFileSync(catalogPath, 'utf8'));
  const catTool = catalog.find((t) => t.name === 'studio_export_model');
  assert.ok(catTool, 'studio_export_model missing in material-render.json');
  const catProp = catTool.inputSchema?.properties?.compression;
  assert.deepEqual(catProp?.enum, ALLOWED_MODES, `catalog compression.enum mismatch: ${JSON.stringify(catProp?.enum)}`);
  assert.ok(!/\bdraco\b/i.test(catProp?.description || ''), 'catalog description still mentions draco');

  const rpc = await invokeEdgeMcpRpc('tools/list', {});
  const edgeTool = (rpc.json?.result?.tools || []).find((t) => t.name === 'studio_export_model');
  assert.ok(edgeTool, 'studio_export_model missing from Edge tools/list');
  const edgeProp = edgeTool.inputSchema?.properties?.compression;
  assert.deepEqual(edgeProp?.enum, ALLOWED_MODES, `Edge tools/list compression.enum mismatch: ${JSON.stringify(edgeProp?.enum)}`);
  assert.ok(!/\bdraco\b/i.test(edgeProp?.description || ''), 'Edge tools/list description still mentions draco');

  const pyMeta = runPythonJson(`
import json, studio_mcp
print(json.dumps({"doc": studio_mcp.studio_export_model.__doc__ or ""}))
`);
  assert.ok(!/\bdraco\b/i.test(pyMeta.doc), `Python docstring still advertises draco: ${pyMeta.doc}`);
  assert.ok(pyMeta.doc.includes('meshopt_webp'), `Python docstring should mention supported modes: ${pyMeta.doc}`);
});

// 2. Python studio_export_model reports stats.rawBytes accurately
await runCase('2. Python studio_export_model reports stats.rawBytes accurately', async () => {
  const data = runPythonJson(`
import json, os, uuid, studio_mcp
calls = []
orig_req = studio_mcp._request
def fake_req(req_path, payload=None, method="GET", **kwargs):
    calls.append((req_path, payload))
    return {"success": True, "format": "glb", "isBase64": True, "content": "${glb1024}", "compressionStats": {"rawBytes": 2048, "compressedBytes": 1024, "savingsPct": 50}}
studio_mcp._request = fake_req
out_path = os.path.join(studio_mcp.WORKSPACE_ROOT, f".track42_export_{uuid.uuid4().hex}.glb")
try:
    text = studio_mcp.studio_export_model(format="glb", compression="meshopt", save_path=out_path)
finally:
    studio_mcp._request = orig_req
    if os.path.exists(out_path):
        os.unlink(out_path)
print(json.dumps({"text": text, "calls": calls}))
`);
  assert.match(data.text, /2048\s*->\s*1024 B/, `rawBytes missing from Python output: ${data.text}`);
  assert.match(data.text, /saved 50\.0%/, `savingsPct missing from Python output: ${data.text}`);
  assert.equal(data.calls[0]?.[1]?.compression, 'meshopt');
});

// 3. Unsupported compression ('draco', 'webp', 'bogus') fails loudly across Python, Edge, AgentAPI, StudioExporter
await runCase('3. Unsupported GLB compression rejected explicitly across all layers', async () => {
  for (const bad of ['draco', 'webp', 'invalid_algo']) {
    const pyRes = runPythonJson(`
import json, studio_mcp
called = []
orig_req = studio_mcp._request
studio_mcp._request = lambda *a, **kw: called.append(a) or {}
try:
    msg = studio_mcp.studio_export_model(format="glb", compression=${JSON.stringify(bad)})
finally:
    studio_mcp._request = orig_req
print(json.dumps({"msg": msg, "called": len(called)}))
`);
    assert.match(pyRes.msg, /Export Error:/, `Python did not reject '${bad}': ${pyRes.msg}`);
    assert.equal(pyRes.called, 0, `Python dispatched backend for unsupported compression '${bad}'`);

    const fakeEnv = { BRIDGE_HUB: { getByName: () => ({ fetch: async () => Response.json({ ok: true, data: {} }) }) } };
    const httpReq = new Request('https://edge.test/api/export?session=test_s&token=test_t', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-studio-token': 'test_t' },
      body: JSON.stringify({ format: 'glb', compression: bad }),
    });
    const httpRes = await handleMcpEndpoint(httpReq, fakeEnv, new URL(httpReq.url));
    assert.equal(httpRes.status, 400, `Edge /api/export must return 400 for '${bad}', got ${httpRes.status}`);

    const rpcReq = new Request('https://edge.test/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-studio-token': 'tok' },
      body: JSON.stringify({
        jsonrpc: '2.0', id: 1, method: 'tools/call',
        params: { name: 'studio_export_model', arguments: { format: 'glb', compression: bad } },
      }),
    });
    const rpcRes = await handleMcpEndpoint(rpcReq, fakeEnv, new URL(rpcReq.url));
    const rpcJson = await rpcRes.json();
    assert.equal(rpcJson?.result?.isError, true, `Edge MCP must set isError for '${bad}'`);
  }

  await withDomStubs(async () => {
    const { scene, sm, app, engine } = makeSceneFixture();
    const box = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial());
    box.name = 'SourceBox';
    sm.addObject(box);
    const exporter = new StudioExporter({ scene, sceneManager: sm, engine });
    app.exporter = exporter;
    const agent = await createAgent(app);
    const exportRes = await agent.docs.get('export.glb');
    const exportDef = exportRes?.data || exportRes;
    const compEnum = exportDef?.params?.[0]?.properties?.compression?.enum
      || exportDef?.parameters?.properties?.options?.properties?.compression?.enum
      || [];
    assert.deepEqual(compEnum, ALLOWED_MODES, `agent.manifest export.glb compression.enum mismatch: ${JSON.stringify(compEnum)}`);

    for (const bad of ['draco', 'webp']) {
      const res = await agent.export.glb({ compression: bad });
      assert.equal(res.ok, false, `agent.export.glb must reject '${bad}'`);
      assert.equal(res.error?.code, 'E_INVALID_ARG');
      await assert.rejects(
        () => exporter.exportGLTF(null, { binary: true, download: false, quiet: true, compression: bad }),
        /Unsupported GLB compression/i,
        `StudioExporter.exportGLTF must reject '${bad}'`,
      );
      assert.equal(Boolean(exporter._exportInProgress), false, '_exportInProgress leaked on invalid compression');
    }
  });
});

// 4. Real StudioExporter + agent.export.glb + StudioBridge meshopt GLB round-trip
await runCase('4. Real meshopt GLB export + re-import preserves skinned mesh, bones, morph targets & animation', async () => {
  await withFileReaderStub(() => withDomStubs(async () => {
    const { scene, sm, app, engine } = makeSceneFixture();
    const { skinned, clip } = buildSkinnedMorphAnimatedScene(scene, sm);
    const origVertCount = skinned.geometry.attributes.position.count;
    const origChildrenCount = scene.children.length;

    const exporter = new StudioExporter({ scene, sceneManager: sm, engine });
    app.exporter = exporter;
    window.exporter = exporter;

    // 4a. AgentAPI export.glb with meshopt
    const agent = await createAgent(app);
    const agentRes = await agent.export.glb({ compression: 'meshopt', includeBase64: true });
    assert.equal(agentRes.ok, true, `agent.export.glb({compression:'meshopt'}) failed: ${agentRes.error?.code} ${agentRes.error?.message}`);
    assert.equal(agentRes.data.compressionStats?.meshoptCompressed, true);
    assert.ok(agentRes.data.compressionStats?.extensionsUsed?.includes('EXT_meshopt_compression'));
    assert.ok(agentRes.data.compressionStats?.rawBytes > 0);
    assert.ok(agentRes.data.sizeBytes < agentRes.data.compressionStats.rawBytes, 'meshopt must shrink GLB');

    // Decode base64 & re-import with GLTFLoader + MeshoptDecoder
    const glbBytes = Uint8Array.from(Buffer.from(agentRes.data.base64, 'base64'));
    const gltf = await withGLTFLoader(
      (loader) => new Promise((resolve, reject) => loader.parse(glbBytes.buffer, '', resolve, reject)),
    );
    let importedSkinned = null;
    gltf.scene.traverse((obj) => { if (obj.isSkinnedMesh) importedSkinned = obj; });
    assert.ok(importedSkinned, 'Re-imported meshopt GLB missing SkinnedMesh');
    assert.equal(importedSkinned.skeleton.bones.length, 2, 'Skeleton bones lost during meshopt export');
    assert.ok(importedSkinned.geometry.morphAttributes.position?.length > 0, 'Morph targets lost during meshopt export');
    assert.ok(gltf.animations.some((a) => a.name === clip.name && a.tracks.length >= 2), 'Animation clip lost during meshopt export');
    assert.equal(scene.children.length, origChildrenCount, 'Source scene mutated by meshopt export');
    assert.equal(skinned.geometry.attributes.position.count, origVertCount, 'Source geometry mutated by meshopt export');

    // 4b. StudioBridge export command returns rawBytes & valid meshopt GLB
    const bridge = new StudioBridge({ sceneManager: sm, engine, autoConnect: false });
    bridge._sessionToken = 'test-session';
    const bridgeRes = await bridge.handleRequest({ action: 'export', format: 'glb', compression: 'meshopt' });
    assert.equal(bridgeRes.success, true, `StudioBridge export failed: ${bridgeRes.error}`);
    assert.equal(bridgeRes.isBase64, true);
    assert.ok(bridgeRes.compressionStats?.rawBytes > 0);
    assert.equal(bridgeRes.compressionStats?.meshoptCompressed, true);
  }));
});

// 5. Encoder error propagation & AbortSignal cancellation (no silent fallback, no stuck lock)
await runCase('5. GLB encoder failure and cancellation fail explicitly without silent fallback or stuck lock', async () => {
  await assert.rejects(
    () => optimizeGlbWithTransform(new Uint8Array([1, 2, 3, 4]), { meshopt: true }),
    /./,
    'Corrupt GLB input must throw instead of silently returning raw bytes',
  );
  await assert.rejects(
    () => compressGlbBuffer(new Uint8Array([1, 2, 3, 4]), { meshopt: true }),
    /./,
    'compressGlbBuffer must propagate encoder/parser failure',
  );

  await withDomStubs(async () => {
    const { scene, sm, engine } = makeSceneFixture();
    buildSkinnedMorphAnimatedScene(scene, sm);
    const exporter = new StudioExporter({ scene, sceneManager: sm, engine });
    const ac = new AbortController();
    ac.abort();
    await assert.rejects(
      () => exporter.exportGLTF(null, { binary: true, compression: 'meshopt', download: false, quiet: true, signal: ac.signal }),
      (err) => err?.name === 'AbortError',
      'Aborted GLB export must reject with AbortError',
    );
    assert.equal(Boolean(exporter._exportInProgress), false, '_exportInProgress must stay false after abort');
  });
});

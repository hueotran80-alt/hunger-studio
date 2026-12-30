import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as THREE from 'three';
import { GLTFExporter } from 'three/addons/exporters/GLTFExporter.js';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { parseGlb, packGlb, compressGlbBuffer } from '../js/exporters/glb-compressor.js';
import { createThinkingStreamFilter, parseOpenAiSseStream } from '../js/ai/sse-stream-parser.js';
import worker from '../cloudflare/worker.js';

if (typeof globalThis.FileReader === 'undefined') {
  globalThis.FileReader = class FileReaderShim {
    constructor() { this.result = null; this.onloadend = null; this.onerror = null; }
    readAsArrayBuffer(blob) {
      blob.arrayBuffer().then(
        (buf) => { this.result = buf; this.onloadend?.(); },
        (err) => { this.onerror?.(err); }
      );
    }
  };
}

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

let passed = 0;
async function test(name, fn) {
  try {
    await fn();
    console.log(`ok   ${name}`);
    passed++;
  } catch (err) {
    console.error(`FAIL ${name}\n${err?.stack || err}`);
    process.exitCode = 1;
  }
}

await test('C1 GLB Compression: KHR_mesh_quantization + EXT_texture_webp & GLTFLoader round-trip', async () => {
  const scene = new THREE.Scene();

  // Polyfilled 2D image bytes check in Node (create a PNG via tiny valid buffer in DataTexture or build geometry-heavy scene + patch image post-export)
  const sphere = new THREE.Mesh(
    new THREE.SphereGeometry(1.25, 32, 24),
    new THREE.MeshStandardMaterial({ color: 0x3b82f6, roughness: 0.35 })
  );
  sphere.name = 'MainSphere';
  sphere.position.set(1.5, 0.8, -0.4);
  sphere.rotation.set(0.2, 0.5, 0.1);

  const parent = new THREE.Group();
  parent.name = 'AnimGroup';
  const box = new THREE.Mesh(
    new THREE.BoxGeometry(0.8, 1.4, 0.6, 8, 8, 8),
    new THREE.MeshStandardMaterial({ color: 0xeab308, metalness: 0.4, roughness: 0.4 })
  );
  box.name = 'AnimatedBox';
  parent.add(box);

  // SkinnedMesh must NEVER be quantized
  const bone0 = new THREE.Bone();
  const bone1 = new THREE.Bone();
  bone1.position.y = 1;
  bone0.add(bone1);
  const skel = new THREE.Skeleton([bone0, bone1]);
  const skinGeo = new THREE.BoxGeometry(0.5, 1.0, 0.5, 2, 2, 2);
  const vCount = skinGeo.attributes.position.count;
  const skinIndices = new Uint16Array(vCount * 4);
  const skinWeights = new Float32Array(vCount * 4);
  for (let i = 0; i < vCount; i++) {
    skinIndices[i * 4] = 0;
    skinWeights[i * 4] = 1;
  }
  skinGeo.setAttribute('skinIndex', new THREE.BufferAttribute(skinIndices, 4));
  skinGeo.setAttribute('skinWeight', new THREE.BufferAttribute(skinWeights, 4));
  const skinned = new THREE.SkinnedMesh(skinGeo, new THREE.MeshStandardMaterial({ color: 0xffffff }));
  skinned.name = 'SkinnedRig';
  skinned.add(bone0);
  skinned.bind(skel);

  scene.add(sphere, parent, skinned);
  const clip = new THREE.AnimationClip('SlideAnim', 1.0, [
    new THREE.VectorKeyframeTrack('AnimGroup.position', [0, 1], [0, 0, 0, 2, 0, 0]),
  ]);

  const exporter = new GLTFExporter();
  const rawGlb = await new Promise((resolve, reject) => {
    exporter.parse(scene, resolve, reject, { binary: true, animations: [clip] });
  });

  // Inject 2 embedded PNG images into raw GLB (1 color baseColorTexture + 1 normalTexture) to test EXT_texture_webp & data-map guard
  const parsedRaw = parseGlb(rawGlb);
  const bigFakePngColor = new Uint8Array(4096).fill(0x89);
  const bigFakePngNormal = new Uint8Array(4096).fill(0x77);
  const baseOffset = parsedRaw.binBytes.byteLength;
  const combinedBin = new Uint8Array(baseOffset + bigFakePngColor.byteLength + bigFakePngNormal.byteLength);
  combinedBin.set(parsedRaw.binBytes, 0);
  combinedBin.set(bigFakePngColor, baseOffset);
  combinedBin.set(bigFakePngNormal, baseOffset + bigFakePngColor.byteLength);

  parsedRaw.json.bufferViews = parsedRaw.json.bufferViews || [];
  const bvColorIdx = parsedRaw.json.bufferViews.length;
  parsedRaw.json.bufferViews.push({ buffer: 0, byteOffset: baseOffset, byteLength: bigFakePngColor.byteLength });
  const bvNormalIdx = parsedRaw.json.bufferViews.length;
  parsedRaw.json.bufferViews.push({ buffer: 0, byteOffset: baseOffset + bigFakePngColor.byteLength, byteLength: bigFakePngNormal.byteLength });

  parsedRaw.json.images = [
    { bufferView: bvColorIdx, mimeType: 'image/png', name: 'AlbedoColor' },
    { bufferView: bvNormalIdx, mimeType: 'image/png', name: 'TangentNormal' },
  ];
  parsedRaw.json.textures = [{ source: 0 }, { source: 1 }];
  if (parsedRaw.json.materials?.[0]?.pbrMetallicRoughness) {
    parsedRaw.json.materials[0].pbrMetallicRoughness.baseColorTexture = { index: 0 };
    parsedRaw.json.materials[0].normalTexture = { index: 1 };
  }
  parsedRaw.json.buffers[0].byteLength = combinedBin.byteLength;
  const enrichedRaw = packGlb(parsedRaw.json, combinedBin);

  let webpCallCount = 0;
  const compressed = await compressGlbBuffer(enrichedRaw, {
    quantize: true,
    webp: true,
    lossyDataMaps: false,
    encodeWebp: async (bytes, mimeType) => {
      webpCallCount++;
      assert.equal(mimeType, 'image/png');
      assert.equal(bytes.byteLength, 4096);
      const out = new Uint8Array(512);
      out[0] = 0x52; out[1] = 0x49; out[2] = 0x46; out[3] = 0x46; // 'RIFF'
      out[8] = 0x57; out[9] = 0x45; out[10] = 0x42; out[11] = 0x50; // 'WEBP'
      return out;
    },
  });

  assert.equal(webpCallCount, 1, 'Normal map must NOT be WebP-encoded when lossyDataMaps=false');
  assert.ok(compressed.stats.savingsPct >= 25, `Expected >=25% savings on mixed skinned+normal scene, got ${compressed.stats.savingsPct}%`);
  assert.ok(compressed.stats.quantizedMeshes >= 2);
  assert.equal(compressed.stats.webpImages, 1);

  const parsedOut = parseGlb(compressed.buffer);
  assert.ok(parsedOut.json.extensionsUsed.includes('KHR_mesh_quantization'));
  assert.ok(parsedOut.json.extensionsRequired.includes('KHR_mesh_quantization'));
  assert.ok(parsedOut.json.extensionsUsed.includes('EXT_texture_webp'));
  assert.equal(parsedOut.json.images[0].mimeType, 'image/webp');
  assert.equal(parsedOut.json.images[1].mimeType, 'image/png');
  assert.equal(parsedOut.json.textures[0].extensions?.EXT_texture_webp?.source, 0);
  assert.equal(parsedOut.json.textures[0].source, undefined);
  assert.ok(parsedOut.json.extensionsRequired.includes('EXT_texture_webp'));

  // Check SkinnedRig kept float POSITION accessor (5126) while MainSphere was quantized (5122)
  const skinnedMeshDef = parsedOut.json.meshes.find((m) => m.primitives?.[0]?.attributes?.JOINTS_0 !== undefined);
  assert.ok(skinnedMeshDef);
  const skinnedPosAcc = parsedOut.json.accessors[skinnedMeshDef.primitives[0].attributes.POSITION];
  assert.equal(skinnedPosAcc.componentType, 5126, 'SkinnedMesh POSITION must remain Float32');

  // Round-trip world bounding box check through Three.js GLTFLoader (without images because fake bytes aren't valid PNG pixels)
  parsedOut.json.materials.forEach((m) => {
    if (m.pbrMetallicRoughness) delete m.pbrMetallicRoughness.baseColorTexture;
    delete m.normalTexture;
  });
  delete parsedOut.json.textures;
  delete parsedOut.json.images;
  parsedOut.json.extensionsUsed = parsedOut.json.extensionsUsed.filter((e) => e !== 'EXT_texture_webp');
  parsedOut.json.extensionsRequired = parsedOut.json.extensionsRequired.filter(e => e !== 'EXT_texture_webp');
  const noTexGlb = packGlb(parsedOut.json, parsedOut.binBytes);

  const loader = new GLTFLoader();
  const gltf = await new Promise((resolve, reject) => loader.parse(noTexGlb, '', resolve, reject));
  gltf.scene.updateMatrixWorld(true);
  const loadedSphere = gltf.scene.getObjectByName('MainSphere');
  assert.ok(loadedSphere);
  sphere.updateMatrixWorld(true);
  const origBox = new THREE.Box3().setFromObject(sphere);
  const loadedBox = new THREE.Box3().setFromObject(loadedSphere);
  assert.ok(origBox.min.distanceTo(loadedBox.min) < 0.02);
  assert.ok(origBox.max.distanceTo(loadedBox.max) < 0.02);
  assert.equal(gltf.animations.length, 1);
  assert.equal(gltf.animations[0].name, 'SlideAnim');
});

await test('C2 SSE Parser: handles split chunks, <think> tag stripping, code fences, and AbortSignal', async () => {
  const filter = createThinkingStreamFilter();
  const c1 = filter.push('<thi');
  const c2 = filter.push('nk>internal plan step</th');
  const c3 = filter.push('ink>Xin chao! ');
  const c4 = filter.push('Day la mo hinh:\n```javascript\nstudio.addCube();\nstudio.addSphere();\n```\nHoan tat.');
  const c5 = filter.flush();

  const fullExplanation = c1.explanationDelta + c2.explanationDelta + c3.explanationDelta + c4.explanationDelta + c5.explanationDelta;
  assert.equal(fullExplanation.includes('internal plan step'), false);
  assert.ok(fullExplanation.includes('Xin chao!'));
  assert.ok(fullExplanation.includes('Hoan tat.'));
  assert.equal(fullExplanation.includes('studio.addCube'), false);
  assert.ok(c4.codeLineCount >= 2);

  // Full ReadableStream WHATWG SSE parse with split lines + reasoning_content + comments + [DONE]
  const sseChunks = [
    'data: {"model":"gemini-3.5-flash","choices":[{"delta":{"reasoning_content":"hidden thoughts"}}]}\n\n',
    'data: {"choices":[{"delta":{"content":"<think>sup"}}]}\n\ndata: {"choices":[{"delta":{"con',
    'tent":"pressed</think>Hello "}}]}\n\n: keepalive comment\n\n',
    'data: {"choices":[{"delta":{"content":"World!\\n```js\\nconst a = 1;\\n```"}}]}\n\ndata: [DONE]\n\n',
  ];
  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    start(ctrl) {
      for (const s of sseChunks) ctrl.enqueue(encoder.encode(s));
      ctrl.close();
    },
  });

  let thinkingSeen = false;
  let codeLines = 0;
  let prose = '';
  const parsed = await parseOpenAiSseStream(stream, {
    onTextDelta: (d) => { prose += d; },
    onThinkingState: (t) => { if (t) thinkingSeen = true; },
    onCodeProgress: (n) => { codeLines = Math.max(codeLines, n); },
  });
  assert.equal(parsed.completed, true);
  assert.equal(thinkingSeen, true);
  assert.equal(prose.trim(), 'Hello World!');
  assert.ok(parsed.cleanText.includes('Hello World!'));
  assert.ok(parsed.cleanText.includes('const a = 1;'));
  assert.equal(parsed.cleanText.includes('suppressed'), false);
  assert.ok(codeLines >= 1);

  // Malformed JSON data event between valid deltas MUST fail closed with E_SSE_MALFORMED_JSON
  const malformedStream = new ReadableStream({
    start(ctrl) {
      ctrl.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"A"}}]}\n\ndata: {bad_json}\n\ndata: [DONE]\n\n'));
      ctrl.close();
    },
  });
  await assert.rejects(
    () => parseOpenAiSseStream(malformedStream),
    (err) => err?.code === 'E_SSE_MALFORMED_JSON',
  );

  // AbortSignal cancels stream cleanly
  const ac = new AbortController();
  const neverEnding = new ReadableStream({
    pull() { return new Promise(() => {}); },
  });
  setTimeout(() => ac.abort(), 15);
  await assert.rejects(
    () => parseOpenAiSseStream(neverEnding, { signal: ac.signal }),
    (err) => err?.name === 'AbortError'
  );
});

await test('C2 Cloudflare Worker /api/ai/chat SSE streaming + failover + JSON fallback', async () => {
  const origFetch = globalThis.fetch;
  let callIndex = 0;
  globalThis.fetch = async (url, init) => {
    callIndex++;
    const body = JSON.parse(init.body);
    assert.equal(body.stream, true);
    if (callIndex === 1) {
      return new Response(
        JSON.stringify({ error: { type: 'rate_limit_exceeded', code: 'rate_limit_exceeded', message: 'rpm' } }),
        { status: 429, headers: { 'Content-Type': 'application/json' } }
      );
    }
    const sse = 'data: {"choices":[{"delta":{"content":"Streamed OK"}}]}\n\ndata: [DONE]\n';
    return new Response(sse, { status: 200, headers: { 'Content-Type': 'text/event-stream; charset=utf-8' } });
  };

  try {
    const req = new Request('https://hunger.id.vn/api/ai/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        provider: 'openai',
        stream: true,
        messages: [{ role: 'user', content: 'Tao khoi lap phuong' }],
      }),
    });
    const env = {
      ENVIRONMENT: 'staging',
      OPENAI_API_KEYS: 'key-bad,key-good',
      ASSETS: { fetch: async () => new Response('not found', { status: 404 }) },
    };
    const resp = await worker.fetch(req, env, {});
    assert.equal(resp.status, 200);
    assert.equal(callIndex, 2, 'Should fail over from key 1 (429) to key 2 before returning SSE');
    assert.ok(resp.headers.get('content-type').includes('text/event-stream'));
    const bodyText = await resp.text();
    assert.ok(bodyText.includes('Streamed OK'));
  } finally {
    globalThis.fetch = origFetch;
  }
});

await test('Inline delivery decodes to the same Float32 attributes and uses the shorter real URL payload', async () => {
  const { chooseGlbDelivery } = await import('../js/exporters/glb-delivery.js');
  const { withGLTFLoader } = await import('../js/core/gltf-loader-factory.js');
  const { encodeSharePayload, decodeSharePayload } = await import('../js/embed/embed-core.js');
  const mesh = new THREE.Mesh(new THREE.TorusGeometry(2,.16,16,56),new THREE.MeshStandardMaterial());
  const raw = await new GLTFExporter().parseAsync(mesh,{binary:true});
  const { buffer, stats } = await chooseGlbDelivery(raw);
  assert.ok(stats.meshoptCompressed && buffer.byteLength < raw.byteLength);
  const link = await chooseGlbDelivery(raw,{},encodeSharePayload);
  assert.equal(link.payload.length,Math.min((await encodeSharePayload(raw)).length,(await encodeSharePayload(buffer)).length));
  // A link that cannot be copied must not influence the file download.
  const tooBig = await chooseGlbDelivery(raw,{}, data => encodeSharePayload(data,64));
  assert.equal(tooBig.payload,null);
  assert.deepEqual(new Uint8Array(tooBig.buffer),new Uint8Array(buffer));
  const bytes = await decodeSharePayload(link.payload);
  assert.deepEqual(bytes,new Uint8Array(link.buffer));
  for (const data of [buffer, link.buffer]) {
    const gltf = await withGLTFLoader(loader => loader.parseAsync(data,''));
    const g = gltf.scene.getObjectByProperty('isMesh', true).geometry;
    assert.deepEqual(g.index.array,mesh.geometry.index.array);
    for (const k of ['position','normal','uv']) assert.deepEqual(g.attributes[k].array,mesh.geometry.attributes[k].array);
  }
  await assert.rejects(withGLTFLoader(l => l.parseAsync(buffer,''), {meshopt:false}),/meshopt/i);
  const {json,binBytes} = parseGlb(raw);
  json.extensionsUsed = json.extensionsRequired = ['VENDOR_unavailable'];
  await assert.rejects(withGLTFLoader(l => l.parseAsync(packGlb(json,binBytes),'')),/VENDOR_unavailable/);
  json.extensionsUsed = json.extensionsRequired = [];
  json.images = [{uri:'omitted.png'}];
  await assert.rejects(withGLTFLoader(l => l.parseAsync(packGlb(json,binBytes),''), {selfContained:true}),/external assets/);
  delete json.images;
  json.bufferViews[0].byteLength += binBytes.length;
  await assert.rejects(withGLTFLoader(l => l.parseAsync(packGlb(json,binBytes),'')),/range/);
});

await test('Wave C wiring check: C1/C2 and C3 Community Seed wired cleanly (STEM removed)', () => {
  const exportDlgSrc = fs.readFileSync(path.join(ROOT, 'js/ui/export-dialog.js'), 'utf8');
  assert.ok(exportDlgSrc.includes('id="exp-dlg-compression"'));
  assert.ok(exportDlgSrc.includes('id="exp-dlg-estimate"'));

  assert.equal(fs.existsSync(path.join(ROOT, 'js/ui/stem-tutor-ui.js')), false, 'STEM tutor UI must be removed');
  assert.equal(fs.existsSync(path.join(ROOT, 'js/education')), false, 'STEM education directory must be removed');
  assert.equal(fs.existsSync(path.join(ROOT, 'js/cloud/community-seed.js')), true, 'Track C3 Community Seed must be present');
});

console.log(`Passed ${passed} Wave C checks.`);

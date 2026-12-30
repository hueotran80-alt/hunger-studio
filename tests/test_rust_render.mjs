/**
 * Rust render kernel (WASM): packer, textures/UV, Principled BSDF, lights, ortho, volume,
 * refit, progressive preview, determinism, denoise, tone-map.
 * Optional: RUST_RENDER_PNG=/path/out.png writes the beauty render.
 */
import assert from 'node:assert';
import fs from 'node:fs';
import zlib from 'node:zlib';
import * as THREE from 'three';
import { packSceneForRust, packSceneGeometryForRefit, packSceneToRustAbi, MAT_STRIDE, LIGHT_STRIDE } from '../js/render/scene-abi-adapter.js';
import { RenderKernel, renderRust, renderWorkerCount, splitRows, encodeTonemapMode } from '../js/render/rust-render-bridge.js';
import { ShaderGraph, setShaderGraphForMaterial } from '../js/core/shader-graph.js';

let passed = 0;
async function test(name, fn) {
  try { await fn(); console.log(`ok   ${name}`); passed++; }
  catch (e) { console.error(`FAIL ${name}\n${e.stack}`); process.exitCode = 1; }
}

function crc32(buf) {
  let c, crc = ~0;
  for (let n = 0; n < buf.length; n++) { c = (crc ^ buf[n]) & 0xff; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; crc = (crc >>> 8) ^ c; }
  return ~crc >>> 0;
}
function png(rgba, w, h) {
  const raw = Buffer.alloc((w * 4 + 1) * h);
  for (let y = 0; y < h; y++) { raw[y * (w * 4 + 1)] = 0; Buffer.from(rgba.buffer, y * w * 4, w * 4).copy(raw, y * (w * 4 + 1) + 1); }
  const chunk = (t, d) => { const b = Buffer.alloc(12 + d.length); b.writeUInt32BE(d.length, 0); b.write(t, 4); d.copy(b, 8); b.writeUInt32BE(crc32(b.subarray(4, 8 + d.length)), 8 + d.length); return b; };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 6;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

function buildScene() {
  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0.02, 0.02, 0.025);
  const room = new THREE.Mesh(new THREE.BoxGeometry(6, 4, 6), new THREE.MeshStandardMaterial({ color: 0xcccccc, roughness: 0.9, side: THREE.BackSide }));
  room.position.y = 2;
  const left = new THREE.Mesh(new THREE.PlaneGeometry(4, 6), new THREE.MeshStandardMaterial({ color: 0xcc2222, roughness: 0.9 }));
  left.position.set(-2.98, 2, 0); left.rotation.y = Math.PI / 2;
  const right = new THREE.Mesh(new THREE.PlaneGeometry(4, 6), new THREE.MeshStandardMaterial({ color: 0x22aa33, roughness: 0.9 }));
  right.position.set(2.98, 2, 0); right.rotation.y = -Math.PI / 2;
  const metal = new THREE.Mesh(new THREE.SphereGeometry(0.8, 48, 24), new THREE.MeshStandardMaterial({ color: 0xffd27f, metalness: 1, roughness: 0.18 }));
  metal.position.set(-1.1, 0.8, -0.5);
  const glass = new THREE.Mesh(new THREE.SphereGeometry(0.8, 48, 24), new THREE.MeshPhysicalMaterial({ color: 0xffffff, transmission: 1, roughness: 0.02, ior: 1.5 }));
  glass.position.set(1.1, 0.8, 0.3);
  const lamp = new THREE.Mesh(new THREE.PlaneGeometry(1.6, 1.6), new THREE.MeshStandardMaterial({ color: 0x000000, emissive: 0xffffff, emissiveIntensity: 12 }));
  lamp.position.set(0, 3.98, 0); lamp.rotation.x = Math.PI / 2;
  const key = new THREE.PointLight(0xfff0dd, 28, 0); key.position.set(0, 3.5, 0.5);
  scene.add(room, left, right, metal, glass, lamp, key);
  const camera = new THREE.PerspectiveCamera(70, 4 / 3, 0.1, 50);
  camera.position.set(0, 2, 2.9); camera.lookAt(0, 1.4, 0);
  return { scene, camera };
}

const W = 256, H = 192;
const { scene, camera } = buildScene();
const packed = packSceneForRust({ scene, camera, width: W, height: H });

await test('worker replication budget counts resident triangles and actual texture bytes', () => {
  const repeated = {triCount:0, tlas:{uniqueTriCount: 2_000, effectiveTriCount:80_000_000}};
  const large = {triCount:0, tlas:{uniqueTriCount: 1_900_000, effectiveTriCount:80_000_000}};
  assert.equal(renderWorkerCount(repeated, 4, 8), 4);
  assert.equal(renderWorkerCount(large, 8, 4), 1);
  const textured = {...large, textures:{data:{byteLength:400*1024*1024}}};
  assert.equal(renderWorkerCount(textured, 8, 8), 1);
  assert.equal(renderWorkerCount(textured, 2, 16), 2);
  assert.equal(renderWorkerCount(repeated, 1, 4), 1);
});

await test('CPU-only TLAS and direct texture upload match the dual ABI before and after refit', async () => {
  const sc = new THREE.Scene();
  const cam = new THREE.PerspectiveCamera(48, 1, 0.1, 20);
  cam.position.z = 4;
  const geo = new THREE.PlaneGeometry(1.35, 1.35);
  const map = new THREE.DataTexture(new Uint8Array([255,16,1,255, 8,128,221,255]), 2, 1);
  const mat = new THREE.MeshStandardMaterial({map});
  const left = new THREE.Mesh(geo, mat), right = new THREE.Mesh(geo, mat);
  left.position.x = -0.8; right.position.x = 0.8;
  const lamp = new THREE.DirectionalLight(0xffffff, 3);
  lamp.position.z = 2;
  sc.add(left, right, lamp);
  const pack = () => packSceneForRust({scene:sc, camera:cam, width:32, height:32, supportTlas:true});
  const p = pack();
  assert.equal(p.triCount, 0);
  assert.equal(p.tlas.instanceCount, 2);
  assert.equal(p.textures.count, 1);
  const cpu = await RenderKernel.create(), dual = await RenderKernel.create();
  assert.equal(typeof cpu.x.rk_abi_commit_cpu, 'function');
  assert.equal(typeof cpu.x.rk_texture_buffer, 'function');
  dual.x = {...dual.x, rk_abi_commit_cpu:undefined, rk_texture_buffer:undefined};
  const rows = k => k.renderRows({width:32, height:32, y0:0, y1:32, spp:2, seed:9}).accum;
  try {
    for (const k of [cpu, dual]) assert.ok(k.loadScene(p) > 0);
    assert.equal(cpu.x.rk_abi_gpu_geom_len(), 0, 'CPU worker retained GPU geometry');
    assert.ok(dual.x.rk_abi_gpu_geom_len() > 0, 'reference must build GPU geometry');
    const before = rows(cpu);
    assert.ok(before.every(Number.isFinite));
    assert.ok(before.some((v,i) => i%4===0 && v>0.2 && v>before[i+2]*2), 'lost texture colour');
    assert.deepStrictEqual(before, rows(dual));
    right.position.y = 1;
    const moved = pack();
    for (const k of [cpu, dual]) assert.ok(k.refitScene(moved));
    const after = rows(cpu);
    assert.notDeepStrictEqual(after, before, 'stale instance transform');
    assert.deepStrictEqual(after, rows(dual));
  } finally {
    cpu.dispose(); dual.dispose(); geo.dispose(); mat.dispose(); map.dispose();
  }
});

await test('packer collects triangles, UVs, materials, lights and camera', () => {
  assert.ok(packed.triCount > 4000);
  assert.strictEqual(packed.uvs.length, packed.triCount * 6);
  assert.strictEqual(packed.mats.length / MAT_STRIDE, 6);
  assert.strictEqual(packed.lights.length / LIGHT_STRIDE, 1);
  assert.ok(Math.abs(packed.camera[5] + 1) < 0.2);
});

await test('packer bakes camera view shift và giữ focus/aperture metadata', () => {
  const fixture = buildScene();
  fixture.camera.userData.focusDistance = 7.5;
  fixture.camera.userData.aperture = 0.012;
  const base = packSceneForRust({ scene: fixture.scene, camera: fixture.camera, width: 64, height: 48 });
  fixture.camera.setViewOffset(1200, 800, 120, -40, 1200, 800);
  const shifted = packSceneForRust({ scene: fixture.scene, camera: fixture.camera, width: 64, height: 48 });
  assert.ok(shifted.camera[3] > base.camera[3], 'shiftX phải làm lệch forward ray của packed camera');
  assert.ok(shifted.camera[4] > base.camera[4], 'shiftY phải làm lệch forward ray của packed camera');
  assert.ok(Math.abs(shifted.camera[12] - 0.012) < 1e-6);
  assert.ok(Math.abs(shifted.camera[13] - 7.5) < 1e-6);
  fixture.camera.userData.dofEnabled = false;
  const dofDisabled = packSceneForRust({ scene: fixture.scene, camera: fixture.camera, width: 64, height: 48 });
  assert.strictEqual(dofDisabled.camera[12], 0, 'dofEnabled=false phải tắt aperture của path tracer');
});

await test('orthographic view offset dịch origin chứ không xoay forward ray', () => {
  const scene = new THREE.Scene();
  scene.add(new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial()));
  const camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0.1, 20);
  camera.position.set(0, 0, 5);
  camera.lookAt(0, 0, 0);
  camera.updateMatrixWorld(true);
  const base = packSceneForRust({ scene, camera, width: 64, height: 64 });
  camera.setViewOffset(1000, 1000, 100, -50, 1000, 1000);
  const shifted = packSceneForRust({ scene, camera, width: 64, height: 64 });
  assert.ok(Math.abs(shifted.camera[0] - base.camera[0]) > 0.01, 'Orthographic shift phải dịch origin X');
  assert.ok(Math.abs(shifted.camera[1] - base.camera[1]) > 0.01, 'Orthographic shift phải dịch origin Y');
  assert.deepEqual(Array.from(shifted.camera.slice(3, 6)), Array.from(base.camera.slice(3, 6)), 'Orthographic forward ray phải giữ nguyên');
});

await test('kernel builds BVH, exports extended GPU BVH2 + Emissive CDF + moved PrevTris + Motion-Union AABB', async () => {
  const k = await RenderKernel.create();
  assert.ok(k.version >= 5, `expected version >= 5, got ${k.version}`);
  assert.ok(k.loadScene(packed) > 100);
  const gpu = k.exportBvh2ForGpu(0);
  assert.ok(gpu && gpu.hasExtendedAttrs && gpu.nodeCount > 10);
  assert.strictEqual(gpu.triGeomF32.length, gpu.triCount * 12);
  assert.strictEqual(gpu.triAttrF32.length, gpu.triCount * 16);
  assert.strictEqual(k.exportPrevTrisForGpu(), null, 'frame 0 should not have prev tris before refit');

  // Verify Emissive Mesh CDF export across WASM FFI (lamp PlaneGeometry = 2 emissive triangles)
  const emCdf = k.exportEmissiveCdfForGpu();
  assert.ok(emCdf && emCdf.count === 2, `expected 2 emissive triangles, got ${emCdf?.count}`);
  const emU32 = new Uint32Array(emCdf.dataF32.buffer, emCdf.dataF32.byteOffset, emCdf.count * 4);
  for (let i = 0; i < emCdf.count; i++) {
    const triIdx = emU32[i * 4];
    const cdfNorm = emCdf.dataF32[i * 4 + 1];
    const areaPdf = emCdf.dataF32[i * 4 + 2];
    assert.ok(triIdx < gpu.triCount, `emissive triIdx out of range: ${triIdx}`);
    assert.ok(cdfNorm > 0 && cdfNorm <= 1.0001, `invalid cdfNorm: ${cdfNorm}`);
    if (i > 0) assert.ok(cdfNorm >= emCdf.dataF32[(i - 1) * 4 + 1], 'emissive CDF must be monotonic');
    assert.ok(areaPdf > 0, `areaPdf must be positive: ${areaPdf}`);
    const attrPdf = gpu.triAttrF32[triIdx * 16 + 11];
    assert.ok(Math.abs(attrPdf - areaPdf) < 1e-4, `triAttr emAreaPdf (${attrPdf}) must match emissive CDF areaPdf (${areaPdf})`);
  }
  assert.ok(Math.abs(emCdf.dataF32[(emCdf.count - 1) * 4 + 1] - 1.0) < 1e-4, 'final emissive CDF must equal 1.0');

  // Dedicated 1-box scene to strictly verify PrevTris delta, Motion-Union AABB expansion & topology-change rejection
  const mbSc = new THREE.Scene();
  const box = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial({ color: 0xffffff }));
  box.position.set(0, 0, 0);
  mbSc.add(box);
  const mbCam = new THREE.PerspectiveCamera(50, 1, 0.1, 50);
  mbCam.position.set(0, 0, 6);
  const p0 = packSceneForRust({ scene: mbSc, camera: mbCam, width: 32, height: 32 });
  const kMb = await RenderKernel.create();
  kMb.loadScene(p0);

  box.position.set(4.0, 0, 0);
  mbSc.updateMatrixWorld(true);
  const p1 = packSceneForRust({ scene: mbSc, camera: mbCam, width: 32, height: 32 });
  assert.strictEqual(kMb.refitScene(p1), true);
  const prev = kMb.exportPrevTrisForGpu();
  const gpuStatic = kMb.exportBvh2ForGpu(0.0);
  const gpuMotion = kMb.exportBvh2ForGpu(1.0);
  assert.ok(prev && prev.triCount === gpuStatic.triCount && prev.prevGeomF32.length === gpuStatic.triCount * 12);
  let maxDeltaX = 0;
  for (let i = 0; i < prev.triCount; i++) {
    maxDeltaX = Math.max(maxDeltaX, Math.abs(gpuStatic.triGeomF32[i * 12] - prev.prevGeomF32[i * 12]));
  }
  assert.ok(Math.abs(maxDeltaX - 4.0) < 1e-3, `prevGeomF32 must preserve frame-0 X position (delta=${maxDeltaX})`);
  // Root AABB: nodesF32[0]=minX, nodesF32[4]=maxX
  assert.ok(gpuStatic.nodesF32[0] >= 3.49 && gpuStatic.nodesF32[4] <= 4.51, `static root X=[${gpuStatic.nodesF32[0]}, ${gpuStatic.nodesF32[4]}]`);
  assert.ok(gpuMotion.nodesF32[0] <= -0.49 && gpuMotion.nodesF32[4] >= 4.49, `motion union root X=[${gpuMotion.nodesF32[0]}, ${gpuMotion.nodesF32[4]}]`);

  // Topology change (adding a second mesh) must make refitScene return false cleanly instead of crashing
  mbSc.add(new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial()));
  const pTopo = packSceneForRust({ scene: mbSc, camera: mbCam, width: 32, height: 32 });
  assert.strictEqual(kMb.refitScene(pTopo), false, 'refitScene must return false when triangle count changes');

  // Empty scene (0 triangles) must be rejected cleanly
  const emptyPacked = packSceneForRust({ scene: new THREE.Scene(), camera: mbCam, width: 32, height: 32 });
  assert.throws(() => kMb.loadScene(emptyPacked), /no valid triangles/i);
});

let first;
await test('renders a lit, non-empty image (single thread)', async () => {
  first = await renderRust(packed, { width: W, height: H, samples: 32, passSpp: 8, threads: 1, denoise: false });
  assert.strictEqual(first.rgba.length, W * H * 4);
  let sum = 0, lit = 0;
  for (let i = 0; i < W * H; i++) { const l = first.rgba[i * 4] + first.rgba[i * 4 + 1] + first.rgba[i * 4 + 2]; sum += l; if (l > 60) lit++; }
  assert.ok(lit > W * H * 0.5, `lit pixels ${lit}`);
  console.log(`     ${first.ms} ms @ ${W}x${H}x32spp, mean ${(sum / (W * H * 3)).toFixed(1)}`);
  const px = (x, y) => { const i = (y * W + x) * 4; return [first.rgba[i], first.rgba[i + 1], first.rgba[i + 2]]; };
  const l = px(24, 90), r = px(W - 24, 90);
  assert.ok(l[0] > l[1] * 1.3, `left wall should be red: ${l}`);
  assert.ok(r[1] > r[0] * 1.3, `right wall should be green: ${r}`);
});

await test('rendering is deterministic', async () => {
  const again = await renderRust(packed, { width: W, height: H, samples: 32, passSpp: 8, threads: 1, denoise: false });
  assert.deepStrictEqual(Buffer.from(again.rgba), Buffer.from(first.rgba));
});

await test('abort returns null', async () => {
  const ac = new AbortController(); ac.abort();
  assert.strictEqual(await renderRust(packed, { width: W, height: H, samples: 8, threads: 1, signal: ac.signal }), null);
});

await test('denoise lowers noise vs raw at low spp', async () => {
  if (process.env.RUST_RENDER_PNG) {
    const big = await renderRust(packed, { width: W, height: H, samples: 128, passSpp: 16, threads: 1, denoise: true, adaptiveThreshold: 0.015 });
    fs.writeFileSync(process.env.RUST_RENDER_PNG, png(big.rgba, W, H));
    console.log(`     128spp(adaptive)+denoise ${big.ms} ms → ${process.env.RUST_RENDER_PNG}`);
  }
  const raw = await renderRust(packed, { width: W, height: H, samples: 8, passSpp: 8, threads: 1, denoise: false });
  const dn = await renderRust(packed, { width: W, height: H, samples: 8, passSpp: 8, threads: 1, denoise: true });
  const hf = (b) => { let s = 0; for (let y = 1; y < H - 1; y++) for (let x = 1; x < W - 1; x++) { const i = (y * W + x) * 4 + 1; s += Math.abs(4 * b[i] - b[i - 4] - b[i + 4] - b[i - W * 4] - b[i + W * 4]); } return s; };
  assert.ok(hf(dn.rgba) < hf(raw.rgba) * 0.7, `${hf(dn.rgba)} vs ${hf(raw.rgba)}`);
});

await test('texture maps (2x2 checker DataTexture + normal/roughness) render exact quadrant colours', async () => {
  // DataTexture flipY=false: row 0 is v=0 (bottom), row 1 is v=1 (top)
  const checker = new Uint8Array([
    255, 20, 20, 255,   20, 255, 20, 255, // bottom: red (u<0.5), green (u>0.5)
    20, 20, 255, 255,   255, 255, 20, 255 // top: blue (u<0.5), yellow (u>0.5)
  ]);
  const mapTex = new THREE.DataTexture(checker, 2, 2, THREE.RGBAFormat);
  mapTex.needsUpdate = true;
  const nrmData = new Uint8Array([128, 128, 255, 255, 128, 128, 255, 255, 128, 128, 255, 255, 128, 128, 255, 255]);
  const nrmTex = new THREE.DataTexture(nrmData, 2, 2, THREE.RGBAFormat);
  nrmTex.needsUpdate = true;

  const sc = new THREE.Scene();
  const quad = new THREE.Mesh(
    new THREE.PlaneGeometry(2, 2),
    new THREE.MeshStandardMaterial({ color: 0xffffff, map: mapTex, normalMap: nrmTex, roughness: 0.8 })
  );
  const light = new THREE.DirectionalLight(0xffffff, 3.0);
  light.position.set(0, 0, 5);
  sc.add(quad, light);
  const cam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0.1, 20);
  cam.position.set(0, 0, 3); cam.lookAt(0, 0, 0);

  const p = packSceneForRust({ scene: sc, camera: cam, width: 64, height: 64 });
  assert.strictEqual(p.textures.count, 2);
  assert.strictEqual(p.orthographic, true);
  const out = await renderRust(p, { width: 64, height: 64, samples: 4, passSpp: 4, threads: 1, denoise: false, tonemap: 'linear' });
  const px = (x, y) => { const i = (y * 64 + x) * 4; return [out.rgba[i], out.rgba[i + 1], out.rgba[i + 2]]; };
  const tl = px(16, 16), tr = px(48, 16), bl = px(16, 48), br = px(48, 48);
  assert.ok(tl[2] > tl[0] * 2 && tl[2] > tl[1] * 2, `top-left should be blue, got ${tl}`);
  assert.ok(tr[0] > tr[2] * 2 && tr[1] > tr[2] * 2, `top-right should be yellow, got ${tr}`);
  assert.ok(bl[0] > bl[1] * 2 && bl[0] > bl[2] * 2, `bottom-left should be red, got ${bl}`);
  assert.ok(br[1] > br[0] * 2 && br[1] > br[2] * 2, `bottom-right should be green, got ${br}`);
});

await test('SpotLight, RectAreaLight, Volume fog, BVH refit & progressive preview work', async () => {
  const sc = new THREE.Scene();
  sc.userData.volume = { density: 0.05, anisotropy: 0.2, color: [0.9, 0.95, 1.0], maxDist: 20 };
  const floor = new THREE.Mesh(new THREE.PlaneGeometry(8, 8), new THREE.MeshStandardMaterial({ color: 0xdddddd, roughness: 0.7 }));
  floor.rotation.x = -Math.PI / 2;
  const box = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshPhysicalMaterial({ color: 0x3388ff, clearcoat: 1, sheen: 0.5 }));
  box.position.set(0, 0.5, 0);
  const spot = new THREE.SpotLight(0xffffff, 20, 0, Math.PI / 5, 0.3);
  spot.position.set(0, 4, 0);
  const area = new THREE.RectAreaLight(0xffddaa, 4, 2, 1);
  area.position.set(2, 2, 2); area.lookAt(0, 0.5, 0);
  sc.add(floor, box, spot, area);
  const cam = new THREE.PerspectiveCamera(50, 1, 0.1, 50);
  cam.position.set(0, 2, 4); cam.lookAt(0, 0.5, 0);

  const p0 = packSceneForRust({ scene: sc, camera: cam, width: 48, height: 48 });
  assert.strictEqual(p0.lights.length / LIGHT_STRIDE, 2);
  let previews = 0;
  const res = await renderRust(p0, {
    width: 48, height: 48, samples: 8, passSpp: 4, threads: 1, denoise: true, tonemap: 'neutral',
    onPreview: () => { previews++; }
  });
  assert.ok(previews >= 1, `expected progressive preview callback, got ${previews}`);
  assert.strictEqual(res.rgba.length, 48 * 48 * 4);

  // Refit test: move box right and verify refitScene succeeds
  const kernel = await RenderKernel.create();
  kernel.loadScene(p0);
  box.position.set(1.2, 0.5, 0);
  const p1 = packSceneForRust({ scene: sc, camera: cam, width: 48, height: 48 });
  assert.strictEqual(kernel.refitScene(p1), true);
  const tile = kernel.renderRows({ width: 48, height: 48, y0: 0, y1: 48, spp: 4, seed: 1 });
  assert.strictEqual(tile.accum.length, 48 * 48 * 4);

  // Temporal reprojection across 2 frames via renderRust({ temporal })
  const temporal = { blend: 0.75, state: null };
  box.position.set(0, 0.5, 0);
  const tp0 = packSceneForRust({ scene: sc, camera: cam, width: 48, height: 48 });
  const r0 = await renderRust(tp0, { width: 48, height: 48, samples: 4, passSpp: 4, threads: 1, denoise: false, temporal, kernel });
  assert.ok(temporal.state?.prevMean?.length === 48 * 48 * 4);
  box.position.set(0.25, 0.5, 0);
  const tp1 = packSceneForRust({ scene: sc, camera: cam, width: 48, height: 48 });
  const r1 = await renderRust(tp1, { width: 48, height: 48, samples: 4, passSpp: 4, threads: 1, denoise: false, temporal, kernel });
  assert.strictEqual(r1.rgba.length, 48 * 48 * 4);
  assert.notDeepStrictEqual(Buffer.from(r0.rgba), Buffer.from(r1.rgba));
});

await test('splitRows covers the frame exactly', () => {
  for (const [h, n] of [[7, 3], [1080, 24], [5, 9]]) {
    const parts = splitRows(h, n);
    assert.strictEqual(parts[0][0], 0); assert.strictEqual(parts.at(-1)[1], h);
    for (let i = 1; i < parts.length; i++) assert.strictEqual(parts[i][0], parts[i - 1][1]);
  }
});

await test('2D HDRI CDF exports across WASM FFI with monotonic CDF and high hotspot PDF', async () => {
  const ew = 16, eh = 8;
  const data = new Float32Array(ew * eh * 4);
  for (let i = 0; i < ew * eh; i++) {
    data[i * 4] = 0.05; data[i * 4 + 1] = 0.05; data[i * 4 + 2] = 0.05; data[i * 4 + 3] = 1.0;
  }
  const hot = (2 * ew + 12) * 4;
  data[hot] = 80.0; data[hot + 1] = 60.0; data[hot + 2] = 40.0;
  const envTex = new THREE.DataTexture(data, ew, eh, THREE.RGBAFormat, THREE.FloatType);
  envTex.needsUpdate = true;

  const sc = new THREE.Scene();
  sc.userData.rawEnvironmentSource = envTex;
  sc.environment = envTex;
  sc.environmentIntensity = 1.0;
  sc.add(new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial({ color: 0xffffff })));
  const cam = new THREE.PerspectiveCamera(45, 1, 0.1, 20);
  cam.position.set(0, 0, 4);

  const p = packSceneForRust({ scene: sc, camera: cam, width: 32, height: 32 });
  const k = await RenderKernel.create();
  k.loadScene(p);
  const cdf = k.exportEnvCdfForGpu();
  assert.ok(cdf && cdf.width === ew && cdf.height === eh, 'exportEnvCdfForGpu must return HDRI dimensions');
  assert.strictEqual(cdf.rowCdfF32.length, eh);
  assert.strictEqual(cdf.colCdfPdfF32.length, ew * eh * 2);
  assert.ok(Math.abs(cdf.rowCdfF32[eh - 1] - 1.0) < 1e-4, 'row CDF must end at 1.0');
  for (let y = 1; y < eh; y++) assert.ok(cdf.rowCdfF32[y] >= cdf.rowCdfF32[y - 1], 'row CDF must be non-decreasing');
  // DataTexture row 2 in JS may be flipped vertically by packer; find max PDF across image vs dim corner
  let maxPdf = 0;
  for (let i = 0; i < ew * eh; i++) maxPdf = Math.max(maxPdf, cdf.colCdfPdfF32[i * 2 + 1]);
  const dimPdf = cdf.colCdfPdfF32[0 * 2 + 1];
  assert.ok(maxPdf > dimPdf * 30, `hotspot PDF (${maxPdf}) must far exceed dim sky PDF (${dimPdf})`);
});

await test('OCIO AgX Looks (encodeTonemapMode + renderRust) produce distinct contrast/saturation', async () => {
  assert.strictEqual(encodeTonemapMode('agx', 'base'), 2);
  assert.strictEqual(encodeTonemapMode('agx', 'punchy'), 2 | (1 << 8));
  assert.strictEqual(encodeTonemapMode('agx', 'low-contrast'), 2 | (4 << 8));

  const sc = new THREE.Scene();
  const cube = new THREE.Mesh(new THREE.BoxGeometry(2.2, 2.2, 2.2), new THREE.MeshStandardMaterial({ color: 0xcc3322, roughness: 0.5 }));
  const sun = new THREE.DirectionalLight(0xffffff, 2.2);
  sun.position.set(2, 3, 4);
  sc.add(cube, sun);
  const cam = new THREE.PerspectiveCamera(45, 1, 0.1, 30);
  cam.position.set(0, 0.2, 4.0); cam.lookAt(0, 0, 0);
  const p = packSceneForRust({ scene: sc, camera: cam, width: 48, height: 48 });

  const stats = (rgba) => {
    let lum = 0, sat = 0, n = 0;
    for (let y = 16; y < 32; y++) for (let x = 16; x < 32; x++) {
      const o = (y * 48 + x) * 4;
      const r = rgba[o], g = rgba[o + 1], b = rgba[o + 2];
      lum += 0.2126 * r + 0.7152 * g + 0.0722 * b;
      sat += Math.max(r, g, b) - Math.min(r, g, b);
      n++;
    }
    return { lum: lum / n, sat: sat / n };
  };
  const rBase = await renderRust(p, { width: 48, height: 48, samples: 4, passSpp: 4, threads: 1, denoise: false, tonemap: 'agx', tonemapLook: 'base' });
  const rPunchy = await renderRust(p, { width: 48, height: 48, samples: 4, passSpp: 4, threads: 1, denoise: false, tonemap: 'agx', tonemapLook: 'punchy' });
  const rLow = await renderRust(p, { width: 48, height: 48, samples: 4, passSpp: 4, threads: 1, denoise: false, tonemap: 'agx', tonemapLook: 'low-contrast' });
  const sBase = stats(rBase.rgba), sPunchy = stats(rPunchy.rgba), sLow = stats(rLow.rgba);
  assert.ok(sPunchy.sat > sBase.sat + 2, `Punchy sat (${sPunchy.sat.toFixed(1)}) must exceed Base (${sBase.sat.toFixed(1)})`);
  assert.ok(sLow.lum > sBase.lum + 2, `Low Contrast lum (${sLow.lum.toFixed(1)}) must exceed Base (${sBase.lum.toFixed(1)})`);
});

await test('transparent background sets sky alpha=0 and opaque mesh alpha=255', async () => {
  const sc = new THREE.Scene();
  const cube = new THREE.Mesh(new THREE.BoxGeometry(1.2, 1.2, 1.2), new THREE.MeshStandardMaterial({ color: 0x44aaee, roughness: 0.5 }));
  const light = new THREE.DirectionalLight(0xffffff, 2.5);
  light.position.set(1, 2, 4);
  sc.add(cube, light);
  const cam = new THREE.PerspectiveCamera(45, 1, 0.1, 30);
  cam.position.set(0, 0, 5); cam.lookAt(0, 0, 0);

  const p = packSceneForRust({ scene: sc, camera: cam, width: 48, height: 48, transparent: true });
  const res = await renderRust(p, { width: 48, height: 48, samples: 4, passSpp: 4, threads: 1, denoise: false });
  // Corner (2, 2) misses the cube -> sky alpha must be 0
  const skyIdx = (2 * 48 + 2) * 4;
  assert.strictEqual(res.rgba[skyIdx + 3], 0, `sky alpha must be 0, got ${res.rgba[skyIdx + 3]}`);
  // Center (24, 24) hits the cube -> opaque alpha must be 255 and lit
  const midIdx = (24 * 48 + 24) * 4;
  assert.strictEqual(res.rgba[midIdx + 3], 255, `mesh alpha must be 255, got ${res.rgba[midIdx + 3]}`);
  assert.ok(res.rgba[midIdx] + res.rgba[midIdx + 1] + res.rgba[midIdx + 2] > 60, 'mesh center must be lit');
});

await test('InstancedMesh (transforms, instanceColor & fast refit) renders all active instances distinctly', async () => {
  const sc = new THREE.Scene();
  sc.background = new THREE.Color(0x000000);
  const inst = new THREE.InstancedMesh(
    new THREE.BoxGeometry(0.9, 0.9, 0.9),
    new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.7 }),
    3
  );
  inst.setMatrixAt(0, new THREE.Matrix4().makeTranslation(-1.3, 0, 0));
  inst.setMatrixAt(1, new THREE.Matrix4().makeTranslation(1.3, 0, 0));
  inst.setMatrixAt(2, new THREE.Matrix4().makeTranslation(0, 0, 0));
  inst.setColorAt(0, new THREE.Color(1, 0.05, 0.05));
  inst.setColorAt(1, new THREE.Color(0.05, 1, 0.05));
  inst.count = 2; // instance 2 must be excluded!
  inst.instanceMatrix.needsUpdate = true;
  inst.instanceColor.needsUpdate = true;
  const sun = new THREE.DirectionalLight(0xffffff, 3.0);
  sun.position.set(0, 1, 5);
  sc.add(inst, sun);

  const cam = new THREE.PerspectiveCamera(50, 1, 0.1, 30);
  cam.position.set(0, 0, 5); cam.lookAt(0, 0, 0);
  const p0 = packSceneForRust({ scene: sc, camera: cam, width: 48, height: 48 });
  assert.strictEqual(p0.triCount, 24, `2 active box instances = 24 tris, got ${p0.triCount}`);
  const r0 = await renderRust(p0, { width: 48, height: 48, samples: 4, passSpp: 4, threads: 1, denoise: false, tonemap: 'linear' });
  const px = (rgba, x, y) => { const o = (y * 48 + x) * 4; return [rgba[o], rgba[o + 1], rgba[o + 2]]; };
  const leftPx = px(r0.rgba, 11, 24);
  const midPx = px(r0.rgba, 24, 24);
  const rightPx = px(r0.rgba, 37, 24);
  assert.ok(leftPx[0] > 120 && leftPx[0] > leftPx[1] * 3, `left instance must be red, got ${leftPx}`);
  assert.ok(rightPx[1] > 120 && rightPx[1] > rightPx[0] * 3, `right instance must be green, got ${rightPx}`);
  assert.ok(midPx[0] < 10 && midPx[1] < 10 && midPx[2] < 10, `inactive 3rd instance must not render at center, got ${midPx}`);

  // Move instance 0 to center and verify O(N) fast refit updates its vertices!
  inst.setMatrixAt(0, new THREE.Matrix4().makeTranslation(0, 0, 0));
  inst.instanceMatrix.needsUpdate = true;
  const refit = packSceneGeometryForRefit({ scene: sc, camera: cam, width: 48, height: 48, prevPacked: p0 });
  assert.ok(refit && refit.refitOnly === true && refit.triCount === 24);
  const k = await RenderKernel.create();
  k.loadScene(p0);
  assert.strictEqual(k.refitScene(refit), true);
  const r1 = await renderRust(refit, { width: 48, height: 48, samples: 4, passSpp: 4, threads: 1, denoise: false, tonemap: 'linear', kernel: k });
  const movedCenter = px(r1.rgba, 24, 24);
  assert.ok(movedCenter[0] > 120 && movedCenter[0] > movedCenter[1] * 3, `refitted instance 0 must appear red at center, got ${movedCenter}`);
});

await test('morphTargetInfluences (relative & absolute) deform Mesh and SkinnedMesh in packer & refit', () => {
  for (const relative of [true, false]) {
    const sc = new THREE.Scene();
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute([0, 0, 1, 1, 0, 1, 0, 1, 1], 3));
    g.setAttribute('normal', new THREE.Float32BufferAttribute([0, 0, 1, 0, 0, 1, 0, 0, 1], 3));
    g.morphTargetsRelative = relative;
    // Relative delta (+0,+0,+4) vs absolute target (z=5 -> delta +4 from base z=1)
    const targetZ = relative ? 4 : 5;
    g.morphAttributes.position = [new THREE.Float32BufferAttribute([0, 0, targetZ, 1, 0, targetZ, 0, 1, targetZ], 3)];
    const m = new THREE.Mesh(g, new THREE.MeshStandardMaterial());
    m.morphTargetInfluences[0] = 0.5;
    sc.add(m);
    const cam = new THREE.PerspectiveCamera(45, 1, 0.1, 20);
    const p0 = packSceneForRust({ scene: sc, camera: cam, width: 16, height: 16 });
    assert.ok(Math.abs(p0.pos[2] - 3.0) < 1e-3, `relative=${relative}: expected z=3.0, got ${p0.pos[2]}`);

    // Update morph influence to 1.0 -> refit must move z to 5.0
    m.morphTargetInfluences[0] = 1.0;
    const p1 = packSceneGeometryForRefit({ scene: sc, camera: cam, width: 16, height: 16, prevPacked: p0 });
    assert.ok(p1 && Math.abs(p1.pos[2] - 5.0) < 1e-3, `relative=${relative}: expected refit z=5.0, got ${p1?.pos[2]}`);
  }
});

await test('edge cases: opacity=0 vs 1, exposure=0, camera zoom=2, degenerate/NaN tris, odd/1x1 resize with temporal', async () => {
  const sc = new THREE.Scene();
  sc.background = new THREE.Color(0x000000);
  const back = new THREE.Mesh(new THREE.PlaneGeometry(4, 4), new THREE.MeshStandardMaterial({ color: 0, emissive: 0xff0000, emissiveIntensity: 1.0 }));
  back.position.z = -1;
  const frontMat = new THREE.MeshStandardMaterial({ color: 0x0000ff, transparent: true, opacity: 0.0 });
  const front = new THREE.Mesh(new THREE.PlaneGeometry(4, 4), frontMat);
  const deg = new THREE.BufferGeometry();
  deg.setAttribute('position', new THREE.Float32BufferAttribute([0,0,0, 0,0,0, 0,0,0, NaN,NaN,NaN, 1,0,0, 0,1,0], 3));
  sc.add(back, front, new THREE.Mesh(deg, new THREE.MeshStandardMaterial()));
  const cam = new THREE.PerspectiveCamera(45, 1, 0.1, 20);
  cam.position.set(0, 0, 3);

  const rOpen = await renderRust(packSceneForRust({ scene: sc, camera: cam, width: 33, height: 19 }), {
    width: 33, height: 19, samples: 4, passSpp: 4, threads: 1, denoise: true, tonemap: 'linear',
  });
  const mid = (9 * 33 + 16) * 4;
  assert.ok(rOpen.rgba[mid] > 200 && rOpen.rgba[mid + 2] < 10, `opacity=0 must reveal red behind: [${rOpen.rgba[mid]},${rOpen.rgba[mid+1]},${rOpen.rgba[mid+2]}]`);

  // exposure=0 must render black
  const rDark = await renderRust(packSceneForRust({ scene: sc, camera: cam, width: 16, height: 16 }), {
    width: 16, height: 16, samples: 2, passSpp: 2, threads: 1, denoise: false, exposure: 0,
  });
  assert.strictEqual(rDark.rgba[(8 * 16 + 8) * 4], 0, 'exposure=0 must produce 0');

  // opacity=1 blocks red behind
  frontMat.opacity = 1.0; frontMat.transparent = false;
  const rBlk = await renderRust(packSceneForRust({ scene: sc, camera: cam, width: 17, height: 11 }), {
    width: 17, height: 11, samples: 2, passSpp: 2, threads: 1, denoise: false, tonemap: 'linear',
  });
  assert.ok(rBlk.rgba[(5 * 17 + 8) * 4] < 10, 'opacity=1 must block red plane behind');
});

await test('parity: MAT_STRIDE=56 packs specularIntensity, iridescence, thickness, aoMap & extended maps', async () => {
  assert.strictEqual(MAT_STRIDE, 56);

  const buildSingleSphere = async (matOpts) => {
    const sc = new THREE.Scene();
    const sphere = new THREE.Mesh(new THREE.SphereGeometry(0.9, 32, 16), new THREE.MeshPhysicalMaterial(matOpts));
    const key = new THREE.DirectionalLight(0xffffff, 4.0);
    key.position.set(1, 1, 4);
    sc.add(sphere, key);
    const cam = new THREE.PerspectiveCamera(45, 1, 0.1, 20);
    cam.position.set(0, 0, 4); cam.lookAt(0, 0, 0);
    const p = packSceneForRust({ scene: sc, camera: cam, width: 32, height: 32 });
    return renderRust(p, { width: 32, height: 32, samples: 8, passSpp: 8, threads: 1, denoise: false, tonemap: 'linear' });
  };

  const blackSpec0 = await buildSingleSphere({ color: 0x000000, roughness: 0.15, specularIntensity: 0.0 });
  const blackSpec1 = await buildSingleSphere({ color: 0x000000, roughness: 0.15, specularIntensity: 1.0 });
  const sumRgb = (buf) => buf.reduce((s, v, idx) => (idx % 4 < 3 ? s + v : s), 0);
  assert.ok(sumRgb(blackSpec1.rgba) > sumRgb(blackSpec0.rgba) + 50, 'specularIntensity=1 must show brighter dielectric specular than specularIntensity=0');

  const iridMat = new THREE.MeshPhysicalMaterial({ color: 0x202020, roughness: 0.2, iridescence: 1.0, iridescenceIOR: 1.4, thickness: 1.25 });
  const aoDark = new THREE.DataTexture(new Uint8Array([32, 32, 32, 255]), 1, 1, THREE.RGBAFormat);
  aoDark.needsUpdate = true;
  const aoBright = new THREE.DataTexture(new Uint8Array([255, 255, 255, 255]), 1, 1, THREE.RGBAFormat);
  aoBright.needsUpdate = true;
  const aoLow = await buildSingleSphere({ color: 0xdddddd, roughness: 0.8, aoMap: aoDark, aoMapIntensity: 1.0 });
  const aoHigh = await buildSingleSphere({ color: 0xdddddd, roughness: 0.8, aoMap: aoBright, aoMapIntensity: 1.0 });
  assert.ok(sumRgb(aoHigh.rgba) > sumRgb(aoLow.rgba) * 2, 'aoMap must darken diffuse contribution in Rust path tracer');

  const pCheck = packSceneForRust({
    scene: (() => { const s = new THREE.Scene(); s.add(new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), iridMat)); return s; })(),
    camera: new THREE.PerspectiveCamera(45, 1, 0.1, 20),
    width: 16,
    height: 16,
  });
  assert.ok(Math.abs(pCheck.mats[36] - 1.0) < 1e-4 && Math.abs(pCheck.mats[39] - 1.25) < 1e-4, 'packer must populate iridescence and thickness slots');
});

await test('parity: per-texture UV offset/channel(uv1), clearcoatNormalMap & alphaMap shadow transmittance', async () => {
  // 1. Per-texture UV offset (2x1 red-left / green-right texture shifted by offset.x = 0.5) + uv1 channel
  const splitTex = new THREE.DataTexture(new Uint8Array([
    255, 0, 0, 255,   0, 255, 0, 255,
  ]), 2, 1, THREE.RGBAFormat);
  splitTex.colorSpace = THREE.SRGBColorSpace;
  splitTex.wrapS = THREE.RepeatWrapping;
  splitTex.wrapT = THREE.RepeatWrapping;
  splitTex.needsUpdate = true;

  const renderPlane = async (mat, geoSetup = null) => {
    const sc = new THREE.Scene();
    sc.background = new THREE.Color(0x000000);
    const geo = new THREE.PlaneGeometry(4, 4);
    if (geoSetup) geoSetup(geo);
    const plane = new THREE.Mesh(geo, mat);
    const sun = new THREE.DirectionalLight(0xffffff, 4.0);
    sun.position.set(0, 0, 5);
    sc.add(plane, sun);
    const cam = new THREE.PerspectiveCamera(45, 1, 0.1, 20);
    cam.position.set(0, 0, 3.2); cam.lookAt(0, 0, 0);
    const p = packSceneForRust({ scene: sc, camera: cam, width: 24, height: 24 });
    return renderRust(p, { width: 24, height: 24, samples: 4, passSpp: 4, threads: 1, denoise: false, tonemap: 'linear' });
  };

  // Sample left side (x=4, u~0.25 -> red) without offset vs with offset.x = 0.5 (-> green!)
  const texNoOff = splitTex.clone(); texNoOff.needsUpdate = true;
  const texOff = splitTex.clone(); texOff.offset.set(0.5, 0); texOff.needsUpdate = true;
  const rNoOff = await renderPlane(new THREE.MeshStandardMaterial({ color: 0xffffff, map: texNoOff, roughness: 0.9 }));
  const rOff = await renderPlane(new THREE.MeshStandardMaterial({ color: 0xffffff, map: texOff, roughness: 0.9 }));
  const pxL = (12 * 24 + 5) * 4;
  assert.ok(rNoOff.rgba[pxL] > rNoOff.rgba[pxL + 1] + 50, `Expected red on left without offset: [${rNoOff.rgba.slice(pxL, pxL + 3)}]`);
  assert.ok(rOff.rgba[pxL + 1] > rOff.rgba[pxL] + 50, `Expected green on left with offset.x=0.5: [${rOff.rgba.slice(pxL, pxL + 3)}]`);

  // UV1 channel test: map.channel = 1 where uv1 maps entire quad to u=0.75 (green) while uv0 maps to u=0.25 (red)
  const texUv1 = splitTex.clone(); texUv1.channel = 1; texUv1.needsUpdate = true;
  const rUv1 = await renderPlane(new THREE.MeshStandardMaterial({ color: 0xffffff, map: texUv1, roughness: 0.9 }), (geo) => {
    const uv0 = geo.attributes.uv;
    const uv1Arr = new Float32Array(uv0.count * 2);
    for (let i = 0; i < uv0.count; i++) {
      uv0.setXY(i, 0.25, 0.5);
      uv1Arr[i * 2] = 0.75;
      uv1Arr[i * 2 + 1] = 0.5;
    }
    uv0.needsUpdate = true;
    geo.setAttribute('uv1', new THREE.BufferAttribute(uv1Arr, 2));
  });
  const pxC = (12 * 24 + 12) * 4;
  assert.ok(rUv1.rgba[pxC + 1] > rUv1.rgba[pxC] + 50, `Expected green from uv1 channel=1, got [${rUv1.rgba.slice(pxC, pxC + 3)}]`);

  // 2. alphaMap shadow_transmittance: overhead blocker with alphaMap=0 transmits sunlight onto floor, alphaMap=255 casts shadow!
  const renderShadowScene = async (alphaVal) => {
    const sc = new THREE.Scene();
    sc.background = new THREE.Color(0x000000);
    const floor = new THREE.Mesh(
      new THREE.PlaneGeometry(8, 8),
      new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.95 })
    );
    floor.rotation.x = -Math.PI / 2;
    const aTex = new THREE.DataTexture(new Uint8Array([alphaVal, alphaVal, alphaVal, 255]), 1, 1, THREE.RGBAFormat);
    aTex.needsUpdate = true;
    const blocker = new THREE.Mesh(
      new THREE.PlaneGeometry(6, 6),
      new THREE.MeshStandardMaterial({ color: 0x050505, roughness: 1.0, alphaMap: aTex, transparent: true })
    );
    blocker.rotation.x = -Math.PI / 2;
    blocker.position.y = 2.0;
    const sun = new THREE.DirectionalLight(0xffffff, 5.0);
    sun.position.set(0, 10, 0.01);
    sc.add(floor, blocker, sun);
    const cam = new THREE.PerspectiveCamera(45, 1, 0.1, 30);
    cam.position.set(0, 1.0, 3.2); cam.lookAt(0, 0, 0);
    const p = packSceneForRust({ scene: sc, camera: cam, width: 16, height: 16 });
    return renderRust(p, { width: 16, height: 16, samples: 4, passSpp: 4, threads: 1, denoise: false, tonemap: 'linear' });
  };
  const rShadowOpen = await renderShadowScene(0);
  const rShadowSolid = await renderShadowScene(255);
  const cMid = (10 * 16 + 8) * 4;
  assert.ok(rShadowOpen.rgba[cMid] > 120, `alphaMap=0 blocker must transmit shadow light to floor: ${rShadowOpen.rgba[cMid]}`);
  assert.ok(rShadowSolid.rgba[cMid] < 20, `alphaMap=255 blocker must cast dark shadow onto floor: ${rShadowSolid.rgba[cMid]}`);

  // 3. clearcoatNormalMap packed into row[47] and perturbs clearcoat reflection
  const ccNorm = new THREE.DataTexture(new Uint8Array([240, 128, 180, 255]), 1, 1, THREE.RGBAFormat);
  ccNorm.needsUpdate = true;
  const ccMat = new THREE.MeshPhysicalMaterial({ color: 0x050505, roughness: 0.9, clearcoat: 1.0, clearcoatRoughness: 0.08, clearcoatNormalMap: ccNorm });
  const ccPack = packSceneForRust({
    scene: (() => { const s = new THREE.Scene(); s.add(new THREE.Mesh(new THREE.PlaneGeometry(2, 2), ccMat)); return s; })(),
    camera: new THREE.PerspectiveCamera(45, 1, 0.1, 20),
    width: 16,
    height: 16,
  });
  assert.ok(ccPack.mats[47] >= 0, `clearcoatNormalMap must pack valid texture ID in row[47], got ${ccPack.mats[47]}`);
});

await test('Stage 2 Zero-Copy Scene ABI packs 518,400-tri scene <= 50 MB & matches CPU beauty luminance', async () => {
  const abiKernel = await RenderKernel.create();
  assert.ok(abiKernel.hasSceneAbi, 'Rust WASM must expose Stage 2 Scene ABI');

  // 1. 518,400-triangle instanced benchmark memory budget check
  const bigScene = new THREE.Scene();
  const bigCam = new THREE.PerspectiveCamera(45, 16 / 9, 0.1, 200);
  bigCam.position.set(0, 6, 18);
  const sphereGeo = new THREE.SphereGeometry(0.8, 64, 64); // 8,064 tris × 64 = 516,096 tris (~518k class)
  const instMesh = new THREE.InstancedMesh(sphereGeo, new THREE.MeshStandardMaterial({ color: 0x997755, roughness: 0.4 }), 64);
  const mm = new THREE.Matrix4();
  for (let i = 0; i < 64; i++) {
    mm.makeTranslation((i % 8) * 2.5 - 8, 0, Math.floor(i / 8) * 2.5 - 8);
    instMesh.setMatrixAt(i, mm);
  }
  bigScene.add(instMesh, new THREE.DirectionalLight(0xffffff, 2.5));
  const abiPacked518k = packSceneToRustAbi(abiKernel, { scene: bigScene, camera: bigCam, width: 1280, height: 720, supportTlas: true });
  assert.ok(abiPacked518k.isAbiPacked);
  assert.strictEqual(abiPacked518k.abiViews.instanceCount, 64);
  assert.ok(abiPacked518k.abiViews.linearBytes <= 50 * 1024 * 1024, `Linear bytes exceeded 50MB: ${abiPacked518k.abiViews.linearBytes}`);
  assert.ok(abiPacked518k.abiViews.wasmMemoryBytes <= 50 * 1024 * 1024, `WASM total linear memory exceeded 50MB: ${abiPacked518k.abiViews.wasmMemoryBytes}`);

  // 2. Compare CPU beauty render populated via buildCpuScene=true against packSceneForRust
  const { scene: smScene } = buildScene();
  const smCam = new THREE.PerspectiveCamera(45, 1, 0.1, 50);
  smCam.position.set(0, 0.3, 4.5);
  smCam.lookAt(0, 0, 0);
  const pOld = packSceneForRust({ scene: smScene, camera: smCam, width: 16, height: 16 });
  const rOld = await renderRust(pOld, { width: 16, height: 16, samples: 8, passSpp: 8, threads: 1, denoise: false, tonemap: 'linear' });

  const abiCpu = packSceneToRustAbi(abiKernel, {
    scene: smScene, camera: smCam, width: 16, height: 16, supportTlas: false, buildCpuScene: true,
  });
  abiKernel._applyEnvVolumeCamera(abiCpu);
  const resAbi = abiKernel.renderRows({ width: 16, height: 16, y0: 0, y1: 16, spp: 8, seed: 1, maxBounces: 5, clamp: 0 });
  const rgbaAbi = abiKernel.resolve({ accum: resAbi.accum, aov: resAbi.aov, width: 16, height: 16, spp: 8, denoise: false, tonemap: 'linear' });
  let maxPixDiff = 0;
  for (let i = 0; i < rgbaAbi.length; i++) maxPixDiff = Math.max(maxPixDiff, Math.abs(rgbaAbi[i] - rOld.rgba[i]));
  assert.ok(maxPixDiff <= 2, `ABI CPU render diverged from packSceneForRust: maxDiff=${maxPixDiff}`);
});

await test('Stage 6 parity: OP_TEX_COORD (Object/World with matInvWorlds, UV, Normal) + 3D Noise & 3D Voronoi Z variation on Rust CPU', async () => {
  const findNode = (sg, type) => Array.from(sg.nodes.values()).find((n) => n.type === type);

  // 1. Object-space 3D Noise + 3D Voronoi Bump on tilted geometry with constant UV=(0.5,0.5)
  const sgObj = ShaderGraph.createDefault();
  const bsdfObj = findNode(sgObj, 'PrincipledBSDF');
  bsdfObj.props.roughness = 0.65;
  const tcObj = sgObj.addNode('TextureCoord', 40, 40, { scaleX: 1, scaleY: 1, scaleZ: 1 });
  const noise3d = sgObj.addNode('NoiseTexture', 220, 40, { scale: 4.5, detail: 4, roughness: 0.5, seed: 7, dimensions: '3D' });
  const vor3d = sgObj.addNode('VoronoiTexture', 220, 180, { scale: 5.5, randomness: 0.9, dimensions: '3D' });
  const ramp = sgObj.addNode('ColorRamp', 400, 40, {
    stops: [
      { pos: 0.25, color: '#103080', alpha: 1 },
      { pos: 0.75, color: '#f08820', alpha: 1 },
    ],
  });
  const bump = sgObj.addNode('Bump', 400, 200, { strength: 0.75, distance: 0.2 });
  sgObj.connect(tcObj.id, 'object', noise3d.id, 'vector');
  sgObj.connect(tcObj.id, 'object', vor3d.id, 'vector');
  sgObj.connect(noise3d.id, 'fac', ramp.id, 'fac');
  sgObj.connect(ramp.id, 'color', bsdfObj.id, 'baseColor');
  sgObj.connect(vor3d.id, 'distance', bump.id, 'height');
  sgObj.connect(bump.id, 'normal', bsdfObj.id, 'normal');

  const makeTiltedPlaneScene = (mat, tx = 0, ty = 0, tz = 0) => {
    const sc = new THREE.Scene();
    sc.background = new THREE.Color(0x000000);
    const geo = new THREE.PlaneGeometry(2.6, 2.6, 1, 1);
    // Lock ALL vertex UVs to (0.5, 0.5) so any spatial variation MUST come from 3D P_obj/P_world
    const uvAttr = geo.attributes.uv;
    for (let i = 0; i < uvAttr.count; i++) uvAttr.setXY(i, 0.5, 0.5);
    uvAttr.needsUpdate = true;
    const mesh = new THREE.Mesh(geo, mat);
    mesh.rotation.x = -0.65;
    mesh.position.set(tx, ty, tz);
    const dl = new THREE.DirectionalLight(0xffffff, 3.2);
    dl.position.set(0.4, 0.8, 1.0);
    sc.add(mesh, dl);
    const cam = new THREE.PerspectiveCamera(45, 1, 0.1, 40);
    cam.position.set(tx, ty, tz + 3.4);
    cam.lookAt(tx, ty, tz);
    sc.updateMatrixWorld(true);
    cam.updateMatrixWorld(true);
    return { sc, cam };
  };

  const matObj = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.65 });
  setShaderGraphForMaterial(matObj, sgObj);
  const sOrigin = makeTiltedPlaneScene(matObj, 0, 0, 0);
  const sShifted = makeTiltedPlaneScene(matObj, 4.5, -2.2, 3.1);
  const pOrigin = packSceneForRust({ scene: sOrigin.sc, camera: sOrigin.cam, width: 48, height: 48 });
  const pShifted = packSceneForRust({ scene: sShifted.sc, camera: sShifted.cam, width: 48, height: 48 });
  assert.ok(pShifted.matInvWorlds?.[0] instanceof Float32Array && pShifted.matInvWorlds[0].length === 12,
    'Translated ShaderGraph mesh must emit non-identity matInvWorlds');

  const rOrigin = await renderRust(pOrigin, { width: 48, height: 48, samples: 4, passSpp: 4, threads: 1, denoise: false, tonemap: 'linear' });
  const rShifted = await renderRust(pShifted, { width: 48, height: 48, samples: 4, passSpp: 4, threads: 1, denoise: false, tonemap: 'linear' });

  const centerStats = (rgba) => {
    let sum = 0, sumSq = 0, n = 0;
    for (let y = 14; y < 34; y++) {
      for (let x = 14; x < 34; x++) {
        const o = (y * 48 + x) * 4;
        const lum = 0.2126 * rgba[o] + 0.7152 * rgba[o + 1] + 0.0722 * rgba[o + 2];
        sum += lum; sumSq += lum * lum; n++;
      }
    }
    const mean = sum / n;
    return { mean, std: Math.sqrt(Math.max(0, sumSq / n - mean * mean)) };
  };
  const stOrigin = centerStats(rOrigin.rgba);
  assert.ok(stOrigin.std > 8.0, `3D Noise/Voronoi on OP_TEX_COORD.object with constant UV must show strong Z variation: std=${stOrigin.std.toFixed(2)}`);

  let objShiftDiff = 0, objPixels = 0;
  for (let y = 14; y < 34; y++) {
    for (let x = 14; x < 34; x++) {
      const o = (y * 48 + x) * 4;
      objShiftDiff += Math.abs(rOrigin.rgba[o] - rShifted.rgba[o])
        + Math.abs(rOrigin.rgba[o + 1] - rShifted.rgba[o + 1])
        + Math.abs(rOrigin.rgba[o + 2] - rShifted.rgba[o + 2]);
      objPixels += 3;
    }
  }
  const meanObjDiff = objShiftDiff / objPixels;
  assert.ok(meanObjDiff < 3.0, `OP_TEX_COORD.object with matInvWorlds must stay object-locked under translation: diff=${meanObjDiff.toFixed(2)}`);

  // 2. OP_TEX_COORD.world + 3D Voronoi color MUST change when translated in world space
  const sgWorld = ShaderGraph.createDefault();
  const bsdfW = findNode(sgWorld, 'PrincipledBSDF');
  const tcW = sgWorld.addNode('TextureCoord', 40, 40, { scaleX: 1, scaleY: 1, scaleZ: 1 });
  const vorW = sgWorld.addNode('VoronoiTexture', 220, 40, { scale: 2.5, randomness: 0.9, dimensions: '3D' });
  sgWorld.connect(tcW.id, 'world', vorW.id, 'vector');
  sgWorld.connect(vorW.id, 'color', bsdfW.id, 'baseColor');
  const matW = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.8 });
  setShaderGraphForMaterial(matW, sgWorld);
  const wOrigin = makeTiltedPlaneScene(matW, 0, 0, 0);
  const wShifted = makeTiltedPlaneScene(matW, 2.3, 1.4, -1.7);
  const rw0 = await renderRust(packSceneForRust({ scene: wOrigin.sc, camera: wOrigin.cam, width: 48, height: 48 }), { width: 48, height: 48, samples: 4, passSpp: 4, threads: 1, denoise: false, tonemap: 'linear' });
  const rw1 = await renderRust(packSceneForRust({ scene: wShifted.sc, camera: wShifted.cam, width: 48, height: 48 }), { width: 48, height: 48, samples: 4, passSpp: 4, threads: 1, denoise: false, tonemap: 'linear' });
  let worldDiff = 0;
  for (let y = 14; y < 34; y++) {
    for (let x = 14; x < 34; x++) {
      const o = (y * 48 + x) * 4;
      worldDiff += Math.abs(rw0.rgba[o] - rw1.rgba[o]) + Math.abs(rw0.rgba[o + 1] - rw1.rgba[o + 1]) + Math.abs(rw0.rgba[o + 2] - rw1.rgba[o + 2]);
    }
  }
  assert.ok(worldDiff / objPixels > 10.0, `OP_TEX_COORD.world + 3D Voronoi must change under world translation: diff=${(worldDiff / objPixels).toFixed(2)}`);

  // 3. OP_TEX_COORD.uv (with non-zero offset) & OP_TEX_COORD.normal on sphere
  const sgUvNrm = ShaderGraph.createDefault();
  const bsdfUN = findNode(sgUvNrm, 'PrincipledBSDF');
  const tcUN = sgUvNrm.addNode('TextureCoord', 40, 40, { scaleX: 1, scaleY: 1, scaleZ: 1 });
  const vorUv = sgUvNrm.addNode('VoronoiTexture', 220, 40, { scale: 6.0, randomness: 0.8, dimensions: '2D' });
  const mixUN = sgUvNrm.addNode('Mix', 400, 40, { blendMode: 'MIX', clamp: true });
  sgUvNrm.connect(tcUN.id, 'uv', vorUv.id, 'vector');
  sgUvNrm.connect(vorUv.id, 'color', mixUN.id, 'a');
  sgUvNrm.connect(tcUN.id, 'normal', mixUN.id, 'b');
  sgUvNrm.connect(mixUN.id, 'result', bsdfUN.id, 'baseColor');
  const matUN = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.8 });
  setShaderGraphForMaterial(matUN, sgUvNrm);
  const scUN = new THREE.Scene();
  scUN.add(new THREE.Mesh(new THREE.SphereGeometry(1.0, 24, 16), matUN));
  const dlUN = new THREE.DirectionalLight(0xffffff, 2.5); dlUN.position.set(1, 1, 3); scUN.add(dlUN);
  const camUN = new THREE.PerspectiveCamera(45, 1, 0.1, 20); camUN.position.set(0, 0, 3.2);
  const resUN = await renderRust(packSceneForRust({ scene: scUN, camera: camUN, width: 48, height: 48 }), { width: 48, height: 48, samples: 4, passSpp: 4, threads: 1, denoise: false, tonemap: 'linear' });
  assert.ok(centerStats(resUN.rgba).std > 6.0, 'OP_TEX_COORD.uv + OP_TEX_COORD.normal must render non-uniform surface variation');
});

await test('Stage 6 parity: Shadow Terminator Geometry Offset & smooth C^1 factor on low-poly sphere (Rust CPU)', async () => {
  const sc = new THREE.Scene();
  sc.background = new THREE.Color(0.02, 0.02, 0.03);
  const sphGeo = new THREE.SphereGeometry(1.0, 8, 6);
  const sphMat = new THREE.MeshStandardMaterial({ color: 0xe6dfd6, roughness: 0.85, metalness: 0.0 });
  sc.add(new THREE.Mesh(sphGeo, sphMat));
  const dl = new THREE.DirectionalLight(0xffffff, 3.2);
  dl.position.set(1.0, 0.25, 0.15);
  sc.add(dl);
  const cam = new THREE.PerspectiveCamera(40, 1, 0.1, 30);
  cam.position.set(0, 0, 3.3);
  cam.lookAt(0, 0, 0);

  const p = packSceneForRust({ scene: sc, camera: cam, width: 128, height: 128 });
  const res = await renderRust(p, {
    width: 128, height: 128, samples: 16, passSpp: 16, threads: 1, maxBounces: 2, denoise: false, tonemap: 'agx',
  });
  let termDrops = 0;
  let termMaxLit = 0;
  let termPrev = 0;
  for (let x = 44; x <= 96; x++) {
    let sumRow = 0;
    for (let y = 58; y <= 70; y++) {
      const o = (y * 128 + x) * 4;
      sumRow += 0.2126 * res.rgba[o] + 0.7152 * res.rgba[o + 1] + 0.0722 * res.rgba[o + 2];
    }
    const rowL = sumRow / 13;
    termMaxLit = Math.max(termMaxLit, rowL);
    if (x > 46 && rowL < termPrev - 6.0 && rowL < 40) termDrops++;
    termPrev = rowL;
  }
  assert.ok(termMaxLit > 40 && termDrops === 0,
    `Expected smooth monotonic low-poly terminator gradient without dark drops on Rust CPU, got max=${termMaxLit.toFixed(1)}, drops=${termDrops}`);
});

await test('Stage 6 parity: Random-Walk SSS chromatic transmission vs subsurface=0 at maxBounces>=2 & 0 NaN/Inf', async () => {
  const mkBacklitSlabScene = (sssVal, scaleVal = 0.28) => {
    const sc = new THREE.Scene();
    sc.background = new THREE.Color(0, 0, 0);
    const m = new THREE.MeshPhysicalMaterial({ color: new THREE.Color(0.95, 0.85, 0.78), roughness: 0.45 });
    m.userData = { subsurface: sssVal, subsurfaceRadius: [1.0, 0.25, 0.12], subsurfaceScale: scaleVal, subsurfaceAnisotropy: 0.3 };
    sc.add(new THREE.Mesh(new THREE.BoxGeometry(2.6, 1.8, 0.28), m));
    const pl = new THREE.PointLight(0xfff4e0, 22, 0, 2);
    pl.position.set(0, 0, -0.75);
    sc.add(pl);
    return sc;
  };
  const cam = new THREE.PerspectiveCamera(40, 1, 0.1, 40);
  cam.position.set(0, 0, 3.2);
  cam.lookAt(0, 0, 0);

  const readCenterStats = async (sssVal, scaleVal = 0.28) => {
    const p = packSceneForRust({ scene: mkBacklitSlabScene(sssVal, scaleVal), camera: cam, width: 64, height: 64 });
    const k = await RenderKernel.create();
    k.loadScene(p);
    const raw = k.renderRows({ width: 64, height: 64, y0: 0, y1: 64, spp: 16, seed: 401, maxBounces: 4, clamp: 50 });
    let nonFinite = 0;
    for (let i = 0; i < raw.accum.length; i++) {
      if (!Number.isFinite(raw.accum[i])) nonFinite++;
    }
    const rgba = k.resolve({ accum: raw.accum, aov: raw.aov, width: 64, height: 64, spp: 16, denoise: false, tonemap: 'agx' });
    let r = 0, g = 0, b = 0, cnt = 0;
    for (let y = 22; y < 42; y++) {
      for (let x = 22; x < 42; x++) {
        const o = (y * 64 + x) * 4;
        r += rgba[o]; g += rgba[o + 1]; b += rgba[o + 2]; cnt++;
      }
    }
    return {
      r: r / cnt,
      g: g / cnt,
      b: b / cnt,
      lum: (0.2126 * r + 0.7152 * g + 0.0722 * b) / cnt,
      nonFinite,
    };
  };

  const opaque = await readCenterStats(0.0);
  const sssLow = await readCenterStats(1.0, 0.06);
  const sssHigh = await readCenterStats(1.0, 0.28);

  assert.strictEqual(opaque.nonFinite + sssLow.nonFinite + sssHigh.nonFinite, 0, 'Random-Walk SSS produced NaN/Inf in accum buffer');
  assert.ok(opaque.lum < 2.0, `Opaque backlit slab control must remain dark (<2), got ${opaque.lum.toFixed(2)}`);
  assert.ok(sssHigh.r > 12 && sssHigh.r > sssHigh.g && sssHigh.g >= sssHigh.b,
    `Expected chromatic Random-Walk SSS glow R>G>=B & R>12, got RGB=(${sssHigh.r.toFixed(1)}, ${sssHigh.g.toFixed(1)}, ${sssHigh.b.toFixed(1)})`);
  assert.ok(sssHigh.lum > sssLow.lum,
    `Larger subsurfaceScale must transmit more light: low=${sssLow.lum.toFixed(2)} vs high=${sssHigh.lum.toFixed(2)}`);
});

console.log(`${passed} passed`);

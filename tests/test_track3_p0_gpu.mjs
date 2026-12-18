#!/usr/bin/env node
/**
 * Track 3.0 Render Architecture Baseline + Track 3.1/3.9 P0 GPU Correctness Suite
 * Verifies:
 *   - Track 3.0 & AUD-RND-03: 128 MiB Core limits, 65535 dispatch bounds (3.9.1), GPU error propagation (3.9.2)
 *   - AUD-RND-01: Race-free Wavefront shadow reduction, ReSTIR 'on'/'auto'/'off' telemetry & final isSssExit
 *   - AUD-RND-02: SVGF G-buffer t/t-1, real curMotionTex float vectors (10.4), camera cut reset & mId edge-stopping
 *
 * Run:
 *   node tests/test_track3_p0_gpu.mjs [--offline]
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startStaticTestServer, launchCdpBrowser, findChromeBinary, handlePrerequisiteMissing } from './helpers/chrome-cdp-harness.mjs';

await import('./three-resolve-hooks.mjs');

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const wfJs = fs.readFileSync(path.join(ROOT, 'js/render/webgpu-wavefront.js'), 'utf8');
const svgfWgsl = fs.readFileSync(path.join(ROOT, 'js/render/svgf-decoupled.wgsl'), 'utf8');
const ptJs = fs.readFileSync(path.join(ROOT, 'js/render/webgpu-pathtracer.js'), 'utf8');

let failedChecks = 0;
function check(label, fn) {
  try {
    const detail = fn();
    console.log(`ok   ${label}${detail ? ' — ' + detail : ''}`);
  } catch (err) {
    failedChecks += 1;
    console.error(`FAIL ${label}: ${err.message}`);
  }
}
async function checkAsync(label, fn) {
  try {
    const detail = await fn();
    console.log(`ok   ${label}${detail ? ' — ' + detail : ''}`);
  } catch (err) {
    failedChecks += 1;
    console.error(`FAIL ${label}: ${err.message}`);
  }
}

check('AUD-RND-01 static: wfShadowMain uses race-free reduction instead of non-atomic RMW', () => {
  const shadowFn = wfJs.slice(wfJs.indexOf('fn wfShadowMain'), wfJs.indexOf('fn wfShadowMain') + 2600);
  assert.equal(/wfPool\[pBase \+ 1u\]\s*=\s*vec4<f32>\(cur\.xyz \+/.test(shadowFn), false, 'wfShadowMain RMW on wfPool');
  assert.equal(/restirDiBuf\[svBase\]\s*=\s*bitcast<vec4<u32>>\(vec4<f32>\(curD\.rgb \+/.test(shadowFn), false, 'wfShadowMain RMW on restirDiBuf');
  assert.ok(/wfShadowReduceMain/.test(wfJs), 'Missing wfShadowReduceMain');
  assert.ok(/if\s*\(\(\s*b\s*<\s*mb\s*\|\|\s*hasSss\s*\)/.test(wfJs), 'Missing final-bounce SSS shadow pass');
});

check('AUD-RND-02 static: SVGF reads curMotionTex & enforces mId/bilateral variance edge-stopping', () => {
  assert.ok(/curMotionTex/.test(svgfWgsl), 'SVGF_TEMPORAL missing curMotionTex');
  const atrous = svgfWgsl.slice(svgfWgsl.indexOf('fn atrousMain'));
  assert.ok(/mId0|qg2v\.w/.test(atrous.slice(0, atrous.indexOf('let sigmaDiff'))), 'SVGF variance filter lacks mId');
  assert.ok(/abs\(qg2\.w\s*-\s*mId0\)/.test(atrous), 'SVGF atrous lacks mId edge-stopping');
});

check('AUD-RND-03 static: removes legacy 64 B/px gbuf/prevGbuf & bounds dispatch workgroups', () => {
  assert.equal(/_ensureBuffer\('gbuf'/.test(ptJs), false, 'Legacy gbuf buffer still allocated');
  assert.equal(/_ensureBuffer\('prevGbuf'/.test(ptJs), false, 'Legacy prevGbuf buffer still allocated');
  assert.ok(/getGpuMemoryStats/.test(ptJs) && /pushErrorScope/.test(ptJs), 'Missing memory stats or error scope propagation');
});

check('Track 3.9.1 & 3.9.7(10.1): ReSTIR option contract & 65535 compute workgroup bounds across limits', () => {
  // Loaded synchronously via dynamic import check in async block below
  assert.ok(wfJs.includes('assertDispatchWorkgroups'), 'Wavefront missing assertDispatchWorkgroups');
});

await checkAsync('Track 3.9.1/3.9.2/3.9.7(10.1): Offline super-tile workgroup limits, ReSTIR contract & GPU error propagation', async () => {
  const { computeRestirSuperTilePlan, shouldEnableRestirDi, normalizeRestirDiOption, RESTIR_DI_BUF_BYTES_PER_PIXEL } = await import('../js/render/webgpu-restir-di.js');
  const { computeWaveTileCap } = await import('../js/render/webgpu-wavefront.js');
  const { WebGPUPathTracer, WebGPURenderError, WebGPUDeviceLostError } = await import('../js/render/webgpu-pathtracer.js');

  for (const limit of [128 * 1024 * 1024, 256 * 1024 * 1024, 512 * 1024 * 1024, 1024 * 1024 * 1024]) {
    for (const [w, h] of [[1280, 720], [1920, 1080], [2560, 1440], [3840, 2160], [2160, 3840], [1279, 719], [3841, 2161]]) {
      const plan = computeRestirSuperTilePlan(w * h, w, h, limit, 0, 65535);
      let cov = 0;
      for (const b of plan.bands) {
        assert.strictEqual(b.superStart, cov, `${w}x${h} gap at superStart`);
        assert.ok(b.superCount * RESTIR_DI_BUF_BYTES_PER_PIXEL <= limit, `${w}x${h} band exceeds binding limit`);
        assert.ok(Math.ceil(b.superCount / 64) <= 65535, `${w}x${h} band exceeds 65535 workgroups`);
        cov += b.superCount;
      }
      assert.strictEqual(cov, w * h);
    }
  }
  const max1D = 65535 * 64;
  assert.strictEqual(computeRestirSuperTilePlan(max1D, max1D, 1, 1024 ** 3, 0, 65535).tiled, false);
  const over1D = computeRestirSuperTilePlan(max1D + 1, max1D + 1, 1, 1024 ** 3, 0, 65535);
  assert.strictEqual(over1D.tiled, true);
  assert.ok(over1D.bands.every((b) => Math.ceil(b.superCount / 64) <= 65535));
  assert.ok(computeWaveTileCap(200000, 1024 ** 3, 0, 512) <= Math.floor((512 * 64) / 3));

  assert.strictEqual(normalizeRestirDiOption('on'), 'on');
  assert.strictEqual(shouldEnableRestirDi({ restirDiOpt: 'on', numAnalytic: 1 }), true);
  assert.strictEqual(shouldEnableRestirDi({ restirDiOpt: true, numAnalytic: 1 }), true);
  assert.strictEqual(shouldEnableRestirDi({ restirDiOpt: 'auto', numEmissive: 1 }), true);
  assert.strictEqual(shouldEnableRestirDi({ restirDiOpt: 'off', numAnalytic: 1 }), false);
  assert.strictEqual(shouldEnableRestirDi({ restirDiOpt: false, numAnalytic: 1 }), false);
  assert.throws(() => normalizeRestirDiOption('bogus'), RangeError);

  // Error scope & device lost propagation on mock device
  const mockErrDev = {
    limits: { maxBufferSize: 256 * 1024 * 1024, maxStorageBufferBindingSize: 128 * 1024 * 1024 },
    _scopes: [],
    pushErrorScope(f) { this._scopes.push(f); },
    async popErrorScope() {
      const f = this._scopes.pop();
      return f === 'validation' ? { message: 'Injected validation dispatch failure' } : null;
    },
    queue: { onSubmittedWorkDone: async () => {}, submit() {}, writeBuffer() {} },
  };
  const ptMock = new WebGPUPathTracer(mockErrDev, 'bgra8unorm');
  const errList = await ptMock._popAndCollectFrameErrors(ptMock._pushFrameErrorScopes());
  assert.strictEqual(errList.length, 1);
  assert.strictEqual(errList[0].kind, 'validation');
  assert.throws(() => { throw new WebGPURenderError(errList[0].message, { kind: errList[0].kind }); }, /Injected validation/);
  assert.throws(() => { throw new WebGPUDeviceLostError('lost'); }, { name: 'WebGPUDeviceLostError' });
  return '4K/limit boundaries, ReSTIR contract & error scopes OK';
});

await checkAsync('AUD-RND-03 strict 128 MiB Core & toggle leak guard (720p..4K + odd)', async () => {
  const CORE_MAX_BUF = 256 * 1024 * 1024;
  const CORE_MAX_SBB = 128 * 1024 * 1024;
  const { WebGPUPathTracer } = await import('../js/render/webgpu-pathtracer.js');
  const { SvgfDecoupledDenoiser, createTexToBufPipeline } = await import('../js/render/svgf-decoupled.js');
  const { createWavefrontPipelines } = await import('../js/render/webgpu-wavefront.js');
  const { createRestirDiPipelines } = await import('../js/render/webgpu-restir-di.js');
  const { createUpscalerPipelines } = await import('../js/render/webgpu-upscaler.js');

  const prev = { s: globalThis.GPUShaderStage, b: globalThis.GPUBufferUsage, t: globalThis.GPUTextureUsage };
  globalThis.GPUShaderStage = { COMPUTE: 4, VERTEX: 1, FRAGMENT: 2 };
  globalThis.GPUBufferUsage = { UNIFORM: 64, STORAGE: 128, COPY_SRC: 4, COPY_DST: 8, INDIRECT: 256 };
  globalThis.GPUTextureUsage = { TEXTURE_BINDING: 4, STORAGE_BINDING: 8, COPY_SRC: 1, COPY_DST: 2, RENDER_ATTACHMENT: 16 };
  try {
    const liveBufs = new Set();
    const liveTexs = new Set();
    const mockDevice = {
      limits: { maxBufferSize: CORE_MAX_BUF, maxStorageBufferBindingSize: CORE_MAX_SBB, maxStorageBuffersPerShaderStage: 8, minUniformBufferOffsetAlignment: 256, maxComputeWorkgroupsPerDimension: 65535 },
      createShaderModule: ({ label, code }) => ({ label, code, getCompilationInfo: async () => ({ messages: [] }) }),
      createBindGroupLayout: ({ label, entries }) => {
        const sbCount = (entries || []).filter((e) => e.buffer && e.buffer.type !== 'uniform').length;
        assert.ok(sbCount <= 8, `BGL ${label} exceeded 8 storage buffers (${sbCount})`);
        return { label, entries };
      },
      createPipelineLayout: ({ bindGroupLayouts }) => ({ bindGroupLayouts }),
      createComputePipelineAsync: async ({ compute }) => ({ entryPoint: compute?.entryPoint, getBindGroupLayout: () => ({}) }),
      createRenderPipeline: () => ({ getBindGroupLayout: () => ({}) }),
      createRenderPipelineAsync: async () => ({ getBindGroupLayout: () => ({}) }),
      createSampler: () => ({}),
      createBindGroup: () => ({}),
      createBuffer: ({ size, usage }) => {
        assert.ok(size <= CORE_MAX_BUF, `createBuffer exceeded 256 MiB (${size})`);
        if (usage & 128) assert.ok(size <= CORE_MAX_SBB, `storage buffer exceeded 128 MiB (${size})`);
        const b = { size, usage, destroy() { liveBufs.delete(b); } };
        liveBufs.add(b);
        return b;
      },
      createTexture: ({ size, format }) => {
        const bpp = format === 'rgba32float' ? 16 : (format === 'rgba16float' ? 8 : 4);
        const t = { bytes: (size?.width || 1) * (size?.height || 1) * (size?.depthOrArrayLayers || 1) * bpp, createView: () => ({}), destroy() { liveTexs.delete(t); } };
        liveTexs.add(t);
        return t;
      },
      createCommandEncoder: () => ({
        beginComputePass: () => ({ setPipeline() {}, setBindGroup() {}, dispatchWorkgroups() {}, dispatchWorkgroupsIndirect() {}, end() {} }),
        beginRenderPass: () => ({ setPipeline() {}, setBindGroup() {}, draw() {}, end() {} }),
        copyBufferToBuffer() {}, copyTextureToTexture() {}, finish: () => ({}),
      }),
      queue: { writeBuffer() {}, writeTexture() {}, submit() {}, onSubmittedWorkDone: async () => {} },
    };
    const pt = new WebGPUPathTracer({ preferOffscreen: true });
    pt.device = mockDevice; pt.format = 'bgra8unorm';
    const cc = async (l, c) => mockDevice.createShaderModule({ label: l, code: c });
    const wf = await createWavefrontPipelines(mockDevice, cc);
    const rs = await createRestirDiPipelines(mockDevice, cc);
    pt._wfPipelines = wf.pipelines; pt._wfLayouts = wf.layouts;
    pt._restirPipelines = rs.pipelines; pt._restirLayouts = rs.layouts;
    pt._svgfDecoupled = await SvgfDecoupledDenoiser.create(mockDevice, cc);
    const ttb = await createTexToBufPipeline(mockDevice, cc);
    pt._texToBufPipeline = ttb.pipeline; pt._texToBufBgl = ttb.bgl;
    const upBuilt = await createUpscalerPipelines(mockDevice, cc, 'bgra8unorm');
    pt._upscalePipeline = upBuilt.upscalePipeline; pt._upscaleBlitPipeline = upBuilt.upscaleBlitPipeline;
    pt._blitPipeline = mockDevice.createRenderPipeline();
    pt._sampler = pt._clampSampler = pt._repeatClampSampler = pt._clampRepeatSampler = mockDevice.createSampler();
    pt._ensureBuffer('uniform', 288, 64 | 8); pt._ensureBuffer('blitUniform', 32, 64 | 8);
    pt._ensureBuffer('upscaleUniform', 176, 64 | 8); pt._ensureBuffer('texToBufUniform', 16, 64 | 8); pt._ensureBuffer('restirDummy', 128, 128);
    pt.kernel = {
      loadScene() {}, refitScene: () => false,
      exportBvh2ForGpu: () => ({ nodesF32: new Float32Array([0, 0, 0, 0, 1, 1, 1, 0]), triGeomF32: new Float32Array(12), triAttrF32: new Float32Array(16), triCount: 1 }),
      collapseBvh2ToCwbvh: () => new Float32Array(12),
      buildLightBvhRaw: () => ({ analyticNodes: new Float32Array(0), emissiveNodes: new Float32Array(0) }),
      exportEmissiveCdfForGpu: () => null, exportPrevTrisForGpu: () => null, exportEnvCdfForGpu: () => null,
    };
    const packed = {
      sceneSignature: 'core128', tris: new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 0]),
      attrs: new Float32Array(16), mats: new Float32Array(56),
      lights: new Float32Array([1, 0, 1, 0, 2, 2, 2, 0, 0, -1, 0, 0, 0, 0, 0, 0]),
      textures: { count: 0, rects: new Float32Array(0) }, env: { w: 1, h: 1, data: new Uint8Array(4), params: new Float32Array(16) },
      camera: new Float32Array([0, 0, 5, 0, 0, 0, -1, 0, 1, 0, 0, 0, 0, 1, 0, 0]), bounds: { min: [-1, -1, -1], max: [1, 1, 1] },
    };
    pt.canvas = { width: 1280, height: 720, getContext: () => ({ configure() {}, getCurrentTexture: () => ({ createView: () => ({}) }) }) };
    pt.ctx = pt.canvas.getContext();

    for (const [w, h, rScale, up] of [[1280, 720, 1, 'off'], [1920, 1080, 1, 'off'], [2560, 1440, 1, 'off'], [3840, 2160, 1, 'off'], [1365, 769, 1, 'off'], [3840, 2160, 0.5, 'on']]) {
      pt.canvas.width = w; pt.canvas.height = h;
      const r = await pt.renderFrame(packed, { width: w, height: h, renderScale: rScale, upscale: up, samples: 1, denoise: true, restirDi: 'on', temporal: true });
      assert.strictEqual(r.restirDi, true, 'restirDi: on must enable ReSTIR');
    }
    const peakAll = [...liveBufs].reduce((s, b) => s + b.size, 0) + [...liveTexs].reduce((s, t) => s + t.bytes, 0);
    const rOff = await pt.renderFrame(packed, { width: 1920, height: 1080, samples: 1, denoise: false, restirDi: 'off', upscale: 'off', temporal: false });
    assert.strictEqual(rOff.restirDi, false);
    assert.equal(Boolean(pt._buffers.restirPrev), false);
    assert.equal(Boolean(pt._buffers.restirDiBuf), false);
    assert.equal(Boolean(pt._textures.upscaleCur), false);
    const afterOff = [...liveBufs].reduce((s, b) => s + b.size, 0) + [...liveTexs].reduce((s, t) => s + t.bytes, 0);
    assert.ok(afterOff < peakAll * 0.5, `Leak drop failed: ${peakAll} -> ${afterOff}`);
    pt.dispose();
    return `128 MiB Core OK, ${(peakAll / 1048576).toFixed(1)}->${(afterOff / 1048576).toFixed(1)} MiB`;
  } finally {
    if (prev.s === undefined) delete globalThis.GPUShaderStage; else globalThis.GPUShaderStage = prev.s;
    if (prev.b === undefined) delete globalThis.GPUBufferUsage; else globalThis.GPUBufferUsage = prev.b;
    if (prev.t === undefined) delete globalThis.GPUTextureUsage; else globalThis.GPUTextureUsage = prev.t;
  }
});

if (process.argv.includes('--offline')) process.exit(failedChecks ? 1 : 0);

const chromeBin = findChromeBinary();
if (!chromeBin) {
  handlePrerequisiteMissing('Chrome/Chromium not found for real WebGPU Track 3 P0 probes', { offlineCode: failedChecks ? 1 : 0 });
}

const srv = await startStaticTestServer({ rootDir: ROOT });
const browser = await launchCdpBrowser({ chromeBin, prefix: 'wbs-t3-p0-' });
let skipReason = null;
try {
  await browser.navigate(`${srv.baseUrl}/index.html`, 1200);
  const gpuRes = await browser.evalAsync(`(async () => {
    const { WebGPUPathTracer, WebGPURenderError } = await import('./js/render/webgpu-pathtracer.js');
    let adT = null;
    const adapter = await Promise.race([
      WebGPUPathTracer.probeAdapter(),
      new Promise((r) => { adT = setTimeout(() => r({ supported: false, isFallback: true, label: 'timeout' }), 15000); }),
    ]);
    if (adT !== null) clearTimeout(adT);
    if (!adapter.supported || adapter.isFallback) return { skip: true, reason: adapter.label };
    for (let i = 0; i < 200 && !window.THREE; i++) await new Promise((r) => setTimeout(r, 100));
    const THREE = await import('three');
    const { packSceneToRustAbi } = await import('./js/render/scene-abi-adapter.js');
    const { createProceduralHdriTexture } = await import('./js/render/procedural-hdri.js');

    const t0 = performance.now();
    const pt = new WebGPUPathTracer({ preferOffscreen: true });
    await pt.init();
    const initMs = +(performance.now() - t0).toFixed(1);

    const readCanvasStats = () => {
      const c2 = document.createElement('canvas'); c2.width = pt.canvas.width; c2.height = pt.canvas.height;
      const ctx = c2.getContext('2d'); ctx.drawImage(pt.canvas, 0, 0);
      const data = ctx.getImageData(0, 0, c2.width, c2.height).data;
      let sum = 0;
      const stride = 4 * c2.width, cx = c2.width >> 1, cy = c2.height >> 1;
      for (let i = 0; i < data.length; i += 4) sum += 0.2126 * data[i] + 0.7152 * data[i + 1] + 0.0722 * data[i + 2];
      const at = (x, y) => { const o = y * stride + x * 4; return [data[o], data[o + 1], data[o + 2]]; };
      return {
        mean: +(sum / (c2.width * c2.height)).toFixed(2),
        mid: at(cx, cy), left: at(Math.floor(c2.width * 0.22), cy), right: at(Math.floor(c2.width * 0.78), cy),
        seamLeft: at(Math.max(0, cx - 2), cy), seamRight: at(Math.min(c2.width - 1, cx + 2), cy),
      };
    };

    // Scene 1: Multi-light determinism & ReSTIR runtime telemetry ('on' vs 'off')
    const sc1 = new THREE.Scene();
    const hdri = createProceduralHdriTexture({ THREE, preset: 'studio-softbox', width: 64, height: 32 });
    sc1.environment = hdri; sc1.userData.rawEnvironmentSource = hdri; sc1.background = hdri;
    const floor = new THREE.Mesh(new THREE.PlaneGeometry(10, 10), new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.9 }));
    floor.rotation.x = -Math.PI / 2;
    const emBox = new THREE.Mesh(new THREE.BoxGeometry(1, 0.2, 1), new THREE.MeshStandardMaterial({ color: 0x000000, emissive: 0xffffff, emissiveIntensity: 8 }));
    emBox.position.set(0, 2.5, 0);
    const dirL = new THREE.DirectionalLight(0xffffff, 4); dirL.position.set(2, 4, 2);
    const cam1 = new THREE.PerspectiveCamera(45, 1, 0.1, 100); cam1.position.set(0, 1.5, 5); cam1.lookAt(0, 0.2, 0); cam1.updateMatrixWorld(true);
    sc1.add(floor, emBox, dirL);
    const p1 = packSceneToRustAbi(pt.kernel, { scene: sc1, camera: cam1, width: 128, height: 128 });
    const f0 = performance.now();
    const resOff = await pt.renderFrame(p1, { width: 128, height: 128, samples: 8, maxBounces: 2, denoise: false, restirDi: 'off', temporal: false, seed: 42 });
    const firstFrameMs = +(performance.now() - f0).toFixed(1);
    const multiMeans = [readCanvasStats().mean];
    for (let k = 0; k < 3; k++) {
      await pt.renderFrame(p1, { width: 128, height: 128, samples: 8, maxBounces: 2, denoise: false, restirDi: 'off', temporal: false, seed: 42 });
      multiMeans.push(readCanvasStats().mean);
    }
    const resOn = await pt.renderFrame(p1, { width: 128, height: 128, samples: 2, maxBounces: 2, denoise: false, restirDi: 'on', temporal: false, seed: 42 });

    // Scene 2: Mirror bounce -> Backlit SSS slab exit at b == maxBounces
    const scSss = new THREE.Scene();
    const sssMat = new THREE.MeshPhysicalMaterial({ color: 0x111111, roughness: 0.6, thickness: 0.8, attenuationColor: new THREE.Color(1.0, 0.4, 0.1), attenuationDistance: 0.35 });
    sssMat.userData = { subsurface: 1.0, subsurfaceScale: 0.5, subsurfaceRadius: [1.0, 0.4, 0.2] };
    const mirror = new THREE.Mesh(new THREE.PlaneGeometry(4, 4), new THREE.MeshStandardMaterial({ color: 0xffffff, metalness: 1.0, roughness: 0.02 }));
    mirror.position.set(0, -0.6, 0); mirror.rotation.x = -Math.PI / 2;
    const slab = new THREE.Mesh(new THREE.BoxGeometry(2.5, 2.5, 0.18), sssMat); slab.position.set(0, 0.6, 0);
    const backDir = new THREE.DirectionalLight(0xffddaa, 30); backDir.position.set(0, 0.6, -5);
    const camS = new THREE.PerspectiveCamera(45, 1, 0.1, 100); camS.position.set(0, 0.2, 2.8); camS.lookAt(0, -0.45, 0); camS.updateMatrixWorld(true);
    scSss.add(mirror, slab, backDir);
    await pt.renderFrame(packSceneToRustAbi(pt.kernel, { scene: scSss, camera: camS, width: 96, height: 96 }), { width: 96, height: 96, samples: 16, maxBounces: 2, denoise: false, restirDi: 'off', temporal: false, seed: 7 });
    const sssMb1 = readCanvasStats().mid[0];

    // Scene 3: Moving object & moving camera -> read REAL curMotionTex float values (10.4) + camera cut reset
    const scMov = new THREE.Scene();
    const bgPlane = new THREE.Mesh(new THREE.PlaneGeometry(10, 10), new THREE.MeshStandardMaterial({ color: 0x222222, roughness: 0.9 }));
    const movBox = new THREE.Mesh(new THREE.BoxGeometry(1.0, 1.0, 0.4), new THREE.MeshStandardMaterial({ color: 0xeeeeee, roughness: 0.8 }));
    const keyL = new THREE.DirectionalLight(0xffffff, 5); keyL.position.set(0, 2, 5);
    const camM = new THREE.PerspectiveCamera(45, 1, 0.1, 100); camM.position.set(0, 0, 4); camM.lookAt(0, 0, 0); camM.updateMatrixWorld(true);
    scMov.add(bgPlane, movBox, keyL);
    movBox.position.set(-0.3, 0, 0.3); movBox.updateMatrixWorld(true);
    const pM1 = packSceneToRustAbi(pt.kernel, { scene: scMov, camera: camM, width: 64, height: 64 });
    await pt.renderFrame(pM1, { width: 128, height: 128, samples: 4, maxBounces: 2, denoise: true, upscale: 'on', renderScale: 0.5, restirDi: 'off', temporal: true, seed: 11 });
    movBox.position.set(0.3, 0, 0.3); movBox.updateMatrixWorld(true);
    await pt.renderFrame(packSceneToRustAbi(pt.kernel, { scene: scMov, camera: camM, width: 64, height: 64, prevPacked: pM1 }), { width: 128, height: 128, samples: 4, maxBounces: 2, denoise: true, upscale: 'on', renderScale: 0.5, restirDi: 'off', temporal: true, seed: 12 });
    const movStats = readCanvasStats();
    const objMotion = await pt.inspectSvgfMotion();
    camM.position.x = 0.6; camM.lookAt(0.6, 0, 0); camM.updateMatrixWorld(true);
    await pt.renderFrame(packSceneToRustAbi(pt.kernel, { scene: scMov, camera: camM, width: 64, height: 64 }), { width: 128, height: 128, samples: 4, maxBounces: 2, denoise: true, upscale: 'off', restirDi: 'off', temporal: true, seed: 13 });
    const camMotion = await pt.inspectSvgfMotion();
    await pt.renderFrame(packSceneToRustAbi(pt.kernel, { scene: scMov, camera: camM, width: 64, height: 64 }), { width: 128, height: 128, samples: 2, maxBounces: 2, denoise: true, upscale: 'off', restirDi: 'off', temporal: false, seed: 14 });
    const hasPrevAfterCut = pt._hasPrevHistory;

    // Scene 4: Coplanar 2-material boundary through SVGF atrous
    const scEdge = new THREE.Scene();
    const lp = new THREE.Mesh(new THREE.PlaneGeometry(3, 4), new THREE.MeshStandardMaterial({ color: 0x050505, roughness: 0.9 })); lp.position.set(-1.5, 0, 0);
    const rp = new THREE.Mesh(new THREE.PlaneGeometry(3, 4), new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.9 })); rp.position.set(1.5, 0, 0);
    const edgeL = new THREE.DirectionalLight(0xffffff, 6); edgeL.position.set(0, 0, 5);
    const camE = new THREE.PerspectiveCamera(45, 1, 0.1, 100); camE.position.set(0, 0, 4); camE.lookAt(0, 0, 0); camE.updateMatrixWorld(true);
    scEdge.add(lp, rp, edgeL);
    const pEdge = packSceneToRustAbi(pt.kernel, { scene: scEdge, camera: camE, width: 128, height: 128 });
    await pt.renderFrame(pEdge, { width: 128, height: 128, samples: 1, maxBounces: 2, denoise: false, restirDi: 'off', temporal: false, seed: 5 });
    const edgeRefStats = readCanvasStats();
    await pt.renderFrame(pEdge, { width: 128, height: 128, samples: 1, maxBounces: 2, denoise: true, denoisePasses: 4, restirDi: 'off', temporal: false, seed: 5 });
    const edgeStats = readCanvasStats();

    // Negative test (3.9.2): inject REAL WebGPU validation error INSIDE pt.renderFrame() -> catch WebGPURenderError, recover cleanly, AND propagate to VideoExportManager.renderVideo()
    let caughtRenderErr = null;
    const origSubmit = pt.device.queue.submit.bind(pt.device.queue);
    pt.device.queue.submit = (cbs) => {
      pt.device.queue.submit = origSubmit;
      pt.device.createBuffer({ size: 64, usage: 0 });
      return origSubmit(cbs);
    };
    try {
      await pt.renderFrame(pEdge, { width: 64, height: 64, samples: 1, maxBounces: 1, denoise: false, restirDi: 'off', temporal: false, seed: 9 });
    } catch (e) { caughtRenderErr = { name: e?.name, kind: e?.kind, msg: String(e?.message || e) }; }

    // Recovery after injected renderFrame GPU error
    await pt.renderFrame(pEdge, { width: 64, height: 64, samples: 1, maxBounces: 1, denoise: false, restirDi: 'off', temporal: false, seed: 9 });
    const recoveredRightR = readCanvasStats().right[0];

    // Propagation to VideoExportManager.renderVideo()
    const { VideoExportManager } = await import('/js/render/video-export.js');
    const origCreate = WebGPUPathTracer.create;
    let exportErr = null;
    WebGPUPathTracer.create = async (opts) => {
      const tr = await origCreate(opts);
      const oSub = tr.device.queue.submit.bind(tr.device.queue);
      tr.device.queue.submit = (cbs) => {
        tr.device.queue.submit = oSub;
        tr.device.createBuffer({ size: 64, usage: 0 });
        return oSub(cbs);
      };
      return tr;
    };
    const mgr = new VideoExportManager({ scene: scEdge, camera: camE, renderer: { toneMappingExposure: 1 } });
    try {
      await mgr.renderVideo({
        engine: 'webgpu', format: 'mp4', width: 128, height: 128, fps: 24,
        startFrame: 0, endFrame: 0, upscale: 'off', renderScale: 1, rustSamples: 1, rustMaxBounces: 1, includeAudio: false,
      });
    } catch (e) { exportErr = { name: e?.name, kind: e?.kind, isExporting: mgr.isExporting }; }
    WebGPUPathTracer.create = origCreate;

    const uncaptured = pt._lastUncapturedError || '';
    pt.dispose();
    return {
      skip: false, adapter: pt.gpuInfo, initMs, firstFrameMs, multiMeans,
      restirOffFlag: resOff.restirDi, restirOnFlag: resOn.restirDi, sssMb1,
      movLeftR: movStats.left[0], movRightR: movStats.right[0],
      objMotion, camMotion, hasPrevAfterCut,
      edgeRefLeftR: edgeRefStats.seamLeft[0], edgeLeftR: edgeStats.seamLeft[0], edgeRightR: edgeStats.seamRight[0],
      caughtRenderErr, recoveredRightR, exportErr, uncaptured,
    };
  })()`, 180000);

  if (gpuRes.skip) {
    skipReason = `Hardware WebGPU adapter unavailable (${gpuRes.reason})`;
  } else {
    console.log('[Track 3.0 Baseline]', JSON.stringify({ adapter: gpuRes.adapter?.label, initMs: gpuRes.initMs, firstFrameMs: gpuRes.firstFrameMs }));
    check('AUD-RND-01 runtime: Multi-light fixed-seed runs deterministic & restirDi on/off telemetry true', () => {
      const spread = Math.max(...gpuRes.multiMeans) - Math.min(...gpuRes.multiMeans);
      assert.ok(spread <= 0.01, `Spread too high: ${gpuRes.multiMeans.join(', ')}`);
      assert.strictEqual(gpuRes.restirOffFlag, false);
      assert.strictEqual(gpuRes.restirOnFlag, true);
      return `spread=${spread.toFixed(4)}, restirOn=${gpuRes.restirOnFlag}`;
    });
    check('AUD-RND-01 runtime: Final-bounce isSssExit backlit slab receives direct NEE shadow lighting', () => {
      assert.ok(gpuRes.sssMb1 >= 15, `sssMb1=${gpuRes.sssMb1}`);
      return `sssMb1=${gpuRes.sssMb1}`;
    });
    check('AUD-RND-02 & 3.9.7(10.4): Crisp moving box + REAL curMotionTex backward world delta (~-0.6) + camera cut reset', () => {
      assert.ok(gpuRes.movLeftR < 90 && gpuRes.movRightR > 150, `Ghosting: left=${gpuRes.movLeftR}, right=${gpuRes.movRightR}`);
      assert.ok(
        gpuRes.objMotion &&
        gpuRes.objMotion.nanCount === 0 &&
        gpuRes.objMotion.nonZeroCount > 10 &&
        Math.abs(gpuRes.objMotion.meanDx - (-0.6)) < 0.05 &&
        gpuRes.objMotion.maxMag >= 0.55,
        `Invalid obj curMotionTex float stats (expected backward delta meanDx ~ -0.6): ${JSON.stringify(gpuRes.objMotion)}`
      );
      assert.ok(gpuRes.camMotion && gpuRes.camMotion.nanCount === 0 && gpuRes.camMotion.nonZeroCount === 0,
        `Stationary mesh with camera move only should have 0 world object delta: ${JSON.stringify(gpuRes.camMotion)}`);
      assert.strictEqual(gpuRes.hasPrevAfterCut, false, 'temporal=false camera cut must reset _hasPrevHistory');
      return `objNZ=${gpuRes.objMotion.nonZeroCount}, meanDx=${gpuRes.objMotion.meanDx}, camCutReset=true`;
    });
    check('AUD-RND-02 runtime: Coplanar matId boundary prevents bleed under 4x atrous', () => {
      const bleedDelta = Math.abs(gpuRes.edgeLeftR - gpuRes.edgeRefLeftR);
      assert.ok(bleedDelta <= 10 && gpuRes.edgeRightR >= 180, `Bleed: refL=${gpuRes.edgeRefLeftR}, L=${gpuRes.edgeLeftR}, R=${gpuRes.edgeRightR}`);
      return `delta=${bleedDelta}`;
    });
    check('Track 3.9.2 runtime: In-frame GPU validation error -> WebGPURenderError, recovery & VideoExportManager propagation', () => {
      assert.equal(gpuRes.caughtRenderErr?.name, 'WebGPURenderError', JSON.stringify(gpuRes.caughtRenderErr));
      assert.equal(gpuRes.caughtRenderErr?.kind, 'validation');
      assert.ok(gpuRes.recoveredRightR >= 180, `Recovery render failed: R=${gpuRes.recoveredRightR}`);
      assert.equal(gpuRes.exportErr?.name, 'WebGPURenderError', JSON.stringify(gpuRes.exportErr));
      assert.equal(gpuRes.exportErr?.kind, 'validation');
      assert.equal(gpuRes.exportErr?.isExporting, false);
      assert.equal(gpuRes.uncaptured, '', `Uncaptured error: ${gpuRes.uncaptured}`);
      assert.ok(gpuRes.initMs < 180000);
      return `initMs=${gpuRes.initMs}, recoveredR=${gpuRes.recoveredRightR}, exportPropagated=WebGPURenderError(validation)`;
    });
  }
} finally {
  await browser.close();
  await srv.close();
}

if (skipReason) {
  handlePrerequisiteMissing(skipReason, { offlineCode: failedChecks ? 1 : 0 });
}

if (failedChecks > 0) {
  console.error(`\n${failedChecks} TRACK 3 P0 CHECK(S) FAILED`);
  process.exit(1);
}
console.log('\nALL TRACK 3 P0 GPU CHECKS PASSED');

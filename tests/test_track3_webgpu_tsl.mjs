#!/usr/bin/env node
/**
 * Track 3.3 Verification Suite — Three.js r187 WebGPURenderer + TSL Migration (AUD-RND-09)
 * Covers unified r187 singleton, TSL ShaderGraph, Wind, SkyDome, VRM MToonNodeMaterial,
 * TSL RenderPipeline, FrameSource async readback orientation, GLB round-trip & WebGL2 fallback.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

await import('./three-resolve-hooks.mjs');
const THREE = await import('three');
const THREE_WGPU = await import('three/webgpu');
const TSL = await import('three/tsl');
const { MToonNodeMaterial } = await import('@pixiv/three-vrm/nodes');
const { ShaderGraph } = await import('../js/core/shader-graph.js');
const {
  compileShaderGraphToTSL, applyShaderGraphToMaterial, updateShaderGraphUniforms, clearShaderGraphFromMaterial,
} = await import('../js/core/shader-compiler-three.js');
const { InstancingSystem } = await import('../js/core/instancing-system.js');
const { EnvironmentStudio } = await import('../js/core/environment-studio.js');
const { setVRMNodeMaterialClass, registerVRMLoader } = await import('../js/animation/vrm-adapter.js');

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.wasm': 'application/wasm', '.wgsl': 'text/plain; charset=utf-8',
};
let failedChecks = 0;
function check(label, fn) {
  try { console.log(`ok   ${label} — ${fn() || 'ok'}`); }
  catch (err) { failedChecks += 1; console.error(`FAIL ${label}: ${err.stack || err.message}`); }
}
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

// --- Part 1: Offline Three.js r187 + TSL Contracts ---
check('AUD-RND-09 Three r187 singleton & zero ShaderMaterial in core TSL modules', () => {
  assert.equal(THREE.REVISION, '187');
  assert.equal(THREE.Scene, THREE_WGPU.Scene, 'three and three/webgpu must share Scene class');
  assert.equal(typeof TSL.Fn, 'function');
  for (const f of ['js/core/shader-compiler-three.js', 'js/core/instancing-system.js', 'js/render/post-processing-tsl.js']) {
    assert.ok(!read(f).includes('ShaderMaterial'), `${f} still references ShaderMaterial`);
  }
  const embedSrc = read('js/embed/embed-viewer.js');
  assert.ok(!embedSrc.includes('three/webgpu') && !embedSrc.includes('three/tsl'), 'embed-viewer must stay WebGPU-free');
  return `r${THREE.REVISION} singleton OK`;
});

check('AUD-RND-09 TSL ShaderGraph 13-node compilation, uniform O(1) update & clear', () => {
  const g = ShaderGraph.createDefault();
  const bsdf = [...g.nodes.values()].find((n) => n.type === 'PrincipledBSDF');
  const uv1 = g.addNode('UVMap', 0, 0, { channel: 1 });
  const tc = g.addNode('TextureCoord', 0, 30);
  const img = g.addNode('ImageTexture', 20, 0, { slot: 'color' });
  const noise = g.addNode('NoiseTexture', 20, 30, { dimensions: '3D', scale: 5 });
  const vor = g.addNode('VoronoiTexture', 20, 60, { scale: 4 });
  const ramp = g.addNode('ColorRamp', 40, 0);
  const mixN = g.addNode('Mix', 60, 0, { blendMode: 'MULTIPLY' });
  const mathN = g.addNode('Math', 80, 0, { operation: 'SMOOTH_MIN', c: 0.25 });
  const powN = g.addNode('Math', 80, 30, { operation: 'POWER', a: 0, b: -1 });
  const fres = g.addNode('Fresnel', 100, 0);
  const lw = g.addNode('LayerWeight', 100, 30);
  const bump = g.addNode('Bump', 120, 0);
  const nrm = g.addNode('NormalMap', 120, 30);
  g.connect(uv1.id, 'uv', img.id, 'vector');
  g.connect(tc.id, 'object', noise.id, 'vector');
  g.connect(uv1.id, 'uv', vor.id, 'vector');
  g.connect(noise.id, 'fac', ramp.id, 'fac');
  g.connect(ramp.id, 'color', mixN.id, 'a');
  g.connect(vor.id, 'color', mixN.id, 'b');
  g.connect(mixN.id, 'result', bsdf.id, 'baseColor');
  g.connect(fres.id, 'fac', mathN.id, 'a');
  g.connect(lw.id, 'facing', mathN.id, 'b');
  g.connect(mathN.id, 'value', bsdf.id, 'roughness');
  g.connect(powN.id, 'value', bsdf.id, 'emissionStrength');
  g.connect(lw.id, 'fresnel', bsdf.id, 'alpha');
  g.connect(noise.id, 'fac', bump.id, 'height');
  g.connect(bump.id, 'normal', bsdf.id, 'normal');
  void nrm;

  const mat = new THREE.MeshStandardMaterial({ map: new THREE.DataTexture(new Uint8Array([255, 0, 0, 255]), 1, 1) });
  const comp = applyShaderGraphToMaterial(mat, g);
  assert.ok(comp.usesUv1 && comp.hasSmoothMin && comp.hashConst === 374761393);
  assert.ok(mat.colorNode?.isNode && mat.roughnessNode?.isNode && mat.opacityNode?.isNode && mat.normalNode?.isNode);
  const rev0 = g.topologyRevision;
  g.updateNodeProps(noise.id, { scale: 12 });
  assert.equal(updateShaderGraphUniforms(mat, g), true);
  assert.equal(g.topologyRevision, rev0);
  clearShaderGraphFromMaterial(mat);
  assert.equal(mat.colorNode, null);
  assert.equal(mat.normalNode, null);
  return `nodes=${comp.nodeTypes.length}`;
});

check('AUD-RND-09 TSL Wind, TSL SkyDome & VRM MToonNodeMaterial registration', () => {
  const sys = new InstancingSystem({});
  const wMat = new THREE.MeshStandardMaterial();
  sys.applyWindShader(wMat, true);
  assert.ok(wMat.positionNode?.isNode && !wMat.onBeforeCompile?.toString().includes('uWindTime'));
  sys.applyWindShader(wMat, false);
  assert.equal(wMat.positionNode, null);

  const envSc = new THREE.Scene();
  const env = new EnvironmentStudio({ scene: envSc, hdriEnabled: false, autoSky: false });
  env.enableSky(true);
  assert.ok(env.skyMesh?.material?.isNodeMaterial && env.skyMesh.material.uniforms?.sunPosition?.isNode);
  env.dispose();

  setVRMNodeMaterialClass(MToonNodeMaterial);
  let capturedPlugin = null;
  const fakeLoader = { register: (cb) => { capturedPlugin = cb({ json: {}, getDependency: async () => null }); } };
  assert.equal(registerVRMLoader(fakeLoader), true);
  assert.ok(capturedPlugin?.mtoonMaterialPlugin || capturedPlugin);
  return 'wind/sky/vrm OK';
});

if (process.argv.includes('--offline')) process.exit(failedChecks ? 1 : 0);

// --- Part 2: Live Chrome WebGPURenderer + WebGL2 Fallback Parity ---
import { handlePrerequisiteMissing } from './helpers/chrome-cdp-harness.mjs';

const chromeBin = [
  process.env.CHROME_BIN,
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
].find((p) => p && fs.existsSync(p));
if (!chromeBin) handlePrerequisiteMissing('Chrome/Chromium not found for Track 3.3 WebGPU/TSL probes', { offlineCode: failedChecks ? 1 : 0 });

let skipReason = null;

const server = http.createServer((req, res) => {
  const cleanUrl = (req.url || '/').split('?')[0];
  const full = path.resolve(ROOT, cleanUrl === '/' ? 'index.html' : cleanUrl.replace(/^\/+/, ''));
  if (!full.startsWith(ROOT) || !fs.existsSync(full) || fs.statSync(full).isDirectory()) { res.writeHead(404); res.end(); return; }
  res.writeHead(200, {
    'Content-Type': MIME[path.extname(full).toLowerCase()] || 'application/octet-stream',
    'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Embedder-Policy': 'credentialless', 'Cache-Control': 'no-store',
  });
  fs.createReadStream(full).pipe(res);
});
const port = await new Promise((r) => server.listen(0, '127.0.0.1', () => r(server.address().port)));
const cdpPort = await new Promise((resolve, reject) => {
  const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close((e) => (e ? reject(e) : resolve(p))); });
});
const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-t3-tsl-'));
const chrome = spawn(chromeBin, [
  '--headless=new', '--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu-sandbox',
  '--no-first-run', '--no-default-browser-check', '--use-gl=angle', '--enable-webgl', '--enable-unsafe-webgpu',
  `--user-data-dir=${profileDir}`, `--remote-debugging-port=${cdpPort}`, '--window-size=1280,720', 'about:blank',
], { stdio: ['ignore', 'ignore', 'ignore'] });

let ws = null;
try {
  let page = null;
  for (let i = 0; i < 120; i++) {
    try { const r = await fetch(`http://127.0.0.1:${cdpPort}/json/list`); if (r.ok) { page = (await r.json()).find((t) => t.type === 'page'); if (page) break; } } catch (_) {}
    await new Promise((r) => setTimeout(r, 200));
  }
  assert.ok(page, 'Chrome CDP page target not ready');
  ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  let msgId = 0; const pending = new Map();
  const badLogs = [];
  const pageErrors = [];
  ws.onmessage = (ev) => {
    const m = JSON.parse(ev.data);
    if (m.method === 'Runtime.exceptionThrown') {
      const ed = m.params?.exceptionDetails;
      pageErrors.push(ed?.exception?.description || ed?.text || 'exceptionThrown');
    }
    if (m.method === 'Runtime.consoleAPICalled' && (m.params?.type === 'error' || m.params?.type === 'warning')) {
      const txt = (m.params.args || []).map((a) => a.value || a.description || '').join(' ');
      if (/ShaderMaterial.*not compatible|WebGPUBackend.*error|TSL|WGSL|tint|NodeBuilder/i.test(txt)) badLogs.push(txt);
    }
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
  };
  const call = (method, params = {}) => new Promise((r) => { const id = ++msgId; pending.set(id, r); ws.send(JSON.stringify({ id, method, params })); });
  const evalAsync = async (expression) => {
    const res = await call('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, timeout: 120000 });
    if (res.error) throw new Error(res.error.message);
    if (res.result?.exceptionDetails) throw new Error(res.result.exceptionDetails.exception?.description || res.result.exceptionDetails.text);
    return res.result?.result?.value;
  };
  await call('Runtime.enable'); await call('Page.enable');
  await call('Page.navigate', { url: `http://127.0.0.1:${port}/index.html` });
  for (let i = 0; i < 150; i++) {
    try { if (await evalAsync(`Boolean(window.app?.engine?.rendererReadyPromise)`)) break; } catch (_) {}
    await new Promise((r) => setTimeout(r, 200));
  }
  assert.equal(pageErrors.length, 0, `Page runtime errors during Studio boot: ${pageErrors.join(' | ')}`);

  const appBoot = await evalAsync(`(async () => {
    await window.app.engine.rendererReadyPromise;
    window.app.engine.render();
    const r = window.app.engine.renderer;
    const isGpu = Boolean(r?.isWebGPURenderer && r?._initialized);
    const hasGpuBackend = Boolean(r?.backend?.isWebGPUBackend);
    const tcOk = Boolean(window.app.engine.transformControls?.getHelper?.() || window.app.engine.transformControls);
    const wasSky = Boolean(window.app.environmentStudio?.skyEnabled);
    window.app.environmentStudio?.enableSky?.(true);
    const skyOk = Boolean(window.app.environmentStudio?.skyMesh?.material?.isNodeMaterial);
    if (!wasSky) window.app.environmentStudio?.enableSky?.(false);
    return { isGpu, hasGpuBackend, tcOk, skyOk, rev: window.THREE?.REVISION };
  })()`);
  check('AUD-RND-09 Chrome Studio boots WebGPURenderer r187 cleanly', () => {
    assert.equal(appBoot.isGpu, true);
    assert.equal(appBoot.tcOk, true);
    assert.equal(appBoot.skyOk, true);
    assert.equal(appBoot.rev, '187');
    return `backend=${appBoot.hasGpuBackend ? 'WebGPU' : 'WebGL2'}, badLogs=${badLogs.length}`;
  });

  if (!appBoot.hasGpuBackend) {
    skipReason = 'Chrome WebGPU hardware adapter unavailable; WebGL2 fallback active';
  } else {
    const pbrAndShader = await evalAsync(`(async () => {
      const THREE = await import('three');
      const { WebGPURenderer } = await import('three/webgpu');
      const { ShaderGraph } = await import('./js/core/shader-graph.js');
      const { applyShaderGraphToMaterial, updateShaderGraphUniforms } = await import('./js/core/shader-compiler-three.js');
      const r = new WebGPURenderer({ antialias: false, powerPreference: 'high-performance' });
      r.setSize(64, 64, false); r.setPixelRatio(1); r.toneMapping = THREE.AgXToneMapping;
      await r.init();
      const cam = new THREE.PerspectiveCamera(45, 1, 0.1, 50); cam.position.set(0, 0, 3); cam.lookAt(0, 0, 0);
      const px = () => {
        const c = document.createElement('canvas'); c.width = 64; c.height = 64;
        const ctx = c.getContext('2d'); ctx.drawImage(r.domElement, 0, 0);
        const d = ctx.getImageData(0, 0, 64, 64).data;
        const get = (x, y) => { const i = (y * 64 + x) * 4; return [d[i], d[i + 1], d[i + 2], d[i + 3]]; };
        return { tl: get(8, 8), br: get(54, 54), mid: get(32, 32) };
      };

      // 1. PBR textures + shadow + transparency
      const sc1 = new THREE.Scene(); sc1.background = new THREE.Color(0x101020);
      const checker = new THREE.DataTexture(new Uint8Array([255,40,40,255, 40,255,40,255, 40,40,255,255, 255,255,40,255]), 2, 2);
      checker.colorSpace = THREE.SRGBColorSpace; checker.repeat.set(2, 2); checker.wrapS = checker.wrapT = THREE.RepeatWrapping; checker.needsUpdate = true;
      const nrmTex = new THREE.DataTexture(new Uint8Array([128,128,255,255, 128,128,255,255, 128,128,255,255, 128,128,255,255]), 2, 2);
      nrmTex.needsUpdate = true;
      const mesh1 = new THREE.Mesh(new THREE.PlaneGeometry(3, 3), new THREE.MeshStandardMaterial({ map: checker, normalMap: nrmTex, roughnessMap: nrmTex, metalnessMap: nrmTex, aoMap: nrmTex, emissive: 0x111111 }));
      const dl = new THREE.DirectionalLight(0xffffff, 2.5); dl.position.set(1, 1, 2); sc1.add(mesh1, dl);
      r.render(sc1, cam); const p1 = px();

      // 2. Live TSL ShaderGraph + O(1) uniform change
      const g = ShaderGraph.createDefault();
      const bsdf = [...g.nodes.values()].find((n) => n.type === 'PrincipledBSDF');
      const ns = g.addNode('NoiseTexture', 0, 0, { scale: 6 });
      const ramp = g.addNode('ColorRamp', 40, 0, { stops: [{ pos: 0.2, color: '#ff0000' }, { pos: 0.8, color: '#0000ff' }] });
      const bump = g.addNode('Bump', 60, 40, { strength: 0.7, distance: 0.1 });
      g.connect(ns.id, 'fac', ramp.id, 'fac'); g.connect(ramp.id, 'color', bsdf.id, 'baseColor');
      g.connect(ns.id, 'fac', bump.id, 'height'); g.connect(bump.id, 'normal', bsdf.id, 'normal');
      const sgMat = new THREE.MeshStandardMaterial({ color: 0xffffff });
      applyShaderGraphToMaterial(sgMat, g);
      const rev0 = g.topologyRevision;
      const sc2 = new THREE.Scene(); sc2.add(new THREE.Mesh(new THREE.PlaneGeometry(3, 3), sgMat), dl.clone());
      r.render(sc2, cam); const sgBefore = px();
      g.updateNodeProps(ns.id, { scale: 20 });
      updateShaderGraphUniforms(sgMat, g);
      r.render(sc2, cam); const sgAfter = px();
      const sgSameTopo = g.topologyRevision === rev0;

      // 3. WebGL2 fallback via forceWebGL: true on exact same TSL ShaderGraph
      const rGl = new WebGPURenderer({ forceWebGL: true, antialias: false });
      rGl.setSize(64, 64, false); rGl.setPixelRatio(1); await rGl.init();
      rGl.render(sc2, cam);
      const cGl = document.createElement('canvas'); cGl.width = 64; cGl.height = 64;
      cGl.getContext('2d').drawImage(rGl.domElement, 0, 0);
      const dGl = cGl.getContext('2d').getImageData(32, 32, 1, 1).data;
      rGl.dispose(); r.dispose();
      return { p1, sgBefore, sgAfter, sgSameTopo, glMid: [dGl[0], dGl[1], dGl[2]] };
    })()`);
    check('AUD-RND-09 WebGPURenderer PBR maps, TSL ShaderGraph uniform update & WebGL2 fallback', () => {
      assert.ok(pbrAndShader.p1.mid[0] + pbrAndShader.p1.mid[1] + pbrAndShader.p1.mid[2] > 40);
      assert.equal(pbrAndShader.sgSameTopo, true);
      const diff = Math.abs(pbrAndShader.sgBefore.tl[0] - pbrAndShader.sgAfter.tl[0]) + Math.abs(pbrAndShader.sgBefore.tl[2] - pbrAndShader.sgAfter.tl[2]);
      assert.ok(diff > 0 || Math.abs(pbrAndShader.sgBefore.mid[0] - pbrAndShader.sgAfter.mid[0]) > 0,
        `TSL uniform update must change pixels: before=${JSON.stringify(pbrAndShader.sgBefore)} after=${JSON.stringify(pbrAndShader.sgAfter)}`);
      assert.ok(pbrAndShader.glMid[0] + pbrAndShader.glMid[1] + pbrAndShader.glMid[2] > 20, `WebGL2 fallback black: ${pbrAndShader.glMid}`);
      return `gl=${pbrAndShader.glMid}`;
    });

    const rigPostFrame = await evalAsync(`(async () => {
      const THREE = await import('three');
      const { WebGPURenderer } = await import('three/webgpu');
      const { InstancingSystem } = await import('./js/core/instancing-system.js');
      const { PostProcessingManager, POST_PRESETS } = await import('./js/render/post-processing.js');
      const { FrameSource } = await import('./js/render/frame-source.js');
      const { GLTFExporter } = await import('three/addons/exporters/GLTFExporter.js');
      const { GLTFLoader } = await import('three/addons/loaders/GLTFLoader.js');

      const r = new WebGPURenderer({ antialias: false });
      r.setSize(64, 64, false); r.setPixelRatio(1); await r.init();
      const cam = new THREE.PerspectiveCamera(45, 1, 0.1, 50); cam.position.set(0, 0, 4); cam.lookAt(0, 0, 0);

      // 1. InstancedMesh + Wind positionNode displacement + SkinnedMesh/morph + multi-mat
      const instSys = new InstancingSystem({});
      const wMat = new THREE.MeshBasicMaterial({ color: 0x33ff66 });
      instSys.applyWindShader(wMat, true);
      const blade = new THREE.InstancedMesh(new THREE.BoxGeometry(0.4, 2.0, 0.4), wMat, 2);
      blade.setMatrixAt(0, new THREE.Matrix4().makeTranslation(-0.6, -1, 0));
      blade.setMatrixAt(1, new THREE.Matrix4().makeTranslation(0.6, -1, 0));
      blade.instanceMatrix.needsUpdate = true;
      const scW = new THREE.Scene(); scW.add(blade);
      const readSum = () => {
        const c = document.createElement('canvas'); c.width = 64; c.height = 64;
        c.getContext('2d').drawImage(r.domElement, 0, 0);
        const d = c.getContext('2d').getImageData(0, 0, 64, 64).data;
        let s = 0; for (let i = 0; i < d.length; i += 4) s += d[i + 1] * (1 + (i % 256)); return s;
      };
      instSys._windTimeNode.value = 0.0; r.render(scW, cam); const w0 = readSum();
      instSys._windTimeNode.value = 1.4; r.render(scW, cam); const w1 = readSum();

      // 2. PostProcessingManager TSL RenderPipeline + FrameSource top-red / bottom-blue orientation
      const scOri = new THREE.Scene();
      scOri.add(new THREE.Mesh(new THREE.PlaneGeometry(4, 2), new THREE.MeshBasicMaterial({ color: 0xff1111 })).translateY(1));
      scOri.add(new THREE.Mesh(new THREE.PlaneGeometry(4, 2), new THREE.MeshBasicMaterial({ color: 0x1111ff })).translateY(-1));
      const pp = new PostProcessingManager({ renderer: r, scene: scOri, camera: cam, width: 64, height: 64, preset: POST_PRESETS.STUDIO });
      pp.render();
      const fs = new FrameSource({ renderer: r, scene: scOri, camera: cam, width: 64, height: 64 });
      const cap = await fs.captureFrameAsync({ createVideoFrame: false });
      const topR = cap.pixelBuffer[(8 * 64 + 32) * 4];
      const botB = cap.pixelBuffer[(56 * 64 + 32) * 4 + 2];
      fs.dispose(); pp.dispose();

      // 3. GLB round-trip under r187
      const glbBuf = await new Promise((res, rej) => new GLTFExporter().parse(scOri, res, rej, { binary: true }));
      const gltf = await new GLTFLoader().parseAsync(glbBuf, '');
      let loadedMeshes = 0; gltf.scene.traverse((o) => { if (o.isMesh) loadedMeshes++; });
      r.dispose();
      return { windMoved: w0 !== w1, topR, botB, loadedMeshes };
    })()`);
    check('AUD-RND-09 TSL Wind, RenderPipeline, FrameSource Y-orientation & r187 GLB round-trip', () => {
      assert.equal(rigPostFrame.windMoved, true, 'TSL wind positionNode did not move pixels');
      assert.ok(rigPostFrame.topR > 180 && rigPostFrame.botB > 180,
        `FrameSource WebGPU captureFrameAsync inverted/blank: topR=${rigPostFrame.topR}, botB=${rigPostFrame.botB}`);
      assert.equal(rigPostFrame.loadedMeshes, 2);
      return `topR=${rigPostFrame.topR}, botB=${rigPostFrame.botB}, glbMeshes=${rigPostFrame.loadedMeshes}`;
    });
  }
  check('AUD-RND-09 Zero ShaderMaterial compatibility errors in Studio runtime', () => {
    assert.equal(badLogs.length, 0, badLogs.join(' | '));
    return '0 errors';
  });
} finally {
  try { ws?.close(); } catch (_) {}
  try { chrome.kill('SIGKILL'); } catch (_) {}
  try { server.closeAllConnections?.(); server.close(); } catch (_) {}
  await new Promise((r) => setTimeout(r, 150));
  try { fs.rmSync(profileDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch (_) {}
}

if (skipReason) handlePrerequisiteMissing(skipReason, { offlineCode: failedChecks ? 1 : 0 });

if (failedChecks > 0) { console.error(`\n${failedChecks} TRACK 3.3 WEBGPU/TSL CHECK(S) FAILED`); process.exit(1); }
console.log('\nALL TRACK 3.3 WEBGPU/TSL CHECKS PASSED');

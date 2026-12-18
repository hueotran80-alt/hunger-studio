#!/usr/bin/env node
/**
 * Track 3.2 Physically Based Rendering Suite (AUD-RND-04 .. AUD-RND-08)
 * Verifies:
 *   - Offline contracts & rebuilt Rust WASM (BAKE_COMBINED MIS, rk_set_volume_ext, GPU instanced emissive ABI)
 *   - Real Chrome WebGPU probes: Instanced emissive LightBVH, White/Black furnace & matte grazing,
 *     SHaRC bgMode=2 IBL reflection, ReSTIR VM alpha blocker & volumetric postTVol transmittance.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startStaticTestServer, launchCdpBrowser, findChromeBinary, handlePrerequisiteMissing } from './helpers/chrome-cdp-harness.mjs';

await import('./three-resolve-hooks.mjs');
const THREE = await import('three');
const { packSceneForRust, packSceneToRustAbi } = await import('../js/render/scene-abi-adapter.js');
const { RenderKernel, loadKernelBytes } = await import('../js/render/rust-render-bridge.js');

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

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

const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

// --- Part 1: Offline WGSL/Rust Contract + Live Rebuilt WASM Checks ---
check('AUD-RND-04..08 static contracts in WGSL, JS and Rust kernel', () => {
  const wfWgsl = read('js/render/wf-shade-restir.wgsl');
  const sharcWgsl = read('js/render/sharc-cache.wgsl');
  const coreJs = read('js/render/webgpu-wgsl-core.js');
  const restirJs = read('js/render/webgpu-restir-di.js');
  const libRs = read('crates/render_kernel/src/lib.rs');
  assert.ok(wfWgsl.includes('instEmBase') && sharcWgsl.includes('instEmBase'), 'Missing instEmBase instanced emissive lookup');
  assert.ok(coreJs.includes('ggxSingleScatterAlbedo') && sharcWgsl.includes('ggxSingleScatterAlbedo'), 'Missing fitted ggxSingleScatterAlbedo');
  assert.ok(sharcWgsl.includes('SHARC_TAG_LOCKED') && /sharcHashAux:\s*array<atomic<u32>>/.test(sharcWgsl), 'Missing atomic SHaRC CAS sentinel lock');
  assert.ok(restirJs.includes('evalRestirTermOrigin'), 'Missing evalRestirTermOrigin unified offset helper');
  assert.ok(wfWgsl.includes('postTVol'), 'Missing postTVol ReSTIR volume transmittance attenuation');
  assert.ok(libRs.includes('rk_set_volume_ext') && libRs.includes('bake_initial_pdf'), 'Missing AUD-RND-04/08 Rust symbols');
});

await checkAsync('Live rebuilt render_kernel.wasm: rk_set_volume_ext, BAKE_COMBINED MIS & GPU instanced emissive ABI', async () => {
  const bytes = await loadKernelBytes();
  const kernel = await RenderKernel.create(bytes);
  assert.equal(typeof kernel.x.rk_set_volume_ext, 'function', 'vendor/wasm/render_kernel.wasm missing rk_set_volume_ext export');

  // 1. Directional light inside fog must scatter > 0 and heightFalloff modulates density
  const fogSc = new THREE.Scene();
  fogSc.background = new THREE.Color(0, 0, 0);
  const backMesh = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), new THREE.MeshStandardMaterial({ color: 0x000000 }));
  backMesh.position.set(0, 0, -25);
  fogSc.add(backMesh);
  const dl = new THREE.DirectionalLight(0xffffff, 8);
  dl.position.set(0, 5, 0);
  fogSc.add(dl);
  fogSc.userData.volume = { density: 0.25, anisotropy: 0, color: 0xffffff, maxDist: 20, heightFalloff: 0, baseHeight: 0 };
  const cam = new THREE.PerspectiveCamera(45, 1, 0.1, 100);
  cam.position.set(0, 0, 5); cam.lookAt(0, 0, 0); cam.updateMatrixWorld(true);
  const packedFog = packSceneForRust({ scene: fogSc, camera: cam, width: 16, height: 16 });
  kernel.loadScene(packedFog);
  const rFlat = kernel.renderRows({ width: 16, height: 16, y0: 0, y1: 16, spp: 4, seed: 7, maxBounces: 2 });
  let maxFlat = 0;
  for (let i = 0; i < rFlat.accum.length; i += 4) maxFlat = Math.max(maxFlat, rFlat.accum[i]);
  assert.ok(maxFlat > 0.01 && Number.isFinite(maxFlat), `Directional fog scatter too weak or NaN: ${maxFlat}`);

  // 2. BAKE_COMBINED with uniform HDRI over diffuse plane base=0.5 (no double-counting)
  const bakeSc = new THREE.Scene();
  const plane = new THREE.Mesh(
    new THREE.PlaneGeometry(4, 4),
    new THREE.MeshStandardMaterial({ color: new THREE.Color(0.5, 0.5, 0.5), roughness: 0.9, metalness: 0 }),
  );
  plane.rotation.x = -Math.PI / 2;
  bakeSc.add(plane);
  const envTex = new THREE.DataTexture(new Float32Array(8 * 4 * 4).fill(1.0), 8, 4, THREE.RGBAFormat, THREE.FloatType);
  envTex.needsUpdate = true;
  bakeSc.environment = envTex;
  bakeSc.background = envTex;
  const pBake = packSceneForRust({ scene: bakeSc, camera: cam, width: 16, height: 16 });
  kernel.loadScene(pBake);
  const pos = new Float32Array([-2, 0, -2, 2, 0, -2, 2, 0, 2, -2, 0, -2, 2, 0, 2, -2, 0, 2]);
  const nrm = new Float32Array([0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0]);
  const uv = new Float32Array([0, 0, 1, 0, 1, 1, 0, 0, 1, 1, 0, 1]);
  const baked = kernel.bakeRows({ pos, nrm, uv, ntri: 2, width: 8, height: 8, y0: 0, y1: 8, mode: 5, samples: 16 });
  const c4 = (4 * 8 + 4) * 4;
  const srgb = baked.rgba[c4] / 255;
  const lin = srgb <= 0.04045 ? srgb / 12.92 : Math.pow((srgb + 0.055) / 1.055, 2.4);
  assert.ok(lin > 0.35 && lin < 0.65, `WASM BAKE_COMBINED double-counted or dropped energy: lin=${lin.toFixed(3)}`);

  // 3. GPU TLAS InstancedMesh emissive LightBVH & inst_tex word31 (instEmBase) (>1024 tris keeps TLAS)
  const instSc = new THREE.Scene();
  const emGeo = new THREE.PlaneGeometry(2, 2, 16, 16);
  const emMat = new THREE.MeshStandardMaterial({ color: 0x000000, emissive: 0xffffff, emissiveIntensity: 8 });
  const inst = new THREE.InstancedMesh(emGeo, emMat, 3);
  inst.setMatrixAt(0, new THREE.Matrix4().makeTranslation(-2, 2, 0));
  inst.setMatrixAt(1, new THREE.Matrix4().makeTranslation(0, 2, 0));
  inst.setMatrixAt(2, new THREE.Matrix4().makeTranslation(2, 2, 0));
  inst.instanceMatrix.needsUpdate = true;
  instSc.add(inst);
  const pAbi = packSceneToRustAbi(kernel, { scene: instSc, camera: cam, width: 16, height: 16 });
  assert.ok(pAbi.abiViews?.hasTlas && pAbi.abiViews?.lightBvh?.emCount >= 1536,
    `Expected instanced emissive LightBVH >= 1536 tris, got hasTlas=${pAbi.abiViews?.hasTlas}, emCount=${pAbi.abiViews?.lightBvh?.emCount}`);
  const instTex = pAbi.abiViews.instTexF32;
  assert.ok(instTex && instTex.length >= 144 && instTex[31] === 1 && instTex[48 + 31] === 513 && instTex[96 + 31] === 1025,
    `Expected instEmBase [1, 513, 1025], got [${instTex?.[31]}, ${instTex?.[79]}, ${instTex?.[127]}]`);
  kernel.free?.();
  return `fog=${maxFlat.toFixed(2)}, bakeLin=${lin.toFixed(3)}, instEmBase=[${instTex[31]},${instTex[79]},${instTex[127]}]`;
});

if (process.argv.includes('--offline')) {
  process.exit(failedChecks ? 1 : 0);
}

// --- Part 2: Real Headless Chrome + WebGPU PBR Probes (AUD-RND-04 .. 07) ---
const chromeBin = findChromeBinary();

if (!chromeBin) {
  handlePrerequisiteMissing('Chrome/Chromium not found for real WebGPU Track 3.2 PBR probes', { offlineCode: failedChecks ? 1 : 0 });
}

const srv = await startStaticTestServer({ rootDir: ROOT });
const browser = await launchCdpBrowser({ chromeBin, prefix: 'wbs-t3-pbr-' });
let skipReason = null;
try {
  await browser.navigate(`${srv.baseUrl}/index.html`, 1200);
  const evalAsync = (expr) => browser.evalAsync(expr, 180000);

  const initRes = await evalAsync(`(async () => {
    const { WebGPUPathTracer } = await import('./js/render/webgpu-pathtracer.js');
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
    const { ShaderGraph, setShaderGraphForMaterial } = await import('./js/core/shader-graph.js');
    const t0 = performance.now();
    const pt = new WebGPUPathTracer({ preferOffscreen: true });
    await pt.init();
    const initMs = +(performance.now() - t0).toFixed(1);
    const srgbToLin = (u) => { const s = u / 255; return s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4); };
    const sampleCenter = () => {
      const c2 = document.createElement('canvas');
      c2.width = pt.canvas.width; c2.height = pt.canvas.height;
      const ctx = c2.getContext('2d');
      ctx.drawImage(pt.canvas, 0, 0);
      const d = ctx.getImageData(0, 0, c2.width, c2.height).data;
      const w = c2.width, h = c2.height;
      let rSum = 0, gSum = 0, bSum = 0, n = 0;
      for (let dy = -3; dy <= 3; dy++) for (let dx = -3; dx <= 3; dx++) {
        const i = ((Math.floor(h / 2) + dy) * w + (Math.floor(w / 2) + dx)) * 4;
        rSum += srgbToLin(d[i]); gSum += srgbToLin(d[i + 1]); bSum += srgbToLin(d[i + 2]); n++;
      }
      return { rLin: rSum / n, gLin: gSum / n, bLin: bSum / n, cornerAlpha: d[3] };
    };
    const uniformEnv = new THREE.DataTexture(new Float32Array(8 * 4 * 4).fill(1.0), 8, 4, THREE.RGBAFormat, THREE.FloatType);
    uniformEnv.needsUpdate = true;
    window.__t3pbr = { THREE, packSceneToRustAbi, ShaderGraph, setShaderGraphForMaterial, pt, sampleCenter, uniformEnv };
    return { skip: false, label: adapter.label, initMs };
  })()`);

  if (initRes.skip) {
    skipReason = `Hardware WebGPU adapter unavailable (${initRes.reason})`;
  } else {
    console.log(`[Track 3.2 WebGPU Init] ${initRes.label} in ${initRes.initMs}ms`);
    const r04 = await evalAsync(`(async () => {
      const { THREE, packSceneToRustAbi, pt, sampleCenter } = window.__t3pbr;
      const makeEmRoom = (instanced) => {
        const sc = new THREE.Scene();
        sc.background = new THREE.Color(0, 0, 0);
        const floor = new THREE.Mesh(new THREE.PlaneGeometry(6, 6), new THREE.MeshStandardMaterial({ color: 0xdddddd, roughness: 0.8 }));
        floor.rotation.x = -Math.PI / 2;
        sc.add(floor);
        const emMat = new THREE.MeshStandardMaterial({ color: 0x000000, emissive: 0xffffff, emissiveIntensity: 6 });
        const emGeo = new THREE.PlaneGeometry(2.5, 2.5, 24, 24);
        if (instanced) {
          const im = new THREE.InstancedMesh(emGeo, emMat, 1);
          const m = new THREE.Matrix4().compose(new THREE.Vector3(0, 2.2, 0), new THREE.Quaternion().setFromEuler(new THREE.Euler(Math.PI / 2, 0, 0)), new THREE.Vector3(1, 1, 1));
          im.setMatrixAt(0, m); im.instanceMatrix.needsUpdate = true;
          sc.add(im);
        } else {
          const lm = new THREE.Mesh(emGeo, emMat);
          lm.position.set(0, 2.2, 0); lm.rotation.x = Math.PI / 2;
          sc.add(lm);
        }
        const cam = new THREE.PerspectiveCamera(45, 1, 0.1, 50);
        cam.position.set(0, 1.5, 2.5); cam.lookAt(0, 0, 0); cam.updateMatrixWorld(true);
        return { sc, cam };
      };
      const rRef = makeEmRoom(false);
      await pt.renderFrame(packSceneToRustAbi(pt.kernel, { scene: rRef.sc, camera: rRef.cam, width: 64, height: 64 }), {
        width: 64, height: 64, samples: 8, maxBounces: 2, denoise: false, temporal: false, restirDi: 'off', tonemap: 'linear', exposure: 0.5, seed: 3,
      });
      const emRefLin = sampleCenter().rLin;
      const rInst = makeEmRoom(true);
      const pInst = packSceneToRustAbi(pt.kernel, { scene: rInst.sc, camera: rInst.cam, width: 64, height: 64 });
      await pt.renderFrame(pInst, {
        width: 64, height: 64, samples: 8, maxBounces: 2, denoise: false, temporal: false, restirDi: 'off', tonemap: 'linear', exposure: 0.5, seed: 3,
      });
      return { emRefLin, emInstLin: sampleCenter().rLin, hasTlas: Boolean(pInst.abiViews?.hasTlas) };
    })()`);
    check('AUD-RND-04 WebGPU: InstancedMesh TLAS emissive illuminates floor matching non-instanced reference', () => {
      assert.equal(r04.hasTlas, true, 'InstancedMesh 1152-tri emitter was flattened instead of using TLAS');
      assert.ok(r04.emInstLin > 0.05 && Math.abs(r04.emInstLin - r04.emRefLin) <= Math.max(0.08, r04.emRefLin * 0.25),
        `Instanced emissive mismatch: ref=${r04.emRefLin.toFixed(3)}, inst=${r04.emInstLin.toFixed(3)}`);
      return `hasTlas=${r04.hasTlas}, ref=${r04.emRefLin.toFixed(3)}, inst=${r04.emInstLin.toFixed(3)}`;
    });

    const r05 = await evalAsync(`(async () => {
      const { THREE, packSceneToRustAbi, pt, sampleCenter, uniformEnv } = window.__t3pbr;
      const wfResults = [];
      const camF = new THREE.PerspectiveCamera(35, 1, 0.1, 50);
      camF.position.set(0, 0, 3); camF.lookAt(0, 0, 0); camF.updateMatrixWorld(true);
      for (const r of [0.25, 0.65, 1.0]) {
        const scF = new THREE.Scene();
        scF.environment = uniformEnv; scF.background = uniformEnv;
        scF.add(new THREE.Mesh(new THREE.SphereGeometry(0.95, 24, 16), new THREE.MeshStandardMaterial({ color: 0xffffff, metalness: 1.0, roughness: r })));
        await pt.renderFrame(packSceneToRustAbi(pt.kernel, { scene: scF, camera: camF, width: 64, height: 64 }), {
          width: 64, height: 64, samples: 8, maxBounces: 4, denoise: false, temporal: false, restirDi: 'off', tonemap: 'linear', exposure: 0.5, seed: 9,
        });
        wfResults.push({ r, estReflect: sampleCenter().rLin * 2.0 });
      }
      const scMatte = new THREE.Scene();
      scMatte.environment = uniformEnv; scMatte.background = uniformEnv;
      const tiltPlane = new THREE.Mesh(new THREE.PlaneGeometry(6, 6), new THREE.MeshPhysicalMaterial({ color: new THREE.Color(1, 0, 0), metalness: 0, roughness: 0.25, ior: 1.0, specularIntensity: 0.0 }));
      tiltPlane.rotation.x = -Math.PI * 0.42;
      scMatte.add(tiltPlane);
      await pt.renderFrame(packSceneToRustAbi(pt.kernel, { scene: scMatte, camera: camF, width: 64, height: 64 }), {
        width: 64, height: 64, samples: 8, maxBounces: 2, denoise: false, temporal: false, restirDi: 'off', tonemap: 'linear', exposure: 0.5, seed: 10,
      });
      const matteGrazing = sampleCenter();
      const scBlk = new THREE.Scene();
      scBlk.background = new THREE.Color(0, 0, 0);
      scBlk.add(new THREE.Mesh(new THREE.SphereGeometry(0.95, 24, 16), new THREE.MeshStandardMaterial({ color: 0xffffff, metalness: 1, roughness: 0.5 })));
      await pt.renderFrame(packSceneToRustAbi(pt.kernel, { scene: scBlk, camera: camF, width: 64, height: 64 }), {
        width: 64, height: 64, samples: 4, maxBounces: 3, denoise: false, temporal: false, restirDi: 'off', tonemap: 'linear', exposure: 1.0, seed: 11,
      });
      return { wfResults, matteGrazingB: matteGrazing.bLin, matteGrazingR: matteGrazing.rLin, blkCenter: sampleCenter().rLin };
    })()`);
    check('AUD-RND-05 WebGPU: White-furnace GGX sweep <= 1.06, matte grazing zero Fresnel, black furnace == 0', () => {
      for (const w of r05.wfResults) {
        assert.ok(w.estReflect >= 0.78 && w.estReflect <= 1.06, `White furnace failed at r=${w.r}: estReflect=${w.estReflect.toFixed(3)}`);
      }
      assert.ok(r05.matteGrazingB < 0.015 && r05.matteGrazingR > 0.15,
        `Matte grazing ior=1 specInt=0 leaked white rim: r=${r05.matteGrazingR.toFixed(3)}, b=${r05.matteGrazingB.toFixed(3)}`);
      assert.ok(r05.blkCenter < 0.002, `Black furnace nonzero: ${r05.blkCenter}`);
      return `wf=[${r05.wfResults.map((w) => w.estReflect.toFixed(2)).join(',')}], matteB=${r05.matteGrazingB.toFixed(4)}`;
    });

    const r06 = await evalAsync(`(async () => {
      const { THREE, packSceneToRustAbi, pt, sampleCenter, uniformEnv } = window.__t3pbr;
      const camF = new THREE.PerspectiveCamera(35, 1, 0.1, 50);
      camF.position.set(0, 0, 3); camF.lookAt(0, 0, 0); camF.updateMatrixWorld(true);
      const scSharc = new THREE.Scene();
      scSharc.environment = uniformEnv;
      scSharc.add(new THREE.Mesh(new THREE.SphereGeometry(0.7, 24, 16), new THREE.MeshStandardMaterial({ color: 0xffffff, metalness: 1, roughness: 0.08 })));
      await pt.renderFrame(packSceneToRustAbi(pt.kernel, { scene: scSharc, camera: camF, width: 64, height: 64, transparent: true }), {
        width: 64, height: 64, samples: 6, maxBounces: 3, denoise: false, temporal: false, restirDi: 'off', sharcGi: 'on', tonemap: 'linear', exposure: 0.5, seed: 12,
      });
      return sampleCenter();
    })()`);
    check('AUD-RND-06 WebGPU: SHaRC with transparent bgMode=2 preserves IBL reflection & alpha=0 sky', () => {
      assert.ok(r06.rLin > 0.25 && r06.cornerAlpha === 0,
        `SHaRC bgMode=2 failed: centerR=${r06.rLin.toFixed(3)}, cornerAlpha=${r06.cornerAlpha}`);
      return `centerR=${r06.rLin.toFixed(3)}, cornerAlpha=${r06.cornerAlpha}`;
    });

    const r07 = await evalAsync(`(async () => {
      const { THREE, packSceneToRustAbi, ShaderGraph, setShaderGraphForMaterial, pt, sampleCenter } = window.__t3pbr;
      const makeRestirBox = (withBlocker, fogDensity) => {
        const sc = new THREE.Scene();
        sc.background = new THREE.Color(0, 0, 0);
        const floor = new THREE.Mesh(new THREE.PlaneGeometry(8, 8), new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.9 }));
        floor.rotation.x = -Math.PI / 2;
        sc.add(floor);
        if (withBlocker) {
          const g = ShaderGraph.createDefault();
          const ramp = g.addNode('ColorRamp', 0, 0, {
            stops: [{ pos: 0, color: '#ffffff', alpha: 1 }, { pos: 1, color: '#ffffff', alpha: 1 }],
          });
          const bsdf = [...g.nodes.values()].find((n) => n.type === 'PrincipledBSDF');
          if (bsdf?.params) bsdf.params.baseColor = '#000000';
          g.connect(ramp.id, 'alpha', bsdf.id, 'alpha');
          const bMat = new THREE.MeshStandardMaterial({ color: 0x000000, transparent: true, side: THREE.DoubleSide });
          setShaderGraphForMaterial(bMat, g);
          const blocker = new THREE.Mesh(new THREE.PlaneGeometry(3, 3), bMat);
          blocker.position.set(0, 1.5, 0);
          blocker.rotation.x = -Math.PI / 2;
          sc.add(blocker);
        }
        const pl = new THREE.PointLight(0xffffff, 35, 0); pl.position.set(0, 3.5, 0);
        sc.add(pl);
        if (fogDensity > 0) sc.fog = new THREE.FogExp2(0x101010, fogDensity);
        const camR = new THREE.PerspectiveCamera(45, 1, 0.1, 50);
        camR.position.set(0, 2.5, 4.5); camR.lookAt(0, 0, 0); camR.updateMatrixWorld(true);
        return { sc, camR };
      };
      const rClear = makeRestirBox(false, 0);
      const rClearOut = await pt.renderFrame(packSceneToRustAbi(pt.kernel, { scene: rClear.sc, camera: rClear.camR, width: 64, height: 64 }), {
        width: 64, height: 64, samples: 4, maxBounces: 1, denoise: false, temporal: false, restirDi: 'on', tonemap: 'linear', exposure: 0.5, seed: 14,
      });
      const restirClearLin = sampleCenter().rLin;
      const rBlk = makeRestirBox(true, 0);
      const rBlkOut = await pt.renderFrame(packSceneToRustAbi(pt.kernel, { scene: rBlk.sc, camera: rBlk.camR, width: 64, height: 64 }), {
        width: 64, height: 64, samples: 4, maxBounces: 1, denoise: false, temporal: false, restirDi: 'on', tonemap: 'linear', exposure: 0.5, seed: 14,
      });
      const restirBlkLin = sampleCenter().rLin;
      const rFog = makeRestirBox(false, 0.35);
      const rFogOut = await pt.renderFrame(packSceneToRustAbi(pt.kernel, { scene: rFog.sc, camera: rFog.camR, width: 64, height: 64 }), {
        width: 64, height: 64, samples: 4, maxBounces: 1, denoise: false, temporal: false, restirDi: 'on', tonemap: 'linear', exposure: 0.5, seed: 14,
      });
      const restirFogLin = sampleCenter().rLin;
      const uncaptured = pt._lastUncapturedError || '';
      pt.dispose();
      return {
        restirClearLin,
        restirBlkLin,
        restirFogLin,
        restirActiveAll: Boolean(rClearOut.restirDi && rBlkOut.restirDi && rFogOut.restirDi),
        uncaptured,
      };
    })()`);
    check('AUD-RND-07 WebGPU: ReSTIR VM Alpha=1 blocker stops light (no 50% leak) & fog attenuates via postTVol', () => {
      assert.strictEqual(r07.restirActiveAll, true, 'Expected ReSTIR DI active in runtime telemetry when restirDi="on"');
      assert.ok(r07.restirClearLin > 0.15 && r07.restirBlkLin < 0.01,
        `ReSTIR VM alpha blocker leaked light: clear=${r07.restirClearLin.toFixed(3)}, blocked=${r07.restirBlkLin.toFixed(3)}`);
      assert.ok(r07.restirFogLin < r07.restirClearLin * 0.7,
        `ReSTIR fog failed to attenuate direct light: clear=${r07.restirClearLin.toFixed(3)}, fog=${r07.restirFogLin.toFixed(3)}`);
      return `restirActive=${r07.restirActiveAll}, clear=${r07.restirClearLin.toFixed(3)}, blocked=${r07.restirBlkLin.toFixed(4)}, fog=${r07.restirFogLin.toFixed(3)}`;
    });
    check('AUD-RND-04..07 WebGPU: Zero uncaptured validation errors', () => {
      assert.equal(r07.uncaptured, '', `Uncaptured WebGPU error: ${r07.uncaptured}`);
      return initRes.label;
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
  console.error(`\n${failedChecks} TRACK 3.2 PBR CHECK(S) FAILED`);
  process.exit(1);
}
console.log('\nALL TRACK 3.2 PBR CHECKS PASSED');

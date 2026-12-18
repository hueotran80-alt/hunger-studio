/**
 * Offline Deterministic Acceptance & Unit Suite for v1.0 Stage 5 Decoupled SVGF 2.0 + ReLAX
 * Covers SPEC §1, §4, §5, §6 invariants:
 *   1. Static WGSL audit across all 5 compute stages of `js/render/svgf-decoupled.wgsl`
 *      (0/8 storage buffers, <= 16 texture_2d, <= 4 texture_storage_2d, zero f16/subgroups,
 *       zero rough < 0.08 cutoff, isDisoccluded, X_virtual/effTspec, YCoCg, T_vol*surf+L_vol,
 *       no max(tVol, 0.05) leak, no double * surfAlpha, Clean strictly on prevCleanSurf)
 *   2. Filament Clearcoat Fresnel + Turquin/Kulla-Conty demodulation math & WGSL parity
 *   3. Wavefront buffer invariants (`WF_POOL_VEC4_PER_SLOT === 12`, `WF_SHADOW_VEC4_PER_RAY === 4`,
 *      `RESTIR_DI_BUF_BYTES_PER_PIXEL === 128`) & `computeRestirSuperTilePlan(..., reserveBytes)` 128 MiB cap
 *   4. `SvgfDecoupledDenoiser` mock GPUDevice BGL / dispatch sequence / `rgba32float` unfilterable-float / `dispose()`
 *
 * Run:
 *   node --test tests/test_svgf_decoupled.mjs
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

// Register Three.js import-map resolver before dynamically importing js/render/* modules.
await import('./three-resolve-hooks.mjs');

const wgslPath = new URL('../js/render/svgf-decoupled.wgsl', import.meta.url);
const wgslRaw = fs.readFileSync(wgslPath, 'utf8');

function splitWgslSections(raw) {
  const sections = {};
  const lines = String(raw || '').split('\n');
  let cur = null;
  let buf = [];
  const flush = () => {
    if (!cur) return;
    sections[cur] = buf.join('\n');
    buf = [];
  };
  for (const line of lines) {
    const m = /^\s*\/\/\s*===\s*SECTION:\s*([A-Z0-9_]+)\s*===\s*$/.exec(line);
    if (m) {
      flush();
      cur = m[1];
    } else if (cur) {
      buf.push(line);
    }
  }
  flush();
  return sections;
}

// CPU reference matching SPEC §5.1 & WGSL_PRINCIPLED_BSDF_LIB
function schlickScalar(f0, u) {
  const x = Math.max(0, Math.min(1, 1 - u));
  const x2 = x * x;
  return f0 + (1 - f0) * x2 * x2 * x;
}

function schlickVec(f0, u) {
  const x = Math.max(0, Math.min(1, 1 - u));
  const x2 = x * x;
  const f = x2 * x2 * x;
  return [
    f0[0] + (1 - f0[0]) * f,
    f0[1] + (1 - f0[1]) * f,
    f0[2] + (1 - f0[2]) * f,
  ];
}

// Karis / Lazarov GGX env BRDF approximation matching WGSL envBrdfApprox2
function envBrdfApprox2(roughness, nv) {
  const rC = Math.max(0.04, Math.min(1.0, roughness));
  const nvC = Math.max(0.0, Math.min(1.0, nv));
  const c0 = [-1.0, -0.0275, -0.572, 0.022];
  const c1 = [1.0, 0.0425, 1.04, -0.04];
  const r = [
    rC * c0[0] + c1[0],
    rC * c0[1] + c1[1],
    rC * c0[2] + c1[2],
    rC * c0[3] + c1[3],
  ];
  const a004 = Math.min(r[0] * r[0], Math.pow(2.0, -9.28 * nvC)) * r[0] + r[1];
  return [
    Math.max(0, Math.min(1, -1.04 * a004 + r[2])),
    Math.max(0, Math.min(1, 1.04 * a004 + r[3])),
  ];
}

function computeDecoupledAlbedosCpu({
  base = [0.8, 0.2, 0.15],
  metal = 0.0,
  rough = 0.35,
  aniso = 0.0,
  ior = 1.5,
  specInt = 1.0,
  specColor = [1, 1, 1],
  clearcoat = 0.0,
  ccRough = 0.05,
  trans = 0.0,
  ao = 1.0,
  nv = 0.85,
  nvCc = 0.85,
} = {}) {
  const r = Math.max(0.04, Math.min(1.0, rough));
  const alpha = r * r;
  const anisoC = Math.max(-0.95, Math.min(0.95, aniso));
  const aspect = Math.sqrt(Math.max(0.0, 1.0 - 0.9 * Math.abs(anisoC)));
  const ax = anisoC >= 0.0 ? Math.max(alpha / aspect, 1e-3) : Math.max(alpha * aspect, 1e-3);
  const ay = anisoC >= 0.0 ? Math.max(alpha * aspect, 1e-3) : Math.max(alpha / aspect, 1e-3);
  const alphaEff = Math.max(0.0, Math.min(1.0, Math.sqrt(ax * ay)));
  const f0d = (ior - 1.0) / (ior + 1.0);
  const sInt = Math.max(0.0, Math.min(2.0, specInt));
  const f0Spec = specColor.map((c) => Math.max(0, Math.min(1, c * f0d * f0d * sInt)));
  const f0 = f0Spec.map((s, i) => s * (1 - metal) + base[i] * metal);

  const nvC = Math.max(nv, 1e-4);
  const nvCcC = Math.max(nvCc, 1e-4);
  const ess = Math.max(
    0.28,
    Math.min(1.0, 1.0 / (1.0 + alphaEff * (1.35 + 0.85 * Math.pow(Math.max(0, 1 - nvC), 1.5))))
  );
  const msComp = f0.map((v) => 1.0 + v * (1.0 / ess - 1.0));
  const rEff = Math.max(0.04, Math.min(1.0, Math.sqrt(Math.max(alphaEff, 1e-4))));
  const dfg = envBrdfApprox2(rEff, nvC);
  const eSs = f0.map((v) => v * dfg[0] + dfg[1]);
  const eSpecBase = eSs.map((v, i) => Math.max(0, Math.min(1, v * msComp[i])));

  const fc = Math.max(0, Math.min(0.99, clearcoat * schlickScalar(0.04, nvCcC)));
  const coatTrans = 1.0 - fc;
  const dfgCc = envBrdfApprox2(Math.max(0.04, Math.min(1.0, ccRough)), nvCcC);
  const eCoat = Math.max(0, Math.min(1.0, clearcoat * (0.04 * dfgCc[0] + dfgCc[1])));

  const specAlb = eSpecBase.map((v) => Math.max(0, Math.min(1, coatTrans * v + eCoat)));
  const fNv = schlickVec(f0, nvC);
  const kd = fNv.map((v) => 1.0 - v);
  const tClamp = Math.max(0, Math.min(1, trans));
  const aoClamp = Math.max(0, Math.min(1, ao));
  const diffAlb = base.map((b, i) => {
    const raw = b * (1 - metal) * (1 - tClamp) * aoClamp * kd[i] * coatTrans;
    const cap = Math.max(0.0, 1.0 - specAlb[i]);
    return Math.max(0.0, Math.min(cap, raw));
  });
  return { diffAlb, specAlb, ess, msComp, coatTrans, eCoat };
}

test('1. svgf-decoupled.wgsl strict WebGPU 1.0 Core & mathematical invariants', () => {
  const sections = splitWgslSections(wgslRaw);
  const requiredStages = [
    ['SVGF_TEMPORAL', 'temporalMain'],
    ['SVGF_PREBLUR', 'preBlurMain'],
    ['SVGF_ATROUS', 'atrousMain'],
    ['SVGF_VOL_FILTER', 'volFilterMain'],
    ['SVGF_RECOMBINE', 'recombineMain'],
  ];
  assert.ok(sections.SVGF_COMMON, 'Missing SVGF_COMMON section');
  assert.strictEqual((sections.SVGF_COMMON.match(/var<storage,/g) || []).length, 0, 'SVGF_COMMON must have 0 storage buffers');

  const stripComments = (s) => String(s || '').replace(/\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '');
  const wgslCode = stripComments(wgslRaw);

  // Zero optional extensions anywhere in executable WGSL code
  assert.strictEqual(/\benable\s+f16\b|\bf16\b|\benable\s+subgroups\b|\bsubgroup[A-Z]/.test(wgslCode), false,
    'svgf-decoupled.wgsl must not use f16 or subgroups extensions');

  // Zero rough < 0.08 hard cutoff anywhere in executable WGSL code
  assert.strictEqual(/\brough\s*<\s*0\.08\b|\b0\.08\s*>\s*rough\b|\bqRough\s*<\s*0\.08\b|\bg1\.w\s*<\s*0\.08\b/.test(wgslCode), false,
    'svgf-decoupled.wgsl must not have any rough < 0.08 hard cutoff');

  for (const [secName, entryFn] of requiredStages) {
    const body = sections[secName];
    assert.ok(body, `Missing WGSL section ${secName}`);
    assert.ok(body.includes(`fn ${entryFn}(`), `Section ${secName} missing entry point ${entryFn}`);

    const storageCount = (body.match(/var<storage,/g) || []).length;
    assert.strictEqual(storageCount, 0, `${secName} must use strictly 0/8 storage buffers (found ${storageCount})`);

    const sampledTexCount = (body.match(/texture_2d<f32>/g) || []).length;
    assert.ok(sampledTexCount >= 1 && sampledTexCount <= 16,
      `${secName} sampled texture_2d count must be in [1, 16] (found ${sampledTexCount})`);

    const storageTexMatches = body.match(/texture_storage_2d<([a-z0-9]+)\s*,\s*write>/g) || [];
    assert.ok(storageTexMatches.length >= 1 && storageTexMatches.length <= 4,
      `${secName} write texture_storage_2d count must be in [1, 4] (found ${storageTexMatches.length})`);
    for (const m of storageTexMatches) {
      assert.ok(/rgba16float|rgba32float/.test(m), `${secName} invalid storage texture format: ${m}`);
    }
  }

  // SVGF_TEMPORAL: explicit isDisoccluded, X_virtual / effTspec, YCoCg, Clean strictly on prevCleanSurf
  const temporal = sections.SVGF_TEMPORAL;
  assert.ok(/fn\s+isDisoccluded\s*\(/.test(temporal), 'SVGF_TEMPORAL must define explicit fn isDisoccluded(...)');
  assert.ok(temporal.includes('effTspec') && temporal.includes('xVirtual') && sections.SVGF_COMMON.includes('projectRelToNdc'),
    'SVGF_TEMPORAL / SVGF_COMMON must implement X_virtual reprojection with effTspec & projectRelToNdc');
  assert.ok(sections.SVGF_COMMON.includes('rgbToYCoCg') && sections.SVGF_COMMON.includes('yCoCgToRgb') && temporal.includes('rgbToYCoCg'),
    'SVGF_TEMPORAL must perform YCoCg variance clipping');
  assert.strictEqual(/prevCleanCand\s*=\s*select\s*\([^;]*prevCleanVirt/.test(temporal), false,
    'Clean channel must NEVER reproject via prevCleanVirt (smears primary emissives)');
  assert.ok(temporal.includes('prevCleanSurf'), 'Clean channel must reproject strictly via prevCleanSurf');
  assert.ok(temporal.includes('smoothstep('), 'SVGF_TEMPORAL must use continuous smoothstep roughness gating');

  // SVGF_PREBLUR & SVGF_ATROUS continuous roughness gating
  assert.ok(sections.SVGF_PREBLUR.includes('smoothstep(') && sections.SVGF_PREBLUR.includes('< 4.0'),
    'SVGF_PREBLUR must gate 3x3 Pre-Blur on hist < 4 with smoothstep roughness');
  assert.ok(sections.SVGF_ATROUS.includes('smoothstep(') && sections.SVGF_ATROUS.includes('wideGate'),
    'SVGF_ATROUS must use continuous smoothstep wideGate');

  // SVGF_RECOMBINE: T_vol * ... + L_vol without 0.05 floor leak or double * surfAlpha, and matId == -3.0 sky guard
  const recombine = sections.SVGF_RECOMBINE;
  assert.strictEqual(recombine.includes('max(tVol, 0.05)'), false,
    'SVGF_RECOMBINE must NOT clamp tVol >= 0.05 (5% fog floor leak)');
  assert.strictEqual(/tEff\s*\*\s*surf\s*\*\s*surfAlpha/.test(recombine), false,
    'SVGF_RECOMBINE must NOT double-multiply coverage-premultiplied surf by surfAlpha');
  assert.ok(/tEff\s*\*\s*surf\s*\+\s*lVol/.test(recombine),
    'SVGF_RECOMBINE must recombine via tEff * surf + lVol');
  assert.ok(/g2\.w\s*>=\s*-0\.5/.test(recombine) && /g2\.w\s*>=\s*-0\.5/.test(temporal),
    'SVGF_TEMPORAL & SVGF_RECOMBINE must guard hasSurf with g2.w >= -0.5 for matId == -3.0 fog sky');
});

test('2. Filament Clearcoat + Turquin/Kulla-Conty demodulation math & WGSL parity', async () => {
  const { WGSL_PRINCIPLED_BSDF_LIB } = await import('../js/render/webgpu-wgsl-core.js');
  const { loadWfShadeRestirRawSync } = await import('../js/render/wf-shade-restir.js');

  assert.ok(WGSL_PRINCIPLED_BSDF_LIB.includes('ess') && WGSL_PRINCIPLED_BSDF_LIB.includes('msComp'),
    'WGSL_PRINCIPLED_BSDF_LIB must implement Turquin/Kulla-Conty ess + msComp');
  assert.ok(WGSL_PRINCIPLED_BSDF_LIB.includes('schlickScalar(0.04, nvCc)'),
    'WGSL_PRINCIPLED_BSDF_LIB must implement Filament clearcoat Fresnel attenuation');
  assert.ok(/max\s*\(\s*vec3<f32>\(0\.0\)\s*,\s*vec3<f32>\(1\.0\)\s*-\s*specAlb\s*\)/.test(WGSL_PRINCIPLED_BSDF_LIB),
    'computeDecoupledBsdfAlbedos in WGSL_PRINCIPLED_BSDF_LIB must clamp diffAlb <= max(0.0, 1.0 - specAlb)');

  const wfRaw = loadWfShadeRestirRawSync();
  assert.ok(
    wfRaw.includes('SVGF_LOBE') &&
    wfRaw.includes('diffAlb') &&
    wfRaw.includes('specAlb') &&
    wfRaw.includes('SVGF_NEED_TSPEC') &&
    wfRaw.includes('svSetEffTspec'),
    'wf-shade-restir.wgsl must output decoupled SVGF_LOBE, diffAlb, specAlb, SVGF_NEED_TSPEC, and svSetEffTspec'
  );

  // Clearcoat dielectric energy conservation across angles (strict <= 1.0 + 1e-5)
  for (const nv of [0.95, 0.5, 0.08]) {
    const uncoated = computeDecoupledAlbedosCpu({ base: [0.6, 0.1, 0.1], metal: 0, rough: 0.3, clearcoat: 0.0, nv, nvCc: nv });
    const coated = computeDecoupledAlbedosCpu({ base: [0.6, 0.1, 0.1], metal: 0, rough: 0.3, clearcoat: 1.0, ccRough: 0.05, nv, nvCc: nv });
    assert.ok(coated.diffAlb[0] < uncoated.diffAlb[0], `Clearcoat must attenuate diffuse albedo at nv=${nv}`);
    assert.ok(coated.specAlb[0] >= coated.eCoat - 1e-6, `specAlb must include E_coat at nv=${nv}`);
    for (let c = 0; c < 3; c++) {
      assert.ok(Number.isFinite(coated.diffAlb[c]) && Number.isFinite(coated.specAlb[c]));
      assert.ok(coated.diffAlb[c] + coated.specAlb[c] <= 1.0 + 1e-5,
        `Albedo sum energy violation at nv=${nv}: ${coated.diffAlb[c] + coated.specAlb[c]}`);
    }
  }

  // Probe 2a regression: full parameter grid including extreme nv=0.5/rough=0.04/ior=1.01/clearcoat/aniso/base=[1,1,1]
  for (const nv of [1e-4, 0.01, 0.1, 0.5, 1.0]) {
    for (const metal of [0, 1]) {
      for (const rough of [0.04, 0.06, 0.08, 0.15, 0.35, 0.65, 1.0]) {
        for (const clearcoat of [0, 1]) {
          for (const ior of [1.01, 1.5, 2.5]) {
            for (const aniso of [-0.95, 0.0, 0.95]) {
              for (const base of [[1, 1, 1], [0.8, 0.2, 0.15], [0.95, 0.72, 0.30], [0, 0, 0]]) {
                const res = computeDecoupledAlbedosCpu({
                  base, metal, rough, aniso, clearcoat, ior, nv, nvCc: nv,
                });
                for (let c = 0; c < 3; c++) {
                  assert.ok(Number.isFinite(res.diffAlb[c]) && Number.isFinite(res.specAlb[c]),
                    `Non-finite albedo at nv=${nv}, metal=${metal}, rough=${rough}, cc=${clearcoat}, ior=${ior}, aniso=${aniso}`);
                  assert.ok(res.diffAlb[c] >= 0 && res.diffAlb[c] <= 1.0);
                  assert.ok(res.specAlb[c] >= 0 && res.specAlb[c] <= 1.0);
                  assert.ok(res.diffAlb[c] + res.specAlb[c] <= 1.0 + 1e-5,
                    `Energy conservation violated (${res.diffAlb[c]} + ${res.specAlb[c]} = ${res.diffAlb[c] + res.specAlb[c]}) at nv=${nv}, rough=${rough}, cc=${clearcoat}, ior=${ior}, aniso=${aniso}`);
                }
              }
            }
          }
        }
      }
    }
  }

  // Pure metal: diffAlb = 0, Turquin multi-scatter compensation boosts rough metal
  const smoothGold = computeDecoupledAlbedosCpu({ base: [0.95, 0.72, 0.30], metal: 1.0, rough: 0.05, nv: 0.7 });
  const roughGold = computeDecoupledAlbedosCpu({ base: [0.95, 0.72, 0.30], metal: 1.0, rough: 0.85, nv: 0.7 });
  assert.deepStrictEqual(smoothGold.diffAlb, [0, 0, 0], 'Pure metal must have zero diffAlb');
  assert.deepStrictEqual(roughGold.diffAlb, [0, 0, 0], 'Rough pure metal must have zero diffAlb');
  assert.ok(roughGold.msComp[0] > 1.35 && roughGold.specAlb[0] > 0.55,
    `Kulla-Conty msComp must prevent rough metal darkening: msComp=${roughGold.msComp[0]}, specAlb=${roughGold.specAlb[0]}`);

  // Continuous roughness sweep [0.04..0.30] produces strictly finite smooth specAlb
  let prevSpec = Infinity;
  for (const r of [0.04, 0.05, 0.06, 0.07, 0.09, 0.15, 0.30]) {
    const m = computeDecoupledAlbedosCpu({ base: [0.85, 0.85, 0.85], metal: 1.0, rough: r, nv: 0.8 });
    assert.ok(Number.isFinite(m.specAlb[0]) && m.specAlb[0] > 0 && m.specAlb[0] <= 1.0);
    assert.ok(Math.abs(m.specAlb[0] - prevSpec) < 0.25 || prevSpec === Infinity, `Discontinuous jump at rough=${r}`);
    prevSpec = m.specAlb[0];
  }
});

test('3. Wavefront buffer strides & computeRestirSuperTilePlan(..., reserveBytes) Core 128 MiB cap', async () => {
  const { WF_POOL_VEC4_PER_SLOT, WF_SHADOW_VEC4_PER_RAY } = await import('../js/render/webgpu-wavefront.js');
  const { computeRestirSuperTilePlan, RESTIR_DI_BUF_BYTES_PER_PIXEL } = await import('../js/render/webgpu-restir-di.js');

  assert.strictEqual(WF_POOL_VEC4_PER_SLOT, 12, 'WF_POOL_VEC4_PER_SLOT must remain 12');
  assert.strictEqual(WF_SHADOW_VEC4_PER_RAY, 4, 'WF_SHADOW_VEC4_PER_RAY must be upgraded to 4 (specFrac + isPrimary)');
  assert.strictEqual(RESTIR_DI_BUF_BYTES_PER_PIXEL, 128, 'RESTIR_DI_BUF_BYTES_PER_PIXEL must remain 128');

  const core128M = 128 * 1024 * 1024;
  const reserveBytes = 5 * 131072 * 16; // 10 MiB SVGF decoupled AOV staging tail

  // Legacy 4-arg call compatibility
  const planLegacy = computeRestirSuperTilePlan(1920 * 1080, 1920, 1080, core128M);
  assert.strictEqual(planLegacy.tiled, true);

  // 5-arg call with SVGF reserveBytes at 1080p and 4K
  for (const [w, h] of [[1280, 720], [1920, 1080], [3840, 2160]]) {
    const plan = computeRestirSuperTilePlan(w * h, w, h, core128M, reserveBytes);
    assert.ok(plan.bands.length >= 1);
    assert.ok(plan.maxSuperCount * RESTIR_DI_BUF_BYTES_PER_PIXEL + reserveBytes <= core128M,
      `${w}x${h} restirDiBuf + SVGF tail (${plan.maxSuperCount * 128 + reserveBytes} B) exceeded Core 128 MiB (${core128M} B)`);
    let rows = 0;
    let px = 0;
    for (const band of plan.bands) {
      assert.ok(band.superCount * RESTIR_DI_BUF_BYTES_PER_PIXEL + reserveBytes <= core128M);
      rows += band.y1 - band.y0;
      px += band.superCount;
    }
    assert.strictEqual(rows, h);
    assert.strictEqual(px, w * h);
  }
});

test('4. SvgfDecoupledDenoiser mock GPUDevice dispatch sequence, 0/8 SB, rgba32float unfilterable-float & dispose()', async () => {
  const {
    SvgfDecoupledDenoiser,
    createTexToBufPipeline,
    TEX_TO_BUF_WGSL,
    SVGF_DECOUPLED_WGSL_SHADERS,
  } = await import('../js/render/svgf-decoupled.js');
  assert.strictEqual(typeof SvgfDecoupledDenoiser, 'function', 'js/render/svgf-decoupled.js must export SvgfDecoupledDenoiser');
  assert.strictEqual(typeof createTexToBufPipeline, 'function', 'js/render/svgf-decoupled.js must export createTexToBufPipeline');
  assert.strictEqual((TEX_TO_BUF_WGSL.match(/var<storage,/g) || []).length, 1, 'TEX_TO_BUF_WGSL must use 1/8 storage buffer');
  assert.ok(SVGF_DECOUPLED_WGSL_SHADERS.SVGF_TEMPORAL.includes('temporalMain'));

  const prevUsage = {
    GPUShaderStage: globalThis.GPUShaderStage,
    GPUBufferUsage: globalThis.GPUBufferUsage,
    GPUTextureUsage: globalThis.GPUTextureUsage,
  };
  globalThis.GPUShaderStage = prevUsage.GPUShaderStage || { COMPUTE: 0x04 };
  globalThis.GPUBufferUsage = prevUsage.GPUBufferUsage || { UNIFORM: 0x40, COPY_DST: 0x08, STORAGE: 0x80 };
  globalThis.GPUTextureUsage = prevUsage.GPUTextureUsage || {
    COPY_SRC: 0x01,
    COPY_DST: 0x02,
    TEXTURE_BINDING: 0x04,
    STORAGE_BINDING: 0x08,
  };

  const bgls = [];
  const createdTextures = [];
  const createdBuffers = [];
  const compiledEntries = [];
  const dispatchedPasses = [];
  const copiedTextures = [];

  const mockDevice = {
    limits: {
      maxStorageBuffersPerShaderStage: 8,
      maxSampledTexturesPerShaderStage: 16,
      maxStorageTexturesPerShaderStage: 4,
      minUniformBufferOffsetAlignment: 256,
    },
    createShaderModule({ label, code }) {
      return {
        label,
        code,
        getCompilationInfo: async () => ({ messages: [] }),
      };
    },
    createBindGroupLayout(desc) {
      bgls.push(desc);
      return { label: desc.label, entries: desc.entries };
    },
    createPipelineLayout(desc) {
      return { bindGroupLayouts: desc.bindGroupLayouts };
    },
    createComputePipeline(desc) {
      const ep = desc.compute?.entryPoint;
      compiledEntries.push(ep);
      return {
        label: desc.label,
        entryPoint: ep,
        getBindGroupLayout: (idx) => desc.layout?.bindGroupLayouts?.[idx] || { entries: [] },
      };
    },
    async createComputePipelineAsync(desc) {
      return this.createComputePipeline(desc);
    },
    createTexture(desc) {
      const t = {
        ...desc,
        destroyed: false,
        createView: (vDesc) => ({ texture: t, ...vDesc }),
        destroy() { this.destroyed = true; },
      };
      createdTextures.push(t);
      return t;
    },
    createBuffer(desc) {
      const b = {
        ...desc,
        destroyed: false,
        destroy() { this.destroyed = true; },
      };
      createdBuffers.push(b);
      return b;
    },
    createBindGroup(desc) {
      return { label: desc.label, layout: desc.layout, entries: desc.entries };
    },
    queue: {
      writeBuffer() {},
      submit() {},
      onSubmittedWorkDone: () => Promise.resolve(),
    },
  };

  const makeMockEncoder = () => ({
    beginComputePass(desc) {
      const passLog = { label: desc?.label || '', pipeline: null, dispatches: [] };
      return {
        setPipeline(p) { passLog.pipeline = p?.entryPoint || p?.label || 'unknown'; },
        setBindGroup() {},
        dispatchWorkgroups(x, y, z) { passLog.dispatches.push([x, y, z]); },
        end() { dispatchedPasses.push(passLog); },
      };
    },
    copyTextureToTexture(src, dst, size) {
      copiedTextures.push({ src, dst, size });
    },
    finish() { return {}; },
  });

  try {
    const denoiser = new SvgfDecoupledDenoiser(mockDevice);
    const compileAndCheck = async (label, code) => mockDevice.createShaderModule({ label, code });
    await denoiser.init(compileAndCheck);
    const ttb = await createTexToBufPipeline(mockDevice, compileAndCheck);
    assert.ok(ttb.bgl && ttb.pipeline);

    // Verify all 6 pipelines compiled
    for (const ep of ['temporalMain', 'preBlurMain', 'atrousMain', 'volFilterMain', 'recombineMain', 'texToBufMain']) {
      assert.ok(compiledEntries.includes(ep), `Missing compiled pipeline for entryPoint=${ep}`);
    }

    // Verify 0/8 storage buffers in ALL 5 SVGF stage BGLs + uniformBGL, and 1/8 in texToBufBGL
    const svgfStageBgls = [
      ['temporalBGL', denoiser.layouts.temporalBGL],
      ['preBlurBGL', denoiser.layouts.preBlurBGL],
      ['atrousBGL', denoiser.layouts.atrousBGL],
      ['volFilterBGL', denoiser.layouts.volFilterBGL],
      ['recombineBGL', denoiser.layouts.recombineBGL],
      ['uniformBGL', denoiser.layouts.uniformBGL],
    ];
    let sawUnfilterableFloat = false;
    for (const [bglName, bgl] of svgfStageBgls) {
      const entries = bgl.entries || [];
      const sbCount = entries.filter((e) => e.buffer && e.buffer.type !== 'uniform').length;
      const texCount = entries.filter((e) => e.texture).length;
      const stTexCount = entries.filter((e) => e.storageTexture).length;
      assert.strictEqual(sbCount, 0, `${bglName} must have 0/8 storage buffers (found ${sbCount})`);
      assert.ok(texCount <= 16, `${bglName} exceeded 16 sampled textures: ${texCount}`);
      assert.ok(stTexCount <= 4, `${bglName} exceeded 4 storage textures: ${stTexCount}`);
      if (entries.some((e) => e.texture?.sampleType === 'unfilterable-float')) {
        sawUnfilterableFloat = true;
      }
    }
    assert.strictEqual(sawUnfilterableFloat, true,
      'SVGF stage BGLs must declare sampleType: "unfilterable-float" for rgba32float curGbuf2Tex/prevGbuf2Tex');

    const ttbSbCount = (ttb.bgl.entries || [])
      .filter((e) => e.buffer && e.buffer.type !== 'uniform').length;
    assert.strictEqual(ttbSbCount, 1, 'texToBufBGL must use 1/8 storage buffer');

    // Run dispatch() with hasVolume=true, 4 Atrous passes
    const enc = makeMockEncoder();
    const dummyCam = new Float32Array([0, 0, 5, 0, 0, -1, 1, 0, 0, 0, 0.5625, 0, 0, 1, 0, 0]);
    denoiser.getDummyAovTextures();

    const outTex = denoiser.dispatch(enc, {
      width: 320,
      height: 180,
      aovPing: 0,
      gbufPing: 0,
      curCam: dummyCam,
      prevCam: dummyCam,
      hasPrev: false,
      temporal: true,
      hasVolume: true,
      denoisePasses: 4,
    });
    assert.ok(outTex, 'dispatch() must return outFinalTex');

    // Verify rgba32float textures were allocated internally (curGbuf2Tex + prevGbuf2Tex)
    const rgba32Count = createdTextures.filter((t) => t.format === 'rgba32float').length;
    assert.ok(rgba32Count >= 3, `Expected rgba32float curGbuf2Tex[2] + prevGbuf2Tex, got ${rgba32Count}`);

    // Verify exact pass sequence
    const seq = dispatchedPasses.map((p) => p.pipeline);
    assert.deepStrictEqual(seq, [
      'temporalMain',
      'preBlurMain',
      'atrousMain',
      'atrousMain',
      'atrousMain',
      'atrousMain',
      'volFilterMain',
      'recombineMain',
    ], `Unexpected decoupled SVGF dispatch sequence: ${JSON.stringify(seq)}`);
    assert.strictEqual(copiedTextures.length, 2, 'Expected 2 copyTextureToTexture calls (prevGbuf1Tex & prevGbuf2Tex)');

    // Verify clean dispose()
    denoiser.dispose();
    assert.ok(createdBuffers.length >= 1 && createdBuffers.every((b) => b.destroyed),
      'dispose() must destroy all internal uniform buffers');
    assert.ok(createdTextures.length > 0 && createdTextures.every((t) => t.destroyed),
      'dispose() must destroy all allocated SVGF & dummy AOV textures');
  } finally {
    if (prevUsage.GPUShaderStage === undefined) delete globalThis.GPUShaderStage; else globalThis.GPUShaderStage = prevUsage.GPUShaderStage;
    if (prevUsage.GPUBufferUsage === undefined) delete globalThis.GPUBufferUsage; else globalThis.GPUBufferUsage = prevUsage.GPUBufferUsage;
    if (prevUsage.GPUTextureUsage === undefined) delete globalThis.GPUTextureUsage; else globalThis.GPUTextureUsage = prevUsage.GPUTextureUsage;
  }
});

test('5. X_virtual projectRelToNdc Orthographic & Perspective infinite-virtual-hit regression (Probe 2b)', () => {
  const sections = splitWgslSections(wgslRaw);
  const temporal = sections.SVGF_TEMPORAL;
  assert.ok(/let\s+isOrthoPrev\s*=\s*D\.prevOrigin\.w\s*>\s*0\.5\s*;/.test(temporal),
    'SVGF_TEMPORAL must compute `let isOrthoPrev = D.prevOrigin.w > 0.5;` without `&& !isInfVirt`');
  assert.strictEqual(/isOrthoPrev\s*=\s*[^;]*!isInfVirt/.test(temporal), false,
    'SVGF_TEMPORAL must NOT gate isOrthoPrev off when isInfVirt is true');
  assert.ok(/let\s+virtRel\s*=\s*select\(\s*xVirtual\s*-\s*D\.prevOrigin\.xyz\s*,\s*rdPrim\s*,\s*isInfVirt\s*&&\s*\(\s*D\.prevOrigin\.w\s*<=\s*0\.5\s*\)\s*\)\s*;/.test(temporal),
    'SVGF_TEMPORAL must use rdPrim only for Perspective infinite virtual hits');

  const dot3 = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const sub3 = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
  const add3 = (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
  const scale3 = (a, s) => [a[0] * s, a[1] * s, a[2] * s];
  const norm3 = (a) => {
    const l = Math.hypot(a[0], a[1], a[2]);
    return l > 0 ? [a[0] / l, a[1] / l, a[2] / l] : [0, 0, 0];
  };
  const projectRelToNdc = (rel, fwd, right, up, isOrtho, rLen2In, uLen2In) => {
    const rLen2 = Math.max(rLen2In, 1e-8);
    const uLen2 = Math.max(uLen2In, 1e-8);
    if (isOrtho) {
      return [dot3(rel, right) / rLen2, dot3(rel, up) / uLen2, 1.0];
    }
    const f0 = sub3(
      sub3(fwd, scale3(right, dot3(fwd, right) / rLen2)),
      scale3(up, dot3(fwd, up) / uLen2)
    );
    const f0Len2 = Math.max(dot3(f0, f0), 1e-8);
    const z = dot3(rel, f0) / f0Len2;
    if (z > 1e-4) {
      const dRel = sub3(scale3(rel, 1.0 / z), fwd);
      return [dot3(dRel, right) / rLen2, dot3(dRel, up) / uLen2, 1.0];
    }
    return [-10.0, -10.0, 0.0];
  };
  const computeVirtNdc = ({ prevWorldPt, rdPrim, effTspec, prevOrigin, prevFwd, prevRight, prevUp }) => {
    const isInfVirt = effTspec >= 499.0;
    const xVirtual = add3(prevWorldPt, scale3(rdPrim, Math.min(effTspec, 500.0)));
    const isOrthoPrev = prevOrigin[3] > 0.5;
    const virtRel = (isInfVirt && prevOrigin[3] <= 0.5) ? rdPrim : sub3(xVirtual, prevOrigin.slice(0, 3));
    return {
      isInfVirt,
      isOrthoPrev,
      virtRel,
      virtNdc: projectRelToNdc(
        virtRel, prevFwd, prevRight, prevUp, isOrthoPrev,
        dot3(prevRight, prevRight), dot3(prevUp, prevUp)
      ),
    };
  };

  // 1. Orthographic infinite virtual hit (effTspec = 500.0): must NOT collapse toward screen center
  const orthoFwd = [0, 0, -1];
  const orthoRight = [2.0, 0, 0];
  const orthoUp = [0, 1.125, 0];
  const orthoRes = computeVirtNdc({
    prevWorldPt: [1.0, 0.5, 0.0],
    rdPrim: [0, 0, -1],
    effTspec: 500.0,
    prevOrigin: [0, 0, 5, 1],
    prevFwd: orthoFwd,
    prevRight: orthoRight,
    prevUp: orthoUp,
  });
  assert.strictEqual(orthoRes.isInfVirt, true);
  assert.strictEqual(orthoRes.isOrthoPrev, true);
  assert.deepStrictEqual(orthoRes.virtRel, [1.0, 0.5, -505.0]);
  assert.ok(
    Math.abs(orthoRes.virtNdc[0] - 0.5) < 1e-6 &&
    Math.abs(orthoRes.virtNdc[1] - (0.5 / 1.125)) < 1e-6 &&
    orthoRes.virtNdc[2] === 1.0,
    `Ortho sky-inf must preserve exact ortho NDC [0.5, 0.4444, 1], got ${orthoRes.virtNdc}`
  );

  // Translating Orthographic camera shifts NDC cleanly without perspective collapse
  const orthoShiftRes = computeVirtNdc({
    prevWorldPt: [1.0, 0.5, 0.0],
    rdPrim: [0, 0, -1],
    effTspec: 500.0,
    prevOrigin: [0.4, -0.25, 5, 1],
    prevFwd: orthoFwd,
    prevRight: orthoRight,
    prevUp: orthoUp,
  });
  assert.ok(
    Math.abs(orthoShiftRes.virtNdc[0] - (0.6 / 2.0)) < 1e-6 &&
    Math.abs(orthoShiftRes.virtNdc[1] - (0.75 / 1.125)) < 1e-6 &&
    orthoShiftRes.virtNdc[2] === 1.0
  );

  // 2. Perspective infinite virtual hit (effTspec = 500.0): must use rdPrim (pure rotational parallax)
  const perspFwd = [0, 0, -1];
  const perspRight = [0.8, 0, 0];
  const perspUp = [0, 0.45, 0];
  const rdPersp = norm3([0.2, 0.1, -1.0]);
  const pResA = computeVirtNdc({
    prevWorldPt: [1.0, 0.5, 0.0],
    rdPrim: rdPersp,
    effTspec: 500.0,
    prevOrigin: [0, 0, 5, 0],
    prevFwd: perspFwd,
    prevRight: perspRight,
    prevUp: perspUp,
  });
  const pResB = computeVirtNdc({
    prevWorldPt: [1.0, 0.5, 0.0],
    rdPrim: rdPersp,
    effTspec: 500.0,
    prevOrigin: [12, -3, 9, 0],
    prevFwd: perspFwd,
    prevRight: perspRight,
    prevUp: perspUp,
  });
  assert.strictEqual(pResA.isOrthoPrev, false);
  assert.deepStrictEqual(pResA.virtRel, rdPersp);
  assert.ok(
    Math.abs(pResA.virtNdc[0] - (0.2 / 0.8)) < 1e-6 &&
    Math.abs(pResA.virtNdc[1] - (0.1 / 0.45)) < 1e-6 &&
    pResA.virtNdc[2] === 1.0
  );
  assert.deepStrictEqual(pResA.virtNdc, pResB.virtNdc, 'Perspective sky-inf must be translation-invariant via rdPrim');

  // 3. Behind-camera perspective guard (z <= 0)
  const behindNdc = projectRelToNdc([0, 0, 2], perspFwd, perspRight, perspUp, false, 0.64, 0.2025);
  assert.strictEqual(behindNdc[2], 0.0);
});

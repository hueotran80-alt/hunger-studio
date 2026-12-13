/**
 * Web Blender Studio - Stage 5: Pure Texture-Based Decoupled SVGF 2.0 + ReLAX Denoiser
 *
 * Strict WebGPU 1.0 Core compliance:
 *   - 0 / 8 storage buffers across all 5 SVGF stages (temporal, preBlur, atrous, volFilter, recombine)
 *   - <= 13 texture_2d<f32> (all unfilterable-float via textureLoad) and <= 4 write storage textures
 *   - curGbuf2Tex / prevGbuf2Tex use rgba32float (sampleType: 'unfilterable-float') for exact world pos + matId
 *   - TEX_TO_BUF_WGSL uses 1 / 8 storage buffers to transfer outFinalTex -> denoiseA for Upscaler / Blit
 *
 * File: js/render/svgf-decoupled.js
 */

import { assembleWgslSections } from './wf-shade-restir.js';

export const SVGF_DECOUPLED_UNIFORM_BYTES = 192; // 12 x vec4<f32|u32>
export const SVGF_DECOUPLED_MAX_ATROUS_PASSES = 5;
export const SVGF_DECOUPLED_UNIFORM_SLOTS = 9; // 0:temporal, 1:preBlur, 2..6:atrous0..4, 7:volFilter, 8:recombine

export const TEX_TO_BUF_WGSL = /* wgsl */ `
struct TexToBufParams {
  width: u32,
  height: u32,
  pad0: u32,
  pad1: u32,
};

@group(0) @binding(0) var<uniform> P: TexToBufParams;
@group(0) @binding(1) var srcTex: texture_2d<f32>;
@group(0) @binding(2) var<storage, read_write> dstBuf: array<vec4<f32>>;

@compute @workgroup_size(8, 8)
fn texToBufMain(@builtin(global_invocation_id) gid: vec3<u32>) {
  if (gid.x >= P.width || gid.y >= P.height) { return; }
  let v = textureLoad(srcTex, vec2<i32>(i32(gid.x), i32(gid.y)), 0);
  dstBuf[gid.y * P.width + gid.x] = v;
}
`;

let _rawCache = null;
let _rawPromise = null;

/** Synchronously loads raw `svgf-decoupled.wgsl` text in Node ESM (or returns cached text). */
export function loadSvgfDecoupledRawSync() {
  if (_rawCache !== null) return _rawCache;
  if (typeof process !== 'undefined' && process.versions?.node && typeof process.getBuiltinModule === 'function') {
    const fs = process.getBuiltinModule('node:fs');
    const url = new URL('./svgf-decoupled.wgsl', import.meta.url);
    if (url.protocol === 'file:') {
      _rawCache = fs.readFileSync(url, 'utf8');
      return _rawCache;
    }
  }
  return '';
}

/** Loads raw `svgf-decoupled.wgsl` text asynchronously across Node, Browser, and Vite `dist/`. */
export async function loadSvgfDecoupledRaw() {
  if (_rawCache !== null) return _rawCache;
  if (_rawPromise) return _rawPromise;
  _rawPromise = (async () => {
    const url = new URL('./svgf-decoupled.wgsl', import.meta.url);
    if (typeof process !== 'undefined' && process.versions?.node && url.protocol === 'file:') {
      const fs = await import('node:fs');
      _rawCache = fs.readFileSync(url, 'utf8');
      return _rawCache;
    }
    const res = await fetch(url.href);
    if (!res.ok) throw new Error(`Failed to fetch svgf-decoupled.wgsl: HTTP ${res.status}`);
    _rawCache = await res.text();
    return _rawCache;
  })();
  return _rawPromise;
}

function _assembleSvgfSections(raw) {
  if (!raw) return {};
  const rawCommonMatch = /\/\/\s*===\s*SECTION:\s*SVGF_COMMON\s*===\s*([\s\S]*?)(?=\/\/\s*===\s*SECTION:|$)/.exec(raw);
  const WGSL_SVGF_COMMON = rawCommonMatch ? rawCommonMatch[1].trim() : '';
  const all = assembleWgslSections(raw, { WGSL_SVGF_COMMON });
  return {
    SVGF_TEMPORAL: all.SVGF_TEMPORAL || '',
    SVGF_PREBLUR: all.SVGF_PREBLUR || '',
    SVGF_ATROUS: all.SVGF_ATROUS || '',
    SVGF_VOL_FILTER: all.SVGF_VOL_FILTER || '',
    SVGF_RECOMBINE: all.SVGF_RECOMBINE || '',
  };
}

/** Synchronously assembles all 5 `svgf-decoupled.wgsl` stages (accepts optional source override). */
export function assembleSvgfDecoupledShadersSync(wgslSource = null) {
  const raw = wgslSource != null ? String(wgslSource) : loadSvgfDecoupledRawSync();
  return _assembleSvgfSections(raw);
}

export const SVGF_DECOUPLED_WGSL_SHADERS = assembleSvgfDecoupledShadersSync();

/** Asynchronously loads and assembles all 5 `svgf-decoupled.wgsl` stages. */
export async function loadSvgfDecoupledShaders() {
  const raw = await loadSvgfDecoupledRaw();
  return _assembleSvgfSections(raw);
}

/**
 * Packs the 192-byte `SvgfDecoupledUniforms` struct for one dispatch pass.
 */
export function packSvgfDecoupledUniforms({
  width,
  height,
  hasPrev = false,
  temporal = true,
  hasVolume = false,
  step = 1,
  passIdx = 0,
  nPasses = 4,
  curCam,
  prevCam,
  alphaMinDiff = 0.08,
  maxHist = 16.0,
  phiDiff = 2.8,
  phiSpec = 2.2,
  varDecay = 1.0,
  clearcoatClampSig = 1.5,
  specClampSig = 1.5,
} = {}) {
  const buf = new ArrayBuffer(SVGF_DECOUPLED_UNIFORM_BYTES);
  const f32 = new Float32Array(buf);
  const u32 = new Uint32Array(buf);

  const c = curCam || new Float32Array(16);
  const p = prevCam || c;
  const cRLen2 = c[6] * c[6] + c[7] * c[7] + c[8] * c[8];
  const cULen2 = c[9] * c[9] + c[10] * c[10] + c[11] * c[11];
  const cFLen2 = c[3] * c[3] + c[4] * c[4] + c[5] * c[5];
  const pRLen2 = p[6] * p[6] + p[7] * p[7] + p[8] * p[8];
  const pULen2 = p[9] * p[9] + p[10] * p[10] + p[11] * p[11];
  const pFLen2 = p[3] * p[3] + p[4] * p[4] + p[5] * p[5];

  f32.set([c[0], c[1], c[2], c[14] > 0.5 ? 1 : 0], 0);
  f32.set([c[3], c[4], c[5], cRLen2], 4);
  f32.set([c[6], c[7], c[8], cULen2], 8);
  f32.set([c[9], c[10], c[11], cFLen2], 12);

  f32.set([p[0], p[1], p[2], p[14] > 0.5 ? 1 : 0], 16);
  f32.set([p[3], p[4], p[5], pRLen2], 20);
  f32.set([p[6], p[7], p[8], pULen2], 24);
  f32.set([p[9], p[10], p[11], pFLen2], 28);

  u32.set([width >>> 0, height >>> 0, hasPrev ? 1 : 0, temporal ? 1 : 0], 32);
  u32.set([hasVolume ? 1 : 0, Math.max(1, step | 0) >>> 0, passIdx >>> 0, nPasses >>> 0], 36);
  f32.set([alphaMinDiff, maxHist, phiDiff, phiSpec], 40);
  f32.set([varDecay, clearcoatClampSig, specClampSig, 0.0], 44);
  return buf;
}

function defaultCompileAndCheck(device) {
  return async (label, code) => {
    const mod = device.createShaderModule({ label, code });
    if (typeof mod.getCompilationInfo === 'function') {
      const info = await mod.getCompilationInfo();
      const errs = (info?.messages || []).filter((m) => m.type === 'error');
      if (errs.length) {
        const msg = errs.map((e) => `${label}:${e.lineNum}:${e.linePos} ${e.message}`).join('\n');
        throw new Error(`WGSL compile error:\n${msg}`);
      }
    }
    return mod;
  };
}

function makeTexStageBgl(device, label, sampledCount, storageCount) {
  const entries = [];
  let binding = 0;
  for (let i = 0; i < sampledCount; i++) {
    entries.push({
      binding: binding++,
      visibility: GPUShaderStage.COMPUTE,
      texture: { sampleType: 'unfilterable-float', viewDimension: '2d' },
    });
  }
  for (let i = 0; i < storageCount; i++) {
    entries.push({
      binding: binding++,
      visibility: GPUShaderStage.COMPUTE,
      storageTexture: { access: 'write-only', format: 'rgba16float', viewDimension: '2d' },
    });
  }
  return device.createBindGroupLayout({ label, entries });
}

/**
 * Compiles all 5 Decoupled SVGF compute stages (strictly 0/8 storage buffers each)
 * with explicit WebGPU 1.0 Core bind group layouts (`sampleType: 'unfilterable-float'`).
 */
export async function createSvgfDecoupledPipelines(device, compileAndCheck = null) {
  const compiler = compileAndCheck || defaultCompileAndCheck(device);
  const shaders = await loadSvgfDecoupledShaders();

  const uniformBGL = device.createBindGroupLayout({
    label: 'svgf_decoupled_uniform_bgl',
    entries: [{
      binding: 0,
      visibility: GPUShaderStage.COMPUTE,
      buffer: {
        type: 'uniform',
        hasDynamicOffset: true,
        minBindingSize: SVGF_DECOUPLED_UNIFORM_BYTES,
      },
    }],
  });

  // Strict 0/8 storage buffers on all 5 SVGF stages; all texture_2d use unfilterable-float for rgba16float + rgba32float
  const temporalBGL = makeTexStageBgl(device, 'svgf_temporal_bgl', 14, 4);
  const preBlurBGL = makeTexStageBgl(device, 'svgf_preblur_bgl', 7, 4);
  const atrousBGL = makeTexStageBgl(device, 'svgf_atrous_bgl', 6, 3);
  const volFilterBGL = makeTexStageBgl(device, 'svgf_vol_filter_bgl', 4, 1);
  const recombineBGL = makeTexStageBgl(device, 'svgf_recombine_bgl', 9, 1);

  const makePipe = async (label, code, entryPoint, texBGL) => {
    const mod = await compiler(label, code);
    const layout = device.createPipelineLayout({ bindGroupLayouts: [texBGL, uniformBGL] });
    return device.createComputePipelineAsync({ label, layout, compute: { module: mod, entryPoint } });
  };

  const [temporal, preBlur, atrous, volFilter, recombine] = await Promise.all([
    makePipe('svgf_decoupled_temporal', shaders.SVGF_TEMPORAL, 'temporalMain', temporalBGL),
    makePipe('svgf_decoupled_preblur', shaders.SVGF_PREBLUR, 'preBlurMain', preBlurBGL),
    makePipe('svgf_decoupled_atrous', shaders.SVGF_ATROUS, 'atrousMain', atrousBGL),
    makePipe('svgf_decoupled_vol_filter', shaders.SVGF_VOL_FILTER, 'volFilterMain', volFilterBGL),
    makePipe('svgf_decoupled_recombine', shaders.SVGF_RECOMBINE, 'recombineMain', recombineBGL),
  ]);

  return {
    layouts: { uniformBGL, temporalBGL, preBlurBGL, atrousBGL, volFilterBGL, recombineBGL },
    pipelines: { temporal, preBlur, atrous, volFilter, recombine },
  };
}

/**
 * Compiles the 1/8 storage-buffer TEX_TO_BUF output bridge (`outFinalTex -> denoiseA`).
 */
export async function createTexToBufPipeline(device, compileAndCheck = null) {
  const compiler = compileAndCheck || defaultCompileAndCheck(device);
  const texToBufBGL = device.createBindGroupLayout({
    label: 'svgf_tex_to_buf_bgl',
    entries: [
      { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform', minBindingSize: 16 } },
      { binding: 1, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'unfilterable-float', viewDimension: '2d' } },
      { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
    ],
  });
  const mod = await compiler('svgf_tex_to_buf', TEX_TO_BUF_WGSL);
  const layout = device.createPipelineLayout({ bindGroupLayouts: [texToBufBGL] });
  const pipeline = await device.createComputePipelineAsync({
    label: 'svgf_tex_to_buf',
    layout,
    compute: { module: mod, entryPoint: 'texToBufMain' },
  });
  return { bgl: texToBufBGL, pipeline };
}

export class SvgfDecoupledDenoiser {
  constructor(device) {
    this.device = device;
    this.layouts = null;
    this.pipelines = null;
    this.width = 0;
    this.height = 0;
    this._mode = 'none';
    this._estimatedBytes = 0;
    this._ownedTextures = [];
    this._histIdx = 0;
    this._hasValidPrevGbuf = false;
    this._uniformAlign = 256;
    this._uniformBuf = null;
    this._uniformBG = null;
    this._tex = null;
    this._views = null;
    this._dummyAov = null;
  }

  static async create(device, compileAndCheck = null) {
    const inst = new SvgfDecoupledDenoiser(device);
    await inst.init(compileAndCheck);
    return inst;
  }

  async init(compileAndCheck = null) {
    if (this.pipelines) return;
    const built = await createSvgfDecoupledPipelines(this.device, compileAndCheck);
    this.layouts = built.layouts;
    this.pipelines = built.pipelines;
    this._uniformAlign = Math.max(256, this.device?.limits?.minUniformBufferOffsetAlignment || 256);
    this._uniformBuf = this.device.createBuffer({
      label: 'svgf_decoupled_uniform_buf',
      size: SVGF_DECOUPLED_UNIFORM_SLOTS * this._uniformAlign,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    this._uniformBG = this.device.createBindGroup({
      label: 'svgf_decoupled_uniform_bg',
      layout: this.layouts.uniformBGL,
      entries: [{
        binding: 0,
        resource: {
          buffer: this._uniformBuf,
          offset: 0,
          size: SVGF_DECOUPLED_UNIFORM_BYTES,
        },
      }],
    });
  }

  getDummyAovTextures() {
    if (this._dummyAov) return this._dummyAov;
    const usage = GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING;
    const mk = (label, format) => this.device.createTexture({
      label,
      size: { width: 1, height: 1, depthOrArrayLayers: 1 },
      format,
      usage,
    });
    this._dummyAov = {
      curDiffTex: [mk('svgf_dummy_diff0', 'rgba16float'), mk('svgf_dummy_diff1', 'rgba16float')],
      curSpecTex: [mk('svgf_dummy_spec0', 'rgba16float'), mk('svgf_dummy_spec1', 'rgba16float')],
      curCleanTex: [mk('svgf_dummy_clean0', 'rgba16float'), mk('svgf_dummy_clean1', 'rgba16float')],
      curVolTex: [mk('svgf_dummy_vol0', 'rgba16float'), mk('svgf_dummy_vol1', 'rgba16float')],
      curGbuf0Tex: [mk('svgf_dummy_g0_0', 'rgba16float'), mk('svgf_dummy_g0_1', 'rgba16float')],
      curGbuf1Tex: [mk('svgf_dummy_g1_0', 'rgba16float'), mk('svgf_dummy_g1_1', 'rgba16float')],
      curGbuf2Tex: [mk('svgf_dummy_g2_0', 'rgba32float'), mk('svgf_dummy_g2_1', 'rgba32float')],
      curSpecAlbTex: [mk('svgf_dummy_sa_0', 'rgba16float'), mk('svgf_dummy_sa_1', 'rgba16float')],
      curMotionTex: [mk('svgf_dummy_mot_0', 'rgba16float'), mk('svgf_dummy_mot_1', 'rgba16float')],
    };
    return this._dummyAov;
  }

  _destroyFullTextures() {
    for (const t of this._ownedTextures) {
      try { t?.destroy?.(); } catch (_) {}
    }
    this._ownedTextures = [];
    this._estimatedBytes = 0;
    this._tex = null;
    this._views = null;
    this._mode = 'none';
    this._hasValidPrevGbuf = false;
  }

  releaseAllTextures() {
    this._destroyFullTextures();
    this.width = 0;
    this.height = 0;
    this._histIdx = 0;
  }

  getEstimatedMemoryStats() {
    return {
      mode: this._mode,
      width: this.width,
      height: this.height,
      textureCount: this._ownedTextures.length,
      estimatedBytes: this._estimatedBytes,
    };
  }

  _allocTexSet(width, height, mode) {
    const w = Math.max(1, width | 0);
    const h = Math.max(1, height | 0);
    if (this._tex && this.width === w && this.height === h && this._mode === mode) {
      return this._tex.aov;
    }
    this._destroyFullTextures();
    this.width = w;
    this.height = h;
    this._histIdx = 0;
    this._hasValidPrevGbuf = false;
    this._mode = mode;

    const rwTexUsage = (
      GPUTextureUsage.TEXTURE_BINDING |
      GPUTextureUsage.STORAGE_BINDING |
      GPUTextureUsage.COPY_SRC |
      GPUTextureUsage.COPY_DST
    );
    const owned = [];
    let bytes = 0;
    const mkTex = (label, format = 'rgba16float') => {
      const t = this.device.createTexture({
        label,
        size: { width: w, height: h, depthOrArrayLayers: 1 },
        format,
        usage: rwTexUsage,
      });
      owned.push(t);
      bytes += w * h * (format === 'rgba32float' ? 16 : 8);
      return t;
    };
    const mkPair = (label, format = 'rgba16float') => [
      mkTex(`${label}_0`, format),
      mkTex(`${label}_1`, format),
    ];

    const viewOf = (t) => t.createView();
    const pairView = (p) => [p[0].createView(), p[1].createView()];
    const gbufAov = {
      curGbuf0Tex: mkPair('svgf_curGbuf0', 'rgba16float'),
      curGbuf1Tex: mkPair('svgf_curGbuf1', 'rgba16float'),
      curGbuf2Tex: mkPair('svgf_curGbuf2', 'rgba32float'),
      curSpecAlbTex: mkPair('svgf_curSpecAlb', 'rgba16float'),
      curMotionTex: mkPair('svgf_curMotion', 'rgba16float'),
    };
    const prevGbuf1Tex = mkTex('svgf_prevGbuf1', 'rgba16float');
    const prevGbuf2Tex = mkTex('svgf_prevGbuf2', 'rgba32float');

    if (mode === 'gbuf') {
      const dummy = this.getDummyAovTextures();
      const aov = {
        curDiffTex: dummy.curDiffTex,
        curSpecTex: dummy.curSpecTex,
        curCleanTex: dummy.curCleanTex,
        curVolTex: dummy.curVolTex,
        ...gbufAov,
      };
      this._ownedTextures = owned;
      this._estimatedBytes = bytes;
      this._tex = { ...gbufAov, prevGbuf1Tex, prevGbuf2Tex, aov };
      this._views = {
        curGbuf0: pairView(gbufAov.curGbuf0Tex),
        curGbuf1: pairView(gbufAov.curGbuf1Tex),
        curGbuf2: pairView(gbufAov.curGbuf2Tex),
        curSpecAlb: pairView(gbufAov.curSpecAlbTex),
        curMotion: pairView(gbufAov.curMotionTex),
        prevGbuf1: viewOf(prevGbuf1Tex),
        prevGbuf2: viewOf(prevGbuf2Tex),
      };
      return aov;
    }

    const aov = {
      curDiffTex: mkPair('svgf_curDiff', 'rgba16float'),
      curSpecTex: mkPair('svgf_curSpec', 'rgba16float'),
      curCleanTex: mkPair('svgf_curClean', 'rgba16float'),
      curVolTex: mkPair('svgf_curVol', 'rgba16float'),
      ...gbufAov,
    };
    const hist = {
      histDiffTex: mkPair('svgf_histDiff', 'rgba16float'),
      histSpecTex: mkPair('svgf_histSpec', 'rgba16float'),
      histCleanTex: mkPair('svgf_histClean', 'rgba16float'),
      histMomTex: mkPair('svgf_histMom', 'rgba16float'),
      prevGbuf1Tex,
      prevGbuf2Tex,
    };
    const scratch = {
      atDiffTex: mkPair('svgf_atDiff', 'rgba16float'),
      atSpecTex: mkPair('svgf_atSpec', 'rgba16float'),
      atMomTex: mkPair('svgf_atMom', 'rgba16float'),
      preCleanTex: mkTex('svgf_preClean', 'rgba16float'),
      volFilteredTex: mkTex('svgf_volFiltered', 'rgba16float'),
      outFinalTex: mkTex('svgf_outFinal', 'rgba16float'),
    };
    this._ownedTextures = owned;
    this._estimatedBytes = bytes;
    this._tex = { ...aov, ...hist, ...scratch, aov };

    this._views = {
      curDiff: pairView(aov.curDiffTex),
      curSpec: pairView(aov.curSpecTex),
      curClean: pairView(aov.curCleanTex),
      curVol: pairView(aov.curVolTex),
      curGbuf0: pairView(aov.curGbuf0Tex),
      curGbuf1: pairView(aov.curGbuf1Tex),
      curGbuf2: pairView(aov.curGbuf2Tex),
      curSpecAlb: pairView(aov.curSpecAlbTex),
      curMotion: pairView(aov.curMotionTex),
      histDiff: pairView(hist.histDiffTex),
      histSpec: pairView(hist.histSpecTex),
      histClean: pairView(hist.histCleanTex),
      histMom: pairView(hist.histMomTex),
      prevGbuf1: viewOf(hist.prevGbuf1Tex),
      prevGbuf2: viewOf(hist.prevGbuf2Tex),
      atDiff: pairView(scratch.atDiffTex),
      atSpec: pairView(scratch.atSpecTex),
      atMom: pairView(scratch.atMomTex),
      preClean: viewOf(scratch.preCleanTex),
      volFiltered: viewOf(scratch.volFilteredTex),
      outFinal: viewOf(scratch.outFinalTex),
    };
    return aov;
  }

  ensureTextures(width, height) {
    return this._allocTexSet(width, height, 'full');
  }

  ensureGbufTextures(width, height) {
    return this._allocTexSet(width, height, 'gbuf');
  }

  copyGbufToPrev(enc, gIdx, srcG1Tex = null, srcG2Tex = null) {
    if (!this._tex) return;
    const i = gIdx & 1;
    const g1 = srcG1Tex || this._tex.curGbuf1Tex[i];
    const g2 = srcG2Tex || this._tex.curGbuf2Tex[i];
    enc.copyTextureToTexture(
      { texture: g1 },
      { texture: this._tex.prevGbuf1Tex },
      { width: this.width, height: this.height, depthOrArrayLayers: 1 }
    );
    enc.copyTextureToTexture(
      { texture: g2 },
      { texture: this._tex.prevGbuf2Tex },
      { width: this.width, height: this.height, depthOrArrayLayers: 1 }
    );
  }

  resetHistory() {
    this._histIdx = 0;
    this._hasValidPrevGbuf = false;
  }

  dispatch(enc, opts = {}) {
    if (!this.pipelines || !this.layouts) {
      throw new Error('SvgfDecoupledDenoiser: pipelines not initialized');
    }
    const {
      width,
      height,
      aovIndex,
      gbufIndex,
      aovPing = 0,
      gbufPing = 0,
      curCam,
      prevCam,
      hasPrev = false,
      temporal = true,
      hasVolume = false,
      denoisePasses = 4,
      curDiffTex = null,
      curSpecTex = null,
      curCleanTex = null,
      curVolTex = null,
      curGbuf0Tex = null,
      curGbuf1Tex = null,
      curGbuf2Tex = null,
      curSpecAlbTex = null,
      curMotionTex = null,
      deferGbufCopy = false,
    } = opts;

    this.ensureTextures(width, height);
    const w = this.width;
    const h = this.height;
    const wx = Math.ceil(w / 8);
    const wy = Math.ceil(h / 8);
    const aIdx = (aovIndex !== undefined ? aovIndex : aovPing) & 1;
    const gIdx = (gbufIndex !== undefined ? gbufIndex : gbufPing) & 1;
    const histRead = this._histIdx & 1;
    const histWrite = histRead ^ 1;
    const effHasPrev = Boolean(hasPrev && temporal && this._hasValidPrevGbuf);

    const rawPasses = Number(denoisePasses);
    const nPasses = Number.isFinite(rawPasses)
      ? Math.max(0, Math.min(SVGF_DECOUPLED_MAX_ATROUS_PASSES, Math.round(rawPasses)))
      : 4;

    const strideU32 = this._uniformAlign >> 2;
    const uSlab = new ArrayBuffer(SVGF_DECOUPLED_UNIFORM_SLOTS * this._uniformAlign);
    const uSlabU32 = new Uint32Array(uSlab);
    const writeSlot = (slot, slotOpts) => {
      const packed = packSvgfDecoupledUniforms({
        width: w,
        height: h,
        hasPrev: effHasPrev,
        temporal: Boolean(temporal),
        hasVolume: Boolean(hasVolume),
        nPasses,
        curCam,
        prevCam,
        ...slotOpts,
      });
      uSlabU32.set(new Uint32Array(packed), slot * strideU32);
    };

    writeSlot(0, { step: 1, passIdx: 0, varDecay: 1.0 });
    writeSlot(1, { step: 1, passIdx: 0, varDecay: 1.0 });
    for (let p = 0; p < nPasses; p++) {
      writeSlot(2 + p, { step: 1 << p, passIdx: p, varDecay: Math.pow(0.62, p) });
    }
    writeSlot(7, { step: 1, passIdx: 0, varDecay: 1.0 });
    writeSlot(8, { step: 1, passIdx: 0, varDecay: 1.0 });
    this.device.queue.writeBuffer(this._uniformBuf, 0, uSlab);

    const V = this._views;
    const L = this.layouts;
    const P = this.pipelines;

    const cDiffV = curDiffTex ? curDiffTex.createView() : V.curDiff[aIdx];
    const cSpecV = curSpecTex ? curSpecTex.createView() : V.curSpec[aIdx];
    const cCleanV = curCleanTex ? curCleanTex.createView() : V.curClean[aIdx];
    const cVolV = curVolTex ? curVolTex.createView() : V.curVol[aIdx];
    const cG0V = curGbuf0Tex ? curGbuf0Tex.createView() : V.curGbuf0[gIdx];
    const cG1V = curGbuf1Tex ? curGbuf1Tex.createView() : V.curGbuf1[gIdx];
    const cG2V = curGbuf2Tex ? curGbuf2Tex.createView() : V.curGbuf2[gIdx];
    const cSAV = curSpecAlbTex ? curSpecAlbTex.createView() : V.curSpecAlb[gIdx];
    const cMotV = curMotionTex ? curMotionTex.createView() : V.curMotion[gIdx];
    const srcG1Tex = curGbuf1Tex || this._tex.curGbuf1Tex[gIdx];
    const srcG2Tex = curGbuf2Tex || this._tex.curGbuf2Tex[gIdx];

    const runStage = (label, pipe, bgl, views, slot) => {
      const bg = this.device.createBindGroup({
        label,
        layout: bgl,
        entries: views.map((resource, binding) => ({ binding, resource })),
      });
      const pass = enc.beginComputePass({ label });
      pass.setPipeline(pipe);
      pass.setBindGroup(0, bg);
      pass.setBindGroup(1, this._uniformBG, [slot * this._uniformAlign]);
      pass.dispatchWorkgroups(wx, wy);
      pass.end();
    };

    // 1. SVGF_TEMPORAL (0/8 SB)
    runStage('svgf_temporal', P.temporal, L.temporalBGL, [
      cDiffV,
      cSpecV,
      cCleanV,
      cG0V,
      cG1V,
      cG2V,
      cSAV,
      V.histDiff[histRead],
      V.histSpec[histRead],
      V.histClean[histRead],
      V.histMom[histRead],
      V.prevGbuf1,
      V.prevGbuf2,
      cMotV,
      V.histDiff[histWrite],
      V.histSpec[histWrite],
      V.histClean[histWrite],
      V.histMom[histWrite],
    ], 0);

    // 2. SVGF_PREBLUR (0/8 SB)
    runStage('svgf_preblur', P.preBlur, L.preBlurBGL, [
      V.histDiff[histWrite],
      V.histSpec[histWrite],
      V.histClean[histWrite],
      V.histMom[histWrite],
      cG0V,
      cG1V,
      cG2V,
      V.atDiff[0],
      V.atSpec[0],
      V.preClean,
      V.atMom[0],
    ], 1);

    // 3. SVGF_ATROUS x N (0/8 SB)
    for (let p = 0; p < nPasses; p++) {
      const atIn = p & 1;
      const atOut = atIn ^ 1;
      runStage(`svgf_atrous_${p}`, P.atrous, L.atrousBGL, [
        V.atDiff[atIn],
        V.atSpec[atIn],
        V.atMom[atIn],
        cG0V,
        cG1V,
        cG2V,
        V.atDiff[atOut],
        V.atSpec[atOut],
        V.atMom[atOut],
      ], 2 + p);
    }
    const finalAt = nPasses & 1;

    // 4. SVGF_VOL_FILTER (0/8 SB, only when volume active)
    if (hasVolume) {
      runStage('svgf_vol_filter', P.volFilter, L.volFilterBGL, [
        cVolV,
        cG0V,
        cG1V,
        cG2V,
        V.volFiltered,
      ], 7);
    }

    // 5. SVGF_RECOMBINE (0/8 SB)
    runStage('svgf_recombine', P.recombine, L.recombineBGL, [
      V.atDiff[finalAt],
      V.atSpec[finalAt],
      V.preClean,
      hasVolume ? V.volFiltered : cVolV,
      cG0V,
      cG1V,
      cSAV,
      cCleanV,
      cG2V,
      V.outFinal,
    ], 8);

    // 6. Copy current G-buffers -> prevGbuf (deferred when upscaler still needs frame t-1 G-buffers)
    if (!deferGbufCopy) {
      this.copyGbufToPrev(enc, gIdx, srcG1Tex, srcG2Tex);
      this._hasValidPrevGbuf = true;
    }
    this._histIdx = histWrite;
    return this._tex.outFinalTex;
  }

  run(enc, opts = {}) {
    return this.dispatch(enc, opts);
  }

  denoise(enc, opts = {}) {
    return this.dispatch(enc, opts);
  }

  dispose() {
    this._destroyFullTextures();
    if (this._dummyAov) {
      Object.values(this._dummyAov).forEach((pair) => {
        pair.forEach((t) => { try { t?.destroy?.(); } catch (_) {} });
      });
      this._dummyAov = null;
    }
    try { this._uniformBuf?.destroy?.(); } catch (_) {}
    this._uniformBuf = null;
    this._uniformBG = null;
    this.layouts = null;
    this.pipelines = null;
    this.width = 0;
    this.height = 0;
    this._histIdx = 0;
    this._hasValidPrevGbuf = false;
  }
}

export default SvgfDecoupledDenoiser;

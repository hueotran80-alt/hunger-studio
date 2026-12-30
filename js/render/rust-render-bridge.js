/**
 * @file rust-render-bridge.js
 * @description JS bridge for the Rust path-tracing kernel (`crates/render_kernel`, WASM).
 * `RenderKernel` wraps one WASM instance (usable in the main thread, a Web Worker or Node).
 * `renderRust()` drives a progressive, row-tiled render, optionally over a worker pool,
 * then denoises and tone-maps (AgX/ACES/Neutral/linear) into RGBA8.
 */

// Must not import `three` (via scene-abi-adapter.js) because this module runs inside Web Workers without import maps.
export const MAT_STRIDE = 56;
export const LIGHT_STRIDE = 16;
export const TONEMAP = { linear: 0, aces: 1, agx: 2, neutral: 3, false_color: 4 };
export const AGX_LOOK = { base: 0, punchy: 1, 'high-contrast': 2, 'medium-high': 3, 'low-contrast': 4 };
export function encodeTonemapMode(tonemap = 'agx', look = 'base') {
  const base = TONEMAP[tonemap] ?? TONEMAP.agx;
  const lk = AGX_LOOK[look] ?? 0;
  return base | (lk << 8);
}
export const BAKE_MODE = { ao: 0, normal: 1, worldNormal: 2, position: 3, curvature: 4, combined: 5, thickness: 6, cavity: 7 };
export const PAINT_BLEND_MODE = {
  normal: 0,
  multiply: 1,
  add: 2,
  screen: 3,
  overlay: 4,
  darken: 5,
  lighten: 6,
  subtract: 7,
};
export const AOV_STRIDE = 8;

/**
 * Deterministic fast FNV-1a content fingerprint for all non-position packed scene state
 * (materials, matIds, UVs, UV1s, vertex colors, texture atlas/metas, shader graphs).
 * Prevents BVH refit from silently preserving stale materials/UVs when triCount is unchanged.
 */
export function computePackedContentKey(packed) {
  if (!packed) return '';
  let h1 = 2166136261 >>> 0;
  let h2 = 0x9e3779b9 >>> 0;
  const mix = (v) => {
    const u = v >>> 0;
    h1 = Math.imul(h1 ^ u, 16777619) >>> 0;
    h2 = Math.imul(h2 ^ (u ^ (u >>> 16)), 2246822519) >>> 0;
  };
  const hashView = (arr) => {
    if (!arr || !arr.byteLength) { mix(0); return; }
    mix(arr.byteLength);
    const u32Len = arr.byteLength >>> 2;
    const u32 = new Uint32Array(arr.buffer, arr.byteOffset, u32Len);
    const step = u32Len <= 65536 ? 1 : Math.max(1, Math.floor(u32Len / 32768));
    for (let i = 0; i < u32Len; i += step) mix(u32[i]);
    if (u32Len > 0) mix(u32[u32Len - 1]);
  };
  mix(packed.triCount || 0);
  mix(packed.mats?.length || 0);
  mix(packed.textures?.count || 0);
  hashView(packed.mats);
  hashView(packed.matIds);
  hashView(packed.uvs);
  hashView(packed.uv1s);
  hashView(packed.vcols);
  hashView(packed.textures?.metas);
  hashView(packed.textures?.data);
  if (Array.isArray(packed.shaderProgs)) {
    mix(packed.shaderProgs.length);
    for (let i = 0; i < packed.shaderProgs.length; i++) {
      const p = packed.shaderProgs[i];
      if (!p) { mix(0x55aa); continue; }
      hashView(p.ops);
      hashView(p.consts);
    }
  }
  if (packed.tlas) {
    mix(packed.tlas.blasList?.length || 0);
    mix(packed.tlas.instanceCount || 0);
    for (const b of (packed.tlas.blasList || [])) {
      mix(b.triCount || 0);
      if (b.key) {
        for (let i = 0; i < b.key.length; i++) mix(b.key.charCodeAt(i));
      }
      if (b.matSig) {
        for (let i = 0; i < b.matSig.length; i++) mix(b.matSig.charCodeAt(i));
      }
    }
    hashView(packed.tlas.instanceBlasIdx);
    hashView(packed.tlas.instanceTints);
    hashView(packed.tlas.instanceMatOverrides);
  }
  if (typeof packed.refitSig === 'string') {
    mix(packed.refitSig.length);
    for (let i = 0; i < packed.refitSig.length; i++) mix(packed.refitSig.charCodeAt(i));
  }
  return `${packed.triCount}:${packed.mats?.length || 0}:${packed.textures?.count || 0}:${h1.toString(16)}:${h2.toString(16)}`;
}

function hashStrPair64(str) {
  let h1 = 2166136261 >>> 0;
  let h2 = 0x9e3779b9 >>> 0;
  for (let i = 0; i < str.length; i++) {
    const c = str.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 16777619) >>> 0;
    h2 = Math.imul(h2 ^ ((c << 7) | (i & 0xFF)), 2246822519) >>> 0;
  }
  return [h1 >>> 0, (h2 >>> 0) || 1];
}

export async function loadKernelBytes(wasmSource = null) {
  if (wasmSource instanceof ArrayBuffer || ArrayBuffer.isView(wasmSource)) return wasmSource;
  if (typeof process !== 'undefined' && process.versions?.node) {
    const fs = await import('fs');
    const path = await import('path');
    return fs.readFileSync(typeof wasmSource === 'string' ? wasmSource : path.resolve(process.cwd(), 'vendor/wasm/render_kernel.wasm'));
  }
  const url = typeof wasmSource === 'string' ? wasmSource : new URL('../../vendor/wasm/render_kernel.wasm', import.meta.url).href;
  const response = await fetch(url);
  if (!response.ok) throw new Error(`HTTP ${response.status} loading ${url}`);
  return response.arrayBuffer();
}

export class RenderKernel {
  static async create(wasmSource = null) {
    const bytes = await loadKernelBytes(wasmSource);
    const { instance } = await WebAssembly.instantiate(bytes, {});
    return new RenderKernel(instance.exports);
  }

  constructor(exports) {
    this.x = exports;
    this.sceneLoaded = false;
    this.triCount = 0;
    this._tlasActive = false;
    this._tlasInstCount = 0;
  }

  get version() { return this.x.rk_version(); }

  _put(array) {
    const ptr = this.x.rk_alloc(array.byteLength);
    if (!ptr) throw new Error(`WASM render kernel out of memory allocating ${array.byteLength} bytes.`);
    new Uint8Array(this.x.memory.buffer, ptr, array.byteLength).set(new Uint8Array(array.buffer, array.byteOffset, array.byteLength));
    return ptr;
  }

  _with(arrays, fn) {
    const ptrs = arrays.map((a) => (a && a.byteLength ? this._put(a) : 0));
    try { return fn(ptrs); } finally {
      ptrs.forEach((p, i) => { if (p) this.x.rk_free(p, arrays[i].byteLength); });
    }
  }

  _applyPostSceneAttrs(packed, { skipUv1Vcol = false } = {}) {
    const triCount = packed.triCount || 0;
    if (packed.textures?.count > 0 && this.x.rk_texture_buffer) {
      const { data, metas, count } = packed.textures;
      this._with([metas], ([tm]) => {
        const ptr = this.x.rk_texture_buffer(data.byteLength);
        if (!ptr) throw new Error(`Cannot allocate ${data.byteLength} bytes for scene textures.`);
        new Uint8Array(this.x.memory.buffer, ptr, data.byteLength).set(data);
        if (this.x.rk_set_textures(ptr, data.byteLength, tm, count) !== 0) {
          throw new Error('Rust kernel rejected the scene textures.');
        }
      });
    } else if (packed.textures?.count > 0) {
      this._with([packed.textures.data, packed.textures.metas], ([td, tm]) => {
        this.x.rk_set_textures(td, packed.textures.data.byteLength, tm, packed.textures.count);
      });
    } else {
      this.x.rk_set_textures(0, 0, 0, 0);
    }
    if (!skipUv1Vcol) {
      if (packed.uv1s?.byteLength && typeof this.x.rk_set_uv1 === 'function') {
        this._with([packed.uv1s], ([u1p]) => {
          this.x.rk_set_uv1(u1p, triCount);
        });
      } else if (typeof this.x.rk_set_uv1 === 'function') {
        this.x.rk_set_uv1(0, 0);
      }
      if (packed.vcols?.byteLength && typeof this.x.rk_set_vcols === 'function') {
        this._with([packed.vcols], ([vcp]) => {
          this.x.rk_set_vcols(vcp, triCount);
        });
      } else if (typeof this.x.rk_set_vcols === 'function') {
        this.x.rk_set_vcols(0, 0);
      }
    }
    if (Array.isArray(packed.shaderProgs) && typeof this.x.rk_set_shader_graph === 'function') {
      packed.shaderProgs.forEach((prog, matIdx) => {
        if (!prog || !prog.ops?.length) return;
        this._with([prog.ops, prog.consts], ([opPtr, cPtr]) => {
          this.x.rk_set_shader_graph(matIdx, opPtr, prog.ops.length, cPtr, prog.consts?.length || 0);
        });
      });
    }
    this.setMatInvWorlds(packed.matInvWorlds, Math.floor((packed.mats?.length || 0) / MAT_STRIDE));
    this._sceneContentKey = computePackedContentKey(packed);
    this._refitSig = typeof packed.refitSig === 'string' ? packed.refitSig : null;
    this._applyEnvVolumeCamera(packed);
  }

  _loadTlasViaAbi(packed) {
    const tlas = packed.tlas;
    const instCount = tlas.instanceCount | 0;
    const blasList = tlas.blasList || [];
    let uniqueBlasTris = 0;
    for (let i = 0; i < blasList.length; i++) uniqueBlasTris += (blasList[i].triCount || 0);
    const ntWorld = packed.triCount || 0;
    this.pinAbi(Math.min(24 * 1024 * 1024, Math.max(2 * 1024 * 1024, (ntWorld + uniqueBlasTris + 1024) * 160)));
    this.beginAbi(ntWorld, instCount);

    if (ntWorld > 0) {
      let runStart = 0;
      const mids = packed.matIds;
      while (runStart < ntWorld) {
        const curMat = mids ? mids[runStart] : 0;
        let runEnd = runStart + 1;
        while (runEnd < ntWorld && (mids ? mids[runEnd] : 0) === curMat) runEnd++;
        const runCnt = runEnd - runStart;
        const scr = this.allocAbiScratch(
          runCnt * 9,
          packed.nrm?.length ? runCnt * 9 : 0,
          packed.uvs?.length ? runCnt * 6 : 0,
          packed.uv1s?.length ? runCnt * 6 : 0,
          packed.vcols?.length ? runCnt * 12 : 0,
          0
        );
        scr.pos.set(packed.pos.subarray(runStart * 9, runEnd * 9));
        if (scr.nrm && packed.nrm) scr.nrm.set(packed.nrm.subarray(runStart * 9, runEnd * 9));
        if (scr.uv && packed.uvs) scr.uv.set(packed.uvs.subarray(runStart * 6, runEnd * 6));
        if (scr.uv1 && packed.uv1s) scr.uv1.set(packed.uv1s.subarray(runStart * 6, runEnd * 6));
        if (scr.col && packed.vcols) {
          for (let c = runStart * 3, dst = 0; c < runEnd * 3; c++, dst += 4) {
            const u = packed.vcols[c] >>> 0;
            scr.col[dst] = (u & 255) / 255;
            scr.col[dst + 1] = ((u >>> 8) & 255) / 255;
            scr.col[dst + 2] = ((u >>> 16) & 255) / 255;
            scr.col[dst + 3] = ((u >>> 24) & 255) / 255;
          }
        }
        this.pushAbiWorldPretransformed({
          triCount: runCnt,
          hasNrm: Boolean(packed.nrm?.length),
          hasUv: Boolean(packed.uvs?.length),
          hasUv1: Boolean(packed.uv1s?.length),
          colStride: packed.vcols?.length ? 4 : 0,
          matId: curMat,
          flat: false,
          useVcol: Boolean(packed.vcols?.length),
        });
        runStart = runEnd;
      }
    }

    const blasIndices = [];
    for (const b of blasList) {
      const cacheKey = b.matSig ? `${b.key}|mids:${b.matSig}` : b.key;
      const [kLo, kHi] = hashStrPair64(cacheKey);
      let bi = this.findAbiBlas(kLo, kHi);
      if (bi < 0) {
        const nt = b.triCount;
        const scr = this.allocAbiScratch(
          nt * 9,
          b.nrm?.length ? nt * 9 : 0,
          b.uvs?.length ? nt * 6 : 0,
          b.uv1s?.length ? nt * 6 : 0,
          b.vcols?.length ? nt * 12 : 0,
          0
        );
        scr.pos.set(b.pos.subarray(0, nt * 9));
        if (scr.nrm && b.nrm) scr.nrm.set(b.nrm.subarray(0, nt * 9));
        if (scr.uv && b.uvs) scr.uv.set(b.uvs.subarray(0, nt * 6));
        if (scr.uv1 && b.uv1s) scr.uv1.set(b.uv1s.subarray(0, nt * 6));
        if (scr.col && b.vcols) {
          for (let c = 0; c < nt * 3; c++) {
            const u = b.vcols[c] >>> 0;
            scr.col[c * 4] = (u & 255) / 255;
            scr.col[c * 4 + 1] = ((u >>> 8) & 255) / 255;
            scr.col[c * 4 + 2] = ((u >>> 16) & 255) / 255;
            scr.col[c * 4 + 3] = ((u >>> 24) & 255) / 255;
          }
        }
        const grpRuns = [];
        let rs = 0;
        while (rs < nt) {
          const cm = b.matIds ? b.matIds[rs] : 0;
          let re = rs + 1;
          while (re < nt && (b.matIds ? b.matIds[re] : 0) === cm) re++;
          grpRuns.push(rs * 3, re - rs, cm, 0, b.vcols?.length ? 1 : 0);
          rs = re;
        }
        bi = this.pushAbiBlasFromScratch(kLo, kHi, {
          hasNrm: Boolean(b.nrm?.length),
          hasUv: Boolean(b.uvs?.length),
          hasUv1: Boolean(b.uv1s?.length),
          colStride: b.vcols?.length ? 4 : 0,
          hasIdx: false,
          groupsU32: new Uint32Array(grpRuns),
        });
      }
      blasIndices.push(bi);
    }

    for (let i = 0; i < instCount; i++) {
      const bLocal = tlas.instanceBlasIdx[i] >>> 0;
      const rBlas = blasIndices[bLocal];
      const m16 = tlas.instanceMatrices.subarray(i * 16, i * 16 + 16);
      const mo = tlas.instanceMatOverrides ? tlas.instanceMatOverrides[i] : -1;
      const tint = tlas.instanceTints
        ? [tlas.instanceTints[i * 3], tlas.instanceTints[i * 3 + 1], tlas.instanceTints[i * 3 + 2]]
        : [1, 1, 1];
      this.pushAbiInstance(rBlas, m16, null, mo, tint);
    }

    this.setAbiMaterialsAndLights(packed.mats, packed.lights);
    const nodes = this.x.rk_abi_commit_cpu?.() ??
      this.commitAbi({ useTlas: true, shutter: packed.camera?.[15] || 0, buildCpuScene: true });
    if (!nodes) throw new Error('Rust kernel rejected the scene (no valid triangles).');
    this.sceneLoaded = true;
    this.triCount = ntWorld;
    this._tlasActive = true;
    this._tlasInstCount = instCount;
    this._applyPostSceneAttrs(packed, { skipUv1Vcol: true });
    return nodes;
  }

  /** @returns {number} BVH node count */
  loadScene(packed) {
    if (packed.isAbiPacked) {
      if (packed.abiKernel && packed.abiKernel !== this) {
        throw new Error('ABI-packed scene payload belongs to a different RenderKernel instance.');
      }
      this.sceneLoaded = true;
      this.triCount = packed.triCount || 0;
      this._tlasActive = Boolean(packed.tlas?.instanceCount > 0);
      this._tlasInstCount = packed.tlas?.instanceCount || 0;
      this._applyPostSceneAttrs(packed, { skipUv1Vcol: true });
      return packed.abiViews?.gpuNodeCount || 1;
    }
    if (packed.tlas && packed.tlas.instanceCount > 0 && this.hasSceneAbi) {
      return this._loadTlasViaAbi(packed);
    }
    if (packed.refitOnly) {
      throw new Error('Cannot initialize RenderKernel from a refitOnly delta payload; provide a full packed scene.');
    }
    const { pos, nrm, uvs, matIds, mats, lights, triCount } = packed;
    const nodes = this._with([pos, nrm, uvs, matIds, mats, lights], ([p, n, u, m, ms, ls]) =>
      this.x.rk_scene_load(p, n, u, m, triCount, ms, mats.length / MAT_STRIDE, ls, lights.length / LIGHT_STRIDE));
    if (!nodes) throw new Error('Rust kernel rejected the scene (no valid triangles).');
    this.sceneLoaded = true;
    this.triCount = triCount;
    this._tlasActive = false;
    this._tlasInstCount = 0;
    this._applyPostSceneAttrs(packed, { skipUv1Vcol: false });
    return nodes;
  }

  /** Uploads per-material 3x4 row-major inverse world matrices (`packed.matInvWorlds`) into WASM. */
  setMatInvWorlds(matInvWorlds, matCount = 0) {
    if (typeof this.x.rk_set_mat_inv_worlds !== 'function') return;
    if (!matInvWorlds) {
      this.x.rk_set_mat_inv_worlds(0, 0);
      return;
    }
    let flat = null;
    if (matInvWorlds instanceof Float32Array) {
      flat = matInvWorlds;
    } else if (Array.isArray(matInvWorlds)) {
      if (!matInvWorlds.some(Boolean)) {
        this.x.rk_set_mat_inv_worlds(0, 0);
        return;
      }
      const count = Math.max(matCount | 0, matInvWorlds.length);
      flat = new Float32Array(count * 12);
      for (let i = 0; i < count; i++) {
        const b = i * 12;
        const m = matInvWorlds[i];
        if (m && m.length >= 12) {
          flat.set(m.subarray ? m.subarray(0, 12) : m.slice(0, 12), b);
        } else {
          flat[b] = 1;
          flat[b + 5] = 1;
          flat[b + 10] = 1;
        }
      }
    }
    if (!flat || flat.length < 12) {
      this.x.rk_set_mat_inv_worlds(0, 0);
      return;
    }
    this._with([flat], ([ptr]) => {
      this.x.rk_set_mat_inv_worlds(ptr, flat.length);
    });
  }

  /** Fast BVH refit when topology, materials, UVs, textures & winding did not change. Returns false if full reload needed. */
  refitScene(packed) {
    if (!this.sceneLoaded || packed.triCount !== this.triCount) return false;
    if (packed.refitOnly) {
      // Geometry-only refit payload must carry a matching refitSig verified by packSceneGeometryForRefit
      if (this._refitSig && packed.refitSig !== this._refitSig) return false;
    } else {
      // Full packed payload: verify materials, UVs, textures, matIds, vcols & shaderProgs are unchanged
      const key = computePackedContentKey(packed);
      if (key !== this._sceneContentKey) return false;
    }
    if (this._tlasActive) {
      const instMats = packed.tlasRefit?.instanceMatrices || packed.tlas?.instanceMatrices || null;
      const nInst = packed.tlasRefit?.instanceCount ?? packed.tlas?.instanceCount ?? 0;
      if (nInst !== this._tlasInstCount || typeof this.x.rk_cpu_tlas_refit !== 'function') return false;
      const rc = this._with([packed.pos, packed.nrm, instMats, packed.lights], ([p, n, im, ls]) =>
        this.x.rk_cpu_tlas_refit(p, n, packed.triCount, im, nInst, ls, (packed.lights?.length || 0) / LIGHT_STRIDE));
      if (rc !== 0) return false;
      if (!packed.refitOnly && packed.matInvWorlds !== undefined) {
        this.setMatInvWorlds(packed.matInvWorlds, Math.floor((packed.mats?.length || 0) / MAT_STRIDE));
      }
      this._applyEnvVolumeCamera(packed);
      return true;
    }
    const rc = this._with([packed.pos, packed.nrm, packed.lights], ([p, n, ls]) =>
      this.x.rk_refit(p, n, packed.triCount, ls, packed.lights.length / LIGHT_STRIDE));
    if (rc !== 0) return false;
    if (!packed.refitOnly && packed.matInvWorlds !== undefined) {
      this.setMatInvWorlds(packed.matInvWorlds, Math.floor((packed.mats?.length || 0) / MAT_STRIDE));
    }
    this._applyEnvVolumeCamera(packed);
    return true;
  }

  _applyEnvVolumeCamera(packed) {
    this._with([packed.env.params, packed.env.rgb], ([pp, rp]) => {
      this.x.rk_set_env(pp, rp, packed.env.w || 0, packed.env.h || 0);
    });
    const v = packed.volume;
    if (typeof this.x.rk_set_volume_ext === 'function') {
      const volArr = new Float32Array(20);
      if (v && v.density > 0) {
        const col = v.albedo || v.color || [0.9, 0.9, 0.9];
        const em = v.emission || [0, 0, 0];
        const bMin = v.boundsMin || [0, 0, 0];
        const bMax = v.boundsMax || [0, 0, 0];
        volArr.set([
          v.density, v.anisotropy || 0, v.maxDist || 60, v.heightFalloff || 0,
          col[0] ?? 0.9, col[1] ?? 0.9, col[2] ?? 0.9, Number(v.baseHeight) || 0,
          em[0] || 0, em[1] || 0, em[2] || 0, v.noiseAmount || 0,
          bMin[0] || 0, bMin[1] || 0, bMin[2] || 0, v.noiseScale || 0.35,
          bMax[0] || 0, bMax[1] || 0, bMax[2] || 0, v.hasBounds ? 1 : 0,
        ]);
      }
      this._with([volArr], ([vp]) => this.x.rk_set_volume_ext(vp));
    } else if (v && v.density > 0) {
      this.x.rk_set_volume(v.density, v.anisotropy || 0, v.color[0], v.color[1], v.color[2], v.maxDist || 100);
    } else {
      this.x.rk_set_volume(0, 0, 0, 0, 0, 100);
    }
    this.setCamera(packed.camera);
  }

  setCamera(params) {
    this._with([params], ([p]) => this.x.rk_set_camera(p));
  }

  /** Renders rows [y0,y1) and returns the partial sums for exactly those rows. */
  renderRows({ width, height, y0, y1, spp, seed, sampleOffset = 0, maxBounces = 5, clamp = 20, adaptiveThreshold = 0 }) {
    const rows = y1 - y0;
    const accBytes = rows * width * 16;
    const aovBytes = rows * width * AOV_STRIDE * 4;
    const a = this.x.rk_alloc(accBytes);
    const g = this.x.rk_alloc(aovBytes);
    try {
      const rc = typeof this.x.rk_render_rows_offset === 'function'
        ? this.x.rk_render_rows_offset(a, g, width, height, y0, y1, spp, seed, sampleOffset, maxBounces, clamp, adaptiveThreshold)
        : this.x.rk_render_rows(a, g, width, height, y0, y1, spp, seed, maxBounces, clamp, adaptiveThreshold);
      if (rc !== 0) throw new Error('Rust kernel has no scene loaded.');
      const mem = this.x.memory.buffer;
      return {
        y0, y1,
        accum: new Float32Array(mem, a, rows * width * 4).slice(),
        aov: new Float32Array(mem, g, rows * width * AOV_STRIDE).slice()
      };
    } finally {
      this.x.rk_free(a, accBytes);
      this.x.rk_free(g, aovBytes);
    }
  }

  /** accum/aov are sums over `spp` samples. Returns RGBA8 (straight alpha) and keeps temporal state resident in WASM RAM. */
  resolve({ accum, aov, width, height, spp, denoise = false, denoisePasses = 4, exposure = 1, tonemap = 'agx', tonemapLook = 'base', temporal = null }) {
    const n = width * height;
    const toneMode = encodeTonemapMode(tonemap, tonemapLook);

    // Fast fused WASM path: avoids copying 74 MB/frame of prevMean+prevAov across JS<->WASM
    if (this.sceneLoaded && typeof this.x.rk_resolve_frame === 'function') {
      const useTemporal = Boolean(temporal);
      if (useTemporal && !temporal._wasmInitialized) {
        if (typeof this.x.rk_reset_temporal === 'function') this.x.rk_reset_temporal();
        temporal._wasmInitialized = true;
      }
      const out = this.x.rk_alloc(n * 4);
      try {
        const rc = this._with([accum, aov], ([a, g]) =>
          this.x.rk_resolve_frame(
            a,
            g,
            out,
            width,
            height,
            spp,
            denoise ? denoisePasses : 0,
            useTemporal ? (temporal.blend ?? 0.75) : 0.0,
            exposure,
            toneMode
          )
        );
        if (rc === 0) {
          if (useTemporal) {
            temporal.state = {
              wasmResident: true,
              width,
              height,
              prevSpp: spp,
              prevMean: { length: n * 4 },
            };
          }
          return new Uint8ClampedArray(new Uint8Array(this.x.memory.buffer, out, n * 4).slice().buffer);
        }
      } finally {
        this.x.rk_free(out, n * 4);
      }
    }

    const mean = this.x.rk_alloc(n * 16);
    const out = this.x.rk_alloc(n * 4);
    let reprojPtr = 0;
    try {
      this._with([accum, aov], ([a, g]) => {
        if (denoise) this.x.rk_denoise(a, g, mean, width, height, spp, denoisePasses);
        else this.x.rk_mean(a, mean, n, spp);
      });
      let finalMeanPtr = mean;
      if (temporal) {
        const st = temporal.state;
        const canReproj = this.sceneLoaded && st && st.width === width && st.height === height && st.prevMean?.length === n * 4;
        if (canReproj) {
          reprojPtr = this.x.rk_alloc(n * 16);
          this._with([aov, st.prevMean, st.prevAov], ([ca, pm, pa]) => {
            this.x.rk_temporal_reproject(mean, ca, pm, pa, reprojPtr, width, height, spp, st.prevSpp, temporal.blend ?? 0.75);
          });
          finalMeanPtr = reprojPtr;
        }
        const savedMean = new Float32Array(this.x.memory.buffer, finalMeanPtr, n * 4).slice();
        temporal.state = { prevMean: savedMean, prevAov: aov.slice(), prevSpp: spp, width, height };
      }
      this.x.rk_tonemap(finalMeanPtr, out, n, exposure, toneMode);
      return new Uint8ClampedArray(new Uint8Array(this.x.memory.buffer, out, n * 4).slice().buffer);
    } finally {
      if (reprojPtr) this.x.rk_free(reprojPtr, n * 16);
      this.x.rk_free(mean, n * 16);
      this.x.rk_free(out, n * 4);
    }
  }

  /** Exports Rust's Binned-SAH BVH2 (with optional motion-union AABBs when shutter > 0) + extended UV/TBN/emissive attrs. */
  exportBvh2ForGpu(shutter = 0) {
    if (!this.sceneLoaded || typeof this.x.rk_export_bvh2_nodes !== 'function') return null;
    const nodeCount = this.x.rk_bvh_node_count();
    const triCount = this.x.rk_bvh_tri_count();
    if (!nodeCount || !triCount) return null;

    const hasExt = typeof this.x.rk_export_bvh2_tris_ext === 'function';
    const hasMotionNodes = typeof this.x.rk_export_bvh2_nodes_motion === 'function';
    const nBytes = nodeCount * 8 * 4;
    const gBytes = triCount * 12 * 4;
    const aFloats = hasExt ? (typeof this.x.rk_tri_attr_stride_f32 === 'function' ? this.x.rk_tri_attr_stride_f32() : 16) : 12;
    const aBytes = triCount * aFloats * 4;
    const nPtr = this.x.rk_alloc(nBytes);
    const gPtr = this.x.rk_alloc(gBytes);
    const aPtr = this.x.rk_alloc(aBytes);
    try {
      if (hasMotionNodes && shutter > 1e-4) {
        this.x.rk_export_bvh2_nodes_motion(nPtr, shutter);
      } else {
        this.x.rk_export_bvh2_nodes(nPtr);
      }
      if (hasExt) {
        this.x.rk_export_bvh2_tris_ext(gPtr, aPtr);
      } else {
        this.x.rk_export_bvh2_tris(gPtr, aPtr);
      }
      const mem = this.x.memory.buffer;
      const triAttrF32 = new Float32Array(mem, aPtr, triCount * aFloats).slice();
      return {
        nodeCount,
        triCount,
        hasExtendedAttrs: hasExt,
        nodesF32: new Float32Array(mem, nPtr, nodeCount * 8).slice(),
        triGeomF32: new Float32Array(mem, gPtr, triCount * 12).slice(),
        triNormF32: triAttrF32,
        triAttrF32,
      };
    } finally {
      this.x.rk_free(nPtr, nBytes);
      this.x.rk_free(gPtr, gBytes);
      this.x.rk_free(aPtr, aBytes);
    }
  }

  /** Exports Rust's emissive triangle CDF (`count * 4` floats: `[bits(triIdx), cdfNorm, areaPdf, 0]`) for WebGPU MIS. */
  exportEmissiveCdfForGpu() {
    if (!this.sceneLoaded || typeof this.x.rk_emissive_count !== 'function' || typeof this.x.rk_export_emissive_cdf !== 'function') {
      return null;
    }
    const count = this.x.rk_emissive_count();
    if (!count) return null;
    const bytes = count * 4 * 4;
    const ptr = this.x.rk_alloc(bytes);
    try {
      const written = this.x.rk_export_emissive_cdf(ptr);
      if (!written) return null;
      return {
        count: written,
        dataF32: new Float32Array(this.x.memory.buffer, ptr, written * 4).slice(),
      };
    } finally {
      this.x.rk_free(ptr, bytes);
    }
  }

  /** Exports previous-frame BVH-ordered triangles (`triCount * 12` floats) for per-vertex GPU motion vectors & blur. */
  exportPrevTrisForGpu() {
    if (!this.sceneLoaded || typeof this.x.rk_has_prev_tris !== 'function' || typeof this.x.rk_export_prev_bvh2_tris !== 'function') {
      return null;
    }
    if (!this.x.rk_has_prev_tris()) return null;
    const triCount = this.x.rk_bvh_tri_count();
    if (!triCount) return null;
    const bytes = triCount * 12 * 4;
    const ptr = this.x.rk_alloc(bytes);
    try {
      const written = this.x.rk_export_prev_bvh2_tris(ptr);
      if (!written) return null;
      return {
        triCount: written,
        prevGeomF32: new Float32Array(this.x.memory.buffer, ptr, written * 12).slice(),
      };
    } finally {
      this.x.rk_free(ptr, bytes);
    }
  }

  /** Exports Rust's 2D HDRI Importance Sampling CDF (row marginal + col conditional + solid-angle PDF) for WebGPU MIS. */
  exportEnvCdfForGpu() {
    if (!this.sceneLoaded || typeof this.x.rk_env_dims !== 'function' || typeof this.x.rk_export_env_cdf !== 'function') {
      return null;
    }
    const whPtr = this.x.rk_alloc(8);
    let w = 0, h = 0;
    try {
      const ok = this.x.rk_env_dims(whPtr);
      if (!ok) return null;
      const wh = new Uint32Array(this.x.memory.buffer, whPtr, 2);
      w = wh[0];
      h = wh[1];
    } finally {
      this.x.rk_free(whPtr, 8);
    }
    if (!w || !h) return null;
    const rBytes = h * 4;
    const cBytes = w * h * 2 * 4;
    const rPtr = this.x.rk_alloc(rBytes);
    const cPtr = this.x.rk_alloc(cBytes);
    try {
      const ok = this.x.rk_export_env_cdf(rPtr, cPtr);
      if (!ok) return null;
      const mem = this.x.memory.buffer;
      return {
        width: w,
        height: h,
        rowCdfF32: new Float32Array(mem, rPtr, h).slice(),
        colCdfPdfF32: new Float32Array(mem, cPtr, w * h * 2).slice(),
      };
    } finally {
      this.x.rk_free(rPtr, rBytes);
      this.x.rk_free(cPtr, cBytes);
    }
  }

  /** Parallel worker helper: Stage 1 demodulate + variance on band [y0..y1) with zero full-frame copy. */
  denoisePrepBand(accum, aov, colOut, albOut, nrmOut, width, height, y0, y1, spp) {
    const bh = y1 - y0;
    if (bh <= 0) return;
    const s4 = y0 * width * 4, e4 = y1 * width * 4;
    const sA = y0 * width * AOV_STRIDE, eA = y1 * width * AOV_STRIDE;
    const b4 = bh * width * 4 * 4;
    const cPtr = this.x.rk_alloc(b4);
    const aPtr = this.x.rk_alloc(b4);
    const nPtr = this.x.rk_alloc(b4);
    try {
      this._with([accum.subarray(s4, e4), aov.subarray(sA, eA)], ([accP, aovP]) => {
        this.x.rk_denoise_prep_rows(accP, aovP, cPtr, aPtr, nPtr, width, bh, 0, bh, spp);
      });
      const mem = this.x.memory.buffer;
      colOut.set(new Float32Array(mem, cPtr, bh * width * 4), s4);
      albOut.set(new Float32Array(mem, aPtr, bh * width * 4), s4);
      nrmOut.set(new Float32Array(mem, nPtr, bh * width * 4), s4);
    } finally {
      this.x.rk_free(cPtr, b4);
      this.x.rk_free(aPtr, b4);
      this.x.rk_free(nPtr, b4);
    }
  }

  /** Parallel worker helper: Spatial 3x3 variance boost for low-sample renders (`spp < 2.5`) on band [y0..y1). */
  denoiseVarianceBoostBand(colIn, nrm, colOut, width, height, y0, y1) {
    if (typeof this.x.rk_denoise_variance_boost_rows !== 'function') {
      colOut.subarray(y0 * width * 4, y1 * width * 4).set(colIn.subarray(y0 * width * 4, y1 * width * 4));
      return;
    }
    const by0 = Math.max(0, y0 - 1);
    const by1 = Math.min(height, y1 + 1);
    const bh = by1 - by0;
    if (bh <= 0) return;
    const bs4 = by0 * width * 4, be4 = by1 * width * 4;
    const b4 = bh * width * 4 * 4;
    const outPtr = this.x.rk_alloc(b4);
    try {
      this._with([colIn.subarray(bs4, be4), nrm.subarray(bs4, be4)], ([ciP, nrP]) => {
        this.x.rk_denoise_variance_boost_rows(ciP, nrP, outPtr, width, bh, y0 - by0, y1 - by0);
      });
      const mem = this.x.memory.buffer;
      const localOff = (y0 - by0) * width * 4;
      const outSlice = new Float32Array(mem, outPtr, bh * width * 4).subarray(localOff, localOff + (y1 - y0) * width * 4);
      colOut.set(outSlice, y0 * width * 4);
    } finally {
      this.x.rk_free(outPtr, b4);
    }
  }

  /** Parallel worker helper: Horizontal or vertical 5-tap à-trous pass on band [y0..y1) with minimal halo. */
  denoiseStepBand(colIn, alb, nrm, colOut, width, height, y0, y1, step, passScaleInv2, vertical) {
    const halo = vertical ? step * 2 : 0;
    const by0 = Math.max(0, y0 - halo);
    const by1 = Math.min(height, y1 + halo);
    const bh = by1 - by0;
    if (bh <= 0) return;
    const bs4 = by0 * width * 4, be4 = by1 * width * 4;
    const b4 = bh * width * 4 * 4;
    const outPtr = this.x.rk_alloc(b4);
    try {
      this._with([colIn.subarray(bs4, be4), alb.subarray(bs4, be4), nrm.subarray(bs4, be4)], ([ciP, alP, nrP]) => {
        this.x.rk_denoise_step_rows(ciP, alP, nrP, outPtr, width, bh, y0 - by0, y1 - by0, step, passScaleInv2, vertical ? 1 : 0);
      });
      const mem = this.x.memory.buffer;
      const localOff = (y0 - by0) * width * 4;
      const outSlice = new Float32Array(mem, outPtr, bh * width * 4).subarray(localOff, localOff + (y1 - y0) * width * 4);
      colOut.set(outSlice, y0 * width * 4);
    } finally {
      this.x.rk_free(outPtr, b4);
    }
  }

  /** Parallel worker helper: Remodulate denoised illumination by albedo on band [y0..y1). */
  denoiseRemodBand(col, alb, nrm, meanOut, width, height, y0, y1) {
    const bh = y1 - y0;
    if (bh <= 0) return;
    const s4 = y0 * width * 4, e4 = y1 * width * 4;
    const b4 = bh * width * 4 * 4;
    const outPtr = this.x.rk_alloc(b4);
    try {
      this._with([col.subarray(s4, e4), alb.subarray(s4, e4), nrm.subarray(s4, e4)], ([cP, aP, nP]) => {
        this.x.rk_denoise_remod_rows(cP, aP, nP, outPtr, width, bh, 0, bh);
      });
      meanOut.set(new Float32Array(this.x.memory.buffer, outPtr, bh * width * 4), s4);
    } finally {
      this.x.rk_free(outPtr, b4);
    }
  }

  /** Parallel worker helper: Motion-vector temporal reprojection on band [y0..y1). */
  temporalReprojectBand(curMean, curAov, prevMean, prevAov, outMean, width, height, y0, y1, curSpp, prevSpp, blend) {
    const n = width * height;
    const outPtr = this.x.rk_alloc(n * 16);
    try {
      this._with([curMean, curAov, prevMean, prevAov], ([cmP, caP, pmP, paP]) => {
        this.x.rk_temporal_reproject_rows(cmP, caP, pmP, paP, outPtr, width, height, y0, y1, curSpp, prevSpp, blend);
      });
      const s4 = y0 * width * 4;
      const len4 = (y1 - y0) * width * 4;
      outMean.set(new Float32Array(this.x.memory.buffer, outPtr, n * 4).subarray(s4, s4 + len4), s4);
    } finally {
      this.x.rk_free(outPtr, n * 16);
    }
  }

  /** Parallel worker helper: LUT AgX/ACES/Neutral/Linear tonemap on band [y0..y1). */
  tonemapBand(srcMean, outRgba, width, height, y0, y1, exposure, tonemap, tonemapLook = 'base') {
    const bh = y1 - y0;
    if (bh <= 0) return;
    const s4 = y0 * width * 4, e4 = y1 * width * 4;
    const outBytes = bh * width * 4;
    const outPtr = this.x.rk_alloc(outBytes);
    try {
      this._with([srcMean.subarray(s4, e4)], ([sP]) => {
        this.x.rk_tonemap_rows(sP, outPtr, width, bh, 0, bh, exposure, encodeTonemapMode(tonemap, tonemapLook));
      });
      outRgba.set(new Uint8ClampedArray(this.x.memory.buffer, outPtr, outBytes), s4);
    } finally {
      this.x.rk_free(outPtr, outBytes);
    }
  }

  /** Bakes rows [y0,y1) of target mesh against loaded BVH scene. Returns { y0, y1, rgba, cov }. */
  bakeRows({ pos, nrm = null, uv, ntri, width, height, y0, y1, mode = 0, samples = 32, maxDist = 0, cageOffset = 0, boundsLo = null, boundsHi = null }) {
    const rows = Math.max(0, y1 - y0);
    const outBytes = rows * width * 4;
    const covBytes = rows * width;
    const oPtr = this.x.rk_alloc(Math.max(4, outBytes));
    const cPtr = this.x.rk_alloc(Math.max(4, covBytes));
    try {
      const rc = this._with([pos, nrm, uv, boundsLo, boundsHi], ([pp, np, up, bl, bh]) =>
        this.x.rk_bake_rows(pp, np, up, ntri, width, height, y0, y1, oPtr, cPtr, mode, samples, maxDist, cageOffset, bl, bh));
      if (rc !== 0) throw new Error('Rust kernel has no scene loaded for bake.');
      const mem = this.x.memory.buffer;
      return {
        y0, y1,
        rgba: new Uint8Array(mem, oPtr, outBytes).slice(),
        cov: new Uint8Array(mem, cPtr, covBytes).slice(),
      };
    } finally {
      this.x.rk_free(oPtr, Math.max(4, outBytes));
      this.x.rk_free(cPtr, Math.max(4, covBytes));
    }
  }

  /** Dilates baked UV islands outward by `margin` pixels in-place. */
  dilateBakeMargin(rgba, cov, width, height, margin = 4) {
    if (!margin || width <= 0 || height <= 0) return rgba;
    const oPtr = this._put(rgba);
    const cPtr = this._put(cov);
    try {
      this.x.rk_bake_dilate(oPtr, cPtr, width, height, margin);
      const mem = this.x.memory.buffer;
      rgba.set(new Uint8Array(mem, oPtr, width * height * 4));
      cov.set(new Uint8Array(mem, cPtr, width * height));
      return rgba;
    } finally {
      this.x.rk_free(oPtr, rgba.byteLength);
      this.x.rk_free(cPtr, cov.byteLength);
    }
  }

  /** Composites RGBA8 `src` over `dst` in-place via Rust WASM (`paint_ops::composite_layer`). */
  paintCompositeLayer(dst, src, mask, nPixels, opacity = 1.0, blendMode = 'normal') {
    if (typeof this.x.rk_paint_composite_layer !== 'function') return false;
    const modeCode = typeof blendMode === 'number' ? blendMode : (PAINT_BLEND_MODE[blendMode] ?? -1);
    if (modeCode < 0 || !Number.isFinite(opacity) || opacity < 0 || opacity > 1 || nPixels <= 0) return false;
    const byteLen = nPixels * 4;
    if (!dst || !src || dst.byteLength < byteLen || src.byteLength < byteLen) return false;
    if (mask && mask.byteLength < nPixels) return false;
    let dPtr = 0;
    let sPtr = 0;
    let mPtr = 0;
    try {
      dPtr = this._put(dst.byteLength === byteLen ? dst : new Uint8Array(dst.buffer, dst.byteOffset, byteLen));
      sPtr = this._put(src.byteLength === byteLen ? src : new Uint8Array(src.buffer, src.byteOffset, byteLen));
      mPtr = mask ? this._put(mask.byteLength === nPixels ? mask : new Uint8Array(mask.buffer, mask.byteOffset, nPixels)) : 0;
      if (!dPtr || !sPtr || (mask && !mPtr)) return false;
      const rc = this.x.rk_paint_composite_layer(dPtr, sPtr, mPtr, nPixels, opacity, modeCode);
      if (rc !== 0) return false;
      dst.set(new Uint8Array(this.x.memory.buffer, dPtr, byteLen));
      return true;
    } finally {
      if (mPtr) this.x.rk_free(mPtr, nPixels);
      if (sPtr) this.x.rk_free(sPtr, byteLen);
      if (dPtr) this.x.rk_free(dPtr, byteLen);
    }
  }

  /** Rasterizes an anti-aliased capsule brush stroke directly onto `dst` RGBA8 via Rust WASM. */
  paintStrokeCapsule(dst, width, height, { x0, y0, x1, y1, radius, hardness = 0.5, rgba = [255, 255, 255, 255], opacity = 1.0, erase = false } = {}) {
    if (typeof this.x.rk_paint_stroke_capsule !== 'function') return null;
    const byteLen = width * height * 4;
    if (!dst || width <= 0 || height <= 0 || dst.byteLength < byteLen) return null;
    const r = Math.max(0, Math.min(255, rgba[0] | 0));
    const g = Math.max(0, Math.min(255, rgba[1] | 0));
    const b = Math.max(0, Math.min(255, rgba[2] | 0));
    const a = Math.max(0, Math.min(255, (rgba[3] ?? 255) | 0));
    const packed = ((a & 0xff) << 24) | ((b & 0xff) << 16) | ((g & 0xff) << 8) | (r & 0xff);
    let dPtr = 0;
    try {
      dPtr = this._put(dst.byteLength === byteLen ? dst : new Uint8Array(dst.buffer, dst.byteOffset, byteLen));
      if (!dPtr) return null;
      const touched = this.x.rk_paint_stroke_capsule(dPtr, width, height, x0, y0, x1, y1, radius, hardness, packed >>> 0, opacity, erase ? 1 : 0);
      if (touched < 0) return null;
      dst.set(new Uint8Array(this.x.memory.buffer, dPtr, byteLen));
      return touched;
    } finally {
      if (dPtr) this.x.rk_free(dPtr, byteLen);
    }
  }

  /** Converts grayscale/RGBA8 height buffer to tangent-space Normal Map RGBA8 via Rust Scharr 3x3. */
  paintHeightToNormal(heightRgba, width, height, strength = 2.0, invertY = false) {
    if (typeof this.x.rk_paint_height_to_normal !== 'function') return null;
    const byteLen = width * height * 4;
    if (!heightRgba || width <= 0 || height <= 0 || heightRgba.byteLength < byteLen || !Number.isFinite(strength) || strength < 0) return null;
    let hPtr = 0;
    let oPtr = 0;
    try {
      hPtr = this._put(heightRgba.byteLength === byteLen ? heightRgba : new Uint8Array(heightRgba.buffer, heightRgba.byteOffset, byteLen));
      oPtr = this.x.rk_alloc(byteLen);
      if (!hPtr || !oPtr) return null;
      const rc = this.x.rk_paint_height_to_normal(hPtr, oPtr, width, height, strength, invertY ? 1 : 0);
      if (rc !== 0) return null;
      return new Uint8ClampedArray(this.x.memory.buffer, oPtr, byteLen).slice();
    } finally {
      if (oPtr) this.x.rk_free(oPtr, byteLen);
      if (hPtr) this.x.rk_free(hPtr, byteLen);
    }
  }

  /** Evaluates compiled ShaderGraph bytecode across UV grid rows [y0, y1) inside Rust `node_vm`. */
  evalShaderGridRows(ops, consts, width, height, y0, y1) {
    if (typeof this.x.rk_eval_shader_grid !== 'function') return null;
    const yEnd = Math.min(height, y1);
    const rows = yEnd - y0;
    if (rows <= 0 || width <= 0 || height <= 0 || !ops || ops.length < 8) return null;
    const nPix = rows * width;
    const nBytes = nPix * 4;
    const nEmitBytes = nPix * 3 * 4;
    const opsArr = ops instanceof Uint32Array ? ops : new Uint32Array(ops);
    const constsArr = consts instanceof Float32Array ? consts : new Float32Array(consts || []);
    let opsPtr = 0;
    let constsPtr = 0;
    let basePtr = 0;
    let roughPtr = 0;
    let metalPtr = 0;
    let emitPtr = 0;
    let normPtr = 0;
    let metaPtr = 0;
    try {
      opsPtr = this._put(opsArr);
      constsPtr = constsArr.length ? this._put(constsArr) : 0;
      basePtr = this.x.rk_alloc(nBytes);
      roughPtr = this.x.rk_alloc(nBytes);
      metalPtr = this.x.rk_alloc(nBytes);
      emitPtr = this.x.rk_alloc(nEmitBytes);
      normPtr = this.x.rk_alloc(nBytes);
      metaPtr = this.x.rk_alloc(16);
      if (!opsPtr || (constsArr.length && !constsPtr) || !basePtr || !roughPtr || !metalPtr || !emitPtr || !normPtr || !metaPtr) return null;
      const rc = this.x.rk_eval_shader_grid(
        opsPtr, opsArr.length, constsPtr, constsArr.length,
        width, height, y0, yEnd,
        basePtr, roughPtr, metalPtr, emitPtr, normPtr, metaPtr,
      );
      if (rc !== 0) return null;
      const mem = this.x.memory.buffer;
      const metaU32 = new Uint32Array(mem, metaPtr, 4);
      const maxEmitView = new Float32Array(new Uint32Array([metaU32[3]]).buffer);
      return {
        y0,
        y1: yEnd,
        baseRgba: new Uint8Array(mem, basePtr, nBytes).slice(),
        roughRgba: new Uint8Array(mem, roughPtr, nBytes).slice(),
        metalRgba: new Uint8Array(mem, metalPtr, nBytes).slice(),
        emitF32: new Float32Array(mem, emitPtr, nPix * 3).slice(),
        normalRgba: new Uint8Array(mem, normPtr, nBytes).slice(),
        hasAlpha: metaU32[0] !== 0,
        hasEmissive: metaU32[1] !== 0,
        hasNormal: metaU32[2] !== 0,
        maxEmit: maxEmitView[0] || 0,
      };
    } finally {
      if (metaPtr) this.x.rk_free(metaPtr, 16);
      if (normPtr) this.x.rk_free(normPtr, nBytes);
      if (emitPtr) this.x.rk_free(emitPtr, nEmitBytes);
      if (metalPtr) this.x.rk_free(metalPtr, nBytes);
      if (roughPtr) this.x.rk_free(roughPtr, nBytes);
      if (basePtr) this.x.rk_free(basePtr, nBytes);
      if (constsPtr) this.x.rk_free(constsPtr, constsArr.byteLength);
      if (opsPtr) this.x.rk_free(opsPtr, opsArr.byteLength);
    }
  }

  // ─── Stage 2 Zero-Copy Unified Scene ABI ───

  get hasSceneAbi() {
    return typeof this.x.rk_abi_begin === 'function' && typeof this.x.rk_abi_commit === 'function';
  }

  get wasmLinearMemoryBytes() {
    return this.x.memory?.buffer?.byteLength || 0;
  }

  pinAbi(minBytes = 48 * 1024 * 1024) {
    if (typeof this.x.rk_abi_pin === 'function') {
      return this.x.rk_abi_pin(minBytes >>> 0);
    }
    return 0;
  }

  beginAbi(worldTriHint = 0, instHint = 0) {
    return this.x.rk_abi_begin(worldTriHint >>> 0, instHint >>> 0);
  }

  setAbiWorldSig(sigLo32 = 0, sigHi32 = 0) {
    if (typeof this.x.rk_abi_set_world_sig === 'function') {
      this.x.rk_abi_set_world_sig(sigLo32 >>> 0, sigHi32 >>> 0);
    }
  }

  clearAbiBlasCache() {
    if (typeof this.x.rk_abi_clear_blas_cache === 'function') {
      this.x.rk_abi_clear_blas_cache();
    }
  }

  findAbiBlas(keyLo64, keyHi64) {
    return this.x.rk_abi_find_blas(BigInt.asUintN(64, BigInt(keyLo64)), BigInt.asUintN(64, BigInt(keyHi64)));
  }

  allocAbiScratch(posLen = 0, nrmLen = 0, uvLen = 0, uv1Len = 0, colLen = 0, idxLen = 0) {
    this.x.rk_abi_alloc_scratch(
      posLen >>> 0,
      nrmLen >>> 0,
      uvLen >>> 0,
      uv1Len >>> 0,
      colLen >>> 0,
      idxLen >>> 0
    );
    const buf = this.x.memory.buffer;
    return {
      pos: posLen > 0 ? new Float32Array(buf, this.x.rk_abi_scratch_pos_ptr(), posLen) : null,
      nrm: nrmLen > 0 ? new Float32Array(buf, this.x.rk_abi_scratch_nrm_ptr(), nrmLen) : null,
      uv: uvLen > 0 ? new Float32Array(buf, this.x.rk_abi_scratch_uv_ptr(), uvLen) : null,
      uv1: uv1Len > 0 ? new Float32Array(buf, this.x.rk_abi_scratch_uv1_ptr(), uv1Len) : null,
      col: colLen > 0 ? new Float32Array(buf, this.x.rk_abi_scratch_col_ptr(), colLen) : null,
      idx: idxLen > 0 ? new Uint32Array(buf, this.x.rk_abi_scratch_idx_ptr(), idxLen) : null,
    };
  }

  getAbiMatScratchView(len) {
    const ptr = this.x.rk_abi_scratch_mat_ptr(len >>> 0);
    return new Float32Array(this.x.memory.buffer, ptr, len >>> 0);
  }

  pushAbiBlasFromScratch(keyLo64, keyHi64, { hasNrm, hasUv, hasUv1, colStride, hasIdx, groupsU32 }) {
    const grpPtr = this._put(groupsU32);
    try {
      return this.x.rk_abi_push_blas_from_scratch(
        BigInt.asUintN(64, BigInt(keyLo64)),
        BigInt.asUintN(64, BigInt(keyHi64)),
        hasNrm ? 1 : 0,
        hasUv ? 1 : 0,
        hasUv1 ? 1 : 0,
        colStride >>> 0,
        hasIdx ? 1 : 0,
        grpPtr,
        Math.floor(groupsU32.length / 5)
      );
    } finally {
      this.x.rk_free(grpPtr, groupsU32.byteLength);
    }
  }

  pushAbiWorldFromScratch({ hasNrm, hasUv, hasUv1, colStride, hasIdx, triStart, triCount, matId, flat, useVcol, m16 }) {
    const mPtr = this.x.rk_abi_scratch_mat_ptr(16);
    new Float32Array(this.x.memory.buffer, mPtr, 16).set(m16);
    return this.x.rk_abi_push_world_from_scratch(
      hasNrm ? 1 : 0,
      hasUv ? 1 : 0,
      hasUv1 ? 1 : 0,
      colStride >>> 0,
      hasIdx ? 1 : 0,
      triStart >>> 0,
      triCount >>> 0,
      matId >>> 0,
      flat ? 1 : 0,
      useVcol ? 1 : 0,
      mPtr
    );
  }

  pushAbiWorldPretransformed({ triCount, hasNrm, hasUv, hasUv1, colStride, matId, flat, useVcol }) {
    return this.x.rk_abi_push_world_pretransformed(
      triCount >>> 0,
      hasNrm ? 1 : 0,
      hasUv ? 1 : 0,
      hasUv1 ? 1 : 0,
      colStride >>> 0,
      matId >>> 0,
      flat ? 1 : 0,
      useVcol ? 1 : 0
    );
  }

  pushAbiWorldInstancedFromScratch({
    hasNrm, hasUv, hasUv1, colStride, hasIdx, triStart, triCount, matId, flat, useVcol, worldM16, instMatrices, instCount,
  }) {
    const needed = instCount * 16 + 16;
    const matPtr = this.x.rk_abi_scratch_mat_ptr(needed);
    const view = new Float32Array(this.x.memory.buffer, matPtr, needed);
    view.set(instMatrices.subarray(0, instCount * 16), 0);
    const wmPtr = matPtr + instCount * 16 * 4;
    view.set(worldM16, instCount * 16);
    return this.x.rk_abi_push_world_instanced_from_scratch(
      hasNrm ? 1 : 0,
      hasUv ? 1 : 0,
      hasUv1 ? 1 : 0,
      colStride >>> 0,
      hasIdx ? 1 : 0,
      triStart >>> 0,
      triCount >>> 0,
      matId >>> 0,
      flat ? 1 : 0,
      useVcol ? 1 : 0,
      wmPtr,
      instCount * 16,
      instCount >>> 0
    );
  }

  pushAbiInstance(blasIdx, m16, prevM16 = null, matOverride = -1, tint = [1, 1, 1]) {
    const matPtr = this.x.rk_abi_scratch_mat_ptr(32);
    const view = new Float32Array(this.x.memory.buffer, matPtr, 32);
    view.set(m16, 0);
    if (prevM16) view.set(prevM16, 16);
    return this.x.rk_abi_push_instance(
      blasIdx >>> 0,
      matPtr,
      prevM16 ? (matPtr + 64) : 0,
      prevM16 ? 1 : 0,
      matOverride | 0,
      tint[0] ?? 1,
      tint[1] ?? 1,
      tint[2] ?? 1
    );
  }

  setAbiMaterialsAndLights(matsF32, lightsF32) {
    const nmat = matsF32?.length ? Math.floor(matsF32.length / MAT_STRIDE) : 0;
    const nlight = lightsF32?.length ? Math.floor(lightsF32.length / LIGHT_STRIDE) : 0;
    this._with([matsF32, lightsF32], ([mp, lp]) => {
      this.x.rk_abi_set_materials(mp, nmat);
      this.x.rk_abi_set_lights(lp, nlight);
    });
  }

  commitAbi({ useTlas = true, shutter = 0, maxLightTexDim = 2048, buildCpuScene = false } = {}) {
    const rc = this.x.rk_abi_commit(
      useTlas ? 1 : 0,
      shutter,
      maxLightTexDim >>> 0,
      buildCpuScene ? 1 : 0
    );
    if (buildCpuScene) {
      this.sceneLoaded = true;
      this.triCount = this.x.rk_bvh_tri_count?.() || 0;
    }
    return rc;
  }

  /**
   * Returns live zero-copy views on WASM linear memory (valid until the next WASM allocation/growth).
   * Pass `{ zeroCopy: false }` if caller retains views across subsequent WASM calls.
   */
  getAbiGpuViews({ zeroCopy = true } = {}) {
    const buf = this.x.memory.buffer;
    const wrap = (ViewCtor, ptrFn, lenFn) => {
      const len = lenFn();
      if (!len) return new ViewCtor(0);
      const ptr = ptrFn();
      const view = new ViewCtor(buf, ptr, len);
      return zeroCopy ? view : view.slice();
    };
    const sumView = new Float32Array(buf, this.x.rk_abi_summary_ptr(), 16);
    const gpuNodesU32 = wrap(Uint32Array, () => this.x.rk_abi_gpu_nodes_ptr(), () => this.x.rk_abi_gpu_nodes_len());
    const gpuGeomF32 = wrap(Float32Array, () => this.x.rk_abi_gpu_geom_ptr(), () => this.x.rk_abi_gpu_geom_len());
    const gpuAttrF32 = wrap(Float32Array, () => this.x.rk_abi_gpu_attr_ptr(), () => this.x.rk_abi_gpu_attr_len());
    const instTexF32 = wrap(Float32Array, () => this.x.rk_abi_inst_tex_ptr(), () => this.x.rk_abi_inst_tex_len());
    const lightBvhF32 = wrap(Float32Array, () => this.x.rk_abi_light_bvh_ptr(), () => this.x.rk_abi_light_bvh_len());
    const emTriIndices = wrap(Uint32Array, () => this.x.rk_abi_em_tri_indices_ptr(), () => this.x.rk_abi_em_tri_indices_len());
    const prevLen = this.x.rk_abi_prev_tris_len();
    const prevGeomF32 = prevLen > 0
      ? (() => {
          const v = new Float32Array(buf, this.x.rk_abi_prev_tris_ptr(), prevLen);
          return zeroCopy ? v : v.slice();
        })()
      : null;

    return {
      gpuNodesU32,
      gpuNodeCount: sumView[0] | 0,
      tlasNodeCount: sumView[1] | 0,
      bvh2NodeCount: sumView[2] | 0,
      gpuTriCount: sumView[3] | 0,
      worldTriCount: this.x.rk_abi_world_tri_count(),
      rootMin: [sumView[4], sumView[5], sumView[6]],
      rootMax: [sumView[7], sumView[8], sumView[9]],
      gpuGeomF32,
      gpuAttrF32,
      instTexF32,
      instTexW: this.x.rk_abi_inst_tex_w(),
      instTexH: this.x.rk_abi_inst_tex_h(),
      instPerRow: this.x.rk_abi_inst_per_row(),
      instanceCount: this.x.rk_abi_instance_count(),
      hasTlas: this.x.rk_abi_has_tlas() === 1,
      lightBvh: {
        texData: lightBvhF32,
        texW: this.x.rk_abi_light_bvh_w(),
        texH: this.x.rk_abi_light_bvh_h(),
        emCount: this.x.rk_abi_em_count(),
        emTriIndices,
        analyticLocalCount: sumView[10] | 0,
        distantCount: sumView[11] | 0,
        analyticNodeCount: sumView[12] | 0,
        emissiveNodeCount: sumView[13] | 0,
        totalTexels: sumView[14] | 0,
      },
      prevGeomF32,
      linearBytes: sumView[15] | 0,
      wasmMemoryBytes: buf.byteLength,
    };
  }

  buildCwbvh8FromBounds(boundsMin, boundsMax, count, maxLeaf = 4) {
    const nodeCount = this._with([boundsMin, boundsMax], ([b0, b1]) =>
      this.x.rk_abi_build_bvh2_cwbvh8(b0, b1, count >>> 0, maxLeaf >>> 0)
    );
    const buf = this.x.memory.buffer;
    const sumView = new Float32Array(buf, this.x.rk_abi_summary_ptr(), 16);
    const len = this.x.rk_abi_gpu_nodes_len();
    const nodesU32 = len > 0 ? new Uint32Array(buf, this.x.rk_abi_gpu_nodes_ptr(), len).slice() : new Uint32Array(0);
    return {
      nodesU32,
      nodeCount,
      bvh2NodeCount: sumView[2] | 0,
      rootMin: [sumView[4], sumView[5], sumView[6]],
      rootMax: [sumView[7], sumView[8], sumView[9]],
    };
  }

  collapseBvh2ToCwbvh(bvh2NodesF32, bvh2NodeCount) {
    const nodeCount = this._with([bvh2NodesF32], ([p]) =>
      this.x.rk_abi_collapse_bvh2(p, bvh2NodeCount >>> 0)
    );
    const buf = this.x.memory.buffer;
    const len = this.x.rk_abi_gpu_nodes_len();
    const nodesU32 = len > 0 ? new Uint32Array(buf, this.x.rk_abi_gpu_nodes_ptr(), len).slice() : new Uint32Array(0);
    return { nodesU32, nodeCount, bvh2NodeCount };
  }

  buildLightBvhRaw({ lightsF32 = null, emCdfF32 = null, emCount = 0, triGeomF32 = null, triAttrF32 = null, prevGeomF32 = null, worldTriCount = 0, maxTexDim = 2048 }) {
    const nlight = lightsF32?.length ? Math.floor(lightsF32.length / LIGHT_STRIDE) : 0;
    this._with([lightsF32, emCdfF32, triGeomF32, triAttrF32, prevGeomF32], ([lp, ep, gp, ap, pp]) => {
      this.x.rk_abi_build_light_bvh_raw(
        lp,
        nlight,
        ep,
        emCount >>> 0,
        gp,
        ap,
        pp,
        worldTriCount >>> 0,
        maxTexDim >>> 0
      );
    });
    const buf = this.x.memory.buffer;
    const sumView = new Float32Array(buf, this.x.rk_abi_summary_ptr(), 16);
    const lLen = this.x.rk_abi_light_bvh_len();
    const eLen = this.x.rk_abi_em_tri_indices_len();
    return {
      texData: lLen > 0 ? new Float32Array(buf, this.x.rk_abi_light_bvh_ptr(), lLen).slice() : new Float32Array(0),
      texW: this.x.rk_abi_light_bvh_w(),
      texH: this.x.rk_abi_light_bvh_h(),
      emCount: this.x.rk_abi_em_count(),
      emTriIndices: eLen > 0 ? new Uint32Array(buf, this.x.rk_abi_em_tri_indices_ptr(), eLen).slice() : new Uint32Array(0),
      analyticLocalCount: sumView[10] | 0,
      distantCount: sumView[11] | 0,
      analyticNodeCount: sumView[12] | 0,
      emissiveNodeCount: sumView[13] | 0,
      totalTexels: sumView[14] | 0,
    };
  }

  dispose() {
    this.sceneLoaded = false;
    this.triCount = 0;
    this._sceneContentKey = null;
    this._refitSig = null;
    this._tlasActive = false;
    this._tlasInstCount = 0;
    this.x = null;
    this.instance = null;
  }
}

/** Splits [0,height) into `count` chunks of whole rows. */
export function splitRows(height, count) {
  const per = Math.max(1, Math.ceil(height / Math.max(1, count)));
  const out = [];
  for (let y = 0; y < height; y += per) out.push([y, Math.min(height, y + per)]);
  return out;
}

export function canUseSharedArrayBuffer() {
  return typeof SharedArrayBuffer !== 'undefined' && typeof crossOriginIsolated !== 'undefined' && crossOriginIsolated === true;
}

function defaultThreadCount() {
  return Math.max(1, Math.min(8, globalThis.navigator?.hardwareConcurrency || 4));
}

function workerSceneBytes(packed) {
  const triangles = packed.tlas?.uniqueTriCount ?? packed.triCount ?? 0;
  const textureBytes = packed.textures?.data?.byteLength || 0;
  // Staging, CPU attributes, BVH and worker input, plus two RGBA8 copies.
  return triangles * 512 + 2 * textureBytes;
}

// Shared frame buffers do not share geometry or textures. Each worker holds
// its own packed arrays and WASM heap. Reserve room for the live editor and OS.
export function renderWorkerCount(packed, requested, deviceGiB = globalThis.navigator?.deviceMemory) {
  const workerBytes = workerSceneBytes(packed);
  const budget = (deviceGiB || 4) * (1024 ** 3) / 3;
  const available = requested > 0 ? Math.min(8, Math.floor(requested)) : defaultThreadCount();
  return Math.max(1, Math.min(available, Math.floor(budget / Math.max(1, workerBytes))));
}

// Only these buffers are created by the CPU packer. Never detach a scene
// attribute, an environment source or a shader graph owned by the editor.
function packedTransfers(packed) {
  const buffers = new Set();
  function add(view) {
    if (view?.byteLength && view.buffer instanceof ArrayBuffer) buffers.add(view.buffer);
  }
  add(packed.textures?.data);
  for (const mesh of [packed, ...(packed.tlas?.blasList ?? [])]) {
    add(mesh.pos); add(mesh.nrm); add(mesh.uvs); add(mesh.uv1s); add(mesh.vcols); add(mesh.matIds);
  }
  return [...buffers];
}

export class RenderPool {
  constructor(size = defaultThreadCount()) {
    this.size = size;
    this.workers = [];
    this._lastSignature = null;
    this._lastTriCount = 0;
    this._sab = null;
  }

  static supported() { return typeof Worker !== 'undefined'; }

  async ensureSharedFrame(width, height) {
    if (!canUseSharedArrayBuffer() || !this.workers.length) return null;
    if (this._sab && this._sab.width === width && this._sab.height === height) {
      return this._sab;
    }
    const n = width * height;
    const sab = {
      width,
      height,
      accum: new SharedArrayBuffer(n * 16),
      aov: new SharedArrayBuffer(n * AOV_STRIDE * 4),
      col: new SharedArrayBuffer(n * 16),
      tmp: new SharedArrayBuffer(n * 16),
      alb: new SharedArrayBuffer(n * 16),
      nrm: new SharedArrayBuffer(n * 16),
      meanA: new SharedArrayBuffer(n * 16),
      meanB: new SharedArrayBuffer(n * 16),
      prevAov: new SharedArrayBuffer(n * AOV_STRIDE * 4),
      rgba: new SharedArrayBuffer(n * 4),
    };
    await Promise.all(this.workers.map((w) => new Promise((resolve, reject) => {
      w.onmessage = (e) => (e.data.ok ? resolve() : reject(new Error(e.data.error)));
      w.postMessage({ type: 'attach-sab', sab });
    })));
    this._sab = sab;
    return sab;
  }

  async _createWorker(wasmBytes, packed, opts = {}) {
    const { timeoutMs = 30000, signal = null } = opts;
    const copy = (b) => (b instanceof ArrayBuffer ? b.slice(0) : b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength));
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(new DOMException('Render worker init cancelled', 'AbortError'));
        return;
      }
      const w = new Worker(new URL('./rust-render-worker.js', import.meta.url), { type: 'module' });
      let settled = false;
      let timer = null;
      const cleanup = () => {
        if (timer !== null) { clearTimeout(timer); timer = null; }
        if (signal) signal.removeEventListener('abort', onAbort);
        w.onmessage = null;
        w.onerror = null;
        w.onmessageerror = null;
      };
      const fail = (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        try { w.terminate(); } catch (_) {}
        reject(err instanceof Error ? err : new Error(String(err)));
      };
      const onAbort = () => fail(new DOMException('Render worker init cancelled', 'AbortError'));
      if (signal) signal.addEventListener('abort', onAbort, { once: true });
      const arm = (phase, ms) => {
        if (timer !== null) clearTimeout(timer);
        timer = setTimeout(() => fail(new Error(`Render worker ${phase} timed out (${ms}ms)`)), ms);
      };
      if (timeoutMs > 0) arm('init', timeoutMs);
      let building = false;
      w.onmessage = (e) => {
        if (settled) return;
        if (e.data?.phase === 'kernel-ready') {
          if (building) return;
          building = true;
          // Do not transfer a large payload until the worker has loaded WASM.
          // Allow 1 s per 16 MiB of estimated working memory. Respect explicit
          // caller deadlines across both phases, including timeoutMs = 0.
          if (opts.timeoutMs === undefined) {
            const seconds = Math.ceil(workerSceneBytes(packed) / (16 * 1024 ** 2));
            arm('scene build', Math.min(120, Math.max(30, seconds)) * 1000);
          }
          try {
            const transfer = opts.consumePacked && this.size === 1 ? packedTransfers(packed) : [];
            w.postMessage({ type: 'load', packed }, transfer);
          } catch (err) { fail(err); }
          return;
        }
        if (building && e.data?.ok) {
          settled = true;
          cleanup();
          resolve(w);
        } else {
          fail(new Error(e.data?.error || 'Render worker init failed'));
        }
      };
      w.onerror = (e) => fail(new Error(e.message || 'Render worker error'));
      w.onmessageerror = () => fail(new Error('Render worker init message deserialization error'));
      try {
        w.postMessage({ type: 'init', wasm: copy(wasmBytes) });
      } catch (err) { fail(err); }
    });
  }

  async init(wasmBytes, packed, opts = {}) {
    const signature = computePackedContentKey(packed);
    const results = await Promise.allSettled(
      Array.from({ length: this.size }, () => this._createWorker(wasmBytes, packed, opts))
    );
    const created = [];
    let firstErr = null;
    for (const r of results) {
      if (r.status === 'fulfilled') created.push(r.value);
      else if (!firstErr) firstErr = r.reason;
    }
    if (firstErr) {
      for (const w of created) {
        try { w.terminate(); } catch (_) {}
      }
      this.workers = [];
      this._lastSignature = null;
      this._lastRefitSig = null;
      this._lastTriCount = 0;
      throw firstErr;
    }
    this.workers = created;
    this._lastSignature = signature;
    this._lastRefitSig = typeof packed.refitSig === 'string' ? packed.refitSig : null;
    this._lastTriCount = packed.triCount;
  }

  async updateScene(packed) {
    let canRefit = false;
    if (packed.refitOnly) {
      const nextRefitSig = typeof packed.refitSig === 'string' ? packed.refitSig : null;
      canRefit = Boolean(
        this._lastSignature &&
        packed.triCount === this._lastTriCount &&
        this._lastRefitSig === nextRefitSig
      );
      if (!canRefit) return false;
    } else {
      const sig = computePackedContentKey(packed);
      canRefit = this._lastSignature === sig;
      this._lastSignature = sig;
      this._lastRefitSig = typeof packed.refitSig === 'string' ? packed.refitSig : null;
      this._lastTriCount = packed.triCount;
    }
    const msgType = canRefit ? 'refit' : 'load';
    await Promise.all(this.workers.map((w) => new Promise((resolve, reject) => {
      let settled = false;
      const fail = (err) => { if (!settled) { settled = true; reject(err); } };
      w.onmessage = (e) => { if (!settled) { settled = true; e.data?.ok ? resolve() : reject(new Error(e.data?.error || 'Worker scene update error')); } };
      w.onerror = (e) => fail(new Error(e.message || 'Render worker crashed during scene update'));
      w.onmessageerror = () => fail(new Error('Render worker message deserialization error'));
      w.postMessage({ type: msgType, packed });
    })));
    return true;
  }

  run(tasks, msgType = 'rows', signal = null) {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        this.dispose();
        reject(new DOMException('Render cancelled by user', 'AbortError'));
        return;
      }
      if (!tasks.length) { resolve([]); return; }
      if (!this.workers.length) { reject(new Error('No render workers initialized')); return; }
      const results = new Array(tasks.length);
      let next = 0, done = 0, settled = false;
      const cleanup = () => {
        if (signal) signal.removeEventListener('abort', onAbort);
        for (const w of this.workers) {
          w.onmessage = null; w.onerror = null; w.onmessageerror = null;
        }
      };
      const failOnce = (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err instanceof Error ? err : new Error(String(err)));
      };
      const onAbort = () => {
        if (settled) return;
        settled = true;
        cleanup();
        this.dispose();
        reject(new DOMException('Render cancelled by user', 'AbortError'));
      };
      if (signal) signal.addEventListener('abort', onAbort, { once: true });
      const feed = (worker) => {
        if (settled || next >= tasks.length) return;
        const idx = next++;
        worker.onmessage = (e) => {
          if (settled) return;
          if (!e.data?.ok) return failOnce(new Error(e.data?.error || 'Render worker task failed'));
          results[idx] = e.data.result;
          if (++done === tasks.length) {
            settled = true;
            cleanup();
            resolve(results);
          } else {
            feed(worker);
          }
        };
        worker.onerror = (e) => failOnce(new Error(e.message || 'Render worker error'));
        worker.onmessageerror = () => failOnce(new Error('Render worker message error'));
        worker.postMessage({ type: msgType, params: tasks[idx] });
      };
      this.workers.forEach(feed);
    });
  }

  dispose() {
    this.workers.forEach((w) => { try { w.terminate(); } catch (_) {} });
    this.workers = [];
    this._lastSignature = null;
    this._lastRefitSig = null;
    this._lastTriCount = 0;
    this._sab = null;
  }
}

/**
 * Progressive render. `passSpp` samples per pass; each pass is split into row chunks.
 * Automatically uses zero-copy SharedArrayBuffer parallel denoise/temporal/tonemap across all Web Workers
 * when COOP/COEP cross-origin isolation is active, with seamless fallback to single-thread WASM resolve.
 * @returns {Promise<{rgba:Uint8ClampedArray,width:number,height:number,samples:number,ms:number,threadsUsed:number,sabParallel?:boolean}|null>} null when aborted
 */
export async function renderRust(packed, opts = {}) {
  const {
    width, height, samples = 64, passSpp = 4, maxBounces = 5, clamp = 20, denoise = true,
    denoisePasses = 4, exposure = 1, tonemap = 'agx', tonemapLook = 'base', adaptiveThreshold = 0, seedOffset = 0, temporal = null,
    signal = null, onProgress = null, onPreview = null, threads = 0, wasmSource = null,
    pool: externalPool = null, kernel: externalKernel = null
  } = opts;
  if (!(width > 0 && height > 0)) throw new Error('Invalid render dimensions.');
  if (signal?.aborted) return null;
  const started = Date.now();
  let bytes = externalKernel ? null : await loadKernelBytes(wasmSource);
  let ownedKernel = null;
  let main = externalKernel || null;
  let ownedPool = null;
  const useThreads = threads !== 1 && RenderPool.supported();
  let activePool = externalPool;
  const runPool = (tasks, msgType = 'rows') => activePool.run(tasks, msgType, signal);
  const isAbortErr = (err) => err?.name === 'AbortError' || signal?.aborted;

  if (useThreads) {
    if (activePool && activePool.workers.length > 0) {
      const updated = await activePool.updateScene(packed);
      if (!updated) {
        throw new Error('REFIT_FALLBACK_REQUIRED: Worker pool cannot refit delta payload; repack full scene.');
      }
    } else if (packed.refitOnly) {
      throw new Error('REFIT_FALLBACK_REQUIRED: Cannot initialize RenderPool from a refitOnly delta payload.');
    } else if (activePool) {
      await activePool.init(bytes || (bytes = await loadKernelBytes(wasmSource)), packed, { signal });
    } else {
      ownedPool = new RenderPool(renderWorkerCount(packed, threads));
      // Temporal resolves and caller-owned pools may need the data again.
      try {
        await ownedPool.init(bytes, packed, { signal, consumePacked: opts.consumePacked && !temporal });
      } catch (err) {
        if (isAbortErr(err)) return null;
        throw err;
      }
      activePool = ownedPool;
    }
  } else {
    if (!main) main = ownedKernel = await RenderKernel.create(bytes || (bytes = await loadKernelBytes(wasmSource)));
    if (!main.refitScene(packed)) {
      if (packed.refitOnly) {
        throw new Error('REFIT_FALLBACK_REQUIRED: Kernel cannot refit delta payload; repack full scene.');
      }
      main.loadScene(packed);
    }
  }

  // Ensure adaptive sampling (requires pass spp >= 8) activates whenever total samples >= 16
  const effectivePassSpp = samples >= 16 ? Math.max(8, passSpp) : passSpp;

  // Zero-copy SharedArrayBuffer parallel path (COOP/COEP active + worker pool)
  const sab = activePool ? await activePool.ensureSharedFrame(width, height) : null;
  if (sab) {
    const bands = splitRows(height, activePool.size);
    const useTemporal = Boolean(temporal);
    const curMeanSlot = useTemporal ? ((temporal._sabSlot || 0) & 1) : 0;
    let done = 0, pass = 0;
    try {
      while (done < samples) {
        if (signal?.aborted) return null;
        const spp = Math.min(effectivePassSpp, samples - done);
        const chunks = splitRows(height, activePool.size * 3);
        const tasks = chunks.map(([y0, y1]) => ({
          width, height, y0, y1, spp, seed: seedOffset + 1, sampleOffset: done, maxBounces, clamp, adaptiveThreshold,
          clearFirst: pass === 0,
        }));
        await runPool(tasks, 'rows-sab');
        done += spp;
        pass++;
        onProgress?.(done / samples, done);
        if (onPreview && done < samples && !signal?.aborted) {
          await runPool(
            bands.map(([y0, y1]) => ({ width, height, y0, y1, spp: done, denoise: false, curMeanSlot })),
            'denoise-remod-sab'
          );
          await runPool(
            bands.map(([y0, y1]) => ({
              width, height, y0, y1, spp: done, prevSpp: done,
              useTemporal: false, hasPrev: false, blend: 0,
              exposure, tonemap, tonemapLook, curMeanSlot,
            })),
            'finalize-sab'
          );
          onPreview({
            rgba: new Uint8ClampedArray(sab.rgba).slice(),
            width, height, samples: done, totalSamples: samples,
          });
        }
      }

      if (signal?.aborted) return null;
      if (denoise) {
        await runPool(bands.map(([y0, y1]) => ({ width, height, y0, y1, spp: samples })), 'denoise-prep-sab');
        if (samples < 2.5) {
          await runPool(bands.map(([y0, y1]) => ({ width, height, y0, y1 })), 'denoise-variance-boost-sab');
          new Float32Array(sab.col).set(new Float32Array(sab.tmp));
        }
        let scaleInv2 = 1.0;
        for (let p = 0; p < Math.min(4, denoisePasses); p++) {
          const step = 1 << p;
          await runPool(
            bands.map(([y0, y1]) => ({ width, height, y0, y1, step, passScaleInv2: scaleInv2, vertical: false })),
            'denoise-step-sab'
          );
          await runPool(
            bands.map(([y0, y1]) => ({ width, height, y0, y1, step, passScaleInv2: scaleInv2, vertical: true })),
            'denoise-step-sab'
          );
          scaleInv2 *= 2.8;
        }
      }

      const hasPrev = Boolean(
        useTemporal &&
        temporal._sabReady &&
        temporal._sabWidth === width &&
        temporal._sabHeight === height
      );
      const prevSpp = hasPrev ? (temporal._sabPrevSpp || samples) : samples;

      await runPool(
        bands.map(([y0, y1]) => ({ width, height, y0, y1, spp: samples, denoise, curMeanSlot })),
        'denoise-remod-sab'
      );
      await runPool(
        bands.map(([y0, y1]) => ({
          width, height, y0, y1, spp: samples, prevSpp,
          useTemporal, hasPrev, blend: temporal?.blend ?? 0.75,
          exposure, tonemap, tonemapLook, curMeanSlot,
        })),
        'finalize-sab'
      );
      if (useTemporal) {
        await runPool(
          bands.map(([y0, y1]) => ({ width, y0, y1, hasPrev, curMeanSlot })),
          'commit-temporal-sab'
        );
        temporal._sabReady = true;
        temporal._sabWidth = width;
        temporal._sabHeight = height;
        temporal._sabPrevSpp = samples;
        temporal._sabSlot = curMeanSlot ^ 1;
        temporal.state = { wasmResident: true, sabParallel: true, width, height, prevSpp: samples, prevMean: { length: width * height * 4 } };
      }
      const rgba = new Uint8ClampedArray(sab.rgba).slice();
      return { rgba, width, height, samples, ms: Date.now() - started, threadsUsed:activePool.size, sabParallel: true };
    } catch (err) {
      if (isAbortErr(err)) return null;
      throw err;
    } finally {
      ownedPool?.dispose();
    }
  }

  // Standard fallback path (non-COOP hosts, Node tests, or progressive preview) — lazy-init main kernel only here
  if (!main) {
    main = ownedKernel = await RenderKernel.create(bytes || (bytes = await loadKernelBytes(wasmSource)));
  }
  let resolveTemporal = temporal;
  if (useThreads && temporal) {
    if (!main.refitScene(packed)) {
      if (packed.refitOnly) resolveTemporal = null;
      else main.loadScene(packed);
    }
  }
  const accum = new Float32Array(width * height * 4);
  const aov = new Float32Array(width * height * AOV_STRIDE);
  let done = 0, pass = 0;
  try {
    while (done < samples) {
      if (signal?.aborted) return null;
      const spp = Math.min(effectivePassSpp, samples - done);
      const chunks = splitRows(height, activePool ? activePool.size * 3 : 1);
      const tasks = chunks.map(([y0, y1]) => ({
        width, height, y0, y1, spp, seed: seedOffset + 1, sampleOffset: done, maxBounces, clamp, adaptiveThreshold
      }));
      const parts = activePool ? await runPool(tasks) : tasks.map((t) => main.renderRows(t));
      for (const p of parts) {
        const ao = p.y0 * width * 4, go = p.y0 * width * AOV_STRIDE;
        for (let i = 0; i < p.accum.length; i++) accum[ao + i] += p.accum[i];
        for (let i = 0; i < p.aov.length; i++) aov[go + i] += p.aov[i];
      }
      done += spp;
      pass++;
      onProgress?.(done / samples, done);
      if (onPreview && (done < samples) && (pass === 1 || pass % 2 === 0)) {
        const previewRgba = main.resolve({ accum, aov, width, height, spp: done, denoise: false, exposure, tonemap, tonemapLook });
        onPreview({ rgba: previewRgba, width, height, samples: done });
      }
      if (!activePool) await new Promise((r) => setTimeout(r, 0));
    }
    const rgba = main.resolve({ accum, aov, width, height, spp: samples, denoise, denoisePasses, exposure, tonemap, tonemapLook, temporal: resolveTemporal });
    return { rgba, width, height, samples, ms: Date.now() - started, threadsUsed:activePool?.size ?? 1, sabParallel: false };
  } catch (err) {
    if (isAbortErr(err)) return null;
    throw err;
  } finally {
    ownedPool?.dispose();
    ownedKernel?.dispose();
  }
}

// ─── Shared Stateless RenderKernel Singleton (Paint Ops & Shader Node VM Grid) ───

let _sharedRenderKernel = null;
let _sharedRenderKernelPromise = null;

export async function initSharedRenderKernel(wasmSource = null) {
  if (_sharedRenderKernel) return _sharedRenderKernel;
  if (!_sharedRenderKernelPromise) {
    _sharedRenderKernelPromise = RenderKernel.create(wasmSource)
      .then((k) => {
        _sharedRenderKernel = k;
        return k;
      })
      .catch((err) => {
        _sharedRenderKernelPromise = null;
        throw err;
      });
  }
  return _sharedRenderKernelPromise;
}

export function isSharedRenderKernelReady() {
  return Boolean(_sharedRenderKernel);
}

export function compositePaintLayerInWasm(dst, src, mask, nPixels, opacity = 1.0, blendMode = 'normal') {
  if (!_sharedRenderKernel) return false;
  return _sharedRenderKernel.paintCompositeLayer(dst, src, mask, nPixels, opacity, blendMode);
}

export function strokePaintCapsuleInWasm(dst, width, height, opts) {
  if (!_sharedRenderKernel) return null;
  return _sharedRenderKernel.paintStrokeCapsule(dst, width, height, opts);
}

export function heightToNormalInWasm(heightRgba, width, height, strength = 2.0, invertY = false) {
  if (!_sharedRenderKernel) return null;
  return _sharedRenderKernel.paintHeightToNormal(heightRgba, width, height, strength, invertY);
}

export function evalShaderGridRowsInWasm(ops, consts, width, height, y0, y1) {
  if (!_sharedRenderKernel) return null;
  return _sharedRenderKernel.evalShaderGridRows(ops, consts, width, height, y0, y1);
}

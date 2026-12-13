/**
 * @file mipmap-compute.js
 * @description WebGPU Compute Mipmap Pipeline wrapper (`mipmap-compute.wgsl`).
 * CPU uploads ONLY Mip 0 (`-33%` CPU->GPU bandwidth); GPU builds Mips 1..N with
 * exact sRGB linear box filtering or nearest-neighbor preservation.
 */

export const MIPMAP_MODE_LINEAR = 0;
export const MIPMAP_MODE_SRGB = 1;
export const MIPMAP_MODE_NEAREST = 2;

let _cachedWgslPromise = null;

/**
 * Loads `mipmap-compute.wgsl` universally across Browser (`fetch`), Vite asset bundling, and Node (`fs`).
 */
export async function loadMipmapComputeWgsl() {
  if (_cachedWgslPromise) return _cachedWgslPromise;
  _cachedWgslPromise = (async () => {
    const url = new URL('./mipmap-compute.wgsl', import.meta.url);
    if (typeof process !== 'undefined' && process.versions?.node && url.protocol === 'file:') {
      const fs = await import('node:fs');
      return fs.readFileSync(url, 'utf8');
    }
    const res = await fetch(url.href);
    if (!res.ok) throw new Error(`Failed to fetch mipmap-compute.wgsl: HTTP ${res.status}`);
    return res.text();
  })();
  return _cachedWgslPromise;
}

/**
 * Compiles & caches the `mipmap-compute.wgsl` compute pipeline on `device` / `cacheObj`.
 */
export async function ensureMipmapPipeline(device, cacheObj) {
  if (cacheObj._mipmapPipeline && cacheObj._mipmapBgl) {
    return { pipeline: cacheObj._mipmapPipeline, bgl: cacheObj._mipmapBgl };
  }
  const wgsl = await loadMipmapComputeWgsl();
  const bgl = device.createBindGroupLayout({
    label: 'mipmapComputeBGL',
    entries: [
      { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform', hasDynamicOffset: true } },
      { binding: 1, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'float', viewDimension: '2d' } },
      { binding: 2, visibility: GPUShaderStage.COMPUTE, storageTexture: { access: 'write-only', format: 'rgba8unorm', viewDimension: '2d' } },
    ],
  });
  const mod = device.createShaderModule({ label: 'mipmapComputeWGSL', code: wgsl });
  if (typeof mod.getCompilationInfo === 'function') {
    const info = await mod.getCompilationInfo();
    const errs = info.messages.filter((m) => m.type === 'error');
    if (errs.length) {
      throw new Error(`mipmap-compute.wgsl error: ${errs.map((e) => `${e.lineNum}:${e.message}`).join('; ')}`);
    }
  }
  const pipeline = device.createComputePipeline({
    label: 'mipmapComputePipeline',
    layout: device.createPipelineLayout({ bindGroupLayouts: [bgl] }),
    compute: { module: mod, entryPoint: 'main' },
  });
  cacheObj._mipmapBgl = bgl;
  cacheObj._mipmapPipeline = pipeline;
  return { pipeline, bgl };
}

/**
 * Dispatches `@workgroup_size(8, 8)` mip generation for all layers & levels `1..mipCount-1`.
 */
export function dispatchMipmapCompute(device, { pipeline, bgl, uniformBuf }, tex, dim, mipCount, layers) {
  if (!layers?.length || mipCount <= 1) return false;
  const align = Math.max(256, device?.limits?.minUniformBufferOffsetAlignment || 256);
  const totalDispatches = layers.length * (mipCount - 1);
  const neededBytes = totalDispatches * align;
  let uBuf = uniformBuf;
  if (!uBuf || uBuf.size < neededBytes) {
    const prevBuf = uBuf;
    uBuf = device.createBuffer({
      size: Math.max(align, neededBytes),
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    if (prevBuf && typeof prevBuf.destroy === 'function' && typeof device?.queue?.onSubmittedWorkDone === 'function') {
      device.queue.onSubmittedWorkDone().then(() => {
        try { prevBuf.destroy(); } catch (_) {}
      }).catch(() => {});
    }
  }

  const staging = new ArrayBuffer(neededBytes);
  const u32View = new Uint32Array(staging);
  const strideU32 = align >>> 2;
  const jobsByLevel = Array.from({ length: mipCount - 1 }, () => []);
  let jobIdx = 0;

  for (let layerIdx = 0; layerIdx < layers.length; layerIdx++) {
    const layer = layers[layerIdx];
    const mode = layer.nearest ? MIPMAP_MODE_NEAREST : (layer.srgb ? MIPMAP_MODE_SRGB : MIPMAP_MODE_LINEAR);
    let w = dim;
    for (let lv = 1; lv < mipCount; lv++) {
      const nw = Math.max(1, w >> 1);
      const uOff = jobIdx * strideU32;
      u32View[uOff] = nw;
      u32View[uOff + 1] = nw;
      u32View[uOff + 2] = mode;
      u32View[uOff + 3] = 0;

      const srcView = tex.createView({
        dimension: '2d',
        baseMipLevel: lv - 1,
        mipLevelCount: 1,
        baseArrayLayer: layerIdx,
        arrayLayerCount: 1,
      });
      const dstView = tex.createView({
        dimension: '2d',
        baseMipLevel: lv,
        mipLevelCount: 1,
        baseArrayLayer: layerIdx,
        arrayLayerCount: 1,
      });
      const bg = device.createBindGroup({
        layout: bgl,
        entries: [
          { binding: 0, resource: { buffer: uBuf, offset: 0, size: 16 } },
          { binding: 1, resource: srcView },
          { binding: 2, resource: dstView },
        ],
      });
      jobsByLevel[lv - 1].push({ bg, dynOff: jobIdx * align, nw });
      jobIdx++;
      w = nw;
    }
  }

  device.queue.writeBuffer(uBuf, 0, staging);
  const enc = device.createCommandEncoder({ label: 'mipmapComputeEncoder' });
  // One compute pass per mip level keeps level (lv-1) strictly read-only and (lv) strictly write-only
  for (let lvIdx = 0; lvIdx < jobsByLevel.length; lvIdx++) {
    const levelJobs = jobsByLevel[lvIdx];
    if (!levelJobs.length) continue;
    const pass = enc.beginComputePass({ label: `mipmapComputePassL${lvIdx + 1}` });
    pass.setPipeline(pipeline);
    for (let i = 0; i < levelJobs.length; i++) {
      const { bg, dynOff, nw } = levelJobs[i];
      const wg = Math.max(1, (nw + 7) >> 3);
      pass.setBindGroup(0, bg, [dynOff]);
      pass.dispatchWorkgroups(wg, wg, 1);
    }
    pass.end();
  }
  device.queue.submit([enc.finish()]);
  return uBuf;
}

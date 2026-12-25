// The built-in preset stores its filtered cube and the exact original HDR
// pixels together. Custom lighting and other presets use the live generator.
import { hdriTextureFromPixels } from './procedural-hdri.js';
import { CubeRenderTarget, HalfFloatType, LinearSRGBColorSpace, LinearMipmapLinearFilter, REVISION } from 'three/webgpu';
import { softbox } from './softbox-info.js';

export function preloadSoftbox() {
  if (REVISION !== softbox.revision || !globalThis.DecompressionStream || !globalThis.navigator?.gpu ||
      navigator.connection?.saveData || /^(slow-)?[23]g$/.test(navigator.connection?.effectiveType)) return null;

  const controller = new AbortController();
  const request = fetch(new URL('./softbox.bin', import.meta.url), {
    signal: controller.signal, integrity: softbox.integrity,
  }).then(async response => {
    if (!response.ok) return null;
    const stream = response.body.pipeThrough(new DecompressionStream('gzip'));
    const bytes = await new Response(stream).arrayBuffer();
    return bytes.byteLength === softbox.bytes ? bytes : null;
  }).catch(() => null);

  // Share adapter startup time. On hardware GPUs adapter/device init often finishes
  // faster than local fetch+gunzip (~20-50ms), so wait briefly before falling back to
  // synchronous CPU PMREM generation (~80-150ms), while still aborting stalled loads.
  return {
    cancel: () => controller.abort(),
    async take(timeoutMs = 250) {
      let timer = null;
      try {
        return await Promise.race([
          request,
          new Promise(resolve => { timer = setTimeout(() => resolve(null), timeoutMs); }),
        ]);
      } finally {
        if (timer !== null) clearTimeout(timer);
        controller.abort();
      }
    },
  };
}

export function installSoftbox(renderer, bytes, THREE) {
  const target = new CubeRenderTarget(softbox.levels[0], {
    minFilter: LinearMipmapLinearFilter, generateMipmaps: false, type: HalfFloatType,
    colorSpace: LinearSRGBColorSpace, depthBuffer: false,
  });
  try {
    const map = target.texture;
    map.mipmaps = softbox.levels.map(width => ({ width, height: width }));
    map.name = 'PMREM';
    map.isPMREMTexture = true;
    renderer.initRenderTarget(target);
    const { device } = renderer.backend;
    const texture = renderer.backend.get(map).texture;
    if (texture.format !== softbox.format || texture.mipLevelCount !== softbox.levels.length) {
      throw new Error('Incompatible environment texture');
    }
    let offset = 0;
    for (const [mipLevel, width] of softbox.levels.entries()) {
      const bytesPerRow = width * 4 * Uint16Array.BYTES_PER_ELEMENT;
      device.queue.writeTexture({ texture, mipLevel }, bytes, { offset, bytesPerRow, rowsPerImage: width }, [width, width, 6]);
      offset += 6 * width * bytesPerRow;
    }
    const {width, height} = softbox;
    if (bytes.byteLength !== offset + width * height * 8) throw new Error('Invalid HDR source');
    // Detach the raw image so the large cube upload can be reclaimed.
    const data = new Uint16Array(bytes.slice(offset));
    return {target, source: hdriTextureFromPixels(THREE, 'studio-softbox', {width, height, data})};
  } catch {
    target.dispose();
    return null;
  }
}

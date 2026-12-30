import { USDZExporter as ThreeUSDZExporter } from 'three/addons/exporters/USDZExporter.js';
import { unzipSync, strFromU8 } from 'three/addons/libs/fflate.module.js';
import { exportHierarchy } from './gltf-export-snapshot.js';
import { prepareExchangeUVs } from './texture-coordinates.js';

// The Three.js writer uses canvas for browser image types. Feed byte textures
// through the same row orientation, without re-encoding the user's source.
async function encodeImage(texture) {
  const image = texture.image;
  if (!image) throw new Error('USDZ texture has no readable image.');
  const raw = image.data;
  if (raw && (!(raw instanceof Uint8Array || raw instanceof Uint8ClampedArray) ||
      raw.length !== image.width * image.height * 4)) {
    throw new Error('USDZ requires a baked RGBA8 color or data map.');
  }
  if (typeof document === 'undefined' && globalThis.process?.versions?.node) {
    const codec = 'pngjs';
    const { PNG } = await import(/* @vite-ignore */ codec);
    const png = raw ? image : PNG.sync.read(Buffer.from(image.src.split(',')[1],'base64'));
    const { width, height } = png;
    const data = Buffer.alloc(width*height*4);
    for (let y=0; y<height; ++y) {
      const i = (texture.flipY ? height-y-1 : y) * width * 4;
      data.set(png.data.subarray(i, i+width*4), y*width*4);
    }
    return PNG.sync.write({ width,height,data });
  }
  if (!raw) return;
  const { width,height } = image;
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  const pixels = ctx.createImageData(width,height);
  for (let y=0; y<height; ++y) {
    const i = (texture.flipY ? height-y-1 : y) * width * 4;
    pixels.data.set(raw.subarray(i,i+width*4),y*width*4);
  }
  ctx.putImageData(pixels,0,0);
  const blob = await new Promise(resolve => canvas.toBlob(resolve,'image/png'));
  if (!blob) throw new Error('Failed to encode USDZ texture.');
  return new Uint8Array(await blob.arrayBuffer());
}

export class USDZExporter {
  async parseAsync(target, options = {}) {
    if (!target?.isObject3D) throw new Error('USDZ export requires a model.');
    const root = exportHierarchy(target, options.selection !== false, {
      ...options, selectionSpace:options.selection === false ? 'world' : options.selectionSpace,
    }, 'usdz');
    const onlyVisible = options.onlyVisible !== false;
    let meshCount = 0;
    const materials = new Set();
    const textures = new Set();
    prepareExchangeUVs(root, { usd:true, onlyVisible });
    root[onlyVisible ? 'traverseVisible' : 'traverse'](node => {
      if (!node.isMesh) return;
      meshCount++;
      if (node.isSkinnedMesh || node.morphTargetInfluences?.some(Boolean)) {
        throw new Error('USDZ requires a static mesh. Apply the pose or export GLB for a character rig.');
      }
      for (const material of [node.material].flat()) {
        if (!material) throw new Error('Missing material on ' + node.name);
        materials.add(material);
        for (const slot of ['map','normalMap','roughnessMap','metalnessMap','aoMap','emissiveMap','alphaMap']) {
          const tex = material[slot];
          if (tex) textures.add(tex.source.id + ':' + tex.flipY);
        }
      }
    });
    if (!meshCount) throw new Error('No visible meshes to export as USDZ.');
    const bytes = await new ThreeUSDZExporter().parseAsync(root, {
      onlyVisible, includeAnchoringProperties:false, maxTextureSize:options.maxTextureSize || Infinity,
      animations:options.animations || [], encodeImage,
    });
    return {
      bytes, meshCount, materialCount:materials.size, textureCount:textures.size,
      // Keep the public USDA accessor without holding a second, decoded
      // copy of every model for callers that only download the archive.
      get usda() {
        const layer = unzipSync(bytes, { filter: file => file.name === 'model.usda' })['model.usda'];
        return strFromU8(layer);
      },
    };
  }
}

export default USDZExporter;

// Only immutable, decoded source images may bypass a canvas. Paint and bake
// replace the image with a canvas or DataTexture, invalidating the lookup
// automatically even when the old material and texture UUIDs are retained.
const originals = new WeakMap();
const projectLabels = new WeakMap();

// ObjectLoader recreates an HTMLImageElement, not the original ImageBitmap.
// Bind the label to the same source URL so replacing a texture cannot inherit it.
export function restoreProjectLabels(defs, sources) {
  for (const def of defs || []) {
    const image = sources[def.uuid]?.data;
    if (typeof def.studioImageName === 'string' && typeof def.url === 'string' &&
        def.url.startsWith('data:image/') && image?.src === def.url) {
      projectLabels.set(image,{name:def.studioImageName,url:def.url});
    }
  }
}

function hasImageHeader(bytes, mimeType) {
  if (mimeType === 'image/png') return [137,80,78,71,13,10,26,10].every((x,i) => x === bytes[i]);
  if (mimeType === 'image/webp' && bytes.length >= 20) {
    const view = new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength);
    return view.getUint32(0) === 0x52494646 && view.getUint32(4,true) === bytes.length-8 &&
      view.getUint32(8) === 0x57454250; // RIFF .. WEBP
  }
  return mimeType === 'image/jpeg' && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255;
}

function dataImage(uri) {
  const match = /^data:(image\/(?:png|jpeg|webp));base64,/i.exec(uri);
  if (!match) return;
  const data = uri.slice(match[0].length);
  const bytes = Uint8Array.fromBase64 ? Uint8Array.fromBase64(data)
    : Uint8Array.from(atob(data), c => c.charCodeAt(0));
  const mimeType = match[1].toLowerCase();
  if (hasImageHeader(bytes,mimeType)) return { bytes, mimeType };
}

export async function rememberGlbImage(parser, index, image) {
  if (typeof ImageBitmap === 'undefined' || !(image instanceof ImageBitmap) || originals.has(image)) return;
  const def = parser.json.images[index];
  if (def.bufferView == null) {
    const data = dataImage(def.uri);
    if (data) originals.set(image, { ...data, name:def.name });
    return;
  }
  if (!['image/jpeg','image/png','image/webp'].includes(def.mimeType)) return;
  const bytes = new Uint8Array(await parser.getDependency('bufferView',def.bufferView));
  // A decoded image alone doesn't prove the declared encoding.
  if (!hasImageHeader(bytes,def.mimeType)) return;
  originals.set(image, { bytes, mimeType:def.mimeType, name:def.name });
}

export function glbImage(image, limit) {
  if (!image?.width || !image.height || Math.max(image.width,image.height) > limit) return;
  const original = originals.get(image);
  if (original) return original;
  // ObjectLoader restores WBS images from self-contained data URLs.
  if (typeof HTMLImageElement === 'undefined' || !(image instanceof HTMLImageElement) ||
      !image.complete || image.srcset || image.currentSrc !== image.src) return;
  const encoded = dataImage(image.src);
  const label = projectLabels.get(image);
  if (encoded && label?.url === image.src) encoded.name = label.name;
  return encoded;
}

// The same source can feed slots that disagree about both RGB and alpha.
// Keep packed roughness/metalness/occlusion on the same data view.
export function imageRole(material, slot) {
  if (slot === 'map' && (material.alphaTest > 0 || material.transparent)) return 'rgba';
  if (['map','emissiveMap','sheenColorMap','specularColorMap'].includes(slot)) return 'color';
  if (slot === 'specularIntensityMap' || slot === 'sheenRoughnessMap') return 'alpha';
  return 'data';
}

// Feed the original into Three's normal per-document cache so project
// serialization does not draw large bitmaps or premultiply alpha again.
export function projectImageSource(source, encode) {
  const original = originals.get(source.data);
  const label = projectLabels.get(source.data);
  if (!original && !(label && source.data.src === label.url && !source.data.srcset)) return;
  const name = original ? original.name : label.name;
  const { uuid } = source;
  return {
    uuid, data:source.data,
    toJSON(meta) {
      return meta.images[uuid] ??= {
        uuid, url:original ? 'data:'+original.mimeType+';base64,'+encode(original.bytes) : label.url,
        ...(typeof name === 'string' ? {studioImageName:name} : {}),
      };
    },
  };
}

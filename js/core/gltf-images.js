// Only immutable, decoded source images may bypass a canvas. Paint and bake
// replace the image with a canvas or DataTexture, invalidating the lookup
// automatically even when the old material and texture UUIDs are retained.
const originals = new WeakMap();

function hasImageHeader(bytes, mimeType) {
  if (mimeType === 'image/png') return [137,80,78,71,13,10,26,10].every((x,i) => x === bytes[i]);
  return mimeType === 'image/jpeg' && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255;
}

export async function rememberGlbImage(parser, index, image) {
  if (typeof ImageBitmap === 'undefined' || !(image instanceof ImageBitmap) || originals.has(image)) return;
  const def = parser.json.images[index];
  if (def.bufferView == null || !['image/jpeg','image/png'].includes(def.mimeType)) return;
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
  const match = /^data:(image\/(?:png|jpeg));base64,/i.exec(image.src);
  if (!match) return;
  const data = image.src.slice(match[0].length);
  const bytes = Uint8Array.fromBase64 ? Uint8Array.fromBase64(data)
    : Uint8Array.from(atob(data), c => c.charCodeAt(0));
  const mimeType = match[1].toLowerCase();
  if (hasImageHeader(bytes,mimeType)) return { bytes, mimeType };
}

// Feed the original into Three's normal per-document cache so project
// serialization does not draw large bitmaps or premultiply alpha again.
export function projectImageSource(source, encode) {
  const original = originals.get(source.data);
  if (!original) return;
  const { uuid } = source;
  return {
    uuid, data:source.data,
    toJSON(meta) {
      return meta.images[uuid] ??= {
        uuid, url:'data:'+original.mimeType+';base64,'+encode(original.bytes),
      };
    },
  };
}

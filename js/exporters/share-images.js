import { glbImage } from '../core/gltf-images.js';
import { forEachMaterialTexture } from '../core/data-blocks.js';
import { assertExportActive } from './export-lifecycle.js';
import { crc32 } from '../core/crc32.js';

// Public downloads may reuse an immutable decoded image only when the entire
// container is accounted for. Otherwise use the existing pixel-only encoder.
// In particular, never forward source names, profiles, comments or thumbnails.
function plainJpeg(b, width, height) {
  if (b[0] !== 255 || b[1] !== 216) return false;
  let pos = 2, frame = false, scan = false, entropy = false;
  while (pos < b.length) {
    if (entropy) {
      pos = b.indexOf(255,pos);
      if (pos < 0) return false;
    }
    if (b[pos++] !== 255) return false;
    while (b[pos] === 255) pos++;
    const marker = b[pos++];
    if (entropy && (marker === 0 || (marker >= 0xd0 && marker <= 0xd7))) continue;
    if (marker === 0xd9) return frame && scan && pos === b.length;
    const len = b[pos]*256 + b[pos+1];
    if (!(len >= 2 && pos+len <= b.length)) return false;
    if (marker === 0xe0) {
      if (pos !== 4 || len !== 16 || b[pos+14] || b[pos+15] ||
          ![74,70,73,70,0].every((n,i) => b[pos+2+i] === n)) return false;
    } else if (marker === 0xc0 || marker === 0xc2) {
      if (frame || b[pos+2] !== 8 || b[pos+3]*256+b[pos+4] !== height ||
          b[pos+5]*256+b[pos+6] !== width || ![1,3].includes(b[pos+7]) || len !== 8+3*b[pos+7]) return false;
      frame = true;
    } else if (marker === 0xda) {
      if (!frame || len !== 6+2*b[pos+2]) return false;
      scan = true;
    } else if (![0xdb,0xc4,0xdd].includes(marker)) return false;
    pos += len;
    entropy = marker === 0xda;
  }
  return false;
}

async function plainPng(b, width, height) {
  // 8-bit grayscale / RGB, no palette, transparent pixels, interlace,
  // ancillary chunks, trailing files or unused bytes after the zlib stream.
  if (b.length < 57 || ![137,80,78,71,13,10,26,10].every((x,i)=>b[i]===x)) return false;
  const data = new DataView(b.buffer,b.byteOffset,b.byteLength);
  if (data.getUint32(8) !== 13 || data.getUint32(12) !== 0x49484452 ||
      data.getUint32(16) !== width || data.getUint32(20) !== height ||
      b[24] !== 8 || ![0,2].includes(b[25]) || b[26] || b[27] || b[28] ||
      data.getUint32(29) !== crc32(b.subarray(12,29))) return false;
  const chunks = [];
  let pos = 33;
  while (pos + 12 < b.length) {
    const length = data.getUint32(pos);
    if (data.getUint32(pos+4) !== 0x49444154 || pos+length+12 > b.length || chunks.length >= 4096) return false;
    if (data.getUint32(pos+8+length) !== crc32(b.subarray(pos+4,pos+8+length))) return false;
    chunks.push(b.subarray(pos+8,pos+8+length));
    pos += length+12;
  }
  if (pos+12 !== b.length || data.getUint32(pos) || data.getUint32(pos+4) !== 0x49454e44 ||
      data.getUint32(pos+8) !== 0xae426082 || !chunks.length) return false;
  const stride = 1 + width*(b[25] === 2 ? 3 : 1);
  const reader = new Blob(chunks).stream().pipeThrough(new DecompressionStream('deflate')).getReader();
  let count = 0;
  while (true) {
    const { value, done } = await reader.read();
    if (done) return count === stride*height;
    count += value.length;
    if (count > stride*height) { await reader.cancel(); return false; }
  }
}

export async function shareableImage(bytes, mime, width, height) {
  try {
    if (mime === 'image/png') return await plainPng(bytes,width,height);
    return mime === 'image/jpeg' && plainJpeg(bytes,width,height);
  } catch { return false; }
}

export async function prepareShareImages(root, options) {
  const images = new Set(), safe = new WeakMap();
  root.traverseVisible(node => {
    for (const m of [node.material].flat()) if (m) forEachMaterialTexture(m, texture => {
      if (!texture.flipY && texture.image) images.add(texture.image);
    });
  });
  for (const image of images) {
    assertExportActive(options);
    const source = glbImage(image, options.maxTextureSize ?? Infinity);
    if (!source) continue;
    const { bytes, mimeType } = source;
    const src = image.src;
    if (await shareableImage(bytes, mimeType, image.width, image.height)) {
      safe.set(image, { src, bytes, mimeType });
    }
  }
  return image => {
    const stored = safe.get(image);
    if (stored && image.src === stored.src && !image.srcset) return { bytes:stored.bytes, mimeType:stored.mimeType };
  };
}

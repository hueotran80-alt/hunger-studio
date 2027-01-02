import { pngRaster } from '../core/png-raster.js';
import { straightPixels } from './straight-image.js';
import { glbImage, imageRole } from '../core/gltf-images.js';
import { forEachMaterialTexture } from '../core/data-blocks.js';
import { variantMaterials } from '../core/material-variants.js';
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

// Validate the complete container and bound inflation by the decoded image
// dimensions. Only the re-encoding path may discard non-image metadata.
async function pngRows(b, width, height, rgba = false) {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1) return;
  if (b.length < 57 || ![137,80,78,71,13,10,26,10].every((x,i)=>b[i]===x)) return;
  if (rgba && (width > 4096 || height > 4096 || b[25] !== 6)) return;
  const data = new DataView(b.buffer,b.byteOffset,b.byteLength);
  if (data.getUint32(8) !== 13 || data.getUint32(12) !== 0x49484452 ||
      data.getUint32(16) !== width || data.getUint32(20) !== height ||
      b[24] !== 8 || (!rgba && ![0,2].includes(b[25])) || b[26] || b[27] || b[28] ||
      data.getUint32(29) !== crc32(b.subarray(12,29))) return;
  const chunks = [];
  let pos = 33, ended = false;
  while (pos + 12 < b.length) {
    const length = data.getUint32(pos);
    if (pos+length+12 > b.length || chunks.length >= 4096) return;
    if (data.getUint32(pos+8+length) !== crc32(b.subarray(pos+4,pos+8+length))) return;
    if (data.getUint32(pos+4) === 0x49444154 && !ended) {
      chunks.push(b.subarray(pos+8,pos+8+length));
    } else {
      const tag = String.fromCharCode(...b.subarray(pos+4,pos+8));
      if (!rgba || !['tEXt','zTXt','iTXt','pHYs','tIME','sRGB'].includes(tag)) return;
      if (chunks.length) ended = true;
    }
    pos += length+12;
  }
  if (pos+12 !== b.length || data.getUint32(pos) || data.getUint32(pos+4) !== 0x49454e44 ||
      data.getUint32(pos+8) !== 0xae426082 || !chunks.length) return;
  const stride = 1 + width*(rgba ? 4 : (b[25] === 2 ? 3 : 1));
  const rows = rgba && new Uint8Array(stride*height);
  const reader = new Blob(chunks).stream().pipeThrough(new DecompressionStream('deflate')).getReader();
  let count = 0;
  while (true) {
    const { value, done } = await reader.read();
    if (done) return count === stride*height ? rows || true : null;
    if (count + value.length > stride*height) { await reader.cancel(); return; }
    if (rows) rows.set(value,count);
    count += value.length;
  }
}

function paeth(a,b,c) {
  const x = Math.abs(b-c), y = Math.abs(a-c), z = Math.abs(a+b-c-c);
  return x <= y && x <= z ? a : y <= z ? b : c;
}

// Canvas round-trips premultiply RGB, losing edge colours at small alpha.
// Decode straight RGBA before removing hidden pixels. Never copy a filter
// choice or compressed payload from the private source into the result.
function unfilter(rows, stride) {
  for (let start = 0; start < rows.length; start += stride) {
    const f = rows[start];
    if (f > 4) return false;
    if (!f) continue;
    for (let i=start+1; i<start+stride; i++) {
      const a = i-start>4 ? rows[i-4] : 0;
      const b = start ? rows[i-stride] : 0;
      const c = start && i-start>4 ? rows[i-stride-4] : 0;
      rows[i] += f===1 ? a : f===2 ? b : f===3 ? (a+b)>>1 : paeth(a,b,c);
    }
  }
  return true;
}

// Two distance passes extend visible edge colours through the transparent
// texels sampled by mipmaps. Fully clear images become transparent black.
function bleed(rows, width, height) {
  // The decoder caps width + height at 8192. Blend equally distant
  // samples instead of extending a hard colour seam into smaller mips.
  const stride = width*4+1, distances = new Uint16Array(width*height);
  function extend(i, j, src, offset) {
    const d = distances[src]+1;
    if (d > distances[i]) return;
    for (let k=j; k<j+3; ++k) {
      rows[k] = d === distances[i] ? (rows[k]+rows[k+offset]+1) >> 1 : rows[k+offset];
    }
    distances[i] = d;
  }
  for (let i=0, j=1; i<distances.length; ++i,j+=4) {
    if (i && i%width===0) ++j;
    if (rows[j+3]) continue;
    rows[j] = rows[j+1] = rows[j+2] = 0;
    distances[i] = width+height;
    if (i%width) extend(i,j,i-1,-4);
    if (i>=width) extend(i,j,i-width,-stride);
  }
  for (let i=distances.length-1, j=rows.length-4; i>=0; --i,j-=4) {
    if ((i+1)%width===0 && i!==distances.length-1) --j;
    if (rows[j+3]) continue;
    if ((i+1)%width) extend(i,j,i+1,4);
    if (i+width<distances.length) extend(i,j,i+width,stride);
  }
}

// Create a fresh PNG. Neither ancillary chunks, row padding, palette entries
// nor deflate data may escape from the original file.
async function encodeRows(rows,width,height,channels) {
  const stride = width*channels+1;
  for (let start=0; start<rows.length; start+=stride) {
    rows[start]=1; // Sub
    for (let i=start+stride-1; i>start+channels; --i) rows[i] -= rows[i-channels];
  }
  const stream = new Blob([rows]).stream().pipeThrough(new CompressionStream('deflate'));
  const data = new Uint8Array(await new Response(stream).arrayBuffer());
  return pngRaster(data,width,height,channels);
}

export async function publicColorPng(bytes,width,height) {
  try {
    const rows = await pngRows(bytes,width,height,true);
    if (!rows || !unfilter(rows,width*4+1)) return;
    bleed(rows,width,height);
    return await encodeRows(rows,width,height,4);
  } catch { return; }
}

export function publicPixelPng(pixels,width,height,role) {
  const channels = role === 'alpha' || role === 'rgba' ? 4 : 3;
  const stride = width*channels+1;
  const rows = new Uint8Array(stride*height);
  for (let y=0, src=0; y<height; y++) {
    for (let j=y*stride+1; j<(y+1)*stride; j+=channels,src+=4) {
      if (role !== 'alpha') {
        rows[j] = pixels[src];
        rows[j+1] = pixels[src+1];
        rows[j+2] = pixels[src+2];
      }
      if (channels === 4) rows[j+3] = pixels[src+3];
    }
  }
  if (role === 'rgba') bleed(rows,width,height);
  return encodeRows(rows,width,height,channels);
}

export async function shareableImage(bytes, mime, width, height) {
  try {
    if (mime === 'image/png') return !!await pngRows(bytes,width,height);
    return mime === 'image/jpeg' && plainJpeg(bytes,width,height);
  } catch { return false; }
}

export async function prepareShareImages(root, options, totals) {
  const images = new Map(), safe = new WeakMap();
  root[options.onlyVisible === false ? 'traverse' : 'traverseVisible'](node => {
    for (const m of [node.material, ...variantMaterials(node)].flat()) if (m) forEachMaterialTexture(m, (texture,slot) => {
      const image = texture.image;
      if (texture.flipY || !image || texture.userData.mimeType === 'image/jpeg' && options.textureFormat === 'auto') return;
      let roles = images.get(image);
      if (!roles) images.set(image,roles = new Map());
      const role = imageRole(m,slot);
      if (!roles.has(role)) roles.set(role,[]);
      roles.get(role).push(texture);
    });
  });
  for (const [image,roles] of images) {
    assertExportActive(options);
    const source = glbImage(image, options.maxTextureSize ?? Infinity);
    if (!source) continue;
    const { bytes, mimeType } = source;
    const { width, height, src } = image;
    const plain = await shareableImage(bytes, mimeType, width, height);
    let pixels;
    for (const [role,textures] of roles) {
      assertExportActive(options);
      let output;
      if (plain && role !== 'alpha') {
        output = { src, bytes, mimeType, role };
      } else {
        let clean = role === 'rgba' && mimeType === 'image/png' && await publicColorPng(bytes,width,height);
        if (!clean) {
          pixels ??= await straightPixels(image,source);
          clean = await publicPixelPng(pixels,width,height,role);
        }
        output = { src, bytes:clean, mimeType:'image/png', role };
      }
      for (const texture of textures) safe.set(texture,{output,source});
    }
  }
  // Count only images actually requested by the writer. A single private
  // source can yield several distinct public images (colour vs normal).
  const inputs = new WeakSet(), outputs = new WeakSet();
  return (image,limit,texture) => {
    const entry = safe.get(texture);
    if (!entry || image.src !== entry.output.src || image.srcset) return;
    const {output,source} = entry;
    if (totals && !outputs.has(output)) {
      outputs.add(output);
      totals.publicBytes += output.bytes.byteLength;
      if (!inputs.has(source)) {
        inputs.add(source);
        totals.sourceBytes += source.bytes.byteLength;
        if (source.mimeType === 'image/webp') totals.webpToPng++;
      }
    }
    return output;
  };
}

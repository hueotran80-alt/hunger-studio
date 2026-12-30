import { crc32 } from './crc32.js';

// Browser canvases favour fast PNG encoding. Repack just their contiguous
// IDAT stream without drawing, changing colour profiles or touching RGBA.
// This helper only receives freshly generated canvas snapshots.
export async function compactCanvasPng(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const idat = 0x49444154;
  let first = 0, end = 0;
  const chunks = [];
  for (let p = 8; p + 12 <= bytes.length;) {
    const next = p + view.getUint32(p) + 12;
    if (next > bytes.length) return bytes;
    if (view.getUint32(p + 4) === idat) {
      first ||= p;
      chunks.push(bytes.subarray(p + 8, next - 4));
      end = next;
    } else if (first) break;
    p = next;
  }
  if (!chunks.length || typeof CompressionStream === 'undefined' ||
      typeof DecompressionStream === 'undefined') return bytes;
  try {
    const stream = new Blob(chunks).stream()
      .pipeThrough(new DecompressionStream('deflate'))
      .pipeThrough(new CompressionStream('deflate'));
    const packed = new Uint8Array(await new Response(stream).arrayBuffer());
    if (packed.length + 12 >= end - first) return bytes;
    const out = new Uint8Array(first + packed.length + 12 + bytes.length - end);
    const header = new DataView(out.buffer);
    out.set(bytes.subarray(0, first));
    header.setUint32(first, packed.length);
    header.setUint32(first + 4, idat);
    out.set(packed, first + 8);
    const checksum = first + 8 + packed.length;
    header.setUint32(checksum, crc32(out.subarray(first + 4, checksum)));
    out.set(bytes.subarray(end), checksum + 4);
    return out;
  } catch {
    // Space saving is optional. A failed codec must not discard the draft.
    return bytes;
  }
}

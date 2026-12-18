// Validate the GLB container before exposing a successful tool result.
// Decode only headers and JSON: the binary chunk can be much larger than the
// Worker memory budget. Byte offsets need not fall on base64 triplets.
export function glbByteLength(content, stats) {
  const padding = content.endsWith('==') ? 2 : content.endsWith('=') ? 1 : 0;
  const size = content.length / 4 * 3 - padding;
  if (content.length % 4 || size < 24 || size % 4 ||
      /[^A-Za-z0-9+/]/.test(content.slice(0, content.length - padding))) return 0;
  if ([stats?.compressedBytes, stats?.afterBytes].some(n => n !== undefined && n !== size)) return 0;
  function read(offset, length) {
    const start = Math.floor(offset / 3);
    const end = Math.ceil((offset + length) / 3);
    // Bound the temporary decoding string even for a large JSON chunk.
    const bytes = new Uint8Array(length);
    let pos = -(offset % 3);
    for (let i = start; i < end; i += 16384) {
      const block = atob(content.slice(i * 4, Math.min(i + 16384, end) * 4));
      for (let j = 0; j < block.length && pos < length; j++, pos++) {
        if (pos >= 0) bytes[pos] = block.charCodeAt(j);
      }
    }
    return bytes;
  }
  const header = new DataView(read(0, 20).buffer);
  if (header.getUint32(0, true) !== 0x46546c67 || header.getUint32(4, true) !== 2 ||
      header.getUint32(8, true) !== size || header.getUint32(16, true) !== 0x4e4f534a) return 0;
  const jsonSize = header.getUint32(12, true);
  if (!jsonSize || jsonSize % 4 || jsonSize > size - 20) return 0;
  const json = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(read(20, jsonSize)));
  if (json?.asset?.version !== '2.0') return 0;
  if (json.buffers !== undefined && !Array.isArray(json.buffers)) return 0;
  const first = json.buffers?.[0];
  if (json.buffers?.length && (!first || typeof first !== 'object' || Array.isArray(first))) return 0;
  const required = first && first.uri === undefined ? first.byteLength : 0;
  if (!Number.isSafeInteger(required) || required < 0) return 0;
  let binary = false;
  for (let offset = 20 + jsonSize; offset < size;) {
    if (size - offset < 8) return 0;
    const chunk = new DataView(read(offset, 8).buffer);
    const length = chunk.getUint32(0, true), type = chunk.getUint32(4, true);
    if (length % 4 || length > size - offset - 8 || type === 0x4e4f534a) return 0;
    if (type === 0x004e4942) {
      if (offset !== 20 + jsonSize || length < required || length - required > 3) return 0;
      binary = true;
    }
    offset += 8 + length;
  }
  return required && !binary ? 0 : size;
}

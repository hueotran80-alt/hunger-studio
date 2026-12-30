// Compress the original, already sanitized bufferViews. Don't rebuild a
// scene from a narrower object model just to choose a delivery format.
import { MeshoptEncoder } from 'meshoptimizer/encoder';
import { MeshoptDecoder } from 'meshoptimizer/decoder';
import { parseGlb, packGlb } from './glb-compressor.js';
import { assertExportActive, runExportStage } from './export-lifecycle.js';

const EXT = 'EXT_meshopt_compression';
const align = n => Math.ceil(n / 4) * 4;

function layout(view, accessor, indices) {
  if (!accessor || accessor.sparse || view.byteLength < 128 || view.extensions) return;
  const byteStride = view.byteStride || view.byteLength / accessor.count;
  if (!Number.isInteger(byteStride) || byteStride <= 0 || view.byteLength % byteStride) return;
  const count = view.byteLength / byteStride;
  if (indices) {
    // TRIANGLES can rotate index triples. Preserve even the first corner.
    if (![2, 4].includes(byteStride)) return;
    return { byteStride, count, mode: 'INDICES' };
  }
  if (byteStride % 4 || byteStride > 256) return;
  return { byteStride, count, mode: 'ATTRIBUTES' };
}

function encodedView(bytes, { count, byteStride, mode }) {
  const encoded = MeshoptEncoder.encodeGltfBuffer(bytes, count, byteStride, mode, 0);
  if (encoded.length >= bytes.length) return;
  const original = new Uint8Array(bytes.length);
  MeshoptDecoder.decodeGltfBuffer(original, count, byteStride, encoded, mode);
  for (let i = 0; i < original.length; i++) {
    if (original[i] !== bytes[i]) throw new Error('Meshopt changed the source data.');
  }
  return encoded;
}

async function candidate(json, binBytes, options) {
  if (!MeshoptEncoder.supported || !MeshoptDecoder.supported) return;

  if (json.buffers?.[0]?.byteLength > binBytes.length) throw new Error('Truncated GLB buffer.');
  if (json.buffers?.length !== 1 || json.buffers[0].uri || !json.bufferViews?.length ||
      json.extensionsUsed?.some(name => name.includes('meshopt_compression'))) return;
  await runExportStage(options, () => Promise.all([MeshoptEncoder.ready, MeshoptDecoder.ready]));
  const accessors = new Map();
  const indices = new Set();
  for (const mesh of json.meshes || []) {
    for (const p of mesh.primitives) if (p.indices != null) indices.add(json.accessors[p.indices].bufferView);
  }
  for (const a of json.accessors || []) if (a.bufferView != null) accessors.set(a.bufferView, a);

  const chunks = [];
  let binSize = 0, fallbackSize = 0;
  for (const [i, view] of json.bufferViews.entries()) {
    assertExportActive(options);
    const offset = view.byteOffset || 0;
    const bytes = binBytes.subarray(offset, offset + view.byteLength);
    if (view.buffer !== 0 || bytes.length !== view.byteLength) throw new Error('Invalid GLB buffer view.');
    const format = layout(view, accessors.get(i), indices.has(i));
    const encoded = format && encodedView(bytes, format);
    if (encoded) {
      view.extensions = { [EXT]: { buffer: 0, byteOffset: binSize, byteLength: encoded.length, ...format } };
      view.buffer = 1;
      view.byteOffset = fallbackSize;
      fallbackSize += align(bytes.length);
    } else {
      view.byteOffset = binSize;
    }
    chunks.push(encoded || bytes);
    binSize += align(chunks.at(-1).length);
  }
  if (!fallbackSize) return;
  const bin = new Uint8Array(binSize);
  let offset = 0;
  for (const chunk of chunks) { bin.set(chunk, offset); offset += align(chunk.length); }
  json.buffers[0].byteLength = binSize;
  json.buffers.push({ byteLength: fallbackSize, extensions: { [EXT]: { fallback: true } } });
  (json.extensionsUsed ??= []).push(EXT);
  (json.extensionsRequired ??= []).push(EXT);
  return packGlb(json, bin);
}

// Only the exported nodes describe what the recipient will see. Selection
// excludes locked objects and can change while the encoder is running.
function sharedGeometry(json) {
  let meshNodes = 0, instances = 0;
  for (const node of json.nodes || []) {
    if (node.mesh == null) continue;
    const attrs = node.extensions?.EXT_mesh_gpu_instancing?.attributes;
    if (attrs) {
      const count = json.accessors?.[Object.values(attrs)[0]]?.count;
      if (!count) continue;
      instances += count;
    }
    meshNodes++;
  }
  return { meshNodes, instances };
}

// Sharing uses the actual gzip/base64url payload. Downloads compare GLB bytes.
// Either way the raw file wins ties and is always available without a codec.
export async function chooseGlbDelivery(raw, options = {}, packLink = null) {
  assertExportActive(options);
  const { json, binBytes } = parseGlb(raw, { copyBin:false });
  const originalExtensions = [...(json.extensionsUsed || [])];
  const other = await candidate(json, binBytes, options);
  const payload = packLink && await packLink(raw);
  const alternative = other && packLink && await packLink(other);
  assertExportActive(options);
  const use = !!other && (packLink && (alternative || payload)
    ? !!alternative && (!payload || alternative.length < payload.length)
    : other.byteLength < raw.byteLength);
  const buffer = use ? other : raw;
  return {
    buffer, payload: use ? alternative : payload,
    stats: {
      ...(packLink ? sharedGeometry(json) : {}),
      rawBytes: raw.byteLength, compressedBytes: buffer.byteLength, meshoptCompressed: use,
      savingsPct: 100 * (1 - buffer.byteLength / raw.byteLength),
      quantizedMeshes: 0, quantizedNormals: 0, quantizedUvs: 0, webpImages: 0,
      extensionsUsed:use ? json.extensionsUsed : originalExtensions,
    },
  };
}

/**
 * Shared Export Registration & Execution Pipeline (Track 4.5D-3).
 * Single flow used by app.js, StudioBridge, AgentAPI (export.model / export.glb),
 * and Cloud upload (serialize: false -> raw GLB Uint8Array).
 * File: js/exporters/export-pipeline.js
 */
import {
  EXPORT_FORMAT_SPECS,
  MAX_EXPORT_BINARY_BYTES,
  MAX_EXPORT_TEXT_BYTES,
  assertExportActive,
  exportBase64,
  utf8ByteLength,
  validateExportArtifact,
  validateExportOptions,
} from './export-lifecycle.js';

export function buildCoreExporters({
  getExporter,
  getSceneManager = () => null,
  getTimelineEngine = () => null,
  getMocapUI = () => null,
} = {}) {
  const resolveExp = () => {
    const exp = typeof getExporter === 'function' ? getExporter() : null;
    if (!exp) throw Object.assign(new Error('Exporter is unavailable.'), { code: 'E_UNSUPPORTED' });
    return exp;
  };
  return [
    { format: 'glb', label: 'glTF Binary (.glb)', extensions: ['glb'], mimeType: 'model/gltf-binary', export: (t, o) => resolveExp().exportGLTF?.(t, { ...o, binary: true }) },
    { format: 'step', label: 'STEP AP214 (.step)', extensions: ['step', 'stp'], mimeType: 'application/step', export: (t, o) => resolveExp().exportCADStep?.(t, o) },
    { format: 'gltf', label: 'glTF JSON (.gltf)', extensions: ['gltf'], mimeType: 'model/gltf+json', export: (t, o) => resolveExp().exportGLTF?.(t, { ...o, binary: false }) },
    { format: 'obj', label: 'Wavefront OBJ (.obj)', extensions: ['obj'], mimeType: 'text/plain', export: (t, o) => resolveExp().exportOBJ?.(t, o) },
    { format: 'stl', label: 'STL Mesh (.stl)', extensions: ['stl'], mimeType: 'model/stl', export: (t, o) => resolveExp().exportSTL?.(t, o) },
    { format: 'ply', label: 'PLY Mesh (.ply)', extensions: ['ply'], mimeType: 'application/octet-stream', export: (t, o) => resolveExp().exportPLY?.(t, o) },
    { format: 'fbx', label: 'Autodesk FBX (.fbx)', extensions: ['fbx'], mimeType: 'application/octet-stream', export: (t, o) => resolveExp().exportFBX?.(t, o) },
    { format: 'usdz', label: 'Apple USDZ (.usdz)', extensions: ['usdz'], mimeType: 'model/vnd.usdz+zip', export: (t, o) => resolveExp().exportUSDZ?.(t, o) },
    { format: '3mf', label: '3D Manufacturing Format (.3mf)', extensions: ['3mf'], mimeType: 'model/3mf', export: (t, o) => resolveExp().export3MF?.(t, o) },
    {
      format: 'bvh',
      label: 'BioVision BVH (.bvh)',
      extensions: ['bvh'],
      mimeType: 'text/plain;charset=utf-8',
      export: async (t, o = {}) => {
        const mocapUI = typeof getMocapUI === 'function' ? getMocapUI() : null;
        const sm = typeof getSceneManager === 'function' ? getSceneManager() : null;
        const tl = typeof getTimelineEngine === 'function' ? getTimelineEngine() : null;
        const mocapTarget = mocapUI?._lastAppliedTarget || mocapUI?.retargeter?.character || null;
        if (mocapUI?.retargeter?.currentClip && (!t || t === mocapTarget)) {
          return mocapUI.exportBVH({ download: false, ...o });
        }
        const targetChar = t || sm?.getActiveObject?.() || null;
        const clip = tl?.getAttachedClip?.(targetChar) || targetChar?.animations?.[0] || null;
        if (!targetChar || !clip) {
          throw Object.assign(new Error('No rigged character with an active AnimationClip to export as BVH.'), { code: 'E_EXPORT' });
        }
        const { exportClipToBVH } = await import('../animation/bvh-exporter.js');
        let exportClip = clip;
        if (targetChar.userData?.vrm) {
          const { bakeVRMNormalizedToRawTrack } = await import('../animation/vrm-adapter.js');
          exportClip = bakeVRMNormalizedToRawTrack(targetChar.userData.vrm, clip);
        }
        return exportClipToBVH(targetChar, exportClip, { fps: tl?.fps || 30, ...o });
      },
    },
    { format: 'wbs', label: 'Hunger Project (.wbs)', extensions: ['wbs'], mimeType: 'application/zip', export: (_t, o) => resolveExp().exportProjectPackage?.(o) },
    { format: 'json', label: 'Hunger Project JSON (.json)', extensions: ['json'], mimeType: 'application/json', export: (_t, o) => resolveExp().exportProjectJSON?.({ download: false, ...o }) },
  ];
}

export function registerCoreExporters(registry, deps) {
  if (!registry || typeof registry.registerExporter !== 'function') return [];
  return buildCoreExporters(deps).map((def) => registry.registerExporter(def, { replace: true }));
}

function toBytes(val) {
  if (val instanceof Uint8Array) return val;
  if (val instanceof ArrayBuffer) return new Uint8Array(val);
  if (ArrayBuffer.isView(val)) return new Uint8Array(val.buffer, val.byteOffset, val.byteLength);
  return null;
}

export function normalizeRawExport(format, res) {
  const spec = EXPORT_FORMAT_SPECS[format];
  if (!spec) throw Object.assign(new Error('Unsupported export format.'), { code: 'E_INVALID_ARG' });
  const defaultName = `blender_export.${format}`;
  const filename = (res && typeof res === 'object' && typeof res.filename === 'string' && res.filename)
    ? res.filename
    : defaultName;
  const compressionStats = (res && typeof res === 'object' && res.compressionStats) ? res.compressionStats : null;
  if (spec.binary) {
    const raw = res && typeof res === 'object'
      ? (toBytes(res.bytes) || toBytes(res.buffer) || null)
      : toBytes(res);
    if (!raw || !raw.byteLength) throw Object.assign(new Error('Empty binary export.'), { code: 'E_EXPORT' });
    return { format, isBase64: true, mimeType: spec.mimeType, filename, compressionStats, bytes: raw, sizeBytes: raw.byteLength };
  }
  let text = '';
  if (typeof res === 'string') text = res;
  else if (res && typeof res === 'object') {
    if (typeof res.json === 'string') text = res.json;
    else if (typeof res.result === 'string') text = res.result;
    else if (typeof res.bvh === 'string') text = res.bvh;
    else if (typeof res.content === 'string') text = res.content;
    else if (typeof res.text === 'string') text = res.text;
  }
  if (!text) throw Object.assign(new Error('Empty text export.'), { code: 'E_EXPORT' });
  return { format, isBase64: false, mimeType: spec.mimeType, filename, compressionStats, text, sizeBytes: utf8ByteLength(text) };
}

function readU16(bytes, off) { return bytes[off] | (bytes[off + 1] << 8); }
function readU32(bytes, off) { return (bytes[off] | (bytes[off + 1] << 8) | (bytes[off + 2] << 16) | (bytes[off + 3] << 24)) >>> 0; }
function collectManifestBlobRefs(value, out) {
  if (!value || typeof value !== 'object') return;
  if (Array.isArray(value)) { for (const x of value) collectManifestBlobRefs(x, out); return; }
  for (const k of ['$blobRef', '__blobRef', 'blobRef']) {
    if (typeof value[k] === 'string') out.add(value[k]);
  }
  for (const v of Object.values(value)) collectManifestBlobRefs(v, out);
}

async function verifyWbsManifestAndBlobs(bytes) {
  const fail = (msg) => { throw Object.assign(new Error(msg), { code: 'E_EXPORT' }); };
  let eocd = -1;
  for (let i = bytes.byteLength - 22; i >= Math.max(0, bytes.byteLength - 65557); i -= 1) {
    if (readU32(bytes, i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) fail('Invalid WBS ZIP directory.');
  const total = readU16(bytes, eocd + 10);
  let ptr = readU32(bytes, eocd + 16);
  const dec = new TextDecoder();
  const entries = new Map();
  for (let i = 0; i < total; i += 1) {
    if (ptr + 46 > bytes.byteLength || readU32(bytes, ptr) !== 0x02014b50) fail('Corrupt WBS ZIP header.');
    const method = readU16(bytes, ptr + 10);
    const compSize = readU32(bytes, ptr + 20);
    const uncompSize = readU32(bytes, ptr + 24);
    const nameLen = readU16(bytes, ptr + 28);
    const extraLen = readU16(bytes, ptr + 30);
    const commentLen = readU16(bytes, ptr + 32);
    const localOff = readU32(bytes, ptr + 42);
    const name = dec.decode(bytes.subarray(ptr + 46, ptr + 46 + nameLen));
    const lNameLen = readU16(bytes, localOff + 26);
    const lExtraLen = readU16(bytes, localOff + 28);
    const dataOff = localOff + 30 + lNameLen + lExtraLen;
    entries.set(name, { method, uncompSize, data: bytes.subarray(dataOff, dataOff + compSize) });
    ptr += 46 + nameLen + extraLen + commentLen;
  }
  const mf = entries.get('manifest.json');
  if (!mf || !mf.uncompSize) fail('WBS missing manifest.json.');
  let rawJson;
  if (mf.method === 0) rawJson = mf.data;
  else if (mf.method === 8 && typeof DecompressionStream === 'function') {
    const stream = new Blob([mf.data]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
    rawJson = new Uint8Array(await new Response(stream).arrayBuffer());
  } else fail('Unsupported WBS manifest compression.');
  let doc;
  try { doc = JSON.parse(dec.decode(rawJson)); } catch { fail('WBS manifest.json invalid JSON.'); }
  if (doc?.meta?.packaging !== 'wbs-zip-v1') fail('WBS packaging version mismatch.');
  const refs = new Set();
  collectManifestBlobRefs(doc, refs);
  for (const ref of refs) {
    const key = ref.startsWith('blobs/') ? ref : `blobs/${ref}`;
    const entry = entries.get(key);
    if (!entry || !entry.uncompSize) fail(`WBS missing referenced blob ${ref}.`);
  }
}

/**
 * Shared pipeline:
 *   validateExportOptions -> CommandRegistry.runExporter -> normalizeRawExport
 *   -> budget check (BEFORE base64) -> validateExportArtifact -> optional serialize.
 */
export async function runExportPipeline({
  registry,
  format = 'glb',
  target = null,
  options = {},
  serialize = true,
  maxBinaryBytes = MAX_EXPORT_BINARY_BYTES,
  maxTextBytes = MAX_EXPORT_TEXT_BYTES,
  validate = true,
} = {}) {
  const spec = EXPORT_FORMAT_SPECS[format];
  if (!spec) throw Object.assign(new Error('Unsupported export format.'), { code: 'E_INVALID_ARG' });
  const normalizedOpts = {
    compression: 'none',
    meshoptLevel: 'medium',
    webpQuality: 0.85,
    maxTextureSize: 1024,
    lossyDataMaps: false,
    ...options,
    format,
    download: false,
    quiet: true,
  };
  assertExportActive(normalizedOpts);
  validateExportOptions(normalizedOpts);
  if (!registry || typeof registry.runExporter !== 'function' || !registry.getExporter?.(format)) {
    throw Object.assign(new Error(`Exporter "${format}" is not registered on CommandRegistry.`), { code: 'E_UNSUPPORTED' });
  }
  if (spec.forceTextBinaryFalse || !spec.binary) {
    normalizedOpts.binary = false;
  } else if (format === 'glb') {
    normalizedOpts.binary = true;
  } else if (format === 'fbx') {
    normalizedOpts.format = 'binary';
  }
  const rawRes = await registry.runExporter(format, target, normalizedOpts);
  assertExportActive(normalizedOpts);
  const artifact = normalizeRawExport(format, rawRes);
  const budget = artifact.isBase64 ? maxBinaryBytes : maxTextBytes;
  if (Number.isFinite(budget) && artifact.sizeBytes > budget) {
    throw Object.assign(new Error(`Export payload exceeds ${budget} bytes.`), { code: 'E_TOO_LARGE' });
  }
  if (validate) {
    validateExportArtifact(format, artifact.isBase64 ? artifact.bytes : artifact.text, artifact.compressionStats);
    if (format === 'wbs' && artifact.bytes) {
      await verifyWbsManifestAndBlobs(artifact.bytes);
    }
  }
  assertExportActive(normalizedOpts);
  if (!serialize) return artifact;
  const content = artifact.isBase64
    ? exportBase64(artifact.bytes, normalizedOpts, maxBinaryBytes)
    : artifact.text;
  assertExportActive(normalizedOpts);
  return {
    format: artifact.format,
    filename: artifact.filename,
    mimeType: artifact.mimeType,
    isBase64: artifact.isBase64,
    sizeBytes: artifact.sizeBytes,
    compressionStats: artifact.compressionStats,
    content,
  };
}

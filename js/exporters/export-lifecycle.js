// Shared by the Edge boundary, browser bridge, AgentAPI, StudioExporter and tests.
// Zero DOM / zero Three.js dependencies. Do not coerce untrusted input or reflect it.
export const MAX_EXPORT_BINARY_BYTES = 24 * 1024 * 1024;
export const MAX_EXPORT_TEXT_BYTES = 32 * 1024 * 1024;

export const EXPORT_FORMAT_SPECS = Object.freeze({
  glb: Object.freeze({ format: 'glb', binary: true, mimeType: 'model/gltf-binary', compression: true, extensions: Object.freeze(['glb']) }),
  gltf: Object.freeze({ format: 'gltf', binary: false, mimeType: 'model/gltf+json', compression: false, extensions: Object.freeze(['gltf']) }),
  obj: Object.freeze({ format: 'obj', binary: false, mimeType: 'text/plain;charset=utf-8', compression: false, extensions: Object.freeze(['obj']) }),
  stl: Object.freeze({ format: 'stl', binary: false, mimeType: 'text/plain;charset=utf-8', compression: false, forceTextBinaryFalse: true, extensions: Object.freeze(['stl']) }),
  ply: Object.freeze({ format: 'ply', binary: false, mimeType: 'text/plain;charset=utf-8', compression: false, forceTextBinaryFalse: true, extensions: Object.freeze(['ply']) }),
  json: Object.freeze({ format: 'json', binary: false, mimeType: 'application/json', compression: false, extensions: Object.freeze(['json']) }),
  fbx: Object.freeze({ format: 'fbx', binary: true, mimeType: 'application/octet-stream', compression: false, extensions: Object.freeze(['fbx']) }),
  usdz: Object.freeze({ format: 'usdz', binary: true, mimeType: 'model/vnd.usdz+zip', compression: false, extensions: Object.freeze(['usdz']) }),
  '3mf': Object.freeze({ format: '3mf', binary: true, mimeType: 'model/3mf', compression: false, extensions: Object.freeze(['3mf']) }),
  step: Object.freeze({ format: 'step', binary: false, mimeType: 'application/step;charset=utf-8', compression: false, extensions: Object.freeze(['step', 'stp']) }),
  bvh: Object.freeze({ format: 'bvh', binary: false, mimeType: 'text/plain;charset=utf-8', compression: false, extensions: Object.freeze(['bvh']) }),
  wbs: Object.freeze({ format: 'wbs', binary: true, mimeType: 'application/zip', compression: false, extensions: Object.freeze(['wbs']) }),
});

export const SUPPORTED_EXPORT_FORMATS = Object.freeze(Object.keys(EXPORT_FORMAT_SPECS));
export const BINARY_EXPORT_FORMATS = Object.freeze(
  SUPPORTED_EXPORT_FORMATS.filter((f) => EXPORT_FORMAT_SPECS[f].binary),
);

export function utf8ByteLength(text) {
  return new TextEncoder().encode(String(text || '')).byteLength;
}

export function validateExportOptions({
  format = 'glb', compression = 'none', meshoptLevel = 'medium', selectionSpace = 'world',
  webpQuality = 0.85, maxTextureSize = 1024, lossyDataMaps = false, quiet = false, binary,
} = {}) {
  const invalid = message => { throw Object.assign(new Error(message), { code: 'E_INVALID_ARG' }); };
  if (!['world', 'local'].includes(selectionSpace)) invalid('Unsupported selection coordinate space.');
  if (typeof format !== 'string' || !Object.hasOwn(EXPORT_FORMAT_SPECS, format)) invalid('Unsupported export format.');
  if (!['none', 'auto', 'quantize', 'quantize_webp', 'meshopt', 'meshopt_webp'].includes(compression)) {
    invalid('Unsupported GLB compression mode.');
  }
  if (format !== 'glb' && compression !== 'none') invalid('Compression requires GLB format.');
  if (!['medium', 'high'].includes(meshoptLevel)) invalid('meshoptLevel must be medium or high.');
  if (!Number.isFinite(webpQuality) || webpQuality < 0 || webpQuality > 1) invalid('webpQuality must be between 0 and 1.');
  if (!Number.isInteger(maxTextureSize) || maxTextureSize < 64 || maxTextureSize > 4096) {
    invalid('maxTextureSize must be an integer between 64 and 4096.');
  }
  if (typeof quiet !== 'boolean') invalid('quiet must be a boolean.');
  if (typeof lossyDataMaps !== 'boolean') invalid('lossyDataMaps must be a boolean.');
  if (binary !== undefined) {
    if (typeof binary !== 'boolean') invalid('binary must be a boolean.');
    if ((format === 'stl' || format === 'ply') && binary !== false) invalid(`${format.toUpperCase()} MCP/Agent export uses text contract (binary: false).`);
  }
}

function abortError(timeout) {
  return Object.assign(new Error(timeout ? 'Export deadline exceeded.' : 'Export cancelled.'), {
    name: 'AbortError', code: timeout ? 'E_TIMEOUT' : 'E_CANCELLED',
  });
}

// deadlineAtMs is the host's own absolute deadline, never a remote wall clock.
// Check it even for synchronous work: the timeout task may not have run yet.
export function assertExportActive({ signal, deadlineAtMs } = {}) {
  if (signal?.aborted) {
    throw abortError(signal.reason?.code === 'E_TIMEOUT' || signal.reason?.name === 'TimeoutError');
  }
  if (Number.isFinite(deadlineAtMs) && Date.now() >= deadlineAtMs) throw abortError(true);
}

// Settle the caller immediately, without pretending to stop an in-flight codec.
// The stage still owns any borrowed resources until its real callback/finally.
export async function runExportStage(options, start) {
  assertExportActive(options);
  const { signal, deadlineAtMs } = options;
  if (!signal && !Number.isFinite(deadlineAtMs)) return start();
  return new Promise((resolve, reject) => {
    let timer;
    const finish = (settle, value) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      try {
        assertExportActive(options);
        settle(value);
      } catch (err) { reject(err); }
    };
    const onAbort = () => finish(reject, abortError(false));
    signal?.addEventListener('abort', onAbort, { once: true });
    if (Number.isFinite(deadlineAtMs)) {
      timer = setTimeout(() => finish(reject, abortError(true)), Math.max(0, deadlineAtMs - Date.now()));
    }
    try {
      Promise.resolve(start()).then(value => finish(resolve, value), err => finish(reject, err));
    } catch (err) { finish(reject, err); }
  });
}

// Never leak raw parser messages, file paths, or user-controlled abort reasons
// through a public AgentAPI or MCP response.
export function exportFailure(error) {
  const messages = {
    E_INVALID_ARG: 'Invalid export format, compression or options.',
    E_NOT_FOUND: 'Requested export target was not found.',
    E_TIMEOUT: 'Export deadline exceeded.',
    E_CANCELLED: 'Export cancelled.',
    E_BUSY: 'An export is already in progress.',
    E_TOO_LARGE: 'Export payload exceeds size limit.',
    E_UNSUPPORTED: 'Exporter is unavailable.',
    E_EXPORT: 'Model export failed.',
  };
  const code = typeof error?.code === 'string' && Object.hasOwn(messages, error.code) ? error.code : 'E_EXPORT';
  return {
    code,
    message: messages[code],
    ...(error?.outcomeUnknown === true ? { outcomeUnknown: true } : {}),
  };
}

export function exportBase64(buffer, options, maxBytes = MAX_EXPORT_BINARY_BYTES) {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  if (!bytes.byteLength) throw Object.assign(new Error('Empty binary export.'), { code: 'E_EXPORT' });
  if (Number.isFinite(maxBytes) && bytes.byteLength > maxBytes) {
    throw Object.assign(new Error(`Binary export exceeds ${maxBytes} bytes.`), { code: 'E_TOO_LARGE' });
  }
  let binary = '';
  for (let i = 0; i < bytes.byteLength; i += 8192) {
    assertExportActive(options);
    binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
  }
  assertExportActive(options);
  const content = btoa(binary);
  assertExportActive(options);
  return content;
}

function readU32LE(bytes, off) {
  return (bytes[off] | (bytes[off + 1] << 8) | (bytes[off + 2] << 16) | (bytes[off + 3] << 24)) >>> 0;
}

function readU16LE(bytes, off) {
  return bytes[off] | (bytes[off + 1] << 8);
}

// Lightweight ZIP local+central directory parser (zero deps; works in Workers/Node/Browser).
function parseZipEntriesLite(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength < 22) return null;
  if (bytes[0] !== 0x50 || bytes[1] !== 0x4b || bytes[2] !== 0x03 || bytes[3] !== 0x04) return null;
  let eocd = -1;
  const minOff = Math.max(0, bytes.byteLength - 65557);
  for (let i = bytes.byteLength - 22; i >= minOff; i -= 1) {
    if (bytes[i] === 0x50 && bytes[i + 1] === 0x4b && bytes[i + 2] === 0x05 && bytes[i + 3] === 0x06) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) return null;
  const totalEntries = readU16LE(bytes, eocd + 10);
  const cdOffset = readU32LE(bytes, eocd + 16);
  const entries = [];
  const dec = new TextDecoder();
  let ptr = cdOffset;
  for (let i = 0; i < totalEntries; i += 1) {
    if (ptr + 46 > bytes.byteLength || readU32LE(bytes, ptr) !== 0x02014b50) return null;
    const method = readU16LE(bytes, ptr + 10);
    const compSize = readU32LE(bytes, ptr + 20);
    const uncompSize = readU32LE(bytes, ptr + 24);
    const nameLen = readU16LE(bytes, ptr + 28);
    const extraLen = readU16LE(bytes, ptr + 30);
    const commentLen = readU16LE(bytes, ptr + 32);
    const localOff = readU32LE(bytes, ptr + 42);
    if (ptr + 46 + nameLen + extraLen + commentLen > bytes.byteLength) return null;
    const name = dec.decode(bytes.subarray(ptr + 46, ptr + 46 + nameLen));
    if (localOff + 30 > bytes.byteLength || readU32LE(bytes, localOff) !== 0x04034b50) return null;
    const lNameLen = readU16LE(bytes, localOff + 26);
    const lExtraLen = readU16LE(bytes, localOff + 28);
    const dataOffset = localOff + 30 + lNameLen + lExtraLen;
    if (dataOffset + compSize > bytes.byteLength) return null;
    entries.push({ name, method, compSize, uncompSize, dataOffset, data: bytes.subarray(dataOffset, dataOffset + compSize) });
    ptr += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

function collectBlobRefs(value, out) {
  if (!value || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    for (const item of value) collectBlobRefs(item, out);
    return;
  }
  if (typeof value.$blobRef === 'string') out.add(value.$blobRef);
  if (typeof value.__blobRef === 'string') out.add(value.__blobRef);
  if (typeof value.blobRef === 'string') out.add(value.blobRef);
  for (const v of Object.values(value)) collectBlobRefs(v, out);
}

/**
 * Validates structural integrity of an exported artifact (rejects empty or truncated
 * payloads even when header/magic bytes are valid). Returns { valid: true, byteLength }.
 */
export function validateExportArtifact(format, raw, compressionStats = null) {
  const fail = (reason) => { throw Object.assign(new Error(reason), { code: 'E_EXPORT' }); };
  const spec = EXPORT_FORMAT_SPECS[format];
  if (!spec) fail('Unsupported format.');
  if (spec.binary) {
    const bytes = raw instanceof Uint8Array ? raw : (raw instanceof ArrayBuffer ? new Uint8Array(raw) : null);
    if (!bytes || !bytes.byteLength) fail('Empty binary artifact.');
    if (format === 'glb') {
      if (bytes.byteLength < 28) fail('Truncated GLB.');
      if (readU32LE(bytes, 0) !== 0x46546c67 || readU32LE(bytes, 4) !== 2) fail('Invalid GLB header.');
      const total = readU32LE(bytes, 8);
      if (total !== bytes.byteLength) fail('GLB length mismatch.');
      const jsonLen = readU32LE(bytes, 12);
      if (readU32LE(bytes, 16) !== 0x4e4f534a || !jsonLen || 20 + jsonLen > total) fail('Invalid GLB JSON chunk.');
      let doc;
      try { doc = JSON.parse(new TextDecoder().decode(bytes.subarray(20, 20 + jsonLen))); } catch { fail('Corrupt GLB JSON.'); }
      if (doc?.asset?.version !== '2.0' || !Array.isArray(doc.buffers) || !doc.buffers.length || !doc.buffers[0]) fail('Invalid GLB document.');
      if (20 + jsonLen < total) {
        const binOff = 20 + jsonLen;
        if (binOff + 8 > total || readU32LE(bytes, binOff + 4) !== 0x004e4942) fail('Invalid GLB BIN chunk.');
        if (binOff + 8 + readU32LE(bytes, binOff) !== total) fail('GLB BIN chunk size mismatch.');
      }
      if (compressionStats && Number.isFinite(compressionStats.compressedBytes) && compressionStats.compressedBytes !== bytes.byteLength) {
        fail('GLB compressionStats mismatch.');
      }
      return { valid: true, byteLength: bytes.byteLength };
    }
    if (format === 'fbx') {
      const magic = new TextDecoder().decode(bytes.subarray(0, 21));
      if (bytes.byteLength < 256 || magic !== 'Kaydara FBX Binary  \x00') fail('Invalid or truncated FBX.');
      const probe = new TextDecoder('latin1').decode(bytes.subarray(0, Math.min(bytes.byteLength, 65536)));
      if (!probe.includes('FBXHeaderExtension')) fail('FBX missing header extension.');
      return { valid: true, byteLength: bytes.byteLength };
    }
    const entries = parseZipEntriesLite(bytes);
    if (!entries || !entries.length) fail(`Invalid ${format.toUpperCase()} ZIP archive.`);
    if (format === 'usdz') {
      for (const e of entries) {
        if (e.method !== 0) fail('USDZ entries must be uncompressed (method 0).');
        if (e.dataOffset % 64 !== 0) fail('USDZ payload is not 64-byte aligned.');
      }
      const usda = entries.find((e) => e.name.toLowerCase().endsWith('.usda'));
      if (!usda || !usda.uncompSize) fail('USDZ missing model.usda.');
      const text = new TextDecoder().decode(usda.data);
      if (!text.includes('def ') || (!text.includes('points') && !text.includes('Xform'))) fail('USDZ USDA content incomplete.');
      return { valid: true, byteLength: bytes.byteLength };
    }
    if (format === '3mf') {
      const names = new Set(entries.map((e) => e.name));
      for (const reqName of ['[Content_Types].xml', '_rels/.rels', '3D/3dmodel.model']) {
        const entry = entries.find((e) => e.name === reqName);
        if (!names.has(reqName) || !entry?.uncompSize) fail(`3MF missing ${reqName}.`);
      }
      return { valid: true, byteLength: bytes.byteLength };
    }
    if (format === 'wbs') {
      const mf = entries.find((e) => e.name === 'manifest.json');
      if (!mf || !mf.uncompSize) fail('WBS missing manifest.json.');
      if (mf.method === 0) {
        let doc;
        try { doc = JSON.parse(new TextDecoder().decode(mf.data)); } catch { fail('WBS manifest.json invalid JSON.'); }
        if (doc?.meta?.packaging !== 'wbs-zip-v1') fail('WBS packaging version mismatch.');
        const refs = new Set();
        collectBlobRefs(doc, refs);
        const byName = new Map(entries.map((e) => [e.name, e]));
        for (const ref of refs) {
          const entry = byName.get(ref.startsWith('blobs/') ? ref : `blobs/${ref}`);
          if (!entry || !entry.uncompSize) fail(`WBS missing referenced blob ${ref}.`);
        }
      }
      return { valid: true, byteLength: bytes.byteLength };
    }
  }
  const text = typeof raw === 'string' ? raw : '';
  const byteLength = utf8ByteLength(text);
  if (!text || !byteLength) fail('Empty text artifact.');
  if (format === 'gltf' || format === 'json') {
    let doc;
    try { doc = JSON.parse(text); } catch { fail(`Invalid ${format.toUpperCase()} JSON.`); }
    if (!doc || typeof doc !== 'object' || Array.isArray(doc)) fail(`Invalid ${format.toUpperCase()} root object.`);
    if (format === 'gltf') {
      if (doc.asset?.version !== '2.0') fail('glTF missing asset.version 2.0.');
      if (!(Array.isArray(doc.meshes) && doc.meshes.length > 0) && !(Array.isArray(doc.nodes) && doc.nodes.length > 0)) {
        fail('glTF contains no meshes or nodes.');
      }
    }
    if (format === 'json' && !('meta' in doc) && !('objects' in doc)) fail('Project JSON missing meta/objects.');
  } else if (format === 'obj') {
    if (!/^v\s+/m.test(text) || !/^f\s+/m.test(text)) fail('OBJ missing vertices or faces.');
  } else if (format === 'stl') {
    if (!/^solid\b/.test(text.trimStart()) || !/\bfacet normal\b/.test(text) || !/\bvertex\b/.test(text) || !/\bendsolid\b/.test(text.trimEnd())) {
      fail('STL missing valid ASCII facets or endsolid.');
    }
  } else if (format === 'ply') {
    const m = text.match(/element\s+vertex\s+(\d+)/);
    const hdrEnd = text.indexOf('end_header');
    if (!/^ply\r?\n/.test(text) || !m || Number(m[1]) <= 0 || hdrEnd < 0 || !text.slice(hdrEnd + 10).trim()) {
      fail('PLY missing header, positive vertex count or body.');
    }
  } else if (format === 'step') {
    const trimmed = text.trim();
    if (!trimmed.startsWith('ISO-10303-21;') || !trimmed.includes('HEADER;') || !trimmed.includes('DATA;') || !/^#\d+\s*=/m.test(trimmed) || !trimmed.endsWith('END-ISO-10303-21;')) {
      fail('STEP missing ISO-10303-21 sections or entities.');
    }
  } else if (format === 'bvh') {
    const framesMatch = text.match(/Frames:\s*(\d+)/);
    const ftIdx = text.indexOf('Frame Time:');
    if (!text.includes('HIERARCHY') || !text.includes('ROOT ') || !text.includes('MOTION') || !framesMatch || Number(framesMatch[1]) <= 0 || ftIdx < 0) {
      fail('BVH missing hierarchy or motion frames.');
    }
    const rows = text.slice(text.indexOf('\n', ftIdx) + 1).trim().split(/\r?\n/).filter(Boolean);
    if (rows.length < Number(framesMatch[1])) fail('BVH truncated motion frames.');
  }
  return { valid: true, byteLength };
}

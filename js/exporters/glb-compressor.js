/**
 * Client-side GLB Export Compressor
 * File: js/exporters/glb-compressor.js
 *
 * Implements zero-dependency glTF 2.0 binary (.glb) compression:
 * - KHR_mesh_quantization (POSITION -> normalized SHORT, NORMAL -> normalized BYTE, TEXCOORD -> normalized UNSIGNED_SHORT)
 * - EXT_texture_webp (lossless/lossy-safe WebP encoding for embedded color/emissive maps)
 * - Binary bufferView compaction & 4-byte alignment
 */

import { assertExportActive, runExportStage } from './export-lifecycle.js';

const GLB_MAGIC = 0x46546C67; // 'glTF'
const GLB_VERSION = 2;
const CHUNK_JSON = 0x4E4F534A; // 'JSON'
const CHUNK_BIN = 0x004E4942; // 'BIN\0'

const COMPONENT_BYTE = 5120;
const COMPONENT_SHORT = 5122;
const COMPONENT_UNSIGNED_SHORT = 5123;
const COMPONENT_FLOAT = 5126;
const TARGET_ARRAY_BUFFER = 34962;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder('utf-8');

function toUint8Array(input) {
  if (input instanceof ArrayBuffer) return new Uint8Array(input);
  if (ArrayBuffer.isView(input)) {
    return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  }
  throw new TypeError('Expected ArrayBuffer or ArrayBufferView for GLB data.');
}

function clamp(val, min, max) {
  return val < min ? min : (val > max ? max : val);
}

function addUniqueString(arr, value) {
  if (!arr.includes(value)) arr.push(value);
}

/**
 * Parse a glTF 2.0 Binary (.glb) buffer into its JSON object and BIN bytes.
 * @param {ArrayBuffer|ArrayBufferView} arrayBuffer
 * @returns {{ json: Object, binBytes: Uint8Array }}
 */
export function parseGlb(arrayBuffer, { copyBin = true } = {}) {
  const bytes = toUint8Array(arrayBuffer);
  if (bytes.byteLength < 20) {
    throw new Error(`Invalid GLB: buffer too small (${bytes.byteLength} bytes).`);
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const magic = view.getUint32(0, true);
  if (magic !== GLB_MAGIC) {
    throw new Error(`Invalid GLB magic: 0x${magic.toString(16)} (expected 0x46546c67).`);
  }
  const version = view.getUint32(4, true);
  if (version !== GLB_VERSION) {
    throw new Error(`Unsupported GLB version: ${version} (expected 2).`);
  }
  const totalLength = view.getUint32(8, true);
  if (totalLength < 20 || totalLength > bytes.byteLength) {
    throw new Error(`Invalid GLB length: ${totalLength} (buffer has ${bytes.byteLength} bytes).`);
  }

  const jsonChunkLen = view.getUint32(12, true);
  const jsonChunkType = view.getUint32(16, true);
  if (jsonChunkType !== CHUNK_JSON) {
    throw new Error(`Invalid GLB chunk 0 type: 0x${jsonChunkType.toString(16)} (expected JSON).`);
  }
  if (20 + jsonChunkLen > totalLength) {
    throw new Error('Invalid GLB: JSON chunk exceeds declared GLB length.');
  }

  const jsonRaw = textDecoder.decode(bytes.subarray(20, 20 + jsonChunkLen));
  const jsonTrimmed = jsonRaw.replace(/[\s\0]+$/, '');
  const json = JSON.parse(jsonTrimmed);

  let binBytes = new Uint8Array(0);
  let offset = 20 + jsonChunkLen;
  while (offset + 8 <= totalLength) {
    const chunkLen = view.getUint32(offset, true);
    const chunkType = view.getUint32(offset + 4, true);
    if (offset + 8 + chunkLen > totalLength) {
      throw new Error('Invalid GLB: chunk exceeds declared GLB length.');
    }
    if (chunkType === CHUNK_BIN) {
      const body = bytes.subarray(offset + 8, offset + 8 + chunkLen);
      binBytes = copyBin ? new Uint8Array(body) : body;
      break;
    }
    offset += 8 + chunkLen;
  }

  return { json, binBytes };
}

/**
 * Pack a glTF JSON object and optional BIN bytes into a valid glTF 2.0 Binary (.glb) ArrayBuffer.
 * @param {Object} json
 * @param {Uint8Array|ArrayBuffer|ArrayBufferView|null} [binBytes]
 * @returns {ArrayBuffer}
 */
export function packGlb(json, binBytes = null) {
  const jsonRaw = textEncoder.encode(JSON.stringify(json));
  const jsonLen = (jsonRaw.byteLength + 3) & ~3;

  const bin = binBytes
    ? (binBytes instanceof Uint8Array ? binBytes : toUint8Array(binBytes))
    : new Uint8Array(0);
  const binLen = bin.byteLength > 0 ? ((bin.byteLength + 3) & ~3) : 0;

  const totalLength = 12 + 8 + jsonLen + (binLen > 0 ? 8 + binLen : 0);
  const out = new Uint8Array(totalLength);
  const view = new DataView(out.buffer);

  view.setUint32(0, GLB_MAGIC, true);
  view.setUint32(4, GLB_VERSION, true);
  view.setUint32(8, totalLength, true);

  view.setUint32(12, jsonLen, true);
  view.setUint32(16, CHUNK_JSON, true);
  out.set(jsonRaw, 20);
  for (let i = 20 + jsonRaw.byteLength; i < 20 + jsonLen; i++) {
    out[i] = 0x20;
  }

  if (binLen > 0) {
    const binHeaderOffset = 20 + jsonLen;
    view.setUint32(binHeaderOffset, binLen, true);
    view.setUint32(binHeaderOffset + 4, CHUNK_BIN, true);
    out.set(bin, binHeaderOffset + 8);
  }

  return out.buffer;
}

/**
 * Default browser WebP encoder using ImageBitmap + OffscreenCanvas (with HTMLCanvasElement fallback).
 * Returns null gracefully when WebP encoding is unsupported or unavailable (e.g. Node.js without hook).
 */
async function defaultEncodeWebp(bytes, mimeType, quality, options) {
  if (typeof createImageBitmap !== 'function' || typeof Blob === 'undefined') {
    return null;
  }
  let bitmap = null;
  try {
    const srcBlob = new Blob([bytes], { type: mimeType || 'image/png' });
    // Keep ownership of the actual decode even if the outer caller has left.
    bitmap = await createImageBitmap(srcBlob);
    assertExportActive(options);
    const width = bitmap.width;
    const height = bitmap.height;
    if (!width || !height) return null;

    let outBlob = null;
    if (typeof OffscreenCanvas !== 'undefined') {
      const canvas = new OffscreenCanvas(width, height);
      const ctx = canvas.getContext('2d');
      if (!ctx) return null;
      ctx.drawImage(bitmap, 0, 0);
      if (typeof canvas.convertToBlob === 'function') {
        outBlob = await runExportStage(options, () => canvas.convertToBlob({ type: 'image/webp', quality }));
      }
    } else if (typeof document !== 'undefined') {
      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext('2d');
      if (!ctx) return null;
      ctx.drawImage(bitmap, 0, 0);
      outBlob = await runExportStage(options, () => new Promise(resolve => canvas.toBlob(resolve, 'image/webp', quality)));
    }

    assertExportActive(options);
    if (!outBlob || outBlob.type !== 'image/webp') return null;
    const data = await runExportStage(options, () => outBlob.arrayBuffer());
    assertExportActive(options);
    return new Uint8Array(data);
  } finally {
    try { bitmap?.close?.(); } catch (_) {}
  }
}

function composeTRS(translation, rotation, scale) {
  const tx = translation ? translation[0] : 0;
  const ty = translation ? translation[1] : 0;
  const tz = translation ? translation[2] : 0;

  const rx = rotation ? rotation[0] : 0;
  const ry = rotation ? rotation[1] : 0;
  const rz = rotation ? rotation[2] : 0;
  const rw = rotation ? rotation[3] : 1;

  const sx = scale ? scale[0] : 1;
  const sy = scale ? scale[1] : 1;
  const sz = scale ? scale[2] : 1;

  const x2 = rx + rx;
  const y2 = ry + ry;
  const z2 = rz + rz;
  const xx = rx * x2;
  const xy = rx * y2;
  const xz = rx * z2;
  const yy = ry * y2;
  const yz = ry * z2;
  const zz = rz * z2;
  const wx = rw * x2;
  const wy = rw * y2;
  const wz = rw * z2;

  return [
    (1 - (yy + zz)) * sx,
    (xy + wz) * sx,
    (xz - wy) * sx,
    0,
    (xy - wz) * sy,
    (1 - (xx + zz)) * sy,
    (yz + wx) * sy,
    0,
    (xz + wy) * sz,
    (yz - wx) * sz,
    (1 - (xx + yy)) * sz,
    0,
    tx,
    ty,
    tz,
    1,
  ];
}

function mulMat4(a, b) {
  const out = new Array(16);
  for (let col = 0; col < 4; col++) {
    const b0 = b[col * 4];
    const b1 = b[col * 4 + 1];
    const b2 = b[col * 4 + 2];
    const b3 = b[col * 4 + 3];
    for (let row = 0; row < 4; row++) {
      out[col * 4 + row] =
        a[row] * b0 +
        a[4 + row] * b1 +
        a[8 + row] * b2 +
        a[12 + row] * b3;
    }
  }
  return out;
}

function expectedTightBytes(acc) {
  if (!acc || acc.componentType !== COMPONENT_FLOAT) return 0;
  if (acc.type === 'VEC3') return 12;
  if (acc.type === 'VEC2') return 8;
  if (acc.type === 'VEC4') return 16;
  if (acc.type === 'SCALAR') return 4;
  return 0;
}

function readFloatVecAccessor(acc, expectedType, bufferViews, bvSlices) {
  if (!acc || acc.componentType !== COMPONENT_FLOAT || acc.type !== expectedType || acc.sparse !== undefined) {
    return null;
  }
  const numComps = expectedType === 'VEC3' ? 3 : (expectedType === 'VEC2' ? 2 : 0);
  if (!numComps || typeof acc.bufferView !== 'number') return null;
  const bv = bufferViews[acc.bufferView];
  const slice = bvSlices[acc.bufferView];
  if (!bv || !slice) return null;
  const tightBytes = numComps * 4;
  if (bv.byteStride !== undefined && bv.byteStride !== tightBytes) return null;
  const byteOffset = acc.byteOffset || 0;
  const count = acc.count || 0;
  if (count <= 0 || byteOffset + count * tightBytes > slice.byteLength) return null;

  const dv = new DataView(slice.buffer, slice.byteOffset + byteOffset, count * tightBytes);
  const out = new Float32Array(count * numComps);
  for (let i = 0; i < out.length; i++) {
    const val = dv.getFloat32(i * 4, true);
    if (!Number.isFinite(val)) return null;
    out[i] = val;
  }
  return out;
}

function hasInterleavedStride(acc, bufferViews) {
  if (!acc || typeof acc.bufferView !== 'number') return false;
  const bv = bufferViews[acc.bufferView];
  if (!bv || bv.byteStride === undefined) return false;
  const tight = expectedTightBytes(acc);
  return tight > 0 ? bv.byteStride !== tight : true;
}

/**
 * Optimize & compress a binary GLB using @gltf-transform + meshoptimizer (lazy-loaded).
 */
export async function optimizeGlbWithTransform(arrayBuffer, options = {}) {
  const mod = await runExportStage(options, () => import('./gltf-transform-pipeline.js'));
  assertExportActive(options);
  return mod.optimizeGlbWithTransform(arrayBuffer, options);
}

/**
 * Compress a glTF 2.0 Binary (.glb) ArrayBuffer using KHR_mesh_quantization, EXT_meshopt_compression, and/or EXT_texture_webp.
 * @param {ArrayBuffer|ArrayBufferView} arrayBuffer
 * @param {Object} [options]
 * @param {boolean} [options.quantize=true]
 * @param {boolean} [options.meshopt=false]
 * @param {'medium'|'high'} [options.meshoptLevel='medium']
 * @param {number|null} [options.simplifyRatio=null]
 * @param {boolean} [options.webp=false]
 * @param {number} [options.webpQuality=0.85]
 * @param {boolean} [options.lossyDataMaps=false]
 * @param {Function|null} [options.encodeWebp=null]
 * @returns {Promise<{ buffer: ArrayBuffer, stats: { rawBytes: number, compressedBytes: number, savingsPct: number, quantizedMeshes: number, quantizedNormals: number, quantizedUvs: number, webpImages: number, meshoptCompressed?: boolean } }>}
 */
export async function compressGlbBuffer(arrayBuffer, options = {}) {
  assertExportActive(options);
  const {
    signal, deadlineAtMs,
    quantize = true,
    meshopt = false,
    meshoptLevel = 'medium',
    simplifyRatio = null,
    simplifyError = 0.001,
    dedup = false,
    prune = false,
    webp = false,
    webpQuality = 0.85,
    lossyDataMaps = false,
    encodeWebp = null,
  } = options || {};

  const rawView = toUint8Array(arrayBuffer);
  const rawBytes = rawView.byteLength;

  if (meshopt) {
    let stageBuf = rawView;
    let encodedWebpCount = 0;
    if (webp) {
      const webpPass = await compressGlbBuffer(rawView, {
        quantize: false,
        meshopt: false,
        webp: true,
        webpQuality,
        lossyDataMaps,
        encodeWebp,
        signal, deadlineAtMs,
      });
      assertExportActive(options);
      stageBuf = webpPass.buffer;
      encodedWebpCount = webpPass.stats?.webpImages || 0;
    }
    const { buffer, stats: txStats } = await optimizeGlbWithTransform(stageBuf, {
      dedup,
      prune,
      quantize,
      meshopt: true,
      meshoptLevel,
      simplifyRatio,
      simplifyError,
      signal, deadlineAtMs,
    });
    assertExportActive(options);
    const compressedBytes = buffer.byteLength;
    const savingsPct = rawBytes > 0 ? ((rawBytes - compressedBytes) / rawBytes) * 100 : 0;
    return {
      buffer,
      stats: {
        rawBytes,
        compressedBytes,
        savingsPct,
        quantizedMeshes: txStats.quantizedMeshes,
        quantizedNormals: txStats.quantizedNormals,
        quantizedUvs: txStats.quantizedUvs,
        webpImages: encodedWebpCount,
        meshoptCompressed: txStats.extensionsUsed.includes('EXT_meshopt_compression'),
        extensionsUsed: txStats.extensionsUsed || [],
      },
    };
  }

  const { json: gltf, binBytes } = parseGlb(rawView);

  if (!Array.isArray(gltf.bufferViews)) gltf.bufferViews = [];
  if (!Array.isArray(gltf.accessors)) gltf.accessors = [];
  const bufferViews = gltf.bufferViews;
  const accessors = gltf.accessors;

  const bvSlices = bufferViews.map((bv) => {
    const off = bv.byteOffset || 0;
    const len = bv.byteLength || 0;
    const end = Math.min(off + len, binBytes.byteLength);
    const start = Math.min(off, end);
    return binBytes.subarray(start, end);
  });

  const allocBufferView = (bytes, { target, byteStride } = {}) => {
    const bv = { buffer: 0, byteOffset: 0, byteLength: bytes.byteLength };
    if (target !== undefined) bv.target = target;
    if (byteStride !== undefined) bv.byteStride = byteStride;
    const idx = bufferViews.length;
    bufferViews.push(bv);
    bvSlices.push(bytes);
    return idx;
  };

  let quantizedMeshes = 0;
  let quantizedNormals = 0;
  let quantizedUvs = 0;
  let webpImages = 0;

  // --- Pass 1: KHR_mesh_quantization ---
  if (quantize && Array.isArray(gltf.meshes) && Array.isArray(gltf.nodes)) {
    const animatedNodes = new Set();
    if (Array.isArray(gltf.animations)) {
      for (const anim of gltf.animations) {
        for (const ch of anim?.channels || []) {
          if (typeof ch?.target?.node === 'number') {
            animatedNodes.add(ch.target.node);
          }
        }
      }
    }

    // Track accessor ownership so shared accessors across different meshes are cloned instead of corrupted.
    const accessorExternalRefs = new Set();
    const accessorMeshSet = new Map();
    const markAccMesh = (accIdx, meshIdx) => {
      if (typeof accIdx !== 'number') return;
      let set = accessorMeshSet.get(accIdx);
      if (!set) {
        set = new Set();
        accessorMeshSet.set(accIdx, set);
      }
      set.add(meshIdx);
    };
    for (let mIdx = 0; mIdx < gltf.meshes.length; mIdx++) {
      const mesh = gltf.meshes[mIdx];
      for (const prim of mesh?.primitives || []) {
        if (typeof prim?.indices === 'number') markAccMesh(prim.indices, mIdx);
        for (const accIdx of Object.values(prim?.attributes || {})) {
          markAccMesh(accIdx, mIdx);
        }
        for (const tgt of prim?.targets || []) {
          for (const accIdx of Object.values(tgt || {})) {
            markAccMesh(accIdx, mIdx);
          }
        }
      }
    }
    for (const skin of gltf.skins || []) {
      if (typeof skin?.inverseBindMatrices === 'number') accessorExternalRefs.add(skin.inverseBindMatrices);
    }
    for (const anim of gltf.animations || []) {
      for (const sampler of anim?.samplers || []) {
        if (typeof sampler?.input === 'number') accessorExternalRefs.add(sampler.input);
        if (typeof sampler?.output === 'number') accessorExternalRefs.add(sampler.output);
      }
    }

    const assignQuantizedAccessor = (oldAccIdx, meshIdx, newFields) => {
      const owners = accessorMeshSet.get(oldAccIdx);
      const canMutateInPlace =
        !accessorExternalRefs.has(oldAccIdx) &&
        owners &&
        owners.size === 1 &&
        owners.has(meshIdx);

      if (canMutateInPlace) {
        const acc = accessors[oldAccIdx];
        Object.assign(acc, newFields);
        if (newFields.min === undefined) delete acc.min;
        if (newFields.max === undefined) delete acc.max;
        return oldAccIdx;
      }
      const base = accessors[oldAccIdx] ? { ...accessors[oldAccIdx] } : {};
      Object.assign(base, newFields);
      if (newFields.min === undefined) delete base.min;
      if (newFields.max === undefined) delete base.max;
      const newIdx = accessors.length;
      accessors.push(base);
      return newIdx;
    };

    // Dequantization must come AFTER each instance transform. Applying a
    // scale to the parent also scales every translation in the batch.
    const instanced = new Set();
    const referencedMeshes = new Set();
    for (const node of gltf.nodes) {
      if (typeof node?.mesh === 'number') {
        const batch = node.extensions?.EXT_mesh_gpu_instancing;
        if (batch) {
          instanced.add(node.mesh);
          for (const index of Object.values(batch.attributes)) accessorExternalRefs.add(index);
        }
        referencedMeshes.add(node.mesh);
      }
    }

    const meshTransformMap = new Map();

    for (const meshIdx of referencedMeshes) {
      if (instanced.has(meshIdx)) continue;
      const mesh = gltf.meshes[meshIdx];
      if (!mesh || !Array.isArray(mesh.primitives) || mesh.primitives.length === 0) continue;

      let eligible = true;
      let minX = Infinity, minY = Infinity, minZ = Infinity;
      let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
      const primPositions = new Map();

      for (const prim of mesh.primitives) {
        const attrs = prim?.attributes;
        if (!attrs || typeof attrs.POSITION !== 'number') {
          eligible = false;
          break;
        }
        if (
          prim.extensions?.KHR_draco_mesh_compression ||
          gltf.materials?.[prim.material]?.extensions?.KHR_materials_volume ||
          attrs.JOINTS_0 !== undefined ||
          attrs.JOINTS_1 !== undefined ||
          attrs.WEIGHTS_0 !== undefined ||
          attrs.WEIGHTS_1 !== undefined ||
          (Array.isArray(prim.targets) && prim.targets.length > 0)
        ) {
          eligible = false;
          break;
        }

        // Check interleaved byteStride on POSITION / NORMAL / TEXCOORD_0 / TEXCOORD_1
        for (const attrKey of ['POSITION', 'NORMAL', 'TEXCOORD_0', 'TEXCOORD_1']) {
          const idx = attrs[attrKey];
          if (typeof idx === 'number' && hasInterleavedStride(accessors[idx], bufferViews)) {
            eligible = false;
            break;
          }
        }
        if (!eligible) break;

        const posAcc = accessors[attrs.POSITION];
        let posData = primPositions.get(attrs.POSITION);
        if (!posData) {
          posData = readFloatVecAccessor(posAcc, 'VEC3', bufferViews, bvSlices);
          if (!posData) {
            eligible = false;
            break;
          }
          primPositions.set(attrs.POSITION, posData);
        }

        for (let i = 0; i < posData.length; i += 3) {
          const x = posData[i];
          const y = posData[i + 1];
          const z = posData[i + 2];
          if (x < minX) minX = x;
          if (y < minY) minY = y;
          if (z < minZ) minZ = z;
          if (x > maxX) maxX = x;
          if (y > maxY) maxY = y;
          if (z > maxZ) maxZ = z;
        }
      }

      if (!eligible || !Number.isFinite(minX) || !Number.isFinite(maxX)) continue;

      const c = [(minX + maxX) / 2, (minY + maxY) / 2, (minZ + maxZ) / 2];
      // A single scale leaves the normal/tangent frame invariant. Keep
      // extremely thin parts as floats if a feature spans < 2 integer steps.
      const span = [maxX - minX, maxY - minY, maxZ - minZ];
      const radius = Math.max(...span) / 2;
      if (!Number.isFinite(radius) || radius <= 0 || span.some(v => v > 0 && v * 32767 < 2 * radius)) continue;
      const s = [radius, radius, radius];

      const remappedPos = new Map();
      const remappedNorm = new Map();
      const remappedUv = new Map();

      for (const prim of mesh.primitives) {
        const attrs = prim.attributes;

        // Quantize POSITION -> SHORT (5122), normalized: true, stride 8
        const oldPosIdx = attrs.POSITION;
        if (remappedPos.has(oldPosIdx)) {
          attrs.POSITION = remappedPos.get(oldPosIdx);
        } else {
          const posData = primPositions.get(oldPosIdx);
          const posAcc = accessors[oldPosIdx];
          const count = posAcc.count;
          const qBytes = new Uint8Array(count * 8);
          const qView = new DataView(qBytes.buffer);
          let minQx = 32767, minQy = 32767, minQz = 32767;
          let maxQx = -32767, maxQy = -32767, maxQz = -32767;

          for (let i = 0; i < count; i++) {
            const p = i * 3;
            const qx = clamp(Math.round(((posData[p] - c[0]) / s[0]) * 32767), -32767, 32767);
            const qy = clamp(Math.round(((posData[p + 1] - c[1]) / s[1]) * 32767), -32767, 32767);
            const qz = clamp(Math.round(((posData[p + 2] - c[2]) / s[2]) * 32767), -32767, 32767);
            const byteOff = i * 8;
            qView.setInt16(byteOff, qx, true);
            qView.setInt16(byteOff + 2, qy, true);
            qView.setInt16(byteOff + 4, qz, true);
            qView.setInt16(byteOff + 6, 0, true);
            if (qx < minQx) minQx = qx;
            if (qy < minQy) minQy = qy;
            if (qz < minQz) minQz = qz;
            if (qx > maxQx) maxQx = qx;
            if (qy > maxQy) maxQy = qy;
            if (qz > maxQz) maxQz = qz;
          }

          const oldBv = bufferViews[posAcc.bufferView];
          const newBvIdx = allocBufferView(qBytes, {
            target: oldBv?.target ?? TARGET_ARRAY_BUFFER,
            byteStride: 8,
          });
          const newPosIdx = assignQuantizedAccessor(oldPosIdx, meshIdx, {
            bufferView: newBvIdx,
            byteOffset: 0,
            componentType: COMPONENT_SHORT,
            normalized: true,
            count,
            type: 'VEC3',
            min: [minQx, minQy, minQz],
            max: [maxQx, maxQy, maxQz],
          });
          remappedPos.set(oldPosIdx, newPosIdx);
          attrs.POSITION = newPosIdx;
        }

        // Quantize NORMAL -> BYTE (5120), normalized: true, stride 4
        if (typeof attrs.NORMAL === 'number') {
          const oldNormIdx = attrs.NORMAL;
          if (remappedNorm.has(oldNormIdx)) {
            attrs.NORMAL = remappedNorm.get(oldNormIdx);
          } else {
            const normAcc = accessors[oldNormIdx];
            const normData = readFloatVecAccessor(normAcc, 'VEC3', bufferViews, bvSlices);
            if (normData) {
              const count = normAcc.count;
              const nArr = new Int8Array(count * 4);
              for (let i = 0; i < count; i++) {
                const p = i * 3;
                const d = i * 4;
                nArr[d] = clamp(Math.round(normData[p] * 127), -127, 127);
                nArr[d + 1] = clamp(Math.round(normData[p + 1] * 127), -127, 127);
                nArr[d + 2] = clamp(Math.round(normData[p + 2] * 127), -127, 127);
                nArr[d + 3] = 0;
              }
              const oldBv = bufferViews[normAcc.bufferView];
              const newBvIdx = allocBufferView(new Uint8Array(nArr.buffer), {
                target: oldBv?.target ?? TARGET_ARRAY_BUFFER,
                byteStride: 4,
              });
              const newNormIdx = assignQuantizedAccessor(oldNormIdx, meshIdx, {
                bufferView: newBvIdx,
                byteOffset: 0,
                componentType: COMPONENT_BYTE,
                normalized: true,
                count,
                type: 'VEC3',
                min: undefined,
                max: undefined,
              });
              remappedNorm.set(oldNormIdx, newNormIdx);
              attrs.NORMAL = newNormIdx;
              quantizedNormals++;
            }
          }
        }

        // Quantize TEXCOORD_0 / TEXCOORD_1 -> UNSIGNED_SHORT (5123), normalized: true, when all UVs in [0, 1]
        for (const uvKey of ['TEXCOORD_0', 'TEXCOORD_1']) {
          if (typeof attrs[uvKey] !== 'number') continue;
          const oldUvIdx = attrs[uvKey];
          if (remappedUv.has(oldUvIdx)) {
            attrs[uvKey] = remappedUv.get(oldUvIdx);
            continue;
          }
          const uvAcc = accessors[oldUvIdx];
          const uvData = readFloatVecAccessor(uvAcc, 'VEC2', bufferViews, bvSlices);
          if (!uvData) continue;

          let inUnitRange = true;
          for (let i = 0; i < uvData.length; i++) {
            const v = uvData[i];
            if (v < 0 || v > 1) {
              inUnitRange = false;
              break;
            }
          }
          if (!inUnitRange) continue;

          const count = uvAcc.count;
          const uvBytes = new Uint8Array(count * 4);
          const uvView = new DataView(uvBytes.buffer);
          for (let i = 0; i < count; i++) {
            const p = i * 2;
            const uq = clamp(Math.round(uvData[p] * 65535), 0, 65535);
            const vq = clamp(Math.round(uvData[p + 1] * 65535), 0, 65535);
            uvView.setUint16(i * 4, uq, true);
            uvView.setUint16(i * 4 + 2, vq, true);
          }

          const oldBv = bufferViews[uvAcc.bufferView];
          const newBvIdx = allocBufferView(uvBytes, {
            target: oldBv?.target ?? TARGET_ARRAY_BUFFER,
          });
          const newUvIdx = assignQuantizedAccessor(oldUvIdx, meshIdx, {
            bufferView: newBvIdx,
            byteOffset: 0,
            componentType: COMPONENT_UNSIGNED_SHORT,
            normalized: true,
            count,
            type: 'VEC2',
            min: undefined,
            max: undefined,
          });
          remappedUv.set(oldUvIdx, newUvIdx);
          attrs[uvKey] = newUvIdx;
          quantizedUvs++;
        }
      }

      meshTransformMap.set(meshIdx, { c, s });
      quantizedMeshes++;
    }

    if (quantizedMeshes > 0) {
      const origNodeCount = gltf.nodes.length;
      for (let nodeIdx = 0; nodeIdx < origNodeCount; nodeIdx++) {
        const node = gltf.nodes[nodeIdx];
        if (typeof node?.mesh !== 'number') continue;
        const tf = meshTransformMap.get(node.mesh);
        if (!tf) continue;

        const hasChildren = Array.isArray(node.children) && node.children.length > 0;
        if (animatedNodes.has(nodeIdx) || hasChildren || node.skin !== undefined) {
          const wrapperNode = {
            mesh: node.mesh,
            translation: [tf.c[0], tf.c[1], tf.c[2]],
            scale: [tf.s[0], tf.s[1], tf.s[2]],
          };
          const childIdx = gltf.nodes.length;
          gltf.nodes.push(wrapperNode);
          delete node.mesh;
          node.children = [...(node.children || []), childIdx];
        } else {
          const mOld = Array.isArray(node.matrix) && node.matrix.length === 16
            ? node.matrix
            : composeTRS(node.translation, node.rotation, node.scale);
          const mDequant = [
            tf.s[0], 0, 0, 0,
            0, tf.s[1], 0, 0,
            0, 0, tf.s[2], 0,
            tf.c[0], tf.c[1], tf.c[2], 1,
          ];
          node.matrix = mulMat4(mOld, mDequant);
          delete node.translation;
          delete node.rotation;
          delete node.scale;
        }
      }

      if (!Array.isArray(gltf.extensionsUsed)) gltf.extensionsUsed = [];
      if (!Array.isArray(gltf.extensionsRequired)) gltf.extensionsRequired = [];
      addUniqueString(gltf.extensionsUsed, 'KHR_mesh_quantization');
      addUniqueString(gltf.extensionsRequired, 'KHR_mesh_quantization');
    }
  }

  // --- Pass 2: EXT_texture_webp ---
  if (webp && Array.isArray(gltf.images) && gltf.images.length > 0) {
    const webpFn = typeof encodeWebp === 'function' ? encodeWebp : defaultEncodeWebp;
    const textures = Array.isArray(gltf.textures) ? gltf.textures : [];

    const dataMapImages = new Set();
    // Account for every reference, including maps shared by unrelated
    // material extensions. Unknown semantics stay lossless by default.
    const markSlots = (value, alpha) => {
      for (const [key, child] of Object.entries(value)) {
        if (!child || typeof child !== 'object') continue;
        if (Number.isInteger(child.index)) {
          if (key === 'emissiveTexture' || (key === 'baseColorTexture' && !alpha)) continue;
          const source = textures[child.index]?.source;
          if (source != null) dataMapImages.add(source);
        } else if (key !== 'extras') markSlots(child, alpha);
      }
    };
    for (const mat of gltf.materials || []) markSlots(mat, mat.alphaMode && mat.alphaMode !== 'OPAQUE');
    const sourceImages = new Set(textures.map(t => t.source));
    for (const t of textures) {
      if (t.extensions?.EXT_texture_webp || t.extensions?.KHR_texture_basisu) sourceImages.delete(t.source);
    }

    for (let imgIdx = 0; imgIdx < gltf.images.length; imgIdx++) {
      const img = gltf.images[imgIdx];
      if (!sourceImages.has(imgIdx) || !img || typeof img.bufferView !== 'number') continue;
      if (img.mimeType !== 'image/png' && img.mimeType !== 'image/jpeg') continue;
      if (dataMapImages.has(imgIdx) && !lossyDataMaps) continue;

      const imgBytes = bvSlices[img.bufferView];
      if (!imgBytes || imgBytes.byteLength === 0) continue;

      const webpBytes = await runExportStage(options, () => webpFn(imgBytes, img.mimeType, webpQuality, options));
      assertExportActive(options);
      if (webpBytes && webpBytes.byteLength > 0 && webpBytes.byteLength < imgBytes.byteLength) {
        const webpU8 = webpBytes instanceof Uint8Array ? webpBytes : toUint8Array(webpBytes);
        img.bufferView = allocBufferView(webpU8);
        img.mimeType = 'image/webp';
        for (const tex of textures) {
          if (tex.source === imgIdx) {
            // There is no PNG/JPEG fallback. The core source must be absent.
            delete tex.source;
            tex.extensions = { ...(tex.extensions || {}), EXT_texture_webp: { source: imgIdx } };
          }
        }
        webpImages++;
      }
    }

    if (webpImages > 0) {
      if (!Array.isArray(gltf.extensionsUsed)) gltf.extensionsUsed = [];
      addUniqueString(gltf.extensionsUsed, 'EXT_texture_webp');
      addUniqueString(gltf.extensionsRequired ??= [], 'EXT_texture_webp');
    }
  }

  // --- Pass 3: Compact referenced bufferViews & rebuild BIN ---
  const usedBvs = new Set();
  const collectUsedBufferViews = (val, isRoot = false) => {
    if (!val || typeof val !== 'object') return;
    if (Array.isArray(val)) {
      for (let i = 0; i < val.length; i++) collectUsedBufferViews(val[i], false);
      return;
    }
    if (!isRoot && typeof val.bufferView === 'number') {
      usedBvs.add(val.bufferView);
    }
    for (const [key, child] of Object.entries(val)) {
      if (isRoot && key === 'bufferViews') continue;
      collectUsedBufferViews(child, false);
    }
  };
  collectUsedBufferViews(gltf, true);

  const usedIndices = [...usedBvs]
    .filter((idx) => idx >= 0 && idx < bufferViews.length)
    .sort((a, b) => a - b);

  const oldToNewBv = new Map();
  const newBufferViews = [];
  let binOffset = 0;

  for (const oldIdx of usedIndices) {
    const slice = bvSlices[oldIdx] || new Uint8Array(0);
    binOffset = (binOffset + 3) & ~3;
    const oldBv = bufferViews[oldIdx];
    const newBv = {
      ...oldBv,
      buffer: 0,
      byteOffset: binOffset,
      byteLength: slice.byteLength,
    };
    oldToNewBv.set(oldIdx, newBufferViews.length);
    newBufferViews.push(newBv);
    binOffset += slice.byteLength;
  }

  const newBin = new Uint8Array(binOffset);
  for (let i = 0; i < usedIndices.length; i++) {
    const slice = bvSlices[usedIndices[i]];
    if (slice && slice.byteLength > 0) {
      newBin.set(slice, newBufferViews[i].byteOffset);
    }
  }

  const remapBufferViews = (val, isRoot = false) => {
    if (!val || typeof val !== 'object') return;
    if (Array.isArray(val)) {
      for (let i = 0; i < val.length; i++) remapBufferViews(val[i], false);
      return;
    }
    if (!isRoot && typeof val.bufferView === 'number' && oldToNewBv.has(val.bufferView)) {
      val.bufferView = oldToNewBv.get(val.bufferView);
    }
    for (const [key, child] of Object.entries(val)) {
      if (isRoot && key === 'bufferViews') continue;
      remapBufferViews(child, false);
    }
  };
  remapBufferViews(gltf, true);

  gltf.bufferViews = newBufferViews;
  gltf.buffers = [{ byteLength: newBin.byteLength }];

  assertExportActive(options);
  const outBuf = packGlb(gltf, newBin);
  assertExportActive(options);
  const compressedBytes = outBuf.byteLength;
  const savingsPct = rawBytes > 0 ? ((rawBytes - compressedBytes) / rawBytes) * 100 : 0;

  return {
    buffer: outBuf,
    stats: {
      rawBytes,
      compressedBytes,
      savingsPct,
      quantizedMeshes,
      quantizedNormals,
      quantizedUvs,
      webpImages,
    },
  };
}

/**
 * Production glTF-Transform + meshoptimizer pipeline (zero DOM dependencies).
 * Provides lossless/quantized deduplication, pruning, meshopt compression,
 * and optional mesh simplification for GLB exports & project assets.
 * File: js/exporters/gltf-transform-pipeline.js
 */
import { assertExportActive, runExportStage } from './export-lifecycle.js';
import { WebIO } from '@gltf-transform/core';
import { ALL_EXTENSIONS, EXTMeshoptCompression } from '@gltf-transform/extensions';
import { dedup, prune, quantize, meshopt, simplify } from '@gltf-transform/functions';
import { MeshoptEncoder } from 'meshoptimizer/encoder';
import { MeshoptDecoder } from 'meshoptimizer/decoder';
import { MeshoptSimplifier } from 'meshoptimizer/simplifier';

function _toUint8Array(input) {
  if (input instanceof Uint8Array) return input;
  if (ArrayBuffer.isView(input)) return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  if (input instanceof ArrayBuffer) return new Uint8Array(input);
  throw new TypeError('optimizeGlbWithTransform expects ArrayBuffer or TypedArray');
}

/**
 * Create a browser/Node compatible glTF-Transform WebIO instance
 * pre-configured with ALL_EXTENSIONS + MeshoptDecoder/MeshoptEncoder.
 * @returns {Promise<WebIO>}
 */
export async function createGlbWebIO(options = {}) {
  await runExportStage(options, () => Promise.all([
    MeshoptDecoder.ready,
    MeshoptEncoder.ready,
  ]));
  assertExportActive(options);
  const io = new WebIO().registerExtensions(ALL_EXTENSIONS);
  io.registerDependencies({
    'meshopt.decoder': MeshoptDecoder,
    'meshopt.encoder': MeshoptEncoder,
  });
  return io;
}

/**
 * Optimize a binary GLB buffer using @gltf-transform + meshoptimizer.
 * @param {ArrayBuffer|Uint8Array} arrayBuffer
 * @param {object} [options]
 * @param {boolean} [options.dedup=true]
 * @param {boolean} [options.prune=true]
 * @param {boolean} [options.quantize=true]
 * @param {boolean} [options.meshopt=true]
 * @param {'medium'|'high'} [options.meshoptLevel='medium']
 * @param {number|null} [options.simplifyRatio=null]
 * @param {number} [options.simplifyError=0.001]
 * @param {boolean} [options.keepSparse=false]
 * @returns {Promise<{ buffer: ArrayBuffer, stats: { rawBytes: number, compressedBytes: number, savingsPct: number, extensionsUsed: string[] } }>}
 */
export async function optimizeGlbWithTransform(arrayBuffer, options = {}) {
  const {
    quantize: doQuantize = true,
    dedup: doDedup = doQuantize,
    prune: doPrune = doQuantize,
    meshopt: doMeshopt = true,
    meshoptLevel = 'medium',
    simplifyRatio = null,
    simplifyError = 0.001,
    keepSparse = false,
  } = options || {};

  assertExportActive(options);
  const rawView = _toUint8Array(arrayBuffer);
  const rawBytes = rawView.byteLength;
  const io = await createGlbWebIO(options);
  const doc = await runExportStage(options, () => io.readBinary(rawView));
  assertExportActive(options);

  if (!keepSparse) {
    for (const acc of doc.getRoot().listAccessors()) {
      if (acc.getSparse?.()) acc.setSparse(false);
    }
  }

  const transforms = [];
  if (doDedup) transforms.push(dedup());
  if (doPrune) transforms.push(prune({ keepAttributes: true }));

  if (Number.isFinite(simplifyRatio) && simplifyRatio > 0 && simplifyRatio < 1) {
    await runExportStage(options, () => MeshoptSimplifier.ready);
    assertExportActive(options);
    transforms.push(simplify({
      simplifier: MeshoptSimplifier,
      ratio: simplifyRatio,
      error: Math.max(1e-5, Number(simplifyError) || 0.001),
    }));
  }

  // meshopt() internally runs reorder() + quantize(), so skip duplicate quantize when meshopt is enabled.
  if (doQuantize && !doMeshopt) {
    transforms.push(quantize());
  }

  if (doMeshopt && !doQuantize) {
    // The meshopt() convenience transform always reorders and quantizes.
    // Register the codec only, leaving FLOAT accessors and the graph intact.
    doc.createExtension(EXTMeshoptCompression).setRequired(true)
      .setEncoderOptions({ method: EXTMeshoptCompression.EncoderMethod.QUANTIZE });
  } else if (doMeshopt) {
    transforms.push(meshopt({
      encoder: MeshoptEncoder,
      level: meshoptLevel === 'high' ? 'high' : 'medium',
    }));
  }

  if (transforms.length > 0) {
    // Keep Transform's shared stack and insert checkpoints between operations.
    const checkpoint = () => assertExportActive(options);
    await runExportStage(options, () => doc.transform(...transforms.flatMap(fn => [fn, checkpoint])));
  }

  let quantizedMeshes = 0;
  const normal = new Set(), uv = new Set();
  for (const mesh of doc.getRoot().listMeshes()) {
    let compressed = false;
    for (const primitive of mesh.listPrimitives()) {
      for (const name of primitive.listSemantics()) {
        const a = primitive.getAttribute(name);
        if (a.getComponentType() === 5126) continue;
        if (name === 'POSITION') compressed = true;
        if (name === 'NORMAL') normal.add(a);
        if (name.startsWith('TEXCOORD_')) uv.add(a);
      }
    }
    if (compressed) quantizedMeshes++;
  }
  const outBytes = await runExportStage(options, () => io.writeBinary(doc));
  assertExportActive(options);
  const buffer = outBytes.buffer.slice(outBytes.byteOffset, outBytes.byteOffset + outBytes.byteLength);
  const compressedBytes = buffer.byteLength;
  const savingsPct = rawBytes > 0 ? ((rawBytes - compressedBytes) / rawBytes) * 100 : 0;
  const extensionsUsed = doc.getRoot().listExtensionsUsed().map((ext) => ext.extensionName);
  assertExportActive(options);

  return {
    buffer,
    stats: {
      rawBytes,
      compressedBytes,
      savingsPct,
      extensionsUsed,
      quantizedMeshes, quantizedNormals: normal.size, quantizedUvs: uv.size,
    },
  };
}

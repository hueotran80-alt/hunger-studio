/**
 * @file agent-paint-bake.js
 * @description AgentAPI Multi-Layer Paint (`paintLayer.*`) & Rust BVH Texture Baker (`bake.*`) adapters.
 * Accelerates layer compositing, UV capsule brush strokes, Scharr height-to-normal, and 8-mode BVH
 * baking (AO, Normal, WorldNormal, Position, Curvature, Combined, Thickness, Cavity) via Rust WASM
 * `crates/render_kernel`, under Single Transaction Owner (`TxManager`) with AbortSignal & readOnly safety.
 */
import * as THREE from 'three';
import { AgentError } from './agent-core.js';
import {
  PAINT_SLOTS,
  PAINT_BLEND_MODES,
  getPaintLayerStack,
  ensurePaintLayerStack,
} from '../core/paint-layers.js';
import {
  BAKE_MODE,
  initSharedRenderKernel,
} from '../render/rust-render-bridge.js';
import { bakeMeshTexture } from '../render/texture-baker.js';

const SUPPORTED_BAKE_MODES = Object.freeze(Object.keys(BAKE_MODE));
const SUPPORTED_PAINT_SLOTS = Object.freeze(Object.keys(PAINT_SLOTS));

function invalid(message, toolId = 'paintLayer', hint = '') {
  throw new AgentError('E_INVALID_ARG', message, hint, toolId);
}

function assertWritable(reqCtx, toolId) {
  if (reqCtx.execCtx?.readOnly) {
    throw new AgentError('E_PERMISSION', `readOnly context forbids mutating scene ("${toolId}").`, '', toolId);
  }
  reqCtx.assertActive();
}

function requireObject(value, label, toolId) {
  if (value === undefined || value === null) return {};
  if (typeof value !== 'object' || Array.isArray(value)) {
    invalid(`${label} must be an object.`, toolId);
  }
  return value;
}

function validateSlotKey(slotKey, toolId) {
  const key = String(slotKey || 'baseColor');
  if (!PAINT_SLOTS[key]) {
    invalid(`Unknown paint slot "${key}". Valid: ${SUPPORTED_PAINT_SLOTS.join(', ')}.`, toolId);
  }
  return key;
}

function parseColorToRgba255(color, alpha = 1.0, toolId = 'paintLayer') {
  const aByte = Math.max(0, Math.min(255, Math.round((Number.isFinite(Number(alpha)) ? Number(alpha) : 1.0) * 255)));
  if (Array.isArray(color)) {
    if (color.length !== 3 && color.length !== 4) invalid('color array must have 3 or 4 numbers.', toolId);
    const nums = color.map(Number);
    if (nums.some((n) => !Number.isFinite(n))) invalid('color array entries must be finite numbers.', toolId);
    const isUnit = nums.every((n) => n >= 0 && n <= 1);
    const scale = isUnit ? 255 : 1;
    return [
      Math.max(0, Math.min(255, Math.round(nums[0] * scale))),
      Math.max(0, Math.min(255, Math.round(nums[1] * scale))),
      Math.max(0, Math.min(255, Math.round(nums[2] * scale))),
      color.length === 4 ? Math.max(0, Math.min(255, Math.round(nums[3] * scale))) : aByte,
    ];
  }
  if (typeof color === 'string' || typeof color === 'number') {
    const c = new THREE.Color(color);
    const rgb = { r: 1, g: 1, b: 1 };
    c.getRGB(rgb, THREE.SRGBColorSpace);
    return [
      Math.max(0, Math.min(255, Math.round(rgb.r * 255))),
      Math.max(0, Math.min(255, Math.round(rgb.g * 255))),
      Math.max(0, Math.min(255, Math.round(rgb.b * 255))),
      aByte,
    ];
  }
  invalid('color must be a hex string, number, or [r,g,b(,a)] array.', toolId);
}

function requireStrictInt(value, label, lo, hi, toolId) {
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    invalid(`${label} must be an integer.`, toolId);
  }
  if (lo !== undefined && value < lo) invalid(`${label} must be >= ${lo}.`, toolId);
  if (hi !== undefined && value > hi) invalid(`${label} must be <= ${hi}.`, toolId);
  return value;
}

function validateDimensions(opts, toolId, defaultWidth = 512) {
  const width = opts.width !== undefined && opts.width !== null
    ? requireStrictInt(opts.width, 'width', 16, 2048, toolId)
    : defaultWidth;
  const height = opts.height !== undefined && opts.height !== null
    ? requireStrictInt(opts.height, 'height', 16, 2048, toolId)
    : width;
  return { width, height };
}

function resolveMeshAndMaterial(ctx, agentId, slotIndex, toolId) {
  if (!agentId || typeof agentId !== 'string') invalid('agentId must be a non-empty string.', toolId);
  const mesh = ctx.mesh(agentId);
  const matRef = mesh.userData?.__originalMaterial || mesh.material;
  if (!matRef || (Array.isArray(matRef) && matRef.length === 0)) {
    throw new AgentError('E_NOT_FOUND', `Mesh "${agentId}" has no material.`, '', toolId);
  }
  if (slotIndex !== undefined && slotIndex !== null) {
    requireStrictInt(slotIndex, 'slotIndex', 0, undefined, toolId);
  }
  if (Array.isArray(matRef)) {
    const idx = slotIndex === undefined || slotIndex === null ? 0 : slotIndex;
    if (idx < 0 || idx >= matRef.length) {
      invalid(`slotIndex must be an integer in [0, ${matRef.length - 1}].`, toolId);
    }
    const mat = matRef[idx];
    if (!mat) throw new AgentError('E_NOT_FOUND', `Material slot ${idx} is empty.`, '', toolId);
    return { mesh, material: mat, slotIndex: idx };
  }
  if (slotIndex !== undefined && slotIndex !== null && slotIndex !== 0) {
    invalid('slotIndex must be 0 for a single-material mesh.', toolId);
  }
  return { mesh, material: matRef, slotIndex: 0 };
}

function summarizeSlot(slot) {
  return {
    slot: slot.key,
    width: slot.width,
    height: slot.height,
    activeLayerId: slot.activeLayerId,
    accelBackend: slot.lastAccelBackend || 'js',
    layers: slot.layers.map((l, index) => ({
      index,
      id: l.id,
      name: l.name,
      visible: l.visible,
      opacity: l.opacity,
      blendMode: l.blendMode,
      hasMask: Boolean(l.mask),
      width: l.width,
      height: l.height,
    })),
  };
}

function resolveLayer(slot, layerId, toolId) {
  if (!layerId) {
    const active = slot.layers.find((l) => l.id === slot.activeLayerId) || slot.layers[slot.layers.length - 1];
    if (!active) throw new AgentError('E_NOT_FOUND', `Slot "${slot.key}" has no layers.`, '', toolId);
    return active;
  }
  const found = slot.layers.find((l) => l.id === layerId || l.name === layerId);
  if (!found) throw new AgentError('E_NOT_FOUND', `Paint layer "${layerId}" not found in slot "${slot.key}".`, '', toolId);
  return found;
}

function normalizeBakeError(err, reqCtx, toolId) {
  if (err instanceof AgentError) return err;
  if (err?.name === 'AbortError' || reqCtx.execCtx?.signal?.aborted) {
    const reason = reqCtx.execCtx?.signal?.reason;
    if (reason instanceof AgentError) return reason;
    return new AgentError('E_CANCELLED', err?.message || 'Texture bake cancelled.', '', toolId);
  }
  return new AgentError('E_BAKE_OP', err?.message || String(err), '', toolId);
}

function validateBakeOptions(opts, toolId) {
  const mode = String(opts.mode || 'ao');
  if (!SUPPORTED_BAKE_MODES.includes(mode)) {
    invalid(`Unsupported bake mode "${mode}". Valid: ${SUPPORTED_BAKE_MODES.join(', ')}.`, toolId);
  }
  const width = opts.width !== undefined && opts.width !== null
    ? requireStrictInt(opts.width, 'width', 16, 2048, toolId)
    : 256;
  const height = opts.height !== undefined && opts.height !== null
    ? requireStrictInt(opts.height, 'height', 16, 2048, toolId)
    : width;
  const samples = opts.samples !== undefined && opts.samples !== null
    ? requireStrictInt(opts.samples, 'samples', 1, 512, toolId)
    : 16;
  const margin = opts.margin !== undefined && opts.margin !== null
    ? requireStrictInt(opts.margin, 'margin', 0, 64, toolId)
    : 4;
  const maxDist = opts.maxDist !== undefined && opts.maxDist !== null ? opts.maxDist : 0;
  if (typeof maxDist !== 'number' || !Number.isFinite(maxDist) || maxDist < 0) invalid('maxDist must be a finite number >= 0.', toolId);
  const cageOffset = opts.cageOffset !== undefined && opts.cageOffset !== null ? opts.cageOffset : 0;
  if (typeof cageOffset !== 'number' || !Number.isFinite(cageOffset) || cageOffset < 0) invalid('cageOffset must be a finite number >= 0.', toolId);
  const uvChannel = opts.uvChannel !== undefined && opts.uvChannel !== null
    ? requireStrictInt(opts.uvChannel, 'uvChannel', 0, 3, toolId)
    : 0;
  const targetSlot = opts.targetSlot !== undefined && opts.targetSlot !== null ? validateSlotKey(opts.targetSlot, toolId) : null;
  return { mode, width, height, samples, margin, maxDist, cageOffset, uvChannel, targetSlot };
}

export function createPaintAndBakeTools(ctx) {
  const paintLayer = {
    status(reqCtx, agentId, options = {}) {
      reqCtx.assertActive();
      const opts = requireObject(options, 'options', 'paintLayer.status');
      const { material, slotIndex } = resolveMeshAndMaterial(ctx, agentId, opts.slotIndex, 'paintLayer.status');
      const stack = getPaintLayerStack(material);
      return {
        agentId,
        slotIndex,
        supportedSlots: [...SUPPORTED_PAINT_SLOTS],
        supportedBlendModes: [...PAINT_BLEND_MODES],
        hasStack: Boolean(stack && stack.slots.size > 0),
        revision: stack?.revision || 0,
        slots: stack ? Array.from(stack.slots.values(), summarizeSlot) : [],
      };
    },

    list(reqCtx, agentId, options = {}) {
      reqCtx.assertActive();
      const opts = requireObject(options, 'options', 'paintLayer.list');
      const { material, slotIndex } = resolveMeshAndMaterial(ctx, agentId, opts.slotIndex, 'paintLayer.list');
      const stack = getPaintLayerStack(material);
      if (opts.slot) {
        const slotKey = validateSlotKey(opts.slot, 'paintLayer.list');
        const slot = stack?.getSlot(slotKey) || null;
        return { agentId, slotIndex, slot: slot ? summarizeSlot(slot) : null };
      }
      return {
        agentId,
        slotIndex,
        slots: stack ? Array.from(stack.slots.values(), summarizeSlot) : [],
      };
    },

    async ensureSlot(reqCtx, agentId, options = {}) {
      assertWritable(reqCtx, 'paintLayer.ensureSlot');
      const opts = requireObject(options, 'options', 'paintLayer.ensureSlot');
      const slotKey = validateSlotKey(opts.slot, 'paintLayer.ensureSlot');
      const { width, height } = validateDimensions(opts, 'paintLayer.ensureSlot', 512);
      if (!opts.forceJs) await initSharedRenderKernel().catch(() => {});
      reqCtx.assertActive();
      const { mesh, material, slotIndex } = resolveMeshAndMaterial(ctx, agentId, opts.slotIndex, 'paintLayer.ensureSlot');
      return reqCtx.mutate('paintLayer.ensureSlot', () => {
        const stack = ensurePaintLayerStack(material);
        const slot = stack.ensureSlot(slotKey, width, height, { forceJs: Boolean(opts.forceJs) });
        ctx.changed();
        return { agentId, slotIndex, ...summarizeSlot(slot) };
      }, { txMode: 'deep', targetObjects: [mesh] });
    },

    async addLayer(reqCtx, agentId, options = {}) {
      assertWritable(reqCtx, 'paintLayer.addLayer');
      const opts = requireObject(options, 'options', 'paintLayer.addLayer');
      const slotKey = validateSlotKey(opts.slot, 'paintLayer.addLayer');
      const hasDims = (opts.width !== undefined && opts.width !== null) || (opts.height !== undefined && opts.height !== null);
      const dims = hasDims ? validateDimensions(opts, 'paintLayer.addLayer', 512) : null;
      if (opts.blendMode !== undefined && !PAINT_BLEND_MODES.includes(opts.blendMode)) {
        invalid(`Unsupported blendMode "${opts.blendMode}". Valid: ${PAINT_BLEND_MODES.join(', ')}.`, 'paintLayer.addLayer');
      }
      if (opts.opacity !== undefined && (!Number.isFinite(Number(opts.opacity)) || Number(opts.opacity) < 0 || Number(opts.opacity) > 1)) {
        invalid('opacity must be a finite number in [0, 1].', 'paintLayer.addLayer');
      }
      const fillRgba = opts.color !== undefined
        ? parseColorToRgba255(opts.color, opts.alpha ?? 1.0, 'paintLayer.addLayer')
        : [0, 0, 0, 0];
      if (!opts.forceJs) await initSharedRenderKernel().catch(() => {});
      reqCtx.assertActive();
      const { mesh, material, slotIndex } = resolveMeshAndMaterial(ctx, agentId, opts.slotIndex, 'paintLayer.addLayer');
      return reqCtx.mutate('paintLayer.addLayer', () => {
        const stack = ensurePaintLayerStack(material);
        if (dims) {
          stack.ensureSlot(slotKey, dims.width, dims.height, { forceJs: Boolean(opts.forceJs) });
        }
        const layer = stack.addLayer(slotKey, opts.name || null, fillRgba, {
          blendMode: opts.blendMode || 'normal',
          opacity: opts.opacity !== undefined ? Number(opts.opacity) : 1.0,
          visible: opts.visible !== false,
          forceJs: Boolean(opts.forceJs),
        });
        const slot = stack.getSlot(slotKey);
        ctx.changed();
        return { agentId, slotIndex, layerId: layer.id, ...summarizeSlot(slot) };
      }, { txMode: 'deep', targetObjects: [mesh] });
    },

    async removeLayer(reqCtx, agentId, options = {}) {
      assertWritable(reqCtx, 'paintLayer.removeLayer');
      const opts = requireObject(options, 'options', 'paintLayer.removeLayer');
      const slotKey = validateSlotKey(opts.slot, 'paintLayer.removeLayer');
      if (!opts.layerId || typeof opts.layerId !== 'string') invalid('layerId is required.', 'paintLayer.removeLayer');
      if (!opts.forceJs) await initSharedRenderKernel().catch(() => {});
      reqCtx.assertActive();
      const { mesh, material, slotIndex } = resolveMeshAndMaterial(ctx, agentId, opts.slotIndex, 'paintLayer.removeLayer');
      const existingStack = getPaintLayerStack(material);
      const existingSlot = existingStack?.getSlot(slotKey);
      if (!existingSlot) throw new AgentError('E_NOT_FOUND', `Paint slot "${slotKey}" not initialized.`, '', 'paintLayer.removeLayer');
      const target = resolveLayer(existingSlot, opts.layerId, 'paintLayer.removeLayer');
      if (existingSlot.layers.length <= 1) {
        invalid('Cannot remove the last remaining layer in a paint slot.', 'paintLayer.removeLayer');
      }
      return reqCtx.mutate('paintLayer.removeLayer', () => {
        existingStack.removeLayer(slotKey, target.id, { forceJs: Boolean(opts.forceJs) });
        ctx.changed();
        return { agentId, slotIndex, removedLayerId: target.id, ...summarizeSlot(existingSlot) };
      }, { txMode: 'deep', targetObjects: [mesh] });
    },

    async updateLayer(reqCtx, agentId, options = {}) {
      assertWritable(reqCtx, 'paintLayer.updateLayer');
      const opts = requireObject(options, 'options', 'paintLayer.updateLayer');
      const slotKey = validateSlotKey(opts.slot, 'paintLayer.updateLayer');
      if (opts.blendMode !== undefined && !PAINT_BLEND_MODES.includes(opts.blendMode)) {
        invalid(`Unsupported blendMode "${opts.blendMode}". Valid: ${PAINT_BLEND_MODES.join(', ')}.`, 'paintLayer.updateLayer');
      }
      if (opts.opacity !== undefined && (!Number.isFinite(Number(opts.opacity)) || Number(opts.opacity) < 0 || Number(opts.opacity) > 1)) {
        invalid('opacity must be a finite number in [0, 1].', 'paintLayer.updateLayer');
      }
      if (!opts.forceJs) await initSharedRenderKernel().catch(() => {});
      reqCtx.assertActive();
      const { mesh, material, slotIndex } = resolveMeshAndMaterial(ctx, agentId, opts.slotIndex, 'paintLayer.updateLayer');
      const stack = getPaintLayerStack(material);
      const slot = stack?.getSlot(slotKey);
      if (!slot) throw new AgentError('E_NOT_FOUND', `Paint slot "${slotKey}" not initialized.`, '', 'paintLayer.updateLayer');
      const target = resolveLayer(slot, opts.layerId, 'paintLayer.updateLayer');
      return reqCtx.mutate('paintLayer.updateLayer', () => {
        stack.updateLayer(slotKey, target.id, {
          name: opts.name,
          visible: opts.visible,
          opacity: opts.opacity,
          blendMode: opts.blendMode,
        }, { forceJs: Boolean(opts.forceJs) });
        ctx.changed();
        return { agentId, slotIndex, layerId: target.id, ...summarizeSlot(slot) };
      }, { txMode: 'deep', targetObjects: [mesh] });
    },

    async reorderLayer(reqCtx, agentId, options = {}) {
      assertWritable(reqCtx, 'paintLayer.reorderLayer');
      const opts = requireObject(options, 'options', 'paintLayer.reorderLayer');
      const slotKey = validateSlotKey(opts.slot, 'paintLayer.reorderLayer');
      if (!opts.layerId || typeof opts.layerId !== 'string') invalid('layerId is required.', 'paintLayer.reorderLayer');
      if (typeof opts.toIndex !== 'number' || !Number.isInteger(opts.toIndex) || opts.toIndex < 0) {
        invalid('toIndex must be a non-negative integer.', 'paintLayer.reorderLayer');
      }
      if (!opts.forceJs) await initSharedRenderKernel().catch(() => {});
      reqCtx.assertActive();
      const { mesh, material, slotIndex } = resolveMeshAndMaterial(ctx, agentId, opts.slotIndex, 'paintLayer.reorderLayer');
      const stack = getPaintLayerStack(material);
      const slot = stack?.getSlot(slotKey);
      if (!slot) throw new AgentError('E_NOT_FOUND', `Paint slot "${slotKey}" not initialized.`, '', 'paintLayer.reorderLayer');
      const target = resolveLayer(slot, opts.layerId, 'paintLayer.reorderLayer');
      return reqCtx.mutate('paintLayer.reorderLayer', () => {
        stack.reorderLayer(slotKey, target.id, opts.toIndex, { forceJs: Boolean(opts.forceJs) });
        ctx.changed();
        return { agentId, slotIndex, layerId: target.id, ...summarizeSlot(slot) };
      }, { txMode: 'deep', targetObjects: [mesh] });
    },

    async fill(reqCtx, agentId, options = {}) {
      assertWritable(reqCtx, 'paintLayer.fill');
      const opts = requireObject(options, 'options', 'paintLayer.fill');
      const slotKey = validateSlotKey(opts.slot, 'paintLayer.fill');
      const dims = validateDimensions(opts, 'paintLayer.fill', 512);
      const rgba = parseColorToRgba255(opts.color ?? '#ffffff', opts.alpha ?? 1.0, 'paintLayer.fill');
      if (!opts.forceJs) await initSharedRenderKernel().catch(() => {});
      reqCtx.assertActive();
      const { mesh, material, slotIndex } = resolveMeshAndMaterial(ctx, agentId, opts.slotIndex, 'paintLayer.fill');
      return reqCtx.mutate('paintLayer.fill', () => {
        const stack = ensurePaintLayerStack(material);
        const slot = stack.ensureSlot(slotKey, dims.width, dims.height, { forceJs: Boolean(opts.forceJs) });
        const layer = resolveLayer(slot, opts.layerId, 'paintLayer.fill');
        layer.surface.fill(rgba[0], rgba[1], rgba[2], rgba[3]);
        stack.compositeSlot(slotKey, { forceJs: Boolean(opts.forceJs) });
        ctx.changed();
        return { agentId, slotIndex, layerId: layer.id, fillRgba: rgba, ...summarizeSlot(slot) };
      }, { txMode: 'deep', targetObjects: [mesh] });
    },

    async stroke(reqCtx, agentId, options = {}) {
      assertWritable(reqCtx, 'paintLayer.stroke');
      const opts = requireObject(options, 'options', 'paintLayer.stroke');
      const slotKey = validateSlotKey(opts.slot, 'paintLayer.stroke');
      const dims = validateDimensions(opts, 'paintLayer.stroke', 512);
      if (!Array.isArray(opts.points) || opts.points.length === 0) {
        invalid('points must be a non-empty array of [u, v] UV coordinates.', 'paintLayer.stroke');
      }
      for (const pt of opts.points) {
        if (!Array.isArray(pt) || pt.length !== 2 || !Number.isFinite(Number(pt[0])) || !Number.isFinite(Number(pt[1]))) {
          invalid('Each stroke point must be a finite [u, v] pair.', 'paintLayer.stroke');
        }
      }
      const radius = opts.radius !== undefined ? Number(opts.radius) : 0.05;
      if (!Number.isFinite(radius) || radius <= 0) invalid('radius must be a positive finite number.', 'paintLayer.stroke');
      const hardness = opts.hardness !== undefined ? Number(opts.hardness) : 0.5;
      if (!Number.isFinite(hardness) || hardness < 0 || hardness > 1) invalid('hardness must be in [0, 1].', 'paintLayer.stroke');
      const opacity = opts.opacity !== undefined ? Number(opts.opacity) : 1.0;
      if (!Number.isFinite(opacity) || opacity < 0 || opacity > 1) invalid('opacity must be in [0, 1].', 'paintLayer.stroke');
      const erase = Boolean(opts.erase);
      const rgba = erase ? [0, 0, 0, 255] : parseColorToRgba255(opts.color ?? '#ffffff', opts.alpha ?? 1.0, 'paintLayer.stroke');
      if (!opts.forceJs) await initSharedRenderKernel().catch(() => {});
      reqCtx.assertActive();
      const { mesh, material, slotIndex } = resolveMeshAndMaterial(ctx, agentId, opts.slotIndex, 'paintLayer.stroke');
      return reqCtx.mutate('paintLayer.stroke', () => {
        const stack = ensurePaintLayerStack(material);
        const slot = stack.ensureSlot(slotKey, dims.width, dims.height, { forceJs: Boolean(opts.forceJs) });
        const layer = resolveLayer(slot, opts.layerId, 'paintLayer.stroke');
        const radiusPx = opts.radiusInPixels ? radius : radius * Math.min(layer.width, layer.height);
        let totalTouched = 0;
        let lastBackend = 'js';
        const pts = opts.points;
        const toPx = (pt) => [Number(pt[0]) * layer.width, (1 - Number(pt[1])) * layer.height];
        if (pts.length === 1) {
          const [px, py] = toPx(pts[0]);
          const res = stack.strokeLayer(slotKey, layer.id, {
            x0: px, y0: py, x1: px, y1: py,
            radius: radiusPx, hardness, rgba, opacity, erase, forceJs: Boolean(opts.forceJs),
          });
          totalTouched += res.touched;
          lastBackend = res.accelBackend;
        } else {
          for (let i = 0; i < pts.length - 1; i++) {
            const [x0, y0] = toPx(pts[i]);
            const [x1, y1] = toPx(pts[i + 1]);
            const res = stack.strokeLayer(slotKey, layer.id, {
              x0, y0, x1, y1,
              radius: radiusPx, hardness, rgba, opacity, erase,
              forceJs: Boolean(opts.forceJs),
              recomposite: false,
            });
            totalTouched += res.touched;
            lastBackend = res.accelBackend;
          }
          stack.compositeSlot(slotKey, { forceJs: Boolean(opts.forceJs) });
        }
        ctx.changed();
        return {
          agentId,
          slotIndex,
          layerId: layer.id,
          segments: Math.max(1, pts.length - 1),
          touchedPixels: totalTouched,
          strokeBackend: lastBackend,
          ...summarizeSlot(slot),
        };
      }, { txMode: 'deep', targetObjects: [mesh] });
    },

    async heightToNormal(reqCtx, agentId, options = {}) {
      assertWritable(reqCtx, 'paintLayer.heightToNormal');
      const opts = requireObject(options, 'options', 'paintLayer.heightToNormal');
      const sourceSlot = validateSlotKey(opts.sourceSlot || 'bump', 'paintLayer.heightToNormal');
      const targetSlot = validateSlotKey(opts.targetSlot || 'normal', 'paintLayer.heightToNormal');
      const strength = opts.strength !== undefined ? Number(opts.strength) : 2.0;
      if (!Number.isFinite(strength) || strength < 0 || strength > 64) {
        invalid('strength must be a finite number in [0, 64].', 'paintLayer.heightToNormal');
      }
      if (!opts.forceJs) await initSharedRenderKernel().catch(() => {});
      reqCtx.assertActive();
      const { mesh, material, slotIndex } = resolveMeshAndMaterial(ctx, agentId, opts.slotIndex, 'paintLayer.heightToNormal');
      const stack = getPaintLayerStack(material);
      if (!stack?.getSlot(sourceSlot)) {
        throw new AgentError('E_NOT_FOUND', `Source height slot "${sourceSlot}" is not initialized.`, '', 'paintLayer.heightToNormal');
      }
      return reqCtx.mutate('paintLayer.heightToNormal', () => {
        const res = stack.heightToNormalSlot(sourceSlot, targetSlot, {
          strength,
          invertY: Boolean(opts.invertY),
          layerName: opts.layerName || 'Normal from Height',
          forceJs: Boolean(opts.forceJs),
        });
        ctx.changed();
        return { agentId, slotIndex, ...res };
      }, { txMode: 'deep', targetObjects: [mesh] });
    },

    async composite(reqCtx, agentId, options = {}) {
      assertWritable(reqCtx, 'paintLayer.composite');
      const opts = requireObject(options, 'options', 'paintLayer.composite');
      const slotKey = validateSlotKey(opts.slot, 'paintLayer.composite');
      if (!opts.forceJs) await initSharedRenderKernel().catch(() => {});
      reqCtx.assertActive();
      const { mesh, material, slotIndex } = resolveMeshAndMaterial(ctx, agentId, opts.slotIndex, 'paintLayer.composite');
      const stack = getPaintLayerStack(material);
      const slot = stack?.getSlot(slotKey);
      if (!slot) throw new AgentError('E_NOT_FOUND', `Paint slot "${slotKey}" not initialized.`, '', 'paintLayer.composite');
      return reqCtx.mutate('paintLayer.composite', () => {
        stack.compositeSlot(slotKey, { forceJs: Boolean(opts.forceJs) });
        ctx.changed();
        return { agentId, slotIndex, ...summarizeSlot(slot) };
      }, { txMode: 'deep', targetObjects: [mesh] });
    },
  };

  const bake = {
    listModes(reqCtx) {
      reqCtx.assertActive();
      return {
        modes: [...SUPPORTED_BAKE_MODES],
        defaultSlots: {
          ao: 'ao',
          normal: 'normal',
          worldNormal: 'normal',
          position: 'baseColor',
          curvature: 'roughness',
          combined: 'baseColor',
          thickness: 'roughness',
          cavity: 'ao',
        },
        accelBackend: 'rust-wasm',
      };
    },

    async map(reqCtx, options = {}) {
      const applyToMaterial = !(options && typeof options === 'object' && !Array.isArray(options) && options.applyToMaterial === false);
      if (applyToMaterial) assertWritable(reqCtx, 'bake.map');
      else reqCtx.assertActive();
      const opts = requireObject(options, 'options', 'bake.map');

      const agentId = opts.agentId;
      if (!agentId || typeof agentId !== 'string') invalid('bake.map requires agentId.', 'bake.map');
      const v = validateBakeOptions(opts, 'bake.map');
      const { mesh, material, slotIndex } = resolveMeshAndMaterial(ctx, agentId, opts.slotIndex, 'bake.map');
      const highPolyMesh = opts.highPolyId ? ctx.mesh(opts.highPolyId) : null;

      let baked;
      try {
        // Always compute off-scene first (`applyToMaterial: false`) so abort or failure leaves scene untouched!
        baked = await bakeMeshTexture({
          mesh,
          scene: ctx.sceneManager?.scene || null,
          highPolyMesh,
          mode: v.mode,
          width: v.width,
          height: v.height,
          samples: v.samples,
          maxDist: v.maxDist,
          cageOffset: v.cageOffset,
          margin: v.margin,
          uvChannel: v.uvChannel,
          applyToMaterial: false,
          returnGeneratedGeometry: applyToMaterial,
          threads: 1,
          signal: reqCtx.execCtx?.signal || null,
        });
      } catch (err) {
        throw normalizeBakeError(err, reqCtx, 'bake.map');
      }

      if (!applyToMaterial) {
        return {
          agentId,
          slotIndex,
          mode: v.mode,
          width: baked.width,
          height: baked.height,
          uvChannel: v.uvChannel,
          appliedSlot: null,
          accelBackend: baked.accelBackend,
          ms: baked.ms,
          highPolyId: opts.highPolyId || null,
        };
      }

      let committed = false;
      try {
        reqCtx.assertActive();
        const resolvedSlot = v.targetSlot || (
          v.mode === 'ao' || v.mode === 'cavity' ? 'ao'
            : (v.mode === 'normal' || v.mode === 'worldNormal' ? 'normal'
              : (v.mode === 'curvature' || v.mode === 'thickness' ? 'roughness' : 'baseColor'))
        );
        if (!opts.forceJs) await initSharedRenderKernel().catch(() => {});
        reqCtx.assertActive();

        const res = await reqCtx.mutate('bake.map', () => {
          if (baked.generatedUvGeometry) {
            baked.generatedUvGeometry.userData = { ...(mesh.geometry?.userData || {}), ...(baked.generatedUvGeometry.userData || {}) };
            mesh.geometry = baked.generatedUvGeometry;
          }
          const stack = ensurePaintLayerStack(material);
          stack.applyRawRgbaToSlot(resolvedSlot, baked.rgba, baked.width, baked.height, opts.layerName || `Baked ${v.mode}`, { forceJs: Boolean(opts.forceJs) });
          ctx.changed();
          return {
            agentId,
            slotIndex,
            mode: v.mode,
            width: baked.width,
            height: baked.height,
            uvChannel: v.uvChannel,
            appliedSlot: resolvedSlot,
            layerName: opts.layerName || `Baked ${v.mode}`,
            accelBackend: baked.accelBackend,
            ms: baked.ms,
            highPolyId: opts.highPolyId || null,
          };
        }, { txMode: 'deep', targetObjects: [mesh] });
        committed = true;
        return res;
      } catch (err) {
        if (!committed) baked.generatedUvGeometry?.dispose?.();
        throw normalizeBakeError(err, reqCtx, 'bake.map');
      }
    },

    async batch(reqCtx, options = {}) {
      const applyToMaterial = !(options && typeof options === 'object' && !Array.isArray(options) && options.applyToMaterial === false);
      if (applyToMaterial) assertWritable(reqCtx, 'bake.batch');
      else reqCtx.assertActive();
      const opts = requireObject(options, 'options', 'bake.batch');

      const agentId = opts.agentId;
      if (!agentId || typeof agentId !== 'string') invalid('bake.batch requires agentId.', 'bake.batch');
      if (!Array.isArray(opts.modes) || opts.modes.length === 0) {
        invalid('bake.batch requires a non-empty modes array.', 'bake.batch');
      }
      const specs = opts.modes.map((m) => {
        const entry = typeof m === 'string' ? { ...opts, mode: m } : { ...opts, ...requireObject(m, 'mode entry', 'bake.batch') };
        return { raw: entry, v: validateBakeOptions(entry, 'bake.batch') };
      });
      const { mesh, material, slotIndex } = resolveMeshAndMaterial(ctx, agentId, opts.slotIndex, 'bake.batch');
      const highPolyMesh = opts.highPolyId ? ctx.mesh(opts.highPolyId) : null;

      // Bake all maps off-scene first; abort between maps leaves scene 100% untouched.
      const bakedList = [];
      let pendingGeneratedGeo = null;
      try {
        for (const item of specs) {
          reqCtx.assertActive();
          const baked = await bakeMeshTexture({
            mesh,
            scene: ctx.sceneManager?.scene || null,
            highPolyMesh,
            mode: item.v.mode,
            width: item.v.width,
            height: item.v.height,
            samples: item.v.samples,
            maxDist: item.v.maxDist,
            cageOffset: item.v.cageOffset,
            margin: item.v.margin,
            uvChannel: item.v.uvChannel,
            applyToMaterial: false,
            returnGeneratedGeometry: applyToMaterial && !pendingGeneratedGeo,
            threads: 1,
            signal: reqCtx.execCtx?.signal || null,
          });
          if (baked.generatedUvGeometry && !pendingGeneratedGeo) {
            pendingGeneratedGeo = baked.generatedUvGeometry;
          }
          const resolvedSlot = item.v.targetSlot || (
            item.v.mode === 'ao' || item.v.mode === 'cavity' ? 'ao'
              : (item.v.mode === 'normal' || item.v.mode === 'worldNormal' ? 'normal'
                : (item.v.mode === 'curvature' || item.v.mode === 'thickness' ? 'roughness' : 'baseColor'))
          );
          bakedList.push({
            mode: item.v.mode,
            slot: resolvedSlot,
            layerName: item.raw.layerName || `Baked ${item.v.mode}`,
            baked,
          });
        }
      } catch (err) {
        pendingGeneratedGeo?.dispose?.();
        throw normalizeBakeError(err, reqCtx, 'bake.batch');
      }

      if (!applyToMaterial) {
        pendingGeneratedGeo?.dispose?.();
        return {
          agentId,
          slotIndex,
          count: bakedList.length,
          applied: false,
          accelBackend: 'rust-wasm',
          maps: bakedList.map((b) => ({
            mode: b.mode,
            width: b.baked.width,
            height: b.baked.height,
            appliedSlot: null,
            ms: b.baked.ms,
          })),
        };
      }

      let committed = false;
      try {
        if (!opts.forceJs) await initSharedRenderKernel().catch(() => {});
        reqCtx.assertActive();
        const res = await reqCtx.mutate('bake.batch', () => {
          if (pendingGeneratedGeo) {
            pendingGeneratedGeo.userData = { ...(mesh.geometry?.userData || {}), ...(pendingGeneratedGeo.userData || {}) };
            mesh.geometry = pendingGeneratedGeo;
          }
          const stack = ensurePaintLayerStack(material);
          for (const b of bakedList) {
            stack.applyRawRgbaToSlot(b.slot, b.baked.rgba, b.baked.width, b.baked.height, b.layerName, { forceJs: Boolean(opts.forceJs) });
          }
          ctx.changed();
          return {
            agentId,
            slotIndex,
            count: bakedList.length,
            applied: true,
            accelBackend: 'rust-wasm',
            maps: bakedList.map((b) => ({
              mode: b.mode,
              width: b.baked.width,
              height: b.baked.height,
              appliedSlot: b.slot,
              layerName: b.layerName,
              ms: b.baked.ms,
            })),
          };
        }, { txMode: 'deep', targetObjects: [mesh] });
        committed = true;
        return res;
      } catch (err) {
        if (!committed) pendingGeneratedGeo?.dispose?.();
        throw normalizeBakeError(err, reqCtx, 'bake.batch');
      }
    },
  };

  return { paintLayer, bake };
}

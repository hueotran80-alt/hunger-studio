/**
 * Multi-Channel / Multi-Layer Paint Surfaces backed by BlobStore & Three.js Textures
 * Supports both Browser HTMLCanvasElement (CanvasTexture) and Headless Node PixelSurface (DataTexture).
 * File: js/core/paint-layers.js
 */

import * as THREE from 'three';
import {
  isSharedRenderKernelReady,
  compositePaintLayerInWasm,
  strokePaintCapsuleInWasm,
  heightToNormalInWasm,
} from '../render/rust-render-bridge.js';

export const PAINT_BLEND_MODES = Object.freeze([
  'normal', 'multiply', 'add', 'screen', 'overlay', 'darken', 'lighten', 'subtract',
]);

export const PAINT_SLOTS = {
  baseColor: {
    key: 'baseColor',
    label: 'Base Color',
    mapKey: 'map',
    srgb: true,
    defaultRgba: [204, 204, 204, 255],
  },
  roughness: {
    key: 'roughness',
    label: 'Roughness',
    mapKey: 'roughnessMap',
    srgb: false,
    defaultRgba: [128, 128, 128, 255],
  },
  metalness: {
    key: 'metalness',
    label: 'Metallic',
    mapKey: 'metalnessMap',
    srgb: false,
    defaultRgba: [0, 0, 0, 255],
  },
  bump: {
    key: 'bump',
    label: 'Bump / Height',
    mapKey: 'bumpMap',
    srgb: false,
    defaultRgba: [128, 128, 128, 255],
  },
  ao: {
    key: 'ao',
    label: 'Ambient Occlusion',
    mapKey: 'aoMap',
    srgb: false,
    defaultRgba: [255, 255, 255, 255],
  },
  normal: {
    key: 'normal',
    label: 'Normal Map',
    mapKey: 'normalMap',
    srgb: false,
    defaultRgba: [128, 128, 255, 255],
  },
};

export const TILE_SIZE = 64;

function clampU8(v) {
  return v < 0 ? 0 : (v > 255 ? 255 : (v + 0.5) | 0);
}

/**
 * Deterministic CPU RGBA8 buffer with optional browser HTMLCanvasElement mirror.
 */
export class PixelSurface {
  constructor(width = 1024, height = 1024, initialRgba = null) {
    this.width = Math.max(1, width | 0);
    this.height = Math.max(1, height | 0);
    this.data = new Uint8ClampedArray(this.width * this.height * 4);
    this.canvas = null;
    this._ctx = null;
    if (typeof document !== 'undefined' && typeof document.createElement === 'function') {
      const c = document.createElement('canvas');
      c.width = this.width;
      c.height = this.height;
      const ctx = typeof c?.getContext === 'function' ? c.getContext('2d', { willReadFrequently: true }) : null;
      if (ctx) {
        this.canvas = c;
        this._ctx = ctx;
      }
    }
    if (initialRgba && initialRgba.length === 4) {
      this.fill(initialRgba[0], initialRgba[1], initialRgba[2], initialRgba[3]);
    }
  }

  fill(r, g, b, a = 255) {
    const d = this.data;
    const len = d.length;
    for (let i = 0; i < len; i += 4) {
      d[i] = r;
      d[i + 1] = g;
      d[i + 2] = b;
      d[i + 3] = a;
    }
    this.syncToCanvas();
  }

  setBytes(bytes) {
    if (!bytes || bytes.length !== this.data.length) return false;
    this.data.set(bytes);
    this.syncToCanvas();
    return true;
  }

  readRect(x, y, w, h) {
    const x0 = Math.max(0, x | 0);
    const y0 = Math.max(0, y | 0);
    const rw = Math.max(0, Math.min(this.width - x0, w | 0));
    const rh = Math.max(0, Math.min(this.height - y0, h | 0));
    const out = new Uint8ClampedArray(rw * rh * 4);
    for (let row = 0; row < rh; row++) {
      const srcOff = ((y0 + row) * this.width + x0) * 4;
      const dstOff = row * rw * 4;
      out.set(this.data.subarray(srcOff, srcOff + rw * 4), dstOff);
    }
    return out;
  }

  writeRect(x, y, w, h, bytes) {
    const x0 = Math.max(0, x | 0);
    const y0 = Math.max(0, y | 0);
    const rw = Math.max(0, Math.min(this.width - x0, w | 0));
    const rh = Math.max(0, Math.min(this.height - y0, h | 0));
    if (!rw || !rh) return;
    for (let row = 0; row < rh; row++) {
      const srcOff = row * rw * 4;
      const dstOff = ((y0 + row) * this.width + x0) * 4;
      this.data.set(bytes.subarray(srcOff, srcOff + rw * 4), dstOff);
    }
    if (this._ctx) {
      const imgData = this._ctx.createImageData(rw, rh);
      imgData.data.set(bytes.subarray(0, rw * rh * 4));
      this._ctx.putImageData(imgData, x0, y0);
    }
  }

  syncToCanvas() {
    if (!this._ctx) return;
    const img = this._ctx.createImageData(this.width, this.height);
    img.data.set(this.data);
    this._ctx.putImageData(img, 0, 0);
  }

  syncFromCanvas() {
    if (!this._ctx) return;
    const img = this._ctx.getImageData(0, 0, this.width, this.height);
    this.data.set(img.data);
  }

  rasterizeExternalImage(image) {
    if (!image) return false;
    if (image.data && image.width && image.height) {
      // Nearest/bilinear resample from DataTexture / ImageData
      const sw = image.width;
      const sh = image.height;
      const sdata = image.data;
      for (let y = 0; y < this.height; y++) {
        const sy = Math.min(sh - 1, Math.floor((y / this.height) * sh));
        for (let x = 0; x < this.width; x++) {
          const sx = Math.min(sw - 1, Math.floor((x / this.width) * sw));
          const si = (sy * sw + sx) * 4;
          const di = (y * this.width + x) * 4;
          this.data[di] = sdata[si];
          this.data[di + 1] = sdata[si + 1];
          this.data[di + 2] = sdata[si + 2];
          this.data[di + 3] = sdata[si + 3] ?? 255;
        }
      }
      this.syncToCanvas();
      return true;
    }
    if (this._ctx && typeof this._ctx.drawImage === 'function') {
      try {
        this._ctx.clearRect(0, 0, this.width, this.height);
        this._ctx.drawImage(image, 0, 0, this.width, this.height);
        this.syncFromCanvas();
        return true;
      } catch (_) {
        return false;
      }
    }
    return false;
  }

  clone() {
    const copy = new PixelSurface(this.width, this.height);
    copy.data.set(this.data);
    copy.syncToCanvas();
    return copy;
  }
}

export class PaintLayer {
  constructor(name = 'Layer', width = 1024, height = 1024, options = {}) {
    this.id = options.id || `pl_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
    this.name = name;
    this.visible = options.visible !== false;
    this.opacity = Number.isFinite(options.opacity) ? Math.max(0, Math.min(1, options.opacity)) : 1.0;
    this.blendMode = PAINT_BLEND_MODES.includes(options.blendMode) ? options.blendMode : 'normal';
    this.surface = new PixelSurface(width, height, options.fillRgba || null);
    if (options.bytes) {
      this.surface.setBytes(options.bytes);
    }
    this.mask = null;
    if (options.mask && options.mask.length === this.surface.width * this.surface.height) {
      this.mask = new Uint8ClampedArray(options.mask);
    }
  }

  get width() { return this.surface.width; }
  get height() { return this.surface.height; }
  get data() { return this.surface.data; }

  readRect(x, y, w, h) {
    return this.surface.readRect(x, y, w, h);
  }

  writeRect(x, y, w, h, bytes) {
    this.surface.writeRect(x, y, w, h, bytes);
  }

  snapshot() {
    return {
      id: this.id,
      name: this.name,
      visible: this.visible,
      opacity: this.opacity,
      blendMode: this.blendMode,
      width: this.width,
      height: this.height,
      bytes: new Uint8ClampedArray(this.data),
      mask: this.mask ? new Uint8ClampedArray(this.mask) : null,
    };
  }
}

function jsBlendChannel(b, s, mode) {
  switch (mode) {
    case 'multiply': return (b * s) / 255;
    case 'add': return Math.min(255, b + s);
    case 'screen': return 255 - ((255 - b) * (255 - s)) / 255;
    case 'overlay': {
      const bn = b / 255;
      const sn = s / 255;
      const r = bn < 0.5 ? 2 * bn * sn : 1 - 2 * (1 - bn) * (1 - sn);
      return r * 255;
    }
    case 'darken': return Math.min(b, s);
    case 'lighten': return Math.max(b, s);
    case 'subtract': return Math.max(0, b - s);
    default: return s;
  }
}

function jsStrokeCapsule(dst, width, height, { x0, y0, x1, y1, radius, hardness = 0.5, rgba = [255, 255, 255, 255], opacity = 1.0, erase = false }) {
  if (!Number.isFinite(radius) || radius <= 0 || !Number.isFinite(opacity) || opacity <= 0) return 0;
  const r = rgba[0] | 0, g = rgba[1] | 0, b = rgba[2] | 0, a = (rgba[3] ?? 255) | 0;
  if (!erase && a === 0) return 0;
  const minX = Math.max(0, Math.min(width - 1, Math.floor(Math.min(x0, x1) - radius)));
  const maxX = Math.max(0, Math.min(width - 1, Math.ceil(Math.max(x0, x1) + radius)));
  const minY = Math.max(0, Math.min(height - 1, Math.floor(Math.min(y0, y1) - radius)));
  const maxY = Math.max(0, Math.min(height - 1, Math.ceil(Math.max(y0, y1) + radius)));
  const rSq = radius * radius;
  const invR = 1 / radius;
  const h = Math.max(0, Math.min(0.98, hardness));
  const vx = x1 - x0, vy = y1 - y0;
  const lenSq = vx * vx + vy * vy;
  const saScale = (a / 255) * opacity;
  let touched = 0;
  for (let y = minY; y <= maxY; y++) {
    const py = y + 0.5;
    const rowOff = y * width;
    for (let x = minX; x <= maxX; x++) {
      const px = x + 0.5;
      let d2;
      if (lenSq <= 1e-12) {
        const dx = px - x0, dy = py - y0;
        d2 = dx * dx + dy * dy;
      } else {
        const t = Math.max(0, Math.min(1, ((px - x0) * vx + (py - y0) * vy) / lenSq));
        const dx = px - (x0 + vx * t), dy = py - (y0 + vy * t);
        d2 = dx * dx + dy * dy;
      }
      if (d2 > rSq) continue;
      const distNorm = Math.min(1, Math.sqrt(d2) * invR);
      let fall = 1;
      if (distNorm > h) {
        const k = (distNorm - h) / (1 - h);
        const s = 1 - k;
        fall = s * s * (3 - 2 * s);
      }
      if (fall <= 1e-6) continue;
      const i = (rowOff + x) * 4;
      if (erase) {
        dst[i + 3] = clampU8(dst[i + 3] * (1 - Math.min(1, opacity * fall)));
      } else {
        const alpha = Math.min(1, saScale * fall);
        const da = dst[i + 3] / 255;
        const outA = alpha + da * (1 - alpha);
        if (outA > 1e-6) {
          const invOut = 1 / outA;
          const wDst = da * (1 - alpha);
          dst[i] = clampU8((r * alpha + dst[i] * wDst) * invOut);
          dst[i + 1] = clampU8((g * alpha + dst[i + 1] * wDst) * invOut);
          dst[i + 2] = clampU8((b * alpha + dst[i + 2] * wDst) * invOut);
          dst[i + 3] = clampU8(outA * 255);
        }
      }
      touched += 1;
    }
  }
  return touched;
}

function jsHeightToNormal(heightRgba, width, height, strength = 2.0, invertY = false) {
  const out = new Uint8ClampedArray(width * height * 4);
  const sampleH = (x, y) => {
    const i = (y * width + x) * 4;
    return (0.299 * heightRgba[i] + 0.587 * heightRgba[i + 1] + 0.114 * heightRgba[i + 2]) / 255;
  };
  const scale = strength / 16;
  const ySign = invertY ? -1 : 1;
  for (let y = 0; y < height; y++) {
    const ym = Math.max(0, y - 1);
    const yp = Math.min(height - 1, y + 1);
    for (let x = 0; x < width; x++) {
      const xm = Math.max(0, x - 1);
      const xp = Math.min(width - 1, x + 1);
      const tl = sampleH(xm, ym), tc = sampleH(x, ym), tr = sampleH(xp, ym);
      const ml = sampleH(xm, y), mr = sampleH(xp, y);
      const bl = sampleH(xm, yp), bc = sampleH(x, yp), br = sampleH(xp, yp);
      const dx = (3 * tr + 10 * mr + 3 * br) - (3 * tl + 10 * ml + 3 * bl);
      const dyDown = (3 * bl + 10 * bc + 3 * br) - (3 * tl + 10 * tc + 3 * tr);
      const nx = -dx * scale;
      const ny = dyDown * scale * ySign;
      const invLen = 1 / Math.hypot(nx, ny, 1);
      const o = (y * width + x) * 4;
      out[o] = clampU8((nx * invLen * 0.5 + 0.5) * 255);
      out[o + 1] = clampU8((ny * invLen * 0.5 + 0.5) * 255);
      out[o + 2] = clampU8((invLen * 0.5 + 0.5) * 255);
      out[o + 3] = 255;
    }
  }
  return out;
}

const STACK_BY_MATERIAL = new WeakMap();

export class PaintLayerStack {
  constructor(material, options = {}) {
    this.material = material;
    this.dataBlockRegistry = options.dataBlockRegistry || null;
    this.blobStore = options.blobStore || null;
    this.slots = new Map();
    this.revision = 0;
    if (material && typeof material === 'object') {
      STACK_BY_MATERIAL.set(material, this);
    }
  }

  getSlot(slotKey) {
    return this.slots.get(slotKey) || null;
  }

  ensureSlot(slotKey = 'baseColor', width = 1024, height = 1024, opts = {}) {
    const spec = PAINT_SLOTS[slotKey] || PAINT_SLOTS.baseColor;
    let slot = this.slots.get(spec.key);
    if (slot) return slot;

    const w = Math.max(16, Math.min(4096, width | 0));
    const h = Math.max(16, Math.min(4096, height | 0));
    const composite = new PixelSurface(w, h, spec.defaultRgba);

    // Seed background layer from existing material texture or base color
    let fillRgba = [...spec.defaultRgba];
    if (spec.key === 'baseColor' && this.material?.color && !this.material[spec.mapKey]) {
      const c = this.material.color;
      const rgb = { r: 0.8, g: 0.8, b: 0.8 };
      c.getRGB(rgb, THREE.SRGBColorSpace);
      fillRgba = [clampU8(rgb.r * 255), clampU8(rgb.g * 255), clampU8(rgb.b * 255), 255];
      if (!opts.preserveMaterialTint) {
        this.material.color.setRGB(1, 1, 1);
      }
    } else if (spec.key === 'roughness' && this.material && !this.material[spec.mapKey]) {
      const r = clampU8((this.material.roughness ?? 0.5) * 255);
      fillRgba = [r, r, r, 255];
      if (!opts.preserveMaterialTint) {
        this.material.roughness = 1.0;
      }
    } else if (spec.key === 'metalness' && this.material && !this.material[spec.mapKey]) {
      const m = clampU8((this.material.metalness ?? 0.0) * 255);
      fillRgba = [m, m, m, 255];
      if (!opts.preserveMaterialTint) {
        this.material.metalness = 1.0;
      }
    }

    const baseLayer = new PaintLayer('Base Layer', w, h, { fillRgba });
    const existingTex = this.material?.[spec.mapKey];
    if (existingTex?.image) {
      baseLayer.surface.rasterizeExternalImage(existingTex.image);
    }

    let texture = existingTex;
    if (!texture || (!texture.isCanvasTexture && !texture.isDataTexture)) {
      texture = this._createTextureFromSurface(composite, spec.srgb);
    } else if (composite.canvas) {
      if (texture.isCanvasTexture && texture.image?.width === w && texture.image?.height === h) {
        texture.image = composite.canvas;
        texture.flipY = true;
        texture.needsUpdate = true;
      } else {
        texture = this._createTextureFromSurface(composite, spec.srgb);
      }
    } else if (texture.isDataTexture && texture.image?.width === w && texture.image?.height === h) {
      texture.image = { data: composite.data, width: w, height: h };
      texture.flipY = true;
      texture.needsUpdate = true;
    } else {
      texture = this._createTextureFromSurface(composite, spec.srgb);
    }

    slot = {
      key: spec.key,
      width: w,
      height: h,
      layers: [baseLayer],
      activeLayerId: baseLayer.id,
      composite,
      texture,
      srgb: spec.srgb,
    };
    this.slots.set(spec.key, slot);
    if (this.material) {
      this.material[spec.mapKey] = texture;
      this.material.needsUpdate = true;
    }
    this.compositeSlot(spec.key, { forceJs: Boolean(opts.forceJs) });
    this._registerImageDataBlock(spec.key, slot);
    return slot;
  }

  _createTextureFromSurface(surface, srgb) {
    let tex;
    if (surface.canvas) {
      tex = new THREE.CanvasTexture(surface.canvas);
    } else {
      tex = new THREE.DataTexture(surface.data, surface.width, surface.height, THREE.RGBAFormat);
    }
    tex.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
    tex.flipY = true;
    tex.wrapS = THREE.RepeatWrapping;
    tex.wrapT = THREE.RepeatWrapping;
    tex.needsUpdate = true;
    return tex;
  }

  _registerImageDataBlock(slotKey, slot) {
    if (!this.dataBlockRegistry || typeof this.dataBlockRegistry.register !== 'function') return;
    const matName = this.material?.name || 'Material';
    const id = `img_${this.material?.uuid?.slice(0, 8) || 'mat'}_${slotKey}`;
    this.dataBlockRegistry.register('images', id, {
      name: `${matName}_${slotKey}`,
      imageUuid: slot.texture?.uuid,
      width: slot.width,
      height: slot.height,
      slot: slotKey,
    });
  }

  getActiveLayer(slotKey = 'baseColor') {
    const slot = this.slots.get(slotKey);
    if (!slot || !slot.layers.length) return null;
    return slot.layers.find((l) => l.id === slot.activeLayerId) || slot.layers[slot.layers.length - 1];
  }

  addLayer(slotKey = 'baseColor', name = null, fillRgba = [0, 0, 0, 0], options = {}) {
    const forceJs = Boolean(options.forceJs);
    const slot = this.ensureSlot(slotKey, 1024, 1024, { forceJs });
    const layer = new PaintLayer(name || `Layer ${slot.layers.length + 1}`, slot.width, slot.height, {
      ...options,
      fillRgba,
    });
    slot.layers.push(layer);
    slot.activeLayerId = layer.id;
    this.compositeSlot(slotKey, { forceJs });
    return layer;
  }

  updateLayer(slotKey, layerId, patch = {}, opts = {}) {
    const slot = this.slots.get(slotKey);
    if (!slot) return null;
    const layer = slot.layers.find((l) => l.id === layerId);
    if (!layer) return null;
    if (patch.name !== undefined) layer.name = String(patch.name);
    if (patch.visible !== undefined) layer.visible = Boolean(patch.visible);
    if (patch.opacity !== undefined && Number.isFinite(Number(patch.opacity))) {
      layer.opacity = Math.max(0, Math.min(1, Number(patch.opacity)));
    }
    if (patch.blendMode !== undefined && PAINT_BLEND_MODES.includes(patch.blendMode)) {
      layer.blendMode = patch.blendMode;
    }
    if (patch.mask !== undefined) {
      if (patch.mask === null) layer.mask = null;
      else if (patch.mask.length === layer.width * layer.height) layer.mask = new Uint8ClampedArray(patch.mask);
    }
    this.compositeSlot(slotKey, opts);
    return layer;
  }

  reorderLayer(slotKey, layerId, toIndex, opts = {}) {
    const slot = this.slots.get(slotKey);
    if (!slot) return false;
    const fromIdx = slot.layers.findIndex((l) => l.id === layerId);
    if (fromIdx === -1) return false;
    const clampedTo = Math.max(0, Math.min(slot.layers.length - 1, toIndex | 0));
    if (fromIdx === clampedTo) return true;
    const [moved] = slot.layers.splice(fromIdx, 1);
    slot.layers.splice(clampedTo, 0, moved);
    this.compositeSlot(slotKey, opts);
    return true;
  }

  strokeLayer(slotKey, layerId, strokeOpts = {}) {
    const slot = this.slots.get(slotKey);
    if (!slot) return null;
    const layer = layerId ? slot.layers.find((l) => l.id === layerId) : this.getActiveLayer(slotKey);
    if (!layer) return null;
    const forceJs = Boolean(strokeOpts.forceJs);
    let touched = null;
    let accelBackend = 'js';
    if (!forceJs && isSharedRenderKernelReady()) {
      const wasmTouched = strokePaintCapsuleInWasm(layer.data, layer.width, layer.height, strokeOpts);
      if (wasmTouched !== null) {
        touched = wasmTouched;
        accelBackend = 'rust-wasm';
      }
    }
    if (touched === null) {
      touched = jsStrokeCapsule(layer.data, layer.width, layer.height, strokeOpts);
      accelBackend = 'js';
    }
    layer.surface.syncToCanvas();
    if (strokeOpts.recomposite !== false) {
      this.compositeSlot(slotKey, { forceJs });
    }
    return { layerId: layer.id, touched, accelBackend, compositeBackend: slot.lastAccelBackend };
  }

  heightToNormalSlot(sourceSlotKey = 'bump', targetSlotKey = 'normal', { strength = 2.0, invertY = false, layerName = 'Normal from Height', forceJs = false } = {}) {
    const srcSlot = this.slots.get(sourceSlotKey);
    if (!srcSlot) return null;
    this.compositeSlot(sourceSlotKey, { forceJs });
    const srcData = srcSlot.composite.data;
    let normalBytes = null;
    let accelBackend = 'js';
    if (!forceJs && isSharedRenderKernelReady()) {
      const wasmNorm = heightToNormalInWasm(srcData, srcSlot.width, srcSlot.height, strength, invertY);
      if (wasmNorm) {
        normalBytes = wasmNorm;
        accelBackend = 'rust-wasm';
      }
    }
    if (!normalBytes) {
      normalBytes = jsHeightToNormal(srcData, srcSlot.width, srcSlot.height, strength, invertY);
      accelBackend = 'js';
    }
    this.applyRawRgbaToSlot(targetSlotKey, normalBytes, srcSlot.width, srcSlot.height, layerName, { forceJs });
    return {
      sourceSlot: sourceSlotKey,
      targetSlot: targetSlotKey,
      width: srcSlot.width,
      height: srcSlot.height,
      strength,
      invertY: Boolean(invertY),
      accelBackend,
    };
  }

  removeLayer(slotKey, layerId, opts = {}) {
    const slot = this.slots.get(slotKey);
    if (!slot || slot.layers.length <= 1) return false;
    const idx = slot.layers.findIndex((l) => l.id === layerId);
    if (idx === -1) return false;
    slot.layers.splice(idx, 1);
    if (slot.activeLayerId === layerId) {
      slot.activeLayerId = slot.layers[Math.max(0, idx - 1)].id;
    }
    this.compositeSlot(slotKey, opts);
    return true;
  }

  snapshotSlot(slotKey) {
    const slot = this.slots.get(slotKey);
    if (!slot) return null;
    return {
      width: slot.width,
      height: slot.height,
      activeLayerId: slot.activeLayerId,
      layers: slot.layers.map((l) => l.snapshot()),
    };
  }

  restoreSlotSnapshot(slotKey, snap) {
    if (!snap) return;
    const slot = this.ensureSlot(slotKey, snap.width, snap.height);
    if (slot.width !== snap.width || slot.height !== snap.height) {
      const spec = PAINT_SLOTS[slotKey] || PAINT_SLOTS.baseColor;
      slot.width = snap.width;
      slot.height = snap.height;
      slot.composite = new PixelSurface(snap.width, snap.height, spec.defaultRgba);
      const tex = this._createTextureFromSurface(slot.composite, slot.srgb);
      slot.texture = tex;
      if (this.material) {
        this.material[spec.mapKey] = tex;
        this.material.needsUpdate = true;
      }
    }
    slot.layers = snap.layers.map((s) => new PaintLayer(s.name, s.width, s.height, {
      id: s.id,
      visible: s.visible,
      opacity: s.opacity,
      blendMode: s.blendMode,
      bytes: s.bytes,
      mask: s.mask || null,
    }));
    slot.activeLayerId = snap.activeLayerId;
    this.compositeSlot(slotKey);
  }

  /**
   * Composites visible layers in the slot into `slot.composite` and flags `slot.texture.needsUpdate = true`.
   * Automatically accelerates via Rust WASM (`rk_paint_composite_layer`) when initialized and `!forceJs`.
   */
  compositeSlot(slotKey = 'baseColor', { forceJs = false } = {}) {
    const slot = this.slots.get(slotKey);
    if (!slot) return null;
    const out = slot.composite.data;
    const spec = PAINT_SLOTS[slotKey] || PAINT_SLOTS.baseColor;
    const [dr, dg, db, da] = spec.defaultRgba;
    const nPix = slot.width * slot.height;

    // Seed with base spec color at alpha 255
    for (let i = 0; i < nPix * 4; i += 4) {
      out[i] = dr;
      out[i + 1] = dg;
      out[i + 2] = db;
      out[i + 3] = da;
    }

    let wasmLayers = 0;
    let jsLayers = 0;

    for (const layer of slot.layers) {
      if (!layer.visible || layer.opacity <= 0) continue;
      const src = layer.data;
      const op = layer.opacity;
      const mode = layer.blendMode;
      const mask = layer.mask && layer.mask.length === nPix ? layer.mask : null;

      if (!forceJs && isSharedRenderKernelReady()) {
        const ok = compositePaintLayerInWasm(out, src, mask, nPix, op, mode);
        if (ok) {
          wasmLayers += 1;
          continue;
        }
      }

      jsLayers += 1;
      for (let p = 0; p < nPix; p++) {
        const i = p * 4;
        const srcA = src[i + 3];
        if (srcA === 0) continue;
        const maskFactor = mask ? (mask[p] / 255) : 1;
        if (maskFactor <= 0) continue;
        const sa = (srcA / 255) * maskFactor * op;
        if (sa <= 0) continue;
        const br = out[i];
        const bg = out[i + 1];
        const bb = out[i + 2];
        const rr = jsBlendChannel(br, src[i], mode);
        const rg = jsBlendChannel(bg, src[i + 1], mode);
        const rb = jsBlendChannel(bb, src[i + 2], mode);
        out[i] = clampU8(br + (rr - br) * sa);
        out[i + 1] = clampU8(bg + (rg - bg) * sa);
        out[i + 2] = clampU8(bb + (rb - bb) * sa);
        out[i + 3] = 255;
      }
    }

    slot.lastAccelBackend = wasmLayers > 0 && jsLayers === 0 ? 'rust-wasm' : (wasmLayers > 0 ? 'mixed' : 'js');
    this.revision += 1;

    slot.composite.syncToCanvas();
    if (slot.texture) {
      if (slot.texture.isDataTexture && slot.texture.image) {
        slot.texture.image.data = out;
      }
      slot.texture.needsUpdate = true;
    }
    return slot.texture;
  }

  /**
   * Captures baked or painted RGBA8 buffer into an active/new layer on `slotKey`.
   */
  applyRawRgbaToSlot(slotKey, rgba, width, height, layerName = 'Baked Map', opts = {}) {
    const slot = this.ensureSlot(slotKey, width, height, opts);
    if (slot.width !== width || slot.height !== height) {
      // Resize slot backing cleanly to match bake target resolution without eagerly disposing prior texture (Undo-safe)
      slot.width = width;
      slot.height = height;
      slot.composite = new PixelSurface(width, height, PAINT_SLOTS[slotKey]?.defaultRgba);
      const tex = this._createTextureFromSurface(slot.composite, slot.srgb);
      slot.texture = tex;
      if (this.material) {
        const spec = PAINT_SLOTS[slotKey] || PAINT_SLOTS.baseColor;
        this.material[spec.mapKey] = tex;
        this.material.needsUpdate = true;
      }
      slot.layers = [];
    }
    const existing = slot.layers.find((l) => l.name === layerName);
    if (existing && existing.width === width && existing.height === height) {
      existing.surface.setBytes(rgba);
      slot.activeLayerId = existing.id;
    } else {
      const layer = new PaintLayer(layerName, width, height, { bytes: rgba });
      slot.layers.push(layer);
      slot.activeLayerId = layer.id;
    }
    this.compositeSlot(slotKey, opts);
    this._registerImageDataBlock(slotKey, slot);
    return slot;
  }

  toJSONSync() {
    const resolved = new Map();
    for (const [key, slot] of this.slots.entries()) {
      resolved.set(key, slot.layers.map((layer) => {
        const bytes = new Uint8Array(layer.data.buffer, layer.data.byteOffset, layer.data.byteLength);
        const mask = layer.mask
          ? { b64: bytesToB64(new Uint8Array(layer.mask.buffer, layer.mask.byteOffset, layer.mask.byteLength)) }
          : null;
        return { pixels: { b64: bytesToB64(bytes) }, mask };
      }));
    }
    return encodeSlotsWithResolvedPayloads(this.slots, resolved);
  }

  async toJSON(putBlobFn = null) {
    if (typeof putBlobFn !== 'function') return this.toJSONSync();
    const resolved = new Map();
    for (const [key, slot] of this.slots.entries()) {
      const payloads = [];
      for (const layer of slot.layers) {
        const bytes = new Uint8Array(layer.data.buffer, layer.data.byteOffset, layer.data.byteLength);
        const res = await putBlobFn(bytes, { mime: 'application/octet-stream', kind: `paint_${key}` });
        let maskPayload = null;
        if (layer.mask) {
          const mBytes = new Uint8Array(layer.mask.buffer, layer.mask.byteOffset, layer.mask.byteLength);
          const mRes = await putBlobFn(mBytes, { mime: 'application/octet-stream', kind: `paint_${key}_mask` });
          maskPayload = { __blobRef: typeof mRes === 'string' ? mRes : mRes.ref, byteLength: mBytes.byteLength };
        }
        payloads.push({
          pixels: { __blobRef: typeof res === 'string' ? res : res.ref, byteLength: bytes.byteLength },
          mask: maskPayload,
        });
      }
      resolved.set(key, payloads);
    }
    return encodeSlotsWithResolvedPayloads(this.slots, resolved);
  }

  static fromJSONSync(material, data, options = {}) {
    const decoded = new Map();
    const decodedMasks = new Map();
    if (data && typeof data === 'object') {
      for (const [slotKey, slotData] of Object.entries(data)) {
        if (!slotData || !Array.isArray(slotData.layers)) continue;
        slotData.layers.forEach((l, idx) => {
          if (l.pixels?.b64) decoded.set(`${slotKey}:${idx}`, b64ToBytes(l.pixels.b64));
          if (l.mask?.b64) decodedMasks.set(`${slotKey}:${idx}`, b64ToBytes(l.mask.b64));
        });
      }
    }
    return buildStackFromDecodedSlots(material, data, decoded, decodedMasks, options);
  }

  static async fromJSON(material, data, getBlobFn = null, options = {}) {
    const decoded = new Map();
    const decodedMasks = new Map();
    if (data && typeof data === 'object') {
      for (const [slotKey, slotData] of Object.entries(data)) {
        if (!slotData || !Array.isArray(slotData.layers)) continue;
        for (let idx = 0; idx < slotData.layers.length; idx++) {
          const l = slotData.layers[idx];
          if (l.pixels?.__blobRef && typeof getBlobFn === 'function') {
            const raw = await getBlobFn(l.pixels.__blobRef);
            if (raw) decoded.set(`${slotKey}:${idx}`, new Uint8ClampedArray(raw.buffer, raw.byteOffset, raw.byteLength));
          } else if (l.pixels?.b64) {
            decoded.set(`${slotKey}:${idx}`, b64ToBytes(l.pixels.b64));
          }
          if (l.mask?.__blobRef && typeof getBlobFn === 'function') {
            const rawMask = await getBlobFn(l.mask.__blobRef);
            if (rawMask) decodedMasks.set(`${slotKey}:${idx}`, new Uint8ClampedArray(rawMask.buffer, rawMask.byteOffset, rawMask.byteLength));
          } else if (l.mask?.b64) {
            decodedMasks.set(`${slotKey}:${idx}`, b64ToBytes(l.mask.b64));
          }
        }
      }
    }
    return buildStackFromDecodedSlots(material, data, decoded, decodedMasks, options);
  }
}

function bytesToB64(bytes) {
  if (typeof btoa === 'function') {
    let bin = '';
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
      bin += String.fromCharCode(...bytes.subarray(i, Math.min(i + chunk, bytes.length)));
    }
    return btoa(bin);
  }
  return Buffer.from(bytes).toString('base64');
}

function b64ToBytes(b64) {
  if (typeof atob === 'function') {
    const bin = atob(b64);
    const out = new Uint8ClampedArray(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }
  return new Uint8ClampedArray(Buffer.from(b64, 'base64'));
}

function encodeSlotsWithResolvedPayloads(slots, resolvedPayloads) {
  const serializedSlots = {};
  for (const [key, slot] of slots.entries()) {
    const payloads = resolvedPayloads.get(key) || [];
    serializedSlots[key] = {
      width: slot.width,
      height: slot.height,
      activeLayerId: slot.activeLayerId,
      layers: slot.layers.map((layer, idx) => {
        const entry = payloads[idx];
        const pixels = entry && 'pixels' in entry ? entry.pixels : entry;
        const mask = entry && 'mask' in entry ? entry.mask : null;
        return {
          id: layer.id,
          name: layer.name,
          visible: layer.visible,
          opacity: layer.opacity,
          blendMode: layer.blendMode,
          width: layer.width,
          height: layer.height,
          pixels,
          ...(mask ? { mask } : {}),
        };
      }),
    };
  }
  return serializedSlots;
}

function buildStackFromDecodedSlots(material, data, decodedBytesByLayer, decodedMasksByLayer = null, options = {}) {
  const stack = new PaintLayerStack(material, options);
  if (!data || typeof data !== 'object') return stack;
  for (const [slotKey, slotData] of Object.entries(data)) {
    if (!slotData || !Array.isArray(slotData.layers) || slotData.layers.length === 0) continue;
    const spec = PAINT_SLOTS[slotKey] || PAINT_SLOTS.baseColor;
    const w = slotData.width || 1024;
    const h = slotData.height || 1024;
    const composite = new PixelSurface(w, h, spec.defaultRgba);
    const layers = slotData.layers.map((l, idx) => new PaintLayer(l.name, l.width || w, l.height || h, {
      id: l.id,
      visible: l.visible,
      opacity: l.opacity,
      blendMode: l.blendMode,
      bytes: decodedBytesByLayer.get(`${slotKey}:${idx}`) || null,
      mask: decodedMasksByLayer?.get(`${slotKey}:${idx}`) || null,
    }));
    const texture = stack._createTextureFromSurface(composite, spec.srgb);
    stack.slots.set(slotKey, {
      key: slotKey,
      width: w,
      height: h,
      layers,
      activeLayerId: slotData.activeLayerId || layers[layers.length - 1].id,
      composite,
      texture,
      srgb: spec.srgb,
    });
    if (material) {
      material[spec.mapKey] = texture;
      material.needsUpdate = true;
    }
    stack.compositeSlot(slotKey);
  }
  return stack;
}

function collectStacksMapFromRoot(root) {
  const out = {};
  if (!root) return out;
  const seen = new Set();
  root.traverse((obj) => {
    if (!obj.isMesh || !obj.material) return;
    const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
    for (const mat of mats) {
      if (!mat || seen.has(mat.uuid)) continue;
      seen.add(mat.uuid);
      const stack = getPaintLayerStack(mat);
      if (stack && stack.slots.size > 0) out[mat.uuid] = stack;
    }
  });
  return out;
}

function mapMaterialsByUuid(root) {
  const byMatUuid = new Map();
  root?.traverse?.((obj) => {
    if (!obj.isMesh || !obj.material) return;
    const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
    for (const mat of mats) {
      if (mat) byMatUuid.set(mat.uuid, mat);
    }
  });
  return byMatUuid;
}

/**
 * Retrieves an existing PaintLayerStack for a material without creating one.
 */
export function getPaintLayerStack(material) {
  if (!material) return null;
  return STACK_BY_MATERIAL.get(material) || null;
}

/**
 * Retrieves or creates the PaintLayerStack attached to a material.
 */
export function ensurePaintLayerStack(material, options = {}) {
  if (!material) return null;
  const existing = STACK_BY_MATERIAL.get(material);
  if (existing instanceof PaintLayerStack) {
    return existing;
  }
  return new PaintLayerStack(material, options);
}

export function serializeScenePaintStacksSync(root) {
  const out = collectStacksMapFromRoot(root);
  const encoded = {};
  for (const [uuid, stack] of Object.entries(out)) {
    encoded[uuid] = stack.toJSONSync();
  }
  return encoded;
}

export async function serializeScenePaintStacks(root, putBlobFn = null) {
  const out = collectStacksMapFromRoot(root);
  const encoded = {};
  for (const [uuid, stack] of Object.entries(out)) {
    encoded[uuid] = await stack.toJSON(putBlobFn);
  }
  return encoded;
}

export function restoreScenePaintStacksSync(root, paintStacksMap, options = {}) {
  if (!root || !paintStacksMap || typeof paintStacksMap !== 'object') return 0;
  const byMatUuid = mapMaterialsByUuid(root);
  let restored = 0;
  for (const [uuid, stackData] of Object.entries(paintStacksMap)) {
    const mat = byMatUuid.get(uuid);
    if (!mat) continue;
    PaintLayerStack.fromJSONSync(mat, stackData, options);
    restored++;
  }
  return restored;
}

export async function restoreScenePaintStacks(root, paintStacksMap, getBlobFn = null, options = {}) {
  if (!root || !paintStacksMap || typeof paintStacksMap !== 'object') return 0;
  const byMatUuid = mapMaterialsByUuid(root);
  let restored = 0;
  for (const [uuid, stackData] of Object.entries(paintStacksMap)) {
    const mat = byMatUuid.get(uuid);
    if (!mat) continue;
    await PaintLayerStack.fromJSON(mat, stackData, getBlobFn, options);
    restored++;
  }
  return restored;
}

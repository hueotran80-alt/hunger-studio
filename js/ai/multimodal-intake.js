/**
 * Track 4.9A Browser-First Multimodal Intake Pipeline.
 * Unifies file picker, drag-drop, clipboard paste, active viewport capture, and Scene Reference Plane extraction.
 * Enforces real binary signature checks, EXIF stripping via canvas re-encode, full-resolution alpha detection,
 * blueprint/sketch role re-encoding, GIF first-frame capture, deterministic local color palette extraction,
 * sequential decode (bounded peak RAM), order-preserving async slots, and deterministic resource disposal.
 */
import {
  ATTACHMENT_ROLES,
  MAX_USER_ATTACHMENTS_PER_TURN,
  TARGET_TURN_IMAGES_BYTES,
  detectImageSignature,
  measureUtf8Bytes,
  normalizeAttachmentRole,
  sanitizeUntrustedLabel,
  validateImageDataUrl,
} from './ai-image-policy.js';

export { ATTACHMENT_ROLES };

const ALLOWED_INPUT_FILE_MIMES = new Set(['image/png', 'image/jpeg', 'image/jpg', 'image/webp', 'image/gif']);
const rgbToHex = (r, g, b) => `#${[r, g, b].map((v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0')).join('')}`;
const colorDistSq = (a, b) => (a[0] - b[0]) ** 2 + (a[1] - b[1]) ** 2 + (a[2] - b[2]) ** 2;

/**
 * Pure deterministic local visual analyzer on RGBA pixel data (works in Node & Browser).
 * Computes alpha presence, average luminance, and up to 5 distinct dominant hex swatches.
 */
export function extractLocalVisualMetadata(rgba, origWidth, origHeight) {
  const w = Math.max(1, Math.round(Number(origWidth) || 1));
  const h = Math.max(1, Math.round(Number(origHeight) || 1));
  const aspectRatio = Math.round((w / h) * 1000) / 1000;
  const orientation = Math.abs(aspectRatio - 1) <= 0.08 ? 'square' : (aspectRatio > 1 ? 'landscape' : 'portrait');
  if (!rgba || typeof rgba.length !== 'number' || rgba.length < 4) {
    return { width: w, height: h, aspectRatio, orientation, hasAlpha: false, avgLuminance: 0, palette: [] };
  }

  let hasAlpha = false;
  let lumSum = 0;
  let opaqueCount = 0;
  const buckets = new Map();
  for (let i = 0; i + 3 < rgba.length; i += 4) {
    const r = rgba[i], g = rgba[i + 1], b = rgba[i + 2], a = rgba[i + 3];
    if (a < 255) hasAlpha = true;
    if (a < 24) continue;
    opaqueCount += 1;
    lumSum += 0.2126 * r + 0.7152 * g + 0.0722 * b;
    const key = ((r >> 4) << 8) | ((g >> 4) << 4) | (b >> 4);
    const entry = buckets.get(key);
    if (entry) { entry.c += 1; entry.r += r; entry.g += g; entry.b += b; }
    else buckets.set(key, { c: 1, r, g, b });
  }

  const sorted = [...buckets.values()].sort((x, y) => y.c - x.c);
  const picked = [];
  for (const bkt of sorted) {
    const rgb = [bkt.r / bkt.c, bkt.g / bkt.c, bkt.b / bkt.c];
    if (picked.every((prev) => colorDistSq(prev, rgb) >= 900)) {
      picked.push(rgb);
      if (picked.length >= 5) break;
    }
  }
  const palette = picked.map(([r, g, b]) => rgbToHex(r, g, b));
  const avgLuminance = opaqueCount > 0 ? Math.round((lumSum / opaqueCount) * 10) / 10 : 0;
  return { width: w, height: h, aspectRatio, orientation, hasAlpha, avgLuminance, palette };
}

function createTempCanvas(width, height) {
  if (typeof document === 'undefined') return null;
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(width));
  canvas.height = Math.max(1, Math.round(height));
  return canvas;
}

function disposeTempCanvas(canvas) {
  if (!canvas) return;
  try { canvas.width = 0; canvas.height = 0; } catch (_) {}
}

function sampleSourcePixels(source, srcW, srcH) {
  const side = 64;
  const tmp = createTempCanvas(side, side);
  if (!tmp) return null;
  try {
    const ctx = tmp.getContext('2d', { willReadFrequently: true });
    if (!ctx) return null;
    ctx.clearRect(0, 0, side, side);
    ctx.drawImage(source, 0, 0, srcW, srcH, 0, 0, side, side);
    return ctx.getImageData(0, 0, side, side).data;
  } catch {
    return null;
  } finally {
    disposeTempCanvas(tmp);
  }
}

/**
 * Exact full-resolution (up to 1440px) alpha detector so even tiny 1x1 / 5x5 transparent holes
 * in a 1024x1024 PNG are never lost to 64x64 bilinear downsampling.
 */
function detectSourceTransparency(source, srcW, srcH, maxScanDim = 1440) {
  const scale = Math.min(1, maxScanDim / Math.max(srcW, srcH, 1));
  const w = Math.max(1, Math.round(srcW * scale));
  const h = Math.max(1, Math.round(srcH * scale));
  const tmp = createTempCanvas(w, h);
  if (!tmp) return false;
  try {
    const ctx = tmp.getContext('2d', { willReadFrequently: true });
    if (!ctx) return false;
    ctx.imageSmoothingEnabled = false;
    ctx.clearRect(0, 0, w, h);
    ctx.drawImage(source, 0, 0, srcW, srcH, 0, 0, w, h);
    const data = ctx.getImageData(0, 0, w, h).data;
    for (let i = 3; i < data.length; i += 4) {
      if (data[i] < 255) return true;
    }
    return false;
  } catch {
    return false;
  } finally {
    disposeTempCanvas(tmp);
  }
}

function encodeCanvasAdaptive(source, srcW, srcH, { role = 'reference', hasAlpha = false, maxDim = 1280, maxDataUrlBytes = 420_000 } = {}) {
  const isLineArt = role.startsWith('blueprint_') || role === 'sketch';
  const dimLadder = isLineArt
    ? [Math.min(maxDim, 1440), 1280, 1024, 896, 768]
    : [Math.min(maxDim, 1280), 1024, 896, 768, 640];
  const uniqueDims = [...new Set(dimLadder.filter((d) => d >= 256))];

  const formats = hasAlpha
    ? [{ mime: 'image/png', qualities: [undefined] }, { mime: 'image/webp', qualities: [0.9, 0.8, 0.7] }]
    : (isLineArt
      ? [{ mime: 'image/png', qualities: [undefined] }, { mime: 'image/webp', qualities: [0.92, 0.84, 0.74] }, { mime: 'image/jpeg', qualities: [0.92, 0.84, 0.74] }]
      : [{ mime: 'image/jpeg', qualities: [0.86, 0.76, 0.64] }, { mime: 'image/webp', qualities: [0.82, 0.72, 0.6] }]);

  let best = null;
  for (const dim of uniqueDims) {
    const scale = Math.min(1, dim / Math.max(srcW, srcH, 1));
    const outW = Math.max(1, Math.round(srcW * scale));
    const outH = Math.max(1, Math.round(srcH * scale));
    const canvas = createTempCanvas(outW, outH);
    if (!canvas) break;
    try {
      const ctx = canvas.getContext('2d');
      if (!ctx) break;
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';
      if (!hasAlpha) {
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, outW, outH);
      } else {
        ctx.clearRect(0, 0, outW, outH);
      }
      ctx.drawImage(source, 0, 0, outW, outH);
      for (const fmt of formats) {
        for (const q of fmt.qualities) {
          const dataUrl = q === undefined ? canvas.toDataURL(fmt.mime) : canvas.toDataURL(fmt.mime, q);
          const emittedMimeMatch = /^data:(image\/[a-z0-9.+-]+);base64,/i.exec(dataUrl);
          const emittedMime = emittedMimeMatch ? emittedMimeMatch[1].toLowerCase() : '';
          if (!emittedMime || (hasAlpha && emittedMime === 'image/jpeg')) continue;
          const bytes = measureUtf8Bytes(dataUrl);
          const cand = { dataUrl, mimeType: emittedMime, width: outW, height: outH, dataUrlBytes: bytes };
          if (!best || cand.dataUrlBytes < best.dataUrlBytes) best = cand;
          if (cand.dataUrlBytes <= maxDataUrlBytes) return cand;
        }
      }
    } finally {
      disposeTempCanvas(canvas);
    }
  }
  return best;
}

async function decodeBlobToSource(blob) {
  if (typeof createImageBitmap === 'function') {
    const bmp = await createImageBitmap(blob);
    return {
      source: bmp,
      width: bmp.width,
      height: bmp.height,
      dispose: () => { try { bmp.close(); } catch (_) {} },
    };
  }
  if (typeof Image !== 'undefined' && typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function') {
    const objUrl = URL.createObjectURL(blob);
    try {
      const img = await new Promise((resolve, reject) => {
        const el = new Image();
        el.onload = () => resolve(el);
        el.onerror = () => reject(Object.assign(new Error('Không thể giải mã tệp hình ảnh.'), { code: 'E_INVALID_IMAGE' }));
        el.src = objUrl;
      });
      return {
        source: img,
        width: img.naturalWidth || img.width,
        height: img.naturalHeight || img.height,
        dispose: () => { try { URL.revokeObjectURL(objUrl); } catch (_) {} },
      };
    } catch (err) {
      try { URL.revokeObjectURL(objUrl); } catch (_) {}
      throw err;
    }
  }
  throw Object.assign(new Error('Môi trường hiện tại không hỗ trợ giải mã hình ảnh.'), { code: 'E_UNSUPPORTED' });
}

function finalizeNormalizedVisual(source, srcW, srcH, {
  name, role, sourceTag, canHaveAlpha, maxDim, maxDataUrlBytes, extraMeta, existingId = null,
}) {
  const normalizedRole = normalizeAttachmentRole(role);
  const visual = extractLocalVisualMetadata(sampleSourcePixels(source, srcW, srcH), srcW, srcH);
  const hasAlpha = canHaveAlpha && (visual.hasAlpha || detectSourceTransparency(source, srcW, srcH));
  const encoded = encodeCanvasAdaptive(source, srcW, srcH, { role: normalizedRole, hasAlpha, maxDim, maxDataUrlBytes });
  if (!encoded) throw Object.assign(new Error('Không thể chuẩn hóa ảnh đầu vào.'), { code: 'E_INVALID_IMAGE' });
  const wireCheck = validateImageDataUrl(encoded.dataUrl, { requireSignature: true });
  if (!wireCheck.ok) throw Object.assign(new Error(wireCheck.message), { code: wireCheck.code });
  return {
    id: existingId || `img_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
    name: sanitizeUntrustedLabel(name || `image.${encoded.mimeType.split('/')[1] || 'png'}`, 64),
    type: encoded.mimeType,
    size: wireCheck.byteLength,
    dataUrlBytes: encoded.dataUrlBytes,
    dataUrl: encoded.dataUrl,
    role: normalizedRole,
    source: sanitizeUntrustedLabel(sourceTag, 24),
    width: encoded.width,
    height: encoded.height,
    origWidth: srcW,
    origHeight: srcH,
    aspectRatio: visual.aspectRatio,
    orientation: visual.orientation,
    hasAlpha,
    avgLuminance: visual.avgLuminance,
    palette: visual.palette,
    ...(extraMeta && typeof extraMeta === 'object' ? extraMeta : {}),
  };
}

export async function normalizeImageFile(file, {
  role = 'reference', source = 'upload', maxDim = 1280, maxDataUrlBytes = 420_000, extraMeta = null, existingId = null,
} = {}) {
  if (!file || typeof file.arrayBuffer !== 'function') throw Object.assign(new Error('Tệp hình ảnh không hợp lệ.'), { code: 'E_INVALID_IMAGE' });
  const declaredMime = String(file.type || '').trim().toLowerCase();
  if (declaredMime && !ALLOWED_INPUT_FILE_MIMES.has(declaredMime)) {
    throw Object.assign(new Error(`Định dạng "${declaredMime}" không được hỗ trợ (chỉ chấp nhận PNG, JPEG, WebP, GIF).`), { code: 'E_INVALID_IMAGE_URL' });
  }
  const rawBytes = new Uint8Array(await file.arrayBuffer());
  const detectedMime = detectImageSignature(rawBytes);
  if (!detectedMime) throw Object.assign(new Error('Nội dung tệp không khớp chữ ký ảnh PNG, JPEG, WebP hoặc GIF hợp lệ.'), { code: 'E_INVALID_IMAGE_SIGNATURE' });
  const normalizedDeclared = declaredMime === 'image/jpg' ? 'image/jpeg' : declaredMime;
  if (normalizedDeclared && normalizedDeclared !== detectedMime) {
    throw Object.assign(new Error(`MIME khai báo (${normalizedDeclared}) không khớp chữ ký nhị phân thực tế (${detectedMime}).`), { code: 'E_INVALID_IMAGE_SIGNATURE' });
  }
  const decoded = await decodeBlobToSource(new Blob([rawBytes], { type: detectedMime }));
  try {
    if (!decoded.width || !decoded.height) throw Object.assign(new Error('Kích thước hình ảnh không hợp lệ.'), { code: 'E_INVALID_IMAGE' });
    return finalizeNormalizedVisual(decoded.source, decoded.width, decoded.height, {
      name: file.name, role, sourceTag: source, canHaveAlpha: detectedMime !== 'image/jpeg', maxDim, maxDataUrlBytes, extraMeta, existingId,
    });
  } finally {
    decoded.dispose();
  }
}

export function normalizeVisualElement(element, {
  name = 'viewport.jpg', role = 'viewport', source = 'viewport', maxDim = 1280, maxDataUrlBytes = 420_000, extraMeta = null, existingId = null,
} = {}) {
  const srcW = Number(element?.naturalWidth || element?.width || 0);
  const srcH = Number(element?.naturalHeight || element?.height || 0);
  if (!element || srcW < 1 || srcH < 1) throw Object.assign(new Error('Nguồn hình ảnh không khả dụng hoặc rỗng.'), { code: 'E_INVALID_IMAGE' });
  return finalizeNormalizedVisual(element, srcW, srcH, {
    name, role, sourceTag: source, canHaveAlpha: role !== 'viewport', maxDim, maxDataUrlBytes, extraMeta, existingId,
  });
}

function isLineArtRole(role) {
  return role.startsWith('blueprint_') || role === 'sketch';
}

/**
 * Race-safe, order-preserving attachment intake controller.
 * - Reserves slots in insertion order; decodes file batches sequentially to cap peak decoded bitmap RAM.
 * - Retains an ephemeral draft-only sourceFile per slot so switching role to blueprint/sketch re-encodes
 *   cleanly with crisp line-art settings, and releases all references immediately on remove/clear/submit.
 */
export function createMultimodalIntakeController({
  maxAttachments = MAX_USER_ATTACHMENTS_PER_TURN,
  targetBytes = TARGET_TURN_IMAGES_BYTES,
  normalizeFn = normalizeImageFile,
  onChange = null,
  onRoleError = null,
} = {}) {
  let slots = []; // { token, status: 'pending'|'ready', item, sourceFile, sourceOpts }

  const readyItems = () => slots.filter((s) => s.status === 'ready' && s.item).map((s) => s.item);
  const totalBytes = () => readyItems().reduce((sum, item) => sum + (item.dataUrlBytes || measureUtf8Bytes(item.dataUrl)), 0);
  const pendingCount = () => slots.filter((s) => s.status === 'pending' || s.conversion).length;
  const notify = () => onChange?.({
    items: readyItems(),
    pendingCount: pendingCount(),
    totalBytes: totalBytes(),
  });

  async function runSlotTask(slot, taskFn) {
    try {
      const remainingSlots = Math.max(1, maxAttachments - slots.length + 1);
      const remainingBytes = Math.max(140_000, Math.floor((targetBytes - totalBytes()) / remainingSlots));
      const rawOut = await taskFn({ maxDataUrlBytes: Math.min(480_000, remainingBytes) });
      const item = (rawOut && typeof rawOut === 'object' && 'ok' in rawOut) ? (rawOut.ok ? rawOut.item : null) : rawOut;
      const idx = slots.indexOf(slot);
      if (idx < 0) return { ok: false, cancelled: true, code: 'E_CANCELLED' };
      if (!item) {
        slots.splice(idx, 1);
        notify();
        return { ok: false, code: rawOut?.code || 'E_INVALID_IMAGE', message: rawOut?.message || 'Không thể nạp hình ảnh.' };
      }
      const projected = totalBytes() + (item.dataUrlBytes || measureUtf8Bytes(item.dataUrl));
      if (projected > targetBytes) {
        slots.splice(idx, 1);
        notify();
        return {
          ok: false,
          code: 'E_IMAGE_TOO_LARGE',
          message: `Tổng dung lượng ảnh vượt ngân sách mục tiêu (${Math.round(targetBytes / 1024)} KiB). Hãy giảm số lượng hoặc dùng ảnh nhẹ hơn.`,
        };
      }
      slot.status = 'ready';
      slot.item = item;
      notify();
      return { ok: true, item };
    } catch (err) {
      const idx = slots.indexOf(slot);
      if (idx >= 0) slots.splice(idx, 1);
      notify();
      return { ok: false, code: err?.code || 'E_INVALID_IMAGE', message: err?.message || 'Không thể nạp hình ảnh.' };
    }
  }

  async function convertRole(slot, conversion) {
    const current = () => slots.includes(slot) && slot.conversion === conversion;
    const bytes = (item) => item.dataUrlBytes || measureUtf8Bytes(item.dataUrl);
    const otherBytes = () => totalBytes() - bytes(slot.item);
    let error = null;
    try {
      const out = await normalizeFn(slot.sourceFile, {
        ...slot.sourceOpts, role: slot.item.role, existingId: slot.item.id,
        maxDataUrlBytes: Math.min(480_000, Math.max(140_000, targetBytes - otherBytes())),
      });
      if (!current()) return;
      const item = out && 'ok' in out ? (out.ok ? out.item : null) : out;
      if (!item) throw new Error('Invalid conversion');
      if (otherBytes() + bytes(item) > targetBytes) {
        throw Object.assign(new Error('Image budget exceeded'), { code: 'E_IMAGE_TOO_LARGE' });
      }
      slot.item = { ...item, role: slot.item.role };
    } catch (err) {
      if (!current()) return;
      slot.item = conversion.original;
      error = { code: err?.code || 'E_INVALID_IMAGE', message: 'Không thể chuyển đổi ảnh. Đã giữ lại vai trò và ảnh ban đầu.' };
    }
    slot.conversion = null;
    notify();
    if (error) onRoleError?.(error);
  }

  const ctrl = {
    getItems() { return readyItems(); },
    getPendingCount: pendingCount,
    clear() {
      for (const s of slots) s.sourceFile = null;
      slots = [];
      notify();
    },
    setItems(list = []) {
      for (const s of slots) s.sourceFile = null;
      slots = (Array.isArray(list) ? list : []).slice(0, maxAttachments).map((item, idx) => ({
        token: `preset_${Date.now()}_${idx}`,
        status: 'ready',
        item,
        sourceFile: null,
        sourceOpts: null,
      }));
      notify();
    },
    remove(id) {
      const prevLen = slots.length;
      slots = slots.filter((s) => {
        const match = s.item?.id === id || s.token === id;
        if (match) s.sourceFile = null;
        return !match;
      });
      if (slots.length !== prevLen) notify();
      return slots.length !== prevLen;
    },
    setRole(id, nextRole) {
      const slot = slots.find((s) => s.item?.id === id);
      if (!slot || !slot.item) return false;
      const role = normalizeAttachmentRole(nextRole);
      const original = slot.conversion?.original || slot.item;
      const needsConversion = slot.sourceFile && isLineArtRole(normalizeAttachmentRole(original.role)) !== isLineArtRole(role);
      // Keep the preview visible. Same-family edits share a decode, reverting cancels its ownership.
      slot.item = { ...original, role };
      if (!needsConversion) slot.conversion = null;
      if (needsConversion && !slot.conversion) {
        slot.conversion = { original };
        void convertRole(slot, slot.conversion);
      }
      notify();
      return true;
    },
    async enqueue(taskFn, { sourceFile = null, sourceOpts = null } = {}) {
      if (slots.length >= maxAttachments) {
        return { ok: false, code: 'E_TOO_MANY_IMAGES', message: `Tối đa ${maxAttachments} ảnh đính kèm mỗi lượt.` };
      }
      const slot = {
        token: `slot_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        status: 'pending',
        item: null,
        sourceFile,
        sourceOpts,
      };
      slots.push(slot);
      notify();
      return runSlotTask(slot, taskFn);
    },
    async enqueueFiles(files, options = {}) {
      const list = Array.from(files || []).filter(Boolean);
      const added = [];
      const errors = [];
      // Reserve slots upfront in exact insertion order, then decode sequentially (1x peak bitmap RAM)
      const reserved = [];
      for (const file of list) {
        if (slots.length >= maxAttachments) {
          errors.push({ name: file.name || 'image', code: 'E_TOO_MANY_IMAGES', message: `Tối đa ${maxAttachments} ảnh đính kèm mỗi lượt.` });
          continue;
        }
        const slot = {
          token: `slot_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
          status: 'pending',
          item: null,
          sourceFile: file,
          sourceOpts: options,
        };
        slots.push(slot);
        reserved.push({ file, slot });
      }
      if (reserved.length > 0) notify();
      for (const { file, slot } of reserved) {
        if (slots.indexOf(slot) < 0) continue;
        const r = await runSlotTask(slot, (budget) => normalizeFn(file, { ...options, ...budget }));
        if (r?.ok && r.item) added.push(r.item);
        else if (!r?.cancelled) {
          errors.push({ name: file.name || 'image', code: r?.code || 'E_INVALID_IMAGE', message: r?.message || 'Không thể nạp hình ảnh.' });
        }
      }
      return { added, errors };
    },
  };
  return ctrl;
}

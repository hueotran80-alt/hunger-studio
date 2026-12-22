/**
 * Track 4.9B Pure Vector Annotation Engine & Raster Compositor.
 * Zero DOM overlay coupling — directly unit-testable in Node & Browser.
 * Stores normalized [0..1] vector annotations so previews and flattened outputs match 1:1
 * across any aspect ratio, viewport resize, letterbox, or devicePixelRatio.
 */
import { sanitizeUntrustedLabel } from './ai-image-policy.js';
import { normalizeVisualElement } from './multimodal-intake.js';

export const ANNOTATION_TOOLS = Object.freeze(['arrow', 'ellipse', 'rect', 'pen', 'callout']);
export const ANNOTATION_COLORS = Object.freeze(['#ef4444', '#f59e0b', '#22c55e', '#38bdf8']);
export const ANNOTATION_WIDTHS = Object.freeze({ thin: 0.004, medium: 0.007, thick: 0.011 });
export const MAX_ANNOTATIONS = 32;
export const MAX_PEN_POINTS = 512;
export const MAX_CALLOUT_LABEL_LEN = 40;

const clamp01 = (v) => {
  const n = Number(v);
  if (!Number.isFinite(n)) return 0;
  return n < 0 ? 0 : (n > 1 ? 1 : Math.round(n * 10000) / 10000);
};

function sanitizeOptionalCalloutLabel(raw) {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) return '';
  const cleaned = sanitizeUntrustedLabel(trimmed, MAX_CALLOUT_LABEL_LEN);
  return cleaned === 'unnamed' ? '' : cleaned;
}

export function normalizeAnnotationItem(raw, fallbackNumber = 1) {
  if (!raw || typeof raw !== 'object') return null;
  const tool = ANNOTATION_TOOLS.includes(raw.tool) ? raw.tool : 'arrow';
  const color = ANNOTATION_COLORS.includes(raw.color) ? raw.color : ANNOTATION_COLORS[0];
  const widthKey = raw.widthKey in ANNOTATION_WIDTHS ? raw.widthKey : 'medium';

  if (tool === 'pen') {
    const rawPts = Array.isArray(raw.points) ? raw.points : [];
    const stride = rawPts.length > MAX_PEN_POINTS ? Math.ceil(rawPts.length / MAX_PEN_POINTS) : 1;
    const points = [];
    for (let i = 0; i < rawPts.length && points.length < MAX_PEN_POINTS; i += stride) {
      const p = rawPts[i];
      if (!p || typeof p !== 'object') continue;
      points.push({ x: clamp01(p.x), y: clamp01(p.y) });
    }
    if (points.length < 2) return null;
    return { tool, color, widthKey, points };
  }

  if (tool === 'callout') {
    const num = Number.isInteger(raw.number) && raw.number >= 1 && raw.number <= 99
      ? raw.number
      : Math.max(1, Math.min(99, Math.round(Number(fallbackNumber) || 1)));
    return {
      tool,
      color,
      widthKey,
      x: clamp01(raw.x),
      y: clamp01(raw.y),
      number: num,
      label: sanitizeOptionalCalloutLabel(raw.label),
    };
  }

  const x1 = clamp01(raw.x1);
  const y1 = clamp01(raw.y1);
  const x2 = clamp01(raw.x2);
  const y2 = clamp01(raw.y2);
  if (Math.hypot(x2 - x1, y2 - y1) < 0.003) return null;
  return { tool, color, widthKey, x1, y1, x2, y2 };
}

export function createAnnotationHistory(initial = []) {
  const seed = [];
  if (Array.isArray(initial)) {
    let calloutSeq = 1;
    for (const item of initial) {
      if (seed.length >= MAX_ANNOTATIONS) break;
      const norm = normalizeAnnotationItem(item, calloutSeq);
      if (!norm) continue;
      if (norm.tool === 'callout') calloutSeq = Math.max(calloutSeq, norm.number) + 1;
      seed.push(norm);
    }
  }
  const undoStack = Array.from({ length: seed.length + 1 }, (_, n) => seed.slice(0, n));
  let redoStack = [];

  const current = () => undoStack[undoStack.length - 1];
  const cloneList = (list) => list.map((a) => (a.points ? { ...a, points: a.points.map((p) => ({ ...p })) } : { ...a }));

  return {
    getAnnotations() { return cloneList(current()); },
    getCount() { return current().length; },
    canUndo() { return undoStack.length > 1; },
    canRedo() { return redoStack.length > 0; },
    nextCalloutNumber() {
      let maxNum = 0;
      for (const a of current()) {
        if (a.tool === 'callout' && a.number > maxNum) maxNum = a.number;
      }
      return maxNum + 1;
    },
    push(raw) {
      const cur = current();
      if (cur.length >= MAX_ANNOTATIONS) return { ok: false, code: 'E_LIMIT', message: `Tối đa ${MAX_ANNOTATIONS} chú thích mỗi ảnh.` };
      const norm = normalizeAnnotationItem(raw, this.nextCalloutNumber());
      if (!norm) return { ok: false, code: 'E_EMPTY' };
      undoStack.push([...cur, norm]);
      redoStack = [];
      return { ok: true, item: norm, count: cur.length + 1 };
    },
    undo() {
      if (undoStack.length <= 1) return false;
      redoStack.push(undoStack.pop());
      return true;
    },
    redo() {
      if (redoStack.length === 0) return false;
      undoStack.push(redoStack.pop());
      return true;
    },
    clear() {
      if (current().length === 0) return false;
      undoStack.push([]);
      redoStack = [];
      return true;
    },
  };
}

export function summarizeAnnotations(annotations = []) {
  if (!Array.isArray(annotations) || annotations.length === 0) return null;
  const tools = [];
  const labels = [];
  for (const a of annotations) {
    if (!a || typeof a !== 'object') continue;
    if (a.tool && !tools.includes(a.tool)) tools.push(a.tool);
    if (a.tool === 'callout') {
      const cleanLabel = sanitizeOptionalCalloutLabel(a.label);
      labels.push(cleanLabel ? `#${a.number}:${cleanLabel}` : `#${a.number}`);
    }
  }
  return {
    count: Math.min(MAX_ANNOTATIONS, annotations.length),
    tools,
    labels: labels.slice(0, 6),
  };
}

/**
 * Computes exact aspect-preserving contained rectangle inside a canvas container (letterbox-safe).
 */
export function computeContainedImageRect(containerW, containerH, imgW, imgH) {
  const cw = Math.max(1, Number(containerW) || 1);
  const ch = Math.max(1, Number(containerH) || 1);
  const iw = Math.max(1, Number(imgW) || 1);
  const ih = Math.max(1, Number(imgH) || 1);
  const scale = Math.min(cw / iw, ch / ih);
  const width = iw * scale;
  const height = ih * scale;
  return {
    x: (cw - width) / 2,
    y: (ch - height) / 2,
    width,
    height,
    scale,
  };
}

/**
 * Converts client/viewport pointer coordinates into exact [0..1] normalized image coordinates.
 */
export function clientPointToNormalized(clientX, clientY, canvasRect, imgRect) {
  const localX = clientX - (canvasRect?.left || 0);
  const localY = clientY - (canvasRect?.top || 0);
  const nx = (localX - imgRect.x) / Math.max(1, imgRect.width);
  const ny = (localY - imgRect.y) / Math.max(1, imgRect.height);
  return { x: clamp01(nx), y: clamp01(ny) };
}

function drawDualStroke(ctx, drawPathFn, color, lineWidth) {
  ctx.save();
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  // High-contrast dark outer halo so strokes stay legible on both dark viewports and bright blueprints
  ctx.strokeStyle = 'rgba(12, 15, 20, 0.85)';
  ctx.lineWidth = lineWidth + Math.max(2, lineWidth * 0.55);
  ctx.beginPath();
  drawPathFn();
  ctx.stroke();

  ctx.strokeStyle = color;
  ctx.lineWidth = lineWidth;
  ctx.beginPath();
  drawPathFn();
  ctx.stroke();
  ctx.restore();
}

export function renderAnnotationsToContext(ctx, width, height, annotations = [], { offsetX = 0, offsetY = 0 } = {}) {
  if (!ctx || !Array.isArray(annotations) || annotations.length === 0) return;
  const minDim = Math.max(1, Math.min(width, height));
  const px = (nx) => offsetX + nx * width;
  const py = (ny) => offsetY + ny * height;

  for (const a of annotations) {
    if (!a || typeof a !== 'object') continue;
    const lw = Math.max(2, Math.round(minDim * (ANNOTATION_WIDTHS[a.widthKey] || ANNOTATION_WIDTHS.medium)));
    const color = a.color || ANNOTATION_COLORS[0];

    if (a.tool === 'arrow') {
      const x1 = px(a.x1), y1 = py(a.y1), x2 = px(a.x2), y2 = py(a.y2);
      const angle = Math.atan2(y2 - y1, x2 - x1);
      const headLen = Math.max(12, lw * 3.8);
      const wing = Math.PI / 6.5;
      drawDualStroke(ctx, () => {
        ctx.moveTo(x1, y1);
        ctx.lineTo(x2, y2);
        ctx.moveTo(x2 - headLen * Math.cos(angle - wing), y2 - headLen * Math.sin(angle - wing));
        ctx.lineTo(x2, y2);
        ctx.lineTo(x2 - headLen * Math.cos(angle + wing), y2 - headLen * Math.sin(angle + wing));
      }, color, lw);
    } else if (a.tool === 'ellipse') {
      const cx = px((a.x1 + a.x2) / 2);
      const cy = py((a.y1 + a.y2) / 2);
      const rx = Math.max(2, Math.abs(px(a.x2) - px(a.x1)) / 2);
      const ry = Math.max(2, Math.abs(py(a.y2) - py(a.y1)) / 2);
      drawDualStroke(ctx, () => { ctx.ellipse(cx, cy, rx, ry, 0, 0, Math.PI * 2); }, color, lw);
    } else if (a.tool === 'rect') {
      const rx = Math.min(px(a.x1), px(a.x2));
      const ry = Math.min(py(a.y1), py(a.y2));
      const rw = Math.max(2, Math.abs(px(a.x2) - px(a.x1)));
      const rh = Math.max(2, Math.abs(py(a.y2) - py(a.y1)));
      drawDualStroke(ctx, () => { ctx.rect(rx, ry, rw, rh); }, color, lw);
    } else if (a.tool === 'pen' && Array.isArray(a.points) && a.points.length >= 2) {
      drawDualStroke(ctx, () => {
        ctx.moveTo(px(a.points[0].x), py(a.points[0].y));
        for (let i = 1; i < a.points.length; i += 1) ctx.lineTo(px(a.points[i].x), py(a.points[i].y));
      }, color, lw);
    } else if (a.tool === 'callout') {
      const r = Math.max(12, Math.round(minDim * 0.028));
      const pad = r + 4;
      const cx = Math.max(offsetX + pad, Math.min(offsetX + width - pad, px(a.x)));
      const cy = Math.max(offsetY + pad, Math.min(offsetY + height - pad, py(a.y)));
      ctx.save();
      ctx.beginPath();
      ctx.arc(cx, cy, r + 2, 0, Math.PI * 2);
      ctx.fillStyle = 'rgba(12, 15, 20, 0.9)';
      ctx.fill();
      ctx.beginPath();
      ctx.arc(cx, cy, r, 0, Math.PI * 2);
      ctx.fillStyle = color;
      ctx.fill();
      ctx.fillStyle = '#0b0e12';
      ctx.font = `700 ${Math.max(11, Math.round(r * 1.15))}px system-ui, -apple-system, sans-serif`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(String(a.number || 1), cx, cy + 0.5);

      const labelText = sanitizeOptionalCalloutLabel(a.label);
      if (labelText) {
        const fontSize = Math.max(12, Math.round(minDim * 0.025));
        ctx.font = `600 ${fontSize}px system-ui, -apple-system, sans-serif`;
        const textW = typeof ctx.measureText === 'function' ? ctx.measureText(labelText).width : labelText.length * fontSize * 0.6;
        const boxW = Math.min(width - 12, Math.ceil(textW + 14));
        const boxH = Math.ceil(fontSize + 10);
        // Place pill to the right of pin unless it would clip the right edge, then flip left; clamp inside bounds
        let bx = cx + r + 6;
        if (bx + boxW > offsetX + width - 4) bx = cx - r - 6 - boxW;
        bx = Math.max(offsetX + 4, Math.min(offsetX + width - boxW - 4, bx));
        const by = Math.max(offsetY + 4, Math.min(offsetY + height - boxH - 4, cy - boxH / 2));
        ctx.fillStyle = 'rgba(15, 19, 25, 0.92)';
        ctx.strokeStyle = color;
        ctx.lineWidth = Math.max(1.5, lw * 0.55);
        ctx.beginPath();
        ctx.rect(bx, by, boxW, boxH);
        ctx.fill();
        ctx.stroke();
        ctx.fillStyle = '#f8fafc';
        ctx.textAlign = 'left';
        ctx.textBaseline = 'middle';
        ctx.fillText(labelText, bx + 7, by + boxH / 2 + 0.5, boxW - 14);
      }
      ctx.restore();
    }
  }
}

function disposeTempCanvas(canvas) {
  if (!canvas) return;
  try { canvas.width = 0; canvas.height = 0; } catch (_) {}
}

/**
 * Composites vector annotations onto a clean source image element/canvas without distortion
 * and normalizes through Track 4.9A's pipeline (preserving alpha, role line-art quality, and byte budget).
 */
export function composeAnnotatedImage(sourceEl, annotations = [], {
  name = 'annotated.png',
  role = 'reference',
  source = 'annotated',
  maxDim = 1280,
  maxDataUrlBytes = 420_000,
  extraMeta = null,
  existingId = null,
} = {}) {
  const srcW = Number(sourceEl?.naturalWidth || sourceEl?.width || 0);
  const srcH = Number(sourceEl?.naturalHeight || sourceEl?.height || 0);
  if (!sourceEl || srcW < 1 || srcH < 1) {
    throw Object.assign(new Error('Không thể ghép chú thích vì ảnh nguồn không hợp lệ.'), { code: 'E_INVALID_IMAGE' });
  }
  if (typeof document === 'undefined') {
    throw Object.assign(new Error('Môi trường hiện tại không hỗ trợ canvas ghép chú thích.'), { code: 'E_UNSUPPORTED' });
  }
  const scale = Math.min(1, maxDim / Math.max(srcW, srcH, 1));
  const outW = Math.max(1, Math.round(srcW * scale));
  const outH = Math.max(1, Math.round(srcH * scale));
  const canvas = document.createElement('canvas');
  canvas.width = outW;
  canvas.height = outH;
  try {
    const ctx = canvas.getContext('2d');
    if (!ctx) throw Object.assign(new Error('Không thể khởi tạo 2D context.'), { code: 'E_UNSUPPORTED' });
    ctx.clearRect(0, 0, outW, outH);
    ctx.drawImage(sourceEl, 0, 0, outW, outH);
    renderAnnotationsToContext(ctx, outW, outH, annotations);
    const summary = summarizeAnnotations(annotations);
    return normalizeVisualElement(canvas, {
      name,
      role,
      source,
      maxDim: Math.max(outW, outH),
      maxDataUrlBytes,
      existingId,
      extraMeta: {
        ...(extraMeta && typeof extraMeta === 'object' ? extraMeta : {}),
        ...(summary ? { annotationSummary: summary } : {}),
      },
    });
  } finally {
    disposeTempCanvas(canvas);
  }
}

export async function decodeDataUrlToImage(dataUrl) {
  if (typeof Image === 'undefined') {
    throw Object.assign(new Error('Trình duyệt không hỗ trợ Image decoder.'), { code: 'E_UNSUPPORTED' });
  }
  const img = new Image();
  img.decoding = 'async';
  img.src = dataUrl;
  if (typeof img.decode === 'function') {
    await img.decode();
  } else {
    await new Promise((resolve, reject) => {
      img.onload = resolve;
      img.onerror = () => reject(Object.assign(new Error('Không thể giải mã ảnh gốc.'), { code: 'E_INVALID_IMAGE' }));
    });
  }
  if (!(img.naturalWidth > 0 && img.naturalHeight > 0)) {
    throw Object.assign(new Error('Kích thước ảnh giải mã không hợp lệ.'), { code: 'E_INVALID_IMAGE' });
  }
  return img;
}

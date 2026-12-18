/**
 * @file silhouette-diff.js
 * @description Pure 2D RGBA foreground mask extraction & silhouette IoU diff metrics.
 * Zero DOM dependencies, zero js/agent/ imports.
 */

/**
 * Extract a binary foreground mask from an RGBA pixel buffer.
 * Uses alpha channel when image has transparency; otherwise detects corner background color.
 */
export function extractForegroundMask(rgba, width, height, bgThreshold = 26) {
  const n = width * height;
  const mask = new Uint8Array(n);
  if (!rgba || rgba.length < n * 4) return { mask, bbox: null, area: 0 };

  let minAlpha = 255;
  const sampleStep = Math.max(1, Math.floor(n / 1024));
  for (let i = 0; i < n; i += sampleStep) {
    const a = rgba[i * 4 + 3];
    if (a < minAlpha) minAlpha = a;
  }

  const useAlpha = minAlpha < 240;
  let bgR = 0, bgG = 0, bgB = 0;
  if (!useAlpha) {
    const corners = [
      0,
      Math.max(0, width - 1) * 4,
      Math.max(0, height - 1) * width * 4,
      (Math.max(0, height - 1) * width + Math.max(0, width - 1)) * 4
    ];
    for (const cIdx of corners) {
      bgR += rgba[cIdx];
      bgG += rgba[cIdx + 1];
      bgB += rgba[cIdx + 2];
    }
    bgR *= 0.25;
    bgG *= 0.25;
    bgB *= 0.25;
  }

  const threshSq = bgThreshold * bgThreshold;
  let minX = width, minY = height, maxX = -1, maxY = -1;
  let area = 0;

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const p = y * width + x;
      const off = p * 4;
      let fg = false;
      if (useAlpha) {
        fg = rgba[off + 3] > 20;
      } else {
        const dr = rgba[off] - bgR;
        const dg = rgba[off + 1] - bgG;
        const db = rgba[off + 2] - bgB;
        fg = (dr * dr + dg * dg + db * db) > threshSq;
      }
      if (fg) {
        mask[p] = 1;
        area++;
        if (x < minX) minX = x;
        if (y < minY) minY = y;
        if (x > maxX) maxX = x;
        if (y > maxY) maxY = y;
      }
    }
  }

  const bbox = area > 0 ? { minX, minY, maxX, maxY, w: maxX - minX + 1, h: maxY - minY + 1 } : null;
  return { mask, bbox, area };
}

export function normalizeMaskToCanvas(mask, srcW, srcH, bbox, dstW, dstH, marginFrac = 0.08) {
  const out = new Uint8Array(dstW * dstH);
  if (!bbox || bbox.w <= 0 || bbox.h <= 0) return out;

  const usableW = dstW * (1 - 2 * marginFrac);
  const usableH = dstH * (1 - 2 * marginFrac);
  const scale = Math.min(usableW / bbox.w, usableH / bbox.h);
  const drawnW = bbox.w * scale;
  const drawnH = bbox.h * scale;
  const offX = (dstW - drawnW) * 0.5;
  const offY = (dstH - drawnH) * 0.5;

  for (let y = 0; y < dstH; y++) {
    const sy = Math.floor((y - offY) / scale + bbox.minY);
    if (sy < bbox.minY || sy > bbox.maxY || sy < 0 || sy >= srcH) continue;
    for (let x = 0; x < dstW; x++) {
      const sx = Math.floor((x - offX) / scale + bbox.minX);
      if (sx < bbox.minX || sx > bbox.maxX || sx < 0 || sx >= srcW) continue;
      if (mask[sy * srcW + sx]) {
        out[y * dstW + x] = 1;
      }
    }
  }
  return out;
}

/**
 * Compute normalized bounding-aligned Silhouette IoU, missing/excess fractions,
 * quadrant error breakdown, and a color-coded RGBA diff image.
 * Color legend: Green = match, Red = missing volume in 3D, Blue = excess volume in 3D.
 */
export function computeSilhouetteDiffMetrics(refRgba, renderRgba, width, height, options = {}) {
  const w = Math.max(1, Math.round(Number(width)));
  const h = Math.max(1, Math.round(Number(height)));
  const refW = Math.max(1, Math.round(Number(options.refWidth ?? w)));
  const refH = Math.max(1, Math.round(Number(options.refHeight ?? h)));
  const bgThreshold = Number.isFinite(Number(options.bgThreshold)) ? Number(options.bgThreshold) : 26;

  const refEx = extractForegroundMask(refRgba, refW, refH, bgThreshold);
  const renEx = extractForegroundMask(renderRgba, w, h, bgThreshold);

  const normRef = normalizeMaskToCanvas(refEx.mask, refW, refH, refEx.bbox, w, h);
  const normRen = normalizeMaskToCanvas(renEx.mask, w, h, renEx.bbox, w, h);

  const diffRgba = new Uint8ClampedArray(w * h * 4);
  let intersection = 0;
  let union = 0;
  let refArea = 0;
  let renArea = 0;

  const halfW = w >> 1;
  const halfH = h >> 1;
  const qStats = {
    topLeft: { ref: 0, missing: 0, excess: 0, union: 0 },
    topRight: { ref: 0, missing: 0, excess: 0, union: 0 },
    bottomLeft: { ref: 0, missing: 0, excess: 0, union: 0 },
    bottomRight: { ref: 0, missing: 0, excess: 0, union: 0 }
  };

  for (let y = 0; y < h; y++) {
    const isTop = y < halfH;
    for (let x = 0; x < w; x++) {
      const p = y * w + x;
      const r = normRef[p];
      const g = normRen[p];
      const off = p * 4;
      const qKey = isTop ? (x < halfW ? 'topLeft' : 'topRight') : (x < halfW ? 'bottomLeft' : 'bottomRight');
      const q = qStats[qKey];

      if (r && g) {
        intersection++;
        union++;
        refArea++;
        renArea++;
        q.ref++;
        q.union++;
        // Match -> Emerald green
        diffRgba[off] = 54; diffRgba[off + 1] = 212; diffRgba[off + 2] = 122; diffRgba[off + 3] = 255;
      } else if (r && !g) {
        union++;
        refArea++;
        q.ref++;
        q.union++;
        q.missing++;
        // Missing in 3D -> Bright red
        diffRgba[off] = 239; diffRgba[off + 1] = 71; diffRgba[off + 2] = 86; diffRgba[off + 3] = 255;
      } else if (!r && g) {
        union++;
        renArea++;
        q.union++;
        q.excess++;
        // Excess in 3D -> Electric blue
        diffRgba[off] = 72; diffRgba[off + 1] = 148; diffRgba[off + 2] = 255; diffRgba[off + 3] = 255;
      } else {
        // Charcoal background
        diffRgba[off] = 20; diffRgba[off + 1] = 23; diffRgba[off + 2] = 30; diffRgba[off + 3] = 255;
      }
    }
  }

  const iouPct = union > 0 ? Number(((intersection * 100) / union).toFixed(1)) : 0;
  const missingPct = refArea > 0 ? Number((((refArea - intersection) * 100) / refArea).toFixed(1)) : 0;
  const excessPct = renArea > 0 ? Number((((renArea - intersection) * 100) / renArea).toFixed(1)) : 0;

  const quadrants = {};
  for (const [k, q] of Object.entries(qStats)) {
    quadrants[k] = {
      missingPct: q.ref > 0 ? Number(((q.missing * 100) / q.ref).toFixed(1)) : 0,
      excessPct: q.union > 0 ? Number(((q.excess * 100) / q.union).toFixed(1)) : 0
    };
  }

  return {
    iouPct,
    missingPct,
    excessPct,
    refArea,
    renderArea: renArea,
    quadrants,
    diffRgba
  };
}

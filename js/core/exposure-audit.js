export const DEFAULT_EXPOSURE_THRESHOLDS = Object.freeze({
  black: 0.01,
  white: 0.99,
  warnBlack: 0.03,
  warnWhite: 0.01,
  failBlack: 0.1,
  failWhite: 0.05,
  minDynamicRange: 0.12,
});

const clamp = (value, min, max, fallback) => {
  const n = Number(value);
  return Number.isFinite(n) ? Math.max(min, Math.min(max, n)) : fallback;
};

function percentileFromHistogram(histogram, ratio, target) {
  let cumulative = 0;
  for (let i = 0; i < histogram.length; i++) {
    cumulative += histogram[i];
    if (cumulative + 1e-12 >= target) return (i + 0.5) / histogram.length;
  }
  return 1;
}

export function analyzeFramePixels(rgba, width, height, options = {}) {
  const w = Math.floor(Number(width));
  const h = Math.floor(Number(height));
  if (!rgba || !Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0 || rgba.length < w * h * 4) {
    return { ok: false, error: 'E_INVALID_FRAME' };
  }
  const bins = Math.round(clamp(options.bins, 8, 64, 32));
  const stride = Math.round(clamp(options.stride, 1, 16, 1));
  const ignoreTransparent = options.ignoreTransparent !== false;
  const alphaThreshold = Math.round(clamp(options.alphaThreshold, 1, 255, 8));
  const premultiplied = Boolean(options.premultiplied);
  const thresholds = { ...DEFAULT_EXPOSURE_THRESHOLDS, ...(options.thresholds || {}) };
  const histogram = new Array(bins).fill(0);
  let count = 0;
  let skippedTransparent = 0;
  let totalVisited = 0;
  let sum = 0;
  let sumSq = 0;
  let black = 0;
  let white = 0;
  let dark = 0;
  let highlight = 0;

  for (let y = 0; y < h; y += stride) {
    for (let x = 0; x < w; x += stride) {
      totalVisited++;
      const i = (y * w + x) * 4;
      const a = rgba[i + 3];
      if (ignoreTransparent && a < alphaThreshold) {
        skippedTransparent++;
        continue;
      }
      const invScale = (premultiplied && a > 0 && a < 255) ? (1 / a) : (1 / 255);
      const r = Math.min(1, rgba[i] * invScale);
      const g = Math.min(1, rgba[i + 1] * invScale);
      const b = Math.min(1, rgba[i + 2] * invScale);
      const luma = 0.2126 * r + 0.7152 * g + 0.0722 * b;
      histogram[Math.min(bins - 1, Math.floor(luma * bins))]++;
      if (luma <= thresholds.black) black++;
      if (luma >= thresholds.white) white++;
      if (luma < 0.04) dark++;
      if (luma > 0.96) highlight++;
      sum += luma;
      sumSq += luma * luma;
      count++;
    }
  }

  const transparentRatio = totalVisited > 0 ? skippedTransparent / totalVisited : 0;
  if (count === 0) {
    return { ok: false, error: 'E_EMPTY_FRAME', skippedTransparent, transparentRatio: totalVisited > 0 ? skippedTransparent / totalVisited : 1 };
  }
  const ratios = histogram.map((v) => v / count);
  const meanLuma = sum / count;
  const variance = Math.max(0, sumSq / count - meanLuma * meanLuma);
  const p05 = percentileFromHistogram(ratios, bins, 0.05);
  const p50 = percentileFromHistogram(ratios, bins, 0.5);
  const p95 = percentileFromHistogram(ratios, bins, 0.95);
  return {
    ok: true,
    width: w,
    height: h,
    sampledPixels: count,
    skippedTransparent,
    transparentRatio,
    stride,
    meanLuma,
    stdDev: Math.sqrt(variance),
    p05,
    p50,
    p95,
    dynamicRange: p95 - p05,
    clippedBlackRatio: black / count,
    clippedWhiteRatio: white / count,
    darkDetailRatio: dark / count,
    highlightDetailRatio: highlight / count,
    histogram: ratios,
    thresholds,
  };
}

export function classifyExposure(report, options = {}) {
  if (!report?.ok) return { ok: false, status: 'invalid', warnings: [], issues: ['E_INVALID_FRAME'] };
  const t = { ...DEFAULT_EXPOSURE_THRESHOLDS, ...(options.thresholds || {}), ...(report.thresholds || {}) };
  const warnings = [];
  const issues = [];
  if (report.clippedWhiteRatio > t.failWhite || report.clippedBlackRatio > t.failBlack) {
    issues.push('E_EXPOSURE_CLIPPED');
  } else if (report.clippedWhiteRatio > t.warnWhite || report.clippedBlackRatio > t.warnBlack) {
    warnings.push('W_EXPOSURE_CLIPPING');
  }
  if (report.dynamicRange < t.minDynamicRange) warnings.push('W_LOW_DYNAMIC_RANGE');
  const status = issues.length > 0 ? 'fail' : (warnings.length > 0 ? 'warn' : 'ok');
  return { ok: status === 'ok', status, warnings, issues };
}

export function auditCanvasFrame(canvas, options = {}) {
  if (typeof document === 'undefined' || !canvas || canvas.width <= 0 || canvas.height <= 0) {
    return { ok: false, error: 'E_UNSUPPORTED' };
  }
  const width = Math.round(clamp(options.width, 64, 1024, Math.min(canvas.width, 512)));
  const height = Math.max(1, Math.round(width * canvas.height / canvas.width));
  const probe = document.createElement('canvas');
  probe.width = width;
  probe.height = height;
  const ctx = probe.getContext('2d', { willReadFrequently: true });
  if (!ctx) return { ok: false, error: 'E_UNSUPPORTED' };
  ctx.drawImage(canvas, 0, 0, width, height);
  const { data } = ctx.getImageData(0, 0, width, height);
  const report = analyzeFramePixels(data, width, height, options);
  return { ...report, assessment: classifyExposure(report, options), source: 'canvas' };
}

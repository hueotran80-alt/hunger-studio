import { VIDEO_BUDGET, normalizeVideoFormat } from '../render/video-export.js';

export const RESOLUTION_PRESETS = Object.freeze({
  '720p': { label: '1280×720 (HD 16:9)', width: 1280, height: 720 },
  '1080p': { label: '1920×1080 (Full HD 16:9)', width: 1920, height: 1080 },
  '4k': { label: '3840×2160 (4K UHD · WebGPU)', width: 3840, height: 2160 },
  'vertical-1080': { label: '1080 × 1920 (Vertical 9:16)', width: 1080, height: 1920 },
  'vertical-720': { label: '720×1280 (Vertical HD 9:16)', width: 720, height: 1280 },
  'square-1080': { label: '1080×1080 (Square 1:1)', width: 1080, height: 1080 },
  '480p': { label: '854×480 (480p Fast Draft)', width: 854, height: 480 },
  'viewport': { label: 'Match Viewport', width: 0, height: 0 },
  'custom': { label: 'Custom…', width: 0, height: 0 },
});

export const QUALITY_PRESETS = Object.freeze({
  draft: { label: 'Draft (Small File)', bitsPerPixelFactor: 0.08, minBps: 1_500_000, maxBps: 4_000_000 },
  standard: { label: 'Standard (Balanced)', bitsPerPixelFactor: 0.16, minBps: 3_500_000, maxBps: 10_000_000 },
  high: { label: 'High (Sharp Web)', bitsPerPixelFactor: 0.28, minBps: 6_000_000, maxBps: 18_000_000 },
  master: { label: 'Master (Studio)', bitsPerPixelFactor: 0.45, minBps: 12_000_000, maxBps: 30_000_000 },
});

/**
 * Computes scaled output dimensions (like Blender's Resolution % slider),
 * clamped to VIDEO_BUDGET and rounded to even dimensions for video formats.
 */
export function computeScaledResolution(baseWidth, baseHeight, scalePercent = 100, format = 'mp4', engine = 'raster') {
  const pct = Math.max(10, Math.min(100, Number(scalePercent) || 100)) / 100;
  let w = Math.max(16, Math.round((Number(baseWidth) || 1280) * pct));
  let h = Math.max(16, Math.round((Number(baseHeight) || 720) * pct));

  const maxDim = engine === 'webgpu' ? VIDEO_BUDGET.MAX_WEBGPU_DIM : VIDEO_BUDGET.MAX_DIM;
  const maxPixels = engine === 'webgpu' ? VIDEO_BUDGET.MAX_WEBGPU_PIXELS : VIDEO_BUDGET.MAX_PIXELS;

  // Clamp to MAX_DIM and MAX_PIXELS preserving aspect ratio
  if (w > maxDim || h > maxDim) {
    const s = maxDim / Math.max(w, h);
    w = Math.max(16, Math.floor(w * s));
    h = Math.max(16, Math.floor(h * s));
  }
  if (w * h > maxPixels) {
    const s = Math.sqrt(maxPixels / (w * h));
    w = Math.max(16, Math.floor(w * s));
    h = Math.max(16, Math.floor(h * s));
  }

  const fmt = normalizeVideoFormat(format);
  if (fmt !== 'png-sequence') {
    w = Math.max(16, w & ~1);
    h = Math.max(16, h & ~1);
  }
  return { width: w, height: h };
}

/**
 * Computes an appropriate bitrate (bps) for resolution, FPS, and quality preset.
 */
export function computeRecommendedBitrate(width, height, fps = 30, qualityKey = 'standard') {
  const q = QUALITY_PRESETS[qualityKey] || QUALITY_PRESETS.standard;
  const raw = Math.round(width * height * Math.max(12, fps) * q.bitsPerPixelFactor);
  return Math.max(q.minBps, Math.min(q.maxBps, raw));
}

/**
 * Scans TimelineEngine tracks, bone tracks, NLA strips, and attached AnimationClip
 * to find the actual animated frame bounds.
 */
export function detectAnimationFrameRange(timeline) {
  if (!timeline) {
    return { startFrame: 0, endFrame: 100, hasKeyframes: false };
  }
  let minF = Infinity;
  let maxF = -Infinity;

  const visitKeys = (arr) => {
    if (!Array.isArray(arr)) return;
    for (let i = 0; i < arr.length; i++) {
      const f = arr[i]?.frame;
      if (Number.isFinite(f)) {
        if (f < minF) minF = f;
        if (f > maxF) maxF = f;
      }
    }
  };

  if (timeline.tracks && typeof timeline.tracks.forEach === 'function') {
    timeline.tracks.forEach((track) => {
      if (Array.isArray(track)) visitKeys(track);
      else if (track && typeof track === 'object') {
        visitKeys(track.keyframes);
        if (track.bones && typeof track.bones.forEach === 'function') {
          track.bones.forEach((b) => {
            visitKeys(b?.rotations);
            visitKeys(b?.positions);
          });
        }
      }
    });
  }

  if (timeline.boneTracks && typeof timeline.boneTracks.forEach === 'function') {
    timeline.boneTracks.forEach((boneMap) => {
      if (boneMap && typeof boneMap.forEach === 'function') {
        boneMap.forEach((b) => {
          visitKeys(b?.rotations);
          visitKeys(b?.positions);
        });
      }
    });
  }

  if (timeline.nlaTracks && typeof timeline.nlaTracks.forEach === 'function') {
    timeline.nlaTracks.forEach((tracksArr) => {
      if (!Array.isArray(tracksArr)) return;
      for (const tr of tracksArr) {
        for (const strip of (tr?.strips || [])) {
          if (Number.isFinite(strip.startFrame)) minF = Math.min(minF, strip.startFrame);
          if (Number.isFinite(strip.endFrame)) maxF = Math.max(maxF, strip.endFrame);
        }
      }
    });
  }

  const fps = Math.max(1, Number(timeline.fps) || 30);
  const clip = timeline._attachedClip;
  if (clip && Number.isFinite(clip.duration) && clip.duration > 0) {
    const clipEnd = Math.max(1, Math.round(clip.duration * fps));
    minF = Math.min(minF, 0);
    maxF = Math.max(maxF, clipEnd);
  }

  if (Number.isFinite(minF) && Number.isFinite(maxF) && maxF >= minF) {
    return {
      startFrame: Math.max(0, Math.floor(minF)),
      endFrame: Math.max(Math.floor(minF) + 1, Math.ceil(maxF)),
      hasKeyframes: true,
    };
  }
  return {
    startFrame: Math.max(0, Math.round(timeline.startFrame || 0)),
    endFrame: Math.max(1, Math.round(timeline.endFrame || 100)),
    hasKeyframes: false,
  };
}

export function formatBytes(bytes) {
  if (!bytes || bytes < 1024) return `${bytes || 0} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function formatSeconds(sec) {
  if (!Number.isFinite(sec) || sec < 0) return '0.0s';
  if (sec < 60) return `${sec.toFixed(1)}s`;
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${m}m ${String(s).padStart(2, '0')}s`;
}

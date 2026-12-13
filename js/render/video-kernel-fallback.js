/**
 * Pure-JS fallback implementations for Video Kernel operations when WASM is unavailable.
 * Parity-matched to crates/video_kernel/src/lib.rs (IEC 61966-2-1 linear grading, box filter, 5x7 burn-in).
 * File: js/render/video-kernel-fallback.js
 */

const MID_GRAY_LIN = 0.21404114;
const SRGB_DEC = new Float32Array(256);
for (let i = 0; i < 256; i++) {
  const s = i / 255;
  SRGB_DEC[i] = s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
}

function linearToSrgbU8(l) {
  const c = l <= 0 ? 0 : (l >= 1 ? 1 : l);
  const s = c <= 0.0031308 ? c * 12.92 : 1.055 * (c ** (1 / 2.4)) - 0.055;
  return (s * 255 + 0.5) | 0;
}

export function applyColorGradeJs(rgba, width, height, exposure, contrast, saturation, vignette) {
  const exp = Math.min(8, Math.max(0, exposure));
  const con = Math.min(3, Math.max(0, contrast));
  const sat = Math.min(3, Math.max(0, saturation));
  const vig = Math.min(1, Math.max(0, vignette));
  const cx = width * 0.5;
  const cy = height * 0.5;
  const invMaxR2 = 1 / Math.max(1, cx * cx + cy * cy);
  const doCon = Math.abs(con - 1) >= 1e-4;
  const doSat = Math.abs(sat - 1) >= 1e-4;
  for (let y = 0; y < height; y++) {
    const dy2 = (y - cy) ** 2;
    const row = y * width * 4;
    for (let x = 0; x < width; x++) {
      const i = row + x * 4;
      let r = SRGB_DEC[rgba[i]] * exp;
      let g = SRGB_DEC[rgba[i + 1]] * exp;
      let b = SRGB_DEC[rgba[i + 2]] * exp;
      if (doCon) {
        r = Math.max(0, (r - MID_GRAY_LIN) * con + MID_GRAY_LIN);
        g = Math.max(0, (g - MID_GRAY_LIN) * con + MID_GRAY_LIN);
        b = Math.max(0, (b - MID_GRAY_LIN) * con + MID_GRAY_LIN);
      }
      if (doSat) {
        const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
        r = Math.max(0, lum + (r - lum) * sat);
        g = Math.max(0, lum + (g - lum) * sat);
        b = Math.max(0, lum + (b - lum) * sat);
      }
      if (vig >= 1e-4) {
        const vf = Math.max(0, Math.min(1, 1 - (((x - cx) ** 2 + dy2) * invMaxR2 * vig)));
        r *= vf; g *= vf; b *= vf;
      }
      rgba[i] = linearToSrgbU8(r);
      rgba[i + 1] = linearToSrgbU8(g);
      rgba[i + 2] = linearToSrgbU8(b);
    }
  }
}

export function downscaleRgbaBoxJs(src, sw, sh, dw, dh, dst) {
  for (let dy = 0; dy < dh; dy++) {
    const sy0 = Math.floor((dy * sh) / dh);
    const sy1 = Math.min(sh, Math.max(sy0 + 1, Math.floor(((dy + 1) * sh) / dh)));
    for (let dx = 0; dx < dw; dx++) {
      const sx0 = Math.floor((dx * sw) / dw);
      const sx1 = Math.min(sw, Math.max(sx0 + 1, Math.floor(((dx + 1) * sw) / dw)));
      let r = 0, g = 0, b = 0, a = 0, cnt = 0;
      for (let sy = sy0; sy < sy1; sy++) {
        const row = sy * sw * 4;
        for (let sx = sx0; sx < sx1; sx++) {
          const i = row + sx * 4;
          r += src[i]; g += src[i + 1]; b += src[i + 2]; a += src[i + 3]; cnt++;
        }
      }
      const di = (dy * dw + dx) * 4;
      const c = Math.max(1, cnt);
      dst[di] = (r / c) | 0; dst[di + 1] = (g / c) | 0; dst[di + 2] = (b / c) | 0; dst[di + 3] = (a / c) | 0;
    }
  }
  return dst;
}

// Compact 5-bit x 7-row patterns encoded as 7-hex strings (upper/digit/sep fallback) for JS parity.
const GLYPH_HEX = {
  '0': 'e113591e', '1': '4c4444e', '2': 'e11680f', '3': 'f24211e', '4': '26af222',
  '5': 'f0e111e', '6': '680e11e', '7': 'f124888', '8': 'e1e111e', '9': 'e1f12c0',
  ':': '0440440', '.': '00000cc', '-': '000f000', '|': '4444444', ' ': '0000000',
};

export function burnInMetadataJs(rgba, width, height, text, position, scale) {
  const s = scale > 0 ? scale : (width >= 1200 ? 2 : 1);
  const charW = 6 * s;
  const barH = Math.min(height, 7 * s + 10 * s);
  const y0 = position === 1 ? 0 : Math.max(0, height - barH);
  for (let y = y0; y < Math.min(height, y0 + barH); y++) {
    const row = y * width * 4;
    for (let x = 0; x < width; x++) {
      const i = row + x * 4;
      rgba[i] = (rgba[i] * 90) >> 8;
      rgba[i + 1] = (rgba[i + 1] * 90) >> 8;
      rgba[i + 2] = (rgba[i + 2] * 90) >> 8;
      rgba[i + 3] = Math.max(rgba[i + 3], 190);
    }
  }
  const textY = y0 + 5 * s;
  let cx = 8 * s;
  for (let k = 0; k < text.length && cx + charW <= width - 8 * s; k++) {
    const ch = text[k].toUpperCase();
    const pat = GLYPH_HEX[ch];
    for (let gy = 0; gy < 7; gy++) {
      const bits = pat ? parseInt(pat[Math.min(gy, pat.length - 1)], 16) : (ch === ' ' ? 0 : 0x15);
      for (let gx = 0; gx < 5; gx++) {
        if (((bits >> (4 - gx)) & 1) === 0 && pat) continue;
        if (!pat && (ch === ' ' || ((gx + gy) & 1) === 0)) continue;
        for (let sy = 0; sy < s; sy++) {
          const py = textY + gy * s + sy;
          if (py >= height) continue;
          for (let sx = 0; sx < s; sx++) {
            const px = cx + gx * s + sx;
            if (px >= width) continue;
            const i = (py * width + px) * 4;
            rgba[i] = 245; rgba[i + 1] = 246; rgba[i + 2] = 250; rgba[i + 3] = 255;
          }
        }
      }
    }
    cx += charW;
  }
}

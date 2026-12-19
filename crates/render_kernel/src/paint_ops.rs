//! High-throughput RGBA8 Multi-Layer Paint Compositor, Anti-Aliased Capsule Brush Rasterizer,
//! and 3x3 Scharr Height-to-Normal Converter for `render_kernel` WASM.

pub const BLEND_NORMAL: u32 = 0;
pub const BLEND_MULTIPLY: u32 = 1;
pub const BLEND_ADD: u32 = 2;
pub const BLEND_SCREEN: u32 = 3;
pub const BLEND_OVERLAY: u32 = 4;
pub const BLEND_DARKEN: u32 = 5;
pub const BLEND_LIGHTEN: u32 = 6;
pub const BLEND_SUBTRACT: u32 = 7;

#[inline]
fn clamp_u8_f32(v: f32) -> u8 {
    if !v.is_finite() || v <= 0.0 {
        0
    } else if v >= 255.0 {
        255
    } else {
        (v + 0.5) as u8
    }
}

#[inline]
fn blend_channel(b: f32, s: f32, mode: u32) -> f32 {
    match mode {
        BLEND_MULTIPLY => (b * s) * (1.0 / 255.0),
        BLEND_ADD => (b + s).min(255.0),
        BLEND_SCREEN => 255.0 - ((255.0 - b) * (255.0 - s)) * (1.0 / 255.0),
        BLEND_OVERLAY => {
            let bn = b * (1.0 / 255.0);
            let sn = s * (1.0 / 255.0);
            let r = if bn < 0.5 {
                2.0 * bn * sn
            } else {
                1.0 - 2.0 * (1.0 - bn) * (1.0 - sn)
            };
            r * 255.0
        }
        BLEND_DARKEN => b.min(s),
        BLEND_LIGHTEN => b.max(s),
        BLEND_SUBTRACT => (b - s).max(0.0),
        _ => s,
    }
}

/// Composites `src` RGBA8 over `dst` RGBA8 in-place using `blend_mode`, `opacity` in `[0, 1]`,
/// and an optional grayscale `mask` (`n_pixels` bytes, 255 = full effect, 0 = masked out).
/// Returns 0 on success, negative error code on invalid arguments.
pub fn composite_layer(
    dst: &mut [u8],
    src: &[u8],
    mask: Option<&[u8]>,
    n_pixels: usize,
    opacity: f32,
    blend_mode: u32,
) -> i32 {
    if n_pixels == 0 || !opacity.is_finite() || opacity < 0.0 || opacity > 1.0 || blend_mode > BLEND_SUBTRACT {
        return -1;
    }
    let Some(byte_len) = n_pixels.checked_mul(4) else {
        return -2;
    };
    if dst.len() < byte_len || src.len() < byte_len {
        return -2;
    }
    if let Some(m) = mask {
        if m.len() < n_pixels {
            return -2;
        }
    }
    if opacity <= 0.0 {
        return 0;
    }

    let inv255 = 1.0_f32 / 255.0_f32;
    if let Some(m) = mask {
        for p in 0..n_pixels {
            let i = p * 4;
            let src_a = src[i + 3];
            let mask_a = m[p];
            if src_a == 0 || mask_a == 0 {
                continue;
            }
            let sa = (src_a as f32 * inv255) * (mask_a as f32 * inv255) * opacity;
            if sa <= 0.0 {
                continue;
            }
            let br = dst[i] as f32;
            let bg = dst[i + 1] as f32;
            let bb = dst[i + 2] as f32;
            let sr = src[i] as f32;
            let sg = src[i + 1] as f32;
            let sb = src[i + 2] as f32;
            let rr = blend_channel(br, sr, blend_mode);
            let rg = blend_channel(bg, sg, blend_mode);
            let rb = blend_channel(bb, sb, blend_mode);
            dst[i] = clamp_u8_f32(br + (rr - br) * sa);
            dst[i + 1] = clamp_u8_f32(bg + (rg - bg) * sa);
            dst[i + 2] = clamp_u8_f32(bb + (rb - bb) * sa);
            dst[i + 3] = 255;
        }
    } else {
        for p in 0..n_pixels {
            let i = p * 4;
            let src_a = src[i + 3];
            if src_a == 0 {
                continue;
            }
            let sa = (src_a as f32 * inv255) * opacity;
            if sa <= 0.0 {
                continue;
            }
            let br = dst[i] as f32;
            let bg = dst[i + 1] as f32;
            let bb = dst[i + 2] as f32;
            let sr = src[i] as f32;
            let sg = src[i + 1] as f32;
            let sb = src[i + 2] as f32;
            let rr = blend_channel(br, sr, blend_mode);
            let rg = blend_channel(bg, sg, blend_mode);
            let rb = blend_channel(bb, sb, blend_mode);
            dst[i] = clamp_u8_f32(br + (rr - br) * sa);
            dst[i + 1] = clamp_u8_f32(bg + (rg - bg) * sa);
            dst[i + 2] = clamp_u8_f32(bb + (rb - bb) * sa);
            dst[i + 3] = 255;
        }
    }
    0
}

#[inline]
fn smooth_falloff(t: f32, hardness: f32) -> f32 {
    let x = t.clamp(0.0, 1.0);
    let h = hardness.clamp(0.0, 0.98);
    if x <= h {
        return 1.0;
    }
    let k = (x - h) / (1.0 - h);
    let s = 1.0 - k;
    s * s * (3.0 - 2.0 * s)
}

#[inline]
fn dist_sq_point_segment(px: f32, py: f32, ax: f32, ay: f32, bx: f32, by: f32) -> f64 {
    let px = px as f64;
    let py = py as f64;
    let ax = ax as f64;
    let ay = ay as f64;
    let bx = bx as f64;
    let by = by as f64;
    let vx = bx - ax;
    let vy = by - ay;
    let len_sq = vx * vx + vy * vy;
    if !len_sq.is_finite() || len_sq <= 1e-12 {
        let dx = px - ax;
        let dy = py - ay;
        return dx * dx + dy * dy;
    }
    let t = (((px - ax) * vx + (py - ay) * vy) / len_sq).clamp(0.0, 1.0);
    let cx = ax + vx * t;
    let cy = ay + vy * t;
    let dx = px - cx;
    let dy = py - cy;
    dx * dx + dy * dy
}

/// Rasterizes an anti-aliased capsule brush stroke `(x0, y0) -> (x1, y1)` in pixel coordinates
/// directly onto `dst` RGBA8 buffer. Returns number of modified pixels (>= 0) or negative on invalid args.
#[allow(clippy::too_many_arguments)]
pub fn stroke_capsule(
    dst: &mut [u8],
    width: usize,
    height: usize,
    x0: f32,
    y0: f32,
    x1: f32,
    y1: f32,
    radius: f32,
    hardness: f32,
    r: u8,
    g: u8,
    b: u8,
    a: u8,
    opacity: f32,
    erase: bool,
) -> i32 {
    if width == 0 || height == 0
        || !x0.is_finite() || !y0.is_finite()
        || !x1.is_finite() || !y1.is_finite()
        || !radius.is_finite() || radius <= 0.0
        || !hardness.is_finite()
        || !opacity.is_finite() || opacity < 0.0 || opacity > 1.0
    {
        return -1;
    }
    let Some(n_pixels) = width.checked_mul(height) else {
        return -2;
    };
    let Some(byte_len) = n_pixels.checked_mul(4) else {
        return -2;
    };
    if dst.len() < byte_len {
        return -2;
    }
    if opacity <= 0.0 || (!erase && a == 0) {
        return 0;
    }

    let min_x = ((x0.min(x1) - radius).floor() as isize).max(0).min(width as isize - 1) as usize;
    let max_x = ((x0.max(x1) + radius).ceil() as isize).max(0).min(width as isize - 1) as usize;
    let min_y = ((y0.min(y1) - radius).floor() as isize).max(0).min(height as isize - 1) as usize;
    let max_y = ((y0.max(y1) + radius).ceil() as isize).max(0).min(height as isize - 1) as usize;

    let r_sq = (radius as f64) * (radius as f64);
    let inv_r = 1.0 / radius;
    let sr = r as f32;
    let sg = g as f32;
    let sb = b as f32;
    let sa_scale = (a as f32 / 255.0) * opacity;
    let mut touched: i32 = 0;

    for y in min_y..=max_y {
        let py = y as f32 + 0.5;
        let row_off = y * width;
        for x in min_x..=max_x {
            let px = x as f32 + 0.5;
            let d2 = dist_sq_point_segment(px, py, x0, y0, x1, y1);
            if !(d2 <= r_sq) {
                continue;
            }
            let fall = smooth_falloff((d2.sqrt() as f32) * inv_r, hardness);
            if !(fall > 1e-6) {
                continue;
            }
            let i = (row_off + x) * 4;
            if erase {
                let da = dst[i + 3] as f32;
                let next_a = da * (1.0 - (opacity * fall).clamp(0.0, 1.0));
                dst[i + 3] = clamp_u8_f32(next_a);
            } else {
                let alpha = (sa_scale * fall).clamp(0.0, 1.0);
                let da = dst[i + 3] as f32 * (1.0 / 255.0);
                let out_a = alpha + da * (1.0 - alpha);
                if out_a > 1e-6 {
                    let inv_out = 1.0 / out_a;
                    let w_dst = da * (1.0 - alpha);
                    dst[i] = clamp_u8_f32((sr * alpha + dst[i] as f32 * w_dst) * inv_out);
                    dst[i + 1] = clamp_u8_f32((sg * alpha + dst[i + 1] as f32 * w_dst) * inv_out);
                    dst[i + 2] = clamp_u8_f32((sb * alpha + dst[i + 2] as f32 * w_dst) * inv_out);
                    dst[i + 3] = clamp_u8_f32(out_a * 255.0);
                }
            }
            touched = touched.saturating_add(1);
        }
    }
    touched
}

/// Converts a grayscale/RGBA8 height map into a tangent-space normal map using a 3x3 Scharr operator.
/// Neutral flat normal is `[128, 128, 255, 255]`.
/// `invert_y = false` produces OpenGL (+Y up) normals; `invert_y = true` produces DirectX (-Y) normals.
pub fn height_to_normal(
    height_rgba: &[u8],
    out_normal_rgba: &mut [u8],
    width: usize,
    height: usize,
    strength: f32,
    invert_y: bool,
) -> i32 {
    if width == 0 || height == 0 || !strength.is_finite() || strength < 0.0 {
        return -1;
    }
    let Some(n_pixels) = width.checked_mul(height) else {
        return -2;
    };
    let Some(byte_len) = n_pixels.checked_mul(4) else {
        return -2;
    };
    if height_rgba.len() < byte_len || out_normal_rgba.len() < byte_len {
        return -2;
    }

    let sample_h = |x: usize, y: usize| -> f32 {
        let i = (y * width + x) * 4;
        // Luma from RGB in [0, 1]
        (0.299 * height_rgba[i] as f32
            + 0.587 * height_rgba[i + 1] as f32
            + 0.114 * height_rgba[i + 2] as f32)
            * (1.0 / 255.0)
    };

    let scale = strength * (1.0 / 16.0);
    let y_sign = if invert_y { -1.0_f32 } else { 1.0_f32 };

    for y in 0..height {
        let ym = y.saturating_sub(1);
        let yp = (y + 1).min(height - 1);
        for x in 0..width {
            let xm = x.saturating_sub(1);
            let xp = (x + 1).min(width - 1);

            let tl = sample_h(xm, ym);
            let tc = sample_h(x, ym);
            let tr = sample_h(xp, ym);
            let ml = sample_h(xm, y);
            let mr = sample_h(xp, y);
            let bl = sample_h(xm, yp);
            let bc = sample_h(x, yp);
            let br = sample_h(xp, yp);

            // Scharr 3x3 derivatives (use f64 to avoid overflow at extreme finite strengths)
            let dx = ((3.0 * tr + 10.0 * mr + 3.0 * br) - (3.0 * tl + 10.0 * ml + 3.0 * bl)) as f64;
            let dy_down = ((3.0 * bl + 10.0 * bc + 3.0 * br) - (3.0 * tl + 10.0 * tc + 3.0 * tr)) as f64;
            let nx = -dx * (scale as f64);
            let ny = dy_down * (scale as f64) * (y_sign as f64);
            let nz = 1.0_f64;
            let mag = (nx * nx + ny * ny + nz * nz).sqrt();
            let (ux, uy, uz) = if mag.is_finite() && mag > 1e-12 {
                ((nx / mag) as f32, (ny / mag) as f32, (nz / mag) as f32)
            } else {
                (0.0_f32, 0.0_f32, 1.0_f32)
            };

            let o = (y * width + x) * 4;
            out_normal_rgba[o] = clamp_u8_f32((ux * 0.5 + 0.5) * 255.0);
            out_normal_rgba[o + 1] = clamp_u8_f32((uy * 0.5 + 0.5) * 255.0);
            out_normal_rgba[o + 2] = clamp_u8_f32((uz * 0.5 + 0.5) * 255.0);
            out_normal_rgba[o + 3] = 255;
        }
    }
    0
}

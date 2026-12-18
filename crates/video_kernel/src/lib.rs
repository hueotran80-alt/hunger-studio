//! Web Blender Studio - Ultra-Fast Rust Video & Animation Post-Processing Kernel (WASM + SIMD128)
//! Zero-GC-churn pixel pipeline:
//! - Persistent-scratch in-place Y-flip (WebGL bottom-up -> Video top-down)
//! - BT.601 & ITU-R BT.709 RGBA -> Planar YUV420p (I420) with WASM SIMD128
//! - 64-bit FNV-1a deterministic frame hashing & frame-to-frame MAE motion diff
//! - Color grading (exposure, contrast, saturation, vignette)
//! - Fast box-filter RGBA downscale for live Render Window preview
//! - Blender-style Metadata Burn-In Stamp (5x7 bitmap font overlay)

use std::alloc::{alloc, dealloc, Layout};

static mut SCRATCH_ROW: Vec<u8> = Vec::new();

#[no_mangle]
pub extern "C" fn alloc_bytes(size: usize) -> *mut u8 {
    if size == 0 {
        return std::ptr::null_mut();
    }
    let layout = Layout::from_size_align(size, 16).unwrap_or(Layout::new::<u8>());
    unsafe { alloc(layout) }
}

#[no_mangle]
pub extern "C" fn dealloc_bytes(ptr: *mut u8, size: usize) {
    if ptr.is_null() || size == 0 {
        return;
    }
    let layout = Layout::from_size_align(size, 16).unwrap_or(Layout::new::<u8>());
    unsafe { dealloc(ptr, layout) }
}

#[no_mangle]
pub extern "C" fn vk_version() -> u32 {
    3
}

/// Inverts WebGL bottom-to-top RGBA pixel rows in-place into standard video top-to-bottom.
/// Reuses a persistent scratch row buffer for zero per-frame heap allocations.
#[no_mangle]
#[allow(static_mut_refs)]
pub extern "C" fn flip_y_rgba(ptr: *mut u8, width: usize, height: usize) {
    if ptr.is_null() || width == 0 || height <= 1 {
        return;
    }
    let row_bytes = width * 4;
    let data = unsafe { std::slice::from_raw_parts_mut(ptr, width * height * 4) };

    unsafe {
        if SCRATCH_ROW.len() < row_bytes {
            SCRATCH_ROW.resize(row_bytes, 0);
        }
        let temp = &mut SCRATCH_ROW[..row_bytes];
        let mut top = 0;
        let mut bottom = height - 1;
        while top < bottom {
            let top_start = top * row_bytes;
            let top_end = top_start + row_bytes;
            let bottom_start = bottom * row_bytes;
            let bottom_end = bottom_start + row_bytes;

            temp.copy_from_slice(&data[top_start..top_end]);
            data.copy_within(bottom_start..bottom_end, top_start);
            data[bottom_start..bottom_end].copy_from_slice(temp);

            top += 1;
            bottom -= 1;
        }
    }
}

#[derive(Clone, Copy)]
struct YuvSpec {
    yr: i16,
    yg: i16,
    yb: i16,
    y_bias: i32,
    y_offset: i32,
    y_min: i32,
    y_max: i32,
    ur: i16,
    ug: i16,
    ub: i16,
    vr: i16,
    vg: i16,
    vb: i16,
    uv_bias: i32,
    uv_min: i32,
    uv_max: i32,
}

const BT601_SPEC: YuvSpec = YuvSpec {
    yr: 77,
    yg: 150,
    yb: 29,
    y_bias: 0,
    y_offset: 0,
    y_min: 0,
    y_max: 255,
    ur: -43,
    ug: -85,
    ub: 128,
    vr: 128,
    vg: -107,
    vb: -21,
    uv_bias: 0,
    uv_min: 0,
    uv_max: 255,
};

const BT709_SPEC: YuvSpec = YuvSpec {
    yr: 47,
    yg: 157,
    yb: 16,
    y_bias: 128,
    y_offset: 16,
    y_min: 16,
    y_max: 235,
    ur: -26,
    ug: -86,
    ub: 112,
    vr: 112,
    vg: -102,
    vb: -10,
    uv_bias: 128,
    uv_min: 16,
    uv_max: 240,
};

impl YuvSpec {
    #[inline(always)]
    fn calc_y(&self, r: i32, g: i32, b: i32) -> u8 {
        (((self.yr as i32 * r + self.yg as i32 * g + self.yb as i32 * b + self.y_bias) >> 8)
            + self.y_offset)
            .clamp(self.y_min, self.y_max) as u8
    }

    #[inline(always)]
    fn calc_u(&self, r: i32, g: i32, b: i32) -> u8 {
        (((self.ur as i32 * r + self.ug as i32 * g + self.ub as i32 * b + self.uv_bias) >> 8)
            + 128)
            .clamp(self.uv_min, self.uv_max) as u8
    }

    #[inline(always)]
    fn calc_v(&self, r: i32, g: i32, b: i32) -> u8 {
        (((self.vr as i32 * r + self.vg as i32 * g + self.vb as i32 * b + self.uv_bias) >> 8)
            + 128)
            .clamp(self.uv_min, self.uv_max) as u8
    }
}

#[cfg(any(not(target_arch = "wasm32"), test))]
fn rgba_to_yuv420p_scalar(
    rgba: &[u8],
    width: usize,
    height: usize,
    y_plane: &mut [u8],
    u_plane: &mut [u8],
    v_plane: &mut [u8],
    spec: &YuvSpec,
) {
    for row in 0..height {
        let row_offset = row * width;
        let rgba_row = row_offset * 4;
        for col in 0..width {
            let px = rgba_row + col * 4;
            y_plane[row_offset + col] =
                spec.calc_y(rgba[px] as i32, rgba[px + 1] as i32, rgba[px + 2] as i32);
        }
    }

    let half_w = width.div_ceil(2);
    let half_h = height.div_ceil(2);
    for uv_y in 0..half_h {
        let y_top = uv_y * 2;
        let y_bot = (y_top + 1).min(height - 1);
        let uv_row = uv_y * half_w;

        for uv_x in 0..half_w {
            let x_left = uv_x * 2;
            let x_right = (x_left + 1).min(width - 1);

            let p0 = (y_top * width + x_left) * 4;
            let p1 = (y_top * width + x_right) * 4;
            let p2 = (y_bot * width + x_left) * 4;
            let p3 = (y_bot * width + x_right) * 4;

            let avg_r =
                (rgba[p0] as i32 + rgba[p1] as i32 + rgba[p2] as i32 + rgba[p3] as i32) >> 2;
            let avg_g =
                (rgba[p0 + 1] as i32 + rgba[p1 + 1] as i32 + rgba[p2 + 1] as i32 + rgba[p3 + 1] as i32)
                    >> 2;
            let avg_b =
                (rgba[p0 + 2] as i32 + rgba[p1 + 2] as i32 + rgba[p2 + 2] as i32 + rgba[p3 + 2] as i32)
                    >> 2;

            let uv_idx = uv_row + uv_x;
            u_plane[uv_idx] = spec.calc_u(avg_r, avg_g, avg_b);
            v_plane[uv_idx] = spec.calc_v(avg_r, avg_g, avg_b);
        }
    }
}

#[cfg(target_arch = "wasm32")]
unsafe fn rgba_to_yuv420p_simd128(
    rgba: &[u8],
    width: usize,
    height: usize,
    y_plane: &mut [u8],
    u_plane: &mut [u8],
    v_plane: &mut [u8],
    spec: &YuvSpec,
) {
    use core::arch::wasm32::*;

    let y_coeff = i16x8(spec.yr, spec.yg, spec.yb, 0, spec.yr, spec.yg, spec.yb, 0);
    let y_bias_v = i32x4_splat(spec.y_bias);
    let y_off_v = i32x4_splat(spec.y_offset);
    let y_min_v = i32x4_splat(spec.y_min);
    let y_max_v = i32x4_splat(spec.y_max);

    for row in 0..height {
        let row_offset = row * width;
        let rgba_row = row_offset * 4;
        let mut col = 0;

        while col + 8 <= width {
            let px = rgba_row + col * 4;
            let q0 = v128_load(rgba.as_ptr().add(px) as *const v128);
            let q1 = v128_load(rgba.as_ptr().add(px + 16) as *const v128);

            let e0 = u16x8_extend_low_u8x16(q0);
            let e1 = u16x8_extend_high_u8x16(q0);
            let d0 = i32x4_dot_i16x8(e0, y_coeff);
            let d1 = i32x4_dot_i16x8(e1, y_coeff);
            let s03 = i32x4_add(
                i32x4_shuffle::<0, 2, 4, 6>(d0, d1),
                i32x4_shuffle::<1, 3, 5, 7>(d0, d1),
            );

            let e2 = u16x8_extend_low_u8x16(q1);
            let e3 = u16x8_extend_high_u8x16(q1);
            let d2 = i32x4_dot_i16x8(e2, y_coeff);
            let d3 = i32x4_dot_i16x8(e3, y_coeff);
            let s47 = i32x4_add(
                i32x4_shuffle::<0, 2, 4, 6>(d2, d3),
                i32x4_shuffle::<1, 3, 5, 7>(d2, d3),
            );

            let y03 = i32x4_min(
                i32x4_max(
                    i32x4_add(i32x4_shr(i32x4_add(s03, y_bias_v), 8), y_off_v),
                    y_min_v,
                ),
                y_max_v,
            );
            let y47 = i32x4_min(
                i32x4_max(
                    i32x4_add(i32x4_shr(i32x4_add(s47, y_bias_v), 8), y_off_v),
                    y_min_v,
                ),
                y_max_v,
            );

            let y16 = u16x8_narrow_i32x4(y03, y47);
            let y8 = u8x16_narrow_i16x8(y16, y16);
            v128_store64_lane::<0>(y8, y_plane.as_mut_ptr().add(row_offset + col) as *mut u64);

            col += 8;
        }

        while col < width {
            let px = rgba_row + col * 4;
            y_plane[row_offset + col] =
                spec.calc_y(rgba[px] as i32, rgba[px + 1] as i32, rgba[px + 2] as i32);
            col += 1;
        }
    }

    let half_w = width.div_ceil(2);
    let half_h = height.div_ceil(2);
    let even_uv_w = width / 2;
    let even_uv_h = height / 2;
    let u_coeff = i16x8(spec.ur, spec.ug, spec.ub, 0, spec.ur, spec.ug, spec.ub, 0);
    let v_coeff = i16x8(spec.vr, spec.vg, spec.vb, 0, spec.vr, spec.vg, spec.vb, 0);
    let uv_bias_v = i32x4_splat(spec.uv_bias);
    let uv_off_v = i32x4_splat(128);
    let uv_min_v = i32x4_splat(spec.uv_min);
    let uv_max_v = i32x4_splat(spec.uv_max);

    for uv_y in 0..half_h {
        let y_top = uv_y * 2;
        let y_bot = (y_top + 1).min(height - 1);
        let uv_row = uv_y * half_w;
        let mut uv_x = 0;

        if uv_y < even_uv_h {
            while uv_x + 4 <= even_uv_w {
            let x_left = uv_x * 2;
            let top_px = (y_top * width + x_left) * 4;
            let bot_px = (y_bot * width + x_left) * 4;

            let t0 = v128_load(rgba.as_ptr().add(top_px) as *const v128);
            let b0 = v128_load(rgba.as_ptr().add(bot_px) as *const v128);
            let t1 = v128_load(rgba.as_ptr().add(top_px + 16) as *const v128);
            let b1 = v128_load(rgba.as_ptr().add(bot_px + 16) as *const v128);

            let v0 = u16x8_add(u16x8_extend_low_u8x16(t0), u16x8_extend_low_u8x16(b0));
            let v1 = u16x8_add(u16x8_extend_high_u8x16(t0), u16x8_extend_high_u8x16(b0));
            let v2 = u16x8_add(u16x8_extend_low_u8x16(t1), u16x8_extend_low_u8x16(b1));
            let v3 = u16x8_add(u16x8_extend_high_u8x16(t1), u16x8_extend_high_u8x16(b1));

            let sum_01 = u16x8_add(
                u16x8_shuffle::<0, 1, 2, 3, 8, 9, 10, 11>(v0, v1),
                u16x8_shuffle::<4, 5, 6, 7, 12, 13, 14, 15>(v0, v1),
            );
            let sum_23 = u16x8_add(
                u16x8_shuffle::<0, 1, 2, 3, 8, 9, 10, 11>(v2, v3),
                u16x8_shuffle::<4, 5, 6, 7, 12, 13, 14, 15>(v2, v3),
            );
            let avg_01 = u16x8_shr(sum_01, 2);
            let avg_23 = u16x8_shr(sum_23, 2);

            let du0 = i32x4_dot_i16x8(avg_01, u_coeff);
            let du1 = i32x4_dot_i16x8(avg_23, u_coeff);
            let su = i32x4_add(
                i32x4_shuffle::<0, 2, 4, 6>(du0, du1),
                i32x4_shuffle::<1, 3, 5, 7>(du0, du1),
            );
            let u4 = i32x4_min(
                i32x4_max(
                    i32x4_add(i32x4_shr(i32x4_add(su, uv_bias_v), 8), uv_off_v),
                    uv_min_v,
                ),
                uv_max_v,
            );

            let dv0 = i32x4_dot_i16x8(avg_01, v_coeff);
            let dv1 = i32x4_dot_i16x8(avg_23, v_coeff);
            let sv = i32x4_add(
                i32x4_shuffle::<0, 2, 4, 6>(dv0, dv1),
                i32x4_shuffle::<1, 3, 5, 7>(dv0, dv1),
            );
            let v4 = i32x4_min(
                i32x4_max(
                    i32x4_add(i32x4_shr(i32x4_add(sv, uv_bias_v), 8), uv_off_v),
                    uv_min_v,
                ),
                uv_max_v,
            );

            let uv16 = u16x8_narrow_i32x4(u4, v4);
            let uv8 = u8x16_narrow_i16x8(uv16, uv16);
            let uv_idx = uv_row + uv_x;
            v128_store32_lane::<0>(uv8, u_plane.as_mut_ptr().add(uv_idx) as *mut u32);
            v128_store32_lane::<1>(uv8, v_plane.as_mut_ptr().add(uv_idx) as *mut u32);

                uv_x += 4;
            }
        }

        while uv_x < half_w {
            let x_left = uv_x * 2;
            let x_right = (x_left + 1).min(width - 1);

            let p0 = (y_top * width + x_left) * 4;
            let p1 = (y_top * width + x_right) * 4;
            let p2 = (y_bot * width + x_left) * 4;
            let p3 = (y_bot * width + x_right) * 4;

            let avg_r =
                (rgba[p0] as i32 + rgba[p1] as i32 + rgba[p2] as i32 + rgba[p3] as i32) >> 2;
            let avg_g =
                (rgba[p0 + 1] as i32 + rgba[p1 + 1] as i32 + rgba[p2 + 1] as i32 + rgba[p3 + 1] as i32)
                    >> 2;
            let avg_b =
                (rgba[p0 + 2] as i32 + rgba[p1 + 2] as i32 + rgba[p2 + 2] as i32 + rgba[p3 + 2] as i32)
                    >> 2;

            let uv_idx = uv_row + uv_x;
            u_plane[uv_idx] = spec.calc_u(avg_r, avg_g, avg_b);
            v_plane[uv_idx] = spec.calc_v(avg_r, avg_g, avg_b);
            uv_x += 1;
        }
    }
}

fn rgba_to_yuv420p_with_spec(
    rgba_ptr: *const u8,
    width: usize,
    height: usize,
    y_ptr: *mut u8,
    u_ptr: *mut u8,
    v_ptr: *mut u8,
    spec: &YuvSpec,
) {
    if rgba_ptr.is_null() || y_ptr.is_null() || u_ptr.is_null() || v_ptr.is_null() || width == 0 || height == 0 {
        return;
    }
    let rgba = unsafe { std::slice::from_raw_parts(rgba_ptr, width * height * 4) };
    let y_plane = unsafe { std::slice::from_raw_parts_mut(y_ptr, width * height) };
    let half_w = width.div_ceil(2);
    let half_h = height.div_ceil(2);
    let u_plane = unsafe { std::slice::from_raw_parts_mut(u_ptr, half_w * half_h) };
    let v_plane = unsafe { std::slice::from_raw_parts_mut(v_ptr, half_w * half_h) };

    #[cfg(target_arch = "wasm32")]
    unsafe {
        rgba_to_yuv420p_simd128(rgba, width, height, y_plane, u_plane, v_plane, spec);
    }

    #[cfg(not(target_arch = "wasm32"))]
    {
        rgba_to_yuv420p_scalar(rgba, width, height, y_plane, u_plane, v_plane, spec);
    }
}

/// Converts RGBA buffer to Planar YUV420p (I420) using BT.601 integer fixed-point arithmetic.
#[no_mangle]
pub extern "C" fn rgba_to_yuv420p(
    rgba_ptr: *const u8,
    width: usize,
    height: usize,
    y_ptr: *mut u8,
    u_ptr: *mut u8,
    v_ptr: *mut u8,
) {
    rgba_to_yuv420p_with_spec(rgba_ptr, width, height, y_ptr, u_ptr, v_ptr, &BT601_SPEC);
}

/// Converts RGBA buffer to Planar YUV420p (I420) using ITU-R BT.709 studio-swing arithmetic
/// (Y in 16..=235, Cb/Cr in 16..=240, matching WebCodecs bt709 fullRange: false).
#[no_mangle]
pub extern "C" fn rgba_to_yuv420p_bt709(
    rgba_ptr: *const u8,
    width: usize,
    height: usize,
    y_ptr: *mut u8,
    u_ptr: *mut u8,
    v_ptr: *mut u8,
) {
    rgba_to_yuv420p_with_spec(rgba_ptr, width, height, y_ptr, u_ptr, v_ptr, &BT709_SPEC);
}

/// 64-bit FNV-1a Hash over pixel buffer for deterministic verification of identical/stalled frames.
#[no_mangle]
pub extern "C" fn compute_frame_hash(ptr: *const u8, len: usize) -> u64 {
    if ptr.is_null() || len == 0 {
        return 0;
    }
    let data = unsafe { std::slice::from_raw_parts(ptr, len) };
    let mut hash: u64 = 0xcbf29ce484222325;
    const PRIME: u64 = 0x100000001b3;

    for &b in data {
        hash ^= b as u64;
        hash = hash.wrapping_mul(PRIME);
    }
    hash
}

/// Computes normalized mean absolute difference (0.0..1.0) between two RGBA frame buffers.
#[no_mangle]
pub extern "C" fn compute_frame_diff(ptr_a: *const u8, ptr_b: *const u8, len: usize) -> f32 {
    if ptr_a.is_null() || ptr_b.is_null() || len < 4 {
        return 0.0;
    }
    let a = unsafe { std::slice::from_raw_parts(ptr_a, len) };
    let b = unsafe { std::slice::from_raw_parts(ptr_b, len) };
    let mut sum: u64 = 0;
    let mut count: u64 = 0;
    let mut i = 0;

    #[cfg(target_arch = "wasm32")]
    unsafe {
        use core::arch::wasm32::*;
        let rgb_mask = u32x4_splat(0x00FF_FFFF);
        while i + 16 <= len {
            let mut acc = u32x4_splat(0);
            let mut steps = 0usize;
            while i + 16 <= len && steps < 65536 {
                let va = v128_load(a.as_ptr().add(i) as *const v128);
                let vb = v128_load(b.as_ptr().add(i) as *const v128);
                let abs_diff = u8x16_sub(u8x16_max(va, vb), u8x16_min(va, vb));
                let rgb_diff = v128_and(abs_diff, rgb_mask);
                let s16 = u16x8_extadd_pairwise_u8x16(rgb_diff);
                let s32 = u32x4_extadd_pairwise_u16x8(s16);
                acc = u32x4_add(acc, s32);
                count += 12;
                i += 16;
                steps += 1;
            }
            sum += u32x4_extract_lane::<0>(acc) as u64
                + u32x4_extract_lane::<1>(acc) as u64
                + u32x4_extract_lane::<2>(acc) as u64
                + u32x4_extract_lane::<3>(acc) as u64;
        }
    }

    while i + 3 < len {
        sum += (a[i] as i32 - b[i] as i32).unsigned_abs() as u64;
        sum += (a[i + 1] as i32 - b[i + 1] as i32).unsigned_abs() as u64;
        sum += (a[i + 2] as i32 - b[i + 2] as i32).unsigned_abs() as u64;
        count += 3;
        i += 4;
    }
    if count == 0 {
        return 0.0;
    }
    (sum as f64 / (count as f64 * 255.0)) as f32
}

/// In-place vignette filter using fixed-point math for subtle cinema focus edge darkening.
const MID_GRAY_LIN: f32 = 0.21404114;

fn build_srgb_decode_lut() -> [f32; 256] {
    let mut lut = [0.0f32; 256];
    let mut i = 0;
    while i < 256 {
        let s = i as f32 * (1.0 / 255.0);
        lut[i] = if s <= 0.04045 {
            s / 12.92
        } else {
            ((s + 0.055) / 1.055).powf(2.4)
        };
        i += 1;
    }
    lut
}

#[inline(always)]
fn linear_to_srgb_u8(l: f32) -> u8 {
    let c = l.clamp(0.0, 1.0);
    let s = if c <= 0.0031308 {
        c * 12.92
    } else {
        1.055 * c.powf(1.0 / 2.4) - 0.055
    };
    (s * 255.0 + 0.5) as u8
}

#[no_mangle]
pub extern "C" fn apply_vignette_inplace(ptr: *mut u8, width: usize, height: usize, strength_fp: u32) {
    if ptr.is_null() || width == 0 || height == 0 || strength_fp == 0 {
        return;
    }
    let data = unsafe { std::slice::from_raw_parts_mut(ptr, width * height * 4) };
    let lut = build_srgb_decode_lut();
    let cx = (width as f32) * 0.5;
    let cy = (height as f32) * 0.5;
    let max_dist_sq = (cx * cx + cy * cy).max(1.0);
    let strength = (strength_fp as f32) / 256.0;

    for y in 0..height {
        let dy = (y as f32) - cy;
        let dy_sq = dy * dy;
        let row_offset = y * width * 4;

        for x in 0..width {
            let dx = (x as f32) - cx;
            let dist_sq = dx * dx + dy_sq;
            let f = (1.0 - (dist_sq / max_dist_sq) * strength).clamp(0.0, 1.0);

            let idx = row_offset + x * 4;
            data[idx] = linear_to_srgb_u8(lut[data[idx] as usize] * f);
            data[idx + 1] = linear_to_srgb_u8(lut[data[idx + 1] as usize] * f);
            data[idx + 2] = linear_to_srgb_u8(lut[data[idx + 2] as usize] * f);
        }
    }
}

/// Fast in-place Blender-like linear-light color grading: decodes sRGB -> linear, applies
/// exposure multiplier, contrast (1.0=neutral around 18% linear mid-gray), Rec.709 saturation
/// (1.0=neutral), radial vignette (0.0..1.0), and re-encodes sRGB. Preserves alpha.
#[no_mangle]
pub extern "C" fn apply_color_grade_inplace(
    ptr: *mut u8,
    width: usize,
    height: usize,
    exposure: f32,
    contrast: f32,
    saturation: f32,
    vignette: f32,
) {
    if ptr.is_null() || width == 0 || height == 0 {
        return;
    }
    let exp = exposure.clamp(0.0, 8.0);
    let con = contrast.clamp(0.0, 3.0);
    let sat = saturation.clamp(0.0, 3.0);
    let vig = vignette.clamp(0.0, 1.0);
    if (exp - 1.0).abs() < 1e-4 && (con - 1.0).abs() < 1e-4 && (sat - 1.0).abs() < 1e-4 && vig < 1e-4 {
        return;
    }
    let data = unsafe { std::slice::from_raw_parts_mut(ptr, width * height * 4) };
    let lut = build_srgb_decode_lut();
    let cx = width as f32 * 0.5;
    let cy = height as f32 * 0.5;
    let inv_max_r2 = 1.0 / (cx * cx + cy * cy).max(1.0);
    let do_con = (con - 1.0).abs() >= 1e-4;
    let do_sat = (sat - 1.0).abs() >= 1e-4;

    for y in 0..height {
        let dy = y as f32 - cy;
        let dy2 = dy * dy;
        let row = y * width * 4;
        for x in 0..width {
            let i = row + x * 4;
            let mut r = lut[data[i] as usize] * exp;
            let mut g = lut[data[i + 1] as usize] * exp;
            let mut b = lut[data[i + 2] as usize] * exp;

            if do_con {
                r = ((r - MID_GRAY_LIN) * con + MID_GRAY_LIN).max(0.0);
                g = ((g - MID_GRAY_LIN) * con + MID_GRAY_LIN).max(0.0);
                b = ((b - MID_GRAY_LIN) * con + MID_GRAY_LIN).max(0.0);
            }
            if do_sat {
                let lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
                r = (lum + (r - lum) * sat).max(0.0);
                g = (lum + (g - lum) * sat).max(0.0);
                b = (lum + (b - lum) * sat).max(0.0);
            }
            if vig >= 1e-4 {
                let dx = x as f32 - cx;
                let vf = (1.0 - (dx * dx + dy2) * inv_max_r2 * vig).clamp(0.0, 1.0);
                r *= vf;
                g *= vf;
                b *= vf;
            }
            data[i] = linear_to_srgb_u8(r);
            data[i + 1] = linear_to_srgb_u8(g);
            data[i + 2] = linear_to_srgb_u8(b);
        }
    }
}

/// Fast box-filter RGBA downscale for crisp live Render Window preview thumbnails.
#[no_mangle]
pub extern "C" fn downscale_rgba_box(
    src_ptr: *const u8,
    sw: usize,
    sh: usize,
    dst_ptr: *mut u8,
    dw: usize,
    dh: usize,
) {
    if src_ptr.is_null() || dst_ptr.is_null() || sw == 0 || sh == 0 || dw == 0 || dh == 0 {
        return;
    }
    let src = unsafe { std::slice::from_raw_parts(src_ptr, sw * sh * 4) };
    let dst = unsafe { std::slice::from_raw_parts_mut(dst_ptr, dw * dh * 4) };

    for dy in 0..dh {
        let sy0 = (dy * sh) / dh;
        let sy1 = (((dy + 1) * sh) / dh).max(sy0 + 1).min(sh);
        for dx in 0..dw {
            let sx0 = (dx * sw) / dw;
            let sx1 = (((dx + 1) * sw) / dw).max(sx0 + 1).min(sw);
            let mut r = 0u32;
            let mut g = 0u32;
            let mut b = 0u32;
            let mut a = 0u32;
            let mut cnt = 0u32;
            for sy in sy0..sy1 {
                let row = sy * sw * 4;
                for sx in sx0..sx1 {
                    let i = row + sx * 4;
                    r += src[i] as u32;
                    g += src[i + 1] as u32;
                    b += src[i + 2] as u32;
                    a += src[i + 3] as u32;
                    cnt += 1;
                }
            }
            let di = (dy * dw + dx) * 4;
            let c = cnt.max(1);
            dst[di] = (r / c) as u8;
            dst[di + 1] = (g / c) as u8;
            dst[di + 2] = (b / c) as u8;
            dst[di + 3] = (a / c) as u8;
        }
    }
}

/// Compact 5x7 uppercase/numeric/punctuation bitmap font for Blender-style Metadata Burn-In.
/// Each glyph is 7 rows of 5 bits (bit 4 = leftmost pixel).
fn glyph_5x7(ch: u8) -> [u8; 7] {
    let c = if ch >= b'a' && ch <= b'z' { ch - 32 } else { ch };
    match c {
        b'0' => [0x0E, 0x11, 0x13, 0x15, 0x19, 0x11, 0x0E],
        b'1' => [0x04, 0x0C, 0x04, 0x04, 0x04, 0x04, 0x0E],
        b'2' => [0x0E, 0x11, 0x01, 0x06, 0x08, 0x10, 0x1F],
        b'3' => [0x1F, 0x02, 0x04, 0x02, 0x01, 0x11, 0x0E],
        b'4' => [0x02, 0x06, 0x0A, 0x12, 0x1F, 0x02, 0x02],
        b'5' => [0x1F, 0x10, 0x1E, 0x01, 0x01, 0x11, 0x0E],
        b'6' => [0x06, 0x08, 0x10, 0x1E, 0x11, 0x11, 0x0E],
        b'7' => [0x1F, 0x01, 0x02, 0x04, 0x08, 0x08, 0x08],
        b'8' => [0x0E, 0x11, 0x11, 0x0E, 0x11, 0x11, 0x0E],
        b'9' => [0x0E, 0x11, 0x11, 0x0F, 0x01, 0x02, 0x0C],
        b'A' => [0x0E, 0x11, 0x11, 0x1F, 0x11, 0x11, 0x11],
        b'B' => [0x1E, 0x11, 0x11, 0x1E, 0x11, 0x11, 0x1E],
        b'C' => [0x0E, 0x11, 0x10, 0x10, 0x10, 0x11, 0x0E],
        b'D' => [0x1C, 0x12, 0x11, 0x11, 0x11, 0x12, 0x1C],
        b'E' => [0x1F, 0x10, 0x10, 0x1E, 0x10, 0x10, 0x1F],
        b'F' => [0x1F, 0x10, 0x10, 0x1E, 0x10, 0x10, 0x10],
        b'G' => [0x0E, 0x11, 0x10, 0x17, 0x11, 0x11, 0x0F],
        b'H' => [0x11, 0x11, 0x11, 0x1F, 0x11, 0x11, 0x11],
        b'I' => [0x0E, 0x04, 0x04, 0x04, 0x04, 0x04, 0x0E],
        b'J' => [0x07, 0x02, 0x02, 0x02, 0x02, 0x12, 0x0C],
        b'K' => [0x11, 0x12, 0x14, 0x18, 0x14, 0x12, 0x11],
        b'L' => [0x10, 0x10, 0x10, 0x10, 0x10, 0x10, 0x1F],
        b'M' => [0x11, 0x1B, 0x15, 0x15, 0x11, 0x11, 0x11],
        b'N' => [0x11, 0x11, 0x19, 0x15, 0x13, 0x11, 0x11],
        b'O' => [0x0E, 0x11, 0x11, 0x11, 0x11, 0x11, 0x0E],
        b'P' => [0x1E, 0x11, 0x11, 0x1E, 0x10, 0x10, 0x10],
        b'Q' => [0x0E, 0x11, 0x11, 0x11, 0x15, 0x12, 0x0D],
        b'R' => [0x1E, 0x11, 0x11, 0x1E, 0x14, 0x12, 0x11],
        b'S' => [0x0F, 0x10, 0x10, 0x0E, 0x01, 0x01, 0x1E],
        b'T' => [0x1F, 0x04, 0x04, 0x04, 0x04, 0x04, 0x04],
        b'U' => [0x11, 0x11, 0x11, 0x11, 0x11, 0x11, 0x0E],
        b'V' => [0x11, 0x11, 0x11, 0x11, 0x11, 0x0A, 0x04],
        b'W' => [0x11, 0x11, 0x11, 0x15, 0x15, 0x1B, 0x11],
        b'X' => [0x11, 0x11, 0x0A, 0x04, 0x0A, 0x11, 0x11],
        b'Y' => [0x11, 0x11, 0x0A, 0x04, 0x04, 0x04, 0x04],
        b'Z' => [0x1F, 0x01, 0x02, 0x04, 0x08, 0x10, 0x1F],
        b':' => [0x00, 0x04, 0x04, 0x00, 0x04, 0x04, 0x00],
        b'.' => [0x00, 0x00, 0x00, 0x00, 0x00, 0x0C, 0x0C],
        b'-' => [0x00, 0x00, 0x00, 0x1F, 0x00, 0x00, 0x00],
        b'/' => [0x01, 0x02, 0x02, 0x04, 0x08, 0x08, 0x10],
        b'|' => [0x04, 0x04, 0x04, 0x04, 0x04, 0x04, 0x04],
        b'_' => [0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x1F],
        b'(' => [0x02, 0x04, 0x08, 0x08, 0x08, 0x04, 0x02],
        b')' => [0x08, 0x04, 0x02, 0x02, 0x02, 0x04, 0x08],
        b'[' => [0x0E, 0x08, 0x08, 0x08, 0x08, 0x08, 0x0E],
        b']' => [0x0E, 0x02, 0x02, 0x02, 0x02, 0x02, 0x0E],
        b'#' => [0x0A, 0x0A, 0x1F, 0x0A, 0x1F, 0x0A, 0x0A],
        b'%' => [0x19, 0x19, 0x02, 0x04, 0x08, 0x13, 0x13],
        b'+' => [0x00, 0x04, 0x04, 0x1F, 0x04, 0x04, 0x00],
        b',' => [0x00, 0x00, 0x00, 0x00, 0x04, 0x04, 0x08],
        _ => [0x00; 7],
    }
}

/// Renders Blender-style Metadata Burn-In Stamp directly into an RGBA8 frame in Rust WASM.
/// `position`: 0 = bottom bar, 1 = top bar. `scale`: pixel scale (0 = auto based on width).
#[no_mangle]
pub extern "C" fn burn_in_metadata_rgba(
    ptr: *mut u8,
    width: usize,
    height: usize,
    text_ptr: *const u8,
    text_len: usize,
    position: u32,
    scale: u32,
) {
    if ptr.is_null() || text_ptr.is_null() || width < 32 || height < 24 || text_len == 0 {
        return;
    }
    let data = unsafe { std::slice::from_raw_parts_mut(ptr, width * height * 4) };
    let text = unsafe { std::slice::from_raw_parts(text_ptr, text_len) };

    let s = if scale > 0 {
        scale as usize
    } else if width >= 1200 {
        2
    } else {
        1
    };
    let char_w = 6 * s;
    let char_h = 7 * s;
    let pad_x = 8 * s;
    let pad_y = 5 * s;
    let bar_h = (char_h + pad_y * 2).min(height);
    let y0 = if position == 1 { 0 } else { height.saturating_sub(bar_h) };

    // Semi-transparent dark Blender-style stamp bar (65% black)
    for y in y0..(y0 + bar_h).min(height) {
        let row = y * width * 4;
        for x in 0..width {
            let i = row + x * 4;
            data[i] = ((data[i] as u32 * 90) >> 8) as u8;
            data[i + 1] = ((data[i + 1] as u32 * 90) >> 8) as u8;
            data[i + 2] = ((data[i + 2] as u32 * 90) >> 8) as u8;
            data[i + 3] = data[i + 3].max(190);
        }
    }

    let text_y = y0 + pad_y;
    let mut cursor_x = pad_x;
    for &ch in text {
        if cursor_x + char_w > width.saturating_sub(pad_x) {
            break;
        }
        let glyph = glyph_5x7(ch);
        for gy in 0..7 {
            let row_bits = glyph[gy];
            if row_bits == 0 {
                continue;
            }
            for gx in 0..5 {
                if (row_bits & (1 << (4 - gx))) != 0 {
                    for sy in 0..s {
                        let py = text_y + gy * s + sy;
                        if py >= height { continue; }
                        for sx in 0..s {
                            let px = cursor_x + gx * s + sx;
                            if px >= width { continue; }
                            let idx = (py * width + px) * 4;
                            data[idx] = 242;
                            data[idx + 1] = 244;
                            data[idx + 2] = 248;
                            data[idx + 3] = 255;
                        }
                    }
                }
            }
        }
        cursor_x += char_w;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn flip_y_inverts_rows_and_preserves_middle() {
        let (w, h) = (2usize, 3usize);
        let mut buf = vec![0u8; w * h * 4];
        for c in 0..w {
            buf[c * 4] = 255; buf[c * 4 + 3] = 255; // row 0 red
            buf[(w + c) * 4 + 1] = 255; buf[(w + c) * 4 + 3] = 255; // row 1 green
            buf[(2 * w + c) * 4 + 2] = 255; buf[(2 * w + c) * 4 + 3] = 255; // row 2 blue
        }
        flip_y_rgba(buf.as_mut_ptr(), w, h);
        assert_eq!(&buf[0..4], &[0, 0, 255, 255]);
        assert_eq!(&buf[w * 4..w * 4 + 4], &[0, 255, 0, 255]);
        assert_eq!(&buf[2 * w * 4..2 * w * 4 + 4], &[255, 0, 0, 255]);
    }

    #[test]
    fn frame_diff_detects_identical_vs_changed() {
        let a = vec![100u8; 64];
        let b = vec![100u8; 64];
        let c = vec![200u8; 64];
        assert_eq!(compute_frame_diff(a.as_ptr(), b.as_ptr(), a.len()), 0.0);
        let d = compute_frame_diff(a.as_ptr(), c.as_ptr(), a.len());
        assert!((d - 100.0 / 255.0).abs() < 1e-4, "expected ~0.392, got {d}");
    }

    #[test]
    fn metadata_burn_in_draws_bar_and_glyphs() {
        let (w, h) = (160usize, 48usize);
        let mut buf = vec![120u8; w * h * 4];
        let label = b"F:0042 | 00:00:01:12 | CYCLES";
        burn_in_metadata_rgba(buf.as_mut_ptr(), w, h, label.as_ptr(), label.len(), 0, 1);
        // Bottom bar background should be darkened (< 60), text pixels bright (> 230)
        let mut bright_px = 0usize;
        let mut dark_px = 0usize;
        for y in (h - 17)..h {
            for x in 0..w {
                let r = buf[(y * w + x) * 4];
                if r > 230 { bright_px += 1; }
                if r < 60 { dark_px += 1; }
            }
        }
        assert!(bright_px > 50, "expected crisp stamped text pixels, got {bright_px}");
        assert!(dark_px > 500, "expected darkened metadata plate, got {dark_px}");
    }

    #[test]
    fn downscale_box_averages_2x2() {
        let (sw, sh) = (4usize, 4usize);
        let mut src = vec![0u8; sw * sh * 4];
        for p in 0..(sw * sh) {
            src[p * 4] = 200;
            src[p * 4 + 1] = 100;
            src[p * 4 + 2] = 50;
            src[p * 4 + 3] = 255;
        }
        let mut dst = vec![0u8; 2 * 2 * 4];
        downscale_rgba_box(src.as_ptr(), sw, sh, dst.as_mut_ptr(), 2, 2);
        assert_eq!(&dst[0..4], &[200, 100, 50, 255]);
    }

    #[test]
    fn frame_hash_distinguishes_all_rgba_channels() {
        let green = [0u8, 255, 0, 255, 0, 255, 0, 255];
        let blue = [0u8, 0, 255, 255, 0, 0, 255, 255];
        let alpha = [0u8, 0, 255, 128, 0, 0, 255, 255];
        let hg = compute_frame_hash(green.as_ptr(), green.len());
        let hb = compute_frame_hash(blue.as_ptr(), blue.len());
        let ha = compute_frame_hash(alpha.as_ptr(), alpha.len());
        assert_ne!(hg, hb, "G and B channels must affect frame hash");
        assert_ne!(hb, ha, "Alpha channel must affect frame hash");
    }

    #[test]
    fn color_grade_supports_zero_exposure_and_zero_contrast() {
        let mut dark = [150u8, 100, 50, 255];
        apply_color_grade_inplace(dark.as_mut_ptr(), 1, 1, 0.0, 1.0, 1.0, 0.0);
        assert_eq!(dark, [0, 0, 0, 255]);

        let mut flat = [20u8, 240, 100, 255];
        apply_color_grade_inplace(flat.as_mut_ptr(), 1, 1, 1.0, 0.0, 1.0, 0.0);
        assert!((flat[0] as i32 - 128).abs() <= 1 && (flat[1] as i32 - 128).abs() <= 1 && flat[3] == 255);

        // Linear-light exposure: sRGB 100 (~0.1274 lin) * 1.5 = ~0.1912 lin -> ~121 sRGB
        let mut exp_px = [100u8, 100, 100, 255];
        apply_color_grade_inplace(exp_px.as_mut_ptr(), 1, 1, 1.5, 1.0, 1.0, 0.0);
        assert!((119..=123).contains(&exp_px[0]), "expected linear 1.5x exposure ~121, got {}", exp_px[0]);
    }

    #[test]
    fn bt601_grayscale_ramp_has_neutral_uv() {
        let w = 256usize;
        let h = 2usize;
        let mut rgba = vec![0u8; w * h * 4];
        for r in 0..h {
            for x in 0..w {
                let i = (r * w + x) * 4;
                let v = x as u8;
                rgba[i] = v;
                rgba[i + 1] = v;
                rgba[i + 2] = v;
                rgba[i + 3] = 255;
            }
        }
        let mut y = vec![0u8; w * h];
        let mut u = vec![0u8; (w.div_ceil(2)) * (h.div_ceil(2))];
        let mut v = vec![0u8; (w.div_ceil(2)) * (h.div_ceil(2))];
        rgba_to_yuv420p(rgba.as_ptr(), w, h, y.as_mut_ptr(), u.as_mut_ptr(), v.as_mut_ptr());
        assert!(u.iter().all(|&val| val == 128), "BT.601 neutral gray must produce U=128 everywhere");
        assert!(v.iter().all(|&val| val == 128), "BT.601 neutral gray must produce V=128 everywhere");
    }

    #[test]
    fn version_is_3() {
        assert_eq!(vk_version(), 3);
    }

    #[test]
    fn bt709_studio_swing_reference_colors() {
        let cases: [(&str, [u8; 4], u8, u8, u8); 5] = [
            ("Black", [0, 0, 0, 255], 16, 128, 128),
            ("White", [255, 255, 255, 255], 235, 128, 128),
            ("Red", [255, 0, 0, 255], 63, 102, 240),
            // 8-bit integer BT.709 coeff (47, 157, 16) produces Y=172 for (0,255,0) (within 1 LSB of float 173)
            ("Green", [0, 255, 0, 255], 172, 42, 26),
            ("Blue", [0, 0, 255, 255], 32, 240, 118),
        ];

        for (name, px, exp_y, exp_u, exp_v) in cases {
            let (w, h) = (10usize, 4usize);
            let mut rgba = vec![0u8; w * h * 4];
            for chunk in rgba.chunks_exact_mut(4) {
                chunk.copy_from_slice(&px);
            }
            let mut y = vec![0u8; w * h];
            let mut u = vec![0u8; w.div_ceil(2) * h.div_ceil(2)];
            let mut v = vec![0u8; w.div_ceil(2) * h.div_ceil(2)];
            rgba_to_yuv420p_bt709(rgba.as_ptr(), w, h, y.as_mut_ptr(), u.as_mut_ptr(), v.as_mut_ptr());

            assert!(y.iter().all(|&val| val == exp_y), "{name} Y mismatch: got {:?}, expected {exp_y}", y[0]);
            assert!(u.iter().all(|&val| val == exp_u), "{name} U mismatch: got {:?}, expected {exp_u}", u[0]);
            assert!(v.iter().all(|&val| val == exp_v), "{name} V mismatch: got {:?}, expected {exp_v}", v[0]);
            if name == "Green" {
                assert!((y[0] as i32 - 173).abs() <= 1);
            }
        }
    }

    #[test]
    fn bt709_and_bt601_arbitrary_dimensions_and_bounds() {
        let dims = [(1, 1), (2, 2), (3, 3), (5, 7), (10, 6), (17, 11), (32, 18)];
        for &(w, h) in &dims {
            let mut rgba = vec![0u8; w * h * 4];
            for i in 0..(w * h) {
                rgba[i * 4] = ((i * 53 + 17) % 256) as u8;
                rgba[i * 4 + 1] = ((i * 97 + 41) % 256) as u8;
                rgba[i * 4 + 2] = ((i * 193 + 7) % 256) as u8;
                rgba[i * 4 + 3] = 255;
            }
            let half_w = w.div_ceil(2);
            let half_h = h.div_ceil(2);

            let mut y709 = vec![0u8; w * h];
            let mut u709 = vec![0u8; half_w * half_h];
            let mut v709 = vec![0u8; half_w * half_h];
            rgba_to_yuv420p_bt709(
                rgba.as_ptr(),
                w,
                h,
                y709.as_mut_ptr(),
                u709.as_mut_ptr(),
                v709.as_mut_ptr(),
            );
            assert!(y709.iter().all(|&val| (16..=235).contains(&val)), "BT.709 Y out of studio range for {w}x{h}");
            assert!(u709.iter().all(|&val| (16..=240).contains(&val)), "BT.709 U out of studio range for {w}x{h}");
            assert!(v709.iter().all(|&val| (16..=240).contains(&val)), "BT.709 V out of studio range for {w}x{h}");

            let mut y709_scalar = vec![0u8; w * h];
            let mut u709_scalar = vec![0u8; half_w * half_h];
            let mut v709_scalar = vec![0u8; half_w * half_h];
            rgba_to_yuv420p_scalar(
                &rgba,
                w,
                h,
                &mut y709_scalar,
                &mut u709_scalar,
                &mut v709_scalar,
                &BT709_SPEC,
            );
            assert_eq!(y709, y709_scalar);
            assert_eq!(u709, u709_scalar);
            assert_eq!(v709, v709_scalar);

            let mut y601 = vec![0u8; w * h];
            let mut u601 = vec![0u8; half_w * half_h];
            let mut v601 = vec![0u8; half_w * half_h];
            rgba_to_yuv420p(
                rgba.as_ptr(),
                w,
                h,
                y601.as_mut_ptr(),
                u601.as_mut_ptr(),
                v601.as_mut_ptr(),
            );
            let mut y601_scalar = vec![0u8; w * h];
            let mut u601_scalar = vec![0u8; half_w * half_h];
            let mut v601_scalar = vec![0u8; half_w * half_h];
            rgba_to_yuv420p_scalar(
                &rgba,
                w,
                h,
                &mut y601_scalar,
                &mut u601_scalar,
                &mut v601_scalar,
                &BT601_SPEC,
            );
            assert_eq!(y601, y601_scalar);
            assert_eq!(u601, u601_scalar);
            assert_eq!(v601, v601_scalar);
        }
    }
}

//! Two-Level CWBVH8 (BLAS + TLAS) builder, refitter, affine 3x4 inverter,
//! and GPU `instTex` packer (1:1 WGSL parity).
//!
//! Layout constants:
//! - `INST_TEXELS_PER_INSTANCE = 12`, `INST_FLOATS_PER_INSTANCE = 48`, `INST_MAX_PER_ROW = 170`
//!   Texels 0..2: row-major 3x4 inverse transform (`world -> local`)
//!   Texels 3..5: row-major 3x4 forward transform (`local -> world`)
//!   Texel 6: `[bits(blasNodeOffset), bits(flags), bits(matOverrideOrFFFFFFFF), detSign]`
//!   Texel 7: `[tint.r, tint.g, tint.b, 1.0]`
//!   Texels 8..10: row-major 3x4 previous-frame forward transform (motion vectors)
//!   Texel 11: reserved `[0, 0, 0, 0]`

use crate::bvh_cwbvh8::{
    build_bvh2_from_bounds, collapse_bvh2_to_cwbvh8, copy_biased_cwbvh, CWBVH_NODE_U32,
};
use crate::math::V3;
use crate::tangents::compute_mikkt_tri_tangents;
use crate::v3_at;

pub const INST_TEXELS_PER_INSTANCE: usize = 12;
pub const INST_FLOATS_PER_INSTANCE: usize = 48;
pub const INST_MAX_PER_ROW: usize = 170;
pub const TRI_GEOM_F32: usize = 12;
pub const TRI_ATTR_F32: usize = 16; // Compact 64 B/tri (4 x vec4<u32>) for SceneAttrMegaBuf

pub const OCT_ZERO_SENTINEL: u32 = 0x8000_8000;

/// Encodes a 3D unit vector into 32-bit `snorm16x2` octahedral representation (`0x8000_8000` for zero vector).
#[inline]
pub fn pack_oct_snorm16(x: f32, y: f32, z: f32) -> u32 {
    let l1 = x.abs() + y.abs() + z.abs();
    if !(l1 > 1e-12) || !l1.is_finite() {
        return OCT_ZERO_SENTINEL;
    }
    let inv = 1.0 / l1;
    let mut ox = x * inv;
    let mut oy = y * inv;
    if z < 0.0 {
        let nx = (1.0 - oy.abs()) * if ox >= 0.0 { 1.0 } else { -1.0 };
        let ny = (1.0 - ox.abs()) * if oy >= 0.0 { 1.0 } else { -1.0 };
        ox = nx;
        oy = ny;
    }
    let qx = (ox * 32767.0).round().clamp(-32767.0, 32767.0) as i16 as u16 as u32;
    let qy = (oy * 32767.0).round().clamp(-32767.0, 32767.0) as i16 as u16 as u32;
    qx | (qy << 16)
}

/// Decodes a 32-bit `snorm16x2` octahedral vector back to `[x, y, z]`.
#[inline]
pub fn unpack_oct_snorm16(w: u32) -> [f32; 3] {
    if w == OCT_ZERO_SENTINEL {
        return [0.0, 0.0, 0.0];
    }
    let ix = (w & 0xFFFF) as u16 as i16;
    let iy = ((w >> 16) & 0xFFFF) as u16 as i16;
    let ox = (ix as f32 / 32767.0).clamp(-1.0, 1.0);
    let oy = (iy as f32 / 32767.0).clamp(-1.0, 1.0);
    let mut nx = ox;
    let mut ny = oy;
    let nz = 1.0 - ox.abs() - oy.abs();
    if nz < 0.0 {
        let t = -nz;
        nx += if nx >= 0.0 { -t } else { t };
        ny += if ny >= 0.0 { -t } else { t };
    }
    let l = (nx * nx + ny * ny + nz * nz).sqrt();
    if l > 1e-12 {
        [nx / l, ny / l, nz / l]
    } else {
        [0.0, 0.0, 1.0]
    }
}

/// Encodes tangent `[x, y, z]` + `b_sign` into 32 bits (`ox[14:0] | oy[29:15] | bSign[30] | valid[31]`).
#[inline]
pub fn pack_tan_oct15(x: f32, y: f32, z: f32, b_sign: f32, has_tan: bool) -> u32 {
    if !has_tan {
        return 0;
    }
    let l1 = x.abs() + y.abs() + z.abs();
    if !(l1 > 1e-12) || !l1.is_finite() {
        return 0;
    }
    let inv = 1.0 / l1;
    let mut ox = x * inv;
    let mut oy = y * inv;
    if z < 0.0 {
        let nx = (1.0 - oy.abs()) * if ox >= 0.0 { 1.0 } else { -1.0 };
        let ny = (1.0 - ox.abs()) * if oy >= 0.0 { 1.0 } else { -1.0 };
        ox = nx;
        oy = ny;
    }
    let qx = ((ox * 16383.0).round().clamp(-16383.0, 16383.0) as i32 + 16383) as u32;
    let qy = ((oy * 16383.0).round().clamp(-16383.0, 16383.0) as i32 + 16383) as u32;
    let bs = if b_sign >= 0.0 { 1u32 << 30 } else { 0u32 };
    (qx & 0x7FFF) | ((qy & 0x7FFF) << 15) | bs | (1u32 << 31)
}

/// Decodes a 32-bit `pack_tan_oct15` word back into `([tx, ty, tz], b_sign)`.
#[inline]
pub fn unpack_tan_oct15(w: u32) -> ([f32; 3], f32) {
    if (w & (1u32 << 31)) == 0 {
        return ([0.0, 0.0, 0.0], 1.0);
    }
    let ox = (((w & 0x7FFF) as i32 - 16383) as f32 / 16383.0).clamp(-1.0, 1.0);
    let oy = ((((w >> 15) & 0x7FFF) as i32 - 16383) as f32 / 16383.0).clamp(-1.0, 1.0);
    let b_sign = if (w & (1u32 << 30)) != 0 { 1.0 } else { -1.0 };
    let mut nx = ox;
    let mut ny = oy;
    let nz = 1.0 - ox.abs() - oy.abs();
    if nz < 0.0 {
        let t = -nz;
        nx += if nx >= 0.0 { -t } else { t };
        ny += if ny >= 0.0 { -t } else { t };
    }
    let l = (nx * nx + ny * ny + nz * nz).sqrt();
    if l > 1e-12 {
        ([nx / l, ny / l, nz / l], b_sign)
    } else {
        ([0.0, 0.0, 0.0], 1.0)
    }
}

#[inline]
pub fn f32_to_f16(v: f32) -> u16 {
    let bits = v.to_bits();
    let sign = ((bits >> 16) & 0x8000) as u16;
    let exp = ((bits >> 23) & 0xFF) as i32;
    let mant = bits & 0x007F_FFFF;
    if exp == 255 {
        if mant != 0 {
            return sign | 0x7E00 | ((mant >> 13) as u16).max(1);
        }
        return sign | 0x7C00;
    }
    let unbiased = exp - 127 + 15;
    if unbiased >= 31 {
        return sign | 0x7C00;
    }
    if unbiased <= 0 {
        if unbiased < -10 {
            return sign;
        }
        let m = (mant | 0x0080_0000) >> (1 - unbiased + 13);
        return sign | (m as u16);
    }
    let half_m = (mant + 0x0000_1000) >> 13;
    if half_m >= 0x0400 {
        let next_exp = unbiased + 1;
        if next_exp >= 31 {
            return sign | 0x7C00;
        }
        return sign | ((next_exp as u16) << 10);
    }
    sign | ((unbiased as u16) << 10) | (half_m as u16)
}

#[inline]
pub fn f16_to_f32(h: u16) -> f32 {
    let sign = ((h as u32) & 0x8000) << 16;
    let exp = ((h >> 10) & 0x1F) as u32;
    let mant = (h & 0x03FF) as u32;
    if exp == 0 {
        if mant == 0 {
            return f32::from_bits(sign);
        }
        let mut m = mant;
        let mut e = 127 - 14;
        while (m & 0x0400) == 0 {
            m <<= 1;
            e -= 1;
        }
        return f32::from_bits(sign | (e << 23) | ((m & 0x03FF) << 13));
    }
    if exp == 31 {
        return f32::from_bits(sign | 0x7F80_0000 | (mant << 13));
    }
    f32::from_bits(sign | ((exp + 127 - 15) << 23) | (mant << 13))
}

#[inline]
pub fn pack_f16x2(a: f32, b: f32) -> u32 {
    (f32_to_f16(a) as u32) | ((f32_to_f16(b) as u32) << 16)
}

#[inline]
pub fn unpack_f16x2(w: u32) -> [f32; 2] {
    [f16_to_f32((w & 0xFFFF) as u16), f16_to_f32((w >> 16) as u16)]
}

/// Writes one compact 64-byte (`16 x 32-bit` = `4 x vec4`) `TriAttr` record at `out[ab .. ab + 16]`.
#[inline]
#[allow(clippy::too_many_arguments)]
pub fn pack_tri_attr_64b(
    out: &mut [f32],
    ab: usize,
    n0: V3,
    n1: V3,
    n2: V3,
    tan: [f32; 4],
    uv1: [f32; 2],
    uv2: [f32; 2],
    uv1_0: [f32; 2],
    uv1_1: [f32; 2],
    uv1_2: [f32; 2],
    vc0: u32,
    vc1: u32,
    vc2: u32,
    area: f32,
    em_area_pdf: f32,
) {
    let has_tan = (tan[0] * tan[0] + tan[1] * tan[1] + tan[2] * tan[2]) > 1e-6;
    out[ab] = f32::from_bits(pack_oct_snorm16(n0.x, n0.y, n0.z));
    out[ab + 1] = f32::from_bits(pack_oct_snorm16(n1.x, n1.y, n1.z));
    out[ab + 2] = f32::from_bits(pack_oct_snorm16(n2.x, n2.y, n2.z));
    out[ab + 3] = f32::from_bits(pack_tan_oct15(tan[0], tan[1], tan[2], tan[3], has_tan));

    out[ab + 4] = uv1[0];
    out[ab + 5] = uv1[1];
    out[ab + 6] = uv2[0];
    out[ab + 7] = uv2[1];

    out[ab + 8] = f32::from_bits(vc0);
    out[ab + 9] = f32::from_bits(vc1);
    out[ab + 10] = f32::from_bits(vc2);
    out[ab + 11] = em_area_pdf;

    out[ab + 12] = f32::from_bits(pack_f16x2(uv1_0[0], uv1_0[1]));
    out[ab + 13] = f32::from_bits(pack_f16x2(uv1_1[0], uv1_1[1]));
    out[ab + 14] = f32::from_bits(pack_f16x2(uv1_2[0], uv1_2[1]));
    out[ab + 15] = area;
}

#[derive(Clone, Debug)]
pub struct BlasEntry {
    pub key_lo: u64,
    pub key_hi: u64,
    pub tri_count: usize,
    pub cwbvh_nodes: Vec<u32>,
    pub cwbvh_node_count: usize,
    pub bvh2_node_count: usize,
    pub tri_geom: Vec<f32>,
    pub tri_attr: Vec<f32>,
    pub order: Vec<u32>,
    pub local_min: [f32; 3],
    pub local_max: [f32; 3],
}

#[derive(Clone, Debug)]
pub struct InstanceSpec {
    pub blas_idx: usize,
    pub matrix: [f32; 16],
    pub prev_matrix: [f32; 16],
    pub has_prev_matrix: bool,
    pub mat_override: i32,
    pub tint: [f32; 3],
}

#[derive(Clone, Debug)]
pub struct TwoLevelGpuScene {
    pub nodes_u32: Vec<u32>,
    pub total_node_count: usize,
    pub tlas_node_count: usize,
    pub bvh2_node_count: usize,
    pub tri_geom: Vec<f32>,
    pub tri_attr: Vec<f32>,
    pub total_tri_count: usize,
    pub inst_tex: Vec<f32>,
    pub inst_tex_w: usize,
    pub inst_tex_h: usize,
    pub inst_per_row: usize,
    pub instance_count: usize,
    pub root_min: [f32; 3],
    pub root_max: [f32; 3],
    pub blas_node_offsets: Vec<usize>,
    pub blas_tri_offsets: Vec<usize>,
    pub inst_ordered_slots: Vec<i32>,
}

/// Inverts a column-major 4x4 affine matrix `m16` into a row-major 3x4 matrix + determinant.
#[inline]
pub fn invert_affine_4x4_to_3x4(m16: &[f32]) -> Option<([f32; 12], f32)> {
    if m16.len() < 16 {
        return None;
    }
    let a00 = m16[0];
    let a10 = m16[1];
    let a20 = m16[2];
    let a01 = m16[4];
    let a11 = m16[5];
    let a21 = m16[6];
    let a02 = m16[8];
    let a12 = m16[9];
    let a22 = m16[10];
    let tx = m16[12];
    let ty = m16[13];
    let tz = m16[14];

    let c00 = a11 * a22 - a12 * a21;
    let c10 = a02 * a21 - a01 * a22;
    let c20 = a01 * a12 - a02 * a11;
    let c01 = a12 * a20 - a10 * a22;
    let c11 = a00 * a22 - a02 * a20;
    let c21 = a02 * a10 - a00 * a12;
    let c02 = a10 * a21 - a11 * a20;
    let c12 = a01 * a20 - a00 * a21;
    let c22 = a00 * a11 - a01 * a10;

    let det = a00 * c00 + a01 * c01 + a02 * c02;
    if !det.is_finite() || det.abs() < 1e-18 {
        return None;
    }
    let inv = 1.0 / det;
    let i00 = c00 * inv;
    let i01 = c10 * inv;
    let i02 = c20 * inv;
    let i10 = c01 * inv;
    let i11 = c11 * inv;
    let i12 = c21 * inv;
    let i20 = c02 * inv;
    let i21 = c12 * inv;
    let i22 = c22 * inv;

    let out = [
        i00,
        i01,
        i02,
        -(i00 * tx + i01 * ty + i02 * tz),
        i10,
        i11,
        i12,
        -(i10 * tx + i11 * ty + i12 * tz),
        i20,
        i21,
        i22,
        -(i20 * tx + i21 * ty + i22 * tz),
    ];
    Some((out, det))
}

#[inline]
fn accumulate_arvo_aabb(
    lmin: [f32; 3],
    lmax: [f32; 3],
    m16: &[f32],
    cur_min: [f32; 3],
    cur_max: [f32; 3],
    reset: bool,
) -> ([f32; 3], [f32; 3]) {
    let mut xmin = m16[12];
    let mut ymin = m16[13];
    let mut zmin = m16[14];
    let mut xmax = xmin;
    let mut ymax = ymin;
    let mut zmax = zmin;

    for col in 0..3 {
        let lo = lmin[col];
        let hi = lmax[col];
        let cb = col * 4;
        let a0 = m16[cb] * lo;
        let b0 = m16[cb] * hi;
        if a0 < b0 {
            xmin += a0;
            xmax += b0;
        } else {
            xmin += b0;
            xmax += a0;
        }
        let a1 = m16[cb + 1] * lo;
        let b1 = m16[cb + 1] * hi;
        if a1 < b1 {
            ymin += a1;
            ymax += b1;
        } else {
            ymin += b1;
            ymax += a1;
        }
        let a2 = m16[cb + 2] * lo;
        let b2 = m16[cb + 2] * hi;
        if a2 < b2 {
            zmin += a2;
            zmax += b2;
        } else {
            zmin += b2;
            zmax += a2;
        }
    }

    if reset {
        ([xmin, ymin, zmin], [xmax, ymax, zmax])
    } else {
        (
            [cur_min[0].min(xmin), cur_min[1].min(ymin), cur_min[2].min(zmin)],
            [cur_max[0].max(xmax), cur_max[1].max(ymax), cur_max[2].max(zmax)],
        )
    }
}

/// Transforms a local BLAS AABB using column-major 4x4 `m16`, optionally unioning `[t - shutter, t]` pose.
#[inline]
pub fn transform_aabb(
    lmin: [f32; 3],
    lmax: [f32; 3],
    m16: &[f32],
    prev_m16: Option<&[f32]>,
    shutter: f32,
) -> ([f32; 3], [f32; 3]) {
    let (mut wmin, mut wmax) = accumulate_arvo_aabb(lmin, lmax, m16, [0.0; 3], [0.0; 3], true);
    if let Some(pm) = prev_m16 {
        if shutter > 1e-4 && pm.len() >= 16 {
            let s = shutter.clamp(0.0, 1.0);
            let mut lerp_m = [0.0f32; 16];
            for i in 0..16 {
                lerp_m[i] = m16[i] + (pm[i] - m16[i]) * s;
            }
            (wmin, wmax) = accumulate_arvo_aabb(lmin, lmax, &lerp_m, wmin, wmax, false);
        }
    }
    (wmin, wmax)
}

#[inline]
fn matrix_changed(a: &[f32], b: &[f32]) -> bool {
    for i in 0..15 {
        if (i & 3) == 3 {
            continue;
        }
        if (a[i] - b[i]).abs() > 1e-6 {
            return true;
        }
    }
    false
}

/// Builds a local-space BLAS (`CWBVH8` + GPU `TriGeom` 12f + `TriAttr` 28f) with smooth MikkTSpace tangents.
pub fn build_blas_entry(
    key_lo: u64,
    key_hi: u64,
    pos: &[f32],
    nrm: &[f32],
    uvs: &[f32],
    uv1s: &[f32],
    vcols: &[u32],
    mat_ids: &[u32],
    tangents_opt: Option<&[f32]>,
    ntri: usize,
) -> BlasEntry {
    build_blas_entry_with_prev(
        key_lo,
        key_hi,
        pos,
        None,
        nrm,
        uvs,
        uv1s,
        vcols,
        mat_ids,
        tangents_opt,
        ntri,
    )
    .0
}

/// Builds a local/world `BlasEntry`, optionally taking previous-frame vertex positions
/// `(prev_pos, shutter)` to build motion-union BVH bounds and emit `prev_tris_f32` in the
/// exact same `bvh2.order` as `tri_geom`.
pub fn build_blas_entry_with_prev(
    key_lo: u64,
    key_hi: u64,
    pos: &[f32],
    prev_pos_opt: Option<(&[f32], f32)>,
    nrm: &[f32],
    uvs: &[f32],
    uv1s: &[f32],
    vcols: &[u32],
    mat_ids: &[u32],
    tangents_opt: Option<&[f32]>,
    ntri: usize,
) -> (BlasEntry, Vec<f32>) {
    if ntri == 0 || pos.len() < ntri * 9 {
        return (
            BlasEntry {
                key_lo,
                key_hi,
                tri_count: 0,
                cwbvh_nodes: Vec::new(),
                cwbvh_node_count: 0,
                bvh2_node_count: 0,
                tri_geom: Vec::new(),
                tri_attr: Vec::new(),
                order: Vec::new(),
                local_min: [0.0; 3],
                local_max: [0.0; 3],
            },
            Vec::new(),
        );
    }

    let valid_prev = prev_pos_opt.filter(|(pp, _)| pp.len() >= ntri * 9);
    let expand_prev = valid_prev.map_or(false, |(_, sh)| sh > 0.0);

    let mut bmin = Vec::with_capacity(ntri * 3);
    let mut bmax = Vec::with_capacity(ntri * 3);
    for t in 0..ntri {
        let b = t * 9;
        let x0 = pos[b];
        let y0 = pos[b + 1];
        let z0 = pos[b + 2];
        let x1 = pos[b + 3];
        let y1 = pos[b + 4];
        let z1 = pos[b + 5];
        let x2 = pos[b + 6];
        let y2 = pos[b + 7];
        let z2 = pos[b + 8];
        let mut mn_x = x0.min(x1).min(x2);
        let mut mn_y = y0.min(y1).min(y2);
        let mut mn_z = z0.min(z1).min(z2);
        let mut mx_x = x0.max(x1).max(x2);
        let mut mx_y = y0.max(y1).max(y2);
        let mut mx_z = z0.max(z1).max(z2);
        if expand_prev {
            if let Some((pp, _)) = valid_prev {
                let px0 = pp[b];
                let py0 = pp[b + 1];
                let pz0 = pp[b + 2];
                let px1 = pp[b + 3];
                let py1 = pp[b + 4];
                let pz1 = pp[b + 5];
                let px2 = pp[b + 6];
                let py2 = pp[b + 7];
                let pz2 = pp[b + 8];
                mn_x = mn_x.min(px0).min(px1).min(px2);
                mn_y = mn_y.min(py0).min(py1).min(py2);
                mn_z = mn_z.min(pz0).min(pz1).min(pz2);
                mx_x = mx_x.max(px0).max(px1).max(px2);
                mx_y = mx_y.max(py0).max(py1).max(py2);
                mx_z = mx_z.max(pz0).max(pz1).max(pz2);
            }
        }
        bmin.push(mn_x);
        bmin.push(mn_y);
        bmin.push(mn_z);
        bmax.push(mx_x);
        bmax.push(mx_y);
        bmax.push(mx_z);
    }

    let bvh2 = build_bvh2_from_bounds(&bmin, &bmax, ntri, 4);
    let cwbvh = collapse_bvh2_to_cwbvh8(&bvh2.nodes_f32, bvh2.node_count);

    let has_nrm = nrm.len() >= ntri * 9;
    let has_uv = uvs.len() >= ntri * 6;
    let has_uv1 = uv1s.len() >= ntri * 6;
    let has_vc = vcols.len() >= ntri * 3;
    let has_custom_tan = tangents_opt.map_or(false, |t| t.len() >= ntri * 4);

    let computed_tan = if !has_custom_tan && has_uv {
        compute_mikkt_tri_tangents(pos, nrm, uvs, ntri)
    } else {
        Vec::new()
    };

    let mut tri_geom = vec![0.0f32; ntri * TRI_GEOM_F32];
    let mut prev_geom = if valid_prev.is_some() {
        vec![0.0f32; ntri * TRI_GEOM_F32]
    } else {
        Vec::new()
    };
    let mut tri_attr = vec![0.0f32; ntri * TRI_ATTR_F32];

    for (i, &orig) in bvh2.order.iter().enumerate() {
        let ot = orig as usize;
        let pb = ot * 9;
        let p0 = v3_at(pos, pb);
        let p1 = v3_at(pos, pb + 3);
        let p2 = v3_at(pos, pb + 6);
        let e1 = p1 - p0;
        let e2 = p2 - p0;
        let ng = e1.cross(e2);
        let area = 0.5 * ng.len();

        let mat = mat_ids.get(ot).copied().unwrap_or(0);
        let uv0 = if has_uv { [uvs[ot * 6], uvs[ot * 6 + 1]] } else { [0.0, 0.0] };
        let uv1 = if has_uv { [uvs[ot * 6 + 2], uvs[ot * 6 + 3]] } else { [0.0, 0.0] };
        let uv2 = if has_uv { [uvs[ot * 6 + 4], uvs[ot * 6 + 5]] } else { [0.0, 0.0] };

        let gb = i * TRI_GEOM_F32;
        tri_geom[gb] = p0.x;
        tri_geom[gb + 1] = p0.y;
        tri_geom[gb + 2] = p0.z;
        tri_geom[gb + 3] = f32::from_bits(mat);
        tri_geom[gb + 4] = e1.x;
        tri_geom[gb + 5] = e1.y;
        tri_geom[gb + 6] = e1.z;
        tri_geom[gb + 7] = uv0[0];
        tri_geom[gb + 8] = e2.x;
        tri_geom[gb + 9] = e2.y;
        tri_geom[gb + 10] = e2.z;
        tri_geom[gb + 11] = uv0[1];

        if let Some((pp, _)) = valid_prev {
            let pp0 = v3_at(pp, pb);
            let pe1 = v3_at(pp, pb + 3) - pp0;
            let pe2 = v3_at(pp, pb + 6) - pp0;
            prev_geom[gb] = pp0.x;
            prev_geom[gb + 1] = pp0.y;
            prev_geom[gb + 2] = pp0.z;
            prev_geom[gb + 3] = f32::from_bits(mat);
            prev_geom[gb + 4] = pe1.x;
            prev_geom[gb + 5] = pe1.y;
            prev_geom[gb + 6] = pe1.z;
            prev_geom[gb + 7] = uv0[0];
            prev_geom[gb + 8] = pe2.x;
            prev_geom[gb + 9] = pe2.y;
            prev_geom[gb + 10] = pe2.z;
            prev_geom[gb + 11] = uv0[1];
        }

        let n0 = if has_nrm { v3_at(nrm, pb) } else { V3::ZERO };
        let n1 = if has_nrm { v3_at(nrm, pb + 3) } else { V3::ZERO };
        let n2 = if has_nrm { v3_at(nrm, pb + 6) } else { V3::ZERO };

        let [tx, ty, tz, b_sign] = if let Some(ct) = tangents_opt.filter(|_| has_custom_tan) {
            let tb = ot * 4;
            [ct[tb], ct[tb + 1], ct[tb + 2], ct[tb + 3]]
        } else if !computed_tan.is_empty() {
            computed_tan[ot]
        } else {
            [0.0, 0.0, 0.0, 1.0]
        };

        let (vc0, vc1, vc2) = if has_vc {
            (vcols[ot * 3], vcols[ot * 3 + 1], vcols[ot * 3 + 2])
        } else {
            (0xFFFF_FFFF, 0xFFFF_FFFF, 0xFFFF_FFFF)
        };

        let ab = i * TRI_ATTR_F32;
        let (u1_0, u1_1, u1_2) = if has_uv1 {
            let u1b = ot * 6;
            (
                [uv1s[u1b], uv1s[u1b + 1]],
                [uv1s[u1b + 2], uv1s[u1b + 3]],
                [uv1s[u1b + 4], uv1s[u1b + 5]],
            )
        } else {
            (uv0, uv1, uv2)
        };
        pack_tri_attr_64b(
            &mut tri_attr,
            ab,
            n0,
            n1,
            n2,
            [tx, ty, tz, b_sign],
            uv1,
            uv2,
            u1_0,
            u1_1,
            u1_2,
            vc0,
            vc1,
            vc2,
            area,
            0.0,
        );
    }

    (
        BlasEntry {
            key_lo,
            key_hi,
            tri_count: ntri,
            cwbvh_nodes: cwbvh.nodes_u32,
            cwbvh_node_count: cwbvh.node_count,
            bvh2_node_count: bvh2.node_count,
            tri_geom,
            tri_attr,
            order: bvh2.order,
            local_min: bvh2.root_min,
            local_max: bvh2.root_max,
        },
        prev_geom,
    )
}

/// Packs one instance slot in `instTex` (`row-major inv3x4 + fwd3x4 + metadata + tint + prev3x4`).
fn write_instance_texels(
    inst_tex: &mut [f32],
    orig_idx: usize,
    spec: &InstanceSpec,
    blas_node_off: usize,
    is_identity_world: bool,
) {
    let ib = orig_idx * INST_FLOATS_PER_INSTANCE;
    let m = &spec.matrix;

    if is_identity_world {
        inst_tex[ib] = 1.0;
        inst_tex[ib + 5] = 1.0;
        inst_tex[ib + 10] = 1.0;
        inst_tex[ib + 12] = 1.0;
        inst_tex[ib + 17] = 1.0;
        inst_tex[ib + 22] = 1.0;
        inst_tex[ib + 27] = 1.0;
    } else {
        if let Some((inv, det)) = invert_affine_4x4_to_3x4(m) {
            inst_tex[ib..ib + 12].copy_from_slice(&inv);
            inst_tex[ib + 27] = if det < 0.0 { -1.0 } else { 1.0 };
        } else {
            inst_tex[ib..ib + 12].fill(0.0);
            inst_tex[ib + 27] = 1.0;
        }
        // Row-major forward 3x4 from column-major m[16]
        inst_tex[ib + 12] = m[0];
        inst_tex[ib + 13] = m[4];
        inst_tex[ib + 14] = m[8];
        inst_tex[ib + 15] = m[12];
        inst_tex[ib + 16] = m[1];
        inst_tex[ib + 17] = m[5];
        inst_tex[ib + 18] = m[9];
        inst_tex[ib + 19] = m[13];
        inst_tex[ib + 20] = m[2];
        inst_tex[ib + 21] = m[6];
        inst_tex[ib + 22] = m[10];
        inst_tex[ib + 23] = m[14];
    }

    let has_prev = !is_identity_world && spec.has_prev_matrix && matrix_changed(m, &spec.prev_matrix);
    let flags: u32 = (if is_identity_world { 1 } else { 0 }) | (if has_prev { 2 } else { 0 });
    inst_tex[ib + 24] = f32::from_bits(blas_node_off as u32);
    inst_tex[ib + 25] = f32::from_bits(flags);
    let mat_ov_u32 = if !is_identity_world && spec.mat_override >= 0 {
        spec.mat_override as u32
    } else {
        0xFFFF_FFFF
    };
    inst_tex[ib + 26] = f32::from_bits(mat_ov_u32);

    inst_tex[ib + 28] = spec.tint[0];
    inst_tex[ib + 29] = spec.tint[1];
    inst_tex[ib + 30] = spec.tint[2];
    inst_tex[ib + 31] = 0.0;

    let pm = if has_prev { &spec.prev_matrix } else { m };
    if is_identity_world {
        inst_tex[ib + 32] = 1.0;
        inst_tex[ib + 37] = 1.0;
        inst_tex[ib + 42] = 1.0;
    } else {
        inst_tex[ib + 32] = pm[0];
        inst_tex[ib + 33] = pm[4];
        inst_tex[ib + 34] = pm[8];
        inst_tex[ib + 35] = pm[12];
        inst_tex[ib + 36] = pm[1];
        inst_tex[ib + 37] = pm[5];
        inst_tex[ib + 38] = pm[9];
        inst_tex[ib + 39] = pm[13];
        inst_tex[ib + 40] = pm[2];
        inst_tex[ib + 41] = pm[6];
        inst_tex[ib + 42] = pm[10];
        inst_tex[ib + 43] = pm[14];
    }
}

/// Assembles unified TLAS + BLAS CWBVH8 GPU scene from optional world BLAS (`world_blas`)
/// and instanced BLASes (`blas_list` + `instances`).
pub fn assemble_two_level_gpu(
    world_blas: Option<&BlasEntry>,
    blas_list: &[BlasEntry],
    instances: &[InstanceSpec],
    shutter: f32,
) -> TwoLevelGpuScene {
    let has_world = world_blas.map_or(false, |w| w.tri_count > 0 && w.cwbvh_node_count > 0);
    let mut active_specs: Vec<(usize, &InstanceSpec, ([f32; 12], f32), [f32; 3], [f32; 3])> =
        Vec::with_capacity(instances.len());
    let mut blas_used = vec![false; blas_list.len()];
    let mut inst_ordered_slots = vec![-1i32; instances.len()];

    for (orig_inst_idx, spec) in instances.iter().enumerate() {
        let Some(blas) = blas_list.get(spec.blas_idx) else { continue };
        if blas.tri_count == 0 || blas.cwbvh_node_count == 0 {
            continue;
        }
        let Some(inv_res) = invert_affine_4x4_to_3x4(&spec.matrix) else { continue };
        let prev = if spec.has_prev_matrix { Some(spec.prev_matrix.as_slice()) } else { None };
        let (wmin, wmax) = transform_aabb(blas.local_min, blas.local_max, &spec.matrix, prev, shutter);
        blas_used[spec.blas_idx] = true;
        active_specs.push((orig_inst_idx, spec, inv_res, wmin, wmax));
    }

    let inst_base = if has_world { 1usize } else { 0usize };
    let total_inst_count = active_specs.len() + inst_base;

    if total_inst_count == 0 {
        return TwoLevelGpuScene {
            nodes_u32: vec![0; CWBVH_NODE_U32],
            total_node_count: 1,
            tlas_node_count: 0,
            bvh2_node_count: 0,
            tri_geom: vec![0.0; TRI_GEOM_F32],
            tri_attr: vec![0.0; TRI_ATTR_F32],
            total_tri_count: 0,
            inst_tex: vec![0.0; INST_FLOATS_PER_INSTANCE],
            inst_tex_w: INST_TEXELS_PER_INSTANCE,
            inst_tex_h: 1,
            inst_per_row: 1,
            instance_count: 0,
            root_min: [0.0; 3],
            root_max: [0.0; 3],
            blas_node_offsets: vec![0; blas_list.len()],
            blas_tri_offsets: vec![0; blas_list.len()],
            inst_ordered_slots,
        };
    }

    let inst_tex_w = total_inst_count.min(INST_MAX_PER_ROW) * INST_TEXELS_PER_INSTANCE;
    let inst_tex_h = (total_inst_count + INST_MAX_PER_ROW - 1) / INST_MAX_PER_ROW;
    let mut inst_tex = vec![0.0f32; inst_tex_w * inst_tex_h * 4];
    let mut tlas_min = vec![0.0f32; total_inst_count * 3];
    let mut tlas_max = vec![0.0f32; total_inst_count * 3];

    if let Some(wb) = world_blas.filter(|_| has_world) {
        tlas_min[0] = wb.local_min[0];
        tlas_min[1] = wb.local_min[1];
        tlas_min[2] = wb.local_min[2];
        tlas_max[0] = wb.local_max[0];
        tlas_max[1] = wb.local_max[1];
        tlas_max[2] = wb.local_max[2];
    }

    for (i, (_orig_i, _spec, _inv_res, wmin, wmax)) in active_specs.iter().enumerate() {
        let d = (inst_base + i) * 3;
        tlas_min[d..d + 3].copy_from_slice(wmin);
        tlas_max[d..d + 3].copy_from_slice(wmax);
    }

    // Build TLAS BVH2 (max_leaf=2) + CWBVH8 + reorder `instTex` by TLAS order
    let tlas_bvh2 = build_bvh2_from_bounds(&tlas_min, &tlas_max, total_inst_count, 2);
    let tlas_cw = collapse_bvh2_to_cwbvh8(&tlas_bvh2.nodes_f32, tlas_bvh2.node_count);

    let mut blas_node_offsets = vec![0usize; blas_list.len()];
    let mut blas_tri_offsets = vec![0usize; blas_list.len()];
    let mut node_cursor = tlas_cw.node_count;
    let mut tri_cursor = 0usize;

    let world_node_off = node_cursor;
    let world_tri_off = tri_cursor;
    if let Some(wb) = world_blas.filter(|_| has_world) {
        node_cursor += wb.cwbvh_node_count;
        tri_cursor += wb.tri_count;
    }

    for (bi, blas) in blas_list.iter().enumerate() {
        if !blas_used[bi] {
            continue;
        }
        blas_node_offsets[bi] = node_cursor;
        blas_tri_offsets[bi] = tri_cursor;
        node_cursor += blas.cwbvh_node_count;
        tri_cursor += blas.tri_count;
    }

    let total_node_count = node_cursor;
    let total_tri_count = tri_cursor;

    let mut nodes_u32 = vec![0u32; total_node_count * CWBVH_NODE_U32];
    copy_biased_cwbvh(&tlas_cw.nodes_u32, tlas_cw.node_count, &mut nodes_u32, 0, 0);

    let mut tri_geom = vec![0.0f32; total_tri_count * TRI_GEOM_F32];
    let mut tri_attr = vec![0.0f32; total_tri_count * TRI_ATTR_F32];

    if let Some(wb) = world_blas.filter(|_| has_world) {
        copy_biased_cwbvh(&wb.cwbvh_nodes, wb.cwbvh_node_count, &mut nodes_u32, world_node_off, world_tri_off);
        tri_geom[world_tri_off * TRI_GEOM_F32..(world_tri_off + wb.tri_count) * TRI_GEOM_F32]
            .copy_from_slice(&wb.tri_geom);
        tri_attr[world_tri_off * TRI_ATTR_F32..(world_tri_off + wb.tri_count) * TRI_ATTR_F32]
            .copy_from_slice(&wb.tri_attr);
    }

    let mut used_bvh2_sum = 0usize;
    for (bi, blas) in blas_list.iter().enumerate() {
        if !blas_used[bi] {
            continue;
        }
        used_bvh2_sum += blas.bvh2_node_count;
        copy_biased_cwbvh(
            &blas.cwbvh_nodes,
            blas.cwbvh_node_count,
            &mut nodes_u32,
            blas_node_offsets[bi],
            blas_tri_offsets[bi],
        );
        let g0 = blas_tri_offsets[bi] * TRI_GEOM_F32;
        let a0 = blas_tri_offsets[bi] * TRI_ATTR_F32;
        tri_geom[g0..g0 + blas.tri_count * TRI_GEOM_F32].copy_from_slice(&blas.tri_geom);
        tri_attr[a0..a0 + blas.tri_count * TRI_ATTR_F32].copy_from_slice(&blas.tri_attr);
    }

    let id_spec = InstanceSpec {
        blas_idx: 0,
        matrix: [
            1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 1.0,
        ],
        prev_matrix: [
            1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 1.0,
        ],
        has_prev_matrix: false,
        mat_override: -1,
        tint: [1.0, 1.0, 1.0],
    };

    for (ordered_slot, &orig) in tlas_bvh2.order.iter().enumerate() {
        let orig_i = orig as usize;
        if has_world && orig_i == 0 {
            write_instance_texels(&mut inst_tex, ordered_slot, &id_spec, world_node_off, true);
        } else {
            let (orig_inst_idx, spec, _, _, _) = active_specs[orig_i - inst_base];
            inst_ordered_slots[orig_inst_idx] = ordered_slot as i32;
            write_instance_texels(
                &mut inst_tex,
                ordered_slot,
                spec,
                blas_node_offsets[spec.blas_idx],
                false,
            );
        }
    }

    let bvh2_node_count = tlas_bvh2.node_count
        + world_blas.filter(|_| has_world).map_or(0, |w| w.bvh2_node_count)
        + used_bvh2_sum;

    TwoLevelGpuScene {
        nodes_u32,
        total_node_count,
        tlas_node_count: tlas_cw.node_count,
        bvh2_node_count,
        tri_geom,
        tri_attr,
        total_tri_count,
        inst_tex,
        inst_tex_w,
        inst_tex_h,
        inst_per_row: INST_MAX_PER_ROW,
        instance_count: total_inst_count,
        root_min: tlas_cw.root_min,
        root_max: tlas_cw.root_max,
        blas_node_offsets,
        blas_tri_offsets,
        inst_ordered_slots,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn invert_affine_handles_mirrored_and_singular() {
        // Mirrored negative-scale X + translation
        let m = [
            -2.0, 0.0, 0.0, 0.0,
            0.0, 1.0, 0.0, 0.0,
            0.0, 0.0, 3.0, 0.0,
            4.0, -5.0, 6.0, 1.0,
        ];
        let (inv, det) = invert_affine_4x4_to_3x4(&m).expect("mirrored valid");
        assert!((det + 6.0).abs() < 1e-5);
        assert!((inv[0] + 0.5).abs() < 1e-5);
        assert!((inv[3] - 2.0).abs() < 1e-5);
        assert!((inv[7] - 5.0).abs() < 1e-5);
        assert!((inv[11] + 2.0).abs() < 1e-5);

        let singular = [0.0f32; 16];
        assert!(invert_affine_4x4_to_3x4(&singular).is_none());
    }

    #[test]
    fn two_level_tlas_instancing_preserves_offsets_and_memory_budget() {
        // 1 BLAS with 2 triangles, instanced 4 times
        let pos = [
            0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 1.0, 0.0,
            0.0, 1.0, 0.0, 1.0, 0.0, 0.0, 1.0, 1.0, 0.0,
        ];
        let nrm = [0.0, 0.0, 1.0].repeat(6);
        let uvs = [0.0, 0.0, 1.0, 0.0, 0.0, 1.0, 0.0, 1.0, 1.0, 0.0, 1.0, 1.0];
        let mat_ids = [0u32, 0u32];
        let blas = build_blas_entry(1, 0, &pos, &nrm, &uvs, &[], &[], &mat_ids, None, 2);
        assert_eq!(blas.tri_count, 2);

        let mut instances = Vec::new();
        for k in 0..4 {
            let x = (k as f32) * 3.0;
            let mat = [
                1.0, 0.0, 0.0, 0.0,
                0.0, 1.0, 0.0, 0.0,
                0.0, 0.0, 1.0, 0.0,
                x, 0.0, 0.0, 1.0,
            ];
            instances.push(InstanceSpec {
                blas_idx: 0,
                matrix: mat,
                prev_matrix: mat,
                has_prev_matrix: false,
                mat_override: if k == 2 { 1 } else { -1 },
                tint: [1.0, 1.0, 1.0],
            });
        }

        let gpu = assemble_two_level_gpu(None, &[blas], &instances, 0.0);
        assert_eq!(gpu.instance_count, 4);
        assert_eq!(gpu.total_tri_count, 2);
        assert_eq!(gpu.inst_tex_w, 4 * INST_TEXELS_PER_INSTANCE);
        assert_eq!(gpu.inst_tex_h, 1);
        assert!((gpu.root_max[0] - 10.0).abs() < 1e-4);

        // Singular instances are skipped cleanly (zero ghost BLAS copy)
        let singular_m = [0.0f32; 16];
        let sing_inst = [InstanceSpec {
            blas_idx: 0,
            matrix: singular_m,
            prev_matrix: singular_m,
            has_prev_matrix: false,
            mat_override: -1,
            tint: [1.0, 1.0, 1.0],
        }];
        let blas2 = build_blas_entry(2, 0, &pos, &nrm, &uvs, &[], &[], &mat_ids, None, 2);
        let sing_gpu = assemble_two_level_gpu(None, &[blas2], &sing_inst, 0.0);
        assert_eq!(sing_gpu.instance_count, 0);
        assert_eq!(sing_gpu.total_tri_count, 0);
        assert_eq!(sing_gpu.tlas_node_count, 0);
    }

    #[test]
    fn tlas_uv1_falls_back_to_uv0_when_absent_and_tan_roundtrips() {
        let pos = [0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 1.0, 0.0];
        let nrm = [0.0, 0.0, 1.0].repeat(3);
        let uvs = [0.1, 0.2, 0.7, 0.25, 0.15, 0.85];
        let mat_ids = [0u32];
        let blas = build_blas_entry(99, 0, &pos, &nrm, &uvs, &[], &[], &mat_ids, None, 1);
        assert_eq!(blas.tri_count, 1);
        let u1_0 = unpack_f16x2(blas.tri_attr[12].to_bits());
        let u1_1 = unpack_f16x2(blas.tri_attr[13].to_bits());
        let u1_2 = unpack_f16x2(blas.tri_attr[14].to_bits());
        assert!((u1_0[0] - 0.1).abs() < 2e-3 && (u1_0[1] - 0.2).abs() < 2e-3);
        assert!((u1_1[0] - 0.7).abs() < 2e-3 && (u1_1[1] - 0.25).abs() < 2e-3);
        assert!((u1_2[0] - 0.15).abs() < 2e-3 && (u1_2[1] - 0.85).abs() < 2e-3);

        let (tan, bs) = unpack_tan_oct15(blas.tri_attr[3].to_bits());
        assert!((tan[0] * tan[0] + tan[1] * tan[1] + tan[2] * tan[2] - 1.0).abs() < 1e-3);
        assert_eq!(bs.abs(), 1.0);
    }
}

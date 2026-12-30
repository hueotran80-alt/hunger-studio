//! Unified Scene ABI & Pinned Linear Memory Staging for WebGPU Cycles X + Rust CPU.
//!
//! Replaces JS-side `tlas-builder.js`, `cwbvh-builder.js`, `light-bvh.js`, and
//! per-triangle loops in `rust-scene-pack.js`:
//! - `rk_abi_pin(min_bytes)` reserves staging capacity up front to prevent mid-frame
//!   `WebAssembly.Memory` growth/detachment during GPU `writeBuffer` uploads.
//! - Bulk raw `BufferAttribute` copy (`rk_abi_scratch_*_ptr`) + Rust `simd128` expansion,
//!   transform, `det < 0` winding flip, MikkTSpace tangents, BLAS caching, CWBVH8, TLAS,
//!   12-bin SAOH Light BVH, and `emAreaPdf` backfill — all in linear WASM memory.

#[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
use core::arch::wasm32::*;

use crate::bvh::{Bvh, TriAttr, TriGeom};
use crate::light_bvh::{build_scene_light_bvh_texture, LIGHT_STRIDE};
use crate::math::v3;
use crate::tlas::{
    assemble_two_level_gpu, build_blas_entry, build_blas_entry_with_prev, invert_affine_4x4_to_3x4,
    pack_tri_attr_64b, transform_aabb, unpack_f16x2, unpack_oct_snorm16, unpack_tan_oct15,
    BlasEntry, InstanceSpec, INST_FLOATS_PER_INSTANCE, INST_MAX_PER_ROW, INST_TEXELS_PER_INSTANCE,
    TRI_ATTR_F32, TRI_GEOM_F32,
};
use crate::{
    compute_tangent, parse_lights, parse_materials, CpuBlas, CpuInstance, CpuTlas, Material, Scene,
    MAT_STRIDE, SCENE,
};

pub struct AbiState {
    // Scratch raw attribute buffers populated via TypedArray.set() from Three.js
    pub scratch_pos: Vec<f32>,
    pub scratch_nrm: Vec<f32>,
    pub scratch_uv: Vec<f32>,
    pub scratch_uv1: Vec<f32>,
    pub scratch_col: Vec<f32>,
    pub scratch_tan: Vec<f32>,
    pub scratch_idx: Vec<u32>,
    pub scratch_mat: Vec<f32>,

    // Accumulated non-instanced world triangles
    pub world_pos: Vec<f32>,
    pub world_nrm: Vec<f32>,
    pub world_uv: Vec<f32>,
    pub world_uv1: Vec<f32>,
    pub world_vcol: Vec<u32>,
    pub world_mat_ids: Vec<u32>,
    pub prev_world_pos: Vec<f32>,
    pub world_sig: u64,
    pub prev_world_sig: u64,

    // Persistent BLAS cache (keyed by geometry/material hash pair)
    pub blas_cache: Vec<BlasEntry>,
    pub instances: Vec<InstanceSpec>,

    // Materials & lights
    pub mats_raw: Vec<f32>,
    pub nmat: usize,
    pub lights_raw: Vec<f32>,
    pub nlight: usize,

    // Final unified GPU buffers (zero-copy read via WASM linear memory view)
    pub gpu_nodes_u32: Vec<u32>,
    pub gpu_geom_f32: Vec<f32>,
    pub gpu_attr_f32: Vec<f32>,
    pub inst_tex_f32: Vec<f32>,
    pub light_bvh_f32: Vec<f32>,
    pub em_tri_indices: Vec<u32>,
    pub prev_tris_f32: Vec<f32>,
    pub has_prev_tris: bool,

    // Metadata & summary (`[0..16]`)
    pub summary_f32: [f32; 16],
    pub root_min: [f32; 3],
    pub root_max: [f32; 3],
    pub gpu_node_count: usize,
    pub tlas_node_count: usize,
    pub bvh2_node_count: usize,
    pub gpu_tri_count: usize,
    pub world_tri_count: usize,
    pub inst_tex_w: usize,
    pub inst_tex_h: usize,
    pub inst_per_row: usize,
    pub instance_count: usize,
    pub has_tlas: bool,
    pub light_bvh_w: usize,
    pub light_bvh_h: usize,
    pub em_count: usize,
    pub last_error: i32,
}

impl AbiState {
    fn new() -> Self {
        Self {
            scratch_pos: Vec::new(),
            scratch_nrm: Vec::new(),
            scratch_uv: Vec::new(),
            scratch_uv1: Vec::new(),
            scratch_col: Vec::new(),
            scratch_tan: Vec::new(),
            scratch_idx: Vec::new(),
            scratch_mat: Vec::new(),
            world_pos: Vec::new(),
            world_nrm: Vec::new(),
            world_uv: Vec::new(),
            world_uv1: Vec::new(),
            world_vcol: Vec::new(),
            world_mat_ids: Vec::new(),
            prev_world_pos: Vec::new(),
            world_sig: 0,
            prev_world_sig: 0,
            blas_cache: Vec::new(),
            instances: Vec::new(),
            mats_raw: Vec::new(),
            nmat: 0,
            lights_raw: Vec::new(),
            nlight: 0,
            gpu_nodes_u32: Vec::new(),
            gpu_geom_f32: Vec::new(),
            gpu_attr_f32: Vec::new(),
            inst_tex_f32: vec![0.0; INST_FLOATS_PER_INSTANCE],
            light_bvh_f32: Vec::new(),
            em_tri_indices: Vec::new(),
            prev_tris_f32: Vec::new(),
            has_prev_tris: false,
            summary_f32: [0.0; 16],
            root_min: [0.0; 3],
            root_max: [0.0; 3],
            gpu_node_count: 0,
            tlas_node_count: 0,
            bvh2_node_count: 0,
            gpu_tri_count: 0,
            world_tri_count: 0,
            inst_tex_w: INST_TEXELS_PER_INSTANCE,
            inst_tex_h: 1,
            inst_per_row: INST_MAX_PER_ROW,
            instance_count: 0,
            has_tlas: false,
            light_bvh_w: 2,
            light_bvh_h: 1,
            em_count: 0,
            last_error: 0,
        }
    }
}

static mut ABI: Option<AbiState> = None;

#[inline]
unsafe fn abi() -> &'static mut AbiState {
    let slot = &raw mut ABI;
    if (*slot).is_none() {
        *slot = Some(AbiState::new());
    }
    (*slot).as_mut().unwrap()
}

#[inline]
fn pack_vcol_rgba8(r: f32, g: f32, b: f32, a: f32) -> u32 {
    let rb = (r * 255.0 + 0.5).clamp(0.0, 255.0) as u32;
    let gb = (g * 255.0 + 0.5).clamp(0.0, 255.0) as u32;
    let bb = (b * 255.0 + 0.5).clamp(0.0, 255.0) as u32;
    let ab = (a * 255.0 + 0.5).clamp(0.0, 255.0) as u32;
    rb | (gb << 8) | (bb << 16) | (ab << 24)
}

#[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
#[inline]
fn xform_point_col_major(m: &[f32; 16], x: f32, y: f32, z: f32) -> [f32; 3] {
    unsafe {
        let c0 = v128_load(m.as_ptr() as *const v128);
        let c1 = v128_load(m.as_ptr().add(4) as *const v128);
        let c2 = v128_load(m.as_ptr().add(8) as *const v128);
        let c3 = v128_load(m.as_ptr().add(12) as *const v128);
        let rx = f32x4_mul(c0, f32x4_splat(x));
        let ry = f32x4_mul(c1, f32x4_splat(y));
        let rz = f32x4_mul(c2, f32x4_splat(z));
        let sum = f32x4_add(f32x4_add(rx, ry), f32x4_add(rz, c3));
        let mut out = [0.0f32; 4];
        v128_store(out.as_mut_ptr() as *mut v128, sum);
        [out[0], out[1], out[2]]
    }
}

#[cfg(not(all(target_arch = "wasm32", target_feature = "simd128")))]
#[inline]
fn xform_point_col_major(m: &[f32; 16], x: f32, y: f32, z: f32) -> [f32; 3] {
    [
        m[0] * x + m[4] * y + m[8] * z + m[12],
        m[1] * x + m[5] * y + m[9] * z + m[13],
        m[2] * x + m[6] * y + m[10] * z + m[14],
    ]
}

#[inline]
fn compute_normal_matrix3(m: &[f32; 16]) -> ([f32; 9], bool) {
    if let Some((inv, det)) = invert_affine_4x4_to_3x4(m) {
        // inv is row-major m^-1; normal matrix = (m^-1)^T
        let nm = [
            inv[0], inv[4], inv[8], // col 0 of m^-T (Wait: (m^-1)^T * n -> dot rows of m^-1?)
            inv[1], inv[5], inv[9],
            inv[2], inv[6], inv[10],
        ];
        // Wait: in Three.js normalMatrix * n:
        // inv is [i00, i01, i02, tx, i10, i11, i12, ty, i20, i21, i22, tz]
        // (m^-1)^T * n has row 0 = [i00, i10, i20]! Let's write explicit dot:
        let _ = nm;
        (
            [
                inv[0], inv[4], inv[8],
                inv[1], inv[5], inv[9],
                inv[2], inv[6], inv[10],
            ],
            det < 0.0,
        )
    } else {
        ([1.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 1.0], false)
    }
}

#[inline]
fn xform_normal3(nm: &[f32; 9], nx: f32, ny: f32, nz: f32) -> [f32; 3] {
    let tx = nm[0] * nx + nm[1] * ny + nm[2] * nz;
    let ty = nm[3] * nx + nm[4] * ny + nm[5] * nz;
    let tz = nm[6] * nx + nm[7] * ny + nm[8] * nz;
    let l = (tx * tx + ty * ty + tz * tz).sqrt();
    if l > 1e-12 && l.is_finite() {
        [tx / l, ty / l, tz / l]
    } else {
        [0.0, 1.0, 0.0]
    }
}

/// Pre-reserves WASM linear memory staging buffers up front (`min_bytes` total hint)
/// so `memory.buffer` stays pinned during synchronous frame uploads.
#[no_mangle]
pub unsafe extern "C" fn rk_abi_pin(min_bytes: usize) -> i32 {
    let st = abi();
    if min_bytes == 0 {
        return 0;
    }
    // Cap reservation guard at 512 MiB to prevent runaway OOM requests.
    let capped = min_bytes.min(512 * 1024 * 1024);
    let est_tris = (capped / 160).max(1024);
    if st.gpu_geom_f32.capacity() < est_tris * TRI_GEOM_F32 {
        st.gpu_geom_f32.reserve(est_tris * TRI_GEOM_F32 - st.gpu_geom_f32.capacity());
    }
    if st.gpu_attr_f32.capacity() < est_tris * TRI_ATTR_F32 {
        st.gpu_attr_f32.reserve(est_tris * TRI_ATTR_F32 - st.gpu_attr_f32.capacity());
    }
    let est_nodes = est_tris.max(1024);
    if st.gpu_nodes_u32.capacity() < est_nodes * 20 {
        st.gpu_nodes_u32.reserve(est_nodes * 20 - st.gpu_nodes_u32.capacity());
    }
    0
}

#[no_mangle]
pub unsafe extern "C" fn rk_abi_begin(ntri_world_hint: usize, ninst_hint: usize) -> i32 {
    let st = abi();
    st.world_pos.clear();
    st.world_nrm.clear();
    st.world_uv.clear();
    st.world_uv1.clear();
    st.world_vcol.clear();
    st.world_mat_ids.clear();
    st.instances.clear();
    st.mats_raw.clear();
    st.lights_raw.clear();
    st.nmat = 0;
    st.nlight = 0;
    st.world_sig = 0;
    st.last_error = 0;

    if ntri_world_hint > 0 {
        let p_need = ntri_world_hint * 9;
        let u_need = ntri_world_hint * 6;
        if st.world_pos.capacity() < p_need {
            st.world_pos.reserve(p_need - st.world_pos.capacity());
        }
        if st.world_nrm.capacity() < p_need {
            st.world_nrm.reserve(p_need - st.world_nrm.capacity());
        }
        if st.world_uv.capacity() < u_need {
            st.world_uv.reserve(u_need - st.world_uv.capacity());
        }
        if st.world_uv1.capacity() < u_need {
            st.world_uv1.reserve(u_need - st.world_uv1.capacity());
        }
        if st.world_vcol.capacity() < ntri_world_hint * 3 {
            st.world_vcol.reserve(ntri_world_hint * 3 - st.world_vcol.capacity());
        }
        if st.world_mat_ids.capacity() < ntri_world_hint {
            st.world_mat_ids.reserve(ntri_world_hint - st.world_mat_ids.capacity());
        }
    }
    if ninst_hint > st.instances.capacity() {
        st.instances.reserve(ninst_hint - st.instances.capacity());
    }
    0
}

#[no_mangle]
pub unsafe extern "C" fn rk_abi_alloc_scratch(
    pos_len: usize,
    nrm_len: usize,
    uv_len: usize,
    uv1_len: usize,
    col_len: usize,
    idx_len: usize,
) -> i32 {
    let st = abi();
    st.scratch_pos.resize(pos_len, 0.0);
    st.scratch_nrm.resize(nrm_len, 0.0);
    st.scratch_uv.resize(uv_len, 0.0);
    st.scratch_uv1.resize(uv1_len, 0.0);
    st.scratch_col.resize(col_len, 0.0);
    st.scratch_idx.resize(idx_len, 0);
    0
}

#[no_mangle]
pub unsafe extern "C" fn rk_abi_scratch_pos_ptr() -> *mut f32 {
    abi().scratch_pos.as_mut_ptr()
}
#[no_mangle]
pub unsafe extern "C" fn rk_abi_scratch_nrm_ptr() -> *mut f32 {
    abi().scratch_nrm.as_mut_ptr()
}
#[no_mangle]
pub unsafe extern "C" fn rk_abi_scratch_uv_ptr() -> *mut f32 {
    abi().scratch_uv.as_mut_ptr()
}
#[no_mangle]
pub unsafe extern "C" fn rk_abi_scratch_uv1_ptr() -> *mut f32 {
    abi().scratch_uv1.as_mut_ptr()
}
#[no_mangle]
pub unsafe extern "C" fn rk_abi_scratch_col_ptr() -> *mut f32 {
    abi().scratch_col.as_mut_ptr()
}
#[no_mangle]
pub unsafe extern "C" fn rk_abi_scratch_idx_ptr() -> *mut u32 {
    abi().scratch_idx.as_mut_ptr()
}
#[no_mangle]
pub unsafe extern "C" fn rk_abi_scratch_mat_ptr(len: usize) -> *mut f32 {
    let st = abi();
    if st.scratch_mat.len() < len {
        st.scratch_mat.resize(len, 0.0);
    }
    st.scratch_mat.as_mut_ptr()
}

#[no_mangle]
pub unsafe extern "C" fn rk_abi_find_blas(key_lo: u64, key_hi: u64) -> i32 {
    let st = abi();
    for (i, b) in st.blas_cache.iter().enumerate() {
        if b.key_lo == key_lo && b.key_hi == key_hi {
            return i as i32;
        }
    }
    -1
}

#[no_mangle]
pub unsafe extern "C" fn rk_abi_clear_blas_cache() {
    abi().blas_cache.clear();
}

#[no_mangle]
pub unsafe extern "C" fn rk_abi_set_world_sig(sig_lo: u32, sig_hi: u32) {
    abi().world_sig = ((sig_hi as u64) << 32) | (sig_lo as u64);
}

/// Expands raw scratch attribute buffers + group specs (`u32[ngroups*5]` = `[start, count, matId, flat, useVcol]`)
/// into a cached local-space BLAS (`CWBVH8` + MikkTSpace tangents + `TriGeom`/`TriAttr`).
#[no_mangle]
pub unsafe extern "C" fn rk_abi_push_blas_from_scratch(
    key_lo: u64,
    key_hi: u64,
    has_nrm: u32,
    has_uv: u32,
    has_uv1: u32,
    col_stride: u32,
    has_idx: u32,
    groups_ptr: *const u32,
    ngroups: usize,
) -> i32 {
    let st = abi();
    for (i, b) in st.blas_cache.iter().enumerate() {
        if b.key_lo == key_lo && b.key_hi == key_hi {
            return i as i32;
        }
    }
    if groups_ptr.is_null() || ngroups == 0 {
        return -1;
    }
    let grp = std::slice::from_raw_parts(groups_ptr, ngroups * 5);
    let mut total_tris = 0usize;
    let mut any_vcol = false;
    for g in 0..ngroups {
        total_tris += grp[g * 5 + 1] as usize;
        if grp[g * 5 + 4] != 0 && !st.scratch_col.is_empty() && col_stride >= 3 {
            any_vcol = true;
        }
    }
    if total_tris == 0 {
        return -1;
    }

    let mut pos = Vec::with_capacity(total_tris * 9);
    let mut nrm = Vec::with_capacity(total_tris * 9);
    let mut uvs = if has_uv != 0 { Vec::with_capacity(total_tris * 6) } else { Vec::new() };
    let mut uv1s = if has_uv1 != 0 { Vec::with_capacity(total_tris * 6) } else { Vec::new() };
    let mut vcols = if any_vcol { vec![0xFFFF_FFFFu32; total_tris * 3] } else { Vec::new() };
    let mut mat_ids = Vec::with_capacity(total_tris);

    let sp = &st.scratch_pos;
    let sn = &st.scratch_nrm;
    let su = &st.scratch_uv;
    let su1 = &st.scratch_uv1;
    let sc = &st.scratch_col;
    let si = &st.scratch_idx;

    let mut tri_cursor = 0usize;
    for g in 0..ngroups {
        let start = grp[g * 5] as usize;
        let count = grp[g * 5 + 1] as usize;
        let mat_id = grp[g * 5 + 2];
        let flat = grp[g * 5 + 3] != 0;
        let use_vc = grp[g * 5 + 4] != 0 && any_vcol;
        let use_smooth = has_nrm != 0 && !flat && !sn.is_empty();

        for t in 0..count {
            let base = start + t * 3;
            let (i0, i1, i2) = if has_idx != 0 {
                if base + 2 < si.len() {
                    (si[base] as usize, si[base + 1] as usize, si[base + 2] as usize)
                } else {
                    (usize::MAX, usize::MAX, usize::MAX)
                }
            } else {
                (base, base + 1, base + 2)
            };
            let b0 = i0.saturating_mul(3);
            let b1 = i1.saturating_mul(3);
            let b2 = i2.saturating_mul(3);
            if b0 + 2 >= sp.len() || b1 + 2 >= sp.len() || b2 + 2 >= sp.len() {
                pos.extend_from_slice(&[0.0; 9]);
                nrm.extend_from_slice(&[0.0, 1.0, 0.0, 0.0, 1.0, 0.0, 0.0, 1.0, 0.0]);
            } else {
                let (ax, ay, az) = (sp[b0], sp[b0 + 1], sp[b0 + 2]);
                let (bx, by, bz) = (sp[b1], sp[b1 + 1], sp[b1 + 2]);
                let (cx, cy, cz) = (sp[b2], sp[b2 + 1], sp[b2 + 2]);
                pos.extend_from_slice(&[ax, ay, az, bx, by, bz, cx, cy, cz]);

                if use_smooth && b0 + 2 < sn.len() && b1 + 2 < sn.len() && b2 + 2 < sn.len() {
                    nrm.extend_from_slice(&[
                        sn[b0], sn[b0 + 1], sn[b0 + 2],
                        sn[b1], sn[b1 + 1], sn[b1 + 2],
                        sn[b2], sn[b2 + 1], sn[b2 + 2],
                    ]);
                } else {
                    let e1 = v3(bx - ax, by - ay, bz - az);
                    let e2 = v3(cx - ax, cy - ay, cz - az);
                    let gn = e1.cross(e2).norm();
                    let gna = if gn.dot(gn) > 1e-12 { [gn.x, gn.y, gn.z] } else { [0.0, 1.0, 0.0] };
                    nrm.extend_from_slice(&gna);
                    nrm.extend_from_slice(&gna);
                    nrm.extend_from_slice(&gna);
                }
            }

            if has_uv != 0 {
                for &idx_v in &[i0, i1, i2] {
                    let ub = idx_v * 2;
                    if ub + 1 < su.len() {
                        uvs.push(su[ub]);
                        uvs.push(su[ub + 1]);
                    } else {
                        uvs.push(0.0);
                        uvs.push(0.0);
                    }
                }
            }
            if has_uv1 != 0 {
                for &idx_v in &[i0, i1, i2] {
                    let ub = idx_v * 2;
                    if ub + 1 < su1.len() {
                        uv1s.push(su1[ub]);
                        uv1s.push(su1[ub + 1]);
                    } else if has_uv != 0 && ub + 1 < su.len() {
                        uv1s.push(su[ub]);
                        uv1s.push(su[ub + 1]);
                    } else {
                        uv1s.push(0.0);
                        uv1s.push(0.0);
                    }
                }
            }
            if use_vc {
                let cs = col_stride as usize;
                for (vi, &idx_v) in [i0, i1, i2].iter().enumerate() {
                    let cb = idx_v * cs;
                    if cb + 2 < sc.len() {
                        let a = if cs >= 4 { sc[cb + 3] } else { 1.0 };
                        vcols[tri_cursor * 3 + vi] = pack_vcol_rgba8(sc[cb], sc[cb + 1], sc[cb + 2], a);
                    }
                }
            }
            mat_ids.push(mat_id);
            tri_cursor += 1;
        }
    }

    let entry = build_blas_entry(
        key_lo,
        key_hi,
        &pos,
        &nrm,
        &uvs,
        &uv1s,
        &vcols,
        &mat_ids,
        None,
        total_tris,
    );
    let idx = st.blas_cache.len() as i32;
    st.blas_cache.push(entry);
    idx
}

#[allow(clippy::too_many_arguments)]
fn append_transformed_mesh_range(
    st: &mut AbiState,
    has_nrm: u32,
    has_uv: u32,
    has_uv1: u32,
    col_stride: u32,
    has_idx: u32,
    tri_start: usize,
    tri_count: usize,
    mat_id: u32,
    flat: bool,
    use_vcol: bool,
    m16: &[f32; 16],
) {
    let (nm, flip_winding) = compute_normal_matrix3(m16);
    let sp = &st.scratch_pos;
    let sn = &st.scratch_nrm;
    let su = &st.scratch_uv;
    let su1 = &st.scratch_uv1;
    let sc = &st.scratch_col;
    let si = &st.scratch_idx;
    let use_smooth = has_nrm != 0 && !flat && !sn.is_empty();
    let use_vc = use_vcol && col_stride >= 3 && !sc.is_empty();
    let cs = col_stride as usize;

    for t in 0..tri_count {
        let base = tri_start + t * 3;
        let (r0, r1, r2) = if has_idx != 0 {
            if base + 2 < si.len() {
                (si[base] as usize, si[base + 1] as usize, si[base + 2] as usize)
            } else {
                (usize::MAX, usize::MAX, usize::MAX)
            }
        } else {
            (base, base + 1, base + 2)
        };
        let (i0, i1, i2) = if flip_winding { (r0, r2, r1) } else { (r0, r1, r2) };

        let b0 = i0.saturating_mul(3);
        let b1 = i1.saturating_mul(3);
        let b2 = i2.saturating_mul(3);
        let (p0, p1, p2) = if b0 + 2 < sp.len() && b1 + 2 < sp.len() && b2 + 2 < sp.len() {
            (
                xform_point_col_major(m16, sp[b0], sp[b0 + 1], sp[b0 + 2]),
                xform_point_col_major(m16, sp[b1], sp[b1 + 1], sp[b1 + 2]),
                xform_point_col_major(m16, sp[b2], sp[b2 + 1], sp[b2 + 2]),
            )
        } else {
            ([0.0; 3], [0.0; 3], [0.0; 3])
        };

        st.world_pos.extend_from_slice(&p0);
        st.world_pos.extend_from_slice(&p1);
        st.world_pos.extend_from_slice(&p2);

        if use_smooth && b0 + 2 < sn.len() && b1 + 2 < sn.len() && b2 + 2 < sn.len() {
            st.world_nrm.extend_from_slice(&xform_normal3(&nm, sn[b0], sn[b0 + 1], sn[b0 + 2]));
            st.world_nrm.extend_from_slice(&xform_normal3(&nm, sn[b1], sn[b1 + 1], sn[b1 + 2]));
            st.world_nrm.extend_from_slice(&xform_normal3(&nm, sn[b2], sn[b2 + 1], sn[b2 + 2]));
        } else {
            let e1 = v3(p1[0] - p0[0], p1[1] - p0[1], p1[2] - p0[2]);
            let e2 = v3(p2[0] - p0[0], p2[1] - p0[1], p2[2] - p0[2]);
            let gn = e1.cross(e2).norm();
            let gna = if gn.dot(gn) > 1e-12 { [gn.x, gn.y, gn.z] } else { [0.0, 1.0, 0.0] };
            st.world_nrm.extend_from_slice(&gna);
            st.world_nrm.extend_from_slice(&gna);
            st.world_nrm.extend_from_slice(&gna);
        }

        if has_uv != 0 {
            for &vi in &[i0, i1, i2] {
                let ub = vi * 2;
                if ub + 1 < su.len() {
                    st.world_uv.push(su[ub]);
                    st.world_uv.push(su[ub + 1]);
                } else {
                    st.world_uv.push(0.0);
                    st.world_uv.push(0.0);
                }
            }
        } else {
            st.world_uv.extend_from_slice(&[0.0; 6]);
        }

        if has_uv1 != 0 {
            for &vi in &[i0, i1, i2] {
                let ub = vi * 2;
                if ub + 1 < su1.len() {
                    st.world_uv1.push(su1[ub]);
                    st.world_uv1.push(su1[ub + 1]);
                } else if has_uv != 0 && ub + 1 < su.len() {
                    st.world_uv1.push(su[ub]);
                    st.world_uv1.push(su[ub + 1]);
                } else {
                    st.world_uv1.push(0.0);
                    st.world_uv1.push(0.0);
                }
            }
        } else if has_uv != 0 {
            let len = st.world_uv.len();
            let tail = [
                st.world_uv[len - 6], st.world_uv[len - 5],
                st.world_uv[len - 4], st.world_uv[len - 3],
                st.world_uv[len - 2], st.world_uv[len - 1],
            ];
            st.world_uv1.extend_from_slice(&tail);
        } else {
            st.world_uv1.extend_from_slice(&[0.0; 6]);
        }

        if use_vc {
            for &vi in &[i0, i1, i2] {
                let cb = vi * cs;
                if cb + 2 < sc.len() {
                    let a = if cs >= 4 { sc[cb + 3] } else { 1.0 };
                    st.world_vcol.push(pack_vcol_rgba8(sc[cb], sc[cb + 1], sc[cb + 2], a));
                } else {
                    st.world_vcol.push(0xFFFF_FFFF);
                }
            }
        } else {
            st.world_vcol.extend_from_slice(&[0xFFFF_FFFF; 3]);
        }

        st.world_mat_ids.push(mat_id);
    }
}

/// Transforms & expands a scratch mesh into world-space triangles (Zero JS per-triangle loops).
#[no_mangle]
pub unsafe extern "C" fn rk_abi_push_world_from_scratch(
    has_nrm: u32,
    has_uv: u32,
    has_uv1: u32,
    col_stride: u32,
    has_idx: u32,
    tri_start: usize,
    tri_count: usize,
    mat_id: u32,
    flat: u32,
    use_vcol: u32,
    m16_ptr: *const f32,
) -> i32 {
    if tri_count == 0 || m16_ptr.is_null() {
        return 0;
    }
    let st = abi();
    let mut m16 = [0.0f32; 16];
    m16.copy_from_slice(std::slice::from_raw_parts(m16_ptr, 16));
    append_transformed_mesh_range(
        st,
        has_nrm,
        has_uv,
        has_uv1,
        col_stride,
        has_idx,
        tri_start,
        tri_count,
        mat_id,
        flat != 0,
        use_vcol != 0,
        &m16,
    );
    st.world_mat_ids.len() as i32
}

/// Pushes an already-transformed unindexed triangle group (e.g. `SkinnedMesh` / active morph targets)
/// directly from `scratch_pos`, `scratch_nrm`, `scratch_uv`, `scratch_uv1`, `scratch_col`.
#[no_mangle]
pub unsafe extern "C" fn rk_abi_push_world_pretransformed(
    tri_count: usize,
    has_nrm: u32,
    has_uv: u32,
    has_uv1: u32,
    col_stride: u32,
    mat_id: u32,
    flat: u32,
    use_vcol: u32,
) -> i32 {
    if tri_count == 0 {
        return 0;
    }
    let st = abi();
    let id = [
        1.0, 0.0, 0.0, 0.0,
        0.0, 1.0, 0.0, 0.0,
        0.0, 0.0, 1.0, 0.0,
        0.0, 0.0, 0.0, 1.0,
    ];
    append_transformed_mesh_range(
        st,
        has_nrm,
        has_uv,
        has_uv1,
        col_stride,
        0,
        0,
        tri_count,
        mat_id,
        flat != 0,
        use_vcol != 0,
        &id,
    );
    st.world_mat_ids.len() as i32
}

/// Flattens `InstancedMesh` instances from scratch local geometry directly into world space
/// (for emissive instances or when TLAS is disabled). `inst_mats_ptr` is `inst_count * 16` in `scratch_mat`.
#[no_mangle]
pub unsafe extern "C" fn rk_abi_push_world_instanced_from_scratch(
    has_nrm: u32,
    has_uv: u32,
    has_uv1: u32,
    col_stride: u32,
    has_idx: u32,
    tri_start: usize,
    tri_count: usize,
    mat_id: u32,
    flat: u32,
    use_vcol: u32,
    world_m16_ptr: *const f32,
    inst_mats_len: usize,
    inst_count: usize,
) -> i32 {
    if tri_count == 0 || inst_count == 0 || world_m16_ptr.is_null() {
        return 0;
    }
    let st = abi();
    let mut wm = [0.0f32; 16];
    wm.copy_from_slice(std::slice::from_raw_parts(world_m16_ptr, 16));
    let mut inst_mats = Vec::with_capacity(inst_count * 16);
    if inst_mats_len >= inst_count * 16 && st.scratch_mat.len() >= inst_count * 16 {
        inst_mats.extend_from_slice(&st.scratch_mat[..inst_count * 16]);
    } else {
        return -1;
    }

    for ii in 0..inst_count {
        let im = &inst_mats[ii * 16..ii * 16 + 16];
        let mut combined = [0.0f32; 16];
        for col in 0..4 {
            for row in 0..4 {
                combined[col * 4 + row] = wm[row] * im[col * 4]
                    + wm[4 + row] * im[col * 4 + 1]
                    + wm[8 + row] * im[col * 4 + 2]
                    + wm[12 + row] * im[col * 4 + 3];
            }
        }
        append_transformed_mesh_range(
            st,
            has_nrm,
            has_uv,
            has_uv1,
            col_stride,
            has_idx,
            tri_start,
            tri_count,
            mat_id,
            flat != 0,
            use_vcol != 0,
            &combined,
        );
    }
    st.world_mat_ids.len() as i32
}

#[no_mangle]
pub unsafe extern "C" fn rk_abi_push_instance(
    blas_idx: usize,
    m16_ptr: *const f32,
    prev_m16_ptr: *const f32,
    has_prev: u32,
    mat_override: i32,
    tint_r: f32,
    tint_g: f32,
    tint_b: f32,
) -> i32 {
    let st = abi();
    if blas_idx >= st.blas_cache.len() || m16_ptr.is_null() {
        return -1;
    }
    let mut matrix = [0.0f32; 16];
    matrix.copy_from_slice(std::slice::from_raw_parts(m16_ptr, 16));
    let mut prev_matrix = matrix;
    if has_prev != 0 && !prev_m16_ptr.is_null() {
        prev_matrix.copy_from_slice(std::slice::from_raw_parts(prev_m16_ptr, 16));
    }
    st.instances.push(InstanceSpec {
        blas_idx,
        matrix,
        prev_matrix,
        has_prev_matrix: has_prev != 0,
        mat_override,
        tint: [tint_r, tint_g, tint_b],
    });
    st.instances.len() as i32
}

#[no_mangle]
pub unsafe extern "C" fn rk_abi_set_materials(mats_ptr: *const f32, nmat: usize) -> i32 {
    let st = abi();
    st.mats_raw.clear();
    if nmat > 0 && !mats_ptr.is_null() {
        st.mats_raw.extend_from_slice(std::slice::from_raw_parts(mats_ptr, nmat * MAT_STRIDE));
    }
    st.nmat = nmat;
    0
}

#[no_mangle]
pub unsafe extern "C" fn rk_abi_set_lights(lights_ptr: *const f32, nlight: usize) -> i32 {
    let st = abi();
    st.lights_raw.clear();
    if nlight > 0 && !lights_ptr.is_null() {
        st.lights_raw
            .extend_from_slice(std::slice::from_raw_parts(lights_ptr, nlight * LIGHT_STRIDE));
    }
    st.nlight = nlight;
    0
}

fn collect_world_emissive_entries(
    tri_geom: &[f32],
    tri_attr: &[f32],
    world_tri_count: usize,
    mats: &[Material],
) -> Vec<(u32, f32, f32)> {
    let mut tris = Vec::new();
    for ti in 0..world_tri_count {
        let mat_id = tri_geom[ti * TRI_GEOM_F32 + 3].to_bits() as usize;
        let area = tri_attr[ti * TRI_ATTR_F32 + 15];
        let e_lum = mat_emit_luminance(mats, mat_id);
        if e_lum > 1e-4 && area > 1e-9 {
            tris.push((ti as u32, e_lum * area, area));
        }
    }
    tris
}

fn build_emissive_cdf_from_entries(entries: &[(u32, f32, f32)]) -> (Vec<f32>, usize) {
    let total: f32 = entries.iter().map(|e| e.1).sum();
    let count = entries.len();
    if count == 0 || !(total > 0.0) {
        return (Vec::new(), 0);
    }
    let mut cdf_out = Vec::with_capacity(count * 4);
    let mut acc = 0.0f32;
    for (i, &(ti, p, area)) in entries.iter().enumerate() {
        acc += p;
        let cdf = if i + 1 == count { 1.0 } else { acc / total };
        let area_pdf = (p / total) / area.max(1e-9);
        cdf_out.push(f32::from_bits(ti));
        cdf_out.push(cdf);
        cdf_out.push(area_pdf);
        cdf_out.push(0.0);
    }
    (cdf_out, count)
}

#[inline]
fn mat_emit_luminance(mats: &[Material], mat_id: usize) -> f32 {
    let m = mats.get(mat_id).copied().unwrap_or_default();
    let lum = m.emit.lum();
    if lum <= 1e-4 {
        0.0
    } else if m.emit_tex >= 0 {
        lum.max(1.0)
    } else {
        lum
    }
}

/// Appends world-space representative emissive triangles from `active_instances` into `gpu_geom` / `gpu_attr`
/// so large instanced emissive meshes (> 1024 tris) receive full LightBVH NEE.
fn append_instanced_emissive_samples(
    active_blas: &[BlasEntry],
    active_instances: &[InstanceSpec],
    mats: &[Material],
    gpu_geom: &mut Vec<f32>,
    gpu_attr: &mut Vec<f32>,
    entries: &mut Vec<(u32, f32, f32)>,
    inst_ordered_slots: &[i32],
    blas_tri_offsets: &[usize],
    inst_tex: &mut [f32],
) -> (usize, Vec<(usize, f32)>) {
    const MAX_INST_EM_SAMPLES: usize = 4096;
    if active_instances.is_empty() || active_blas.is_empty() {
        return (0, Vec::new());
    }

    let mut blas_em_tris: Vec<Vec<usize>> = Vec::with_capacity(active_blas.len());
    for blas in active_blas {
        let mut list = Vec::new();
        for t in 0..blas.tri_count {
            let mat_id = blas.tri_geom[t * TRI_GEOM_F32 + 3].to_bits() as usize;
            if mat_emit_luminance(mats, mat_id) > 1e-4 {
                list.push(t);
            }
        }
        blas_em_tris.push(list);
    }

    let mut total_inst_em: usize = 0;
    let mut valid_inst: Vec<bool> = Vec::with_capacity(active_instances.len());
    for inst in active_instances {
        let Some(blas) = active_blas.get(inst.blas_idx) else {
            valid_inst.push(false);
            continue;
        };
        if blas.tri_count == 0 || invert_affine_4x4_to_3x4(&inst.matrix).is_none() {
            valid_inst.push(false);
            continue;
        }
        valid_inst.push(true);
        if inst.mat_override >= 0 {
            if mat_emit_luminance(mats, inst.mat_override as usize) > 1e-4 {
                total_inst_em += blas.tri_count;
            }
        } else {
            total_inst_em += blas_em_tris[inst.blas_idx].len();
        }
    }

    if total_inst_em == 0 {
        return (0, Vec::new());
    }

    let can_map_exact = total_inst_em <= MAX_INST_EM_SAMPLES;
    let mut blas_mode = vec![0u8; active_blas.len()]; // 1=em_list, 2=override_all, 3=mixed
    if can_map_exact {
        for (ii, inst) in active_instances.iter().enumerate() {
            if !valid_inst[ii] { continue; }
            let bi = inst.blas_idx;
            let ov = inst.mat_override;
            let m_flag = if ov >= 0 {
                if mat_emit_luminance(mats, ov as usize) > 1e-4 { 2u8 } else { 0u8 }
            } else if !blas_em_tris[bi].is_empty() {
                1u8
            } else {
                0u8
            };
            if m_flag != 0 {
                if blas_mode[bi] == 0 { blas_mode[bi] = m_flag; }
                else if blas_mode[bi] != m_flag { blas_mode[bi] = 3; }
            }
        }
    }

    let stride = if can_map_exact {
        1.0f64
    } else {
        total_inst_em as f64 / MAX_INST_EM_SAMPLES as f64
    };
    let area_scale = if can_map_exact {
        1.0f32
    } else {
        total_inst_em as f32 / MAX_INST_EM_SAMPLES as f32
    };

    let mut seen: usize = 0;
    let mut picked: usize = 0;
    let mut next_pick: usize = 0;
    let mut added: usize = 0;
    let mut inst_em_bases: Vec<(usize, usize)> = Vec::new();

    'outer: for (ii, inst) in active_instances.iter().enumerate() {
        if !valid_inst[ii] {
            continue;
        }
        let blas = &active_blas[inst.blas_idx];
        let ov = inst.mat_override;
        let use_all = ov >= 0 && mat_emit_luminance(mats, ov as usize) > 1e-4;
        let iter_len = if ov >= 0 {
            if use_all { blas.tri_count } else { 0 }
        } else {
            blas_em_tris[inst.blas_idx].len()
        };
        if iter_len == 0 {
            continue;
        }
        let m = &inst.matrix;
        let (nm, flip) = compute_normal_matrix3(m);
        let inst_entry_start = entries.len();
        let mut inst_added_count = 0usize;

        for k in 0..iter_len {
            let cur = seen;
            seen += 1;
            if cur < next_pick {
                continue;
            }
            let t = if ov >= 0 { k } else { blas_em_tris[inst.blas_idx][k] };
            let gb = t * TRI_GEOM_F32;
            let ab = t * TRI_ATTR_F32;
            let p0l = [blas.tri_geom[gb], blas.tri_geom[gb + 1], blas.tri_geom[gb + 2]];
            let p1l = [
                p0l[0] + blas.tri_geom[gb + 4],
                p0l[1] + blas.tri_geom[gb + 5],
                p0l[2] + blas.tri_geom[gb + 6],
            ];
            let p2l = [
                p0l[0] + blas.tri_geom[gb + 8],
                p0l[1] + blas.tri_geom[gb + 9],
                p0l[2] + blas.tri_geom[gb + 10],
            ];
            let p0 = xform_point_col_major(m, p0l[0], p0l[1], p0l[2]);
            let mut p1 = xform_point_col_major(m, p1l[0], p1l[1], p1l[2]);
            let mut p2 = xform_point_col_major(m, p2l[0], p2l[1], p2l[2]);

            let rn0 = unpack_oct_snorm16(blas.tri_attr[ab].to_bits());
            let rn1 = unpack_oct_snorm16(blas.tri_attr[ab + 1].to_bits());
            let rn2 = unpack_oct_snorm16(blas.tri_attr[ab + 2].to_bits());
            let n0 = xform_normal3(&nm, rn0[0], rn0[1], rn0[2]);
            let mut n1 = xform_normal3(&nm, rn1[0], rn1[1], rn1[2]);
            let mut n2 = xform_normal3(&nm, rn2[0], rn2[1], rn2[2]);

            let uv0 = [blas.tri_geom[gb + 7], blas.tri_geom[gb + 11]];
            let mut uv1 = [blas.tri_attr[ab + 4], blas.tri_attr[ab + 5]];
            let mut uv2 = [blas.tri_attr[ab + 6], blas.tri_attr[ab + 7]];
            let u1_0 = unpack_f16x2(blas.tri_attr[ab + 12].to_bits());
            let mut u1_1 = unpack_f16x2(blas.tri_attr[ab + 13].to_bits());
            let mut u1_2 = unpack_f16x2(blas.tri_attr[ab + 14].to_bits());
            let vc0 = blas.tri_attr[ab + 8].to_bits();
            let mut vc1 = blas.tri_attr[ab + 9].to_bits();
            let mut vc2 = blas.tri_attr[ab + 10].to_bits();
            if flip {
                std::mem::swap(&mut p1, &mut p2);
                std::mem::swap(&mut n1, &mut n2);
                std::mem::swap(&mut uv1, &mut uv2);
                std::mem::swap(&mut u1_1, &mut u1_2);
                std::mem::swap(&mut vc1, &mut vc2);
            }

            let e1 = v3(p1[0] - p0[0], p1[1] - p0[1], p1[2] - p0[2]);
            let e2 = v3(p2[0] - p0[0], p2[1] - p0[1], p2[2] - p0[2]);
            let true_area = 0.5 * e1.cross(e2).len();
            if true_area > 1e-9 {
                let eff_area = true_area * area_scale;
                let mat_id = if ov >= 0 {
                    ov as u32
                } else {
                    blas.tri_geom[gb + 3].to_bits()
                };
                let e_lum = mat_emit_luminance(mats, mat_id as usize);
                if e_lum > 1e-4 {
                    let proxy_ti = (gpu_geom.len() / TRI_GEOM_F32) as u32;
                    gpu_geom.extend_from_slice(&[
                        p0[0], p0[1], p0[2], f32::from_bits(mat_id),
                        e1.x, e1.y, e1.z, uv0[0],
                        e2.x, e2.y, e2.z, uv0[1],
                    ]);
                    let attr_start = gpu_attr.len();
                    gpu_attr.resize(attr_start + TRI_ATTR_F32, 0.0);
                    pack_tri_attr_64b(
                        gpu_attr,
                        attr_start,
                        v3(n0[0], n0[1], n0[2]),
                        v3(n1[0], n1[1], n1[2]),
                        v3(n2[0], n2[1], n2[2]),
                        [0.0, 0.0, 0.0, 1.0],
                        uv1,
                        uv2,
                        u1_0,
                        u1_1,
                        u1_2,
                        vc0,
                        vc1,
                        vc2,
                        eff_area,
                        0.0,
                    );
                    entries.push((proxy_ti, e_lum * eff_area, eff_area));
                    added += 1;
                    inst_added_count += 1;
                }
            }

            picked += 1;
            if picked >= MAX_INST_EM_SAMPLES {
                break 'outer;
            }
            next_pick = (picked as f64 * stride).floor() as usize;
        }

        if can_map_exact && inst_added_count == iter_len && blas_mode[inst.blas_idx] != 3 {
            let ord_slot = inst_ordered_slots.get(ii).copied().unwrap_or(-1);
            if ord_slot >= 0 {
                inst_em_bases.push((ord_slot as usize, inst_entry_start));
            }
        }
    }

    for (ord_slot, em_base) in inst_em_bases {
        let idx = ord_slot * INST_FLOATS_PER_INSTANCE + 31;
        if idx < inst_tex.len() {
            inst_tex[idx] = (em_base + 1) as f32;
        }
    }
    let mut blas_attr_backfill: Vec<(usize, f32)> = Vec::new();
    if can_map_exact {
        for (bi, blas) in active_blas.iter().enumerate() {
            let Some(&tri_off) = blas_tri_offsets.get(bi) else { continue; };
            if blas_mode[bi] == 1 {
                for (ord, &local_ti) in blas_em_tris[bi].iter().enumerate() {
                    blas_attr_backfill.push((tri_off + local_ti, (ord + 1) as f32));
                }
            } else if blas_mode[bi] == 2 {
                for local_ti in 0..blas.tri_count {
                    blas_attr_backfill.push((tri_off + local_ti, (local_ti + 1) as f32));
                }
            }
        }
    }

    (added, blas_attr_backfill)
}

/// Consume the typed-array worker's staging buffers. CPU refits operate on
/// SCENE directly. They need neither the GPU atlases nor a second BLAS cache.
#[no_mangle]
pub unsafe extern "C" fn rk_abi_commit_cpu() -> usize {
    let st = std::mem::replace(abi(), AbiState::new());
    SCENE = None;
    let mats = parse_materials(&st.mats_raw, st.nmat);
    sync_cpu_scene_from_abi(&st, &mats);
    crate::scene().map_or(0, |sc| {
        sc.bvh.nodes.len() + sc.cpu_tlas.as_ref().map_or(0, |t| t.nodes.len())
    })
}

/// Builds final CWBVH8, TLAS, `instTex`, `LightBVH`, backfills `triAttr[ti*28+18] = ei + 1`,
/// and optionally synchronizes the Rust CPU `Scene`.
#[no_mangle]
pub unsafe extern "C" fn rk_abi_commit(
    use_tlas: u32,
    shutter: f32,
    max_light_tex_dim: usize,
    build_cpu_scene: u32,
) -> i32 {
    let st = abi();
    let prev_world_ntri = st.world_tri_count;
    let world_ntri = st.world_mat_ids.len();
    st.world_tri_count = world_ntri;

    // Build motion-union AABBs and BVH-reordered `prev_tris_f32` strictly from matching topology + winding
    let effective_world_sig = if st.world_sig != 0 {
        st.world_sig
    } else if world_ntri > 0 {
        let mut h: u64 = 0xcbf2_9ce4_8422_2325 ^ (world_ntri as u64);
        for &m in &st.world_mat_ids {
            h = (h ^ m as u64).wrapping_mul(0x0100_0000_01b3);
        }
        h | 1
    } else {
        0
    };
    let prev_match = world_ntri > 0
        && prev_world_ntri == world_ntri
        && st.prev_world_pos.len() == world_ntri * 9
        && st.prev_world_sig == effective_world_sig;
    let (world_blas, prev_geom_ordered) = if world_ntri > 0 {
        let prev_arg = if prev_match {
            Some((st.prev_world_pos.as_slice(), shutter))
        } else {
            None
        };
        let (wb, pg) = build_blas_entry_with_prev(
            0,
            0,
            &st.world_pos,
            prev_arg,
            &st.world_nrm,
            &st.world_uv,
            &st.world_uv1,
            &st.world_vcol,
            &st.world_mat_ids,
            None,
            world_ntri,
        );
        (Some(wb), pg)
    } else {
        (None, Vec::new())
    };
    if prev_match && prev_geom_ordered.len() == world_ntri * TRI_GEOM_F32 {
        st.prev_tris_f32 = prev_geom_ordered;
        st.has_prev_tris = true;
    } else {
        st.prev_tris_f32.clear();
        st.has_prev_tris = false;
    }

    let use_two_level = use_tlas != 0 && !st.instances.is_empty();
    let mut active_blas_opt: Option<Vec<BlasEntry>> = None;
    let mut active_inst_opt: Option<Vec<InstanceSpec>> = None;
    let mut tlas_inst_slots: Vec<i32> = Vec::new();
    let mut tlas_blas_tri_offsets: Vec<usize> = Vec::new();

    if use_two_level {
        // Map only active BLAS entries referenced by instances so unused cache entries add 0 bytes!
        let mut blas_remap = vec![usize::MAX; st.blas_cache.len()];
        let mut active_blas: Vec<BlasEntry> = Vec::new();
        let mut active_instances = Vec::with_capacity(st.instances.len());
        for inst in &st.instances {
            if inst.blas_idx >= st.blas_cache.len() {
                continue;
            }
            let mut local_bi = blas_remap[inst.blas_idx];
            if local_bi == usize::MAX {
                local_bi = active_blas.len();
                blas_remap[inst.blas_idx] = local_bi;
                active_blas.push(st.blas_cache[inst.blas_idx].clone());
            }
            let mut copy = inst.clone();
            copy.blas_idx = local_bi;
            active_instances.push(copy);
        }

        let gpu = assemble_two_level_gpu(world_blas.as_ref(), &active_blas, &active_instances, shutter);
        st.gpu_nodes_u32 = gpu.nodes_u32;
        st.gpu_node_count = gpu.total_node_count;
        st.tlas_node_count = gpu.tlas_node_count;
        st.bvh2_node_count = gpu.bvh2_node_count;
        st.gpu_geom_f32 = gpu.tri_geom;
        st.gpu_attr_f32 = gpu.tri_attr;
        st.gpu_tri_count = gpu.total_tri_count;
        st.inst_tex_f32 = gpu.inst_tex;
        st.inst_tex_w = gpu.inst_tex_w;
        st.inst_tex_h = gpu.inst_tex_h;
        st.inst_per_row = gpu.inst_per_row;
        st.instance_count = gpu.instance_count;
        st.root_min = gpu.root_min;
        st.root_max = gpu.root_max;
        st.has_tlas = gpu.instance_count > 0;
        tlas_inst_slots = gpu.inst_ordered_slots;
        tlas_blas_tri_offsets = gpu.blas_tri_offsets;
        active_blas_opt = Some(active_blas);
        active_inst_opt = Some(active_instances);
    } else if let Some(wb) = world_blas {
        st.gpu_nodes_u32 = wb.cwbvh_nodes;
        st.gpu_node_count = wb.cwbvh_node_count;
        st.tlas_node_count = 0;
        st.bvh2_node_count = wb.bvh2_node_count;
        st.gpu_geom_f32 = wb.tri_geom;
        st.gpu_attr_f32 = wb.tri_attr;
        st.gpu_tri_count = wb.tri_count;
        st.inst_tex_f32.resize(INST_FLOATS_PER_INSTANCE, 0.0);
        st.inst_tex_f32.fill(0.0);
        st.inst_tex_w = INST_TEXELS_PER_INSTANCE;
        st.inst_tex_h = 1;
        st.inst_per_row = INST_MAX_PER_ROW;
        st.instance_count = 0;
        st.root_min = wb.local_min;
        st.root_max = wb.local_max;
        st.has_tlas = false;
    } else {
        st.gpu_nodes_u32.clear();
        st.gpu_node_count = 0;
        st.tlas_node_count = 0;
        st.bvh2_node_count = 0;
        st.gpu_geom_f32.clear();
        st.gpu_attr_f32.clear();
        st.gpu_tri_count = 0;
        st.inst_tex_f32.resize(INST_FLOATS_PER_INSTANCE, 0.0);
        st.inst_tex_f32.fill(0.0);
        st.inst_tex_w = INST_TEXELS_PER_INSTANCE;
        st.inst_tex_h = 1;
        st.inst_per_row = INST_MAX_PER_ROW;
        st.instance_count = 0;
        st.root_min = [0.0; 3];
        st.root_max = [0.0; 3];
        st.has_tlas = false;
    }

    let mats = parse_materials(&st.mats_raw, st.nmat);
    let lights_slice = if st.lights_raw.is_empty() { &[0.0f32; LIGHT_STRIDE][..] } else { &st.lights_raw };
    let mut em_entries = collect_world_emissive_entries(
        &st.gpu_geom_f32,
        &st.gpu_attr_f32,
        world_ntri,
        &mats,
    );
    let (inst_em_added, blas_attr_backfill) = if let (Some(ab), Some(ai)) = (active_blas_opt.as_ref(), active_inst_opt.as_ref()) {
        append_instanced_emissive_samples(
            ab,
            ai,
            &mats,
            &mut st.gpu_geom_f32,
            &mut st.gpu_attr_f32,
            &mut em_entries,
            &tlas_inst_slots,
            &tlas_blas_tri_offsets,
            &mut st.inst_tex_f32,
        )
    } else {
        (0, Vec::new())
    };
    if inst_em_added > 0 {
        st.gpu_tri_count = st.gpu_geom_f32.len() / TRI_GEOM_F32;
    }
    let (em_cdf, em_count) = build_emissive_cdf_from_entries(&em_entries);
    let light_tri_limit = if inst_em_added > 0 { st.gpu_tri_count } else { world_ntri };
    let prev_padded: Vec<f32> = if st.has_prev_tris && inst_em_added > 0 && st.prev_tris_f32.len() == world_ntri * TRI_GEOM_F32 {
        let mut v = Vec::with_capacity(st.gpu_tri_count * TRI_GEOM_F32);
        v.extend_from_slice(&st.prev_tris_f32);
        if st.gpu_geom_f32.len() > world_ntri * TRI_GEOM_F32 {
            v.extend_from_slice(&st.gpu_geom_f32[world_ntri * TRI_GEOM_F32..]);
        }
        v
    } else {
        Vec::new()
    };
    let prev_opt = if st.has_prev_tris {
        if !prev_padded.is_empty() {
            Some(prev_padded.as_slice())
        } else if inst_em_added == 0 {
            Some(st.prev_tris_f32.as_slice())
        } else {
            None
        }
    } else {
        None
    };
    let lbvh = build_scene_light_bvh_texture(
        lights_slice,
        &em_cdf,
        em_count,
        &st.gpu_geom_f32,
        &st.gpu_attr_f32,
        prev_opt,
        light_tri_limit,
        max_light_tex_dim.clamp(2, 2048),
    );
    st.light_bvh_f32 = lbvh.tex_data;
    st.light_bvh_w = lbvh.tex_w;
    st.light_bvh_h = lbvh.tex_h;
    st.em_count = lbvh.em_count;
    st.em_tri_indices = lbvh.em_tri_indices;
    let analytic_local = lbvh.analytic_local_count;
    let distant_count = lbvh.distant_count;
    let analytic_nodes = lbvh.analytic_node_count;
    let emissive_nodes = lbvh.emissive_node_count;
    let total_light_texels = lbvh.total_texels;

    // Backfill `triAttr[ti * 16 + 11] = ei + 1` directly in Rust linear memory
    let attr_tris = st.gpu_attr_f32.len() / TRI_ATTR_F32;
    for i in 0..attr_tris {
        st.gpu_attr_f32[i * TRI_ATTR_F32 + 11] = 0.0;
    }
    for (ei, &ti_u32) in st.em_tri_indices.iter().enumerate() {
        let ti = ti_u32 as usize;
        if ti < attr_tris {
            st.gpu_attr_f32[ti * TRI_ATTR_F32 + 11] = (ei + 1) as f32;
        }
    }
    for (ti, local_ord) in blas_attr_backfill {
        if ti < attr_tris {
            st.gpu_attr_f32[ti * TRI_ATTR_F32 + 11] = local_ord;
        }
    }

    if build_cpu_scene != 0 {
        sync_cpu_scene_from_abi(st, &mats);
    }

    // Preserve canonical world_pos for next-frame motion-union AABB + prev_tris_f32 (0 bytes if world_ntri == 0)
    if world_ntri > 0 && st.world_pos.len() == world_ntri * 9 {
        std::mem::swap(&mut st.prev_world_pos, &mut st.world_pos);
        st.prev_world_sig = effective_world_sig;
    } else {
        st.prev_world_pos = Vec::new();
        st.prev_world_sig = 0;
    }

    // Release large staging buffers when scene is heavy so WebGPU peak memory stays <= 50 MB
    if st.gpu_tri_count > 16_384 || world_ntri > 16_384 {
        st.scratch_pos = Vec::new();
        st.scratch_nrm = Vec::new();
        st.scratch_uv = Vec::new();
        st.scratch_uv1 = Vec::new();
        st.scratch_col = Vec::new();
        st.scratch_tan = Vec::new();
        st.scratch_idx = Vec::new();
        st.scratch_mat = Vec::new();
        st.world_pos = Vec::new();
        st.world_nrm = Vec::new();
        st.world_uv = Vec::new();
        st.world_uv1 = Vec::new();
        st.world_vcol = Vec::new();
        st.world_mat_ids = Vec::new();
    } else {
        st.world_pos.clear();
        st.world_nrm.clear();
        st.world_uv.clear();
        st.world_uv1.clear();
        st.world_vcol.clear();
        st.world_mat_ids.clear();
    }

    let linear_bytes = st.gpu_nodes_u32.capacity() * 4
        + st.gpu_geom_f32.capacity() * 4
        + st.gpu_attr_f32.capacity() * 4
        + st.inst_tex_f32.capacity() * 4
        + st.light_bvh_f32.capacity() * 4;

    st.summary_f32 = [
        st.gpu_node_count as f32,
        st.tlas_node_count as f32,
        st.bvh2_node_count as f32,
        st.gpu_tri_count as f32,
        st.root_min[0],
        st.root_min[1],
        st.root_min[2],
        st.root_max[0],
        st.root_max[1],
        st.root_max[2],
        analytic_local as f32,
        distant_count as f32,
        analytic_nodes as f32,
        emissive_nodes as f32,
        total_light_texels as f32,
        linear_bytes as f32,
    ];
    if st.blas_cache.len() > 256 {
        let mut active = vec![false; st.blas_cache.len()];
        for inst in &st.instances {
            if inst.blas_idx < active.len() {
                active[inst.blas_idx] = true;
            }
        }
        let mut idx = 0usize;
        st.blas_cache.retain(|_| {
            let keep = active[idx];
            idx += 1;
            keep
        });
        if st.blas_cache.len() > 4096 {
            st.blas_cache.truncate(4096);
        }
    }
    st.gpu_node_count as i32
}

unsafe fn sync_cpu_scene_from_abi(st: &AbiState, mats: &[Material]) {
    let world_ntri = st.world_mat_ids.len();

    // Build CpuTlas directly from cached BLAS + instances without expanding into duplicate world triangles
    let mut blas_remap = vec![usize::MAX; st.blas_cache.len()];
    let mut cpu_blases: Vec<CpuBlas> = Vec::new();
    let mut cpu_instances: Vec<CpuInstance> = Vec::new();

    for inst in &st.instances {
        if inst.blas_idx >= st.blas_cache.len() {
            continue;
        }
        let blas_entry = &st.blas_cache[inst.blas_idx];
        if blas_entry.tri_count == 0 {
            continue;
        }
        let Some((inv_m4, det)) = invert_affine_4x4_to_3x4(&inst.matrix) else {
            continue;
        };

        let mut local_bi = blas_remap[inst.blas_idx];
        if local_bi == usize::MAX {
            local_bi = cpu_blases.len();
            blas_remap[inst.blas_idx] = local_bi;

            let nt = blas_entry.tri_count;
            let mut b_tris = Vec::with_capacity(nt);
            let mut b_attrs = Vec::with_capacity(nt);
            let mut b_uv1_raw = Vec::with_capacity(nt);
            let mut b_vc_raw = Vec::with_capacity(nt);

            for t in 0..nt {
                let gb = t * TRI_GEOM_F32;
                let ab = t * TRI_ATTR_F32;
                let p0 = v3(blas_entry.tri_geom[gb], blas_entry.tri_geom[gb + 1], blas_entry.tri_geom[gb + 2]);
                let e1 = v3(blas_entry.tri_geom[gb + 4], blas_entry.tri_geom[gb + 5], blas_entry.tri_geom[gb + 6]);
                let e2 = v3(blas_entry.tri_geom[gb + 8], blas_entry.tri_geom[gb + 9], blas_entry.tri_geom[gb + 10]);
                let ng_raw = e1.cross(e2);
                let area = 0.5 * ng_raw.len();
                let ng_n = if area > 1e-12 { ng_raw / (2.0 * area) } else { v3(0.0, 1.0, 0.0) };

                let rn0 = unpack_oct_snorm16(blas_entry.tri_attr[ab].to_bits());
                let rn1 = unpack_oct_snorm16(blas_entry.tri_attr[ab + 1].to_bits());
                let rn2 = unpack_oct_snorm16(blas_entry.tri_attr[ab + 2].to_bits());
                let uv0 = [blas_entry.tri_geom[gb + 7], blas_entry.tri_geom[gb + 11]];
                let uv1 = [blas_entry.tri_attr[ab + 4], blas_entry.tri_attr[ab + 5]];
                let uv2 = [blas_entry.tri_attr[ab + 6], blas_entry.tri_attr[ab + 7]];
                let (tan_arr, bs_raw) = unpack_tan_oct15(blas_entry.tri_attr[ab + 3].to_bits());
                let (tangent, b_sign) = if tan_arr[0] != 0.0 || tan_arr[1] != 0.0 || tan_arr[2] != 0.0 {
                    (v3(tan_arr[0], tan_arr[1], tan_arr[2]), bs_raw)
                } else {
                    compute_tangent(e1, e2, uv0, uv1, uv2, ng_n)
                };

                b_tris.push(TriGeom { p0, e1, e2 });
                b_attrs.push(TriAttr {
                    n0: v3(rn0[0], rn0[1], rn0[2]),
                    n1: v3(rn1[0], rn1[1], rn1[2]),
                    n2: v3(rn2[0], rn2[1], rn2[2]),
                    uv0,
                    uv1,
                    uv2,
                    tangent,
                    b_sign,
                    mat: blas_entry.tri_geom[gb + 3].to_bits(),
                    area,
                });

                let u1_0 = unpack_f16x2(blas_entry.tri_attr[ab + 12].to_bits());
                let u1_1 = unpack_f16x2(blas_entry.tri_attr[ab + 13].to_bits());
                let u1_2 = unpack_f16x2(blas_entry.tri_attr[ab + 14].to_bits());
                b_uv1_raw.push([u1_0, u1_1, u1_2]);
                b_vc_raw.push([
                    blas_entry.tri_attr[ab + 8].to_bits(),
                    blas_entry.tri_attr[ab + 9].to_bits(),
                    blas_entry.tri_attr[ab + 10].to_bits(),
                ]);
            }

            let bvh = Bvh::build(b_tris, b_attrs);
            let uv1s = bvh.orig_idx.iter().map(|&orig| b_uv1_raw[orig as usize]).collect();
            let vcols = bvh.orig_idx.iter().map(|&orig| b_vc_raw[orig as usize]).collect();
            cpu_blases.push(CpuBlas { bvh, uv1s, vcols });
        }

        let (wmin, wmax) = transform_aabb(blas_entry.local_min, blas_entry.local_max, &inst.matrix, None, 0.0);
        cpu_instances.push(CpuInstance {
            blas_idx: local_bi,
            m4: inst.matrix,
            prev_m4: inst.prev_matrix,
            has_prev: inst.has_prev_matrix,
            inv_m4,
            normal_m3: [
                inv_m4[0], inv_m4[4], inv_m4[8],
                inv_m4[1], inv_m4[5], inv_m4[9],
                inv_m4[2], inv_m4[6], inv_m4[10],
            ],
            mat_override: inst.mat_override,
            tint: v3(inst.tint[0], inst.tint[1], inst.tint[2]),
            det_sign: if det < 0.0 { -1.0 } else { 1.0 },
            world_min: v3(wmin[0], wmin[1], wmin[2]),
            world_max: v3(wmax[0], wmax[1], wmax[2]),
            local_min: blas_entry.local_min,
            local_max: blas_entry.local_max,
        });
    }

    if world_ntri == 0 && cpu_instances.is_empty() {
        return;
    }

    let (mut tris, mut attrs) = if world_ntri > 0 {
        crate::build_tris_and_attrs(&st.world_pos, &st.world_nrm, &st.world_uv, &st.world_mat_ids, world_ntri)
    } else {
        (Vec::new(), Vec::new())
    };
    let lights = parse_lights(&st.lights_raw, st.nlight);
    let mut sc = Scene::new(
        std::mem::take(&mut tris),
        std::mem::take(&mut attrs),
        mats.to_vec(),
        lights,
    );
    if world_ntri > 0 {
        sc.uv1s = sc.bvh.orig_idx.iter().map(|&orig| {
            let u = orig as usize * 6;
            [[st.world_uv1[u], st.world_uv1[u + 1]], [st.world_uv1[u + 2], st.world_uv1[u + 3]], [st.world_uv1[u + 4], st.world_uv1[u + 5]]]
        }).collect();
        sc.vcols = sc.bvh.orig_idx.iter().map(|&orig| {
            let c = orig as usize * 3;
            [st.world_vcol[c], st.world_vcol[c + 1], st.world_vcol[c + 2]]
        }).collect();
    }
    if !cpu_instances.is_empty() {
        sc.set_cpu_tlas(Some(CpuTlas::build(cpu_blases, cpu_instances)));
    }
    let _ = (&mut tris, &mut attrs);
    SCENE = Some(sc);
}

// ─── Zero-copy GPU buffer pointer & metadata getters ───

#[no_mangle]
pub unsafe extern "C" fn rk_abi_gpu_nodes_ptr() -> *const u32 {
    abi().gpu_nodes_u32.as_ptr()
}
#[no_mangle]
pub unsafe extern "C" fn rk_abi_gpu_nodes_len() -> usize {
    abi().gpu_nodes_u32.len()
}
#[no_mangle]
pub unsafe extern "C" fn rk_abi_gpu_geom_ptr() -> *const f32 {
    abi().gpu_geom_f32.as_ptr()
}
#[no_mangle]
pub unsafe extern "C" fn rk_abi_gpu_geom_len() -> usize {
    abi().gpu_geom_f32.len()
}
#[no_mangle]
pub unsafe extern "C" fn rk_abi_gpu_attr_ptr() -> *const f32 {
    abi().gpu_attr_f32.as_ptr()
}
#[no_mangle]
pub unsafe extern "C" fn rk_abi_gpu_attr_len() -> usize {
    abi().gpu_attr_f32.len()
}
#[no_mangle]
pub unsafe extern "C" fn rk_abi_inst_tex_ptr() -> *const f32 {
    abi().inst_tex_f32.as_ptr()
}
#[no_mangle]
pub unsafe extern "C" fn rk_abi_inst_tex_len() -> usize {
    abi().inst_tex_f32.len()
}
#[no_mangle]
pub unsafe extern "C" fn rk_abi_inst_tex_w() -> usize {
    abi().inst_tex_w
}
#[no_mangle]
pub unsafe extern "C" fn rk_abi_inst_tex_h() -> usize {
    abi().inst_tex_h
}
#[no_mangle]
pub unsafe extern "C" fn rk_abi_inst_per_row() -> usize {
    abi().inst_per_row
}
#[no_mangle]
pub unsafe extern "C" fn rk_abi_instance_count() -> usize {
    abi().instance_count
}
#[no_mangle]
pub unsafe extern "C" fn rk_abi_has_tlas() -> u32 {
    if abi().has_tlas { 1 } else { 0 }
}
#[no_mangle]
pub unsafe extern "C" fn rk_abi_light_bvh_ptr() -> *const f32 {
    abi().light_bvh_f32.as_ptr()
}
#[no_mangle]
pub unsafe extern "C" fn rk_abi_light_bvh_len() -> usize {
    abi().light_bvh_f32.len()
}
#[no_mangle]
pub unsafe extern "C" fn rk_abi_light_bvh_w() -> usize {
    abi().light_bvh_w
}
#[no_mangle]
pub unsafe extern "C" fn rk_abi_light_bvh_h() -> usize {
    abi().light_bvh_h
}
#[no_mangle]
pub unsafe extern "C" fn rk_abi_em_count() -> usize {
    abi().em_count
}
#[no_mangle]
pub unsafe extern "C" fn rk_abi_em_tri_indices_ptr() -> *const u32 {
    abi().em_tri_indices.as_ptr()
}
#[no_mangle]
pub unsafe extern "C" fn rk_abi_em_tri_indices_len() -> usize {
    abi().em_tri_indices.len()
}
#[no_mangle]
pub unsafe extern "C" fn rk_abi_prev_tris_ptr() -> *const f32 {
    abi().prev_tris_f32.as_ptr()
}
#[no_mangle]
pub unsafe extern "C" fn rk_abi_prev_tris_len() -> usize {
    if abi().has_prev_tris { abi().prev_tris_f32.len() } else { 0 }
}
#[no_mangle]
pub unsafe extern "C" fn rk_abi_summary_ptr() -> *const f32 {
    abi().summary_f32.as_ptr()
}
#[no_mangle]
pub unsafe extern "C" fn rk_abi_world_tri_count() -> usize {
    abi().world_tri_count
}

#[no_mangle]
pub unsafe extern "C" fn rk_abi_build_bvh2_cwbvh8(
    bmin_ptr: *const f32,
    bmax_ptr: *const f32,
    count: usize,
    max_leaf: usize,
) -> usize {
    if count == 0 || bmin_ptr.is_null() || bmax_ptr.is_null() {
        return 0;
    }
    let st = abi();
    let bmin = std::slice::from_raw_parts(bmin_ptr, count * 3);
    let bmax = std::slice::from_raw_parts(bmax_ptr, count * 3);
    let b2 = crate::bvh_cwbvh8::build_bvh2_from_bounds(bmin, bmax, count, max_leaf);
    let cw = crate::bvh_cwbvh8::collapse_bvh2_to_cwbvh8(&b2.nodes_f32, b2.node_count);
    st.gpu_nodes_u32 = cw.nodes_u32;
    st.gpu_node_count = cw.node_count;
    st.bvh2_node_count = cw.bvh2_node_count;
    st.root_min = cw.root_min;
    st.root_max = cw.root_max;
    st.summary_f32[0] = cw.node_count as f32;
    st.summary_f32[2] = cw.bvh2_node_count as f32;
    st.summary_f32[4] = cw.root_min[0];
    st.summary_f32[5] = cw.root_min[1];
    st.summary_f32[6] = cw.root_min[2];
    st.summary_f32[7] = cw.root_max[0];
    st.summary_f32[8] = cw.root_max[1];
    st.summary_f32[9] = cw.root_max[2];
    cw.node_count
}

#[no_mangle]
pub unsafe extern "C" fn rk_abi_collapse_bvh2(
    bvh2_ptr: *const f32,
    node_count: usize,
) -> usize {
    if node_count == 0 || bvh2_ptr.is_null() {
        return 0;
    }
    let st = abi();
    let b2 = std::slice::from_raw_parts(bvh2_ptr, node_count * 8);
    let cw = crate::bvh_cwbvh8::collapse_bvh2_to_cwbvh8(b2, node_count);
    st.gpu_nodes_u32 = cw.nodes_u32;
    st.gpu_node_count = cw.node_count;
    st.bvh2_node_count = cw.bvh2_node_count;
    st.root_min = cw.root_min;
    st.root_max = cw.root_max;
    cw.node_count
}

#[no_mangle]
pub unsafe extern "C" fn rk_abi_build_light_bvh_raw(
    lights_ptr: *const f32,
    nlight: usize,
    em_cdf_ptr: *const f32,
    em_count: usize,
    geom_ptr: *const f32,
    attr_ptr: *const f32,
    prev_geom_ptr: *const f32,
    world_tri_count: usize,
    max_tex_dim: usize,
) -> usize {
    let st = abi();
    let ls = if nlight > 0 && !lights_ptr.is_null() {
        std::slice::from_raw_parts(lights_ptr, nlight * LIGHT_STRIDE)
    } else {
        &[]
    };
    let ec = if em_count > 0 && !em_cdf_ptr.is_null() {
        std::slice::from_raw_parts(em_cdf_ptr, em_count * 4)
    } else {
        &[]
    };
    let tg = if world_tri_count > 0 && !geom_ptr.is_null() {
        std::slice::from_raw_parts(geom_ptr, world_tri_count * TRI_GEOM_F32)
    } else {
        &[]
    };
    let ta = if world_tri_count > 0 && !attr_ptr.is_null() {
        std::slice::from_raw_parts(attr_ptr, world_tri_count * TRI_ATTR_F32)
    } else {
        &[]
    };
    let pg = if world_tri_count > 0 && !prev_geom_ptr.is_null() {
        Some(std::slice::from_raw_parts(prev_geom_ptr, world_tri_count * TRI_GEOM_F32))
    } else {
        None
    };
    let res = build_scene_light_bvh_texture(ls, ec, em_count, tg, ta, pg, world_tri_count, max_tex_dim);
    st.light_bvh_f32 = res.tex_data;
    st.light_bvh_w = res.tex_w;
    st.light_bvh_h = res.tex_h;
    st.em_count = res.em_count;
    st.em_tri_indices = res.em_tri_indices;
    st.summary_f32[10] = res.analytic_local_count as f32;
    st.summary_f32[11] = res.distant_count as f32;
    st.summary_f32[12] = res.analytic_node_count as f32;
    st.summary_f32[13] = res.emissive_node_count as f32;
    st.summary_f32[14] = res.total_texels as f32;
    res.total_texels
}

#[cfg(test)]
mod tests {
    use super::*;
    static ABI_TEST_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

    #[test]
    fn scene_abi_commit_instanced_518k_stays_under_budget() {
        let _guard = ABI_TEST_LOCK.lock().unwrap();
        unsafe {
            rk_abi_clear_blas_cache();
            rk_abi_pin(48 * 1024 * 1024);
            rk_abi_begin(0, 64);

            // 8,100 triangles per BLAS × 64 instances = 518,400 rendered triangles
            let ntri = 8_100usize;
            rk_abi_alloc_scratch(ntri * 9, ntri * 9, ntri * 6, 0, 0, 0);
            for t in 0..ntri {
                let x = (t % 90) as f32 * 0.1;
                let z = (t / 90) as f32 * 0.1;
                let b = t * 9;
                abi().scratch_pos[b..b + 9].copy_from_slice(&[
                    x, 0.0, z, x + 0.08, 0.0, z, x, 0.08, z + 0.08,
                ]);
                abi().scratch_nrm[b..b + 9].copy_from_slice(&[
                    0.0, 1.0, 0.0, 0.0, 1.0, 0.0, 0.0, 1.0, 0.0,
                ]);
                let ub = t * 6;
                abi().scratch_uv[ub..ub + 6].copy_from_slice(&[0.0, 0.0, 1.0, 0.0, 0.0, 1.0]);
            }
            let grp = [0u32, ntri as u32, 0u32, 0u32, 0u32];
            let blas_idx = rk_abi_push_blas_from_scratch(0xCAFE, 1, 1, 1, 0, 0, 0, grp.as_ptr(), 1);
            assert_eq!(blas_idx, 0);

            for i in 0..64 {
                let m = [
                    1.0, 0.0, 0.0, 0.0,
                    0.0, 1.0, 0.0, 0.0,
                    0.0, 0.0, 1.0, 0.0,
                    (i % 8) as f32 * 10.0, 0.0, (i / 8) as f32 * 10.0, 1.0,
                ];
                assert!(rk_abi_push_instance(blas_idx as usize, m.as_ptr(), m.as_ptr(), 0, -1, 1.0, 1.0, 1.0) > 0);
            }

            let mut mat = [0.0f32; MAT_STRIDE];
            mat[0] = 0.8; mat[1] = 0.8; mat[2] = 0.8; mat[4] = 0.5; mat[9] = 1.5; mat[10] = 1.0;
            mat[11..16].copy_from_slice(&[-1.0; 5]);
            rk_abi_set_materials(mat.as_ptr(), 1);
            let mut light = [0.0f32; LIGHT_STRIDE];
            light[0] = 1.0; light[4] = 3.0; light[5] = 3.0; light[6] = 3.0;
            rk_abi_set_lights(light.as_ptr(), 1);

            let nodes = rk_abi_commit(1, 0.0, 2048, 0);
            assert!(nodes > 0);
            let s = std::slice::from_raw_parts(rk_abi_summary_ptr(), 16);
            let linear_bytes = s[15] as usize;
            assert!(linear_bytes <= 50 * 1024 * 1024, "linear_bytes={} exceeded 50MB!", linear_bytes);
            assert_eq!(rk_abi_instance_count(), 64);
            assert_eq!(rk_abi_has_tlas(), 1);
        }
    }

    #[test]
    fn scene_abi_over_256_blas_and_world_motion_prev_order() {
        let _guard = ABI_TEST_LOCK.lock().unwrap();
        unsafe {
            rk_abi_clear_blas_cache();
            rk_abi_begin(2, 270);
            // Push 270 unique BLAS entries in a single frame (must NOT clear mid-frame!)
            for k in 0..270u64 {
                rk_abi_alloc_scratch(9, 9, 0, 0, 0, 0);
                abi().scratch_pos.copy_from_slice(&[0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 1.0, 0.0]);
                abi().scratch_nrm.copy_from_slice(&[0.0, 0.0, 1.0, 0.0, 0.0, 1.0, 0.0, 0.0, 1.0]);
                let grp = [0u32, 1u32, 0u32, 0u32, 0u32];
                let bi = rk_abi_push_blas_from_scratch(k + 1, 99, 1, 0, 0, 0, 0, grp.as_ptr(), 1);
                assert_eq!(bi, k as i32);
                let mut m = [1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 1.0];
                m[12] = k as f32 * 2.0;
                assert!(rk_abi_push_instance(bi as usize, m.as_ptr(), m.as_ptr(), 0, -1, 1.0, 1.0, 1.0) > 0);
            }
            let mut mat = [0.0f32; MAT_STRIDE];
            mat[0] = 0.8; mat[4] = 0.5; mat[9] = 1.5; mat[10] = 1.0;
            mat[11..16].copy_from_slice(&[-1.0; 5]);
            rk_abi_set_materials(mat.as_ptr(), 1);
            let mut light = [0.0f32; LIGHT_STRIDE];
            light[0] = 1.0; light[4] = 0.0; light[5] = 5.0; light[6] = 5.0;
            rk_abi_set_lights(light.as_ptr(), 1);
            let nodes = rk_abi_commit(1, 0.0, 2048, 0);
            assert!(nodes > 0);
            assert_eq!(rk_abi_instance_count(), 270);

            // Next frame preserves the 270 cached BLAS entries on begin (AUD-RND-14 zero thrashing),
            // then evicts unreferenced entries cleanly once committed with 0 instances
            rk_abi_begin(2, 0);
            assert_eq!(abi().blas_cache.len(), 270);
            rk_abi_alloc_scratch(18, 0, 0, 0, 0, 0);
            abi().scratch_pos.copy_from_slice(&[
                0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 1.0, 0.0,
                10.0, 0.0, 0.0, 11.0, 0.0, 0.0, 10.0, 1.0, 0.0,
            ]);
            rk_abi_push_world_pretransformed(2, 0, 0, 0, 0, 0, 1, 0);
            rk_abi_set_materials(mat.as_ptr(), 1);
            rk_abi_set_lights(light.as_ptr(), 1);
            rk_abi_commit(0, 0.5, 2048, 0);
            assert_eq!(abi().blas_cache.len(), 0);
            assert_eq!(rk_abi_prev_tris_len(), 0);

            // Frame 2 swaps triangle centroids across X=0..10 and sets shutter=0.8 -> motion-union + aligned prev_tris
            rk_abi_begin(2, 0);
            rk_abi_alloc_scratch(18, 0, 0, 0, 0, 0);
            abi().scratch_pos.copy_from_slice(&[
                10.0, 0.0, 0.0, 11.0, 0.0, 0.0, 10.0, 1.0, 0.0,
                0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 1.0, 0.0,
            ]);
            rk_abi_push_world_pretransformed(2, 0, 0, 0, 0, 0, 1, 0);
            rk_abi_set_materials(mat.as_ptr(), 1);
            rk_abi_set_lights(light.as_ptr(), 1);
            rk_abi_commit(0, 0.8, 2048, 0);
            assert_eq!(rk_abi_prev_tris_len(), 24);
            // Verify prev_tris matches BVH-reordered tri_geom! If tri_geom[i] moved from X=0 to X=10, prev[i].p0.x + cur[i].p0.x == 10.0!
            let cur = std::slice::from_raw_parts(rk_abi_gpu_geom_ptr(), 24);
            let prev = std::slice::from_raw_parts(rk_abi_prev_tris_ptr(), 24);
            assert!((cur[0] + prev[0] - 10.0).abs() < 1e-4, "tri 0 mismatch: cur={} prev={}", cur[0], prev[0]);
            assert!((cur[12] + prev[12] - 10.0).abs() < 1e-4, "tri 1 mismatch: cur={} prev={}", cur[12], prev[12]);

            // Frame 3 switches world_sig (e.g. different mesh or det flip) even with identical tri count=2 -> MUST drop prev_tris
            rk_abi_begin(2, 0);
            rk_abi_alloc_scratch(18, 0, 0, 0, 0, 0);
            abi().scratch_pos.copy_from_slice(&[
                0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 1.0, 0.0,
                10.0, 0.0, 0.0, 11.0, 0.0, 0.0, 10.0, 1.0, 0.0,
            ]);
            rk_abi_push_world_pretransformed(2, 0, 0, 0, 0, 0, 1, 0);
            rk_abi_set_world_sig(0x1234, 0x5678);
            rk_abi_set_materials(mat.as_ptr(), 1);
            rk_abi_set_lights(light.as_ptr(), 1);
            rk_abi_commit(0, 0.8, 2048, 0);
            assert_eq!(rk_abi_prev_tris_len(), 0);
        }
    }

    #[test]
    fn scene_abi_unique_518k_attr_mega_buf_under_50mb() {
        let _guard = ABI_TEST_LOCK.lock().unwrap();
        unsafe {
            rk_abi_clear_blas_cache();
            let ntri = 518_400usize;
            rk_abi_begin(ntri, 0);
            rk_abi_alloc_scratch(ntri * 9, ntri * 9, ntri * 6, 0, 0, 0);
            for t in 0..ntri {
                let x = (t % 720) as f32 * 0.05;
                let z = (t / 720) as f32 * 0.05;
                let b = t * 9;
                abi().scratch_pos[b..b + 9].copy_from_slice(&[
                    x, 0.0, z, x + 0.04, 0.0, z, x, 0.04, z + 0.04,
                ]);
                abi().scratch_nrm[b..b + 9].copy_from_slice(&[
                    0.0, 1.0, 0.0, 0.0, 1.0, 0.0, 0.0, 1.0, 0.0,
                ]);
                let ub = t * 6;
                abi().scratch_uv[ub..ub + 6].copy_from_slice(&[0.0, 0.0, 1.0, 0.0, 0.0, 1.0]);
            }
            rk_abi_push_world_pretransformed(ntri, 1, 1, 0, 0, 0, 0, 0);
            let mut mat = [0.0f32; MAT_STRIDE];
            mat[0] = 0.8; mat[4] = 0.5; mat[9] = 1.5; mat[10] = 1.0;
            mat[11..16].copy_from_slice(&[-1.0; 5]);
            rk_abi_set_materials(mat.as_ptr(), 1);
            let mut light = [0.0f32; LIGHT_STRIDE];
            light[0] = 1.0; light[4] = 1.0; light[5] = 1.0; light[6] = 1.0;
            rk_abi_set_lights(light.as_ptr(), 1);
            let nodes = rk_abi_commit(0, 0.0, 2048, 0);
            assert!(nodes > 0);
            let attr_bytes = rk_abi_gpu_attr_len() * 4;
            assert_eq!(attr_bytes, ntri * 64);
            assert!(
                attr_bytes <= 50 * 1024 * 1024,
                "518k unique SceneAttrMegaBuf attr_bytes={} exceeded 50MB",
                attr_bytes
            );
            // Release memory after test
            rk_abi_clear_blas_cache();
            rk_abi_begin(0, 0);
            rk_abi_commit(0, 0.0, 2048, 0);
        }
    }

    #[test]
    fn tlas_uv1_falls_back_to_uv0_and_large_instanced_emissive_builds_light_bvh() {
        let _guard = ABI_TEST_LOCK.lock().unwrap();
        unsafe {
            rk_abi_clear_blas_cache();
            // 12 tris per BLAS × 100 instances = 1,200 (> 1024) emissive instanced tris
            let blas_tris = 12usize;
            let inst_count = 100usize;
            rk_abi_begin(0, inst_count);
            rk_abi_alloc_scratch(blas_tris * 9, blas_tris * 9, blas_tris * 6, 0, 0, 0);
            for t in 0..blas_tris {
                let z = t as f32 * 0.02;
                let b = t * 9;
                abi().scratch_pos[b..b + 9].copy_from_slice(&[
                    0.0, 0.0, z, 0.5, 0.0, z, 0.0, 0.5, z,
                ]);
                abi().scratch_nrm[b..b + 9].copy_from_slice(&[
                    0.0, 0.0, 1.0, 0.0, 0.0, 1.0, 0.0, 0.0, 1.0,
                ]);
                let ub = t * 6;
                abi().scratch_uv[ub..ub + 6].copy_from_slice(&[0.2, 0.3, 0.8, 0.3, 0.2, 0.9]);
            }
            let grp = [0u32, blas_tris as u32, 0u32, 0u32, 0u32];
            // has_uv = 1, has_uv1 = 0 -> UV1 must fall back to UV0
            let bi = rk_abi_push_blas_from_scratch(0xEE01, 1, 1, 1, 0, 0, 0, grp.as_ptr(), 1);
            assert_eq!(bi, 0);

            for i in 0..inst_count {
                let m = [
                    1.0, 0.0, 0.0, 0.0,
                    0.0, 1.0, 0.0, 0.0,
                    0.0, 0.0, 1.0, 0.0,
                    (i % 10) as f32 * 2.0, 0.0, (i / 10) as f32 * 2.0, 1.0,
                ];
                assert!(rk_abi_push_instance(bi as usize, m.as_ptr(), m.as_ptr(), 0, -1, 1.0, 1.0, 1.0) > 0);
            }

            let mut mat = [0.0f32; MAT_STRIDE];
            mat[0] = 0.0; mat[4] = 0.5;
            mat[5] = 6.0; mat[6] = 4.0; mat[7] = 2.0; // Emissive!
            mat[9] = 1.5; mat[10] = 1.0;
            mat[11..16].copy_from_slice(&[-1.0; 5]);
            rk_abi_set_materials(mat.as_ptr(), 1);
            rk_abi_set_lights(std::ptr::null(), 0);

            let nodes = rk_abi_commit(1, 0.0, 2048, 1);
            assert!(nodes > 0);
            assert_eq!(rk_abi_em_count(), blas_tris * inst_count, "all 1200 instanced emissive tris must populate LightBVH");
            assert!(rk_abi_light_bvh_len() > 8);
            // Verify world-space CpuTlas has zero expanded world triangles
            let sc = crate::scene().expect("CPU scene synced");
            assert!(sc.bvh.tris.is_empty(), "CpuTlas must keep scene.bvh.tris empty");
            let tlas = sc.cpu_tlas.as_ref().expect("cpu_tlas populated");
            assert_eq!(tlas.instances.len(), inst_count);
            assert_eq!(tlas.blases[0].uv1s[0][0], [0.2f32, 0.3f32].map(|v| f32::from(crate::tlas::f16_to_f32(crate::tlas::f32_to_f16(v)))));

            // Cleanup
            rk_abi_clear_blas_cache();
            rk_abi_begin(0, 0);
            rk_abi_commit(0, 0.0, 2048, 0);
        }
    }

    #[test]
    fn aud_rnd_04_gpu_abi_instanced_emissive_meta() {
        let _guard = ABI_TEST_LOCK.lock().unwrap();
        unsafe {
            rk_abi_clear_blas_cache();
            rk_abi_pin(16 * 1024 * 1024);
            rk_abi_begin(0, 4);
            rk_abi_alloc_scratch(18, 18, 12, 0, 0, 0);
            abi().scratch_pos[..18].copy_from_slice(&[
                0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 1.0, 0.0,
                0.0, 0.0, 1.0, 1.0, 0.0, 1.0, 0.0, 1.0, 1.0,
            ]);
            abi().scratch_nrm[..18].copy_from_slice(&[0.0, 0.0, 1.0].repeat(6));
            abi().scratch_uv[..12].copy_from_slice(&[0.0, 0.0, 1.0, 0.0, 0.0, 1.0, 0.0, 0.0, 1.0, 0.0, 0.0, 1.0]);
            let grp = [0u32, 2u32, 0u32, 0u32, 0u32];
            let blas_idx = rk_abi_push_blas_from_scratch(0xE111, 1, 1, 1, 0, 0, 0, grp.as_ptr(), 1);
            assert!(blas_idx >= 0);
            let m0 = [1.0,0.0,0.0,0.0, 0.0,1.0,0.0,0.0, 0.0,0.0,1.0,0.0, 0.0,0.0,0.0,1.0];
            let m1 = [1.0,0.0,0.0,0.0, 0.0,1.0,0.0,0.0, 0.0,0.0,1.0,0.0, 4.0,0.0,0.0,1.0];
            rk_abi_push_instance(blas_idx as usize, m0.as_ptr(), m0.as_ptr(), 0, -1, 1.0, 1.0, 1.0);
            rk_abi_push_instance(blas_idx as usize, m1.as_ptr(), m1.as_ptr(), 0, -1, 1.0, 1.0, 1.0);

            let mut mat = [0.0f32; MAT_STRIDE];
            mat[5] = 4.0; mat[6] = 2.0; mat[7] = 1.0; mat[10] = 1.0;
            mat[11..16].copy_from_slice(&[-1.0; 5]);
            rk_abi_set_materials(mat.as_ptr(), 1);
            rk_abi_set_lights(std::ptr::null(), 0);
            let nodes = rk_abi_commit(1, 0.0, 2048, 0);
            assert!(nodes > 0);
            assert_eq!(rk_abi_em_count(), 4);

            let inst_tex = std::slice::from_raw_parts(rk_abi_inst_tex_ptr(), rk_abi_inst_tex_len());
            let attrs = std::slice::from_raw_parts(rk_abi_gpu_attr_ptr(), rk_abi_gpu_attr_len());
            let em_bases: Vec<f32> = (0..2).map(|i| inst_tex[i * 48 + 31]).collect();
            assert!(em_bases.iter().all(|&b| b >= 1.0), "inst_tex[* + 31] must hold 1-based emissive base, got {:?}", em_bases);
            assert!(attrs[11] >= 1.0 && attrs[TRI_ATTR_F32 + 11] >= 1.0,
                "BLAS triangles must carry 1-based local emissive ordinals, got [{}, {}]", attrs[11], attrs[TRI_ATTR_F32 + 11]);

            rk_abi_clear_blas_cache();
            rk_abi_begin(0, 0);
            rk_abi_commit(0, 0.0, 2048, 0);
        }
    }

    #[test]
    fn blas_cache_retains_active_entries_over_256_and_evicts_unused() {
        let _guard = ABI_TEST_LOCK.lock().unwrap();
        unsafe {
            rk_abi_clear_blas_cache();
            let ident = [1.0,0.0,0.0,0.0, 0.0,1.0,0.0,0.0, 0.0,0.0,1.0,0.0, 0.0,0.0,0.0,1.0];
            let mut mat = [0.0f32; MAT_STRIDE];
            mat[0] = 0.8; mat[1] = 0.8; mat[2] = 0.8; mat[10] = 1.0;
            mat[11..16].copy_from_slice(&[-1.0; 5]);
            let pos = [0.0f32, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 1.0, 0.0];
            let nrm = [0.0f32, 0.0, 1.0, 0.0, 0.0, 1.0, 0.0, 0.0, 1.0];
            let uv = [0.0f32; 6];
            let grp = [0u32, 1u32, 0u32, 0u32, 0u32];

            // Frame 1: 300 unique meshes > 256 threshold
            rk_abi_begin(0, 300);
            for k in 0..300u64 {
                rk_abi_alloc_scratch(9, 9, 6, 0, 0, 0);
                abi().scratch_pos[..9].copy_from_slice(&pos);
                abi().scratch_nrm[..9].copy_from_slice(&nrm);
                abi().scratch_uv[..6].copy_from_slice(&uv);
                let bi = rk_abi_push_blas_from_scratch(0xA000 + k, 1, 1, 1, 0, 0, 0, grp.as_ptr(), 1);
                assert!(bi >= 0);
                rk_abi_push_instance(bi as usize, ident.as_ptr(), ident.as_ptr(), 0, -1, 1.0, 1.0, 1.0);
            }
            rk_abi_set_materials(mat.as_ptr(), 1);
            rk_abi_set_lights(std::ptr::null(), 0);
            assert!(rk_abi_commit(1, 0.0, 2048, 0) > 0);
            assert_eq!(abi().blas_cache.len(), 300, "All 300 active BLAS entries must be retained");

            // Frame 2: next rk_abi_begin must NOT wipe the 300 cached entries
            rk_abi_begin(0, 300);
            assert_eq!(rk_abi_find_blas(0xA000 + 299, 1), 299, "300th BLAS must still hit cache on next frame");

            // Switch to 2 meshes: commit must evict the 298 unreferenced BLAS entries
            for k in 0..2u64 {
                let bi = rk_abi_find_blas(0xA000 + k, 1);
                assert!(bi >= 0);
                rk_abi_push_instance(bi as usize, ident.as_ptr(), ident.as_ptr(), 0, -1, 1.0, 1.0, 1.0);
            }
            rk_abi_set_materials(mat.as_ptr(), 1);
            rk_abi_set_lights(std::ptr::null(), 0);
            assert!(rk_abi_commit(1, 0.0, 2048, 0) > 0);
            assert_eq!(abi().blas_cache.len(), 2, "Unreferenced BLAS entries must be evicted on commit");

            rk_abi_clear_blas_cache();
            rk_abi_begin(0, 0);
            rk_abi_commit(0, 0.0, 2048, 0);
        }
    }
}

use std::collections::HashMap;
use std::slice;

use crate::{get_buffers, get_buffers_mut};

const QUANT_POS: f64 = 1e5;
const QUANT_UV: f64 = 1e5;

struct Dsu {
    parent: Vec<usize>,
}

impl Dsu {
    fn new(n: usize) -> Self {
        Self {
            parent: (0..n).collect(),
        }
    }

    fn find(&mut self, mut x: usize) -> usize {
        while self.parent[x] != x {
            let p = self.parent[x];
            self.parent[x] = self.parent[p];
            x = p;
        }
        x
    }

    fn union(&mut self, a: usize, b: usize) {
        let ra = self.find(a);
        let rb = self.find(b);
        if ra != rb {
            if ra < rb {
                self.parent[rb] = ra;
            } else {
                self.parent[ra] = rb;
            }
        }
    }
}

#[inline(always)]
fn hash_mix_u64(mut x: u64) -> u64 {
    x ^= x >> 33;
    x = x.wrapping_mul(0xff51afd7ed558ccd);
    x ^= x >> 33;
    x = x.wrapping_mul(0xc4ceb9fe1a85ec53);
    x ^ (x >> 33)
}

#[inline(always)]
fn quant_i64(v: f64, scale: f64) -> i64 {
    if !v.is_finite() {
        return 0;
    }
    (v * scale).round() as i64
}

#[inline(always)]
fn vertex_pos_uv_key(px: f64, py: f64, pz: f64, u: f64, v: f64) -> u64 {
    let qx = quant_i64(px, QUANT_POS) as u64;
    let qy = quant_i64(py, QUANT_POS) as u64;
    let qz = quant_i64(pz, QUANT_POS) as u64;
    let qu = quant_i64(u, QUANT_UV) as u64;
    let qv = quant_i64(v, QUANT_UV) as u64;
    let h1 = hash_mix_u64(qx.wrapping_mul(0x9e3779b97f4a7c15) ^ qy.rotate_left(21) ^ qz.rotate_left(42));
    let h2 = hash_mix_u64(qu.wrapping_mul(0xbf58476d1ce4e5b9) ^ qv.rotate_left(31));
    hash_mix_u64(h1 ^ h2.rotate_left(17))
}

#[inline(always)]
fn edge_key(ka: u64, kb: u64) -> (u64, u64) {
    if ka <= kb { (ka, kb) } else { (kb, ka) }
}

#[inline(always)]
fn tri_vertex_indices(t: usize, indices: Option<&[u32]>) -> (usize, usize, usize) {
    if let Some(idx) = indices {
        (idx[t * 3] as usize, idx[t * 3 + 1] as usize, idx[t * 3 + 2] as usize)
    } else {
        (t * 3, t * 3 + 1, t * 3 + 2)
    }
}

#[no_mangle]
pub extern "C" fn mesh_kernel_get_out_uv_metrics_ptr() -> *const f64 {
    get_buffers().uv_metrics.as_ptr()
}

/// Fused single-pass SOTA UV quality diagnostic kernel.
/// Writes 16 f64 metrics into `BUFFERS.uv_metrics`:
/// [0] triangle_count
/// [1] islands
/// [2] flipped_triangles
/// [3] out_of_bounds_count
/// [4] min_u
/// [5] min_v
/// [6] max_u
/// [7] max_v
/// [8] utilization (total UV area across all triangles)
/// [9] angle_stretch_mean
/// [10] angle_stretch_max
/// [11] area_stretch_mean
/// [12] area_stretch_max
/// [13] texel_density_mean (px/unit at texture_res)
/// [14] texel_density_min (per-island min px/unit)
/// [15] texel_density_max (per-island max px/unit)
#[no_mangle]
pub extern "C" fn mesh_kernel_uv_diagnose(
    pos_ptr: *const f32,
    pos_len: usize,
    uv_ptr: *const f32,
    uv_len: usize,
    idx_ptr: *const u32,
    idx_len: usize,
    texture_res: f32,
) -> u32 {
    if pos_ptr.is_null() || uv_ptr.is_null() || pos_len < 9 || uv_len < 6 {
        return 0;
    }
    if !texture_res.is_finite() || texture_res <= 0.0 {
        return 0;
    }
    let positions = unsafe { slice::from_raw_parts(pos_ptr, pos_len) };
    let uvs = unsafe { slice::from_raw_parts(uv_ptr, uv_len) };
    let v_count = (pos_len / 3).min(uv_len / 2);
    let indices = if !idx_ptr.is_null() && idx_len >= 3 {
        Some(unsafe { slice::from_raw_parts(idx_ptr, idx_len) })
    } else {
        None
    };

    let tri_count = match indices {
        Some(idx) => idx.len() / 3,
        None => v_count / 3,
    };
    if tri_count == 0 {
        return 0;
    }

    let mut min_u = f64::INFINITY;
    let mut min_v = f64::INFINITY;
    let mut max_u = f64::NEG_INFINITY;
    let mut max_v = f64::NEG_INFINITY;
    let mut oob_count: usize = 0;

    for i in 0..v_count {
        let u = uvs[i * 2] as f64;
        let v = uvs[i * 2 + 1] as f64;
        if !u.is_finite() || !v.is_finite() {
            oob_count += 1;
            continue;
        }
        if u < min_u { min_u = u; }
        if u > max_u { max_u = u; }
        if v < min_v { min_v = v; }
        if v > max_v { max_v = v; }
        if u < -1e-5 || u > 1.0 + 1e-5 || v < -1e-5 || v > 1.0 + 1e-5 {
            oob_count += 1;
        }
    }

    let mut tri_a3 = vec![0.0_f64; tri_count];
    let mut tri_a2 = vec![0.0_f64; tri_count];
    let mut total_a3 = 0.0_f64;
    let mut total_a2 = 0.0_f64;
    let mut flipped: usize = 0;
    let mut angle_sum = 0.0_f64;
    let mut angle_max = 0.0_f64;

    let mut dsu = Dsu::new(tri_count);
    let mut edge_owner: HashMap<(u64, u64), usize> = HashMap::with_capacity(tri_count * 2);

    for t in 0..tri_count {
        let (i0, i1, i2) = tri_vertex_indices(t, indices);
        if i0 >= v_count || i1 >= v_count || i2 >= v_count {
            return 0;
        }

        let p0x = positions[i0 * 3] as f64;
        let p0y = positions[i0 * 3 + 1] as f64;
        let p0z = positions[i0 * 3 + 2] as f64;
        let p1x = positions[i1 * 3] as f64;
        let p1y = positions[i1 * 3 + 1] as f64;
        let p1z = positions[i1 * 3 + 2] as f64;
        let p2x = positions[i2 * 3] as f64;
        let p2y = positions[i2 * 3 + 1] as f64;
        let p2z = positions[i2 * 3 + 2] as f64;

        let u0 = uvs[i0 * 2] as f64;
        let v0 = uvs[i0 * 2 + 1] as f64;
        let u1 = uvs[i1 * 2] as f64;
        let v1 = uvs[i1 * 2 + 1] as f64;
        let u2 = uvs[i2 * 2] as f64;
        let v2 = uvs[i2 * 2 + 1] as f64;

        if ![p0x, p0y, p0z, p1x, p1y, p1z, p2x, p2y, p2z, u0, v0, u1, v1, u2, v2]
            .iter()
            .all(|x| x.is_finite())
        {
            angle_sum += 1.0;
            angle_max = 1.0;
            continue;
        }

        let e1x = p1x - p0x;
        let e1y = p1y - p0y;
        let e1z = p1z - p0z;
        let e2x = p2x - p0x;
        let e2y = p2y - p0y;
        let e2z = p2z - p0z;
        let cx = e1y * e2z - e1z * e2y;
        let cy = e1z * e2x - e1x * e2z;
        let cz = e1x * e2y - e1y * e2x;
        let a3 = 0.5 * (cx * cx + cy * cy + cz * cz).sqrt();
        tri_a3[t] = a3;
        total_a3 += a3;

        let signed_2a = (u1 - u0) * (v2 - v0) - (u2 - u0) * (v1 - v0);
        if signed_2a < -1e-9 {
            flipped += 1;
        }
        let a2 = 0.5 * signed_2a.abs();
        tri_a2[t] = a2;
        total_a2 += a2;

        // Angle stretch (matches js/core/geometry/uv-unwrap.js computeUVStretch 'angle')
        let l3a = (e1x * e1x + e1y * e1y + e1z * e1z).sqrt().max(1e-8);
        let d12x = p2x - p1x;
        let d12y = p2y - p1y;
        let d12z = p2z - p1z;
        let l3b = (d12x * d12x + d12y * d12y + d12z * d12z).sqrt().max(1e-8);
        let l3c = (e2x * e2x + e2y * e2y + e2z * e2z).sqrt().max(1e-8);

        let l2a = (u1 - u0).hypot(v1 - v0).max(1e-8);
        let l2b = (u2 - u1).hypot(v2 - v1).max(1e-8);
        let l2c = (u0 - u2).hypot(v0 - v2).max(1e-8);

        let cos3_0 = (l3a * l3a + l3c * l3c - l3b * l3b) / (2.0 * l3a * l3c);
        let cos3_1 = (l3a * l3a + l3b * l3b - l3c * l3c) / (2.0 * l3a * l3b);
        let cos3_2 = (l3b * l3b + l3c * l3c - l3a * l3a) / (2.0 * l3b * l3c);

        let cos2_0 = (l2a * l2a + l2c * l2c - l2b * l2b) / (2.0 * l2a * l2c);
        let cos2_1 = (l2a * l2a + l2b * l2b - l2c * l2c) / (2.0 * l2a * l2b);
        let cos2_2 = (l2b * l2b + l2c * l2c - l2a * l2a) / (2.0 * l2b * l2c);

        let err = ((cos3_0 - cos2_0).abs() + (cos3_1 - cos2_1).abs() + (cos3_2 - cos2_2).abs()) / 1.5;
        let angle_score = if err.is_finite() { err.clamp(0.0, 1.0) } else { 1.0 };
        angle_sum += angle_score;
        if angle_score > angle_max {
            angle_max = angle_score;
        }

        // Shared UV+3D edge union-find for island count & per-island texel density
        let k0 = vertex_pos_uv_key(p0x, p0y, p0z, u0, v0);
        let k1 = vertex_pos_uv_key(p1x, p1y, p1z, u1, v1);
        let k2 = vertex_pos_uv_key(p2x, p2y, p2z, u2, v2);
        let edges = [(k0, k1), (k1, k2), (k2, k0)];
        for &(ka, kb) in &edges {
            if ka == kb {
                continue;
            }
            let ek = edge_key(ka, kb);
            if let Some(&prev_t) = edge_owner.get(&ek) {
                dsu.union(t, prev_t);
            } else {
                edge_owner.insert(ek, t);
            }
        }
    }

    let ideal_ratio = total_a2 / total_a3.max(1e-12);
    let mut area_sum = 0.0_f64;
    let mut area_max = 0.0_f64;
    let mut island_areas: HashMap<usize, (f64, f64)> = HashMap::new();

    for t in 0..tri_count {
        let area_score = if !tri_a3[t].is_finite() || !tri_a2[t].is_finite() || tri_a3[t] <= 1e-12 || ideal_ratio <= 1e-12 {
            1.0
        } else {
            let rel = tri_a2[t] / (tri_a3[t] * ideal_ratio);
            let ratio = rel.max(1.0 / rel.max(1e-6));
            let s = ratio.log2() * 0.5;
            if s.is_finite() { s.clamp(0.0, 1.0) } else { 1.0 }
        };
        area_sum += area_score;
        if area_score > area_max {
            area_max = area_score;
        }

        let root = dsu.find(t);
        let entry = island_areas.entry(root).or_insert((0.0, 0.0));
        entry.0 += tri_a3[t];
        entry.1 += tri_a2[t];
    }

    let res = (texture_res as f64).max(1.0);
    let td_mean = if total_a3 > 1e-12 {
        (total_a2 / total_a3).sqrt() * res
    } else {
        0.0
    };
    let mut td_min = f64::INFINITY;
    let mut td_max = 0.0_f64;
    for &(ia3, ia2) in island_areas.values() {
        if ia3 <= 1e-12 {
            continue;
        }
        let td = (ia2 / ia3).sqrt() * res;
        if td < td_min { td_min = td; }
        if td > td_max { td_max = td; }
    }
    if !td_min.is_finite() {
        td_min = 0.0;
    }

    let inv_tris = 1.0 / (tri_count as f64);
    let bufs = get_buffers_mut();
    bufs.uv_metrics = [
        tri_count as f64,
        island_areas.len() as f64,
        flipped as f64,
        oob_count as f64,
        if min_u.is_finite() { min_u } else { 0.0 },
        if min_v.is_finite() { min_v } else { 0.0 },
        if max_u.is_finite() { max_u } else { 0.0 },
        if max_v.is_finite() { max_v } else { 0.0 },
        total_a2,
        angle_sum * inv_tris,
        angle_max,
        area_sum * inv_tris,
        area_max,
        td_mean,
        td_min,
        td_max,
    ];
    1
}

/// Solves a single LSCM (Least Squares Conformal Maps) island in Rust using CSR
/// normal equations and Jacobi-preconditioned Conjugate Gradient (f64).
/// Output UVs (`v_count * 2` f32) are written into `BUFFERS.uvs`.
#[no_mangle]
pub extern "C" fn mesh_kernel_uv_lscm_island(
    pos_ptr: *const f32,
    v_count: usize,
    tris_ptr: *const u32,
    tri_count: usize,
    pin_flags_ptr: *const u8,
    pin_uvs_ptr: *const f32,
    used_user_pins: u32,
) -> u32 {
    if pos_ptr.is_null()
        || tris_ptr.is_null()
        || pin_flags_ptr.is_null()
        || pin_uvs_ptr.is_null()
        || v_count == 0
        || tri_count == 0
    {
        return 0;
    }

    let pos_len = match v_count.checked_mul(3) { Some(v) => v, None => return 0 };
    let tri_len = match tri_count.checked_mul(3) { Some(v) => v, None => return 0 };
    let uv_len = match v_count.checked_mul(2) { Some(v) => v, None => return 0 };

    let positions = unsafe { slice::from_raw_parts(pos_ptr, pos_len) };
    let tris = unsafe { slice::from_raw_parts(tris_ptr, tri_len) };
    let pin_flags = unsafe { slice::from_raw_parts(pin_flags_ptr, v_count) };
    let pin_uvs = unsafe { slice::from_raw_parts(pin_uvs_ptr, uv_len) };

    for &coord in positions {
        if !coord.is_finite() {
            return 0;
        }
    }
    for &idx in tris {
        if (idx as usize) >= v_count {
            return 0;
        }
    }

    let mut u_out = vec![0.0_f64; v_count];
    let mut v_out = vec![0.0_f64; v_count];
    let mut free_slot = vec![-1_i32; v_count];
    let mut free_count: usize = 0;

    for i in 0..v_count {
        if pin_flags[i] != 0 {
            let pu = pin_uvs[i * 2] as f64;
            let pv = pin_uvs[i * 2 + 1] as f64;
            if !pu.is_finite() || !pv.is_finite() {
                return 0;
            }
            u_out[i] = pu;
            v_out[i] = pv;
        } else {
            free_slot[i] = free_count as i32;
            free_count += 1;
        }
    }

    if free_count > 0 {
        let dim = free_count * 2;
        let mut mat_rows: Vec<Vec<(usize, f64)>> = vec![Vec::with_capacity(14); dim];
        let mut rhs = vec![0.0_f64; dim];

        #[inline(always)]
        fn add_entry(rows: &mut [Vec<(usize, f64)>], r: usize, c: usize, val: f64) {
            let row = &mut rows[r];
            for item in row.iter_mut() {
                if item.0 == c {
                    item.1 += val;
                    return;
                }
            }
            row.push((c, val));
        }

        for t in 0..tri_count {
            let i0 = tris[t * 3] as usize;
            let i1 = tris[t * 3 + 1] as usize;
            let i2 = tris[t * 3 + 2] as usize;
            if i0 >= v_count || i1 >= v_count || i2 >= v_count {
                return 0;
            }

            let p0x = positions[i0 * 3] as f64;
            let p0y = positions[i0 * 3 + 1] as f64;
            let p0z = positions[i0 * 3 + 2] as f64;
            let e01x = positions[i1 * 3] as f64 - p0x;
            let e01y = positions[i1 * 3 + 1] as f64 - p0y;
            let e01z = positions[i1 * 3 + 2] as f64 - p0z;
            let e02x = positions[i2 * 3] as f64 - p0x;
            let e02y = positions[i2 * 3 + 1] as f64 - p0y;
            let e02z = positions[i2 * 3 + 2] as f64 - p0z;

            let l01 = (e01x * e01x + e01y * e01y + e01z * e01z).sqrt();
            if l01 < 1e-10 {
                continue;
            }
            let tx = e01x / l01;
            let ty = e01y / l01;
            let tz = e01z / l01;

            let nx_c = ty * e02z - tz * e02y;
            let ny_c = tz * e02x - tx * e02z;
            let nz_c = tx * e02y - ty * e02x;
            let h = (nx_c * nx_c + ny_c * ny_c + nz_c * nz_c).sqrt();
            if h < 1e-10 {
                continue;
            }
            let nnx = nx_c / h;
            let nny = ny_c / h;
            let nnz = nz_c / h;

            let bx = nny * tz - nnz * ty;
            let by = nnz * tx - nnx * tz;
            let bz = nnx * ty - nny * tx;

            let x1 = l01;
            let x2 = e02x * tx + e02y * ty + e02z * tz;
            let y2 = e02x * bx + e02y * by + e02z * bz;
            let two_a = x1 * y2;
            if two_a.abs() < 1e-10 {
                continue;
            }
            let inv_sqrt = 1.0 / two_a.abs().sqrt();

            let nx = [-y2 * inv_sqrt, y2 * inv_sqrt, 0.0];
            let ny = [(x2 - x1) * inv_sqrt, -x2 * inv_sqrt, x1 * inv_sqrt];
            let idxs = [i0, i1, i2];

            for row_id in 0..2 {
                let mut free_cols = [(0_usize, 0.0_f64); 6];
                let mut fc_len: usize = 0;
                let mut pin_const = 0.0_f64;

                for k in 0..3 {
                    let li = idxs[k];
                    let cu = if row_id == 0 { nx[k] } else { ny[k] };
                    let cv = if row_id == 0 { -ny[k] } else { nx[k] };
                    let slot = free_slot[li];
                    if slot >= 0 {
                        let s = slot as usize;
                        free_cols[fc_len] = (s * 2, cu);
                        fc_len += 1;
                        free_cols[fc_len] = (s * 2 + 1, cv);
                        fc_len += 1;
                    } else {
                        pin_const += cu * u_out[li] + cv * v_out[li];
                    }
                }

                for a_idx in 0..fc_len {
                    let (r, vr) = free_cols[a_idx];
                    rhs[r] -= vr * pin_const;
                    for b_idx in 0..fc_len {
                        let (c, vc) = free_cols[b_idx];
                        add_entry(&mut mat_rows, r, c, vr * vc);
                    }
                }
            }
        }

        // Tikhonov regularization for strict positive definiteness
        for i in 0..dim {
            add_entry(&mut mat_rows, i, i, 1e-8);
        }

        // Compact CSR representation
        let mut row_ptr = Vec::with_capacity(dim + 1);
        let mut nnz: usize = 0;
        for row in &mat_rows {
            row_ptr.push(nnz);
            nnz += row.len();
        }
        row_ptr.push(nnz);

        let mut col_idx = Vec::with_capacity(nnz);
        let mut vals = Vec::with_capacity(nnz);
        let mut inv_diag = vec![1.0_f64; dim];
        for (i, row) in mat_rows.iter().enumerate() {
            for &(c, val) in row {
                col_idx.push(c);
                vals.push(val);
                if c == i {
                    inv_diag[i] = if val.abs() > 1e-14 { 1.0 / val } else { 1.0 };
                }
            }
        }

        // Jacobi-Preconditioned Conjugate Gradient
        let mut x = vec![0.0_f64; dim];
        let mut r = rhs.clone();
        let mut z = vec![0.0_f64; dim];
        let mut p = vec![0.0_f64; dim];
        let mut ap = vec![0.0_f64; dim];

        let mut rz_old = 0.0_f64;
        let mut b_norm = 0.0_f64;
        for i in 0..dim {
            z[i] = inv_diag[i] * r[i];
            p[i] = z[i];
            rz_old += r[i] * z[i];
            b_norm += rhs[i] * rhs[i];
        }

        let max_iter = (dim * 3).max(400);
        let tol_sq = 1e-12 * b_norm.max(1.0);

        for _ in 0..max_iter {
            if rz_old <= tol_sq {
                break;
            }
            let mut p_ap = 0.0_f64;
            for i in 0..dim {
                let mut sum = 0.0_f64;
                let start = row_ptr[i];
                let end = row_ptr[i + 1];
                for k in start..end {
                    sum += vals[k] * p[col_idx[k]];
                }
                ap[i] = sum;
                p_ap += p[i] * sum;
            }
            if p_ap.abs() < 1e-20 {
                break;
            }
            let alpha = rz_old / p_ap;
            let mut rz_new = 0.0_f64;
            let mut r_norm_sq = 0.0_f64;
            for i in 0..dim {
                x[i] += alpha * p[i];
                r[i] -= alpha * ap[i];
                r_norm_sq += r[i] * r[i];
                z[i] = inv_diag[i] * r[i];
                rz_new += r[i] * z[i];
            }
            if r_norm_sq <= tol_sq {
                break;
            }
            let beta = rz_new / rz_old.max(1e-20);
            for i in 0..dim {
                p[i] = z[i] + beta * p[i];
            }
            rz_old = rz_new;
        }

        for li in 0..v_count {
            let slot = free_slot[li];
            if slot >= 0 {
                let s = slot as usize;
                u_out[li] = if x[s * 2].is_finite() { x[s * 2] } else { 0.0 };
                v_out[li] = if x[s * 2 + 1].is_finite() { x[s * 2 + 1] } else { 0.0 };
            }
        }
    }

    if used_user_pins == 0 {
        let mut signed_area = 0.0_f64;
        for t in 0..tri_count {
            let a = tris[t * 3] as usize;
            let b = tris[t * 3 + 1] as usize;
            let c = tris[t * 3 + 2] as usize;
            signed_area += (u_out[b] - u_out[a]) * (v_out[c] - v_out[a])
                - (u_out[c] - u_out[a]) * (v_out[b] - v_out[a]);
        }
        if signed_area < 0.0 {
            for i in 0..v_count {
                u_out[i] = -u_out[i];
            }
        }
    }

    let bufs = get_buffers_mut();
    bufs.uvs.clear();
    bufs.uvs.reserve(v_count * 2);
    for i in 0..v_count {
        bufs.uvs.push(u_out[i] as f32);
        bufs.uvs.push(v_out[i] as f32);
    }
    1
}

/// Fast UV island packing + optional texel-density equalization (`averageScale`) in Rust.
/// `flags`: bit 0 = rotate (0/90 deg), bit 1 = average_scale.
/// Writes packed UVs (`v_count * 2` f32) into `BUFFERS.uvs`, writes `packingScale`
/// into `BUFFERS.uv_metrics[0]`, and returns island count (0 if invalid or margin overflows).
#[no_mangle]
pub extern "C" fn mesh_kernel_uv_pack(
    pos_ptr: *const f32,
    pos_len: usize,
    uv_ptr: *const f32,
    uv_len: usize,
    idx_ptr: *const u32,
    idx_len: usize,
    margin: f32,
    flags: u32,
) -> u32 {
    if pos_ptr.is_null() || uv_ptr.is_null() || pos_len < 9 || uv_len < 6 {
        return 0;
    }
    let m = margin as f64;
    if !m.is_finite() || m < 0.0 || m >= 0.49 {
        return 0;
    }

    let positions = unsafe { slice::from_raw_parts(pos_ptr, pos_len) };
    let uvs_in = unsafe { slice::from_raw_parts(uv_ptr, uv_len) };
    let v_count = (pos_len / 3).min(uv_len / 2);
    for i in 0..(v_count * 3) {
        if !positions[i].is_finite() {
            return 0;
        }
    }
    for i in 0..(v_count * 2) {
        if !uvs_in[i].is_finite() {
            return 0;
        }
    }
    let indices = if !idx_ptr.is_null() && idx_len >= 3 {
        Some(unsafe { slice::from_raw_parts(idx_ptr, idx_len) })
    } else {
        None
    };

    let tri_count = match indices {
        Some(idx) => idx.len() / 3,
        None => v_count / 3,
    };
    if tri_count == 0 {
        return 0;
    }

    let allow_rotate = (flags & 1) != 0;
    let average_scale = (flags & 2) != 0;

    let mut dsu = Dsu::new(tri_count);
    let mut edge_owner: HashMap<(u64, u64), usize> = HashMap::with_capacity(tri_count * 2);
    let mut tri_a3 = vec![0.0_f64; tri_count];
    let mut tri_a2 = vec![0.0_f64; tri_count];

    for t in 0..tri_count {
        let (i0, i1, i2) = tri_vertex_indices(t, indices);
        if i0 >= v_count || i1 >= v_count || i2 >= v_count {
            return 0;
        }
        let p0x = positions[i0 * 3] as f64;
        let p0y = positions[i0 * 3 + 1] as f64;
        let p0z = positions[i0 * 3 + 2] as f64;
        let p1x = positions[i1 * 3] as f64;
        let p1y = positions[i1 * 3 + 1] as f64;
        let p1z = positions[i1 * 3 + 2] as f64;
        let p2x = positions[i2 * 3] as f64;
        let p2y = positions[i2 * 3 + 1] as f64;
        let p2z = positions[i2 * 3 + 2] as f64;

        let u0 = uvs_in[i0 * 2] as f64;
        let v0 = uvs_in[i0 * 2 + 1] as f64;
        let u1 = uvs_in[i1 * 2] as f64;
        let v1 = uvs_in[i1 * 2 + 1] as f64;
        let u2 = uvs_in[i2 * 2] as f64;
        let v2 = uvs_in[i2 * 2 + 1] as f64;

        let e1x = p1x - p0x;
        let e1y = p1y - p0y;
        let e1z = p1z - p0z;
        let e2x = p2x - p0x;
        let e2y = p2y - p0y;
        let e2z = p2z - p0z;
        let cx = e1y * e2z - e1z * e2y;
        let cy = e1z * e2x - e1x * e2z;
        let cz = e1x * e2y - e1y * e2x;
        tri_a3[t] = 0.5 * (cx * cx + cy * cy + cz * cz).sqrt();
        tri_a2[t] = 0.5 * ((u1 - u0) * (v2 - v0) - (u2 - u0) * (v1 - v0)).abs();

        let k0 = vertex_pos_uv_key(p0x, p0y, p0z, u0, v0);
        let k1 = vertex_pos_uv_key(p1x, p1y, p1z, u1, v1);
        let k2 = vertex_pos_uv_key(p2x, p2y, p2z, u2, v2);
        for &(ka, kb) in &[(k0, k1), (k1, k2), (k2, k0)] {
            if ka == kb { continue; }
            let ek = edge_key(ka, kb);
            if let Some(&prev_t) = edge_owner.get(&ek) {
                dsu.union(t, prev_t);
            } else {
                edge_owner.insert(ek, t);
            }
        }
    }

    struct Island {
        first_tri: usize,
        verts: Vec<usize>,
        area3: f64,
        area2: f64,
        min_u: f64,
        min_v: f64,
        max_u: f64,
        max_v: f64,
    }

    let mut root_to_id: HashMap<usize, usize> = HashMap::new();
    let mut islands: Vec<Island> = Vec::new();
    let mut vert_island = vec![usize::MAX; v_count];

    for t in 0..tri_count {
        let root = dsu.find(t);
        let id = *root_to_id.entry(root).or_insert_with(|| {
            let next_id = islands.len();
            islands.push(Island {
                first_tri: t,
                verts: Vec::new(),
                area3: 0.0,
                area2: 0.0,
                min_u: f64::INFINITY,
                min_v: f64::INFINITY,
                max_u: f64::NEG_INFINITY,
                max_v: f64::NEG_INFINITY,
            });
            next_id
        });
        islands[id].area3 += tri_a3[t];
        islands[id].area2 += tri_a2[t];

        let (i0, i1, i2) = tri_vertex_indices(t, indices);
        for &vi in &[i0, i1, i2] {
            if vert_island[vi] == usize::MAX {
                vert_island[vi] = id;
                islands[id].verts.push(vi);
            } else if vert_island[vi] != id {
                // Vertex shared across two distinct UV islands — caller must split vertices first.
                return 0;
            }
        }
    }

    let mut work_uv = vec![0.0_f64; v_count * 2];
    for i in 0..(v_count * 2) {
        work_uv[i] = uvs_in[i] as f64;
    }

    if average_scale && islands.len() > 1 {
        let mut total_a3 = 0.0_f64;
        let mut total_a2 = 0.0_f64;
        for isl in &islands {
            total_a3 += isl.area3;
            total_a2 += isl.area2;
        }
        if total_a3 > 1e-12 && total_a2 > 1e-12 {
            let target_ratio = total_a2 / total_a3;
            for isl in &islands {
                if isl.area3 <= 1e-12 || isl.area2 <= 1e-12 {
                    continue;
                }
                let ratio = isl.area2 / isl.area3;
                let factor = (target_ratio / ratio).sqrt().clamp(0.05, 20.0);
                if (factor - 1.0).abs() > 1e-6 {
                    for &vi in &isl.verts {
                        work_uv[vi * 2] *= factor;
                        work_uv[vi * 2 + 1] *= factor;
                    }
                }
            }
        }
    }

    let mut extent = 1e-12_f64;
    for isl in &mut islands {
        for &vi in &isl.verts {
            let u = work_uv[vi * 2];
            let v = work_uv[vi * 2 + 1];
            if u < isl.min_u { isl.min_u = u; }
            if u > isl.max_u { isl.max_u = u; }
            if v < isl.min_v { isl.min_v = v; }
            if v > isl.max_v { isl.max_v = v; }
        }
        let w = (isl.max_u - isl.min_u).max(0.0);
        let h = (isl.max_v - isl.min_v).max(0.0);
        if w > extent { extent = w; }
        if h > extent { extent = h; }
    }

    struct RectItem {
        island_idx: usize,
        rotated: bool,
        width: f64,
        height: f64,
        first_tri: usize,
    }

    let mut rects: Vec<RectItem> = islands
        .iter()
        .enumerate()
        .map(|(idx, isl)| {
            let w = (isl.max_u - isl.min_u).max(0.0);
            let h = (isl.max_v - isl.min_v).max(0.0);
            let rotated = allow_rotate && w > h;
            let rw = (if rotated { h } else { w }).max(extent * 1e-9);
            let rh = (if rotated { w } else { h }).max(extent * 1e-9);
            RectItem {
                island_idx: idx,
                rotated,
                width: rw,
                height: rh,
                first_tri: isl.first_tri,
            }
        })
        .collect();

    rects.sort_by(|a, b| {
        b.height
            .total_cmp(&a.height)
            .then_with(|| b.width.total_cmp(&a.width))
            .then_with(|| a.first_tri.cmp(&b.first_tri))
    });

    let arrange = |scale: f64, placements: &mut Vec<(usize, bool, f64, f64)>| -> bool {
        placements.clear();
        let mut shelves: Vec<(f64, f64, f64)> = Vec::new(); // (x, y, height)
        let mut used_height = 0.0_f64;
        for rect in &rects {
            let w = rect.width * scale + m * 2.0;
            let h = rect.height * scale + m * 2.0;
            let mut placed = false;
            for shelf in &mut shelves {
                if h <= shelf.2 + 1e-12 && shelf.0 + w <= 1.0 + 1e-12 {
                    placements.push((rect.island_idx, rect.rotated, shelf.0 + m, shelf.1 + m));
                    shelf.0 += w;
                    placed = true;
                    break;
                }
            }
            if !placed {
                if w > 1.0 + 1e-12 || used_height + h > 1.0 + 1e-12 {
                    return false;
                }
                let y = used_height;
                used_height += h;
                placements.push((rect.island_idx, rect.rotated, m, y + m));
                shelves.push((w, y, h));
            }
        }
        true
    };

    let mut placements = Vec::with_capacity(rects.len());
    if !arrange(0.0, &mut placements) {
        return 0;
    }

    let mut low = 0.0_f64;
    let mut high = 1.0 / extent;
    for _ in 0..56 {
        let mid = 0.5 * (low + high);
        if arrange(mid, &mut placements) {
            low = mid;
        } else {
            high = mid;
        }
    }
    arrange(low, &mut placements);

    let mut out_uv = vec![0.0_f32; v_count * 2];
    for &(idx, rotated, px, py) in &placements {
        let isl = &islands[idx];
        let orig_h = (isl.max_v - isl.min_v).max(0.0);
        for &vi in &isl.verts {
            let u = work_uv[vi * 2] - isl.min_u;
            let v = work_uv[vi * 2 + 1] - isl.min_v;
            let (nu, nv) = if rotated {
                (px + (orig_h - v) * low, py + u * low)
            } else {
                (px + u * low, py + v * low)
            };
            out_uv[vi * 2] = nu as f32;
            out_uv[vi * 2 + 1] = nv as f32;
        }
    }

    let bufs = get_buffers_mut();
    bufs.uvs = out_uv;
    bufs.uv_metrics[0] = low;
    islands.len() as u32
}

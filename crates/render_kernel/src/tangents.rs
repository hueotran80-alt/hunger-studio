//! Deterministic tangent generation for Stage 2 Scene ABI:
//! - Exact per-triangle derivative tangent (`compute_triangle_tangent`)
//! - Smooth MikkTSpace-style angle-weighted welded vertex tangents (`compute_mesh_tangents`)
//!   that eliminate tangent seams across smooth UV islands while remaining deterministic.

use crate::math::{v3, V3};
use crate::v3_at;

/// Exact per-triangle tangent + bitangent handedness sign from triangle edges & UVs.
#[inline]
pub fn compute_triangle_tangent(
    e1: V3,
    e2: V3,
    uv0: [f32; 2],
    uv1: [f32; 2],
    uv2: [f32; 2],
    n: V3,
) -> (V3, f32) {
    let du1 = uv1[0] - uv0[0];
    let dv1 = uv1[1] - uv0[1];
    let du2 = uv2[0] - uv0[0];
    let dv2 = uv2[1] - uv0[1];
    let det = du1 * dv2 - du2 * dv1;
    if det.abs() < 1e-8 || !det.is_finite() {
        return (V3::ZERO, 1.0);
    }
    let inv = 1.0 / det;
    let t = (e1 * dv2 - e2 * dv1) * inv;
    let b = (e2 * du1 - e1 * du2) * inv;
    let len = t.len();
    if !(len > 1e-12) || !len.is_finite() {
        return (V3::ZERO, 1.0);
    }
    let t_norm = t / len;
    let sign = if n.cross(t_norm).dot(b) < 0.0 { -1.0 } else { 1.0 };
    (t_norm, sign)
}

#[inline]
fn corner_angle(a: V3, b: V3) -> f32 {
    let la = a.len();
    let lb = b.len();
    if la <= 1e-12 || lb <= 1e-12 {
        return 0.0;
    }
    let c = (a.dot(b) / (la * lb)).clamp(-1.0, 1.0);
    c.acos()
}

#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
struct WeldKey {
    px: i32,
    py: i32,
    pz: i32,
    nx: i16,
    ny: i16,
    nz: i16,
    u: i32,
    v: i32,
    corner: u32,
}

#[inline]
fn q_pos(x: f32) -> i32 {
    if x.is_finite() {
        (x * 100_000.0).round().clamp(-2_000_000_000.0, 2_000_000_000.0) as i32
    } else {
        0
    }
}

#[inline]
fn q_nrm(x: f32) -> i16 {
    if x.is_finite() {
        (x.clamp(-1.0, 1.0) * 10_000.0).round() as i16
    } else {
        0
    }
}

#[inline]
fn q_uv(x: f32) -> i32 {
    if x.is_finite() {
        (x * 100_000.0).round().clamp(-2_000_000_000.0, 2_000_000_000.0) as i32
    } else {
        0
    }
}

/// Generates deterministic angle-weighted MikkTSpace-style smooth tangents `[tx, ty, tz, sign]`
/// per triangle for `pos: [f32; ntri*9]`, `nrm: [f32; ntri*9]`, `uvs: [f32; ntri*6]`.
/// When UVs are missing or degenerate, fills `[0, 0, 0, 1]`.
pub fn compute_mikkt_tri_tangents(pos: &[f32], nrm: &[f32], uvs: &[f32], ntri: usize) -> Vec<[f32; 4]> {
    let mut out = vec![[0.0, 0.0, 0.0, 1.0]; ntri];
    if ntri == 0 || pos.len() < ntri * 9 || uvs.len() < ntri * 6 {
        return out;
    }
    let has_n = nrm.len() >= ntri * 9;

    // 1. Compute per-triangle raw tangent/bitangent and geometric/shading normals.
    let mut tri_t = vec![V3::ZERO; ntri];
    let mut tri_b = vec![V3::ZERO; ntri];
    let mut tri_sign = vec![1.0f32; ntri];
    let mut tri_ng = vec![v3(0.0, 1.0, 0.0); ntri];
    let mut tri_valid = vec![false; ntri];

    let mut keys = Vec::with_capacity(ntri * 3);
    let mut corner_n = vec![v3(0.0, 1.0, 0.0); ntri * 3];
    let mut corner_ang = vec![0.0f32; ntri * 3];

    for t in 0..ntri {
        let pb = t * 9;
        let ub = t * 6;
        let p0 = v3_at(pos, pb);
        let p1 = v3_at(pos, pb + 3);
        let p2 = v3_at(pos, pb + 6);
        let e1 = p1 - p0;
        let e2 = p2 - p0;
        let ng_raw = e1.cross(e2);
        let ng_len = ng_raw.len();
        let ng = if ng_len > 1e-12 { ng_raw / ng_len } else { v3(0.0, 1.0, 0.0) };
        tri_ng[t] = ng;

        let uv0 = [uvs[ub], uvs[ub + 1]];
        let uv1 = [uvs[ub + 2], uvs[ub + 3]];
        let uv2 = [uvs[ub + 4], uvs[ub + 5]];
        let du1 = uv1[0] - uv0[0];
        let dv1 = uv1[1] - uv0[1];
        let du2 = uv2[0] - uv0[0];
        let dv2 = uv2[1] - uv0[1];
        let det = du1 * dv2 - du2 * dv1;

        if det.abs() >= 1e-8 && det.is_finite() {
            let inv = 1.0 / det;
            let tx = (e1 * dv2 - e2 * dv1) * inv;
            let bx = (e2 * du1 - e1 * du2) * inv;
            let tlen = tx.len();
            if tlen > 1e-12 && tlen.is_finite() {
                let tn = tx / tlen;
                let blen = bx.len();
                let bn = if blen > 1e-12 && blen.is_finite() { bx / blen } else { V3::ZERO };
                tri_t[t] = tn;
                tri_b[t] = bn;
                tri_sign[t] = if ng.cross(tn).dot(bx) < 0.0 { -1.0 } else { 1.0 };
                tri_valid[t] = true;
            }
        }

        let ps = [p0, p1, p2];
        let uvs_c = [uv0, uv1, uv2];
        let angs = [
            corner_angle(p1 - p0, p2 - p0),
            corner_angle(p2 - p1, p0 - p1),
            corner_angle(p0 - p2, p1 - p2),
        ];
        for vi in 0..3 {
            let cidx = t * 3 + vi;
            let nv = if has_n {
                let raw = v3_at(nrm, pb + vi * 3);
                if raw.dot(raw) > 1e-12 { raw.norm() } else { ng }
            } else {
                ng
            };
            corner_n[cidx] = nv;
            corner_ang[cidx] = angs[vi];
            keys.push(WeldKey {
                px: q_pos(ps[vi].x),
                py: q_pos(ps[vi].y),
                pz: q_pos(ps[vi].z),
                nx: q_nrm(nv.x),
                ny: q_nrm(nv.y),
                nz: q_nrm(nv.z),
                u: q_uv(uvs_c[vi][0]),
                v: q_uv(uvs_c[vi][1]),
                corner: cidx as u32,
            });
        }
    }

    // Fast path for flat/unshared meshes or single triangle: exact per-triangle derivative.
    if ntri == 1 {
        if tri_valid[0] {
            let t = tri_t[0];
            out[0] = [t.x, t.y, t.z, tri_sign[0]];
        }
        return out;
    }

    // 2. Sort welded corners deterministically and accumulate angle-weighted tangents per group.
    keys.sort_unstable();
    let mut corner_tan = vec![V3::ZERO; ntri * 3];
    let mut corner_sign = vec![1.0f32; ntri * 3];

    let same_group = |a: &WeldKey, b: &WeldKey| -> bool {
        a.px == b.px
            && a.py == b.py
            && a.pz == b.pz
            && a.nx == b.nx
            && a.ny == b.ny
            && a.nz == b.nz
            && a.u == b.u
            && a.v == b.v
    };

    let mut i = 0;
    while i < keys.len() {
        let mut j = i + 1;
        while j < keys.len() && same_group(&keys[i], &keys[j]) {
            j += 1;
        }
        let mut acc_t = V3::ZERO;
        let mut acc_b = V3::ZERO;
        let mut any_valid = false;
        for k in &keys[i..j] {
            let cidx = k.corner as usize;
            let tri = cidx / 3;
            if !tri_valid[tri] {
                continue;
            }
            let w = corner_ang[cidx].max(1e-4);
            acc_t = acc_t + tri_t[tri] * w;
            acc_b = acc_b + tri_b[tri] * w;
            any_valid = true;
        }
        if any_valid {
            for k in &keys[i..j] {
                let cidx = k.corner as usize;
                let n = corner_n[cidx];
                // Gram-Schmidt orthogonalize accumulated tangent against vertex normal.
                let t_ortho = acc_t - n * n.dot(acc_t);
                let len = t_ortho.len();
                if len > 1e-10 && len.is_finite() {
                    let tn = t_ortho / len;
                    let s = if n.cross(tn).dot(acc_b) < 0.0 { -1.0 } else { 1.0 };
                    corner_tan[cidx] = tn;
                    corner_sign[cidx] = s;
                } else {
                    let tri = cidx / 3;
                    corner_tan[cidx] = tri_t[tri];
                    corner_sign[cidx] = tri_sign[tri];
                }
            }
        }
        i = j;
    }

    // 3. Produce coherent per-triangle [tangent.xyz, handedness_sign] into TriAttr.
    for t in 0..ntri {
        if !tri_valid[t] {
            continue;
        }
        let c0 = t * 3;
        let s0 = corner_sign[c0];
        let s1 = corner_sign[c0 + 1];
        let s2 = corner_sign[c0 + 2];
        // Align signs if one corner differs due to extreme UV shearing.
        let mut sum = corner_tan[c0];
        if corner_tan[c0 + 1].dot(sum) >= 0.0 {
            sum = sum + corner_tan[c0 + 1];
        } else {
            sum = sum - corner_tan[c0 + 1];
        }
        if corner_tan[c0 + 2].dot(sum) >= 0.0 {
            sum = sum + corner_tan[c0 + 2];
        } else {
            sum = sum - corner_tan[c0 + 2];
        }
        let avg_n = if has_n {
            let ns = corner_n[c0] + corner_n[c0 + 1] + corner_n[c0 + 2];
            if ns.dot(ns) > 1e-12 { ns.norm() } else { tri_ng[t] }
        } else {
            tri_ng[t]
        };
        let ortho = sum - avg_n * avg_n.dot(sum);
        let len = ortho.len();
        if len > 1e-10 && len.is_finite() {
            let tn = ortho / len;
            let sign_sum = s0 + s1 + s2;
            let sign = if sign_sum < 0.0 { -1.0 } else { 1.0 };
            out[t] = [tn.x, tn.y, tn.z, sign];
        } else {
            let tf = tri_t[t];
            out[t] = [tf.x, tf.y, tf.z, tri_sign[t]];
        }
    }

    out
}

/// Transforms a tangent vector `[tx, ty, tz, sign]` by a column-major 4x4 affine matrix,
/// handling negative-determinant reflection cleanly.
#[inline]
pub fn transform_tangent(tan: [f32; 4], m16: &[f32], det_sign: f32) -> [f32; 4] {
    if tan[0] == 0.0 && tan[1] == 0.0 && tan[2] == 0.0 {
        return [0.0, 0.0, 0.0, 1.0];
    }
    let tx = m16[0] * tan[0] + m16[4] * tan[1] + m16[8] * tan[2];
    let ty = m16[1] * tan[0] + m16[5] * tan[1] + m16[9] * tan[2];
    let tz = m16[2] * tan[0] + m16[6] * tan[1] + m16[10] * tan[2];
    let len = (tx * tx + ty * ty + tz * tz).sqrt();
    if !(len > 1e-12) || !len.is_finite() {
        return [0.0, 0.0, 0.0, 1.0];
    }
    [tx / len, ty / len, tz / len, if det_sign < 0.0 { -tan[3] } else { tan[3] }]
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn triangle_tangent_orthonormal_quad() {
        let p0 = v3(0.0, 0.0, 0.0);
        let p1 = v3(2.0, 0.0, 0.0);
        let p2 = v3(0.0, 3.0, 0.0);
        let (t, s) = compute_triangle_tangent(p1 - p0, p2 - p0, [0.0, 0.0], [1.0, 0.0], [0.0, 1.0], v3(0.0, 0.0, 1.0));
        assert!((t.x - 1.0).abs() < 1e-6 && t.y.abs() < 1e-6 && t.z.abs() < 1e-6);
        assert_eq!(s, 1.0);
    }

    #[test]
    fn mikkt_smooth_welded_cube_sphere_parity() {
        // Two smooth triangles forming a planar quad should agree cleanly and remain unit length.
        let pos = [
            0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 1.0, 1.0, 0.0,
            0.0, 0.0, 0.0, 1.0, 1.0, 0.0, 0.0, 1.0, 0.0,
        ];
        let nrm = [
            0.0, 0.0, 1.0, 0.0, 0.0, 1.0, 0.0, 0.0, 1.0,
            0.0, 0.0, 1.0, 0.0, 0.0, 1.0, 0.0, 0.0, 1.0,
        ];
        let uvs = [
            0.0, 0.0, 1.0, 0.0, 1.0, 1.0,
            0.0, 0.0, 1.0, 1.0, 0.0, 1.0,
        ];
        let tans = compute_mikkt_tri_tangents(&pos, &nrm, &uvs, 2);
        for t in tans {
            assert!((t[0] - 1.0).abs() < 1e-5, "t={:?}", t);
            assert!(t[1].abs() < 1e-5 && t[2].abs() < 1e-5);
            assert_eq!(t[3], 1.0);
        }
    }
}

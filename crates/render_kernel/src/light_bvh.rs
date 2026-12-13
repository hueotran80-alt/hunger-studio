//! 12-bin Surface-Area-Orientation Heuristic (SAOH) Light BVH builder & GPU packer
//! (Estevez & Kulla 2018) for WebGPU Cycles X + native CPU verification.
//!
//! Texture packing (`rgba32float`, width <= 2048):
//! - Header texel 0: `[analyticRootTexel, analyticCount, distantOffTexel, distantCount]`
//! - Header texel 1: `[emissiveRootTexel, emissiveLookupOffTexel, distantTotalIrrad, analyticTotalEnergy]`
//! - LightBvhNode (4 texels = 16 f32):
//!   t0: `[minX, minY, minZ, energy]`
//!   t1: `[maxX, maxY, maxZ, cos(thetaO)]`
//!   t2: `[ax, ay, az, cos(thetaE)]`
//!   t3: `[dataIdx, count, sin(thetaO), sin(thetaE)]`
//! - Emissive bit-trail lookup (1 texel): `[trailLo16, trailHi16, relPmf, primIdx]`

use std::f32::consts::PI;

pub const LIGHT_BVH_NODE_TEXELS: usize = 4;
pub const LIGHT_BVH_NODE_FLOATS: usize = 16;
pub const LIGHT_BVH_MAX_DEPTH: usize = 30;
pub const LIGHT_BVH_HEADER_TEXELS: usize = 2;
pub const LIGHT_STRIDE: usize = 16;
const SAOH_BINS: usize = 12;
const TWO_PI: f32 = 2.0 * PI;

#[derive(Clone, Debug)]
pub struct LightPrim {
    pub entry_idx: usize,
    pub prim_idx: u32,
    pub energy: f32,
    pub bmin: [f32; 3],
    pub bmax: [f32; 3],
    pub axis: [f32; 3],
    pub theta_o: f32,
    pub theta_e: f32,
}

#[derive(Clone, Debug)]
pub struct LightBvhTree {
    pub node_f32: Vec<f32>,
    pub node_count: usize,
    pub leaf_entries_f32: Vec<f32>,
    pub leaf_entry_count: usize,
    pub bit_trails: Vec<u32>,
    pub leaf_rel_pmfs: Vec<f32>,
    pub total_energy: f32,
    pub max_depth: usize,
}

#[derive(Clone, Debug)]
pub struct SceneLightBvhGpu {
    pub tex_data: Vec<f32>,
    pub tex_w: usize,
    pub tex_h: usize,
    pub em_count: usize,
    pub em_tri_indices: Vec<u32>,
    pub analytic_local_count: usize,
    pub distant_count: usize,
    pub analytic_node_count: usize,
    pub emissive_node_count: usize,
    pub analytic_max_depth: usize,
    pub emissive_max_depth: usize,
    pub total_texels: usize,
}

#[inline]
fn normalize3(x: f32, y: f32, z: f32) -> [f32; 3] {
    let l = (x * x + y * y + z * z).sqrt();
    if l > 1e-12 && l.is_finite() {
        [x / l, y / l, z / l]
    } else {
        [0.0, 1.0, 0.0]
    }
}

#[inline]
pub fn merge_cones(
    ax1: f32,
    ay1: f32,
    az1: f32,
    to1: f32,
    te1: f32,
    ax2: f32,
    ay2: f32,
    az2: f32,
    to2: f32,
    te2: f32,
) -> ([f32; 3], f32, f32) {
    let theta_e = te1.max(te2);
    let mut c1x = ax1;
    let mut c1y = ay1;
    let mut c1z = az1;
    let mut t1 = to1;
    let mut c2x = ax2;
    let mut c2y = ay2;
    let mut c2z = az2;
    let mut t2 = to2;

    if t2 > t1 {
        std::mem::swap(&mut c1x, &mut c2x);
        std::mem::swap(&mut c1y, &mut c2y);
        std::mem::swap(&mut c1z, &mut c2z);
        std::mem::swap(&mut t1, &mut t2);
    }

    let d = (c1x * c2x + c1y * c2y + c1z * c2z).clamp(-1.0, 1.0);
    let theta_d = d.acos();
    if (theta_d + t2).min(PI) <= t1 {
        return ([c1x, c1y, c1z], t1, theta_e);
    }
    let theta_o = (t1 + theta_d + t2) * 0.5;
    if theta_o >= PI {
        return ([0.0, 1.0, 0.0], PI, theta_e);
    }
    let theta_r = theta_o - t1;
    let sin_td = (1.0 - d * d).max(0.0).sqrt();
    let axis = if sin_td < 1e-6 {
        [c1x, c1y, c1z]
    } else {
        let px = c2x - c1x * d;
        let py = c2y - c1y * d;
        let pz = c2z - c1z * d;
        let plen = (px * px + py * py + pz * pz).sqrt().max(1e-12);
        let s = theta_r.sin() / plen;
        let c = theta_r.cos();
        normalize3(c1x * c + px * s, c1y * c + py * s, c1z * c + pz * s)
    };
    (axis, theta_o, theta_e)
}

#[inline]
pub fn orientation_measure(theta_o: f32, theta_e: f32) -> f32 {
    let to = theta_o.clamp(0.0, PI);
    let te = theta_e.clamp(0.0, PI);
    if to >= PI - 1e-6 {
        return 4.0 * PI;
    }
    let te_clamped = te.min(PI * 0.5);
    let tw = (to + te_clamped).min(PI);
    let cos_o = to.cos();
    let sin_o = to.sin();
    let hemi_m = (TWO_PI * (1.0 - cos_o)
        + 0.5 * PI * (2.0 * tw * sin_o - (to - 2.0 * tw).cos() - 2.0 * to * sin_o + cos_o))
        .max(0.0);
    if te <= PI * 0.5 {
        return hemi_m.max(1e-4);
    }
    let t_iso = (te - PI * 0.5) / (PI * 0.5);
    (hemi_m + t_iso * (4.0 * PI - hemi_m)).max(1e-4)
}

pub fn build_light_bvh(prims: &[LightPrim], max_depth_cap: usize) -> LightBvhTree {
    let n = prims.len();
    if n == 0 {
        return LightBvhTree {
            node_f32: Vec::new(),
            node_count: 0,
            leaf_entries_f32: Vec::new(),
            leaf_entry_count: 0,
            bit_trails: Vec::new(),
            leaf_rel_pmfs: Vec::new(),
            total_energy: 0.0,
            max_depth: 0,
        };
    }

    let max_depth_limit = max_depth_cap.clamp(1, 30);
    let mut p_min = vec![[0.0f32; 3]; n];
    let mut p_max = vec![[0.0f32; 3]; n];
    let mut p_cent = vec![[0.0f32; 3]; n];
    let mut order: Vec<usize> = (0..n).collect();

    for i in 0..n {
        let p = &prims[i];
        p_min[i] = p.bmin;
        p_max[i] = p.bmax;
        p_cent[i] = [
            0.5 * (p.bmin[0] + p.bmax[0]),
            0.5 * (p.bmin[1] + p.bmax[1]),
            0.5 * (p.bmin[2] + p.bmax[2]),
        ];
    }

    let mut nodes: Vec<[f32; LIGHT_BVH_NODE_FLOATS]> = Vec::with_capacity(n * 2);
    let mut leaf_entries: Vec<f32> = Vec::new();
    let mut bit_trails = vec![0u32; n];
    let mut leaf_rel_pmfs = vec![0.0f32; n];
    let mut max_depth_seen = 0usize;

    let mut root_energy = 0.0f32;
    for p in prims {
        root_energy += p.energy.max(0.0);
    }
    let root_energy_safe = root_energy.max(1e-12);

    struct NodeStats {
        min: [f32; 3],
        max: [f32; 3],
        cmin: [f32; 3],
        cmax: [f32; 3],
        energy: f32,
        axis: [f32; 3],
        theta_o: f32,
        theta_e: f32,
    }

    let compute_stats = |ord: &[usize]| -> NodeStats {
        let mut min = [f32::INFINITY; 3];
        let mut max = [f32::NEG_INFINITY; 3];
        let mut cmin = [f32::INFINITY; 3];
        let mut cmax = [f32::NEG_INFINITY; 3];
        let mut energy = 0.0f32;
        let mut axis = [0.0f32, 1.0, 0.0];
        let mut theta_o = 0.0f32;
        let mut theta_e = 0.0f32;
        for (idx_i, &idx) in ord.iter().enumerate() {
            for k in 0..3 {
                if p_min[idx][k] < min[k] {
                    min[k] = p_min[idx][k];
                }
                if p_max[idx][k] > max[k] {
                    max[k] = p_max[idx][k];
                }
                if p_cent[idx][k] < cmin[k] {
                    cmin[k] = p_cent[idx][k];
                }
                if p_cent[idx][k] > cmax[k] {
                    cmax[k] = p_cent[idx][k];
                }
            }
            let p = &prims[idx];
            energy += p.energy.max(0.0);
            if idx_i == 0 {
                axis = p.axis;
                theta_o = p.theta_o;
                theta_e = p.theta_e;
            } else {
                let (ma, mo, me) = merge_cones(
                    axis[0], axis[1], axis[2], theta_o, theta_e, p.axis[0], p.axis[1], p.axis[2],
                    p.theta_o, p.theta_e,
                );
                axis = ma;
                theta_o = mo;
                theta_e = me;
            }
        }
        NodeStats {
            min,
            max,
            cmin,
            cmax,
            energy,
            axis,
            theta_o,
            theta_e,
        }
    };

    #[allow(clippy::too_many_arguments)]
    fn build_node(
        start: usize,
        end: usize,
        depth: usize,
        trail: u32,
        max_depth_limit: usize,
        max_depth_seen: &mut usize,
        root_energy_safe: f32,
        prims: &[LightPrim],
        p_min: &[[f32; 3]],
        p_max: &[[f32; 3]],
        p_cent: &[[f32; 3]],
        order: &mut [usize],
        nodes: &mut Vec<[f32; LIGHT_BVH_NODE_FLOATS]>,
        leaf_entries: &mut Vec<f32>,
        bit_trails: &mut [u32],
        leaf_rel_pmfs: &mut [f32],
        compute_stats: &dyn Fn(&[usize]) -> NodeStats,
    ) -> usize {
        if depth > *max_depth_seen {
            *max_depth_seen = depth;
        }
        let node_idx = nodes.len();
        nodes.push([0.0; LIGHT_BVH_NODE_FLOATS]);

        let st = compute_stats(&order[start..end]);
        let count = end - start;
        let is_leaf = count <= 1 || depth >= max_depth_limit;

        if is_leaf {
            let data_idx = if count == 1 {
                let p = &prims[order[start]];
                bit_trails[p.entry_idx] = trail;
                leaf_rel_pmfs[p.entry_idx] = 1.0;
                let _ = root_energy_safe;
                p.prim_idx as f32
            } else {
                let off = (leaf_entries.len() >> 2) as f32;
                let leaf_e = st.energy.max(1e-30);
                let mut acc = 0.0f32;
                for i in start..end {
                    let p = &prims[order[i]];
                    let pmf = (p.energy / leaf_e).max(0.0);
                    acc += pmf;
                    let cdf = if i + 1 == end { 1.0 } else { acc.min(1.0) };
                    leaf_entries.extend_from_slice(&[p.prim_idx as f32, cdf, pmf, 0.0]);
                    bit_trails[p.entry_idx] = trail;
                    leaf_rel_pmfs[p.entry_idx] = pmf;
                }
                off
            };
            nodes[node_idx] = [
                st.min[0],
                st.min[1],
                st.min[2],
                st.energy,
                st.max[0],
                st.max[1],
                st.max[2],
                st.theta_o.cos(),
                st.axis[0],
                st.axis[1],
                st.axis[2],
                st.theta_e.cos(),
                data_idx,
                count as f32,
                st.theta_o.sin(),
                st.theta_e.sin(),
            ];
            return node_idx;
        }

        let dx = (st.max[0] - st.min[0]).max(0.0);
        let dy = (st.max[1] - st.min[1]).max(0.0);
        let dz = (st.max[2] - st.min[2]).max(0.0);
        let max_len = dx.max(dy).max(dz).max(1e-6);
        let node_sa = (2.0 * (dx * dy + dy * dz + dz * dx)).max(1e-12);
        let node_ma = orientation_measure(st.theta_o, st.theta_e).max(1e-4);

        let mut best_cost = f32::INFINITY;
        let mut best_axis: isize = -1;
        let mut best_bin = 1usize;
        let mut best_scale = 0.0f32;
        let mut best_cmin = 0.0f32;

        for axis in 0..3 {
            let c_min = st.cmin[axis];
            let c_max = st.cmax[axis];
            let c_span = c_max - c_min;
            if c_span <= 1e-9 {
                continue;
            }
            let axis_len = if axis == 0 { dx } else if axis == 1 { dy } else { dz }.max(1e-6);
            let kr = max_len / axis_len;

            let mut b_min = [[f32::INFINITY; 3]; SAOH_BINS];
            let mut b_max = [[f32::NEG_INFINITY; 3]; SAOH_BINS];
            let mut b_energy = [0.0f32; SAOH_BINS];
            let mut b_cnt = [0u32; SAOH_BINS];
            let mut b_ax = [[0.0f32, 1.0, 0.0]; SAOH_BINS];
            let mut b_to = [0.0f32; SAOH_BINS];
            let mut b_te = [0.0f32; SAOH_BINS];

            let scale = (SAOH_BINS as f32) / c_span;
            for &idx in &order[start..end] {
                let b = (((p_cent[idx][axis] - c_min) * scale) as isize).clamp(0, SAOH_BINS as isize - 1) as usize;
                for k in 0..3 {
                    if p_min[idx][k] < b_min[b][k] {
                        b_min[b][k] = p_min[idx][k];
                    }
                    if p_max[idx][k] > b_max[b][k] {
                        b_max[b][k] = p_max[idx][k];
                    }
                }
                let p = &prims[idx];
                b_energy[b] += p.energy.max(0.0);
                if b_cnt[b] == 0 {
                    b_ax[b] = p.axis;
                    b_to[b] = p.theta_o;
                    b_te[b] = p.theta_e;
                } else {
                    let (ma, mo, me) = merge_cones(
                        b_ax[b][0], b_ax[b][1], b_ax[b][2], b_to[b], b_te[b], p.axis[0], p.axis[1],
                        p.axis[2], p.theta_o, p.theta_e,
                    );
                    b_ax[b] = ma;
                    b_to[b] = mo;
                    b_te[b] = me;
                }
                b_cnt[b] += 1;
            }

            let mut suf_min = [[f32::INFINITY; 3]; SAOH_BINS];
            let mut suf_max = [[f32::NEG_INFINITY; 3]; SAOH_BINS];
            let mut suf_e = [0.0f32; SAOH_BINS];
            let mut suf_c = [0u32; SAOH_BINS];
            let mut suf_to = [0.0f32; SAOH_BINS];
            let mut suf_te = [0.0f32; SAOH_BINS];

            let mut s_min = [f32::INFINITY; 3];
            let mut s_max = [f32::NEG_INFINITY; 3];
            let mut s_e = 0.0f32;
            let mut s_c = 0u32;
            let mut s_ax = [0.0f32, 1.0, 0.0];
            let mut s_to = 0.0f32;
            let mut s_te = 0.0f32;

            for b in (0..SAOH_BINS).rev() {
                if b_cnt[b] > 0 {
                    for k in 0..3 {
                        if b_min[b][k] < s_min[k] {
                            s_min[k] = b_min[b][k];
                        }
                        if b_max[b][k] > s_max[k] {
                            s_max[k] = b_max[b][k];
                        }
                    }
                    if s_c == 0 {
                        s_ax = b_ax[b];
                        s_to = b_to[b];
                        s_te = b_te[b];
                    } else {
                        let (ma, mo, me) = merge_cones(
                            s_ax[0], s_ax[1], s_ax[2], s_to, s_te, b_ax[b][0], b_ax[b][1],
                            b_ax[b][2], b_to[b], b_te[b],
                        );
                        s_ax = ma;
                        s_to = mo;
                        s_te = me;
                    }
                    s_e += b_energy[b];
                    s_c += b_cnt[b];
                }
                suf_min[b] = s_min;
                suf_max[b] = s_max;
                suf_e[b] = s_e;
                suf_c[b] = s_c;
                suf_to[b] = s_to;
                suf_te[b] = s_te;
            }

            let mut l_min = [f32::INFINITY; 3];
            let mut l_max = [f32::NEG_INFINITY; 3];
            let mut l_e = 0.0f32;
            let mut l_c = 0u32;
            let mut l_ax = [0.0f32, 1.0, 0.0];
            let mut l_to = 0.0f32;
            let mut l_te = 0.0f32;

            for b in 0..(SAOH_BINS - 1) {
                if b_cnt[b] > 0 {
                    for k in 0..3 {
                        if b_min[b][k] < l_min[k] {
                            l_min[k] = b_min[b][k];
                        }
                        if b_max[b][k] > l_max[k] {
                            l_max[k] = b_max[b][k];
                        }
                    }
                    if l_c == 0 {
                        l_ax = b_ax[b];
                        l_to = b_to[b];
                        l_te = b_te[b];
                    } else {
                        let (ma, mo, me) = merge_cones(
                            l_ax[0], l_ax[1], l_ax[2], l_to, l_te, b_ax[b][0], b_ax[b][1],
                            b_ax[b][2], b_to[b], b_te[b],
                        );
                        l_ax = ma;
                        l_to = mo;
                        l_te = me;
                    }
                    l_e += b_energy[b];
                    l_c += b_cnt[b];
                }
                if l_c == 0 || suf_c[b + 1] == 0 {
                    continue;
                }
                let ldx = l_max[0] - l_min[0];
                let ldy = l_max[1] - l_min[1];
                let ldz = l_max[2] - l_min[2];
                let rdx = suf_max[b + 1][0] - suf_min[b + 1][0];
                let rdy = suf_max[b + 1][1] - suf_min[b + 1][1];
                let rdz = suf_max[b + 1][2] - suf_min[b + 1][2];
                let l_sa = (2.0 * (ldx * ldy + ldy * ldz + ldz * ldx)).max(1e-12);
                let r_sa = (2.0 * (rdx * rdy + rdy * rdz + rdz * rdx)).max(1e-12);
                let l_ma = orientation_measure(l_to, l_te).max(1e-4);
                let r_ma = orientation_measure(suf_to[b + 1], suf_te[b + 1]).max(1e-4);
                let cost = kr * (l_e * l_sa * l_ma + suf_e[b + 1] * r_sa * r_ma) / (node_sa * node_ma);
                if cost < best_cost {
                    best_cost = cost;
                    best_axis = axis as isize;
                    best_bin = b + 1;
                    best_scale = c_span / (SAOH_BINS as f32);
                    best_cmin = c_min;
                }
            }
        }

        let mut mid = start + (count >> 1);
        if best_axis >= 0 {
            let ax = best_axis as usize;
            let pivot = best_cmin + (best_bin as f32) * best_scale;
            let mut i = start;
            let mut j = end - 1;
            while i <= j {
                if p_cent[order[i]][ax] < pivot {
                    i += 1;
                } else {
                    order.swap(i, j);
                    if j == 0 {
                        break;
                    }
                    j -= 1;
                }
            }
            if i > start && i < end {
                mid = i;
            }
        }

        build_node(
            start,
            mid,
            depth + 1,
            trail,
            max_depth_limit,
            max_depth_seen,
            root_energy_safe,
            prims,
            p_min,
            p_max,
            p_cent,
            order,
            nodes,
            leaf_entries,
            bit_trails,
            leaf_rel_pmfs,
            compute_stats,
        );
        let right_idx = build_node(
            mid,
            end,
            depth + 1,
            trail | (1u32 << depth),
            max_depth_limit,
            max_depth_seen,
            root_energy_safe,
            prims,
            p_min,
            p_max,
            p_cent,
            order,
            nodes,
            leaf_entries,
            bit_trails,
            leaf_rel_pmfs,
            compute_stats,
        );
        nodes[node_idx] = [
            st.min[0],
            st.min[1],
            st.min[2],
            st.energy,
            st.max[0],
            st.max[1],
            st.max[2],
            st.theta_o.cos(),
            st.axis[0],
            st.axis[1],
            st.axis[2],
            st.theta_e.cos(),
            right_idx as f32,
            0.0,
            st.theta_o.sin(),
            st.theta_e.sin(),
        ];
        node_idx
    }

    build_node(
        0,
        n,
        0,
        0,
        max_depth_limit,
        &mut max_depth_seen,
        root_energy_safe,
        prims,
        &p_min,
        &p_max,
        &p_cent,
        &mut order,
        &mut nodes,
        &mut leaf_entries,
        &mut bit_trails,
        &mut leaf_rel_pmfs,
        &compute_stats,
    );

    let total_energy = nodes[0][3];
    let node_count = nodes.len();
    let mut node_f32 = Vec::with_capacity(node_count * LIGHT_BVH_NODE_FLOATS);
    for node in nodes {
        node_f32.extend_from_slice(&node);
    }
    let leaf_entry_count = leaf_entries.len() >> 2;
    LightBvhTree {
        node_f32,
        node_count,
        leaf_entries_f32: leaf_entries,
        leaf_entry_count,
        bit_trails,
        leaf_rel_pmfs,
        total_energy,
        max_depth: max_depth_seen,
    }
}

/// Builds the full Light BVH `rgba32float` texture buffer (analytic lights + distant CDF + emissive triangles)
/// and returns 1-based emissive index mapping so `triAttr[ti * 16 + 11]` can be populated directly.
pub fn build_scene_light_bvh_texture(
    lights_f32: &[f32],
    em_cdf_f32: &[f32],
    em_count: usize,
    tri_geom_f32: &[f32],
    tri_attr_f32: &[f32],
    prev_geom_f32: Option<&[f32]>,
    world_tri_count: usize,
    max_tex_dim: usize,
) -> SceneLightBvhGpu {
    let mut local_prims: Vec<LightPrim> = Vec::new();
    let mut distant: Vec<(usize, f32)> = Vec::new();
    let num_lights = lights_f32.len() / LIGHT_STRIDE;

    for li in 0..num_lights {
        let b = li * LIGHT_STRIDE;
        let kind = lights_f32[b].round() as i32;
        let r = lights_f32[b + 4];
        let g = lights_f32[b + 5];
        let bl = lights_f32[b + 6];
        let max_c = r.max(g).max(bl);
        let lum = if max_c > 0.0 {
            (0.2126 * r + 0.7152 * g + 0.0722 * bl).max(max_c * 1e-3)
        } else {
            0.0
        };
        if !(lum > 0.0) {
            continue;
        }
        if kind == 1 {
            distant.push((li, lum));
            continue;
        }
        let px = lights_f32[b + 1];
        let py = lights_f32[b + 2];
        let pz = lights_f32[b + 3];
        let ldx = lights_f32[b + 7];
        let ldy = lights_f32[b + 8];
        let ldz = lights_f32[b + 9];
        let lrad = lights_f32[b + 10].max(0.0);

        if kind == 0 {
            local_prims.push(LightPrim {
                entry_idx: local_prims.len(),
                prim_idx: li as u32,
                energy: 4.0 * PI * lum,
                bmin: [px - lrad, py - lrad, pz - lrad],
                bmax: [px + lrad, py + lrad, pz + lrad],
                axis: [0.0, 1.0, 0.0],
                theta_o: PI,
                theta_e: PI,
            });
        } else if kind == 2 {
            let axis = normalize3(ldx, ldy, ldz);
            let cos_outer = lights_f32[b + 11].clamp(-1.0, 1.0);
            let theta_e = cos_outer.acos();
            let solid = (TWO_PI * (1.0 - cos_outer)).max(0.1);
            local_prims.push(LightPrim {
                entry_idx: local_prims.len(),
                prim_idx: li as u32,
                energy: solid * lum,
                bmin: [px - lrad, py - lrad, pz - lrad],
                bmax: [px + lrad, py + lrad, pz + lrad],
                axis,
                theta_o: 0.0,
                theta_e,
            });
        } else if kind == 3 {
            let hw = lights_f32[b + 11];
            let hh = lights_f32[b + 12];
            if !(hw > 0.0 && hh > 0.0) {
                continue;
            }
            let lnorm = normalize3(ldx, ldy, ldz);
            let u_ax = normalize3(lights_f32[b + 13], lights_f32[b + 14], lights_f32[b + 15]);
            let vx = lnorm[1] * u_ax[2] - lnorm[2] * u_ax[1];
            let vy = lnorm[2] * u_ax[0] - lnorm[0] * u_ax[2];
            let vz = lnorm[0] * u_ax[1] - lnorm[1] * u_ax[0];
            let ex = (u_ax[0] * hw).abs() + (vx * hh).abs();
            let ey = (u_ax[1] * hw).abs() + (vy * hh).abs();
            let ez = (u_ax[2] * hw).abs() + (vz * hh).abs();
            let area = 4.0 * hw * hh;
            local_prims.push(LightPrim {
                entry_idx: local_prims.len(),
                prim_idx: li as u32,
                energy: PI * area * lum,
                bmin: [px - ex, py - ey, pz - ez],
                bmax: [px + ex, py + ey, pz + ez],
                axis: lnorm,
                theta_o: 0.0,
                theta_e: PI * 0.5,
            });
        }
    }

    let analytic_tree = build_light_bvh(&local_prims, LIGHT_BVH_MAX_DEPTH);

    let distant_total_irrad: f32 = distant.iter().map(|d| d.1).sum();
    let mut distant_table = vec![0.0f32; distant.len() * 4];
    if !distant.is_empty() && distant_total_irrad > 0.0 {
        let mut acc = 0.0f32;
        for (i, &(li, irrad)) in distant.iter().enumerate() {
            let pmf = irrad / distant_total_irrad;
            acc += pmf;
            let o = i * 4;
            distant_table[o] = li as f32;
            distant_table[o + 1] = if i + 1 == distant.len() { 1.0 } else { acc.min(1.0) };
            distant_table[o + 2] = pmf;
            distant_table[o + 3] = 0.0;
        }
    }

    let mut em_prims: Vec<LightPrim> = Vec::new();
    let safe_em = if world_tri_count > 0 && em_cdf_f32.len() >= em_count * 4 {
        em_count
    } else {
        0
    };
    let has_prev = prev_geom_f32.map_or(false, |p| p.len() >= world_tri_count * 12 && world_tri_count > 0);
    for i in 0..safe_em {
        let ti = em_cdf_f32[i * 4].to_bits() as usize;
        if ti >= world_tri_count {
            continue;
        }
        let area_pdf = em_cdf_f32[i * 4 + 2];
        let area = tri_attr_f32[ti * crate::tlas::TRI_ATTR_F32 + 15];
        if !(area_pdf > 0.0) || !(area > 0.0) {
            continue;
        }
        let energy = (area_pdf * area).max(1e-12);
        let gb = ti * 12;
        let p0 = [tri_geom_f32[gb], tri_geom_f32[gb + 1], tri_geom_f32[gb + 2]];
        let p1 = [
            p0[0] + tri_geom_f32[gb + 4],
            p0[1] + tri_geom_f32[gb + 5],
            p0[2] + tri_geom_f32[gb + 6],
        ];
        let p2 = [
            p0[0] + tri_geom_f32[gb + 8],
            p0[1] + tri_geom_f32[gb + 9],
            p0[2] + tri_geom_f32[gb + 10],
        ];
        let mut bmin = [
            p0[0].min(p1[0]).min(p2[0]),
            p0[1].min(p1[1]).min(p2[1]),
            p0[2].min(p1[2]).min(p2[2]),
        ];
        let mut bmax = [
            p0[0].max(p1[0]).max(p2[0]),
            p0[1].max(p1[1]).max(p2[1]),
            p0[2].max(p1[2]).max(p2[2]),
        ];
        if let Some(pg) = prev_geom_f32.filter(|_| has_prev) {
            let q0 = [pg[gb], pg[gb + 1], pg[gb + 2]];
            let q1 = [q0[0] + pg[gb + 4], q0[1] + pg[gb + 5], q0[2] + pg[gb + 6]];
            let q2 = [q0[0] + pg[gb + 8], q0[1] + pg[gb + 9], q0[2] + pg[gb + 10]];
            for k in 0..3 {
                bmin[k] = bmin[k].min(q0[k]).min(q1[k]).min(q2[k]);
                bmax[k] = bmax[k].max(q0[k]).max(q1[k]).max(q2[k]);
            }
        }
        em_prims.push(LightPrim {
            entry_idx: em_prims.len(),
            prim_idx: ti as u32,
            energy,
            bmin,
            bmax,
            axis: [0.0, 1.0, 0.0],
            theta_o: PI,
            theta_e: PI,
        });
    }

    let emissive_tree = build_light_bvh(&em_prims, LIGHT_BVH_MAX_DEPTH);
    let actual_em = em_prims.len();

    let analytic_node_texels = analytic_tree.node_count * LIGHT_BVH_NODE_TEXELS;
    let analytic_leaf_texels = analytic_tree.leaf_entry_count;
    let distant_texels = distant.len();
    let emissive_node_texels = emissive_tree.node_count * LIGHT_BVH_NODE_TEXELS;
    let emissive_leaf_texels = emissive_tree.leaf_entry_count;
    let emissive_lookup_texels = actual_em;

    let analytic_root_texel = if analytic_tree.node_count > 0 {
        LIGHT_BVH_HEADER_TEXELS
    } else {
        0
    };
    let analytic_leaf_off_texel = LIGHT_BVH_HEADER_TEXELS + analytic_node_texels;
    let distant_off_texel = analytic_leaf_off_texel + analytic_leaf_texels;
    let emissive_root_texel = if emissive_tree.node_count > 0 {
        distant_off_texel + distant_texels
    } else {
        0
    };
    let emissive_leaf_off_texel = distant_off_texel + distant_texels + emissive_node_texels;
    let emissive_lookup_off_texel = if actual_em > 0 {
        emissive_leaf_off_texel + emissive_leaf_texels
    } else {
        0
    };
    let total_texels = (emissive_leaf_off_texel + emissive_leaf_texels + emissive_lookup_texels).max(2);

    let safe_max_dim = max_tex_dim.max(2);
    let tex_w = safe_max_dim.min(total_texels);
    let tex_h = (total_texels + tex_w - 1) / tex_w;
    let mut tex_data = vec![0.0f32; tex_w * tex_h * 4];

    tex_data[0..4].copy_from_slice(&[
        analytic_root_texel as f32,
        local_prims.len() as f32,
        if distant_texels > 0 {
            distant_off_texel as f32
        } else {
            0.0
        },
        distant_texels as f32,
    ]);
    tex_data[4..8].copy_from_slice(&[
        emissive_root_texel as f32,
        emissive_lookup_off_texel as f32,
        distant_total_irrad,
        analytic_tree.total_energy,
    ]);

    let copy_nodes = |node_f32: &[f32], node_count: usize, dst_texel: usize, leaf_global_off: usize, dst: &mut [f32]| {
        if node_count == 0 {
            return;
        }
        let s0 = dst_texel * 4;
        dst[s0..s0 + node_f32.len()].copy_from_slice(node_f32);
        for i in 0..node_count {
            let f_base = (dst_texel + i * LIGHT_BVH_NODE_TEXELS) * 4;
            if dst[f_base + 13] > 1.0 {
                dst[f_base + 12] += leaf_global_off as f32;
            }
        }
    };

    if analytic_tree.node_count > 0 {
        copy_nodes(
            &analytic_tree.node_f32,
            analytic_tree.node_count,
            analytic_root_texel,
            analytic_leaf_off_texel,
            &mut tex_data,
        );
    }
    if analytic_leaf_texels > 0 {
        let s0 = analytic_leaf_off_texel * 4;
        tex_data[s0..s0 + analytic_tree.leaf_entries_f32.len()]
            .copy_from_slice(&analytic_tree.leaf_entries_f32);
    }
    if distant_texels > 0 {
        let s0 = distant_off_texel * 4;
        tex_data[s0..s0 + distant_table.len()].copy_from_slice(&distant_table);
    }
    if emissive_tree.node_count > 0 {
        copy_nodes(
            &emissive_tree.node_f32,
            emissive_tree.node_count,
            emissive_root_texel,
            emissive_leaf_off_texel,
            &mut tex_data,
        );
    }
    if emissive_leaf_texels > 0 {
        let s0 = emissive_leaf_off_texel * 4;
        tex_data[s0..s0 + emissive_tree.leaf_entries_f32.len()]
            .copy_from_slice(&emissive_tree.leaf_entries_f32);
    }

    let mut em_tri_indices = Vec::with_capacity(actual_em);
    for (i, p) in em_prims.iter().enumerate() {
        let trail = emissive_tree.bit_trails[i];
        let rel_pmf = emissive_tree.leaf_rel_pmfs[i];
        let o = (emissive_lookup_off_texel + i) * 4;
        tex_data[o] = (trail & 0xFFFF) as f32;
        tex_data[o + 1] = ((trail >> 16) & 0xFFFF) as f32;
        tex_data[o + 2] = rel_pmf;
        tex_data[o + 3] = p.prim_idx as f32;
        em_tri_indices.push(p.prim_idx);
    }

    SceneLightBvhGpu {
        tex_data,
        tex_w,
        tex_h,
        em_count: actual_em,
        em_tri_indices,
        analytic_local_count: local_prims.len(),
        distant_count: distant.len(),
        analytic_node_count: analytic_tree.node_count,
        emissive_node_count: emissive_tree.node_count,
        analytic_max_depth: analytic_tree.max_depth,
        emissive_max_depth: emissive_tree.max_depth,
        total_texels,
    }
}

/// CPU parity helpers mirroring WGSL Light BVH importance & bit-trail PDF evaluation.
#[inline]
pub fn eval_light_node_importance_cpu(data_f32: &[f32], node_texel: usize, pt: [f32; 3], n: [f32; 3], has_sss: bool) -> f32 {
    let b = node_texel * 4;
    let energy = data_f32[b + 3];
    if !(energy > 0.0) {
        return 0.0;
    }
    let bmin = [data_f32[b], data_f32[b + 1], data_f32[b + 2]];
    let bmax = [data_f32[b + 4], data_f32[b + 5], data_f32[b + 6]];
    let cos_to = data_f32[b + 7];
    let ax = data_f32[b + 8];
    let ay = data_f32[b + 9];
    let az = data_f32[b + 10];
    let cos_te = data_f32[b + 11];
    let sin_to = data_f32[b + 14];
    let sin_te = data_f32[b + 15];

    let cx = 0.5 * (bmin[0] + bmax[0]);
    let cy = 0.5 * (bmin[1] + bmax[1]);
    let cz = 0.5 * (bmin[2] + bmax[2]);
    let rx = 0.5 * (bmax[0] - bmin[0]);
    let ry = 0.5 * (bmax[1] - bmin[1]);
    let rz = 0.5 * (bmax[2] - bmin[2]);
    let r2 = rx * rx + ry * ry + rz * rz;
    let radius = r2.sqrt();

    let dx = pt[0] - cx;
    let dy = pt[1] - cy;
    let dz = pt[2] - cz;
    let d2 = dx * dx + dy * dy + dz * dz;
    let d_center = d2.sqrt();
    let wi = if d_center > 1e-8 {
        [dx / d_center, dy / d_center, dz / d_center]
    } else {
        [0.0, 1.0, 0.0]
    };

    let d_eff2 = d2.max(r2).max(1e-6);
    let mut cos_tu = 0.0f32;
    let mut sin_tu = 1.0f32;
    if d_center > radius + 1e-6 && d_center > 1e-6 {
        sin_tu = (radius / d_center).min(1.0);
        cos_tu = (1.0 - sin_tu * sin_tu).max(0.0).sqrt();
    }

    let cos_theta_p = ax * wi[0] + ay * wi[1] + az * wi[2];
    let sin_theta_p = (1.0 - cos_theta_p * cos_theta_p).max(0.0).sqrt();

    // cos(theta - thetaO - thetaU) clamped
    let (c_ot, s_ot) = if cos_theta_p >= cos_to {
        (1.0, 0.0)
    } else {
        (cos_theta_p * cos_to + sin_theta_p * sin_to, (sin_theta_p * cos_to - cos_theta_p * sin_to).max(0.0))
    };
    let cos_sub = if c_ot >= cos_tu {
        1.0
    } else {
        c_ot * cos_tu + s_ot * sin_tu
    };
    if cos_sub <= cos_te {
        return 0.0;
    }

    let mut geom = cos_sub;
    if !has_sss {
        let cos_ni = -(n[0] * wi[0] + n[1] * wi[1] + n[2] * wi[2]);
        let sin_ni = (1.0 - cos_ni * cos_ni).max(0.0).sqrt();
        let cos_n_eff = if cos_ni >= cos_tu {
            1.0
        } else {
            cos_ni * cos_tu + sin_ni * sin_tu
        };
        if cos_n_eff <= 0.0 {
            return 0.0;
        }
        geom *= cos_n_eff;
    }
    let _ = sin_te;
    (energy * geom) / d_eff2
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn saoh_light_bvh_packs_header_nodes_and_trails() {
        let mut lights = vec![0.0f32; LIGHT_STRIDE * 3];
        // Point light
        lights[0] = 0.0;
        lights[1] = -5.0; lights[2] = 4.0; lights[3] = 0.0;
        lights[4] = 10.0; lights[5] = 8.0; lights[6] = 6.0;
        lights[10] = 0.5;
        // Directional sun (distant)
        lights[LIGHT_STRIDE] = 1.0;
        lights[LIGHT_STRIDE + 4] = 3.0; lights[LIGHT_STRIDE + 5] = 3.0; lights[LIGHT_STRIDE + 6] = 2.5;
        // Spot light
        lights[LIGHT_STRIDE * 2] = 2.0;
        lights[LIGHT_STRIDE * 2 + 1] = 5.0; lights[LIGHT_STRIDE * 2 + 2] = 6.0; lights[LIGHT_STRIDE * 2 + 3] = 2.0;
        lights[LIGHT_STRIDE * 2 + 4] = 20.0; lights[LIGHT_STRIDE * 2 + 5] = 20.0; lights[LIGHT_STRIDE * 2 + 6] = 20.0;
        lights[LIGHT_STRIDE * 2 + 8] = -1.0;
        lights[LIGHT_STRIDE * 2 + 10] = 0.2;
        lights[LIGHT_STRIDE * 2 + 11] = 0.7;

        let res = build_scene_light_bvh_texture(&lights, &[], 0, &[], &[], None, 0, 2048);
        assert_eq!(res.analytic_local_count, 2);
        assert_eq!(res.distant_count, 1);
        assert_eq!(res.analytic_node_count, 3);
        assert_eq!(res.tex_data[0], 2.0); // analyticRootTexel
        assert_eq!(res.tex_data[1], 2.0); // localCount
        assert_eq!(res.tex_data[3], 1.0); // distantCount
        assert!(res.tex_data[7] > 0.0); // analytic totalEnergy
    }
}

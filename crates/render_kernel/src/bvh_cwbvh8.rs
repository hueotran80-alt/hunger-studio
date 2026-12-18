//! 12-bin SAH BVH2 builder & IEEE-754 conservative 8-Wide Compressed BVH (CWBVH8)
//! with explicit `wasm32 simd128` acceleration on WebAssembly targets and exact parity
//! for host unit tests.
//!
//! Layout compatibility:
//! - GPU BVH2 node: 32 bytes (`[min.xyz, bits(a), max.xyz, bits(meta)]`)
//! - GPU CWBVH8 node: 80 bytes (`20 u32`), matching `webgpu-wavefront.js` traversal:
//!   w0: [bits(p.x), bits(p.y), bits(p.z), ex | (ey<<8) | (ez<<16) | (imask<<24)]
//!   w1: [childBase, primBase, meta0, meta1]
//!   w2: [qlox03, qlox47, qloy03, qloy47]
//!   w3: [qloz03, qloz47, qhix03, qhix47]
//!   w4: [qhiy03, qhiy47, qhiz03, qhiz47]

#[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
use core::arch::wasm32::*;

pub const CWBVH_NODE_U32: usize = 20;
pub const CWBVH_NODE_BYTES: usize = 80;
pub const CWBVH_MAX_LEAF_PRIMS: usize = 6;
pub const CWBVH_MAX_LEAF_OFFSET: usize = 31;
pub const CWBVH_WRAPPER_SLICE_MAX: usize = 36;
const SAH_BINS: usize = 12;

#[derive(Clone, Debug)]
pub struct Bvh2Result {
    pub nodes_f32: Vec<f32>,
    pub node_count: usize,
    pub order: Vec<u32>,
    pub root_min: [f32; 3],
    pub root_max: [f32; 3],
}

#[derive(Clone, Debug)]
pub struct CwbvhResult {
    pub nodes_u32: Vec<u32>,
    pub node_count: usize,
    pub bvh2_node_count: usize,
    pub root_min: [f32; 3],
    pub root_max: [f32; 3],
}

#[inline]
fn f32_to_u32_vec(nodes_f32: &[f32], node_count: usize) -> Vec<u32> {
    let n = (node_count * 8).min(nodes_f32.len());
    let mut out = Vec::with_capacity(n);
    for &v in &nodes_f32[..n] {
        out.push(v.to_bits());
    }
    out
}

#[inline]
fn u32_to_f32_bits(u: u32) -> f32 {
    f32::from_bits(u)
}

#[inline]
fn aabb_area(min: [f32; 3], max: [f32; 3]) -> f32 {
    let dx = (max[0] - min[0]).max(0.0);
    let dy = (max[1] - min[1]).max(0.0);
    let dz = (max[2] - min[2]).max(0.0);
    2.0 * (dx * dy + dy * dz + dz * dx)
}

/// Iterative 12-bin SAH BVH2 builder emitting 32-byte pre-order GPU nodes.
/// Uses `wasm32 simd128` 4-lane min/max box reductions on WebAssembly targets.
pub fn build_bvh2_from_bounds(
    bounds_min: &[f32],
    bounds_max: &[f32],
    count: usize,
    max_leaf: usize,
) -> Bvh2Result {
    if count == 0 || bounds_min.len() < count * 3 || bounds_max.len() < count * 3 {
        return Bvh2Result {
            nodes_f32: Vec::new(),
            node_count: 0,
            order: Vec::new(),
            root_min: [0.0; 3],
            root_max: [0.0; 3],
        };
    }

    let leaf_cap = max_leaf.max(1);
    let mut bmin4 = vec![[0.0f32; 4]; count];
    let mut bmax4 = vec![[0.0f32; 4]; count];
    let mut cents = vec![[0.0f32; 4]; count];
    let mut order = Vec::with_capacity(count);
    for i in 0..count {
        let b = i * 3;
        let x0 = bounds_min[b];
        let y0 = bounds_min[b + 1];
        let z0 = bounds_min[b + 2];
        let x1 = bounds_max[b];
        let y1 = bounds_max[b + 1];
        let z1 = bounds_max[b + 2];
        bmin4[i] = [x0, y0, z0, 0.0];
        bmax4[i] = [x1, y1, z1, 0.0];
        cents[i] = [(x0 + x1) * 0.5, (y0 + y1) * 0.5, (z0 + z1) * 0.5, 0.0];
        order.push(i as u32);
    }

    let max_nodes = (count * 2).max(2);
    let mut nodes_u32 = vec![0u32; max_nodes * 8];
    let mut node_count = 0usize;

    let mut bin_min: [[f32; 4]; SAH_BINS];
    let mut bin_max: [[f32; 4]; SAH_BINS];
    let mut bin_cnt: [u32; SAH_BINS];
    let mut left_area = [0.0f32; SAH_BINS - 1];
    let mut left_cnt = [0u32; SAH_BINS - 1];

    let mut stack = [(0usize, 0usize, -1isize); 256];
    let mut sp = 0usize;
    stack[0] = (0, count, -1);
    sp += 1;

    while sp > 0 {
        sp -= 1;
        let (start, end, parent_idx) = stack[sp];
        let my_idx = node_count;
        node_count += 1;
        if my_idx * 8 + 8 > nodes_u32.len() {
            nodes_u32.resize((my_idx + 16) * 8, 0);
        }
        let nb = my_idx * 8;

        if parent_idx >= 0 {
            nodes_u32[parent_idx as usize * 8 + 3] = my_idx as u32;
        }

        let (bmin, bmax, cmin, cmax) = reduce_range_bounds(&bmin4, &bmax4, &cents, &order[start..end]);

        nodes_u32[nb] = bmin[0].to_bits();
        nodes_u32[nb + 1] = bmin[1].to_bits();
        nodes_u32[nb + 2] = bmin[2].to_bits();
        nodes_u32[nb + 4] = bmax[0].to_bits();
        nodes_u32[nb + 5] = bmax[1].to_bits();
        nodes_u32[nb + 6] = bmax[2].to_bits();

        let cnt = end - start;
        if cnt <= leaf_cap || sp >= 253 {
            nodes_u32[nb + 3] = start as u32;
            nodes_u32[nb + 7] = (cnt as u32) & 0x3FFF_FFFF;
            continue;
        }

        let ext_x = cmax[0] - cmin[0];
        let ext_y = cmax[1] - cmin[1];
        let ext_z = cmax[2] - cmin[2];
        let mut best_axis = if ext_x >= ext_y && ext_x >= ext_z {
            0usize
        } else if ext_y >= ext_z {
            1usize
        } else {
            2usize
        };
        let parent_area = aabb_area([bmin[0], bmin[1], bmin[2]], [bmax[0], bmax[1], bmax[2]]).max(1e-12);
        let mut best_cost = f32::INFINITY;
        let mut best_pos = 0.0f32;

        for axis in 0..3 {
            let c_lo = cmin[axis];
            let c_hi = cmax[axis];
            let span = c_hi - c_lo;
            if span <= 1e-12 {
                continue;
            }
            bin_min = [[f32::INFINITY; 4]; SAH_BINS];
            bin_max = [[f32::NEG_INFINITY; 4]; SAH_BINS];
            bin_cnt = [0u32; SAH_BINS];
            let scale = (SAH_BINS as f32) / span;

            for &prim in &order[start..end] {
                let p = prim as usize;
                let mut b = ((cents[p][axis] - c_lo) * scale) as isize;
                if b < 0 {
                    b = 0;
                } else if b >= SAH_BINS as isize {
                    b = SAH_BINS as isize - 1;
                }
                let bi = b as usize;
                bin_cnt[bi] += 1;
                simd_min_assign(&mut bin_min[bi], &bmin4[p]);
                simd_max_assign(&mut bin_max[bi], &bmax4[p]);
            }

            let mut a_min = [f32::INFINITY; 4];
            let mut a_max = [f32::NEG_INFINITY; 4];
            let mut a_cnt = 0u32;
            for s in 0..(SAH_BINS - 1) {
                if bin_cnt[s] > 0 {
                    simd_min_assign(&mut a_min, &bin_min[s]);
                    simd_max_assign(&mut a_max, &bin_max[s]);
                    a_cnt += bin_cnt[s];
                }
                left_cnt[s] = a_cnt;
                left_area[s] = if a_cnt > 0 {
                    aabb_area([a_min[0], a_min[1], a_min[2]], [a_max[0], a_max[1], a_max[2]])
                } else {
                    0.0
                };
            }

            a_min = [f32::INFINITY; 4];
            a_max = [f32::NEG_INFINITY; 4];
            a_cnt = 0;
            for s in (0..(SAH_BINS - 1)).rev() {
                let rs = s + 1;
                if bin_cnt[rs] > 0 {
                    simd_min_assign(&mut a_min, &bin_min[rs]);
                    simd_max_assign(&mut a_max, &bin_max[rs]);
                    a_cnt += bin_cnt[rs];
                }
                let lc = left_cnt[s];
                if lc == 0 || a_cnt == 0 {
                    continue;
                }
                let r_area = aabb_area([a_min[0], a_min[1], a_min[2]], [a_max[0], a_max[1], a_max[2]]);
                let cost = 1.0 + ((lc as f32) * left_area[s] + (a_cnt as f32) * r_area) / parent_area;
                if cost < best_cost {
                    best_cost = cost;
                    best_axis = axis;
                    best_pos = c_lo + ((s + 1) as f32) * (span / (SAH_BINS as f32));
                }
            }
        }

        let mut mid = start;
        if best_cost < (cnt as f32) && best_cost.is_finite() {
            let mut i = start;
            let mut j = end - 1;
            while i <= j {
                let c = cents[order[i] as usize][best_axis];
                if c < best_pos {
                    i += 1;
                } else {
                    order.swap(i, j);
                    if j == 0 {
                        break;
                    }
                    j -= 1;
                }
            }
            mid = i;
        }
        if mid <= start || mid >= end {
            mid = (start + end) >> 1;
        }

        nodes_u32[nb + 3] = 0;
        nodes_u32[nb + 7] = ((best_axis as u32) & 3) << 30;

        // Push right first so left is at `my_idx + 1` in pre-order.
        stack[sp] = (mid, end, my_idx as isize);
        sp += 1;
        stack[sp] = (start, mid, -1);
        sp += 1;
    }

    let mut nodes_f32 = Vec::with_capacity(node_count * 8);
    for &u in &nodes_u32[..node_count * 8] {
        nodes_f32.push(f32::from_bits(u));
    }
    let root_min = [nodes_f32[0], nodes_f32[1], nodes_f32[2]];
    let root_max = [nodes_f32[4], nodes_f32[5], nodes_f32[6]];
    Bvh2Result {
        nodes_f32,
        node_count,
        order,
        root_min,
        root_max,
    }
}

#[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
#[inline]
fn simd_min_assign(acc: &mut [f32; 4], v: &[f32; 4]) {
    unsafe {
        let a = v128_load(acc.as_ptr() as *const v128);
        let b = v128_load(v.as_ptr() as *const v128);
        v128_store(acc.as_mut_ptr() as *mut v128, f32x4_min(a, b));
    }
}

#[cfg(not(all(target_arch = "wasm32", target_feature = "simd128")))]
#[inline]
fn simd_min_assign(acc: &mut [f32; 4], v: &[f32; 4]) {
    for k in 0..3 {
        if v[k] < acc[k] {
            acc[k] = v[k];
        }
    }
}

#[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
#[inline]
fn simd_max_assign(acc: &mut [f32; 4], v: &[f32; 4]) {
    unsafe {
        let a = v128_load(acc.as_ptr() as *const v128);
        let b = v128_load(v.as_ptr() as *const v128);
        v128_store(acc.as_mut_ptr() as *mut v128, f32x4_max(a, b));
    }
}

#[cfg(not(all(target_arch = "wasm32", target_feature = "simd128")))]
#[inline]
fn simd_max_assign(acc: &mut [f32; 4], v: &[f32; 4]) {
    for k in 0..3 {
        if v[k] > acc[k] {
            acc[k] = v[k];
        }
    }
}

#[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
fn reduce_range_bounds(
    bmin4: &[[f32; 4]],
    bmax4: &[[f32; 4]],
    cents: &[[f32; 4]],
    slice: &[u32],
) -> ([f32; 4], [f32; 4], [f32; 4], [f32; 4]) {
    unsafe {
        let mut vbmin = f32x4_splat(f32::INFINITY);
        let mut vbmax = f32x4_splat(f32::NEG_INFINITY);
        let mut vcmin = vbmin;
        let mut vcmax = vbmax;
        for &prim in slice {
            let p = prim as usize;
            let lmin = v128_load(bmin4[p].as_ptr() as *const v128);
            let lmax = v128_load(bmax4[p].as_ptr() as *const v128);
            let lc = v128_load(cents[p].as_ptr() as *const v128);
            vbmin = f32x4_min(vbmin, lmin);
            vbmax = f32x4_max(vbmax, lmax);
            vcmin = f32x4_min(vcmin, lc);
            vcmax = f32x4_max(vcmax, lc);
        }
        let mut bmin = [0.0f32; 4];
        let mut bmax = [0.0f32; 4];
        let mut cmin = [0.0f32; 4];
        let mut cmax = [0.0f32; 4];
        v128_store(bmin.as_mut_ptr() as *mut v128, vbmin);
        v128_store(bmax.as_mut_ptr() as *mut v128, vbmax);
        v128_store(cmin.as_mut_ptr() as *mut v128, vcmin);
        v128_store(cmax.as_mut_ptr() as *mut v128, vcmax);
        (bmin, bmax, cmin, cmax)
    }
}

#[cfg(not(all(target_arch = "wasm32", target_feature = "simd128")))]
fn reduce_range_bounds(
    bmin4: &[[f32; 4]],
    bmax4: &[[f32; 4]],
    cents: &[[f32; 4]],
    slice: &[u32],
) -> ([f32; 4], [f32; 4], [f32; 4], [f32; 4]) {
    let mut bmin = [f32::INFINITY; 4];
    let mut bmax = [f32::NEG_INFINITY; 4];
    let mut cmin = [f32::INFINITY; 4];
    let mut cmax = [f32::NEG_INFINITY; 4];
    for &prim in slice {
        let p = prim as usize;
        simd_min_assign(&mut bmin, &bmin4[p]);
        simd_max_assign(&mut bmax, &bmax4[p]);
        simd_min_assign(&mut cmin, &cents[p]);
        simd_max_assign(&mut cmax, &cents[p]);
    }
    (bmin, bmax, cmin, cmax)
}

/// Computes CWBVH IEEE-754 conservative power-of-2 grid origin, scale, and biased exponent byte.
/// Ensures `eb` is always in `1..=254` (clamped at min exp `-126`) so WGSL `bitcast<f32>(eb << 23)`
/// never flushes subnormal `eb == 0` to `0.0` or overflows to `Inf/NaN` (`eb == 255`).
#[inline]
pub fn quantize_axis_bounds(p_min: f32, p_max: f32) -> (f32, f32, u32) {
    let extent64 = (p_max as f64) - (p_min as f64);
    if !(extent64 > 0.0) || !extent64.is_finite() {
        let min_norm = f32::from_bits(1u32 << 23); // 2^-126 (eb = 1)
        return (p_min, min_norm, 1u32);
    }
    let min_step = extent64 / 255.0;
    let mut exp = (min_step.log2().ceil()) as i32;
    if exp < -126 {
        exp = -126;
    } else if exp > 127 {
        exp = 127;
    }
    let mut scale = f32::from_bits(((exp + 127) as u32) << 23);
    if !(scale > 0.0) || (p_min as f64) + 255.0 * (scale as f64) < (p_max as f64) {
        if exp < 127 {
            exp += 1;
            scale = f32::from_bits(((exp + 127) as u32) << 23);
        }
    }
    (p_min, scale, (exp + 127) as u32)
}

#[inline]
pub fn quantize_child_range(p: f32, scale: f32, c_min: f32, c_max: f32) -> (u8, u8) {
    if !(scale > 0.0) || !scale.is_finite() {
        return (0, 255);
    }
    let inv = 1.0 / (scale as f64);
    let q_lo = (((c_min as f64) - (p as f64)) * inv).floor().clamp(0.0, 255.0) as u8;
    let q_hi = (((c_max as f64) - (p as f64)) * inv).ceil().clamp(0.0, 255.0) as u8;
    (q_lo, q_hi.max(q_lo))
}

/// Decodes child slot `0..7` world AABB from quantized 80-byte CWBVH8 node (1:1 GPU parity).
pub fn decode_cwbvh_child_aabb(nodes_u32: &[u32], node_idx: usize, slot: usize) -> ([f32; 3], [f32; 3]) {
    let nb = node_idx * CWBVH_NODE_U32;
    let px = f32::from_bits(nodes_u32[nb]);
    let py = f32::from_bits(nodes_u32[nb + 1]);
    let pz = f32::from_bits(nodes_u32[nb + 2]);
    let e_pack = nodes_u32[nb + 3];
    let ex = e_pack & 0xFF;
    let ey = (e_pack >> 8) & 0xFF;
    let ez = (e_pack >> 16) & 0xFF;
    let sx = if ex == 0 { 2.0f32.powi(-127) } else { f32::from_bits(ex << 23) };
    let sy = if ey == 0 { 2.0f32.powi(-127) } else { f32::from_bits(ey << 23) };
    let sz = if ez == 0 { 2.0f32.powi(-127) } else { f32::from_bits(ez << 23) };

    let hi_half = slot >= 4;
    let sh = (slot & 3) * 8;
    let base = if hi_half { 1 } else { 0 };
    let qlx = (nodes_u32[nb + 8 + base] >> sh) & 0xFF;
    let qly = (nodes_u32[nb + 10 + base] >> sh) & 0xFF;
    let qlz = (nodes_u32[nb + 12 + base] >> sh) & 0xFF;
    let qhx = (nodes_u32[nb + 14 + base] >> sh) & 0xFF;
    let qhy = (nodes_u32[nb + 16 + base] >> sh) & 0xFF;
    let qhz = (nodes_u32[nb + 18 + base] >> sh) & 0xFF;

    (
        [px + (qlx as f32) * sx, py + (qly as f32) * sy, pz + (qlz as f32) * sz],
        [px + (qhx as f32) * sx, py + (qhy as f32) * sy, pz + (qhz as f32) * sz],
    )
}

/// Collapses a pre-order 32-byte GPU BVH2 tree into 80-byte Quantized 8-Wide CWBVH nodes
/// using exact breadth-first contiguous child layout (1:1 WGSL traversal parity).
pub fn collapse_bvh2_to_cwbvh8(bvh2_nodes_f32: &[f32], bvh2_node_count: usize) -> CwbvhResult {
    let n2 = bvh2_node_count.min(bvh2_nodes_f32.len() / 8);
    if n2 == 0 {
        return CwbvhResult {
            nodes_u32: Vec::new(),
            node_count: 0,
            bvh2_node_count: 0,
            root_min: [0.0; 3],
            root_max: [0.0; 3],
        };
    }

    let u2 = f32_to_u32_vec(bvh2_nodes_f32, n2);
    let root_min = [u32_to_f32_bits(u2[0]), u32_to_f32_bits(u2[1]), u32_to_f32_bits(u2[2])];
    let root_max = [u32_to_f32_bits(u2[4]), u32_to_f32_bits(u2[5]), u32_to_f32_bits(u2[6])];

    let is_interior = |idx: usize| -> bool {
        if idx >= n2 {
            return false;
        }
        let b = idx * 8;
        if (u2[b + 7] & 0x3FFF_FFFF) != 0 {
            return false;
        }
        let r = u2[b + 3] as usize;
        idx + 1 < n2 && r > idx + 1 && r < n2
    };

    let bvh2_half_area = |idx: usize| -> f32 {
        let b = idx * 8;
        let dx = (u32_to_f32_bits(u2[b + 4]) - u32_to_f32_bits(u2[b])).max(0.0);
        let dy = (u32_to_f32_bits(u2[b + 5]) - u32_to_f32_bits(u2[b + 1])).max(0.0);
        let dz = (u32_to_f32_bits(u2[b + 6]) - u32_to_f32_bits(u2[b + 2])).max(0.0);
        dx * dy + dy * dz + dz * dx
    };

    let max_out_nodes = (n2 * 2 + 256).max(64);
    let mut nodes_u32 = vec![0u32; max_out_nodes * CWBVH_NODE_U32];
    let mut next_node_idx = 1usize;

    let emit_node = |nodes_u32: &mut Vec<u32>,
                     out_idx: usize,
                     p_min_x: f32,
                     p_min_y: f32,
                     p_min_z: f32,
                     p_max_x: f32,
                     p_max_y: f32,
                     p_max_z: f32,
                     slots: &[(u32, f32, f32, f32, f32, f32, f32)],
                     imask: u32,
                     child_base: u32,
                     prim_base: u32| {
        if out_idx * CWBVH_NODE_U32 + CWBVH_NODE_U32 > nodes_u32.len() {
            nodes_u32.resize((out_idx + 64) * CWBVH_NODE_U32, 0);
        }
        let (px, sx, ex) = quantize_axis_bounds(p_min_x, p_max_x);
        let (py, sy, ey) = quantize_axis_bounds(p_min_y, p_max_y);
        let (pz, sz, ez) = quantize_axis_bounds(p_min_z, p_max_z);

        let nb = out_idx * CWBVH_NODE_U32;
        nodes_u32[nb] = px.to_bits();
        nodes_u32[nb + 1] = py.to_bits();
        nodes_u32[nb + 2] = pz.to_bits();
        nodes_u32[nb + 3] = ex | (ey << 8) | (ez << 16) | ((imask & 0xFF) << 24);
        nodes_u32[nb + 4] = child_base;
        nodes_u32[nb + 5] = prim_base;

        let mut meta0 = 0u32;
        let mut meta1 = 0u32;
        let mut qlox03 = 0u32;
        let mut qlox47 = 0u32;
        let mut qloy03 = 0u32;
        let mut qloy47 = 0u32;
        let mut qloz03 = 0u32;
        let mut qloz47 = 0u32;
        let mut qhix03 = 0u32;
        let mut qhix47 = 0u32;
        let mut qhiy03 = 0u32;
        let mut qhiy47 = 0u32;
        let mut qhiz03 = 0u32;
        let mut qhiz47 = 0u32;

        for (i, &(meta, min_x, min_y, min_z, max_x, max_y, max_z)) in slots.iter().take(8).enumerate() {
            let (lx0, lx1) = quantize_child_range(px, sx, min_x, max_x);
            let (ly0, ly1) = quantize_child_range(py, sy, min_y, max_y);
            let (lz0, lz1) = quantize_child_range(pz, sz, min_z, max_z);
            let sh = (i & 3) * 8;
            if i < 4 {
                meta0 |= (meta & 0xFF) << sh;
                qlox03 |= (lx0 as u32) << sh;
                qloy03 |= (ly0 as u32) << sh;
                qloz03 |= (lz0 as u32) << sh;
                qhix03 |= (lx1 as u32) << sh;
                qhiy03 |= (ly1 as u32) << sh;
                qhiz03 |= (lz1 as u32) << sh;
            } else {
                meta1 |= (meta & 0xFF) << sh;
                qlox47 |= (lx0 as u32) << sh;
                qloy47 |= (ly0 as u32) << sh;
                qloz47 |= (lz0 as u32) << sh;
                qhix47 |= (lx1 as u32) << sh;
                qhiy47 |= (ly1 as u32) << sh;
                qhiz47 |= (lz1 as u32) << sh;
            }
        }

        nodes_u32[nb + 6] = meta0;
        nodes_u32[nb + 7] = meta1;
        nodes_u32[nb + 8] = qlox03;
        nodes_u32[nb + 9] = qlox47;
        nodes_u32[nb + 10] = qloy03;
        nodes_u32[nb + 11] = qloy47;
        nodes_u32[nb + 12] = qloz03;
        nodes_u32[nb + 13] = qloz47;
        nodes_u32[nb + 14] = qhix03;
        nodes_u32[nb + 15] = qhix47;
        nodes_u32[nb + 16] = qhiy03;
        nodes_u32[nb + 17] = qhiy47;
        nodes_u32[nb + 18] = qhiz03;
        nodes_u32[nb + 19] = qhiz47;
    };

    enum Task {
        Bvh2 { bvh2_idx: usize, out_idx: usize },
        LeafWrap {
            first: usize,
            count: usize,
            min_x: f32,
            min_y: f32,
            min_z: f32,
            max_x: f32,
            max_y: f32,
            max_z: f32,
            out_idx: usize,
        },
    }

    let mut queue = Vec::with_capacity(n2 + 32);
    queue.push(Task::Bvh2 { bvh2_idx: 0, out_idx: 0 });
    let mut q_head = 0usize;

    while q_head < queue.len() {
        match queue[q_head] {
            Task::LeafWrap {
                first,
                count,
                min_x,
                min_y,
                min_z,
                max_x,
                max_y,
                max_z,
                out_idx,
            } => {
                q_head += 1;
                let mut slots = Vec::with_capacity(8);
                let mut imask = 0u32;
                let mut child_base = 0u32;
                let mut prim_base = first as u32;

                if count <= CWBVH_WRAPPER_SLICE_MAX {
                    let mut cur = 0usize;
                    let mut slot_idx = 0usize;
                    while cur < count && slot_idx < 6 {
                        let slice = CWBVH_MAX_LEAF_PRIMS.min(count - cur);
                        let meta = (((slice as u32 + 1) & 7) << 5) | ((cur as u32) & 31);
                        slots.push((meta, min_x, min_y, min_z, max_x, max_y, max_z));
                        cur += slice;
                        slot_idx += 1;
                    }
                } else {
                    let k = 8.min((count + CWBVH_WRAPPER_SLICE_MAX - 1) / CWBVH_WRAPPER_SLICE_MAX);
                    let sub_count = (count + k - 1) / k;
                    let mut child_tasks = Vec::with_capacity(k);
                    let mut cursor = first;
                    while cursor < first + count {
                        let take = sub_count.min(first + count - cursor);
                        child_tasks.push((cursor, take));
                        cursor += take;
                    }
                    child_base = next_node_idx as u32;
                    next_node_idx += child_tasks.len();
                    prim_base = 0;
                    for (i, &(cf, cc)) in child_tasks.iter().enumerate() {
                        imask |= 1u32 << i;
                        slots.push((0x20 | ((i as u32) & 7), min_x, min_y, min_z, max_x, max_y, max_z));
                        queue.push(Task::LeafWrap {
                            first: cf,
                            count: cc,
                            min_x,
                            min_y,
                            min_z,
                            max_x,
                            max_y,
                            max_z,
                            out_idx: child_base as usize + i,
                        });
                    }
                }
                emit_node(
                    &mut nodes_u32,
                    out_idx,
                    min_x,
                    min_y,
                    min_z,
                    max_x,
                    max_y,
                    max_z,
                    &slots,
                    imask,
                    child_base,
                    prim_base,
                );
            }
            Task::Bvh2 { bvh2_idx, out_idx } => {
                q_head += 1;
                let nb = bvh2_idx * 8;
                let p_min_x = u32_to_f32_bits(u2[nb]);
                let p_min_y = u32_to_f32_bits(u2[nb + 1]);
                let p_min_z = u32_to_f32_bits(u2[nb + 2]);
                let p_max_x = u32_to_f32_bits(u2[nb + 4]);
                let p_max_y = u32_to_f32_bits(u2[nb + 5]);
                let p_max_z = u32_to_f32_bits(u2[nb + 6]);
                let root_cnt = (u2[nb + 7] & 0x3FFF_FFFF) as usize;

                if root_cnt > 0 {
                    queue.push(Task::LeafWrap {
                        first: u2[nb + 3] as usize,
                        count: root_cnt,
                        min_x: p_min_x,
                        min_y: p_min_y,
                        min_z: p_min_z,
                        max_x: p_max_x,
                        max_y: p_max_y,
                        max_z: p_max_z,
                        out_idx,
                    });
                    continue;
                }

                if !is_interior(bvh2_idx) {
                    emit_node(
                        &mut nodes_u32,
                        out_idx,
                        p_min_x,
                        p_min_y,
                        p_min_z,
                        p_max_x,
                        p_max_y,
                        p_max_z,
                        &[],
                        0,
                        0,
                        0,
                    );
                    continue;
                }

                let mut work = Vec::with_capacity(8);
                work.push(bvh2_idx + 1);
                work.push(u2[nb + 3] as usize);
                while work.len() < 8 {
                    let mut best_pos: Option<usize> = None;
                    let mut best_area = -1.0f32;
                    for (i, &ci) in work.iter().enumerate() {
                        if !is_interior(ci) {
                            continue;
                        }
                        let area = bvh2_half_area(ci);
                        if area >= best_area {
                            best_area = area;
                            best_pos = Some(i);
                        }
                    }
                    let Some(bp) = best_pos else { break };
                    let expand_idx = work[bp];
                    let left_c = expand_idx + 1;
                    let right_c = u2[expand_idx * 8 + 3] as usize;
                    work[bp] = left_c;
                    work.insert(bp + 1, right_c);
                }

                let mut min_inline_prim = usize::MAX;
                for &ci in &work {
                    let c_cnt = (u2[ci * 8 + 7] & 0x3FFF_FFFF) as usize;
                    if c_cnt > 0 && c_cnt <= CWBVH_MAX_LEAF_PRIMS {
                        let c_first = u2[ci * 8 + 3] as usize;
                        if c_first < min_inline_prim {
                            min_inline_prim = c_first;
                        }
                    }
                }
                let prim_base = if min_inline_prim < usize::MAX { min_inline_prim } else { 0 };

                enum ChildMode {
                    Leaf { ci: usize, cnt: usize, off: usize },
                    Wrap { ci: usize, cnt: usize, first: usize, int_slot: usize },
                    Interior { ci: usize, int_slot: usize },
                }

                let mut child_modes = Vec::with_capacity(work.len());
                let mut num_internal = 0usize;
                for &ci in &work {
                    let c_cnt = (u2[ci * 8 + 7] & 0x3FFF_FFFF) as usize;
                    let c_first = u2[ci * 8 + 3] as usize;
                    if c_cnt > 0 {
                        if c_cnt <= CWBVH_MAX_LEAF_PRIMS && (c_first - prim_base) <= CWBVH_MAX_LEAF_OFFSET {
                            child_modes.push(ChildMode::Leaf {
                                ci,
                                cnt: c_cnt,
                                off: c_first - prim_base,
                            });
                        } else {
                            child_modes.push(ChildMode::Wrap {
                                ci,
                                cnt: c_cnt,
                                first: c_first,
                                int_slot: num_internal,
                            });
                            num_internal += 1;
                        }
                    } else {
                        child_modes.push(ChildMode::Interior {
                            ci,
                            int_slot: num_internal,
                        });
                        num_internal += 1;
                    }
                }

                let child_base = if num_internal > 0 { next_node_idx } else { 0 };
                next_node_idx += num_internal;

                let mut slots = Vec::with_capacity(child_modes.len());
                let mut imask = 0u32;
                for (i, cm) in child_modes.iter().enumerate() {
                    let ci = match *cm {
                        ChildMode::Leaf { ci, .. }
                        | ChildMode::Wrap { ci, .. }
                        | ChildMode::Interior { ci, .. } => ci,
                    };
                    let cb = ci * 8;
                    let min_x = u32_to_f32_bits(u2[cb]);
                    let min_y = u32_to_f32_bits(u2[cb + 1]);
                    let min_z = u32_to_f32_bits(u2[cb + 2]);
                    let max_x = u32_to_f32_bits(u2[cb + 4]);
                    let max_y = u32_to_f32_bits(u2[cb + 5]);
                    let max_z = u32_to_f32_bits(u2[cb + 6]);

                    match *cm {
                        ChildMode::Leaf { cnt, off, .. } => {
                            let meta = (((cnt as u32 + 1) & 7) << 5) | ((off as u32) & 31);
                            slots.push((meta, min_x, min_y, min_z, max_x, max_y, max_z));
                        }
                        ChildMode::Wrap { cnt, first, int_slot, .. } => {
                            imask |= 1u32 << i;
                            slots.push((0x20 | ((int_slot as u32) & 7), min_x, min_y, min_z, max_x, max_y, max_z));
                            queue.push(Task::LeafWrap {
                                first,
                                count: cnt,
                                min_x,
                                min_y,
                                min_z,
                                max_x,
                                max_y,
                                max_z,
                                out_idx: child_base + int_slot,
                            });
                        }
                        ChildMode::Interior { ci, int_slot } => {
                            imask |= 1u32 << i;
                            slots.push((0x20 | ((int_slot as u32) & 7), min_x, min_y, min_z, max_x, max_y, max_z));
                            queue.push(Task::Bvh2 {
                                bvh2_idx: ci,
                                out_idx: child_base + int_slot,
                            });
                        }
                    }
                }

                emit_node(
                    &mut nodes_u32,
                    out_idx,
                    p_min_x,
                    p_min_y,
                    p_min_z,
                    p_max_x,
                    p_max_y,
                    p_max_z,
                    &slots,
                    imask,
                    child_base as u32,
                    prim_base as u32,
                );
            }
        }
    }

    nodes_u32.truncate(next_node_idx * CWBVH_NODE_U32);
    CwbvhResult {
        nodes_u32,
        node_count: next_node_idx,
        bvh2_node_count: n2,
        root_min,
        root_max,
    }
}

/// Copies a CWBVH8 buffer into `dst_u32` at `dst_node_off`, rebasing `childBase` and `primBase`.
pub fn copy_biased_cwbvh(
    src_u32: &[u32],
    src_node_count: usize,
    dst_u32: &mut [u32],
    node_off: usize,
    prim_off: usize,
) {
    let total = src_node_count * CWBVH_NODE_U32;
    let dst_base = node_off * CWBVH_NODE_U32;
    dst_u32[dst_base..dst_base + total].copy_from_slice(&src_u32[..total]);
    if node_off == 0 && prim_off == 0 {
        return;
    }
    let noff = node_off as u32;
    let poff = prim_off as u32;
    for ni in 0..src_node_count {
        let nb = dst_base + ni * CWBVH_NODE_U32;
        if (dst_u32[nb + 3] >> 24) != 0 {
            dst_u32[nb + 4] = dst_u32[nb + 4].wrapping_add(noff);
        }
        let m0 = dst_u32[nb + 6];
        let m1 = dst_u32[nb + 7];
        let mut has_leaf = false;
        for s in 0..4 {
            if ((m0 >> (s * 8 + 5)) & 7) >= 2 {
                has_leaf = true;
                break;
            }
            if ((m1 >> (s * 8 + 5)) & 7) >= 2 {
                has_leaf = true;
                break;
            }
        }
        if has_leaf {
            dst_u32[nb + 5] = dst_u32[nb + 5].wrapping_add(poff);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cwbvh8_conservative_bounds_10k_tris() {
        let n = 10_000usize;
        let mut bmin = Vec::with_capacity(n * 3);
        let mut bmax = Vec::with_capacity(n * 3);
        let mut s = 1337u32;
        let mut rnd = || {
            s ^= s << 13;
            s ^= s >> 17;
            s ^= s << 5;
            (s as f32) / (u32::MAX as f32)
        };
        for _ in 0..n {
            let x = rnd() * 100.0 - 50.0;
            let y = rnd() * 50.0 - 25.0;
            let z = rnd() * 100.0 - 50.0;
            let dx = 0.05 + rnd() * 1.5;
            let dy = 0.05 + rnd() * 1.5;
            let dz = 0.05 + rnd() * 1.5;
            bmin.extend_from_slice(&[x, y, z]);
            bmax.extend_from_slice(&[x + dx, y + dy, z + dz]);
        }
        let b2 = build_bvh2_from_bounds(&bmin, &bmax, n, 4);
        assert!(b2.node_count > 1);
        let cw = collapse_bvh2_to_cwbvh8(&b2.nodes_f32, b2.node_count);
        assert!(cw.node_count > 0);
        // Verify every child slot outer-bounds its decoded box inside parent root bounds.
        let imask = (cw.nodes_u32[3] >> 24) & 0xFF;
        assert_ne!(imask, 0);
        for slot in 0..8 {
            if (imask & (1 << slot)) != 0 {
                let (cmin, cmax) = decode_cwbvh_child_aabb(&cw.nodes_u32, 0, slot);
                for k in 0..3 {
                    let (_p, scale, _e) = quantize_axis_bounds(cw.root_min[k], cw.root_max[k]);
                    let tol = scale.max(1e-4);
                    assert!(cmin[k] >= cw.root_min[k] - tol, "cmin={} root_min={}", cmin[k], cw.root_min[k]);
                    assert!(cmax[k] <= cw.root_min[k] + 255.0 * scale + tol, "cmax={} bound={}", cmax[k], cw.root_min[k] + 255.0 * scale);
                    assert!(cmin[k] <= cmax[k]);
                }
            }
        }
    }

    #[test]
    fn leaf_wrap_handles_oversized_single_leaf() {
        // 50 colocated primitives forced into 1 leaf via max_leaf=64.
        let bmin = vec![0.0f32; 50 * 3];
        let bmax = vec![1.0f32; 50 * 3];
        let b2 = build_bvh2_from_bounds(&bmin, &bmax, 50, 64);
        assert_eq!(b2.node_count, 1);
        let cw = collapse_bvh2_to_cwbvh8(&b2.nodes_f32, b2.node_count);
        assert!(cw.node_count >= 2);
        // Bias copy preserves offsets cleanly.
        let mut dst = vec![0u32; (5 + cw.node_count) * CWBVH_NODE_U32];
        copy_biased_cwbvh(&cw.nodes_u32, cw.node_count, &mut dst, 5, 128);
        assert_eq!(dst[5 * CWBVH_NODE_U32 + 4], cw.nodes_u32[4] + 5);
    }

    #[test]
    fn quantize_axis_bounds_avoids_zero_and_inf_exponents() {
        // Tiny subnormal extent + huge f32-overflowing extent both stay in eb 1..=254
        let (_p0, s0, e0) = quantize_axis_bounds(1.0, 1.0 + 1e-40);
        assert!(e0 >= 1 && e0 <= 254 && s0 > 0.0 && s0.is_finite());
        let (_p1, s1, e1) = quantize_axis_bounds(0.0, 0.0);
        assert!(e1 >= 1 && e1 <= 254 && s1 > 0.0);
        let (p2, s2, e2) = quantize_axis_bounds(-2.0e38, 2.0e38);
        assert_eq!(p2, -2.0e38);
        assert!(e2 >= 1 && e2 <= 254 && s2 > 0.0 && s2.is_finite());
        let (ql, qh) = quantize_child_range(p2, s2, -2.0e38, 2.0e38);
        assert_eq!(ql, 0);
        assert!(p2 + (qh as f32) * s2 >= 2.0e38, "quantized max={} < 2.0e38", p2 + (qh as f32) * s2);
    }
}

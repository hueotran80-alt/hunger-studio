//! Web Blender Studio — Rust path-tracing render kernel (WASM + native).
//!
//! Binned-SAH BVH2 + 4-wide SIMD BVH4 with O(N) refit, Principled BSDF
//! (GGX/VNDF, anisotropy, clearcoat, sheen, subsurface, transmission + Beer-Lambert),
//! texture atlas (base/normal/rough/metal/emissive with TBN), NEE + MIS for
//! point/sphere/sun/spot/rect-area lights, emissive meshes & equirect HDRI,
//! homogeneous volumetric fog, QMC Sobol sampler, adaptive sampling,
//! variance-guided à-trous denoiser and AgX/ACES/Neutral/Linear tone mapping.

pub mod bake;
pub mod bvh;
pub mod bvh_cwbvh8;
pub mod env;
pub mod light_bvh;
pub mod math;
pub mod node_vm;
pub mod paint_ops;
pub mod post;
pub mod scene_abi;
pub mod tangents;
pub mod tex;
pub mod tlas;

use bvh::*;
use env::Env;
use math::*;
use post::AOV_STRIDE;
use tex::TexStore;
use std::alloc::{alloc_zeroed, dealloc, Layout};

pub const MAT_STRIDE: usize = 56;
pub const LIGHT_STRIDE: usize = 16;

#[derive(Clone, Copy)]
pub struct Material {
    pub base: V3,
    pub metal: f32,
    pub rough: f32,
    pub emit: V3,
    pub trans: f32,
    pub ior: f32,
    pub opacity: f32,
    pub base_tex: i32,
    pub normal_tex: i32,
    pub rough_tex: i32,
    pub metal_tex: i32,
    pub emit_tex: i32,
    pub clearcoat: f32,
    pub clearcoat_rough: f32,
    pub sheen: f32,
    pub sheen_rough: f32,
    pub sheen_color: V3,
    pub attenuation_color: V3,
    pub attenuation_dist: f32,
    pub normal_scale: f32,
    pub normal_scale_y: f32,
    pub anisotropy: f32,
    pub subsurface: f32,
    pub sss_radius: V3,
    pub sss_scale: f32,
    pub sss_anisotropy: f32,
    pub uv_repeat: [f32; 2],
    pub alpha_cutoff: f32,
    pub specular_intensity: f32,
    pub specular_color: V3,
    pub iridescence: f32,
    pub iridescence_ior: f32,
    pub iridescence_thickness: f32,
    pub thickness: f32,
    pub ao_tex: i32,
    pub ao_intensity: f32,
    pub ao_factor: f32,
    pub trans_tex: i32,
    pub clearcoat_tex: i32,
    pub alpha_tex: i32,
    pub spec_tex: i32,
    pub clearcoat_rough_tex: i32,
    pub clearcoat_normal_tex: i32,
    pub light_tex: i32,
    pub light_intensity: f32,
    pub sheen_color_tex: i32,
    pub sheen_rough_tex: i32,
    pub irid_tex: i32,
    pub thickness_tex: i32,
    pub spec_color_tex: i32,
    pub irid_thick_tex: i32,
    pub thin_walled: bool,
}

impl Default for Material {
    fn default() -> Self {
        Material {
            base: V3::splat(0.8),
            metal: 0.0,
            rough: 0.5,
            emit: V3::ZERO,
            trans: 0.0,
            ior: 1.5,
            opacity: 1.0,
            base_tex: -1,
            normal_tex: -1,
            rough_tex: -1,
            metal_tex: -1,
            emit_tex: -1,
            clearcoat: 0.0,
            clearcoat_rough: 0.1,
            sheen: 0.0,
            sheen_rough: 0.5,
            sheen_color: V3::ONE,
            attenuation_color: V3::ONE,
            attenuation_dist: 0.0,
            normal_scale: 1.0,
            normal_scale_y: 1.0,
            anisotropy: 0.0,
            subsurface: 0.0,
            sss_radius: v3(1.0, 0.35, 0.2),
            sss_scale: 0.05,
            sss_anisotropy: 0.0,
            uv_repeat: [1.0, 1.0],
            alpha_cutoff: 0.0,
            specular_intensity: 1.0,
            specular_color: V3::ONE,
            iridescence: 0.0,
            iridescence_ior: 1.3,
            iridescence_thickness: 400.0,
            thickness: 0.0,
            ao_tex: -1,
            ao_intensity: 1.0,
            ao_factor: 1.0,
            trans_tex: -1,
            clearcoat_tex: -1,
            alpha_tex: -1,
            spec_tex: -1,
            clearcoat_rough_tex: -1,
            clearcoat_normal_tex: -1,
            light_tex: -1,
            light_intensity: 1.0,
            sheen_color_tex: -1,
            sheen_rough_tex: -1,
            irid_tex: -1,
            thickness_tex: -1,
            spec_color_tex: -1,
            irid_thick_tex: -1,
            thin_walled: false,
        }
    }
}

#[derive(Clone, Copy)]
pub struct Light {
    /// 0: point/sphere, 1: directional/sun, 2: spot, 3: rect area
    pub kind: u32,
    pub pos: V3,
    pub color: V3,
    pub dir: V3,
    pub radius: f32,
    /// Spot: cos(outer_angle); Area: half-width.
    pub param0: f32,
    /// Spot: cos(inner_angle); Area: half-height.
    pub param1: f32,
    /// Area: normalized local U axis.
    pub area_u: V3,
}

#[derive(Clone, Copy)]
pub struct Camera {
    pub origin: V3,
    pub fwd: V3,
    pub right: V3,
    pub up: V3,
    pub aperture: f32,
    pub focus: f32,
    pub ortho: bool,
    /// Motion blur shutter fraction (0.0 = off, 0.5 = 180 deg Blender default, 1.0 = full frame).
    pub shutter: f32,
}

#[derive(Clone, Copy)]
pub struct Volume {
    pub density: f32,
    pub anisotropy: f32,
    pub color: V3,
    pub max_dist: f32,
    pub height_falloff: f32,
    pub base_height: f32,
    pub emission: V3,
    pub noise_amount: f32,
    pub noise_scale: f32,
    pub has_bounds: bool,
    pub bounds_min: V3,
    pub bounds_max: V3,
}

impl Default for Volume {
    fn default() -> Self {
        Self {
            density: 0.0,
            anisotropy: 0.0,
            color: V3::ZERO,
            max_dist: 60.0,
            height_falloff: 0.0,
            base_height: 0.0,
            emission: V3::ZERO,
            noise_amount: 0.0,
            noise_scale: 0.35,
            has_bounds: false,
            bounds_min: V3::ZERO,
            bounds_max: V3::ZERO,
        }
    }
}

#[inline]
fn vol_hash3(ip: [i32; 3]) -> f32 {
    let mut h = (ip[0] as u32).wrapping_mul(374761393)
        .wrapping_add((ip[1] as u32).wrapping_mul(668265263))
        .wrapping_add((ip[2] as u32).wrapping_mul(2147483647));
    h = (h ^ (h >> 13)).wrapping_mul(1274126177);
    h ^= h >> 16;
    (h & 0x00FF_FFFF) as f32 / 16777216.0
}

fn vol_noise3(p: V3) -> f32 {
    let fx = p.x.floor();
    let fy = p.y.floor();
    let fz = p.z.floor();
    let ix = fx as i32;
    let iy = fy as i32;
    let iz = fz as i32;
    let ux = p.x - fx;
    let uy = p.y - fy;
    let uz = p.z - fz;
    let sx = ux * ux * (3.0 - 2.0 * ux);
    let sy = uy * uy * (3.0 - 2.0 * uy);
    let sz = uz * uz * (3.0 - 2.0 * uz);
    let lerp = |a: f32, b: f32, t: f32| a + (b - a) * t;
    let nx00 = lerp(vol_hash3([ix, iy, iz]), vol_hash3([ix + 1, iy, iz]), sx);
    let nx10 = lerp(vol_hash3([ix, iy + 1, iz]), vol_hash3([ix + 1, iy + 1, iz]), sx);
    let nx01 = lerp(vol_hash3([ix, iy, iz + 1]), vol_hash3([ix + 1, iy, iz + 1]), sx);
    let nx11 = lerp(vol_hash3([ix, iy + 1, iz + 1]), vol_hash3([ix + 1, iy + 1, iz + 1]), sx);
    lerp(lerp(nx00, nx10, sy), lerp(nx01, nx11, sy), sz)
}

fn vol_fbm3(p: V3) -> f32 {
    0.55 * vol_noise3(p)
        + 0.30 * vol_noise3(p * 2.07 + v3(13.7, -5.3, 7.1))
        + 0.15 * vol_noise3(p * 4.19 + v3(-21.1, 11.4, -9.8))
}

impl Volume {
    #[inline]
    pub fn is_homogeneous(&self) -> bool {
        self.height_falloff <= 1e-5 && self.noise_amount <= 1e-4
    }

    pub fn eval_density(&self, p: V3) -> f32 {
        let maj = self.density.max(0.0);
        if maj <= 1e-6 || !maj.is_finite() {
            return 0.0;
        }
        let h_mod = if self.height_falloff > 0.0 {
            (-self.height_falloff * (p.y - self.base_height).max(0.0)).exp()
        } else {
            1.0
        };
        let noise_amt = self.noise_amount.clamp(0.0, 1.0);
        let noise_mod = if noise_amt > 1e-4 {
            let fbm = vol_fbm3(p * self.noise_scale.max(0.01));
            let t = ((fbm - 0.18) / (0.82 - 0.18)).clamp(0.0, 1.0);
            let shaped = t * t * (3.0 - 2.0 * t);
            1.0 + (shaped - 1.0) * noise_amt
        } else {
            1.0
        };
        (maj * h_mod * noise_mod).clamp(0.0, maj)
    }

    pub fn intersect_domain(&self, ro: V3, rd: V3, t_max: f32) -> (f32, f32) {
        let cap_t = t_max.min(self.max_dist.max(0.1));
        if !self.has_bounds {
            return (0.0, cap_t.max(0.0));
        }
        let inv_x = 1.0 / if rd.x.abs() < 1e-8 { if rd.x < 0.0 { -1e-8 } else { 1e-8 } } else { rd.x };
        let inv_y = 1.0 / if rd.y.abs() < 1e-8 { if rd.y < 0.0 { -1e-8 } else { 1e-8 } } else { rd.y };
        let inv_z = 1.0 / if rd.z.abs() < 1e-8 { if rd.z < 0.0 { -1e-8 } else { 1e-8 } } else { rd.z };
        let (ax, bx) = ((self.bounds_min.x - ro.x) * inv_x, (self.bounds_max.x - ro.x) * inv_x);
        let (ay, by) = ((self.bounds_min.y - ro.y) * inv_y, (self.bounds_max.y - ro.y) * inv_y);
        let (az, bz) = ((self.bounds_min.z - ro.z) * inv_z, (self.bounds_max.z - ro.z) * inv_z);
        let t_near = 0.0f32.max(ax.min(bx)).max(ay.min(by)).max(az.min(bz));
        let t_far = cap_t.min(ax.max(bx)).min(ay.max(by)).min(az.max(bz));
        (t_near, t_far)
    }

    pub fn transmittance(&self, ro: V3, rd: V3, t_max: f32, rng: &mut Sampler) -> f32 {
        let maj = self.density.max(0.0);
        if maj <= 1e-6 || !maj.is_finite() {
            return 1.0;
        }
        let (seg_n, seg_f) = self.intersect_domain(ro, rd, t_max);
        if seg_f <= seg_n + 1e-5 {
            return 1.0;
        }
        if self.is_homogeneous() {
            return (-maj * (seg_f - seg_n)).exp().clamp(0.0, 1.0);
        }
        let mut t = seg_n;
        let mut tr = 1.0f32;
        for _ in 0..32 {
            let dt = -(1.0 - rng.f()).max(1e-7).ln() / maj;
            t += dt;
            if t >= seg_f {
                break;
            }
            let d_loc = self.eval_density(ro + rd * t);
            tr *= (1.0 - d_loc / maj).clamp(0.0, 1.0);
            if tr < 1e-4 {
                return 0.0;
            }
        }
        if t < seg_f {
            tr *= (-maj * (seg_f - t) * 0.5).exp();
        }
        tr.clamp(0.0, 1.0)
    }
}

pub struct CpuBlas {
    pub bvh: Bvh,
    pub uv1s: Vec<[[f32; 2]; 3]>,
    pub vcols: Vec<[u32; 3]>,
}

#[derive(Clone, Copy)]
pub struct CpuInstance {
    pub blas_idx: usize,
    pub m4: [f32; 16],
    pub prev_m4: [f32; 16],
    pub has_prev: bool,
    pub inv_m4: [f32; 12],
    pub normal_m3: [f32; 9],
    pub mat_override: i32,
    pub tint: V3,
    pub det_sign: f32,
    pub world_min: V3,
    pub world_max: V3,
    pub local_min: [f32; 3],
    pub local_max: [f32; 3],
}

pub struct CpuTlas {
    pub blases: Vec<CpuBlas>,
    pub instances: Vec<CpuInstance>,
    pub nodes: Vec<Node>,
    pub order: Vec<u32>,
    pub root_min: V3,
    pub root_max: V3,
}

#[derive(Clone, Copy)]
pub struct SceneHit {
    pub t: f32,
    pub u: f32,
    pub v: f32,
    pub tri: u32,
    pub inst_idx: i32,
}

#[inline(always)]
fn safe_inv_f32(v: f32) -> f32 {
    if v.abs() < 1e-20 {
        if v.is_sign_negative() { -1e20 } else { 1e20 }
    } else {
        1.0 / v
    }
}

#[inline(always)]
fn slab_aabb(min: [f32; 3], max: [f32; 3], o: V3, inv: V3, tmax: f32) -> Option<f32> {
    let tx1 = (min[0] - o.x) * inv.x;
    let tx2 = (max[0] - o.x) * inv.x;
    let ty1 = (min[1] - o.y) * inv.y;
    let ty2 = (max[1] - o.y) * inv.y;
    let tz1 = (min[2] - o.z) * inv.z;
    let tz2 = (max[2] - o.z) * inv.z;
    let t0 = tx1.min(tx2).max(ty1.min(ty2)).max(tz1.min(tz2)).max(0.0);
    let t1 = tx1.max(tx2).min(ty1.max(ty2)).min(tz1.max(tz2)).min(tmax);
    if t0 <= t1 * 1.0000004 { Some(t0) } else { None }
}

#[inline(always)]
fn xform_point_3x4(m: &[f32; 12], p: V3) -> V3 {
    v3(
        m[0] * p.x + m[1] * p.y + m[2] * p.z + m[3],
        m[4] * p.x + m[5] * p.y + m[6] * p.z + m[7],
        m[8] * p.x + m[9] * p.y + m[10] * p.z + m[11],
    )
}

#[inline(always)]
fn xform_dir_3x4(m: &[f32; 12], d: V3) -> V3 {
    v3(
        m[0] * d.x + m[1] * d.y + m[2] * d.z,
        m[4] * d.x + m[5] * d.y + m[6] * d.z,
        m[8] * d.x + m[9] * d.y + m[10] * d.z,
    )
}

#[inline(always)]
fn xform_point_col4(m: &[f32; 16], p: V3) -> V3 {
    v3(
        m[0] * p.x + m[4] * p.y + m[8] * p.z + m[12],
        m[1] * p.x + m[5] * p.y + m[9] * p.z + m[13],
        m[2] * p.x + m[6] * p.y + m[10] * p.z + m[14],
    )
}

#[inline(always)]
fn xform_dir_col4(m: &[f32; 16], d: V3) -> V3 {
    v3(
        m[0] * d.x + m[4] * d.y + m[8] * d.z,
        m[1] * d.x + m[5] * d.y + m[9] * d.z,
        m[2] * d.x + m[6] * d.y + m[10] * d.z,
    )
}

#[inline(always)]
fn xform_normal_m3(nm: &[f32; 9], n: V3) -> V3 {
    let tx = nm[0] * n.x + nm[1] * n.y + nm[2] * n.z;
    let ty = nm[3] * n.x + nm[4] * n.y + nm[5] * n.z;
    let tz = nm[6] * n.x + nm[7] * n.y + nm[8] * n.z;
    let l2 = tx * tx + ty * ty + tz * tz;
    if l2 > 1e-24 && l2.is_finite() {
        v3(tx, ty, tz) / l2.sqrt()
    } else {
        v3(0.0, 1.0, 0.0)
    }
}

impl CpuTlas {
    pub fn build(blases: Vec<CpuBlas>, instances: Vec<CpuInstance>) -> Self {
        let mut tlas = CpuTlas {
            blases,
            instances,
            nodes: Vec::new(),
            order: Vec::new(),
            root_min: V3::ZERO,
            root_max: V3::ZERO,
        };
        tlas.rebuild_bvh();
        tlas
    }

    pub fn rebuild_bvh(&mut self) {
        let count = self.instances.len();
        if count == 0 {
            self.nodes.clear();
            self.order.clear();
            self.root_min = V3::ZERO;
            self.root_max = V3::ZERO;
            return;
        }
        let mut bmin = Vec::with_capacity(count * 3);
        let mut bmax = Vec::with_capacity(count * 3);
        for inst in &self.instances {
            bmin.extend_from_slice(&[inst.world_min.x, inst.world_min.y, inst.world_min.z]);
            bmax.extend_from_slice(&[inst.world_max.x, inst.world_max.y, inst.world_max.z]);
        }
        let res = crate::bvh_cwbvh8::build_bvh2_from_bounds(&bmin, &bmax, count, 2);
        self.nodes.clear();
        self.nodes.reserve(res.node_count);
        for ni in 0..res.node_count {
            let b = ni * 8;
            self.nodes.push(Node {
                min: [res.nodes_f32[b], res.nodes_f32[b + 1], res.nodes_f32[b + 2]],
                a: res.nodes_f32[b + 3].to_bits(),
                max: [res.nodes_f32[b + 4], res.nodes_f32[b + 5], res.nodes_f32[b + 6]],
                meta: res.nodes_f32[b + 7].to_bits(),
            });
        }
        self.order = res.order;
        self.root_min = v3(res.root_min[0], res.root_min[1], res.root_min[2]);
        self.root_max = v3(res.root_max[0], res.root_max[1], res.root_max[2]);
    }

    pub fn update_matrices(&mut self, matrices_f32: &[f32]) {
        let n = self.instances.len().min(matrices_f32.len() / 16);
        for i in 0..n {
            let inst = &mut self.instances[i];
            inst.prev_m4 = inst.m4;
            inst.has_prev = true;
            inst.m4.copy_from_slice(&matrices_f32[i * 16..i * 16 + 16]);
            if let Some((inv, det)) = crate::tlas::invert_affine_4x4_to_3x4(&inst.m4) {
                inst.inv_m4 = inv;
                inst.det_sign = if det < 0.0 { -1.0 } else { 1.0 };
                inst.normal_m3 = [
                    inv[0], inv[4], inv[8],
                    inv[1], inv[5], inv[9],
                    inv[2], inv[6], inv[10],
                ];
                let (wmin, wmax) = crate::tlas::transform_aabb(
                    inst.local_min,
                    inst.local_max,
                    &inst.m4,
                    None,
                    0.0,
                );
                inst.world_min = v3(wmin[0], wmin[1], wmin[2]);
                inst.world_max = v3(wmax[0], wmax[1], wmax[2]);
            } else {
                inst.inv_m4 = [0.0; 12];
                inst.world_min = V3::splat(1e30);
                inst.world_max = V3::splat(-1e30);
            }
        }
        self.rebuild_bvh();
    }

    #[inline]
    pub fn bounds(&self) -> (V3, V3) {
        (self.root_min, self.root_max)
    }

    pub fn intersect(&self, o: V3, d: V3, tmax: f32) -> Option<(Hit, usize)> {
        if self.nodes.is_empty() || self.instances.is_empty() {
            return None;
        }
        let inv = v3(safe_inv_f32(d.x), safe_inv_f32(d.y), safe_inv_f32(d.z));
        let Some(root_t0) = slab_aabb(self.nodes[0].min, self.nodes[0].max, o, inv, tmax) else {
            return None;
        };
        let mut tm = tmax;
        let mut best: Option<(Hit, usize)> = None;
        let mut stack = [(0u32, 0.0f32); 128];
        stack[0] = (0, root_t0);
        let mut sp = 1usize;
        while sp > 0 {
            sp -= 1;
            let (ni, node_t0) = stack[sp];
            if node_t0 > tm {
                continue;
            }
            let n = &self.nodes[ni as usize];
            let cnt = n.count();
            if cnt > 0 {
                let first = n.a as usize;
                for k in first..first + cnt as usize {
                    let ii = self.order[k] as usize;
                    let inst = &self.instances[ii];
                    if slab_aabb(
                        [inst.world_min.x, inst.world_min.y, inst.world_min.z],
                        [inst.world_max.x, inst.world_max.y, inst.world_max.z],
                        o,
                        inv,
                        tm,
                    )
                    .is_none()
                    {
                        continue;
                    }
                    let Some(blas) = self.blases.get(inst.blas_idx) else { continue; };
                    if blas.bvh.nodes4.is_empty() {
                        continue;
                    }
                    let o_l = xform_point_3x4(&inst.inv_m4, o);
                    let d_l = xform_dir_3x4(&inst.inv_m4, d);
                    if let Some(h) = blas.bvh.intersect(o_l, d_l, tm) {
                        tm = h.t;
                        best = Some((h, ii));
                    }
                }
            } else {
                let li = ni + 1;
                let ri = n.a;
                let tl = slab_aabb(self.nodes[li as usize].min, self.nodes[li as usize].max, o, inv, tm);
                let tr = slab_aabb(self.nodes[ri as usize].min, self.nodes[ri as usize].max, o, inv, tm);
                match (tl, tr) {
                    (Some(t0), Some(t1)) => {
                        if t0 <= t1 {
                            if sp + 2 <= 128 {
                                stack[sp] = (ri, t1);
                                stack[sp + 1] = (li, t0);
                                sp += 2;
                            }
                        } else if sp + 2 <= 128 {
                            stack[sp] = (li, t0);
                            stack[sp + 1] = (ri, t1);
                            sp += 2;
                        }
                    }
                    (Some(t0), None) => {
                        if sp < 128 {
                            stack[sp] = (li, t0);
                            sp += 1;
                        }
                    }
                    (None, Some(t1)) => {
                        if sp < 128 {
                            stack[sp] = (ri, t1);
                            sp += 1;
                        }
                    }
                    (None, None) => {}
                }
            }
        }
        best
    }

    pub fn occluded(&self, o: V3, d: V3, tmax: f32) -> bool {
        if self.nodes.is_empty() || self.instances.is_empty() {
            return false;
        }
        let inv = v3(safe_inv_f32(d.x), safe_inv_f32(d.y), safe_inv_f32(d.z));
        if slab_aabb(self.nodes[0].min, self.nodes[0].max, o, inv, tmax).is_none() {
            return false;
        }
        let mut stack = [0u32; 128];
        let mut sp = 1usize;
        while sp > 0 {
            sp -= 1;
            let ni = stack[sp];
            let n = &self.nodes[ni as usize];
            let cnt = n.count();
            if cnt > 0 {
                let first = n.a as usize;
                for k in first..first + cnt as usize {
                    let ii = self.order[k] as usize;
                    let inst = &self.instances[ii];
                    if slab_aabb(
                        [inst.world_min.x, inst.world_min.y, inst.world_min.z],
                        [inst.world_max.x, inst.world_max.y, inst.world_max.z],
                        o,
                        inv,
                        tmax,
                    )
                    .is_none()
                    {
                        continue;
                    }
                    let Some(blas) = self.blases.get(inst.blas_idx) else { continue; };
                    if blas.bvh.nodes4.is_empty() {
                        continue;
                    }
                    let o_l = xform_point_3x4(&inst.inv_m4, o);
                    let d_l = xform_dir_3x4(&inst.inv_m4, d);
                    if blas.bvh.occluded(o_l, d_l, tmax) {
                        return true;
                    }
                }
            } else {
                let li = ni + 1;
                let ri = n.a;
                if slab_aabb(self.nodes[li as usize].min, self.nodes[li as usize].max, o, inv, tmax).is_some() && sp < 128 {
                    stack[sp] = li;
                    sp += 1;
                }
                if slab_aabb(self.nodes[ri as usize].min, self.nodes[ri as usize].max, o, inv, tmax).is_some() && sp < 128 {
                    stack[sp] = ri;
                    sp += 1;
                }
            }
        }
        false
    }
}

pub struct Scene {
    pub bvh: Bvh,
    pub cpu_tlas: Option<CpuTlas>,
    pub mats: Vec<Material>,
    pub lights: Vec<Light>,
    pub textures: TexStore,
    pub env: Env,
    pub cam: Camera,
    pub bg_mode: u32, // 0 env visible, 1 solid colour, 2 transparent
    pub bg: V3,
    pub vol: Volume,
    pub eps: f32,
    pub uv1s: Vec<[[f32; 2]; 3]>,
    pub vcols: Vec<[u32; 3]>,
    pub shader_progs: Vec<Option<node_vm::ShaderProgram>>,
    pub mat_inv_worlds: Vec<[f32; 12]>,
    // Emissive mesh NEE data (world BVH or CpuTlas instance tri indices).
    emissive_entries: Vec<(i32, u32)>,
    emissive_cdf: Vec<f32>,
    emissive_power: Vec<f32>, // power per emissive tri, indexed by emissive_entries pos
    emissive_area: Vec<f32>,  // world-space area (scaled if subsampled)
    emissive_total: f32,
    tri_to_emissive: Vec<i32>,
    inst_tri_to_emissive: std::collections::HashMap<(usize, u32), i32>,
    // Previous frame state for motion-vector temporal reprojection.
    prev_tris: Vec<TriGeom>,
    prev_cam: Option<Camera>,
    prev_mean: Vec<f32>,
    prev_aov: Vec<f32>,
    prev_w: usize,
    prev_h: usize,
    prev_spp: f32,
}

#[derive(Clone, Copy, Default)]
pub struct RenderParams {
    pub spp: u32,
    pub seed: u32,
    pub sample_offset: u32,
    pub max_bounces: u32,
    pub clamp: f32,
    pub adaptive_threshold: f32,
}

pub(crate) struct Sample {
    pub(crate) rad: V3,
    pub(crate) alpha: f32,
    pub(crate) albedo: V3,
    pub(crate) normal: V3,
    pub(crate) rough: f32,
}

#[inline]
pub(crate) fn schlick(f0: V3, c: f32) -> V3 {
    if f0.maxc() <= 1e-6 {
        return V3::ZERO;
    }
    let m = (1.0 - c).clamp(0.0, 1.0);
    let m5 = m * m * m * m * m;
    f0 + (V3::ONE - f0) * m5
}

#[inline]
fn ggx_single_scatter_albedo(nv: f32, alpha_eff: f32) -> f32 {
    let mu = nv.clamp(0.0, 1.0);
    let al = alpha_eff.clamp(0.0, 1.0);
    let s = mu.sqrt();
    let d = al * (0.1543 + 2.2989 * s - 2.7762 * mu + al * (0.3809 - 2.0986 * s + 4.2608 * mu));
    (1.0 / (1.0 + d.max(0.0) * 0.88)).clamp(0.30, 1.0)
}

#[inline]
fn schlick_scalar(f0: f32, c: f32) -> f32 {
    let m = (1.0 - c).clamp(0.0, 1.0);
    let m5 = m * m * m * m * m;
    f0 + (1.0 - f0) * m5
}

#[inline]
fn fresnel_dielectric(cos_i: f32, eta: f32) -> f32 {
    let cos_i = cos_i.clamp(0.0, 1.0);
    let eta = eta.max(1e-4);
    let sin2_t = (1.0 - cos_i * cos_i).max(0.0) / (eta * eta);
    if sin2_t >= 1.0 { return 1.0; }
    let cos_t = (1.0 - sin2_t).max(0.0).sqrt();
    let rs = (cos_i - eta * cos_t) / (cos_i + eta * cos_t).max(1e-6);
    let rp = (eta * cos_i - cos_t) / (eta * cos_i + cos_t).max(1e-6);
    let res = 0.5 * (rs * rs + rp * rp);
    if res.is_finite() { res.clamp(0.0, 1.0) } else { 1.0 }
}

#[inline]
fn ggx_d_aniso(hl: V3, ax: f32, ay: f32) -> f32 {
    let ax = ax.max(1e-4);
    let ay = ay.max(1e-4);
    let d = ((hl.x * hl.x) / (ax * ax) + (hl.y * hl.y) / (ay * ay) + hl.z * hl.z).max(1e-6);
    let res = 1.0 / (PI * ax * ay * d * d).max(1e-12);
    if res.is_finite() { res } else { 0.0 }
}

#[inline]
fn smith_g1_aniso(wl: V3, ax: f32, ay: f32) -> f32 {
    if wl.z <= 1e-6 || !wl.z.is_finite() { return 0.0; }
    let ax_x = ax.max(0.0) * wl.x;
    let ay_y = ay.max(0.0) * wl.y;
    let l = (-1.0 + (1.0 + (ax_x * ax_x + ay_y * ay_y) / (wl.z * wl.z).max(1e-12)).sqrt()) * 0.5;
    if l.is_finite() { 1.0 / (1.0 + l.max(0.0)) } else { 0.0 }
}

/// Heitz 2018 anisotropic VNDF sampling; `v` in local frame (z = normal).
fn sample_vndf_aniso(v: V3, ax: f32, ay: f32, u1: f32, u2: f32) -> V3 {
    let vh = v3(ax * v.x, ay * v.y, v.z).norm();
    let lensq = vh.x * vh.x + vh.y * vh.y;
    let t1 = if lensq > 0.0 { v3(-vh.y, vh.x, 0.0) / lensq.sqrt() } else { v3(1.0, 0.0, 0.0) };
    let t2 = vh.cross(t1);
    let r = u1.sqrt();
    let phi = 2.0 * PI * u2;
    let a = r * phi.cos();
    let mut b = r * phi.sin();
    let s = 0.5 * (1.0 + vh.z);
    b = (1.0 - s) * (1.0 - a * a).max(0.0).sqrt() + s * b;
    let nh = t1 * a + t2 * b + vh * (1.0 - a * a - b * b).max(0.0).sqrt();
    v3(ax * nh.x, ay * nh.y, nh.z.max(0.0)).norm()
}

/// Charlie sheen microfacet NDF (Estevez & Kulla 2017).
#[inline]
fn charlie_d(nh: f32, rough: f32) -> f32 {
    let inv_r = 1.0 / rough.clamp(0.05, 1.0);
    let sin2 = (1.0 - nh * nh).max(0.0);
    (2.0 + inv_r) * sin2.powf(inv_r * 0.5) / (2.0 * PI)
}

#[inline]
fn power(a: f32, b: f32) -> f32 {
    if !a.is_finite() || a <= 0.0 {
        return 0.0;
    }
    if !b.is_finite() || b <= 0.0 {
        return 1.0;
    }
    let m = a.max(b);
    let sa = a / m;
    let sb = b / m;
    let denom = sa * sa + sb * sb;
    if denom > 0.0 { (sa * sa) / denom } else { 0.0 }
}

/// Henyey-Greenstein phase function pdf and direction sampler.
#[inline]
fn hg_phase(cos_t: f32, g: f32) -> f32 {
    let g2 = g * g;
    let denom = (1.0 + g2 - 2.0 * g * cos_t).max(1e-4);
    (1.0 - g2) / (4.0 * PI * denom * denom.sqrt())
}

fn hg_sample(d: V3, g: f32, u1: f32, u2: f32) -> V3 {
    let cos_t = if g.abs() < 1e-3 {
        1.0 - 2.0 * u1
    } else {
        let sqr = (1.0 - g * g) / (1.0 - g + 2.0 * g * u1);
        ((1.0 + g * g - sqr * sqr) / (2.0 * g)).clamp(-1.0, 1.0)
    };
    let sin_t = (1.0 - cos_t * cos_t).max(0.0).sqrt();
    let phi = 2.0 * PI * u2;
    let (t1, t2) = basis(d);
    (t1 * (sin_t * phi.cos()) + t2 * (sin_t * phi.sin()) + d * cos_t).norm()
}

/// Estevez, Lecocq & Stein (2019) smooth C^1 shadow terminator attenuation factor.
#[inline]
pub fn eval_shadow_terminator_factor(ng: V3, ns: V3, wi: V3) -> f32 {
    let cos_ng_ns = ng.dot(ns).clamp(0.0, 1.0);
    if cos_ng_ns >= 0.9999 {
        return 1.0;
    }
    let cos_ng_wi = ng.dot(wi);
    let cos_ns_wi = ns.dot(wi);
    if cos_ng_wi <= 0.0 || cos_ns_wi <= 0.0 {
        return 0.0;
    }
    let d = cos_ng_wi / (cos_ns_wi * cos_ng_ns).max(1e-6);
    if d >= 1.0 {
        return 1.0;
    }
    let t = d.clamp(0.0, 1.0);
    -t * t + 2.0 * t
}

/// Cycles-style convex shadow terminator geometry offset (Phong tangent projection).
/// Returns V3::ZERO for flat or concave geometry, shifting convex chord midpoints toward limit sphere.
#[inline]
pub fn eval_shadow_terminator_offset(
    pt: V3,
    ng: V3,
    p0: V3,
    p1: V3,
    p2: V3,
    n0: V3,
    n1: V3,
    n2: V3,
    w0: f32,
    u: f32,
    v: f32,
    bias: f32,
) -> V3 {
    let d0 = (pt - p0).dot(n0);
    let d1 = (pt - p1).dot(n1);
    let d2 = (pt - p2).dot(n2);
    let c0 = if d0 < 0.0 { w0 * (-d0) * bias } else { 0.0 };
    let c1 = if d1 < 0.0 { u * (-d1) * bias } else { 0.0 };
    let c2 = if d2 < 0.0 { v * (-d2) * bias } else { 0.0 };
    let off = n0 * c0 + n1 * c1 + n2 * c2;
    if off.dot(ng) <= 0.0 {
        V3::ZERO
    } else {
        off
    }
}

/// Chiang et al. (2016) single-scatter albedo inversion for Random-Walk SSS,
/// adjusted with Van de Hulst similarity relation for Henyey-Greenstein anisotropy `g`.
#[inline]
pub fn sss_chiang_single_scatter(a_in: f32, g_in: f32) -> f32 {
    let g = g_in.clamp(-0.85, 0.85);
    let a = a_in.clamp(0.0, 0.9999);
    let disc = (9.59217 + 41.6808 * a + 17.7126 * a * a).max(0.0);
    let s = (4.09712 + 4.20863 * a - disc.sqrt()).max(0.0);
    let alpha_iso = (1.0 - s * s).clamp(0.0, 0.9999);
    if g.abs() <= 1e-5 {
        return alpha_iso.min(0.9995);
    }
    let denom = (1.0 - g * (1.0 - alpha_iso)).max(1e-4);
    (alpha_iso / denom).clamp(0.0, 0.9995)
}

#[inline]
pub fn sss_chiang_albedo(base: V3, g_in: f32) -> V3 {
    let g = g_in.clamp(-0.85, 0.85);
    v3(
        sss_chiang_single_scatter(base.x, g),
        sss_chiang_single_scatter(base.y, g),
        sss_chiang_single_scatter(base.z, g),
    )
}

struct SssWalkExit {
    throughput: V3,
    pt: V3,
    pt_term: V3,
    ng: V3,
    ns: V3,
}

#[inline]
fn eval_iridescence(vh: f32, ior: f32, thickness_nm: f32) -> V3 {
    let sin2_t = (1.0 - vh * vh) / (ior * ior).max(1.0);
    let cos_t = (1.0 - sin2_t).max(0.0).sqrt();
    let opd = 2.0 * ior * thickness_nm.max(50.0) * cos_t;
    v3(
        0.5 + 0.5 * (2.0 * PI * opd / 650.0).cos(),
        0.5 + 0.5 * (2.0 * PI * opd / 510.0).cos(),
        0.5 + 0.5 * (2.0 * PI * opd / 475.0).cos(),
    )
}

pub(crate) struct Shade {
    pub(crate) n: V3,
    pub(crate) t1: V3,
    pub(crate) t2: V3,
    pub(crate) n_cc: V3,
    pub(crate) t1_cc: V3,
    pub(crate) t2_cc: V3,
    pub(crate) base: V3,
    pub(crate) metal: f32,
    pub(crate) ax: f32,
    pub(crate) ay: f32,
    pub(crate) f0: V3,
    pub(crate) ms_comp: V3,
    pub(crate) clearcoat: f32,
    pub(crate) alpha_cc: f32,
    pub(crate) sheen: f32,
    pub(crate) sheen_rough: f32,
    pub(crate) sheen_color: V3,
    pub(crate) subsurface: f32,
    pub(crate) iridescence: f32,
    pub(crate) iridescence_ior: f32,
    pub(crate) iridescence_thickness: f32,
    pub(crate) ao: f32,
    pub(crate) ps: f32,
    pub(crate) p_cc: f32,
    pub(crate) walk_sss_prob: f32,
}

impl Shade {
    pub(crate) fn new(m: &Material, n: V3, t1: V3, t2: V3, n_cc: V3, v: V3) -> Shade {
        let rough = m.rough.clamp(0.04, 1.0);
        let alpha = rough * rough;
        let aniso = m.anisotropy.clamp(-0.95, 0.95);
        let aspect = (1.0 - 0.9 * aniso.abs()).sqrt();
        let (ax, ay) = if aniso >= 0.0 {
            ((alpha / aspect).max(1e-3), (alpha * aspect).max(1e-3))
        } else {
            ((alpha * aspect).max(1e-3), (alpha / aspect).max(1e-3))
        };
        let f0d = ((m.ior - 1.0) / (m.ior + 1.0)).powi(2);
        let f0_spec = (m.specular_color * f0d * m.specular_intensity.clamp(0.0, 2.0)).clamp(0.0, 1.0);
        let f0 = f0_spec.lerp(m.base, m.metal);
        let nv = n.dot(v).max(1e-4);
        let nv_cc = n_cc.dot(v).max(1e-4);
        let f_coat = m.clearcoat * schlick_scalar(0.04, nv_cc);
        let kd_w = (1.0 - m.metal) * m.base.lum() * (1.0 - schlick(f0, nv).lum()) * (1.0 - f_coat);
        let ks_w = schlick(f0, nv).lum() * (1.0 - f_coat);
        let cc_w = f_coat;
        let sum_w = kd_w + ks_w + cc_w;
        let p_cc = if sum_w > 1e-5 { (cc_w / sum_w).clamp(0.0, 0.7) } else { 0.0 };
        let rem = 1.0 - p_cc;
        let ps = if ks_w <= 1e-6 {
            0.0
        } else if kd_w < 1e-4 {
            rem
        } else {
            ((ks_w / (ks_w + kd_w)).clamp(0.05, 0.95)) * rem
        };
        let alpha_cc = m.clearcoat_rough.clamp(0.04, 1.0).powi(2);
        let alpha_eff = (ax * ay).sqrt().clamp(0.0, 1.0);
        let ess = ggx_single_scatter_albedo(nv, alpha_eff);
        let ms_comp = V3::ONE + f0 * ((1.0 / ess) - 1.0);
        let (t1_cc, t2_cc) = if n_cc.dot(n) > 0.9999 { (t1, t2) } else { basis(n_cc) };
        Shade {
            n, t1, t2, n_cc, t1_cc, t2_cc, base: m.base, metal: m.metal, ax, ay, f0, ms_comp,
            clearcoat: m.clearcoat, alpha_cc,
            sheen: m.sheen, sheen_rough: m.sheen_rough, sheen_color: m.sheen_color,
            subsurface: m.subsurface,
            iridescence: m.iridescence.clamp(0.0, 1.0),
            iridescence_ior: m.iridescence_ior.max(1.0),
            iridescence_thickness: m.iridescence_thickness,
            ao: m.ao_factor.clamp(0.0, 1.0),
            ps, p_cc, walk_sss_prob: 0.0,
        }
    }

    #[inline]
    fn to_local(&self, w: V3) -> V3 {
        v3(w.dot(self.t1), w.dot(self.t2), w.dot(self.n))
    }

    #[inline]
    fn to_local_cc(&self, w: V3) -> V3 {
        v3(w.dot(self.t1_cc), w.dot(self.t2_cc), w.dot(self.n_cc))
    }

    fn eval(&self, l: V3, v: V3) -> V3 {
        let nl = self.n.dot(l);
        let nv = self.n.dot(v);
        if nl <= 0.0 || nv <= 0.0 {
            // Subsurface wrap lighting on backface when subsurface > 0 (energy balanced with front diffuse)
            if self.subsurface > 0.0 && nv > 0.0 && nl > -0.5 {
                let wrap = ((nl + 0.5) / 1.5).max(0.0);
                let kd = V3::ONE - schlick(self.f0, nv);
                return self.base.mulv(kd) * (self.subsurface * (1.0 - self.metal) * self.ao * wrap / PI);
            }
            return V3::ZERO;
        }
        let h = (l + v).norm();
        let nh = self.n.dot(h).max(0.0);
        let vh = v.dot(h).max(0.0);
        let vl = self.to_local(v);
        let ll = self.to_local(l);
        let hl = self.to_local(h);
        let mut f = schlick(self.f0, vh);
        if self.iridescence > 0.0 {
            let irid = eval_iridescence(vh, self.iridescence_ior, self.iridescence_thickness);
            f = f.lerp(irid.max(f), self.iridescence);
        }
        let spec = f.mulv(self.ms_comp) * (ggx_d_aniso(hl, self.ax, self.ay) * smith_g1_aniso(vl, self.ax, self.ay) * smith_g1_aniso(ll, self.ax, self.ay) / (4.0 * nv * nl));
        let kd = V3::ONE - schlick(self.f0, nv);
        let sss_front = 1.0 - self.subsurface.clamp(0.0, 1.0) * (1.0 / 6.0);
        let mut diff = self.base.mulv(kd) * ((1.0 - self.metal) * self.ao * sss_front / PI);
        if self.sheen > 0.0 {
            let sheen_atten = 1.0 - (self.sheen * self.sheen_color.maxc() * 0.45).clamp(0.0, 0.9);
            let s_val = charlie_d(nh, self.sheen_rough) / (4.0 * (nl + nv - nl * nv).max(0.1));
            diff = diff * sheen_atten + self.sheen_color * (self.sheen * s_val);
        }
        let base_bsdf = diff + spec;
        if self.clearcoat > 0.0 {
            let nl_cc = self.n_cc.dot(l);
            let nv_cc = self.n_cc.dot(v);
            if nl_cc > 0.0 && nv_cc > 0.0 {
                let fc = self.clearcoat * schlick_scalar(0.04, vh);
                let vl_cc = self.to_local_cc(v);
                let ll_cc = self.to_local_cc(l);
                let hl_cc = self.to_local_cc(h);
                let coat = ggx_d_aniso(hl_cc, self.alpha_cc, self.alpha_cc)
                    * smith_g1_aniso(vl_cc, self.alpha_cc, self.alpha_cc)
                    * smith_g1_aniso(ll_cc, self.alpha_cc, self.alpha_cc)
                    / (4.0 * nv_cc * nl_cc);
                let cc_ratio = (nl_cc / nl.max(0.05)).min(4.0);
                return base_bsdf * (1.0 - self.clearcoat * schlick_scalar(0.04, nv_cc)) + V3::splat(fc * coat * cc_ratio);
            }
            return base_bsdf * (1.0 - self.clearcoat * schlick_scalar(0.04, nv));
        }
        base_bsdf
    }

    fn pdf(&self, l: V3, v: V3) -> f32 {
        let nl = self.n.dot(l);
        let nv = self.n.dot(v);
        if nl <= 0.0 || nv <= 0.0 { return 0.0; }
        let h = (l + v).norm();
        let vl = self.to_local(v);
        let hl = self.to_local(h);
        let spec = ggx_d_aniso(hl, self.ax, self.ay) * smith_g1_aniso(vl, self.ax, self.ay) / (4.0 * nv).max(1e-5);
        let mut p = self.ps * spec + (1.0 - self.ps - self.p_cc).max(0.0) * (1.0 - self.walk_sss_prob.clamp(0.0, 0.999)) * nl / PI;
        if self.p_cc > 0.0 {
            let nl_cc = self.n_cc.dot(l);
            let nv_cc = self.n_cc.dot(v);
            if nl_cc > 0.0 && nv_cc > 0.0 {
                let cc = ggx_d_aniso(self.to_local_cc(h), self.alpha_cc, self.alpha_cc)
                    * smith_g1_aniso(self.to_local_cc(v), self.alpha_cc, self.alpha_cc)
                    / (4.0 * nv_cc);
                p += self.p_cc * cc;
            }
        }
        p
    }
}

impl Scene {
    pub fn new(tris: Vec<TriGeom>, attrs: Vec<TriAttr>, mats: Vec<Material>, lights: Vec<Light>) -> Scene {
        let bvh = Bvh::build(tris, attrs);
        let (lo, hi) = bvh.bounds();
        let eps = ((hi - lo).len() * 2e-6).max(1e-5);
        let mut sc = Scene {
            bvh,
            cpu_tlas: None,
            mats,
            lights,
            textures: TexStore::new(),
            env: Env::sky(1.0, v3(0.45, 0.6, 0.85), v3(0.8, 0.8, 0.8), v3(0.25, 0.25, 0.25)),
            cam: Camera { origin: v3(0.0, 0.0, 5.0), fwd: v3(0.0, 0.0, -1.0), right: v3(1.0, 0.0, 0.0), up: v3(0.0, 1.0, 0.0), aperture: 0.0, focus: 5.0, ortho: false, shutter: 0.0 },
            bg_mode: 0,
            bg: V3::ZERO,
            vol: Volume::default(),
            eps,
            uv1s: Vec::new(),
            vcols: Vec::new(),
            shader_progs: Vec::new(),
            mat_inv_worlds: Vec::new(),
            emissive_entries: Vec::new(),
            emissive_cdf: Vec::new(),
            emissive_power: Vec::new(),
            emissive_area: Vec::new(),
            emissive_total: 0.0,
            tri_to_emissive: Vec::new(),
            inst_tri_to_emissive: std::collections::HashMap::new(),
            prev_tris: Vec::new(),
            prev_cam: None,
            prev_mean: Vec::new(),
            prev_aov: Vec::new(),
            prev_w: 0,
            prev_h: 0,
            prev_spp: 0.0,
        };
        sc.rebuild_emissive_table();
        sc
    }

    pub fn scene_bounds(&self) -> (V3, V3) {
        let has_world = !self.bvh.nodes4.is_empty();
        let has_tlas = self.cpu_tlas.as_ref().map_or(false, |t| !t.nodes.is_empty());
        match (has_world, has_tlas) {
            (true, true) => {
                let (wlo, whi) = self.bvh.bounds();
                let (tlo, thi) = self.cpu_tlas.as_ref().unwrap().bounds();
                (wlo.min(tlo), whi.max(thi))
            }
            (true, false) => self.bvh.bounds(),
            (false, true) => self.cpu_tlas.as_ref().unwrap().bounds(),
            (false, false) => (V3::ZERO, V3::ZERO),
        }
    }

    pub fn set_cpu_tlas(&mut self, tlas: Option<CpuTlas>) {
        self.cpu_tlas = tlas;
        let (lo, hi) = self.scene_bounds();
        self.eps = ((hi - lo).len() * 2e-6).max(1e-5);
        self.rebuild_emissive_table();
    }

    #[inline]
    pub fn intersect(&self, o: V3, d: V3, tmax: f32) -> Option<SceneHit> {
        let mut tm = tmax;
        let mut best = self.bvh.intersect(o, d, tm).map(|h| {
            tm = h.t;
            SceneHit { t: h.t, u: h.u, v: h.v, tri: h.tri, inst_idx: -1 }
        });
        if let Some(tlas) = &self.cpu_tlas {
            if let Some((h, ii)) = tlas.intersect(o, d, tm) {
                best = Some(SceneHit { t: h.t, u: h.u, v: h.v, tri: h.tri, inst_idx: ii as i32 });
            }
        }
        best
    }

    #[inline]
    pub fn occluded(&self, o: V3, d: V3, tmax: f32) -> bool {
        if self.bvh.occluded(o, d, tmax) {
            return true;
        }
        if let Some(tlas) = &self.cpu_tlas {
            if tlas.occluded(o, d, tmax) {
                return true;
            }
        }
        false
    }

    pub fn rebuild_emissive_table(&mut self) {
        const MAX_INST_EM_SAMPLES: usize = 4096;
        let ntri = self.bvh.tris.len();
        self.emissive_entries.clear();
        self.emissive_cdf.clear();
        self.emissive_power.clear();
        self.emissive_area.clear();
        self.tri_to_emissive.clear();
        #[inline]
        fn mat_emit_lum(m: Material) -> f32 {
            let lum = m.emit.lum();
            if lum <= 1e-4 { 0.0 } else if m.emit_tex >= 0 { lum.max(1.0) } else { lum }
        }
        self.tri_to_emissive.resize(ntri, -1);
        self.inst_tri_to_emissive.clear();
        let mut total = 0.0f32;
        self.emissive_cdf.push(0.0);
        for (i, attr) in self.bvh.attrs.iter().enumerate() {
            let m = self.material(attr.mat);
            let e_lum = mat_emit_lum(m);
            if e_lum > 1e-4 && attr.area > 1e-9 {
                let p = e_lum * attr.area;
                let idx = self.emissive_entries.len() as i32;
                self.tri_to_emissive[i] = idx;
                self.emissive_entries.push((-1, i as u32));
                self.emissive_power.push(p);
                self.emissive_area.push(attr.area);
                total += p;
                self.emissive_cdf.push(total);
            }
        }

        if let Some(tlas) = &self.cpu_tlas {
            let mut total_inst_em: usize = 0;
            let mut blas_em: Vec<Vec<u32>> = Vec::with_capacity(tlas.blases.len());
            for blas in &tlas.blases {
                let mut list = Vec::new();
                for (ti, attr) in blas.bvh.attrs.iter().enumerate() {
                    let m = self.material(attr.mat);
                    let e_lum = mat_emit_lum(m);
                    if e_lum > 1e-4 && attr.area > 1e-9 {
                        list.push(ti as u32);
                    }
                }
                blas_em.push(list);
            }
            for inst in &tlas.instances {
                let Some(blas) = tlas.blases.get(inst.blas_idx) else { continue; };
                if inst.mat_override >= 0 {
                    let m = self.material(inst.mat_override as u32);
                    let e_lum = mat_emit_lum(m);
                    if e_lum > 1e-4 {
                        total_inst_em += blas.bvh.tris.len();
                    }
                } else {
                    total_inst_em += blas_em[inst.blas_idx].len();
                }
            }

            if total_inst_em > 0 {
                let stride = if total_inst_em <= MAX_INST_EM_SAMPLES {
                    1.0f64
                } else {
                    total_inst_em as f64 / MAX_INST_EM_SAMPLES as f64
                };
                let area_scale = if total_inst_em <= MAX_INST_EM_SAMPLES {
                    1.0f32
                } else {
                    total_inst_em as f32 / MAX_INST_EM_SAMPLES as f32
                };
                let mut seen: usize = 0;
                let mut picked: usize = 0;
                let mut next_pick: usize = 0;

                'inst_loop: for (ii, inst) in tlas.instances.iter().enumerate() {
                    let Some(blas) = tlas.blases.get(inst.blas_idx) else { continue; };
                    let ov = inst.mat_override;
                    let use_all = if ov >= 0 {
                        let m = self.material(ov as u32);
                        let e_lum = mat_emit_lum(m);
                        e_lum > 1e-4
                    } else {
                        false
                    };
                    let iter_count = if ov >= 0 {
                        if use_all { blas.bvh.tris.len() } else { 0 }
                    } else {
                        blas_em[inst.blas_idx].len()
                    };
                    for k in 0..iter_count {
                        let cur = seen;
                        seen += 1;
                        if cur < next_pick {
                            continue;
                        }
                        let ti = if ov >= 0 { k as u32 } else { blas_em[inst.blas_idx][k] };
                        let g = &blas.bvh.tris[ti as usize];
                        let a = &blas.bvh.attrs[ti as usize];
                        let e1_w = xform_dir_col4(&inst.m4, g.e1);
                        let e2_w = xform_dir_col4(&inst.m4, g.e2);
                        let area_w = 0.5 * e1_w.cross(e2_w).len();
                        if area_w > 1e-9 {
                            let mat_id = if ov >= 0 { ov as u32 } else { a.mat };
                            let m = self.material(mat_id);
                            let e_lum = mat_emit_lum(m);
                            let eff_area = area_w * area_scale;
                            let p = e_lum * eff_area;
                            if p > 0.0 {
                                let idx = self.emissive_entries.len() as i32;
                                self.inst_tri_to_emissive.insert((ii, ti), idx);
                                self.emissive_entries.push((ii as i32, ti));
                                self.emissive_power.push(p);
                                self.emissive_area.push(eff_area);
                                total += p;
                                self.emissive_cdf.push(total);
                            }
                        }
                        picked += 1;
                        if picked >= MAX_INST_EM_SAMPLES {
                            break 'inst_loop;
                        }
                        next_pick = (picked as f64 * stride).floor() as usize;
                    }
                }
            }
        }
        self.emissive_total = total;
    }

    pub fn refit(&mut self, pos: &[f32], nrm: &[f32]) {
        self.prev_tris = self.bvh.tris.clone();
        self.prev_cam = Some(self.cam);
        self.bvh.refit(pos, nrm);
        let (lo, hi) = self.scene_bounds();
        self.eps = ((hi - lo).len() * 2e-6).max(1e-5);
        self.rebuild_emissive_table();
    }

    /// Motion-vector temporal reprojection in linear RGBA space with 3x3 neighborhood clamping for rows [y0..y1).
    pub fn temporal_reproject_rows(
        &self,
        cur_mean: &[f32],
        cur_aov: &[f32],
        prev_mean: &[f32],
        prev_aov: &[f32],
        out_mean: &mut [f32],
        w: usize,
        h: usize,
        y0: usize,
        y1: usize,
        cur_spp: f32,
        prev_spp: f32,
        blend: f32,
    ) {
        let y1c = y1.min(h);
        if y1c <= y0 { return; }
        let start4 = y0 * w * 4;
        let end4 = y1c * w * 4;
        let Some(pcam) = self.prev_cam else {
            out_mean[start4..end4].copy_from_slice(&cur_mean[start4..end4]);
            return;
        };
        if (self.prev_tris.len() != self.bvh.tris.len() && self.cpu_tlas.is_none()) || w == 0 || h == 0 || blend <= 0.0 {
            out_mean[start4..end4].copy_from_slice(&cur_mean[start4..end4]);
            return;
        }
        let inv_c = 1.0 / cur_spp.max(1.0);
        let inv_p = 1.0 / prev_spp.max(1.0);
        let r_len2 = pcam.right.dot(pcam.right).max(1e-12);
        let u_len2 = pcam.up.dot(pcam.up).max(1e-12);

        for y in y0..y1c {
            for x in 0..w {
                let ci = y * w + x;
                let ca = ci * AOV_STRIDE;
                let cur_n_raw = v3(cur_aov[ca + 3], cur_aov[ca + 4], cur_aov[ca + 5]);
                // Fast path: skip BVH intersection & 3x3 clamp for pure sky/background pixels (zero noise)
                if cur_n_raw.dot(cur_n_raw) <= 1e-6 {
                    out_mean[ci * 4..ci * 4 + 4].copy_from_slice(&cur_mean[ci * 4..ci * 4 + 4]);
                    continue;
                }
                let cur_c = v3(cur_mean[ci * 4], cur_mean[ci * 4 + 1], cur_mean[ci * 4 + 2]);
                let cur_alpha = cur_mean[ci * 4 + 3];

                // Trace center primary ray to recover exact surface motion vector.
                let sx = (x as f32 + 0.5) / w as f32 * 2.0 - 1.0;
                let sy = 1.0 - (y as f32 + 0.5) / h as f32 * 2.0;
                let (org, dir) = if self.cam.ortho {
                    (self.cam.origin + self.cam.right * sx + self.cam.up * sy, self.cam.fwd)
                } else {
                    (self.cam.origin, (self.cam.fwd + self.cam.right * sx + self.cam.up * sy).norm())
                };

                let hit_opt = self.intersect(org, dir, f32::INFINITY);
                let (psx, psy, is_sky) = if let Some(hit) = hit_opt {
                    let prev_pt = if hit.inst_idx < 0 {
                        if self.prev_tris.len() != self.bvh.tris.len() {
                            out_mean[ci * 4..ci * 4 + 4].copy_from_slice(&cur_mean[ci * 4..ci * 4 + 4]);
                            continue;
                        }
                        let pt_prev_t = &self.prev_tris[hit.tri as usize];
                        pt_prev_t.p0 + pt_prev_t.e1 * hit.u + pt_prev_t.e2 * hit.v
                    } else if let Some(tlas) = &self.cpu_tlas {
                        let inst = &tlas.instances[hit.inst_idx as usize];
                        let g = &tlas.blases[inst.blas_idx].bvh.tris[hit.tri as usize];
                        let lp = g.p0 + g.e1 * hit.u + g.e2 * hit.v;
                        let pm = if inst.has_prev { &inst.prev_m4 } else { &inst.m4 };
                        xform_point_col4(pm, lp)
                    } else {
                        out_mean[ci * 4..ci * 4 + 4].copy_from_slice(&cur_mean[ci * 4..ci * 4 + 4]);
                        continue;
                    };
                    let to_p = prev_pt - pcam.origin;
                    if pcam.ortho {
                        (to_p.dot(pcam.right) / r_len2, to_p.dot(pcam.up) / u_len2, false)
                    } else {
                        let f0 = pcam.fwd
                            - pcam.right * (pcam.fwd.dot(pcam.right) / r_len2)
                            - pcam.up * (pcam.fwd.dot(pcam.up) / u_len2);
                        let f0_len2 = f0.dot(f0).max(1e-8);
                        let z = to_p.dot(f0) / f0_len2;
                        if z <= 1e-4 {
                            out_mean[ci * 4..ci * 4 + 4].copy_from_slice(&cur_mean[ci * 4..ci * 4 + 4]);
                            continue;
                        }
                        let d_rel = to_p / z - pcam.fwd;
                        (d_rel.dot(pcam.right) / r_len2, d_rel.dot(pcam.up) / u_len2, false)
                    }
                } else {
                    out_mean[ci * 4..ci * 4 + 4].copy_from_slice(&cur_mean[ci * 4..ci * 4 + 4]);
                    continue;
                };

                let px = (psx + 1.0) * 0.5 * w as f32 - 0.5;
                let py = (1.0 - psy) * 0.5 * h as f32 - 0.5;
                if px < 0.0 || px > (w - 1) as f32 || py < 0.0 || py > (h - 1) as f32 {
                    out_mean[ci * 4..ci * 4 + 4].copy_from_slice(&cur_mean[ci * 4..ci * 4 + 4]);
                    continue;
                }

                // Disocclusion rejection via normal & albedo check at nearest prev texel.
                let nx = px.round().clamp(0.0, (w - 1) as f32) as usize;
                let ny = py.round().clamp(0.0, (h - 1) as f32) as usize;
                let pi = ny * w + nx;
                let pa = pi * AOV_STRIDE;
                let cur_n = cur_n_raw * inv_c;
                let prev_n = v3(prev_aov[pa + 3], prev_aov[pa + 4], prev_aov[pa + 5]) * inv_p;
                let cur_has_n = cur_n.dot(cur_n) > 1e-4;
                let prev_has_n = prev_n.dot(prev_n) > 1e-4;
                if !is_sky && cur_has_n && prev_has_n {
                    if cur_n.norm().dot(prev_n.norm()) < 0.85 {
                        out_mean[ci * 4..ci * 4 + 4].copy_from_slice(&cur_mean[ci * 4..ci * 4 + 4]);
                        continue;
                    }
                    let cur_alb = v3(cur_aov[ca], cur_aov[ca + 1], cur_aov[ca + 2]) * inv_c;
                    let prev_alb = v3(prev_aov[pa], prev_aov[pa + 1], prev_aov[pa + 2]) * inv_p;
                    if (cur_alb - prev_alb).len() > 0.25 {
                        out_mean[ci * 4..ci * 4 + 4].copy_from_slice(&cur_mean[ci * 4..ci * 4 + 4]);
                        continue;
                    }
                } else if is_sky && prev_has_n {
                    out_mean[ci * 4..ci * 4 + 4].copy_from_slice(&cur_mean[ci * 4..ci * 4 + 4]);
                    continue;
                }

                // Bilinear sample from prev_mean.
                let x0 = (px.floor() as usize).min(w - 1);
                let y0 = (py.floor() as usize).min(h - 1);
                let x1 = (x0 + 1).min(w - 1);
                let y1 = (y0 + 1).min(h - 1);
                let tx = px - x0 as f32;
                let ty = py - y0 as f32;
                let sample_p = |ix: usize, iy: usize| {
                    let k = (iy * w + ix) * 4;
                    (v3(prev_mean[k], prev_mean[k + 1], prev_mean[k + 2]), prev_mean[k + 3])
                };
                let (c00, a00) = sample_p(x0, y0);
                let (c10, a10) = sample_p(x1, y0);
                let (c01, a01) = sample_p(x0, y1);
                let (c11, a11) = sample_p(x1, y1);
                let w00 = (1.0 - tx) * (1.0 - ty);
                let w10 = tx * (1.0 - ty);
                let w01 = (1.0 - tx) * ty;
                let w11 = tx * ty;
                let mut hist = c00 * w00 + c10 * w10 + c01 * w01 + c11 * w11;
                let hist_a = a00 * w00 + a10 * w10 + a01 * w01 + a11 * w11;

                // 3x3 neighborhood variance-box clamping on cur_mean to stop ghosting.
                let mut m1 = V3::ZERO;
                let mut m2 = V3::ZERO;
                let mut cnt = 0.0f32;
                for dy in -1isize..=1 {
                    let yy = (y as isize + dy).clamp(0, h as isize - 1) as usize;
                    for dx in -1isize..=1 {
                        let xx = (x as isize + dx).clamp(0, w as isize - 1) as usize;
                        let k = (yy * w + xx) * 4;
                        let nb = v3(cur_mean[k], cur_mean[k + 1], cur_mean[k + 2]);
                        m1 = m1 + nb;
                        m2 = m2 + nb.mulv(nb);
                        cnt += 1.0;
                    }
                }
                let mean3 = m1 / cnt;
                let std3 = (m2 / cnt - mean3.mulv(mean3)).max(V3::ZERO).sqrt();
                let lo = (mean3 - std3 * 1.5).max(V3::ZERO);
                let hi = mean3 + std3 * 1.5;
                hist = hist.max(lo).min(hi);

                let out_c = cur_c.lerp(hist, blend.clamp(0.0, 0.95));
                out_mean[ci * 4] = out_c.x;
                out_mean[ci * 4 + 1] = out_c.y;
                out_mean[ci * 4 + 2] = out_c.z;
                out_mean[ci * 4 + 3] = cur_alpha + (hist_a - cur_alpha) * blend.clamp(0.0, 0.95);
            }
        }
    }

    pub fn temporal_reproject(
        &self,
        cur_mean: &[f32],
        cur_aov: &[f32],
        prev_mean: &[f32],
        prev_aov: &[f32],
        out_mean: &mut [f32],
        w: usize,
        h: usize,
        cur_spp: f32,
        prev_spp: f32,
        blend: f32,
    ) {
        self.temporal_reproject_rows(cur_mean, cur_aov, prev_mean, prev_aov, out_mean, w, h, 0, h, cur_spp, prev_spp, blend);
    }

    #[inline]
    fn material(&self, i: u32) -> Material {
        self.mats.get(i as usize).copied().unwrap_or_default()
    }

    #[inline]
    fn tri_uvs_from<'a>(uv1_slice: &'a [[[f32; 2]; 3]], tri_idx: usize, attr: &TriAttr, u_bary: f32, v_bary: f32, repeat: [f32; 2]) -> ((f32, f32), (f32, f32)) {
        let w0 = 1.0 - u_bary - v_bary;
        let uv0 = (
            (attr.uv0[0] * w0 + attr.uv1[0] * u_bary + attr.uv2[0] * v_bary) * repeat[0],
            (attr.uv0[1] * w0 + attr.uv1[1] * u_bary + attr.uv2[1] * v_bary) * repeat[1],
        );
        let uv1 = if let Some(u1) = uv1_slice.get(tri_idx) {
            (
                (u1[0][0] * w0 + u1[1][0] * u_bary + u1[2][0] * v_bary) * repeat[0],
                (u1[0][1] * w0 + u1[1][1] * u_bary + u1[2][1] * v_bary) * repeat[1],
            )
        } else {
            uv0
        };
        (uv0, uv1)
    }

    #[inline]
    fn unpack_vcol(word: u32) -> V3 {
        let inv = 1.0 / 255.0;
        v3(
            (word & 0xFF) as f32 * inv,
            ((word >> 8) & 0xFF) as f32 * inv,
            ((word >> 16) & 0xFF) as f32 * inv,
        )
    }

    pub(crate) fn eval_material_hit(&self, tri_idx: usize, attr: &TriAttr, u_bary: f32, v_bary: f32, ng: V3, ns: V3, view_dir: V3) -> (Material, V3, V3, V3, V3) {
        self.eval_material_hit_inst(-1, tri_idx, attr, u_bary, v_bary, ng, ns, view_dir)
    }

    pub(crate) fn eval_material_hit_inst(&self, inst_idx: i32, tri_idx: usize, attr: &TriAttr, u_bary: f32, v_bary: f32, ng: V3, mut ns: V3, view_dir: V3) -> (Material, V3, V3, V3, V3) {
        let inst_opt = if inst_idx >= 0 {
            self.cpu_tlas.as_ref().and_then(|t| t.instances.get(inst_idx as usize))
        } else {
            None
        };
        let eff_mat = match inst_opt {
            Some(inst) if inst.mat_override >= 0 => inst.mat_override as u32,
            _ => attr.mat,
        };
        let mut m = self.material(eff_mat);
        let (uv1_slice, vcol_slice) = match (inst_opt, &self.cpu_tlas) {
            (Some(inst), Some(tlas)) => {
                let blas = &tlas.blases[inst.blas_idx];
                (blas.uv1s.as_slice(), blas.vcols.as_slice())
            }
            _ => (self.uv1s.as_slice(), self.vcols.as_slice()),
        };
        let (uv0, uv1) = Self::tri_uvs_from(uv1_slice, tri_idx, attr, u_bary, v_bary, m.uv_repeat);

        if let Some(vc) = vcol_slice.get(tri_idx) {
            if vc[0] != 0xFFFF_FFFF || vc[1] != 0xFFFF_FFFF || vc[2] != 0xFFFF_FFFF {
                let w0 = 1.0 - u_bary - v_bary;
                let c = Self::unpack_vcol(vc[0]) * w0 + Self::unpack_vcol(vc[1]) * u_bary + Self::unpack_vcol(vc[2]) * v_bary;
                m.base = m.base.mulv(c);
            }
        }
        if let Some(inst) = inst_opt {
            m.base = m.base.mulv(inst.tint);
        }
        if let Some(c) = self.textures.sample_pair(m.base_tex, uv0, uv1) {
            m.base = m.base.mulv(v3(c[0], c[1], c[2]));
            m.opacity *= c[3];
        }
        if let Some(c) = self.textures.sample_pair(m.rough_tex, uv0, uv1) {
            m.rough *= c[1]; // glTF G channel
        }
        if let Some(c) = self.textures.sample_pair(m.metal_tex, uv0, uv1) {
            m.metal *= c[2]; // glTF B channel
        }
        if let Some(c) = self.textures.sample_rgb_pair(m.emit_tex, uv0, uv1) {
            m.emit = m.emit.mulv(c);
        }
        if let Some(c) = self.textures.sample_pair(m.ao_tex, uv0, uv1) {
            let ao = 1.0 - m.ao_intensity.clamp(0.0, 1.0) * (1.0 - c[0]);
            m.ao_factor *= ao.clamp(0.0, 1.0);
        }
        if let Some(c) = self.textures.sample_pair(m.trans_tex, uv0, uv1) {
            m.trans *= c[0];
        }
        if let Some(c) = self.textures.sample_pair(m.clearcoat_tex, uv0, uv1) {
            m.clearcoat *= c[0];
        }
        if let Some(c) = self.textures.sample_pair(m.clearcoat_rough_tex, uv0, uv1) {
            m.clearcoat_rough *= c[1];
        }
        if let Some(c) = self.textures.sample_pair(m.alpha_tex, uv0, uv1) {
            m.opacity *= c[1];
        }
        if let Some(c) = self.textures.sample_pair(m.spec_tex, uv0, uv1) {
            m.specular_intensity *= c[3];
        }
        if let Some(c) = self.textures.sample_rgb_pair(m.spec_color_tex, uv0, uv1) {
            m.specular_color = m.specular_color.mulv(c);
        }
        if let Some(c) = self.textures.sample_rgb_pair(m.sheen_color_tex, uv0, uv1) {
            m.sheen_color = m.sheen_color.mulv(c);
        }
        if let Some(c) = self.textures.sample_pair(m.sheen_rough_tex, uv0, uv1) {
            m.sheen_rough = (m.sheen_rough * c[3]).clamp(0.04, 1.0);
        }
        if let Some(c) = self.textures.sample_pair(m.irid_tex, uv0, uv1) {
            m.iridescence = (m.iridescence * c[0]).clamp(0.0, 1.0);
        }
        if let Some(c) = self.textures.sample_pair(m.irid_thick_tex, uv0, uv1) {
            m.iridescence_thickness = (m.iridescence_thickness * c[1]).max(50.0);
        }
        if let Some(c) = self.textures.sample_pair(m.thickness_tex, uv0, uv1) {
            m.thickness = (m.thickness * c[1]).max(0.0);
        }
        if let Some(c) = self.textures.sample_rgb_pair(m.light_tex, uv0, uv1) {
            let lm = m.base.mulv(c) * ((1.0 - m.metal.clamp(0.0, 1.0)) * m.light_intensity.max(0.0));
            m.emit = m.emit + lm;
        }

        // Compute orthonormal tangent frame around ns, preserving geometric UV tangent orientation.
        let geo_tan_w = match inst_opt {
            Some(inst) if attr.tangent.dot(attr.tangent) > 1e-6 => xform_dir_col4(&inst.m4, attr.tangent),
            _ => attr.tangent,
        };
        let has_geo_tan = geo_tan_w.dot(geo_tan_w) > 1e-6;
        let b_sign_geo = if has_geo_tan {
            if let Some(inst) = inst_opt { attr.b_sign * inst.det_sign } else { attr.b_sign }
        } else {
            1.0
        };
        let (t1_base, t2_base) = if has_geo_tan {
            let t = (geo_tan_w - ns * ns.dot(geo_tan_w)).norm();
            let b = ns.cross(t) * b_sign_geo;
            (t, b)
        } else {
            basis(ns)
        };
        let ns_base = ns;
        let t1_geo = t1_base;
        let mut t1 = t1_base;
        let mut t2 = t2_base;

        let reortho = |new_n: V3| -> (V3, V3) {
            if has_geo_tan {
                let to = t1_geo - new_n * new_n.dot(t1_geo);
                if to.dot(to) > 1e-6 {
                    let nt1 = to.norm();
                    return (nt1, new_n.cross(nt1) * b_sign_geo);
                }
            }
            basis(new_n)
        };

        if let Some(nt) = self.textures.sample_rgb_pair(m.normal_tex, uv0, uv1) {
            let nx = (nt.x * 2.0 - 1.0) * m.normal_scale;
            let ny = (nt.y * 2.0 - 1.0) * m.normal_scale_y;
            let nz = (nt.z * 2.0 - 1.0).max(0.05);
            let mapped = (t1 * nx + t2 * ny + ns * nz).norm();
            // Keep perturbed normal in the geometric front hemisphere.
            ns = if mapped.dot(ng) > 0.05 { mapped } else { (mapped + ng * 0.25).norm() };
            let (nt1, nt2) = reortho(ns);
            t1 = nt1;
            t2 = nt2;
        }

        let n_cc = if let Some(cnt) = self.textures.sample_rgb_pair(m.clearcoat_normal_tex, uv0, uv1) {
            let nx = (cnt.x * 2.0 - 1.0) * m.normal_scale;
            let ny = (cnt.y * 2.0 - 1.0) * m.normal_scale_y;
            let nz = (cnt.z * 2.0 - 1.0).max(0.05);
            let mapped = (t1_base * nx + t2_base * ny + ns_base * nz).norm();
            if mapped.dot(ng) > 0.05 { mapped } else { (mapped + ng * 0.25).norm() }
        } else {
            ns
        };

        if let Some(Some(prog)) = self.shader_progs.get(eff_mat as usize) {
            let (p_obj, p_world, t1_obj, t2_obj) = match (inst_opt, &self.cpu_tlas) {
                (Some(inst), Some(tlas)) => {
                    let g = &tlas.blases[inst.blas_idx].bvh.tris[tri_idx];
                    let po = g.p0 + g.e1 * u_bary + g.e2 * v_bary;
                    (po, xform_point_col4(&inst.m4, po), xform_dir_3x4(&inst.inv_m4, t1), xform_dir_3x4(&inst.inv_m4, t2))
                }
                _ => {
                    let pw = {
                        let g = &self.bvh.tris[tri_idx];
                        g.p0 + g.e1 * u_bary + g.e2 * v_bary
                    };
                    if let Some(mw) = self.mat_inv_worlds.get(eff_mat as usize) {
                        let po = xform_point_3x4(mw, pw);
                        (po, pw, xform_dir_3x4(mw, t1), xform_dir_3x4(mw, t2))
                    } else {
                        (pw, pw, t1, t2)
                    }
                }
            };
            if let Some(vo) = node_vm::eval_shader_vm_obj(prog, uv0.0, uv0.1, uv1.0, uv1.1, p_obj, p_world, ns, t1, t2, t1_obj, t2_obj, view_dir, &self.textures) {
                if vo.has_base { m.base = vo.base; }
                if vo.has_metal { m.metal = vo.metal; }
                if vo.has_rough { m.rough = vo.rough; }
                if vo.has_emit { m.emit = vo.emit; }
                if vo.has_opacity { m.opacity = vo.opacity; }
                if vo.has_normal {
                    ns = if vo.normal.dot(ng) > 0.05 { vo.normal } else { (vo.normal + ng * 0.25).norm() };
                    let (nt1, nt2) = reortho(ns);
                    t1 = nt1;
                    t2 = nt2;
                }
            }
        }
        (m, ns, n_cc, t1, t2)
    }

    fn eval_light_sample(&self, p: V3, l: &Light, r1: f32, r2: f32) -> Option<(V3, f32, V3, f32)> {
        // Returns (dir_to_light, dist, radiance, pdf_weight)
        match l.kind {
            1 => {
                // Directional / Sun with optional angular cone
                let dir = if l.radius > 1e-5 {
                    let cos_max = l.radius.cos();
                    let cz = 1.0 - r1 * (1.0 - cos_max);
                    let sz = (1.0 - cz * cz).max(0.0).sqrt();
                    let phi = 2.0 * PI * r2;
                    let (b1, b2) = basis(l.dir.norm());
                    (b1 * (sz * phi.cos()) + b2 * (sz * phi.sin()) + l.dir.norm() * cz).norm()
                } else {
                    l.dir.norm()
                };
                Some((dir, f32::INFINITY, l.color, 1.0))
            }
            2 => {
                // Spot light
                let to = l.pos - p;
                let d2 = to.dot(to).max(1e-8);
                let dist = d2.sqrt();
                let w = to / dist;
                let cos_theta = (-w).dot(l.dir.norm());
                let cos_outer = l.param0;
                let cos_inner = l.param1.max(cos_outer + 1e-4);
                if cos_theta <= cos_outer { return None; }
                let range_max = l.area_u.x;
                if range_max > 0.0 && dist >= range_max { return None; }
                let range_win = if range_max > 0.0 {
                    let r4 = (dist / range_max).powi(4);
                    let f = (1.0 - r4).clamp(0.0, 1.0);
                    f * f
                } else {
                    1.0
                };
                let t = ((cos_theta - cos_outer) / (cos_inner - cos_outer)).clamp(0.0, 1.0);
                let atten = t * t * (3.0 - 2.0 * t);
                let decay = if l.area_u.y < 0.0 { 0.0 } else if l.area_u.y > 0.0 { l.area_u.y } else { 2.0 };
                let dist_atten = if (decay - 2.0).abs() > 1e-3 { 1.0 / dist.powf(decay).max(1e-6) } else { 1.0 / d2 };
                if l.radius <= 1e-4 {
                    Some((w, dist, l.color * (atten * range_win * dist_atten), 1.0))
                } else {
                    let sin2 = (l.radius * l.radius / d2).min(0.9999);
                    let cos_max = (1.0 - sin2).sqrt();
                    let (b1, b2) = basis(w);
                    let cz = 1.0 - r1 * (1.0 - cos_max);
                    let sz = (1.0 - cz * cz).max(0.0).sqrt();
                    let phi = 2.0 * PI * r2;
                    let sdir = (b1 * (sz * phi.cos()) + b2 * (sz * phi.sin()) + w * cz).norm();
                    let solid = 2.0 * PI * (1.0 - cos_max);
                    let decay_ratio = if (decay - 2.0).abs() > 1e-3 { dist_atten * d2 } else { 1.0 };
                    let inv_area = decay_ratio / (PI * l.radius * l.radius);
                    Some((sdir, dist, l.color * (atten * range_win * inv_area), solid))
                }
            }
            3 => {
                // RectAreaLight
                let n_l = l.dir.norm();
                let u_ax = l.area_u.norm();
                let v_ax = n_l.cross(u_ax).norm();
                let lp = l.pos + u_ax * ((r1 * 2.0 - 1.0) * l.param0) + v_ax * ((r2 * 2.0 - 1.0) * l.param1);
                let to = lp - p;
                let d2 = to.dot(to).max(1e-8);
                let dist = d2.sqrt();
                let w = to / dist;
                let cos_l = (-w).dot(n_l);
                if cos_l <= 0.0 { return None; }
                let area = 4.0 * l.param0 * l.param1;
                Some((w, dist, l.color, (cos_l * area) / d2))
            }
            _ => {
                // Point / Sphere light
                let to = l.pos - p;
                let d2 = to.dot(to).max(1e-8);
                let dist = d2.sqrt();
                let w = to / dist;
                let range_max = l.area_u.x;
                if range_max > 0.0 && dist >= range_max { return None; }
                let range_win = if range_max > 0.0 {
                    let r4 = (dist / range_max).powi(4);
                    let f = (1.0 - r4).clamp(0.0, 1.0);
                    f * f
                } else {
                    1.0
                };
                let decay = if l.area_u.y < 0.0 { 0.0 } else if l.area_u.y > 0.0 { l.area_u.y } else { 2.0 };
                let dist_atten = if (decay - 2.0).abs() > 1e-3 { 1.0 / dist.powf(decay).max(1e-6) } else { 1.0 / d2 };
                if l.radius <= 1e-4 {
                    Some((w, dist, l.color * (range_win * dist_atten), 1.0))
                } else {
                    let sin2 = (l.radius * l.radius / d2).min(0.9999);
                    let cos_max = (1.0 - sin2).sqrt();
                    let (b1, b2) = basis(w);
                    let cz = 1.0 - r1 * (1.0 - cos_max);
                    let sz = (1.0 - cz * cz).max(0.0).sqrt();
                    let phi = 2.0 * PI * r2;
                    let sdir = (b1 * (sz * phi.cos()) + b2 * (sz * phi.sin()) + w * cz).norm();
                    let solid = 2.0 * PI * (1.0 - cos_max);
                    let decay_ratio = if (decay - 2.0).abs() > 1e-3 { dist_atten * d2 } else { 1.0 };
                    let inv_area = decay_ratio / (PI * l.radius * l.radius);
                    Some((sdir, dist, l.color * (range_win * inv_area), solid))
                }
            }
        }
    }

    fn sample_emissive_tri(&self, r_sel: f32, r1: f32, r2: f32) -> Option<(u32, V3, V3, V3, f32)> {
        if self.emissive_entries.is_empty() || self.emissive_total <= 0.0 { return None; }
        let target = r_sel * self.emissive_total;
        let mut lo = 0usize;
        let mut hi = self.emissive_entries.len();
        while lo + 1 < hi {
            let mid = (lo + hi) / 2;
            if self.emissive_cdf[mid] <= target { lo = mid; } else { hi = mid; }
        }
        let (inst_idx, tri_idx) = self.emissive_entries[lo];
        let su = r1.sqrt();
        let b0 = 1.0 - su;
        let b1 = r2 * su;
        let (lp, ng, mat_id, uv1_slice, a) = if inst_idx < 0 {
            let g = &self.bvh.tris[tri_idx as usize];
            let a = &self.bvh.attrs[tri_idx as usize];
            (g.p0 + g.e1 * b0 + g.e2 * b1, g.e1.cross(g.e2).norm(), a.mat, self.uv1s.as_slice(), a)
        } else {
            let tlas = self.cpu_tlas.as_ref()?;
            let inst = tlas.instances.get(inst_idx as usize)?;
            let blas = tlas.blases.get(inst.blas_idx)?;
            let g = &blas.bvh.tris[tri_idx as usize];
            let a = &blas.bvh.attrs[tri_idx as usize];
            let lp_l = g.p0 + g.e1 * b0 + g.e2 * b1;
            let ng_l = g.e1.cross(g.e2);
            let mat_id = if inst.mat_override >= 0 { inst.mat_override as u32 } else { a.mat };
            (xform_point_col4(&inst.m4, lp_l), xform_normal_m3(&inst.normal_m3, ng_l), mat_id, blas.uv1s.as_slice(), a)
        };
        let m = self.material(mat_id);
        let mut emit = m.emit;
        if m.emit_tex >= 0 {
            let (uv0, uv1) = Self::tri_uvs_from(uv1_slice, tri_idx as usize, a, b0, b1, m.uv_repeat);
            if let Some(c) = self.textures.sample_rgb_pair(m.emit_tex, uv0, uv1) {
                emit = emit.mulv(c);
            }
        }
        let area_w = self.emissive_area[lo].max(1e-9);
        let area_pdf = (self.emissive_power[lo] / self.emissive_total) / area_w;
        Some((tri_idx, lp, ng, emit, area_pdf))
    }

    /// Evaluates shadow ray transmittance supporting colored glass (`trans > 0`) & alpha-cutout (`opacity < 1` or `alpha_tex`).
    fn shadow_transmittance(&self, mut o: V3, d: V3, mut tmax: f32) -> V3 {
        let mut tr = V3::ONE;
        for _ in 0..8 {
            let Some(hit) = self.intersect(o, d, tmax) else { break; };
            let (a, uv1_slice, mat_id, tint) = if hit.inst_idx < 0 {
                let a = &self.bvh.attrs[hit.tri as usize];
                (a, self.uv1s.as_slice(), a.mat, V3::ONE)
            } else {
                let Some(tlas) = &self.cpu_tlas else { break; };
                let inst = &tlas.instances[hit.inst_idx as usize];
                let blas = &tlas.blases[inst.blas_idx];
                let a = &blas.bvh.attrs[hit.tri as usize];
                let mid = if inst.mat_override >= 0 { inst.mat_override as u32 } else { a.mat };
                (a, blas.uv1s.as_slice(), mid, inst.tint)
            };
            let mut m = self.material(mat_id);
            m.base = m.base.mulv(tint);
            if m.base_tex >= 0 || m.alpha_tex >= 0 || m.opacity < 1.0 || m.alpha_cutoff > 0.0 {
                let (uv0, uv1) = Self::tri_uvs_from(uv1_slice, hit.tri as usize, a, hit.u, hit.v, m.uv_repeat);
                if let Some(c) = self.textures.sample_pair(m.base_tex, uv0, uv1) {
                    m.base = m.base.mulv(v3(c[0], c[1], c[2]));
                    m.opacity *= c[3];
                }
                if let Some(ca) = self.textures.sample_pair(m.alpha_tex, uv0, uv1) {
                    m.opacity *= ca[1];
                }
            }
            let op = if m.alpha_cutoff > 0.0 {
                if m.opacity < m.alpha_cutoff { 0.0 } else { 1.0 }
            } else {
                m.opacity.clamp(0.0, 1.0)
            };
            let pass_trans = m.trans.clamp(0.0, 1.0) * (1.0 - m.metal.clamp(0.0, 1.0));
            if op >= 0.999 && pass_trans <= 0.001 {
                return V3::ZERO;
            }
            let pass_tint = V3::splat(1.0 - op) + m.base * (op * pass_trans);
            tr = tr.mulv(pass_tint);
            if tr.maxc() < 1e-3 {
                return V3::ZERO;
            }
            let step_t = hit.t + self.eps * 2.0;
            if tmax.is_finite() {
                if step_t >= tmax { break; }
                tmax -= step_t;
            }
            o = o + d * step_t;
        }
        tr
    }

    /// Direct lighting at a surface point (punctual/spot/area lights, emissive mesh NEE + HDRI with MIS).
    pub(crate) fn direct(&self, p: V3, ng: V3, sh: &Shade, v: V3, rng: &mut Sampler) -> V3 {
        self.direct_with_term_pt(p, p, ng, sh, v, rng)
    }

    pub(crate) fn direct_with_term_pt(&self, p: V3, p_term: V3, ng: V3, sh: &Shade, v: V3, rng: &mut Sampler) -> V3 {
        let mut sum = V3::ZERO;
        let origin_front = p_term + ng * self.eps;
        let origin_back = p - ng * self.eps;
        let min_cos = if sh.subsurface > 0.0 { -0.5 } else { 0.0 };
        if !self.lights.is_empty() {
            let light_weight = |l: &Light| -> f32 {
                let d2 = if l.kind == 1 {
                    1.0
                } else {
                    let to = l.pos - p;
                    to.dot(to).max(0.04)
                };
                (l.color.maxc() / d2).max(1e-4)
            };
            let mut sum_w = 0.0f32;
            for l in &self.lights {
                sum_w += light_weight(l);
            }
            let target = rng.f() * sum_w;
            let mut acc_w = 0.0f32;
            let mut li = self.lights.len() - 1;
            let mut w_li = light_weight(&self.lights[li]);
            for (i, l) in self.lights.iter().enumerate() {
                let w = light_weight(l);
                acc_w += w;
                if target <= acc_w || i + 1 == self.lights.len() {
                    li = i;
                    w_li = w;
                    break;
                }
            }
            let inv_pmf = sum_w / w_li.max(1e-8);
            let l = &self.lights[li];
            let (r1, r2) = rng.f2();
            if let Some((dir, dist, radiance, pdf_scale)) = self.eval_light_sample(p, l, r1, r2) {
                let cos = sh.n.dot(dir);
                if cos > min_cos {
                    let (sh_org, eff_cos) = if cos > 0.0 { (origin_front, cos) } else { (origin_back, 1.0) };
                    let term_w = if cos > 0.0 { eval_shadow_terminator_factor(ng, sh.n, dir) } else { 1.0 };
                    let no_shadow = l.kind != 3 && l.area_u.z > 0.5;
                    let tmax = if dist.is_finite() { dist * 0.999 } else { f32::INFINITY };
                    let tr_shadow = if no_shadow { V3::ONE } else { self.shadow_transmittance(sh_org, dir, tmax) };
                    if tr_shadow.maxc() > 0.0 && term_w > 0.0 {
                        sum = sum + sh.eval(dir, v).mulv(radiance).mulv(tr_shadow) * (eff_cos * term_w * pdf_scale * inv_pmf);
                    }
                }
            }
        }
        if !self.emissive_entries.is_empty() {
            let r_sel = rng.f();
            let (r1, r2) = rng.f2();
            if let Some((_ti, lp, ng_l, emit, area_pdf)) = self.sample_emissive_tri(r_sel, r1, r2) {
                let to = lp - p;
                let d2 = to.dot(to);
                if d2 > 1e-8 {
                    let dist = d2.sqrt();
                    let dir = to / dist;
                    let cos_s = sh.n.dot(dir);
                    let cos_l = (-dir).dot(ng_l).abs();
                    if cos_s > min_cos && cos_l > 1e-4 {
                        let (sh_org, eff_cos) = if cos_s > 0.0 { (origin_front, cos_s) } else { (origin_back, 1.0) };
                        let term_w = if cos_s > 0.0 { eval_shadow_terminator_factor(ng, sh.n, dir) } else { 1.0 };
                        let tr_shadow = if term_w > 0.0 { self.shadow_transmittance(sh_org, dir, dist * 0.998) } else { V3::ZERO };
                        if tr_shadow.maxc() > 0.0 {
                            let solid_pdf = area_pdf * d2 / cos_l;
                            let w = power(solid_pdf, sh.pdf(dir, v));
                            sum = sum + sh.eval(dir, v).mulv(emit).mulv(tr_shadow) * (eff_cos * term_w * w / solid_pdf);
                        }
                    }
                }
            }
        }
        if self.env.has_image() {
            let (r1, r2) = rng.f2();
            if let Some((dir, rad, pdf)) = self.env.sample(r1, r2) {
                let cos = sh.n.dot(dir);
                if cos > min_cos {
                    let (sh_org, eff_cos) = if cos > 0.0 { (origin_front, cos) } else { (origin_back, 1.0) };
                    let term_w = if cos > 0.0 { eval_shadow_terminator_factor(ng, sh.n, dir) } else { 1.0 };
                    let tr_shadow = if term_w > 0.0 { self.shadow_transmittance(sh_org, dir, f32::INFINITY) } else { V3::ZERO };
                    if tr_shadow.maxc() > 0.0 {
                        let w = power(pdf, sh.pdf(dir, v));
                        sum = sum + sh.eval(dir, v).mulv(rad).mulv(tr_shadow) * (eff_cos * term_w * w / pdf);
                    }
                }
            }
        }
        sum
    }

    /// Volumetric Random-Walk Subsurface Scattering inside a mesh (16/24 internal walk steps, Chiang albedo + HG phase).
    fn random_walk_sss(
        &self,
        entry_pt: V3,
        entry_ng: V3,
        entry_ns: V3,
        entry_inst: i32,
        entry_mat: u32,
        base_albedo: V3,
        sss_radius: V3,
        sss_scale: f32,
        sss_aniso: f32,
        max_walk_steps: u32,
        rng: &mut Sampler,
    ) -> Option<SssWalkExit> {
        let max_abs = entry_pt.x.abs().max(entry_pt.y.abs()).max(entry_pt.z.abs());
        let eps = self.eps.max(1e-5).max(max_abs * 2e-6);
        let g = sss_aniso.clamp(-0.85, 0.85);
        let scale = sss_scale.max(1e-4);
        let d_mfp = (sss_radius * scale).max(V3::splat(1e-4));
        let alpha = sss_chiang_albedo(base_albedo, g);
        let denom_mfp = d_mfp.mulv(V3::ONE - alpha * g).max(V3::splat(1e-4));
        let sigma_t = v3(1.0 / denom_mfp.x, 1.0 / denom_mfp.y, 1.0 / denom_mfp.z);
        let sigma_s = alpha.mulv(sigma_t);

        let in_n = -entry_ng;
        let (b1, b2) = basis(in_n);
        let (u1, u2) = rng.f2();
        let r_cos = u1.sqrt();
        let phi0 = 2.0 * PI * u2;
        let mut dir = (b1 * (r_cos * phi0.cos()) + b2 * (r_cos * phi0.sin()) + in_n * (1.0 - u1).max(0.0).sqrt()).norm();
        let mut p = entry_pt - entry_ng * (eps * 3.0);
        let mut thr_walk = V3::ONE;
        let base_clamped = base_albedo.clamp(0.0, 1.0);

        for step in 0..max_walk_steps {
            let hit_opt = self.intersect(p, dir, f32::INFINITY);
            let hit_mat = |h: &SceneHit| -> u32 {
                if h.inst_idx < 0 {
                    self.bvh.attrs[h.tri as usize].mat
                } else if let Some(tlas) = &self.cpu_tlas {
                    let inst = &tlas.instances[h.inst_idx as usize];
                    if inst.mat_override >= 0 {
                        inst.mat_override as u32
                    } else {
                        tlas.blases[inst.blas_idx].bvh.attrs[h.tri as usize].mat
                    }
                } else {
                    u32::MAX
                }
            };
            if step == 0 {
                let is_open_sheet = match &hit_opt {
                    None => true,
                    Some(h) => h.inst_idx != entry_inst || hit_mat(h) != entry_mat,
                };
                if is_open_sheet {
                    let p_transmit = (0.5 + 0.35 * g).clamp(0.15, 0.85);
                    if rng.f() < p_transmit {
                        let sigma_a = ((V3::ONE - alpha).mulv(sigma_t)).max(V3::ZERO);
                        let tr_thin = (-sigma_a * 0.005).exp();
                        return Some(SssWalkExit {
                            throughput: base_clamped.mulv(tr_thin),
                            pt: entry_pt,
                            pt_term: entry_pt,
                            ng: -entry_ng,
                            ns: -entry_ns,
                        });
                    }
                    return Some(SssWalkExit {
                        throughput: base_clamped,
                        pt: entry_pt,
                        pt_term: entry_pt,
                        ng: entry_ng,
                        ns: entry_ns,
                    });
                }
            }
            let hit = hit_opt?;

            let p_raw = thr_walk.max(V3::splat(1e-4));
            let p_chan = p_raw / (p_raw.x + p_raw.y + p_raw.z);
            let u_chan = rng.f();
            let sig_tc = if u_chan < p_chan.x {
                sigma_t.x
            } else if u_chan < p_chan.x + p_chan.y {
                sigma_t.y
            } else {
                sigma_t.z
            };
            let u_dist = rng.f().clamp(0.0, 0.999_999);
            let t_vol = -(1.0 - u_dist).max(1e-7).ln() / sig_tc.max(1e-4);

            if hit.t <= t_vol {
                if hit.inst_idx != entry_inst || hit_mat(&hit) != entry_mat {
                    return None;
                }
                let tr = (-sigma_t * hit.t).exp();
                let pdf_exit = p_chan.dot(tr).max(1e-12);
                thr_walk = (thr_walk.mulv(tr) / pdf_exit).min(V3::splat(16.0));
                if step == 0 {
                    thr_walk = thr_walk.mulv(base_clamped);
                }
                let (hg, ha, inst_opt) = if hit.inst_idx < 0 {
                    (&self.bvh.tris[hit.tri as usize], &self.bvh.attrs[hit.tri as usize], None)
                } else {
                    let tlas = self.cpu_tlas.as_ref()?;
                    let inst = &tlas.instances[hit.inst_idx as usize];
                    let blas = &tlas.blases[inst.blas_idx];
                    (&blas.bvh.tris[hit.tri as usize], &blas.bvh.attrs[hit.tri as usize], Some(inst))
                };
                let pt_exit = p + dir * hit.t;
                let ng_raw = hg.e1.cross(hg.e2);
                let mut ng_exit = match inst_opt {
                    Some(inst) => xform_normal_m3(&inst.normal_m3, ng_raw),
                    None => ng_raw.norm(),
                };
                if ng_exit.dot(dir) < 0.0 {
                    ng_exit = -ng_exit;
                }
                let hw0 = 1.0 - hit.u - hit.v;
                let ns_raw = if ha.n0.dot(ha.n0) > 0.0 {
                    ha.n0 * hw0 + ha.n1 * hit.u + ha.n2 * hit.v
                } else {
                    ng_raw
                };
                let mut ns_exit = match inst_opt {
                    Some(inst) if ha.n0.dot(ha.n0) > 0.0 => xform_normal_m3(&inst.normal_m3, ns_raw),
                    Some(_) => ng_exit,
                    None if ha.n0.dot(ha.n0) > 0.0 => ns_raw.norm(),
                    None => ng_exit,
                };
                if ns_exit.dot(ng_exit) < 0.0 {
                    ns_exit = -ns_exit;
                }
                let (p0, p1, p2) = match inst_opt {
                    Some(inst) => (
                        xform_point_col4(&inst.m4, hg.p0),
                        xform_point_col4(&inst.m4, hg.p0 + hg.e1),
                        xform_point_col4(&inst.m4, hg.p0 + hg.e2),
                    ),
                    None => (hg.p0, hg.p0 + hg.e1, hg.p0 + hg.e2),
                };
                let n_world = |n_loc: V3| -> V3 {
                    if n_loc.dot(n_loc) > 1e-8 {
                        match inst_opt {
                            Some(inst) => xform_normal_m3(&inst.normal_m3, n_loc),
                            None => n_loc.norm(),
                        }
                    } else {
                        ng_exit
                    }
                };
                let n0_b = n_world(ha.n0);
                let n1_b = n_world(ha.n1);
                let n2_b = n_world(ha.n2);
                let n0_w = if n0_b.dot(ng_exit) < 0.0 { -n0_b } else { n0_b };
                let n1_w = if n1_b.dot(ng_exit) < 0.0 { -n1_b } else { n1_b };
                let n2_w = if n2_b.dot(ng_exit) < 0.0 { -n2_b } else { n2_b };
                let off = eval_shadow_terminator_offset(pt_exit, ng_exit, p0, p1, p2, n0_w, n1_w, n2_w, hw0, hit.u, hit.v, 0.5);
                return Some(SssWalkExit {
                    throughput: thr_walk,
                    pt: pt_exit,
                    pt_term: pt_exit + off,
                    ng: ng_exit,
                    ns: ns_exit,
                });
            }

            let tr = (-sigma_t * t_vol).exp();
            let pdf_scatter = p_chan.dot(sigma_t.mulv(tr)).max(1e-12);
            thr_walk = (thr_walk.mulv(sigma_s.mulv(tr)) / pdf_scatter).min(V3::splat(16.0));
            p = p + dir * t_vol;

            if step >= 4 {
                let rr_prob = thr_walk.maxc().clamp(0.05, 0.95);
                if rng.f() > rr_prob {
                    return None;
                }
                thr_walk = (thr_walk / rr_prob).min(V3::splat(16.0));
            }
            let (hu1, hu2) = rng.f2();
            dir = hg_sample(dir, g, hu1, hu2);
        }
        None
    }

    fn direct_volume(&self, p: V3, d: V3, rng: &mut Sampler) -> V3 {
        let mut sum = V3::ZERO;
        if !self.lights.is_empty() {
            let nl = self.lights.len();
            let li = ((rng.f() * nl as f32) as usize).min(nl - 1);
            let (r1, r2) = rng.f2();
            if let Some((dir, dist, radiance, pdf_scale)) = self.eval_light_sample(p, &self.lights[li], r1, r2) {
                let tmax = if dist.is_finite() { dist * 0.999 } else { f32::INFINITY };
                let tr_shadow = self.shadow_transmittance(p, dir, tmax);
                if tr_shadow.maxc() > 0.0 {
                    let ph = hg_phase(d.dot(dir), self.vol.anisotropy);
                    let tr = self.vol.transmittance(p, dir, dist, rng);
                    sum = sum + radiance.mulv(tr_shadow) * (ph * tr * pdf_scale * nl as f32);
                }
            }
        }
        if self.env.has_image() {
            let (r1, r2) = rng.f2();
            if let Some((dir, rad, pdf)) = self.env.sample(r1, r2) {
                let tr_shadow = self.shadow_transmittance(p, dir, f32::INFINITY);
                if tr_shadow.maxc() > 0.0 {
                    let ph = hg_phase(d.dot(dir), self.vol.anisotropy);
                    let tr = self.vol.transmittance(p, dir, f32::INFINITY, rng);
                    sum = sum + rad.mulv(tr_shadow) * (ph * tr / pdf);
                }
            }
        }
        sum
    }

    pub(crate) fn trace(&self, o: V3, d: V3, rng: &mut Sampler, p: &RenderParams) -> Sample {
        self.trace_internal(o, d, rng, p, None)
    }

    pub(crate) fn trace_indirect_bake(&self, o: V3, d: V3, rng: &mut Sampler, p: &RenderParams, initial_pdf: f32) -> Sample {
        self.trace_internal(o, d, rng, p, Some(initial_pdf))
    }

    fn trace_internal(&self, mut o: V3, mut d: V3, rng: &mut Sampler, p: &RenderParams, bake_initial_pdf: Option<f32>) -> Sample {
        let mut thr = V3::ONE;
        let mut rad = V3::ZERO;
        let mut alpha = 1.0;
        let mut albedo = V3::ZERO;
        let mut normal = V3::ZERO;
        let mut primary_rough = 1.0f32;
        let mut aov_done = false;
        let mut bounce = 0u32;
        let mut guard = 0u32;
        let mut last_pdf = 0.0f32;
        let mut specular = true;
        let mut inside_trans = false;
        let mut medium_sigma = V3::ZERO;

        loop {
            guard += 1;
            if guard > 64 { break; }
            let hit_opt = self.intersect(o, d, f32::INFINITY);

            // Volumetric scattering (homogeneous analytic or heterogeneous Woodcock tracking within domain)
            if self.vol.density > 0.0 && !inside_trans {
                let surf_t = hit_opt.as_ref().map(|h| h.t).unwrap_or(f32::INFINITY);
                let (seg_n, seg_f) = self.vol.intersect_domain(o, d, surf_t);
                if seg_f > seg_n + 1e-5 {
                    let mut scatter_t: Option<f32> = None;
                    if self.vol.is_homogeneous() {
                        let t_vol = -(1.0 - rng.f()).max(1e-7).ln() / self.vol.density;
                        let cand = seg_n + t_vol;
                        if cand < seg_f {
                            scatter_t = Some(cand);
                        }
                    } else {
                        let mut t = seg_n;
                        for _ in 0..64 {
                            let dt = -(1.0 - rng.f()).max(1e-7).ln() / self.vol.density;
                            t += dt;
                            if t >= seg_f {
                                break;
                            }
                            let dens = self.vol.eval_density(o + d * t);
                            if rng.f() * self.vol.density < dens {
                                scatter_t = Some(t);
                                break;
                            }
                        }
                    }
                    if let Some(t_scat) = scatter_t {
                        let vp = o + d * t_scat;
                        if !aov_done {
                            albedo = self.vol.color;
                            normal = -d;
                            primary_rough = 1.0;
                            aov_done = true;
                        }
                        if self.vol.emission.maxc() > 0.0 {
                            rad = rad + thr.mulv(self.vol.emission);
                        }
                        if bounce >= p.max_bounces { break; }
                        thr = thr.mulv(self.vol.color);
                        rad = rad + thr.mulv(self.direct_volume(vp, d, rng));
                        let (u1, u2) = rng.f2();
                        let prev_d = d;
                        d = hg_sample(d, self.vol.anisotropy, u1, u2);
                        o = vp;
                        specular = false;
                        last_pdf = hg_phase(prev_d.dot(d), self.vol.anisotropy);
                        bounce += 1;
                        continue;
                    }
                }
            }

            let Some(hit) = hit_opt else {
                if bounce == 0 {
                    if let Some(b_pdf) = bake_initial_pdf {
                        let w = if !self.env.has_image() { 1.0 } else { power(b_pdf, self.env.pdf(d)) };
                        rad = rad + thr.mulv(self.env.eval(d)) * w;
                    } else {
                        match self.bg_mode {
                            1 => rad = rad + thr.mulv(self.bg),
                            2 => { alpha = 0.0; }
                            _ => rad = rad + thr.mulv(self.env.eval(d)),
                        }
                    }
                    if !aov_done {
                        albedo = V3::ZERO;
                        normal = V3::ZERO;
                    }
                } else {
                    let w = if specular || !self.env.has_image() { 1.0 } else { power(last_pdf, self.env.pdf(d)) };
                    rad = rad + thr.mulv(self.env.eval(d)) * w;
                    if !aov_done {
                        albedo = self.env.eval(d).clamp(0.0, 1.0);
                        normal = -d;
                    }
                }
                break;
            };

            let (geom, attr, inst_opt) = if hit.inst_idx < 0 {
                (&self.bvh.tris[hit.tri as usize], &self.bvh.attrs[hit.tri as usize], None)
            } else {
                let Some(tlas) = &self.cpu_tlas else { break; };
                let inst = &tlas.instances[hit.inst_idx as usize];
                let blas = &tlas.blases[inst.blas_idx];
                (&blas.bvh.tris[hit.tri as usize], &blas.bvh.attrs[hit.tri as usize], Some(inst))
            };
            let pt = o + d * hit.t;
            let ng_l = geom.e1.cross(geom.e2);
            let mut ng = match inst_opt {
                Some(inst) => xform_normal_m3(&inst.normal_m3, ng_l),
                None => ng_l.norm(),
            };
            let w0 = 1.0 - hit.u - hit.v;
            let mut ns = if attr.n0.dot(attr.n0) > 0.0 {
                let ns_l = attr.n0 * w0 + attr.n1 * hit.u + attr.n2 * hit.v;
                match inst_opt {
                    Some(inst) => xform_normal_m3(&inst.normal_m3, ns_l),
                    None => ns_l.norm(),
                }
            } else {
                ng
            };
            if ns.dot(ng) < 0.0 { ns = -ns; }
            let front = ng.dot(d) < 0.0;
            if !front { ng = -ng; ns = -ns; }

            let (m, mut ns, n_cc, mut t1, mut t2) = self.eval_material_hit_inst(hit.inst_idx, hit.tri as usize, attr, hit.u, hit.v, ng, ns, -d);

            // Beer-Lambert absorption when travelling inside a transmissive volume
            if inside_trans && medium_sigma.maxc() > 0.0 {
                thr = thr.mulv((-medium_sigma * hit.t).exp());
            }

            if m.alpha_cutoff > 0.0 {
                if m.opacity < m.alpha_cutoff {
                    o = pt - ng * self.eps;
                    continue;
                }
            } else if m.opacity < 1.0 && rng.f() > m.opacity {
                o = pt - ng * self.eps;
                continue;
            }

            // Emissive contribution (with MIS against NEE on non-delta indirect or bake bounce-0)
            if m.emit.maxc() > 0.0 {
                let mis_pdf = if bounce == 0 {
                    bake_initial_pdf
                } else if !specular {
                    Some(last_pdf)
                } else {
                    None
                };
                let w_emit = if let (Some(b_pdf), true) = (mis_pdf, self.emissive_total > 0.0) {
                    let e_idx = if hit.inst_idx < 0 {
                        self.tri_to_emissive[hit.tri as usize]
                    } else {
                        self.inst_tri_to_emissive.get(&(hit.inst_idx as usize, hit.tri)).copied().unwrap_or(-1)
                    };
                    if e_idx >= 0 {
                        let cos_l = (-d).dot(ng).abs().max(1e-4);
                        let area_w = self.emissive_area[e_idx as usize].max(1e-9);
                        let area_pdf = (self.emissive_power[e_idx as usize] / self.emissive_total) / area_w;
                        let solid_pdf = area_pdf * (hit.t * hit.t) / cos_l;
                        power(b_pdf, solid_pdf)
                    } else {
                        1.0
                    }
                } else {
                    1.0
                };
                rad = rad + thr.mulv(m.emit) * w_emit;
            }

            let v = -d;
            let transmissive = m.trans > 0.0 && rng.f() < m.trans * (1.0 - m.metal);
            let is_delta_for_aov = (transmissive && m.rough < 0.15) || (m.metal > 0.85 && m.rough < 0.12);
            if !aov_done && !is_delta_for_aov {
                albedo = m.base;
                normal = ns;
                primary_rough = m.rough;
                aov_done = true;
            }

            if bounce >= p.max_bounces {
                if !aov_done {
                    albedo = m.base;
                    normal = ns;
                    primary_rough = m.rough;
                }
                break;
            }

            if transmissive {
                let to_local = |w: V3| v3(w.dot(t1), w.dot(t2), w.dot(ns));
                let alpha = m.rough.clamp(0.0, 1.0).powi(2).max(1e-5);
                let (u1, u2) = rng.f2();
                let hl = sample_vndf_aniso(to_local(v), alpha, alpha, u1, u2);
                let h = (t1 * hl.x + t2 * hl.y + ns * hl.z).norm();
                let vh = v.dot(h).max(1e-4);
                if m.thin_walled {
                    let f_diel = fresnel_dielectric(vh, m.ior);
                    let f_slab = (2.0 * f_diel / (1.0 + f_diel)).min(0.98);
                    let (ndir, refracted) = if rng.f() < f_slab {
                        (d - h * (2.0 * d.dot(h)), false)
                    } else {
                        let cand = if m.rough > 0.02 {
                            let c = (d + (h - ns) * (1.0 - 1.0 / m.ior.max(1.05))).norm();
                            if c.dot(-ng) > 1e-4 { c } else { d }
                        } else {
                            d
                        };
                        (cand, true)
                    };
                    let nl_abs = ndir.dot(ns).abs().max(1e-4);
                    let g1_l = smith_g1_aniso(v3(ndir.dot(t1), ndir.dot(t2), nl_abs), alpha, alpha);
                    thr = thr * g1_l;
                    if refracted {
                        thr = thr.mulv(m.base);
                        o = pt - ng * self.eps;
                    } else {
                        o = pt + ng * self.eps;
                    }
                    d = ndir;
                } else {
                    let eta = if front { m.ior } else { 1.0 / m.ior };
                    let f = fresnel_dielectric(vh, eta);
                    let (ndir, refracted) = if rng.f() < f {
                        (d - h * (2.0 * d.dot(h)), false)
                    } else {
                        let r = 1.0 / eta;
                        let c = -d.dot(h);
                        let k = 1.0 - r * r * (1.0 - c * c);
                        if k < 0.0 {
                            (d - h * (2.0 * d.dot(h)), false)
                        } else {
                            ((d * r + h * (r * c - k.sqrt())).norm(), true)
                        }
                    };
                    let nl_abs = ndir.dot(ns).abs().max(1e-4);
                    let g1_l = smith_g1_aniso(v3(ndir.dot(t1), ndir.dot(t2), nl_abs), alpha, alpha);
                    thr = thr * g1_l;

                    if refracted {
                        if front {
                            // Tint once on entry (matches glTF KHR_materials_transmission).
                            thr = thr.mulv(m.base);
                            medium_sigma = if m.attenuation_dist > 0.0 {
                                -m.attenuation_color.clamp(1e-4, 1.0).ln() / m.attenuation_dist
                            } else {
                                V3::ZERO
                            };
                        } else {
                            medium_sigma = V3::ZERO;
                        }
                        inside_trans = front;
                        o = pt - ng * self.eps;
                    } else {
                        inside_trans = !front;
                        o = pt + ng * self.eps;
                    }
                    d = ndir;
                }
                // Transmissive branch does not run direct-light NEE, so skip MIS on next hit.
                specular = true;
                last_pdf = 1e6;
            } else {
                if v.dot(ns) <= 1e-4 {
                    if v.dot(ng) <= 0.0 { break; }
                    ns = (ns + v * (1e-3 - v.dot(ns))).norm();
                    let to = t1 - ns * ns.dot(t1);
                    if to.dot(to) > 1e-6 {
                        t1 = to.norm();
                        t2 = ns.cross(t1);
                    } else {
                        let (b1, b2) = basis(ns);
                        t1 = b1;
                        t2 = b2;
                    }
                }
                let (p0, p1, p2) = match inst_opt {
                    Some(inst) => (
                        xform_point_col4(&inst.m4, geom.p0),
                        xform_point_col4(&inst.m4, geom.p0 + geom.e1),
                        xform_point_col4(&inst.m4, geom.p0 + geom.e2),
                    ),
                    None => (geom.p0, geom.p0 + geom.e1, geom.p0 + geom.e2),
                };
                let n_world_tri = |n_loc: V3| -> V3 {
                    if n_loc.dot(n_loc) > 1e-8 {
                        match inst_opt {
                            Some(inst) => xform_normal_m3(&inst.normal_m3, n_loc),
                            None => n_loc.norm(),
                        }
                    } else {
                        ng
                    }
                };
                let n0_b = n_world_tri(attr.n0);
                let n1_b = n_world_tri(attr.n1);
                let n2_b = n_world_tri(attr.n2);
                let n0_w = if n0_b.dot(ng) < 0.0 { -n0_b } else { n0_b };
                let n1_w = if n1_b.dot(ng) < 0.0 { -n1_b } else { n1_b };
                let n2_w = if n2_b.dot(ng) < 0.0 { -n2_b } else { n2_b };
                let term_off = eval_shadow_terminator_offset(pt, ng, p0, p1, p2, n0_w, n1_w, n2_w, w0, hit.u, hit.v, 0.5);
                let pt_term = pt + term_off;

                let p_sss = (m.subsurface * (1.0 - m.metal)).clamp(0.0, 1.0);
                let use_walk_sss = p_sss > 0.0 && m.trans <= 0.001 && p.max_bounces >= 2 && (bounce + 1) < p.max_bounces;
                let walk_sss_prob = if use_walk_sss { p_sss } else { 0.0 };
                let mut m_entry = m;
                if walk_sss_prob > 0.0 {
                    m_entry.ao_factor = m.ao_factor * (1.0 - walk_sss_prob);
                    m_entry.subsurface = 0.0;
                }
                let mut sh = Shade::new(&m_entry, ns, t1, t2, n_cc, v);
                sh.walk_sss_prob = walk_sss_prob;
                let indirect_clamp = if p.clamp > 0.0 { (p.clamp * 0.25).max(3.0) } else { f32::INFINITY };
                let direct_contrib = thr.mulv(self.direct_with_term_pt(pt, pt_term, ng, &sh, v, rng));
                rad = rad + if bounce >= 1 && indirect_clamp.is_finite() {
                    direct_contrib.min(V3::splat(indirect_clamp))
                } else {
                    direct_contrib
                };

                let r_lobe = rng.f();
                let (u1, u2) = rng.f2();
                if r_lobe < sh.p_cc {
                    let vl = sh.to_local_cc(v);
                    let hl = sample_vndf_aniso(vl, sh.alpha_cc, sh.alpha_cc, u1, u2);
                    let h = sh.t1_cc * hl.x + sh.t2_cc * hl.y + sh.n_cc * hl.z;
                    let l = d - h * (2.0 * d.dot(h));
                    let nl = ns.dot(l);
                    let nl_cc = sh.n_cc.dot(l);
                    if nl <= 0.0 || nl_cc <= 0.0 { break; }
                    let fc = sh.clearcoat * schlick_scalar(0.04, v.dot(h).max(0.0));
                    let w = V3::splat(fc * smith_g1_aniso(sh.to_local_cc(l), sh.alpha_cc, sh.alpha_cc) / sh.p_cc);
                    specular = sh.alpha_cc < 0.01;
                    last_pdf = sh.pdf(l, v);
                    thr = thr.mulv(w);
                    o = pt + ng * self.eps;
                    d = l;
                } else if sh.ps > 1e-5 && r_lobe < sh.p_cc + sh.ps {
                    let vl = sh.to_local(v);
                    let hl = sample_vndf_aniso(vl, sh.ax, sh.ay, u1, u2);
                    let h = t1 * hl.x + t2 * hl.y + ns * hl.z;
                    let l = d - h * (2.0 * d.dot(h));
                    let nl = ns.dot(l);
                    if nl <= 0.0 { break; }
                    let vh = v.dot(h).max(0.0);
                    let mut f = schlick(sh.f0, vh);
                    if sh.iridescence > 0.0 {
                        let irid = eval_iridescence(vh, sh.iridescence_ior, sh.iridescence_thickness);
                        f = f.lerp(irid.max(f), sh.iridescence);
                    }
                    let coat_atten = 1.0 - sh.clearcoat * schlick_scalar(0.04, ns.dot(v));
                    let w = f.mulv(sh.ms_comp) * (coat_atten * smith_g1_aniso(sh.to_local(l), sh.ax, sh.ay) / sh.ps);
                    specular = sh.ax.max(sh.ay) < 0.01;
                    last_pdf = sh.pdf(l, v);
                    thr = thr.mulv(w);
                    o = if specular { pt + ng * self.eps } else { pt_term + ng * self.eps };
                    d = l;
                } else {
                    let kd = V3::ONE - schlick(sh.f0, ns.dot(v));
                    let coat_atten = 1.0 - sh.clearcoat * schlick_scalar(0.04, ns.dot(v));
                    let p_diff = (1.0 - sh.ps - sh.p_cc).max(1e-4);
                    let take_sss = use_walk_sss && rng.f() < p_sss;
                    if take_sss {
                        let mut sss_in_w = kd * ((1.0 - sh.metal) * m.ao_factor);
                        if sh.sheen > 0.0 {
                            let sheen_atten = 1.0 - (sh.sheen * sh.sheen_color.maxc() * 0.45).clamp(0.0, 0.9);
                            sss_in_w = sss_in_w * sheen_atten;
                        }
                        thr = thr.mulv(sss_in_w * (coat_atten / p_diff));
                        let max_walk_steps = if p.max_bounces < 3 { 16 } else { 24 };
                        let eff_entry_mat = match inst_opt {
                            Some(inst) if inst.mat_override >= 0 => inst.mat_override as u32,
                            _ => attr.mat,
                        };
                        if let Some(exit) = self.random_walk_sss(
                            pt, ng, ns, hit.inst_idx, eff_entry_mat, m.base, m.sss_radius, m.sss_scale, m.sss_anisotropy, max_walk_steps, rng,
                        ) {
                            thr = thr.mulv(exit.throughput);
                            let (t1_ex, t2_ex) = basis(exit.ns);
                            let m_ex = Material {
                                base: V3::ONE,
                                metal: 0.0,
                                rough: 1.0,
                                ior: 1.0,
                                specular_intensity: 0.0,
                                clearcoat: 0.0,
                                sheen: 0.0,
                                subsurface: 0.0,
                                iridescence: 0.0,
                                ao_factor: 1.0,
                                ..Material::default()
                            };
                            let sh_ex = Shade::new(&m_ex, exit.ns, t1_ex, t2_ex, exit.ns, exit.ns);
                            let exit_contrib = thr.mulv(self.direct_with_term_pt(exit.pt, exit.pt_term, exit.ng, &sh_ex, exit.ns, rng));
                            rad = rad + if bounce >= 1 && indirect_clamp.is_finite() {
                                exit_contrib.min(V3::splat(indirect_clamp))
                            } else {
                                exit_contrib
                            };
                            let (eu1, eu2) = rng.f2();
                            let er = eu1.sqrt();
                            let ephi = 2.0 * PI * eu2;
                            let ndir = (t1_ex * (er * ephi.cos()) + t2_ex * (er * ephi.sin()) + exit.ns * (1.0 - eu1).max(0.0).sqrt()).norm();
                            last_pdf = exit.ns.dot(ndir).max(0.0) / PI;
                            specular = false;
                            o = exit.pt_term + exit.ng * self.eps;
                            d = ndir;
                        } else {
                            break;
                        }
                    } else {
                        let r = u1.sqrt();
                        let phi = 2.0 * PI * u2;
                        let ndir = (t1 * (r * phi.cos()) + t2 * (r * phi.sin()) + ns * (1.0 - u1).max(0.0).sqrt()).norm();
                        let sss_front = 1.0 - sh.subsurface.clamp(0.0, 1.0) * (1.0 / 6.0);
                        let p_not_sss = (1.0 - walk_sss_prob).max(1e-4);
                        let mut diff_w = sh.base.mulv(kd) * ((1.0 - sh.metal) * sh.ao * sss_front);
                        if sh.sheen > 0.0 {
                            let sheen_atten = 1.0 - (sh.sheen * sh.sheen_color.maxc() * 0.45).clamp(0.0, 0.9);
                            let h = (ndir + v).norm();
                            let nh = ns.dot(h).max(0.0);
                            let nl = ns.dot(ndir).max(1e-4);
                            let nv = ns.dot(v).max(1e-4);
                            let s_val = charlie_d(nh, sh.sheen_rough) / (4.0 * (nl + nv - nl * nv).max(0.1));
                            diff_w = diff_w * sheen_atten + sh.sheen_color * (sh.sheen * s_val * PI);
                        }
                        let w = diff_w * (coat_atten / (p_diff * p_not_sss));
                        specular = false;
                        last_pdf = sh.pdf(ndir, v);
                        thr = thr.mulv(w);
                        o = pt_term + ng * self.eps;
                        d = ndir;
                    }
                }
            }
            bounce += 1;
            if !thr.is_finite() { thr = V3::ZERO; }
            if bounce >= 3 {
                let q = thr.maxc().clamp(0.05, 1.0);
                if rng.f() > q { break; }
                thr = thr / q;
            }
            if thr.maxc() <= 0.0 { break; }
        }
        Sample { rad, alpha, albedo, normal, rough: primary_rough }
    }

    /// Accumulates `spp` samples (sums, not means) for rows `y0..y1`.
    /// Includes conservative root-AABB frustum cull for pure sky/background pixels (O(1)),
    /// early-exit after 4 miss samples, and variance-based adaptive sampling starting at 4 spp.
    pub fn render_rows(&self, accum: &mut [f32], aov: &mut [f32], w: usize, h: usize, y0: usize, y1: usize, base: usize, p: &RenderParams) {
        let cam = &self.cam;
        let adaptive = p.adaptive_threshold > 0.0 && p.spp >= 8;
        let min_spp = 8u32.min(p.spp);
        let can_sky_cull = cam.aperture <= 0.0 && cam.shutter <= 1e-4 && self.vol.density <= 0.0;
        let can_sky_early_exit = can_sky_cull && p.spp >= 4;
        let sky_exit_n = if p.spp <= 4 { 3u32 } else { 4u32 };

        // Conservative padded scene AABB for O(1) sky-pixel rejection (zero edge aliasing)
        let (b_lo, b_hi) = self.scene_bounds();
        let has_bvh = (!self.bvh.nodes4.is_empty() || self.cpu_tlas.as_ref().map_or(false, |t| !t.nodes.is_empty())) && b_lo.x <= b_hi.x;
        let (p_lo, p_hi) = if can_sky_cull && has_bvh {
            let d_lo = (b_lo - cam.origin).len();
            let d_hi = (b_hi - cam.origin).len();
            let max_d = d_lo.max(d_hi).max(1.0);
            let px_step = cam.right.len() * (2.0 / w.max(1) as f32) + cam.up.len() * (2.0 / h.max(1) as f32);
            let pad = if cam.ortho { px_step * 1.5 + 1e-3 } else { px_step * max_d * 1.5 + 1e-3 };
            (b_lo - V3::splat(pad), b_hi + V3::splat(pad))
        } else {
            (V3::ZERO, V3::ZERO)
        };
        let spp_f = p.spp as f32;

        for y in y0..y1.min(h) {
            let cy = 1.0 - (y as f32 + 0.5) / h as f32 * 2.0;
            for x in 0..w {
                let idx = (y - base) * w + x;

                // O(1) conservative sky cull: skip 1-ray shortcut for HDRI sky so sub-pixel edges stay anti-aliased.
                if can_sky_cull && has_bvh && (self.bg_mode != 0 || !self.env.has_image()) {
                    let cx = (x as f32 + 0.5) / w as f32 * 2.0 - 1.0;
                    let (c_org, c_dir) = if cam.ortho {
                        (cam.origin + cam.right * cx + cam.up * cy, cam.fwd)
                    } else {
                        (cam.origin, (cam.fwd + cam.right * cx + cam.up * cy).norm())
                    };
                    let inv_d = v3(1.0 / c_dir.x, 1.0 / c_dir.y, 1.0 / c_dir.z);
                    let tx0 = (p_lo.x - c_org.x) * inv_d.x;
                    let tx1 = (p_hi.x - c_org.x) * inv_d.x;
                    let ty0 = (p_lo.y - c_org.y) * inv_d.y;
                    let ty1 = (p_hi.y - c_org.y) * inv_d.y;
                    let tz0 = (p_lo.z - c_org.z) * inv_d.z;
                    let tz1 = (p_hi.z - c_org.z) * inv_d.z;
                    let tmin = tx0.min(tx1).max(ty0.min(ty1)).max(tz0.min(tz1)).max(0.0);
                    let tmax = tx0.max(tx1).min(ty0.max(ty1)).min(tz0.max(tz1));
                    if tmin > tmax {
                        let (rad, alpha) = match self.bg_mode {
                            1 => (self.bg, 1.0f32),
                            2 => (V3::ZERO, 0.0f32),
                            _ => (self.env.eval(c_dir), 1.0f32),
                        };
                        let lum = rad.lum();
                        accum[idx * 4] += rad.x * spp_f;
                        accum[idx * 4 + 1] += rad.y * spp_f;
                        accum[idx * 4 + 2] += rad.z * spp_f;
                        accum[idx * 4 + 3] += alpha * spp_f;
                        aov[idx * AOV_STRIDE + 6] += lum * lum * spp_f;
                        continue;
                    }
                }

                let mut sum_rgb = V3::ZERO;
                let mut sum_a = 0.0f32;
                let mut sum_alb = V3::ZERO;
                let mut sum_nrm = V3::ZERO;
                let mut sum_l = 0.0f32;
                let mut sum_l2 = 0.0f32;
                let mut sum_rough = 0.0f32;
                let mut taken = 0u32;
                let mut any_hit = false;

                for s_i in 0..p.spp {
                    let sample_idx = p.sample_offset.wrapping_add(s_i);
                    let mut rng = Sampler::new(x as u32, y as u32, sample_idx, p.seed);
                    let (jx, jy) = rng.f2();
                    let sx = (x as f32 + jx) / w as f32 * 2.0 - 1.0;
                    let sy = 1.0 - (y as f32 + jy) / h as f32 * 2.0;

                    // Blender-style physical camera shutter motion blur between current and previous frame
                    let (c_origin, c_fwd, c_right, c_up) = if cam.shutter > 1e-4 {
                        if let Some(pcam) = self.prev_cam {
                            let tm = rng.f() * cam.shutter.clamp(0.0, 1.0);
                            (
                                cam.origin.lerp(pcam.origin, tm),
                                cam.fwd.lerp(pcam.fwd, tm).norm(),
                                cam.right.lerp(pcam.right, tm),
                                cam.up.lerp(pcam.up, tm),
                            )
                        } else {
                            (cam.origin, cam.fwd, cam.right, cam.up)
                        }
                    } else {
                        (cam.origin, cam.fwd, cam.right, cam.up)
                    };

                    let (mut org, mut dir) = if cam.ortho {
                        (c_origin + c_right * sx + c_up * sy, c_fwd)
                    } else {
                        (c_origin, (c_fwd + c_right * sx + c_up * sy).norm())
                    };
                    if cam.aperture > 0.0 {
                        let focus_pt = org + dir * (cam.focus / dir.dot(c_fwd).max(1e-4));
                        let (lu1, lu2) = rng.f2();
                        let r = cam.aperture * lu1.sqrt();
                        let a = 2.0 * PI * lu2;
                        org = org + c_right.norm() * (r * a.cos()) + c_up.norm() * (r * a.sin());
                        dir = (focus_pt - org).norm();
                    }

                    let mut s = self.trace(org, dir, &mut rng, p);
                    if !s.rad.is_finite() { s.rad = V3::ZERO; }
                    if !s.albedo.is_finite() { s.albedo = V3::ZERO; }
                    if !s.normal.is_finite() { s.normal = V3::ZERO; }
                    if !s.alpha.is_finite() { s.alpha = 1.0; }
                    let l = s.rad.maxc();
                    if l > p.clamp { s.rad = s.rad * (p.clamp / l); }

                    if s.normal.dot(s.normal) > 1e-6 || s.albedo.dot(s.albedo) > 1e-6 {
                        any_hit = true;
                    }

                    let lum = s.rad.lum();
                    sum_rgb = sum_rgb + s.rad;
                    sum_a += s.alpha;
                    sum_alb = sum_alb + s.albedo;
                    sum_nrm = sum_nrm + s.normal;
                    sum_l += lum;
                    sum_l2 += lum * lum;
                    sum_rough += s.rough;
                    taken += 1;

                    // Pure background/sky pixel: 3-4 stratified Sobol samples all missed geometry -> early exit!
                    if can_sky_early_exit && taken == sky_exit_n && !any_hit {
                        break;
                    }

                    if adaptive && taken >= min_spp && (taken & 3) == 0 && taken < p.spp {
                        let n = taken as f32;
                        let mean_l = sum_l / n;
                        let var_l = (sum_l2 / n - mean_l * mean_l).max(0.0);
                        let rel_err = (var_l / n).sqrt() / (mean_l + 0.05);
                        if rel_err < p.adaptive_threshold {
                            break;
                        }
                    }
                }

                // Scale partial adaptive sum to represent `p.spp` samples consistently across passes.
                let scale = if taken < p.spp { p.spp as f32 / taken as f32 } else { 1.0 };
                accum[idx * 4] += sum_rgb.x * scale;
                accum[idx * 4 + 1] += sum_rgb.y * scale;
                accum[idx * 4 + 2] += sum_rgb.z * scale;
                accum[idx * 4 + 3] += sum_a * scale;

                let ab = idx * AOV_STRIDE;
                aov[ab] += sum_alb.x * scale;
                aov[ab + 1] += sum_alb.y * scale;
                aov[ab + 2] += sum_alb.z * scale;
                aov[ab + 3] += sum_nrm.x * scale;
                aov[ab + 4] += sum_nrm.y * scale;
                aov[ab + 5] += sum_nrm.z * scale;
                aov[ab + 6] += sum_l2 * scale;
                aov[ab + 7] += sum_rough * scale;
            }
        }
    }
}

// ───────────────────────────── C ABI (WASM) ─────────────────────────────

static mut SCENE: Option<Scene> = None;

#[allow(static_mut_refs)]
fn scene() -> Option<&'static mut Scene> {
    unsafe { SCENE.as_mut() }
}

#[no_mangle]
pub extern "C" fn rk_alloc(size: usize) -> *mut u8 {
    if size == 0 { return std::ptr::null_mut(); }
    unsafe { alloc_zeroed(Layout::from_size_align(size, 16).unwrap()) }
}

#[no_mangle]
pub extern "C" fn rk_free(ptr: *mut u8, size: usize) {
    if ptr.is_null() || size == 0 { return; }
    unsafe { dealloc(ptr, Layout::from_size_align(size, 16).unwrap()) }
}

unsafe fn f32s<'a>(p: *const f32, n: usize) -> &'a [f32] {
    if p.is_null() || n == 0 { &[] } else { std::slice::from_raw_parts(p, n) }
}
unsafe fn f32s_mut<'a>(p: *mut f32, n: usize) -> &'a mut [f32] {
    std::slice::from_raw_parts_mut(p, n)
}

fn v3_at(s: &[f32], i: usize) -> V3 {
    v3(s[i], s[i + 1], s[i + 2])
}

/// Computes tangent + handedness sign from triangle edges & UVs.
pub fn compute_tangent(e1: V3, e2: V3, uv0: [f32; 2], uv1: [f32; 2], uv2: [f32; 2], n: V3) -> (V3, f32) {
    let du1 = uv1[0] - uv0[0];
    let dv1 = uv1[1] - uv0[1];
    let du2 = uv2[0] - uv0[0];
    let dv2 = uv2[1] - uv0[1];
    let det = du1 * dv2 - du2 * dv1;
    if det.abs() < 1e-8 {
        return (V3::ZERO, 1.0);
    }
    let inv = 1.0 / det;
    let t = (e1 * dv2 - e2 * dv1) * inv;
    let b = (e2 * du1 - e1 * du2) * inv;
    let t_norm = t.norm();
    let sign = if n.cross(t_norm).dot(b) < 0.0 { -1.0 } else { 1.0 };
    (t_norm, sign)
}

pub fn build_tris_and_attrs(pos: &[f32], nrm: &[f32], uvs: &[f32], ids: &[u32], ntri: usize) -> (Vec<TriGeom>, Vec<TriAttr>) {
    let mut tris = Vec::with_capacity(ntri);
    let mut attrs = Vec::with_capacity(ntri);
    let has_n = nrm.len() >= ntri * 9;
    let has_uv = uvs.len() >= ntri * 6;
    for t in 0..ntri {
        let b = t * 9;
        let (p0, p1, p2) = (v3_at(pos, b), v3_at(pos, b + 3), v3_at(pos, b + 6));
        let e1 = p1 - p0;
        let e2 = p2 - p0;
        let ng = e1.cross(e2);
        let area = 0.5 * ng.len();
        let ng_n = if area > 1e-12 { ng / (2.0 * area) } else { v3(0.0, 1.0, 0.0) };
        let z = V3::ZERO;
        let uv0 = if has_uv { [uvs[t * 6], uvs[t * 6 + 1]] } else { [0.0, 0.0] };
        let uv1 = if has_uv { [uvs[t * 6 + 2], uvs[t * 6 + 3]] } else { [0.0, 0.0] };
        let uv2 = if has_uv { [uvs[t * 6 + 4], uvs[t * 6 + 5]] } else { [0.0, 0.0] };
        let (tangent, b_sign) = if has_uv {
            compute_tangent(e1, e2, uv0, uv1, uv2, ng_n)
        } else {
            (V3::ZERO, 1.0)
        };
        tris.push(TriGeom { p0, e1, e2 });
        attrs.push(TriAttr {
            n0: if has_n { v3_at(nrm, b) } else { z },
            n1: if has_n { v3_at(nrm, b + 3) } else { z },
            n2: if has_n { v3_at(nrm, b + 6) } else { z },
            uv0, uv1, uv2,
            tangent,
            b_sign,
            mat: ids.get(t).copied().unwrap_or(0),
            area,
        });
    }
    (tris, attrs)
}

pub fn parse_materials(ms: &[f32], nmat: usize) -> Vec<Material> {
    (0..nmat).map(|i| {
        let b = i * MAT_STRIDE;
        let trans = ms[b + 8];
        let subsurface = ms[b + 29].clamp(0.0, 1.0);
        let use_sss_slots = subsurface > 0.0 && trans <= 0.001;
        let sss_radius = if use_sss_slots {
            let r = v3_at(ms, b + 23);
            v3(
                if r.x > 0.0 { r.x.max(0.005) } else { 1.0 },
                if r.y > 0.0 { r.y.max(0.005) } else { 0.35 },
                if r.z > 0.0 { r.z.max(0.005) } else { 0.2 },
            )
        } else {
            v3(1.0, 0.35, 0.2)
        };
        let sss_scale = if use_sss_slots && ms[b + 26] > 0.0 {
            ms[b + 26].max(1e-4)
        } else {
            0.05
        };
        let sss_anisotropy = if use_sss_slots {
            ms[b + 39].clamp(-0.85, 0.85)
        } else {
            0.0
        };
        let thin_walled = !use_sss_slots && trans > 0.001 && ms[b + 39] < -0.5;
        Material {
            base: v3_at(ms, b),
            metal: ms[b + 3],
            rough: ms[b + 4],
            emit: v3_at(ms, b + 5),
            trans,
            ior: ms[b + 9].max(1.0),
            opacity: ms[b + 10],
            base_tex: ms[b + 11] as i32,
            normal_tex: ms[b + 12] as i32,
            rough_tex: ms[b + 13] as i32,
            metal_tex: ms[b + 14] as i32,
            emit_tex: ms[b + 15] as i32,
            clearcoat: ms[b + 16],
            clearcoat_rough: ms[b + 17],
            sheen: ms[b + 18],
            sheen_rough: ms[b + 19],
            sheen_color: v3_at(ms, b + 20),
            attenuation_color: v3_at(ms, b + 23),
            attenuation_dist: ms[b + 26],
            normal_scale: if ms[b + 27].is_finite() { ms[b + 27] } else { 1.0 },
            normal_scale_y: if ms[b + 30].is_finite() { ms[b + 30] } else { 1.0 },
            anisotropy: ms[b + 28],
            subsurface,
            sss_radius,
            sss_scale,
            sss_anisotropy,
            uv_repeat: [1.0, 1.0],
            alpha_cutoff: ms[b + 31].clamp(0.0, 1.0),
            specular_intensity: ms[b + 32],
            specular_color: v3_at(ms, b + 33),
            iridescence: ms[b + 36],
            iridescence_ior: if ms[b + 37] >= 1.0 { ms[b + 37] } else { 1.3 },
            iridescence_thickness: if ms[b + 38] > 0.0 { ms[b + 38] } else { 400.0 },
            thickness: if use_sss_slots || thin_walled { 0.0 } else { ms[b + 39].max(0.0) },
            ao_tex: ms[b + 40] as i32,
            ao_intensity: ms[b + 41],
            ao_factor: 1.0,
            trans_tex: ms[b + 42] as i32,
            clearcoat_tex: ms[b + 43] as i32,
            alpha_tex: ms[b + 44] as i32,
            spec_tex: ms[b + 45] as i32,
            clearcoat_rough_tex: ms[b + 46] as i32,
            clearcoat_normal_tex: ms[b + 47] as i32,
            light_tex: ms[b + 48] as i32,
            light_intensity: if ms[b + 49] >= 0.0 { ms[b + 49] } else { 1.0 },
            sheen_color_tex: ms[b + 50] as i32,
            sheen_rough_tex: ms[b + 51] as i32,
            irid_tex: ms[b + 52] as i32,
            thickness_tex: ms[b + 53] as i32,
            spec_color_tex: ms[b + 54] as i32,
            irid_thick_tex: ms[b + 55] as i32,
            thin_walled,
        }
    }).collect()
}

pub fn parse_lights(ls: &[f32], nlight: usize) -> Vec<Light> {
    (0..nlight).map(|i| {
        let b = i * LIGHT_STRIDE;
        Light {
            kind: ls[b] as u32,
            pos: v3_at(ls, b + 1),
            color: v3_at(ls, b + 4),
            dir: v3_at(ls, b + 7),
            radius: ls[b + 10],
            param0: ls[b + 11],
            param1: ls[b + 12],
            area_u: v3_at(ls, b + 13),
        }
    }).collect()
}

/// pos/nrm: f32[ntri*9]; uvs: f32[ntri*6] (nullable); mat_ids: u32[ntri];
/// mats: f32[nmat*32]; lights: f32[nlight*16].
/// Returns BVH node count, or 0 on invalid input.
#[no_mangle]
pub unsafe extern "C" fn rk_scene_load(
    pos: *const f32,
    nrm: *const f32,
    uvs: *const f32,
    mat_ids: *const u32,
    ntri: usize,
    mats: *const f32,
    nmat: usize,
    lights: *const f32,
    nlight: usize,
) -> usize {
    if ntri == 0 || pos.is_null() { return 0; }
    let pos_s = f32s(pos, ntri * 9);
    let nrm_s = f32s(nrm, ntri * 9);
    let uv_s = f32s(uvs, ntri * 6);
    let ids: &[u32] = if mat_ids.is_null() { &[] } else { std::slice::from_raw_parts(mat_ids, ntri) };
    let (tris, attrs) = build_tris_and_attrs(pos_s, nrm_s, uv_s, ids, ntri);

    let ms = f32s(mats, nmat * MAT_STRIDE);
    let materials = parse_materials(ms, nmat);

    let ls = f32s(lights, nlight * LIGHT_STRIDE);
    let light_v = parse_lights(ls, nlight);

    let sc = Scene::new(tris, attrs, materials, light_v);
    let n = sc.bvh.nodes.len();
    SCENE = Some(sc);
    n
}

/// Fast BVH refit + lights update when topology & materials/textures didn't change (e.g. animation frames).
#[no_mangle]
pub unsafe extern "C" fn rk_refit(pos: *const f32, nrm: *const f32, ntri: usize, lights: *const f32, nlight: usize) -> i32 {
    let Some(sc) = scene() else { return -1 };
    if ntri != sc.bvh.tris.len() || pos.is_null() { return -2; }
    sc.refit(f32s(pos, ntri * 9), f32s(nrm, ntri * 9));
    if !lights.is_null() || nlight == 0 {
        let ls = f32s(lights, nlight * LIGHT_STRIDE);
        sc.lights = (0..nlight).map(|i| {
            let b = i * LIGHT_STRIDE;
            Light {
                kind: ls[b] as u32,
                pos: v3_at(ls, b + 1),
                color: v3_at(ls, b + 4),
                dir: v3_at(ls, b + 7),
                radius: ls[b + 10],
                param0: ls[b + 11],
                param1: ls[b + 12],
                area_u: v3_at(ls, b + 13),
            }
        }).collect();
    }
    0
}

/// Fast CPU refit for hybrid world + CpuTlas scenes without rebuilding BLASes or wiping textures/temporal state.
#[no_mangle]
pub unsafe extern "C" fn rk_cpu_tlas_refit(
    pos: *const f32,
    nrm: *const f32,
    ntri: usize,
    inst_mats: *const f32,
    n_inst: usize,
    lights: *const f32,
    nlight: usize,
) -> i32 {
    let Some(sc) = scene() else { return -1 };
    if ntri != sc.bvh.tris.len() {
        return -2;
    }
    if ntri > 0 {
        if pos.is_null() {
            return -2;
        }
        sc.refit(f32s(pos, ntri * 9), f32s(nrm, ntri * 9));
    } else {
        sc.prev_cam = Some(sc.cam);
    }
    if n_inst > 0 {
        let Some(tlas) = sc.cpu_tlas.as_mut() else { return -3; };
        if inst_mats.is_null() || n_inst != tlas.instances.len() {
            return -3;
        }
        tlas.update_matrices(f32s(inst_mats, n_inst * 16));
        let (lo, hi) = sc.scene_bounds();
        sc.eps = ((hi - lo).len() * 2e-6).max(1e-5);
        sc.rebuild_emissive_table();
    }
    if !lights.is_null() || nlight == 0 {
        let ls = f32s(lights, nlight * LIGHT_STRIDE);
        sc.lights = parse_lights(ls, nlight);
    }
    0
}

/// Let the bridge write pixels directly into the scene. This pointer is
/// borrowed and must never be freed with rk_free. Commit before rendering.
#[no_mangle]
pub extern "C" fn rk_texture_buffer(len: usize) -> *mut u8 {
    let Some(sc) = scene() else { return std::ptr::null_mut() };
    let data = &mut sc.textures.data;
    data.clear();
    if len == 0 || data.try_reserve_exact(len).is_err() {
        return std::ptr::null_mut();
    }
    data.resize(len, 0);
    data.as_mut_ptr()
}

/// Upload packed RGBA8 texture atlas + metadata (`[offset, w, h, flags, e0, e1, e3, e4, e6, e7]` * ntex).
#[no_mangle]
pub unsafe extern "C" fn rk_set_textures(data: *const u8, data_len: usize, metas: *const u32, ntex: usize) -> i32 {
    let Some(sc) = scene() else { return -1 };
    if ntex == 0 || data.is_null() || metas.is_null() {
        sc.textures.set(&[], &[], 0);
        sc.rebuild_emissive_table();
        return 0;
    }
    let meta_s = std::slice::from_raw_parts(metas, ntex * tex::TEX_META_STRIDE);
    if data == sc.textures.data.as_ptr() {
        if data_len != sc.textures.data.len() { return -2; }
        sc.textures.set_metadata(meta_s, ntex);
    } else {
        sc.textures.set(std::slice::from_raw_parts(data, data_len), meta_s, ntex);
    }
    sc.rebuild_emissive_table();
    0
}

/// Optional UV1 (`TEXCOORD_1`) attribute buffer `f32[ntri * 6]` in original triangle order.
#[no_mangle]
pub unsafe extern "C" fn rk_set_uv1(uv1s: *const f32, ntri: usize) -> i32 {
    let Some(sc) = scene() else { return -1 };
    if uv1s.is_null() || ntri != sc.bvh.tris.len() {
        sc.uv1s.clear();
        return if uv1s.is_null() || ntri == 0 { 0 } else { -2 };
    }
    let s = f32s(uv1s, ntri * 6);
    sc.uv1s = sc.bvh.orig_idx.iter().map(|&orig| {
        let b = orig as usize * 6;
        if b + 5 < s.len() {
            [[s[b], s[b + 1]], [s[b + 2], s[b + 3]], [s[b + 4], s[b + 5]]]
        } else {
            [[0.0, 0.0]; 3]
        }
    }).collect();
    0
}

/// Optional per-triangle-vertex packed RGBA8 colors `u32[ntri * 3]` in original triangle order.
#[no_mangle]
pub unsafe extern "C" fn rk_set_vcols(vcols: *const u32, ntri: usize) -> i32 {
    let Some(sc) = scene() else { return -1 };
    if vcols.is_null() || ntri != sc.bvh.tris.len() {
        sc.vcols.clear();
        return if vcols.is_null() || ntri == 0 { 0 } else { -2 };
    }
    let s = std::slice::from_raw_parts(vcols, ntri * 3);
    sc.vcols = sc.bvh.orig_idx.iter().map(|&orig| {
        let b = orig as usize * 3;
        if b + 2 < s.len() {
            [s[b], s[b + 1], s[b + 2]]
        } else {
            [0xFFFF_FFFF; 3]
        }
    }).collect();
    0
}

/// params f32[16]: intensity, rotY, top.rgb, horizon.rgb, bottom.rgb, bg_mode, bg.rgb.
/// Optional equirect rgb f32[w*h*3] (row 0 = zenith).
#[no_mangle]
pub unsafe extern "C" fn rk_set_env(params: *const f32, rgb: *const f32, w: usize, h: usize) -> i32 {
    let Some(sc) = scene() else { return -1 };
    let p = f32s(params, 16);
    let mut env = Env::sky(p[0], v3_at(p, 2), v3_at(p, 5), v3_at(p, 8));
    env.rot = p[1];
    if !rgb.is_null() && w > 0 && h > 0 {
        env.set_image(f32s(rgb, w * h * 3), w, h);
    }
    sc.env = env;
    sc.bg_mode = p[11] as u32;
    sc.bg = v3_at(p, 12);
    0
}

/// Configure homogeneous volumetric fog (`density = 0` disables).
#[no_mangle]
pub unsafe extern "C" fn rk_set_volume(density: f32, anisotropy: f32, r: f32, g: f32, b: f32, max_dist: f32) -> i32 {
    let Some(sc) = scene() else { return -1 };
    sc.vol = Volume {
        density: density.max(0.0),
        anisotropy: anisotropy.clamp(-0.95, 0.95),
        color: v3(r, g, b).clamp(0.0, 1.0),
        max_dist: if max_dist > 0.0 { max_dist } else { 100.0 },
        ..Default::default()
    };
    0
}

/// Configure full heterogeneous/bounded volumetric fog from `f32[20]` matching VolumeUniforms `p0..p4`.
#[no_mangle]
pub unsafe extern "C" fn rk_set_volume_ext(params: *const f32) -> i32 {
    let Some(sc) = scene() else { return -1 };
    if params.is_null() {
        sc.vol = Volume::default();
        return 0;
    }
    let p = f32s(params, 20);
    let density = if p[0].is_finite() { p[0].max(0.0) } else { 0.0 };
    if density <= 0.0 {
        sc.vol = Volume::default();
        return 0;
    }
    let bmin = v3(p[12], p[13], p[14]);
    let bmax = v3(p[16], p[17], p[18]);
    let has_bounds = p[19] > 0.5 && bmin.is_finite() && bmax.is_finite() && bmax.x > bmin.x && bmax.y > bmin.y && bmax.z > bmin.z;
    sc.vol = Volume {
        density,
        anisotropy: p[1].clamp(-0.85, 0.85),
        max_dist: if p[2].is_finite() && p[2] > 0.0 { p[2].clamp(0.1, 1000.0) } else { 60.0 },
        height_falloff: if p[3].is_finite() { p[3].max(0.0) } else { 0.0 },
        color: v3(p[4], p[5], p[6]).clamp(0.0, 1.0),
        base_height: if p[7].is_finite() { p[7] } else { 0.0 },
        emission: v3(p[8].max(0.0), p[9].max(0.0), p[10].max(0.0)),
        noise_amount: p[11].clamp(0.0, 1.0),
        noise_scale: if p[15].is_finite() { p[15].clamp(0.01, 50.0) } else { 0.35 },
        has_bounds,
        bounds_min: bmin,
        bounds_max: bmax,
    };
    0
}

/// params f32[16]: origin3, fwd3, right3, up3, aperture, focus, ortho (>0.5), shutter (0..1).
#[no_mangle]
pub unsafe extern "C" fn rk_set_camera(params: *const f32) -> i32 {
    let Some(sc) = scene() else { return -1 };
    let p = f32s(params, 16);
    sc.cam = Camera {
        origin: v3_at(p, 0),
        fwd: v3_at(p, 3),
        right: v3_at(p, 6),
        up: v3_at(p, 9),
        aperture: p[12],
        focus: p[13].max(1e-3),
        ortho: p[14] > 0.5,
        shutter: p[15].clamp(0.0, 1.0),
    };
    0
}

/// accum: f32[(y1-y0)*w*4], aov: f32[(y1-y0)*w*8] — tile-relative sums, zero-initialised. Rows y0..y1.
#[no_mangle]
pub unsafe extern "C" fn rk_render_rows(
    accum: *mut f32,
    aov: *mut f32,
    w: usize,
    h: usize,
    y0: usize,
    y1: usize,
    spp: u32,
    seed: u32,
    max_bounces: u32,
    clamp: f32,
    adaptive_threshold: f32,
) -> i32 {
    rk_render_rows_offset(accum, aov, w, h, y0, y1, spp, seed, 0, max_bounces, clamp, adaptive_threshold)
}

/// Same as `rk_render_rows`, with explicit Sobol `sample_offset` for continuous progressive passes.
#[no_mangle]
pub unsafe extern "C" fn rk_render_rows_offset(
    accum: *mut f32,
    aov: *mut f32,
    w: usize,
    h: usize,
    y0: usize,
    y1: usize,
    spp: u32,
    seed: u32,
    sample_offset: u32,
    max_bounces: u32,
    clamp: f32,
    adaptive_threshold: f32,
) -> i32 {
    let Some(sc) = scene() else { return -1 };
    let p = RenderParams {
        spp,
        seed,
        sample_offset,
        max_bounces,
        clamp: if clamp > 0.0 { clamp } else { 1e9 },
        adaptive_threshold: adaptive_threshold.max(0.0),
    };
    let y1 = y1.min(h);
    if y1 <= y0 { return 0; }
    let rows = y1 - y0;
    sc.render_rows(f32s_mut(accum, rows * w * 4), f32s_mut(aov, rows * w * AOV_STRIDE), w, h, y0, y1, y0, &p);
    0
}

#[no_mangle]
pub unsafe extern "C" fn rk_denoise(accum: *const f32, aov: *const f32, out: *mut f32, w: usize, h: usize, spp: f32, passes: usize) {
    post::denoise(f32s(accum, w * h * 4), f32s(aov, w * h * AOV_STRIDE), f32s_mut(out, w * h * 4), w, h, spp, passes);
}

#[no_mangle]
pub unsafe extern "C" fn rk_temporal_reproject(
    cur_mean: *const f32,
    cur_aov: *const f32,
    prev_mean: *const f32,
    prev_aov: *const f32,
    out_mean: *mut f32,
    w: usize,
    h: usize,
    cur_spp: f32,
    prev_spp: f32,
    blend: f32,
) -> i32 {
    let Some(sc) = scene() else { return -1 };
    let n = w * h;
    sc.temporal_reproject(
        f32s(cur_mean, n * 4),
        f32s(cur_aov, n * AOV_STRIDE),
        f32s(prev_mean, n * 4),
        f32s(prev_aov, n * AOV_STRIDE),
        f32s_mut(out_mean, n * 4),
        w,
        h,
        cur_spp,
        prev_spp,
        blend,
    );
    0
}

#[no_mangle]
pub unsafe extern "C" fn rk_mean(accum: *const f32, out: *mut f32, n: usize, spp: f32) {
    post::mean(f32s(accum, n * 4), f32s_mut(out, n * 4), spp);
}

/// src: f32 rgba mean, out: u8 rgba. mode 0 linear, 1 ACES, 2 AgX, 3 Neutral.
#[no_mangle]
pub unsafe extern "C" fn rk_tonemap(src: *const f32, out: *mut u8, n: usize, exposure: f32, mode: u32) {
    post::tonemap(f32s(src, n * 4), std::slice::from_raw_parts_mut(out, n * 4), exposure, mode);
}

#[no_mangle]
pub extern "C" fn rk_reset_temporal() {
    if let Some(sc) = scene() {
        sc.prev_mean.clear();
        sc.prev_aov.clear();
        sc.prev_w = 0;
        sc.prev_h = 0;
        sc.prev_spp = 0.0;
    }
}

/// Fused zero-copy resolve inside WASM: denoise/mean -> persistent temporal reproject -> tonemap -> RGBA8.
/// Keeps prev_mean & prev_aov resident in WASM RAM across animation frames (eliminates ~74 MB/frame JS copies).
#[no_mangle]
pub unsafe extern "C" fn rk_resolve_frame(
    accum: *const f32,
    aov: *const f32,
    out_rgba: *mut u8,
    w: usize,
    h: usize,
    spp: f32,
    denoise_passes: usize,
    temporal_blend: f32,
    exposure: f32,
    tonemap_mode: u32,
) -> i32 {
    let Some(sc) = scene() else { return -1 };
    let n = w * h;
    if n == 0 || accum.is_null() || aov.is_null() || out_rgba.is_null() {
        return -2;
    }
    let acc_s = f32s(accum, n * 4);
    let aov_s = f32s(aov, n * AOV_STRIDE);
    let mut mean_buf = vec![0.0f32; n * 4];
    if denoise_passes > 0 {
        post::denoise(acc_s, aov_s, &mut mean_buf, w, h, spp, denoise_passes);
    } else {
        post::mean(acc_s, &mut mean_buf, spp);
    }

    let out_slice = std::slice::from_raw_parts_mut(out_rgba, n * 4);
    if temporal_blend > 0.0 {
        let has_prev = sc.prev_w == w && sc.prev_h == h && sc.prev_mean.len() == n * 4 && sc.prev_aov.len() == n * AOV_STRIDE;
        let final_mean = if has_prev {
            let mut reproj = vec![0.0f32; n * 4];
            sc.temporal_reproject(
                &mean_buf,
                aov_s,
                &sc.prev_mean,
                &sc.prev_aov,
                &mut reproj,
                w,
                h,
                spp,
                sc.prev_spp,
                temporal_blend,
            );
            reproj
        } else {
            mean_buf
        };
        post::tonemap(&final_mean, out_slice, exposure, tonemap_mode);
        sc.prev_mean = final_mean;
        sc.prev_aov.clear();
        sc.prev_aov.extend_from_slice(aov_s);
        sc.prev_w = w;
        sc.prev_h = h;
        sc.prev_spp = spp;
    } else {
        post::tonemap(&mean_buf, out_slice, exposure, tonemap_mode);
    }
    0
}

#[no_mangle]
pub unsafe extern "C" fn rk_bake_rows(
    tgt_pos: *const f32,
    tgt_nrm: *const f32,
    tgt_uv: *const f32,
    ntri: usize,
    width: usize,
    height: usize,
    y0: usize,
    y1: usize,
    out_rgba: *mut u8,
    out_cov: *mut u8,
    mode: u32,
    samples: u32,
    max_dist: f32,
    cage_offset: f32,
    bounds_lo: *const f32,
    bounds_hi: *const f32,
) -> i32 {
    let Some(sc) = scene() else { return -1 };
    let y1c = y1.min(height);
    if y1c <= y0 || ntri == 0 || width == 0 {
        return 0;
    }
    let rows = y1c - y0;
    let (bvh_lo, bvh_hi) = sc.bvh.bounds();
    let blo = if bounds_lo.is_null() { bvh_lo } else { v3_at(f32s(bounds_lo, 3), 0) };
    let bhi = if bounds_hi.is_null() { bvh_hi } else { v3_at(f32s(bounds_hi, 3), 0) };
    let nrm_s = if tgt_nrm.is_null() { &[] } else { f32s(tgt_nrm, ntri * 9) };
    bake::bake_rows(
        sc,
        f32s(tgt_pos, ntri * 9),
        nrm_s,
        f32s(tgt_uv, ntri * 6),
        ntri,
        width,
        height,
        y0,
        y1c,
        std::slice::from_raw_parts_mut(out_rgba, rows * width * 4),
        std::slice::from_raw_parts_mut(out_cov, rows * width),
        mode,
        samples,
        max_dist,
        cage_offset,
        blo,
        bhi,
    );
    0
}

#[no_mangle]
pub unsafe extern "C" fn rk_bake_dilate(rgba: *mut u8, cov: *mut u8, width: usize, height: usize, margin: usize) {
    let n = width * height;
    if rgba.is_null() || cov.is_null() || n == 0 { return; }
    bake::dilate_margin(
        std::slice::from_raw_parts_mut(rgba, n * 4),
        std::slice::from_raw_parts_mut(cov, n),
        width,
        height,
        margin,
    );
}

#[no_mangle]
pub unsafe extern "C" fn rk_paint_composite_layer(
    dst: *mut u8,
    src: *const u8,
    mask: *const u8,
    n_pixels: usize,
    opacity: f32,
    blend_mode: u32,
) -> i32 {
    if dst.is_null() || src.is_null() || n_pixels == 0 {
        return -1;
    }
    let Some(byte_len) = n_pixels.checked_mul(4) else {
        return -2;
    };
    let d_addr = dst as usize;
    let s_addr = src as usize;
    if d_addr < s_addr.saturating_add(byte_len) && s_addr < d_addr.saturating_add(byte_len) {
        return -3; // Reject overlapping dst/src aliasing UB
    }
    let dst_s = std::slice::from_raw_parts_mut(dst, byte_len);
    let src_s = std::slice::from_raw_parts(src, byte_len);
    let mask_opt = if mask.is_null() {
        None
    } else {
        Some(std::slice::from_raw_parts(mask, n_pixels))
    };
    paint_ops::composite_layer(dst_s, src_s, mask_opt, n_pixels, opacity, blend_mode)
}

#[no_mangle]
pub unsafe extern "C" fn rk_paint_stroke_capsule(
    dst: *mut u8,
    width: usize,
    height: usize,
    x0: f32,
    y0: f32,
    x1: f32,
    y1: f32,
    radius: f32,
    hardness: f32,
    rgba_packed: u32,
    opacity: f32,
    erase: u32,
) -> i32 {
    if dst.is_null() || width == 0 || height == 0 {
        return -1;
    }
    let Some(byte_len) = width.checked_mul(height).and_then(|n| n.checked_mul(4)) else {
        return -2;
    };
    let dst_s = std::slice::from_raw_parts_mut(dst, byte_len);
    let r = (rgba_packed & 0xFF) as u8;
    let g = ((rgba_packed >> 8) & 0xFF) as u8;
    let b = ((rgba_packed >> 16) & 0xFF) as u8;
    let a = ((rgba_packed >> 24) & 0xFF) as u8;
    paint_ops::stroke_capsule(dst_s, width, height, x0, y0, x1, y1, radius, hardness, r, g, b, a, opacity, erase != 0)
}

#[no_mangle]
pub unsafe extern "C" fn rk_paint_height_to_normal(
    height_rgba: *const u8,
    out_normal_rgba: *mut u8,
    width: usize,
    height: usize,
    strength: f32,
    invert_y: u32,
) -> i32 {
    if height_rgba.is_null() || out_normal_rgba.is_null() || width == 0 || height == 0 {
        return -1;
    }
    let Some(byte_len) = width.checked_mul(height).and_then(|n| n.checked_mul(4)) else {
        return -2;
    };
    let h_s = std::slice::from_raw_parts(height_rgba, byte_len);
    let n_s = std::slice::from_raw_parts_mut(out_normal_rgba, byte_len);
    paint_ops::height_to_normal(h_s, n_s, width, height, strength, invert_y != 0)
}

#[no_mangle]
pub unsafe extern "C" fn rk_eval_shader_grid(
    ops: *const u32,
    n_ops: usize,
    consts: *const f32,
    n_consts: usize,
    width: usize,
    height: usize,
    y0: usize,
    y1: usize,
    base_rgba: *mut u8,
    rough_rgba: *mut u8,
    metal_rgba: *mut u8,
    emit_f32: *mut f32,
    normal_rgba: *mut u8,
    meta_out: *mut u32,
) -> i32 {
    if ops.is_null()
        || n_ops < node_vm::INSTR_STRIDE
        || (n_ops % node_vm::INSTR_STRIDE) != 0
        || base_rgba.is_null()
        || rough_rgba.is_null()
        || metal_rgba.is_null()
        || emit_f32.is_null()
        || normal_rgba.is_null()
        || meta_out.is_null()
        || width == 0
        || height == 0
        || y0 >= height
        || y1 <= y0
    {
        return -1;
    }
    let y_end = y1.min(height);
    let rows = y_end - y0;
    let Some(n_pix) = rows.checked_mul(width) else {
        return -2;
    };
    let Some(n_bytes) = n_pix.checked_mul(4) else {
        return -2;
    };
    let Some(n_emit) = n_pix.checked_mul(3) else {
        return -2;
    };
    let prog = node_vm::ShaderProgram {
        ops: std::slice::from_raw_parts(ops, n_ops).to_vec(),
        consts: if consts.is_null() || n_consts == 0 {
            Vec::new()
        } else {
            std::slice::from_raw_parts(consts, n_consts).to_vec()
        },
    };
    let empty_tex = TexStore::default();
    let tex_ref = match scene() {
        Some(sc) => &sc.textures,
        None => &empty_tex,
    };
    let mut meta = [0u32; 4];
    let rc = node_vm::eval_shader_grid(
        &prog,
        width,
        height,
        y0,
        y_end,
        std::slice::from_raw_parts_mut(base_rgba, n_bytes),
        std::slice::from_raw_parts_mut(rough_rgba, n_bytes),
        std::slice::from_raw_parts_mut(metal_rgba, n_bytes),
        std::slice::from_raw_parts_mut(emit_f32, n_emit),
        std::slice::from_raw_parts_mut(normal_rgba, n_bytes),
        &mut meta,
        tex_ref,
    );
    if rc == 0 {
        std::slice::from_raw_parts_mut(meta_out, 4).copy_from_slice(&meta);
    }
    rc
}

#[no_mangle]
pub unsafe extern "C" fn rk_set_shader_graph(
    mat_idx: usize,
    ops: *const u32,
    n_ops: usize,
    consts: *const f32,
    n_consts: usize,
) -> i32 {
    let Some(sc) = scene() else { return -1 };
    if mat_idx >= sc.shader_progs.len() {
        sc.shader_progs.resize_with(mat_idx + 1, || None);
    }
    if ops.is_null() || n_ops < node_vm::INSTR_STRIDE {
        sc.shader_progs[mat_idx] = None;
        return 0;
    }
    let op_s = std::slice::from_raw_parts(ops, n_ops);
    let const_s = if consts.is_null() || n_consts == 0 { &[] } else { std::slice::from_raw_parts(consts, n_consts) };
    sc.shader_progs[mat_idx] = Some(node_vm::ShaderProgram {
        ops: op_s.to_vec(),
        consts: const_s.to_vec(),
    });
    0
}

/// Optional per-material 3x4 row-major inverse world transforms `f32[nmat * 12]`.
#[no_mangle]
pub unsafe extern "C" fn rk_set_mat_inv_worlds(ptr: *const f32, float_len: usize) -> i32 {
    let Some(sc) = scene() else { return -1 };
    if ptr.is_null() || float_len < 12 {
        sc.mat_inv_worlds.clear();
        return 0;
    }
    let count = float_len / 12;
    let s = f32s(ptr, count * 12);
    sc.mat_inv_worlds.clear();
    sc.mat_inv_worlds.reserve(count);
    for i in 0..count {
        let b = i * 12;
        let mut m = [0.0f32; 12];
        m.copy_from_slice(&s[b..b + 12]);
        sc.mat_inv_worlds.push(m);
    }
    0
}

#[no_mangle]
pub unsafe extern "C" fn rk_denoise_prep_rows(
    accum: *const f32, aov: *const f32,
    col_out: *mut f32, alb_out: *mut f32, nrm_out: *mut f32,
    w: usize, h: usize, y0: usize, y1: usize, spp: f32,
) {
    let n = w * h;
    post::denoise_prep_rows(
        f32s(accum, n * 4), f32s(aov, n * AOV_STRIDE),
        f32s_mut(col_out, n * 4), f32s_mut(alb_out, n * 4), f32s_mut(nrm_out, n * 4),
        w, h, y0, y1, spp,
    );
}

#[no_mangle]
pub unsafe extern "C" fn rk_denoise_variance_boost_rows(
    col_in: *const f32, nrm: *const f32, col_out: *mut f32,
    w: usize, h: usize, y0: usize, y1: usize,
) {
    let n = w * h;
    post::denoise_variance_boost_rows(
        f32s(col_in, n * 4), f32s(nrm, n * 4), f32s_mut(col_out, n * 4),
        w, h, y0, y1,
    );
}

#[no_mangle]
pub unsafe extern "C" fn rk_denoise_step_rows(
    col_in: *const f32, alb: *const f32, nrm: *const f32, col_out: *mut f32,
    w: usize, h: usize, y0: usize, y1: usize, step: i32, pass_scale_inv2: f32, vertical: u32,
) {
    let n = w * h;
    post::denoise_step_rows(
        f32s(col_in, n * 4), f32s(alb, n * 4), f32s(nrm, n * 4), f32s_mut(col_out, n * 4),
        w, h, y0, y1, step as isize, pass_scale_inv2, vertical != 0,
    );
}

#[no_mangle]
pub unsafe extern "C" fn rk_denoise_remod_rows(
    col: *const f32, alb: *const f32, nrm: *const f32, mean_out: *mut f32,
    w: usize, h: usize, y0: usize, y1: usize,
) {
    let n = w * h;
    post::denoise_remod_rows(
        f32s(col, n * 4), f32s(alb, n * 4), f32s(nrm, n * 4), f32s_mut(mean_out, n * 4),
        w, h, y0, y1,
    );
}

#[no_mangle]
pub unsafe extern "C" fn rk_temporal_reproject_rows(
    cur_mean: *const f32, cur_aov: *const f32, prev_mean: *const f32, prev_aov: *const f32,
    out_mean: *mut f32, w: usize, h: usize, y0: usize, y1: usize, cur_spp: f32, prev_spp: f32, blend: f32,
) -> i32 {
    let Some(sc) = scene() else { return -1 };
    let n = w * h;
    sc.temporal_reproject_rows(
        f32s(cur_mean, n * 4), f32s(cur_aov, n * AOV_STRIDE),
        f32s(prev_mean, n * 4), f32s(prev_aov, n * AOV_STRIDE),
        f32s_mut(out_mean, n * 4), w, h, y0, y1, cur_spp, prev_spp, blend,
    );
    0
}

#[no_mangle]
pub unsafe extern "C" fn rk_tonemap_rows(
    src: *const f32, out: *mut u8, w: usize, h: usize, y0: usize, y1: usize, exposure: f32, mode: u32,
) {
    let n = w * h;
    post::tonemap_rows(f32s(src, n * 4), std::slice::from_raw_parts_mut(out, n * 4), w, h, y0, y1, exposure, mode);
}

/// GPU-aligned BVH2 export for WebGPU Compute Path Tracer (reuses Rust Binned-SAH BVH + O(N) refit!).
#[no_mangle]
pub extern "C" fn rk_bvh_node_count() -> usize {
    scene().map_or(0, |sc| sc.bvh.nodes.len())
}

#[no_mangle]
pub extern "C" fn rk_bvh_tri_count() -> usize {
    scene().map_or(0, |sc| sc.bvh.tris.len())
}

/// Writes `nodes.len() * 8` floats: [min.xyz, bits(a), max.xyz, bits(meta)] (32B GPU-aligned per node).
/// When `shutter > 1e-4` and `prev_tris` exist, computes bottom-up union AABBs covering `[t - shutter, t]`
/// (Cycles linear motion-blurred BVH) so moving/deforming triangles never clip outside leaf bounds.
pub fn export_bvh2_nodes_motion_slice(sc: &Scene, dst: &mut [f32], shutter: f32) -> usize {
    let nodes = &sc.bvh.nodes;
    let n_nodes = nodes.len();
    if n_nodes == 0 || dst.len() < n_nodes * 8 {
        return 0;
    }
    let use_motion = shutter > 1e-4 && sc.prev_tris.len() == sc.bvh.tris.len();
    if !use_motion {
        for (i, n) in nodes.iter().enumerate() {
            let b = i * 8;
            dst[b] = n.min[0];
            dst[b + 1] = n.min[1];
            dst[b + 2] = n.min[2];
            dst[b + 3] = f32::from_bits(n.a);
            dst[b + 4] = n.max[0];
            dst[b + 5] = n.max[1];
            dst[b + 6] = n.max[2];
            dst[b + 7] = f32::from_bits(n.meta);
        }
        return n_nodes;
    }

    let sh = shutter.clamp(0.0, 1.0);
    let mut mins = vec![[0.0f32; 3]; n_nodes];
    let mut maxs = vec![[0.0f32; 3]; n_nodes];
    // Nodes are stored in pre-order (parent index < child indices), so reverse order is exact bottom-up!
    for i in (0..n_nodes).rev() {
        let n = &nodes[i];
        let cnt = (n.meta & 0x3FFF_FFFF) as usize;
        if cnt > 0 {
            let start = n.a as usize;
            let mut lo = [f32::INFINITY; 3];
            let mut hi = [f32::NEG_INFINITY; 3];
            for ti in start..(start + cnt) {
                let ct = &sc.bvh.tris[ti];
                let pt = &sc.prev_tris[ti];
                let c_pts = [ct.p0, ct.p0 + ct.e1, ct.p0 + ct.e2];
                let p_pts = [pt.p0, pt.p0 + pt.e1, pt.p0 + pt.e2];
                for k in 0..3 {
                    let cur = c_pts[k];
                    let prev_sh = cur.lerp(p_pts[k], sh);
                    for v in [cur, prev_sh] {
                        if v.x < lo[0] { lo[0] = v.x; }
                        if v.y < lo[1] { lo[1] = v.y; }
                        if v.z < lo[2] { lo[2] = v.z; }
                        if v.x > hi[0] { hi[0] = v.x; }
                        if v.y > hi[1] { hi[1] = v.y; }
                        if v.z > hi[2] { hi[2] = v.z; }
                    }
                }
            }
            mins[i] = lo;
            maxs[i] = hi;
        } else {
            let li = i + 1;
            let ri = n.a as usize;
            mins[i] = [mins[li][0].min(mins[ri][0]), mins[li][1].min(mins[ri][1]), mins[li][2].min(mins[ri][2])];
            maxs[i] = [maxs[li][0].max(maxs[ri][0]), maxs[li][1].max(maxs[ri][1]), maxs[li][2].max(maxs[ri][2])];
        }
    }
    for i in 0..n_nodes {
        let n = &nodes[i];
        let b = i * 8;
        dst[b] = mins[i][0];
        dst[b + 1] = mins[i][1];
        dst[b + 2] = mins[i][2];
        dst[b + 3] = f32::from_bits(n.a);
        dst[b + 4] = maxs[i][0];
        dst[b + 5] = maxs[i][1];
        dst[b + 6] = maxs[i][2];
        dst[b + 7] = f32::from_bits(n.meta);
    }
    n_nodes
}

#[no_mangle]
pub unsafe extern "C" fn rk_export_bvh2_nodes(out: *mut f32) -> usize {
    let Some(sc) = scene() else { return 0 };
    if out.is_null() { return 0; }
    let n = sc.bvh.nodes.len();
    export_bvh2_nodes_motion_slice(sc, f32s_mut(out, n * 8), 0.0)
}

#[no_mangle]
pub unsafe extern "C" fn rk_export_bvh2_nodes_motion(out: *mut f32, shutter: f32) -> usize {
    let Some(sc) = scene() else { return 0 };
    if out.is_null() { return 0; }
    let n = sc.bvh.nodes.len();
    export_bvh2_nodes_motion_slice(sc, f32s_mut(out, n * 8), shutter)
}

/// Writes BVH-reordered triangles for WebGPU:
/// `out_geom`: ntri*12 floats = [p0.xyz, bits(mat), e1.xyz, uv0.x, e2.xyz, uv0.y]
/// `out_norm`: ntri*12 floats = [n0.xyz, 0, n1.xyz, 0, n2.xyz, 0]
#[no_mangle]
pub unsafe extern "C" fn rk_export_bvh2_tris(out_geom: *mut f32, out_norm: *mut f32) -> usize {
    let Some(sc) = scene() else { return 0 };
    if out_geom.is_null() || out_norm.is_null() { return 0; }
    let tris = &sc.bvh.tris;
    let attrs = &sc.bvh.attrs;
    let dg = f32s_mut(out_geom, tris.len() * 12);
    let dn = f32s_mut(out_norm, tris.len() * 12);
    for i in 0..tris.len() {
        let t = &tris[i];
        let a = &attrs[i];
        let b = i * 12;
        dg[b] = t.p0.x; dg[b + 1] = t.p0.y; dg[b + 2] = t.p0.z; dg[b + 3] = f32::from_bits(a.mat);
        dg[b + 4] = t.e1.x; dg[b + 5] = t.e1.y; dg[b + 6] = t.e1.z; dg[b + 7] = a.uv0[0];
        dg[b + 8] = t.e2.x; dg[b + 9] = t.e2.y; dg[b + 10] = t.e2.z; dg[b + 11] = a.uv0[1];

        dn[b] = a.n0.x; dn[b + 1] = a.n0.y; dn[b + 2] = a.n0.z; dn[b + 3] = a.uv1[0];
        dn[b + 4] = a.n1.x; dn[b + 5] = a.n1.y; dn[b + 6] = a.n1.z; dn[b + 7] = a.uv1[1];
        dn[b + 8] = a.n2.x; dn[b + 9] = a.n2.y; dn[b + 10] = a.n2.z; dn[b + 11] = a.uv2[0];
    }
    tris.len()
}

/// Compact GPU triangle attribute export (16 words = 64 bytes = 4 vec4s per tri for SceneAttrMegaBuf):
/// - v0: `[oct16(n0), oct16(n1), oct16(n2), oct15_bsign_valid(tan)]`
/// - v1: `[uv1.x, uv1.y, uv2.x, uv2.y]`
/// - v2: `[bits(vc0), bits(vc1), bits(vc2), emAreaPdf]`
/// - v3: `[f16x2(uv1_0), f16x2(uv1_1), f16x2(uv1_2), area]`
#[no_mangle]
pub extern "C" fn rk_tri_attr_stride_f32() -> usize {
    tlas::TRI_ATTR_F32
}

#[no_mangle]
pub unsafe extern "C" fn rk_export_bvh2_tris_ext(out_geom: *mut f32, out_attr: *mut f32) -> usize {
    let Some(sc) = scene() else { return 0 };
    if out_geom.is_null() || out_attr.is_null() { return 0; }
    let tris = &sc.bvh.tris;
    let attrs = &sc.bvh.attrs;
    let dg = f32s_mut(out_geom, tris.len() * 12);
    let da = f32s_mut(out_attr, tris.len() * tlas::TRI_ATTR_F32);
    let has_uv1 = sc.uv1s.len() == tris.len();
    let has_vcols = sc.vcols.len() == tris.len();
    for i in 0..tris.len() {
        let t = &tris[i];
        let a = &attrs[i];
        let bg = i * 12;
        dg[bg] = t.p0.x; dg[bg + 1] = t.p0.y; dg[bg + 2] = t.p0.z; dg[bg + 3] = f32::from_bits(a.mat);
        dg[bg + 4] = t.e1.x; dg[bg + 5] = t.e1.y; dg[bg + 6] = t.e1.z; dg[bg + 7] = a.uv0[0];
        dg[bg + 8] = t.e2.x; dg[bg + 9] = t.e2.y; dg[bg + 10] = t.e2.z; dg[bg + 11] = a.uv0[1];

        let ba = i * tlas::TRI_ATTR_F32;
        let em_idx = sc.tri_to_emissive.get(i).copied().unwrap_or(-1);
        let em_area_pdf = if em_idx >= 0 && sc.emissive_total > 1e-12 && a.area > 1e-9 {
            sc.emissive_power[em_idx as usize] / (sc.emissive_total * a.area)
        } else {
            0.0
        };
        let vc = if has_vcols { sc.vcols[i] } else { [0xFFFF_FFFF; 3] };
        let u1 = if has_uv1 { sc.uv1s[i] } else { [a.uv0, a.uv1, a.uv2] };
        tlas::pack_tri_attr_64b(
            da,
            ba,
            a.n0,
            a.n1,
            a.n2,
            [a.tangent.x, a.tangent.y, a.tangent.z, a.b_sign],
            a.uv1,
            a.uv2,
            u1[0],
            u1[1],
            u1[2],
            vc[0],
            vc[1],
            vc[2],
            a.area,
            em_area_pdf,
        );
    }
    tris.len()
}

/// Number of world emissive triangles available for legacy GPU Emissive Mesh NEE export.
#[no_mangle]
pub extern "C" fn rk_emissive_count() -> usize {
    scene().map_or(0, |sc| {
        if sc.emissive_total > 1e-12 {
            sc.emissive_entries.iter().filter(|e| e.0 < 0).count()
        } else {
            0
        }
    })
}

/// Exports `count * 4` floats: `[bits(triIdx), cdfNorm, areaPdf, 0.0]` for WebGPU Emissive Mesh NEE + MIS.
#[no_mangle]
pub unsafe extern "C" fn rk_export_emissive_cdf(out: *mut f32) -> usize {
    let Some(sc) = scene() else { return 0 };
    let world_indices: Vec<(usize, u32)> = sc
        .emissive_entries
        .iter()
        .enumerate()
        .filter_map(|(i, &(inst_idx, ti))| if inst_idx < 0 { Some((i, ti)) } else { None })
        .collect();
    let n = world_indices.len();
    if n == 0 || sc.emissive_total <= 1e-12 || out.is_null() {
        return 0;
    }
    let dst = f32s_mut(out, n * 4);
    let inv_total = 1.0 / sc.emissive_total;
    for (out_i, &(ei, ti)) in world_indices.iter().enumerate() {
        let area = sc.bvh.attrs[ti as usize].area.max(1e-9);
        let cdf_norm = (sc.emissive_cdf[ei + 1] * inv_total).clamp(0.0, 1.0);
        let area_pdf = (sc.emissive_power[ei] * inv_total) / area;
        let b = out_i * 4;
        dst[b] = f32::from_bits(ti);
        dst[b + 1] = if out_i + 1 == n { 1.0 } else { cdf_norm };
        dst[b + 2] = area_pdf;
        dst[b + 3] = 0.0;
    }
    n
}

/// Returns 1 if previous-frame BVH triangles exist (after refit) for per-vertex GPU motion vectors & blur.
#[no_mangle]
pub extern "C" fn rk_has_prev_tris() -> u32 {
    scene().map_or(0, |sc| if !sc.prev_tris.is_empty() && sc.prev_tris.len() == sc.bvh.tris.len() { 1 } else { 0 })
}

/// Exports previous-frame BVH-ordered triangles (`ntri * 12` floats = 3 vec4s per tri: `[p0.xyz, 0, e1.xyz, 0, e2.xyz, 0]`).
#[no_mangle]
pub unsafe extern "C" fn rk_export_prev_bvh2_tris(out_prev: *mut f32) -> usize {
    let Some(sc) = scene() else { return 0 };
    if out_prev.is_null() || sc.prev_tris.len() != sc.bvh.tris.len() || sc.prev_tris.is_empty() {
        return 0;
    }
    let dst = f32s_mut(out_prev, sc.prev_tris.len() * 12);
    for (i, t) in sc.prev_tris.iter().enumerate() {
        let b = i * 12;
        dst[b] = t.p0.x; dst[b + 1] = t.p0.y; dst[b + 2] = t.p0.z; dst[b + 3] = 0.0;
        dst[b + 4] = t.e1.x; dst[b + 5] = t.e1.y; dst[b + 6] = t.e1.z; dst[b + 7] = 0.0;
        dst[b + 8] = t.e2.x; dst[b + 9] = t.e2.y; dst[b + 10] = t.e2.z; dst[b + 11] = 0.0;
    }
    sc.prev_tris.len()
}

/// Writes HDRI width & height into `out_wh[2]`. Returns 1 if HDRI CDF is ready, 0 otherwise.
#[no_mangle]
pub unsafe extern "C" fn rk_env_dims(out_wh: *mut u32) -> u32 {
    let Some(sc) = scene() else { return 0 };
    if !sc.env.has_image() { return 0; }
    if !out_wh.is_null() {
        let dst = std::slice::from_raw_parts_mut(out_wh, 2);
        dst[0] = sc.env.w as u32;
        dst[1] = sc.env.h as u32;
    }
    1
}

/// Exports 1D row CDF (`h` floats) and 2D interleaved `[col_cdf, solid_angle_pdf]` (`w * h * 2` floats).
#[no_mangle]
pub unsafe extern "C" fn rk_export_env_cdf(out_row_cdf: *mut f32, out_col_cdf_pdf: *mut f32) -> u32 {
    let Some(sc) = scene() else { return 0 };
    if !sc.env.has_image() || out_row_cdf.is_null() || out_col_cdf_pdf.is_null() {
        return 0;
    }
    let w = sc.env.w;
    let h = sc.env.h;
    if sc.env.export_cdf(f32s_mut(out_row_cdf, h), f32s_mut(out_col_cdf_pdf, w * h * 2)) {
        1
    } else {
        0
    }
}

#[no_mangle]
pub extern "C" fn rk_version() -> u32 {
    5
}

#[cfg(test)]
mod tests {
    use super::*;

    fn quad(y: f32, s: f32, mat: u32) -> (Vec<TriGeom>, Vec<TriAttr>) {
        let (a, b, c, d) = (v3(-s, y, -s), v3(s, y, -s), v3(s, y, s), v3(-s, y, s));
        let n = v3(0.0, 1.0, 0.0);
        let mk = |p0: V3, p1: V3, p2: V3, uv0: [f32; 2], uv1: [f32; 2], uv2: [f32; 2]| {
            let e1 = p1 - p0;
            let e2 = p2 - p0;
            let area = 0.5 * e1.cross(e2).len();
            let (tangent, b_sign) = compute_tangent(e1, e2, uv0, uv1, uv2, n);
            (
                TriGeom { p0, e1, e2 },
                TriAttr { n0: n, n1: n, n2: n, uv0, uv1, uv2, tangent, b_sign, mat, area },
            )
        };
        let t1 = mk(a, d, c, [0.0, 0.0], [0.0, 1.0], [1.0, 1.0]);
        let t2 = mk(a, c, b, [0.0, 0.0], [1.0, 1.0], [1.0, 0.0]);
        (vec![t1.0, t2.0], vec![t1.1, t2.1])
    }

    fn sphere(center: V3, radius: f32, mat: u32) -> (Vec<TriGeom>, Vec<TriAttr>) {
        let (nu, nv) = (24, 12);
        let mut tris = Vec::new();
        let mut attrs = Vec::new();
        let pt = |iu: usize, iv: usize| -> (V3, V3) {
            let u = iu as f32 / nu as f32 * 2.0 * PI;
            let v = iv as f32 / nv as f32 * PI;
            let n = v3(v.sin() * u.cos(), v.cos(), v.sin() * u.sin());
            (center + n * radius, n)
        };
        let mut push = |p0: V3, p1: V3, p2: V3, n0: V3, n1: V3, n2: V3| {
            let e1 = p1 - p0;
            let e2 = p2 - p0;
            let area = 0.5 * e1.cross(e2).len();
            if area > 1e-10 {
                tris.push(TriGeom { p0, e1, e2 });
                attrs.push(TriAttr { n0, n1, n2, uv0: [0.0, 0.0], uv1: [1.0, 0.0], uv2: [0.0, 1.0], tangent: V3::ZERO, b_sign: 1.0, mat, area });
            }
        };
        for iv in 0..nv {
            for iu in 0..nu {
                let (p00, n00) = pt(iu, iv);
                let (p10, n10) = pt(iu + 1, iv);
                let (p01, n01) = pt(iu, iv + 1);
                let (p11, n11) = pt(iu + 1, iv + 1);
                push(p00, p01, p11, n00, n01, n11);
                push(p00, p11, p10, n00, n11, n10);
            }
        }
        (tris, attrs)
    }

    #[test]
    fn bvh_node_is_32_bytes_and_matches_brute_force() {
        assert_eq!(std::mem::size_of::<Node>(), 32);
        let mut r = Rng::new(1, 2, 3);
        let mut tris = vec![];
        let mut attrs = vec![];
        for _ in 0..500 {
            let c = v3(r.f() * 10.0, r.f() * 10.0, r.f() * 10.0);
            let a = c + v3(r.f(), r.f(), r.f());
            let b = c + v3(r.f(), r.f(), r.f());
            let e1 = a - c;
            let e2 = b - c;
            tris.push(TriGeom { p0: c, e1, e2 });
            attrs.push(TriAttr { n0: V3::ZERO, n1: V3::ZERO, n2: V3::ZERO, uv0: [0.0; 2], uv1: [0.0; 2], uv2: [0.0; 2], tangent: V3::ZERO, b_sign: 1.0, mat: 0, area: 0.5 * e1.cross(e2).len() });
        }
        let bvh = Bvh::build(tris.clone(), attrs.clone());
        for _ in 0..300 {
            let o = v3(r.f() * 10.0, r.f() * 10.0, -3.0);
            let d = v3(r.f() - 0.5, r.f() - 0.5, 1.0).norm();
            let fast = bvh.intersect(o, d, f32::INFINITY).map(|h| h.t);
            let mut best: Option<f32> = None;
            for (t, a) in tris.iter().zip(attrs.iter()) {
                let single = Bvh::build(vec![*t], vec![*a]);
                if let Some(h) = single.intersect(o, d, f32::INFINITY) {
                    if best.map_or(true, |b| h.t < b) { best = Some(h.t); }
                }
            }
            match (fast, best) {
                (Some(a), Some(b)) => assert!((a - b).abs() < 1e-3),
                (None, None) => {}
                _ => panic!("hit mismatch"),
            }
            assert_eq!(bvh.occluded(o, d, f32::INFINITY), best.is_some());
        }
    }

    #[test]
    fn bvh_refit_updates_moved_geometry() {
        let pos0 = vec![-1.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 1.0, 0.0];
        let (tris, attrs) = build_tris_and_attrs(&pos0, &[], &[], &[0], 1);
        let mut sc = Scene::new(tris, attrs, vec![Material::default()], vec![]);
        assert!(sc.bvh.intersect(v3(0.0, 0.2, 2.0), v3(0.0, 0.0, -1.0), 100.0).is_some());
        let pos1 = vec![9.0, 0.0, 0.0, 11.0, 0.0, 0.0, 10.0, 1.0, 0.0];
        sc.refit(&pos1, &[]);
        assert!(sc.bvh.intersect(v3(0.0, 0.2, 2.0), v3(0.0, 0.0, -1.0), 100.0).is_none());
        assert!(sc.bvh.intersect(v3(10.0, 0.2, 2.0), v3(0.0, 0.0, -1.0), 100.0).is_some());
    }

    #[test]
    fn white_furnace_diffuse_and_glass_are_energy_conserving() {
        let (t_q, a_q) = quad(0.0, 50.0, 0);
        let mut sc = Scene::new(t_q, a_q, vec![Material { base: V3::ONE, metal: 0.0, rough: 1.0, ..Material::default() }], vec![]);
        sc.env = Env::sky(1.0, V3::ONE, V3::ONE, V3::ONE);
        sc.cam.origin = v3(0.0, 2.0, 0.0);
        sc.cam.fwd = v3(0.0, -1.0, 0.0);
        sc.cam.right = v3(0.1, 0.0, 0.0);
        sc.cam.up = v3(0.0, 0.0, 0.1);
        let (w, h) = (8, 8);
        let (mut a, mut g) = (vec![0.0; w * h * 4], vec![0.0; w * h * AOV_STRIDE]);
        let p = RenderParams { spp: 128, seed: 7, max_bounces: 4, clamp: 1e9, adaptive_threshold: 0.0, ..RenderParams::default() };
        sc.render_rows(&mut a, &mut g, w, h, 0, h, 0, &p);
        let m: f32 = (0..w * h).map(|i| a[i * 4]).sum::<f32>() / (w * h) as f32 / 128.0;
        assert!(m > 0.85 && m < 1.05, "diffuse furnace mean {m}");

        // Glass sphere under uniform white sky: clear glass preserves ~1.0 radiance!
        let (t_s, a_s) = sphere(v3(0.0, 0.0, 0.0), 1.0, 0);
        let mut gs = Scene::new(t_s.clone(), a_s.clone(), vec![Material { base: V3::ONE, metal: 0.0, rough: 0.02, trans: 1.0, ior: 1.5, ..Material::default() }], vec![]);
        gs.env = Env::sky(1.0, V3::ONE, V3::ONE, V3::ONE);
        gs.cam.origin = v3(0.0, 0.0, 3.0);
        gs.cam.fwd = v3(0.0, 0.0, -1.0);
        gs.cam.right = v3(0.3, 0.0, 0.0);
        gs.cam.up = v3(0.0, 0.3, 0.0);
        let (mut ga, mut gg) = (vec![0.0; w * h * 4], vec![0.0; w * h * AOV_STRIDE]);
        let gp = RenderParams { spp: 64, seed: 5, max_bounces: 8, clamp: 1e9, adaptive_threshold: 0.0, ..RenderParams::default() };
        gs.render_rows(&mut ga, &mut gg, w, h, 0, h, 0, &gp);
        let gm: f32 = (0..w * h).map(|i| ga[i * 4]).sum::<f32>() / (w * h) as f32 / 64.0;
        assert!(gm > 0.90 && gm < 1.05, "glass furnace mean {gm}");

        // Rough glass sphere under uniform white sky: must not lose energy from false MIS!
        let mut rgs = Scene::new(t_s, a_s, vec![Material { base: V3::ONE, metal: 0.0, rough: 0.45, trans: 1.0, ior: 1.5, ..Material::default() }], vec![]);
        rgs.env = Env::sky(1.0, V3::ONE, V3::ONE, V3::ONE);
        rgs.cam = gs.cam;
        let (mut rga, mut rgg) = (vec![0.0; w * h * 4], vec![0.0; w * h * AOV_STRIDE]);
        rgs.render_rows(&mut rga, &mut rgg, w, h, 0, h, 0, &gp);
        let rgm: f32 = (0..w * h).map(|i| rga[i * 4]).sum::<f32>() / (w * h) as f32 / 64.0;
        assert!(rgm > 0.85 && rgm < 1.08, "rough glass furnace mean {rgm}");
    }

    #[test]
    fn deterministic_and_row_tiling_equal() {
        let (t_q, a_q) = quad(0.0, 5.0, 0);
        let mut sc = Scene::new(t_q, a_q, vec![], vec![Light { kind: 0, pos: v3(0.0, 3.0, 0.0), color: V3::splat(30.0), dir: V3::ZERO, radius: 0.3, param0: 0.0, param1: 0.0, area_u: V3::ZERO }]);
        sc.cam.origin = v3(0.0, 2.0, 4.0);
        sc.cam.fwd = v3(0.0, -0.3, -1.0).norm();
        sc.cam.right = v3(0.6, 0.0, 0.0);
        sc.cam.up = v3(0.0, 0.6, 0.0);
        let (w, h) = (16, 12);
        let p = RenderParams { spp: 16, seed: 3, max_bounces: 3, clamp: 100.0, adaptive_threshold: 0.02, ..RenderParams::default() };
        let (mut a1, mut g1) = (vec![0.0; w * h * 4], vec![0.0; w * h * AOV_STRIDE]);
        sc.render_rows(&mut a1, &mut g1, w, h, 0, h, 0, &p);
        let (mut a2, mut g2) = (vec![0.0; w * h * 4], vec![0.0; w * h * AOV_STRIDE]);
        sc.render_rows(&mut a2, &mut g2, w, h, 0, 5, 0, &p);
        sc.render_rows(&mut a2, &mut g2, w, h, 5, h, 0, &p);
        assert_eq!(a1, a2);
    }

    #[test]
    fn spot_and_rect_area_and_emissive_lights_work() {
        let (t_q, a_q) = quad(0.0, 5.0, 0);
        let spot = Light {
            kind: 2, pos: v3(0.0, 3.0, 0.0), color: V3::splat(30.0),
            dir: v3(0.0, -1.0, 0.0), radius: 0.0,
            param0: 0.8, param1: 0.95, area_u: V3::ZERO,
        };
        let mut sc = Scene::new(t_q.clone(), a_q.clone(), vec![Material::default()], vec![spot]);
        sc.env = Env::sky(0.0, V3::ZERO, V3::ZERO, V3::ZERO);
        sc.cam.origin = v3(0.0, 2.0, 4.0);
        sc.cam.fwd = v3(0.0, -0.4, -1.0).norm();
        sc.cam.right = v3(1.2, 0.0, 0.0);
        sc.cam.up = v3(0.0, 0.9, 0.0);
        let (w, h) = (16, 12);
        let (mut a, mut g) = (vec![0.0; w * h * 4], vec![0.0; w * h * AOV_STRIDE]);
        let p = RenderParams { spp: 8, seed: 1, max_bounces: 2, clamp: 100.0, adaptive_threshold: 0.0, ..RenderParams::default() };
        sc.render_rows(&mut a, &mut g, w, h, 0, h, 0, &p);
        let center_lum = a[(6 * w + 8) * 4];
        let corner_lum = a[0];
        assert!(center_lum > corner_lum * 3.0 && center_lum > 0.1, "spot center {center_lum} vs corner {corner_lum}");

        // RectAreaLight
        let area_l = Light {
            kind: 3, pos: v3(0.0, 2.5, 0.0), color: V3::splat(5.0),
            dir: v3(0.0, -1.0, 0.0), radius: 0.0,
            param0: 1.0, param1: 1.0, area_u: v3(1.0, 0.0, 0.0),
        };
        let mut sc2 = Scene::new(t_q, a_q, vec![Material::default()], vec![area_l]);
        sc2.env = Env::sky(0.0, V3::ZERO, V3::ZERO, V3::ZERO);
        sc2.cam = sc.cam;
        let (mut a2, mut g2) = (vec![0.0; w * h * 4], vec![0.0; w * h * AOV_STRIDE]);
        sc2.render_rows(&mut a2, &mut g2, w, h, 0, h, 0, &p);
        assert!(a2[(6 * w + 8) * 4] > 0.1);
    }

    #[test]
    fn temporal_reprojection_tracks_motion_and_reduces_noise() {
        let mut pos0 = Vec::new();
        let mut nrm0 = Vec::new();
        let ids = vec![0u32, 0u32];
        for tri in [
            [v3(-1.0, -1.0, 0.0), v3(1.0, -1.0, 0.0), v3(1.0, 1.0, 0.0)],
            [v3(-1.0, -1.0, 0.0), v3(1.0, 1.0, 0.0), v3(-1.0, 1.0, 0.0)],
        ] {
            for p in tri {
                pos0.extend_from_slice(&[p.x, p.y, p.z]);
                nrm0.extend_from_slice(&[0.0, 0.0, 1.0]);
            }
        }
        let (tris, attrs) = build_tris_and_attrs(&pos0, &nrm0, &[], &ids, 2);
        let mut sc = Scene::new(
            tris,
            attrs,
            vec![Material { base: v3(0.7, 0.7, 0.7), rough: 0.9, ..Material::default() }],
            vec![Light { kind: 0, pos: v3(0.0, 0.0, 3.0), color: V3::splat(25.0), dir: V3::ZERO, radius: 0.3, param0: 0.0, param1: 0.0, area_u: V3::ZERO }],
        );
        sc.cam = Camera {
            origin: v3(0.0, 0.0, 3.0), fwd: v3(0.0, 0.0, -1.0),
            right: v3(1.5, 0.0, 0.0), up: v3(0.0, 1.5, 0.0),
            aperture: 0.0, focus: 3.0, ortho: false, shutter: 0.0,
        };
        let (w, h) = (32usize, 32usize);
        let (mut a0, mut g0) = (vec![0.0; w * h * 4], vec![0.0; w * h * AOV_STRIDE]);
        sc.render_rows(&mut a0, &mut g0, w, h, 0, h, 0, &RenderParams { spp: 4, seed: 1, max_bounces: 2, clamp: 20.0, adaptive_threshold: 0.0, ..RenderParams::default() });
        let mut m0 = vec![0.0; w * h * 4];
        post::mean(&a0, &mut m0, 4.0);

        // Move quad by +0.3 in X for frame 1 and refit.
        let pos1: Vec<f32> = pos0.chunks_exact(3).flat_map(|p| [p[0] + 0.3, p[1], p[2]]).collect();
        sc.refit(&pos1, &nrm0);
        let (mut a1, mut g1) = (vec![0.0; w * h * 4], vec![0.0; w * h * AOV_STRIDE]);
        sc.render_rows(&mut a1, &mut g1, w, h, 0, h, 0, &RenderParams { spp: 4, seed: 2, max_bounces: 2, clamp: 20.0, adaptive_threshold: 0.0, ..RenderParams::default() });
        let mut m1 = vec![0.0; w * h * 4];
        post::mean(&a1, &mut m1, 4.0);
        let mut m1_t = vec![0.0; w * h * 4];
        sc.temporal_reproject(&m1, &g1, &m0, &g0, &mut m1_t, w, h, 4.0, 4.0, 0.75);

        // Temporal result stays lit on the moved quad and differs from static copy.
        let center_c = m1_t[(16 * w + 18) * 4];
        assert!(center_c > 0.2 && center_c.is_finite(), "temporal center {center_c}");
        assert_ne!(m1, m1_t);
    }

    #[test]
    fn denoiser_reduces_noise() {
        let (w, h) = (32, 32);
        let mut r = Rng::new(9, 9, 9);
        let mut a = vec![0.0f32; w * h * 4];
        let mut g = vec![0.0f32; w * h * AOV_STRIDE];
        for i in 0..w * h {
            let v = 0.5 + (r.f() - 0.5) * 0.8;
            a[i * 4] = v; a[i * 4 + 1] = v; a[i * 4 + 2] = v; a[i * 4 + 3] = 1.0;
            g[i * AOV_STRIDE] = 1.0; g[i * AOV_STRIDE + 1] = 1.0; g[i * AOV_STRIDE + 2] = 1.0;
            g[i * AOV_STRIDE + 4] = 1.0;
            g[i * AOV_STRIDE + 6] = v * v;
            g[i * AOV_STRIDE + 7] = 0.8;
        }
        let mut out = vec![0.0; w * h * 4];
        post::denoise(&a, &g, &mut out, w, h, 1.0, 4);
        let var = |s: &dyn Fn(usize) -> f32| { let m: f32 = (0..w * h).map(s).sum::<f32>() / (w * h) as f32; (0..w * h).map(|i| (s(i) - m).powi(2)).sum::<f32>() / (w * h) as f32 };
        assert!(var(&|i| out[i * 4]) < var(&|i| a[i * 4]) * 0.25);
    }

    #[test]
    fn bake_ao_normal_position_and_dilation() {
        // Build L-corner: horizontal floor quad at y=0 and vertical blocker wall at x=0
        let pos: Vec<f32> = vec![
            // Floor quad [0..2]x[-1..1] at y=0
            0.0, 0.0, -1.0,  2.0, 0.0, -1.0,  2.0, 0.0, 1.0,
            0.0, 0.0, -1.0,  2.0, 0.0, 1.0,   0.0, 0.0, 1.0,
            // Vertical wall x=0, y=[0..2]
            0.0, 0.0, -1.0,  0.0, 0.0, 1.0,   0.0, 2.0, 1.0,
            0.0, 0.0, -1.0,  0.0, 2.0, 1.0,   0.0, 2.0, -1.0,
        ];
        let nrm: Vec<f32> = vec![
            0.0, 1.0, 0.0,  0.0, 1.0, 0.0,  0.0, 1.0, 0.0,
            0.0, 1.0, 0.0,  0.0, 1.0, 0.0,  0.0, 1.0, 0.0,
            1.0, 0.0, 0.0,  1.0, 0.0, 0.0,  1.0, 0.0, 0.0,
            1.0, 0.0, 0.0,  1.0, 0.0, 0.0,  1.0, 0.0, 0.0,
        ];
        let uvs: Vec<f32> = vec![
            // Floor maps into left half U [0.05..0.45], V [0.1..0.9]
            0.05, 0.1,  0.45, 0.1,  0.45, 0.9,
            0.05, 0.1,  0.45, 0.9,  0.05, 0.9,
            // Wall maps into right half U [0.55..0.95], V [0.1..0.9]
            0.55, 0.1,  0.95, 0.1,  0.95, 0.9,
            0.55, 0.1,  0.95, 0.9,  0.55, 0.9,
        ];
        let ids = vec![0u32; 4];
        let (tris, attrs) = build_tris_and_attrs(&pos, &nrm, &uvs, &ids, 4);
        let sc = Scene::new(tris, attrs, vec![Material::default()], vec![]);

        let (w, h) = (32usize, 32usize);
        let mut rgba = vec![0u8; w * h * 4];
        let mut cov = vec![0u8; w * h];
        let (blo, bhi) = sc.bvh.bounds();
        bake::bake_rows(&sc, &pos, &nrm, &uvs, 4, w, h, 0, h, &mut rgba, &mut cov, bake::BAKE_AO, 32, 3.0, 0.0, blo, bhi);

        // Floor pixel near wall (x = 3 -> u ~ 0.11 near x=0 corner) must be darker than open end (x = 13 -> u ~ 0.42)
        let py = 16;
        let corner_ao = rgba[(py * w + 3) * 4];
        let open_ao = rgba[(py * w + 13) * 4];
        assert!(corner_ao < open_ao, "corner AO {corner_ao} should be darker than open AO {open_ao}");

        // Tangent normal self-bake yields flat ~128,128,255
        let mut tn_rgba = vec![0u8; w * h * 4];
        let mut tn_cov = vec![0u8; w * h];
        bake::bake_rows(&sc, &pos, &nrm, &uvs, 4, w, h, 0, h, &mut tn_rgba, &mut tn_cov, bake::BAKE_NORMAL_TANGENT, 1, 1.0, 0.0, blo, bhi);
        let center_n = &tn_rgba[(py * w + 8) * 4..(py * w + 8) * 4 + 4];
        assert!((center_n[0] as i32 - 128).abs() <= 4 && (center_n[1] as i32 - 128).abs() <= 4 && center_n[2] >= 250);

        // Test margin dilation fills pixel immediately outside island border (gy=1, cov was 0 before dilate)
        assert_eq!(cov[0], 0);
        bake::dilate_margin(&mut rgba, &mut cov, w, h, 4);
        assert_eq!(cov[2 * w + 8], 1);
    }

    #[test]
    fn shader_node_vm_evaluates_noise_ramp_bump_fresnel() {
        // Build: UV -> Noise -> ColorRamp -> BaseColor + Noise -> Bump -> Normal + Fresnel -> Roughness
        use crate::node_vm::*;
        let ops: Vec<u32> = vec![
            // 0: OP_UV -> r0
            OP_UV, 0, 0, 0, 0, 0, 0, 0,
            // 1: OP_NOISE (arg0=r0, fOff=0 -> scale=4, detail=3, rough=0.5, seed=7) -> r1
            OP_NOISE, 1, 0, 0, 0, 0, 0, 0,
            // 2: OP_COLOR_RAMP (arg0=r1, fOff=4 -> 1+10 floats: 2 stops, flags=2) -> r2
            OP_COLOR_RAMP, 2, 1, 0, 0, 0, 4, 2,
            // 3: OP_FRESNEL (arg0=NO_REG, fOff=15 -> ior=1.5) -> r3
            OP_FRESNEL, 3, NO_REG, 0, 0, 0, 15, 0,
            // 4: OP_BUMP (arg0=r1, arg1=NO_REG, arg2=4 (height eval up to 4), fOff=16 -> str=0.8, dist=0.2, h0_fb=0) -> r4
            OP_BUMP, 4, 1, NO_REG, 4, 0, 16, 0,
            // 5: OP_SET_OUT baseColor = r2 (flags=0)
            OP_SET_OUT, 0, 2, 0, 0, 0, 0, 0,
            // 6: OP_SET_OUT roughness = r3 (flags=2)
            OP_SET_OUT, 0, 3, 0, 0, 0, 0, 2,
            // 7: OP_SET_OUT normal = r4 (flags=4)
            OP_SET_OUT, 0, 4, 0, 0, 0, 0, 4,
        ];
        let consts: Vec<f32> = vec![
            // 0..4: noise
            4.0, 3.0, 0.5, 7.0,
            // 4..15: color ramp placeholder + 2 stops
            0.0,
            0.0, 0.1, 0.2, 0.9, 1.0,
            1.0, 0.9, 0.3, 0.1, 1.0,
            // 15: fresnel ior
            1.5,
            // 16..19: bump strength, dist, fallback
            0.8, 0.2, 0.0,
        ];
        let prog = ShaderProgram { ops, consts };
        let tex = TexStore::new();
        let ns = v3(0.0, 1.0, 0.0);
        let t1 = v3(1.0, 0.0, 0.0);
        let t2 = v3(0.0, 0.0, 1.0);
        let view_dir = v3(0.0, 0.6, 0.8).norm();
        let out_a = eval_graph(&prog, 0.15, 0.25, 0.15, 0.25, ns, t1, t2, view_dir, &tex).unwrap();
        let out_b = eval_graph(&prog, 0.65, 0.75, 0.65, 0.75, ns, t1, t2, view_dir, &tex).unwrap();
        assert!(out_a.has_base && out_a.has_rough && out_a.has_normal);
        assert!((out_a.base - out_b.base).len() > 1e-4, "procedural noise+ramp must vary across UV");
        assert!(out_a.normal.y > 0.5 && out_a.normal.is_finite());
        assert!(out_a.rough > 0.04 && out_a.rough < 1.0);
    }

    #[test]
    fn camera_shutter_motion_blur_blends_between_frames() {
        // Small emissive white square at x=0, black background
        let mut pos = Vec::new();
        let mut nrm = Vec::new();
        let a = v3(-0.3, -0.3, 0.0);
        let b = v3(0.3, -0.3, 0.0);
        let c = v3(0.3, 0.3, 0.0);
        let d = v3(-0.3, 0.3, 0.0);
        for tri in [[a, b, c], [a, c, d]] {
            for p in tri {
                pos.extend_from_slice(&[p.x, p.y, p.z]);
                nrm.extend_from_slice(&[0.0, 0.0, 1.0]);
            }
        }
        let (tris, attrs) = build_tris_and_attrs(&pos, &nrm, &[], &[0, 0], 2);
        let mut sc = Scene::new(
            tris,
            attrs,
            vec![Material { base: V3::ZERO, emit: V3::splat(2.0), ..Material::default() }],
            vec![],
        );
        sc.env = Env::sky(0.0, V3::ZERO, V3::ZERO, V3::ZERO);
        sc.bg_mode = 1;
        sc.bg = V3::ZERO;
        sc.cam = Camera {
            origin: v3(0.0, 0.0, 3.0), fwd: v3(0.0, 0.0, -1.0),
            right: v3(1.5, 0.0, 0.0), up: v3(0.0, 1.5, 0.0),
            aperture: 0.0, focus: 3.0, ortho: false, shutter: 0.0,
        };
        // Refit captures prev_cam = origin (0,0,3); then move camera to x=1.0
        sc.refit(&pos, &nrm);
        sc.cam.origin = v3(1.0, 0.0, 3.0);

        let (w, h) = (32usize, 16usize);
        let params = RenderParams { spp: 32, seed: 1, max_bounces: 1, clamp: 20.0, adaptive_threshold: 0.0, ..RenderParams::default() };

        // Sharp frame (shutter = 0): center pixel (x=16, y=8) looks at x=1.0 -> misses square at x=0!
        sc.cam.shutter = 0.0;
        let (mut a_sharp, mut g_sharp) = (vec![0.0; w * h * 4], vec![0.0; w * h * AOV_STRIDE]);
        sc.render_rows(&mut a_sharp, &mut g_sharp, w, h, 0, h, 0, &params);
        let center_sharp = a_sharp[(8 * w + 16) * 4] / 32.0;

        // Motion-blurred frame (shutter = 1.0): rays sweep camera x in [0.0..1.0], hitting the square!
        sc.cam.shutter = 1.0;
        let (mut a_blur, mut g_blur) = (vec![0.0; w * h * 4], vec![0.0; w * h * AOV_STRIDE]);
        sc.render_rows(&mut a_blur, &mut g_blur, w, h, 0, h, 0, &params);
        let center_blur = a_blur[(8 * w + 16) * 4] / 32.0;

        assert!(center_sharp < 0.05, "sharp center should miss emissive square: {center_sharp}");
        assert!(center_blur > 0.08, "motion-blurred center should pick up trail from prev_cam: {center_blur}");
    }

    #[test]
    fn row_sliced_denoise_matches_full_frame_denoise() {
        let (w, h) = (24usize, 16usize);
        let n = w * h;
        let mut rng = Rng::new(11, 22, 33);
        let mut accum = vec![0.0f32; n * 4];
        let mut aov = vec![0.0f32; n * AOV_STRIDE];
        let spp = 8.0f32;
        for i in 0..n {
            let v = (0.5 + (rng.f() - 0.5) * 0.4) * spp;
            accum[i * 4] = v; accum[i * 4 + 1] = v * 0.8; accum[i * 4 + 2] = v * 0.6; accum[i * 4 + 3] = spp;
            aov[i * AOV_STRIDE] = 0.7 * spp; aov[i * AOV_STRIDE + 1] = 0.7 * spp; aov[i * AOV_STRIDE + 2] = 0.7 * spp;
            aov[i * AOV_STRIDE + 3] = 0.0; aov[i * AOV_STRIDE + 4] = spp; aov[i * AOV_STRIDE + 5] = 0.0;
            aov[i * AOV_STRIDE + 6] = (v / spp) * (v / spp) * spp;
            aov[i * AOV_STRIDE + 7] = 0.5 * spp;
        }
        let mut full = vec![0.0f32; n * 4];
        post::denoise(&accum, &aov, &mut full, w, h, spp, 3);

        let mut col = vec![0.0f32; n * 4];
        let mut tmp = vec![0.0f32; n * 4];
        let mut alb = vec![0.0f32; n * 4];
        let mut nrm = vec![0.0f32; n * 4];
        let mut sliced = vec![0.0f32; n * 4];
        for (y0, y1) in [(0, 6), (6, 11), (11, h)] {
            post::denoise_prep_rows(&accum, &aov, &mut col, &mut alb, &mut nrm, w, h, y0, y1, spp);
        }
        let mut scale_inv2 = 1.0f32;
        for p in 0..3 {
            let step = 1isize << p;
            for (y0, y1) in [(0, 6), (6, 11), (11, h)] {
                post::denoise_step_rows(&col, &alb, &nrm, &mut tmp, w, h, y0, y1, step, scale_inv2, false);
            }
            for (y0, y1) in [(0, 6), (6, 11), (11, h)] {
                post::denoise_step_rows(&tmp, &alb, &nrm, &mut col, w, h, y0, y1, step, scale_inv2, true);
            }
            scale_inv2 *= 2.8;
        }
        for (y0, y1) in [(0, 6), (6, 11), (11, h)] {
            post::denoise_remod_rows(&col, &alb, &nrm, &mut sliced, w, h, y0, y1);
        }
        for i in 0..n * 4 {
            assert!((full[i] - sliced[i]).abs() < 1e-5, "mismatch at {i}: full={} sliced={}", full[i], sliced[i]);
        }
    }

    #[test]
    fn multiscatter_ggx_rough_metal_conserves_energy_and_env_cdf_valid() {
        // Rough white metal under uniform white sky: multi-scattering GGX prevents dark energy loss!
        let (t_q, a_q) = quad(0.0, 50.0, 0);
        let mut sc = Scene::new(
            t_q,
            a_q,
            vec![Material { base: V3::ONE, metal: 1.0, rough: 0.9, ..Material::default() }],
            vec![],
        );
        sc.env = Env::sky(1.0, V3::ONE, V3::ONE, V3::ONE);
        sc.cam.origin = v3(0.0, 2.0, 0.0);
        sc.cam.fwd = v3(0.0, -1.0, 0.0);
        sc.cam.right = v3(0.1, 0.0, 0.0);
        sc.cam.up = v3(0.0, 0.0, 0.1);
        let (w, h) = (8, 8);
        let (mut a, mut g) = (vec![0.0; w * h * 4], vec![0.0; w * h * AOV_STRIDE]);
        let p = RenderParams { spp: 128, seed: 9, max_bounces: 4, clamp: 1e9, adaptive_threshold: 0.0, ..RenderParams::default() };
        sc.render_rows(&mut a, &mut g, w, h, 0, h, 0, &p);
        let m: f32 = (0..w * h).map(|i| a[i * 4]).sum::<f32>() / (w * h) as f32 / 128.0;
        assert!(m > 0.80 && m < 1.15, "rough metal multi-scatter furnace mean {m}");

        // 2D HDRI CDF export must be monotonic [0..1] with positive solid-angle PDFs
        let (ew, eh) = (16usize, 8usize);
        let mut hdr = vec![0.1f32; ew * eh * 3];
        // Bright sun spot at (x=12, y=2)
        let sun = (2 * ew + 12) * 3;
        hdr[sun] = 50.0; hdr[sun + 1] = 45.0; hdr[sun + 2] = 40.0;
        let mut env = Env::sky(1.0, V3::ONE, V3::ONE, V3::ONE);
        env.set_image(&hdr, ew, eh);
        let mut row_cdf = vec![0.0f32; eh];
        let mut col_cdf_pdf = vec![0.0f32; ew * eh * 2];
        assert!(env.export_cdf(&mut row_cdf, &mut col_cdf_pdf));
        assert!((row_cdf[eh - 1] - 1.0).abs() < 1e-5);
        for y in 1..eh {
            assert!(row_cdf[y] >= row_cdf[y - 1]);
        }
        let sun_pdf = col_cdf_pdf[(2 * ew + 12) * 2 + 1];
        let dim_pdf = col_cdf_pdf[(6 * ew + 1) * 2 + 1];
        assert!(sun_pdf > dim_pdf * 50.0, "sun pdf ({sun_pdf}) should greatly exceed dim sky ({dim_pdf})");
    }

    #[test]
    fn agx_looks_emissive_export_and_motion_bvh_union_bounds() {
        // 1. OCIO AgX Looks: Punchy darkens shadows / increases contrast & saturation vs Base; Low Contrast lifts darks
        let mid_col = v3(0.35, 0.12, 0.08);
        let base_c = post::agx_with_look(mid_col, 1.0, 0);
        let punchy_c = post::agx_with_look(mid_col, 1.0, 1);
        let low_c = post::agx_with_look(mid_col, 1.0, 4);
        let sat = |c: V3| c.maxc() - c.x.min(c.y).min(c.z);
        assert!(sat(punchy_c) > sat(base_c), "AgX Punchy saturation ({}) must exceed Base ({})", sat(punchy_c), sat(base_c));
        assert!(low_c.lum() > base_c.lum(), "AgX Low Contrast dark/mid lum ({}) must exceed Base ({})", low_c.lum(), base_c.lum());

        // 2. Motion BVH union bounds: when a triangle moves from x=0..1 to x=5..6, shutter=1.0 root AABB must cover [0, 6]
        let pos0 = vec![0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.5, 1.0, 0.0];
        let (tris, attrs) = build_tris_and_attrs(&pos0, &[], &[], &[0], 1);
        let mut sc = Scene::new(
            tris,
            attrs,
            vec![Material { emit: v3(10.0, 8.0, 6.0), ..Material::default() }],
            vec![],
        );
        assert_eq!(sc.emissive_entries.len(), 1);
        assert!(sc.emissive_total > 1.0);

        let pos1 = vec![5.0, 0.0, 0.0, 6.0, 0.0, 0.0, 5.5, 1.0, 0.0];
        sc.refit(&pos1, &[]);
        let mut static_nodes = vec![0.0f32; sc.bvh.nodes.len() * 8];
        let mut motion_nodes = vec![0.0f32; sc.bvh.nodes.len() * 8];
        export_bvh2_nodes_motion_slice(&sc, &mut static_nodes, 0.0);
        export_bvh2_nodes_motion_slice(&sc, &mut motion_nodes, 1.0);
        assert!(static_nodes[0] >= 4.99 && static_nodes[4] >= 5.99, "static AABB x=[{}, {}]", static_nodes[0], static_nodes[4]);
        assert!(motion_nodes[0] <= 0.01 && motion_nodes[4] >= 5.99, "motion union AABB x=[{}, {}]", motion_nodes[0], motion_nodes[4]);
    }

    #[test]
    fn denoise_variance_boost_rows_parity_and_sss_wrap_direct() {
        let (w, h) = (12usize, 10usize);
        let n = w * h;
        let mut accum = vec![0.0f32; n * 4];
        let mut aov = vec![0.0f32; n * AOV_STRIDE];
        for y in 0..h {
            for x in 0..w {
                let i = y * w + x;
                let v = 0.2 + 0.05 * ((x + y) as f32) + if (x ^ y) & 1 == 1 { 0.4 } else { 0.0 };
                accum[i * 4] = v;
                accum[i * 4 + 1] = v * 0.8;
                accum[i * 4 + 2] = v * 0.5;
                accum[i * 4 + 3] = 1.0;
                aov[i * AOV_STRIDE] = 0.8;
                aov[i * AOV_STRIDE + 1] = 0.7;
                aov[i * AOV_STRIDE + 2] = 0.6;
                aov[i * AOV_STRIDE + 5] = 1.0;
                aov[i * AOV_STRIDE + 6] = 1.0;
            }
        }
        let spp = 1.0f32;
        let mut full = vec![0.0f32; n * 4];
        post::denoise(&accum, &aov, &mut full, w, h, spp, 3);

        let mut col = vec![0.0f32; n * 4];
        let mut tmp = vec![0.0f32; n * 4];
        let mut alb = vec![0.0f32; n * 4];
        let mut nrm = vec![0.0f32; n * 4];
        let mut sliced = vec![0.0f32; n * 4];
        for (y0, y1) in [(0, 5), (5, h)] {
            post::denoise_prep_rows(&accum, &aov, &mut col, &mut alb, &mut nrm, w, h, y0, y1, spp);
        }
        for (y0, y1) in [(0, 5), (5, h)] {
            post::denoise_variance_boost_rows(&col, &nrm, &mut tmp, w, h, y0, y1);
        }
        col.copy_from_slice(&tmp);
        let mut scale_inv2 = 1.0f32;
        for p in 0..3 {
            let step = 1isize << p;
            for (y0, y1) in [(0, 5), (5, h)] {
                post::denoise_step_rows(&col, &alb, &nrm, &mut tmp, w, h, y0, y1, step, scale_inv2, false);
            }
            for (y0, y1) in [(0, 5), (5, h)] {
                post::denoise_step_rows(&tmp, &alb, &nrm, &mut col, w, h, y0, y1, step, scale_inv2, true);
            }
            scale_inv2 *= 2.8;
        }
        for (y0, y1) in [(0, 5), (5, h)] {
            post::denoise_remod_rows(&col, &alb, &nrm, &mut sliced, w, h, y0, y1);
        }
        for i in 0..n * 4 {
            assert!((full[i] - sliced[i]).abs() < 1e-5, "boost mismatch at {i}: full={} sliced={}", full[i], sliced[i]);
        }

        // SSS wrap direct illumination should gather light from behind the terminator (cos < 0)
        let (t_q, a_q) = quad(0.0, 4.0, 0);
        let light = Light {
            kind: 0,
            pos: v3(0.0, -0.35, 1.0),
            color: v3(12.0, 8.0, 6.0),
            dir: V3::ZERO,
            radius: 0.0,
            param0: 0.0,
            param1: 0.0,
            area_u: V3::ZERO,
        };
        let mut sc_no_sss = Scene::new(
            t_q.clone(),
            a_q.clone(),
            vec![Material { base: V3::ONE, rough: 1.0, subsurface: 0.0, ..Material::default() }],
            vec![light],
        );
        let mut sc_sss = Scene::new(
            t_q,
            a_q,
            vec![Material { base: V3::ONE, rough: 1.0, subsurface: 1.0, ..Material::default() }],
            vec![light],
        );
        sc_no_sss.env = Env::sky(0.0, V3::ZERO, V3::ZERO, V3::ZERO);
        sc_sss.env = Env::sky(0.0, V3::ZERO, V3::ZERO, V3::ZERO);
        let n_dir = v3(0.0, 1.0, 0.0);
        let t1 = v3(1.0, 0.0, 0.0);
        let t2 = v3(0.0, 0.0, 1.0);
        let v_dir = v3(0.0, 1.0, 0.0);
        let sh_off = Shade::new(&sc_no_sss.mats[0], n_dir, t1, t2, n_dir, v_dir);
        let sh_on = Shade::new(&sc_sss.mats[0], n_dir, t1, t2, n_dir, v_dir);
        let mut rng_off = Sampler::new(0, 0, 0, 7);
        let mut rng_on = Sampler::new(0, 0, 0, 7);
        let d_off = sc_no_sss.direct(V3::ZERO, n_dir, &sh_off, v_dir, &mut rng_off);
        let d_on = sc_sss.direct(V3::ZERO, n_dir, &sh_on, v_dir, &mut rng_on);
        assert!(d_off.lum() < 1e-6, "non-SSS direct light behind terminator should be 0, got {:?}", d_off);
        assert!(d_on.x > 0.05 && d_on.y > 0.02, "SSS wrap should illuminate behind terminator, got {:?}", d_on);
    }

    #[test]
    fn bvh_axis_aligned_bound_ray_hits_without_nan() {
        let n = v3(0.0, 0.0, 1.0);
        let tris = vec![TriGeom { p0: v3(0.0, 0.0, 0.0), e1: v3(2.0, 0.0, 0.0), e2: v3(0.0, 2.0, 0.0) }];
        let attrs = vec![TriAttr {
            n0: n, n1: n, n2: n,
            uv0: [0.0, 0.0], uv1: [1.0, 0.0], uv2: [0.0, 1.0],
            tangent: v3(1.0, 0.0, 0.0), b_sign: 1.0, mat: 0, area: 2.0,
        }];
        let bvh = crate::bvh::Bvh::build(tris, attrs);
        let hit = bvh.intersect(v3(0.0, 0.5, 2.0), v3(0.0, 0.0, -1.0), 100.0);
        assert!(hit.is_some(), "axis-aligned ray lying on AABB x=0 bound must still hit");
        assert!(bvh.occluded(v3(0.0, 0.5, 2.0), v3(0.0, 0.0, -1.0), 100.0));
    }

    #[test]
    fn grazing_normal_map_does_not_go_pitch_black() {
        // Horizontal quad on y=0 with normal +Y and tangent +X; steep tangent normal pushes ns toward -X
        let (t_q, a_q) = quad(0.0, 2.0, 0);
        let mut sc = Scene::new(
            t_q,
            a_q,
            vec![Material { base: v3(0.8, 0.8, 0.8), rough: 0.6, normal_tex: 0, normal_scale: 1.5, ..Material::default() }],
            vec![Light {
                kind: 1,
                pos: V3::ZERO,
                color: v3(3.0, 3.0, 3.0),
                dir: v3(-0.2, 0.98, 0.0).norm(),
                radius: 0.0,
                param0: 0.0,
                param1: 0.0,
                area_u: V3::ZERO,
            }],
        );
        sc.textures.data.extend_from_slice(&[3u8, 128, 134, 255]);
        sc.textures.metas.push(crate::tex::TexMeta {
            offset: 0, w: 1, h: 1, srgb: false, channel: 0, wrap_s: 0, wrap_t: 0, nearest: true,
            uv_mat: [1.0, 0.0, 0.0, 1.0, 0.0, 0.0],
        });
        sc.env = Env::sky(0.5, V3::ZERO, v3(0.4, 0.4, 0.4), v3(0.4, 0.4, 0.4));
        let mut rng = Sampler::new(1, 1, 0, 5);
        // Grazing view from +X, slightly +Y: v.dot(ng) > 0, while steep normal map tilts ns toward -X (v.dot(ns) < 0)
        let d = v3(-0.98, -0.2, 0.0).norm();
        let o = v3(0.0, 0.0, 0.0) - d * 2.0;
        let params = RenderParams { spp: 1, seed: 1, sample_offset: 0, max_bounces: 2, clamp: 10.0, adaptive_threshold: 0.0 };
        let smp = sc.trace(o, d, &mut rng, &params);
        assert!(smp.rad.lum() > 0.01, "grazing normal-mapped hit must stay lit instead of black, got {:?}", smp.rad);
    }

    #[test]
    fn denoiser_blocks_nan_normal_propagation() {
        let (w, h) = (3usize, 3usize);
        let n = w * h;
        let mut col_in = vec![0.0f32; n * 4];
        let mut alb = vec![1.0f32; n * 4];
        let mut nrm = vec![0.0f32; n * 4];
        for i in 0..n {
            col_in[i * 4] = 0.5;
            col_in[i * 4 + 1] = 0.5;
            col_in[i * 4 + 2] = 0.5;
            col_in[i * 4 + 3] = 1.0;
            alb[i * 4 + 3] = 1.0;
            nrm[i * 4 + 2] = 1.0;
            nrm[i * 4 + 3] = 1.0;
        }
        // Inject a NaN normal at neighbor pixel (0, 1)
        let bad = 1 * w + 0;
        nrm[bad * 4] = f32::NAN;
        nrm[bad * 4 + 2] = f32::NAN;
        let mut col_out = vec![0.0f32; n * 4];
        crate::post::denoise_step_rows(&col_in, &alb, &nrm, &mut col_out, w, h, 0, h, 1, 1.0, false);
        let center = (1 * w + 1) * 4;
        assert!(col_out[center].is_finite(), "center pixel must remain finite despite NaN neighbor");
    }

    #[test]
    fn volume_sky_escape_no_double_attenuation_and_hg_phase_uses_scatter_angle() {
        let mut sc = Scene::new(vec![], vec![], vec![Material::default()], vec![]);
        sc.env = Env::sky(1.0, v3(2.0, 2.0, 2.0), v3(2.0, 2.0, 2.0), v3(2.0, 2.0, 2.0));
        sc.vol = Volume { density: 0.4, color: v3(1.0, 1.0, 1.0), anisotropy: 0.75, max_dist: 4.0, ..Default::default() };
        let params = RenderParams { spp: 1, seed: 3, sample_offset: 0, max_bounces: 2, clamp: 20.0, adaptive_threshold: 0.0 };
        let mut hits_env = 0u32;
        let mut sum = 0.0f32;
        for i in 0..32u32 {
            let mut rng = Sampler::new(i, 0, 0, 3);
            let smp = sc.trace(V3::ZERO, v3(0.0, 0.0, -1.0), &mut rng, &params);
            if smp.rad.x > 0.0 {
                hits_env += 1;
                sum += smp.rad.x;
            }
        }
        assert!(hits_env > 0, "homogeneous volume rays should reach constant sky");
        let mean_escaped = sum / hits_env as f32;
        // Constant radiance sky = 2.0 with albedo = 1.0 must remain close to 2.0 (white furnace), not exp(-0.4*4)*2 = 0.404
        assert!(mean_escaped > 1.5, "volume escape double-attenuated: {}", mean_escaped);
        assert!(hg_phase(-0.5, 0.75) < hg_phase(1.0, 0.75));
    }

    #[test]
    fn beer_lambert_uses_entering_medium_when_hitting_opaque_interior_surface() {
        // Glass entry wall at z = 0 (attenuation = red-absorbing, dist = 1.0), embedded neutral white wall at z = -2.0 (dist 0)
        let tris = vec![
            TriGeom { p0: v3(-2.0, -2.0, 0.0), e1: v3(4.0, 0.0, 0.0), e2: v3(0.0, 4.0, 0.0) },
            TriGeom { p0: v3(-2.0, -2.0, -2.0), e1: v3(4.0, 0.0, 0.0), e2: v3(0.0, 4.0, 0.0) },
        ];
        let attrs = vec![
            TriAttr { n0: v3(0.0, 0.0, 1.0), n1: v3(0.0, 0.0, 1.0), n2: v3(0.0, 0.0, 1.0), uv0: [0.0; 2], uv1: [1.0, 0.0], uv2: [0.0, 1.0], tangent: v3(1.0, 0.0, 0.0), b_sign: 1.0, mat: 0, area: 8.0 },
            TriAttr { n0: v3(0.0, 0.0, 1.0), n1: v3(0.0, 0.0, 1.0), n2: v3(0.0, 0.0, 1.0), uv0: [0.0; 2], uv1: [1.0, 0.0], uv2: [0.0, 1.0], tangent: v3(1.0, 0.0, 0.0), b_sign: 1.0, mat: 1, area: 8.0 },
        ];
        let glass = Material { base: V3::ONE, rough: 0.02, trans: 1.0, ior: 1.01, attenuation_color: v3(0.1, 1.0, 1.0), attenuation_dist: 1.0, ..Material::default() };
        let interior_emit = Material { emit: v3(1.0, 1.0, 1.0), ..Material::default() };
        let sc = Scene::new(tris, attrs, vec![glass, interior_emit], vec![]);
        let params = RenderParams { spp: 1, seed: 1, sample_offset: 0, max_bounces: 3, clamp: 10.0, adaptive_threshold: 0.0 };
        let mut rng = Sampler::new(0, 0, 2, 11);
        let smp = sc.trace(v3(0.0, 0.0, 1.0), v3(0.0, 0.0, -1.0), &mut rng, &params);
        assert!(smp.rad.y > smp.rad.x * 4.0, "medium absorption from entry wall must tint interior hit green/blue over red: {:?}", smp.rad);
    }

    #[test]
    fn sheen_energy_conservation_keeps_diffuse_plus_sheen_bounded() {
        let mut m = Material { base: v3(0.9, 0.9, 0.9), rough: 0.9, sheen: 1.0, sheen_rough: 0.2, sheen_color: v3(1.0, 1.0, 1.0), ..Material::default() };
        let n = v3(0.0, 1.0, 0.0);
        let (t1, t2) = basis(n);
        let v = v3(0.0, 0.2, 0.98).norm();
        let l = v3(0.0, 0.5, 0.866).norm();
        let sh = Shade::new(&m, n, t1, t2, n, v);
        let val = sh.eval(l, v);
        m.sheen = 0.0;
        let sh_no_sheen = Shade::new(&m, n, t1, t2, n, v);
        let val_no = sh_no_sheen.eval(l, v);
        assert!(val.x < val_no.x + 1.2 && val.x.is_finite(), "sheen should attenuate base diffuse rather than blow up energy: sheen={} base={}", val.x, val_no.x);
    }

    #[test]
    fn shader_vm_tex_coord_3d_noise_voronoi_and_mat_inv_worlds() {
        use crate::node_vm::*;
        // Build OP_TEX_COORD (dst=r0 obj, a0=r1 world, a1=r2 uv, a2=r3 nrm),
        // 3D OP_NOISE (flags=1) -> r4, 3D OP_VORONOI (flags=1, a1=r6 cell_col) -> r5,
        // plus OP_BUMP perturbing p_obj/p_world -> r7
        let ops: Vec<u32> = vec![
            OP_TEX_COORD, 0, 1, 2, 3, 0, 0, 0,
            OP_NOISE, 4, 0, 0, 0, 0, 6, 1,
            OP_VORONOI, 5, 0, 6, 0, 0, 10, 1,
            OP_BUMP, 7, 4, NO_REG, 3, 0, 12, 0,
            OP_SET_OUT, 0, 6, 0, 0, 0, 0, 0,
            OP_SET_OUT, 0, 4, 0, 0, 0, 0, 2,
            OP_SET_OUT, 0, 7, 0, 0, 0, 0, 4,
        ];
        let consts: Vec<f32> = vec![
            // 0..6: tex_coord scale=(2,2,2), off=(1,0,-1)
            2.0, 2.0, 2.0, 1.0, 0.0, -1.0,
            // 6..10: noise3d scale=3.5, detail=4, rough=0.5, seed=9
            3.5, 4.0, 0.5, 9.0,
            // 10..12: voronoi3d scale=4.0, randomness=1.0
            4.0, 1.0,
            // 12..15: bump strength=1.0, dist=0.2, h0_fb=0
            1.0, 0.2, 0.0,
        ];
        let prog = ShaderProgram { ops, consts };
        let tex = TexStore::new();
        let ns = v3(0.0, 1.0, 0.0);
        let t1 = v3(1.0, 0.0, 0.0);
        let t2 = v3(0.0, 0.0, 1.0);
        let view_dir = v3(0.0, 0.7, 0.7).norm();
        // Same UV (0.5, 0.5), different 3D object positions -> 3D noise, 3D voronoi, and 3D bump must differ
        let o1 = eval_shader_vm(&prog, 0.5, 0.5, 0.5, 0.5, v3(0.1, 0.2, 0.3), v3(10.1, 0.2, 0.3), ns, t1, t2, view_dir, &tex).unwrap();
        let o2 = eval_shader_vm(&prog, 0.5, 0.5, 0.5, 0.5, v3(0.9, 1.4, -0.5), v3(10.9, 1.4, -0.5), ns, t1, t2, view_dir, &tex).unwrap();
        assert!(o1.has_base && o1.has_rough && o1.has_normal);
        assert!((o1.base - o2.base).len() > 1e-4, "3D Voronoi color must vary with 3D p_obj even at identical UV");
        assert!((o1.rough - o2.rough).abs() > 1e-4, "3D Noise must vary with 3D p_obj even at identical UV");
        assert!((o1.normal - ns).len() > 1e-4, "3D OP_BUMP must perturb normal via p_obj + t1/t2 * eps");

        // Test OP_TEX_COORD with NO_REG for unused outputs (only normal socket connected -> dst=NO_REG, arg0=NO_REG, arg1=NO_REG, arg2=r0)
        let ops_partial: Vec<u32> = vec![
            OP_TEX_COORD, NO_REG, NO_REG, NO_REG, 0, 0, 0, 0,
            OP_SET_OUT, 0, 0, 0, 0, 0, 0, 0,
        ];
        let prog_partial = ShaderProgram { ops: ops_partial, consts: vec![1.0, 1.0, 1.0, 0.0, 0.0, 0.0] };
        let op = eval_shader_vm(&prog_partial, 0.2, 0.3, 0.2, 0.3, v3(1.0, 2.0, 3.0), v3(5.0, 6.0, 7.0), v3(0.25, 0.5, 0.75), t1, t2, view_dir, &tex).unwrap();
        assert!((op.base - v3(0.25, 0.5, 0.75)).len() < 1e-5, "OP_TEX_COORD with NO_REG dst must still write arg2 normal");

        // Verify Scene.mat_inv_worlds transforms world hit back to object space identically across translated meshes
        let pos_a = vec![
            0.0, 0.0, 0.0,  2.0, 0.0, 0.0,  2.0, 0.0, 2.0,
            0.0, 0.0, 0.0,  2.0, 0.0, 2.0,  0.0, 0.0, 2.0,
        ];
        let pos_b: Vec<f32> = pos_a.chunks_exact(3).flat_map(|c| [c[0] + 100.0, c[1] - 50.0, c[2] + 25.0]).collect();
        let nrm: Vec<f32> = [0.0f32, 1.0, 0.0].repeat(6);
        let uvs = vec![0.0f32; 12];
        let (ta, aa) = build_tris_and_attrs(&pos_a, &nrm, &uvs, &[0, 0], 2);
        let (tb, ab) = build_tris_and_attrs(&pos_b, &nrm, &uvs, &[0, 0], 2);
        let mut sc_a = Scene::new(ta, aa, vec![Material::default()], vec![]);
        let mut sc_b = Scene::new(tb, ab, vec![Material::default()], vec![]);
        let ops_obj: Vec<u32> = vec![
            OP_TEX_COORD, 0, NO_REG, NO_REG, NO_REG, 0, 0, 0,
            OP_NOISE, 1, 0, 0, 0, 0, 6, 1,
            OP_SET_OUT, 0, 1, 0, 0, 0, 0, 0,
        ];
        let consts_obj = vec![1.0, 1.0, 1.0, 0.0, 0.0, 0.0, 3.0, 3.0, 0.5, 11.0];
        sc_a.shader_progs = vec![Some(ShaderProgram { ops: ops_obj.clone(), consts: consts_obj.clone() })];
        sc_b.shader_progs = vec![Some(ShaderProgram { ops: ops_obj, consts: consts_obj })];
        // Inverse of translate(100, -50, 25) is translate(-100, +50, -25)
        sc_b.mat_inv_worlds = vec![[1.0, 0.0, 0.0, -100.0, 0.0, 1.0, 0.0, 50.0, 0.0, 0.0, 1.0, -25.0]];
        let (ma, ..) = sc_a.eval_material_hit(0, &sc_a.bvh.attrs[0], 0.3, 0.4, ns, ns, view_dir);
        let (mb, ..) = sc_b.eval_material_hit(0, &sc_b.bvh.attrs[0], 0.3, 0.4, ns, ns, view_dir);
        assert!((ma.base - mb.base).len() < 1e-4, "mat_inv_worlds must make object-space 3D noise invariant to world translation: {:?} vs {:?}", ma.base, mb.base);
    }

    #[test]
    fn shadow_terminator_offset_and_c1_factor_match_wgsl_and_remove_sawtooth() {
        // 1. Unit checks for eval_shadow_terminator_factor
        let ng = v3(0.0, 1.0, 0.0);
        let ns_flat = ng;
        let wi_up = v3(0.0, 1.0, 0.0);
        assert!((eval_shadow_terminator_factor(ng, ns_flat, wi_up) - 1.0).abs() < 1e-6);

        // Tilted smooth normal ns facing light while geometric normal ng is grazing/behind
        let ns_tilt = v3(0.6, 0.8, 0.0).norm();
        let wi_behind_ng = v3(0.95, -0.312, 0.0).norm(); // ng.dot(wi) < 0, ns.dot(wi) > 0
        assert_eq!(eval_shadow_terminator_factor(ng, ns_tilt, wi_behind_ng), 0.0);
        let wi_grazing = v3(0.99, 0.141, 0.0).norm(); // small positive cos_ng_wi
        let f_graz = eval_shadow_terminator_factor(ng, ns_tilt, wi_grazing);
        assert!(f_graz > 0.0 && f_graz < 1.0, "smooth C^1 attenuation in (0, 1), got {f_graz}");

        // 2. Unit check for eval_shadow_terminator_offset on convex vs flat triangle
        let p0 = v3(-1.0, 0.0, 0.0);
        let p1 = v3(1.0, 0.0, 0.0);
        let p2 = v3(0.0, 0.0, 1.0);
        let pt_mid = (p0 + p1 + p2) / 3.0;
        let n0_conv = v3(-0.5, 0.866, 0.0).norm();
        let n1_conv = v3(0.5, 0.866, 0.0).norm();
        let n2_conv = v3(0.0, 0.866, 0.5).norm();
        let off_conv = eval_shadow_terminator_offset(pt_mid, ng, p0, p1, p2, n0_conv, n1_conv, n2_conv, 1.0 / 3.0, 1.0 / 3.0, 1.0 / 3.0, 0.5);
        assert!(off_conv.dot(ng) > 1e-3, "convex vertex normals must produce positive outward offset: {:?}", off_conv);

        // Concave normals (tilting inward) -> must clamp to zero
        let off_conc = eval_shadow_terminator_offset(pt_mid, ng, p0, p1, p2, -n0_conv, -n1_conv, -n2_conv, 1.0 / 3.0, 1.0 / 3.0, 1.0 / 3.0, 0.5);
        assert!(off_conc.dot(ng) <= 1e-6);

        // Flat normals -> zero offset
        let off_flat = eval_shadow_terminator_offset(pt_mid, ng, p0, p1, p2, ng, ng, ng, 1.0 / 3.0, 1.0 / 3.0, 1.0 / 3.0, 0.5);
        assert!(off_flat.len() < 1e-6);
    }

    #[test]
    fn random_walk_sss_transmits_chromatic_energy_and_keeps_wrap_fallback() {
        // Build a closed unit-ish sphere with red-dominant SSS (radius=[1.0, 0.15, 0.05], scale=0.4)
        // Lit from behind (-Z) by a strong point light; camera looks from +Z
        let (t_s, a_s) = sphere(v3(0.0, 0.0, 0.0), 0.6, 0);
        let mut mat_row = [0.0f32; MAT_STRIDE];
        mat_row[0] = 0.9; mat_row[1] = 0.85; mat_row[2] = 0.8; // base
        mat_row[4] = 0.7; // rough
        mat_row[9] = 1.4; // ior
        mat_row[10] = 1.0; // opacity
        mat_row[11..16].copy_from_slice(&[-1.0; 5]);
        mat_row[23] = 1.0; mat_row[24] = 0.15; mat_row[25] = 0.05; // sss_radius (red travels furthest)
        mat_row[26] = 0.4; // sss_scale
        mat_row[29] = 1.0; // subsurface = 1.0
        mat_row[39] = 0.25; // sss_anisotropy
        let mats = parse_materials(&mat_row, 1);
        assert!((mats[0].sss_radius.x - 1.0).abs() < 1e-5 && (mats[0].sss_radius.z - 0.05).abs() < 1e-5);
        assert!((mats[0].sss_scale - 0.4).abs() < 1e-5);
        assert!((mats[0].sss_anisotropy - 0.25).abs() < 1e-5);

        let back_light = Light {
            kind: 0,
            pos: v3(0.0, 0.0, -1.6),
            color: V3::splat(60.0),
            dir: V3::ZERO,
            radius: 0.2,
            param0: 0.0,
            param1: 0.0,
            area_u: V3::ZERO,
        };
        let mut sc = Scene::new(t_s.clone(), a_s.clone(), mats, vec![back_light]);
        sc.env = Env::sky(0.0, V3::ZERO, V3::ZERO, V3::ZERO);
        sc.cam = Camera {
            origin: v3(0.0, 0.0, 2.0),
            fwd: v3(0.0, 0.0, -1.0),
            right: v3(0.7, 0.0, 0.0),
            up: v3(0.0, 0.7, 0.0),
            aperture: 0.0,
            focus: 2.0,
            ortho: false,
            shutter: 0.0,
        };
        let (w, h) = (16usize, 16usize);
        let (mut acc_walk, mut aov_walk) = (vec![0.0; w * h * 4], vec![0.0; w * h * AOV_STRIDE]);
        let p_walk = RenderParams { spp: 16, seed: 13, max_bounces: 4, clamp: 50.0, adaptive_threshold: 0.0, ..RenderParams::default() };
        sc.render_rows(&mut acc_walk, &mut aov_walk, w, h, 0, h, 0, &p_walk);

        let mut sum_rgb = V3::ZERO;
        for i in 0..w * h {
            sum_rgb = sum_rgb + v3(acc_walk[i * 4], acc_walk[i * 4 + 1], acc_walk[i * 4 + 2]);
        }
        let mean_rgb = sum_rgb / (w * h * 16) as f32;
        assert!(mean_rgb.x > 0.05 && mean_rgb.is_finite(), "Random-Walk SSS should transmit backlight through sphere: {:?}", mean_rgb);
        assert!(mean_rgb.x > mean_rgb.z * 1.5, "Chromatic SSS radius [1.0, 0.15, 0.05] must transmit more red than blue: {:?}", mean_rgb);

        // Verify white furnace energy conservation with Random-Walk SSS enabled (base=1.0, subsurface=1.0)
        let mut sc_furnace = Scene::new(
            t_s,
            a_s,
            vec![Material {
                base: V3::ONE,
                metal: 0.0,
                rough: 1.0,
                ior: 1.0,
                subsurface: 1.0,
                sss_radius: v3(0.4, 0.4, 0.4),
                sss_scale: 0.5,
                sss_anisotropy: 0.0,
                ..Material::default()
            }],
            vec![],
        );
        sc_furnace.env = Env::sky(1.0, V3::ONE, V3::ONE, V3::ONE);
        sc_furnace.cam = sc.cam;
        let (mut af, mut gf) = (vec![0.0; w * h * 4], vec![0.0; w * h * AOV_STRIDE]);
        let p_f = RenderParams { spp: 32, seed: 5, max_bounces: 4, clamp: 1e9, adaptive_threshold: 0.0, ..RenderParams::default() };
        sc_furnace.render_rows(&mut af, &mut gf, w, h, 0, h, 0, &p_f);
        let center_f = af[(8 * w + 8) * 4] / 32.0;
        assert!(center_f > 0.65 && center_f < 1.15, "Random-Walk SSS white furnace center energy {center_f}");

        // Verify max_bounces < 2 keeps existing wrap fallback on backlit quad
        let (t_q, a_q) = quad(0.0, 4.0, 0);
        let light_wrap = Light {
            kind: 0,
            pos: v3(0.0, -0.35, 1.0),
            color: v3(12.0, 8.0, 6.0),
            dir: V3::ZERO,
            radius: 0.0,
            param0: 0.0,
            param1: 0.0,
            area_u: V3::ZERO,
        };
        let mut sc_wrap = Scene::new(
            t_q,
            a_q,
            vec![Material { base: V3::ONE, rough: 1.0, subsurface: 1.0, ..Material::default() }],
            vec![light_wrap],
        );
        sc_wrap.env = Env::sky(0.0, V3::ZERO, V3::ZERO, V3::ZERO);
        let mut rng_w = Sampler::new(0, 0, 0, 7);
        let smp_wrap = sc_wrap.trace(
            v3(0.0, 2.0, 0.0),
            v3(0.0, -1.0, 0.0),
            &mut rng_w,
            &RenderParams { spp: 1, seed: 7, max_bounces: 1, clamp: 50.0, adaptive_threshold: 0.0, ..RenderParams::default() },
        );
        assert!(smp_wrap.rad.x > 0.05, "max_bounces < 2 must keep wrap fallback illumination, got {:?}", smp_wrap.rad);
    }

    #[test]
    fn cpu_tlas_instanced_raytrace_matches_flattened_world_scene() {
        let (q_tris, q_attrs) = quad(0.0, 0.8, 0);
        // Build a 1-BLAS cube/quad mesh instanced 3 times (including mirrored det<0 instance, mat_override, tint)
        let mut blas_tris = Vec::new();
        let mut blas_attrs = Vec::new();
        // Front face quad at z=0 (+Z normal)
        let mk_tri = |p0: V3, p1: V3, p2: V3| {
            let e1 = p1 - p0;
            let e2 = p2 - p0;
            let n = e1.cross(e2).norm();
            let area = 0.5 * e1.cross(e2).len();
            (
                TriGeom { p0, e1, e2 },
                TriAttr {
                    n0: n, n1: n, n2: n,
                    uv0: [0.0, 0.0], uv1: [1.0, 0.0], uv2: [0.0, 1.0],
                    tangent: V3::ZERO, b_sign: 1.0, mat: 0, area,
                },
            )
        };
        let t1 = mk_tri(v3(-0.5, -0.5, 0.0), v3(0.5, -0.5, 0.0), v3(0.5, 0.5, 0.0));
        let t2 = mk_tri(v3(-0.5, -0.5, 0.0), v3(0.5, 0.5, 0.0), v3(-0.5, 0.5, 0.0));
        blas_tris.extend([t1.0, t2.0]);
        blas_attrs.extend([t1.1, t2.1]);

        let blas_bvh = Bvh::build(blas_tris.clone(), blas_attrs.clone());
        let (lmin, lmax) = blas_bvh.bounds();
        let local_min = [lmin.x, lmin.y, lmin.z];
        let local_max = [lmax.x, lmax.y, lmax.z];

        let mats = vec![
            Material { base: v3(0.8, 0.3, 0.2), rough: 0.6, ..Material::default() },
            Material { base: v3(0.2, 0.7, 0.9), rough: 0.4, ..Material::default() },
        ];
        let lights = vec![Light {
            kind: 1,
            pos: V3::ZERO,
            color: v3(2.5, 2.5, 2.5),
            dir: v3(0.2, 0.4, 1.0).norm(),
            radius: 0.0,
            param0: 0.0,
            param1: 0.0,
            area_u: V3::ZERO,
        }];

        let specs: [([f32; 16], i32, V3); 3] = [
            (
                [1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, -1.3, 0.0, 0.0, 1.0],
                -1,
                v3(1.0, 1.0, 1.0),
            ),
            (
                [1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 1.0],
                1,
                v3(0.5, 1.0, 0.5),
            ),
            (
                // Mirrored negative-X scale (det < 0)
                [-1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 1.3, 0.0, 0.0, 1.0],
                -1,
                v3(1.0, 1.0, 1.0),
            ),
        ];

        // 1. Pure instanced CpuTlas scene (`sc_tlas.bvh.tris.is_empty()`)
        let mut cpu_insts = Vec::new();
        for (m4, mat_ov, tint) in &specs {
            let (inv, det) = crate::tlas::invert_affine_4x4_to_3x4(m4).unwrap();
            let (wmin, wmax) = crate::tlas::transform_aabb(local_min, local_max, m4, None, 0.0);
            cpu_insts.push(CpuInstance {
                blas_idx: 0,
                m4: *m4,
                prev_m4: *m4,
                has_prev: false,
                inv_m4: inv,
                normal_m3: [inv[0], inv[4], inv[8], inv[1], inv[5], inv[9], inv[2], inv[6], inv[10]],
                mat_override: *mat_ov,
                tint: *tint,
                det_sign: if det < 0.0 { -1.0 } else { 1.0 },
                world_min: v3(wmin[0], wmin[1], wmin[2]),
                world_max: v3(wmax[0], wmax[1], wmax[2]),
                local_min,
                local_max,
            });
        }
        let cpu_tlas = CpuTlas::build(
            vec![CpuBlas { bvh: blas_bvh, uv1s: Vec::new(), vcols: Vec::new() }],
            cpu_insts,
        );
        let mut sc_tlas = Scene::new(Vec::new(), Vec::new(), mats.clone(), lights.clone());
        sc_tlas.set_cpu_tlas(Some(cpu_tlas));
        assert!(sc_tlas.bvh.tris.is_empty(), "CpuTlas scene must NOT expand instances into world tris");

        // 2. Flattened world scene with identical instances + tint baked into extra materials
        let mut flat_mats = mats.clone();
        let mut flat_tris = Vec::new();
        let mut flat_attrs = Vec::new();
        for (m4, mat_ov, tint) in &specs {
            let (_, det) = crate::tlas::invert_affine_4x4_to_3x4(m4).unwrap();
            let flip = det < 0.0;
            let inv_m3 = crate::tlas::invert_affine_4x4_to_3x4(m4).unwrap().0;
            let nm = [inv_m3[0], inv_m3[4], inv_m3[8], inv_m3[1], inv_m3[5], inv_m3[9], inv_m3[2], inv_m3[6], inv_m3[10]];
            let base_mid = if *mat_ov >= 0 { *mat_ov as usize } else { 0 };
            let mut m_tinted = mats[base_mid];
            m_tinted.base = m_tinted.base.mulv(*tint);
            let tinted_id = flat_mats.len() as u32;
            flat_mats.push(m_tinted);
            for (g, a) in blas_tris.iter().zip(blas_attrs.iter()) {
                let p0 = xform_point_col4(m4, g.p0);
                let mut p1 = xform_point_col4(m4, g.p0 + g.e1);
                let mut p2 = xform_point_col4(m4, g.p0 + g.e2);
                let n0 = xform_normal_m3(&nm, a.n0);
                let mut n1 = xform_normal_m3(&nm, a.n1);
                let mut n2 = xform_normal_m3(&nm, a.n2);
                if flip {
                    std::mem::swap(&mut p1, &mut p2);
                    std::mem::swap(&mut n1, &mut n2);
                }
                let e1 = p1 - p0;
                let e2 = p2 - p0;
                flat_tris.push(TriGeom { p0, e1, e2 });
                flat_attrs.push(TriAttr {
                    n0, n1, n2,
                    uv0: a.uv0, uv1: a.uv1, uv2: a.uv2,
                    tangent: V3::ZERO, b_sign: 1.0,
                    mat: tinted_id,
                    area: 0.5 * e1.cross(e2).len(),
                });
            }
        }
        let mut sc_flat = Scene::new(flat_tris, flat_attrs, flat_mats, lights);
        let cam = Camera {
            origin: v3(0.0, 0.0, 4.0),
            fwd: v3(0.0, 0.0, -1.0),
            right: v3(2.2, 0.0, 0.0),
            up: v3(0.0, 1.1, 0.0),
            aperture: 0.0, focus: 4.0, ortho: false, shutter: 0.0,
        };
        let env = Env::sky(0.0, V3::ZERO, V3::ZERO, V3::ZERO);
        sc_tlas.env = env;
        sc_flat.env = Env::sky(0.0, V3::ZERO, V3::ZERO, V3::ZERO);
        sc_tlas.cam = cam;
        sc_flat.cam = cam;

        let (w, h) = (32, 16);
        let params = RenderParams { spp: 4, seed: 11, max_bounces: 2, clamp: 50.0, adaptive_threshold: 0.0, ..RenderParams::default() };
        let (mut a_t, mut g_t) = (vec![0.0; w * h * 4], vec![0.0; w * h * AOV_STRIDE]);
        let (mut a_f, mut g_f) = (vec![0.0; w * h * 4], vec![0.0; w * h * AOV_STRIDE]);
        sc_tlas.render_rows(&mut a_t, &mut g_t, w, h, 0, h, 0, &params);
        sc_flat.render_rows(&mut a_f, &mut g_f, w, h, 0, h, 0, &params);

        let mut max_diff = 0.0f32;
        let mut hit_count = 0usize;
        for i in 0..w * h * 4 {
            let d = (a_t[i] / 4.0 - a_f[i] / 4.0).abs();
            if d > max_diff { max_diff = d; }
            if i % 4 == 0 && a_t[i] > 0.05 { hit_count += 1; }
        }
        assert!(hit_count > 10, "expected rendered instanced hits, got {hit_count}");
        assert!(max_diff < 1e-3, "CpuTlas vs flattened world pixel maxDiff={max_diff}");
        let _ = (q_tris, q_attrs);
    }

    #[test]
    fn thin_walled_glass_transmits_straight_without_refraction_shift() {
        // Place a red diffuse target behind a tilted thin-walled glass slab at z=0
        let mut tris = Vec::new();
        let mut attrs = Vec::new();
        // Tilted thin-wall glass quad at z=0 (tilted 35 deg around X so solid glass would refract ray downward)
        let tilt = 0.6f32;
        let (st, ct) = (tilt.sin(), tilt.cos());
        let xf = |x: f32, y: f32| v3(x, y * ct, y * st);
        let g0 = xf(-2.0, -2.0);
        let g1 = xf(2.0, -2.0);
        let g2 = xf(2.0, 2.0);
        let g3 = xf(-2.0, 2.0);
        let gn = (g1 - g0).cross(g2 - g0).norm();
        let push_tri = |tris: &mut Vec<TriGeom>, attrs: &mut Vec<TriAttr>, a: V3, b: V3, c: V3, n: V3, mat: u32| {
            let e1 = b - a;
            let e2 = c - a;
            tris.push(TriGeom { p0: a, e1, e2 });
            attrs.push(TriAttr {
                n0: n, n1: n, n2: n,
                uv0: [0.0, 0.0], uv1: [1.0, 0.0], uv2: [0.0, 1.0],
                tangent: V3::ZERO, b_sign: 1.0, mat, area: 0.5 * e1.cross(e2).len(),
            });
        };
        push_tri(&mut tris, &mut attrs, g0, g1, g2, gn, 0);
        push_tri(&mut tris, &mut attrs, g0, g2, g3, gn, 0);

        // Small bright emissive strip strictly along z-axis at (x in -0.25..0.25, y in -0.25..0.25, z=-4.0)
        // A refracting tilted thick-wall slab would bend the z-axis ray off-target, missing the tiny strip!
        let e0 = v3(-0.22, -0.22, -4.0);
        let e1 = v3(0.22, -0.22, -4.0);
        let e2 = v3(0.22, 0.22, -4.0);
        let e3 = v3(-0.22, 0.22, -4.0);
        let en = v3(0.0, 0.0, 1.0);
        push_tri(&mut tris, &mut attrs, e0, e1, e2, en, 1);
        push_tri(&mut tris, &mut attrs, e0, e2, e3, en, 1);

        let mut m_raw = vec![0.0f32; MAT_STRIDE * 2];
        // Material 0: thin-walled glass via slot 39 = -1.0, transmission = 1.0, ior = 1.5, rough = 0.0, tint = (0.5, 0.9, 1.0)
        m_raw[0] = 0.5; m_raw[1] = 0.9; m_raw[2] = 1.0;
        m_raw[4] = 0.0; m_raw[8] = 1.0; m_raw[9] = 1.5; m_raw[10] = 1.0;
        m_raw[11..16].copy_from_slice(&[-1.0; 5]);
        m_raw[39] = -1.0;
        // Material 1: bright emissive target
        let b1 = MAT_STRIDE;
        m_raw[b1 + 5] = 4.0; m_raw[b1 + 6] = 2.0; m_raw[b1 + 7] = 1.0; m_raw[b1 + 10] = 1.0;
        m_raw[b1 + 11..b1 + 16].copy_from_slice(&[-1.0; 5]);

        let mats = parse_materials(&m_raw, 2);
        assert!(mats[0].thin_walled, "parse_materials must decode slot 39 < -0.5 as thin_walled");
        assert!(!mats[1].thin_walled);

        let mut sc_thin = Scene::new(tris.clone(), attrs.clone(), mats.clone(), vec![]);
        sc_thin.env = Env::sky(0.0, V3::ZERO, V3::ZERO, V3::ZERO);
        let mut mats_solid = mats;
        mats_solid[0].thin_walled = false;
        let mut sc_solid = Scene::new(tris, attrs, mats_solid, vec![]);
        sc_solid.env = Env::sky(0.0, V3::ZERO, V3::ZERO, V3::ZERO);

        let params = RenderParams { spp: 1, seed: 7, max_bounces: 4, clamp: 100.0, adaptive_threshold: 0.0, ..RenderParams::default() };
        let (mut sum_thin, mut sum_solid) = (V3::ZERO, V3::ZERO);
        for s in 0..32u32 {
            let mut rng_t = Sampler::new(0, 0, s, 7);
            let mut rng_s = Sampler::new(0, 0, s, 7);
            sum_thin = sum_thin + sc_thin.trace(v3(0.0, 0.0, 2.0), v3(0.0, 0.0, -1.0), &mut rng_t, &params).rad;
            sum_solid = sum_solid + sc_solid.trace(v3(0.0, 0.0, 2.0), v3(0.0, 0.0, -1.0), &mut rng_s, &params).rad;
        }
        let mean_thin = sum_thin / 32.0;
        let mean_solid = sum_solid / 32.0;
        assert!(mean_thin.x > 1.2 && mean_thin.y > 1.0, "Thin-walled glass must transmit straight to emissive target, got {:?}", mean_thin);
        assert!(mean_solid.x < 0.25, "Solid tilted refractive glass should bend ray away from small target, got {:?}", mean_solid);
    }

    #[test]
    fn false_color_ev_mapping_order_and_range() {
        // Test exposure EV stops: -10 (deep blue/violet), 0 (mid-grey 0.48 sRGB), +6.5 (clipped red)
        let samples = [
            0.0f32, 0.0, 0.0, 1.0,                  // EV -10 -> sRGB ~(0.05, 0.00, 0.16)
            0.18, 0.18, 0.18, 1.0,                  // EV 0   -> sRGB ~(0.48, 0.48, 0.48)
            0.72, 0.72, 0.72, 1.0,                  // EV +2  -> sRGB ~(0.95, 0.88, 0.12)
            20.0, 20.0, 20.0, 1.0,                  // EV +6.5 -> sRGB ~(0.96, 0.06, 0.06)
        ];
        let mut rgba = vec![0u8; 16];
        post::tonemap(&samples, &mut rgba, 1.0, 4);

        // Pixel 0 (EV -10): B > R, very dark
        assert!(rgba[2] > rgba[0] && rgba[2] > 20 && rgba[1] <= 2, "EV -10 px={:?}", &rgba[0..4]);
        // Pixel 1 (EV 0): neutral grey ~122 (0.48 * 255 = 122.4)
        assert!((rgba[4] as i32 - 122).abs() <= 2 && rgba[4] == rgba[5] && rgba[5] == rgba[6], "EV 0 px={:?}", &rgba[4..8]);
        // Pixel 2 (EV +2): yellow (high R, G, low B)
        assert!(rgba[8] > 235 && rgba[9] > 215 && rgba[10] < 40, "EV +2 px={:?}", &rgba[8..12]);
        // Pixel 3 (EV +6.5): red clip (high R, very low G/B)
        assert!(rgba[12] > 235 && rgba[13] < 25 && rgba[14] < 25, "EV +6.5 px={:?}", &rgba[12..16]);
    }

    #[test]
    fn aud_rnd_04_bake_combined_no_double_count_and_metal_zero_diffuse() {
        let mk_tri = |a: V3, b: V3, c: V3| {
            let e1 = b - a;
            let e2 = c - a;
            let n = e1.cross(e2).norm();
            (
                TriGeom { p0: a, e1, e2 },
                TriAttr {
                    n0: n, n1: n, n2: n,
                    uv0: [0.0, 0.0], uv1: [1.0, 0.0], uv2: [0.0, 1.0],
                    tangent: V3::ZERO, b_sign: 1.0, mat: 0, area: 0.5 * e1.cross(e2).len(),
                },
            )
        };
        let t0 = mk_tri(v3(-2.0, 0.0, -2.0), v3(2.0, 0.0, -2.0), v3(2.0, 0.0, 2.0));
        let t1 = mk_tri(v3(-2.0, 0.0, -2.0), v3(2.0, 0.0, 2.0), v3(-2.0, 0.0, 2.0));
        let tris = vec![t0.0, t1.0];
        let attrs = vec![t0.1, t1.1];
        let mut m = Material::default();
        m.base = v3(0.5, 0.5, 0.5);
        m.rough = 0.9;
        m.metal = 0.0;
        m.ior = 1.0;
        m.specular_intensity = 0.0;
        let mut sc = Scene::new(tris, attrs, vec![m], vec![]);
        let env_rgb = vec![1.0f32; 8 * 4 * 3];
        sc.env.intensity = 1.0;
        sc.env.set_image(&env_rgb, 8, 4);

        let tgt_pos = [
            -2.0, 0.0, -2.0,  2.0, 0.0, -2.0,  2.0, 0.0, 2.0,
            -2.0, 0.0, -2.0,  2.0, 0.0, 2.0,  -2.0, 0.0, 2.0,
        ];
        let tgt_nrm = [0.0, 1.0, 0.0].repeat(6);
        let tgt_uv = [0.0, 0.0, 1.0, 0.0, 1.0, 1.0, 0.0, 0.0, 1.0, 1.0, 0.0, 1.0];
        let mut out_rgba = vec![0u8; 8 * 8 * 4];
        let mut out_cov = vec![0u8; 8 * 8];
        bake::bake_rows(
            &sc, &tgt_pos, &tgt_nrm, &tgt_uv, 2, 8, 8, 0, 8,
            &mut out_rgba, &mut out_cov, bake::BAKE_COMBINED, 16, 0.0, 0.0,
            v3(-2.0, -1.0, -2.0), v3(2.0, 1.0, 2.0),
        );
        let c = (4 * 8 + 4) * 4;
        let srgb_to_lin = |u: u8| {
            let s = u as f32 / 255.0;
            if s <= 0.04045 { s / 12.92 } else { ((s + 0.055) / 1.055).powf(2.4) }
        };
        let baked_lin = srgb_to_lin(out_rgba[c]);
        // Uniform unit HDRI over diffuse plane base=0.5 should bake near 0.50, NOT ~0.75-1.00 doubled!
        assert!(baked_lin < 0.62 && baked_lin > 0.35, "BAKE_COMBINED double-counted HDRI: baked_lin={baked_lin}");

        // Pure metal with black env + lit side wall must get 0 diffuse indirect bounce (1 - metal == 0)
        sc.mats[0].metal = 1.0;
        sc.mats[0].base = v3(0.8, 0.8, 0.8);
        sc.mats[0].ior = 1.5;
        sc.mats[0].specular_intensity = 1.0;
        let mut out_metal = vec![0u8; 8 * 8 * 4];
        let mut cov2 = vec![0u8; 8 * 8];
        sc.env = Env::sky(0.0, V3::ZERO, V3::ZERO, V3::ZERO);
        sc.lights = vec![Light {
            kind: 1,
            pos: V3::ZERO,
            dir: v3(0.0, -1.0, 0.0),
            color: v3(5.0, 5.0, 5.0),
            radius: 0.0,
            param0: -1.0,
            param1: -1.0,
            area_u: V3::ZERO,
        }];
        // Overhead directional light with rough=0.9 metal baked directly under point -> specular direct is valid,
        // wait: test metal diffuse=(1-metal)*0 explicitly with diffuse bounce off bright sky when scene.direct=0 via enclosed wall or black env?
        // Actually: put a non-HDRI enclosed ceiling overhead so scene.direct=0 and only 1-bounce indirect sees bright emit ceiling!
        sc.lights.clear();
        let c0 = mk_tri(v3(-2.0, 2.0, -2.0), v3(2.0, 2.0, -2.0), v3(2.0, 2.0, 2.0));
        let c1 = mk_tri(v3(-2.0, 2.0, -2.0), v3(2.0, 2.0, 2.0), v3(-2.0, 2.0, 2.0));
        sc.bvh = Bvh::build(
            vec![t0.0, t1.0, TriGeom { p0: c0.0.p0, e1: c0.0.e1, e2: c0.0.e2 }, TriGeom { p0: c1.0.p0, e1: c1.0.e1, e2: c1.0.e2 }],
            vec![t0.1, t1.1, TriAttr { mat: 1, ..c0.1 }, TriAttr { mat: 1, ..c1.1 }],
        );
        let mut ceil_m = Material::default();
        ceil_m.emit = v3(0.5, 0.5, 0.5);
        sc.mats.push(ceil_m);
        sc.rebuild_emissive_table();
        bake::bake_rows(
            &sc, &tgt_pos, &tgt_nrm, &tgt_uv, 2, 8, 8, 0, 8,
            &mut out_metal, &mut cov2, bake::BAKE_COMBINED, 16, 0.0, 0.0,
            v3(-2.0, -1.0, -2.0), v3(2.0, 3.0, 2.0),
        );
        let metal_lin = srgb_to_lin(out_metal[c]);
        // Direct emissive NEE onto rough=0.9 metal gets specular GGX (~0.18), without u8 clipping or spurious diffuse indirect
        assert!(metal_lin > 0.05 && metal_lin < 0.35, "Metal BAKE_COMBINED outside expected specular range: metal_lin={metal_lin}");
    }

    #[test]
    fn aud_rnd_05_bsdf_white_furnace_schlick_zero_and_sss_pdf() {
        // 1. schlick(V3::ZERO, 0.0) must be ZERO (no white grazing reflection when F0 == 0)
        let f_zero = schlick(V3::ZERO, 0.0);
        assert!(f_zero.maxc() <= 1e-6, "schlick(0, 0) leaked grazing white: {:?}", f_zero);

        // 2. Colored metal (one channel zero) must still preserve grazing Fresnel
        let f_gold = schlick(v3(1.0, 0.7, 0.0), 0.0);
        assert!((f_gold.z - 1.0).abs() < 1e-4, "Colored metal grazing failed: {:?}", f_gold);

        // 3. Shade::new with ior=1.0, specular_intensity=0.0 must set ps == 0.0 (no phantom 5% specular)
        let mut m = Material::default();
        m.base = v3(0.8, 0.8, 0.8);
        m.ior = 1.0;
        m.specular_intensity = 0.0;
        let mut sh = Shade::new(&m, v3(0.0, 1.0, 0.0), v3(1.0, 0.0, 0.0), v3(0.0, 0.0, 1.0), v3(0.0, 1.0, 0.0), v3(0.0, 1.0, 0.0));
        assert!(sh.ps <= 1e-6, "Shade::new forced ps={} despite F0==0", sh.ps);

        // 3b. walk_sss_prob scales diffuse PDF cleanly by (1 - walk_sss_prob)
        let p_full = sh.pdf(v3(0.0, 1.0, 0.0), v3(0.0, 1.0, 0.0));
        sh.walk_sss_prob = 0.5;
        let p_half = sh.pdf(v3(0.0, 1.0, 0.0), v3(0.0, 1.0, 0.0));
        assert!((p_half - p_full * 0.5).abs() < 1e-4, "walk_sss_prob failed to scale PDF: p_full={p_full}, p_half={p_half}");

        // 4. White furnace GGX ms_comp check across rough & grazing nv (E_true * ms_comp <= 1.03)
        let mut m_met = Material::default();
        m_met.base = V3::ONE;
        m_met.metal = 1.0;
        for &r in &[0.3f32, 0.5, 0.75, 1.0] {
            for &nv in &[0.1f32, 0.3, 0.6, 1.0] {
                m_met.rough = r;
                let v = v3((1.0 - nv * nv).max(0.0).sqrt(), nv, 0.0).norm();
                let sh_m = Shade::new(&m_met, v3(0.0, 1.0, 0.0), v3(1.0, 0.0, 0.0), v3(0.0, 0.0, 1.0), v3(0.0, 1.0, 0.0), v);
                let vl = sh_m.to_local(v);
                let mut e_ss = 0.0f32;
                let n = 64usize;
                for i in 0..n {
                    for j in 0..n {
                        let u1 = (i as f32 + 0.5) / n as f32;
                        let u2 = (j as f32 + 0.5) / n as f32;
                        let hl = sample_vndf_aniso(vl, sh_m.ax, sh_m.ay, u1, u2);
                        let h = sh_m.t1 * hl.x + sh_m.t2 * hl.y + sh_m.n * hl.z;
                        let l = h * (2.0 * v.dot(h)) - v;
                        let nl = sh_m.n.dot(l);
                        if nl > 0.0 {
                            let p = sh_m.pdf(l, v);
                            if p > 1e-8 {
                                e_ss += sh_m.eval(l, v).x * nl / p;
                            }
                        }
                    }
                }
                let furnace = e_ss / (n * n) as f32;
                assert!(furnace >= 0.88 && furnace <= 1.03,
                    "GGX white-furnace failed energy conservation at r={r}, nv={nv}: furnace={furnace}");
            }
        }
    }

    #[test]
    fn aud_rnd_08_volume_directional_fog_nan_and_env_bilinear() {
        // 1. Directional light (kind=1, dist=INF) inside fog must produce > 0 in-scattering!
        let mut sc = Scene::new(vec![], vec![], vec![], vec![Light {
            kind: 1,
            pos: V3::ZERO,
            dir: v3(0.0, -1.0, 0.0),
            color: v3(10.0, 10.0, 10.0),
            radius: 0.0,
            param0: -1.0,
            param1: -1.0,
            area_u: V3::ZERO,
        }]);
        sc.vol = Volume { density: 0.1, anisotropy: 0.0, color: v3(0.8, 0.8, 0.8), max_dist: 20.0, ..Default::default() };
        let mut rng = Sampler::new(1, 2, 0, 11);
        let dv = sc.direct_volume(v3(0.0, 1.0, 0.0), v3(0.0, 0.0, -1.0), &mut rng);
        assert!(dv.x > 0.01 && dv.is_finite(), "Directional light in fog produced zero in-scatter: {:?}", dv);

        // 2. NaN guards in Fresnel / GGX / G1 / post::denoise
        assert!(fresnel_dielectric(0.0, 1.0).is_finite());
        assert!(ggx_d_aniso(v3(0.0, 0.0, 1.0), 0.0, 0.0).is_finite());
        assert!(smith_g1_aniso(v3(1.0, 0.0, 1e-25), 0.5, 0.5).is_finite());
        let accum = [0.5f32, 0.5, 0.5, 1.0,  f32::NAN, 0.5, 0.5, 1.0,  0.5, 0.5, 0.5, 1.0,  0.5, 0.5, 0.5, 1.0];
        let aov = [1.0f32, 1.0, 1.0, 1.0,  0.0, 1.0, 0.0, 0.5].repeat(4);
        let mut out = vec![0.0f32; 16];
        post::denoise(&accum, &aov, &mut out, 2, 2, 1.0, 1);
        assert!(out.iter().all(|v| v.is_finite()), "post::denoise leaked NaN: {:?}", out);

        // 3. Env::eval bilinear interpolation between 0.0 and 1.0 texels must return intermediate values
        let mut env = Env::sky(1.0, V3::ZERO, V3::ZERO, V3::ZERO);
        let mut img = vec![0.0f32; 4 * 2 * 3];
        for x in 0..4usize {
            let val = if x % 2 == 1 { 1.0 } else { 0.0 };
            for y in 0..2usize {
                let i = (y * 4 + x) * 3;
                img[i] = val; img[i + 1] = val; img[i + 2] = val;
            }
        }
        env.set_image(&img, 4, 2);
        let u = 1.0 / 4.0;
        let phi = (u - 0.5) * 2.0 * PI;
        let theta = 0.25 * PI;
        let dir = v3(theta.sin() * phi.cos(), theta.cos(), theta.sin() * phi.sin());
        let ev = env.eval(dir);
        assert!(ev.x > 0.15 && ev.x < 0.85, "Env::eval used blocky nearest-neighbor instead of bilinear: {:?}", ev);

        // Env::sample sub-texel jitter: 2 samples inside uniform env must yield distinct directions
        let uniform_img = vec![1.0f32; 2 * 2 * 3];
        env.set_image(&uniform_img, 2, 2);
        let d0 = env.sample(0.11, 0.11).unwrap().0;
        let d1 = env.sample(0.19, 0.19).unwrap().0;
        assert!((d0 - d1).len() > 1e-3, "Env::sample quantized directions to texel center: {:?} vs {:?}", d0, d1);
    }

    #[test]
    fn aud_rnd_09_vm_pow_and_bump_object_space() {
        // 1. OP_MATH pow(0.0, -1.0) must be 0.0 (not +Inf) and pow(0.0, 0.0) must be 1.0
        let prog_pow = node_vm::ShaderProgram {
            ops: vec![
                node_vm::OP_CONST_VEC4, 0, 0xFFFFFFFF, 0xFFFFFFFF, 0xFFFFFFFF, 0, 0, 0,
                node_vm::OP_MATH, 1, 0, 0xFFFFFFFF, 0xFFFFFFFF, 0, 4, 4, // pow(r0.x=0.0, const=-1.0)
                node_vm::OP_SET_OUT, 0, 1, 0xFFFFFFFF, 0xFFFFFFFF, 0, 1, 3, // emit color = r1, strength = consts[5]=1.0
            ],
            consts: vec![0.0, 0.0, 0.0, 1.0, -1.0, 1.0],
        };
        let tex = crate::tex::TexStore::default();
        let res = node_vm::eval_shader_vm(
            &prog_pow, 0.5, 0.5, 0.5, 0.5, V3::ZERO, V3::ZERO,
            v3(0.0, 1.0, 0.0), v3(1.0, 0.0, 0.0), v3(0.0, 0.0, 1.0), v3(0.0, 1.0, 0.0), &tex,
        ).unwrap();
        assert!(res.emit.x.is_finite() && res.emit.x == 0.0, "OP_MATH pow(0, -1) returned non-finite/wrong {:?}", res.emit);

        // 2. OP_BUMP on an object rotated 90 deg around Y (world X -> object -Z, world Z -> object +X):
        // Height = Object.x (via OP_TEX_COORD -> r0). Perturbation along world t1=(1,0,0) shifts p_obj.z (dh/du == 0),
        // while world t2=(0,0,1) shifts p_obj.x (dh/dv == +1)! Unpatched code adds world t1 to p_obj directly -> dh/du=1, dh/dv=0!
        let mut mat = Material::default();
        mat.normal_scale = 1.0;
        let prog_bump = node_vm::ShaderProgram {
            ops: vec![
                // OP_TEX_COORD dst=0 (p_obj), consts=6 floats (scale 1,1,1, off 0,0,0)
                node_vm::OP_TEX_COORD, 0, 0xFFFFFFFF, 0xFFFFFFFF, 0xFFFFFFFF, 0, 0, 0,
                // OP_BUMP dst=1, height=r0 (.x), strength=const(f_off=6)=1.0, sub_end=1, dist=const(f_off+1=7)=1.0
                node_vm::OP_BUMP, 1, 0, 0xFFFFFFFF, 1, 0, 6, 0,
                // OP_SET_OUT flags=4 (normal) = r1
                node_vm::OP_SET_OUT, 0, 1, 0xFFFFFFFF, 0xFFFFFFFF, 0, 0, 4,
            ],
            consts: vec![1.0, 1.0, 1.0, 0.0, 0.0, 0.0, 1.0, 1.0],
        };
        let mut sc = Scene::new(
            vec![TriGeom { p0: v3(-1.0, 0.0, -1.0), e1: v3(2.0, 0.0, 0.0), e2: v3(0.0, 0.0, 2.0) }],
            vec![TriAttr {
                n0: v3(0.0, 1.0, 0.0), n1: v3(0.0, 1.0, 0.0), n2: v3(0.0, 1.0, 0.0),
                uv0: [0.0, 0.0], uv1: [1.0, 0.0], uv2: [0.0, 1.0],
                tangent: v3(1.0, 0.0, 0.0), b_sign: 1.0, mat: 0, area: 2.0,
            }],
            vec![mat],
            vec![],
        );
        sc.shader_progs = vec![Some(prog_bump)];
        // Rotated 90 deg CW around Y: inv matrix maps world X -> object Z, world Z -> object +X
        // Row 0 (obj X) = (0, 0, 1, 0), Row 1 = (0, 1, 0, 0), Row 2 = (-1, 0, 0, 0)
        sc.mat_inv_worlds = vec![[0.0, 0.0, 1.0, 0.0,  0.0, 1.0, 0.0, 0.0,  -1.0, 0.0, 0.0, 0.0]];
        let attr = sc.bvh.attrs[0];
        let (_m, ns, _, _, _) = sc.eval_material_hit_inst(-1, 0, &attr, 0.25, 0.25, v3(0.0, 1.0, 0.0), v3(0.0, 1.0, 0.0), v3(0.0, 1.0, 0.0));
        // Object X is aligned with world +Z -> bumped normal must tilt toward -Z (ns.z < -0.1) and NOT tilt in X (|ns.x| < 1e-4)
        assert!(ns.z < -0.1 && ns.x.abs() < 1e-4, "OP_BUMP added world-space tangent to p_obj: ns={:?}", ns);
    }

    #[test]
    fn aud_rnd_10_normal_scale_xy_zero_and_negative() {
        let mut sc = Scene::new(vec![], vec![], vec![], vec![]);
        let mut ms = vec![0.0f32; crate::MAT_STRIDE];
        ms[0] = 0.8; ms[1] = 0.8; ms[2] = 0.8;
        ms[4] = 0.5;
        ms[8] = 1.5; ms[9] = 1.0; ms[10] = 1.0;
        ms[12] = 0.0; // normal_tex = 0
        ms[27] = 0.0; // normalScale.x = 0.0 (must NOT be forced to 1.0!)
        ms[30] = -1.0; // normalScale.y = -1.0 (DirectX normal flip)
        ms[31] = 0.0;
        sc.mats = parse_materials(&ms, 1);
        assert!(sc.mats[0].normal_scale.abs() < 1e-6, "normalScale.x=0.0 was forced to {}", sc.mats[0].normal_scale);
        assert!((sc.mats[0].normal_scale_y + 1.0).abs() < 1e-6, "normalScale.y=-1.0 was forced to {}", sc.mats[0].normal_scale_y);
        let mut tex = crate::tex::TexStore::default();
        // Normal map RGB = (1.0, 1.0, 0.75) -> tangent (+1.0, +1.0, 0.5)
        let norm_img = vec![255u8, 255, 191, 255].repeat(4);
        tex.set(&norm_img, &[0, 2, 2, 0], 1);
        sc.textures = tex;
        sc.bvh = Bvh::build(
            vec![TriGeom { p0: v3(-1.0, 0.0, -1.0), e1: v3(2.0, 0.0, 0.0), e2: v3(0.0, 0.0, 2.0) }],
            vec![TriAttr {
                n0: v3(0.0, 1.0, 0.0), n1: v3(0.0, 1.0, 0.0), n2: v3(0.0, 1.0, 0.0),
                uv0: [0.0, 0.0], uv1: [1.0, 0.0], uv2: [0.0, 1.0],
                tangent: v3(1.0, 0.0, 0.0), b_sign: 1.0, mat: 0, area: 2.0,
            }],
        );
        let attr = sc.bvh.attrs[0];
        let (_m, ns, _, _, _) = sc.eval_material_hit_inst(-1, 0, &attr, 0.25, 0.25, v3(0.0, 1.0, 0.0), v3(0.0, 1.0, 0.0), v3(0.0, 1.0, 0.0));
        // Since nx = +1 * 0.0 = 0, ns.x MUST be 0; ny = +1 * -1.0 = -1 -> ns.z != 0 with opposite sign to +1!
        assert!(ns.x.abs() < 1e-4 && ns.z > 0.1, "normalScale (0, -1) applied wrongly: ns={:?}", ns);
    }

    #[test]
    fn track45b_paint_composite_all_8_modes_and_mask() {
        let base_pix = [100u8, 150, 200, 255];
        let src_pix = [200u8, 100, 50, 255];
        // Normal full opacity -> exact src
        let mut dst = base_pix;
        assert_eq!(paint_ops::composite_layer(&mut dst, &src_pix, None, 1, 1.0, paint_ops::BLEND_NORMAL), 0);
        assert_eq!(dst, [200, 100, 50, 255]);
        // Multiply: (100*200/255)=78, (150*100/255)=59, (200*50/255)=39
        let mut dst = base_pix;
        assert_eq!(paint_ops::composite_layer(&mut dst, &src_pix, None, 1, 1.0, paint_ops::BLEND_MULTIPLY), 0);
        assert_eq!(dst, [78, 59, 39, 255]);
        // Add: [255, 250, 250, 255]
        let mut dst = base_pix;
        assert_eq!(paint_ops::composite_layer(&mut dst, &src_pix, None, 1, 1.0, paint_ops::BLEND_ADD), 0);
        assert_eq!(dst, [255, 250, 250, 255]);
        // Screen, Overlay, Darken, Lighten, Subtract
        let mut dst = base_pix;
        assert_eq!(paint_ops::composite_layer(&mut dst, &src_pix, None, 1, 1.0, paint_ops::BLEND_DARKEN), 0);
        assert_eq!(dst, [100, 100, 50, 255]);
        let mut dst = base_pix;
        assert_eq!(paint_ops::composite_layer(&mut dst, &src_pix, None, 1, 1.0, paint_ops::BLEND_LIGHTEN), 0);
        assert_eq!(dst, [200, 150, 200, 255]);
        let mut dst = base_pix;
        assert_eq!(paint_ops::composite_layer(&mut dst, &src_pix, None, 1, 1.0, paint_ops::BLEND_SUBTRACT), 0);
        assert_eq!(dst, [0, 50, 150, 255]);
        let mut dst = base_pix;
        assert_eq!(paint_ops::composite_layer(&mut dst, &src_pix, None, 1, 1.0, paint_ops::BLEND_SCREEN), 0);
        assert!(dst[0] > 200 && dst[1] > 180 && dst[2] > 200);
        let mut dst = base_pix;
        assert_eq!(paint_ops::composite_layer(&mut dst, &src_pix, None, 1, 1.0, paint_ops::BLEND_OVERLAY), 0);
        assert!(dst[0] > 140 && dst[2] > 100);
        // Mask=0 leaves dst completely untouched; Mask=255 applies full
        let mut dst = [100u8, 150, 200, 255, 100, 150, 200, 255];
        let src2 = [200u8, 100, 50, 255, 200, 100, 50, 255];
        let mask2 = [0u8, 255];
        assert_eq!(paint_ops::composite_layer(&mut dst, &src2, Some(&mask2), 2, 1.0, paint_ops::BLEND_NORMAL), 0);
        assert_eq!(&dst[0..4], &[100, 150, 200, 255]);
        assert_eq!(&dst[4..8], &[200, 100, 50, 255]);
        // Negative controls: bad opacity, NaN, invalid blend mode
        assert!(paint_ops::composite_layer(&mut dst, &src2, None, 2, f32::NAN, 0) < 0);
        assert!(paint_ops::composite_layer(&mut dst, &src2, None, 2, 1.5, 0) < 0);
        assert!(paint_ops::composite_layer(&mut dst, &src2, None, 2, 1.0, 99) < 0);
    }

    #[test]
    fn track45b_paint_stroke_capsule_and_erase() {
        let mut buf = vec![0u8; 32 * 32 * 4];
        let touched = paint_ops::stroke_capsule(&mut buf, 32, 32, 8.0, 16.0, 24.0, 16.0, 4.0, 0.8, 255, 64, 32, 255, 1.0, false);
        assert!(touched > 40, "Expected capsule to paint >40 px, got {}", touched);
        let mid = (16 * 32 + 16) * 4;
        assert_eq!(&buf[mid..mid + 4], &[255, 64, 32, 255]);
        assert_eq!(buf[0], 0);
        // Erase center
        let erased = paint_ops::stroke_capsule(&mut buf, 32, 32, 16.0, 16.0, 16.0, 16.0, 2.0, 0.9, 0, 0, 0, 255, 1.0, true);
        assert!(erased > 0);
        assert_eq!(buf[mid + 3], 0);
        // Negative controls + extreme finite float overflow safety (no NaN propagation)
        assert!(paint_ops::stroke_capsule(&mut buf, 32, 32, f32::NAN, 0.0, 1.0, 1.0, 2.0, 0.5, 255, 0, 0, 255, 1.0, false) < 0);
        assert!(paint_ops::stroke_capsule(&mut buf, 32, 32, 0.0, 0.0, 1.0, 1.0, -1.0, 0.5, 255, 0, 0, 255, 1.0, false) < 0);
        let mut ext_buf = vec![255u8; 8 * 8 * 4];
        let ext_touched = paint_ops::stroke_capsule(&mut ext_buf, 8, 8, -1e38, 0.0, 1e38, 0.0, 2.0, 0.5, 0, 0, 0, 255, 1.0, true);
        assert!(ext_touched >= 0);
        assert_eq!(ext_buf[(7 * 8 + 7) * 4 + 3], 255, "Extreme far endpoints must not NaN-erase distant pixels");
    }

    #[test]
    fn track45b_height_to_normal_flat_and_ramp() {
        // Flat surface -> neutral [128, 128, 255, 255]
        let flat = vec![128u8; 16 * 16 * 4];
        let mut out = vec![0u8; 16 * 16 * 4];
        assert_eq!(paint_ops::height_to_normal(&flat, &mut out, 16, 16, 4.0, false), 0);
        let c = (8 * 16 + 8) * 4;
        assert_eq!(&out[c..c + 4], &[128, 128, 255, 255]);
        // X-ramp increasing rightward -> dh/dx > 0 -> nx < 0 (< 128)
        let mut ramp = vec![255u8; 16 * 16 * 4];
        for y in 0..16 {
            for x in 0..16 {
                let v = (x * 16) as u8;
                let i = (y * 16 + x) * 4;
                ramp[i] = v; ramp[i + 1] = v; ramp[i + 2] = v; ramp[i + 3] = 255;
            }
        }
        assert_eq!(paint_ops::height_to_normal(&ramp, &mut out, 16, 16, 6.0, false), 0);
        assert!(out[c] < 110, "Expected rightward-rising ramp to tilt normal -X (<110), got {}", out[c]);
        // Negative controls + extreme finite strength stability
        assert!(paint_ops::height_to_normal(&ramp, &mut out, 16, 16, f32::NAN, false) < 0);
        assert!(paint_ops::height_to_normal(&ramp, &mut out, 16, 16, -2.0, false) < 0);
        assert_eq!(paint_ops::height_to_normal(&ramp, &mut out, 16, 16, 1e30, false), 0);
        assert!(out[c + 2] >= 127, "Extreme finite strength must never NaN-corrupt normal Z: {:?}", &out[c..c + 4]);
    }

    #[test]
    fn track45b_eval_shader_grid_and_thickness_cavity_bake() {
        // ShaderGraph bytecode: Noise2D -> ColorRamp -> BaseColor + constant roughness 0.25 + emissive
        let prog = node_vm::ShaderProgram {
            ops: vec![
                // r0 = Noise2D(scale=4, detail=3, rough=0.5, seed=42)
                node_vm::OP_NOISE, 0, node_vm::NO_REG, node_vm::NO_REG, node_vm::NO_REG, 0, 0, 0,
                // SET_OUT base = r0
                node_vm::OP_SET_OUT, 0, 0, node_vm::NO_REG, node_vm::NO_REG, 0, 0, 0,
                // SET_OUT rough = const[4] (0.25)
                node_vm::OP_SET_OUT, 0, node_vm::NO_REG, node_vm::NO_REG, node_vm::NO_REG, 0, 4, 2,
                // SET_OUT emit = const[5..9] (1.0, 0.5, 0.0, 1.0) * const[9] (2.0)
                node_vm::OP_SET_OUT, 0, node_vm::NO_REG, node_vm::NO_REG, node_vm::NO_REG, 0, 5, 3,
            ],
            consts: vec![4.0, 3.0, 0.5, 42.0, 0.25, 1.0, 0.5, 0.0, 1.0, 2.0],
        };
        let w = 16usize;
        let h = 16usize;
        let mut base = vec![0u8; w * h * 4];
        let mut rough = vec![0u8; w * h * 4];
        let mut metal = vec![0u8; w * h * 4];
        let mut emit = vec![0.0f32; w * h * 3];
        let mut norm = vec![0u8; w * h * 4];
        let mut meta = [0u32; 4];
        let rc = node_vm::eval_shader_grid(&prog, w, h, 0, h, &mut base, &mut rough, &mut metal, &mut emit, &mut norm, &mut meta, &TexStore::default());
        assert_eq!(rc, 0);
        assert_eq!(meta[1], 1, "Expected has_emissive=1");
        assert!((f32::from_bits(meta[3]) - 2.0).abs() < 1e-4, "Expected max_emit=2.0");
        assert_eq!(rough[0], 64, "Expected roughness 0.25 -> byte 64");
        // Variation across noise grid
        let distinct: std::collections::HashSet<u8> = base.chunks_exact(4).map(|c| c[0]).collect();
        assert!(distinct.len() > 8, "Expected procedural noise variation across grid");

        // Thickness & Cavity bake on two parallel walls separated by 0.5 along Z
        let tris = vec![
            TriGeom { p0: v3(0.0, 0.0, 0.5), e1: v3(1.0, 0.0, 0.0), e2: v3(0.0, 1.0, 0.0) },
            TriGeom { p0: v3(1.0, 1.0, 0.5), e1: v3(-1.0, 0.0, 0.0), e2: v3(0.0, -1.0, 0.0) },
            // Back wall at z=0.0 facing -Z
            TriGeom { p0: v3(0.0, 0.0, 0.0), e1: v3(0.0, 1.0, 0.0), e2: v3(1.0, 0.0, 0.0) },
            TriGeom { p0: v3(1.0, 1.0, 0.0), e1: v3(0.0, -1.0, 0.0), e2: v3(-1.0, 0.0, 0.0) },
        ];
        let mk_attr = |n: V3| TriAttr {
            n0: n, n1: n, n2: n,
            uv0: [0.0, 0.0], uv1: [1.0, 0.0], uv2: [0.0, 1.0],
            tangent: v3(1.0, 0.0, 0.0), b_sign: 1.0, mat: 0, area: 0.5,
        };
        let attrs = vec![
            mk_attr(v3(0.0, 0.0, 1.0)), mk_attr(v3(0.0, 0.0, 1.0)),
            mk_attr(v3(0.0, 0.0, -1.0)), mk_attr(v3(0.0, 0.0, -1.0)),
        ];
        let sc = Scene::new(tris, attrs, vec![Material::default()], vec![]);
        let tgt_pos = [
            0.0, 0.0, 0.5,  1.0, 0.0, 0.5,  0.0, 1.0, 0.5,
            1.0, 1.0, 0.5,  0.0, 1.0, 0.5,  1.0, 0.0, 0.5,
        ];
        let tgt_nrm = [
            0.0, 0.0, 1.0,  0.0, 0.0, 1.0,  0.0, 0.0, 1.0,
            0.0, 0.0, 1.0,  0.0, 0.0, 1.0,  0.0, 0.0, 1.0,
        ];
        let tgt_uv = [
            0.0, 0.0,  1.0, 0.0,  0.0, 1.0,
            1.0, 1.0,  0.0, 1.0,  1.0, 0.0,
        ];
        let mut rgba = vec![0u8; 8 * 8 * 4];
        let mut cov = vec![0u8; 8 * 8];
        bake::bake_rows(&sc, &tgt_pos, &tgt_nrm, &tgt_uv, 2, 8, 8, 0, 8, &mut rgba, &mut cov, bake::BAKE_THICKNESS, 16, 2.0, 0.0, v3(0.0, 0.0, 0.0), v3(1.0, 1.0, 0.5));
        let center = (4 * 8 + 4) * 4;
        assert_eq!(cov[4 * 8 + 4], 1);
        // Distance to back wall is ~0.5..0.8 vs max_dist=2.0 -> thickness byte clearly in (35, 200) (not 0 or 255)
        assert!(rgba[center] > 35 && rgba[center] < 200, "Expected intermediate thickness for 0.5-thick slab, got {}", rgba[center]);

        // Cavity on flat wall -> ~neutral 128
        rgba.fill(0); cov.fill(0);
        bake::bake_rows(&sc, &tgt_pos, &tgt_nrm, &tgt_uv, 2, 8, 8, 0, 8, &mut rgba, &mut cov, bake::BAKE_CAVITY, 8, 0.05, 0.0, v3(0.0, 0.0, 0.0), v3(1.0, 1.0, 0.5));
        assert!((rgba[center] as i32 - 128).abs() <= 4, "Expected flat cavity ~128, got {}", rgba[center]);
    }
}

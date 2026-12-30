//! Texture atlas storage and bilinear sampler (sRGB LUT + per-texture UV transform + channel + repeat wrap).
use crate::math::*;

pub const TEX_META_STRIDE: usize = 10;

#[derive(Clone, Copy, Debug)]
pub struct TexMeta {
    pub offset: usize, // pixel offset in `data` (each pixel = 4 bytes RGBA8)
    pub w: usize,
    pub h: usize,
    pub srgb: bool,
    pub channel: u8,
    /// Wrap mode per axis: 0 = Repeat, 1 = ClampToEdge, 2 = MirroredRepeat.
    pub wrap_s: u8,
    pub wrap_t: u8,
    /// True when texture uses NearestFilter (point sampling instead of bilinear).
    pub nearest: bool,
    /// Affine 2D UV transform [e0, e1, e3, e4, e6, e7]:
    /// u' = e0*u + e3*v + e6, v' = e1*u + e4*v + e7 (matches THREE.Texture.matrix).
    pub uv_mat: [f32; 6],
}

pub struct TexStore {
    pub data: Vec<u8>,
    pub metas: Vec<TexMeta>,
    srgb_lut: [f32; 256],
    lin_lut: [f32; 256],
}

impl Default for TexStore {
    fn default() -> Self {
        Self::new()
    }
}

impl TexStore {
    pub fn new() -> Self {
        let mut srgb_lut = [0.0f32; 256];
        let mut lin_lut = [0.0f32; 256];
        for i in 0..256 {
            let x = i as f32 * (1.0 / 255.0);
            lin_lut[i] = x;
            srgb_lut[i] = if x <= 0.04045 {
                x * (1.0 / 12.92)
            } else {
                ((x + 0.055) * (1.0 / 1.055)).powf(2.4)
            };
        }
        TexStore { data: Vec::new(), metas: Vec::new(), srgb_lut, lin_lut }
    }

    pub fn set(&mut self, data: &[u8], meta_words: &[u32], ntex: usize) {
        self.data = data.to_vec();
        self.set_metadata(meta_words, ntex);
    }

    pub fn set_metadata(&mut self, meta_words: &[u32], ntex: usize) {
        self.metas.clear();
        self.metas.reserve(ntex);
        let stride = if ntex > 0 && meta_words.len() >= ntex * TEX_META_STRIDE {
            TEX_META_STRIDE
        } else {
            4
        };
        for i in 0..ntex {
            let b = i * stride;
            if b + 3 >= meta_words.len() { break; }
            let flags = meta_words[b + 3];
            let uv_mat = if stride == TEX_META_STRIDE {
                [
                    f32::from_bits(meta_words[b + 4]),
                    f32::from_bits(meta_words[b + 5]),
                    f32::from_bits(meta_words[b + 6]),
                    f32::from_bits(meta_words[b + 7]),
                    f32::from_bits(meta_words[b + 8]),
                    f32::from_bits(meta_words[b + 9]),
                ]
            } else {
                [1.0, 0.0, 0.0, 1.0, 0.0, 0.0]
            };
            self.metas.push(TexMeta {
                offset: meta_words[b] as usize,
                w: meta_words[b + 1] as usize,
                h: meta_words[b + 2] as usize,
                srgb: (flags & 1) != 0,
                channel: ((flags >> 1) & 7) as u8,
                wrap_s: ((flags >> 4) & 3) as u8,
                wrap_t: ((flags >> 6) & 3) as u8,
                nearest: (flags & 256) != 0,
                uv_mat,
            });
        }
    }

    #[inline(always)]
    fn fetch(&self, meta: &TexMeta, x: usize, y: usize, lut: &[f32; 256]) -> [f32; 4] {
        let i = (meta.offset + y * meta.w + x) * 4;
        if i + 3 >= self.data.len() {
            return [1.0, 1.0, 1.0, 1.0];
        }
        [
            lut[self.data[i] as usize],
            lut[self.data[i + 1] as usize],
            lut[self.data[i + 2] as usize],
            self.lin_lut[self.data[i + 3] as usize],
        ]
    }

    #[inline(always)]
    fn wrap_uv(t: f32, mode: u8) -> f32 {
        match mode {
            1 => t.clamp(0.0, 1.0), // ClampToEdgeWrapping
            2 => {
                // MirroredRepeatWrapping
                let m = (t * 0.5).rem_euclid(1.0) * 2.0;
                if m <= 1.0 { m } else { 2.0 - m }
            }
            _ => t - t.floor(), // RepeatWrapping
        }
    }

    #[inline(always)]
    fn wrap_texel(idx: isize, dim: isize, mode: u8) -> usize {
        match mode {
            1 => idx.clamp(0, dim - 1) as usize,
            2 => {
                let p = dim * 2;
                let m = idx.rem_euclid(p);
                (if m < dim { m } else { p - 1 - m }) as usize
            }
            _ => idx.rem_euclid(dim) as usize,
        }
    }

    #[inline(always)]
    fn sample_meta(&self, meta: &TexMeta, u: f32, v: f32) -> Option<[f32; 4]> {
        if meta.w == 0 || meta.h == 0 { return None; }
        let lut = if meta.srgb { &self.srgb_lut } else { &self.lin_lut };
        let tu = meta.uv_mat[0] * u + meta.uv_mat[2] * v + meta.uv_mat[4];
        let tv = meta.uv_mat[1] * u + meta.uv_mat[3] * v + meta.uv_mat[5];
        let uu = Self::wrap_uv(tu, meta.wrap_s);
        let vv = Self::wrap_uv(tv, meta.wrap_t);
        let w = meta.w as isize;
        let h = meta.h as isize;
        if meta.nearest {
            let nx = Self::wrap_texel((uu * meta.w as f32).floor() as isize, w, meta.wrap_s);
            let ny = Self::wrap_texel((vv * meta.h as f32).floor() as isize, h, meta.wrap_t);
            return Some(self.fetch(meta, nx, ny, lut));
        }
        let fx = uu * meta.w as f32 - 0.5;
        let fy = vv * meta.h as f32 - 0.5;
        let x0i = fx.floor() as isize;
        let y0i = fy.floor() as isize;
        let tx = fx - x0i as f32;
        let ty = fy - y0i as f32;

        let x0 = Self::wrap_texel(x0i, w, meta.wrap_s);
        let x1 = Self::wrap_texel(x0i + 1, w, meta.wrap_s);
        let y0 = Self::wrap_texel(y0i, h, meta.wrap_t);
        let y1 = Self::wrap_texel(y0i + 1, h, meta.wrap_t);

        let c00 = self.fetch(meta, x0, y0, lut);
        let c10 = self.fetch(meta, x1, y0, lut);
        let c01 = self.fetch(meta, x0, y1, lut);
        let c11 = self.fetch(meta, x1, y1, lut);

        let w00 = (1.0 - tx) * (1.0 - ty);
        let w10 = tx * (1.0 - ty);
        let w01 = (1.0 - tx) * ty;
        let w11 = tx * ty;
        Some([
            c00[0] * w00 + c10[0] * w10 + c01[0] * w01 + c11[0] * w11,
            c00[1] * w00 + c10[1] * w10 + c01[1] * w01 + c11[1] * w11,
            c00[2] * w00 + c10[2] * w10 + c01[2] * w01 + c11[2] * w11,
            c00[3] * w00 + c10[3] * w10 + c01[3] * w01 + c11[3] * w11,
        ])
    }

    /// Bilinear sample with per-texture UV transform & repeat wrap; row 0 corresponds to v = 0.
    #[inline]
    pub fn sample(&self, tex_id: i32, u: f32, v: f32) -> Option<[f32; 4]> {
        if tex_id < 0 { return None; }
        let meta = self.metas.get(tex_id as usize)?;
        self.sample_meta(meta, u, v)
    }

    /// Sample selecting `uv1` when the texture's channel == 1, otherwise `uv0`.
    #[inline]
    pub fn sample_pair(&self, tex_id: i32, uv0: (f32, f32), uv1: (f32, f32)) -> Option<[f32; 4]> {
        if tex_id < 0 { return None; }
        let meta = self.metas.get(tex_id as usize)?;
        let (u, v) = if meta.channel == 1 { uv1 } else { uv0 };
        self.sample_meta(meta, u, v)
    }

    #[inline]
    pub fn sample_rgb(&self, tex_id: i32, u: f32, v: f32) -> Option<V3> {
        let c = self.sample(tex_id, u, v)?;
        Some(v3(c[0], c[1], c[2]))
    }

    #[inline]
    pub fn sample_rgb_pair(&self, tex_id: i32, uv0: (f32, f32), uv1: (f32, f32)) -> Option<V3> {
        let c = self.sample_pair(tex_id, uv0, uv1)?;
        Some(v3(c[0], c[1], c[2]))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bilinear_and_wrap_and_srgb() {
        let mut store = TexStore::new();
        // 2x2 RGBA8: (0,0)=black, (1,0)=white, (0,1)=red, (1,1)=green
        let data = [
            0, 0, 0, 255,
            255, 255, 255, 255,
            255, 0, 0, 255,
            0, 255, 0, 255,
        ];
        // linear texture
        store.set(&data, &[0, 2, 2, 0, 0, 2, 2, 1], 2);
        // Center of pixel (0,0) is at u=0.25, v=0.25
        let c00 = store.sample(0, 0.25, 0.25).unwrap();
        assert!(c00[0].abs() < 1e-5 && c00[1].abs() < 1e-5);
        // Wrap negative u/v: u=-0.75 -> 0.25, v=1.25 -> 0.25
        let cw = store.sample(0, -0.75, 1.25).unwrap();
        assert!((cw[0] - c00[0]).abs() < 1e-5);
        // Midpoint between (0,0) black and (1,0) white: u=0.5, v=0.25 -> 0.5
        let cm = store.sample(0, 0.5, 0.25).unwrap();
        assert!((cm[0] - 0.5).abs() < 1e-5);
        // sRGB midpoint: tex 1 at (0.5, 0.25) -> 0.5 (since LUT of 0 is 0, LUT of 255 is 1, interpolated in linear!)
        let cs = store.sample(1, 0.5, 0.25).unwrap();
        assert!((cs[0] - 0.5).abs() < 1e-5);
        // sRGB ~188 -> ~0.5 linear
        let mut s2 = TexStore::new();
        s2.set(&[188, 188, 188, 255], &[0, 1, 1, 1], 1);
        let c188 = s2.sample(0, 0.5, 0.5).unwrap();
        assert!(c188[0] > 0.48 && c188[0] < 0.52, "srgb 188 = {}", c188[0]);
    }
}

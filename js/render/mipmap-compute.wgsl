// GPU Mipmap Generator Compute Shader (`@workgroup_size(8, 8)`)
// Generates Mip `level` from Mip `level - 1` entirely on GPU from Mip-0 uploads (`-33%` CPU->GPU bandwidth).
// Modes:
//   0u = Linear box filter (4-texel average)
//   1u = sRGB-correct box filter (sRGB -> linear -> average 4 RGB -> linear -> sRGB; alpha stays linear)
//   2u = Nearest-neighbor preserve (top-left texel for pixel-art / ID maps)

struct MipParams {
  dstWidth : u32,
  dstHeight : u32,
  mode : u32,
  _pad : u32,
};

@group(0) @binding(0) var<uniform> params : MipParams;
@group(0) @binding(1) var srcMip : texture_2d<f32>;
@group(0) @binding(2) var dstMip : texture_storage_2d<rgba8unorm, write>;

fn srgb_to_linear_ch(c : f32) -> f32 {
  if (c <= 0.04045) {
    return c / 12.92;
  }
  return pow((c + 0.055) / 1.055, 2.4);
}

fn srgb_to_linear_rgb(v : vec3<f32>) -> vec3<f32> {
  return vec3<f32>(
    srgb_to_linear_ch(v.x),
    srgb_to_linear_ch(v.y),
    srgb_to_linear_ch(v.z)
  );
}

fn linear_to_srgb_ch(c : f32) -> f32 {
  let cl = clamp(c, 0.0, 1.0);
  if (cl <= 0.0031308) {
    return cl * 12.92;
  }
  return 1.055 * pow(cl, 1.0 / 2.4) - 0.055;
}

fn linear_to_srgb_rgb(v : vec3<f32>) -> vec3<f32> {
  return vec3<f32>(
    linear_to_srgb_ch(v.x),
    linear_to_srgb_ch(v.y),
    linear_to_srgb_ch(v.z)
  );
}

@compute @workgroup_size(8, 8, 1)
fn main(@builtin(global_invocation_id) gid : vec3<u32>) {
  if (gid.x >= params.dstWidth || gid.y >= params.dstHeight) {
    return;
  }

  let sx = i32(gid.x * 2u);
  let sy = i32(gid.y * 2u);
  let srcDim = vec2<i32>(textureDimensions(srcMip, 0));
  let maxCoord = max(srcDim - vec2<i32>(1, 1), vec2<i32>(0, 0));

  let c00 = min(vec2<i32>(sx, sy), maxCoord);
  let p00 = textureLoad(srcMip, c00, 0);

  if (params.mode == 2u) {
    textureStore(dstMip, vec2<i32>(i32(gid.x), i32(gid.y)), p00);
    return;
  }

  let c10 = min(vec2<i32>(sx + 1, sy), maxCoord);
  let c01 = min(vec2<i32>(sx, sy + 1), maxCoord);
  let c11 = min(vec2<i32>(sx + 1, sy + 1), maxCoord);

  let p10 = textureLoad(srcMip, c10, 0);
  let p01 = textureLoad(srcMip, c01, 0);
  let p11 = textureLoad(srcMip, c11, 0);

  var outColor : vec4<f32>;
  if (params.mode == 1u) {
    let lin = (
      srgb_to_linear_rgb(p00.rgb) +
      srgb_to_linear_rgb(p10.rgb) +
      srgb_to_linear_rgb(p01.rgb) +
      srgb_to_linear_rgb(p11.rgb)
    ) * 0.25;
    let alpha = (p00.a + p10.a + p01.a + p11.a) * 0.25;
    outColor = vec4<f32>(linear_to_srgb_rgb(lin), alpha);
  } else {
    outColor = (p00 + p10 + p01 + p11) * 0.25;
  }

  textureStore(dstMip, vec2<i32>(i32(gid.x), i32(gid.y)), outColor);
}

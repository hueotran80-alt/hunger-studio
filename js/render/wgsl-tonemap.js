/**
 * Unified WGSL Tonemap & OETF Library (AgX + OCIO Looks, ACES, Khronos PBR Neutral,
 * Blender False Color & sRGB OETF) shared by WebGPU Path Tracer & WebGPU Upscaler.
 * Matches crates/render_kernel/src/post.rs mathematically.
 * File: js/render/wgsl-tonemap.js
 */

export const WGSL_TONEMAP_LIB = /* wgsl */ `
fn agxContrast(x: vec3<f32>) -> vec3<f32> {
  let x2 = x * x;
  let x4 = x2 * x2;
  return 15.5 * x4 * x2 - 40.14 * x4 * x + 31.96 * x4 - 6.868 * x2 * x + 0.4298 * x2 + 0.1191 * x - 0.00232;
}

fn agxApplyLook(v: vec3<f32>, look: u32) -> vec3<f32> {
  if (look == 0u) { return v; }
  var slope: f32 = 1.0;
  var power: f32 = 1.0;
  var sat: f32 = 1.0;
  if (look == 1u) { slope = 1.0; power = 1.35; sat = 1.40; }
  else if (look == 2u) { slope = 1.04; power = 1.40; sat = 1.15; }
  else if (look == 3u) { slope = 1.0; power = 1.18; sat = 1.10; }
  else if (look == 4u) { slope = 1.0; power = 0.85; sat = 0.92; }
  let s = max(v * slope, vec3<f32>(0.0));
  let p = pow(s, vec3<f32>(power));
  let luma = dot(p, vec3<f32>(0.2126, 0.7152, 0.0722));
  return max(vec3<f32>(luma) + (p - vec3<f32>(luma)) * sat, vec3<f32>(0.0));
}

// Blender 4.x / Troy Sobotka Rec.2020 AgX + OCIO Looks (0=Base, 1=Punchy, 2=High, 3=MedHigh, 4=Low)
fn tonemapAgx(c: vec3<f32>, expVal: f32, look: u32) -> vec3<f32> {
  let to2020 = transpose(mat3x3<f32>(
    vec3<f32>(0.6274039, 0.3292830, 0.0433131),
    vec3<f32>(0.0690973, 0.9195404, 0.0113623),
    vec3<f32>(0.0163914, 0.0880133, 0.8955953)
  ));
  let to709 = transpose(mat3x3<f32>(
    vec3<f32>( 1.6604910, -0.5876411, -0.0728499),
    vec3<f32>(-0.1245505,  1.1328999, -0.0083494),
    vec3<f32>(-0.0181508, -0.1005789,  1.1187297)
  ));
  let inset = transpose(mat3x3<f32>(
    vec3<f32>(0.856627153315983, 0.0951212405381588, 0.0482516061458583),
    vec3<f32>(0.137318972929847, 0.761241990602591,  0.101439036467562),
    vec3<f32>(0.11189821299995,  0.0767994186031903, 0.811302368396859)
  ));
  let outset = transpose(mat3x3<f32>(
    vec3<f32>( 1.1271005818144368, -0.11060664309660323, -0.016493938717834573),
    vec3<f32>(-0.1413297634984383,  1.157823702216272,   -0.016493938717834257),
    vec3<f32>(-0.14132976349843826,-0.11060664309660294,  1.2519364065950405)
  ));
  var v = inset * (to2020 * max(c * expVal, vec3<f32>(0.0)));
  v = log2(max(v, vec3<f32>(1e-10)));
  v = clamp((v - vec3<f32>(-12.47393)) / (4.026069 - (-12.47393)), vec3<f32>(0.0), vec3<f32>(1.0));
  v = outset * agxContrast(v);
  v = agxApplyLook(v, look);
  v = pow(max(v, vec3<f32>(0.0)), vec3<f32>(2.2));
  return to709 * v;
}

fn tonemapAces(c: vec3<f32>, expVal: f32) -> vec3<f32> {
  let m1 = mat3x3<f32>(
    vec3<f32>(0.59719, 0.07600, 0.02840),
    vec3<f32>(0.35458, 0.90834, 0.13383),
    vec3<f32>(0.04823, 0.01566, 0.83777)
  );
  let m2 = mat3x3<f32>(
    vec3<f32>(1.60475, -0.10208, -0.00327),
    vec3<f32>(-0.53108, 1.10813, -0.07276),
    vec3<f32>(-0.07367, -0.00605, 1.07602)
  );
  let v = m1 * max(c * (expVal / 0.6), vec3<f32>(0.0));
  let a = v * (v + 0.0245786) - 0.000090537;
  let b = v * (0.983729 * v + 0.4329510) + 0.238081;
  return m2 * (a / b);
}

fn tonemapNeutral(c: vec3<f32>, expVal: f32) -> vec3<f32> {
  let startComp = 0.76;
  let desat = 0.15;
  var color = max(c * expVal, vec3<f32>(0.0));
  let x = min(color.x, min(color.y, color.z));
  let offset = select(0.04, x - 6.25 * x * x, x < 0.08);
  color = color - vec3<f32>(offset);
  let peak = max(color.x, max(color.y, color.z));
  if (peak < startComp) { return color; }
  let d = 1.0 - startComp;
  let newPeak = 1.0 - d * d / (peak + d - startComp);
  color = color * (newPeak / peak);
  let g = 1.0 - 1.0 / (desat * (peak - newPeak) + 1.0);
  return mix(color, vec3<f32>(newPeak), g);
}

fn srgbToLinearScalar(s: f32) -> f32 {
  return select(pow((s + 0.055) / 1.055, 2.4), s / 12.92, s <= 0.04045);
}

// Blender AgX False Color Exposure View (EV stops relative to 18% middle grey)
fn tonemapFalseColor(c: vec3<f32>, expVal: f32) -> vec3<f32> {
  let luma = max(1e-6, (0.2126 * c.x + 0.7152 * c.y + 0.0722 * c.z) * max(1e-6, expVal));
  let ev = clamp(log2(luma / 0.18), -10.0, 6.5);
  var srgb = vec3<f32>(0.96, 0.06, 0.06);
  if (ev <= -6.5) {
    srgb = mix(vec3<f32>(0.05, 0.00, 0.16), vec3<f32>(0.06, 0.14, 0.72), clamp((ev + 10.0) / 3.5, 0.0, 1.0));
  } else if (ev <= -4.0) {
    srgb = mix(vec3<f32>(0.06, 0.14, 0.72), vec3<f32>(0.00, 0.54, 0.88), clamp((ev + 6.5) / 2.5, 0.0, 1.0));
  } else if (ev <= -2.0) {
    srgb = mix(vec3<f32>(0.00, 0.54, 0.88), vec3<f32>(0.14, 0.74, 0.44), clamp((ev + 4.0) / 2.0, 0.0, 1.0));
  } else if (ev <= 0.0) {
    srgb = mix(vec3<f32>(0.14, 0.74, 0.44), vec3<f32>(0.48, 0.48, 0.48), clamp((ev + 2.0) / 2.0, 0.0, 1.0));
  } else if (ev <= 2.0) {
    srgb = mix(vec3<f32>(0.48, 0.48, 0.48), vec3<f32>(0.95, 0.88, 0.12), clamp(ev / 2.0, 0.0, 1.0));
  } else if (ev <= 4.0) {
    srgb = mix(vec3<f32>(0.95, 0.88, 0.12), vec3<f32>(0.98, 0.46, 0.04), clamp((ev - 2.0) / 2.0, 0.0, 1.0));
  } else {
    srgb = mix(vec3<f32>(0.98, 0.46, 0.04), vec3<f32>(0.96, 0.06, 0.06), clamp((ev - 4.0) / 2.5, 0.0, 1.0));
  }
  return vec3<f32>(srgbToLinearScalar(srgb.x), srgbToLinearScalar(srgb.y), srgbToLinearScalar(srgb.z));
}

fn oetf(x: vec3<f32>) -> vec3<f32> {
  let c = clamp(x, vec3<f32>(0.0), vec3<f32>(1.0));
  let lo = 12.92 * c;
  let hi = 1.055 * pow(c, vec3<f32>(1.0 / 2.4)) - 0.055;
  return select(hi, lo, c <= vec3<f32>(0.0031308));
}

fn applyTonemapAndOetf(c: vec3<f32>, expVal: f32, tonemapMode: u32, alpha: f32) -> vec4<f32> {
  let baseMode = tonemapMode & 0xFFu;
  let agxLook = (tonemapMode >> 8u) & 0xFFu;
  var t = c * expVal;
  if (baseMode == 1u) { t = tonemapAces(c, expVal); }
  else if (baseMode == 2u) { t = tonemapAgx(c, expVal, agxLook); }
  else if (baseMode == 3u) { t = tonemapNeutral(c, expVal); }
  else if (baseMode == 4u) { t = tonemapFalseColor(c, expVal); }
  return vec4<f32>(oetf(t) * alpha, alpha);
}
`;

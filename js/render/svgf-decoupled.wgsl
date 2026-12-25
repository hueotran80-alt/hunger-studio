// Stage 5 Decoupled Texture-Only SVGF + ReLAX Denoiser
// Strict WebGPU 1.0 Core: 0/8 storage buffers across every stage, <= 4 rgba16float write storage textures,
// <= 16 sampled texture_2d bindings, zero optional WGSL extensions (no f16, no subgroups, no float32-filterable).

// === SECTION: SVGF_COMMON ===
struct SvgfDecoupledUniforms {
  curOrigin: vec4<f32>,   // xyz, isOrtho
  curFwd: vec4<f32>,      // xyz, rLen2
  curRight: vec4<f32>,    // xyz, uLen2
  curUp: vec4<f32>,       // xyz, fLen2
  prevOrigin: vec4<f32>,  // xyz, isOrtho
  prevFwd: vec4<f32>,     // xyz, rLen2
  prevRight: vec4<f32>,   // xyz, uLen2
  prevUp: vec4<f32>,      // xyz, fLen2
  dims: vec4<u32>,        // width, height, hasPrev, enableTemporal
  flags: vec4<u32>,       // hasVolume, step, passIdx, nPasses
  cfg0: vec4<f32>,        // alphaMinDiff, maxHist, phiDiff, phiSpec
  cfg1: vec4<f32>,        // varDecay, clearcoatClampSig, specClampSig, pad
};

fn lumaRec709(c: vec3<f32>) -> f32 {
  return max(dot(c, vec3<f32>(0.2126, 0.7152, 0.0722)), 0.0);
}

fn clampFiniteRgb(c: vec3<f32>, maxVal: f32) -> vec3<f32> {
  let clean = select(vec3<f32>(0.0), c, c == c);
  return clamp(clean, vec3<f32>(0.0), vec3<f32>(maxVal));
}

fn clampFiniteScalar(x: f32, lo: f32, hi: f32) -> f32 {
  let clean = select(lo, x, x == x);
  return clamp(clean, lo, hi);
}

fn rgbToYCoCg(c: vec3<f32>) -> vec3<f32> {
  let co = c.r - c.b;
  let t = c.b + co * 0.5;
  let cg = c.g - t;
  let y = t + cg * 0.5;
  return vec3<f32>(y, co, cg);
}

fn yCoCgToRgb(ycc: vec3<f32>) -> vec3<f32> {
  let t = ycc.x - ycc.z * 0.5;
  let g = ycc.z + t;
  let b = t - ycc.y * 0.5;
  let r = b + ycc.y;
  return vec3<f32>(r, g, b);
}

fn projectRelToNdc(
  rel: vec3<f32>,
  fwd: vec3<f32>,
  right: vec3<f32>,
  up: vec3<f32>,
  isOrtho: bool,
  rLen2In: f32,
  uLen2In: f32
) -> vec3<f32> {
  let rLen2 = max(rLen2In, 1e-8);
  let uLen2 = max(uLen2In, 1e-8);
  if (isOrtho) {
    return vec3<f32>(dot(rel, right) / rLen2, dot(rel, up) / uLen2, 1.0);
  }
  let f0 = fwd
    - right * (dot(fwd, right) / rLen2)
    - up * (dot(fwd, up) / uLen2);
  let f0Len2 = max(dot(f0, f0), 1e-8);
  let z = dot(rel, f0) / f0Len2;
  if (z > 1e-4) {
    let dRel = rel / z - fwd;
    return vec3<f32>(dot(dRel, right) / rLen2, dot(dRel, up) / uLen2, 1.0);
  }
  return vec3<f32>(-10.0, -10.0, 0.0);
}

// === SECTION: SVGF_TEMPORAL ===
// @include WGSL_SVGF_COMMON

@group(0) @binding(0) var curDiffTex: texture_2d<f32>;
@group(0) @binding(1) var curSpecTex: texture_2d<f32>;
@group(0) @binding(2) var curCleanTex: texture_2d<f32>;
@group(0) @binding(3) var curGbuf0Tex: texture_2d<f32>;
@group(0) @binding(4) var curGbuf1Tex: texture_2d<f32>;
@group(0) @binding(5) var curGbuf2Tex: texture_2d<f32>;
@group(0) @binding(6) var curSpecAlbTex: texture_2d<f32>;
@group(0) @binding(7) var prevDiffTex: texture_2d<f32>;
@group(0) @binding(8) var prevSpecTex: texture_2d<f32>;
@group(0) @binding(9) var prevCleanTex: texture_2d<f32>;
@group(0) @binding(10) var prevMomTex: texture_2d<f32>;
@group(0) @binding(11) var prevGbuf1Tex: texture_2d<f32>;
@group(0) @binding(12) var prevGbuf2Tex: texture_2d<f32>;
@group(0) @binding(13) var curMotionTex: texture_2d<f32>;
@group(0) @binding(14) var outDiffTex: texture_storage_2d<rgba16float, write>;
@group(0) @binding(15) var outSpecTex: texture_storage_2d<rgba16float, write>;
@group(0) @binding(16) var outCleanTex: texture_storage_2d<rgba16float, write>;
@group(0) @binding(17) var outMomTex: texture_storage_2d<rgba16float, write>;

@group(1) @binding(0) var<uniform> D: SvgfDecoupledUniforms;

fn isDisoccluded(
  ns: vec3<f32>,
  prevN: vec3<f32>,
  prevWorldPt: vec3<f32>,
  pg2WorldPt: vec3<f32>,
  matId: f32,
  prevMatId: f32,
  zCur: f32,
  rough: f32,
  prevRough: f32
) -> bool {
  if (prevRough < 0.0 || prevMatId < -0.5) { return true; }
  if (dot(ns, prevN) <= 0.88) { return true; }
  if (abs(matId - prevMatId) >= 0.5) { return true; }
  let pDiff = prevWorldPt - pg2WorldPt;
  let planeDist = abs(dot(pDiff, ns));
  let worldDist = length(pDiff);
  if (planeDist >= zCur * 0.03 + 0.015) { return true; }
  if (worldDist >= zCur * 0.14 + 0.06) { return true; }
  if (abs(rough - prevRough) >= 0.25) { return true; }
  return false;
}

@compute @workgroup_size(8, 8)
fn temporalMain(@builtin(global_invocation_id) gid: vec3<u32>) {
  let w = D.dims.x;
  let h = D.dims.y;
  if (gid.x >= w || gid.y >= h) { return; }

  let coord = vec2<i32>(i32(gid.x), i32(gid.y));
  let cDiff = textureLoad(curDiffTex, coord, 0);
  let cSpec = textureLoad(curSpecTex, coord, 0);
  let cClean = textureLoad(curCleanTex, coord, 0);
  let g0 = textureLoad(curGbuf0Tex, coord, 0);
  let g1 = textureLoad(curGbuf1Tex, coord, 0);
  let g2 = textureLoad(curGbuf2Tex, coord, 0);
  let sa = textureLoad(curSpecAlbTex, coord, 0);

  let hasSurf = (g1.w >= 0.0) && (g2.w >= -0.5);
  let curCleanVal = clampFiniteRgb(cClean.rgb + select(vec3<f32>(0.0), cDiff.rgb + cSpec.rgb, g2.w == -4.0), 65000.0);
  if (!hasSurf) {
    textureStore(outDiffTex, coord, vec4<f32>(0.0, 0.0, 0.0, 1.0));
    textureStore(outSpecTex, coord, vec4<f32>(0.0, 0.0, 0.0, 1.0));
    textureStore(outCleanTex, coord, vec4<f32>(curCleanVal, clampFiniteScalar(cClean.a, 0.0, 1.0)));
    textureStore(outMomTex, coord, vec4<f32>(0.0));
    return;
  }

  let diffAlb = max(g0.rgb, vec3<f32>(0.03));
  let specAlb = max(sa.rgb, vec3<f32>(0.03));
  let clearcoat = clamp(sa.w, 0.0, 1.0);
  let rough = clamp(g1.w, 0.04, 1.0);
  let ns = g1.xyz;
  let zCur = max(g0.w, 0.05);
  let curWorldPt = g2.xyz;
  let objDelta = textureLoad(curMotionTex, coord, 0).xyz;
  let prevWorldPt = curWorldPt + objDelta;
  let matId = g2.w;
  let effTspec = max(cSpec.a, 0.0);

  let curDiffDemod = clampFiniteRgb(max(cDiff.rgb, vec3<f32>(0.0)) / diffAlb, 65000.0);
  let curSpecDemod = clampFiniteRgb(max(cSpec.rgb, vec3<f32>(0.0)) / specAlb, 65000.0);

  let curM1Diff = min(lumaRec709(curDiffDemod), 250.0);
  let curM2Diff = min(curM1Diff * curM1Diff, 62500.0);
  let curM1Spec = min(lumaRec709(curSpecDemod), 250.0);
  let curM2Spec = min(curM1Spec * curM1Spec, 62500.0);

  var outDiff = curDiffDemod;
  var outSpec = curSpecDemod;
  var outClean = curCleanVal;
  var outM1Diff = curM1Diff;
  var outM2Diff = curM2Diff;
  var outM1Spec = curM1Spec;
  var outM2Spec = curM2Spec;
  var histLenDiff: f32 = 1.0;
  var histLenSpec: f32 = 1.0;

  let wi = i32(w);
  let hi = i32(h);

  if (D.dims.z != 0u && D.dims.w != 0u) {
    // 1. Primary surface motion-vector reprojection (prevWorldPt -> prev camera UV)
    let surfNdc = projectRelToNdc(
      prevWorldPt - D.prevOrigin.xyz,
      D.prevFwd.xyz,
      D.prevRight.xyz,
      D.prevUp.xyz,
      D.prevOrigin.w > 0.5,
      D.prevFwd.w,
      D.prevRight.w
    );

    var surfValid = false;
    var surfUv = vec2<f32>(-1.0);
    var prevDiffSurf = vec3<f32>(0.0);
    var prevSpecSurf = vec3<f32>(0.0);
    var prevCleanSurf = vec3<f32>(0.0);
    var prevMomSurf = vec4<f32>(0.0);
    var prevHistDiffSurf: f32 = 0.0;
    var prevHistSpecSurf: f32 = 0.0;

    if (surfNdc.z > 0.5 && abs(surfNdc.x) <= 1.0 && abs(surfNdc.y) <= 1.0) {
      surfUv = vec2<f32>(surfNdc.x * 0.5 + 0.5, 0.5 - surfNdc.y * 0.5);
      let pxF = surfUv.x * f32(w) - 0.5;
      let pyF = surfUv.y * f32(h) - 0.5;
      let x0 = i32(floor(pxF));
      let y0 = i32(floor(pyF));
      let fx = clamp(pxF - f32(x0), 0.0, 1.0);
      let fy = clamp(pyF - f32(y0), 0.0, 1.0);
      var wSumSurf: f32 = 0.0;

      for (var ty: i32 = 0; ty <= 1; ty += 1) {
        let py = y0 + ty;
        if (py < 0 || py >= hi) { continue; }
        let wy = select(1.0 - fy, fy, ty == 1);
        for (var tx: i32 = 0; tx <= 1; tx += 1) {
          let px = x0 + tx;
          if (px < 0 || px >= wi) { continue; }
          let wt = wy * select(1.0 - fx, fx, tx == 1);
          if (wt <= 1e-6) { continue; }
          let pc = vec2<i32>(px, py);
          let pg1 = textureLoad(prevGbuf1Tex, pc, 0);
          let pg2 = textureLoad(prevGbuf2Tex, pc, 0);
          if (!isDisoccluded(ns, pg1.xyz, prevWorldPt, pg2.xyz, matId, pg2.w, zCur, rough, pg1.w)) {
            let pd = textureLoad(prevDiffTex, pc, 0);
            let ps = textureLoad(prevSpecTex, pc, 0);
            let pcl = textureLoad(prevCleanTex, pc, 0);
            let pm = textureLoad(prevMomTex, pc, 0);
            prevDiffSurf += pd.rgb * wt;
            prevSpecSurf += ps.rgb * wt;
            prevCleanSurf += pcl.rgb * wt;
            prevMomSurf += pm * wt;
            prevHistDiffSurf += pd.a * wt;
            prevHistSpecSurf += ps.a * wt;
            wSumSurf += wt;
          }
        }
      }

      if (wSumSurf > 1e-4) {
        let invW = 1.0 / wSumSurf;
        prevDiffSurf *= invW;
        prevSpecSurf *= invW;
        prevCleanSurf *= invW;
        prevMomSurf *= invW;
        prevHistDiffSurf *= invW;
        prevHistSpecSurf *= invW;
        surfValid = true;
      }
    }

    // 2. Virtual Hit Point X_virtual reprojection for Specular & Clearcoat (continuous roughness weight)
    let ndcX = ((f32(gid.x) + 0.5) / f32(w)) * 2.0 - 1.0;
    let ndcY = 1.0 - ((f32(gid.y) + 0.5) / f32(h)) * 2.0;
    let rdPrim = select(
      normalize(D.curFwd.xyz + D.curRight.xyz * ndcX + D.curUp.xyz * ndcY),
      normalize(D.curFwd.xyz),
      D.curOrigin.w > 0.5
    );
    let effRoughForVirt = select(rough, min(rough, 0.18), clearcoat > 0.05);
    let virtWeight = (1.0 - smoothstep(0.05, 0.45, effRoughForVirt)) * select(0.0, 1.0, effTspec > 1e-4);

    var virtValid = false;
    var prevSpecVirt = vec3<f32>(0.0);
    var prevMomSpecVirt = vec2<f32>(0.0);
    var prevHistSpecVirt: f32 = 0.0;

    if (virtWeight > 0.01) {
      let isInfVirt = effTspec >= 499.0;
      let xVirtual = prevWorldPt + rdPrim * min(effTspec, 500.0);
      let isOrthoPrev = D.prevOrigin.w > 0.5;
      let virtRel = select(xVirtual - D.prevOrigin.xyz, rdPrim, isInfVirt && (D.prevOrigin.w <= 0.5));
      let virtNdc = projectRelToNdc(
        virtRel,
        D.prevFwd.xyz,
        D.prevRight.xyz,
        D.prevUp.xyz,
        isOrthoPrev,
        D.prevFwd.w,
        D.prevRight.w
      );

      if (virtNdc.z > 0.5 && abs(virtNdc.x) <= 1.0 && abs(virtNdc.y) <= 1.0) {
        let virtUv = vec2<f32>(virtNdc.x * 0.5 + 0.5, 0.5 - virtNdc.y * 0.5);
        let targetUv = select(virtUv, mix(surfUv, virtUv, virtWeight), surfValid);
        let vPxF = targetUv.x * f32(w) - 0.5;
        let vPyF = targetUv.y * f32(h) - 0.5;
        let vx0 = i32(floor(vPxF));
        let vy0 = i32(floor(vPyF));
        let vfx = clamp(vPxF - f32(vx0), 0.0, 1.0);
        let vfy = clamp(vPyF - f32(vy0), 0.0, 1.0);
        var wSumVirt: f32 = 0.0;

        for (var ty: i32 = 0; ty <= 1; ty += 1) {
          let py = vy0 + ty;
          if (py < 0 || py >= hi) { continue; }
          let wy = select(1.0 - vfy, vfy, ty == 1);
          for (var tx: i32 = 0; tx <= 1; tx += 1) {
            let px = vx0 + tx;
            if (px < 0 || px >= wi) { continue; }
            let wt = wy * select(1.0 - vfx, vfx, tx == 1);
            if (wt <= 1e-6) { continue; }
            let pc = vec2<i32>(px, py);
            let pg1 = textureLoad(prevGbuf1Tex, pc, 0);
            let pg2 = textureLoad(prevGbuf2Tex, pc, 0);
            if (pg1.w < 0.0 || pg2.w < -0.5) { continue; }
            if (
              dot(ns, pg1.xyz) > 0.82 &&
              abs(matId - pg2.w) < 0.5 &&
              abs(rough - pg1.w) < 0.25
            ) {
              let ps = textureLoad(prevSpecTex, pc, 0);
              let pm = textureLoad(prevMomTex, pc, 0);
              prevSpecVirt += ps.rgb * wt;
              prevMomSpecVirt += pm.zw * wt;
              prevHistSpecVirt += ps.a * wt;
              wSumVirt += wt;
            }
          }
        }

        if (wSumVirt > 1e-4) {
          let invV = 1.0 / wSumVirt;
          prevSpecVirt *= invV;
          prevMomSpecVirt *= invV;
          prevHistSpecVirt *= invV;
          virtValid = true;
        }
      }
    }

    let specHasPrev = virtValid || surfValid;
    let prevSpecCand = select(prevSpecSurf, prevSpecVirt, virtValid);
    let prevCleanCand = prevCleanSurf;
    let prevMomSpecCand = select(prevMomSurf.zw, prevMomSpecVirt, virtValid);
    let prevHistSpecCand = select(prevHistSpecSurf, prevHistSpecVirt, virtValid);

    if (surfValid || specHasPrev) {
      // 3. 3x3 same-surface YCoCg variance clipping per decoupled channel
      var sumDiffY = vec3<f32>(0.0);
      var sumDiffY2 = vec3<f32>(0.0);
      var sumSpecY = vec3<f32>(0.0);
      var sumSpecY2 = vec3<f32>(0.0);
      var sumCleanY = vec3<f32>(0.0);
      var sumCleanY2 = vec3<f32>(0.0);
      var yCnt: f32 = 0.0;

      for (var dy: i32 = -1; dy <= 1; dy += 1) {
        let yy = i32(gid.y) + dy;
        if (yy < 0 || yy >= hi) { continue; }
        for (var dx: i32 = -1; dx <= 1; dx += 1) {
          let xx = i32(gid.x) + dx;
          if (xx < 0 || xx >= wi) { continue; }
          let qc = vec2<i32>(xx, yy);
          let qg1 = textureLoad(curGbuf1Tex, qc, 0);
          let qg2 = textureLoad(curGbuf2Tex, qc, 0);
          if ((dx == 0 && dy == 0) || (qg1.w >= 0.0 && qg2.w >= -0.5 && dot(ns, qg1.xyz) > 0.85 && abs(matId - qg2.w) < 0.5)) {
            let qg0 = textureLoad(curGbuf0Tex, qc, 0);
            let qsa = textureLoad(curSpecAlbTex, qc, 0);
            let qdAlb = max(qg0.rgb, vec3<f32>(0.03));
            let qsAlb = max(qsa.rgb, vec3<f32>(0.03));
            let qd = clampFiniteRgb(max(textureLoad(curDiffTex, qc, 0).rgb, vec3<f32>(0.0)) / qdAlb, 65000.0);
            let qs = clampFiniteRgb(max(textureLoad(curSpecTex, qc, 0).rgb, vec3<f32>(0.0)) / qsAlb, 65000.0);
            let qcl = clampFiniteRgb(textureLoad(curCleanTex, qc, 0).rgb, 65000.0);
            let yd = rgbToYCoCg(qd);
            let ys = rgbToYCoCg(qs);
            let ycl = rgbToYCoCg(qcl);
            sumDiffY += yd;
            sumDiffY2 += yd * yd;
            sumSpecY += ys;
            sumSpecY2 += ys * ys;
            sumCleanY += ycl;
            sumCleanY2 += ycl * ycl;
            yCnt += 1.0;
          }
        }
      }

      let invY = 1.0 / max(yCnt, 1.0);
      let maxHist = max(D.cfg0.y, 1.0);

      if (surfValid) {
        let muD = sumDiffY * invY;
        let sigD = sqrt(max(sumDiffY2 * invY - muD * muD, vec3<f32>(0.0)));
        let prevDY = rgbToYCoCg(max(prevDiffSurf, vec3<f32>(0.0)));
        let clampedDY = clamp(prevDY, muD - 1.35 * sigD, muD + 1.35 * sigD);
        let clampedPrevDiff = max(yCoCgToRgb(clampedDY), vec3<f32>(0.0));

        let muCl = sumCleanY * invY;
        let sigCl = sqrt(max(sumCleanY2 * invY - muCl * muCl, vec3<f32>(0.0)));
        let cleanSig = max(D.cfg1.y, 0.5);
        let prevClY = rgbToYCoCg(max(prevCleanCand, vec3<f32>(0.0)));
        let clampedClY = clamp(prevClY, muCl - cleanSig * sigCl, muCl + cleanSig * sigCl);
        let clampedPrevClean = max(yCoCgToRgb(clampedClY), vec3<f32>(0.0));

        histLenDiff = min(max(prevHistDiffSurf, 0.0) + 1.0, maxHist);
        let alphaDiff = max(1.0 / histLenDiff, D.cfg0.x);
        // Clean holds noise-free primary emissives, sky miss, and delta transmission:
        // preserve crisp HDR primary emissives with alphaClean = 1.0 (zero bilinear bleed)
        // while allowing subtle temporal AA blend on non-HDR Clean.
        let curCleanMax = max(curCleanVal.r, max(curCleanVal.g, curCleanVal.b));
        let prevCleanMax = max(clampedPrevClean.r, max(clampedPrevClean.g, clampedPrevClean.b));
        let alphaClean = select(max(alphaDiff, 0.92), 1.0, max(curCleanMax, prevCleanMax) > 0.95);
        outDiff = mix(clampedPrevDiff, curDiffDemod, alphaDiff);
        outClean = mix(clampedPrevClean, curCleanVal, alphaClean);
        outM1Diff = mix(prevMomSurf.x, curM1Diff, alphaDiff);
        outM2Diff = mix(prevMomSurf.y, curM2Diff, alphaDiff);
      }

      if (specHasPrev) {
        let muS = sumSpecY * invY;
        let sigS = sqrt(max(sumSpecY2 * invY - muS * muS, vec3<f32>(0.0)));
        let specRoughNorm = smoothstep(0.04, 0.35, rough);
        let specSig = mix(0.80, max(D.cfg1.z, 0.5), specRoughNorm);
        let prevSY = rgbToYCoCg(max(prevSpecCand, vec3<f32>(0.0)));
        let clampedSY = clamp(prevSY, muS - specSig * sigS, muS + specSig * sigS);
        let clampedPrevSpec = max(yCoCgToRgb(clampedSY), vec3<f32>(0.0));

        // Continuous roughness-aware alphaMinSpec (zero rough < 0.08 cutoff)
        let alphaMinSpec = mix(0.28, 0.08, smoothstep(0.04, 0.45, rough));
        histLenSpec = min(max(prevHistSpecCand, 0.0) + 1.0, maxHist);
        let alphaSpec = max(1.0 / histLenSpec, alphaMinSpec);

        outSpec = mix(clampedPrevSpec, curSpecDemod, alphaSpec);
        outM1Spec = mix(prevMomSpecCand.x, curM1Spec, alphaSpec);
        outM2Spec = mix(prevMomSpecCand.y, curM2Spec, alphaSpec);
      }
    }
  }

  textureStore(outDiffTex, coord, vec4<f32>(clampFiniteRgb(outDiff, 65000.0), clampFiniteScalar(histLenDiff, 1.0, 64.0)));
  textureStore(outSpecTex, coord, vec4<f32>(clampFiniteRgb(outSpec, 65000.0), clampFiniteScalar(histLenSpec, 1.0, 64.0)));
  textureStore(outCleanTex, coord, vec4<f32>(clampFiniteRgb(outClean, 65000.0), clampFiniteScalar(effTspec, 0.0, 65000.0)));
  textureStore(
    outMomTex,
    coord,
    vec4<f32>(
      clampFiniteScalar(outM1Diff, 0.0, 250.0),
      clampFiniteScalar(outM2Diff, 0.0, 62500.0),
      clampFiniteScalar(outM1Spec, 0.0, 250.0),
      clampFiniteScalar(outM2Spec, 0.0, 62500.0)
    )
  );
}

// === SECTION: SVGF_PREBLUR ===
// @include WGSL_SVGF_COMMON

@group(0) @binding(0) var inDiffTex: texture_2d<f32>;
@group(0) @binding(1) var inSpecTex: texture_2d<f32>;
@group(0) @binding(2) var inCleanTex: texture_2d<f32>;
@group(0) @binding(3) var inMomTex: texture_2d<f32>;
@group(0) @binding(4) var curGbuf0Tex: texture_2d<f32>;
@group(0) @binding(5) var curGbuf1Tex: texture_2d<f32>;
@group(0) @binding(6) var curGbuf2Tex: texture_2d<f32>;
@group(0) @binding(7) var outDiffTex: texture_storage_2d<rgba16float, write>;
@group(0) @binding(8) var outSpecTex: texture_storage_2d<rgba16float, write>;
@group(0) @binding(9) var outCleanTex: texture_storage_2d<rgba16float, write>;
@group(0) @binding(10) var outMomTex: texture_storage_2d<rgba16float, write>;

@group(1) @binding(0) var<uniform> D: SvgfDecoupledUniforms;

@compute @workgroup_size(8, 8)
fn preBlurMain(@builtin(global_invocation_id) gid: vec3<u32>) {
  let w = D.dims.x;
  let h = D.dims.y;
  if (gid.x >= w || gid.y >= h) { return; }

  let coord = vec2<i32>(i32(gid.x), i32(gid.y));
  let cDiff = textureLoad(inDiffTex, coord, 0);
  let cSpec = textureLoad(inSpecTex, coord, 0);
  let cClean = textureLoad(inCleanTex, coord, 0);
  let cMom = textureLoad(inMomTex, coord, 0);
  let g0 = textureLoad(curGbuf0Tex, coord, 0);
  let g1 = textureLoad(curGbuf1Tex, coord, 0);
  let g2 = textureLoad(curGbuf2Tex, coord, 0);

  let histDiff = max(cDiff.a, 1.0);
  let histSpec = max(cSpec.a, 1.0);
  let hasSurf = (g1.w >= 0.0) && (g2.w >= -0.5);

  if (!hasSurf) {
    textureStore(outDiffTex, coord, vec4<f32>(clampFiniteRgb(cDiff.rgb, 65000.0), histDiff));
    textureStore(outSpecTex, coord, vec4<f32>(clampFiniteRgb(cSpec.rgb, 65000.0), histSpec));
    textureStore(outCleanTex, coord, vec4<f32>(clampFiniteRgb(cClean.rgb, 65000.0), clampFiniteScalar(cClean.a, 0.0, 1.0)));
    textureStore(outMomTex, coord, vec4<f32>(0.0));
    return;
  }

  let a0 = g0.rgb;
  let z0 = max(g0.w, 0.05);
  let n0 = g1.xyz;
  let rough = clamp(g1.w, 0.04, 1.0);
  let p0 = g2.xyz;
  let mId0 = g2.w;

  var diff0 = clampFiniteRgb(cDiff.rgb, 65000.0);
  var spec0 = clampFiniteRgb(cSpec.rgb, 65000.0);

  let wi = i32(w);
  let hi = i32(h);

  // Pass-0 Same-Surface 3x3 Firefly Suppression for Diffuse & Specular (extended emissives live in Clean and are untouched)
  if (histDiff < 4.5 || histSpec < 4.5) {
    var fSumD: f32 = 0.0;
    var fSumD2: f32 = 0.0;
    var fSumS: f32 = 0.0;
    var fSumS2: f32 = 0.0;
    var fCnt: f32 = 0.0;
    for (var dy: i32 = -1; dy <= 1; dy += 1) {
      let yy = i32(gid.y) + dy;
      if (yy < 0 || yy >= hi) { continue; }
      for (var dx: i32 = -1; dx <= 1; dx += 1) {
        if (dx == 0 && dy == 0) { continue; }
        let xx = i32(gid.x) + dx;
        if (xx < 0 || xx >= wi) { continue; }
        let qc = vec2<i32>(xx, yy);
        let qg1 = textureLoad(curGbuf1Tex, qc, 0);
        let qg2 = textureLoad(curGbuf2Tex, qc, 0);
        if (qg1.w >= 0.0 && qg2.w >= -0.5 && dot(n0, qg1.xyz) > 0.85 && abs(mId0 - qg2.w) < 0.5) {
          let qlD = lumaRec709(textureLoad(inDiffTex, qc, 0).rgb);
          let qlS = lumaRec709(textureLoad(inSpecTex, qc, 0).rgb);
          fSumD += qlD;
          fSumD2 += qlD * qlD;
          fSumS += qlS;
          fSumS2 += qlS * qlS;
          fCnt += 1.0;
        }
      }
    }
    if (fCnt >= 3.0) {
      let invC = 1.0 / fCnt;
      if (histDiff < 4.5) {
        let mLD = fSumD * invC;
        let sLD = sqrt(max(fSumD2 * invC - mLD * mLD, 0.0));
        let cLD = lumaRec709(diff0);
        let capD = mLD + max(3.5 * sLD, 1.5 * mLD + 0.35);
        if (cLD > capD && cLD > 1e-4) {
          diff0 *= capD / cLD;
        }
      }
      if (histSpec < 4.5) {
        let mLS = fSumS * invC;
        let sLS = sqrt(max(fSumS2 * invC - mLS * mLS, 0.0));
        let cLS = lumaRec709(spec0);
        let capS = mLS + max(3.5 * sLS, 1.5 * mLS + 0.35);
        if (cLS > capS && cLS > 1e-4) {
          spec0 *= capS / cLS;
        }
      }
    }
  }

  // ReLAX 3x3 bilateral Pre-Blur + spatial variance estimation for short history (histLen < 4.0)
  let roughFac = smoothstep(0.04, 0.45, rough);
  let preBlendD = clamp((4.0 - histDiff) / 3.0, 0.0, 1.0);
  let preBlendS = clamp((4.0 - histSpec) / 3.0, 0.0, 1.0) * roughFac;

  var sumD = diff0;
  var wSumD: f32 = 1.0;
  var sumS = spec0;
  var wSumS: f32 = 1.0;
  var spLumD1: f32 = 0.0;
  var spLumD2: f32 = 0.0;
  var spLumS1: f32 = 0.0;
  var spLumS2: f32 = 0.0;
  var spCnt: f32 = 0.0;

  let needSpatial = (histDiff < 4.0) || (histSpec < 4.0);
  if (needSpatial) {
    for (var dy: i32 = -1; dy <= 1; dy += 1) {
      let yy = i32(gid.y) + dy;
      if (yy < 0 || yy >= hi) { continue; }
      for (var dx: i32 = -1; dx <= 1; dx += 1) {
        let xx = i32(gid.x) + dx;
        if (xx < 0 || xx >= wi) { continue; }
        let qc = vec2<i32>(xx, yy);
        let qg1 = textureLoad(curGbuf1Tex, qc, 0);
        let qg2 = textureLoad(curGbuf2Tex, qc, 0);
        if (qg1.w < 0.0 || qg2.w < -0.5) { continue; }
        let dn = max(dot(n0, qg1.xyz), 0.0);
        if (dn < 0.85 || abs(mId0 - qg2.w) >= 0.5) { continue; }
        let planeDist = abs(dot(qg2.xyz - p0, n0));
        let dz = planeDist / (z0 * 0.04 + 0.012);
        if (dz > 3.0) { continue; }

        let qg0 = textureLoad(curGbuf0Tex, qc, 0);
        let qD = select(textureLoad(inDiffTex, qc, 0).rgb, diff0, dx == 0 && dy == 0);
        let qS = select(textureLoad(inSpecTex, qc, 0).rgb, spec0, dx == 0 && dy == 0);
        let lD = min(lumaRec709(qD), 250.0);
        let lS = min(lumaRec709(qS), 250.0);
        spLumD1 += lD;
        spLumD2 += lD * lD;
        spLumS1 += lS;
        spLumS2 += lS * lS;
        spCnt += 1.0;

        if (dx != 0 || dy != 0) {
          let wSp = exp(-f32(dx * dx + dy * dy) * 0.45 - dz);
          let da2 = dot(a0 - qg0.rgb, a0 - qg0.rgb);
          let wD = wSp * exp(-da2 * 16.0);
          let wS = wSp * exp(-abs(rough - qg1.w) / mix(0.05, 0.22, roughFac)) * pow(max(dn, 1e-4), mix(96.0, 20.0, roughFac));
          sumD += qD * wD;
          wSumD += wD;
          sumS += qS * wS;
          wSumS += wS;
        }
      }
    }
  }

  let blurredD = mix(diff0, sumD / max(wSumD, 1e-5), preBlendD);
  let blurredS = mix(spec0, sumS / max(wSumS, 1e-5), preBlendS);

  var varDiff = max(cMom.y - cMom.x * cMom.x, 0.0);
  var varSpec = max(cMom.w - cMom.z * cMom.z, 0.0);
  if (spCnt > 1.5) {
    let invS = 1.0 / spCnt;
    if (histDiff < 4.0) {
      let smD = spLumD1 * invS;
      let spVarD = max(spLumD2 * invS - smD * smD, 0.0);
      varDiff = max(varDiff, spVarD * 2.0 + 0.02 * preBlendD);
    }
    if (histSpec < 4.0) {
      let smS = spLumS1 * invS;
      let spVarS = max(spLumS2 * invS - smS * smS, 0.0);
      varSpec = max(varSpec, spVarS * 2.0 + 0.015 * preBlendS);
    }
  }

  textureStore(outDiffTex, coord, vec4<f32>(clampFiniteRgb(blurredD, 65000.0), histDiff));
  textureStore(outSpecTex, coord, vec4<f32>(clampFiniteRgb(blurredS, 65000.0), histSpec));
  textureStore(outCleanTex, coord, vec4<f32>(clampFiniteRgb(cClean.rgb, 65000.0), histSpec));
  textureStore(
    outMomTex,
    coord,
    vec4<f32>(
      clampFiniteScalar(cMom.x, 0.0, 250.0),
      clampFiniteScalar(varDiff, 0.0, 62500.0),
      clampFiniteScalar(cMom.z, 0.0, 250.0),
      clampFiniteScalar(varSpec, 0.0, 62500.0)
    )
  );
}

// === SECTION: SVGF_ATROUS ===
// @include WGSL_SVGF_COMMON

@group(0) @binding(0) var inDiffTex: texture_2d<f32>;
@group(0) @binding(1) var inSpecTex: texture_2d<f32>;
@group(0) @binding(2) var inMomTex: texture_2d<f32>;
@group(0) @binding(3) var curGbuf0Tex: texture_2d<f32>;
@group(0) @binding(4) var curGbuf1Tex: texture_2d<f32>;
@group(0) @binding(5) var curGbuf2Tex: texture_2d<f32>;
@group(0) @binding(6) var outDiffTex: texture_storage_2d<rgba16float, write>;
@group(0) @binding(7) var outSpecTex: texture_storage_2d<rgba16float, write>;
@group(0) @binding(8) var outMomTex: texture_storage_2d<rgba16float, write>;

@group(1) @binding(0) var<uniform> D: SvgfDecoupledUniforms;

@compute @workgroup_size(8, 8)
fn atrousMain(@builtin(global_invocation_id) gid: vec3<u32>) {
  let w = D.dims.x;
  let h = D.dims.y;
  if (gid.x >= w || gid.y >= h) { return; }

  let coord = vec2<i32>(i32(gid.x), i32(gid.y));
  let cDiff = textureLoad(inDiffTex, coord, 0);
  let cSpec = textureLoad(inSpecTex, coord, 0);
  let cMom = textureLoad(inMomTex, coord, 0);
  let g0 = textureLoad(curGbuf0Tex, coord, 0);
  let g1 = textureLoad(curGbuf1Tex, coord, 0);
  let g2 = textureLoad(curGbuf2Tex, coord, 0);

  let hasSurf = (g1.w >= 0.0) && (g2.w >= -0.5);
  if (!hasSurf) {
    textureStore(outDiffTex, coord, vec4<f32>(clampFiniteRgb(cDiff.rgb, 65000.0), max(cDiff.a, 1.0)));
    textureStore(outSpecTex, coord, vec4<f32>(clampFiniteRgb(cSpec.rgb, 65000.0), max(cSpec.a, 1.0)));
    textureStore(outMomTex, coord, vec4<f32>(0.0));
    return;
  }

  let diff0 = clampFiniteRgb(cDiff.rgb, 65000.0);
  let spec0 = clampFiniteRgb(cSpec.rgb, 65000.0);
  let a0 = g0.rgb;
  let z0 = max(g0.w, 0.05);
  let n0 = g1.xyz;
  let rough = clamp(g1.w, 0.04, 1.0);
  let p0 = g2.xyz;
  let mId0 = g2.w;

  let wi = i32(w);
  let hi = i32(h);

  // 3x3 Gaussian-filtered variance per decoupled channel
  var gW = array<f32, 3>(0.25, 0.5, 0.25);
  var varSumD: f32 = 0.0;
  var varSumS: f32 = 0.0;
  var varW: f32 = 0.0;
  for (var dy: i32 = -1; dy <= 1; dy += 1) {
    let yy = i32(gid.y) + dy;
    if (yy < 0 || yy >= hi) { continue; }
    for (var dx: i32 = -1; dx <= 1; dx += 1) {
      let xx = i32(gid.x) + dx;
      if (xx < 0 || xx >= wi) { continue; }
      let qc = vec2<i32>(xx, yy);
      let qg1v = textureLoad(curGbuf1Tex, qc, 0);
      let qg2v = textureLoad(curGbuf2Tex, qc, 0);
      if (qg1v.w >= 0.0 && qg2v.w >= -0.5 && dot(n0, qg1v.xyz) >= 0.78 && abs(qg2v.w - mId0) < 0.5) {
        let planeDistV = abs(dot(qg2v.xyz - p0, n0));
        if (planeDistV / (z0 * 0.035 + 0.004) <= 4.0) {
          let qm = textureLoad(inMomTex, qc, 0);
          let wv = gW[dy + 1] * gW[dx + 1];
          varSumD += max(qm.y, 0.0) * wv;
          varSumS += max(qm.w, 0.0) * wv;
          varW += wv;
        }
      }
    }
  }

  let nextVarD = select(max(cMom.y, 0.0), varSumD / varW, varW > 1e-4);
  let nextVarS = select(max(cMom.w, 0.0), varSumS / varW, varW > 1e-4);
  let varDecay = max(D.cfg1.x, 1e-4);
  let stdDiff = sqrt(max(nextVarD * varDecay, 0.0));
  let stdSpec = sqrt(max(nextVarS * varDecay, 0.0));

  let lumDiff0 = lumaRec709(diff0);
  let lumSpec0 = lumaRec709(spec0);

  // Continuous roughness-aware specular kernel (zero rough < 0.08 hard cutoff)
  let roughFac = smoothstep(0.04, 0.50, rough);
  let sigmaDiff = max(max(D.cfg0.z * stdDiff, 0.08 * (0.15 + lumDiff0)), 1e-4);
  let sigmaSpecBase = max(D.cfg0.w * stdSpec, 0.06 * (0.12 + lumSpec0));
  let sigmaSpec = max(sigmaSpecBase * mix(0.22, 1.0, roughFac), 1e-4);
  let stepI = i32(max(1u, D.flags.y));
  let wideGate = select(1.0, smoothstep(0.035, 0.16, rough), D.flags.y >= 4u);

  var sumD = diff0 * 0.25;
  var wSumD: f32 = 0.25;
  var sumS = spec0 * 0.25;
  var wSumS: f32 = 0.25;

  for (var dy: i32 = -1; dy <= 1; dy += 1) {
    let yy = i32(gid.y) + dy * stepI;
    if (yy < 0 || yy >= hi) { continue; }
    for (var dx: i32 = -1; dx <= 1; dx += 1) {
      if (dx == 0 && dy == 0) { continue; }
      let xx = i32(gid.x) + dx * stepI;
      if (xx < 0 || xx >= wi) { continue; }

      let qc = vec2<i32>(xx, yy);
      let qg1 = textureLoad(curGbuf1Tex, qc, 0);
      let qg2 = textureLoad(curGbuf2Tex, qc, 0);
      if (qg1.w < 0.0 || qg2.w < -0.5 || abs(qg2.w - mId0) >= 0.5) { continue; }
      let dn = max(dot(n0, qg1.xyz), 0.0);
      if (dn < 0.78) { continue; }

      let qg0 = textureLoad(curGbuf0Tex, qc, 0);
      let planeDist = abs(dot(qg2.xyz - p0, n0));
      let dz = planeDist / (z0 * 0.035 + 0.004);
      if (dz > 4.0) { continue; }

      let qDiff = clampFiniteRgb(textureLoad(inDiffTex, qc, 0).rgb, 65000.0);
      let qSpec = clampFiniteRgb(textureLoad(inSpecTex, qc, 0).rgb, 65000.0);

      let wSpatial = select(0.0625, 0.125, (abs(dx) + abs(dy)) == 1);
      let wZ = exp(-dz);

      // Diffuse weights
      let dn2 = dn * dn;
      let dn4 = dn2 * dn2;
      let dn8 = dn4 * dn4;
      let dn16 = dn8 * dn8;
      let wND = dn16 * dn16;
      let wAD = exp(-dot(a0 - qg0.rgb, a0 - qg0.rgb) * 18.0);
      let wLD = exp(-abs(lumDiff0 - lumaRec709(qDiff)) / sigmaDiff);
      let wtD = wSpatial * wND * wZ * wAD * wLD;
      sumD += qDiff * wtD;
      wSumD += wtD;

      // Specular weights (continuous normal/roughness/luma selectivity + smooth wide-step gate)
      let qRough = clamp(qg1.w, 0.04, 1.0);
      let wNS = pow(max(dn, 1e-4), mix(128.0, 24.0, roughFac));
      let wRS = exp(-abs(rough - qRough) / mix(0.04, 0.20, roughFac));
      let wLS = exp(-abs(lumSpec0 - lumaRec709(qSpec)) / sigmaSpec);
      let wtS = wSpatial * wNS * wZ * wRS * wLS * wideGate;
      sumS += qSpec * wtS;
      wSumS += wtS;
    }
  }

  textureStore(outDiffTex, coord, vec4<f32>(clampFiniteRgb(sumD / max(wSumD, 1e-5), 65000.0), max(cDiff.a, 1.0)));
  textureStore(outSpecTex, coord, vec4<f32>(clampFiniteRgb(sumS / max(wSumS, 1e-5), 65000.0), max(cSpec.a, 1.0)));
  textureStore(
    outMomTex,
    coord,
    vec4<f32>(
      clampFiniteScalar(cMom.x, 0.0, 250.0),
      clampFiniteScalar(nextVarD, 0.0, 62500.0),
      clampFiniteScalar(cMom.z, 0.0, 250.0),
      clampFiniteScalar(nextVarS, 0.0, 62500.0)
    )
  );
}

// === SECTION: SVGF_VOL_FILTER ===
// @include WGSL_SVGF_COMMON

@group(0) @binding(0) var curVolTex: texture_2d<f32>;
@group(0) @binding(1) var curGbuf0Tex: texture_2d<f32>;
@group(0) @binding(2) var curGbuf1Tex: texture_2d<f32>;
@group(0) @binding(3) var curGbuf2Tex: texture_2d<f32>;
@group(0) @binding(4) var outVolTex: texture_storage_2d<rgba16float, write>;

@group(1) @binding(0) var<uniform> D: SvgfDecoupledUniforms;

@compute @workgroup_size(8, 8)
fn volFilterMain(@builtin(global_invocation_id) gid: vec3<u32>) {
  let w = D.dims.x;
  let h = D.dims.y;
  if (gid.x >= w || gid.y >= h) { return; }

  let coord = vec2<i32>(i32(gid.x), i32(gid.y));
  let v0 = textureLoad(curVolTex, coord, 0);
  let g0 = textureLoad(curGbuf0Tex, coord, 0);
  let g1 = textureLoad(curGbuf1Tex, coord, 0);
  let g2 = textureLoad(curGbuf2Tex, coord, 0);
  let hasSurf = (g1.w >= 0.0) && (g2.w >= -0.5);
  let z0 = select(50.0, max(g0.w, 0.05), hasSurf);

  let wi = i32(w);
  let hi = i32(h);
  var sumL = vec3<f32>(0.0);
  var wSum: f32 = 0.0;

  // Depth-only 3x3 bilateral filter on L_vol ONLY; preserve T_vol (v0.a) strictly unmodified
  for (var dy: i32 = -1; dy <= 1; dy += 1) {
    let yy = i32(gid.y) + dy;
    if (yy < 0 || yy >= hi) { continue; }
    for (var dx: i32 = -1; dx <= 1; dx += 1) {
      let xx = i32(gid.x) + dx;
      if (xx < 0 || xx >= wi) { continue; }
      let qc = vec2<i32>(xx, yy);
      let qv = textureLoad(curVolTex, qc, 0);
      let qg0 = textureLoad(curGbuf0Tex, qc, 0);
      let qg1 = textureLoad(curGbuf1Tex, qc, 0);
      let qg2 = textureLoad(curGbuf2Tex, qc, 0);
      let qHasSurf = (qg1.w >= 0.0) && (qg2.w >= -0.5);
      if (qHasSurf != hasSurf) { continue; }
      let zq = select(50.0, max(qg0.w, 0.05), qHasSurf);
      let wZ = exp(-abs(z0 - zq) / (z0 * 0.25 + 0.1));
      let wSp = exp(-f32(dx * dx + dy * dy) * 0.35);
      let wt = wSp * wZ;
      sumL += clampFiniteRgb(qv.rgb, 65000.0) * wt;
      wSum += wt;
    }
  }

  let filteredL = clampFiniteRgb(sumL / max(wSum, 1e-5), 65000.0);
  let rawT = clampFiniteScalar(v0.a, 0.0, 1.0);
  textureStore(outVolTex, coord, vec4<f32>(filteredL, rawT));
}

// === SECTION: SVGF_RECOMBINE ===
// @include WGSL_SVGF_COMMON

@group(0) @binding(0) var finalDiffTex: texture_2d<f32>;
@group(0) @binding(1) var finalSpecTex: texture_2d<f32>;
@group(0) @binding(2) var finalCleanTex: texture_2d<f32>;
@group(0) @binding(3) var volTex: texture_2d<f32>;
@group(0) @binding(4) var curGbuf0Tex: texture_2d<f32>;
@group(0) @binding(5) var curGbuf1Tex: texture_2d<f32>;
@group(0) @binding(6) var curSpecAlbTex: texture_2d<f32>;
@group(0) @binding(7) var curCleanTex: texture_2d<f32>;
@group(0) @binding(8) var curGbuf2Tex: texture_2d<f32>;
@group(0) @binding(9) var outFinalTex: texture_storage_2d<rgba16float, write>;

@group(1) @binding(0) var<uniform> D: SvgfDecoupledUniforms;

@compute @workgroup_size(8, 8)
fn recombineMain(@builtin(global_invocation_id) gid: vec3<u32>) {
  let w = D.dims.x;
  let h = D.dims.y;
  if (gid.x >= w || gid.y >= h) { return; }

  let coord = vec2<i32>(i32(gid.x), i32(gid.y));
  let diff = max(textureLoad(finalDiffTex, coord, 0).rgb, vec3<f32>(0.0));
  let spec = max(textureLoad(finalSpecTex, coord, 0).rgb, vec3<f32>(0.0));
  let clean = max(textureLoad(finalCleanTex, coord, 0).rgb, vec3<f32>(0.0));
  let vol = textureLoad(volTex, coord, 0);
  let g0 = textureLoad(curGbuf0Tex, coord, 0);
  let g1 = textureLoad(curGbuf1Tex, coord, 0);
  let g2 = textureLoad(curGbuf2Tex, coord, 0);
  let sa = textureLoad(curSpecAlbTex, coord, 0);
  let surfAlpha = clampFiniteScalar(textureLoad(curCleanTex, coord, 0).a, 0.0, 1.0);

  let hasSurf = (g1.w >= 0.0) && (g2.w >= -0.5);
  let diffAlb = max(g0.rgb, vec3<f32>(0.03));
  let specAlb = max(sa.rgb, vec3<f32>(0.03));
  // Resolve residual glossy noise after reconstruction. A pixel-wide
  // neighborhood may cross a silhouette, a reflection or a hard normal.
  var reflected = spec * specAlb;
  if (hasSurf && g1.w > 0.04 && g1.w < 0.16 && dot(reflected, reflected) > 0.0) {
    var sum = reflected;
    var weights = 1.0;
    let center = lumaRec709(reflected);
    var peak = 0.0;
    var peers = 0u;
    for (var y = -1; y <= 1; y++) {
      for (var x = -1; x <= 1; x++) {
        let q = coord + vec2<i32>(x, y);
        if ((x == 0 && y == 0) || any(q < vec2<i32>(0)) || any(q >= vec2<i32>(i32(w), i32(h)))) { continue; }
        let other = textureLoad(curGbuf2Tex, q, 0);
        if (other.w != g2.w || abs(dot(other.xyz - g2.xyz, g1.xyz)) > 0.004 + abs(g0.w) * 0.035) { continue; }
        let normal = textureLoad(curGbuf1Tex, q, 0);
        if (abs(normal.w - g1.w) >= 0.02) { continue; }
        let slope = normal.xyz - g1.xyz;
        let lobe = g1.w * g1.w;
        let nWeight = lobe * lobe / (lobe * lobe + dot(slope, slope));
        let rgb = textureLoad(finalSpecTex, q, 0).rgb * max(textureLoad(curSpecAlbTex, q, 0).rgb, vec3<f32>(0.03));
        let lum = lumaRec709(rgb);
        if (dot(slope, slope) < 0.0025) {
          peak = max(peak, lum);
          peers += 1u;
        }
        let edge = abs(center-lum) / (0.01 + center + lum);
        let weight = nWeight * (1.0 - smoothstep(0.22, 0.60, edge)) / f32(x*x + y*y);
        sum += weight * rgb;
        weights += weight;
      }
    }
    reflected = mix(sum / weights, reflected, smoothstep(0.08, 0.16, g1.w));
    // Keep connected highlights and geometric edges. Limit only an isolated
    // glossy impulse far above every compatible neighbor in scene-linear RGB.
    let limit = 4.0 * peak + 0.04;
    let blendedLuma = lumaRec709(reflected);
    // Alpha stores history length. Preserve persistent subpixel reflections.
    let history = textureLoad(finalSpecTex, coord, 0).a;
    if (history <= 1.0 && peers >= 6u && blendedLuma > limit) {
      reflected *= limit / blendedLuma;
    }
  }
  let surf = select(clean, diff * diffAlb + reflected + clean, hasSurf);

  let hasVol = D.flags.x != 0u;
  let tVol = clampFiniteScalar(vol.a, 0.0, 1.0);
  let tEff = select(1.0, tVol, hasVol);
  let lVol = select(vec3<f32>(0.0), max(vol.rgb, vec3<f32>(0.0)), hasVol);

  let outAlpha = select(surfAlpha, clamp(surfAlpha + (1.0 - surfAlpha) * (1.0 - tEff), 0.0, 1.0), hasVol);
  // Premultiplied surface + accumulated L_vol handles both opaque and transparent backgrounds seamlessly (no double surfAlpha)
  let finalRgb = clampFiniteRgb(tEff * surf + lVol, 65000.0);
  textureStore(outFinalTex, coord, vec4<f32>(finalRgb, outAlpha));
}

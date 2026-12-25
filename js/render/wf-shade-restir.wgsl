// Unified Wavefront Shading + ReSTIR DI Candidate Sampling, Temporal/Spatial Reuse & Accumulator
// Strict WebGPU 1.0 Core: <= 8 storage buffers per compute stage, array<vec4<u32>> Mega-Buffers,
// 1D ShadowRayQueue (wfCtrl[2]), and Tiled Super-Tile WF-ReSTIR DI (restirDiBuf = surf | res0 | res1).

// === SECTION: WF_SHADE_RESTIR ===
// @include WGSL_CORE_STRUCTS
// @include WGSL_WF_STEP_STRUCT

@group(0) @binding(0) var<uniform> U: Uniforms;
@group(0) @binding(1) var<storage, read> accelBuf: array<vec4<u32>>;
@group(0) @binding(2) var<storage, read> sceneAttrBuf: array<vec4<u32>>;
@group(0) @binding(3) var<storage, read> lightTreeBuf: array<vec4<u32>>;
@group(0) @binding(4) var<storage, read_write> wfPool: array<vec4<f32>>;
@group(0) @binding(5) var<storage, read_write> wfRayQueue: array<u32>;
@group(0) @binding(6) var<storage, read_write> wfShadowBuf: array<vec4<f32>>;
@group(0) @binding(7) var<storage, read_write> wfCtrl: array<atomic<u32>>;
@group(0) @binding(8) var<storage, read_write> restirDiBuf: array<vec4<u32>>;
@group(0) @binding(9) var<uniform> texAtlas: TexAtlasUniforms;
@group(0) @binding(10) var texArr0: texture_2d_array<f32>;
@group(0) @binding(11) var atlasSampler: sampler;
@group(0) @binding(12) var envTex: texture_2d<f32>;
@group(0) @binding(13) var texArr1: texture_2d_array<f32>;
@group(0) @binding(14) var texArr2: texture_2d_array<f32>;
@group(0) @binding(15) var clampSampler: sampler;
@group(0) @binding(16) var repeatClampSampler: sampler;
@group(0) @binding(17) var clampRepeatSampler: sampler;

@group(1) @binding(0) var<uniform> wfStep: WfStep;

// @include WGSL_QMC_LIB
// @include WGSL_TEX_SAMPLING_LIB
// @include WGSL_ENV_EVAL_LIB
// @include WGSL_LIGHT_ACCESS_LIB
// @include WGSL_ENV_CDF_LIB
// @include WGSL_AABB_HELPER
// @include WGSL_INST_PREV_LIB
// @include WGSL_SCENE_ATTR_LIB
// @include WGSL_BVH_TRAVERSAL_LIB
// @include WGSL_SHADER_VM_LIB
// @include WGSL_LIGHT_BVH_LIB
// @include WGSL_SHADOW_TRANSMITTANCE_LIB
// @include WGSL_PRINCIPLED_BSDF_LIB
// @include WGSL_SHADOW_TERMINATOR_LIB
// @include WGSL_RESTIR_EVAL_CORE_META_LIB
// @include WGSL_AOV_PACK_LIB

const SVGF_LOBE_DIFFUSE: u32 = 1u << 12u;
const SVGF_LOBE_SPECULAR: u32 = 2u << 12u;
const SVGF_LOBE_CLEAN: u32 = 3u << 12u;
const SVGF_LOBE_MASK: u32 = 3u << 12u;
const SVGF_NEED_TSPEC: u32 = 1u << 14u;
const EFF_TSPEC_SKY: f32 = 500.0;

fn svAddDiff(svBase: u32, c: vec3<f32>) {
  let cur = bitcast<vec4<f32>>(restirDiBuf[svBase]);
  restirDiBuf[svBase] = bitcast<vec4<u32>>(vec4<f32>(cur.rgb + c, cur.w));
}

fn svAddSpec(svBase: u32, c: vec3<f32>) {
  let cur = bitcast<vec4<f32>>(restirDiBuf[svBase + 1u]);
  restirDiBuf[svBase + 1u] = bitcast<vec4<u32>>(vec4<f32>(cur.rgb + c, cur.w));
}

fn svAddClean(svBase: u32, c: vec3<f32>) {
  let cur = bitcast<vec4<f32>>(restirDiBuf[svBase + 2u]);
  restirDiBuf[svBase + 2u] = bitcast<vec4<u32>>(vec4<f32>(cur.rgb + c, cur.w));
}

fn svSetAlpha(svBase: u32, a: f32) {
  let cur = bitcast<vec4<f32>>(restirDiBuf[svBase + 2u]);
  restirDiBuf[svBase + 2u] = bitcast<vec4<u32>>(vec4<f32>(cur.rgb, a));
}

fn svSetClearcoatAndAlbedos(svBase: u32, diffAlb: vec3<f32>, specAlb: vec3<f32>, clearcoat: f32) {
  let cur1 = bitcast<vec4<f32>>(restirDiBuf[svBase + 1u]);
  restirDiBuf[svBase + 1u] = bitcast<vec4<u32>>(vec4<f32>(cur1.rgb, clearcoat));
  restirDiBuf[svBase + 4u] = vec4<u32>(
    pack2x16float(clamp(diffAlb.rg, vec2<f32>(0.0), vec2<f32>(1.0))),
    pack2x16float(clamp(vec2<f32>(diffAlb.b, specAlb.r), vec2<f32>(0.0), vec2<f32>(1.0))),
    pack2x16float(clamp(specAlb.gb, vec2<f32>(0.0), vec2<f32>(1.0))),
    0u
  );
}

fn svSetEffTspec(svBase: u32, tVal: f32) {
  let cur = bitcast<vec4<f32>>(restirDiBuf[svBase]);
  restirDiBuf[svBase] = bitcast<vec4<u32>>(vec4<f32>(cur.rgb, clamp(tVal, 0.0, EFF_TSPEC_SKY)));
}

fn writeInvalidRestirLocal(localIdx: u32, superCount: u32) {
  let sb = localIdx * 4u;
  restirDiBuf[sb] = vec4<u32>(0u);
  restirDiBuf[sb + 1u] = vec4<u32>(0u);
  restirDiBuf[sb + 2u] = vec4<u32>(0u);
  restirDiBuf[sb + 3u] = vec4<u32>(0u);
  let rb = 4u * superCount + localIdx * 2u;
  restirDiBuf[rb] = vec4<u32>(0u);
  restirDiBuf[rb + 1u] = vec4<u32>(0u);
}

fn writeShadowRay1D(pos: u32, targetId: u32, shOrg: vec3<f32>, tMax: f32, wi: vec3<f32>, tShut: f32, contrib: vec3<f32>, specFrac: vec3<f32>, isPrimary: f32) {
  let sBase = pos * 4u;
  wfShadowBuf[sBase] = vec4<f32>(shOrg, tMax);
  wfShadowBuf[sBase + 1u] = vec4<f32>(wi, tShut);
  wfShadowBuf[sBase + 2u] = vec4<f32>(contrib, bitcast<f32>(targetId));
  wfShadowBuf[sBase + 3u] = vec4<f32>(specFrac, isPrimary);
}

fn pushNextRay(writeBank: u32, C: u32, slotIdx: u32, ro: vec3<f32>, tShut: f32, rd: vec3<f32>, pixelIdx: u32) {
  let rBase = slotIdx * 2u;
  wfPool[rBase] = vec4<f32>(ro, tShut);
  wfPool[rBase + 1u] = vec4<f32>(rd, bitcast<f32>(pixelIdx));
  let qPos = atomicAdd(&wfCtrl[1], 1u);
  wfRayQueue[writeBank * C + qPos] = slotIdx;
}

@compute @workgroup_size(64)
fn wfShadeMain(@builtin(global_invocation_id) gid: vec3<u32>) {
  let activeCount = atomicLoad(&wfCtrl[0]);
  if (gid.x >= activeCount) { return; }

  let sampleIdx = wfStep.p0.x;
  let bounce = wfStep.p0.y;
  let C = wfStep.p1.x;
  let readBank = wfStep.p1.y;
  let writeBank = readBank ^ 1u;
  let superStart = wfStep.p2.x;
  let superCount = max(1u, wfStep.p2.y);
  let slotIdx = wfRayQueue[readBank * C + gid.x];
  wfRayQueue[2u * C + slotIdx] = 0u;

  let rBase = slotIdx * 2u;
  let r0 = wfPool[rBase];
  let r1 = wfPool[rBase + 1u];
  var ro = r0.xyz;
  let tShut = r0.w;
  var rd = r1.xyz;
  let pixelIdx = bitcast<u32>(r1.w);
  let localIdx = select(0u, pixelIdx - superStart, pixelIdx >= superStart);

  let w = U.dims.x;
  let gx = pixelIdx % w;
  let gy = pixelIdx / w;

  let hBase = 2u * C + slotIdx * 2u;
  let h0 = wfPool[hBase];
  let h1 = wfPool[hBase + 1u];
  let hitT = h0.x;
  let hitU = h0.y;
  let hitV = h0.z;
  let hitTri = bitcast<u32>(h1.x);
  let hitInst = bitcast<u32>(h1.y);
  let decoupledSvgf = (wfStep.p1.z & 32u) != 0u;
  let svBase = wfStep.p2.w + slotIdx * 5u;
  if (hitTri == 0x7EFFFFFFu) {
    if (decoupledSvgf && (bitcast<u32>(wfPool[4u * C + slotIdx * 4u + 3u].z) & SVGF_NEED_TSPEC) != 0u) {
      let skipT = wfPool[8u * C + slotIdx * 4u + 3u].y;
      svSetEffTspec(svBase, hitT + skipT);
    }
    return;
  }

  let pBase = 4u * C + slotIdx * 4u;
  let ps0 = wfPool[pBase];
  let ps1 = wfPool[pBase + 1u];
  let ps2 = wfPool[pBase + 2u];
  let ps3 = wfPool[pBase + 3u];
  var thr = ps0.xyz;
  var lastBsdfPdf = ps0.w;
  var rad = ps1.xyz;
  var alpha = ps1.w;
  var mediumSigma = ps2.xyz;
  var coneWidth = ps2.w;
  var coneSpread = ps3.x;
  let savedDim = bitcast<u32>(ps3.y);
  let flags = bitcast<u32>(ps3.z);
  var aovDone = (flags & 1u) != 0u;
  var specularBounce = (flags & 2u) != 0u;
  var insideTrans = (flags & 4u) != 0u;
  var prevHasSss = (flags & 8u) != 0u;
  var prevShadeNOct = ps3.w;

  let maxBounces = max(1u, U.dims.w);
  let bgMode = u32(round(U.prevUp.w));
  let sceneEps = max(U.miscF2.x, 1e-5);
  let restirDiOn = (U.chunk.w & 1u) != 0u;
  let isPrimaryHit = (flags & 16u) == 0u;

  // 1. Ray missed scene geometry
  if (hitTri == 0xFFFFFFFFu) {
    if ((flags & 512u) != 0u) {
      wfPool[pBase + 1u] = vec4<f32>(rad, alpha);
      let outFlagsAbs = (select(0u, 1u, aovDone)) | (select(0u, 2u, specularBounce)) | (select(0u, 4u, insideTrans)) | (select(0u, 8u, prevHasSss)) | (flags & (48u | SVGF_LOBE_MASK));
      wfPool[pBase + 3u] = vec4<f32>(coneSpread, bitcast<f32>(savedDim), bitcast<f32>(outFlagsAbs), prevShadeNOct);
      return;
    }
    if ((flags & 1024u) != 0u) {
      if (restirDiOn && isPrimaryHit && localIdx < superCount) {
        writeInvalidRestirLocal(localIdx, superCount);
      }
      let outFlagsVol = (select(0u, 1u, aovDone)) | 8u | (flags & (48u | SVGF_LOBE_MASK | SVGF_NEED_TSPEC));
      wfPool[pBase] = vec4<f32>(thr, lastBsdfPdf);
      wfPool[pBase + 1u] = vec4<f32>(rad, alpha);
      wfPool[pBase + 3u] = vec4<f32>(coneSpread, bitcast<f32>(savedDim), bitcast<f32>(outFlagsVol), prevShadeNOct);
      if ((bounce + 1u) < maxBounces && (thr.x + thr.y + thr.z > 1e-4)) {
        pushNextRay(writeBank, C, slotIdx, ro, tShut, rd, pixelIdx);
      }
      return;
    }
    if (restirDiOn && isPrimaryHit && localIdx < superCount) {
      writeInvalidRestirLocal(localIdx, superCount);
    }
    if (decoupledSvgf && (flags & SVGF_NEED_TSPEC) != 0u) {
      svSetEffTspec(svBase, EFF_TSPEC_SKY);
    }
    if (bounce == 0u || (flags & 2048u) != 0u) {
      if (decoupledSvgf) {
        if (bgMode == 1u) {
          svAddClean(svBase, thr * U.bgColor.xyz);
          svSetAlpha(svBase, 1.0);
        } else if (bgMode == 2u) {
          svSetAlpha(svBase, 0.0);
          alpha = 0.0;
        } else {
          svAddClean(svBase, thr * evalEnv(rd));
          svSetAlpha(svBase, 1.0);
        }
      } else {
        if (bgMode == 1u) { rad = rad + thr * U.bgColor.xyz; }
        else if (bgMode == 2u) { alpha = 0.0; }
        else { rad = rad + thr * evalEnv(rd); }
      }
    } else {
      var envMis = 1.0;
      if (!specularBounce && U.miscF.z > 0.5) {
        let epdf = envPdf(rd);
        if (epdf > 0.0) {
          let effEpdf = select(epdf, epdf * 0.5, (flags & 32u) != 0u);
          envMis = powerHeuristic(lastBsdfPdf, effEpdf);
        }
      }
      let envCol = evalEnv(rd);
      rad = rad + thr * envCol * envMis;
      if (!aovDone && !prevHasSss) {
        let aBaseM = 8u * C + slotIdx * 4u;
        wfPool[aBaseM] = vec4<f32>(clamp(envCol, vec3<f32>(0.0), vec3<f32>(1.0)), 100.0);
        wfPool[aBaseM + 1u] = packAovNormalMotion(-rd, vec3<f32>(0.0));
        wfPool[aBaseM + 2u] = vec4<f32>(ro, -2.0);
        wfPool[aBaseM + 3u].x = 0.1;
        wfPool[aBaseM + 3u].y = 0.0;
        aovDone = true;
      }
    }
    wfPool[pBase + 1u] = vec4<f32>(rad, alpha);
    let outFlags = (select(0u, 1u, aovDone)) | (select(0u, 2u, specularBounce)) | (select(0u, 4u, insideTrans)) | (select(0u, 8u, prevHasSss)) | (flags & (48u | SVGF_LOBE_MASK));
    wfPool[pBase + 3u] = vec4<f32>(coneSpread, bitcast<f32>(savedDim), bitcast<f32>(outFlags), prevShadeNOct);
    return;
  }

  var q = makeQmc(gx, gy, sampleIdx, U.counts.x);
  q.dim = savedDim;

  // 2. Unpack hit geometry, instance transform, normals, Ray-Cone UV footprint & textures
  let tg = loadTriGeom(hitTri);
  let ta = loadTriAttr(hitTri);
  let pt = ro + rd * hitT;
  let hitEps = rayOriginEps(pt, sceneEps);
  let w0 = 1.0 - hitU - hitV;

  var instMatIdx = tg.mat;
  var instTint = vec3<f32>(1.0);
  var instEmBase: f32 = 0.0;
  var instFlags: u32 = 0u;
  var instDetSign: f32 = 1.0;
  var instIsIdentity = true;
  var instFwd = Affine3x4(vec4<f32>(1.0, 0.0, 0.0, 0.0), vec4<f32>(0.0, 1.0, 0.0, 0.0), vec4<f32>(0.0, 0.0, 1.0, 0.0));
  var instInv = instFwd;

  if (U.miscF2.y >= 0.5 && hitInst != 0xFFFFFFFFu) {
    let iMeta = loadInstTexel(hitInst, 6u);
    instFlags = bitcast<u32>(iMeta.y);
    instIsIdentity = (instFlags & 1u) != 0u;
    let matOv = bitcast<u32>(iMeta.z);
    if (matOv != 0xFFFFFFFFu) { instMatIdx = matOv; }
    instDetSign = iMeta.w;
    let instT7 = loadInstTexel(hitInst, 7u);
    instTint = instT7.rgb;
    instEmBase = instT7.w;
    if (!instIsIdentity) {
      let xf = getInstanceXforms(hitInst, instFlags, tShut > 1e-4, tShut);
      instFwd = xf.fwd;
      instInv = xf.inv;
    }
  }

  let ngL = cross(tg.e1, tg.e2);
  let nsL = ta.n0 * w0 + ta.n1 * hitU + ta.n2 * hitV;
  var ng = normalize(select(xformNormal(instInv, ngL), ngL, instIsIdentity));
  let nsMapped = select(xformNormal(instInv, nsL), nsL, instIsIdentity);
  var ns = select(ng, normalize(nsMapped), dot(nsMapped, nsMapped) > 1e-8);
  if (dot(ns, ng) < 0.0) { ns = -ns; }
  let front = dot(ng, rd) < 0.0;
  if (!front) { ng = -ng; ns = -ns; }

  let mb = instMatIdx * 14u;
  let m0 = loadMatVec4(mb);
  let m1 = loadMatVec4(mb + 1u);
  let m2 = loadMatVec4(mb + 2u);
  let m3 = loadMatVec4(mb + 3u);
  let m4 = loadMatVec4(mb + 4u);
  let m5 = loadMatVec4(mb + 5u);
  let m6 = loadMatVec4(mb + 6u);
  let m7 = loadMatVec4(mb + 7u);
  let m8 = loadMatVec4(mb + 8u);
  let m9 = loadMatVec4(mb + 9u);
  let m10 = loadMatVec4(mb + 10u);
  let m11 = loadMatVec4(mb + 11u);
  let m12 = loadMatVec4(mb + 12u);
  let m13 = loadMatVec4(mb + 13u);

  let coneWidthNext = coneWidth + coneSpread * hitT;
  let worldArea2 = select(
    length(cross(xformDir(instFwd, tg.e1), xformDir(instFwd, tg.e2))),
    length(ngL),
    instIsIdentity
  );
  let duv0_1 = vec2<f32>(ta.uv1x - tg.uv0x, ta.uv1y - tg.uv0y);
  let duv0_2 = vec2<f32>(ta.uv2x - tg.uv0x, ta.uv2y - tg.uv0y);
  let uv0Area2 = abs(duv0_1.x * duv0_2.y - duv0_1.y * duv0_2.x);
  let duv1_1 = ta.uv1_01.zw - ta.uv1_01.xy;
  let duv1_2 = ta.uv1_2_vc12.xy - ta.uv1_01.xy;
  let uv1Area2 = abs(duv1_1.x * duv1_2.y - duv1_1.y * duv1_2.x);
  let cosInc = max(abs(dot(rd, ng)), 0.15);
  let surfFp = coneWidthNext / cosInc;
  let uvFp0 = select(0.0, surfFp * sqrt(uv0Area2 / max(worldArea2, 1e-12)), worldArea2 > 1e-12);
  let uvFp1 = select(0.0, surfFp * sqrt(uv1Area2 / max(worldArea2, 1e-12)), worldArea2 > 1e-12);
  let uvFp = vec2<f32>(uvFp0, uvFp1);

  let uv = vec2<f32>(tg.uv0x, tg.uv0y) * w0 + vec2<f32>(ta.uv1x, ta.uv1y) * hitU + vec2<f32>(ta.uv2x, ta.uv2y) * hitV;
  let uv1 = ta.uv1_01.xy * w0 + ta.uv1_01.zw * hitU + ta.uv1_2_vc12.xy * hitV;
  let vcol = unpackVcol(ta.vc0) * w0 + unpackVcol(ta.uv1_2_vc12.z) * hitU + unpackVcol(ta.uv1_2_vc12.w) * hitV;

  var base = m0.rgb * vcol * instTint;
  var opacity = m2.z;
  let texBase = sampleAtlas(m2.w, uv, uv1, uvFp);
  if (texBase.x >= 0.0) {
    base = base * texBase.rgb;
    opacity *= texBase.a;
  }
  let texAlp = sampleAtlas(m11.x, uv, uv1, uvFp);
  if (texAlp.x >= 0.0) { opacity *= texAlp.g; }

  var metal = clamp(m0.w, 0.0, 1.0);
  var rough = clamp(m1.x, 0.04, 1.0);
  let texRough = sampleAtlas(m3.y, uv, uv1, uvFp);
  if (texRough.x >= 0.0) { rough = clamp(rough * texRough.g, 0.04, 1.0); }
  let texMetal = sampleAtlas(m3.z, uv, uv1, uvFp);
  if (texMetal.x >= 0.0) { metal = clamp(metal * texMetal.b, 0.0, 1.0); }
  var emit = vec3<f32>(m1.y, m1.z, m1.w);
  let texEmit = sampleAtlas(m3.w, uv, uv1, uvFp);
  if (texEmit.x >= 0.0) { emit = emit * texEmit.rgb; }

  var aoFactor: f32 = 1.0;
  let texAo = sampleAtlas(m10.x, uv, uv1, uvFp);
  if (texAo.x >= 0.0) {
    let aoVal = 1.0 - clamp(m10.y, 0.0, 1.0) * (1.0 - texAo.r);
    aoFactor *= clamp(aoVal, 0.0, 1.0);
  }
  var trans = clamp(m2.x, 0.0, 1.0);
  let texTrans = sampleAtlas(m10.z, uv, uv1, uvFp);
  if (texTrans.x >= 0.0) { trans = clamp(trans * texTrans.r, 0.0, 1.0); }
  var clearcoat = clamp(m4.x, 0.0, 1.0);
  let texCc = sampleAtlas(m10.w, uv, uv1, uvFp);
  if (texCc.x >= 0.0) { clearcoat = clamp(clearcoat * texCc.r, 0.0, 1.0); }
  var specInt = m8.x;
  let texSpec = sampleAtlas(m11.y, uv, uv1, uvFp);
  if (texSpec.x >= 0.0) { specInt *= texSpec.a; }
  var specColor = m8.yzw;
  let texSpecCol = sampleAtlas(m13.z, uv, uv1, uvFp);
  if (texSpecCol.x >= 0.0) { specColor = specColor * texSpecCol.rgb; }
  var ccRough = m4.y;
  let texCcRough = sampleAtlas(m11.z, uv, uv1, uvFp);
  if (texCcRough.x >= 0.0) { ccRough = clamp(ccRough * texCcRough.g, 0.04, 1.0); }
  var sheenRough = m4.w;
  let texSheenR = sampleAtlas(m12.w, uv, uv1, uvFp);
  if (texSheenR.x >= 0.0) { sheenRough = clamp(sheenRough * texSheenR.a, 0.04, 1.0); }
  var sheenColor = m5.xyz;
  let texSheenC = sampleAtlas(m12.z, uv, uv1, uvFp);
  if (texSheenC.x >= 0.0) { sheenColor = sheenColor * texSheenC.rgb; }
  var irid = m9.x;
  let texIrid = sampleAtlas(m13.x, uv, uv1, uvFp);
  if (texIrid.x >= 0.0) { irid = clamp(irid * texIrid.r, 0.0, 1.0); }
  var iridThick = m9.z;
  let texIridTh = sampleAtlas(m13.w, uv, uv1, uvFp);
  if (texIridTh.x >= 0.0) { iridThick = max(iridThick * texIridTh.g, 50.0); }

  let basis = buildBasis(ns);
  var t1 = basis[0];
  var t2 = basis[1];
  let geoTanW = select(xformDir(instFwd, ta.tan), ta.tan, instIsIdentity);
  let bSignW = select(ta.bSign * instDetSign, ta.bSign, instIsIdentity);
  let hasGeoTan = dot(geoTanW, geoTanW) > 1e-6;
  if (hasGeoTan) {
    let tOrtho = geoTanW - ns * dot(geoTanW, ns);
    if (dot(tOrtho, tOrtho) > 1e-6) {
      t1 = normalize(tOrtho);
      t2 = cross(ns, t1) * bSignW;
    }
  }
  let nsBase = ns;
  let t1Base = t1;
  let t2Base = t2;
  let nScaleX = m6.w;
  let nScaleY = m7.z;
  var usedVmNormal = false;
  let pLocal = tg.p0 + tg.e1 * hitU + tg.e2 * hitV;
  let pObj = vmResolveObjPos(instMatIdx, pt, pLocal, instIsIdentity);
  let cosNV = clamp(abs(dot(nsBase, -rd)), 0.0, 1.0);
  let vmFlags = vmMatFlags(instMatIdx);
  if ((vmFlags & 32u) != 0u) {
    let t1Obj = select(xformDir(instInv, t1Base), vmResolveObjDir(instMatIdx, t1Base), instIsIdentity);
    let t2Obj = select(xformDir(instInv, t2Base), vmResolveObjDir(instMatIdx, t2Base), instIsIdentity);
    let vmOut = evalShaderVm(instMatIdx, uv, uv1, uvFp, pObj, pt, nsBase, t1Base, t2Base, t1Obj, t2Obj, cosNV, (vmFlags & 4u) != 0u);
    base = vmOut.base * vcol * instTint;
    metal = vmOut.metal;
    rough = vmOut.rough;
    if ((vmFlags & 1u) != 0u) { opacity = vmOut.alpha; }
    if ((vmFlags & 2u) != 0u) { emit = vmOut.emit; }
    if (vmOut.hasNormal) {
      usedVmNormal = true;
      let nMap = normalize(t1Base * vmOut.normal.x + t2Base * vmOut.normal.y + nsBase * vmOut.normal.z);
      ns = select(normalize(nMap + ng * 0.25), nMap, dot(nMap, ng) > 0.05);
      if (hasGeoTan) {
        let toOrtho = t1Base - ns * dot(ns, t1Base);
        if (dot(toOrtho, toOrtho) > 1e-6) {
          t1 = normalize(toOrtho);
          t2 = cross(ns, t1) * bSignW;
        } else {
          let b2 = buildBasis(ns);
          t1 = b2[0];
          t2 = b2[1];
        }
      } else {
        let b2 = buildBasis(ns);
        t1 = b2[0];
        t2 = b2[1];
      }
    }
  }
  if (!usedVmNormal) {
    let texNorm = sampleAtlas(m3.x, uv, uv1, uvFp);
    if (texNorm.x >= 0.0) {
      let tn = vec3<f32>((texNorm.x * 2.0 - 1.0) * nScaleX, (texNorm.y * 2.0 - 1.0) * nScaleY, max(0.05, texNorm.z * 2.0 - 1.0));
      let nMap = normalize(t1 * tn.x + t2 * tn.y + ns * tn.z);
      ns = select(normalize(nMap + ng * 0.25), nMap, dot(nMap, ng) > 0.05);
      if (hasGeoTan) {
        let toOrtho = t1Base - ns * dot(ns, t1Base);
        if (dot(toOrtho, toOrtho) > 1e-6) {
          t1 = normalize(toOrtho);
          t2 = cross(ns, t1) * bSignW;
        } else {
          let b2 = buildBasis(ns);
          t1 = b2[0];
          t2 = b2[1];
        }
      } else {
        let b2 = buildBasis(ns);
        t1 = b2[0];
        t2 = b2[1];
      }
    }
  }
  var nCc = ns;
  let texCcNorm = sampleAtlas(m11.w, uv, uv1, uvFp);
  if (texCcNorm.x >= 0.0) {
    let ctn = vec3<f32>((texCcNorm.x * 2.0 - 1.0) * nScaleX, (texCcNorm.y * 2.0 - 1.0) * nScaleY, max(0.05, texCcNorm.z * 2.0 - 1.0));
    let cnMap = normalize(t1Base * ctn.x + t2Base * ctn.y + nsBase * ctn.z);
    if (dot(cnMap, ng) > 0.0) { nCc = cnMap; }
  }

  // Beer-Lambert volume absorption inside transmissive dielectric
  if (insideTrans && max(mediumSigma.x, max(mediumSigma.y, mediumSigma.z)) > 0.0) {
    thr = thr * exp(-mediumSigma * hitT);
  }

  // Alpha cutout: deterministic MASK when alphaCutoff > 0, else stochastic blend
  let alphaCutoff = clamp(m7.w, 0.0, 1.0);
  var alphaSkip = false;
  if (alphaCutoff > 0.0) {
    if (opacity < alphaCutoff) { alphaSkip = true; }
  } else if (opacity < 0.999 && qmc1D(&q) > opacity) {
    alphaSkip = true;
  }
  if (alphaSkip) {
    wfPool[pBase] = vec4<f32>(thr, lastBsdfPdf);
    wfPool[pBase + 2u] = vec4<f32>(mediumSigma, coneWidthNext);
    let camVisBit = select(0u, 2048u, (bounce == 0u) || ((flags & 2048u) != 0u));
    let outFlags = (select(0u, 1u, aovDone)) | (select(0u, 2u, specularBounce)) | (select(0u, 4u, insideTrans)) | (select(0u, 8u, prevHasSss)) | (flags & (48u | 1024u | SVGF_LOBE_MASK | SVGF_NEED_TSPEC)) | camVisBit;
    wfPool[pBase + 3u] = vec4<f32>(coneSpread, bitcast<f32>(q.dim), bitcast<f32>(outFlags), prevShadeNOct);
    let aBaseS = 8u * C + slotIdx * 4u;
    wfPool[aBaseS + 3u].y = wfPool[aBaseS + 3u].y + hitT + hitEps;
    if (bounce < maxBounces) {
      pushNextRay(writeBank, C, slotIdx, pt + rd * hitEps, tShut, rd, pixelIdx);
    } else {
      if (restirDiOn && isPrimaryHit && localIdx < superCount) {
        writeInvalidRestirLocal(localIdx, superCount);
      }
      if (decoupledSvgf && (flags & SVGF_NEED_TSPEC) != 0u) {
        svSetEffTspec(svBase, EFF_TSPEC_SKY);
      }
      if (camVisBit != 0u) {
        if (decoupledSvgf) {
          if (bgMode == 1u) {
            svAddClean(svBase, thr * U.bgColor.xyz);
            svSetAlpha(svBase, 1.0);
          } else if (bgMode == 2u) {
            svSetAlpha(svBase, 0.0);
            alpha = 0.0;
          } else {
            svAddClean(svBase, thr * evalEnv(rd));
            svSetAlpha(svBase, 1.0);
          }
          wfPool[pBase + 1u] = vec4<f32>(rad, alpha);
        } else {
          if (bgMode == 1u) { rad = rad + thr * U.bgColor.xyz; }
          else if (bgMode == 2u) { alpha = 0.0; }
          else { rad = rad + thr * evalEnv(rd); }
          wfPool[pBase + 1u] = vec4<f32>(rad, alpha);
        }
      }
    }
    return;
  }

  let ior = max(1.01, m2.y);

  let isVolPrimaryAov = (flags & 1024u) != 0u;
  let aBaseA = 8u * C + slotIdx * 4u;
  var volP = ro;
  var volDir = rd;
  if (isVolPrimaryAov) {
    volP = wfPool[aBaseA].xyz;
    volDir = wfPool[aBaseA + 1u].xyz;
  }
  let skipA = wfPool[aBaseA + 3u].y;
  let accumHitDist = hitT + skipA;
  if (decoupledSvgf && (flags & SVGF_NEED_TSPEC) != 0u) {
    svSetEffTspec(svBase, accumHitDist);
  }
  // A curved pane must keep one history representation across viewing angles.
  let smoothTransmission = trans > 0.5 && rough <= 0.055;
  let isDeltaForAov = select(
    (trans >= 0.5 && rough < 0.15) || (metal > 0.85 && rough < 0.12),
    smoothTransmission,
    decoupledSvgf
  );
  if (!aovDone && (!isDeltaForAov || isVolPrimaryAov || bounce >= maxBounces)) {
    var prevWorldPt = pt;
    if (instIsIdentity) {
      if (U.extra.z != 0u) {
        let pv = loadPrevTri(hitTri);
        prevWorldPt = pv[0] + pv[1] * hitU + pv[2] * hitV;
      }
    } else if ((instFlags & 2u) != 0u) {
      let p0R = loadInstTexel(hitInst, 8u);
      let p1R = loadInstTexel(hitInst, 9u);
      let p2R = loadInstTexel(hitInst, 10u);
      let prevXf = Affine3x4(p0R, p1R, p2R);
      prevWorldPt = xformPoint(prevXf, tg.p0 + tg.e1 * hitU + tg.e2 * hitV);
    }
    let objDelta = prevWorldPt - pt;
    wfPool[aBaseA] = vec4<f32>(base, accumHitDist);
    wfPool[aBaseA + 1u] = packAovNormalMotion(ns, objDelta);
    wfPool[aBaseA + 2u] = vec4<f32>(pt, f32(instMatIdx));
    wfPool[aBaseA + 3u].x = rough;
    wfPool[aBaseA + 3u].y = skipA;
    aovDone = true;
  }
  if (isVolPrimaryAov) {
    if (restirDiOn && isPrimaryHit && localIdx < superCount) {
      writeInvalidRestirLocal(localIdx, superCount);
    }
    let outFlagsVol = (select(0u, 1u, aovDone)) | 8u | (flags & (48u | SVGF_LOBE_MASK));
    wfPool[pBase] = vec4<f32>(thr, lastBsdfPdf);
    wfPool[pBase + 1u] = vec4<f32>(rad, alpha);
    wfPool[pBase + 3u] = vec4<f32>(coneSpread, bitcast<f32>(q.dim), bitcast<f32>(outFlagsVol), prevShadeNOct);
    if ((bounce + 1u) < maxBounces && (thr.x + thr.y + thr.z > 1e-4)) {
      pushNextRay(writeBank, C, slotIdx, volP, tShut, volDir, pixelIdx);
    }
    return;
  }

  let isSssExit = (flags & (128u | 256u)) != 0u;
  if (!isSssExit && dot(emit, emit) > 1e-6) {
    var emMis: f32 = 1.0;
    let hasEmEntry = select(instEmBase > 0.5 && ta.emAreaPdf > 0.5, ta.emAreaPdf > 0.5, instIsIdentity);
    if (bounce > 0u && !specularBounce && U.extra.x > 0u && hasEmEntry) {
      let emEntryIdx = select(
        (u32(round(instEmBase)) - 1u) + (u32(round(ta.emAreaPdf)) - 1u),
        u32(round(ta.emAreaPdf)) - 1u,
        instIsIdentity
      );
      let emArea = select(
        max(0.5 * length(cross(xformDir(instFwd, tg.e1), xformDir(instFwd, tg.e2))), 1e-9),
        ta.area,
        instIsIdentity
      );
      let prevN = decodeOctNormalF32(prevShadeNOct);
      let skipE = wfPool[8u * C + slotIdx * 4u + 3u].y;
      let prevShadeOrg = ro - rd * skipE;
      let effHitT = hitT + skipE;
      let areaPdf = evalEmissiveLightBvhPdf(emEntryIdx, prevShadeOrg, prevN, prevHasSss, emArea);
      if (areaPdf > 1e-10) {
        let cosL = max(abs(dot(-rd, ng)), 1e-4);
        let solidPdf = areaPdf * (effHitT * effHitT) / cosL;
        emMis = powerHeuristic(lastBsdfPdf, solidPdf);
      }
    }
    if (decoupledSvgf && isPrimaryHit) {
      svAddClean(svBase, thr * emit * emMis);
    } else {
      rad = rad + thr * emit * emMis;
    }
  }
  if (bounce >= maxBounces && !isSssExit) {
    if (restirDiOn && isPrimaryHit && localIdx < superCount) {
      writeInvalidRestirLocal(localIdx, superCount);
    }
    if (decoupledSvgf && isPrimaryHit) {
      svSetAlpha(svBase, 1.0);
    }
    wfPool[pBase + 1u] = vec4<f32>(rad, alpha);
    let outFlags = (select(0u, 1u, aovDone)) | (select(0u, 2u, specularBounce)) | (select(0u, 4u, insideTrans)) | (select(0u, 8u, prevHasSss)) | (flags & (48u | SVGF_LOBE_MASK));
    wfPool[pBase + 3u] = vec4<f32>(coneSpread, bitcast<f32>(q.dim), bitcast<f32>(outFlags), prevShadeNOct);
    return;
  }

  let v = -rd;
  var continuePath = true;
  var nextShadeNOct = prevShadeNOct;
  var nextHasSss = prevHasSss;
  var nextHdriHalf = false;
  var sssReq = false;
  var nextSvgLobeBits: u32 = flags & SVGF_LOBE_MASK;

  if (!isSssExit && trans > 0.0 && qmc1D(&q) < trans * (1.0 - metal)) {
    if (restirDiOn && isPrimaryHit && localIdx < superCount) {
      writeInvalidRestirLocal(localIdx, superCount);
    }
    let isThinWall = (trans > 0.001) && (m9.w < -0.5);
    let alphaG = clamp(rough, 0.02, 1.0) * clamp(rough, 0.02, 1.0);
    let a2G = alphaG * alphaG;
    let rG = qmc2D(&q);
    let vl = vec3<f32>(dot(v, t1), dot(v, t2), max(dot(v, ns), 1e-4));
    let hl = sampleGgxVndf(vl, alphaG, rG.x, rG.y);
    let hVec = normalize(t1 * hl.x + t2 * hl.y + ns * hl.z);
    let cosI = clamp(dot(v, hVec), 0.0, 1.0);
    var refracted = false;
    if (isThinWall) {
      let fDiel = fresnelDielectric(cosI, 1.0 / ior);
      let fr = min(0.98, 2.0 * fDiel / (1.0 + fDiel));
      if (qmc1D(&q) < fr) {
        rd = reflect(rd, hVec);
        ro = pt + ng * hitEps;
      } else {
        refracted = true;
        thr = thr * base;
        if (rough > 0.02) {
          let cand = normalize(rd + (hVec - ns) * (1.0 - 1.0 / max(ior, 1.05)));
          if (dot(cand, -ng) > 1e-4) {
            rd = cand;
          }
        }
        ro = pt - ng * hitEps;
      }
    } else {
      let eta = select(ior, 1.0 / ior, front);
      let fr = fresnelDielectric(cosI, eta);
      let sin2t = eta * eta * (1.0 - cosI * cosI);
      if (sin2t > 1.0 || qmc1D(&q) < fr) {
        rd = reflect(rd, hVec);
      } else {
        rd = normalize(eta * rd + (eta * cosI - sqrt(max(0.0, 1.0 - sin2t))) * hVec);
        refracted = true;
        if (front) { thr = thr * base; }
      }
      let entersSurface = dot(rd, ng) < 0.0;
      let offsetSign = select(1.0, -1.0, entersSurface);
      ro = pt + ng * (hitEps * offsetSign);
      insideTrans = select(!entersSurface, entersSurface, front);
      if (refracted) {
        if (front) {
          if (m6.z > 0.0) {
            let attCol = clamp(vec3<f32>(m5.w, m6.x, m6.y), vec3<f32>(1e-4), vec3<f32>(1.0));
            mediumSigma = -log(attCol) / m6.z;
          } else {
            mediumSigma = vec3<f32>(0.0);
          }
        } else {
          mediumSigma = vec3<f32>(0.0);
        }
      }
    }
    let nlAbs = max(abs(dot(rd, ns)), 1e-4);
    thr = thr * smithG1(nlAbs, a2G);
    specularBounce = true;
    lastBsdfPdf = 1e6;
    coneSpread = min(coneSpread + rough * 0.5, 1.0);
    wfPool[8u * C + slotIdx * 4u + 3u].y = 0.0;
    if (decoupledSvgf && isPrimaryHit) {
      svSetAlpha(svBase, 1.0);
      if (smoothTransmission) {
        nextSvgLobeBits = SVGF_LOBE_CLEAN;
      } else {
        nextSvgLobeBits = SVGF_LOBE_SPECULAR | SVGF_NEED_TSPEC;
        let transSpecAlb = select(vec3<f32>(1.0), clamp(base, vec3<f32>(0.03), vec3<f32>(1.0)), refracted);
        svSetClearcoatAndAlbedos(svBase, vec3<f32>(0.0), transSpecAlb, 0.0);
      }
    }
  } else {
    let nv = dot(ns, v);
    if (!isSssExit && nv <= 1e-4) {
      if (restirDiOn && isPrimaryHit && localIdx < superCount) {
        writeInvalidRestirLocal(localIdx, superCount);
      }
      if (decoupledSvgf && isPrimaryHit) {
        svSetAlpha(svBase, 1.0);
      }
      if (!aovDone) {
        let aBaseN = 8u * C + slotIdx * 4u;
        let skipN = wfPool[aBaseN + 3u].y;
        wfPool[aBaseN] = vec4<f32>(base, hitT + skipN);
        wfPool[aBaseN + 1u] = packAovNormalMotion(ns, vec3<f32>(0.0));
        wfPool[aBaseN + 2u] = vec4<f32>(pt, f32(instMatIdx));
        wfPool[aBaseN + 3u].x = rough;
        wfPool[aBaseN + 3u].y = 0.0;
        aovDone = true;
      }
      wfPool[pBase + 1u] = vec4<f32>(rad, alpha);
      let outFlags = (select(0u, 1u, aovDone)) | (select(0u, 2u, specularBounce)) | (select(0u, 4u, insideTrans)) | (select(0u, 8u, prevHasSss)) | (flags & (48u | SVGF_LOBE_MASK));
      wfPool[pBase + 3u] = vec4<f32>(coneSpread, bitcast<f32>(q.dim), bitcast<f32>(outFlags), prevShadeNOct);
      return;
    }

    wfPool[8u * C + slotIdx * 4u + 3u].y = 0.0;
    if (isSssExit) {
      if (dot(ng, rd) < 0.0) { ng = -ng; }
      if (dot(ns, ng) < 0.0) { ns = -ns; }
    }
    let vS = select(v, ns, isSssExit);
    let sssWeight = select(clamp(m7.y, 0.0, 1.0), 0.0, isSssExit);
    let useWalkSss = (U.dims.w >= 2u) && (sssWeight > 0.0);
    let walkSssProb = select(0.0, sssWeight, useWalkSss && (bounce + 1u) < maxBounces);
    var sh = buildShade(
      ns, t1, t2, select(nCc, ns, isSssExit), vS,
      select(base, vec3<f32>(1.0), isSssExit),
      select(metal, 0.0, isSssExit),
      select(rough, 1.0, isSssExit),
      select(ior, 1.0, isSssExit),
      select(clearcoat, 0.0, isSssExit),
      select(ccRough, 0.1, isSssExit),
      select(m4.z, 0.0, isSssExit),
      sheenRough, sheenColor,
      select(specInt, 0.0, isSssExit),
      select(specColor, vec3<f32>(0.0), isSssExit),
      select(irid, 0.0, isSssExit),
      m9.y, iridThick,
      select(select(aoFactor, aoFactor * (1.0 - walkSssProb), walkSssProb > 0.0), 1.0, isSssExit),
      select(m7.x, 0.0, isSssExit),
      select(sssWeight, 0.0, useWalkSss)
    );
    sh.walkSssProb = walkSssProb;

    let p0W = select(xformPoint(instFwd, tg.p0), tg.p0, instIsIdentity);
    let p1W = select(xformPoint(instFwd, tg.p0 + tg.e1), tg.p0 + tg.e1, instIsIdentity);
    let p2W = select(xformPoint(instFwd, tg.p0 + tg.e2), tg.p0 + tg.e2, instIsIdentity);
    let n0Raw = select(xformNormal(instInv, ta.n0), ta.n0, instIsIdentity);
    let n1Raw = select(xformNormal(instInv, ta.n1), ta.n1, instIsIdentity);
    let n2Raw = select(xformNormal(instInv, ta.n2), ta.n2, instIsIdentity);
    let n0Base = select(ng, normalize(n0Raw), dot(n0Raw, n0Raw) > 1e-8);
    let n1Base = select(ng, normalize(n1Raw), dot(n1Raw, n1Raw) > 1e-8);
    let n2Base = select(ng, normalize(n2Raw), dot(n2Raw, n2Raw) > 1e-8);
    let n0W = select(n0Base, -n0Base, dot(n0Base, ng) < 0.0);
    let n1W = select(n1Base, -n1Base, dot(n1Base, ng) < 0.0);
    let n2W = select(n2Base, -n2Base, dot(n2Base, ng) < 0.0);
    let termOff = select(
      vec3<f32>(0.0),
      shadowTerminatorOffset(pt, ng, p0W, p1W, p2W, n0W, n1W, n2W, w0, hitU, hitV),
      (flags & 256u) == 0u
    );
    let origin = pt + termOff + ng * hitEps;
    let originBack = pt - ng * hitEps;
    let nTreeOct = encodeOctNormalF32(sh.n);
    let nTree = decodeOctNormalF32(nTreeOct);
    let hasSss = sh.subsurface > 0.0;
    nextShadeNOct = nTreeOct;
    nextHasSss = sssWeight > 0.0 || isSssExit;
    let minCos = select(0.0, -0.5, hasSss);
    let nl = U.counts.y;
    let hasAnalytic = nl > 0u;
    let hasHdri = U.miscF.z > 0.5 && U.bgColor.w > 0.0;
    let emCount = U.extra.x;
    let hasEmissive = emCount > 0u;

    let restirPrimary = isPrimaryHit && restirDiOn;
    if (decoupledSvgf && isPrimaryHit) {
      let decAlb = computeDecoupledBsdfAlbedos(sh, vS, trans, aoFactor);
      svSetClearcoatAndAlbedos(svBase, decAlb.diffAlb, decAlb.specAlb, decAlb.clearcoat);
      svSetAlpha(svBase, 1.0);
    }

    // Fused Primary Hit -> Tiled WF-ReSTIR DI 4-8 LightBVH SAOH Candidate WIS (zero duplicate primary trace!)
    if (restirPrimary && localIdx < superCount) {
      let rHasSss = !useWalkSss && sssWeight > 0.0;
      let metaPack = select(0u, 1u, rHasSss) | ((instMatIdx & 0xFFFFFFu) << 8u);
      let effAlphaR = select(sh.alphaEff, max(rough * rough, 1e-4), useWalkSss);
      let roughEst = clamp(sqrt(max(effAlphaR, 1e-4)), 0.04, 1.0);
      let iorNorm = clamp((ior - 1.0) * 0.25, 0.0, 1.0);
      let baseAo = clamp(sh.base * select(aoFactor, aoFactor * (1.0 - walkSssProb), walkSssProb > 0.0), vec3<f32>(0.0), vec3<f32>(1.0));
      let p0Pack = pack4x8unorm(vec4<f32>(baseAo, roughEst));
      let p1Pack = pack4x8unorm(vec4<f32>(metal, sssWeight, iorNorm, clearcoat));

      let surf = RestirSurf(
        vec4<f32>(pt, accumHitDist),
        vec4<f32>(sh.n, bitcast<f32>(metaPack)),
        vec4<f32>(bitcast<f32>(p0Pack), bitcast<f32>(p1Pack), encodeOctNormalF32(ng), encodeOctNormalF32(vS)),
        vec4<f32>(bitcast<f32>(hitTri), bitcast<f32>(hitInst), hitU, hitV)
      );
      let sb = localIdx * 4u;
      restirDiBuf[sb] = bitcast<vec4<u32>>(surf.sf0);
      restirDiBuf[sb + 1u] = bitcast<vec4<u32>>(surf.sf1);
      restirDiBuf[sb + 2u] = bitcast<vec4<u32>>(surf.sf2);
      restirDiBuf[sb + 3u] = bitcast<vec4<u32>>(surf.sf3);

      let mCandRaw = (U.chunk.w >> 8u) & 0xFFu;
      let mCand = select(clamp(mCandRaw, 4u, 8u), 6u, mCandRaw == 0u);
      let pA = select(select(0.0, 1.0, hasAnalytic), 0.5, hasAnalytic && hasEmissive);
      let pE = select(select(0.0, 1.0, hasEmissive), 0.5, hasAnalytic && hasEmissive);
      var rRng = pcgHash(pixelIdx ^ (sampleIdx * 747796405u) ^ (U.counts.x * 2891336453u) ^ 0x517cc1b7u);
      var selKind: u32 = 0u;
      var selIdx: u32 = 0u;
      var selU: f32 = 0.0;
      var selV: f32 = 0.0;
      var selPHat: f32 = 0.0;
      var wSum: f32 = 0.0;

      for (var c: u32 = 0u; c < mCand; c += 1u) {
        var cKind: u32 = 0u;
        var pDom: f32 = 1.0;
        if (hasAnalytic && hasEmissive) {
          if (rngNextF32(&rRng) < pA) { cKind = 1u; pDom = pA; }
          else { cKind = 2u; pDom = pE; }
        } else if (hasAnalytic) {
          cKind = 1u;
          pDom = 1.0;
        } else if (hasEmissive) {
          cKind = 2u;
          pDom = 1.0;
        }
        if (cKind == 0u) { break; }

        let rSel = rngNextF32(&rRng);
        var ls = LightBvhSample(0u, 1.0, 0u);
        if (cKind == 1u) {
          ls = sampleAnalyticLightBvh(origin, nTree, rHasSss, rSel);
        } else {
          ls = sampleEmissiveLightBvh(origin, nTree, rHasSss, rSel);
        }
        let cu = rngNextF32(&rRng);
        let cv = rngNextF32(&rRng);
        let wrsR = rngNextF32(&rRng);
        if (ls.valid == 0u || ls.pmf <= 0.0) { continue; }

        let pSrc = max(pDom * ls.pmf, 1e-20);
        let pHat = evalRestirTargetPdf(surf, cKind, ls.idx, cu, cv, tShut);
        let wCand = pHat / pSrc;
        if (wCand > 0.0 && wCand < 1e20) {
          wSum += wCand;
          if (wrsR * wSum < wCand) {
            selKind = cKind;
            selIdx = ls.idx;
            selU = cu;
            selV = cv;
            selPHat = pHat;
          }
        }
      }

      var outW: f32 = select(0.0, wSum / (f32(mCand) * selPHat), selPHat > 1e-12 && wSum > 0.0 && selKind != 0u);
      if (outW > 0.0) {
        let vis = evalRestirVis(surf, selKind, selIdx, selU, selV, tShut);
        if (vis <= 0.0) { outW = 0.0; }
      }
      if (!(outW > 0.0 && outW < 1e20)) {
        outW = 0.0;
        if (selKind != 0u) { selPHat = 0.0; }
      }
      let rb = 4u * superCount + localIdx * 2u;
      restirDiBuf[rb] = bitcast<vec4<u32>>(vec4<f32>(bitcast<f32>(selIdx), bitcast<f32>(selKind), selPHat, outW));
      restirDiBuf[rb + 1u] = bitcast<vec4<u32>>(vec4<f32>(1.0, selU, selV, tShut));
    }

    let splitHdriAnalytic = bounce >= 1u && !restirPrimary && hasAnalytic && hasHdri;
    var doAnalytic = hasAnalytic && !restirPrimary;
    let doEmissive = hasEmissive && !restirPrimary;
    var doHdri = hasHdri;
    let groupScale = select(1.0, 2.0, splitHdriAnalytic);
    if (splitHdriAnalytic) {
      if (qmc1D(&q) < 0.5) {
        doHdri = false;
      } else {
        doAnalytic = false;
      }
    }
    nextHdriHalf = groupScale > 1.5;

    let maxSh = select(0u, 1u, doAnalytic) + select(0u, 1u, doEmissive) + select(0u, 1u, doHdri);
    var shStart: u32 = 0u;
    var shCnt: u32 = 0u;
    if (maxSh > 0u) {
      shStart = atomicAdd(&wfCtrl[2], maxSh);
    }

    if (doAnalytic) {
      let rLight = qmc1D(&q);
      let r2 = qmc2D(&q);
      let ls = sampleAnalyticLightBvh(origin, nTree, hasSss, rLight);
      if (ls.valid != 0u && ls.pmf > 0.0) {
        let li = ls.idx;
        let lb = li * 4u;
        let l0 = loadLightVec4(lb);
        let l1 = loadLightVec4(lb + 1u);
        let l2 = loadLightVec4(lb + 2u);
        let l3 = loadLightVec4(lb + 3u);
        let kind = u32(round(l0.x));
        let lpos = vec3<f32>(l0.y, l0.z, l0.w);
        let lcol = vec3<f32>(l1.x, l1.y, l1.z);
        let ldirRaw = vec3<f32>(l1.w, l2.x, l2.y);
        let lrad = l2.z;
        let noShadow = (kind != 3u) && (l3.w > 0.5);
        var wi = vec3<f32>(0.0);
        var dist = 1e20;
        var lradVal = vec3<f32>(0.0);
        var valid = false;

        if (kind == 1u) {
          let baseDir = normalize(ldirRaw);
          wi = baseDir;
          if (lrad > 1e-5) {
            let basisL = buildBasis(baseDir);
            let r = sqrt(r2.x) * sin(lrad);
            let phi = TWO_PI * r2.y;
            wi = normalize(baseDir + basisL[0] * (r * cos(phi)) + basisL[1] * (r * sin(phi)));
          }
          lradVal = lcol;
          valid = true;
        } else if (kind == 0u || kind == 2u) {
          var lightPt = lpos;
          if (lrad > 1e-5) {
            let z = 1.0 - 2.0 * r2.x;
            let r = sqrt(max(0.0, 1.0 - z * z));
            let phi = TWO_PI * r2.y;
            lightPt = lpos + vec3<f32>(r * cos(phi), r * sin(phi), z) * lrad;
          }
          let to = lightPt - origin;
          let d2 = dot(to, to);
          if (d2 > 1e-8) {
            dist = sqrt(d2);
            let rangeMax = l3.y;
            if (rangeMax <= 0.0 || dist < rangeMax) {
              wi = to / dist;
              var rangeWin = 1.0;
              if (rangeMax > 0.0) {
                let rNorm = dist / rangeMax;
                let r4 = rNorm * rNorm * rNorm * rNorm;
                let rf = clamp(1.0 - r4, 0.0, 1.0);
                rangeWin = rf * rf;
              }
              let rawDecay = l3.z;
              var decay = 2.0;
              if (rawDecay < 0.0) { decay = 0.0; }
              else if (rawDecay > 0.0) { decay = rawDecay; }
              var atten = rangeWin / max(pow(dist, decay), 1e-6);
              if (kind == 2u) {
                let cosA = dot(-wi, normalize(ldirRaw));
                let cosOuter = l2.w;
                let cosInner = l3.x;
                if (cosA <= cosOuter) { atten = 0.0; }
                else if (cosA < cosInner) {
                  let t = clamp((cosA - cosOuter) / max(cosInner - cosOuter, 1e-5), 0.0, 1.0);
                  atten *= t * t * (3.0 - 2.0 * t);
                }
              }
              lradVal = lcol * atten;
              valid = atten > 0.0;
            }
          }
        } else if (kind == 3u) {
          let lnorm = normalize(ldirRaw);
          let hw = l2.w;
          let hh = l3.x;
          let uAx = normalize(vec3<f32>(l3.y, l3.z, l3.w));
          let vAx = cross(lnorm, uAx);
          let lightPt = lpos + uAx * ((r2.x * 2.0 - 1.0) * hw) + vAx * ((r2.y * 2.0 - 1.0) * hh);
          let to = lightPt - origin;
          let d2 = dot(to, to);
          if (d2 > 1e-8) {
            dist = sqrt(d2);
            wi = to / dist;
            let cosL = dot(-wi, lnorm);
            if (cosL > 1e-4) {
              let area = 4.0 * hw * hh;
              lradVal = lcol * (area * cosL / d2);
              valid = true;
            }
          }
        }

        if (valid) {
          let cosS = dot(sh.n, wi);
          if (cosS > minCos) {
            let effCos = select(1.0, cosS, cosS > 0.0);
            let termW = select(1.0, shadowTerminatorFactor(ng, sh.n, wi), cosS > 0.0);
            let gScaleA = select(1.0, 2.0, bounce >= 1u && !restirPrimary && hasAnalytic && hasHdri);
            let bsA = evalBsdfSplit(sh, vS, wi);
            let bsTotA = bsA.diff + bsA.spec;
            let specFracA = clamp(bsA.spec / max(bsTotA, vec3<f32>(1e-12)), vec3<f32>(0.0), vec3<f32>(1.0));
            let contrib = thr * bsTotA * lradVal * (effCos * termW * gScaleA / ls.pmf);
            if (noShadow) {
              if (decoupledSvgf && isPrimaryHit) {
                svAddDiff(svBase, contrib * (vec3<f32>(1.0) - specFracA));
                svAddSpec(svBase, contrib * specFracA);
              } else {
                rad = rad + contrib;
              }
            } else {
              let shOrg = select(originBack, origin, cosS > 0.0);
              let tmax = select(dist * 0.998, 1e20, kind == 1u);
              writeShadowRay1D(shStart + shCnt, slotIdx, shOrg, tmax, wi, tShut, contrib, specFracA, select(0.0, 1.0, isPrimaryHit));
              shCnt += 1u;
            }
          }
        }
      }
    }

    if (doEmissive) {
      let rSel = qmc1D(&q);
      let esL = sampleEmissiveLightBvh(origin, nTree, hasSss, rSel);
      if (esL.valid != 0u && esL.pmf > 0.0) {
        let ti = esL.idx;
        let areaPdf = esL.pmf / max(loadTriArea(ti), 1e-9);
        if (areaPdf > 1e-10) {
          let rTri = qmc2D(&q);
          let s0 = sqrt(clamp(rTri.x, 0.0, 1.0));
          let bu = 1.0 - s0;
          let bv = rTri.y * s0;
          let tgL = loadTriGeom(ti);
          var p0 = tgL.p0;
          var e1 = tgL.e1;
          var e2 = tgL.e2;
          if (tShut > 1e-4 && U.extra.z != 0u) {
            let pv = loadPrevTri(ti);
            p0 = mix(p0, pv[0], tShut);
            e1 = mix(e1, pv[1], tShut);
            e2 = mix(e2, pv[2], tShut);
          }
          let lp = p0 + e1 * bu + e2 * bv;
          let ngEL = normalize(cross(e1, e2));
          let to = lp - origin;
          let d2 = dot(to, to);
          if (d2 > 1e-8) {
            let dist = sqrt(d2);
            let wi = to / dist;
            let cosS = dot(sh.n, wi);
            let cosL = abs(dot(-wi, ngEL));
            if (cosS > minCos && cosL > 1e-4) {
              let mbE = tgL.mat * 14u;
              let m1E = loadMatVec4(mbE + 1u);
              let m3E = loadMatVec4(mbE + 3u);
              var emCol = vec3<f32>(m1E.y, m1E.z, m1E.w);
              let vmEmFlags = vmMatFlags(tgL.mat);
              if ((vmEmFlags & 2u) != 0u) {
                let taE = loadTriAttr(ti);
                let bw0 = 1.0 - bu - bv;
                let uvL = vec2<f32>(tgL.uv0x, tgL.uv0y) * bw0 + vec2<f32>(taE.uv1x, taE.uv1y) * bu + vec2<f32>(taE.uv2x, taE.uv2y) * bv;
                let uv1L = taE.uv1_01.xy * bw0 + taE.uv1_01.zw * bu + taE.uv1_2_vc12.xy * bv;
                let pObjL = vmResolveObjPos(tgL.mat, lp, lp, true);
                emCol = evalShaderVmEmit(tgL.mat, uvL, uv1L, pObjL, lp, ngEL, clamp(cosL, 0.0, 1.0));
              } else if (m3E.w >= -0.5) {
                let taE = loadTriAttr(ti);
                let bw0 = 1.0 - bu - bv;
                let uvL = vec2<f32>(tgL.uv0x, tgL.uv0y) * bw0 + vec2<f32>(taE.uv1x, taE.uv1y) * bu + vec2<f32>(taE.uv2x, taE.uv2y) * bv;
                let uv1L = taE.uv1_01.xy * bw0 + taE.uv1_01.zw * bu + taE.uv1_2_vc12.xy * bv;
                let tEm = sampleAtlas(m3E.w, uvL, uv1L, vec2<f32>(0.0));
                if (tEm.x >= 0.0) { emCol = emCol * tEm.rgb; }
              }
              let solidPdf = areaPdf * d2 / cosL;
              let misW = powerHeuristic(solidPdf, evalBsdfPdf(sh, vS, wi));
              let effCos = select(1.0, cosS, cosS > 0.0);
              let termW = select(1.0, shadowTerminatorFactor(ng, sh.n, wi), cosS > 0.0);
              let bsE = evalBsdfSplit(sh, vS, wi);
              let bsTotE = bsE.diff + bsE.spec;
              let specFracE = clamp(bsE.spec / max(bsTotE, vec3<f32>(1e-12)), vec3<f32>(0.0), vec3<f32>(1.0));
              let contrib = thr * bsTotE * emCol * (effCos * termW * misW / solidPdf);
              let shOrg = select(originBack, origin, cosS > 0.0);
              writeShadowRay1D(shStart + shCnt, slotIdx, shOrg, dist * 0.996, wi, tShut, contrib, specFracE, select(0.0, 1.0, isPrimaryHit));
              shCnt += 1u;
            }
          }
        }
      }
    }

    if (doHdri) {
      let rEnv = qmc2D(&q);
      let es = sampleEnvCdf(rEnv.x, rEnv.y);
      if (es.valid > 0.5) {
        let cosS = dot(sh.n, es.dir);
        if (cosS > minCos) {
          let effCos = select(1.0, cosS, cosS > 0.0);
          let bsdfPdf = evalBsdfPdf(sh, vS, es.dir);
          let gScaleH = select(1.0, 2.0, bounce >= 1u && !restirPrimary && hasAnalytic && hasHdri);
          let effEnvPdf = es.pdf / gScaleH;
          let misW = powerHeuristic(effEnvPdf, bsdfPdf);
          let termW = select(1.0, shadowTerminatorFactor(ng, sh.n, es.dir), cosS > 0.0);
          let bsH = evalBsdfSplit(sh, vS, es.dir);
          let bsTotH = bsH.diff + bsH.spec;
          let specFracH = clamp(bsH.spec / max(bsTotH, vec3<f32>(1e-12)), vec3<f32>(0.0), vec3<f32>(1.0));
          let contrib = thr * bsTotH * es.rad * (effCos * termW * misW * gScaleH / es.pdf);
          let shOrg = select(originBack, origin, cosS > 0.0);
          writeShadowRay1D(shStart + shCnt, slotIdx, shOrg, 1e20, es.dir, tShut, contrib, specFracH, select(0.0, 1.0, isPrimaryHit));
          shCnt += 1u;
        }
      }
    }

    if (shCnt > 0u) {
      wfRayQueue[2u * C + slotIdx] = (shStart << 2u) | shCnt;
    }
    for (var sk = shCnt; sk < maxSh; sk = sk + 1u) {
      wfShadowBuf[(shStart + sk) * 4u + 2u] = vec4<f32>(0.0, 0.0, 0.0, bitcast<f32>(0x40000000u));
    }

    if (isSssExit && (wfStep.p0.y >= max(1u, U.dims.w))) {
      wfPool[pBase] = vec4<f32>(thr, lastBsdfPdf);
      wfPool[pBase + 1u] = vec4<f32>(rad, alpha);
      wfPool[pBase + 2u] = vec4<f32>(mediumSigma, coneWidthNext);
      let outFlagsDone = (select(0u, 1u, aovDone)) | (select(0u, 2u, specularBounce)) | (select(0u, 4u, insideTrans)) | (select(0u, 8u, prevHasSss)) | (flags & (48u | SVGF_LOBE_MASK));
      wfPool[pBase + 3u] = vec4<f32>(coneSpread, bitcast<f32>(q.dim), bitcast<f32>(outFlagsDone), prevShadeNOct);
      return;
    }

    let rLobe = qmc1D(&q);
    let rBsdf = qmc2D(&q);
    var ndir = vec3<f32>(0.0);
    var bw = vec3<f32>(0.0);
    var bounceRough = 0.5;

    let nvDiff = max(dot(sh.n, vS), 1e-4);
    if (rLobe < sh.pCc) {
      let nvCc = max(dot(sh.nCc, v), 1e-4);
      let vl = vec3<f32>(dot(v, sh.t1Cc), dot(v, sh.t2Cc), nvCc);
      let hl = sampleGgxVndf(vl, sh.alphaCc, rBsdf.x, rBsdf.y);
      let hVec = normalize(sh.t1Cc * hl.x + sh.t2Cc * hl.y + sh.nCc * hl.z);
      ndir = reflect(-v, hVec);
      let nlS = dot(ns, ndir);
      let nlCc = dot(sh.nCc, ndir);
      if (nlS <= 1e-4 || nlCc <= 1e-4) {
        continuePath = false;
      } else {
        let fc = sh.clearcoat * schlickScalar(0.04, max(dot(v, hVec), 0.0));
        bw = vec3<f32>(fc * smithG1(nlCc, sh.alphaCc * sh.alphaCc) / sh.pCc);
        specularBounce = false;
        bounceRough = ccRough;
        if (isPrimaryHit) { nextSvgLobeBits = SVGF_LOBE_SPECULAR | SVGF_NEED_TSPEC; }
      }
    } else if (sh.ps > 1e-5 && rLobe < sh.pCc + sh.ps) {
      let vl = vec3<f32>(dot(vS, t1), dot(vS, t2), nvDiff);
      let hl = sampleVndfAniso(vl, sh.ax, sh.ay, rBsdf.x, rBsdf.y);
      let hVec = normalize(t1 * hl.x + t2 * hl.y + ns * hl.z);
      ndir = reflect(-vS, hVec);
      let nlS = dot(ns, ndir);
      if (nlS <= 1e-4) {
        continuePath = false;
      } else {
        let ll = vec3<f32>(dot(ndir, t1), dot(ndir, t2), nlS);
        let vhSpec = max(dot(vS, hVec), 0.0);
        var f = schlick(sh.f0, vhSpec);
        if (sh.irid > 0.0) {
          let iridCol = evalIridescence(vhSpec, sh.iridIor, sh.iridThick);
          f = mix(f, max(f, iridCol), sh.irid);
        }
        let coatAtten = 1.0 - sh.clearcoat * schlickScalar(0.04, max(dot(sh.nCc, vS), 1e-4));
        bw = f * sh.msComp * (coatAtten * smithG1Aniso(ll, sh.ax, sh.ay) / sh.ps);
        specularBounce = false;
        bounceRough = rough;
        if (isPrimaryHit) { nextSvgLobeBits = SVGF_LOBE_SPECULAR | SVGF_NEED_TSPEC; }
      }
    } else {
      let kd = vec3<f32>(1.0) - schlick(sh.f0, nvDiff);
      let coatAtten = 1.0 - sh.clearcoat * schlickScalar(0.04, max(dot(sh.nCc, vS), 1e-4));
      let pDiff = max(1.0 - sh.ps - sh.pCc, 1e-4);
      var takeSss = false;
      if (walkSssProb > 0.0) {
        takeSss = qmc1D(&q) < walkSssProb;
      }
      if (takeSss) {
        sssReq = true;
        var sssInW = kd * ((1.0 - sh.metal) * aoFactor);
        if (sh.sheen > 0.0) {
          let sheenMax = max(sh.sheenColor.x, max(sh.sheenColor.y, sh.sheenColor.z));
          let sheenAtten = 1.0 - clamp(sh.sheen * sheenMax * 0.45, 0.0, 0.9);
          sssInW = sssInW * sheenAtten;
        }
        bw = sssInW * (coatAtten / pDiff);
        ndir = -ng;
        specularBounce = false;
        if (isPrimaryHit) { nextSvgLobeBits = SVGF_LOBE_DIFFUSE; }
      } else {
        let r = sqrt(rBsdf.x);
        let phi = TWO_PI * rBsdf.y;
        ndir = normalize(t1 * (r * cos(phi)) + t2 * (r * sin(phi)) + ns * sqrt(max(0.0, 1.0 - rBsdf.x)));
        let sssFront = select(1.0, 1.0 - sh.subsurface * (1.0 / 6.0), U.dims.w < 2u);
        let pNotSss = max(1.0 - walkSssProb, 1e-4);
        var diffW = sh.base * kd * ((1.0 - sh.metal) * sh.ao * sssFront);
        if (sh.sheen > 0.0) {
          let sheenMax = max(sh.sheenColor.x, max(sh.sheenColor.y, sh.sheenColor.z));
          let sheenAtten = 1.0 - clamp(sh.sheen * sheenMax * 0.45, 0.0, 0.9);
          let hSheen = normalize(ndir + vS);
          let nhSheen = max(dot(ns, hSheen), 0.0);
          let nlSheen = max(dot(ns, ndir), 1e-4);
          let sv = charlieD(nhSheen, sh.sheenRough) / max(4.0 * (nlSheen + nvDiff - nlSheen * nvDiff), 0.1);
          diffW = diffW * sheenAtten + sh.sheenColor * (sh.sheen * sv * PI);
        }
        bw = diffW * (coatAtten / (pDiff * pNotSss));
        specularBounce = false;
        if (isPrimaryHit) { nextSvgLobeBits = SVGF_LOBE_DIFFUSE; }
      }
    }

    if (continuePath) {
      coneSpread = min(coneSpread + bounceRough * 0.5, 1.0);
      lastBsdfPdf = select(evalBsdfPdf(sh, vS, ndir), 1.0 * INV_PI, sssReq);
      ro = pt + ng * hitEps;
      rd = ndir;
      thr = thr * bw;
    }
  }

  if (continuePath && bounce >= 2u) {
    let pSurv = clamp(max(thr.x, max(thr.y, thr.z)), 0.05, 0.95);
    if (qmc1D(&q) > pSurv) {
      continuePath = false;
    } else {
      thr = thr / pSurv;
    }
  }

  wfPool[pBase] = vec4<f32>(thr, lastBsdfPdf);
  wfPool[pBase + 1u] = vec4<f32>(rad, alpha);
  if (continuePath && sssReq) {
    let hBaseW = 2u * C + slotIdx * 2u;
    let sssRadiusW = max(vec3<f32>(m5.w, m6.x, m6.y), vec3<f32>(0.005));
    let sssScaleW = max(m6.z, 1e-4);
    let sssPack = pack4x8unorm(vec4<f32>(
      clamp(m9.w, -0.85, 0.85) * 0.5 + 0.5,
      clamp(hitU, 0.0, 1.0),
      clamp(hitV, 0.0, 1.0),
      0.0
    ));
    wfPool[hBaseW] = vec4<f32>(sssRadiusW, sssScaleW);
    wfPool[hBaseW + 1u] = vec4<f32>(bitcast<f32>(sssPack), bitcast<f32>(instMatIdx), bitcast<f32>(hitTri), bitcast<f32>(hitInst));
    wfPool[pBase + 2u] = vec4<f32>(base, coneWidthNext);
    let outFlagsSss = (select(0u, 1u, aovDone)) | (select(0u, 8u, nextHasSss)) | 16u | 64u | nextSvgLobeBits;
    wfPool[pBase + 3u] = vec4<f32>(coneSpread, bitcast<f32>(q.dim), bitcast<f32>(outFlagsSss), nextShadeNOct);
    pushNextRay(writeBank, C, slotIdx, pt, tShut, ng, pixelIdx);
    return;
  }
  wfPool[pBase + 2u] = vec4<f32>(mediumSigma, coneWidthNext);
  let outHdriHalf = nextHdriHalf;
  let outFlags = (select(0u, 1u, aovDone)) | (select(0u, 2u, specularBounce)) | (select(0u, 4u, insideTrans)) | (select(0u, 8u, nextHasSss)) | 16u | (select(0u, 32u, outHdriHalf)) | nextSvgLobeBits;
  wfPool[pBase + 3u] = vec4<f32>(coneSpread, bitcast<f32>(q.dim), bitcast<f32>(outFlags), nextShadeNOct);

  if (continuePath) {
    pushNextRay(writeBank, C, slotIdx, ro, tShut, rd, pixelIdx);
  }
}

// === SECTION: RESTIR_TEMPORAL ===
// @include WGSL_CORE_STRUCTS
// @include WGSL_RESTIR_PARAM_STRUCT

@group(0) @binding(0) var<uniform> U: Uniforms;
@group(0) @binding(1) var<storage, read> accelBuf: array<vec4<u32>>;
@group(0) @binding(2) var<storage, read> sceneAttrBuf: array<vec4<u32>>;
@group(0) @binding(3) var<storage, read> lightTreeBuf: array<vec4<u32>>;
@group(0) @binding(4) var<storage, read_write> restirDiBuf: array<vec4<u32>>;
@group(0) @binding(5) var<storage, read> restirPrev: array<vec4<f32>>;
@group(0) @binding(6) var<uniform> texAtlas: TexAtlasUniforms;
@group(0) @binding(7) var texArr0: texture_2d_array<f32>;
@group(0) @binding(8) var atlasSampler: sampler;
@group(0) @binding(9) var texArr1: texture_2d_array<f32>;
@group(0) @binding(10) var texArr2: texture_2d_array<f32>;
@group(0) @binding(11) var clampSampler: sampler;
@group(0) @binding(12) var repeatClampSampler: sampler;
@group(0) @binding(13) var clampRepeatSampler: sampler;

@group(1) @binding(0) var<uniform> R: RestirParams;

// @include WGSL_QMC_LIB
// @include WGSL_TEX_SAMPLING_LIB
// @include WGSL_AABB_HELPER
// @include WGSL_LIGHT_ACCESS_LIB
// @include WGSL_INST_PREV_LIB
// @include WGSL_SCENE_ATTR_LIB
// @include WGSL_BVH_TRAVERSAL_LIB
// @include WGSL_SHADER_VM_CORE_LIB
// @include WGSL_SHADOW_TERMINATOR_LIB
// @include WGSL_SHADOW_TRANSMITTANCE_LIB
// @include WGSL_PRINCIPLED_BSDF_LIB
// @include WGSL_RESTIR_EVAL_CORE_META_LIB
// @include WGSL_RESTIR_BUF_HELPER_LIB

@compute @workgroup_size(64)
fn restirTemporalMain(@builtin(global_invocation_id) gid: vec3<u32>) {
  let chunkCount = R.p3.w;
  if (gid.x >= chunkCount) { return; }
  let w = U.dims.x;
  let h = U.dims.y;
  let superStart = R.p3.x;
  let superCount = max(1u, R.p3.y);
  let localIdx = R.p3.z + gid.x;
  if (localIdx >= superCount) { return; }
  let idx = superStart + localIdx;
  if (idx >= w * h) { return; }

  let cRes = loadRestirRes(0u, superCount, localIdx);
  let c0 = cRes[0];
  let c1 = cRes[1];

  let curSurf = loadRestirSurf(localIdx);
  let sf0 = curSurf.sf0;
  let sf1 = curSurf.sf1;
  let sf2 = curSurf.sf2;
  let sf3 = curSurf.sf3;
  let hasPrev = (R.p0.z & 2u) != 0u;

  if (sf0.w <= 0.0 || !hasPrev) {
    storeRestirRes(1u, superCount, localIdx, c0, c1);
    return;
  }

  let curTShut = c1.w;
  let hitTri = bitcast<u32>(sf3.x);
  let hitInst = bitcast<u32>(sf3.y);
  let hitU = sf3.z;
  let hitV = sf3.w;
  var prevWorldPt = sf0.xyz;
  if (hitTri < U.extra.w) {
    let tg = loadTriGeom(hitTri);
    var instIsId = true;
    var instFlags: u32 = 0u;
    if (U.miscF2.y >= 0.5 && hitInst != 0xFFFFFFFFu) {
      let iMeta = loadInstTexel(hitInst, 6u);
      instFlags = bitcast<u32>(iMeta.y);
      instIsId = (instFlags & 1u) != 0u;
    }
    if (instIsId) {
      if (U.extra.z != 0u) {
        let pv = loadPrevTri(hitTri);
        prevWorldPt = pv[0] + pv[1] * hitU + pv[2] * hitV;
      }
    } else if ((instFlags & 2u) != 0u) {
      let p0R = loadInstTexel(hitInst, 8u);
      let p1R = loadInstTexel(hitInst, 9u);
      let p2R = loadInstTexel(hitInst, 10u);
      let prevXf = Affine3x4(p0R, p1R, p2R);
      prevWorldPt = xformPoint(prevXf, tg.p0 + tg.e1 * hitU + tg.e2 * hitV);
    }
  }

  let rel = prevWorldPt - R.prevOrigin.xyz;
  var ndcX: f32 = -10.0;
  var ndcY: f32 = -10.0;
  var validProj = false;
  if (R.prevOrigin.w > 0.5) {
    ndcX = dot(rel, R.prevRight.xyz) / max(R.prevFwd.w, 1e-8);
    ndcY = dot(rel, R.prevUp.xyz) / max(R.prevRight.w, 1e-8);
    validProj = true;
  } else {
    let rLen2 = max(R.prevFwd.w, 1e-8);
    let uLen2 = max(R.prevRight.w, 1e-8);
    let f0 = R.prevFwd.xyz
      - R.prevRight.xyz * (dot(R.prevFwd.xyz, R.prevRight.xyz) / rLen2)
      - R.prevUp.xyz * (dot(R.prevFwd.xyz, R.prevUp.xyz) / uLen2);
    let f0Len2 = max(dot(f0, f0), 1e-8);
    let z = dot(rel, f0) / f0Len2;
    if (z > 1e-4) {
      let dRel = rel / z - R.prevFwd.xyz;
      ndcX = dot(dRel, R.prevRight.xyz) / rLen2;
      ndcY = dot(dRel, R.prevUp.xyz) / uLen2;
      validProj = true;
    }
  }

  if (!validProj || abs(ndcX) > 1.0 || abs(ndcY) > 1.0) {
    storeRestirRes(1u, superCount, localIdx, c0, c1);
    return;
  }

  let px = clamp(i32(floor((ndcX * 0.5 + 0.5) * f32(w))), 0, i32(w) - 1);
  let py = clamp(i32(floor((0.5 - ndcY * 0.5) * f32(h))), 0, i32(h) - 1);
  let pIdx = u32(py) * w + u32(px);
  let pb = pIdx * 5u;
  let ps0 = restirPrev[pb];
  let ps1 = restirPrev[pb + 1u];
  let ps2 = restirPrev[pb + 2u];
  let pr0 = restirPrev[pb + 3u];
  let pr1 = restirPrev[pb + 4u];

  let curMeta = bitcast<u32>(sf1.w);
  let prevMeta = bitcast<u32>(ps1.w);
  let curHasSss = (curMeta & 1u) != 0u;
  let prevHasSss = (prevMeta & 1u) != 0u;
  let curMatId = curMeta >> 8u;
  let prevMatId = prevMeta >> 8u;
  let distOk = abs(sf0.w - ps0.w) / max(sf0.w, 0.1) < 0.1;
  let posOk = length(prevWorldPt - ps0.xyz) < max(0.05 * sf0.w, 0.05);
  let geomOk = ps0.w > 0.0 && prevMatId == curMatId && curHasSss == prevHasSss && dot(sf1.xyz, ps1.xyz) > 0.9 && distOk && posOk;
  if (!geomOk) {
    storeRestirRes(1u, superCount, localIdx, c0, c1);
    return;
  }

  let prevSurf = RestirSurf(ps0, ps1, ps2, vec4<f32>(bitcast<f32>(0x40000000u), 0.0, 0.0, 0.0));
  let mc = max(c1.x, 0.0);
  let maxM = max(1.0, R.p2.z) * max(mc, 1.0);
  let mi = clamp(pr1.x, 0.0, maxM);
  if (!(mc + mi > 0.0)) {
    storeRestirRes(1u, superCount, localIdx, c0, c1);
    return;
  }

  var rng = pcgHash(idx ^ (R.p0.x * 2654435761u) ^ (R.p1.w * 1597334677u) ^ 0x3c6ef372u);
  let cIdx = bitcast<u32>(c0.x);
  let cKind = bitcast<u32>(c0.y);
  let cPHat = c0.z;
  let cW = c0.w;
  let nIdx = bitcast<u32>(pr0.x);
  let nKind = bitcast<u32>(pr0.y);
  let nPHat = pr0.z;
  let nW = pr0.w;

  var wSum: f32 = 0.0;
  var selIdx = cIdx;
  var selKind = cKind;
  var selPHat = cPHat;
  var selU = c1.y;
  var selV = c1.z;
  let prevTShut = pr1.w;

  var miEff: f32 = 0.0;
  if (nW > 0.0 && nPHat > 0.0 && nKind != 0u && mi > 0.0) {
    let pPrevAtNU = evalRestirTargetPdf(prevSurf, nKind, nIdx, pr1.y, pr1.z, prevTShut);
    let ratioOk = pPrevAtNU > 1e-12 && max(pPrevAtNU, nPHat) <= 4.0 * max(min(pPrevAtNU, nPHat), 1e-12);
    if (ratioOk) {
      let pCanonAtN = evalRestirTargetPdf(curSurf, nKind, nIdx, pr1.y, pr1.z, curTShut)
        * evalRestirVis(curSurf, nKind, nIdx, pr1.y, pr1.z, curTShut);
      let pPrevAtN = pPrevAtNU * evalRestirVis(prevSurf, nKind, nIdx, pr1.y, pr1.z, prevTShut);
      miEff = mi;
      if (pCanonAtN > 0.0) {
        let denom = miEff * pPrevAtN + mc * pCanonAtN;
        let m_i = select(0.0, miEff * pPrevAtN / denom, denom > 0.0);
        let w_i = m_i * pCanonAtN * nW;
        let rPick = rngNextF32(&rng);
        if (w_i > 0.0 && w_i < 1e20) {
          wSum += w_i;
          if (rPick * wSum < w_i) {
            selIdx = nIdx;
            selKind = nKind;
            selPHat = pCanonAtN;
            selU = pr1.y;
            selV = pr1.z;
          }
        }
      }
    }
  }

  var mCanon: f32 = 1.0;
  if (cW > 0.0 && cPHat > 0.0 && cKind != 0u && miEff > 0.0) {
    let pPrevAtC = evalRestirTargetPdf(prevSurf, cKind, cIdx, c1.y, c1.z, prevTShut)
      * evalRestirVis(prevSurf, cKind, cIdx, c1.y, c1.z, prevTShut);
    let denomC = miEff * pPrevAtC + mc * cPHat;
    mCanon = select(1.0, mc * cPHat / denomC, denomC > 0.0);
  }
  if (cW > 0.0 && cPHat > 0.0 && cKind != 0u) {
    let w_c = mCanon * cPHat * cW;
    let rPickC = rngNextF32(&rng);
    if (w_c > 0.0 && w_c < 1e20) {
      wSum += w_c;
      if (rPickC * wSum < w_c) {
        selIdx = cIdx;
        selKind = cKind;
        selPHat = cPHat;
        selU = c1.y;
        selV = c1.z;
      }
    }
  }

  var outW = select(0.0, wSum / selPHat, selPHat > 1e-12 && wSum > 0.0 && selKind != 0u);
  if (!(outW > 0.0 && outW < 1e20)) {
    outW = 0.0;
    selPHat = 0.0;
  }
  storeRestirRes(1u, superCount, localIdx,
    vec4<f32>(bitcast<f32>(selIdx), bitcast<f32>(selKind), selPHat, outW),
    vec4<f32>(mc + miEff, selU, selV, curTShut)
  );
}

// === SECTION: RESTIR_SPATIAL ===
// @include WGSL_CORE_STRUCTS
// @include WGSL_RESTIR_PARAM_STRUCT

@group(0) @binding(0) var<uniform> U: Uniforms;
@group(0) @binding(1) var<storage, read> accelBuf: array<vec4<u32>>;
@group(0) @binding(2) var<storage, read> sceneAttrBuf: array<vec4<u32>>;
@group(0) @binding(3) var<storage, read> lightTreeBuf: array<vec4<u32>>;
@group(0) @binding(4) var<storage, read_write> restirDiBuf: array<vec4<u32>>;
@group(0) @binding(5) var<uniform> texAtlas: TexAtlasUniforms;
@group(0) @binding(6) var texArr0: texture_2d_array<f32>;
@group(0) @binding(7) var atlasSampler: sampler;
@group(0) @binding(8) var texArr1: texture_2d_array<f32>;
@group(0) @binding(9) var texArr2: texture_2d_array<f32>;
@group(0) @binding(10) var clampSampler: sampler;
@group(0) @binding(11) var repeatClampSampler: sampler;
@group(0) @binding(12) var clampRepeatSampler: sampler;

@group(1) @binding(0) var<uniform> R: RestirParams;

// @include WGSL_QMC_LIB
// @include WGSL_TEX_SAMPLING_LIB
// @include WGSL_AABB_HELPER
// @include WGSL_LIGHT_ACCESS_LIB
// @include WGSL_INST_PREV_LIB
// @include WGSL_SCENE_ATTR_LIB
// @include WGSL_BVH_TRAVERSAL_LIB
// @include WGSL_SHADER_VM_CORE_LIB
// @include WGSL_SHADOW_TERMINATOR_LIB
// @include WGSL_SHADOW_TRANSMITTANCE_LIB
// @include WGSL_PRINCIPLED_BSDF_LIB
// @include WGSL_RESTIR_EVAL_CORE_META_LIB
// @include WGSL_RESTIR_BUF_HELPER_LIB

@compute @workgroup_size(64)
fn restirSpatialMain(@builtin(global_invocation_id) gid: vec3<u32>) {
  let chunkCount = R.p3.w;
  if (gid.x >= chunkCount) { return; }
  let w = U.dims.x;
  let h = U.dims.y;
  let superStart = R.p3.x;
  let superCount = max(1u, R.p3.y);
  let localIdx = R.p3.z + gid.x;
  if (localIdx >= superCount) { return; }
  let idx = superStart + localIdx;
  if (idx >= w * h) { return; }

  let gx = idx % w;
  let gy = idx / w;
  let srcBank = (R.p0.z >> 3u) & 1u;
  let dstBank = srcBank ^ 1u;

  let cRes = loadRestirRes(srcBank, superCount, localIdx);
  let c0 = cRes[0];
  let c1 = cRes[1];

  let curSurf = loadRestirSurf(localIdx);
  let sf0 = curSurf.sf0;
  let sf1 = curSurf.sf1;
  if (sf0.w <= 0.0) {
    storeRestirRes(dstBank, superCount, localIdx, c0, c1);
    return;
  }

  let curMeta = bitcast<u32>(sf1.w);
  let curMatId = curMeta >> 8u;
  let curHasSss = (curMeta & 1u) != 0u;
  let curTShut = c1.w;
  let mc = max(c1.x, 0.0);

  let numNbrs = clamp(R.p1.x, 1u, 8u);
  let radPx = clamp(f32(R.p1.y), 2.0, max(6.0, 0.1 * f32(min(w, h))));
  var rng = pcgHash(idx ^ (R.p0.x * 747796405u) ^ (R.p0.y * 2891336453u) ^ (R.p1.w * 1181783497u) ^ 0x9e3779b9u);

  var nLocalArr: array<u32, 8>;
  var nMArr: array<f32, 8>;
  var validCount: u32 = 0u;
  var wTot = mc;

  for (var k: u32 = 0u; k < numNbrs; k += 1u) {
    let uR = rngNextF32(&rng);
    let uA = rngNextF32(&rng);
    let r = sqrt(uR) * radPx;
    let ang = TWO_PI * uA;
    let nx = i32(round(f32(gx) + r * cos(ang)));
    let ny = i32(round(f32(gy) + r * sin(ang)));
    if (nx < 0 || ny < 0 || nx >= i32(w) || ny >= i32(h)) { continue; }
    let nIdx = u32(ny) * w + u32(nx);
    if (nIdx == idx || nIdx < superStart || nIdx >= superStart + superCount) { continue; }
    let nLocal = nIdx - superStart;

    let nbrSurf = loadRestirSurf(nLocal);
    if (nbrSurf.sf0.w <= 0.0) { continue; }
    let nMeta = bitcast<u32>(nbrSurf.sf1.w);
    let nMatId = nMeta >> 8u;
    let nHasSss = (nMeta & 1u) != 0u;
    if (nMatId != curMatId || nHasSss != curHasSss) { continue; }
    if (dot(sf1.xyz, nbrSurf.sf1.xyz) <= 0.9) { continue; }
    if (abs(dot(nbrSurf.sf0.xyz - sf0.xyz, sf1.xyz)) >= max(0.06 * sf0.w, 0.04)) { continue; }
    if (abs(sf0.w - nbrSurf.sf0.w) / max(sf0.w, 0.1) >= 0.25) { continue; }

    let nr = loadRestirRes(srcBank, superCount, nLocal);
    let nM = max(nr[1].x, 0.0);
    if (!(nM > 0.0)) { continue; }

    nLocalArr[validCount] = nLocal;
    nMArr[validCount] = nM;
    wTot += nM;
    validCount += 1u;
  }

  if (validCount == 0u || !(wTot > 0.0)) {
    storeRestirRes(dstBank, superCount, localIdx, c0, c1);
    return;
  }

  let cIdx = bitcast<u32>(c0.x);
  let cKind = bitcast<u32>(c0.y);
  let cPHat = c0.z;
  let cW = c0.w;
  let mcPerK = mc / f32(validCount);
  var mCanon: f32 = 0.0;
  var wSum: f32 = 0.0;
  var mOut = mc;

  var selIdx = cIdx;
  var selKind = cKind;
  var selPHat = cPHat;
  var selU = c1.y;
  var selV = c1.z;

  for (var k: u32 = 0u; k < validCount; k += 1u) {
    let nLocal = nLocalArr[k];
    let mi = nMArr[k];
    mOut += mi;
    let pairScale = (mi + mcPerK) / wTot;

    let nbrSurf = loadRestirSurf(nLocal);
    let nr = loadRestirRes(srcBank, superCount, nLocal);
    let nr0 = nr[0];
    let nr1 = nr[1];
    let nIdx = bitcast<u32>(nr0.x);
    let nKind = bitcast<u32>(nr0.y);
    let nPHat = nr0.z;
    let nW = nr0.w;
    let nTShut = nr1.w;

    if (nW > 0.0 && nPHat > 0.0 && nKind != 0u) {
      let pCanonAtNi = evalRestirTargetPdf(curSurf, nKind, nIdx, nr1.y, nr1.z, curTShut)
        * evalRestirVis(curSurf, nKind, nIdx, nr1.y, nr1.z, curTShut);
      if (pCanonAtNi > 0.0) {
        let denom = mi * nPHat + mcPerK * pCanonAtNi;
        let m_i = select(0.0, (mi * nPHat / denom) * pairScale, denom > 0.0);
        let w_i = m_i * pCanonAtNi * nW;
        let rPick = rngNextF32(&rng);
        if (w_i > 0.0 && w_i < 1e20) {
          wSum += w_i;
          if (rPick * wSum < w_i) {
            selIdx = nIdx;
            selKind = nKind;
            selPHat = pCanonAtNi;
            selU = nr1.y;
            selV = nr1.z;
          }
        }
      }
    }

    if (cW > 0.0 && cPHat > 0.0 && cKind != 0u) {
      let pNbrAtC = evalRestirTargetPdf(nbrSurf, cKind, cIdx, c1.y, c1.z, nTShut)
        * evalRestirVis(nbrSurf, cKind, cIdx, c1.y, c1.z, nTShut);
      let denomC = mi * pNbrAtC + mcPerK * cPHat;
      mCanon += select(pairScale, (mcPerK * cPHat / denomC) * pairScale, denomC > 0.0);
    } else {
      mCanon += pairScale;
    }
  }

  if (cW > 0.0 && cPHat > 0.0 && cKind != 0u) {
    let w_c = mCanon * cPHat * cW;
    let rPickC = rngNextF32(&rng);
    if (w_c > 0.0 && w_c < 1e20) {
      wSum += w_c;
      if (rPickC * wSum < w_c) {
        selIdx = cIdx;
        selKind = cKind;
        selPHat = cPHat;
        selU = c1.y;
        selV = c1.z;
      }
    }
  }

  var outW = select(0.0, wSum / selPHat, selPHat > 1e-12 && wSum > 0.0 && selKind != 0u);
  if (!(outW > 0.0 && outW < 1e20)) {
    outW = 0.0;
    selPHat = 0.0;
  }
  storeRestirRes(dstBank, superCount, localIdx,
    vec4<f32>(bitcast<f32>(selIdx), bitcast<f32>(selKind), selPHat, outW),
    vec4<f32>(mOut, selU, selV, curTShut)
  );
}

// === SECTION: RESTIR_SHADE ===
// @include WGSL_CORE_STRUCTS
// @include WGSL_RESTIR_PARAM_STRUCT

@group(0) @binding(0) var<uniform> U: Uniforms;
@group(0) @binding(1) var<storage, read> accelBuf: array<vec4<u32>>;
@group(0) @binding(2) var<storage, read> sceneAttrBuf: array<vec4<u32>>;
@group(0) @binding(3) var<storage, read> lightTreeBuf: array<vec4<u32>>;
@group(0) @binding(4) var<storage, read_write> restirDiBuf: array<vec4<u32>>;
@group(0) @binding(5) var<storage, read_write> restirPrev: array<vec4<f32>>;
@group(0) @binding(6) var<storage, read_write> wfShadowBuf: array<vec4<f32>>;
@group(0) @binding(7) var<storage, read_write> wfCtrl: array<atomic<u32>>;
@group(0) @binding(8) var<uniform> texAtlas: TexAtlasUniforms;
@group(0) @binding(9) var texArr0: texture_2d_array<f32>;
@group(0) @binding(10) var atlasSampler: sampler;
@group(0) @binding(11) var texArr1: texture_2d_array<f32>;
@group(0) @binding(12) var texArr2: texture_2d_array<f32>;
@group(0) @binding(13) var clampSampler: sampler;
@group(0) @binding(14) var repeatClampSampler: sampler;
@group(0) @binding(15) var clampRepeatSampler: sampler;

@group(1) @binding(0) var<uniform> R: RestirParams;

// @include WGSL_QMC_LIB
// @include WGSL_TEX_SAMPLING_LIB
// @include WGSL_AABB_HELPER
// @include WGSL_LIGHT_ACCESS_LIB
// @include WGSL_INST_PREV_LIB
// @include WGSL_SCENE_ATTR_LIB
// @include WGSL_BVH_TRAVERSAL_LIB
// @include WGSL_SHADER_VM_LIB
// @include WGSL_SHADOW_TRANSMITTANCE_LIB
// @include WGSL_PRINCIPLED_BSDF_LIB
// @include WGSL_SHADOW_TERMINATOR_LIB
// @include WGSL_LIGHT_BVH_LIB
// @include WGSL_RESTIR_EVAL_CORE_EXACT_LIB
// @include WGSL_RESTIR_EXACT_HIT_LIB
// @include WGSL_RESTIR_BUF_HELPER_LIB

@compute @workgroup_size(64)
fn restirShadeMain(@builtin(global_invocation_id) gid: vec3<u32>) {
  let chunkCount = R.p3.w;
  if (gid.x >= chunkCount) { return; }
  let w = U.dims.x;
  let h = U.dims.y;
  let superStart = R.p3.x;
  let superCount = max(1u, R.p3.y);
  let localIdx = R.p3.z + gid.x;
  if (localIdx >= superCount) { return; }
  let idx = superStart + localIdx;
  if (idx >= w * h) { return; }

  let srcBank = (R.p0.z >> 3u) & 1u;
  let directBank = srcBank ^ 1u;
  let savePrev = (R.p0.z & 4u) != 0u;

  let surf = loadRestirSurf(localIdx);
  let sf0 = surf.sf0;
  let sf1 = surf.sf1;
  let sf2 = surf.sf2;
  let sf3 = surf.sf3;
  let rPair = loadRestirRes(srcBank, superCount, localIdx);
  let r0 = rPair[0];
  let r1 = rPair[1];

  if (savePrev) {
    let pb = idx * 5u;
    restirPrev[pb] = sf0;
    restirPrev[pb + 1u] = sf1;
    restirPrev[pb + 2u] = sf2;
    restirPrev[pb + 3u] = r0;
    restirPrev[pb + 4u] = r1;
  }

  let outOff = (4u + directBank * 2u) * superCount + localIdx * 2u;
  let lIdx = bitcast<u32>(r0.x);
  let lKind = bitcast<u32>(r0.y);
  let resW = r0.w;

  if (sf0.w <= 0.0 || resW <= 0.0 || lKind == 0u) {
    restirDiBuf[outOff] = vec4<u32>(0u);
    restirDiBuf[outOff + 1u] = vec4<u32>(0u);
    return;
  }

  let hitTri = bitcast<u32>(sf3.x);
  let hitInst = bitcast<u32>(sf3.y);
  let hitU = sf3.z;
  let hitV = sf3.w;
  let viewV = decodeOctNormalF32(sf2.w);
  let rd = -viewV;
  let tShut = r1.w;
  let isOrtho = U.camRight.w > 0.5;
  let pxSpread = min(length(U.camRight.xyz) / max(f32(w), 1.0), length(U.camUp.xyz) / max(f32(h), 1.0)) * 2.0;

  let shRes = buildExactHitShade(hitTri, hitInst, hitU, hitV, sf0.xyz, rd, sf0.w, tShut, pxSpread, isOrtho);
  if (shRes.valid == 0u) {
    restirDiBuf[outOff] = vec4<u32>(0u);
    restirDiBuf[outOff + 1u] = vec4<u32>(0u);
    return;
  }

  var sh = shRes.sh;
  if (U.dims.w >= 2u && sh.subsurface > 0.0) {
    sh.ao = sh.ao * (1.0 - clamp(sh.subsurface, 0.0, 1.0));
    sh.subsurface = 0.0;
  }
  var rTermOff = vec3<f32>(0.0);
  if (hitTri < U.extra.w) {
    let tgR = loadTriGeom(hitTri);
    let taR = loadTriAttr(hitTri);
    let rw0 = 1.0 - hitU - hitV;
    var rIsId = true;
    var rFwd = Affine3x4(vec4<f32>(1.0, 0.0, 0.0, 0.0), vec4<f32>(0.0, 1.0, 0.0, 0.0), vec4<f32>(0.0, 0.0, 1.0, 0.0));
    var rInv = rFwd;
    if (U.miscF2.y >= 0.5 && hitInst != 0xFFFFFFFFu) {
      let imR = loadInstTexel(hitInst, 6u);
      let ifR = bitcast<u32>(imR.y);
      rIsId = (ifR & 1u) != 0u;
      if (!rIsId) {
        let xfR = getInstanceXforms(hitInst, ifR, tShut > 1e-4, tShut);
        rFwd = xfR.fwd;
        rInv = xfR.inv;
      }
    }
    let rp0W = select(xformPoint(rFwd, tgR.p0), tgR.p0, rIsId);
    let rp1W = select(xformPoint(rFwd, tgR.p0 + tgR.e1), tgR.p0 + tgR.e1, rIsId);
    let rp2W = select(xformPoint(rFwd, tgR.p0 + tgR.e2), tgR.p0 + tgR.e2, rIsId);
    let rn0Raw = select(xformNormal(rInv, taR.n0), taR.n0, rIsId);
    let rn1Raw = select(xformNormal(rInv, taR.n1), taR.n1, rIsId);
    let rn2Raw = select(xformNormal(rInv, taR.n2), taR.n2, rIsId);
    let rn0B = select(shRes.ng, normalize(rn0Raw), dot(rn0Raw, rn0Raw) > 1e-8);
    let rn1B = select(shRes.ng, normalize(rn1Raw), dot(rn1Raw, rn1Raw) > 1e-8);
    let rn2B = select(shRes.ng, normalize(rn2Raw), dot(rn2Raw, rn2Raw) > 1e-8);
    let rn0W = select(rn0B, -rn0B, dot(rn0B, shRes.ng) < 0.0);
    let rn1W = select(rn1B, -rn1B, dot(rn1B, shRes.ng) < 0.0);
    let rn2W = select(rn2B, -rn2B, dot(rn2B, shRes.ng) < 0.0);
    rTermOff = shadowTerminatorOffset(shRes.pt, shRes.ng, rp0W, rp1W, rp2W, rn0W, rn1W, rn2W, rw0, hitU, hitV);
  }
  let origin = shRes.pt + rTermOff + shRes.ng * shRes.hitEps;
  let originBack = shRes.pt - shRes.ng * shRes.hitEps;
  let ev = evalRestirLight(lKind, lIdx, r1.y, r1.z, origin, tShut);
  if (ev.valid == 0u) {
    restirDiBuf[outOff] = vec4<u32>(0u);
    restirDiBuf[outOff + 1u] = vec4<u32>(0u);
    return;
  }

  let hasSss = sh.subsurface > 0.0;
  let minCos = select(0.0, -0.5, hasSss);
  let cosS = dot(sh.n, ev.wi);
  if (cosS <= minCos) {
    restirDiBuf[outOff] = vec4<u32>(0u);
    restirDiBuf[outOff + 1u] = vec4<u32>(0u);
    return;
  }

  var misW: f32 = 1.0;
  if (lKind == 2u && U.extra.x > 0u) {
    let emPdfTag = loadTriAttr(lIdx).emAreaPdf;
    if (emPdfTag > 0.5) {
      let emEntryIdx = u32(round(emPdfTag)) - 1u;
      let nTree = decodeOctNormalF32(encodeOctNormalF32(sh.n));
      let areaPdf = evalEmissiveLightBvhPdf(emEntryIdx, origin, nTree, hasSss, ev.area);
      if (areaPdf > 1e-10) {
        let solidPdf = areaPdf * (ev.dist * ev.dist) / max(ev.cosL, 1e-4);
        misW = powerHeuristic(solidPdf, evalBsdfPdf(sh, shRes.v, ev.wi));
      }
    }
  }

  let effCos = select(1.0, cosS, cosS > 0.0);
  let termW = select(1.0, shadowTerminatorFactor(shRes.ng, sh.n, ev.wi), cosS > 0.0);
  let bsR = evalBsdfSplit(sh, shRes.v, ev.wi);
  let bsTotR = bsR.diff + bsR.spec;
  let specFracR = clamp(bsR.spec / max(bsTotR, vec3<f32>(1e-12)), vec3<f32>(0.0), vec3<f32>(1.0));
  var contrib = bsTotR * ev.radVal * (effCos * termW * misW * resW);
  contrib = vec3<f32>(
    select(0.0, contrib.x, contrib.x >= 0.0 && contrib.x < 1e20),
    select(0.0, contrib.y, contrib.y >= 0.0 && contrib.y < 1e20),
    select(0.0, contrib.z, contrib.z >= 0.0 && contrib.z < 1e20)
  );
  if (contrib.x + contrib.y + contrib.z <= 0.0) {
    restirDiBuf[outOff] = vec4<u32>(0u);
    restirDiBuf[outOff + 1u] = vec4<u32>(0u);
    return;
  }
  if (ev.noShadow != 0u) {
    let cDiffR = contrib * (vec3<f32>(1.0) - specFracR);
    let cSpecR = contrib * specFracR;
    restirDiBuf[outOff] = bitcast<vec4<u32>>(vec4<f32>(cDiffR, 1.0));
    restirDiBuf[outOff + 1u] = bitcast<vec4<u32>>(vec4<f32>(cSpecR, 1.0));
    return;
  }

  // Enqueue unified 1D shadow ray targeting restirDiBuf directBank (tag bit 0x80000000u)
  restirDiBuf[outOff] = vec4<u32>(0u);
  restirDiBuf[outOff + 1u] = vec4<u32>(0u);
  let shOrg = select(originBack, origin, cosS > 0.0);
  let tmax = select(select(ev.dist * 0.996, ev.dist * 0.998, lKind == 1u), 1e20, ev.dist >= 1e19);
  let pos = atomicAdd(&wfCtrl[2], 1u);
  let sBase = pos * 4u;
  wfShadowBuf[sBase] = vec4<f32>(shOrg, tmax);
  wfShadowBuf[sBase + 1u] = vec4<f32>(ev.wi, tShut);
  wfShadowBuf[sBase + 2u] = vec4<f32>(contrib, bitcast<f32>(0x80000000u | localIdx));
  wfShadowBuf[sBase + 3u] = vec4<f32>(specFracR, 0.0);
}

// === SECTION: WF_ACCUM ===
// @include WGSL_CORE_STRUCTS
// @include WGSL_WF_STEP_STRUCT

@group(0) @binding(0) var<uniform> U: Uniforms;
@group(0) @binding(1) var<storage, read_write> accumBuf: array<vec4<f32>>;
@group(0) @binding(2) var<storage, read_write> gbufStats: array<vec4<f32>>;
@group(0) @binding(3) var<storage, read_write> stateBuf: array<vec4<f32>>;
@group(0) @binding(4) var<storage, read> wfPool: array<vec4<f32>>;
@group(0) @binding(5) var<storage, read> restirDiBuf: array<vec4<u32>>;
@group(0) @binding(6) var<storage, read_write> denoiseA: array<vec4<f32>>;
@group(0) @binding(7) var srcDiffTex: texture_2d<f32>;
@group(0) @binding(8) var srcSpecTex: texture_2d<f32>;
@group(0) @binding(9) var srcCleanTex: texture_2d<f32>;
@group(0) @binding(10) var srcVolTex: texture_2d<f32>;
@group(0) @binding(11) var dstDiffTex: texture_storage_2d<rgba16float, write>;
@group(0) @binding(12) var dstSpecTex: texture_storage_2d<rgba16float, write>;
@group(0) @binding(13) var dstCleanTex: texture_storage_2d<rgba16float, write>;
@group(0) @binding(14) var dstVolTex: texture_storage_2d<rgba16float, write>;

@group(1) @binding(0) var<uniform> wfStep: WfStep;

@compute @workgroup_size(64)
fn wfAccumMain(@builtin(global_invocation_id) gid: vec3<u32>) {
  let slotIdx = gid.x;
  let tileCount = wfStep.p0.w;
  if (slotIdx >= tileCount) { return; }

  let w = U.dims.x;
  let h = U.dims.y;
  let pixelIdx = wfStep.p0.z + slotIdx;
  if (pixelIdx >= w * h) { return; }

  let sampleIdx = wfStep.p0.x;
  let C = wfStep.p1.x;
  let modeFlags = wfStep.p1.z;
  let isFinal = (modeFlags & 2u) != 0u;
  let isPrePass = (modeFlags & 8u) != 0u;
  let isPostPass = (modeFlags & 16u) != 0u;
  let isDecoupled = (modeFlags & 32u) != 0u;
  let coord = vec2<i32>(i32(pixelIdx % w), i32(pixelIdx / w));

  let prevSt = stateBuf[pixelIdx];
  if (prevSt.w >= 1.5) {
    if (isDecoupled) {
      if (!isPostPass && sampleIdx == 0u) {
        let bg = accumBuf[pixelIdx];
        textureStore(dstDiffTex, coord, vec4<f32>(0.0));
        textureStore(dstSpecTex, coord, vec4<f32>(0.0));
        textureStore(dstCleanTex, coord, vec4<f32>(bg.rgb, bg.a));
        textureStore(dstVolTex, coord, vec4<f32>(0.0, 0.0, 0.0, 1.0));
      } else {
        textureStore(dstDiffTex, coord, textureLoad(srcDiffTex, coord, 0));
        textureStore(dstSpecTex, coord, textureLoad(srcSpecTex, coord, 0));
        textureStore(dstCleanTex, coord, textureLoad(srcCleanTex, coord, 0));
        textureStore(dstVolTex, coord, textureLoad(srcVolTex, coord, 0));
      }
    }
    return;
  }

  let superStart = wfStep.p2.x;
  let superCount = max(1u, wfStep.p2.y);
  let localIdx = select(0u, pixelIdx - superStart, pixelIdx >= superStart);
  let clampVal = select(1e20, max(1.0, U.miscF.y), U.miscF.y > 0.0);

  // Pass A pre-accum: stash unclamped indirect + AOVs before super-tile ReSTIR DI shading
  if (isPrePass) {
    if (prevSt.w >= 0.5) {
      if (isDecoupled) {
        textureStore(dstDiffTex, coord, textureLoad(srcDiffTex, coord, 0));
        textureStore(dstSpecTex, coord, textureLoad(srcSpecTex, coord, 0));
        textureStore(dstCleanTex, coord, textureLoad(srcCleanTex, coord, 0));
        textureStore(dstVolTex, coord, textureLoad(srcVolTex, coord, 0));
      }
      return;
    }
    let ps1 = wfPool[4u * C + slotIdx * 4u + 1u];
    if (isDecoupled) {
      let prevD = select(textureLoad(srcDiffTex, coord, 0), vec4<f32>(0.0), sampleIdx == 0u);
      let prevS = select(textureLoad(srcSpecTex, coord, 0), vec4<f32>(0.0), sampleIdx == 0u);
      let prevCl = select(textureLoad(srcCleanTex, coord, 0), vec4<f32>(0.0), sampleIdx == 0u);
      let prevV = select(textureLoad(srcVolTex, coord, 0), vec4<f32>(0.0), sampleIdx == 0u);
      let svBase = wfStep.p2.w + slotIdx * 5u;
      let sv0 = bitcast<vec4<f32>>(restirDiBuf[svBase]);
      let sv1 = bitcast<vec4<f32>>(restirDiBuf[svBase + 1u]);
      let sv2 = bitcast<vec4<f32>>(restirDiBuf[svBase + 2u]);
      let ps3Flags = bitcast<u32>(wfPool[4u * C + slotIdx * 4u + 3u].z);
      let lobe = (ps3Flags >> 12u) & 3u;
      var sDiff = sv0.rgb + select(vec3<f32>(0.0), ps1.rgb, lobe == 1u);
      var sSpec = sv1.rgb + select(vec3<f32>(0.0), ps1.rgb, lobe == 2u);
      var sClean = sv2.rgb + select(vec3<f32>(0.0), ps1.rgb, lobe == 3u || lobe == 0u);
      let totS = sDiff + sSpec + sClean;
      let maxS = max(totS.x, max(totS.y, totS.z));
      if (maxS > clampVal) {
        let sc = clampVal / maxS;
        sDiff *= sc;
        sSpec *= sc;
        sClean *= sc;
      }
      let effTs = max(sv0.w, 0.0);
      let isSkyTs = effTs >= 499.0;
      let hasTs = select(select(0.0, 1.0, effTs > 0.0), 0.0009765625, isSkyTs);
      let addTs = select(effTs, 0.5, isSkyTs);
      let vPacked = wfPool[8u * C + slotIdx * 4u + 3u].zw;
      let v01 = unpack2x16float(bitcast<u32>(vPacked.x));
      let v23 = unpack2x16float(bitcast<u32>(vPacked.y));
      let lVol = max(vec3<f32>(v01.x, v01.y, v23.x), vec3<f32>(0.0));
      let tVol = clamp(v23.y, 0.0, 1.0);
      textureStore(dstDiffTex, coord, vec4<f32>(prevD.rgb + sDiff, prevD.a + hasTs));
      textureStore(dstSpecTex, coord, vec4<f32>(prevS.rgb + sSpec, prevS.a + addTs));
      textureStore(dstCleanTex, coord, vec4<f32>(prevCl.rgb + sClean, prevCl.a + clamp(sv2.w, 0.0, 1.0)));
      textureStore(dstVolTex, coord, vec4<f32>(prevV.rgb + lVol, prevV.a + tVol));
      denoiseA[pixelIdx] = vec4<f32>(tVol * (sDiff + sSpec + sClean) + lVol, clamp(sv2.w, 0.0, 1.0));
    } else {
      denoiseA[pixelIdx] = ps1;
    }
    let aBase = 8u * C + slotIdx * 4u;
    let a1 = wfPool[aBase + 1u];
    let a2 = wfPool[aBase + 2u];
    if ((a1.w > 0.5) && (a2.w >= -0.5)) {
      let pgSt = gbufStats[pixelIdx];
      let a3 = wfPool[aBase + 3u];
      gbufStats[pixelIdx] = vec4<f32>(pgSt.x, pgSt.y, pgSt.z + 1.0, pgSt.w + a3.x);
    }
    return;
  }

  let totalSpp = max(1u, U.dims.z);
  let adaptThresh = U.prevRight.w;
  let useAdaptive = adaptThresh > 0.0 && totalSpp >= 8u;
  let minSpp = min(max(12u, totalSpp / 4u), totalSpp);

  let prevAcc = accumBuf[pixelIdx];
  var accRad = prevAcc.rgb;
  var accAlpha = prevAcc.a;
  let pgSt = gbufStats[pixelIdx];
  var lumSum = pgSt.x;
  var lumSqSum = pgSt.y;
  var hitCount = pgSt.z;
  var accRough = pgSt.w;
  var evenLum = prevSt.x;
  var oddLum = prevSt.y;
  var actualSpp = u32(round(prevSt.z));
  var convergedFlag = prevSt.w;

  var curD = vec4<f32>(0.0);
  var curS = vec4<f32>(0.0);
  var curCl = vec4<f32>(0.0);
  var curV = vec4<f32>(0.0);
  if (isDecoupled && (isPostPass || sampleIdx > 0u)) {
    curD = textureLoad(srcDiffTex, coord, 0);
    curS = textureLoad(srcSpecTex, coord, 0);
    curCl = textureLoad(srcCleanTex, coord, 0);
    curV = textureLoad(srcVolTex, coord, 0);
  }

  if (convergedFlag < 0.5) {
    actualSpp = sampleIdx + 1u;
    let ps1 = select(wfPool[4u * C + slotIdx * 4u + 1u], denoiseA[pixelIdx], isPostPass);
    var rad = ps1.rgb;
    var directDiff = vec3<f32>(0.0);
    var directSpec = vec3<f32>(0.0);
    if (((U.chunk.w & 1u) != 0u || isPostPass) && localIdx < superCount) {
      let dirBank = select((U.chunk.w >> 1u) & 1u, wfStep.p2.z & 1u, isPostPass);
      let dOff = (4u + dirBank * 2u) * superCount + localIdx * 2u;
      directDiff = bitcast<vec4<f32>>(restirDiBuf[dOff]).rgb;
      directSpec = bitcast<vec4<f32>>(restirDiBuf[dOff + 1u]).rgb;
      let postTVol = select(1.0, clamp(curV.a / f32(max(1u, sampleIdx + 1u)), 0.0, 1.0), isDecoupled && isPostPass);
      rad = rad + postTVol * (directDiff + directSpec);
    }

    var alpha = ps1.a;
    if (isDecoupled) {
      if (isPostPass) {
        let totD = directDiff + directSpec;
        let maxD = max(totD.x, max(totD.y, totD.z));
        if (maxD > clampVal) {
          let scD = clampVal / maxD;
          directDiff *= scD;
          directSpec *= scD;
        }
        curD = vec4<f32>(curD.rgb + directDiff, curD.a);
        curS = vec4<f32>(curS.rgb + directSpec, curS.a);
      } else {
        let svBase = wfStep.p2.w + slotIdx * 5u;
        let sv0 = bitcast<vec4<f32>>(restirDiBuf[svBase]);
        let sv1 = bitcast<vec4<f32>>(restirDiBuf[svBase + 1u]);
        let sv2 = bitcast<vec4<f32>>(restirDiBuf[svBase + 2u]);
        let ps3Flags = bitcast<u32>(wfPool[4u * C + slotIdx * 4u + 3u].z);
        let lobe = (ps3Flags >> 12u) & 3u;
        var sDiff = sv0.rgb + directDiff + select(vec3<f32>(0.0), ps1.rgb, lobe == 1u);
        var sSpec = sv1.rgb + directSpec + select(vec3<f32>(0.0), ps1.rgb, lobe == 2u);
        var sClean = sv2.rgb + select(vec3<f32>(0.0), ps1.rgb, lobe == 3u || lobe == 0u);
        let totS = sDiff + sSpec + sClean;
        let maxS = max(totS.x, max(totS.y, totS.z));
        if (maxS > clampVal) {
          let sc = clampVal / maxS;
          sDiff *= sc;
          sSpec *= sc;
          sClean *= sc;
        }
        let effTs = max(sv0.w, 0.0);
        let isSkyTs = effTs >= 499.0;
        let hasTs = select(select(0.0, 1.0, effTs > 0.0), 0.0009765625, isSkyTs);
        let addTs = select(effTs, 0.5, isSkyTs);
        let vPacked = wfPool[8u * C + slotIdx * 4u + 3u].zw;
        let v01 = unpack2x16float(bitcast<u32>(vPacked.x));
        let v23 = unpack2x16float(bitcast<u32>(vPacked.y));
        let lVol = max(vec3<f32>(v01.x, v01.y, v23.x), vec3<f32>(0.0));
        let tVol = clamp(v23.y, 0.0, 1.0);
        curD = vec4<f32>(curD.rgb + sDiff, curD.a + hasTs);
        curS = vec4<f32>(curS.rgb + sSpec, curS.a + addTs);
        curCl = vec4<f32>(curCl.rgb + sClean, curCl.a + clamp(sv2.w, 0.0, 1.0));
        curV = vec4<f32>(curV.rgb + lVol, curV.a + tVol);
        rad = tVol * (sDiff + sSpec + sClean) + lVol;
        alpha = clamp(sv2.w, 0.0, 1.0);
      }
    }

    let maxC = max(rad.x, max(rad.y, rad.z));
    if (maxC > clampVal) { rad = rad * (clampVal / maxC); }
    accRad = accRad + rad;
    accAlpha += alpha;

    if (!isPostPass) {
      let aBase = 8u * C + slotIdx * 4u;
      let a1 = wfPool[aBase + 1u];
      let a2 = wfPool[aBase + 2u];
      if ((a1.w > 0.5) && (a2.w >= -0.5)) {
        let a3 = wfPool[aBase + 3u];
        accRough += a3.x;
        hitCount += 1.0;
      }
    }

    let lum = dot(rad, vec3<f32>(0.2126, 0.7152, 0.0722));
    lumSum += lum;
    lumSqSum += lum * lum;
    if ((sampleIdx & 1u) == 0u) { evenLum += lum; } else { oddLum += lum; }

    if (useAdaptive && actualSpp >= minSpp && (actualSpp & 3u) == 0u) {
      let halfN = f32(actualSpp >> 1u);
      let eMean = evenLum / halfN;
      let oMean = oddLum / halfN;
      let err = abs(eMean - oMean) / max(eMean + oMean, 0.08);
      if (err < adaptThresh) {
        convergedFlag = 1.0;
      }
    }
  }

  if (!isFinal) {
    if (isDecoupled) {
      textureStore(dstDiffTex, coord, curD);
      textureStore(dstSpecTex, coord, curS);
      textureStore(dstCleanTex, coord, curCl);
      textureStore(dstVolTex, coord, curV);
    }
    accumBuf[pixelIdx] = vec4<f32>(accRad, accAlpha);
    gbufStats[pixelIdx] = vec4<f32>(lumSum, lumSqSum, hitCount, accRough);
    stateBuf[pixelIdx] = vec4<f32>(evenLum, oddLum, f32(actualSpp), convergedFlag);
    return;
  }

  let invS = 1.0 / f32(max(1u, actualSpp));
  if (isDecoupled) {
    let tsCnt = max(curD.a, 1e-4);
    let finalTs = select(0.0, min(curS.a / tsCnt, 500.0), curD.a > 1e-5);
    textureStore(dstDiffTex, coord, vec4<f32>(curD.rgb * invS, 1.0));
    textureStore(dstSpecTex, coord, vec4<f32>(curS.rgb * invS, finalTs));
    textureStore(dstCleanTex, coord, vec4<f32>(curCl.rgb * invS, clamp(curCl.a * invS, 0.0, 1.0)));
    textureStore(dstVolTex, coord, vec4<f32>(curV.rgb * invS, clamp(curV.a * invS, 0.0, 1.0)));
  }
  accumBuf[pixelIdx] = vec4<f32>(accRad * invS, accAlpha * invS);
  if (hitCount > 0.5) {
    let invH = 1.0 / hitCount;
    gbufStats[pixelIdx] = vec4<f32>(lumSum * invS, lumSqSum * invS, 1.0, accRough * invH);
  } else {
    gbufStats[pixelIdx] = vec4<f32>(lumSum * invS, lumSqSum * invS, 0.0, 1.0);
  }
  stateBuf[pixelIdx] = vec4<f32>(evenLum, oddLum, f32(actualSpp), 2.0);
}

// === SECTION: WF_ACCUM_GBUF ===
// @include WGSL_CORE_STRUCTS
// @include WGSL_WF_STEP_STRUCT
// @include WGSL_AOV_PACK_LIB

@group(0) @binding(0) var<uniform> U: Uniforms;
@group(0) @binding(1) var<storage, read> gbufStats: array<vec4<f32>>;
@group(0) @binding(2) var<storage, read> stateBuf: array<vec4<f32>>;
@group(0) @binding(3) var<storage, read> wfPool: array<vec4<f32>>;
@group(0) @binding(4) var<storage, read> restirDiBuf: array<vec4<u32>>;
@group(0) @binding(5) var srcGbuf0Tex: texture_2d<f32>;
@group(0) @binding(6) var srcGbuf1Tex: texture_2d<f32>;
@group(0) @binding(7) var srcGbuf2Tex: texture_2d<f32>;
@group(0) @binding(8) var srcSpecAlbTex: texture_2d<f32>;
@group(0) @binding(9) var dstGbuf0Tex: texture_storage_2d<rgba16float, write>;
@group(0) @binding(10) var dstGbuf1Tex: texture_storage_2d<rgba16float, write>;
@group(0) @binding(11) var dstGbuf2Tex: texture_storage_2d<rgba32float, write>;
@group(0) @binding(12) var dstSpecAlbTex: texture_storage_2d<rgba16float, write>;

@group(1) @binding(0) var<uniform> wfStep: WfStep;

@compute @workgroup_size(64)
fn wfAccumGbufMain(@builtin(global_invocation_id) gid: vec3<u32>) {
  let slotIdx = gid.x;
  let tileCount = wfStep.p0.w;
  if (slotIdx >= tileCount) { return; }

  let w = U.dims.x;
  let h = U.dims.y;
  let pixelIdx = wfStep.p0.z + slotIdx;
  if (pixelIdx >= w * h) { return; }

  let sampleIdx = wfStep.p0.x;
  let C = wfStep.p1.x;
  let coord = vec2<i32>(i32(pixelIdx % w), i32(pixelIdx / w));
  let prevSt = stateBuf[pixelIdx];

  if (prevSt.w >= 1.5) {
    if (sampleIdx == 0u) {
      textureStore(dstGbuf0Tex, coord, vec4<f32>(0.0, 0.0, 0.0, 0.0));
      textureStore(dstGbuf1Tex, coord, vec4<f32>(0.0, 0.0, 0.0, -1.0));
      textureStore(dstGbuf2Tex, coord, vec4<f32>(0.0, 0.0, 0.0, -1.0));
      textureStore(dstSpecAlbTex, coord, vec4<f32>(0.0, 0.0, 0.0, 0.0));
    } else {
      textureStore(dstGbuf0Tex, coord, textureLoad(srcGbuf0Tex, coord, 0));
      textureStore(dstGbuf1Tex, coord, textureLoad(srcGbuf1Tex, coord, 0));
      textureStore(dstGbuf2Tex, coord, textureLoad(srcGbuf2Tex, coord, 0));
      textureStore(dstSpecAlbTex, coord, textureLoad(srcSpecAlbTex, coord, 0));
    }
    return;
  }

  if (prevSt.w >= 0.5) {
    textureStore(dstGbuf0Tex, coord, textureLoad(srcGbuf0Tex, coord, 0));
    textureStore(dstGbuf1Tex, coord, textureLoad(srcGbuf1Tex, coord, 0));
    textureStore(dstGbuf2Tex, coord, textureLoad(srcGbuf2Tex, coord, 0));
    textureStore(dstSpecAlbTex, coord, textureLoad(srcSpecAlbTex, coord, 0));
    return;
  }

  let aBase = 8u * C + slotIdx * 4u;
  let a1 = wfPool[aBase + 1u];
  let a2 = wfPool[aBase + 2u];
  let hasSurf = (a1.w > 0.5) && (a2.w >= -0.5);
  let prevHitCount = select(gbufStats[pixelIdx].z, 0.0, sampleIdx == 0u);

  if (!hasSurf) {
    if (prevHitCount > 0.5 && sampleIdx > 0u) {
      textureStore(dstGbuf0Tex, coord, textureLoad(srcGbuf0Tex, coord, 0));
      textureStore(dstGbuf1Tex, coord, textureLoad(srcGbuf1Tex, coord, 0));
      textureStore(dstGbuf2Tex, coord, textureLoad(srcGbuf2Tex, coord, 0));
      textureStore(dstSpecAlbTex, coord, textureLoad(srcSpecAlbTex, coord, 0));
    } else {
      let skyMat = select(-1.0, -3.0, a2.w < -2.5);
      textureStore(dstGbuf0Tex, coord, vec4<f32>(0.0, 0.0, 0.0, 0.0));
      textureStore(dstGbuf1Tex, coord, vec4<f32>(0.0, 0.0, 0.0, -1.0));
      textureStore(dstGbuf2Tex, coord, vec4<f32>(0.0, 0.0, 0.0, skyMat));
      textureStore(dstSpecAlbTex, coord, vec4<f32>(0.0, 0.0, 0.0, 0.0));
    }
    return;
  }

  let a0 = wfPool[aBase];
  let a3 = wfPool[aBase + 3u];
  let isDecoupled = (wfStep.p1.z & 32u) != 0u;
  var curDiffAlb = clamp(a0.rgb, vec3<f32>(0.0), vec3<f32>(1.0));
  var curSpecAlb = vec3<f32>(0.04);
  var curCc: f32 = 0.0;
  if (isDecoupled) {
    let svBase = wfStep.p2.w + slotIdx * 5u;
    let sv1 = bitcast<vec4<f32>>(restirDiBuf[svBase + 1u]);
    let sv4 = restirDiBuf[svBase + 4u];
    let p01 = unpack2x16float(sv4.x);
    let p23 = unpack2x16float(sv4.y);
    let p45 = unpack2x16float(sv4.z);
    curDiffAlb = clamp(vec3<f32>(p01.x, p01.y, p23.x), vec3<f32>(0.0), vec3<f32>(1.0));
    curSpecAlb = clamp(vec3<f32>(p23.y, p45.x, p45.y), vec3<f32>(0.0), vec3<f32>(1.0));
    curCc = clamp(sv1.w, 0.0, 1.0);
  }
  let curZ = max(a0.w, 0.05);
  let curN = unpackAovNormal(a1);
  let curRough = clamp(a3.x, 0.04, 1.0);
  let curPt = a2.xyz;
  let curMatId = a2.w;

  if (prevHitCount < 0.5 || sampleIdx == 0u) {
    textureStore(dstGbuf0Tex, coord, vec4<f32>(curDiffAlb, curZ));
    textureStore(dstGbuf1Tex, coord, vec4<f32>(curN, curRough));
    textureStore(dstGbuf2Tex, coord, vec4<f32>(curPt, curMatId));
    textureStore(dstSpecAlbTex, coord, vec4<f32>(curSpecAlb, curCc));
    return;
  }

  let sg0 = textureLoad(srcGbuf0Tex, coord, 0);
  let sg1 = textureLoad(srcGbuf1Tex, coord, 0);
  let sg2 = textureLoad(srcGbuf2Tex, coord, 0);
  let ssa = textureLoad(srcSpecAlbTex, coord, 0);
  // Multiple materials in a pixel: retain the sampled coverage instead
  // of demodulating their combined radiance by the first material.
  if (isDecoupled && (sg2.w == -4.0 || (sg2.w >= 0.0 && abs(curMatId - sg2.w) >= 0.5))) {
    textureStore(dstGbuf0Tex, coord, sg0);
    textureStore(dstGbuf1Tex, coord, sg1);
    textureStore(dstGbuf2Tex, coord, vec4<f32>(sg2.xyz, -4.0));
    textureStore(dstSpecAlbTex, coord, ssa);
    return;
  }
  if (sg1.w < 0.0 || sg2.w < -0.5) {
    textureStore(dstGbuf0Tex, coord, vec4<f32>(curDiffAlb, curZ));
    textureStore(dstGbuf1Tex, coord, vec4<f32>(curN, curRough));
    textureStore(dstGbuf2Tex, coord, vec4<f32>(curPt, curMatId));
    textureStore(dstSpecAlbTex, coord, vec4<f32>(curSpecAlb, curCc));
    return;
  }
  if (abs(curMatId - sg2.w) >= 0.5) {
    textureStore(dstGbuf0Tex, coord, sg0);
    textureStore(dstGbuf1Tex, coord, sg1);
    textureStore(dstGbuf2Tex, coord, sg2);
    textureStore(dstSpecAlbTex, coord, ssa);
    return;
  }

  let wNew = 1.0 / (prevHitCount + 1.0);
  let nMix = mix(sg1.xyz, curN, wNew);
  let nLen = length(nMix);
  let nOut = select(curN, nMix / nLen, nLen > 1e-5);
  textureStore(dstGbuf0Tex, coord, vec4<f32>(mix(sg0.rgb, curDiffAlb, wNew), mix(sg0.w, curZ, wNew)));
  textureStore(dstGbuf1Tex, coord, vec4<f32>(nOut, mix(sg1.w, curRough, wNew)));
  textureStore(dstGbuf2Tex, coord, vec4<f32>(mix(sg2.xyz, curPt, wNew), curMatId));
  textureStore(dstSpecAlbTex, coord, vec4<f32>(mix(ssa.rgb, curSpecAlb, wNew), mix(ssa.w, curCc, wNew)));
}

// === SECTION: WF_ACCUM_MOTION ===
// @include WGSL_CORE_STRUCTS
// @include WGSL_WF_STEP_STRUCT
// @include WGSL_AOV_PACK_LIB

@group(0) @binding(0) var<uniform> U: Uniforms;
@group(0) @binding(1) var<storage, read> gbufStats: array<vec4<f32>>;
@group(0) @binding(2) var<storage, read> stateBuf: array<vec4<f32>>;
@group(0) @binding(3) var<storage, read> wfPool: array<vec4<f32>>;
@group(0) @binding(4) var srcMotionTex: texture_2d<f32>;
@group(0) @binding(5) var dstMotionTex: texture_storage_2d<rgba16float, write>;
@group(0) @binding(6) var srcGbuf2Tex: texture_2d<f32>;

@group(1) @binding(0) var<uniform> wfStep: WfStep;

@compute @workgroup_size(64)
fn wfAccumMotionMain(@builtin(global_invocation_id) gid: vec3<u32>) {
  let slotIdx = gid.x;
  let tileCount = wfStep.p0.w;
  if (slotIdx >= tileCount) { return; }

  let w = U.dims.x;
  let h = U.dims.y;
  let pixelIdx = wfStep.p0.z + slotIdx;
  if (pixelIdx >= w * h) { return; }

  let sampleIdx = wfStep.p0.x;
  let C = wfStep.p1.x;
  let coord = vec2<i32>(i32(pixelIdx % w), i32(pixelIdx / w));
  let prevSt = stateBuf[pixelIdx];

  if (prevSt.w >= 1.5) {
    if (sampleIdx == 0u) {
      textureStore(dstMotionTex, coord, vec4<f32>(0.0));
    } else {
      textureStore(dstMotionTex, coord, textureLoad(srcMotionTex, coord, 0));
    }
    return;
  }

  if (prevSt.w >= 0.5) {
    textureStore(dstMotionTex, coord, textureLoad(srcMotionTex, coord, 0));
    return;
  }

  let aBase = 8u * C + slotIdx * 4u;
  let a1 = wfPool[aBase + 1u];
  let a2 = wfPool[aBase + 2u];
  let hasSurf = (a1.w > 0.5) && (a2.w >= -0.5);
  let prevHitCount = select(gbufStats[pixelIdx].z, 0.0, sampleIdx == 0u);

  if (!hasSurf) {
    if (prevHitCount > 0.5 && sampleIdx > 0u) {
      textureStore(dstMotionTex, coord, textureLoad(srcMotionTex, coord, 0));
    } else {
      textureStore(dstMotionTex, coord, vec4<f32>(0.0));
    }
    return;
  }

  let curDelta = unpackAovMotion(a1);
  if (prevHitCount < 0.5 || sampleIdx == 0u) {
    textureStore(dstMotionTex, coord, vec4<f32>(curDelta, 1.0));
    return;
  }

  let sg2 = textureLoad(srcGbuf2Tex, coord, 0);
  let prevM = textureLoad(srcMotionTex, coord, 0);
  if (sg2.w < -0.5) {
    textureStore(dstMotionTex, coord, vec4<f32>(curDelta, 1.0));
    return;
  }
  if (abs(a2.w - sg2.w) >= 0.5) {
    textureStore(dstMotionTex, coord, prevM);
    return;
  }
  let wNew = 1.0 / (prevHitCount + 1.0);
  textureStore(dstMotionTex, coord, vec4<f32>(mix(prevM.xyz, curDelta, wNew), 1.0));
}

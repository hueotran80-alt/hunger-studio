/**
 * Regression suite for Round 3 Deep Audit fixes & measured optimizations:
 * - ShaderGraph Bump->BaseColor GLSL ordering, alpha transparency, hook chaining, >64 reg guard, Perlin hash parity
 * - agent.material.set ShaderGraph & lease preservation; AgentTx texture/material disposal on clearHistory
 * - GLB distinct ShaderGraph dedup, ImageTexture CPU bake, GLTFExporter texCoord/center/DataTexture fixes
 * - alphaTest MASK deterministic cutout in Rust WASM + packSceneForRust row[31] + instanced material dedup
 * - GPU PathTracer ShaderGraph baking & Rust CPU ShaderGraph JSON retention
 * - ProceduralTextureClient cache key normalization, per-caller AbortSignal coalescing, 1024^2 ashlar_stone perf
 * - calibratePBR emissive exemption, Flat->Smooth normal averaging, applyProceduralPBR UV undo, Fast VRAM release, env VRAM budget
 */
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import * as THREE from 'three';

import {
  OP,
  ShaderGraph,
  analyzeShaderProgramFlags,
  evaluateShaderBytecodeCPU,
  setShaderGraphForMaterial,
  getShaderGraphForMaterial,
  bakeShaderGraphTextures,
} from '../js/core/shader-graph.js';
import { packShaderVmTexture, WGSL_SHADER_VM_LIB } from '../js/render/webgpu-shader-vm.js';
import {
  compileShaderGraphToGLSL,
  applyShaderGraphToMaterial,
  clearShaderGraphFromMaterial,
  updateShaderGraphUniforms,
} from '../js/core/shader-compiler-three.js';
import { SceneManager } from '../js/core/scene-manager.js';
import { createAgent } from '../js/agent/agent-api.js';
import { textureLeaseRegistry } from '../js/render/texture-lease-registry.js';
import { packSceneForRust, packSceneGeometryForRefit, packSceneToRustAbi, resolveSubsurfaceMaterialParams, resolveSceneVolumeParams, MAT_STRIDE } from '../js/render/scene-abi-adapter.js';
import { bakeShaderProgsForWebGPU, buildTextureAtlas, generateMipChainRGBA8, buildTieredTextureArrays, selectRequiredGpuLimits, WebGPUPathTracer, computeRestirTemporalContentSig, computeSvgfDemodAlbedo, computeSvgfPassSchedule, UPSCALE_PRESETS, resolveUpscaleConfig, halton1D, halton2D, applyCameraSubpixelJitter, chiangSssSingleScatterAlbedo, evalShadowTerminatorFactor, evalShadowTerminatorOffset, evalHenyeyGreensteinPhase, evalVolumeDensityAtPoint, packVolumeUniforms } from '../js/render/webgpu-pathtracer.js';
import { loadMipmapComputeWgsl, dispatchMipmapCompute } from '../js/render/mipmap-compute.js';
import { VideoExportManager, VIDEO_BUDGET } from '../js/render/video-export.js';
import { computeScaledResolution } from '../js/ui/video-render-dialog.js';
import { UPSCALE_WGSL, UPSCALE_BLIT_WGSL } from '../js/render/webgpu-upscaler.js';
import {
  WAVEFRONT_WGSL_SHADERS,
  MAX_WAVE_PATHS,
  WF_POOL_VEC4_PER_SLOT,
  WF_SHADOW_VEC4_PER_RAY,
  WF_CTRL_BYTES,
  computeWaveTileCap,
} from '../js/render/webgpu-wavefront.js';
import {
  shouldEnableRestirDi,
  combinePairwiseMisCpu,
  computeRestirSuperTilePlan,
  RESTIR_DI_BUF_BYTES_PER_PIXEL,
  RESTIR_DI_WGSL_SHADERS,
} from '../js/render/webgpu-restir-di.js';
import {
  WavefrontScheduler,
  planInitialBatch,
  computeNextBatchSize,
  DEFAULT_TARGET_SUBMIT_MS,
  MAX_SUBMIT_MS,
} from '../js/render/wf-scheduler.js';
import {
  SHARC_WGSL_SHADERS,
  SHARC_DEFAULT_CAPACITY,
  SHARC_SPARSE_STEP,
  shouldEnableSharcGi,
  computeSharcVoxelParams,
  computeSharcSparseOffset,
  quantizeSharcNormalCpu,
  packHalfPairCpu,
  unpackHalfPairCpu,
} from '../js/render/sharc-cache.js';
import { renderRust, RenderKernel, computePackedContentKey } from '../js/render/rust-render-bridge.js';

const _stage2Kernel = await RenderKernel.create();
const CWBVH_NODE_U32 = 20;
const CWBVH_NODE_BYTES = 80;
function decodeCwbvhChildAabb(nodesU32, nodeIdx, slot) {
  const nb = nodeIdx * CWBVH_NODE_U32;
  const f32 = new Float32Array(nodesU32.buffer, nodesU32.byteOffset, nodesU32.length);
  const px = f32[nb], py = f32[nb + 1], pz = f32[nb + 2];
  const ePack = nodesU32[nb + 3];
  const ex = ePack & 0xFF, ey = (ePack >>> 8) & 0xFF, ez = (ePack >>> 16) & 0xFF;
  const expScale = (eb) => (eb === 0 ? Math.pow(2, -127) : (() => {
    const dv = new DataView(new ArrayBuffer(4));
    dv.setUint32(0, (eb & 0xFF) << 23, true);
    return dv.getFloat32(0, true);
  })());
  const sx = expScale(ex), sy = expScale(ey), sz = expScale(ez);
  const b = slot < 4 ? 0 : 1;
  const sh = (slot & 3) * 8;
  const qlx = (nodesU32[nb + 8 + b] >>> sh) & 0xFF;
  const qly = (nodesU32[nb + 10 + b] >>> sh) & 0xFF;
  const qlz = (nodesU32[nb + 12 + b] >>> sh) & 0xFF;
  const qhx = (nodesU32[nb + 14 + b] >>> sh) & 0xFF;
  const qhy = (nodesU32[nb + 16 + b] >>> sh) & 0xFF;
  const qhz = (nodesU32[nb + 18 + b] >>> sh) & 0xFF;
  return [
    Math.fround(px + qlx * sx), Math.fround(py + qly * sy), Math.fround(pz + qlz * sz),
    Math.fround(px + qhx * sx), Math.fround(py + qhy * sy), Math.fround(pz + qhz * sz),
  ];
}
function evalLightNodeImportanceCpu(dataF32, nodeTexel, pt, n, hasSss = false) {
  const b = nodeTexel * 4, energy = dataF32[b + 3];
  if (!(energy > 0)) return 0;
  const minX = dataF32[b], minY = dataF32[b + 1], minZ = dataF32[b + 2];
  const maxX = dataF32[b + 4], maxY = dataF32[b + 5], maxZ = dataF32[b + 6];
  const cosThetaO = dataF32[b + 7], ax = dataF32[b + 8], ay = dataF32[b + 9], az = dataF32[b + 10];
  const cosThetaE = dataF32[b + 11], sinThetaO = dataF32[b + 14];
  const cx = (minX + maxX) * 0.5, cy = (minY + maxY) * 0.5, cz = (minZ + maxZ) * 0.5;
  const hx = (maxX - minX) * 0.5, hy = (maxY - minY) * 0.5, hz = (maxZ - minZ) * 0.5;
  const bRad = Math.hypot(hx, hy, hz) + 1e-4;
  const tx = cx - pt[0], ty = cy - pt[1], tz = cz - pt[2];
  const dist = Math.hypot(tx, ty, tz);
  const dEff = Math.max(dist - bRad, Math.max(0.5 * bRad, 0.1));
  let fSurf = 1.0, fEmit = 1.0;
  if (dist > bRad * 1.001) {
    const invD = 1 / dist, dx = tx * invD, dy = ty * invD, dz = tz * invD;
    const sinRaw = Math.max(0, Math.min(1, bRad * invD));
    const cosRaw = Math.sqrt(Math.max(0, 1 - sinRaw * sinRaw));
    const sinThetaU = Math.min(1, sinRaw + 0.005 * cosRaw);
    const cosThetaU = Math.sqrt(Math.max(0, 1 - sinThetaU * sinThetaU));
    if (!hasSss) {
      const cosThetaI = Math.max(-1, Math.min(1, dx * n[0] + dy * n[1] + dz * n[2]));
      const sinThetaI = Math.sqrt(Math.max(0, 1 - cosThetaI * cosThetaI));
      const cosPrime = cosThetaI >= cosThetaU ? 1.0 : (cosThetaI * cosThetaU + sinThetaI * sinThetaU);
      fSurf = Math.max(cosPrime, 0.0);
    }
    if (cosThetaE >= -0.999) {
      const cosTheta = Math.max(-1, Math.min(1, -(ax * dx + ay * dy + az * dz)));
      const sinTheta = Math.sqrt(Math.max(0, 1 - cosTheta * cosTheta));
      const c1 = cosTheta >= cosThetaO ? 1.0 : (cosTheta * cosThetaO + sinTheta * sinThetaO);
      const s1 = cosTheta >= cosThetaO ? 0.0 : Math.max(sinTheta * cosThetaO - cosTheta * sinThetaO, 0.0);
      const cosPrime = c1 >= cosThetaU ? 1.0 : (c1 * cosThetaU + s1 * sinThetaU);
      fEmit = cosPrime <= cosThetaE ? 0.0 : Math.max(cosPrime, 0.05);
    }
  }
  return (energy * fSurf * fEmit) / (dEff * dEff);
}
function sampleLightBvhTreeCpu(dataF32, rootTexel, pt, n, hasSss, uIn) {
  if (!(rootTexel >= 1.5)) return { idx: 0, pmf: 1, valid: false };
  let nodeIdx = 0, pmf = 1.0, u = Math.max(0, Math.min(0.9999999, uIn));
  for (let step = 0; step < 32; step++) {
    const b = (rootTexel + nodeIdx * 4) * 4;
    const dataIdx = Math.round(dataF32[b + 12]), leafCount = Math.round(dataF32[b + 13]);
    if (leafCount > 0) {
      if (leafCount === 1) return { idx: dataIdx, pmf, valid: pmf > 0 };
      for (let k = 0; k < leafCount; k++) {
        const lb = (dataIdx + k) * 4;
        if (u <= dataF32[lb + 1] || k + 1 === leafCount) {
          const finalPmf = pmf * dataF32[lb + 2];
          return { idx: Math.round(dataF32[lb]), pmf: finalPmf, valid: finalPmf > 0 };
        }
      }
      return { idx: 0, pmf: 1, valid: false };
    }
    const leftIdx = nodeIdx + 1, rightIdx = dataIdx;
    const leftT = rootTexel + leftIdx * 4, rightT = rootTexel + rightIdx * 4;
    const impL = evalLightNodeImportanceCpu(dataF32, leftT, pt, n, hasSss);
    const impR = evalLightNodeImportanceCpu(dataF32, rightT, pt, n, hasSss);
    const impSum = impL + impR, eL = dataF32[leftT * 4 + 3], eR = dataF32[rightT * 4 + 3];
    const pLeft = impSum > 1e-20 ? impL / impSum : (eL + eR > 1e-20 ? eL / (eL + eR) : 0.5);
    if (pLeft > 0 && (u < pLeft || pLeft >= 1.0)) {
      pmf *= pLeft; u = Math.max(0, Math.min(0.9999999, u / pLeft)); nodeIdx = leftIdx;
    } else {
      const pR = Math.max(1.0 - pLeft, 1e-20);
      pmf *= pR; u = Math.max(0, Math.min(0.9999999, (u - pLeft) / pR)); nodeIdx = rightIdx;
    }
  }
  return { idx: 0, pmf: 1, valid: false };
}
function sampleAnalyticLightBvhCpu(dataF32, pt, n, hasSss, uIn) {
  const analyticRoot = Math.round(dataF32[0]), analyticLocalCount = Math.round(dataF32[1]);
  const distantOff = Math.round(dataF32[2]), distantCount = Math.round(dataF32[3]), distantTotalIrrad = dataF32[6];
  const hasLocal = analyticRoot >= 2 && analyticLocalCount > 0;
  const hasDistant = distantOff >= 2 && distantCount > 0 && distantTotalIrrad > 0;
  if (!hasLocal && !hasDistant) return { idx: 0, pmf: 1, valid: false };
  let u = Math.max(0, Math.min(0.9999999, uIn)), domainProb = 1.0, pickDistant = !hasLocal;
  if (hasLocal && hasDistant) {
    const impLocal = evalLightNodeImportanceCpu(dataF32, analyticRoot, pt, n, hasSss);
    const impDistant = 4 * Math.PI * distantTotalIrrad;
    const pDistant = impLocal > 0 ? Math.max(0.02, Math.min(0.98, impDistant / (impDistant + impLocal))) : 1.0;
    if (u < pDistant) { pickDistant = true; domainProb = pDistant; u = Math.max(0, Math.min(0.9999999, u / pDistant)); }
    else { pickDistant = false; domainProb = Math.max(1.0 - pDistant, 1e-20); u = Math.max(0, Math.min(0.9999999, (u - pDistant) / domainProb)); }
  }
  if (pickDistant) {
    for (let i = 0; i < distantCount; i++) {
      const b = (distantOff + i) * 4;
      if (u <= dataF32[b + 1] || i + 1 === distantCount) {
        return { idx: Math.round(dataF32[b]), pmf: domainProb * dataF32[b + 2], valid: domainProb * dataF32[b + 2] > 0 };
      }
    }
    return { idx: 0, pmf: 1, valid: false };
  }
  const res = sampleLightBvhTreeCpu(dataF32, analyticRoot, pt, n, hasSss, u);
  return res.valid ? { idx: res.idx, pmf: res.pmf * domainProb, valid: true } : res;
}
function evalEmissiveLightBvhPdfCpu(dataF32, entryIdx, pt, n, hasSss, area) {
  const emissiveRootTexel = Math.round(dataF32[4]), entryOffTexel = Math.round(dataF32[5]);
  if (!(emissiveRootTexel >= 1.5) || !(entryOffTexel >= 1.5)) return 0;
  const eb = (entryOffTexel + entryIdx) * 4;
  const trail = (Math.round(dataF32[eb]) & 0xFFFF) | ((Math.round(dataF32[eb + 1]) & 0xFFFF) << 16);
  const leafRelPmf = dataF32[eb + 2];
  let nodeIdx = 0, pmf = 1.0;
  for (let depth = 0; depth < 30; depth++) {
    const b = (emissiveRootTexel + nodeIdx * 4) * 4;
    const dataIdx = Math.round(dataF32[b + 12]), leafCount = Math.round(dataF32[b + 13]);
    if (leafCount > 0) return (pmf * leafRelPmf) / Math.max(area, 1e-9);
    const leftIdx = nodeIdx + 1, rightIdx = dataIdx;
    const leftT = emissiveRootTexel + leftIdx * 4, rightT = emissiveRootTexel + rightIdx * 4;
    const impL = evalLightNodeImportanceCpu(dataF32, leftT, pt, n, hasSss);
    const impR = evalLightNodeImportanceCpu(dataF32, rightT, pt, n, hasSss);
    const impSum = impL + impR, eL = dataF32[leftT * 4 + 3], eR = dataF32[rightT * 4 + 3];
    const pLeft = impSum > 1e-20 ? impL / impSum : (eL + eR > 1e-20 ? eL / (eL + eR) : 0.5);
    if (((trail >>> depth) & 1) !== 0) { pmf *= Math.max(1.0 - pLeft, 0.0); nodeIdx = rightIdx; }
    else { pmf *= Math.max(pLeft, 0.0); nodeIdx = leftIdx; }
  }
  const leafB = (emissiveRootTexel + nodeIdx * 4) * 4;
  return Math.round(dataF32[leafB + 13]) > 0 ? (pmf * leafRelPmf) / Math.max(area, 1e-9) : 0;
}
import { bakeMeshTexture } from '../js/render/texture-baker.js';
import { API_TOOL_DEFS } from '../js/agent/agent-manifest.js';
import { buildTracingScene, cloneTracingCamera } from '../js/render/pathtrace-scene.js';
import { CameraManager, resolveCameraSensorDimensions, applyCameraProjectionForAspect } from '../js/core/camera-manager.js';
import { EnvironmentStudio } from '../js/core/environment-studio.js';
import { ProceduralTextureClient } from '../js/render/procedural-texture-client.js';
import { executeProceduralGeneration } from '../js/render/procedural-texture-worker.js';
import { calibratePBR, validatePBRMaterial } from '../js/core/pbr-calibrator.js';
import { PBR_PRESET_SPECS, buildPBRPresetMaterial } from '../js/core/pbr-preset-defs.js';
import { setMeshShading, SHADING_MODES } from '../js/core/shading.js';
import { inspectSceneBudget } from '../js/core/scene-budget.js';
import { PostProcessingManager, POST_PRESETS } from '../js/render/post-processing.js';
import { GLTFExporter } from '../vendor/three/addons/exporters/GLTFExporter.js';
import { StudioExporter } from '../js/exporters/export-import.js';
import { RapidStudio } from '../js/scripting/rapid-api.js';
import { MaterialStudio } from '../js/core/material-studio.js';
import { indexGeometry } from '../js/core/geometry/parametric-cad.js';
import { TimelineEngine } from '../js/animation/timeline-engine.js';
import { PathTraceRenderManager } from '../js/render/pathtrace-render.js';
import { Engine } from '../js/core/engine.js';
import { RasterRenderer } from '../js/render/raster-renderer.js';
import { MatCapStudio } from '../js/core/matcap-studio.js';
import { VideoEncoderClient } from '../js/render/video-encoder.js';
import { ViewportGovernor } from '../js/core/viewport-governor.js';
import { FrameSource } from '../js/render/frame-source.js';
import { ShadingPopoverUI } from '../js/ui/shading-popover.js';
import { enforceShadowBudget, bindLightHelpers } from '../js/core/light-helper.js';
import { analyzeFramePixels, classifyExposure } from '../js/core/exposure-audit.js';
import fs from 'node:fs';

let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  PASS  ${name}`);
  } catch (err) {
    failed++;
    console.error(`  FAIL  ${name}`);
    console.error('       ', err?.stack || err);
  }
}

const findNode = (g, type) => Array.from(g.nodes.values()).find((n) => n.type === type);

console.log('=== Round 3 Shader, Lifecycle, Exporter, PathTracer & Perf Regression Suite ===');

// 1. ShaderGraph: Bump.normal -> Principled.baseColor GLSL declaration order
await test('ShaderGraph: Bump.normal -> Principled.baseColor emits declaration before use', () => {
  const g = ShaderGraph.createDefault();
  const nTex = g.addNode('NoiseTexture', 0, 0, { scale: 6 });
  const bump = g.addNode('Bump', 120, 0, { strength: 0.8, distance: 0.1 });
  const bsdf = findNode(g, 'PrincipledBSDF');
  g.connect(nTex.id, 'fac', bump.id, 'height');
  g.connect(bump.id, 'normal', bsdf.id, 'baseColor');
  const compiled = compileShaderGraphToGLSL(g);
  const declIdx = compiled.evalLines.findIndex((l) => l.includes(`v_sg_${bump.id}_nrm =`));
  assert.ok(declIdx >= 0, 'bump normal variable must be declared in evalLines');
  assert.ok(String(compiled.outStruct?.baseColor || '').includes(`v_sg_${bump.id}_nrm`), 'baseColor output must reference bump normal');
  // Also ensure GLSL shader injection keeps evalLines in topological order
  const mat = new THREE.MeshStandardMaterial();
  applyShaderGraphToMaterial(mat, g);
  const fakeShader = {
    uniforms: {},
    vertexShader: '#include <common>\n#include <begin_vertex>\n#include <worldpos_vertex>\n',
    fragmentShader: '#include <common>\n#include <map_fragment>\n#include <metalnessmap_fragment>\n#include <roughnessmap_fragment>\n#include <normal_fragment_maps>\n#include <emissivemap_fragment>\n',
  };
  mat.onBeforeCompile(fakeShader);
  const fragDecl = fakeShader.fragmentShader.indexOf(`vec3 v_sg_${bump.id}_nrm =`);
  const fragUse = fakeShader.fragmentShader.indexOf(`diffuseColor.rgb =`, fragDecl);
  assert.ok(fragDecl >= 0 && fragUse > fragDecl && fakeShader.fragmentShader.slice(fragUse, fragUse + 80).includes(`v_sg_${bump.id}_nrm`), `fragment shader must declare bump normal (${fragDecl}) before assigning diffuseColor (${fragUse})`);
});

// 2. ShaderGraph: alpha socket enables transparency & hook chaining preserves prior onBeforeCompile
await test('ShaderGraph: alpha auto-enables transparent & chains prior onBeforeCompile/cacheKey', () => {
  const g = ShaderGraph.createDefault();
  const nTex = g.addNode('NoiseTexture', 0, 0, { scale: 4 });
  const bsdf = findNode(g, 'PrincipledBSDF');
  g.connect(nTex.id, 'fac', bsdf.id, 'alpha');

  const mat = new THREE.MeshStandardMaterial({ transparent: false });
  let priorHookCalled = false;
  mat.onBeforeCompile = (shader) => {
    priorHookCalled = true;
    shader.uniforms.uPrior = { value: 123 };
  };
  mat.customProgramCacheKey = () => 'custom-prior-key';

  applyShaderGraphToMaterial(mat, g);
  assert.strictEqual(mat.transparent, true, 'alpha-driven ShaderGraph must enable material.transparent');
  assert.ok(mat.customProgramCacheKey().includes('custom-prior-key'), 'customProgramCacheKey must chain prior key');

  const fakeShader = {
    uniforms: {},
    vertexShader: '#include <common>\n#include <begin_vertex>\n#include <worldpos_vertex>\n',
    fragmentShader: '#include <common>\n#include <emissivemap_fragment>\n',
  };
  mat.onBeforeCompile(fakeShader);
  assert.strictEqual(priorHookCalled, true, 'prior onBeforeCompile must be invoked when chained');
  assert.strictEqual(fakeShader.uniforms.uPrior.value, 123);

  updateShaderGraphUniforms(mat, g);
  assert.strictEqual(mat.transparent, true);

  clearShaderGraphFromMaterial(mat);
  assert.strictEqual(mat.transparent, false, 'clearing ShaderGraph restores previous transparent flag');
  assert.strictEqual(mat.customProgramCacheKey(), 'custom-prior-key');
});

// 3. ShaderGraph: >64 register guard throws RangeError & GLSL noise parity uses Perlin hash
await test('ShaderGraph: >64 register overflow throws RangeError & GLSL uses Perlin hash', () => {
  const g = ShaderGraph.createDefault();
  const bsdf = findNode(g, 'PrincipledBSDF');
  let prev = g.addNode('NoiseTexture', 0, 0, { scale: 2 });
  // Each Math node allocates 1 register; >64 chained nodes must throw instead of aliasing r63
  for (let i = 0; i < 66; i++) {
    const m = g.addNode('Math', i * 10, 0, { op: 'ADD', b: 0.01 });
    g.connect(prev.id, i === 0 ? 'fac' : 'value', m.id, 'a');
    prev = m;
  }
  g.connect(prev.id, 'value', bsdf.id, 'roughness');
  assert.throws(() => g.compileToBytecode(), RangeError, 'overflowing 64 bytecode registers must throw RangeError');

  // Verify GLSL Perlin hash parity
  const g2 = ShaderGraph.createDefault();
  const n2 = g2.addNode('NoiseTexture', 0, 0, { scale: 5, detail: 3 });
  const b2 = findNode(g2, 'PrincipledBSDF');
  g2.connect(n2.id, 'fac', b2.id, 'roughness');
  const mat2 = new THREE.MeshStandardMaterial();
  applyShaderGraphToMaterial(mat2, g2);
  const sh = {
    uniforms: {},
    vertexShader: '#include <common>\n#include <begin_vertex>\n#include <worldpos_vertex>\n',
    fragmentShader: '#include <common>\n#include <emissivemap_fragment>\n',
  };
  mat2.onBeforeCompile(sh);
  assert.ok(sh.fragmentShader.includes('374761393u'), 'GLSL noise helper must use matching integer Perlin hash');
  assert.ok(!sh.fragmentShader.includes('+ 19.0'), 'legacy value-noise +19.0 hack must be removed');
});

function withDomStub(fn) {
  const prevWin = globalThis.window;
  const prevDoc = globalThis.document;
  const prevMO = globalThis.MutationObserver;
  const prevID = globalThis.ImageData;
  const prevHF = globalThis.FileReader;
  if (!globalThis.MutationObserver) {
    globalThis.MutationObserver = class MutationObserver { observe() {} disconnect() {} };
  }
  if (!globalThis.ImageData) {
    globalThis.ImageData = class ImageData {
      constructor(dataOrW, wOrH, maybeH) {
        if (typeof dataOrW === 'number') {
          this.width = dataOrW; this.height = wOrH; this.data = new Uint8ClampedArray(dataOrW * wOrH * 4);
        } else {
          this.data = dataOrW; this.width = wOrH; this.height = maybeH || Math.floor(dataOrW.length / (4 * wOrH));
        }
      }
    };
  }
  if (!globalThis.FileReader) {
    globalThis.FileReader = class FileReader {
      readAsArrayBuffer(blob) {
        blob.arrayBuffer().then((buf) => { this.result = buf; this.onloadend?.(); });
      }
      readAsDataURL(blob) {
        blob.arrayBuffer().then((buf) => {
          this.result = 'data:image/png;base64,' + Buffer.from(buf).toString('base64');
          this.onloadend?.();
        });
      }
    };
  }
  const makeEl = (tag) => {
    const el = {
      tagName: String(tag || 'div').toUpperCase(),
      style: {},
      dataset: {},
      classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } },
      children: [],
      appendChild(c) { this.children.push(c); return c; },
      removeChild(c) { return c; },
      remove() {},
      setAttribute() {},
      addEventListener() {},
      removeEventListener() {},
      querySelector() { return null; },
      querySelectorAll() { return []; },
      getBoundingClientRect() { return { left: 0, top: 0, width: 100, height: 100 }; },
      width: 0,
      height: 0,
      getContext() {
        const w = Math.max(1, el.width || 1);
        const h = Math.max(1, el.height || 1);
        const buf = new Uint8ClampedArray(w * h * 4);
        return {
          createImageData(iw, ih) { return { width: iw, height: ih, data: new Uint8ClampedArray(iw * ih * 4) }; },
          putImageData(img) { if (img?.data) buf.set(img.data.subarray(0, buf.length)); },
          drawImage() {},
          getImageData(_x, _y, iw, ih) { return { width: iw, height: ih, data: new Uint8ClampedArray(iw * ih * 4) }; },
          fillRect() {},
          clearRect() {},
        };
      },
      toDataURL() { return 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='; },
      toBlob(cb) { cb(new Blob([new Uint8Array([137, 80, 78, 71])], { type: 'image/png' })); },
    };
    return el;
  };
  const head = makeEl('head');
  const body = makeEl('body');
  globalThis.document = {
    head,
    body,
    createElement: makeEl,
    createElementNS: (_ns, tag) => makeEl(tag),
    getElementById: () => null,
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener() {},
    removeEventListener() {},
  };
  globalThis.window = {
    document: globalThis.document,
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() {},
    location: { origin: 'http://localhost:8080', href: 'http://localhost:8080/' },
    innerWidth: 1280,
    innerHeight: 720,
    devicePixelRatio: 1,
    CustomEvent: class CustomEvent { constructor(t, o) { this.type = t; this.detail = o?.detail; } },
  };
  const restore = () => {
    if (prevWin === undefined) delete globalThis.window; else globalThis.window = prevWin;
    if (prevDoc === undefined) delete globalThis.document; else globalThis.document = prevDoc;
    if (prevMO === undefined) delete globalThis.MutationObserver; else globalThis.MutationObserver = prevMO;
    if (prevID === undefined) delete globalThis.ImageData; else globalThis.ImageData = prevID;
    if (prevHF === undefined) delete globalThis.FileReader; else globalThis.FileReader = prevHF;
  };
  return Promise.resolve().then(fn).finally(restore);
}

// 4. agent.material.set preserves ShaderGraph & lease; AgentTx clearHistory disposes orphaned textures
await test('Agent API: material.set preserves ShaderGraph/lease & AgentTx clearHistory disposes textures', () => withDomStub(async () => {
  const scene = new THREE.Scene();
  const sm = new SceneManager(scene);
  const mesh = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial({ color: 0x888888 }));
  mesh.name = 'TargetBox';
  sm.addObject(mesh, null, false, false);

  // Attach ShaderGraph + synthetic procedural lease
  const g = ShaderGraph.createDefault();
  const nt = g.addNode('NoiseTexture', 0, 0, { scale: 4 });
  const bsdf = findNode(g, 'PrincipledBSDF');
  g.connect(nt.id, 'fac', bsdf.id, 'roughness');
  applyShaderGraphToMaterial(mesh.material, g);

  const fakeTex = new THREE.DataTexture(new Uint8Array(16), 2, 2);
  const fakeEntry = { diffuseTexture: fakeTex, leases: 0 };
  textureLeaseRegistry.registerCacheEntry(fakeEntry);
  textureLeaseRegistry.bind(mesh.material, fakeEntry, null, []);
  assert.ok(textureLeaseRegistry.getLease(mesh.material), 'initial lease bound');

  const agent = await createAgent({ scene, sceneManager: sm, engine: { scene, renderer: { capabilities: { maxTextureSize: 4096 } }, camera: new THREE.PerspectiveCamera(), requestRender() {}, markShadowDirty() {} } });
  const found = await agent.scene.find({ name: 'TargetBox' });
  const targetId = found.data?.[0]?.agentId || found.data?.[0]?.id;
  assert.ok(targetId, `expected TargetBox agentId, got ${JSON.stringify(found)}`);

  const res = await agent.material.set(targetId, { clearcoat: 0.7 });
  assert.strictEqual(res.ok, true, `material.set failed: ${JSON.stringify(res)}`);
  assert.strictEqual(mesh.material.isMeshPhysicalMaterial, true, 'upgraded to MeshPhysicalMaterial');
  assert.ok(getShaderGraphForMaterial(mesh.material), 'ShaderGraph preserved after material.set upgrade');
  assert.ok(mesh.material.onBeforeCompile.toString().length > 100, 'ShaderGraph onBeforeCompile hook rehydrated');
  assert.ok(textureLeaseRegistry.getLease(mesh.material), 'texture lease transferred across material.set');

  // Now simulate 5 AgentTx normalMap replacements via setMap + clearHistory -> old textures must be disposed!
  const seedTex = new THREE.DataTexture(new Uint8Array([128, 128, 255, 255]), 1, 1);
  mesh.material.normalMap = seedTex;
  const listed = await agent.material.listMaps(targetId);
  const seedTexId = listed.data?.normal?.[0]?.textureId;
  assert.ok(seedTexId, `expected seed textureId from listMaps, got ${JSON.stringify(listed)}`);

  let disposedCount = 0;
  const origTexDispose = THREE.Texture.prototype.dispose;
  THREE.Texture.prototype.dispose = function (...args) {
    disposedCount++;
    return origTexDispose.apply(this, args);
  };
  try {
    for (let i = 0; i < 5; i++) {
      const r = await agent.material.setMap(targetId, 'normal', seedTexId, { repeat: [i + 1, i + 1] });
      assert.strictEqual(r.ok, true, `material.setMap failed: ${JSON.stringify(r)}`);
    }
    sm.clearHistory();
  } finally {
    THREE.Texture.prototype.dispose = origTexDispose;
  }
  assert.ok(disposedCount >= 4, `expected >= 4 old normalMaps disposed on clearHistory, got ${disposedCount}`);
}));

// 5. ImageTexture CPU bake & GLTFExporter fixes (texCoord, center transform, DataTexture roughness)
await test('Exporter: ImageTexture CPU bake + GLTFExporter texCoord/center/DataTexture', () => withDomStub(async () => {
  // 5a. ImageTexture CPU eval
  const g = ShaderGraph.createDefault();
  const imgNode = g.addNode('ImageTexture', 0, 0, { slot: 'color', srgb: false });
  const bsdf = findNode(g, 'PrincipledBSDF');
  g.connect(imgNode.id, 'color', bsdf.id, 'baseColor');
  const mat = new THREE.MeshStandardMaterial({ color: 0xffffff });
  const px = new Uint8Array([255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255, 255, 255, 0, 255]);
  mat.map = new THREE.DataTexture(px, 2, 2, THREE.RGBAFormat);
  mat.map.needsUpdate = true;
  setShaderGraphForMaterial(mat, g);

  const baked = bakeShaderGraphTextures(THREE, mat, g, { res: 16 });
  assert.ok(baked && baked.map?.image?.data, 'bakeShaderGraphTextures produced map');
  // Top-left (v near 0 -> ty=1 -> blue/yellow) vs bottom-left (v near 1 -> ty=0 -> red/green) must differ!
  const d = baked.map.image.data;
  let hasRed = false, hasBlue = false;
  for (let i = 0; i < d.length; i += 4) {
    if (d[i] > 200 && d[i + 1] < 50 && d[i + 2] < 50) hasRed = true;
    if (d[i + 2] > 200 && d[i] < 50 && d[i + 1] < 50) hasBlue = true;
  }
  assert.ok(hasRed && hasBlue, 'ImageTexture pixels must be sampled into baked ShaderGraph map');
  baked.textures.forEach((t) => t.dispose());

  // 5b. GLTFExporter metallicRoughnessTexture uses texCoord + center folded into KHR_texture_transform.offset + anisotropy texCoord
  const exportScene = new THREE.Scene();
  const expMat = new THREE.MeshPhysicalMaterial({ color: 0xffffff, roughness: 0.5, metalness: 0.5, anisotropy: 0.6 });
  const mapTex = new THREE.DataTexture(new Uint8Array([200, 150, 100, 255]), 1, 1);
  mapTex.center.set(0.5, 0.5);
  mapTex.rotation = Math.PI / 2;
  mapTex.repeat.set(2, 2);
  mapTex.channel = 0;
  expMat.map = mapTex;

  const mrTex = new THREE.DataTexture(new Uint8Array([128, 128, 128, 255]), 1, 1);
  mrTex.channel = 1;
  expMat.roughnessMap = mrTex;
  expMat.metalnessMap = mrTex;

  const anisoTex = new THREE.DataTexture(new Uint8Array([255, 128, 255, 255]), 1, 1);
  anisoTex.channel = 1;
  expMat.anisotropyMap = anisoTex;

  const geo = new THREE.BoxGeometry(1, 1, 1);
  geo.setAttribute('uv1', geo.attributes.uv.clone());
  exportScene.add(new THREE.Mesh(geo, expMat));

  const exporter = new GLTFExporter();
  const gltf = await new Promise((resolve, reject) => {
    exporter.parse(exportScene, resolve, reject, { binary: false });
  });
  const mDef = gltf.materials[0];
  assert.strictEqual(mDef.pbrMetallicRoughness.metallicRoughnessTexture.texCoord, 1, 'metallicRoughnessTexture must emit texCoord, not channel');
  assert.strictEqual(mDef.pbrMetallicRoughness.metallicRoughnessTexture.channel, undefined);
  const tr = mDef.pbrMetallicRoughness.baseColorTexture.extensions?.KHR_texture_transform;
  assert.ok(tr && Array.isArray(tr.offset), 'KHR_texture_transform must be present');
  assert.ok(Math.abs(tr.offset[0]) > 0.01 || Math.abs(tr.offset[1]) > 0.01, `texture.center must fold into offset, got ${JSON.stringify(tr.offset)}`);
  assert.strictEqual(mDef.extensions?.KHR_materials_anisotropy?.anisotropyTexture?.texCoord, 1, 'anisotropyTexture must emit texCoord');
}));

// 6. alphaTest MASK deterministic cutout in Rust WASM + InstancedMesh material deduplication
await test('Rust PathTracer: alphaTest MASK cutout & InstancedMesh material dedup', async () => {
  // 6a. InstancedMesh material dedup
  const scInst = new THREE.Scene();
  const camInst = new THREE.PerspectiveCamera(45, 1, 0.1, 100);
  camInst.position.set(0, 0, 5);
  const baseGeo = new THREE.BoxGeometry(0.1, 0.1, 0.1);
  const baseMat = new THREE.MeshStandardMaterial({ color: 0xffffff });
  const inst = new THREE.InstancedMesh(baseGeo, baseMat, 120);
  const m4 = new THREE.Matrix4();
  const palette = [new THREE.Color(1, 0, 0), new THREE.Color(0, 1, 0), new THREE.Color(0, 0, 1)];
  for (let i = 0; i < 120; i++) {
    m4.makeTranslation((i % 10) * 0.2, Math.floor(i / 10) * 0.2, 0);
    inst.setMatrixAt(i, m4);
    inst.setColorAt(i, palette[i % 3]);
  }
  inst.instanceMatrix.needsUpdate = true;
  inst.instanceColor.needsUpdate = true;
  scInst.add(inst);
  const packedInst = packSceneForRust({ scene: scInst, camera: camInst, width: 16, height: 16 });
  assert.strictEqual(packedInst.mats.length / MAT_STRIDE, 3, '120 instances with 3 palette colors must pack to 3 material rows');

  // 6b. alphaTest MASK deterministic cutout (left half alpha=0.8 >= 0.5 -> opaque red; right half alpha=0.2 < 0.5 -> transparent to bright green backplate)
  const scMask = new THREE.Scene();
  scMask.background = new THREE.Color(0x000000);
  const camMask = new THREE.OrthographicCamera(-1, 1, 1, -1, 0.1, 20);
  camMask.position.set(0, 0, 4);
  camMask.lookAt(0, 0, 0);

  const maskData = new Uint8Array([
    255, 0, 0, 204,   // x=0: red, alpha=0.80 (>= 0.5 -> OPAQUE)
    255, 0, 0, 51,    // x=1: red, alpha=0.20 (<  0.5 -> CUTOUT)
  ]);
  const maskTex = new THREE.DataTexture(maskData, 2, 1, THREE.RGBAFormat);
  maskTex.colorSpace = THREE.SRGBColorSpace;
  maskTex.magFilter = THREE.NearestFilter;
  maskTex.minFilter = THREE.NearestFilter;
  maskTex.needsUpdate = true;

  const frontMat = new THREE.MeshStandardMaterial({
    color: 0xffffff,
    emissive: 0xffffff,
    emissiveIntensity: 1.0,
    emissiveMap: maskTex,
    map: maskTex,
    alphaTest: 0.5,
  });
  const frontPlane = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), frontMat);
  frontPlane.position.z = 0.5;
  scMask.add(frontPlane);

  const backMat = new THREE.MeshPhysicalMaterial({
    color: 0x000000,
    roughness: 1.0,
    metalness: 0.0,
    specularIntensity: 0.0,
    emissive: 0x00ff00,
    emissiveIntensity: 2.0,
  });
  const backPlane = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), backMat);
  backPlane.position.z = -0.5;
  scMask.add(backPlane);

  const packedMask = packSceneForRust({ scene: scMask, camera: camMask, width: 32, height: 16 });
  assert.strictEqual(packedMask.mats[31], 0.5, 'MAT_STRIDE row[31] must carry alphaTest=0.5');

  const rendered = await renderRust(packedMask, { width: 32, height: 16, samples: 8, denoise: false, tonemap: 'linear' });
  const pxAt = (x, y) => {
    const o = (y * 32 + x) * 4;
    return [rendered.rgba[o], rendered.rgba[o + 1], rendered.rgba[o + 2]];
  };
  const left = pxAt(6, 8);   // alpha=0.8 >= 0.5 -> pure red, zero green bleed!
  const right = pxAt(26, 8); // alpha=0.2 < 0.5  -> pure green backplate, zero red!
  assert.ok(left[0] > 180 && left[1] < 15, `MASK opaque side should be red without stochastic bleed, got ${left}`);
  assert.ok(right[1] > 180 && right[0] < 15, `MASK cutout side should be green backplate without stochastic red, got ${right}`);
});

// 7. buildTracingScene ShaderGraph baking (GPU) vs JSON retention (Rust CPU)
await test('PathTrace Scene: buildTracingScene bakes ShaderGraph for GPU and preserves JSON for Rust', () => {
  const sc = new THREE.Scene();
  const mat = new THREE.MeshStandardMaterial({ color: 0xffffff });
  const g = ShaderGraph.createDefault();
  const n = g.addNode('NoiseTexture', 0, 0, { scale: 6 });
  const bsdf = findNode(g, 'PrincipledBSDF');
  g.connect(n.id, 'color', bsdf.id, 'baseColor');
  setShaderGraphForMaterial(mat, g);
  sc.add(new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), mat));

  const gpuSnap = buildTracingScene({ scene: sc, bakeShaderGraphs: true });
  const gpuMesh = gpuSnap.scene.children[0];
  assert.ok(gpuMesh.material.map?.isDataTexture, 'GPU path tracer snapshot must bake ShaderGraph into DataTexture');
  gpuSnap.dispose();

  const rustSnap = buildTracingScene({ scene: sc, bakeShaderGraphs: false });
  const rustMesh = rustSnap.scene.children[0];
  assert.ok(rustMesh.material.userData?.shaderGraphJson, 'Rust CPU snapshot must preserve shaderGraphJson');
  rustSnap.dispose();
});

// 8. ProceduralTextureClient: cache key normalization, per-caller abort isolation & 1024^2 ashlar_stone perf
await test('ProceduralTextureClient: cache key dedup, per-caller abort & 1024^2 ashlar_stone perf', async () => {
  const client = new ProceduralTextureClient();
  // Ensure cache key ignores repeat/tint/timeoutMs/signal
  const k1 = client.getCacheKey('ashlar_stone', 512, 512, { seed: 7, repeat: 2, tint: '#ffffff', timeoutMs: 5000 });
  const k2 = client.getCacheKey('ashlar_stone', 512, 512, { seed: 7, repeat: 8, tint: '#ff0000', timeoutMs: 25000 });
  assert.strictEqual(k1, k2, 'non-pixel options must not fragment procedural cache key');

  // Per-caller abort isolation on shared in-flight worker request
  let finishWorker;
  const origWorker = globalThis.Worker;
  globalThis.Worker = class MockWorker {
    postMessage(msg) {
      finishWorker = () => {
        const buf = new Uint8ClampedArray(16 * 16 * 4).buffer;
        const nbuf = new Uint8ClampedArray(16 * 16 * 4).buffer;
        this.onmessage({ data: { id: msg.id, width: 16, height: 16, rgbaBuffer: buf, normalBuffer: nbuf } });
      };
    }
    terminate() {}
  };
  try {
    client._initWorker();
    const ac1 = new AbortController();
    const ac2 = new AbortController();
    const p1 = client.generateTextureMaps('noise', 16, 16, { seed: 99, signal: ac1.signal });
    const p2 = client.generateTextureMaps('noise', 16, 16, { seed: 99, signal: ac2.signal });
    ac1.abort();
    await assert.rejects(p1, (e) => e?.name === 'AbortError', 'aborted caller 1 must reject with AbortError');
    finishWorker();
    const res2 = await p2;
    assert.strictEqual(res2.width, 16, 'non-aborted caller 2 must still resolve cleanly');
  } finally {
    globalThis.Worker = origWorker;
    client.dispose();
  }

  // 1024^2 ashlar_stone performance check (< 4000 ms in single-threaded JS)
  const t0 = performance.now();
  const out = executeProceduralGeneration('ashlar_stone', 1024, 1024, { seed: 101 });
  const elapsed = performance.now() - t0;
  assert.strictEqual(out.rgba.length, 1024 * 1024 * 4);
  assert.ok(elapsed < 4000, `1024x1024 ashlar_stone took ${elapsed.toFixed(0)}ms (budget < 4000ms)`);
});

// 9. Mediums & Perf: calibratePBR emissive parity, Flat->Smooth normals, applyProceduralPBR UV undo, Fast VRAM & Env budget
await test('Mediums & Perf: calibratePBR emissive, Flat->Smooth, UV undo, Fast dispose & Env VRAM', async () => {
  // 9a. calibratePBR matches validatePBRMaterial for emissive phone_oled_screen
  const oledSpec = PBR_PRESET_SPECS.phone_oled_screen;
  const cal = calibratePBR({
    baseColor: '#' + oledSpec.color.toString(16).padStart(6, '0'),
    emissive: '#' + oledSpec.emissive.toString(16).padStart(6, '0'),
    emissiveIntensity: oledSpec.emissiveIntensity,
    roughness: oledSpec.roughness,
    metalness: oledSpec.metalness,
    clearcoat: oledSpec.clearcoat,
    clearcoatRoughness: oledSpec.clearcoatRoughness,
  });
  const val = validatePBRMaterial(buildPBRPresetMaterial(THREE, 'phone_oled_screen'));
  assert.strictEqual(cal.ok, true, `calibratePBR should pass phone_oled_screen, issues=${JSON.stringify(cal.issues)}`);
  assert.strictEqual(val.ok, true, 'validatePBRMaterial should pass phone_oled_screen');

  // 9b. Flat -> Smooth restores averaged smooth normals (not flat per-triangle normals)
  const sphere = new THREE.Mesh(new THREE.SphereGeometry(1, 8, 6), new THREE.MeshStandardMaterial());
  setMeshShading(sphere, SHADING_MODES.FLAT, { recordUndo: false });
  assert.strictEqual(sphere.geometry.index, null, 'Flat mode un-indexes geometry');
  setMeshShading(sphere, SHADING_MODES.SMOOTH, { recordUndo: false });
  const pos = sphere.geometry.attributes.position;
  const nrm = sphere.geometry.attributes.normal;
  // Every vertex on a unit sphere at origin must have smooth normal aligned with radial position (dot > 0.94)
  let minRadialDot = 1.0;
  for (let i = 0; i < pos.count; i++) {
    const px = pos.getX(i), py = pos.getY(i), pz = pos.getZ(i);
    const plen = Math.hypot(px, py, pz) || 1;
    const dot = (px / plen) * nrm.getX(i) + (py / plen) * nrm.getY(i) + (pz / plen) * nrm.getZ(i);
    if (dot < minRadialDot) minRadialDot = dot;
  }
  assert.ok(minRadialDot > 0.92, `Flat->Smooth should restore smooth radial normals, minRadialDot=${minRadialDot.toFixed(3)}`);

  // 9c. applyProceduralPBR undo removes auto-generated UV
  const sc = new THREE.Scene();
  const sm = new SceneManager(sc);
  const noUvGeo = new THREE.BoxGeometry(1, 1, 1);
  noUvGeo.deleteAttribute('uv');
  const box = new THREE.Mesh(noUvGeo, new THREE.MeshStandardMaterial({ color: 0x888888 }));
  box.name = 'NoUvBox';
  sm.addObject(box, null, false, false);
  const studio = new RapidStudio({ scene: sc, sceneManager: sm, engine: { scene: sc, requestRender() {}, markShadowDirty() {} } });
  await studio.applyProceduralPBR(box, { pattern: 'noise', resolution: 32 });
  assert.ok(box.geometry.attributes.uv, 'applyProceduralPBR auto-generates UV');
  sm.undo();
  assert.strictEqual(box.geometry.attributes.uv, undefined, 'undo of applyProceduralPBR removes auto-generated UV');
  sm.redo();
  assert.ok(box.geometry.attributes.uv, 'redo restores auto-generated UV');

  // 9d. PostProcessingManager FAST preset releases composer immediately
  const ppm = new PostProcessingManager({ preset: POST_PRESETS.FAST });
  let rtDisposed = 0;
  ppm.enabled = true;
  ppm.composer = {
    renderTarget1: { dispose() { rtDisposed++; } },
    renderTarget2: { dispose() { rtDisposed++; } },
    dispose() { rtDisposed++; },
  };
  ppm.applyPreset(POST_PRESETS.FAST);
  assert.strictEqual(ppm.composer, null, 'FAST preset must release composer');
  assert.strictEqual(rtDisposed, 3, 'FAST preset must dispose render targets');

  // 9e. inspectSceneBudget accounts for environment HDRI VRAM
  const envScene = new THREE.Scene();
  const hdri = new THREE.DataTexture(new Uint16Array(512 * 256 * 4), 512, 256, THREE.RGBAFormat, THREE.HalfFloatType);
  hdri.generateMipmaps = false;
  envScene.environment = hdri;
  const budget = inspectSceneBudget(envScene);
  assert.ok(budget.envVramMB >= 0.99 && budget.envVramMB <= 1.05, `expected ~1.00 MB envVramMB, got ${budget.envVramMB}`);
  assert.ok(budget.textureVRAM_MB >= budget.envVramMB, 'textureVRAM_MB must include envVramMB');
});

// 10. Round 4 #1: Legacy MaterialStudio cache returns isolated Texture wrappers (no shared repeat mutation)
await test('Round 4 #1: MaterialStudio legacy cache clones Texture wrappers cleanly', () => withDomStub(() => {
  const ms = new MaterialStudio({ THREE });
  const a = ms.generateNoiseMap({ width: 32, height: 32, seed: 42 });
  const b = ms.generateNoiseMap({ width: 32, height: 32, seed: 42 });
  assert.notStrictEqual(a.texture, b.texture, 'two noise lookups must not share the same Texture object');
  assert.notStrictEqual(a.normalMap, b.normalMap, 'two noise lookups must not share the same normalMap object');
  assert.strictEqual(a.texture.image, b.texture.image, 'cloned wrappers still share underlying canvas pixels');
  a.texture.repeat.set(7, 7);
  assert.strictEqual(b.texture.repeat.x, 1, 'mutating repeat on A must not mutate B');
}));

// 11. Round 4 #2: Canonical carbon_fiber preset has map + normalMap in both Main & Worker (DOM-free)
await test('Round 4 #2: buildPBRPresetMaterial carbon_fiber includes map & normalMap and passes validator', () => {
  const carbon = buildPBRPresetMaterial(THREE, 'carbon_fiber');
  assert.ok(carbon.map?.isDataTexture, 'canonical carbon_fiber must attach DataTexture map');
  assert.ok(carbon.normalMap?.isDataTexture, 'canonical carbon_fiber must attach DataTexture normalMap');
  assert.strictEqual(carbon.map.colorSpace, THREE.SRGBColorSpace);
  const v = validatePBRMaterial(carbon);
  assert.strictEqual(v.ok, true, `carbon_fiber must pass strict validatePBRMaterial: ${JSON.stringify(v.errors)}`);
});

// 12. Round 4 #3 & #4: Default inspectSceneBudget("product") includes Scene environment VRAM & Inspector scalar undo
await test('Round 4 #3 & #4: inspectSceneBudget("product") includes scene env VRAM & Inspector undo wired', () => {
  const scene = new THREE.Scene();
  const hdri = new THREE.DataTexture(new Uint16Array(512 * 256 * 4), 512, 256, THREE.RGBAFormat, THREE.HalfFloatType);
  hdri.generateMipmaps = false;
  scene.environment = hdri;
  const sm = new SceneManager(scene);
  const studio = new RapidStudio({ scene, sceneManager: sm, engine: { scene, requestRender() {}, markShadowDirty() {} } });

  const bDefault = studio.inspectSceneBudget('product');
  const bScene = studio.inspectSceneBudget(scene);
  assert.ok(bDefault.envVramMB >= 0.99, `default inspectSceneBudget('product') must count scene env VRAM, got ${bDefault.envVramMB}`);
  assert.strictEqual(bDefault.envVramMB, bScene.envVramMB, 'default rootContainer budget must match full scene env VRAM');

  // Verify Inspector scalar controls bind coalesced undo/redo commands
  const inspectorSrc = fs.readFileSync(new URL('../js/ui/inspector.js', import.meta.url), 'utf8');
  assert.ok(inspectorSrc.includes("bindUndoableControl(roughSlider, 'Roughness'"), 'Inspector roughness slider must record undo');
  assert.ok(inspectorSrc.includes("bindUndoableControl(colorInput, 'Base Color'"), 'Inspector color picker must record undo');
  assert.ok(inspectorSrc.includes("bindUndoableControl(transSlider, 'Transmission'"), 'Inspector physical sliders must record undo');
});

// 13. Round 4 #5: PathTrace Scene faithfully remaps/reprojects UV1 aoMap for GPU and preserves channel=1 for Rust
await test('Round 4 #5: buildTracingScene preserves UV1 for Rust and copies/reprojects UV1 for GPU', () => {
  // 13a. Mesh with ONLY aoMap on UV1 (no UV0 maps): uv attribute on GPU snapshot must copy uv1!
  const g1 = new THREE.PlaneGeometry(1, 1);
  const customUv1 = new Float32Array([0.25, 0.25, 0.75, 0.25, 0.25, 0.75, 0.75, 0.75]);
  g1.setAttribute('uv1', new THREE.BufferAttribute(customUv1, 2));
  const aoTex = new THREE.DataTexture(new Uint8Array([0, 0, 0, 255, 255, 255, 255, 255]), 2, 1, THREE.RGBAFormat);
  aoTex.channel = 1;
  aoTex.needsUpdate = true;
  const m1 = new THREE.MeshStandardMaterial({ color: 0xffffff, aoMap: aoTex });
  const sc1 = new THREE.Scene();
  sc1.add(new THREE.Mesh(g1, m1));

  const gpuSnap1 = buildTracingScene({ scene: sc1, bakeShaderGraphs: true });
  const gpuUv = gpuSnap1.scene.children[0].geometry.attributes.uv;
  assert.ok(Math.abs(gpuUv.getX(0) - 0.25) < 1e-5 && Math.abs(gpuUv.getX(1) - 0.75) < 1e-5, 'GPU snapshot must copy uv1->uv when only UV1 aoMap exists');
  assert.strictEqual(gpuSnap1.scene.children[0].material.aoMap.channel, 0);
  gpuSnap1.dispose();

  const rustSnap1 = buildTracingScene({ scene: sc1, bakeShaderGraphs: false });
  assert.strictEqual(rustSnap1.scene.children[0].material.aoMap.channel, 1, 'Rust snapshot must preserve aoMap.channel=1');
  rustSnap1.dispose();

  // 13b. Mesh with BOTH UV0 map AND flipped UV1 aoMap: GPU snapshot reprojects aoMap pixels from UV1 into UV0!
  const g2 = new THREE.PlaneGeometry(1, 1);
  // Flip U in uv1 compared to uv0 (u1 = 1 - u0): dark texel at u1<0.5 must land at u0>0.5 in reprojected UV0 map!
  const uv0Attr = g2.attributes.uv;
  const flippedUv1 = new Float32Array(uv0Attr.count * 2);
  for (let i = 0; i < uv0Attr.count; i++) {
    flippedUv1[i * 2] = 1 - uv0Attr.getX(i);
    flippedUv1[i * 2 + 1] = uv0Attr.getY(i);
  }
  g2.setAttribute('uv1', new THREE.BufferAttribute(flippedUv1, 2));
  const diffTex = new THREE.DataTexture(new Uint8Array([255, 255, 255, 255]), 1, 1, THREE.RGBAFormat);
  diffTex.channel = 0;
  const m2 = new THREE.MeshStandardMaterial({ color: 0xffffff, map: diffTex, aoMap: aoTex });
  const sc2 = new THREE.Scene();
  sc2.add(new THREE.Mesh(g2, m2));

  const gpuSnap2 = buildTracingScene({ scene: sc2, bakeShaderGraphs: true });
  const reprojectedAo = gpuSnap2.scene.children[0].material.aoMap;
  assert.strictEqual(reprojectedAo.channel, 0);
  const rData = reprojectedAo.image.data;
  const rW = reprojectedAo.image.width;
  const rH = reprojectedAo.image.height;
  // At u0 = 0.25 -> u1 = 0.75 (bright=255); at u0 = 0.75 -> u1 = 0.25 (dark=0)
  const leftPx = rData[(Math.floor(rH * 0.5) * rW + Math.floor(rW * 0.25)) * 4];
  const rightPx = rData[(Math.floor(rH * 0.5) * rW + Math.floor(rW * 0.75)) * 4];
  assert.ok(leftPx > 200 && rightPx < 50, `UV1->UV0 reprojection should flip dark side to right (left=${leftPx}, right=${rightPx})`);
  gpuSnap2.dispose();
});

// 14. Round 4 #6 & #7: ClampToEdgeWrapping in Rust WASM + WebGPU 256-slot atlas + perf (indexGeometry & 5k InstancedMesh)
await test('Round 4 #6, #7 & Opts: ClampToEdge wrap in Rust WASM, WebGPU 256 atlas & fast 5k InstancedMesh/indexGeometry', async () => {
  // 14a. ClampToEdgeWrapping in Rust WASM (2x1 red|blue texture, plane UVs 0..2 -> right half u=1..2 stays BLUE, not repeating to RED!)
  const scClamp = new THREE.Scene();
  const camClamp = new THREE.OrthographicCamera(-1, 1, 1, -1, 0.1, 20);
  camClamp.position.set(0, 0, 4);
  camClamp.lookAt(0, 0, 0);
  const rbTex = new THREE.DataTexture(new Uint8Array([255, 0, 0, 255, 0, 0, 255, 255]), 2, 1, THREE.RGBAFormat);
  rbTex.colorSpace = THREE.SRGBColorSpace;
  rbTex.wrapS = THREE.ClampToEdgeWrapping;
  rbTex.wrapT = THREE.ClampToEdgeWrapping;
  rbTex.needsUpdate = true;
  const pGeo = new THREE.PlaneGeometry(2, 2);
  const uv = pGeo.attributes.uv;
  for (let i = 0; i < uv.count; i++) uv.setX(i, uv.getX(i) * 2.0); // U in [0, 2]
  const pMat = new THREE.MeshStandardMaterial({ color: 0x000000, emissive: 0xffffff, emissiveIntensity: 1.0, emissiveMap: rbTex });
  scClamp.add(new THREE.Mesh(pGeo, pMat));

  const packedClamp = packSceneForRust({ scene: scClamp, camera: camClamp, width: 32, height: 16 });
  const flags0 = packedClamp.textures.metas[3];
  assert.strictEqual((flags0 >> 4) & 3, 1, 'texMeta flags must encode ClampToEdge wrapS=1');
  const resClamp = await renderRust(packedClamp, { width: 32, height: 16, samples: 4, denoise: false, tonemap: 'linear' });
  // x=20 (u ~= 1.25): under Repeat this would be RED; under ClampToEdge it MUST be BLUE!
  const o20 = (8 * 32 + 20) * 4;
  assert.ok(resClamp.rgba[o20 + 2] > 180 && resClamp.rgba[o20] < 30,
    `ClampToEdge at u=1.25 must stay blue, got RGB=[${resClamp.rgba[o20]},${resClamp.rgba[o20 + 1]},${resClamp.rgba[o20 + 2]}]`);

  // 14b. WebGPU 256-texture atlas capacity check
  const webgpuSrc = fs.readFileSync(new URL('../js/render/webgpu-pathtracer.js', import.meta.url), 'utf8')
    + '\n'
    + fs.readFileSync(new URL('../js/render/webgpu-wgsl-core.js', import.meta.url), 'utf8');
  assert.ok(webgpuSrc.includes('const MAX_ATLAS_TEXTURES = 256;'), 'WebGPU atlas must support 256 textures');
  assert.ok(webgpuSrc.includes('array<vec4<f32>, 256>'), 'WGSL TexAtlasUniforms must hold 256 slots');
  assert.ok(webgpuSrc.includes('fn wrapTexCoord('), 'WGSL sampleAtlas must implement ClampToEdge/MirroredRepeat wrap');

  // 14c. Fast 5,000 InstancedMesh packing (< 180 ms)
  const sc5k = new THREE.Scene();
  const cam5k = new THREE.PerspectiveCamera(45, 1, 0.1, 100);
  cam5k.position.set(0, 0, 10);
  const inst5k = new THREE.InstancedMesh(new THREE.BoxGeometry(0.1, 0.1, 0.1), new THREE.MeshStandardMaterial({ color: 0x888888 }), 5000);
  const dm = new THREE.Matrix4();
  for (let i = 0; i < 5000; i++) {
    dm.makeTranslation((i % 50) * 0.2, Math.floor(i / 50) * 0.2, 0);
    inst5k.setMatrixAt(i, dm);
  }
  inst5k.instanceMatrix.needsUpdate = true;
  sc5k.add(inst5k);
  const tPack0 = performance.now();
  const p5k = packSceneForRust({ scene: sc5k, camera: cam5k, width: 32, height: 32 });
  const packMs = performance.now() - tPack0;
  assert.strictEqual(p5k.triCount, 60000);
  assert.strictEqual(p5k.mats.length / MAT_STRIDE, 1);
  assert.ok(packMs < 180, `5,000-instance pack should be < 180ms (got ${packMs.toFixed(1)}ms)`);

  // 14d. Fast typed-array indexGeometry
  const nonIdx = new THREE.SphereGeometry(1, 32, 24).toNonIndexed();
  const tIdx0 = performance.now();
  const indexed = indexGeometry(nonIdx, {}, THREE);
  const idxMs = performance.now() - tIdx0;
  assert.ok(indexed.index && indexed.attributes.position.count < nonIdx.attributes.position.count, 'indexGeometry must weld duplicate vertices');
  assert.ok(idxMs < 120, `indexGeometry on ${nonIdx.attributes.position.count} verts took ${idxMs.toFixed(1)}ms`);
});

// 15. Round 5 Critical #1: WebGPU bakeShaderProgsForWebGPU includes textures.count so buildTextureAtlas never falls back to 4x4 white
await test('Round 5 #1 (Critical): WebGPU ShaderGraph bake produces real non-white texture atlas', () => {
  const sc = new THREE.Scene();
  const cam = new THREE.PerspectiveCamera(45, 1, 0.1, 100);
  cam.position.set(0, 0, 5);
  const mat = new THREE.MeshStandardMaterial({ color: 0xffffff });
  const g = ShaderGraph.createDefault();
  const bsdf = findNode(g, 'PrincipledBSDF');
  bsdf.props.baseColor = '#cc2211';
  setShaderGraphForMaterial(mat, g);
  sc.add(new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), mat));

  const packed = packSceneForRust({ scene: sc, camera: cam, width: 32, height: 32 });
  assert.ok(packed.shaderProgs[0], 'ShaderGraph bytecode packed');
  const baked = bakeShaderProgsForWebGPU(packed.mats, packed.textures, packed.shaderProgs, 32);
  assert.ok(baked.textures.count >= 3, `expected baked textures.count >= 3, got ${baked.textures.count}`);
  const atlas = buildTextureAtlas(baked.textures);
  assert.ok(atlas.width > 4 && atlas.height > 4, `atlas must not fall back to 4x4 white (got ${atlas.width}x${atlas.height})`);
  // Verify at least one non-white colored pixel (reddish baseColor) landed in the atlas
  let foundColored = false;
  for (let i = 0; i < atlas.rgba.length; i += 4) {
    if (atlas.rgba[i] > 140 && atlas.rgba[i + 1] < 80 && atlas.rgba[i + 2] < 80) {
      foundColored = true;
      break;
    }
  }
  assert.ok(foundColored, 'WebGPU baked ShaderGraph atlas must contain real colored pixels, not blank white');
});

// 16. Round 5 Critical #2: packSceneGeometryForRefit invalidates on material/UV/winding change & matches group-major mirrored instancing
await test('Round 5 #2 (Critical): refit detects material/UV changes and matches full-pack mirrored instancing', () => {
  const sc = new THREE.Scene();
  const cam = new THREE.PerspectiveCamera(45, 1, 0.1, 100);
  cam.position.set(0, 0, 5);
  const mat = new THREE.MeshStandardMaterial({ color: 0x111111, emissive: 0xff0000, emissiveIntensity: 1 });
  const mesh = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), mat);
  sc.add(mesh);

  const p1 = packSceneForRust({ scene: sc, camera: cam, width: 32, height: 32 });
  // Pure transform animation: refit MUST succeed
  mesh.position.x = 1.5;
  const rMove = packSceneGeometryForRefit({ scene: sc, camera: cam, width: 32, height: 32, prevPacked: p1 });
  assert.ok(rMove && rMove.refitOnly === true, 'pure transform motion must take fast refit path');

  // Material emissive change (same 12 tris!): refit MUST return null so caller re-packs materials!
  mat.emissive.setHex(0x00ff00);
  const rMatChange = packSceneGeometryForRefit({ scene: sc, camera: cam, width: 32, height: 32, prevPacked: p1 });
  assert.strictEqual(rMatChange, null, 'material emissive change must invalidate refit');

  // UV edit: refit MUST return null!
  const p2 = packSceneForRust({ scene: sc, camera: cam, width: 32, height: 32 });
  mesh.geometry.attributes.uv.setX(0, 0.99);
  mesh.geometry.attributes.uv.needsUpdate = true;
  const rUvChange = packSceneGeometryForRefit({ scene: sc, camera: cam, width: 32, height: 32, prevPacked: p2 });
  assert.strictEqual(rUvChange, null, 'UV attribute edit must invalidate refit');

  // Multi-group + mirrored (negative det) InstancedMesh order & winding parity between full pack and refit
  const scI = new THREE.Scene();
  const boxGeo = new THREE.BoxGeometry(1, 1, 1); // 6 material groups!
  const mats6 = Array.from({ length: 6 }, (_, i) => new THREE.MeshStandardMaterial({ color: 0x222222 * (i + 1) }));
  const inst = new THREE.InstancedMesh(boxGeo, mats6, 2);
  inst.setMatrixAt(0, new THREE.Matrix4().makeTranslation(-1, 0, 0));
  inst.setMatrixAt(1, new THREE.Matrix4().makeScale(-1, 1, 1)); // negative determinant mirror!
  inst.instanceMatrix.needsUpdate = true;
  scI.add(inst);
  const fullI = packSceneForRust({ scene: scI, camera: cam, width: 32, height: 32 });
  const refitI = packSceneGeometryForRefit({ scene: scI, camera: cam, width: 32, height: 32, prevPacked: fullI });
  assert.ok(refitI, 'identical instanced scene refit must succeed');
  assert.strictEqual(refitI.pos.length, fullI.pos.length);
  for (let i = 0; i < fullI.pos.length; i++) {
    assert.ok(Math.abs(refitI.pos[i] - fullI.pos[i]) < 1e-5, `instanced refit pos[${i}] mismatch (${refitI.pos[i]} vs ${fullI.pos[i]})`);
  }
});

// 17. Round 5 High #3 & #4 & Medium #8e: AgentTx byte-budget + single-dispose + glass transparent + IOR 2.4
await test('Round 5 #3, #4, #8e: AgentTx bytes/single-dispose & material.set preserves glass transparent + IOR 2.4', () => withDomStub(async () => {
  const scene = new THREE.Scene();
  const sm = new SceneManager(scene);
  const glass = new THREE.MeshPhysicalMaterial({ color: 0xffffff, transmission: 0.9, transparent: true, opacity: 1.0, ior: 1.5 });
  const mesh = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), glass);
  mesh.name = 'GlassBox';
  sm.addObject(mesh, null, false, false);

  const agent = await createAgent({ scene, sceneManager: sm, engine: { scene, renderer: { capabilities: { maxTextureSize: 4096 } }, camera: new THREE.PerspectiveCamera(), requestRender() {}, markShadowDirty() {} } });
  const found = await agent.scene.find({ name: 'GlassBox' });
  const id = found.data[0].agentId || found.data[0].id;

  // #4 & #8e: set clearcoat + ior=2.4 on glass must succeed and keep transparent=true!
  const res = await agent.material.set(id, { clearcoat: 0.5, ior: 2.4 });
  assert.strictEqual(res.ok, true, `material.set with ior=2.4 failed: ${JSON.stringify(res)}`);
  assert.strictEqual(mesh.material.transparent, true, 'glass transmission must preserve transparent=true');
  assert.strictEqual(mesh.material.ior, 2.4, 'material.set must accept ior=2.4 matching calibrator');

  // #3: AgentTx command has numeric `bytes`, enforces maxHistoryBytes, and disposes old material EXACTLY ONCE
  const tex = new THREE.DataTexture(new Uint8Array(64 * 64 * 4), 64, 64);
  mesh.material.normalMap = tex;
  const listed = await agent.material.listMaps(id);
  const tid = listed.data.normal[0].textureId;
  const rMap = await agent.material.setMap(id, 'normal', tid, { repeat: [2, 2] });
  assert.strictEqual(rMap.ok, true);
  const lastCmd = sm.undoStack[sm.undoStack.length - 1];
  assert.strictEqual(typeof lastCmd.bytes, 'number', 'AgentTx command must expose numeric bytes');
  assert.strictEqual(lastCmd.bytes, lastCmd.dataSize(), 'bytes must equal dataSize()');
  assert.ok(lastCmd.bytes >= 64 * 64 * 4, `expected bytes >= 16384, got ${lastCmd.bytes}`);

  const disposeCounts = new Map();
  const origMatDispose = THREE.Material.prototype.dispose;
  THREE.Material.prototype.dispose = function (...args) {
    disposeCounts.set(this, (disposeCounts.get(this) || 0) + 1);
    return origMatDispose.apply(this, args);
  };
  try {
    sm.clearHistory();
  } finally {
    THREE.Material.prototype.dispose = origMatDispose;
  }
  for (const [m, count] of disposeCounts.entries()) {
    assert.strictEqual(count, 1, `material ${m.name || m.uuid} disposed ${count} times (expected exactly 1)`);
  }
}));

// 18. Round 5 High #5, #6, #7: Full Main<->Worker preset parity, Rapid useDiffuseMap:false/flatShading & repeat=1 cache isolation
await test('Round 5 #5, #6, #7: All 26 presets match Main/Worker, Rapid preserves color/flatShading & clones repeat=1', () => withDomStub(async () => {
  // #5: Main (MaterialStudio) vs Worker (buildPBRPresetMaterial) parity for ALL 26 presets
  const ms = new MaterialStudio({ THREE });
  const uiPresets = ms.getMaterialPresets();
  for (const id of Object.keys(PBR_PRESET_SPECS)) {
    const mainMat = uiPresets[id].create();
    const workerMat = buildPBRPresetMaterial(THREE, id);
    assert.strictEqual(Boolean(mainMat.map), Boolean(workerMat.map), `${id}: map parity mismatch`);
    assert.strictEqual(Boolean(mainMat.normalMap), Boolean(workerMat.normalMap), `${id}: normalMap parity mismatch`);
    if (mainMat.map) {
      assert.strictEqual(mainMat.map.image?.width, workerMat.map.image?.width, `${id}: map width mismatch`);
    }
    if (mainMat.normalMap) {
      assert.strictEqual(mainMat.normalMap.image?.width, workerMat.normalMap.image?.width, `${id}: normalMap width mismatch`);
    }
  }

  // #6 & #7: Rapid applyProceduralPBR preserves color/flatShading on useDiffuseMap:false AND isolates repeat=1 textures
  const sc = new THREE.Scene();
  const sm = new SceneManager(sc);
  const redFlat = new THREE.Mesh(
    new THREE.BoxGeometry(1, 1, 1),
    new THREE.MeshStandardMaterial({ color: 0xff0000, flatShading: true })
  );
  const b1 = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial());
  const b2 = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial());
  sm.addObject(redFlat, null, false, false);
  sm.addObject(b1, null, false, false);
  sm.addObject(b2, null, false, false);
  const studio = new RapidStudio({ scene: sc, sceneManager: sm, engine: { scene: sc, requestRender() {}, markShadowDirty() {} } });

  await studio.applyProceduralPBR(redFlat, { pattern: 'noise', resolution: 32, useDiffuseMap: false });
  assert.strictEqual(redFlat.material.color.getHex(), 0xff0000, 'useDiffuseMap:false must preserve original material color');
  assert.strictEqual(redFlat.material.flatShading, true, 'applyProceduralPBR must preserve flatShading:true when unspecified');

  await studio.applyProceduralPBR(b1, { pattern: 'noise', resolution: 32, repeat: 1 });
  await studio.applyProceduralPBR(b2, { pattern: 'noise', resolution: 32, repeat: 1 });
  assert.notStrictEqual(b1.material.map, b2.material.map, 'two objects with repeat=1 must not share the same Texture wrapper');
  b1.material.map.repeat.set(7, 7);
  assert.strictEqual(b2.material.map.repeat.x, 1, 'changing repeat on b1 must not mutate b2');
}));

// 19. Round 5 Medium #8a-d: ShaderGraph alpha before alphatest, UVMap.channel=1, SMOOTH_MIN GLSL, CPU bake ClampToEdge + bilinear
await test('Round 5 #8a-d: ShaderGraph alphaTest order, UVMap channel=1, SMOOTH_MIN & CPU bake clamp/bilinear', () => {
  // #8a: Noise -> alpha injects diffuseColor.a BEFORE #include <alphatest_fragment>
  const gA = ShaderGraph.createDefault();
  const nA = gA.addNode('NoiseTexture', 0, 0, { scale: 4 });
  const bA = findNode(gA, 'PrincipledBSDF');
  gA.connect(nA.id, 'fac', bA.id, 'alpha');
  const mA = new THREE.MeshStandardMaterial({ alphaTest: 0.5 });
  applyShaderGraphToMaterial(mA, gA);
  const shA = {
    uniforms: {},
    vertexShader: '#include <common>\n#include <begin_vertex>\n',
    fragmentShader: '#include <common>\n#include <map_fragment>\n#include <alphatest_fragment>\n#include <emissivemap_fragment>\n',
  };
  mA.onBeforeCompile(shA);
  const alphaAssignIdx = shA.fragmentShader.indexOf('diffuseColor.a *=');
  const alphaTestIdx = shA.fragmentShader.indexOf('#include <alphatest_fragment>');
  assert.ok(alphaAssignIdx >= 0 && alphaAssignIdx < alphaTestIdx, 'graph alpha must be applied before #include <alphatest_fragment>');

  // #8c & #8d: UVMap.channel=1 uses vSgUv1 & Math SMOOTH_MIN emits smooth-min formula
  const gB = ShaderGraph.createDefault();
  const uv1Node = gB.addNode('UVMap', 0, 0, { channel: 1, repeatX: 2, repeatY: 2 });
  const nB = gB.addNode('NoiseTexture', 100, 0, { scale: 3 });
  const smMath = gB.addNode('Math', 200, 0, { operation: 'SMOOTH_MIN', b: 0.5, c: 0.2 });
  const bB = findNode(gB, 'PrincipledBSDF');
  gB.connect(uv1Node.id, 'uv', nB.id, 'vector');
  gB.connect(nB.id, 'fac', smMath.id, 'a');
  gB.connect(smMath.id, 'value', bB.id, 'roughness');
  const compB = compileShaderGraphToGLSL(gB);
  assert.strictEqual(compB.usesUv1, true, 'UVMap.channel=1 must set usesUv1=true');
  assert.ok(compB.evalLines.some((l) => l.includes('vSgUv1')), 'UVMap.channel=1 must sample vSgUv1');
  assert.ok(compB.evalLines.some((l) => l.includes('min(') && l.includes('0.25')), 'SMOOTH_MIN must emit polynomial smooth-min, not addition');

  // #8b: CPU bake honors ClampToEdgeWrapping (not Repeat)
  const gC = ShaderGraph.createDefault();
  const uvC = gC.addNode('UVMap', 0, 0, { repeatX: 2, repeatY: 1 });
  const imgC = gC.addNode('ImageTexture', 100, 0, { slot: 'color', srgb: false });
  const bC = findNode(gC, 'PrincipledBSDF');
  gC.connect(uvC.id, 'uv', imgC.id, 'vector');
  gC.connect(imgC.id, 'color', bC.id, 'baseColor');
  const clampTex = new THREE.DataTexture(new Uint8Array([255, 0, 0, 255, 0, 0, 255, 255]), 2, 1, THREE.RGBAFormat);
  clampTex.wrapS = THREE.ClampToEdgeWrapping;
  clampTex.wrapT = THREE.ClampToEdgeWrapping;
  clampTex.magFilter = THREE.NearestFilter;
  const mC = new THREE.MeshStandardMaterial({ map: clampTex });
  const bakedC = bakeShaderGraphTextures(THREE, mC, gC, { res: 16 });
  // At x=12 (u=0.78 -> repeated u=1.56): ClampToEdge clamps to 1.0 (BLUE!), Repeat would wrap to 0.56 (or at x=10 u=0.65 -> 1.3 -> RED under repeat!)
  const px10 = (8 * 16 + 10) * 4;
  assert.ok(bakedC.map.image.data[px10 + 2] > 200 && bakedC.map.image.data[px10] < 30,
    `CPU bake with ClampToEdge at u=1.3 must stay blue, got RGB=[${bakedC.map.image.data[px10]},${bakedC.map.image.data[px10 + 1]},${bakedC.map.image.data[px10 + 2]}]`);
  bakedC.textures.forEach((t) => t.dispose());
});

// 20. Round 6 Opt #1 & #7: Procedural cache key allowlist + Worker abort recycle & queue cancel
await test('Round 6 #1 & #7: Cache key ignores non-pixel options & aborted worker job recycles worker cleanly', async () => {
  const client = new ProceduralTextureClient();
  const kA = client.getCacheKey('noise', 512, 512, {
    seed: 11, scale: 6, clearcoat: 0.9, normalScale: 2.0, materialName: 'MatA',
    slotIndex: 0, recordHistory: true, roughness: 0.2, metalness: 0.8, useDiffuseMap: false,
  });
  const kB = client.getCacheKey('noise', 512, 512, {
    seed: 11, scale: 6, clearcoat: 0.1, normalScale: 0.3, materialName: 'MatB',
    slotIndex: 3, recordHistory: false, roughness: 0.9, metalness: 0.0, useDiffuseMap: true,
  });
  assert.strictEqual(kA, kB, 'non-pixel options (clearcoat/normalScale/materialName/slotIndex/recordHistory) must not fragment cache key');
  const kDiff = client.getCacheKey('noise', 512, 512, { seed: 12, scale: 6 });
  assert.notStrictEqual(kA, kDiff, 'pixel-affecting option (seed) must still produce distinct cache key');

  // Worker recycle on sole-job abort so next job runs on a fresh worker immediately without blocking
  let workerCount = 0;
  let terminateCount = 0;
  const origWorker = globalThis.Worker;
  globalThis.Worker = class MockAbortWorker {
    constructor() {
      this.wid = ++workerCount;
      this.terminated = false;
    }
    postMessage(msg) {
      if (msg.cancelId) return;
      if (msg.options?.hangForever) return; // simulates hung/heavy job
      queueMicrotask(() => {
        if (this.terminated) return;
        const buf = new Uint8ClampedArray(16 * 16 * 4).buffer;
        const nbuf = new Uint8ClampedArray(16 * 16 * 4).buffer;
        this.onmessage?.({ data: { id: msg.id, width: 16, height: 16, rgbaBuffer: buf, normalBuffer: nbuf } });
      });
    }
    terminate() {
      this.terminated = true;
      terminateCount++;
    }
  };
  try {
    const wc = new ProceduralTextureClient();
    const ac = new AbortController();
    const hungP = wc.generateTextureMaps('noise', 16, 16, { seed: 1, hangForever: true, signal: ac.signal });
    ac.abort();
    await assert.rejects(() => hungP, (e) => e.name === 'AbortError');
    assert.strictEqual(terminateCount, 1, 'aborting sole in-flight job must terminate blocked worker');
    assert.strictEqual(workerCount, 2, 'client must immediately respawn a fresh worker');
    const nextRes = await wc.generateTextureMaps('noise', 16, 16, { seed: 2 });
    assert.strictEqual(nextRes.width, 16, 'subsequent request on recycled worker must resolve cleanly');
    wc.dispose();
  } finally {
    globalThis.Worker = origWorker;
  }
});

// 21. Round 6 Opt #2: Legacy procedural noise/Voronoi 1024^2 speedup + unified 64 MiB byte cap
await test('Round 6 #2: Legacy 1024^2 noise/Voronoi speedup & unified 64 MiB cache cap across brushed/carbon/wood/skin', () => withDomStub(() => {
  const ms = new MaterialStudio({ THREE });
  ms._maxTextureCacheBytes = 4 * 1024 * 1024; // 4 MiB tight cap to verify eviction across all legacy generators
  const t0 = performance.now();
  const nTex = ms.generateNoiseMap({ size: 1024, scale: 6, octaves: 4, seed: 7 });
  const noiseMs = performance.now() - t0;
  const t1 = performance.now();
  const vTex = ms.generateVoronoiMap({ size: 1024, cells: 8, seed: 7 });
  const voronoiMs = performance.now() - t1;
  assert.ok(nTex && vTex);
  console.log(`       [bench] legacy 1024^2 noise=${noiseMs.toFixed(1)}ms, voronoi=${voronoiMs.toFixed(1)}ms`);
  assert.ok(noiseMs < 600, `1024^2 legacy noise took ${noiseMs.toFixed(1)}ms (expected < 600ms)`);
  assert.ok(voronoiMs < 450, `1024^2 legacy voronoi took ${voronoiMs.toFixed(1)}ms (expected < 450ms)`);

  // Populate brushed, carbon, skin, wood, marble caches and verify byte cap is enforced across all of them
  for (let i = 0; i < 4; i++) {
    ms.generateBrushedMetalMap({ size: 512, roughnessVar: 0.1 + i * 0.05 });
    ms.generateCarbonFiberWeaveMap({ size: 512, scale: 8 + i });
    ms.generateWoodTexture(512 + i * 16, 512);
    ms.generateSkinTexture(512, 512, `#eac3a${i}`);
    ms.generateMarbleTexture(512 + i * 16, 512);
  }
  assert.ok(ms._textureCacheBytes <= ms._maxTextureCacheBytes,
    `legacy cache bytes (${ms._textureCacheBytes}) exceeded cap (${ms._maxTextureCacheBytes})`);
  nTex.diffuse?.dispose?.();
  nTex.normal?.dispose?.();
  nTex.roughness?.dispose?.();
  vTex.diffuse?.dispose?.();
  vTex.normal?.dispose?.();
  vTex.roughness?.dispose?.();
  ms.clearTextureCache();
  assert.strictEqual(ms._textureCacheBytes, 0, 'clearTextureCache must reset tracked bytes to 0');
}));

// 22. Round 6 Opt #3: PostProcessingManager init has 0 DPR overshoot & uneven 2-pane renderToViewport has 0 steady-state resizes
await test('Round 6 #3: Composer init avoids double DPR overshoot & uneven 2-pane renderToViewport has zero steady-state resize churn', () => {
  const sc = new THREE.Scene();
  const cam = new THREE.PerspectiveCamera(45, 1, 0.1, 100);
  const clearColor = new THREE.Color(0x000000);
  const mockRenderer = {
    capabilities: { isWebGL2: true, maxSamples: 4 },
    autoClear: true,
    shadowMap: { enabled: false },
    outputColorSpace: THREE.SRGBColorSpace,
    toneMapping: THREE.NoToneMapping,
    getContext: () => ({}),
    getPixelRatio: () => 2,
    getSize: (v) => v.set(1000, 720),
    getDrawingBufferSize: (v) => v.set(2000, 1440),
    getRenderTarget: () => null,
    getScissorTest: () => false,
    getClearColor: (c) => c.copy(clearColor),
    getClearAlpha: () => 1,
    setClearColor() {},
    setClearAlpha() {},
    setRenderTarget() {},
    setViewport() {},
    setScissor() {},
    setScissorTest() {},
    clear() {},
    clearDepth() {},
    render() {},
  };
  let rtResizeCalls = 0;
  let maxAssignedW = 0;
  const origRTSetSize = THREE.WebGLRenderTarget.prototype.setSize;
  THREE.WebGLRenderTarget.prototype.setSize = function (w, h, d) {
    rtResizeCalls++;
    if (w > maxAssignedW) maxAssignedW = w;
    return origRTSetSize.call(this, w, h, d);
  };
  try {
    const pp = new PostProcessingManager({ renderer: mockRenderer, scene: sc, camera: cam, width: 1000, height: 720, pixelRatio: 2, preset: POST_PRESETS.STUDIO });
    assert.ok(maxAssignedW <= 2000, `initComposer must never overshoot physical width 2000 (saw ${maxAssignedW})`);
    const afterInitResizes = rtResizeCalls;
    // Simulate 10 frames of 2 uneven panes (600x720 and 400x720):
    // Frame 1 sets high-water mark to 600x720; Frames 2..10 must do ZERO target resizes!
    rtResizeCalls = 0;
    for (let f = 0; f < 10; f++) {
      pp.renderToViewport(0, 0, 600, 720, 0.016);
      pp.renderToViewport(600, 0, 400, 720, 0.016);
    }
    const total10FrameResizes = rtResizeCalls;
    // Measure steady-state frame 11: must be EXACTLY 0!
    rtResizeCalls = 0;
    pp.renderToViewport(0, 0, 600, 720, 0.016);
    pp.renderToViewport(600, 0, 400, 720, 0.016);
    const steadyResizes = rtResizeCalls;
    console.log(`       [bench] composer initRTResizes=${afterInitResizes}, 10-frame 2-pane resizes=${total10FrameResizes}, steady-state/frame=${steadyResizes}`);
    assert.strictEqual(steadyResizes, 0, `steady-state 2-pane frame must trigger 0 RT resizes, got ${steadyResizes}`);
    pp.dispose();
  } finally {
    THREE.WebGLRenderTarget.prototype.setSize = origRTSetSize;
  }
});

// 23. Round 6 Opt #4: GLTFExporter O(tracks + nodes) on 1,000 nodes & 6,000 tracks
await test('Round 6 #4: GLTFExporter exports 1,000 nodes + 6,000 animation tracks in O(T + N) (< 750ms)', () => withDomStub(async () => {
  const sc = new THREE.Scene();
  const tracks = [];
  for (let i = 0; i < 1000; i++) {
    const g = new THREE.Object3D();
    g.name = `Node_${i}`;
    sc.add(g);
    tracks.push(
      new THREE.VectorKeyframeTrack(`Node_${i}.position`, [0, 1], [0, 0, 0, 1, 0, 0]),
      new THREE.QuaternionKeyframeTrack(`Node_${i}.quaternion`, [0, 1], [0, 0, 0, 1, 0, 0, 0, 1]),
      new THREE.VectorKeyframeTrack(`Node_${i}.scale`, [0, 1], [1, 1, 1, 1, 1, 1]),
      new THREE.VectorKeyframeTrack(`Node_${i}.position`, [0, 1], [0, 0, 0, 0, 1, 0]),
      new THREE.QuaternionKeyframeTrack(`Node_${i}.quaternion`, [0, 1], [0, 0, 0, 1, 0, 0, 0, 1]),
      new THREE.VectorKeyframeTrack(`Node_${i}.scale`, [0, 1], [1, 1, 1, 2, 2, 2]),
    );
  }
  const clip = new THREE.AnimationClip('StressAnim', 1.0, tracks);
  const exporter = new GLTFExporter();
  const t0 = performance.now();
  const gltf = await new Promise((resolve, reject) => {
    exporter.parse(sc, resolve, reject, { binary: false, animations: [clip] });
  });
  const ms = performance.now() - t0;
  console.log(`       [bench] GLTFExporter 1000 nodes / 6000 tracks = ${ms.toFixed(1)}ms`);
  assert.ok(gltf.animations && gltf.animations[0].channels.length === 6000, 'all 6000 animation channels must export');
  assert.ok(ms < 750, `GLTFExporter 1000 nodes / 6000 tracks took ${ms.toFixed(1)}ms (expected < 750ms)`);
}));

// 24. Round 6 Opt #5: Rust full pack zero-concat + InstancedMesh fast refit (5,000 cubes)
await test('Round 6 #5: Rust pack & refit 5,000 instanced cubes fast (< 120ms each) with exact parity', () => {
  const sc = new THREE.Scene();
  const cam = new THREE.PerspectiveCamera(45, 1, 0.1, 1000);
  cam.position.set(0, 10, 40);
  const box = new THREE.BoxGeometry(1, 1, 1);
  const mat = new THREE.MeshStandardMaterial({ color: 0x88aa44 });
  const N = 5000;
  const inst = new THREE.InstancedMesh(box, mat, N);
  const m = new THREE.Matrix4();
  for (let i = 0; i < N; i++) {
    m.makeTranslation((i % 100) * 1.5, Math.floor(i / 100) * 1.5, 0);
    inst.setMatrixAt(i, m);
  }
  inst.instanceMatrix.needsUpdate = true;
  sc.add(inst);

  const t0 = performance.now();
  const packed = packSceneForRust({ scene: sc, camera: cam, width: 64, height: 64 });
  const packMs = performance.now() - t0;

  const t1 = performance.now();
  const refit = packSceneGeometryForRefit({ scene: sc, camera: cam, width: 64, height: 64, prevPacked: packed });
  const refitMs = performance.now() - t1;

  console.log(`       [bench] Rust 5000 instanced cubes (60k tris): fullPack=${packMs.toFixed(1)}ms, refit=${refitMs.toFixed(1)}ms`);
  assert.ok(refit && refit.refitOnly === true);
  assert.strictEqual(packed.triCount, N * 12);
  assert.strictEqual(refit.pos.length, packed.pos.length);
  for (let i = 0; i < 60; i++) {
    assert.ok(Math.abs(refit.pos[i] - packed.pos[i]) < 1e-5);
  }
  assert.ok(packMs < 120, `5000-cube fullPack took ${packMs.toFixed(1)}ms (expected < 120ms)`);
  assert.ok(refitMs < 120, `5000-cube refit took ${refitMs.toFixed(1)}ms (expected < 120ms)`);
});

// 25. Round 6 Opt #6: CAD indexGeometry O(1) fast path for already-indexed high-poly geometry
await test('Round 6 #6: indexGeometry O(1) fast path for already-indexed geometry (< 5ms, zero clone)', () => {
  const hiPoly = new THREE.SphereGeometry(1, 256, 256); // ~131k tris, ~393k indices
  const t0 = performance.now();
  const out = indexGeometry(hiPoly);
  const ms = performance.now() - t0;
  console.log(`       [bench] indexGeometry already-indexed (${hiPoly.index.count} indices) = ${ms.toFixed(3)}ms`);
  assert.strictEqual(out, hiPoly, 'already-indexed geometry without forceReindex must return directly via O(1) fast path');
  assert.ok(ms < 5, `indexGeometry fast path took ${ms.toFixed(2)}ms (expected < 5ms)`);
  hiPoly.dispose();
});

// 26. Round 6 Opt #8: inspectSceneBudget accounts for _rotatedEquirectTarget VRAM
await test('Round 6 #8: inspectSceneBudget counts scene.userData._rotatedEquirectTarget VRAM', () => {
  const sc = new THREE.Scene();
  const baseEnv = new THREE.DataTexture(new Uint16Array(512 * 256 * 4), 512, 256, THREE.RGBAFormat, THREE.HalfFloatType);
  sc.environment = baseEnv;
  const bBefore = inspectSceneBudget(sc);
  const rotRt = new THREE.WebGLRenderTarget(1024, 512, { type: THREE.HalfFloatType, format: THREE.RGBAFormat });
  sc.userData._rotatedEquirectTarget = rotRt;
  const bAfter = inspectSceneBudget(sc);
  const deltaMB = bAfter.envVramMB - bBefore.envVramMB;
  console.log(`       [bench] env VRAM before=${bBefore.envVramMB.toFixed(2)}MB, with _rotatedEquirectTarget=${bAfter.envVramMB.toFixed(2)}MB (+${deltaMB.toFixed(2)}MB)`);
  assert.ok(deltaMB >= 3.5 && deltaMB <= 5.0, `1024x512 HalfFloat rotated target should add ~4.0 MB, got +${deltaMB.toFixed(2)}MB`);
  baseEnv.dispose();
  rotRt.dispose();
});

// 27. Round 7 High #1: Cache key preserves rainStreaks/streakFrequency/microGrain/frameWidth without colliding
await test('Round 7 High #1: Procedural cache key distinguishes rainStreaks, streakFrequency, microGrain & frameWidth', () => {
  const client = new ProceduralTextureClient();
  const kRain1 = client.getCacheKey('stucco_plaster', 256, 256, { seed: 42, rainStreaks: 0.1 });
  const kRain2 = client.getCacheKey('stucco_plaster', 256, 256, { seed: 42, rainStreaks: 0.9 });
  assert.notStrictEqual(kRain1, kRain2, 'rainStreaks 0.1 vs 0.9 must produce distinct cache keys');

  const kFreq1 = client.getCacheKey('stucco_plaster', 256, 256, { seed: 42, streakFrequency: 4 });
  const kFreq2 = client.getCacheKey('stucco_plaster', 256, 256, { seed: 42, streakFrequency: 12 });
  assert.notStrictEqual(kFreq1, kFreq2, 'streakFrequency must affect cache key');

  const kMicro1 = client.getCacheKey('stucco_plaster', 256, 256, { seed: 42, microGrain: 0.1 });
  const kMicro2 = client.getCacheKey('stucco_plaster', 256, 256, { seed: 42, microGrain: 0.8 });
  assert.notStrictEqual(kMicro1, kMicro2, 'microGrain must affect cache key');

  const kFrame1 = client.getCacheKey('stained_mosaic', 256, 256, { seed: 42, frameWidth: 0.04 });
  const kFrame2 = client.getCacheKey('stained_mosaic', 256, 256, { seed: 42, frameWidth: 0.2 });
  assert.notStrictEqual(kFrame1, kFrame2, 'frameWidth must affect cache key');

  // Non-pixel caller options still deduplicate cleanly
  const kSame1 = client.getCacheKey('stucco_plaster', 256, 256, { seed: 42, rainStreaks: 0.5, clearcoat: 0.9, materialName: 'A' });
  const kSame2 = client.getCacheKey('stucco_plaster', 256, 256, { seed: 42, rainStreaks: 0.5, clearcoat: 0.1, materialName: 'B' });
  assert.strictEqual(kSame1, kSame2, 'non-pixel options must still deduplicate');
});

// 28. Round 7 High #2: RenderKernel.refitScene & computePackedContentKey reject material/UV edits on same triCount
await test('Round 7 High #2: RenderKernel.refitScene returns false on material/UV change with same 12 tris', async () => {
  const sc = new THREE.Scene();
  const cam = new THREE.PerspectiveCamera(45, 1, 0.1, 100);
  cam.position.set(0, 0, 5);
  const mat = new THREE.MeshStandardMaterial({ color: 0xff0000, emissive: 0xff0000, emissiveIntensity: 1 });
  const mesh = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), mat);
  sc.add(mesh);

  const kernel = await RenderKernel.create();
  const pRed = packSceneForRust({ scene: sc, camera: cam, width: 32, height: 32 });
  kernel.loadScene(pRed);

  // Pure transform change: refitScene MUST return true
  mesh.position.x = 0.5;
  const pMoved = packSceneForRust({ scene: sc, camera: cam, width: 32, height: 32 });
  assert.strictEqual(kernel.refitScene(pMoved), true, 'pure transform change must succeed in refitScene');

  // Material change (same 12 triangles!): refitScene MUST return false so caller reloads materials!
  mat.color.setHex(0x00ff00);
  mat.emissive.setHex(0x00ff00);
  const pGreen = packSceneForRust({ scene: sc, camera: cam, width: 32, height: 32 });
  assert.notStrictEqual(computePackedContentKey(pRed), computePackedContentKey(pGreen), 'material edit must change content key');
  assert.strictEqual(kernel.refitScene(pGreen), false, 'material change with identical triCount must be rejected by refitScene');

  // Reload green, then mutate UV on same 12 triangles: refitScene MUST return false
  kernel.loadScene(pGreen);
  mesh.geometry.attributes.uv.setX(0, 0.77);
  mesh.geometry.attributes.uv.needsUpdate = true;
  const pUv = packSceneForRust({ scene: sc, camera: cam, width: 32, height: 32 });
  assert.strictEqual(kernel.refitScene(pUv), false, 'UV edit with identical triCount must be rejected by refitScene');
});

// 29. Round 7 Medium: Multi-material Combined Bake resolves per-region materials (not mats[0])
await test('Round 7 Medium: Combined bake evaluates per-group materials on multi-material mesh', async () => {
  // Build a 2-quad plane mapped across U=[0,0.5] (mat 0 = bright red) and U=[0.5,1.0] (mat 1 = bright blue)
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute([
    -1, -1, 0,  0, -1, 0,  0, 1, 0,
    -1, -1, 0,  0,  1, 0, -1, 1, 0,
     0, -1, 0,  1, -1, 0,  1, 1, 0,
     0, -1, 0,  1,  1, 0,  0, 1, 0,
  ], 3));
  geo.setAttribute('normal', new THREE.Float32BufferAttribute([
    0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1,
    0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1,
  ], 3));
  geo.setAttribute('uv', new THREE.Float32BufferAttribute([
    0.0, 0.0, 0.5, 0.0, 0.5, 1.0,
    0.0, 0.0, 0.5, 1.0, 0.0, 1.0,
    0.5, 0.0, 1.0, 0.0, 1.0, 1.0,
    0.5, 0.0, 1.0, 1.0, 0.5, 1.0,
  ], 2));
  geo.addGroup(0, 6, 0);
  geo.addGroup(6, 6, 1);

  const matRed = new THREE.MeshStandardMaterial({ color: 0xff0000, emissive: 0xff0000, emissiveIntensity: 1.0 });
  const matBlue = new THREE.MeshStandardMaterial({ color: 0x0000ff, emissive: 0x0000ff, emissiveIntensity: 1.0 });
  const mesh = new THREE.Mesh(geo, [matRed, matBlue]);
  const sc = new THREE.Scene();
  sc.add(mesh);

  const res = await bakeMeshTexture({ mesh, scene: sc, mode: 'combined', width: 32, height: 32, samples: 4, threads: 1, applyToMaterial: false });
  const rgba = res.rgba;
  const pxLeft = (16 * 32 + 8) * 4;
  const pxRight = (16 * 32 + 24) * 4;
  assert.ok(rgba[pxLeft] > 180 && rgba[pxLeft + 2] < 40, `left half should bake red, got [${rgba[pxLeft]},${rgba[pxLeft + 1]},${rgba[pxLeft + 2]}]`);
  assert.ok(rgba[pxRight + 2] > 180 && rgba[pxRight] < 40, `right half should bake blue (not mat[0] red), got [${rgba[pxRight]},${rgba[pxRight + 1]},${rgba[pxRight + 2]}]`);
});

// 30. Round 7 Medium: Per-vertex colors interpolated (not averaged), NearestFilter, lightMap & GPU UV1/vcol export
await test('Round 7 Medium: Per-vertex colors, NearestFilter, lightMap (MAT_STRIDE=56) & GPU TriAttr UV1/vcol export', async () => {
  assert.strictEqual(MAT_STRIDE, 56);
  // A) Per-vertex color gradient: left red -> right blue
  const sc = new THREE.Scene();
  const cam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0.1, 10);
  cam.position.set(0, 0, 2);
  cam.lookAt(0, 0, 0);
  const g = new THREE.PlaneGeometry(2, 2);
  // PlaneGeometry vertex order: TL(0), TR(1), BL(2), BR(3)
  g.setAttribute('color', new THREE.Float32BufferAttribute([
    1, 0, 0,  0, 0, 1,
    1, 0, 0,  0, 0, 1,
  ], 3));
  g.setAttribute('uv1', new THREE.Float32BufferAttribute([
    0.1, 0.2,  0.9, 0.2,
    0.1, 0.8,  0.9, 0.8,
  ], 2));
  const lmTex = new THREE.DataTexture(new Uint8Array([255, 255, 255, 255]), 1, 1, THREE.RGBAFormat);
  lmTex.magFilter = THREE.NearestFilter;
  lmTex.channel = 1;
  lmTex.needsUpdate = true;
  const mat = new THREE.MeshPhysicalMaterial({
    color: 0xffffff,
    vertexColors: true,
    roughness: 1.0,
    metalness: 0.0,
    lightMap: lmTex,
    lightMapIntensity: 1.0,
  });
  sc.add(new THREE.Mesh(g, mat));

  const packed = packSceneForRust({ scene: sc, camera: cam, width: 32, height: 16 });
  assert.ok(packed.vcols && packed.vcols.length === packed.triCount * 3, 'vcols must be packed per triangle vertex');
  assert.ok(packed.mats[48] >= 0, 'MAT_STRIDE row[48] must pack lightMap texture id');
  // Verify NearestFilter bit (256) in texMetas flags AND bit 16 in WebGPU buildTextureAtlas uvOff.w
  const lmId = packed.mats[48];
  const flags = packed.textures.metas[lmId * 10 + 3];
  assert.ok((flags & 256) !== 0, 'NearestFilter must set bit 8 (256) in texture meta flags');
  const atlas = buildTextureAtlas(packed.textures);
  const uvOff = atlas.uniformData.subarray(256 * 8, 256 * 12);
  assert.strictEqual(uvOff[lmId * 4 + 2], 1, 'WebGPU atlas uvOff.z must carry UV channel=1');
  assert.ok((uvOff[lmId * 4 + 3] & 16) !== 0, 'WebGPU atlas uvOff.w must carry NearestFilter bit 16');

  // Verify Rust CPU renders distinct red-to-blue gradient (from per-vertex color * lightMap, 0 scene lights!)
  // At x=2/32, linear RGB ≈ (0.92, 0, 0.08) -> sRGB ≈ [246, 0, 80] (NOT flat average [188, 0, 188]!)
  const rendered = await renderRust(packed, { width: 32, height: 16, samples: 4, denoise: false, tonemap: 'linear' });
  const oL = (8 * 32 + 2) * 4;
  const oR = (8 * 32 + 29) * 4;
  assert.ok(rendered.rgba[oL] > 200 && rendered.rgba[oL] > rendered.rgba[oL + 2] * 2, `left vertex must be red-dominant, got [${rendered.rgba[oL]},${rendered.rgba[oL + 1]},${rendered.rgba[oL + 2]}]`);
  assert.ok(rendered.rgba[oR + 2] > 200 && rendered.rgba[oR + 2] > rendered.rgba[oR] * 2, `right vertex must be blue-dominant (not flat average), got [${rendered.rgba[oR]},${rendered.rgba[oR + 1]},${rendered.rgba[oR + 2]}]`);

  // Verify NearestFilter sampling in Rust WASM (2x1 black/white tex with NearestFilter sampled near center has sharp boundary, not 50% gray)
  const scN = new THREE.Scene();
  const bwTex = new THREE.DataTexture(new Uint8Array([0, 0, 0, 255, 255, 255, 255, 255]), 2, 1, THREE.RGBAFormat);
  bwTex.magFilter = THREE.NearestFilter;
  bwTex.wrapS = THREE.ClampToEdgeWrapping;
  bwTex.needsUpdate = true;
  scN.add(new THREE.Mesh(new THREE.PlaneGeometry(2, 2), new THREE.MeshStandardMaterial({ color: 0xffffff, emissive: 0xffffff, emissiveMap: bwTex, map: bwTex })));
  const pN = packSceneForRust({ scene: scN, camera: cam, width: 16, height: 8 });
  const rN = await renderRust(pN, { width: 16, height: 8, samples: 4, denoise: false, tonemap: 'linear' });
  // Pixel x=7 (u=0.46875): bilinear blends 0 and 255 (~112); NearestFilter stays pure black (0)!
  const pxMidL = (4 * 16 + 7) * 4;
  const pxMidR = (4 * 16 + 8) * 4;
  assert.ok(rN.rgba[pxMidL] < 15, `NearestFilter left of boundary must stay pure black, got ${rN.rgba[pxMidL]}`);
  assert.ok(rN.rgba[pxMidR] > 230, `NearestFilter right of boundary must stay pure white, got ${rN.rgba[pxMidR]}`);
});

// 31. Round 7 Medium: ShaderGraph Fresnel->alpha alphaHash/alphaTest, UVMap.channel topology invalidation, SMOOTH_MIN UI & IOR 2.5 schema
await test('Round 7 Medium: Fresnel->alpha alphaHash, UVMap.channel topology rev, SMOOTH_MIN UI & IOR 2.5 schema', () => {
  // Fresnel -> alpha uses normal -> late branch must defer early alphatest/alphahash & emit both late ALPHATEST + USE_ALPHAHASH
  const g = ShaderGraph.createDefault();
  const fr = g.addNode('Fresnel', 0, 0, { ior: 1.5 });
  const bsdf = findNode(g, 'PrincipledBSDF');
  g.connect(fr.id, 'fac', bsdf.id, 'alpha');
  const mat = new THREE.MeshStandardMaterial({ alphaHash: true, alphaTest: 0.5 });
  applyShaderGraphToMaterial(mat, g);
  const sh = {
    uniforms: {},
    vertexShader: '#include <common>\n#include <begin_vertex>\n',
    fragmentShader: '#include <common>\n#include <alphatest_fragment>\n#include <alphahash_fragment>\n#include <emissivemap_fragment>\n',
  };
  mat.onBeforeCompile(sh);
  assert.ok(!sh.fragmentShader.includes('#include <alphatest_fragment>'), 'early alphatest_fragment must be deferred when normal-dependent graph drives alpha');
  assert.ok(!sh.fragmentShader.includes('#include <alphahash_fragment>'), 'early alphahash_fragment must be deferred when normal-dependent graph drives alpha');
  assert.ok(sh.fragmentShader.includes('getAlphaHashThreshold( vPosition )'), 'late alpha block must reproduce Three.js alphaHash discard');

  // UVMap.channel change bumps topologyRevision
  const gUv = ShaderGraph.createDefault();
  const uvN = gUv.addNode('UVMap', 0, 0, { channel: 0 });
  const revBefore = gUv.topologyRevision;
  gUv.updateNodeProps(uvN.id, { channel: 1 });
  assert.strictEqual(gUv.topologyRevision, revBefore + 1, 'changing UVMap.channel must invalidate topologyRevision');

  // SMOOTH_MIN in ShaderNodeEditor UI dropdown + UVMap channel control
  const editorSrc = fs.readFileSync(new URL('../js/ui/shader-node-editor.js', import.meta.url), 'utf8');
  assert.ok(editorSrc.includes("'SMOOTH_MIN'"), 'ShaderNodeEditor Math dropdown must include SMOOTH_MIN');
  assert.ok(editorSrc.includes("node.type === 'UVMap'"), 'ShaderNodeEditor must expose UVMap channel selector');

  // agent-manifest material.set & material.create IOR schema max = 2.5
  const matSetDef = API_TOOL_DEFS.find((d) => d.id === 'material.set');
  const matCreateDef = API_TOOL_DEFS.find((d) => d.id === 'material.create');
  assert.strictEqual(matSetDef.params[1].properties.ior.maximum, 2.5, 'material.set schema IOR maximum must match runtime (2.5)');
  assert.strictEqual(matCreateDef.params[1].properties.ior.maximum, 2.5, 'material.create schema IOR maximum must match runtime (2.5)');
});

// 32. Round 7 Medium: AgentTx byte estimate (format/mip/material/skeleton) & MaterialStudio legacy cache clean disposal/bytes
await test('Round 7 Medium: AgentTx byte estimate includes format/mip/material/skeleton & legacy cache has zero byte drift', () => withDomStub(async () => {
  // AgentTx: FloatType texture + mipmaps + material + SkinnedMesh skeleton
  const sc = new THREE.Scene();
  const sm = new SceneManager(sc);
  const agent = await createAgent({ scene: sc, sceneManager: sm, engine: { scene: sc, renderer: { capabilities: { maxTextureSize: 4096 } }, camera: new THREE.PerspectiveCamera(), requestRender() {}, markShadowDirty() {} } });
  const hdrTex = new THREE.DataTexture(new Float32Array(32 * 32 * 4), 32, 32, THREE.RGBAFormat, THREE.FloatType);
  hdrTex.generateMipmaps = true;
  const bone = new THREE.Bone();
  const skel = new THREE.Skeleton([bone]);
  const skinned = new THREE.SkinnedMesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial({ map: hdrTex }));
  skinned.add(bone);
  skinned.bind(skel);
  const begun = await agent.tx.begin('Add Skinned HDR Mesh');
  sm.addObject(skinned, null, false, false);
  await agent.tx.commit(begun.data.txId);
  const cmd = sm.undoStack[sm.undoStack.length - 1];
  // 32x32 FloatType RGBA = 16384 B * 1.33 mip (~21791) + material(2048) + geometry + skeleton
  assert.ok(cmd.bytes > 20000, `AgentTx bytes (${cmd.bytes}) must account for FloatType BPP, mipmaps, material, geometry & skeleton`);

  // Legacy cache: >32 entries evicts & disposes cleanly with exact tracked byte sum
  const ms = new MaterialStudio({ THREE });
  ms._maxTextureCacheEntries = 4;
  let disposedCount = 0;
  const origDispose = THREE.Texture.prototype.dispose;
  THREE.Texture.prototype.dispose = function (...args) {
    disposedCount++;
    return origDispose.apply(this, args);
  };
  try {
    for (let i = 0; i < 6; i++) {
      ms.generateNoiseMap({ width: 64, height: 64, seed: 100 + i });
    }
    let expectedBytes = 0;
    for (const entry of ms._textureCache.values()) expectedBytes += entry.__cacheBytes || 0;
    assert.strictEqual(ms._textureCacheBytes, expectedBytes, 'legacy cache bytes must match exact sum of resident entries');
    assert.ok(disposedCount >= 2, `evicted legacy entries must be disposed (disposed=${disposedCount})`);
    ms.clearTextureCache();
    assert.strictEqual(ms._textureCacheBytes, 0);
  } finally {
    THREE.Texture.prototype.dispose = origDispose;
  }
}));

// 33. Round 8 #1 & #4: SceneManager texture history liveness, Inspector undo/UI sync & a11y contracts
await test('Round 8 #1 & #4: Texture history liveness + Inspector undo/sync + UI a11y + normal rotation guard', () => withDomStub(async () => {
  const sc = new THREE.Scene();
  const sm = new SceneManager(sc);
  const removedTex = new THREE.DataTexture(new Uint8Array([255, 0, 0, 255]), 1, 1);
  const addedTex = new THREE.DataTexture(new Uint8Array([0, 255, 0, 255]), 1, 1);
  const mesh = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial({ map: addedTex }));
  sm.addObject(mesh, null, false, false);
  sm.recordExecutedCommand({
    description: 'Swap Texture',
    object: mesh,
    oldTextures: [removedTex],
    newTextures: [addedTex],
    execute() { mesh.material.map = addedTex; },
    undo() { mesh.material.map = removedTex; },
  });
  assert.strictEqual(sm._isTextureLiveInHistory(removedTex), true, 'removedTex in cmd.oldTextures must stay live in history');
  assert.strictEqual(sm._isTextureLiveInHistory(addedTex), true, 'addedTex in cmd.newTextures must stay live in history');
  sm.clearHistory();
  assert.strictEqual(sm._isTextureLiveInHistory(removedTex), false, 'removedTex must no longer be live after clearHistory');

  const inspSrc = fs.readFileSync(new URL('../js/ui/inspector.js', import.meta.url), 'utf8');
  assert.ok(inspSrc.includes("historyChanged") && inspSrc.includes("action === 'undo'") && inspSrc.includes("action === 'redo'"),
    'Inspector must re-render synchronously on undo/redo historyChanged');
  for (const selector of ['#mat-alpha-test', '#mat-user-normal-scale', '#mat-tile-u', '#mat-tex-rot']) {
    assert.ok(inspSrc.includes(`bindUndoableControl`) && inspSrc.includes(selector),
      `Inspector must bind ${selector} with undo support`);
  }
  assert.ok(inspSrc.includes("slot !== 'normalMap'") && inspSrc.includes('#mat-tex-rot-warning'),
    'Inspector texture rotation must keep normalMap unrotated and show warning');
  assert.ok(inspSrc.includes('bindUndoableControl(sliderBump'),
    'Inspector procedural bump slider must be undoable');
  assert.ok(inspSrc.includes("role=\"tab\""), 'Inspector property tabs must have role="tab"');

  const cssSrc = fs.readFileSync(new URL('../css/blender-theme.css', import.meta.url), 'utf8');
  const sliderBlock = cssSrc.slice(cssSrc.indexOf('.prop-slider {'), cssSrc.indexOf('.prop-slider {') + 350);
  assert.ok(!sliderBlock.includes('outline: none'), '.prop-slider must not suppress keyboard focus outline');
  assert.ok(cssSrc.includes(':focus-visible'), 'Theme stylesheet must style :focus-visible rings');

  const htmlSrc = fs.readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  assert.ok(htmlSrc.includes('role="tablist"') && htmlSrc.includes('class="dock-tab active"') && htmlSrc.includes('role="tab" tabindex="0"'),
    'Bottom dock tabs must expose ARIA tablist/tab semantics');

  const shelfSrc = fs.readFileSync(new URL('../js/ui/material-shelf.js', import.meta.url), 'utf8');
  assert.ok(shelfSrc.includes("setAttribute('role', 'button')") && shelfSrc.includes('card.tabIndex = 0') && shelfSrc.includes('#shelf-slot-select'),
    'MaterialShelf cards must be keyboard focusable and expose multi-slot selector');

  const sgSrc = fs.readFileSync(new URL('../js/ui/shader-node-editor.js', import.meta.url), 'utf8');
  assert.ok(sgSrc.includes('#sg-slot-select') && sgSrc.includes('ArrowRight:') && sgSrc.includes('el.tabIndex = 0'),
    'ShaderNodeEditorUI must support slot selection and keyboard node/socket navigation');
}));

// 34. Round 8 #2: Multi-material slot safety across MaterialStudio & Texture Baker
await test('Round 8 #2: MaterialStudio.applyPreset & bakeMeshTexture preserve multi-material slots', () => withDomStub(() => {
  const sc = new THREE.Scene();
  const sm = new SceneManager(sc);
  const mat0 = new THREE.MeshStandardMaterial({ name: 'SlotZero', color: 0xff0000 });
  const mat1 = new THREE.MeshStandardMaterial({ name: 'SlotOne', color: 0x00ff00 });
  const geom = new THREE.BoxGeometry(1, 1, 1);
  geom.clearGroups();
  geom.addGroup(0, 18, 0);
  geom.addGroup(18, 18, 1);
  const mesh = new THREE.Mesh(geom, [mat0, mat1]);
  sc.add(mesh);

  const ms = new MaterialStudio(sm, { requestRender() {} });
  ms.applyPreset(mesh, 'chrome_mirror', { slotIndex: 1, recordHistory: true });
  assert.ok(Array.isArray(mesh.material) && mesh.material.length === 2,
    'applyPreset must preserve multi-material array length');
  assert.strictEqual(mesh.material[0], mat0, 'applyPreset on slot 1 must not clobber slot 0');
  assert.notStrictEqual(mesh.material[1], mat1, 'applyPreset on slot 1 must update slot 1');

  const bakerSrc = fs.readFileSync(new URL('../js/render/texture-baker.js', import.meta.url), 'utf8');
  assert.ok(bakerSrc.includes('slotIndex = null') && bakerSrc.includes('mesh.material[mIdx]'),
    'bakeMeshTexture must target resolved multi-material slot index');
}));

// 35. Round 8 #3: Metalness + DataTexture roughness packing, Alpha MASK GLTF export, setMap flipY, Preset mipmaps
await test('Round 8 #3: Export packing preserves metalness=0.8 with DataTexture roughnessMap, Alpha MASK, setMap flipY & mipmaps', () => withDomStub(async () => {
  // 35a. metalness: 0.8 + DataTexture roughnessMap -> B=255 (1.0*255) & G=roughness (not roughness values in B)
  const roughBytes = new Uint8Array([
    0, 64, 0, 255,
    0, 220, 0, 255,
    0, 100, 0, 255,
    0, 180, 0, 255,
  ]);
  const roughTex = new THREE.DataTexture(roughBytes, 2, 2, THREE.RGBAFormat);
  roughTex.needsUpdate = true;
  const exportMat = new THREE.MeshStandardMaterial({
    name: 'MetalRoughMat',
    metalness: 0.8,
    roughness: 1.0,
    roughnessMap: roughTex,
  });
  const mesh = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), exportMat);
  const exporter = new StudioExporter({ scene: new THREE.Scene(), showToast() {} });
  const restore = exporter._prepareOptimizedGltfExport(mesh, { textureFormat: 'auto', deduplicateMaterials: false });
  try {
    assert.ok(mesh.material.metalnessMap, 'metalnessMap must be populated when metalness > 0 with roughnessMap');
    assert.strictEqual(mesh.material.metalnessMap, mesh.material.roughnessMap,
      'metalnessMap and roughnessMap must share the packed DataTexture');
    const packedData = mesh.material.metalnessMap.image.data;
    assert.ok(packedData && packedData.length === 16, 'packed DataTexture must have 2x2 RGBA data');
    for (let i = 0; i < 4; i++) {
      assert.strictEqual(packedData[i * 4 + 2], 255,
        `packed metalness (B channel, texel ${i}) must be 255 (NOT roughness ${roughBytes[i * 4 + 1]})`);
      assert.strictEqual(packedData[i * 4 + 1], roughBytes[i * 4 + 1],
        `packed roughness (G channel, texel ${i}) must match source roughness`);
    }
  } finally {
    restore();
  }

  // 35b. Alpha cutout (alphaTest: 0.5, opacity: 1, even if transparent: true) exports alphaMode: 'MASK'
  const cutoutMap = new THREE.DataTexture(new Uint8Array([255, 255, 255, 255]), 1, 1, THREE.RGBAFormat);
  const alphaTex = new THREE.DataTexture(new Uint8Array([0, 255, 0, 255]), 1, 1, THREE.RGBAFormat);
  cutoutMap.needsUpdate = true;
  alphaTex.needsUpdate = true;
  const maskMesh = new THREE.Mesh(
    new THREE.PlaneGeometry(1, 1),
    new THREE.MeshStandardMaterial({
      name: 'CutoutMask',
      map: cutoutMap,
      alphaMap: alphaTex,
      alphaTest: 0.5,
      transparent: true,
      opacity: 1.0,
    })
  );
  const gltfExporter = new GLTFExporter();
  const gltfJson = await gltfExporter.parseAsync(maskMesh, { binary: false });
  assert.strictEqual(gltfJson.materials[0].alphaMode, 'MASK',
    `alphaTest > 0 opaque cutout must export alphaMode=MASK, got ${gltfJson.materials[0].alphaMode}`);
  assert.ok(Math.abs(gltfJson.materials[0].alphaCutoff - 0.5) < 1e-4,
    `alphaCutoff must be preserved as 0.5, got ${gltfJson.materials[0].alphaCutoff}`);

  // 35c. agent.material.setMap defaults to flipY=true matching material.ingest
  const sc = new THREE.Scene();
  const sm = new SceneManager(sc);
  const imgTex = new THREE.DataTexture(new Uint8Array([255, 255, 255, 255]), 1, 1);
  imgTex.flipY = true;
  imgTex.needsUpdate = true;
  const agentMat = new THREE.MeshStandardMaterial({ name: 'SetMapMat', map: imgTex });
  const agentMesh = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), agentMat);
  agentMesh.name = 'SetMapMesh';
  sc.add(agentMesh);
  const agent = await createAgent({ scene: sc, sceneManager: sm, engine: { scene: sc, renderer: { capabilities: { maxTextureSize: 4096 } }, camera: new THREE.PerspectiveCamera(), requestRender() {}, markShadowDirty() {} } });
  const foundSet = await agent.scene.find({ name: 'SetMapMesh' });
  const setTargetId = foundSet.data?.[0]?.agentId || foundSet.data?.[0]?.id;
  const listedSet = await agent.material.listMaps(setTargetId);
  const srcTexId = listedSet.data?.baseColor?.[0]?.textureId;
  assert.ok(srcTexId, 'expected source textureId for setMap test');
  const texRes = await agent.material.setMap(setTargetId, 'baseColor', srcTexId);
  assert.strictEqual(texRes.ok, true, `setMap must succeed: ${texRes.error || ''}`);
  assert.strictEqual(agentMesh.material.map.flipY, true, 'material.setMap must default flipY=true to match material.ingest');
  const texResExplicitFalse = await agent.material.setMap(setTargetId, 'baseColor', srcTexId, { flipY: false });
  assert.strictEqual(texResExplicitFalse.ok, true);
  assert.strictEqual(agentMesh.material.map.flipY, false, 'explicit flipY=false option must still be honored');

  // 35d. Preset DataTextures enable trilinear mipmaps & anisotropy
  const woodMat = buildPBRPresetMaterial(THREE, 'wood_polished');
  assert.ok(woodMat.map, 'wood_polished preset must produce map');
  assert.strictEqual(woodMat.map.minFilter, THREE.LinearMipmapLinearFilter,
    'preset DataTexture must use LinearMipmapLinearFilter to avoid shimmer');
  assert.strictEqual(woodMat.map.generateMipmaps, true,
    'preset DataTexture must enable generateMipmaps');
}));

// 36. Round 9 Lighting: RectAreaLight LTC init & aim, Spot/Dir glTF KHR_lights_punctual, EnvIntensity scaling, Rust decay/noShadow
await test('Round 9 Lighting: RectAreaLight LTC + aim, glTF light/camera export, EnvIntensity scaling & Rust decay/noShadow', () => withDomStub(async () => {
  const sc = new THREE.Scene();
  const sm = new SceneManager(sc);
  const studio = new RapidStudio();
  studio.init({ scene: sc, sceneManager: sm, engine: { scene: sc, requestRender() {}, markShadowDirty() {} } });

  // 36a. RectAreaLight initializes LTC tables and aims local -Z directly at target (NOT 180° backwards)
  const area = studio.addLight({
    type: 'area', name: 'KeySoftbox',
    x: 0, y: 4, z: 4, targetX: 0, targetY: 0, targetZ: 0,
    width: 3, height: 2, intensity: 6,
  });
  assert.ok(THREE.UniformsLib?.LTC_FLOAT_1?.isDataTexture, 'RectAreaLightUniformsLib.init() must populate LTC_FLOAT_1');
  assert.ok(THREE.UniformsLib?.LTC_FLOAT_2?.isDataTexture, 'RectAreaLightUniformsLib.init() must populate LTC_FLOAT_2');
  assert.ok(THREE.UniformsLib?.LTC_HALF_1?.isDataTexture, 'RectAreaLightUniformsLib.init() must populate LTC_HALF_1');
  assert.ok(THREE.UniformsLib?.LTC_HALF_2?.isDataTexture, 'RectAreaLightUniformsLib.init() must populate LTC_HALF_2');
  area.updateMatrixWorld(true);
  const areaNormal = new THREE.Vector3(0, 0, -1).applyQuaternion(area.getWorldQuaternion(new THREE.Quaternion())).normalize();
  const toOrigin = new THREE.Vector3(0, 0, 0).sub(area.position).normalize();
  assert.ok(areaNormal.dot(toOrigin) > 0.999,
    `RectAreaLight emission normal must point at target (dot=${areaNormal.dot(toOrigin).toFixed(4)})`);

  // 36b. SpotLight & DirectionalLight aim via light.lookAt + child target at (0,0,-1) -> zero GLTFExporter direction warning
  const spot = studio.addLight({
    type: 'spot', name: 'HeroSpot',
    x: 3, y: 5, z: 3, targetX: 0, targetY: 0, targetZ: 0,
    spotAngleDeg: 35, spotBlend: 0.4, intensity: 12,
  });
  assert.strictEqual(spot.target.parent, spot, 'SpotLight target must be child of light');
  assert.ok(Math.abs(spot.target.position.x) < 1e-5 && Math.abs(spot.target.position.y) < 1e-5 && spot.target.position.z < 0,
    'SpotLight target must sit on local -Z axis for KHR_lights_punctual');
  assert.ok(spot.target.getWorldPosition(new THREE.Vector3()).distanceTo(new THREE.Vector3(0, 0, 0)) < 1e-4,
    'SpotLight target world position must match exact target coordinates');
  const sun = studio.addLight({
    type: 'directional', name: 'HeroSun',
    x: 6, y: 10, z: 6, targetX: 0, targetY: 0, targetZ: 0, intensity: 3,
  });
  assert.strictEqual(sun.shadow.mapSize.width, 2048, 'New DirectionalLight must default to 2048 shadow map');
  assert.strictEqual(sun.shadow.camera.right, 12, 'New DirectionalLight must default to [-12, 12] frustum');
  studio.configureLight(sun, { shadowFrustumSize: 40, shadowNormalBias: 0.04, sunAngleDeg: 2.0 });
  assert.strictEqual(sun.shadow.camera.right, 20, 'shadowFrustumSize must update DirectionalLight frustum');
  assert.ok(Math.abs(sun.shadow.normalBias - 0.04) < 1e-6);

  const exportScene = new THREE.Scene();
  const exportCam = new THREE.PerspectiveCamera(45, 16 / 9, 0.1, 500);
  exportCam.name = 'HeroCamera';
  exportScene.add(exportCam);
  exportScene.add(spot);
  const warnings = [];
  const origWarn = console.warn;
  console.warn = (...a) => warnings.push(a.join(' '));
  let gltfJson;
  try {
    gltfJson = await new GLTFExporter().parseAsync(exportScene, { binary: false });
  } finally {
    console.warn = origWarn;
  }
  assert.ok(!warnings.some((w) => w.includes('Light direction may be lost')),
    `GLTFExporter must not warn about lost light direction, got: ${warnings.join(' | ')}`);
  assert.strictEqual(gltfJson.cameras[0].name, 'HeroCamera', 'GLTFExporter must export camera.name, not camera.type');

  // 36c. EnvironmentStudio preserves per-material envMapIntensity ratios when scaling global intensity
  const envScene = new THREE.Scene();
  const glassMat = new THREE.MeshPhysicalMaterial({ envMapIntensity: 1.5 });
  const matteMat = new THREE.MeshStandardMaterial({ envMapIntensity: 0.5 });
  envScene.add(new THREE.Mesh(new THREE.BoxGeometry(), glassMat));
  envScene.add(new THREE.Mesh(new THREE.BoxGeometry(), matteMat));
  const envStudio = new EnvironmentStudio({ scene: envScene });
  envStudio.setEnvironmentIntensity(2.0);
  assert.ok(Math.abs(glassMat.envMapIntensity - 3.0) < 1e-5, `glass envMapIntensity should scale to 3.0, got ${glassMat.envMapIntensity}`);
  assert.ok(Math.abs(matteMat.envMapIntensity - 1.0) < 1e-5, `matte envMapIntensity should scale to 1.0, got ${matteMat.envMapIntensity}`);

  // 36d. Rust Path Tracer respects decay=0 (even with default radius=0.02) and _shadowDesired=false
  const ptScene = new THREE.Scene();
  const wall = new THREE.Mesh(new THREE.PlaneGeometry(10, 10), new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 1.0, metalness: 0 }));
  wall.position.set(0, 0, -4);
  const occluder = new THREE.Mesh(new THREE.BoxGeometry(1.5, 1.5, 0.2), new THREE.MeshStandardMaterial({ color: 0x111111, roughness: 1 }));
  occluder.position.set(0, 0, -1.5);
  const ptLight = new THREE.PointLight(0xffffff, 2.0, 0, 0); // decay = 0 (constant)
  ptLight.position.set(0, 0, 1);
  ptLight.userData = { radius: 0.05, _shadowDesired: false };
  ptScene.add(wall, occluder, ptLight);
  const ptCam = new THREE.PerspectiveCamera(45, 1, 0.1, 50);
  ptCam.position.set(0, 0, 3);
  ptCam.lookAt(0, 0, -4);
  ptScene.updateMatrixWorld(true);
  ptCam.updateMatrixWorld(true);
  const runPt = (w = 32, h = 32) => {
    const packed = packSceneForRust({ scene: ptScene, camera: ptCam, width: w, height: h });
    return renderRust(packed, { width: w, height: h, samples: 8, denoise: false, tonemap: 'linear', threads: 1 });
  };
  const resNoShadow = await runPt();
  // Check pixel near wall edge outside occluder (illuminated by decay=0)
  const sampleEdge = (rgba) => rgba[(4 * 32 + 4) * 4];
  assert.ok(sampleEdge(resNoShadow.rgba) > 40, `decay=0 PointLight with radius=0.05 must illuminate distant wall brightly, got ${sampleEdge(resNoShadow.rgba)}`);
  // Test shadow toggling directly on wall behind floating occluder off-camera
  occluder.position.set(0, 1.5, -1.5);
  ptLight.position.set(0, 3.0, 0.5);
  ptScene.updateMatrixWorld(true);
  ptLight.userData._shadowDesired = false;
  const rOff = await runPt();
  ptLight.userData._shadowDesired = true;
  const rOn = await runPt();
  const cOff = rOff.rgba[(16 * 32 + 16) * 4];
  const cOn = rOn.rgba[(16 * 32 + 16) * 4];
  assert.ok(cOff > cOn + 25, `_shadowDesired=false must skip shadows (off=${cOff}, on=${cOn})`);

  // Verify WebGPU Wavefront WGSL supports distance cutoff, decay, noShadow & flat focal plane
  const wgpuSrc = fs.readFileSync(new URL('../js/render/webgpu-wavefront.js', import.meta.url), 'utf8');
  assert.ok(wgpuSrc.includes('let rangeMax = l3.y;') && wgpuSrc.includes('let rawDecay = l3.z;') && wgpuSrc.includes('let noShadow = (kind != 3u) && (l3.w > 0.5);'),
    'WebGPU path tracer must honor range, decay, and noShadow flags');
  assert.ok(wgpuSrc.includes('focusDist / max(dot(rd, normalize(cFwd)), 1e-4)'),
    'WebGPU DOF must use flat focal plane perpendicular to optical axis');
}));

// 37. Round 9 Camera: cloneTracingCamera DOF preservation, Blender Sensor Fit Auto continuity, resize/export shift & Bokeh mapping
await test('Round 9 Camera: cloneTracingCamera preserves DOF, Sensor Fit Auto continuous, shift/aspect & BokehPass scaling', () => withDomStub(() => {
  // 37a. Blender Sensor Fit = Auto continuity across 1:1 aspect boundary
  const c = new THREE.PerspectiveCamera(50, 1.001, 0.1, 1000);
  c.userData = { isCameraData: true, sensorWidthMm: 36, sensorHeightMm: 24, sensorFit: 'auto', focalLengthMm: 50, shiftX: 0.1, shiftY: -0.05 };
  const dLand = resolveCameraSensorDimensions(c, 1.001);
  const dPort = resolveCameraSensorDimensions(c, 0.999);
  assert.ok(Math.abs(dLand.height - dPort.height) < 0.1,
    `Sensor Fit Auto must be continuous across 1:1 (land=${dLand.height.toFixed(2)}, port=${dPort.height.toFixed(2)})`);
  assert.ok(Math.abs(dPort.height - 36) < 1e-5, 'Portrait Auto fit must map sensorWidth (36mm) to vertical height like Blender');

  // 37b. cloneTracingCamera preserves DOF userData AND recomputes fov + view offset for target aspect
  c.userData.dofEnabled = true;
  c.userData.apertureFstop = 2.0;
  c.userData.aperture = 0.0125;
  c.userData.focusDistance = 4.2;
  applyCameraProjectionForAspect(c, 16 / 9);
  const landFov = c.fov;
  const clonedPortrait = cloneTracingCamera(c, 9 / 16);
  assert.strictEqual(clonedPortrait.userData.dofEnabled, true, 'cloneTracingCamera must preserve dofEnabled');
  assert.strictEqual(clonedPortrait.userData.aperture, 0.0125, 'cloneTracingCamera must preserve physical aperture');
  assert.strictEqual(clonedPortrait.userData.focusDistance, 4.2, 'cloneTracingCamera must preserve focusDistance');
  assert.ok(clonedPortrait.fov > landFov + 10, `Portrait Auto fit FOV (${clonedPortrait.fov.toFixed(1)}) must widen from 16:9 (${landFov.toFixed(1)})`);
  assert.ok(clonedPortrait.view?.enabled && Math.abs(clonedPortrait.view.fullWidth - 1000 * (9 / 16)) < 1e-3,
    'cloneTracingCamera must recompute shiftX/shiftY setViewOffset for target aspect');

  // 37c. BokehPass aperture scaling stays physically reasonable (does not saturate maxblur at ±1m)
  const bokeh50f28 = CameraManager.computeBokehPassAperture(50, 2.8, 5);
  const bokeh85f14 = CameraManager.computeBokehPassAperture(85, 1.4, 3);
  assert.ok(bokeh50f28 > 0.0001 && bokeh50f28 < 0.002, `50mm f/2.8 @ 5m Bokeh aperture should be subtle (${bokeh50f28})`);
  assert.ok(bokeh85f14 > bokeh50f28 * 3, `85mm f/1.4 @ 3m (${bokeh85f14}) must produce noticeably shallower DOF than 50mm f/2.8 @ 5m (${bokeh50f28})`);

  // 37d. PostProcessingManager cinematic preset respects explicit camera dofEnabled=false
  const ppCam = new THREE.PerspectiveCamera(50, 16 / 9, 0.1, 100);
  ppCam.userData = { isCameraData: true, dofEnabled: false };
  const pp = new PostProcessingManager({ renderer: null, scene: new THREE.Scene(), camera: ppCam });
  pp.composer = {};
  pp.bokehPass = { enabled: true, uniforms: { aperture: { value: 0.02 } } };
  pp.applyPreset(POST_PRESETS.CINEMATIC);
  assert.strictEqual(pp.settings.dof.enabled, false, 'Cinematic preset must not force DOF on when scene camera disabled DOF');
  assert.strictEqual(pp.bokehPass.enabled, false);
}));

// 38. Round 10 Camera Standard (Rules C1–C5): DOF gating, Lock-to-View pose/undo, Align-to-View lens/ortho, Parented+Shift framing+undo, focalLength alias
await test('Round 10 Camera Standard (C1–C5): DOF gate, Lock-to-View undo/restore, Align lens/ortho, Shift framing, focalLength alias', () => withDomStub(() => {
  const scene = new THREE.Scene();
  const sm = new SceneManager(scene);
  const perspCam = new THREE.PerspectiveCamera(50, 16 / 9, 0.1, 1000);
  perspCam.position.set(10, 6, 12);
  perspCam.up.set(0, 1, 0);
  perspCam.lookAt(0, 1, 0);
  perspCam.updateMatrixWorld(true);
  const origPerspPos = perspCam.position.clone();
  const origPerspQuat = perspCam.quaternion.clone();

  const dofCalls = [];
  const rasterSyncs = [];
  const controlListeners = new Map();
  const controls = {
    object: perspCam,
    target: new THREE.Vector3(0, 1, 0),
    enabled: true,
    update() {},
    addEventListener(ev, fn) {
      if (!controlListeners.has(ev)) controlListeners.set(ev, new Set());
      controlListeners.get(ev).add(fn);
    },
    removeEventListener(ev, fn) { controlListeners.get(ev)?.delete(fn); },
    emit(ev) { for (const fn of controlListeners.get(ev) || []) fn(); }
  };
  const fakeEngine = {
    scene,
    camera: perspCam,
    perspectiveCamera: perspCam,
    orthographicCamera: new THREE.OrthographicCamera(-6, 6, 3.375, -3.375, -500, 1000),
    controls,
    container: { clientWidth: 1600, clientHeight: 900, appendChild() {} },
    transformControls: { camera: perspCam, updateMatrixWorld() {} },
    viewHelper: { visible: true },
    rasterRenderer: {
      postProcessing: { enabled: true, bokehPass: {}, configurePasses(s) { dofCalls.push(s); } },
      updateCameraAndScene(c, s) { rasterSyncs.push({ cam: c, scene: s }); }
    },
    requestRender() {},
    syncViewportPaneControls() {}
  };
  const cm = new CameraManager(fakeEngine, { sceneManager: sm });
  const camGroup = cm.createCamera({ name: 'HeroCam', position: { x: 0, y: 2, z: 8 }, target: { x: 0, y: 1, z: 0 }, focalLength: 85, sensorFit: 'horizontal', dof: true, apertureFstop: 2.0, focusDistance: 8 });
  const entry = cm.getCameraEntry(camGroup);

  // C1: DOF stays OFF outside Camera View, turns ON in Camera View, turns OFF on exit; rasterRenderer synced + applyProjection ran
  assert.strictEqual(dofCalls.at(-1)?.dof?.enabled, false, 'C1: DOF must stay OFF while not lookingThrough');
  cm.enterCameraView(camGroup);
  assert.strictEqual(dofCalls.at(-1)?.dof?.enabled, true, 'C1: DOF must turn ON when entering Camera View');
  assert.strictEqual(rasterSyncs.at(-1)?.cam, entry.camera, 'C1: enterCameraView must sync rasterRenderer camera');

  // C2: Lock-to-View drag records TransformCommand (undoable) AND exitCameraView restores exact orbit camera pose
  cm.setLockToView(true);
  const camPosBeforeLockDrag = camGroup.position.clone();
  const undoLenBeforeDrag = sm.undoStack.length;
  controls.emit('start');
  perspCam.position.set(25, 18, -9);
  perspCam.quaternion.setFromEuler(new THREE.Euler(0.3, 0.7, 0.1));
  controls.emit('change');
  controls.emit('end');
  assert.strictEqual(sm.undoStack.length, undoLenBeforeDrag + 1, 'C2: Lock-to-View drag must record 1 TransformCommand');
  assert.ok(camGroup.position.distanceTo(camPosBeforeLockDrag) > 1, 'C2: Lock-to-View must move scene camera group');
  sm.undo();
  assert.ok(camGroup.position.distanceTo(camPosBeforeLockDrag) < 1e-4, 'C2: Undo must revert Lock-to-View camera move');

  // C3 while lookingThrough + Lock-to-View: alignActiveCameraToView uses saved orbit pose, NOT mutated driver pose, AND preserves lens
  const lensBeforeAlign = cm.getOptics(entry).focalLengthMm;
  cm.alignActiveCameraToView(camGroup);
  assert.ok(Math.abs(cm.getOptics(entry).focalLengthMm - lensBeforeAlign) < 1e-6, 'C3: alignActiveCameraToView must preserve focalLengthMm');
  assert.ok(camGroup.position.distanceTo(origPerspPos) < 1e-4, 'C3: alignActiveCameraToView while lookingThrough must use saved orbit pose');

  cm.exitCameraView();
  assert.strictEqual(dofCalls.at(-1)?.dof?.enabled, false, 'C1: exitCameraView must disable DOF');
  assert.strictEqual(rasterSyncs.at(-1)?.cam, perspCam, 'C1: exitCameraView must sync rasterRenderer back to viewport camera');
  assert.ok(perspCam.position.distanceTo(origPerspPos) < 1e-6, 'C2: exitCameraView must restore saved orbit position');
  assert.ok(perspCam.quaternion.angleTo(origPerspQuat) < 1e-6, 'C2: exitCameraView must restore saved orbit quaternion');

  // C3 Ortho: alignActiveCameraToView from Orthographic view preserves lens & computes equivalent perspective distance
  const ortho = fakeEngine.orthographicCamera;
  ortho.top = 4; ortho.bottom = -4; ortho.zoom = 2; // halfH = 4 / 2 = 2
  ortho.position.set(0, 1, 100);
  ortho.lookAt(0, 1, 0);
  ortho.updateMatrixWorld(true);
  fakeEngine.camera = ortho;
  controls.object = ortho;
  controls.target.set(0, 1, 0);
  cm.alignActiveCameraToView(camGroup);
  const expectedEqDist = 2 / Math.tan(THREE.MathUtils.degToRad(entry.camera.fov) / 2);
  const actualDist = camGroup.position.distanceTo(new THREE.Vector3(0, 1, 0));
  assert.ok(Math.abs(actualDist - expectedEqDist) < 1e-3, `C3 Ortho: expected dist ${expectedEqDist.toFixed(3)}, got ${actualDist.toFixed(3)}`);
  assert.ok(Math.abs(cm.getOptics(entry).focalLengthMm - lensBeforeAlign) < 1e-6, 'C3 Ortho: lens focalLengthMm must remain preserved');

  // C5: focalLength alias takes precedence over fov
  cm.applyOptics(entry, { fov: 60, focalLength: 35 });
  assert.ok(Math.abs(cm.getOptics(entry).focalLengthMm - 35) < 1e-6, 'C5: focalLength alias must override fov');

  // C4: frameSelection under rotated parent + positive/negative shiftX/shiftY + Undo
  const rig = new THREE.Group();
  rig.position.set(3, -1, 2);
  rig.rotation.set(0.2, 0.8, -0.15);
  scene.add(rig);
  rig.add(camGroup);
  rig.updateMatrixWorld(true);
  const boxMesh = new THREE.Mesh(new THREE.BoxGeometry(2, 3, 2), new THREE.MeshStandardMaterial());
  boxMesh.position.set(-2, 1.5, 0);
  sm.addObject(boxMesh, null, false, true);

  for (const [sx, sy] of [[0.4, -0.3], [-0.3, 0.4]]) {
    cm.applyOptics(entry, { shiftX: sx, shiftY: sy, focalLength: 50, sensorFit: 'vertical' });
    const posBeforeFrame = camGroup.position.clone();
    const undoBeforeFrame = sm.undoStack.length;
    assert.strictEqual(cm.frameSelection(entry, boxMesh, { fillRatio: 0.75 }), true);
    assert.strictEqual(sm.undoStack.length, undoBeforeFrame + 1, 'C4: frameSelection must push 1 TransformCommand');
    entry.camera.updateMatrixWorld(true);
    let maxNdcX = 0, maxNdcY = 0;
    for (const bx of [-1, 1]) for (const by of [-1.5, 1.5]) for (const bz of [-1, 1]) {
      const p = new THREE.Vector3(bx - 2, by + 1.5, bz).project(entry.camera);
      maxNdcX = Math.max(maxNdcX, Math.abs(p.x));
      maxNdcY = Math.max(maxNdcY, Math.abs(p.y));
    }
    assert.ok(maxNdcX <= 0.7501 && maxNdcY <= 0.7501, `C4 shift(${sx},${sy}): corners must fit <= 0.75, got (${maxNdcX.toFixed(4)}, ${maxNdcY.toFixed(4)})`);
    sm.undo();
    assert.ok(camGroup.position.distanceTo(posBeforeFrame) < 1e-4, 'C4: Undo must revert frameSelection');
  }
}));

// 39. Round 10 Camera Standard (Rules C6–C9): Engine projection/Numpad9, Turntable Group, PathTrace camera selector, Project active camera + savedView
await test('Round 10 Camera Standard (C6–C9): Projection guard/flip, Turntable group, PathTrace selector, Project active camera', async () => withDomStub(async () => {
  // C6: Degenerate distance=0 toggleProjection & flipOppositeView
  const pCam = new THREE.PerspectiveCamera(50, 1.5, 0.1, 2000);
  const oCam = new THREE.OrthographicCamera(-5, 5, 5, -5, -1000, 2000);
  pCam.position.set(0, 0, 0);
  const target = new THREE.Vector3(0, 0, 0);
  const mockControls = { object: pCam, target, enabled: true, update() {} };
  const fakeEng = Object.create(Engine.prototype);
  Object.assign(fakeEng, {
    camera: pCam,
    perspectiveCamera: pCam,
    orthographicCamera: oCam,
    controls: mockControls,
    options: { near: 0.1, far: 2000 },
    container: { clientWidth: 900, clientHeight: 600 },
    transformControls: { dragging: false, camera: pCam },
    isTransforming: false,
    _exitActivePaneCameraView() {},
    _stopCameraTransitions() {},
    syncViewportPaneControls() {},
    requestRender() {},
    rasterRenderer: { updateCameraAndScene() {} },
    scene: new THREE.Scene(),
    emit() {}
  });
  fakeEng.toggleProjection({ force: true });
  assert.strictEqual(fakeEng.camera.isOrthographicCamera, true, 'C6: toggleProjection should switch to ortho');
  assert.ok(Number.isFinite(oCam.top) && oCam.top >= 1e-3, `C6: degenerate distance=0 must not produce zero/NaN ortho frustum (${oCam.top})`);
  fakeEng.toggleProjection({ force: true });
  assert.strictEqual(fakeEng.camera.isPerspectiveCamera, true);
  assert.ok(pCam.position.distanceTo(target) >= 0.049, 'C6: ortho->persp at distance=0 must recover non-zero distance');

  pCam.position.set(6, 3, 8);
  target.set(0, 1, 0);
  fakeEng.flipOppositeView();
  assert.ok(pCam.position.distanceTo(new THREE.Vector3(-6, -1, -8)) < 1e-4, 'C6: flipOppositeView (Numpad9) must mirror camera 180° around target');

  // C7: Turntable live & bake keep Camera.Data attached at local (0,0,0) and move Camera Group
  const scene = new THREE.Scene();
  const sm = new SceneManager(scene);
  const cube = new THREE.Mesh(new THREE.BoxGeometry(2, 2, 2), new THREE.MeshStandardMaterial());
  cube.position.set(0, 1, 0);
  sm.addObject(cube, null, false, true);
  const viewCam = new THREE.PerspectiveCamera(50, 1.5, 0.1, 1000);
  viewCam.position.set(8, 4, 8);
  const ttControls = { object: viewCam, target: new THREE.Vector3(0, 1, 0), enabled: true, update() {}, addEventListener() {}, removeEventListener() {} };
  const ttEngine = {
    scene, camera: viewCam, perspectiveCamera: viewCam, controls: ttControls,
    container: { clientWidth: 1200, clientHeight: 800, appendChild() {} },
    requestRender() {}, syncViewportPaneControls() {}
  };
  const cm = new CameraManager(ttEngine, { sceneManager: sm });
  ttEngine.cameraManager = cm;
  const cam1 = cm.createCamera({ name: 'CamA', position: { x: 0, y: 2, z: 6 }, target: { x: 0, y: 1, z: 0 } });
  const cam2 = cm.createCamera({ name: 'CamB', position: { x: -5, y: 3, z: 5 }, target: { x: 0, y: 1, z: 0 }, makeActive: true });
  const entry2 = cm.getCameraEntry(cam2);
  cm.enterCameraView(cam2);

  const tl = new TimelineEngine();
  tl.engine = ttEngine;
  tl.sceneManager = sm;
  const origCam2Pos = cam2.position.clone();
  tl.startTurntable(cube);
  tl._evaluateTurntable(tl.startFrame + Math.round((tl.endFrame - tl.startFrame) * 0.25));
  assert.ok(entry2.camera.position.lengthSq() < 1e-10, 'C7: Camera.Data must remain at local origin during live turntable');
  const camFwd = entry2.camera.getWorldDirection(new THREE.Vector3());
  const toCube = new THREE.Vector3(0, 1, 0).sub(cam2.getWorldPosition(new THREE.Vector3())).normalize();
  assert.ok(camFwd.dot(toCube) > 0.99, `C7: Turntable camera -Z must aim at target (dot=${camFwd.dot(toCube).toFixed(4)})`);
  tl.stopTurntable();
  assert.ok(cam2.position.distanceTo(origCam2Pos) < 1e-4, 'C7: stopTurntable must restore camera group pose');

  const bakedRoot = tl.bakeTurntableKeyframes(cube, 4);
  assert.strictEqual(bakedRoot, cam2, 'C7: bakeTurntableKeyframes must target Camera Group, not Camera.Data');
  assert.ok(entry2.camera.position.lengthSq() < 1e-10, 'C7: Camera.Data must stay attached after bake');

  // C8: PathTraceRenderManager camera selector resolves Active Camera, Viewport, and specific camera UUID
  const ptMgr = new PathTraceRenderManager({ engine: ttEngine, sceneManager: sm, cameraManager: cm });
  assert.strictEqual(ptMgr._resolveSelectedCamera('active'), entry2.camera, 'C8: active mode must resolve active scene camera data');
  assert.strictEqual(ptMgr._resolveSelectedCamera('viewport'), ttEngine.camera, 'C8: viewport mode must resolve engine.camera');
  assert.strictEqual(ptMgr._resolveSelectedCamera(cam1.uuid), cm.getCameraEntry(cam1).camera, 'C8: UUID mode must resolve specific scene camera');

  // C9: exportProjectData preserves savedView pose + activeCameraUuid/Name while lookingThrough (even after Lock-to-View mutation)
  viewCam.position.set(99, 88, 77); // simulate Lock-to-View driver mutating viewport camera while lookingThrough
  viewCam.up.set(0, 0, 1);
  viewCam.zoom = 3.5;
  const exporter = new StudioExporter({ scene, camera: ttEngine.camera, sceneManager: sm });
  exporter._engine = ttEngine;
  const projectData = exporter.exportProjectData();
  assert.strictEqual(projectData.camera.activeCameraUuid, cam2.uuid, 'C9: exportProjectData must save activeCameraUuid');
  assert.strictEqual(projectData.camera.activeCameraName, 'CamB', 'C9: exportProjectData must save activeCameraName');
  assert.ok(Math.hypot(projectData.camera.position[0] - 8, projectData.camera.position[1] - 4, projectData.camera.position[2] - 8) < 1e-4,
    'C9: exportProjectData while lookingThrough must save preserved _savedView.position');
  assert.deepStrictEqual(projectData.camera.up, [0, 1, 0], 'C9: exportProjectData while lookingThrough must save preserved _savedView.up');
  assert.strictEqual(projectData.camera.zoom, 1, 'C9: exportProjectData while lookingThrough must save preserved _savedView.zoom');

  // Round-trip importProjectJSON restores active camera (CamB, not first camera CamA)
  cm.exitCameraView();
  const scene2 = new THREE.Scene();
  const sm2 = new SceneManager(scene2);
  const viewCam2 = new THREE.PerspectiveCamera(50, 1.5, 0.1, 1000);
  const eng2 = {
    scene: scene2, camera: viewCam2, perspectiveCamera: viewCam2,
    controls: { object: viewCam2, target: new THREE.Vector3(), enabled: true, update() {}, addEventListener() {}, removeEventListener() {} },
    container: { clientWidth: 1200, clientHeight: 800, appendChild() {} },
    requestRender() {}, syncViewportPaneControls() {}, onResize() {}
  };
  const cm2 = new CameraManager(eng2, { sceneManager: sm2 });
  eng2.cameraManager = cm2;
  const exporter2 = new StudioExporter({ scene: scene2, camera: viewCam2, sceneManager: sm2 });
  exporter2._engine = eng2;
  const imp = await exporter2.importProjectJSON(projectData);
  assert.strictEqual(imp.success, true);
  assert.strictEqual(cm2.getActiveCameraObject()?.name, 'CamB', 'C9: importProjectJSON must restore active camera CamB');
}));

// 40. Round 10 Camera Standard (Rule C10): agent.camera namespace, manifest parity, single-step undo on frame & configure
await test('Round 10 Camera Standard (C10): agent.camera API, manifest parity & single-step undo', async () => withDomStub(async () => {
  const scene = new THREE.Scene();
  const sm = new SceneManager(scene);
  const box = new THREE.Mesh(new THREE.BoxGeometry(2, 2, 2), new THREE.MeshStandardMaterial());
  box.name = 'TargetCube';
  sm.addObject(box, null, false, true);
  const viewCam = new THREE.PerspectiveCamera(50, 1.5, 0.1, 1000);
  viewCam.position.set(8, 5, 8);
  const controls = { object: viewCam, target: new THREE.Vector3(), enabled: true, update() {}, addEventListener() {}, removeEventListener() {} };
  const fakeEngine = {
    scene, camera: viewCam, perspectiveCamera: viewCam, controls,
    container: { clientWidth: 1200, clientHeight: 800, appendChild() {} },
    transformControls: { object: null, camera: viewCam, detach() {}, updateMatrixWorld() {} },
    requestRender() {}, markShadowDirty() {}, syncViewportPaneControls() {}
  };
  const cm = new CameraManager(fakeEngine, { sceneManager: sm });
  fakeEngine.cameraManager = cm;
  const agent = await createAgent({ engine: fakeEngine, sceneManager: sm, cameraManager: cm });

  // Manifest parity for all 6 camera.* tools
  const manifestIds = new Set(API_TOOL_DEFS.map((d) => d.id));
  for (const id of ['camera.list', 'camera.create', 'camera.configure', 'camera.setActive', 'camera.frame', 'camera.lookThrough']) {
    assert.ok(manifestIds.has(id), `C10: API_TOOL_DEFS must include ${id}`);
  }
  assert.strictEqual(Object.isFrozen(agent.camera), true, 'C10: agent.camera namespace must be frozen');

  // create + list + configure + undo
  const created = await agent.camera.create({ name: 'AgentHero', position: [0, 2, 10], target: [0, 0, 0], focalLength: 50 });
  assert.strictEqual(created.ok, true);
  const camId = created.data.agentId;
  const listed = await agent.camera.list();
  assert.strictEqual(listed.ok, true);
  assert.strictEqual(listed.data.length, 1);
  assert.strictEqual(listed.data[0].name, 'AgentHero');

  // Invalid clip planes rejected
  const badClip = await agent.camera.configure(camId, { near: 50, far: 10 });
  assert.strictEqual(badClip.ok, false);

  // Configure fallback records 1 undoable command
  const undoBeforeCfg = sm.undoStack.length;
  const cfg = await agent.camera.configure(camId, { focalLength: 85, dof: true, apertureFstop: 2.0 });
  assert.strictEqual(cfg.ok, true);
  assert.ok(Math.abs(cfg.data.focalLengthMm - 85) < 1e-5);
  assert.strictEqual(sm.undoStack.length, undoBeforeCfg + 1, 'C10: camera.configure must record 1 undo entry');
  sm.undo();
  const afterUndoList = await agent.camera.list();
  assert.ok(Math.abs(afterUndoList.data[0].optics.focalLengthMm - 50) < 1e-5, 'C10: Undo must revert camera.configure');

  // Frame must record EXACTLY 1 undo entry (no double-undo bug between tx.run and frameSelection!)
  const foundBox = await agent.scene.find({ name: 'TargetCube' });
  const boxId = foundBox.data[0].agentId;
  const camObj = cm.getCameraEntry(cm.getActiveCameraObject()).group;
  const posBeforeFrame = camObj.position.clone();
  const undoBeforeFrame = sm.undoStack.length;
  const framed = await agent.camera.frame(camId, boxId, { fillRatio: 0.75 });
  assert.strictEqual(framed.ok, true);
  assert.strictEqual(sm.undoStack.length, undoBeforeFrame + 1, `C10: camera.frame must push EXACTLY 1 undo entry (got ${sm.undoStack.length - undoBeforeFrame})`);
  sm.undo();
  assert.ok(camObj.position.distanceTo(posBeforeFrame) < 1e-4, 'C10: Single Undo must cleanly revert camera.frame');

  // lookThrough enter & exit
  const entered = await agent.camera.lookThrough(camId);
  assert.strictEqual(entered.ok, true);
  assert.strictEqual(entered.data.lookingThrough, camId);
  const exited = await agent.camera.lookThrough(null);
  assert.strictEqual(exited.ok, true);
  assert.strictEqual(exited.data.lookingThrough, null);
}));

// 41. Round 11: PostProcessingManager.setDofSuppressed & RasterRenderer.captureStill transparent DOF lock
await test('Round 11: PostProcessingManager setDofSuppressed + captureStill locks bokeh off during transparent still', () => {
  const sc = new THREE.Scene();
  const cam = new THREE.PerspectiveCamera(45, 1.5, 0.1, 100);
  cam.userData = { isCameraData: true, dofEnabled: true, focalLengthMm: 50, focusDistance: 2.0, apertureFstop: 2.8 };
  const pm = new PostProcessingManager({ renderer: { capabilities: { isWebGL2: false }, getPixelRatio: () => 1 }, scene: sc, camera: cam, preset: POST_PRESETS.FAST });
  pm.enabled = true;
  pm.currentPreset = POST_PRESETS.CINEMATIC;
  pm.bokehPass = { enabled: true, uniforms: { focus: { value: 5 }, aperture: { value: 0.001 } } };

  pm._syncDofWithCamera(cam);
  assert.strictEqual(pm.bokehPass.enabled, true, 'cinematic DOF enabled normally');

  pm.setDofSuppressed(true);
  assert.strictEqual(pm.bokehPass.enabled, false, 'setDofSuppressed(true) disables bokehPass');
  pm._syncDofWithCamera(cam);
  assert.strictEqual(pm.bokehPass.enabled, false, '_syncDofWithCamera must keep bokehPass disabled while suppressed');

  pm.setDofSuppressed(false);
  assert.strictEqual(pm.bokehPass.enabled, true, 'setDofSuppressed(false) restores bokehPass state');

  // Verify initComposer configures UnrealBloomPass blendMaterial to preserve destination alpha (ZeroFactor/OneFactor)
  assert.ok(PostProcessingManager.prototype.initComposer.toString().includes('blendSrcAlpha = THREE.ZeroFactor'),
    'initComposer must configure bloomPass.blendMaterial to preserve transparent alpha');

  // Also check RasterRenderer.captureStill sequences setPreset -> setDofSuppressed(true) -> renderFrame -> setDofSuppressed(false)
  const calls = [];
  const fakeRenderer = {
    getSize: (v) => v.set(64, 64),
    getPixelRatio: () => 1,
    getClearAlpha: () => 1,
    setClearAlpha: (a) => calls.push(['clearAlpha', a]),
    setPixelRatio() {},
    setSize() {},
    shadowMap: { enabled: false, needsUpdate: false },
    domElement: { toDataURL: () => 'data:image/png;base64,AA==' },
  };
  const rr = new RasterRenderer({ renderer: fakeRenderer, scene: sc, camera: cam });
  rr.postProcessing = {
    bokehPass: { enabled: false },
    setPreset() {},
    updateCameraAndScene() {},
    setDofSuppressed: (s) => {
      calls.push(['suppress', s]);
      rr.postProcessing.bokehPass.enabled = !s;
    },
    _syncDofWithCamera: () => {
      calls.push(['sync']);
    },
    render() {
      calls.push(['render', rr.postProcessing.bokehPass.enabled]);
    },
  };
  rr.renderFrame = () => rr.postProcessing.render();
  rr.setPreset = () => calls.push(['setPreset']);
  rr.captureStill(sc, cam, { preset: 'cinematic', transparent: true });
  const renderCall = calls.find((c) => c[0] === 'render');
  assert.deepStrictEqual(renderCall, ['render', false], 'captureStill must render with bokehPass suppressed when transparent=true');
  assert.deepStrictEqual(calls.filter((c) => c[0] === 'suppress'), [['suppress', true], ['suppress', false]]);
});

// 42. Round 11: Rust OP_BUMP slope sensitivity with normalMap tangent preservation
await test('Round 11: Rust WASM OP_BUMP produces strong bump relief even with normalMap attached', async () => {
  const g = new ShaderGraph('BumpParity');
  const uv = g.addNode('UVMap', 0, 0, { repeatX: 6, repeatY: 6 });
  const noise = g.addNode('NoiseTexture', 80, 0, { scale: 6 });
  const bump = g.addNode('Bump', 160, 0, { strength: 1.0, distance: 0.1 });
  const bsdf = g.addNode('PrincipledBSDF', 240, 0, { baseColor: '#cccccc', roughness: 0.35 });
  const out = g.addNode('MaterialOutput', 320, 0);
  g.connect(uv.id, 'uv', noise.id, 'vector');
  g.connect(noise.id, 'fac', bump.id, 'height');
  g.connect(bump.id, 'normal', bsdf.id, 'normal');
  g.connect(bsdf.id, 'bsdf', out.id, 'surface');

  const nData = new Uint8Array(4 * 4 * 4);
  for (let i = 0; i < 16; i++) {
    nData[i * 4] = 200; nData[i * 4 + 1] = 128; nData[i * 4 + 2] = 200; nData[i * 4 + 3] = 255;
  }
  const normalTex = new THREE.DataTexture(nData, 4, 4, THREE.RGBAFormat);
  normalTex.needsUpdate = true;

  const mat = new THREE.MeshStandardMaterial({ color: 0xcccccc, roughness: 0.35, normalMap: normalTex });
  setShaderGraphForMaterial(mat, g);
  const sc = new THREE.Scene();
  const plane = new THREE.Mesh(new THREE.PlaneGeometry(2.4, 2.0), mat);
  plane.geometry.computeTangents();
  const light = new THREE.DirectionalLight(0xffffff, 2.5);
  light.position.set(2, 2, 1.5);
  sc.add(plane, light);
  const cam = new THREE.PerspectiveCamera(45, 1, 0.1, 50);
  cam.position.set(0, 0, 3);
  cam.lookAt(0, 0, 0);
  cam.updateMatrixWorld(true);

  const kernel = await RenderKernel.create();
  const packed = packSceneForRust({ scene: sc, camera: cam, width: 48, height: 48 });
  kernel.loadScene(packed);
  const res = kernel.renderRows({ width: 48, height: 48, y0: 0, y1: 48, spp: 4, seed: 1, maxBounces: 2 });
  // Verify pixel luminescence variation across the bumped plane (accum is linear RGB float32!)
  let deltaSum = 0;
  let count = 0;
  for (let y = 14; y < 34; y++) {
    for (let x = 14; x < 34; x++) {
      const i = (y * 48 + x) * 4;
      const j = (y * 48 + x + 1) * 4;
      deltaSum += Math.abs(res.accum[i] - res.accum[j]);
      count++;
    }
  }
  const meanDelta = deltaSum / count;
  assert.ok(meanDelta > 0.012, `OP_BUMP + normalMap must yield clear bump contrast (got ${meanDelta.toFixed(4)})`);
});

// 43. Round 11: EnvironmentStudio updateBackdropVisibility with parented Scene Camera + updateSunPosition target + rotated PMREM
await test('Round 11: EnvironmentStudio parented camera backdrop distance, sun offset target & no-flipY rotated PMREM', () => {
  const sc = new THREE.Scene();
  const rig = new THREE.Group();
  rig.position.set(0, 0, 50);
  const childCam = new THREE.PerspectiveCamera(45, 1.5, 0.1, 1000);
  childCam.position.set(0, 0, 0); // local zero!
  rig.add(childCam);
  sc.add(rig);
  sc.updateMatrixWorld(true);

  let shadowDirtyCalls = 0;
  const fakeEngine = {
    scene: sc,
    camera: childCam,
    renderer: { shadowMap: { needsUpdate: false } },
    markShadowDirty: () => { shadowDirtyCalls++; },
    requestRender() {},
  };
  const env = new EnvironmentStudio(fakeEngine);
  env.hdriEnabled = false;
  env._initBackdropMesh();
  env.backdropEnabled = true;
  env.backdropMesh.visible = true;
  rig.position.set(0, 0, -20); // world z = -20 < -4, while childCam.position is local (0,0,0)!
  sc.updateMatrixWorld(true);
  env.updateBackdropVisibility(childCam);
  assert.strictEqual(env.backdropMesh.visible, false, 'backdrop must hide when parented camera world Z < -4 despite local position (0,0,0)');
  rig.position.set(0, 0, 10);
  sc.updateMatrixWorld(true);
  env.updateBackdropVisibility(childCam);
  assert.strictEqual(env.backdropMesh.visible, true, 'backdrop must reappear when parented camera moves back in front of cyclorama');

  // updateSunPosition preserves target radius around keyLight.target (30, 0, 0) & marks shadow dirty
  const sunKey = new THREE.DirectionalLight(0xffffff, 2);
  sunKey.castShadow = true;
  sunKey.target.position.set(30, 0, 0);
  sunKey.position.set(35, 10, 5);
  env.lights = { keyLight: sunKey, ambient: new THREE.AmbientLight(0xffffff, 0.4) };
  env.setSunPosition({ elevation: 20, azimuth: 45 });
  assert.ok(sunKey.position.x > 25, `sunKey should be positioned relative to target x=30 (got ${sunKey.position.x})`);
  assert.ok(shadowDirtyCalls > 0 || fakeEngine.renderer.shadowMap.needsUpdate, 'updateSunPosition must mark shadow dirty');

  // Verify _bakeRotatedPmrem does not contain flip-inversion bug (source check for shader)
  assert.ok(!EnvironmentStudio.prototype._bakeRotatedPmrem.toString().includes('uFlipY'),
    '_bakeRotatedPmrem must not invert flipY=true HDRI via custom uFlipY hack');
});

// 44. Round 11: buildTracingScene showHdriBackground, Cyclorama & __preFlatMaterial + packSceneGeometryForRefit sheenColor
await test('Round 11: buildTracingScene HDRI flag, Cyclorama, __preFlatMaterial & sheenColor refit signature', () => {
  const sc = new THREE.Scene();
  const tex = new THREE.DataTexture(new Float32Array([0.4, 0.6, 0.8, 1.0]), 1, 1, THREE.RGBAFormat, THREE.FloatType);
  tex.needsUpdate = true;
  sc.environment = tex;
  sc.background = tex;

  const cyc = new THREE.Mesh(new THREE.PlaneGeometry(10, 10), new THREE.MeshStandardMaterial({ color: 0xffffff }));
  cyc.name = 'Studio_Cyclorama_Backdrop';
  cyc.visible = true;
  const flatObj = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshBasicMaterial({ color: 0xcccccc }));
  const origMat = new THREE.MeshPhysicalMaterial({ color: 0x3366ff, sheen: 1.0, sheenColor: new THREE.Color(0xff0044), attenuationDistance: 0.5 });
  flatObj.userData.__preFlatMaterial = origMat;
  sc.add(cyc, flatObj);

  const snap = buildTracingScene({ scene: sc });
  assert.strictEqual(snap.scene.background, null, 'snapshot.scene.background remains null for HDRI parity');
  assert.strictEqual(snap.scene.userData.showHdriBackground, true, 'showHdriBackground must forward texture background visibility');
  assert.strictEqual(snap.meshCount, 2, 'Cyclorama + unwrapped __preFlatMaterial box must both enter tracing scene');
  assert.strictEqual(snap.skippedMaterial, 0);

  const cam = new THREE.PerspectiveCamera(45, 1, 0.1, 50);
  cam.position.set(0, 0, 5);
  const packed1 = packSceneForRust({ scene: sc, camera: cam, width: 16, height: 16 });
  assert.strictEqual(packed1.env.params[11], 0, 'showHdriBackground=true must yield bg_mode=0 (not transparent black void)');

  origMat.sheenColor.setHex(0x00ff66);
  const refit = packSceneGeometryForRefit({ scene: sc, camera: cam, width: 16, height: 16, prevPacked: packed1 });
  assert.strictEqual(refit, null, 'changing sheenColor must invalidate geometry-only refit');
});

// 45. Round 11: TimelineEngine.seekToFrame marks shadows dirty + ViewportGovernor settles on disable
await test('Round 11: TimelineEngine seekToFrame marks shadows dirty & ViewportGovernor settles on disable', () => {
  const sc = new THREE.Scene();
  const obj = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial());
  sc.add(obj);
  let dirtyCount = 0;
  const fakeEngine = {
    scene: sc,
    renderer: { shadowMap: { autoUpdate: false, needsUpdate: false }, getPixelRatio: () => 2, setPixelRatio() {} },
    markShadowDirty: () => { dirtyCount++; },
    requestRender() {},
  };
  const tl = new TimelineEngine({ engine: fakeEngine, requestRender() {} });
  obj.position.set(0, 0, 0);
  tl.insertKeyframe(obj, 0, ['position'], 'linear');
  obj.position.set(3, 0, 0);
  tl.insertKeyframe(obj, 10, ['position'], 'linear');
  dirtyCount = 0;
  tl.seekToFrame(5, true);
  assert.ok(dirtyCount > 0, 'seekToFrame applying track evaluation must call markShadowDirty');

  const pp = { gtaoPass: { enabled: false }, setInteractionDegraded(v) { this.degraded = v; } };
  const govEngine = {
    renderer: { getPixelRatio: () => 2, setPixelRatio() {} },
    postProcessing: pp,
    requestRender() {},
    scene: sc,
  };
  const gov = new ViewportGovernor({ engine: govEngine });
  gov.beginInteraction('orbit');
  assert.strictEqual(gov.isNavigating, true);
  gov.setEnabled(false);
  assert.strictEqual(gov.isNavigating, false, 'ViewportGovernor.setEnabled(false) must settle interaction state');
});

// 46. Round 11: MatCapStudio.applyMatCap preserves DoubleSide
await test('Round 11: MatCapStudio applyMatCap preserves material side=DoubleSide', () => withDomStub(() => {
  const sc = new THREE.Scene();
  const dblMat = new THREE.MeshStandardMaterial({ color: 0x33dd88, side: THREE.DoubleSide });
  const mesh = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), dblMat);
  sc.add(mesh);
  const mc = new MatCapStudio({ scene: sc, renderer: {}, requestRender() {} });
  mc.applyMatCap(sc, 'clay');
  assert.strictEqual(mesh.material.side, THREE.DoubleSide, 'MatCap material must preserve THREE.DoubleSide');
  mc.restoreOriginalMaterials(sc);
  assert.strictEqual(mesh.material, dblMat);
}));

// 47. Round 11: VideoEncoderClient._initMP4 async failure leaves canEncode() === false
await test('Round 11: VideoEncoderClient _initMP4 unsupported codec clears usable state synchronously on await init()', async () => {
  const prevVE = globalThis.VideoEncoder;
  globalThis.VideoEncoder = class FakeVideoEncoder {
    static async isConfigSupported() { return { supported: false }; }
    configure() {}
    close() {}
  };
  try {
    const client = new VideoEncoderClient({ width: 128, height: 128, fps: 30, format: 'mp4' });
    await client.init();
    assert.strictEqual(client.canEncode(), false, 'canEncode() must be false immediately after init() rejects H.264');
    client.dispose();
  } finally {
    if (prevVE === undefined) delete globalThis.VideoEncoder;
    else globalThis.VideoEncoder = prevVE;
  }
});

// 48. Round 12: PostProcessingManager MSAA 4x on both composer targets + system object depth exclusion
await test('Round 12: PostProcessingManager retains samples=4 on both composer targets and excludes system objects in depth pass', () => {
  const sc = new THREE.Scene();
  const sysMesh = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshBasicMaterial());
  sysMesh.userData.isSystemObject = true;
  const stageMesh = new THREE.Mesh(new THREE.PlaneGeometry(4, 4), new THREE.MeshStandardMaterial());
  stageMesh.userData.isSystemObject = true;
  stageMesh.userData.isRenderableStage = true;
  sc.add(sysMesh, stageMesh);
  const cam = new THREE.PerspectiveCamera(45, 1.5, 0.1, 100);
  const pm = new PostProcessingManager({ renderer: { capabilities: { isWebGL2: true }, getPixelRatio: () => 1 }, scene: sc, camera: cam, preset: POST_PRESETS.FAST });
  pm.currentPreset = POST_PRESETS.STUDIO;
  pm.enabled = true;
  // Assert initComposer allocates samples: 4 and does not clear renderTarget2.samples = 0
  assert.ok(!PostProcessingManager.prototype.initComposer.toString().includes('renderTarget2.samples = 0'),
    'initComposer must not clobber renderTarget2.samples = 0 on ReadBuffer');
  assert.ok(PostProcessingManager.prototype.initComposer.toString().includes('samples: isWebGL2 ? 4 : 0'),
    'initComposer must request 4x MSAA under WebGL2');

  let sysVisInside = true;
  let stageVisInside = false;
  pm._withDepthOnlyExclusions(() => {
    sysVisInside = sysMesh.visible;
    stageVisInside = stageMesh.visible;
  });
  assert.strictEqual(sysVisInside, false, 'isSystemObject must be hidden during GTAO depth-only pass');
  assert.strictEqual(stageVisInside, true, 'isRenderableStage must stay visible during GTAO depth-only pass');
  assert.strictEqual(sysMesh.visible, true, 'isSystemObject must be restored after depth-only pass');
});

// 49. Round 12: FrameSource switches raster preset to fast when postProcess=false & restores studio
await test('Round 12: FrameSource switches rasterRenderer preset to fast when postProcess=false and restores studio', () => {
  const sc = new THREE.Scene();
  const cam = new THREE.PerspectiveCamera(45, 1.5, 0.1, 100);
  const presetHistory = [];
  const fakeRenderer = {
    domElement: { width: 128, height: 128 },
    getSize: (v) => v.set(64, 64),
    getPixelRatio: () => 1,
    setPixelRatio() {},
    setSize() {},
  };
  const fakeRaster = {
    preset: 'studio',
    postProcessing: { enabled: true, setSize() {}, updateCameraAndScene() {} },
    setPreset(p) {
      this.preset = p;
      this.postProcessing.enabled = p !== 'fast';
      presetHistory.push(p);
    },
  };
  const fsObj = new FrameSource({ renderer: fakeRenderer, scene: sc, camera: cam, rasterRenderer: fakeRaster, postProcess: false, width: 64, height: 64 });
  fsObj._preparePostProcessing();
  assert.strictEqual(fakeRaster.preset, 'fast', '_preparePostProcessing must force rasterRenderer to fast when postProcess=false');
  fsObj._restorePostProcessing();
  assert.strictEqual(fakeRaster.preset, 'studio', '_restorePostProcessing must restore original studio preset');
  assert.deepStrictEqual(presetHistory, ['fast', 'studio']);
});

// 50. Round 12: cloneTracingCamera DOF metadata, Studio_Lighting auto-keep, UV1 when !bakeShaderGraphs
await test('Round 12: cloneTracingCamera DOF preservation, Studio_Lighting auto-keep & UV1 preservation', async () => {
  const cam = new THREE.PerspectiveCamera(50, 1.5, 0.1, 100);
  cam.userData = { isCameraData: true, dofEnabled: true, focalLengthMm: 50, focusDistance: 3.5, apertureFstop: 2.0 };
  const cloned = cloneTracingCamera(cam, 1.5);
  assert.strictEqual(cloned.userData.dofEnabled, true, 'cloneTracingCamera must preserve dofEnabled');
  assert.strictEqual(cloned.userData.focusDistance, 3.5);
  assert.strictEqual(cloned.userData.apertureFstop, 2.0);

  // buildTracingScene keeps Studio_Lighting lights without explicit lightsGroup & allows UV1 when bakeShaderGraphs=false
  const sc = new THREE.Scene();
  const sysLights = new THREE.Group();
  sysLights.name = 'Studio_Lighting';
  sysLights.userData.isSystemObject = true;
  const key = new THREE.DirectionalLight(0xfff0dd, 2.5);
  key.position.set(4, 6, 4);
  sysLights.add(key);
  const uv1Tex = new THREE.DataTexture(new Uint8Array([255, 255, 255, 255]), 1, 1, THREE.RGBAFormat);
  uv1Tex.channel = 1;
  uv1Tex.needsUpdate = true;
  const geo = new THREE.BoxGeometry(1, 1, 1);
  geo.setAttribute('uv1', geo.attributes.uv.clone());
  const mesh = new THREE.Mesh(geo, new THREE.MeshStandardMaterial({ map: uv1Tex }));
  sc.add(sysLights, mesh);

  const snap = buildTracingScene({ scene: sc, bakeShaderGraphs: false });
  assert.strictEqual(snap.lightCount, 1, 'Studio_Lighting directional light must survive when lightsGroup is omitted');
  assert.strictEqual(snap.meshCount, 1, 'UV1 map must be allowed cleanly when bakeShaderGraphs=false');
  snap.dispose();
});

// 51. Round 12: forceRecompile cacheKey bust, ShaderGraph UV1 CPU eval & HDR emissive normalization
await test('Round 12: ShaderGraph forceRecompile cacheKey bust, UV1 CPU eval & HDR emission normalization', () => {
  const g = new ShaderGraph('Round12');
  const uv1 = g.addNode('UVMap', 0, 0, { channel: 1 });
  const ramp = g.addNode('ColorRamp', 80, 0);
  const bsdf = g.addNode('PrincipledBSDF', 160, 0, { emission: '#ffffff', emissionStrength: 4.0 });
  const out = g.addNode('MaterialOutput', 240, 0);
  g.connect(uv1.id, 'uv', ramp.id, 'fac');
  g.connect(bsdf.id, 'bsdf', out.id, 'surface');

  const mat = new THREE.MeshStandardMaterial();
  applyShaderGraphToMaterial(mat, g);
  const key1 = mat.customProgramCacheKey();
  applyShaderGraphToMaterial(mat, g, { forceRecompile: true });
  const key2 = mat.customProgramCacheKey();
  assert.notStrictEqual(key1, key2, 'forceRecompile=true must invalidate customProgramCacheKey');

  const tex = new THREE.DataTexture(new Uint8Array([200, 10, 10, 255, 10, 200, 10, 255]), 2, 1, THREE.RGBAFormat);
  tex.needsUpdate = true;
  const gUv1 = new ShaderGraph('UV1Check');
  const nUv1 = gUv1.addNode('UVMap', 0, 0, { channel: 1 });
  const img = gUv1.addNode('ImageTexture', 80, 0, { slot: 'color', srgb: false });
  const b2 = gUv1.addNode('PrincipledBSDF', 160, 0);
  const o2 = gUv1.addNode('MaterialOutput', 240, 0);
  gUv1.connect(nUv1.id, 'uv', img.id, 'vector');
  gUv1.connect(img.id, 'color', b2.id, 'baseColor');
  gUv1.connect(b2.id, 'bsdf', o2.id, 'surface');
  const prog = gUv1.compileToBytecode(() => 0);
  const evLeft = evaluateShaderBytecodeCPU(prog, { u: 0.9, v: 0.5, u1: 0.1, v1: 0.5, sampleTexture: (_id, u) => (u < 0.5 ? [0.9, 0.1, 0.1, 1] : [0.1, 0.9, 0.1, 1]) });
  assert.ok(evLeft.base[0] > 0.8 && evLeft.base[1] < 0.2, 'CPU evaluator must sample UV1 (u1=0.1) instead of UV0 (u=0.9)');

  const baked = bakeShaderGraphTextures(THREE, mat, g, { res: 16 });
  assert.ok(baked.emissiveIntensity >= 3.9, `HDR emissiveIntensity must be preserved (got ${baked.emissiveIntensity})`);
  baked.textures.forEach((t) => t.dispose());
});

// 52. Round 12: packSceneForRust flips triangle winding for negative-scale non-instanced meshes
await test('Round 12: packSceneForRust flips winding for non-instanced mirrored mesh', () => {
  const sc = new THREE.Scene();
  const box = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial({ color: 0xffffff }));
  box.scale.set(-1, 1, 1);
  sc.add(box);
  const cam = new THREE.PerspectiveCamera(45, 1, 0.1, 50);
  cam.position.set(0, 0, 5);
  const packed = packSceneForRust({ scene: sc, camera: cam, width: 16, height: 16 });
  const e1 = new THREE.Vector3(packed.pos[3] - packed.pos[0], packed.pos[4] - packed.pos[1], packed.pos[5] - packed.pos[2]);
  const e2 = new THREE.Vector3(packed.pos[6] - packed.pos[0], packed.pos[7] - packed.pos[1], packed.pos[8] - packed.pos[2]);
  const ng = e1.cross(e2);
  const ns = new THREE.Vector3(packed.nrm[0], packed.nrm[1], packed.nrm[2]);
  assert.ok(ng.dot(ns) > 0, 'Mirrored non-instanced mesh geometric normal ng must align with outward shading normal ns');
});

// 53. Round 12: ShadingPopoverUI clears Flat lighting before MatCap & enforceShadowBudget 4096/false lock
await test('Round 12: ShadingPopoverUI clears Flat before MatCap & enforceShadowBudget preserves false / 4096 DirLight', () => withDomStub(() => {
  const order = [];
  const fakePopover = {
    matcapStudio: { toggleMatCapMode: (on, id) => order.push(['matcap', on, id]) },
    app: { _setMeshFlatLighting: (on) => order.push(['flat', on]) },
    lightingButtons: [],
    _updateActiveMatCapUI() {},
  };
  ShadingPopoverUI.prototype.selectMatCap.call(fakePopover, 'clay');
  assert.deepStrictEqual(order, [['flat', false], ['matcap', true, 'clay']], 'selectMatCap must disable Flat lighting before MatCap');

  const sm = new SceneManager(new THREE.Scene());
  const dir = new THREE.DirectionalLight(0xffffff, 2);
  dir.castShadow = true;
  dir.shadow.mapSize.set(4096, 4096);
  const pt = new THREE.PointLight(0xffffff, 2);
  pt.castShadow = true;
  pt.shadow.mapSize.set(4096, 4096);
  let ptMapDisposed = false;
  pt.shadow.map = { dispose() { ptMapDisposed = true; } };
  sm.addObject(dir, null, false, false);
  sm.addObject(pt, null, false, false);

  enforceShadowBudget(sm, dir, 4);
  assert.strictEqual(dir.shadow.mapSize.width, 4096, 'DirectionalLight 4096 shadow map must be preserved');
  assert.strictEqual(pt.shadow.mapSize.width, 2048, 'PointLight shadow map must clamp to 2048');
  assert.strictEqual(ptMapDisposed, true, 'Clamped PointLight must dispose stale shadow.map');
  assert.strictEqual(pt.shadow.map, null);

  pt.castShadow = false;
  enforceShadowBudget(sm, dir, 4);
  assert.strictEqual(pt.castShadow, false, 'User castShadow=false must not be forced back on by enforceShadowBudget');
}));

// 54. Round 12: VideoEncoderClient H264 Level 4.2 priority & ProceduralTextureClient HDRI cache + flipY
await test('Round 12: VideoEncoderClient prefers avc1.64002a before avc1.640028 & ProceduralTextureClient caches hdri', async () => {
  const probedCodecs = [];
  const prevVE = globalThis.VideoEncoder;
  const prevVF = globalThis.VideoFrame;
  globalThis.VideoEncoder = class FakeVideoEncoder {
    static async isConfigSupported(cfg) {
      probedCodecs.push(cfg.codec);
      return { supported: cfg.codec === 'avc1.64002a' };
    }
    configure() {}
    close() {}
  };
  globalThis.VideoFrame = class FakeVideoFrame { close() {} };
  try {
    const caps = await VideoEncoderClient.probeCapabilities({ width: 1280, height: 720, fps: 60 });
    assert.strictEqual(probedCodecs[0], 'avc1.64002a', 'H264 probe must prefer Level 4.2 (1080p60) before Level 4.0');
    assert.strictEqual(caps.mp4Codec, 'avc1.64002a');
  } finally {
    if (prevVE === undefined) delete globalThis.VideoEncoder;
    else globalThis.VideoEncoder = prevVE;
    if (prevVF === undefined) delete globalThis.VideoFrame;
    else globalThis.VideoFrame = prevVF;
  }

  const ptc = new ProceduralTextureClient({ workerUrl: null });
  const dTex = ptc._buildBufferTexture(new Uint8Array(16), 2, 2, false);
  assert.strictEqual(dTex.flipY, true, '_buildBufferTexture DataTexture fallback must match CanvasTexture flipY=true');
  ptc._storeCacheEntry('hdri:test', { isHdri: true, diffuseTexture: dTex, estimatedBytes: 64, leases: 0 });
  assert.ok(ptc.cache.has('hdri:test'), '_storeCacheEntry must cache HDRI entries cleanly');
  ptc.dispose?.();
});

// 55. Round 13: PathTraceRenderManager reuses persistent _webgpuTracer when healthy and disposes via dispose()
await test('Round 13: PathTraceRenderManager reuses healthy _webgpuTracer across frames & disposes on dispose()', async () => {
  const sc = new THREE.Scene();
  sc.add(new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial({ color: 0xdddddd })));
  const cam = new THREE.PerspectiveCamera(45, 1, 0.1, 50);
  cam.position.set(0, 0, 5);
  let renderCalls = 0;
  let disposedCount = 0;
  const fakeTracer = {
    _deviceLost: false,
    device: { tag: 'live-gpu-device' },
    dispose() { disposedCount++; },
    async renderFrame(_packed, { width, height }) {
      renderCalls++;
      return { canvas: { width, height }, width, height, refitted: false };
    },
  };
  const prevDoc = globalThis.document;
  globalThis.document = {
    createElement: (tag) => {
      assert.strictEqual(tag, 'canvas');
      return {
        width: 0,
        height: 0,
        getContext: () => ({ drawImage() {}, clearRect() {} }),
        toDataURL: () => 'data:image/png;base64,iVBORw0KGgo=',
      };
    },
  };
  try {
    const ptm = new PathTraceRenderManager({
      engine: {
        scene: sc,
        camera: cam,
        renderer: { getSize: (v) => v.set(64, 64), toneMapping: THREE.NeutralToneMapping, toneMappingExposure: 1 },
        lights: { group: null },
      },
      sceneManager: { rootContainer: null },
    });
    ptm._webgpuTracer = fakeTracer;
    const r1 = await ptm.renderWebGPU({ samples: 4, scale: 0.5, denoise: false });
    const r2 = await ptm.renderWebGPU({ samples: 4, scale: 0.5, denoise: false });
    assert.strictEqual(renderCalls, 2);
    assert.strictEqual(r1.engine, 'webgpu');
    assert.strictEqual(r2.engine, 'webgpu');
    assert.strictEqual(disposedCount, 0, 'Healthy _webgpuTracer must stay alive between renders');
    assert.strictEqual(ptm._webgpuTracer, fakeTracer);
    ptm.dispose();
    assert.strictEqual(disposedCount, 1, 'PathTraceRenderManager.dispose() must dispose cached _webgpuTracer');
    assert.strictEqual(ptm._webgpuTracer, null);
  } finally {
    if (prevDoc === undefined) delete globalThis.document;
    else globalThis.document = prevDoc;
  }
});

// 56. Round 13: ProceduralTextureClient._buildBufferTexture uploads DataTexture directly without <canvas> allocation
await test('Round 13: ProceduralTextureClient._buildBufferTexture creates DataTexture without allocating 2D canvas', () => {
  const prevDoc = globalThis.document;
  globalThis.document = {
    createElement: () => { throw new Error('Must not allocate 2D canvas in _buildBufferTexture'); },
  };
  try {
    const ptc = new ProceduralTextureClient({ workerUrl: null });
    const tex = ptc._buildBufferTexture(new Uint8ClampedArray([10, 20, 30, 255, 40, 50, 60, 255, 70, 80, 90, 255, 100, 110, 120, 255]), 2, 2, true);
    assert.ok(tex instanceof THREE.DataTexture, '_buildBufferTexture must return THREE.DataTexture');
    assert.strictEqual(tex.flipY, true);
    assert.strictEqual(tex.colorSpace, THREE.SRGBColorSpace);
    tex.dispose();
    ptc.dispose?.();
  } finally {
    if (prevDoc === undefined) delete globalThis.document;
    else globalThis.document = prevDoc;
  }
});

// 57. Round 13: EnvironmentStudio.enableSky(false) restores active/custom HDRI rather than resetting preset cache
await test('Round 13: EnvironmentStudio.enableSky(false) preserves customHdrTexture', () => {
  const sc = new THREE.Scene();
  const customEnv = new THREE.DataTexture(new Uint8Array(16), 2, 2, THREE.RGBAFormat);
  const es = new EnvironmentStudio({ scene: sc });
  es.hdriEnabled = true;
  es.showHdriBackground = true;
  es.customHdrTexture = customEnv;
  es._activeEnvMap = customEnv;
  es._envMapCache.set(es.currentHdriPreset, new THREE.DataTexture(new Uint8Array(16), 2, 2, THREE.RGBAFormat));
  es.enableSky(false);
  assert.strictEqual(sc.background, customEnv, 'enableSky(false) must restore active/custom HDRI background');
});

// 58. Round 13: analyzeFramePixels ignores transparent background pixels (alpha < 8)
await test('Round 13: analyzeFramePixels skips transparent pixels and reports transparentRatio', () => {
  const w = 10, h = 10;
  const rgba = new Uint8ClampedArray(w * h * 4);
  // 80% transparent black pixels, 20% well-lit neutral mid-tone pixels (opaque)
  for (let i = 0; i < w * h; i++) {
    const o = i * 4;
    if (i < 80) {
      rgba[o] = 0; rgba[o + 1] = 0; rgba[o + 2] = 0; rgba[o + 3] = 0;
    } else {
      const v = 90 + ((i - 80) * 5); // ~0.35 .. 0.72 range -> good dynamic range, zero clipping
      rgba[o] = v; rgba[o + 1] = v; rgba[o + 2] = v; rgba[o + 3] = 255;
    }
  }
  const rep = analyzeFramePixels(rgba, w, h);
  assert.strictEqual(rep.ok, true);
  assert.strictEqual(rep.sampledPixels, 20);
  assert.strictEqual(rep.skippedTransparent, 80);
  assert.ok(Math.abs(rep.transparentRatio - 0.8) < 1e-6);
  const cls = classifyExposure(rep);
  assert.strictEqual(cls.status, 'ok', 'Transparent background must not trigger E_EXPOSURE_CLIPPED');

  const rawRep = analyzeFramePixels(rgba, w, h, { ignoreTransparent: false });
  assert.strictEqual(classifyExposure(rawRep).issues[0], 'E_EXPOSURE_CLIPPED');
});

// 59. Round 13: buildTextureAtlas auto-scales textures so zero textures are dropped on tight 2048x2048 pack
await test('Round 13: buildTextureAtlas places 100% of 32x 512px textures inside 2048x2048', () => {
  const count = 32;
  const sw = 512, sh = 512;
  const data = new Uint8Array(sw * sh * 4);
  data.fill(200);
  const metas = new Uint32Array(count * 10);
  const f2u = new Float32Array(1);
  const u32v = new Uint32Array(f2u.buffer);
  const bits = (x) => { f2u[0] = x; return u32v[0]; };
  for (let i = 0; i < count; i++) {
    const b = i * 10;
    metas[b] = 0; metas[b + 1] = sw; metas[b + 2] = sh; metas[b + 3] = 1;
    metas[b + 4] = bits(1); metas[b + 7] = bits(1);
  }
  const atlas = buildTextureAtlas({ data, metas, count }, 2048);
  assert.ok(atlas.width <= 2048 && atlas.height <= 2048, `atlas dims ${atlas.width}x${atlas.height} must fit <= 2048`);
  for (let i = 0; i < count; i++) {
    assert.ok(Math.abs(atlas.rects[i * 4 + 2]) > 0 && atlas.rects[i * 4 + 3] > 0, `Texture ${i} must not be silently dropped`);
  }
});

// 60. Round 13: packSceneForRust & packSceneGeometryForRefit honor geo.drawRange and mat.flatShading
await test('Round 13: packSceneForRust respects geo.drawRange and mat.flatShading=true', () => {
  const sc = new THREE.Scene();
  const geo = new THREE.BoxGeometry(1, 1, 1); // 36 indices = 12 tris
  geo.setDrawRange(0, 6); // only 2 triangles
  const mat = new THREE.MeshStandardMaterial({ color: 0xabcdef, flatShading: true });
  sc.add(new THREE.Mesh(geo, mat));
  const cam = new THREE.PerspectiveCamera(45, 1, 0.1, 50);
  cam.position.set(0, 0, 5);
  const packed = packSceneForRust({ scene: sc, camera: cam, width: 16, height: 16 });
  assert.strictEqual(packed.triCount, 2, `drawRange(0, 6) must pack 2 tris (got ${packed.triCount})`);
  let maxAbsNrm = 0;
  for (let i = 0; i < packed.nrm.length; i++) maxAbsNrm = Math.max(maxAbsNrm, Math.abs(packed.nrm[i]));
  assert.strictEqual(maxAbsNrm, 0, 'mat.flatShading=true must emit zero normals so path tracer uses geometric ng');
  const refit = packSceneGeometryForRefit({ scene: sc, camera: cam, width: 16, height: 16, prevPacked: packed });
  assert.ok(refit && refit.triCount === 2, 'packSceneGeometryForRefit must match drawRange triCount=2');
});

// 61. Round 14: GLTFExporter flips rows manually when exporting DataTexture with flipY=true
await test('Round 14: GLTFExporter flips pixel rows for flipY=true DataTexture during processImage', async () => {
  // 2x2 RGBA: bottom-left/right (y=0 in GL) = RED (255,0,0,255), top-left/right (y=1 in GL) = BLUE (0,0,255,255)
  const px = new Uint8Array([
    255, 0, 0, 255, 255, 0, 0, 255,
    0, 0, 255, 255, 0, 0, 255, 255,
  ]);
  const tex = new THREE.DataTexture(px, 2, 2, THREE.RGBAFormat);
  tex.flipY = true;
  tex.needsUpdate = true;

  let capturedImageData = null;
  const prevDoc = globalThis.document;
  const prevImageData = globalThis.ImageData;
  const prevFileReader = globalThis.FileReader;
  globalThis.ImageData = class MockImageData {
    constructor(data, width, height) { this.data = data; this.width = width; this.height = height; }
  };
  globalThis.FileReader = class MockFileReader {
    readAsArrayBuffer(blob) {
      Promise.resolve(blob.arrayBuffer()).then((buf) => {
        this.result = buf;
        this.onloadend?.();
      });
    }
    readAsDataURL(blob) {
      Promise.resolve(blob.arrayBuffer()).then((buf) => {
        this.result = 'data:application/octet-stream;base64,' + Buffer.from(buf).toString('base64');
        this.onloadend?.();
      });
    }
  };
  const makeCanvas = () => ({
    width: 0,
    height: 0,
    style: {},
    getContext: () => ({
      translate() {},
      scale() {},
      putImageData(imgData) { capturedImageData = imgData; },
    }),
    toDataURL: () => 'data:image/png;base64,iVBORw0KGgo=',
    toBlob: (cb) => cb(new Blob([new Uint8Array([137, 80, 78, 71])], { type: 'image/png' })),
  });
  globalThis.document = {
    createElement: makeCanvas,
    createElementNS: makeCanvas,
  };
  try {
    const sc = new THREE.Scene();
    sc.add(new THREE.Mesh(new THREE.PlaneGeometry(1, 1), new THREE.MeshStandardMaterial({ map: tex })));
    const exporter = new GLTFExporter();
    await exporter.parseAsync(sc, { binary: false });
    assert.ok(capturedImageData, 'GLTFExporter must call putImageData for DataTexture');
    // With flipY=true, canvas row 0 (top of exported PNG) must receive GL row height-1 (BLUE), row 1 receives RED
    assert.strictEqual(capturedImageData.data[2], 255, 'Top row of exported image must match GL top (blue)');
    assert.strictEqual(capturedImageData.data[0], 0);
    assert.strictEqual(capturedImageData.data[2 * 4], 255, 'Bottom row of exported image must match GL bottom (red)');
    assert.strictEqual(capturedImageData.data[2 * 4 + 2], 0);
  } finally {
    if (prevDoc === undefined) delete globalThis.document; else globalThis.document = prevDoc;
    if (prevImageData === undefined) delete globalThis.ImageData; else globalThis.ImageData = prevImageData;
    if (prevFileReader === undefined) delete globalThis.FileReader; else globalThis.FileReader = prevFileReader;
    tex.dispose();
  }
});

// 62. Round 14: WebGPUPathTracer uploadScene avoids _sceneSig poison on error & renderFrame clears _prevCam when !temporal
await test('Round 14: WebGPUPathTracer commits _sceneSig only after GPU upload & ignores/clears _prevCam when temporal=false', async () => {
  const sc = new THREE.Scene();
  sc.add(new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial({ color: 0xffffff })));
  const cam = new THREE.PerspectiveCamera(45, 1, 0.1, 50);
  cam.position.set(0, 0, 5);
  const packed = packSceneForRust({ scene: sc, camera: cam, width: 8, height: 8 });

  const prevGpuUsage = globalThis.GPUBufferUsage;
  globalThis.GPUBufferUsage = { STORAGE: 0x80, COPY_SRC: 0x04, COPY_DST: 0x08, UNIFORM: 0x40 };
  try {
    const pt = new WebGPUPathTracer();
    pt.kernel = {
      loadScene() {},
      refitScene() { return true; },
      exportBvh2ForGpu() {
        return { nodesF32: new Float32Array(8), nodeCount: 1, triGeomF32: new Float32Array(12), triAttrF32: new Float32Array(28), triCount: 1 };
      },
      collapseBvh2ToCwbvh(nodesF32, n) { return _stage2Kernel.collapseBvh2ToCwbvh(nodesF32, n); },
      buildLightBvhRaw(args) { return _stage2Kernel.buildLightBvhRaw(args); },
      exportEmissiveCdfForGpu() { return null; },
      exportPrevTrisForGpu() { return null; },
      exportEnvCdfForGpu() { return null; },
    };
    pt._sceneSig = 'old_sig';
    pt._ensureBuffer = (name) => { if (name === 'accelMega') throw new Error('Simulated OOM'); return {}; };
    assert.throws(() => pt.uploadScene(packed, 0), /Simulated OOM/);
    assert.strictEqual(pt._sceneSig, null, '_sceneSig must not be committed or retained on failed GPU upload');

    // Verify !temporal clears _prevCam instead of writing stale prevCam
    const submittedUniforms = [];
    const fakeBuf = { label: 'buf' };
    const fakeTex = { createView: () => ({}) };
    pt.device = {
      queue: {
        writeBuffer(buf, _off, data) {
          if (buf.isUniform && data.byteLength === 288) {
            submittedUniforms.push(new Float32Array(data.slice(0)));
          }
        },
        submit() {},
        onSubmittedWorkDone: async () => {},
      },
      createBindGroup: () => ({}),
      createCommandEncoder: () => ({
        beginComputePass: () => ({ setPipeline() {}, setBindGroup() {}, dispatchWorkgroups() {}, dispatchWorkgroupsIndirect() {}, end() {} }),
        beginRenderPass: () => ({ setPipeline() {}, setBindGroup() {}, draw() {}, end() {} }),
        copyBufferToBuffer() {},
        finish: () => ({}),
      }),
    };
    pt.ctx = { configure() {}, getCurrentTexture: () => ({ createView: () => ({}) }) };
    pt.canvas = { width: 8, height: 8, getContext: () => pt.ctx };
    pt.format = 'bgra8unorm';
    const fakePipe = { getBindGroupLayout: () => ({}) };
    pt._wfPipelines = { rayGen: fakePipe, intersect: fakePipe, shade: fakePipe, shadow: fakePipe, compact: fakePipe, accum: fakePipe };
    pt._wfLayouts = { stepBGL: {} };
    pt._temporalPipeline = fakePipe;
    pt._denoisePipeline = fakePipe;
    pt._blitPipeline = fakePipe;
    pt._sampler = {};
    pt._clampSampler = {};
    pt._repeatClampSampler = {};
    pt._clampRepeatSampler = {};
    pt._buffers = {
      uniform: { isUniform: true }, bvhNodes: fakeBuf, triGeom: fakeBuf, triAttr: fakeBuf,
      materials: fakeBuf, lights: fakeBuf, accum: fakeBuf, gbuf: fakeBuf, stateBuf: fakeBuf,
      texRects: fakeBuf, prevRad: fakeBuf, prevGbuf: fakeBuf, prevMom: fakeBuf, curMom: fakeBuf,
      denoiseA: fakeBuf, denoiseB: fakeBuf, temporalUniform: fakeBuf, blitUniform: fakeBuf,
      wfPool: fakeBuf, wfRayQueue: fakeBuf, wfShadow: fakeBuf, wfCtrl: fakeBuf, wfIndirect: fakeBuf, wfStep: fakeBuf,
    };
    pt._textures = {
      texArr0: fakeTex, texArr1: fakeTex, texArr2: fakeTex,
      env: fakeTex, envCdf: fakeTex, envRowCdf: fakeTex, emissive: fakeTex, prevTri: fakeTex, instTex: fakeTex, shaderVmTex: fakeTex,
    };
    pt._ensureBuffer = (name) => pt._buffers[name] || fakeBuf;
    pt._ensureWavefrontBuffers = () => 256;
    pt._createWavefrontBindGroups = () => ({ rayGen: {}, intersect: {}, shade: {}, shadow: {}, compact: {}, accum: {} });
    pt._uploadTexture2D = (name) => pt._textures[name] || fakeTex;
    pt._uploadTexture2DArray = (name) => pt._textures[name] || fakeTex;
    pt.kernel.exportBvh2ForGpu = () => ({ nodesF32: new Float32Array([0, 0, 0, 0, 1, 1, 1, 0]), triGeomF32: new Float32Array(12), triAttrF32: new Float32Array(16), triCount: 1 });
    pt._prevCam = new Float32Array(16).fill(99);
    await pt.renderFrame(packed, { width: 8, height: 8, samples: 4, denoise: false, temporal: false });
    assert.strictEqual(pt._prevCam, null, 'renderFrame({ temporal: false }) must clear _prevCam');
    assert.strictEqual(submittedUniforms[0][19], 0, 'usePrevCam flag in uniform must be 0 when temporal=false');
  } finally {
    if (prevGpuUsage === undefined) delete globalThis.GPUBufferUsage; else globalThis.GPUBufferUsage = prevGpuUsage;
  }
});

// 63. Round 14: LightHelper bindLightHelpers handles Group add/remove for shadow budget enforcement & restore
await test('Round 14: LightHelper.bindLightHelpers enforces and restores shadow budget across Group add/remove', () => {
  const sc = new THREE.Scene();
  const listeners = new Map();
  const sm = {
    scene: sc,
    objects: new Map(),
    on(ev, fn) { if (!listeners.has(ev)) listeners.set(ev, []); listeners.get(ev).push(fn); },
    emit(ev, payload) { for (const fn of (listeners.get(ev) || [])) fn(payload); },
    getActiveObject: () => null,
  };
  const makeSpot = (name) => {
    const l = new THREE.SpotLight(0xffffff, 2);
    l.name = name;
    l.castShadow = true;
    sc.add(l);
    sm.objects.set(name, l);
    return l;
  };
  for (let i = 0; i < 3; i++) makeSpot(`L${i}`);
  bindLightHelpers(sm);

  const grp = new THREE.Group();
  const lActiveInGrp = new THREE.SpotLight(0xffffff, 2);
  lActiveInGrp.castShadow = true;
  grp.add(lActiveInGrp);
  sc.add(grp);
  sm.objects.set('Grp', grp);
  sm.emit('objectAdded', { object: grp });
  assert.strictEqual(lActiveInGrp.castShadow, true, '4th shadow light added inside Group must stay enabled');

  const grpExtra = new THREE.Group();
  const lSuppressedInGrp = new THREE.SpotLight(0xffffff, 2);
  lSuppressedInGrp.castShadow = true;
  grpExtra.add(lSuppressedInGrp);
  sc.add(grpExtra);
  sm.objects.set('GrpExtra', grpExtra);
  sm.emit('objectAdded', { object: grpExtra });
  assert.strictEqual(lSuppressedInGrp.castShadow, false, '5th shadow light inside Group must be suppressed by budget');

  sc.remove(grp);
  sm.objects.delete('Grp');
  sm.emit('objectRemoved', { object: grp });
  assert.strictEqual(lSuppressedInGrp.castShadow, true, 'Removing Group with active shadow light must restore suppressed Group light');
});

// 64. Round 14: PostProcessingManager.renderToViewport sets BokehPass aspect per uneven pane
await test('Round 14: PostProcessingManager.renderToViewport updates BokehPass aspect per pane', () => {
  const fakeRenderer = {
    capabilities: { isWebGL2: false },
    getPixelRatio: () => 1,
    getSize: (v) => v.set(800, 600),
    getRenderTarget: () => null,
    getScissorTest: () => false,
    setRenderTarget() {},
    setViewport() {},
    setScissor() {},
    setScissorTest() {},
    clear() {},
    clearDepth() {},
    render() {},
  };
  const sc = new THREE.Scene();
  const cam = new THREE.PerspectiveCamera(45, 1, 0.1, 50);
  const pm = new PostProcessingManager({ renderer: fakeRenderer, scene: sc, camera: cam });
  pm.composer = {
    renderToScreen: false,
    readBuffer: { texture: new THREE.Texture() },
    setSize() {},
    render() {},
  };
  pm.bokehPass = { uniforms: { aspect: { value: 1 } } };
  pm.enabled = true;
  pm.renderToViewport(0, 400, 800, 200, 0.016);
  assert.ok(Math.abs(pm.bokehPass.uniforms.aspect.value - 4.0) < 1e-6, 'Wide pane must set BokehPass aspect=4.0');
  pm.renderToViewport(0, 0, 200, 600, 0.016);
  assert.ok(Math.abs(pm.bokehPass.uniforms.aspect.value - (200 / 600)) < 1e-6, 'Tall pane must set BokehPass aspect=0.333');
});

// 65. Round 14: analyzeFramePixels supports premultiplied alpha option cleanly
await test('Round 14: analyzeFramePixels unpremultiplies bright semi-transparent edges when premultiplied=true', () => {
  const rgba = new Uint8ClampedArray([
    10, 10, 10, 10,     // white edge premultiplied by alpha=10 -> straight ~1.0
    220, 220, 220, 255, // opaque bright
  ]);
  const raw = analyzeFramePixels(rgba, 2, 1, { ignoreTransparent: false });
  const unpremul = analyzeFramePixels(rgba, 2, 1, { ignoreTransparent: false, premultiplied: true });
  assert.strictEqual(raw.darkDetailRatio, 0.5);
  assert.strictEqual(unpremul.darkDetailRatio, 0);
  assert.ok(unpremul.meanLuma > 0.9);
});

// 66. Round 15: Phase 2A generateMipChainRGBA8 produces complete linear-space sRGB mip chain
await test('Round 15: generateMipChainRGBA8 builds exact mip chain & linear-space sRGB average', () => {
  const dim = 256;
  const mip0 = new Uint8Array(dim * dim * 4);
  for (let y = 0; y < dim; y++) {
    for (let x = 0; x < dim; x++) {
      const i = (y * dim + x) * 4;
      const hi = ((x + y) & 1) === 0 ? 255 : 0;
      mip0[i] = hi; mip0[i + 1] = hi; mip0[i + 2] = hi; mip0[i + 3] = 255;
    }
  }
  const srgbMips = generateMipChainRGBA8(mip0, dim, true);
  assert.strictEqual(srgbMips.length, 9, '256x256 mip chain must have 9 levels down to 1x1');
  assert.strictEqual(srgbMips[8].width, 1);
  // Half 1.0 + half 0.0 in linear light = 0.5 -> sRGB ~ 188 (not naive gamma average 128!)
  assert.ok(srgbMips[1].data[0] >= 184 && srgbMips[1].data[0] <= 192, `sRGB mip1 must average in linear light (~188), got ${srgbMips[1].data[0]}`);
  const linMips = generateMipChainRGBA8(mip0, dim, false);
  assert.ok(linMips[1].data[0] >= 126 && linMips[1].data[0] <= 130, `Linear mip1 must average ~128, got ${linMips[1].data[0]}`);
});

// 67. Round 15: Phase 2A buildTieredTextureArrays routes tiers (256/512/1024), preserves NearestFilter & demotes within VRAM cap
await test('Round 15: buildTieredTextureArrays routes tiers 0/1/2, preserves NearestFilter & demotes without drops', () => {
  const f2u = new Float32Array(1);
  const u32v = new Uint32Array(f2u.buffer);
  const bits = (x) => { f2u[0] = x; return u32v[0]; };

  const texSpecs = [
    { w: 64, h: 64, flags: 1 | 256, val: [240, 20, 20, 255] },    // Tier 0 (Nearest, sRGB)
    { w: 512, h: 512, flags: 0, val: [20, 200, 20, 255] },        // Tier 1 (Linear)
    { w: 1024, h: 1024, flags: 1, val: [20, 20, 220, 255] },      // Tier 2 (sRGB)
  ];
  let totalPx = 0;
  for (const t of texSpecs) totalPx += t.w * t.h;
  const data = new Uint8Array(totalPx * 4);
  const metas = new Uint32Array(texSpecs.length * 10);
  let pxOff = 0;
  for (let i = 0; i < texSpecs.length; i++) {
    const t = texSpecs[i];
    for (let p = 0; p < t.w * t.h; p++) {
      const o = (pxOff + p) * 4;
      data[o] = t.val[0]; data[o + 1] = t.val[1]; data[o + 2] = t.val[2]; data[o + 3] = t.val[3];
    }
    const b = i * 10;
    metas[b] = pxOff; metas[b + 1] = t.w; metas[b + 2] = t.h; metas[b + 3] = t.flags;
    metas[b + 4] = bits(1); metas[b + 7] = bits(1);
    pxOff += t.w * t.h;
  }

  const res = buildTieredTextureArrays({ data, metas, count: texSpecs.length }, { maxTextureDim: 2048 });
  assert.strictEqual(res.rects[0], 0);
  assert.strictEqual(res.rects[4], 1);
  assert.strictEqual(res.rects[8], 2);
  assert.ok(res.rects[2] > 0 && res.rects[6] < 0, 'rect.z sign must encode sRGB (+) vs Linear (-)');
  assert.strictEqual(res.tiers[0].layers[0].mips[0].data[0], 240, 'NearestFilter Tier 0 pixel preserved');
  assert.strictEqual(res.tiers[2].mipCount, 11, 'Tier 2 1024px must have 11 mip levels');

  // Tight VRAM cap forces graceful demotion from Tier 2 without dropping texture 2
  const tight = buildTieredTextureArrays({ data, metas, count: texSpecs.length }, { maxTextureDim: 2048, maxVramBytes: 2 * 1024 * 1024 });
  assert.ok(tight.rects[8] >= 0 && tight.rects[8] <= 1, `Demoted Tier 2 texture must land in Tier 0/1 (got ${tight.rects[8]})`);
});

// 68. Round 15b: Phase 2A buildTieredTextureArrays enforces maxArrayLayers across all tiers (including Tier 0)
await test('Round 15b: buildTieredTextureArrays enforces maxArrayLayers across Tier 0/1/2 cleanly', () => {
  const f2u = new Float32Array(1);
  const u32v = new Uint32Array(f2u.buffer);
  const bits = (x) => { f2u[0] = x; return u32v[0]; };
  const makePacked = (dims) => {
    let totalPx = 0;
    for (const [w, h] of dims) totalPx += w * h;
    const data = new Uint8Array(totalPx * 4);
    const metas = new Uint32Array(dims.length * 10);
    let pxOff = 0;
    for (let i = 0; i < dims.length; i++) {
      const [w, h] = dims[i];
      for (let p = 0; p < w * h; p++) {
        const o = (pxOff + p) * 4;
        data[o] = 100 + (i % 100); data[o + 1] = 150; data[o + 2] = 200; data[o + 3] = 255;
      }
      const b = i * 10;
      metas[b] = pxOff; metas[b + 1] = w; metas[b + 2] = h; metas[b + 3] = 1;
      metas[b + 4] = bits(1); metas[b + 7] = bits(1);
      pxOff += w * h;
    }
    return { data, metas, count: dims.length };
  };

  // Case A: 13 textures (5x256, 4x512, 4x1024) with maxArrayLayers=4 -> max 12 active, 1 gracefully skipped
  const pack13 = makePacked([
    [256, 256], [256, 256], [256, 256], [256, 256], [256, 256],
    [512, 512], [512, 512], [512, 512], [512, 512],
    [1024, 1024], [1024, 1024], [1024, 1024], [1024, 1024],
  ]);
  const res13 = buildTieredTextureArrays(pack13, { maxTextureDim: 2048, maxArrayLayers: 4 });
  assert.ok(res13.tiers.every((t) => t.layers.length <= 4), `Every tier must respect maxArrayLayers=4: ${res13.tiers.map((t) => t.layers.length)}`);
  assert.strictEqual(res13.count, 12);
  assert.strictEqual(res13.droppedCount, 1);
  assert.strictEqual(res13.rects[12 * 4], -1, 'Overflow texture beyond 3x maxArrayLayers must mark rect.x = -1');

  // Case B: 10 small 128x128 textures with maxArrayLayers=4 -> Tier 0 spills cleanly to Tier 1 & Tier 2 ([4, 4, 2])
  const pack10Small = makePacked(Array.from({ length: 10 }, () => [128, 128]));
  const res10 = buildTieredTextureArrays(pack10Small, { maxTextureDim: 2048, maxArrayLayers: 4 });
  assert.deepStrictEqual(res10.tiers.map((t) => t.layers.length), [4, 4, 2]);
  assert.strictEqual(res10.count, 10);
  assert.strictEqual(res10.droppedCount, 0);

  // Case C: Combined tight maxVramBytes + maxArrayLayers=2 with 4x1024 -> demotes without exceeding layer cap ([2, 2, 0])
  const pack4Large = makePacked(Array.from({ length: 4 }, () => [1024, 1024]));
  const resCombo = buildTieredTextureArrays(pack4Large, { maxTextureDim: 2048, maxArrayLayers: 2, maxVramBytes: 6 * 1024 * 1024 });
  assert.deepStrictEqual(resCombo.tiers.map((t) => t.layers.length), [2, 2, 0]);
  assert.strictEqual(resCombo.count, 4);
  assert.strictEqual(resCombo.droppedCount, 0);
});

// 69. Round 16: Phase 2B-1 Rust WASM TLAS/CWBVH8 builder builds fast, filters singular, & encodes detSign
await test('Round 16: Rust WASM TLAS builds 10k CWBVH8 fast, filters singular & encodes detSign=-1', () => {
  const N = 10000;
  const bMin = new Float32Array(N * 3);
  const bMax = new Float32Array(N * 3);
  for (let i = 0; i < N; i++) {
    const x = (i % 100) * 2.0;
    const z = Math.floor(i / 100) * 2.0;
    bMin[i * 3] = x; bMin[i * 3 + 1] = 0; bMin[i * 3 + 2] = z;
    bMax[i * 3] = x + 1; bMax[i * 3 + 1] = 1; bMax[i * 3 + 2] = z + 1;
  }
  const t0 = performance.now();
  const cw10k = _stage2Kernel.buildCwbvh8FromBounds(bMin, bMax, N, 2);
  const ms = performance.now() - t0;
  assert.ok(cw10k.nodeCount > 100 && ms < 600, `Rust 10k CWBVH8 build slow/malformed: nodes=${cw10k.nodeCount}, ${ms.toFixed(1)}ms`);

  // Colocated degenerate primitives still split & wrap cleanly in Rust WASM
  const degCw = _stage2Kernel.buildCwbvh8FromBounds(new Float32Array(64 * 3), new Float32Array(64 * 3).fill(1), 64, 2);
  assert.ok(degCw.nodeCount >= 2);

  // Build BLAS + Two-level TLAS via Rust ABI with mirrored + singular instance filtering
  const mMir = new THREE.Matrix4().compose(new THREE.Vector3(2, -3, 4), new THREE.Quaternion(), new THREE.Vector3(-2, 1, 0.5)).elements;
  const mZero = new THREE.Matrix4().makeScale(0, 1, 1).elements;
  _stage2Kernel.clearAbiBlasCache();
  _stage2Kernel.beginAbi(0, 2);
  const scr = _stage2Kernel.allocAbiScratch(9, 9, 6, 0, 0, 0);
  scr.pos.set([0, 0, 0, 1, 0, 0, 0, 1, 0]);
  scr.nrm.set([0, 0, 1, 0, 0, 1, 0, 0, 1]);
  scr.uv.set([0, 0, 1, 0, 0, 1]);
  const bIdx = _stage2Kernel.pushAbiBlasFromScratch(1n, 0n, {
    hasNrm: true, hasUv: true, hasUv1: false, colStride: 0, hasIdx: false, groupsU32: new Uint32Array([0, 1, 0, 0, 0]),
  });
  _stage2Kernel.pushAbiInstance(bIdx, mMir, null, -1, [1, 0.5, 0.2]);
  _stage2Kernel.pushAbiInstance(bIdx, mZero, null, -1, [1, 1, 1]);
  _stage2Kernel.setAbiMaterialsAndLights(new Float32Array(MAT_STRIDE), new Float32Array(16));
  _stage2Kernel.commitAbi({ useTlas: true, shutter: 0, maxLightTexDim: 2048, buildCpuScene: false });
  const views = _stage2Kernel.getAbiGpuViews({ zeroCopy: false });

  assert.strictEqual(views.instanceCount, 1, 'Singular zero-scale instance must be filtered out in Rust TLAS');
  assert.strictEqual(views.gpuTriCount, 1);
  assert.strictEqual(views.tlasNodeCount, 1);
  const f32ToU32 = (f) => { const a = new Float32Array([f]); return new Uint32Array(a.buffer)[0]; };
  assert.strictEqual(f32ToU32(views.instTexF32[24]), 1, 'BLAS root node offset must follow tlasNodeCount=1');
  assert.strictEqual(views.instTexF32[27], -1, 'Mirrored instance must encode detSign=-1');
});

// 70. Round 16: Phase 2B-1 packSceneForRust(supportTlas=true) & packSceneGeometryForRefit deduplicate 10k instances cleanly
await test('Round 16: packSceneForRust(supportTlas) packs 10k InstancedMesh + shared Meshes without duplicating tris', () => {
  const sc = new THREE.Scene();
  const cam = new THREE.PerspectiveCamera(45, 1, 0.1, 200);
  cam.position.set(0, 10, 25); cam.lookAt(0, 0, 0);

  const boxGeo = new THREE.BoxGeometry(1, 1, 1);
  const instMat = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.4 });
  const im = new THREE.InstancedMesh(boxGeo, instMat, 10000);
  const m = new THREE.Matrix4();
  const c = new THREE.Color();
  for (let i = 0; i < 10000; i++) {
    m.makeTranslation((i % 100) * 1.5, 0, Math.floor(i / 100) * 1.5);
    im.setMatrixAt(i, m);
    c.setRGB((i % 10) / 10, 0.5, 0.8);
    im.setColorAt(i, c);
  }
  sc.add(im);

  const sphGeo = new THREE.SphereGeometry(0.5, 16, 12);
  const m1 = new THREE.Mesh(sphGeo, new THREE.MeshStandardMaterial({ color: 0xff2222 }));
  const m2 = new THREE.Mesh(sphGeo, new THREE.MeshStandardMaterial({ color: 0x22ff22 }));
  const m3 = new THREE.Mesh(sphGeo, new THREE.MeshStandardMaterial({ color: 0x2222ff }));
  m1.position.set(-2, 2, 0); m2.position.set(0, 2, 0); m3.position.set(2, 2, 0);
  sc.add(m1, m2, m3);

  const packed = packSceneForRust({ scene: sc, camera: cam, width: 64, height: 64, supportTlas: true });
  assert.ok(packed.tlas, 'packed.tlas must be populated when supportTlas=true');
  assert.strictEqual(packed.tlas.instanceCount, 10003);
  assert.strictEqual(packed.tlas.blasList.length, 2, 'Should produce exactly 2 unique BLAS entries (Box + Sphere)');
  assert.strictEqual(packed.triCount, 0, 'All meshes shared/instanced -> world BLAS #0 has 0 tris');
  assert.ok(packed.tlas.uniqueTriCount < 500, `Unique tris (${packed.tlas.uniqueTriCount}) should stay under 500`);
  assert.ok(packed.tlas.effectiveTriCount > 121000);
  assert.ok(packed.mats.length / MAT_STRIDE <= 6, `Instance colors must NOT explode material table (${packed.mats.length / MAT_STRIDE} mats)`);

  // Moving instances preserves computePackedContentKey & allows fast TLAS refit even across mirrored det flips
  m.makeScale(-1, 1, 1).setPosition(-5, 1, 0);
  im.setMatrixAt(0, m);
  im.instanceMatrix.needsUpdate = true;
  m1.position.x = -3;
  const keyAfterMove = computePackedContentKey(packed);
  assert.strictEqual(keyAfterMove, computePackedContentKey(packed));
  const tRef0 = performance.now();
  const refit = packSceneGeometryForRefit({ scene: sc, camera: cam, width: 64, height: 64, prevPacked: packed });
  const refMs = performance.now() - tRef0;
  assert.ok(refit && refit.tlasRefit, 'TLAS geometry refit must succeed across matrix move & det flip');
  assert.strictEqual(refit.tlasRefit.instanceCount, 10003);
  assert.strictEqual(refit.tlasRefit.instanceMatrices[0], -1);
  assert.strictEqual(refit.tlasRefit.instanceMatrices[12], -5);
  assert.ok(refMs < 80, `TLAS refit should be fast (<80ms), took ${refMs.toFixed(1)}ms`);

  // Modifying instanceColor or material invalidates refit cleanly
  im.setColorAt(0, new THREE.Color(0x00ff00));
  im.instanceColor.needsUpdate = true;
  const refitAfterCol = packSceneGeometryForRefit({ scene: sc, camera: cam, width: 64, height: 64, prevPacked: packed });
  assert.strictEqual(refitAfterCol, null, 'instanceColor edit must invalidate TLAS refit signature');
});

// 71. Round 16: buildTracingScene(preserveInstancing=true) keeps 10k InstancedMesh without flattening
await test('Round 16: buildTracingScene(preserveInstancing=true) preserves 10k InstancedMesh', () => {
  const sc = new THREE.Scene();
  const im = new THREE.InstancedMesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial({ color: 0xabcdef }), 10000);
  const m = new THREE.Matrix4();
  for (let i = 0; i < 10000; i++) {
    im.setMatrixAt(i, m.makeTranslation(i % 100, 0, Math.floor(i / 100)));
    im.setColorAt(i, new THREE.Color(0x112233));
  }
  sc.add(im);
  const snap = buildTracingScene({ scene: sc, maxTriangles: 200000, bakeShaderGraphs: false, preserveInstancing: true });
  assert.strictEqual(snap.meshCount, 1);
  assert.strictEqual(snap.triangleCount, 12);
  assert.strictEqual(snap.instanceCount, 10000);
  const child = snap.scene.children.find((o) => o.isInstancedMesh);
  assert.ok(child && child.count === 10000 && child.instanceColor);
});

// 72. Round 16b: Phase 2B-1 QA hardens P0-2, P1-2, P1-3, P1-4 & P2-1
await test('Round 16b: Phase 2B-1 handles pre-allocated InstancedMesh, all-singular TLAS, mixed det flip, normal/index dirty & multi-mat sig', () => {
  // P0-2: capacity 100 with count=10 and count=0
  const capSc = new THREE.Scene();
  const capIm = new THREE.InstancedMesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial({ color: 0xff0000 }), 100);
  const idM = new THREE.Matrix4();
  for (let i = 0; i < 10; i++) {
    capIm.setMatrixAt(i, idM.makeTranslation(i, 0, 0));
    capIm.setColorAt(i, new THREE.Color(0x00ff00));
  }
  capIm.count = 10;
  capSc.add(capIm);
  const snap10 = buildTracingScene({ scene: capSc, maxTriangles: 1000, bakeShaderGraphs: false, preserveInstancing: true });
  assert.strictEqual(snap10.instanceCount, 10);
  const outIm = snap10.scene.children.find((o) => o.isInstancedMesh);
  assert.ok(outIm && outIm.instanceMatrix.array.length === 160 && outIm.instanceColor.array.length === 30);

  capIm.count = 0;
  const snap0 = buildTracingScene({ scene: capSc, maxTriangles: 1000, bakeShaderGraphs: false, preserveInstancing: true });
  assert.strictEqual(snap0.meshCount, 0);

  // P1-3: all-singular TLAS produces 0 tris and 0 instances (zero ghost BLAS copy)
  _stage2Kernel.clearAbiBlasCache();
  _stage2Kernel.beginAbi(0, 2);
  const gScr = _stage2Kernel.allocAbiScratch(9, 9, 6, 0, 0, 0);
  gScr.pos.set([0, 0, 0, 1, 0, 0, 0, 1, 0]);
  gScr.nrm.set([0, 0, 1, 0, 0, 1, 0, 0, 1]);
  gScr.uv.set([0, 0, 1, 0, 0, 1]);
  const gBlas = _stage2Kernel.pushAbiBlasFromScratch(77n, 0n, {
    hasNrm: true, hasUv: true, hasUv1: false, colStride: 0, hasIdx: false, groupsU32: new Uint32Array([0, 1, 0, 0, 0]),
  });
  const zeroM = new Float32Array(16);
  _stage2Kernel.pushAbiInstance(gBlas, zeroM, null, -1, [1, 1, 1]);
  _stage2Kernel.pushAbiInstance(gBlas, zeroM, null, -1, [1, 1, 1]);
  _stage2Kernel.setAbiMaterialsAndLights(new Float32Array(MAT_STRIDE), new Float32Array(16));
  _stage2Kernel.commitAbi({ useTlas: true, shutter: 0, maxLightTexDim: 2048, buildCpuScene: false });
  const allSing = _stage2Kernel.getAbiGpuViews({ zeroCopy: false });
  assert.strictEqual(allSing.instanceCount, 0);
  assert.strictEqual(allSing.gpuTriCount, 0);
  assert.strictEqual(allSing.tlasNodeCount, 0);

  // P1-4 + P2-1: unique regular mesh in mixed TLAS scene invalidates refit on det<0 flip and normal/index edit
  const mixSc = new THREE.Scene();
  const mixCam = new THREE.PerspectiveCamera(45, 1, 0.1, 50);
  mixCam.position.set(0, 0, 5);
  const imHero = new THREE.InstancedMesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial({ color: 0xffffff }), 2);
  imHero.setMatrixAt(0, new THREE.Matrix4().makeTranslation(-2, 0, 0));
  imHero.setMatrixAt(1, new THREE.Matrix4().makeTranslation(2, 0, 0));
  const uniqGeo = new THREE.PlaneGeometry(1, 1);
  const uniqMesh = new THREE.Mesh(uniqGeo, new THREE.MeshStandardMaterial({ color: 0x33aa44 }));
  mixSc.add(imHero, uniqMesh);

  const pMix0 = packSceneForRust({ scene: mixSc, camera: mixCam, width: 32, height: 32, supportTlas: true });
  uniqMesh.scale.set(-1, 1, 1);
  const rFlip = packSceneGeometryForRefit({ scene: mixSc, camera: mixCam, width: 32, height: 32, prevPacked: pMix0 });
  assert.strictEqual(rFlip, null, 'P1-4: flipping det<0 on world-routed unique mesh must invalidate refit');

  uniqMesh.scale.set(1, 1, 1);
  const pMix1 = packSceneForRust({ scene: mixSc, camera: mixCam, width: 32, height: 32, supportTlas: true });
  const keyBeforeNorm = pMix1.tlas.blasList[0].key;
  imHero.geometry.attributes.normal.needsUpdate = true;
  const rNormDirty = packSceneGeometryForRefit({ scene: mixSc, camera: mixCam, width: 32, height: 32, prevPacked: pMix1 });
  assert.strictEqual(rNormDirty, null, 'P2-1: mutating BLAS normal.needsUpdate must invalidate TLAS refit');
  const pMix2 = packSceneForRust({ scene: mixSc, camera: mixCam, width: 32, height: 32, supportTlas: true });
  assert.notStrictEqual(pMix2.tlas.blasList[0].key, keyBeforeNorm, 'P2-1: BLAS key must reflect normal.version');

  // P1-2: Multi-material BLAS matSig changes when earlier scene material shifts
  const mmSc = new THREE.Scene();
  const filler = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), new THREE.MeshStandardMaterial({ color: 0x999999 }));
  const mmBoxGeo = new THREE.BoxGeometry(1, 1, 1);
  const mmMats = Array.from({ length: 6 }, (_, i) => new THREE.MeshStandardMaterial({ color: i === 4 ? 0x00ff00 : 0x0000ff }));
  const mmA = new THREE.Mesh(mmBoxGeo, mmMats);
  const mmB = new THREE.Mesh(mmBoxGeo, mmMats);
  mmB.position.x = 2;
  mmSc.add(filler, mmA, mmB);
  const pm0 = packSceneForRust({ scene: mmSc, camera: mixCam, width: 32, height: 32, supportTlas: true });
  const sig0 = pm0.tlas.blasList[0].matSig;
  const key0 = computePackedContentKey(pm0);
  mmSc.remove(filler);
  const pm1 = packSceneForRust({ scene: mmSc, camera: mixCam, width: 32, height: 32, supportTlas: true });
  assert.notStrictEqual(pm1.tlas.blasList[0].matSig, sig0, 'P1-2: multi-material matSig must reflect shifted matId indices');
  assert.notStrictEqual(computePackedContentKey(pm1), key0);
});

// Round 17 (#73): Phase 2B-2 Wavefront Path Tracing storage-buffer limits, tiling & WGSL parity guards
await test('Phase 2B-2 Wavefront: computeWaveTileCap respects binding limits & all 6 WGSL stages use <= 8 storage buffers', () => {
  assert.strictEqual(computeWaveTileCap(64 * 64, 128 * 1024 * 1024), 4096);
  assert.strictEqual(computeWaveTileCap(1920 * 1080, 128 * 1024 * 1024), MAX_WAVE_PATHS);
  assert.strictEqual(computeWaveTileCap(160 * 120, 128 * 1024 * 1024, 4096), 4096);

  const tightLimit = 16 * 1024 * 1024;
  const cap4k = computeWaveTileCap(3840 * 2160, tightLimit);
  assert.ok(cap4k > 0 && cap4k <= Math.floor(tightLimit / 256), `Tight binding cap violated: cap4k=${cap4k}`);
  assert.ok(cap4k * WF_POOL_VEC4_PER_SLOT * 16 <= tightLimit, 'wfPool must fit under maxStorageBufferBindingSize');
  assert.ok(3 * cap4k * WF_SHADOW_VEC4_PER_RAY * 16 <= tightLimit, 'wfShadowBuf must fit under maxStorageBufferBindingSize');
  assert.ok(2 * cap4k * 4 <= tightLimit, 'wfRayQueue must fit under maxStorageBufferBindingSize');
  assert.ok(WF_CTRL_BYTES <= tightLimit);

  const expectedCounts = {
    wfPrepIndirect: 2,
    wfRayGen: 8,
    wfIntersect: 4,
    wfShade: 8,
    wfShadow: 6,
    wfAccum: 6,
  };
  for (const [name, expected] of Object.entries(expectedCounts)) {
    const src = WAVEFRONT_WGSL_SHADERS[name];
    assert.ok(typeof src === 'string' && src.length > 100, `Missing Wavefront WGSL shader: ${name}`);
    const matches = src.match(/var<storage,/g) || [];
    assert.strictEqual(matches.length, expected, `${name} storage buffer count mismatch: got ${matches.length}, expected ${expected}`);
    assert.ok(matches.length <= 8, `${name} exceeds WebGPU 1.0 Core max 8 storage buffers`);
  }

  assert.ok(WAVEFRONT_WGSL_SHADERS.wfShade.includes('alphaCutoff'), 'wfShade must support alphaCutoff cutout');
  assert.ok(WAVEFRONT_WGSL_SHADERS.wfShade.includes('mediumSigma'), 'wfShade must support Beer-Lambert volume absorption');
  assert.ok(WAVEFRONT_WGSL_SHADERS.wfShade.includes('noShadow'), 'wfShade must support analytic noShadow shortcut');
  assert.ok(WAVEFRONT_WGSL_SHADERS.wfShade.includes('sampleEnvCdf'), 'wfShade must support 2D HDRI CDF NEE');
  assert.ok(WAVEFRONT_WGSL_SHADERS.wfAccum.includes('primaryMatId') && WAVEFRONT_WGSL_SHADERS.wfAccum.includes('convergedFlag'));
  assert.ok(WAVEFRONT_WGSL_SHADERS.wfIntersect.includes('loadInstTexel'), 'wfIntersect must support Two-Level TLAS');

  // P2-1: selectRequiredGpuLimits scales cleanly up to 1 GiB when supported and clamps cleanly below 1 GiB
  const lim2G = selectRequiredGpuLimits({ maxBufferSize: 2147483648, maxStorageBufferBindingSize: 2147483644 });
  assert.strictEqual(lim2G.maxBufferSize, 1024 * 1024 * 1024);
  assert.strictEqual(lim2G.maxStorageBufferBindingSize, 1024 * 1024 * 1024);
  const lim512 = selectRequiredGpuLimits({ maxBufferSize: 536870912, maxStorageBufferBindingSize: 536870912 });
  assert.strictEqual(lim512.maxBufferSize, 536870912);
  assert.strictEqual(lim512.maxStorageBufferBindingSize, 536870912);
});

// Round 18 (#74): Phase 2B-3 Rust WASM Quantized 8-Wide CWBVH conservatism & zero-drop collapse
await test('Phase 2B-3 CWBVH (Rust WASM): IEEE-754 quantization, 10k compression & zero-drop collapse', () => {
  const collectCwbvhPrims = (nodesU32, nodeCount, bminCheck = null, bmaxCheck = null) => {
    const prims = [];
    const stack = [0];
    while (stack.length > 0) {
      const ni = stack.pop();
      assert.ok(ni >= 0 && ni < nodeCount, `Out-of-bounds CWBVH node index ${ni}/${nodeCount}`);
      const nb = ni * CWBVH_NODE_U32;
      const childBase = nodesU32[nb + 4];
      const primBase = nodesU32[nb + 5];
      const m0 = nodesU32[nb + 6];
      const m1 = nodesU32[nb + 7];
      for (let s = 0; s < 8; s++) {
        const m = ((s < 4 ? m0 : m1) >>> ((s & 3) * 8)) & 0xFF;
        if (m === 0) continue;
        const box = decodeCwbvhChildAabb(nodesU32, ni, s);
        const code = m >> 5;
        if (code >= 2) {
          const cnt = code - 1;
          const start = primBase + (m & 31);
          for (let k = 0; k < cnt; k++) {
            const pi = start + k;
            prims.push(pi);
            if (bminCheck && bmaxCheck) {
              assert.ok(box[0] <= bminCheck[pi * 3] + 1e-6 && box[3] >= bmaxCheck[pi * 3] - 1e-6);
            }
          }
        } else {
          stack.push(childBase + (m & 7));
        }
      }
    }
    return prims;
  };

  // 1. 1-triangle root leaf + conservative bounds decode
  const c1 = _stage2Kernel.buildCwbvh8FromBounds(new Float32Array([0, 0, 0]), new Float32Array([1, 1, 1]), 1, 4);
  assert.strictEqual(c1.nodeCount, 1);
  assert.deepStrictEqual(collectCwbvhPrims(c1.nodesU32, c1.nodeCount), [0]);
  const b1Dec = decodeCwbvhChildAabb(c1.nodesU32, 0, 0);
  assert.ok(b1Dec[0] <= 0 && b1Dec[3] >= 1.0);

  // 2. 10,000-instance grid: shallow depth, fast (< 100ms), 100% prim parity
  const n10k = 10000;
  const gMin = new Float32Array(n10k * 3);
  const gMax = new Float32Array(n10k * 3);
  for (let i = 0; i < n10k; i++) {
    const x = (i % 100) * 1.5;
    const z = Math.floor(i / 100) * 1.5;
    gMin[i * 3] = x; gMin[i * 3 + 1] = 0; gMin[i * 3 + 2] = z;
    gMax[i * 3] = x + 1; gMax[i * 3 + 1] = 1; gMax[i * 3 + 2] = z + 1;
  }
  const t0 = performance.now();
  const c10k = _stage2Kernel.buildCwbvh8FromBounds(gMin, gMax, n10k, 2);
  const collapseMs = performance.now() - t0;
  assert.ok(c10k.nodeCount * CWBVH_NODE_BYTES < c10k.bvh2NodeCount * 32 * 0.65, 'Expected CWBVH <= 65% of BVH2 bytes');
  assert.ok(collapseMs < 100, `Rust CWBVH build slow: ${collapseMs.toFixed(1)} ms`);
  const seen10k = collectCwbvhPrims(c10k.nodesU32, c10k.nodeCount);
  seen10k.sort((a, b) => a - b);
  assert.strictEqual(seen10k.length, n10k);
  for (let i = 0; i < n10k; i++) assert.strictEqual(seen10k[i], i);

  // 3. 50 co-located degenerate primitives (triggers leafWrapper splitting > 36)
  const dMin = new Float32Array(50 * 3).fill(-0.1);
  const dMax = new Float32Array(50 * 3).fill(0.1);
  const c50 = _stage2Kernel.buildCwbvh8FromBounds(dMin, dMax, 50, 50);
  const seen50 = collectCwbvhPrims(c50.nodesU32, c50.nodeCount).sort((a, b) => a - b);
  assert.strictEqual(seen50.length, 50);
  for (let i = 0; i < 50; i++) assert.strictEqual(seen50[i], i);

  // 4. Mixed sibling leaf offset gap > 31 + malformed 1-node mock
  const mF = new Float32Array(5 * 8);
  const mU = new Uint32Array(mF.buffer);
  const setBox = (ni, x0, y0, z0, x1, y1, z1, a, meta) => {
    const b = ni * 8;
    mF[b] = x0; mF[b + 1] = y0; mF[b + 2] = z0; mU[b + 3] = a;
    mF[b + 4] = x1; mF[b + 5] = y1; mF[b + 6] = z1; mU[b + 7] = meta;
  };
  setBox(0, 0, 0, 0, 10, 10, 10, 2, 0);
  setBox(1, 0, 0, 0, 1, 1, 1, 0, 1);
  setBox(2, 1, 0, 0, 10, 10, 10, 4, 0);
  setBox(3, 1, 0, 0, 8, 8, 8, 1, 39);
  setBox(4, 8, 0, 0, 10, 10, 10, 40, 2);
  const cGap = _stage2Kernel.collapseBvh2ToCwbvh(mF, 5);
  const seenGap = collectCwbvhPrims(cGap.nodesU32, cGap.nodeCount).sort((a, b) => a - b);
  assert.strictEqual(seenGap.length, 42);
  for (let i = 0; i < 42; i++) assert.strictEqual(seenGap[i], i);

  const dummy = _stage2Kernel.collapseBvh2ToCwbvh(new Float32Array([0, 0, 0, 0, 1, 1, 1, 0]), 1);
  assert.strictEqual(dummy.nodeCount, 1);
  assert.strictEqual(dummy.nodesU32.length, CWBVH_NODE_U32);
  assert.strictEqual(CWBVH_NODE_BYTES, 80);
});

// Round 19 (#75): Phase 2C-1 Rust WASM Power-Weighted Spatial + Orientation-Cone Light BVH
await test('Phase 2C-1 Light BVH (Rust WASM): SAOH build, Monte Carlo unbiasedness & exact MIS reciprocity', () => {
  const numAnalytic = 152; // 100 scattered + 50 co-located spots + 2 distant suns (+ 2 zero-intensity skipped)
  const lights = new Float32Array((numAnalytic + 2) * 16);
  for (let i = 0; i < 100; i++) {
    const b = i * 16;
    const x = ((i * 7) % 20) - 10;
    const z = ((i * 13) % 20) - 10;
    const kind = i % 3 === 0 ? 3 : (i % 2 === 0 ? 2 : 0);
    lights[b] = kind;
    lights[b + 1] = x; lights[b + 2] = 2 + (i % 5); lights[b + 3] = z;
    lights[b + 4] = 1 + (i % 4); lights[b + 5] = 0.8; lights[b + 6] = 0.5;
    if (kind === 2) {
      lights[b + 7] = 0; lights[b + 8] = -1; lights[b + 9] = 0;
      lights[b + 10] = 0.1; lights[b + 11] = Math.cos(0.6); lights[b + 12] = Math.cos(0.4);
    } else if (kind === 3) {
      lights[b + 7] = 0; lights[b + 8] = -1; lights[b + 9] = 0;
      lights[b + 11] = 0.4; lights[b + 12] = 0.3; lights[b + 13] = 1; lights[b + 14] = 0; lights[b + 15] = 0;
    } else {
      lights[b + 10] = 0.15;
    }
  }
  for (let i = 100; i < 150; i++) {
    const b = i * 16;
    lights[b] = 2;
    lights[b + 1] = 12; lights[b + 2] = 5; lights[b + 3] = 12;
    lights[b + 4] = 0.5; lights[b + 5] = 0.5; lights[b + 6] = 0.5;
    lights[b + 7] = 0; lights[b + 8] = -1; lights[b + 9] = 0;
    lights[b + 10] = 0.05; lights[b + 11] = Math.cos(0.8); lights[b + 12] = Math.cos(0.5);
  }
  lights[150 * 16] = 1; lights[150 * 16 + 4] = 2.5; lights[150 * 16 + 5] = 2.0; lights[150 * 16 + 6] = 1.5;
  lights[151 * 16] = 1; lights[151 * 16 + 4] = 0.5; lights[151 * 16 + 5] = 0.7; lights[151 * 16 + 6] = 1.0;
  lights[152 * 16] = 0; lights[153 * 16] = 3;

  const emCount = 200;
  const triGeom = new Float32Array(emCount * 12);
  const prevGeom = new Float32Array(emCount * 12);
  const triAttr = new Float32Array(emCount * 16);
  const emCdf = new Float32Array(emCount * 4);
  const emCdfU32 = new Uint32Array(emCdf.buffer);
  for (let i = 0; i < emCount; i++) {
    const x = i < 45 ? 0 : ((i % 20) - 10);
    const z = i < 45 ? 0 : (Math.floor(i / 20) - 5);
    const gb = i * 12;
    triGeom[gb] = x; triGeom[gb + 1] = 3; triGeom[gb + 2] = z;
    triGeom[gb + 4] = 0.25; triGeom[gb + 8] = 0; triGeom[gb + 10] = 0.25;
    prevGeom[gb] = x - 0.1; prevGeom[gb + 1] = 3; prevGeom[gb + 2] = z;
    prevGeom[gb + 4] = 0.25; prevGeom[gb + 10] = 0.25;
    triAttr[i * 16 + 15] = 0.5 * 0.25 * 0.25;
    emCdfU32[i * 4] = i;
    emCdf[i * 4 + 2] = (1 + (i % 5)) / 0.03125;
  }

  const packedTree = _stage2Kernel.buildLightBvhRaw({
    lightsF32: lights,
    emCdfF32: emCdf,
    emCount,
    triGeomF32: triGeom,
    triAttrF32: triAttr,
    prevGeomF32: prevGeom,
    worldTriCount: emCount,
  });
  assert.strictEqual(packedTree.analyticLocalCount, 150);
  assert.strictEqual(packedTree.distantCount, 2);
  assert.strictEqual(packedTree.emCount, emCount);
  assert.ok(packedTree.analyticNodeCount > 0 && packedTree.emissiveNodeCount > 0);
  assert.strictEqual(packedTree.texData.length, packedTree.texW * packedTree.texH * 4);

  const pt = [0.5, 0.0, 0.5];
  const nrm = [0, 1, 0];
  const emRoot = Math.round(packedTree.texData[4]);
  const entryOff = Math.round(packedTree.texData[5]);
  for (let ei = 0; ei < emCount; ei++) {
    const ti = Math.round(packedTree.texData[(entryOff + ei) * 4 + 3]);
    const evalPdf = evalEmissiveLightBvhPdfCpu(packedTree.texData, ei, pt, nrm, false, triAttr[ti * 16 + 15]);
    assert.ok(evalPdf > 0, `Emissive entry ${ei} unexpectedly culled above horizon`);
  }

  let exactAnalyticSum = 0;
  for (let i = 0; i < 152; i++) {
    const b = i * 16;
    const kind = lights[b];
    if (kind === 1 || kind === 0) exactAnalyticSum += 1;
    else if (kind === 2) {
      const dx = pt[0] - lights[b + 1], dy = pt[1] - lights[b + 2], dz = pt[2] - lights[b + 3];
      const len = Math.hypot(dx, dy, dz) || 1;
      if ((dx * lights[b + 7] + dy * lights[b + 8] + dz * lights[b + 9]) / len > lights[b + 11]) exactAnalyticSum += 1;
    } else if (kind === 3) {
      const dx = pt[0] - lights[b + 1], dy = pt[1] - lights[b + 2], dz = pt[2] - lights[b + 3];
      if (dx * lights[b + 7] + dy * lights[b + 8] + dz * lights[b + 9] > 0) exactAnalyticSum += 1;
    }
  }
  const N = 50000;
  let mcAnalytic = 0, mcEmissive = 0, misMismatch = 0;
  for (let s = 0; s < N; s++) {
    const u = (s + 0.5) / N;
    const sa = sampleAnalyticLightBvhCpu(packedTree.texData, pt, nrm, false, u);
    assert.ok(sa.valid && sa.pmf > 0);
    const b = sa.idx * 16, kind = lights[b];
    let fVal = 0;
    if (kind === 1 || kind === 0) fVal = 1;
    else if (kind === 2) {
      const dx = pt[0] - lights[b + 1], dy = pt[1] - lights[b + 2], dz = pt[2] - lights[b + 3];
      const len = Math.hypot(dx, dy, dz) || 1;
      if ((dx * lights[b + 7] + dy * lights[b + 8] + dz * lights[b + 9]) / len > lights[b + 11]) fVal = 1;
    } else if (kind === 3) {
      const dx = pt[0] - lights[b + 1], dy = pt[1] - lights[b + 2], dz = pt[2] - lights[b + 3];
      if (dx * lights[b + 7] + dy * lights[b + 8] + dz * lights[b + 9] > 0) fVal = 1;
    }
    mcAnalytic += fVal / sa.pmf;
    const se = sampleLightBvhTreeCpu(packedTree.texData, emRoot, pt, nrm, false, u);
    assert.ok(se.valid && se.pmf > 0);
    mcEmissive += 1 / (se.pmf * emCount);
    const sampleAreaPdf = se.pmf / triAttr[se.idx * 16 + 15];
    const evalAreaPdf = evalEmissiveLightBvhPdfCpu(packedTree.texData, se.idx, pt, nrm, false, triAttr[se.idx * 16 + 15]);
    if (Math.abs(sampleAreaPdf - evalAreaPdf) > 1e-4) misMismatch++;
  }
  assert.strictEqual(misMismatch, 0, 'Emissive Light BVH sample/eval PDF mismatch');
  assert.ok(Math.abs((mcAnalytic / N) - exactAnalyticSum) / Math.max(exactAnalyticSum, 1) < 0.03);
  assert.ok(Math.abs(mcEmissive / N - 1.0) < 0.03);

  const shadeMatches = WAVEFRONT_WGSL_SHADERS.wfShade.match(/var<storage,/g) || [];
  assert.strictEqual(shadeMatches.length, 8, 'wfShade must keep <= 8 storage buffers');
  assert.ok(WAVEFRONT_WGSL_SHADERS.wfShade.includes('sampleAnalyticLightBvh'));
  assert.ok(WAVEFRONT_WGSL_SHADERS.wfShade.includes('evalEmissiveLightBvhPdf'));
});

await test('Phase 2C-2 ReSTIR DI: policy gate, 8-storage-buffer cap & 50k Pairwise MIS unbiasedness', async () => {
  // 1. Policy gate edge cases (Stage 3 removes <4 light, DOF, shutter, and maxSbb hard gates)
  assert.strictEqual(shouldEnableRestirDi({ integrator: 'wavefront', restirDiOpt: 'auto', numAnalytic: 1, numEmissive: 0 }), true, 'Stage 3: auto enables from >=1 light');
  assert.strictEqual(shouldEnableRestirDi({ integrator: 'wavefront', restirDiOpt: 'auto', numAnalytic: 2, numEmissive: 1 }), true, 'Stage 3: auto enables for 3 lights');
  assert.strictEqual(shouldEnableRestirDi({ integrator: 'wavefront', restirDiOpt: 'auto', numAnalytic: 10, aperture: 0.05 }), true, 'Stage 3: auto enables with DOF aperture');
  assert.strictEqual(shouldEnableRestirDi({ integrator: 'wavefront', restirDiOpt: 'auto', numAnalytic: 10, shutter: 0.5 }), true, 'Stage 3: auto enables with motion blur shutter');
  assert.strictEqual(shouldEnableRestirDi({ integrator: 'wavefront', restirDiOpt: true, numAnalytic: 2, aperture: 0.05 }), true, 'explicit true enables');
  assert.strictEqual(shouldEnableRestirDi({ integrator: 'wavefront', restirDiOpt: false, numAnalytic: 32 }), false, 'explicit false always disables');
  assert.strictEqual(shouldEnableRestirDi({ integrator: 'megakernel', restirDiOpt: true, numAnalytic: 32 }), false, 'disabled for non-wavefront integrator');
  assert.strictEqual(shouldEnableRestirDi({ integrator: 'wavefront', restirDiOpt: true, numAnalytic: 0, numEmissive: 0 }), false, 'disabled when zero lights');
  assert.strictEqual(shouldEnableRestirDi({ integrator: 'wavefront', restirDiOpt: true, numAnalytic: 16, pixelCount: 3840 * 2160, maxStorageBindingSize: 128 * 1024 * 1024 }), true, 'Stage 3: tiled Super-Tile ReSTIR DI runs even above 128 MiB');

  // 2. WebGPU 1.0 Core 8-storage-buffer limit across ALL ReSTIR DI & Wavefront stages
  const countStorage = (src) => (src.match(/var<storage,/g) || []).length;
  for (const [name, wgsl] of [...Object.entries(RESTIR_DI_WGSL_SHADERS), ...Object.entries(WAVEFRONT_WGSL_SHADERS)]) {
    const n = countStorage(wgsl);
    assert.ok(n <= 8, `${name} exceeded 8 storage buffers: ${n}`);
  }
  assert.strictEqual(RESTIR_DI_WGSL_SHADERS.restirInit, undefined, 'Stage 3: legacy restirInit must be removed in favor of fused wfShadeRestir');
  assert.ok(RESTIR_DI_WGSL_SHADERS.wfShadeRestir.includes('wfShadeMain'), 'wfShadeRestir must fuse wavefront bounce shading + ReSTIR WIS');
  assert.strictEqual(countStorage(WAVEFRONT_WGSL_SHADERS.wfAccum), 6, 'wfAccum must use 6 storage buffers (<= 8)');
  assert.ok(WAVEFRONT_WGSL_SHADERS.wfShade.includes('!restirPrimary && hasAnalytic && hasHdri'), 'wfShade must guard HDRI coin-flip behind !restirPrimary');
  assert.ok(WAVEFRONT_WGSL_SHADERS.wfShade.includes('(flags & 32u) != 0u') && WAVEFRONT_WGSL_SHADERS.wfShade.includes('nextHdriHalf = groupScale > 1.5'), 'wfShade must track explicit 32u prevHdriGroupHalf flag for sky-miss MIS');
  assert.ok(RESTIR_DI_WGSL_SHADERS.restirShade.includes('evalEmissiveLightBvhPdf'), 'restirShade must compute exact Light BVH emissive MIS');
  assert.ok(RESTIR_DI_WGSL_SHADERS.restirTemporal.includes('pPrevAtN'), 'restirTemporal must evaluate current-epoch pPrevAtN');

  // 2b. computeRestirTemporalContentSig invalidation, -0.0 canonicalization & Stage 3 lightStableIds
  const baseLights = new Float32Array(32);
  baseLights[0] = 0; baseLights[1] = 1.0; baseLights[2] = 2.0; baseLights[4] = 10.0;
  const negZeroLights = new Float32Array(baseLights);
  negZeroLights[3] = -0.0;
  const movedLights = new Float32Array(baseLights);
  movedLights[1] = 1.5;
  const basePos = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]);
  const movedPos = new Float32Array([0, 0, 0, 1, 2.0, 0, 0, 1, 0]);
  const baseInst = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0]);
  const movedInst = new Float32Array([1, 0, 0, 3, 0, 1, 0, 0, 0, 0, 1, 0]);
  const baseStable = new Uint32Array([0x11112222, 0x33334444]);
  const changedStable = new Uint32Array([0x11112222, 0x55556666]);
  const sigBase = computeRestirTemporalContentSig({ lightsF32: baseLights, posF32: basePos, instanceMatricesF32: baseInst, numLights: 2, triCount: 1, sceneSig: 's0' });
  const sigNegZero = computeRestirTemporalContentSig({ lightsF32: negZeroLights, posF32: basePos, instanceMatricesF32: baseInst, numLights: 2, triCount: 1, sceneSig: 's0' });
  const sigMovedLightLegacy = computeRestirTemporalContentSig({ lightsF32: movedLights, posF32: basePos, instanceMatricesF32: baseInst, numLights: 2, triCount: 1, sceneSig: 's0' });
  const sigStableBase = computeRestirTemporalContentSig({ lightsF32: baseLights, lightStableIds: baseStable, emCdfF32: new Float32Array([0, 0, 1, 0]), numLights: 2, emCount: 1, triCount: 1, sceneSig: 's0' });
  const sigStableMovedLight = computeRestirTemporalContentSig({ lightsF32: movedLights, lightStableIds: baseStable, emCdfF32: new Float32Array([0, 0, 2, 0]), numLights: 2, emCount: 1, triCount: 1, sceneSig: 's0' });
  const sigStableChangedTopology = computeRestirTemporalContentSig({ lightsF32: movedLights, lightStableIds: changedStable, emCdfF32: new Float32Array([0, 0, 2, 0]), numLights: 2, emCount: 1, triCount: 1, sceneSig: 's0' });
  const sigMovedPos = computeRestirTemporalContentSig({ lightsF32: baseLights, posF32: movedPos, instanceMatricesF32: baseInst, numLights: 2, triCount: 1, sceneSig: 's0' });
  const sigMovedInst = computeRestirTemporalContentSig({ lightsF32: baseLights, posF32: basePos, instanceMatricesF32: movedInst, numLights: 2, triCount: 1, sceneSig: 's0' });
  assert.strictEqual(sigBase, sigNegZero, 'camera-only / -0.0 must preserve temporal content sig');
  assert.notStrictEqual(sigBase, sigMovedLightLegacy, 'legacy fallback without lightStableIds invalidates on light change');
  assert.strictEqual(sigStableBase, sigStableMovedLight, 'Stage 3: moving light with identical lightStableIds must preserve _restirLightSig');
  assert.notStrictEqual(sigStableBase, sigStableChangedTopology, 'Stage 3: changing lightStableIds (add/remove/type/shadow) must invalidate _restirLightSig');
  assert.strictEqual(sigBase, sigMovedPos, 'v1.0 Stage 1: animated vertex pos must preserve _restirLightSig');
  assert.strictEqual(sigBase, sigMovedInst, 'v1.0 Stage 1: animated TLAS instance transform must preserve _restirLightSig');

  // 3. 50,000-trial Monte Carlo unbiasedness for Visibility-Aware Pairwise MIS (asymmetric occlusion)
  let rngState = 0x13579bdf;
  const rng = () => {
    rngState = (rngState + 0x6D2B79F5) >>> 0;
    let t = Math.imul(rngState ^ (rngState >>> 15), 1 | rngState);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const makeStreamSample = (vA, vB, pHatA, pHatB, M) => {
    let wSum = 0;
    let selY = null;
    let selPHat = 0;
    for (let c = 0; c < M; c++) {
      const y = rng() < 0.5 ? 'A' : 'B';
      const vis = y === 'A' ? vA : vB;
      const pHat = vis > 0 ? (y === 'A' ? pHatA : pHatB) : 0;
      const w = pHat > 0 ? (pHat / 0.5) : 0;
      if (w > 0) {
        wSum += w;
        if (rng() * wSum < w) {
          selY = y;
          selPHat = pHat;
        }
      }
    }
    const W = (selPHat > 0 && wSum > 0) ? (wSum / (M * selPHat)) : 0;
    return { y: selY, W, M, pHat: selPHat };
  };

  for (const canonVisB of [1, 0]) {
    const exactSum = 4.0 + canonVisB * 6.0;
    let sum = 0;
    const trials = 50000;
    for (let t = 0; t < trials; t++) {
      const cRaw = makeStreamSample(1, canonVisB, 4.0, 6.0, 1);
      const n0Raw = makeStreamSample(1, 0, 3.0, 0.0, 1);
      const n1Raw = makeStreamSample(0, 1, 0.0, 5.0, 1);
      const n2Raw = makeStreamSample(1, 1, 2.0, 8.0, 4);
      const res = combinePairwiseMisCpu({
        canonical: { y: cRaw.y, W: cRaw.W, M: 1, pHat: cRaw.pHat },
        neighbors: [
          { id: 0, y: n0Raw.y, W: n0Raw.W, M: 1, pHat: n0Raw.pHat },
          { id: 1, y: n1Raw.y, W: n1Raw.W, M: 1, pHat: n1Raw.pHat },
          { id: 2, y: n2Raw.y, W: n2Raw.W, M: 4, pHat: n2Raw.pHat },
        ],
        evalTargetVis: (dom, y) => {
          if (dom === -1) return y === 'A' ? 4.0 : (canonVisB ? 6.0 : 0.0);
          if (dom === 0) return y === 'A' ? 3.0 : 0.0;
          if (dom === 1) return y === 'A' ? 0.0 : 5.0;
          return y === 'A' ? 2.0 : 8.0;
        },
        rng,
      });
      assert.ok(Number.isFinite(res.W) && res.W >= 0, 'Pairwise MIS produced non-finite weight');
      if (res.W > 0) {
        const contrib = res.y === 'A' ? 4.0 : (canonVisB ? 6.0 : 0.0);
        sum += contrib * res.W;
      }
    }
    const mean = sum / trials;
    const relErr = Math.abs(mean - exactSum) / exactSum;
    assert.ok(relErr < 0.025, `Pairwise MIS unbiasedness check (canonVisB=${canonVisB}) failed: est=${mean.toFixed(4)} vs exact=${exactSum}`);
  }
});

// 77. Stage 4 SHaRC 32-bit GI: policy gate, <=8 storage-buffer cap, half-float HDR packing & sparse grid
await test('Stage 4 SHaRC 32-bit GI: policy gate, <=8 storage-buffer cap, pack2x16float & 4% sparse grid', async () => {
  // 1. Policy gate edge cases (resolution-independent ~11 MB VRAM works with DOF, motion blur & 4K iGPU)
  assert.strictEqual(shouldEnableSharcGi({ integrator: 'wavefront', sharcGiOpt: 'auto', maxBounces: 1 }), false, 'auto requires maxBounces >= 2');
  assert.strictEqual(shouldEnableSharcGi({ integrator: 'wavefront', sharcGiOpt: 'auto', maxBounces: 2 }), true, 'auto enables at maxBounces >= 2');
  assert.strictEqual(shouldEnableSharcGi({ integrator: 'wavefront', sharcGiOpt: 'auto', maxBounces: 4, volumeDensity: 0.2 }), false, 'disabled when volumetrics active');
  assert.strictEqual(shouldEnableSharcGi({ integrator: 'wavefront', restirGiOpt: false, maxBounces: 5 }), false, 'restirGiOpt=false compatibility disables SHaRC');
  assert.strictEqual(shouldEnableSharcGi({ integrator: 'megakernel', sharcGiOpt: true, maxBounces: 5 }), false, 'disabled for megakernel');

  // 2. WebGPU 1.0 Core <= 8 storage buffer limit across ALL Wavefront + ReSTIR DI + SHaRC stages
  const countStorage = (src) => (src.match(/var<storage,/g) || []).length;
  for (const [name, wgsl] of [
    ...Object.entries(WAVEFRONT_WGSL_SHADERS),
    ...Object.entries(RESTIR_DI_WGSL_SHADERS),
    ['SHARC_UPDATE', SHARC_WGSL_SHADERS.SHARC_UPDATE],
    ['SHARC_RESOLVE', SHARC_WGSL_SHADERS.SHARC_RESOLVE],
    ['SHARC_QUERY', SHARC_WGSL_SHADERS.SHARC_QUERY],
  ]) {
    const n = countStorage(wgsl);
    assert.ok(n <= 8, `${name} exceeded 8 storage buffers: ${n}`);
  }
  assert.strictEqual(WF_POOL_VEC4_PER_SLOT, 12, 'Removing ReSTIR GI shrinks wfPool back to 12 vec4/slot (192 B)');
  assert.strictEqual(countStorage(WAVEFRONT_WGSL_SHADERS.wfShade), 8, 'wfShade must keep <= 8 storage buffers');
  assert.strictEqual(countStorage(SHARC_WGSL_SHADERS.SHARC_UPDATE), 7, 'SHARC_UPDATE must use 7 storage buffers (<= 8)');
  assert.strictEqual(countStorage(SHARC_WGSL_SHADERS.SHARC_RESOLVE), 4, 'SHARC_RESOLVE must use 4 storage buffers (<= 8)');
  assert.strictEqual(countStorage(SHARC_WGSL_SHADERS.SHARC_QUERY), 8, 'SHARC_QUERY must use 8 storage buffers (<= 8)');
  assert.ok(SHARC_WGSL_SHADERS.SHARC_RESOLVE.includes('pack2x16float') && SHARC_WGSL_SHADERS.SHARC_QUERY.includes('unpack2x16float'),
    'SHaRC 32-bit must use native pack2x16float/unpack2x16float HDR storage');
  assert.strictEqual(SHARC_DEFAULT_CAPACITY, 262144);
  assert.strictEqual(SHARC_SPARSE_STEP, 5);

  // 3. pack2x16float / unpack2x16float HDR round-trip & 6-axis normal quantization
  for (const [a, b] of [[0, 0], [0.0015, 0.42], [1.25, 18.75], [250.0, 4096.0]]) {
    const [ua, ub] = unpackHalfPairCpu(packHalfPairCpu(a, b));
    assert.ok(Math.abs(ua - a) <= Math.max(1e-3, a * 2e-3), `f16 round-trip failed for ${a}: got ${ua}`);
    assert.ok(Math.abs(ub - b) <= Math.max(1e-3, b * 2e-3), `f16 round-trip failed for ${b}: got ${ub}`);
  }
  assert.strictEqual(quantizeSharcNormalCpu([0.9, 0.2, -0.1]), 0);
  assert.strictEqual(quantizeSharcNormalCpu([-0.9, 0.1, 0.2]), 1);
  assert.strictEqual(quantizeSharcNormalCpu([0.1, 0.95, 0.1]), 2);
  assert.strictEqual(quantizeSharcNormalCpu([0.1, -0.95, 0.1]), 3);
  assert.strictEqual(quantizeSharcNormalCpu([0.0, 0.1, 0.99]), 4);
  assert.strictEqual(quantizeSharcNormalCpu([0.0, 0.1, -0.99]), 5);

  // 4. Bijective 5x5 (4%) sparse offset scheduling across 25 passes
  const seenCells = new Set();
  for (let i = 0; i < 25; i++) {
    const { ox, oy } = computeSharcSparseOffset(i, 5);
    assert.ok(ox >= 0 && ox < 5 && oy >= 0 && oy < 5);
    seenCells.add(`${ox},${oy}`);
  }
  assert.strictEqual(seenCells.size, 25, '5x5 sparse scheduler must visit all 25 cells over 25 frames (4%/frame)');

  const vp = computeSharcVoxelParams({ sceneBounds: { min: [-2.5, 0, -2.5], max: [2.5, 2.6, 2.5] }, width: 640, height: 360, maxBounces: 3 });
  assert.ok(vp.baseVoxelSize >= 0.02 && vp.baseVoxelSize <= 0.22 && vp.warmupPasses === 6 && vp.maxUpdateBounces === 3);

  // P1 regression: computeRestirTemporalContentSig must invalidate on HDRI intensity/rotation/background changes while remaining stable on camera-only edits
  const baseSigArgs = {
    lightsF32: new Float32Array(16),
    emCdfF32: null,
    posF32: new Float32Array(9),
    matsF32: new Float32Array(48),
    envParamsF32: new Float32Array([1.0, 0.0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]),
    numLights: 1,
    emCount: 0,
    triCount: 1,
    hasTlas: false,
    sceneSig: 'k1:2x2:123',
    envSig: '2x2:123',
  };
  const sBase = computeRestirTemporalContentSig(baseSigArgs);
  assert.strictEqual(sBase, computeRestirTemporalContentSig(baseSigArgs), 'Same scene/env params must yield identical temporal signature');
  const epIntensity = new Float32Array(baseSigArgs.envParamsF32);
  epIntensity[0] = 0.1;
  assert.notStrictEqual(sBase, computeRestirTemporalContentSig({ ...baseSigArgs, envParamsF32: epIntensity }), 'envIntensity change must invalidate ReSTIR temporal signature');
  const epRot = new Float32Array(baseSigArgs.envParamsF32);
  epRot[1] = 1.25;
  assert.notStrictEqual(sBase, computeRestirTemporalContentSig({ ...baseSigArgs, envParamsF32: epRot }), 'envRotation change must invalidate ReSTIR temporal signature');
  const epBgCol = new Float32Array(baseSigArgs.envParamsF32);
  epBgCol[12] = 0.8;
  assert.notStrictEqual(sBase, computeRestirTemporalContentSig({ ...baseSigArgs, envParamsF32: epBgCol }), 'bgColor change must invalidate ReSTIR temporal signature');
  assert.notStrictEqual(sBase, computeRestirTemporalContentSig({ ...baseSigArgs, envSig: '2x2:999' }), 'envSig change must invalidate ReSTIR temporal signature');
});

// 78. Phase 2D Native WGSL ShaderGraph Bytecode VM, 3D P_obj, Zero-Bake & <=8 Storage Cap
await test('Phase 2D Native WGSL ShaderGraph VM: 3D P_obj, flags, GLSL parity, zero-bake packer & <=8 storage cap', () => {
  assert.strictEqual(OP.TEX_COORD, 13, 'OP.TEX_COORD must equal 13');

  // 1. 3D ShaderGraph bytecode + CPU reference evaluation varies cleanly with Z in P_obj
  const sg3d = ShaderGraph.createDefault();
  const bsdf3d = findNode(sg3d, 'PrincipledBSDF');
  const nTc = sg3d.addNode('TextureCoord', 40, 40, { scaleX: 1, scaleY: 1, scaleZ: 1 });
  const nNoise = sg3d.addNode('NoiseTexture', 220, 40, { scale: 4.5, detail: 4, roughness: 0.5, seed: 7, dimensions: '3D' });
  const nVor = sg3d.addNode('VoronoiTexture', 220, 180, { scale: 5.0, randomness: 0.9, dimensions: '3D' });
  const nRamp = sg3d.addNode('ColorRamp', 400, 40, {
    stops: [
      { pos: 0.25, color: '#102050', alpha: 1 },
      { pos: 0.75, color: '#f09020', alpha: 1 },
    ],
  });
  const nBump = sg3d.addNode('Bump', 400, 200, { strength: 0.8, distance: 0.2 });
  sg3d.connect(nTc.id, 'object', nNoise.id, 'vector');
  sg3d.connect(nTc.id, 'object', nVor.id, 'vector');
  sg3d.connect(nNoise.id, 'fac', nRamp.id, 'fac');
  sg3d.connect(nRamp.id, 'color', bsdf3d.id, 'baseColor');
  sg3d.connect(nVor.id, 'distance', nBump.id, 'height');
  sg3d.connect(nBump.id, 'normal', bsdf3d.id, 'normal');

  const prog3d = sg3d.compileToBytecode();
  const flags3d = analyzeShaderProgramFlags(prog3d);
  assert.strictEqual(flags3d.uses3dCoords, true);
  assert.strictEqual(flags3d.hasNormal, true);
  assert.strictEqual(flags3d.hasEmissive, false);
  assert.strictEqual(flags3d.hasAlpha, false);

  const evZ0 = evaluateShaderBytecodeCPU(prog3d, { u: 0.5, v: 0.5, pObj: [0.2, 0.3, 0.1], pWorld: [10, 0, 0] });
  const evZ1 = evaluateShaderBytecodeCPU(prog3d, { u: 0.5, v: 0.5, pObj: [0.2, 0.3, 1.4], pWorld: [10, 0, 0] });
  const zDelta = Math.hypot(evZ0.base[0] - evZ1.base[0], evZ0.base[1] - evZ1.base[1], evZ0.base[2] - evZ1.base[2]);
  assert.ok(zDelta > 0.01, `3D Noise on P_obj must vary with Z even when (u,v) is fixed (delta=${zDelta})`);

  // 2. HDR emission detection flag
  const sgEmit = ShaderGraph.createDefault();
  const bsdfEmit = findNode(sgEmit, 'PrincipledBSDF');
  bsdfEmit.props.baseColor = '#000000';
  bsdfEmit.props.emission = '#ff8020';
  bsdfEmit.props.emissionStrength = 10.0;
  const progEmit = sgEmit.compileToBytecode();
  const flagsEmit = analyzeShaderProgramFlags(progEmit);
  assert.strictEqual(flagsEmit.hasEmissive, true);
  assert.ok(flagsEmit.maxEmitHint >= 9.9, `Expected HDR maxEmitHint >= 9.9, got ${flagsEmit.maxEmitHint}`);

  // 3. Three.js GLSL compiler emits 3D coords + 3D Noise/Voronoi
  const glslMat = new THREE.MeshStandardMaterial();
  applyShaderGraphToMaterial(glslMat, sg3d);
  const fakeShader = {
    uniforms: {},
    vertexShader: '#include <common>\n#include <begin_vertex>\n',
    fragmentShader: '#include <common>\n#include <map_fragment>\n#include <metalnessmap_fragment>\n#include <roughnessmap_fragment>\n#include <normal_fragment_maps>\n#include <emissivemap_fragment>\n',
  };
  glslMat.onBeforeCompile(fakeShader);
  assert.ok(fakeShader.vertexShader.includes('vSgWorldPos') && fakeShader.vertexShader.includes('vSgNormal'), 'GLSL vertex missing vSgWorldPos/vSgNormal');
  assert.ok(fakeShader.fragmentShader.includes('sgFbmNoise3D') && fakeShader.fragmentShader.includes('sgVoronoi3D'), 'GLSL fragment missing 3D procedural functions');

  // 4. Zero-storage-buffer ShaderVM texture packer & -1 sentinel for missing ImageTexture
  const sgImg = ShaderGraph.createDefault();
  const bsdfImg = findNode(sgImg, 'PrincipledBSDF');
  const nImg = sgImg.addNode('ImageTexture', 100, 40, { texIndex: -1 });
  sgImg.connect(nImg.id, 'color', bsdfImg.id, 'baseColor');
  const progImg = sgImg.compileToBytecode(() => -1);
  const pack0 = packShaderVmTexture([prog3d, null, progEmit, progImg], 4, [
    null,
    null,
    new Float32Array([1, 0, 0, -2, 0, 1, 0, -1, 0, 0, 1, 0]),
    null,
  ]);
  assert.strictEqual(pack0.width, 256);
  assert.strictEqual(pack0.hasAnyVm, true);
  assert.ok(pack0.emissiveHints[2] >= 9.9);
  assert.strictEqual(pack0.texData[(1 + 1 * 5) * 4 + 3], 0, 'Material without ShaderGraph must have vmFlags=0');
  assert.ok((pack0.texData[(1 + 2 * 5) * 4 + 3] & (2 | 8 | 32)) === (2 | 8 | 32), 'Emissive world material must set hasEmissive|hasInvWorld|active flags');
  assert.ok(pack0.texData[(1 + 2 * 5 + 4) * 4] >= 9.9, 'Material entry texel +4 must carry emitHint');
  // Verify TEX_IMAGE missing-texture flag stored cleanly as -1 exact float
  const opBaseImg = pack0.texData[(1 + 3 * 5) * 4 + 0];
  assert.strictEqual(pack0.texData[(opBaseImg + 1) * 4 + 3], -1, 'Missing ImageTexture must pack -1 exact float sentinel');
  // Verify signature changes on emission tweak
  bsdfEmit.props.emissionStrength = 12.0;
  const pack1 = packShaderVmTexture([prog3d, null, sgEmit.compileToBytecode(), progImg], 4, null);
  assert.notStrictEqual(pack0.sig, pack1.sig, 'packShaderVmTexture signature must change on ShaderGraph constant edit');

  // 5. packSceneForRust TLAS routing for unique uses3dCoords mesh + matInvWorlds for world-routed ShaderGraph mesh
  const sc = new THREE.Scene();
  const mat3d = new THREE.MeshStandardMaterial({ color: 0xffffff });
  setShaderGraphForMaterial(mat3d, sg3d);
  const mesh3d = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), mat3d);
  mesh3d.position.set(3, 0.5, -1);
  mesh3d.rotation.y = 0.7;

  const matEm = new THREE.MeshStandardMaterial({ color: 0x000000 });
  setShaderGraphForMaterial(matEm, sgEmit);
  const meshEm = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), matEm);
  meshEm.position.set(-2, 1.5, 4);

  sc.add(mesh3d, meshEm);
  const cam = new THREE.PerspectiveCamera(45, 1, 0.1, 50);
  cam.position.set(0, 1, 6);
  const packed = packSceneForRust({ scene: sc, camera: cam, width: 32, height: 32, supportTlas: true });
  assert.ok(packed.tlas && packed.tlas.instanceCount === 1, 'Unique uses3dCoords box must route through TLAS for exact local P_obj');
  const emMatId = packed.matIds[0];
  assert.ok(packed.matInvWorlds[emMatId] instanceof Float32Array && packed.matInvWorlds[emMatId].length === 12,
    'World-routed ShaderGraph emissive mesh must record matInvWorlds 3x4');
  assert.ok(Math.abs(packed.matInvWorlds[emMatId][3] - 2) < 1e-5 && Math.abs(packed.matInvWorlds[emMatId][11] - (-4)) < 1e-5,
    'matInvWorlds must encode exact inverse translation');

  // 6. Zero bakeShaderProgsForWebGPU invocation in uploadScene() + <=8 storage buffers across ALL WGSL stages
  const ptSrc = fs.readFileSync(new URL('../js/render/webgpu-pathtracer.js', import.meta.url), 'utf8');
  const upIdx = ptSrc.indexOf('uploadScene(packed, shutter = 0)');
  assert.ok(upIdx > 0, 'uploadScene method not found');
  const upSlice = ptSrc.slice(upIdx, ptSrc.indexOf('_createRestirBindGroups()', upIdx));
  assert.strictEqual(upSlice.includes('bakeShaderProgsForWebGPU('), false, 'uploadScene must NOT run 128x128 CPU bakeShaderProgsForWebGPU');
  assert.ok(WGSL_SHADER_VM_LIB.includes('evalShaderVm') && WGSL_SHADER_VM_LIB.includes('evalShaderVmAlpha') && WGSL_SHADER_VM_LIB.includes('evalShaderVmEmit'));

  assert.strictEqual(ptSrc.includes('TRACE_WGSL'), false, 'v1.0 Stage 1: legacy TRACE_WGSL megakernel must be completely removed');
  const countStorage = (s) => (s.match(/var<storage,/g) || []).length;
  assert.ok(WAVEFRONT_WGSL_SHADERS.wfShade.includes('evalShaderVm'), 'Wavefront shade must wire native WGSL ShaderGraph VM');
  assert.ok(WAVEFRONT_WGSL_SHADERS.wfShadow.includes('evalShaderVmCore'), 'Wavefront shadow must wire native WGSL ShaderGraph VM');
  for (const [name, wgsl] of [
    ...Object.entries(WAVEFRONT_WGSL_SHADERS),
    ...Object.entries(RESTIR_DI_WGSL_SHADERS),
    ['SHARC_UPDATE', SHARC_WGSL_SHADERS.SHARC_UPDATE],
    ['SHARC_RESOLVE', SHARC_WGSL_SHADERS.SHARC_RESOLVE],
    ['SHARC_QUERY', SHARC_WGSL_SHADERS.SHARC_QUERY],
  ]) {
    const n = countStorage(wgsl);
    assert.ok(n <= 8, `${name} exceeded 8 storage buffers: ${n}`);
  }
});

// 79. Phase 3A: SVGF 2.0 Demod Albedo, 2D 3x3 Pass Schedule & WGSL Storage/Feature Invariants
await test('Phase 3A SVGF 2.0: roughness-aware demod, 2D ping-pong schedule & WGSL invariants', () => {
  // 1. Matte vs mid-rough vs mirror/clearcoat demodulation parity
  const dMatte = computeSvgfDemodAlbedo([0.4, 0.2, 0.01], 0.85);
  assert.ok(Math.abs(dMatte[0] - 0.4) < 1e-5 && Math.abs(dMatte[1] - 0.2) < 1e-5 && Math.abs(dMatte[2] - 0.03) < 1e-5,
    `Matte demod must preserve albedo and clamp >= 0.03: ${Array.from(dMatte)}`);
  const dGloss = computeSvgfDemodAlbedo([0.04, 0.04, 0.04], 0.05);
  assert.ok(Math.abs(dGloss[0] - 1.0) < 1e-5 && Math.abs(dGloss[1] - 1.0) < 1e-5,
    `Smooth glossy surface (rough=0.05) must blend demod albedo to 1.0: ${Array.from(dGloss)}`);
  const dMid = computeSvgfDemodAlbedo([0.2, 0.2, 0.2], 0.285);
  assert.ok(dMid[0] > 0.25 && dMid[0] < 0.95, `Mid-roughness demod must blend smoothly: ${dMid[0]}`);

  // 2. Pass schedule clamps 1..5, sets exact steps, demod/remod symmetry, and odd/even finalBuf
  for (const [req, expN, expFinal] of [[0, 1, 'denoiseB'], [1, 1, 'denoiseB'], [2, 2, 'denoiseA'], [3, 3, 'denoiseB'], [4, 4, 'denoiseA'], [5, 5, 'denoiseB'], [9, 5, 'denoiseB']]) {
    const sch = computeSvgfPassSchedule(req);
    assert.strictEqual(sch.nPasses, expN, `Schedule nPasses mismatch for ${req}`);
    assert.strictEqual(sch.finalBuf, expFinal, `Schedule finalBuf mismatch for ${req}`);
    assert.strictEqual(sch.passes[0].demod, 1.0);
    assert.strictEqual(sch.passes[expN - 1].remod, 1.0);
    for (let i = 0; i < expN; i++) {
      assert.strictEqual(sch.passes[i].step, 1 << i);
      if (i > 0) assert.strictEqual(sch.passes[i].demod, 0.0);
      if (i < expN - 1) assert.strictEqual(sch.passes[i].remod, 0.0);
      if (i + 1 < expN) assert.strictEqual(sch.passes[i].dst, sch.passes[i + 1].src);
    }
  }

  // 3. Stage 5 Decoupled SVGF invariants: legacy inline shaders removed, svgf-decoupled.wgsl 0/8 storage buffers across all 5 stages
  const ptSrc = fs.readFileSync(new URL('../js/render/webgpu-pathtracer.js', import.meta.url), 'utf8');
  assert.strictEqual(ptSrc.includes('SVGF_TEMPORAL_WGSL'), false, 'Legacy SVGF_TEMPORAL_WGSL must be removed from webgpu-pathtracer.js');
  assert.strictEqual(ptSrc.includes('DENOISE_WGSL'), false, 'Legacy DENOISE_WGSL must be removed from webgpu-pathtracer.js');
  assert.ok(ptSrc.includes('SvgfDecoupledDenoiser'), 'webgpu-pathtracer.js must wire SvgfDecoupledDenoiser');
  const svgfWgsl = fs.readFileSync(new URL('../js/render/svgf-decoupled.wgsl', import.meta.url), 'utf8');
  const svgfCode = svgfWgsl.replace(/\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '');
  const countStorage = (s) => (s.match(/var<storage,/g) || []).length;
  assert.strictEqual(countStorage(svgfCode), 0, `svgf-decoupled.wgsl must use strictly 0/8 storage buffers across all stages (found ${countStorage(svgfCode)})`);
  assert.strictEqual(/\benable\s+f16\b|\bf16\b|\benable\s+subgroups\b/.test(svgfCode), false, 'svgf-decoupled.wgsl must stay WebGPU 1.0 Core without f16/subgroups');
  assert.strictEqual(/\brough\s*<\s*0\.08\b|\b0\.08\s*>\s*rough\b|\bqRough\s*<\s*0\.08\b/.test(svgfCode), false, 'svgf-decoupled.wgsl must not have any rough < 0.08 hard cutoff');
  for (const sym of ['temporalMain', 'preBlurMain', 'atrousMain', 'volFilterMain', 'recombineMain', 'isDisoccluded', 'rgbToYCoCg', 'planeDist', 'varDecay', 'D.flags.y', 'xVirtual', 'tVol', 'lVol', 'diffAlb', 'specAlb']) {
    assert.ok(svgfCode.includes(sym), `svgf-decoupled.wgsl missing required Stage 5 symbol: ${sym}`);
  }
  assert.strictEqual(svgfCode.includes('max(tVol, 0.05)'), false, 'svgf-decoupled.wgsl must not clamp tVol >= 0.05');
  assert.strictEqual(/tEff\s*\*\s*surf\s*\*\s*surfAlpha/.test(svgfCode), false, 'svgf-decoupled.wgsl must not double-multiply surf by surfAlpha');
});

// 80. Phase 3B: WebGPU Native Temporal Super-Resolution / Edge-Aware Upscaler Unit & WGSL Invariants
await test('Phase 3B Upscaler: resolveUpscaleConfig presets, Halton2D jitter, camera frustum shift & WGSL caps', () => {
  // 1. Presets & explicit renderScale resolution + even rounding
  assert.strictEqual(UPSCALE_PRESETS.performance, 0.5);
  assert.strictEqual(UPSCALE_PRESETS.quality, 0.67);
  const cOff = resolveUpscaleConfig({ width: 3840, height: 2160, upscale: 'off' });
  assert.strictEqual(cOff.active, false);
  assert.strictEqual(cOff.renderWidth, 3840);
  assert.strictEqual(cOff.renderHeight, 2160);
  assert.strictEqual(cOff.sharpness, 0);

  const cAuto4k = resolveUpscaleConfig({ width: 3840, height: 2160, upscale: 'auto' });
  assert.strictEqual(cAuto4k.active, true);
  assert.strictEqual(cAuto4k.renderWidth, 1920);
  assert.strictEqual(cAuto4k.renderHeight, 1080);
  assert.ok(cAuto4k.sharpness > 0.3 && cAuto4k.sharpness < 0.4);

  const cAuto1440 = resolveUpscaleConfig({ width: 2560, height: 1440, upscale: 'auto' });
  assert.strictEqual(cAuto1440.active, true);
  assert.strictEqual(cAuto1440.renderWidth % 2, 0);
  assert.strictEqual(cAuto1440.renderHeight % 2, 0);

  const cAuto720 = resolveUpscaleConfig({ width: 1280, height: 720, upscale: 'auto' });
  assert.strictEqual(cAuto720.active, false);

  const cClampLo = resolveUpscaleConfig({ width: 1000, height: 500, renderScale: 0.1, upscaleSharpness: 2.5 });
  assert.strictEqual(cClampLo.renderWidth, 330);
  assert.strictEqual(cClampLo.renderHeight, 166);
  assert.strictEqual(cClampLo.sharpness, 1.0);

  // 2. Halton(2, 3) subpixel jitter invariants
  const j0 = halton2D(0, 16);
  const j16 = halton2D(16, 16);
  assert.strictEqual(j0[0], j16[0]);
  assert.strictEqual(j0[1], j16[1]);
  const quads = new Set();
  for (let k = 0; k < 16; k++) {
    const [jx, jy] = halton2D(k, 16);
    assert.ok(jx >= -0.5 && jx < 0.5 && jy >= -0.5 && jy < 0.5, `Halton out of range: ${jx}, ${jy}`);
    quads.add(`${jx >= 0 ? 1 : 0}_${jy >= 0 ? 1 : 0}`);
  }
  assert.strictEqual(quads.size, 4, 'Halton(2, 3) sequence must cover all 4 subpixel quadrants');

  // 3. Subpixel jitter shifts camFwd for perspective & camOrigin for ortho without mutating input
  const pCam = new Float32Array([0, 0, 5,  0, 0, -1,  1, 0, 0,  0, 0.5, 0,  0, 1, 0, 0]);
  const pSnap = new Float32Array(pCam);
  const jPersp = applyCameraSubpixelJitter(pCam, 100, 100, 0.25, -0.25);
  assert.deepStrictEqual(pCam, pSnap, 'applyCameraSubpixelJitter must not mutate input camera');
  assert.ok(Math.abs(jPersp[3] - 0.005) < 1e-6, `Expected +dx in camFwd.x, got ${jPersp[3]}`);
  assert.ok(Math.abs(jPersp[4] - 0.0025) < 1e-6, `Expected -dy*camUp.y in camFwd.y, got ${jPersp[4]}`);

  const oCam = new Float32Array([0, 0, 5,  0, 0, -1,  1, 0, 0,  0, 0.5, 0,  0, 1, 1, 0]);
  const jOrtho = applyCameraSubpixelJitter(oCam, 100, 100, 0.25, 0.25);
  assert.ok(Math.abs(jOrtho[0] - 0.005) < 1e-6 && Math.abs(jOrtho[1] - (-0.0025)) < 1e-6,
    `Ortho jitter must shift camOrigin, got [${jOrtho[0]}, ${jOrtho[1]}]`);
  assert.strictEqual(jOrtho[3], 0);

  // 4. WGSL static audit: <= 8 storage buffers, WebGPU 1.0 Core only (zero f16/subgroups), rgba16float storage
  const storageCount = (UPSCALE_WGSL.match(/var<storage,/g) || []).length;
  assert.ok(storageCount <= 8 && storageCount === 3, `UPSCALE_WGSL must use <= 8 storage buffers (found ${storageCount})`);
  assert.strictEqual(/\bf16\b|enable\s+f16|enable\s+subgroups/.test(UPSCALE_WGSL + UPSCALE_BLIT_WGSL), false,
    'Upscaler WGSL must stay strict WebGPU 1.0 Core without optional extensions');
  assert.ok(UPSCALE_WGSL.includes('rgba16float') && UPSCALE_WGSL.includes('rgbToYCoCg'),
    'UPSCALE_WGSL missing rgba16float storage texture or YCoCg variance clipping');
  assert.ok(UPSCALE_BLIT_WGSL.includes('rcasSharpness') && UPSCALE_BLIT_WGSL.includes('tonemapAgx'),
    'UPSCALE_BLIT_WGSL missing RCAS or OCIO AgX tonemap');

  // 5. Stage 4 SHaRC 32-bit 4K VRAM safety: fixed ~11 MB cache allows 4K GI even on integrated GPUs
  const sbbBig = 1024 * 1024 * 1024;
  assert.strictEqual(shouldEnableRestirDi({ integrator: 'wavefront', restirDiOpt: 'auto', numAnalytic: 8, pixelCount: 3840 * 2160, maxStorageBindingSize: sbbBig, gpuTier: 'integrated' }), true);
  assert.strictEqual(shouldEnableRestirDi({ integrator: 'wavefront', restirDiOpt: 'auto', numAnalytic: 8, pixelCount: 1920 * 1080, maxStorageBindingSize: sbbBig, gpuTier: 'integrated' }), true);
  assert.strictEqual(shouldEnableSharcGi({ integrator: 'wavefront', sharcGiOpt: 'auto', maxBounces: 4, pixelCount: 3840 * 2160, maxStorageBindingSize: sbbBig, gpuTier: 'integrated' }), true);
  assert.strictEqual(shouldEnableSharcGi({ integrator: 'wavefront', sharcGiOpt: 'auto', maxBounces: 4, pixelCount: 1920 * 1080, maxStorageBindingSize: sbbBig, gpuTier: 'integrated' }), true);
  assert.strictEqual(shouldEnableSharcGi({ integrator: 'wavefront', sharcGiOpt: 'auto', maxBounces: 4, pixelCount: 3840 * 2160, maxStorageBindingSize: sbbBig, gpuTier: 'discrete' }), true);
});

// 81. Phase 3C: Random-Walk SSS + Chiang Single-Scatter + Cycles X Shadow Terminator Fix
await test('Phase 3C Random-Walk SSS & Shadow Terminator: packing, Chiang albedo, C1 terminator & WGSL parity', () => {
  // 1. resolveSubsurfaceMaterialParams defaults, clamping & MAT_STRIDE=56 slot reuse
  assert.strictEqual(MAT_STRIDE, 56);
  const defP = resolveSubsurfaceMaterialParams(new THREE.MeshPhysicalMaterial());
  assert.strictEqual(defP.subsurface, 0);
  assert.deepStrictEqual(defP.radius, [1.0, 0.35, 0.2]);
  assert.strictEqual(defP.scale, 0.05);
  assert.strictEqual(defP.anisotropy, 0);

  const waxMat = new THREE.MeshPhysicalMaterial({ color: 0xf4d8c8, thickness: 0.12 });
  waxMat.userData = {
    subsurface: 1.4,
    subsurfaceRadius: [1.2, 0.001, 0.18],
    subsurfaceScale: 0.08,
    subsurfaceAnisotropy: 1.5,
  };
  const waxP = resolveSubsurfaceMaterialParams(waxMat);
  assert.strictEqual(waxP.subsurface, 1.0);
  assert.ok(waxP.radius[0] === 1.2 && waxP.radius[1] >= 0.005 && waxP.radius[2] === 0.18);
  assert.strictEqual(waxP.scale, 0.08);
  assert.strictEqual(waxP.anisotropy, 0.85);

  const glassMat = new THREE.MeshPhysicalMaterial({
    transmission: 0.9,
    attenuationColor: new THREE.Color(0.2, 0.8, 0.4),
    attenuationDistance: 1.75,
    thickness: 0.42,
  });
  glassMat.userData = { subsurface: 0.5, subsurfaceRadius: [1, 0, 0], subsurfaceScale: 0.05, subsurfaceAnisotropy: 0.4 };

  const sc = new THREE.Scene();
  const cam = new THREE.PerspectiveCamera(45, 1, 0.1, 100);
  cam.position.set(0, 0, 5);
  sc.add(new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), waxMat));
  sc.add(new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), glassMat));
  const packed = packSceneForRust({ scene: sc, camera: cam, width: 64, height: 64 });
  assert.strictEqual(packed.mats.length % MAT_STRIDE, 0);
  // Row 0 = wax (useSssSlots=true)
  assert.ok(Math.abs(packed.mats[23] - 1.2) < 1e-5);
  assert.ok(Math.abs(packed.mats[24] - 0.005) < 1e-5);
  assert.ok(Math.abs(packed.mats[25] - 0.18) < 1e-5);
  assert.ok(Math.abs(packed.mats[26] - 0.08) < 1e-5);
  assert.ok(Math.abs(packed.mats[29] - 1.0) < 1e-5);
  assert.ok(Math.abs(packed.mats[39] - 0.85) < 1e-5);
  // Row 1 = transmissive glass (preserves attenuation slots)
  assert.ok(Math.abs(packed.mats[MAT_STRIDE + 26] - 1.75) < 1e-5);
  assert.ok(Math.abs(packed.mats[MAT_STRIDE + 39] - 0.42) < 1e-5);

  const refitSame = packSceneGeometryForRefit({ scene: sc, camera: cam, width: 64, height: 64, prevPacked: packed });
  assert.ok(refitSame, 'Unchanged SSS material refit must succeed');
  waxMat.userData.subsurfaceScale = 0.22;
  const refitAfter = packSceneGeometryForRefit({ scene: sc, camera: cam, width: 64, height: 64, prevPacked: packed });
  assert.strictEqual(refitAfter, null, 'Changing userData.subsurfaceScale must invalidate material refit sig');

  // 2. Chiang (2016) single-scatter albedo inversion + anisotropy similarity adjustment
  assert.ok(Math.abs(chiangSssSingleScatterAlbedo(0, 0)) < 1e-5);
  const aLow = chiangSssSingleScatterAlbedo(0.2, 0);
  const aMid = chiangSssSingleScatterAlbedo(0.5, 0);
  const aHi = chiangSssSingleScatterAlbedo(0.9, 0);
  assert.ok(aLow < aMid && aMid < aHi && aHi <= 0.9995, `Expected monotonic Chiang albedo, got ${aLow}, ${aMid}, ${aHi}`);
  const aVec = chiangSssSingleScatterAlbedo([0.9, 0.4, 0.2], 0);
  assert.ok(Array.isArray(aVec) && aVec.length === 3 && aVec[0] > aVec[1] && aVec[1] > aVec[2]);
  const aFwd = chiangSssSingleScatterAlbedo(0.5, 0.6);
  const aBack = chiangSssSingleScatterAlbedo(0.5, -0.6);
  assert.ok(aFwd > aMid && aMid > aBack, `Expected anisotropy g>0 > g=0 > g<0, got ${aFwd}, ${aMid}, ${aBack}`);

  // 3. Shadow Terminator Factor & Geometry Offset
  const ng = [0, 0, 1];
  const wiUp = [0, 0, 1];
  assert.strictEqual(evalShadowTerminatorFactor(ng, ng, [0.5, 0, Math.sqrt(0.75)]), 1.0);
  const nsTilt = [Math.sin(Math.PI / 6), 0, Math.cos(Math.PI / 6)]; // tilted 30 deg toward +X
  assert.strictEqual(evalShadowTerminatorFactor(ng, nsTilt, wiUp), 1.0);
  const wiGrazing = [Math.sin(82 * Math.PI / 180), 0, Math.cos(82 * Math.PI / 180)];
  const gTerm = evalShadowTerminatorFactor(ng, nsTilt, wiGrazing);
  assert.ok(gTerm > 0 && gTerm < 1, `Expected smooth terminator attenuation in (0,1), got ${gTerm}`);
  assert.strictEqual(evalShadowTerminatorFactor(ng, nsTilt, [1, 0, -0.05]), 0.0);

  // Convex low-poly sphere chord midpoint offset vs flat/concave
  const p0 = [-0.5, 0, Math.cos(Math.PI / 6)];
  const p1 = [0.5, 0, Math.cos(Math.PI / 6)];
  const p2 = [0, 0.5, Math.cos(Math.PI / 6)];
  const n0 = [-0.5, 0, Math.cos(Math.PI / 6)];
  const n1 = [0.5, 0, Math.cos(Math.PI / 6)];
  const n2 = [0, 0.5, Math.cos(Math.PI / 6)];
  const ptMid = [0, 0, Math.cos(Math.PI / 6)];
  const offConv = evalShadowTerminatorOffset(ptMid, ng, p0, p1, p2, n0, n1, n2, 0.5, 0.5, 0.0);
  assert.ok(offConv[2] > 0.01, `Expected outward terminator offset on convex chord midpoint, got ${offConv}`);
  assert.deepStrictEqual(
    evalShadowTerminatorOffset(ptMid, ng, p0, p1, p2, ng, ng, ng, 0.5, 0.5, 0.0),
    [0, 0, 0],
    'Flat mesh must produce zero terminator offset'
  );
  assert.deepStrictEqual(
    evalShadowTerminatorOffset(p0, ng, p0, p1, p2, n0, n1, n2, 1.0, 0.0, 0.0),
    [0, 0, 0],
    'Vertex itself must have zero terminator offset'
  );

  // 4. WGSL invariants across Wavefront, Megakernel & ReSTIR DI
  const wfI = WAVEFRONT_WGSL_SHADERS.wfIntersect;
  const wfSss = WAVEFRONT_WGSL_SHADERS.wfSssWalk;
  const wfS = WAVEFRONT_WGSL_SHADERS.wfShade;
  const rsS = RESTIR_DI_WGSL_SHADERS.restirShade;
  const ptSrc = fs.readFileSync(new URL('../js/render/webgpu-pathtracer.js', import.meta.url), 'utf8');
  assert.strictEqual((wfI.match(/var<storage,/g) || []).length, 4, 'wfIntersect must keep strictly 4 storage buffers (Mega-Buffers)');
  assert.strictEqual((wfSss.match(/var<storage,/g) || []).length, 4, 'wfSssWalk must keep strictly 4 storage buffers (Mega-Buffers)');
  assert.strictEqual((wfS.match(/var<storage,/g) || []).length, 8, 'wfShade must keep strictly 8 storage buffers');
  assert.strictEqual(wfI.includes('runRandomWalkSss'), false, 'wfIntersect must stay lean without runRandomWalkSss spill');
  assert.strictEqual((wfSss.replace(/fn\s+intersectBvh\(/g, '').match(/intersectBvh\(/g) || []).length, 1, 'wfSssWalk runRandomWalkSss must have strictly 1 intersectBvh call site');
  assert.strictEqual(wfSss.includes('select(intersectBvh('), false, 'wfSssWalk must not use select() on HitInfo structs');
  assert.ok(wfSss.includes('runRandomWalkSss') && wfS.includes('shadowTerminatorOffset'));
  assert.strictEqual(ptSrc.includes('TRACE_WGSL'), false, 'TRACE_WGSL must stay removed in v1.0');
  assert.ok(wfS.includes('shadowTerminatorFactor') && wfS.includes('shadowTerminatorOffset'));
  assert.ok(rsS.includes('shadowTerminatorFactor') && rsS.includes('shadowTerminatorOffset') && rsS.includes('U.dims.w >= 2u'));
  assert.ok(wfS.includes('128u | 256u') && wfS.includes('flags & 512u') && wfS.includes('outFlagsSss'));
});

await test('Phase 3D Heterogeneous Volumetrics & Stage 3 4K Budget Contracts', () => {
  // 1. resolveSceneVolumeParams & packVolumeUniforms
  const emptySc = new THREE.Scene();
  assert.strictEqual(resolveSceneVolumeParams(emptySc), null);
  const fogSc = new THREE.Scene();
  fogSc.fog = new THREE.FogExp2(0x4080c0, 0.25);
  const vFog = resolveSceneVolumeParams(fogSc);
  assert.ok(vFog && Math.abs(vFog.density - 0.25) < 1e-6);
  assert.strictEqual(vFog.hasBounds, false);

  const customSc = new THREE.Scene();
  customSc.userData.volume = {
    density: 1.8,
    anisotropy: 2.5,
    albedo: [0.8, 0.9, 1.0],
    maxDist: 45,
    heightFalloff: 1.4,
    baseHeight: 0.2,
    noiseAmount: 0.75,
    noiseScale: 1.2,
    emission: [1.5, 0.4, 0.1],
    boundsMin: [-1, 0, -1],
    boundsMax: [1, 2, 1],
  };
  const vCust = resolveSceneVolumeParams(customSc);
  assert.strictEqual(vCust.anisotropy, 0.85, 'anisotropy clamped to 0.85');
  assert.strictEqual(vCust.hasBounds, true);
  const uArr = new Float32Array(packVolumeUniforms(vCust));
  assert.strictEqual(uArr.byteLength, 112);
  assert.ok(Math.abs(uArr[0] - 1.8) < 1e-5 && Math.abs(uArr[1] - 0.85) < 1e-5 && Math.abs(uArr[3] - 1.4) < 1e-5);
  assert.ok(Math.abs(uArr[8] - 1.5) < 1e-5 && Math.abs(uArr[11] - 0.75) < 1e-5 && Math.abs(uArr[19] - 1.0) < 1e-5);

  // 2. Henyey-Greenstein phase normalization & forward anisotropy monotonicity
  const hgForward = evalHenyeyGreensteinPhase(1.0, 0.7);
  const hgBack = evalHenyeyGreensteinPhase(-1.0, 0.7);
  const hgIso = evalHenyeyGreensteinPhase(0.2, 0.0);
  assert.ok(hgForward > hgBack * 10, `Expected forward HG > 10x back: fwd=${hgForward}, back=${hgBack}`);
  assert.ok(Math.abs(hgIso - 1 / (4 * Math.PI)) < 1e-6);

  // 3. evalVolumeDensityAtPoint bounded <= majorant and height falloff / AABB bounds
  assert.strictEqual(evalVolumeDensityAtPoint([5, 1, 0], vCust), 0, 'outside AABB must evaluate to 0');
  const dLow = evalVolumeDensityAtPoint([0, 0.2, 0], { density: 2.0, heightFalloff: 1.5, baseHeight: 0.2, noiseAmount: 0 });
  const dHigh = evalVolumeDensityAtPoint([0, 1.2, 0], { density: 2.0, heightFalloff: 1.5, baseHeight: 0.2, noiseAmount: 0 });
  assert.ok(Math.abs(dLow - 2.0) < 1e-6 && dHigh < dLow * 0.3);
  const dNoisy = evalVolumeDensityAtPoint([0.3, 0.5, -0.4], vCust);
  assert.ok(dNoisy >= 0 && dNoisy <= vCust.density, `Noisy density must obey [0, majorant]: ${dNoisy}`);

  // 4. WebGPU Stage Invariants (WF_VOLUME_WGSL <= 8 storage buffers, Uniforms 240 B preserved, lean shaders untouched)
  const wfVol = WAVEFRONT_WGSL_SHADERS.wfVolume;
  const wfI = WAVEFRONT_WGSL_SHADERS.wfIntersect;
  const wfSh = WAVEFRONT_WGSL_SHADERS.wfShadow;
  const wfS = WAVEFRONT_WGSL_SHADERS.wfShade;
  const ptSrc = fs.readFileSync(new URL('../js/render/webgpu-pathtracer.js', import.meta.url), 'utf8');
  assert.ok(wfVol && wfVol.includes('wfVolumeMain') && wfVol.includes('volShadowTransmittance'));
  assert.strictEqual((wfVol.match(/var<storage,/g) || []).length, 5, 'wfVolume must keep strictly 5 storage buffers (Mega-Buffers)');
  assert.strictEqual(wfI.includes('volEvalDensity'), false, 'wfIntersect must stay free of volume loops');
  assert.strictEqual(wfSh.includes('volEvalDensity'), false, 'wfShadow must stay free of volume loops');
  assert.strictEqual(ptSrc.includes('TRACE_WGSL'), false, 'TRACE_WGSL must stay removed in v1.0');
  assert.ok(wfS.includes('(flags & 1024u) != 0u'), 'wfShade must handle volume continuation flag 1024u');
  assert.strictEqual(wfVol.includes('bitcast<f32>(0xFFFFFFFFu)'), false, 'wfVolume must not bitcast literal 0xFFFFFFFFu');
  assert.ok(ptSrc.includes('sceneHasVolume') && ptSrc.includes('!sceneHasVolume'), 'Volume scenes must handle wavefront volume pass & isolate ReSTIR');

  // 5. VideoExportManager & VideoRenderDialog WebGPU 4K gating without breaking default 1080p limit
  const vm = new VideoExportManager({ renderer: null, scene: emptySc, camera: new THREE.PerspectiveCamera(), timeline: null });
  assert.throws(() => vm.validateBudget({ width: 3840, height: 2160 }), /exceeds budget maximum/i);
  const ok4k = vm.validateBudget({ engine: 'webgpu', width: 3840, height: 2160, startFrame: 0, endFrame: 2 });
  assert.strictEqual(ok4k.width, 3840);
  assert.strictEqual(ok4k.height, 2160);
  assert.deepStrictEqual(computeScaledResolution(3840, 2160, 100, 'mp4', 'webgpu'), { width: 3840, height: 2160 });
  assert.ok(computeScaledResolution(3840, 2160, 100, 'mp4', 'raster').width <= VIDEO_BUDGET.MAX_DIM);
});

// 83. v1.0 Stage 1: Legacy Removal, Device Limits Guard, Lazy FrameSource & Dual 4K Presets (Opt A3 + Opt A1)
await test('v1.0 Stage 1: device-limits guard, dual 4K TSR presets (Opt A3 + Opt A1) & lazy FrameSource on WebGPU/Rust', async () => {
  const {
    selectRequiredGpuLimits,
    assertDeviceBufferLimits,
    getSafeDeviceLimitsSnapshot,
  } = await import('../js/render/device-limits.js');

  const req = selectRequiredGpuLimits({ maxBufferSize: 2147483648, maxStorageBufferBindingSize: 2147483644 });
  assert.strictEqual(req.maxBufferSize, 1024 * 1024 * 1024);
  assert.strictEqual(req.maxStorageBufferBindingSize, 1024 * 1024 * 1024);
  assert.throws(
    () => assertDeviceBufferLimits({ limits: { maxBufferSize: 256, maxStorageBufferBindingSize: 128 } }, 'bigStorage', 192, 0x80, 0x80),
    /exceeds maxStorageBufferBindingSize/i
  );
  assert.throws(
    () => assertDeviceBufferLimits({ limits: { maxBufferSize: 256, maxStorageBufferBindingSize: 256 } }, 'badZero', 0, 0, 0x80),
    /invalid byte size/i
  );
  const snap = getSafeDeviceLimitsSnapshot({});
  assert.strictEqual(snap.maxStorageBuffersPerShaderStage, 8);

  // Dual 4K TSR Presets: Opt A3 (720p->4K 3x TSR) + Opt A1/A2 (1080p->4K 2x TSR)
  assert.ok(Math.abs(UPSCALE_PRESETS.tsr_3x - (1 / 3)) < 1e-6);
  assert.strictEqual(UPSCALE_PRESETS.tsr_2x, 0.5);
  const optA3 = resolveUpscaleConfig({ width: 3840, height: 2160, upscale: 'tsr_3x' });
  assert.strictEqual(optA3.renderWidth, 1280);
  assert.strictEqual(optA3.renderHeight, 720);
  assert.strictEqual(optA3.active, true);
  const optA1 = resolveUpscaleConfig({ width: 3840, height: 2160, upscale: 'tsr_2x' });
  assert.strictEqual(optA1.renderWidth, 1920);
  assert.strictEqual(optA1.renderHeight, 1080);
  const autoIgpu = resolveUpscaleConfig({ width: 3840, height: 2160, upscale: 'auto', gpuTier: 'integrated' });
  assert.strictEqual(autoIgpu.renderWidth, 1280);
  assert.strictEqual(autoIgpu.renderHeight, 720);

  // Lazy FrameSource: WebGPU / Rust export MUST NOT call FrameSource.init() or instantiate WebGL RenderTarget
  let fsInitCalls = 0;
  const origFsInit = FrameSource.prototype.init;
  const origEncode = FrameSource.prototype.encodeCanvasToPngBytes;
  const { WebGPUPathTracer: WPT } = await import('../js/render/webgpu-pathtracer.js');
  const origWgpuInit = WPT.prototype.init;
  const origWgpuDispose = WPT.prototype.dispose;
  FrameSource.prototype.init = async function () { fsInitCalls++; return origFsInit.call(this); };
  FrameSource.prototype.encodeCanvasToPngBytes = async () => new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
  WPT.prototype.init = async () => true;
  WPT.prototype.dispose = () => {};
  try {
    const sc = new THREE.Scene();
    const cam = new THREE.PerspectiveCamera(45, 16 / 9, 0.1, 100);
    const tl = { startFrame: 0, endFrame: 0, fps: 30, currentFrame: 0, isPlaying: false, pause() {}, seekToFrame() {} };
    const vm = new VideoExportManager({ renderer: null, scene: sc, camera: cam, timeline: tl });
    vm._renderWebGpuFrame = async () => ({ width: 32, height: 18 });
    await vm.renderVideo({ width: 32, height: 18, startFrame: 0, endFrame: 0, format: 'png-sequence', engine: 'webgpu', rustSamples: 1 });
    assert.strictEqual(fsInitCalls, 0, 'WebGPU video export must NOT allocate/init WebGL FrameSource');
  } finally {
    FrameSource.prototype.init = origFsInit;
    FrameSource.prototype.encodeCanvasToPngBytes = origEncode;
    WPT.prototype.init = origWgpuInit;
    WPT.prototype.dispose = origWgpuDispose;
  }

  // Zero three-gpu-pathtracer imports anywhere in js/ or index.html
  const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? walk(`${dir}/${e.name}`) : [`${dir}/${e.name}`]
  );
  for (const f of walk(fileURLToPath(new URL('../js', import.meta.url)))) {
    if (f.endsWith('.js')) {
      const content = fs.readFileSync(f, 'utf8');
      assert.strictEqual(/import\s*\(?['"][^'"]*three-gpu-pathtracer|from\s+['"][^'"]*three-gpu-pathtracer/.test(content), false, `Legacy three-gpu-pathtracer import found in ${f}`);
      for (const legacy of ['tlas-builder.js', 'cwbvh-builder.js', 'light-bvh.js', 'rust-scene-pack.js']) {
        assert.strictEqual(content.includes(legacy), false, `Stage 2 deleted builder ${legacy} still referenced in ${f}`);
      }
    }
  }
});

await test('v1.0 Stage 2: mipmap-compute.wgsl, gpuMipmapsOnly (-33% CPU upload) & Scene ABI guard', async () => {
  const wgsl = await loadMipmapComputeWgsl();
  assert.ok(wgsl.includes('@workgroup_size(8, 8, 1)'));
  assert.ok(wgsl.includes('srgb_to_linear_rgb') && wgsl.includes('linear_to_srgb_rgb'));
  assert.ok(wgsl.includes('texture_storage_2d<rgba8unorm, write>'));

  const data = new Uint8Array(64 * 64 * 4).fill(200);
  const f2u = new Float32Array(1);
  const u32v = new Uint32Array(f2u.buffer);
  const bits = (x) => { f2u[0] = x; return u32v[0]; };
  const metas = new Uint32Array([0, 64, 64, 1, bits(1), 0, 0, bits(1), 0, 0]);
  const res = buildTieredTextureArrays({ data, metas, count: 1 }, { maxTextureDim: 2048, gpuMipmapsOnly: true });
  assert.strictEqual(res.tiers[0].layers.length, 1);
  assert.strictEqual(res.tiers[0].layers[0].mips.length, 1, 'gpuMipmapsOnly must upload only Mip 0 from CPU');
  assert.ok(res.tiers[0].mipCount === 9 && res.rects[2] === 9, 'rects[2] must still preserve full GPU mipCount');
  assert.ok(_stage2Kernel.hasSceneAbi, 'RenderKernel must expose Stage 2 Scene ABI');

  // Verify P0-1: dispatchMipmapCompute opens 1 compute pass PER mip level (mipCount - 1 passes) to avoid read/write conflict
  let passCount = 0;
  const mockDevice = {
    limits: { minUniformBufferOffsetAlignment: 256 },
    createBuffer: ({ size }) => ({ size, destroy() {} }),
    createBindGroup: () => ({}),
    createCommandEncoder: () => ({
      beginComputePass: () => {
        passCount++;
        return { setPipeline() {}, setBindGroup() {}, dispatchWorkgroups() {}, end() {} };
      },
      finish: () => ({}),
    }),
    queue: { writeBuffer() {}, submit() {}, onSubmittedWorkDone: () => Promise.resolve() },
  };
  const prevGpuBufUsage = globalThis.GPUBufferUsage;
  globalThis.GPUBufferUsage = prevGpuBufUsage || { UNIFORM: 0x40, COPY_DST: 0x08 };
  try {
    dispatchMipmapCompute(
      mockDevice,
      { pipeline: {}, bgl: {}, uniformBuf: null },
      { createView: () => ({}) },
      256,
      9,
      [{ srgb: true, nearest: false }, { srgb: false, nearest: false }]
    );
  } finally {
    if (prevGpuBufUsage === undefined) delete globalThis.GPUBufferUsage;
    else globalThis.GPUBufferUsage = prevGpuBufUsage;
  }
  assert.strictEqual(passCount, 8, 'Expected 1 compute pass per mip level (mipCount - 1 = 8), avoiding intra-pass subresource hazard');

  // Verify P0-2, P1-1, P1-5, P1-6: packSceneToRustAbi ShaderGraph hints, Float16 colors, Interleaved attr versions, refit fallback
  const sc = new THREE.Scene();
  const cam = new THREE.PerspectiveCamera(45, 1, 0.1, 50);
  cam.position.set(0, 0, 4);
  const sg = ShaderGraph.createDefault();
  const bsdfSg = Array.from(sg.nodes.values()).find((n) => n.type === 'PrincipledBSDF');
  bsdfSg.props.emission = '#ff8020';
  bsdfSg.props.emissionStrength = 5.0;
  const emMat = new THREE.MeshStandardMaterial({ color: 0x000000, emissive: 0x000000 });
  setShaderGraphForMaterial(emMat, sg);

  // Interleaved position + Float16 vertex colors (raw Uint16Array with normalized=false)
  const ib = new THREE.InterleavedBuffer(new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]), 3);
  const interPos = new THREE.InterleavedBufferAttribute(ib, 3, 0);
  const g1 = new THREE.BufferGeometry();
  g1.setAttribute('position', interPos);
  const f16 = new THREE.Float16BufferAttribute([
    THREE.DataUtils.toHalfFloat(0.5), THREE.DataUtils.toHalfFloat(0.25), THREE.DataUtils.toHalfFloat(0.75),
    THREE.DataUtils.toHalfFloat(0.5), THREE.DataUtils.toHalfFloat(0.25), THREE.DataUtils.toHalfFloat(0.75),
    THREE.DataUtils.toHalfFloat(0.5), THREE.DataUtils.toHalfFloat(0.25), THREE.DataUtils.toHalfFloat(0.75),
  ], 3);
  g1.setAttribute('color', f16);
  emMat.vertexColors = true;
  sc.add(new THREE.Mesh(g1, emMat));

  const packed = packSceneToRustAbi(_stage2Kernel, { scene: sc, camera: cam, width: 64, height: 64, supportTlas: true });
  assert.ok(packed.abiViews.lightBvh.emTriIndices.length >= 1, 'ShaderGraph procedural emissive without base m.emissive must enter LightBVH');
  // Check P0-2: packSceneGeometryForRefit without kernel on stripped ABI prevPacked returns null cleanly (never throws)
  assert.strictEqual(packSceneGeometryForRefit({ scene: sc, camera: cam, width: 64, height: 64, prevPacked: { ...packed, abiKernel: null } }), null);
  // P1-5d: InterleavedBuffer version bump on vertex color & shared TLAS position must invalidate refitSig
  const ibUv = new THREE.InterleavedBuffer(new Float32Array([0, 0, 1, 0, 0, 1]), 2);
  g1.setAttribute('uv', new THREE.InterleavedBufferAttribute(ibUv, 2, 0));
  const packedUv = packSceneToRustAbi(_stage2Kernel, { scene: sc, camera: cam, width: 64, height: 64, supportTlas: true });
  ibUv.needsUpdate = true;
  assert.strictEqual(packSceneGeometryForRefit({ scene: sc, camera: cam, width: 64, height: 64, prevPacked: packedUv }), null,
    'InterleavedBuffer version bump must invalidate refitSig even when attr.version is undefined');
  // Check Float16 vertex color was NOT divided by 65535 (P1-5a) using compact 64 B TriAttr (vcol0 at float +8)
  const vcolBits = new Uint32Array(packedUv.abiViews.gpuAttrF32.buffer, packedUv.abiViews.gpuAttrF32.byteOffset, packedUv.abiViews.gpuAttrF32.length)[8];
  assert.ok((vcolBits & 0xFF) >= 100 && (vcolBits & 0xFF) <= 150, `Float16 vcol red crushed or clipped: byte0=${vcolBits & 0xFF}`);
});

await test('v1.0 Stage 3: WavefrontScheduler (<150ms), 3 Mega-Buffers (<=8 storage), 64B TriAttr & Tiled WF-ReSTIR DI', () => {
  // 1. WavefrontScheduler constants, initial batch & adaptive step-down on >150ms submit
  assert.strictEqual(MAX_SUBMIT_MS, 150);
  assert.ok(DEFAULT_TARGET_SUBMIT_MS > 0 && DEFAULT_TARGET_SUBMIT_MS < MAX_SUBMIT_MS);
  const initDiscrete = planInitialBatch({ pixelCount: 64 * 64, samples: 32, samplesPerChunk: 8, gpuTier: 'discrete' });
  assert.strictEqual(initDiscrete.samplesPerBatch, 8);
  const initIntegratedHd = planInitialBatch({ pixelCount: 1280 * 720, samples: 32, samplesPerChunk: 8, gpuTier: 'integrated' });
  assert.strictEqual(initIntegratedHd.samplesPerBatch, 1);

  const stepDown = computeNextBatchSize({ prevBatch: 8, elapsedMs: 175, targetMs: DEFAULT_TARGET_SUBMIT_MS, maxSubmitMs: MAX_SUBMIT_MS, maxLimit: 16 });
  assert.ok(stepDown < 8 && stepDown >= 1, `Submit >150ms must shrink batch (got ${stepDown})`);
  const stepUp = computeNextBatchSize({ prevBatch: 2, elapsedMs: 25, targetMs: DEFAULT_TARGET_SUBMIT_MS, maxSubmitMs: MAX_SUBMIT_MS, maxLimit: 16 });
  assert.ok(stepUp > 2 && stepUp <= 16, `Fast submit must grow batch (got ${stepUp})`);

  const sched = new WavefrontScheduler({ pixelCount: 64 * 64, samples: 16, samplesPerChunk: 8, gpuTier: 'discrete' });
  const b0 = sched.nextSampleBatchCount(16);
  assert.strictEqual(b0, 8);
  sched.recordSampleBatch(b0, 165); // simulated >150ms GPU packet
  const b1 = sched.nextSampleBatchCount(8);
  assert.ok(b1 >= 1 && b1 < 8, `Scheduler must step down after >150ms submit (b1=${b1})`);
  sched.recordSampleBatch(b1, 40);
  const stats = sched.getStats();
  assert.strictEqual(stats.maxBudgetMs, 150);
  assert.strictEqual(stats.overBudgetSubmits, 1);

  // 2. Compact 64 B TriAttr memory contract (518,400 unique tris <= 50 MB)
  assert.strictEqual(_stage2Kernel.x.rk_tri_attr_stride_f32(), 16);
  const bytes518k = 518400 * 16 * 4;
  assert.ok(bytes518k <= 50 * 1024 * 1024, `518.4k TriAttr must fit <= 50 MB (got ${bytes518k})`);

  // 3. Super-Tile planner stays strictly inside maxStorageBindingSize with full row coverage
  assert.strictEqual(RESTIR_DI_BUF_BYTES_PER_PIXEL, 128);
  const single = computeRestirSuperTilePlan(1920 * 1080, 1920, 1080, 512 * 1024 * 1024);
  assert.strictEqual(single.tiled, false);
  assert.strictEqual(single.bands.length, 1);
  assert.strictEqual(single.bands[0].superCount, 1920 * 1080);

  const tightSbb = 16 * 1024 * 1024;
  const tiled4k = computeRestirSuperTilePlan(3840 * 2160, 3840, 2160, tightSbb);
  assert.strictEqual(tiled4k.tiled, true);
  assert.ok(tiled4k.bands.length > 1);
  let coveredRows = 0;
  let coveredPx = 0;
  for (const band of tiled4k.bands) {
    assert.ok(band.superCount * RESTIR_DI_BUF_BYTES_PER_PIXEL <= tightSbb, 'Band exceeds maxStorageBindingSize');
    coveredRows += band.y1 - band.y0;
    coveredPx += band.superCount;
  }
  assert.strictEqual(coveredRows, 2160);
  assert.strictEqual(coveredPx, 3840 * 2160);

  // 4. Unified 1D ShadowRayQueue, WF_ACCUM pre/post modes, and 0x80000000u ReSTIR target bit
  assert.ok(WAVEFRONT_WGSL_SHADERS.wfShadow.includes('0x80000000u') && WAVEFRONT_WGSL_SHADERS.wfShadow.includes('wfCtrl[2u]'));
  assert.ok(WAVEFRONT_WGSL_SHADERS.wfAccum.includes('isPrePass') && WAVEFRONT_WGSL_SHADERS.wfAccum.includes('isPostPass'));
  const ptSrc = fs.readFileSync(new URL('../js/render/webgpu-pathtracer.js', import.meta.url), 'utf8');
  assert.ok(ptSrc.includes('unsupported integrator') && ptSrc.includes("legacy 'megakernel' alias removed"), 'Stage 3 must reject removed megakernel integrator');
  assert.ok(ptSrc.includes('accelMega') && ptSrc.includes('sceneAttrMega') && ptSrc.includes('lightTreeMega'), 'Stage 3 must allocate 3 Mega-Buffers');
});

console.log(`\nRound 3 Regression Summary: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);

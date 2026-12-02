/**
 * Automated Test Suite for Phase 4: Look-Dev Raster & Material Realism
 * Tests Principled BSDF physical channels (transmission, IOR, clearcoat, sheen),
 * procedural texture generation with budget limit (<=2048),
 * environment raw equirect source preservation, post-processing presets (fast/studio/cinematic),
 * and unified raster rendering.
 * File: tests/test_material_realism.mjs
 */

import assert from 'node:assert';
import fs from 'node:fs';
import * as THREE from 'three';
import { MaterialStudio } from '../js/core/material-studio.js';
import { RapidStudio } from '../js/scripting/rapid-api.js';
import { calibratePBR, hexToLinearRgb, linearToSrgb, srgbToLinear, validatePBRMaterial } from '../js/core/pbr-calibrator.js';
import { PostProcessingManager, POST_PRESETS } from '../js/render/post-processing.js';
import { RasterRenderer } from '../js/render/raster-renderer.js';
import { EnvironmentStudio } from '../js/core/environment-studio.js';
import { Engine } from '../js/core/engine.js';
import { analyzeFramePixels, classifyExposure } from '../js/core/exposure-audit.js';
import { LOOKDEV_PRESETS, normalizeLookDevContract, validateLookDevContract } from '../js/core/lookdev-contract.js';
import { ProceduralTextureClient } from '../js/render/procedural-texture-client.js';
import { executeProceduralGeneration } from '../js/render/procedural-texture-worker.js';

let passed = 0;
function test(name, fn) {
  try {
    fn();
    console.log(`ok   ${name}`);
    passed++;
  } catch (err) {
    console.error(`FAIL ${name}`);
    console.error(err);
    process.exit(1);
  }
}

async function testAsync(name, fn) {
  try {
    await fn();
    console.log(`ok   ${name}`);
    passed++;
  } catch (err) {
    console.error(`FAIL ${name}`);
    console.error(err);
    process.exit(1);
  }
}

console.log('=== Test Suite: Look-Dev Raster & Material Realism (Phase 4) ===');

test('PBR color math round-trips sRGB and linear values', () => {
  for (const value of [0, 0.04045, 0.18, 0.5, 1]) {
    assert.ok(Math.abs(linearToSrgb(srgbToLinear(value)) - value) < 1e-6);
  }
  assert.deepEqual(hexToLinearRgb('#ffffff'), [1, 1, 1]);
  assert.deepEqual(hexToLinearRgb('#000000'), [0, 0, 0]);
  assert.throws(() => hexToLinearRgb('#fff'), /baseColor/);
});

test('PBR calibrator normalizes pure metalness and keeps capability warnings visible', () => {
  const metal = calibratePBR({ baseColor: '#f7cfbf', metalness: 0.85, roughness: 0.25, ior: 1.5 });
  assert.equal(metal.ok, true);
  assert.equal(metal.spec.metalness, 1);
  assert.equal(metal.warnings[0].code, 'E_METALNESS_NORMALIZED');
  const dielectric = calibratePBR({ baseColor: '#bdbdbd', metalness: 0.05, roughness: 0.85 });
  assert.equal(dielectric.spec.metalness, 0);
  const layered = calibratePBR({ baseColor: '#bdbdbd', metalness: 0.5 }, { allowLayeredMetalness: true });
  assert.equal(layered.spec.metalness, 0.5);
  assert.equal(layered.warnings.length, 0);
  const unsupported = calibratePBR({ baseColor: '#e8beac', metalness: 0, subsurface: 0.3 });
  assert.ok(unsupported.issues.some(issue => issue.code === 'E_UNSUPPORTED_FEATURE'));
  assert.equal(calibratePBR({ baseColor: '#010101', metalness: 0 }).ok, false);
  assert.equal(calibratePBR({ baseColor: '#010101', metalness: 0 }, { albedoPolicy: 'photoreal' }).ok, true);
});

test('PBR archetype catalog is binary, calibrated and provenance-labeled', () => {
  const catalog = JSON.parse(fs.readFileSync(new URL('../.agents/skills/hunger-surface-pbr/references/pbr-archetypes.json', import.meta.url), 'utf8'));
  assert.equal(catalog.schemaVersion, 1);
  assert.ok(Object.keys(catalog.materials).length >= 12);
  for (const [id, entry] of Object.entries(catalog.materials)) {
    assert.ok([0, 1].includes(entry.metalness), `${id} metalness must be binary`);
    assert.ok(entry.provenance && entry.confidence, `${id} needs provenance/confidence`);
    const finish = entry.defaultFinish;
    const result = calibratePBR({ ...entry, roughness: entry.roughnessByFinish[finish] });
    assert.equal(result.ok, true, `${id}: ${JSON.stringify(result.issues)}`);
  }
});

test('PBR validator rejects data-map sRGB, vertex-color mismatch and texture over-budget', () => {
  const geometry = new THREE.BoxGeometry(1, 1, 1);
  const normal = new THREE.DataTexture(new Uint8Array([128, 128, 255, 255]), 1, 1);
  normal.colorSpace = THREE.SRGBColorSpace;
  const material = new THREE.MeshPhysicalMaterial({ color: 0xbdbdbd, metalness: 0, roughness: 0.85, normalMap: normal, vertexColors: true });
  const result = validatePBRMaterial(material, geometry);
  assert.equal(result.ok, false);
  assert.ok(result.errors.some(error => error.code === 'E_COLOR_SPACE'));
  assert.ok(result.errors.some(error => error.code === 'E_VERTEX_COLORS'));
  normal.colorSpace = THREE.NoColorSpace;
  material.vertexColors = false;
  assert.equal(validatePBRMaterial(material, geometry).ok, true);
  const huge = new THREE.DataTexture(new Uint8Array(4), 2049, 1);
  huge.colorSpace = THREE.NoColorSpace;
  material.normalMap = huge;
  assert.ok(validatePBRMaterial(material, geometry).errors.some(error => error.code === 'E_TEXTURE_BUDGET'));
});

test('RapidStudio exposes read-only PBR calibration and validation', () => {
  const scene = new THREE.Scene();
  const studio = new RapidStudio({ scene, camera: new THREE.PerspectiveCamera(), THREE });
  const material = new THREE.MeshPhysicalMaterial({ color: 0xbdbdbd, metalness: 0, roughness: 0.85, ior: 1.5 });
  const mesh = new THREE.Mesh(new THREE.BoxGeometry(), material);
  mesh.name = 'CalibratedStone';
  scene.add(mesh);
  assert.equal(studio.calibratePBR({ baseColor: '#bdbdbd', metalness: 0.2 }).spec.metalness, 0);
  assert.equal(studio.validatePBRMaterial(mesh).ok, true);
  assert.equal(studio.validatePBRMaterial('CalibratedStone').ok, true);
});

// 1. Upgrade from MeshStandardMaterial (with textures) & MeshPhysicalMaterial preservation
test('Principled Upgrade: chuyển Standard sang Physical giữ nguyên map, thuộc tính & không làm mất kênh Physical cũ', () => {
  const studio = new MaterialStudio({ THREE });
  const diffuseMap = new THREE.DataTexture(new Uint8Array([200, 100, 50, 255]), 1, 1);
  const normalMap = new THREE.DataTexture(new Uint8Array([128, 128, 255, 255]), 1, 1);
  const roughMap = new THREE.DataTexture(new Uint8Array([90, 90, 90, 255]), 1, 1);
  const metalMap = new THREE.DataTexture(new Uint8Array([255, 255, 255, 255]), 1, 1);

  const standard = new THREE.MeshStandardMaterial({
    color: 0x3b82f6,
    roughness: 0.35,
    metalness: 0.75,
    map: diffuseMap,
    normalMap,
    roughnessMap: roughMap,
    metalnessMap: metalMap,
    emissive: new THREE.Color(0x112233),
    emissiveIntensity: 1.5,
    name: 'CarBody_Standard',
    userData: { testId: 42, customTag: 'sports-car' },
  });

  const physical = studio.upgradeToPhysicalMaterial(standard, {
    clearcoat: 0.9,
    clearcoatRoughness: 0.1,
    transmission: 0.8,
    ior: 1.45,
    thickness: 1.2,
  });

  assert.strictEqual(physical.isMeshPhysicalMaterial, true, 'Phải là MeshPhysicalMaterial');
  assert.strictEqual(physical.color.getHex(), 0x3b82f6, 'Màu cơ sở phải được bảo tồn');
  assert.strictEqual(physical.roughness, 0.35, 'Roughness phải được bảo tồn');
  assert.strictEqual(physical.metalness, 0.75, 'Metalness phải được bảo tồn');
  assert.strictEqual(physical.map, diffuseMap, 'Diffuse map phải được bảo tồn');
  assert.strictEqual(physical.normalMap, normalMap, 'Normal map phải được bảo tồn');
  assert.strictEqual(physical.roughnessMap, roughMap, 'Roughness map phải được bảo tồn');
  assert.strictEqual(physical.metalnessMap, metalMap, 'Metalness map phải được bảo tồn');
  assert.strictEqual(physical.emissive.getHex(), 0x112233, 'Emissive color phải được bảo tồn');
  assert.strictEqual(physical.emissiveIntensity, 1.5, 'Emissive intensity phải được bảo tồn');
  assert.strictEqual(physical.clearcoat, 0.9, 'Clearcoat phải nhận đúng giá trị');
  assert.strictEqual(physical.clearcoatRoughness, 0.1, 'Clearcoat roughness phải nhận đúng giá trị');
  assert.strictEqual(physical.transmission, 0.8, 'Transmission phải nhận đúng giá trị');
  assert.strictEqual(physical.ior, 1.45, 'IOR phải nhận đúng giá trị');
  assert.strictEqual(physical.thickness, 1.2, 'Thickness phải nhận đúng giá trị');
  assert.strictEqual(physical.transparent, true, 'Transmission > 0 phải tự động bật transparent = true');
  assert.strictEqual(physical.userData.testId, 42, 'userData phải được bảo toàn');

  // Opaque upgrade (transmission=0) must NOT force transparent=true
  const opaqueStd = new THREE.MeshStandardMaterial({ color: 0xffffff, transparent: false });
  const opaquePhys = studio.upgradeToPhysicalMaterial(opaqueStd, { clearcoat: 1.0, transmission: 0 });
  assert.strictEqual(opaquePhys.transparent, false, 'Transmission=0 không được ép bật transparent');

  // Re-upgrading an existing MeshPhysicalMaterial must keep prior physical properties
  const updated = studio.upgradeToPhysicalMaterial(physical, { sheen: 0.75, sheenRoughness: 0.4 });
  assert.strictEqual(updated.clearcoat, 0.9, 'Phải giữ nguyên clearcoat cũ khi nâng cấp lần 2');
  assert.strictEqual(updated.ior, 1.45, 'Phải giữ nguyên IOR cũ khi nâng cấp lần 2');
  assert.strictEqual(updated.sheen, 0.75, 'Phải cập nhật sheen mới');

  // Preserve rendering flags on Standard -> Physical and Phong -> Physical upgrade
  const flaggedStd = new THREE.MeshStandardMaterial({
    color: 0x607080,
    normalMapType: THREE.ObjectSpaceNormalMap,
    alphaHash: true,
    depthWrite: false,
    depthTest: false,
    blending: THREE.AdditiveBlending,
    polygonOffset: true,
    polygonOffsetFactor: 2,
    polygonOffsetUnits: 3,
    dithering: true,
    toneMapped: false,
  });
  const upgradedFlagged = studio.upgradeToPhysicalMaterial(flaggedStd, { clearcoat: 0.5 });
  assert.strictEqual(upgradedFlagged.normalMapType, THREE.ObjectSpaceNormalMap, 'normalMapType must be preserved');
  assert.strictEqual(upgradedFlagged.alphaHash, true, 'alphaHash must be preserved');
  assert.strictEqual(upgradedFlagged.depthWrite, false, 'depthWrite must be preserved');
  assert.strictEqual(upgradedFlagged.depthTest, false, 'depthTest must be preserved');
  assert.strictEqual(upgradedFlagged.blending, THREE.AdditiveBlending, 'blending must be preserved');
  assert.strictEqual(upgradedFlagged.polygonOffset, true, 'polygonOffset must be preserved');
  assert.strictEqual(upgradedFlagged.polygonOffsetFactor, 2, 'polygonOffsetFactor must be preserved');
  assert.strictEqual(upgradedFlagged.polygonOffsetUnits, 3, 'polygonOffsetUnits must be preserved');
  assert.strictEqual(upgradedFlagged.dithering, true, 'dithering must be preserved');
  assert.strictEqual(upgradedFlagged.toneMapped, false, 'toneMapped must be preserved');

  const flaggedPhong = new THREE.MeshPhongMaterial({
    color: 0x778899,
    normalMapType: THREE.ObjectSpaceNormalMap,
    alphaHash: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    polygonOffset: true,
    polygonOffsetFactor: 1,
    polygonOffsetUnits: 2,
  });
  const upgradedPhong = studio.upgradeToPhysicalMaterial(flaggedPhong, { sheen: 0.4 });
  assert.strictEqual(upgradedPhong.normalMapType, THREE.ObjectSpaceNormalMap, 'Phong normalMapType must be preserved');
  assert.strictEqual(upgradedPhong.alphaHash, true, 'Phong alphaHash must be preserved');
  assert.strictEqual(upgradedPhong.depthWrite, false, 'Phong depthWrite must be preserved');
  assert.strictEqual(upgradedPhong.blending, THREE.AdditiveBlending, 'Phong blending must be preserved');
  assert.strictEqual(upgradedPhong.polygonOffset, true, 'Phong polygonOffset must be preserved');
});

// 2. Realistic Presets check
test('Realistic Presets: cung cấp đầy đủ các mẫu Glass, Car Paint, Velvet, Water', () => {
  const studio = new MaterialStudio({ THREE });
  const presets = studio.getMaterialPresets();

  assert.ok(presets.glass_crystal, 'Phải có preset glass_crystal');
  const glass = presets.glass_crystal.create();
  assert.strictEqual(glass.isMeshPhysicalMaterial, true, 'Glass phải là MeshPhysicalMaterial');
  assert.strictEqual(glass.transmission, 0.98, 'Glass transmission = 0.98');
  assert.strictEqual(glass.ior, 1.52, 'Glass IOR = 1.52 (chuẩn thủy tinh)');

  assert.ok(presets.car_paint_red, 'Phải có preset car_paint_red');
  const carPaint = presets.car_paint_red.create();
  assert.strictEqual(carPaint.clearcoat, 1.0, 'Car paint clearcoat = 1.0');

  assert.ok(presets.velvet_royal, 'Phải có preset velvet_royal');
  const velvet = presets.velvet_royal.create();
  assert.strictEqual(velvet.sheen, 1.0, 'Velvet sheen = 1.0');

  assert.ok(presets.water_pool, 'Phải có preset water_pool');
  const water = presets.water_pool.create();
  assert.strictEqual(water.ior, 1.333, 'Water IOR = 1.333 (chuẩn nước)');
});

// 3. Procedural Texture Worker: ALL 4 patterns + Sobel normal perturbation + determinism + variance
test('Procedural Texture: đủ 4 mẫu (noise/voronoi/brushed/carbon), Sobel normal thật, tất định theo seed', () => {
  const cases = [
    ['noise', { scale: 4.0, octaves: 3, bumpIntensity: 1.5, seed: 123 }],
    ['voronoi', { cells: 8, mode: 'f1', bumpIntensity: 2.0, seed: 55 }],
    ['voronoi', { cells: 8, mode: 'f2_minus_f1', bumpIntensity: 2.0, seed: 55 }],
    ['brushed', { direction: 'horizontal', scratchDensity: 0.7, grain: 0.15, seed: 77 }],
    ['carbon', { bumpIntensity: 2.0 }],
  ];

  for (const [pattern, opts] of cases) {
    const res = executeProceduralGeneration(pattern, 64, 64, opts);
    assert.strictEqual(res.width, 64);
    assert.strictEqual(res.height, 64);
    assert.strictEqual(res.rgba.length, 64 * 64 * 4);
    assert.strictEqual(res.normals.length, 64 * 64 * 4);

    // Must not be a constant/blank image
    let minL = 255, maxL = 0, validBlue = 0, perturbedNrm = 0;
    for (let i = 0; i < res.rgba.length; i += 4) {
      const l = res.rgba[i];
      if (l < minL) minL = l;
      if (l > maxL) maxL = l;
      if (res.normals[i + 2] >= 120) validBlue++;
      if (Math.abs(res.normals[i] - 127) > 8 || Math.abs(res.normals[i + 1] - 127) > 8) perturbedNrm++;
    }
    assert.ok(maxL - minL >= 30, `Mẫu ${pattern} quá phẳng (range=${maxL - minL})`);
    assert.ok(validBlue / (64 * 64) > 0.99, `Normal map ${pattern} phải hướng +Z`);
    assert.ok(perturbedNrm > 100, `Sobel normal map ${pattern} không có độ nổi thực tế (${perturbedNrm} px)`);
  }

  // Determinism: same seed identical, different seed distinct
  const a1 = executeProceduralGeneration('noise', 32, 32, { seed: 42 });
  const a2 = executeProceduralGeneration('noise', 32, 32, { seed: 42 });
  const b = executeProceduralGeneration('noise', 32, 32, { seed: 99 });
  assert.deepStrictEqual(Buffer.from(a1.rgba), Buffer.from(a2.rgba), 'Cùng seed phải sinh pixel giống hệt');
  assert.notDeepStrictEqual(Buffer.from(a1.rgba), Buffer.from(b.rgba), 'Khác seed phải sinh pixel khác nhau');

  // Worker HDRI equirect generation path
  const hdri = executeProceduralGeneration('hdri', 64, 32, { preset: 'studio-softbox', format: 'half-float' });
  assert.strictEqual(hdri.isHdri, true);
  assert.ok(hdri.rgba instanceof Uint16Array && hdri.rgba.length === 64 * 32 * 4);
});

// 4. Procedural Texture Budget & Invalid Dimension Enforcement
test('Procedural Texture Budget: từ chối > 2048x2048 và kích thước <= 0 / không nguyên', () => {
  assert.throws(() => executeProceduralGeneration('noise', 4096, 4096), /exceeds maximum budget of 2048x2048/i);
  assert.throws(() => executeProceduralGeneration('noise', 2049, 64), /exceeds maximum budget of 2048x2048/i);
  assert.throws(() => executeProceduralGeneration('noise', 0, 64), /positive integers/i);
  assert.throws(() => executeProceduralGeneration('noise', -16, 64), /positive integers/i);
  assert.throws(() => executeProceduralGeneration('noise', 32.5, 32), /positive integers/i);
});

// 5. Procedural Texture Client: Cache Hit, Cache Miss on Option Change & Dispose Cleanup
await testAsync('Procedural Texture Client: cache hit, cache miss khi đổi seed/mode & dispose dọn sạch', async () => {
  const client = new ProceduralTextureClient();

  const res1 = await client.generateTextureMaps('voronoi', 64, 64, { seed: 55, mode: 'f1', bumpIntensity: 2.0 });
  assert.ok(res1.diffuseTexture.isDataTexture);
  assert.ok(res1.normalTexture.isDataTexture);
  assert.strictEqual(res1.diffuseTexture.image.width, 64);

  // Exact same options -> cache hit
  const res2 = await client.generateTextureMaps('voronoi', 64, 64, { seed: 55, mode: 'f1', bumpIntensity: 2.0 });
  assert.strictEqual(res1, res2, 'Cùng tham số phải lấy từ cache');

  // Different mode (f2_minus_f1) with SAME seed -> MUST be cache miss & produce different pixels!
  const res3 = await client.generateTextureMaps('voronoi', 64, 64, { seed: 55, mode: 'f2_minus_f1', bumpIntensity: 2.0 });
  assert.notStrictEqual(res1, res3, 'Đổi mode Voronoi phải tạo entry cache mới');
  assert.notDeepStrictEqual(Buffer.from(res1.rgba), Buffer.from(res3.rgba), 'f1 và f2_minus_f1 phải cho pixel khác nhau');

  // Different seed -> cache miss
  const res4 = await client.generateTextureMaps('voronoi', 64, 64, { seed: 99, mode: 'f1', bumpIntensity: 2.0 });
  assert.notStrictEqual(res1, res4);

  // Over-budget must reject cleanly
  await assert.rejects(() => client.generateTextureMaps('noise', 4096, 4096), /exceeds maximum budget/i);

  // Dispose must dispose textures and clear cache
  let disposedCount = 0;
  res1.diffuseTexture.addEventListener('dispose', () => disposedCount++);
  res1.normalTexture.addEventListener('dispose', () => disposedCount++);
  client.dispose();
  assert.strictEqual(client.cache.size, 0, 'dispose() phải xoá sạch cache');
  assert.strictEqual(disposedCount, 2, 'dispose() phải giải phóng cả diffuse và normal DataTexture');
});

// 6. Environment Raw Source & Rotation/Intensity Parity (asBackground true vs false)
test('Environment Parity: giữ rawEnvironmentSource, rotation, intensity và tôn trọng asBackground=false', () => {
  const scene = new THREE.Scene();
  const originalBg = new THREE.Color(0x101820);
  scene.background = originalBg;
  const renderer = new RasterRenderer();

  const mockPmrem = new THREE.Texture();
  const mockRawEquirect = new THREE.DataTexture(new Uint8Array([255, 200, 150, 255]), 1, 1, THREE.RGBAFormat);
  const rotRad = (45 * Math.PI) / 180;

  // asBackground: false must NOT overwrite scene.background
  renderer.setEnvironment(scene, {
    pmremTexture: mockPmrem,
    rawSource: mockRawEquirect,
    rotation: rotRad,
    intensity: 1.25,
    asBackground: false,
  });
  assert.strictEqual(scene.environment, mockPmrem);
  assert.strictEqual(scene.background, originalBg, 'asBackground=false không được ghi đè scene.background');
  assert.strictEqual(scene.userData.rawEnvironmentSource, mockRawEquirect);
  assert.strictEqual(scene.userData.environmentIntensity, 1.25);
  assert.strictEqual(scene.userData.environmentRotation, rotRad);

  // asBackground: true must update scene.background
  renderer.setEnvironment(scene, {
    pmremTexture: mockPmrem,
    rawSource: mockRawEquirect,
    rotation: rotRad,
    intensity: 1.75,
    asBackground: true,
  });
  assert.strictEqual(scene.background, mockPmrem, 'asBackground=true phải gán scene.background');
  assert.strictEqual(scene.userData.environmentIntensity, 1.75);

  renderer.dispose();
});

test('Environment fog density cập nhật near/far và preset giữ đồng bộ', () => {
  const scene = new THREE.Scene();
  const env = new EnvironmentStudio({ scene, camera: new THREE.PerspectiveCamera() });
  env.enableFog(true, { density: 0.05 });
  assert.ok(scene.fog?.isFog);
  assert.ok(Math.abs(scene.fog.far - 78.24) < 0.01, `far=${scene.fog.far}`);
  assert.ok(Math.abs(scene.fog.near - 11.736) < 0.01, `near=${scene.fog.near}`);
  env.updateFog({ density: 0.1 });
  assert.ok(Math.abs(scene.fog.far - 39.12) < 0.01, `updated far=${scene.fog.far}`);
  env.setFogPreset('day');
  assert.equal(scene.fog.far, 140);
  assert.ok(Math.abs(env.fogParams.density - 3.912 / 140) < 1e-6);
  env.enableFog(false);
  assert.equal(scene.fog, null);
});

test('Engine setRenderQuality chuẩn hóa boolean ao/bloom/dof', () => {
  const calls = [];
  const target = {
    rasterRenderer: {
      setPreset() {},
      postProcessing: {
        enabled: true,
        configurePasses(options) { calls.push(options); },
      },
    },
    renderer: { toneMappingExposure: 1 },
    markShadowDirty() {},
    requestRender() {},
  };
  Engine.prototype.setRenderQuality.call(target, 'studio', { ao: false, bloom: true, dof: true });
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], { ao: { enabled: false }, bloom: { enabled: true }, dof: { enabled: true } });
});

test('Exposure QA phân tích luminance, histogram và clipping', () => {
  const gradient = new Uint8ClampedArray(256 * 4);
  for (let x = 0; x < 256; x++) {
    const v = 16 + Math.round(x * 223 / 255);
    gradient.set([v, v, v, 255], x * 4);
  }
  const report = analyzeFramePixels(gradient, 256, 1, { bins: 64 });
  assert.equal(report.ok, true);
  assert.equal(report.sampledPixels, 256);
  assert.ok(Math.abs(report.histogram.reduce((a, b) => a + b, 0) - 1) < 1e-9);
  assert.ok(report.meanLuma > 0.45 && report.meanLuma < 0.55);
  assert.ok(report.dynamicRange > 0.75);
  assert.equal(classifyExposure(report).status, 'ok');

  const flat = new Uint8ClampedArray(64 * 4).fill(128);
  for (let i = 3; i < flat.length; i += 4) flat[i] = 255;
  const flatReport = analyzeFramePixels(flat, 64, 1);
  assert.ok(Math.abs(flatReport.dynamicRange) < 1e-9);
  assert.equal(classifyExposure(flatReport).status, 'warn');

  const clipped = new Uint8ClampedArray([0, 0, 0, 255, 255, 255, 255, 255]);
  const clippedReport = analyzeFramePixels(clipped, 2, 1);
  assert.equal(clippedReport.clippedBlackRatio, 0.5);
  assert.equal(clippedReport.clippedWhiteRatio, 0.5);
  assert.equal(classifyExposure(clippedReport).status, 'fail');
  assert.equal(analyzeFramePixels(null, 1, 1).ok, false);
});

test('Look-Dev Contract chuẩn hóa presets và validate lighting', () => {
  assert.equal(Object.keys(LOOKDEV_PRESETS).length, 4);
  for (const id of Object.keys(LOOKDEV_PRESETS)) {
    const result = validateLookDevContract(id);
    assert.equal(result.ok, true, `${id}: ${JSON.stringify(result.errors)}`);
    assert.equal(result.contract.id, id);
    assert.ok(result.contract.camera.focalLengthMm >= 8);
    assert.ok(result.contract.qa.maxClippedWhite > 0);
  }
  const custom = normalizeLookDevContract({ id: 'custom', camera: { focalLengthMm: 999, shiftX: 2 }, lighting: { primary: 'sun', sun: { intensity: 0 }, lights: [] } });
  assert.equal(custom.camera.focalLengthMm, 300);
  assert.equal(custom.camera.shiftX, 1);
  assert.equal(validateLookDevContract(custom).ok, false);
  assert.equal(normalizeLookDevContract('missing'), null);
});

// 7. Look-Dev Presets (Fast / Studio / Cinematic) + Return to Fast + Dispose Idempotency
test('Look-Dev Presets: cấu hình AO, Bloom, DOF giữa Fast/Studio/Cinematic & chuyển ngược về Fast + dispose', () => {
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(50, 1, 0.1, 100);

  const mockRenderer = {
    domElement: { clientWidth: 400, clientHeight: 300 },
    getPixelRatio: () => 1,
    setSize: () => {},
    setPixelRatio: () => {},
    render: () => {},
    getRenderTarget: () => null,
    setRenderTarget: () => {},
    clear: () => {},
    shadowMap: { enabled: false, type: 0 },
    capabilities: { isWebGL2: true },
    getContext: () => ({ getExtension: () => null }),
    state: { setDepthTest: () => {}, setDepthMask: () => {} },
  };

  const post = new PostProcessingManager({
    renderer: mockRenderer,
    scene,
    camera,
    width: 400,
    height: 300,
    preset: POST_PRESETS.FAST,
  });

  assert.strictEqual(post.enabled, false, 'Fast preset phải tắt composer');

  post.applyPreset(POST_PRESETS.STUDIO);
  assert.strictEqual(post.enabled, true);
  assert.strictEqual(post.settings.ao.enabled, true);
  assert.strictEqual(post.settings.bloom.enabled, true);
  assert.strictEqual(post.settings.dof.enabled, false);

  post.applyPreset(POST_PRESETS.CINEMATIC);
  assert.strictEqual(post.enabled, true);
  assert.strictEqual(post.settings.ao.enabled, true);
  assert.strictEqual(post.settings.bloom.enabled, true);
  assert.strictEqual(post.settings.dof.enabled, true);
  assert.strictEqual(post.settings.bloom.strength, 0.55);

  // Switching back to FAST must disable post-processing cleanly
  post.applyPreset(POST_PRESETS.FAST);
  assert.strictEqual(post.enabled, false, 'Chuyển về Fast phải tắt composer');

  // setSize & double dispose must be safe
  post.setSize(640, 360, 1);
  post.dispose();
  post.dispose();
});

async function asyncTest(name, fn) {
  try {
    await fn();
    console.log(`ok   ${name}`);
    passed++;
  } catch (err) {
    console.error(`FAIL ${name}\n${err.stack}`);
    process.exitCode = 1;
  }
}

await asyncTest('Regression: binary presets & validator handles Standard, mapped albedo, and #c31e1e boundary', async () => {
  const { PBR_PRESET_SPECS } = await import('../js/core/pbr-preset-defs.js');
  for (const [id, spec] of Object.entries(PBR_PRESET_SPECS)) {
    assert.ok(spec.metalness === 0 || spec.metalness === 1, `Preset ${id} must have binary metalness, got ${spec.metalness}`);
  }
  const stdBoundary = new THREE.MeshStandardMaterial({ color: '#c31e1e', roughness: 0.5 });
  const r1 = validatePBRMaterial(stdBoundary);
  assert.strictEqual(r1.ok, true, `MeshStandardMaterial #c31e1e should pass validation, got ${JSON.stringify(r1.errors)}`);

  const mappedTex = new THREE.DataTexture(new Uint8Array([255, 255, 255, 255]), 1, 1);
  mappedTex.colorSpace = THREE.SRGBColorSpace;
  const mappedMat = new THREE.MeshStandardMaterial({ color: 0xffffff, map: mappedTex, roughness: 0.5 });
  const r2 = validatePBRMaterial(mappedMat);
  assert.strictEqual(r2.ok, true, `Mapped material with #ffffff tint must pass validation, got ${JSON.stringify(r2.errors)}`);
});

await asyncTest('Regression: applyProceduralPBR Standard->Physical, emissiveFromMap, createPBRMaterial overrides & ShaderGraph hook retention', async () => {
  const { ShaderGraph } = await import('../js/core/shader-graph.js');
  const { applyShaderGraphToMaterial } = await import('../js/core/shader-compiler-three.js');
  const { SceneManager } = await import('../js/core/scene-manager.js');

  const scene = new THREE.Scene();
  const sm = new SceneManager(scene, new THREE.PerspectiveCamera());
  const rapid = new RapidStudio({ scene, camera: new THREE.PerspectiveCamera(), sceneManager: sm, THREE });
  const mesh = rapid.addCube({ name: 'UpgradeCube', width: 1, height: 1, depth: 1 });
  assert.strictEqual(mesh.material.isMeshPhysicalMaterial, undefined);

  const g = ShaderGraph.createDefault();
  applyShaderGraphToMaterial(mesh.material, g);
  const cloned = mesh.material.clone();
  assert.ok(typeof cloned.customProgramCacheKey === 'function' && String(cloned.customProgramCacheKey()).startsWith('sg_'), 'clone() must retain ShaderGraph cache key');

  const ms = new MaterialStudio({ scene, sceneManager: sm, THREE });
  const upg = ms.upgradeToPhysicalMaterial(mesh.material, { clearcoat: 0.4 });
  assert.ok(upg.isMeshPhysicalMaterial);
  assert.ok(typeof upg.customProgramCacheKey === 'function' && String(upg.customProgramCacheKey()).startsWith('sg_'), 'upgradeToPhysicalMaterial must retain ShaderGraph hook');

  mesh.material = new THREE.MeshStandardMaterial({ color: 0x808080 });
  applyShaderGraphToMaterial(mesh.material, ShaderGraph.createDefault());
  await rapid.applyProceduralPBR(mesh, {
    pattern: 'noise',
    resolution: 32,
    clearcoat: 0.5,
    thickness: 1.6,
    iridescence: 0.4,
    anisotropy: 0.25,
    emissiveFromMap: true,
  });
  assert.strictEqual(mesh.material.isMeshPhysicalMaterial, true);
  assert.strictEqual(mesh.material.clearcoat, 0.5);
  assert.strictEqual(mesh.material.thickness, 1.6);
  assert.strictEqual(mesh.material.iridescence, 0.4);
  assert.strictEqual(mesh.material.emissive.getHex(), 0xffffff, 'emissiveFromMap must default emissive to white');
  assert.strictEqual(mesh.material.emissiveIntensity, 1.0);
  assert.strictEqual(mesh.material.emissiveMap, mesh.material.map);
  assert.ok(typeof mesh.material.customProgramCacheKey === 'function' && String(mesh.material.customProgramCacheKey()).startsWith('sg_'), 'applyProceduralPBR must retain ShaderGraph hook');

  const customGlass = rapid.createPBRMaterial('glass', {
    transmission: 0.72,
    ior: 1.42,
    clearcoat: 0.65,
    thickness: 2.4,
    attenuationDistance: 3.5,
  });
  assert.strictEqual(customGlass.transmission, 0.72);
  assert.strictEqual(customGlass.ior, 1.42);
  assert.strictEqual(customGlass.clearcoat, 0.65);
  assert.strictEqual(customGlass.thickness, 2.4);
  assert.strictEqual(customGlass.attenuationDistance, 3.5);
  rapid.dispose?.();
});

await asyncTest('Regression: applyPreset Undo/Redo, clearCache lease protection & HDRI HalfFloat preservation', async () => {
  const { SceneManager } = await import('../js/core/scene-manager.js');
  const { textureLeaseRegistry } = await import('../js/render/texture-lease-registry.js');

  const scene = new THREE.Scene();
  const sm = new SceneManager(scene, new THREE.PerspectiveCamera());
  const ms = new MaterialStudio({ scene, sceneManager: sm, THREE });
  const mesh = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial({ color: 0x334455 }));
  const origMat = mesh.material;
  sm.addObject(mesh);

  const gold = ms.applyPreset(mesh, 'gold_24k');
  assert.strictEqual(mesh.material, gold);
  sm.undo();
  assert.strictEqual(mesh.material, origMat, 'Undo must restore pre-preset material');
  sm.redo();
  assert.strictEqual(mesh.material, gold, 'Redo must re-apply preset material');

  const client = new ProceduralTextureClient();
  const res = await client.generateTextureMaps('carbon', 32, 32, { seed: 9 });
  let disposedCount = 0;
  for (const t of [res.diffuseTexture, res.normalTexture, res.roughnessTexture]) {
    if (!t) continue;
    const prevD = t.dispose.bind(t);
    t.dispose = () => { disposedCount++; prevD(); };
  }
  const activeMat = new THREE.MeshStandardMaterial({
    map: res.diffuseTexture,
    normalMap: res.normalTexture,
    roughnessMap: res.roughnessTexture,
  });
  textureLeaseRegistry.bind(activeMat, res, client);
  client.clearCache({ force: true });
  assert.strictEqual(disposedCount, 0, 'clearCache({ force: true }) must NEVER dispose actively leased textures');
  textureLeaseRegistry.release(activeMat);
  assert.ok(disposedCount >= 2, 'Detached leased textures must auto-dispose once last lease drops to 0');

  // Verify HDRI HalfFloat preservation through real Worker message -> DataTexture pipeline
  const prevWorker = globalThis.Worker;
  globalThis.Worker = class {
    postMessage({ id, width, height }) {
      queueMicrotask(() => {
        this.onmessage?.({
          data: {
            id,
            width,
            height,
            isHdri: true,
            format: 'half-float',
            rgbaBuffer: new Uint16Array(width * height * 4).fill(0x3c00).buffer,
            normalBuffer: new ArrayBuffer(0),
          },
        });
      });
    }
    terminate() {}
  };
  let clientHdri;
  try {
    clientHdri = new ProceduralTextureClient();
    const hdriOut = await clientHdri.generateTextureMaps('hdri_studio', 16, 8, { isHdri: true });
    assert.strictEqual(hdriOut.texture.isDataTexture, true, 'HDRI must stay DataTexture');
    assert.strictEqual(hdriOut.texture.type, THREE.HalfFloatType, 'HDRI must preserve HalfFloatType');
  } finally {
    clientHdri?.dispose();
    if (prevWorker === undefined) delete globalThis.Worker;
    else globalThis.Worker = prevWorker;
  }
  client.dispose();
});

await asyncTest('Regression: All 26 PBR_PRESET_SPECS pass strict realtime validatePBRMaterial (emissive exempted)', async () => {
  const { PBR_PRESET_SPECS, buildPBRPresetMaterial } = await import('../js/core/pbr-preset-defs.js');
  const ids = Object.keys(PBR_PRESET_SPECS);
  assert.strictEqual(ids.length, 26, 'Expected 26 canonical PBR presets');
  for (const id of ids) {
    const mat = buildPBRPresetMaterial(THREE, id);
    const res = validatePBRMaterial(mat, null, { albedoPolicy: 'realtime' });
    assert.strictEqual(res.ok, true, `Preset ${id} failed strict validatePBRMaterial: ${JSON.stringify(res.errors)}`);
  }
});

console.log(`\nALL ${passed} LOOK-DEV & MATERIAL REALISM TESTS PASSED`);

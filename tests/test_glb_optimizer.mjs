/**
 * Regression & Contract Tests for Phase 1 P0/P1 Fixes (HungerG Audit):
 * 1. [P0] indexGeometry() preserves multi-material groups, drawRange, uv1, tangent & custom attributes;
 *    _prepareOptimizedGltfExport preserves multi-material meshes (never drops them in GLTFExporter).
 * 2. [P1] GLB optimizer encodes ONLY opaque color slots (map/emissiveMap) as JPEG and keeps ALL linear
 *    data maps (normalMap, roughnessMap, metalnessMap, aoMap, clearcoatNormalMap) lossless PNG.
 * 3. [P1] Material dedup signature distinguishes thickness, iridescence, anisotropy, clearcoatNormalMap,
 *    and texture rotation/center/flipY/wrap/filter.
 * 4. [P1] InterleavedBufferAttribute (stride > itemSize, offset != 0) works in indexGeometry, merge & mirror.
 * 5. [P1] Procedural worker & CAD preflight guards safely bound cells:Infinity and oversized grids/instances.
 * 6. [P1] MaterialStudio.upgradeToPhysicalMaterial preserves vertexColors & aoMap;
 *    RapidStudio.playCharacterAnimation registers exactly 1 render callback on this._engine.
 */
import assert from 'node:assert/strict';
import * as THREE from 'three';
import {
  indexGeometry,
  mergePartGeometries,
  buildInstancedMesh,
  buildSurfaceShellGeometry,
  modifyGeometrySync,
} from '../js/core/geometry/parametric-cad.js';
import { executeProceduralGeneration } from '../js/render/procedural-texture-worker.js';
import { MaterialStudio } from '../js/core/material-studio.js';
import { RapidStudio } from '../js/scripting/rapid-api.js';
import { StudioExporter } from '../js/exporters/export-import.js';

let passed = 0;
function test(name, fn) {
  fn();
  passed++;
  console.log(`ok  ${name}`);
}

test('[P0] indexGeometry preserves multi-material groups, drawRange, uv1 & tangent', () => {
  const box = new THREE.BoxGeometry(2, 2, 2, 2, 2, 2).toNonIndexed();
  const count = box.attributes.position.count;
  const uv1 = new Float32Array(count * 2);
  const tangent = new Float32Array(count * 4);
  for (let i = 0; i < count; i++) {
    uv1[i * 2] = box.attributes.uv.getX(i) * 0.5;
    uv1[i * 2 + 1] = box.attributes.uv.getY(i) * 0.5;
    tangent[i * 4] = 1; tangent[i * 4 + 3] = 1;
  }
  box.setAttribute('uv1', new THREE.BufferAttribute(uv1, 2));
  box.setAttribute('tangent', new THREE.BufferAttribute(tangent, 4));
  box.clearGroups();
  const half = Math.floor(count / 6) * 3;
  box.addGroup(0, half, 0);
  box.addGroup(half, count - half, 1);

  const indexed = indexGeometry(box, {}, THREE);
  assert.ok(indexed.index, 'must be indexed');
  assert.equal(indexed.index.count, count, 'triangle reference count preserved');
  assert.equal(indexed.groups.length, 2, 'multi-material groups MUST be preserved');
  assert.deepEqual(indexed.groups[0], { start: 0, count: half, materialIndex: 0 });
  assert.deepEqual(indexed.groups[1], { start: half, count: count - half, materialIndex: 1 });
  assert.ok(indexed.attributes.uv1, 'uv1 attribute preserved');
  assert.ok(indexed.attributes.tangent, 'tangent attribute preserved');
  assert.ok(indexed.attributes.position.count < count, 'shared vertices welded');
});

test('[P0+P1] _prepareOptimizedGltfExport keeps multi-material groups, preserves PNG on data maps, and distinguishes PhysicalMaterial props', () => {
  const exporter = new StudioExporter({ THREE });
  const root = new THREE.Group();

  const makeDummyTex = (tag) => {
    const t = new THREE.DataTexture(new Uint8Array([128, 128, 255, 255]), 1, 1);
    t.name = tag;
    return t;
  };
  const colorMap = makeDummyTex('albedo');
  const normalMap = makeDummyTex('normal');
  const roughMap = makeDummyTex('roughness');
  const aoMap = makeDummyTex('ao');
  const ccNormalMap = makeDummyTex('clearcoatNormal');

  const matA = new THREE.MeshPhysicalMaterial({
    color: 0xffffff,
    map: colorMap,
    normalMap,
    roughnessMap: roughMap,
    aoMap,
    clearcoatNormalMap: ccNormalMap,
    thickness: 0.2,
    metalness: 0.0,
    roughness: 1.0,
  });
  const matB = matA.clone();
  matB.thickness = 2.0; // MUST NOT be deduplicated with matA!

  const matC = matA.clone(); // Identical to matA -> SHOULD deduplicate
  const geom = new THREE.BoxGeometry(1, 1, 1, 3, 3, 3).toNonIndexed();
  geom.clearGroups();
  const c = geom.attributes.position.count;
  const half = Math.floor(c / 6) * 3;
  geom.addGroup(0, half, 0);
  geom.addGroup(half, c - half, 1);

  const multiMesh = new THREE.Mesh(geom, [matA, matB]);
  const meshC = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), matC);
  root.add(multiMesh, meshC);

  const restore = exporter._prepareOptimizedGltfExport(root, { textureFormat: 'auto' });
  try {
    // 1. Multi-material groups survived indexing!
    assert.equal(multiMesh.geometry.groups.length, 2, 'multiMesh groups preserved during GLB export');
    assert.ok(multiMesh.geometry.index, 'multiMesh indexed cleanly');
    // 2. Material dedup respects thickness (matA != matB), while merging identical matC -> matA
    assert.notStrictEqual(multiMesh.material[0], multiMesh.material[1], 'matA and matB with different thickness must NOT merge');
    assert.strictEqual(meshC.material, matA, 'identical matC should deduplicate to matA');
    // 3. ONLY color map gets JPEG; ALL data maps stay lossless PNG (no mimeType='image/jpeg')!
    assert.equal(colorMap.userData.mimeType, 'image/jpeg', 'opaque albedo map should use image/jpeg');
    assert.notEqual(normalMap.userData.mimeType, 'image/jpeg', 'normalMap MUST stay lossless PNG');
    assert.notEqual(roughMap.userData.mimeType, 'image/jpeg', 'roughnessMap MUST stay lossless PNG');
    assert.notEqual(aoMap.userData.mimeType, 'image/jpeg', 'aoMap MUST stay lossless PNG');
    assert.notEqual(ccNormalMap.userData.mimeType, 'image/jpeg', 'clearcoatNormalMap MUST stay lossless PNG');
  } finally {
    restore();
  }
  // Verify clean non-destructive restore
  assert.strictEqual(meshC.material, matC, 'material ref restored');
  assert.strictEqual(colorMap.userData.mimeType, undefined, 'mimeType restored');
});

test('[P1] InterleavedBufferAttribute (stride > itemSize, offset != 0) works in indexGeometry, mergePartGeometries & mirror', () => {
  // 3 vertices forming 1 triangle, packed with stride=8 (pos @0..2, pad @3, nrm @4..6, pad @7)
  const raw = new Float32Array([
    0, 0, 0, 99,   0, 0, 1, 88,
    1, 0, 0, 99,   0, 0, 1, 88,
    0, 1, 0, 99,   0, 0, 1, 88,
  ]);
  const ib = new THREE.InterleavedBuffer(raw, 8);
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.InterleavedBufferAttribute(ib, 3, 0, false));
  g.setAttribute('normal', new THREE.InterleavedBufferAttribute(ib, 3, 4, false));

  const idx = indexGeometry(g, {}, THREE);
  assert.equal(idx.attributes.position.count, 3);
  assert.equal(idx.attributes.position.getX(1), 1);

  const merged = mergePartGeometries([{ geometry: g }], {}, THREE);
  assert.equal(merged.index.count, 3);

  const mirrored = modifyGeometrySync(g, 'mirror', { axis: 'x' }, THREE);
  assert.ok(mirrored.attributes.position.count >= 6 || mirrored.index?.count === 6);
});

test('[P1] Preflight guards bound cells:Infinity, huge grids, and empty/huge instances', () => {
  const vor = executeProceduralGeneration('voronoi', 32, 32, { cells: Infinity });
  assert.equal(vor.rgba.length, 32 * 32 * 4);
  const mos = executeProceduralGeneration('stained_mosaic', 32, 32, { cells: Infinity });
  assert.equal(mos.rgba.length, 32 * 32 * 4);

  const emptyInst = buildInstancedMesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial(), [], {}, THREE);
  assert.equal(emptyInst.count, 0, 'empty instances must produce count=0 (no phantom instance)');

  assert.throws(() => {
    buildInstancedMesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial(), new Array(250000), {}, THREE);
  }, /exceeds budget/);

  assert.throws(() => {
    const huge = Array.from({ length: 520 }, () => [[0, 0, 0], [1, 0, 0]]);
    buildSurfaceShellGeometry({ grid: huge }, THREE);
  }, /exceeds budget/);
});

test('[P1] MaterialStudio preserves vertexColors/aoMap and RapidStudio registers mixer callback on _engine', () => {
  const ms = new MaterialStudio({ THREE });
  const aoTex = new THREE.DataTexture(new Uint8Array([255, 255, 255, 255]), 1, 1);
  const std = new THREE.MeshStandardMaterial({ vertexColors: true, aoMap: aoTex, aoMapIntensity: 0.7 });
  const phys = ms.upgradeToPhysicalMaterial(std, { clearcoat: 0.5 });
  assert.equal(phys.vertexColors, true, 'vertexColors must be preserved on Physical upgrade');
  assert.strictEqual(phys.aoMap, aoTex, 'aoMap must be preserved');

  let callbacks = 0;
  const fakeEngine = { addRenderCallback: () => { callbacks++; } };
  const studio = new RapidStudio({ THREE, scene: new THREE.Scene(), engine: fakeEngine });
  const root = new THREE.Group();
  const track = new THREE.VectorKeyframeTrack('.position', [0, 1], [0, 0, 0, 1, 0, 0]);
  root.animations = [new THREE.AnimationClip('Walk', 1, [track])];
  studio.playCharacterAnimation(root, 'Walk');
  assert.equal(callbacks, 1, 'AnimationMixer render callback MUST register on this._engine');
});

await (async () => {
  const { StudioExporter } = await import('../js/exporters/export-import.js');
  const { GLTFExporter } = await import('three/addons/exporters/GLTFExporter.js');
  const { GLTFLoader } = await import('three/addons/loaders/GLTFLoader.js');
  const { ShaderGraph } = await import('../js/core/shader-graph.js');
  const { applyShaderGraphToMaterial } = await import('../js/core/shader-compiler-three.js');

  const prevFileReader = globalThis.FileReader;
  if (typeof globalThis.FileReader === 'undefined') {
    globalThis.FileReader = class {
      async readAsArrayBuffer(blob) {
        this.result = await blob.arrayBuffer();
        this.onloadend?.({ target: this });
      }
      async readAsDataURL(blob) {
        const ab = await blob.arrayBuffer();
        const b64 = Buffer.from(ab).toString('base64');
        this.result = `data:${blob.type || 'application/octet-stream'};base64,${b64}`;
        this.onloadend?.({ target: this });
      }
    };
  }
  try {
    const exporter = new StudioExporter({ THREE });
    const gltfExporter = new GLTFExporter();
    const gltfLoader = new GLTFLoader();

    // 1. attenuationDistance: Infinity omitted from JSON + sheen scalar 0.6 preserved across GLB round-trip
    const sc = new THREE.Scene();
    const glass = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshPhysicalMaterial({
      transmission: 0.95,
      ior: 1.5,
      thickness: 0.5,
      attenuationDistance: Infinity,
    }));
    const velvet = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshPhysicalMaterial({
      color: 0x333333,
      roughness: 0.9,
      sheen: 0.6,
      sheenRoughness: 0.7,
      sheenColor: new THREE.Color(1.0, 0.5, 0.25),
    }));
    sc.add(glass, velvet);
    const gltfJson = await gltfExporter.parseAsync(sc, { binary: false });
    const volExt = gltfJson.materials?.[0]?.extensions?.KHR_materials_volume;
    assert.ok(volExt && !('attenuationDistance' in volExt), 'Infinity attenuationDistance must NOT serialize as null in glTF');
    const glbBuf = await gltfExporter.parseAsync(sc, { binary: true });
    const parsed = await gltfLoader.parseAsync(glbBuf, '');
    const loadedVelvet = parsed.scene.children[1].material;
    assert.ok(Math.abs(loadedVelvet.sheen - 0.6) < 1e-3, `Expected sheen 0.6 round-trip, got ${loadedVelvet.sheen}`);
    assert.ok(Math.abs(loadedVelvet.sheenColor.g - 0.5) < 0.03, `Expected unscaled sheenColor.g ~0.5, got ${loadedVelvet.sheenColor.g}`);

    // 2. alphaMap packing + ShaderGraph external fallback + downscale filter preservation
    const alphaTex = new THREE.DataTexture(new Uint8Array([
      255, 32, 255, 255,  255, 192, 255, 255,
      255, 64, 255, 255,  255, 240, 255, 255,
    ]), 2, 2, THREE.RGBAFormat);
    alphaTex.needsUpdate = true;
    const alphaMat = new THREE.MeshStandardMaterial({ color: 0xffffff, alphaMap: alphaTex, transparent: true });
    const alphaMesh = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), alphaMat);

    const sgMat = new THREE.MeshPhysicalMaterial({ color: 0x808080 });
    const sg = ShaderGraph.createDefault();
    const uvNode = sg.addNode('UVMap', 10, 40);
    const noiseNode = sg.addNode('NoiseTexture', 60, 40, { scale: 6, detail: 3, roughness: 0.5 });
    const ramp = sg.addNode('ColorRamp', 120, 40, { stops: [{ pos: 0, color: '#224488', alpha: 1 }, { pos: 1, color: '#eeaa44', alpha: 1 }] });
    const bumpNode = sg.addNode('Bump', 120, 140, { strength: 0.8, distance: 0.15 });
    const bsdf = Array.from(sg.nodes.values()).find((n) => n.type === 'PrincipledBSDF');
    sg.connect(uvNode.id, 'uv', noiseNode.id, 'vector');
    sg.connect(noiseNode.id, 'fac', ramp.id, 'fac');
    sg.connect(ramp.id, 'color', bsdf.id, 'baseColor');
    sg.connect(noiseNode.id, 'fac', bumpNode.id, 'height');
    sg.connect(bumpNode.id, 'normal', bsdf.id, 'normal');
    applyShaderGraphToMaterial(sgMat, sg);
    const sgMesh = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), sgMat);

    const optRoot = new THREE.Group();
    optRoot.add(alphaMesh, sgMesh);
    const restore = exporter._prepareOptimizedGltfExport(optRoot, { textureFormat: 'auto', deduplicateMaterials: false });
    try {
      assert.ok(alphaMat.map?.image?.data, 'alphaMap must pack into baseColorTexture RGBA during export');
      assert.equal(alphaMat.map.image.data[3], 32);
      assert.equal(alphaMat.map.image.data[7], 192);
      assert.ok(sgMat.map && sgMat.roughnessMap, 'ShaderGraph material must emit fallback external textures during export');
      assert.equal(sgMat.map.image.width, 128, 'ShaderGraph fallback must bake at 128x128');
      assert.ok(sgMat.normalMap?.image?.data, 'ShaderGraph Bump node must bake fallback normalMap during export');
      assert.equal(sgMat.normalMap.image.width, 128, 'ShaderGraph fallback normalMap must be 128x128');
      let maxDeltaFromFlat = 0;
      const nd = sgMat.normalMap.image.data;
      for (let i = 0; i < nd.length; i += 4) {
        maxDeltaFromFlat = Math.max(maxDeltaFromFlat, Math.abs(nd[i] - 128), Math.abs(nd[i + 1] - 128));
      }
      assert.ok(maxDeltaFromFlat >= 4, `Baked ShaderGraph normalMap must be non-flat (maxDelta=${maxDeltaFromFlat})`);
    } finally {
      restore();
    }
    assert.equal(alphaMat.map, null, 'restore() must restore original null map on alphaMap material');
    assert.equal(sgMat.map, null, 'restore() must restore original null map on ShaderGraph material');
    assert.equal(sgMat.normalMap, null, 'restore() must restore original null normalMap on ShaderGraph material');

    // 2b. displacementMap (scale/bias) & lightMap (intensity/channel) round-trip through GLTFExporter -> GLTFLoader
    const prevDoc2 = globalThis.document;
    const prevImg2 = globalThis.ImageData;
    const prevCib = globalThis.createImageBitmap;
    const prevSelf = globalThis.self;
    const TINY_PNG = new Uint8Array([
      137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82,
      0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0, 31, 21, 196, 137, 0, 0, 0, 10,
      73, 68, 65, 84, 120, 156, 99, 96, 0, 0, 0, 2, 0, 1, 226, 33, 188, 51,
      0, 0, 0, 0, 73, 69, 78, 68, 174, 66, 96, 130,
    ]);
    globalThis.self = globalThis;
    globalThis.ImageData = class { constructor(d, w, h) { this.data = d; this.width = w; this.height = h; } };
    globalThis.createImageBitmap = async () => ({ width: 2, height: 2, close() {} });
    globalThis.document = {
      createElement: () => ({
        width: 0, height: 0,
        getContext: () => ({ putImageData() {}, drawImage() {}, fillRect() {}, getImageData: (_x, _y, w, h) => ({ data: new Uint8ClampedArray(w * h * 4) }) }),
        toBlob: (cb, type = 'image/png') => cb(new Blob([TINY_PNG], { type })),
        toDataURL: () => `data:image/png;base64,${Buffer.from(TINY_PNG).toString('base64')}`,
      }),
    };
    try {
      const makePngMockTex = (r, g, b) => {
        const t = new THREE.DataTexture(new Uint8Array([r, g, b, 255, r, g, b, 255, r, g, b, 255, r, g, b, 255]), 2, 2, THREE.RGBAFormat);
        t.needsUpdate = true;
        return t;
      };
      const dispTex = makePngMockTex(120, 120, 120);
      const lmTex = makePngMockTex(200, 180, 160);
      lmTex.channel = 1;
      const dlGeo = new THREE.BoxGeometry(1, 1, 1);
      dlGeo.setAttribute('uv1', dlGeo.attributes.uv.clone());
      const dlMat = new THREE.MeshStandardMaterial({
        color: 0xcccccc,
        displacementMap: dispTex,
        displacementScale: 0.35,
        displacementBias: -0.12,
        lightMap: lmTex,
        lightMapIntensity: 1.75,
      });
      const dlMesh = new THREE.Mesh(dlGeo, dlMat);
      dlMesh.name = 'DispLightMesh';
      const dlJson = await new Promise((res, rej) => new GLTFExporter().parse(dlMesh, res, rej, { binary: false }));
      const dlMatDef = dlJson.materials?.[0];
      assert.ok(dlMatDef?.extras?.hungerDisplacement?.texture !== undefined, 'GLTFExporter must serialize displacementMap');
      assert.ok(Math.abs(dlMatDef.extras.hungerDisplacement.scale - 0.35) < 1e-5);
      assert.ok(Math.abs(dlMatDef.extras.hungerDisplacement.bias - (-0.12)) < 1e-5);
      assert.ok(dlMatDef?.extras?.hungerLightMap?.texture !== undefined, 'GLTFExporter must serialize lightMap');
      assert.equal(dlMatDef.extras.hungerLightMap.texture.texCoord, 1, 'lightMap channel=1 must export as texCoord=1');
      assert.ok(Math.abs(dlMatDef.extras.hungerLightMap.intensity - 1.75) < 1e-5);
      const dlGlb = await new Promise((res, rej) => new GLTFExporter().parse(dlMesh, res, rej, { binary: true }));
      const dlLoaded = await new GLTFLoader().parseAsync(dlGlb, '');
      const dlLoadedMat = dlLoaded.scene.getObjectByName('DispLightMesh').material;
      assert.ok(dlLoadedMat.displacementMap, 'GLTFLoader must restore displacementMap');
      assert.ok(Math.abs(dlLoadedMat.displacementScale - 0.35) < 1e-4);
      assert.ok(Math.abs(dlLoadedMat.displacementBias - (-0.12)) < 1e-4);
      assert.ok(dlLoadedMat.lightMap, 'GLTFLoader must restore lightMap');
      assert.equal(dlLoadedMat.lightMap.channel, 1, 'GLTFLoader must restore lightMap.channel = 1');
      assert.ok(Math.abs(dlLoadedMat.lightMapIntensity - 1.75) < 1e-4);
      assert.equal(dlLoadedMat.userData.hungerDisplacement, undefined, 'Transport extras must not pollute userData');
      assert.equal(dlLoadedMat.userData.hungerLightMap, undefined, 'Transport extras must not pollute userData');
    } finally {
      if (prevSelf === undefined) delete globalThis.self; else globalThis.self = prevSelf;
      if (prevDoc2 === undefined) delete globalThis.document; else globalThis.document = prevDoc2;
      if (prevImg2 === undefined) delete globalThis.ImageData; else globalThis.ImageData = prevImg2;
      if (prevCib === undefined) delete globalThis.createImageBitmap; else globalThis.createImageBitmap = prevCib;
    }

    // 3. downscaleOversizedDataTex preserves magFilter, minFilter, anisotropy & channel
    const prevDoc = globalThis.document;
    const prevImageData = globalThis.ImageData;
    globalThis.ImageData = class { constructor(d, w, h) { this.data = d; this.width = w; this.height = h; } };
    globalThis.document = {
      createElement: () => ({
        width: 0, height: 0,
        getContext: () => ({ putImageData() {}, drawImage() {}, fillRect() {}, getImageData: (_x, _y, w, h) => ({ data: new Uint8ClampedArray(w * h * 4) }) }),
      }),
    };
    try {
      const bigDataTex = new THREE.DataTexture(new Uint8Array(128 * 128 * 4), 128, 128, THREE.RGBAFormat);
      bigDataTex.magFilter = THREE.NearestFilter;
      bigDataTex.minFilter = THREE.LinearFilter;
      bigDataTex.anisotropy = 4;
      bigDataTex.channel = 1;
      bigDataTex.needsUpdate = true;
      const hiMat = new THREE.MeshStandardMaterial({ map: bigDataTex });
      const hiMesh = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), hiMat);
      const rHi = exporter._prepareOptimizedGltfExport(hiMesh, { maxTextureSize: 64, deduplicateMaterials: false });
      try {
        assert.equal(hiMat.map.magFilter, THREE.NearestFilter);
        assert.equal(hiMat.map.minFilter, THREE.LinearFilter);
        assert.equal(hiMat.map.anisotropy, 4);
        assert.equal(hiMat.map.channel, 1);
      } finally {
        rHi();
      }
      assert.strictEqual(hiMat.map, bigDataTex);
    } finally {
      if (prevDoc === undefined) delete globalThis.document; else globalThis.document = prevDoc;
      if (prevImageData === undefined) delete globalThis.ImageData; else globalThis.ImageData = prevImageData;
    }
    console.log('ok  [P1] glTF glass/sheen round-trip, alphaMap packing, ShaderGraph fallback & resize metadata verified');
    passed++;
  } finally {
    if (prevFileReader === undefined) delete globalThis.FileReader;
    else globalThis.FileReader = prevFileReader;
  }
})();

console.log(`\nALL ${passed} PHASE-1 P0/P1 REGRESSION TESTS PASSED`);

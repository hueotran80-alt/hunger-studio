/**
 * Unit & integration tests for Milestone M3: VRM 0.x/1.0 Adapter,
 * MocapRetargeter VRM mapping, Timeline/Engine runtime update, and GLB/BVH export baking.
 * Run: node --import ./tests/three-resolve-hooks.mjs tests/test_vrm_adapter.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { VRMUtils, VRMLoaderPlugin } from '@pixiv/three-vrm';
import {
  registerVRMLoader,
  setupLoadedVRM,
  extractVRMHumanoidRig,
  applyFaceWeightsToVRM,
  updateVRMRuntime,
  collectVRMRoots,
  prepareVRMExportMaterials,
  bakeVRMNormalizedToRawTrack,
} from '../js/animation/vrm-adapter.js';
import { MocapRetargeter } from '../js/animation/mocap-retargeter.js';
import { initMocapKernel } from '../js/animation/mocap-kernel-bridge.js';
import { buildMocapFrames } from '../js/animation/mocap-math.js';
import { TimelineEngine } from '../js/animation/timeline-engine.js';
import { StudioExporter } from '../js/exporters/export-import.js';

if (typeof globalThis.FileReader === 'undefined') {
  globalThis.FileReader = class FileReaderShim {
    readAsArrayBuffer(blob) {
      blob.arrayBuffer().then(
        (buf) => { this.result = buf; this.onloadend?.(); },
        (err) => { this.onerror?.(err); }
      );
    }
    readAsDataURL(blob) {
      blob.arrayBuffer().then((buf) => {
        const b64 = Buffer.from(new Uint8Array(buf)).toString('base64');
        this.result = `data:${blob.type || 'application/octet-stream'};base64,${b64}`;
        this.onloadend?.();
      });
    }
  };
}

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FIXTURE_PATH = path.join(ROOT, 'tests', 'fixtures', 'vrm1_synthetic.vrm');

let passed = 0;
async function test(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`ok   ${name}`);
  } catch (err) {
    console.error(`FAIL ${name}\n${err?.stack || err}`);
    process.exitCode = 1;
  }
}

async function loadSyntheticVRM() {
  const bytes = fs.readFileSync(FIXTURE_PATH);
  const ab = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
  const loader = new GLTFLoader();
  const firstReg = registerVRMLoader(loader);
  const secondReg = registerVRMLoader(loader);
  assert.equal(firstReg, true);
  assert.equal(secondReg, false, 'registerVRMLoader must be idempotent');
  const gltf = await new Promise((resolve, reject) => loader.parse(ab, '', resolve, reject));
  const vrm = setupLoadedVRM(gltf);
  return { gltf, vrm };
}

await test('Single THREE instance and VRM 1.0 fixture load + VRM 0.x rotateVRM0', async () => {
  assert.equal(typeof VRMLoaderPlugin, 'function');
  assert.equal(typeof VRMUtils.rotateVRM0, 'function');
  const { vrm } = await loadSyntheticVRM();
  assert.ok(vrm, 'setupLoadedVRM must return VRM instance');
  assert.ok(vrm.scene instanceof THREE.Object3D, 'vrm.scene must use single THREE.Object3D');
  assert.equal(vrm.scene.userData.isVRM, true);
  assert.equal(vrm.scene.userData.vrmVersion, '1');
  assert.equal(Math.abs(vrm.scene.rotation.y), 0, 'VRM 1.0 must not rotate 180 deg');

  const rawHips = vrm.humanoid.getRawBoneNode('hips');
  assert.ok(rawHips instanceof THREE.Bone, 'raw bone must use single THREE.Bone');

  // VRM 0.x rotateVRM0 check
  let resetCalled = false;
  const mockVrm0 = {
    meta: { metaVersion: '0' },
    scene: new THREE.Group(),
    springBoneManager: { reset() { resetCalled = true; } },
  };
  setupLoadedVRM({ userData: { vrm: mockVrm0 } });
  assert.ok(Math.abs(mockVrm0.scene.rotation.y - Math.PI) < 1e-6, 'VRM 0.x must rotate 180 deg');
  assert.equal(mockVrm0.scene.userData.vrmVersion, '0');
  assert.equal(resetCalled, true);
});

await test('extractVRMHumanoidRig maps 22 core bones + jaw via normalized nodes', async () => {
  const { vrm } = await loadSyntheticVRM();
  const rig = extractVRMHumanoidRig(vrm);
  const expectedKeys = [
    'hips', 'spine', 'spine1', 'spine2', 'neck', 'head',
    'leftShoulder', 'leftArm', 'leftForearm', 'leftHand',
    'rightShoulder', 'rightArm', 'rightForearm', 'rightHand',
    'leftUpLeg', 'leftLeg', 'leftFoot', 'leftToeBase',
    'rightUpLeg', 'rightLeg', 'rightFoot', 'rightToeBase',
  ];
  for (const k of expectedKeys) {
    assert.ok(rig.bones[k], `Missing core bone ${k}`);
    assert.equal(rig.bones[k].userData.isVRMNormalizedBone, true, `${k} must be tagged normalized`);
    assert.ok(rig.normalizedToRaw.has(rig.bones[k]), `${k} must map normalized->raw`);
  }
  assert.ok(rig.extBoneMap.jaw, 'jaw bone should be mapped');
});

await test('applyFaceWeightsToVRM drives proprietary Fcl_* morphs via VRMExpressionManager', async () => {
  const { vrm } = await loadSyntheticVRM();
  const bodyMesh = vrm.scene.getObjectByName('BodyMesh');
  assert.ok(bodyMesh && bodyMesh.morphTargetInfluences, 'BodyMesh morph targets must exist');
  const count = applyFaceWeightsToVRM(vrm, {
    jawOpen: 0.85,
    eyeBlinkLeft: 0.7,
    mouthSmileLeft: 0.6,
    mouthSmileRight: 0.8,
    browInnerUp: 0.5,
    eyeWideLeft: 0.6,
    eyeWideRight: 0.6,
  });
  assert.ok(count >= 3, 'At least 3 VRM preset expressions should update');
  assert.ok(Math.abs(vrm.expressionManager.getValue('aa') - 0.85) < 1e-4);
  assert.ok(Math.abs(vrm.expressionManager.getValue('blinkLeft') - 0.7) < 1e-4);
  assert.ok(Math.abs(vrm.expressionManager.getValue('happy') - 0.7) < 1e-4);
  const aaIdx = bodyMesh.morphTargetDictionary.Fcl_MTH_A;
  assert.ok(bodyMesh.morphTargetInfluences[aaIdx] > 0.5, 'Fcl_MTH_A morph target influence must update');
});

await test('updateVRMRuntime + TimelineEngine SpringBone reset/advance & double-step guard', async () => {
  const { vrm } = await loadSyntheticVRM();
  const normArm = vrm.humanoid.getNormalizedBoneNode('leftUpperArm');
  const rawArm = vrm.humanoid.getRawBoneNode('leftUpperArm');
  const rawBefore = rawArm.quaternion.clone();
  normArm.quaternion.setFromAxisAngle(new THREE.Vector3(0, 0, 1), 0.5);

  const ok = updateVRMRuntime(vrm.scene, 1 / 30, { resetSpring: true });
  assert.equal(ok, true);
  assert.ok(rawArm.quaternion.angleTo(rawBefore) > 0.2, 'vrm.update must propagate normalized->raw bone');

  const hairRoot = vrm.scene.getObjectByName('Hair_Root');
  assert.ok(hairRoot && Number.isFinite(hairRoot.quaternion.x));

  // Spy on springBoneManager.reset() during TimelineEngine sequential seek vs jump vs loop
  let springResets = 0;
  const origReset = vrm.springBoneManager.reset.bind(vrm.springBoneManager);
  vrm.springBoneManager.reset = () => { springResets += 1; origReset(); };

  const parentGroup = new THREE.Group();
  parentGroup.add(vrm.scene);
  const fakeEngine = { _vrmUpdatedThisTick: new Set(), markShadowDirty() {}, requestRender() {} };
  const tl = new TimelineEngine({ engine: fakeEngine, fps: 30, startFrame: 1, endFrame: 10 });
  const clip = new THREE.AnimationClip('Test', 0.3, [
    new THREE.QuaternionKeyframeTrack(`${normArm.name}.quaternion`, [0, 0.3], [0, 0, 0, 1, 0, 0, 0.3827, 0.9239]),
  ]);
  tl.attachClip(vrm.scene, clip, { syncRange: false });
  assert.equal(springResets, 1, 'initial seek on attachClip resets spring');
  assert.equal(fakeEngine._vrmUpdatedThisTick.has(vrm), true, 'engine._vrmUpdatedThisTick tracks VRM');

  tl.seekToFrame(2);
  tl.seekToFrame(3);
  assert.equal(springResets, 1, 'sequential forward steps must NOT reset SpringBone');

  tl.seekToFrame(8);
  assert.equal(springResets, 2, 'large forward jump (>2 frames) must reset SpringBone');
  tl.seekToFrame(4);
  assert.equal(springResets, 3, 'backward seek must reset SpringBone');

  tl.loop = true;
  tl.isPlaying = true;
  tl.currentFrame = 9.5;
  tl.update(0.05); // wraps past endFrame=10
  assert.equal(springResets, 4, 'loop wrap in update() must reset SpringBone');
});

await test('prepareVRMExportMaterials + collectVRMRoots + WASM retarget + bake + GLB & BVH export', async () => {
  await initMocapKernel();
  const { vrm } = await loadSyntheticVRM();
  const wrapper = new THREE.Group();
  wrapper.name = 'Scene_Collection';
  wrapper.add(vrm.scene);

  const roots = collectVRMRoots(wrapper);
  assert.equal(roots.length, 1);
  assert.equal(roots[0].vrm, vrm);

  const bodyMesh = vrm.scene.getObjectByName('BodyMesh');
  assert.equal(bodyMesh.material.isMToonMaterial, true);
  const nonVrmShader = new THREE.ShaderMaterial({ name: 'CustomNonVRMShader' });
  const nonVrmMesh = new THREE.Mesh(new THREE.BoxGeometry(0.1, 0.1, 0.1), nonVrmShader);
  nonVrmMesh.name = 'CustomShaderSibling';
  wrapper.add(nonVrmMesh);

  const restoreMats = prepareVRMExportMaterials(wrapper);
  assert.equal(bodyMesh.material.isMeshStandardMaterial, true, 'MToon must convert to MeshStandardMaterial for export');
  assert.equal(nonVrmMesh.material, nonVrmShader, 'Non-VRM custom ShaderMaterial must remain untouched during export');
  restoreMats();
  assert.equal(bodyMesh.material.isMToonMaterial, true, 'restore() must restore MToonMaterial');
  assert.equal(nonVrmMesh.material, nonVrmShader, 'Non-VRM custom ShaderMaterial must remain untouched after restore');
  wrapper.remove(nonVrmMesh);
  nonVrmMesh.geometry.dispose();
  nonVrmShader.dispose();

  // Build synthetic 15-frame mocap + faceFrames
  const nFrames = 15;
  const series = [];
  const faceFrames = [];
  for (let i = 0; i < nFrames; i += 1) {
    const t = i / (nFrames - 1);
    const armLift = Math.sin(t * Math.PI) * 0.15;
    series.push({
      nose: [0, 1.55, 0.08],
      leftShoulder: [0.18, 1.40, 0], rightShoulder: [-0.18, 1.40, 0],
      leftElbow: [0.38, 1.38 + armLift, 0.04], rightElbow: [-0.38, 1.38 + armLift, 0.04],
      leftWrist: [0.58, 1.36 + armLift * 1.5, 0.08], rightWrist: [-0.58, 1.36 + armLift * 1.5, 0.08],
      leftHip: [0.10, 0.95, 0], rightHip: [-0.10, 0.95, 0],
      leftKnee: [0.10, 0.53, 0.03], rightKnee: [-0.10, 0.53, 0.03],
      leftAnkle: [0.10, 0.12, 0], rightAnkle: [-0.10, 0.12, 0],
      leftHeel: [0.10, 0.06, -0.05], rightHeel: [-0.10, 0.06, -0.05],
      leftFootIndex: [0.10, 0.04, 0.10], rightFootIndex: [-0.10, 0.04, 0.10],
    });
    faceFrames.push({
      confidence: 0.95,
      blendshapes: { jawOpen: 0.2 + 0.6 * t, eyeBlinkLeft: t > 0.5 ? 0.9 : 0.1, mouthSmileLeft: 0.5, mouthSmileRight: 0.5 },
    });
  }
  const mocapFrames = buildMocapFrames(series, { fps: 30 });
  const retargeter = new MocapRetargeter(null, null, null);
  const diag = retargeter.diagnoseRig(vrm.scene);
  assert.equal(diag.standard, 'VRM 1.0');
  assert.equal(diag.needsAutoRig, false);

  const res = retargeter.retarget(vrm.scene, { mocapFrames, faceFrames, fps: 30 });
  assert.equal(res.success, true, `retarget failed: ${res.error}`);
  assert.equal(res.engine, 'rust-wasm');
  assert.ok(retargeter.currentClip.tracks.some((tr) => tr.name.includes('Normalized_')));
  assert.ok(retargeter.currentClip.tracks.some((tr) => tr.name.includes('morphTargetInfluences[Fcl_MTH_A]')));

  // Bake normalized -> raw track directly and check hemisphere continuity + exact end-pose (times[last] === clip.duration)
  const normUpperArm = vrm.humanoid.getNormalizedBoneNode('leftUpperArm');
  const rawUpperArm = vrm.humanoid.getRawBoneNode('leftUpperArm');
  const qEnd90 = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 0, 1), Math.PI / 2);
  const endPoseClip = new THREE.AnimationClip('EndPoseExact', 0.5, [
    new THREE.QuaternionKeyframeTrack(`${normUpperArm.name}.quaternion`, [0, 0.5], [0, 0, 0, 1, qEnd90.x, qEnd90.y, qEnd90.z, qEnd90.w]),
  ]);
  const bakedEnd = bakeVRMNormalizedToRawTrack(vrm, endPoseClip);
  const endTrack = bakedEnd.tracks.find((tr) => tr.name === `${rawUpperArm.name}.quaternion`);
  assert.ok(endTrack, 'Baked end-pose track must exist');
  const q0 = new THREE.Quaternion().fromArray(endTrack.values, 0);
  const qLast = new THREE.Quaternion().fromArray(endTrack.values, endTrack.values.length - 4);
  assert.ok(q0.angleTo(qLast) > 1.2, `Final keyframe at times[last]===clip.duration must NOT snap back to frame 0 (angle=${q0.angleTo(qLast)})`);

  const baked = bakeVRMNormalizedToRawTrack(vrm, retargeter.currentClip);
  assert.ok(baked.tracks.some((tr) => tr.name === 'J_Bip_C_Hips.quaternion'));
  assert.ok(baked.tracks.some((tr) => tr.name === 'J_Bip_L_UpperArm.quaternion'));
  assert.ok(!baked.tracks.some((tr) => tr.name.includes('Normalized_')), 'Baked clip must not target Normalized_ nodes');
  const armTrack = baked.tracks.find((tr) => tr.name === 'J_Bip_L_UpperArm.quaternion');
  for (let i = 4; i < armTrack.values.length; i += 4) {
    const dot =
      armTrack.values[i - 4] * armTrack.values[i] +
      armTrack.values[i - 3] * armTrack.values[i + 1] +
      armTrack.values[i - 2] * armTrack.values[i + 2] +
      armTrack.values[i - 1] * armTrack.values[i + 3];
    assert.ok(dot >= -1e-6, `Hemisphere discontinuity at sample ${i / 4}: dot=${dot}`);
  }

  // Export GLB from parent wrapper (descendant VRM root)
  const exporter = new StudioExporter({ scene: wrapper });
  const glbRes = await exporter.exportGLTF(wrapper, { binary: true, download: false, quiet: true, animations: [retargeter.currentClip] });
  assert.ok(glbRes?.buffer && glbRes.buffer.byteLength > 2000, 'GLB buffer must be non-empty');
  assert.equal(bodyMesh.material.isMToonMaterial, true, 'GLB export must restore MToonMaterial');

  const reLoader = new GLTFLoader();
  const reGltf = await new Promise((resolve, reject) => reLoader.parse(glbRes.buffer, '', resolve, reject));
  assert.ok(reGltf.animations?.length >= 1, 'Re-imported GLB must preserve baked AnimationClip');
  assert.ok(reGltf.animations[0].tracks.some((tr) => tr.name.includes('J_Bip_C_Hips')), 'GLB tracks must bind raw skeleton');

  // Export BVH
  const bvhRes = retargeter.exportBVH(vrm.scene);
  assert.ok(bvhRes?.bvh && bvhRes.bvh.includes('HIERARCHY') && bvhRes.bvh.includes('MOTION'));
  assert.ok(bvhRes.frameCount === nFrames);
});

console.log(`Passed ${passed} VRM adapter tests.`);

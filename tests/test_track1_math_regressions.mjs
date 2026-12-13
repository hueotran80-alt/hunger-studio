/**
 * Track 1 Math & Algorithm Regression Suite (`AUD-ALG-07`, `08`, `09`, `16`, `17`, `18`).
 * Run:
 *   node --import ./tests/three-resolve-hooks.mjs tests/test_track1_math_regressions.mjs
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { RigSystem } from '../js/animation/rig-system.js';
import { computeLaplacianBoneHeatWeights, validateSkinWeights } from '../js/animation/bone-heat.js';
import { evaluateDriverExpression, evaluateNLATracks } from '../js/animation/nla-drivers.js';
import { evaluateFCurve } from '../js/core/fcurve-math.js';
import { SimulationManager } from '../js/simulation/simulation-manager.js';
import { SceneManager } from '../js/core/scene-manager.js';
import { TimelineEngine } from '../js/animation/timeline-engine.js';
import {
  initMocapKernel,
  isMocapKernelReady,
  processJointsWasm,
  applyFootLockWasm,
  retargetHumanoidWasm,
} from '../js/animation/mocap-kernel-bridge.js';
import { MocapRetargeter } from '../js/animation/mocap-retargeter.js';
import { applyTwistDistribution } from '../js/animation/hand-solver.js';
import { StudioExporter } from '../js/exporters/export-import.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
if (typeof globalThis.FileReader === 'undefined') {
  globalThis.FileReader = class {
    readAsArrayBuffer(blob) {
      blob.arrayBuffer().then((b) => { this.result = b; this.onloadend?.(); }, (e) => this.onerror?.(e));
    }
  };
}

let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`  PASS  ${name}`);
  } catch (err) {
    failed += 1;
    console.error(`  FAIL  ${name}\n   `, err?.stack || err);
  }
}

await test('AUD-ALG-17 (rig-system): mirrorWeightsX O(N) spatial hash handles 50k vertices < 80ms accurately', () => {
  const scene = new THREE.Scene();
  const rigSystem = new RigSystem({ scene, THREE });

  const hips = new THREE.Bone(); hips.name = 'Hips';
  const leftArm = new THREE.Bone(); leftArm.name = 'LeftArm'; leftArm.position.set(0.3, 1.4, 0);
  const rightArm = new THREE.Bone(); rightArm.name = 'RightArm'; rightArm.position.set(-0.3, 1.4, 0);
  hips.add(leftArm, rightArm);
  const skeleton = new THREE.Skeleton([hips, leftArm, rightArm]);

  // 25,000 +X vertices and 25,000 exact mirrored -X vertices = 50,000 vertices
  const half = 25000;
  const vertCount = half * 2;
  const positions = new Float32Array(vertCount * 3);
  const skinIndices = new Uint16Array(vertCount * 4);
  const skinWeights = new Float32Array(vertCount * 4);

  for (let i = 0; i < half; i++) {
    const x = 0.05 + ((i % 100) * 0.01);
    const y = Math.floor(i / 100) * 0.01;
    const z = ((i * 7) % 50) * 0.01 - 0.25;
    positions[i * 3] = x;
    positions[i * 3 + 1] = y;
    positions[i * 3 + 2] = z;
    skinIndices[i * 4] = 1; // LeftArm
    skinWeights[i * 4] = 1.0;

    const j = half + i;
    positions[j * 3] = -x;
    positions[j * 3 + 1] = y;
    positions[j * 3 + 2] = z;
    skinIndices[j * 4] = 0; // Unmirrored Hips initially
    skinWeights[j * 4] = 1.0;
  }

  const geom = new THREE.BufferGeometry();
  geom.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geom.setAttribute('skinIndex', new THREE.BufferAttribute(skinIndices, 4));
  geom.setAttribute('skinWeight', new THREE.BufferAttribute(skinWeights, 4));
  const mesh = new THREE.SkinnedMesh(geom, new THREE.MeshStandardMaterial());
  mesh.bind(skeleton);

  const t0 = performance.now();
  const res = rigSystem.mirrorWeightsX(mesh, 'left', 0.02, false);
  const elapsed = performance.now() - t0;

  assert.equal(res.mirroredVertices, half, `Expected all ${half} mirrored vertices, got ${res.mirroredVertices}`);
  assert.ok(elapsed < 80, `mirrorWeightsX 50k took ${elapsed.toFixed(1)}ms (expected < 80ms)`);
  for (let i = half; i < vertCount; i += 499) {
    assert.equal(geom.attributes.skinIndex.getX(i), 2, `Vertex ${i} did not mirror LeftArm -> RightArm`);
    assert.ok(Math.abs(geom.attributes.skinWeight.getX(i) - 1.0) < 1e-5);
  }
});

await test('AUD-ALG-17 (rig-system): solveTwoBoneIK handles intermediate twist/roll bones without parent assumption', () => {
  const scene = new THREE.Scene();
  const rigSystem = new RigSystem({ scene, THREE });

  const root = new THREE.Group();
  const upper = new THREE.Bone(); upper.name = 'LeftArm'; upper.position.set(0, 2, 0);
  const upperTwist = new THREE.Bone(); upperTwist.name = 'LeftArmTwist'; upperTwist.position.set(0, -0.5, 0);
  upperTwist.rotation.y = Math.PI / 2; // 90 deg roll on intermediate helper!
  const mid = new THREE.Bone(); mid.name = 'LeftForeArm'; mid.position.set(0, -0.5, 0);
  const midTwist = new THREE.Bone(); midTwist.name = 'LeftForeArmTwist'; midTwist.position.set(0, -0.5, 0);
  midTwist.rotation.y = -Math.PI * 0.4; // -72 deg roll on intermediate forearm helper!
  const end = new THREE.Bone(); end.name = 'LeftHand'; end.position.set(0, -0.5, 0);

  root.add(upper);
  upper.add(upperTwist);
  upperTwist.add(mid);
  mid.add(midTwist);
  midTwist.add(end);
  scene.add(root);
  root.updateMatrixWorld(true);

  const targetPos = new THREE.Vector3(0.4, 1.1, 0.8);
  const polePos = new THREE.Vector3(0.2, 1.5, 2.0);
  const targetEndQuat = new THREE.Quaternion().setFromEuler(new THREE.Euler(0.3, -0.5, 0.2));

  const ok = rigSystem.solveTwoBoneIK(upper, mid, end, targetPos, polePos, true, targetEndQuat);
  assert.equal(ok, true);

  root.updateMatrixWorld(true);
  const endWorldPos = new THREE.Vector3().setFromMatrixPosition(end.matrixWorld);
  const midWorldPos = new THREE.Vector3().setFromMatrixPosition(mid.matrixWorld);
  const upperWorldPos = new THREE.Vector3().setFromMatrixPosition(upper.matrixWorld);

  assert.ok(endWorldPos.distanceTo(targetPos) < 1e-3, `End bone missed target: dist=${endWorldPos.distanceTo(targetPos)}`);

  // Verify mid bone sits in the (upper -> target, pole) bend plane
  const at = targetPos.clone().sub(upperWorldPos).normalize();
  const ap = polePos.clone().sub(upperWorldPos).normalize();
  const planeNormal = new THREE.Vector3().crossVectors(at, ap).normalize();
  const bendPlaneDist = Math.abs(midWorldPos.clone().sub(upperWorldPos).dot(planeNormal));
  assert.ok(bendPlaneDist < 1e-3, `Mid bone drifted out of bend plane by ${bendPlaneDist}`);

  // Verify end bone matched targetEndQuat even with midTwist parent
  const endWorldQuat = end.getWorldQuaternion(new THREE.Quaternion());
  assert.ok(endWorldQuat.angleTo(targetEndQuat) < 1e-3, `End bone orientation mismatch: angle=${endWorldQuat.angleTo(targetEndQuat)}`);
});

await test('AUD-ALG-17 (bone-heat): MeshBVH { indirect: true } removes 65k tri cap and preserves geom.index', () => {
  // Build two separated high-res spheres totaling > 65,500 triangles (2 * 64 * 128 * 2 ≈ 32k? 2 * 130 * 130 * 2 = 67,600 tris!)
  const gL = new THREE.SphereGeometry(0.22, 130, 130);
  gL.translate(0.35, 0, 0);
  const gR = new THREE.SphereGeometry(0.22, 130, 130);
  gR.translate(-0.35, 0, 0);

  const pL = gL.attributes.position.array;
  const pR = gR.attributes.position.array;
  const nL = gL.attributes.normal.array;
  const nR = gR.attributes.normal.array;
  const iL = gL.index.array;
  const iR = gR.index.array;
  const vL = gL.attributes.position.count;

  const pos = new Float32Array(pL.length + pR.length);
  pos.set(pL, 0); pos.set(pR, pL.length);
  const norm = new Float32Array(nL.length + nR.length);
  norm.set(nL, 0); norm.set(nR, nL.length);
  const idx = new Uint32Array(iL.length + iR.length);
  idx.set(iL, 0);
  for (let k = 0; k < iR.length; k++) idx[iL.length + k] = iR[k] + vL;

  const geom = new THREE.BufferGeometry();
  geom.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  geom.setAttribute('normal', new THREE.BufferAttribute(norm, 3));
  geom.setIndex(new THREE.BufferAttribute(idx, 1));
  const triCount = geom.index.count / 3;
  assert.ok(triCount > 65000, `Test mesh must exceed old 65k cap (got ${triCount} tris)`);

  const idxCopy = new Uint32Array(idx);
  const res = computeLaplacianBoneHeatWeights(geom, [
    { index: 0, startLocal: new THREE.Vector3(0.35, -0.15, 0), endLocal: new THREE.Vector3(0.35, 0.15, 0), side: 'left' },
    { index: 1, startLocal: new THREE.Vector3(-0.35, -0.15, 0), endLocal: new THREE.Vector3(-0.35, 0.15, 0), side: 'right' },
  ]);
  assert.ok(res && res.skinWeights.length === (pos.length / 3) * 4);

  // Confirm geom.index was NOT mutated in-place by MeshBVH({ indirect: true })
  for (let k = 0; k < idx.length; k += 173) {
    assert.equal(geom.index.array[k], idxCopy[k], `geom.index mutated at ${k}`);
  }

  geom.setAttribute('skinIndex', new THREE.BufferAttribute(res.skinIndices, 4));
  geom.setAttribute('skinWeight', new THREE.BufferAttribute(res.skinWeights, 4));
  const check = validateSkinWeights(geom, 2);
  assert.equal(check.valid, true, `Invalid skin weights on >65k tri mesh: ${JSON.stringify(check)}`);
});

await test('AUD-ALG-17 (nla-drivers): ^ NaN guard & quaternion SLERP blending for object + bone tracks', () => {
  const drvVal = evaluateDriverExpression('(-2) ^ 0.5 + (-9) ^ 0.25 + 2 ^ 3', {});
  assert.equal(drvVal, 8, `Expected finite 8 (with negative fractional ^ guarded to 0), got ${drvVal}`);

  const qA = new THREE.Quaternion().setFromEuler(new THREE.Euler(0, THREE.MathUtils.degToRad(170), 0));
  const qB = new THREE.Quaternion().setFromEuler(new THREE.Euler(0, THREE.MathUtils.degToRad(-170), 0));
  // Negate qB to force antipodal hemisphere crossing
  qB.set(-qB.x, -qB.y, -qB.z, -qB.w);

  const actBase = {
    id: 'act_base',
    name: 'BaseRot',
    keyframes: [
      { frame: 0, interpolation: 'linear', quaternion: { x: qA.x, y: qA.y, z: qA.z, w: qA.w } },
      { frame: 10, interpolation: 'linear', quaternion: { x: qB.x, y: qB.y, z: qB.z, w: qB.w } },
    ],
    boneTracks: [
      {
        boneName: 'Spine',
        rotationTrack: [
          { frame: 0, interpolation: 'linear', quaternion: { x: 0, y: 0, z: 0, w: 1 } },
          {
            frame: 10,
            interpolation: 'linear',
            quaternion: (() => {
              const q = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), Math.PI / 2);
              return { x: q.x, y: q.y, z: q.z, w: q.w };
            })(),
          },
        ],
        positionTrack: [],
      },
    ],
  };

  const actAdd = {
    id: 'act_add',
    name: 'AddYaw',
    keyframes: [],
    boneTracks: [
      {
        boneName: 'Spine',
        rotationTrack: [
          {
            frame: 0,
            interpolation: 'linear',
            quaternion: (() => {
              const q = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), Math.PI / 2);
              return { x: q.x, y: q.y, z: q.z, w: q.w };
            })(),
          },
          {
            frame: 10,
            interpolation: 'linear',
            quaternion: (() => {
              const q = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), Math.PI / 2);
              return { x: q.x, y: q.y, z: q.z, w: q.w };
            })(),
          },
        ],
        positionTrack: [],
      },
    ],
  };

  const lookup = (id) => (id === 'act_base' ? actBase : actAdd);
  const tracks = [
    { id: 't1', muted: false, solo: false, strips: [{ id: 's1', actionId: 'act_base', startFrame: 0, endFrame: 10, blendMode: 'replace', influence: 1.0 }] },
    { id: 't2', muted: false, solo: false, strips: [{ id: 's2', actionId: 'act_add', startFrame: 0, endFrame: 10, blendMode: 'add', influence: 0.5 }] },
  ];

  const pose = evaluateNLATracks(tracks, lookup, 5);
  assert.ok(pose?.rotation?.quaternion?.isQuaternion, 'NLA object rotation outputs THREE.Quaternion');
  assert.ok(Number.isFinite(pose.rotation.x) && Number.isFinite(pose.rotation.y) && Number.isFinite(pose.rotation.z));
  // Shortest arc between +170Y and -170Y at midpoint is +/-180Y (quat ~ (0, 1, 0, 0))
  const expectedObjQ = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), Math.PI);
  assert.ok(pose.rotation.quaternion.angleTo(expectedObjQ) < 1e-4, `NLA SLERP took long arc: angle=${pose.rotation.quaternion.angleTo(expectedObjQ)}`);

  // Gimbal-lock pitch=90X composed with additive 0.5 * 90Y = 45Y
  const spineRot = pose.bones.get('Spine')?.rotation;
  assert.ok(spineRot?.quaternion?.isQuaternion, 'NLA bone rotation outputs THREE.Quaternion');
  const expectedBoneQ = new THREE.Quaternion()
    .setFromAxisAngle(new THREE.Vector3(1, 0, 0), Math.PI / 4)
    .multiply(new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), Math.PI / 4));
  assert.ok(spineRot.quaternion.angleTo(expectedBoneQ) < 1e-4, `NLA bone add quaternion mismatch: ${spineRot.quaternion.angleTo(expectedBoneQ)}`);
});

await test('AUD-ALG-17 (fcurve-math): linear extrapolation uses chord slope for flat auto_clamped endpoints', () => {
  const pts = [
    { frame: 0, val: 1, interpolation: 'bezier', handleType: 'auto_clamped' },
    { frame: 10, val: 5, interpolation: 'bezier', handleType: 'auto_clamped' },
  ];
  assert.ok(Math.abs(evaluateFCurve(pts, -5, { extrapolation: 'linear' }) - (-1.0)) < 1e-5);
  assert.ok(Math.abs(evaluateFCurve(pts, 15, { extrapolation: 'linear' }) - 7.0) < 1e-5);
});

await test('AUD-ALG-09 & AUD-ALG-18 (simulation-manager): convexHull, kinematic bake, unwrap & tick drain', async () => {
  const scene = new THREE.Scene();
  const sm = new SceneManager(scene);
  const tl = new TimelineEngine({ sceneManager: sm, fps: 30, startFrame: 0, endFrame: 30 });
  const sim = await new SimulationManager({ sceneManager: sm, timelineEngine: tl }).init();
  sim.setGroundEnabled(true, 0);

  const offGeom = new THREE.BoxGeometry(1, 1, 1);
  offGeom.translate(0, 2, 0);
  const hullMesh = new THREE.Mesh(offGeom, new THREE.MeshStandardMaterial());
  sm.addObject(hullMesh, null, false, false);
  sim.setConfig(hullMesh, { collider: 'convex', body: 'dynamic' });
  assert.ok(Math.abs(sim.bodies.get(hullMesh).collider.translation().y) < 1e-4);

  sim.stepFrames(150);
  // Bottom of translated box settles on ground y=0 -> mesh.position.y ~ -1.5
  assert.ok(Math.abs(hullMesh.position.y - (-1.5)) < 0.15);
  let synced = 0;
  sim.on('sync', () => { synced += 1; });
  sim.stepFrames(2);
  sim.reset();
  assert.equal(synced, 2);
  sim.dispose();
});

function makeTrack1Humanoid() {
  const root = new THREE.Group();
  root.name = 'Track1Char';
  const joints = [
    ['Hips', null, [0, 0.95, 0]], ['Spine', 'Hips', [0, 0.14, 0]], ['Spine1', 'Spine', [0, 0.15, 0]],
    ['Spine2', 'Spine1', [0, 0.16, 0]], ['Neck', 'Spine2', [0, 0.13, 0]], ['Head', 'Neck', [0, 0.16, 0]],
    ['LeftShoulder', 'Spine2', [0.06, 0.10, 0]], ['LeftArm', 'LeftShoulder', [0.12, 0, 0]],
    ['LeftForearm', 'LeftArm', [0.24, 0, 0]], ['LeftHand', 'LeftForearm', [0.22, 0, 0]],
    ['RightShoulder', 'Spine2', [-0.06, 0.10, 0]], ['RightArm', 'RightShoulder', [-0.12, 0, 0]],
    ['RightForearm', 'RightArm', [-0.24, 0, 0]], ['RightHand', 'RightForearm', [-0.22, 0, 0]],
    ['LeftUpLeg', 'Hips', [0.10, -0.05, 0]], ['LeftLeg', 'LeftUpLeg', [0, -0.43, 0]], ['LeftFoot', 'LeftLeg', [0, -0.42, 0]],
    ['RightUpLeg', 'Hips', [-0.10, -0.05, 0]], ['RightLeg', 'RightUpLeg', [0, -0.43, 0]], ['RightFoot', 'RightLeg', [0, -0.42, 0]],
  ];
  const bones = new Map();
  for (const [n, p, [x, y, z]] of joints) {
    const b = new THREE.Bone(); b.name = n; b.position.set(x, y, z);
    (p ? bones.get(p) : root).add(b);
    bones.set(n, b);
  }
  root.updateMatrixWorld(true);
  MocapRetargeter.captureBindPose(root);
  return { root, bones };
}

function makeRawSeries(nFrames = 30, { withNaN = false } = {}) {
  const series = [];
  const hip2d = [];
  for (let i = 0; i < nFrames; i++) {
    const ph = (i / Math.max(1, nFrames - 1)) * Math.PI * 2;
    const arm = Math.sin(ph) * 0.14;
    const bad = withNaN && i === 3;
    series.push({
      nose: [0, bad ? Number.NaN : -0.58, 0.05],
      leftShoulder: [0.18, -0.45, 0], rightShoulder: [-0.18, -0.45, 0],
      leftElbow: [0.35, -0.25 - arm, 0.08], rightElbow: [-0.35, -0.25 + arm, 0.08],
      leftWrist: [0.46, -0.05 - arm * 1.3, bad ? Infinity : 0.14], rightWrist: [-0.46, -0.05 + arm * 1.3, 0.14],
      leftHandIndex: [0.50, 0.02 - arm * 1.3, 0.16], rightHandIndex: [-0.50, 0.02 + arm * 1.3, 0.16],
      leftHip: [0.10, 0.0, 0], rightHip: [-0.10, 0.0, 0],
      leftKnee: [0.10, 0.43, 0.08], rightKnee: [-0.10, 0.43, 0.08],
      leftAnkle: [0.10, 0.85, 0.0], rightAnkle: [-0.10, 0.82 - Math.max(0, Math.sin(ph)) * 0.1, 0.0],
      leftFoot: [0.10, 0.90, 0.14], rightFoot: [-0.10, 0.87 - Math.max(0, Math.sin(ph)) * 0.1, 0.14],
    });
    hip2d.push([0.5, 0.52, 0.22, 0.95]);
  }
  return { series, hip2d };
}

await test('AUD-ALG-07 (hand-solver + retargeter): swing-twist totals 100% ± 0.5° across 0/90/180° twistRestQ & syncs track', async () => {
  await initMocapKernel();
  assert.equal(isMocapKernelReady(), true);
  for (const rollRad of [0, Math.PI / 2, Math.PI]) {
    const forearm = new THREE.Bone(); forearm.name = 'LeftForeArm';
    const hand = new THREE.Bone(); hand.name = 'LeftHand'; hand.position.set(0.24, 0, 0);
    const twist = new THREE.Bone(); twist.name = 'LeftForeArmTwist';
    twist.quaternion.setFromAxisAngle(new THREE.Vector3(0, 1, 0), rollRad);
    forearm.add(hand, twist);
    const twistRestQ = twist.quaternion.clone().normalize();
    const qIn = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 0, 1), 0.3)
      .multiply(new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), 1.15)).normalize();
    const parentBuf = new Float32Array(8 * 4);
    for (let f = 0; f < 8; f++) qIn.toArray(parentBuf, f * 4);
    const extra = applyTwistDistribution({
      rig: { leftForearm: forearm, leftHand: hand, twists: { leftForearmTwist: twist } },
      coreQuatBuffers: { leftForearm: parentBuf },
      times: Float32Array.from({ length: 8 }, (_, i) => i / 30),
      fps: 30,
    });
    assert.equal(extra.length, 1);
    const qComb = new THREE.Quaternion().fromArray(parentBuf, 16)
      .multiply(new THREE.Quaternion().fromArray(extra[0].values, 16)).normalize();
    const qRef = qIn.clone().multiply(twistRestQ).normalize();
    const errDeg = THREE.MathUtils.radToDeg(2 * Math.acos(Math.min(1, Math.abs(qComb.dot(qRef)))));
    assert.ok(errDeg < 0.5, `roll=${rollRad.toFixed(2)} combined twist error ${errDeg.toFixed(3)}° >= 0.5°`);
  }

  const { root } = makeTrack1Humanoid();
  const twistChild = new THREE.Bone(); twistChild.name = 'LeftForeArmTwist';
  twistChild.quaternion.setFromAxisAngle(new THREE.Vector3(0, 1, 0), Math.PI / 2);
  root.getObjectByName('LeftForearm').add(twistChild);
  root.updateMatrixWorld(true);
  const { series, hip2d } = makeRawSeries(18);
  const proc = processJointsWasm(series, { fps: 30, hip2dSeries: hip2d, footLock: false });
  const mocapRes = { success: true, fps: 30, rawMocapFrames: proc.frames, mocapFrames: proc.frames };
  const ret = new MocapRetargeter(null, null, null);
  ret.retarget(root, mocapRes, { twistDistribution: false });
  const rawFore = ret.currentClip.tracks.find((t) => t.name === 'LeftForearm.quaternion').values.slice();
  const res = ret.retarget(root, mocapRes, { twistDistribution: true });
  assert.equal(res.success, true);
  assert.ok(res.twistTracks >= 1);
  const syncedFore = ret.currentClip.tracks.find((t) => t.name === 'LeftForearm.quaternion').values;
  let maxDelta = 0;
  for (let i = 0; i < syncedFore.length; i++) maxDelta = Math.max(maxDelta, Math.abs(syncedFore[i] - rawFore[i]));
  assert.ok(maxDelta > 1e-3, `LeftForearm track not synced after applyTwistDistribution (${maxDelta})`);
});

await test('AUD-ALG-08 & AUD-ALG-16 (mocap_kernel.wasm bridge): single-path WASM, NaN/scale1.0, knee hint, _lastFps, median heightScale & dt smoothing', async () => {
  assert.equal(fs.existsSync(path.join(ROOT, 'js', 'animation', 'mocap-filters.js')), false, 'mocap-filters.js must be deleted');
  await initMocapKernel();

  // AUD-ALG-16: NaN/Infinity input + landmarks2D with genuine scale==1.0 on frame 0
  const { series, hip2d } = makeRawSeries(12, { withNaN: true });
  const lm2d = series.map((_, f) => {
    const arr = Array.from({ length: 33 }, () => [0.5, 0.5, 0.95]);
    const dy = f === 0 ? 0.85 : 0.425; // frame 0 has 3D/2D scale == 1.0
    arr[11] = [0.59, 0.5 - dy * 0.5, 0.95]; arr[12] = [0.41, 0.5 - dy * 0.5, 0.95];
    arr[23] = [0.55, 0.5, 0.95]; arr[24] = [0.45, 0.5, 0.95];
    arr[25] = [0.55, 0.5 + dy * 0.5, 0.95]; arr[26] = [0.45, 0.5 + dy * 0.5, 0.95];
    return arr;
  });
  const proc = processJointsWasm(series, { fps: 30, hip2dSeries: hip2d, landmarks2D: lm2d, footLock: false });
  assert.equal(proc.frames.length, 12);
  for (const fr of proc.frames) {
    assert.ok(fr.nose.every(Number.isFinite) && fr.leftWrist.every(Number.isFinite), 'AUD-ALG-16 NaN leaked through WASM');
  }
  const locked = applyFootLockWasm(proc.frames, { fps: 30 });
  assert.equal(locked.frames.length, 12);

  // AUD-ALG-08: forceJS ignored, _lastFps preserved to BVH, knee stays below hip & above floor
  const { root, bones } = makeTrack1Humanoid();
  const ret = new MocapRetargeter(null, null, null);
  const res = ret.retarget(root, { success: true, fps: 60, rawMocapFrames: proc.frames, mocapFrames: locked.frames, footLockFlags: locked.flags }, { forceJS: true, footLock: true });
  assert.equal(res.success, true);
  assert.equal(res.engine, 'rust-wasm');
  assert.equal(ret._lastFps, 60);
  assert.match(ret.exportBVH(root).bvh, /Frame Time:\s*0\.016667/);
  ret.seek(0.1);
  const hipY = bones.get('Hips').getWorldPosition(new THREE.Vector3()).y;
  const kneeY = bones.get('LeftLeg').getWorldPosition(new THREE.Vector3()).y;
  const footY = bones.get('LeftFoot').getWorldPosition(new THREE.Vector3()).y;
  assert.ok(hipY > kneeY && kneeY > footY && footY >= -0.02, `AUD-ALG-16 knee/foot order broken: hip=${hipY}, knee=${kneeY}, foot=${footY}`);

  // AUD-ALG-08: corrupt mid-frame heightScale immunity + E2E Timeline -> GLB round-trip
  const corrupt = proc.frames.map((f, idx) => idx === 6 ? { ...f, leftHip: [0.1, 6, 0], leftKnee: [0.1, 3, 0], leftAnkle: [0.1, 0, 0] } : f);
  const runWasm = (fr, fpsVal, smoothVal) => {
    const h = makeTrack1Humanoid(); const r = new MocapRetargeter(null, null, null);
    const b = r._mapBones(h.root); r._ensureBindPose(h.root);
    const rwp = new Map(); const rwq = new Map();
    h.root.traverse((o) => { if (o.isBone) { rwp.set(o.name, o.getWorldPosition(new THREE.Vector3())); rwq.set(o.name, o.getWorldQuaternion(new THREE.Quaternion())); } });
    return retargetHumanoidWasm({
      THREE, character: h.root, bones: b, restQuats: r._bindQuats, restPositions: r._bindPositions,
      restWorldPositions: rwp, restWorldQuats: rwq,
      charBasis: { side: new THREE.Vector3(1, 0, 0), up: new THREE.Vector3(0, 1, 0), fwd: new THREE.Vector3(0, 0, 1) },
      restMinFootY: 0, frames: fr, fps: fpsVal, options: { autoAlign: false, groundFeet: false, rootMotion: true, smoothing: smoothVal },
      findToeBone: (x) => r._findToeBone(x),
    });
  };
  const dClean = runWasm(proc.frames, 30, 0).tracks[0].values;
  const dCorr = runWasm(corrupt, 30, 0).tracks[0].values;
  assert.ok(Math.abs(dClean[dClean.length - 1] - dCorr[dCorr.length - 1]) < 1e-4, 'Single corrupt frame shifted median heightScale');

  const amp = (fpsVal, sm) => {
    const n = Math.round(1.2 * fpsVal);
    const fr = Array.from({ length: n }, (_, i) => {
      const t = i / fpsVal; const a = 0.6 * Math.sin(4 * Math.PI * t); const base = proc.frames[0];
      return { ...base, time: t, leftElbow: [base.leftShoulder[0] + 0.25 * Math.cos(a), base.leftShoulder[1] - 0.25 * Math.sin(a), 0], leftWrist: [base.leftShoulder[0] + 0.45 * Math.cos(a), base.leftShoulder[1] - 0.45 * Math.sin(a), 0] };
    });
    const buf = runWasm(fr, fpsVal, sm).coreQuatBuffers.leftArm;
    const q0 = new THREE.Quaternion().fromArray(buf, 0);
    return Math.max(...Array.from({ length: n - 1 }, (_, i) => q0.angleTo(new THREE.Quaternion().fromArray(buf, (i + 1) * 4))));
  };
  const r30 = amp(30, 0.75) / amp(30, 0), r60 = amp(60, 0.75) / amp(60, 0);
  assert.ok(Math.abs(r30 - r60) < 0.12, `dt-invariant smoothing drifted: 30=${r30.toFixed(3)} vs 60=${r60.toFixed(3)}`);

  const tl = new TimelineEngine({ fps: 60 });
  tl.attachClip(root, ret.currentClip, { syncRange: false });
  tl.seekToFrame(5);
  const exporter = new StudioExporter({ scene: root });
  const glb = await exporter.exportGLTF(root, { binary: true, download: false, quiet: true, animations: [ret.currentClip] });
  assert.ok(glb?.buffer?.byteLength > 1000, 'E2E GLB export buffer missing');
  const parsed = await new Promise((resolve, reject) => new GLTFLoader().parse(glb.buffer, '', resolve, reject));
  assert.ok(parsed.animations?.length >= 1, 'E2E re-imported GLB lost AnimationClip');
});

console.log(`\nTrack 1 Math Regressions: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);

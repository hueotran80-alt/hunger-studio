#!/usr/bin/env node
/**
 * Track 4.5C-2 Behavioral Parity, Rust WASM Acceleration (Skin Weight Normalize/Clean,
 * CSR Laplacian Skin Weight Smoothing, Pole-Vector Two-Bone IK), Real RigSystem (Gap #3
 * deleteCustomPose), Real VRM 1.0 SpringBone Inspect/Update/Reset + 1-Step Undo/Redo,
 * readOnly Precedence & Python<->Edge MCP Parity Suite.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';

import { createAgent as defaultCreateAgent } from '../js/agent/agent-api.js';
import { SceneManager } from '../js/core/scene-manager.js';
import { RigSystem as DefaultRigSystem } from '../js/animation/rig-system.js';
import { registerVRMLoader, setupLoadedVRM } from '../js/animation/vrm-adapter.js';
import { initMocapKernel, isMocapKernelReady } from '../js/animation/mocap-kernel-bridge.js';
import {
  ROOT,
  withDomStubs,
  makeSceneFixture,
  invokeEdgeMcp as defaultInvokeEdgeMcp,
  runPythonJson,
} from './track4/test_helpers.mjs';

const VRM_FIXTURE = path.join(ROOT, 'tests', 'fixtures', 'vrm1_synthetic.vrm');

function makeRigApp(fx, RigCtor = DefaultRigSystem) {
  const realScene = new THREE.Scene();
  const realSm = new SceneManager(realScene);
  const rigSystem = new RigCtor({ THREE, sceneManager: realSm, scene: realScene });
  const realApp = {
    sceneManager: realSm,
    engine: fx.engine,
    cameraManager: fx.cm,
    rigSystem,
    currentShadingMode: 'solid',
  };
  return { realScene, realSm, rigSystem, realApp };
}

function buildHumanoidSkinnedCharacter(name = 'HeroChar', { dirtyWeights = false } = {}) {
  const root = new THREE.Group();
  root.name = name;
  const defs = [
    ['Hips', null, [0, 1.0, 0]],
    ['Spine', 'Hips', [0, 0.2, 0]],
    ['Spine2', 'Spine', [0, 0.25, 0]],
    ['Head', 'Spine2', [0, 0.25, 0]],
    ['LeftArm', 'Spine2', [0.2, 0.15, 0]],
    ['LeftForeArm', 'LeftArm', [0.3, 0, 0]],
    ['LeftHand', 'LeftForeArm', [0.28, 0, 0]],
    ['RightArm', 'Spine2', [-0.2, 0.15, 0]],
    ['RightForeArm', 'RightArm', [-0.3, 0, 0]],
    ['RightHand', 'RightForeArm', [-0.28, 0, 0]],
    ['LeftUpLeg', 'Hips', [0.1, -0.05, 0]],
    ['LeftLeg', 'LeftUpLeg', [0, -0.45, 0]],
    ['LeftFoot', 'LeftLeg', [0, -0.45, 0]],
    ['RightUpLeg', 'Hips', [-0.1, -0.05, 0]],
    ['RightLeg', 'RightUpLeg', [0, -0.45, 0]],
    ['RightFoot', 'RightLeg', [0, -0.45, 0]],
  ];
  const boneMap = new Map();
  const bones = [];
  for (const [bName, parentName, [x, y, z]] of defs) {
    const b = new THREE.Bone();
    b.name = bName;
    b.position.set(x, y, z);
    b.userData.restQuat = b.quaternion.clone();
    const p = parentName ? boneMap.get(parentName) : null;
    if (p) p.add(b);
    else root.add(b);
    boneMap.set(bName, b);
    bones.push(b);
  }

  const geo = new THREE.BoxGeometry(0.6, 1.8, 0.4, 4, 8, 4);
  const nVerts = geo.attributes.position.count;
  const skinIndices = new Uint16Array(nVerts * 4);
  const skinWeights = new Float32Array(nVerts * 4);
  for (let v = 0; v < nVerts; v++) {
    const y = geo.attributes.position.getY(v);
    const b = v * 4;
    if (dirtyWeights) {
      if (v % 3 === 0) {
        // Duplicate bone index + unnormalized + noise
        skinIndices[b] = 1; skinIndices[b + 1] = 1; skinIndices[b + 2] = 2; skinIndices[b + 3] = 99;
        skinWeights[b] = 0.4; skinWeights[b + 1] = 0.3; skinWeights[b + 2] = 0.002; skinWeights[b + 3] = 0.5;
      } else if (v % 5 === 0) {
        // NaN weight + OOB
        skinIndices[b] = 0; skinIndices[b + 1] = 2; skinIndices[b + 2] = 0; skinIndices[b + 3] = 0;
        skinWeights[b] = Number.NaN; skinWeights[b + 1] = 0.7; skinWeights[b + 2] = 0.3; skinWeights[b + 3] = 0;
      } else {
        skinIndices[b] = y > 0 ? 2 : 0;
        skinIndices[b + 1] = 1;
        skinWeights[b] = 0.8; skinWeights[b + 1] = 0.6;
      }
    } else {
      skinIndices[b] = y > 0 ? 2 : 0;
      skinWeights[b] = 1.0;
    }
  }
  geo.setAttribute('skinIndex', new THREE.Uint16BufferAttribute(skinIndices, 4));
  geo.setAttribute('skinWeight', new THREE.Float32BufferAttribute(skinWeights, 4));
  const mesh = new THREE.SkinnedMesh(geo, new THREE.MeshStandardMaterial({ color: 0x8899aa }));
  mesh.name = `${name}_Body`;
  root.add(mesh);
  root.updateMatrixWorld(true);
  mesh.bind(new THREE.Skeleton(bones));
  return { root, mesh, bones, boneMap };
}

async function loadRealVRMFixture() {
  const bytes = fs.readFileSync(VRM_FIXTURE);
  const ab = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
  const loader = new GLTFLoader();
  registerVRMLoader(loader);
  const gltf = await new Promise((resolve, reject) => loader.parse(ab, '', resolve, reject));
  return setupLoadedVRM(gltf);
}

export function createTrack45c2Probes(deps = {}) {
  const createAgent = deps.createAgent || defaultCreateAgent;
  const invokeEdgeMcp = deps.invokeEdgeMcp || defaultInvokeEdgeMcp;
  const RigCtor = deps.RigSystem || DefaultRigSystem;

  return [
    {
      id: 'RUST-PERF-45C2',
      name: 'Rust WASM normalizeWeights, smoothWeights (CSR + lock mask) & solveTwoBoneIK match JS and report honest accelBackend',
      async run() {
        await initMocapKernel();
        assert.equal(isMocapKernelReady(), true, 'mocap_kernel.wasm must initialize');

        await withDomStubs(async () => {
          const fx = makeSceneFixture();
          const { realSm, realApp } = makeRigApp(fx, RigCtor);
          const charWasm = buildHumanoidSkinnedCharacter('CharWasm', { dirtyWeights: true });
          const charJs = buildHumanoidSkinnedCharacter('CharJs', { dirtyWeights: true });
          realSm.addObject(charWasm.root, null, false);
          realSm.addObject(charJs.root, null, false);
          const agent = await createAgent(realApp);
          const idW = charWasm.root.userData.agentId;
          const idJ = charJs.root.userData.agentId;

          // 1. normalizeWeights: Rust WASM vs JS parity & audit cleanup
          const auditBefore = await agent.rig.inspectWeights(idW, {});
          assert.ok(auditBefore.data.unnormalizedVerts > 0 && auditBefore.data.duplicateBoneVerts > 0 && auditBefore.data.oobIndexVerts > 0);
          const nW = await agent.rig.normalizeWeights(idW, { minThreshold: 0.01, forceJs: false });
          const nJ = await agent.rig.normalizeWeights(idJ, { minThreshold: 0.01, forceJs: true });
          assert.equal(nW.ok && nJ.ok, true);
          assert.equal(nW.data.accelBackend, 'rust-wasm', 'rig.normalizeWeights must use rust-wasm backend');
          assert.equal(nJ.data.accelBackend, 'js');
          const auditAfter = await agent.rig.inspectWeights(idW, {});
          assert.equal(auditAfter.data.unnormalizedVerts, 0);
          assert.equal(auditAfter.data.duplicateBoneVerts, 0);
          assert.equal(auditAfter.data.oobIndexVerts, 0);
          assert.equal(auditAfter.data.zeroWeightVerts, 0);
          const wArrW = charWasm.mesh.geometry.attributes.skinWeight.array;
          const wArrJ = charJs.mesh.geometry.attributes.skinWeight.array;
          let maxNormDiff = 0;
          for (let i = 0; i < wArrW.length; i++) maxNormDiff = Math.max(maxNormDiff, Math.abs(wArrW[i] - wArrJ[i]));
          assert.ok(maxNormDiff < 1e-4, `normalizeWeights Rust vs JS parity maxDiff=${maxNormDiff}`);

          // 2. smoothWeights: Rust WASM vs JS parity + lockedVertices preserved
          const locked0Before = Array.from(wArrW.subarray(0, 4));
          const sW = await agent.rig.smoothWeights(idW, { iterations: 3, factor: 0.5, lockedVertices: [0, 1], forceJs: false });
          const sJ = await agent.rig.smoothWeights(idJ, { iterations: 3, factor: 0.5, lockedVertices: [0, 1], forceJs: true });
          assert.equal(sW.ok && sJ.ok, true);
          assert.equal(sW.data.accelBackend, 'rust-wasm', 'rig.smoothWeights must use rust-wasm backend');
          assert.equal(sJ.data.accelBackend, 'js');
          assert.deepEqual(Array.from(charWasm.mesh.geometry.attributes.skinWeight.array.subarray(0, 4)), locked0Before, 'Locked vertex 0 must stay unchanged');
          let maxSmDiff = 0;
          for (let i = 0; i < wArrW.length; i++) maxSmDiff = Math.max(maxSmDiff, Math.abs(wArrW[i] - wArrJ[i]));
          assert.ok(maxSmDiff < 1e-4, `smoothWeights Rust vs JS parity maxDiff=${maxSmDiff}`);

          // 2b. smoothWeights factor=0 & dirty locked vertex must remain bitwise untouched on both Rust & JS
          const charDirtyLockW = buildHumanoidSkinnedCharacter('DirtyLockW', { dirtyWeights: true });
          const charDirtyLockJ = buildHumanoidSkinnedCharacter('DirtyLockJ', { dirtyWeights: true });
          realSm.addObject(charDirtyLockW.root, null, false);
          realSm.addObject(charDirtyLockJ.root, null, false);
          const idDW = charDirtyLockW.root.userData.agentId;
          const idDJ = charDirtyLockJ.root.userData.agentId;
          const rawDirty0 = Array.from(charDirtyLockW.mesh.geometry.attributes.skinWeight.array.subarray(0, 4));
          const f0W = await agent.rig.smoothWeights(idDW, { iterations: 2, factor: 0, forceJs: false });
          const f0J = await agent.rig.smoothWeights(idDJ, { iterations: 2, factor: 0, forceJs: true });
          assert.equal(f0W.data.modifiedVerts, 0);
          assert.equal(f0J.data.modifiedVerts, 0);
          await agent.rig.smoothWeights(idDW, { iterations: 2, factor: 0.5, lockedVertices: [0], forceJs: false });
          await agent.rig.smoothWeights(idDJ, { iterations: 2, factor: 0.5, lockedVertices: [0], forceJs: true });
          assert.deepEqual(Array.from(charDirtyLockW.mesh.geometry.attributes.skinWeight.array.subarray(0, 4)), rawDirty0, 'Rust locked dirty vertex must remain untouched');
          assert.deepEqual(Array.from(charDirtyLockJ.mesh.geometry.attributes.skinWeight.array.subarray(0, 4)), rawDirty0, 'JS locked dirty vertex must remain untouched');

          // 3. solveTwoBoneIK: Rust WASM vs JS parity & low end-effector error
          const ikOpts = {
            upperBone: 'LeftArm', midBone: 'LeftForeArm', endBone: 'LeftHand',
            target: [0.45, 1.45, 0.3], pole: [0.25, 1.35, -0.45], ikBlend: 1.0,
          };
          const ikW = await agent.rig.solveTwoBoneIK(idW, { ...ikOpts, forceJs: false });
          const ikJ = await agent.rig.solveTwoBoneIK(idJ, { ...ikOpts, forceJs: true });
          assert.equal(ikW.ok && ikJ.ok, true);
          assert.equal(ikW.data.accelBackend, 'rust-wasm', 'rig.solveTwoBoneIK must use rust-wasm backend');
          assert.equal(ikJ.data.accelBackend, 'js');
          assert.ok(ikW.data.endError < 0.02, `Two-bone IK endError too large: ${ikW.data.endError}`);
          for (let k = 0; k < 3; k++) {
            assert.ok(Math.abs(ikW.data.solvedMid[k] - ikJ.data.solvedMid[k]) < 1e-3, 'Two-bone IK mid parity');
            assert.ok(Math.abs(ikW.data.solvedEnd[k] - ikJ.data.solvedEnd[k]) < 1e-3, 'Two-bone IK end parity');
          }
        });
      },
    },
    {
      id: 'RIG-01',
      name: 'Rig poses, Gap #3 deleteCustomPose, IK setup/blend/solve, deep weight Undo/Redo & readOnly precedence',
      async run() {
        await withDomStubs(async () => {
          const fx = makeSceneFixture();
          const { realSm, rigSystem, realApp } = makeRigApp(fx, RigCtor);
          const char = buildHumanoidSkinnedCharacter('RigHero', { dirtyWeights: true });
          realSm.addObject(char.root, null, false);
          const agent = await createAgent(realApp);
          const id = char.root.userData.agentId;

          assert.equal((await agent.rig.status()).data.available, true);
          const bonesRes = await agent.rig.listBones(id);
          assert.equal(bonesRes.data.count, 16);

          // setBonePose + 1-step Undo/Redo
          const leftArm = char.boneMap.get('LeftArm');
          const restQ = leftArm.quaternion.toArray();
          const poseRes = await agent.rig.setBonePose(id, { boneName: 'LeftArm', rotationDeg: [0, 0, -45] });
          assert.equal(poseRes.ok, true);
          assert.ok(Math.abs(leftArm.rotation.z - (-Math.PI / 4)) < 1e-4);
          await agent.undo();
          assert.ok(Math.abs(leftArm.quaternion.z - restQ[2]) < 1e-5, '1-step Undo must revert setBonePose');
          await agent.redo();
          assert.ok(Math.abs(leftArm.rotation.z - (-Math.PI / 4)) < 1e-4);

          // mirrorPose + resetPose (plus unknown boneName returns E_NOT_FOUND)
          const mir = await agent.rig.mirrorPose(id, { direction: 'left_to_right' });
          assert.equal(mir.ok, true);
          assert.equal((await agent.rig.resetPose(id, { boneName: 'NoSuchBone' })).error?.code, 'E_NOT_FOUND');
          const rst = await agent.rig.resetPose(id, {});
          assert.equal(rst.ok, true);

          // Gap #3: saveCustomPose + listPoses + built-in protection + deleteCustomPose + 1-step Undo/Redo
          await agent.rig.setBonePose(id, { boneName: 'LeftArm', rotationDeg: [15, 0, -30] });
          const saved = await agent.rig.saveCustomPose(id, { name: 'CombatStance' });
          assert.equal(saved.ok, true);
          const customKey = saved.data.poseKey;
          assert.ok(rigSystem.customPoses[customKey], 'saveCustomPose must store custom pose');

          const poses = await agent.rig.listPoses();
          assert.ok(poses.data.poses.some((p) => p.key === customKey && p.isCustom));
          const presetKey = poses.data.poses.find((p) => !p.isCustom)?.key;
          if (presetKey) {
            const badDelBuiltin = await agent.rig.deleteCustomPose({ poseKey: presetKey });
            assert.equal(badDelBuiltin.ok, false);
            assert.equal(badDelBuiltin.error.code, 'E_NOT_FOUND', 'Built-in poses must not be deletable');
          }

          const delCustom = await agent.rig.deleteCustomPose({ poseKey: customKey });
          assert.equal(delCustom.ok, true);
          assert.equal(Boolean(rigSystem.customPoses[customKey]), false, 'RigSystem.deleteCustomPose must remove custom pose');
          await agent.undo();
          assert.equal(Boolean(rigSystem.customPoses[customKey]), true, '1-step Undo of rig.deleteCustomPose must restore custom pose');
          await agent.redo();
          assert.equal(Boolean(rigSystem.customPoses[customKey]), false);

          // setupIK + Undo/Redo + explicit tx.rollback cleans up ikChains and ikHandlesGroup!
          const exTx = (await agent.tx.begin('explicit_setup_ik_rb')).data;
          const rbSetup = await agent.rig.setupIK(id, { enabled: false });
          assert.equal(rbSetup.ok, true);
          assert.ok(rigSystem.ikChains.size > 0);
          await agent.tx.rollback(exTx);
          assert.equal(rigSystem.ikChains.size, 0, 'Explicit tx.rollback of rig.setupIK must clear ikChains');
          assert.equal(rigSystem.ikHandlesGroup, null, 'Explicit tx.rollback of rig.setupIK must dispose ikHandlesGroup');

          const ikSetup = await agent.rig.setupIK(id, { enabled: true });
          assert.equal(ikSetup.ok, true);
          assert.ok(ikSetup.data.chains.includes('leftArm'));
          await agent.undo();
          assert.equal(rigSystem.ikChains.size, 0, '1-step Undo of rig.setupIK must clear ikChains');
          assert.equal(rigSystem.ikHandlesGroup, null, '1-step Undo of rig.setupIK must remove ikHandlesGroup');
          await agent.redo();
          assert.ok(rigSystem.ikChains.has('leftArm'), '1-step Redo of rig.setupIK must restore ikChains');

          // Cross-character chainKey mismatch must fail closed with E_NOT_FOUND
          const charB = buildHumanoidSkinnedCharacter('RigOther', { dirtyWeights: false });
          realSm.addObject(charB.root, null, false);
          const idB = charB.root.userData.agentId;
          const crossIk = await agent.rig.solveTwoBoneIK(idB, { chainKey: 'leftArm', target: [0.4, 1.5, 0.3] });
          assert.equal(crossIk.ok, false);
          assert.equal(crossIk.error.code, 'E_NOT_FOUND', 'chainKey from charA must not mutate charB');

          // Direct SkinnedMesh agentId + rotated ancestor + ikBlend < 1 must update world matrices honestly
          const rotGroup = new THREE.Group();
          rotGroup.name = 'RotatedParent';
          rotGroup.rotation.y = Math.PI / 3;
          const charRot = buildHumanoidSkinnedCharacter('RotChar', { dirtyWeights: false });
          rotGroup.add(charRot.root);
          realSm.addObject(rotGroup, null, false);
          const meshId = charRot.mesh.userData.agentId;
          const halfIk = await agent.rig.solveTwoBoneIK(meshId, {
            upperBone: 'LeftArm', midBone: 'LeftForeArm', endBone: 'LeftHand',
            target: [0.2, 1.55, 0.45], pole: [0.0, 1.35, -0.4], ikBlend: 0.5,
          });
          assert.equal(halfIk.ok, true);
          assert.ok(halfIk.data.endError > 0.02, `ikBlend=0.5 must reflect blended endError, got ${halfIk.data.endError}`);

          const blendRes = await agent.rig.setIKBlend({ chainKey: 'leftArm', blend: 0.6 });
          assert.equal(blendRes.ok, true);
          assert.equal(rigSystem.chainBlends.get('leftArm'), 0.6);
          await agent.undo();
          assert.notEqual(rigSystem.chainBlends.get('leftArm'), 0.6);

          const beforeIkQ = leftArm.quaternion.clone();
          const ikSolved = await agent.rig.solveTwoBoneIK(id, {
            chainKey: 'leftArm', target: [0.4, 1.5, 0.3], pole: [0.2, 1.3, -0.4],
          });
          assert.equal(ikSolved.ok, true);
          assert.ok(leftArm.quaternion.angleTo(beforeIkQ) > 0.05);
          await agent.undo();
          assert.ok(leftArm.quaternion.angleTo(beforeIkQ) < 1e-4, '1-step Undo of rig.solveTwoBoneIK must restore bone pose');

          // Deep 1-step Undo/Redo of normalizeWeights
          const rawWeight0 = char.mesh.geometry.attributes.skinWeight.array[0];
          const normRes = await agent.rig.normalizeWeights(id, { minThreshold: 0.01 });
          assert.equal(normRes.ok, true);
          assert.notEqual(char.mesh.geometry.attributes.skinWeight.array[0], rawWeight0);
          await agent.undo();
          assert.ok(Math.abs(char.mesh.geometry.attributes.skinWeight.array[0] - rawWeight0) < 1e-6, '1-step deep Undo must restore pre-normalize weights');

          // readOnly precedence (must reject with E_PERMISSION before node lookup / E_NOT_FOUND!)
          const roIk = await agent._invokeWithContext(
            'rig.solveTwoBoneIK',
            ['obj_nonexistent_ro', { upperBone: 'A', midBone: 'B', endBone: 'C', target: [0, 1, 0] }],
            { readOnly: true, toolId: 'rig.solveTwoBoneIK' },
          );
          assert.equal(roIk.ok, false);
          assert.equal(roIk.error.code, 'E_PERMISSION', 'rig.solveTwoBoneIK readOnly must return E_PERMISSION');
          const roNorm = await agent._invokeWithContext(
            'rig.normalizeWeights',
            ['obj_nonexistent_ro', {}],
            { readOnly: true, toolId: 'rig.normalizeWeights' },
          );
          assert.equal(roNorm.error?.code, 'E_PERMISSION');
          assert.equal((await agent._invokeWithContext('rig.status', [], { readOnly: true, toolId: 'rig.status' })).ok, true);
        });
      },
    },
    {
      id: 'VRM-01',
      name: 'Real VRM 1.0 SpringBone inspect, validated update, normalized gravityDir, reset & 1-step Undo/Redo',
      async run() {
        await withDomStubs(async () => {
          const fx = makeSceneFixture();
          const { realSm, realApp } = makeRigApp(fx, RigCtor);
          const vrm = await loadRealVRMFixture();
          realSm.addObject(vrm.scene, null, false);
          const agent = await createAgent(realApp);
          const vrmId = vrm.scene.userData.agentId;

          const insp = await agent.rig.inspectSpringBones(vrmId);
          assert.equal(insp.ok, true);
          assert.equal(insp.data.hasVRM, true);
          assert.equal(insp.data.vrmVersion, '1');
          assert.equal(insp.data.count, 1);
          assert.equal(insp.data.joints[0].boneName, 'Hair_Root');
          assert.equal(insp.data.joints[0].settings.stiffness, 1);
          assert.equal(insp.data.joints[0].settings.dragForce, 0.4);

          // Valid update with unnormalized gravityDir [0, -3, 4] -> normalized [0, -0.6, 0.8]
          const upd = await agent.rig.updateSpringBone(vrmId, {
            boneName: 'Hair_Root',
            stiffness: 2.5,
            dragForce: 0.75,
            gravityPower: 0.8,
            gravityDir: [0, -3, 4],
            hitRadius: 0.05,
          });
          assert.equal(upd.ok, true);
          assert.equal(upd.data.after.stiffness, 2.5);
          assert.equal(upd.data.after.dragForce, 0.75);
          const gd = upd.data.after.gravityDir;
          assert.ok(Math.abs(Math.hypot(gd[0], gd[1], gd[2]) - 1.0) < 1e-5, 'updateVRMSpringBone must normalize gravityDir');
          assert.ok(Math.abs(gd[1] - (-0.6)) < 1e-5 && Math.abs(gd[2] - 0.8) < 1e-5);

          // 1-step Undo restores original SpringBone settings; Redo reapplies
          await agent.undo();
          const afterUndo = await agent.rig.inspectSpringBones(vrmId);
          assert.equal(
            afterUndo.data.joints[0].settings.stiffness,
            1,
            '1-step Undo of rig.updateSpringBone must restore SpringBone stiffness',
          );
          assert.equal(afterUndo.data.joints[0].settings.dragForce, 0.4);
          await agent.redo();
          assert.equal((await agent.rig.inspectSpringBones(vrmId)).data.joints[0].settings.stiffness, 2.5);

          // Negative validation + resetSpringBones + readOnly
          assert.equal((await agent.rig.updateSpringBone(vrmId, { boneName: 'Hair_Root', gravityDir: [0, 0, 0] })).error?.code, 'E_INVALID_ARG');
          assert.equal((await agent.rig.updateSpringBone(vrmId, { boneName: 'Hair_Root', dragForce: 1.5 })).error?.code, 'E_INVALID_ARG');
          assert.equal((await agent.rig.updateSpringBone(vrmId, { boneName: 'NoSuchJoint', stiffness: 1 })).error?.code, 'E_NOT_FOUND');

          const rst = await agent.rig.resetSpringBones(vrmId);
          assert.equal(rst.ok, true);
          assert.equal(rst.data.reset, true);
          assert.equal(rst.data.count, 1);

          const roSpring = await agent._invokeWithContext(
            'rig.updateSpringBone',
            ['obj_nonexistent_ro', { boneName: 'Hair_Root', stiffness: 2 }],
            { readOnly: true, toolId: 'rig.updateSpringBone' },
          );
          assert.equal(roSpring.error?.code, 'E_PERMISSION');
        });
      },
    },
    {
      id: 'PARITY-45C2',
      name: 'Python studio_mcp <-> Cloudflare Edge MCP dispatch and validation parity for studio_rig_control',
      async run() {
        const cases = [
          ['studio_rig_control', { action: 'status' }],
          ['studio_rig_control', { action: 'list_poses' }],
          ['studio_rig_control', { action: 'list_bones', agent_id: 'obj_1' }],
          ['studio_rig_control', { action: 'inspect_weights', agent_id: 'obj_1', options: { sampleCount: 6 } }],
          ['studio_rig_control', { action: 'inspect_spring_bones', agent_id: 'obj_1' }],
          ['studio_rig_control', { action: 'set_bone_pose', agent_id: 'obj_1', options: { boneName: 'LeftArm', rotationDeg: [0, 0, -30] } }],
          ['studio_rig_control', { action: 'apply_pose', agent_id: 'obj_1', options: { poseKey: 't_pose' } }],
          ['studio_rig_control', { action: 'reset_pose', agent_id: 'obj_1', options: {} }],
          ['studio_rig_control', { action: 'mirror_pose', agent_id: 'obj_1', options: { direction: 'left_to_right' } }],
          ['studio_rig_control', { action: 'save_custom_pose', agent_id: 'obj_1', options: { name: 'Hero' } }],
          ['studio_rig_control', { action: 'delete_custom_pose', options: { poseKey: 'custom_123' } }],
          ['studio_rig_control', { action: 'setup_ik', agent_id: 'obj_1', options: { enabled: true } }],
          ['studio_rig_control', { action: 'solve_two_bone_ik', agent_id: 'obj_1', options: { chainKey: 'leftArm', target: [0.4, 1.3, 0.2] } }],
          ['studio_rig_control', { action: 'set_ik_blend', options: { chainKey: 'leftArm', blend: 0.7 } }],
          ['studio_rig_control', { action: 'normalize_weights', agent_id: 'obj_1', options: { minThreshold: 0.005 } }],
          ['studio_rig_control', { action: 'smooth_weights', agent_id: 'obj_1', options: { iterations: 3, factor: 0.5 } }],
          ['studio_rig_control', { action: 'update_spring_bone', agent_id: 'obj_1', options: { boneName: 'Hair_Root', stiffness: 1.8 } }],
          ['studio_rig_control', { action: 'reset_spring_bones', agent_id: 'obj_1' }],
        ];

        const pyPayloads = runPythonJson(`
import json, studio_mcp
captured = []
def fake_call(method, args=None, timeout_ms=None):
    captured.append({"method": method, "args": args or []})
    return json.dumps({"ok": True})
studio_mcp.studio_agent_call = fake_call
cases = json.loads(${JSON.stringify(JSON.stringify(cases))})
for tool_name, kw in cases:
    res = json.loads(getattr(studio_mcp, tool_name)(**kw))
    assert res.get("ok") is True, f"Python failed for {tool_name} {kw}: {res}"
print(json.dumps(captured))
`);

        for (let i = 0; i < cases.length; i++) {
          const [toolName, args] = cases[i];
          const edge = await invokeEdgeMcp(toolName, args);
          assert.equal(edge.dispatched.length, 1);
          assert.deepEqual(
            { method: edge.dispatched[0].method, args: edge.dispatched[0].args },
            pyPayloads[i],
            `Edge vs Python dispatch parity mismatch for ${toolName} (${JSON.stringify(args)})`,
          );
        }

        const badCases = [
          ['studio_rig_control', { action: 'set_ik_blend', options: { chainKey: 'leftArm' } }],
          ['studio_rig_control', { action: 'smooth_weights', agent_id: 'obj_1', options: { iterations: 2.5 } }],
          ['studio_rig_control', { action: 'delete_custom_pose', options: {} }],
          ['studio_rig_control', { action: 'bogus_rig_action' }],
        ];
        const pyErrors = runPythonJson(`
import json, studio_mcp
bad = json.loads(${JSON.stringify(JSON.stringify(badCases))})
out = []
for tool_name, kw in bad:
    res = json.loads(getattr(studio_mcp, tool_name)(**kw))
    out.append(res.get("ok") is False and res.get("error", {}).get("code") == "E_INVALID_ARG")
print(json.dumps(out))
`);
        for (let i = 0; i < badCases.length; i++) {
          assert.equal(pyErrors[i], true, `Python must reject invalid rig case ${i}`);
          const [toolName, args] = badCases[i];
          let rejected = false;
          try { await invokeEdgeMcp(toolName, args); } catch { rejected = true; }
          assert.equal(rejected, true, `Edge MCP must reject invalid rig case ${i}`);
        }
      },
    },
    {
      id: 'ISOLATION-45C2',
      name: 'Maintainability line budgets & lazy VRM isolation in agent-core/agent-api',
      async run() {
        const budgets = [
          ['js/agent/agent-rig.js', 750],
          ['js/agent/catalog/timeline-rig-physics.json', 500],
          ['cloudflare/mcp-motion-dispatch.js', 250],
          ['mcp_motion_tools.py', 250],
        ];
        for (const [rel, maxLines] of budgets) {
          const lines = fs.readFileSync(path.join(ROOT, rel), 'utf8').split('\n').length;
          assert.ok(lines <= maxLines, `${rel} exceeded budget (${lines} > ${maxLines})`);
        }
        const coreSrc = fs.readFileSync(path.join(ROOT, 'js/agent/agent-core.js'), 'utf8');
        const apiSrc = fs.readFileSync(path.join(ROOT, 'js/agent/agent-api.js'), 'utf8');
        assert.ok(!/@pixiv\/three-vrm|vrm-adapter/.test(coreSrc), 'agent-core.js must not eagerly import VRM');
        assert.ok(!/@pixiv\/three-vrm|vrm-adapter/.test(apiSrc), 'agent-api.js must not eagerly import VRM');
      },
    },
  ];
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const probes = createTrack45c2Probes();
  let passed = 0;
  for (const probe of probes) {
    try {
      await probe.run();
      passed += 1;
      console.log(`ok   [${probe.id}] ${probe.name}`);
    } catch (err) {
      console.error(`FAIL [${probe.id}] ${probe.name}\n${err?.stack || err}`);
      process.exitCode = 1;
    }
  }
  console.log(`\nTrack 4.5C-2 suite: ${passed}/${probes.length} probes passed.`);
}

/**
 * @file agent-rig.js
 * @description AgentAPI Rigging, Poses, Two-Bone IK, Skin Weights & VRM SpringBone adapter (`rig.*`).
 * Accelerates Two-Bone IK, Skin Weight normalize/clean, and CSR Laplacian weight smoothing via Rust WASM
 * (`mocap_kernel`), under `TxManager` with atomic 1-step Undo/Redo & `readOnly` fail-closed guards.
 */
import * as THREE from 'three';
import { AgentError } from './agent-core.js';
import {
  invalidArg, assertWritable, requireObject, requireString, requireBool,
  requireStrictInt, requireFiniteNum, requireVec3, requireEnum, normalizeDomainError,
} from './agent-validators.js';
import {
  initMocapKernel, isMocapKernelReady,
  solveTwoBoneIkInWasm, normalizeSkinWeightsInWasm, smoothSkinWeightsInWasm,
} from '../animation/mocap-kernel-bridge.js';
import { syncVertexGroupsFromSkinAttributes } from '../animation/vertex-groups.js';

const MIRROR_DIRECTIONS = Object.freeze(['left_to_right', 'right_to_left']);

function requireRigSystem(ctx, toolId) {
  const rs = ctx.app?.rigSystem;
  if (!rs) throw new AgentError('E_UNSUPPORTED', 'RigSystem is not available.', '', toolId);
  return rs;
}

function collectBones(root) {
  const bones = [];
  const seen = new Set();
  root.traverse((o) => {
    if (o.isBone && !seen.has(o)) { seen.add(o); bones.push(o); }
    if (o.isSkinnedMesh && o.skeleton?.bones) {
      for (const b of o.skeleton.bones) {
        if (b && !seen.has(b)) { seen.add(b); bones.push(b); }
      }
    }
  });
  return bones;
}

function findBoneByName(root, name, toolId) {
  const want = String(name || '').trim().toLowerCase();
  const bones = collectBones(root);
  const found = bones.find((b) => String(b.name || '').toLowerCase() === want)
    || bones.find((b) => String(b.name || '').toLowerCase().replace(/^mixamorig[:_]?/, '') === want.replace(/^mixamorig[:_]?/, ''));
  if (!found) throw new AgentError('E_NOT_FOUND', `Bone "${name}" not found under "${root.name}".`, '', toolId);
  return found;
}

function resolveSkinnedMesh(obj, toolId) {
  let found = obj.isSkinnedMesh ? obj : null;
  if (!found) obj.traverse((c) => { if (!found && c.isSkinnedMesh) found = c; });
  if (!found) throw new AgentError('E_INVALID_ARG', `Object "${obj.name}" does not contain a SkinnedMesh.`, '', toolId);
  const geo = found.geometry;
  if (!geo?.attributes?.skinIndex || !geo?.attributes?.skinWeight) {
    throw new AgentError('E_INVALID_ARG', `SkinnedMesh "${found.name}" is missing skinIndex/skinWeight attributes.`, '', toolId);
  }
  return found;
}

function buildVertexAdjacencyCSR(geometry, explicitCount = null) {
  const nVerts = explicitCount ?? (geometry.attributes.skinWeight?.count || geometry.attributes.position?.count || 0);
  const sets = Array.from({ length: nVerts }, () => new Set());
  const addEdge = (u, v) => {
    if (Number.isInteger(u) && Number.isInteger(v) && u >= 0 && v >= 0 && u < nVerts && v < nVerts && u !== v) {
      sets[u].add(v); sets[v].add(u);
    }
  };
  const addTri = (a, b, c) => { addEdge(a, b); addEdge(b, c); addEdge(c, a); };
  const idx = geometry.index;
  if (idx) {
    for (let i = 0; i + 2 < idx.count; i += 3) addTri(idx.getX(i), idx.getX(i + 1), idx.getX(i + 2));
  } else {
    for (let i = 0; i + 2 < nVerts; i += 3) addTri(i, i + 1, i + 2);
  }
  // Weld coincident UV/hard-edge split vertices so smoothing crosses seams cleanly
  const posAttr = geometry.attributes?.position;
  if (posAttr && posAttr.count >= nVerts) {
    const groups = new Map();
    for (let v = 0; v < nVerts; v++) {
      const kx = Math.round(posAttr.getX(v) * 1e4);
      const ky = Math.round(posAttr.getY(v) * 1e4);
      const kz = Math.round(posAttr.getZ(v) * 1e4);
      const key = `${kx},${ky},${kz}`;
      let list = groups.get(key);
      if (!list) { list = []; groups.set(key, list); }
      list.push(v);
    }
    for (const list of groups.values()) {
      if (list.length < 2) continue;
      for (let i = 0; i < list.length; i++) {
        for (let j = i + 1; j < list.length; j++) addEdge(list[i], list[j]);
      }
    }
  }
  const offsets = new Uint32Array(nVerts + 1);
  let total = 0;
  for (let i = 0; i < nVerts; i++) { offsets[i] = total; total += sets[i].size; }
  offsets[nVerts] = total;
  const neighbors = new Uint32Array(total);
  let ptr = 0;
  for (let i = 0; i < nVerts; i++) { for (const nb of sets[i]) neighbors[ptr++] = nb; }
  return { offsets, neighbors };
}

function jsSolveTwoBoneIk(rootArr, targetArr, poleArr, lenU, lenL) {
  const root = new THREE.Vector3(...rootArr);
  const target = new THREE.Vector3(...targetArr);
  const pole = new THREE.Vector3(...poleArr);
  const toEnd = target.clone().sub(root);
  const maxReach = (lenU + lenL) * 0.996;
  const minReach = Math.min(Math.max(Math.abs(lenU - lenL), 1e-4), maxReach * 0.999);
  const rawDist = toEnd.length();
  let dir, dist;
  if (rawDist < 1e-6) {
    const pDir = pole.clone().sub(root);
    dir = pDir.lengthSq() > 1e-8 ? pDir.normalize() : new THREE.Vector3(0, 1, 0);
    dist = minReach;
  } else {
    dir = toEnd.clone().multiplyScalar(1 / rawDist);
    dist = Math.max(minReach, Math.min(maxReach, rawDist));
  }
  const cosA = Math.max(-1, Math.min(1, (lenU * lenU + dist * dist - lenL * lenL) / (2 * lenU * dist)));
  const sinA = Math.sqrt(Math.max(0, 1 - cosA * cosA));
  let bend = pole.clone().sub(root).addScaledVector(dir, -pole.clone().sub(root).dot(dir));
  if (bend.lengthSq() < 1e-8) {
    bend = new THREE.Vector3(0, 0, 1).addScaledVector(dir, -dir.z);
    if (bend.lengthSq() < 1e-8) bend = new THREE.Vector3(1, 0, 0).addScaledVector(dir, -dir.x);
  }
  bend.normalize();
  const mid = root.clone().addScaledVector(dir, lenU * cosA).addScaledVector(bend, lenU * sinA);
  const clampedTarget = root.clone().addScaledVector(dir, dist);
  const m2e = clampedTarget.clone().sub(mid);
  const end = m2e.length() > 1e-6 ? mid.clone().addScaledVector(m2e.normalize(), lenL) : clampedTarget;
  return { mid: [mid.x, mid.y, mid.z], end: [end.x, end.y, end.z] };
}

function jsNormalizeVertex(pairs, maxBoneIdx, minThreshold, fallbackBone = 0) {
  const merged = new Map();
  for (const [b, w] of pairs) {
    if (!Number.isFinite(w) || w <= 0 || w < minThreshold || b < 0 || b >= maxBoneIdx) continue;
    merged.set(b, (merged.get(b) || 0) + w);
  }
  const filtered = [...merged.entries()]
    .sort((a, b) => (b[1] - a[1]) || (a[0] - b[0]))
    .slice(0, 4);
  const sum = filtered.reduce((acc, [, w]) => acc + w, 0);
  if (!(sum > 1e-9)) return [[fallbackBone, 1], [0, 0], [0, 0], [0, 0]];
  const out = filtered.map(([b, w]) => [b, w / sum]);
  while (out.length < 4) out.push([0, 0]);
  return out;
}

function jsNormalizeSkinWeights(indicesU16, weightsF32, nVerts, maxBoneIdx, minThreshold) {
  const indices = new Uint16Array(indicesU16.subarray(0, nVerts * 4));
  const weights = new Float32Array(weightsF32.subarray(0, nVerts * 4));
  let modifiedVerts = 0;
  for (let v = 0; v < nVerts; v++) {
    const b = v * 4;
    let fallbackBone = 0;
    for (let k = 0; k < 4; k++) {
      if (indices[b + k] < maxBoneIdx) { fallbackBone = indices[b + k]; break; }
    }
    const norm = jsNormalizeVertex(
      [[indices[b], weights[b]], [indices[b + 1], weights[b + 1]], [indices[b + 2], weights[b + 2]], [indices[b + 3], weights[b + 3]]],
      maxBoneIdx, minThreshold, fallbackBone,
    );
    let changed = false;
    for (let k = 0; k < 4; k++) {
      if (indices[b + k] !== norm[k][0] || !Number.isFinite(weights[b + k]) || Math.abs(weights[b + k] - norm[k][1]) > 1e-7) changed = true;
      indices[b + k] = norm[k][0]; weights[b + k] = norm[k][1];
    }
    if (changed) modifiedVerts += 1;
  }
  return { modifiedVerts, indices, weights };
}

function jsSmoothSkinWeights(indicesU16, weightsF32, nVerts, offsets, neighbors, maxBoneIdx, iterations, factor, maskU8) {
  const curI0 = new Uint16Array(indicesU16.subarray(0, nVerts * 4));
  const curW0 = new Float32Array(weightsF32.subarray(0, nVerts * 4));
  if (iterations === 0 || !(factor > 0)) {
    return { modifiedVerts: 0, indices: curI0, weights: curW0 };
  }
  let curI = curI0, curW = curW0;
  let nxtI = new Uint16Array(nVerts * 4), nxtW = new Float32Array(nVerts * 4);
  const f = Math.min(1, factor);
  const keepSelf = 1 - f;
  for (let it = 0; it < iterations; it++) {
    for (let v = 0; v < nVerts; v++) {
      const base = v * 4;
      const start = offsets[v], end = offsets[v + 1];
      if ((maskU8 && maskU8[v] === 0) || end <= start) {
        for (let k = 0; k < 4; k++) { nxtI[base + k] = curI[base + k]; nxtW[base + k] = curW[base + k]; }
        continue;
      }
      const acc = new Map();
      let selfSum = 0;
      for (let k = 0; k < 4; k++) {
        const w = curW[base + k], bi = curI[base + k];
        if (Number.isFinite(w) && w > 0 && bi < maxBoneIdx) selfSum += w;
      }
      if (selfSum > 1e-8) {
        for (let k = 0; k < 4; k++) {
          const w = curW[base + k], bi = curI[base + k];
          if (Number.isFinite(w) && w > 0 && bi < maxBoneIdx) acc.set(bi, (acc.get(bi) || 0) + (w / selfSum) * keepSelf);
        }
      }
      let validNeighbors = 0;
      const nbAcc = new Map();
      for (let e = start; e < end; e++) {
        const nbIdx = neighbors[e];
        if (nbIdx >= nVerts) continue;
        const nb = nbIdx * 4;
        let nbSum = 0;
        for (let k = 0; k < 4; k++) {
          const w = curW[nb + k], bi = curI[nb + k];
          if (Number.isFinite(w) && w > 0 && bi < maxBoneIdx) nbSum += w;
        }
        if (nbSum <= 1e-8) continue;
        validNeighbors += 1;
        for (let k = 0; k < 4; k++) {
          const w = curW[nb + k], bi = curI[nb + k];
          if (Number.isFinite(w) && w > 0 && bi < maxBoneIdx) nbAcc.set(bi, (nbAcc.get(bi) || 0) + (w / nbSum));
        }
      }
      if (validNeighbors > 0) {
        const invNb = f / validNeighbors;
        for (const [bi, w] of nbAcc.entries()) acc.set(bi, (acc.get(bi) || 0) + w * invNb);
        const norm = jsNormalizeVertex([...acc.entries()], maxBoneIdx, 0, 0);
        for (let k = 0; k < 4; k++) { nxtI[base + k] = norm[k][0]; nxtW[base + k] = norm[k][1]; }
      } else {
        for (let k = 0; k < 4; k++) { nxtI[base + k] = curI[base + k]; nxtW[base + k] = curW[base + k]; }
      }
    }
    [curI, nxtI] = [nxtI, curI]; [curW, nxtW] = [nxtW, curW];
  }
  let modifiedVerts = 0;
  for (let v = 0; v < nVerts; v++) {
    const b = v * 4;
    let changed = false;
    for (let k = 0; k < 4; k++) {
      if (curI[b + k] !== indicesU16[b + k] || !Number.isFinite(weightsF32[b + k]) || Math.abs(curW[b + k] - weightsF32[b + k]) > 1e-7) changed = true;
    }
    if (changed) modifiedVerts += 1;
  }
  return { modifiedVerts, indices: curI, weights: curW };
}

function writeSkinAttributes(mesh, indicesU16, weightsF32) {
  const idxAttr = mesh.geometry.attributes.skinIndex;
  const wAttr = mesh.geometry.attributes.skinWeight;
  for (let i = 0; i < indicesU16.length; i++) {
    idxAttr.array[i] = indicesU16[i];
    wAttr.array[i] = weightsF32[i];
  }
  idxAttr.needsUpdate = true;
  wAttr.needsUpdate = true;
  if (mesh.userData?.vertexGroups) syncVertexGroupsFromSkinAttributes(mesh);
}

function applyWorldBoneAim(bone, childPosWorld, desiredPosWorld) {
  bone.updateWorldMatrix(true, true);
  const boneWorld = new THREE.Vector3().setFromMatrixPosition(bone.matrixWorld);
  const curDir = childPosWorld.clone().sub(boneWorld);
  const desDir = desiredPosWorld.clone().sub(boneWorld);
  if (curDir.lengthSq() < 1e-10 || desDir.lengthSq() < 1e-10) return;
  curDir.normalize(); desDir.normalize();
  const deltaWorld = new THREE.Quaternion().setFromUnitVectors(curDir, desDir);
  const curWorldQ = bone.getWorldQuaternion(new THREE.Quaternion());
  const nextWorldQ = deltaWorld.multiply(curWorldQ).normalize();
  if (bone.parent) {
    bone.parent.updateWorldMatrix(true, false);
    const parentQ = bone.parent.getWorldQuaternion(new THREE.Quaternion());
    bone.quaternion.copy(parentQ.invert().multiply(nextWorldQ)).normalize();
  } else {
    bone.quaternion.copy(nextWorldQ);
  }
  bone.updateWorldMatrix(false, true);
}

export function createRigTools(ctx) {
  return {
    status(reqCtx) {
      reqCtx.assertActive();
      const rs = ctx.app?.rigSystem || null;
      const vrmCount = (ctx.scan?.() || []).filter((o) => Boolean(o.userData?.vrm)).length;
      return {
        available: Boolean(rs),
        isPoseMode: Boolean(rs?.isPoseMode),
        isIKEnabled: Boolean(rs?.isIKEnabled),
        ikChains: rs?.ikChains ? [...rs.ikChains.keys()] : [],
        customPoseCount: rs?.customPoses ? Object.keys(rs.customPoses).length : 0,
        vrmCount,
      };
    },

    listBones(reqCtx, agentId) {
      reqCtx.assertActive();
      const obj = ctx.node(requireString(agentId, 'agentId', 'rig.listBones'));
      const bones = collectBones(obj);
      return {
        agentId,
        count: bones.length,
        bones: bones.map((b, index) => ({
          index,
          name: b.name,
          parentName: b.parent?.isBone ? b.parent.name : null,
          position: [b.position.x, b.position.y, b.position.z],
          rotation: [b.rotation.x, b.rotation.y, b.rotation.z],
          quaternion: [b.quaternion.x, b.quaternion.y, b.quaternion.z, b.quaternion.w],
        })),
      };
    },

    listPoses(reqCtx) {
      reqCtx.assertActive();
      const rs = requireRigSystem(ctx, 'rig.listPoses');
      const all = rs.getPosePresets?.() || {};
      const customKeys = new Set(Object.keys(rs.customPoses || {}));
      const poses = Object.entries(all).map(([key, p]) => ({
        key,
        name: p?.name || key,
        category: p?.category || (customKeys.has(key) ? 'custom' : 'preset'),
        isCustom: customKeys.has(key),
      }));
      return { count: poses.length, customCount: customKeys.size, poses };
    },

    inspectWeights(reqCtx, agentId, options = {}) {
      reqCtx.assertActive();
      const opts = requireObject(options, 'options', 'rig.inspectWeights');
      const obj = ctx.node(requireString(agentId, 'agentId', 'rig.inspectWeights'));
      const mesh = resolveSkinnedMesh(obj, 'rig.inspectWeights');
      const idxAttr = mesh.geometry.attributes.skinIndex;
      const wAttr = mesh.geometry.attributes.skinWeight;
      const nVerts = wAttr.count;
      const boneCount = mesh.skeleton?.bones?.length || 1;
      const sampleCount = requireStrictInt(opts.sampleCount, 'sampleCount', 0, 64, 'rig.inspectWeights', 4);
      let unnormalizedVerts = 0, duplicateBoneVerts = 0, oobIndexVerts = 0, zeroWeightVerts = 0;
      const samples = [];
      for (let v = 0; v < nVerts; v++) {
        const b = v * 4;
        let sum = 0, dup = false, oob = false;
        const seen = new Set();
        for (let k = 0; k < 4; k++) {
          const bi = idxAttr.array[b + k], bw = wAttr.array[b + k];
          if (Number.isFinite(bw) && bw > 0) {
            sum += bw;
            if (bi < 0 || bi >= boneCount) oob = true;
            if (seen.has(bi)) dup = true; else seen.add(bi);
          }
        }
        if (sum <= 1e-6) zeroWeightVerts += 1;
        else if (Math.abs(sum - 1) > 1e-3) unnormalizedVerts += 1;
        if (dup) duplicateBoneVerts += 1;
        if (oob) oobIndexVerts += 1;
        if (samples.length < sampleCount) {
          samples.push({
            vertex: v,
            indices: [idxAttr.array[b], idxAttr.array[b + 1], idxAttr.array[b + 2], idxAttr.array[b + 3]],
            weights: [wAttr.array[b], wAttr.array[b + 1], wAttr.array[b + 2], wAttr.array[b + 3]],
          });
        }
      }
      return {
        agentId, meshName: mesh.name, vertexCount: nVerts, boneCount,
        unnormalizedVerts, duplicateBoneVerts, oobIndexVerts, zeroWeightVerts, samples,
      };
    },

    async inspectSpringBones(reqCtx, agentId) {
      reqCtx.assertActive();
      const obj = ctx.node(requireString(agentId, 'agentId', 'rig.inspectSpringBones'));
      const { inspectVRMSpringBones } = await import('../animation/vrm-adapter.js');
      reqCtx.assertActive();
      return { agentId, ...inspectVRMSpringBones(obj) };
    },

    async setBonePose(reqCtx, agentId, options = {}) {
      assertWritable(reqCtx, 'rig.setBonePose', 'rig');
      const opts = requireObject(options, 'options', 'rig.setBonePose');
      const obj = ctx.node(requireString(agentId, 'agentId', 'rig.setBonePose'));
      const boneName = requireString(opts.boneName || opts.bone, 'boneName', 'rig.setBonePose');
      const bone = findBoneByName(obj, boneName, 'rig.setBonePose');
      const rotRad = opts.rotation !== undefined ? requireVec3(opts.rotation, 'rotation', 'rig.setBonePose') : null;
      const rotDeg = opts.rotationDeg !== undefined ? requireVec3(opts.rotationDeg, 'rotationDeg', 'rig.setBonePose') : null;
      const pos = opts.position !== undefined ? requireVec3(opts.position, 'position', 'rig.setBonePose') : null;
      let quat = null;
      if (opts.quaternion !== undefined) {
        const q = opts.quaternion;
        if (!Array.isArray(q) || q.length !== 4 || !q.every((v) => typeof v === 'number' && Number.isFinite(v))) {
          throw invalidArg('quaternion must be a 4-number finite array [x,y,z,w].', 'rig.setBonePose');
        }
        const qLen = Math.hypot(q[0], q[1], q[2], q[3]);
        if (!(qLen > 1e-6)) throw invalidArg('quaternion must be non-zero.', 'rig.setBonePose');
        quat = [q[0] / qLen, q[1] / qLen, q[2] / qLen, q[3] / qLen];
      }
      if (!rotRad && !rotDeg && !pos && !quat) {
        throw invalidArg('setBonePose requires rotation, rotationDeg, quaternion, or position.', 'rig.setBonePose');
      }
      return reqCtx.mutate('rig.setBonePose', () => {
        if (pos) bone.position.set(pos[0], pos[1], pos[2]);
        if (quat) bone.quaternion.set(quat[0], quat[1], quat[2], quat[3]);
        else if (rotRad) bone.rotation.set(rotRad[0], rotRad[1], rotRad[2], 'XYZ');
        else if (rotDeg) {
          const d2r = Math.PI / 180;
          bone.rotation.set(rotDeg[0] * d2r, rotDeg[1] * d2r, rotDeg[2] * d2r, 'XYZ');
        }
        bone.updateWorldMatrix(true, true);
        obj.updateWorldMatrix(true, true);
        ctx.app?.rigSystem?.updateSkeletonHelper?.();
        ctx.changed();
        return {
          agentId, boneName: bone.name,
          position: [bone.position.x, bone.position.y, bone.position.z],
          quaternion: [bone.quaternion.x, bone.quaternion.y, bone.quaternion.z, bone.quaternion.w],
        };
      }, { txMode: 'shallow', targetObjects: [obj, bone] });
    },

    async applyPose(reqCtx, agentId, options = {}) {
      assertWritable(reqCtx, 'rig.applyPose', 'rig');
      const opts = requireObject(options, 'options', 'rig.applyPose');
      const rs = requireRigSystem(ctx, 'rig.applyPose');
      const obj = ctx.node(requireString(agentId, 'agentId', 'rig.applyPose'));
      const poseKey = requireString(opts.poseKey || opts.pose, 'poseKey', 'rig.applyPose');
      const presets = rs.getPosePresets?.() || {};
      if (!presets[poseKey]) throw new AgentError('E_NOT_FOUND', `Pose "${poseKey}" was not found.`, '', 'rig.applyPose');
      return reqCtx.mutate('rig.applyPose', () => {
        if (!rs.applyPose(obj, poseKey)) throw new AgentError('E_RIG_OP', `Failed to apply pose "${poseKey}".`, '', 'rig.applyPose');
        ctx.changed();
        return { agentId, poseKey, applied: true };
      }, { txMode: 'shallow', targetObjects: [obj] });
    },

    async resetPose(reqCtx, agentId, options = {}) {
      assertWritable(reqCtx, 'rig.resetPose', 'rig');
      const opts = requireObject(options, 'options', 'rig.resetPose');
      const rs = requireRigSystem(ctx, 'rig.resetPose');
      const obj = ctx.node(requireString(agentId, 'agentId', 'rig.resetPose'));
      const boneName = opts.boneName !== undefined && opts.boneName !== null
        ? findBoneByName(obj, requireString(opts.boneName, 'boneName', 'rig.resetPose'), 'rig.resetPose').name
        : null;
      return reqCtx.mutate('rig.resetPose', () => {
        if (!rs.resetPose(obj, boneName)) throw new AgentError('E_RIG_OP', 'Failed to reset pose (no bones found).', '', 'rig.resetPose');
        ctx.changed();
        return { agentId, boneName, reset: true };
      }, { txMode: 'shallow', targetObjects: [obj] });
    },

    async mirrorPose(reqCtx, agentId, options = {}) {
      assertWritable(reqCtx, 'rig.mirrorPose', 'rig');
      const opts = requireObject(options, 'options', 'rig.mirrorPose');
      const rs = requireRigSystem(ctx, 'rig.mirrorPose');
      const obj = ctx.node(requireString(agentId, 'agentId', 'rig.mirrorPose'));
      const direction = requireEnum(opts.direction, MIRROR_DIRECTIONS, 'direction', 'rig.mirrorPose', 'left_to_right');
      return reqCtx.mutate('rig.mirrorPose', () => {
        if (!rs.mirrorPose(obj, direction)) throw new AgentError('E_RIG_OP', 'Failed to mirror pose.', '', 'rig.mirrorPose');
        ctx.changed();
        return { agentId, direction, mirrored: true };
      }, { txMode: 'shallow', targetObjects: [obj] });
    },

    async saveCustomPose(reqCtx, agentId, options = {}) {
      assertWritable(reqCtx, 'rig.saveCustomPose', 'rig');
      const opts = requireObject(options, 'options', 'rig.saveCustomPose');
      const rs = requireRigSystem(ctx, 'rig.saveCustomPose');
      const obj = ctx.node(requireString(agentId, 'agentId', 'rig.saveCustomPose'));
      const name = requireString(opts.name, 'name', 'rig.saveCustomPose');
      return reqCtx.mutate('rig.saveCustomPose', () => {
        const key = rs.saveCustomPose(name, obj);
        if (!key) throw new AgentError('E_RIG_OP', 'Failed to save custom pose (no bones found).', '', 'rig.saveCustomPose');
        ctx.changed();
        return { agentId, poseKey: key, name };
      }, { txMode: 'shallow', targetObjects: [obj] });
    },

    async deleteCustomPose(reqCtx, options = {}) {
      assertWritable(reqCtx, 'rig.deleteCustomPose', 'rig');
      const opts = requireObject(options, 'options', 'rig.deleteCustomPose');
      const rs = requireRigSystem(ctx, 'rig.deleteCustomPose');
      const poseKey = requireString(opts.poseKey || opts.key, 'poseKey', 'rig.deleteCustomPose');
      if (!rs.customPoses || !Object.prototype.hasOwnProperty.call(rs.customPoses, poseKey)) {
        throw new AgentError('E_NOT_FOUND', `Custom pose "${poseKey}" was not found (built-in poses cannot be deleted).`, '', 'rig.deleteCustomPose');
      }
      return reqCtx.mutate('rig.deleteCustomPose', () => {
        if (!rs.deleteCustomPose(poseKey)) throw new AgentError('E_NOT_FOUND', `Custom pose "${poseKey}" could not be deleted.`, '', 'rig.deleteCustomPose');
        ctx.changed();
        return { poseKey, deleted: true };
      }, { txMode: 'shallow' });
    },

    async setupIK(reqCtx, agentId, options = {}) {
      assertWritable(reqCtx, 'rig.setupIK', 'rig');
      const opts = requireObject(options, 'options', 'rig.setupIK');
      const rs = requireRigSystem(ctx, 'rig.setupIK');
      const obj = ctx.node(requireString(agentId, 'agentId', 'rig.setupIK'));
      const enabled = requireBool(opts.enabled, 'enabled', 'rig.setupIK', true);
      return reqCtx.mutate('rig.setupIK', () => {
        const okSetup = rs.setupTwoBoneIK(obj);
        if (!okSetup) throw new AgentError('E_RIG_OP', 'Could not initialize Two-Bone IK on target.', '', 'rig.setupIK');
        rs.setIKEnabled(enabled);
        ctx.changed();
        return { agentId, enabled: Boolean(rs.isIKEnabled), chains: [...rs.ikChains.keys()] };
      }, { txMode: 'shallow', targetObjects: [obj] });
    },

    async solveTwoBoneIK(reqCtx, agentId, options = {}) {
      assertWritable(reqCtx, 'rig.solveTwoBoneIK', 'rig');
      const opts = requireObject(options, 'options', 'rig.solveTwoBoneIK');
      const obj = ctx.node(requireString(agentId, 'agentId', 'rig.solveTwoBoneIK'));
      const target = requireVec3(opts.target, 'target', 'rig.solveTwoBoneIK');
      const ikBlend = requireFiniteNum(opts.ikBlend, 'ikBlend', 0, 1, 'rig.solveTwoBoneIK', 1.0);
      const forceJs = requireBool(opts.forceJs, 'forceJs', 'rig.solveTwoBoneIK', false);

      let upper, mid, end;
      if (opts.chainKey) {
        const chainKey = requireString(opts.chainKey, 'chainKey', 'rig.solveTwoBoneIK');
        const chain = ctx.app?.rigSystem?.ikChains?.get(chainKey);
        if (!chain) throw new AgentError('E_NOT_FOUND', `IK chain "${chainKey}" not found (run rig.setupIK first).`, '', 'rig.solveTwoBoneIK');
        const rigBones = new Set(collectBones(obj));
        if (!rigBones.has(chain.upper) || !rigBones.has(chain.mid) || !rigBones.has(chain.end)) {
          throw new AgentError('E_NOT_FOUND', `IK chain "${chainKey}" does not belong to "${obj.name}" (run rig.setupIK on this target first).`, '', 'rig.solveTwoBoneIK');
        }
        upper = chain.upper; mid = chain.mid; end = chain.end;
      } else {
        upper = findBoneByName(obj, requireString(opts.upperBone, 'upperBone', 'rig.solveTwoBoneIK'), 'rig.solveTwoBoneIK');
        mid = findBoneByName(obj, requireString(opts.midBone, 'midBone', 'rig.solveTwoBoneIK'), 'rig.solveTwoBoneIK');
        end = findBoneByName(obj, requireString(opts.endBone, 'endBone', 'rig.solveTwoBoneIK'), 'rig.solveTwoBoneIK');
      }
      upper.updateWorldMatrix(true, true);
      mid.updateWorldMatrix(true, true);
      end.updateWorldMatrix(true, false);
      const pRoot = new THREE.Vector3().setFromMatrixPosition(upper.matrixWorld);
      const pMid = new THREE.Vector3().setFromMatrixPosition(mid.matrixWorld);
      const pEnd = new THREE.Vector3().setFromMatrixPosition(end.matrixWorld);
      const lenU = pRoot.distanceTo(pMid);
      const lenL = pMid.distanceTo(pEnd);
      if (!(lenU > 1e-5 && lenL > 1e-5)) throw new AgentError('E_RIG_OP', 'Degenerate zero-length bones in IK chain.', '', 'rig.solveTwoBoneIK');
      const pole = opts.pole !== undefined ? requireVec3(opts.pole, 'pole', 'rig.solveTwoBoneIK') : [pMid.x, pMid.y, pMid.z + 0.5];

      if (!forceJs) await initMocapKernel().catch(() => {});
      reqCtx.assertActive();
      let solved = null, accelBackend = 'js';
      if (!forceJs && isMocapKernelReady()) {
        const wasmSol = solveTwoBoneIkInWasm([pRoot.x, pRoot.y, pRoot.z], target, pole, lenU, lenL);
        if (wasmSol) { solved = wasmSol; accelBackend = 'rust-wasm'; }
      }
      if (!solved) {
        solved = jsSolveTwoBoneIk([pRoot.x, pRoot.y, pRoot.z], target, pole, lenU, lenL);
        accelBackend = 'js';
      }

      return reqCtx.mutate('rig.solveTwoBoneIK', () => {
        const fkUpper = upper.quaternion.clone();
        const fkMid = mid.quaternion.clone();
        const desiredMid = new THREE.Vector3(...solved.mid);
        const desiredEnd = new THREE.Vector3(...solved.end);
        applyWorldBoneAim(upper, new THREE.Vector3().setFromMatrixPosition(mid.matrixWorld), desiredMid);
        applyWorldBoneAim(mid, new THREE.Vector3().setFromMatrixPosition(end.matrixWorld), desiredEnd);
        if (ikBlend < 1 - 1e-6) {
          upper.quaternion.slerpQuaternions(fkUpper, upper.quaternion.clone(), ikBlend);
          mid.quaternion.slerpQuaternions(fkMid, mid.quaternion.clone(), ikBlend);
        }
        upper.updateWorldMatrix(true, true);
        end.updateWorldMatrix(true, false);
        const finalEnd = new THREE.Vector3().setFromMatrixPosition(end.matrixWorld);
        ctx.app?.rigSystem?.updateSkeletonHelper?.();
        ctx.changed();
        return {
          agentId, upperBone: upper.name, midBone: mid.name, endBone: end.name,
          solvedMid: solved.mid, solvedEnd: solved.end,
          endError: finalEnd.distanceTo(desiredEnd), ikBlend, accelBackend,
        };
      }, { txMode: 'shallow', targetObjects: [obj, upper, mid, end] });
    },

    async setIKBlend(reqCtx, options = {}) {
      assertWritable(reqCtx, 'rig.setIKBlend', 'rig');
      const opts = requireObject(options, 'options', 'rig.setIKBlend');
      const rs = requireRigSystem(ctx, 'rig.setIKBlend');
      const blend = requireFiniteNum(opts.blend, 'blend', 0, 1, 'rig.setIKBlend');
      const chainKey = opts.chainKey ? requireString(opts.chainKey, 'chainKey', 'rig.setIKBlend') : null;
      if (chainKey && !rs.ikChains?.has(chainKey)) {
        throw new AgentError('E_NOT_FOUND', `IK chain "${chainKey}" not found.`, '', 'rig.setIKBlend');
      }
      const apply = requireBool(opts.apply, 'apply', 'rig.setIKBlend', true);
      return reqCtx.mutate('rig.setIKBlend', () => {
        rs.setChainIKBlend(chainKey, blend, { apply });
        ctx.changed();
        return { chainKey, blend, blends: Object.fromEntries(rs.chainBlends?.entries?.() || []) };
      }, { txMode: 'shallow' });
    },

    async normalizeWeights(reqCtx, agentId, options = {}) {
      assertWritable(reqCtx, 'rig.normalizeWeights', 'rig');
      const opts = requireObject(options, 'options', 'rig.normalizeWeights');
      const obj = ctx.node(requireString(agentId, 'agentId', 'rig.normalizeWeights'));
      const mesh = resolveSkinnedMesh(obj, 'rig.normalizeWeights');
      const minThreshold = requireFiniteNum(opts.minThreshold, 'minThreshold', 0, 0.5, 'rig.normalizeWeights', 1e-4);
      const forceJs = requireBool(opts.forceJs, 'forceJs', 'rig.normalizeWeights', false);
      const idxAttr = mesh.geometry.attributes.skinIndex;
      const wAttr = mesh.geometry.attributes.skinWeight;
      const nVerts = wAttr.count;
      const maxBoneIdx = Math.max(1, mesh.skeleton?.bones?.length || 1);
      const idxIn = Uint16Array.from(idxAttr.array.subarray(0, nVerts * 4));
      const wIn = Float32Array.from(wAttr.array.subarray(0, nVerts * 4));

      if (!forceJs) await initMocapKernel().catch(() => {});
      reqCtx.assertActive();
      let res = null, accelBackend = 'js';
      if (!forceJs && isMocapKernelReady()) {
        const wasmRes = normalizeSkinWeightsInWasm(idxIn, wIn, nVerts, maxBoneIdx, minThreshold);
        if (wasmRes) { res = wasmRes; accelBackend = 'rust-wasm'; }
      }
      if (!res) {
        res = jsNormalizeSkinWeights(idxIn, wIn, nVerts, maxBoneIdx, minThreshold);
        accelBackend = 'js';
      }
      return reqCtx.mutate('rig.normalizeWeights', () => {
        writeSkinAttributes(mesh, res.indices, res.weights, ctx.app?.rigSystem);
        ctx.changed();
        return { agentId, meshName: mesh.name, vertexCount: nVerts, modifiedVerts: res.modifiedVerts, minThreshold, accelBackend };
      }, { txMode: 'deep', targetObjects: [mesh] });
    },

    async smoothWeights(reqCtx, agentId, options = {}) {
      assertWritable(reqCtx, 'rig.smoothWeights', 'rig');
      const opts = requireObject(options, 'options', 'rig.smoothWeights');
      const obj = ctx.node(requireString(agentId, 'agentId', 'rig.smoothWeights'));
      const mesh = resolveSkinnedMesh(obj, 'rig.smoothWeights');
      const iterations = requireStrictInt(opts.iterations, 'iterations', 1, 32, 'rig.smoothWeights', 2);
      const factor = requireFiniteNum(opts.factor, 'factor', 0, 1, 'rig.smoothWeights', 0.5);
      const forceJs = requireBool(opts.forceJs, 'forceJs', 'rig.smoothWeights', false);
      const idxAttr = mesh.geometry.attributes.skinIndex;
      const wAttr = mesh.geometry.attributes.skinWeight;
      const nVerts = wAttr.count;
      const maxBoneIdx = Math.max(1, mesh.skeleton?.bones?.length || 1);
      const idxIn = Uint16Array.from(idxAttr.array.subarray(0, nVerts * 4));
      const wIn = Float32Array.from(wAttr.array.subarray(0, nVerts * 4));
      let maskU8 = null;
      if (opts.lockedVertices !== undefined) {
        if (!Array.isArray(opts.lockedVertices)) throw invalidArg('lockedVertices must be an array of vertex indices.', 'rig.smoothWeights');
        maskU8 = new Uint8Array(nVerts).fill(1);
        for (const vi of opts.lockedVertices) {
          const idx = requireStrictInt(vi, 'lockedVertices[]', 0, nVerts - 1, 'rig.smoothWeights');
          maskU8[idx] = 0;
        }
      }
      const { offsets, neighbors } = buildVertexAdjacencyCSR(mesh.geometry, nVerts);
      if (!forceJs) await initMocapKernel().catch(() => {});
      reqCtx.assertActive();
      let res = null, accelBackend = 'js';
      if (!forceJs && isMocapKernelReady()) {
        const wasmRes = smoothSkinWeightsInWasm(idxIn, wIn, nVerts, offsets, neighbors, maxBoneIdx, iterations, factor, maskU8);
        if (wasmRes) { res = wasmRes; accelBackend = 'rust-wasm'; }
      }
      if (!res) {
        res = jsSmoothSkinWeights(idxIn, wIn, nVerts, offsets, neighbors, maxBoneIdx, iterations, factor, maskU8);
        accelBackend = 'js';
      }
      return reqCtx.mutate('rig.smoothWeights', () => {
        writeSkinAttributes(mesh, res.indices, res.weights, ctx.app?.rigSystem);
        ctx.changed();
        return { agentId, meshName: mesh.name, vertexCount: nVerts, iterations, factor, modifiedVerts: res.modifiedVerts, accelBackend };
      }, { txMode: 'deep', targetObjects: [mesh] });
    },

    async updateSpringBone(reqCtx, agentId, options = {}) {
      assertWritable(reqCtx, 'rig.updateSpringBone', 'rig');
      const opts = requireObject(options, 'options', 'rig.updateSpringBone');
      const obj = ctx.node(requireString(agentId, 'agentId', 'rig.updateSpringBone'));
      const target = (opts.jointIndex !== undefined && opts.jointIndex !== null)
        ? requireStrictInt(opts.jointIndex, 'jointIndex', 0, 10000, 'rig.updateSpringBone')
        : requireString(opts.boneName || opts.joint, 'jointIndex or boneName', 'rig.updateSpringBone');
      const basePatch = requireObject(opts.patch || opts.settings || opts, 'patch', 'rig.updateSpringBone');
      const patch = (opts.reset !== undefined && !('reset' in basePatch)) ? { ...basePatch, reset: opts.reset } : basePatch;
      const { updateVRMSpringBone } = await import('../animation/vrm-adapter.js');
      reqCtx.assertActive();
      return reqCtx.mutate('rig.updateSpringBone', () => {
        try {
          const res = updateVRMSpringBone(obj, target, patch);
          ctx.changed();
          return { agentId, ...res };
        } catch (err) {
          const msg = err?.message || String(err);
          if (/not found/i.test(msg)) throw new AgentError('E_NOT_FOUND', msg, '', 'rig.updateSpringBone');
          if (/must be|specify at least/i.test(msg)) throw invalidArg(msg, 'rig.updateSpringBone');
          throw normalizeDomainError(err, reqCtx, 'E_RIG_OP', 'rig.updateSpringBone');
        }
      }, { txMode: 'shallow', targetObjects: [obj] });
    },

    async resetSpringBones(reqCtx, agentId) {
      assertWritable(reqCtx, 'rig.resetSpringBones', 'rig');
      const obj = ctx.node(requireString(agentId, 'agentId', 'rig.resetSpringBones'));
      const { resetVRMSpringBones } = await import('../animation/vrm-adapter.js');
      reqCtx.assertActive();
      return reqCtx.mutate('rig.resetSpringBones', () => {
        const res = resetVRMSpringBones(obj);
        if (!res.reset) throw new AgentError('E_NOT_FOUND', 'Target object has no VRM SpringBoneManager.', '', 'rig.resetSpringBones');
        ctx.changed();
        return { agentId, ...res };
      }, { txMode: 'shallow', targetObjects: [obj] });
    },
  };
}

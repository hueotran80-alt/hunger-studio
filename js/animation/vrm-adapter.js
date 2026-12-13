/**
 * VRM 0.x / 1.0 Adapter for Web Blender Studio (zero DOM dependencies).
 * File: js/animation/vrm-adapter.js
 */
import * as THREE from 'three';
import { VRMLoaderPlugin, MToonMaterialLoaderPlugin, VRMUtils, VRMHumanBoneName, VRMExpressionPresetName } from '@pixiv/three-vrm';

const _registeredLoaders = new WeakSet();
let _defaultMToonNodeClass = null;

/** Registers MToonNodeMaterial (loaded lazily by Studio) without coupling WebGL embeds to TSL/WebGPU. */
export function setVRMNodeMaterialClass(cls) {
  _defaultMToonNodeClass = cls || null;
}
const clamp01 = (v) => (v > 0 ? (v < 1 ? v : 1) : 0);

const CORE_VRM_BONES = [
  ['hips', VRMHumanBoneName.Hips], ['spine', VRMHumanBoneName.Spine],
  ['neck', VRMHumanBoneName.Neck], ['head', VRMHumanBoneName.Head],
  ['leftShoulder', VRMHumanBoneName.LeftShoulder], ['leftArm', VRMHumanBoneName.LeftUpperArm],
  ['leftForearm', VRMHumanBoneName.LeftLowerArm], ['leftHand', VRMHumanBoneName.LeftHand],
  ['rightShoulder', VRMHumanBoneName.RightShoulder], ['rightArm', VRMHumanBoneName.RightUpperArm],
  ['rightForearm', VRMHumanBoneName.RightLowerArm], ['rightHand', VRMHumanBoneName.RightHand],
  ['leftUpLeg', VRMHumanBoneName.LeftUpperLeg], ['leftLeg', VRMHumanBoneName.LeftLowerLeg],
  ['leftFoot', VRMHumanBoneName.LeftFoot], ['leftToeBase', VRMHumanBoneName.LeftToes],
  ['rightUpLeg', VRMHumanBoneName.RightUpperLeg], ['rightLeg', VRMHumanBoneName.RightLowerLeg],
  ['rightFoot', VRMHumanBoneName.RightFoot], ['rightToeBase', VRMHumanBoneName.RightToes],
];

const FINGER_SPECS = [
  ['Thumb', ['ThumbMetacarpal', 'ThumbProximal', 'ThumbDistal']],
  ['Index', ['IndexProximal', 'IndexIntermediate', 'IndexDistal']],
  ['Middle', ['MiddleProximal', 'MiddleIntermediate', 'MiddleDistal']],
  ['Ring', ['RingProximal', 'RingIntermediate', 'RingDistal']],
  ['Pinky', ['LittleProximal', 'LittleIntermediate', 'LittleDistal']],
];

export function registerVRMLoader(gltfLoader, options = {}) {
  if (!gltfLoader || typeof gltfLoader.register !== 'function' || _registeredLoaders.has(gltfLoader)) return false;
  _registeredLoaders.add(gltfLoader);
  const nodeMatCls = options.useNodeMaterial === false ? null : (options.mtoonMaterialType || _defaultMToonNodeClass);
  gltfLoader.register((parser) => (
    nodeMatCls
      ? new VRMLoaderPlugin(parser, { mtoonMaterialPlugin: new MToonMaterialLoaderPlugin(parser, { materialType: nodeMatCls }) })
      : new VRMLoaderPlugin(parser)
  ));
  return true;
}

export function setupLoadedVRM(gltf) {
  const vrm = gltf?.userData?.vrm || null;
  if (!vrm || !vrm.scene) return null;
  VRMUtils.rotateVRM0(vrm);
  vrm.springBoneManager?.reset?.();
  const ud = (vrm.scene.userData = vrm.scene.userData || {});
  Object.defineProperty(ud, 'vrm', { value: vrm, writable: true, configurable: true, enumerable: false });
  ud.isVRM = true;
  ud.vrmVersion = vrm.meta?.metaVersion ?? (gltf?.parser?.json?.extensions?.VRMC_vrm ? '1' : '0');
  ud.vrmMetadata = vrm.meta || ud.vrmMetadata || null;
  vrm.scene.updateMatrixWorld?.(true);
  return vrm;
}

export function extractVRMHumanoidRig(vrm) {
  const bones = {};
  const fingers = {};
  const normalizedToRaw = new Map();
  const rawToNormalized = new Map();
  const humanoid = vrm?.humanoid;
  if (!humanoid) return { bones, extBoneMap: { fingers, twists: {}, jaw: null }, normalizedToRaw, rawToNormalized };

  const pickNode = (vrmBoneName) => {
    const norm = humanoid.getNormalizedBoneNode?.(vrmBoneName) || null;
    const raw = humanoid.getRawBoneNode?.(vrmBoneName) || null;
    if (norm) {
      norm.userData = norm.userData || {};
      norm.userData.isVRMNormalizedBone = true;
      if (raw) {
        normalizedToRaw.set(norm, raw);
        rawToNormalized.set(raw, norm);
      }
      return norm;
    }
    if (raw) {
      normalizedToRaw.set(raw, raw);
      rawToNormalized.set(raw, raw);
      return raw;
    }
    return null;
  };

  for (const [studioKey, vrmName] of CORE_VRM_BONES) {
    const node = pickNode(vrmName);
    if (node) bones[studioKey] = node;
  }
  const chest = pickNode(VRMHumanBoneName.Chest);
  const upperChest = pickNode(VRMHumanBoneName.UpperChest);
  if (chest && upperChest) {
    bones.spine1 = chest;
    bones.spine2 = upperChest;
  } else if (chest || upperChest) {
    bones.spine2 = chest || upperChest;
  }
  const jaw = pickNode(VRMHumanBoneName.Jaw);
  for (const side of ['left', 'right']) {
    for (const [studioFinger, vrmParts] of FINGER_SPECS) {
      for (let i = 0; i < 3; i += 1) {
        const node = pickNode(`${side}${vrmParts[i]}`);
        if (node) fingers[`${side}Hand${studioFinger}${i + 1}`] = node;
      }
    }
  }
  return { bones, extBoneMap: { fingers, twists: {}, jaw: jaw || null }, normalizedToRaw, rawToNormalized };
}

export function applyFaceWeightsToVRM(vrm, arkitWeights) {
  const em = vrm?.expressionManager;
  if (!em || !arkitWeights || typeof arkitWeights !== 'object') return 0;
  const w = (k) => clamp01(Number(arkitWeights[k]) || 0);
  const smile = 0.5 * (w('mouthSmileLeft') + w('mouthSmileRight'));
  const browDown = 0.5 * (w('browDownLeft') + w('browDownRight'));
  const sneer = 0.5 * (w('noseSneerLeft') + w('noseSneerRight'));
  const frown = 0.5 * (w('mouthFrownLeft') + w('mouthFrownRight'));
  const wide = 0.5 * (w('eyeWideLeft') + w('eyeWideRight'));
  const stretch = 0.5 * (w('mouthStretchLeft') + w('mouthStretchRight'));

  const presets = {
    [VRMExpressionPresetName.BlinkLeft]: w('eyeBlinkLeft'),
    [VRMExpressionPresetName.BlinkRight]: w('eyeBlinkRight'),
    [VRMExpressionPresetName.Aa]: w('jawOpen'),
    [VRMExpressionPresetName.Ih]: clamp01(Math.max(stretch, 0.5 * (w('mouthUpperUpLeft') + w('mouthUpperUpRight'))) * (1 - w('jawOpen') * 0.4)),
    [VRMExpressionPresetName.Ou]: clamp01(Math.max(w('mouthPucker'), w('mouthFunnel') * 0.7)),
    [VRMExpressionPresetName.Ee]: clamp01(smile * 0.65),
    [VRMExpressionPresetName.Oh]: clamp01(Math.max(w('mouthFunnel'), w('jawOpen') * 0.65)),
    [VRMExpressionPresetName.Happy]: smile,
    [VRMExpressionPresetName.Angry]: Math.max(browDown, sneer),
    [VRMExpressionPresetName.Sad]: Math.max(w('browInnerUp') * 0.7, frown),
    [VRMExpressionPresetName.Surprised]: clamp01(0.45 * w('browInnerUp') + 0.35 * wide + 0.3 * w('jawOpen')),
    [VRMExpressionPresetName.LookUp]: 0.5 * (w('eyeLookUpLeft') + w('eyeLookUpRight')),
    [VRMExpressionPresetName.LookDown]: 0.5 * (w('eyeLookDownLeft') + w('eyeLookDownRight')),
    [VRMExpressionPresetName.LookLeft]: 0.5 * (w('eyeLookOutLeft') + w('eyeLookInRight')),
    [VRMExpressionPresetName.LookRight]: 0.5 * (w('eyeLookInLeft') + w('eyeLookOutRight')),
  };
  if (!em.getExpression?.(VRMExpressionPresetName.BlinkLeft) && !em.getExpression?.(VRMExpressionPresetName.BlinkRight)) {
    presets[VRMExpressionPresetName.Blink] = 0.5 * (w('eyeBlinkLeft') + w('eyeBlinkRight'));
  }

  let count = 0;
  const setIfPresent = (name, val) => {
    if (em.getExpression && !em.getExpression(name)) return;
    em.setValue(name, clamp01(val));
    count += 1;
  };
  for (const [presetName, val] of Object.entries(presets)) setIfPresent(presetName, val);
  for (const [rawName, rawVal] of Object.entries(arkitWeights)) {
    if (!(rawName in presets) && Number.isFinite(Number(rawVal))) setIfPresent(rawName, Number(rawVal));
  }
  if (count > 0) em.update?.();
  return count;
}

export function updateVRMRuntime(root, deltaSec, { resetSpring = false } = {}) {
  const vrm = root?.userData?.vrm;
  if (!vrm || typeof vrm.update !== 'function') return false;
  if (resetSpring) vrm.springBoneManager?.reset?.();
  vrm.update(Math.max(0, Math.min(0.1, Number(deltaSec) || 0)));
  return true;
}

export function collectVRMRoots(target) {
  const out = [];
  if (!target) return out;
  const seen = new Set();
  const visit = (obj) => {
    const vrm = obj?.userData?.vrm;
    if (vrm && !seen.has(vrm)) {
      seen.add(vrm);
      out.push({ root: obj, vrm });
    }
  };
  if (typeof target.traverse === 'function') target.traverse(visit);
  else visit(target);
  return out;
}

export function prepareVRMExportMaterials(target) {
  const saved = [];
  const tempMats = [];
  const convertMat = (mat) => {
    const isMToon = Boolean(mat && (mat.isMToonMaterial || mat.isMToonNodeMaterial || mat.type === 'MToonMaterial' || mat.type === 'MToonNodeMaterial' || mat.userData?.vrmMaterialProperties));
    if (!isMToon) return mat;
    const u = mat.uniforms || {};
    const std = new THREE.MeshStandardMaterial({
      name: mat.name || '',
      color: (mat.color?.isColor ? mat.color.clone() : (u.litFactor?.value?.isColor ? u.litFactor.value.clone() : new THREE.Color(1, 1, 1))),
      map: mat.map || u.map?.value || null,
      normalMap: mat.normalMap || u.normalMap?.value || null,
      normalScale: (mat.normalScale?.isVector2 ? mat.normalScale.clone() : new THREE.Vector2(1, 1)),
      emissive: (mat.emissive?.isColor ? mat.emissive.clone() : (u.emissive?.value?.isColor ? u.emissive.value.clone() : new THREE.Color(0, 0, 0))),
      emissiveIntensity: Number.isFinite(mat.emissiveIntensity) ? mat.emissiveIntensity : (Number.isFinite(u.emissiveIntensity?.value) ? u.emissiveIntensity.value : 1),
      emissiveMap: mat.emissiveMap || u.emissiveMap?.value || null,
      transparent: Boolean(mat.transparent),
      opacity: Number.isFinite(mat.opacity) ? mat.opacity : (Number.isFinite(u.opacity?.value) ? u.opacity.value : 1),
      alphaTest: Number.isFinite(mat.alphaTest) ? mat.alphaTest : 0,
      side: mat.side ?? THREE.FrontSide,
      roughness: 0.9,
      metalness: 0.0,
    });
    tempMats.push(std);
    return std;
  };
  if (target && typeof target.traverse === 'function') {
    target.traverse((node) => {
      if (!node.isMesh || !node.material) return;
      if (Array.isArray(node.material)) {
        const next = node.material.map(convertMat);
        if (next.some((m, i) => m !== node.material[i])) {
          saved.push([node, node.material]);
          node.material = next;
        }
      } else {
        const next = convertMat(node.material);
        if (next !== node.material) {
          saved.push([node, node.material]);
          node.material = next;
        }
      }
    });
  }
  let restored = false;
  return () => {
    if (restored) return;
    restored = true;
    for (let i = saved.length - 1; i >= 0; i -= 1) saved[i][0].material = saved[i][1];
    for (const m of tempMats) { try { m.dispose(); } catch (_) { /* ignore */ } }
  };
}

export function bakeVRMNormalizedToRawTrack(vrm, clip) {
  const humanoid = vrm?.humanoid;
  if (!humanoid || !clip?.tracks?.length) return clip;
  const normLookup = new Map();
  const pairs = [];
  for (const bName of Object.values(VRMHumanBoneName)) {
    const norm = humanoid.getNormalizedBoneNode?.(bName);
    const raw = humanoid.getRawBoneNode?.(bName);
    if (!norm || !raw) continue;
    pairs.push({ bName, norm, raw });
    if (norm !== raw && norm.name) {
      const entry = { bName, norm, raw };
      normLookup.set(norm.name, entry);
      normLookup.set(THREE.PropertyBinding.sanitizeNodeName(norm.name), entry);
    }
  }
  const normalizedTracks = [];
  const passthroughTracks = [];
  const drivenByRaw = new Map();
  for (const track of clip.tracks) {
    let parsed = null;
    try { parsed = THREE.PropertyBinding.parseTrackName(track.name); } catch (_) { parsed = null; }
    const hit = parsed?.nodeName ? normLookup.get(parsed.nodeName) : null;
    if (hit && (parsed.propertyName === 'quaternion' || parsed.propertyName === 'position')) {
      normalizedTracks.push(track);
      let slot = drivenByRaw.get(hit.bName);
      if (!slot) {
        slot = { raw: hit.raw, hasQuat: false, hasPos: false, quatValues: [], posValues: [], prevQuat: null };
        drivenByRaw.set(hit.bName, slot);
      }
      if (parsed.propertyName === 'quaternion') slot.hasQuat = true;
      if (parsed.propertyName === 'position') slot.hasPos = true;
    } else {
      passthroughTracks.push(track);
    }
  }
  if (normalizedTracks.length === 0) return clip;

  const rawTimes = [];
  for (const tr of normalizedTracks) {
    for (let i = 0; i < tr.times.length; i += 1) rawTimes.push(tr.times[i]);
  }
  rawTimes.sort((a, b) => a - b);
  const times = [];
  for (const t of rawTimes) {
    if (times.length === 0 || Math.abs(t - times[times.length - 1]) > 1e-6) times.push(t);
  }
  if (times.length === 0) return clip;

  const snap = (nodes) => nodes.map((n) => [n, n.position.clone(), n.quaternion.clone(), n.scale.clone()]);
  const restorePose = (arr) => {
    for (const [n, p, q, s] of arr) { n.position.copy(p); n.quaternion.copy(q); n.scale.copy(s); }
  };
  const savedNorm = snap(pairs.map((p) => p.norm));
  const savedRaw = snap(pairs.map((p) => p.raw));
  const prevAuto = humanoid.autoUpdateHumanBones;
  humanoid.autoUpdateHumanBones = true;

  const sampleClip = new THREE.AnimationClip(`${clip.name}_normSample`, Math.max(clip.duration || 0, times[times.length - 1], 1e-4), normalizedTracks, clip.blendMode);
  const mixer = new THREE.AnimationMixer(vrm.scene);
  const action = mixer.clipAction(sampleClip);
  action.setLoop(THREE.LoopOnce, 1);
  action.clampWhenFinished = true;
  action.play();
  try {
    for (let i = 0; i < times.length; i += 1) {
      action.paused = false;
      action.enabled = true;
      mixer.setTime(times[i]);
      humanoid.update();
      for (const slot of drivenByRaw.values()) {
        if (slot.hasQuat) {
          const q = slot.raw.quaternion.clone().normalize();
          if (slot.prevQuat && slot.prevQuat.dot(q) < 0) q.set(-q.x, -q.y, -q.z, -q.w);
          slot.prevQuat = q;
          slot.quatValues.push(q.x, q.y, q.z, q.w);
        }
        if (slot.hasPos) {
          const p = slot.raw.position;
          slot.posValues.push(p.x, p.y, p.z);
        }
      }
    }
  } finally {
    action.stop();
    mixer.stopAllAction();
    mixer.uncacheRoot(vrm.scene);
    humanoid.autoUpdateHumanBones = prevAuto;
    restorePose(savedNorm);
    restorePose(savedRaw);
    vrm.scene.updateMatrixWorld?.(true);
  }

  const bakedTracks = [];
  for (const slot of drivenByRaw.values()) {
    if (slot.hasPos && slot.posValues.length === times.length * 3) {
      bakedTracks.push(new THREE.VectorKeyframeTrack(`${slot.raw.name}.position`, times, slot.posValues));
    }
    if (slot.hasQuat && slot.quatValues.length === times.length * 4) {
      bakedTracks.push(new THREE.QuaternionKeyframeTrack(`${slot.raw.name}.quaternion`, times, slot.quatValues));
    }
  }
  for (const tr of passthroughTracks) bakedTracks.push(tr);
  return new THREE.AnimationClip(clip.name, clip.duration, bakedTracks, clip.blendMode);
}

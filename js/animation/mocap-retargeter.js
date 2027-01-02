/**
 * Web Blender Studio - High-Precision Mocap Retargeter Engine
 * File: js/animation/mocap-retargeter.js
 *
 * Maps 3D skeletal motion capture data (MediaPipe 3D metric joints)
 * onto rigged humanoid characters (Mixamo, Blender Rigify, glTF humanoids).
 *
 * Upgraded Anti-Distortion & Full-Body Retargeting Pipeline:
 * - Pure horizontal Yaw alignment (autoAlignQ around world +Y) so world gravity
 *   is never tilted by camera pitch or bind-pose spine lean.
 * - Dominant clip orientation estimation using circular median across all
 *   frames (immune to dark fade-in frames at video start).
 * - Combined hip + shoulder torso basis so single-hip depth jitter never spins
 *   the pelvis.
 * - Upright-stabilized pelvis (~28% of torso lean) + multi-bone spine
 *   distribution (Spine, Spine1, Spine2/Chest) + subtle clavicle & head motion.
 * - Anatomical limb constraints: depth-jitter damping, anti-crossover leg
 *   corridor (prevents scissor/knock-kneed legs), knee/elbow hinge limits, and
 *   pure swing limb solving (eliminates collinear T-pose twist explosions).
 * - Proper parent-space root translation via inverse parent matrixWorld
 *   (supports 0.01x scaled & ±90° rotated Mixamo GLBs) + automatic floor
 *   grounding so feet stay planted on the ground instead of floating.
 * - Zero-phase forward-backward SLERP smoothing & quaternion hemisphere
 *   continuity (prevents 360° interpolation flips).
 */

import { uniqueClipName } from './clip-targets.js';
import * as THREE from 'three';
import { median as medianOf } from './mocap-math.js';
import {
  initMocapKernel,
  isMocapKernelReady,
  applyFootLockWasm,
  retargetHumanoidWasm,
} from './mocap-kernel-bridge.js';
import { solveHandAndFingerTracks, applyTwistDistribution } from './hand-solver.js';
import { solveFaceAndExpressionTracks, collectFaceMorphBindings } from './face-solver.js';
import {
  extractVRMHumanoidRig,
  applyFaceWeightsToVRM,
  bakeVRMNormalizedToRawTrack,
} from './vrm-runtime.js';
import { exportClipToBVH } from './bvh-exporter.js';
import { exportClipToFBX } from './fbx-exporter.js';

const _Y_AXIS = new THREE.Vector3(0, 1, 0);
const _BIND_POSE_CACHE = new WeakMap();
const isRigBoneNode = (o) => Boolean(o && (o.isBone || o.userData?.isVRMNormalizedBone));

/**
 * Convert raw MediaPipe world landmarks (+Y down, +Z away from viewer) to
 * Three.js world space (+Y up, +Z toward viewer) if not already Y-up.
 */
function _normalizeFramesYUp(frames) {
  if (!Array.isArray(frames) || frames.length === 0) return frames;
  const torsoDys = [];
  const legDys = [];
  for (let i = 0; i < frames.length; i++) {
    const f = frames[i];
    if (!f) continue;
    const ls = f.leftShoulder;
    const rs = f.rightShoulder;
    const lh = f.leftHip;
    const rh = f.rightHip;
    const la = f.leftAnkle;
    if (ls && rs && lh && rh) {
      torsoDys.push(0.5 * (ls[1] + rs[1]) - 0.5 * (lh[1] + rh[1]));
    }
    if (lh && la) {
      legDys.push(lh[1] - la[1]);
    }
  }
  const medTorso = torsoDys.length ? medianOf(torsoDys) : 1;
  const medLeg = legDys.length ? medianOf(legDys) : 1;
  if (!(medTorso < -0.05 || medLeg < -0.05)) {
    return frames;
  }

  return frames.map((f) => {
    if (!f) return f;
    const out = {};
    for (const key of Object.keys(f)) {
      const val = f[key];
      if (Array.isArray(val) && val.length >= 3) {
        out[key] = [val[0], -val[1], -val[2]];
      } else {
        out[key] = val;
      }
    }
    for (const extra of ['leftHeel', 'rightHeel']) {
      if (!(extra in out) && Array.isArray(f[extra]) && f[extra].length >= 3) {
        Object.defineProperty(out, extra, {
          value: [f[extra][0], -f[extra][1], -f[extra][2]],
          enumerable: false,
          configurable: true,
          writable: true,
        });
      }
    }
    return out;
  });
}

function signedAngleXZ(a, b) {
  const crossY = a.z * b.x - a.x * b.z;
  const dot = a.x * b.x + a.z * b.z;
  return Math.atan2(crossY, dot);
}

function v3(arr) {
  if (!arr || arr.length < 3) return new THREE.Vector3();
  return new THREE.Vector3(Number(arr[0]) || 0, Number(arr[1]) || 0, Number(arr[2]) || 0);
}

export class MocapRetargeter {
  constructor(engine, sceneManager, timelineEngine = null) {
    this.engine = engine;
    this.sceneManager = sceneManager;
    this.timelineEngine = timelineEngine;

    this.character = null;
    this.mixer = null;
    this.action = null;
    this.currentClip = null;
    this.mocapData = null;
    this.isPlaying = false;
    this.boneMap = new Map();
    this.lastAlignment = null;

    // Bind pose cache: retargeting must always start from the original rest
    // pose, otherwise a previously applied mocap take leaks into the next one.
    this._bindCharacter = null;
    this._bindQuats = null;
    this._bindPositions = null;
    this._vrmNormalizedToRaw = null;
    this._vrmRawToNormalized = null;
    this._vrmFaceData = null;

    // Bind update to engine render loop
    this._onEngineBeforeRender = (delta) => this._update({ delta });
    if (this.engine && typeof this.engine.addRenderCallback === 'function') {
      this.engine.addRenderCallback(this._onEngineBeforeRender, { isActive: () => this.isPlaying });
    }

    // Mocap WASM kernel initializes lazily during retarget/tracking.
  }

  /**
   * Scans a character hierarchy and identifies semantic humanoid bones.
   * Prioritizes exact stripped name matches and excludes finger/end bones.
   */
  _mapBones(root) {
    this.boneMap.clear();
    this._vrmNormalizedToRaw = null;
    this._vrmRawToNormalized = null;

    if (root?.userData?.vrm) {
      const vrmRig = extractVRMHumanoidRig(root.userData.vrm);
      this._vrmNormalizedToRaw = vrmRig.normalizedToRaw;
      this._vrmRawToNormalized = vrmRig.rawToNormalized;
      if (vrmRig.bones?.hips) {
        for (const [k, bone] of Object.entries(vrmRig.bones)) {
          this.boneMap.set(k, bone);
        }
        this.extBoneMap = vrmRig.extBoneMap || { fingers: {}, twists: {}, jaw: null };
        return vrmRig.bones;
      }
    }

    const allBones = [];

    root.traverse((child) => {
      if (isRigBoneNode(child)) {
        allBones.push(child);
      }
    });

    // Prefer Rigify DEF- deformation bones over ORG-/MCH-/control bones when stripped names collide
    const deformPriority = (rawName) => {
      const s = String(rawName || '');
      if (/^def[_:-]/i.test(s)) return 0;
      if (/^(?:org|mch|ctrl|tgt|cs)[_:-]/i.test(s)) return 2;
      return 1;
    };
    const sortedBones = [...allBones].sort((a, b) => deformPriority(a.name) - deformPriority(b.name));

    const stripName = (raw) => {
      let s = String(raw || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g,'');
      s = s.replace(/^(mixamorig[_:-]?|armature[_:-]?|valvebiped[_:-]?bip01[_:-]?|bip01[_:-]?|def[_:-]?|org[_:-]?|mch[_:-]?|chr[_:-]?|cc(base|game)[_:-]?|rl[_:-]?)/i, '');
      s = s.replace(/[^a-z0-9]/g, '');
      // Rigify spine.001 / spine.002 / spine.003 normalization -> spine1 / spine2
      s = s.replace(/^spine00([1-6])$/, 'spine$1');
      // VRM / VRoid humanoid names: J_Bip_C_Hips, J_Bip_L_UpperArm, J_Sec_*.
      // The side letter becomes a SUFFIX so the existing aliases keep working
      // ("upperarml", "handl", "footl" …) instead of losing the left/right side.
      s = s.replace(/^j(bip|sec|adj)([cslr])([a-z].*)$/, (m, kind, side, rest) =>
        (side === 'c' ? rest : `${rest}${side}`));
      // Portuguese anatomy names may carry an abbreviated or full
      // left/right suffix. Normalize only whole names, never rename joints.
      const part = s.match(/^(ombro|braco|antebraco|mao|coxa|canela|perna|pe)(e|d|esquerd[ao]|direit[ao])$/);
      if (part) {
        const base = {ombro:'shoulder',braco:'arm',antebraco:'forearm',mao:'hand',
          coxa:'thigh',canela:'shin',perna:'leg',pe:'foot'}[part[1]];
        return (part[2].startsWith('e') ? 'left' : 'right') + base;
      }
      return s;
    };

    const isFingerOrEnd = (clean) =>
      /thumb|index|middle|ring|pinky|little|toeend|headtopend|eye|jaw|roll|twist|pectoral|breast|carpal|metacarpal/i.test(clean);

    const aliases = {
      hips: ['hips', 'pelvis', 'hip', 'rootpelvis', 'quadril'],
      spine: ['spine', 'waist', 'abdomen', 'abdomenlower', 'torso', 'coluna'],
      spine1: ['spine1', 'spine01', 'chest1', 'abdomenupper', 'chestlower'],
      spine2: ['spine2', 'spine02', 'spine03', 'spine3', 'chest', 'upperchest', 'chestupper', 'peito'],
      neck: ['neck', 'neck01', 'neck1', 'necklower', 'pescoco'],
      head: ['head', 'cabeca'],
      leftShoulder: ['leftshoulder', 'claviclel', 'shoulderl', 'lshoulder', 'lclavicle', 'lcollar', 'leftcollar'],
      leftArm: ['leftarm', 'leftupperarm', 'upperarml', 'arml', 'lupperarm', 'larm', 'lshldrbend', 'lshldr', 'leftshldr'],
      leftForearm: ['leftforearm', 'leftlowerarm', 'lowerarml', 'forearml', 'llowerarm', 'lforearm', 'lforearmbend'],
      leftHand: ['lefthand', 'handl', 'wristl', 'lhand', 'lwrist'],
      rightShoulder: ['rightshoulder', 'clavicler', 'shoulderr', 'rshoulder', 'rclavicle', 'rcollar', 'rightcollar'],
      rightArm: ['rightarm', 'rightupperarm', 'upperarmr', 'armr', 'rupperarm', 'rarm', 'rshldrbend', 'rshldr', 'rightshldr'],
      rightForearm: ['rightforearm', 'rightlowerarm', 'lowerarmr', 'forearmr', 'rlowerarm', 'rforearm', 'rforearmbend'],
      rightHand: ['righthand', 'handr', 'wristr', 'rhand', 'rwrist'],
      leftUpLeg: ['leftupleg', 'leftthigh', 'thighl', 'upperlegl', 'lupleg', 'lthigh', 'leftupperleg', 'lthighbend'],
      leftLeg: ['leftleg', 'leftcalf', 'calfl', 'lowerlegl', 'shinl', 'lleg', 'lcalf', 'lshin', 'leftshin', 'leftlowerleg'],
      leftFoot: ['leftfoot', 'footl', 'anklel', 'lfoot', 'lankle'],
      leftToeBase: ['lefttoebase', 'lefttoe', 'toebasel', 'toel', 'ltoe', 'ltoebase', 'balll', 'leftball', 'toebase_l', 'lmetatarsals'],
      rightUpLeg: ['rightupleg', 'rightthigh', 'thighr', 'upperlegr', 'rupleg', 'rthigh', 'rightupperleg', 'rthighbend'],
      rightLeg: ['rightleg', 'rightcalf', 'calfr', 'lowerlegr', 'shinr', 'rleg', 'rcalf', 'rshin', 'rightshin', 'rightlowerleg'],
      rightFoot: ['rightfoot', 'footr', 'ankler', 'rfoot', 'rankle'],
      rightToeBase: ['righttoebase', 'righttoe', 'toebaser', 'toer', 'rtoe', 'rtoebase', 'ballr', 'rightball', 'toebase_r', 'rmetatarsals'],
    };

    const mapped = {};
    const usedBones = new Set();

    // Hierarchical spine solver for numbered spine chains without a bare `spine` bone
    // (UE5 `spine_01..03/05`, Rigify `DEF-spine.001..003`, CC4 `Spine01..02` without Waist):
    // Prevents `spine_01` from claiming `spine1` and `spine_03` from inverting into `spine`.
    const boneDepth = (bone) => {
      let d = 0;
      let p = bone.parent;
      while (p && p !== root) { d++; p = p.parent; }
      return d;
    };
    const hasBareSpine = sortedBones.some((b) => {
      const c = stripName(b.name);
      return !isFingerOrEnd(c) && aliases.spine.includes(c);
    });
    if (!hasBareSpine) {
      const numberedSpines = sortedBones
        .map((b) => ({ bone: b, clean: stripName(b.name), depth: boneDepth(b) }))
        .filter((x) => !isFingerOrEnd(x.clean))
        .map((x) => {
          const m = x.clean.match(/^spine0*([1-9]\d*)$/);
          return m ? { ...x, idx: parseInt(m[1], 10) } : null;
        })
        .filter(Boolean)
        .sort((a, b) => (a.depth - b.depth) || (a.idx - b.idx));
      if (numberedSpines.length >= 3) {
        mapped.spine = numberedSpines[0].bone;
        mapped.spine1 = numberedSpines[1].bone;
        mapped.spine2 = numberedSpines[numberedSpines.length - 1].bone;
      } else if (numberedSpines.length === 2) {
        mapped.spine = numberedSpines[0].bone;
        mapped.spine2 = numberedSpines[1].bone;
      } else if (numberedSpines.length === 1) {
        mapped.spine = numberedSpines[0].bone;
      }
      for (const k of ['spine', 'spine1', 'spine2']) {
        if (mapped[k]) {
          usedBones.add(mapped[k]);
          this.boneMap.set(k, mapped[k]);
        }
      }
    }

    // Pass 1: exact stripped match
    for (const [key, aliasList] of Object.entries(aliases)) {
      if (mapped[key]) continue;
      for (const bone of sortedBones) {
        if (usedBones.has(bone)) continue;
        const clean = stripName(bone.name);
        if (isFingerOrEnd(clean)) continue;
        if (aliasList.includes(clean)) {
          mapped[key] = bone;
          usedBones.add(bone);
          this.boneMap.set(key, bone);
          break;
        }
      }
    }

    // Pass 2: substring match for any remaining unmapped keys
    for (const [key, aliasList] of Object.entries(aliases)) {
      if (mapped[key]) continue;
      for (const bone of sortedBones) {
        if (usedBones.has(bone)) continue;
        const clean = stripName(bone.name);
        if (isFingerOrEnd(clean)) continue;
        if (aliasList.some((a) => clean.includes(a))) {
          mapped[key] = bone;
          usedBones.add(bone);
          this.boneMap.set(key, bone);
          break;
        }
      }
    }

    // Pass 3: some rigs only expose twist bones for the neck (Character Creator
    // ships CC_Base_NeckTwist01/02). A twist bone is a worse anchor than a
    // clean neck bone but far better than leaving the head un-driven.
    if (!mapped.neck) {
      for (const bone of sortedBones) {
        if (usedBones.has(bone)) continue;
        const clean = stripName(bone.name);
        if (clean.includes('neck') && /twist/i.test(bone.name)) {
          mapped.neck = bone;
          usedBones.add(bone);
          this.boneMap.set('neck', bone);
          break;
        }
      }
    }

    // Fallback child discovery for ToeBase when naming differs
    if (!mapped.leftToeBase && mapped.leftFoot) {
      const toe = this._findToeBone(mapped.leftFoot);
      if (toe && !usedBones.has(toe)) {
        mapped.leftToeBase = toe;
        usedBones.add(toe);
        this.boneMap.set('leftToeBase', toe);
      }
    }
    if (!mapped.rightToeBase && mapped.rightFoot) {
      const toe = this._findToeBone(mapped.rightFoot);
      if (toe && !usedBones.has(toe)) {
        mapped.rightToeBase = toe;
        usedBones.add(toe);
        this.boneMap.set('rightToeBase', toe);
      }
    }

    this.extBoneMap = this._mapExtendedBones(sortedBones, usedBones, stripName);

    return mapped;
  }

  _mapExtendedBones(allBones, usedBones, stripName) {
    const fingers = {};
    const twists = {};
    let jaw = null;

    const matchSide = (rawName, clean) => {
      if (/(^|[^a-z])(left|l)([^a-z]|$)/i.test(rawName) || clean.startsWith('left') || clean.startsWith('lhand') || /(l$|\d+l$)/.test(clean)) {
        return 'left';
      }
      if (/(^|[^a-z])(right|r)([^a-z]|$)/i.test(rawName) || clean.startsWith('right') || clean.startsWith('rhand') || /(r$|\d+r$)/.test(clean)) {
        return 'right';
      }
      return null;
    };

    const fingerNames = ['Thumb', 'Index', 'Middle', 'Ring', 'Pinky'];
    for (const bone of allBones) {
      if (usedBones.has(bone)) continue;
      const raw = bone.name || '';
      const clean = stripName(raw);
      if (!jaw && (clean === 'jaw' || clean === 'jawbone' || clean === 'chin')) {
        jaw = bone;
        usedBones.add(bone);
        continue;
      }
      if (/end|tip|metacarpal|carpal/i.test(clean)) continue;
      const side = matchSide(raw, clean);
      if (!side) continue;

      if (/twist|roll/i.test(clean)) {
        if (/forearm|lowerarm/.test(clean) && !twists[`${side}ForearmTwist`]) {
          twists[`${side}ForearmTwist`] = bone;
          usedBones.add(bone);
        } else if (/upperarm|arm/.test(clean) && !twists[`${side}ArmTwist`]) {
          twists[`${side}ArmTwist`] = bone;
          usedBones.add(bone);
        } else if (/upleg|thigh|upperleg/.test(clean) && !twists[`${side}UpLegTwist`]) {
          twists[`${side}UpLegTwist`] = bone;
          usedBones.add(bone);
        }
        continue;
      }

      for (const fName of fingerNames) {
        const lower = fName.toLowerCase();
        if (!clean.includes(lower) && !(fName === 'Pinky' && clean.includes('little'))) continue;
        const m = clean.match(/(?:thumb|index|middle|ring|pinky|little)0?([1-3])/);
        if (m) {
          const segIdx = m[1];
          const key = `${side}Hand${fName}${segIdx}`;
          if (!fingers[key]) {
            fingers[key] = bone;
            usedBones.add(bone);
          }
          break;
        }
      }
    }

    return { fingers, twists, jaw };
  }

  /**
   * Inspect any scene character (SkinnedMesh, rigged Group, or static unrigged mesh)
   * and produce a standardized readiness & quality report for AI Mocap retargeting.
   */
  diagnoseRig(character) {
    if (!character) {
      return {
        hasSkeleton: false,
        totalBones: 0,
        standard: 'None',
        restPose: 'Unknown',
        mappedCore: 0,
        maxCore: 22,
        criticalMatched: 0,
        criticalTotal: 14,
        missingCritical: [],
        fingerBones: 0,
        twistBones: 0,
        hasJaw: false,
        faceMorphs: 0,
        score: 0,
        grade: 'Needs Auto-Rig',
        needsAutoRig: true,
        mappedKeys: [],
      };
    }

    const allBones = [];
    let skinnedMeshCount = 0;
    let staticMeshCount = 0;
    character.traverse((child) => {
      if (isRigBoneNode(child)) allBones.push(child);
      if (child.isSkinnedMesh) skinnedMeshCount++;
      else if (child.isMesh) staticMeshCount++;
    });

    const morphBindings = collectFaceMorphBindings(character);
    const vrmExprCount = character.userData?.vrm?.expressionManager?.expressions?.length || 0;
    const faceMorphs = Math.max(new Set(morphBindings.map((b) => b.morphName)).size, vrmExprCount);

    if (allBones.length === 0) {
      return {
        hasSkeleton: false,
        totalBones: 0,
        skinnedMeshCount,
        staticMeshCount,
        standard: 'Unrigged Mesh',
        restPose: 'Static',
        mappedCore: 0,
        maxCore: 22,
        criticalMatched: 0,
        criticalTotal: 14,
        missingCritical: [
          'hips', 'spine', 'head',
          'leftArm', 'leftForearm', 'leftHand',
          'rightArm', 'rightForearm', 'rightHand',
          'leftUpLeg', 'leftLeg', 'leftFoot',
          'rightUpLeg', 'rightLeg', 'rightFoot',
        ],
        fingerBones: 0,
        twistBones: 0,
        hasJaw: false,
        faceMorphs,
        score: 0,
        grade: 'Needs Auto-Rig',
        needsAutoRig: true,
        mappedKeys: [],
      };
    }

    const prevMap = new Map(this.boneMap);
    const prevExt = this.extBoneMap;
    const prevNormToRaw = this._vrmNormalizedToRaw;
    const prevRawToNorm = this._vrmRawToNormalized;
    const mapped = this._mapBones(character);
    const ext = this.extBoneMap || { fingers: {}, twists: {}, jaw: null };
    this.boneMap = prevMap;
    this.extBoneMap = prevExt;
    this._vrmNormalizedToRaw = prevNormToRaw;
    this._vrmRawToNormalized = prevRawToNorm;

    const names = allBones.map((b) => String(b.name || ''));
    let standard = 'Custom Humanoid';
    if (character.userData?.vrm) standard = character.userData.vrmVersion === '0' ? 'VRM 0.x' : 'VRM 1.0';
    else if (names.some((n) => /^mixamorig/i.test(n))) standard = 'Mixamo';
    else if (names.some((n) => /^j_bip_/i.test(n))) standard = 'VRM / VRoid';
    else if (names.some((n) => /^cc_base_/i.test(n))) standard = 'Character Creator';
    else if (names.some((n) => /^def[-_]/i.test(n))) standard = 'Blender Rigify';
    else if (names.some((n) => /^(?:pelvis|thigh_l|upperarm_l|spine_01)$/i.test(n))) standard = 'Unreal Engine';
    else if (names.some((n) => /^(?:lshldrbend|rshldrbend|abdomenlower|lthighbend)$/i.test(n))) standard = 'Daz3D Genesis';
    else if (names.some((n) => /^rl_/i.test(n))) standard = 'AccuRIG / ActorCore';
    else if (names.some((n) => /^valvebiped/i.test(n))) standard = 'Valve Biped';
    else if (
      mapped.hips && mapped.leftArm && mapped.rightArm &&
      Object.keys(ext.fingers || {}).length >= 20 &&
      Object.keys(ext.twists || {}).length >= 2
    ) {
      standard = 'Studio Pro Humanoid';
    } else if (mapped.hips && mapped.leftArm && mapped.leftUpLeg) {
      standard = 'Standard Humanoid';
    }

    const criticalKeys = [
      'hips', 'spine', 'head',
      'leftArm', 'leftForearm', 'leftHand',
      'rightArm', 'rightForearm', 'rightHand',
      'leftUpLeg', 'leftLeg', 'leftFoot',
      'rightUpLeg', 'rightLeg', 'rightFoot',
    ];
    const missingCritical = criticalKeys.filter((k) => !mapped[k]);
    const criticalMatched = criticalKeys.length - missingCritical.length;
    const mappedKeys = Object.keys(mapped);
    const mappedCore = mappedKeys.length;
    const fingerBones = Object.keys(ext.fingers || {}).length;
    const twistBones = Object.keys(ext.twists || {}).length;
    const hasJaw = Boolean(ext.jaw);

    // Measure rest pose (T-Pose vs A-Pose) from Left/Right Arm -> Forearm angle
    let restPose = 'Standard';
    character.updateMatrixWorld(true);
    const armAngles = [];
    for (const [aKey, fKey] of [['leftArm', 'leftForearm'], ['rightArm', 'rightForearm']]) {
      const bA = mapped[aKey];
      const bF = mapped[fKey];
      if (!bA || !bF) continue;
      const pA = bA.getWorldPosition(new THREE.Vector3());
      const pF = bF.getWorldPosition(new THREE.Vector3());
      const v = pF.sub(pA);
      const horiz = Math.hypot(v.x, v.z);
      if (horiz > 1e-4) {
        armAngles.push(THREE.MathUtils.radToDeg(Math.atan2(-v.y, horiz)));
      }
    }
    if (armAngles.length > 0) {
      const avgDrop = armAngles.reduce((s, a) => s + a, 0) / armAngles.length;
      if (avgDrop < 16) restPose = 'T-Pose';
      else if (avgDrop <= 62) restPose = 'A-Pose';
      else restPose = 'Arms-Down';
    }

    // Readiness score (0..100):
    // 65 pts critical body joints, 15 pts secondary core (spine1/2, neck, clavicles, toes),
    // 10 pts fingers, 5 pts twist helpers, 5 pts face blendshapes/jaw
    const secondaryMatched = Math.max(0, mappedCore - criticalMatched);
    let score = Math.round(
      (criticalMatched / criticalKeys.length) * 65 +
      Math.min(1, secondaryMatched / 7) * 15 +
      Math.min(1, fingerBones / 24) * 10 +
      Math.min(1, twistBones / 4) * 5 +
      Math.min(1, (faceMorphs >= 4 ? 1 : (hasJaw ? 0.5 : 0))) * 5
    );
    if (!mapped.hips) score = Math.min(score, 20);
    score = THREE.MathUtils.clamp(score, 0, 100);

    const needsAutoRig = !mapped.hips || criticalMatched < 10;
    let grade = 'Needs Auto-Rig';
    if (!needsAutoRig) {
      if (score >= 90) grade = 'Pro';
      else if (score >= 75) grade = 'Good';
      else grade = 'Basic';
    }

    return {
      hasSkeleton: true,
      totalBones: allBones.length,
      skinnedMeshCount,
      staticMeshCount,
      standard,
      restPose,
      mappedCore,
      maxCore: 22,
      criticalMatched,
      criticalTotal: criticalKeys.length,
      missingCritical,
      fingerBones,
      twistBones,
      hasJaw,
      faceMorphs,
      score,
      grade,
      needsAutoRig,
      mappedKeys,
    };
  }

  static diagnoseRig(character) {
    const tmp = new MocapRetargeter(null, null, null);
    return tmp.diagnoseRig(character);
  }

  /**
   * Measure torso & thigh capsule radii directly from SkinnedMesh bind vertices
   * so self-collision avoidance in Rust adapts accurately to slim or bulky avatars.
   */
  _measureCharacterLimbRadii(character, bones, restWorldPositions) {
    const defaults = { torsoRadius: 0.145, thighRadius: 0.085 };
    if (!character || !bones) return defaults;

    const spineBone = bones.spine1 || bones.spine || bones.hips;
    const upBone = bones.spine2 || bones.neck;
    const thighBone = bones.leftUpLeg;
    const shinBone = bones.leftLeg;

    const spineA = spineBone ? restWorldPositions.get(spineBone.name) : null;
    const spineB = upBone ? restWorldPositions.get(upBone.name) : null;
    const thighA = thighBone ? restWorldPositions.get(thighBone.name) : null;
    const thighB = shinBone ? restWorldPositions.get(shinBone.name) : null;
    if (!spineA && !thighA) return defaults;

    const toRaw = (b) => (b && this._vrmNormalizedToRaw?.get(b)) || b;
    const torsoBones = new Set([bones.spine, bones.spine1, bones.spine2].filter(Boolean).map(toRaw));
    const leftThighRaw = toRaw(bones.leftUpLeg);
    const rightThighRaw = toRaw(bones.rightUpLeg);
    const thighBones = new Set([leftThighRaw, rightThighRaw].filter(Boolean));

    const torsoDists = [];
    const thighDists = [];
    const vTmp = new THREE.Vector3();
    const pClosest = new THREE.Vector3();

    const segDist = (pt, a, b) => {
      const abX = b.x - a.x;
      const abY = b.y - a.y;
      const abZ = b.z - a.z;
      const l2 = abX * abX + abY * abY + abZ * abZ;
      if (l2 < 1e-8) return pt.distanceTo(a);
      const t = THREE.MathUtils.clamp(((pt.x - a.x) * abX + (pt.y - a.y) * abY + (pt.z - a.z) * abZ) / l2, 0, 1);
      pClosest.set(a.x + abX * t, a.y + abY * t, a.z + abZ * t);
      return pt.distanceTo(pClosest);
    };

    character.traverse((obj) => {
      if (!obj.isSkinnedMesh || !obj.skeleton || !obj.geometry) return;
      const posAttr = obj.geometry.attributes?.position;
      const idxAttr = obj.geometry.attributes?.skinIndex;
      const wgtAttr = obj.geometry.attributes?.skinWeight;
      if (!posAttr || !idxAttr || !wgtAttr) return;

      const skelBones = obj.skeleton.bones;
      const bindMat = obj.bindMatrix || obj.matrixWorld;
      const step = Math.max(1, Math.floor(posAttr.count / 900));
      for (let i = 0; i < posAttr.count; i += step) {
        const w0 = wgtAttr.getX(i);
        const bi0 = Math.round(idxAttr.getX(i));
        const bone0 = skelBones[bi0];
        if (!bone0 || w0 < 0.45) continue;

        vTmp.fromBufferAttribute(posAttr, i).applyMatrix4(bindMat);
        if (torsoBones.has(bone0) && spineA && spineB) {
          const d = segDist(vTmp, spineA, spineB);
          if (d > 0.04 && d < 0.35) torsoDists.push(d);
        } else if (thighBones.has(bone0) && thighA && thighB) {
          const a = bone0 === rightThighRaw && bones.rightUpLeg && bones.rightLeg
            ? restWorldPositions.get(bones.rightUpLeg.name)
            : thighA;
          const b = bone0 === rightThighRaw && bones.rightUpLeg && bones.rightLeg
            ? restWorldPositions.get(bones.rightLeg.name)
            : thighB;
          if (a && b) {
            const d = segDist(vTmp, a, b);
            if (d > 0.025 && d < 0.22) thighDists.push(d);
          }
        }
      }
    });

    const pct75 = (arr, fb, lo, hi) => {
      if (arr.length < 8) return fb;
      arr.sort((a, b) => a - b);
      const v = arr[Math.floor(arr.length * 0.75)];
      return THREE.MathUtils.clamp(v, lo, hi);
    };

    return {
      torsoRadius: Number(pct75(torsoDists, defaults.torsoRadius, 0.11, 0.24).toFixed(4)),
      thighRadius: Number(pct75(thighDists, defaults.thighRadius, 0.06, 0.15).toFixed(4)),
    };
  }

  _findToeBone(footBone) {
    if (!footBone) return null;
    for (const child of footBone.children) {
      if (isRigBoneNode(child) && /toe|ball/i.test(child.name)) return child;
    }
    for (const child of footBone.children) {
      if (isRigBoneNode(child)) return child;
    }
    return null;
  }

  /**
   * Capture a character's original rest/bind pose permanently in a WeakMap.
   * Subsequent calls on the same object never overwrite the original bind pose.
   */
  static captureBindPose(character) {
    if (!character) return null;
    if (_BIND_POSE_CACHE.has(character)) {
      return _BIND_POSE_CACHE.get(character);
    }
    if (character.userData?.vrm) {
      extractVRMHumanoidRig(character.userData.vrm);
    }
    const quats = new Map();
    const positions = new Map();
    const scales = new Map();
    character.traverse((o) => {
      if (isRigBoneNode(o)) {
        quats.set(o.name, (o.userData.restQuat?.isQuaternion ? o.userData.restQuat : o.quaternion).clone());
        positions.set(o.name, o.position.clone());
        scales.set(o.name, o.scale.clone());
      }
    });
    const entry = { quats, positions, scales };
    _BIND_POSE_CACHE.set(character, entry);
    return entry;
  }

  /**
   * Detach active timeline clips and stop/uncache AnimationMixer on `character`
   * before mutating bones so no mixer overwrites bind transforms on re-apply.
   */
  _detachAndCleanupMixer(character) {
    const timeline = this.timelineEngine || (typeof window !== 'undefined' ? window.timelineEngine : null);
    try {
      timeline?.detachClip?.(character);
    } catch (_) { /* ignore */ }
    if (this.mixer) {
      try {
        this.mixer.stopAllAction();
        if (this.character) this.mixer.uncacheRoot(this.character);
        if (character && character !== this.character) this.mixer.uncacheRoot(character);
      } catch (_) { /* ignore */ }
      this.mixer = null;
      this.action = null;
    }
  }

  /**
   * Capture the original bind pose once per character, then restore it before every take.
   */
  _ensureBindPose(character) {
    const entry = MocapRetargeter.captureBindPose(character);
    if (!entry) return;

    this._bindCharacter = character;
    this._bindQuats = entry.quats;
    this._bindPositions = entry.positions;

    character.traverse((o) => {
      if (!isRigBoneNode(o)) return;
      const q = entry.quats.get(o.name);
      const p = entry.positions.get(o.name);
      const s = entry.scales.get(o.name);
      if (q) o.quaternion.copy(q);
      if (p) o.position.copy(p);
      if (s) o.scale.copy(s);
    });
    character.updateMatrixWorld(true);
  }

  /**
   * Restore `character` cleanly back to its captured canonical bind pose.
   */
  restoreBindPose(character = this.character) {
    if (!character) return false;
    this._detachAndCleanupMixer(character);
    this._ensureBindPose(character);
    if (typeof window !== 'undefined') {
      try { window.rigSystem?.updateSkeletonHelper?.(); } catch (_) { /* ignore */ }
    }
    return true;
  }

  /**
   * Estimate dominant facing yaw & readable label for horizontal subject->character alignment.
   */
  _computeFacingSummary(frames, charBasis, mirrorX = false, autoAlign = true, yawOffsetDeg = 0) {
    let sumSin = 0;
    let sumCos = 0;
    let sumFz = 0;
    let sumFx = 0;
    let count = 0;

    const startIdx = frames.length > 20 ? Math.floor(frames.length * 0.08) : 0;
    const endIdx = frames.length > 20 ? Math.ceil(frames.length * 0.92) : frames.length;

    const readPt = (p) => (mirrorX ? [-p[0], p[1], p[2]] : p);

    for (let i = startIdx; i < endIdx; i++) {
      const f = frames[i];
      if (!f?.leftHip || !f?.rightHip || !f?.leftShoulder || !f?.rightShoulder) continue;
      const lh = v3(readPt(f.leftHip));
      const rh = v3(readPt(f.rightHip));
      const ls = v3(readPt(f.leftShoulder));
      const rs = v3(readPt(f.rightShoulder));

      const hipDiff = lh.sub(rh);
      const shDiff = ls.sub(rs);
      if (hipDiff.lengthSq() > 1e-8) hipDiff.normalize();
      if (shDiff.lengthSq() > 1e-8) shDiff.normalize();

      const pelvisSide = hipDiff.multiplyScalar(0.55).addScaledVector(shDiff, 0.45);
      const sideXZ = new THREE.Vector3(pelvisSide.x, 0, pelvisSide.z);
      if (sideXZ.lengthSq() <= 1e-6) continue;
      sideXZ.normalize();
      const fwdXZ = new THREE.Vector3().crossVectors(sideXZ, _Y_AXIS).normalize();
      const yaw = signedAngleXZ(fwdXZ, charBasis.fwd);
      sumSin += Math.sin(yaw);
      sumCos += Math.cos(yaw);
      sumFx += fwdXZ.x;
      sumFz += fwdXZ.z;
      count++;
    }

    const avgYaw = count > 0 ? Math.atan2(sumSin / count, sumCos / count) : 0;
    const inferredYawDeg = THREE.MathUtils.radToDeg(avgYaw);
    const avgFwdLen = Math.hypot(sumFx, sumFz);
    const avgFwdX = avgFwdLen > 1e-5 ? sumFx / avgFwdLen : charBasis.fwd.x;
    const avgFwdZ = avgFwdLen > 1e-5 ? sumFz / avgFwdLen : charBasis.fwd.z;
    const avgFz = THREE.MathUtils.clamp(count > 0 ? sumFz / count : 1, -1, 1);
    const angle = Math.round(THREE.MathUtils.radToDeg(Math.acos(avgFz)));
    let facingLabel = 'Front-facing (facing toward camera)';
    if (avgFz <= 0.6) {
      facingLabel = avgFz < -0.6
        ? 'Back-facing (turned away from camera)'
        : `Side-angled ~${angle}° relative to camera axis`;
    }

    const applyYawRad = THREE.MathUtils.degToRad((autoAlign ? inferredYawDeg : 0) + yawOffsetDeg);
    const videoMatchAzimuthDeg = THREE.MathUtils.radToDeg(applyYawRad);
    const baseFwdX = autoAlign ? charBasis.fwd.x : avgFwdX;
    const baseFwdZ = autoAlign ? charBasis.fwd.z : avgFwdZ;
    const yawOffRad = THREE.MathUtils.degToRad(yawOffsetDeg);
    const worldCharFwdX = baseFwdX * Math.cos(yawOffRad) + baseFwdZ * Math.sin(yawOffRad);
    const worldCharFwdZ = -baseFwdX * Math.sin(yawOffRad) + baseFwdZ * Math.cos(yawOffRad);
    const frontAzimuthDeg = THREE.MathUtils.radToDeg(Math.atan2(worldCharFwdX, worldCharFwdZ));

    return {
      inferredYawDeg,
      facingLabel,
      cameraHint: {
        videoMatchAzimuthDeg,
        frontAzimuthDeg,
        elevationDeg: 10,
      },
    };
  }

  _bindClipToMixer(character, clip) {
    this.character = character;
    this.currentClip = clip;
    const library = character.animations || [];
    if (!library.includes(clip)) {
      clip.name = uniqueClipName(clip.name, new Set(library.map(c => c.name)));
      character.animations = [...library,clip];
    }
    this.mixer = new THREE.AnimationMixer(character);
    this.action = this.mixer.clipAction(clip);
    if (clip.duration <= 1e-6) {
      this.action.setLoop(THREE.LoopOnce, 1);
      this.action.clampWhenFinished = true;
    } else {
      this.action.setLoop(THREE.LoopRepeat);
      this.action.clampWhenFinished = false;
    }
    this.action.play();
    this.isPlaying = true;
    this.engine?.requestRender?.();
  }

  async retargetAsync(character, mocapResult, options = {}) {
    await initMocapKernel();
    return this.retarget(character, mocapResult, options);
  }

  /**
   * High-precision Retargeting using 3D Metric Mocap Frames (single-path Rust WASM).
   *
   * @param {THREE.Object3D} character target rig
   * @param {Object} mocapResult output of BrowserMocapEngine / mocap_kernel
   * @param {Object} options {
   *   autoAlign = true,
   *   yawOffsetDeg = 0,
   *   groundFeet = true,
   *   rootMotion = true,
   *   rootMotionScale = 0.85,
   *   smoothing = 0.35,
   *   depthStability = 0.50,
   *   footLock = true,
   * }
   */
  retarget(character, mocapResult, options = {}) {
    if (!character) {
      return { success: false, error: 'No character specified' };
    }
    if (!mocapResult || (!mocapResult.mocapFrames && !mocapResult.animationClip)) {
      return { success: false, error: 'Invalid mocap animation data' };
    }

    const rawSourceFrames = mocapResult.rawMocapFrames || mocapResult.mocapFrames;
    if (!rawSourceFrames || rawSourceFrames.length === 0) {
      return { success: false, error: 'No 3D mocap frames available' };
    }

    this._lastFps = Math.max(10, Math.min(120, Number(mocapResult?.fps) || 30));

    if (!isMocapKernelReady()) {
      initMocapKernel().catch(() => {});
      return {
        success: false,
        error: 'mocap_kernel.wasm is not initialized. Call await initMocapKernel() or retargetAsync() first.',
      };
    }

    let frames = _normalizeFramesYUp(rawSourceFrames);

    // Foot-Lock IK: anchor planted feet so the character stops sliding.
    let footLockCounts = null;
    let footLockFlags = null;
    if (options.footLockFlags && options.footLockFlags.length >= frames.length * 2) {
      footLockFlags = options.footLockFlags;
    } else if (options.footLock !== false) {
      const fpsVal = Number(mocapResult.fps) || 30;
      const wasmLock = applyFootLockWasm(frames, {
        fps: fpsVal,
        heightTol: options.footLockHeightTol,
        speedTol: options.footLockSpeedTol,
      });
      if (wasmLock) {
        frames = wasmLock.frames;
        footLockCounts = wasmLock.locked;
        footLockFlags = wasmLock.flags;
      }
    }

    const autoAlign = options.autoAlign !== false;
    const yawOffsetDeg = Number(options.yawOffsetDeg) || 0;
    const groundFeet = options.groundFeet !== false;
    const enableRootMotion = options.rootMotion !== false;
    const rootMotionScale = THREE.MathUtils.clamp(
      options.rootMotionScale !== undefined ? Number(options.rootMotionScale) : 0.85,
      0,
      2.0
    );
    const smoothing = THREE.MathUtils.clamp(
      options.smoothing !== undefined ? Number(options.smoothing) : 0.35,
      0,
      0.92
    );
    const depthStability = THREE.MathUtils.clamp(
      options.depthStability !== undefined ? Number(options.depthStability) : 0.50,
      0,
      0.95
    );

    // 1. Map bones
    const bones = this._mapBones(character);
    if (!bones.hips) {
      return {
        success: false,
        error: `Could not find root Hips bone in model "${character.name}". Ensure model has a standard humanoid skeleton.`
      };
    }

    console.log(`[MocapRetargeter] Mapped bones for "${character.name}":`, Object.keys(bones));

    // 2. Detach any conflicting timeline clip & stop/uncache old mixer before editing bones
    this._detachAndCleanupMixer(character);

    this.character = character;
    this.mocapData = mocapResult;
    // 3. Restore original canonical bind pose and read rest world transforms
    this._ensureBindPose(character);
    const restQuats = this._bindQuats;
    const restPositions = this._bindPositions;

    const restWorldPositions = new Map();
    const restWorldQuats = new Map();
    character.traverse((o) => {
      if (!isRigBoneNode(o)) return;
      restWorldPositions.set(o.name, o.getWorldPosition(new THREE.Vector3()));
      restWorldQuats.set(o.name, o.getWorldQuaternion(new THREE.Quaternion()));
    });

    // 4. Canonical Character Bind Basis (strictly horizontal XZ side/fwd & vertical +Y up)
    const wHips = restWorldPositions.get(bones.hips.name);
    const leftThighBone = bones.leftUpLeg || bones.leftLeg;
    const rightThighBone = bones.rightUpLeg || bones.rightLeg;
    const wLThigh = leftThighBone ? restWorldPositions.get(leftThighBone.name) : null;
    const wRThigh = rightThighBone ? restWorldPositions.get(rightThighBone.name) : null;

    let charBasis = {
      side: new THREE.Vector3(1, 0, 0),
      up: _Y_AXIS.clone(),
      fwd: new THREE.Vector3(0, 0, 1),
    };
    if (wLThigh && wRThigh) {
      const sideXZ = new THREE.Vector3(wLThigh.x - wRThigh.x, 0, wLThigh.z - wRThigh.z);
      if (sideXZ.lengthSq() > 1e-8) {
        sideXZ.normalize();
        const fwdXZ = new THREE.Vector3().crossVectors(sideXZ, _Y_AXIS).normalize();
        charBasis = { side: sideXZ, up: _Y_AXIS.clone(), fwd: fwdXZ };
      }
    }
    // Measure lowest foot/toe world Y at bind pose for floor grounding
    const groundProbeBones = [
      bones.leftFoot,
      bones.rightFoot,
      this._findToeBone(bones.leftFoot),
      this._findToeBone(bones.rightFoot),
    ].filter(Boolean);
    let restMinFootY = 0;
    if (groundProbeBones.length > 0) {
      restMinFootY = Math.min(
        ...groundProbeBones.map((b) => restWorldPositions.get(b.name)?.y ?? 0)
      );
    }

    // 5. Pure-Rust WASM Kernel path (22-bone FK + Pole Vector Solver + Fullbody IK + Hermite Smooth)
    const limbRadii = this._measureCharacterLimbRadii(character, bones, restWorldPositions);
    const wasmRes = retargetHumanoidWasm({
        THREE,
        character,
        bones,
        restQuats,
        restPositions,
        restWorldPositions,
        restWorldQuats,
        charBasis,
        restMinFootY,
        frames,
        footLockFlags,
        fps: Number(mocapResult.fps) || 30,
        options: {
          autoAlign,
          yawOffsetDeg,
          groundFeet,
          rootMotion: enableRootMotion,
          rootMotionScale,
          smoothing,
          depthStability,
          mirrorX: Boolean(options.mirrorX),
          rootRotationWeight: options.rootRotationWeight,
          poleWeight: options.poleWeight,
          torsoRadius: limbRadii.torsoRadius,
          thighRadius: limbRadii.thighRadius,
          fullbodyIK: options.fullbodyIK !== false,
          visSeries: mocapResult.rawJointVisibilities || null,
        },
        findToeBone: (b) => this._findToeBone(b),
      });

      if (wasmRes && Array.isArray(wasmRes.tracks) && wasmRes.tracks.length > 0) {
        const facing = this._computeFacingSummary(
          frames,
          charBasis,
          Boolean(options.mirrorX),
          autoAlign,
          yawOffsetDeg,
        );
        const totalYawRad = THREE.MathUtils.degToRad((autoAlign ? facing.inferredYawDeg : 0) + yawOffsetDeg);
        const ext = this.extBoneMap || { fingers: {}, twists: {} };

        // Optional HandLandmarker finger + palm twist refinement
        let fingerTracksCount = 0;
        if (options.trackHands !== false && Array.isArray(mocapResult.handFrames) && wasmRes.coreQuatBuffers) {
          const fingerTracks = solveHandAndFingerTracks({
            handFrames: mocapResult.handFrames,
            rig: { ...bones, fingers: ext.fingers },
            times: wasmRes.times,
            fps: Number(mocapResult.fps) || 30,
            yFlip: -1,
            mirrorX: Boolean(options.mirrorX),
            totalYaw: totalYawRad,
            coreQuatBuffers: wasmRes.coreQuatBuffers,
            character,
          });
          fingerTracksCount = fingerTracks.length;
          for (const ft of fingerTracks) {
            wasmRes.tracks.push(ft);
          }
          // Sync any refined Hand track buffers cleanly into WASM track instances
          for (const hKey of ['leftHand', 'rightHand']) {
            const hb = bones[hKey];
            const buf = wasmRes.coreQuatBuffers[hKey];
            if (!hb || !buf) continue;
            const tr = wasmRes.tracks.find((t) => t.name === `${hb.name}.quaternion`);
            if (tr && tr.values?.length === buf.length) tr.values.set(buf);
          }
        }

        // Twist/Roll deformation bone distribution (ForearmTwist, ArmTwist, UpLegTwist)
        let twistTracksCount = 0;
        if (options.twistDistribution !== false && wasmRes.coreQuatBuffers) {
          const twistTracks = applyTwistDistribution({
            rig: { ...bones, twists: ext.twists },
            coreQuatBuffers: wasmRes.coreQuatBuffers,
            times: wasmRes.times,
            fps: Number(mocapResult.fps) || 30,
          });
          twistTracksCount = twistTracks.length;
          for (const tt of twistTracks) {
            wasmRes.tracks.push(tt);
          }
          for (const pKey of ['leftForearm', 'rightForearm', 'leftArm', 'rightArm', 'leftUpLeg', 'rightUpLeg']) {
            const pb = bones[pKey];
            const buf = wasmRes.coreQuatBuffers[pKey];
            if (!pb || !buf) continue;
            const tr = wasmRes.tracks.find((t) => t.name === `${pb.name}.quaternion`);
            if (tr && tr.values?.length === buf.length) tr.values.set(buf);
          }
        }

        // Optional FaceLandmarker blendshapes + jaw + fine head pose refinement
        let faceTracksCount = 0;
        this._vrmFaceData = null;
        if (options.trackFace !== false && Array.isArray(mocapResult.faceFrames) && wasmRes.coreQuatBuffers) {
          const faceRes = solveFaceAndExpressionTracks({
            faceFrames: mocapResult.faceFrames,
            character,
            rig: { ...bones, jaw: ext.jaw || null },
            times: wasmRes.times,
            fps: Number(mocapResult.fps) || 30,
            mirrorX: Boolean(options.mirrorX),
            coreQuatBuffers: wasmRes.coreQuatBuffers,
          });
          faceTracksCount = faceRes.tracks.length;
          for (const ftr of faceRes.tracks) {
            wasmRes.tracks.push(ftr);
          }
          if (faceRes.headTrackUpdated && bones.head && wasmRes.coreQuatBuffers.head) {
            const htr = wasmRes.tracks.find((t) => t.name === `${bones.head.name}.quaternion`);
            if (htr && htr.values?.length === wasmRes.coreQuatBuffers.head.length) {
              htr.values.set(wasmRes.coreQuatBuffers.head);
            }
          }
          if (character.userData?.vrm && mocapResult.faceFrames.length > 0) {
            this._vrmFaceData = {
              vrm: character.userData.vrm,
              frames: mocapResult.faceFrames,
              fps: Number(mocapResult.fps) || 30,
              times: wasmRes.times,
            };
            faceTracksCount += this._appendVrmExpressionMorphTracks(
              character.userData.vrm,
              mocapResult.faceFrames,
              wasmRes.times,
              wasmRes.tracks
            );
            this._applyVrmFaceAtTime(0);
          }
        }

        const clip = new THREE.AnimationClip('Mocap_MediaPipe_Action', wasmRes.duration, wasmRes.tracks);
        this._bindClipToMixer(character, clip);

        this.lastAlignment = {
          autoAlign,
          yawOffsetDeg,
          inferredYawDeg: facing.inferredYawDeg,
          facingLabel: facing.facingLabel,
          cameraHint: facing.cameraHint,
          aligned: autoAlign,
          groundFeet,
          rootMotion: enableRootMotion,
          smoothing,
          depthStability,
          footLock: footLockCounts,
          fingerTracks: fingerTracksCount,
          twistTracks: twistTracksCount,
          faceTracks: faceTracksCount,
          limbRadii,
          engine: 'rust-wasm',
        };

        if (typeof window !== 'undefined') {
          try { window.rigSystem?.updateSkeletonHelper?.(); } catch (_) { /* ignore */ }
        }

        console.log(
          `[MocapRetargeter] Rust WASM retarget complete! ${wasmRes.tracks.length} tracks / ${wasmRes.numFrames} frames ` +
          `(${wasmRes.duration.toFixed(2)}s). Aligned: ${autoAlign}, inferred yaw ${facing.inferredYawDeg.toFixed(1)}°, facing: ${facing.facingLabel}.`
        );

        return {
          success: true,
          engine: 'rust-wasm',
          duration: wasmRes.duration,
          numFrames: wasmRes.numFrames,
          tracksCount: wasmRes.tracks.length,
          clipName: clip.name,
          inferredYawDeg: facing.inferredYawDeg,
          facingLabel: facing.facingLabel,
          aligned: autoAlign,
          autoAlign,
          yawOffsetDeg,
          cameraHint: facing.cameraHint,
          footLock: footLockCounts,
          fingerTracks: fingerTracksCount,
          twistTracks: twistTracksCount,
          faceTracks: faceTracksCount,
        };
      }
    return {
      success: false,
      error: 'mocap_kernel.wasm retargeting failed to generate animation tracks.',
    };
  }

  // ---------------------------------------------------------------- //
  // Playback Controls
  // ---------------------------------------------------------------- //

  play() {
    if (this.action) {
      this.action.paused = false;
      this.action.play();
      this.isPlaying = true;
      this.engine?.requestRender?.();
    }
  }

  pause() {
    if (this.action) {
      this.action.paused = true;
      this.isPlaying = false;
    }
  }

  /** Play the current clip once from the beginning (used by video render). */
  playOnceFromStart() {
    if (!this.mixer || !this.action) return false;
    this.action.reset();
    this.action.setLoop(THREE.LoopOnce, 1);
    this.action.clampWhenFinished = true;
    this.action.paused = false;
    this.action.play();
    this.mixer.setTime(0);
    this.isPlaying = true;
    this.engine?.requestRender?.();
    return true;
  }

  setLoopRepeat() {
    if (!this.action) return;
    this.action.setLoop(THREE.LoopRepeat);
    this.action.clampWhenFinished = false;
  }

  seek(timeInSeconds) {
    if (this.mixer && this.currentClip && this.action) {
      const dur = this.currentClip.duration || 0;
      // Avoid wrapping t === duration back to t = 0 on Three.js LoopRepeat actions
      const endEps = this.action.loop === THREE.LoopRepeat && dur > 2e-4 ? 1e-4 : 0;
      const clamped = dur > 0 ? Math.max(0, Math.min(timeInSeconds, dur - endEps)) : 0;
      // Three.js AnimationAction.paused=true freezes mixer.setTime() evaluation;
      // temporarily unpause during manual/scripted scrubbing so skeleton pose updates.
      const prevPaused = this.action.paused;
      this.action.paused = false;
      this.mixer.setTime(clamped);
      this.action.paused = prevPaused;
      this._applyVrmFaceAtTime(clamped);
      if (this.character) {
        this.character.updateMatrixWorld(true);
        if (typeof window !== 'undefined') {
          try { window.rigSystem?.updateSkeletonHelper?.(); } catch (_) { /* ignore */ }
        }
      }
    }
  }

  _update({ delta }) {
    if (this.mixer && this.isPlaying && !this.action?.paused) {
      this.mixer.update(delta || 0.016);
      this._applyVrmFaceAtTime(this.action?.time ?? 0);
      if (this.character && typeof window !== 'undefined') {
        try { window.rigSystem?.updateSkeletonHelper?.(); } catch (_) { /* ignore */ }
      }
    }
  }

  _applyVrmFaceAtTime(timeSec) {
    const fd = this._vrmFaceData;
    if (!fd?.vrm || !fd.frames?.length) return 0;
    const idx = Math.max(0, Math.min(fd.frames.length - 1, Math.round((Number(timeSec) || 0) * fd.fps)));
    const ff = fd.frames[idx];
    const weights = ff?.blendshapes || ff;
    return weights ? applyFaceWeightsToVRM(fd.vrm, weights) : 0;
  }

  _appendVrmExpressionMorphTracks(vrm, faceFrames, times, tracks) {
    const em = vrm?.expressionManager;
    const n = times?.length || 0;
    if (!em?.expressions?.length || n === 0) return 0;
    const existing = new Set(tracks.map((t) => t.name));
    const perTarget = new Map();
    for (let f = 0; f < n; f += 1) {
      const ff = faceFrames[f];
      const weights = ff?.blendshapes || ff;
      if (!weights) continue;
      applyFaceWeightsToVRM(vrm, weights);
      for (const expr of em.expressions) {
        const w = expr.weight || 0;
        for (const bind of (expr.binds || [])) {
          if (!bind?.primitives || bind.index == null) continue;
          for (const mesh of bind.primitives) {
            const dict = mesh.morphTargetDictionary;
            if (!dict || !mesh.morphTargetInfluences) continue;
            const morphName = Object.keys(dict).find((k) => dict[k] === bind.index);
            const propKey = morphName && !/[\[\].]/.test(morphName) ? morphName : String(bind.index);
            const trName = `${mesh.name || mesh.uuid}.morphTargetInfluences[${propKey}]`;
            if (existing.has(trName)) continue;
            let arr = perTarget.get(trName);
            if (!arr) { arr = new Float32Array(n); perTarget.set(trName, arr); }
            arr[f] = Math.min(1, arr[f] + w * (bind.weight ?? 1));
          }
        }
      }
    }
    em.resetValues?.();
    let added = 0;
    for (const [trName, vals] of perTarget.entries()) {
      let peak = 0;
      for (let i = 0; i < n; i += 1) if (vals[i] > peak) peak = vals[i];
      if (peak < 1e-4) continue;
      tracks.push(new THREE.NumberKeyframeTrack(trName, times, vals));
      added += 1;
    }
    return added;
  }

  /**
   * Pause the mocap mixer and hand the skeleton over to manual editing.
   */
  enterManualEdit() {
    if (this.mixer) {
      this.mixer.stopAllAction();
      try { this.mixer.uncacheRoot(this.character); } catch (e) { /* ignore */ }
    }
    const resumeClip = this.currentClip;
    const resumeAction = this.action;
    if (this.character) {
      this.character.updateMatrixWorld(true);
    }
    return { clip: resumeClip, action: resumeAction };
  }

  /**
   * Re-bind and restart the current clip after manual editing.
   */
  exitManualEdit(clip = null) {
    if (clip) this.currentClip = clip;
    if (!this.character || !this.currentClip) return false;
    this.character.animations = [this.currentClip];
    this.mixer = new THREE.AnimationMixer(this.character);
    this.action = this.mixer.clipAction(this.currentClip);
    if (this.currentClip.duration <= 1e-6) {
      this.action.setLoop(THREE.LoopOnce, 1);
      this.action.clampWhenFinished = true;
    } else {
      this.action.setLoop(THREE.LoopRepeat);
      this.action.clampWhenFinished = false;
    }
    this.action.play();
    this.mixer.setTime(0);
    this.isPlaying = true;
    this.engine?.requestRender?.();
    return true;
  }

  /**
   * Export the active retargeted AnimationClip + rigged skeleton to standard `.bvh` text.
   */
  exportBVH(character = null, options = {}) {
    const targetChar = character || this.character;
    if (!targetChar || !this.currentClip) {
      throw new Error('No active retargeted animation clip to export as BVH.');
    }
    const fps = Number(options.fps || this._lastFps || 30);
    const clip = targetChar.userData?.vrm
      ? bakeVRMNormalizedToRawTrack(targetChar.userData.vrm, this.currentClip)
      : this.currentClip;
    return exportClipToBVH(targetChar, clip, { fps, ...options });
  }

  /**
   * Export the active retargeted AnimationClip + rigged skeleton to Binary FBX 7.4 (or ASCII via options.format).
   */
  exportFBX(character = null, options = {}) {
    const targetChar = character || this.character;
    if (!targetChar || !this.currentClip) {
      throw new Error('No active retargeted animation clip to export as FBX.');
    }
    const fps = Number(options.fps || this._lastFps || 30);
    const clip = targetChar.userData?.vrm
      ? bakeVRMNormalizedToRawTrack(targetChar.userData.vrm, this.currentClip)
      : this.currentClip;
    return exportClipToFBX(targetChar, clip, { fps, ...options });
  }

  dispose() {
    if (this.mixer) {
      this.mixer.stopAllAction();
      this.mixer.uncacheRoot(this.character);
      this.mixer = null;
    }
    this.action = null;
    this.currentClip = null;
    this._vrmFaceData = null;
    this.isPlaying = false;
  }
}

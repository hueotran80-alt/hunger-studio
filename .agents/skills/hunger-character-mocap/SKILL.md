---
name: hunger-character-mocap
description: Import, rig, skin, retarget mocap, pose, and export animated GLB characters cleanly inside Hunger 3D Studio without breaking skeleton bindings or animation tracks.
---

# Hunger Character, Rigging & Mocap

Use this skill whenever loading rigged characters, authoring skeletal rigs, applying poses or IK, running browser-native Video-to-3D Mocap retargeting, or exporting animated `.glb` characters in **Hunger 3D Studio**.

## 1. Built-In CC0 Characters & Supported Rig Standards
- **Shipped CC0-1.0 Commercial Rigs:** `/models/Bot_CC0.glb` (clips: `Walk`, `TPose`, etc.) and `/models/Mannequin_CC0.glb` (1.66 m native height, `Idle`, `TPose`).
- **Auto-Mapped Skeleton Standards:**
  - **Mixamo** (`mixamorig*`, 20/20 bones)
  - **VRM / VRoid** (`J_Bip_*`, 18/18 bones)
  - **Character Creator** (`CC_Base_*`, 18/18 bones)
  - **Hunger Procedural Humanoid** (`studio.createHumanoidArmature`, `studio.createRiggedMannequin`, `studio.createArticulatedActor`)

## 2. Core Character & Animation APIs
- **Load & Play Rigged Character (async — ALWAYS `await`):**
  ```js
  const actor = await studio.loadHumanWithAnimation({
    animation: 'Walk',     // 'Walk' | 'Run' | 'Idle' | 'TPose'
    showSkeleton: true,
    keepScene: true,       // omit or false to clear scene first; true to keep existing scene!
    x: 0, y: 0, z: 0,
  });
  ```
- **Switch Clips / Articulated Rig / Pose & IK:**
  - For an existing rig inspect `model.animations` first. `studio.playCharacterAnimation(model, 'Idle')` can fall back to the first clip. Check the returned action and `action.getClip().name` before reporting playback. Check the [timeline](../hunger-timeline-nla/SKILL.md) separately for persistent animation.
  - `studio.createArticulatedActor({ name, x, y, z, rotY, shirtColor, pantsColor, hasJacketLayer })` (returns `{ root, torsoPivot, neckPivot, headGroup, leftArm, rightArm, jacketGroup }`)
  - `await studio.createHumanoidArmature({ height: 1.8 })`, `await studio.createRiggedMannequin({ height: 1.8, skinned: true })`
  - `studio.autoSkinMesh(mesh, armature)`, `studio.setPose(target, poseKey)`, `studio.mirrorPose(target)`, `studio.setIKEnabled(true, target)`, `studio.applyMotionPreset(target, 'walk_cycle'|'combat_slash'|'wave_hand')`
  - `studio.keyframePose(target, 'all', { frame })`, `studio.bakeRig(options)`
- **Browser-Native Video-to-3D Mocap Pipeline:**
  - Decode video in the browser and track landmarks with MediaPipe. Check timestamps, orientation, dropped frames and foot contacts through `mocap_kernel.wasm`, retargeting and timeline playback. Use the VRM runtime for humanoid bindings.

## 3. Skeleton Integrity & Export Invariants
1. **NEVER Rename Bound Bones:** Renaming skeleton bones after `AnimationClip` binding breaks `THREE.PropertyBinding` track resolution during playback, timeline scrubbing, and glTF export.
2. **Height Normalization:** When mixing external `.glb` characters (e.g., cm vs m rigs), measure `new THREE.Box3().setFromObject(model)` and use the agreed height in meters. Preserve authored proportions and rest transforms. Check world scale against a known reference before rescaling an existing hierarchy.
3. **Clone Safety:** Duplicate skinned characters via `SkeletonUtils.clone` (handled automatically by `SceneManager.duplicateObject`) — raw `Object3D.clone()` binds the copy to the original skeleton!
4. **Animated GLB Export:** `exportGLTF` automatically collects attached clips, drops zero-keyframe/empty clips, and prunes orphaned tracks outside the export subtree.

## 4. Verification Gate
- Confirm the required joints for this rig, valid `skinIndex` / `skinWeight` on skinned meshes, and a measurable transform delta between two known distinct poses. For non-humanoids map anatomy explicitly. Rigid assemblies can use pivot groups and timeline channels without skinning.
- Re-import exported animated `.glb` via `GLTFLoader` (and headless Godot/Blender check when shipping to external game engines) and confirm duration, track count, and zero console errors.

## External MCP workflow

`studio_rig_control`. Check the live schema before use.

Check `rig.status`, bone names and weight sums before solving IK. Compare wrist and ankle positions at contact frames. Inspect SpringBone chains for a VRM before updating or resetting them. Save poses by name and retain the rig identity. Send timing, blends and curve edits to [timeline](../hunger-timeline-nla/SKILL.md).

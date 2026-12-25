/**
 * Lightweight undo/redo command classes shared between Engine, Inspector, and RigSystem.
 * Extracted from rig-system.js so core viewport startup does not statically bundle
 * the full humanoid rigging/IK engine (~230 KB).
 * File: js/animation/rig-commands.js
 */

/**
 * Undo/Redo command for skeleton bone poses (IK/FK gizmo drag or reset/pose).
 */
export class PoseChangeCommand {
  constructor(skeleton, beforeQuats, afterQuats, beforePositions, afterPositions, onUpdate, description = 'Bone Pose') {
    this.skeleton = skeleton;
    this.beforeQuats = beforeQuats.map(q => q.clone());
    this.afterQuats = afterQuats.map(q => q.clone());
    this.beforePositions = beforePositions.map(p => p.clone());
    this.afterPositions = afterPositions.map(p => p.clone());
    this.onUpdate = onUpdate;
    this.description = description;
    this.bytes = (this.beforeQuats.length * 7) * 8;
  }

  execute() {
    this._apply(this.afterQuats, this.afterPositions);
  }

  undo() {
    this._apply(this.beforeQuats, this.beforePositions);
  }

  _apply(quats, positions) {
    const bones = this.skeleton?.bones || [];
    for (let i = 0; i < bones.length; i++) {
      if (quats[i]) bones[i].quaternion.copy(quats[i]);
      if (positions[i]) bones[i].position.copy(positions[i]);
      bones[i].updateMatrixWorld(true);
    }
    if (this.onUpdate) this.onUpdate(this.skeleton);
  }
}

/**
 * Undo/Redo command for Edit Bone Mode hierarchy/rest edits (add/extrude/delete/reparent/move).
 */
export class EditArmatureCommand {
  constructor(rigSystem, skeleton, beforeSnap, afterSnap, description = 'Edit Armature') {
    this.rigSystem = rigSystem;
    this.skeleton = skeleton;
    this.beforeSnap = beforeSnap;
    this.afterSnap = afterSnap;
    this.description = description;
    this.bytes = (beforeSnap?.bones?.length || 1) * 128;
  }

  execute() {
    this.rigSystem?._restoreArmatureSnapshot(this.skeleton, this.afterSnap);
  }

  undo() {
    this.rigSystem?._restoreArmatureSnapshot(this.skeleton, this.beforeSnap);
  }
}

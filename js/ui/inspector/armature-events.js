/**
 * Inspector Lazy Armature Tab Event Handlers & Pose Undo Transactions.
 * Extracted from js/ui/inspector.js (Track 5.3 Wave 2).
 */
import { PoseChangeCommand } from '../../animation/rig-commands.js';

const DEG2RAD = Math.PI / 180;

export function bindArmatureEvents(insp, card, rigSystem, skeleton, bones) {
  const select = card.body.querySelector('#inspector-bone-select');
  select?.addEventListener('change', (e) => {
    const b = bones.find((bn) => bn.name === e.target.value);
    if (b && rigSystem) {
      insp.selectedBone = b;
      rigSystem.selectBone(b);
      insp.render();
    }
  });

  let prePoseSnap = null;
  const capturePrePose = () => {
    if (!prePoseSnap && skeleton?.bones) {
      prePoseSnap = {
        quats: skeleton.bones.map((b) => b.quaternion.clone()),
        positions: skeleton.bones.map((b) => b.position.clone()),
      };
    }
  };
  const commitPoseUndo = () => {
    if (!prePoseSnap || !skeleton?.bones || !insp.sceneManager?.executeCommand) {
      prePoseSnap = null;
      return;
    }
    const afterQuats = skeleton.bones.map((b) => b.quaternion.clone());
    const afterPositions = skeleton.bones.map((b) => b.position.clone());
    let changed = false;
    for (let i = 0; i < skeleton.bones.length; i++) {
      if (Math.abs(1 - Math.abs(afterQuats[i].dot(prePoseSnap.quats[i]))) > 1e-6 ||
          afterPositions[i].distanceToSquared(prePoseSnap.positions[i]) > 1e-9) {
        changed = true;
        break;
      }
    }
    if (changed) {
      insp.sceneManager.executeCommand(new PoseChangeCommand(
        skeleton,
        prePoseSnap.quats,
        afterQuats,
        prePoseSnap.positions,
        afterPositions,
        () => rigSystem?.updateSkeletonHelper(),
        `Pose ${insp.selectedBone?.name || 'Bone'}`
      ));
    }
    prePoseSnap = null;
  };

  const updateBoneRot = () => {
    if (!insp.selectedBone) return;
    capturePrePose();
    const x = parseFloat(card.body.querySelector('#bone-rot-x').value);
    const y = parseFloat(card.body.querySelector('#bone-rot-y').value);
    const z = parseFloat(card.body.querySelector('#bone-rot-z').value);

    if (insp.selectedBone.rotation.isEuler) {
      insp.selectedBone.rotation.set(x * Math.PI / 180, y * Math.PI / 180, z * Math.PI / 180, 'XYZ');
    }
    insp.selectedBone.updateMatrixWorld(true);

    if (rigSystem?.onBoneRotated) rigSystem.onBoneRotated(insp.selectedBone);

    const rx = (insp.selectedBone.rotation.x * 180 / Math.PI).toFixed(1);
    const ry = (insp.selectedBone.rotation.y * 180 / Math.PI).toFixed(1);
    const rz = (insp.selectedBone.rotation.z * 180 / Math.PI).toFixed(1);
    card.body.querySelector('#bone-val-x').innerHTML = `${rx}&deg;`;
    card.body.querySelector('#bone-val-y').innerHTML = `${ry}&deg;`;
    card.body.querySelector('#bone-val-z').innerHTML = `${rz}&deg;`;

    if (insp.sceneManager?.requestRender) insp.sceneManager.requestRender();
  };

  ['x', 'y', 'z'].forEach((axis) => {
    const sl = card.body.querySelector(`#bone-rot-${axis}`);
    sl?.addEventListener('pointerdown', capturePrePose);
    sl?.addEventListener('focus', capturePrePose);
    sl?.addEventListener('input', updateBoneRot);
    sl?.addEventListener('change', commitPoseUndo);
  });

  card.body.querySelector('#insp-bone-roll')?.addEventListener('input', (e) => {
    const deg = parseFloat(e.target.value) || 0;
    const lbl = card.body.querySelector('#insp-bone-roll-val');
    if (lbl) lbl.innerHTML = `${Math.round(deg)}&deg;`;
    if (rigSystem && insp.selectedBone) {
      rigSystem.setBoneRoll(insp.selectedBone, deg * DEG2RAD, { recordUndo: false });
    }
  });
  card.body.querySelector('#btn-insp-recalc-roll')?.addEventListener('click', () => {
    if (rigSystem && insp.targetObject) {
      rigSystem.recalculateBoneRoll(insp.targetObject);
      insp.render();
    }
  });
  card.body.querySelector('#btn-insp-humanoid-limits')?.addEventListener('click', () => {
    if (rigSystem) {
      rigSystem.applyHumanoidJointLimits(insp.targetObject);
      insp.render();
    }
  });
  card.body.querySelector('#btn-insp-add-limit')?.addEventListener('click', () => {
    if (rigSystem && insp.selectedBone) {
      rigSystem.addBoneConstraint(insp.selectedBone, {
        type: 'limitRotation',
        name: 'Limit Rotation',
        minDeg: { x: -45, y: -45, z: -45 },
        maxDeg: { x: 45, y: 45, z: 45 },
      });
      insp.render();
    }
  });
  card.body.querySelector('#btn-insp-add-copyrot')?.addEventListener('click', () => {
    if (rigSystem && insp.selectedBone) {
      const idx = bones.indexOf(insp.selectedBone);
      const mirrorIdx = idx >= 0 ? rigSystem._findMirrorBoneIndex(skeleton, idx) : -1;
      const target = mirrorIdx >= 0 && mirrorIdx !== idx ? bones[mirrorIdx] : (bones[0] || insp.selectedBone);
      rigSystem.addBoneConstraint(insp.selectedBone, {
        type: 'copyRotation',
        name: 'Copy Rotation',
        targetBone: target.name,
      });
      insp.render();
    }
  });
  card.body.querySelector('#btn-insp-add-trackto')?.addEventListener('click', () => {
    if (rigSystem && insp.selectedBone) {
      const target = bones.find((b) => /head|hand|foot/i.test(b.name) && b !== insp.selectedBone) || bones[0];
      if (target) {
        rigSystem.addBoneConstraint(insp.selectedBone, {
          type: 'trackTo',
          name: 'Track To',
          targetBone: target.name,
        });
        insp.render();
      }
    }
  });
  card.body.querySelectorAll('.btn-rm-constraint').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (rigSystem && insp.selectedBone) {
        rigSystem.removeBoneConstraint(insp.selectedBone, Number(btn.dataset.cstIdx));
        insp.render();
      }
    });
  });
  card.body.querySelector('#btn-bone-key-single')?.addEventListener('click', () => {
    rigSystem?.keyframePoseToTimeline(insp.targetObject, insp.selectedBone);
  });
  card.body.querySelector('#btn-bone-key-all')?.addEventListener('click', () => {
    rigSystem?.keyframePoseToTimeline(insp.targetObject, 'all');
  });

  card.body.querySelector('#btn-inspector-toggle-pose')?.addEventListener('click', () => {
    if (rigSystem) {
      rigSystem.setPoseMode(!rigSystem.isPoseMode, insp.targetObject);
      insp.render();
    }
  });

  card.body.querySelector('#btn-inspector-toggle-edit-bones')?.addEventListener('click', () => {
    if (rigSystem) {
      if (rigSystem.isEditBoneMode) rigSystem.exitEditBoneMode();
      else rigSystem.enterEditBoneMode(insp.targetObject);
      insp.render();
    }
  });

  const renameInput = card.body.querySelector('#insp-edit-bone-name');
  renameInput?.addEventListener('focus', () => { insp.isEditingInput = true; });
  renameInput?.addEventListener('blur', () => { insp.isEditingInput = false; });
  card.body.querySelector('#btn-insp-rename-bone')?.addEventListener('click', () => {
    if (rigSystem && insp.selectedBone && renameInput) {
      rigSystem.renameBone(insp.selectedBone, renameInput.value);
      insp.isEditingInput = false;
      insp.render();
    }
  });

  card.body.querySelector('#insp-edit-bone-parent')?.addEventListener('change', (e) => {
    if (rigSystem && insp.selectedBone) {
      rigSystem.reparentBone(insp.selectedBone, e.target.value || null);
      insp.render();
    }
  });

  card.body.querySelector('#chk-insp-bone-connect')?.addEventListener('change', (e) => {
    if (rigSystem && insp.selectedBone) {
      rigSystem.setBoneConnected(insp.selectedBone, e.target.checked);
      insp.render();
    }
  });

  card.body.querySelector('#sel-insp-ik-chain')?.addEventListener('change', (e) => {
    insp.activeIKChainKey = e.target.value;
    insp.render();
  });
  card.body.querySelector('#insp-ik-blend')?.addEventListener('input', (e) => {
    const val = parseFloat(e.target.value);
    const lbl = card.body.querySelector('#insp-ik-blend-val');
    if (lbl) lbl.textContent = val.toFixed(2);
    const key = card.body.querySelector('#sel-insp-ik-chain')?.value || insp.activeIKChainKey || 'leftArm';
    insp.activeIKChainKey = key;
    if (rigSystem) {
      if (!rigSystem.isIKEnabled && rigSystem.ikChains.size === 0) {
        rigSystem.activeCharacter = insp.targetObject;
        rigSystem.setupTwoBoneIK(insp.targetObject);
      }
      rigSystem.setChainIKBlend(key, val);
      if (insp.sceneManager?.requestRender) insp.sceneManager.requestRender();
    }
  });
  card.body.querySelector('#btn-insp-snap-ik-to-fk')?.addEventListener('click', () => {
    const key = card.body.querySelector('#sel-insp-ik-chain')?.value || insp.activeIKChainKey || 'leftArm';
    insp.activeIKChainKey = key;
    if (rigSystem) {
      rigSystem.activeCharacter = insp.targetObject;
      rigSystem.snapIKToFK(key);
      insp.render();
    }
  });
  card.body.querySelector('#btn-insp-snap-fk-to-ik')?.addEventListener('click', () => {
    const key = card.body.querySelector('#sel-insp-ik-chain')?.value || insp.activeIKChainKey || 'leftArm';
    insp.activeIKChainKey = key;
    if (rigSystem) {
      rigSystem.activeCharacter = insp.targetObject;
      rigSystem.snapFKToIK(key);
      insp.render();
    }
  });

  const colNameInput = card.body.querySelector('#insp-bone-col-name');
  colNameInput?.addEventListener('focus', () => { insp.isEditingInput = true; });
  colNameInput?.addEventListener('blur', () => { insp.isEditingInput = false; });
  card.body.querySelector('#btn-insp-add-bone-col')?.addEventListener('click', () => {
    if (rigSystem) {
      const name = colNameInput?.value?.trim() || `Collection_${rigSystem.getBoneCollections(insp.targetObject).length + 1}`;
      rigSystem.createBoneCollection(name, insp.targetObject, insp.selectedBone ? [insp.selectedBone.name] : []);
      insp.isEditingInput = false;
      insp.render();
    }
  });
  card.body.querySelectorAll('.btn-insp-col-vis').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (!rigSystem) return;
      const vis = btn.dataset.colVis !== '1';
      rigSystem.setBoneCollectionVisibility(btn.dataset.colName, vis, insp.targetObject);
      if (insp.sceneManager?.requestRender) insp.sceneManager.requestRender();
      insp.render();
    });
  });
  card.body.querySelectorAll('.btn-insp-col-assign').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (rigSystem && insp.selectedBone) {
        rigSystem.assignBoneToCollection(insp.selectedBone, btn.dataset.colName, insp.targetObject);
        insp.render();
      }
    });
  });
  card.body.querySelectorAll('.btn-insp-col-unassign').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (rigSystem && insp.selectedBone) {
        rigSystem.removeBoneFromCollection(insp.selectedBone, btn.dataset.colName, insp.targetObject);
        insp.render();
      }
    });
  });
  card.body.querySelectorAll('.btn-insp-col-sel').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (rigSystem) {
        const picked = rigSystem.selectBoneCollection(btn.dataset.colName, insp.targetObject);
        if (picked?.[0]) insp.selectedBone = picked[0];
        insp.render();
      }
    });
  });
  card.body.querySelectorAll('.btn-insp-col-del').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (rigSystem) {
        rigSystem.deleteBoneCollection(Number(btn.dataset.colIdx), insp.targetObject);
        insp.render();
      }
    });
  });

  card.body.querySelector('#btn-insp-extrude-bone')?.addEventListener('click', () => {
    if (rigSystem) {
      insp.selectedBone = rigSystem.extrudeBone(insp.selectedBone) || insp.selectedBone;
      insp.render();
    }
  });
  card.body.querySelector('#btn-insp-add-bone')?.addEventListener('click', () => {
    if (rigSystem) {
      insp.selectedBone = rigSystem.addBone(insp.selectedBone) || insp.selectedBone;
      insp.render();
    }
  });
  card.body.querySelector('#btn-insp-delete-bone')?.addEventListener('click', () => {
    if (rigSystem && insp.selectedBone) {
      rigSystem.deleteBone(insp.selectedBone);
      insp.selectedBone = rigSystem.activeBone || skeleton.bones[0] || null;
      insp.render();
    }
  });
  card.body.querySelector('#btn-insp-sym-bones')?.addEventListener('click', () => {
    rigSystem?.symmetrizeBones('left_to_right');
    insp.render();
  });

  card.body.querySelector('#insp-wp-mode')?.addEventListener('change', (e) => {
    rigSystem?.setWeightBrush({ mode: e.target.value });
  });
  card.body.querySelector('#insp-wp-radius')?.addEventListener('input', (e) => {
    const val = parseFloat(e.target.value);
    const lbl = card.body.querySelector('#insp-wp-radius-val');
    if (lbl) lbl.textContent = val.toFixed(2);
    rigSystem?.setWeightBrush({ radius: val });
  });
  card.body.querySelector('#insp-wp-strength')?.addEventListener('input', (e) => {
    const val = parseFloat(e.target.value);
    const lbl = card.body.querySelector('#insp-wp-strength-val');
    if (lbl) lbl.textContent = val.toFixed(2);
    rigSystem?.setWeightBrush({ strength: val });
  });
  card.body.querySelector('#insp-wp-mirror')?.addEventListener('change', (e) => {
    rigSystem?.setWeightBrush({ symmetryX: !!e.target.checked });
  });
  card.body.querySelector('#btn-insp-wp-smooth')?.addEventListener('click', () => {
    rigSystem?.smoothWeights(rigSystem.weightPaintMesh, insp.selectedBone, 1, 0.5, true);
  });
  card.body.querySelector('#btn-insp-wp-norm')?.addEventListener('click', () => {
    rigSystem?.normalizeWeights(rigSystem.weightPaintMesh, true);
  });
  card.body.querySelector('#btn-insp-wp-clean')?.addEventListener('click', () => {
    rigSystem?.cleanWeights(rigSystem.weightPaintMesh, 0.01, 4, true);
  });
  card.body.querySelector('#btn-insp-wp-mirror-x')?.addEventListener('click', () => {
    rigSystem?.mirrorWeightsX(rigSystem.weightPaintMesh, 'left', null, true);
  });

  card.body.querySelector('#btn-inspector-toggle-ik')?.addEventListener('click', () => {
    if (rigSystem) {
      rigSystem.activeCharacter = insp.targetObject;
      rigSystem.setIKEnabled(!rigSystem.isIKEnabled);
      insp.render();
    }
  });
  card.body.querySelector('#btn-inspector-toggle-wp')?.addEventListener('click', () => {
    if (rigSystem) {
      rigSystem.toggleWeightPaintMode(insp.targetObject);
      insp.render();
    }
  });
  card.body.querySelector('#btn-bone-reset-single')?.addEventListener('click', () => {
    if (insp.selectedBone && rigSystem) {
      rigSystem.resetPose(insp.targetObject, insp.selectedBone.name, { recordUndo: true });
      insp.render();
    }
  });
  card.body.querySelector('#btn-bone-reset-all')?.addEventListener('click', () => {
    if (rigSystem) {
      rigSystem.resetPose(insp.targetObject, null, { recordUndo: true });
      insp.render();
    }
  });
  card.body.querySelector('#btn-bone-mirror-lr')?.addEventListener('click', () => {
    if (rigSystem) {
      rigSystem.mirrorPose(insp.targetObject, 'left_to_right');
      insp.render();
    }
  });
  card.body.querySelector('#btn-bone-mirror-rl')?.addEventListener('click', () => {
    if (rigSystem) {
      rigSystem.mirrorPose(insp.targetObject, 'right_to_left');
      insp.render();
    }
  });
}

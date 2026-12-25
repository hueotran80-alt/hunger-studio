/**
 * Inspector Lazy Armature & Bone Posing Tab (Markup & Skeleton Detection).
 * Extracted from js/ui/inspector.js (Track 5.3 Wave 2).
 */
import { escapeHtml } from '../../core/escape-html.js';
import { bindArmatureEvents } from './armature-events.js';

export function renderTab(insp) {
  const card = insp.createCard('Armature & Bone Posing', true);
  const rigSystem = window.rigSystem;

  let skeleton = null;
  if (insp.targetObject.isBone) {
    if (typeof insp.targetObject.traverseAncestors === 'function') {
      insp.targetObject.traverseAncestors((a) => {
        if (!skeleton && a.userData?.skeleton) skeleton = a.userData.skeleton;
      });
    }
  } else if (insp.targetObject.userData?.skeleton) {
    skeleton = insp.targetObject.userData.skeleton;
  } else if (insp.targetObject.skeleton) {
    skeleton = insp.targetObject.skeleton;
  } else {
    insp.targetObject.traverse((c) => {
      if (!skeleton && (c.isSkinnedMesh && c.skeleton)) skeleton = c.skeleton;
    });
  }

  if (!skeleton && insp.targetObject.isMesh) {
    let sceneArmature = null;
    if (window.scene) {
      window.scene.traverse((o) => {
        if (!sceneArmature && (o.userData?.isArmature || o.userData?.skeleton || o.isSkeleton)) {
          sceneArmature = o;
        }
      });
    }

    const skinMode = insp.skinMode || 'heat';
    card.body.innerHTML = `
      <div style="padding: 10px 4px;">
        <div style="font-weight: 600; color: #f39c12; margin-bottom: 6px; display: flex; align-items: center; gap: 6px;">
          <svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor"><path d="M12 2a2 2 0 1 0 2 2 2 2 0 0 0-2-2zm8 7h-5v13h-2v-6h-2v6H9V9H4V7h16z"/></svg>
          Auto-Skinning (Automatic Bone Weights)
        </div>
        <div style="font-size: 11px; color: var(--b-text-secondary); margin-bottom: 8px; line-height: 1.4;">
          This mesh is not rigged yet. Compute automatic weights and bind it to an armature in the scene (equivalent to Blender <i>Ctrl+P &rarr; With Automatic Weights</i>).
        </div>
        <div class="prop-row" style="margin-bottom: 8px;">
          <span class="prop-label">Solver:</span>
          <select id="sel-insp-skin-mode" style="flex:1; background:var(--b-bg-input); color:var(--b-text-primary); border:1px solid var(--b-border-dark); padding:3px; border-radius:3px; font-size:11px;">
            <option value="heat" ${skinMode === 'heat' ? 'selected' : ''}>Bone Heat (Laplacian)</option>
            <option value="geodesic" ${skinMode === 'geodesic' ? 'selected' : ''}>Surface Geodesic</option>
            <option value="euclidean" ${skinMode === 'euclidean' ? 'selected' : ''}>Euclidean Distance</option>
          </select>
        </div>
        <button class="blender-btn-primary" id="btn-inspector-auto-skin" style="width: 100%; padding: 7px; background: #27ae60; color: #fff; border: none; border-radius: 4px; cursor: pointer; font-weight: 500;">
          🔗 Auto-Bind Mesh to Armature
        </button>
      </div>
    `;

    card.body.querySelector('#sel-insp-skin-mode')?.addEventListener('change', (e) => {
      insp.skinMode = e.target.value;
    });
    card.body.querySelector('#btn-inspector-auto-skin')?.addEventListener('click', () => {
      if (rigSystem) {
        const modeSel = card.body.querySelector('#sel-insp-skin-mode')?.value || insp.skinMode || 'heat';
        insp.skinMode = modeSel;
        const skinned = rigSystem.autoSkinMesh(insp.targetObject, sceneArmature, { mode: modeSel });
        if (skinned) {
          insp.setTargetObject(skinned);
          insp.render();
        }
      }
    });

    insp.contentBody.appendChild(card.card);
    return;
  }

  if (!skeleton) {
    card.body.innerHTML = `<div class="empty-inspector-msg">No armature/skeleton found on this object. Select an Armature or rigged character in the 3D Viewport.</div>`;
    insp.contentBody.appendChild(card.card);
    return;
  }

  const bones = skeleton.bones || [];
  let selectedBone = insp.selectedBone;
  if (insp.targetObject.isBone) {
    selectedBone = insp.targetObject;
  }
  if (!selectedBone && bones.length > 0) {
    selectedBone = bones[0];
  }
  insp.selectedBone = selectedBone;

  let boneOptionsHtml = '';
  bones.forEach((b) => {
    const cleanName = b.name.replace(/^mixamorig|^mixamo_/i, '');
    const isSel = selectedBone && selectedBone.uuid === b.uuid ? 'selected' : '';
    boneOptionsHtml += `<option value="${escapeHtml(b.name)}" ${isSel}>${escapeHtml(cleanName)} (${escapeHtml(b.name)})</option>`;
  });

  const degX = selectedBone ? (selectedBone.rotation.x * 180 / Math.PI).toFixed(1) : 0;
  const degY = selectedBone ? (selectedBone.rotation.y * 180 / Math.PI).toFixed(1) : 0;
  const degZ = selectedBone ? (selectedBone.rotation.z * 180 / Math.PI).toFixed(1) : 0;

  const isEditMode = !!rigSystem?.isEditBoneMode;
  const isWPMode = !!rigSystem?.isWeightPaintMode;
  const brush = rigSystem?.weightBrush || { mode: 'add', radius: 0.22, strength: 0.5, symmetryX: true };

  const descendantSet = new Set();
  if (selectedBone && typeof selectedBone.traverse === 'function') {
    selectedBone.traverse((d) => descendantSet.add(d));
  }
  const curParentName = selectedBone?.parent?.isBone ? selectedBone.parent.name : '';
  let parentOptionsHtml = `<option value="" ${!curParentName ? 'selected' : ''}>(Armature Root)</option>`;
  bones.forEach((b) => {
    if (descendantSet.has(b)) return;
    const sel = curParentName === b.name ? 'selected' : '';
    const escaped = escapeHtml(b.name);
    const cleanParent = escapeHtml(b.name.replace(/^mixamorig|^mixamo_/i, ''));
    parentOptionsHtml += `<option value="${escaped}" ${sel}>${cleanParent} (${escaped})</option>`;
  });

  const editBoneSectionHtml = isEditMode ? `
    <div style="margin-top: 10px; padding: 8px; background: rgba(243, 156, 18, 0.08); border: 1px solid rgba(243, 156, 18, 0.3); border-radius: 4px;">
      <div style="font-size: 11px; font-weight: 600; color: #f39c12; margin-bottom: 6px;">EDIT BONE OPERATIONS:</div>
      <div class="prop-row" style="gap: 4px; margin-bottom: 6px;">
        <input type="text" id="insp-edit-bone-name" value="${escapeHtml(selectedBone?.name || '')}" style="flex: 1; background: var(--b-bg-input); color: var(--b-text-primary); border: 1px solid var(--b-border-dark); padding: 3px 6px; border-radius: 3px; font-size: 11px;" />
        <button class="blender-btn" id="btn-insp-rename-bone" style="padding: 3px 8px; font-size: 11px; background: var(--b-bg-input); color: var(--b-text-primary); border: 1px solid var(--b-border-dark); border-radius: 3px; cursor: pointer;">Rename</button>
      </div>
      <div class="prop-row" style="margin-bottom: 6px;">
        <span class="prop-label">Parent:</span>
        <select id="insp-edit-bone-parent" style="flex: 1; background: var(--b-bg-input); color: var(--b-text-primary); border: 1px solid var(--b-border-dark); padding: 3px; border-radius: 3px; font-size: 11px;">
          ${parentOptionsHtml}
        </select>
      </div>
      <label style="display:flex; align-items:center; gap:6px; font-size:11px; color:var(--b-text-primary); margin-bottom:8px; cursor:pointer;">
        <input type="checkbox" id="chk-insp-bone-connect" ${rigSystem?.getBoneConnected(selectedBone) ? 'checked' : ''} ${selectedBone?.parent?.isBone ? '' : 'disabled'} />
        Connected to Parent Tail (use_connect)
      </label>
      <div style="display: grid; grid-template-columns: 1fr 1fr; gap: 6px;">
        <button class="blender-btn" id="btn-insp-extrude-bone" style="padding: 4px; font-size: 11px; background: var(--b-bg-input); border: 1px solid var(--b-border-dark); color: var(--b-text-primary); border-radius: 3px; cursor: pointer;">➕ Extrude (E)</button>
        <button class="blender-btn" id="btn-insp-add-bone" style="padding: 4px; font-size: 11px; background: var(--b-bg-input); border: 1px solid var(--b-border-dark); color: var(--b-text-primary); border-radius: 3px; cursor: pointer;">+ New Bone</button>
        <button class="blender-btn" id="btn-insp-delete-bone" style="padding: 4px; font-size: 11px; background: var(--b-bg-input); border: 1px solid var(--b-border-dark); color: var(--status-danger, #ff7675); border-radius: 3px; cursor: pointer;">🗑 Delete (X)</button>
        <button class="blender-btn" id="btn-insp-sym-bones" style="padding: 4px; font-size: 11px; background: var(--b-bg-input); border: 1px solid var(--b-border-dark); color: var(--b-text-primary); border-radius: 3px; cursor: pointer;">🪞 Sym X</button>
      </div>
    </div>
  ` : '';

  const weightBrushSectionHtml = isWPMode ? `
    <div style="margin-top: 10px; padding: 8px; background: rgba(231, 76, 60, 0.08); border: 1px solid rgba(231, 76, 60, 0.3); border-radius: 4px;">
      <div style="font-size: 11px; font-weight: 600; color: var(--status-danger, #ff7675); margin-bottom: 6px;">WEIGHT PAINT BRUSH:</div>
      <div class="prop-row" style="margin-bottom: 6px;">
        <span class="prop-label">Mode:</span>
        <select id="insp-wp-mode" style="flex: 1; background: var(--b-bg-input); color: var(--b-text-primary); border: 1px solid var(--b-border-dark); padding: 3px; border-radius: 3px; font-size: 11px;">
          <option value="add" ${brush.mode === 'add' ? 'selected' : ''}>Add</option>
          <option value="subtract" ${brush.mode === 'subtract' ? 'selected' : ''}>Subtract</option>
          <option value="smooth" ${brush.mode === 'smooth' ? 'selected' : ''}>Smooth</option>
          <option value="replace" ${brush.mode === 'replace' ? 'selected' : ''}>Replace</option>
        </select>
      </div>
      <div class="prop-row">
        <span class="prop-label">Radius:</span>
        <div style="flex:1; display:flex; align-items:center; gap:6px;">
          <input type="range" id="insp-wp-radius" min="0.02" max="1.0" step="0.02" value="${brush.radius}" style="flex:1;" />
          <span id="insp-wp-radius-val" style="width:36px; text-align:right; font-family:monospace; font-size:11px;">${Number(brush.radius).toFixed(2)}</span>
        </div>
      </div>
      <div class="prop-row">
        <span class="prop-label">Strength:</span>
        <div style="flex:1; display:flex; align-items:center; gap:6px;">
          <input type="range" id="insp-wp-strength" min="0.05" max="1.0" step="0.05" value="${brush.strength}" style="flex:1;" />
          <span id="insp-wp-strength-val" style="width:36px; text-align:right; font-family:monospace; font-size:11px;">${Number(brush.strength).toFixed(2)}</span>
        </div>
      </div>
      <label style="display:flex; align-items:center; gap:6px; font-size:11px; color:var(--b-text-primary); margin: 4px 0 8px 0; cursor:pointer;">
        <input type="checkbox" id="insp-wp-mirror" ${brush.symmetryX ? 'checked' : ''} /> Mirror Stroke Across X=0
      </label>
      <div style="display: grid; grid-template-columns: 1fr 1fr 1fr 1fr; gap: 4px;">
        <button class="blender-btn" id="btn-insp-wp-smooth" style="padding: 4px; font-size: 10px; background: var(--b-bg-input); border: 1px solid var(--b-border-dark); color: var(--b-text-primary); border-radius: 3px; cursor: pointer;">🌫 Smooth</button>
        <button class="blender-btn" id="btn-insp-wp-norm" style="padding: 4px; font-size: 10px; background: var(--b-bg-input); border: 1px solid var(--b-border-dark); color: var(--b-text-primary); border-radius: 3px; cursor: pointer;">⚖ Norm</button>
        <button class="blender-btn" id="btn-insp-wp-clean" style="padding: 4px; font-size: 10px; background: var(--b-bg-input); border: 1px solid var(--b-border-dark); color: var(--b-text-primary); border-radius: 3px; cursor: pointer;">✂ Clean</button>
        <button class="blender-btn" id="btn-insp-wp-mirror-x" style="padding: 4px; font-size: 10px; background: var(--b-bg-input); border: 1px solid var(--b-border-dark); color: var(--b-text-primary); border-radius: 3px; cursor: pointer;">🪞 Mirror</button>
      </div>
    </div>
  ` : '';

  const rollAndConstraintsHtml = rigSystem ? (() => {
    const rollDeg = Math.round(((selectedBone?.userData?.boneRollRad || 0) * 180) / Math.PI);
    const cList = selectedBone ? rigSystem.getBoneConstraints(selectedBone) : [];
    const cRowsHtml = cList.length > 0
      ? cList.map((c, ci) => `
          <div style="display:flex; align-items:center; justify-content:space-between; font-size:10px; padding:2px 4px; background:var(--surface-2, rgba(255,255,255,0.04)); border-radius:2px; margin-bottom:2px;">
            <span>${escapeHtml(c.name || c.type)}${c.targetBone ? ` → ${escapeHtml(c.targetBone)}` : ''}</span>
            <button class="blender-btn btn-rm-constraint" data-cst-idx="${ci}" style="padding:1px 5px; font-size:9px; background:transparent; border:1px solid var(--b-border-dark); color:var(--status-danger, #ff7675); border-radius:2px; cursor:pointer;">✕</button>
          </div>
        `).join('')
      : `<div style="font-size:10px; color:var(--b-text-muted);">No constraints on ${escapeHtml(selectedBone?.name || 'bone')}.</div>`;
    return `
      <div class="prop-row" style="margin-top:6px;">
        <span class="prop-label">Rest Roll:</span>
        <div style="flex:1; display:flex; align-items:center; gap:6px;">
          <input type="range" id="insp-bone-roll" min="-180" max="180" step="1" value="${rollDeg}" style="flex:1;" />
          <span id="insp-bone-roll-val" style="width:36px; text-align:right; font-family:monospace; font-size:10px;">${rollDeg}&deg;</span>
          <button class="blender-btn" id="btn-insp-recalc-roll" title="Auto-align bone roll Z-Up" style="padding:2px 5px; font-size:10px; background:var(--b-bg-input); border:1px solid var(--b-border-dark); color:var(--b-text-primary); border-radius:3px; cursor:pointer;">Z-Up</button>
        </div>
      </div>
      <div style="margin-top:8px; padding:6px; background:rgba(155, 89, 182, 0.08); border:1px solid rgba(155, 89, 182, 0.25); border-radius:4px;">
        <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:4px;">
          <span style="font-size:10px; font-weight:600; color:#bb8fce;">CONSTRAINTS &amp; LIMITS</span>
          <button class="blender-btn" id="btn-insp-humanoid-limits" style="padding:2px 6px; font-size:9px; background:var(--b-bg-input); border:1px solid var(--b-border-dark); color:var(--b-text-primary); border-radius:2px; cursor:pointer;">🦴 Humanoid Limits</button>
        </div>
        ${cRowsHtml}
        <div style="display:grid; grid-template-columns:1fr 1fr 1fr; gap:4px; margin-top:4px;">
          <button class="blender-btn" id="btn-insp-add-limit" style="padding:3px; font-size:9px; background:var(--b-bg-input); border:1px solid var(--b-border-dark); color:var(--b-text-primary); border-radius:2px; cursor:pointer;">+ Limit Rot</button>
          <button class="blender-btn" id="btn-insp-add-copyrot" style="padding:3px; font-size:9px; background:var(--b-bg-input); border:1px solid var(--b-border-dark); color:var(--b-text-primary); border-radius:2px; cursor:pointer;">+ Copy Rot</button>
          <button class="blender-btn" id="btn-insp-add-trackto" style="padding:3px; font-size:9px; background:var(--b-bg-input); border:1px solid var(--b-border-dark); color:var(--b-text-primary); border-radius:2px; cursor:pointer;">+ Track To</button>
        </div>
      </div>
    `;
  })() : '';

  const ikChainKey = insp.activeIKChainKey || 'leftArm';
  const curBlend = rigSystem ? rigSystem.getChainIKBlend(ikChainKey) : 1.0;
  const cols = rigSystem ? rigSystem.getBoneCollections(insp.targetObject) : [];
  const colRowsHtml = cols.length === 0
    ? `<div style="font-size:10px; color:var(--b-text-secondary); padding:3px 0;">No bone collections yet.</div>`
    : cols.map((col, ci) => {
        const safeColName = escapeHtml(col.name);
        return `
      <div style="display:flex; align-items:center; gap:4px; margin-bottom:4px; font-size:10px;">
        <button class="blender-btn btn-insp-col-vis" data-col-name="${safeColName}" data-col-vis="${col.visible !== false ? '1' : '0'}" title="Toggle visibility" style="padding:2px 5px; background:var(--b-bg-input); border:1px solid var(--b-border-dark); border-radius:2px; cursor:pointer; color:${col.visible !== false ? '#f39c12' : 'var(--b-text-muted)'};">${col.visible !== false ? '👁' : '🚫'}</button>
        <span style="flex:1; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;" title="${safeColName}">${safeColName} (${col.bones?.length || 0})</span>
        <button class="blender-btn btn-insp-col-assign" data-col-name="${safeColName}" title="Assign selected bone" style="padding:2px 5px; background:var(--b-bg-input); border:1px solid var(--b-border-dark); color:var(--b-text-primary); border-radius:2px; cursor:pointer;">+</button>
        <button class="blender-btn btn-insp-col-unassign" data-col-name="${safeColName}" title="Remove selected bone" style="padding:2px 5px; background:var(--b-bg-input); border:1px solid var(--b-border-dark); color:var(--b-text-primary); border-radius:2px; cursor:pointer;">−</button>
        <button class="blender-btn btn-insp-col-sel" data-col-name="${safeColName}" title="Select bones in collection" style="padding:2px 5px; background:var(--b-bg-input); border:1px solid var(--b-border-dark); color:var(--b-text-primary); border-radius:2px; cursor:pointer;">Sel</button>
        <button class="blender-btn btn-insp-col-del" data-col-idx="${ci}" title="Delete collection" style="padding:2px 5px; background:none; border:1px solid var(--b-border-dark); color:var(--status-danger, #ff7675); border-radius:2px; cursor:pointer;">✕</button>
      </div>
    `;
      }).join('');

  card.body.innerHTML = `
    <div class="prop-row" style="margin-bottom: 10px; border-bottom: 1px solid var(--b-border-dark); padding-bottom: 8px; gap: 6px;">
      <button class="blender-btn" id="btn-inspector-toggle-pose" style="flex: 1; padding: 4px 8px; background: ${rigSystem?.isPoseMode ? 'var(--b-accent-blue)' : 'var(--b-bg-input)'}; color: ${rigSystem?.isPoseMode ? '#fff' : 'var(--b-text-primary)'}; border: 1px solid var(--b-border-dark); border-radius: 3px; cursor: pointer; font-size: 11px;">
        ${rigSystem?.isPoseMode ? '🦴 Pose Mode (ON)' : '🦴 Pose Mode'}
      </button>
      <button class="blender-btn" id="btn-inspector-toggle-edit-bones" style="flex: 1; padding: 4px 8px; background: ${isEditMode ? '#d35400' : 'var(--b-bg-input)'}; color: ${isEditMode ? '#fff' : 'var(--b-text-primary)'}; border: 1px solid var(--b-border-dark); border-radius: 3px; cursor: pointer; font-size: 11px;">
        ${isEditMode ? '🧱 Edit Bones (ON)' : '🧱 Edit Bones'}
      </button>
    </div>

    <div class="prop-row">
      <span class="prop-label">Bone:</span>
      <select id="inspector-bone-select" style="flex: 1; background: var(--b-bg-input); color: var(--b-text-primary); border: 1px solid var(--b-border-dark); padding: 4px; border-radius: 3px; font-size: 11px;">
        ${boneOptionsHtml}
      </select>
    </div>

    ${editBoneSectionHtml}

    <div style="margin-top: 10px; font-size: 11px; font-weight: 600; color: var(--b-text-secondary); margin-bottom: 4px;">
      BONE ROTATION:
    </div>

    <div class="prop-row">
      <span class="prop-label" style="color: #e74c3c; font-weight: bold;">X (Pitch):</span>
      <div class="prop-slider-wrap" style="flex: 1; display: flex; align-items: center; gap: 6px;">
        <input type="range" id="bone-rot-x" min="-180" max="180" step="1" value="${degX}" style="flex: 1;" />
        <span id="bone-val-x" style="width: 48px; text-align: right; font-family: monospace; font-size: 11px;">${degX}&deg;</span>
      </div>
    </div>

    <div class="prop-row">
      <span class="prop-label" style="color: #2ecc71; font-weight: bold;">Y (Yaw):</span>
      <div class="prop-slider-wrap" style="flex: 1; display: flex; align-items: center; gap: 6px;">
        <input type="range" id="bone-rot-y" min="-180" max="180" step="1" value="${degY}" style="flex: 1;" />
        <span id="bone-val-y" style="width: 48px; text-align: right; font-family: monospace; font-size: 11px;">${degY}&deg;</span>
      </div>
    </div>

    <div class="prop-row">
      <span class="prop-label" style="color: #3498db; font-weight: bold;">Z (Roll):</span>
      <div class="prop-slider-wrap" style="flex: 1; display: flex; align-items: center; gap: 6px;">
        <input type="range" id="bone-rot-z" min="-180" max="180" step="1" value="${degZ}" style="flex: 1;" />
        <span id="bone-val-z" style="width: 48px; text-align: right; font-family: monospace; font-size: 11px;">${degZ}&deg;</span>
      </div>
    </div>

    ${rollAndConstraintsHtml}

    <div style="margin-top: 10px; padding: 8px; background: rgba(0, 206, 201, 0.06); border: 1px solid rgba(0, 206, 201, 0.25); border-radius: 4px;">
      <div style="font-size: 10px; font-weight: 600; color: #00cec9; margin-bottom: 6px;">IK / FK SWITCH &amp; BLEND:</div>
      <div class="prop-row" style="margin-bottom: 6px;">
        <span class="prop-label">Chain:</span>
        <select id="sel-insp-ik-chain" style="flex:1; background:var(--b-bg-input); color:var(--b-text-primary); border:1px solid var(--b-border-dark); padding:2px 4px; border-radius:3px; font-size:11px;">
          <option value="leftArm" ${ikChainKey === 'leftArm' ? 'selected' : ''}>Left Arm</option>
          <option value="rightArm" ${ikChainKey === 'rightArm' ? 'selected' : ''}>Right Arm</option>
          <option value="leftLeg" ${ikChainKey === 'leftLeg' ? 'selected' : ''}>Left Leg</option>
          <option value="rightLeg" ${ikChainKey === 'rightLeg' ? 'selected' : ''}>Right Leg</option>
        </select>
      </div>
      <div class="prop-row" style="margin-bottom: 6px;">
        <span class="prop-label">IK Blend:</span>
        <div style="flex:1; display:flex; align-items:center; gap:6px;">
          <input type="range" id="insp-ik-blend" min="0" max="1" step="0.05" value="${curBlend}" style="flex:1;" />
          <span id="insp-ik-blend-val" style="width:34px; text-align:right; font-family:monospace; font-size:10px;">${curBlend.toFixed(2)}</span>
        </div>
      </div>
      <div style="display:grid; grid-template-columns:1fr 1fr; gap:6px;">
        <button class="blender-btn" id="btn-insp-snap-ik-to-fk" style="padding:4px; font-size:10px; background:var(--b-bg-input); border:1px solid var(--b-border-dark); color:var(--b-text-primary); border-radius:3px; cursor:pointer;">IK &larr; FK</button>
        <button class="blender-btn" id="btn-insp-snap-fk-to-ik" style="padding:4px; font-size:10px; background:var(--b-bg-input); border:1px solid var(--b-border-dark); color:var(--b-text-primary); border-radius:3px; cursor:pointer;">FK &larr; IK</button>
      </div>
    </div>

    <div style="margin-top: 10px; padding: 8px; background: var(--surface-2, rgba(255, 255, 255, 0.03)); border: 1px solid var(--b-border-dark); border-radius: 4px;">
      <div style="font-size: 10px; font-weight: 600; color: var(--b-text-secondary); margin-bottom: 6px;">BONE COLLECTIONS:</div>
      <div style="display:flex; gap:4px; margin-bottom:6px;">
        <input type="text" id="insp-bone-col-name" placeholder="Collection name..." style="flex:1; background:var(--b-bg-input); color:var(--b-text-primary); border:1px solid var(--b-border-dark); padding:2px 6px; border-radius:3px; font-size:10px;" />
        <button class="blender-btn" id="btn-insp-add-bone-col" style="padding:2px 8px; font-size:10px; background:var(--b-bg-input); border:1px solid var(--b-border-dark); color:var(--b-text-primary); border-radius:3px; cursor:pointer;">+ New</button>
      </div>
      ${colRowsHtml}
    </div>

    <div style="margin-top: 14px; display: grid; grid-template-columns: 1fr 1fr; gap: 6px;">
      <button class="blender-btn" id="btn-inspector-toggle-ik" style="padding: 5px; font-size: 11px; background: ${rigSystem?.isIKEnabled ? '#00cec9' : 'var(--b-bg-input)'}; border: 1px solid var(--b-border-dark); color: ${rigSystem?.isIKEnabled ? '#000' : 'var(--b-text-primary)'}; cursor: pointer; border-radius: 3px; font-weight:600;">
        🦾 Two-Bone IK ${rigSystem?.isIKEnabled ? '(ON)' : '(OFF)'}
      </button>
      <button class="blender-btn" id="btn-inspector-toggle-wp" style="padding: 5px; font-size: 11px; background: ${isWPMode ? '#e74c3c' : 'var(--b-bg-input)'}; border: 1px solid var(--b-border-dark); color: ${isWPMode ? '#fff' : 'var(--b-text-primary)'}; cursor: pointer; border-radius: 3px; font-weight:600;">
        🎨 Weight Paint ${isWPMode ? '(ON)' : '(OFF)'}
      </button>
      <button class="blender-btn" id="btn-bone-key-single" style="padding: 5px; font-size: 11px; background: var(--b-bg-input); border: 1px solid var(--b-border-dark); color: var(--b-text-primary); cursor: pointer; border-radius: 3px;">
        🔑 Key Bone (I)
      </button>
      <button class="blender-btn" id="btn-bone-key-all" style="padding: 5px; font-size: 11px; background: var(--b-bg-input); border: 1px solid var(--b-border-dark); color: var(--b-text-primary); cursor: pointer; border-radius: 3px;">
        🔑 Key All (Shift+I)
      </button>
      <button class="blender-btn" id="btn-bone-reset-single" style="padding: 5px; font-size: 11px; background: var(--b-bg-input); border: 1px solid var(--b-border-dark); color: var(--b-text-primary); cursor: pointer; border-radius: 3px;">
        🔄 Reset Bone
      </button>
      <button class="blender-btn" id="btn-bone-reset-all" style="padding: 5px; font-size: 11px; background: var(--b-bg-input); border: 1px solid var(--b-border-dark); color: var(--b-text-primary); cursor: pointer; border-radius: 3px;">
        🧍 Reset All
      </button>
      <button class="blender-btn" id="btn-bone-mirror-lr" style="padding: 5px; font-size: 11px; background: var(--b-bg-input); border: 1px solid var(--b-border-dark); color: var(--b-text-primary); cursor: pointer; border-radius: 3px;">
        🪞 Mirror L ➔ R
      </button>
      <button class="blender-btn" id="btn-bone-mirror-rl" style="padding: 5px; font-size: 11px; background: var(--b-bg-input); border: 1px solid var(--b-border-dark); color: var(--b-text-primary); cursor: pointer; border-radius: 3px;">
        🪞 Mirror R ➔ L
      </button>
    </div>

    ${weightBrushSectionHtml}
  `;

  bindArmatureEvents(insp, card, rigSystem, skeleton, bones);
  insp.contentBody.appendChild(card.card);
}

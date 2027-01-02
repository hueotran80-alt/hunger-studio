import {t as translate} from '../core/i18n.js';
import {requestDecision} from './decision.js';
/**
 * Web Blender Studio - Pose & Rigging Shelf Component
 * Provides Pose Mode toggling, Two-Bone IK toggling, Weight Paint visualization,
 * Humanoid Pose Library (17+ Presets), Category Filters, Custom Pose Saving,
 * Mirroring, Rest Reset, and 1-Click Auto-Skinning.
 * File: js/ui/pose-shelf.js
 */

import { escapeHtml } from '../core/escape-html.js';
import { iconSvg, poseGlyphSvg } from './icons.js';

export class PoseShelf {
  constructor(container, options = {}) {
    this.container = typeof container === 'string' ? document.querySelector(container) : container;
    this.rigSystem = options.rigSystem || null;
    this.sceneManager = options.sceneManager || null;
    this.activePose = 'idle_natural';
    this.activeCategory = 'all';

    this._initUI();
  }

  _initUI() {
    if (!this.container) return;

    this.panel = document.createElement('div');
    this.panel.className = 'blender-pose-shelf';
    this.panel.id = 'blender-pose-shelf';
    this.panel.innerHTML = `
      <div class="shelf-header">
        <div class="shelf-title">
          ${poseGlyphSvg('idle_natural', 16)}
          <span>Pose &amp; Rigging Studio (17+ Presets, Two-Bone IK &amp; Weight Paint)</span>
        </div>
        <div class="shelf-header-controls">
          <button class="shelf-tool-btn" id="btn-toggle-ik" title="Toggle Two-Bone IK (Inverse Kinematics) for natural limb posing">
            Two-Bone IK
          </button>
          <button class="shelf-tool-btn highlight" id="btn-toggle-pin-feet" title="Keep feet planted &amp; flat when moving Hips/Root with IK">
            Pin Feet
          </button>
          <select id="sel-bone-display" class="pose-select" title="Bone Viewport Display Style">
            <option value="octahedral">Octa Bones</option>
            <option value="stick">Stick</option>
            <option value="hidden">Hide Bones</option>
          </select>
          <button class="shelf-tool-btn" id="btn-toggle-edit-bones" title="Toggle Edit Bone Mode (Add, Extrude [E], Delete [X], Symmetrize)">
            Edit Bones
          </button>
          <button class="shelf-tool-btn" id="btn-toggle-weight-paint" title="Toggle Weight Paint heatmap &amp; interactive brush">
            Weight Paint
          </button>
          <button class="shelf-tool-btn" id="btn-keyframe-pose" title="Insert Pose Keyframe on Timeline (I)">
            Key Pose (I)
          </button>
          <button class="shelf-tool-btn" id="btn-save-current-pose" title="Save current pose as a new preset">
            Save Pose
          </button>
          <button class="shelf-tool-btn" id="btn-shelf-mirror" title="Mirror arm/leg pose L to R">
            Mirror L-&gt;R
          </button>
          <button class="shelf-tool-btn" id="btn-shelf-reset" title="Reset all bones to original Rest Pose">
            Reset Pose
          </button>
          <select id="sel-shelf-rig-template" class="pose-select" title="Skeleton Template Preset (Human, Animal, Creature, Vehicle)">
            <option value="humanoid_pro">Rig: Humanoid Pro (56)</option>
            <option value="humanoid_standard">Rig: Humanoid Std (22)</option>
            <option value="quadruped">Rig: Quadruped (34)</option>
            <option value="bird">Rig: Bird / Winged (28)</option>
            <option value="fish">Rig: Fish / Aquatic (14)</option>
            <option value="serpent">Rig: Snake / Dragon (15)</option>
            <option value="arachnid">Rig: Spider / Mech (38)</option>
            <option value="vehicle">Rig: Vehicle / Rover (11)</option>
          </select>
          <button class="shelf-tool-btn" id="btn-shelf-add-rig" title="Add selected skeleton template to scene">
            + Add Rig
          </button>
          <select id="sel-shelf-skin-mode" class="pose-select" title="Automatic Skinning Weight Solver">
            <option value="heat" selected>Bone Heat</option>
            <option value="geodesic">Geodesic</option>
            <option value="euclidean">Distance</option>
          </select>
          <button class="shelf-tool-btn highlight" id="btn-shelf-auto-skin" title="Automatically fit/bind skeleton and compute weights for selected mesh or character group">
            Auto-Rig / Skin
          </button>
          <button class="btn-toggle-pose-mode" id="btn-toggle-pose-mode" title="Toggle Pose Mode (Click bones to rotate)">
            <span class="mode-dot"></span>
            <span id="txt-pose-mode-label">Mode: Object Mode</span>
          </button>
          <button class="shelf-btn-minimize" id="btn-minimize-pose-shelf" title="Minimize/Expand" aria-label="Toggle Pose Shelf">${iconSvg('chevronDown', { size: 12 })}</button>
        </div>
      </div>
      <div class="shelf-body" id="pose-shelf-body">
        <!-- Status / Guide Bar (Dynamically updated for IK or Weight Paint) -->
        <div id="pose-shelf-banner" class="pose-banner" style="display:none;">
          <span id="pose-banner-text"></span>
          <button id="btn-close-banner" class="pose-banner-close" aria-label="Dismiss banner">${iconSvg('close', { size: 12 })}</button>
        </div>

        <!-- Edit Bone Contextual Bar -->
        <div id="pose-edit-bones-bar" class="pose-context-bar pose-context-bar--edit" style="display:none;">
          <span class="pose-context-title">Edit Bones:</span>
          <span id="edit-bone-active-label" class="pose-active-badge">None</span>
          <button class="shelf-tool-btn" id="btn-edit-bone-extrude" title="Extrude child bone (E)">Extrude (E)</button>
          <button class="shelf-tool-btn" id="btn-edit-bone-add" title="Add child bone">+ Bone</button>
          <button class="shelf-tool-btn" id="btn-edit-bone-delete" title="Delete selected bone &amp; remap weights (X)">Delete (X)</button>
          <button class="shelf-tool-btn" id="btn-edit-bone-sym" title="Symmetrize Left to Right across X=0">Sym X</button>
          <button class="shelf-tool-btn highlight" id="btn-edit-bone-done" title="Exit Edit Bone Mode &amp; recompute bind inverses">Apply</button>
        </div>

        <!-- Two-Bone IK / FK Blend Bar -->
        <div id="pose-ik-blend-bar" class="pose-context-bar pose-context-bar--ik" style="display:none;">
          <span class="pose-context-title">IK/FK:</span>
          <select id="sel-shelf-ik-chain" class="pose-select">
            <option value="leftArm">Left Arm</option>
            <option value="rightArm">Right Arm</option>
            <option value="leftLeg">Left Leg</option>
            <option value="rightLeg">Right Leg</option>
          </select>
          <label class="pose-context-field">
            <span>IK Blend</span>
            <input type="range" id="shelf-ik-blend" class="pose-range" min="0" max="1" step="0.05" value="1">
            <span id="shelf-ik-blend-val" class="pose-num-val tabular-nums">1.00</span>
          </label>
          <button class="shelf-tool-btn" id="btn-shelf-snap-ik-fk" title="Snap IK Handles to current FK Pose">IK -&gt; FK</button>
          <button class="shelf-tool-btn" id="btn-shelf-snap-fk-ik" title="Bake/Snap FK Pose to current IK Result">FK -&gt; IK</button>
        </div>

        <!-- Weight Paint Brush Contextual Bar -->
        <div id="pose-weight-brush-bar" class="pose-context-bar pose-context-bar--weight" style="display:none;">
          <span class="pose-context-title">Brush:</span>
          <select id="wp-brush-mode" class="pose-select">
            <option value="add">Add</option>
            <option value="subtract">Subtract</option>
            <option value="smooth">Smooth</option>
            <option value="replace">Replace</option>
          </select>
          <label class="pose-context-field">
            <span>Radius</span>
            <input type="range" id="wp-brush-radius" class="pose-range" min="0.02" max="1.0" step="0.02" value="0.22">
            <span id="wp-radius-val" class="pose-num-val tabular-nums">0.22</span>
          </label>
          <label class="pose-context-field">
            <span>Strength</span>
            <input type="range" id="wp-brush-strength" class="pose-range" min="0.05" max="1.0" step="0.05" value="0.50">
            <span id="wp-strength-val" class="pose-num-val tabular-nums">0.50</span>
          </label>
          <label class="pose-context-check">
            <input type="checkbox" id="wp-brush-mirror" checked> Mirror X
          </label>
          <button class="shelf-tool-btn" id="btn-wp-smooth-all" title="Smooth vertex weights">Smooth</button>
          <button class="shelf-tool-btn" id="btn-wp-normalize" title="Normalize vertex weights to sum=1">Normalize</button>
          <button class="shelf-tool-btn" id="btn-wp-clean" title="Prune tiny weights (&lt;0.01) &amp; cap 4 influences">Clean</button>
          <button class="shelf-tool-btn" id="btn-wp-mirror-x" title="Mirror Left vertex weights to Right across X=0">Mirror W</button>
          <button class="shelf-tool-btn" id="btn-wp-transfer" title="Transfer weights from rigged body onto selected cloth/prop mesh">Transfer W</button>
        </div>

        <div class="pose-category-tabs" id="pose-category-tabs">
          <button class="pose-cat-btn active" data-cat="all">All (17+)</button>
          <button class="pose-cat-btn" data-cat="basic">Basic / Idle</button>
          <button class="pose-cat-btn" data-cat="action">Combat &amp; Action</button>
          <button class="pose-cat-btn" data-cat="locomotion">Locomotion &amp; Expression</button>
          <button class="pose-cat-btn" data-cat="custom">Custom Poses</button>
        </div>
        <div class="pose-presets-row" id="pose-presets-row"></div>
      </div>
    `;

    this.container.appendChild(this.panel);
    this.renderPoses();
    this._bindEvents();

    if (typeof window !== 'undefined') {
      window.addEventListener('blender:custom-pose-added', () => {
        this.renderPoses();
      });
      window.addEventListener('blender:mode-changed', (e) => {
        const isPose = e.detail?.mode === 'pose';
        const btnMode = this.panel.querySelector('#btn-toggle-pose-mode');
        const txtMode = this.panel.querySelector('#txt-pose-mode-label');
        if (btnMode) btnMode.classList.toggle('active', isPose);
        if (txtMode) txtMode.textContent = isPose ? 'Mode: Pose Mode (Bones)' : 'Mode: Object Mode';
      });
      window.addEventListener('blender:ik-mode-changed', (e) => {
        const isIK = !!e.detail?.isIKEnabled;
        const btnIK = this.panel.querySelector('#btn-toggle-ik');
        if (btnIK) {
          btnIK.classList.toggle('highlight', isIK);
          btnIK.classList.toggle('is-ik-active', isIK);
        }
        const ikBar = this.panel.querySelector('#pose-ik-blend-bar');
        if (ikBar) ikBar.style.display = isIK ? 'flex' : 'none';
        if (isIK && this.rigSystem) {
          const key = this.panel.querySelector('#sel-shelf-ik-chain')?.value || 'leftArm';
          const b = this.rigSystem.getChainIKBlend(key);
          const sl = this.panel.querySelector('#shelf-ik-blend');
          const lbl = this.panel.querySelector('#shelf-ik-blend-val');
          if (sl) sl.value = String(b);
          if (lbl) lbl.textContent = b.toFixed(2);
        }
        this._updateBanner();
      });
      window.addEventListener('blender:weight-paint-mode-changed', (e) => {
        const isWP = !!e.detail?.active;
        const btnWP = this.panel.querySelector('#btn-toggle-weight-paint');
        if (btnWP) {
          btnWP.classList.toggle('highlight', isWP);
          btnWP.classList.toggle('is-wp-active', isWP);
        }
        const wpBar = this.panel.querySelector('#pose-weight-brush-bar');
        if (wpBar) wpBar.style.display = isWP ? 'flex' : 'none';
        this._syncWeightBrushUI(e.detail?.brush);
        this._updateBanner(e.detail?.bone);
      });
      window.addEventListener('blender:weight-brush-changed', (e) => {
        this._syncWeightBrushUI(e.detail);
      });
      window.addEventListener('blender:edit-bone-mode-changed', (e) => {
        const isEdit = !!e.detail?.active;
        const btnEdit = this.panel.querySelector('#btn-toggle-edit-bones');
        if (btnEdit) {
          btnEdit.classList.toggle('highlight', isEdit);
          btnEdit.classList.toggle('is-edit-active', isEdit);
        }
        const editBar = this.panel.querySelector('#pose-edit-bones-bar');
        if (editBar) editBar.style.display = isEdit ? 'flex' : 'none';
        const lbl = this.panel.querySelector('#edit-bone-active-label');
        if (lbl) lbl.textContent = this.rigSystem?.activeBone?.name || 'None';
        this._updateBanner();
      });
      window.addEventListener('blender:edit-bone-updated', () => {
        const lbl = this.panel.querySelector('#edit-bone-active-label');
        if (lbl) lbl.textContent = this.rigSystem?.activeBone?.name || 'None';
      });
      window.addEventListener('blender:bone-selected', (e) => {
        const name = e.detail?.bone?.name || this.rigSystem?.activeBone?.name || 'None';
        const lbl = this.panel.querySelector('#edit-bone-active-label');
        if (lbl) lbl.textContent = name;
        if (this.rigSystem?.isWeightPaintMode) {
          this._updateBanner(name);
        }
      });
    }
  }

  _syncWeightBrushUI(brush = null) {
    const b = brush || this.rigSystem?.weightBrush;
    if (!b) return;
    const modeEl = this.panel.querySelector('#wp-brush-mode');
    const radEl = this.panel.querySelector('#wp-brush-radius');
    const radVal = this.panel.querySelector('#wp-radius-val');
    const strEl = this.panel.querySelector('#wp-brush-strength');
    const strVal = this.panel.querySelector('#wp-strength-val');
    const mirEl = this.panel.querySelector('#wp-brush-mirror');
    if (modeEl && document.activeElement !== modeEl) modeEl.value = b.mode;
    if (radEl && document.activeElement !== radEl) radEl.value = String(b.radius);
    if (radVal) radVal.textContent = Number(b.radius).toFixed(2);
    if (strEl && document.activeElement !== strEl) strEl.value = String(b.strength);
    if (strVal) strVal.textContent = Number(b.strength).toFixed(2);
    if (mirEl) mirEl.checked = !!b.symmetryX;
  }

  _updateBanner(activeBone = null) {
    const banner = this.panel.querySelector('#pose-shelf-banner');
    const txt = this.panel.querySelector('#pose-banner-text');
    if (!banner || !txt) return;

    banner.classList.remove('pose-banner--edit', 'pose-banner--weight', 'pose-banner--ik');

    if (this.rigSystem?.isEditBoneMode) {
      banner.style.display = 'flex';
      banner.classList.add('pose-banner--edit');
      txt.innerHTML = '<b>Edit Bone Mode:</b> Drag joints to move rest pose, <b>[E]</b> Extrude, <b>[X]</b> Delete, or <b>Sym X</b> to mirror.';
    } else if (this.rigSystem?.isWeightPaintMode) {
      banner.style.display = 'flex';
      banner.classList.add('pose-banner--weight');
      const boneInfo = escapeHtml(activeBone || this.rigSystem.activeBone?.name || 'None');
      txt.innerHTML = `<b>Weight Paint Mode:</b> Bone [<b>${boneInfo}</b>] | Drag on mesh to paint, <b>[ / ]</b> Brush radius`;
    } else if (this.rigSystem?.isIKEnabled) {
      banner.style.display = 'flex';
      banner.classList.add('pose-banner--ik');
      txt.innerHTML = '<b>Two-Bone IK Active:</b> Drag the cyan (Arms) or green (Legs) Target spheres in the Viewport to bend elbows and knees naturally.';
    } else {
      banner.style.display = 'none';
    }
  }

  renderPoses() {
    if (!this.rigSystem) return;
    const row = this.panel.querySelector('#pose-presets-row');
    if (!row) return;

    row.innerHTML = '';
    const poses = this.rigSystem.getPosePresets();

    Object.entries(poses).forEach(([key, pose]) => {
      // Filter by category
      if (this.activeCategory !== 'all') {
        if (this.activeCategory === 'custom' && pose.category !== 'custom') return;
        if (this.activeCategory !== 'custom' && pose.category !== this.activeCategory) return;
      }

      const btn = document.createElement('button');
      btn.className = 'pose-chip-btn';
      if (this.activePose === key) btn.classList.add('active');
      btn.dataset.key = key;
      btn.title = `Apply Pose: ${pose.name}`;

      const glyphKey = pose.poseGlyph || (pose.icon && /^[a-z0-9_]+$/i.test(pose.icon) ? pose.icon : key);
      btn.innerHTML = `
        <span class="pose-icon">${poseGlyphSvg(glyphKey, 20)}</span>
        <span class="pose-name">${escapeHtml(pose.name.split('(')[0].trim())}</span>
      `;

      btn.addEventListener('click', () => {
        this.applySelectedPose(key);
      });

      row.appendChild(btn);
    });

    if (row.children.length === 0) {
      row.innerHTML = '<div class="pose-empty-msg">No poses found in this category.</div>';
    }
  }

  applySelectedPose(poseKey) {
    if (!this.rigSystem) return;

    const btns = this.panel.querySelectorAll('.pose-chip-btn');
    btns.forEach(b => b.classList.toggle('active', b.dataset.key === poseKey));
    this.activePose = poseKey;

    let target = this.rigSystem.activeCharacter;
    if (!target && this.sceneManager) {
      target = this.sceneManager.getActiveObject();
    }
    if (!target && typeof window !== 'undefined' && window.scene) {
      window.scene.traverse((child) => {
        if (!target && (child.isSkinnedMesh || (child.userData && child.userData.skeleton) || child.name.includes('Human') || child.name.includes('Mannequin') || child.name.includes('Armature'))) {
          target = child;
        }
      });
    }

    if (!target) {
      if (typeof window !== 'undefined' && window.codeEditor) {
        window.codeEditor.log('warn', 'Please select a rigged character in the 3D Viewport before applying a pose.');
      }
      return;
    }

    const ok = this.rigSystem.applyPose(target, poseKey);
    if (ok && typeof window !== 'undefined' && window.codeEditor) {
      const poseInfo = this.rigSystem.getPosePresets()[poseKey];
      window.codeEditor.log('success', `Applied pose [${poseInfo ? poseInfo.name : poseKey}] successfully.`);
    }
  }

  _bindEvents() {
    const btnMode = this.panel.querySelector('#btn-toggle-pose-mode');
    const txtMode = this.panel.querySelector('#txt-pose-mode-label');
    const btnMin = this.panel.querySelector('#btn-minimize-pose-shelf');
    const body = this.panel.querySelector('#pose-shelf-body');
    const catBtns = this.panel.querySelectorAll('.pose-cat-btn');

    catBtns.forEach(btn => {
      btn.addEventListener('click', () => {
        catBtns.forEach(b => b.classList.remove('active'));
        btn.classList.add('active');
        this.activeCategory = btn.dataset.cat;
        this.renderPoses();
      });
    });

    if (btnMode && this.rigSystem) {
      btnMode.addEventListener('click', () => {
        const newMode = !this.rigSystem.isPoseMode;
        this.rigSystem.setPoseMode(newMode);
        btnMode.classList.toggle('active', newMode);
        if (txtMode) {
          txtMode.textContent = newMode ? 'Mode: Pose Mode (Bones)' : 'Mode: Object Mode';
        }
      });
    }

    // Toggle Two-Bone IK
    this.panel.querySelector('#btn-toggle-ik')?.addEventListener('click', () => {
      if (this.rigSystem) {
        let target = this.rigSystem.activeCharacter || (this.sceneManager ? this.sceneManager.getActiveObject() : null);
        if (target) this.rigSystem.activeCharacter = target;
        const isEnabled = !this.rigSystem.isIKEnabled;
        this.rigSystem.setIKEnabled(isEnabled);
        if (window.codeEditor) {
          window.codeEditor.log(
            'info',
            isEnabled
              ? 'Two-Bone IK ENABLED: Drag the cyan/green target handles to pose limbs.'
              : 'Two-Bone IK DISABLED.'
          );
        }
      }
    });

    // Toggle Pin Feet IK during Hips/Root transforms
    const btnPinFeet = this.panel.querySelector('#btn-toggle-pin-feet');
    if (btnPinFeet) {
      btnPinFeet.addEventListener('click', () => {
        if (!this.rigSystem) return;
        const next = this.rigSystem.setPinFeetIK(!this.rigSystem.pinFeetIK);
        btnPinFeet.classList.toggle('highlight', next);
        if (window.codeEditor) {
          window.codeEditor.log('info', next ? 'Foot-Pinning IK ON (Feet stay planted when moving Hips).' : 'Foot-Pinning IK OFF.');
        }
      });
    }

    // Bone Viewport Display Mode
    this.panel.querySelector('#sel-bone-display')?.addEventListener('change', (e) => {
      this.rigSystem?.setBoneDisplayMode(e.target.value);
    });

    // Keyframe Pose Shortcut Button
    this.panel.querySelector('#btn-keyframe-pose')?.addEventListener('click', (e) => {
      if (!this.rigSystem) return;
      const target = this.rigSystem.activeCharacter || (this.sceneManager ? this.sceneManager.getActiveObject() : null);
      const boneArg = e.shiftKey ? 'all' : (this.rigSystem.activeBone || 'all');
      const res = this.rigSystem.keyframePoseToTimeline(target, boneArg);
      if (window.codeEditor) {
        window.codeEditor.log('success', `Keyframed ${res.count} bone(s) at frame ${res.frame}`);
      }
    });

    // Toggle Edit Bone Mode
    this.panel.querySelector('#btn-toggle-edit-bones')?.addEventListener('click', () => {
      if (this.rigSystem) {
        if (this.rigSystem.isEditBoneMode) {
          this.rigSystem.exitEditBoneMode();
        } else {
          const target = this.rigSystem.activeCharacter || (this.sceneManager ? this.sceneManager.getActiveObject() : null);
          this.rigSystem.enterEditBoneMode(target);
        }
      }
    });

    this.panel.querySelector('#btn-edit-bone-extrude')?.addEventListener('click', () => {
      this.rigSystem?.extrudeBone();
    });
    this.panel.querySelector('#btn-edit-bone-add')?.addEventListener('click', () => {
      this.rigSystem?.addBone(this.rigSystem.activeBone);
    });
    this.panel.querySelector('#btn-edit-bone-delete')?.addEventListener('click', () => {
      this.rigSystem?.deleteBone();
    });
    this.panel.querySelector('#btn-edit-bone-sym')?.addEventListener('click', () => {
      this.rigSystem?.symmetrizeBones('left_to_right');
    });
    this.panel.querySelector('#btn-edit-bone-done')?.addEventListener('click', () => {
      this.rigSystem?.exitEditBoneMode();
    });

    this.panel.querySelector('#sel-shelf-ik-chain')?.addEventListener('change', (e) => {
      if (!this.rigSystem) return;
      const b = this.rigSystem.getChainIKBlend(e.target.value);
      const sl = this.panel.querySelector('#shelf-ik-blend');
      const lbl = this.panel.querySelector('#shelf-ik-blend-val');
      if (sl) sl.value = String(b);
      if (lbl) lbl.textContent = b.toFixed(2);
    });
    this.panel.querySelector('#shelf-ik-blend')?.addEventListener('input', (e) => {
      if (!this.rigSystem) return;
      const key = this.panel.querySelector('#sel-shelf-ik-chain')?.value || 'leftArm';
      const val = parseFloat(e.target.value);
      const lbl = this.panel.querySelector('#shelf-ik-blend-val');
      if (lbl) lbl.textContent = val.toFixed(2);
      this.rigSystem.setChainIKBlend(key, val);
    });
    this.panel.querySelector('#btn-shelf-snap-ik-fk')?.addEventListener('click', () => {
      if (!this.rigSystem) return;
      const key = this.panel.querySelector('#sel-shelf-ik-chain')?.value || 'leftArm';
      this.rigSystem.snapIKToFK(key);
      const sl = this.panel.querySelector('#shelf-ik-blend');
      const lbl = this.panel.querySelector('#shelf-ik-blend-val');
      if (sl) sl.value = '1';
      if (lbl) lbl.textContent = '1.00';
    });
    this.panel.querySelector('#btn-shelf-snap-fk-ik')?.addEventListener('click', () => {
      if (!this.rigSystem) return;
      const key = this.panel.querySelector('#sel-shelf-ik-chain')?.value || 'leftArm';
      this.rigSystem.snapFKToIK(key);
      const sl = this.panel.querySelector('#shelf-ik-blend');
      const lbl = this.panel.querySelector('#shelf-ik-blend-val');
      if (sl) sl.value = '0';
      if (lbl) lbl.textContent = '0.00';
    });

    // Toggle Weight Paint
    this.panel.querySelector('#btn-toggle-weight-paint')?.addEventListener('click', () => {
      if (this.rigSystem) {
        let target = this.rigSystem.activeCharacter || (this.sceneManager ? this.sceneManager.getActiveObject() : null);
        const active = this.rigSystem.toggleWeightPaintMode(target);
        if (window.codeEditor) {
          window.codeEditor.log(
            'info',
            active
              ? 'Weight Paint ENABLED: Drag on mesh to paint weights, click bones to switch.'
              : 'Weight Paint DISABLED.'
          );
        }
      }
    });

    this.panel.querySelector('#wp-brush-mode')?.addEventListener('change', (e) => {
      this.rigSystem?.setWeightBrush({ mode: e.target.value });
    });
    this.panel.querySelector('#wp-brush-radius')?.addEventListener('input', (e) => {
      this.rigSystem?.setWeightBrush({ radius: parseFloat(e.target.value) });
    });
    this.panel.querySelector('#wp-brush-strength')?.addEventListener('input', (e) => {
      this.rigSystem?.setWeightBrush({ strength: parseFloat(e.target.value) });
    });
    this.panel.querySelector('#wp-brush-mirror')?.addEventListener('change', (e) => {
      this.rigSystem?.setWeightBrush({ symmetryX: !!e.target.checked });
    });
    this.panel.querySelector('#btn-wp-smooth-all')?.addEventListener('click', () => {
      this.rigSystem?.smoothWeights(this.rigSystem.weightPaintMesh, this.rigSystem.activeBone, 1, 0.5, true);
    });
    this.panel.querySelector('#btn-wp-normalize')?.addEventListener('click', () => {
      this.rigSystem?.normalizeWeights(this.rigSystem.weightPaintMesh, true);
    });
    this.panel.querySelector('#btn-wp-clean')?.addEventListener('click', () => {
      const res = this.rigSystem?.cleanWeights(this.rigSystem.weightPaintMesh, 0.01, 4, true);
      if (res && window.codeEditor) {
        window.codeEditor.log('info', `Cleaned weights: ${res.cleanedVertices} vertices updated, ${res.removedSlots} tiny slots pruned.`);
      }
    });
    this.panel.querySelector('#btn-wp-mirror-x')?.addEventListener('click', () => {
      this.rigSystem?.mirrorWeightsX(this.rigSystem.weightPaintMesh, 'left', null, true);
    });
    this.panel.querySelector('#btn-wp-transfer')?.addEventListener('click', () => {
      if (!this.rigSystem) return;
      const targetMesh = this.sceneManager ? this.sceneManager.getActiveObject() : null;
      let sourceChar = this.rigSystem.activeCharacter;
      if (targetMesh && !targetMesh.isSkinnedMesh && targetMesh.isMesh && sourceChar) {
        const res = this.rigSystem.transferWeights(sourceChar, targetMesh, { recordUndo: true });
        if (res && this.sceneManager) this.sceneManager.select(res);
      } else if (window.codeEditor) {
        window.codeEditor.log('warn', 'Select an unrigged cloth/accessory Mesh (with an active rigged character) to transfer weights.');
      }
    });

    // Close Banner button
    this.panel.querySelector('#btn-close-banner')?.addEventListener('click', () => {
      const banner = this.panel.querySelector('#pose-shelf-banner');
      if (banner) banner.style.display = 'none';
    });

    // Save Custom Pose
    this.panel.querySelector('#btn-save-current-pose')?.addEventListener('click', async () => {
      const original = this.rigSystem?.activeCharacter || this.sceneManager?.getActiveObject();
      const name = await requestDecision(translate('shell.pose'), {initial:'My Warrior Pose'});
      if (original !== (this.rigSystem?.activeCharacter || this.sceneManager?.getActiveObject())) return;
      if (name && this.rigSystem) {
        let target = this.rigSystem.activeCharacter || (this.sceneManager ? this.sceneManager.getActiveObject() : null);
        const key = this.rigSystem.saveCustomPose(name, target);
        if (key && window.codeEditor) {
          window.codeEditor.log('success', `Saved new pose [${name}] to Pose Library.`);
        }
      }
    });

    // Mirror L -> R
    this.panel.querySelector('#btn-shelf-mirror')?.addEventListener('click', () => {
      if (this.rigSystem) {
        let target = this.rigSystem.activeCharacter || (this.sceneManager ? this.sceneManager.getActiveObject() : null);
        this.rigSystem.mirrorPose(target, 'left_to_right');
        if (window.codeEditor) {
          window.codeEditor.log('info', 'Mirrored pose from Left to Right.');
        }
      }
    });

    // Reset Pose
    this.panel.querySelector('#btn-shelf-reset')?.addEventListener('click', () => {
      if (this.rigSystem) {
        let target = this.rigSystem.activeCharacter || (this.sceneManager ? this.sceneManager.getActiveObject() : null);
        if (!this.rigSystem.resetPose(target, null, { recordUndo: true })) return;
        if (window.codeEditor) {
          window.codeEditor.log('info', 'Reset all bone joints to Rest Pose.');
        }
      }
    });

    // Add Skeleton Template
    this.panel.querySelector('#btn-shelf-add-rig')?.addEventListener('click', () => {
      if (!this.rigSystem) return;
      const tplId = this.panel.querySelector('#sel-shelf-rig-template')?.value || 'humanoid_pro';
      const res = this.rigSystem.createSkeletonFromTemplate(tplId, { addToScene: true });
      if (res?.armatureGroup && this.sceneManager) {
        this.sceneManager.select(res.armatureGroup);
      }
      if (res && window.codeEditor) {
        window.codeEditor.log('success', `Added skeleton template [${res.template?.name || tplId}] (${res.bones?.length || 0} bones).`);
      }
    });

    // Auto-Rig / Auto-Skinning (handles both single Mesh + existing armature and full Group Auto-Rig)
    this.panel.querySelector('#btn-shelf-auto-skin')?.addEventListener('click', () => {
      if (!this.rigSystem) return;
      const target = this.sceneManager ? this.sceneManager.getActiveObject() : null;
      if (!target) {
        if (window.codeEditor) {
          window.codeEditor.log('warn', 'Select a Mesh or Character Group in the scene before running Auto-Rig / Skin.');
        }
        return;
      }
      const mode = this.panel.querySelector('#sel-shelf-skin-mode')?.value || 'heat';
      const tplId = this.panel.querySelector('#sel-shelf-rig-template')?.value || 'humanoid_pro';
      let sceneArmature = null;
      if (window.scene) {
        window.scene.traverse(o => {
          if (!sceneArmature && (o.userData?.isArmature || o.userData?.skeleton || o.isSkeleton)) {
            sceneArmature = o;
          }
        });
      }
      if (target.isMesh && sceneArmature) {
        const skinned = this.rigSystem.autoSkinMesh(target, sceneArmature, { mode });
        if (skinned && this.sceneManager) {
          this.sceneManager.select(skinned);
        }
        return;
      }
      const rigged = this.rigSystem.autoRigCharacter(target, { templateId: tplId, mode });
      if (rigged?.character) {
        this.sceneManager?.select(rigged.character);
        if (window.codeEditor) {
          window.codeEditor.log('success', `Auto-Rigged "${rigged.character.name}" (${rigged.quality?.boneCount || 0} bones, ${rigged.silhouette?.detectedPose || 'Standard'}).`);
        }
      } else if (window.codeEditor) {
        window.codeEditor.log('warn', 'Select a Mesh or Character Group with geometry to Auto-Rig.');
      }
    });

    if (btnMin && body) {
      btnMin.addEventListener('click', () => {
        const isCollapsed = body.classList.toggle('collapsed');
        btnMin.innerHTML = iconSvg(isCollapsed ? 'chevronRight' : 'chevronDown', { size: 12 });
      });
    }
  }
}

export default PoseShelf;

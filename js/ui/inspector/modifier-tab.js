/**
 * Inspector Lazy Modifier Stack Tab (Add, Reorder, Toggle, Apply, Remove).
 * Extracted from js/ui/inspector.js (Track 5.3 Wave 2).
 */
import { escapeHtml } from '../../core/escape-html.js';
import { getModifierStack } from '../../core/modifiers.js';
import * as ModifierStack from '../../core/modifier-stack.js';
import { bevelPreset } from '../../core/cad-bevel.js';
import { renderCoreModifierControlsA } from './modifier-controls-a.js';
import { renderCoreModifierControlsB } from './modifier-controls-b.js';
import { renderScrewModifierControls, renderWeightedNormalModifierControls, renderProModifierControls } from './modifier-controls-pro.js';

function runStackOp(insp, promise, { rerender = true } = {}) {
  promise
    .then(() => {
      insp._stackError = null;
      if (insp.sceneManager?.requestRender) insp.sceneManager.requestRender();
      if (rerender) insp.render();
    })
    .catch((err) => {
      if (err?.cancelled) return;
      insp._stackError = String((err && err.message) || err);
      insp.render();
    });
}

function modifierIconSvg(type) {
  switch (type) {
    case 'array':
      return `<svg class="modifier-card-icon" viewBox="0 0 16 16"><rect x="1" y="5" width="6" height="6" rx="1" fill="currentColor"/><rect x="8" y="5" width="6" height="6" rx="1" fill="currentColor" opacity="0.6"/></svg>`;
    case 'mirror':
      return `<svg class="modifier-card-icon" viewBox="0 0 16 16"><path d="M7 2L2 14h5V2zm2 0v12h5L9 2z" fill="currentColor"/></svg>`;
    case 'wireframe':
      return `<svg class="modifier-card-icon" viewBox="0 0 16 16"><path d="M2 2h12v12H2V2zm1 1v10h10V3H3zm2 2h6v6H5V5z" fill="currentColor"/></svg>`;
    case 'bevel':
      return `<svg class="modifier-card-icon" viewBox="0 0 16 16"><path d="M4 1h8l3 3v8l-3 3H4l-3-3V4l3-3z" fill="none" stroke="currentColor" stroke-width="1.5"/></svg>`;
    case 'solidify':
      return `<svg class="modifier-card-icon" viewBox="0 0 16 16"><rect x="2" y="2" width="12" height="12" rx="1" fill="none" stroke="currentColor" stroke-width="1.5"/><rect x="5" y="5" width="6" height="6" rx="0.5" fill="currentColor" opacity="0.6"/></svg>`;
    case 'displace':
      return `<svg class="modifier-card-icon" viewBox="0 0 16 16"><path d="M1 12c3-4 5 2 8-2s4 1 6-4" fill="none" stroke="currentColor" stroke-width="1.8"/><circle cx="5" cy="6" r="1.5" fill="currentColor"/></svg>`;
    case 'smooth':
      return `<svg class="modifier-card-icon" viewBox="0 0 16 16"><path d="M2 13C5 7 11 7 14 13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>`;
    case 'randomize':
      return `<svg class="modifier-card-icon" viewBox="0 0 16 16"><circle cx="4" cy="4" r="1.5" fill="currentColor"/><circle cx="11" cy="6" r="2" fill="currentColor"/><circle cx="6" cy="11" r="1.8" fill="currentColor"/><circle cx="12" cy="12" r="1.2" fill="currentColor"/></svg>`;
    case 'subdivide':
    case 'subdivision':
      return `<svg class="modifier-card-icon" viewBox="0 0 16 16"><circle cx="8" cy="8" r="6" fill="none" stroke="currentColor" stroke-width="1.5"/><path d="M8 2v12M2 8h12" stroke="currentColor" stroke-width="1"/></svg>`;
    case 'boolean':
    case 'bool':
      return `<svg class="modifier-card-icon" viewBox="0 0 16 16"><rect x="2" y="4" width="8" height="8" rx="1" fill="currentColor" opacity="0.6"/><rect x="6" y="4" width="8" height="8" rx="1" fill="none" stroke="currentColor" stroke-width="1.4" stroke-dasharray="2 1.5"/></svg>`;
    case 'decimate':
      return `<svg class="modifier-card-icon" viewBox="0 0 16 16"><polygon points="8,2 14,13 2,13" fill="none" stroke="currentColor" stroke-width="1.5"/><line x1="5" y1="8" x2="11" y2="8" stroke="currentColor" stroke-width="1.2"/></svg>`;
    case 'screw':
    case 'lathe':
      return `<svg class="modifier-card-icon" viewBox="0 0 16 16"><ellipse cx="8" cy="4" rx="5" ry="2" fill="none" stroke="currentColor" stroke-width="1.3"/><path d="M3 4c0 3 10 3 10 6s-10 2-10 4" fill="none" stroke="currentColor" stroke-width="1.3"/></svg>`;
    case 'weighted_normal':
    case 'weightednormal':
      return `<svg class="modifier-card-icon" viewBox="0 0 16 16"><rect x="3" y="6" width="10" height="7" fill="none" stroke="currentColor" stroke-width="1.4"/><path d="M8 6V1M6 3l2-2 2 2" fill="none" stroke="currentColor" stroke-width="1.4"/></svg>`;
    default:
      return `<svg class="modifier-card-icon" viewBox="0 0 16 16"><rect x="2" y="2" width="12" height="12" rx="2" fill="currentColor"/></svg>`;
  }
}

function renderModifierControls(insp, mesh, mod, body) {
  const onParamChange = (newParams) => {
    const idx = getModifierStack(mesh).findIndex((m) => m.id === mod.id);
    if (idx < 0) return;
    if (mod.type === 'bevel' && mod.params.cadSolid) {
      runStackOp(insp, ModifierStack.updateModifier(mesh, idx, newParams, { sceneManager:insp.sceneManager }));
      return;
    }
    runStackOp(insp, ModifierStack.scrubModifier(mesh, idx, newParams, {
      sceneManager: insp.sceneManager,
      description: 'Update modifier'
    }), { rerender: false });
  };

  if (renderCoreModifierControlsA(mod, body, onParamChange)) return;
  if (renderCoreModifierControlsB(insp, mesh, mod, body, onParamChange)) return;

  const modType = (mod.type || '').toLowerCase();
  if (modType === 'screw' || modType === 'lathe') {
    renderScrewModifierControls(body, mod, onParamChange);
  } else if (modType === 'weighted_normal' || modType === 'weightednormal') {
    renderWeightedNormalModifierControls(body, mod, onParamChange);
  } else {
    renderProModifierControls(insp, body, mod, mesh, onParamChange);
  }
}

function createModifierCard(insp, mesh, mod, index) {
  const card = document.createElement('div');
  card.className = `modifier-card ${mod.enabled ? '' : 'disabled'}`;
  card.dataset.id = mod.id;

  const header = document.createElement('div');
  header.className = 'modifier-card-header';
  header.innerHTML = `
    <div class="modifier-card-title-group" title="Click to collapse/expand">
      <span class="prop-card-arrow">&#9662;</span>
      ${modifierIconSvg(mod.type)}
      <span>${escapeHtml(mod.name)}</span>
    </div>
    <div class="modifier-card-actions">
      <button class="mod-btn mod-btn-up" title="Move Modifier Up" style="padding:1px 5px;font-size:10px;">▲</button>
      <button class="mod-btn mod-btn-down" title="Move Modifier Down" style="padding:1px 5px;font-size:10px;">▼</button>
      <button class="mod-btn mod-btn-toggle ${mod.enabled ? 'active' : ''}" title="${mod.enabled ? 'Disable Modifier' : 'Enable Modifier'}">
        ${mod.enabled ? '👁' : '🚫'}
      </button>
      <button class="mod-btn mod-btn-apply" title="Apply modifier permanently to base geometry">
        Apply
      </button>
      <button class="mod-btn mod-btn-remove" title="Remove modifier">
        ✕
      </button>
    </div>
  `;

  header.querySelector('.modifier-card-title-group').addEventListener('click', () => {
    card.classList.toggle('collapsed');
  });

  const stackCount = getModifierStack(mesh).length;
  const btnUp = header.querySelector('.mod-btn-up');
  const btnDown = header.querySelector('.mod-btn-down');
  if (btnUp) {
    btnUp.disabled = index <= 0;
    btnUp.addEventListener('click', (e) => {
      e.stopPropagation();
      const idx = getModifierStack(mesh).findIndex((m) => m.id === mod.id);
      if (idx > 0) runStackOp(insp, ModifierStack.reorderModifier(mesh, idx, idx - 1, { sceneManager: insp.sceneManager }));
    });
  }
  if (btnDown) {
    btnDown.disabled = index >= stackCount - 1;
    btnDown.addEventListener('click', (e) => {
      e.stopPropagation();
      const idx = getModifierStack(mesh).findIndex((m) => m.id === mod.id);
      if (idx >= 0 && idx < getModifierStack(mesh).length - 1) {
        runStackOp(insp, ModifierStack.reorderModifier(mesh, idx, idx + 1, { sceneManager: insp.sceneManager }));
      }
    });
  }

  header.querySelector('.mod-btn-toggle').addEventListener('click', (e) => {
    e.stopPropagation();
    const idx = getModifierStack(mesh).findIndex((m) => m.id === mod.id);
    if (idx < 0) return;
    runStackOp(insp, ModifierStack.toggleModifier(mesh, idx, { sceneManager: insp.sceneManager }));
  });

  header.querySelector('.mod-btn-apply').addEventListener('click', (e) => {
    e.stopPropagation();
    const idx = getModifierStack(mesh).findIndex((m) => m.id === mod.id);
    if (idx < 0) return;
    runStackOp(insp, ModifierStack.bakeModifiers(mesh, idx, { sceneManager: insp.sceneManager }));
  });

  header.querySelector('.mod-btn-remove').addEventListener('click', (e) => {
    e.stopPropagation();
    const idx = getModifierStack(mesh).findIndex((m) => m.id === mod.id);
    if (idx < 0) return;
    runStackOp(insp, ModifierStack.removeModifier(mesh, idx, { sceneManager: insp.sceneManager }));
  });

  card.appendChild(header);

  const body = document.createElement('div');
  body.className = 'modifier-card-body';
  renderModifierControls(insp, mesh, mod, body);
  card.appendChild(body);
  return card;
}

export function renderTab(insp) {
  if (!insp.targetObject || !insp.targetObject.isMesh) {
    insp.contentBody.insertAdjacentHTML('beforeend', `
      <div class="empty-inspector-msg">
        <svg viewBox="0 0 24 24" width="32" height="32" fill="currentColor" style="opacity: 0.3; margin-bottom: 8px;">
          <path d="M14.7 10.3l-2.4-2.4c.2-.6.2-1.2 0-1.8l2.4-2.4a1 1 0 0 0 0-1.4l-1.4-1.4a1 1 0 0 0-1.4 0L9.5 3.3c-.6-.2-1.2-.2-1.8 0L5.3.9a1 1 0 0 0-1.4 0L2.5 2.3a1 1 0 0 0 0 1.4l2.4 2.4c-.2.6-.2 1.2 0 1.8L2.5 10.3a1 1 0 0 0 0 1.4l1.4 1.4a1 1 0 0 0 1.4 0l2.4-2.4c.6.2 1.2.2 1.8 0l2.4 2.4a1 1 0 0 0 1.4 0l1.4-1.4a1 1 0 0 0 0-1.4zM8 9.5A1.5 1.5 0 1 1 8 6.5a1.5 1.5 0 0 1 0 3z"/>
        </svg>
        <div>Modifiers can only be applied to Mesh objects. Select a Mesh in the Viewport or Outliner.</div>
      </div>
    `);
    return;
  }

  const mesh = insp.targetObject;
  if (insp._stackTarget !== mesh) {
    insp._stackError = null;
    insp._stackTarget = mesh;
  }
  const stack = getModifierStack(mesh);

  const topBar = document.createElement('div');
  topBar.className = 'modifier-menu-bar';
  topBar.innerHTML = `
    <div class="modifier-select-wrapper">
      <select class="modifier-select" id="modifier-add-select">
        <option value="" disabled selected>🔧 Add Modifier...</option>
        <optgroup label="Generate">
          <option value="array">Array (Linear Clones)</option>
          <option value="boolean">Boolean (Difference / Union / Intersect)</option>
          <option value="bevel">Bevel (Edge Chamfer)</option>
          <option value="decimate">Decimate (Polycount Reduction)</option>
          <option value="mirror">Mirror (Symmetry X / Y / Z)</option>
          <option value="multires">Multiresolution (Sculpt Levels)</option>
          <option value="remesh">Remesh (Voxel / Surface-Nets / Blocks)</option>
          <option value="screw">Screw / Lathe (360° &amp; Helical Extrude)</option>
          <option value="skin">Skin (Tubular Edge Skeleton)</option>
          <option value="solidify">Solidify (Shell Thickness &amp; Rim)</option>
          <option value="subdivide">Subdivision Surface (Smooth)</option>
          <option value="weld">Weld (Merge by Distance)</option>
          <option value="wireframe">Wireframe (Polygon Lattice)</option>
        </optgroup>
        <optgroup label="Deform">
          <option value="cast">Cast (Sphere / Cylinder / Cuboid)</option>
          <option value="curve">Curve Deform (Follow Bezier/Path)</option>
          <option value="displace">Displace (fBm Procedural Noise)</option>
          <option value="lattice">Lattice (FFD Cage Deform)</option>
          <option value="randomize">Randomize (Seeded Jitter)</option>
          <option value="shrinkwrap">Shrinkwrap (Snap to Target Mesh)</option>
          <option value="simple_deform">SimpleDeform (Twist / Bend / Taper / Stretch)</option>
          <option value="smooth">Smooth (Laplacian Relaxation)</option>
          <option value="wave">Wave (Traveling Surface Ripple)</option>
        </optgroup>
        <optgroup label="Modify / Normals">
          <option value="data_transfer">DataTransfer (Normals / UVs / Colors)</option>
          <option value="weighted_normal">Weighted Normal (Hard-Surface Shading)</option>
        </optgroup>
      </select>
    </div>
  `;

  topBar.querySelector('#modifier-add-select').addEventListener('change', (e) => {
    const type = e.target.value;
    if (!type) return;
    e.target.value = '';
    let initParams = type === 'bevel' ? bevelPreset(mesh) : {};
    if (type === 'boolean') {
      const selected = typeof insp.sceneManager?.getSelectedObjects === 'function'
        ? insp.sceneManager.getSelectedObjects()
        : [];
      const other = selected.find((o) => o && o !== mesh && o.isMesh);
      if (other) {
        initParams = {
          operandType: 'object',
          targetId: other.userData?.id || other.uuid,
          targetName: other.name || '',
          cutterDisplay: 'wire'
        };
      }
    }
    runStackOp(insp, ModifierStack.addModifier(mesh, type, initParams, { sceneManager: insp.sceneManager }));
  });

  insp.contentBody.appendChild(topBar);

  if (insp._stackError) {
    const errDiv = document.createElement('div');
    errDiv.style.cssText = 'overflow-wrap:anywhere;color:var(--status-danger, #e06c75); font-size:11px; padding:6px 8px; border:1px solid var(--status-danger, #5a2a2a); border-radius:4px; margin-bottom:6px;';
    errDiv.textContent = insp._stackError;
    insp.contentBody.appendChild(errDiv);
  }

  if (stack.length === 0) {
    const emptyMsg = document.createElement('div');
    emptyMsg.className = 'empty-inspector-msg';
    emptyMsg.style.padding = '20px 8px';
    emptyMsg.innerHTML = `
      <div style="font-size: 12px; color: var(--b-text-secondary); margin-bottom: 6px;">
        No active modifiers on this mesh.
      </div>
      <div style="font-size: 11px; color: var(--b-text-muted);">
        Select an option from <strong>Add Modifier</strong> above to apply procedural geometry.
      </div>
    `;
    insp.contentBody.appendChild(emptyMsg);
    return;
  }

  const stackList = document.createElement('div');
  stackList.className = 'modifier-stack-list';
  stack.forEach((mod, index) => {
    stackList.appendChild(createModifierCard(insp, mesh, mod, index));
  });
  insp.contentBody.appendChild(stackList);

  const bottomBar = document.createElement('div');
  bottomBar.className = 'modifier-stack-actions';
  bottomBar.innerHTML = `
    <button class="timeline-btn" id="btn-bake-all-modifiers" style="flex: 1; padding: 5px; font-size: 11px; background: rgba(39,174,96,0.18); color: var(--status-ok, #a8f0b7); border-color: rgba(39,174,96,0.4);" title="Apply all modifiers permanently into geometry">
      ✓ Apply All
    </button>
    <button class="timeline-btn" id="btn-clear-all-modifiers" style="flex: 1; padding: 5px; font-size: 11px; color: var(--status-danger, #e06c75);" title="Remove all modifiers and restore original geometry">
      ✕ Remove All
    </button>
  `;

  bottomBar.querySelector('#btn-bake-all-modifiers').addEventListener('click', () => {
    runStackOp(insp, ModifierStack.bakeModifiers(mesh, null, { sceneManager: insp.sceneManager }));
  });

  bottomBar.querySelector('#btn-clear-all-modifiers').addEventListener('click', () => {
    const removeAll = async () => {
      while (getModifierStack(mesh).length > 0) {
        await ModifierStack.removeModifier(mesh, 0, { sceneManager: insp.sceneManager });
      }
    };
    runStackOp(insp, removeAll());
  });

  insp.contentBody.appendChild(bottomBar);
}

/**
 * Inspector Lazy Data Tab: Image Objects, Vertex Groups, Normals/Shading,
 * LOD/Scatter & Progressive React 2C Diagnostics Island.
 * Extracted from js/ui/inspector.js (Track 5.3 Wave 2).
 */
import { escapeHtml } from '../../core/escape-html.js';
import { t } from '../../core/i18n.js';
import { setMeshShading, flipMeshNormals, recalculateMeshNormals, getShadingState, SHADING_MODES } from '../../core/shading.js';
import { updateImageObjectProperties, replaceImageObjectSource, convertImageToMeshPlane } from '../../core/image-objects.js';
import {
  ensureVertexGroups,
  addVertexGroup,
  removeVertexGroup,
  renameVertexGroup,
  setActiveVertexGroup,
  assignVerticesToGroup,
  removeVerticesFromGroup,
  selectGroupVertices,
  deselectGroupVertices,
  mirrorVertexGroup,
  getEditModeBufferVertexIndices,
  captureVertexGroupsSnapshot,
  VertexGroupsCommand,
} from '../../animation/vertex-groups.js';
import { loadShell } from '../shell-loader.js';
import { renderPerformanceLodScatterSection } from './data-lod-scatter.js';

export function renderImageSection(insp) {
  const obj = insp.targetObject;
  const ud = obj?.userData;
  if (!obj || !ud?.isImageObject) return;

  const mode = ud.imageMode || 'reference';
  const modeLabel = mode === 'background' ? 'Background' : (mode === 'plane' ? 'Mesh Plane' : 'Reference');
  const widthVal = Number(ud.baseWidth ?? 4).toFixed(2);
  const opacityVal = Number(ud.opacity ?? 0.85).toFixed(2);
  const sideVal = ud.displaySide || 'both';
  const depthVal = ud.depthOrder || 'default';
  const dimsText = `${ud.pixelWidth || '?'} × ${ud.pixelHeight || '?'} px`;

  const card = insp.createCard('Image Properties', true);
  card.body.innerHTML = `
    <div style="display:flex; gap:8px; align-items:center; margin-bottom:10px; padding:6px; background:var(--surface-2, rgba(0,0,0,0.22)); border:1px solid var(--b-border-dark); border-radius:4px;">
      ${ud.imageSrc ? `<img src="${escapeHtml(ud.imageSrc)}" alt="preview" style="width:42px; height:42px; object-fit:contain; background:var(--surface-1, #141414); border-radius:3px; border:1px solid var(--b-border-dark);" />` : ''}
      <div style="min-width:0; flex:1;">
        <div style="font-size:11px; font-weight:600; color:var(--b-text-primary); white-space:nowrap; overflow:hidden; text-overflow:ellipsis;" title="${escapeHtml(ud.fileName)}">${escapeHtml(ud.fileName || obj.name)}</div>
        <div style="font-size:10px; color:var(--b-text-secondary); margin-top:2px;">${modeLabel} · ${dimsText}</div>
      </div>
    </div>

    <div class="prop-row">
      <span class="prop-label">Size (m)</span>
      <input type="number" id="img-prop-size" min="0.05" step="0.1" value="${widthVal}" style="flex:1; background:var(--b-bg-input); color:var(--b-text-primary); border:1px solid var(--b-border-dark); padding:3px 6px; border-radius:3px; font-size:11px;" />
    </div>

    <div class="prop-row">
      <span class="prop-label">Opacity</span>
      <div class="prop-slider-wrap">
        <input type="range" class="prop-slider" id="img-prop-opacity" min="0.05" max="1" step="0.01" value="${opacityVal}" />
        <span class="prop-slider-val" id="img-prop-opacity-val">${opacityVal}</span>
      </div>
    </div>

    <div class="prop-row">
      <span class="prop-label">Flip</span>
      <div style="display:flex; gap:12px; flex:1;">
        <label class="prop-checkbox-wrap" style="font-size:11px;"><input type="checkbox" class="prop-checkbox" id="img-prop-flipx" ${ud.flipX ? 'checked' : ''} /> X</label>
        <label class="prop-checkbox-wrap" style="font-size:11px;"><input type="checkbox" class="prop-checkbox" id="img-prop-flipy" ${ud.flipY ? 'checked' : ''} /> Y</label>
      </div>
    </div>

    <div class="prop-row">
      <span class="prop-label">Side</span>
      <select id="img-prop-side" style="flex:1; background:var(--b-bg-input); color:var(--b-text-primary); border:1px solid var(--b-border-dark); padding:3px 6px; border-radius:3px; font-size:11px;">
        <option value="both" ${sideVal === 'both' ? 'selected' : ''}>Both</option>
        <option value="front" ${sideVal === 'front' ? 'selected' : ''}>Front</option>
        <option value="back" ${sideVal === 'back' ? 'selected' : ''}>Back</option>
      </select>
    </div>

    <div class="prop-row">
      <span class="prop-label">Depth</span>
      <select id="img-prop-depth" style="flex:1; background:var(--b-bg-input); color:var(--b-text-primary); border:1px solid var(--b-border-dark); padding:3px 6px; border-radius:3px; font-size:11px;">
        <option value="default" ${depthVal === 'default' ? 'selected' : ''}>Default</option>
        <option value="front" ${depthVal === 'front' ? 'selected' : ''}>In Front</option>
        <option value="back" ${depthVal === 'back' ? 'selected' : ''}>Back</option>
      </select>
    </div>

    <div class="prop-row" style="align-items:flex-start; margin-top:6px;">
      <span class="prop-label" style="padding-top:4px;">Align</span>
      <div style="display:grid; grid-template-columns:repeat(4, 1fr); gap:4px; flex:1;">
        <button type="button" class="blender-btn img-align-btn" data-align="front" style="padding:3px 4px; font-size:10px; background:var(--b-bg-input); color:var(--b-text-primary); border:1px solid var(--b-border-dark); border-radius:3px; cursor:pointer;">Front</button>
        <button type="button" class="blender-btn img-align-btn" data-align="right" style="padding:3px 4px; font-size:10px; background:var(--b-bg-input); color:var(--b-text-primary); border:1px solid var(--b-border-dark); border-radius:3px; cursor:pointer;">Right</button>
        <button type="button" class="blender-btn img-align-btn" data-align="top" style="padding:3px 4px; font-size:10px; background:var(--b-bg-input); color:var(--b-text-primary); border:1px solid var(--b-border-dark); border-radius:3px; cursor:pointer;">Top</button>
        <button type="button" class="blender-btn img-align-btn" data-align="view" style="padding:3px 4px; font-size:10px; background:var(--b-bg-input); color:var(--b-text-primary); border:1px solid var(--b-border-dark); border-radius:3px; cursor:pointer;">View</button>
      </div>
    </div>

    <div style="display:flex; flex-direction:column; gap:6px; margin-top:10px;">
      <button type="button" id="btn-img-replace" style="width:100%; padding:5px 8px; font-size:11px; border-radius:3px; cursor:pointer; background:var(--b-bg-input); color:var(--b-text-primary); border:1px solid var(--b-border-dark);">Replace Image…</button>
      ${mode !== 'plane' ? `<button type="button" id="btn-img-to-plane" style="width:100%; padding:5px 8px; font-size:11px; border-radius:3px; cursor:pointer; background:var(--b-accent-blue); color:#fff; border:none; font-weight:600;">Convert to Mesh Plane</button>` : ''}
    </div>
    <input type="file" id="img-replace-file-input" accept="image/*" style="display:none;" />
  `;
  insp.contentBody.appendChild(card.card);

  const requestSceneUpdate = (updateFields = false) => {
    if (updateFields) insp.updateTransformFields();
    insp.sceneManager?.onTransformChanged?.(obj);
    insp.sceneManager?.requestRender?.();
  };

  card.body.querySelector('#img-prop-size')?.addEventListener('change', (e) => {
    const nextSize = parseFloat(e.target.value);
    if (Number.isFinite(nextSize) && nextSize >= 0.05) {
      updateImageObjectProperties(obj, { baseWidth: nextSize });
      requestSceneUpdate(true);
    }
  });

  card.body.querySelector('#img-prop-opacity')?.addEventListener('input', (e) => {
    const val = parseFloat(e.target.value);
    updateImageObjectProperties(obj, { opacity: val });
    const valEl = card.body.querySelector('#img-prop-opacity-val');
    if (valEl) valEl.textContent = val.toFixed(2);
    requestSceneUpdate(false);
  });

  card.body.querySelector('#img-prop-flipx')?.addEventListener('change', (e) => {
    updateImageObjectProperties(obj, { flipX: e.target.checked });
    requestSceneUpdate(false);
  });

  card.body.querySelector('#img-prop-flipy')?.addEventListener('change', (e) => {
    updateImageObjectProperties(obj, { flipY: e.target.checked });
    requestSceneUpdate(false);
  });

  card.body.querySelector('#img-prop-side')?.addEventListener('change', (e) => {
    updateImageObjectProperties(obj, { displaySide: e.target.value });
    requestSceneUpdate(false);
  });

  card.body.querySelector('#img-prop-depth')?.addEventListener('change', (e) => {
    updateImageObjectProperties(obj, { depthOrder: e.target.value });
    requestSceneUpdate(false);
  });

  card.body.querySelectorAll('.img-align-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const align = btn.getAttribute('data-align');
      updateImageObjectProperties(obj, { align, camera: window.engine?.camera || null });
      requestSceneUpdate(true);
    });
  });

  const replaceInput = card.body.querySelector('#img-replace-file-input');
  card.body.querySelector('#btn-img-replace')?.addEventListener('click', () => replaceInput?.click());
  replaceInput?.addEventListener('change', async () => {
    const file = replaceInput.files?.[0];
    replaceInput.value = '';
    if (!file) return;
    try {
      await replaceImageObjectSource(obj, { file });
      insp.render();
      requestSceneUpdate(true);
    } catch (err) {
      console.error('[Inspector] Replace image failed:', err);
    }
  });

  card.body.querySelector('#btn-img-to-plane')?.addEventListener('click', () => {
    convertImageToMeshPlane(obj, { sceneManager: insp.sceneManager });
    insp.render();
    requestSceneUpdate(false);
  });
}

export function renderVertexGroupsSection(insp) {
  const mesh = insp.targetObject;
  if (!mesh || !mesh.isMesh) return;
  const vg = ensureVertexGroups(mesh);
  const activeGroup = vg.activeIndex >= 0 && vg.activeIndex < vg.groups.length ? vg.groups[vg.activeIndex] : null;
  const assignW = typeof insp.vgAssignWeight === 'number' ? insp.vgAssignWeight : 1.0;
  const card = insp.createCard(`Vertex Groups (${vg.groups.length})`, true);
  card.card.dataset.complexity = 'pro';
  card.card.classList.add('prop-card-advanced');

  const rowsHtml = vg.groups.length === 0
    ? `<div style="font-size:11px; color:var(--b-text-secondary); padding:4px 0;">No vertex groups defined on this mesh.</div>`
    : vg.groups.map((g, gi) => {
        const isSel = gi === vg.activeIndex;
        const cnt = Object.keys(g.entries || {}).length;
        return `
          <div class="vg-list-row" data-vg-idx="${gi}" style="display:flex; align-items:center; justify-content:space-between; padding:4px 6px; margin-bottom:2px; border-radius:3px; cursor:pointer; font-size:11px; background:${isSel ? 'rgba(243,156,18,0.22)' : 'var(--b-bg-input)'}; border:1px solid ${isSel ? '#f39c12' : 'var(--b-border-dark)'};">
            <span style="overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">${escapeHtml(g.name)}</span>
            <span style="font-family:monospace; font-size:10px; color:var(--b-text-secondary);">${cnt} vtx</span>
          </div>
        `;
      }).join('');

  card.body.innerHTML = `
    <div style="display:flex; gap:6px; align-items:flex-start;">
      <div style="flex:1; max-height:140px; overflow-y:auto;">${rowsHtml}</div>
      <div style="display:flex; flex-direction:column; gap:4px;">
        <button type="button" class="blender-btn" id="btn-vg-add" title="Add Vertex Group" style="padding:3px 8px; font-size:11px; background:var(--b-bg-input); border:1px solid var(--b-border-dark); color:var(--b-text-primary); border-radius:3px; cursor:pointer;">+</button>
        <button type="button" class="blender-btn" id="btn-vg-remove" title="Remove Active Vertex Group" style="padding:3px 8px; font-size:11px; background:var(--b-bg-input); border:1px solid var(--b-border-dark); color:var(--status-danger, #ff7675); border-radius:3px; cursor:pointer;" ${activeGroup ? '' : 'disabled'}>−</button>
        <button type="button" class="blender-btn" id="btn-vg-mirror" title="Mirror Weights L <-> R across X=0" style="padding:3px 8px; font-size:10px; background:var(--b-bg-input); border:1px solid var(--b-border-dark); color:var(--b-text-primary); border-radius:3px; cursor:pointer;" ${activeGroup ? '' : 'disabled'}>🪞</button>
      </div>
    </div>
    ${activeGroup ? `
      <div style="display:flex; gap:4px; margin-top:8px;">
        <input type="text" id="inp-vg-rename" value="${escapeHtml(activeGroup.name)}" style="flex:1; background:var(--b-bg-input); color:var(--b-text-primary); border:1px solid var(--b-border-dark); padding:3px 6px; border-radius:3px; font-size:11px;" />
        <button type="button" class="blender-btn" id="btn-vg-rename" style="padding:3px 8px; font-size:11px; background:var(--b-bg-input); border:1px solid var(--b-border-dark); color:var(--b-text-primary); border-radius:3px; cursor:pointer;">Rename</button>
      </div>
      <div class="prop-row" style="margin-top:8px;">
        <span class="prop-label">Weight:</span>
        <div style="flex:1; display:flex; align-items:center; gap:6px;">
          <input type="range" id="inp-vg-weight" min="0" max="1" step="0.05" value="${assignW}" style="flex:1;" />
          <span id="val-vg-weight" style="width:36px; text-align:right; font-family:monospace; font-size:11px;">${assignW.toFixed(2)}</span>
        </div>
      </div>
      <div style="display:grid; grid-template-columns:1fr 1fr; gap:4px; margin-top:6px;">
        <button type="button" class="blender-btn" id="btn-vg-assign" style="padding:4px; font-size:11px; background:var(--b-bg-input); border:1px solid var(--b-border-dark); color:var(--b-text-primary); border-radius:3px; cursor:pointer;">Assign</button>
        <button type="button" class="blender-btn" id="btn-vg-unassign" style="padding:4px; font-size:11px; background:var(--b-bg-input); border:1px solid var(--b-border-dark); color:var(--b-text-primary); border-radius:3px; cursor:pointer;">Remove</button>
        <button type="button" class="blender-btn" id="btn-vg-select" style="padding:4px; font-size:11px; background:var(--b-bg-input); border:1px solid var(--b-border-dark); color:var(--b-text-primary); border-radius:3px; cursor:pointer;">Select</button>
        <button type="button" class="blender-btn" id="btn-vg-deselect" style="padding:4px; font-size:11px; background:var(--b-bg-input); border:1px solid var(--b-border-dark); color:var(--b-text-primary); border-radius:3px; cursor:pointer;">Deselect</button>
      </div>
    ` : ''}
  `;

  const commitVGEdit = (label, mutatorFn) => {
    const before = captureVertexGroupsSnapshot(mesh);
    const changed = mutatorFn();
    if (changed === false || changed === 0) return;
    const after = captureVertexGroupsSnapshot(mesh);
    if (insp.sceneManager?.executeCommand) {
      insp.sceneManager.executeCommand(
        new VertexGroupsCommand(mesh, before, after, () => insp.render(), label)
      );
    }
    insp.render();
  };

  card.body.querySelectorAll('.vg-list-row').forEach((row) => {
    row.addEventListener('click', () => {
      setActiveVertexGroup(mesh, Number(row.dataset.vgIdx));
      insp.render();
    });
  });

  card.body.querySelector('#btn-vg-add')?.addEventListener('click', () => {
    commitVGEdit('Add Vertex Group', () => Boolean(addVertexGroup(mesh, 'Group')));
  });

  card.body.querySelector('#btn-vg-remove')?.addEventListener('click', () => {
    if (!activeGroup) return;
    commitVGEdit(`Remove Vertex Group ${activeGroup.name}`, () => removeVertexGroup(mesh, vg.activeIndex));
  });

  card.body.querySelector('#btn-vg-mirror')?.addEventListener('click', () => {
    if (!activeGroup) return;
    commitVGEdit(`Mirror Vertex Group ${activeGroup.name}`, () => Boolean(mirrorVertexGroup(mesh, vg.activeIndex)));
  });

  const renameEl = card.body.querySelector('#inp-vg-rename');
  renameEl?.addEventListener('focus', () => { insp.isEditingInput = true; });
  renameEl?.addEventListener('blur', () => { insp.isEditingInput = false; });
  card.body.querySelector('#btn-vg-rename')?.addEventListener('click', () => {
    if (!activeGroup || !renameEl) return;
    const next = renameEl.value.trim();
    if (!next || next === activeGroup.name) return;
    insp.isEditingInput = false;
    commitVGEdit(`Rename Vertex Group -> ${next}`, () => renameVertexGroup(mesh, vg.activeIndex, next));
  });

  card.body.querySelector('#inp-vg-weight')?.addEventListener('input', (e) => {
    const v = parseFloat(e.target.value);
    insp.vgAssignWeight = v;
    const lbl = card.body.querySelector('#val-vg-weight');
    if (lbl) lbl.textContent = v.toFixed(2);
  });

  card.body.querySelector('#btn-vg-assign')?.addEventListener('click', () => {
    if (!activeGroup) return;
    const editMode = window.editMode;
    const verts = getEditModeBufferVertexIndices(editMode, mesh);
    if (!verts.length) {
      if (window.codeEditor) window.codeEditor.log('warn', 'Enter Edit Mode and select vertices to assign to Vertex Group.');
      return;
    }
    const w = typeof insp.vgAssignWeight === 'number' ? insp.vgAssignWeight : 1.0;
    commitVGEdit(`Assign ${verts.length} verts -> ${activeGroup.name}`, () => assignVerticesToGroup(mesh, vg.activeIndex, verts, w, 'replace'));
  });

  card.body.querySelector('#btn-vg-unassign')?.addEventListener('click', () => {
    if (!activeGroup) return;
    const editMode = window.editMode;
    const verts = getEditModeBufferVertexIndices(editMode, mesh);
    if (!verts.length) {
      if (window.codeEditor) window.codeEditor.log('warn', 'Enter Edit Mode and select vertices to remove from Vertex Group.');
      return;
    }
    commitVGEdit(`Remove ${verts.length} verts from ${activeGroup.name}`, () => removeVerticesFromGroup(mesh, vg.activeIndex, verts));
  });

  card.body.querySelector('#btn-vg-select')?.addEventListener('click', () => {
    if (!activeGroup) return;
    selectGroupVertices(mesh, vg.activeIndex, window.editMode);
    if (insp.sceneManager?.requestRender) insp.sceneManager.requestRender();
  });

  card.body.querySelector('#btn-vg-deselect')?.addEventListener('click', () => {
    if (!activeGroup) return;
    deselectGroupVertices(mesh, vg.activeIndex, window.editMode);
    if (insp.sceneManager?.requestRender) insp.sceneManager.requestRender();
  });

  insp.contentBody.appendChild(card.card);
}

export function renderNormalsSection(insp) {
  const mesh = insp.targetObject;
  if (!mesh || !mesh.isMesh) return;
  const card = insp.createCard('Normals & Shading (Blender 4.x)', true);
  card.card.dataset.complexity = 'pro';
  card.card.classList.add('prop-card-advanced');
  const shading = getShadingState(mesh);
  const mode = shading.mode || 'smooth';
  const angle = shading.angleDeg ?? 30;

  card.body.innerHTML = `
    <div class="prop-row">
      <span class="prop-label">Mode</span>
      <div class="mod-axis-group" style="flex: 1;">
        <button class="mod-axis-btn ${mode === 'flat' ? 'active' : ''}" id="btn-shade-flat" style="flex:1;">Flat</button>
        <button class="mod-axis-btn ${mode === 'smooth' ? 'active' : ''}" id="btn-shade-smooth" style="flex:1;">Smooth</button>
        <button class="mod-axis-btn ${mode === 'auto' ? 'active' : ''}" id="btn-shade-auto" style="flex:1;">Auto Smooth</button>
      </div>
    </div>

    <div class="prop-row" id="row-auto-smooth-angle" style="${mode === 'auto' ? '' : 'display:none;'}">
      <span class="prop-label">Angle</span>
      <div class="prop-slider-wrap">
        <input type="range" class="prop-slider" id="inp-auto-smooth-angle" min="1" max="180" step="1" value="${angle}" />
        <span class="prop-slider-val" id="val-auto-smooth-angle">${angle}°</span>
      </div>
    </div>

    <div class="prop-row" style="margin-top: 4px; gap: 6px;">
      <button class="timeline-btn" id="btn-recalc-outside" style="flex: 1; padding: 4px; font-size: 11px;" title="Shift+N">
        ↻ Outside
      </button>
      <button class="timeline-btn" id="btn-recalc-inside" style="flex: 1; padding: 4px; font-size: 11px;" title="Shift+Ctrl+N">
        ↺ Inside
      </button>
      <button class="timeline-btn" id="btn-flip-normals" style="flex: 1; padding: 4px; font-size: 11px;">
        ⇄ Flip
      </button>
    </div>
  `;

  const inpAngle = card.body.querySelector('#inp-auto-smooth-angle');
  const valAngle = card.body.querySelector('#val-auto-smooth-angle');

  const setMode = (newMode) => {
    setMeshShading(mesh, newMode, { angleDeg: parseInt(inpAngle.value, 10), sceneManager: insp.sceneManager });
    if (insp.sceneManager?.requestRender) insp.sceneManager.requestRender();
    insp.render();
  };

  card.body.querySelector('#btn-shade-flat').addEventListener('click', () => setMode(SHADING_MODES.FLAT));
  card.body.querySelector('#btn-shade-smooth').addEventListener('click', () => setMode(SHADING_MODES.SMOOTH));
  card.body.querySelector('#btn-shade-auto').addEventListener('click', () => setMode(SHADING_MODES.AUTO));

  inpAngle.addEventListener('input', (e) => {
    const a = parseInt(e.target.value, 10);
    valAngle.textContent = `${a}°`;
    setMeshShading(mesh, SHADING_MODES.AUTO, { angleDeg: a, sceneManager: insp.sceneManager });
    if (insp.sceneManager?.requestRender) insp.sceneManager.requestRender();
  });

  card.body.querySelector('#btn-recalc-outside').addEventListener('click', () => {
    recalculateMeshNormals(mesh, false, { sceneManager: insp.sceneManager });
    if (insp.sceneManager?.requestRender) insp.sceneManager.requestRender();
  });
  card.body.querySelector('#btn-recalc-inside').addEventListener('click', () => {
    recalculateMeshNormals(mesh, true, { sceneManager: insp.sceneManager });
    if (insp.sceneManager?.requestRender) insp.sceneManager.requestRender();
  });
  card.body.querySelector('#btn-flip-normals').addEventListener('click', () => {
    flipMeshNormals(mesh, { sceneManager: insp.sceneManager });
    if (insp.sceneManager?.requestRender) insp.sceneManager.requestRender();
  });

  insp.contentBody.appendChild(card.card);
}

function buildDiagnosticsSnapshot(obj) {
  const geom = obj?.geometry || null;
  const attrs = geom?.attributes ? Object.keys(geom.attributes) : [];
  const uvChannels = attrs.filter((k) => k === 'uv' || /^uv\d+$/.test(k));
  const verts = geom?.attributes?.position?.count || 0;
  const tris = geom?.index ? Math.floor(geom.index.count / 3) : Math.floor(verts / 3);
  const mats = obj?.material ? (Array.isArray(obj.material) ? obj.material : [obj.material]) : [];
  let bytes = 0;
  if (geom?.attributes) {
    for (const attr of Object.values(geom.attributes)) {
      if (attr?.array?.byteLength) bytes += attr.array.byteLength;
    }
  }
  if (geom?.index?.array?.byteLength) bytes += geom.index.array.byteLength;
  return {
    name: obj?.name || 'Object',
    type: obj?.type || 'Object3D',
    uuid: obj?.uuid || '',
    vertices: verts,
    triangles: tris,
    indexed: Boolean(geom?.index),
    attributes: attrs,
    uvChannels,
    geometryKB: Number((bytes / 1024).toFixed(1)),
    castShadow: Boolean(obj?.castShadow),
    receiveShadow: Boolean(obj?.receiveShadow),
    materials: mats.map((m, idx) => ({
      index: idx,
      name: m?.name || `Slot ${idx}`,
      type: m?.type || 'Material',
      transparent: Boolean(m?.transparent),
    })),
  };
}

function mountReactDiagnosticsIsland(insp, obj, generation) {
  if (!obj || !insp.contentBody) return;
  const host = document.createElement('div');
  host.className = 'inspector-react-root';
  host.dataset.reactIsland = 'inspector-data';
  insp.contentBody.appendChild(host);

  return loadShell().then((shell) => {
    if (insp._disposed || insp._renderGeneration !== generation || !host.isConnected) return;
    if (typeof shell?.mountInspectorDataIsland !== 'function') return;
    const unmount = shell.mountInspectorDataIsland(host, {
      getSnapshot: () => buildDiagnosticsSnapshot(obj),
      t: (key, fallback) => t(key, fallback),
      onRecalcNormals: () => {
        if (!obj.isMesh) return;
        recalculateMeshNormals(obj, false, { sceneManager: insp.sceneManager });
        insp.sceneManager?.requestRender?.();
      },
      onFlipNormals: () => {
        if (!obj.isMesh) return;
        flipMeshNormals(obj, { sceneManager: insp.sceneManager });
        insp.sceneManager?.requestRender?.();
      },
      onToggleShadow: (field) => {
        if (!obj) return;
        obj[field] = !obj[field];
        insp.sceneManager?.markEdited?.();
        insp.sceneManager?.requestRender?.();
      },
    });
    if (typeof unmount === 'function') {
      if (insp._disposed || insp._renderGeneration !== generation || !host.isConnected) {
        unmount();
      } else {
        insp._registerReactIslandUnmount(unmount);
      }
    }
  }).catch(() => {
    // React diagnostics island is progressive enhancement; keep core Vanilla Data cards intact.
  });
}

export function renderTab(insp) {
  const obj = insp.targetObject;
  if (!obj) return;
  const isImageObj = Boolean(obj.userData?.isImageObject);
  if (isImageObj) {
    renderImageSection(insp);
  }
  if (obj.isMesh && (!isImageObj || obj.userData.imageMode === 'plane')) {
    insp.renderMeshStatisticsSection();
    renderPerformanceLodScatterSection(insp);
    renderVertexGroupsSection(insp);
    renderNormalsSection(insp);
    return mountReactDiagnosticsIsland(insp, obj, insp._renderGeneration);
  } else if (obj.userData?.isScatterGroup || obj.isGroup) {
    renderPerformanceLodScatterSection(insp);
    return mountReactDiagnosticsIsland(insp, obj, insp._renderGeneration);
  } else if (!isImageObj) {
    insp.contentBody.insertAdjacentHTML('beforeend', `<div class="empty-inspector-msg">No mesh geometry data available.</div>`);
  }
}

export { renderPerformanceLodScatterSection };

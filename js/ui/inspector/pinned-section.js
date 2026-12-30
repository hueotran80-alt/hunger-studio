/**
 * Inspector Quick/Pinned Properties, Mesh Statistics & Shared Material Helpers.
 * Extracted from js/ui/inspector.js (Track 5.3 Wave 2).
 */
import { isUnassignedClay } from '../../core/editable-material.js';
import { escapeHtml } from '../../core/escape-html.js';
import { userPreferences } from '../../core/user-preferences.js';
import { iconSvg } from '../icons.js';
import { t } from '../../core/i18n.js';
import { dataBlockRegistry } from '../../core/data-blocks.js';

const RAD2DEG = 180 / Math.PI;
const formatCount = (n) => (Math.abs(Number(n) || 0) < 1000 ? String(n) : Number(n).toLocaleString());

export function collectEditableMeshes(rootObj) {
  if (!rootObj || rootObj.userData?.isScatterGroup) return [];
  if (rootObj.isMesh && !rootObj.userData?.isHelper && !rootObj.userData?.isSystemObject) {
    return [rootObj];
  }
  const meshes = [];
  rootObj.traverse?.((node) => {
    if (
      node?.isMesh &&
      !node.isInstancedMesh &&
      !node.userData?.isHelper &&
      !node.userData?.isSystemObject &&
      node.geometry?.attributes?.position
    ) {
      meshes.push(node);
    }
  });
  return meshes;
}

export function backupOriginalMaterialsIfNeeded(meshes) {
  for (const m of meshes) {
    if (!m?.material) continue;
    m.userData = m.userData || {};
    if (m.userData.__importedMaterial) continue;
    const mats = Array.isArray(m.material) ? m.material : [m.material];
    if (mats.some((mt) => !isUnassignedClay(mt))) {
      m.userData.__importedMaterial = Array.isArray(m.material)
        ? m.material.map((mt) => mt?.clone?.() || mt)
        : (m.material.clone?.() || m.material);
    }
  }
}

export function restoreImportedMaterials(insp, rootObj = insp.targetObject) {
  const meshes = collectEditableMeshes(rootObj);
  let restored = 0;
  for (const m of meshes) {
    const orig = m.userData?.__importedMaterial;
    if (!orig) continue;
    const cloned = Array.isArray(orig)
      ? orig.map((mt) => mt?.clone?.() || mt)
      : (orig.clone?.() || orig);
    m.material = cloned;
    if (m.userData?.__originalMaterial) {
      m.userData.__originalMaterial = cloned;
    }
    const list = Array.isArray(cloned) ? cloned : [cloned];
    list.forEach((mt) => { if (mt) mt.needsUpdate = true; });
    restored++;
  }
  if (restored > 0 && typeof window !== 'undefined' && window.matcapStudio?.isMatCapActive) {
    window.matcapStudio.toggleMatCapMode(false);
  }
  insp.sceneManager?.requestRender?.();
  insp.render();
  return restored;
}

export function createPinButtonHtml(propId, label = '') {
  const pinned = userPreferences.isPropertyPinned(propId);
  const title = pinned ? t('insp.unpinProperty', 'Unpin property') : t('insp.pinProperty', 'Pin to top');
  const aria = label ? `${title}: ${label}` : title;
  return `<button type="button" class="prop-pin-btn ${pinned ? 'is-pinned' : ''}" data-pin-prop="${escapeHtml(propId)}" aria-label="${escapeHtml(aria)}" aria-pressed="${pinned}" title="${escapeHtml(title)}">${iconSvg('pin', { size: 13 })}</button>`;
}

export function bindPinToggleButtons(insp, container) {
  if (!container) return;
  container.querySelectorAll('[data-pin-prop]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      const propId = btn.dataset.pinProp;
      if (!propId) return;
      userPreferences.togglePinnedProperty(propId);
      insp.render();
    });
  });
}

function resolvePrimaryMaterial(targetObject) {
  const editableMeshes = collectEditableMeshes(targetObject);
  const targetMesh = targetObject.isMesh
    ? targetObject
    : (editableMeshes.find((m) => m === targetObject.userData?._lastClickedMesh) || editableMeshes[0] || null);
  const matArray = targetMesh && Array.isArray(targetMesh.material) ? targetMesh.material : null;
  const matSlotIdx = matArray
    ? Math.min(matArray.length - 1, Math.max(0, targetMesh.userData?._activeMatSlotIndex || 0))
    : 0;
  const mat = targetMesh
    ? (matArray ? matArray[matSlotIdx] : (targetMesh.material || (Array.isArray(targetMesh.materials) ? targetMesh.materials[0] : null)))
    : null;
  return { editableMeshes, targetMesh, mat };
}

// A native picker displays sRGB hex. History must keep the original
// linear components, including values outside the picker's gamut.
function applyBaseColor(mat, value) {
  if (!mat.color) return '#cccccc';
  if (Array.isArray(value)) mat.color.fromArray(value);
  else mat.color.set(value);
  return '#' + mat.color.getHexString();
}

export function renderPinnedPropertiesSection(insp) {
  if (!insp.targetObject || !insp.contentBody) return;
  const pinned = userPreferences.getAll().pinnedProperties || [];
  if (pinned.length === 0) return;

  const { mat } = resolvePrimaryMaterial(insp.targetObject);
  const pos = insp.targetObject.position || { x: 0, y: 0, z: 0 };
  const rot = insp.targetObject.rotation ? {
    x: insp.targetObject.rotation.x * RAD2DEG,
    y: insp.targetObject.rotation.y * RAD2DEG,
    z: insp.targetObject.rotation.z * RAD2DEG,
  } : { x: 0, y: 0, z: 0 };
  const scale = insp.targetObject.scale || { x: 1, y: 1, z: 1 };

  const rowsHtml = [];
  for (const propId of pinned) {
    if (propId === 'transform.location') {
      rowsHtml.push(`
        <div class="prop-row" data-pinned-row="transform.location">
          <span class="prop-label">Location</span>
          <div class="prop-field-group">
            ${insp.createScrubGroupHTML('pos', 'X', pos.x, 'm')}
            ${insp.createScrubGroupHTML('pos', 'Y', pos.y, 'm')}
            ${insp.createScrubGroupHTML('pos', 'Z', pos.z, 'm')}
          </div>
          ${createPinButtonHtml('transform.location', 'Location')}
        </div>
      `);
    } else if (propId === 'transform.rotation') {
      rowsHtml.push(`
        <div class="prop-row" data-pinned-row="transform.rotation">
          <span class="prop-label">Rotation</span>
          <div class="prop-field-group">
            ${insp.createScrubGroupHTML('rot', 'X', rot.x, '°')}
            ${insp.createScrubGroupHTML('rot', 'Y', rot.y, '°')}
            ${insp.createScrubGroupHTML('rot', 'Z', rot.z, '°')}
          </div>
          ${createPinButtonHtml('transform.rotation', 'Rotation')}
        </div>
      `);
    } else if (propId === 'transform.scale') {
      rowsHtml.push(`
        <div class="prop-row" data-pinned-row="transform.scale">
          <span class="prop-label">Scale</span>
          <div class="prop-field-group">
            ${insp.createScrubGroupHTML('scale', 'X', scale.x, '')}
            ${insp.createScrubGroupHTML('scale', 'Y', scale.y, '')}
            ${insp.createScrubGroupHTML('scale', 'Z', scale.z, '')}
          </div>
          ${createPinButtonHtml('transform.scale', 'Scale')}
        </div>
      `);
    } else if (propId === 'material.color' && !isUnassignedClay(mat)) {
      const hex = mat.color ? `#${mat.color.getHexString()}` : '#cccccc';
      rowsHtml.push(`
        <div class="prop-row" data-pinned-row="material.color">
          <label class="prop-label" for="pinned-mat-color">Base Color</label>
          <div class="prop-color-wrap">
            <input type="color" class="prop-color-input" id="pinned-mat-color" value="${hex}" />
            <span class="prop-color-hex" id="pinned-mat-color-hex">${hex.toUpperCase()}</span>
          </div>
          ${createPinButtonHtml('material.color', 'Base Color')}
        </div>
      `);
    } else if (propId === 'material.roughness' && !isUnassignedClay(mat)) {
      const rough = mat.roughness !== undefined ? mat.roughness : 0.5;
      rowsHtml.push(`
        <div class="prop-row" data-pinned-row="material.roughness">
          <label class="prop-label" for="pinned-mat-roughness">Roughness</label>
          <div class="prop-slider-wrap">
            <input type="range" class="prop-slider" id="pinned-mat-roughness" min="0" max="1" step="0.01" value="${rough}" />
            <span class="prop-slider-val" id="pinned-mat-roughness-val">${rough.toFixed(2)}</span>
          </div>
          ${createPinButtonHtml('material.roughness', 'Roughness')}
        </div>
      `);
    } else if (propId === 'material.metalness' && !isUnassignedClay(mat)) {
      const metal = mat.metalness !== undefined ? mat.metalness : 0.0;
      rowsHtml.push(`
        <div class="prop-row" data-pinned-row="material.metalness">
          <label class="prop-label" for="pinned-mat-metalness">Metallic</label>
          <div class="prop-slider-wrap">
            <input type="range" class="prop-slider" id="pinned-mat-metalness" min="0" max="1" step="0.01" value="${metal}" />
            <span class="prop-slider-val" id="pinned-mat-metalness-val">${metal.toFixed(2)}</span>
          </div>
          ${createPinButtonHtml('material.metalness', 'Metallic')}
        </div>
      `);
    }
  }

  if (rowsHtml.length === 0) return;

  const card = insp.createCard(t('insp.pinnedTitle', 'Pinned Properties'), true);
  card.card.classList.add('pinned-props-card');
  card.body.innerHTML = rowsHtml.join('');

  insp.setupScrubHandlers(card.body);
  bindPinToggleButtons(insp, card.body);

  const bindPinnedMaterialInput = (el, label, readVal, applyVal) => {
    if (!el || !mat) return;
    insp._bindInspectorTransaction(
      el,
      label,
      () => readVal(),
      (e) => {
        applyVal(e.target.value);
        mat.needsUpdate = true;
        insp.sceneManager?.requestRender?.();
      },
      (saved) => {
        applyVal(saved);
        mat.needsUpdate = true;
        insp.sceneManager?.requestRender?.();
        insp.queueRender();
      }
    );
  };

  const pinnedColor = card.body.querySelector('#pinned-mat-color');
  const pinnedColorHex = card.body.querySelector('#pinned-mat-color-hex');
  bindPinnedMaterialInput(
    pinnedColor,
    'Base Color',
    () => mat.color?.toArray(),
    (value) => {
      const hex = applyBaseColor(mat, value);
      if (pinnedColor) pinnedColor.value = hex;
      if (pinnedColorHex) pinnedColorHex.textContent = String(hex).toUpperCase();
      const mainColor = insp.contentBody?.querySelector('#mat-color-input');
      const mainHex = insp.contentBody?.querySelector('#mat-color-hex');
      if (mainColor) mainColor.value = hex;
      if (mainHex) mainHex.textContent = String(hex).toUpperCase();
    }
  );

  const pinnedRough = card.body.querySelector('#pinned-mat-roughness');
  const pinnedRoughVal = card.body.querySelector('#pinned-mat-roughness-val');
  bindPinnedMaterialInput(
    pinnedRough,
    'Roughness',
    () => mat.roughness ?? 0.5,
    (val) => {
      const v = parseFloat(val);
      if (!Number.isFinite(v)) return;
      mat.roughness = v;
      if (pinnedRough) pinnedRough.value = String(v);
      if (pinnedRoughVal) pinnedRoughVal.textContent = v.toFixed(2);
      const mainSlider = insp.contentBody?.querySelector('#mat-roughness');
      const mainVal = insp.contentBody?.querySelector('#mat-roughness-val');
      if (mainSlider) mainSlider.value = String(v);
      if (mainVal) mainVal.textContent = v.toFixed(2);
    }
  );

  const pinnedMetal = card.body.querySelector('#pinned-mat-metalness');
  const pinnedMetalVal = card.body.querySelector('#pinned-mat-metalness-val');
  bindPinnedMaterialInput(
    pinnedMetal,
    'Metalness',
    () => mat.metalness ?? 0.0,
    (val) => {
      const v = parseFloat(val);
      if (!Number.isFinite(v)) return;
      mat.metalness = v;
      if (pinnedMetal) pinnedMetal.value = String(v);
      if (pinnedMetalVal) pinnedMetalVal.textContent = v.toFixed(2);
      const mainSlider = insp.contentBody?.querySelector('#mat-metalness');
      const mainVal = insp.contentBody?.querySelector('#mat-metalness-val');
      if (mainSlider) mainSlider.value = String(v);
      if (mainVal) mainVal.textContent = v.toFixed(2);
    }
  );

  insp.contentBody.appendChild(card.card);
}

/**
 * Lightweight PBR summary rendered on the Object tab so cold boot avoids pulling
 * the 1,700-line full Material/Texture/Procedural/ShaderGraph UI until requested.
 */
export function renderMaterialQuickCard(insp) {
  const { editableMeshes, mat } = resolvePrimaryMaterial(insp.targetObject);
  if (editableMeshes.length === 0 || !mat) return;
  backupOriginalMaterialsIfNeeded(editableMeshes);

  const hexColor = mat.color ? `#${mat.color.getHexString()}` : '#cccccc';
  const roughness = Number.isFinite(mat.roughness) ? mat.roughness : 0.5;
  const metalness = Number.isFinite(mat.metalness) ? mat.metalness : 0.0;
  const matTitle = mat.name || t('insp.materialQuick', 'Material (Quick PBR)');

  const card = insp.createCard(t('insp.materialQuickCard', 'Material — Quick PBR'), true);
  card.body.innerHTML = `
    <div class="prop-row">
      <span class="prop-label">${escapeHtml(t('insp.activeMaterial', 'Active'))}</span>
      <span class="prop-value" style="overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">${escapeHtml(matTitle)}</span>
    </div>
    <div class="prop-row">
      <label class="prop-label" for="mat-color-input">Base Color</label>
      <div class="prop-color-wrap">
        <input type="color" class="prop-color-input" id="mat-color-input" aria-label="Base Color" value="${hexColor}" />
        <span class="prop-color-hex" id="mat-color-hex">${hexColor.toUpperCase()}</span>
      </div>
      ${createPinButtonHtml('material.color', 'Base Color')}
    </div>
    <div class="prop-row">
      <label class="prop-label" for="mat-roughness">Roughness</label>
      <div class="prop-slider-wrap">
        <input type="range" class="prop-slider" id="mat-roughness" aria-label="Roughness" min="0" max="1" step="0.01" value="${roughness}" />
        <span class="prop-slider-val" id="mat-roughness-val">${roughness.toFixed(2)}</span>
      </div>
      ${createPinButtonHtml('material.roughness', 'Roughness')}
    </div>
    <div class="prop-row">
      <label class="prop-label" for="mat-metalness">Metallic</label>
      <div class="prop-slider-wrap">
        <input type="range" class="prop-slider" id="mat-metalness" aria-label="Metallic" min="0" max="1" step="0.01" value="${metalness}" />
        <span class="prop-slider-val" id="mat-metalness-val">${metalness.toFixed(2)}</span>
      </div>
      ${createPinButtonHtml('material.metalness', 'Metallic')}
    </div>
    <div style="margin-top:8px;">
      <button type="button" class="blender-btn" id="btn-insp-open-full-material" data-open-inspector-tab="material" style="width:100%; padding:5px 8px; font-size:11px; border-radius:4px; cursor:pointer; background:var(--b-bg-input); color:var(--b-text-primary); border:1px solid var(--b-border-dark);">
        ${escapeHtml(t('insp.openFullMaterial', 'Open Full Material, Maps & Shaders →'))}
      </button>
    </div>
  `;

  bindPinToggleButtons(insp, card.body);

  const materialName = `${insp.targetObject.name || 'Object'}_Material`;
  const bindQuick = (el, label, captureFn, applyFn) => {
    if (!el) return;
    insp._bindInspectorTransaction(
      el,
      label,
      () => ({ value:captureFn(), clay:mat.userData.isDefaultClay, name:mat.name }),
      (e) => {
        const before = captureFn();
        applyFn(e.target.value);
        if (mat.userData.isDefaultClay && JSON.stringify(captureFn()) !== JSON.stringify(before)) {
          mat.userData.isDefaultClay = false;
          mat.name = materialName;
          card.body.querySelector('.prop-value').textContent = materialName;
        }
        mat.needsUpdate = true;
        insp.sceneManager?.markEdited?.();
        insp.sceneManager?.requestRender?.();
      },
      (saved) => {
        applyFn(saved.value);
        mat.userData.isDefaultClay = saved.clay;
        mat.name = saved.name;
        mat.needsUpdate = true;
        insp.sceneManager?.requestRender?.();
        insp.render();
      }
    );
  };

  const colorInput = card.body.querySelector('#mat-color-input');
  const colorHex = card.body.querySelector('#mat-color-hex');
  bindQuick(colorInput, 'Base Color', () => mat.color?.toArray(), (value) => {
    const hex = applyBaseColor(mat, value);
    if (colorInput) colorInput.value = hex;
    if (colorHex) colorHex.textContent = String(hex).toUpperCase();
  });

  const roughSlider = card.body.querySelector('#mat-roughness');
  const roughVal = card.body.querySelector('#mat-roughness-val');
  bindQuick(roughSlider, 'Roughness', () => mat.roughness ?? 0.5, (val) => {
    const v = parseFloat(val);
    if (!Number.isFinite(v)) return;
    mat.roughness = v;
    if (roughSlider) roughSlider.value = String(v);
    if (roughVal) roughVal.textContent = v.toFixed(2);
  });

  const metalSlider = card.body.querySelector('#mat-metalness');
  const metalVal = card.body.querySelector('#mat-metalness-val');
  bindQuick(metalSlider, 'Metalness', () => mat.metalness ?? 0.0, (val) => {
    const v = parseFloat(val);
    if (!Number.isFinite(v)) return;
    mat.metalness = v;
    if (metalSlider) metalSlider.value = String(v);
    if (metalVal) metalVal.textContent = v.toFixed(2);
  });

  card.body.querySelector('#btn-insp-open-full-material')?.addEventListener('click', () => {
    insp.openTab?.('material');
  });

  insp.contentBody.appendChild(card.card);
}

export function renderMeshStatisticsSection(insp) {
  const card = insp.createCard('Mesh Statistics', true);
  card.card.dataset.complexity = 'pro';
  card.card.classList.add('prop-card-advanced');
  const geom = insp.targetObject.geometry;
  const meshObj = insp.targetObject;

  let vertCount = 0;
  let faceCount = 0;
  let triCount = 0;

  if (geom) {
    if (geom.attributes?.position) {
      vertCount = geom.attributes.position.count;
    }
    if (geom.index) {
      triCount = geom.index.count / 3;
      faceCount = triCount;
    } else if (geom.attributes?.position) {
      triCount = Math.floor(geom.attributes.position.count / 3);
      faceCount = triCount;
    }
  }

  const root = insp.sceneManager?.rootContainer || null;
  if (root) dataBlockRegistry.syncFromScene(root);
  const meshBlock = meshObj?.isMesh ? dataBlockRegistry.ensureMeshBlock(meshObj) : null;
  const userCount = meshBlock ? Math.max(1, meshBlock.users.size) : 1;

  card.body.innerHTML = `
    <div class="mesh-stat-grid">
      <div class="mesh-stat-row">
        <span class="mesh-stat-label">Vertices:</span>
        <span class="mesh-stat-num">${formatCount(vertCount)}</span>
      </div>
      <div class="mesh-stat-row">
        <span class="mesh-stat-label">Faces:</span>
        <span class="mesh-stat-num">${formatCount(faceCount)}</span>
      </div>
      <div class="mesh-stat-row">
        <span class="mesh-stat-label">Triangles:</span>
        <span class="mesh-stat-num">${formatCount(triCount)}</span>
      </div>
      <div class="mesh-stat-row">
        <span class="mesh-stat-label">Mesh Users:</span>
        <span class="mesh-stat-num" id="insp-mesh-users-badge">${userCount}</span>
      </div>
    </div>
    ${meshBlock && userCount > 1 ? `
      <div style="margin-top:8px; display:flex; align-items:center; justify-content:space-between; gap:6px; padding:5px 6px; background:rgba(52,152,219,0.1); border:1px solid rgba(52,152,219,0.3); border-radius:4px;">
        <span style="font-size:10px; color:var(--b-accent-blue); overflow:hidden; text-overflow:ellipsis; white-space:nowrap;" title="${escapeHtml(meshBlock.id)}">Linked (${userCount} users)</span>
        <button type="button" class="blender-btn" id="btn-insp-make-single-user" style="padding:2px 8px; font-size:10px; background:var(--b-accent-blue); color:#fff; border:1px solid var(--b-border-light); border-radius:3px; cursor:pointer;">Make Single-User</button>
      </div>
    ` : ''}
  `;

  card.body.querySelector('#btn-insp-make-single-user')?.addEventListener('click', () => {
    if (!meshObj?.isMesh) return;
    dataBlockRegistry.makeSingleUser(meshObj);
    if (root) dataBlockRegistry.syncFromScene(root);
    insp.sceneManager?.markEdited?.();
    insp.render();
  });

  insp.contentBody.appendChild(card.card);
}

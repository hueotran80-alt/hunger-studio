/**
 * Inspector Lazy Material Tab Entry Point.
 * Orchestrates full PBR Material, Texture Maps, Procedural & Paint/Bake sections.
 * Extracted from js/ui/inspector.js (Track 5.3 Wave 2).
 */
import { isUnassignedClay } from '../../core/editable-material.js';
import { buildPartSelectorHtml, buildClayMaterialHtml, buildFullMaterialHtml } from './material-markup.js';
import { createMaterialTransactionContext, bindClayHandlers, bindPbrControls } from './material-pbr-controls.js';
import { bindMaterialMaps } from './material-maps.js';
import { bindMaterialProcedural } from './material-procedural.js';
import { renderSurfacePaintAndBakeSection } from './paint-bake-section.js';

export function renderMaterialSection(insp) {
  const editableMeshes = insp._collectEditableMeshes(insp.targetObject);
  if (editableMeshes.length === 0) return;
  insp._backupOriginalMaterialsIfNeeded(editableMeshes);

  const targetMesh = insp.targetObject.isMesh
    ? insp.targetObject
    : (editableMeshes.find((m) => m === insp.targetObject.userData?._lastClickedMesh) || editableMeshes[0]);

  const matArray = Array.isArray(targetMesh.material) ? targetMesh.material : null;
  const matSlotIdx = matArray
    ? Math.min(matArray.length - 1, Math.max(0, targetMesh.userData?._activeMatSlotIndex || 0))
    : 0;
  const mat = matArray
    ? matArray[matSlotIdx]
    : (targetMesh.material || (Array.isArray(targetMesh.materials) ? targetMesh.materials[0] : null));

  const hasAnyImportedBackup = editableMeshes.some((m) => Boolean(m.userData?.__importedMaterial));
  const partSelectorHtml = buildPartSelectorHtml(editableMeshes, targetMesh, matArray, matSlotIdx);
  const card = insp.createCard('Material', true);

  const bindPartAndSlotSelectors = () => {
    card.body.querySelector('#mat-group-part-select')?.addEventListener('change', (e) => {
      const picked = editableMeshes.find((m) => m.uuid === e.target.value);
      if (picked && insp.targetObject) {
        insp.targetObject.userData = insp.targetObject.userData || {};
        insp.targetObject.userData._lastClickedMesh = picked;
        insp.render();
      }
    });
    card.body.querySelector('#mat-slot-index-select')?.addEventListener('change', (e) => {
      targetMesh.userData = targetMesh.userData || {};
      targetMesh.userData._activeMatSlotIndex = parseInt(e.target.value, 10) || 0;
      insp.render();
    });
  };

  const ctx = createMaterialTransactionContext(insp, targetMesh, matArray, matSlotIdx, mat);
  if (isUnassignedClay(mat)) {
    const isFlat = mat ? !!mat.flatShading : true;
    const isWire = mat ? !!mat.wireframe : false;
    card.body.innerHTML = buildClayMaterialHtml(partSelectorHtml, hasAnyImportedBackup, isFlat, isWire);
    bindPartAndSlotSelectors();
    bindClayHandlers({ ...ctx, card });
    insp.contentBody.appendChild(card.card);
    return;
  }

  card.body.innerHTML = buildFullMaterialHtml(insp, mat, partSelectorHtml, hasAnyImportedBackup);
  bindPartAndSlotSelectors();
  bindPbrControls(ctx, card);
  bindMaterialMaps(ctx, card);
  bindMaterialProcedural(ctx, card);
  insp.contentBody.appendChild(card.card);
}

export function renderTab(insp) {
  const editableMeshes = insp._collectEditableMeshes(insp.targetObject);
  if (insp.targetObject?.isMesh) {
    renderMaterialSection(insp);
    renderSurfacePaintAndBakeSection(insp);
  } else if (editableMeshes.length > 0) {
    renderMaterialSection(insp);
  } else {
    insp.contentBody.insertAdjacentHTML('beforeend', `<div class="empty-inspector-msg">Selected object does not support materials.</div>`);
  }
}

export { renderSurfacePaintAndBakeSection };

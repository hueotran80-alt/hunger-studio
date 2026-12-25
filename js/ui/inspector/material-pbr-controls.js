/**
 * Inspector Material PBR Scalar, Physical & SSS Controls.
 * Extracted from js/ui/inspector.js (Track 5.3 Wave 2).
 */
import * as THREE from 'three';
import { textureLeaseRegistry } from '../../render/texture-lease-registry.js';
import { TEX_SLOTS, bindClayHandlers, createMaterialTransactionContext } from './material-transactions.js';

export { TEX_SLOTS, bindClayHandlers, createMaterialTransactionContext };

export function bindPbrControls(ctx, card) {
  const { insp, smRef, targetMesh, matArray, matSlotIdx, bindUndoableControl, getMat, setMat } = ctx;

  card.body.querySelector('#btn-restore-imported-mat')?.addEventListener('click', () => {
    insp._restoreImportedMaterials(insp.targetObject);
  });

  card.body.querySelector('#btn-mat-reset-clay')?.addEventListener('click', () => {
    insp._backupOriginalMaterialsIfNeeded([targetMesh]);
    const prevMat = matArray ? targetMesh.material[matSlotIdx] : targetMesh.material;
    const clayMat = new THREE.MeshStandardMaterial({
      name: 'Default Clay (Unassigned)',
      color: 0xd2d5da,
      roughness: 0.65,
      metalness: 0.0,
      flatShading: true,
    });
    clayMat.userData = { isDefaultClay: true };
    const applyClay = (nextMat) => {
      if (matArray) targetMesh.material[matSlotIdx] = nextMat;
      else targetMesh.material = nextMat;
      setMat(nextMat);
      targetMesh.geometry?.computeVertexNormals?.();
      smRef?.requestRender?.();
      smRef?.emit?.('sceneChanged', { source: 'inspector:material' });
    };
    applyClay(clayMat);
    if (smRef?.recordExecutedCommand) {
      const oldTexs = TEX_SLOTS.map((s) => prevMat?.[s]).filter(Boolean);
      smRef.recordExecutedCommand({
        description: 'Inspector: Reset to Clay',
        object: targetMesh,
        oldMaterial: prevMat,
        newMaterial: clayMat,
        oldTextures: oldTexs,
        execute() { applyClay(clayMat); },
        undo() { applyClay(prevMat); },
        dispose(activeCtx = null) {
          for (const m of [prevMat, clayMat]) {
            if (!m || activeCtx?.disposedMats?.has(m)) continue;
            if (!smRef._isMaterialLive?.(m)) smRef.disposeMaterial?.(m, null, activeCtx);
          }
        },
      });
    }
    insp.render();
  });

  insp._bindPinToggleButtons(card.body);

  const colorInput = card.body.querySelector('#mat-color-input');
  const colorHex = card.body.querySelector('#mat-color-hex');
  bindUndoableControl(colorInput, 'Base Color', (e) => {
    const m = getMat();
    const hex = e.target.value;
    colorHex.textContent = hex.toUpperCase();
    if (m.color) m.color.set(hex);
    m.userData.isDefaultClay = false;
    smRef?.requestRender?.();
  });

  const roughSlider = card.body.querySelector('#mat-roughness');
  const roughVal = card.body.querySelector('#mat-roughness-val');
  bindUndoableControl(roughSlider, 'Roughness', (e) => {
    const v = parseFloat(e.target.value);
    roughVal.textContent = v.toFixed(2);
    getMat().roughness = v;
    smRef?.requestRender?.();
  });

  const metalSlider = card.body.querySelector('#mat-metalness');
  const metalVal = card.body.querySelector('#mat-metalness-val');
  bindUndoableControl(metalSlider, 'Metalness', (e) => {
    const v = parseFloat(e.target.value);
    metalVal.textContent = v.toFixed(2);
    getMat().metalness = v;
    smRef?.requestRender?.();
  });

  const opacSlider = card.body.querySelector('#mat-opacity');
  const opacVal = card.body.querySelector('#mat-opacity-val');
  bindUndoableControl(opacSlider, 'Opacity', (e) => {
    const v = parseFloat(e.target.value);
    opacVal.textContent = v.toFixed(2);
    const m = getMat();
    m.opacity = v;
    m.transparent = v < 1.0;
    smRef?.requestRender?.();
  });

  const emInput = card.body.querySelector('#mat-emission-input');
  const emHex = card.body.querySelector('#mat-emission-hex');
  bindUndoableControl(emInput, 'Emission Color', (e) => {
    const hex = e.target.value;
    emHex.textContent = hex.toUpperCase();
    const m = getMat();
    if (m.emissive) m.emissive.set(hex);
    smRef?.requestRender?.();
  });

  const wireCheckbox = card.body.querySelector('#mat-wireframe');
  bindUndoableControl(wireCheckbox, 'Wireframe', (e) => {
    getMat().wireframe = e.target.checked;
    smRef?.requestRender?.();
  }, { event: 'change' });

  const flatCheckbox = card.body.querySelector('#mat-flat-shading');
  bindUndoableControl(flatCheckbox, 'Flat Shading', (e) => {
    const m = getMat();
    m.flatShading = e.target.checked;
    m.needsUpdate = true;
    smRef?.requestRender?.();
  }, { event: 'change' });

  const doubleSidedCheckbox = card.body.querySelector('#mat-double-sided');
  bindUndoableControl(doubleSidedCheckbox, 'Double Sided', (e) => {
    const m = getMat();
    m.side = e.target.checked ? THREE.DoubleSide : THREE.FrontSide;
    m.needsUpdate = true;
    smRef?.requestRender?.();
  }, { event: 'change' });

  const glowSlider = card.body.querySelector('#mat-emissive-intensity');
  const glowVal = card.body.querySelector('#mat-emissive-intensity-val');
  bindUndoableControl(glowSlider, 'Emissive Intensity', (e) => {
    const v = parseFloat(e.target.value);
    glowVal.textContent = v.toFixed(2);
    getMat().emissiveIntensity = v;
    smRef?.requestRender?.();
  });

  const envSlider = card.body.querySelector('#mat-env-intensity');
  const envVal = card.body.querySelector('#mat-env-intensity-val');
  bindUndoableControl(envSlider, 'Env Map Intensity', (e) => {
    const v = parseFloat(e.target.value);
    if (envVal) envVal.textContent = v.toFixed(2);
    getMat().envMapIntensity = v;
    smRef?.requestRender?.();
  });

  const ensurePhysical = (props = {}) => {
    let m = getMat();
    const mStudio = window.materialStudio || (window.app ? window.app.materialStudio : null);
    if (!m.isMeshPhysicalMaterial) {
      if (mStudio?.upgradeToPhysicalMaterial) {
        const physical = mStudio.upgradeToPhysicalMaterial(m, props);
        if (Array.isArray(targetMesh.material)) targetMesh.material[matSlotIdx] = physical;
        else targetMesh.material = physical;
        m = physical;
        setMat(m);
      } else {
        const physical = new THREE.MeshPhysicalMaterial();
        if (m.isMeshStandardMaterial && THREE.MeshStandardMaterial?.prototype?.copy) {
          THREE.MeshStandardMaterial.prototype.copy.call(physical, m);
        } else {
          if (m.color && physical.color) physical.color.copy(m.color);
          if (m.roughness !== undefined) physical.roughness = m.roughness;
          if (m.metalness !== undefined) physical.metalness = m.metalness;
          if (m.map) physical.map = m.map;
          if (m.normalMap) physical.normalMap = m.normalMap;
        }
        physical.userData = m.userData ? { ...m.userData } : {};
        Object.assign(physical, props);
        textureLeaseRegistry.transfer(m, physical);
        if (Array.isArray(targetMesh.material)) targetMesh.material[matSlotIdx] = physical;
        else targetMesh.material = physical;
        m = physical;
        setMat(m);
      }
    } else {
      Object.assign(m, props);
    }
    m.needsUpdate = true;
    smRef?.requestRender?.();
  };

  const transSlider = card.body.querySelector('#mat-transmission');
  const transVal = card.body.querySelector('#mat-transmission-val');
  bindUndoableControl(transSlider, 'Transmission', (e) => {
    const v = parseFloat(e.target.value);
    if (transVal) transVal.textContent = v.toFixed(2);
    ensurePhysical({ transmission: v });
  });

  const iorSlider = card.body.querySelector('#mat-ior');
  const iorVal = card.body.querySelector('#mat-ior-val');
  bindUndoableControl(iorSlider, 'IOR', (e) => {
    const v = parseFloat(e.target.value);
    if (iorVal) iorVal.textContent = v.toFixed(2);
    ensurePhysical({ ior: v });
  });

  const thickSlider = card.body.querySelector('#mat-thickness');
  const thickVal = card.body.querySelector('#mat-thickness-val');
  bindUndoableControl(thickSlider, 'Thickness', (e) => {
    const v = parseFloat(e.target.value);
    if (thickVal) thickVal.textContent = v.toFixed(1);
    ensurePhysical({ thickness: v });
  });

  const thinWalledCheck = card.body.querySelector('#mat-thin-walled');
  bindUndoableControl(thinWalledCheck, 'Thin-Walled Glass', (e) => {
    const checked = Boolean(e.target.checked);
    ensurePhysical({});
    const m = getMat();
    if (!m.userData) m.userData = {};
    m.userData.thinWalled = checked;
    m.needsUpdate = true;
    smRef?.requestRender?.();
  }, { event: 'change' });

  const clearSlider = card.body.querySelector('#mat-clearcoat');
  const clearVal = card.body.querySelector('#mat-clearcoat-val');
  bindUndoableControl(clearSlider, 'Clearcoat', (e) => {
    const v = parseFloat(e.target.value);
    if (clearVal) clearVal.textContent = v.toFixed(2);
    ensurePhysical({ clearcoat: v });
  });

  const clearRoughSlider = card.body.querySelector('#mat-clearcoat-rough');
  const clearRoughVal = card.body.querySelector('#mat-clearcoat-rough-val');
  bindUndoableControl(clearRoughSlider, 'Clearcoat Roughness', (e) => {
    const v = parseFloat(e.target.value);
    if (clearRoughVal) clearRoughVal.textContent = v.toFixed(2);
    ensurePhysical({ clearcoatRoughness: v });
  });

  const sheenSlider = card.body.querySelector('#mat-sheen');
  const sheenVal = card.body.querySelector('#mat-sheen-val');
  bindUndoableControl(sheenSlider, 'Sheen', (e) => {
    const v = parseFloat(e.target.value);
    if (sheenVal) sheenVal.textContent = v.toFixed(2);
    ensurePhysical({ sheen: v });
  });

  const sheenRoughSlider = card.body.querySelector('#mat-sheen-rough');
  const sheenRoughVal = card.body.querySelector('#mat-sheen-rough-val');
  bindUndoableControl(sheenRoughSlider, 'Sheen Roughness', (e) => {
    const v = parseFloat(e.target.value);
    if (sheenRoughVal) sheenRoughVal.textContent = v.toFixed(2);
    ensurePhysical({ sheenRoughness: v });
  });

  const sheenColorInput = card.body.querySelector('#mat-sheen-color-input');
  const sheenColorHex = card.body.querySelector('#mat-sheen-color-hex');
  bindUndoableControl(sheenColorInput, 'Sheen Color', (e) => {
    const hex = e.target.value;
    if (sheenColorHex) sheenColorHex.textContent = hex.toUpperCase();
    ensurePhysical({ sheenColor: new THREE.Color(hex) });
  });

  const sssWeightSlider = card.body.querySelector('#mat-sss-weight');
  const sssWeightVal = card.body.querySelector('#mat-sss-weight-val');
  bindUndoableControl(sssWeightSlider, 'SSS Weight', (e) => {
    const v = Math.max(0, Math.min(1, parseFloat(e.target.value) || 0));
    if (sssWeightVal) sssWeightVal.textContent = v.toFixed(2);
    const m = getMat();
    m.userData = m.userData || {};
    m.userData.subsurface = v;
    m.needsUpdate = true;
    smRef?.requestRender?.();
  });

  const sssScaleSlider = card.body.querySelector('#mat-sss-scale');
  const sssScaleVal = card.body.querySelector('#mat-sss-scale-val');
  bindUndoableControl(sssScaleSlider, 'SSS Scale', (e) => {
    const v = Math.max(0.005, Math.min(0.5, parseFloat(e.target.value) || 0.05));
    if (sssScaleVal) sssScaleVal.textContent = v.toFixed(3);
    const m = getMat();
    m.userData = m.userData || {};
    m.userData.subsurfaceScale = v;
    m.needsUpdate = true;
    smRef?.requestRender?.();
  });

  const sssAnisoSlider = card.body.querySelector('#mat-sss-aniso');
  const sssAnisoVal = card.body.querySelector('#mat-sss-aniso-val');
  bindUndoableControl(sssAnisoSlider, 'SSS Anisotropy', (e) => {
    const v = Math.max(-0.85, Math.min(0.85, parseFloat(e.target.value) || 0));
    if (sssAnisoVal) sssAnisoVal.textContent = v.toFixed(2);
    const m = getMat();
    m.userData = m.userData || {};
    m.userData.subsurfaceAnisotropy = v;
    m.needsUpdate = true;
    smRef?.requestRender?.();
  });
}

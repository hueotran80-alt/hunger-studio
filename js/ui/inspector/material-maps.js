/**
 * Inspector Material Texture Maps Upload, Removal & UV Transform Controls.
 * Extracted from js/ui/inspector.js (Track 5.3 Wave 2).
 */
import * as THREE from 'three';
import { TEX_SLOTS } from './material-pbr-controls.js';
import { copySampling, shouldAlignBaseUpload } from '../../core/texture-sampling.js';

const mapKeys = { diffuse:'map', alpha:'alphaMap', normal:'normalMap', roughness:'roughnessMap' };

// Replacing an image keeps the slot's UV convention. For an empty slot,
// use the model's image origin without copying another slot's UV channel.
export function prepareMapReplacement(texture, mesh, mat, slot, tileU, tileV) {
  const source = mat[mapKeys[slot]];
  if (source) {
    copySampling(texture, source);
    if (slot === 'diffuse') {
      if (shouldAlignBaseUpload(mat)) texture.flipY = false;
      if (source.userData?.studioExplicitFlipY) texture.userData.studioExplicitFlipY = true;
    }
  } else {
    const related = slot === 'roughness' ? mat.metalnessMap : slot === 'alpha' ? mat.map : null;
    if (related) copySampling(texture, related);
    else {
      const mapped = [mat.map, mat.normalMap, mat.roughnessMap, mat.metalnessMap, mat.alphaMap].find(t => t?.isTexture);
      if (mapped) texture.flipY = mapped.flipY;
      else mesh.traverseAncestors(parent => {
        if (parent.userData._gltfDocument === true) texture.flipY = false;
      });
      texture.wrapS = texture.wrapT = THREE.RepeatWrapping;
      texture.repeat.set(tileU, tileV);
    }
  }
  texture.colorSpace = slot === 'diffuse' ? THREE.SRGBColorSpace : THREE.NoColorSpace;
}

export function bindMaterialMaps(ctx, card) {
  const {
    insp, smRef, targetMesh, getMat,
    captureMatState, restoreMatState, collectSnapshotTextures,
    safeDisposeTextures, bindUndoableControl,
  } = ctx;

  const loadAndApplyTexture = (file, slot) => {
    if (!file) return;
    const reader = new FileReader();
    reader.onload = (evt) => {
      const dataUrl = evt.target.result;
      const loader = new THREE.TextureLoader();
      loader.load(dataUrl, (texture) => {
        const mat = getMat();
        const before = captureMatState();
        const tileU = parseFloat(card.body.querySelector('#mat-tile-u')?.value || 1);
        const tileV = parseFloat(card.body.querySelector('#mat-tile-v')?.value || 1);
        prepareMapReplacement(texture, targetMesh, mat, slot, tileU, tileV);

        if (slot === 'diffuse' || slot === 'normal') {
          if (mat.userData) mat.userData.proceduralMap = null;
          const procPreset = card.body.querySelector('#mat-proc-preset');
          if (procPreset) procPreset.value = 'none';
        }

        if (slot === 'diffuse') {
          mat.map = texture;
          if (mat.color && mat.color.r === 0 && mat.color.g === 0 && mat.color.b === 0) {
            mat.color.set('#ffffff');
            const colInp = card.body.querySelector('#mat-color-input');
            if (colInp) colInp.value = '#ffffff';
          }
        } else if (slot === 'alpha') {
          mat.alphaMap = texture;
          mat.transparent = (mat.opacity !== undefined && mat.opacity < 0.999);
          mat.depthWrite = true;
          if (mat.alphaTest === undefined || mat.alphaTest === 0) {
            mat.alphaTest = 0.5;
          }
        } else if (slot === 'normal') {
          const isNew = !mat.normalMap;
          mat.normalMap = texture;
          const normScale = parseFloat(card.body.querySelector('#mat-user-normal-scale')?.value || 1.0);
          if (!mat.normalScale) {
            mat.normalScale = new THREE.Vector2(normScale, normScale);
          } else if (isNew) {
            mat.normalScale.set(normScale, normScale);
          }
        } else if (slot === 'roughness') {
          mat.roughnessMap = texture;
        }

        mat.needsUpdate = true;
        const after = captureMatState();
        if (smRef?.recordExecutedCommand) {
          const oldTexs = collectSnapshotTextures(before);
          const newTexs = collectSnapshotTextures(after);
          smRef.recordExecutedCommand({
            description: `Inspector: Upload ${slot} Texture`,
            object: targetMesh,
            oldMaterial: before.matRef,
            newMaterial: after.matRef,
            oldTextures: oldTexs,
            newTextures: newTexs,
            execute() { restoreMatState(after); },
            undo() { restoreMatState(before); },
            dispose(activeCtx = null) {
              safeDisposeTextures([...oldTexs, ...newTexs], activeCtx);
            },
          });
        }
        smRef?.requestRender?.();
        smRef?.emit?.('sceneChanged', { source: 'inspector:texture-upload' });
        insp.render();

        window.dispatchEvent(new CustomEvent('blender:textureUpdated', {
          detail: { mesh: targetMesh, slot, texture }
        }));
      });
    };
    reader.readAsDataURL(file);
  };

  card.body.querySelector('#btn-mat-project-face')?.addEventListener('click', () => {
    window.uvEditor?.alignFrontAndProject(targetMesh);
  });

  bindUndoableControl(card.body.querySelector('#mat-diffuse-flipy'), 'Flip Base Color vertically', (e) => {
    const mat = getMat();
    // The same texture may be used by other materials and undo snapshots.
    const texture = mat.map.clone();
    texture.flipY = e.target.checked;
    texture.userData.studioExplicitFlipY = true;
    texture.needsUpdate = true;
    mat.map = texture;
    mat.needsUpdate = true;
    smRef?.requestRender?.();
    smRef?.emit?.('sceneChanged', { source: 'inspector:texture-origin' });
    insp.render();
    window.dispatchEvent(new CustomEvent('blender:textureUpdated', {
      detail: { mesh: targetMesh, slot: 'diffuse', texture }
    }));
  }, { event: 'change' });

  card.body.querySelector('#mat-file-diffuse')?.addEventListener('change', (e) => {
    if (e.target.files?.[0]) loadAndApplyTexture(e.target.files[0], 'diffuse');
  });
  card.body.querySelector('#mat-file-alpha')?.addEventListener('change', (e) => {
    if (e.target.files?.[0]) loadAndApplyTexture(e.target.files[0], 'alpha');
  });
  card.body.querySelector('#mat-file-normal')?.addEventListener('change', (e) => {
    if (e.target.files?.[0]) loadAndApplyTexture(e.target.files[0], 'normal');
  });
  card.body.querySelector('#mat-file-rough')?.addEventListener('change', (e) => {
    if (e.target.files?.[0]) loadAndApplyTexture(e.target.files[0], 'roughness');
  });

  const detachMapSlot = (prop) => {
    const mat = getMat();
    const tex = mat[prop];
    if (!tex) return;
    const before = captureMatState();
    mat[prop] = null;
    mat.needsUpdate = true;
    const after = captureMatState();
    if (smRef?.recordExecutedCommand) {
      const oldTexs = [tex];
      smRef.recordExecutedCommand({
        description: `Inspector: Remove ${prop}`,
        object: targetMesh,
        oldMaterial: before.matRef,
        newMaterial: after.matRef,
        oldTextures: oldTexs,
        newTextures: [],
        execute() { restoreMatState(after); },
        undo() { restoreMatState(before); },
        dispose(activeCtx = null) {
          safeDisposeTextures(oldTexs, activeCtx);
        },
      });
    } else {
      safeDisposeTextures([tex]);
    }
    smRef?.requestRender?.();
    smRef?.emit?.('sceneChanged', { source: 'inspector:texture-remove' });
    insp.render();
    window.dispatchEvent(new CustomEvent('blender:textureUpdated', { detail: { mesh: targetMesh } }));
  };

  card.body.querySelector('#btn-mat-remove-diffuse')?.addEventListener('click', () => detachMapSlot('map'));
  card.body.querySelector('#btn-mat-remove-alpha')?.addEventListener('click', () => detachMapSlot('alphaMap'));
  card.body.querySelector('#btn-mat-remove-normal')?.addEventListener('click', () => detachMapSlot('normalMap'));
  card.body.querySelector('#btn-mat-remove-rough')?.addEventListener('click', () => detachMapSlot('roughnessMap'));

  const sliderAlphaCutoff = card.body.querySelector('#mat-alpha-test');
  bindUndoableControl(sliderAlphaCutoff, 'Alpha Cutoff', (e) => {
    const mat = getMat();
    const v = parseFloat(e.target.value);
    const valEl = card.body.querySelector('#mat-alpha-test-val');
    if (valEl) valEl.textContent = v.toFixed(2);
    mat.alphaTest = v;
    if (v > 0 && (mat.opacity === undefined || mat.opacity >= 0.999)) {
      mat.transparent = false;
    }
    mat.needsUpdate = true;
    smRef?.requestRender?.();
  });

  const sliderUserNorm = card.body.querySelector('#mat-user-normal-scale');
  bindUndoableControl(sliderUserNorm, 'Normal Map Strength', (e) => {
    const mat = getMat();
    const v = parseFloat(e.target.value);
    const valEl = card.body.querySelector('#mat-user-normal-val');
    if (valEl) valEl.textContent = v.toFixed(2);
    if (!mat.normalScale) {
      mat.normalScale = new THREE.Vector2(v, v);
    } else {
      mat.normalScale.set(v, v);
    }
    smRef?.requestRender?.();
  });

  const updateTileRepeat = () => {
    const mat = getMat();
    const u = parseFloat(card.body.querySelector('#mat-tile-u')?.value || 1);
    const v = parseFloat(card.body.querySelector('#mat-tile-v')?.value || 1);
    TEX_SLOTS.forEach((s) => {
      if (mat[s] && mat[s].repeat) {
        mat[s].repeat.set(u, v);
        mat[s].needsUpdate = true;
      }
    });
    smRef?.requestRender?.();
  };
  bindUndoableControl(card.body.querySelector('#mat-tile-u'), 'Texture Repeat U', updateTileRepeat);
  bindUndoableControl(card.body.querySelector('#mat-tile-v'), 'Texture Repeat V', updateTileRepeat);

  const rotWarnEl = card.body.querySelector('#mat-tex-rot-warning');
  const applyTextureTransform = () => {
    const mat = getMat();
    const ou = parseFloat(card.body.querySelector('#mat-offset-u')?.value || 0);
    const ov = parseFloat(card.body.querySelector('#mat-offset-v')?.value || 0);
    const rotDeg = parseFloat(card.body.querySelector('#mat-tex-rot')?.value || 0);
    const rotRad = (rotDeg * Math.PI) / 180;
    TEX_SLOTS.forEach((slot) => {
      const tex = mat[slot];
      if (!tex) return;
      if (tex.offset) tex.offset.set(ou, ov);
      if (slot !== 'normalMap') {
        tex.rotation = rotRad;
      } else {
        tex.rotation = 0;
      }
      tex.needsUpdate = true;
    });
    if (rotWarnEl) {
      rotWarnEl.style.display = mat.normalMap ? 'block' : 'none';
    }
    const valEl = card.body.querySelector('#mat-tex-rot-val');
    if (valEl) valEl.textContent = `${Math.round(rotDeg)}°`;
    smRef?.requestRender?.();
  };
  bindUndoableControl(card.body.querySelector('#mat-offset-u'), 'Texture Offset U', applyTextureTransform);
  bindUndoableControl(card.body.querySelector('#mat-offset-v'), 'Texture Offset V', applyTextureTransform);
  bindUndoableControl(card.body.querySelector('#mat-tex-rot'), 'Texture UV Rotation', applyTextureTransform);
}

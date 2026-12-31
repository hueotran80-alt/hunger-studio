/**
 * Inspector Material Tab HTML Markup Builders (Clay & Full PBR/Maps/Procedural).
 * Extracted from js/ui/inspector.js (Track 5.3 Wave 2).
 */
import * as THREE from 'three';
import { escapeHtml } from '../../core/escape-html.js';
import { shouldAlignBaseUpload } from '../../core/texture-sampling.js';
import { getLang } from '../../core/i18n.js';

export function buildPartSelectorHtml(editableMeshes, targetMesh, matArray, matSlotIdx) {
  if (editableMeshes.length <= 1 && !(matArray && matArray.length > 1)) return '';
  return `
    <div style="margin-bottom: 8px; padding: 6px 8px; background: rgba(59, 130, 246, 0.08); border: 1px solid rgba(96, 165, 250, 0.25); border-radius: 4px;">
      ${editableMeshes.length > 1 ? `
      <div class="prop-row" style="margin-bottom: ${matArray && matArray.length > 1 ? '6px' : '0'};">
        <label class="prop-label" for="mat-group-part-select" style="font-size: 10.5px; color: var(--b-accent-blue);">Part (${editableMeshes.length})</label>
        <select id="mat-group-part-select" aria-label="Object Part" style="flex: 1; background: var(--b-bg-input); color: var(--b-text-primary); border: 1px solid var(--b-border-dark); padding: 3px 5px; border-radius: 3px; font-size: 11px;">
          ${editableMeshes.map((m, idx) => `<option value="${escapeHtml(m.uuid)}" ${m === targetMesh ? 'selected' : ''}>${idx + 1}. ${escapeHtml(m.name || 'Part')}</option>`).join('')}
        </select>
      </div>` : ''}
      ${matArray && matArray.length > 1 ? `
      <div class="prop-row" style="margin-bottom: 0;">
        <label class="prop-label" for="mat-slot-index-select" style="font-size: 10.5px; color: var(--b-accent-blue);">Slot (${matArray.length})</label>
        <select id="mat-slot-index-select" aria-label="Material Slot" style="flex: 1; background: var(--b-bg-input); color: var(--b-text-primary); border: 1px solid var(--b-border-dark); padding: 3px 5px; border-radius: 3px; font-size: 11px;">
          ${matArray.map((mt, idx) => `<option value="${idx}" ${idx === matSlotIdx ? 'selected' : ''}>Slot ${idx + 1}: ${escapeHtml(mt?.name || 'Material')}</option>`).join('')}
        </select>
      </div>` : ''}
    </div>
  `;
}

export function buildClayMaterialHtml(partSelectorHtml, hasAnyImportedBackup, isFlat, isWire) {
  return `
    ${partSelectorHtml}
    <div style="background: var(--surface-2, rgba(0,0,0,0.28)); border: 1px solid var(--b-border-dark); border-radius: 5px; padding: 8px 10px; margin-bottom: 10px;">
      <div style="display: flex; align-items: center; gap: 7px; font-size: 11.5px; color: var(--b-text-primary); font-weight: 600; margin-bottom: 3px;">
        <span style="display:inline-block; width: 12px; height: 12px; border-radius: 50%; background: #c0c4ca; border: 1px solid var(--b-border-dark);"></span>
        <span>Default Clay (Unassigned)</span>
      </div>
      <div style="font-size: 10.5px; color: var(--b-text-muted); line-height: 1.4;">
        Like Blender: newly created 3D primitives start with neutral clay shading so topology and form remain easy to read.
      </div>
    </div>

    <button class="menu-btn" id="btn-create-mat" style="width: 100%; justify-content: center; background: var(--b-accent-blue); color: white; padding: 7px 12px; font-weight: 600; border-radius: 4px; margin-bottom: 8px; cursor: pointer;">
      + New Material (Create PBR Material)
    </button>
    ${hasAnyImportedBackup ? `
    <button class="menu-btn" id="btn-restore-imported-mat-clay" style="width: 100%; justify-content: center; background: #00b894; color: #081512; padding: 6px 12px; font-weight: 600; border-radius: 4px; margin-bottom: 8px; cursor: pointer;">
      🔄 Khôi phục chất liệu gốc (Restore Original Material)
    </button>
    ` : ''}

    <div class="prop-row" style="margin-bottom: 8px;">
      <span class="prop-label">Surface Shading</span>
      <div style="flex: 1; display: flex; gap: 6px;">
        <button type="button" id="btn-clay-flat" class="menu-btn" style="flex: 1; justify-content: center; padding: 4px 6px; font-size: 11px; background: ${isFlat ? 'var(--b-accent-blue)' : 'var(--b-bg-input)'}; color: ${isFlat ? '#fff' : 'var(--b-text-primary)'}; border: 1px solid var(--b-border-light); border-radius: 4px;">Shade Flat</button>
        <button type="button" id="btn-clay-smooth" class="menu-btn" style="flex: 1; justify-content: center; padding: 4px 6px; font-size: 11px; background: ${!isFlat ? 'var(--b-accent-blue)' : 'var(--b-bg-input)'}; color: ${!isFlat ? '#fff' : 'var(--b-text-primary)'}; border: 1px solid var(--b-border-light); border-radius: 4px;">Shade Smooth</button>
      </div>
    </div>

    <div class="prop-row">
      <span class="prop-label">Display</span>
      <label class="prop-checkbox-wrap">
        <input type="checkbox" class="prop-checkbox" id="clay-wireframe" ${isWire ? 'checked' : ''} />
        <span style="font-size: 11px; color: var(--b-text-secondary);">Wireframe</span>
      </label>
    </div>
  `;
}

export function buildFullMaterialHtml(insp, mat, partSelectorHtml, hasAnyImportedBackup) {
  const hexColor = mat.color ? `#${mat.color.getHexString()}` : '#cccccc';
  const roughness = mat.roughness !== undefined ? mat.roughness : 0.5;
  const metalness = mat.metalness !== undefined ? mat.metalness : 0.0;
  const opacity = mat.opacity !== undefined ? mat.opacity : 1.0;
  const isWireframe = !!mat.wireframe;
  const emissionHex = mat.emissive ? `#${mat.emissive.getHexString()}` : '#000000';

  const anyTex = mat.map || mat.alphaMap || mat.roughnessMap || mat.normalMap;
  const nonNormalTex = mat.map || mat.alphaMap || mat.roughnessMap;
  const initTileU = anyTex?.repeat?.x ?? 1;
  const initTileV = anyTex?.repeat?.y ?? 1;
  const initOffU = anyTex?.offset?.x ?? 0;
  const initOffV = anyTex?.offset?.y ?? 0;
  const initRotDeg = nonNormalTex ? Math.round(((nonNormalTex.rotation || 0) * 180) / Math.PI) : 0;

  return `
    ${partSelectorHtml}
    <div style="display: flex; align-items: center; justify-content: space-between; gap: 6px; padding: 5px 8px; margin-bottom: 10px; background: var(--surface-2, rgba(0,0,0,0.25)); border: 1px solid var(--b-border-dark); border-radius: 4px; flex-wrap: wrap;">
      <span style="font-size: 11px; font-weight: 600; color: var(--b-text-primary); overflow: hidden; text-overflow: ellipsis; white-space: nowrap;">🎨 ${escapeHtml(mat.name || 'Principled BSDF')}</span>
      <div style="display: flex; gap: 4px; align-items: center; flex-shrink: 0;">
        ${hasAnyImportedBackup ? `
        <button type="button" id="btn-restore-imported-mat" style="padding: 2px 7px; font-size: 10px; background: rgba(5,150,105,0.18); color: var(--status-ok, #6ee7b7); border: 1px solid rgba(5,150,105,0.45); border-radius: 3px; cursor: pointer;" title="Khôi phục toàn bộ chất liệu / texture gốc của mô hình">🔄 Khôi phục gốc</button>
        ` : ''}
        <button type="button" id="btn-mat-reset-clay" style="padding: 2px 7px; font-size: 10px; background: rgba(220,38,38,0.16); color: var(--status-danger, #fca5a5); border: 1px solid rgba(220,38,38,0.4); border-radius: 3px; cursor: pointer;" title="Remove material to reset object to default Blender gray clay">✕ Clay</button>
      </div>
    </div>

    <div class="prop-row">
      <label class="prop-label" for="mat-color-input">Base Color</label>
      <div class="prop-color-wrap">
        <input type="color" class="prop-color-input" id="mat-color-input" aria-label="Base Color" value="${hexColor}" />
        <span class="prop-color-hex" id="mat-color-hex">${hexColor.toUpperCase()}</span>
      </div>
      ${insp._createPinButtonHtml('material.color', 'Base Color')}
    </div>

    <div class="prop-row">
      <label class="prop-label" for="mat-roughness">Roughness</label>
      <div class="prop-slider-wrap">
        <input type="range" class="prop-slider" id="mat-roughness" aria-label="Roughness" min="0" max="1" step="0.01" value="${roughness}" />
        <span class="prop-slider-val" id="mat-roughness-val">${roughness.toFixed(2)}</span>
      </div>
      ${insp._createPinButtonHtml('material.roughness', 'Roughness')}
    </div>

    <div class="prop-row">
      <label class="prop-label" for="mat-metalness">Metallic</label>
      <div class="prop-slider-wrap">
        <input type="range" class="prop-slider" id="mat-metalness" aria-label="Metallic" min="0" max="1" step="0.01" value="${metalness}" />
        <span class="prop-slider-val" id="mat-metalness-val">${metalness.toFixed(2)}</span>
      </div>
      ${insp._createPinButtonHtml('material.metalness', 'Metallic')}
    </div>

    <div class="prop-row">
      <label class="prop-label" for="mat-opacity">Opacity</label>
      <div class="prop-slider-wrap">
        <input type="range" class="prop-slider" id="mat-opacity" aria-label="Opacity" min="0" max="1" step="0.01" value="${opacity}" />
        <span class="prop-slider-val" id="mat-opacity-val">${opacity.toFixed(2)}</span>
      </div>
    </div>

    <div class="prop-row">
      <label class="prop-label" for="mat-emission-input">Emission</label>
      <div class="prop-color-wrap">
        <input type="color" class="prop-color-input" id="mat-emission-input" aria-label="Emission Color" value="${emissionHex}" />
        <span class="prop-color-hex" id="mat-emission-hex">${emissionHex.toUpperCase()}</span>
      </div>
    </div>

    <div class="prop-row">
      <label class="prop-label" for="mat-wireframe">Wireframe</label>
      <label class="prop-checkbox-wrap">
        <input type="checkbox" class="prop-checkbox" id="mat-wireframe" ${isWireframe ? 'checked' : ''} />
        <span style="font-size: 11px; color: var(--b-text-secondary);">Render as wireframe</span>
      </label>
    </div>

    <div class="prop-row">
      <label class="prop-label" for="mat-flat-shading">Flat Shading</label>
      <label class="prop-checkbox-wrap">
        <input type="checkbox" class="prop-checkbox" id="mat-flat-shading" ${mat.flatShading ? 'checked' : ''} />
        <span style="font-size: 11px; color: var(--b-text-secondary);">Per-face normals (low poly)</span>
      </label>
    </div>

    <div class="prop-row">
      <label class="prop-label" for="mat-double-sided">Double Sided</label>
      <label class="prop-checkbox-wrap">
        <input type="checkbox" class="prop-checkbox" id="mat-double-sided" ${mat.side === THREE.DoubleSide ? 'checked' : ''} />
        <span style="font-size: 11px; color: var(--b-text-secondary);">Render back faces</span>
      </label>
    </div>

    <div class="prop-row">
      <label class="prop-label" for="mat-emissive-intensity">Glow</label>
      <div class="prop-slider-wrap">
        <input type="range" class="prop-slider" id="mat-emissive-intensity" aria-label="Emission Glow Intensity" min="0" max="5" step="0.05" value="${mat.emissiveIntensity !== undefined ? mat.emissiveIntensity : 1}" />
        <span class="prop-slider-val" id="mat-emissive-intensity-val">${(mat.emissiveIntensity !== undefined ? mat.emissiveIntensity : 1).toFixed(2)}</span>
      </div>
    </div>

    <div class="prop-row">
      <label class="prop-label" for="mat-env-intensity">Env Reflection</label>
      <div class="prop-slider-wrap">
        <input type="range" class="prop-slider" id="mat-env-intensity" aria-label="Environment Reflection Intensity" min="0" max="3" step="0.05" value="${mat.envMapIntensity !== undefined ? mat.envMapIntensity : 1.0}" />
        <span class="prop-slider-val" id="mat-env-intensity-val">${(mat.envMapIntensity !== undefined ? mat.envMapIntensity : 1.0).toFixed(2)}</span>
      </div>
    </div>

    <div style="margin-top: 10px; padding: 6px; background: var(--surface-2, rgba(0,0,0,0.22)); border-radius: 4px; border: 1px solid var(--b-border-dark);">
      <div style="font-size: 11px; font-weight: 600; color: var(--b-accent-blue); margin-bottom: 6px; display: flex; align-items: center; justify-content: space-between;">
        <span>Principled BSDF (Physical Shading)</span>
      </div>

      <div class="prop-row">
        <label class="prop-label" for="mat-transmission">Transmission</label>
        <div class="prop-slider-wrap">
          <input type="range" class="prop-slider" id="mat-transmission" aria-label="Transmission" min="0" max="1" step="0.01" value="${mat.transmission || 0}" />
          <span class="prop-slider-val" id="mat-transmission-val">${(mat.transmission || 0).toFixed(2)}</span>
        </div>
      </div>
      <div class="prop-row">
        <label class="prop-label" for="mat-ior">IOR</label>
        <div class="prop-slider-wrap">
          <input type="range" class="prop-slider" id="mat-ior" aria-label="Index of Refraction (IOR)" min="1.0" max="2.5" step="0.01" value="${mat.ior !== undefined ? mat.ior : 1.5}" />
          <span class="prop-slider-val" id="mat-ior-val">${(mat.ior !== undefined ? mat.ior : 1.5).toFixed(2)}</span>
        </div>
      </div>
      <div class="prop-row">
        <label class="prop-label" for="mat-thickness">Thickness</label>
        <div class="prop-slider-wrap">
          <input type="range" class="prop-slider" id="mat-thickness" aria-label="Volume Thickness" min="0" max="5" step="0.1" value="${mat.thickness || 0}" />
          <span class="prop-slider-val" id="mat-thickness-val">${(mat.thickness || 0).toFixed(1)}</span>
        </div>
      </div>
      <div class="prop-row">
        <label class="prop-label" for="mat-thin-walled" title="Architectural flat glass without solid refraction bend">Thin-Walled Glass</label>
        <input type="checkbox" id="mat-thin-walled" aria-label="Thin-Walled Glass" ${mat.userData?.thinWalled ? 'checked' : ''} />
      </div>

      <div class="prop-row" style="margin-top: 6px;">
        <label class="prop-label" for="mat-clearcoat">Clearcoat</label>
        <div class="prop-slider-wrap">
          <input type="range" class="prop-slider" id="mat-clearcoat" aria-label="Clearcoat" min="0" max="1" step="0.01" value="${mat.clearcoat || 0}" />
          <span class="prop-slider-val" id="mat-clearcoat-val">${(mat.clearcoat || 0).toFixed(2)}</span>
        </div>
      </div>
      <div class="prop-row">
        <label class="prop-label" for="mat-clearcoat-rough">Clearcoat Rough</label>
        <div class="prop-slider-wrap">
          <input type="range" class="prop-slider" id="mat-clearcoat-rough" aria-label="Clearcoat Roughness" min="0" max="1" step="0.01" value="${mat.clearcoatRoughness || 0}" />
          <span class="prop-slider-val" id="mat-clearcoat-rough-val">${(mat.clearcoatRoughness || 0).toFixed(2)}</span>
        </div>
      </div>

      <div class="prop-row" style="margin-top: 6px;">
        <label class="prop-label" for="mat-sheen">Sheen</label>
        <div class="prop-slider-wrap">
          <input type="range" class="prop-slider" id="mat-sheen" aria-label="Sheen" min="0" max="1" step="0.01" value="${mat.sheen || 0}" />
          <span class="prop-slider-val" id="mat-sheen-val">${(mat.sheen || 0).toFixed(2)}</span>
        </div>
      </div>
      <div class="prop-row">
        <label class="prop-label" for="mat-sheen-rough">Sheen Rough</label>
        <div class="prop-slider-wrap">
          <input type="range" class="prop-slider" id="mat-sheen-rough" aria-label="Sheen Roughness" min="0" max="1" step="0.01" value="${mat.sheenRoughness || 0}" />
          <span class="prop-slider-val" id="mat-sheen-rough-val">${(mat.sheenRoughness || 0).toFixed(2)}</span>
        </div>
      </div>
      <div class="prop-row">
        <label class="prop-label" for="mat-sheen-color-input">Sheen Color</label>
        <div class="prop-color-wrap">
          <input type="color" class="prop-color-input" id="mat-sheen-color-input" aria-label="Sheen Color" value="${mat.sheenColor ? '#' + mat.sheenColor.getHexString() : '#ffffff'}" />
          <span class="prop-color-hex" id="mat-sheen-color-hex">${mat.sheenColor ? '#' + mat.sheenColor.getHexString().toUpperCase() : '#FFFFFF'}</span>
        </div>
      </div>

      <div class="prop-row" style="margin-top: 6px;">
        <label class="prop-label" for="mat-sss-weight">SSS Weight</label>
        <div class="prop-slider-wrap">
          <input type="range" class="prop-slider" id="mat-sss-weight" aria-label="Subsurface Scattering Weight" min="0" max="1" step="0.01" value="${Number(mat.userData?.subsurface || 0)}" />
          <span class="prop-slider-val" id="mat-sss-weight-val">${Number(mat.userData?.subsurface || 0).toFixed(2)}</span>
        </div>
      </div>
      <div class="prop-row">
        <label class="prop-label" for="mat-sss-scale">SSS Scale</label>
        <div class="prop-slider-wrap">
          <input type="range" class="prop-slider" id="mat-sss-scale" aria-label="Subsurface Scattering Scale" min="0.005" max="0.5" step="0.005" value="${Number(mat.userData?.subsurfaceScale ?? 0.05)}" />
          <span class="prop-slider-val" id="mat-sss-scale-val">${Number(mat.userData?.subsurfaceScale ?? 0.05).toFixed(3)}</span>
        </div>
      </div>
      <div class="prop-row">
        <label class="prop-label" for="mat-sss-aniso">SSS Anisotropy</label>
        <div class="prop-slider-wrap">
          <input type="range" class="prop-slider" id="mat-sss-aniso" aria-label="Subsurface Scattering Anisotropy" min="-0.85" max="0.85" step="0.01" value="${Number(mat.userData?.subsurfaceAnisotropy ?? 0)}" />
          <span class="prop-slider-val" id="mat-sss-aniso-val">${Number(mat.userData?.subsurfaceAnisotropy ?? 0).toFixed(2)}</span>
        </div>
      </div>
    </div>

    <div style="margin-top: 14px; padding-top: 10px; border-top: 1px solid var(--b-border-dark);">
      <div style="font-size: 11px; font-weight: 600; color: var(--status-ok, #4ade80); margin-bottom: 8px; display: flex; align-items: center; justify-content: space-between;">
        <span style="display: flex; align-items: center; gap: 5px;">
          <svg viewBox="0 0 16 16" width="14" height="14" fill="currentColor"><path d="M6.002 5.5a1.5 1.5 0 1 1-3 0 1.5 1.5 0 0 1 3 0z"/><path d="M2.002 1a2 2 0 0 0-2 2v10a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V3a2 2 0 0 0-2-2h-12zm12 1a1 1 0 0 1 1 1v6.5l-3.777-1.947a.5.5 0 0 0-.577.093l-3.71 3.71-2.66-1.772a.5.5 0 0 0-.63.062L1.002 12V3a1 1 0 0 1 1-1h12z"/></svg>
          Image Textures (PBR Maps)
        </span>
      </div>

      <div style="margin-bottom: 8px; padding: 6px; background: var(--surface-2, rgba(0,0,0,0.22)); border-radius: 4px; border: 1px solid var(--b-border-dark);">
        <div style="display: flex; align-items: center; justify-content: space-between; margin-bottom: 4px;">
          <label for="mat-file-diffuse" style="font-size: 11px; font-weight: 500; color: var(--b-text-primary);">Base Color (Diffuse)</label>
          <div style="display: flex; gap: 4px; align-items: center;">
            <button id="btn-mat-project-face" type="button" style="padding: 1px 6px; font-size: 10px; background: rgba(37,99,235,0.2); color: var(--b-accent-blue); border: 1px solid rgba(37,99,235,0.45); border-radius: 3px; cursor: pointer;" title="Project active view straight onto 3D model UVs (Project from View)">👤 Project View</button>
            <button id="btn-mat-remove-diffuse" type="button" aria-label="Remove Base Color texture" style="padding: 1px 6px; font-size: 10px; background: rgba(220,38,38,0.16); color: var(--status-danger, #f87171); border: 1px solid rgba(220,38,38,0.4); border-radius: 3px; cursor: pointer; display: ${mat.map && (!mat.userData || !mat.userData.proceduralMap) ? 'inline-block' : 'none'};">Remove</button>
          </div>
        </div>
        <div style="display: flex; align-items: center; gap: 8px;">
          <div id="mat-diffuse-thumb" style="width: 34px; height: 34px; border: 1px solid var(--b-border-dark); border-radius: 3px; background: var(--surface-1, #111); overflow: hidden; display: flex; align-items: center; justify-content: center; flex-shrink: 0;">
            ${mat.map?.image && mat.map.image.src ? `<img src="${mat.map.image.src}" style="width: 100%; height: 100%; object-fit: cover;" alt="Base Color preview" />` : `<span style="font-size: 8px; color: var(--b-text-muted);">Empty</span>`}
          </div>
          <input type="file" id="mat-file-diffuse" aria-label="Upload Base Color (Diffuse) Texture" accept="image/*" style="font-size: 10px; color: var(--b-text-secondary); flex: 1; min-width: 0;" />
        </div>
        ${mat.map?.image?.src && !mat.userData?.proceduralMap ? `
          <label class="prop-checkbox-wrap">
            <input type="checkbox" class="prop-checkbox" id="mat-diffuse-flipy" ${mat.map.flipY ? 'checked' : ''} />
            ${getLang() === 'vi' ? 'Lật dọc ảnh màu' : 'Flip base color vertically'}
          </label>
          ${shouldAlignBaseUpload(mat) ? `<small>${getLang() === 'vi'
            ? 'Ảnh thay mới sẽ theo chiều của các bản đồ PBR cùng UV.'
            : 'A replacement will follow the other PBR maps on this UV set.'}</small>` : ''}
        ` : ''}
      </div>

      <div style="margin-bottom: 8px; padding: 6px; background: var(--surface-2, rgba(0,0,0,0.22)); border-radius: 4px; border: 1px solid var(--b-border-dark);">
        <div style="display: flex; align-items: center; justify-content: space-between; margin-bottom: 4px;">
          <label for="mat-file-alpha" style="font-size: 11px; font-weight: 500; color: var(--b-text-primary);">Alpha Mask (Cutout)</label>
          <button id="btn-mat-remove-alpha" type="button" aria-label="Remove Alpha Mask texture" style="padding: 1px 6px; font-size: 10px; background: rgba(220,38,38,0.16); color: var(--status-danger, #f87171); border: 1px solid rgba(220,38,38,0.4); border-radius: 3px; cursor: pointer; display: ${mat.alphaMap ? 'inline-block' : 'none'};">Remove</button>
        </div>
        <div style="display: flex; align-items: center; gap: 8px;">
          <div id="mat-alpha-thumb" style="width: 34px; height: 34px; border: 1px solid var(--b-border-dark); border-radius: 3px; background: var(--surface-1, #111); overflow: hidden; display: flex; align-items: center; justify-content: center; flex-shrink: 0;">
            ${mat.alphaMap?.image && mat.alphaMap.image.src ? `<img src="${mat.alphaMap.image.src}" style="width: 100%; height: 100%; object-fit: cover;" alt="Alpha Mask preview" />` : `<span style="font-size: 8px; color: var(--b-text-muted);">Empty</span>`}
          </div>
          <input type="file" id="mat-file-alpha" aria-label="Upload Alpha Mask Texture" accept="image/*" style="font-size: 10px; color: var(--b-text-secondary); flex: 1; min-width: 0;" />
        </div>
        <div class="prop-row" style="margin-top: 4px; margin-bottom: 0;">
          <label class="prop-label" for="mat-alpha-test" style="font-size: 10px;">Alpha Cutoff</label>
          <div class="prop-slider-wrap">
            <input type="range" class="prop-slider" id="mat-alpha-test" aria-label="Alpha Cutoff" min="0" max="0.99" step="0.01" value="${mat.alphaTest || 0}" />
            <span class="prop-slider-val" id="mat-alpha-test-val">${(mat.alphaTest || 0).toFixed(2)}</span>
          </div>
        </div>
      </div>

      <div style="margin-bottom: 8px; padding: 6px; background: var(--surface-2, rgba(0,0,0,0.22)); border-radius: 4px; border: 1px solid var(--b-border-dark);">
        <div style="display: flex; align-items: center; justify-content: space-between; margin-bottom: 4px;">
          <label for="mat-file-normal" style="font-size: 11px; font-weight: 500; color: var(--b-text-primary);">Normal Map</label>
          <button id="btn-mat-remove-normal" type="button" aria-label="Remove Normal Map texture" style="padding: 1px 6px; font-size: 10px; background: rgba(220,38,38,0.16); color: var(--status-danger, #f87171); border: 1px solid rgba(220,38,38,0.4); border-radius: 3px; cursor: pointer; display: ${mat.normalMap && (!mat.userData || !mat.userData.proceduralMap) ? 'inline-block' : 'none'};">Remove</button>
        </div>
        <div style="display: flex; align-items: center; gap: 8px;">
          <div id="mat-normal-thumb" style="width: 34px; height: 34px; border: 1px solid var(--b-border-dark); border-radius: 3px; background: var(--surface-1, #111); overflow: hidden; display: flex; align-items: center; justify-content: center; flex-shrink: 0;">
            ${mat.normalMap?.image && mat.normalMap.image.src && (!mat.userData || !mat.userData.proceduralMap) ? `<img src="${mat.normalMap.image.src}" style="width: 100%; height: 100%; object-fit: cover;" alt="Normal Map preview" />` : `<span style="font-size: 8px; color: var(--b-text-muted);">Empty</span>`}
          </div>
          <input type="file" id="mat-file-normal" aria-label="Upload Normal Map Texture" accept="image/*" style="font-size: 10px; color: var(--b-text-secondary); flex: 1; min-width: 0;" />
        </div>
        <div class="prop-row" style="margin-top: 4px; margin-bottom: 0;">
          <label class="prop-label" for="mat-user-normal-scale" style="font-size: 10px;">Strength</label>
          <div class="prop-slider-wrap">
            <input type="range" class="prop-slider" id="mat-user-normal-scale" aria-label="Normal Map Strength" min="0" max="3" step="0.05" value="${(mat.normalScale?.x !== undefined ? mat.normalScale.x : 1.0)}" />
            <span class="prop-slider-val" id="mat-user-normal-val">${(mat.normalScale?.x !== undefined ? mat.normalScale.x : 1.0).toFixed(2)}</span>
          </div>
        </div>
      </div>

      <div style="margin-bottom: 8px; padding: 6px; background: var(--surface-2, rgba(0,0,0,0.22)); border-radius: 4px; border: 1px solid var(--b-border-dark);">
        <div style="display: flex; align-items: center; justify-content: space-between; margin-bottom: 4px;">
          <label for="mat-file-rough" style="font-size: 11px; font-weight: 500; color: var(--b-text-primary);">Roughness Map</label>
          <button id="btn-mat-remove-rough" type="button" aria-label="Remove Roughness Map texture" style="padding: 1px 6px; font-size: 10px; background: rgba(220,38,38,0.16); color: var(--status-danger, #f87171); border: 1px solid rgba(220,38,38,0.4); border-radius: 3px; cursor: pointer; display: ${mat.roughnessMap && (!mat.userData || !mat.userData.proceduralMap) ? 'inline-block' : 'none'};">Remove</button>
        </div>
        <div style="display: flex; align-items: center; gap: 8px;">
          <div id="mat-rough-thumb" style="width: 34px; height: 34px; border: 1px solid var(--b-border-dark); border-radius: 3px; background: var(--surface-1, #111); overflow: hidden; display: flex; align-items: center; justify-content: center; flex-shrink: 0;">
            ${mat.roughnessMap?.image && mat.roughnessMap.image.src && (!mat.userData || !mat.userData.proceduralMap) ? `<img src="${mat.roughnessMap.image.src}" style="width: 100%; height: 100%; object-fit: cover;" alt="Roughness Map preview" />` : `<span style="font-size: 8px; color: var(--b-text-muted);">Empty</span>`}
          </div>
          <input type="file" id="mat-file-rough" aria-label="Upload Roughness Map Texture" accept="image/*" style="font-size: 10px; color: var(--b-text-secondary); flex: 1; min-width: 0;" />
        </div>
      </div>

      <div class="prop-row" style="margin-top: 6px;">
        <label class="prop-label" for="mat-tile-u">Tiling (Repeat U/V)</label>
        <div style="flex: 1; display: flex; gap: 6px;">
          <input type="number" id="mat-tile-u" aria-label="Texture Repeat U" min="0.1" max="50" step="0.5" value="${initTileU}" style="width: 50%; background: var(--b-bg-input); color: var(--b-text-primary); border: 1px solid var(--b-border-dark); padding: 2px 4px; font-size: 11px; border-radius: 3px;" title="Repeat U" />
          <input type="number" id="mat-tile-v" aria-label="Texture Repeat V" min="0.1" max="50" step="0.5" value="${initTileV}" style="width: 50%; background: var(--b-bg-input); color: var(--b-text-primary); border: 1px solid var(--b-border-dark); padding: 2px 4px; font-size: 11px; border-radius: 3px;" title="Repeat V" />
        </div>
      </div>

      <div class="prop-row" style="margin-top: 6px;">
        <label class="prop-label" for="mat-offset-u">Offset U/V</label>
        <div style="flex: 1; display: flex; gap: 6px;">
          <input type="number" id="mat-offset-u" aria-label="Texture Offset U" step="0.05" value="${initOffU}" style="width: 50%; background: var(--b-bg-input); color: var(--b-text-primary); border: 1px solid var(--b-border-dark); padding: 2px 4px; font-size: 11px; border-radius: 3px;" title="Offset U" />
          <input type="number" id="mat-offset-v" aria-label="Texture Offset V" step="0.05" value="${initOffV}" style="width: 50%; background: var(--b-bg-input); color: var(--b-text-primary); border: 1px solid var(--b-border-dark); padding: 2px 4px; font-size: 11px; border-radius: 3px;" title="Offset V" />
        </div>
      </div>

      <div class="prop-row" style="margin-top: 6px;">
        <label class="prop-label" for="mat-tex-rot">Rotation</label>
        <div class="prop-slider-wrap">
          <input type="range" class="prop-slider" id="mat-tex-rot" aria-label="Texture UV Rotation" min="-180" max="180" step="1" value="${initRotDeg}" />
          <span class="prop-slider-val" id="mat-tex-rot-val">${initRotDeg}°</span>
        </div>
      </div>
      <div id="mat-tex-rot-warning" role="status" style="display:${mat.normalMap ? 'block' : 'none'};font-size:10px;color:var(--status-warn, #fbbf24);margin:2px 0 4px 2px;">⚠️ Normal map rotation stays locked at 0° to preserve tangent-space lighting.</div>
    </div>

    <div style="margin-top: 14px; padding-top: 10px; border-top: 1px solid var(--b-border-dark);">
      <div style="font-size: 11px; font-weight: 600; color: var(--b-accent-blue); margin-bottom: 8px; display: flex; align-items: center; justify-content: space-between;">
        <span style="display: flex; align-items: center; gap: 5px;">
          <svg viewBox="0 0 16 16" width="14" height="14" fill="currentColor"><path d="M1 2.5A1.5 1.5 0 0 1 2.5 1h11A1.5 1.5 0 0 1 15 2.5v11a1.5 1.5 0 0 1-1.5 1.5h-11A1.5 1.5 0 0 1 1 13.5v-11zM2.5 2a.5.5 0 0 0-.5.5v11a.5.5 0 0 0 .5.5h11a.5.5 0 0 0 .5-.5v-11a.5.5 0 0 0-.5-.5h-11zM8 4a.5.5 0 0 1 .5.5v3h3a.5.5 0 0 1 0 1h-3v3a.5.5 0 0 1-1 0v-3h-3a.5.5 0 0 1 0-1h3v-3A.5.5 0 0 1 8 4z"/></svg>
          Procedural Textures &amp; Normal Map
        </span>
        <button type="button" id="btn-mat-reroll" style="padding: 2px 7px; font-size: 10px; background: var(--b-bg-input); color: var(--b-text-secondary); border: 1px solid var(--b-border-dark); border-radius: 3px; cursor: pointer;" title="Randomize texture seed">🔄 Re-roll</button>
      </div>

      <div class="prop-row">
        <label class="prop-label" for="mat-proc-preset">Pattern</label>
        <select id="mat-proc-preset" aria-label="Procedural Pattern" style="flex: 1; background: var(--b-bg-input); color: var(--b-text-primary); border: 1px solid var(--b-border-dark); padding: 4px; border-radius: 3px; font-size: 11px;">
          <option value="none">None (Smooth PBR)</option>
          <optgroup label="Surface &amp; Mechanical">
            <option value="brushed">⚙️ Brushed Metal (Titanium / Scratches)</option>
            <option value="noise">🌫️ Perlin Noise (Grunge / Micro-Roughness)</option>
            <option value="voronoi">🧬 Voronoi Cellular (Leather / Scales)</option>
            <option value="carbon">🏁 Carbon Fiber (2x2 Twill Weave)</option>
            <option value="marble">🏛️ White Marble Veins</option>
            <option value="wood">🪵 Wood Grain Rings</option>
          </optgroup>
          <optgroup label="Architectural PBR (Worker 1K · True Roughness)">
            <option value="ashlar_stone">🧱 Ashlar Cut Stone</option>
            <option value="weathered_concrete">🏛️ Weathered Cast Concrete</option>
            <option value="stucco_plaster">🎨 Stucco Lime Plaster</option>
            <option value="roof_slates">🏠 Beveled Roof Slates</option>
            <option value="clay_roof_tiles">🏺 Clay Barrel Roof Tiles</option>
            <option value="wood_grain">🪵 Architectural Hardwood Planks</option>
            <option value="checkered_marble">♟️ Checkered Veined Marble</option>
            <option value="stained_mosaic">🌈 Leaded Stained Glass Mosaic</option>
            <option value="mullioned_glass">🪟 Mullioned Window Glass</option>
          </optgroup>
        </select>
      </div>
      <div style="font-size: 10px; color: var(--b-text-muted); margin: 3px 0 2px; display: flex; gap: 6px;">
        <span style="padding: 1px 5px; border-radius: 3px; background: rgba(74,144,226,0.14); color: var(--b-accent-blue);">Albedo: sRGB</span>
        <span style="padding: 1px 5px; border-radius: 3px; background: rgba(80,200,120,0.14); color: var(--status-ok, #6bd690);">Normal/Rough: Linear PNG</span>
      </div>

      <div id="mat-proc-options-wrap" style="display: none; margin-top: 8px;">
        <div class="prop-row">
          <span class="prop-label">Apply Slots</span>
          <div style="flex: 1; display: flex; gap: 8px; font-size: 11px; color: var(--b-text-secondary);">
            <label for="mat-slot-normal" style="display: flex; align-items: center; gap: 4px; cursor: pointer;" title="Apply as 3D Tangent Normal Map">
              <input type="checkbox" id="mat-slot-normal" aria-label="Apply Procedural Normal Map" checked> Normal
            </label>
            <label for="mat-slot-diffuse" style="display: flex; align-items: center; gap: 4px; cursor: pointer;" title="Apply as Base Albedo Color Texture">
              <input type="checkbox" id="mat-slot-diffuse" aria-label="Apply Procedural Diffuse Map"> Diffuse
            </label>
            <label for="mat-slot-roughness" style="display: flex; align-items: center; gap: 4px; cursor: pointer;" title="Apply as Roughness Variation Map">
              <input type="checkbox" id="mat-slot-roughness" aria-label="Apply Procedural Roughness Map"> Rough
            </label>
          </div>
        </div>

        <div class="prop-row" id="row-bump-scale">
          <label class="prop-label" for="mat-bump-intensity">Normal Scale</label>
          <div class="prop-slider-wrap">
            <input type="range" class="prop-slider" id="mat-bump-intensity" aria-label="Procedural Normal Scale" min="0.1" max="4.0" step="0.1" value="1.0" />
            <span class="prop-slider-val" id="mat-bump-val">1.00</span>
          </div>
        </div>

        <div class="prop-row">
          <label class="prop-label" for="mat-uv-repeat">UV Repeat</label>
          <div class="prop-slider-wrap">
            <input type="range" class="prop-slider" id="mat-uv-repeat" aria-label="Procedural UV Repeat" min="1" max="24" step="1" value="4" />
            <span class="prop-slider-val" id="mat-uv-repeat-val">4x</span>
          </div>
        </div>

        <div class="prop-row" style="margin-top: 6px; align-items: center;">
          <span class="prop-label">Preview</span>
          <div style="flex: 1; display: flex; align-items: center; gap: 8px;">
            <canvas id="mat-proc-swatch" width="44" height="44" style="width: 44px; height: 44px; border: 1px solid var(--b-border-dark); border-radius: 4px; background: var(--surface-1, #111); flex-shrink: 0;"></canvas>
            <div id="mat-proc-desc" style="font-size: 10px; color: var(--b-text-muted); line-height: 1.3;">Tangent Normal Map from Sobel filter</div>
          </div>
        </div>
      </div>
    </div>
  `;
}

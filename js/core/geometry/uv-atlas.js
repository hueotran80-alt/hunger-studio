import { editableMaterial } from '../editable-material.js';
import { variantMaterials } from '../material-variants.js';

// Inactive glTF variants share the same TANGENT attribute as the default.
export function tangentMaterials(mesh) {
  if (!mesh?.isMesh) return [];
  return [editableMaterial(mesh), variantMaterials(mesh)].flat();
}

// The editor changes UV0. A checker is a visual aid, not a replacement
// for the real image dimensions. Respect the selected material slot's map.
const slots = { diffuse:'map', normal:'normalMap', alpha:'alphaMap', roughness:'roughnessMap',
  metalness:'metalnessMap', bump:'bumpMap', ao:'aoMap' };

// The paint stack currently edits material 0. A displayed map on another
// material, UV1 or a generated grid must never redirect a dab to base color.
export function uvPaintSlot(mesh, slot = 'diffuse') {
  const key = slots[slot];
  if (!key || slot === 'alpha') return null;
  const materials = [mesh?.material].flat();
  if (materials[0]?.[key]?.channel > 0 ||
      (!materials[0]?.[key] && materials.slice(1).some(m => m?.[key]))) return null;
  return slot === 'diffuse' ? 'baseColor' : slot;
}

export function uvAtlas(mesh, slot = 'diffuse', channel = 0) {
  const material = mesh && editableMaterial(mesh);
  const materials = Array.isArray(material) ? material : [material];
  const prior = mesh?.userData?._savedPreCheckerMaps;
  const selected = slots[slot];
  for (const key of new Set([selected, ...Object.values(slots)])) {
    if (!key) continue;
    for (const [i,mat] of materials.entries()) {
      const texture = key === 'map' && prior?.[i] !== undefined ? prior[i] : mat?.[key];
      if (!texture || (texture.channel ?? 0) !== channel) continue;
      const image = texture.image;
      const w = image?.naturalWidth || image?.videoWidth || image?.width;
      const h = image?.naturalHeight || image?.videoHeight || image?.height;
      if (Number.isFinite(w) && Number.isFinite(h) && w>0 && h>0) {
        return { width:w, height:h, aspect:w/h, texture, show:key === selected };
      }
    }
  }
  return { aspect:1, show:false };
}

export function atlasMetric(mesh, slot, channel) {
  const { aspect, texture } = uvAtlas(mesh, slot, channel);
  return { aspect, vDown: texture?.flipY === false };
}

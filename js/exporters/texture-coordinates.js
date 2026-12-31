import * as THREE from 'three';
import { uvMatrix, requireSharedSampling } from '../core/texture-sampling.js';
import { copyVariants } from '../core/material-variants.js';

// The editable Three matrix is T*S*R. glTF KHR_texture_transform and USD
// UsdTransform2d scale before rotating. Neither can directly encode shear.
function needsCoordinates(t, matrix, usd) {
  const { x, y } = t.repeat;
  const c = Math.cos(t.rotation), s = Math.sin(t.rotation);
  if (usd && (t.rotation || t.center.x || t.center.y)) return true;
  if (t.matrixAutoUpdate) return s !== 0 && x !== y;
  const expected = new THREE.Matrix3().set(x*c, y*s, t.offset.x, -x*s, y*c, t.offset.y, 0,0,1);
  return !matrix.equals(expected) || t.center.x !== 0 || t.center.y !== 0;
}

function separateUV(geometry, channel, matrix) {
  const attribute = geometry.getAttribute(channel ? 'uv'+channel : 'uv');
  if (!attribute) throw new Error('Missing texture coordinates for UV' + channel);
  const data = new THREE.BufferAttribute(new Float32Array(attribute.count * 2), 2);
  const p = new THREE.Vector2();
  for (let i=0; i<attribute.count; i++) {
    p.fromBufferAttribute(attribute, i).applyMatrix3(matrix);
    if (!Number.isFinite(p.x) || !Number.isFinite(p.y)) throw new Error('Invalid texture coordinates.');
    data.setXY(i, p.x, p.y);
  }
  return data;
}

// Work on detached export nodes only. Preserve UV0/UV1 and other consumers
// of the same channel. A second export of the result requires no more sets.
export function prepareExchangeUVs(root, { usd = false, onlyVisible = true } = {}) {
  root[onlyVisible ? 'traverseVisible' : 'traverse'](mesh => {
    if (!mesh.isMesh) return;
    const used = new Map();
    const copies = new Map();
    const original = mesh.geometry;
    function adjust(mat) {
      if (!mat?.isMaterial) return mat;
      let output = mat;
      for (const key of Object.keys(mat)) {
        const tex = mat[key];
        if (!tex?.isTexture || tex.mapping !== THREE.UVMapping) continue;
        if (tex.matrixAutoUpdate && !tex.rotation && !(usd && (tex.center.x || tex.center.y))) continue;
        const matrix = uvMatrix(tex);
        if (!needsCoordinates(tex, matrix, usd)) continue;
        const id = tex.channel + ':' + matrix.elements.join(',');
        if (!used.has(id)) {
          const slot = [1,2,3].find(n => !mesh.geometry.hasAttribute('uv'+n));
          if (!slot) throw new Error((mesh.name || 'Mesh') + ': no free UV set for ' + key + '. Bake the texture first.');
          const attribute = separateUV(original, tex.channel, matrix);
          if (mesh.geometry === original) mesh.geometry = new THREE.BufferGeometry().copy(original);
          mesh.geometry.setAttribute('uv'+slot, attribute);
          used.set(id, slot);
        }
        if (!copies.has(tex)) {
          const copy = tex.clone();
          copy.channel = used.get(id);
          copy.offset.set(0,0);
          copy.center.set(0,0);
          copy.repeat.set(1,1);
          copy.rotation = 0;
          copy.matrix.identity();
          copy.matrixAutoUpdate = true;
          copies.set(tex, copy);
        }
        if (output === mat) output = mat.clone();
        output[key] = copies.get(tex);
      }
      if (!usd && output.roughnessMap && output.metalnessMap) {
        const { roughnessMap: r, metalnessMap: m } = output;
        requireSharedSampling(r, m, 'roughness and metalness');
        // KHR_texture_transform creates separate texture objects for one
        // already-packed image. Recombining it would destroy its red channel.
        if (r !== m && r.image && r.image === m.image && r.colorSpace === m.colorSpace) {
          // This material already belongs to the detached snapshot. Retain
          // its shared identity across all occurrences of the same mesh.
          output.metalnessMap = r;
        }
      }
      return output;
    }
    mesh.material = Array.isArray(mesh.material) ? mesh.material.map(adjust) : adjust(mesh.material);
    if (!usd) copyVariants(mesh, mesh, adjust);
  });
}

// glTF core defines mag/min/wrap only. The optional hint belongs to the
// sampler, not KHR_materials_anisotropy (which changes the material BRDF).
export function samplerHints(writer) {
  return {
    writeTexture(tex, def) {
      if (!Number.isFinite(tex.anisotropy) || tex.anisotropy <= 1) return;
      const sampler = writer.json.samplers[def.sampler];
      (sampler.extras ??= {}).studioAnisotropy = Math.min(16, Math.round(tex.anisotropy));
    },
  };
}

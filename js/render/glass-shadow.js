import { Vector4 } from 'three';
import { uniform } from 'three/tsl';

const filters = new WeakMap();

// A raster shadow stores one surface per ray. Approximate thin glazing at
// normal incidence: two air/glass interfaces, dielectric fraction and the
// same linear base tint used for transmission. No change to the material's
// visible BSDF, geometry, saved optical thickness or authored shadow nodes.
export function syncGlassShadow(material, solid = false) {
  if (!material?.isMeshPhysicalMaterial || material.isNodeMaterial) return;
  let filter = filters.get(material);
  if (material.castShadowNode && material.castShadowNode !== filter) return;
  if (!(material.transmission > 0) || material.thickness > 0 ||
      material.transmissionMap || material.metalnessMap || material.map) {
    if (filter && material.castShadowNode === filter) {
      delete material.castShadowNode;
      material.needsUpdate = true;
    }
    return;
  }
  if (!filter) {
    filter = uniform(new Vector4());
    filters.set(material, filter);
  }
  const ior = Math.max(1, material.ior);
  const f0 = ((ior - 1) / (ior + 1)) ** 2;
  const weight = (1 - f0) ** 2 * material.transmission * (1 - material.metalness);
  const c = material.color;
  // A closed panel has two filters on the straight light path. Account
  // for the far boundary even though the shadow cube stores only one hit.
  // The visible refracted path uses the artist's full-slab tint instead.
  const channel = x => x * weight * (solid ? x * (1 - material.metalness) : 1);
  filter.value.set(channel(c.r), channel(c.g), channel(c.b), 1);
  if (material.castShadowNode !== filter) {
    material.castShadowNode = filter;
    material.needsUpdate = true;
  }
}

export function customShadow(material) {
  return material.castShadowNode && material.castShadowNode !== filters.get(material);
}

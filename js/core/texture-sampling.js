import * as THREE from 'three';

const sampling = ['channel', 'mapping', 'wrapS', 'wrapT', 'flipY', 'magFilter', 'minFilter', 'anisotropy'];

// Changes to pixels must not also change where/how the surface samples them.
export function copySampling(dst, src) {
  for (const key of [...sampling, 'rotation', 'matrixAutoUpdate']) dst[key] = src[key];
  for (const key of ['offset', 'repeat', 'center', 'matrix']) dst[key].copy(src[key]);
  if (dst.matrixAutoUpdate) dst.updateMatrix();
}

export function uvMatrix(texture) {
  if (!texture.matrixAutoUpdate) return texture.matrix;
  const { offset, repeat, rotation, center } = texture;
  return new THREE.Matrix3().setUvTransform(
    offset.x, offset.y, repeat.x, repeat.y, rotation, center.x, center.y,
  );
}

// Old project uploads used Three's default bottom-left upload regardless of
// the model. Only infer a correction for the NEXT replacement, from at least
// two independent imported images on the exact same UV set and transform.
export function shouldAlignBaseUpload(mat) {
  const base = mat.map;
  if (!base?.flipY || base.userData?.studioExplicitFlipY || base.userData?.mimeType) return false;
  const references = new Set();
  const transform = uvMatrix(base);
  for (const other of [mat.normalMap, mat.roughnessMap, mat.metalnessMap, mat.aoMap, mat.alphaMap]) {
    if (!other?.isTexture || other.channel !== base.channel || other.mapping !== base.mapping ||
        !transform.equals(uvMatrix(other))) continue;
    if (other.flipY) return false;
    if (other.userData?.mimeType && other.image && other.image !== base.image) references.add(other.image);
  }
  return references.size >= 2;
}

export function requireSharedSampling(a, b, label) {
  if (a && b && a !== b &&
      (sampling.some(key => a[key] !== b[key]) || !uvMatrix(a).equals(uvMatrix(b)))) {
    throw new Error('glTF requires one set of texture coordinates and sampler settings for ' + label +
      '. Match the UVs and sampler or bake the maps first.');
  }
}

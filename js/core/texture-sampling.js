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

export function requireSharedSampling(a, b, label) {
  if (a && b && a !== b &&
      (sampling.some(key => a[key] !== b[key]) || !uvMatrix(a).equals(uvMatrix(b)))) {
    throw new Error('glTF requires one set of texture coordinates and sampler settings for ' + label +
      '. Match the UVs and sampler or bake the maps first.');
  }
}

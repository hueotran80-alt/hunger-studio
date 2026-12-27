// Imported by data-blocks in the geometry worker. Keep this independent of Three and the DOM.
// The preview is borrowed from the style cache. A direct replacement of
// node.material by another editor, however, supersedes an older backup.
export function editableMaterial(node) {
  return node.material?.isMeshMatcapMaterial && node.userData?.__originalMaterial
    ? node.userData.__originalMaterial : node.material;
}

export function setEditableMaterial(node, material) {
  if (node.userData?.__originalMaterial) {
    node.userData.__originalMaterial = material;
    if (node.material?.isMeshMatcapMaterial) return;
  }
  node.material = material;
}

// Older projects retained the placeholder flag after Quick PBR, paint or
// shader edits. Only pristine neutral clay belongs in the unassigned UI.
export function isUnassignedClay(mat) {
  if (!mat) return true;
  if (!mat.userData?.isDefaultClay) return false;
  return mat.color?.getHex?.() === 0xd2d5da && mat.roughness === 0.65 && mat.metalness === 0 &&
    !mat.vertexColors && !mat.userData.shaderGraphJson &&
    !Object.values(mat).some(value => value?.isTexture && value !== mat.envMap);
}

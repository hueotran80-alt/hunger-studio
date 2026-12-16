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

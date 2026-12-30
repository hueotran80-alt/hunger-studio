// Helpers have a different lifetime from authored objects. "Include hidden"
// controls the latter only, even when the helper is a group of plain meshes.
export function isEditorNode(node) {
  const data = node.userData;
  return !!(node.isTransformControls || node.isGridHelper || node.isCameraHelper ||
    node.isPointLightHelper || node.isDirectionalLightHelper || node.isSpotLightHelper ||
    data?.isHelper || data?.isLightHelper || data?.isSystemHelper ||
    (data?.isSystemObject && !(node.isGroup && node.name === 'Scene_Collection')));
}

export function inEditorBranch(node) {
  for (let n = node; n; n = n.parent) if (isEditorNode(n)) return true;
  return false;
}

// A skinned mesh can be visible while its armature is hidden. Keep only the
// transforms on required joint paths, never an unrelated mesh on that branch.
export function rigExportScope(root, { onlyVisible = true } = {}) {
  const content = new Set(), transforms = new Set();
  function visit(node) {
    if (isEditorNode(node) || (onlyVisible && !node.visible)) return;
    content.add(node);
    for (const child of node.children) visit(child);
  }
  visit(root);
  for (const mesh of content) {
    if (!mesh.isSkinnedMesh || !mesh.skeleton) continue;
    for (const joint of mesh.skeleton.bones) {
      let n = joint;
      while (!content.has(n) && !transforms.has(n)) {
        if (!n || isEditorNode(n)) throw new Error('Select the full rig including its skeleton.');
        transforms.add(n);
        n = n.parent;
      }
    }
  }
  return { content, transforms };
}

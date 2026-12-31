import { Matrix3, Matrix4, Vector3, DetachedBindMode } from 'three';

// glTF binds a skin in the space of its inverse bind matrices, often with
// B = identity even when the mesh is parented to a scaled armature. Some
// FBX readers take the bind frame F from the model hierarchy, others use
// the cluster. Use F in both and change only the exported control points:
//   inverse(link) * F * (inverse(F) * B * p) = inverse(link) * B * p.
// This retains local transforms for children and for animated parents.
export function alignFbxSkin(mesh, root, payload, unit) {
  if (!mesh.isSkinnedMesh || !mesh.skeleton) return null;
  const frame = new Matrix4(), local = new Matrix4();
  for (let n = mesh; n; n = n.parent) {
    if (n.isBone || n.isMesh || !(n.isScene || n.isLight || n.isCamera || n.userData?.isSystemObject)) {
      frame.premultiply(local.compose(n.position, n.quaternion.clone().normalize(), n.scale));
    }
    if (n === root) break;
  }
  if (!frame.determinant() || !mesh.bindMatrix.determinant()) {
    throw new Error('Invalid FBX skin transform for ' + mesh.name);
  }
  const change = frame.clone().invert().multiply(mesh.bindMatrix);
  if (change.elements.every((v, i) => Math.abs(v - (i % 5 === 0 ? 1 : 0)) < 1e-12)) return frame;
  if (mesh.bindMode === DetachedBindMode) {
    throw new Error('FBX requires a detached skin to share the bind frame of its skeleton: ' + mesh.name);
  }
  // Position buffers already use the output length unit. Deltas have no
  // translation. Normals transform with the inverse transpose.
  for (let i = 12; i <= 14; ++i) change.elements[i] *= unit;
  const directions = new Matrix3().setFromMatrix4(change);
  const normals = new Matrix3().getNormalMatrix(change);
  const v = new Vector3();
  function apply(buffer, matrix, normalize = false) {
    for (let i = 0; i < buffer.length; i += 3) {
      v.fromArray(buffer, i);
      if (matrix.isMatrix4) v.applyMatrix4(matrix);
      else v.applyMatrix3(matrix);
      if (normalize) v.normalize();
      v.toArray(buffer, i);
    }
  }
  apply(payload.vertices, change);
  apply(payload.normals, normals, true);
  for (const shape of payload.shapes) {
    apply(shape.vertices, directions);
    apply(shape.normals, normals);
  }
  return frame;
}

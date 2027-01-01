import { Box3, Matrix4, Mesh, Vector3 } from 'three';

// Cache only rigid geometry, in the selected root's *unscaled* axes. Changing
// the root transform while scrubbing does not require another vertex scan.
const rigidBounds = new WeakMap();

function extend(bounds, object, matrix, force) {
  const g = object.geometry, p = g?.attributes?.position;
  if (!p) return;
  const index = g.index;
  const start = Math.max(0,g.drawRange.start);
  const end = Math.min(index?.count ?? p.count, start + g.drawRange.count);
  if (end <= start) return;
  const instanced = object.isInstancedMesh;
  const skinned = object.isSkinnedMesh && object.skeleton;
  const morph = g.morphAttributes.position?.length;
  // setMatrixAt changes the instance data immediately, prior to needsUpdate.
  const rigid = !skinned && !morph && !instanced;
  const dependencies = rigid && [p,p.array,p.data?.version ?? p.version,index,index?.array,index?.version,start,end];
  const cached = rigid && !force && rigidBounds.get(object);
  if (cached && cached.matrix.equals(matrix) && dependencies.every((v,i)=>cached.dependencies[i]===v)) {
    bounds.union(cached.box);
    return;
  }

  if (skinned) {
    object.updateWorldMatrix(true,false);
    object.updateMatrixWorld(true);
    for (const bone of object.skeleton.bones) bone?.updateWorldMatrix(true,false);
  }
  // Resolve referenced vertices only. An accessor may also contain vertices
  // for a different primitive, or edits outside the current draw range.
  const box = new Box3(), vertex = new Vector3();
  const perInstance = instanced && morph && object.morphTexture ? new Mesh(g,object.material) : null;
  const sampled = perInstance || object;
  const transform = new Matrix4();
  const visited = index && end-start > p.count ? new Uint8Array(p.count) : null;
  for (let k=0; k<(instanced ? object.count : 1); k++) {
    if (instanced) {
      object.getMatrixAt(k,transform);
      transform.premultiply(matrix);
      if (perInstance) object.getMorphAt(k,perInstance);
      if (k) visited?.fill(0);
    } else transform.copy(matrix);
    for (let j=start; j<end; j++) {
      const i = index ? index.getX(j) : j;
      if (visited) {
        if (visited[i]) continue;
        visited[i] = 1;
      }
      if ((skinned || morph) && sampled.getVertexPosition) sampled.getVertexPosition(i,vertex);
      else vertex.fromBufferAttribute(p,i);
      box.expandByPoint(vertex.applyMatrix4(transform));
    }
  }
  if (rigid) rigidBounds.set(object,{box,matrix,dependencies});
  bounds.union(box);
}

// An ancestor's scale and the selected object's own rotation and translation
// are excluded. Its scale is applied separately, including mirrored axes.
export function localSize(root, force = false) {
  const bounds = new Box3();
  function visit(obj,matrix) {
    if (obj.userData?.isHelper || obj.userData?.isGizmo) return;
    extend(bounds,obj,matrix,force);
    for (const child of obj.children || []) {
      if (child.matrixAutoUpdate) child.updateMatrix();
      visit(child,new Matrix4().multiplyMatrices(matrix,child.matrix));
    }
  }
  if (root) visit(root,new Matrix4());
  return bounds.getSize(new Vector3());
}

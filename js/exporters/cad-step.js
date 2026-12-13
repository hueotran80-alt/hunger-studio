import * as THREE from 'three';

// OCCT creates a box from its minimum corner and cylinders along +Z.
// Express these offsets in mesh space, then apply the complete parent chain.
export function stepPayload(mesh, {unit, schema} = {}) {
  const g = mesh?.geometry;
  const p = g?.parameters ?? {};
  const local = new THREE.Matrix4();
  const payload = { unit, schema };
  const positive = x => Number.isFinite(x) && x > 0;
  const full = (a, span) => Math.abs(a - span) < 1e-8;
  if (g?.userData?.occtBrep) {
    payload.brep = g.userData.occtBrep;
  } else if (g?.type === 'BoxGeometry' && [p.width,p.height,p.depth].every(positive)) {
    payload.primitive = 'box';
    payload.params = {width:p.width, height:p.height, depth:p.depth};
    local.makeTranslation(-p.width/2,-p.height/2,-p.depth/2);
  } else if (['CylinderGeometry','ConeGeometry'].includes(g?.type)) {
    const top = p.radiusTop ?? 0;
    const bottom = p.radiusBottom ?? p.radius;
    if (p.openEnded || !full(p.thetaLength, 2*Math.PI) || !positive(p.height) ||
        !(top >= 0 && bottom >= 0 && positive(top+bottom))) {
      throw new Error('STEP needs a closed cylinder or cone with valid dimensions');
    }
    payload.primitive = top === bottom ? 'cylinder' : 'cone';
    payload.params = {radius:top, radiusTop:top, radiusBottom:bottom, height:p.height};
    local.makeRotationX(-Math.PI/2).setPosition(0,-p.height/2,0);
  } else if (g?.type === 'SphereGeometry' && positive(p.radius) &&
             full(p.phiLength, 2*Math.PI) && full(p.thetaLength, Math.PI) && p.thetaStart === 0) {
    payload.primitive = 'sphere';
    payload.params = {radius:p.radius};
  } else {
    throw new Error('STEP export needs a B-Rep or a complete box, cylinder, cone or sphere.');
  }
  mesh.updateWorldMatrix(true,false);
  const matrix = mesh.matrixWorld.clone().multiply(local);
  if (!matrix.elements.every(Number.isFinite) || Math.abs(matrix.determinant()) < 1e-15) {
    throw new Error('Cannot export a singular or invalid transform to STEP.');
  }
  // gp_Trsf preserves analytic surfaces for rigid transforms and uniform scales.
  // Use gp_GTrsf only when the linear component includes anisotropy or shear.
  const [a,b,c] = [0,1,2].map(i => new THREE.Vector3().setFromMatrixColumn(matrix,i));
  const tol = 1e-10 * a.lengthSq();
  payload.affine = [a.dot(b),a.dot(c),b.dot(c),a.lengthSq()-b.lengthSq(),a.lengthSq()-c.lengthSq()]
    .some(v => Math.abs(v) > tol);
  payload.matrix = matrix.transpose().toArray().slice(0,12);
  return payload;
}

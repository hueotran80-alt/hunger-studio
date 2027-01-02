import * as THREE from 'three';
import { isEditorNode } from './export-scope.js';
import { cadSourceOf, cadTransform } from '../core/cad-source.js';
import { linearToSrgb } from '../core/pbr-calibrator.js';

// OCCT creates a box from its minimum corner and cylinders along +Z.
// Express these offsets in mesh space, then apply the complete parent chain.
function solidPayload(mesh, world) {
  const g = mesh?.geometry;
  const source = cadSourceOf(g);
  if (!source || mesh.isSkinnedMesh || mesh.morphTargetInfluences?.some(Boolean)) {
    throw new Error((mesh.name || 'Mesh') + ': STEP needs an unmodified B-Rep or a complete primitive. Export the edited mesh as GLB or 3MF.');
  }
  const p = source.parameters ?? {};
  const local = new THREE.Matrix4();
  const payload = {};
  const positive = x => Number.isFinite(x) && x > 0;
  const full = (a, span) => Math.abs(a - span) < 1e-8;
  if (g?.userData?.occtBrep) {
    payload.brep = g.userData.occtBrep;
  } else if (source.type === 'BoxGeometry' && [p.width,p.height,p.depth].every(positive)) {
    payload.primitive = 'box';
    payload.params = {width:p.width, height:p.height, depth:p.depth};
    local.makeTranslation(-p.width/2,-p.height/2,-p.depth/2);
  } else if (['CylinderGeometry','ConeGeometry'].includes(source.type)) {
    const top = p.radiusTop ?? 0;
    const bottom = p.radiusBottom ?? p.radius;
    if (p.openEnded || !full(p.thetaLength, 2*Math.PI) || !positive(p.height) ||
        !(top >= 0 && bottom >= 0 && positive(top+bottom))) {
      throw new Error('STEP needs a closed cylinder or cone with valid dimensions');
    }
    payload.primitive = top === bottom ? 'cylinder' : 'cone';
    payload.params = {radius:top, radiusTop:top, radiusBottom:bottom, height:p.height};
    local.makeRotationX(-Math.PI/2).setPosition(0,-p.height/2,0);
  } else if (source.type === 'SphereGeometry' && positive(p.radius) &&
             full(p.phiLength, 2*Math.PI) && full(p.thetaLength, Math.PI) && p.thetaStart === 0) {
    payload.primitive = 'sphere';
    payload.params = {radius:p.radius};
  } else {
    throw new Error('STEP export needs a B-Rep or a complete box, cylinder, cone or sphere.');
  }
  if (source.matrix) world.multiply(new THREE.Matrix4().fromArray(source.matrix));
  return { ...payload, ...cadTransform(world.multiply(local)) };
}

function colorOf(mesh) {
  const material = Array.isArray(mesh.material) ? mesh.material[0] : mesh.material;
  // The XCAF bridge expects sRGB components for STEP COLOUR_RGB.
  // Three's working-space components are linear.
  return material?.color?.toArray().map(v => Math.min(1, linearToSrgb(v)));
}

// STEP placements are rigid. Bake just the remaining scale/shear and
// primitive offset into each prototype, keeping placements as references.
function splitPlacement(matrix) {
  const position = new THREE.Vector3(), q = new THREE.Quaternion(), scale = new THREE.Vector3();
  matrix.decompose(position, q, scale);
  const placement = new THREE.Matrix4().makeRotationFromQuaternion(q.normalize()).setPosition(position);
  const local = placement.clone().invert().multiply(matrix);
  local.setPosition(0,0,0);
  // Cancel roundoff in R^-1 R, so repeated placements of a prototype
  // do not turn into independent B-Reps just because they are rotated.
  for (const i of [0,1,2,4,5,6,8,9,10]) {
    const unit = i%5 === 0 ? 1 : 0;
    if (Math.abs(local.elements[i]-unit) < 16*Number.EPSILON) local.elements[i]=unit;
  }
  const row = placement.transpose().toArray().slice(0,12);
  for (const i of [3,7,11]) row[i] *= 1000;
  return { matrix:row, local };
}

export function stepPayload(root, {unit, schema, applyWorldTransform = true} = {}) {
  if (!root?.isObject3D) throw new Error('Select a solid or assembly to export to STEP.');
  root.updateWorldMatrix(true,true);
  const prototypes = [], keys = new Map();
  const identity = new THREE.Matrix4();
  const label = node => node.name || (node.isMesh ? 'Solid' : 'Assembly');
  function part(mesh, world, name) {
    const { matrix, local } = splitPlacement(world);
    const color = colorOf(mesh);
    const key = JSON.stringify([mesh.geometry.uuid, color, local.elements.map(x => +x.toPrecision(14))]);
    if (!keys.has(key)) {
      keys.set(key,prototypes.length);
      prototypes.push({ name:mesh.geometry.userData?.cadSource?.name || label(mesh), color, ...solidPayload(mesh,local) });
    }
    return { name, matrix, prototype:keys.get(key) };
  }
  function visit(node, parent) {
    if (isEditorNode(node)) return null;
    const world = node === root ? (applyWorldTransform ? node.matrixWorld : identity) : parent.clone().multiply(node.matrix);
    // Every subassembly has a local frame of its own. Only the non-rigid
    // remainder needs to travel down the tree to the part geometry.
    const { matrix, local } = splitPlacement(world);
    const children = [];
    for (const child of node.children) {
      const entry = visit(child, local);
      if (entry) children.push(entry);
    }
    if (node.isInstancedMesh) {
      const instance = new THREE.Matrix4();
      for (let i = 0; i < node.count; ++i) {
        node.getMatrixAt(i,instance);
        children.push(part(node, local.clone().multiply(instance), label(node)+'_'+(i+1)));
      }
    } else if (node.isMesh) {
      if (!children.length) return part(node,world,label(node));
      children.unshift(part(node,local,label(node)));
    }
    if (!children.length) return null;
    return { name:label(node), matrix, children };
  }
  const tree = visit(root,identity);
  if (!tree) throw new Error('No CAD solids in the selected assembly.');
  // A bare part has no enclosing occurrence to hold its location.
  if (!tree.children) Object.assign(prototypes[0], solidPayload(root, applyWorldTransform ? root.matrixWorld.clone() : identity.clone()));
  return { unit, schema, tree, prototypes };
}

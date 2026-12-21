/**
 * @file scene_intel_fixtures.mjs
 * @description Shared geometry and immutable-state snapshot fixtures for Track 4.7 Scene Intelligence probes.
 */
import * as THREE from 'three';

export function makeBox(name, w, h, d, [x = 0, y = 0, z = 0] = [], matOpts = {}) {
  const mesh = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), new THREE.MeshStandardMaterial(matOpts));
  mesh.name = name;
  mesh.position.set(x, y, z);
  return mesh;
}

export function makeHollowFrameRing(name, outer = 4, inner = 2, height = 0.2, y = 0.8) {
  const shape = new THREE.Shape();
  shape.moveTo(-outer / 2, -outer / 2);
  shape.lineTo(outer / 2, -outer / 2);
  shape.lineTo(outer / 2, outer / 2);
  shape.lineTo(-outer / 2, outer / 2);
  shape.closePath();
  const hole = new THREE.Path();
  hole.moveTo(-inner / 2, -inner / 2);
  hole.lineTo(inner / 2, -inner / 2);
  hole.lineTo(inner / 2, inner / 2);
  hole.lineTo(-inner / 2, inner / 2);
  hole.closePath();
  shape.holes.push(hole);
  const geom = new THREE.ExtrudeGeometry(shape, { depth: height, bevelEnabled: false });
  geom.rotateX(-Math.PI / 2);
  const mesh = new THREE.Mesh(geom, new THREE.MeshStandardMaterial());
  mesh.name = name;
  mesh.position.set(0, y, 0);
  return mesh;
}

export function makeHollowRoomMesh(name, w = 8, h = 4, d = 8) {
  // Single-sided inward-facing box shell (normal points inward toward room center).
  const geom = new THREE.BoxGeometry(w, h, d);
  const idx = geom.index;
  const arr = idx.array;
  for (let i = 0; i < arr.length; i += 3) {
    const tmp = arr[i + 1]; arr[i + 1] = arr[i + 2]; arr[i + 2] = tmp;
  }
  idx.needsUpdate = true;
  geom.computeVertexNormals();
  const mesh = new THREE.Mesh(geom, new THREE.MeshStandardMaterial({ side: THREE.BackSide }));
  mesh.name = name;
  mesh.position.set(0, h / 2, 0);
  return mesh;
}

export function snapshotNodeStates(scene) {
  const list = [];
  const stack = [scene];
  const seen = new Set();
  while (stack.length > 0) {
    const o = stack.pop();
    if (!o || seen.has(o)) continue;
    seen.add(o);
    list.push({
      uuid: o.uuid,
      userData: JSON.stringify(o.userData || {}),
      pos: [o.position.x, o.position.y, o.position.z],
      rot: [o.rotation.x, o.rotation.y, o.rotation.z],
      scl: [o.scale.x, o.scale.y, o.scale.z],
      mw: Array.from(o.matrixWorld?.elements || []),
      needs: Boolean(o.matrixWorldNeedsUpdate),
      bb: o.boundingBox ? [o.boundingBox.min.toArray(), o.boundingBox.max.toArray()] : null,
    });
    for (const c of (o.children || [])) stack.push(c);
  }
  return list;
}

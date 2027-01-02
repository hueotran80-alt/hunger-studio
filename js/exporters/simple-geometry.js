import { keepFbxSeams } from '../core/fbx-points.js';
import * as THREE from 'three';
import { faceTriangles } from '../core/geometry/face-triangles.js';
import { stlSourceScale } from './stl-geometry.js';

// FBX has separate control points and polygon corners. Recover the original
// sharing only when all corner attributes agree. Never weld by distance.
function restoreFbxIndex(geometry) {
  const points = geometry?.FBX_ControlPoints;
  if (!points) return;
  delete geometry.FBX_ControlPoints;
  const attrs = [...Object.values(geometry.attributes), ...Object.values(geometry.morphAttributes).flat()];
  if (geometry.index || !geometry.attributes.normal || !points.length ||
      attrs.some(a => a.isInterleavedBufferAttribute || a.count !== points.length)) return;
  const equal = (a,b) => {
    for (const {array,itemSize:n} of attrs) {
      for (let k=0; k<n; k++) if (array[a*n+k] !== array[b*n+k]) return false;
    }
    return true;
  };
  // Reuse the loader's temporary list for the final corner-to-row indices.
  const byPoint = new Map(), rows = new Uint32Array(points.length);
  let count = 0, labels = null;
  for (let i=0; i<points.length; i++) {
    let key = points[i], row = byPoint.get(key);
    const primary = row;
    if (row !== undefined && !equal(rows[row],i)) {
      if (!labels) {
        labels = new Uint32Array(points.length);
        for (let j=0; j<count; j++) labels[j] = j;
      }
      // Only seams need a second key. The common smooth case stays numeric.
      for (const {array,itemSize:n} of attrs) key += ':' + array.subarray(i*n,i*n+n).join(',');
      row = byPoint.get(key);
    }
    if (row === undefined) {
      row = count++;
      byPoint.set(key,row);
      rows[row] = i;
      if (labels) labels[row] = primary ?? row;
    }
    points[i] = row;
  }
  if (labels) keepFbxSeams(geometry,labels,count);
  if (count === points.length) return;
  for (const a of attrs) {
    const n = a.itemSize, data = new a.array.constructor(count*n);
    for (let i=0; i<count; i++) {
      for (let k=0; k<n; k++) data[i*n+k] = a.array[rows[i]*n+k];
    }
    a.array = data;
    a.count = count;
  }
  geometry.setIndex(points);
}

// FBXLoader exposes centimetres per unit but leaves distances in file units.
// Put the conversion outside animated transforms, including a collapsed root.
export function fbxInMetres(object, warn) {
  object.traverse(node => restoreFbxIndex(node.geometry));
  const cm = object.userData.unitScaleFactor;
  if (!(Number.isFinite(cm) && cm > 0)) {
    warn?.('Missing or invalid FBX units. Assuming metres.');
    return object;
  }
  if (cm === 100) return object;
  const root = new THREE.Group();
  root.scale.setScalar(cm / 100);
  root.add(object);
  root.animations = object.animations;
  object.animations = [];
  root.updateMatrixWorld(true);
  return root;
}

// PLY can have corner UVs and face colors, and can also contain just points.
// A loader may de-index the triangles, so neither the index nor normals tell
// us whether faces were present.
function plyCorners(positions,indices) {
  const vertices = Array.from(indices,i => new THREE.Vector3().fromArray(positions,3*i));
  return faceTriangles(vertices,vertices.map((_,i)=>i)).flat();
}

export async function readGeometryAsset(type,buffer,manager) {
  const loader = type === 'ply'
    ? new (await import('three/addons/loaders/PLYLoader.js')).PLYLoader(manager)
    : new (await import('three/addons/loaders/STLLoader.js')).STLLoader(manager);
  if (type === 'ply') loader.triangulateFace = plyCorners;
  const geometry = loader.parse(buffer);
  if (type === 'stl' && stlSourceScale(buffer) === .001) geometry.scale(.001,.001,.001);
  const {position,normal,color} = geometry.attributes;
  if (!position?.count || !position.array.every(Number.isFinite)) throw new Error('Missing or invalid vertex data.');
  for (const a of Object.values(geometry.attributes)) {
    if (a.count !== position.count || !a.array.every(Number.isFinite)) throw new Error('Invalid vertex attribute.');
  }
  const vertexColors = !!color;
  if (type === 'ply' && !geometry.hasPlyFaces) {
    return new THREE.Points(geometry,new THREE.PointsMaterial({
      size: .05, vertexColors, color: vertexColors ? 0xffffff : 0x4fc3f7,
    }));
  }
  if ((geometry.index?.count ?? position.count)%3 || geometry.index?.array.some(i => i >= position.count)) {
    throw new Error('Invalid triangle indices.');
  }
  if (!normal || type === 'stl' && !normal.array.some(Boolean)) geometry.computeVertexNormals();
  const opacity = geometry.alpha ?? 1;
  return new THREE.Mesh(geometry,new THREE.MeshStandardMaterial({
    color: vertexColors ? 0xffffff : (type === 'ply' ? 0x90a4ae : 0x8899aa),
    vertexColors, opacity, transparent:opacity < 1, roughness:.5, metalness:type === 'ply' ? 0 : .2,
  }));
}

// Use a shallow view for formats that bake world coordinates. A reflection
// reverses the triangle winding but must never change the live index buffer.
export function faceGeometry(mesh,world=true) {
  const g = mesh.geometry;
  if (!world || mesh.matrixWorld.determinant() >= 0) return g;
  const count = g.index?.count ?? g.attributes.position.count;
  const flipped = new THREE.BufferGeometry();
  flipped.attributes = {...g.attributes};
  const Index = g.attributes.position.count < 65535 ? Uint16Array : Uint32Array;
  const ids = new Index(count);
  for (let i=0;i<count;i+=3) {
    ids[i] = g.index?.getX(i) ?? i;
    ids[i+1] = g.index?.getX(i+2) ?? (i+2);
    ids[i+2] = g.index?.getX(i+1) ?? (i+1);
  }
  flipped.setIndex(new THREE.BufferAttribute(ids,1));
  return flipped;
}

export function preparePly(root,canExport,{ onlyVisible=true } = {}) {
  const scene = new THREE.Group();
  let mesh = false, points = false;
  root[onlyVisible ? 'traverseVisible' : 'traverse'](o => {
    if (!canExport(o)) return;
    mesh ||= !!o.isMesh;
    points ||= !!o.isPoints;
    if (mesh && points) throw new Error('Export point clouds and triangle meshes separately to PLY.');
    const item = o.isPoints ? new THREE.Points(o.geometry,o.material) : new THREE.Mesh(faceGeometry(o),o.material);
    item.matrixAutoUpdate = false;
    item.matrix.copy(o.matrixWorld);
    scene.add(item);
  });
  if (!scene.children.length) throw new Error('No visible mesh or point cloud to export.');
  scene.updateMatrixWorld(true);
  return scene;
}

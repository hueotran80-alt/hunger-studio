import { Box3, Matrix4, Vector3 } from 'three';
import { printPlacement, printVertex } from './threemf-exporter.js';
import { capturePrintSource, includePlacement, refinePrintEntries } from './print-cad.js';

// STL has no standard unit field. Only recognize our own explicit marker when
// reading back a print. Leave all unmarked exchange files in their native units.
export function stlSourceScale(buffer) {
  const header = new TextDecoder().decode(new Uint8Array(buffer, 0, Math.min(80, buffer.byteLength)));
  return /^(?:Hunger Studio STL mm\0|solid HungerStudio_mm\r?\n)/.test(header) ? .001 : 1;
}

// Use the same bed coordinates as 3MF, without requiring a closed B-Rep.
// Snapshot the geometry because the user may keep the print sheet open.
export function captureStl(meshes, options = {}) {
  const parts = [], bounds = new Box3(), point = new Vector3();
  const pending = new Map();
  for (const mesh of meshes) {
    mesh.updateWorldMatrix(true, false);
    // Raw STL exchange remains synchronous. The print sheet requests
    // precision explicitly, using the same B-Rep path as printable 3MF.
    let entry;
    if (options.cadToleranceMm !== undefined && mesh.geometry.userData.cadSource &&
        !mesh.isSkinnedMesh && !mesh.morphTargetInfluences?.some(Boolean)) {
      entry = pending.get(mesh.geometry);
      if (!entry) {
        const source = capturePrintSource(mesh.geometry);
        if (source) {
          entry = { source, name:mesh.name || 'Mesh', parts:[] };
          pending.set(mesh.geometry,entry);
        }
      }
    }
    const { attributes, index } = mesh.geometry;
    const count = attributes.position.count;
    const positions = new Float32Array(count * 3);
    for (let i = 0; i < count; i++) mesh.getVertexPosition(i, point).toArray(positions, i * 3);
    const indices = index ? index.array.slice() : Uint32Array.from({length:count}, (_, i) => i);
    if (indices.length % 3) throw new Error('STL needs complete triangles.');
    if (!indices.length) continue;
    const used = index && new Uint8Array(count);
    if (index) for (const i of indices) {
      if (!Number.isInteger(i) || i < 0 || i >= count) throw new Error('Invalid STL vertex index.');
      used[i] = 1;
    }
    for (let i = 0; i < (mesh.isInstancedMesh ? mesh.count : 1); i++) {
      const world = new Matrix4();
      if (mesh.isInstancedMesh) mesh.getMatrixAt(i,world);
      world.premultiply(mesh.matrixWorld).premultiply(new Matrix4().makeScale(1000,1000,1000));
      const box = new Box3();
      if (entry) {
        includePlacement(entry.source,world);
        const part = {world, reverse:world.determinant()<0, bounds:box};
        entry.parts.push(part);
        parts.push(part);
        continue;
      }
      for (let j = 0; j < positions.length; j += 3) {
        if (used && !used[j/3]) continue;
        point.fromArray(positions,j).applyMatrix4(world);
        if (!Number.isFinite(point.lengthSq())) throw new Error('Invalid STL vertex.');
        box.expandByPoint(point);
      }
      bounds.union(box);
      parts.push({world, positions, indices, reverse:world.determinant()<0, bounds:box});
    }
  }
  if (!pending.size) return {parts, bounds};
  const entries = [...pending.values()].filter(entry=>entry.parts.length);
  return refinePrintEntries(entries,options).then(refinements=>{
    for (const { solid,parts:instances } of entries) {
      for (const part of instances) {
        part.positions = solid.positions;
        part.indices = solid.indices;
        part.reverse = part.reverse !== (solid.volume < 0);
        for (let i=0; i<solid.positions.length; i+=3) {
          part.bounds.expandByPoint(point.fromArray(solid.positions,i).applyMatrix4(part.world));
        }
        bounds.union(part.bounds);
      }
    }
    return {parts, bounds, refinements};
  });
}

export function encodeStl(plan, {binary=true, unit='m', upAxis='z', placeOnBed=false, separateParts=false}={}) {
  if (!['mm','m'].includes(unit)) throw new Error('STL units must be mm or m.');
  const count = plan.parts.reduce((n, part) => n + part.indices.length/3, 0);
  if (!count) return binary ? new ArrayBuffer(0) : '';
  const layout = printPlacement(plan,{upAxis,placeOnBed,separateParts});
  const scale = unit === 'mm' ? 1 : .001;
  const name = unit === 'mm' ? 'HungerStudio_mm' : 'BlenderStudioModel';
  const view = binary ? new DataView(new ArrayBuffer(84 + 50*count)) : null;
  let offset = 84, text = 'solid ' + name + '\n';
  if (view) {
    new Uint8Array(view.buffer).set(new TextEncoder().encode('Hunger Studio STL ' + unit));
    view.setUint32(80,count,true);
  }
  const a = new Vector3(), b = new Vector3(), c = new Vector3();
  const n = new Vector3(), edge = new Vector3();
  function write(p) {
    if (Math.max(Math.abs(p.x),Math.abs(p.y),Math.abs(p.z)) > 3.4028234663852886e38) {
      throw new Error('STL exceeds the binary coordinate range.');
    }
    view.setFloat32(offset,p.x,true);
    view.setFloat32(offset+4,p.y,true);
    view.setFloat32(offset+8,p.z,true);
    offset += 12;
  }
  const xyz = p => [p.x,p.y,p.z].map(v=>v.toExponential(8)).join(' ');
  for (const part of plan.parts) {
    const {indices, reverse} = part;
    const vertex = (i,p) => printVertex(part,3*indices[i],layout,p).multiplyScalar(scale);
    for (let i=0; i<indices.length; i+=3) {
      vertex(i,a);
      vertex(i+(reverse?2:1),b);
      vertex(i+(reverse?1:2),c);
      n.subVectors(b,a).cross(edge.subVectors(c,a)).normalize();
      if (!Number.isFinite(n.lengthSq())) throw new Error('Invalid STL triangle.');
      if (view) {
        write(n); write(a); write(b); write(c);
        offset += 2; // zero attribute byte count
      } else {
        text += '  facet normal '+xyz(n)+'\n    outer loop\n      vertex '+xyz(a)+'\n      vertex '+xyz(b)
          +'\n      vertex '+xyz(c)+'\n    endloop\n  endfacet\n';
      }
    }
  }
  return binary ? view.buffer : text+'endsolid '+name+'\n';
}

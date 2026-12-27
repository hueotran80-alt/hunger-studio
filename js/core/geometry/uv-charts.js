import * as THREE from 'three';
import { remapVertexData } from './vertex-data.js';

// UV charts in an existing mesh join across a complete 3D + UV edge, never
// across a single coincident corner. Diagnostic callers use the WASM kernel's
// quantization. Editing must retain exact UV splits, seams and folded edges.
export function extractEdgeAdjacentUVIslands(pos, uv, index, edit = null) {
  const count = Math.floor((index?.count ?? pos.count) / 3);
  const parent = Int32Array.from({ length: count }, (_, i) => i);
  const find = (i) => {
    while (parent[i] !== i) {
      parent[i] = parent[parent[i]];
      i = parent[i];
    }
    return i;
  };
  const round = value => Math.round(value * 1e4);
  const xyz = new Array(pos.count);
  const keys = new Array(pos.count);
  for (let v = 0; v < pos.count; v++) {
    const x = pos.getX(v), y = pos.getY(v), z = pos.getZ(v);
    const u = uv.getX(v), w = uv.getY(v);
    xyz[v] = edit ? edit.pointKey(x, y, z) : [round(x), round(y), round(z)].join(',');
    keys[v] = xyz[v] + '|' + (edit ? [u, w] : [round(u), round(w)]).join(',');
  }

  const owners = new Map();
  for (let t = 0; t < count; t++) {
    const i = t * 3;
    const vertices = index ? [index.getX(i), index.getX(i + 1), index.getX(i + 2)] : [i, i + 1, i + 2];
    const [a, b, c] = vertices;
    const orientation = edit ? Math.sign(
      (uv.getX(b) - uv.getX(a)) * (uv.getY(c) - uv.getY(a)) -
      (uv.getY(b) - uv.getY(a)) * (uv.getX(c) - uv.getX(a))
    ) : 0;
    for (let k = 0; k < 3; k++) {
      const v = vertices[k], w = vertices[(k + 1) % 3];
      const ka = keys[v], kb = keys[w];
      if (ka === kb) continue;
      if (edit?.seams.size) {
        const va = xyz[v], vb = xyz[w];
        if (edit.seams.has(va < vb ? va + '|' + vb : vb + '|' + va)) continue;
      }
      const key = ka < kb ? ka + '#' + kb : kb + '#' + ka;
      const side = ka < kb ? orientation : -orientation;
      const other = owners.get(key);
      if (!other) owners.set(key, { t, side });
      // Same side of the same UV edge means an overlap, not continuity.
      else if (!edit || other.side * side < 0) parent[find(other.t)] = find(t);
    }
  }
  const groups = new Map();
  for (let t = 0; t < count; t++) {
    const id = find(t);
    if (!groups.has(id)) groups.set(id, { tris: [] });
    groups.get(id).tris.push(t);
  }
  return Array.from(groups.values());
}

// A single indexed vertex may belong to two charts that only touch at a
// point. Give each such chart an independent UV before moving any island.
// The usual case (already split) keeps the original buffers.
export function makeChartsWritable(geometry, islands) {
  const { index } = geometry;
  const count = geometry.attributes.position.count;
  if (index && islands.length > 1) {
    const used = new Uint8Array(count);
    let sources, indices;
    for (const { tris, verts } of islands) {
      let local;
      for (let i = 0; i < verts.length; i++) {
        const v = verts[i];
        if (used[v]) {
          sources ??= Array.from({ length: count }, (_, j) => j);
          indices ??= Array.from(index.array);
          local ??= new Map();
          verts[i] = sources.length;
          local.set(v, sources.length);
          sources.push(v);
        }
        used[v] = 1;
      }
      if (local) for (const t of tris) for (let i = t * 3; i < t * 3 + 3; i++) {
        indices[i] = local.get(indices[i]) ?? indices[i];
      }
    }
    if (sources) {
      geometry.dispose();
      remapVertexData(geometry, geometry, sources);
      geometry.setIndex(indices);
    }
  }
  // Rotation and normalization can temporarily move UVs outside [0,1].
  // Writing those intermediates into UNORM attributes would wrap or clamp.
  const uv = geometry.attributes.uv;
  if (uv.normalized || uv.isInterleavedBufferAttribute || uv.isFloat16BufferAttribute) {
    const floats = new THREE.BufferAttribute(new Float32Array(uv.count * 2), 2);
    for (let i = 0; i < uv.count; ++i) floats.setXY(i, uv.getX(i), uv.getY(i));
    geometry.setAttribute('uv', floats);
  }
  return geometry.attributes.uv;
}

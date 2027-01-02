// The module worker has no import map. Use the same Three module as the page.
import * as THREE from '../../../vendor/three/three.module.js';

// Meshopt, xatlas and topology statistics use tightly packed coordinates.
// GLB attributes can be normalized and have padding between consecutive points.
export function extractTightFloat32(attr, itemSize = attr.itemSize) {
  const count = attr.count;
  if (!attr.isInterleavedBufferAttribute && attr.array instanceof Float32Array && attr.itemSize === itemSize) {
    return attr.array;
  }
  const out = new Float32Array(count * itemSize);
  for (let i = 0; i < count; i++) {
    const base = i * itemSize;
    out[base] = attr.getX(i);
    if (itemSize >= 2) out[base + 1] = attr.getY(i);
    if (itemSize >= 3) out[base + 2] = attr.getZ(i);
  }
  return out;
}

// Source indices are exact (xatlas xref or meshoptimizer). Copy storage values,
// including interleaved offsets, without normalizing integer channels twice.
export function remapAttribute(attr, sources) {
  const { array, itemSize, normalized } = attr;
  const stride = attr.data?.stride ?? itemSize;
  const dst = new array.constructor(sources.length * itemSize);
  for (let i = 0; i < sources.length; ++i) {
    const start = sources[i] * stride + (attr.offset ?? 0);
    for (let k = 0; k < itemSize; ++k) dst[i * itemSize + k] = array[start + k];
  }
  const out = new THREE.BufferAttribute(dst, itemSize, normalized);
  out.name = attr.name;
  return out;
}

export function remapVertexData(src, dst, sources, skipUV = false) {
  for (const [name, attr] of Object.entries(src.attributes)) {
    if (!skipUV || name !== 'uv') dst.setAttribute(name, remapAttribute(attr, sources));
  }
  for (const [name, list] of Object.entries(src.morphAttributes)) {
    dst.morphAttributes[name] = list.map(a => remapAttribute(a, sources));
  }
  dst.morphTargetsRelative = src.morphTargetsRelative;
}

// Apply the exact OpenSubdiv stencils to the other channels by reusing the
// initialized topology. Joint IDs are categorical: refine one scalar per bone,
// keep the four largest contributions per vertex, then normalize.
export function refineVertexData(src, dst, subMesh, sources, corners) {
  const { skinIndex: joints, skinWeight: weights } = src.attributes;
  const count = subMesh.getVertexCount();
  const scratch = new Float32Array(sources.length * 3);
  function refine(read) {
    scratch.fill(0);
    for (let i = 0; i < sources.length; i++) read(sources[i], i * 3);
    subMesh.updatePositions(scratch);
    return subMesh.getPositions();
  }
  const expand = a => corners ? remapAttribute(a, corners) : a;
  function interpolate(attr) {
    const out = new THREE.BufferAttribute(new Float32Array(count * attr.itemSize), attr.itemSize);
    out.name = attr.name;
    for (let start = 0; start < attr.itemSize; start += 3) {
      const n = Math.min(3, attr.itemSize - start);
      const values = refine((v, base) => {
        for (let k = 0; k < n; ++k) scratch[base + k] = attr.getComponent(v, start + k);
      });
      for (let i = 0; i < count; ++i) {
        for (let k = 0; k < n; ++k) out.array[i * attr.itemSize + start + k] = values[i * 3 + k];
      }
    }
    return expand(out);
  }

  for (const [key, a] of Object.entries(src.attributes)) {
    if (!['position', 'normal', 'uv', 'skinIndex', 'skinWeight'].includes(key)) {
      dst.setAttribute(key, interpolate(a));
    }
  }
  for (const [key, list] of Object.entries(src.morphAttributes)) {
    dst.morphAttributes[key] = list.map(interpolate);
  }
  dst.morphTargetsRelative = src.morphTargetsRelative;
  if (!joints && !weights) return;
  if (!joints || !weights || joints.itemSize !== 4 || weights.itemSize !== 4) {
    throw new Error('Expected four skin joint and weight channels');
  }
  const active = new Set();
  for (const i of sources) {
    for (let k = 0; k < 4; k++) if (weights.getComponent(i,k) > 0) active.add(joints.getComponent(i,k));
  }
  const bones = [...active];
  const ids = new Uint16Array(count * 4);
  const w = new Float32Array(count * 4);
  for (let b = 0; b < bones.length; b += 3) {
    const slots = new Map(bones.slice(b,b+3).map((id,k) => [id,k]));
    const refined = refine((i, base) => {
      for (let k = 0; k < 4; k++) {
        const slot = slots.get(joints.getComponent(i,k));
        if (slot !== undefined) scratch[base + slot] += weights.getComponent(i,k);
      }
    });
    for (let i = 0; i < count; i++) {
      const first = i * 4;
      for (let slot = 0; slot < slots.size; slot++) {
        const value = refined[i * 3 + slot];
        let p = first + 3;
        if (!(value > w[p])) continue;
        while (p > first && value > w[p - 1]) {
          w[p] = w[p-1]; ids[p] = ids[p-1]; --p;
        }
        w[p] = value;
        ids[p] = bones[b + slot];
      }
    }
  }
  for (let p = 0; p < w.length; p += 4) {
    const sum = w[p] + w[p+1] + w[p+2] + w[p+3];
    if (!(sum > 0)) throw new Error('Subdivision generated a vertex without bone weights');
    for (let k = 0; k < 4; k++) w[p+k] /= sum;
  }
  dst.setAttribute('skinIndex', expand(new THREE.BufferAttribute(ids,4)));
  dst.setAttribute('skinWeight', expand(new THREE.BufferAttribute(w,4)));
}

let tangentSolver;
export async function initUvTangents() {
  if (tangentSolver) return;
  const { MeshoptTangents } = await import('../../../vendor/meshoptimizer/meshopt_tangents.js');
  if (MeshoptTangents.supported) {
    await MeshoptTangents.ready;
    tangentSolver = MeshoptTangents;
  }
}

function generateFrame(g, channel) {
  const {position, normal} = g.attributes, uv = g.attributes[channel], ids = g.index?.array;
  const corners = tangentSolver.generateTangents(ids ? Uint32Array.from(ids) : null,
    extractTightFloat32(position, 3), 3, extractTightFloat32(normal, 3), 3,
    extractTightFloat32(uv, 2), 2, ['Compatible']);
  if (corners.length !== 4 * (ids?.length ?? position.count) || !corners.every(Number.isFinite)) {
    throw new Error('Tangent generation returned an invalid frame.');
  }
  return corners;
}

// A pack or affine UV edit keeps face order, even if it splits indices.
// Recomputing W from scratch would lose the convention of the baked image.
// Transfer handedness by the change in UV orientation. Keep authored XYZ
// exactly when the constant-V direction (the U tangent) is unchanged.
function transferFrame(before, after, channel, corners) {
  const a = before.attributes[channel], b = after.attributes[channel];
  const { position, tangent, normal } = before.attributes;
  if (!a || !normal || tangent?.count !== position.count ||
      (before.index?.count ?? position.count) * 4 !== corners.length) return;
  const ids = before.index?.array, next = after.index?.array;
  const p = new THREE.Vector3(), e = new THREE.Vector3(), du = new THREE.Vector3();
  const t = new THREE.Vector3(), n = new THREE.Vector3();
  const ref = new THREE.Vector3(), cross = new THREE.Vector3();
  let previous;
  for (let i = 0; i < corners.length/4; i += 3) {
    const x = ids?.[i] ?? i, y = ids?.[i+1] ?? i+1, z = ids?.[i+2] ?? i+2;
    const u = next?.[i] ?? i, v = next?.[i+1] ?? i+1, w = next?.[i+2] ?? i+2;
    const dy = a.getY(y)-a.getY(x), dz = a.getY(z)-a.getY(x);
    const dv = b.getY(v)-b.getY(u), dw = b.getY(w)-b.getY(u);
    const det = (a.getX(y)-a.getX(x))*dz - (a.getX(z)-a.getX(x))*dy;
    const dest = (b.getX(v)-b.getX(u))*dw - (b.getX(w)-b.getX(u))*dv;
    if (!det || !dest) continue;
    const hand = Math.sign(det)*Math.sign(dest);
    // Allow for the rounding of two Float32 endpoints in the packed tile.
    const sameAxis = Math.abs(dy*dw-dz*dv) <= 2**-22 * (Math.abs(dy)+Math.abs(dz)+Math.abs(dv)+Math.abs(dw));
    const direction = hand * Math.sign(dy*dv + dz*dw);
    p.fromBufferAttribute(position,x);
    du.fromBufferAttribute(position,y).sub(p).multiplyScalar(dz)
      .addScaledVector(e.fromBufferAttribute(position,z).sub(p),-dy).normalize();
    for (let j = i; j < i+3; ++j) {
      const k = ids?.[j] ?? j, sign = tangent.getW(k);
      t.fromBufferAttribute(tangent,k);
      n.fromBufferAttribute(normal,k);
      // Invalid/obsolete buffers (including a tangent perpendicular to U)
      // keep the newly generated frame.
      if (!(Math.abs(sign) === 1 && Math.abs(t.lengthSq()-1) < .01 &&
            Math.abs(t.dot(n)) < .01 && Math.abs(t.dot(du)) > 1e-7)) continue;
      if (sameAxis && direction) {
        t.multiplyScalar(direction).toArray(corners,4*j);
      } else {
        // A user can author a frame different from the UV derivative. Keep
        // its signed angular offset around N. Compare like-for-like smoothed
        // tangents on both layouts, not raw per-face derivatives (which
        // would split shared vertices even inside a continuous chart).
        previous ??= generateFrame(before, channel);
        n.normalize();
        ref.fromArray(previous,4*j);
        const cos = ref.dot(t), sin = cross.crossVectors(ref,t).dot(n);
        ref.fromArray(corners,4*j);
        cross.crossVectors(n,ref);
        t.copy(ref).multiplyScalar(cos).addScaledVector(cross,sin);
        if (t.lengthSq() > 0) t.normalize().toArray(corners,4*j);
      }
      corners[4*j+3] = sign * hand;
    }
  }
}

// The handedness belongs to a corner, not a position. Split only conflicts,
// remapping all channels, skin weights and morph targets together.
export function refreshUvTangents(g, uvName = 'uv', material, before) {
  if (!g.attributes.tangent) return;
  const channels = new Set();
  for (const mat of [material].flat()) {
    for (const map of [mat?.normalMap, mat?.clearcoatNormalMap]) {
      if (map) channels.add(map.channel ?? 0);
    }
  }
  if (!channels.size) channels.add(0);
  if (!channels.has(uvName === 'uv' ? 0 : Number(uvName.slice(2)))) return;
  if (channels.size > 1 || g.morphAttributes.tangent?.length) {
    throw new Error('This UV edit needs multiple tangent frames. The original mesh was preserved.');
  }
  const { position, normal } = g.attributes;
  const uv = g.attributes[uvName];
  // Losing the explicit frame also changes the normal texture convention on export.
  if (!tangentSolver || !position || normal?.count !== position.count || uv?.count !== position.count) {
    throw new Error('Cannot rebuild tangents. Check mesh normals, UVs and WebAssembly support.');
  }
  const ids = g.index?.array;
  const corners = generateFrame(g, uvName);
  if (before) transferFrame(before, g, uvName, corners);
  if (!ids) {
    g.setAttribute('tangent', new THREE.BufferAttribute(corners, 4));
    return;
  }
  const count = position.count, first = new Int32Array(count).fill(-1);
  const output = new Float32Array(count * 4);
  // No corner references unused vertices. Keep their original frame.
  if (g.attributes.tangent.count === count) {
    const a = g.attributes.tangent;
    for (let i = 0; i < count; ++i) {
      output[i*4] = a.getX(i); output[i*4+1] = a.getY(i);
      output[i*4+2] = a.getZ(i); output[i*4+3] = a.getW(i);
    }
  }
  let split, extra, remapped;
  for (let i = 0; i < ids.length; i++) {
    const id = ids[i], k = 4 * i;
    if (first[id] === -1) {
      first[id] = k;
      output.set(corners.subarray(k, k + 4), id * 4);
      continue;
    }
    const a = first[id];
    if (corners[k] === corners[a] && corners[k+1] === corners[a+1] &&
        corners[k+2] === corners[a+2] && corners[k+3] === corners[a+3]) continue;
    if (!split) { split = new Map(); extra = []; remapped = Uint32Array.from(ids); }
    const key = id + ':' + corners.subarray(k, k+4).join(',');
    if (!split.has(key)) { split.set(key, count + extra.length); extra.push(i); }
    remapped[i] = split.get(key);
  }
  if (!extra) {
    g.setAttribute('tangent', new THREE.BufferAttribute(output, 4));
    return;
  }
  const sources = new Uint32Array(count + extra.length);
  const tangents = new Float32Array(sources.length * 4);
  tangents.set(output);
  for (let i = 0; i < count; ++i) sources[i] = i;
  extra.forEach((corner, i) => {
    sources[count+i] = ids[corner];
    tangents.set(corners.subarray(corner*4, corner*4+4), (count+i)*4);
  });
  remapVertexData(g, g, sources);
  g.setIndex(new THREE.BufferAttribute(remapped, 1));
  g.setAttribute('tangent', new THREE.BufferAttribute(tangents, 4));
}

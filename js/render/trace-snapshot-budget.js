import { BufferAttribute } from 'three';
import { hasActiveMorphTargets, planTraceGeometry } from './trace-geometry.js';

// Only on overflow, discard static faces with two *identical* positions.
// No welding, tolerance, vertex edits or simplification. The new index belongs
// to the render copy. Attribute indices (including UV seams) stay unchanged.
function withoutCollapsedFaces(geo) {
  const { index, attributes, groups, drawRange } = geo;
  const pos = attributes.position;
  const length = index?.count ?? pos.count;
  const aligned = r => r.start >= 0 && r.start % 3 === 0 &&
    (r.count === Infinity || (r.count >= 0 && r.count % 3 === 0));
  if (length % 3 || !aligned(drawRange) || !groups.every(aligned)) return null;

  const v = i => index ? index.getX(i) : i;
  const equal = (a,b) => a === b || (pos.getX(a) === pos.getX(b) &&
    pos.getY(a) === pos.getY(b) && pos.getZ(a) === pos.getZ(b));
  const offsets = new Uint32Array(length / 3 + 1);
  let kept = 0;
  for (let i = 0; i < length; i += 3) {
    const a = v(i), b = v(i+1), c = v(i+2);
    if (!(equal(a,b) || equal(a,c) || equal(b,c))) kept += 3;
    offsets[i / 3 + 1] = kept;
  }
  if (kept === length) return null;

  const indices = new Uint32Array(kept);
  for (let i = 0; i < length; i += 3) {
    const j = offsets[i / 3];
    if (j === offsets[i / 3 + 1]) continue;
    indices[j] = v(i);
    indices[j+1] = v(i+1);
    indices[j+2] = v(i+2);
  }
  const offset = i => offsets[Math.min(i, length) / 3];
  const remap = r => ({
    ...r, start:offset(r.start), count:offset(r.start + r.count) - offset(r.start),
  });
  return {
    uuid:geo.uuid, attributes, index:new BufferAttribute(indices, 1),
    groups:groups.map(remap), drawRange:remap(drawRange),
  };
}

// Apply the packer's own material, draw-range, deformation and BLAS rules
// before cloning vertex buffers or allocating instance matrices.
export function budgetSnapshot(meshes, maxTriangles, maxInstances) {
  const replacements = new Map();
  const measure = () => planTraceGeometry(visit => meshes.forEach(visit), maxInstances,
    node => replacements.get(node.geometry) || node.geometry);
  let plan = measure();
  const original = plan.totalTris + plan.uniqueBlasTris;
  if (original > maxTriangles) {
    const rigid = new Set(meshes.map(m => m.geometry));
    for (const m of meshes) {
      if (m.isSkinnedMesh || hasActiveMorphTargets(m)) rigid.delete(m.geometry);
    }
    for (const geo of rigid) {
      const reduced = withoutCollapsedFaces(geo);
      if (reduced) replacements.set(geo, reduced);
    }
    if (replacements.size) plan = measure();
  }
  const triangleCount = plan.totalTris + plan.uniqueBlasTris;
  if (triangleCount > maxTriangles) {
    throw new Error(`Path Tracing needs ${triangleCount.toLocaleString()} unique triangles (limit ${maxTriangles.toLocaleString()}).`);
  }
  return { triangleCount, collapsedTriangles:original - triangleCount, replacements, routes:plan.nodeRoutes };
}

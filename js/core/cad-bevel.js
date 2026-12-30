import { cadSourceOf } from './cad-source.js';
import { checkBevelTopology, positionGrid, solidTopology } from './geometry/mesh-precision.js';
import { checkBudget, triangleCount } from './geometry/geometry-budget.js';

function canRetessellate(g) {
  return !!(g.userData?.occtBrep && cadSourceOf(g)) && !g.groups.length &&
    !Object.keys(g.morphAttributes).length && Object.keys(g.attributes).every(k => k === 'position' || k === 'normal');
}

// Only opt in when creating a new modifier. Never reinterpret a saved
// mesh bevel, or replace UVs, painted vertices or material groups.
export function bevelPreset(mesh) {
  const g = mesh.geometry;
  const smallest = Math.min(...positionGrid(g.attributes.position).sizes.filter(size => size > 0));
  // Default to 2.5% of the narrowest dimension, rounded to micrometres.
  const width = Math.max(1e-6, Number(Math.min(.08, smallest * .025).toFixed(6)));
  if (mesh.userData.modifierStack?.length || !canRetessellate(g)) return { width };
  return { width, cadSolid:true };
}

export async function bevelCadSolid(g, params, signal) {
  if (!canRetessellate(g)) throw new Error('CAD bevel needs the original solid as its first input.');
  const { width, segments } = params;
  if (!(Number.isFinite(width) && width > 0 && Number.isInteger(segments) && segments >= 1 && segments <= 8)) {
    throw new Error('Invalid CAD bevel width or resolution.');
  }
  // The existing, isolated OCCT worker takes metres. Never fillet the
  // internal triangle diagonals or treat the chords of a bore as features.
  const cad = await import('./cad-occt-client.js');
  const brep = await cad.localBrep(g, {signal});
  const options = { signal, linearDeflection:Math.min(.00008, Math.max(.000005, width/10)), angularDeflection:.4 };
  let result;
  try {
    result = segments === 1
      ? await cad.chamferCadBrep(brep, { ...options, distance:width })
      : await cad.filletCadBrep(brep, { ...options, radius:width, angularDeflection:.8/segments });
  } catch (err) {
    if (signal?.aborted) throw err;
    throw new Error('CAD bevel failed. Try a smaller width. ' + err.message.split(' [faulty edges:')[0], {cause:err});
  }
  const budget = checkBudget({inputTriangles:triangleCount(result)});
  if (!budget.ok) {
    result.dispose();
    throw new Error(budget.reason);
  }
  const before = solidTopology(g), after = solidTopology(result);
  if (!result.userData.valid || !result.userData.occtBrep || !after ||
      (before && (before.euler !== after.euler || before.orientation !== after.orientation))) {
    result.dispose();
    throw new Error('CAD bevel would break the solid or close a hole. Try a smaller width.');
  }
  if (g.userData.cadSource?.name) result.userData.cadSource.name = g.userData.cadSource.name;
  return result;
}

// A selected mesh edge can be a single chord of a much larger CAD arc.
// Never turn it into an all-edge fillet. Use local supporting planes only
// when the selected ridge is convex and the cut stays on that ridge.
export async function prepareEdgeCut(em) {
  const g = em.targetMesh.geometry;
  if (em.selectionMode !== 'edge' || em.selectedEdges.size !== 1 || !canRetessellate(g)) return null;
  const e = em.edges[em.selectedEdges.values().next().value];
  if (e?.faces.length !== 2) return null;
  const [left,right] = e.faces.map(i => em.faces[i].normal.clone().normalize());
  const a = em.vertices[e.v0].clone();
  const half = left.angleTo(right)/2;
  if (!(half>1e-4 && half<Math.PI/2-1e-4)) return null;
  const axis = left.clone().cross(right).normalize(), mid = left.clone().add(right).normalize();
  const points = em.vertices.map(p=>p.clone().sub(a));
  const tol = positionGrid(g.attributes.position).step*4;
  if (points.some(v=>v.dot(left)>tol || v.dot(right)>tol)) return null;
  const edges = em.edges;
  const { initManifold, trimSolid } = await import('./geometry/manifold-adapter.js');
  await initManifold();
  return (width, segments) => {
    const radius = width/Math.tan(half);
    const center = a.clone().addScaledVector(mid, -radius/Math.cos(half));
    const planes = Array.from({length:segments}, (_,i)=>{
      const normal = left.clone().applyAxisAngle(axis,(2*i+1)*half/segments).negate();
      return {normal,offset:normal.dot(center)-radius*Math.cos(half/segments)};
    });
    // A supporting plane is infinite. Refuse a second cut on an
    // unrelated island or a continuation outside the local edge fan.
    const cut = new Set();
    for (const [i,p] of points.entries()) {
      if (!planes.some(({normal,offset})=>p.dot(normal)+a.dot(normal)<offset)) continue;
      if (p.dot(left) < -tol && p.dot(right) < -tol) {
        throw new Error('This bevel would cut beyond the selected feature. Reduce the width.');
      }
      cut.add(i);
    }
    const adj = new Map([...cut].map(i=>[i,[]]));
    for (const {v0,v1} of edges) if (cut.has(v0) && cut.has(v1)) {
      adj.get(v0).push(v1);
      adj.get(v1).push(v0);
    }
    const next = [e.v0];
    while (next.length) {
      const i = next.pop();
      if (cut.delete(i)) next.push(...adj.get(i));
    }
    if (cut.size) throw new Error('This bevel would affect a second feature. Reduce the width.');
    const result = trimSolid(g, planes);
    checkBevelTopology(g, result);
    return result;
  };
}

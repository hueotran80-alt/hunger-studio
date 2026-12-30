import { ShapeUtils, Vector2 } from 'three';

// Return loop indices, never remap by position. Two corners sharing a point
// can carry different UVs. Earcut emits CCW triangles in projection space.
export function faceTriangles(vertices, loop) {
  if (loop.length < 3) return [];
  if (loop.length === 3) return [[0, 1, 2]];
  const pts = loop.map(i => vertices[i]);
  if (pts.some(p => !p)) throw new Error('Face references missing vertex.');
  let x = 0, y = 0, z = 0;
  for (let i = 0; i < pts.length; ++i) {
    const p = pts[i], q = pts[(i + 1) % pts.length];
    x += (p.y - q.y) * (p.z + q.z);
    y += (p.z - q.z) * (p.x + q.x);
    z += (p.x - q.x) * (p.y + q.y);
  }
  const axis = [x, y, z].map(Math.abs);
  const drop = axis.indexOf(Math.max(...axis));
  const flat = pts.map(p => drop === 0 ? new Vector2(p.y, p.z)
    : drop === 1 ? new Vector2(p.z, p.x) : new Vector2(p.x, p.y));
  const area = ShapeUtils.area(flat);
  // Retain existing diagonals for convex quads, including temporarily
  // collapsed side faces while extruding at zero distance.
  if (loop.length === 4) {
    const a = ShapeUtils.area([flat[0], flat[1], flat[2]]);
    const b = ShapeUtils.area([flat[0], flat[2], flat[3]]);
    if (a * b >= 0) return [[0, 1, 2], [0, 2, 3]];
  }
  const tris = ShapeUtils.triangulateShape(flat, []);
  if (!tris.length || !area) throw new Error('Cannot triangulate a degenerate polygon.');
  if (area < 0) for (const t of tris) [t[1], t[2]] = [t[2], t[1]];
  return tris;
}

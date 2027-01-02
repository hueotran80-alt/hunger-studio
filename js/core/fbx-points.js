import { BufferAttribute } from 'three';

// A render vertex is a control point plus corner attributes. Keep IDs as a
// vertex attribute only where a seam required several rows for one point.
// Copies, WBS and re-indexing then carry the IDs with the rows. An operation
// that rebuilds the mesh without provenance falls back to separate points.
export const FBX_POINT = 'studioFbxPoint';

export function keepFbxSeams(geometry, labels, count) {
  const array = count > 65535 ? Uint32Array : Uint16Array;
  geometry.setAttribute(FBX_POINT,new BufferAttribute(array.from(labels.subarray(0,count)),1));
}

// Only merge rows from the same imported point, and only when the data
// stored per point by FBX still matches. UV, normal and color stay per corner.
export function fbxPointMap(geometry) {
  const ids = geometry.attributes[FBX_POINT];
  if (!ids) return null;
  const { position, skinWeight, skinIndex } = geometry.attributes;
  if (ids.itemSize !== 1 || ids.count !== position.count || ids.normalized ||
      !(ids.array instanceof Uint32Array || ids.array instanceof Uint16Array)) return null;
  const attrs = [position,skinIndex,skinWeight,...Object.values(geometry.morphAttributes).flat()].filter(Boolean);
  const first = new Map(), rows = [], byRow = new Uint32Array(ids.count);
  for (let i=0; i<ids.count; i++) {
    let key = ids.getX(i);
    if (key >= ids.count) return null;
    let point = first.get(key);
    if (point !== undefined) {
      const row = rows[point];
      let different = false;
      for (const a of attrs) {
        for (let j=0; j<a.itemSize; j++) if (a.getComponent(row,j) !== a.getComponent(i,j)) different = true;
      }
      if (different) {
        for (const a of attrs) {
          for (let j=0; j<a.itemSize; j++) key += ':' + a.getComponent(i,j);
        }
        point = first.get(key);
      }
    }
    if (point === undefined) {
      point = rows.length;
      rows.push(i);
      first.set(key,point);
    }
    byRow[i] = point;
  }
  return rows.length === ids.count ? null : { rows, byRow };
}

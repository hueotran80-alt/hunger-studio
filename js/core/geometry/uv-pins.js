// Pin IDs predate topology remapping. A seam may have several UV vertices
// at one 3D position, so it also carries its original UV cluster.
export function pointSpatialKey(x,y,z) {
  const qx = Math.round(x*1e5) || 0, qy = Math.round(y*1e5) || 0, qz = Math.round(z*1e5) || 0;
  return qx + ',' + qy + ',' + qz;
}

// Use the same UVs that are stored by BufferGeometry and WBS. A grid
// rounded to 1/1000 can weld opposite sides of a narrow seam.
export function uvClusterTag(u,v) {
  return Math.fround(u) + '_' + Math.fround(v);
}
export function uvPinKey(key,u,v) {
  return key + '@' + uvClusterTag(u,v);
}

export function uvPins(geometry) {
  const saved = geometry?.userData?._uvPinned;
  const pins = new Map();
  if (!saved) return pins;
  const legacy = new Map();
  for (const [id,anchor] of Object.entries(saved)) {
    const [key,tag] = id.split('@');
    if (!/^-?\d+,-?\d+,-?\d+$/.test(key)) continue;
    if (tag === undefined) legacy.set(key,anchor);
    else if (Array.isArray(anchor) && anchor.length === 2 && anchor.every(Number.isFinite) &&
      tag === Math.round(anchor[0]*1000) + '_' + Math.round(anchor[1]*1000)) {
      pins.set(uvPinKey(key,...anchor),anchor);
    } else pins.set(id,anchor);
  }
  // Older projects also stored just XYZ if two UVs rounded to the same
  // cluster. Disambiguate using the saved anchor, without altering the undo state.
  const {position:p,uv} = geometry.attributes;
  const split = new Set();
  if (legacy.size && p && uv) for (let i=0;i<p.count;i++) {
    const key = pointSpatialKey(p.getX(i),p.getY(i),p.getZ(i));
    const a = legacy.get(key);
    if (Array.isArray(a) && (uv.getX(i)!==Math.fround(a[0]) || uv.getY(i)!==Math.fround(a[1]))) split.add(key);
  }
  for (const [key,a] of legacy) pins.set(split.has(key) ? uvPinKey(key,a[0],a[1]) : key,a);
  return pins;
}

// A user transform moves selected pins, including seam pins. Resolve against
// the pre-edit UVs; looking up the new coordinates would strand the old key.
export function movePins(before, after) {
  const pins = uvPins(before);
  if (!pins.size) return;
  const { position:p, uv:a } = before.attributes, b = after.attributes.uv;
  const out = {}, consumed = new Set();
  const count = before.index?.count ?? p.count;
  for (let i=0; i<count; ++i) {
    const j = before.index?.getX(i) ?? i, k = after.index?.getX(i) ?? i;
    const key = pointSpatialKey(p.getX(j),p.getY(j),p.getZ(j));
    const cluster = uvPinKey(key,a.getX(j),a.getY(j));
    const old = pins.has(cluster) ? cluster : key;
    if (!pins.has(old)) continue;
    const u = b.getX(k), v = b.getY(k);
    const target = old === key ? key : uvPinKey(key,u,v);
    const prev = out[target];
    if (prev && (prev[0] !== u || prev[1] !== v)) throw new Error('Split the UV seam or unpin before moving part of a pinned vertex.');
    out[target] = [u,v];
    consumed.add(old);
  }
  if (consumed.size !== pins.size) throw new Error('A UV pin no longer matches the mesh. Check the pinned vertices.');
  // Three's BufferGeometry.clone shares userData, even for a new set of
  // attributes. Never move a pin on an undo snapshot or a sibling copy.
  after.userData = { ...after.userData, _uvPinned:out };
}

export function fixedCharts(g, islands, pins) {
  const { position:p, uv } = g.attributes;
  const fixed = new Set(), seen = new Set();
  for (const chart of islands) for (const i of chart.verts) {
    const key = pointSpatialKey(p.getX(i),p.getY(i),p.getZ(i));
    const u = uv.getX(i), v = uv.getY(i);
    const tag = uvPinKey(key,u,v);
    const id = pins.has(tag) ? tag : key;
    if (!pins.has(id)) continue;
    const target = pins.get(id);
    if (!Array.isArray(target) || !target.every(Number.isFinite) ||
        !(Math.abs(u-target[0]) < 1e-6 && Math.abs(v-target[1]) < 1e-6)) return null;
    fixed.add(chart);
    seen.add(id);
  }
  return seen.size === pins.size ? fixed : null;
}

// Work in the packer's pixel metric, relative to the inner margin. Advance
// across fixed rectangles. At an empty shelf try the next obstacle edge
// instead of skipping potentially usable space above it.
export function packAroundPins(items, fixed, scale, gap, limitX, limitY) {
  const placed = [];
  let x=0, y=0, h=0;
  for (const item of items) {
    const w = item.w * scale, height = item.h * scale;
    if (w > limitX || height > limitY) return null;
    while (true) {
      if (y + height > limitY) return null;
      let top = Infinity;
      for (const f of fixed) {
        if (y >= f.top + gap || y + height + gap <= f.y) continue;
        top = Math.min(top, f.top + gap);
        if (x < f.right + gap && x + w + gap > f.x) x = f.right + gap;
      }
      if (x + w <= limitX) break;
      y = h ? y + h + gap : top;
      x = h = 0;
    }
    placed.push({x,y});
    x += w + gap;
    h = Math.max(h,height);
  }
  return placed;
}

// Separating axes of the two triangles. An edge or point in common has
// zero area and is legal. Strict interior intersections are not.
function separates(a,b) {
  for (let i=0; i<3; ++i) {
    const j = (i+1)%3, x = a.u[i], y = a.v[i];
    const nx = (y-a.v[j])*a.side, ny = (a.u[j]-x)*a.side;
    if (b.u.every((u,k) => nx*(u-x) + ny*(b.v[k]-y) <= 1e-14)) return true;
  }
  return false;
}

export function validPinnedTile(g) {
  const uv = g.attributes.uv, index = g.index;
  const triangles = [];
  for (let i=0; i<(index?.count ?? uv.count); i+=3) {
    const ids = [i,i+1,i+2].map(k => index?.getX(k) ?? k);
    const u = ids.map(k => uv.getX(k)), v = ids.map(k => uv.getY(k));
    const side = Math.sign((u[1]-u[0])*(v[2]-v[0]) - (u[2]-u[0])*(v[1]-v[0]));
    const x = Math.min(...u), right = Math.max(...u), y = Math.min(...v), top = Math.max(...v);
    if (!side || x<0 || y<0 || right>1 || top>1) return false;
    triangles.push({u,v,side,x,y,right,top});
  }
  triangles.sort((a,b)=>a.x-b.x);
  for (let i=0; i<triangles.length; i++) {
    const a = triangles[i];
    for (let j=i+1; j<triangles.length && triangles[j].x<a.right; j++) {
      const b = triangles[j];
      if (a.y < b.top && a.top > b.y && !separates(a,b) && !separates(b,a)) return false;
    }
  }
  return true;
}

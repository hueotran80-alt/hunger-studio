// Scale welding to the local cage, not to a world-space millimetre grid.
// Keep this module free of THREE imports for the standalone geometry worker.
export function positionGrid(p) {
  let minX=Infinity, minY=Infinity, minZ=Infinity, maxX=-Infinity, maxY=-Infinity, maxZ=-Infinity;
  for (let i=0; i<p.count; ++i) {
    const x=p.getX(i), y=p.getY(i), z=p.getZ(i);
    minX=Math.min(minX,x); maxX=Math.max(maxX,x);
    minY=Math.min(minY,y); maxY=Math.max(maxY,y);
    minZ=Math.min(minZ,z); maxZ=Math.max(maxZ,z);
  }
  const sizes = [maxX-minX, maxY-minY, maxZ-minZ];
  const span = Math.max(...sizes);
  const step = (Number.isFinite(span) && span>0 ? span : 1) * 1e-7;
  const key = (x,y,z) => [Math.round((x-minX)/step), Math.round((y-minY)/step), Math.round((z-minZ)/step)].join('/');
  return { key, step, sizes };
}

// Each edge of an oriented, closed surface must be used exactly twice,
// in opposite directions. Check the stored Float32 triangles, not the
// double-precision construction points or coincident UV/normal splits.
export function solidTopology(g) {
  const p = g.attributes.position, count = g.index?.count ?? p.count;
  if (count < 12 || count % 3) return null;
  const { key } = positionGrid(p);
  const ids = new Map(), edges = new Map(), remap = new Uint32Array(p.count);
  for (let i=0; i<p.count; i++) {
    const x=p.getX(i), y=p.getY(i), z=p.getZ(i);
    if (!Number.isFinite(x+y+z)) return null;
    const k = key(x,y,z);
    if (!ids.has(k)) ids.set(k, ids.size);
    remap[i] = ids.get(k);
  }
  const vertex = i => g.index ? g.index.getX(i) : i;
  const pair = (i,j) => {
    const a=remap[i], b=remap[j];
    if (a === b || a == null || b == null) return false;
    const id = Math.min(a,b)*p.count + Math.max(a,b);
    const sign = a<b ? 1 : -1;
    const prev = edges.get(id);
    if (prev !== undefined && prev !== -sign) return false;
    edges.set(id, prev === undefined ? sign : 0);
    return true;
  };
  const used = new Set();
  let volume = 0;
  for (let i=0; i<count; i+=3) {
    const a=vertex(i), b=vertex(i+1), c=vertex(i+2);
    if (!pair(a,b) || !pair(b,c) || !pair(c,a)) return null;
    used.add(remap[a]); used.add(remap[b]); used.add(remap[c]);
    const x=p.getX(a), y=p.getY(a), z=p.getZ(a);
    const u=p.getX(b)-x, v=p.getY(b)-y, w=p.getZ(b)-z;
    const r=p.getX(c)-x, s=p.getY(c)-y, t=p.getZ(c)-z;
    const nx=v*t-w*s, ny=w*r-u*t, nz=u*s-v*r;
    if (!(nx*nx+ny*ny+nz*nz>0)) return null;
    volume += (x-p.getX(0))*nx + (y-p.getY(0))*ny + (z-p.getZ(0))*nz;
  }
  if (edges.size*2 !== count || !volume) return null;
  return { euler:used.size-edges.size+count/3, orientation:Math.sign(volume) };
}

export function checkBevelTopology(original, result) {
  const before = solidTopology(original);
  if (!before) return;
  const after = solidTopology(result);
  if (after?.orientation !== before.orientation || after.euler !== before.euler) {
    result.dispose();
    throw new Error('Bevel would break this solid or close a hole. Reduce width or select fewer edges.');
  }
}

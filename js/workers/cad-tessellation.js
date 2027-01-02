// Worker-only. The print check measures the actual Float32 mesh against
// each triangle's own supporting surface. It is a sampling test, not a
// proof of a global Hausdorff bound or a machining tolerance.
function distanceToSurface(kernel, face) {
  const surface = kernel.surfaceData(face);
  const { kind, location, axis = surface.normal, radius, majorRadius, minorRadius } = surface;
  if (!['plane','cylinder','sphere','torus'].includes(kind)) {
    return (x,y,z) => {
      const q = kernel.projectPointOnFace(face, {x,y,z});
      return Math.hypot(q.x-x,q.y-y,q.z-z);
    };
  }
  return (x,y,z) => {
    x -= location.x;
    y -= location.y;
    z -= location.z;
    if (kind === 'sphere') return Math.abs(Math.hypot(x,y,z) - radius);
    const h = x*axis.x + y*axis.y + z*axis.z;
    if (kind === 'plane') return Math.abs(h);
    const r = Math.hypot(x-h*axis.x, y-h*axis.y, z-h*axis.z);
    if (kind === 'cylinder') return Math.abs(r - radius);
    return Math.abs(Math.hypot(r-majorRadius,h) - minorRadius);
  };
}

function sampleTriangle(p, a, b, c, distance) {
  const ax=p[a], ay=p[a+1], az=p[a+2];
  const bx=p[b], by=p[b+1], bz=p[b+2];
  const cx=p[c], cy=p[c+1], cz=p[c+2];
  return Math.max(
    distance((ax+bx)/2,(ay+by)/2,(az+bz)/2),
    distance((bx+cx)/2,(by+cy)/2,(bz+cz)/2),
    distance((cx+ax)/2,(cy+ay)/2,(cz+az)/2),
    distance((ax+bx+cx)/3,(ay+by+cy)/3,(az+bz+cz)/3),
  );
}

// A triangular patch at a parametric pole can contain two vertices
// with different UVs but exactly the same XYZ. Only those triangles
// have an edge of length zero. Never weld near neighbours or fill gaps.
export function normalizeCadMesh(kernel, shape, mesh, checkSurface) {
  const { positions:p, indices, faceGroups:groups, faceGroupsIndexed:ids } = mesh;
  const same = (i,j) => p[i]===p[j] && p[i+1]===p[j+1] && p[i+2]===p[j+2];
  let write = 0, sampleMax = 0;
  function process(start, end, distance) {
    for (let i=start; i<end; i+=3) {
      const a=3*indices[i], b=3*indices[i+1], c=3*indices[i+2];
      if (a>=p.length || b>=p.length || c>=p.length) throw new Error('Invalid CAD tessellation index.');
      if (same(a,b) || same(b,c) || same(c,a)) continue;
      if (distance) sampleMax = Math.max(sampleMax,sampleTriangle(p,a,b,c,distance));
      if (write !== i) {
        indices[write]=indices[i];
        indices[write+1]=indices[i+1];
        indices[write+2]=indices[i+2];
      }
      write+=3;
    }
  }
  if (checkSurface) {
    const faces = kernel.getSubShapes(shape,'face');
    try {
      let cursor=0;
      // meshShape emits offsets and lengths into the index buffer.
      // Indexed groups, unlike face hashes, distinguish coincident faces.
      if (!ids?.length || groups?.length !== ids.length*3) throw new Error('Missing CAD face mapping.');
      for (let i=0; i<ids.length; ++i) {
        const start=groups[i*3], count=groups[i*3+1], face=faces[ids[i]];
        if (face == null || start!==cursor || count<=0 || count%3 || start+count>indices.length) {
          throw new Error('Invalid CAD face mapping.');
        }
        cursor+=count;
        process(start,cursor,distanceToSurface(kernel,face));
      }
      if (cursor!==indices.length || !Number.isFinite(sampleMax)) throw new Error('Incomplete CAD surface check.');
    } finally {
      for (const face of faces) kernel.release(face);
    }
  } else process(0,indices.length,null);
  if (!write) throw new Error('CAD shape has no usable triangles.');
  mesh.removedPoles = (indices.length-write)/3;
  if (mesh.removedPoles) mesh.indices = indices.slice(0,write);
  mesh.triangleCount = write/3;
  if (checkSurface) mesh.surfaceSamples = { max:sampleMax, count:mesh.triangleCount*4 };
}

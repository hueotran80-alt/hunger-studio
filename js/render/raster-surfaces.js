import { Box3, Vector3 } from 'three';

const cache = new WeakMap();
const version = a => a?.data?.version ?? a?.version;

// Work from actual triangles. Imported BufferGeometry often no longer has
// primitive parameters, and those on an edited primitive can be stale.
export function solidProfile(mesh) {
  const g = mesh.geometry, p = g?.attributes?.position, index = g?.index;
  if (!p || !index || p.itemSize !== 3 || index.count%3 || p.count > 1024 || index.count > 4096 ||
      mesh.isInstancedMesh || mesh.isBatchedMesh || mesh.isSkinnedMesh ||
      mesh.morphTargetInfluences || g.drawRange.start || g.drawRange.count < index.count) return null;
  const old = cache.get(g);
  if (old && p === old.p && index === old.index &&
      version(p) === old.pv && version(index) === old.iv) return old.result;
  const result = measure(p, index);
  cache.set(g, { p, index, pv: version(p), iv: version(index), result });
  return result;
}

function measure(p, index) {
  const bounds = new Box3().setFromBufferAttribute(p);
  const size = bounds.getSize(new Vector3());
  if (!(Math.min(...size) > 0) || !Number.isFinite(size.length())) return null;
  const eps = Math.min(...size) * 1e-4;
  const a = new Vector3(), b = new Vector3(), c = new Vector3();
  const faces = [0,0,0,0,0,0];
  let box = true;
  for (let i=0; i<index.count; i+=3) {
    a.fromBufferAttribute(p,index.getX(i));
    b.fromBufferAttribute(p,index.getX(i+1));
    c.fromBufferAttribute(p,index.getX(i+2));
    const n = b.sub(a).cross(c.sub(a)).multiplyScalar(.5);
    if (!Number.isFinite(n.lengthSq())) return null;
    if (n.lengthSq() === 0) continue;
    const axis = n.manhattanLength() === Math.abs(n.x) ? 0 :
      n.manhattanLength() === Math.abs(n.y) ? 1 :
      n.manhattanLength() === Math.abs(n.z) ? 2 : -1;
    if (axis < 0) {
      if (Math.abs(n.y) > n.length() * 1e-5) return null;
      box = false;
      continue;
    }
    const forward = n.getComponent(axis) > 0;
    const plane = (forward ? bounds.max : bounds.min).getComponent(axis);
    if (Math.abs(a.getComponent(axis) - plane) > eps) {
      if (axis === 1) return null;
      box = false;
    }
    faces[2*axis + Number(forward)] += Math.abs(n.getComponent(axis));
  }
  const area = faces[2];
  if (!(area > 0) || Math.abs(area - faces[3]) > area*1e-4) return null;
  const spans = [size.y*size.z, size.x*size.z, size.x*size.y];
  box &&= faces.every((v,i) => Math.abs(v-spans[i>>1]) < spans[i>>1]*1e-4);
  const center = bounds.getCenter(new Vector3());
  if (!box) {
    // A missing box face must not be classified as a cylinder. Only accept
    // complete circular caps, not arbitrary polygons of a similar area.
    if (area < spans[1]*.7 || area > spans[1]*Math.PI/4 + eps*eps) return null;
    for (let i=0;i<p.count;i++) {
      a.fromBufferAttribute(p,i).sub(center);
      const radial = Math.hypot(a.x/size.x,a.z/size.z);
      if (radial > 1e-4 && Math.abs(radial-.5) > 1e-4) return null;
    }
  }
  return { bounds, size, center, area, box };
}

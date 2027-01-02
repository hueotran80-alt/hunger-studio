import { Euler, Quaternion } from 'three';

// WBS stores tagged numbers. Three's JSON clone of a Quaternion is an
// array and older Euler clones can have just the isEuler flag left.
function components(input, keys) {
  if (!input || typeof input !== 'object') return null;
  const values = Array.isArray(input) || ArrayBuffer.isView(input) ? Array.from(input) : keys.map(k => input[k] ?? input['_'+k]);
  return values.length === keys.length && values.every(Number.isFinite) ? values : null;
}

function rotation(input) {
  const v = components(input, ['x','y','z','w']);
  if (!v) return null;
  const q = new Quaternion(...v);
  return Number.isFinite(q.lengthSq()) && q.lengthSq() > 0 ? q.normalize() : null;
}

function euler(input) {
  const order = (Array.isArray(input) ? input[3] : input?.order ?? input?._order) ?? 'XYZ';
  const v = components(Array.isArray(input) && input.length === 4 ? input.slice(0,3) : input, ['x','y','z']);
  return v && ['XYZ','XZY','YXZ','YZX','ZXY','ZYX'].includes(order) ? new Euler(...v,order) : null;
}

export function prepareBoneRest(bone) {
  const d = bone.userData;
  if (d.restQuat instanceof Quaternion && Math.abs(d.restQuat.lengthSq()-1) < 1e-12 &&
      d.restEuler instanceof Euler && [d.restEuler.x,d.restEuler.y,d.restEuler.z].every(Number.isFinite) &&
      (!d.restCharQuat || (d.restCharQuat instanceof Quaternion && Math.abs(d.restCharQuat.lengthSq()-1)<1e-12))) return true;
  const angles = euler(d.restEuler);
  const quat = rotation(d.restQuat) || (angles && new Quaternion().setFromEuler(angles));
  // Capture a newly imported rig before its first clip runs. Never infer
  // a replacement rest orientation from a posed bone with damaged metadata.
  if (!quat && (d.restQuat != null || d.restEuler != null)) return false;
  d.restQuat = quat || rotation(bone.quaternion);
  if (!d.restQuat) return false;
  d.restEuler = new Euler().setFromQuaternion(d.restQuat, angles?.order || bone.rotation.order);
  const world = rotation(d.restCharQuat);
  if (world) d.restCharQuat = world;
  else delete d.restCharQuat;
  return true;
}

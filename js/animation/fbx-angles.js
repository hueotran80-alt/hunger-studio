import { Euler, Quaternion } from 'three';

// FBX's XYZ (extrinsic) rotation curves are local ZYX in Three.
// Choose the closer of the two equivalent Euler triples around a pole.
// Unwrapping each axis independently can still take a 180° detour.
export function fbxAngles(q, previous) {
  const {x,y,z,w} = q;
  const m32=2*(y*z+x*w), m33=1-2*(x*x+y*y);
  const c = Math.hypot(m32,m33);
  const pitch = Math.atan2(2*(w*y-x*z),c);
  const roll = c > 1e-9 ? Math.atan2(m32,m33) : previous?.[0] || 0;
  const yaw = c > 1e-9 ? Math.atan2(2*(x*y+z*w),1-2*(y*y+z*z)) :
    Math.atan2(2*(z*w-x*y),1-2*(x*x+z*z)) + Math.sign(pitch)*roll;
  const direct = [roll,pitch,yaw];
  if (!previous) return direct;
  function cost(angles) {
    let d = 0;
    for (let i=0;i<3;i++) {
      const turn = 2*Math.PI;
      angles[i] += turn*Math.round((previous[i]-angles[i])/turn);
      d += (previous[i]-angles[i])**2;
    }
    return d;
  }
  const other = [roll+Math.PI,Math.PI-pitch,yaw+Math.PI];
  return cost(direct) <= cost(other) ? direct : other;
}

// Linear interpolation of Euler angles is not quaternion interpolation.
// Refine only the offending rotation channels, preserving source key times
// and the FBX frame rate. The tolerance is angular, independent of scene units.
const MAX_MIDPOINT_ANGLE = 0.0001; // radians
export function rotationSamples(track, times, tick, reserve) {
  const interpolant = track.createInterpolant();
  const expected = new Quaternion(), linear = new Quaternion(), mid = new Euler(0,0,0,'ZYX');
  const values = [[],[],[]], stamps = [];
  let previous;
  function write(t,angles) {
    const stamp = tick(t);
    if (stamps.length && stamp <= stamps[stamps.length-1]) throw new Error('Animation keys too close for FBX time precision.');
    reserve?.(3);
    for (let i=0;i<3;i++) values[i].push(angles[i]*180/Math.PI);
    stamps.push(stamp);
    previous = angles;
  }
  function evalAt(t) {
    expected.fromArray(interpolant.evaluate(t)).normalize();
    if (!Number.isFinite(expected.lengthSq())) throw new Error('Invalid quaternion in FBX animation.');
    return expected;
  }
  function interval(start,end,depth) {
    const a = previous;
    const b = fbxAngles(evalAt(end),a);
    const t = (start+end)/2;
    if (depth < 10 && Math.fround(start) < Math.fround(t) && Math.fround(t) < Math.fround(end)) {
      mid.set((a[0]+b[0])/2,(a[1]+b[1])/2,(a[2]+b[2])/2,'ZYX');
      if (linear.setFromEuler(mid).angleTo(evalAt(t)) > MAX_MIDPOINT_ANGLE) {
        interval(start,t,depth+1);
        interval(t,end,depth+1);
        return;
      }
    }
    write(end,b);
  }
  write(times[0],fbxAngles(evalAt(times[0])));
  for (let i=1;i<times.length;i++) interval(times[i-1],times[i],0);
  return {values,ticks:BigInt64Array.from(stamps)};
}

import * as THREE from 'three';

// Frame the playback envelope, not only the rest pose. Use a temporary
// mixer and restore the previous state before the viewer starts playback.
export function playbackBounds(root, clip, measure) {
  const box = measure(root);
  if (!clip?.duration) return box;
  const mixer = new THREE.AnimationMixer(root);
  try {
    const action = mixer.clipAction(clip);
    action.setLoop(THREE.LoopOnce,1);
    action.clampWhenFinished = true;
    action.play();
    // Bound startup work regardless of clip duration. Include translation
    // extrema so a short excursion between regular samples isn't missed.
    const times = new Set([0,clip.duration]);
    for (let i=1; i<12; i++) times.add(clip.duration*i/12);
    for (const track of clip.tracks) {
      if (!track.name.endsWith('.position') || track.getValueSize() !== 3) continue;
      for (let k=0; k<3; k++) {
        let min = 0, max = 0;
        for (let i=1; i<track.times.length; i++) {
          const value = track.values[i*3+k];
          if (value < track.values[min*3+k]) min = i;
          if (value > track.values[max*3+k]) max = i;
        }
        times.add(track.times[min]);
        times.add(track.times[max]);
      }
      if (times.size >= 32) break;
    }
    for (const t of [...times].sort((a,b) => a-b)) {
      mixer.setTime(t);
      box.union(measure(root));
    }
    return box;
  } finally {
    mixer.stopAllAction();
    mixer.uncacheRoot(root);
    root.updateWorldMatrix(true,true);
  }
}

// Use depth as well as width/height. For an oblique camera the front
// corners are closer to the lens and can be clipped by an axis-only fit.
export function fitDistance(size, direction, camera, rotate) {
  const half = size.clone().multiplyScalar(.5);
  const v = THREE.MathUtils.degToRad(camera.getEffectiveFOV()) / 2;
  const ty = Math.tan(v) * .89;
  const tx = ty * camera.aspect;
  if (rotate) return half.length() / Math.sin(Math.atan(Math.min(tx,ty)));
  const right = new THREE.Vector3().crossVectors(camera.up,direction).normalize();
  const up = new THREE.Vector3().crossVectors(direction,right);
  let distance = 1e-4;
  for (const x of [-half.x,half.x]) for (const y of [-half.y,half.y]) for (const z of [-half.z,half.z]) {
    const p = new THREE.Vector3(x,y,z);
    distance = Math.max(distance, p.dot(direction) + Math.max(Math.abs(p.dot(right))/tx,Math.abs(p.dot(up))/ty));
  }
  return distance;
}

// Mixers sample the editor nodes in place. A portable document needs the
// original defaults for properties each action owns, not the visible frame.
// Two mixer roots can own different slots of the same mesh. The oldest
// binding of a slot predates any later mixer sampling that same property.
export function playbackRest(timeline) {
  const rest = new Map();
  for (const entry of timeline?.clips?.values() || []) {
    for (const [id, {node,fields}] of entry.rest || []) {
      if (!rest.has(id)) rest.set(id, {node,fields:{}});
      const out = rest.get(id).fields;
      for (const [key,values] of Object.entries(fields)) {
        if (key === 'morphTargetInfluences') {
          const slots = out[key] ??= [];
          values.forEach((v,i) => { slots[i] ??= v; });
        } else out[key] ??= values;
      }
    }
  }
  return rest;
}

export function applyPlaybackRest(copy, binding) {
  if (!binding) return;
  const { fields } = binding;
  for (const key of ['position','quaternion','scale']) {
    if (fields[key]) copy[key].fromArray(fields[key]);
  }
  if (fields.morphTargetInfluences && copy.morphTargetInfluences) {
    Object.assign(copy.morphTargetInfluences, fields.morphTargetInfluences);
  }
  if (copy.matrixAutoUpdate) copy.updateMatrix();
}

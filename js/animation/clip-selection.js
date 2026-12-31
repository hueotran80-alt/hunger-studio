import { PropertyBinding } from 'three';

export function clipTrackBinds(object, track, transforms) {
  try {
    const { nodeName, objectName, propertyName, propertyIndex } = PropertyBinding.parseTrackName(track.name);
    const node = PropertyBinding.findNode(object, nodeName);
    if (transforms && node?.matrixAutoUpdate && !objectName && propertyIndex == null &&
        ['position', 'quaternion', 'scale'].includes(propertyName)) {
      transforms.push([node, propertyName]);
    }
    if (transforms && node?.morphTargetInfluences && !objectName && propertyName === 'morphTargetInfluences') {
      transforms.push([node, propertyName, propertyIndex]);
    }
    return !!node;
  } catch {
    return false;
  }
}

export function firstPlayableClip(object) {
  return object.animations?.find(clip => clip?.tracks?.some(track => clipTrackBinds(object, track)));
}

// The clip belongs to the imported root, even when the viewport picks a
// skinned child. Do not silently switch a different rig in a multi-rig scene.
export function clipOwner(active) {
  for (let node = active; node; node = node.parent) {
    if (node.animations?.length) return node;
  }
  return null;
}

import { AnimationClip, PropertyBinding } from 'three';

// Three, WBS and both export snapshots understand Object3D.uuid. Capture the
// binding while the loader's names are still unique within this asset. Named
// bones stay usable by the retargeter until a detached export is requested.
function reference(track) {
  let path;
  try { path = PropertyBinding.parseTrackName(track.name); } catch { return null; }
  if (path.objectName || !['quaternion','position','scale','morphTargetInfluences'].includes(path.propertyName)) return null;
  return path;
}

export function fitsMorph(node, track, binding) {
  const count = node?.morphTargetInfluences?.length;
  if (!count) return false;
  const i = binding.propertyIndex;
  if (i != null) {
    const index = node.morphTargetDictionary?.[i] ?? Number(i);
    return Number.isInteger(index) && index >= 0 && index < count;
  }
  // GLTFLoader stores both derivatives alongside each cubic-spline value.
  return count * (track.createInterpolant?.isInterpolantFactoryMethodGLTFCubicSpline ? 3 : 1) === track.getValueSize();
}

function rename(track, name, property) {
  const copy = track.clone();
  copy.name = name + track.name.slice(track.name.lastIndexOf('.' + property));
  return copy;
}

export function bindClipTargets(root, clips, {legacy=false, forExport=false} = {}) {
  if (!clips?.length) return [];
  const ids = new Map(), names = new Map();
  root.traverse(node => {
    ids.set(node.uuid,node);
    if (!node.name) return;
    if (!names.has(node.name)) names.set(node.name,[]);
    names.get(node.name).push(node);
  });
  return clips.map(clip => {
    const paths = clip.tracks.map(reference);
    // A sibling explicitly addressed by another track is never a candidate
    // for recovering a missing name from an old project.
    const addressed = new Set(paths.map(p => p?.nodeName));
    let changed = false;
    const tracks = clip.tracks.map((track,i) => {
      const path = paths[i];
      if (!path) return track;
      const {nodeName:name,propertyName:property} = path;
      // A relative path belongs to each playback root. Keep a shared clip
      // relative in WBS and only specialize the detached export copy.
      if (!name && !forExport) return track;
      const morph = property === 'morphTargetInfluences';
      const fits = obj => !morph || fitsMorph(obj,track,path);
      let node = !name ? root : ids.get(name);
      if (!node) {
        let matches = (names.get(name) || []).filter(fits);
        if (!matches.length && legacy && name) {
          matches = [];
          for (const [candidate,group] of names) {
            if (!addressed.has(candidate) && candidate.startsWith(name+'_') && /^_\d+$/.test(candidate.slice(name.length))) {
              matches.push(...group.filter(fits));
            }
          }
        }
        if (matches.length > 1) throw new Error('Ambiguous animation target in '+clip.name+': '+track.name);
        node = matches[0];
      }
      if (morph && !fits(node)) throw new Error('Missing or incompatible morph target in '+clip.name+': '+track.name);
      if (!node) return track;
      const target = node.isBone && !forExport && name !== node.uuid ? node.name : node.uuid;
      if (target === name) return track;
      changed = true;
      return rename(track,target,property);
    });
    if (!changed) return clip;
    const result = new AnimationClip(clip.name,clip.duration,tracks,clip.blendMode);
    result.uuid = clip.uuid;
    return result;
  });
}

// One clip may be shared by two instances. Keep one action, but resolve
// relative targets against each owner before deduplicating its channels.
export function collectBoundClips(owner, library, selected = null) {
  const clips = owner.animations?.filter(c => c?.tracks?.length && (!selected || selected.has(c)));
  if (!clips?.length) return;
  const resolved = bindClipTargets(owner, clips, { forExport:true });
  clips.forEach((original, i) => {
    const prior = library.get(original);
    const next = resolved[i];
    if (!prior) library.set(original,next);
    else if (prior !== next) {
      const names = new Set(prior.tracks.map(t => t.name));
      const extra = next.tracks.filter(t => !names.has(t.name));
      if (extra.length) library.set(original,new AnimationClip(prior.name,prior.duration,
        [...prior.tracks,...extra],prior.blendMode));
    }
  });
}

// Object3D.copy shares animation clips. A duplicate needs a new clip identity
// and references into its own hierarchy, even when the source is then removed.
export function retargetDuplicate(clone, originals) {
  const ids = new Map(), owners = [];
  let i = 0;
  clone.traverse(node => {
    ids.set(originals[i++].uuid,node.uuid);
    if (node.animations?.length) owners.push(node);
  });
  for (const owner of owners) {
    owner.animations = owner.animations.map(original => {
      const clip = original.clone();
      for (const track of clip.tracks) {
        const name = reference(track)?.nodeName;
        if (ids.has(name)) track.name = ids.get(name) + track.name.slice(name.length);
      }
      return clip;
    });
  }
}


// Works on a detached clip or on a newly authored one, never the live library.
export function uniqueClipName(name, used) {
  const base = name || 'Action';
  let i = 1, chosen = base;
  while (used.has(chosen)) chosen = base + '.' + String(i++).padStart(3,'0');
  used.add(chosen);
  return chosen;
}

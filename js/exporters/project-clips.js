import { playbackRest } from '../animation/animation-rest.js';
import { LoopOnce } from 'three';
import { clipTrackBinds, firstPlayableClip } from '../animation/clip-selection.js';
import { bindClipTargets } from '../animation/clip-targets.js';

// A registered scene object has an editor ID. Imported descendants can be
// addressed only by their graph UUID. Index the incoming document *before*
// reparenting, so append never resolves a track against the active scene.
export function projectTrackResolver(root, data) {
  const entries = data.timeline ?? [];
  if (!Array.isArray(entries)) throw new Error('Invalid project timeline.');
  if (!entries.length && !data.animationData) return null;
  const nodes = new Map(), names = new Map();
  const index = (map, key, node) => {
    if (!key) return;
    map.set(key, map.has(key) && map.get(key) !== node ? null : node);
  };
  function visit(node) {
    index(nodes, node.uuid, node);
    index(nodes, node.userData?.id, node);
    index(names, node.name, node);
    node.children?.forEach(visit);
  }
  root.children?.forEach(visit);
  const owners = new Set();
  function checkKeys(list) {
    if (list != null && (!Array.isArray(list) || list.some(k => !Number.isFinite(k?.frame)))) {
      throw new Error('Invalid timeline keyframes.');
    }
  }
  for (const track of entries) {
    const node = nodes.get(track?.objectId);
    if (!node || owners.has(node)) throw new Error('Missing, ambiguous or duplicate timeline track: ' + (track?.name || track?.objectId));
    owners.add(node);
    if (track.boneTracks != null && !Array.isArray(track.boneTracks)) throw new Error('Invalid timeline bone tracks.');
    if (!track.keyframes && !track.boneTracks?.length) throw new Error('Invalid timeline track.');
    checkKeys(track.keyframes);
    const bones = new Set();
    for (const bone of track.boneTracks || []) {
      if (!bone?.boneName || bones.has(bone.boneName)) throw new Error('Invalid timeline bone target.');
      bones.add(bone.boneName);
      checkKeys(bone.positionTrack);
      checkKeys(bone.rotationTrack);
    }
  }
  return (id, name) => (id ? nodes.get(id) : names.get(name)) || null;
}

// Three serializes a library of clips. The selected clip and playback mode
// belong to each instance, including instances sharing the same library.
export function writeClipSelections(graph, timeline) {
  const clips = timeline?.clips;
  const known = new Set(graph.animations?.map(c => c.uuid));
  const rest = playbackRest(timeline);
  function visit(def) {
    const transform = rest.get(def.uuid);
    if (transform?.fields.morphTargetInfluences && def.morphTargetInfluences) {
      // Sparse values only restore the individual shapes driven by this clip.
      Object.assign(def.morphTargetInfluences, transform.fields.morphTargetInfluences);
    }
    if (transform?.node.matrixAutoUpdate && (transform.fields.position || transform.fields.quaternion || transform.fields.scale)) {
      // ObjectLoader accepts either matrix or TRS. Decomposing a sampled
      // float quaternion matrix introduces scale drift at each reopen.
      delete def.matrix;
      for (const k of ['position', 'quaternion', 'scale']) {
        def[k] = transform.fields[k]?.slice() || transform.node[k].toArray();
      }
    }
    const entry = clips?.get(def.uuid);
    const clip = entry?.sourceClip || entry?.clip;
    if (clip) {
      // A baked rig clip can have a mixer but no object.animations entry.
      if (!known.has(clip.uuid)) {
        (graph.animations ??= []).push(clip.toJSON());
        known.add(clip.uuid);
      }
      if (!def.animations?.includes(clip.uuid)) (def.animations ??= []).push(clip.uuid);
      def.studioClip = { uuid: clip.uuid, loop: entry.action.loop !== LoopOnce };
    } else if (def.animations?.length) {
      def.studioClip = null; // explicitly detached, unlike a legacy project
    }
    def.children?.forEach(visit);
  }
  graph.object.children?.forEach(visit);
}

// Resolve before publishing the replacement scene. A missing explicit choice
// is data loss. Old WBS files have no choice and follow the import default.
export function prepareProjectClips(root, graph, sourceVersion) {
  const selections = new Map();
  function collect(def) {
    if (def.studioClip !== undefined) selections.set(def.uuid, def.studioClip);
    def.children?.forEach(collect);
  }
  graph.object.children?.forEach(collect);
  const bindings = [];
  root.traverse(node => {
    if (node === root) return;
    if (node.animations.length) node.animations = bindClipTargets(node,node.animations,{legacy:true});
    const selection = selections.get(node.uuid);
    if (selection === null) return;
    if (selection === undefined) {
      if (!node.animations.length) return;
      if (sourceVersion >= 6) throw new Error('Missing active animation clip selection.');
      const first = firstPlayableClip(node);
      if (first) bindings.push({ node, clip: first, loop: true, usedDefault: node.animations.length > 1 });
      return;
    }
    const clip = node.animations.find(c => c?.uuid === selection.uuid);
    if (typeof selection.uuid !== 'string' || typeof selection.loop !== 'boolean' ||
        !clip?.tracks.some(track => clipTrackBinds(node, track))) {
      throw new Error('Missing or invalid active animation clip.');
    }
    bindings.push({ node, clip, loop: selection.loop });
  });
  return bindings;
}

import * as T from 'three';
import { applyPlaybackRest, playbackRest } from '../animation/animation-rest.js';

// Sample the editor's own curve evaluator, including sparse channels, on
// detached transforms. Running evaluate() on the live timeline also seeks
// unrelated mixers, writes drivers and changes the next undo snapshot.
export function bakeTimeline(timeline, target, { defaults, defaultsOnly = false } = {}) {
  if (!timeline || !(timeline.tracks?.size || timeline.nlaTracks?.size ||
      timeline.driverManager?.drivers?.length)) return null;
  const scope = new Set();
  target?.traverse(node => scope.add(node));
  const rest = defaults || playbackRest(timeline);
  const shadows = new Map(), channels = new Map(), holder = new T.Group();
  const keys = new Set(), fps = timeline.fps || 30;
  let start = timeline.startFrame ?? 0, end = start, fullRange = false, step = false;
  function shadow(source) {
    if (!source) return null;
    if (shadows.has(source)) return shadows.get(source);
    const copy = source.isBone ? new T.Bone() : new T.Object3D();
    shadows.set(source,copy);
    copy.uuid = source.uuid;
    copy.name = source.name;
    copy.userData = {...source.userData};
    copy.rotation.order = source.rotation.order;
    copy.position.copy(source.position);
    copy.quaternion.copy(source.quaternion);
    copy.scale.copy(source.scale);
    copy.morphTargetInfluences = source.morphTargetInfluences?.slice();
    if (source.material) copy.material = {...(Array.isArray(source.material) ? source.material[0] : source.material)};
    for (const k of ['intensity','distance','decay','angle','penumbra','fov','zoom','near','far']) copy[k] = source[k];
    applyPlaybackRest(copy,rest.get(source.uuid));
    holder.add(copy);
    return copy;
  }
  function bones(source) {
    const owner = shadow(source);
    if (!owner.skeleton) {
      const list = source.skeleton?.bones || source.userData?.skeleton?.bones || timeline._extractBones(source);
      owner.skeleton = {bones:list.map(shadow)};
      owner.getObjectByName = name => owner.skeleton.bones.find(b => b.name === name);
    }
    return owner.skeleton.bones;
  }
  function channel(obj,property) {
    if (!obj || !scope.has(obj)) return;
    const field = property === 'rotation' ? 'quaternion' : property;
    if (!['quaternion','scale','position','morphTargetInfluences'].includes(field)) return;
    if (field === 'morphTargetInfluences' && !obj[field]?.length) return;
    const name = obj.uuid + '.' + field;
    if (!channels.has(name)) channels.set(name,{name, node:shadow(obj),field});
  }
  function collect(obj,track,manual) {
    function remember(key) {
      if (!manual) return;
      keys.add(key.frame);
      start = Math.min(start,key.frame);
      end = Math.max(end,key.frame);
      if ((key.interpolation || timeline.defaultInterpolation) === 'constant') step = true;
    }
    for (const k of track.keyframes || []) {
      remember(k);
      for (const prop of ['position','rotation','scale']) if (k[prop]) channel(obj,prop);
    }
    if (Object.values(track.fcurveMeta || {}).some(m => m?.extrapolation && m.extrapolation !== 'constant')) fullRange = true;
    const entries = new Map();
    for (const bt of track.boneTracks?.values() || []) {
      const bone = bt.bone?.parent ? bt.bone : (obj.skeleton?.bones || obj.userData?.skeleton?.bones ||
        timeline._extractBones(obj)).find(b => b.name.toLowerCase() === bt.boneName.toLowerCase());
      if (!bone) throw new Error('Unresolved timeline bone: '+bt.boneName);
      bones(obj);
      entries.set(bt.boneName,{...bt,bone:shadow(bone)});
      for (const k of bt.positionTrack || []) { remember(k); channel(bone,'position'); }
      for (const k of bt.rotationTrack || []) { remember(k); channel(bone,'quaternion'); }
    }
    return entries;
  }

  // Reuse the read-only action library and interpolators. Each mutable
  // target, binding, clip map and driver cache belongs only to this bake.
  const sample = Object.assign(Object.create(timeline),{
    engine:null, sceneManager:null, clips:new Map(), tracks:new Map(),
    nlaTracks:new Map(), _nlaObjectRefs:new Map(), driverManager:null,
  });
  for (const [id,tr] of timeline.tracks || []) {
    if (!tr.object) continue;
    const boneTracks = collect(tr.object,tr,scope.has(tr.object));
    sample.tracks.set(id,{...tr,object:shadow(tr.object),boneTracks});
  }
  for (const [id,list] of timeline.nlaTracks || []) {
    if (!list?.length) continue;
    const obj = timeline._nlaObjectRefs.get(id) || timeline.tracks.get(id)?.object || target.getObjectByProperty('uuid',id);
    if (!obj) continue;
    sample._nlaObjectRefs.set(id,shadow(obj));
    sample.nlaTracks.set(id,list);
    for (const tr of list) {
      if (tr.muted || (!tr.solo && list.some(t => t.solo))) continue;
      for (const strip of tr.strips || []) {
        const action = timeline.getAction(strip.actionId);
        if (!action || strip.muted) continue;
        collect(obj,action,false);
        if (scope.has(obj)) fullRange = true;
      }
    }
  }
  const dm = timeline.driverManager;
  if (dm?.drivers.length) {
    const lookup = new Map();
    function register(id,alt,name,boneName) {
      const src = dm._resolveObject(id,name) || dm._resolveObject(alt,name);
      if (!src) return null;
      if (boneName) bones(src);
      lookup.set(id,shadow(src));
      lookup.set(src.uuid,shadow(src));
      return src;
    }
    const drivers = [];
    for (const d of dm.drivers) {
      if (!d.enabled) continue;
      const obj = register(d.targetUuid,d.targetUserId,d.targetName,d.boneName);
      if (!obj) continue;
      for (const v of d.variables) register(v.objectUuid,v.objectUserId,v.objectName,v.boneName);
      drivers.push({...d,variables:d.variables.map(v=>({...v}))});
      if (scope.has(obj)) {
        channel(d.boneName ? obj.getObjectByName(d.boneName) : obj,d.targetPath.split('.')[0]);
        fullRange = true;
      }
    }
    sample.driverManager = Object.assign(Object.create(dm),{
      drivers, _compiledCache:new Map(), _resolveObject:id => lookup.get(id),
    });
  }
  if (!channels.size) return null;
  // Other actions may not key this same parent. Initialize their common
  // model from the authored start, never the last displayed frame. A mixer
  // with an explicit pre-playback rest pose still owns its original values.
  function rememberStart() {
    for (const {node,field} of channels.values()) {
      if (!rest.has(node.uuid)) rest.set(node.uuid,{fields:{}});
      const {fields} = rest.get(node.uuid);
      if (field === 'morphTargetInfluences') {
        const weights = fields[field] ??= [];
        node[field].forEach((v,i)=>{ weights[i] ??= v; });
      } else fields[field] ??= node[field].toArray();
    }
  }
  if (defaultsOnly) {
    sample.evaluate(start,{localOnly:true});
    rememberStart();
    return null;
  }
  if (fullRange) end = Math.max(end,timeline.endFrame);
  const width = [...channels.values()].reduce((s,{field,node}) =>
    s + (field === 'quaternion' ? 4 : field === 'morphTargetInfluences' ? node[field].length : 3), 0);
  // Refuse an unbounded allocation instead of silently skipping frames.
  if (!Number.isFinite(end-start) || end-start > 1e6 || width*(end-start+keys.size+1)>32*1024*1024) {
    throw new Error('Animation too large to bake safely. Reduce the frame range or selection.');
  }
  if (step) for (const f of [...keys]) {
    // A glTF sampler cannot mix LINEAR and STEP. Keep the left limit
    // immediately before a discontinuity, distinct at Float32 precision.
    if (f > start) keys.add(f - Math.max(1,f-start)*2**-21);
  }
  keys.add(start);
  keys.add(end);
  for (let f=Math.ceil(start); f<end; ++f) keys.add(f);
  const frames = [...keys].sort((a,b)=>a-b);
  const times = Float32Array.from(frames, f => (f-start)/fps);
  const tracks = [];
  for (const c of channels.values()) {
    const rotation = c.field === 'quaternion', morph = c.field === 'morphTargetInfluences';
    c.size = rotation ? 4 : morph ? c.node[c.field].length : 3;
    c.values = new Float32Array(c.size*times.length);
    const Track = rotation ? T.QuaternionKeyframeTrack : morph ? T.NumberKeyframeTrack : T.VectorKeyframeTrack;
    tracks.push(new Track(c.name,times,c.values));
  }
  frames.forEach((f,i) => {
    if (i && times[i] <= times[i-1]) throw new Error('Animation keys too close for float precision.');
    sample.evaluate(f,{localOnly:true});
    if (!i && defaults) rememberStart();
    for (const {node,field,values,size} of channels.values()) {
      const offset = i*size;
      if (field === 'morphTargetInfluences') values.set(node[field],offset);
      else node[field].toArray(values,offset);
      if (field === 'quaternion' && i) {
        let dot = 0;
        for (let k=0;k<4;k++) dot += values[offset+k]*values[offset+k-4];
        if (dot < 0) for (let k=0;k<4;k++) values[offset+k] *= -1;
      }
    }
  });
  if (tracks.some(t => !t.values.every(Number.isFinite))) throw new Error('Non-finite animation value.');
  return new T.AnimationClip('WebBlenderAction', Math.max(times.at(-1),1/fps),tracks);
}

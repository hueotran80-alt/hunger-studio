import { LoopOnce } from 'three';
import { applyPlaybackRest, playbackRest } from './animation-rest.js';

// Keep the animation data by reference. Avoid copying video frames or
// unrelated scene objects into the undo stack.
function capture(target, timeline, player) {
  const active = timeline?.clips.get(target.uuid);
  const rest = playbackRest(timeline);
  const pose = [];
  target.traverse(node => {
    if (!node.isBone && !node.userData?.isVRMNormalizedBone &&
        !node.morphTargetInfluences && !rest.has(node.uuid)) return;
    pose.push({
      node, base:rest.get(node.uuid), position:node.position.clone(),
      rotation:node.quaternion.clone(), scale:node.scale.clone(),
      morph:node.morphTargetInfluences?.slice(),
    });
  });
  const preview = player.currentClip && player.character?.animations?.includes(player.currentClip) ? {
    target:player.character, clip:player.currentClip, time:player.action?.time ?? 0,
    alignment:player.lastAlignment, fps:player._lastFps, face:player._vrmFaceData,
  } : null;
  return {
    library:target.animations.slice(), clip:active?.sourceClip || active?.clip,
    loop:active?.action?.loop !== LoopOnce, pose, preview,
    fps:timeline?.fps, start:timeline?.startFrame, end:timeline?.endFrame, frame:timeline?.currentFrame,
  };
}

function restore(state, target, timeline, player, onReplay) {
  player.dispose();
  player.character = null;
  player.lastAlignment = null;
  timeline?.detachClip(target);
  target.animations = state.library.slice();
  if (timeline) {
    if (timeline.fps !== state.fps) timeline.setFPS(state.fps);
    timeline.setFrameRange(state.start,state.end,false);
  }
  for (const {node,base,position,rotation,scale,morph} of state.pose) {
    node.position.copy(position);
    node.quaternion.copy(rotation);
    node.scale.copy(scale);
    if (morph) Object.assign(node.morphTargetInfluences,morph);
    applyPlaybackRest(node,base);
  }
  const p = state.preview;
  if (p && p.target.animations.includes(p.clip)) {
    player._bindClipToMixer(p.target,p.clip);
    player.pause();
    player.lastAlignment = p.alignment;
    player._lastFps = p.fps;
    player._vrmFaceData = p.face;
  }
  if (state.clip) timeline.attachClip(target,state.clip,{syncRange:false,evaluate:false,loop:state.loop});
  timeline?.seekToFrame(state.frame);
  if (p && p.clip === player.currentClip && p.target === target && (!state.clip || state.clip === p.clip)) player.seek(p.time);
  target.updateMatrixWorld(true);
  onReplay?.(player.character);
  player.engine?.requestRender?.();
}

export function applyMocapTake(player, target, data, options, { syncFps, onReplay } = {}) {
  const timeline = player.timelineEngine;
  const before = capture(target,timeline,player);
  const prior = player.currentClip;
  if (options.revise && (!prior || player.character !== target ||
      !before.library.includes(prior) || (timeline && before.clip !== prior))) {
    return {success:false,error:'Select the current mocap clip before adjusting it.'};
  }

  try {
    const result = player.retarget(target,data,options);
    if (!result.success) {
      if (prior !== player.currentClip || player.character === target || player.action == null) {
        restore(before,target,timeline,player,onReplay);
      }
      return result;
    }
    const clip = player.currentClip;
    if (options.revise) {
      // An alignment slider edits only the active take. Explicit Apply
      // always creates a separate clip, even for the same source video.
      clip.name = prior.name;
      target.animations = before.library.map(c => c === prior ? clip : c);
      result.clipName = clip.name;
    }
    if (timeline) {
      // setFPS emits frameChanged synchronously. Video seeking there can
      // write a sampled pose, so attach and capture the rest first.
      if (!timeline.attachClip(target,clip,{syncRange:false,evaluate:false})) throw new Error('Cannot attach mocap clip.');
      const fps = Number(data.fps);
      if (syncFps && fps > 0 && Number.isFinite(fps)) timeline.setFPS(Math.max(10,Math.min(120,Math.round(fps))));
      const start = timeline.startFrame;
      const end = Math.max(timeline.endFrame,start+Math.ceil(result.duration*timeline.fps));
      timeline.setFrameRange(start,end,false);
      const time = Number.isFinite(options.seekTime) ? options.seekTime : 0;
      timeline.seekToFrame(start+time*timeline.fps);
    }
    if (player.sceneManager?.recordExecutedCommand) {
      const after = capture(target,timeline,player);
      if (after.preview) after.preview.time = options.seekTime || 0;
      const replay = state => restore(state,target,timeline,player,onReplay);
      const bytes = clip.tracks.reduce((s,t) => s+t.times.byteLength+t.values.byteLength,0);
      player.sceneManager.recordExecutedCommand({
        description:options.revise ? 'Adjust mocap take' : 'Add mocap take',
        bytes, execute:()=>replay(after), undo:()=>replay(before),
      });
    }
    return result;
  } catch (error) {
    restore(before,target,timeline,player,onReplay);
    return {success:false,error:error.message};
  }
}

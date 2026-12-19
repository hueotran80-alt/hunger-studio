/**
 * @file agent-timeline.js
 * @description AgentAPI Timeline / F-Curve / NLA / Driver domain adapter (`timeline.*`).
 * Accelerates F-Curve batch evaluation & RDP keyframe decimation via Rust WASM (`mocap_kernel`),
 * under Single Transaction Owner (`TxManager`) with atomic Timeline Undo/Redo & readOnly safety.
 */
import { AgentError } from './agent-core.js';
import {
  invalidArg, assertWritable, requireObject, requireString, requireBool, requireStrictInt,
  requireFiniteNum, requireEnum, normalizeDomainError,
} from './agent-validators.js';
import {
  initMocapKernel, isMocapKernelReady, evalFCurveBatchInWasm, simplifyFCurveRdpInWasm, FCURVE_INTERP_CODE,
} from '../animation/mocap-kernel-bridge.js';
import { HANDLE_TYPES, solveCubicBezierTimeY } from '../core/fcurve-math.js';

const INTERP_MODES = Object.freeze(['linear', 'step', 'constant', 'smooth', 'bezier', 'easeIn', 'easeOut', 'easeInOut']);
const EXTRAP_MODES = Object.freeze(['constant', 'linear', 'cycle', 'cyclic']);
const PLAYBACK_ACTIONS = Object.freeze(['play', 'pause', 'stop', 'seek', 'set_fps', 'set_range', 'set_loop']);
const NLA_OPS = Object.freeze(['create_action', 'assign_action', 'push_to_nla', 'add_track', 'remove_track', 'set_track_state', 'add_strip', 'update_strip', 'remove_strip']);
const DRIVER_OPS = Object.freeze(['add', 'update', 'remove']);

function requireTimeline(ctx, toolId) {
  const tl = ctx.app?.timelineEngine || ctx.sceneManager?.timelineEngine;
  if (!tl) throw new AgentError('E_UNSUPPORTED', 'TimelineEngine is not available.', '', toolId);
  return tl;
}

function jsEvalFCurveBatch(frames, values, interps, handles, queryFrames, extrapMode = 'constant') {
  const nk = frames.length;
  const out = new Float32Array(queryFrames.length);
  if (nk === 0) return out;
  if (nk === 1) { out.fill(values[0]); return out; }
  const t0 = frames[0], tLast = frames[nk - 1], span = tLast - t0;
  for (let qi = 0; qi < queryFrames.length; qi++) {
    let q = queryFrames[qi];
    if ((extrapMode === 'cyclic' || extrapMode === 'cycle') && span > 1e-12 && (q < t0 || q > tLast)) {
      q = t0 + ((((q - t0) % span) + span) % span);
    }
    if (q <= t0) {
      out[qi] = (extrapMode === 'linear' && q < t0 && frames[1] - t0 > 1e-12)
        ? values[0] + ((values[1] - values[0]) / (frames[1] - t0)) * (q - t0) : values[0];
      continue;
    }
    if (q >= tLast) {
      out[qi] = (extrapMode === 'linear' && q > tLast && tLast - frames[nk - 2] > 1e-12)
        ? values[nk - 1] + ((values[nk - 1] - values[nk - 2]) / (tLast - frames[nk - 2])) * (q - tLast) : values[nk - 1];
      continue;
    }
    let lo = 0, hi = nk - 1;
    while (lo + 1 < hi) { const mid = (lo + hi) >> 1; if (frames[mid] <= q) lo = mid; else hi = mid; }
    const dt = frames[hi] - frames[lo];
    const s = dt > 1e-12 ? Math.max(0, Math.min(1, (q - frames[lo]) / dt)) : 0;
    const mode = String(interps[lo] || 'linear').toLowerCase();
    const v0 = values[lo], v1 = values[hi];
    if (mode === 'step' || mode === 'constant') out[qi] = v0;
    else if (mode === 'smooth') out[qi] = v0 + (v1 - v0) * (s * s * (3 - 2 * s));
    else if (mode === 'easein') out[qi] = v0 + (v1 - v0) * (s * s);
    else if (mode === 'easeout') out[qi] = v0 + (v1 - v0) * (1 - (1 - s) * (1 - s));
    else if (mode === 'easeinout') out[qi] = v0 + (v1 - v0) * (s < 0.5 ? 4 * s * s * s : 1 - Math.pow(-2 * s + 2, 3) / 2);
    else if (mode === 'bezier') {
      const has0 = handles && handles.length >= (lo + 1) * 4;
      const has1 = handles && handles.length >= (hi + 1) * 4;
      const outDx = has0 && Number.isFinite(handles[lo * 4 + 2]) ? Math.max(0, handles[lo * 4 + 2]) : dt / 3;
      const outDy = has0 && Number.isFinite(handles[lo * 4 + 3]) ? handles[lo * 4 + 3] : 0;
      const inDx = has1 && Number.isFinite(handles[hi * 4]) ? Math.min(0, handles[hi * 4]) : -dt / 3;
      const inDy = has1 && Number.isFinite(handles[hi * 4 + 1]) ? handles[hi * 4 + 1] : 0;
      out[qi] = solveCubicBezierTimeY(frames[lo], v0, frames[lo] + outDx, v0 + outDy, frames[hi] + inDx, v1 + inDy, frames[hi], v1, q);
    } else out[qi] = v0 + (v1 - v0) * s;
  }
  return out;
}

function jsSimplifyFCurveRdp(frames, values, tolerance) {
  const n = frames.length;
  const keepMask = new Uint8Array(n);
  if (n <= 2) { keepMask.fill(1); return { keptCount: n, keepMask }; }
  keepMask[0] = 1;
  keepMask[n - 1] = 1;
  let keptCount = 2;
  const stack = [[0, n - 1]];
  while (stack.length > 0) {
    const [a, b] = stack.pop();
    if (b <= a + 1) continue;
    const fa = frames[a], fb = frames[b], va = values[a], vb = values[b], span = fb - fa;
    let maxErr = -1, splitIdx = a;
    for (let i = a + 1; i < b; i++) {
      const interp = Math.abs(span) > 1e-12 ? va + (vb - va) * Math.max(0, Math.min(1, (frames[i] - fa) / span)) : va;
      const err = Math.abs(values[i] - interp);
      if (err > maxErr) { maxErr = err; splitIdx = i; }
    }
    if (maxErr > tolerance && splitIdx > a && splitIdx < b) {
      keepMask[splitIdx] = 1;
      keptCount += 1;
      stack.push([a, splitIdx], [splitIdx, b]);
    }
  }
  return { keptCount, keepMask };
}

function summarizeStatus(tl) {
  return {
    available: true,
    playing: Boolean(tl.isPlaying ?? tl.playing),
    currentFrame: tl.currentFrame ?? 0,
    startFrame: tl.startFrame ?? 0,
    endFrame: tl.endFrame ?? 120,
    fps: tl.fps ?? 30,
    loop: Boolean(tl.loop),
    autoKey: Boolean(tl.autoKeyframe),
    defaultInterpolation: tl.defaultInterpolation || 'smooth',
    keyframedObjects: tl.getAllKeyframedObjects?.()?.length || 0,
    actionCount: tl.getActions?.()?.length || 0,
    driverCount: tl.getDrivers?.()?.length || 0,
  };
}

export function createTimelineTools(ctx) {
  return {
    status(reqCtx) {
      reqCtx.assertActive();
      return summarizeStatus(requireTimeline(ctx, 'timeline.status'));
    },

    listKeyframes(reqCtx, agentId, options = {}) {
      reqCtx.assertActive();
      const tl = requireTimeline(ctx, 'timeline.listKeyframes');
      const opts = requireObject(options, 'options', 'timeline.listKeyframes');
      const obj = ctx.node(requireString(agentId, 'agentId', 'timeline.listKeyframes'));
      const keys = tl.getKeyframes?.(obj) || [];
      const boneTracks = tl.getBoneTracks?.(obj);
      const toTriple = (v) => (v == null ? null : (Array.isArray(v) ? [...v] : [v.x ?? 0, v.y ?? 0, v.z ?? 0]));
      return {
        agentId,
        keyframeCount: keys.length,
        keyframes: keys.map((k) => ({
          frame: k.frame,
          interpolation: k.interpolation || tl.defaultInterpolation || 'smooth',
          position: toTriple(k.position),
          rotation: toTriple(k.rotation),
          scale: toTriple(k.scale),
        })),
        boneTrackCount: boneTracks ? (boneTracks.size ?? Object.keys(boneTracks).length) : 0,
        channelFilter: opts.channel || null,
      };
    },

    getCurve(reqCtx, agentId, options = {}) {
      reqCtx.assertActive();
      const tl = requireTimeline(ctx, 'timeline.getCurve');
      const opts = requireObject(options, 'options', 'timeline.getCurve');
      const obj = ctx.node(requireString(agentId, 'agentId', 'timeline.getCurve'));
      const channel = requireString(opts.channel || 'position.y', 'channel', 'timeline.getCurve');
      const boneName = opts.boneName ? String(opts.boneName) : 'auto';
      const data = tl.getFCurvePoints(obj, channel, boneName);
      const extrap = tl.getFCurveExtrapolation(obj, channel, boneName);
      return {
        agentId,
        channel,
        extrapolation: extrap || 'constant',
        pointCount: data?.resolved?.length || 0,
        points: (data?.resolved || []).map((p) => ({
          frame: p.frame, val: p.val, interpolation: p.interpolation, handleType: p.handleType,
          hl: p.hl ? [...p.hl] : null, hr: p.hr ? [...p.hr] : null,
        })),
      };
    },

    async evalCurve(reqCtx, agentId, options = {}) {
      reqCtx.assertActive();
      const tl = requireTimeline(ctx, 'timeline.evalCurve');
      const opts = requireObject(options, 'options', 'timeline.evalCurve');
      const obj = ctx.node(requireString(agentId, 'agentId', 'timeline.evalCurve'));
      const channel = requireString(opts.channel || 'position.y', 'channel', 'timeline.evalCurve');
      const boneName = opts.boneName ? String(opts.boneName) : 'auto';
      if (!Array.isArray(opts.frames) || opts.frames.length === 0 || opts.frames.length > 100000) {
        invalidArg('frames must be a non-empty array of finite numbers (max 100000).', 'timeline.evalCurve');
      }
      const queryFrames = new Float32Array(opts.frames.length);
      for (let i = 0; i < opts.frames.length; i++) {
        queryFrames[i] = requireFiniteNum(opts.frames[i], `frames[${i}]`, undefined, undefined, 'timeline.evalCurve');
      }
      const forceJs = requireBool(opts.forceJs, 'forceJs', 'timeline.evalCurve', false);
      const curve = tl.getFCurvePoints(obj, channel, boneName);
      const pts = curve?.resolved || [];
      if (pts.length === 0) throw new AgentError('E_NOT_FOUND', `No keyframes on channel "${channel}".`, '', 'timeline.evalCurve');
      const extrap = tl.getFCurveExtrapolation(obj, channel, boneName) || 'constant';

      const kFrames = Float32Array.from(pts, (p) => p.frame);
      const kVals = Float32Array.from(pts, (p) => p.val);
      const kInterps = pts.map((p) => p.interpolation || 'linear');
      const kInterpCodes = Uint8Array.from(kInterps, (m) => FCURVE_INTERP_CODE[m] ?? FCURVE_INTERP_CODE[String(m).toLowerCase()] ?? 0);
      const kHandles = new Float32Array(pts.length * 4);
      for (let i = 0; i < pts.length; i++) {
        const hl = pts[i].hl || [-3, 0];
        const hr = pts[i].hr || [3, 0];
        kHandles[i * 4] = hl[0]; kHandles[i * 4 + 1] = hl[1];
        kHandles[i * 4 + 2] = hr[0]; kHandles[i * 4 + 3] = hr[1];
      }

      if (!forceJs) await initMocapKernel().catch(() => {});
      reqCtx.assertActive();
      let values = null;
      let accelBackend = 'js';
      if (!forceJs && isMocapKernelReady()) {
        const wasmOut = evalFCurveBatchInWasm(kFrames, kVals, kInterpCodes, kHandles, queryFrames, extrap);
        if (wasmOut) { values = wasmOut; accelBackend = 'rust-wasm'; }
      }
      if (!values) {
        values = jsEvalFCurveBatch(kFrames, kVals, kInterps, kHandles, queryFrames, extrap);
        accelBackend = 'js';
      }
      return { agentId, channel, extrapolation: extrap, accelBackend, count: values.length, values: Array.from(values) };
    },

    listActions(reqCtx) {
      reqCtx.assertActive();
      const tl = requireTimeline(ctx, 'timeline.listActions');
      const actions = tl.getActions?.() || [];
      return {
        count: actions.length,
        actions: actions.map((a) => ({
          id: a.id || a.name, name: a.name,
          rangeStart: a.rangeStart ?? 0, rangeEnd: a.rangeEnd ?? 0, fakeUser: Boolean(a.fakeUser),
        })),
      };
    },

    listNla(reqCtx, agentId) {
      reqCtx.assertActive();
      const tl = requireTimeline(ctx, 'timeline.listNla');
      const obj = ctx.node(requireString(agentId, 'agentId', 'timeline.listNla'));
      const tracks = tl.getNLATracks?.(obj) || [];
      return {
        agentId,
        trackCount: tracks.length,
        tracks: tracks.map((t) => ({
          id: t.id, name: t.name, muted: Boolean(t.muted), solo: Boolean(t.solo),
          strips: (t.strips || []).map((s) => ({ ...s })),
        })),
      };
    },

    listDrivers(reqCtx, options = {}) {
      reqCtx.assertActive();
      const tl = requireTimeline(ctx, 'timeline.listDrivers');
      const opts = requireObject(options, 'options', 'timeline.listDrivers');
      const obj = opts.agentId ? ctx.node(requireString(opts.agentId, 'agentId', 'timeline.listDrivers')) : null;
      const list = tl.getDrivers?.(obj) || [];
      return { count: list.length, drivers: list.map((d) => ({ ...d, variables: (d.variables || []).map((v) => ({ ...v })) })) };
    },

    async setPlayback(reqCtx, options = {}) {
      assertWritable(reqCtx, 'timeline.setPlayback', 'timeline');
      const opts = requireObject(options, 'options', 'timeline.setPlayback');
      const tl = requireTimeline(ctx, 'timeline.setPlayback');
      const hasOp = opts.op !== undefined || opts.command !== undefined;
      const op = hasOp ? requireEnum(opts.op || opts.command, PLAYBACK_ACTIONS, 'playback op', 'timeline.setPlayback') : null;
      const fps = opts.fps !== undefined ? requireStrictInt(opts.fps, 'fps', 1, 240, 'timeline.setPlayback') : null;
      const startFrame = opts.startFrame !== undefined ? requireStrictInt(opts.startFrame, 'startFrame', 0, 100000, 'timeline.setPlayback') : null;
      const endFrame = opts.endFrame !== undefined ? requireStrictInt(opts.endFrame, 'endFrame', 1, 100000, 'timeline.setPlayback') : null;
      const frame = opts.frame !== undefined ? requireFiniteNum(opts.frame, 'frame', 0, 100000, 'timeline.setPlayback') : null;
      const loop = opts.loop !== undefined ? requireBool(opts.loop, 'loop', 'timeline.setPlayback') : null;
      const autoKey = opts.autoKey !== undefined ? requireBool(opts.autoKey, 'autoKey', 'timeline.setPlayback') : null;
      if (startFrame !== null && endFrame !== null && endFrame <= startFrame) {
        throw invalidArg('endFrame must be greater than startFrame.', 'timeline.setPlayback');
      }
      const hasPatch = fps !== null || startFrame !== null || endFrame !== null || frame !== null || loop !== null || autoKey !== null
        || opts.playing !== undefined || opts.play === true || opts.pause === true || opts.stop === true;
      if (!op && !hasPatch) {
        throw invalidArg('setPlayback requires op or playback fields (frame, fps, startFrame, endFrame, loop, playing).', 'timeline.setPlayback');
      }
      return reqCtx.mutate('timeline.setPlayback', () => {
        if (fps !== null) tl.setFPS?.(fps);
        if (startFrame !== null || endFrame !== null) {
          const s = startFrame ?? (tl.startFrame ?? 0);
          const e = endFrame ?? (tl.endFrame ?? 120);
          if (e <= s) throw invalidArg('endFrame must be greater than startFrame.', 'timeline.setPlayback');
          tl.setFrameRange?.(s, e);
        }
        if (loop !== null) tl.setLoop?.(loop);
        if (autoKey !== null) {
          if (typeof tl.setAutoKeyframe === 'function') tl.setAutoKeyframe(autoKey);
          else tl.autoKeyframe = autoKey;
        }
        if (op === 'play' || opts.play === true || opts.playing === true) tl.play?.();
        else if (op === 'pause' || opts.pause === true || opts.playing === false) tl.pause?.();
        else if (op === 'stop' || opts.stop === true) tl.stop?.();
        if (op === 'seek' || frame !== null) {
          const targetF = requireFiniteNum(frame ?? opts.frame, 'frame', 0, 100000, 'timeline.setPlayback');
          tl.seekToFrame?.(targetF, true);
        }
        ctx.changed();
        return summarizeStatus(tl);
      }, { txMode: 'shallow', captureTimeline: true });
    },

    async insertKeyframe(reqCtx, agentId, options = {}) {
      assertWritable(reqCtx, 'timeline.insertKeyframe', 'timeline');
      const opts = requireObject(options, 'options', 'timeline.insertKeyframe');
      const tl = requireTimeline(ctx, 'timeline.insertKeyframe');
      const obj = ctx.node(requireString(agentId, 'agentId', 'timeline.insertKeyframe'));
      const frame = requireFiniteNum(opts.frame ?? tl.currentFrame ?? 0, 'frame', 0, 100000, 'timeline.insertKeyframe');
      const interp = opts.interpolation ? requireEnum(opts.interpolation, INTERP_MODES, 'interpolation', 'timeline.insertKeyframe') : null;
      const channels = Array.isArray(opts.channels) ? opts.channels.map(String) : ['position', 'rotation', 'scale'];
      return reqCtx.mutate('timeline.insertKeyframe', () => {
        if (opts.channel && opts.value !== undefined) {
          const ch = requireString(opts.channel, 'channel', 'timeline.insertKeyframe');
          const val = requireFiniteNum(opts.value, 'value', undefined, undefined, 'timeline.insertKeyframe');
          tl.insertFCurveKeyframe(obj, ch, frame, val, opts.boneName || 'auto');
          if (interp) tl.updateFCurveKeyframe(obj, ch, frame, { interpolation: interp }, opts.boneName || 'auto');
        } else {
          tl.insertKeyframe(obj, frame, channels, interp || undefined);
        }
        ctx.changed();
        return { agentId, frame, keyframeCount: tl.getKeyframes?.(obj)?.length || 0 };
      }, { txMode: 'shallow', targetObjects: [obj], captureTimeline: true });
    },

    async deleteKeyframe(reqCtx, agentId, options = {}) {
      assertWritable(reqCtx, 'timeline.deleteKeyframe', 'timeline');
      const opts = requireObject(options, 'options', 'timeline.deleteKeyframe');
      const tl = requireTimeline(ctx, 'timeline.deleteKeyframe');
      const obj = ctx.node(requireString(agentId, 'agentId', 'timeline.deleteKeyframe'));
      const frame = requireFiniteNum(opts.frame ?? tl.currentFrame ?? 0, 'frame', 0, 100000, 'timeline.deleteKeyframe');
      return reqCtx.mutate('timeline.deleteKeyframe', () => {
        if (opts.channel) {
          tl.deleteFCurveKeyframe(obj, requireString(opts.channel, 'channel', 'timeline.deleteKeyframe'), frame, opts.boneName || 'auto');
        } else {
          tl.deleteKeyframe(obj, frame, Array.isArray(opts.channels) ? opts.channels : null);
        }
        ctx.changed();
        return { agentId, frame, keyframeCount: tl.getKeyframes?.(obj)?.length || 0 };
      }, { txMode: 'shallow', targetObjects: [obj], captureTimeline: true });
    },

    async updateFCurve(reqCtx, agentId, options = {}) {
      assertWritable(reqCtx, 'timeline.updateFCurve', 'timeline');
      const opts = requireObject(options, 'options', 'timeline.updateFCurve');
      const tl = requireTimeline(ctx, 'timeline.updateFCurve');
      const obj = ctx.node(requireString(agentId, 'agentId', 'timeline.updateFCurve'));
      const channel = requireString(opts.channel, 'channel', 'timeline.updateFCurve');
      const boneName = opts.boneName ? String(opts.boneName) : 'auto';
      const patch = {};
      if (opts.interpolation !== undefined) patch.interpolation = requireEnum(opts.interpolation, INTERP_MODES, 'interpolation', 'timeline.updateFCurve');
      if (opts.value !== undefined) patch.val = requireFiniteNum(opts.value, 'value', undefined, undefined, 'timeline.updateFCurve');
      if (opts.newFrame !== undefined) patch.frame = requireFiniteNum(opts.newFrame, 'newFrame', 0, 100000, 'timeline.updateFCurve');
      if (opts.handleType !== undefined) patch.handleType = requireEnum(opts.handleType, HANDLE_TYPES, 'handleType', 'timeline.updateFCurve');
      const rawExtrap = opts.extrapolation !== undefined ? requireEnum(opts.extrapolation, EXTRAP_MODES, 'extrapolation', 'timeline.updateFCurve') : null;
      const extrap = rawExtrap === 'cyclic' ? 'cycle' : rawExtrap;
      const hasPatch = Object.keys(patch).length > 0;
      if (hasPatch && opts.frame === undefined) {
        throw invalidArg('frame is required when updating keyframe properties.', 'timeline.updateFCurve');
      }
      if (!extrap && !hasPatch) {
        throw invalidArg('updateFCurve requires extrapolation or keyframe fields with frame.', 'timeline.updateFCurve');
      }
      return reqCtx.mutate('timeline.updateFCurve', () => {
        if (extrap && !tl.setFCurveExtrapolation(obj, channel, extrap, boneName)) {
          throw new AgentError('E_NOT_FOUND', `No F-Curve track on "${channel}" for extrapolation update.`, '', 'timeline.updateFCurve');
        }
        if (opts.frame !== undefined && hasPatch) {
          const srcFrame = requireFiniteNum(opts.frame, 'frame', 0, 100000, 'timeline.updateFCurve');
          if (!tl.updateFCurveKeyframe(obj, channel, srcFrame, patch, boneName)) {
            throw new AgentError('E_NOT_FOUND', `Keyframe at frame ${srcFrame} on "${channel}" not found.`, '', 'timeline.updateFCurve');
          }
        }
        ctx.changed();
        return { agentId, channel, extrapolation: tl.getFCurveExtrapolation(obj, channel, boneName) };
      }, { txMode: 'shallow', targetObjects: [obj], captureTimeline: true });
    },

    async simplifyCurve(reqCtx, agentId, options = {}) {
      assertWritable(reqCtx, 'timeline.simplifyCurve', 'timeline');
      const opts = requireObject(options, 'options', 'timeline.simplifyCurve');
      const tl = requireTimeline(ctx, 'timeline.simplifyCurve');
      const obj = ctx.node(requireString(agentId, 'agentId', 'timeline.simplifyCurve'));
      const channel = requireString(opts.channel || 'position.y', 'channel', 'timeline.simplifyCurve');
      const boneName = opts.boneName ? String(opts.boneName) : 'auto';
      const tolerance = requireFiniteNum(opts.tolerance, 'tolerance', 0, 1e6, 'timeline.simplifyCurve', 0.01);
      const forceJs = requireBool(opts.forceJs, 'forceJs', 'timeline.simplifyCurve', false);
      const curve = tl.getFCurvePoints(obj, channel, boneName);
      const pts = curve?.resolved || [];
      if (pts.length === 0) throw new AgentError('E_NOT_FOUND', `No keyframes on channel "${channel}".`, '', 'timeline.simplifyCurve');

      const frames = Float32Array.from(pts, (p) => p.frame);
      const values = Float32Array.from(pts, (p) => p.val);
      if (!forceJs) await initMocapKernel().catch(() => {});
      reqCtx.assertActive();

      let rdp = null;
      let accelBackend = 'js';
      if (!forceJs && isMocapKernelReady()) {
        const wasmRes = simplifyFCurveRdpInWasm(frames, values, tolerance);
        if (wasmRes) { rdp = wasmRes; accelBackend = 'rust-wasm'; }
      }
      if (!rdp) {
        rdp = jsSimplifyFCurveRdp(frames, values, tolerance);
        accelBackend = 'js';
      }

      return reqCtx.mutate('timeline.simplifyCurve', () => {
        let removed = 0;
        for (let i = 0; i < pts.length; i++) {
          if (rdp.keepMask[i] === 0) {
            tl.deleteFCurveKeyframe(obj, channel, pts[i].frame, boneName);
            removed += 1;
          }
        }
        ctx.changed();
        return {
          agentId, channel, tolerance, accelBackend,
          beforeCount: pts.length, afterCount: rdp.keptCount, removedCount: removed,
        };
      }, { txMode: 'shallow', targetObjects: [obj], captureTimeline: true });
    },

    async manageNla(reqCtx, agentId, options = {}) {
      assertWritable(reqCtx, 'timeline.manageNla', 'timeline');
      const opts = requireObject(options, 'options', 'timeline.manageNla');
      const tl = requireTimeline(ctx, 'timeline.manageNla');
      const op = requireEnum(opts.op, NLA_OPS, 'NLA op', 'timeline.manageNla');
      const obj = ctx.node(requireString(agentId, 'agentId', 'timeline.manageNla'));
      return reqCtx.mutate('timeline.manageNla', () => {
        let result;
        if (op === 'create_action') result = tl.createAction(obj, opts.name || null, { cloneCurrent: opts.cloneCurrent !== false, fakeUser: Boolean(opts.fakeUser) });
        else if (op === 'assign_action') {
          result = (opts.actionId === null || opts.actionId === undefined)
            ? (tl.assignAction(obj, null), { unlinked: true })
            : tl.assignAction(obj, opts.actionId);
        }
        else if (op === 'push_to_nla') result = tl.pushActionToNLA(obj, opts.trackName || null);
        else if (op === 'add_track') result = tl.addNLATrack(obj, opts.name || null);
        else if (op === 'remove_track') result = tl.removeNLATrack(obj, requireString(opts.trackId, 'trackId', 'timeline.manageNla'));
        else if (op === 'set_track_state') result = tl.setNLATrackState(obj, requireString(opts.trackId, 'trackId', 'timeline.manageNla'), opts.patch || opts);
        else if (op === 'add_strip') result = tl.addNLAStrip(obj, opts.trackId || null, opts.strip || opts);
        else if (op === 'update_strip') result = tl.updateNLAStrip(obj, requireString(opts.trackId, 'trackId', 'timeline.manageNla'), requireString(opts.stripId, 'stripId', 'timeline.manageNla'), opts.patch || opts);
        else if (op === 'remove_strip') result = tl.removeNLAStrip(obj, requireString(opts.trackId, 'trackId', 'timeline.manageNla'), requireString(opts.stripId, 'stripId', 'timeline.manageNla'));
        if (!result) throw new AgentError('E_TIMELINE_OP', `NLA op "${op}" returned no result (check actionId/trackId/stripId).`, '', 'timeline.manageNla');
        ctx.changed();
        return { agentId, op, result: typeof result === 'object' ? { ...result } : result };
      }, { txMode: 'shallow', targetObjects: [obj], captureTimeline: true });
    },

    async manageDriver(reqCtx, options = {}) {
      assertWritable(reqCtx, 'timeline.manageDriver', 'timeline');
      const opts = requireObject(options, 'options', 'timeline.manageDriver');
      const tl = requireTimeline(ctx, 'timeline.manageDriver');
      const op = requireEnum(opts.op, DRIVER_OPS, 'driver op', 'timeline.manageDriver');
      if (op === 'add' || (op === 'update' && opts.expression !== undefined)) {
        const expr = requireString(opts.expression, 'expression', 'timeline.manageDriver');
        try { tl.validateDriverExpression(expr); } catch (err) {
          throw new AgentError('E_INVALID_ARG', `Invalid driver expression: ${err?.message || err}`, '', 'timeline.manageDriver');
        }
      }
      return reqCtx.mutate('timeline.manageDriver', () => {
        try {
          if (op === 'add') {
            const targetObject = ctx.node(requireString(opts.agentId, 'agentId', 'timeline.manageDriver'));
            const variables = (Array.isArray(opts.variables) ? opts.variables : []).map((v) => ({
              ...v,
              object: v.agentId ? ctx.node(v.agentId) : targetObject,
            }));
            const rec = tl.addDriver({
              targetObject,
              boneName: opts.boneName || null,
              targetPath: requireString(opts.targetPath || 'position.y', 'targetPath', 'timeline.manageDriver'),
              expression: requireString(opts.expression, 'expression', 'timeline.manageDriver'),
              variables,
              enabled: opts.enabled !== false,
            });
            ctx.changed();
            return { op, driver: { ...rec } };
          }
          if (op === 'update') {
            const id = requireString(opts.driverId, 'driverId', 'timeline.manageDriver');
            const rec = tl.updateDriver(id, {
              ...(opts.expression !== undefined ? { expression: opts.expression } : {}),
              ...(opts.enabled !== undefined ? { enabled: requireBool(opts.enabled, 'enabled', 'timeline.manageDriver') } : {}),
              ...(opts.targetPath !== undefined ? { targetPath: requireString(opts.targetPath, 'targetPath', 'timeline.manageDriver') } : {}),
            });
            if (!rec) throw new AgentError('E_NOT_FOUND', `Driver "${id}" not found.`, '', 'timeline.manageDriver');
            ctx.changed();
            return { op, driver: { ...rec } };
          }
          const id = requireString(opts.driverId, 'driverId', 'timeline.manageDriver');
          if (!tl.removeDriver(id)) throw new AgentError('E_NOT_FOUND', `Driver "${id}" not found.`, '', 'timeline.manageDriver');
          ctx.changed();
          return { op, removedDriverId: id };
        } catch (err) {
          throw normalizeDomainError(err, reqCtx, 'E_TIMELINE_OP', 'timeline.manageDriver');
        }
      }, { txMode: 'shallow', captureTimeline: true });
    },
  };
}

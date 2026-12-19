/**
 * @file mcp-motion-dispatch.js
 * @description Decoupled Edge MCP argument validator & command builder for Track 4.5C tools
 * (`studio_timeline_control`, `studio_physics_control`, and `studio_rig_control` in 4.5C-2).
 * Keeps `cloudflare/mcp-endpoint.js` concise and mirrors `mcp_motion_tools.py` 1-to-1.
 */

const TIMELINE_OBJECT_METHODS = Object.freeze({
  list_keyframes: 'timeline.listKeyframes',
  get_curve: 'timeline.getCurve',
  eval_curve: 'timeline.evalCurve',
  list_nla: 'timeline.listNla',
  insert_keyframe: 'timeline.insertKeyframe',
  delete_keyframe: 'timeline.deleteKeyframe',
  update_fcurve: 'timeline.updateFCurve',
  simplify_curve: 'timeline.simplifyCurve',
  manage_nla: 'timeline.manageNla',
});

const PHYSICS_JOINT_TYPES = Object.freeze(['revolute', 'fixed']);

const RIG_OBJECT_METHODS = Object.freeze({
  inspect_weights: 'rig.inspectWeights',
  set_bone_pose: 'rig.setBonePose',
  apply_pose: 'rig.applyPose',
  reset_pose: 'rig.resetPose',
  mirror_pose: 'rig.mirrorPose',
  save_custom_pose: 'rig.saveCustomPose',
  setup_ik: 'rig.setupIK',
  solve_two_bone_ik: 'rig.solveTwoBoneIK',
  normalize_weights: 'rig.normalizeWeights',
  smooth_weights: 'rig.smoothWeights',
  update_spring_bone: 'rig.updateSpringBone',
});

const RIG_ID_ONLY_METHODS = Object.freeze({
  list_bones: 'rig.listBones',
  inspect_spring_bones: 'rig.inspectSpringBones',
  reset_spring_bones: 'rig.resetSpringBones',
});

function isPlainObject(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function requireStrictInt(val, label, lo, hi) {
  if (typeof val !== 'number' || !Number.isInteger(val)) throw new Error(`${label} must be an integer.`);
  if (lo !== undefined && val < lo) throw new Error(`${label} must be >= ${lo}.`);
  if (hi !== undefined && val > hi) throw new Error(`${label} must be <= ${hi}.`);
}

function requireFiniteNum(val, label, lo, hi) {
  if (typeof val !== 'number' || !Number.isFinite(val)) throw new Error(`${label} must be a finite number.`);
  if (lo !== undefined && val < lo) throw new Error(`${label} must be >= ${lo}.`);
  if (hi !== undefined && val > hi) throw new Error(`${label} must be <= ${hi}.`);
}

export function buildMotionMcpCommand(toolName, args, { requireAgentIdArg }) {
  if (toolName === 'studio_timeline_control') {
    const act = String(args.action || 'status').trim().toLowerCase();
    if (args.options !== undefined && args.options !== null && !isPlainObject(args.options)) {
      throw new Error('options must be a JSON object.');
    }
    const opts = args.options ? { ...args.options } : {};
    if (opts.fps !== undefined && opts.fps !== null) requireStrictInt(opts.fps, 'options.fps', 1, 240);
    if (opts.startFrame !== undefined && opts.startFrame !== null) requireStrictInt(opts.startFrame, 'options.startFrame', 0, 100000);
    if (opts.endFrame !== undefined && opts.endFrame !== null) requireStrictInt(opts.endFrame, 'options.endFrame', 1, 100000);
    if (opts.frame !== undefined && opts.frame !== null) requireFiniteNum(opts.frame, 'options.frame', 0, 100000);
    if (opts.tolerance !== undefined && opts.tolerance !== null) requireFiniteNum(opts.tolerance, 'options.tolerance', 0, 1e6);

    if (act === 'status') return { action: 'agent', method: 'timeline.status', args: [] };
    if (act === 'list_actions') return { action: 'agent', method: 'timeline.listActions', args: [] };
    if (act === 'list_drivers') {
      const aid = String(args.agent_id || '').trim() ? requireAgentIdArg(args.agent_id, 'agent_id') : '';
      const payload = aid && !('agentId' in opts) ? { ...opts, agentId: aid } : opts;
      return { action: 'agent', method: 'timeline.listDrivers', args: [payload] };
    }
    if (act === 'set_playback') {
      return { action: 'agent', method: 'timeline.setPlayback', args: [opts] };
    }
    if (act === 'manage_driver') {
      const aid = String(args.agent_id || '').trim() ? requireAgentIdArg(args.agent_id, 'agent_id') : '';
      const payload = aid && !('agentId' in opts) ? { ...opts, agentId: aid } : opts;
      return { action: 'agent', method: 'timeline.manageDriver', args: [payload] };
    }
    const objMethod = TIMELINE_OBJECT_METHODS[act];
    if (!objMethod) throw new Error(`Unknown timeline action '${args.action}'.`);
    const aid = requireAgentIdArg(args.agent_id, 'agent_id');
    if (act === 'list_nla') return { action: 'agent', method: objMethod, args: [aid] };
    return { action: 'agent', method: objMethod, args: [aid, opts] };
  }

  if (toolName === 'studio_physics_control') {
    const act = String(args.action || 'status').trim().toLowerCase();
    if (args.config !== undefined && args.config !== null && !isPlainObject(args.config)) {
      throw new Error('config must be a JSON object.');
    }
    if (args.options !== undefined && args.options !== null && !isPlainObject(args.options)) {
      throw new Error('options must be a JSON object.');
    }
    const cfg = args.config ? { ...args.config } : {};
    const opts = args.options ? { ...args.options } : {};
    const merged = { ...cfg, ...opts };

    if (merged.fps !== undefined && merged.fps !== null) requireStrictInt(merged.fps, 'options.fps', 1, 120);
    if (merged.startFrame !== undefined && merged.startFrame !== null) requireStrictInt(merged.startFrame, 'options.startFrame', 0, 100000);
    if (merged.jointIndex !== undefined && merged.jointIndex !== null) requireStrictInt(merged.jointIndex, 'options.jointIndex', 0);

    if (act === 'status') return { action: 'agent', method: 'physics.status', args: [] };
    if (act === 'configure') return { action: 'agent', method: 'physics.configure', args: [merged] };
    if (act === 'control') return { action: 'agent', method: 'physics.control', args: [merged] };
    if (act === 'step') {
      const stepFrames = opts.frames !== undefined && opts.frames !== null
        ? opts.frames
        : (args.frames !== undefined && args.frames !== null ? args.frames : 30);
      requireStrictInt(stepFrames, 'frames', 1, 300);
      const stepBake = opts.bake !== undefined && opts.bake !== null ? Boolean(opts.bake) : Boolean(args.bake);
      return { action: 'agent', method: 'physics.step', args: [{ frames: stepFrames, bake: stepBake }] };
    }
    if (act === 'bake') {
      const bakePayload = { ...opts };
      if (bakePayload.frames === undefined && args.frames !== undefined && args.frames !== null) {
        bakePayload.frames = args.frames;
      }
      if (bakePayload.frames !== undefined && bakePayload.frames !== null) {
        requireStrictInt(bakePayload.frames, 'frames', 1, 5000);
      }
      return { action: 'agent', method: 'physics.bake', args: [bakePayload] };
    }
    if (act === 'list_joints') {
      const aid = String(args.agent_id || '').trim() ? requireAgentIdArg(args.agent_id, 'agent_id') : '';
      const payload = aid && !('agentId' in opts) ? { ...opts, agentId: aid } : opts;
      return { action: 'agent', method: 'physics.listJoints', args: [payload] };
    }
    if (act === 'set_body') {
      const aid = requireAgentIdArg(args.agent_id, 'agent_id');
      return { action: 'agent', method: 'physics.setBody', args: [aid, merged] };
    }
    if (act === 'remove_body') {
      const aid = requireAgentIdArg(args.agent_id, 'agent_id');
      return { action: 'agent', method: 'physics.removeBody', args: [aid] };
    }
    if (act === 'create_joint') {
      const aid = String(args.agent_id || '').trim() ? requireAgentIdArg(args.agent_id, 'agent_id') : '';
      const payload = { ...opts };
      if (aid && !('ownerId' in payload)) payload.ownerId = aid;
      if (Object.keys(cfg).length > 0 && !('config' in payload)) payload.config = cfg;
      if (!String(payload.ownerId || '').trim() || !String(payload.targetId || '').trim()) {
        throw new Error('ownerId (or agent_id) and options.targetId are required for create_joint.');
      }
      if (payload.type !== undefined && payload.type !== null && !PHYSICS_JOINT_TYPES.includes(payload.type)) {
        throw new Error(`Unsupported joint type '${payload.type}'. Valid: ${PHYSICS_JOINT_TYPES.join(', ')}.`);
      }
      return { action: 'agent', method: 'physics.createJoint', args: [payload] };
    }
    if (act === 'update_joint' || act === 'remove_joint') {
      const aid = String(args.agent_id || '').trim() ? requireAgentIdArg(args.agent_id, 'agent_id') : '';
      const payload = { ...opts };
      if (aid && !('ownerId' in payload)) payload.ownerId = aid;
      if (act === 'update_joint' && Object.keys(cfg).length > 0 && !('config' in payload)) payload.config = cfg;
      if (!String(payload.ownerId || '').trim()) {
        throw new Error(`ownerId (or agent_id) is required for ${act}.`);
      }
      return { action: 'agent', method: act === 'update_joint' ? 'physics.updateJoint' : 'physics.removeJoint', args: [payload] };
    }
    throw new Error(`Unknown physics action '${args.action}'.`);
  }

  if (toolName === 'studio_rig_control') {
    const act = String(args.action || 'status').trim().toLowerCase();
    if (args.options !== undefined && args.options !== null && !isPlainObject(args.options)) {
      throw new Error('options must be a JSON object.');
    }
    const opts = args.options ? { ...args.options } : {};
    if (opts.iterations !== undefined && opts.iterations !== null) requireStrictInt(opts.iterations, 'options.iterations', 1, 32);
    if (opts.sampleCount !== undefined && opts.sampleCount !== null) requireStrictInt(opts.sampleCount, 'options.sampleCount', 0, 64);
    if (opts.jointIndex !== undefined && opts.jointIndex !== null) requireStrictInt(opts.jointIndex, 'options.jointIndex', 0, 10000);
    if (opts.factor !== undefined && opts.factor !== null) requireFiniteNum(opts.factor, 'options.factor', 0, 1);
    if (opts.blend !== undefined && opts.blend !== null) requireFiniteNum(opts.blend, 'options.blend', 0, 1);
    if (opts.ikBlend !== undefined && opts.ikBlend !== null) requireFiniteNum(opts.ikBlend, 'options.ikBlend', 0, 1);
    if (opts.minThreshold !== undefined && opts.minThreshold !== null) requireFiniteNum(opts.minThreshold, 'options.minThreshold', 0, 0.5);

    if (act === 'status') return { action: 'agent', method: 'rig.status', args: [] };
    if (act === 'list_poses') return { action: 'agent', method: 'rig.listPoses', args: [] };
    if (act === 'delete_custom_pose') {
      if (!String(opts.poseKey || opts.key || '').trim()) throw new Error('options.poseKey is required for delete_custom_pose.');
      return { action: 'agent', method: 'rig.deleteCustomPose', args: [opts] };
    }
    if (act === 'set_ik_blend') {
      if (opts.blend === undefined || opts.blend === null) throw new Error('options.blend is required for set_ik_blend.');
      return { action: 'agent', method: 'rig.setIKBlend', args: [opts] };
    }
    if (RIG_ID_ONLY_METHODS[act]) {
      const aid = requireAgentIdArg(args.agent_id, 'agent_id');
      return { action: 'agent', method: RIG_ID_ONLY_METHODS[act], args: [aid] };
    }
    const objMethod = RIG_OBJECT_METHODS[act];
    if (!objMethod) throw new Error(`Unknown rig action '${args.action}'.`);
    const aid = requireAgentIdArg(args.agent_id, 'agent_id');
    return { action: 'agent', method: objMethod, args: [aid, opts] };
  }

  return null;
}

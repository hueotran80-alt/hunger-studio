"""Decoupled Python MCP dispatch helpers for Track 4.5C (Timeline, Physics, Rig).

Mirrors `cloudflare/mcp-motion-dispatch.js` 1-to-1 while keeping `studio_mcp.py` concise.
"""

import math

_TIMELINE_OBJECT_METHODS = {
    "list_keyframes": "timeline.listKeyframes",
    "get_curve": "timeline.getCurve",
    "eval_curve": "timeline.evalCurve",
    "list_nla": "timeline.listNla",
    "insert_keyframe": "timeline.insertKeyframe",
    "delete_keyframe": "timeline.deleteKeyframe",
    "update_fcurve": "timeline.updateFCurve",
    "simplify_curve": "timeline.simplifyCurve",
    "manage_nla": "timeline.manageNla",
}

_PHYSICS_JOINT_TYPES = ("revolute", "fixed")

_RIG_OBJECT_METHODS = {
    "inspect_weights": "rig.inspectWeights",
    "set_bone_pose": "rig.setBonePose",
    "apply_pose": "rig.applyPose",
    "reset_pose": "rig.resetPose",
    "mirror_pose": "rig.mirrorPose",
    "save_custom_pose": "rig.saveCustomPose",
    "setup_ik": "rig.setupIK",
    "solve_two_bone_ik": "rig.solveTwoBoneIK",
    "normalize_weights": "rig.normalizeWeights",
    "smooth_weights": "rig.smoothWeights",
    "update_spring_bone": "rig.updateSpringBone",
}

_RIG_ID_ONLY_METHODS = {
    "list_bones": "rig.listBones",
    "inspect_spring_bones": "rig.inspectSpringBones",
    "reset_spring_bones": "rig.resetSpringBones",
}


def _strict_int(value, label: str, lo=None, hi=None) -> int:
    if isinstance(value, bool) or not isinstance(value, int):
        raise ValueError(f"{label} must be an integer.")
    if lo is not None and value < lo:
        raise ValueError(f"{label} must be >= {lo}.")
    if hi is not None and value > hi:
        raise ValueError(f"{label} must be <= {hi}.")
    return value


def _finite_num(value, label: str, lo=None, hi=None) -> float:
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(float(value)):
        raise ValueError(f"{label} must be a finite number.")
    f = float(value)
    if lo is not None and f < lo:
        raise ValueError(f"{label} must be >= {lo}.")
    if hi is not None and f > hi:
        raise ValueError(f"{label} must be <= {hi}.")
    return f


def build_timeline_dispatch(action: str, agent_id: str, options, require_object, validate_agent_id):
    act = str(action or "status").strip().lower()
    opts = dict(require_object({} if options is None else options, "options"))
    if opts.get("fps") is not None:
        _strict_int(opts["fps"], "options.fps", 1, 240)
    if opts.get("startFrame") is not None:
        _strict_int(opts["startFrame"], "options.startFrame", 0, 100000)
    if opts.get("endFrame") is not None:
        _strict_int(opts["endFrame"], "options.endFrame", 1, 100000)
    if opts.get("frame") is not None:
        _finite_num(opts["frame"], "options.frame", 0, 100000)
    if opts.get("tolerance") is not None:
        _finite_num(opts["tolerance"], "options.tolerance", 0, 1e6)

    if act == "status":
        return "timeline.status", []
    if act == "list_actions":
        return "timeline.listActions", []
    if act == "list_drivers":
        aid = validate_agent_id(agent_id, "agent_id") if str(agent_id or "").strip() else ""
        payload = {**opts, "agentId": aid} if (aid and "agentId" not in opts) else opts
        return "timeline.listDrivers", [payload]
    if act == "set_playback":
        return "timeline.setPlayback", [opts]
    if act == "manage_driver":
        aid = validate_agent_id(agent_id, "agent_id") if str(agent_id or "").strip() else ""
        payload = {**opts, "agentId": aid} if (aid and "agentId" not in opts) else opts
        return "timeline.manageDriver", [payload]
    method = _TIMELINE_OBJECT_METHODS.get(act)
    if not method:
        raise ValueError(f"Unknown timeline action '{action}'.")
    aid = validate_agent_id(agent_id, "agent_id")
    if act == "list_nla":
        return method, [aid]
    return method, [aid, opts]


def build_physics_dispatch(action: str, agent_id: str, config, frames, bake, options, require_object, validate_agent_id):
    act = str(action or "status").strip().lower()
    cfg = dict(require_object({} if config is None else config, "config"))
    opts = dict(require_object({} if options is None else options, "options"))
    merged = {**cfg, **opts}

    if merged.get("fps") is not None:
        _strict_int(merged["fps"], "options.fps", 1, 120)
    if merged.get("startFrame") is not None:
        _strict_int(merged["startFrame"], "options.startFrame", 0, 100000)
    if merged.get("jointIndex") is not None:
        _strict_int(merged["jointIndex"], "options.jointIndex", 0)

    if act == "status":
        return "physics.status", []
    if act == "configure":
        return "physics.configure", [merged]
    if act == "control":
        return "physics.control", [merged]
    if act == "step":
        step_frames = opts["frames"] if opts.get("frames") is not None else (frames if frames is not None else 30)
        _strict_int(step_frames, "frames", 1, 300)
        step_bake = bool(opts["bake"]) if opts.get("bake") is not None else bool(bake)
        return "physics.step", [{"frames": step_frames, "bake": step_bake}]
    if act == "bake":
        bake_payload = dict(opts)
        if "frames" not in bake_payload and frames is not None:
            bake_payload["frames"] = frames
        if bake_payload.get("frames") is not None:
            _strict_int(bake_payload["frames"], "frames", 1, 5000)
        return "physics.bake", [bake_payload]
    if act == "list_joints":
        aid = validate_agent_id(agent_id, "agent_id") if str(agent_id or "").strip() else ""
        payload = {**opts, "agentId": aid} if (aid and "agentId" not in opts) else opts
        return "physics.listJoints", [payload]
    if act == "set_body":
        aid = validate_agent_id(agent_id, "agent_id")
        return "physics.setBody", [aid, merged]
    if act == "remove_body":
        aid = validate_agent_id(agent_id, "agent_id")
        return "physics.removeBody", [aid]
    if act == "create_joint":
        aid = validate_agent_id(agent_id, "agent_id") if str(agent_id or "").strip() else ""
        payload = dict(opts)
        if aid and "ownerId" not in payload:
            payload["ownerId"] = aid
        if cfg and "config" not in payload:
            payload["config"] = cfg
        if not str(payload.get("ownerId") or "").strip() or not str(payload.get("targetId") or "").strip():
            raise ValueError("ownerId (or agent_id) and options.targetId are required for create_joint.")
        if "type" in payload and payload["type"] is not None and payload["type"] not in _PHYSICS_JOINT_TYPES:
            raise ValueError(f"Unsupported joint type '{payload['type']}'. Valid: {', '.join(_PHYSICS_JOINT_TYPES)}.")
        return "physics.createJoint", [payload]
    if act in ("update_joint", "remove_joint"):
        aid = validate_agent_id(agent_id, "agent_id") if str(agent_id or "").strip() else ""
        payload = dict(opts)
        if aid and "ownerId" not in payload:
            payload["ownerId"] = aid
        if act == "update_joint" and cfg and "config" not in payload:
            payload["config"] = cfg
        if not str(payload.get("ownerId") or "").strip():
            raise ValueError(f"ownerId (or agent_id) is required for {act}.")
        return ("physics.updateJoint" if act == "update_joint" else "physics.removeJoint"), [payload]
    raise ValueError(f"Unknown physics action '{action}'.")


def build_rig_dispatch(action: str, agent_id: str, options, require_object, validate_agent_id):
    act = str(action or "status").strip().lower()
    opts = dict(require_object({} if options is None else options, "options"))
    if opts.get("iterations") is not None:
        _strict_int(opts["iterations"], "options.iterations", 1, 32)
    if opts.get("sampleCount") is not None:
        _strict_int(opts["sampleCount"], "options.sampleCount", 0, 64)
    if opts.get("jointIndex") is not None:
        _strict_int(opts["jointIndex"], "options.jointIndex", 0, 10000)
    if opts.get("factor") is not None:
        _finite_num(opts["factor"], "options.factor", 0, 1)
    if opts.get("blend") is not None:
        _finite_num(opts["blend"], "options.blend", 0, 1)
    if opts.get("ikBlend") is not None:
        _finite_num(opts["ikBlend"], "options.ikBlend", 0, 1)
    if opts.get("minThreshold") is not None:
        _finite_num(opts["minThreshold"], "options.minThreshold", 0, 0.5)

    if act == "status":
        return "rig.status", []
    if act == "list_poses":
        return "rig.listPoses", []
    if act == "delete_custom_pose":
        if not str(opts.get("poseKey") or opts.get("key") or "").strip():
            raise ValueError("options.poseKey is required for delete_custom_pose.")
        return "rig.deleteCustomPose", [opts]
    if act == "set_ik_blend":
        if opts.get("blend") is None:
            raise ValueError("options.blend is required for set_ik_blend.")
        return "rig.setIKBlend", [opts]
    if act in _RIG_ID_ONLY_METHODS:
        aid = validate_agent_id(agent_id, "agent_id")
        return _RIG_ID_ONLY_METHODS[act], [aid]
    method = _RIG_OBJECT_METHODS.get(act)
    if not method:
        raise ValueError(f"Unknown rig action '{action}'.")
    aid = validate_agent_id(agent_id, "agent_id")
    return method, [aid, opts]

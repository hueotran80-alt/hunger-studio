"""Decoupled Python MCP dispatch helper for Track 4.5D-1 & 4.7 (Diagnostics, Scene Intel, Repair, LOD, Collections).

Mirrors `cloudflare/mcp-diag-dispatch.js` 1-to-1 while keeping `studio_mcp.py` concise.
"""

import math

_VALID_BUDGET_TIERS = ("mobile", "product", "architecture")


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


def _strict_bool(value, label: str) -> bool:
    if not isinstance(value, bool):
        raise ValueError(f"{label} must be a boolean.")
    return value


def _require_non_empty_str(value, label: str) -> str:
    if not isinstance(value, str) or not value.strip():
        raise ValueError(f"{label} must be a non-empty string.")
    return value.strip()


def _validate_budget_opts(opts: dict):
    if opts.get("tier") is not None and opts["tier"] not in _VALID_BUDGET_TIERS:
        raise ValueError(f"Unsupported tier '{opts['tier']}'.")
    if opts.get("onlyVisible") is not None:
        _strict_bool(opts["onlyVisible"], "options.onlyVisible")
    if opts.get("topN") is not None:
        _strict_int(opts["topN"], "options.topN", 1, 50)


def _validate_viewport(vp):
    if not isinstance(vp, dict):
        raise ValueError("options.viewport must be an object with width and height.")
    bad = [k for k in vp.keys() if k not in ("width", "height")]
    if bad:
        raise ValueError(f"Invalid viewport option: {bad[0]}")
    _strict_int(vp.get("width"), "options.viewport.width", 1, 16384)
    _strict_int(vp.get("height"), "options.viewport.height", 1, 16384)


def _validate_target_ids(val):
    if not isinstance(val, list):
        raise ValueError("options.targetIds must be an array of non-empty strings.")
    for item in val:
        _require_non_empty_str(item, "options.targetIds[]")


_REPAIR_FLAGS = {
    "weld", "removeDegenerate", "preserveUvSeams", "removeSmallIslands",
    "fillSmallHoles", "fixNormals", "forceJs",
}
_COLLECTION_FLAGS = {"visible", "renderable", "holdout"}
_INTEL_COMMON = {
    "onlyVisible", "maxNodes", "maxDepth", "maxBroadphaseComparisons",
    "maxTriangleEvaluations", "maxInstanceEvaluations",
}
_OPTION_KEYS = {
    "diag_budget": {"tier", "onlyVisible"},
    "diag_scene": {"tier", "onlyVisible", "topN"},
    "diag_intel": _INTEL_COMMON | {"tier", "groundY", "contactTolerance", "coplanarTolerance", "cameraId", "viewport", "topAnomalies"},
    "diag_spatial": _INTEL_COMMON | {"targetId", "groundY", "contactTolerance", "coplanarTolerance", "penetrationTolerance", "minCoplanarArea", "maxPairs", "includeNeighbors", "includeSymmetry"},
    "diag_framing": {"targetIds", "onlyVisible", "viewport", "maxObjects", "maxDepth", "maxTriangleEvaluations"},
    "diag_repair_mesh": _REPAIR_FLAGS | {"minIslandVerts", "keepTopN", "maxHoleEdges", "weldTolerance", "degenerateAreaEps"},
    "lod_enable": {"ratios", "distances"},
    "lod_set_detail": {"lockBorders"},
    "collection_create": _COLLECTION_FLAGS | {"color"},
    "collection_set_flags": _COLLECTION_FLAGS | {"color", "excluded", "viewLayerId"},
}
_BOOL_KEYS = _REPAIR_FLAGS | _COLLECTION_FLAGS | {"lockBorders", "excluded", "onlyVisible", "includeNeighbors", "includeSymmetry"}
_INT_BOUNDS = {
    "topN": (1, 50),
    "topAnomalies": (1, 100),
    "maxNodes": (1, 10000),
    "maxDepth": (1, 10000),
    "maxBroadphaseComparisons": (1, 500000),
    "maxTriangleEvaluations": (1, 2000000),
    "maxInstanceEvaluations": (1, 250000),
    "maxPairs": (1, 200),
    "maxObjects": (1, 500),
    "minIslandVerts": (3, 100000),
    "keepTopN": (1, 1000),
    "maxHoleEdges": (3, 32),
}
_NUM_BOUNDS = {
    "groundY": (-1e6, 1e6),
    "contactTolerance": (0.0005, 5.0),
    "coplanarTolerance": (0.0002, 0.2),
    "penetrationTolerance": (0.0005, 1.0),
    "minCoplanarArea": (0.001, 1000.0),
    "weldTolerance": (1e-7, 1.0),
    "degenerateAreaEps": (0.0, 1.0),
}


def _validate_options(act, opts):
    allowed = _OPTION_KEYS.get(act, ())
    for key, value in opts.items():
        if key not in allowed or (value is None and key not in ("color", "cameraId", "targetId")):
            raise ValueError(f"Invalid option: {key}")
        if value is None:
            continue
        if key in _BOOL_KEYS:
            _strict_bool(value, key)
        elif key == "tier":
            if value not in _VALID_BUDGET_TIERS:
                raise ValueError(f"Unsupported tier '{value}'.")
        elif key in _INT_BOUNDS:
            lo, hi = _INT_BOUNDS[key]
            _strict_int(value, f"options.{key}", lo, hi)
        elif key in _NUM_BOUNDS:
            lo, hi = _NUM_BOUNDS[key]
            _finite_num(value, f"options.{key}", lo, hi)
        elif key == "viewport":
            _validate_viewport(value)
        elif key == "targetIds":
            _validate_target_ids(value)
        elif key == "color" and not isinstance(value, str):
            raise ValueError("Invalid color.")
        elif key in ("viewLayerId", "cameraId", "targetId"):
            _require_non_empty_str(value, key)
        elif key in ("ratios", "distances"):
            if not isinstance(value, list) or len(value) != 3:
                raise ValueError(f"Expected three values for {key}")
            a, b, c = (_finite_num(x, key, 0) for x in value)
            valid = 1 >= a >= b >= c > 0 if key == "ratios" else a <= b <= c
            if not valid:
                raise ValueError(f"Invalid LOD {key}")


def build_diag_dispatch(
    action: str,
    agent_id: str,
    collection_id: str,
    view_layer_id: str,
    name: str,
    factor,
    options,
    require_object,
    validate_agent_id,
    camera_id: str = "",
):
    act = str(action or "diag_budget").strip().lower()
    opts = dict(require_object({} if options is None else options, "options"))
    _validate_options(act, opts)

    if camera_id is not None and not isinstance(camera_id, str):
        raise ValueError("camera_id must be a string.")
    raw_cam = camera_id.strip() if isinstance(camera_id, str) else ""
    opt_cam = opts.get("cameraId") or ""
    if raw_cam and opt_cam and raw_cam != opt_cam:
        raise ValueError("Conflicting camera_id and options.cameraId.")
    resolved_cam = raw_cam or opt_cam

    if act == "diag_budget":
        _validate_budget_opts(opts)
        return "diag.budget", [opts]
    if act == "diag_scene":
        _validate_budget_opts(opts)
        return "diag.scene", [opts]
    if act == "diag_intel":
        if resolved_cam:
            opts["cameraId"] = validate_agent_id(resolved_cam, "camera_id")
        return "diag.intel", [opts]
    if act == "diag_spatial":
        raw_aid = agent_id.strip() if isinstance(agent_id, str) else ""
        opt_tid = opts.get("targetId") or ""
        if raw_aid and opt_tid and raw_aid != opt_tid:
            raise ValueError("Conflicting agent_id and options.targetId.")
        if raw_aid or opt_tid:
            opts["targetId"] = validate_agent_id(raw_aid or opt_tid, "agent_id")
        return "diag.spatial", [opts]
    if act == "diag_framing":
        cam_arg = validate_agent_id(resolved_cam, "camera_id") if resolved_cam else None
        return "diag.framing", [cam_arg, opts]
    if act == "diag_mesh":
        return "diag.mesh", [validate_agent_id(agent_id, "agent_id")]
    if act == "diag_repair_mesh":
        return "diag.repairMesh", [validate_agent_id(agent_id, "agent_id"), opts]
    if act == "lod_status":
        raw_id = agent_id.strip() if isinstance(agent_id, str) else ""
        return "lod.status", ([validate_agent_id(raw_id, "agent_id")] if raw_id else [])
    if act == "lod_enable":
        return "lod.enableAutoLOD", [validate_agent_id(agent_id, "agent_id"), opts]
    if act == "lod_set_detail":
        aid = validate_agent_id(agent_id, "agent_id")
        val = _finite_num(factor, "factor", 0.05, 1.0)
        return "lod.setDetail", [aid, val, opts]
    if act == "lod_disable":
        return "lod.disableAutoLOD", [validate_agent_id(agent_id, "agent_id")]
    if act == "collection_tree":
        return "collection.tree", []
    if act == "collection_create":
        col_name = _require_non_empty_str(name, "name")
        parent_id = collection_id.strip() if isinstance(collection_id, str) and collection_id.strip() else ""
        return "collection.create", [col_name, parent_id, opts]
    if act == "collection_rename":
        return "collection.rename", [
            _require_non_empty_str(collection_id, "collection_id"),
            _require_non_empty_str(name, "name"),
        ]
    if act == "collection_remove":
        return "collection.remove", [_require_non_empty_str(collection_id, "collection_id")]
    if act == "collection_move_object":
        return "collection.moveObject", [
            validate_agent_id(agent_id, "agent_id"),
            _require_non_empty_str(collection_id, "collection_id"),
        ]
    if act == "collection_set_flags":
        return "collection.setFlags", [_require_non_empty_str(collection_id, "collection_id"), opts]
    if act == "collection_create_view_layer":
        return "collection.createViewLayer", [_require_non_empty_str(name, "name")]
    if act == "collection_set_active_view_layer":
        return "collection.setActiveViewLayer", [_require_non_empty_str(view_layer_id, "view_layer_id")]
    raise ValueError(f"Unknown diagnostics action '{action}'.")

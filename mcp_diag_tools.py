"""Decoupled Python MCP dispatch helper for Track 4.5D-1 (Diagnostics, Repair, LOD, Collections).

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


_REPAIR_FLAGS = {"weld", "removeDegenerate", "preserveUvSeams", "removeSmallIslands",
                 "fillSmallHoles", "fixNormals", "forceJs"}
_COLLECTION_FLAGS = {"visible", "renderable", "holdout"}
_OPTION_KEYS = {
    "diag_budget": {"tier", "onlyVisible"},
    "diag_scene": {"tier", "onlyVisible", "topN"},
    "diag_repair_mesh": _REPAIR_FLAGS | {"minIslandVerts", "keepTopN", "maxHoleEdges", "weldTolerance", "degenerateAreaEps"},
    "lod_enable": {"ratios", "distances"},
    "lod_set_detail": {"lockBorders"},
    "collection_create": _COLLECTION_FLAGS | {"color"},
    "collection_set_flags": _COLLECTION_FLAGS | {"color", "excluded", "viewLayerId"},
}


def _validate_options(act, opts):
    for key, value in opts.items():
        if key not in _OPTION_KEYS.get(act, ()) or (value is None and key != "color"):
            raise ValueError(f"Invalid option: {key}")
        if key in _REPAIR_FLAGS | _COLLECTION_FLAGS | {"lockBorders", "excluded"}:
            _strict_bool(value, key)
        if key == "color" and value is not None and not isinstance(value, str):
            raise ValueError("Invalid color.")
        if key == "viewLayerId":
            _require_non_empty_str(value, key)
        if key in ("ratios", "distances"):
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
):
    act = str(action or "diag_budget").strip().lower()
    opts = dict(require_object({} if options is None else options, "options"))

    _validate_options(act, opts)
    if act == "diag_budget":
        _validate_budget_opts(opts)
        return "diag.budget", [opts]
    if act == "diag_scene":
        _validate_budget_opts(opts)
        return "diag.scene", [opts]
    if act == "diag_mesh":
        return "diag.mesh", [validate_agent_id(agent_id, "agent_id")]
    if act == "diag_repair_mesh":
        aid = validate_agent_id(agent_id, "agent_id")
        if opts.get("minIslandVerts") is not None:
            _strict_int(opts["minIslandVerts"], "options.minIslandVerts", 3, 100000)
        if opts.get("keepTopN") is not None:
            _strict_int(opts["keepTopN"], "options.keepTopN", 1, 1000)
        if opts.get("maxHoleEdges") is not None:
            _strict_int(opts["maxHoleEdges"], "options.maxHoleEdges", 3, 32)
        if opts.get("weldTolerance") is not None:
            _finite_num(opts["weldTolerance"], "options.weldTolerance", 1e-7, 1.0)
        if opts.get("degenerateAreaEps") is not None:
            _finite_num(opts["degenerateAreaEps"], "options.degenerateAreaEps", 0, 1.0)
        return "diag.repairMesh", [aid, opts]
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
        cid = _require_non_empty_str(collection_id, "collection_id")
        return "collection.setFlags", [cid, opts]
    if act == "collection_create_view_layer":
        return "collection.createViewLayer", [_require_non_empty_str(name, "name")]
    if act == "collection_set_active_view_layer":
        return "collection.setActiveViewLayer", [_require_non_empty_str(view_layer_id, "view_layer_id")]
    raise ValueError(f"Unknown diagnostics action '{action}'.")

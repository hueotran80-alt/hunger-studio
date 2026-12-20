"""Decoupled Python MCP dispatch helper for Track 4.5D-2 (Video & Look-Dev).

Mirrors `cloudflare/mcp-video-dispatch.js` 1-to-1 while keeping `studio_mcp.py` concise.
"""

_VALID_FORMATS = ("webm", "mp4", "auto", "png-sequence")
_VALID_ENGINES = ("raster", "rust", "webgpu")


def _strict_int(value, label: str, lo=None, hi=None) -> int:
    if isinstance(value, bool) or not isinstance(value, int):
        raise ValueError(f"{label} must be an integer.")
    if lo is not None and value < lo:
        raise ValueError(f"{label} must be >= {lo}.")
    if hi is not None and value > hi:
        raise ValueError(f"{label} must be <= {hi}.")
    return value


def _strict_bool(value, label: str) -> bool:
    if not isinstance(value, bool):
        raise ValueError(f"{label} must be a boolean.")
    return value


def _require_non_empty_str(value, label: str) -> str:
    if not isinstance(value, str) or not value.strip():
        raise ValueError(f"{label} must be a non-empty string.")
    return value.strip()


def build_video_lookdev_dispatch(action: str, artifact_id: str, preset: str, contract, options, require_object):
    act = str(action or "video_status").strip().lower()
    opts = dict(require_object({} if options is None else options, "options"))
    has_contract = contract is not None
    if has_contract and not isinstance(contract, dict):
        raise ValueError("contract must be a JSON object.")
    preset_clean = preset.strip() if isinstance(preset, str) else ""

    if act == "video_status":
        return "video.status", []
    if act == "video_probe":
        if opts.get("width") is not None:
            _strict_int(opts["width"], "options.width", 16, 3840)
        if opts.get("height") is not None:
            _strict_int(opts["height"], "options.height", 16, 3840)
        if opts.get("fps") is not None:
            _strict_int(opts["fps"], "options.fps", 1, 120)
        return "video.probe", [opts]
    if act == "video_render":
        if "save_path" in opts:
            raise ValueError("save_path is not supported in studio_video_lookdev.")
        if opts.get("format") is not None and opts["format"] not in _VALID_FORMATS:
            raise ValueError(f"Unsupported format '{opts['format']}'.")
        if opts.get("engine") is not None and opts["engine"] not in _VALID_ENGINES:
            raise ValueError(f"Unsupported engine '{opts['engine']}'.")
        if opts.get("width") is not None:
            _strict_int(opts["width"], "options.width", 16, 3840)
        if opts.get("height") is not None:
            _strict_int(opts["height"], "options.height", 16, 3840)
        if opts.get("fps") is not None:
            _strict_int(opts["fps"], "options.fps", 1, 120)
        if opts.get("startFrame") is not None:
            _strict_int(opts["startFrame"], "options.startFrame", 0, 100000)
        if opts.get("endFrame") is not None:
            _strict_int(opts["endFrame"], "options.endFrame", 0, 100000)
        for key in ("allowWebmFallback", "postProcess", "transparent", "download", "includeAudio", "stepPhysics"):
            if opts.get(key) is not None:
                _strict_bool(opts[key], f"options.{key}")
        return "video.render", [opts]
    if act == "video_discard":
        return "video.discard", [_require_non_empty_str(artifact_id, "artifact_id")]
    if act == "lookdev_presets":
        return "lookdev.presets", []
    if act == "lookdev_read":
        return "lookdev.read", []
    if act == "lookdev_validate":
        target = contract if has_contract else _require_non_empty_str(preset_clean, "preset")
        return "lookdev.validate", [target]
    if act == "lookdev_apply":
        target = contract if has_contract else _require_non_empty_str(preset_clean, "preset")
        for key in ("replace", "selectCamera", "audit"):
            if opts.get(key) is not None:
                _strict_bool(opts[key], f"options.{key}")
        return "lookdev.apply", [target, opts]
    if act == "lookdev_audit":
        if has_contract:
            return "lookdev.audit", [contract]
        return "lookdev.audit", ([preset_clean] if preset_clean else [])
    raise ValueError(f"Unknown video/lookdev action '{action}'.")

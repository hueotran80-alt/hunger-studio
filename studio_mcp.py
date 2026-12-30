#!/usr/bin/env python3
"""
Web Blender Studio - Model Context Protocol (MCP) Server
File: studio_mcp.py

Allows AI assistants (including Antigravity, Claude, ChatGPT) to directly
interact with, inspect, generate, and manipulate 3D scenes in the live
Web Blender Studio browser application.
"""

import sys
import os
import copy
import inspect
import json
import uuid
import base64
import struct
import re
import tempfile
import threading
import time
from contextvars import ContextVar
from functools import partial
import urllib.request
import urllib.error

# Fix Windows stdout encoding
if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
if hasattr(sys.stderr, "reconfigure"):
    sys.stderr.reconfigure(encoding="utf-8", errors="replace")

from mcp.server.mcpserver import MCPServer
try:
    from mcp.types import ImageContent, TextContent
except ImportError:
    class ImageContent(dict):
        def __init__(self, **kwargs):
            super().__init__(**kwargs)
            self.__dict__.update(kwargs)

    class TextContent(dict):
        def __init__(self, **kwargs):
            super().__init__(**kwargs)
            self.__dict__.update(kwargs)

from mcp_motion_tools import build_timeline_dispatch, build_physics_dispatch, build_rig_dispatch
from mcp_diag_tools import build_diag_dispatch
from mcp_video_tools import build_video_lookdev_dispatch
from mcp_cloud_export_tools import BINARY_EXPORT_FORMATS, build_cloud_export_dispatch, validate_export_payload

DEFAULT_SERVER_URL = os.environ.get("STUDIO_SERVER_URL", "http://127.0.0.1:8080").rstrip("/")
DEFAULT_SESSION = os.environ.get("STUDIO_SESSION", "default").strip() or "default"
WORKSPACE_ROOT = os.path.realpath(os.path.dirname(os.path.abspath(__file__)))
PBR_CATALOG_PATH = os.path.join(WORKSPACE_ROOT, '.agents', 'skills', 'hunger-surface-pbr', 'references', 'pbr-archetypes.json')
MCP_CATALOG_DIR = os.path.join(WORKSPACE_ROOT, "js", "agent", "catalog")
MCP_CATALOG_FILES = ("core.json", "material-render.json", "modeling-sculpt-anim.json", "timeline-rig-physics.json", "diagnostics.json", "video-lookdev.json", "cloud-export.json")
ALLOWED_TX_MODES = frozenset(("none", "shallow", "deep", "delta", "staged", "external", "dynamic"))


def _load_shared_mcp_catalog():
    entries = []
    seen = set()
    for rel in MCP_CATALOG_FILES:
        file_path = os.path.join(MCP_CATALOG_DIR, rel)
        with open(file_path, "r", encoding="utf-8") as handle:
            chunk = json.load(handle)
        if not isinstance(chunk, list) or not chunk:
            raise ValueError(f"Invalid MCP catalog chunk: {rel}")
        for item in chunk:
            name = str(item.get("name") or "").strip() if isinstance(item, dict) else ""
            if not name:
                raise ValueError(f"Catalog entry in {rel} missing tool name.")
            if name in seen:
                raise ValueError(f"Duplicate MCP tool name in catalog: {name}")
            seen.add(name)
            policy = item.get("policy") or {}
            if policy.get("txMode") not in ALLOWED_TX_MODES:
                raise ValueError(f"Tool '{name}' has invalid txMode: {policy.get('txMode')}")
            timeout = item.get("timeout") or {}
            def_ms, max_ms = int(timeout.get("defaultMs", 0)), int(timeout.get("maxMs", 0))
            if def_ms < 1000 or max_ms > 120000 or def_ms > max_ms:
                raise ValueError(f"Tool '{name}' has invalid timeout bounds ({def_ms}/{max_ms})")
            entries.append(item)
    return entries


MCP_CATALOG = _load_shared_mcp_catalog()
MCP_TOOL_MAP = {entry["name"]: entry for entry in MCP_CATALOG}
_METHOD_TIMEOUT_MAP = {}
for _entry in MCP_CATALOG:
    _t = _entry.get("timeout") or {}
    for _m in (_entry.get("target") or {}).get("methods") or []:
        _METHOD_TIMEOUT_MAP[_m] = (int(_t.get("defaultMs", 20000)), int(_t.get("maxMs", 120000)))


def get_tool_timeout_ms(name_or_method: str, requested_ms=None) -> int:
    clean = str(name_or_method or "").strip()
    if clean.startswith("agent."):
        clean = clean[len("agent."):]
    contract = MCP_TOOL_MAP.get(clean)
    if contract:
        def_ms = int(contract["timeout"]["defaultMs"])
        max_ms = int(contract["timeout"]["maxMs"])
    else:
        def_ms, max_ms = _METHOD_TIMEOUT_MAP.get(clean, (20000, 120000))
    if requested_ms is None:
        return def_ms
    try:
        val = int(round(float(requested_ms)))
    except (TypeError, ValueError):
        return def_ms
    if val <= 0:
        return def_ms
    return max(1000, min(max_ms, val))


# AnyIO copies the context into the blocking HTTP worker. Keep transport
# metadata out of the public tool schema and isolated across concurrent calls.
_export_context = ContextVar("export_context", default=None)


_STUDIO_GENERATE_3D_DISABLED_PAYLOAD = {
    "ok": False,
    "success": False,
    "code": "E_DISABLED",
    "error": {
        "code": "E_DISABLED",
        "message": "studio_generate_3d is temporarily disabled (E_DISABLED) until Track 4.11 Unified Generative Pipeline.",
    },
}


class _StudioMCPServer(MCPServer):
    async def call_tool(self, name, arguments, context=None):
        if name == "studio_generate_3d":
            from mcp.types import CallToolResult
            return CallToolResult(
                content=[TextContent(type="text", text=json.dumps(_STUDIO_GENERATE_3D_DISABLED_PAYLOAD))],
                isError=True,
                structuredContent=None,
            )
        if name == "studio_diag_control" and isinstance(arguments, dict):
            for key in ("camera_id", "agent_id"):
                if key in arguments and not isinstance(arguments[key], str):
                    from mcp.types import CallToolResult
                    return CallToolResult(isError=True, content=[TextContent(
                        type="text", text=_json_error("E_INVALID_ARG", f"{key} must be a string."))])
        if name != "studio_export_model":
            return await super().call_tool(name, arguments, context)

        # Validate the original JSON, before the SDK parses numeric strings and
        # drops extra fields. Keep the SDK's str success shape for existing clients.
        from anyio import CancelScope, get_cancelled_exc_class, to_thread
        from mcp.types import CallToolResult
        props = MCP_TOOL_MAP[name]["inputSchema"]["properties"]
        # MCPServer passes params.arguments or {}. Distinguish explicit JSON
        # null from omission using the SDK's original validated request params.
        params = getattr(context, "_input_params", None)
        explicit_null = (params is not None and "arguments" in params.model_fields_set
                         and params.arguments is None)
        if explicit_null or not isinstance(arguments, dict) or arguments.keys() - props.keys():
            text = _ExportFailure("E_INVALID_ARG", "Expected supported export arguments.")
        else:
            request_id, stopped = uuid.uuid4().hex, threading.Event()
            token = _export_context.set((request_id, stopped))
            try:
                text = await to_thread.run_sync(partial(studio_export_model, **arguments), abandon_on_cancel=True)
            except get_cancelled_exc_class():
                stopped.set()
                with CancelScope(shield=True):
                    await to_thread.run_sync(partial(_request, "/api/export/cancel",
                                                     {"requestId": request_id}, timeout_s=2))
                raise
            finally:
                _export_context.reset(token)
        failed = isinstance(text, _ExportFailure)
        return CallToolResult(
            content=[TextContent(type="text", text=text)], isError=failed,
            structuredContent=None if failed else {"result": text},
        )


mcp = _StudioMCPServer("hunger-studio")


def _get_studio_token() -> str:
    tok = os.environ.get("STUDIO_TOKEN", "").strip()
    if tok:
        return tok
    token_file = os.path.join(WORKSPACE_ROOT, ".studio_token")
    if os.path.isfile(token_file):
        try:
            with open(token_file, "r", encoding="utf-8") as f:
                return f.read().strip()
        except Exception:
            pass
    return ""


def _resolve_safe_save_path(save_path: str, default_name: str, *, create_parent=True) -> str:
    if not save_path:
        save_path = os.path.join("exports", os.path.basename(default_name))
    candidate = save_path if os.path.isabs(save_path) else os.path.join(WORKSPACE_ROOT, save_path)
    resolved = os.path.realpath(candidate)
    if resolved != WORKSPACE_ROOT and not resolved.startswith(WORKSPACE_ROOT + os.sep):
        raise ValueError(f"save_path must stay inside workspace root ({WORKSPACE_ROOT})")
    parent = os.path.dirname(resolved)
    if parent and create_parent:
        os.makedirs(parent, exist_ok=True)
    return resolved


def _request(endpoint: str, data=None, method="GET", timeout_s=120.0) -> dict:
    url = f"{DEFAULT_SERVER_URL}{endpoint}"
    req_headers = {"Content-Type": "application/json", "User-Agent": "HungerMCP/2.0"}
    token = _get_studio_token()
    if token:
        req_headers["X-Studio-Token"] = token
    if DEFAULT_SESSION:
        req_headers["X-Studio-Session"] = DEFAULT_SESSION
    body = json.dumps(data).encode("utf-8") if data is not None else None
    if data is not None:
        method = "POST"

    req = urllib.request.Request(url, data=body, headers=req_headers, method=method)
    eff_timeout = max(1.0 if endpoint == "/api/export/cancel" else 5.0, min(125.0, float(timeout_s or 120.0)))
    try:
        with urllib.request.urlopen(req, timeout=eff_timeout) as resp:
            return json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as e:
        err_text = e.read().decode("utf-8", errors="replace")
        try:
            result = json.loads(err_text)
        except Exception:
            result = {"success": False, "error": f"HTTP {e.code}: {err_text}"}
        if endpoint == "/api/export" and isinstance(result, dict):
            result["success"] = False
            if e.code in (408, 504):
                result.setdefault("code", "E_TIMEOUT")
        return result
    except Exception as e:
        if endpoint == "/api/export" and isinstance(getattr(e, "reason", e), TimeoutError):
            return {"success": False, "code": "E_TIMEOUT"}
        return {"success": False, "error": f"Connection error: {e}"}


def _json_error(code, message, hint=""):
    return json.dumps({"ok": False, "error": {"code": code, "message": message, "hint": hint, "toolId": None}}, ensure_ascii=False)


def _require_object(value, name):
    if not isinstance(value, dict):
        raise ValueError(f"{name} must be a JSON object.")
    return value


def _load_pbr_catalog():
    try:
        with open(PBR_CATALOG_PATH, "r", encoding="utf-8") as handle:
            catalog = json.load(handle)
        if catalog.get("schemaVersion") != 1 or not isinstance(catalog.get("materials"), dict):
            raise ValueError("Unsupported PBR catalog schema.")
        return catalog
    except (OSError, ValueError, json.JSONDecodeError) as exc:
        raise RuntimeError(f"Cannot load PBR catalog: {exc}") from exc


def _resolve_archetype(archetype_id, finish, overrides):
    catalog = _load_pbr_catalog()
    entry = catalog["materials"].get(archetype_id)
    if not entry:
        raise ValueError(f"Unknown archetype '{archetype_id}'. Use studio_material_catalog.")
    overrides = _require_object({} if overrides is None else overrides, "spec")
    for required in entry.get("requiresOverride", []):
        if required not in overrides:
            raise ValueError(f"Archetype '{archetype_id}' requires spec.{required}.")
    selected_finish = finish or entry.get("defaultFinish")
    finishes = entry.get("roughnessByFinish", {})
    if selected_finish and selected_finish not in finishes:
        raise ValueError(f"Unknown finish '{selected_finish}' for '{archetype_id}': {', '.join(finishes)}")
    spec = {
        key: entry[key]
        for key in ("baseColor", "colorLinear", "metalness", "ior", "clearcoat", "clearcoatRoughness", "transmission", "sheen", "sheenRoughness")
        if key in entry
    }
    if selected_finish:
        spec["roughness"] = finishes[selected_finish]
    if ("baseColor" in overrides or "color" in overrides) and "colorLinear" not in overrides:
        spec.pop("colorLinear", None)
    elif "colorLinear" in overrides and "baseColor" not in overrides and "color" not in overrides:
        spec.pop("baseColor", None)
        spec.pop("color", None)
    spec.update(overrides)
    return spec, selected_finish, entry


@mcp.tool()
def studio_material_catalog() -> str:
    """Return the versioned Hunger PBR archetype catalog and provenance notes."""
    try:
        return json.dumps({"ok": True, "data": _load_pbr_catalog()}, ensure_ascii=False)
    except RuntimeError as exc:
        return _json_error("E_UNAVAILABLE", str(exc), "Restore .agents/skills/hunger-surface-pbr/references/pbr-archetypes.json.")


@mcp.tool()
def studio_material_calibrate(spec: dict, options: dict = None) -> str:
    """Normalize a PBR spec without changing the scene; returns scalar, color-space and capability issues."""
    try:
        _require_object(spec, "spec")
        _require_object({} if options is None else options, "options")
    except ValueError as exc:
        return _json_error("E_INVALID_ARG", str(exc))
    return studio_agent_call("material.calibrate", [spec, options or {}])


@mcp.tool()
def studio_material_apply(target: str, archetype: str = "", finish: str = "", spec: dict = None, slot_index: int = None, options: dict = None) -> str:
    """Apply a calibrated archetype or full PBR spec to a mesh in one undoable agent transaction."""
    if not isinstance(target, str) or not target.strip() or len(target) > 200:
        return _json_error("E_INVALID_ARG", "target must be a non-empty scene agentId.")
    try:
        _require_object({} if spec is None else spec, "spec")
        _require_object({} if options is None else options, "options")
        if archetype:
            resolved, selected_finish, entry = _resolve_archetype(archetype, finish, {} if spec is None else spec)
        else:
            resolved, selected_finish, entry = ({} if spec is None else spec), "", {}
        if not resolved:
            return _json_error("E_INVALID_ARG", "Provide archetype or a non-empty spec.")
        if slot_index is not None and (not isinstance(slot_index, int) or isinstance(slot_index, bool) or slot_index < 0):
            return _json_error("E_INVALID_ARG", "slot_index must be a non-negative integer.")
        apply_options = dict(options or {})
        if slot_index is not None:
            apply_options["slotIndex"] = slot_index
        if archetype and "materialName" not in apply_options:
            apply_options["materialName"] = f"MAT-{archetype}{'_' + selected_finish if selected_finish else ''}"
        result = json.loads(studio_agent_call("material.applySpec", [target.strip(), resolved, apply_options]))
        if isinstance(result, dict) and result.get("ok") and entry.get("unsupported"):
            result.setdefault("data", {}).setdefault("capabilityWarnings", []).extend(entry["unsupported"])
        return json.dumps(result, ensure_ascii=False)
    except json.JSONDecodeError:
        return _json_error("E_DISABLED", "Hunger returned an invalid agent response.", "Open the Studio browser and check the bridge status.")
    except (ValueError, RuntimeError) as exc:
        return _json_error("E_INVALID_ARG", str(exc))


@mcp.tool()
def studio_material_validate(target: str, options: dict = None) -> str:
    """Validate a live mesh material, including color spaces, UVs, physical layers and texture budgets."""
    if not isinstance(target, str) or not target.strip() or len(target) > 200:
        return _json_error("E_INVALID_ARG", "target must be a non-empty scene agentId.")
    try:
        _require_object({} if options is None else options, "options")
    except ValueError as exc:
        return _json_error("E_INVALID_ARG", str(exc))
    return studio_agent_call("material.validate", [target.strip(), options or {}])


@mcp.tool()
def studio_material_ingest(target: str, maps: dict, options: dict = None) -> str:
    """Attach baseColor/normal/roughness/metalness/ao/emissive/height textures in one undoable transaction."""
    if not isinstance(target, str) or not target.strip() or len(target) > 200:
        return _json_error("E_INVALID_ARG", "target must be a non-empty scene agentId.")
    try:
        _require_object(maps, "maps")
        _require_object({} if options is None else options, "options")
        if not maps:
            raise ValueError("maps must not be empty.")
    except ValueError as exc:
        return _json_error("E_INVALID_ARG", str(exc))
    return studio_agent_call("material.ingest", [target.strip(), maps, options or {}])


def _studio_agent_call(method: str, args: list = None, confirm: bool = False) -> str:
    timeout_ms = get_tool_timeout_ms(method)
    req_payload = {
        'method': method,
        'args': [] if args is None else args,
        'timeoutMs': timeout_ms,
        'requestId': uuid.uuid4().hex,
    }
    if confirm is True:
        req_payload['confirm'] = True
    res = _request('/api/agent/call', req_payload, timeout_s=min(125.0, (timeout_ms / 1000.0) + 5.0))
    if not isinstance(res, dict) or not isinstance(res.get('ok'), bool):
        res = {'ok': False, 'error': {
            'code': 'E_DISABLED', 'message': 'Local agent backend is unavailable.',
            'hint': 'Run the local studio server and open the studio browser.', 'toolId': method,
        }}
    return json.dumps(res, ensure_ascii=False)


@mcp.tool()
def studio_agent_call(method: str, args: list = None) -> str:
    """Call a public window.agent method (e.g. scene.tree) with positional args.

    Returns the agent JSON {ok,data} / {ok:false,error} contract unchanged.
    The trusted agent.exec method uses the agent's isolated worker, not legacy DSL eval.
    """
    return _studio_agent_call(method, args)


@mcp.tool()
def studio_list_agent_tools(query: str = "") -> str:
    """Discover available window.agent tools and capability contracts, or search docs by keyword."""
    q = str(query or "").strip()
    if q:
        return studio_agent_call("docs.search", [q])
    res_str = studio_agent_call("caps", [{"summaryOnly": True}])
    try:
        res = json.loads(res_str)
        if isinstance(res, dict) and res.get("ok") and isinstance(res.get("data"), dict):
            data = res["data"]
            tools = data.get("tools") if isinstance(data.get("tools"), list) else []
            summary = {
                "version": data.get("version"),
                "features": data.get("features"),
                "toolCount": len(tools),
                "tools": [
                    {"id": t.get("id"), "summary": t.get("summary")} if isinstance(t, dict) else t
                    for t in tools
                ],
            }
            return json.dumps({"ok": True, "data": summary}, ensure_ascii=False)
    except Exception:
        pass
    return res_str


@mcp.tool()
def studio_execute_dsl(code: str) -> str:
    """
    Execute JavaScript 3D modeling code inside the isolated Hunger 3D Studio Web Worker (agent.exec).
    Unsupported main-thread globals or methods return structured E_UNSUPPORTED errors.
    Available isolated worker globals:
    - studio: Supported mirrored/queued DSL (primitives: addGroup, addCube, addSphere, addPlane,
              addCylinder, addCone, addTorus; CAD & curves: sampleContour, addExtrude, addSweep,
              addLathe, addSurfaceGrid, addLoft, sampleCurve3D, createCurve3D, indexGeometry,
              mergeMeshes, modifyGeometry; instancing & budget: addInstancedMesh, scatterOnCurve,
              scatter, inspectSceneBudget; host-queued: boolean, applyProceduralPBR, exportModel;
              PBR & utils: calibratePBR, validatePBRMaterial, clearScene, setColor, setEmissive, getObject).
    - THREE: Mirrored core Three.js module (without THREE_ADDONS loaders/exporters).
    - scene / $: Mirrored Three.js scene and object lookup helper $(idOrName).
    - agent.scene: Read/select/rename/delete facade (get, tree, find, rename, delete, select).
    Note: Browser main-thread objects and DOM/network APIs are unavailable in this worker boundary; inspect live caps via studio_list_agent_tools.
    """
    t_ms = get_tool_timeout_ms("studio_execute_dsl")
    res = _request("/api/execute", {"code": code, "timeout": t_ms / 1000.0, "requestId": uuid.uuid4().hex}, timeout_s=(t_ms / 1000.0) + 5.0)
    if res.get("success"):
        out = f"Successfully executed in Web Blender Studio: {res.get('message', 'OK')}"
        if res.get("result") is not None:
            out += f"\nResult: {json.dumps(res.get('result'), ensure_ascii=False)}"
        return out
    return f"Execution Error: {res.get('error')}"

@mcp.tool()
def studio_generate_3d(prompt: str) -> str:
    """
    [DISABLED: E_DISABLED until Track 4.11] Temporarily disabled natural-language 3D generation endpoint.
    """
    _ = prompt
    return json.dumps(_STUDIO_GENERATE_3D_DISABLED_PAYLOAD)

@mcp.tool()
def studio_get_scene() -> str:
    """
    Inspect all active 3D meshes, hierarchy, polygon/vertex counts, materials, transforms,
    and active selection in the current Web Blender Studio scene.
    """
    t_ms = get_tool_timeout_ms("studio_get_scene")
    res = _request(f"/api/scene?timeoutMs={t_ms}&requestId={uuid.uuid4().hex}", timeout_s=min(125.0, (t_ms / 1000.0) + 5.0))
    if res.get("success"):
        scene = res.get("scene", {})
        objs = scene.get("objects", [])
        lines = [
            f"=== 3D Scene Overview ({scene.get('totalObjects', 0)} objects) ===",
            f"Active Object: {scene.get('activeObject') or 'None'}",
            ""
        ]
        for o in objs:
            pos = o.get("position", [0, 0, 0])
            g = o.get("geometry") or {}
            m = o.get("material") or {}
            sel = " [SELECTED]" if o.get("selected") else ""
            lines.append(f"- {o.get('name')} ({o.get('type')}){sel}: Pos={pos}, Verts={g.get('vertices', 0)}, Faces={g.get('faces', 0)}, Color={m.get('color', '-')}")
        return "\n".join(lines)
    return f"Error retrieving scene: {res.get('error')}"

def _make_image_response(b64_png: str, meta_payload) -> list:
    text_str = meta_payload if isinstance(meta_payload, str) else json.dumps(meta_payload, ensure_ascii=False)
    items = []
    if b64_png:
        items.append(ImageContent(type="image", data=b64_png, mimeType="image/png"))
    items.append(TextContent(type="text", text=text_str))
    return items


@mcp.tool()
def studio_capture_viewport(save_path: str = ""):
    """
    Capture a high-resolution screenshot of the current 3D viewport in Web Blender Studio.
    Returns both the rendered PNG image directly to vision and saves it to disk.
    """
    t_ms = get_tool_timeout_ms("studio_capture_viewport")
    res = _request(f"/api/screenshot?timeoutMs={t_ms}&requestId={uuid.uuid4().hex}", timeout_s=min(125.0, (t_ms / 1000.0) + 5.0))
    if res.get("success"):
        data_url = res.get("dataUrl", "")
        b64 = data_url.split(",", 1)[1] if "," in data_url else data_url
        img_bytes = base64.b64decode(b64)
        try:
            target_path = _resolve_safe_save_path(save_path, "viewport_capture.png")
        except ValueError as e:
            return f"Screenshot Error: {e}"
        with open(target_path, "wb") as f:
            f.write(img_bytes)
        return _make_image_response(
            b64,
            f"Screenshot successfully captured ({res.get('width')}x{res.get('height')}) and saved to: {target_path}",
        )
    return f"Screenshot Error: {res.get('error')}"

class _ExportFailure(str):
    """Direct callers keep a string; MCP never infers failure from text."""
    def __new__(cls, code, message=None, outcome_unknown=False):
        if not isinstance(code, str) or not re.fullmatch(r"E_[A-Z][A-Z0-9_]{0,47}", code):
            code = "E_EXPORT"
        reason = message or f"Model export failed ({code})."
        raw = json.loads(_json_error(code, f"Export Error: {reason}"))
        if outcome_unknown is True:
            raw["error"]["outcomeUnknown"] = True
        return super().__new__(cls, json.dumps(raw, ensure_ascii=False))


def _validate_glb(data, stats):
    """Check GLB framing and declared lengths before any file is staged."""
    size = len(data)
    if size < 24 or size % 4:
        raise ValueError("Invalid GLB length")
    if isinstance(stats, dict) and any(stats[k] != size for k in ("compressedBytes", "afterBytes") if k in stats):
        raise ValueError("GLB size mismatch")
    magic, version, length, json_size, kind = struct.unpack_from("<4sIII4s", data)
    if (magic != b"glTF" or version != 2 or length != size or kind != b"JSON"
            or not json_size or json_size % 4 or json_size > size - 20):
        raise ValueError("Invalid GLB header")
    doc = json.loads(data[20:20 + json_size].decode("utf-8"))
    asset = doc.get("asset") if isinstance(doc, dict) else None
    if not isinstance(asset, dict) or asset.get("version") != "2.0":
        raise ValueError("Invalid glTF asset")
    buffers = doc.get("buffers", [])
    if not isinstance(buffers, list) or (buffers and not isinstance(buffers[0], dict)):
        raise ValueError("Invalid glTF buffers")
    first = buffers[0] if buffers else None
    required = first.get("byteLength") if first is not None and "uri" not in first else 0
    if type(required) is not int or required < 0:
        raise ValueError("Invalid GLB buffer length")
    binary = False
    offset = 20 + json_size
    while offset < size:
        if size - offset < 8:
            raise ValueError("Truncated GLB chunk")
        length, kind = struct.unpack_from("<I4s", data, offset)
        if length % 4 or length > size - offset - 8 or kind == b"JSON":
            raise ValueError("Invalid GLB chunk")
        if kind == b"BIN\x00":
            if offset != 20 + json_size or not 0 <= length - required <= 3:
                raise ValueError("Invalid BIN length")
            binary = True
        offset += 8 + length
    if required and not binary:
        raise ValueError("Missing BIN chunk")


def _check_export_active(deadline):
    # The MCP SDK runs synchronous tools in AnyIO workers. A cancelled
    # HTTP wait may still finish; it must not publish its response.
    active = _export_context.get()
    if active and active[1].is_set():
        raise InterruptedError("Export cancelled")
    from anyio.from_thread import check_cancelled
    try:
        check_cancelled()
    except RuntimeError:  # Direct Python API, not an AnyIO worker.
        pass
    if time.monotonic() >= deadline:
        raise TimeoutError


@mcp.tool()
def studio_export_model(
    format: str = "glb",
    save_path: str = "",
    compression: str = "none",
    meshopt_level: str = "medium",
    lossy_data_maps: bool = False,
    webp_quality: float = 0.85,
    max_texture_size: int | None = None,
) -> str:
    """
    Export the 3D scene in GLB, GLTF, OBJ, STL, PLY, JSON, FBX, USDZ, 3MF, STEP, BVH, or WBS format through CommandRegistry.runExporter.
    Supports optional GLB compression ('none', 'auto', 'quantize', 'quantize_webp', 'meshopt', 'meshopt_webp') with meshopt_level, lossy_data_maps, webp_quality and max_texture_size.
    If save_path is provided, saves the file to disk.
    """
    props = MCP_TOOL_MAP["studio_export_model"]["inputSchema"]["properties"]
    fmt, comp = format, compression
    if fmt not in props["format"]["enum"]:
        return _ExportFailure("E_INVALID_ARG", "Unsupported export format.")
    if comp not in props["compression"]["enum"] or (fmt != "glb" and comp != "none"):
        return _ExportFailure("E_INVALID_ARG", "Unsupported compression for this format.")
    if meshopt_level not in ("medium", "high"):
        return _ExportFailure("E_INVALID_ARG", "meshopt_level must be medium or high.")
    if type(lossy_data_maps) is not bool:
        return _ExportFailure("E_INVALID_ARG", "lossy_data_maps must be boolean.")
    if type(webp_quality) not in (int, float) or not 0 <= webp_quality <= 1:
        return _ExportFailure("E_INVALID_ARG", "webp_quality must be between 0 and 1.")
    if max_texture_size is not None and (type(max_texture_size) not in (int, float) or not 64 <= max_texture_size <= 4096
            or int(max_texture_size) != max_texture_size):
        return _ExportFailure("E_INVALID_ARG", "max_texture_size must be an integer between 64 and 4096.")
    if not isinstance(save_path, str) or "\0" in save_path:
        return _ExportFailure("E_INVALID_ARG", "Invalid save_path.")
    try:
        target_path = _resolve_safe_save_path(save_path, f"model_export.{fmt}", create_parent=False)
        if os.path.isdir(target_path):
            return _ExportFailure("E_INVALID_ARG", "save_path must be a file.")
    except (ValueError, OSError):
        return _ExportFailure("E_INVALID_ARG", "Invalid workspace save_path.")
    t_ms = get_tool_timeout_ms("studio_export_model")
    deadline = time.monotonic() + t_ms / 1000
    is_binary = fmt in BINARY_EXPORT_FORMATS
    try:
        _check_export_active(deadline)
        active = _export_context.get()
        req_body = {
            "format": fmt, "compression": comp,
            "meshoptLevel": meshopt_level, "lossyDataMaps": lossy_data_maps,
            "webpQuality": webp_quality,
            **({"maxTextureSize": int(max_texture_size)} if max_texture_size is not None else {}),
            "timeoutMs": t_ms, "requestId": active[0] if active else uuid.uuid4().hex,
        }
        if fmt in ("stl", "ply"):
            req_body["binary"] = False
        res = _request("/api/export", req_body, timeout_s=t_ms / 1000)
        _check_export_active(deadline)
        if not isinstance(res, dict):
            return _ExportFailure("E_EXPORT", "Invalid bridge response.")
        if res.get("success") is not True or res.get("ok") is False or res.get("error"):
            error = res.get("error")
            code = error.get("code") if isinstance(error, dict) else None
            msg = error.get("message") if isinstance(error, dict) and isinstance(error.get("message"), str) else ""
            return _ExportFailure(
                code or res.get("code"),
                msg,
                outcome_unknown=bool(isinstance(error, dict) and error.get("outcomeUnknown") is True),
            )
        content = res.get("content")
        if (not isinstance(content, str) or not content or res.get("format", fmt) != fmt
                or res.get("isBase64") is not is_binary):
            return _ExportFailure("E_EXPORT", "Invalid export payload.")
        # 24 MiB raw binary expands to 32 MiB base64. Text has a 32 MiB UTF-8 limit.
        if len(content) > 32 * 1024 * 1024:
            return _ExportFailure("E_TOO_LARGE", "Export exceeds transport budget.")
        if is_binary and (len(content) % 4 or content.endswith("===")):
            return _ExportFailure("E_EXPORT", "Invalid export payload.")
        data = base64.b64decode(content, validate=True) if is_binary else content.encode("utf-8")
        try:
            if len(data) > (24 if is_binary else 32) * 1024 * 1024:
                return _ExportFailure("E_TOO_LARGE", "Export exceeds transport budget.")
            validate_export_payload(fmt, data, res.get("compressionStats"), glb_validator=_validate_glb)
        except (ValueError, json.JSONDecodeError, UnicodeDecodeError):
            return _ExportFailure("E_EXPORT", "Invalid export payload.")
        size_kb = len(data) / 1024
        msg = f"Successfully exported {fmt.upper()} model ({size_kb:.1f} KB) to: {target_path}"
        stats = res.get("compressionStats")
        if isinstance(stats, dict) and stats:
            orig = stats.get("rawBytes")
            if orig is None:
                orig = stats.get("originalBytes") if stats.get("originalBytes") is not None else stats.get("beforeBytes")
            comp_bytes = stats.get("compressedBytes") if stats.get("compressedBytes") is not None else stats.get("afterBytes")
            saved_pct = stats.get("savedPct") if stats.get("savedPct") is not None else stats.get("savingsPct")
            if orig and comp_bytes is not None and saved_pct is None:
                try:
                    saved_pct = (1.0 - float(comp_bytes) / float(orig)) * 100.0
                except (TypeError, ValueError, ZeroDivisionError):
                    saved_pct = None
            details = []
            if comp != "none":
                details.append(f"compression={comp}")
            if saved_pct is not None:
                details.append(f"saved {float(saved_pct):.1f}%")
            if orig is not None and comp_bytes is not None:
                details.append(f"{orig} -> {comp_bytes} B")
            msg += f" ({', '.join(details)})" if details else f" | compressionStats: {json.dumps(stats, ensure_ascii=False)}"
        # Stage on the same filesystem. Only publish at the final liveness
        # check, so cancellation or a failed write preserves any previous file.
        _check_export_active(deadline)
        parent = os.path.dirname(target_path)
        os.makedirs(parent, exist_ok=True)
        _check_export_active(deadline)
        staged = tempfile.NamedTemporaryFile(dir=parent, delete=False)
        try:
            with staged:
                _check_export_active(deadline)
                staged.write(data)
            _check_export_active(deadline)
            os.replace(staged.name, target_path)
        finally:
            if os.path.exists(staged.name):
                os.unlink(staged.name)
        return msg
    except TimeoutError:
        return _ExportFailure("E_TIMEOUT", "Export deadline exceeded.")
    except (OSError, ValueError, TypeError, OverflowError, RecursionError):
        return _ExportFailure("E_EXPORT", "Could not decode or save the exported model.")

@mcp.tool()
def studio_select_object(name: str) -> str:
    """
    Select a specific 3D object by its name or ID in the Web Blender Studio viewport.
    """
    t_ms = get_tool_timeout_ms("studio_select_object")
    res = _request("/api/select", {"name": name, "timeoutMs": t_ms, "requestId": uuid.uuid4().hex}, timeout_s=min(125.0, (t_ms / 1000.0) + 5.0))
    if res.get("success"):
        return f"Object '{res.get('selected')}' is now selected in 3D viewport."
    return f"Select Error: {res.get('error')}"

@mcp.tool()
def studio_clear_scene(confirm: bool = False) -> str:
    """
    Clear all objects and reset the 3D scene in Web Blender Studio.
    """
    t_ms = get_tool_timeout_ms("studio_clear_scene")
    res = _request("/api/clear", {"confirm": bool(confirm), "timeoutMs": t_ms, "requestId": uuid.uuid4().hex}, timeout_s=(t_ms / 1000.0) + 5.0)
    if res.get("success"):
        return "Web Blender Studio 3D scene has been cleared."
    return f"Clear Error: {res.get('error')}"


def _validate_agent_id(value: str, field: str = "agent_id") -> str:
    if not isinstance(value, str) or not value.strip() or len(value) > 200:
        raise ValueError(f"{field} must be a non-empty scene agentId.")
    return value.strip()


@mcp.tool()
def studio_material_set(target: str, patch: dict) -> str:
    """Update live PBR material properties (including thickness and thinWalled) on a mesh."""
    try:
        tid = _validate_agent_id(target, "target")
        _require_object(patch, "patch")
        if not patch:
            raise ValueError("patch must not be empty.")
    except ValueError as exc:
        return _json_error("E_INVALID_ARG", str(exc))
    return studio_agent_call("material.set", [tid, patch])


@mcp.tool()
def studio_camera_list() -> str:
    """List all scene cameras with active/view state, position, optics, and clip planes."""
    return studio_agent_call("camera.list", [])


@mcp.tool()
def studio_camera_create(options: dict = None) -> str:
    """Create a scene camera object with optional position, target, lens, sensor, and DOF settings."""
    try:
        opts = _require_object({} if options is None else options, "options")
    except ValueError as exc:
        return _json_error("E_INVALID_ARG", str(exc))
    return studio_agent_call("camera.create", [opts])


@mcp.tool()
def studio_camera_frame(agent_id: str, target_ids: list = None, options: dict = None) -> str:
    """Position and aim a scene camera to frame target objects or current selection."""
    try:
        cid = _validate_agent_id(agent_id, "agent_id")
        if target_ids is not None and not isinstance(target_ids, list):
            raise ValueError("target_ids must be a list of agentIds.")
        clean_targets = []
        for idx, tid in enumerate(target_ids or []):
            if not isinstance(tid, str) or not tid.strip():
                raise ValueError(f"target_ids[{idx}] must be a non-empty scene agentId.")
            clean_targets.append(tid.strip())
        opts = _require_object({} if options is None else options, "options")
    except ValueError as exc:
        return _json_error("E_INVALID_ARG", str(exc))
    if not clean_targets:
        target_arg = None
    elif len(clean_targets) == 1:
        target_arg = clean_targets[0]
    else:
        target_arg = clean_targets
    return studio_agent_call("camera.frame", [cid, target_arg, opts])


@mcp.tool()
def studio_render_pathtrace(
    samples: int = 32,
    width: int = 0,
    height: int = 0,
    scale: float = 0.5,
    denoise: bool = True,
    engine: str = "auto",
    tonemap: str = "auto",
    save_path: str = "",
):
    """Render a Cycles-style path-traced frame (WebGPU or Rust CPU WASM) and save the PNG output."""
    try:
        target_path = _resolve_safe_save_path(save_path, "pathtrace_render.png")
    except ValueError as exc:
        return _json_error("E_INVALID_ARG", str(exc))
    opts = {
        "samples": int(samples),
        "scale": float(scale),
        "denoise": bool(denoise),
        "engine": str(engine or "auto"),
        "tonemap": str(tonemap or "auto"),
    }
    if int(width) > 0 and int(height) > 0:
        opts["width"] = int(width)
        opts["height"] = int(height)
    res_str = studio_agent_call("render.pathtrace", [opts])
    try:
        res = json.loads(res_str)
    except Exception:
        return res_str
    if not isinstance(res, dict) or not res.get("ok"):
        return res_str
    data = res.get("data") if isinstance(res.get("data"), dict) else {}
    data_url = str(data.get("dataUrl") or "")
    saved_path = None
    b64 = ""
    if data_url:
        b64 = data_url.split(",", 1)[1] if "," in data_url else data_url
        img_bytes = base64.b64decode(b64)
        with open(target_path, "wb") as f:
            f.write(img_bytes)
        saved_path = target_path
    summary = {
        "ok": True,
        "data": {
            "width": data.get("width", width if width > 0 else None),
            "height": data.get("height", height if height > 0 else None),
            "samples": data.get("samples", opts["samples"]),
            "engine": data.get("engine", opts["engine"]),
            "tonemap": data.get("tonemap", opts["tonemap"]),
            "ms": data.get("ms"),
            "saved_path": saved_path,
        },
    }
    if b64:
        return _make_image_response(b64, summary)
    return json.dumps(summary, ensure_ascii=False)


@mcp.tool()
def studio_set_lookdev(
    shading_mode: str = "",
    raster_preset: str = "",
    false_color: bool = None,
    fast_orbit: bool = None,
) -> str:
    """Configure viewport shading mode and/or Look-Dev raster preset, false color, and fast orbit."""
    shading = str(shading_mode or "").strip()
    lookdev_opts = {}
    if str(raster_preset or "").strip():
        lookdev_opts["preset"] = str(raster_preset).strip()
    if false_color is not None:
        lookdev_opts["falseColor"] = bool(false_color)
    if fast_orbit is not None:
        lookdev_opts["fastOrbit"] = bool(fast_orbit)

    if shading and lookdev_opts:
        s_res = json.loads(studio_agent_call("render.setShading", [shading]))
        l_res = json.loads(studio_agent_call("render.setLookDev", [lookdev_opts]))
        ok_both = bool(s_res.get("ok")) and bool(l_res.get("ok"))
        merged = {
            "ok": ok_both,
            "data": {"shading": s_res.get("data"), "lookdev": l_res.get("data")},
        }
        if not ok_both:
            merged["error"] = s_res.get("error") if not s_res.get("ok") else l_res.get("error")
        return json.dumps(merged, ensure_ascii=False)
    if shading:
        return studio_agent_call("render.setShading", [shading])
    return studio_agent_call("render.setLookDev", [lookdev_opts])


@mcp.tool()
def studio_history_inspect() -> str:
    """Inspect the Studio undo/redo history stack and memory snapshot."""
    return studio_agent_call("history.snapshot", [])


@mcp.tool()
def studio_history_jump(action: str = "jump", index: int = -1) -> str:
    """Navigate or clear the Studio history stack ('jump', 'undo', 'redo', or 'clear')."""
    act = str(action or "jump").strip().lower()
    if act == "undo":
        return studio_agent_call("undo", [])
    if act == "redo":
        return studio_agent_call("redo", [])
    if act == "clear":
        return studio_agent_call("history.clear", [])
    if act == "jump":
        return studio_agent_call("history.jumpTo", [int(index)])
    return _json_error("E_INVALID_ARG", f"Unknown history action '{action}'. Use jump, undo, redo, or clear.")


@mcp.tool()
def studio_animation_control(
    action: str = "clips",
    clip: str = "",
    time: float = 0.0,
    loop: bool = True,
    agent_id: str = "",
) -> str:
    """Control timeline or character animation playback ('clips', 'play', 'pause', 'stop', 'seek')."""
    act = str(action or "clips").strip().lower()
    raw_aid = str(agent_id or "").strip()
    aid = raw_aid if raw_aid else None
    clip_ref = str(clip or "").strip()
    if act == "clips":
        return studio_agent_call("anim.clips", [aid])
    if act == "play":
        if not clip_ref:
            return _json_error("E_INVALID_ARG", "clip is required for action='play'.")
        return studio_agent_call("anim.play", [aid, clip_ref, {"loop": bool(loop)}])
    if act == "pause":
        return studio_agent_call("anim.pause", [aid])
    if act == "stop":
        return studio_agent_call("anim.stop", [aid])
    if act == "seek":
        try:
            t = float(time)
        except (TypeError, ValueError):
            return _json_error("E_INVALID_ARG", "time must be a finite number >= 0.")
        if not (t >= 0.0) or t != t or t == float("inf"):
            return _json_error("E_INVALID_ARG", "time must be a finite number >= 0.")
        return studio_agent_call("anim.seek", [aid, t])
    return _json_error("E_INVALID_ARG", f"Unknown animation action '{action}'. Use clips, play, pause, stop, or seek.")


@mcp.tool()
def studio_uv_unwrap(agent_id: str, method: str = "smart", options: dict = None) -> str:
    """Inspect, diagnose, unwrap (xatlas, lscm, conformal, smart, cube), project, transform, or pack UVs for a mesh."""
    try:
        aid = _validate_agent_id(agent_id, "agent_id")
        opts = _require_object({} if options is None else options, "options")
    except ValueError as exc:
        return _json_error("E_INVALID_ARG", str(exc))
    m = str(method or "smart").strip().lower()
    if m == "list":
        return studio_agent_call("uv.list", [aid])
    if m == "diagnose":
        return studio_agent_call("uv.diagnose", [aid, opts])
    if m == "pack":
        return studio_agent_call("uv.pack", [aid, opts])
    if m == "project":
        return studio_agent_call("uv.project", [aid, opts])
    if m == "transform":
        return studio_agent_call("uv.transform", [aid, opts])
    unwrap_opts = {**opts, "method": m}
    return studio_agent_call("uv.unwrap", [aid, unwrap_opts])


@mcp.tool()
def studio_physics_control(
    action: str = "status",
    agent_id: str = "",
    config: dict = None,
    frames: int = None,
    bake: bool = None,
    options: dict = None,
) -> str:
    """Control Rapier WASM rigid-body physics, honest revolute/fixed joints, play/pause/stop/reset, stepping, and baking."""
    try:
        method, args = build_physics_dispatch(
            action, agent_id, config, frames, bake, options, _require_object, _validate_agent_id
        )
    except ValueError as exc:
        return _json_error("E_INVALID_ARG", str(exc))
    return studio_agent_call(method, args)


@mcp.tool()
def studio_timeline_control(
    action: str = "status",
    agent_id: str = "",
    options: dict = None,
) -> str:
    """Control Timeline playback, Keyframe CRUD, F-Curves (Rust WASM eval/RDP), Actions, NLA, and sandboxed Drivers."""
    try:
        method, args = build_timeline_dispatch(
            action, agent_id, options, _require_object, _validate_agent_id
        )
    except ValueError as exc:
        return _json_error("E_INVALID_ARG", str(exc))
    return studio_agent_call(method, args)


@mcp.tool()
def studio_rig_control(
    action: str = "status",
    agent_id: str = "",
    options: dict = None,
) -> str:
    """Control character Rigging, Poses, Rust WASM Two-Bone IK, Rust WASM Skin Weight normalize/smooth, and VRM SpringBones."""
    try:
        method, args = build_rig_dispatch(
            action, agent_id, options, _require_object, _validate_agent_id
        )
    except ValueError as exc:
        return _json_error("E_INVALID_ARG", str(exc))
    return studio_agent_call(method, args)


@mcp.tool()
def studio_diag_control(
    action: str = "diag_budget",
    agent_id: str = "",
    camera_id: str = "",
    collection_id: str = "",
    view_layer_id: str = "",
    name: str = "",
    factor: float = None,
    options: dict = None,
) -> str:
    """Inspect scene budget/topology/intelligence/spatial/framing, run Gap #4a mesh repair, manage Auto-LOD/Detail, and control Collections/View Layers."""
    try:
        method, args = build_diag_dispatch(
            action, agent_id, collection_id, view_layer_id, name, factor, options,
            _require_object, _validate_agent_id, camera_id=camera_id,
        )
    except ValueError as exc:
        return _json_error("E_INVALID_ARG", str(exc))
    return studio_agent_call(method, args)


@mcp.tool()
def studio_video_lookdev(
    action: str = "video_status",
    artifact_id: str = "",
    preset: str = "",
    contract: dict = None,
    options: dict = None,
) -> str:
    """Control deterministic Video Export (WebM default, shared lock, artifact metadata) and Look-Dev Contracts/Presets/Audit."""
    try:
        method, args = build_video_lookdev_dispatch(
            action, artifact_id, preset, contract, options, _require_object,
        )
    except ValueError as exc:
        return _json_error("E_INVALID_ARG", str(exc))
    return studio_agent_call(method, args)


@mcp.tool()
def studio_cloud_control(
    action: str = "status",
    id: str = "",
    name: str = "",
    options: dict = None,
) -> str:
    """Manage private-by-default Cloud projects and GLB assets (explicit overwrite+CAS, strict boolean public, real UI confirm)."""
    try:
        method, args, confirm = build_cloud_export_dispatch(
            "studio_cloud_control", action, id, name, "", options, _require_object,
        )
    except ValueError as exc:
        return _json_error("E_INVALID_ARG", str(exc))
    return _studio_agent_call(method, args, confirm=confirm)


@mcp.tool()
def studio_embed_share(
    action: str = "validate_url",
    model_url: str = "",
    options: dict = None,
) -> str:
    """Validate hosted model URLs and build safe embed.html URLs or iframe snippets using app-controlled trusted origins."""
    try:
        method, args, _ = build_cloud_export_dispatch(
            "studio_embed_share", action, "", "", model_url, options, _require_object,
        )
    except ValueError as exc:
        return _json_error("E_INVALID_ARG", str(exc))
    return studio_agent_call(method, args)


@mcp.tool()
def studio_preferences(action: str = "get", patch: dict = None) -> str:
    """Get or update Studio user preferences ('get' or 'update')."""
    act = str(action or "get").strip().lower()
    if act == "update":
        try:
            p = _require_object(patch, "patch")
        except ValueError as exc:
            return _json_error("E_INVALID_ARG", str(exc))
        return studio_agent_call("preferences.update", [p])
    if act == "get":
        return studio_agent_call("preferences.get", [])
    return _json_error("E_INVALID_ARG", f"Unknown preferences action '{action}'. Use get or update.")


@mcp.tool()
def studio_community_list(category: str = "all", query: str = "") -> str:
    """Browse or search published Hunger 3D Studio community scenes and assets."""
    return studio_agent_call("community.list", [{"category": str(category or "all"), "q": str(query or "")}])


@mcp.tool()
def studio_sculpt_control(
    action: str = "diagnose",
    agent_id: str = "",
    target_id: str = "",
    agent_ids: list = None,
    primitives: list = None,
    balls: list = None,
    strokes: list = None,
    paths: list = None,
    options: dict = None,
) -> str:
    """
    Run Sculpt Mode 2.0 & Rust WASM operations:
    'enter', 'exit', 'build_clay', 'fuse_meshes', 'voxel_remesh', 'subdivide',
    'smooth_mesh', 'remove_islands', 'diagnose', 'stroke_batch', 'stroke_paths',
    'guided_pass', or 'shrinkwrap'.
    """
    act = str(action or "diagnose").strip().lower()
    try:
        opts = _require_object({} if options is None else options, "options")
    except ValueError as exc:
        return _json_error("E_INVALID_ARG", str(exc))
    if act == "exit":
        return studio_agent_call("sculpt.exit", [])
    if act == "build_clay":
        if isinstance(primitives, list) and primitives:
            return studio_agent_call("sculpt.buildClay", [primitives, opts])
        if isinstance(balls, list) and balls:
            return studio_agent_call("sculpt.buildClayFromBalls", [balls, opts])
        return _json_error("E_INVALID_ARG", "primitives (or balls) must be a non-empty list.")
    if act == "fuse_meshes":
        if not isinstance(agent_ids, list) or len(agent_ids) < 2:
            return _json_error("E_INVALID_ARG", "agent_ids must be a list of 2..32 mesh IDs.")
        try:
            validated_ids = [_validate_agent_id(x, "agent_ids[]") for x in agent_ids]
        except ValueError as exc:
            return _json_error("E_INVALID_ARG", str(exc))
        return studio_agent_call("sculpt.fuseMeshes", [validated_ids, opts])
    try:
        aid = _validate_agent_id(agent_id, "agent_id")
    except ValueError as exc:
        return _json_error("E_INVALID_ARG", str(exc))
    if act == "enter":
        return studio_agent_call("sculpt.enter", [aid])
    if act == "voxel_remesh":
        return studio_agent_call("sculpt.voxelRemesh", [aid, opts])
    if act == "subdivide":
        return studio_agent_call("sculpt.subdivide", [aid, opts])
    if act == "smooth_mesh":
        return studio_agent_call("sculpt.smoothMesh", [aid, opts])
    if act == "remove_islands":
        return studio_agent_call("sculpt.removeIslands", [aid, opts])
    if act == "diagnose":
        return studio_agent_call("sculpt.diagnose", [aid])
    if act == "stroke_batch":
        if not isinstance(strokes, list):
            return _json_error("E_INVALID_ARG", "strokes must be a list of brush stroke objects.")
        return studio_agent_call("sculpt.strokeBatch", [aid, strokes, opts])
    if act == "stroke_paths":
        if not isinstance(paths, list):
            return _json_error("E_INVALID_ARG", "paths must be a list of 3D brush path objects.")
        return studio_agent_call("sculpt.strokePaths", [aid, paths, opts])
    if act in ("guided_pass", "shrinkwrap"):
        try:
            tid = _validate_agent_id(target_id, "target_id")
        except ValueError as exc:
            return _json_error("E_INVALID_ARG", str(exc))
        method = "sculpt.guidedPass" if act == "guided_pass" else "sculpt.shrinkwrap"
        return studio_agent_call(method, [aid, tid, opts])
    return _json_error("E_INVALID_ARG", f"Unknown sculpt action '{action}'.")


@mcp.tool()
def studio_paint_control(
    agent_id: str,
    action: str = "curvature_tint",
    paths: list = None,
    options: dict = None,
) -> str:
    """
    Run 3D Vertex Polypaint tools:
    'curvature_tint', 'stroke_paths', 'dirty_vertex_colors', or 'project_guide_colors'.
    """
    act = str(action or "curvature_tint").strip().lower()
    try:
        aid = _validate_agent_id(agent_id, "agent_id")
        opts = _require_object({} if options is None else options, "options")
    except ValueError as exc:
        return _json_error("E_INVALID_ARG", str(exc))
    if act == "dirty_vertex_colors":
        return studio_agent_call("paint.dirtyVertexColors", [aid, opts])
    if act == "project_guide_colors":
        return studio_agent_call("paint.projectGuideColors", [aid, opts])
    if act == "curvature_tint":
        return studio_agent_call("paint.curvatureTint", [aid, opts])
    if act == "stroke_paths":
        if not isinstance(paths, list):
            return _json_error("E_INVALID_ARG", "paths must be a list of 3D polypaint path objects.")
        return studio_agent_call("paint.strokePaths", [aid, paths, opts])
    return _json_error("E_INVALID_ARG", f"Unknown paint action '{action}'.")


@mcp.tool()
def studio_inspect_visual(
    preset: str = "sculpt_qa",
    agent_id: str = "",
    targets: list = None,
    ref_image_path: str = "",
    ref_image_url: str = "",
    ref_azimuth: float = 0.0,
    ref_elevation: float = 4.0,
    shading: str = "shaded",
    include_diagnostics: bool = True,
    width: int | None = None,
    height: int | None = None,
    save_path: str = "",
):
    """
    Capture an auto-framed multi-angle visual QA sheet ('sculpt_qa', 'closeup', 'turnaround', or 'compare_ref')
    with Clay/Normal MatCap + Wireframe overlays, optional 2D Silhouette IoU diff map, and mesh topology diagnostics.
    Returns both the PNG ImageContent directly for AI vision critique and structured diagnostic JSON.
    """
    preset_clean = str(preset or "sculpt_qa").strip().lower()
    opts = {
        "preset": preset_clean,
        "shading": str(shading or "shaded").strip().lower(),
        "includeDiagnostics": bool(include_diagnostics),
    }
    if str(agent_id or "").strip():
        try:
            opts["agentId"] = _validate_agent_id(agent_id, "agent_id")
        except ValueError as exc:
            return _json_error("E_INVALID_ARG", str(exc))
    if isinstance(targets, list) and targets:
        opts["targets"] = targets
    if width is not None and int(width) > 0:
        opts["width"] = int(width)
    if height is not None and int(height) > 0:
        opts["height"] = int(height)
    if str(ref_image_path or "").strip():
        candidate = ref_image_path if os.path.isabs(ref_image_path) else os.path.join(WORKSPACE_ROOT, ref_image_path)
        resolved_ref = os.path.realpath(candidate)
        if resolved_ref != WORKSPACE_ROOT and not resolved_ref.startswith(WORKSPACE_ROOT + os.sep):
            return _json_error("E_INVALID_ARG", "ref_image_path must stay inside workspace root.")
        if not os.path.isfile(resolved_ref):
            return _json_error("E_NOT_FOUND", f"Reference image not found: {ref_image_path}")
        ext = os.path.splitext(resolved_ref)[1].lower()
        mime = "image/jpeg" if ext in (".jpg", ".jpeg") else ("image/webp" if ext == ".webp" else "image/png")
        with open(resolved_ref, "rb") as rf:
            b64_ref = base64.b64encode(rf.read()).decode("ascii")
        opts["refImage"] = f"data:{mime};base64,{b64_ref}"
        opts["refAzimuth"] = float(ref_azimuth)
        opts["refElevation"] = float(ref_elevation)
    elif str(ref_image_url or "").strip():
        opts["refImage"] = str(ref_image_url).strip()
        opts["refAzimuth"] = float(ref_azimuth)
        opts["refElevation"] = float(ref_elevation)

    res_str = studio_agent_call("observe.inspectSheet", [opts])
    try:
        res = json.loads(res_str)
    except Exception:
        return res_str
    if not isinstance(res, dict) or not res.get("ok"):
        return res_str

    data = res.get("data") if isinstance(res.get("data"), dict) else {}
    data_url = str(data.get("dataUrl") or "")
    saved_path = None
    b64 = ""
    if data_url:
        try:
            target_path = _resolve_safe_save_path(save_path, f"inspect_{preset_clean}.png")
        except ValueError as exc:
            return _json_error("E_INVALID_ARG", str(exc))
        b64 = data_url.split(",", 1)[1] if "," in data_url else data_url
        with open(target_path, "wb") as f:
            f.write(base64.b64decode(b64))
        saved_path = target_path

    meta = {
        "ok": True,
        "preset": data.get("preset", preset_clean),
        "width": data.get("width"),
        "height": data.get("height"),
        "agentId": data.get("agentId"),
        "saved_path": saved_path,
        "panels": data.get("panels"),
        "diagnostics": data.get("diagnostics"),
        "comparison": data.get("comparison"),
    }
    if b64:
        return _make_image_response(b64, meta)
    return json.dumps(meta, ensure_ascii=False)


_EDIT_ACTION_METHODS = {
    "select": "edit.select",
    "extrude": "edit.extrude",
    "inset": "edit.inset",
    "bevel": "edit.bevel",
    "subdivide": "edit.subdivide",
    "loop_cut": "edit.loopCut",
    "merge": "edit.merge",
    "dissolve": "edit.dissolve",
    "fill": "edit.fill",
    "bridge": "edit.bridge",
    "delete": "edit.delete",
    "translate": "edit.translate",
    "mark_seam": "edit.markSeam",
    "separate": "edit.separate",
}

_CAD_ACTION_METHODS = {
    "primitive": "cad.primitive",
    "boolean": "cad.boolean",
    "fillet": "cad.fillet",
    "chamfer": "cad.chamfer",
    "extrude": "cad.extrude",
    "revolve": "cad.revolve",
    "shell": "cad.shell",
    "inspect": "cad.inspect",
    "heal": "cad.heal",
    "import_step": "cad.importStep",
    "import_brep": "cad.importBrep",
    "import_iges": "cad.importIges",
    "export_step": "cad.exportStep",
}


@mcp.tool()
def studio_edit_control(
    action: str = "status",
    agent_id: str = "",
    mode: str = "",
    options: dict = None,
) -> str:
    """Control Half-Edge Edit Mode (status, enter, exit, set_mode, select, extrude, inset, bevel, subdivide, loop_cut, merge, dissolve, fill, bridge, delete, translate, mark_seam, separate)."""
    act = str(action or "status").strip().lower()
    try:
        opts = _require_object({} if options is None else options, "options")
        aid = _validate_agent_id(agent_id, "agent_id") if str(agent_id or "").strip() else ""
    except ValueError as exc:
        return _json_error("E_INVALID_ARG", str(exc))
    if act == "status":
        return studio_agent_call("edit.status", [])
    if act == "enter":
        if not aid:
            return _json_error("E_INVALID_ARG", "agent_id is required for edit enter.")
        return studio_agent_call("edit.enter", [aid])
    if act == "exit":
        return studio_agent_call("edit.exit", [])
    if act == "set_mode":
        m = str(mode or opts.get("mode") or "").strip().lower()
        if not m:
            return _json_error("E_INVALID_ARG", "mode is required for edit set_mode.")
        return studio_agent_call("edit.setMode", [m])
    method = _EDIT_ACTION_METHODS.get(act)
    if not method:
        return _json_error("E_INVALID_ARG", f"Unknown edit action '{action}'.")
    payload = dict(opts)
    if aid:
        payload["agentId"] = aid
    m_clean = str(mode or "").strip()
    if m_clean:
        if act == "select" and "selectionMode" not in payload:
            payload["selectionMode"] = m_clean
        elif act in ("merge", "delete") and "mode" not in payload:
            payload["mode"] = m_clean
    return studio_agent_call(method, [payload])


@mcp.tool()
def studio_modifier_control(
    action: str = "list",
    agent_id: str = "",
    modifier_type: str = "",
    index_or_id=None,
    to_index: int = None,
    enabled: bool = None,
    params: dict = None,
) -> str:
    """Manage non-destructive Modifier Stack (types, list, add, update, remove, toggle, reorder, bake, evaluate)."""
    act = str(action or "list").strip().lower()
    try:
        p_obj = _require_object({} if params is None else params, "params")
        aid = _validate_agent_id(agent_id, "agent_id") if str(agent_id or "").strip() else ""
    except ValueError as exc:
        return _json_error("E_INVALID_ARG", str(exc))
    if act == "types":
        return studio_agent_call("modifier.types", [])
    if not aid:
        return _json_error("E_INVALID_ARG", f"agent_id is required for modifier '{act}'.")
    if act == "list":
        return studio_agent_call("modifier.list", [aid])
    if act == "add":
        mtype = str(modifier_type or "").strip()
        if not mtype:
            return _json_error("E_INVALID_ARG", "modifier_type is required for modifier add.")
        return studio_agent_call("modifier.add", [aid, mtype, p_obj])
    if act == "update":
        if index_or_id is None:
            return _json_error("E_INVALID_ARG", "index_or_id is required for modifier update.")
        return studio_agent_call("modifier.update", [aid, index_or_id, p_obj])
    if act == "remove":
        if index_or_id is None:
            return _json_error("E_INVALID_ARG", "index_or_id is required for modifier remove.")
        return studio_agent_call("modifier.remove", [aid, index_or_id])
    if act == "toggle":
        if index_or_id is None:
            return _json_error("E_INVALID_ARG", "index_or_id is required for modifier toggle.")
        args = [aid, index_or_id] if enabled is None else [aid, index_or_id, bool(enabled)]
        return studio_agent_call("modifier.toggle", args)
    if act == "reorder":
        if index_or_id is None or to_index is None:
            return _json_error("E_INVALID_ARG", "index_or_id and to_index are required for modifier reorder.")
        if isinstance(to_index, bool) or not isinstance(to_index, int):
            return _json_error("E_INVALID_ARG", "to_index must be a finite integer.")
        return studio_agent_call("modifier.reorder", [aid, index_or_id, to_index])
    if act == "bake":
        return studio_agent_call("modifier.bake", [aid, index_or_id])
    if act == "evaluate":
        return studio_agent_call("modifier.evaluate", [aid, p_obj])
    return _json_error("E_INVALID_ARG", f"Unknown modifier action '{action}'.")


@mcp.tool()
def studio_cad_control(
    action: str = "status",
    agent_id: str = "",
    options: dict = None,
) -> str:
    """Run exact B-Rep Engineering CAD operations in the isolated LGPL-2.1 OpenCASCADE Worker."""
    act = str(action or "status").strip().lower()
    try:
        opts = _require_object({} if options is None else options, "options")
        aid = _validate_agent_id(agent_id, "agent_id") if str(agent_id or "").strip() else ""
    except ValueError as exc:
        return _json_error("E_INVALID_ARG", str(exc))
    if act == "status":
        return studio_agent_call("cad.status", [])
    method = _CAD_ACTION_METHODS.get(act)
    if not method:
        return _json_error("E_INVALID_ARG", f"Unknown CAD action '{action}'.")
    payload = dict(opts)
    if aid:
        if act == "boolean" and "targetId" not in payload:
            payload["targetId"] = aid
        elif "agentId" not in payload:
            payload["agentId"] = aid
    return studio_agent_call(method, [payload])


@mcp.tool()
def studio_decal_project(
    mesh_agent_id: str,
    texture_id: str,
    position: list,
    normal: list,
    size,
    options: dict = None,
) -> str:
    """Project or bake an image decal onto a target mesh surface."""
    try:
        aid = _validate_agent_id(mesh_agent_id, "mesh_agent_id")
        tid = str(texture_id or "").strip()
        if not tid:
            raise ValueError("texture_id must be a non-empty string.")
        if not isinstance(position, list) or len(position) != 3:
            raise ValueError("position must be a 3-number list.")
        if not isinstance(normal, list) or len(normal) != 3:
            raise ValueError("normal must be a 3-number list.")
        if isinstance(size, bool) or not isinstance(size, (int, float, list)):
            raise ValueError("size must be a number or number list.")
        opts = _require_object({} if options is None else options, "options")
    except ValueError as exc:
        return _json_error("E_INVALID_ARG", str(exc))
    payload = {
        **opts,
        "meshAgentId": aid,
        "textureId": tid,
        "position": position,
        "normal": normal,
        "size": size,
    }
    return studio_agent_call("decal.project", [payload])


_SHADER_SIMPLE_ACTIONS = {
    "inspect": "shader.inspect",
    "create": "shader.create",
    "compile": "shader.compile",
    "clear": "shader.clear",
    "bake_textures": "shader.bakeTextures",
}

_PAINT_LAYER_ACTIONS = {
    "status": "paintLayer.status",
    "list": "paintLayer.list",
    "ensure_slot": "paintLayer.ensureSlot",
    "add_layer": "paintLayer.addLayer",
    "remove_layer": "paintLayer.removeLayer",
    "update_layer": "paintLayer.updateLayer",
    "reorder_layer": "paintLayer.reorderLayer",
    "fill": "paintLayer.fill",
    "stroke": "paintLayer.stroke",
    "height_to_normal": "paintLayer.heightToNormal",
    "composite": "paintLayer.composite",
}


def _validate_strict_int(value, label: str, min_val=None, max_val=None) -> int:
    if isinstance(value, bool) or not isinstance(value, int):
        raise ValueError(f"{label} must be an integer.")
    if min_val is not None and value < min_val:
        raise ValueError(f"{label} must be >= {min_val}.")
    if max_val is not None and value > max_val:
        raise ValueError(f"{label} must be <= {max_val}.")
    return value


@mcp.tool()
def studio_shader_graph(
    action: str = "inspect",
    agent_id: str = "",
    node_type: str = "",
    node_id: str = "",
    from_node: str = "",
    from_socket: str = "",
    to_node: str = "",
    to_socket: str = "",
    props: dict = None,
    options: dict = None,
) -> str:
    """Inspect, build, connect, compile (TSL), clear, or Rust-bake 14-node ShaderGraphs."""
    act = str(action or "inspect").strip().lower()
    try:
        opts = _require_object({} if options is None else options, "options")
        p_obj = _require_object({} if props is None else props, "props")
        if act == "list_node_types":
            return studio_agent_call("shader.listNodeTypes", [])
        aid = _validate_agent_id(agent_id, "agent_id")
        if "slotIndex" in opts and opts["slotIndex"] is not None:
            _validate_strict_int(opts["slotIndex"], "options.slotIndex", 0)
        if "resolution" in opts and opts["resolution"] is not None:
            _validate_strict_int(opts["resolution"], "options.resolution", 16, 2048)
    except ValueError as exc:
        return _json_error("E_INVALID_ARG", str(exc))

    if act in _SHADER_SIMPLE_ACTIONS:
        return studio_agent_call(_SHADER_SIMPLE_ACTIONS[act], [aid, opts])
    if act == "add_node":
        nt = str(node_type or "").strip()
        if not nt:
            return _json_error("E_INVALID_ARG", "node_type is required for add_node.")
        merged = {**opts, **({"props": p_obj} if p_obj else {})}
        return studio_agent_call("shader.addNode", [aid, nt, merged])
    if act == "remove_node":
        nid = str(node_id or "").strip()
        if not nid:
            return _json_error("E_INVALID_ARG", "node_id is required for remove_node.")
        return studio_agent_call("shader.removeNode", [aid, nid, opts])
    if act == "update_node":
        nid = str(node_id or "").strip()
        if not nid:
            return _json_error("E_INVALID_ARG", "node_id is required for update_node.")
        return studio_agent_call("shader.updateNode", [aid, nid, p_obj, opts])
    if act == "connect":
        fn = str(from_node or "").strip()
        fs = str(from_socket or "").strip()
        tn = str(to_node or "").strip()
        ts = str(to_socket or "").strip()
        if not fn or not fs or not tn or not ts:
            return _json_error("E_INVALID_ARG", "from_node, from_socket, to_node, and to_socket are required for connect.")
        return studio_agent_call("shader.connect", [aid, fn, fs, tn, ts, opts])
    if act == "disconnect":
        tn = str(to_node or "").strip()
        ts = str(to_socket or "").strip()
        if not tn or not ts:
            return _json_error("E_INVALID_ARG", "to_node and to_socket are required for disconnect.")
        return studio_agent_call("shader.disconnect", [aid, tn, ts, opts])
    return _json_error("E_INVALID_ARG", f"Unknown shader graph action '{action}'.")


@mcp.tool()
def studio_paint_layers(
    agent_id: str,
    action: str = "status",
    slot: str = "baseColor",
    layer_id: str = "",
    options: dict = None,
) -> str:
    """Manage multi-channel PBR PaintLayerStack with Rust WASM compositing, strokes, and height-to-normal."""
    act = str(action or "status").strip().lower()
    try:
        aid = _validate_agent_id(agent_id, "agent_id")
        opts = _require_object({} if options is None else options, "options")
        method = _PAINT_LAYER_ACTIONS.get(act)
        if not method:
            raise ValueError(f"Unknown paint layer action '{action}'.")
        payload = dict(opts)
        if slot and "slot" not in payload and act not in ("status", "height_to_normal"):
            payload["slot"] = str(slot).strip()
        if str(layer_id or "").strip() and "layerId" not in payload:
            payload["layerId"] = str(layer_id).strip()
        if "slotIndex" in payload and payload["slotIndex"] is not None:
            _validate_strict_int(payload["slotIndex"], "options.slotIndex", 0)
        if "toIndex" in payload and payload["toIndex"] is not None:
            _validate_strict_int(payload["toIndex"], "options.toIndex", 0)
        if "width" in payload and payload["width"] is not None:
            _validate_strict_int(payload["width"], "options.width", 16, 2048)
        if "height" in payload and payload["height"] is not None:
            _validate_strict_int(payload["height"], "options.height", 16, 2048)
        if act in ("remove_layer", "reorder_layer") and not str(payload.get("layerId") or "").strip():
            raise ValueError(f"layer_id is required for paint layer action '{act}'.")
        if act == "reorder_layer" and "toIndex" not in payload:
            raise ValueError("options.toIndex is required for reorder_layer.")
    except ValueError as exc:
        return _json_error("E_INVALID_ARG", str(exc))
    return studio_agent_call(method, [aid, payload])


@mcp.tool()
def studio_texture_bake(
    action: str = "map",
    agent_id: str = "",
    mode: str = "",
    modes: list = None,
    options: dict = None,
) -> str:
    """Bake mesh PBR maps (ao, normal, worldNormal, position, curvature, combined, thickness, cavity) via Rust BVH."""
    act = str(action or "map").strip().lower()
    try:
        opts = _require_object({} if options is None else options, "options")
        if act == "list_modes":
            return studio_agent_call("bake.listModes", [])
        aid = _validate_agent_id(agent_id, "agent_id")
        payload = {**opts, "agentId": aid}
        for int_key, lo, hi in (("slotIndex", 0, None), ("width", 16, 2048), ("height", 16, 2048), ("samples", 1, 512), ("margin", 0, 64), ("uvChannel", 0, 3)):
            if int_key in payload and payload[int_key] is not None:
                _validate_strict_int(payload[int_key], f"options.{int_key}", lo, hi)
        if act == "map":
            m = str(mode or payload.get("mode") or "ao").strip()
            payload["mode"] = m
            return studio_agent_call("bake.map", [payload])
        if act == "batch":
            m_list = modes if modes is not None else payload.get("modes")
            if not isinstance(m_list, list) or len(m_list) == 0:
                raise ValueError("modes must be a non-empty list for action=batch.")
            payload["modes"] = m_list
            return studio_agent_call("bake.batch", [payload])
        raise ValueError(f"Unknown bake action '{action}'.")
    except ValueError as exc:
        return _json_error("E_INVALID_ARG", str(exc))

def _apply_shared_catalog_schemas() -> None:
    """Bind shared JSON catalog inputSchemas (plus explicit localOnlyProperties) to FastMCP tools."""
    tm = getattr(mcp, "_tool_manager", None)
    if not (tm and hasattr(tm, "get_tool") and hasattr(tm, "list_tools")):
        return
    registered_names = [t.name for t in tm.list_tools()]
    catalog_names = [e["name"] for e in MCP_CATALOG]
    if set(registered_names) != set(catalog_names) or len(registered_names) != len(catalog_names):
        raise RuntimeError(
            f"[studio_mcp] FastMCP tool mismatch vs shared catalog: registered={sorted(registered_names)}, catalog={sorted(catalog_names)}"
        )
    for entry in MCP_CATALOG:
        tool = tm.get_tool(entry["name"])
        if tool is None:
            raise RuntimeError(f"[studio_mcp] Missing FastMCP tool '{entry['name']}'.")
        schema = copy.deepcopy(entry["inputSchema"])
        props = schema.setdefault("properties", {})
        local_props = (entry.get("transportExceptions") or {}).get("localOnlyProperties") or {}
        if isinstance(local_props, dict):
            for prop_name, prop_schema in local_props.items():
                props[prop_name] = copy.deepcopy(prop_schema)
        sig_params = set(inspect.signature(tool.fn).parameters.keys())
        schema_params = set(props.keys())
        if sig_params != schema_params:
            raise RuntimeError(
                f"[studio_mcp] Parameter drift on '{entry['name']}': signature={sorted(sig_params)} schema={sorted(schema_params)}"
            )
        tool.parameters = schema


_apply_shared_catalog_schemas()


def main():
    mcp.run("stdio")

if __name__ == "__main__":
    main()

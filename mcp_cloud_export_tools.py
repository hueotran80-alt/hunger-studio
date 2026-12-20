"""Shared Python MCP dispatch & export payload validator for Track 4.5D-3."""
import io
import json
import re
import struct
import zipfile

SAFE_ID_RE = re.compile(r"^[A-Za-z0-9_-]{4,80}$")
BINARY_EXPORT_FORMATS = frozenset({"glb", "fbx", "usdz", "3mf", "wbs"})
CLOUD_WRITE_OPTS = frozenset({
    "overwrite", "expectedUpdatedAt", "public", "confirm", "fileName", "title",
    "category", "tags", "description", "compression", "meshoptLevel", "webpQuality",
    "maxTextureSize", "lossyDataMaps", "targetId", "selectionOnly", "data",
})
EMBED_OPTS = frozenset({
    "autoplay", "loop", "controls", "ui", "grid", "shadow", "autorotate", "transparent",
    "bg", "badge", "fit", "dpr", "clip", "title", "width", "height",
})


def _reject_unknown_keys(opts, allowed, label):
    for key in opts.keys():
        if key not in allowed:
            raise ValueError(f"Unsupported {label} option '{key}'.")


def _collect_blob_refs(value, out):
    if isinstance(value, dict):
        for k in ("$blobRef", "__blobRef", "blobRef"):
            if isinstance(value.get(k), str):
                out.add(value[k])
        for v in value.values():
            _collect_blob_refs(v, out)
    elif isinstance(value, list):
        for item in value:
            _collect_blob_refs(item, out)


def validate_export_payload(fmt, data, stats=None, glb_validator=None):
    """Validate structural integrity of non-GLB & GLB export payloads before saving."""
    if not data:
        raise ValueError("Empty export payload.")
    if fmt == "glb":
        if callable(glb_validator):
            glb_validator(data, stats)
        return
    if fmt == "fbx":
        if len(data) < 256 or data[:21] != b"Kaydara FBX Binary  \x00":
            raise ValueError("Invalid or truncated FBX.")
        if b"FBXHeaderExtension" not in data[:65536]:
            raise ValueError("FBX missing header extension.")
        return
    if fmt in ("usdz", "3mf", "wbs"):
        if len(data) < 22 or data[:4] != b"PK\x03\x04":
            raise ValueError(f"Invalid {fmt.upper()} ZIP archive.")
        try:
            zf_ctx = zipfile.ZipFile(io.BytesIO(data), "r")
        except zipfile.BadZipFile as exc:
            raise ValueError(f"Corrupt {fmt.upper()} ZIP archive.") from exc
        with zf_ctx as zf:
            infos = zf.infolist()
            if not infos:
                raise ValueError(f"Empty {fmt.upper()} archive.")
            if fmt == "usdz":
                for info in infos:
                    if info.compress_type != 0:
                        raise ValueError("USDZ entries must be uncompressed (method 0).")
                    # Compute local header payload offset and enforce 64-byte alignment
                    hdr = data[info.header_offset:info.header_offset + 30]
                    if len(hdr) < 30 or hdr[:4] != b"PK\x03\x04":
                        raise ValueError("Invalid USDZ local file header.")
                    name_len, extra_len = struct.unpack("<HH", hdr[26:30])
                    if (info.header_offset + 30 + name_len + extra_len) % 64 != 0:
                        raise ValueError("USDZ payload is not 64-byte aligned.")
                usda_names = [i.filename for i in infos if i.filename.lower().endswith(".usda")]
                if not usda_names:
                    raise ValueError("USDZ missing model.usda.")
                usda = zf.read(usda_names[0]).decode("utf-8", errors="replace")
                if "def " not in usda or ("points" not in usda and "Xform" not in usda):
                    raise ValueError("USDZ USDA content incomplete.")
                return
            if fmt == "3mf":
                names = {i.filename: i for i in infos}
                for req in ("[Content_Types].xml", "_rels/.rels", "3D/3dmodel.model"):
                    if req not in names or not zf.read(req):
                        raise ValueError(f"3MF missing {req}.")
                return
            if fmt == "wbs":
                names = {i.filename for i in infos}
                if "manifest.json" not in names:
                    raise ValueError("WBS missing manifest.json.")
                manifest = json.loads(zf.read("manifest.json").decode("utf-8"))
                if manifest.get("meta", {}).get("packaging") != "wbs-zip-v1":
                    raise ValueError("WBS packaging version mismatch.")
                refs = set()
                _collect_blob_refs(manifest, refs)
                for ref in refs:
                    key = ref if ref.startswith("blobs/") else f"blobs/{ref}"
                    if key not in names or not zf.read(key):
                        raise ValueError(f"WBS missing referenced blob {ref}.")
                return
    text = data.decode("utf-8", errors="strict")
    if not text.strip():
        raise ValueError("Empty text export payload.")
    if fmt == "gltf":
        doc = json.loads(text)
        if not isinstance(doc, dict) or doc.get("asset", {}).get("version") != "2.0":
            raise ValueError("glTF missing asset.version 2.0.")
        if not (doc.get("meshes") or doc.get("nodes")):
            raise ValueError("glTF contains no meshes or nodes.")
    elif fmt == "json":
        doc = json.loads(text)
        if not isinstance(doc, dict) or ("meta" not in doc and "objects" not in doc):
            raise ValueError("Project JSON missing meta/objects.")
    elif fmt == "obj":
        if not re.search(r"^v\s+", text, re.M) or not re.search(r"^f\s+", text, re.M):
            raise ValueError("OBJ missing vertices or faces.")
    elif fmt == "stl":
        stripped = text.strip()
        if not stripped.startswith("solid") or "facet normal" not in stripped or "vertex " not in stripped or "endsolid" not in stripped:
            raise ValueError("STL missing ASCII facets or endsolid.")
    elif fmt == "ply":
        m = re.search(r"element\s+vertex\s+(\d+)", text)
        hdr = text.find("end_header")
        if not text.startswith("ply") or not m or int(m.group(1)) <= 0 or hdr < 0 or not text[hdr + 10:].strip():
            raise ValueError("PLY missing header, vertex count or body.")
    elif fmt == "step":
        stripped = text.strip()
        if not (stripped.startswith("ISO-10303-21;") and "HEADER;" in stripped and "DATA;" in stripped and re.search(r"^#\d+\s*=", stripped, re.M) and stripped.endswith("END-ISO-10303-21;")):
            raise ValueError("STEP missing ISO-10303-21 sections or entities.")
    elif fmt == "bvh":
        m = re.search(r"Frames:\s*(\d+)", text)
        ft = text.find("Frame Time:")
        if "HIERARCHY" not in text or "ROOT " not in text or "MOTION" not in text or not m or int(m.group(1)) <= 0 or ft < 0:
            raise ValueError("BVH missing hierarchy or motion frames.")
        nl = text.find("\n", ft)
        rows = [ln for ln in (text[nl + 1:].strip().splitlines() if nl >= 0 else []) if ln.strip()]
        if len(rows) < int(m.group(1)):
            raise ValueError("BVH truncated motion frames.")


def build_cloud_export_dispatch(tool_name, action, id_val, name, model_url, options, require_object):
    opts = {} if options is None else require_object(options, "options")
    if tool_name == "studio_cloud_control":
        act = str(action or "status").strip().lower()
        clean_id = str(id_val or "").strip()
        clean_name = str(name or "").strip()
        if act == "status":
            return "cloud.status", [], False
        if act == "list_projects":
            return "cloud.listProjects", [], False
        if act == "list_assets":
            return "cloud.listAssets", [], False
        if act == "get_project":
            if not SAFE_ID_RE.match(clean_id):
                raise ValueError("Invalid project id.")
            return "cloud.getProject", [clean_id], False
        if act == "save_project":
            if not clean_name or len(clean_name) > 120:
                raise ValueError("Project name must be 1-120 characters.")
            _reject_unknown_keys(opts, CLOUD_WRITE_OPTS, "save_project")
            if "overwrite" in opts and type(opts["overwrite"]) is not bool:
                raise ValueError("overwrite must be boolean.")
            if "confirm" in opts and type(opts["confirm"]) is not bool:
                raise ValueError("confirm must be boolean.")
            payload = dict(opts)
            if clean_id:
                if not SAFE_ID_RE.match(clean_id):
                    raise ValueError("Invalid project id.")
                payload["id"] = clean_id
            return "cloud.saveProject", [clean_name, payload], bool(opts.get("confirm") is True)
        if act == "delete_project":
            if not SAFE_ID_RE.match(clean_id):
                raise ValueError("Invalid project id.")
            if "confirm" in opts and type(opts["confirm"]) is not bool:
                raise ValueError("confirm must be boolean.")
            cf = bool(opts.get("confirm") is True)
            return "cloud.deleteProject", [clean_id, {"confirm": cf}], cf
        if act == "upload_asset":
            _reject_unknown_keys(opts, CLOUD_WRITE_OPTS, "upload_asset")
            if "public" in opts and type(opts["public"]) is not bool:
                raise ValueError("public must be boolean.")
            if "confirm" in opts and type(opts["confirm"]) is not bool:
                raise ValueError("confirm must be boolean.")
            payload = dict(opts)
            payload["public"] = bool(opts.get("public") is True)
            return "cloud.uploadAsset", [payload], bool(opts.get("confirm") is True)
        if act == "delete_asset":
            if not SAFE_ID_RE.match(clean_id):
                raise ValueError("Invalid asset id.")
            if "confirm" in opts and type(opts["confirm"]) is not bool:
                raise ValueError("confirm must be boolean.")
            cf = bool(opts.get("confirm") is True)
            return "cloud.deleteAsset", [clean_id, {"confirm": cf}], cf
        raise ValueError(f"Unknown studio_cloud_control action '{act}'.")

    if tool_name == "studio_embed_share":
        act = str(action or "validate_url").strip().lower()
        clean_url = str(model_url or "").strip()
        if not clean_url:
            raise ValueError("model_url must be a non-empty string.")
        _reject_unknown_keys(opts, EMBED_OPTS, "embed")
        if act == "validate_url":
            return "embed.validateUrl", [clean_url], False
        if act == "build_url":
            return "embed.buildUrl", [clean_url, opts], False
        if act == "build_snippet":
            return "embed.buildSnippet", [clean_url, opts], False
        raise ValueError(f"Unknown studio_embed_share action '{act}'.")

    raise ValueError(f"Unsupported cloud/embed tool '{tool_name}'.")

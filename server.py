#!/usr/bin/env python3
"""
Web Blender Studio - Dual HTTP Static & Live CLI/MCP Bridge Server
File: server.py

Features:
- Threaded HTTP server on port 8080 serving 3D assets with accurate MIME types & CORS
- Real-time WebSocket server on port 8082 connecting the live browser studio
- REST API endpoints for CLI, MCP, and AI agents:
    * POST /api/execute     - Execute Three.js / studio.* DSL code in browser
    * POST /api/generate    - Ask AI Copilot to generate 3D model
    * GET  /api/scene       - Retrieve live 3D objects hierarchy, vertices, faces
    * GET  /api/screenshot  - Capture live viewport PNG screenshot
    * POST /api/export      - Export scene as OBJ, STL, or JSON
    * POST /api/select      - Select object by name/id
    * POST /api/clear       - Clear current 3D scene
    * GET  /api/status      - Check connected studio status
    * GET/POST /api/config  - Query or update Gemini/OpenAI API keys
"""

import sys
import os
import stat as _stat
import errno
import time
from datetime import datetime, timedelta, timezone
import json
import gzip
import zlib
import shutil
import socket
import threading
import concurrent.futures
import asyncio
import uuid
import base64
import binascii
import codecs
import ipaddress
import re
import ssl
import math
import hmac
import hashlib
import secrets
import posixpath
import traceback
import urllib.request
import urllib.error
from collections import OrderedDict, deque
from functools import partial
from http import HTTPStatus
from http.client import HTTPConnection, HTTPException
from urllib.parse import urlsplit, urljoin, parse_qs, quote, unquote
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer

BASE_DIR = os.path.dirname(os.path.abspath(__file__))


def _load_studio_version():
    """Read package.json version as single source of truth, falling back to the bundled release."""
    pkg_path = os.path.join(BASE_DIR, 'package.json')
    try:
        with open(pkg_path, 'r', encoding='utf-8') as f:
            ver = str(json.load(f).get('version') or '').strip()
            if ver:
                return ver
    except Exception:
        pass
    return '0.9.0-beta.2'


_STUDIO_VERSION = _load_studio_version()
_TELEMETRY_RELEASE = f'hunger-motion@{_STUDIO_VERSION}'

# Fix Windows stdout encoding
if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
if hasattr(sys.stderr, "reconfigure"):
    sys.stderr.reconfigure(encoding="utf-8", errors="replace")


def _safe_log(*args, err=False):
    """Best-effort logging that never aborts HTTP/WS handlers if stdout/stderr PTY breaks."""
    stream = sys.stderr if err else sys.stdout
    if stream is None:
        return
    try:
        print(*args, file=stream, flush=True)
    except (OSError, ValueError):
        pass


def _safe_traceback():
    try:
        traceback.print_exc()
    except (OSError, ValueError):
        pass

try:
    import websockets
except ImportError:
    print(
        "[Server] Missing dependency: websockets\n"
        "         Install with:  pip install -r requirements.txt\n"
        "         (or)          python3 -m venv .venv && .venv/bin/pip install -r requirements.txt",
        file=sys.stderr,
        flush=True,
    )
    sys.exit(1)

_TELEMETRY_LOCK = threading.Lock()
_TELEMETRY_EVENTS = deque(maxlen=500)
_FEEDBACK_ITEMS = deque(maxlen=500)
_FEEDBACK_SEQ = 0
_TELEMETRY_SYNTHETIC_RE = re.compile(r'^(?:sentry-smoke|smoke-|ci-smoke|test-smoke)', re.IGNORECASE)
_FEEDBACK_CATEGORIES = frozenset(('bug', 'mocap', 'export', 'performance', 'feature', 'other'))
_PII_EMAIL_RE = re.compile(r'[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}')
_PII_TOKEN_RE = re.compile(r'(?:Bearer\s+|eyJ)[A-Za-z0-9._-]{12,}', re.IGNORECASE)
_PII_PATH_RE = re.compile(r'(?:/Users/[^/\s]+|/home/[^/\s]+|[A-Za-z]:\\Users\\[^\\\s]+)')


def _sanitize_feedback_text(raw, max_len=1500):
    text = str(raw or '').strip()
    text = _PII_EMAIL_RE.sub('[redacted-email]', text)
    text = _PII_TOKEN_RE.sub('[redacted-token]', text)
    text = _PII_PATH_RE.sub('[redacted-path]', text)
    return text[:max_len]


def _record_feedback_item(payload, user_agent=''):
    global _FEEDBACK_SEQ
    if not isinstance(payload, dict):
        return None
    message = _sanitize_feedback_text(payload.get('message', ''), 1500)
    if len(message) < 3:
        return None
    category = str(payload.get('category') or 'bug').strip().lower()
    if category not in _FEEDBACK_CATEGORIES:
        category = 'other'
    raw_rating = payload.get('rating')
    rating = None
    if raw_rating is not None and raw_rating != '':
        try:
            r = int(raw_rating)
            if 1 <= r <= 5:
                rating = r
        except (TypeError, ValueError):
            rating = None
    with _TELEMETRY_LOCK:
        _FEEDBACK_SEQ += 1
        item = {
            'id': _FEEDBACK_SEQ,
            'ts': str(payload.get('ts') or time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime()))[:40],
            'sessionId': str(payload.get('sessionId') or '')[:64],
            'release': str(payload.get('release') or _TELEMETRY_RELEASE)[:64],
            'environment': 'development',
            'workspace': str(payload.get('workspace') or 'unknown')[:32],
            'templateId': str(payload.get('templateId') or '')[:48] or None,
            'category': category,
            'rating': rating,
            'message': message,
            'userAgent': str(user_agent or '')[:180],
        }
        _FEEDBACK_ITEMS.append(item)
        return item


def _list_feedback_items(limit=50, category=''):
    cat = str(category or '').strip().lower()
    with _TELEMETRY_LOCK:
        items = list(_FEEDBACK_ITEMS)
    if cat:
        items = [it for it in items if it.get('category') == cat]
    items.reverse()
    items = items[:max(1, min(200, int(limit or 50)))]
    return {
        'ok': True,
        'storage': 'dev-memory',
        'count': len(items),
        'items': items,
    }


def _check_telemetry_admin_header(headers):
    import hmac
    expected = (os.environ.get('TELEMETRY_ADMIN_TOKEN') or '').strip()
    if not expected:
        return False
    provided = (headers.get('X-Telemetry-Admin-Token') or '').strip()
    if not provided:
        auth = (headers.get('Authorization') or '').strip()
        if auth.lower().startswith('bearer '):
            provided = auth[7:].strip()
    return bool(provided) and hmac.compare_digest(provided, expected)


def _record_telemetry_events(events, batch_session_id=''):
    if not isinstance(events, list):
        return 0
    accepted = 0
    with _TELEMETRY_LOCK:
        for ev in events[:25]:
            if not isinstance(ev, dict):
                continue
            kind = 'error' if ev.get('kind') == 'error' else 'analytics'
            sid = str(ev.get('sessionId') or batch_session_id or '')[:64]
            props = ev.get('props') if isinstance(ev.get('props'), dict) else {}
            is_synth = bool(_TELEMETRY_SYNTHETIC_RE.match(sid) or props.get('synthetic') is True)
            _TELEMETRY_EVENTS.append({
                'kind': kind,
                'name': str(ev.get('name') or ('error_captured' if kind == 'error' else 'unknown'))[:64],
                'ts': str(ev.get('ts') or '')[:40],
                'sessionId': sid,
                'release': str(ev.get('release') or _TELEMETRY_RELEASE)[:64],
                'workspace': str(ev.get('workspace') or 'unknown')[:32],
                'fatal': bool((ev.get('sentry') or {}).get('level') == 'fatal') if kind == 'error' else False,
                'isSynthetic': is_synth,
                'props': props,
            })
            accepted += 1
    return accepted


def _telemetry_summary():
    with _TELEMETRY_LOCK:
        rows = [r for r in _TELEMETRY_EVENTS if not r.get('isSynthetic')]
        fb_count = len(_FEEDBACK_ITEMS)
    sessions = set()
    crashed = set()
    fatal_errors = 0
    errors = 0
    v2g_attempts = 0
    v2g_ok = 0
    interactive = []
    ttfa = []
    funnel = {
        'landingVisits': 0, 'motionSessions': 0, 'templateSelections': 0,
        'firstAnimations': 0, 'glbExportsOk': 0, 'glbExportsFailed': 0,
        'authSignIns': 0, 'oauthStarts': 0, 'passwordResets': 0,
        'checkoutsStarted': 0, 'paymentsCompleted': 0,
    }
    motion_sessions = set()
    for r in rows:
        sid = r['sessionId']
        props = r['props']
        if r['kind'] == 'error':
            errors += 1
            if r['fatal']:
                fatal_errors += 1
                if sid:
                    crashed.add(sid)
            continue
        name = r['name']
        if name == 'session_interactive':
            if sid:
                sessions.add(sid)
                if r['workspace'] == 'motion':
                    motion_sessions.add(sid)
            ms = props.get('initialInteractiveMs')
            if isinstance(ms, (int, float)) and 0 <= ms < 120000:
                interactive.append(float(ms))
        elif name == 'session_end':
            if sid:
                sessions.add(sid)
            if props.get('crashFree') is False and sid:
                crashed.add(sid)
        elif name in ('landing_view', 'motion_landing_view'):
            funnel['landingVisits'] += 1
        elif name == 'template_selected':
            funnel['templateSelections'] += 1
        elif name == 'first_animation_achieved':
            funnel['firstAnimations'] += 1
            sec = props.get('timeToFirstAnimationSec')
            if isinstance(sec, (int, float)) and 0 <= sec < 86400:
                ttfa.append(float(sec))
        elif name == 'mocap_export_glb':
            v2g_attempts += 1
            if props.get('ok') is True:
                v2g_ok += 1
                funnel['glbExportsOk'] += 1
            else:
                funnel['glbExportsFailed'] += 1
        elif name == 'auth_signed_in':
            funnel['authSignIns'] += 1
        elif name == 'auth_oauth_started':
            funnel['oauthStarts'] += 1
        elif name == 'auth_password_reset_requested':
            funnel['passwordResets'] += 1
        elif name == 'checkout_started':
            funnel['checkoutsStarted'] += 1
        elif name == 'payment_completed':
            funnel['paymentsCompleted'] += 1

    funnel['motionSessions'] = len(motion_sessions)
    interactive.sort()
    ttfa.sort()
    med = lambda arr: None if not arr else (round(arr[len(arr) // 2], 2) if len(arr) % 2 else round((arr[len(arr) // 2 - 1] + arr[len(arr) // 2]) / 2, 2))
    sess_count = len(sessions)
    crashed_count = len(crashed & sessions) if sessions else len(crashed)
    crash_free = round(max(0, sess_count - crashed_count) / sess_count * 100, 2) if sess_count else 100.0
    v2g_pct = round(v2g_ok / v2g_attempts * 100, 2) if v2g_attempts else None
    return {
        "ok": True,
        "storage": "dev-memory",
        "environment": "development",
        "sentryConfigured": bool(os.environ.get("SENTRY_DSN")),
        "feedbackCount": fb_count,
        "kpi": {
            "sessions": sess_count,
            "crashedSessions": crashed_count,
            "crashFreePct": crash_free,
            "fatalErrors": fatal_errors,
            "errors": errors,
            "videoToGlbAttempts": v2g_attempts,
            "videoToGlbSuccesses": v2g_ok,
            "videoToGlbSuccessPct": v2g_pct,
            "medianInteractiveMs": med(interactive),
            "medianTimeToFirstAnimationSec": med(ttfa),
        },
        "funnel": {**funnel, "feedbackSubmitted": fb_count},
    }
try:
    import blend_converter
except Exception as e:
    blend_converter = None
    print(f"[Server] Warning: blend_converter not loaded: {e}", flush=True)

# Cloud/Auth/Billing/AI SaaS runs exclusively on Cloudflare Edge (cloudflare/).
# Local server.py serves static dev assets, WebSocket MCP bridge, /api/telemetry/*,
# and optional local Blender .blend -> .glb conversion.
CLOUD = None

# =============================================================================
# PATHS, LIMITS & HARDENING CONSTANTS
# =============================================================================

SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
MODELS_DIR = os.path.join(SCRIPT_DIR, "models")

# JSON endpoints stay small; uploads are base64 so the body is ~4/3 of the file.
MAX_JSON_BODY_BYTES = int(os.environ.get("STUDIO_MAX_JSON_BYTES", 2 * 1024 * 1024))
MAX_UPLOAD_BYTES = int(os.environ.get("STUDIO_MAX_UPLOAD_BYTES", 50 * 1024 * 1024))
MAX_UPLOAD_BODY_BYTES = 4 * ((MAX_UPLOAD_BYTES + 2) // 3) + 8192

MOCAP_VIDEO_EXTENSIONS = frozenset(('.mp4', '.webm', '.mov', '.mkv', '.m4v', '.avi'))
HUNYUAN_IMAGE_EXTENSIONS = frozenset(('.png', '.jpg', '.jpeg', '.webp', '.bmp'))
MOCAP_UPLOAD_TTL_SECONDS = max(60, int(os.environ.get("STUDIO_MOCAP_UPLOAD_TTL_SEC", "3600")))


def _cleanup_old_mocap_uploads(models_dir, ttl_seconds=None, now=None):
    """Delete expired temporary `uploaded_mocap_*` files inside `models_dir`."""
    ttl = MOCAP_UPLOAD_TTL_SECONDS if ttl_seconds is None else max(0, float(ttl_seconds))
    if not models_dir or not os.path.isdir(models_dir) or os.path.islink(models_dir):
        return 0
    cutoff = (time.time() if now is None else float(now)) - ttl
    removed = 0
    try:
        for entry in os.scandir(models_dir):
            if not entry.name.startswith("uploaded_mocap_"):
                continue
            try:
                if entry.is_symlink() or not entry.is_file(follow_symlinks=False):
                    continue
                if entry.stat(follow_symlinks=False).st_mtime < cutoff:
                    os.unlink(entry.path)
                    removed += 1
            except OSError:
                continue
    except OSError:
        return removed
    return removed

# Script-capable documents must never be served from user-controlled asset folders.
BLOCKED_ASSET_EXTENSIONS = frozenset((
    '.html', '.htm', '.xhtml', '.svg', '.js', '.mjs', '.xml', '.xsl', '.xslx',
    '.php', '.phtml', '.py', '.sh', '.bat', '.cmd', '.ps1',
))
PROTECTED_ASSET_PREFIXES = ('/models/', '/agent_assets/', '/uploads/')
SENSITIVE_TOP_DIRS = ('/cloud_data', '/cloud', '/cloudflare', '/supabase', '/scripts', '/crates', '/audit', '/temp', '/tmp', '/.agents')
SENSITIVE_EXACT_PATHS = frozenset((
    '/ai_config.json', '/cloud_config.json', '/cloud_config.example.json',
    '/cloudflare.config.ts',
    '/server.py', '/mocap_engine.py', '/hunyuan3d_engine.py', '/blend_converter.py',
    '/studio_mcp.py', '/studio-cli.py', '/package.json', '/package-lock.json',
    '/vite.config.js', '/cargo.toml', '/cargo.lock',
    '/dockerfile', '/requirements.txt', '/agents.md', '/roadmap_web_saas.md', '/audit.md',
))
SENSITIVE_EXTENSIONS = frozenset((
    '.py', '.pyc', '.pyo', '.sqlite', '.sqlite3', '.db', '.db-wal', '.db-shm',
    '.env', '.pem', '.key', '.rs', '.toml', '.lock',
))

# Empty token = loopback-only trust (bind 127.0.0.1). Any non-loopback bind
# refuses to start without a token; see run_server().
STUDIO_TOKEN = (os.environ.get("STUDIO_TOKEN") or "").strip()
BIND_HOST = os.environ.get("STUDIO_HOST", "127.0.0.1").strip() or "127.0.0.1"
_ACTIVE_HTTP_PORTS = {8080}


def _env_csv_set(name):
    raw = os.environ.get(name, "") or ""
    return frozenset(part.strip().lower() for part in raw.split(",") if part.strip())

def _load_ai_provider_catalog():
    catalog_path = os.path.join(BASE_DIR, "js", "ai", "ai-provider-catalog.json")
    with open(catalog_path, "r", encoding="utf-8") as fh:
        data = json.load(fh)
    if not isinstance(data, dict) or not isinstance(data.get("providers"), dict):
        raise RuntimeError("Invalid js/ai/ai-provider-catalog.json")
    return data


AI_PROVIDER_CATALOG = _load_ai_provider_catalog()


def _load_export_catalog_spec():
    catalog_path = os.path.join(BASE_DIR, "js", "agent", "catalog", "material-render.json")
    with open(catalog_path, "r", encoding="utf-8") as fh:
        entries = json.load(fh)
    if not isinstance(entries, list):
        raise RuntimeError("Invalid js/agent/catalog/material-render.json")
    for entry in entries:
        if isinstance(entry, dict) and entry.get("name") == "studio_export_model":
            props = entry.get("inputSchema", {}).get("properties", {})
            formats = props.get("format", {}).get("enum")
            compressions = props.get("compression", {}).get("enum")
            if not isinstance(formats, list) or not isinstance(compressions, list):
                raise RuntimeError("Invalid studio_export_model schema in material-render.json")
            return {
                "formats": tuple(formats),
                "compressions": tuple(compressions),
                "defaultFormat": props.get("format", {}).get("default", "glb"),
            }
    raise RuntimeError("studio_export_model missing from material-render.json")


EXPORT_CATALOG_SPEC = _load_export_catalog_spec()
MAX_MANAGED_KEY_ATTEMPTS = 3
MAX_MODEL_ID_LEN = 128

AI_PROVIDER_ENDPOINTS = {
    'openai': AI_PROVIDER_CATALOG['providers']['openai']['endpoint'],
    'gemini': AI_PROVIDER_CATALOG['providers']['gemini']['endpoint'],
    'anthropic': AI_PROVIDER_CATALOG['providers']['anthropic']['endpoint'],
}
ANTHROPIC_API_VERSION = '2023-06-01'
_ANTHROPIC_BASE64_IMAGE_RE = re.compile(r"^data:(image/(?:png|jpeg|gif|webp));base64,([A-Za-z0-9+/=\s]+)$", re.IGNORECASE)
AI_FORBIDDEN_HOSTS = frozenset((
    '169.254.169.254', 'metadata.google.internal', 'metadata.goog', '100.100.100.200',
    'localhost', '127.0.0.1', '0.0.0.0', '::1',
))


def _is_forbidden_ai_host(host):
    h = str(host or "").strip().lower()
    if not h or h in AI_FORBIDDEN_HOSTS:
        return True
    if h == "motapis.com" or h.endswith(".motapis.com") or h.endswith(".internal") or h.endswith(".local"):
        return True
    if re.match(r"^(?:127\.|10\.|169\.254\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)", h):
        return True
    return False


def _parse_key_pool(*sources):
    seen = set()
    out = []
    for src in sources:
        if not src:
            continue
        if isinstance(src, (list, tuple)):
            items = src
        else:
            s = str(src).strip()
            if not s:
                continue
            if s.startswith("["):
                try:
                    parsed = json.loads(s)
                    items = parsed if isinstance(parsed, list) else [s]
                except Exception:
                    items = re.split(r"[\n,;]+", s)
            else:
                items = re.split(r"[\n,;]+", s)
        for raw in items:
            k = str(raw or "").strip()
            if not k or len(k) < 6 or len(k) > 2048 or k.startswith("sk-DIEN_") or k.startswith("sk-YOUR_") or k in seen:
                continue
            seen.add(k)
            out.append(k)
    return out


def _parse_model_list(raw):
    if not raw:
        return []
    items = raw if isinstance(raw, (list, tuple)) else re.split(r"[\n,;]+", str(raw))
    seen = set()
    out = []
    for item in items:
        mid = str(item or "").strip()
        if not mid or len(mid) > MAX_MODEL_ID_LEN or mid in seen:
            continue
        seen.add(mid)
        out.append(mid)
    return out


_TAIL_SECRET_PATTERN_RE = re.compile(
    r"(?:Bearer\s+[A-Za-z0-9._-]*|sk-[A-Za-z0-9._-]*|AIza[0-9A-Za-z_-]*|Bear(?:er)?|sk|AIz?|\\u[0-9a-fA-F]{0,3}|\\)$",
    flags=re.IGNORECASE,
)
_TRANSIENT_429_CODES = {
    "rate_limit_exceeded", "rate_limit", "too_many_requests", "tokens_per_minute", "requests_per_minute",
}
_ALLOWED_429_WRAPPER_TYPES = _TRANSIENT_429_CODES | {"rate_limit_error", "requests", "tokens"}
_QUOTA_ERROR_CODES = {
    "insufficient_quota", "quota_exceeded", "billing_hard_limit_reached",
    "account_quota_exceeded", "billing_not_active", "credit_balance_too_low",
}
_AUTH_ERROR_CODES = {
    "invalid_api_key", "authentication_error", "permission_error", "permission_denied",
    "unauthenticated", "unauthorized", "forbidden", "account_deactivated", "invalid_auth",
}
_VALIDATION_ERROR_CODES = {
    "invalid_request_error", "invalid_argument", "bad_request", "model_not_found",
    "context_length_exceeded", "content_policy_violation", "unsupported_parameter", "failed_precondition",
}
_TRANSIENT_503_CODES = {
    "service_unavailable", "overloaded", "overloaded_error", "unavailable",
    "capacity_exceeded", "engine_overloaded_error", "model_overloaded",
    "server_overloaded", "temporarily_unavailable",
}
_ALLOWED_503_WRAPPER_TYPES = _TRANSIENT_503_CODES | {"server_error", "api_error"}
_MAX_SSE_JSON_LINE_CHARS = 65536
_SSE_DATA_LINE_RE = re.compile(r"^(data:[ \t]*)(.*)$", re.DOTALL)
_JSON_ESCAPE_SCAN_RE = re.compile(r"\\(?:u([0-9a-fA-F]{4})|/)")
_MALFORMED_REDACTED_ENVELOPE = '{"error":{"code":"E_UPSTREAM_REDACTED","message":"[REDACTED]"}}'


def _normalize_secret_list(secrets=()):
    out = []
    seen = set()
    for s in secrets or ():
        clean = str(s or "").strip()
        if 6 <= len(clean) <= 4096 and clean not in seen:
            seen.add(clean)
            out.append(clean)
    return out


def _redact_secrets(text, secrets=()):
    out = str(text or "")
    for clean in _normalize_secret_list(secrets):
        out = out.replace(clean, "[REDACTED]")
    out = re.sub(r"Bearer\s+[A-Za-z0-9._-]{8,}", "Bearer [REDACTED]", out, flags=re.IGNORECASE)
    out = re.sub(r"\b(?:sk-[A-Za-z0-9._-]{8,}|AIza[0-9A-Za-z_-]{12,})\b", "[REDACTED]", out)
    return out


def _redact_content_text_blocks(blocks, secret_list, state=None):
    carry = ""
    last_blk = None
    for blk in blocks:
        if not isinstance(blk, dict) or blk.get("type") != "text" or not isinstance(blk.get("text"), str):
            continue
        last_blk = blk
        combined = carry + blk["text"]
        exact = _replace_exact_known_secrets(combined, secret_list)
        hold = _compute_channel_tail_hold(exact, secret_list)
        emit_end = max(0, len(exact) - hold)
        emit = _redact_secrets(exact[:emit_end], secret_list) if emit_end > 0 else ""
        carry = exact[emit_end:]
        if emit != blk["text"]:
            blk["text"] = emit
            if state is not None:
                state["changed"] = True
    if carry and last_blk is not None:
        safe = _redact_secrets(carry, secret_list)
        last_blk["text"] += safe
        if safe != carry and state is not None:
            state["changed"] = True


def _redact_json_value_tracked(value, secrets, state):
    if isinstance(value, str):
        safe = _redact_secrets(value, secrets)
        if safe != value:
            state["changed"] = True
        return safe
    if isinstance(value, list):
        return [_redact_json_value_tracked(item, secrets, state) for item in value]
    if isinstance(value, dict):
        out = {}
        for k, v in value.items():
            # Match across original blocks before masking individual prefixes.
            if k == "content" and isinstance(v, list) and len(v) > 1:
                v = [dict(b) if isinstance(b, dict) and b.get("type") == "text" else b for b in v]
                _redact_content_text_blocks(v, _normalize_secret_list(secrets), state)
            k_str = str(k)
            safe_k = _redact_secrets(k_str, secrets)
            if safe_k != k_str:
                state["changed"] = True
            out[safe_k] = _redact_json_value_tracked(v, secrets, state)
        return out
    return value


def _redact_json_value(value, secrets=()):
    if isinstance(value, str):
        return _redact_secrets(value, secrets)
    if isinstance(value, list):
        return [_redact_json_value(item, secrets) for item in value]
    if isinstance(value, dict):
        if isinstance(value.get("content"), list) and len(value["content"]) > 1:
            return _redact_json_value_tracked(value, secrets, {"changed": False})
        return {_redact_secrets(str(k), secrets): _redact_json_value(v, secrets) for k, v in value.items()}
    return value


def _decode_json_escapes_for_scan(raw):
    def _repl(match):
        hx = match.group(1)
        return chr(int(hx, 16)) if hx else "/"
    return _JSON_ESCAPE_SCAN_RE.sub(_repl, str(raw or ""))


_CHANNEL_TAIL_PATTERN_RE = re.compile(
    r"(?:^|[^A-Za-z0-9_-])(Bearer\s+[A-Za-z0-9._-]*|sk-[A-Za-z0-9._-]*|AIza[0-9A-Za-z_-]*|Bear(?:er)?|sk|AIz?)$",
    re.IGNORECASE,
)
_MAX_REDACTOR_CHANNELS = 64


def _replace_exact_known_secrets(text, secret_list):
    out = str(text or "")
    if not secret_list:
        return out
    for clean in sorted(secret_list, key=len, reverse=True):
        if clean in out:
            out = out.replace(clean, "[REDACTED]")
    return out


def _compute_channel_tail_hold(raw_text, secret_list):
    hold = 0
    for secret in secret_list:
        max_check = min(len(raw_text), len(secret) - 1)
        for length in range(max_check, hold, -1):
            if raw_text.endswith(secret[:length]):
                hold = length
                break
    m = _CHANNEL_TAIL_PATTERN_RE.search(raw_text)
    if m and len(m.group(1)) > hold:
        hold = len(m.group(1))
    return hold


class _SseChannelCarryRedactor:
    def __init__(self, secret_list):
        self.secret_list = secret_list
        self.channels = {}
        self.max_ant_idx = -1
        self.open_ant_text_idx = None

    def _process_delta(self, key, meta, raw_delta):
        st = self.channels.get(key)
        if st is None:
            if len(self.channels) >= _MAX_REDACTOR_CHANNELS:
                return True, "", False
            st = {**meta, "carry": ""}
            self.channels[key] = st
        combined_delta = st["carry"] + raw_delta
        if len(combined_delta) > _MAX_SSE_JSON_LINE_CHARS:
            st["carry"] = ""
            return True, "", False
        exact = _replace_exact_known_secrets(combined_delta, self.secret_list)
        hold = _compute_channel_tail_hold(exact, self.secret_list)
        if hold >= 4096:
            st["carry"] = ""
            return True, "", False
        emit_end = max(0, len(exact) - hold)
        emit = _redact_secrets(exact[:emit_end], self.secret_list) if emit_end > 0 else ""
        st["carry"] = exact[emit_end:]
        return False, emit, (emit != raw_delta)

    def _format_flushed(self, st, text):
        if not text:
            return ""
        if st["proto"] == "anthropic_text":
            if self.open_ant_text_idx is not None:
                payload = json.dumps({"type": "content_block_delta", "index": self.open_ant_text_idx, "delta": {"type": "text_delta", "text": text}}, ensure_ascii=False, separators=(",", ":"))
                return f"event: content_block_delta\ndata: {payload}\n\n"
            self.max_ant_idx += 1
            idx = self.max_ant_idx
            p1 = json.dumps({"type": "content_block_start", "index": idx, "content_block": {"type": "text", "text": text}}, ensure_ascii=False, separators=(",", ":"))
            p2 = json.dumps({"type": "content_block_stop", "index": idx}, ensure_ascii=False, separators=(",", ":"))
            return f"event: content_block_start\ndata: {p1}\n\nevent: content_block_stop\ndata: {p2}\n\n"
        if st["proto"] == "anthropic":
            field = st["field"]
            delta_obj = (
                {"type": "text_delta", "text": text} if field == "text"
                else ({"type": "thinking_delta", "thinking": text} if field == "thinking"
                      else {"type": "input_json_delta", "partial_json": text})
            )
            payload = json.dumps({"type": "content_block_delta", "index": st["index"], "delta": delta_obj}, ensure_ascii=False, separators=(",", ":"))
            return f"event: content_block_delta\ndata: {payload}\n\n"
        if st["proto"] == "openai_tool":
            payload = json.dumps({"choices": [{"index": st["index"], "delta": {"tool_calls": [{"index": st["tool_index"], "function": {"arguments": text}}]}}]}, ensure_ascii=False, separators=(",", ":"))
            return f"data: {payload}\n\n"
        payload = json.dumps({"choices": [{"index": st["index"], "delta": {st["field"]: text}}]}, ensure_ascii=False, separators=(",", ":"))
        return f"data: {payload}\n\n"

    def flush_matching(self, predicate=None):
        parts = []
        for st in self.channels.values():
            if not st["carry"]:
                continue
            if predicate is not None and not predicate(st):
                continue
            safe = _redact_secrets(st["carry"], self.secret_list)
            st["carry"] = ""
            parts.append(self._format_flushed(st, safe))
        return "".join(parts)

    def apply_to_parsed(self, parsed, redacted, state):
        if not isinstance(parsed, dict):
            return "", False
        ev_type = parsed.get("type")
        if ev_type == "content_block_start" and isinstance(parsed.get("content_block"), dict):
            idx = parsed.get("index") if isinstance(parsed.get("index"), int) else 0
            if idx > self.max_ant_idx:
                self.max_ant_idx = idx
            blk = parsed["content_block"]
            rblk = redacted.get("content_block") if isinstance(redacted, dict) else None
            if blk.get("type") == "text":
                self.open_ant_text_idx = idx
                if isinstance(blk.get("text"), str) and blk["text"] and isinstance(rblk, dict):
                    ov, emit, changed = self._process_delta("ant:text", {"proto": "anthropic_text"}, blk["text"])
                    if ov:
                        return "", True
                    rblk["text"] = emit
                    if changed:
                        state["changed"] = True
            return "", False
        if ev_type == "content_block_delta" and isinstance(parsed.get("delta"), dict):
            idx = parsed.get("index") if isinstance(parsed.get("index"), int) else 0
            if idx > self.max_ant_idx:
                self.max_ant_idx = idx
            delta = parsed["delta"]
            dt = delta.get("type")
            field = "text" if dt == "text_delta" else ("thinking" if dt == "thinking_delta" else ("partial_json" if dt == "input_json_delta" else None))
            if field and isinstance(delta.get(field), str):
                key = "ant:text" if field == "text" else f"ant:{field}:{idx}"
                meta = {"proto": "anthropic_text"} if field == "text" else {"proto": "anthropic", "index": idx, "field": field}
                ov, emit, changed = self._process_delta(key, meta, delta[field])
                if ov:
                    return "", True
                redacted["delta"][field] = emit
                if changed:
                    state["changed"] = True
            return "", False
        if ev_type == "content_block_stop":
            idx = parsed.get("index") if isinstance(parsed.get("index"), int) else 0
            if idx > self.max_ant_idx:
                self.max_ant_idx = idx
            if self.open_ant_text_idx == idx:
                self.open_ant_text_idx = None
            return self.flush_matching(lambda st: st["proto"] == "anthropic" and st["index"] == idx), False
        if ev_type in ("message_delta", "message_stop", "error") or parsed.get("error"):
            return self.flush_matching(None), False

        choices = parsed.get("choices")
        if isinstance(choices, list):
            pre_parts = []
            r_choices = redacted.get("choices") if isinstance(redacted, dict) else None
            for i, ch in enumerate(choices):
                if not isinstance(ch, dict):
                    continue
                rch = r_choices[i] if isinstance(r_choices, list) and i < len(r_choices) and isinstance(r_choices[i], dict) else None
                idx = ch.get("index") if isinstance(ch.get("index"), int) else i
                delta = ch.get("delta")
                rdelta = rch.get("delta") if isinstance(rch, dict) else None
                if isinstance(delta, dict) and isinstance(rdelta, dict):
                    for field in ("content", "reasoning_content", "thinking"):
                        if isinstance(delta.get(field), str):
                            ov, emit, changed = self._process_delta(f"oai:{field}:{idx}", {"proto": "openai", "index": idx, "field": field}, delta[field])
                            if ov:
                                return "", True
                            rdelta[field] = emit
                            if changed:
                                state["changed"] = True
                    tcs = delta.get("tool_calls")
                    rtcs = rdelta.get("tool_calls")
                    if isinstance(tcs, list) and isinstance(rtcs, list):
                        for j, tc in enumerate(tcs):
                            if not isinstance(tc, dict) or j >= len(rtcs) or not isinstance(rtcs[j], dict):
                                continue
                            fn = tc.get("function")
                            rfn = rtcs[j].get("function")
                            t_idx = tc.get("index") if isinstance(tc.get("index"), int) else j
                            if isinstance(fn, dict) and isinstance(rfn, dict) and isinstance(fn.get("arguments"), str):
                                ov, emit, changed = self._process_delta(
                                    f"oai:tool:{idx}:{t_idx}",
                                    {"proto": "openai_tool", "index": idx, "tool_index": t_idx},
                                    fn["arguments"],
                                )
                                if ov:
                                    return "", True
                                rfn["arguments"] = emit
                                if changed:
                                    state["changed"] = True
                if ch.get("finish_reason") is not None:
                    pre_parts.append(self.flush_matching(lambda st, _i=idx: st["proto"] in ("openai", "openai_tool") and st["index"] == _i))
            return "".join(pre_parts), False
        return "", False


def _redact_sse_data_line(line, secret_list, channel_redactor=None, out_meta=None):
    match = _SSE_DATA_LINE_RE.match(line)
    if not match:
        return _redact_secrets(line, secret_list)
    prefix, payload = match.group(1), match.group(2)
    trimmed = payload.strip()
    if not trimmed:
        return line
    if trimmed == "[DONE]":
        if out_meta is not None and channel_redactor is not None:
            out_meta["pre_flush"] = channel_redactor.flush_matching(None)
        return line
    if trimmed[0] in '{["':
        try:
            parsed = json.loads(payload)
            state = {"changed": False}
            redacted = _redact_json_value_tracked(parsed, secret_list, state)
            if channel_redactor is not None:
                pre_flush, ov = channel_redactor.apply_to_parsed(parsed, redacted, state)
                if ov:
                    if out_meta is not None:
                        out_meta["overflowed"] = True
                    return ""
                if out_meta is not None and pre_flush:
                    out_meta["pre_flush"] = pre_flush
            if state["changed"]:
                return prefix + json.dumps(redacted, ensure_ascii=False, separators=(",", ":"))
            return _redact_secrets(line, secret_list)
        except Exception:
            decoded = _decode_json_escapes_for_scan(payload)
            if _redact_secrets(decoded, secret_list) != decoded:
                return prefix + _MALFORMED_REDACTED_ENVELOPE
            return _redact_secrets(line, secret_list)
    decoded = _decode_json_escapes_for_scan(payload)
    if _redact_secrets(decoded, secret_list) != decoded:
        return prefix + _MALFORMED_REDACTED_ENVELOPE
    return _redact_secrets(line, secret_list)


# Do not forward a partial JSON string whose decoded value can span chunks.
_OVERSIZED_DATA = 'data: {"error":{"code":"E_SSE_LINE_TOO_LONG","message":"SSE data line too long"}}'


def _compute_stream_tail_hold(raw_text, secret_list):
    hold = 0
    for secret in secret_list:
        max_check = min(len(raw_text), len(secret))
        for length in range(max_check, hold, -1):
            if raw_text.endswith(secret[:length]):
                hold = length
                break
    m = _TAIL_SECRET_PATTERN_RE.search(raw_text)
    if m and len(m.group(0)) > hold:
        hold = len(m.group(0))
    return min(hold, 4096)


def _find_next_sse_eol(text):
    length = len(text)
    for i, ch in enumerate(text):
        if ch == "\n":
            return i, "\n", 1
        if ch == "\r":
            if i + 1 < length and text[i + 1] == "\n":
                return i, "\r\n", 2
            return i, "\n", 1
    return None


def _iter_redacted_sse_chunks(resp, secrets=()):
    secret_list = _normalize_secret_list(secrets)
    channel_redactor = _SseChannelCarryRedactor(secret_list)
    decoder = codecs.getincrementaldecoder("utf-8-sig")("replace")
    carry = ""
    pending_event_line = ""
    pending_data_lines = []
    pending_data_chars = 0
    discarding_data = skip_lf = pending_done = raw_line_open = False
    read_chunk = getattr(resp, "read1", None) or resp.readline

    def overflow():
        nonlocal pending_done, pending_event_line, pending_data_lines, pending_data_chars
        # A synthetic blank line must never complete an unterminated [DONE].
        lead = "event: error\n\n" if pending_done else "\r\n"
        pending_done = False
        pending_event_line = ""
        pending_data_lines = []
        pending_data_chars = 0
        return f"{lead}{_OVERSIZED_DATA}\n\n".encode("utf-8")

    def flush_pending_data(dispatch, blank_eol):
        nonlocal pending_done, pending_event_line, pending_data_lines, pending_data_chars
        out_chunks = []
        if not pending_data_lines:
            if dispatch and pending_event_line:
                out_chunks.append(pending_event_line.encode("utf-8"))
                pending_event_line = ""
            if dispatch and blank_eol:
                if not raw_line_open:
                    pending_done = False
                out_chunks.append(blank_eol.encode("utf-8"))
            return out_chunks
        first_prefix = pending_data_lines[0][0]
        last_eol = pending_data_lines[-1][2]
        joined = first_prefix + "\n".join(item[1] for item in pending_data_lines)
        pending_data_lines = []
        pending_data_chars = 0
        meta = {"pre_flush": "", "overflowed": False}
        safe = _redact_sse_data_line(joined, secret_list, channel_redactor, meta)
        if meta["overflowed"]:
            return [overflow()]
        if meta["pre_flush"]:
            out_chunks.append(meta["pre_flush"].encode("utf-8"))
        if pending_event_line:
            out_chunks.append(pending_event_line.encode("utf-8"))
            pending_event_line = ""
        if not dispatch and safe.startswith("data:") and ("[DONE]" in safe or '"message_stop"' in safe):
            pending_done = True
        if "\n" in safe and safe.startswith(first_prefix):
            parts = safe[len(first_prefix):].split("\n")
            out_chunks.append("".join(f"{first_prefix}{p}{last_eol}" for p in parts).encode("utf-8"))
        else:
            out_chunks.append((safe + last_eol).encode("utf-8"))
        if dispatch and blank_eol:
            pending_done = False
            out_chunks.append(blank_eol.encode("utf-8"))
        return out_chunks

    while True:
        try:
            chunk = read_chunk(16384)
        except (OSError, HTTPException):
            # Headers are already sent. Never translate an upstream reset into clean EOF.
            yield b'event: error\ndata: {"error":{"code":"E_SSE_INTERRUPTED","message":"AI stream interrupted"}}\n\n'
            return
        if not chunk:
            break
        decoded = decoder.decode(chunk, final=False)
        if not decoded:
            continue
        combined = carry + (decoded[1:] if skip_lf and decoded.startswith("\n") else decoded)
        skip_lf = combined.endswith("\r")
        if not combined:
            continue
        eol_match = _find_next_sse_eol(combined)
        while eol_match is not None:
            idx, eol, adv = eol_match
            line = combined[:idx]
            combined = combined[idx + adv :]
            if not discarding_data:
                if line.startswith("data:") and len(line) > _MAX_SSE_JSON_LINE_CHARS:
                    yield overflow()
                elif line.startswith("data:"):
                    if pending_data_chars + len(line) > _MAX_SSE_JSON_LINE_CHARS:
                        yield overflow()
                    else:
                        m = _SSE_DATA_LINE_RE.match(line)
                        if not pending_data_lines and m.group(2).strip() == "[DONE]":
                            pre = channel_redactor.flush_matching(None)
                            if pre:
                                yield pre.encode("utf-8")
                            if pending_event_line:
                                yield pending_event_line.encode("utf-8")
                                pending_event_line = ""
                            pending_done = True
                            yield (line + eol).encode("utf-8")
                        else:
                            pending_data_lines.append((m.group(1), m.group(2), eol))
                            pending_data_chars += len(line)
                            if '"message_stop"' in m.group(2):
                                pending_done = True
                elif line == "":
                    for c in flush_pending_data(True, eol):
                        yield c
                elif line.startswith("event:"):
                    if pending_data_lines:
                        for c in flush_pending_data(False, ""):
                            yield c
                    if pending_event_line:
                        yield pending_event_line.encode("utf-8")
                    pending_event_line = _redact_secrets(line, secret_list) + eol
                else:
                    yield (_redact_secrets(line, secret_list) + eol).encode("utf-8")
            raw_line_open = False
            discarding_data = False
            eol_match = _find_next_sse_eol(combined)
        if not combined:
            carry = ""
            continue
        if discarding_data:
            continue
        if combined.startswith("data:") or "data:".startswith(combined) or combined.startswith("event:") or "event:".startswith(combined):
            if len(combined) > _MAX_SSE_JSON_LINE_CHARS:
                yield overflow()
                discarding_data = True
                carry = ""
            else:
                carry = combined
            continue
        if pending_event_line:
            yield pending_event_line.encode("utf-8")
            pending_event_line = ""
        hold = _compute_stream_tail_hold(combined, secret_list)
        emit_end = max(0, len(combined) - hold)
        if emit_end > 0:
            raw_line_open = True
            prefix = combined[:emit_end]
            safe_prefix = _redact_secrets(prefix, secret_list)
            yield safe_prefix.encode("utf-8")
        carry = combined[emit_end:]
    tail = carry + decoder.decode(b"", final=True)
    if tail and not discarding_data and tail.startswith("data:"):
        if len(tail) > _MAX_SSE_JSON_LINE_CHARS or pending_data_chars + len(tail) > _MAX_SSE_JSON_LINE_CHARS:
            yield overflow()
            discarding_data = True
        else:
            m = _SSE_DATA_LINE_RE.match(tail)
            pending_data_lines.append((m.group(1), m.group(2), ""))
            pending_data_chars += len(tail)
    if pending_data_lines:
        for c in flush_pending_data(False, ""):
            yield c
    remaining = channel_redactor.flush_matching(None)
    if remaining:
        yield remaining.encode("utf-8")
    if pending_event_line:
        yield pending_event_line.encode("utf-8")
        pending_event_line = ""
    if tail and not discarding_data and not tail.startswith("data:"):
        yield _redact_secrets(tail, secret_list).encode("utf-8")


def _classify_upstream_http_error(status, body_text="", provider=""):
    parsed = None
    try:
        parsed = json.loads(str(body_text or ""))
    except Exception:
        parsed = None
    has_err_obj = isinstance(parsed, dict) and isinstance(parsed.get("error"), dict)
    err_obj = parsed.get("error") if has_err_obj else {}
    err_type = str(err_obj.get("type") or "").strip().lower()
    raw_code = err_obj.get("code")
    err_code = str("" if raw_code is None else raw_code).strip().lower()
    err_status = str(err_obj.get("status") or "").strip().lower()
    err_msg = str(err_obj.get("message") or "").lower()
    raw_lower = str(body_text or "").lower()
    fields = [f for f in (err_type, err_code, err_status) if f]
    status_str = str(status)
    prov = str(provider or "").strip().lower()

    is_quota = (
        any(f in _QUOTA_ERROR_CODES for f in fields)
        or any(w in (err_msg or raw_lower) for w in ("insufficient_quota", "quota", "billing", "credit", "payment", "plan limit"))
    )
    is_auth = (
        any(f in _AUTH_ERROR_CODES for f in fields)
        or any(w in err_msg for w in ("invalid_api_key", "invalid api key", "unauthorized", "forbidden", "permission denied", "unauthenticated"))
    )
    is_validation = any(f in _VALIDATION_ERROR_CODES for f in fields)

    if status in (401, 403):
        return {"status": status, "out_status": status, "code": "E_PROVIDER_AUTH", "category": "auth", "can_rotate": False, "retryable_safe": False}
    if status == 404:
        return {"status": status, "out_status": 404, "code": "E_PROVIDER", "category": "upstream_rejected", "can_rotate": False, "retryable_safe": False}
    if status == 429:
        if is_quota:
            return {"status": status, "out_status": 429, "code": "E_PROVIDER_QUOTA", "category": "provider_quota", "can_rotate": False, "retryable_safe": False}
        if is_auth:
            return {"status": status, "out_status": 429, "code": "E_PROVIDER_AUTH", "category": "auth", "can_rotate": False, "retryable_safe": False}
        if is_validation:
            return {"status": status, "out_status": 429, "code": "E_UPSTREAM_UNCERTAIN", "category": "upstream_uncertain", "can_rotate": False, "retryable_safe": False}
        no_conflict_429 = (
            (not err_code or err_code == status_str or err_code in _TRANSIENT_429_CODES)
            and (not err_type or err_type in _ALLOWED_429_WRAPPER_TYPES)
            and (not err_status or err_status == "resource_exhausted" or err_status in _TRANSIENT_429_CODES)
        )
        is_structured_rate = has_err_obj and no_conflict_429 and (
            err_type in _TRANSIENT_429_CODES
            or err_code in _TRANSIENT_429_CODES
            or (prov == "anthropic" and err_type == "rate_limit_error" and not err_code and not err_status)
            or (err_status == "resource_exhausted" and any(w in err_msg for w in ("rate", "rpm", "tpm", "limit", "too many")))
        )
        if is_structured_rate:
            return {"status": status, "out_status": 429, "code": "E_PROVIDER_TRANSIENT", "category": "upstream_transient", "can_rotate": True, "retryable_safe": True}
        return {"status": status, "out_status": 429, "code": "E_UPSTREAM_UNCERTAIN", "category": "upstream_uncertain", "can_rotate": False, "retryable_safe": False}
    if status == 503:
        if is_quota:
            return {"status": status, "out_status": 502, "code": "E_PROVIDER_QUOTA", "category": "provider_quota", "can_rotate": False, "retryable_safe": False}
        if is_auth:
            return {"status": status, "out_status": 502, "code": "E_PROVIDER_AUTH", "category": "auth", "can_rotate": False, "retryable_safe": False}
        if is_validation:
            return {"status": status, "out_status": 502, "code": "E_UPSTREAM_UNCERTAIN", "category": "upstream_uncertain", "can_rotate": False, "retryable_safe": False}
        no_conflict_503 = (
            (not err_code or err_code == status_str or err_code in _TRANSIENT_503_CODES)
            and (not err_type or err_type in _ALLOWED_503_WRAPPER_TYPES)
            and (not err_status or err_status in _TRANSIENT_503_CODES)
        )
        is_structured_503 = has_err_obj and no_conflict_503 and (
            err_code in _TRANSIENT_503_CODES
            or err_type in _TRANSIENT_503_CODES
            or err_status in _TRANSIENT_503_CODES
        )
        if is_structured_503:
            return {"status": status, "out_status": 502, "code": "E_PROVIDER_TRANSIENT", "category": "upstream_transient", "can_rotate": True, "retryable_safe": True}
        return {"status": status, "out_status": 502, "code": "E_UPSTREAM_UNCERTAIN", "category": "upstream_uncertain", "can_rotate": False, "retryable_safe": False}
    if status == 529 and prov == "anthropic":
        if is_quota:
            return {"status": status, "out_status": 502, "code": "E_PROVIDER_QUOTA", "category": "provider_quota", "can_rotate": False, "retryable_safe": False}
        if is_auth:
            return {"status": status, "out_status": 502, "code": "E_PROVIDER_AUTH", "category": "auth", "can_rotate": False, "retryable_safe": False}
        if is_validation:
            return {"status": status, "out_status": 502, "code": "E_UPSTREAM_UNCERTAIN", "category": "upstream_uncertain", "can_rotate": False, "retryable_safe": False}
        if has_err_obj and err_type == "overloaded_error" and not err_code and not err_status:
            return {"status": status, "out_status": 502, "code": "E_PROVIDER_TRANSIENT", "category": "upstream_transient", "can_rotate": True, "retryable_safe": True}
        return {"status": status, "out_status": 502, "code": "E_UPSTREAM_UNCERTAIN", "category": "upstream_uncertain", "can_rotate": False, "retryable_safe": False}
    if status >= 500:
        return {"status": status, "out_status": 502, "code": "E_UPSTREAM_UNCERTAIN", "category": "upstream_uncertain", "can_rotate": False, "retryable_safe": False}
    return {"status": status, "out_status": 400 if status == 400 else 502, "code": "E_PROVIDER", "category": "upstream_rejected", "can_rotate": False, "retryable_safe": False}


_MAX_CHAT_IMAGES_PER_REQUEST = 6
_MAX_CHAT_IMAGE_RAW_BYTES = 1_500_000
_STRICT_DATA_IMAGE_URI_RE = re.compile(r"^data:(image/(?:png|jpeg|webp|gif));base64,([A-Za-z0-9+/=\s]+)$", re.IGNORECASE)
_IMAGE_CTRL_CHAR_RE = re.compile(r"[\x00-\x1f\x7f]")


def _detect_image_signature(raw_bytes):
    if not isinstance(raw_bytes, (bytes, bytearray)) or len(raw_bytes) < 4:
        return None
    if len(raw_bytes) >= 8 and raw_bytes[:8] == b"\x89PNG\r\n\x1a\n":
        return "image/png"
    if len(raw_bytes) >= 3 and raw_bytes[:3] == b"\xff\xd8\xff":
        return "image/jpeg"
    if len(raw_bytes) >= 12 and raw_bytes[:4] == b"RIFF" and raw_bytes[8:12] == b"WEBP":
        return "image/webp"
    if len(raw_bytes) >= 6 and raw_bytes[:6] in (b"GIF87a", b"GIF89a"):
        return "image/gif"
    return None


def _validate_chat_image_data_url(raw_url):
    if not isinstance(raw_url, str):
        raise AgentRequestError("E_INVALID_IMAGE_URL", "Image URL must be a valid base64 data:image URI.", 400)
    trimmed = raw_url.strip()
    if not trimmed or _IMAGE_CTRL_CHAR_RE.search(trimmed):
        raise AgentRequestError("E_INVALID_IMAGE_URL", "Image URL is empty or contains disallowed control characters.", 400)
    if trimmed.lower().startswith("data:image/svg+xml"):
        raise AgentRequestError("E_INVALID_IMAGE_URL", "SVG images (image/svg+xml) are rejected for security.", 400)
    if not trimmed.lower().startswith("data:image/"):
        raise AgentRequestError("E_INVALID_IMAGE_URL", "Only base64 data:image/(png|jpeg|webp|gif) URIs are allowed; remote, blob, and file URLs are rejected.", 400)
    m = _STRICT_DATA_IMAGE_URI_RE.match(trimmed)
    if not m:
        raise AgentRequestError("E_INVALID_IMAGE_URL", "Unsupported image format (only base64 PNG, JPEG, WebP, GIF are permitted).", 400)
    mime = m.group(1).lower()
    clean_b64 = re.sub(r"\s+", "", m.group(2))
    if not clean_b64 or len(clean_b64) % 4 != 0:
        raise AgentRequestError("E_INVALID_IMAGE_URL", "Invalid base64 image payload.", 400)
    if (len(clean_b64) * 3) // 4 > _MAX_CHAT_IMAGE_RAW_BYTES + 3:
        raise AgentRequestError("E_IMAGE_TOO_LARGE", "Image exceeds maximum allowed byte size.", 413)
    try:
        raw_bytes = base64.b64decode(clean_b64, validate=True)
        if not raw_bytes or base64.b64encode(raw_bytes).decode("ascii") != clean_b64:
            raise ValueError("non-canonical base64")
    except Exception:
        raise AgentRequestError("E_INVALID_IMAGE_URL", "Image payload is not valid strict base64.", 400) from None
    if len(raw_bytes) > _MAX_CHAT_IMAGE_RAW_BYTES:
        raise AgentRequestError("E_IMAGE_TOO_LARGE", "Image exceeds maximum allowed byte size.", 413)
    detected = _detect_image_signature(raw_bytes)
    if not detected or detected != mime:
        raise AgentRequestError("E_INVALID_IMAGE_SIGNATURE", f"Binary image signature does not match declared MIME ({mime}).", 400)
    return mime, clean_b64, len(raw_bytes)


def _validate_chat_message_images(messages):
    if not isinstance(messages, list):
        return 0
    count = 0
    for msg in messages:
        content = msg.get("content") if isinstance(msg, dict) else None
        if not isinstance(content, list):
            continue
        for part in content:
            if not isinstance(part, dict):
                raise AgentRequestError("E_INVALID_ARG", "Invalid message content part.", 400)
            if not (part.get("type") == "image_url" or "image_url" in part):
                continue
            if part.get("type") != "image_url":
                raise AgentRequestError("E_INVALID_IMAGE_URL", "Image content part must have type='image_url'.", 400)
            img = part.get("image_url")
            if isinstance(img, str):
                raw_url = img
            elif isinstance(img, dict):
                raw_url = img.get("url")
            else:
                raise AgentRequestError("E_INVALID_IMAGE_URL", "Malformed image_url part.", 400)
            count += 1
            if count > _MAX_CHAT_IMAGES_PER_REQUEST:
                raise AgentRequestError("E_TOO_MANY_IMAGES", f"Maximum {_MAX_CHAT_IMAGES_PER_REQUEST} images allowed per request.", 400)
            _validate_chat_image_data_url(raw_url)
    return count


def _messages_contain_image(messages):
    if not isinstance(messages, list):
        return False
    for msg in messages:
        content = msg.get("content") if isinstance(msg, dict) else None
        if isinstance(content, list):
            for part in content:
                if isinstance(part, dict) and (part.get("type") == "image_url" or part.get("image_url")):
                    return True
    return False


def _validate_custom_endpoint_url(raw):
    text = str(raw or "").strip()
    if not text:
        return None
    try:
        parsed = urlsplit(text)
    except ValueError:
        return None
    if parsed.scheme != "https" or not parsed.hostname:
        return None
    if parsed.username is not None or parsed.password is not None or parsed.query or parsed.fragment:
        return None
    host = parsed.hostname.lower()
    if _is_forbidden_ai_host(host):
        return None
    path = parsed.path.rstrip("/")
    if not path.endswith("/chat/completions"):
        path += "/chat/completions"
    port = f":{parsed.port}" if parsed.port else ""
    return f"https://{host}{port}{path}"


class _NoRedirectHandler(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        raise urllib.error.HTTPError(req.full_url, code, f"Redirect blocked ({code})", headers, fp)


def _ai_urlopen(req, timeout=95):
    opener = urllib.request.build_opener(_NoRedirectHandler())
    return opener.open(req, timeout=timeout)


# Custom MIME types mapping
CUSTOM_MIME_TYPES = {
    '.js': 'application/javascript; charset=utf-8',
    '.mjs': 'application/javascript; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.html': 'text/html; charset=utf-8',
    '.htm': 'text/html; charset=utf-8',
    '.obj': 'text/plain; charset=utf-8',
    '.mtl': 'text/plain; charset=utf-8',
    '.stl': 'model/stl',
    '.gltf': 'model/gltf+json',
    '.glb': 'model/gltf-binary',
    '.bin': 'application/octet-stream',
    '.wasm': 'application/wasm',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.svg': 'image/svg+xml',
    '.webp': 'image/webp',
    '.mp4': 'video/mp4',
    '.webm': 'video/webm',
    '.md': 'text/markdown; charset=utf-8',
    '.gz': 'application/gzip',
    '.task': 'application/octet-stream',
    '.xml': 'application/xml; charset=utf-8',
    '.txt': 'text/plain; charset=utf-8',
    '.webmanifest': 'application/manifest+json; charset=utf-8',
    '.hdr': 'image/vnd.radiance',
    '.blend.json': 'application/json; charset=utf-8',
    '.web3d': 'application/json; charset=utf-8',
}

# =============================================================================
# BRIDGE STATE & WEBSOCKET HUB (PORT 8082)
# =============================================================================

_EXPORT_CANCELLED = object()


class StudioBridgeHub:
    def __init__(self, config_file=None):
        # Ordered: the last registered client is the active studio tab.
        self.connected_clients = []
        self._clients_lock = threading.Lock()
        self.pending_futures = {}
        self.pending_exports = {}
        self.pending_ws = {}
        self.active_request_ids = set()
        self.loop = None
        self._config_lock = threading.RLock()
        self._config_file_stat = None
        self.config_file = config_file or os.path.join(BASE_DIR, "ai_config.json")
        env_custom_ep = _validate_custom_endpoint_url(os.environ.get("CUSTOM_API_ENDPOINT", ""))
        # Mandatory independent endpoint binding: never infer bound endpoint from CUSTOM_API_ENDPOINT.
        env_custom_bound = _validate_custom_endpoint_url(os.environ.get("CUSTOM_API_BOUND_ENDPOINT", ""))
        env_custom_keys = (
            _parse_key_pool(os.environ.get("CUSTOM_API_KEYS", ""), os.environ.get("CUSTOM_API_KEY", ""))
            if (env_custom_ep and env_custom_bound and env_custom_ep == env_custom_bound)
            else []
        )
        env_custom_models = _parse_model_list(os.environ.get("CUSTOM_ALLOWED_MODELS", "")) if env_custom_ep else []
        env_custom_vision = _parse_model_list(os.environ.get("CUSTOM_VISION_MODELS", "")) if env_custom_ep else []
        env_gemini_keys = _parse_key_pool(os.environ.get("GEMINI_API_KEYS", ""), os.environ.get("GEMINI_API_KEY", ""))
        env_openai_keys = _parse_key_pool(os.environ.get("OPENAI_API_KEYS", ""), os.environ.get("OPENAI_API_KEY", ""))
        env_anthropic_keys = _parse_key_pool(os.environ.get("ANTHROPIC_API_KEYS", ""), os.environ.get("ANTHROPIC_API_KEY", ""))
        raw_env_provider = str(os.environ.get("AI_PROVIDER", "")).strip().lower()
        default_provider = raw_env_provider if raw_env_provider in ("gemini", "openai", "anthropic") else (
            "custom" if (raw_env_provider == "custom" and env_custom_ep and env_custom_keys and env_custom_models) else (
                "gemini" if env_gemini_keys else ("openai" if env_openai_keys else ("anthropic" if env_anthropic_keys else ("custom" if (env_custom_ep and env_custom_keys and env_custom_models) else "gemini")))
            )
        )
        self.config = {
            "geminiKey": env_gemini_keys[0] if env_gemini_keys else "",
            "geminiKeys": env_gemini_keys,
            "geminiModel": os.environ.get("GEMINI_MODEL", AI_PROVIDER_CATALOG["providers"]["gemini"]["defaultModel"]),
            "openAiKey": env_openai_keys[0] if env_openai_keys else "",
            "openAiKeys": env_openai_keys,
            "openAiModel": os.environ.get("OPENAI_MODEL", AI_PROVIDER_CATALOG["providers"]["openai"]["defaultModel"]),
            "anthropicKey": env_anthropic_keys[0] if env_anthropic_keys else "",
            "anthropicKeys": env_anthropic_keys,
            "anthropicModel": os.environ.get("ANTHROPIC_MODEL", AI_PROVIDER_CATALOG["providers"]["anthropic"]["defaultModel"]),
            "customEndpoint": env_custom_ep or "",
            "customBoundEndpoint": env_custom_ep if env_custom_keys else "",
            "customApiKeys": env_custom_keys,
            "customAllowedModels": env_custom_models,
            "customVisionModels": env_custom_vision,
            "customModel": os.environ.get("CUSTOM_MODEL", env_custom_models[0] if env_custom_models else ""),
            "provider": default_provider,
        }
        self._deprioritized_keys = set()
        self._reload_config_if_changed(force=True)
        cur_p = str(self.config.get("provider") or "").strip().lower()
        if cur_p not in ("gemini", "openai", "anthropic", "custom"):
            self.config["provider"] = "gemini" if self.get_provider_keys("gemini") else ("openai" if self.get_provider_keys("openai") else ("anthropic" if self.get_provider_keys("anthropic") else "gemini"))

    def _reload_config_if_changed(self, force=False):
        with self._config_lock:
            try:
                st = os.stat(self.config_file)
                sig = (self.config_file, st.st_mtime_ns, st.st_size)
            except OSError:
                self._config_file_stat = None
                return
            if not force and sig == self._config_file_stat:
                return
            try:
                with open(self.config_file, "r", encoding="utf-8") as f:
                    saved = json.load(f)
                if isinstance(saved, dict):
                    # Strip legacy unbound custom proxy credentials so old proxy keys can never be sent to a new host.
                    sanitized = {k: v for k, v in saved.items() if k not in ("customKey", "customKeys")}
                    if "customEndpoint" in sanitized and not _validate_custom_endpoint_url(sanitized["customEndpoint"]):
                        sanitized.pop("customEndpoint", None)
                        sanitized.pop("customBoundEndpoint", None)
                        sanitized.pop("customApiKeys", None)
                    if str(sanitized.get("provider") or "").strip().lower() not in ("gemini", "openai", "anthropic", "custom"):
                        sanitized.pop("provider", None)
                    # Env vars take precedence over ai_config.json for server-managed credentials/endpoints.
                    if os.environ.get("CUSTOM_API_ENDPOINT"):
                        for ek in ("customEndpoint", "customBoundEndpoint", "customApiKeys", "customAllowedModels", "customVisionModels"):
                            sanitized.pop(ek, None)
                    if os.environ.get("OPENAI_API_KEYS") or os.environ.get("OPENAI_API_KEY"):
                        sanitized.pop("openAiKey", None)
                        sanitized.pop("openAiKeys", None)
                    if os.environ.get("GEMINI_API_KEYS") or os.environ.get("GEMINI_API_KEY"):
                        sanitized.pop("geminiKey", None)
                        sanitized.pop("geminiKeys", None)
                    if os.environ.get("ANTHROPIC_API_KEYS") or os.environ.get("ANTHROPIC_API_KEY"):
                        sanitized.pop("anthropicKey", None)
                        sanitized.pop("anthropicKeys", None)
                    self.config.update(sanitized)
                self._config_file_stat = sig
            except Exception as e:
                if force:
                    _safe_log(f"[BridgeHub] Warning loading ai_config.json: {e}")

    def save_config(self):
        with self._config_lock:
            try:
                # 0600: the file can hold provider API keys.
                fd = os.open(self.config_file, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
                with os.fdopen(fd, "w", encoding="utf-8") as f:
                    json.dump(self.config, f, indent=2, ensure_ascii=False)
                try:
                    st = os.stat(self.config_file)
                    self._config_file_stat = (self.config_file, st.st_mtime_ns, st.st_size)
                except OSError:
                    self._config_file_stat = None
            except Exception as e:
                _safe_log(f"[BridgeHub] Warning saving ai_config.json: {e}")

    def _lock(self):
        return self.__dict__.setdefault('_clients_lock', threading.Lock())

    @staticmethod
    def _is_ws_closed(ws):
        if ws is None:
            return True
        if getattr(ws, 'close_code', None) is not None:
            return True
        state = getattr(ws, 'state', None)
        state_name = getattr(state, 'name', '')
        return bool(state_name and state_name.upper() in ('CLOSING', 'CLOSED'))

    def _prune_closed_locked(self):
        if isinstance(self.connected_clients, list):
            self.connected_clients[:] = [c for c in self.connected_clients if not self._is_ws_closed(c)]
        else:
            for c in list(self.connected_clients):
                if self._is_ws_closed(c):
                    self.connected_clients.discard(c)

    def register_client(self, ws):
        # Ordered list: "most recently connected" must be deterministic, a set is not.
        with self._lock():
            self._prune_closed_locked()
            if ws in self.connected_clients:
                return
            if isinstance(self.connected_clients, list):
                self.connected_clients.append(ws)
            else:  # tolerate external/test code swapping in a set
                self.connected_clients.add(ws)

    def unregister_client(self, ws):
        with self._lock():
            if ws in self.connected_clients:
                self.connected_clients.remove(ws)
        pending_ws = self.__dict__.get('pending_ws')
        pending_futures = self.__dict__.get('pending_futures')
        if not pending_ws or not pending_futures:
            return
        for msg_id, bound_ws in list(pending_ws.items()):
            if bound_ws is ws:
                pending_ws.pop(msg_id, None)
                fut = pending_futures.pop(msg_id, None)
                if fut and not fut.done():
                    err_payload = {
                        "ok": False,
                        "success": False,
                        "error": {"code": "E_DISCONNECTED", "message": "Browser disconnected while executing command.", "hint": ""},
                    }
                    loop = self.__dict__.get('loop')
                    if loop and loop.is_running():
                        loop.call_soon_threadsafe(lambda f=fut, d=err_payload: (not f.done()) and f.set_result(d))
                    else:
                        fut.set_result(err_payload)

    def target_client(self):
        """The studio tab that receives bridge commands (last registered, still open)."""
        with self._lock():
            self._prune_closed_locked()
            clients = list(self.connected_clients)
        return clients[-1] if clients else None

    def client_count(self):
        with self._lock():
            self._prune_closed_locked()
            return len(self.connected_clients)

    def get_provider_keys(self, provider):
        self._reload_config_if_changed()
        with self._config_lock:
            p = str(provider or "").strip().lower()
            if p == "gemini":
                return _parse_key_pool(self.config.get("geminiKeys"), self.config.get("geminiKey"))
            if p == "openai":
                return _parse_key_pool(self.config.get("openAiKeys"), self.config.get("openAiKey"))
            if p == "anthropic":
                return _parse_key_pool(self.config.get("anthropicKeys"), self.config.get("anthropicKey"))
            if p == "custom":
                ep = _validate_custom_endpoint_url(self.config.get("customEndpoint"))
                bound = _validate_custom_endpoint_url(self.config.get("customBoundEndpoint"))
                if not ep or not bound or ep != bound:
                    return []
                return _parse_key_pool(self.config.get("customApiKeys"))
            return []

    @staticmethod
    def _bridge_error(code, message, hint=''):
        return {"success": False, "ok": False, "error": {"code": code, "message": message, "hint": hint}}

    async def _send_cancel_packet(self, target_ws, ws_msg_id, ext_req_id, reason):
        if target_ws is None or self._is_ws_closed(target_ws):
            return
        pkt = json.dumps({
            "action": "cancel",
            "id": ws_msg_id,
            "requestId": ext_req_id or ws_msg_id,
            "reason": reason,
        })
        try:
            await asyncio.wait_for(asyncio.shield(target_ws.send(pkt)), timeout=0.5)
        except BaseException:
            pass

    async def cancel_export(self, session, request_id):
        # This and WS replies run on the same event loop. Only the first wins.
        future = self.pending_exports.get((session, request_id))
        if not future or future.done():
            return False
        future.set_result(_EXPORT_CANCELLED)
        return True

    async def _dispatch_to_browser(self, action_data, timeout=30.0, deadline_mono=None):
        if not self.connected_clients:
            return self._bridge_error(
                "E_DISABLED",
                "No active Web Blender Studio browser window connected. Open http://127.0.0.1:8080 in your browser.",
            )

        ext_req_id = str(action_data.get("requestId") or "").strip()[:128]
        active_ids = self.__dict__.setdefault("active_request_ids", set())
        if ext_req_id and ext_req_id in active_ids:
            return self._bridge_error("E_DUPLICATE_REQUEST", f"Duplicate active requestId '{ext_req_id}'.")

        try:
            timeout_val = max(0.001, float(timeout))
        except (TypeError, ValueError):
            timeout_val = 30.0
        raw_dl = action_data.pop("_deadline_mono", None)
        deadline = float(deadline_mono if deadline_mono is not None else (raw_dl if raw_dl is not None else (time.monotonic() + timeout_val)))

        ws_msg_id = str(uuid.uuid4())
        action_data["id"] = ws_msg_id
        if ext_req_id:
            action_data["requestId"] = ext_req_id
            active_ids.add(ext_req_id)

        # Target the most recently connected client (deterministic order)
        target_ws = self.target_client()
        if target_ws is None:
            if ext_req_id:
                active_ids.discard(ext_req_id)
            return self._bridge_error(
                "E_DISABLED",
                "No active Web Blender Studio browser window connected. Open http://127.0.0.1:8080 in your browser.",
            )
        loop = asyncio.get_running_loop()
        future = loop.create_future()
        pending_ws = self.__dict__.setdefault("pending_ws", {})
        self.pending_futures[ws_msg_id] = future
        pending_ws[ws_msg_id] = target_ws
        export_key = None
        if action_data.get("action") == "export" and ext_req_id:
            export_key = (action_data.pop("_export_session", "default"), ext_req_id)
            self.pending_exports[export_key] = future

        try:
            async def dispatch():
                try:
                    await target_ws.send(json.dumps(action_data))
                except Exception:
                    self.unregister_client(target_ws)
                    raise
                return await future
            remaining = max(0.001, deadline - time.monotonic())
            reply = await asyncio.wait_for(dispatch(), timeout=remaining)
            if reply is _EXPORT_CANCELLED:
                await self._send_cancel_packet(target_ws, ws_msg_id, ext_req_id, "cancelled")
                return self._bridge_error("E_CANCELLED", "Export cancelled.")
            return reply
        except asyncio.TimeoutError:
            await self._send_cancel_packet(target_ws, ws_msg_id, ext_req_id, "timeout")
            return self._bridge_error("E_TIMEOUT", f"Browser response timeout ({timeout_val:g}s)")
        except asyncio.CancelledError:
            await self._send_cancel_packet(target_ws, ws_msg_id, ext_req_id, "cancelled")
            raise
        except Exception as e:
            return self._bridge_error("E_DISABLED", str(e))
        finally:
            self.pending_futures.pop(ws_msg_id, None)
            if export_key:
                self.pending_exports.pop(export_key, None)
            pending_ws.pop(ws_msg_id, None)
            if ext_req_id:
                active_ids.discard(ext_req_id)
            if not future.done():
                future.cancel()

    def send_and_wait(self, action_data, timeout=30.0, deadline_mono=None):
        if not self.loop or not self.loop.is_running():
            return self._bridge_error("E_DISABLED", "WebSocket bridge event loop not running.")

        try:
            timeout_val = max(0.001, float(timeout))
        except (TypeError, ValueError):
            timeout_val = 30.0
        deadline = float(deadline_mono) if deadline_mono is not None else (time.monotonic() + timeout_val)
        inner_remaining = max(0.001, deadline - time.monotonic())
        outer_wait = inner_remaining + 2.0

        coro = self._dispatch_to_browser(action_data, timeout=inner_remaining, deadline_mono=deadline)
        future = asyncio.run_coroutine_threadsafe(coro, self.loop)
        try:
            return future.result(timeout=outer_wait)
        except TimeoutError:
            future.cancel()
            return self._bridge_error("E_TIMEOUT", "Browser response timeout (bridge loop headroom expired)")
        except Exception as e:
            future.cancel()
            return self._bridge_error("E_DISABLED", f"Bridge request failed: {e}")

bridge_hub = StudioBridgeHub()

def _ws_origin_allowed(origin, host_header):
    """Only the studio page (loopback/localhost) may open the bridge socket.

    Browser pages always send Origin; CLI/MCP clients don't and stay allowed.
    """
    if origin is None:
        return True
    try:
        parsed = urlsplit(origin)
        host = urlsplit('//' + (host_header or ''))
    except ValueError:
        return False
    if (parsed.scheme not in ('http', 'https') or parsed.username is not None or
            parsed.password is not None or parsed.path not in ('', '/') or
            parsed.query or parsed.fragment or not parsed.hostname or not host.hostname):
        return False
    origin_host = parsed.hostname.lower().rstrip('.')
    request_host = host.hostname.lower().rstrip('.')
    origin_default_port = 443 if parsed.scheme == 'https' else 80
    origin_port = parsed.port or origin_default_port
    host_port = host.port or origin_default_port
    allowed_ports = set(_ACTIVE_HTTP_PORTS)
    allowed_ports.add(host_port)
    for raw_port in _env_csv_set('STUDIO_WS_ALLOWED_PORTS'):
        if raw_port.isdigit():
            allowed_ports.add(int(raw_port))
    if origin_port not in allowed_ports:
        return False
    if origin_host == request_host:
        return True
    allowed = {'127.0.0.1', 'localhost', '::1'}
    if BIND_HOST not in ('0.0.0.0', '::', ''):
        allowed.add(BIND_HOST.lower())
    allowed.update(_env_csv_set('STUDIO_ALLOWED_HOSTS'))
    return origin_host in allowed and request_host in allowed


def _cookie_value(headers, name):
    raw = headers.get('Cookie', '') or ''
    for part in raw.split(';'):
        key, _, value = part.strip().partition('=')
        if key == name:
            return unquote(value)
    return ''


def _ws_token_allowed(request):
    if not STUDIO_TOKEN:
        return True
    headers = request.headers
    provided = headers.get('X-Studio-Token') or _cookie_value(headers, 'studio_token')
    if not provided and request.path:
        query = parse_qs(urlsplit(request.path).query)
        values = query.get('token') or []
        provided = values[0] if len(values) == 1 else ''
    return hmac.compare_digest(str(provided or ''), STUDIO_TOKEN)


async def _ws_process_request(connection, request):
    if not _ws_origin_allowed(request.headers.get('Origin'), request.headers.get('Host')):
        return connection.respond(HTTPStatus.FORBIDDEN, 'Forbidden origin\n')
    if not _ws_token_allowed(request):
        return connection.respond(HTTPStatus.UNAUTHORIZED, 'Unauthorized\n')
    return None


async def ws_handler(websocket):
    bridge_hub.register_client(websocket)
    try:
        _safe_log(f"[Bridge WS] Studio browser connected: {websocket.remote_address}")
        async for message in websocket:
            try:
                data = json.loads(message)
                msg_id = data.get("id")
                if msg_id and msg_id in bridge_hub.pending_futures:
                    fut = bridge_hub.pending_futures.pop(msg_id)
                    if not fut.done():
                        fut.set_result(data)
            except Exception as e:
                _safe_log(f"[Bridge WS] Error parsing browser response: {e}")
    except Exception:
        pass
    finally:
        bridge_hub.unregister_client(websocket)
        _safe_log(f"[Bridge WS] Studio browser disconnected: {websocket.remote_address}")

def start_ws_server(port=8082):
    loop = asyncio.new_event_loop()
    asyncio.set_event_loop(loop)
    bridge_hub.loop = loop

    async def main():
        async with websockets.serve(
            ws_handler, BIND_HOST, port, max_size=64 * 1024 * 1024,
            process_request=_ws_process_request,
        ):
            _safe_log(f"[Bridge WS] Listening for Studio browser connections on ws://{BIND_HOST}:{port}")
            await asyncio.Future() # run forever

    loop.run_until_complete(main())

# =============================================================================
# LOCAL AGENT BACKEND
# =============================================================================

AGENT_ALLOWLIST = (
    'cdn.jsdelivr.net', 'raw.githubusercontent.com', 'assets.mixamo.com',
    'models.readyplayer.me', 'raw.githack.com',
)
AGENT_MAX_BYTES = 50 * 1024 * 1024
AGENT_TIMEOUT = 20.0
AGENT_ASSET_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'agent_assets')
AGENT_ASSET_EXTENSIONS = frozenset((
    '.glb', '.gltf', '.obj', '.mtl', '.stl', '.fbx', '.ply', '.bvh', '.dae', '.bin',
    '.json', '.png', '.jpg', '.jpeg', '.webp', '.gif', '.avif', '.bmp', '.tga',
    '.hdr', '.exr', '.ktx', '.ktx2', '.dds', '.mp3', '.wav', '.ogg', '.flac',
    '.m4a', '.aac', '.mp4', '.webm', '.mov', '.mkv',
))
AGENT_ASSET_NAME = re.compile(r'[A-Za-z0-9][A-Za-z0-9_-]*_[0-9a-f]{32}\.[a-z0-9]+\Z')
_agent_rate_lock = threading.Lock()
_agent_rate_windows = {}


class AgentRequestError(Exception):
    def __init__(self, code, message, status=400, hint=''):
        super().__init__(message)
        self.code, self.status, self.hint = code, status, hint


def _agent_error(code, message, hint='', tool_id=None):
    return {'ok': False, 'error': {
        'code': code, 'message': message, 'hint': hint, 'toolId': tool_id,
    }}


def _agent_remaining(deadline):
    remaining = deadline - time.monotonic()
    if remaining <= 0:
        raise AgentRequestError('E_TIMEOUT', 'Agent request exceeded its 20s deadline.', 504)
    return remaining


def _agent_take_rate(ip):
    now = time.monotonic()
    with _agent_rate_lock:
        for key in list(_agent_rate_windows):
            if not _agent_rate_windows[key] or now - _agent_rate_windows[key][-1] >= 60:
                del _agent_rate_windows[key]
        window = _agent_rate_windows.setdefault(ip, deque())
        while window and now - window[0] >= 60:
            window.popleft()
        if len(window) >= 60:
            raise AgentRequestError('E_PERMISSION', 'Proxy/upload rate limit reached.', 429,
                                    'Wait one minute before retrying (60 requests/minute per IP).')
        window.append(now)


def _agent_public_ip(address):
    ip = ipaddress.ip_address(address)
    if isinstance(ip, ipaddress.IPv6Address) and ip.ipv4_mapped:
        return _agent_public_ip(str(ip.ipv4_mapped))
    return ip.is_global and not (ip.is_private or ip.is_loopback or ip.is_link_local
                                or ip.is_reserved or ip.is_multicast or ip.is_unspecified)


def _agent_target(url, deadline):
    if not isinstance(url, str) or not url or len(url) > 8192:
        raise AgentRequestError('E_INVALID_ARG', 'Provide an HTTP(S) asset URL (up to 8192 characters).')
    if re.search(r'[\x00-\x20\x7f\\]', url):
        raise AgentRequestError('E_INVALID_ARG', 'URL contains unsafe characters.')
    try:
        parsed = urlsplit(url)
        host = (parsed.hostname or '').encode('idna').decode('ascii').lower().rstrip('.')
        port = parsed.port or (443 if parsed.scheme == 'https' else 80)
    except (ValueError, UnicodeError):
        raise AgentRequestError('E_INVALID_ARG', 'Invalid asset URL.') from None
    if parsed.scheme not in ('http', 'https') or not host:
        raise AgentRequestError('E_PERMISSION', 'Only HTTP(S) asset URLs are allowed.', 403)
    if parsed.username is not None or parsed.password is not None:
        raise AgentRequestError('E_PERMISSION', 'Credentials in asset URLs are forbidden.', 403)
    if host not in AGENT_ALLOWLIST or port != (443 if parsed.scheme == 'https' else 80):
        raise AgentRequestError('E_PERMISSION', 'Asset host/port is not allowlisted.', 403,
                                'Use GET /api/agent/allowlist to inspect allowed domains.')

    # getaddrinfo has no timeout API. Bound the caller's wait without changing global DNS.
    ready = threading.Event()
    result = []
    def resolve():
        try:
            result.append(socket.getaddrinfo(host, port, type=socket.SOCK_STREAM))
        except OSError:
            result.append(None)
        finally:
            ready.set()
    threading.Thread(target=resolve, daemon=True).start()
    if not ready.wait(_agent_remaining(deadline)):
        raise AgentRequestError('E_TIMEOUT', 'Asset DNS lookup timed out.', 504)
    answers = result[0]
    if not answers:
        raise AgentRequestError('E_NOT_FOUND', 'Asset host could not be resolved.', 502)
    for family, _, _, _, address in answers:
        if family not in (socket.AF_INET, socket.AF_INET6) or not _agent_public_ip(address[0]):
            raise AgentRequestError('E_PERMISSION', 'Asset DNS contains a non-public address.', 403)
    _agent_remaining(deadline)
    return parsed, host, port, answers[0]


class _AgentPinnedConnection(HTTPConnection):
    """Connect directly to one validated sockaddr; TLS/Host retain the original name."""
    def __init__(self, host, port, answer, secure, deadline):
        super().__init__(host, port, timeout=_agent_remaining(deadline))
        self.answer, self.secure, self.deadline = answer, secure, deadline
        self._active_socket = None

    def connect(self):
        family, socktype, proto, _, address = self.answer
        sock = socket.socket(family, socktype, proto)
        self.sock = self._active_socket = sock
        sock.settimeout(_agent_remaining(self.deadline))
        sock.connect(address)  # No second hostname lookup, even for HTTP.
        if self.secure:
            context = ssl.create_default_context()
            self.sock = self._active_socket = context.wrap_socket(
                sock, server_hostname=self.host, do_handshake_on_connect=False)
            self.sock.settimeout(_agent_remaining(self.deadline))
            self.sock.do_handshake()

    def abort(self):
        sock = self._active_socket
        if sock is not None:
            try:
                sock.shutdown(socket.SHUT_RDWR)
            except OSError:
                pass
            sock.close()


def _agent_content_type(content_type, path):
    mime = content_type.split(';', 1)[0].strip().lower()
    if mime.startswith(('model/', 'audio/', 'video/')):
        return mime
    # SVG is executable document content, not a safe texture for this same-origin API.
    if mime.startswith('image/') and mime != 'image/svg+xml':
        return mime
    if mime in ('application/json', 'application/octet-stream', 'application/gltf-buffer',
                'application/ktx', 'application/ktx2', 'application/x-fbx'):
        return mime
    if mime == 'text/plain' and os.path.splitext(path)[1].lower() in (
            '.obj', '.mtl', '.stl', '.ply', '.bvh', '.gltf'):
        return mime
    raise AgentRequestError('E_UNSUPPORTED', 'Upstream content type is not an allowed asset type.', 415)


def _agent_proxy(url, deadline):
    for hop in range(6):
        parsed, host, port, answer = _agent_target(url, deadline)
        conn = _AgentPinnedConnection(host, port, answer, parsed.scheme == 'https', deadline)
        # Closing the socket at the absolute deadline also stops slow-drip headers/body.
        timer = threading.Timer(_agent_remaining(deadline), conn.abort)
        timer.daemon = True
        timer.start()
        try:
            target = parsed.path or '/'
            if parsed.query:
                target += '?' + parsed.query
            conn.request('GET', target, headers={
                'User-Agent': 'WebBlenderStudio-Agent/1.0',
                'Accept-Encoding': 'identity', 'Connection': 'close',
            })  # Never forward client cookies, authorization, Origin or other credentials.
            with conn.getresponse() as response:
                _agent_remaining(deadline)
                if response.status in (301, 302, 303, 307, 308):
                    location = response.getheader('Location')
                    if hop == 5 or not location:
                        raise AgentRequestError('E_PERMISSION', 'Invalid or excessive asset redirects.', 403)
                    url = urljoin(url, location)
                    continue  # Every redirect gets fresh allowlist/DNS validation and pinning.
                if not 200 <= response.status < 300:
                    raise AgentRequestError('E_NOT_FOUND', 'Upstream asset request failed.', 502)
                mime = _agent_content_type(response.getheader('Content-Type', ''), parsed.path)
                if response.getheader('Content-Encoding', 'identity').lower() != 'identity':
                    raise AgentRequestError('E_UNSUPPORTED', 'Compressed upstream responses are not supported.', 415)
                length = response.getheader('Content-Length')
                if length is not None:
                    if not length.isdigit():
                        raise AgentRequestError('E_INVALID_ARG', 'Invalid upstream content length.', 502)
                    if int(length) > AGENT_MAX_BYTES:
                        raise AgentRequestError('E_TOO_LARGE', 'Asset exceeds the 50MB limit.', 413)
                chunks, size = [], 0
                while True:
                    # HTTPResponse closes its file/socket immediately after consuming
                    # Content-Length; do not touch that closed descriptor on the next turn.
                    if length is not None and size == int(length):
                        break
                    conn._active_socket.settimeout(_agent_remaining(deadline))
                    chunk = response.read1(min(65536, AGENT_MAX_BYTES + 1 - size))
                    _agent_remaining(deadline)
                    if not chunk:
                        break
                    size += len(chunk)
                    if size > AGENT_MAX_BYTES:
                        raise AgentRequestError('E_TOO_LARGE', 'Asset exceeds the 50MB limit.', 413)
                    chunks.append(chunk)
                if length is not None and size != int(length):
                    raise AgentRequestError('E_NOT_FOUND', 'Upstream asset response was incomplete.', 502)
                _agent_remaining(deadline)
                return {'body': b''.join(chunks), 'contentType': mime, 'size': size}
        except AgentRequestError:
            raise
        except Exception:
            _agent_remaining(deadline)
            raise AgentRequestError('E_NOT_FOUND', 'Unable to fetch the upstream asset.', 502) from None
        finally:
            timer.cancel()
            conn.abort()
            conn.close()


def _agent_upload(body, deadline):
    name, encoded = body.get('fileName'), body.get('fileData')
    if not isinstance(name, str) or not name or len(name) > 255 or not isinstance(encoded, str):
        raise AgentRequestError('E_INVALID_ARG', 'fileName and base64 fileData must be strings.')
    # Optional data URL is accepted only when explicitly base64 encoded.
    if encoded.startswith('data:'):
        header, sep, encoded = encoded.partition(',')
        if not sep or len(header) > 256 or not header.endswith(';base64'):
            raise AgentRequestError('E_INVALID_ARG', 'fileData must use strict base64 encoding.')
    if len(encoded) > 4 * ((AGENT_MAX_BYTES + 2) // 3):
        raise AgentRequestError('E_TOO_LARGE', 'Upload exceeds the 50MB limit.', 413)
    try:
        raw = base64.b64decode(encoded, validate=True)
        if base64.b64encode(raw).decode('ascii') != encoded:
            raise ValueError('Non-canonical base64')
    except (ValueError, binascii.Error):
        raise AgentRequestError('E_INVALID_ARG', 'fileData is not valid strict base64.') from None
    if len(raw) > AGENT_MAX_BYTES:
        raise AgentRequestError('E_TOO_LARGE', 'Upload exceeds the 50MB limit.', 413)
    basename = name.replace('\\', '/').rsplit('/', 1)[-1]
    stem, ext = os.path.splitext(basename)
    ext = ext.lower()
    if ext not in AGENT_ASSET_EXTENSIONS:
        raise AgentRequestError('E_UNSUPPORTED', 'Unsupported upload asset extension.', 415,
                                'Upload a model, texture, audio, video, JSON or binary asset.')
    stem = re.sub(r'[^A-Za-z0-9_-]', '_', stem).strip('_-')[:80] or 'asset'
    safe_name = f'{stem}_{uuid.uuid4().hex}{ext}'
    _agent_remaining(deadline)
    os.makedirs(AGENT_ASSET_DIR, exist_ok=True)
    # Refuse symlink directories; exclusive creation also refuses collisions/file symlinks.
    if os.path.islink(AGENT_ASSET_DIR):
        raise AgentRequestError('E_PERMISSION', 'Unsafe asset storage directory.', 403)
    target = os.path.join(AGENT_ASSET_DIR, safe_name)
    created = False
    try:
        with open(target, 'xb') as output:
            created = True
            for offset in range(0, len(raw), 65536):
                _agent_remaining(deadline)
                output.write(raw[offset:offset + 65536])
        _agent_remaining(deadline)
    except Exception:
        if created:
            os.unlink(target)
        raise
    return {'fileName': safe_name, 'url': '/agent_assets/' + quote(safe_name), 'size': len(raw)}


def _agent_assets(deadline):
    assets = []
    if not os.path.isdir(AGENT_ASSET_DIR) or os.path.islink(AGENT_ASSET_DIR):
        return assets
    with os.scandir(AGENT_ASSET_DIR) as entries:
        for entry in entries:
            _agent_remaining(deadline)
            if (AGENT_ASSET_NAME.fullmatch(entry.name) and
                    os.path.splitext(entry.name)[1] in AGENT_ASSET_EXTENSIONS and
                    entry.is_file(follow_symlinks=False)):
                assets.append({'fileName': entry.name, 'url': '/agent_assets/' + quote(entry.name),
                               'size': entry.stat(follow_symlinks=False).st_size})
    return sorted(assets, key=lambda asset: asset['fileName'])


# =============================================================================
# PUBLIC CONFIG (never secrets)
# =============================================================================

def _mask_secret(value):
    text = str(value or "")
    if not text:
        return ""
    if len(text) <= 12:
        return "***"
    return f"{text[:4]}...{text[-4:]}"


def _resolve_custom_runtime_config(cfg=None):
    cfg = bridge_hub.config if cfg is None else cfg
    ep = _validate_custom_endpoint_url(cfg.get("customEndpoint"))
    bound = _validate_custom_endpoint_url(cfg.get("customBoundEndpoint"))
    keys = _parse_key_pool(cfg.get("customApiKeys")) if (ep and bound and ep == bound) else []
    allowed_ids = _parse_model_list(cfg.get("customAllowedModels")) if ep else []
    vision_set = set(_parse_model_list(cfg.get("customVisionModels"))) if ep else set()
    explicit_def = str(cfg.get("customModel") or "").strip()
    default_model = explicit_def if explicit_def in allowed_ids else (allowed_ids[0] if allowed_ids else "")
    available = bool(ep and keys and allowed_ids)
    models = [
        {"id": mid, "vision": mid in vision_set, "streaming": True, "maxOutputTokens": 16384}
        for mid in allowed_ids
    ] if available else []
    return {
        "available": available,
        "endpoint": ep,
        "keys": keys,
        "defaultModel": default_model if available else "",
        "models": models,
        "byokAllowed": False,
    }


def public_config(cfg=None):
    """A browser-safe view of the AI configuration. Never includes key material."""
    if cfg is None:
        bridge_hub._reload_config_if_changed()
        cfg = bridge_hub.config
    custom = _resolve_custom_runtime_config(cfg)
    gemini_keys = _parse_key_pool(cfg.get("geminiKeys"), cfg.get("geminiKey"))
    openai_keys = _parse_key_pool(cfg.get("openAiKeys"), cfg.get("openAiKey"))
    anthropic_keys = _parse_key_pool(cfg.get("anthropicKeys"), cfg.get("anthropicKey"))
    gemini_entry = AI_PROVIDER_CATALOG["providers"]["gemini"]
    openai_entry = AI_PROVIDER_CATALOG["providers"]["openai"]
    anthropic_entry = AI_PROVIDER_CATALOG["providers"]["anthropic"]
    gemini_ids = {m["id"] for m in gemini_entry["models"]}
    openai_ids = {m["id"] for m in openai_entry["models"]}
    anthropic_ids = {m["id"] for m in anthropic_entry["models"]}
    gemini_model = cfg.get("geminiModel") if cfg.get("geminiModel") in gemini_ids else gemini_entry["defaultModel"]
    openai_model = cfg.get("openAiModel") if cfg.get("openAiModel") in openai_ids else openai_entry["defaultModel"]
    anthropic_model = cfg.get("anthropicModel") if cfg.get("anthropicModel") in anthropic_ids else anthropic_entry["defaultModel"]

    raw_p = str(cfg.get("provider") or "").strip().lower()
    if raw_p in ("gemini", "openai", "anthropic") or (raw_p == "custom" and custom["available"]):
        provider = raw_p
    elif gemini_keys:
        provider = "gemini"
    elif openai_keys:
        provider = "openai"
    elif anthropic_keys:
        provider = "anthropic"
    elif custom["available"]:
        provider = "custom"
    else:
        provider = AI_PROVIDER_CATALOG["defaultProvider"]

    return {
        "provider": provider,
        "geminiModel": gemini_model,
        "openAiModel": openai_model,
        "anthropicModel": anthropic_model,
        "customModel": custom["defaultModel"],
        "geminiConfigured": bool(gemini_keys),
        "openAiConfigured": bool(openai_keys),
        "anthropicConfigured": bool(anthropic_keys),
        "customConfigured": custom["available"],
        "providers": {
            "gemini": {
                "displayName": gemini_entry["displayName"],
                "available": True,
                "byokAllowed": True,
                "serverKeysAvailable": bool(gemini_keys),
                "defaultModel": gemini_model,
                "models": gemini_entry["models"],
                "realtime": {
                    "supported": True,
                    "apiVersion": gemini_entry["realtime"]["apiVersion"],
                    "defaultModel": gemini_entry["realtime"]["defaultModel"],
                    "models": [
                        {
                            "id": m["id"],
                            "audioInputRateHz": m["audioInputRateHz"],
                            "audioOutputRateHz": m["audioOutputRateHz"],
                            "supportsVideoInput": bool(m.get("supportsVideoInput", False)),
                        }
                        for m in gemini_entry["realtime"]["models"]
                    ],
                    "voices": gemini_entry["realtime"]["voices"],
                    "defaultVoice": gemini_entry["realtime"]["defaultVoice"],
                } if gemini_entry.get("realtime", {}).get("supported") else {"supported": False},
            },
            "openai": {
                "displayName": openai_entry["displayName"],
                "available": True,
                "byokAllowed": True,
                "serverKeysAvailable": bool(openai_keys),
                "defaultModel": openai_model,
                "models": openai_entry["models"],
            },
            "custom": {
                "displayName": AI_PROVIDER_CATALOG["providers"]["custom"]["displayName"],
                "available": custom["available"],
                "byokAllowed": False,
                "serverKeysAvailable": custom["available"],
                "defaultModel": custom["defaultModel"],
                "models": custom["models"],
            },
            "anthropic": {
                "displayName": anthropic_entry["displayName"],
                "available": bool(anthropic_entry.get("available")),
                "byokAllowed": bool(anthropic_entry.get("byokAllowed")),
                "serverKeysAvailable": bool(anthropic_keys),
                "defaultModel": anthropic_model,
                "models": anthropic_entry["models"],
            },
        },
    }


def _ai_endpoint_for(provider):
    """Resolve the upstream base URL from trusted server config only."""
    cfg = bridge_hub.config
    pub = public_config(cfg)
    if provider == "openai":
        return AI_PROVIDER_ENDPOINTS["openai"], bridge_hub.get_provider_keys("openai"), pub["openAiModel"]
    if provider == "gemini":
        return AI_PROVIDER_ENDPOINTS["gemini"], bridge_hub.get_provider_keys("gemini"), pub["geminiModel"]
    if provider == "anthropic":
        return AI_PROVIDER_ENDPOINTS["anthropic"], bridge_hub.get_provider_keys("anthropic"), pub["anthropicModel"]
    if provider == "custom":
        custom = _resolve_custom_runtime_config(cfg)
        return custom["endpoint"] or "", custom["keys"], custom["defaultModel"]
    return "", [], ""


def _validated_ai_url(base, provider=""):
    try:
        parsed = urlsplit(base if "://" in base else "https://" + base)
    except ValueError:
        raise AgentRequestError('E_INVALID_ARG', 'Configured AI endpoint is invalid.', 400) from None
    if parsed.scheme != "https" or not parsed.hostname:
        raise AgentRequestError('E_INVALID_ARG', 'Configured AI endpoint must be HTTPS.', 400)
    if parsed.username is not None or parsed.password is not None or parsed.query or parsed.fragment:
        raise AgentRequestError('E_INVALID_ARG', 'Configured AI endpoint contains unsupported parts.', 400)
    host = parsed.hostname.lower()
    if _is_forbidden_ai_host(host):
        raise AgentRequestError('E_PERMISSION', 'Configured AI endpoint host is not allowed.', 403)
    path = parsed.path.rstrip('/')
    if provider == "anthropic":
        if not path.endswith('/v1/messages'):
            path += '/v1/messages'
    elif not path.endswith('/chat/completions'):
        path += '/chat/completions'
    port = f":{parsed.port}" if parsed.port else ""
    return f"https://{host}{port}{path}"


def _build_anthropic_messages_payload(model, messages, temperature, max_tokens, stream=False):
    system_parts = []
    out_messages = []
    image_count = 0
    for msg in messages:
        role = msg.get("role")
        content = msg.get("content")
        if role == "system":
            if isinstance(content, str):
                if content.strip():
                    system_parts.append(content)
            elif isinstance(content, list):
                for part in content:
                    if isinstance(part, dict) and part.get("type") == "text" and isinstance(part.get("text"), str):
                        if part["text"].strip():
                            system_parts.append(part["text"])
                    else:
                        raise AgentRequestError('E_INVALID_ARG', 'Anthropic system prompt only accepts text parts.', 400)
            else:
                raise AgentRequestError('E_INVALID_ARG', 'Invalid Anthropic system prompt.', 400)
            continue
        if role not in ("user", "assistant"):
            raise AgentRequestError('E_INVALID_ARG', f"Unsupported Anthropic role '{role}'.", 400)
        blocks = []
        if isinstance(content, str):
            blocks.append({"type": "text", "text": content})
        elif isinstance(content, list) and content:
            for part in content:
                if not isinstance(part, dict):
                    raise AgentRequestError('E_INVALID_ARG', 'Invalid Anthropic content block.', 400)
                if part.get("type") == "text":
                    if not isinstance(part.get("text"), str):
                        raise AgentRequestError('E_INVALID_ARG', 'Anthropic text block must be string.', 400)
                    blocks.append({"type": "text", "text": part["text"]})
                elif "image_url" in part and part.get("type") != "image_url":
                    raise AgentRequestError('E_INVALID_IMAGE_URL', 'image_url content part must have type="image_url".', 400)
                elif part.get("type") == "image_url":
                    img = part.get("image_url")
                    raw_url = img if isinstance(img, str) else (img.get("url") if isinstance(img, dict) else "")
                    m = _ANTHROPIC_BASE64_IMAGE_RE.match(str(raw_url or "").strip())
                    if not m:
                        raise AgentRequestError('E_INVALID_ARG', 'Anthropic only accepts base64 data URI images (png/jpeg/gif/webp); remote URLs are rejected.', 400)
                    clean_b64 = re.sub(r"\s+", "", m.group(2))
                    if not clean_b64 or len(clean_b64) % 4 == 1:
                        raise AgentRequestError('E_INVALID_ARG', 'Invalid base64 image payload for Anthropic.', 400)
                    image_count += 1
                    if image_count > _MAX_CHAT_IMAGES_PER_REQUEST:
                        raise AgentRequestError('E_TOO_MANY_IMAGES', f"Maximum {_MAX_CHAT_IMAGES_PER_REQUEST} images allowed per request.", 400)
                    _validate_chat_image_data_url(raw_url)
                    blocks.append({"type": "image", "source": {"type": "base64", "media_type": m.group(1).lower(), "data": clean_b64}})
                else:
                    raise AgentRequestError('E_INVALID_ARG', f"Unsupported Anthropic content type '{part.get('type')}'.", 400)
        else:
            raise AgentRequestError('E_INVALID_ARG', 'Invalid Anthropic message content.', 400)
        if out_messages and out_messages[-1]["role"] == role:
            out_messages[-1]["content"].extend(blocks)
        else:
            out_messages.append({"role": role, "content": blocks})
    if not out_messages or out_messages[0]["role"] != "user":
        raise AgentRequestError('E_INVALID_ARG', 'Anthropic messages must start with a user message.', 400)
    payload = {
        "model": model,
        "messages": out_messages,
        "temperature": max(0.0, min(1.0, float(temperature))),
        "max_tokens": max(256, min(16384, int(max_tokens))),
    }
    if system_parts:
        payload["system"] = "\n\n".join(system_parts)
    if stream:
        payload["stream"] = True
    return payload


def _normalize_anthropic_json_response(raw_obj, fallback_model=""):
    if not isinstance(raw_obj, dict):
        return False, 502, {"success": False, "error": {"code": "E_UPSTREAM_INVALID", "message": "Invalid Anthropic JSON response.", "category": "upstream_stream_error", "retryableSafe": False}}
    if raw_obj.get("type") == "error" or raw_obj.get("error"):
        err = raw_obj.get("error")
        msg = err.get("message") if isinstance(err, dict) else str(err or "Anthropic error")
        return False, 502, {"success": False, "error": {"code": "E_STREAM_ERROR", "message": msg or "Anthropic error", "category": "upstream_stream_error", "retryableSafe": False}}
    if raw_obj.get("type") != "message":
        return False, 502, {"success": False, "error": {"code": "E_UPSTREAM_INVALID", "message": "Anthropic response missing valid type='message' envelope.", "category": "upstream_stream_error", "retryableSafe": False}}
    content = raw_obj.get("content")
    if not isinstance(content, list):
        return False, 502, {"success": False, "error": {"code": "E_UPSTREAM_INVALID", "message": "Anthropic response missing content array.", "category": "upstream_stream_error", "retryableSafe": False}}
    has_tool_use = raw_obj.get("stop_reason") == "tool_use" or any(
        isinstance(b, dict) and b.get("type") in ("tool_use", "server_tool_use") for b in content
    )
    if has_tool_use:
        return False, 502, {"success": False, "error": {"code": "E_UNSUPPORTED_TOOL_PROTOCOL", "message": "Native Anthropic tool_use is not supported.", "category": "upstream_stream_error", "retryableSafe": False}}
    raw_stop = raw_obj.get("stop_reason")
    if not isinstance(raw_stop, str) or not raw_stop.strip():
        return False, 502, {"success": False, "error": {"code": "E_STREAM_INCOMPLETE", "message": "Anthropic response missing valid stop_reason.", "category": "upstream_stream_error", "retryableSafe": False}}
    text_parts = [b["text"] for b in content if isinstance(b, dict) and b.get("type") == "text" and isinstance(b.get("text"), str)]
    if raw_stop in ("end_turn", "stop_sequence"):
        finish_reason = "stop"
    elif raw_stop == "max_tokens":
        finish_reason = "length"
    elif raw_stop == "refusal":
        finish_reason = "content_filter"
    else:
        stripped = raw_stop.strip()
        finish_reason = "invalid_stop_reason" if stripped == "stop" else stripped
    out = {
        "id": raw_obj.get("id"),
        "object": "chat.completion",
        "model": raw_obj.get("model") or fallback_model,
        "choices": [{
            "index": 0,
            "message": {"role": "assistant", "content": "".join(text_parts)},
            "finish_reason": finish_reason,
        }],
    }
    if raw_obj.get("usage") is not None:
        out["usage"] = raw_obj.get("usage")
    return True, 200, out


def _validate_messages(messages):
    if not isinstance(messages, list) or not messages or len(messages) > 40:
        raise AgentRequestError('E_INVALID_ARG', 'messages must be a non-empty array (max 40).', 400)
    cleaned = []
    for message in messages:
        if not isinstance(message, dict):
            raise AgentRequestError('E_INVALID_ARG', 'Each message must be an object.', 400)
        role = message.get("role")
        content = message.get("content")
        if role not in ("system", "user", "assistant"):
            raise AgentRequestError('E_INVALID_ARG', 'Unsupported message role.', 400)
        if not isinstance(content, (str, list)):
            raise AgentRequestError('E_INVALID_ARG', 'Message content must be text or parts.', 400)
        cleaned.append({"role": role, "content": content})
    return cleaned


# =============================================================================
# HTTP STATIC & REST API HANDLER (PORT 8080)
# =============================================================================

# =============================================================================
# CONCURRENCY, STATIC CACHE, GZIP, RATE LIMITING & BACKPRESSURE
# =============================================================================

_BaseThreadingHTTPServer = ThreadingHTTPServer


def _write_all_resilient(wfile, data, chunk_size=65536):
    """Write bytes to socket/stream in bounded chunks, retrying transient ENOBUFS."""
    if not data:
        return
    sock = getattr(wfile, '_sock', None)
    if sock is None:
        wfile.write(data)
        return
    mv = memoryview(data)
    total = len(mv)
    pos = 0
    enobufs_retries = 0
    while pos < total:
        end = min(total, pos + chunk_size)
        try:
            sent = sock.send(mv[pos:end])
            if sent <= 0:
                raise BrokenPipeError('Socket closed during write')
            pos += sent
            enobufs_retries = 0
        except OSError as exc:
            err = getattr(exc, 'errno', None)
            if err == errno.EINTR:
                continue
            if err in (errno.ENOBUFS, errno.EAGAIN, errno.EWOULDBLOCK) and enobufs_retries < 60:
                enobufs_retries += 1
                time.sleep(min(0.05, 0.002 * enobufs_retries))
                continue
            raise


class StudioHTTPServer(_BaseThreadingHTTPServer):
    """High-concurrency HTTP server backed by a bounded thread pool + large listen backlog."""
    request_queue_size = max(
        1024, int(os.environ.get('STUDIO_LISTEN_BACKLOG', '1024') or 1024)
    )
    daemon_threads = True
    allow_reuse_address = True
    block_on_close = False

    def __init__(self, server_address, RequestHandlerClass, bind_and_activate=True):
        default_workers = max(64, min(96, (os.cpu_count() or 4) * 16))
        try:
            self.max_workers = max(8, int(os.environ.get('STUDIO_HTTP_WORKERS', str(default_workers))))
        except (TypeError, ValueError):
            self.max_workers = default_workers
        try:
            ka_thresh = int(os.environ.get('STUDIO_KEEPALIVE_THRESHOLD', str(max(16, self.max_workers // 2))))
        except (TypeError, ValueError):
            ka_thresh = max(16, self.max_workers // 2)
        self.keepalive_threshold = max(4, ka_thresh)
        self._inflight_lock = threading.Lock()
        self._inflight_conns = 0
        self._pool = concurrent.futures.ThreadPoolExecutor(
            max_workers=self.max_workers,
            thread_name_prefix='studio-http',
        )
        super().__init__(server_address, RequestHandlerClass, bind_and_activate=bind_and_activate)

    def _run_pooled_request(self, request, client_address):
        try:
            self.process_request_thread(request, client_address)
        finally:
            with self._inflight_lock:
                self._inflight_conns = max(0, self._inflight_conns - 1)

    def process_request(self, request, client_address):
        with self._inflight_lock:
            self._inflight_conns += 1
        try:
            self._pool.submit(self._run_pooled_request, request, client_address)
        except RuntimeError:
            with self._inflight_lock:
                self._inflight_conns = max(0, self._inflight_conns - 1)
            self.shutdown_request(request)

    def server_close(self):
        try:
            super().server_close()
        finally:
            pool = getattr(self, '_pool', None)
            if pool is not None:
                pool.shutdown(wait=False, cancel_futures=True)

    def server_bind(self):
        super().server_bind()
        try:
            self.socket.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
        except OSError:
            pass

    def handle_error(self, request, client_address):
        exc_type, exc_val = sys.exc_info()[:2]
        if exc_type is not None and issubclass(
            exc_type, (BrokenPipeError, ConnectionResetError, TimeoutError)
        ):
            return
        if isinstance(exc_val, OSError) and getattr(exc_val, 'errno', None) in (
            errno.EPIPE, errno.ECONNRESET, errno.ENOTCONN, errno.ENOBUFS,
        ):
            return
        super().handle_error(request, client_address)


# Ensure tests or callers instantiating server_module.ThreadingHTTPServer
# inherit the raised SYN backlog and daemon thread lifecycle.
ThreadingHTTPServer = StudioHTTPServer

_COMPRESSIBLE_EXTENSIONS = frozenset({
    '.html', '.htm', '.js', '.mjs', '.css', '.json', '.svg', '.wasm',
    '.glb', '.gltf', '.txt', '.xml', '.map', '.obj', '.stl', '.task',
    '.webmanifest', '.web3d',
})
_HASHED_ASSET_RE = re.compile(r'-[A-Za-z0-9_-]{8,}\.[A-Za-z0-9]+$')


def _accepts_gzip(headers):
    if not headers:
        return False
    raw = str(headers.get('Accept-Encoding', '') or '').lower()
    if 'gzip' not in raw:
        return False
    for part in raw.split(','):
        token = part.strip()
        if token == 'gzip' or token.startswith('gzip;'):
            return 'q=0' not in token.replace(' ', '') or 'q=0.' in token and not token.endswith(('q=0.0', 'q=0.00', 'q=0.000'))
    return False


def _etag_matches(if_none_match, etag):
    if not if_none_match or not etag:
        return False
    target = etag.strip()
    for part in str(if_none_match).split(','):
        candidate = part.strip()
        if candidate == '*':
            return True
        if candidate.startswith('W/'):
            candidate = candidate[2:].strip()
        if candidate == target:
            return True
    return False


def _is_compressible_static(fs_path, ctype, size):
    if size < 512:
        return False
    lower = fs_path.lower()
    for ext in _COMPRESSIBLE_EXTENSIONS:
        if lower.endswith(ext):
            return True
    mime = (ctype or '').split(';', 1)[0].strip().lower()
    return mime.startswith(('text/', 'application/javascript', 'application/json', 'application/wasm', 'image/svg+xml'))


def _static_cache_control(req_path):
    clean = str(req_path or '').split('?', 1)[0]
    if clean.startswith('/assets/') and _HASHED_ASSET_RE.search(clean):
        return 'public, max-age=31536000, immutable'
    if clean.startswith(('/assets/', '/vendor/', '/models/')):
        return 'public, max-age=3600'
    return 'no-cache'


def _precompressed_asset(fs_path, raw):
    # Never serve an old or damaged sidecar, even when the filename matches.
    if len(raw) < 65536 or not fs_path.endswith(('.js', '.css')):
        return None
    if os.path.dirname(fs_path) != os.path.join(BASE_DIR, 'dist', 'assets'):
        return None
    name = os.path.basename(fs_path)
    if not _HASHED_ASSET_RE.search(name):
        return None
    try:
        with open(os.path.join(BASE_DIR, '.dist-gzip', name + '.gz'), 'rb') as f:
            encoded = f.read(len(raw))
        stream = zlib.decompressobj(16 + zlib.MAX_WBITS)
        if (len(encoded) < len(raw) and stream.decompress(encoded, len(raw) + 1) == raw
                and stream.eof and not stream.unused_data):
            return encoded
    except (OSError, zlib.error):
        pass
    return None


class _StaticAssetCache:
    """Thread-safe bounded LRU cache for static files and their gzip payloads."""

    def __init__(self, max_total_bytes=64 * 1024 * 1024, max_entry_bytes=6 * 1024 * 1024):
        self.max_total_bytes = max(1024 * 1024, int(max_total_bytes))
        self.max_entry_bytes = max(64 * 1024, int(max_entry_bytes))
        self._lock = threading.Lock()
        self._entries = OrderedDict()  # fs_path -> dict
        self._total_bytes = 0

    def clear(self):
        with self._lock:
            self._entries.clear()
            self._total_bytes = 0

    def _entry_bytes(self, entry):
        gz = entry.get('gz')
        return len(entry['raw']) + (len(gz) if gz is not None else 0)

    def _evict_if_needed(self):
        while self._total_bytes > self.max_total_bytes and self._entries:
            _, evicted = self._entries.popitem(last=False)
            self._total_bytes = max(0, self._total_bytes - self._entry_bytes(evicted))

    def get(self, fs_path, st, ctype, want_gzip):
        if st.st_size > self.max_entry_bytes:
            return None
        sig = (st.st_mtime_ns, st.st_size)
        compressible = _is_compressible_static(fs_path, ctype, st.st_size)
        with self._lock:
            entry = self._entries.get(fs_path)
            if entry is not None and entry['sig'] == sig:
                self._entries.move_to_end(fs_path)
                if not want_gzip or not compressible or entry['gz_checked']:
                    return entry
                raw_copy = entry['raw']
            else:
                raw_copy = None

        if raw_copy is None:
            with open(fs_path, 'rb') as f:
                raw_copy = f.read()
        gz_bytes = None
        gz_checked = False
        if want_gzip and compressible:
            compressed = _precompressed_asset(fs_path, raw_copy) or gzip.compress(raw_copy, compresslevel=5)
            gz_bytes = compressed if len(compressed) < len(raw_copy) else None
            gz_checked = True

        with self._lock:
            existing = self._entries.get(fs_path)
            if existing is not None and existing['sig'] == sig:
                if gz_checked and not existing['gz_checked']:
                    if gz_bytes is not None:
                        self._total_bytes += len(gz_bytes)
                    existing['gz'] = gz_bytes
                    existing['gz_checked'] = True
                    self._evict_if_needed()
                self._entries.move_to_end(fs_path)
                return existing
            if existing is not None:
                self._total_bytes = max(0, self._total_bytes - self._entry_bytes(existing))
                del self._entries[fs_path]
            new_entry = {
                'sig': sig,
                'ctype': ctype,
                'raw': raw_copy,
                'gz': gz_bytes,
                'gz_checked': gz_checked,
            }
            self._entries[fs_path] = new_entry
            self._total_bytes += self._entry_bytes(new_entry)
            self._evict_if_needed()
            return new_entry


_STATIC_CACHE = _StaticAssetCache(
    max_total_bytes=int(os.environ.get('STUDIO_STATIC_CACHE_BYTES', str(64 * 1024 * 1024))),
    max_entry_bytes=int(os.environ.get('STUDIO_STATIC_MAX_ENTRY_BYTES', str(6 * 1024 * 1024))),
)


class _TTSMemoryCache:
    """Bounded in-memory LRU cache for synthesized TTS MP3 responses."""

    def __init__(self, max_total_bytes=16 * 1024 * 1024):
        self.max_total_bytes = max(256 * 1024, int(max_total_bytes))
        self._lock = threading.Lock()
        self._entries = OrderedDict()
        self._total_bytes = 0

    def get(self, key):
        with self._lock:
            val = self._entries.get(key)
            if val is not None:
                self._entries.move_to_end(key)
            return val

    def put(self, key, audio_bytes):
        if not audio_bytes or len(audio_bytes) > self.max_total_bytes // 2:
            return
        with self._lock:
            old = self._entries.pop(key, None)
            if old is not None:
                self._total_bytes = max(0, self._total_bytes - len(old))
            self._entries[key] = audio_bytes
            self._total_bytes += len(audio_bytes)
            while self._total_bytes > self.max_total_bytes and self._entries:
                _, dropped = self._entries.popitem(last=False)
                self._total_bytes = max(0, self._total_bytes - len(dropped))

    def clear(self):
        with self._lock:
            self._entries.clear()
            self._total_bytes = 0


_TTS_MEM_CACHE = _TTSMemoryCache()
_TTS_INFLIGHT_LOCK = threading.Lock()
_TTS_INFLIGHT = {}


class SlidingWindowLimiter:
    """Thread-safe per-(bucket, IP) sliding-window rate limiter with bounded state."""

    def __init__(self, max_keys=4096):
        self.max_keys = max(128, int(max_keys))
        self._lock = threading.Lock()
        self._buckets = OrderedDict()

    def reset(self):
        with self._lock:
            self._buckets.clear()

    def allow(self, bucket, client_ip, limit, window_sec=60.0):
        if limit is None or limit <= 0:
            return True, 0
        now = time.monotonic()
        cutoff = now - float(window_sec)
        key = (bucket, str(client_ip or 'unknown'))
        with self._lock:
            dq = self._buckets.get(key)
            if dq is None:
                while len(self._buckets) >= self.max_keys:
                    self._buckets.popitem(last=False)
                dq = deque()
                self._buckets[key] = dq
            else:
                self._buckets.move_to_end(key)
            while dq and dq[0] <= cutoff:
                dq.popleft()
            if len(dq) >= limit:
                retry_after = max(1, math.ceil(dq[0] + window_sec - now))
                return False, retry_after
            dq.append(now)
            return True, 0


_RATE_LIMITER = SlidingWindowLimiter()
_HEAVY_JOB_SEMAPHORE = threading.BoundedSemaphore(
    max(1, int(os.environ.get('STUDIO_MAX_CONCURRENT_JOBS', '4') or 4))
)
_AI_CHAT_SEMAPHORE = threading.BoundedSemaphore(
    max(1, int(os.environ.get('STUDIO_MAX_AI_CONCURRENT', '32') or 32))
)
_TTS_SEMAPHORE = threading.BoundedSemaphore(
    max(1, int(os.environ.get('STUDIO_MAX_TTS_CONCURRENT', '16') or 16))
)


def _env_int(name, default):
    try:
        return int(os.environ.get(name, str(default)))
    except (TypeError, ValueError):
        return default


class BlenderStudioHTTPRequestHandler(SimpleHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def setup(self):
        super().setup()
        self._requests_handled = 0
        self._awaiting_keepalive_next = False
        self._skip_default_cache = False
        try:
            self.connection.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
        except OSError:
            pass

    def handle_one_request(self):
        self._skip_default_cache = False
        if getattr(self, '_requests_handled', 0) > 0:
            self._awaiting_keepalive_next = True
            try:
                self.connection.settimeout(float(os.environ.get('STUDIO_KEEPALIVE_TIMEOUT', '5')))
            except OSError:
                pass
        else:
            self._awaiting_keepalive_next = False
        super().handle_one_request()

    def parse_request(self):
        self._awaiting_keepalive_next = False
        self._requests_handled = getattr(self, '_requests_handled', 0) + 1
        try:
            self.connection.settimeout(float(os.environ.get('STUDIO_REQUEST_TIMEOUT', '120')))
        except OSError:
            pass
        return super().parse_request()

    def send_error(self, code, message=None, explain=None):
        if code >= 500 or code in (400, 408, 413, 429):
            self.close_connection = True
        return super().send_error(code, message, explain)

    def guess_type(self, path):
        if os.path.basename(path.split('?', 1)[0]) in ('LICENSE', 'NOTICE'):
            return 'text/plain; charset=utf-8'
        for ext, mime in CUSTOM_MIME_TYPES.items():
            if path.lower().endswith(ext):
                return mime
        return super().guess_type(path)

    def flush_headers(self):
        if hasattr(self, '_headers_buffer'):
            buf = b"".join(self._headers_buffer)
            self._headers_buffer = []
            if buf:
                _write_all_resilient(self.wfile, buf, chunk_size=16384)

    def end_headers(self):
        # No wildcard CORS: the studio is same-origin. Agent endpoints keep nosniff.
        self.send_header('X-Content-Type-Options', 'nosniff')
        self.send_header('Referrer-Policy', 'strict-origin-when-cross-origin')
        self.send_header('Permissions-Policy', 'camera=(), geolocation=()')
        self.send_header('Accept-Ranges', 'bytes')
        raw_path = getattr(self, 'path', '') or ''
        req_path, _, req_query = raw_path.partition('?')
        if req_path in ('/embed.html', '/embed', '/embed/'):
            # Allow embedding embed.html inside both COEP-isolated parents (Studio Share preview,
            # test suites) and external third-party websites without COOP popup/opener conflicts.
            self.send_header('Cross-Origin-Embedder-Policy', 'credentialless')
            self.send_header('Cross-Origin-Resource-Policy', 'cross-origin')
            if not parse_qs(req_query).get('glb'):
                self.send_header('X-Robots-Tag', 'noindex, nofollow')
        elif not req_path.startswith('/api/'):
            # Unlock SharedArrayBuffer for multi-threaded Rust WASM video/path-trace rendering
            # while allowing cross-origin textures/HDRIs via credentialless COEP.
            self.send_header('Cross-Origin-Opener-Policy', 'same-origin')
            self.send_header('Cross-Origin-Embedder-Policy', 'credentialless')
            self.send_header('X-Frame-Options', 'SAMEORIGIN')
        skip_csp = getattr(self, '_skip_default_csp', False)
        self._skip_default_csp = False
        if not skip_csp and not req_path.startswith('/api/'):
            is_embed = req_path in ('/embed.html', '/embed', '/embed/')
            is_html = req_path in ('', '/') or is_embed or req_path.endswith(('.html', '.htm'))
            if is_html:
                sb_origin = ''
                sb_env = (os.environ.get('SUPABASE_URL') or '').strip().rstrip('/')
                if sb_env and re.match(r'^https?://[A-Za-z0-9.-]+(?::\d+)?$', sb_env):
                    sb_origin += ' ' + sb_env
                r2_cdn = (os.environ.get('STUDIO_R2_PUBLIC_URL') or '').strip().rstrip('/')
                if r2_cdn and re.match(r'^https://[A-Za-z0-9.-]+(?::\d+)?$', r2_cdn):
                    sb_origin += ' ' + r2_cdn
                if is_embed:
                    csp = (
                        "default-src 'self'; "
                        "script-src 'self' 'unsafe-inline' 'unsafe-eval' 'wasm-unsafe-eval' blob:; "
                        "style-src 'self' 'unsafe-inline'; "
                        "img-src 'self' data: blob: https:; "
                        "font-src 'self' data:; "
                        "media-src 'self' blob: data: https:; "
                        "worker-src 'self' blob:; "
                        f"connect-src 'self' blob: data: https:{sb_origin}; "
                        "object-src 'none'; base-uri 'self'; frame-ancestors *"
                    )
                else:
                    csp = (
                        "default-src 'self'; "
                        "script-src 'self' 'unsafe-inline' 'unsafe-eval' 'wasm-unsafe-eval' blob:; "
                        "style-src 'self' 'unsafe-inline'; "
                        f"img-src 'self' data: blob: https://*.supabase.co https://img.vietqr.io https://dl.polyhaven.org https://cdn.polyhaven.com https://cdn.polyhaven.org https://raw.githubusercontent.com{sb_origin}; "
                        "font-src 'self' data:; "
                        "media-src 'self' blob: data:; "
                        "worker-src 'self' blob:; "
                        f"connect-src 'self' ws: wss: blob: data: http://127.0.0.1:11434 http://localhost:11434 http://127.0.0.1:1234 http://localhost:1234 https://*.supabase.co https://api.polyhaven.com https://dl.polyhaven.org https://cdn.polyhaven.com https://cdn.polyhaven.org https://raw.githubusercontent.com{sb_origin}; "
                        "object-src 'none'; base-uri 'self'; frame-ancestors 'self'"
                    )
                self.send_header('Content-Security-Policy', csp)
        skip_default = getattr(self, '_skip_default_cache', False)
        self._skip_default_cache = False
        if not skip_default:
            self.send_header('Cache-Control', 'no-cache, no-store, must-revalidate')
            self.send_header('Pragma', 'no-cache')
            self.send_header('Expires', '0')
        # Shed idle keep-alive sockets under surge so pooled workers recycle in milliseconds.
        srv = getattr(self, 'server', None)
        inflight = getattr(srv, '_inflight_conns', 0)
        ka_threshold = getattr(srv, 'keepalive_threshold', 48)
        if not getattr(self, 'close_connection', False) and (
            inflight > ka_threshold or getattr(self, '_requests_handled', 0) >= 100
        ):
            self.close_connection = True
            has_conn = any(
                line.lower().startswith(b'connection:')
                for line in getattr(self, '_headers_buffer', ())
            )
            if not has_conn:
                self.send_header('Connection', 'close')
        super().end_headers()

    def _try_serve_range(self, head_only=False):
        range_hdr = self.headers.get('Range')
        if not range_hdr:
            return False
        fs_path = self.translate_path(self.path)
        if not os.path.isfile(fs_path):
            return False
        m = re.match(r'^bytes=(\d*)-(\d*)$', range_hdr.strip())
        if not m or (m.group(1) == '' and m.group(2) == ''):
            return False
        try:
            st = os.stat(fs_path)
            size = st.st_size
            if size <= 0:
                return False
            if m.group(1) == '':
                suffix = int(m.group(2))
                if suffix <= 0:
                    raise ValueError('empty suffix')
                start = max(0, size - suffix)
                end = size - 1
            elif m.group(2) == '':
                start = int(m.group(1))
                end = size - 1
            else:
                start = int(m.group(1))
                end = min(size - 1, int(m.group(2)))
            if start < 0 or start > end or start >= size:
                self.send_response(416)
                self.send_header('Content-Range', f'bytes */{size}')
                self.send_header('Content-Length', '0')
                self.end_headers()
                return True
            length = end - start + 1
            ctype = self.guess_type(fs_path) or 'application/octet-stream'
            self.send_response(206)
            self.send_header('Content-Type', ctype)
            self.send_header('Content-Range', f'bytes {start}-{end}/{size}')
            self.send_header('Content-Length', str(length))
            self.send_header('Last-Modified', self.date_time_string(st.st_mtime))
            self.end_headers()
            if head_only:
                return True
            with open(fs_path, 'rb') as fp:
                fp.seek(start)
                remaining = length
                while remaining > 0:
                    chunk = fp.read(min(65536, remaining))
                    if not chunk:
                        break
                    self.wfile.write(chunk)
                    remaining -= len(chunk)
            return True
        except (BrokenPipeError, ConnectionResetError):
            return True
        except (OSError, ValueError):
            return False

    def do_OPTIONS(self):
        if self._is_agent_path():
            return self._handle_agent('OPTIONS')
        req_path = self.path.split('?', 1)[0]
        is_api = req_path.startswith('/api/')
        try:
            if is_api:
                self._api_guard(check_token=False)
        except AgentRequestError as error:
            return self._send_json(error.status, {"success": False, "error": str(error)})
        self.send_response(204)
        origin = self.headers.get('Origin')
        if origin and is_api:
            self.send_header('Access-Control-Allow-Origin', origin)
            self.send_header('Vary', 'Origin')
            self.send_header('Access-Control-Allow-Methods', 'GET, POST, OPTIONS, HEAD')
            self.send_header('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Studio-Token')
        self.send_header('Content-Length', '0')
        self.end_headers()

    def _serve_cached_static(self, head_only=False):
        req_path = urlsplit(self.path).path
        fs_path = self.translate_path(self.path)
        if os.path.isdir(fs_path):
            if not req_path.endswith('/'):
                return False
            for index_name in ('index.html', 'index.htm'):
                candidate = os.path.join(fs_path, index_name)
                if os.path.isfile(candidate):
                    fs_path = candidate
                    req_path = req_path + index_name
                    break
            else:
                return False
        try:
            st = os.stat(fs_path)
        except OSError:
            return False
        if not _stat.S_ISREG(st.st_mode):
            return False

        ctype = self.guess_type(fs_path)
        etag = f'"{st.st_mtime_ns:x}-{st.st_size:x}"'
        cache_ctrl = _static_cache_control(req_path)

        public_origin = (os.environ.get('STUDIO_PUBLIC_ORIGIN') or '').strip().rstrip('/')
        if (
            public_origin
            and public_origin != 'https://hunger.id.vn'
            and (req_path in ('/robots.txt', '/sitemap.xml') or req_path.endswith(('.html', '.htm')))
            and st.st_size <= 2 * 1024 * 1024
        ):
            try:
                with open(fs_path, 'rb') as f:
                    raw_bytes = f.read()
                rewritten = raw_bytes.replace(b'https://hunger.id.vn', public_origin.encode('utf-8'))
                self.send_response(200)
                self.send_header('Content-Type', ctype)
                self.send_header('Cache-Control', cache_ctrl)
                self.send_header('Content-Length', str(len(rewritten)))
                self.send_header('Last-Modified', self.date_time_string(st.st_mtime))
                self._skip_default_cache = True
                self.end_headers()
                if not head_only and rewritten:
                    _write_all_resilient(self.wfile, rewritten)
                return True
            except (BrokenPipeError, ConnectionResetError):
                self.close_connection = True
                return True
            except OSError:
                return False

        if _etag_matches(self.headers.get('If-None-Match'), etag):
            self.send_response(304)
            self.send_header('ETag', etag)
            self.send_header('Cache-Control', cache_ctrl)
            self.send_header('Vary', 'Accept-Encoding')
            self._skip_default_cache = True
            self.end_headers()
            return True

        want_gzip = _accepts_gzip(self.headers)
        entry = _STATIC_CACHE.get(fs_path, st, ctype, want_gzip)
        try:
            if entry is not None:
                gz = entry['gz'] if want_gzip else None
                payload = gz if gz is not None else entry['raw']
                self.send_response(200)
                self.send_header('Content-Type', entry['ctype'])
                self.send_header('ETag', etag)
                self.send_header('Cache-Control', cache_ctrl)
                self.send_header('Vary', 'Accept-Encoding')
                if gz is not None:
                    self.send_header('Content-Encoding', 'gzip')
                self.send_header('Content-Length', str(len(payload)))
                self.send_header('Last-Modified', self.date_time_string(st.st_mtime))
                self._skip_default_cache = True
                self.end_headers()
                if not head_only and payload:
                    _write_all_resilient(self.wfile, payload)
                return True

            # Large file (> max_entry_bytes): stream directly from disk without buffering in RAM.
            self.send_response(200)
            self.send_header('Content-Type', ctype)
            self.send_header('ETag', etag)
            self.send_header('Cache-Control', cache_ctrl)
            self.send_header('Vary', 'Accept-Encoding')
            self.send_header('Content-Length', str(st.st_size))
            self.send_header('Last-Modified', self.date_time_string(st.st_mtime))
            self._skip_default_cache = True
            self.end_headers()
            if not head_only and st.st_size > 0:
                with open(fs_path, 'rb') as f:
                    while True:
                        chunk = f.read(65536)
                        if not chunk:
                            break
                        _write_all_resilient(self.wfile, chunk)
            return True
        except (BrokenPipeError, ConnectionResetError):
            self.close_connection = True
            return True

    def do_HEAD(self):
        if self._is_agent_path():
            return self._handle_agent('HEAD')
        if self._static_blocked():
            return self._send_json(404, {"success": False, "error": "Not found."})
        if self._try_serve_range(head_only=True):
            return
        if self._serve_cached_static(head_only=True):
            return
        return super().do_HEAD()

    def _is_agent_path(self):
        path = self.path.split('?', 1)[0]
        return path == '/api/agent' or path.startswith('/api/agent/')

    def _static_blocked(self):
        """Never serve secrets, DBs, source code, dotfiles, or script-capable asset uploads."""
        path = unquote(self.path.split('?', 1)[0]).replace('\\', '/')
        normalized = posixpath.normpath(path)
        parts = [p for p in normalized.split('/') if p]
        if '..' in parts or any(p.startswith('.') for p in parts):
            return True
        lower = normalized.lower()
        if lower in SENSITIVE_EXACT_PATHS or lower.startswith('/cloud_config'):
            return True
        if any(lower == d or lower.startswith(d + '/') for d in SENSITIVE_TOP_DIRS):
            return True
        ext = os.path.splitext(lower)[1]
        if ext in SENSITIVE_EXTENSIONS:
            return True
        if not any(lower.startswith(prefix) for prefix in PROTECTED_ASSET_PREFIXES):
            return False
        return ext in BLOCKED_ASSET_EXTENSIONS

    def _host_header(self):
        hosts = self.headers.get_all('Host', [])
        if len(hosts) != 1:
            raise AgentRequestError('E_PERMISSION', 'Invalid Host header.', 403)
        parsed = urlsplit('//' + hosts[0])
        if (not parsed.hostname or parsed.username is not None or parsed.password is not None or
                parsed.path or parsed.query or parsed.fragment):
            raise AgentRequestError('E_PERMISSION', 'Invalid Host header.', 403)
        return parsed

    @staticmethod
    def _loopback_name(hostname):
        name = (hostname or '').lower().rstrip('.')
        if name == 'localhost':
            return True
        try:
            ip = ipaddress.ip_address(name)
        except ValueError:
            return False
        if isinstance(ip, ipaddress.IPv6Address) and ip.ipv4_mapped:
            ip = ip.ipv4_mapped
        return ip.is_loopback

    def _is_trusted_proxy(self):
        proxies = _env_csv_set('STUDIO_TRUSTED_PROXIES')
        if not proxies or not getattr(self, 'client_address', None):
            return False
        peer_raw = str(self.client_address[0] or '').strip()
        if peer_raw.lower() in proxies:
            return True
        try:
            peer_ip = ipaddress.ip_address(peer_raw)
            if isinstance(peer_ip, ipaddress.IPv6Address) and peer_ip.ipv4_mapped:
                peer_ip = peer_ip.ipv4_mapped
        except ValueError:
            return False
        for entry in proxies:
            try:
                if '/' in entry:
                    if peer_ip in ipaddress.ip_network(entry, strict=False):
                        return True
                else:
                    cand = ipaddress.ip_address(entry)
                    if isinstance(cand, ipaddress.IPv6Address) and cand.ipv4_mapped:
                        cand = cand.ipv4_mapped
                    if peer_ip == cand:
                        return True
            except ValueError:
                continue
        return False

    def _api_guard(self, check_token=True):
        """Host + Origin + optional token checks for every non-agent /api route."""
        host = self._host_header()
        trusted_proxy = self._is_trusted_proxy()
        allowed_hosts = _env_csv_set('STUDIO_ALLOWED_HOSTS')
        host_name = (host.hostname or '').lower().rstrip('.')
        if BIND_HOST in ('127.0.0.1', 'localhost', '::1'):
            host_allowed = self._loopback_name(host_name) or (
                trusted_proxy and (not allowed_hosts or host_name in allowed_hosts)
            )
            if not host_allowed:
                raise AgentRequestError('E_PERMISSION', 'Host must be local.', 403)
        elif allowed_hosts and host_name not in allowed_hosts and not self._loopback_name(host_name):
            raise AgentRequestError('E_PERMISSION', 'Host not allowed.', 403)
        origins = self.headers.get_all('Origin', [])
        if len(origins) > 1:
            raise AgentRequestError('E_CORS', 'Multiple Origin headers are not allowed.', 403)
        if origins:
            try:
                origin = urlsplit(origins[0])
            except ValueError:
                raise AgentRequestError('E_CORS', 'Invalid Origin header.', 403) from None
            default_port = 443 if origin.scheme == 'https' else 80
            host_default_port = 80
            if trusted_proxy:
                xf_proto = (self.headers.get('X-Forwarded-Proto') or '').split(',')[0].strip().lower()
                if xf_proto == 'https':
                    host_default_port = 443
                elif xf_proto == 'http':
                    host_default_port = 80
            elif allowed_hosts and host_name in allowed_hosts and origin.scheme == 'https':
                host_default_port = 443
            if (origin.scheme not in ('http', 'https') or origin.username is not None or
                    origin.password is not None or origin.path not in ('', '/') or
                    origin.query or origin.fragment or
                    (origin.hostname or '').lower().rstrip('.') != host_name or
                    (origin.port or default_port) != (host.port or host_default_port)):
                raise AgentRequestError('E_CORS', 'Origin must match this server host and port.', 403)
        if STUDIO_TOKEN and check_token:
            provided = self.headers.get('X-Studio-Token') or _cookie_value(self.headers, 'studio_token')
            if not hmac.compare_digest(str(provided or ''), STUDIO_TOKEN):
                raise AgentRequestError('E_PERMISSION', 'Unauthorized: missing or invalid studio token.', 401)
        elif (
            check_token
            and not STUDIO_TOKEN
            and trusted_proxy
            and not self._loopback_name(host_name)
            and (self.path.split('?', 1)[0] != '/api/config')
        ):
            raise AgentRequestError(
                'E_PERMISSION',
                'Public reverse-proxy access to admin/local AI endpoints requires STUDIO_TOKEN (use /api/cloud/* with user auth).',
                401,
            )

    @staticmethod
    def _agent_local_host(host):
        if host == 'localhost':
            return True
        try:
            ip = ipaddress.ip_address(host)
            if isinstance(ip, ipaddress.IPv6Address) and ip.ipv4_mapped:
                ip = ip.ipv4_mapped
            return ip.is_loopback
        except ValueError:
            return False

    def _agent_guard(self, check_origin):
        if not self._agent_local_host(self.client_address[0]):
            raise AgentRequestError('E_PERMISSION', 'Agent endpoints are localhost-client only.', 403)
        # Reject forwarded proxy traffic unless explicitly from a trusted local proxy
        if self.headers.get('X-Forwarded-For') or self.headers.get('Forwarded'):
            raise AgentRequestError('E_PERMISSION', 'Forwarded requests are not allowed on localhost agent endpoints.', 403)
        # Enforce STUDIO_TOKEN authentication on /api/agent/* whenever configured via CLI --token or env var
        configured_token = (STUDIO_TOKEN or os.environ.get('STUDIO_TOKEN') or '').strip()
        if configured_token:
            auth_hdr = (self.headers.get('Authorization') or '').strip()
            bearer = auth_hdr[7:].strip() if auth_hdr.lower().startswith('bearer ') else ''
            x_tok = (self.headers.get('X-Studio-Token') or '').strip()
            supplied = bearer or x_tok
            if not supplied or not hmac.compare_digest(supplied, configured_token):
                raise AgentRequestError('E_PERMISSION', 'Valid STUDIO_TOKEN required for agent endpoints.', 401)
        try:
            if len(self.headers.get_all('Host', [])) != 1:
                raise ValueError('Host')
            host = urlsplit('//' + self.headers['Host'])
            if (not host.hostname or host.username is not None or host.password is not None or
                    host.path or host.query or host.fragment or
                    not self._agent_local_host(host.hostname.lower()) or
                    (host.port or 80) != self.server.server_port):
                raise ValueError('Host')
            if check_origin and self.headers.get('Origin') is not None:
                if len(self.headers.get_all('Origin', [])) != 1:
                    raise ValueError('Origin')
                origin = urlsplit(self.headers['Origin'])
                if (origin.scheme != 'http' or origin.username is not None or
                        origin.password is not None or origin.path or origin.query or origin.fragment or
                        origin.hostname != host.hostname or (origin.port or 80) != (host.port or 80)):
                    raise AgentRequestError('E_CORS', 'Origin must match this server host and port.', 403)
        except ValueError:
            raise AgentRequestError('E_PERMISSION', 'Invalid or non-local request host/origin.', 403) from None

    def _read_agent_body(self, limit, deadline):
        self.close_connection = True  # Never leave rejected/unread request bytes on keep-alive.
        lengths = self.headers.get_all('Content-Length', [])
        if self.headers.get('Transfer-Encoding') or len(lengths) != 1 or not lengths[0].isdigit():
            raise AgentRequestError('E_INVALID_ARG', 'Provide one valid Content-Length; chunked bodies are unsupported.')
        length = int(lengths[0])
        if length > limit:
            raise AgentRequestError('E_TOO_LARGE', 'Agent request body exceeds its size limit.', 413)
        if self.headers.get('Content-Type', '').split(';', 1)[0].strip().lower() != 'application/json':
            raise AgentRequestError('E_INVALID_ARG', 'Agent requests require application/json.', 415)
        chunks, remaining = [], length
        while remaining:
            self.connection.settimeout(_agent_remaining(deadline))
            chunk = self.rfile.read1(min(65536, remaining))
            if not chunk:
                raise AgentRequestError('E_INVALID_ARG', 'Incomplete JSON body.')
            remaining -= len(chunk)
            chunks.append(chunk)
        _agent_remaining(deadline)
        try:
            def reject_constant(value):
                raise ValueError('Non-finite JSON')
            body = json.loads(b''.join(chunks), parse_constant=reject_constant)
        except (ValueError, UnicodeError, RecursionError):
            raise AgentRequestError('E_INVALID_ARG', 'Invalid JSON body.') from None
        if not isinstance(body, dict):
            raise AgentRequestError('E_INVALID_ARG', 'Agent request body must be a JSON object.')
        return body

    def _handle_agent(self, verb):
        path = self.path.split('?', 1)[0]
        deadline = time.monotonic() + AGENT_TIMEOUT
        tool_id = {
            '/api/agent/proxy': 'assets.importURL', '/api/agent/upload': 'assets.upload',
            '/api/agent/assets': 'assets.list', '/api/agent/allowlist': 'assets.allowlist',
        }.get(path)
        old_timeout = self.connection.gettimeout()
        try:
            self._agent_guard(verb != 'GET' or path == '/api/agent/proxy')
            if verb == 'OPTIONS':
                return self._send_json(200, {'ok': True, 'data': None})
            if path in ('/api/agent/proxy', '/api/agent/upload') and verb in ('GET', 'POST'):
                _agent_take_rate(self.client_address[0])
            allowed = {
                '/api/agent/proxy': ('GET', 'POST'), '/api/agent/allowlist': ('GET',),
                '/api/agent/assets': ('GET',), '/api/agent/upload': ('POST',),
                '/api/agent/call': ('POST',),
            }
            if path not in allowed:
                raise AgentRequestError('E_NOT_FOUND', 'Unknown agent endpoint.', 404)
            if verb not in allowed[path]:
                raise AgentRequestError('E_UNSUPPORTED', 'Unsupported agent HTTP method.', 405)
            body = {}
            if verb == 'POST':
                limit = (4 * ((AGENT_MAX_BYTES + 2) // 3) + 4096
                         if path == '/api/agent/upload' else AGENT_MAX_BYTES)
                body = self._read_agent_body(limit, deadline)
            if path == '/api/agent/allowlist':
                data = list(AGENT_ALLOWLIST)
            elif path == '/api/agent/assets':
                data = _agent_assets(deadline)
            elif path == '/api/agent/upload':
                data = _agent_upload(body, deadline)
            elif path == '/api/agent/proxy':
                url = body.get('url')
                if verb == 'GET':
                    try:
                        urls = parse_qs(urlsplit(self.path).query, max_num_fields=16).get('url', [])
                    except ValueError:
                        raise AgentRequestError('E_INVALID_ARG', 'Invalid proxy query.') from None
                    if len(urls) != 1:
                        raise AgentRequestError('E_INVALID_ARG', 'Provide exactly one url query parameter.')
                    url = urls[0]
                asset = _agent_proxy(url, deadline)
                self.send_response(200)
                self.send_header('Content-Type', asset['contentType'])
                self.send_header('Content-Length', str(asset['size']))
                self.send_header('Content-Disposition', 'inline')
                self.send_header('Cross-Origin-Resource-Policy', 'same-origin')
                self.send_header('X-Content-Type-Options', 'nosniff')
                self.end_headers()
                self.wfile.write(asset['body'])
                return
            else:
                method, args = body.get('method'), body.get('args', [])
                if not isinstance(method, str) or len(method) > 256 or not isinstance(args, list):
                    raise AgentRequestError('E_INVALID_ARG', 'Provide a public method path and an args array.')
                method = method.removeprefix('agent.')
                parts = method.split('.')
                if any(not re.fullmatch(r'[A-Za-z][A-Za-z0-9_]*', part) or
                       part.lower() in ('prototype', 'constructor', 'token', 'private', 'caller', 'callee', 'arguments')
                       for part in parts):
                    raise AgentRequestError('E_PERMISSION', 'Only public agent method paths are callable.', 403)
                tool_id = method
                raw_timeout_ms = body.get('timeoutMs')
                call_timeout = (
                    self._num({'t': raw_timeout_ms / 1000.0}, 't', AGENT_TIMEOUT, 1.0, 120.0)
                    if isinstance(raw_timeout_ms, (int, float)) and not isinstance(raw_timeout_ms, bool)
                    else AGENT_TIMEOUT
                )
                call_deadline = time.monotonic() + call_timeout
                remaining = _agent_remaining(call_deadline)
                req_id = str(body.get('requestId') or uuid.uuid4().hex)[:128]
                rem_ms = max(1, int(remaining * 1000))
                bridge_payload = {
                    'action': 'agent', 'method': method, 'args': args,
                    'requestId': req_id, 'timeoutMs': rem_ms, 'remainingMs': rem_ms,
                }
                if body.get('confirm') is True:
                    bridge_payload['confirm'] = True
                response = bridge_hub.send_and_wait(bridge_payload, timeout=remaining)
                _agent_remaining(call_deadline)
                if not isinstance(response, dict) or not isinstance(response.get('ok'), bool):
                    if isinstance(response, dict):
                        err_obj = response.get('error')
                        err_text = str(err_obj.get('message', '') if isinstance(err_obj, dict) else (err_obj or '')).lower()
                        err_code = err_obj.get('code') if isinstance(err_obj, dict) else ''
                        if err_code == 'E_TIMEOUT' or 'timeout' in err_text:
                            raise AgentRequestError('E_TIMEOUT', 'Agent browser call timed out.', 504)
                        if err_code == 'E_DISCONNECTED':
                            raise AgentRequestError('E_DISABLED', 'Agent browser disconnected while executing command.', 503,
                                                    'Keep the studio tab open and retry.')
                    raise AgentRequestError('E_DISABLED', 'Agent browser bridge is unavailable.', 503,
                                            'Open the local studio with window.agent initialized.')
                if response['ok']:
                    result = {'ok': True, 'data': response.get('data')}
                else:
                    error = response.get('error')
                    if not isinstance(error, dict) or not all(
                            isinstance(error.get(key), str) for key in ('code', 'message', 'hint')):
                        raise AgentRequestError('E_INVALID_ARG', 'Agent returned an invalid error contract.', 502)
                    result = {'ok': False, 'error': {key: error.get(key) for key in
                                                   ('code', 'message', 'hint', 'toolId')}}
                self.connection.settimeout(_agent_remaining(call_deadline))
                return self._send_json(200, result)
            self.connection.settimeout(_agent_remaining(deadline))
            return self._send_json(200, {'ok': True, 'data': data})
        except AgentRequestError as error:
            return self._send_json(error.status, _agent_error(error.code, str(error), error.hint, tool_id))
        except (TimeoutError, socket.timeout):
            return self._send_json(504, _agent_error('E_TIMEOUT', 'Agent request timed out.', tool_id=tool_id))
        except (BrokenPipeError, ConnectionResetError):
            self.close_connection = True
        except Exception:
            # Do not disclose filesystem paths, upstream responses, API keys or exception details.
            return self._send_json(500, _agent_error('E_DISABLED', 'Agent request could not be completed.', tool_id=tool_id))
        finally:
            try:
                self.connection.settimeout(old_timeout)
            except OSError:
                pass

    def _send_json(self, status_code, data, cache_control=None, extra_headers=None, compress=True):
        payload = json.dumps(data, ensure_ascii=False).encode('utf-8')
        use_gzip = bool(compress and len(payload) >= 1024 and _accepts_gzip(self.headers))
        if use_gzip:
            compressed = gzip.compress(payload, compresslevel=5)
            if len(compressed) < len(payload):
                payload = compressed
            else:
                use_gzip = False
        self.send_response(status_code)
        self.send_header('Content-Type', 'application/json; charset=utf-8')
        if use_gzip:
            self.send_header('Content-Encoding', 'gzip')
            self.send_header('Vary', 'Accept-Encoding')
        if cache_control:
            self.send_header('Cache-Control', cache_control)
            self._skip_default_cache = True
        if extra_headers:
            for hk, hv in extra_headers.items():
                self.send_header(hk, str(hv))
                if hk.lower() == 'cache-control':
                    self._skip_default_cache = True
        self.send_header('Content-Length', str(len(payload)))
        self.end_headers()
        if self.command != 'HEAD':
            _write_all_resilient(self.wfile, payload)

    def _read_raw_body(self, limit=None):
        limit = MAX_JSON_BODY_BYTES if limit is None else limit
        if self.headers.get('Transfer-Encoding'):
            self.close_connection = True
            raise AgentRequestError('E_INVALID_ARG', 'Chunked Transfer-Encoding is unsupported.', 411)
        raw_length = str(self.headers.get('Content-Length', '0') or '0').strip()
        if not raw_length.isdigit():
            raise AgentRequestError('E_INVALID_ARG', 'Invalid Content-Length.', 400)
        length = int(raw_length)
        if length > limit:
            self.close_connection = True
            # Drain only a small oversize margin in bounded 64KB chunks (never buffer
            # megabytes in RAM) so small oversized probes receive 413 cleanly.
            drain_cap = min(limit + 256 * 1024, 4 * 1024 * 1024)
            if length <= drain_cap:
                try:
                    remaining = length
                    while remaining > 0:
                        chunk = self.rfile.read(min(65536, remaining))
                        if not chunk:
                            break
                        remaining -= len(chunk)
                except OSError:
                    pass
            raise AgentRequestError('E_TOO_LARGE', 'Request body exceeds its size limit.', 413)
        if length == 0:
            return b''
        payload = self.rfile.read(length)
        if len(payload) != length:
            raise AgentRequestError('E_INVALID_ARG', 'Incomplete request body.', 400)
        return payload

    def _read_json_body(self, limit=None):
        payload = self._read_raw_body(limit)
        if not payload:
            return {}
        try:
            data = json.loads(payload.decode('utf-8'))
        except (ValueError, UnicodeError):
            raise AgentRequestError('E_INVALID_ARG', 'Invalid JSON body.', 400) from None
        if not isinstance(data, dict):
            raise AgentRequestError('E_INVALID_ARG', 'Request body must be a JSON object.', 400)
        return data

    def _handle_cloud(self, method, path):
        try:
            self._api_guard(check_token=False)
        except AgentRequestError as error:
            return self._send_json(error.status, {"success": False, "error": str(error)})

        if method == 'GET' and path == '/api/cloud/status':
            return self._send_json(200, {
                "success": True,
                "enabled": False,
                "provider": "cloudflare-edge",
                "hint": "Cloud/Auth/Billing runs exclusively on Cloudflare Edge Worker.",
            })
        return self._send_json(503, {"success": False, "error": {
            "code": "E_CLOUD_EDGE_ONLY",
            "message": "Cloud/Auth/Billing endpoints run exclusively on Cloudflare Edge (cloudflare/).",
        }})

    @staticmethod
    def _num(body, key, default, minimum=None, maximum=None, integer=False):
        raw = body.get(key, default)
        if raw is None or raw == '':
            raw = default
        if isinstance(raw, bool) or not isinstance(raw, (int, float, str)):
            raise AgentRequestError('E_INVALID_ARG', f'{key} must be a number.', 400)
        try:
            value = float(raw)
        except (TypeError, ValueError):
            raise AgentRequestError('E_INVALID_ARG', f'{key} must be a number.', 400) from None
        if not math.isfinite(value):
            raise AgentRequestError('E_INVALID_ARG', f'{key} must be finite.', 400)
        if integer:
            value = int(value)
        if minimum is not None:
            value = max(minimum, value)
        if maximum is not None:
            value = min(maximum, value)
        return value

    def _clamped_bridge_timeout(self, raw_ms, default_s=20.0):
        if raw_ms is None or raw_ms == '' or isinstance(raw_ms, bool):
            return float(default_s)
        try:
            ms = float(raw_ms)
        except (TypeError, ValueError):
            return float(default_s)
        if not math.isfinite(ms):
            return float(default_s)
        return max(1.0, min(120.0, ms / 1000.0))

    def do_GET(self):
        if self._is_agent_path():
            return self._handle_agent('GET')
        path = self.path.split('?')[0]

        if path == '/healthz':
            return self._send_json(200, {
                "ok": True,
                "status": "healthy",
                "service": "hunger-studio",
                "release": _TELEMETRY_RELEASE,
                "cloudEnabled": bool(CLOUD and CLOUD.config.enabled),
                "telemetry": True,
                "dist": os.path.basename(os.path.abspath(self.directory)) == 'dist',
            })

        if path in ('/motion', '/motion/', '/landing', '/landing/'):
            self.path = '/motion.html'
            if self._serve_cached_static(head_only=False):
                return
            return super().do_GET()

        if path == '/api/telemetry/summary':
            try:
                self._api_guard(check_token=False)
            except AgentRequestError as error:
                return self._send_json(error.status, {"ok": False, "error": str(error)})
            if not _check_telemetry_admin_header(self.headers):
                return self._send_json(401, {"ok": False, "error": "Telemetry admin token required."})
            return self._send_json(200, _telemetry_summary())

        if path == '/api/telemetry/feedback':
            try:
                self._api_guard(check_token=False)
            except AgentRequestError as error:
                return self._send_json(error.status, {"ok": False, "error": str(error)})
            if not _check_telemetry_admin_header(self.headers):
                return self._send_json(401, {"ok": False, "error": "Telemetry admin token required."})
            qs = parse_qs(urlsplit(self.path).query)
            limit = int((qs.get('limit') or ['50'])[0]) if str((qs.get('limit') or ['50'])[0]).isdigit() else 50
            category = (qs.get('category') or [''])[0]
            return self._send_json(200, _list_feedback_items(limit=limit, category=category))

        if path.startswith('/api/cloud/'):
            return self._handle_cloud('GET', path)

        if path.startswith('/api/'):
            try:
                self._api_guard()
            except AgentRequestError as error:
                return self._send_json(error.status, {"success": False, "error": str(error)})

        if self._static_blocked():
            return self._send_json(404, {"success": False, "error": "Not found."})

        is_dev_exec_worker = path in {
            '/js/agent/agent-exec-worker.js',
            '/js/ai/copilot-exec-worker.js',
            '/js/addons/addon-sandbox-worker.js',
        }
        is_dist_exec_worker = bool(re.fullmatch(
            r'/assets/(?:(?:agent|copilot)-exec-worker|addon-sandbox-worker)-[A-Za-z0-9_-]+\.js', path
        ))
        if is_dev_exec_worker or is_dist_exec_worker:
            if is_dist_exec_worker:
                worker_name = posixpath.basename(path)
                worker_path = os.path.join(self.directory, 'assets', worker_name)
                if not os.path.isfile(worker_path):
                    worker_path = os.path.join(BASE_DIR, 'dist', 'assets', worker_name)
            else:
                _, _, worker_subdir, worker_name = path.split('/')
                worker_path = os.path.join(self.directory, 'js', worker_subdir, worker_name)
                if not os.path.isfile(worker_path):
                    worker_path = os.path.join(BASE_DIR, 'js', worker_subdir, worker_name)
            try:
                with open(worker_path, 'rb') as asset:
                    payload = asset.read()
            except OSError:
                return self._send_json(404, {'ok': False, 'error': {
                    'code': 'E_NOT_FOUND', 'message': 'Exec worker is unavailable.', 'hint': ''}})
            self.send_response(200)
            self.send_header('Content-Type', 'text/javascript; charset=utf-8')
            scripts = "'unsafe-eval'" if worker_name.startswith('addon-sandbox-worker') else "'self' 'unsafe-eval'"
            self.send_header('Content-Security-Policy',
                             f"default-src 'none'; script-src {scripts}; connect-src 'none'; "
                             "worker-src 'none'; child-src 'none'; object-src 'none'; "
                             "base-uri 'none'; form-action 'none'")
            self._skip_default_csp = True
            self.send_header('Cross-Origin-Resource-Policy', 'same-origin')
            self.send_header('Cache-Control', 'no-cache')
            self._skip_default_cache = True
            self.send_header('Content-Length', str(len(payload)))
            self.end_headers()
            if self.command != 'HEAD':
                self.wfile.write(payload)
            return

        # REST API: Status
        if path == '/api/status':
            return self._send_json(200, {
                "success": True,
                "server": "Web Blender Studio 2.0",
                "connectedBrowsers": bridge_hub.client_count(),
                "wsPort": getattr(self.server, "ws_port", 8082),
                "httpPort": getattr(self.server, "server_port", 8080),
                "provider": bridge_hub.config.get("provider", "offline"),
                "cloud": {
                    "enabled": False,
                    "provider": "cloudflare-edge",
                    "storage": "r2",
                },
            })

        # REST API: Config (browser-safe view only)
        if path == '/api/config':
            return self._send_json(200, public_config())

        # REST API: Get Scene
        if path == '/api/scene':
            qs = parse_qs(self.path.split('?', 1)[1] if '?' in self.path else '')
            req_id = str((qs.get('requestId') or [uuid.uuid4().hex])[0])[:128]
            t_s = self._clamped_bridge_timeout(qs.get('timeoutMs', [None])[0], default_s=AGENT_TIMEOUT)
            t_ms = max(1, int(round(t_s * 1000)))
            res = bridge_hub.send_and_wait({"action": "get_scene", "requestId": req_id, "timeoutMs": t_ms, "remainingMs": t_ms}, timeout=t_s)
            return self._send_json(200 if res.get("success") else 503, res)

        # REST API: Browser-WASM Mocap health/progress/samples (Zero-Server-GPU)
        if path == '/api/mocap/health':
            return self._send_json(200, {
                "success": True,
                "available": False,
                "browserWasm": True,
                "model": "pose_landmarker_full.task",
                "error": None,
                "hint": "Video-to-3D Mocap runs 100% client-side in MediaPipe WASM + Rust mocap_kernel.wasm.",
            })

        if path == '/api/mocap/progress':
            return self._send_json(200, {
                "success": True, "active": False, "stage": "idle", "processed": 0,
                "total": 0, "percent": 0.0, "fps": 0.0, "etaSec": 0.0,
            })

        if path == '/api/mocap/samples':
            samples = [
                {"id": "shuffle", "name": "Shuffle Dance (shuffle_dance.mp4)", "file": "models/shuffle_dance.mp4", "desc": "Full-body shuffle dance routine (20s)"},
                {"id": "guitarist", "name": "Guitarist Motion (sample_human_motion.webm)", "file": "models/sample_human_motion.webm", "desc": "Upper body & guitar strumming motion (56s)"},
                {"id": "aerobics", "name": "Aerobics Workout (aerobics_exercise.webm)", "file": "models/aerobics_exercise.webm", "desc": "Full-body fitness squats and jumps (12s)"},
            ]
            return self._send_json(200, {"success": True, "samples": samples})

        # Image-to-3D server backend removed (100% client-side browser architecture)
        if path == '/api/hunyuan3d/status':
            return self._send_json(200, {
                "success": True,
                "engineReady": False,
                "mode": "maintenance",
                "message": "Local Python Image-to-3D engine removed; all core 3D/Mocap runs in browser WASM.",
            })
        if path in ('/api/hunyuan3d/samples', '/api/hunyuan3d/progress'):
            return self._send_json(200, {"success": True, "samples": [], "active": False, "progress": 0})

        if path == '/api/screenshot':
            qs = parse_qs(self.path.split('?', 1)[1] if '?' in self.path else '')
            req_id = str((qs.get('requestId') or [uuid.uuid4().hex])[0])[:128]
            t_s = self._clamped_bridge_timeout(qs.get('timeoutMs', [None])[0], default_s=AGENT_TIMEOUT)
            t_ms = max(1, int(round(t_s * 1000)))
            res = bridge_hub.send_and_wait({"action": "screenshot", "requestId": req_id, "timeoutMs": t_ms, "remainingMs": t_ms}, timeout=t_s)
            return self._send_json(200 if res.get("success") else 503, res)

        if path == '/api/import/blend/status':
            if not blend_converter:
                return self._send_json(500, {"success": False, "available": False, "error": "blend_converter module missing"})
            probe = blend_converter.find_blender_binary()
            return self._send_json(200, {
                "success": True,
                "available": bool(probe.get("available")),
                "version": probe.get("version"),
                "error": probe.get("error"),
            })

        if path == '/api/ai/realtime/session':
            return self._send_json(
                405,
                {"success": False, "error": {"code": "E_METHOD_NOT_ALLOWED", "message": "Use POST for /api/ai/realtime/session."}},
                cache_control="no-store",
                extra_headers={"Allow": "POST", "Pragma": "no-cache", "X-Content-Type-Options": "nosniff"},
            )

        if path == '/api/tts':
            qs = parse_qs(self.path.split('?', 1)[1] if '?' in self.path else '')
            text = (qs.get('text', [''])[0] or '').strip()
            lang = (qs.get('lang', ['vi'])[0] or 'vi').strip()[:10]
            try:
                return self._handle_tts(text, lang)
            except AgentRequestError as error:
                return self._send_json(error.status, {"success": False, "error": str(error)})

        # Fallback to static file serving (with byte-range support, then cached+gzip static)
        if self._try_serve_range(head_only=False):
            return
        if self._serve_cached_static(head_only=False):
            return
        return super().do_GET()

    def _client_ip(self):
        if self._is_trusted_proxy():
            xff = str(self.headers.get('X-Forwarded-For') or '').strip()
            if xff:
                first_ip = xff.split(',')[0].strip()
                try:
                    ipaddress.ip_address(first_ip)
                    return first_ip
                except ValueError:
                    pass
        return self.client_address[0] if self.client_address else 'unknown'

    def _enforce_rate_limit(self, bucket, env_name, default_limit, window_sec=60.0):
        limit = _env_int(env_name, default_limit)
        allowed, retry_after = _RATE_LIMITER.allow(bucket, self._client_ip(), limit, window_sec)
        if not allowed:
            self._send_json(
                429,
                {
                    "success": False,
                    "error": "Quá nhiều yêu cầu trong thời gian ngắn. Vui lòng thử lại sau.",
                    "retryAfter": retry_after,
                },
                extra_headers={"Retry-After": str(retry_after)},
            )
            return False
        return True

    def _synthesize_tts_clauses(self, clauses, safe_lang):
        """Synthesize TTS via officially configured STUDIO_TTS_ENDPOINT (no scraping)."""
        endpoint = str(os.environ.get('STUDIO_TTS_ENDPOINT') or '').strip()
        if not endpoint:
            return None
        try:
            parsed = urlsplit(endpoint)
        except ValueError:
            return None
        host = (parsed.hostname or '').lower()
        if parsed.scheme not in ('http', 'https') or not host or host in AI_FORBIDDEN_HOSTS:
            return None

        import urllib.request

        api_key = str(os.environ.get('STUDIO_TTS_API_KEY') or '').strip()
        voice = str(os.environ.get('STUDIO_TTS_VOICE') or 'alloy').strip()[:40]
        chunks = []
        for clause in clauses:
            headers = {
                'Content-Type': 'application/json',
                'User-Agent': 'WebBlenderStudio/2.0',
            }
            if api_key:
                headers['Authorization'] = f'Bearer {api_key}'
            body = json.dumps({
                'input': clause,
                'language': safe_lang,
                'voice': voice,
            }).encode('utf-8')
            req = urllib.request.Request(endpoint, data=body, headers=headers, method='POST')
            with urllib.request.urlopen(req, timeout=8) as resp:
                chunk = resp.read()
                if chunk:
                    chunks.append(chunk)
        return b''.join(chunks) if chunks else None

    def _handle_tts(self, raw_text, lang='vi'):
        text = str(raw_text or '').strip()
        # Strip markdown formatting for clean natural reading
        text = re.sub(r'`([^`]+)`', r'\1', text)
        text = re.sub(r'\*\*([^*]+)\*\*', r'\1', text)
        text = re.sub(r'\*([^*]+)\*', r'\1', text)
        text = text.replace('->', ' vào ').replace('→', ' vào ')
        text = re.sub(r'\s+', ' ', text).strip()

        if not text:
            raise AgentRequestError('E_INVALID_ARG', 'text is required for TTS.', 400)
        if len(text) > 1200:
            text = text[:1200]

        if not self._enforce_rate_limit('tts', 'STUDIO_RL_TTS_PER_MIN', 120):
            return

        safe_lang = 'vi' if not lang or not re.match(r'^[a-zA-Z-]{2,8}$', lang) else lang
        cache_key = hashlib.sha256(f"{safe_lang}:{text}".encode('utf-8')).hexdigest()[:32]
        cache_dir = os.path.join(BASE_DIR, 'cloud_data', 'tts_cache')
        os.makedirs(cache_dir, exist_ok=True)
        cache_path = os.path.join(cache_dir, f"{cache_key}.mp3")

        def _read_disk_cache():
            try:
                if os.path.isfile(cache_path) and os.path.getsize(cache_path) > 128:
                    with open(cache_path, 'rb') as f:
                        data = f.read()
                    if data:
                        _TTS_MEM_CACHE.put(cache_key, data)
                        return data
            except OSError:
                pass
            return None

        audio_bytes = _TTS_MEM_CACHE.get(cache_key) or _read_disk_cache()

        if not audio_bytes:
            with _TTS_INFLIGHT_LOCK:
                inflight = _TTS_INFLIGHT.get(cache_key)
                is_leader = inflight is None
                if is_leader:
                    inflight = {"event": threading.Event(), "audio": None}
                    _TTS_INFLIGHT[cache_key] = inflight

            if not is_leader:
                inflight["event"].wait(timeout=15.0)
                audio_bytes = inflight.get("audio") or _TTS_MEM_CACHE.get(cache_key) or _read_disk_cache()
            else:
                try:
                    audio_bytes = _TTS_MEM_CACHE.get(cache_key) or _read_disk_cache()
                    if not audio_bytes:
                        # Split text into natural clauses <= 180 chars for fast neural synthesis
                        clauses = []
                        for part in re.split(r'(?<=[.!?।;:\n])\s+', text):
                            part = part.strip()
                            if not part:
                                continue
                            while len(part) > 180:
                                cut = part.rfind(',', 0, 180)
                                if cut < 40:
                                    cut = part.rfind(' ', 0, 180)
                                if cut < 20:
                                    cut = 180
                                clauses.append(part[:cut].strip())
                                part = part[cut:].lstrip(' ,')
                            if part:
                                clauses.append(part)

                        if not _TTS_SEMAPHORE.acquire(timeout=2.0):
                            return self._send_json(
                                503,
                                {
                                    "success": False,
                                    "error": "TTS service busy; use client fallback.",
                                },
                                extra_headers={"Retry-After": "2"},
                            )
                        try:
                            audio_bytes = self._synthesize_tts_clauses(
                                clauses or [text[:180]], safe_lang
                            )
                        except Exception as exc:
                            _safe_log(f"[TTS] Neural stream fallback notice: {exc}")
                            audio_bytes = None
                        finally:
                            _TTS_SEMAPHORE.release()

                        if audio_bytes:
                            _TTS_MEM_CACHE.put(cache_key, audio_bytes)
                            tmp_path = f"{cache_path}.{threading.get_ident()}.tmp"
                            try:
                                with open(tmp_path, 'wb') as f:
                                    f.write(audio_bytes)
                                os.replace(tmp_path, cache_path)
                            except OSError:
                                try:
                                    if os.path.exists(tmp_path):
                                        os.remove(tmp_path)
                                except OSError:
                                    pass
                    inflight["audio"] = audio_bytes
                finally:
                    with _TTS_INFLIGHT_LOCK:
                        if _TTS_INFLIGHT.get(cache_key) is inflight:
                            del _TTS_INFLIGHT[cache_key]
                    inflight["event"].set()

        if not audio_bytes:
            return self._send_json(503, {
                "success": False,
                "error": "Neural TTS stream unavailable; use client fallback.",
            })

        self.send_response(200)
        self.send_header('Content-Type', 'audio/mpeg')
        self.send_header('Cache-Control', 'public, max-age=86400')
        self.send_header('X-TTS-Cache', cache_key)
        self.send_header('Content-Length', str(len(audio_bytes)))
        self._skip_default_cache = True
        self.end_headers()
        if self.command != 'HEAD':
            _write_all_resilient(self.wfile, audio_bytes)
        return

    def do_POST(self):
        if self._is_agent_path():
            return self._handle_agent('POST')
        try:
            return self._do_post()
        except AgentRequestError as error:
            try:
                # Guard failures may precede body consumption. Retiring this
                # connection keeps remaining bytes out of the next request.
                return self._send_json(error.status, {"success": False, "error": str(error)},
                                       extra_headers={"Connection": "close"})
            except (BrokenPipeError, ConnectionResetError):
                self.close_connection = True
        except (BrokenPipeError, ConnectionResetError):
            self.close_connection = True
        except Exception:
            _safe_traceback()
            try:
                return self._send_json(500, {"success": False, "error": "Request failed."})
            except (BrokenPipeError, ConnectionResetError):
                self.close_connection = True

    def _do_post(self):
        path = self.path.split('?')[0]
        if path.startswith('/api/cloud/'):
            return self._handle_cloud('POST', path)
        if path in ('/api/telemetry/event', '/api/telemetry/feedback'):
            self._api_guard(check_token=False)
            if path == '/api/telemetry/feedback':
                if not self._enforce_rate_limit('feedback', 'STUDIO_RL_FEEDBACK_PER_MIN', 10):
                    return
            else:
                if not self._enforce_rate_limit('telemetry', 'STUDIO_RL_TELEMETRY_PER_MIN', 60):
                    return
            body = self._read_json_body(MAX_JSON_BODY_BYTES)
            if path == '/api/telemetry/event':
                events = body.get('events', []) if isinstance(body, dict) else []
                accepted = _record_telemetry_events(events, body.get('sessionId', '') if isinstance(body, dict) else '')
                return self._send_json(202, {
                    "ok": True,
                    "accepted": accepted,
                })
            item = _record_feedback_item(body if isinstance(body, dict) else {}, self.headers.get('User-Agent', ''))
            if not item:
                return self._send_json(400, {"ok": False, "error": "Please provide at least 3 characters of feedback."})
            return self._send_json(201, {"ok": True, "id": item['id'], "persisted": True})
        self._api_guard()
        upload_paths = ('/api/mocap/upload', '/api/hunyuan3d/upload', '/api/import/blend')
        body = self._read_json_body(MAX_UPLOAD_BODY_BYTES if path in upload_paths else MAX_JSON_BODY_BYTES)

        # REST API: Headless Blender .blend -> .glb conversion
        if path == '/api/import/blend':
            if not self._enforce_rate_limit('heavy', 'STUDIO_RL_HEAVY_PER_MIN', 12):
                return
            if not blend_converter:
                return self._send_json(500, {"success": False, "error": "blend_converter not loaded"})
            file_data = body.get("fileData", "")
            file_name = str(body.get("fileName", "model.blend") or "model.blend")
            apply_mods = bool(body.get("applyModifiers", False))
            if not isinstance(file_data, str) or not file_data:
                raise AgentRequestError('E_INVALID_ARG', 'No fileData provided.', 400)
            if "," in file_data:
                file_data = file_data.split(",", 1)[1]
            if not file_name.lower().endswith(".blend"):
                raise AgentRequestError('E_UNSUPPORTED', 'Expected a .blend file.', 415)
            try:
                raw_bytes = base64.b64decode(file_data, validate=True)
            except (ValueError, binascii.Error):
                raise AgentRequestError('E_INVALID_ARG', 'fileData is not valid base64.', 400) from None
            if len(raw_bytes) > MAX_UPLOAD_BYTES:
                raise AgentRequestError('E_TOO_LARGE', '.blend exceeds the upload limit.', 413)
            if not _HEAVY_JOB_SEMAPHORE.acquire(timeout=0.05):
                return self._send_json(
                    503,
                    {"success": False, "error": "Server đang xử lý tác vụ nặng khác. Vui lòng thử lại sau ít giây."},
                    extra_headers={"Retry-After": "5"},
                )
            try:
                res = blend_converter.convert_blend_bytes_to_glb(raw_bytes, apply_modifiers=apply_mods)
            except blend_converter.BlenderNotAvailableError as exc:
                return self._send_json(503, {
                    "success": False,
                    "code": "BLENDER_NOT_INSTALLED",
                    "error": str(exc),
                    "hint": "Install Blender 3.6+/4.x or set BLENDER_BIN=/path/to/blender before restarting server.py.",
                })
            except blend_converter.BlendValidationError as exc:
                return self._send_json(415, {"success": False, "code": "INVALID_BLEND", "error": str(exc)})
            except blend_converter.BlendConversionError as exc:
                return self._send_json(422, {"success": False, "code": "CONVERSION_FAILED", "error": str(exc)})
            finally:
                _HEAVY_JOB_SEMAPHORE.release()
            glb_b64 = base64.b64encode(res["glbBytes"]).decode("ascii")
            return self._send_json(200, {
                "success": True,
                "fileName": os.path.splitext(os.path.basename(file_name))[0] + ".glb",
                "size": len(res["glbBytes"]),
                "glbBase64": glb_b64,
                "report": res.get("report") or {},
                "blenderVersion": res.get("blenderVersion"),
            })

        if path in ('/api/mocap/track', '/api/mocap/upload') or path.startswith('/api/hunyuan3d/'):
            return self._send_json(410, {
                "success": False,
                "error": "Python mocap/Hunyuan server endpoints have been removed; Mocap runs 100% client-side in Browser WASM.",
            })

        if path == '/api/execute':
            if body.get("privileged") is True:
                return self._send_json(403, {
                    "success": False,
                    "ok": False,
                    "error": {"code": "E_PERMISSION", "message": "Remote privileged execution is disabled.", "hint": ""},
                })
            code = body.get("code", "")
            timeout = min(120.0, self._num(body, "timeout", 120.0, 1.0, 600.0))
            timeout_ms = int(max(1000, min(120000, round(timeout * 1000))))
            req_id = str(body.get("requestId") or uuid.uuid4().hex)[:128]
            deadline_mono = time.monotonic() + timeout
            payload = {"action": "execute", "code": code, "timeout": timeout_ms, "timeoutMs": timeout_ms, "remainingMs": timeout_ms, "requestId": req_id}
            res = bridge_hub.send_and_wait(payload, timeout=timeout)
            return self._send_json(200 if res.get("success") else 500, res)

        # REST API: Generate 3D Model via Copilot (temporarily disabled until Track 4.11)
        if path == '/api/generate':
            return self._send_json(503, {
                "success": False,
                "ok": False,
                "code": "E_DISABLED",
                "error": {
                    "code": "E_DISABLED",
                    "message": "studio_generate_3d / /api/generate is temporarily disabled (E_DISABLED) until Track 4.11 Unified Generative Pipeline.",
                },
            })

        if path == '/api/export/cancel':
            req_id = body.get("requestId")
            if not isinstance(req_id, str) or not req_id.strip() or len(req_id) > 128:
                return self._send_json(400, {"success": False})
            if not bridge_hub.loop or not bridge_hub.loop.is_running():
                return self._send_json(503, {"success": False})
            session = self.headers.get("X-Studio-Session") or "default"
            future = asyncio.run_coroutine_threadsafe(bridge_hub.cancel_export(session, req_id), bridge_hub.loop)
            try:
                return self._send_json(200, {"success": True, "cancelled": future.result(timeout=1)})
            except TimeoutError:
                future.cancel()
                return self._send_json(504, {"success": False})

        # REST API: Export Scene (validated strictly against shared material-render.json catalog)
        if path == '/api/export':
            fmt = body.get("format", EXPORT_CATALOG_SPEC["defaultFormat"])
            if not isinstance(fmt, str) or fmt not in EXPORT_CATALOG_SPEC["formats"]:
                return self._send_json(400, {"success": False, "ok": False, "error": {"code": "E_INVALID_ARG", "message": "Unsupported export format."}})
            comp = body.get("compression", "none")
            if comp is not None and (not isinstance(comp, str) or comp not in EXPORT_CATALOG_SPEC["compressions"] or (fmt != "glb" and comp != "none")):
                return self._send_json(400, {"success": False, "ok": False, "error": {"code": "E_INVALID_ARG", "message": "Unsupported compression for format."}})
            meshopt_level = body.get("meshoptLevel")
            if meshopt_level is not None and meshopt_level not in ("medium", "high"):
                return self._send_json(400, {"success": False, "ok": False, "error": {"code": "E_INVALID_ARG", "message": "Invalid meshoptLevel."}})
            lossy_data = body.get("lossyDataMaps")
            if lossy_data is not None and type(lossy_data) is not bool:
                return self._send_json(400, {"success": False, "ok": False, "error": {"code": "E_INVALID_ARG", "message": "lossyDataMaps must be boolean."}})
            if "binary" in body and body["binary"] is not None:
                if type(body["binary"]) is not bool or (fmt in ("stl", "ply") and body["binary"] is not False):
                    return self._send_json(400, {"success": False, "ok": False, "error": {"code": "E_INVALID_ARG", "message": "Invalid binary flag for format."}})
            t_s = self._clamped_bridge_timeout(body.get("timeoutMs"), default_s=90.0)
            t_ms = max(1, int(round(t_s * 1000)))
            req_id = str(body.get("requestId") or uuid.uuid4().hex)[:128]
            payload = {"action": "export", "format": fmt, "requestId": req_id, "timeoutMs": t_ms, "remainingMs": t_ms}
            payload["_export_session"] = self.headers.get("X-Studio-Session") or "default"
            if fmt in ("stl", "ply"):
                payload["binary"] = False
            for opt_key in ("compression", "webpQuality", "maxTextureSize", "meshoptLevel", "lossyDataMaps"):
                if opt_key in body and body[opt_key] is not None:
                    payload[opt_key] = body[opt_key]
            res = bridge_hub.send_and_wait(payload, timeout=t_s)
            return self._send_json(200 if res.get("success") else 500, res)

        # REST API: Select Object
        if path == '/api/select':
            name = body.get("name", "")
            t_s = self._clamped_bridge_timeout(body.get("timeoutMs"), default_s=AGENT_TIMEOUT)
            t_ms = max(1, int(round(t_s * 1000)))
            req_id = str(body.get("requestId") or uuid.uuid4().hex)[:128]
            res = bridge_hub.send_and_wait({"action": "select", "name": name, "requestId": req_id, "timeoutMs": t_ms, "remainingMs": t_ms}, timeout=t_s)
            return self._send_json(200 if res.get("success") else 404, res)

        # REST API: Clear Scene (explicit confirm required)
        if path == '/api/clear':
            confirmed = body.get("confirm") is True
            t_s = self._clamped_bridge_timeout(body.get("timeoutMs"), default_s=AGENT_TIMEOUT)
            t_ms = max(1, int(round(t_s * 1000)))
            req_id = str(body.get("requestId") or uuid.uuid4().hex)[:128]
            res = bridge_hub.send_and_wait({"action": "clear", "confirm": confirmed, "requestId": req_id, "timeoutMs": t_ms, "remainingMs": t_ms}, timeout=t_s)
            err = res.get("error") if isinstance(res.get("error"), dict) else {}
            status_code = 200 if res.get("success") else (403 if err.get("code") in ("E_CONFIRM_REQUIRED", "E_PERMISSION") else 500)
            return self._send_json(status_code, res)

        # REST API: Update Config (customEndpoint & bound customApiKeys are strictly locked to server env/admin file)
        if path == '/api/config':
            secret_fields = {"geminiKey", "openAiKey", "anthropicKey"}
            for k in ["geminiKey", "geminiModel", "openAiKey", "openAiModel", "anthropicKey", "anthropicModel", "customModel", "provider"]:
                if k in body:
                    value = str(body[k]).strip()
                    if k in secret_fields and not value:
                        continue  # empty means "keep the stored secret"
                    bridge_hub.config[k] = value
                    if k == "geminiKey":
                        bridge_hub.config["geminiKeys"] = _parse_key_pool(value)
                    elif k == "openAiKey":
                        bridge_hub.config["openAiKeys"] = _parse_key_pool(value)
                    elif k == "anthropicKey":
                        bridge_hub.config["anthropicKeys"] = _parse_key_pool(value)
            provider = str(bridge_hub.config.get("provider") or "").strip().lower()
            if provider not in ("gemini", "openai", "anthropic", "custom") or (provider == "custom" and not _resolve_custom_runtime_config()["available"]):
                bridge_hub.config["provider"] = "gemini" if bridge_hub.get_provider_keys("gemini") else ("openai" if bridge_hub.get_provider_keys("openai") else ("anthropic" if bridge_hub.get_provider_keys("anthropic") else "gemini"))
            bridge_hub.save_config()
            return self._send_json(200, {"success": True, "config": public_config()})

        if path == '/api/ai/chat':
            if not self._enforce_rate_limit('ai_chat', 'STUDIO_RL_AI_CHAT_PER_MIN', 30):
                return
            byok_present = 'X-AI-Provider-Key' in self.headers
            byok_key = str(self.headers.get('X-AI-Provider-Key') or '')
            ok, status_code, payload_dict = self._execute_ai_proxy(
                body, byok_key=byok_key, byok_header_present=byok_present, stream_response=True
            )
            if ok and payload_dict is None:
                return
            if not ok and status_code == 503 and isinstance(payload_dict, dict):
                return self._send_json(503, payload_dict, extra_headers={"Retry-After": "3"})
            return self._send_json(status_code, payload_dict)

        if path == '/api/ai/realtime/session':
            if not self._enforce_rate_limit('ai_realtime', 'STUDIO_RL_AI_REALTIME_PER_MIN', 20):
                return
            byok_present = 'X-AI-Provider-Key' in self.headers
            byok_key = str(self.headers.get('X-AI-Provider-Key') or '')
            rt_headers = {"Pragma": "no-cache", "X-Content-Type-Options": "nosniff"}
            try:
                _ok, status_code, payload_dict = self._execute_realtime_session(
                    body, byok_key=byok_key, byok_header_present=byok_present
                )
            except AgentRequestError as err:
                return self._send_json(
                    err.status,
                    {"success": False, "error": {"code": err.code, "message": _redact_secrets(str(err), (byok_key,)), "category": "validation", "retryableSafe": False}},
                    cache_control="no-store",
                    extra_headers=rt_headers,
                )
            return self._send_json(status_code, payload_dict, cache_control="no-store", extra_headers=rt_headers)

        if path == '/api/tts':
            text = str(body.get("text") or "").strip()
            lang = str(body.get("lang") or "vi").strip()[:10]
            return self._handle_tts(text, lang)

        return self._send_json(404, {"success": False, "error": f"Endpoint not found: {path}"})

    def _execute_realtime_session(self, body, byok_key='', byok_header_present=None):
        """Mints a single-use Gemini Live ephemeral auth token strictly using BYOK (zero managed fallback, zero billing)."""
        if not isinstance(body, dict):
            raise AgentRequestError('E_INVALID_ARG', 'Request body must be a JSON object.', 400)
        for forbidden in ('endpoint', 'wsUrl', 'wsBaseUrl', 'upstreamUrl', 'url', 'authTokensEndpoint'):
            if forbidden in body:
                raise AgentRequestError('E_ENDPOINT_OVERRIDE_FORBIDDEN', 'endpoint cannot be overridden; configure it server-side.', 400)

        raw_provider = body.get("provider")
        if raw_provider is None or raw_provider == "":
            raw_provider = "gemini"
        if not isinstance(raw_provider, str):
            raise AgentRequestError('E_INVALID_PROVIDER', 'Unknown AI provider.', 400)
        provider = raw_provider.strip().lower()
        if provider not in ("gemini", "openai", "anthropic", "custom"):
            raise AgentRequestError('E_INVALID_PROVIDER', 'Unknown AI provider.', 400)

        header_present = bool(byok_header_present) if byok_header_present is not None else bool(str(byok_key or ""))
        byok_clean = str(byok_key or "").strip()
        raw_auth_mode = body.get("authMode")
        if raw_auth_mode is None or raw_auth_mode == "":
            auth_mode = "byok"
        elif isinstance(raw_auth_mode, str):
            auth_mode = raw_auth_mode.strip().lower()
        else:
            raise AgentRequestError('E_INVALID_AUTH_MODE', 'Invalid authMode.', 400)

        if provider == "custom" and (header_present or auth_mode == "byok"):
            raise AgentRequestError('E_BYOK_FORBIDDEN', 'BYOK is forbidden for custom provider.', 400)
        rt = AI_PROVIDER_CATALOG["providers"].get(provider, {}).get("realtime") or {}
        if provider != "gemini" or not rt.get("supported"):
            raise AgentRequestError('E_PROVIDER_UNSUPPORTED', f"Realtime Voice 4.8A only supports Google Gemini (not '{provider}').", 400)
        if auth_mode != "byok":
            raise AgentRequestError('E_BYOK_REQUIRED', 'Realtime Voice 4.8A requires authMode="byok" and a Gemini BYOK key.', 400)
        if not header_present or not byok_clean:
            raise AgentRequestError('E_BYOK_KEY_MISSING', 'X-AI-Provider-Key header is required for Gemini Live BYOK.', 400)
        if len(byok_clean) < 6 or len(byok_clean) > 2048:
            raise AgentRequestError('E_INVALID_BYOK_KEY', 'BYOK key length is out of allowed bounds.', 400)

        models_list = rt.get("models") or []
        raw_model = body.get("model")
        if raw_model is None or raw_model == "":
            model = rt["defaultModel"]
        elif not isinstance(raw_model, str):
            raise AgentRequestError('E_INVALID_MODEL', 'model must be a string.', 400)
        else:
            model = raw_model.strip()
            if not model or len(model) > MAX_MODEL_ID_LEN:
                raise AgentRequestError('E_INVALID_MODEL', 'Invalid or overlong model identifier.', 400)
        model_spec = next((m for m in models_list if m["id"] == model), None)
        if model_spec is None:
            raise AgentRequestError('E_INVALID_MODEL', "Live model is not in the Gemini allowlist.", 400)

        allowed_voices = rt.get("voices") or ["Kore"]
        raw_voice = body.get("voice")
        voice = rt.get("defaultVoice", allowed_voices[0]) if (raw_voice is None or raw_voice == "") else str(raw_voice).strip()
        if voice not in allowed_voices:
            raise AgentRequestError('E_INVALID_ARG', "Voice is not in the allowlist.", 400)
        raw_lang = body.get("lang")
        lang = "vi-VN" if (raw_lang is None or raw_lang == "") else str(raw_lang).strip()
        if lang not in ("vi-VN", "en-US"):
            raise AgentRequestError('E_INVALID_ARG', 'lang must be vi-VN or en-US.', 400)

        endpoint = rt["authTokensEndpoint"]
        ws_base_url = rt["wsBaseUrl"]
        now = datetime.now(timezone.utc)
        expire_iso = (now + timedelta(minutes=15)).strftime("%Y-%m-%dT%H:%M:%SZ")
        new_session_iso = (now + timedelta(seconds=60)).strftime("%Y-%m-%dT%H:%M:%SZ")
        req_payload = {
            "uses": 1,
            "expireTime": expire_iso,
            "newSessionExpireTime": new_session_iso,
            "bidiGenerateContentSetup": {
                "model": f"models/{model}",
                "generationConfig": {"responseModalities": ["AUDIO"]},
            },
            "fieldMask": "model,generationConfig.responseModalities",
        }
        payload_bytes = json.dumps(req_payload).encode("utf-8")
        req_headers = {
            "Content-Type": "application/json",
            "x-goog-api-key": byok_clean,
            "User-Agent": "WebBlenderStudio/2.0",
        }
        if not _AI_CHAT_SEMAPHORE.acquire(timeout=0.5):
            return False, 503, {
                "success": False,
                "error": {"code": "E_PROVIDER_TRANSIENT", "message": "Server busy, please retry.", "category": "upstream_transient", "retryableSafe": True},
            }
        try:
            req = urllib.request.Request(endpoint, data=payload_bytes, headers=req_headers, method="POST")
            with _ai_urlopen(req, timeout=15) as resp:
                raw_resp_text = resp.read().decode("utf-8", errors="replace")
            try:
                resp_data = json.loads(raw_resp_text)
            except Exception:
                return False, 502, {
                    "success": False,
                    "error": {"code": "E_INVALID_UPSTREAM_RESPONSE", "message": "Malformed response from Gemini ephemeral token service.", "category": "upstream_invalid", "retryableSafe": False},
                }
            if not isinstance(resp_data, dict):
                return False, 502, {
                    "success": False,
                    "error": {"code": "E_INVALID_UPSTREAM_RESPONSE", "message": "Unexpected response format from Gemini token service.", "category": "upstream_invalid", "retryableSafe": False},
                }
            token_name = resp_data["name"].strip() if isinstance(resp_data.get("name"), str) else ""
            if not re.fullmatch(r'auth_tokens/[^\s]+', token_name) or byok_clean in token_name:
                return False, 502, {
                    "success": False,
                    "error": {"code": "E_INVALID_UPSTREAM_RESPONSE", "message": "Upstream did not return a valid ephemeral token.", "category": "upstream_invalid", "retryableSafe": False},
                }
            return True, 200, {
                "success": True,
                "provider": "gemini",
                "model": model,
                "apiVersion": rt.get("apiVersion", "v1beta"),
                "authMode": "byok",
                "ephemeralToken": token_name,
                "wsBaseUrl": ws_base_url,
                "expiresAt": expire_iso,
                "newSessionExpiresAt": new_session_iso,
                "uses": 1,
                "audioInputRateHz": model_spec["audioInputRateHz"],
                "audioOutputRateHz": model_spec["audioOutputRateHz"],
                "voice": voice,
                "lang": lang,
                "billedCredits": 0,
            }
        except urllib.error.HTTPError as err:
            try:
                raw_detail = err.read().decode("utf-8", errors="replace")[:800]
            except Exception:
                raw_detail = ""
            detail = _redact_secrets(raw_detail, (byok_clean,))
            if 300 <= err.code < 400:
                _safe_log(f"[Realtime Proxy] blocked redirect HTTP {err.code}")
                return False, 502, {
                    "success": False,
                    "error": {"code": "E_UPSTREAM_REDIRECT", "message": "Upstream redirect blocked.", "category": "upstream_redirect", "retryableSafe": False},
                }
            classified = _classify_upstream_http_error(err.code, detail, provider="gemini")
            _safe_log(f"[Realtime Proxy] mint failed: HTTP {err.code}")
            if err.code in (401, 403):
                msg = "Gemini BYOK key không hợp lệ hoặc chưa được cấp quyền Live API."
            elif classified["category"] == "provider_quota":
                msg = "Khóa Gemini BYOK đã chạm hạn mức quota."
            elif err.code == 429:
                msg = "Gemini Live đang giới hạn tốc độ yêu cầu. Vui lòng thử lại sau."
            elif err.code in (400, 404):
                msg = f"Model Live '{model}' không khả dụng hoặc yêu cầu không hợp lệ trên Gemini v1beta."
            else:
                msg = f"Dịch vụ cấp token Gemini Live phản hồi lỗi (HTTP {err.code})."
            return False, classified["out_status"], {
                "success": False,
                "error": {"code": classified["code"], "message": _redact_secrets(msg, (byok_clean,)), "category": classified["category"], "retryableSafe": False},
            }
        except (TimeoutError, socket.timeout):
            _safe_log("[Realtime Proxy] mint timed out")
            return False, 504, {
                "success": False,
                "error": {"code": "E_TIMEOUT", "message": "Quá thời gian chờ dịch vụ cấp token Gemini Live.", "category": "upstream_timeout", "retryableSafe": False},
            }
        except Exception:
            _safe_log("[Realtime Proxy] mint uncertain error")
            return False, 502, {
                "success": False,
                "error": {"code": "E_UPSTREAM_UNCERTAIN", "message": "Mất kết nối hoặc phản hồi không xác định từ Gemini Live token service.", "category": "upstream_uncertain", "retryableSafe": False},
            }
        finally:
            _AI_CHAT_SEMAPHORE.release()

    def _execute_ai_proxy(self, body, byok_key='', byok_header_present=None, stream_response=False):
        if not isinstance(body, dict):
            raise AgentRequestError('E_INVALID_ARG', 'Request body must be a JSON object.', 400)
        if 'endpoint' in body:
            raise AgentRequestError(
                'E_ENDPOINT_OVERRIDE_FORBIDDEN',
                'endpoint cannot be overridden; configure it server-side.', 400)

        pub = public_config()
        raw_provider = body.get("provider")
        if raw_provider is None or raw_provider == "":
            raw_provider = pub["provider"]
        if not isinstance(raw_provider, str):
            raise AgentRequestError('E_INVALID_PROVIDER', 'Unknown AI provider.', 400)
        provider = raw_provider.strip().lower()
        if provider not in ("openai", "gemini", "anthropic", "custom"):
            raise AgentRequestError('E_INVALID_PROVIDER', 'Unknown AI provider.', 400)
        if provider == "anthropic" and not AI_PROVIDER_CATALOG["providers"]["anthropic"].get("available"):
            raise AgentRequestError('E_PROVIDER_UNSUPPORTED', 'Anthropic provider is not supported in this release.', 400)

        header_present = bool(byok_header_present) if byok_header_present is not None else bool(str(byok_key or ""))
        byok_clean = str(byok_key or "").strip()
        if header_present and not byok_clean:
            raise AgentRequestError('E_BYOK_KEY_MISSING', 'X-AI-Provider-Key header must not be blank.', 400)
        if byok_clean and (len(byok_clean) < 6 or len(byok_clean) > 2048):
            raise AgentRequestError('E_INVALID_BYOK_KEY', 'BYOK key length is out of allowed bounds.', 400)

        raw_auth_mode = body.get("authMode")
        if raw_auth_mode is None or raw_auth_mode == "":
            auth_mode = "byok" if header_present else "managed"
        elif isinstance(raw_auth_mode, str) and raw_auth_mode.strip().lower() in ("byok", "managed"):
            auth_mode = raw_auth_mode.strip().lower()
        else:
            raise AgentRequestError('E_INVALID_AUTH_MODE', 'Invalid authMode.', 400)

        if auth_mode == "byok" and provider == "custom":
            raise AgentRequestError('E_BYOK_FORBIDDEN', 'BYOK is forbidden for custom provider.', 400)
        if auth_mode == "byok" and not byok_clean:
            raise AgentRequestError('E_BYOK_KEY_MISSING', 'BYOK key is required for authMode=byok.', 400)
        if auth_mode == "managed" and header_present:
            raise AgentRequestError('E_AUTH_MODE_CONFLICT', 'Managed request must not include X-AI-Provider-Key.', 400)

        if provider == "custom":
            custom_cfg = _resolve_custom_runtime_config()
            if not custom_cfg["available"]:
                return False, 503, {
                    "success": False,
                    "error": {"code": "E_PROVIDER_UNCONFIGURED", "message": "Custom AI provider is not configured.", "category": "configuration", "retryableSafe": False},
                }
            models_list = custom_cfg["models"]
            default_model = custom_cfg["defaultModel"]
            base = custom_cfg["endpoint"]
            raw_keys = custom_cfg["keys"]
        else:
            entry = AI_PROVIDER_CATALOG["providers"][provider]
            models_list = entry["models"]
            base, raw_keys, default_model = _ai_endpoint_for(provider)

        raw_model = body.get("model")
        if raw_model is None or raw_model == "":
            model = default_model
        elif not isinstance(raw_model, str):
            raise AgentRequestError('E_INVALID_MODEL', 'model must be a string.', 400)
        else:
            model = raw_model.strip()
            if not model or len(model) > MAX_MODEL_ID_LEN:
                raise AgentRequestError('E_INVALID_MODEL', 'Invalid or overlong model identifier.', 400)

        model_spec = next((m for m in models_list if m["id"] == model), None)
        if model_spec is None:
            raise AgentRequestError('E_INVALID_MODEL', f"Model '{model}' is not valid for provider '{provider}'.", 400)

        messages = _validate_messages(body.get("messages"))
        if _messages_contain_image(messages) and not model_spec.get("vision"):
            raise AgentRequestError('E_CAPABILITY_UNSUPPORTED', f"Model '{model}' does not support image inputs.", 400)
        if provider != "anthropic":
            _validate_chat_message_images(messages)

        temperature = self._num(body, "temperature", 0.35, 0.0, 2.0)
        if provider == "anthropic":
            temperature = min(1.0, temperature)
        max_limit = min(16384, int(model_spec.get("maxOutputTokens") or 16384))
        max_tokens = int(self._num(body, "max_tokens", min(12288, max_limit), 256, max_limit))
        want_stream = bool(body.get("stream"))
        req_body = (
            _build_anthropic_messages_payload(model, messages, temperature, max_tokens, stream=want_stream)
            if provider == "anthropic"
            else {
                "model": model,
                "messages": messages,
                "temperature": temperature,
                "max_tokens": max_tokens,
                **({"stream": True} if want_stream else {}),
            }
        )

        keys = [byok_clean] if auth_mode == "byok" else _parse_key_pool(raw_keys)
        if not keys:
            return False, 503, {
                "success": False,
                "error": {
                    "code": "E_PROVIDER_KEY_MISSING",
                    "message": 'Nguồn AI đã chọn hiện chưa sẵn sàng trên máy chủ. Vui lòng chọn nguồn AI khác trong Cài đặt hoặc nhập BYOK key.',
                    "category": "configuration",
                    "retryableSafe": False,
                },
            }

        endpoint = _validated_ai_url(base, provider=provider)
        payload = json.dumps(req_body).encode('utf-8')

        if not _AI_CHAT_SEMAPHORE.acquire(timeout=0.5):
            return False, 503, {
                "success": False,
                "error": {"code": "E_RATE_LIMIT", "message": "Máy chủ AI đang quá tải kết nối đồng thời.", "category": "app_rate_limit", "retryableSafe": False},
            }

        now_mono = time.monotonic()
        if not hasattr(bridge_hub, "_key_cooldowns") or not isinstance(bridge_hub._key_cooldowns, dict):
            bridge_hub._key_cooldowns = {}
        cooldowns = bridge_hub._key_cooldowns
        deprioritized = set() if auth_mode == "byok" else getattr(bridge_hub, "_deprioritized_keys", set())

        if auth_mode == "byok":
            ordered_keys = keys[:1]
        else:
            for k in list(cooldowns.keys()):
                if cooldowns[k] <= now_mono:
                    del cooldowns[k]
            ordered_keys = [
                k for _, k in sorted(
                    enumerate(keys),
                    key=lambda item: (
                        1 if (item[1] in deprioritized or cooldowns.get(item[1], 0.0) > now_mono) else 0,
                        cooldowns.get(item[1], 0.0),
                        item[0],
                    ),
                )
            ][:MAX_MANAGED_KEY_ATTEMPTS]

        req_timeout = 95 if len(ordered_keys) > 1 else 135
        all_secrets = list(keys) + ([byok_key] if byok_key else [])
        for _p in ("openai", "gemini", "anthropic", "custom"):
            all_secrets.extend(bridge_hub.get_provider_keys(_p))
        last_outcome = None
        is_redirect = False

        try:
            for idx, key in enumerate(ordered_keys):
                key_label = "BYOK" if auth_mode == "byok" else f"key #{idx + 1}"
                _safe_log(f"[AI Proxy] {provider} {key_label} -> {endpoint} (model {model})")
                if provider == "anthropic":
                    req_headers = {
                        "Content-Type": "application/json",
                        "x-api-key": key,
                        "anthropic-version": ANTHROPIC_API_VERSION,
                        "User-Agent": "WebBlenderStudio/2.0",
                    }
                else:
                    req_headers = {
                        "Content-Type": "application/json",
                        "Authorization": f"Bearer {key}",
                        "User-Agent": "WebBlenderStudio/2.0",
                    }
                if want_stream:
                    req_headers["Accept"] = "text/event-stream, application/json"
                req = urllib.request.Request(endpoint, data=payload, headers=req_headers)
                try:
                    with _ai_urlopen(req, timeout=req_timeout) as resp:
                        resp_headers = getattr(resp, 'headers', None)
                        ctype = str((resp_headers.get('Content-Type') if hasattr(resp_headers, 'get') else '') or '').lower()
                        if stream_response and want_stream and 'text/event-stream' in ctype:
                            if auth_mode == "managed":
                                deprioritized.discard(key)
                                cooldowns.pop(key, None)
                            self.close_connection = True
                            self._skip_default_cache = True
                            self.send_response(200)
                            self.send_header('Content-Type', 'text/event-stream; charset=utf-8')
                            self.send_header('Cache-Control', 'no-cache, no-store')
                            self.send_header('X-Accel-Buffering', 'no')
                            self.send_header('Connection', 'close')
                            self.end_headers()
                            try:
                                self.wfile.flush()
                                for safe_chunk in _iter_redacted_sse_chunks(resp, all_secrets):
                                    self.wfile.write(safe_chunk)
                                    self.wfile.flush()
                            except (BrokenPipeError, ConnectionResetError, OSError, TimeoutError):
                                pass
                            return True, 200, None

                        raw_resp_text = resp.read().decode('utf-8', errors='replace')
                        resp_data = _redact_json_value(json.loads(raw_resp_text), all_secrets)
                        if provider == "anthropic":
                            norm_ok, norm_status, resp_data = _normalize_anthropic_json_response(resp_data, model)
                            if not norm_ok:
                                return False, norm_status, resp_data
                    if auth_mode == "managed":
                        deprioritized.discard(key)
                        cooldowns.pop(key, None)
                    return True, 200, resp_data
                except urllib.error.HTTPError as err:
                    try:
                        raw_detail = err.read().decode('utf-8', errors='replace')[:800]
                    except Exception:
                        raw_detail = ''
                    detail = _redact_secrets(raw_detail, all_secrets)
                    if 300 <= err.code < 400:
                        is_redirect = True
                        last_outcome = {"status": err.code, "out_status": 502, "code": "E_UPSTREAM_REDIRECT", "category": "upstream_redirect", "can_rotate": False, "retryable_safe": False}
                        _safe_log(f"[AI Proxy] {key_label} blocked redirect HTTP {err.code}")
                        break
                    classified = _classify_upstream_http_error(err.code, detail, provider=provider)
                    last_outcome = classified
                    if auth_mode == "managed" and classified["can_rotate"]:
                        if err.code == 429:
                            cooldowns[key] = time.monotonic() + 90.0
                        elif err.code >= 500:
                            cooldowns[key] = time.monotonic() + 30.0
                    _safe_log(f"[AI Proxy] {key_label} failed: HTTP {err.code}: {detail[:300]}")
                    # Rotate managed keys ONLY on eligible pre-stream transient 429 (non-quota) or 5xx (non-504).
                    if auth_mode == "byok" or not classified["can_rotate"]:
                        break
                except Exception as error:
                    # Transport / timeout / lost response / body read failure: upstream execution is uncertain.
                    # Stop immediately (0 rotation, retryableSafe=false).
                    safe_err = _redact_secrets(str(error), all_secrets)[:300]
                    last_outcome = {
                        "status": 502,
                        "out_status": 502,
                        "code": "E_UPSTREAM_UNCERTAIN",
                        "category": "upstream_uncertain",
                        "can_rotate": False,
                        "retryable_safe": False,
                    }
                    _safe_log(f"[AI Proxy] {key_label} uncertain failure: {safe_err}")
                    break
        finally:
            _AI_CHAT_SEMAPHORE.release()

        if is_redirect:
            return False, 502, {
                "success": False,
                "error": {
                    "code": "E_UPSTREAM_REDIRECT",
                    "message": "Đích AI phản hồi chuyển hướng không được phép.",
                    "category": "upstream_redirect",
                    "retryableSafe": False,
                },
            }

        final_out = last_outcome or {
            "status": 502,
            "out_status": 502,
            "code": "E_UPSTREAM_UNCERTAIN",
            "category": "upstream_uncertain",
            "retryable_safe": False,
        }
        rep_code = final_out["status"]
        if rep_code == 404:
            friendly = f"Model '{model}' không còn khả dụng. Vui lòng chọn model khác trong Cài đặt AI."
        elif final_out["category"] == "provider_quota":
            friendly = f"Nguồn AI đã chạm hạn mức tài khoản (quota) cho model '{model}'. Vui lòng kiểm tra hạn mức hoặc đổi nguồn AI."
        elif rep_code == 429:
            friendly = f"Model '{model}' đang chạm giới hạn tốc độ. Vui lòng thử lại sau."
        elif rep_code in (401, 403):
            friendly = f"Nguồn AI hiện tại chưa cấp quyền cho model '{model}'. Vui lòng kiểm tra API key."
        elif final_out["category"] == "upstream_uncertain":
            friendly = f"Mất kết nối hoặc phản hồi không xác định từ máy chủ AI cho model '{model}'."
        else:
            friendly = f"Máy chủ AI đang bận hoặc phản hồi lỗi cho model '{model}'. Vui lòng thử lại sau."

        return False, final_out["out_status"], {
            "success": False,
            "error": {
                "code": final_out["code"],
                "message": friendly,
                "category": final_out["category"],
                "retryableSafe": bool(final_out["retryable_safe"]),
            },
        }

    def log_error(self, format, *args):
        if getattr(self, '_awaiting_keepalive_next', False) and 'timed out' in str(format).lower():
            return
        try:
            super().log_error(format, *args)
        except (OSError, ValueError):
            pass

    def log_message(self, format, *args):
        code = str(args[1]) if len(args) > 1 else ''
        verbose = os.environ.get('STUDIO_ACCESS_LOG', '0') == '1'
        if not verbose and not code.startswith(('4', '5')):
            return
        try:
            sys.stderr.write(f"[{self.log_date_time_string()}] {args[0]} -> {code}\n")
        except (OSError, ValueError):
            pass

# =============================================================================
# SERVER ENTRY POINT
# =============================================================================

def run_server(port=8080, ws_port=8082, host=None, token=None, serve_dir=None, use_dist=False):
    global BIND_HOST, STUDIO_TOKEN
    script_dir = BASE_DIR
    os.chdir(script_dir)

    if serve_dir:
        target_dir = serve_dir if os.path.isabs(serve_dir) else os.path.join(script_dir, serve_dir)
    elif use_dist:
        target_dir = os.path.join(script_dir, 'dist')
    else:
        target_dir = script_dir
    target_dir = os.path.abspath(target_dir)
    if not os.path.isdir(target_dir):
        print(
            f"[Server] Serve directory does not exist: {target_dir}\n"
            + ("         Run `npm run build` first before using --dist." if use_dist else ""),
            file=sys.stderr, flush=True,
        )
        raise SystemExit(2)

    bind = (host or BIND_HOST or "127.0.0.1").strip()
    if token is not None:
        STUDIO_TOKEN = str(token).strip()
    loopback = bind in ("127.0.0.1", "localhost", "::1")
    if not loopback and not STUDIO_TOKEN:
        print(
            "[Server] Refusing to expose the studio on a non-loopback interface without a token.\n"
            "         Use: python server.py --host 0.0.0.0 --token <long-random-secret>\n"
            "         Then open: http://<this-machine-ip>:%d/?token=<secret>" % port,
            file=sys.stderr, flush=True,
        )
        raise SystemExit(2)
    BIND_HOST = bind

    # 1. Start WebSocket Bridge thread
    ws_thread = threading.Thread(target=start_ws_server, args=(ws_port,), daemon=True)
    ws_thread.start()

    # 2. Start HTTP server
    handler_factory = partial(BlenderStudioHTTPRequestHandler, directory=target_dir)
    httpd = StudioHTTPServer((bind, port), handler_factory)
    httpd.ws_port = ws_port
    _ACTIVE_HTTP_PORTS.add(int(getattr(httpd, 'server_port', port) or port))
    print("=" * 70, flush=True)
    print(f"🚀 Web Blender Studio 2.0 Server Live!", flush=True)
    print(f"👉 HTTP Web App:  http://{bind}:{port}", flush=True)
    print(f"👉 CLI/MCP Bridge: ws://{bind}:{ws_port} & http://{bind}:{port}/api/*", flush=True)
    print(
        f"⚡ Serving: {target_dir} | backlog={httpd.request_queue_size} | HTTP/1.1 keep-alive + gzip + ETag",
        flush=True,
    )
    if STUDIO_TOKEN:
        print("🔐 Studio token required (X-Studio-Token or studio_token cookie)", flush=True)
    elif os.environ.get("STUDIO_TRUSTED_PROXIES", "").strip():
        print("⚠️  [SECURITY WARNING] STUDIO_TRUSTED_PROXIES is set without STUDIO_TOKEN — set STUDIO_TOKEN before exposing non-cloud /api/* through a reverse proxy.", flush=True)
    print("=" * 70, flush=True)

    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        print("\nStopping server...")
    finally:
        httpd.server_close()

if __name__ == '__main__':
    import argparse
    parser = argparse.ArgumentParser(description="Web Blender Studio server")
    parser.add_argument('--host', default=os.environ.get('STUDIO_HOST', '127.0.0.1'),
                        help='Bind address (default 127.0.0.1; non-loopback requires --token)')
    parser.add_argument('--port', type=int, default=8080)
    parser.add_argument('--ws-port', type=int, default=8082)
    parser.add_argument('--token', default=os.environ.get('STUDIO_TOKEN', ''),
                        help='Shared secret required for /api/* and the WebSocket bridge')
    parser.add_argument('--dist', action='store_true',
                        help='Serve bundled production dist/ assets (recommended for multi-user load)')
    parser.add_argument('--dir', default=os.environ.get('STUDIO_SERVE_DIR', ''),
                        help='Override static web root directory')
    args = parser.parse_args()
    run_server(args.port, args.ws_port, args.host, args.token,
               serve_dir=(args.dir or None), use_dist=bool(args.dist))

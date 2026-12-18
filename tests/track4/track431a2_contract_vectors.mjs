/**
 * Shared Track 4.3.1A2 contract helpers:
 * - Random per-run secret sentinels (unique per provider/user/type, never logged)
 * - In-memory / loopback runner for real server.py HTTP handler (zero external network)
 * - Shared Local/Edge contract vectors
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const localPython = path.join(ROOT, '.venv', 'bin', 'python');
const PYTHON_BIN = process.env.PYTHON || (existsSync(localPython) ? localPython : 'python3');

export function makeSentinels() {
  const rnd = () => crypto.randomBytes(6).toString('hex');
  return Object.freeze({
    managedOpenAi: `sk-srv-oai-${rnd()}`,
    managedGemini: `AIzaSrvGem-${rnd()}`,
    managedCustom: `sk-srv-cus-${rnd()}`,
    legacyMotapis: `sk-leg-mot-${rnd()}`,
    byokOpenAi: `sk-usr-oai-${rnd()}`,
    byokGemini: `AIzaUsrGem-${rnd()}`,
    byokCustom: `sk-usr-cus-${rnd()}`,
    byokSecondary: `AIzaUsrSec-${rnd()}`,
    userJwt: `jwt-tok-${rnd()}`,
    pool: [
      `sk-pool-1-${rnd()}`,
      `sk-pool-2-${rnd()}`,
      `sk-pool-3-${rnd()}`,
      `sk-pool-4-${rnd()}`,
    ],
  });
}

export function assertNoSentinelLeak(text, sentinels, label = 'output') {
  const haystack = typeof text === 'string' ? text : JSON.stringify(text ?? '');
  const list = Array.isArray(sentinels)
    ? sentinels
    : Object.values(sentinels).flatMap((v) => (Array.isArray(v) ? v : [v]));
  for (const s of list) {
    if (s && haystack.includes(s)) {
      assert.fail(`Secret sentinel leaked in ${label}`);
    }
  }
}

export const TINY_PNG_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a8XQAAAAASUVORK5CYII=';

export const SHARED_INVALID_VECTORS = Object.freeze([
  { name: 'legacy_motapis', body: { provider: 'motapis', messages: [{ role: 'user', content: 'hi' }] }, status: 400 },
  { name: 'wrong_namespace_anthropic', body: { provider: 'anthropic', model: 'gpt-4o-mini', messages: [{ role: 'user', content: 'hi' }] }, status: 400 },
  { name: 'unknown_provider', body: { provider: 'unknown_vendor', messages: [{ role: 'user', content: 'hi' }] }, status: 400 },
  { name: 'wrong_namespace_openai', body: { provider: 'openai', model: 'claude-sonnet-4-6', messages: [{ role: 'user', content: 'hi' }] }, status: 400 },
  { name: 'wrong_namespace_gemini', body: { provider: 'gemini', model: 'gpt-4o-mini', messages: [{ role: 'user', content: 'hi' }] }, status: 400 },
  { name: 'whitespace_model', body: { provider: 'openai', model: '   ', messages: [{ role: 'user', content: 'hi' }] }, status: 400 },
  { name: 'non_string_model', body: { provider: 'openai', model: 12345, messages: [{ role: 'user', content: 'hi' }] }, status: 400 },
  { name: 'overlong_model', body: { provider: 'openai', model: 'm'.repeat(129), messages: [{ role: 'user', content: 'hi' }] }, status: 400 },
  { name: 'endpoint_override', body: { provider: 'openai', endpoint: 'https://evil.example/v1', messages: [{ role: 'user', content: 'hi' }] }, status: 400 },
  { name: 'byok_custom_forbidden', body: { provider: 'custom', authMode: 'byok', messages: [{ role: 'user', content: 'hi' }] }, headers: { 'X-AI-Provider-Key': 'sk-temp-byok-forbidden' }, status: 400 },
  { name: 'byok_mode_missing_key', body: { provider: 'openai', authMode: 'byok', messages: [{ role: 'user', content: 'hi' }] }, status: 400 },
  { name: 'managed_mode_with_header', body: { provider: 'openai', authMode: 'managed', messages: [{ role: 'user', content: 'hi' }] }, headers: { 'X-AI-Provider-Key': 'sk-temp-conflict' }, status: 400 },
  { name: 'empty_whitespace_byok_header', body: { provider: 'openai', messages: [{ role: 'user', content: 'hi' }] }, headers: { 'X-AI-Provider-Key': '   ' }, status: 400 },
]);

/**
 * Executes a scenario against the REAL server.py HTTP handler in an isolated Python subprocess.
 * Captures all upstream calls via an in-process mock opener/urlopen (blocks all real network),
 * captures stderr/stdout logs, and optionally applies an in-memory source mutation to server.py
 * without touching disk.
 */
export async function runLocalPythonScenario(scenario, { mutation = null, probeId = '', variant = '', onPyResult = null } = {}) {
  const pyDriver = `
import io, json, os, re, sys, tempfile, types, urllib.error, urllib.request
from http.server import ThreadingHTTPServer
import threading
from urllib.parse import urlsplit

ROOT = ${JSON.stringify(ROOT)}
sys.path.insert(0, ROOT)
spec_payload = json.loads(sys.stdin.read())
mutation = spec_payload.get("mutation")

# Apply scenario env overrides in isolated subprocess
for k in list(os.environ.keys()):
    if any(k.startswith(p) for p in ("MOTAPIS_", "OPENAI_", "GEMINI_", "CUSTOM_", "AI_PROVIDER")):
        os.environ.pop(k, None)
for k, v in (spec_payload.get("env") or {}).items():
    if v is not None:
        os.environ[k] = str(v)

# Load server.py fresh (optionally mutated in RAM, zero disk writes)
server_path = os.path.join(ROOT, "server.py")
with open(server_path, "r", encoding="utf-8") as f:
    src = f.read()

mut_hits = {"count": 0}
if mutation:
    pattern = re.compile(mutation["anchor"], re.MULTILINE)
    matches = list(pattern.finditer(src))
    if len(matches) != 1:
        print(json.dumps({"driverError": f"Anchor {mutation['id']} matched {len(matches)} sites"}))
        sys.exit(2)
    def _repl(m):
        return mutation["replacement"].replace("__HIT__", "_WBS_PY_MUT_HIT()")
    mutated_src = pattern.sub(_repl, src, count=1)
    if mutated_src == src:
        print(json.dumps({"driverError": f"Mutation {mutation['id']} produced identical source"}))
        sys.exit(2)
    src = mutated_src

mod = types.ModuleType("wbs_server_isolated")
mod.__file__ = server_path
def _hit():
    mut_hits["count"] += 1
mod.__dict__["_WBS_PY_MUT_HIT"] = _hit
exec(compile(src, server_path, "exec"), mod.__dict__)
SERVER = mod

tmp_dir = tempfile.TemporaryDirectory()
cfg_file = os.path.join(tmp_dir.name, "ai_config.json")
if spec_payload.get("configFile") is not None:
    with open(cfg_file, "w", encoding="utf-8") as f:
        json.dump(spec_payload["configFile"], f)

SERVER.bridge_hub.config_file = cfg_file
SERVER.bridge_hub._config_file_stat = None
SERVER.bridge_hub._key_cooldowns = {}
SERVER.bridge_hub._deprioritized_keys = set()
if spec_payload.get("resetConfigFromEnv"):
    fresh_hub = type(SERVER.bridge_hub)(config_file=cfg_file)
    SERVER.bridge_hub = fresh_hub
elif spec_payload.get("config") is not None:
    SERVER.bridge_hub.config.clear()
    SERVER.bridge_hub.config.update(spec_payload["config"])
    if spec_payload.get("configFile") is not None:
        SERVER.bridge_hub._reload_config_if_changed(force=True)
elif spec_payload.get("configFile") is not None:
    SERVER.bridge_hub._reload_config_if_changed(force=True)

SERVER.STUDIO_TOKEN = ""
logs = []
orig_safe_log = SERVER._safe_log
def capture_log(msg):
    logs.append(str(msg))
SERVER._safe_log = capture_log

upstream_calls = []
responses_queue = list(spec_payload.get("upstreamResponses") or [])
orig_urlopen = urllib.request.urlopen
orig_opener_open = urllib.request.OpenerDirector.open

class FakeResp:
    def __init__(self, status, body_bytes, headers, chunks=None, read_error=None):
        self.status = status
        self.code = status
        self._body = body_bytes
        self.headers = headers
        self._chunks = [c.encode("utf-8") if isinstance(c, str) else bytes(c) for c in (chunks or [])]
        self._chunk_idx = 0
        self._read_error = read_error
        self._stream = io.BytesIO(body_bytes)
    def __enter__(self): return self
    def __exit__(self, *a): return False
    def read(self, n=-1):
        if self._chunks:
            if self._chunk_idx < len(self._chunks):
                out = self._chunks[self._chunk_idx]
                self._chunk_idx += 1
                return out
            if self._read_error:
                raise ConnectionResetError(str(self._read_error))
            return b""
        if self._read_error:
            raise ConnectionResetError(str(self._read_error))
        return self._stream.read(n)
    def readline(self, n=-1):
        if self._chunks:
            return self.read(n)
        if self._read_error:
            raise ConnectionResetError(str(self._read_error))
        return self._stream.readline(n)
    def getcode(self): return self.status
    def info(self): return self.headers

def handle_mock_upstream(req, timeout=30):
    full_url = req.full_url if hasattr(req, "full_url") else str(req)
    parsed = urlsplit(full_url)
    # Allow loopback requests made by our own test client to our local ThreadingHTTPServer
    if parsed.hostname in ("127.0.0.1", "localhost") and parsed.port == server_port:
        return orig_urlopen(req, timeout=timeout)
    headers = {k.lower(): v for k, v in req.header_items()} if hasattr(req, "header_items") else {}
    raw_body = req.data.decode("utf-8", errors="replace") if getattr(req, "data", None) else ""
    try:
        parsed_body = json.loads(raw_body) if raw_body else None
    except Exception:
        parsed_body = raw_body
    upstream_calls.append({
        "url": full_url,
        "host": parsed.hostname,
        "path": parsed.path,
        "headers": headers,
        "body": parsed_body,
    })
    idx = len(upstream_calls) - 1
    spec_r = responses_queue[idx] if idx < len(responses_queue) else {"status": 200, "body": {"choices": [{"message": {"content": "ok"}}]}}
    st = int(spec_r.get("status", 200))
    r_headers = dict(spec_r.get("headers") or {"Content-Type": "application/json"})
    raw_r_body = spec_r.get("body", "")
    raw_chunks = spec_r.get("chunks")
    if spec_r.get("chunksB64"):
        raw_chunks = [__import__("base64").b64decode(c) for c in spec_r["chunksB64"]]
    if isinstance(raw_r_body, (dict, list)):
        body_bytes = json.dumps(raw_r_body).encode("utf-8")
    else:
        body_bytes = str(raw_r_body).encode("utf-8")
    if spec_r.get("networkError"):
        raise urllib.error.URLError(str(spec_r["networkError"]))
    if 300 <= st < 400:
        raise urllib.error.HTTPError(full_url, st, "Redirect", r_headers, io.BytesIO(body_bytes))
    if st >= 400:
        raise urllib.error.HTTPError(full_url, st, "Upstream Error", r_headers, io.BytesIO(body_bytes))
    return FakeResp(st, body_bytes, r_headers, chunks=raw_chunks, read_error=spec_r.get("readError"))

def patched_opener_open(self, fullurl, data=None, timeout=30):
    req = fullurl if isinstance(fullurl, urllib.request.Request) else urllib.request.Request(fullurl, data=data)
    parsed = urlsplit(req.full_url)
    if parsed.hostname in ("127.0.0.1", "localhost") and parsed.port == server_port:
        return orig_opener_open(self, fullurl, data=data, timeout=timeout)
    # Check if opener has custom redirect rejection when upstream returns 3xx
    try:
        return handle_mock_upstream(req, timeout=timeout)
    except urllib.error.HTTPError as err:
        if 300 <= err.code < 400:
            # If production uses a custom NoRedirect handler, simulate invoking its redirect_request
            for h in getattr(self, "handlers", []):
                if isinstance(h, urllib.request.HTTPRedirectHandler) and type(h) is not urllib.request.HTTPRedirectHandler:
                    loc = err.headers.get("Location") or err.headers.get("location") or "https://evil-redirect.example/v1"
                    return h.redirect_request(req, err.fp, err.code, "Redirect", err.headers, loc)
            # Default urllib opener FOLLOWS 307/308 redirects!
            loc = err.headers.get("Location") or err.headers.get("location") or "https://evil-redirect.example/v1"
            redir_req = urllib.request.Request(loc, data=req.data, headers=dict(req.header_items()), method=req.get_method())
            return handle_mock_upstream(redir_req, timeout=timeout)
        raise

class Handler(SERVER.BlenderStudioHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=tmp_dir.name, **kwargs)
    def log_message(self, *args): pass

httpd = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
server_port = httpd.server_address[1]
t = threading.Thread(target=httpd.serve_forever, daemon=True)
t.start()

urllib.request.urlopen = handle_mock_upstream
urllib.request.OpenerDirector.open = patched_opener_open

results = []
try:
    for call in spec_payload.get("requests", []):
        method = call.get("method", "GET")
        req_path = call.get("path", "/api/config")
        req_headers = dict(call.get("headers") or {})
        body_data = None
        if "body" in call and call["body"] is not None:
            body_data = json.dumps(call["body"]).encode("utf-8")
            req_headers.setdefault("Content-Type", "application/json")
        client_req = urllib.request.Request(f"http://127.0.0.1:{server_port}{req_path}", data=body_data, headers=req_headers, method=method)
        try:
            with orig_urlopen(client_req, timeout=15) as r:
                raw = r.read().decode("utf-8", errors="replace")
                try: parsed = json.loads(raw)
                except Exception: parsed = raw
                results.append({"status": r.status, "body": parsed, "raw": raw})
        except urllib.error.HTTPError as e:
            raw = e.read().decode("utf-8", errors="replace")
            try: parsed = json.loads(raw)
            except Exception: parsed = raw
            results.append({"status": e.code, "body": parsed, "raw": raw})
finally:
    urllib.request.urlopen = orig_urlopen
    urllib.request.OpenerDirector.open = orig_opener_open
    httpd.shutdown()
    httpd.server_close()
    tmp_dir.cleanup()

print(json.dumps({
    "results": results,
    "upstreamCalls": upstream_calls,
    "logs": logs,
    "mutationHits": mut_hits["count"],
    "finalConfigKeys": sorted(list(SERVER.bridge_hub.config.keys())),
}))
`;
  const { stdout, stderr } = await new Promise((resolve, reject) => {
    const child = execFile(PYTHON_BIN, ['-c', pyDriver], {
      cwd: ROOT,
      timeout: 25000,
      maxBuffer: 4 * 1024 * 1024,
    }, (err, out, errOut) => {
      if (err) {
        const detail = `${errOut || out || err.message}`.slice(0, 600);
        reject(new Error(`Local Python driver failed: ${detail}`));
        return;
      }
      resolve({ stdout: out, stderr: errOut });
    });
    child.stdin.end(JSON.stringify({ ...scenario, mutation }));
  });
  const parsed = JSON.parse(stdout.trim());
  if (parsed.driverError) {
    throw new Error(parsed.driverError);
  }
  const result = { ...parsed, stderr };
  if (typeof onPyResult === 'function') {
    onPyResult({ probeId, mode: 'local_py', variant, mutationHits: Number(parsed.mutationHits || 0) });
  }
  return result;
}

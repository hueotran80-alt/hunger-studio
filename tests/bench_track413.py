"""Opt-in Copilot experiment. Use the Studio proxy on a disposable loopback port."""
import argparse
import functools
import json
from pathlib import Path
import secrets
import subprocess
import sys
import threading
import time

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
MODELS = {"openai": "gpt-4.1-mini", "gemini": "gemini-3.5-flash-lite"}


def main():
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("--provider", choices=list(MODELS), default="openai")
    cli.add_argument("--live", type=int, default=0, choices=range(11),
                     help="Allow at most N paid requests for this output directory (default 0)")
    cli.add_argument("--repeat", action="store_true", help="Keep the original and replication separate")
    cli.add_argument("--out", type=Path, default=ROOT / "bench_out/track413")
    cli.add_argument("--cases", default="chair,reference,table,ground,move")
    args = cli.parse_args()
    provider = args.provider
    model = MODELS[provider]
    if not (ROOT / 'dist/index.html').exists():
        cli.error("Run npm run build first")
    out = args.out.resolve()
    if ROOT / "bench_out" not in out.parents:
        cli.error("Use a run directory under bench_out/")
    out.mkdir(exist_ok=True, parents=True)
    ledger = out / "requests.jsonl"
    out = out / (provider if args.live else "dry")
    if args.repeat:
        out = out / "repeat"
    out.mkdir(exist_ok=True, parents=True)
    # No keys in argv, screenshots, report, or browser. No production server changes.
    import server
    server.MAX_MANAGED_KEY_ATTEMPTS = 1
    if args.live and not server.bridge_hub.get_provider_keys(provider):
        cli.error("No configured provider key")
    endpoint = server.AI_PROVIDER_CATALOG["providers"][provider]["endpoint"] + "/chat/completions"
    original = server._ai_urlopen
    original_stream = server._iter_redacted_sse_chunks
    session = secrets.token_hex(24)
    active = threading.local()
    lock = threading.Lock()

    def record(entry):
        with ledger.open('a', encoding='utf8') as log:
            print(json.dumps(entry), file=log, flush=True)

    def guard(req, timeout):
        body = json.loads(req.data)
        if (req.full_url != endpoint
                or body.get('model') != model or not body.get('stream')):
            raise ValueError("Unexpected endpoint or model")
        with lock:
            calls = [json.loads(x) for x in ledger.read_text().splitlines()] if ledger.exists() else []
            sent = [c for c in calls if c['event'] == 'dispatch']
            if len(sent) >= args.live:
                record(dict(event="budget_stop", case=active.case))
                raise TimeoutError("Experiment request budget exhausted")
            active.seq = len(sent) + 1
            record(dict(event='dispatch', provider=provider, case=active.case, seq=active.seq,
                        images=sum(p.get('type') == 'image_url' for m in body['messages']
                                   if isinstance(m['content'], list) for p in m['content'])))
        body['stream_options'] = {'include_usage': True}
        req.data = json.dumps(body).encode()
        active.start = time.perf_counter()
        try:
            return original(req, timeout)
        except Exception as e:
            record(dict(event='failure', seq=active.seq, status=getattr(e, 'code', None),
                        reason=type(e).__name__))
            raise

    def measured(resp, *a, **kw):
        finish, done = [], False
        first = None
        usage = {}
        model = None
        try:
            for chunk in original_stream(resp, *a, **kw):
                for line in chunk.splitlines():
                    if not line.startswith(b'data:'):
                        continue
                    if line[5:].strip() == b"[DONE]":
                        done = True
                        continue
                    try:
                        obj = json.loads(line[5:])
                    except ValueError:
                        continue
                    if not isinstance(obj, dict):
                        continue
                    model = obj.get('model') or model
                    if obj.get('usage'):
                        u = obj['usage']
                        usage = dict(input=u.get('prompt_tokens'), output=u.get('completion_tokens'),
                                     cached=(u.get('prompt_tokens_details') or {}).get('cached_tokens'))
                    finish.extend(c["finish_reason"] for c in obj.get("choices", []) if c.get("finish_reason"))
                    if first is None and any(c.get('delta', {}).get('content') for c in obj.get('choices', [])):
                        first = round(1000 * (time.perf_counter() - active.start))
                yield chunk
        finally:
            record(dict(event='response', seq=active.seq, model=model, firstTextMs=first, finish=finish, done=done,
                        durationMs=round(1000 * (time.perf_counter() - active.start)), usage=usage))

    class Handler(server.BlenderStudioHTTPRequestHandler):
        def do_GET(self):
            path = self.path.split('?')[0]
            if path == '/api/config':
                return self._send_json(200, dict(provider=provider, openAiModel=MODELS["openai"], geminiModel=MODELS["gemini"],
                    capabilities={provider: True}))
            if path.startswith('/api/'):
                return self._send_json(404, {})
            return super().do_GET()

        def do_POST(self):
            case = self.headers.get('X-Experiment-Case', '')
            if (not args.live or self.path != '/api/ai/chat' or not case
                    or case not in args.cases.split(',') or self.headers.get('Origin') != origin
                    or self.headers.get('X-Experiment') != session or 'X-AI-Provider-Key' in self.headers):
                # Declined POSTs still have unread body bytes on this HTTP/1.1 connection.
                self.close_connection = True
                return self._send_json(403, {}, extra_headers={'Connection':'close'})
            if ledger.exists() and sum(json.loads(line)['event'] == 'dispatch'
                                       for line in ledger.read_text().splitlines()) >= args.live:
                self.close_connection = True
                record(dict(event="budget_stop", case=case))
                return self._send_json(409, {"error": {"code": "BENCH_LIMIT", "message": "Experiment limit"}})
            active.case = case
            return super().do_POST()

        def log_message(self, *args):
            pass

    server._ai_urlopen = guard
    server._iter_redacted_sse_chunks = measured
    with server.StudioHTTPServer(('127.0.0.1', 0), functools.partial(Handler, directory=str(ROOT / 'dist'))) as http:
        origin = 'http://127.0.0.1:' + str(http.server_port)
        threading.Thread(target=http.serve_forever, daemon=True).start()
        try:
            run = subprocess.run(['node', 'tests/track4/bench413_browser.mjs'], cwd=ROOT,
                                 input=json.dumps(dict(origin=origin, cases=args.cases.split(','),
                                                       out=str(out), ledger=str(ledger), provider=provider, model=model,
                                                       session=session, limit=args.live)), text=True)
        finally:
            http.shutdown()
        return run.returncode


if __name__ == '__main__':
    sys.exit(main())

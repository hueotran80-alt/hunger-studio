#!/usr/bin/env python3
"""
Track 4.8A Local Python Parity Tests for POST /api/ai/realtime/session.
Covers BYOK enforcement, allowlist validation, zero managed fallback, redirect/timeout/malformed
upstream errors, echoed long-lived secret rejection, redaction, Cache-Control: no-store, and 405.
"""

import io
import json
import os
import sys
import threading
import unittest
import urllib.error
import urllib.request
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

import server as SERVER  # noqa: E402


class _FakeResp:
    def __init__(self, body_bytes, status=200):
        self._body = body_bytes
        self.status = status

    def read(self):
        return self._body

    def __enter__(self):
        return self

    def __exit__(self, *args):
        return False


class TestRealtimeVoiceProxy(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.prev_token = SERVER.STUDIO_TOKEN
        SERVER.STUDIO_TOKEN = ""
        cls.httpd = SERVER.StudioHTTPServer(
            ("127.0.0.1", 0),
            lambda *args, **kwargs: SERVER.BlenderStudioHTTPRequestHandler(*args, directory=str(ROOT), **kwargs),
        )
        cls.port = cls.httpd.server_address[1]
        cls.thread = threading.Thread(target=cls.httpd.serve_forever, daemon=True)
        cls.thread.start()

    @classmethod
    def tearDownClass(cls):
        cls.httpd.shutdown()
        cls.httpd.server_close()
        SERVER.STUDIO_TOKEN = cls.prev_token

    def setUp(self):
        SERVER._RATE_LIMITER.reset()

    def _req(self, method, path, body=None, headers=None):
        hdrs = dict(headers or {})
        data = None
        if body is not None:
            data = json.dumps(body).encode("utf-8")
            hdrs.setdefault("Content-Type", "application/json")
        req = urllib.request.Request(f"http://127.0.0.1:{self.port}{path}", data=data, headers=hdrs, method=method)
        try:
            with urllib.request.urlopen(req, timeout=5) as resp:
                raw = resp.read().decode("utf-8", errors="replace")
                return resp.status, {k.lower(): v for k, v in resp.headers.items()}, raw
        except urllib.error.HTTPError as err:
            raw = err.read().decode("utf-8", errors="replace")
            return err.code, {k.lower(): v for k, v in err.headers.items()}, raw

    def test_get_method_rejected_405_no_store(self):
        st, hdrs, raw = self._req("GET", "/api/ai/realtime/session")
        self.assertEqual(st, 405)
        self.assertEqual(hdrs.get("cache-control"), "no-store")
        self.assertEqual(hdrs.get("allow"), "POST")
        data = json.loads(raw)
        self.assertEqual(data["error"]["code"], "E_METHOD_NOT_ALLOWED")

    def test_public_config_exposes_realtime_without_keys(self):
        prev = list(SERVER.bridge_hub.config.get("geminiKeys") or [])
        try:
            SERVER.bridge_hub.config["geminiKeys"] = ["AIzaTestManagedSecret123456"]
            cfg = SERVER.public_config()
            rt = cfg["providers"]["gemini"]["realtime"]
            self.assertTrue(rt["supported"])
            self.assertEqual(rt["defaultModel"], "gemini-4-live")
            ids = [m["id"] for m in rt["models"]]
            self.assertIn("gemini-4-live", ids)
            self.assertIn("gemini-3.8-live", ids)
            self.assertNotIn("AIzaTestManagedSecret123456", json.dumps(cfg))
        finally:
            SERVER.bridge_hub.config["geminiKeys"] = prev

    def test_valid_byok_mints_ephemeral_token_and_never_leaks_key(self):
        byok = "AIzaSyByokLongLivedSecretKey_998877"
        captured = {}

        def fake_open(req, timeout=15):
            captured["url"] = req.full_url
            captured["headers"] = {k.lower(): v for k, v in req.header_items()}
            captured["body"] = json.loads(req.data.decode("utf-8"))
            return _FakeResp(json.dumps({
                "name": "auth_tokens/ephem_tok_001",
                "expireTime": "2026-12-21T20:00:00Z",
                "newSessionExpireTime": "2026-12-21T19:46:00Z",
            }).encode("utf-8"))

        with patch.object(SERVER, "_ai_urlopen", side_effect=fake_open):
            st, hdrs, raw = self._req(
                "POST",
                "/api/ai/realtime/session",
                {"provider": "gemini", "authMode": "byok", "model": "gemini-4-live", "lang": "vi-VN", "voice": "Kore"},
                {"X-AI-Provider-Key": byok},
            )
        self.assertEqual(st, 200)
        self.assertEqual(hdrs.get("cache-control"), "no-store")
        self.assertEqual(hdrs.get("pragma"), "no-cache")
        self.assertNotIn(byok, raw)
        data = json.loads(raw)
        self.assertTrue(data["success"])
        self.assertEqual(data["ephemeralToken"], "auth_tokens/ephem_tok_001")
        self.assertEqual(data["billedCredits"], 0)
        self.assertEqual(data["uses"], 1)
        self.assertEqual(data["audioInputRateHz"], 16000)
        self.assertEqual(data["audioOutputRateHz"], 24000)
        self.assertTrue(captured["url"].startswith("https://generativelanguage.googleapis.com/v1beta/auth_tokens"))
        self.assertEqual(captured["headers"]["x-goog-api-key"], byok)
        self.assertEqual(captured["body"]["uses"], 1)
        self.assertEqual(captured["body"]["fieldMask"], "model,generationConfig.responseModalities")
        self.assertEqual(captured["body"]["bidiGenerateContentSetup"]["model"], "models/gemini-4-live")

    def test_validation_rejects_managed_missing_key_wrong_provider_model_and_override(self):
        prev = list(SERVER.bridge_hub.config.get("geminiKeys") or [])
        try:
            SERVER.bridge_hub.config["geminiKeys"] = ["AIzaManagedShouldNotBeUsed12345"]
            cases = [
                ({"provider": "gemini", "authMode": "managed"}, {}, "E_BYOK_REQUIRED"),
                ({"provider": "gemini", "authMode": "byok"}, {}, "E_BYOK_KEY_MISSING"),
                ({"provider": "gemini", "authMode": "byok"}, {"X-AI-Provider-Key": "   "}, "E_BYOK_KEY_MISSING"),
                ({"provider": "gemini", "authMode": "byok"}, {"X-AI-Provider-Key": "abc"}, "E_INVALID_BYOK_KEY"),
                ({"provider": "openai", "authMode": "byok"}, {"X-AI-Provider-Key": "sk-1234567890"}, "E_PROVIDER_UNSUPPORTED"),
                ({"provider": "anthropic", "authMode": "byok"}, {"X-AI-Provider-Key": "sk-ant-1234567"}, "E_PROVIDER_UNSUPPORTED"),
                ({"provider": "custom", "authMode": "byok"}, {"X-AI-Provider-Key": "sk-1234567890"}, "E_BYOK_FORBIDDEN"),
                ({"provider": "bogus", "authMode": "byok"}, {"X-AI-Provider-Key": "AIzaValid123456"}, "E_INVALID_PROVIDER"),
                ({"provider": "gemini", "authMode": "byok", "model": "gemini-99-live"}, {"X-AI-Provider-Key": "AIzaValid123456"}, "E_INVALID_MODEL"),
                ({"provider": "gemini", "authMode": "byok", "endpoint": "https://evil.example"}, {"X-AI-Provider-Key": "AIzaValid123456"}, "E_ENDPOINT_OVERRIDE_FORBIDDEN"),
                ({"provider": "gemini", "authMode": "byok", "wsBaseUrl": "wss://evil.example"}, {"X-AI-Provider-Key": "AIzaValid123456"}, "E_ENDPOINT_OVERRIDE_FORBIDDEN"),
                ({"provider": "gemini", "authMode": "byok", "lang": "fr-FR"}, {"X-AI-Provider-Key": "AIzaValid123456"}, "E_INVALID_ARG"),
                ({"provider": "gemini", "authMode": "byok", "voice": "UnknownVoice"}, {"X-AI-Provider-Key": "AIzaValid123456"}, "E_INVALID_ARG"),
            ]
            for body, hdrs, expected_code in cases:
                st, rh, raw = self._req("POST", "/api/ai/realtime/session", body, hdrs)
                self.assertEqual(st, 400, f"case {body} expected 400 got {st}: {raw}")
                self.assertEqual(rh.get("cache-control"), "no-store")
                self.assertEqual(json.loads(raw)["error"]["code"], expected_code, f"case {body}: {raw}")
        finally:
            SERVER.bridge_hub.config["geminiKeys"] = prev

    def test_upstream_errors_redirect_timeout_malformed_and_echoed_secret(self):
        byok = "AIzaSyEchoCheckSecret_554433"

        # 1. Redirect blocked -> 502 E_UPSTREAM_REDIRECT
        def redir(req, timeout=15):
            raise urllib.error.HTTPError(req.full_url, 302, "Found", {}, io.BytesIO(b""))

        with patch.object(SERVER, "_ai_urlopen", side_effect=redir):
            st, rh, raw = self._req("POST", "/api/ai/realtime/session", {"provider": "gemini"}, {"X-AI-Provider-Key": byok})
        self.assertEqual(st, 502)
        self.assertEqual(rh.get("cache-control"), "no-store")
        self.assertEqual(json.loads(raw)["error"]["code"], "E_UPSTREAM_REDIRECT")

        # 2. Timeout -> 504 E_TIMEOUT
        with patch.object(SERVER, "_ai_urlopen", side_effect=TimeoutError("timed out")):
            st, _, raw = self._req("POST", "/api/ai/realtime/session", {"provider": "gemini"}, {"X-AI-Provider-Key": byok})
        self.assertEqual(st, 504)
        self.assertEqual(json.loads(raw)["error"]["code"], "E_TIMEOUT")

        # 3. Malformed JSON -> 502 E_INVALID_UPSTREAM_RESPONSE
        with patch.object(SERVER, "_ai_urlopen", return_value=_FakeResp(b"not-json")):
            st, _, raw = self._req("POST", "/api/ai/realtime/session", {"provider": "gemini"}, {"X-AI-Provider-Key": byok})
        self.assertEqual(st, 502)
        self.assertEqual(json.loads(raw)["error"]["code"], "E_INVALID_UPSTREAM_RESPONSE")

        with patch.object(SERVER, "_ai_urlopen", return_value=_FakeResp(b'{"name":"not-an-ephemeral-token"}')):
            st, _, raw = self._req("POST", "/api/ai/realtime/session", {"provider": "gemini"}, {"X-AI-Provider-Key": byok})
        self.assertEqual(st, 502)
        self.assertEqual(json.loads(raw)["error"]["code"], "E_INVALID_UPSTREAM_RESPONSE")

        # 4. Upstream echoes long-lived BYOK key -> rejected 502 E_INVALID_UPSTREAM_RESPONSE
        with patch.object(SERVER, "_ai_urlopen", return_value=_FakeResp(json.dumps({"name": byok}).encode("utf-8"))):
            st, _, raw = self._req("POST", "/api/ai/realtime/session", {"provider": "gemini"}, {"X-AI-Provider-Key": byok})
        self.assertEqual(st, 502)
        self.assertNotIn(byok, raw)
        self.assertEqual(json.loads(raw)["error"]["code"], "E_INVALID_UPSTREAM_RESPONSE")

        # 5. Upstream 401/403/429/503 never leak BYOK key
        for code in (401, 403, 429, 503):
            def http_err(req, timeout=15, c=code):
                payload = json.dumps({"error": {"code": "invalid_api_key" if c == 401 else "rate_limit_exceeded", "message": f"bad key {byok}"}}).encode("utf-8")
                raise urllib.error.HTTPError(req.full_url, c, "Err", {}, io.BytesIO(payload))

            with patch.object(SERVER, "_ai_urlopen", side_effect=http_err):
                st, _, raw = self._req("POST", "/api/ai/realtime/session", {"provider": "gemini"}, {"X-AI-Provider-Key": byok})
            self.assertNotIn(byok, raw)
            self.assertIn(st, (401, 403, 429, 502, 503))

    def test_rate_limit_enforced_429(self):
        prev_limit = os.environ.get("STUDIO_RL_AI_REALTIME_PER_MIN")
        os.environ["STUDIO_RL_AI_REALTIME_PER_MIN"] = "2"
        try:
            for _ in range(2):
                st, _, _ = self._req("POST", "/api/ai/realtime/session", {"provider": "gemini", "authMode": "managed"})
                self.assertEqual(st, 400)
            st, hdrs, raw = self._req("POST", "/api/ai/realtime/session", {"provider": "gemini", "authMode": "managed"})
            self.assertEqual(st, 429)
            self.assertIn("retry-after", hdrs)
            self.assertIn("retryAfter", json.loads(raw))
        finally:
            if prev_limit is None:
                os.environ.pop("STUDIO_RL_AI_REALTIME_PER_MIN", None)
            else:
                os.environ["STUDIO_RL_AI_REALTIME_PER_MIN"] = prev_limit


if __name__ == "__main__":
    unittest.main()

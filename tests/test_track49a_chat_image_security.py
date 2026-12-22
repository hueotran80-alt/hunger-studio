#!/usr/bin/env python3
"""
Track 4.9A — Python Local Backend Image Security & Parity Suite (`POST /api/ai/chat`).
Order-independent under `python -m unittest discover -s tests -p 'test_*.py'`.
Tests real server.py HTTP handler over loopback while intercepting outbound upstream calls:
  - Accepts genuine decodable PNG / JPEG / WebP / GIF data URLs across all 4 providers.
  - Rejects remote http(s)://, SVG, blob:, file:, fake MIME signature mismatch,
    malformed base64, malformed image_url parts (wrong/missing type on ALL 4 providers
    including Anthropic), >6 images, >1.5 MiB image, >2 MiB body, non-vision model,
    and custom BYOK with 0 upstream calls.
"""

from __future__ import annotations

import base64
import http.client
import http.server
import io
import json
import sys
import threading
import unittest
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

import server  # noqa: E402

# Genuine Pillow-encoded 2x2 decodable images (verified via Chromium Image.decode())
VALID_PNG_URL = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEklEQVR4nGP8nyLHwMDAxAAGABMXAYXk0UpBAAAAAElFTkSuQmCC"
VALID_JPEG_URL = (
    "data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/"
    "2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAACAAIDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/"
    "8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/"
    "8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/"
    "9oADAMBAAIRAxEAPwC1RRRXxJ+lH//Z"
)
VALID_WEBP_URL = "data:image/webp;base64,UklGRjwAAABXRUJQVlA4IDAAAAAwAgCdASoCAAIAAUAmJaACdLoB+AH4AAYeAAD+yL//16IPEG/Qu/+8Z50FzfzgAAA="
VALID_GIF_URL = "data:image/gif;base64,R0lGODdhAgACAIEAAP9kHgAAAAAAAAAAACwAAAAAAgACAAAIBgABCAQQEAA7"

VALID_PNG_BYTES = base64.b64decode(VALID_PNG_URL.split(",", 1)[1])


def _to_data_url(mime: str, raw: bytes) -> str:
    return f"data:{mime};base64,{base64.b64encode(raw).decode('ascii')}"


FAKE_PNG_AS_JPEG = _to_data_url("image/jpeg", VALID_PNG_BYTES)
FAKE_HTML_AS_PNG = _to_data_url("image/png", b"<html><script>alert(1)</script></html>")
SVG_DATA_URL = _to_data_url("image/svg+xml", b'<svg xmlns="http://www.w3.org/2000/svg"></svg>')


class _FakeUpstreamResp:
    def __init__(self, payload: dict):
        self.status = 200
        self.code = 200
        self._buf = io.BytesIO(json.dumps(payload).encode("utf-8"))
        self.headers = {"Content-Type": "application/json"}

    def read(self, n: int = -1) -> bytes:
        return self._buf.read(n)

    def __enter__(self):
        return self

    def __exit__(self, *args):
        return False


class Track49aPythonImageSecurityTest(unittest.TestCase):
    upstream_calls: list[dict] = []

    @classmethod
    def setUpClass(cls):
        cls.upstream_calls = []
        cls.orig_opener_open = urllib.request.OpenerDirector.open
        cls.saved_cfg = dict(server.bridge_hub.config)

        # Configure ALL 4 providers directly on runtime config (order-independent under unittest discover!)
        server.bridge_hub.config.update({
            "geminiApiKeys": "sk-gemini-test-key-49a",
            "geminiKey": "sk-gemini-test-key-49a",
            "openAiApiKeys": "sk-openai-test-key-49a",
            "openAiKey": "sk-openai-test-key-49a",
            "anthropicApiKeys": "sk-ant-test-key-49a",
            "anthropicKey": "sk-ant-test-key-49a",
            "customEndpoint": "https://custom.example/v1/chat/completions",
            "customBoundEndpoint": "https://custom.example/v1/chat/completions",
            "customApiKeys": "sk-custom-test-key-49a",
            "customAllowedModels": "custom-vision-v1",
            "customVisionModels": "custom-vision-v1",
            "customModel": "custom-vision-v1",
        })

        def fake_open(self_opener, fullurl, data=None, timeout=None):
            url = fullurl.full_url if isinstance(fullurl, urllib.request.Request) else str(fullurl)
            if url.startswith("http://127.0.0.1:") or url.startswith("http://localhost:"):
                return cls.orig_opener_open(self_opener, fullurl, data=data, timeout=timeout)
            raw_body = fullurl.data if isinstance(fullurl, urllib.request.Request) else data
            cls.upstream_calls.append({"url": url, "size": len(raw_body or b"")})
            if "anthropic" in url:
                payload = {
                    "id": "msg_mock",
                    "type": "message",
                    "role": "assistant",
                    "model": "claude-sonnet-4-6",
                    "stop_reason": "end_turn",
                    "content": [{"type": "text", "text": "Anthropic OK"}],
                }
            else:
                payload = {
                    "id": "chatcmpl_mock",
                    "model": "mock-model",
                    "choices": [{"index": 0, "message": {"role": "assistant", "content": "Upstream OK"}, "finish_reason": "stop"}],
                }
            return _FakeUpstreamResp(payload)

        urllib.request.OpenerDirector.open = fake_open
        cls.studio = http.server.ThreadingHTTPServer(("127.0.0.1", 0), server.BlenderStudioHTTPRequestHandler)
        cls.studio_port = cls.studio.server_address[1]
        cls.studio_thread = threading.Thread(target=cls.studio.serve_forever, daemon=True)
        cls.studio_thread.start()

    @classmethod
    def tearDownClass(cls):
        cls.studio.shutdown()
        cls.studio.server_close()
        urllib.request.OpenerDirector.open = cls.orig_opener_open
        server.bridge_hub.config.clear()
        server.bridge_hub.config.update(cls.saved_cfg)

    def setUp(self):
        self.__class__.upstream_calls.clear()
        self._reset_rate_limit()

    def _reset_rate_limit(self):
        rl = getattr(server, "_RATE_LIMITER", None)
        if rl is not None:
            for attr in ("_buckets", "_hits", "_events", "buckets"):
                d = getattr(rl, attr, None)
                if isinstance(d, dict):
                    d.clear()

    def _post_chat(self, payload: dict, extra_headers: dict | None = None) -> tuple[int, dict]:
        self._reset_rate_limit()
        raw = json.dumps(payload).encode("utf-8")
        headers = {"Content-Type": "application/json", "Content-Length": str(len(raw))}
        if extra_headers:
            headers.update(extra_headers)
        conn = http.client.HTTPConnection("127.0.0.1", self.studio_port, timeout=5)
        try:
            try:
                conn.request("POST", "/api/ai/chat", body=raw, headers=headers)
            except (BrokenPipeError, ConnectionResetError):
                pass
            resp = conn.getresponse()
            text = resp.read().decode("utf-8", errors="replace")
            try:
                body = json.loads(text)
            except Exception:
                body = {"raw": text}
            return resp.status, body
        finally:
            conn.close()

    def _image_payload(self, provider: str, url: str, model: str | None = None) -> dict:
        default_models = {
            "gemini": "gemini-3.5-flash-lite",
            "openai": "gpt-4o-mini",
            "anthropic": "claude-sonnet-4-6",
            "custom": "custom-vision-v1",
        }
        return {
            "provider": provider,
            "model": model or default_models[provider],
            "messages": [
                {
                    "role": "user",
                    "content": [
                        {"type": "image_url", "image_url": {"url": url, "detail": "high"}},
                        {"type": "text", "text": "Inspect this image"},
                    ],
                }
            ],
        }

    def test_01_valid_formats_accepted_all_providers(self):
        for provider in ("gemini", "openai", "anthropic", "custom"):
            for url in (VALID_PNG_URL, VALID_JPEG_URL, VALID_WEBP_URL, VALID_GIF_URL):
                before = len(self.upstream_calls)
                status, body = self._post_chat(self._image_payload(provider, url))
                self.assertEqual(status, 200, f"provider={provider} valid image rejected: {body}")
                self.assertEqual(len(self.upstream_calls), before + 1)

    def test_02_reject_remote_svg_blob_file_fake_mime_bad_b64_and_bad_part_type_all_providers(self):
        bad_urls = [
            ("https_remote", "https://evil.example/image.png"),
            ("http_remote", "http://127.0.0.1/image.png"),
            ("svg_data", SVG_DATA_URL),
            ("blob_url", "blob:http://127.0.0.1:8000/1234-5678"),
            ("file_url", "file:///etc/passwd"),
            ("fake_png_as_jpeg", FAKE_PNG_AS_JPEG),
            ("fake_html_as_png", FAKE_HTML_AS_PNG),
            ("bad_base64", "data:image/png;base64,not!!valid**base64"),
            ("truncated_base64", "data:image/png;base64,VQA"),
        ]
        models = {
            "gemini": "gemini-3.5-flash-lite",
            "openai": "gpt-4o-mini",
            "anthropic": "claude-sonnet-4-6",
            "custom": "custom-vision-v1",
        }
        for provider in ("gemini", "openai", "anthropic", "custom"):
            for label, url in bad_urls:
                before = len(self.upstream_calls)
                status, body = self._post_chat(self._image_payload(provider, url))
                self.assertEqual(status, 400, f"{provider}/{label} expected 400, got {status}: {body}")
                self.assertEqual(len(self.upstream_calls), before, f"{provider}/{label} leaked upstream fetch!")

            # F07 parity: malformed image_url part with missing or wrong type MUST be 400 on ALL 4 providers incl. Anthropic
            for bad_part in (
                {"type": "wrong", "image_url": {"url": VALID_PNG_URL}},
                {"image_url": {"url": VALID_PNG_URL}},
            ):
                before = len(self.upstream_calls)
                status, body = self._post_chat({
                    "provider": provider,
                    "model": models[provider],
                    "messages": [{"role": "user", "content": [bad_part, {"type": "text", "text": "check"}]}],
                })
                self.assertEqual(status, 400, f"{provider} malformed part {bad_part.get('type')} expected 400, got {status}: {body}")
                self.assertEqual(len(self.upstream_calls), before)

    def test_03_reject_more_than_6_images_all_providers(self):
        parts = [{"type": "image_url", "image_url": {"url": VALID_PNG_URL}} for _ in range(7)]
        parts.append({"type": "text", "text": "Seven images"})
        for provider in ("gemini", "openai", "anthropic", "custom"):
            model = {
                "gemini": "gemini-3.5-flash-lite",
                "openai": "gpt-4o-mini",
                "anthropic": "claude-sonnet-4-6",
                "custom": "custom-vision-v1",
            }[provider]
            before = len(self.upstream_calls)
            status, body = self._post_chat({
                "provider": provider,
                "model": model,
                "messages": [{"role": "user", "content": parts}],
            })
            self.assertEqual(status, 400, f"{provider} 7 images expected 400, got {status}: {body}")
            self.assertEqual(len(self.upstream_calls), before)

    def test_04_reject_oversized_single_image_and_2mib_body(self):
        big_png = VALID_PNG_BYTES + (b"\x00" * 1_505_000)
        status, body = self._post_chat(self._image_payload("gemini", _to_data_url("image/png", big_png)))
        self.assertEqual(status, 413)
        self.assertIn("maximum allowed byte size", str(body.get("error", "")).lower())
        self.assertEqual(len(self.upstream_calls), 0)

        huge_prompt = "Dựng mô hình 3D chi tiết " * 90_000
        payload = self._image_payload("gemini", VALID_PNG_URL)
        payload["messages"][0]["content"][1]["text"] = huge_prompt
        status2, _body2 = self._post_chat(payload)
        self.assertEqual(status2, 413)
        self.assertEqual(len(self.upstream_calls), 0)

    def test_05_non_vision_model_and_custom_byok_rejected_with_zero_upstream(self):
        status, body = self._post_chat(self._image_payload("gemini", VALID_PNG_URL, model="gemma-4-31b-it"))
        self.assertEqual(status, 400, f"non-vision gemma expected 400, got {status}: {body}")
        self.assertEqual(len(self.upstream_calls), 0)

        status2, body2 = self._post_chat(
            self._image_payload("custom", VALID_PNG_URL),
            extra_headers={"X-AI-Provider-Key": "sk-custom-byok-forbidden"},
        )
        self.assertEqual(status2, 400, f"custom BYOK expected 400, got {status2}: {body2}")
        self.assertEqual(len(self.upstream_calls), 0)


if __name__ == "__main__":
    unittest.main(verbosity=2)

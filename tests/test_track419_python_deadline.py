"""Track 4.1.9A RED Regressions — Python Deadline Owner, WS Cancel Delivery & Error Normalization [P0].

Tests real server.StudioBridgeHub, real asyncio loop thread, and HTTP route handler deadline logic.
"""
import asyncio
import json
import sys
import threading
import time
import unittest
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

import server  # noqa: E402


class CaptureWebSocket:
    def __init__(self):
        self.sent = []

    async def send(self, payload):
        self.sent.append(json.loads(payload))


class Track419PythonDeadlineTests(unittest.TestCase):
    def _with_hub(self):
        hub = server.StudioBridgeHub()
        loop = asyncio.new_event_loop()
        ready = threading.Event()

        def run_loop():
            asyncio.set_event_loop(loop)
            hub.loop = loop
            ready.set()
            loop.run_forever()

        t = threading.Thread(target=run_loop, daemon=True)
        t.start()
        ready.wait(timeout=2.0)

        def cleanup():
            loop.call_soon_threadsafe(loop.stop)
            t.join(timeout=2.0)
            loop.close()

        return hub, loop, cleanup

    def test_export_cancellation_is_scoped_and_releases_all_owners(self):
        async def check():
            hub = server.StudioBridgeHub()
            ws = CaptureWebSocket()
            hub.register_client(ws)
            hub.loop = asyncio.get_running_loop()
            action = {"action": "export", "requestId": "a", "_export_session": "alpha"}
            first = asyncio.create_task(hub._dispatch_to_browser(action, timeout=2))
            second = asyncio.create_task(hub._dispatch_to_browser({"action": "export", "requestId": "b"}, timeout=2))
            while len(ws.sent) < 2:
                await asyncio.sleep(0)
            self.assertNotIn("_export_session", ws.sent[0])
            self.assertFalse(await hub.cancel_export("beta", "a"))
            self.assertTrue(await hub.cancel_export("alpha", "a"))
            self.assertFalse(await hub.cancel_export("alpha", "a"))
            self.assertEqual((await first)["error"]["code"], "E_CANCELLED")
            self.assertEqual([(m["action"], m["requestId"]) for m in ws.sent],
                             [("export", "a"), ("export", "b"), ("cancel", "a")])
            hub.pending_futures[ws.sent[1]["id"]].set_result({"success": True})
            self.assertTrue((await second)["success"])
            self.assertFalse(hub.pending_exports or hub.pending_futures or hub.pending_ws or hub.active_request_ids)

        async def bounded():
            await asyncio.wait_for(check(), timeout=4)
        asyncio.run(bounded())

    def test_timeout_cancel_delivery_10_requests_and_unified_error(self):
        hub, _loop, cleanup = self._with_hub()
        ws = CaptureWebSocket()
        hub.register_client(ws)
        try:
            for i in range(10):
                res = hub.send_and_wait(
                    {"action": "agent", "method": "scene.tree", "args": [], "requestId": f"req_{i}"},
                    timeout=0.03,
                )
                self.assertEqual(res.get("ok"), False, f"Attempt {i} missing ok:False: {res}")
                self.assertEqual(res.get("success"), False, f"Attempt {i} missing success:False: {res}")
                self.assertIsInstance(res.get("error"), dict, f"Attempt {i} must return structured error: {res}")
                self.assertEqual(res["error"].get("code"), "E_TIMEOUT", f"Attempt {i} wrong code: {res}")

            time.sleep(0.05)
            dispatches = [m for m in ws.sent if m.get("action") == "agent"]
            cancels = [m for m in ws.sent if m.get("action") == "cancel"]
            self.assertEqual(len(dispatches), 10)
            self.assertEqual(
                len(cancels),
                10,
                f"Expected 10/10 cancel WS packets on timeout, got {len(cancels)}/{len(dispatches)}",
            )
            self.assertEqual(hub.pending_futures, {})
            self.assertEqual(getattr(hub, "pending_ws", {}), {})
            self.assertEqual(getattr(hub, "active_request_ids", set()), set())
        finally:
            cleanup()

    def test_concurrent_timeouts_deliver_all_cancels_and_disconnect_fails_fast(self):
        hub, loop, cleanup = self._with_hub()
        ws = CaptureWebSocket()
        hub.register_client(ws)
        try:
            results = []
            threads = []
            for i in range(4):
                th = threading.Thread(
                    target=lambda idx=i: results.append(
                        hub.send_and_wait(
                            {"action": "agent", "method": "scene.tree", "args": [], "requestId": f"conc_{idx}"},
                            timeout=0.04,
                        )
                    )
                )
                threads.append(th)
                th.start()
            for th in threads:
                th.join(timeout=3.0)

            time.sleep(0.05)
            cancels = [m for m in ws.sent if m.get("action") == "cancel"]
            self.assertEqual(len(results), 4)
            for res in results:
                self.assertEqual(res.get("ok"), False)
                self.assertEqual((res.get("error") or {}).get("code"), "E_TIMEOUT")
            self.assertEqual(len(cancels), 4, f"Concurrent timeouts dropped cancel frames: {len(cancels)}/4")

            # Disconnect mid-flight must return structured E_DISCONNECTED immediately
            t0 = time.monotonic()
            inflight = []
            th = threading.Thread(
                target=lambda: inflight.append(
                    hub.send_and_wait(
                        {"action": "agent", "method": "test.hold", "args": [], "requestId": "disc_1"},
                        timeout=10.0,
                    )
                )
            )
            th.start()
            time.sleep(0.05)
            hub.unregister_client(ws)
            th.join(timeout=2.0)
            self.assertLess(time.monotonic() - t0, 1.5, "Disconnect did not resolve pending future immediately")
            self.assertEqual(len(inflight), 1)
            self.assertEqual(inflight[0].get("ok"), False)
            self.assertEqual((inflight[0].get("error") or {}).get("code"), "E_DISCONNECTED")

            # Direct asyncio task cancel must still flush cancel WS packet & clean up state
            ws2 = CaptureWebSocket()
            hub.register_client(ws2)

            async def run_and_cancel():
                task = asyncio.create_task(
                    hub._dispatch_to_browser(
                        {"action": "agent", "method": "test.hold", "args": [], "requestId": "cancel_task_1"},
                        timeout=5.0,
                    )
                )
                await asyncio.sleep(0.02)
                task.cancel()
                try:
                    await task
                except asyncio.CancelledError:
                    pass

            asyncio.run_coroutine_threadsafe(run_and_cancel(), loop).result(timeout=2.0)
            cancels2 = [m for m in ws2.sent if m.get("action") == "cancel"]
            self.assertEqual(len(cancels2), 1, "Cancelled task must still deliver cancel frame to browser")
            self.assertEqual(hub.pending_futures, {})
            self.assertEqual(getattr(hub, "active_request_ids", set()), set())
        finally:
            cleanup()

    def test_legacy_routes_forward_request_id_and_clamped_timeout_while_proxy_stays_20s(self):
        captured = []

        def fake_send_and_wait(payload, timeout=30.0, **_kw):
            captured.append((dict(payload), float(timeout)))
            return {"ok": True, "success": True}

        handler = object.__new__(server.BlenderStudioHTTPRequestHandler)
        handler.headers = {"Content-Type": "application/json", "Host": "127.0.0.1:8080"}
        sent = []
        handler._api_guard = lambda *a, **kw: None
        handler._send_json = lambda st, data, **kw: sent.append((st, data))

        with patch.object(server.bridge_hub, "send_and_wait", side_effect=fake_send_and_wait):
            handler.path = "/api/execute"
            handler._read_json_body = lambda *_a, **_kw: {"code": "box()", "timeout": 900, "requestId": "exec_req_1"}
            handler._do_post()

            handler.path = "/api/clear"
            handler._read_json_body = lambda *_a, **_kw: {"confirm": True, "timeoutMs": 95000, "requestId": "clr_req_1"}
            handler._do_post()

            handler.path = "/api/export"
            handler._read_json_body = lambda *_a, **_kw: {"format": "glb", "timeoutMs": 90000, "requestId": "exp_req_1"}
            handler._do_post()

        self.assertEqual(len(captured), 3)
        self.assertEqual(captured[0][0].get("requestId"), "exec_req_1")
        self.assertLessEqual(captured[0][1], 120.0)
        self.assertEqual(captured[1][0].get("requestId"), "clr_req_1")
        self.assertAlmostEqual(captured[1][1], 95.0, delta=0.5)
        self.assertEqual(captured[2][0].get("requestId"), "exp_req_1")
        self.assertAlmostEqual(captured[2][1], 90.0, delta=0.5)
        self.assertEqual(server.AGENT_TIMEOUT, 20.0)


if __name__ == "__main__":
    unittest.main()

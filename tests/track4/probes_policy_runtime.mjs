/**
 * Track 4.1.0 RED probes: Deadlines, Cancellation, Policy/Permissions & Late Mutation.
 */
import assert from 'node:assert/strict';
import * as THREE from 'three';

import { CommandRegistry } from '../../js/core/command-registry.js';
import { StudioBridge } from '../../js/core/studio-bridge.js';
import { TxManager, LogBuffer, EventBus } from '../../js/agent/agent-core.js';
import { defineProbe } from './probe_runner.mjs';
import { withDomStubs, makeSceneFixture, runPythonJson, invokeBridgeDoCommand } from './test_helpers.mjs';

export const POLICY_RUNTIME_PROBES = [
  defineProbe({
    id: 'RED-07a',
    phase: '4.1',
    expectRed: false,
    expectedFailureMatch: /timeout|remainingMs|undefined|60000|90000/,
    async run() {
      const { msg } = await invokeBridgeDoCommand({
        action: 'agent',
        method: 'render.pathtrace',
        args: [],
        timeoutMs: 95000,
      });
      const sentMs = msg.remainingMs ?? msg.timeoutMs;
      assert.equal(typeof sentMs, 'number', `bridge-do.js stripped timeoutMs/remainingMs: got ${sentMs}`);
      assert.ok(sentMs >= 90000 && sentMs <= 95000, `bridge-do.js timeout/remainingMs out of bounded tolerance [90000, 95000]: got ${sentMs}`);
    },
  }),

  defineProbe({
    id: 'RED-07b',
    phase: '4.1',
    expectRed: false,
    expectedFailureMatch: /timeout|remainingMs|undefined|110000|120000/,
    async run() {
      const r1 = await invokeBridgeDoCommand({
        action: 'agent',
        method: 'render.pathtrace',
        args: [],
        timeoutMs: 120000,
      });
      const t1 = r1.msg.remainingMs ?? r1.msg.timeoutMs;
      assert.equal(typeof t1, 'number', `bridge-do.js stripped 120000ms timeout: got ${t1}`);
      assert.ok(t1 > 110000 && t1 <= 120000, `bridge-do.js did not preserve 120000ms within (110000, 120000]: got ${t1}`);

      const r2 = await invokeBridgeDoCommand({
        action: 'agent',
        method: 'render.pathtrace',
        args: [],
        timeoutMs: 999999,
      });
      const t2 = r2.msg.remainingMs ?? r2.msg.timeoutMs;
      assert.equal(typeof t2, 'number', `bridge-do.js stripped clamped timeout: got ${t2}`);
      assert.ok(t2 > 110000 && t2 <= 120000, `bridge-do.js exceeded 120000ms cap on 999999ms: got ${t2}`);
    },
  }),

  defineProbe({
    id: 'RED-07c',
    phase: '4.1',
    expectRed: false,
    expectedFailureMatch: /server\.py \/api\/agent\/call timeout|<= 20/,
    run() {
      const data = runPythonJson(`
import io, json, email.message, server
sent = []
orig_send = server.bridge_hub.send_and_wait
def fake_send(payload, timeout=30.0):
    sent.append({"payload": payload, "timeout": timeout})
    return {"ok": True, "data": {}}
server.bridge_hub.send_and_wait = fake_send
class FakeConn:
    def gettimeout(self): return 30.0
    def settimeout(self, t): pass
class FakeSrv:
    server_port = 8080
raw = json.dumps({"method": "render.pathtrace", "args": [], "timeoutMs": 95000}).encode()
h = server.BlenderStudioHTTPRequestHandler.__new__(server.BlenderStudioHTTPRequestHandler)
h.path = "/api/agent/call"
h.command = "POST"
h.client_address = ("127.0.0.1", 55555)
h.server = FakeSrv()
h.connection = FakeConn()
h.headers = email.message.Message()
h.headers["Host"] = "127.0.0.1:8080"
h.headers["Content-Type"] = "application/json"
h.headers["Content-Length"] = str(len(raw))
h.rfile = io.BytesIO(raw)
h.wfile = io.BytesIO()
h.send_response = lambda c: None
h.send_header = lambda k, v: None
h.end_headers = lambda: None
try:
    h._handle_agent("POST")
finally:
    server.bridge_hub.send_and_wait = orig_send
print(json.dumps({"call": sent[0] if sent else None}))
`);
      assert.ok(data.call?.timeout > 60 && data.call?.timeout <= 120, `server.py /api/agent/call timeout capped at <= 20s: ${JSON.stringify(data.call)}`);
    },
  }),

  defineProbe({
    id: 'RED-07e',
    phase: '4.1',
    category: 'guardrail',
    expectRed: false,
    run() {
      const data = runPythonJson(`
import io, json, time, email.message, server
orig_proxy = server._agent_proxy
orig_upload = server._agent_upload
proxy_deadlines, upload_deadlines, statuses = [], [], []
def fake_proxy(url, deadline):
    proxy_deadlines.append(deadline - time.monotonic())
    return {"contentType": "text/plain", "size": 2, "body": b"ok"}
def fake_upload(body, deadline):
    upload_deadlines.append(deadline - time.monotonic())
    return {"fileName": "x.bin"}
server._agent_proxy = fake_proxy
server._agent_upload = fake_upload
class FakeConn:
    def gettimeout(self): return 30.0
    def settimeout(self, t): pass
class FakeSrv:
    server_port = 8080
def invoke_handler(path, body_obj):
    raw = json.dumps(body_obj).encode()
    h = server.BlenderStudioHTTPRequestHandler.__new__(server.BlenderStudioHTTPRequestHandler)
    h.path = path
    h.command = "POST"
    h.client_address = ("127.0.0.1", 55555)
    h.server = FakeSrv()
    h.connection = FakeConn()
    h.headers = email.message.Message()
    h.headers["Host"] = "127.0.0.1:8080"
    h.headers["Content-Type"] = "application/json"
    h.headers["Content-Length"] = str(len(raw))
    h.rfile = io.BytesIO(raw)
    h.wfile = io.BytesIO()
    h.send_response = lambda c: statuses.append(c)
    h.send_header = lambda k, v: None
    h.end_headers = lambda: None
    h._handle_agent("POST")
try:
    invoke_handler("/api/agent/proxy", {"url": "https://cdn.jsdelivr.net/npm/foo", "timeoutMs": 95000})
    invoke_handler("/api/agent/upload", {"fileName": "x.bin", "fileData": "AQID", "timeoutMs": 95000})
finally:
    server._agent_proxy = orig_proxy
    server._agent_upload = orig_upload
print(json.dumps({
    "statuses": statuses,
    "proxyRem": proxy_deadlines[0] if proxy_deadlines else None,
    "uploadRem": upload_deadlines[0] if upload_deadlines else None,
}))
`);
      assert.deepEqual(data.statuses, [200, 200], `Unexpected HTTP statuses for proxy/upload: ${JSON.stringify(data.statuses)}`);
      assert.ok(data.proxyRem > 0 && data.proxyRem <= 20.5, `/api/agent/proxy must remain capped at 20s: ${data.proxyRem}`);
      assert.ok(data.uploadRem > 0 && data.uploadRem <= 20.5, `/api/agent/upload must remain capped at 20s: ${data.uploadRem}`);
    },
  }),

  defineProbe({
    id: 'RED-07d',
    phase: '4.1',
    expectRed: false,
    expectedFailureMatch: /Late callback mutated mesh\.position\.z/,
    run: () => withDomStubs(async () => {
      const { app, sm } = makeSceneFixture();
      const mesh = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial());
      sm.addObject(mesh);
      globalThis.window.app = app;
      globalThis.window.sceneManager = sm;
      const bridge = Object.create(StudioBridge.prototype);
      let finish = null;
      const reg = new CommandRegistry({ sceneManager: sm });
      reg.registerTool({
        id: 'scene.slowWrite',
        public: true,
        readOnly: false,
        handler: async (_args, execCtx) => new Promise((resolve) => {
          finish = () => {
            if (execCtx?.guard) {
              try { execCtx.guard(() => { mesh.position.z = 77; }); } catch {}
            } else if (!execCtx?.signal?.aborted) {
              mesh.position.z = 77;
            }
            resolve({ ok: true });
          };
        }),
      });
      globalThis.window.commandRegistry = reg;
      const res = await bridge.handleRequest({ action: 'agent', method: 'scene.slowWrite', args: [], timeoutMs: 25 });
      assert.equal(res.error?.code, 'E_TIMEOUT');
      finish?.();
      await Promise.resolve();
      assert.equal(mesh.position.z, 0, `Late callback mutated mesh.position.z to ${mesh.position.z} after E_TIMEOUT`);
    }),
  }),

  defineProbe({
    id: 'RED-08a',
    phase: '4.1',
    expectRed: false,
    expectedFailureMatch: /Unconfirmed \/api\/clear must not wipe scene/,
    run: () => withDomStubs(async () => {
      const bridge = Object.create(StudioBridge.prototype);
      let cleared = false;
      globalThis.window.studio = { clearScene: () => { cleared = true; } };
      const res = await bridge.handleRequest({ action: 'clear' });
      assert.equal(cleared, false, 'Unconfirmed /api/clear must not wipe scene without confirm');
      assert.equal(res.success, false);
    }),
  }),

  defineProbe({
    id: 'RED-08b',
    phase: '4.1',
    expectRed: false,
    expectedFailureMatch: /Remote privileged execution must be disabled/,
    run: () => withDomStubs(async () => {
      const bridge = Object.create(StudioBridge.prototype);
      const res = await bridge.handleRequest({ action: 'execute', privileged: true, code: 'return 1 + 1;' });
      assert.equal(res.success, false, 'Remote privileged execution must be disabled');
    }),
  }),

  defineProbe({
    id: 'RED-08c',
    phase: '4.1',
    expectRed: false,
    expectedFailureMatch: /E_PERMISSION|allowlist|public/,
    async run() {
      const reg = new CommandRegistry();
      reg.registerTool({ id: 'internal.secretOp', public: false, handler: () => 'ok' });
      await assert.rejects(
        async () => reg.invokeTool('internal.secretOp', [], { enforcePolicy: true, caller: 'external_mcp' }),
        (err) => err?.code === 'E_PERMISSION' && /public|allowlist/i.test(err?.message || ''),
        'CommandRegistry must enforce public allowlist with E_PERMISSION',
      );
    },
  }),

  defineProbe({
    id: 'RED-08d',
    phase: '4.1',
    expectRed: false,
    expectedFailureMatch: /E_INVALID_ARG|schema validation/,
    async run() {
      const reg = new CommandRegistry();
      let invoked = false;
      reg.registerTool({
        id: 'scene.typedTest',
        public: true,
        params: [{ name: 'count', type: 'number', required: true }],
        handler: () => { invoked = true; return true; },
      });
      await assert.rejects(
        async () => reg.invokeTool('scene.typedTest', ['not_a_number'], { enforcePolicy: true }),
        (err) => err?.code === 'E_INVALID_ARG',
        'CommandRegistry must enforce input schema validation before invoking handler',
      );
      assert.equal(invoked, false);
    },
  }),

  defineProbe({
    id: 'RED-08e',
    phase: '4.1',
    expectRed: false,
    expectedFailureMatch: /E_PERMISSION|readOnly/,
    async run() {
      const { sm } = makeSceneFixture();
      const mesh = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial());
      sm.addObject(mesh);
      const reg = new CommandRegistry({ sceneManager: sm });
      reg.registerTool({
        id: 'scene.readOnlyMutator',
        public: true,
        readOnly: true,
        handler: () => { mesh.position.x = 12; return 'mutated'; },
      }, { trustedReadOnly: true });
      await assert.rejects(
        async () => reg.invokeTool('scene.readOnlyMutator', [], { enforcePolicy: true }),
        (err) => err?.code === 'E_PERMISSION',
        'CommandRegistry must block or revert writes inside a readOnly:true tool with E_PERMISSION',
      );
      assert.equal(mesh.position.x, 0, 'readOnly:true tool left live scene mutation');
    },
  }),

  defineProbe({
    id: 'RED-11',
    phase: '4.1',
    expectRed: false,
    expectedFailureMatch: /signal\.aborted|auto-rollback|mesh\.position\.y|Late callback/i,
    run: () => withDomStubs(async () => {
      const { app, sm, engine } = makeSceneFixture();
      const mesh = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial());
      sm.addObject(mesh);
      const tx = new TxManager({ sceneManager: sm, engine, log: new LogBuffer(), events: new EventBus() });
      tx.install();
      globalThis.window.app = app;
      globalThis.window.sceneManager = sm;
      globalThis.window.txManager = tx;

      let capturedSignal = null;
      let finishA = null;
      let openedTxId = null;
      const bridge = Object.create(StudioBridge.prototype);
      const reg = new CommandRegistry({ sceneManager: sm, txManager: tx });
      reg.registerTool({
        id: 'scene.cancelledOp',
        public: true,
        readOnly: false,
        txMode: 'shallow',
        handler: async (_args, execCtx) => {
          capturedSignal = execCtx?.signal || null;
          if (!tx.open) {
            openedTxId = tx.begin('op_a', { deep: false, signal: capturedSignal, ownerToken: execCtx?.ownerToken }).txId;
          }
          mesh.position.y = 55;
          return new Promise((resolve) => {
            finishA = () => {
              try {
                if (execCtx?.guard) execCtx.guard(() => { mesh.position.y = 99; });
                else if (!execCtx?.signal?.aborted) mesh.position.y = 99;
                if (openedTxId && tx.open) tx.commit(openedTxId);
              } catch {}
              resolve({ ok: true });
            };
          });
        },
      });
      reg.registerTool({
        id: 'scene.followUpOp',
        public: true,
        readOnly: false,
        txMode: 'shallow',
        handler: () => {
          const t2 = tx.begin('op_b', { deep: false });
          mesh.position.y = 5;
          mesh.position.x = 7;
          tx.commit(t2.txId);
          return { ok: true };
        },
      });
      globalThis.window.commandRegistry = reg;

      try {
        const resA = await bridge.handleRequest({ action: 'agent', method: 'scene.cancelledOp', args: [], timeoutMs: 25 });
        assert.equal(resA.error?.code, 'E_TIMEOUT');
        // Fixture NEVER calls tx.rollback(): system itself must abort signal and auto-rollback.
        assert.equal(capturedSignal?.aborted, true, 'System must abort signal.aborted on timeout before returning E_TIMEOUT');
        assert.equal(mesh.position.y, 0, `System failed to auto-rollback on timeout/abort: mesh.position.y=${mesh.position.y}`);
        assert.equal(tx.open, false, 'Transaction stayed open/locked after timeout');

        const resB = await bridge.handleRequest({ action: 'agent', method: 'scene.followUpOp', args: [], timeoutMs: 1000 });
        assert.equal(resB.ok, true, 'Follow-up request B after auto-rollback must succeed');
        assert.equal(mesh.position.y, 5);
        assert.equal(mesh.position.x, 7);

        finishA?.();
        await new Promise((r) => setTimeout(r, 10));
        assert.equal(mesh.position.y, 5, `Late callback A overwrote request B: mesh.position.y=${mesh.position.y}`);
        assert.equal(mesh.position.x, 7);
        assert.equal(tx.open, false);
        assert.equal(bridge._activeRequests?.size ?? 0, 0, 'Pending request state leaked in StudioBridge');
      } finally {
        if (openedTxId && tx.open) tx.rollback(openedTxId);
      }
    }),
  }),
];

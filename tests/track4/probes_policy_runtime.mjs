/**
 * Track 4.0.1 RED probes: Deadlines, Late Mutation, Policy/Permissions, Lean AI & Skills.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as THREE from 'three';

import { StudioBridgeHub } from '../../cloudflare/bridge-do.js';
import { handleCloudBff } from '../../cloudflare/cloud-bff.js';
import { CommandRegistry } from '../../js/core/command-registry.js';
import { StudioBridge } from '../../js/core/studio-bridge.js';
import { TxManager, IdRegistry, LogBuffer, EventBus } from '../../js/agent/agent-core.js';
import { createAgent } from '../../js/agent/agent-api.js';
import { SCENE_BUDGET_TIERS } from '../../js/core/scene-budget.js';
import { defineProbe } from './probe_runner.mjs';
import { ROOT, withDomStubs, makeSceneFixture, runPythonJson, optionalImport } from './test_helpers.mjs';

function makeMockDoHub(captureFn) {
  const hub = new StudioBridgeHub({ blockConcurrencyWhile() {} }, { STUDIO_BRIDGE_TOKEN: 'tok_test' });
  hub.sockets.add({
    readyState: 1,
    send(raw) {
      const msg = JSON.parse(raw);
      captureFn(msg);
      const pending = hub.pending.get(String(msg.id));
      if (pending) {
        clearTimeout(pending.timer);
        hub.pending.delete(String(msg.id));
        pending.resolve({ id: msg.id, ok: true });
      }
    },
  });
  return hub;
}

export const POLICY_RUNTIME_PROBES = [
  defineProbe({
    id: 'RED-07a',
    phase: '4.1',
    expectedFailureMatch: /timeoutMs.*undefined|95000/,
    async run() {
      let sent = null;
      const hub = makeMockDoHub((msg) => { sent = msg; });
      const url = new URL('https://bridge.internal/command?session=default&token=tok_test');
      await hub._handleCommand(new Request(url, {
        method: 'POST',
        body: JSON.stringify({ action: 'agent', method: 'render.pathtrace', args: [], timeoutMs: 95000 }),
      }), url);
      assert.equal(sent?.timeoutMs, 95000, `bridge-do.js stripped timeoutMs: got ${sent?.timeoutMs}`);
    },
  }),

  defineProbe({
    id: 'RED-07b',
    phase: '4.1',
    expectedFailureMatch: /stripped or clamped 120000ms|exceeded 120000ms/,
    async run() {
      const sent = [];
      const hub = makeMockDoHub((msg) => { sent.push(msg); });
      const url = new URL('https://bridge.internal/command?session=default&token=tok_test');
      await hub._handleCommand(new Request(url, {
        method: 'POST',
        body: JSON.stringify({ action: 'agent', method: 'render.pathtrace', args: [], timeoutMs: 120000 }),
      }), url);
      assert.equal(sent[0]?.timeoutMs, 120000, `bridge-do.js stripped or clamped 120000ms: got ${sent[0]?.timeoutMs}`);
      await hub._handleCommand(new Request(url, {
        method: 'POST',
        body: JSON.stringify({ action: 'agent', method: 'render.pathtrace', args: [], timeoutMs: 999999 }),
      }), url);
      assert.ok(sent[1]?.timeoutMs > 0 && sent[1]?.timeoutMs <= 120000, `bridge-do.js exceeded 120000ms cap: got ${sent[1]?.timeoutMs}`);
    },
  }),

  defineProbe({
    id: 'RED-07c',
    phase: '4.1',
    expectedFailureMatch: /server\.py \/api\/agent\/call timeout|<= 20/,
    run() {
      const data = runPythonJson(`
import io, json, time, email.message, server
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
      assert.ok(data.call?.timeout > 60, `server.py /api/agent/call timeout capped at <= 20s: ${JSON.stringify(data.call)}`);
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
    expectedFailureMatch: /Late callback mutated mesh\.position\.z/,
    run: () => withDomStubs(async () => {
      const { sm } = makeSceneFixture();
      const mesh = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial());
      sm.addObject(mesh);
      const bridge = Object.create(StudioBridge.prototype);
      globalThis.window.agent = {
        scene: {
          slowWrite: async () => {
            await new Promise((r) => setTimeout(r, 45));
            mesh.position.z = 77;
            return { ok: true };
          },
        },
      };
      const res = await bridge.handleRequest({ action: 'agent', method: 'scene.slowWrite', args: [], timeoutMs: 25 });
      assert.equal(res.error?.code, 'E_TIMEOUT');
      await new Promise((r) => setTimeout(r, 55));
      assert.equal(mesh.position.z, 0, `Late callback mutated mesh.position.z to ${mesh.position.z} after E_TIMEOUT`);
    }),
  }),

  defineProbe({
    id: 'RED-08a',
    phase: '4.1',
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
      });
      await assert.rejects(
        async () => reg.invokeTool('scene.readOnlyMutator', [], { enforcePolicy: true }),
        (err) => err?.code === 'E_PERMISSION',
        'CommandRegistry must block or revert writes inside a readOnly:true tool with E_PERMISSION',
      );
      assert.equal(mesh.position.x, 0, 'readOnly:true tool left live scene mutation');
    },
  }),

  defineProbe({
    id: 'RED-09a',
    phase: '4.3',
    expectedFailureMatch: /E_NOT_IMPLEMENTED/,
    run: () => withDomStubs(async () => {
      const imp = await optionalImport('../../js/ai/agent-tool-bridge.js');
      if (imp.missing) return;
      const { app } = makeSceneFixture();
      const agent = await createAgent(app);
      const ex = imp.mod.createAgentExecutor(agent);
      const res = await ex.execute({ tool: 'undo', args: [] });
      assert.notEqual(res.error?.code, 'E_NOT_IMPLEMENTED', 'executor.execute("undo") must not return E_NOT_IMPLEMENTED');
    }),
  }),

  defineProbe({
    id: 'RED-09b',
    phase: '4.3',
    expectedFailureMatch: /SSE streaming|stream: true|streamHooks/,
    run: () => withDomStubs(async () => {
      const imp = await optionalImport('../../js/ai/agent-tool-bridge.js');
      if (imp.missing) return;
      const seenBodies = [];
      const copilot = { _callProxyAPI: async () => ({ explanation: 'ok', code: null }), _modelForProvider: () => 'gpt-4o-mini' };
      const fakeFetch = globalThis.fetch;
      globalThis.fetch = async (_u, init) => {
        seenBodies.push(JSON.parse(init.body));
        return new Response(JSON.stringify({ choices: [{ message: { content: 'done' } }] }), { status: 200 });
      };
      try {
        imp.mod.installToolCalling(copilot, { scene: {} });
        let streamedTokens = 0;
        await copilot._callProxyAPI('openai', 'hi', [], { onToken: () => { streamedTokens += 1; } });
        assert.equal(seenBodies[0]?.stream, true, 'installToolCalling stripped SSE streamHooks / stream: true');
      } finally {
        globalThis.fetch = fakeFetch;
      }
    }),
  }),

  defineProbe({
    id: 'RED-09c',
    phase: '4.3',
    expectedFailureMatch: /silently truncated matched skills/,
    async run() {
      const imp = await optionalImport('../../js/ai/copilot-skills.js');
      if (imp.missing) return;
      const s1 = { id: 'a', prompt: 'A'.repeat(2000) };
      const s2 = { id: 'camera-lighting', prompt: 'B'.repeat(2000) };
      const out = imp.mod.formatCopilotSkillsForPrompt([s1, s2], { maxChars: 3400 });
      assert.ok(out.includes('BBB'), 'formatCopilotSkillsForPrompt silently truncated matched skills after 3400 chars');
    },
  }),

  defineProbe({
    id: 'RED-09d',
    phase: '4.3',
    expectedFailureMatch: /motapis|fake model/i,
    run() {
      const badFiles = [];
      for (const rel of ['cloudflare.config.ts', 'cloudflare/cloud-bff.js', 'server.py', 'js/ai/ai-copilot.js']) {
        const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
        if (/motapis|gpt-6-astra|claude-sonnet-5|deepseek-v4-flash|gemini-4-hydrogen/i.test(src)) {
          badFiles.push(rel);
        }
      }
      assert.equal(badFiles.length, 0, `Files contain motapis or fake model strings: ${badFiles.join(', ')}`);
    },
  }),

  defineProbe({
    id: 'RED-09e',
    phase: '4.3',
    expectedFailureMatch: /HTTP 400|Nguồn AI không hợp lệ|api\.anthropic\.com/,
    async run() {
      const prevFetch = globalThis.fetch;
      const calls = [];
      globalThis.fetch = async (url, init) => {
        calls.push({ url: String(url), init });
        return new Response(JSON.stringify({ content: [{ type: 'text', text: 'hello' }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      };
      try {
        const req = new Request('https://edge.test/api/ai/chat', {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-ai-provider-key': 'sk-ant-test' },
          body: JSON.stringify({ provider: 'anthropic', messages: [{ role: 'user', content: 'hi' }], stream: false }),
        });
        const res = await handleCloudBff(req, {}, new URL(req.url));
        assert.equal(res.status, 200, `handleCloudBff anthropic returned HTTP ${res.status}: ${await res.text()}`);
        assert.ok(calls.some((c) => c.url.includes('api.anthropic.com/v1/messages')), 'Anthropic provider must call api.anthropic.com/v1/messages');
      } finally {
        globalThis.fetch = prevFetch;
      }
    },
  }),

  defineProbe({
    id: 'RED-10a',
    phase: '4.6',
    expectedFailureMatch: /False Color|Thin Wall|node graph/i,
    run() {
      const issues = [];
      const camSkill = fs.readFileSync(path.join(ROOT, '.agents/skills/hunger-camera-look/SKILL.md'), 'utf8');
      if (/(?:E_UNSUPPORTED|not exist)[\s\S]{0,160}False Color|False Color[\s\S]{0,80}(?:not exist|E_UNSUPPORTED)/i.test(camSkill)) {
        issues.push('hunger-camera-look marks False Color unsupported');
      }
      const pbrSkill = fs.readFileSync(path.join(ROOT, '.agents/skills/hunger-surface-pbr/SKILL.md'), 'utf8');
      if (/(?:Thin Wall|node graph)[\s\S]{0,60}unsupported/i.test(pbrSkill)) {
        issues.push('hunger-surface-pbr marks Thin Wall / node graph unsupported');
      }
      assert.equal(issues.length, 0, issues.join('; '));
    },
  }),

  defineProbe({
    id: 'RED-10b',
    phase: '4.6',
    expectedFailureMatch: /domain-evals.*mismatch|Unknown tier/,
    run() {
      const evals = JSON.parse(fs.readFileSync(path.join(ROOT, '.agents/skills/hunger-orchestrator/evals/domain-evals.json'), 'utf8'));
      const mismatches = [];
      for (const c of evals.cases || []) {
        const tier = SCENE_BUDGET_TIERS[c.tier];
        if (!tier) {
          mismatches.push(`${c.id}: unknown tier "${c.tier}"`);
          continue;
        }
        const a = c.assertions || {};
        for (const key of ['maxRenderedTris', 'maxDrawCalls', 'maxGlbMB']) {
          if (a[key] !== undefined && a[key] !== tier[key]) {
            mismatches.push(`${c.id}.${key}=${a[key]} (expected ${tier[key]})`);
          }
        }
      }
      assert.equal(mismatches.length, 0, `domain-evals mismatch vs scene-budget.js: ${mismatches.join('; ')}`);
    },
  }),

  defineProbe({
    id: 'RED-11',
    phase: '4.1',
    expectedFailureMatch: /Late callback mutated scene after rollback|mesh\.position\.y/,
    run: () => withDomStubs(async () => {
      const { sm, engine } = makeSceneFixture();
      const mesh = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial());
      sm.addObject(mesh);
      const ctx = { sceneManager: sm, engine, log: new LogBuffer(), events: new EventBus() };
      const tx = new TxManager(ctx);
      tx.install();

      let capturedSignal = null;
      let finishSlow = null;
      const bridge = Object.create(StudioBridge.prototype);
      globalThis.window.agent = {
        scene: {
          cancelledOp: async (_arg, execCtx) => {
            capturedSignal = execCtx?.signal || null;
            return new Promise((resolve) => {
              finishSlow = () => {
                if (!capturedSignal?.aborted && tx.current?.status === 'open') mesh.position.y = 99;
                else if (!execCtx?.signal) mesh.position.y = 99;
                resolve({ ok: true });
              };
            });
          },
          followUpOp: () => {
            const t2 = tx.begin('follow_up', { deep: false });
            mesh.position.x = 5;
            tx.commit(t2.txId);
            return { ok: true };
          },
        },
      };

      const t = tx.begin('late_test', { deep: false });
      const reqP = bridge.handleRequest({ action: 'agent', method: 'scene.cancelledOp', args: [], timeoutMs: 20 });
      const res = await reqP;
      assert.equal(res.error?.code, 'E_TIMEOUT');
      tx.rollback(t.txId);
      finishSlow?.();
      await Promise.resolve();
      assert.equal(mesh.position.y, 0, `Late callback mutated scene after rollback: mesh.position.y=${mesh.position.y}`);

      const nextRes = await bridge.handleRequest({ action: 'agent', method: 'scene.followUpOp', args: [], timeoutMs: 1000 });
      assert.equal(nextRes.ok, true, 'Follow-up request after rollback/cancellation must succeed');
      assert.equal(mesh.position.x, 5);
      assert.equal(tx.open, false);
    }),
  }),
];

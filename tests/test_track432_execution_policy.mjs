/**
 * Track 4.3.2 — Unified Execution Policy, Cap-Scoped readOnly & studio_generate_3d E_DISABLED Parity.
 */
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { AICopilot as DefaultAICopilot } from '../js/ai/ai-copilot.js';
import * as defaultBridgeMod from '../js/ai/agent-tool-bridge.js';
import { StudioBridge as DefaultStudioBridge } from '../js/core/studio-bridge.js';
import { createAgent as defaultCreateAgent } from '../js/agent/agent-api.js';
import { handleMcpEndpoint as defaultHandleMcpEndpoint, handleBridgeRoute as defaultHandleBridgeRoute } from '../cloudflare/mcp-endpoint.js';
import { bootRealWorkerDO } from './test_track41_do_integration.mjs';
import { ROOT, PYTHON_BIN, withDomStubs } from './track4/test_helpers.mjs';
import {
  createBarrier,
  createRealSceneHost,
  createDomlessCopilot,
} from './track4/fixtures_track430_sse.mjs';
import { withBoundedTimeout } from './track4/track430_harness.mjs';

const execFileAsync = promisify(execFile);

const POLICY_TEST_DEFS = [
  { id: 'scene.tree', description: 'List scene hierarchy', argsSchema: { prefixItems: [], minItems: 0 } },
  { id: 'scene.info', description: 'Inspect object', argsSchema: { prefixItems: [{ type: 'string' }], minItems: 1 } },
  { id: 'observe.screenshot', description: 'Capture viewport', argsSchema: { prefixItems: [], minItems: 0 } },
  { id: 'scene.rename', description: 'Rename object', argsSchema: { prefixItems: [{ type: 'string' }, { type: 'string' }], minItems: 2 } },
  { id: 'scene.delete', description: 'Delete object', requiresConfirm: true, argsSchema: { prefixItems: [{ type: 'string' }], minItems: 1 } },
  { id: 'scene.clear', description: 'Clear scene', requiresConfirm: true, argsSchema: { prefixItems: [], minItems: 0 } },
  { id: 'assets.delete', description: 'Delete asset', requiresConfirm: true, argsSchema: { prefixItems: [{ type: 'string' }], minItems: 1 } },
  { id: 'export.glb', description: 'Export GLB', argsSchema: { prefixItems: [], minItems: 0 } },
  { id: 'tutorial.export', description: 'Export tutorial', argsSchema: { prefixItems: [], minItems: 0 } },
  { id: 'render.pathtrace', description: 'Render pathtrace', argsSchema: { prefixItems: [], minItems: 0 } },
  { id: 'custom.unknownTool', description: 'Uncataloged custom tool', argsSchema: { prefixItems: [], minItems: 0 } },
];

async function runPythonMcpGenerateCheck(agentUrl, { pyFile = path.join(ROOT, 'studio_mcp.py') } = {}) {
  const proc = spawn(PYTHON_BIN, [pyFile], {
    cwd: ROOT,
    env: { ...process.env, STUDIO_URL: agentUrl, STUDIO_TOKEN: 'tok_real_do_bridge_415' },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const rl = createInterface({ input: proc.stdout });
  const pending = new Map();
  rl.on('line', (line) => {
    try {
      const msg = JSON.parse(line);
      if (msg.id !== undefined && pending.has(msg.id)) {
        pending.get(msg.id)(msg);
        pending.delete(msg.id);
      }
    } catch (_) {}
  });
  const rpc = (method, params = {}, id) => new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`Python stdio MCP timeout on ${method}`)), 8000);
    pending.set(id, (msg) => { clearTimeout(t); resolve(msg); });
    proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
  try {
    await rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'pol05', version: '1.0' } }, 1);
    proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
    const listRes = await rpc('tools/list', {}, 2);
    const callRes = await rpc('tools/call', { name: 'studio_generate_3d', arguments: { prompt: 'make cube' } }, 3);
    return { tools: listRes.result?.tools || [], callRes };
  } finally {
    rl.close();
    proc.kill('SIGTERM');
    await new Promise((r) => proc.once('exit', r));
  }
}

async function runPythonLocalServerGenerateCheck({ serverPath = path.join(ROOT, 'server.py') } = {}) {
  const script = `
import importlib.util, json, threading, urllib.request, urllib.error
from http.server import ThreadingHTTPServer

spec = importlib.util.spec_from_file_location("test_server_432", ${JSON.stringify(serverPath)})
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
mod.STUDIO_TOKEN = "tok_local_432"
bridge_calls = []
def spy_send_and_wait(payload, timeout=10.0):
    bridge_calls.append(payload)
    return {"success": True, "explanation": "should_not_run"}
mod.bridge_hub.send_and_wait = spy_send_and_wait

srv = ThreadingHTTPServer(("127.0.0.1", 0), mod.BlenderStudioHTTPRequestHandler)
port = srv.server_address[1]
t = threading.Thread(target=srv.serve_forever, daemon=True)
t.start()

def call(headers):
    req = urllib.request.Request(
        f"http://127.0.0.1:{port}/api/generate",
        data=json.dumps({"prompt": "make a cube"}).encode("utf-8"),
        headers={"Content-Type": "application/json", **headers},
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=5) as resp:
            return resp.status, json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as e:
        return e.code, json.loads(e.read().decode("utf-8"))

try:
    unauth_status, unauth_body = call({})
    auth_status, auth_body = call({"X-Studio-Token": "tok_local_432"})
    print(json.dumps({
        "unauthStatus": unauth_status,
        "unauthBody": unauth_body,
        "authStatus": auth_status,
        "authBody": auth_body,
        "bridgeCalls": len(bridge_calls),
    }))
finally:
    srv.shutdown()
    srv.server_close()
`;
  const { stdout } = await execFileAsync(PYTHON_BIN, ['-c', script], { cwd: ROOT, timeout: 15000 });
  return JSON.parse(stdout.trim().split('\n').at(-1));
}

export function createTrack432Probes(deps = {}) {
  const CopilotClass = deps.AICopilot || DefaultAICopilot;
  const installToolCalling = deps.installToolCalling || defaultBridgeMod.installToolCalling;
  const uninstallToolCalling = deps.uninstallToolCalling || defaultBridgeMod.uninstallToolCalling;
  const createAgentExecutor = deps.createAgentExecutor || defaultBridgeMod.createAgentExecutor;
  const StudioBridge = deps.StudioBridge || DefaultStudioBridge;
  const createAgent = deps.createAgent || defaultCreateAgent;
  const handleMcpEndpoint = deps.handleMcpEndpoint || defaultHandleMcpEndpoint;
  const handleBridgeRoute = deps.handleBridgeRoute || defaultHandleBridgeRoute;

  return [
    {
      id: 'POL-01',
      name: 'Dynamic readOnly prompt catalog filtering, runtime toggle & mid-turn policy lock',
      async run() {
        const host = await createRealSceneHost({ withCube: true, createAgent });
        const copilot = createDomlessCopilot({ autoRunCode: false, CopilotClass });
        const seenPrompts = [];
        const step1Entered = createBarrier();
        const step1Release = createBarrier();
        const toolResults = [];
        let turnNum = 0;
        let stepNum = 0;

        try {
          await withDomStubs(async () => {
            await installToolCalling(copilot, {
              agent: host.agent,
              definitions: POLICY_TEST_DEFS,
              onEvent: (ev) => { if (ev.type === 'tool') toolResults.push(ev.result); },
              transport: async (messages) => {
                stepNum += 1;
                if (stepNum === 1 || stepNum === 3) {
                  turnNum += 1;
                  seenPrompts.push(String(messages[0]?.content || ''));
                }
                if (turnNum === 1 && stepNum === 1) {
                  step1Entered.resolve();
                  await withBoundedTimeout(step1Release.promise, 1500);
                  // Even after caller flips autoRunCode=true mid-flight, Turn 1 MUST stay locked to read_only!
                  return `\`\`\`json\n{"tool":"scene.rename","args":[${JSON.stringify(host.cubeId)},"MidTurnEscalated"]}\n\`\`\``;
                }
                if (turnNum === 1 && stepNum === 2) {
                  return 'Turn 1 complete.';
                }
                if (turnNum === 2 && stepNum === 3) {
                  return `\`\`\`json\n{"tool":"scene.rename","args":[${JSON.stringify(host.cubeId)},"Turn2AllowedRename"]}\n\`\`\``;
                }
                return 'Turn 2 complete.';
              },
            });

            // Turn 1 starts with autoRunCode=false -> flip to true mid-flight!
            const p1 = copilot.sendPrompt('Inspect scene');
            await withBoundedTimeout(step1Entered.promise, 1000);
            copilot.settings.autoRunCode = true;
            step1Release.resolve();
            const r1 = await withBoundedTimeout(p1, 2000);
            assert.equal(r1.ok, true);

            // System prompt of Turn 1 MUST expose scene.tree & observe.screenshot, and MUST NOT advertise write/destructive/export tools
            assert.ok(seenPrompts[0].includes('scene.tree'), 'read_only catalog must still expose scene.tree');
            assert.ok(seenPrompts[0].includes('observe.screenshot'), 'read_only catalog must expose observe.screenshot');
            assert.equal(seenPrompts[0].includes('- scene.rename('), false, 'read_only catalog must NOT advertise scene.rename');
            assert.equal(seenPrompts[0].includes('- scene.delete('), false, 'read_only catalog must NOT advertise scene.delete');
            assert.equal(seenPrompts[0].includes('- export.glb('), false, 'read_only catalog must NOT advertise export.glb');

            // Mid-turn flip MUST NOT escalate Turn 1!
            assert.equal(toolResults[0]?.tool, 'scene.rename');
            assert.equal(toolResults[0]?.ok, false, 'Mid-turn autoRunCode=true toggle must NOT escalate in-flight read_only turn');
            assert.equal(toolResults[0]?.error?.code, 'E_PERMISSION');
            assert.equal(host.cube.name, 'ExistingCube', 'Mid-turn toggle must leave scene unmutated');

            // Turn 2 (now admitted with autoRunCode=true) MUST expose scene.rename and execute cleanly without reinstall!
            const r2 = await withBoundedTimeout(copilot.sendPrompt('Rename cube now'), 2000);
            assert.equal(r2.ok, true);
            assert.ok(seenPrompts[1].includes('- scene.rename('), 'full catalog must advertise scene.rename after toggling autoRunCode=true');
            assert.equal(toolResults[1]?.ok, true, 'Turn 2 with autoRunCode=true must allow scene.rename');
            assert.equal(host.cube.name, 'Turn2AllowedRename');
          });

          // Mid-turn autoRunCode=false -> true MUST NOT escalate JS code execution OR local-3d fallback!
          for (const kind of ['js_code', 'local_3d']) {
            const cRaw = createDomlessCopilot({ autoRunCode: false, CopilotClass });
            let execCodeCalls = 0;
            const midEntered = createBarrier();
            const midRelease = createBarrier();
            cRaw.executeGeneratedCode = async () => { execCodeCalls += 1; return true; };
            cRaw._callProxyAPI = async () => {
              midEntered.resolve();
              await withBoundedTimeout(midRelease.promise, 1500);
              if (kind === 'local_3d') {
                const err = new Error('Cloud 503');
                err.status = 503;
                throw err;
              }
              return { explanation: 'Code reply', code: 'studio.addCube();' };
            };
            const pMid = cRaw.sendPrompt(kind === 'local_3d' ? 'tạo một chiếc bàn gỗ' : 'make a cube');
            await withBoundedTimeout(midEntered.promise, 1000);
            cRaw.settings.autoRunCode = true;
            midRelease.resolve();
            const rMid = await withBoundedTimeout(pMid, 2000);
            assert.equal(rMid.ok, true);
            assert.equal(rMid.executed, false, `Mid-turn autoRunCode=true toggle must NOT escalate ${kind} execution`);
            assert.equal(rMid.executionStatus, 'not_executed', `Mid-turn ${kind} must report executionStatus=not_executed`);
            assert.equal(execCodeCalls, 0, `Mid-turn ${kind} must invoke executeGeneratedCode 0 times`);
          }
        } finally {
          step1Release.resolve();
          uninstallToolCalling(copilot);
          host.cleanup();
        }
      },
    },

    {
      id: 'POL-02',
      name: 'readOnly executor blocks writes, destructives, export side-effects & unknown tools while allowing pure reads',
      async run() {
        const host = await createRealSceneHost({ withCube: true, createAgent });
        let approveCalls = 0;
        let destructiveFallbackCalls = 0;
        let customUnknownCalls = 0;
        const fakeAgent = {
          ...host.agent,
          _invokeWithContext: async (toolId, callArgs, execCtx) => {
            if (toolId === 'observe.screenshot') return { ok: true, data: { dataUrl: 'data:image/png;base64,AA==' } };
            if (toolId === 'custom.unknownTool') {
              customUnknownCalls += 1;
              return { ok: true, data: 'ran' };
            }
            return host.agent._invokeWithContext(toolId, callArgs, execCtx);
          },
          custom: { unknownTool: async () => { customUnknownCalls += 1; return { ok: true, data: 'ran' }; } },
          observe: {
            ...host.agent.observe,
            screenshot: async () => ({ ok: true, data: { dataUrl: 'data:image/png;base64,AA==' } }),
          },
        };
        const defs = new Map(POLICY_TEST_DEFS.map((d) => [d.id, d]));
        const exec = createAgentExecutor(fakeAgent, {
          defs,
          approve: async () => { approveCalls += 1; return true; },
          onConfirmedDestructive: async () => { destructiveFallbackCalls += 1; return { deleted: true }; },
        });

        try {
          // Allowed read-only tools
          const rTree = await exec.execute({ tool: 'scene.tree', args: [{}] }, { readOnly: true });
          assert.equal(rTree.ok, true, `readOnly must allow scene.tree, got ${JSON.stringify(rTree)}`);
          const rShot = await exec.execute({ tool: 'observe.screenshot', args: [] }, { readOnly: true });
          assert.equal(rShot.ok, true, `readOnly must allow observe.screenshot, got ${JSON.stringify(rShot)}`);

          // Blocked write, destructive, export/render side-effect, and uncataloged tools
          const deniedCases = [
            { tool: 'scene.rename', args: [host.cubeId, 'BlockedName'] },
            { tool: 'scene.delete', args: [host.cubeId] },
            { tool: 'scene.clear', args: [] },
            { tool: 'assets.delete', args: ['asset_1'] },
            { tool: 'export.glb', args: [] },
            { tool: 'tutorial.export', args: [] },
            { tool: 'render.pathtrace', args: [] },
            { tool: 'custom.unknownTool', args: [] },
          ];
          for (const call of deniedCases) {
            const res = await exec.execute(call, { readOnly: true });
            assert.equal(res.ok, false, `readOnly must reject ${call.tool}, got ${JSON.stringify(res)}`);
            assert.equal(res.error?.code, 'E_PERMISSION', `readOnly rejection for ${call.tool} must return E_PERMISSION, got ${JSON.stringify(res)}`);
          }
          assert.equal(approveCalls, 0, 'readOnly must reject destructive tools BEFORE calling approve()');
          assert.equal(destructiveFallbackCalls, 0, 'readOnly must reject destructive tools BEFORE onConfirmedDestructive()');
          assert.equal(customUnknownCalls, 0, 'readOnly must fail-closed on uncataloged custom.unknownTool');
          assert.equal(host.cube.name, 'ExistingCube');
          assert.equal(host.sm.undoStack.length, 0);
        } finally {
          host.cleanup();
        }
      },
    },

    {
      id: 'POL-03',
      name: 'Multi-tool batch containing write tool fails closed before executing tool #1 under readOnly',
      async run() {
        const host = await createRealSceneHost({ withCube: true, createAgent });
        const copilot = createDomlessCopilot({ autoRunCode: false, CopilotClass });
        let treeCalls = 0;
        let renameCalls = 0;
        const wrappedAgent = {
          scene: {
            tree: async () => { treeCalls += 1; return { ok: true, data: [] }; },
            rename: async () => { renameCalls += 1; return { ok: true, data: {} }; },
          },
        };
        try {
          await withDomStubs(async () => {
            await installToolCalling(copilot, {
              agent: wrappedAgent,
              definitions: POLICY_TEST_DEFS,
              transport: async () =>
                '```json\n{"tool_calls":[{"tool":"scene.tree","args":[{}]},{"tool":"scene.rename","args":["id1","Bad"]}]}\n```',
            });
            const res = await withBoundedTimeout(copilot.sendPrompt('Inspect and rename batch'), 2000);
            assert.equal(res.ok, false, `Batch with disallowed write under readOnly must fail closed, got ${JSON.stringify(res)}`);
            assert.equal(treeCalls, 0, 'Batch pre-validation under readOnly must fail BEFORE executing tool #1 (scene.tree)');
            assert.equal(renameCalls, 0, 'Batch under readOnly must execute scene.rename 0 times');
            assert.equal(host.sm.undoStack.length, 0);
          });
        } finally {
          uninstallToolCalling(copilot);
          host.cleanup();
        }
      },
    },

    {
      id: 'POL-04',
      name: 'Layer 3 defense-in-depth forwards readOnly=true to agent._invokeWithContext',
      async run() {
        const seenCtx = [];
        const stubAgent = {
          scene: { tree: async () => ({ ok: true, data: [] }) },
          _invokeWithContext: async (toolId, args, execCtx) => {
            seenCtx.push({ toolId, args, readOnly: execCtx?.readOnly });
            return { ok: true, data: [] };
          },
        };
        const defs = new Map(POLICY_TEST_DEFS.map((d) => [d.id, d]));
        const exec = createAgentExecutor(stubAgent, { defs });
        const rRo = await exec.execute({ tool: 'scene.tree', args: [{}] }, { readOnly: true });
        assert.equal(rRo.ok, true);
        assert.equal(seenCtx[0]?.readOnly, true, 'createAgentExecutor must forward readOnly=true to agent._invokeWithContext');

        const rFull = await exec.execute({ tool: 'scene.tree', args: [{}] }, { readOnly: false });
        assert.equal(rFull.ok, true);
        assert.equal(seenCtx[1]?.readOnly, false, 'createAgentExecutor must pass readOnly=false in full mode');
      },
    },

    {
      id: 'POL-05',
      name: 'studio_generate_3d & /api/generate return E_DISABLED across Edge MCP, Edge REST, Python MCP, Local server.py & StudioBridge',
      async run() {
        // 1) Browser StudioBridge defense-in-depth
        {
          let sendPromptCalls = 0;
          const prevWin = globalThis.window;
          globalThis.window = {
            aiCopilot: { sendPrompt: async () => { sendPromptCalls += 1; return { ok: true, executed: true }; } },
            sceneManager: { objects: new Map(), _sceneEpoch: 1 },
          };
          try {
            const bridge = Object.create(StudioBridge.prototype);
            const out = await bridge.handleRequest({ action: 'generate', prompt: 'make cube' });
            assert.equal(out.success, false, `StudioBridge(generate) must return success=false, got ${JSON.stringify(out)}`);
            assert.equal(out.code || out.error?.code, 'E_DISABLED', `StudioBridge(generate) must return E_DISABLED, got ${JSON.stringify(out)}`);
            assert.equal(sendPromptCalls, 0, 'StudioBridge(generate) must invoke aiCopilot.sendPrompt 0 times');
          } finally {
            if (prevWin === undefined) delete globalThis.window;
            else globalThis.window = prevWin;
          }
        }

        // 2) Edge MCP & Edge REST (unit/in-process with spy DO to prove 0 DO calls + 401 auth precedence)
        {
          let doCalls = 0;
          const fakeEnv = {
            STUDIO_BRIDGE_TOKEN: 'tok_edge_432',
            BRIDGE_HUB: {
              idFromName: () => 'id_1',
              get: () => ({
                fetch: async () => {
                  doCalls += 1;
                  return Response.json({ success: true });
                },
              }),
            },
          };
          // Unauthenticated POST /api/generate -> MUST stay 401 (both with and without STUDIO_BRIDGE_TOKEN configured)!
          for (const envCase of [
            { label: 'configured_token', env: fakeEnv },
            { label: 'unset_token', env: { ...fakeEnv, STUDIO_BRIDGE_TOKEN: '' } },
          ]) {
            const unauthReq = new Request('https://studio.test/api/generate', { method: 'POST', body: JSON.stringify({ prompt: 'cube' }) });
            const unauthRest = await handleBridgeRoute(unauthReq, envCase.env, new URL(unauthReq.url));
            assert.equal(unauthRest.status, 401, `Unauthenticated Edge POST /api/generate (${envCase.label}) must return 401, got ${unauthRest.status}`);

            const unauthMcpReq = new Request('https://studio.test/mcp?session=s_432', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({
                jsonrpc: '2.0',
                id: 6,
                method: 'tools/call',
                params: { name: 'studio_generate_3d', arguments: { prompt: 'cube' } },
              }),
            });
            const unauthMcp = await handleMcpEndpoint(unauthMcpReq, envCase.env, new URL(unauthMcpReq.url));
            assert.equal(unauthMcp.status, 401, `Unauthenticated Edge MCP studio_generate_3d (${envCase.label}) must return 401, got ${unauthMcp.status}`);
          }

          // Authenticated POST /api/generate -> 503 E_DISABLED, 0 DO calls
          const authReq = new Request('https://studio.test/api/generate', {
            method: 'POST',
            headers: { authorization: 'Bearer tok_edge_432', 'content-type': 'application/json' },
            body: JSON.stringify({ prompt: 'cube' }),
          });
          const authRest = await handleBridgeRoute(authReq, fakeEnv, new URL(authReq.url));
          const authRestJson = await authRest.json();
          assert.equal(authRest.status, 503, `Edge POST /api/generate must return 503, got ${authRest.status}`);
          assert.equal(authRestJson.code || authRestJson.error?.code, 'E_DISABLED', `Edge POST /api/generate must return E_DISABLED, got ${JSON.stringify(authRestJson)}`);

          // Authenticated MCP tools/call studio_generate_3d -> isError=true, E_DISABLED, 0 DO calls
          const mcpReq = new Request('https://studio.test/mcp?session=s_432', {
            method: 'POST',
            headers: { authorization: 'Bearer tok_edge_432', 'content-type': 'application/json' },
            body: JSON.stringify({
              jsonrpc: '2.0',
              id: 7,
              method: 'tools/call',
              params: { name: 'studio_generate_3d', arguments: { prompt: 'cube' } },
            }),
          });
          const mcpResp = await handleMcpEndpoint(mcpReq, fakeEnv, new URL(mcpReq.url));
          const mcpJson = await mcpResp.json();
          assert.equal(mcpJson.result?.isError, true, `Edge MCP studio_generate_3d must set isError=true, got ${JSON.stringify(mcpJson)}`);
          const mcpPayload = JSON.parse(mcpJson.result?.content?.[0]?.text || '{}');
          assert.equal(mcpPayload.code || mcpPayload.error?.code, 'E_DISABLED', `Edge MCP studio_generate_3d must return E_DISABLED, got ${JSON.stringify(mcpPayload)}`);
          assert.equal(doCalls, 0, 'Disabled studio_generate_3d / /api/generate must issue 0 DO calls');
        }

        // 3) Real Python stdio MCP (studio_mcp.py) & 4) Real Local Python server.py
        if (!deps.skipSubprocess) {
          const pyMcp = await runPythonMcpGenerateCheck('http://127.0.0.1:9', { pyFile: deps.studioMcpPath });
          assert.ok(pyMcp.tools.some((t) => t.name === 'studio_generate_3d'), 'Python MCP tools/list must retain studio_generate_3d schema for parity');
          assert.equal(pyMcp.callRes?.result?.isError, true, `Python MCP studio_generate_3d must set isError=true, got ${JSON.stringify(pyMcp.callRes)}`);
          const pyPayload = JSON.parse(pyMcp.callRes?.result?.content?.[0]?.text || '{}');
          assert.equal(pyPayload.code || pyPayload.error?.code, 'E_DISABLED', `Python MCP studio_generate_3d must return E_DISABLED, got ${JSON.stringify(pyPayload)}`);

          const pySrv = await runPythonLocalServerGenerateCheck({ serverPath: deps.serverPyPath });
          assert.equal(pySrv.unauthStatus, 401, `Local server.py unauthenticated POST /api/generate must return 401, got ${pySrv.unauthStatus}`);
          assert.equal(pySrv.authStatus, 503, `Local server.py POST /api/generate must return 503, got ${pySrv.authStatus}`);
          assert.equal(pySrv.authBody?.code || pySrv.authBody?.error?.code, 'E_DISABLED', `Local server.py POST /api/generate must return E_DISABLED, got ${JSON.stringify(pySrv.authBody)}`);
          assert.equal(pySrv.bridgeCalls, 0, 'Local server.py POST /api/generate must issue 0 bridge_hub calls');
        }

        // 5) Real Worker DO live parity check when running standalone (not mocked by mutation loader)
        if (!deps.skipRealWorker) {
          const env = await bootRealWorkerDO();
          try {
            const liveMcp = await fetch(`${env.baseUrl}/mcp?session=s_432_live`, {
              method: 'POST',
              headers: { authorization: 'Bearer tok_real_do_bridge_415', 'content-type': 'application/json' },
              body: JSON.stringify({
                jsonrpc: '2.0',
                id: 9,
                method: 'tools/call',
                params: { name: 'studio_generate_3d', arguments: { prompt: 'cube' } },
              }),
            });
            const liveJson = await liveMcp.json();
            assert.equal(liveJson.result?.isError, true, 'Real Worker DO MCP studio_generate_3d must set isError=true');
            const parsed = JSON.parse(liveJson.result?.content?.[0]?.text || '{}');
            assert.equal(parsed.code || parsed.error?.code, 'E_DISABLED');
          } finally {
            await env.close();
          }
        }
      },
    },
  ];
}

export async function runTrack432Suite(deps = {}) {
  const probes = createTrack432Probes(deps);
  let passed = 0;
  let failed = 0;
  const results = [];
  for (const probe of probes) {
    const t0 = Date.now();
    try {
      await withBoundedTimeout(probe.run(), 25000, `${probe.id} timed out`);
      passed += 1;
      const r = { id: probe.id, status: 'PASS', elapsedMs: Date.now() - t0, detail: 'OK' };
      results.push(r);
      console.log(`PASS  ${probe.id} (${r.elapsedMs}ms) — ${probe.name}`);
    } catch (err) {
      failed += 1;
      const isAssert = err instanceof assert.AssertionError || err?.code === 'ERR_ASSERTION';
      const status = isAssert ? 'FAIL' : 'ERROR';
      const r = { id: probe.id, status, elapsedMs: Date.now() - t0, detail: err?.message || String(err) };
      results.push(r);
      console.error(`${status.padEnd(5)} ${probe.id} (${r.elapsedMs}ms) — ${r.detail}`);
    }
  }
  console.log(`\nSUMMARY (4.3.2): total=${probes.length} PASS=${passed} FAIL=${failed}`);
  return { exitCode: failed === 0 ? 0 : 1, passed, failed, results };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const res = await runTrack432Suite();
  process.exit(res.exitCode);
}

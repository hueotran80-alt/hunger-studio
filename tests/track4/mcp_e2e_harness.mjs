/**
 * Shared E2E harness for Track 4 External MCP suites (Python stdio + Edge Miniflare DO + single Chromium).
 * Reused by tests/test_track41_parity_e2e.mjs and tests/test_track461_mcp_exit_gate.mjs.
 */
import assert from 'node:assert/strict';
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';

import { ROOT, PYTHON_BIN } from './test_helpers.mjs';
import { launchCdpBrowser, findChromeBinary } from '../helpers/chrome-cdp-harness.mjs';
import { bootRealWorkerDO } from '../test_track41_do_integration.mjs';

export async function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close((e) => (e ? reject(e) : resolve(port)));
    });
  });
}

export class StdioMcpClient {
  constructor(proc) {
    this.proc = proc;
    this.nextId = 1;
    this.pending = new Map();
    let buf = '';
    proc.stdout.setEncoding('utf8');
    proc.stdout.on('data', (chunk) => {
      buf += chunk;
      let idx;
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        let msg;
        try { msg = JSON.parse(line); } catch { continue; }
        if (msg.id && this.pending.has(msg.id)) {
          const entry = this.pending.get(msg.id);
          this.pending.delete(msg.id);
          clearTimeout(entry.timer);
          entry.resolve(msg);
        }
      }
    });
  }

  notify(method, params = {}) {
    this.proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
  }

  request(method, params = {}, timeoutMs = 45000) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Python MCP "${method}" timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  }

  async initialize(clientName = 'track4-e2e') {
    const init = await this.request('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: clientName, version: '1.0' },
    });
    assert.ok(init.result?.serverInfo?.name, 'Python MCP initialize missing serverInfo');
    this.notify('notifications/initialized', {});
    return init;
  }

  async callTool(name, args = {}, timeoutMs = 45000) {
    return this.request('tools/call', { name, arguments: args }, timeoutMs);
  }
}

export function createEdgeMcpClient({ baseUrl, token, session = 'default' }) {
  let nextId = 1;
  return {
    session,
    async rpc(method, params = {}, { overrideSession = session, overrideToken = token, rpcId = undefined } = {}) {
      const url = `${baseUrl}/mcp?session=${encodeURIComponent(overrideSession)}`;
      const headers = { 'content-type': 'application/json' };
      if (overrideToken !== null && overrideToken !== undefined) {
        headers.authorization = `Bearer ${overrideToken}`;
      }
      const id = rpcId !== undefined ? rpcId : nextId++;
      const res = await fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
      });
      const text = await res.text();
      let json = null;
      try { json = JSON.parse(text); } catch { /* raw text */ }
      return { status: res.status, headers: res.headers, json, rawText: text };
    },
    async callTool(name, args = {}, opts = {}) {
      const out = await this.rpc('tools/call', { name, arguments: args }, opts);
      assert.equal(out.status, 200, `Edge MCP tools/call(${name}) returned HTTP ${out.status}: ${out.rawText.slice(0, 200)}`);
      return out.json;
    },
  };
}

export async function attachEdgeBrowserSocket(cdp, { wsBaseUrl, session, token, globalKey = '__track4EdgeTestSocket' }) {
  const endpoint = new URL('/api/bridge/ws', wsBaseUrl);
  endpoint.searchParams.set('session', session);
  endpoint.searchParams.set('token', token);
  const ready = await cdp.evalAsync(`new Promise((resolve, reject) => {
    const ws = new WebSocket(${JSON.stringify(endpoint.href)});
    window[${JSON.stringify(globalKey)}] = ws;
    ws.onopen = () => ws.send(JSON.stringify({
      type: 'client_register', role: 'browser', client: 'test', session: ${JSON.stringify(session)}
    }));
    ws.onerror = () => reject(new Error('Local Edge browser socket could not connect'));
    ws.onmessage = async ({ data }) => {
      const req = JSON.parse(data);
      if (req.type === 'registered') return resolve(true);
      if (req.type === 'pong') return;
      await window.studioBridge.handleSocketMessage(ws, data);
    };
  })`, 10000);
  assert.equal(ready, true, `Edge browser socket did not register for session ${session}`);
}

export async function detachEdgeBrowserSocket(cdp, globalKey = '__track4EdgeTestSocket') {
  await cdp.evalAsync(`(() => {
    const ws = window[${JSON.stringify(globalKey)}];
    if (ws) { try { ws.close(); } catch {} }
    delete window[${JSON.stringify(globalKey)}];
  })()`).catch(() => {});
}

export async function clickConfirmButton(cdp, selector, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const rect = await cdp.evalAsync(`(() => {
      const btn = document.querySelector(${JSON.stringify(selector)});
      if (!btn) return null;
      const r = btn.getBoundingClientRect();
      return r.width > 0 && r.height > 0 ? { x: r.left + r.width / 2, y: r.top + r.height / 2 } : null;
    })()`);
    if (rect) {
      await cdp.call('Input.dispatchMouseEvent', { type: 'mousePressed', x: rect.x, y: rect.y, button: 'left', clickCount: 1 });
      await cdp.call('Input.dispatchMouseEvent', { type: 'mouseReleased', x: rect.x, y: rect.y, button: 'left', clickCount: 1 });
      return true;
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`Timed out waiting for confirm button ${selector}`);
}

export async function waitStudioReady(cdp, timeoutMs = 30000) {
  const bootState = await cdp.evalAsync(`(async () => {
    for (let i = 0; i < 160; i++) {
      if (window.app?.engine?._rendererReady && window.app?._advancedLoaded && window.app?.inspector?.contentBody?.dataset?.inspectorTabReady === 'true' && window.studioBridge?.ws?.readyState === 1 && window.commandRegistry?.snapshot().tools >= 50 && window.agent) {
        return { ok: true, backend: window.app.engine.renderer.backend.isWebGLBackend ? 'WebGL' : 'WebGPU' };
      }
      await new Promise(r => setTimeout(r, 150));
    }
    return { ok: false };
  })()`, timeoutMs);
  assert.equal(bootState?.ok, true, 'Headless Chrome Studio failed to initialize bridge & CommandRegistry');
  return bootState;
}

export async function captureBaselineSnapshot(cdp) {
  return cdp.evalAsync(`(async () => {
    const sm = window.sceneManager;
    const stateRes = await window.agent.observe.state();
    const timelineRes = await window.agent.timeline.status();
    const physicsRes = await window.agent.physics.status();
    const prefsRes = await window.agent.preferences.get();
    const lookdevRes = await window.agent.lookdev.read();
    const camPos = window.app.engine.camera.position;
    return {
      undoLen: sm.undoStack?.length ?? 0,
      redoLen: sm.redoStack?.length ?? 0,
      selectionLen: sm.getSelectedObjects().length,
      objectNames: sm.getAllObjects().map((o) => o.name).sort(),
      timelinePlaying: Boolean(timelineRes?.data?.playing),
      physicsRunning: Boolean(physicsRes?.data?.running),
      physicsBodies: physicsRes?.data?.bodyCount ?? 0,
      inspectorMode: prefsRes?.data?.inspectorMode ?? null,
      falseColor: Boolean(window.app?.preferredPathTraceTonemap === 'false_color'),
      lookdevOk: Boolean(lookdevRes?.ok),
      cameraPos: [Number(camPos.x.toFixed(2)), Number(camPos.y.toFixed(2)), Number(camPos.z.toFixed(2))],
      objectCount: stateRes?.data?.objectCount ?? 0,
    };
  })()`, 15000);
}

/**
 * Full page reload + clean localStorage/baseline verification between Python and Edge transport runs
 * while keeping a single Chromium process alive (RAM-friendly for 8GB hosts).
 */
export async function reloadAndVerifyCleanBaseline(cdp, pageUrl, initialBaseline = null) {
  await cdp.evalAsync(`(() => {
    if (window.app?.projectSession) {
      window.app.projectSession.saved = window.app.projectSession.revision;
      window.app.projectSession.cloudSaved = window.app.projectSession.revision;
    }
    try { localStorage.clear(); sessionStorage.clear(); } catch {}
    if (window.__track4EdgeTestSocket) { try { window.__track4EdgeTestSocket.close(); } catch {} delete window.__track4EdgeTestSocket; }
  })()`).catch(() => {});
  await cdp.call('Page.navigate', { url: 'about:blank' });
  await new Promise((r) => setTimeout(r, 120));
  await cdp.call('Page.navigate', { url: pageUrl });
  await waitStudioReady(cdp, 30000);

  const baseline = await captureBaselineSnapshot(cdp);
  assert.equal(baseline.redoLen, 0, `Baseline redo must be empty (${baseline.redoLen})`);
  assert.equal(baseline.timelinePlaying, false, 'Baseline timeline must be stopped');
  assert.equal(baseline.physicsRunning, false, 'Baseline physics must be stopped');
  assert.equal(baseline.physicsBodies, 0, `Baseline physics bodies must be 0 (${baseline.physicsBodies})`);
  assert.equal(baseline.falseColor, false, 'Baseline LookDev false_color must be off');
  assert.equal(baseline.lookdevOk, true, 'Baseline LookDev runtime must be readable');
  assert.equal(baseline.objectNames.some((n) => n.startsWith('Py_')), false, `Python objects leaked after reload: ${baseline.objectNames.join(', ')}`);
  if (initialBaseline) {
    assert.equal(baseline.undoLen, initialBaseline.undoLen, `History depth drifted after reload (${baseline.undoLen} vs ${initialBaseline.undoLen})`);
    assert.equal(baseline.selectionLen, initialBaseline.selectionLen, `Selection drifted after reload (${baseline.selectionLen} vs ${initialBaseline.selectionLen})`);
    assert.deepEqual(baseline.objectNames, initialBaseline.objectNames, 'Scene objects drifted after reload');
    assert.deepEqual(baseline.cameraPos, initialBaseline.cameraPos, 'Camera position drifted after reload');
    assert.equal(baseline.inspectorMode, initialBaseline.inspectorMode, 'Preferences inspectorMode drifted after reload');
  }
  return baseline;
}

export async function bootStudioE2E({ token = 'tok_track4_e2e', swiftshader = null } = {}) {
  const chromeBin = findChromeBinary();
  if (!chromeBin) throw new Error('Chrome binary not found; cannot run Track 4 Chrome E2E');

  const httpPort = await getFreePort();
  const wsPort = await getFreePort();
  const baseUrl = `http://127.0.0.1:${httpPort}`;
  const pageUrl = `${baseUrl}/?token=${token}`;

  const srvProc = spawn(PYTHON_BIN, ['server.py', '--host', '127.0.0.1', '--port', String(httpPort), '--ws-port', String(wsPort)], {
    cwd: ROOT,
    env: { ...process.env, STUDIO_TOKEN: token, STUDIO_WS_ALLOWED_PORTS: String(httpPort) },
    stdio: ['ignore', 'ignore', 'pipe'],
  });

  let mcpProc = null;
  let cdp = null;
  let edge = null;
  const close = async () => {
    if (mcpProc && !mcpProc.killed) mcpProc.kill('SIGTERM');
    await cdp?.close().catch(() => {});
    if (srvProc && !srvProc.killed) srvProc.kill('SIGTERM');
    await edge?.close().catch(() => {});
  };

  try {
    let healthy = false;
    for (let i = 0; i < 60; i += 1) {
      try {
        const r = await fetch(`${baseUrl}/healthz`);
        if (r.ok) { healthy = true; break; }
      } catch { /* retry */ }
      await new Promise((r) => setTimeout(r, 150));
    }
    assert.equal(healthy, true, 'server.py did not become healthy');

    edge = await bootRealWorkerDO({ token });
    const softwareGpu = swiftshader !== null
      ? Boolean(swiftshader)
      : (process.argv.includes('--swiftshader') || process.env.STUDIO_FORCE_SWIFTSHADER === '1');
    cdp = await launchCdpBrowser({
      chromeBin,
      webgpu: !softwareGpu,
      extraArgs: softwareGpu
        ? ['--enable-unsafe-swiftshader', '--use-gl=angle', '--use-angle=swiftshader', '--ignore-gpu-blocklist']
        : [],
    });
    await cdp.call('Page.enable');
    await cdp.call('Runtime.enable');
    await cdp.call('Page.navigate', { url: pageUrl });
    const bootState = await waitStudioReady(cdp, 30000);

    mcpProc = spawn(PYTHON_BIN, [path.join(ROOT, 'studio_mcp.py')], {
      cwd: ROOT,
      env: { ...process.env, STUDIO_SERVER_URL: baseUrl, STUDIO_TOKEN: token },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const pyMcp = new StdioMcpClient(mcpProc);

    return { token, httpPort, wsPort, baseUrl, pageUrl, bootState, srvProc, mcpProc, pyMcp, cdp, edge, close };
  } catch (err) {
    await close();
    throw err;
  }
}

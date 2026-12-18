import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { ROOT } from './test_helpers.mjs';

// Hold only the addon load. Both cancellation and completion must go through
// the actual MCP client, HTTP bridge and WebSocket, never a CDP cancel call.
export async function verifyCancellation({ cdp, pyMcp, edgeCall, url, token }) {
  for (const python of [false, true]) {
    const id = python ? pyMcp.nextId++ : 429;
    const file = path.join(ROOT, '.cancel-' + crypto.randomUUID() + '.glb');
    const args = { format: 'glb', compression: 'none' };
    await cdp.evalAsync(`(() => {
      const exp = window.exporter;
      const load = exp._loadAddon;
      let enter, release;
      const entered = new Promise(resolve => { enter = resolve; });
      const held = new Promise(resolve => { release = resolve; });
      window.__track429Gate = { entered, release, load };
      exp._loadAddon = async function (...args) {
        const active = [...window.studioBridge._activeRequests.values()];
        enter(active.length === 1 ? active[0].ctx : null);
        await held;
        return load.apply(this, args);
      };
    })()`);
    let inFlight;
    try {
      if (python) {
        pyMcp.proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call',
          params: { name: 'studio_export_model', arguments: { ...args, save_path: file } } }) + '\n');
      } else inFlight = edgeCall(args);
      assert.equal(await cdp.evalAsync('window.__track429Gate.entered.then(ctx => !!ctx && !ctx.signal.aborted)', 10000), true);
      const method = 'notifications/cancelled', params = { requestId: id, reason: 'caller cancelled' };
      if (python) {
        pyMcp.notify(method, params);
        await pyMcp.request('ping');
      } else {
        const res = await fetch(url, { method: 'POST',
          headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', method, params }) });
        assert.equal(res.status, 202);
        const stopped = await inFlight;
        assert.equal(stopped.isError, true);
        assert.equal(JSON.parse(stopped.content[0].text).error.code, 'E_CANCELLED');
      }
      const stopped = await cdp.evalAsync(`(async () => {
        const ctx = await window.__track429Gate.entered;
        for (let i = 0; i < 200; i++) {
          if (ctx.signal.aborted && !window.studioBridge._activeRequests.size) return true;
          await new Promise(resolve => setTimeout(resolve, 20));
        }
        return false;
      })()`, 10000);
      assert.ok(stopped, (python ? 'Python' : 'Edge') + ' did not stop Chrome before addon release');
    } finally {
      await cdp.evalAsync(`(() => {
        const gate = window.__track429Gate;
        window.exporter._loadAddon = gate.load;
        gate.release();
        delete window.__track429Gate;
      })()`);
      await inFlight?.catch(() => {});
      try { assert.equal(fs.existsSync(file), false); }
      finally { fs.rmSync(file, { force: true }); }
    }
  }
}

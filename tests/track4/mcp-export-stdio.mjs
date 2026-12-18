/** Run production Python MCP stdio against a test-owned HTTP loopback. */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { createInterface } from 'node:readline';
import { ROOT, PYTHON_BIN } from './test_helpers.mjs';

export const exportTool = args => ({ name: 'studio_export_model', arguments: args });

export async function pythonStdio(t, backend) {
  // Only replace the downstream bridge, not FastMCP, its schema or its validator.
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    if (req.url === '/api/export/cancel') return res.end(JSON.stringify({ success: true }));
    assert.equal(req.url, '/api/export');
    res.end(JSON.stringify(await backend(JSON.parse(body), res)));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const child = spawn(PYTHON_BIN, ['-B', 'studio_mcp.py'], {
    cwd: ROOT,
    env: { ...process.env, STUDIO_TOKEN: 'dg-local', NO_PROXY: '127.0.0.1', no_proxy: '127.0.0.1',
      STUDIO_SERVER_URL: 'http://127.0.0.1:' + server.address().port },
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  const lines = createInterface({ input: child.stdout });
  const stream = lines[Symbol.asyncIterator]();
  t.after(() => { lines.close(); child.kill(); });
  const responses = [];
  lines.on('line', line => responses.push(JSON.parse(line)));
  let id = 0;
  const send = msg => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n');
  async function request(method, params) {
    send({ method, params, id: ++id });
    for (;;) {
      const line = await stream.next();
      assert.ok(!line.done, 'MCP closed before response');
      const msg = JSON.parse(line.value);
      if (msg.id === id) return msg;
    }
  }
  const init = await request('initialize', { protocolVersion: '2024-11-05', capabilities: {},
    clientInfo: { name: 'dg-test', version: '1' } });
  assert.ok(init.result?.capabilities?.tools);
  send({ method: 'notifications/initialized' });
  return Object.assign(args => request('tools/call', exportTool(args)), {
    responses,
    begin(args) {
      send({ method: 'tools/call', params: exportTool(args), id: ++id });
      return id;
    },
    async cancelAndPing(requestId) {
      send({ method: 'notifications/cancelled', params: { requestId, reason: 'stopped by caller' } });
      assert.ok((await request('ping', {})).result);
    },
    async drain() {
      const closed = once(child, 'close');
      child.stdin.end();
      assert.equal((await closed)[0], 0);
    },
  });
}

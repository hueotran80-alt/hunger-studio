/**
 * Track 4.1.9A RED Regressions — Real Python stdio tools/list vs Real Edge/DO HTTP tools/list
 * canonical inputSchema parity + explicit transport exception validation + behavior parity [P1].
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import path from 'node:path';

import * as catalogMod from '../js/agent/mcp-catalog.js';
import { bootRealWorkerDO } from './test_track41_do_integration.mjs';
import { ROOT, PYTHON_BIN } from './track4/test_helpers.mjs';

let passed = 0;
async function test(name, fn) {
  try {
    await fn();
    console.log(`ok   ${name}`);
    passed++;
  } catch (err) {
    console.error(`FAIL ${name}\n${err?.stack || err}`);
    process.exitCode = 1;
  }
}

function canonicalizeSchema(node, { omitProps = [] } = {}, isRootProps = false) {
  if (Array.isArray(node)) return node.map((x) => canonicalizeSchema(x));
  if (!node || typeof node !== 'object') return node;
  const out = {};
  const omit = new Set(isRootProps ? omitProps : []);
  for (const key of Object.keys(node).sort()) {
    if (key === 'title' || key === 'description' || key === '$schema') continue;
    if (omit.has(key)) continue;
    if (key === 'properties' && node.properties && typeof node.properties === 'object') {
      out.properties = canonicalizeSchema(node.properties, { omitProps }, true);
    } else if (key === 'required' && Array.isArray(node.required)) {
      out.required = [...node.required].filter((r) => !omit.has(r)).sort();
    } else if (key === 'additionalProperties' && node.additionalProperties === true) {
      continue; // Pydantic adds explicit additionalProperties:true on unconstrained dicts
    } else {
      out[key] = canonicalizeSchema(node[key]);
    }
  }
  if (Array.isArray(out.required) && out.required.length === 0) delete out.required;
  return out;
}

async function fetchPythonToolsAndCall(agentUrl, paintArgs) {
  const proc = spawn(PYTHON_BIN, [path.join(ROOT, 'studio_mcp.py')], {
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
    } catch { /* ignore */ }
  });
  const rpc = (method, params = {}, id) => new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`Python stdio MCP timeout on ${method}`)), 8000);
    pending.set(id, (msg) => { clearTimeout(t); resolve(msg); });
    proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });

  try {
    await rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'parity', version: '1.0' } }, 1);
    proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
    const listRes = await rpc('tools/list', {}, 2);
    const paintRes = paintArgs
      ? await rpc('tools/call', { name: 'studio_paint_control', arguments: paintArgs }, 3)
      : null;
    return { tools: listRes.result?.tools || [], paintRes };
  } finally {
    rl.close();
    proc.kill('SIGTERM');
    await new Promise((r) => proc.once('exit', r));
  }
}

await test('4.1.9F #7: Real Python stdio tools/list matches Real Edge DO tools/list deeply across all schemas & explicit local exceptions', async () => {
  const env = await bootRealWorkerDO();
  try {
    const edgeRes = await fetch(`${env.baseUrl}/mcp?session=s_parity`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer tok_real_do_bridge_415' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    });
    const edgeJson = await edgeRes.json();
    const edgeTools = edgeJson.result?.tools || [];
    const { tools: pyTools } = await fetchPythonToolsAndCall(env.baseUrl, null);

    assert.equal(pyTools.length, edgeTools.length);
    const byEdge = new Map(edgeTools.map((t) => [t.name, t]));
    const byPy = new Map(pyTools.map((t) => [t.name, t]));

    const getExceptions = typeof catalogMod.getTransportSchemaExceptions === 'function'
      ? catalogMod.getTransportSchemaExceptions
      : () => ({ studio_inspect_visual: { localOnlyProperties: ['ref_image_path', 'save_path'] } });
    const exceptions = getExceptions();
    assert.ok(typeof catalogMod.getTransportSchemaExceptions === 'function', 'mcp-catalog must export getTransportSchemaExceptions()');

    const mismatches = [];
    for (const name of byEdge.keys()) {
      const pyT = byPy.get(name);
      const edT = byEdge.get(name);
      assert.ok(pyT, `Missing tool in Python MCP: ${name}`);

      const localOnly = exceptions[name]?.localOnlyProperties || [];
      const pyPropNames = Object.keys(pyT.inputSchema?.properties || {});
      for (const exProp of localOnly) {
        assert.ok(pyPropNames.includes(exProp), `Declared localOnly property "${exProp}" missing in Python ${name}`);
        assert.ok(!(exProp in (edT.inputSchema?.properties || {})), `localOnly property "${exProp}" should not appear in remote Edge ${name}`);
      }

      const normPy = canonicalizeSchema(pyT.inputSchema, { omitProps: localOnly });
      const normEdge = canonicalizeSchema(edT.inputSchema);
      try {
        assert.deepEqual(normPy, normEdge);
      } catch (err) {
        mismatches.push(`${name}: ${err.message}`);
      }
    }
    assert.deepEqual(mismatches, [], `Schema parity mismatches across transports:\n${mismatches.join('\n')}`);
  } finally {
    await env.close();
  }
});

await test('4.1.9F #7b: studio_paint_control missing agent_id fails schema/input validation consistently on both Python & Edge MCP', async () => {
  const env = await bootRealWorkerDO();
  try {
    const edgeErrRes = await fetch(`${env.baseUrl}/mcp?session=s_parity`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer tok_real_do_bridge_415' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'studio_paint_control', arguments: {} } }),
    });
    const edgeErr = await edgeErrRes.json();
    assert.equal(edgeErr.result?.isError, true, 'Edge MCP must reject studio_paint_control without agent_id');

    const { paintRes: pyErr } = await fetchPythonToolsAndCall(env.baseUrl, {});
    assert.equal(pyErr?.result?.isError, true, 'Python MCP must reject studio_paint_control without agent_id');
  } finally {
    await env.close();
  }
});

console.log(`\n${passed} TRACK 4.1.9 MCP PARITY TESTS PASSED`);

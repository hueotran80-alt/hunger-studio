#!/usr/bin/env node
/**
 * Track 4.5B Causal Mutation Gate (15 independent ESM mutations).
 * Verifies exact causal FAIL (rejecting survivor, 0-hit, TypeError/ERROR crash).
 */
import assert from 'node:assert/strict';
import { createTrack45bProbes } from './test_track45b_shader_paint_bake.mjs';
import { disposeMutationLoader, withMutatedEsmCase } from './track4/esm_mutation_loader.mjs';
import { withBoundedTimeout } from './track4/track430_harness.mjs';

const MUTATABLE_SUFFIXES = Object.freeze([
  '/js/agent/agent-api.js',
  '/js/agent/agent-core.js',
  '/js/agent/agent-shader.js',
  '/js/agent/agent-paint-bake.js',
  '/js/core/shader-graph.js',
  '/js/core/shader-compiler-three.js',
  '/js/core/paint-layers.js',
  '/js/render/texture-baker.js',
  '/cloudflare/mcp-endpoint.js',
]);

async function load45bMutatedDeps(importMut) {
  const [apiMod, shaderGraphMod, paintMod, bakerMod, mcpMod] = await Promise.all([
    importMut('js/agent/agent-api.js'),
    importMut('js/core/shader-graph.js'),
    importMut('js/core/paint-layers.js'),
    importMut('js/render/texture-baker.js'),
    importMut('cloudflare/mcp-endpoint.js'),
  ]);
  return {
    createAgent: apiMod.createAgent,
    getShaderGraphForMaterial: shaderGraphMod.getShaderGraphForMaterial,
    getPaintLayerStack: paintMod.getPaintLayerStack,
    PaintLayerStack: paintMod.PaintLayerStack,
    bakeMeshTexture: bakerMod.bakeMeshTexture,
    invokeEdgeMcp: async (toolName, args = {}) => {
      const dispatched = [];
      const env = {
        BRIDGE_HUB: {
          getByName: () => ({
            fetch: async (req) => {
              const body = await req.json();
              dispatched.push(body);
              return Response.json({ ok: true, data: {} });
            },
          }),
        },
      };
      const req = new Request('https://hunger.example/mcp?session=mut45b', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-studio-token': 'tok' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: toolName, arguments: args } }),
      });
      const res = await mcpMod.handleMcpEndpoint(req, env, new URL(req.url));
      const text = await res.text();
      const json = JSON.parse(text);
      if (json.error || json.result?.isError) {
        throw new Error(`Invalid JSON-RPC / MCP error response: ${text.slice(0, 200)}`);
      }
      return { res, json, dispatched };
    },
  };
}

function esm(id, targetFile, targetProbe, reason, anchor, replace) {
  return Object.freeze({ id, targetFile, targetProbe, reason, anchor, replace });
}

const MUTATIONS = [
  esm('M-45B-01', 'js/core/shader-graph.js', 'RUST-PERF-45B', /shader\.bakeTextures must use rust-wasm node_vm backend/,
    /const strip = evalShaderGridRowsInWasm\(prog\.ops, prog\.consts, size, size, y0, y1\);/,
    (hit) => `const strip = ((${hit}), null);`),

  esm('M-45B-02', 'js/core/paint-layers.js', 'RUST-PERF-45B', /PaintLayerStack\.compositeSlot must use rust-wasm backend/,
    /const ok = compositePaintLayerInWasm\(out, src, mask, nPix, op, mode\);/,
    (hit) => `const ok = ((${hit}), false);`),

  esm('M-45B-03', 'js/core/paint-layers.js', 'RUST-PERF-45B', /PaintLayerStack\.strokeLayer must use rust-wasm backend/,
    /const wasmTouched = strokePaintCapsuleInWasm\(layer\.data, layer\.width, layer\.height, strokeOpts\);/,
    (hit) => `const wasmTouched = ((${hit}), null);`),

  esm('M-45B-04', 'js/core/paint-layers.js', 'RUST-PERF-45B', /heightToNormalSlot must use rust-wasm backend/,
    /const wasmNorm = heightToNormalInWasm\(srcData, srcSlot\.width, srcSlot\.height, strength, invertY\);/,
    (hit) => `const wasmNorm = ((${hit}), null);`),

  esm('M-45B-05', 'js/core/shader-graph.js', 'SHD-01', /shader\.connect must reject cyclic DAG edges/,
    /if \(cur === targetNodeId\) return true;/,
    (hit) => `if (cur === targetNodeId) return ((${hit}), false);`),

  esm('M-45B-06', 'js/agent/agent-shader.js', 'SHD-01', /shader\.create readOnly must return E_PERMISSION/,
    /if \(reqCtx\.execCtx\?\.readOnly\) \{\n\s*throw new AgentError\('E_PERMISSION', `readOnly context forbids mutating shader graph \("\$\{toolId\}"\)\.`.+?\);\n\s*\}/,
    (hit) => `if (reqCtx.execCtx?.readOnly) { (${hit}); }`),

  esm('M-45B-07', 'js/agent/agent-core.js', 'SHD-01', /1-step Undo of shader\.clear must restore ShaderGraph/,
    /if \(\(t\.shaderGraph \?\? null\) !== \(o\.shaderGraph \?\? null\)\) \{/,
    (hit) => `if ((${hit}, false) && (t.shaderGraph ?? null) !== (o.shaderGraph ?? null)) {`),

  esm('M-45B-08', 'js/agent/agent-core.js', 'PNT-01', /1-step Undo of paintLayer\.stroke must restore pre-stroke pixels/,
    /if \(\(t\.paintStackRev \?\? -1\) !== \(o\.paintStackRev \?\? -1\)\) \{/,
    (hit) => `if ((${hit}, false) && (t.paintStackRev ?? -1) !== (o.paintStackRev ?? -1)) {`),

  esm('M-45B-09', 'js/agent/agent-paint-bake.js', 'PNT-01', /paintLayer\.addLayer readOnly must return E_PERMISSION/,
    /if \(reqCtx\.execCtx\?\.readOnly\) \{\n\s*throw new AgentError\('E_PERMISSION', `readOnly context forbids mutating scene \("\$\{toolId\}"\)\.`.+?\);\n\s*\}/,
    (hit) => `if (reqCtx.execCtx?.readOnly) { (${hit}); }`),

  esm('M-45B-10', 'js/render/texture-baker.js', 'BAKE-01', /bake\.map with missing uvChannel=1 must fail/,
    /const uvName = uvAttrNameForChannel\(options\.uvChannel \?\? 0\);/,
    (hit) => `const uvName = ((${hit}), 'uv');`),

  esm('M-45B-11', 'js/render/texture-baker.js', 'BAKE-01', /High-to-low cage normal must transfer tilt/,
    /const effectiveCage = highPolyMesh && !\(cageOffset > 0\) \? 0\.25 : cageOffset;/,
    (hit) => `const effectiveCage = ((${hit}), 0);`),

  esm('M-45B-12', 'js/render/texture-baker.js', 'BAKE-01', /Mid-bake abort must stop immediately after chunk 1|Mid-bake AbortSignal/,
    /if \(signal\?\.aborted\) throw makeBakeAbortError\(signal\);\n\s*parts\.push\(main\.bakeRows\(tasks\[i\]\)\);/,
    (hit) => `if ((${hit}, false) && signal?.aborted) throw makeBakeAbortError(signal);\n        parts.push(main.bakeRows(tasks[i]));`),

  esm('M-45B-13', 'cloudflare/mcp-endpoint.js', 'PARITY-45B', /Python and Edge MCP dispatch payloads must match 1-to-1/,
    /const merged = Object\.keys\(pObj\)\.length \? \{ \.\.\.opts, props: pObj \} : \{ \.\.\.opts \};/,
    (hit) => `const merged = ((${hit}), { ...opts });`),

  esm('M-45B-14', 'cloudflare/mcp-endpoint.js', 'PARITY-45B', /Edge must reject invalid studio_paint_layers/,
    /if \(payload\.toIndex !== undefined && payload\.toIndex !== null\) requireStrictInt\(payload\.toIndex, 'options\.toIndex', 0\);/,
    (hit) => `if (payload.toIndex !== undefined && payload.toIndex !== null) { (${hit}); }`),

  esm('M-45B-15', 'cloudflare/mcp-endpoint.js', 'PARITY-45B', /Python and Edge MCP dispatch payloads must match 1-to-1/,
    /commandPayload = \{ action: 'agent', method: 'bake\.batch', args: \[payload\] \};/,
    (hit) => `commandPayload = ((${hit}), { action: 'agent', method: 'bake.map', args: [payload] });`),
];

async function runSingleProbe(targetId, deps = {}) {
  const probe = createTrack45bProbes(deps).find((p) => p.id === targetId);
  assert.ok(probe, `Missing probe ${targetId}`);
  try {
    await withBoundedTimeout(probe.run(), 40000, `mutation:${targetId} timed out`);
    return { status: 'PASS', detail: 'OK' };
  } catch (err) {
    const isAssert = err instanceof assert.AssertionError || err?.code === 'ERR_ASSERTION';
    return { status: isAssert ? 'FAIL' : 'ERROR', detail: err?.message || String(err) };
  }
}

let killed = 0;
try {
  for (const probeId of [...new Set(MUTATIONS.map((m) => m.targetProbe))]) {
    const clean = await runSingleProbe(probeId);
    assert.equal(clean.status, 'PASS', `Clean baseline ${probeId} failed: ${clean.detail}`);
  }

  for (const spec of MUTATIONS) {
    let hits = 0;
    const result = await withMutatedEsmCase(
      spec,
      async ({ deps, getActivationCount }) => {
        const r = await runSingleProbe(spec.targetProbe, deps);
        hits = getActivationCount();
        return r;
      },
      { mutatableSuffixes: MUTATABLE_SUFFIXES, loadDeps: load45bMutatedDeps },
    );
    assert.ok(hits >= 1, `${spec.id}: mutant had 0 execution hits`);
    assert.equal(result.status, 'FAIL', `${spec.id}: expected causal FAIL, got ${result.status} (${result.detail})`);
    assert.ok(!/TypeError|ReferenceError|SyntaxError/.test(result.detail), `${spec.id}: crash is not valid kill: ${result.detail}`);
    assert.match(result.detail, spec.reason, `${spec.id}: FAIL reason mismatch: ${result.detail}`);
    killed += 1;
    console.log(`${spec.id}  ${spec.targetProbe}  hits=${hits} PASS -> FAIL | ${result.detail.slice(0, 110)}`);
  }

  assert.equal(killed, MUTATIONS.length, `Expected ${MUTATIONS.length}/${MUTATIONS.length} killed, got ${killed}`);
  console.log(`\nok   Track 4.5B Mutation Gate: ${killed}/${MUTATIONS.length} KILLED (100% causal).`);
} finally {
  disposeMutationLoader();
}

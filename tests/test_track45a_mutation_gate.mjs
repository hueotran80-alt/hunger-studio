#!/usr/bin/env node
/**
 * Track 4.5A Causal Mutation Gate (15 independent ESM mutations).
 * Verifies exact causal FAIL (rejecting survivor, 0-hit, TypeError/ERROR crash).
 */
import assert from 'node:assert/strict';
import { createTrack45aProbes } from './test_track45a_modeling_cad_uv.mjs';
import { disposeMutationLoader, withMutatedEsmCase } from './track4/esm_mutation_loader.mjs';
import { withBoundedTimeout } from './track4/track430_harness.mjs';

const MUTATABLE_SUFFIXES = Object.freeze([
  '/js/agent/agent-api.js',
  '/js/agent/agent-core.js',
  '/js/agent/agent-cad.js',
  '/js/agent/agent-uv-decal.js',
  '/js/agent/agent-edit.js',
  '/js/core/cad-occt-client.js',
  '/js/core/geometry/uv-unwrap.js',
  '/js/workers/cad-occt-worker.js',
  '/cloudflare/mcp-endpoint.js',
]);

async function load45aMutatedDeps(importMut) {
  const [apiMod, cadClientMod, uvUnwrapMod, mcpMod] = await Promise.all([
    importMut('js/agent/agent-api.js'),
    importMut('js/core/cad-occt-client.js'),
    importMut('js/core/geometry/uv-unwrap.js'),
    importMut('cloudflare/mcp-endpoint.js'),
  ]);
  return {
    createAgent: apiMod.createAgent,
    terminateOcctWorker: cadClientMod.terminateOcctWorker,
    unwrapMeshLSCM: uvUnwrapMod.unwrapMeshLSCM,
    workerImport: () => importMut('js/workers/cad-occt-worker.js'),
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
      const req = new Request('https://hunger.example/mcp?session=mut45a', {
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
  esm('M-45A-01', 'js/workers/cad-occt-worker.js', 'CAD-01', /Filleted 2x2x2 box volume must be < 7\.9/,
    /edgeHandles = kernel\.getSubShapes\(shape, 'edge'\);/,
    (hit) => `edgeHandles = (${hit}, []);`),

  esm('M-45A-02', 'js/workers/cad-occt-worker.js', 'CAD-01', /Expected exactly 4 Z-axis edges/,
    /const score = \(subType === 'edge' \|\| !signedAxis\) \? Math\.abs\(dot\) : dot;\n\s*if \(score < cosTol - 1e-9\) continue;/,
    (hit) => `const score = (subType === 'edge' || !signedAxis) ? Math.abs(dot) : dot; if ((${hit}, false) && score < cosTol - 1e-9) continue;`),

  esm('M-45A-03', 'js/agent/agent-cad.js', 'CAD-01', /readOnly cad\.primitive must NOT invoke OCCT Worker/,
    /if \(reqCtx\.execCtx\?\.readOnly\) \{\n\s*throw new AgentError\('E_PERMISSION', `readOnly context forbids mutating scene \("\$\{toolId\}"\)\.`.+?\);\n\s*\}/,
    (hit) => `if (reqCtx.execCtx?.readOnly) { (${hit}); }`),

  esm('M-45A-04', 'js/agent/agent-uv-decal.js', 'UV-01', /uv\.unwrap\(xatlas\) failed|xatlas/,
    /if \(method === 'xatlas'\) \{/,
    (hit) => `if ((${hit}, false) && method === 'xatlas') {`),

  esm('M-45A-05', 'js/agent/agent-uv-decal.js', 'UV-01', /original uv0 must be preserved when unwrapping channel 1/,
    /if \(hadOrigUv0 && outGeom\.hasAttribute\('__uv0_stash'\)\) \{/,
    (hit) => `if ((${hit}, false) && hadOrigUv0) {`),

  esm('M-45A-06', 'js/agent/agent-uv-decal.js', 'UV-01', /uv\.diagnose must detect 1 flipped UV triangle/,
    /if \(wasmMetrics\) return wasmMetrics;/,
    (hit) => `if (wasmMetrics) { (${hit}); return { ...wasmMetrics, flippedTriangles: 0 }; }`),

  esm('M-45A-07', 'js/agent/agent-edit.js', 'MOD-01', /edit\.select semantic face region must use rust-wasm/,
    /if \(em\.selectionMode === 'face' && posAttr && !forceJs\) \{/,
    (hit) => `if ((${hit}, false) && em.selectionMode === 'face') {`),

  esm('M-45A-08', 'js/agent/agent-core.js', 'MOD-02', /Undo of modifier\.bake must restore modifierStack count to 3/,
    /if \(t\.modifierStack !== null && t\.modifierStack !== undefined\) o\.userData\.modifierStack = JSON\.parse\(t\.modifierStack\);\n\s*else delete o\.userData\.modifierStack;/,
    (hit) => `(${hit});`),

  esm('M-45A-09', 'js/agent/agent-edit.js', 'MOD-01', /edit\.enter must fail closed under readOnly=true/,
    /if \(reqCtx\.execCtx\?\.readOnly\) \{\n\s*throw new AgentError\('E_PERMISSION', `readOnly context forbids mutating scene \("\$\{toolId\}"\)\.`.+?\);\n\s*\}/,
    (hit) => `if (reqCtx.execCtx?.readOnly) { (${hit}); }`),

  esm('M-45A-10', 'js/workers/cad-occt-worker.js', 'CAD-01', /Expected holed plate volume 18\.0/,
    /const holed = kernel\.addHolesInFace\(face, holeWires\);/,
    (hit) => `const holed = ((${hit}), kernel.copy(face));`),

  esm('M-45A-11', 'cloudflare/mcp-endpoint.js', 'PARITY-45A', /Python and Edge MCP dispatch payloads must match 1-to-1/,
    /if \(act === 'boolean' && !\('targetId' in payload\)\) payload\.targetId = aid;/,
    (hit) => `if ((${hit}, false) && act === 'boolean') payload.targetId = aid;`),

  esm('M-45A-12', 'cloudflare/mcp-endpoint.js', 'PARITY-45A', /Python and Edge MCP dispatch payloads must match 1-to-1/,
    /else if \(m === 'diagnose'\) \{\n\s*commandPayload = \{ action: 'agent', method: 'uv\.diagnose', args: \[aid, opts\] \};/,
    (hit) => `else if (m === 'diagnose') { (${hit}); commandPayload = { action: 'agent', method: 'uv.list', args: [aid] };`),

  esm('M-45A-13', 'js/agent/agent-uv-decal.js', 'RUST-PERF-01', /uv\.diagnose must use rust-wasm backend/,
    /if \(!forceJs && isMeshKernelReady\(\)\) \{\n\s*const wasmMetrics = diagnoseUVInWasm\(/,
    (hit) => `if ((${hit}, false) && !forceJs && isMeshKernelReady()) { const wasmMetrics = diagnoseUVInWasm(`),

  esm('M-45A-14', 'js/agent/agent-uv-decal.js', 'RUST-PERF-01', /uv\.selectRegion must use rust-wasm backend/,
    /if \(!forceJs && !region\.forceJs && wasmDescriptor && isMeshKernelReady\(\)\) \{/,
    (hit) => `if ((${hit}, false) && !forceJs && !region.forceJs && wasmDescriptor && isMeshKernelReady()) {`),

  esm('M-45A-15', 'js/core/geometry/uv-unwrap.js', 'UV-01', /LSCM must run through rust-wasm solver/,
    /if \(wasmSolved\) return \{ \.\.\.wasmSolved, accelBackend: 'rust-wasm' \};/,
    (hit) => `if ((${hit}, false) && wasmSolved) return { ...wasmSolved, accelBackend: 'rust-wasm' };`),
];

async function runSingleProbe(targetId, deps = {}) {
  const probe = createTrack45aProbes(deps).find((p) => p.id === targetId);
  assert.ok(probe, `Missing probe ${targetId}`);
  try {
    await withBoundedTimeout(probe.run(), 35000, `mutation:${targetId} timed out`);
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
      { mutatableSuffixes: MUTATABLE_SUFFIXES, loadDeps: load45aMutatedDeps },
    );
    assert.ok(hits >= 1, `${spec.id}: mutant had 0 execution hits`);
    assert.equal(result.status, 'FAIL', `${spec.id}: expected causal FAIL, got ${result.status} (${result.detail})`);
    assert.ok(!/TypeError|ReferenceError|SyntaxError/.test(result.detail), `${spec.id}: crash is not valid kill: ${result.detail}`);
    assert.match(result.detail, spec.reason, `${spec.id}: FAIL reason mismatch: ${result.detail}`);
    killed += 1;
    console.log(`${spec.id}  ${spec.targetProbe}  hits=${hits} PASS -> FAIL | ${result.detail.slice(0, 110)}`);
  }

  assert.equal(killed, MUTATIONS.length, `Expected ${MUTATIONS.length}/${MUTATIONS.length} killed, got ${killed}`);
  console.log(`\nok   Track 4.5A Mutation Gate: ${killed}/${MUTATIONS.length} KILLED (100% causal).`);
} finally {
  disposeMutationLoader();
}

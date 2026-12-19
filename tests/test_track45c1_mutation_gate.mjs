#!/usr/bin/env node
/**
 * Track 4.5C-1 Causal Mutation Gate (12 independent ESM mutations).
 * Verifies exact causal FAIL (rejecting survivor, 0-hit, TypeError/ERROR crash).
 */
import assert from 'node:assert/strict';
import { createTrack45c1Probes } from './test_track45c1_timeline_physics.mjs';
import { disposeMutationLoader, withMutatedEsmCase } from './track4/esm_mutation_loader.mjs';
import { withBoundedTimeout } from './track4/track430_harness.mjs';

const MUTATABLE_SUFFIXES = Object.freeze([
  '/js/agent/agent-api.js',
  '/js/agent/agent-core.js',
  '/js/agent/agent-timeline.js',
  '/js/agent/agent-physics.js',
  '/js/agent/agent-validators.js',
  '/js/simulation/simulation-manager.js',
  '/cloudflare/mcp-motion-dispatch.js',
  '/cloudflare/mcp-endpoint.js',
]);

async function load45c1MutatedDeps(importMut) {
  const [apiMod, simMod, mcpMod] = await Promise.all([
    importMut('js/agent/agent-api.js'),
    importMut('js/simulation/simulation-manager.js'),
    importMut('cloudflare/mcp-endpoint.js'),
  ]);
  return {
    createAgent: apiMod.createAgent,
    SimulationManager: simMod.SimulationManager,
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
      const req = new Request('https://hunger.example/mcp?session=mut45c1', {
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
  esm('M-45C1-01', 'js/agent/agent-timeline.js', 'RUST-PERF-45C1', /timeline\.evalCurve must use rust-wasm backend/,
    /const wasmOut = evalFCurveBatchInWasm\(kFrames, kVals, kInterpCodes, kHandles, queryFrames, extrap\);/,
    (hit) => `const wasmOut = ((${hit}), null);`),

  esm('M-45C1-02', 'js/agent/agent-timeline.js', 'RUST-PERF-45C1', /timeline\.simplifyCurve must use rust-wasm backend/,
    /const wasmRes = simplifyFCurveRdpInWasm\(frames, values, tolerance\);/,
    (hit) => `const wasmRes = ((${hit}), null);`),

  esm('M-45C1-03', 'js/agent/agent-timeline.js', 'TL-01', /timeline\.insertKeyframe readOnly must return E_PERMISSION/,
    /assertWritable\(reqCtx, 'timeline\.insertKeyframe', 'timeline'\);/,
    (hit) => `void (${hit}, 0);`),

  esm('M-45C1-04', 'js/agent/agent-timeline.js', 'TL-01', /timeline\.manageDriver must reject unsafe driver expression/,
    /try \{ tl\.validateDriverExpression\(expr\); \}/,
    (hit) => `if ((${hit}, false)) { tl.validateDriverExpression(expr); } else try { void expr; }`),

  esm('M-45C1-05', 'js/agent/agent-core.js', 'TL-01', /1-step Undo must revert timeline\.insertKeyframe|1-step Undo of timeline\.simplifyCurve must restore original keyframes|Explicit tx\.rollback must revert nested timeline keyframes/,
    /if \(tl && d\.timeline\[side\]\) this\._restoreTimeline\(tl, d\.timeline\[side\]\);/,
    (hit) => `if ((${hit}, false) && tl && d.timeline[side]) this._restoreTimeline(tl, d.timeline[side]);`),

  esm('M-45C1-06', 'js/simulation/simulation-manager.js', 'PHY-01', /SimulationManager\.stop\(\) must restore pre-play transform/,
    /if \(this\._initial\) \{\n\s*this\._restoreInitial\(\);/,
    (hit) => `if ((${hit}, false) && this._initial) {\n      this._restoreInitial();`),

  esm('M-45C1-07', 'js/simulation/simulation-manager.js', 'PHY-01', /SimulationManager\.createJoint must reject unsupported joint types honestly/,
    /if \(!PHYSICS_JOINT_TYPES\.includes\(type\)\) \{/,
    (hit) => `if ((${hit}, false) && !PHYSICS_JOINT_TYPES.includes(type)) {`),

  esm('M-45C1-08', 'js/simulation/simulation-manager.js', 'PHY-01', /Aborted SimulationManager\.bake must (throw AbortError|stop early)|Aborted physics\.bake must write zero keyframes/,
    /for \(let frame = 0; frame <= totalFrames; frame \+= 1\) \{\n\s*if \(signal\?\.aborted\) \{/,
    (hit) => `for (let frame = 0; frame <= totalFrames; frame += 1) {\n        if ((${hit}, false) && signal?.aborted) {`),

  esm('M-45C1-09', 'js/agent/agent-physics.js', 'PHY-01', /physics\.createJoint readOnly must return E_PERMISSION/,
    /assertWritable\(reqCtx, 'physics\.createJoint', 'physics'\);/,
    (hit) => `void (${hit}, 0);`),

  esm('M-45C1-10', 'js/agent/agent-core.js', 'PHY-01', /1-step Undo must re-enable Rapier body|1-step Undo of physics\.removeBody must restore body and Rapier sync/,
    /if \(cfg\.enabled !== false\) sim\.addObject\(e\.obj, cfg\);/,
    (hit) => `if ((${hit}, false) && cfg.enabled !== false) sim.addObject(e.obj, cfg);`),

  esm('M-45C1-11', 'cloudflare/mcp-motion-dispatch.js', 'PARITY-45C1', /Edge MCP must reject invalid case 0/,
    /if \(payload\.type !== undefined && payload\.type !== null && !PHYSICS_JOINT_TYPES\.includes\(payload\.type\)\) \{/,
    (hit) => `if ((${hit}, false) && payload.type !== undefined && payload.type !== null && !PHYSICS_JOINT_TYPES.includes(payload.type)) {`),

  esm('M-45C1-12', 'cloudflare/mcp-motion-dispatch.js', 'PARITY-45C1', /Edge vs Python dispatch parity mismatch for studio_timeline_control/,
    /eval_curve: 'timeline\.evalCurve',/,
    (hit) => `eval_curve: ((${hit}), 'timeline.getCurve'),`),
];

async function runSingleProbe(targetId, deps = {}) {
  const probe = createTrack45c1Probes(deps).find((p) => p.id === targetId);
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
      { mutatableSuffixes: MUTATABLE_SUFFIXES, loadDeps: load45c1MutatedDeps },
    );
    assert.ok(hits >= 1, `${spec.id}: mutant had 0 execution hits`);
    assert.equal(result.status, 'FAIL', `${spec.id}: expected causal FAIL, got ${result.status} (${result.detail})`);
    assert.ok(!/TypeError|ReferenceError|SyntaxError/.test(result.detail), `${spec.id}: crash is not valid kill: ${result.detail}`);
    assert.match(result.detail, spec.reason, `${spec.id}: FAIL reason mismatch: ${result.detail}`);
    killed += 1;
    console.log(`${spec.id}  ${spec.targetProbe}  hits=${hits} PASS -> FAIL | ${result.detail.slice(0, 110)}`);
  }

  assert.equal(killed, MUTATIONS.length, `Expected ${MUTATIONS.length}/${MUTATIONS.length} killed, got ${killed}`);
  console.log(`\nok   Track 4.5C-1 Mutation Gate: ${killed}/${MUTATIONS.length} KILLED (100% causal).`);
} finally {
  disposeMutationLoader();
}

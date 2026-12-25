#!/usr/bin/env node
/**
 * Track 4.5C-2 Causal Mutation Gate (10 independent ESM mutations).
 * Verifies exact causal FAIL (rejecting survivor, 0-hit, TypeError/ERROR crash).
 */
import assert from 'node:assert/strict';
import { createTrack45c2Probes } from './test_track45c2_rig_vrm.mjs';
import { disposeMutationLoader, withMutatedEsmCase } from './track4/esm_mutation_loader.mjs';
import { withBoundedTimeout } from './track4/track430_harness.mjs';

const MUTATABLE_SUFFIXES = Object.freeze([
  '/js/agent/agent-api.js',
  '/js/agent/agent-core.js',
  '/js/agent/agent-rig.js',
  '/js/agent/agent-validators.js',
  '/js/animation/rig-system.js',
  '/js/animation/vrm-adapter.js',
  '/js/animation/vrm-runtime.js',
  '/cloudflare/mcp-motion-dispatch.js',
  '/cloudflare/mcp-endpoint.js',
]);

async function load45c2MutatedDeps(importMut) {
  const [apiMod, rigMod, mcpMod] = await Promise.all([
    importMut('js/agent/agent-api.js'),
    importMut('js/animation/rig-system.js'),
    importMut('cloudflare/mcp-endpoint.js'),
  ]);
  return {
    createAgent: apiMod.createAgent,
    RigSystem: rigMod.RigSystem,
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
      const req = new Request('https://hunger.example/mcp?session=mut45c2', {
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
  esm('M-45C2-01', 'js/agent/agent-rig.js', 'RUST-PERF-45C2', /rig\.normalizeWeights must use rust-wasm backend/,
    /const wasmRes = normalizeSkinWeightsInWasm\(idxIn, wIn, nVerts, maxBoneIdx, minThreshold\);/,
    (hit) => `const wasmRes = ((${hit}), null);`),

  esm('M-45C2-02', 'js/agent/agent-rig.js', 'RUST-PERF-45C2', /rig\.smoothWeights must use rust-wasm backend/,
    /const wasmRes = smoothSkinWeightsInWasm\(idxIn, wIn, nVerts, offsets, neighbors, maxBoneIdx, iterations, factor, maskU8\);/,
    (hit) => `const wasmRes = ((${hit}), null);`),

  esm('M-45C2-03', 'js/agent/agent-rig.js', 'RUST-PERF-45C2', /rig\.solveTwoBoneIK must use rust-wasm backend/,
    /const wasmSol = solveTwoBoneIkInWasm\(\[pRoot\.x, pRoot\.y, pRoot\.z\], target, pole, lenU, lenL\);/,
    (hit) => `const wasmSol = ((${hit}), null);`),

  esm('M-45C2-04', 'js/agent/agent-rig.js', 'RIG-01', /rig\.solveTwoBoneIK readOnly must return E_PERMISSION/,
    /assertWritable\(reqCtx, 'rig\.solveTwoBoneIK', 'rig'\);/,
    (hit) => `void (${hit}, 0);`),

  esm('M-45C2-05', 'js/animation/rig-system.js', 'RIG-01', /RigSystem\.deleteCustomPose must remove custom pose/,
    /delete this\.customPoses\[key\];/,
    (hit) => `void (${hit}, key);`),

  esm('M-45C2-06', 'js/agent/agent-core.js', 'RIG-01', /1-step Undo of rig\.deleteCustomPose must restore custom pose/,
    /rigSys\.customPoses = rs\.customPoses && typeof rs\.customPoses === 'object' \? rs\.customPoses : \{\};/,
    (hit) => `void (${hit}, rs.customPoses);`),

  esm('M-45C2-07', 'js/animation/vrm-runtime.js', 'VRM-01', /updateVRMSpringBone must normalize gravityDir/,
    /nextDir = \[arr\[0\] \/ len, arr\[1\] \/ len, arr\[2\] \/ len\];/,
    (hit) => `nextDir = ((${hit}), [arr[0], arr[1], arr[2]]);`),

  esm('M-45C2-08', 'js/agent/agent-core.js', 'VRM-01', /1-step Undo of rig\.updateSpringBone must restore SpringBone stiffness/,
    /if \(t\.vrmSpringBones && t\.vrmSpringBones !== e\[other\]\?\.vrmSpringBones\) \{\n\s*restoreVrmSpringSnap\(o, t\.vrmSpringBones\);/,
    (hit) => `if ((${hit}, false) && t.vrmSpringBones && t.vrmSpringBones !== e[other]?.vrmSpringBones) {\n          restoreVrmSpringSnap(o, t.vrmSpringBones);`),

  esm('M-45C2-09', 'cloudflare/mcp-motion-dispatch.js', 'PARITY-45C2', /Edge MCP must reject invalid rig case 0/,
    /if \(opts\.blend === undefined \|\| opts\.blend === null\) throw new Error\('options\.blend is required for set_ik_blend\.'\);/,
    (hit) => `if ((${hit}, false) && (opts.blend === undefined || opts.blend === null)) throw new Error('options.blend is required for set_ik_blend.');`),

  esm('M-45C2-10', 'cloudflare/mcp-motion-dispatch.js', 'PARITY-45C2', /Edge vs Python dispatch parity mismatch for studio_rig_control/,
    /solve_two_bone_ik: 'rig\.solveTwoBoneIK',/,
    (hit) => `solve_two_bone_ik: ((${hit}), 'rig.setupIK'),`),
];

async function runSingleProbe(targetId, deps = {}) {
  const probe = createTrack45c2Probes(deps).find((p) => p.id === targetId);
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
      { mutatableSuffixes: MUTATABLE_SUFFIXES, loadDeps: load45c2MutatedDeps },
    );
    assert.ok(hits >= 1, `${spec.id}: mutant had 0 execution hits`);
    assert.equal(result.status, 'FAIL', `${spec.id}: expected causal FAIL, got ${result.status} (${result.detail})`);
    assert.ok(!/TypeError|ReferenceError|SyntaxError/.test(result.detail), `${spec.id}: crash is not valid kill: ${result.detail}`);
    assert.match(result.detail, spec.reason, `${spec.id}: FAIL reason mismatch: ${result.detail}`);
    killed += 1;
    console.log(`${spec.id}  ${spec.targetProbe}  hits=${hits} PASS -> FAIL | ${result.detail.slice(0, 110)}`);
  }

  assert.equal(killed, MUTATIONS.length, `Expected ${MUTATIONS.length}/${MUTATIONS.length} killed, got ${killed}`);
  console.log(`\nok   Track 4.5C-2 Mutation Gate: ${killed}/${MUTATIONS.length} KILLED (100% causal).`);
} finally {
  disposeMutationLoader();
}

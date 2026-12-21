#!/usr/bin/env node
/**
 * Track 4.6.1 Causal Mutation Gate (10 causal mutants: M-461-01..10).
 * - M-461-01..03,05,06,07,08,09,10 run via in-memory ESM registerHooks with hits > 0 and exact AssertionError reason.
 * - M-461-04 mutates cloudflare/mcp-endpoint.js INSIDE the real workerd Miniflare bundle via esbuild onLoad,
 *   proving activation via response header X-WBS-Mut-Hits > 0 against real HTTP POST /mcp.
 */
import assert from 'node:assert/strict';
import path from 'node:path';

import { disposeMutationLoader, withMutatedEsmCase } from './track4/esm_mutation_loader.mjs';
import {
  probeFailClosedWithoutRegistry,
  probeUnconfirmedClearBlocked,
  probeSelectionIdentityAndLockedGuard,
} from './track4/bridge_contracts_probes.mjs';
import {
  probeWireSerializationLargeScene,
  probeDeepHierarchyOver64,
  probeScreenshotInvalidPngFailClosed,
} from './track4/bridge_contracts_probes_ext.mjs';
import {
  createVerifiedCoverageTracker,
  runToolMatrixSteps,
  buildStages1And2Steps,
} from './track4/mcp_tool_matrix.mjs';
import { bootRealWorkerDO } from './test_track41_do_integration.mjs';
import { createEdgeMcpClient } from './track4/mcp_e2e_harness.mjs';

const MUTATABLE_SUFFIXES = Object.freeze([
  '/js/core/studio-bridge.js',
  '/js/agent/agent-api.js',
  '/tests/track4/mcp_tool_matrix.mjs',
]);

async function loadMutatedDeps(importMut) {
  const [bridgeMod, apiMod, matrixMod] = await Promise.all([
    importMut('js/core/studio-bridge.js'),
    importMut('js/agent/agent-api.js'),
    importMut('tests/track4/mcp_tool_matrix.mjs'),
  ]);
  return {
    StudioBridge: bridgeMod.StudioBridge,
    createAgent: apiMod.createAgent,
    createVerifiedCoverageTracker: matrixMod.createVerifiedCoverageTracker,
    runToolMatrixSteps: matrixMod.runToolMatrixSteps,
    buildStages1And2Steps: matrixMod.buildStages1And2Steps,
  };
}

/**
 * Shared P1-02 probe: runs the REAL studio_community_list step from buildStages1And2Steps
 * through createVerifiedCoverageTracker + runToolMatrixSteps.
 * If step.run omits dispatching studio_community_list while keeping tools:['studio_community_list'],
 * runToolMatrixSteps MUST fail immediately (cannot report false-green 43/43).
 */
async function probeDispatchBoundCoverage(deps = {}) {
  const mkTracker = deps.createVerifiedCoverageTracker || createVerifiedCoverageTracker;
  const runSteps = deps.runToolMatrixSteps || runToolMatrixSteps;
  const buildSteps = deps.buildStages1And2Steps || buildStages1And2Steps;

  const steps = buildSteps({ transport: 'edge', cdp: null, prefix: 'Mut', state: {} });
  const communityStep = steps.find((s) => s.tools.includes('studio_community_list'));
  assert.ok(communityStep, 'studio_community_list step missing');

  const tracker = mkTracker(async (name) => ({
    result: { content: [{ type: 'text', text: JSON.stringify({ ok: true, data: { items: [], tool: name } }) }], isError: false },
  }), 'mutation-probe');

  await runSteps([communityStep], tracker);
  assert.equal(tracker.verified.has('studio_community_list'), true);
  assert.equal(tracker.getReceipts('studio_community_list').length, 1);
}

async function probeEdgeAgentErrorEnvelope(baseUrl, token) {
  const client = createEdgeMcpClient({ baseUrl, token, session: 'ghost_m461_04' });
  const res = await client.rpc('tools/call', {
    name: 'studio_agent_call',
    arguments: { method: 'scene.tree', args: [] },
  });
  assert.equal(res.status, 200);
  assert.equal(res.json?.result?.isError, true, 'Edge MCP failed agent_call MUST set result.isError=true');
  return res;
}

const ESM_MUTATIONS = [
  {
    id: 'M-461-01',
    targetFile: 'js/core/studio-bridge.js',
    reason: /select must fail closed|E_DISABLED|sm\.select must never be bypassed/,
    anchor: /case 'select': \{\n\s*const registry = window\.commandRegistry;\n\s*if \(!registry \|\| typeof registry\.invokeTool !== 'function'\n\s*\|\| !registry\.getTool\('scene\.tree'\) \|\| !registry\.getTool\('scene\.select'\)\) \{/,
    replace: (hit) => `case 'select': {
        const registry = window.commandRegistry;
        if (!registry) { ${hit}; const t = window.sceneManager?.resolveObject?.(req.name); if (t) window.sceneManager.select(t); return { success: Boolean(t), selected: t?.name }; }
        if (!registry || typeof registry.invokeTool !== 'function' || !registry.getTool('scene.tree') || !registry.getTool('scene.select')) {`,
    runBaseline: () => probeFailClosedWithoutRegistry('select'),
    runMutated: (deps) => probeFailClosedWithoutRegistry('select', deps),
  },
  {
    id: 'M-461-02',
    targetFile: 'js/core/studio-bridge.js',
    reason: /get_scene must fail closed|E_DISABLED/,
    anchor: /case 'get_scene': \{\n\s*const registry = window\.commandRegistry;\n\s*if \(!registry \|\| typeof registry\.invokeTool !== 'function'\n\s*\|\| !registry\.getTool\('scene\.tree'\) \|\| !registry\.getTool\('observe\.state'\)\) \{/,
    replace: (hit) => `case 'get_scene': {
        const registry = window.commandRegistry;
        if (!registry) { ${hit}; return { success: true, scene: { totalObjects: 0, activeObject: null, objects: [] } }; }
        if (!registry || typeof registry.invokeTool !== 'function' || !registry.getTool('scene.tree') || !registry.getTool('observe.state')) {`,
    runBaseline: () => probeFailClosedWithoutRegistry('get_scene'),
    runMutated: (deps) => probeFailClosedWithoutRegistry('get_scene', deps),
  },
  {
    id: 'M-461-03',
    targetFile: 'js/core/studio-bridge.js',
    reason: /screenshot.*E_DISABLED|BYPASS_DETECTED|exporter must never be bypassed/,
    anchor: /case 'screenshot': \{\n\s*const registry = window\.commandRegistry;\n\s*if \(!registry \|\| typeof registry\.invokeTool !== 'function' \|\| !registry\.getTool\('observe\.screenshot'\)\) \{/,
    replace: (hit) => `case 'screenshot': {
        const registry = window.commandRegistry;
        if (!registry && window.exporter) { ${hit}; try { await window.exporter.captureViewport({ scale: 1 }); } catch (e) { return { success: false, error: e.message }; } }
        if (!registry || typeof registry.invokeTool !== 'function' || !registry.getTool('observe.screenshot')) {`,
    runBaseline: () => probeFailClosedWithoutRegistry('screenshot'),
    runMutated: (deps) => probeFailClosedWithoutRegistry('screenshot', deps),
  },
  {
    id: 'M-461-05',
    targetFile: 'js/core/studio-bridge.js',
    reason: /Unconfirmed clear must fail|E_CONFIRM_REQUIRED/,
    anchor: /if \(req\.confirm !== true\) \{\n\s*return \{\n\s*success: false,\n\s*ok: false,\n\s*error: \{\n\s*code: 'E_CONFIRM_REQUIRED',/,
    replace: (hit) => `if ((${hit}, false) && req.confirm !== true) { return { success: false, ok: false, error: { code: 'E_CONFIRM_REQUIRED',`,
    runBaseline: () => probeUnconfirmedClearBlocked(),
    runMutated: (deps) => probeUnconfirmedClearBlocked(deps),
  },
  {
    // P1-02 Codex counterexample: omit studio_community_list dispatch while KEEPING step.tools:['studio_community_list']
    id: 'M-461-06',
    targetFile: 'tests/track4/mcp_tool_matrix.mjs',
    reason: /Tool "studio_community_list" declared in step\.tools was NEVER actually dispatched/,
    anchor: /tools: \['studio_community_list'\],\n\s*async run\(callTool\) \{\n\s*const resp = await callTool\('studio_community_list', \{ category: 'all', query: '' \}\);[\s\S]*?assert\.ok\(Array\.isArray\(body\.data\?\.items\), 'community_list must return data\.items array'\);\n\s*\},/,
    replace: (hit) => `tools: ['studio_community_list'],
      async run() { ${hit}; return; },`,
    runBaseline: () => probeDispatchBoundCoverage(),
    runMutated: (deps) => probeDispatchBoundCoverage(deps),
  },
  {
    id: 'M-461-07',
    targetFile: 'js/agent/agent-api.js',
    reason: /agent\.scene\.select\(locked\) must fail|Prior selection.*must survive/,
    anchor: /const uniqueTargets = \[\];[\s\S]*?return actualSelected\.map\(o => ctx\.ids\.assign\(o\)\);/,
    replace: (hit) => `${hit}; sm.setSelection(ids.map(ctx.node)); return ids;`,
    runBaseline: () => probeSelectionIdentityAndLockedGuard(),
    runMutated: (deps) => probeSelectionIdentityAndLockedGuard(deps),
  },
  {
    // P1-01: bypass get_scene controlled wire serialization -> falls back to 200-cap safeJsonSerialize
    id: 'M-461-08',
    targetFile: 'js/core/studio-bridge.js',
    reason: /Wire serialization truncated scene\.objects/,
    anchor: /if \(action === 'get_scene' && response\?\.success === true && response\?\.scene && Array\.isArray\(response\.scene\.objects\)\) \{/,
    replace: (hit) => `if ((${hit}, false) && action === 'get_scene' && response?.success === true && response?.scene && Array.isArray(response.scene.objects)) {`,
    runBaseline: () => probeWireSerializationLargeScene(306),
    runMutated: (deps) => probeWireSerializationLargeScene(306, deps),
  },
  {
    // P1-01: regress snapshot depth back to 64 -> truncates 80-level deep hierarchy
    id: 'M-461-09',
    targetFile: 'js/core/studio-bridge.js',
    reason: /Expected 80 nested nodes|Deep leaf.*truncated/,
    anchor: /const SCENE_SNAPSHOT_MAX_DEPTH = 10000;/,
    replace: (hit) => `const SCENE_SNAPSHOT_MAX_DEPTH = (${hit}, 64);`,
    runBaseline: () => probeDeepHierarchyOver64(80),
    runMutated: (deps) => probeDeepHierarchyOver64(80, deps),
  },
  {
    // P1-03: drop fail-closed invalid/empty PNG check in screenshot (reverts to legacy fallback)
    id: 'M-461-10',
    targetFile: 'js/core/studio-bridge.js',
    reason: /Invalid PNG.*must fail closed/,
    anchor: /if \(!decoded \|\| decoded\.width <= 0 \|\| decoded\.height <= 0\) \{\n\s*return \{\n\s*success: false,[\s\S]*?return \{ success: true, dataUrl, width: decoded\.width, height: decoded\.height \};/,
    replace: (hit) => `${hit}; return { success: true, dataUrl, width: decoded?.width ?? 0, height: decoded?.height ?? 0 };`,
    runBaseline: () => probeScreenshotInvalidPngFailClosed(),
    runMutated: (deps) => probeScreenshotInvalidPngFailClosed(deps),
  },
];

let killed = 0;
try {
  for (const spec of ESM_MUTATIONS) {
    await spec.runBaseline();
    const res = await withMutatedEsmCase(
      spec,
      async ({ deps, getActivationCount }) => {
        try {
          await spec.runMutated(deps);
          return { killed: false, hits: getActivationCount(), error: null };
        } catch (error) {
          assert.ok(error instanceof assert.AssertionError, `${spec.id} crashed non-assertion: ${error.stack}`);
          return { killed: true, hits: getActivationCount(), error };
        }
      },
      { mutatableSuffixes: MUTATABLE_SUFFIXES, loadDeps: loadMutatedDeps },
    );
    assert.ok(res.hits > 0, `${spec.id} had 0 hits (dead/equivalent mutant)`);
    assert.equal(res.killed, true, `${spec.id} SURVIVED (hits=${res.hits})`);
    assert.match(res.error.message, spec.reason, `${spec.id} failed for wrong reason: ${res.error.message}`);
    console.log(`ok   ${spec.id} KILLED (hits=${res.hits}) — ${res.error.message.split('\n')[0]}`);
    killed += 1;
  }

  // M-461-04: Mutate cloudflare/mcp-endpoint.js INSIDE real workerd Miniflare bundle
  const mutToken = 'tok_m461_04';
  const baseWorker = await bootRealWorkerDO({ token: mutToken });
  try {
    await probeEdgeAgentErrorEnvelope(baseWorker.baseUrl, mutToken);
  } finally {
    await baseWorker.close();
  }

  const endpointSuffix = `${path.sep}cloudflare${path.sep}mcp-endpoint.js`;
  const mutWorker = await bootRealWorkerDO({
    token: mutToken,
    mutateSource(filePath, src) {
      if (!filePath.endsWith(endpointSuffix)) return null;
      const anchor = /if \(commandPayload\.action === 'agent'\) \{\n\s*return mcpResult\(id, \{\n\s*content: \[\{ type: 'text', text: JSON\.stringify\(data\) \}\],\n\s*isError: data\?\.ok !== true,/;
      const matches = src.match(new RegExp(anchor.source, 'g')) || [];
      assert.equal(matches.length, 1, `M-461-04 anchor matched ${matches.length} sites`);
      let next = src.replace(anchor, `if (commandPayload.action === 'agent') {
    return mcpResult(id, {
      content: [{ type: 'text', text: JSON.stringify(data) }],
      isError: ((globalThis.__WBS_MUT_HITS = (globalThis.__WBS_MUT_HITS || 0) + 1), false),`);
      next = next.replace(
        /function mcpResult\(id, result\) \{\n\s*return Response\.json\(\{ jsonrpc: '2\.0', id, result \}, \{ headers: MCP_RESULT_HEADERS \}\);\n\}/,
        `function mcpResult(id, result) {
  return Response.json({ jsonrpc: '2.0', id, result }, { headers: { ...MCP_RESULT_HEADERS, 'X-WBS-Mut-Hits': String(globalThis.__WBS_MUT_HITS || 0) } });
}`,
      );
      return next;
    },
  });
  try {
    const client = createEdgeMcpClient({ baseUrl: mutWorker.baseUrl, token: mutToken, session: 'ghost_m461_04' });
    const rawRes = await client.rpc('tools/call', { name: 'studio_agent_call', arguments: { method: 'scene.tree', args: [] } });
    const hits = Number(rawRes.headers.get('x-wbs-mut-hits') || 0);
    assert.ok(hits > 0, `M-461-04 workerd bundle had 0 hits (header=${rawRes.headers.get('x-wbs-mut-hits')})`);
    let err = null;
    try { await probeEdgeAgentErrorEnvelope(mutWorker.baseUrl, mutToken); } catch (e) { err = e; }
    assert.ok(err instanceof assert.AssertionError, `M-461-04 SURVIVED in real workerd (hits=${hits})`);
    assert.match(err.message, /Edge MCP failed agent_call MUST set result\.isError=true/);
    console.log(`ok   M-461-04 KILLED in real workerd (hits=${hits}) — ${err.message.split('\n')[0]}`);
    killed += 1;
  } finally {
    await mutWorker.close();
  }

  console.log(`\nALL ${killed}/10 TRACK 4.6.1 CAUSAL MUTANTS KILLED (0 survivor, 0 zero-hit, 0 crash)`);
} finally {
  disposeMutationLoader();
}

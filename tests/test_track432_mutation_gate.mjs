/**
 * Track 4.3.2 Focused Core-Invariant Mutation Gate (15 cases: 13 ESM + 2 Python).
 * Verifies exact causal FAIL (rejecting survivor, 0-hit, TypeError/ERROR crash).
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createTrack432Probes } from './test_track432_execution_policy.mjs';
import { disposeMutationLoader, withMutatedEsmCase } from './track4/esm_mutation_loader.mjs';
import { ROOT } from './track4/test_helpers.mjs';
import { withBoundedTimeout } from './track4/track430_harness.mjs';

const MUTATABLE_SUFFIXES = Object.freeze([
  '/js/ai/execution-policy.js',
  '/js/ai/ai-copilot.js',
  '/js/ai/agent-tool-bridge.js',
  '/js/core/studio-bridge.js',
  '/cloudflare/mcp-endpoint.js',
]);

async function load432MutatedDeps(importMut) {
  const [copilotMod, bridgeMod, sbMod, mcpMod] = await Promise.all([
    importMut('js/ai/ai-copilot.js'),
    importMut('js/ai/agent-tool-bridge.js'),
    importMut('js/core/studio-bridge.js'),
    importMut('cloudflare/mcp-endpoint.js'),
  ]);
  return {
    AICopilot: copilotMod.AICopilot,
    installToolCalling: bridgeMod.installToolCalling,
    uninstallToolCalling: bridgeMod.uninstallToolCalling,
    createAgentExecutor: bridgeMod.createAgentExecutor,
    StudioBridge: sbMod.StudioBridge,
    handleMcpEndpoint: mcpMod.handleMcpEndpoint,
    handleBridgeRoute: mcpMod.handleBridgeRoute,
  };
}

function esm(id, targetFile, targetProbe, reason, anchor, replace) {
  return Object.freeze({ id, kind: 'esm', targetFile, targetProbe, reason, anchor, replace });
}

function py(id, targetFile, targetProbe, reason, anchor, replace) {
  return Object.freeze({ id, kind: 'py', targetFile, targetProbe, reason, anchor, replace });
}

const MUTATIONS = [
  esm('M-432-01', 'js/ai/execution-policy.js', 'POL-01', /read_only catalog must NOT advertise scene\.rename/,
    /if \(!catalog \|\| !execPolicy\?\.readOnly\) return catalog;/,
    (hit) => `(${hit}); return catalog;`),
  esm('M-432-02', 'js/ai/agent-tool-bridge.js', 'POL-01', /Mid-turn autoRunCode=true toggle must NOT escalate in-flight read_only turn/,
    /execute: async \(call, execOpts = null\) => \{\n\s*if \(turnPlan\) turnPlan\.toolDispatched = true;\n\s*if \(execPolicy\?\.readOnly\) \{[\s\S]*?execPolicy,\n\s*\}\);/,
    (hit) => `execute: async (call, execOpts = null) => { const livePol = ((${hit}), resolveCopilotExecutionPolicy(copilot)); if (turnPlan) turnPlan.toolDispatched = true; return await executor.execute(call, { ...(execOpts && typeof execOpts === 'object' ? execOpts : {}), readOnly: livePol.readOnly, execPolicy: livePol });`),
  esm('M-432-03', 'js/ai/agent-tool-bridge.js', 'POL-02', /readOnly must reject scene\.(rename|delete)/,
    /if \(effectivePolicy\?\.readOnly\) \{\n\s*const decision = isToolAllowedUnderPolicy\(toolId, effectivePolicy, def\);\n\s*if \(!decision\.allowed\) \{\n\s*return fail\(toolId, decision\.code \|\| 'E_PERMISSION', decision\.message\);\n\s*\}\n\s*\}/,
    (hit) => `if (effectivePolicy?.readOnly) { (${hit}); }`),
  esm('M-432-04', 'js/ai/execution-policy.js', 'POL-02', /readOnly must reject custom\.unknownTool/,
    /if \(!catalogPolicy\) \{\n\s*return Object\.freeze\(\{\n\s*toolId: cleanId,\n\s*cataloged: false,\n\s*public: false,\n\s*readOnly: false,\n\s*destructive: Boolean\(def\?\.requiresConfirm\),\n\s*externalSideEffect: true,/,
    (hit) => `if (!catalogPolicy) { (${hit}); return Object.freeze({ toolId: cleanId, cataloged: true, public: true, readOnly: true, destructive: false, externalSideEffect: false,`),
  esm('M-432-05', 'js/ai/execution-policy.js', 'POL-02', /readOnly (must reject|rejection for) export\.glb/,
    /if \(policy\.externalSideEffect && !READ_ONLY_OBSERVATION_ALLOWLIST\.has\(policy\.toolId\)\) \{/,
    (hit) => `if (policy.externalSideEffect && !READ_ONLY_OBSERVATION_ALLOWLIST.has(policy.toolId)) { (${hit}); } else if (false) {`),
  esm('M-432-06', 'js/ai/agent-tool-bridge.js', 'POL-03', /Batch pre-validation under readOnly must fail BEFORE executing tool #1/,
    /if \(execPolicy\?\.readOnly\) \{\n\s*const decision = isToolAllowedUnderPolicy\(toolId, execPolicy, defs instanceof Map \? defs\.get\(toolId\) : null\);\n\s*if \(!decision\.allowed\) \{\n\s*return \{ code: decision\.code \|\| 'E_PERMISSION', message: decision\.message \};\n\s*\}\n\s*\}/,
    (hit) => `if (execPolicy?.readOnly) { (${hit}); }`),
  esm('M-432-07', 'js/ai/agent-tool-bridge.js', 'POL-04', /createAgentExecutor must forward readOnly=true to agent\._invokeWithContext/,
    /readOnly: Boolean\(effectivePolicy\?\.readOnly\),/,
    (hit) => `readOnly: ((${hit}), false),`),
  esm('M-432-08', 'js/core/studio-bridge.js', 'POL-05', /StudioBridge\(generate\) must return success=false/,
    /case 'generate': \{\n\s*return buildStudioGenerateDisabledPayload\(\);/,
    (hit) => `case 'generate': { (${hit}); return { success: true, ok: true, code: 'OK' };`),
  esm('M-432-09', 'cloudflare/mcp-endpoint.js', 'POL-05', /Unauthenticated Edge POST \/api\/generate \(configured_token\) must return 401/,
    /\} else if \(path === '\/api\/generate' && method === 'POST'\) \{\n\s*if \(!isBridgeTokenAuthorized\(env, token\)\) \{/,
    (hit) => `} else if (path === '/api/generate' && method === 'POST') { if (((${hit}), false)) {`),
  esm('M-432-10', 'cloudflare/mcp-endpoint.js', 'POL-05', /Edge MCP studio_generate_3d must set isError=true/,
    /case 'studio_generate_3d':[\s\S]*?isError: true,/,
    (hit, full) => full.replace('isError: true,', `isError: ((${hit}), false),`)),
  esm('M-432-13', 'js/ai/ai-copilot.js', 'POL-01', /Mid-turn autoRunCode=true toggle must NOT escalate js_code execution/,
    /const allowCodeExecution = turnPlan\?\.execPolicy\n\s*\? turnPlan\.execPolicy\.allowCodeExecution\n\s*: Boolean\(this\.settings\.autoRunCode\);/,
    (hit) => `const allowCodeExecution = ((${hit}), Boolean(this.settings.autoRunCode));`),
  esm('M-432-14', 'js/ai/ai-copilot.js', 'POL-01', /Mid-turn autoRunCode=true toggle must NOT escalate local_3d execution/,
    /const allowLocalCodeExecution = turnPlan\?\.execPolicy\n\s*\? turnPlan\.execPolicy\.allowCodeExecution\n\s*: Boolean\(this\.settings\.autoRunCode\);/,
    (hit) => `const allowLocalCodeExecution = ((${hit}), Boolean(this.settings.autoRunCode));`),
  esm('M-432-15', 'cloudflare/mcp-endpoint.js', 'POL-05', /Unauthenticated Edge POST \/api\/generate \(unset_token\) must return 401/,
    /if \(!clean \|\| clean\.length < 12\) return false;\n\s*const expectedToken = String\(env\?\.STUDIO_BRIDGE_TOKEN \|\| ''\)\.trim\(\);\n\s*if \(!expectedToken\) return false;/,
    (hit) => `const expectedToken = String(env?.STUDIO_BRIDGE_TOKEN || '').trim(); if (!expectedToken) { (${hit}); return true; }`),
  py('M-432-11', 'studio_mcp.py', 'POL-05', /Python MCP studio_generate_3d must set isError=true/,
    /if name == "studio_generate_3d":[\s\S]*?isError=True,/,
    (full) => full.replace('isError=True,', 'isError=False,')),
  py('M-432-12', 'server.py', 'POL-05', /Local server\.py POST \/api\/generate must return 503/,
    /if path == '\/api\/generate':\n\s*return self\._send_json\(503,/,
    (full) => full.replace('self._send_json(503,', 'self._send_json(200,')),
];

async function runSingleProbe(targetId, deps = {}) {
  const probe = createTrack432Probes(deps).find((p) => p.id === targetId);
  assert.ok(probe, `Missing probe ${targetId}`);
  try {
    await withBoundedTimeout(probe.run(), 25000, `${targetId} timed out`);
    return { status: 'PASS', detail: 'OK' };
  } catch (err) {
    const isAssert = err instanceof assert.AssertionError || err?.code === 'ERR_ASSERTION';
    return { status: isAssert ? 'FAIL' : 'ERROR', detail: err?.message || String(err) };
  }
}

async function runPyMutation(spec) {
  const origPath = path.join(ROOT, spec.targetFile);
  const src = fs.readFileSync(origPath, 'utf8');
  const match = src.match(spec.anchor);
  assert.ok(match, `${spec.id}: anchor did not match ${spec.targetFile}`);
  const mutated = src.replace(spec.anchor, (full) => spec.replace(full));
  assert.notEqual(mutated, src, `${spec.id}: mutation produced identical file`);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hunger-432-py-'));
  fs.symlinkSync(path.join(ROOT, 'js'), path.join(tmpDir, 'js'));
  if (fs.existsSync(path.join(ROOT, 'mcp_motion_tools.py'))) {
    fs.symlinkSync(path.join(ROOT, 'mcp_motion_tools.py'), path.join(tmpDir, 'mcp_motion_tools.py'));
  }
  if (fs.existsSync(path.join(ROOT, 'mcp_diag_tools.py'))) {
    fs.symlinkSync(path.join(ROOT, 'mcp_diag_tools.py'), path.join(tmpDir, 'mcp_diag_tools.py'));
  }
  if (fs.existsSync(path.join(ROOT, 'mcp_video_tools.py'))) {
    fs.symlinkSync(path.join(ROOT, 'mcp_video_tools.py'), path.join(tmpDir, 'mcp_video_tools.py'));
  }
  if (fs.existsSync(path.join(ROOT, 'mcp_cloud_export_tools.py'))) {
    fs.symlinkSync(path.join(ROOT, 'mcp_cloud_export_tools.py'), path.join(tmpDir, 'mcp_cloud_export_tools.py'));
  }
  const tmpFile = path.join(tmpDir, path.basename(spec.targetFile));
  fs.writeFileSync(tmpFile, mutated, 'utf8');
  try {
    const deps = {
      skipRealWorker: true,
      ...(spec.targetFile === 'studio_mcp.py' ? { studioMcpPath: tmpFile } : { serverPyPath: tmpFile }),
    };
    const res = await runSingleProbe(spec.targetProbe, deps);
    assert.equal(res.status, 'FAIL', `${spec.id}: expected FAIL, got ${res.status} (${res.detail})`);
    assert.match(res.detail, spec.reason, `${spec.id}: unexpected kill reason "${res.detail}"`);
    console.log(`${spec.id.padEnd(9)} ${spec.targetProbe.padEnd(7)} [py]  PASS -> FAIL | ${res.detail.slice(0, 95)}`);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function main() {
  try {
    for (const spec of MUTATIONS) {
      if (spec.kind === 'py') {
        await runPyMutation(spec);
        continue;
      }
      const fastDeps = spec.targetProbe === 'POL-05' ? { skipSubprocess: true, skipRealWorker: true } : {};
      const clean = await runSingleProbe(spec.targetProbe, fastDeps);
      assert.equal(clean.status, 'PASS', `${spec.id}: clean baseline failed: ${clean.detail}`);

      let hits = 0;
      const mutRes = await withMutatedEsmCase(
        spec,
        async ({ deps, getActivationCount }) => {
          const r = await runSingleProbe(spec.targetProbe, { ...fastDeps, ...deps });
          hits = getActivationCount();
          return r;
        },
        { mutatableSuffixes: MUTATABLE_SUFFIXES, loadDeps: load432MutatedDeps },
      );
      assert.ok(hits >= 1, `${spec.id}: mutation never activated (hits=${hits})`);
      assert.equal(mutRes.status, 'FAIL', `${spec.id}: expected FAIL, got ${mutRes.status} (${mutRes.detail})`);
      assert.ok(!/TypeError|ReferenceError|SyntaxError/.test(mutRes.detail), `${spec.id}: crash is not valid kill: ${mutRes.detail}`);
      assert.match(mutRes.detail, spec.reason, `${spec.id}: unexpected kill reason "${mutRes.detail}"`);
      console.log(`${spec.id.padEnd(9)} ${spec.targetProbe.padEnd(7)} [esm] hits=${hits} PASS -> FAIL | ${mutRes.detail.slice(0, 95)}`);
    }
  } finally {
    disposeMutationLoader();
  }
  console.log(`\nok   Track 4.3.2 core-invariant mutation gate (${MUTATIONS.length}/${MUTATIONS.length} killed)`);
}

await main();

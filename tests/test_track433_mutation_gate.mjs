/**
 * Track 4.3.3 Focused Core-Invariant Mutation Gate (16 independent ESM mutations).
 * Verifies exact causal FAIL (rejecting survivor, 0-hit, TypeError/ERROR crash).
 */
import assert from 'node:assert/strict';
import { createTrack433Probes } from './test_track433_agent_vertical_slice.mjs';
import { disposeMutationLoader, withMutatedEsmCase } from './track4/esm_mutation_loader.mjs';
import { withBoundedTimeout } from './track4/track430_harness.mjs';

const MUTATABLE_SUFFIXES = Object.freeze([
  '/js/core/command-registry.js',
  '/js/agent/agent-api.js',
  '/js/agent/agent-object-tools.js',
  '/js/agent/agent-registry-sync.js',
  '/js/ai/ai-copilot.js',
  '/js/ai/agent-tool-bridge.js',
  '/js/ai/registry-tool-executor.js',
  '/js/ai/agent-observation.js',
  '/js/ai/agent-orchestrator.js',
]);

async function load433MutatedDeps(importMut) {
  const [crMod, apiMod, syncMod, copilotMod, bridgeMod, regExecMod, obsMod] = await Promise.all([
    importMut('js/core/command-registry.js'),
    importMut('js/agent/agent-api.js'),
    importMut('js/agent/agent-registry-sync.js'),
    importMut('js/ai/ai-copilot.js'),
    importMut('js/ai/agent-tool-bridge.js'),
    importMut('js/ai/registry-tool-executor.js'),
    importMut('js/ai/agent-observation.js'),
  ]);
  return {
    CommandRegistry: crMod.CommandRegistry,
    createAgent: apiMod.createAgent,
    syncAgentToolsToRegistry: syncMod.syncAgentToolsToRegistry,
    AICopilot: copilotMod.AICopilot,
    installToolCalling: bridgeMod.installToolCalling,
    uninstallToolCalling: bridgeMod.uninstallToolCalling,
    createAgentExecutor: bridgeMod.createAgentExecutor,
    buildToolCatalog: bridgeMod.buildToolCatalog,
    registryToolExecutorMod: regExecMod,
    agentObservationMod: obsMod,
  };
}

function esm(id, targetFile, targetProbe, reason, anchor, replace) {
  return Object.freeze({ id, targetFile, targetProbe, reason, anchor, replace });
}

const MUTATIONS = [
  esm('M-433-01', 'js/ai/agent-tool-bridge.js', 'SLICE-01', /All vertical-slice tools must execute through CommandRegistry/,
    /const commandRegistry = options\.commandRegistry \|\| null;/,
    (hit) => `const commandRegistry = ((${hit}), null);`),

  esm('M-433-02', 'js/core/command-registry.js', 'SLICE-04', /CommandRegistry must enforce policy automatically for caller="copilot_agent"/,
    /\|\| ctx\?\.caller === 'copilot_agent'/,
    (hit) => `|| ((${hit}), false)`),

  esm('M-433-03', 'js/ai/agent-tool-bridge.js', 'SLICE-02', /createAgentExecutor\("(caps|undo)"\) must/,
    /if \(parts\.length === 1\) \{\n\s*const fn = agent && Object\.hasOwn\(agent, parts\[0\]\) \? agent\[parts\[0\]\] : null;\n\s*return typeof fn === 'function' \? fn : null;\n\s*\}/,
    (hit) => `if (parts.length === 1) { (${hit}); return null; }`),

  esm('M-433-04', 'js/agent/agent-api.js', 'SLICE-02', /agent\._invokeWithContext\("undo", readOnly:true\) must fail/,
    /if \(reqCtx\?\.execCtx\?\.readOnly\) throw new AgentError\('E_PERMISSION', 'readOnly context forbids undo\.', '', 'undo'\);/,
    (hit) => `if (reqCtx?.execCtx?.readOnly) { (${hit}); }`),

  esm('M-433-05', 'js/agent/agent-object-tools.js', 'SLICE-04', /Non-positive scale must return E_INVALID_ARG|object\.transform with non-positive scale must fail/,
    /if \(positive\) \{\n\s*assertArg\(val\.every\(\(n\) => n > 0\), `\$\{label\} components must be positive \(> 0\)\.`\);\n\s*\}/,
    (hit) => `if (positive) { (${hit}); }`),

  esm('M-433-06', 'js/agent/agent-object-tools.js', 'SLICE-01', /Expected 3 committedTxIds|After turn undo, HeroSphere must be removed/,
    /create: wrap\('object\.create', create, \{ bucket: 'scene', write: true \}\),/,
    (hit) => `create: wrap('object.create', (...a) => { (${hit}); return create(...a); }, { bucket: 'scene', write: false }),`),

  esm('M-433-07', 'js/ai/registry-tool-executor.js', 'SLICE-02', /readOnly RegistryToolExecutor must reject|readOnly mode must reject destructive tools before approve/,
    /if \(effectivePolicy\?\.readOnly\) \{\n\s*const decision = isToolAllowedUnderPolicy\(toolId, effectivePolicy, def\);\n\s*if \(!decision\.allowed\) \{\n\s*return fail\(toolId, decision\.code \|\| 'E_PERMISSION', decision\.message\);\n\s*\}\n\s*\}/,
    (hit) => `if (effectivePolicy?.readOnly) { (${hit}); }`),

  esm('M-433-08', 'js/ai/agent-observation.js', 'SLICE-05', /Image observation must (be compact|strip raw base64)/,
    /const img = summarizeDataUrl\(data\);\n\s*return img \|\| redactImageUrls\(data\);/,
    (hit) => `(${hit}); return data;`),

  esm('M-433-09', 'js/ai/agent-orchestrator.js', 'SLICE-01', /undoLastAgentTurn must revert all 3 steps|HeroSphere must be removed/,
    /for \(let i = 0; i < stepsToUndo; i \+= 1\) \{/,
    (hit) => `for (let i = 0; i < Math.min(1, ((${hit}), stepsToUndo)); i += 1) {`),

  esm('M-433-10', 'js/ai/agent-orchestrator.js', 'SLICE-02', /undoLastAgentTurn must fail when autoRunCode=false/,
    /if \(policy\.readOnly\) \{\n\s*return \{ ok: false, code: 'E_PERMISSION', error: 'Chế độ chỉ đọc \(autoRunCode tắt\) không cho phép hoàn tác cảnh\.', undoneSteps: 0 \};\n\s*\}/,
    (hit) => `if (policy.readOnly) { (${hit}); }`),

  esm('M-433-11', 'js/ai/ai-copilot.js', 'SLICE-01', /undoLastAgentTurn must clear _lastAgentTurnTrace|Repeated undoLastAgentTurn must not undo/,
    /if \(res\.ok\) \{\n\s*this\._lastAgentTurnTrace = null;\n\s*\}/,
    (hit) => `if (res.ok) { (${hit}); }`),

  esm('M-433-12', 'js/ai/registry-tool-executor.js', 'SLICE-04', /CommandRegistry enforcePolicy must reject unexpected schema properties/,
    /enforcePolicy: true,\n\s*caller: 'copilot_agent',/,
    (hit) => `enforcePolicy: ((${hit}), false), caller: 'internal_bypass',`),

  esm('M-433-13', 'js/ai/registry-tool-executor.js', 'SLICE-04', /Excluded catalog tool scene\.focus must remain blocked|Public MCP exec must remain blocked/,
    /if \(defs instanceof Map && defs\.size > 0\) \{\n\s*const def = defs\.get\(toolId\);\n\s*if \(!def\) \{/,
    (hit) => `if (defs instanceof Map && defs.size > 0) { const def = defs.get(toolId); if (!def && !(commandRegistry?.getTool?.(toolId) && ((${hit}), true))) {`),

  esm('M-433-14', 'js/ai/registry-tool-executor.js', 'SLICE-04', /LLM-supplied \{confirm:true\} must NOT bypass approve|Spoofed history\.clear/,
    /if \(destructive\) \{\n\s*if \(!approveFn\) \{/,
    (hit) => `if (destructive && !(Array.isArray(callArgs) && callArgs.some((a) => a && typeof a === 'object' && a.confirm === true) && ((${hit}), true))) { if (!approveFn) {`),

  esm('M-433-15', 'js/core/command-registry.js', 'SLICE-04', /CommandRegistry must reject mutating tool when ctx\.readOnly=true/,
    /if \(ctx\?\.readOnly === true && \(!tool\.readOnly \|\| tool\.destructive\)\) \{/,
    (hit) => `if (ctx?.readOnly === true && (!tool.readOnly || tool.destructive) && ((${hit}), false)) {`),

  esm('M-433-16', 'js/ai/agent-orchestrator.js', 'SLICE-01', /Mismatched undoStack txIds must fail closed|Stack identity mismatch must return E_HISTORY_DRIFT/,
    /const identityCheck = verifyUndoStackMatchesTrace\(sm, trace, stepsToUndo\);\n\s*if \(!identityCheck\.ok\) \{/,
    (hit) => `const identityCheck = ((${hit}), { ok: true }); if (!identityCheck.ok) {`),
];

async function runSingleProbe(targetId, deps = {}) {
  const probe = createTrack433Probes(deps).find((p) => p.id === targetId);
  assert.ok(probe, `Missing probe ${targetId}`);
  try {
    await withBoundedTimeout(probe.run(), 25000, `${targetId} timed out`);
    return { status: 'PASS', detail: 'OK' };
  } catch (err) {
    const isAssert = err instanceof assert.AssertionError || err?.code === 'ERR_ASSERTION';
    return { status: isAssert ? 'FAIL' : 'ERROR', detail: err?.message || String(err) };
  }
}

try {
  // Clean baseline must PASS all targeted probes first
  for (const probeId of [...new Set(MUTATIONS.map((m) => m.targetProbe))]) {
    const clean = await runSingleProbe(probeId);
    assert.equal(clean.status, 'PASS', `Clean baseline ${probeId} failed: ${clean.detail}`);
  }

  let killed = 0;
  for (const spec of MUTATIONS) {
    let hits = 0;
    const result = await withMutatedEsmCase(
      spec,
      async ({ deps, getActivationCount }) => {
        const r = await runSingleProbe(spec.targetProbe, deps);
        hits = getActivationCount();
        return r;
      },
      { mutatableSuffixes: MUTATABLE_SUFFIXES, loadDeps: load433MutatedDeps },
    );
    assert.ok(hits >= 1, `${spec.id}: mutant had 0 execution hits`);
    assert.equal(result.status, 'FAIL', `${spec.id}: expected causal FAIL, got ${result.status} (${result.detail})`);
    assert.ok(!/TypeError|ReferenceError|SyntaxError/.test(result.detail), `${spec.id}: crash is not valid kill: ${result.detail}`);
    assert.match(result.detail, spec.reason, `${spec.id}: FAIL reason mismatch: ${result.detail}`);
    killed += 1;
    console.log(`${spec.id}  ${spec.targetProbe}  hits=${hits} PASS -> FAIL | ${result.detail.slice(0, 110)}`);
  }

  assert.equal(killed, 16, `Expected 16/16 killed, got ${killed}`);
  console.log(`\nok   Track 4.3.3 core-invariant mutation gate (${killed}/${MUTATIONS.length} killed)`);
} finally {
  disposeMutationLoader();
}

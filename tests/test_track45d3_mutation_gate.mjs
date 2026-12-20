#!/usr/bin/env node
/**
 * Track 4.5D-3 Focused Core-Invariant Mutation Gate (11 causal ESM mutants: 9 core + overwrite + outcomeUnknown).
 * File: tests/test_track45d3_mutation_gate.mjs
 */
import assert from 'node:assert/strict';
import { createTrack45D3Probes } from './test_track45d3_cloud_export.mjs';
import { disposeMutationLoader, withMutatedEsmCase } from './track4/esm_mutation_loader.mjs';
import { withBoundedTimeout } from './track4/track430_harness.mjs';

const MUTATABLE_SUFFIXES = Object.freeze([
  '/cloudflare/worker.js',
  '/cloudflare/cloud-bff.js',
  '/js/cloud/cloud-client.js',
  '/js/embed/embed-core.js',
  '/js/exporters/export-lifecycle.js',
  '/js/exporters/export-pipeline.js',
  '/js/core/studio-bridge.js',
  '/js/agent/agent-core.js',
  '/js/agent/agent-cloud-export.js',
  '/js/agent/agent-api.js',
]);

async function loadMutatedDeps(importMut) {
  const [workerMod, apiMod, coreMod, bridgeMod, cloudMod, embedMod, lcMod, pipeMod] = await Promise.all([
    importMut('cloudflare/worker.js'),
    importMut('js/agent/agent-api.js'),
    importMut('js/agent/agent-core.js'),
    importMut('js/core/studio-bridge.js'),
    importMut('js/cloud/cloud-client.js'),
    importMut('js/embed/embed-core.js'),
    importMut('js/exporters/export-lifecycle.js'),
    importMut('js/exporters/export-pipeline.js'),
  ]);
  return {
    worker: workerMod.default,
    createAgent: apiMod.createAgent,
    AgentError: coreMod.AgentError,
    toErrorObject: coreMod.toErrorObject,
    StudioBridge: bridgeMod.StudioBridge,
    CloudClient: cloudMod.CloudClient,
    embedCore: embedMod,
    exportLifecycle: lcMod,
    registerCoreExporters: pipeMod.registerCoreExporters,
  };
}

function esm(id, targetFile, targetProbe, reason, anchor, replace) {
  return Object.freeze({ id, targetFile, targetProbe, reason, anchor, replace });
}

const MUTATIONS = [
  esm('M-45D3-01', 'cloudflare/cloud-bff.js', 'CLD-01',
    /BFF MUST default public to false/,
    /const isPublic = data\.public === true;/,
    (hit) => `const isPublic = (${hit}, data.public !== false);`),
  esm('M-45D3-02', 'js/cloud/cloud-client.js', 'CLD-01',
    /CloudClient\.uploadAsset MUST always send explicit public:false/,
    /public: Boolean\(metadata\?\.public === true\),/,
    (hit) => `...((${hit}), {}),`),
  esm('M-45D3-03', 'js/cloud/cloud-client.js', 'CLD-01',
    /Oversize upload must stop before encoding/,
    /if \(bytes\.byteLength > maxBytes\) \{/,
    (hit) => `if ((${hit}, false) && bytes.byteLength > maxBytes) {`),
  esm('M-45D3-04', 'js/cloud/cloud-client.js', 'CLD-02',
    /Post-dispatch abort MUST preserve outcomeUnknown/,
    /const isMutation = !\['GET', 'HEAD', 'OPTIONS'\]\.includes\(String\(method\)\.toUpperCase\(\)\);/,
    (hit) => `const isMutation = (${hit}, false);`),
  esm('M-45D3-05', 'js/agent/agent-cloud-export.js', 'CLD-01',
    /public:true upload MUST invoke real UI confirm/,
    /if \(isPublic\) \{\s*await reqCtx\.requireConfirm\('Publish asset publicly', fileName, \{ confirm: Boolean\(opts\.confirm\) \}\);\s*\}/,
    (hit) => `if ((${hit}, false) && isPublic) { await reqCtx.requireConfirm('Publish asset publicly', fileName, { confirm: Boolean(opts.confirm) }); }`),
  esm('M-45D3-06', 'js/embed/embed-core.js', 'EMB-01',
    /sanitizeModelUrl MUST reject userinfo/,
    /if \(parsed\.username \|\| parsed\.password\) return null;/,
    (hit) => `if ((${hit}, false) && (parsed.username || parsed.password)) return null;`),
  esm('M-45D3-07', 'js/exporters/export-pipeline.js', 'EXP-01',
    /USDZ StudioBridge export must return isBase64=true|Model export failed/,
    /return \{ format, isBase64: true, mimeType: spec\.mimeType, filename, compressionStats, bytes: raw, sizeBytes: raw\.byteLength \};/,
    (hit) => `return { format, isBase64: (${hit}, format === 'glb'), mimeType: spec.mimeType, filename, compressionStats, bytes: raw, sizeBytes: raw.byteLength };`),
  esm('M-45D3-08', 'js/exporters/export-pipeline.js', 'EXP-01',
    /export\.model must route through CommandRegistry\.runExporter/,
    /const rawRes = await registry\.runExporter\(format, target, normalizedOpts\);/,
    (hit) => `const rawRes = await ((${hit}), registry.getExporter(format).export(target, normalizedOpts));`),
  esm('M-45D3-09', 'js/exporters/export-lifecycle.js', 'EXP-02',
    /exportBase64 must reject payload > MAX_EXPORT_BINARY_BYTES/,
    /if \(Number\.isFinite\(maxBytes\) && bytes\.byteLength > maxBytes\) \{/,
    (hit) => `if ((${hit}, false) && Number.isFinite(maxBytes) && bytes.byteLength > maxBytes) {`),
  esm('M-45D3-10', 'cloudflare/cloud-bff.js', 'CLD-01',
    /overwrite:false on existing project MUST return 409/,
    /if \(existing && data\.overwrite !== true\) \{/,
    (hit) => `if ((${hit}, false) && existing && data.overwrite !== true) {`),
  esm('M-45D3-11', 'js/agent/agent-core.js', 'CLD-02',
    /toErrorObject MUST preserve outcomeUnknown:true/,
    /\.\.\.\(e\.outcomeUnknown === true \? \{ outcomeUnknown: true \} : \{\}\),/,
    (hit) => `...((${hit}), {}),`),
];

let killed = 0;
const baselinePassed = new Set();
try {
  for (const spec of MUTATIONS) {
    if (!baselinePassed.has(spec.targetProbe)) {
      const baseProbe = createTrack45D3Probes().find((p) => p.id === spec.targetProbe);
      await withBoundedTimeout(baseProbe.run(), 20000, `${spec.id} baseline`);
      baselinePassed.add(spec.targetProbe);
    }
    const res = await withMutatedEsmCase(
      spec,
      async ({ deps, getActivationCount }) => {
        const probe = createTrack45D3Probes(deps).find((p) => p.id === spec.targetProbe);
        try {
          await withBoundedTimeout(probe.run(), 20000, `${spec.id} mutated`);
          return { killed: false, hits: getActivationCount(), error: null };
        } catch (error) {
          assert.ok(error instanceof assert.AssertionError, `${spec.id} crashed: ${error.stack}`);
          return { killed: true, hits: getActivationCount(), error };
        }
      },
      { mutatableSuffixes: MUTATABLE_SUFFIXES, loadDeps: loadMutatedDeps },
    );
    assert.equal(res.killed, true, `${spec.id} SURVIVED or missed: ${JSON.stringify(res)}`);
    assert.ok(res.hits > 0, `${spec.id} had 0 hits`);
    assert.match(String(res.error?.message || ''), spec.reason, `${spec.id} wrong failure reason: ${res.error?.message}`);
    console.log(`${spec.id}  ${spec.targetProbe}  hits=${res.hits}  PASS -> FAIL | ${String(res.error?.message || '').slice(0, 72)}`);
    killed += 1;
  }
  console.log(`\n${killed}/${MUTATIONS.length} Track 4.5D-3 mutations killed causally (0 survivors, 0 0-hit, 0 crashes)`);
} finally {
  disposeMutationLoader();
}

/**
 * Test-only in-memory ESM mutation loader built on Node's node:module registerHooks().
 * Reads production sources straight from disk, enforces exact single-site anchor matches,
 * propagates ?mut=<token> across static ES imports, injects in-branch activation counters,
 * and cleans up module state after each case without touching disk files or production hooks.
 */
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const DEFAULT_MUTATABLE_SUFFIXES = [
  '/js/ai/ai-copilot.js',
  '/js/ai/conversation-turns.js',
  '/js/core/studio-bridge.js',
];

const activeSpecs = new Map();
const activationCounts = new Map();
let installedHook = null;
let originalHit;
let sequence = 0;

function ensureHook() {
  if (installedHook) return;
  originalHit = Object.getOwnPropertyDescriptor(globalThis, "__WBS_MUT_HIT__");
  globalThis.__WBS_MUT_HIT__ = (token) => {
    activationCounts.set(token, (activationCounts.get(token) || 0) + 1);
  };
  installedHook = registerHooks({
    resolve(specifier, context, nextResolve) {
      const resolved = nextResolve(specifier, context);
      if (!context.parentURL) return resolved;
      const qIdx = context.parentURL.indexOf('?');
      if (qIdx === -1) return resolved;
      const parentParams = new URLSearchParams(context.parentURL.slice(qIdx + 1));
      const mutToken = parentParams.get('mut');
      if (!mutToken || !activeSpecs.has(mutToken)) return resolved;
      const spec = activeSpecs.get(mutToken);
      const suffixes = spec._mutatableSuffixes || DEFAULT_MUTATABLE_SUFFIXES;
      const cleanResolved = resolved.url.split('?')[0];
      if (!suffixes.some((s) => cleanResolved.endsWith(s))) return resolved;
      return { ...resolved, url: `${cleanResolved}?mut=${encodeURIComponent(mutToken)}` };
    },
    load(url, context, nextLoad) {
      const qIdx = url.indexOf('?');
      if (qIdx === -1) return nextLoad(url, context);
      const cleanUrl = url.slice(0, qIdx);
      const mutToken = new URLSearchParams(url.slice(qIdx + 1)).get('mut');
      if (!mutToken) return nextLoad(url, context);
      const spec = activeSpecs.get(mutToken);
      if (!spec || !cleanUrl.endsWith(`/${spec.targetFile}`)) {
        return nextLoad(url, context);
      }
      const loaded = nextLoad(cleanUrl, context);
      const src = typeof loaded.source === 'string'
        ? loaded.source
        : Buffer.from(loaded.source).toString('utf8');
      const countRe = new RegExp(spec.anchor.source, spec.anchor.flags.includes('g') ? spec.anchor.flags : `${spec.anchor.flags}g`);
      const matches = src.match(countRe) || [];
      assert.equal(
        matches.length,
        1,
        `Mutation ${spec.id} anchor in ${spec.targetFile} matched ${matches.length} sites (expected 1)`,
      );
      const hitCall = `globalThis.__WBS_MUT_HIT__?.(${JSON.stringify(mutToken)})`;
      const mutatedSource = src.replace(spec.anchor, (...args) => spec.replace(hitCall, ...args));
      assert.notEqual(mutatedSource, src, `Mutation ${spec.id} produced identical source`);
      return { format: 'module', source: mutatedSource, shortCircuit: true };
    },
  });
}

export async function withMutatedEsmCase(caseSpec, fn, options = {}) {
  ensureHook();
  const token = `${caseSpec.id}_${++sequence}`;
  const suffixes = options.mutatableSuffixes || DEFAULT_MUTATABLE_SUFFIXES;
  activeSpecs.set(token, { ...caseSpec, _mutatableSuffixes: suffixes });
  activationCounts.set(token, 0);
  const q = `?mut=${encodeURIComponent(token)}`;
  const importMut = (relPath) => import(`${pathToFileURL(path.join(ROOT, relPath)).href}${q}`);
  try {
    let deps;
    if (typeof options.loadDeps === 'function') {
      deps = await options.loadDeps(importMut);
    } else {
      const [copilotMod, turnsMod, bridgeMod] = await Promise.all([
        importMut('js/ai/ai-copilot.js'),
        importMut('js/ai/conversation-turns.js'),
        importMut('js/core/studio-bridge.js'),
      ]);
      deps = {
        AICopilot: copilotMod.AICopilot,
        conversationTurns: turnsMod,
        StudioBridge: bridgeMod.StudioBridge,
      };
    }
    return await fn({ deps, getActivationCount: () => activationCounts.get(token) || 0 });
  } finally {
    activeSpecs.delete(token);
    activationCounts.delete(token);
  }
}

export function disposeMutationLoader() {
  activeSpecs.clear();
  activationCounts.clear();
  if (installedHook) {
    if (originalHit) Object.defineProperty(globalThis, '__WBS_MUT_HIT__', originalHit);
    else delete globalThis.__WBS_MUT_HIT__;
    installedHook.deregister();
    installedHook = null;
  }
}

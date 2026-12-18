/**
 * @file execution-policy.js
 * @description Single source of truth for AI Copilot execution capabilities,
 * cap-scoped readOnly enforcement (CHAT-ISO-02), and temporary tool disablement (E_DISABLED).
 * Zero DOM dependencies so it runs identically in browser, Node tests, and Workers.
 */

import { getPolicyByAgentMethod } from '../agent/mcp-catalog.js';

export const EXECUTION_MODES = Object.freeze({
  FULL: 'full',
  READ_ONLY: 'read_only',
});

/**
 * Pure viewport inspection tools marked externalSideEffect=true in MCP catalog solely
 * because local MCP transport accepts optional save_path. Safe in read-only Copilot mode.
 */
export const READ_ONLY_OBSERVATION_ALLOWLIST = Object.freeze(new Set([
  'observe.screenshot',
  'observe.inspectSheet',
]));

export const STUDIO_GENERATE_3D_DISABLED_CODE = 'E_DISABLED';
export const STUDIO_GENERATE_3D_DISABLED_MESSAGE =
  'studio_generate_3d is temporarily disabled (E_DISABLED) until Track 4.11 Unified Generative Pipeline.';

export function buildStudioGenerateDisabledPayload() {
  return {
    success: false,
    ok: false,
    code: STUDIO_GENERATE_3D_DISABLED_CODE,
    error: {
      code: STUDIO_GENERATE_3D_DISABLED_CODE,
      message: STUDIO_GENERATE_3D_DISABLED_MESSAGE,
    },
  };
}

/**
 * Resolves the immutable execution policy for a single Copilot turn.
 * Locked onto turnPlan at turn admission so mid-turn UI toggles cannot escalate an in-flight turn.
 */
export function resolveCopilotExecutionPolicy(copilot = null, overrides = null) {
  const autoRunCode = overrides && typeof overrides.autoRunCode === 'boolean'
    ? overrides.autoRunCode
    : (copilot?.settings?.autoRunCode !== false);
  const readOnly = Boolean(overrides?.readOnly === true || !autoRunCode);
  if (readOnly) {
    return Object.freeze({
      mode: EXECUTION_MODES.READ_ONLY,
      readOnly: true,
      allowCodeExecution: false,
      allowSceneWrites: false,
      allowDestructive: false,
      allowExternalSideEffects: false,
    });
  }
  return Object.freeze({
    mode: EXECUTION_MODES.FULL,
    readOnly: false,
    allowCodeExecution: true,
    allowSceneWrites: true,
    allowDestructive: true,
    allowExternalSideEffects: true,
  });
}

/**
 * Classifies an agent tool against the canonical mcp-catalog policy map.
 * Fail-closed: unknown or uncataloged tools are treated as non-read-only writes.
 */
export function classifyToolPolicy(toolId, def = null) {
  const cleanId = String(toolId || '').trim().replace(/^agent\./, '');
  const catalogPolicy = cleanId ? getPolicyByAgentMethod(cleanId) : null;
  if (!catalogPolicy) {
    return Object.freeze({
      toolId: cleanId,
      cataloged: false,
      public: false,
      readOnly: false,
      destructive: Boolean(def?.requiresConfirm),
      externalSideEffect: true,
      txMode: 'shallow',
    });
  }
  const destructive = Boolean(catalogPolicy.destructive || def?.requiresConfirm);
  const readOnly = Boolean(
    catalogPolicy.readOnly === true
    && catalogPolicy.public === true
    && !destructive
    && catalogPolicy.txMode === 'none',
  );
  return Object.freeze({
    toolId: cleanId,
    cataloged: true,
    public: Boolean(catalogPolicy.public),
    readOnly,
    destructive,
    externalSideEffect: Boolean(catalogPolicy.externalSideEffect),
    txMode: catalogPolicy.txMode,
  });
}

/**
 * Evaluates whether a tool call is permitted under the active execution policy.
 */
export function isToolAllowedUnderPolicy(toolId, execPolicy = null, def = null) {
  const policy = classifyToolPolicy(toolId, def);
  if (!execPolicy?.readOnly) {
    return { allowed: true, policy };
  }
  if (!policy.cataloged) {
    return {
      allowed: false,
      code: 'E_PERMISSION',
      message: `Tool "${policy.toolId}" is not cataloged as read-only and is blocked in read-only mode.`,
      policy,
    };
  }
  if (!policy.public || !policy.readOnly || policy.destructive) {
    return {
      allowed: false,
      code: 'E_PERMISSION',
      message: `Tool "${policy.toolId}" is disabled because autoRunCode is off (read-only mode).`,
      policy,
    };
  }
  if (policy.externalSideEffect && !READ_ONLY_OBSERVATION_ALLOWLIST.has(policy.toolId)) {
    return {
      allowed: false,
      code: 'E_PERMISSION',
      message: `Tool "${policy.toolId}" has external side effects and is disabled in read-only mode.`,
      policy,
    };
  }
  return { allowed: true, policy };
}

/**
 * Dynamically scopes a tool catalog for the current turn's execution policy.
 * When readOnly=true, only allowed read-only tools are advertised in the model prompt.
 */
export function filterCatalogForExecutionPolicy(catalog, execPolicy, rebuildCatalog = null) {
  if (!catalog || !execPolicy?.readOnly) return catalog;
  const allowedDefs = [];
  const excluded = [...(catalog.excluded || [])];
  for (const [id, def] of (catalog.defs instanceof Map ? catalog.defs.entries() : [])) {
    if (isToolAllowedUnderPolicy(id, execPolicy, def).allowed) {
      allowedDefs.push(def);
    } else {
      excluded.push(id);
    }
  }
  if (typeof rebuildCatalog === 'function') {
    const rebuilt = rebuildCatalog(allowedDefs);
    return {
      ...rebuilt,
      excluded: [...new Set([...(rebuilt.excluded || []), ...excluded])],
      readOnly: true,
    };
  }
  const defs = new Map(allowedDefs.map((d) => [d.id, d]));
  const text = allowedDefs.map((d) => `- ${d.id} — ${String(d.description || '').slice(0, 72)}`).join('\n');
  return { ids: [...defs.keys()], defs, text, excluded: [...new Set(excluded)], readOnly: true };
}

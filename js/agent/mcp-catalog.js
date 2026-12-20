/**
 * @file mcp-catalog.js
 * @description Single source of truth for External MCP tool contracts, schemas, policies and timeouts.
 * Shared across JS (Edge MCP, CommandRegistry, StudioBridge) and Python (studio_mcp.py reads the same JSONs).
 */
import coreCatalog from './catalog/core.json' with { type: 'json' };
import materialRenderCatalog from './catalog/material-render.json' with { type: 'json' };
import modelingSculptAnimCatalog from './catalog/modeling-sculpt-anim.json' with { type: 'json' };
import timelineRigPhysicsCatalog from './catalog/timeline-rig-physics.json' with { type: 'json' };
import diagnosticsCatalog from './catalog/diagnostics.json' with { type: 'json' };
import videoLookdevCatalog from './catalog/video-lookdev.json' with { type: 'json' };
import cloudExportCatalog from './catalog/cloud-export.json' with { type: 'json' };
import agentPoliciesCatalog from './catalog/agent-policies.json' with { type: 'json' };

export const ALLOWED_TX_MODES = Object.freeze(['none', 'shallow', 'deep', 'delta', 'staged', 'external', 'dynamic']);
export const MAX_CATALOG_TIMEOUT_MS = 120000;
export const MIN_CATALOG_TIMEOUT_MS = 1000;

export function validateCatalogEntries(entries) {
  if (!Array.isArray(entries) || entries.length === 0) {
    throw new Error('[mcp-catalog] Catalog must be a non-empty array.');
  }
  const seen = new Set();
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i];
    if (!entry || typeof entry !== 'object') {
      throw new Error(`[mcp-catalog] Entry at index ${i} must be an object.`);
    }
    const name = typeof entry.name === 'string' ? entry.name.trim() : '';
    if (!name) throw new Error(`[mcp-catalog] Entry at index ${i} missing tool name.`);
    if (seen.has(name)) throw new Error(`[mcp-catalog] Duplicate tool name "${name}".`);
    seen.add(name);

    if (!entry.inputSchema || entry.inputSchema.type !== 'object') {
      throw new Error(`[mcp-catalog] Tool "${name}" requires an object inputSchema.`);
    }
    if (!entry.policy || typeof entry.policy.public !== 'boolean' || typeof entry.policy.readOnly !== 'boolean') {
      throw new Error(`[mcp-catalog] Tool "${name}" missing valid policy object.`);
    }
    if (!ALLOWED_TX_MODES.includes(entry.policy.txMode)) {
      throw new Error(`[mcp-catalog] Tool "${name}" has invalid txMode "${entry.policy.txMode}".`);
    }
    const defMs = Number(entry.timeout?.defaultMs);
    const maxMs = Number(entry.timeout?.maxMs);
    if (!Number.isFinite(defMs) || !Number.isFinite(maxMs) || defMs < MIN_CATALOG_TIMEOUT_MS || maxMs > MAX_CATALOG_TIMEOUT_MS || defMs > maxMs) {
      throw new Error(`[mcp-catalog] Tool "${name}" has invalid timeout bounds (${defMs}/${maxMs}).`);
    }
    if (!entry.target || !entry.target.kind) {
      throw new Error(`[mcp-catalog] Tool "${name}" missing target definition.`);
    }
    if (!entry.resultContract || !entry.resultContract.contentKind) {
      throw new Error(`[mcp-catalog] Tool "${name}" missing resultContract.`);
    }
  }
  return true;
}

const ALL_RAW_ENTRIES = [
  ...coreCatalog,
  ...materialRenderCatalog,
  ...modelingSculptAnimCatalog,
  ...timelineRigPhysicsCatalog,
  ...diagnosticsCatalog,
  ...videoLookdevCatalog,
  ...cloudExportCatalog,
];
validateCatalogEntries(ALL_RAW_ENTRIES);

export const MCP_CATALOG = Object.freeze(ALL_RAW_ENTRIES);
export const MCP_TOOL_MAP = new Map(MCP_CATALOG.map((entry) => [entry.name, entry]));

const METHOD_POLICY_MAP = new Map();
for (const entry of MCP_CATALOG) {
  const methods = Array.isArray(entry.target?.methods) ? entry.target.methods : [];
  const readOnlySet = new Set(Array.isArray(entry.target?.readOnlyMethods) ? entry.target.readOnlyMethods : []);
  const destructiveSet = new Set(Array.isArray(entry.target?.destructiveMethods) ? entry.target.destructiveMethods : []);
  for (const method of methods) {
    const isDestructive = destructiveSet.has(method) || Boolean(entry.policy.destructive);
    const isReadOnly = readOnlySet.has(method) || Boolean(entry.policy.readOnly);
    METHOD_POLICY_MAP.set(method, Object.freeze({
      toolName: entry.name,
      public: Boolean(entry.policy.public),
      readOnly: isReadOnly && !isDestructive,
      destructive: isDestructive,
      requireConfirm: Boolean(entry.policy.requireConfirm) || isDestructive,
      txMode: isReadOnly ? 'none' : (entry.policy.txMode === 'dynamic' ? 'shallow' : entry.policy.txMode),
      externalSideEffect: Boolean(entry.policy.externalSideEffect),
      defaultMs: entry.timeout.defaultMs,
      maxMs: entry.timeout.maxMs,
    }));
  }
}

for (const [method, policy] of Object.entries(agentPoliciesCatalog || {})) {
  if (!policy || typeof policy !== 'object' || typeof policy.public !== 'boolean' || typeof policy.readOnly !== 'boolean') {
    throw new Error(`[mcp-catalog] Invalid agent policy for "${method}".`);
  }
  const existing = METHOD_POLICY_MAP.get(method);
  const isDestructive = Boolean(policy.destructive);
  const isReadOnly = Boolean(policy.readOnly) && !isDestructive;
  METHOD_POLICY_MAP.set(method, Object.freeze({
    toolName: existing?.toolName || null,
    public: Boolean(policy.public),
    readOnly: isReadOnly,
    destructive: isDestructive,
    requireConfirm: Boolean(policy.requireConfirm) || isDestructive,
    txMode: isReadOnly ? 'none' : (policy.txMode || existing?.txMode || 'shallow'),
    externalSideEffect: Boolean(policy.externalSideEffect),
    defaultMs: Number(policy.defaultMs) || existing?.defaultMs || 20000,
    maxMs: Number(policy.maxMs) || existing?.maxMs || MAX_CATALOG_TIMEOUT_MS,
  }));
}

export function getTransportSchemaExceptions() {
  const out = {};
  for (const entry of MCP_CATALOG) {
    const localProps = entry.transportExceptions?.localOnlyProperties;
    if (!localProps || typeof localProps !== 'object') continue;
    out[entry.name] = Object.freeze({
      localOnlyProperties: Object.freeze(Object.keys(localProps)),
      properties: Object.freeze({ ...localProps }),
      reason: String(entry.transportExceptions.reason || ''),
    });
  }
  return Object.freeze(out);
}

export function toMcpToolDefinitions({ transport = 'edge' } = {}) {
  const includeLocal = transport === 'local' || transport === 'python';
  return Object.freeze(
    MCP_CATALOG.map(({ name, description, inputSchema, transportExceptions }) => {
      if (includeLocal && transportExceptions?.localOnlyProperties) {
        const mergedSchema = {
          ...inputSchema,
          properties: {
            ...(inputSchema.properties || {}),
            ...transportExceptions.localOnlyProperties,
          },
        };
        return Object.freeze({ name, description, inputSchema: mergedSchema });
      }
      return Object.freeze({ name, description, inputSchema });
    }),
  );
}

export function getToolContract(name) {
  return MCP_TOOL_MAP.get(String(name || '').trim()) || null;
}

export function getPolicyByAgentMethod(method) {
  const clean = String(method || '').trim().replace(/^agent\./, '');
  return METHOD_POLICY_MAP.get(clean) || null;
}

export function resolveToolTimeoutMs(nameOrMethod, requestedMs = null) {
  const clean = String(nameOrMethod || '').trim().replace(/^agent\./, '');
  const contract = MCP_TOOL_MAP.get(clean);
  const methodPolicy = contract ? null : METHOD_POLICY_MAP.get(clean);
  const defaultMs = contract?.timeout?.defaultMs ?? methodPolicy?.defaultMs ?? 20000;
  const maxMs = contract?.timeout?.maxMs ?? methodPolicy?.maxMs ?? MAX_CATALOG_TIMEOUT_MS;
  const num = Number(requestedMs);
  if (!Number.isFinite(num) || num <= 0) return defaultMs;
  return Math.max(MIN_CATALOG_TIMEOUT_MS, Math.min(maxMs, Math.round(num)));
}

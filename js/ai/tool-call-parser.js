/**
 * @file tool-call-parser.js
 * @description Standalone zero-DOM tool catalog builder, protocol prompt formatter,
 * and JSON tool-call extractor shared by AgentOrchestrator and AgentToolBridge.
 */
import { stripThinkingTags } from './scene-digest.js';

/**
 * Loads canonical API_TOOL_DEFS manifest (falling back to runtime agent introspection in dist bundles).
 */
export async function loadToolDefinitions(options = {}) {
  try {
    const mod = await import('../agent/agent-manifest.js');
    if (Array.isArray(mod.API_TOOL_DEFS) && mod.API_TOOL_DEFS.length) return mod.API_TOOL_DEFS;
  } catch (_) {}
  const scope = typeof window !== 'undefined' ? window : globalThis;
  return introspectAgentTools(options.agent || scope.agent || null);
}

/** Generates a minimal catalog directly from an agent facade when manifest is unavailable. */
export function introspectAgentTools(agent) {
  const defs = [];
  if (!agent || typeof agent !== 'object') return defs;
  for (const [namespace, value] of Object.entries(agent)) {
    if (!value || typeof value !== 'object') continue;
    for (const [name, fn] of Object.entries(value)) {
      if (typeof fn !== 'function') continue;
      defs.push({
        id: `${namespace}.${name}`,
        description: `Agent tool ${namespace}.${name}`,
        argsSchema: { prefixItems: [], minItems: 0 },
        agentCallable: true,
      });
    }
  }
  return defs;
}

function requiredCount(def) {
  const min = def?.argsSchema?.minItems;
  return Number.isFinite(min) ? min : 0;
}

function shortType(schema) {
  if (!schema) return 'any';
  if (schema.const) return JSON.stringify(schema.const);
  if (Array.isArray(schema.enum)) return schema.enum.slice(0, 4).map(String).join('|');
  if (schema.type === 'array') return 'array';
  if (schema.type === 'object') return 'object';
  if (Array.isArray(schema.anyOf)) return 'any';
  return schema.type || 'any';
}

/**
 * Builds a character-budgeted domain-grouped prompt catalog from tool definitions.
 */
export function buildToolCatalog(definitions = [], options = {}) {
  const allow = Array.isArray(options.allow) && options.allow.length ? new Set(options.allow) : null;
  const excluded = new Set(options.exclude || []);
  if (!options.allowExec) excluded.add('exec');

  const defs = new Map();
  const excludedIds = [];
  const domainGroups = new Map([
    ['scene', []],
    ['geometry', []],
    ['material', []],
    ['animation', []],
    ['export', []],
    ['observe', []],
    ['other', []],
  ]);

  const classifyDomain = (id) => {
    const s = String(id).toLowerCase();
    if (/^(scene\.|object\.|select|transform|group|parent|clear|undo|redo)/.test(s)) return 'scene';
    if (/^(geom|mesh|cad|loft|curve|mod|bevel|subdiv|boolean|sculpt|edit)/.test(s)) return 'geometry';
    if (/^(mat|pbr|tex|light|env|sky|render|post|camera)/.test(s)) return 'material';
    if (/^(anim|rig|mocap|pose|timeline|keyframe|phys)/.test(s)) return 'animation';
    if (/^(export|import|load|save|share|embed|cloud|glb|gltf)/.test(s)) return 'export';
    if (/^(inspect|budget|obs|shot|screen|ui\.|view|get|list|search|status|info)/.test(s)) return 'observe';
    return 'other';
  };

  for (const def of definitions) {
    const id = def?.id || def?.toolId;
    if (!def || !id) continue;
    if (def.agentCallable === false || def.browserOnly) continue;
    if (excluded.has(id)) {
      excludedIds.push(id);
      continue;
    }
    if (allow && !allow.has(id)) continue;

    defs.set(id, def);
    const args = def.argsSchema && Array.isArray(def.argsSchema.prefixItems)
      ? def.argsSchema.prefixItems
      : [];
    const signature = args
      .map((schema, index) => `${index}:${shortType(schema)}${args.length && index >= requiredCount(def) ? '?' : ''}`)
      .join(', ');
    const description = String(def.description || '').replace(/\s+/g, ' ').slice(0, 72);
    const line = `- ${id}(${signature}) — ${description}${def.requiresConfirm ? ' [DESTRUCTIVE: confirm]' : ''}`;
    domainGroups.get(classifyDomain(id)).push(line);
  }

  const maxChars = Number.isFinite(options.maxCatalogChars) ? options.maxCatalogChars : 12000;
  const sections = [];
  let charBudget = 0;
  for (const [domain, groupLines] of domainGroups) {
    if (!groupLines.length) continue;
    const header = `## ${domain}`;
    if (charBudget + header.length + 2 > maxChars) break;
    const kept = [header];
    charBudget += header.length + 1;
    for (const line of groupLines) {
      if (charBudget + line.length + 1 > maxChars - 2) {
        kept.push('…');
        charBudget = maxChars;
        break;
      }
      kept.push(line);
      charBudget += line.length + 1;
    }
    sections.push(kept.join('\n'));
    if (charBudget >= maxChars) break;
  }
  const text = sections.join('\n');

  return { ids: [...defs.keys()], defs, text, excluded: excludedIds };
}

/**
 * Formats the system-prompt Agent Tool Protocol block scoped to the active turn catalog.
 */
export function buildToolProtocolPrompt(catalog, maxSteps = 6) {
  const lines = [
    '',
    '=== 3. AGENT TOOL PROTOCOL (JSON tools — ONLY when needed) ===',
    '- Visible scene objects are already in LIVE SCENE DIGEST. Answer scene summary questions directly from it (use scene.tree / scene.info ONLY if agentId, bones, or material/UV details are needed).',
  ];
  if (catalog?.readOnly) {
    lines.push('- [READ-ONLY MODE] autoRunCode is disabled: ONLY read-only inspection tools are allowed; scene writes, deletions, exports, and code execution are forbidden.');
  } else if (catalog?.defs instanceof Map && catalog.defs.has('object.create')) {
    lines.push('- Prefer structured JSON tools (`object.create`, `object.transform`, `material.set`, `scene.rename`, `camera.frame`, `undo`) for standard scene edits. Use a ```javascript``` block ONLY when complex procedural geometry is required. NEVER claim scene changes without a tool call or code block.');
  } else {
    lines.push('- To CREATE, EDIT, or CLEAR objects (`studio.addCube`, `studio.clearScene()`), prefer replying with ONE ```javascript``` block instead of JSON tools. NEVER say "Đã thêm/xoá" without a ```javascript``` block or JSON tool call.');
  }
  lines.push(
    '- When a tool call IS needed, output ONLY ONE ```json``` block (`maxSteps=' + maxSteps + '`), e.g.: ```json\n{"tool":"scene.tree","args":[{"compact":true}]}\n```',
    '',
    'Available tools:',
    catalog?.text || '(none)',
  );
  return lines.join('\n');
}

/** Finds the first balanced JSON object while respecting escaped strings. */
export function findBalancedJson(text) {
  const source = String(text || '');
  const start = source.indexOf('{');
  if (start === -1) return null;

  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < source.length; i += 1) {
    const char = source[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') inString = true;
    else if (char === '{') depth += 1;
    else if (char === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(start, i + 1);
    }
  }
  return null;
}

function normalizeSingleToolCall(value) {
  if (!value || typeof value !== 'object') return null;
  const tool = value.tool || value.toolId || value.method || (typeof value.name === 'string' && !value.final ? value.name : null);
  if (!tool || typeof tool !== 'string') return null;

  let args = value.args ?? value.arguments ?? [];
  if (typeof args === 'string') {
    try {
      args = JSON.parse(args);
    } catch (_) {
      return null;
    }
  }
  if (!Array.isArray(args)) args = [args];
  const out = { tool, args };
  if (value.id !== undefined && value.id !== null && String(value.id).trim() !== '') {
    out.id = String(value.id).trim();
  }
  return out;
}

function normalizeToolCallList(value) {
  if (!value || typeof value !== 'object') return null;

  if (Array.isArray(value.tool_calls) && value.tool_calls.length) {
    const list = [];
    for (const entry of value.tool_calls) {
      const call = normalizeSingleToolCall(entry);
      if (!call) return { error: 'E_TOOL_BATCH_INVALID', message: 'Batch tool_calls chứa phần tử không hợp lệ.' };
      list.push(call);
    }
    return list;
  }

  const single = normalizeSingleToolCall(value);
  return single ? [single] : null;
}

function parseJsonWithToolCalls(candidate) {
  const trimmed = String(candidate || '').trim();
  if (!trimmed.startsWith('{')) {
    const start = trimmed.indexOf('{');
    if (start === -1) return null;
    const balanced = findBalancedJson(trimmed.slice(start));
    if (!balanced) return null;
    return parseJsonWithToolCalls(balanced);
  }
  let value;
  try {
    value = JSON.parse(trimmed);
  } catch (_) {
    const balanced = findBalancedJson(trimmed);
    if (!balanced || balanced === trimmed) return null;
    return parseJsonWithToolCalls(balanced);
  }
  return normalizeToolCallList(value);
}

/** Extracts the first structured tool call from a model response (or null if final prose). */
export function extractToolCall(text) {
  const calls = extractToolCalls(text);
  return Array.isArray(calls) && calls.length ? calls[0] : null;
}

/** Extracts all structured tool calls (single or `tool_calls` batch) after stripping `<think>` blocks. */
export function extractToolCalls(text) {
  const raw = stripThinkingTags(text);
  if (!raw) return null;

  const fenced = [...raw.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)].map((match) => match[1]);
  const candidates = [...fenced, raw];

  for (const candidate of candidates) {
    const parsed = parseJsonWithToolCalls(candidate);
    if (parsed) return parsed;
    const embedded = findBalancedJson(candidate);
    if (embedded) {
      const nested = parseJsonWithToolCalls(embedded);
      if (nested) return nested;
    }
  }
  return null;
}

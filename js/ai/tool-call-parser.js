/**
 * @file tool-call-parser.js
 * @description Standalone zero-DOM progressive tool catalog builder, protocol prompt formatter,
 * and JSON tool-call extractor shared by AgentOrchestrator and AgentToolBridge.
 * Orders domains dynamically per turn (Core -> active skills -> live scene cues -> rest)
 * while retaining 100% of eligible tool definitions in `catalog.defs`.
 */
import { stripThinkingTags } from './scene-digest.js';

export async function loadToolDefinitions(options = {}) {
  try {
    const mod = await import('../agent/agent-manifest.js');
    if (Array.isArray(mod.API_TOOL_DEFS) && mod.API_TOOL_DEFS.length) return mod.API_TOOL_DEFS;
  } catch (_) {}
  const scope = typeof window !== 'undefined' ? window : globalThis;
  return introspectAgentTools(options.agent || scope.agent || null);
}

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

const CORE_FOUNDATION_IDS = new Set([
  'scene.tree', 'scene.find', 'scene.info', 'scene.select', 'scene.focus', 'scene.rename',
  'scene.delete', 'scene.clear', 'object.create', 'object.transform',
  'diag.intel', 'diag.spatial', 'diag.framing', 'diag.budget',
  'observe.state', 'camera.list', 'camera.frame',
  'docs.search', 'docs.get', 'undo', 'redo', 'caps',
]);

const SKILL_TO_DOMAINS = Object.freeze({
  'cad-modeling': ['cad', 'edit-modifiers'],
  'surface-pbr': ['surface-uv-pbr'],
  'camera-lighting': ['camera-lookdev-video'],
  'character-mocap': ['rig-character', 'timeline-nla'],
  'edit-modifiers': ['edit-modifiers'],
  'physics-rapier': ['physics'],
  'sculpt-polypaint': ['sculpt-polypaint'],
  'paint-bake': ['paint-bake', 'surface-uv-pbr'],
  'shader-graph': ['shader-graph'],
  'timeline-nla': ['timeline-nla', 'rig-character'],
  'runtime-budget': ['diagnostics-lod-collections'],
  'budget-export': ['cloud-export-assets'],
  'reference-3d': ['sculpt-polypaint', 'camera-lookdev-video'],
  'studio-guide': ['ui-session-util'],
});

const DEFAULT_DOMAIN_ORDER = Object.freeze([
  'core',
  'diagnostics-lod-collections',
  'cad',
  'edit-modifiers',
  'surface-uv-pbr',
  'shader-graph',
  'paint-bake',
  'sculpt-polypaint',
  'camera-lookdev-video',
  'rig-character',
  'timeline-nla',
  'physics',
  'cloud-export-assets',
  'ui-session-util',
]);

function classifyDomain(id) {
  const s = String(id).trim();
  if (CORE_FOUNDATION_IDS.has(s) || /^(scene|object)\./.test(s)) return 'core';
  if (/^(diag|lod|collection|inspect)\./.test(s) || /^observe\.(logs|performance)$/.test(s)) return 'diagnostics-lod-collections';
  if (/^cad\./.test(s)) return 'cad';
  if (/^(edit|modifier|geom|mesh)\./.test(s)) return 'edit-modifiers';
  if (/^(sculpt\.|paint\.|observe\.(inspectSheet|screenshot))/.test(s)) return 'sculpt-polypaint';
  if (/^(material|mat|uv|decal)\./.test(s)) return 'surface-uv-pbr';
  if (/^(paintLayer\.|bake\.)/.test(s)) return 'paint-bake';
  if (/^shader\./.test(s)) return 'shader-graph';
  if (/^(camera\.|render\.|lookdev\.|video\.)/.test(s)) return 'camera-lookdev-video';
  if (/^(rig\.|anim\.)/.test(s)) return 'rig-character';
  if (/^timeline\./.test(s)) return 'timeline-nla';
  if (/^physics\./.test(s)) return 'physics';
  if (/^(export\.|cloud\.|embed\.|assets\.|community\.)/.test(s)) return 'cloud-export-assets';
  return 'ui-session-util';
}

function resolveDomainOrder(activeSkillIds = [], liveScene = '') {
  const order = ['core'];
  const seen = new Set(order);
  const add = (dom) => {
    if (dom && !seen.has(dom) && DEFAULT_DOMAIN_ORDER.includes(dom)) {
      seen.add(dom);
      order.push(dom);
    }
  };
  for (const skillId of (Array.isArray(activeSkillIds) ? activeSkillIds : [])) {
    for (const dom of (SKILL_TO_DOMAINS[skillId] || [])) add(dom);
  }
  const live = String(liveScene || '').toLowerCase();
  if (/\bbrep\b/.test(live)) add('cad');
  if (/\brig\b/.test(live)) add('rig-character');
  if (/\bmodifiers?\b/.test(live)) add('edit-modifiers');
  if (/\bshader[- ]graph\b/.test(live)) add('shader-graph');
  if (/\bpaint[- ]layers?\b/.test(live)) add('paint-bake');
  if (/\bphysics\b/.test(live)) add('physics');
  if (/spatial alerts:/.test(live)) add('diagnostics-lod-collections');
  if (/lighting: unlit/.test(live)) add('camera-lookdev-video');
  for (const dom of DEFAULT_DOMAIN_ORDER) add(dom);
  return order;
}

/**
 * Builds a character-budgeted, skill- and scene-aware prompt catalog from tool definitions.
 * `catalog.defs` always contains 100% of eligible tools even if omitted from prompt text.
 */
export function buildToolCatalog(definitions = [], options = {}) {
  const allow = Array.isArray(options.allow) && options.allow.length ? new Set(options.allow) : null;
  const excluded = new Set(options.exclude || []);
  if (!options.allowExec) excluded.add('exec');

  const defs = new Map();
  const excludedIds = [];
  const domainGroups = new Map(DEFAULT_DOMAIN_ORDER.map((d) => [d, []]));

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
    const args = def.argsSchema && Array.isArray(def.argsSchema.prefixItems) ? def.argsSchema.prefixItems : [];
    const signature = args.map((schema, index) => {
      const arg = (options.compactCatalog && def.params?.[index]?.name) || `${index}:${shortType(schema)}`;
      return arg + (index >= requiredCount(def) ? '?' : '');
    }).join(', ');
    const description = String(def.description || '').replace(/\s+/g, ' ').slice(0, 72);
    const detail = options.compactCatalog ? '' : ` — ${description}`;
    const line = `- ${id}(${signature})${detail}${def.requiresConfirm ? ' [DESTRUCTIVE: confirm]' : ''}`;
    domainGroups.get(classifyDomain(id)).push({ id, line });
  }

  const maxChars = Number.isFinite(options.maxCatalogChars) ? options.maxCatalogChars : 12000;
  const reserveForFooter = maxChars >= 800 ? Math.min(380, Math.floor(maxChars * 0.25)) : 0;
  const contentBudget = Math.max(0, maxChars - reserveForFooter);
  const domainOrder = resolveDomainOrder(options.activeSkillIds, options.liveScene);

  const sections = [];
  const shownIds = [];
  const omittedIds = [];
  const omittedDomains = [];
  let charBudget = 0;
  let truncated = false;

  for (const domain of domainOrder) {
    const entries = domainGroups.get(domain) || [];
    if (!entries.length) continue;
    if (truncated) {
      omittedDomains.push(domain);
      for (const e of entries) omittedIds.push(e.id);
      continue;
    }
    const header = `## ${domain}`;
    if (charBudget + header.length + 2 > contentBudget) {
      truncated = true;
      omittedDomains.push(domain);
      for (const e of entries) omittedIds.push(e.id);
      continue;
    }
    const kept = [header];
    charBudget += header.length + 1;
    let domainPartiallyOmitted = false;
    for (const entry of entries) {
      if (charBudget + entry.line.length + 1 > contentBudget) {
        domainPartiallyOmitted = true;
        truncated = true;
        omittedIds.push(entry.id);
        continue;
      }
      kept.push(entry.line);
      shownIds.push(entry.id);
      charBudget += entry.line.length + 1;
    }
    if (domainPartiallyOmitted) {
      omittedDomains.push(domain);
      kept.push('…');
    }
    sections.push(kept.join('\n'));
  }

  if (omittedIds.length > 0 && reserveForFooter > 0) {
    let footer = `## omitted_domains\n- Omitted for prompt budget (${omittedIds.length} tools in: ${omittedDomains.join(', ')}). Call docs.search("<keyword>") for signatures; all permitted tools remain directly callable.`;
    if (footer.length > reserveForFooter) {
      footer = `## omitted_domains\n- Omitted ${omittedIds.length} tools (${omittedDomains.slice(0, 6).join(', ')}${omittedDomains.length > 6 ? ', …' : ''}). Call docs.search("<keyword>").`;
    }
    if (sections.join('\n').length + 1 + footer.length <= maxChars) {
      sections.push(footer);
    }
  }
  const text = sections.join('\n');
  return {
    ids: [...defs.keys()],
    shownIds,
    omittedIds,
    domainOrder,
    defs,
    text,
    excluded: excludedIds,
  };
}

export function buildToolProtocolPrompt(catalog, maxSteps = 6, followUp = false) {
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
  if (followUp && catalog?.shownIds?.length) {
    const names = catalog.shownIds.map(id => catalog.defs.get(id)?.requiresConfirm ? id + ' [DESTRUCTIVE: confirm]' : id);
    lines.push('Use TOOL_RESULT as data. Do not repeat completed edits. Summarize if done, otherwise reply with one JSON {tool,args}.',
      'Available tools: ' + names.join(', '));
    if (catalog.defs.has('docs.search')) lines.push('Use docs.search for other permitted tools or missing argument details.');
    return lines.join('\n');
  }
  if (!catalog?.readOnly && catalog?.defs?.has?.('object.transform') && catalog.defs.has('material.set')) {
    lines.push('Use existing agentId from the digest. object.transform args: [agentId,{position:[x,y,z],relative:false}]. material.set args: [agentId,{baseColor:"#RRGGBB"}].');
  }
  lines.push(
    '- When a tool call IS needed, output ONLY ONE ```json``` block (`maxSteps=' + maxSteps + '`), e.g.: ```json\n{"tool":"scene.tree","args":[{"compact":true}]}\n```',
    '',
    'Available tools:',
    catalog?.text || '(none)',
  );
  return lines.join('\n');
}

export function findBalancedJson(text) {
  const source = String(text || '');
  const start = source.indexOf('{');
  if (start === -1) return null;
  let depth = 0, inString = false, escaped = false;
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
    try { args = JSON.parse(args); } catch (_) { return null; }
  }
  if (!Array.isArray(args)) args = [args];
  const out = { tool, args };
  if (value.id !== undefined && value.id !== null && String(value.id).trim() !== '') out.id = String(value.id).trim();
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
  try { value = JSON.parse(trimmed); } catch (_) {
    const balanced = findBalancedJson(trimmed);
    if (!balanced || balanced === trimmed) return null;
    return parseJsonWithToolCalls(balanced);
  }
  return normalizeToolCallList(value);
}

export function extractToolCall(text) {
  const calls = extractToolCalls(text);
  return Array.isArray(calls) && calls.length ? calls[0] : null;
}

export function extractToolCalls(text) {
  const raw = stripThinkingTags(text);
  if (!raw) return null;
  const fenced = [...raw.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)].map((match) => match[1]);
  for (const candidate of [...fenced, raw]) {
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

/**
 * AI Copilot ↔ Agent Tool Bridge (ADDITIVE — không sửa file nào của dự án).
 *
 * Vì `/api/ai/chat` hiện chỉ chuyển `model/messages/temperature` (không có
 * `tools`/`tool_calls`), cầu nối dùng **tool protocol bằng JSON** trong nội dung
 * trả về — tương thích mọi provider/model mà Copilot đang dùng:
 *
 *   1. Catalog 68 tool của `js/agent/agent-manifest.js` được nhét vào system prompt.
 *   2. Model trả về đúng một khối ```json {"tool":"scene.tree","args":[{}]} ```.
 *   3. Bridge gọi façade thật `window.agent.<namespace>.<method>(...args)`.
 *   4. Kết quả được gửi lại dưới dạng `TOOL_RESULT {...}` và lặp tới khi model
 *      trả lời cuối (có thể kèm ```javascript``` như Copilot vẫn xử lý).
 *
 * An toàn:
 *  - Chỉ gọi tool `agentCallable !== false`, bỏ tool `browserOnly`.
 *  - `exec` bị loại mặc định (opt-in bằng `allowExec: true`).
 *  - Tool phá huỷ (`scene.delete`, `scene.clear`, `assets.delete`) yêu cầu
 *    callback `approve()` trả true; nếu không -> `E_CONFIRM_REQUIRED`.
 *  - Timeout từng tool, giới hạn số bước, chặn args quá lớn.
 *
 * Gắn vào Copilot (runtime, không sửa code):
 *   const bridge = await import('./js/ai/agent-tool-bridge.js');
 *   await bridge.installToolCalling(window.aiCopilot, { agent: window.agent });
 *   // ... bridge.uninstallToolCalling(window.aiCopilot) để trả lại như cũ.
 */

import { stripThinkingTags } from './scene-digest.js';
import { createBridgeStreamTransport } from './bridge-stream-transport.js';
import { acquireSceneWriteLease } from '../core/mutation-guard.js';
import {
  resolveCopilotExecutionPolicy,
  isToolAllowedUnderPolicy,
  filterCatalogForExecutionPolicy,
} from './execution-policy.js';
import { serializeToolObservation, buildAgentTurnTrace } from './agent-observation.js';
import { createAgentOrchestrator } from './agent-orchestrator.js';

export const DESTRUCTIVE_TOOLS = Object.freeze(['scene.delete', 'scene.clear', 'assets.delete']);
export const TOOL_RESULT_PREFIX = 'TOOL_RESULT';
const DEFAULT_MAX_ARGS_BYTES = 200_000;
const MAX_TOOL_RESULT_CHARS = 8000;

function serializeToolResult(result) {
  return serializeToolObservation(result, { maxChars: MAX_TOOL_RESULT_CHARS });
}

/* -------------------------------------------------------------------------- */
/* Catalog                                                                    */
/* -------------------------------------------------------------------------- */

/**
 * Nạp định nghĩa tool thật (chỉ dùng trong trình duyệt / bundler).
 * Nếu manifest không import được (ví dụ chạy từ bản `dist/` chỉ có bundle),
 * fallback sang introspection façade `window.agent` — vẫn gọi được tool, chỉ
 * mất mô tả tham số chi tiết.
 */
export async function loadToolDefinitions(options = {}) {
  try {
    const mod = await import('../agent/agent-manifest.js');
    if (Array.isArray(mod.API_TOOL_DEFS) && mod.API_TOOL_DEFS.length) return mod.API_TOOL_DEFS;
  } catch (_) {}
  const scope = typeof window !== 'undefined' ? window : globalThis;
  return introspectAgentTools(options.agent || scope.agent || null);
}

/** Sinh catalog tối thiểu từ chính façade agent (không cần manifest). */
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
        agentCallable: true
      });
    }
  }
  return defs;
}

/**
 * @param {object[]} definitions  API_TOOL_DEFS
 * @param {object} [options]
 * @param {string[]} [options.allow]   chỉ những tool này (whitelist)
 * @param {string[]} [options.exclude] tool cần bỏ
 * @param {boolean} [options.allowExec=false]
 * @param {number} [options.maxCatalogChars=12000]
 * @returns {{ids: string[], defs: Map<string, object>, text: string, excluded: string[]}}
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
    if (!def || !def.id) continue;
    if (def.agentCallable === false || def.browserOnly) continue;
    if (excluded.has(def.id)) {
      excludedIds.push(def.id);
      continue;
    }
    if (allow && !allow.has(def.id)) continue;

    defs.set(def.id, def);
    const args = def.argsSchema && Array.isArray(def.argsSchema.prefixItems)
      ? def.argsSchema.prefixItems
      : [];
    const signature = args
      .map((schema, index) => `${index}:${shortType(schema)}${args.length && index >= requiredCount(def) ? '?' : ''}`)
      .join(', ');
    const description = String(def.description || '').replace(/\s+/g, ' ').slice(0, 72);
    const line = `- ${def.id}(${signature}) — ${description}${def.requiresConfirm ? ' [DESTRUCTIVE: confirm]' : ''}`;
    domainGroups.get(classifyDomain(def.id)).push(line);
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

/* -------------------------------------------------------------------------- */
/* Parsing                                                                    */
/* -------------------------------------------------------------------------- */

/**
 * Trích tool call đầu tiên khỏi câu trả lời của model.
 * Hỗ trợ: ```json {...}```, JSON trần, {tool_calls:[...]}, {name, arguments}.
 * Trả null nếu đây là câu trả lời cuối (không có tool call).
 */
export function extractToolCall(text) {
  const calls = extractToolCalls(text);
  return Array.isArray(calls) && calls.length ? calls[0] : null;
}

/**
 * Trích toàn bộ danh sách tool call hợp lệ từ một lượt phản hồi hoàn chỉnh.
 * Hỗ trợ single JSON tool call và batch `{"tool_calls":[...]}`.
 * Trả null nếu là câu trả lời cuối; trả `{ error }` nếu batch hỏng một phần.
 */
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

const UTF8_ENCODER = new TextEncoder();
const MAX_TOOL_ARGS = 6;
const MAX_UI_JSON_HOLD_CHARS = 65536;

function utf8ByteLength(str) {
  return UTF8_ENCODER.encode(String(str ?? '')).length;
}

function validateToolCallStatic(call, defs, { maxArgBytes = DEFAULT_MAX_ARGS_BYTES, maxArgs = MAX_TOOL_ARGS, resolve = null } = {}) {
  const toolId = String(call?.tool || '');
  const def = defs instanceof Map ? defs.get(toolId) : null;
  if (!toolId || (defs instanceof Map && defs.size > 0 && !def)) {
    return { code: 'E_UNKNOWN_TOOL', message: `Tool '${toolId}' không có trong catalog.` };
  }
  if (def && (def.agentCallable === false || def.browserOnly)) {
    return { code: 'E_UNSUPPORTED', message: `Tool '${toolId}' không gọi được từ agent.` };
  }
  if (resolve && !resolve(toolId)) {
    return { code: 'E_NOT_IMPLEMENTED', message: `Agent chưa cung cấp '${toolId}'.` };
  }
  if (call?.args !== undefined && !Array.isArray(call.args)) {
    return { code: 'E_INVALID_ARG', message: `Tham số của '${toolId}' phải là mảng.` };
  }
  const callArgs = Array.isArray(call?.args) ? call.args : [];
  if (callArgs.length > maxArgs) {
    return { code: 'E_INVALID_ARG', message: `Quá nhiều tham số (tối đa ${maxArgs}).` };
  }
  let serialized = '';
  try {
    serialized = JSON.stringify(callArgs);
  } catch (_) {
    return { code: 'E_INVALID_ARG', message: 'args không serialize được.' };
  }
  if (utf8ByteLength(serialized) > maxArgBytes) {
    return { code: 'E_INVALID_ARG', message: 'args quá lớn.' };
  }
  return null;
}

function isToolJsonObject(candidate) {
  try {
    const parsed = JSON.parse(candidate);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
    if (Array.isArray(parsed.tool_calls) && parsed.tool_calls.length > 0) return true;
    if (typeof parsed.tool === 'string' || typeof parsed.toolId === 'string' || typeof parsed.method === 'string') return true;
    if (typeof parsed.name === 'string' && !parsed.final) return true;
    return false;
  } catch (_) {
    return false;
  }
}

function createUiToolJsonFilter(emitText) {
  let inJson = false;
  let depth = 0;
  let inStr = false;
  let esc = false;
  let buf = '';
  let oversized = false;
  const looksLikeToolKey = (s) => /"(?:tool|tool_calls|toolId|method)"\s*:/.test(s);

  const push = (delta) => {
    const text = String(delta || '');
    if (!text) return;
    let plain = '';
    for (let i = 0; i < text.length; i += 1) {
      const ch = text[i];
      if (!inJson) {
        if (ch === '{') {
          if (plain) { emitText(plain); plain = ''; }
          inJson = true;
          depth = 1;
          inStr = false;
          esc = false;
          buf = '{';
        } else {
          plain += ch;
        }
      } else {
        // A tool key may appear last. Keep scanning structure without retaining
        // or displaying an oversized candidate in the transient preview.
        if (!oversized && buf.length >= MAX_UI_JSON_HOLD_CHARS) {
          oversized = true;
          buf = '';
        }
        if (!oversized) buf += ch;
        if (inStr) {
          if (esc) esc = false;
          else if (ch === '\\') esc = true;
          else if (ch === '"') inStr = false;
        } else if (ch === '"') {
          inStr = true;
        } else if (ch === '{') {
          depth += 1;
        } else if (ch === '}') {
          depth -= 1;
          if (depth === 0) {
            inJson = false;
            if (!oversized && !isToolJsonObject(buf)) emitText(buf);
            oversized = false;
            buf = '';
          }
        }

      }
    }
    if (plain) emitText(plain);
  };

  const finish = (suppressPending = false) => {
    if (inJson && buf) {
      if (!suppressPending && !looksLikeToolKey(buf)) emitText(buf);
      inJson = false;
      buf = '';
    }
  };

  return { push, finish };
}

/** Tìm object JSON cân bằng đầu tiên (tôn trọng chuỗi escape). */
function findBalancedJson(text) {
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

/* -------------------------------------------------------------------------- */
/* Executor                                                                   */
/* -------------------------------------------------------------------------- */

/**
 * @param {object} agent  façade `window.agent`
 * @param {object} [options]
 * @param {(info:{tool:string,args:any[]})=>Promise<boolean>|boolean} [options.approve]
 * @param {number} [options.timeoutMs=20000]
 * @param {number} [options.maxArgBytes]
 * @returns {{execute:(call:{tool:string,args:any[]})=>Promise<object>}}
 */
export function createAgentExecutor(agent, options = {}) {
  const defs = options.defs instanceof Map ? options.defs : new Map();
  const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : 20000;
  const maxArgBytes = Number.isFinite(options.maxArgBytes) ? options.maxArgBytes : DEFAULT_MAX_ARGS_BYTES;
  const approve = typeof options.approve === 'function' ? options.approve : null;
  const onConfirmedDestructive = typeof options.onConfirmedDestructive === 'function' ? options.onConfirmedDestructive : null;

  const FORBIDDEN_SEGMENTS = new Set(['prototype', 'constructor', '__proto__']);
  const resolve = (toolId) => {
    const clean = String(toolId || '').trim();
    if (!clean) return null;
    const parts = clean.split('.');
    if (parts.some((p) => !p || FORBIDDEN_SEGMENTS.has(p))) return null;
    if (parts.length === 1) {
      const fn = agent && Object.hasOwn(agent, parts[0]) ? agent[parts[0]] : null;
      return typeof fn === 'function' ? fn : null;
    }
    if (parts.length !== 2) return null;
    const namespace = agent && Object.hasOwn(agent, parts[0]) ? agent[parts[0]] : null;
    const fn = namespace && Object.hasOwn(namespace, parts[1]) ? namespace[parts[1]] : null;
    return typeof fn === 'function' ? fn : null;
  };

  const validateStatic = (call) => validateToolCallStatic(call, defs, { maxArgBytes, resolve });

  const execute = async ({ tool, args } = {}, { signal = null, readOnly = false, execPolicy = null } = {}) => {
    const toolId = String(tool || '');
    const def = defs.get(toolId);
    const callArgs = Array.isArray(args) ? args : [];
    const staticErr = validateStatic({ tool: toolId, args: callArgs });
    if (staticErr) return fail(toolId, staticErr.code, staticErr.message);
    if (signal?.aborted) return fail(toolId, 'E_ABORTED', 'Đã dừng yêu cầu AI theo thao tác của bạn.');

    const effectivePolicy = execPolicy || (readOnly ? resolveCopilotExecutionPolicy(null, { readOnly: true }) : null);
    if (effectivePolicy?.readOnly) {
      const decision = isToolAllowedUnderPolicy(toolId, effectivePolicy, def);
      if (!decision.allowed) {
        return fail(toolId, decision.code || 'E_PERMISSION', decision.message);
      }
    }

    const destructive = Boolean(def && def.requiresConfirm) || DESTRUCTIVE_TOOLS.includes(toolId);
    if (destructive) {
      if (!approve) {
        return fail(toolId, 'E_CONFIRM_REQUIRED', `'${toolId}' cần người dùng xác nhận.`);
      }
      let approved = false;
      try {
        approved = await approve({ tool: toolId, args: callArgs, signal });
      } catch (_) {
        approved = false;
      }
      if (!approved) {
        return signal?.aborted
          ? fail(toolId, 'E_ABORTED', 'Đã dừng yêu cầu AI theo thao tác của bạn.')
          : fail(toolId, 'E_CONFIRM_REQUIRED', `Người dùng chưa xác nhận '${toolId}'.`);
      }
    }

    const fn = resolve(toolId);
    let timer = null;
    try {
      const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => reject(Object.assign(new Error('timeout'), { code: 'E_TIMEOUT' })), timeoutMs);
      });
      const result = await Promise.race([
        Promise.resolve().then(() => {
          if (signal?.aborted) {
            throw Object.assign(new Error('Đã dừng yêu cầu AI theo thao tác của bạn.'), { code: 'E_ABORTED' });
          }
          if (typeof agent?._invokeWithContext === 'function') {
            return agent._invokeWithContext(toolId, callArgs, {
              signal,
              toolId,
              ownerToken: Symbol(`bridge:${toolId}`),
              readOnly: Boolean(effectivePolicy?.readOnly),
            });
          }
          return fn(...callArgs);
        }),
        timeout,
      ]);
      if (result && typeof result === 'object' && 'ok' in result) {
        if (!result.ok && destructive && result.error?.code === 'E_NEEDS_CONFIRM' && onConfirmedDestructive) {
          if (signal?.aborted) return fail(toolId, 'E_ABORTED', 'Đã dừng yêu cầu AI theo thao tác của bạn.');
          const fallbackData = await onConfirmedDestructive(toolId, callArgs, { signal });
          if (fallbackData) return { tool: toolId, ok: true, data: fallbackData };
          if (signal?.aborted) return fail(toolId, 'E_ABORTED', 'Đã dừng yêu cầu AI theo thao tác của bạn.');
        }
        return result.ok
          ? { tool: toolId, ok: true, data: result.data ?? result.value ?? null,
              ...(result.committedTxId ? { committedTxId: result.committedTxId } : {}) }
          : { tool: toolId, ok: false, error: result.error || { code: 'E_AGENT', message: 'Agent trả lỗi.' } };
      }
      return { tool: toolId, ok: true, data: result ?? null };
    } catch (err) {
      const code = err && err.code ? String(err.code) : 'E_TOOL';
      if (code === 'E_ABORTED') {
        return fail(toolId, 'E_ABORTED', err?.message || 'Đã dừng yêu cầu AI theo thao tác của bạn.');
      }
      if (destructive && code === 'E_NEEDS_CONFIRM' && onConfirmedDestructive) {
        if (signal?.aborted) return fail(toolId, 'E_ABORTED', 'Đã dừng yêu cầu AI theo thao tác của bạn.');
        try {
          const fallbackData = await onConfirmedDestructive(toolId, callArgs, { signal });
          if (fallbackData) return { tool: toolId, ok: true, data: fallbackData };
          if (signal?.aborted) return fail(toolId, 'E_ABORTED', 'Đã dừng yêu cầu AI theo thao tác của bạn.');
        } catch (fbErr) {
          return fail(toolId, fbErr?.code || 'E_TOOL', fbErr?.message || String(fbErr));
        }
      }
      return fail(toolId, code, err && err.message ? err.message : String(err));
    } finally {
      if (timer) clearTimeout(timer);
    }
  };

  return { execute, validateStatic };
}

function fail(tool, code, message) {
  return { tool, ok: false, error: { code, message } };
}

/**
 * Shared production handler for confirmed destructive Copilot tools (`scene.clear` / `scene.delete`),
 * wired by js/app.js. Guards every mutation point (including after async `agent.scene.info`)
 * against abort signals and acquires the shared SceneManager write lease.
 */
export function createConfirmedDestructiveHandler({ sceneManager, studio, aiCopilot = null, outliner = null } = {}) {
  return async function onConfirmedDestructive(tool, args = [], opts = {}) {
    const signal = opts?.signal || null;
    if (signal?.aborted) return null;
    const sm = sceneManager;
    if (tool === 'scene.clear') {
      const lease = sm
        ? await acquireSceneWriteLease(sm, { kind: 'destructive', label: 'scene.clear', signal, waitUnwindingMs: 5000 })
        : null;
      try {
        if (signal?.aborted) return null;
        studio?.clearScene?.();
        if (aiCopilot?.conversationContext) {
          aiCopilot.conversationContext.createdObjects = [];
          aiCopilot.conversationContext.lastModelType = null;
        }
        outliner?.render?.();
        if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
          window.dispatchEvent(new CustomEvent('blender:scene-updated'));
        }
        return { cleared: true };
      } finally {
        lease?.release?.();
      }
    }
    if (tool === 'scene.delete' && args[0] && sm) {
      const targetId = String(args[0]);
      let obj = [...(sm.objects?.values?.() || [])].find(
        (o) => o?.userData?.agentId === targetId || o?.userData?.id === targetId || o?.uuid === targetId || o?.name === targetId,
      );
      if (!obj && typeof window !== 'undefined' && window.agent?.scene?.info) {
        if (signal?.aborted) return null;
        const info = await window.agent.scene.info(targetId).catch(() => null);
        const uuid = info?.data?.uuid;
        if (uuid) obj = [...(sm.objects?.values?.() || [])].find((o) => o?.uuid === uuid);
      }
      if (signal?.aborted || !obj) return null;
      const lease = await acquireSceneWriteLease(sm, { kind: 'destructive', label: 'scene.delete', signal, waitUnwindingMs: 5000 });
      try {
        if (signal?.aborted || !obj.parent) return null;
        sm.removeObject(obj, true, false);
        outliner?.render?.();
        if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
          window.dispatchEvent(new CustomEvent('blender:scene-updated'));
        }
        return { agentId: targetId, deleted: true };
      } finally {
        lease?.release?.();
      }
    }
    return null;
  };
}

/* -------------------------------------------------------------------------- */
/* Loop                                                                       */
/* -------------------------------------------------------------------------- */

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
    catalog.text || '(none)',
  );
  return lines.join('\n');
}

/**
 * Vòng lặp model ↔ tool. `chat(messages)` trả về text thô của model.
 * @returns {Promise<{text:string, steps:number, toolCalls:object[], observations:object[], error?:string}>}
 */
function validateToolCallBatch(calls, defs, maxArgBytes = DEFAULT_MAX_ARGS_BYTES, validateStatic = null, execPolicy = null) {
  const seenIds = new Set();
  for (const call of calls) {
    const toolId = String(call?.tool || '');
    if (typeof call?.id === 'string' && call.id.trim()) {
      const normId = call.id.trim();
      if (seenIds.has(normId)) {
        return { code: 'E_DUPLICATE_TOOL_ID', message: `Trùng lặp tool call id "${normId}" trong batch.` };
      }
      seenIds.add(normId);
    }
    if (!toolId || (toolId === 'exec' && !(defs instanceof Map && defs.has('exec')))) {
      return { code: 'E_TOOL_BATCH_INVALID', message: `Công cụ "${toolId}" không thuộc danh sách được phép trong batch.` };
    }
    if (execPolicy?.readOnly) {
      const decision = isToolAllowedUnderPolicy(toolId, execPolicy, defs instanceof Map ? defs.get(toolId) : null);
      if (!decision.allowed) {
        return { code: decision.code || 'E_PERMISSION', message: decision.message };
      }
    }
    const staticErr = typeof validateStatic === 'function'
      ? validateStatic(call)
      : validateToolCallStatic(call, defs, { maxArgBytes });
    if (staticErr) {
      return { code: staticErr.code === 'E_UNKNOWN_TOOL' ? 'E_TOOL_BATCH_INVALID' : staticErr.code, message: staticErr.message };
    }
  }
  return null;
}

export async function runToolLoop({
  chat,
  messages = [],
  catalog,
  executor,
  maxSteps = 6,
  onEvent,
  signal = null,
  streamHooks = null,
  strictBatchValidation = false,
  maxArgBytes = DEFAULT_MAX_ARGS_BYTES,
  execPolicy = null,
}) {
  if (typeof chat !== 'function') throw new Error('runToolLoop: chat() là bắt buộc.');
  if (!executor || typeof executor.execute !== 'function') throw new Error('runToolLoop: executor là bắt buộc.');

  const isCommittedResult = (obs) => Boolean(
    obs?.ok === true && (obs?.committedTxId || obs?.data?.deleted || obs?.data?.cleared)
  );
  const assertNotAborted = () => {
    if (signal?.aborted) {
      const abortErr = new Error('Đã dừng yêu cầu AI theo thao tác của bạn.');
      abortErr.name = 'AbortError';
      abortErr.code = 'E_ABORTED';
      const committedTxIds = observations
        .filter((obs) => obs?.ok === true && obs?.committedTxId)
        .map((obs) => String(obs.committedTxId));
      const partialSideEffects = observations.some(isCommittedResult);
      if (partialSideEffects) {
        abortErr.partialSideEffects = true;
        abortErr.committedTxIds = committedTxIds;
      }
      throw abortErr;
    }
  };

  const history = cloneMessages(messages);
  const protocol = buildToolProtocolPrompt(catalog || { text: '' }, maxSteps);
  if (history[0] && history[0].role === 'system') {
    history[0] = { ...history[0], content: `${history[0].content}\n${protocol}` };
  } else {
    history.unshift({ role: 'system', content: protocol.trim() });
  }

  const toolCalls = [];
  const observations = [];
  let text = '';
  let step = 0;
  let emittedPriorText = false;

  while (step < maxSteps) {
    assertNotAborted();
    step += 1;
    let stepEmittedText = false;
    const emitStepText = (chunk) => {
      if (!chunk) return;
      if (emittedPriorText && !stepEmittedText) {
        streamHooks.onTextDelta?.('\n');
      }
      stepEmittedText = true;
      streamHooks.onTextDelta?.(chunk);
    };
    const uiFilter = streamHooks ? createUiToolJsonFilter(emitStepText) : null;
    const stepStreamHooks = streamHooks
      ? {
          ...streamHooks,
          onTextDelta: (delta) => { uiFilter.push(delta); },
        }
      : null;

    let rawChatReply;
    try {
      rawChatReply = await chat(history, { step, streamHooks: stepStreamHooks, signal });
    } catch (chatErr) {
      if (signal?.aborted) {
        assertNotAborted();
      }
      throw chatErr;
    }
    text = String(rawChatReply || '');
    assertNotAborted();
    emit(onEvent, { type: 'model', step, text });

    const extracted = extractToolCalls(text);
    uiFilter?.finish(Boolean(extracted));
    if (stepEmittedText) emittedPriorText = true;
    if (!extracted) {
      return { text, steps: step, toolCalls, observations };
    }
    if (!Array.isArray(extracted) && extracted.error) {
      throw Object.assign(new Error(extracted.message || 'Tool call payload không hợp lệ.'), {
        code: extracted.error, category: 'validation', retryableSafe: false,
      });
    }
    const calls = extracted;
    if (strictBatchValidation && calls.length > 1) {
      const batchErr = validateToolCallBatch(calls, catalog?.defs, maxArgBytes, executor.validateStatic, execPolicy);
      if (batchErr) {
        throw Object.assign(new Error(batchErr.message), {
          code: batchErr.code, category: 'validation', retryableSafe: false,
        });
      }
    }

    history.push({ role: 'assistant', content: text });
    const roundResultLines = [];
    for (const call of calls) {
      assertNotAborted();
      const result = await executor.execute(call, { signal });
      if (signal?.aborted) {
        if (isCommittedResult(result)) {
          toolCalls.push(call);
          observations.push(result);
        }
        assertNotAborted();
      }
      toolCalls.push(call);
      observations.push(result);
      emit(onEvent, { type: 'tool', step, call, result });
      roundResultLines.push(`${TOOL_RESULT_PREFIX} ${serializeToolResult(result)}`);
    }

    history.push({
      role: 'user',
      content: roundResultLines.join('\n'),
    });
  }

  return { text, steps: step, toolCalls, observations, error: 'E_MAX_STEPS' };
}

function emit(onEvent, payload) {
  if (typeof onEvent !== 'function') return;
  try {
    onEvent(payload);
  } catch (_) {}
}

function cloneMessages(messages) {
  return (Array.isArray(messages) ? messages : []).map((message) => ({ ...message }));
}

/* -------------------------------------------------------------------------- */
/* Copilot integration (runtime only)                                         */
/* -------------------------------------------------------------------------- */

/**
 * Gắn tool-calling vào một instance AICopilot có sẵn **mà không sửa file dự án**.
 * Giữ nguyên `{explanation, code}` mà Copilot mong đợi.
 *
 * @param {object} copilot  instance AICopilot (window.aiCopilot)
 * @param {object} [options]
 * @param {object} [options.agent]      mặc định window.agent
 * @param {object[]} [options.definitions] bỏ trống -> tự load manifest
 * @param {Function} [options.transport] (messages, provider) => text; mặc định POST /api/ai/chat
 * @param {Function} [options.approve]  xác nhận tool phá huỷ
 * @param {number} [options.maxSteps=6]
 * @param {(event:object)=>void} [options.onEvent]
 * @returns {Promise<{ids:string[], uninstall:Function, catalog:object}>}
 */
export async function installToolCalling(copilot, options = {}) {
  if (!copilot || typeof copilot._callProxyAPI !== 'function') {
    throw new Error('installToolCalling: cần instance AICopilot đã khởi tạo.');
  }
  if (copilot.__agentToolBridge) return copilot.__agentToolBridge.handle;

  const scope = typeof window !== 'undefined' ? window : globalThis;
  const agent = options.agent || scope.agent || null;
  if (!agent) throw new Error('installToolCalling: agent API chưa sẵn sàng (window.agent).');

  const definitions = options.definitions || (await loadToolDefinitions({ agent }));
  // Chế độ Copilot: không bao giờ mở `exec` (chạy JS tuỳ ý) và không cho phép
  // bật lại qua options — Copilot chỉ được thao tác cảnh, không chạm dự án.
  const catalog = buildToolCatalog(definitions, {
    ...options,
    allowExec: false,
    exclude: [...(options.exclude || []), 'exec']
  });
  const commandRegistry = options.commandRegistry || null;
  const orchestrator = (!options.executor && commandRegistry && typeof commandRegistry.invokeTool === 'function')
    ? createAgentOrchestrator({
        copilot,
        commandRegistry,
        agent,
        defs: catalog.defs,
        timeoutMs: options.timeoutMs,
        maxArgBytes: options.maxArgBytes,
        approve: options.approve,
        onConfirmedDestructive: options.onConfirmedDestructive,
      })
    : null;
  const executor = options.executor || orchestrator?.executor || createAgentExecutor(agent, { ...options, defs: catalog.defs });
  const maxSteps = Number.isFinite(options.maxSteps) ? options.maxSteps : 6;
  const transport = typeof options.transport === 'function' ? options.transport : createBridgeStreamTransport(copilot, options);

  // Giữ đúng tham chiếu gốc (không bind) để uninstall phục hồi y nguyên.
  const original = copilot._callProxyAPI;

  const patched = async function toolCallingProxy(provider, userPrompt, images = [], streamHooks = null, callOpts = null) {
    const turnPlan = callOpts?.turnPlan || copilot._activeTurnPlan || null;
    const turn = callOpts?.turn || turnPlan?.turn || null;
    const lockedProvider = turnPlan?.provider || provider;
    const execPolicy = callOpts?.execPolicy || turnPlan?.execPolicy || resolveCopilotExecutionPolicy(copilot, callOpts);
    const turnCatalog = filterCatalogForExecutionPolicy(catalog, execPolicy, (allowedDefs) => buildToolCatalog(allowedDefs, {
      ...options,
      allowExec: false,
      exclude: [...(options.exclude || []), 'exec'],
    }));
    const baseMessages = typeof copilot._buildOpenAIMessages === 'function'
      ? copilot._buildOpenAIMessages(userPrompt, images)
      : [{ role: 'system', content: '' }, { role: 'user', content: String(userPrompt) }];
    const signal = callOpts?.signal || turn?.signal || turnPlan?.signal || copilot._activeAbortController?.signal || null;
    const isStale = () => Boolean(signal?.aborted || (turn && !turn.isActive()));
    const guardedExecutor = {
      execute: async (call, execOpts = null) => {
        if (turnPlan) turnPlan.toolDispatched = true;
        if (execPolicy?.readOnly) {
          const toolId = String(call?.tool || '');
          const decision = isToolAllowedUnderPolicy(toolId, execPolicy, catalog.defs.get(toolId));
          if (!decision.allowed) {
            return fail(toolId, decision.code || 'E_PERMISSION', decision.message);
          }
        }
        return await executor.execute(call, {
          ...(execOpts && typeof execOpts === 'object' ? execOpts : {}),
          readOnly: execPolicy.readOnly,
          execPolicy,
        });
      },
      validateStatic: executor.validateStatic,
    };
    const guardedOnEvent = typeof options.onEvent === 'function'
      ? (ev) => {
          if (isStale()) return;
          options.onEvent(ev);
        }
      : undefined;

    const undoDepthBefore = orchestrator ? orchestrator.captureUndoDepth() : null;
    const loop = await runToolLoop({
      chat: (messages, stepOpts) => transport(messages, lockedProvider, turnPlan, { ...stepOpts, signal, turn }),
      messages: baseMessages,
      catalog: turnCatalog,
      executor: guardedExecutor,
      maxSteps,
      onEvent: guardedOnEvent,
      signal,
      streamHooks,
      strictBatchValidation: true,
      maxArgBytes: Number.isFinite(options.maxArgBytes) ? options.maxArgBytes : DEFAULT_MAX_ARGS_BYTES,
      execPolicy,
    });

    if (loop.error === 'E_MAX_STEPS') {
      throw Object.assign(
        new Error('Vòng lặp công cụ AI đã chạm giới hạn số bước tối đa mà chưa có câu trả lời hoàn chỉnh.'),
        {
          code: 'E_MAX_STEPS',
          category: 'tool_loop_limit',
          retryableSafe: false,
          toolCalls: loop.toolCalls,
          observations: loop.observations,
          partialSideEffects: loop.observations.some((obs) => obs.ok === true && obs.committedTxId),
        },
      );
    }
    const parsed = typeof copilot._parseLLMResponse === 'function'
      ? copilot._parseLLMResponse(loop.text)
      : { explanation: stripThinkingTags(loop.text), code: null };
    const committedTxIds = loop.observations
      .filter((obs) => obs.ok === true && obs.committedTxId)
      .map((obs) => String(obs.committedTxId));
    const turnTrace = orchestrator
      ? orchestrator.finalizeTurnTrace({
          steps: loop.steps,
          toolCalls: loop.toolCalls,
          observations: loop.observations,
          undoDepthBefore,
          execPolicy,
        })
      : buildAgentTurnTrace({
          steps: loop.steps,
          toolCalls: loop.toolCalls,
          observations: loop.observations,
          execPolicy,
          routedViaRegistry: Boolean(executor?.routedViaRegistry),
        });
    return {
      ...parsed,
      _usedProvider: lockedProvider,
      _usedModel: turnPlan?.model || (typeof copilot._modelForProvider === 'function' ? copilot._modelForProvider(lockedProvider) : undefined),
      _toolCallsCount: loop.toolCalls.length,
      toolCommitId: committedTxIds[0],
      committedTxIds,
      turnTrace,
      toolCalls: loop.toolCalls
    };
  };

  copilot._callProxyAPI = patched;
  const handle = {
    ids: catalog.ids,
    policy: 'copilot-scene-only',
    execBlocked: true,
    routedViaRegistry: Boolean(orchestrator || executor?.routedViaRegistry),
    orchestrator,
    catalog,
    uninstall() {
      copilot._callProxyAPI = original;
      delete copilot.__agentToolBridge;
    }
  };
  copilot.__agentToolBridge = { handle, original, orchestrator };
  return handle;
}

/** Trả Copilot về đúng phương thức gốc. */
export function uninstallToolCalling(copilot) {
  if (!copilot || !copilot.__agentToolBridge) return false;
  copilot._callProxyAPI = copilot.__agentToolBridge.original;
  delete copilot.__agentToolBridge;
  return true;
}

if (typeof window !== 'undefined') {
  window.AgentToolBridge = {
    buildToolCatalog,
    extractToolCall,
    extractToolCalls,
    createAgentExecutor,
    runToolLoop,
    installToolCalling,
    uninstallToolCalling,
    loadToolDefinitions,
    introspectAgentTools
  };
}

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
import { acquireSceneWriteLease, createMutationGuard } from '../core/mutation-guard.js';
import {
  clampTimeoutMs,
  createExecutionContext,
  MAX_TOOL_TIMEOUT_MS,
} from '../core/execution-lifecycle.js';
import {
  resolveCopilotExecutionPolicy,
  isToolAllowedUnderPolicy,
  filterCatalogForExecutionPolicy,
} from './execution-policy.js';
import {
  serializeToolObservation,
  buildAgentTurnTrace,
  stripImageDataFromObservation,
  extractForwardableObservationImage,
  bindSceneRevision, redactImageUrls,
} from './agent-observation.js';
import { modelSupportsVision } from './provider-config.js';
import {
  MAX_CHAT_IMAGES_PER_REQUEST,
  MAX_CHAT_IMAGE_RAW_BYTES,
  MAX_CHAT_REQUEST_BYTES,
  validateImageDataUrl,
  measureUtf8Bytes,
} from './ai-image-policy.js';
import {
  loadToolDefinitions,
  introspectAgentTools,
  buildToolCatalog,
  buildToolProtocolPrompt,
  extractToolCall,
  extractToolCalls,
} from './tool-call-parser.js';

export {
  loadToolDefinitions,
  introspectAgentTools,
  buildToolCatalog,
  buildToolProtocolPrompt,
  extractToolCall,
  extractToolCalls,
};

export const DESTRUCTIVE_TOOLS = Object.freeze(['scene.delete', 'scene.clear', 'assets.delete']);
export const TOOL_RESULT_PREFIX = 'TOOL_RESULT';
const DEFAULT_MAX_ARGS_BYTES = 200_000;
const MAX_TOOL_RESULT_CHARS = 8000;

function serializeToolResult(result) {
  return serializeToolObservation(result, { maxChars: MAX_TOOL_RESULT_CHARS });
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
    const effectiveTimeoutMs = clampTimeoutMs(
      Number.isFinite(timeoutMs) ? Math.max(1, timeoutMs) : 20000,
      { minMs: 1, maxMs: MAX_TOOL_TIMEOUT_MS },
    );
    let mutationGuard = null;
    const toolExecCtx = createExecutionContext({
      timeoutMs: effectiveTimeoutMs,
      signal,
      caller: 'bridge',
      onCancel: (reason) => {
        mutationGuard?.revoke(reason || 'cancelled');
      },
    });
    mutationGuard = createMutationGuard({
      txManager: agent?._tx || null,
      signal: toolExecCtx.signal,
      label: toolId,
    });
    let onToolAbort = null;
    let abortDrainTimer = null;
    try {
      const cancelPromise = new Promise((_, reject) => {
        onToolAbort = () => {
          const reason = toolExecCtx.signal.reason;
          mutationGuard.revoke(reason || 'timeout');
          if (signal?.aborted) {
            // Allow an already-committing tool to unwind briefly and report committedTxId
            // while toolExecCtx.signal and mutationGuard remain revoked immediately.
            abortDrainTimer = setTimeout(() => {
              reject(Object.assign(new Error('Đã dừng yêu cầu AI theo thao tác của bạn.'), { code: 'E_ABORTED' }));
            }, effectiveTimeoutMs);
            return;
          }
          reject(Object.assign(new Error(reason?.message || `Tool '${toolId}' timed out after ${effectiveTimeoutMs}ms.`), { code: 'E_TIMEOUT' }));
        };
        if (toolExecCtx.signal.aborted) onToolAbort();
        else toolExecCtx.signal.addEventListener('abort', onToolAbort, { once: true });
      });
      const invokePromise = Promise.resolve().then(() => {
        if (signal?.aborted) {
          throw Object.assign(new Error('Đã dừng yêu cầu AI theo thao tác của bạn.'), { code: 'E_ABORTED' });
        }
        if (toolExecCtx.signal.reason?.code === 'E_TIMEOUT') {
          throw Object.assign(new Error(`Tool '${toolId}' timed out after ${effectiveTimeoutMs}ms.`), { code: 'E_TIMEOUT' });
        }
        if (typeof agent?._invokeWithContext === 'function') {
          return agent._invokeWithContext(toolId, callArgs, {
            signal: toolExecCtx.signal,
            guard: mutationGuard.guard,
            timeoutMs: effectiveTimeoutMs,
            deadlineAtMs: toolExecCtx.deadlineAtMs,
            toolId,
            ownerToken: Symbol(`bridge:${toolId}`),
            readOnly: Boolean(effectivePolicy?.readOnly),
          });
        }
        return fn(...callArgs);
      });
      // Prevent unhandled rejection if invokePromise rejects after cancelPromise wins.
      invokePromise.catch(() => {});
      const result = await Promise.race([invokePromise, cancelPromise]);
      const isDeferredConfirmAbort = Boolean(
        signal?.aborted && !result?.ok && destructive && result?.error?.code === 'E_NEEDS_CONFIRM' && onConfirmedDestructive,
      );
      if (toolExecCtx.signal.aborted && !result?.committedTxId && !isDeferredConfirmAbort) {
        mutationGuard.revoke(toolExecCtx.signal.reason || 'aborted');
        return signal?.aborted
          ? fail(toolId, 'E_ABORTED', 'Đã dừng yêu cầu AI theo thao tác của bạn.')
          : fail(toolId, 'E_TIMEOUT', toolExecCtx.signal.reason?.message || `Tool '${toolId}' timed out after ${effectiveTimeoutMs}ms.`);
      }
      if (result && typeof result === 'object' && 'ok' in result) {
        if (!result.ok && destructive && result.error?.code === 'E_NEEDS_CONFIRM' && onConfirmedDestructive) {
          if (signal?.aborted) return fail(toolId, 'E_ABORTED', 'Đã dừng yêu cầu AI theo thao tác của bạn.');
          const fallbackData = await onConfirmedDestructive(toolId, callArgs, { signal: toolExecCtx.signal });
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
      if (code === 'E_TIMEOUT' || (!signal?.aborted && toolExecCtx.signal.reason?.code === 'E_TIMEOUT')) {
        mutationGuard.revoke(toolExecCtx.signal.reason || 'timeout');
        return fail(toolId, 'E_TIMEOUT', err && err.message ? err.message : `Tool '${toolId}' timed out after ${effectiveTimeoutMs}ms.`);
      }
      if (destructive && code === 'E_NEEDS_CONFIRM' && onConfirmedDestructive) {
        if (signal?.aborted) return fail(toolId, 'E_ABORTED', 'Đã dừng yêu cầu AI theo thao tác của bạn.');
        try {
          const fallbackData = await onConfirmedDestructive(toolId, callArgs, { signal: toolExecCtx.signal });
          if (fallbackData) return { tool: toolId, ok: true, data: fallbackData };
          if (signal?.aborted) return fail(toolId, 'E_ABORTED', 'Đã dừng yêu cầu AI theo thao tác của bạn.');
        } catch (fbErr) {
          return fail(toolId, fbErr?.code || 'E_TOOL', fbErr?.message || String(fbErr));
        }
      }
      if (signal?.aborted) {
        return fail(toolId, 'E_ABORTED', err?.message || 'Đã dừng yêu cầu AI theo thao tác của bạn.');
      }
      return fail(toolId, code, err && err.message ? err.message : String(err));
    } finally {
      if (abortDrainTimer) clearTimeout(abortDrainTimer);
      if (onToolAbort) toolExecCtx.signal.removeEventListener('abort', onToolAbort);
      toolExecCtx.dispose();
      mutationGuard.dispose();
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

const DEFAULT_MAX_EPHEMERAL_IMAGES_PER_REQUEST = 2;

function countMessageImages(messages) {
  let count = 0;
  for (const msg of (Array.isArray(messages) ? messages : [])) {
    if (!msg || !Array.isArray(msg.content)) continue;
    for (const part of msg.content) {
      if (part && typeof part === 'object' && (part.type === 'image_url' || 'image_url' in part)) {
        count += 1;
      }
    }
  }
  return count;
}

/**
 * Builds an ephemeral request message array attaching validated observation images
 * strictly within all wire budgets (<= 6 total images, <= 1,500,000 bytes/image, <= 2 MiB UTF-8 JSON body).
 * Always preserves immutable user images and user text; drops oldest ephemeral observation images first.
 */
export function fitEphemeralVisionHistory(history, ephemeralSlots = [], {
  maxImages = MAX_CHAT_IMAGES_PER_REQUEST,
  maxImageBytes = MAX_CHAT_IMAGE_RAW_BYTES,
  maxBodyBytes = MAX_CHAT_REQUEST_BYTES,
  maxEphemeralPerRequest = DEFAULT_MAX_EPHEMERAL_IMAGES_PER_REQUEST,
  reqEnvelopeMeta = null,
} = {}) {
  const baseList = Array.isArray(history) ? history : [];
  const baseImageCount = countMessageImages(baseList);
  const availableSlots = Math.max(0, maxImages - baseImageCount);
  const droppedReasons = [];

  const validSlots = [];
  for (const slot of (Array.isArray(ephemeralSlots) ? ephemeralSlots : [])) {
    if (!slot || typeof slot.dataUrl !== 'string' || !Number.isInteger(slot.msgIndex)) continue;
    if (slot.msgIndex < 0 || slot.msgIndex >= baseList.length) continue;
    const targetMsg = baseList[slot.msgIndex];
    if (!targetMsg || targetMsg.role !== 'user' || typeof targetMsg.content !== 'string') continue;
    const check = validateImageDataUrl(slot.dataUrl, { maxImageBytes, requireSignature: true });
    if (!check.ok) {
      droppedReasons.push(check.code || 'E_INVALID_IMAGE');
      continue;
    }
    validSlots.push(slot);
  }

  const maxKeep = Math.min(availableSlots, Math.max(0, maxEphemeralPerRequest));
  const kept = validSlots.length > maxKeep ? validSlots.slice(validSlots.length - maxKeep) : [...validSlots];
  if (validSlots.length > maxKeep) droppedReasons.push('MAX_IMAGES_CAP');

  const buildCandidate = (activeSlots) => {
    const byMsgIdx = new Map();
    for (const s of activeSlots) {
      let arr = byMsgIdx.get(s.msgIndex);
      if (!arr) { arr = []; byMsgIdx.set(s.msgIndex, arr); }
      arr.push(s);
    }
    return baseList.map((msg, idx) => {
      const attached = byMsgIdx.get(idx);
      if (!attached || !attached.length) return { ...msg };
      const parts = [{ type: 'text', text: String(msg.content || '') }];
      for (const s of attached) {
        parts.push({ type: 'image_url', image_url: { url: s.dataUrl } });
      }
      return { ...msg, content: parts };
    });
  };

  const measureEnvelope = (msgs) => {
    const body = reqEnvelopeMeta && typeof reqEnvelopeMeta === 'object'
      ? { ...reqEnvelopeMeta, messages: msgs }
      : { messages: msgs };
    return measureUtf8Bytes(JSON.stringify(body));
  };

  let candidate = buildCandidate(kept);
  while (kept.length > 0 && measureEnvelope(candidate) > maxBodyBytes) {
    kept.shift();
    droppedReasons.push('MAX_BODY_BYTES_CAP');
    candidate = buildCandidate(kept);
  }

  return {
    messages: candidate,
    attachedCount: kept.length,
    droppedCount: (Array.isArray(ephemeralSlots) ? ephemeralSlots.length : 0) - kept.length,
    droppedReasons,
  };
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
  visionForwarding = null,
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
  const initialSystem = history[0]?.role === 'system' ? history[0].content : '';
  const protocol = buildToolProtocolPrompt(catalog || { text: '' }, maxSteps);
  if (history[0] && history[0].role === 'system') {
    history[0] = { ...history[0], content: `${history[0].content}\n${protocol}` };
  } else {
    history.unshift({ role: 'system', content: protocol.trim() });
  }

  const toolCalls = [];
  const observations = [];
  const ephemeralVisionSlots = [];
  let text = '';
  let step = 0;
  let emittedPriorText = false;

  const canForwardVision = () => Boolean(
    visionForwarding?.enabled === true
    && !signal?.aborted
    && (typeof visionForwarding.isAllowed !== 'function' || visionForwarding.isAllowed())
  );

  try {
    while (step < maxSteps) {
      assertNotAborted();
      step += 1;
      if (step === 2 && catalog?.shownIds?.length) {
        // Keep the original instructions, policy and results, skip repeated tool descriptions.
        history[0] = { ...history[0], content: initialSystem + '\n' + buildToolProtocolPrompt(catalog, maxSteps, true) };
      }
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

      let requestMessages = history;
      if (ephemeralVisionSlots.length && !canForwardVision()) ephemeralVisionSlots.length = 0;
      for (let i = ephemeralVisionSlots.length - 1; i >= 0; i--) {
        if (!ephemeralVisionSlots[i].captureCurrent()) ephemeralVisionSlots.splice(i, 1);
      }
      if (ephemeralVisionSlots.length > 0) {
        const fitted = fitEphemeralVisionHistory(history, ephemeralVisionSlots, {
          reqEnvelopeMeta: visionForwarding?.reqEnvelopeMeta || null,
        });
        if (fitted.attachedCount > 0) {
          visionForwarding.onImageForwarded?.({ attachedCount: fitted.attachedCount, step });
          requestMessages = fitted.messages;
        }
      }

      let rawChatReply;
      try {
        rawChatReply = await chat(requestMessages, { step, streamHooks: stepStreamHooks, signal });
      } catch (chatErr) {
        if (signal?.aborted) {
          assertNotAborted();
        }
        throw chatErr;
      }
      text = redactImageUrls(String(rawChatReply || ''));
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
      const resultMsgIndex = history.length;
      for (const call of calls) {
        assertNotAborted();
        const captureCurrent = canForwardVision() ? bindSceneRevision() : null;
        const rawResult = await executor.execute(call, { signal });
        const safeResult = stripImageDataFromObservation(rawResult);
        if (signal?.aborted) {
          if (isCommittedResult(safeResult)) {
            toolCalls.push(call);
            observations.push(safeResult);
          }
          assertNotAborted();
        }
        if (captureCurrent?.() && canForwardVision()) {
          const img = extractForwardableObservationImage(call?.tool, rawResult);
          if (img && validateImageDataUrl(img.dataUrl, { requireSignature: true }).ok) {
            if (ephemeralVisionSlots.length >= DEFAULT_MAX_EPHEMERAL_IMAGES_PER_REQUEST) ephemeralVisionSlots.shift();
            ephemeralVisionSlots.push({ msgIndex: resultMsgIndex, dataUrl: img.dataUrl, captureCurrent });
          }
        }
        toolCalls.push(call);
        observations.push(safeResult);
        emit(onEvent, { type: 'tool', step, call, result: safeResult });
        roundResultLines.push(`${TOOL_RESULT_PREFIX} ${serializeToolResult(safeResult)}`);
      }

      history.push({
        role: 'user',
        content: roundResultLines.join('\n'),
      });
    }

    return { text, steps: step, toolCalls, observations, error: 'E_MAX_STEPS' };
  } catch (err) {
    if (observations.some(isCommittedResult) && !signal?.aborted) {
      if (!(err instanceof Error) || !Object.isExtensible(err)) err = new Error('Incomplete tool turn', { cause: err });
      err.partialSideEffects = true;
      err.retryableSafe = false;
      err.committedTxIds = observations.filter(o => o.ok && o.committedTxId).map(o => String(o.committedTxId));
    }
    throw err;
  } finally {
    ephemeralVisionSlots.length = 0;
  }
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
  let orchestrator = null;
  if (!options.executor && commandRegistry && typeof commandRegistry.invokeTool === 'function') {
    const orchestratorFactory = typeof options.orchestratorFactory === 'function'
      ? options.orchestratorFactory
      : (await import('./agent-orchestrator.js')).createAgentOrchestrator;
    orchestrator = orchestratorFactory({
      copilot,
      commandRegistry,
      agent,
      defs: catalog.defs,
      timeoutMs: options.timeoutMs,
      maxArgBytes: options.maxArgBytes,
      approve: options.approve,
      onConfirmedDestructive: options.onConfirmedDestructive,
    });
  }
  const executor = options.executor || orchestrator?.executor || createAgentExecutor(agent, { ...options, defs: catalog.defs });
  const maxSteps = Number.isFinite(options.maxSteps) ? options.maxSteps : 6;
  const transport = typeof options.transport === 'function' ? options.transport : createBridgeStreamTransport(copilot, options);

  // Giữ đúng tham chiếu gốc (không bind) để uninstall phục hồi y nguyên.
  const original = copilot._callProxyAPI;

  const patched = async function toolCallingProxy(provider, userPrompt, images = [], streamHooks = null, callOpts = null) {
    const turnPlan = callOpts?.turnPlan || copilot._activeTurnPlan || null;
    if (turnPlan?.routeScope === 'local') {
      throw Object.assign(
        new Error('Local AI 4.12A chỉ hỗ trợ văn bản thuần — cấm chạy AgentToolBridge / runToolLoop.'),
        { code: 'E_PERMISSION', category: 'policy', retryableSafe: false },
      );
    }
    if (copilot?.isLocalOnlyMode?.() || turnPlan?.routeMode === 'local_only') {
      throw Object.assign(
        new Error('Đang bật chế độ Local Only — đã chặn AgentToolBridge gọi Cloud.'),
        { code: 'E_LOCAL_ONLY_BLOCKED', category: 'policy', retryableSafe: false },
      );
    }
    const turn = callOpts?.turn || turnPlan?.turn || null;
    const lockedProvider = turnPlan?.provider || provider;
    const execPolicy = callOpts?.execPolicy || turnPlan?.execPolicy || resolveCopilotExecutionPolicy(copilot, callOpts);
    const baseMessages = typeof copilot._buildOpenAIMessages === 'function'
      ? copilot._buildOpenAIMessages(userPrompt, images, { historyScope: 'cloud' })
      : [{ role: 'system', content: '' }, { role: 'user', content: String(userPrompt) }];
    // Proposal-only calls have no tool loop or retries. Treat a tool-shaped reply as data.
    if (turnPlan?.proposalOnly) {
      const signal = callOpts?.signal || turnPlan.signal || turn?.signal;
      const raw = await transport(baseMessages, lockedProvider, turnPlan, { step: 1, signal, turn });
      const text = stripThinkingTags(redactImageUrls(String(raw || '')));
      return turnPlan.proposalOnly === 'dsl' ? copilot._parseLLMResponse(text) : { explanation: text };
    }
    // Read fresh per-turn skills & live scene computed by _buildOpenAIMessages (never stale pre-turn state).
    const freshSkillIds = Array.isArray(copilot.lastActiveSkills)
      ? copilot.lastActiveSkills.map((s) => s?.id).filter(Boolean)
      : [];
    const freshLiveScene = typeof copilot._lastLiveSceneText === 'string' ? copilot._lastLiveSceneText : '';
    const policyScoped = filterCatalogForExecutionPolicy(catalog, execPolicy, (allowedDefs) => buildToolCatalog(allowedDefs, {
      ...options,
      allowExec: false,
      exclude: [...(options.exclude || []), 'exec'],
      activeSkillIds: freshSkillIds,
      liveScene: freshLiveScene,
    }));
    const turnCatalog = execPolicy?.readOnly
      ? policyScoped
      : buildToolCatalog([...policyScoped.defs.values()], {
          ...options,
          allowExec: false,
          exclude: [...(options.exclude || []), 'exec'],
          activeSkillIds: freshSkillIds,
          liveScene: freshLiveScene,
        });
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
        if (['observe.screenshot', 'observe.inspectSheet'].includes(call.tool) && visionForwarding.isAllowed()) {
          copilot._activeTurnHasImages = true;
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

    const lockedModel = turnPlan?.model || (typeof copilot._modelForProvider === 'function' ? copilot._modelForProvider(lockedProvider) : undefined);
    const lockedAuthMode = turnPlan?.authMode || 'managed';
    const lockedVisionQa = turnPlan?.visualCritiqueEnabled === true;
    const visionEpoch = copilot._visionEpoch;
    const startConvEpoch = copilot._conversationEpoch;
    const visionModelSupported = Boolean(
      lockedProvider && lockedModel && modelSupportsVision(lockedProvider, lockedModel, copilot._serverCustomModels)
    );
    const isByokStillAuthorized = () => (
      lockedAuthMode !== 'byok' || Boolean(turnPlan?.credentialRef?.readKey?.())
    );
    const visionForwarding = {
      enabled: Boolean(lockedVisionQa && visionModelSupported && isByokStillAuthorized()),
      isAllowed: () => Boolean(
        lockedVisionQa
        && copilot.settings?.visualCritique !== false
        && copilot._visionEpoch === visionEpoch
        && visionModelSupported
        && isByokStillAuthorized()
        && !isStale()
        && copilot._conversationEpoch === startConvEpoch
      ),
      onImageForwarded: () => {
        if (!isStale()) copilot._activeTurnHasImages = true;
      },
      reqEnvelopeMeta: {
        provider: lockedProvider,
        model: lockedModel,
        authMode: lockedAuthMode,
        temperature: 0.35,
        max_tokens: 12288,
        ...(streamHooks ? { stream: true } : {}),
      },
    };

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
      visionForwarding,
    });

    const committedTxIds = loop.observations
      .filter((obs) => obs.ok === true && obs.committedTxId)
      .map((obs) => String(obs.committedTxId));
    if (loop.error === 'E_MAX_STEPS') {
      throw Object.assign(
        new Error('Vòng lặp công cụ AI đã chạm giới hạn số bước tối đa mà chưa có câu trả lời hoàn chỉnh.'),
        {
          code: 'E_MAX_STEPS',
          category: 'tool_loop_limit',
          retryableSafe: false,
          toolCalls: loop.toolCalls,
          observations: loop.observations,
          committedTxIds,
          partialSideEffects: committedTxIds.length > 0 || loop.observations.some(o => o.ok && (o.data?.deleted || o.data?.cleared)),
        },
      );
    }
    const parsed = typeof copilot._parseLLMResponse === 'function'
      ? copilot._parseLLMResponse(loop.text)
      : { explanation: stripThinkingTags(loop.text), code: null };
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
      // Keep only IDs certified by successful placement writes. No arguments or names
      // from failed/read-only calls can widen the correction scope.
      correctionTargetIds: loop.observations
        .filter(o => o.ok && o.committedTxId && (o.tool === 'object.create' || o.tool === 'object.transform'))
        .map(o => o.data?.agentId).filter(id => typeof id === 'string' && id.length > 0),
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

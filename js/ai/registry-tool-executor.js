/**
 * @file registry-tool-executor.js
 * @description Unified CommandRegistry-backed tool executor for the Track 4.3.3 Agent Vertical Slice.
 * Routes every structured tool call (including top-level undo/redo/caps) through
 * CommandRegistry.invokeTool(..., { enforcePolicy: true, caller: 'copilot_agent' })
 * while preserving Track 4.3.2 cap-scoped readOnly enforcement and destructive confirmation.
 */

import {
  resolveCopilotExecutionPolicy,
  isToolAllowedUnderPolicy,
} from './execution-policy.js';
import {
  clampTimeoutMs,
  createExecutionContext,
  MAX_TOOL_TIMEOUT_MS,
} from '../core/execution-lifecycle.js';
import { createMutationGuard } from '../core/mutation-guard.js';

const DEFAULT_MAX_ARGS_BYTES = 200_000;
const DESTRUCTIVE_TOOLS = Object.freeze(['scene.delete', 'scene.clear', 'assets.delete', 'history.clear']);
const UTF8_ENCODER = new TextEncoder();

function fail(tool, code, message) {
  return { tool: String(tool || ''), ok: false, error: { code, message } };
}

function utf8ByteLength(value) {
  return UTF8_ENCODER.encode(String(value ?? '')).byteLength;
}

/**
 * Validates a tool call statically (name shape, args array, max 6 args, UTF-8 byte cap,
 * registry/resolver presence) before any side effect or confirm dialog runs.
 */
export function validateRegistryToolCallStatic(call, defs, {
  maxArgBytes = DEFAULT_MAX_ARGS_BYTES,
  commandRegistry = null,
  allowExec = false,
} = {}) {
  const toolId = String(call?.tool || '').trim();
  const callArgs = Array.isArray(call?.args) ? call.args : [];
  if (!toolId) {
    return { code: 'E_UNKNOWN_TOOL', message: 'Thiếu tên tool.' };
  }
  if (toolId === 'exec' && !allowExec) {
    return { code: 'E_PERMISSION', message: "Tool 'exec' bị vô hiệu hóa trong phiên Copilot Agent." };
  }
  if (call?.args !== undefined && !Array.isArray(call.args)) {
    return { code: 'E_INVALID_ARG', message: `Tham số của '${toolId}' phải là mảng.` };
  }
  if (callArgs.length > 6) {
    return { code: 'E_TOOL_BATCH_INVALID', message: `Tool '${toolId}' vượt quá giới hạn 6 tham số.` };
  }
  let serializedArgs = '';
  try {
    serializedArgs = JSON.stringify(callArgs);
  } catch (_) {
    return { code: 'E_INVALID_ARG', message: `Không thể tuần tự hóa tham số của '${toolId}'.` };
  }
  if (utf8ByteLength(serializedArgs) > maxArgBytes) {
    return { code: 'E_TOO_LARGE', message: `Tham số của '${toolId}' vượt quá giới hạn kích thước.` };
  }
  if (defs instanceof Map && defs.size > 0) {
    const def = defs.get(toolId);
    if (!def) {
      return { code: 'E_UNKNOWN_TOOL', message: `Tool '${toolId}' không có trong danh mục cho phép.` };
    }
    if (def?.agentCallable === false || def?.browserOnly === true) {
      return { code: 'E_PERMISSION', message: `Tool '${toolId}' bị vô hiệu hóa trong phiên agent.` };
    }
  }
  if (commandRegistry && typeof commandRegistry.getTool === 'function') {
    const regTool = commandRegistry.getTool(toolId);
    if (!regTool) {
      return { code: 'E_UNKNOWN_TOOL', message: `Tool '${toolId}' chưa được đăng ký trên CommandRegistry.` };
    }
    if (regTool.public !== true) {
      return { code: 'E_PERMISSION', message: `Tool '${toolId}' không nằm trong danh sách public của CommandRegistry.` };
    }
  }
  return null;
}

/**
 * Creates a structured tool executor that dispatches 100% through CommandRegistry.invokeTool().
 */
export function createRegistryToolExecutor({
  commandRegistry,
  agent = null,
  defs = new Map(),
  timeoutMs = 20000,
  maxArgBytes = DEFAULT_MAX_ARGS_BYTES,
  approve = null,
  onConfirmedDestructive = null,
} = {}) {
  if (!commandRegistry || typeof commandRegistry.invokeTool !== 'function') {
    throw new Error('createRegistryToolExecutor: commandRegistry.invokeTool is required.');
  }
  const defsMap = defs instanceof Map ? defs : new Map();
  const resolvedTimeout = Number.isFinite(timeoutMs) ? timeoutMs : 20000;
  const resolvedMaxBytes = Number.isFinite(maxArgBytes) ? maxArgBytes : DEFAULT_MAX_ARGS_BYTES;
  const approveFn = typeof approve === 'function' ? approve : null;
  const confirmedDestructiveFn = typeof onConfirmedDestructive === 'function' ? onConfirmedDestructive : null;

  const validateStatic = (call) => validateRegistryToolCallStatic(call, defsMap, {
    maxArgBytes: resolvedMaxBytes,
    commandRegistry,
  });

  const execute = async ({ tool, args } = {}, {
    signal = null,
    readOnly = false,
    execPolicy = null,
    voiceApprovalProof = null,
    txContext = null,
  } = {}) => {
    const toolId = String(tool || '').trim();
    const def = defsMap.get(toolId);
    const regTool = typeof commandRegistry.getTool === 'function' ? commandRegistry.getTool(toolId) : null;
    const callArgs = Array.isArray(args) ? args : [];

    const staticErr = validateStatic({ tool: toolId, args: callArgs });
    if (staticErr) return fail(toolId, staticErr.code, staticErr.message);
    if (signal?.aborted) return fail(toolId, 'E_ABORTED', 'Đã dừng yêu cầu AI theo thao tác của bạn.');
    if (txContext !== null && txContext !== undefined) {
      const validOwner = typeof txContext === 'object' && typeof txContext.ownerToken === 'symbol';
      const validSession = txContext.sessionToken === null || txContext.sessionToken === undefined || typeof txContext.sessionToken === 'symbol';
      if (!validOwner || !validSession) {
        return fail(toolId, 'E_TX_CONFLICT', 'Ngữ cảnh transaction nội bộ không hợp lệ (yêu cầu Symbol token).');
      }
    }

    // Layer 1 (Track 4.3.2): enforce cap-scoped readOnly BEFORE CommandRegistry / confirmFn / approve()
    const effectivePolicy = execPolicy || (readOnly ? resolveCopilotExecutionPolicy(null, { readOnly: true }) : null);
    if (effectivePolicy?.readOnly) {
      const decision = isToolAllowedUnderPolicy(toolId, effectivePolicy, def);
      if (!decision.allowed) {
        return fail(toolId, decision.code || 'E_PERMISSION', decision.message);
      }
    }

    const destructive = Boolean(regTool?.destructive || regTool?.requireConfirm || def?.requiresConfirm || DESTRUCTIVE_TOOLS.includes(toolId));
    let userApproved = false;
    if (destructive) {
      if (!approveFn) {
        return fail(toolId, 'E_CONFIRM_REQUIRED', `'${toolId}' cần người dùng xác nhận.`);
      }
      try {
        userApproved = Boolean(await approveFn({ tool: toolId, args: callArgs, signal, voiceApprovalProof }));
      } catch (_) {
        userApproved = false;
      }
      if (!userApproved) {
        return signal?.aborted
          ? fail(toolId, 'E_ABORTED', 'Đã dừng yêu cầu AI theo thao tác của bạn.')
          : fail(toolId, 'E_CONFIRM_REQUIRED', `Người dùng chưa xác nhận '${toolId}'.`);
      }
    }

    const callTimeoutMs = Number.isFinite(regTool?.timeoutMs)
      ? Math.min(resolvedTimeout, regTool.timeoutMs)
      : resolvedTimeout;
    const effectiveTimeoutMs = clampTimeoutMs(
      Number.isFinite(callTimeoutMs) ? Math.max(1, callTimeoutMs) : 20000,
      { minMs: 1, maxMs: MAX_TOOL_TIMEOUT_MS },
    );

    let mutationGuard = null;
    const toolExecCtx = createExecutionContext({
      timeoutMs: effectiveTimeoutMs,
      signal,
      caller: 'copilot_agent',
      txMode: regTool?.txMode || 'shallow',
      confirmed: destructive ? userApproved : false,
      onCancel: (reason) => {
        mutationGuard?.revoke(reason || 'cancelled');
      },
    });
    mutationGuard = createMutationGuard({
      txManager: commandRegistry?.txManager || agent?._tx || null,
      signal: toolExecCtx.signal,
      label: toolId,
      txMode: regTool?.txMode || 'shallow',
      ownerToken: txContext?.ownerToken || null,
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
        if (signal?.aborted || toolExecCtx.signal.aborted) {
          throw Object.assign(
            new Error(signal?.aborted ? 'Đã dừng yêu cầu AI theo thao tác của bạn.' : `Tool '${toolId}' timed out after ${effectiveTimeoutMs}ms.`),
            { code: signal?.aborted ? 'E_ABORTED' : 'E_TIMEOUT' },
          );
        }
        return commandRegistry.invokeTool(toolId, callArgs, {
          enforcePolicy: true,
          caller: 'copilot_agent',
          signal: toolExecCtx.signal,
          guard: mutationGuard.guard,
          ownerToken: txContext?.ownerToken || mutationGuard.ownerToken,
          ...(txContext?.sessionToken ? { sessionToken: txContext.sessionToken } : {}),
          timeoutMs: effectiveTimeoutMs,
          deadlineAtMs: toolExecCtx.deadlineAtMs,
          readOnly: Boolean(effectivePolicy?.readOnly),
          confirmed: destructive ? userApproved : false,
          ...(destructive && userApproved && voiceApprovalProof ? { voiceApprovalProof } : {}),
        });
      });
      // Prevent unhandled rejection if invokePromise rejects after cancelPromise wins.
      invokePromise.catch(() => {});

      const result = await Promise.race([invokePromise, cancelPromise]);
      if (toolExecCtx.signal.aborted && !result?.committedTxId) {
        mutationGuard.revoke(toolExecCtx.signal.reason || 'aborted');
        return signal?.aborted
          ? fail(toolId, 'E_ABORTED', 'Đã dừng yêu cầu AI theo thao tác của bạn.')
          : fail(toolId, 'E_TIMEOUT', toolExecCtx.signal.reason?.message || `Tool '${toolId}' timed out after ${effectiveTimeoutMs}ms.`);
      }

      if (result && typeof result === 'object' && 'ok' in result) {
        if (!result.ok && destructive && userApproved && result.error?.code === 'E_NEEDS_CONFIRM' && confirmedDestructiveFn) {
          if (signal?.aborted) return fail(toolId, 'E_ABORTED', 'Đã dừng yêu cầu AI theo thao tác của bạn.');
          const fallbackData = await confirmedDestructiveFn(toolId, callArgs, { signal: toolExecCtx.signal });
          if (fallbackData) return { tool: toolId, ok: true, data: fallbackData, routedViaRegistry: true };
          if (signal?.aborted) return fail(toolId, 'E_ABORTED', 'Đã dừng yêu cầu AI theo thao tác của bạn.');
        }
        return result.ok
          ? {
              tool: toolId,
              ok: true,
              data: result.data ?? result.value ?? null,
              routedViaRegistry: true,
              ...(result.committedTxId ? { committedTxId: result.committedTxId } : {}),
            }
          : {
              tool: toolId,
              ok: false,
              routedViaRegistry: true,
              error: result.error || { code: 'E_AGENT', message: 'Agent trả lỗi.' },
            };
      }
      return { tool: toolId, ok: true, data: result ?? null, routedViaRegistry: true };
    } catch (err) {
      const code = err?.code ? String(err.code) : 'E_TOOL';
      if (signal?.aborted || code === 'E_ABORTED') {
        return fail(toolId, 'E_ABORTED', err?.message || 'Đã dừng yêu cầu AI theo thao tác của bạn.');
      }
      if (code === 'E_TIMEOUT' || toolExecCtx.signal.reason?.code === 'E_TIMEOUT') {
        mutationGuard.revoke(toolExecCtx.signal.reason || 'timeout');
        return fail(toolId, 'E_TIMEOUT', err?.message || `Tool '${toolId}' timed out after ${effectiveTimeoutMs}ms.`);
      }
      if (destructive && userApproved && code === 'E_NEEDS_CONFIRM' && confirmedDestructiveFn) {
        try {
          const fallbackData = await confirmedDestructiveFn(toolId, callArgs, { signal: toolExecCtx.signal });
          if (fallbackData) return { tool: toolId, ok: true, data: fallbackData, routedViaRegistry: true };
          if (signal?.aborted) return fail(toolId, 'E_ABORTED', 'Đã dừng yêu cầu AI theo thao tác của bạn.');
        } catch (fbErr) {
          return fail(toolId, fbErr?.code || 'E_TOOL', fbErr?.message || String(fbErr));
        }
      }
      return fail(toolId, code, err?.message ? err.message : String(err));
    } finally {
      if (abortDrainTimer) clearTimeout(abortDrainTimer);
      if (onToolAbort) toolExecCtx.signal.removeEventListener('abort', onToolAbort);
      toolExecCtx.dispose();
      mutationGuard.dispose();
    }
  };

  void agent;
  return {
    execute,
    validateStatic,
    routedViaRegistry: true,
  };
}

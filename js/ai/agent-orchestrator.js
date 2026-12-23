/**
 * @file agent-orchestrator.js
 * @description Track 4.3.3 Minimal Working Agent Vertical Slice Orchestrator:
 * Text -> Structured Tools -> CommandRegistry -> Scene -> Observation -> Streaming -> Undo.
 * Zero DOM dependencies.
 */

import { resolveCopilotExecutionPolicy } from './execution-policy.js';
import { createRegistryToolExecutor } from './registry-tool-executor.js';
import { buildAgentTurnTrace } from './agent-observation.js';
import {
  installToolCalling,
  uninstallToolCalling,
  createConfirmedDestructiveHandler,
} from './agent-tool-bridge.js';

export { createConfirmedDestructiveHandler, uninstallToolCalling };

function getSceneManager(commandRegistry, agent) {
  return commandRegistry?.sceneManager || agent?._tx?.ctx?.sceneManager || null;
}

function getSceneUndoDepth(commandRegistry, agent) {
  const sm = getSceneManager(commandRegistry, agent);
  return Array.isArray(sm?.undoStack) ? sm.undoStack.length : null;
}

function extractExpectedTxIds(trace) {
  if (!Array.isArray(trace?.committedTxIds) || trace.committedTxIds.length === 0) {
    return {
      ok: false,
      code: 'E_NOTHING_TO_UNDO',
      error: 'Lượt Agent gần nhất không có transaction được chứng thực để hoàn tác.',
      txIds: [],
    };
  }
  const txIds = [];
  const seen = new Set();
  for (const raw of trace.committedTxIds) {
    const id = typeof raw === 'string' ? raw.trim() : '';
    if (!id || seen.has(id)) {
      return {
        ok: false,
        code: 'E_HISTORY_DRIFT',
        error: 'Danh sách transaction của lượt Agent không hợp lệ hoặc bị trùng lặp.',
        txIds: [],
      };
    }
    seen.add(id);
    txIds.push(id);
  }
  return { ok: true, txIds };
}

function verifyUndoStackMatchesTrace(sm, trace, stepsToUndo) {
  if (!sm || !Array.isArray(sm.undoStack)) {
    return { ok: false, code: 'E_HISTORY_DRIFT', error: 'Không thể xác minh quyền sở hữu lịch sử Undo vì thiếu SceneManager.undoStack.' };
  }
  const expected = extractExpectedTxIds(trace);
  if (!expected.ok) {
    return { ok: false, code: 'E_HISTORY_DRIFT', error: expected.error };
  }
  const expectedTxIds = expected.txIds;
  const stack = sm.undoStack;
  if (expectedTxIds.length !== stepsToUndo || stack.length < stepsToUndo) {
    return { ok: false, code: 'E_HISTORY_DRIFT', error: 'Ngăn xếp Undo không còn khớp đủ các bước transaction của lượt Agent gần nhất.' };
  }
  const tail = stack.slice(stack.length - stepsToUndo);
  for (let i = 0; i < expectedTxIds.length; i += 1) {
    const cmd = tail[i];
    if (!cmd || cmd.isAgentCommand !== true || String(cmd.txId || '').trim() !== expectedTxIds[i]) {
      return { ok: false, code: 'E_HISTORY_DRIFT', error: 'Lịch sử Undo không còn khớp với lượt Agent (người dùng đã chỉnh sửa hoặc hoàn tác thủ công).' };
    }
  }
  return { ok: true };
}

/**
 * Reverts every scene mutation committed by a single completed Agent turn,
 * strictly via CommandRegistry.invokeTool('undo', ...).
 * Fails closed when read-only, when generating, when nothing was committed,
 * or when undoStack tail identity no longer matches the recorded turn's committedTxIds.
 */
export async function undoAgentTurnTrace({
  trace,
  commandRegistry = null,
  agent = null,
  execPolicy = null,
  isGenerating = false,
} = {}) {
  if (isGenerating) {
    return { ok: false, code: 'E_BUSY', error: 'Không thể hoàn tác khi AI đang xử lý lượt mới.', undoneSteps: 0 };
  }
  const policy = execPolicy || resolveCopilotExecutionPolicy(null, { autoRunCode: true });
  if (policy.readOnly) {
    return { ok: false, code: 'E_PERMISSION', error: 'Chế độ chỉ đọc (autoRunCode tắt) không cho phép hoàn tác cảnh.', undoneSteps: 0 };
  }
  if (!trace || !trace.canUndo) {
    return { ok: false, code: 'E_NOTHING_TO_UNDO', error: 'Không có lượt thao tác Agent nào để hoàn tác.', undoneSteps: 0 };
  }

  const sm = getSceneManager(commandRegistry, agent);
  const currentDepth = getSceneUndoDepth(commandRegistry, agent);
  const expected = extractExpectedTxIds(trace);
  if (!expected.ok) {
    return { ok: false, code: expected.code, error: expected.error, undoneSteps: 0 };
  }
  const stepsToUndo = expected.txIds.length;

  const identityCheck = verifyUndoStackMatchesTrace(sm, trace, stepsToUndo);
  if (!identityCheck.ok) {
    if (Number.isInteger(currentDepth) && Number.isInteger(trace.undoDepthBefore)
        && currentDepth <= trace.undoDepthBefore
        && (!Number.isInteger(trace.undoDepthAfter) || currentDepth < trace.undoDepthAfter)) {
      return { ok: false, code: 'E_NOTHING_TO_UNDO', error: 'Các thay đổi của lượt Agent đã được hoàn tác trước đó.', undoneSteps: 0 };
    }
    return { ok: false, code: identityCheck.code, error: identityCheck.error, undoneSteps: 0 };
  }
  if (Number.isInteger(currentDepth) && Number.isInteger(trace.undoDepthAfter) && currentDepth !== trace.undoDepthAfter) {
    return { ok: false, code: 'E_HISTORY_DRIFT', error: 'Lịch sử Undo đã thay đổi sau lượt Agent; hãy dùng Undo thủ công để tránh hoàn tác nhầm.', undoneSteps: 0 };
  }

  let undoneSteps = 0;
  for (let i = 0; i < stepsToUndo; i += 1) {
    if (i > 0) {
      const expectedTxId = expected.txIds[stepsToUndo - 1 - i];
      const liveSm = getSceneManager(commandRegistry, agent);
      const liveStack = Array.isArray(liveSm?.undoStack) ? liveSm.undoStack : null;
      const liveTop = liveStack && liveStack.length > 0 ? liveStack[liveStack.length - 1] : null;
      if (!liveStack || !liveTop || liveTop.isAgentCommand !== true || String(liveTop.txId || '').trim() !== expectedTxId
          || (Number.isInteger(trace.undoDepthAfter) && liveStack.length !== trace.undoDepthAfter - i)) {
        return {
          ok: false,
          code: 'E_HISTORY_DRIFT',
          error: 'Lịch sử Undo thay đổi giữa chừng; đã dừng hoàn tác để tránh xóa nhầm thao tác người dùng.',
          undoneSteps,
        };
      }
    }
    const expectedCmdBefore = sm?.undoStack?.at(-1);
    let res;
    if (commandRegistry && typeof commandRegistry.invokeTool === 'function' && commandRegistry.getTool?.('undo')) {
      res = await commandRegistry.invokeTool('undo', [], {
        enforcePolicy: true,
        caller: 'copilot_agent',
        expectedUndoTxId: expected.txIds[stepsToUndo - 1 - i],
        ownerToken: Symbol(`agent:turn_undo:${i}`),
        readOnly: false,
      });
    } else if (agent && typeof agent._invokeWithContext === 'function') {
      res = await agent._invokeWithContext('undo', [], {
        toolId: 'undo',
        expectedUndoTxId: expected.txIds[stepsToUndo - 1 - i],
        ownerToken: Symbol(`agent:turn_undo:${i}`),
        readOnly: false,
      });
    } else {
      return { ok: false, code: 'E_NOT_IMPLEMENTED', error: 'Không tìm thấy công cụ undo trên CommandRegistry/Agent.', undoneSteps };
    }

    if (res && typeof res === 'object' && res.ok === false) {
      return {
        ok: false,
        code: res.error?.code || 'E_UNDO_FAILED',
        error: res.error?.message || 'Hoàn tác thất bại.',
        undoneSteps,
      };
    }
    if (expectedCmdBefore && sm.undoStack.at(-1) === expectedCmdBefore) {
      return {
        ok: false,
        code: 'E_UNDO_BLOCKED',
        error: 'Lệnh hoàn tác không thực sự dịch chuyển ngăn xếp Undo.',
        undoneSteps,
      };
    }
    undoneSteps += 1;
  }

  return {
    ok: true,
    undoneSteps,
    undoDepthAfter: getSceneUndoDepth(commandRegistry, agent),
  };
}

/**
 * Creates a lightweight orchestrator handle binding a Copilot instance to
 * CommandRegistry-routed structured tool execution and turn-level undo.
 */
export function createAgentOrchestrator({
  copilot,
  commandRegistry,
  agent = null,
  defs = new Map(),
  timeoutMs = 20000,
  maxArgBytes = 200_000,
  approve = null,
  onConfirmedDestructive = null,
} = {}) {
  const executor = createRegistryToolExecutor({
    commandRegistry,
    agent,
    defs,
    timeoutMs,
    maxArgBytes,
    approve,
    onConfirmedDestructive,
  });

  return Object.freeze({
    executor,
    routedViaRegistry: true,
    captureUndoDepth() {
      return getSceneUndoDepth(commandRegistry, agent);
    },
    finalizeTurnTrace({ steps, toolCalls, observations, undoDepthBefore, execPolicy }) {
      const undoDepthAfter = getSceneUndoDepth(commandRegistry, agent);
      return buildAgentTurnTrace({
        steps,
        toolCalls,
        observations,
        undoDepthBefore,
        undoDepthAfter,
        execPolicy,
        routedViaRegistry: true,
      });
    },
    async undoTurn(trace) {
      const execPolicy = resolveCopilotExecutionPolicy(copilot);
      return undoAgentTurnTrace({
        trace,
        commandRegistry,
        agent,
        execPolicy,
        isGenerating: Boolean(copilot?.isGenerating),
      });
    },
  });
}

/**
 * Canonical production entry point for installing the CommandRegistry-routed
 * In-App AI Agent onto an AICopilot instance. Fails closed without CommandRegistry.
 */
export async function installAgentOrchestrator(copilot, options = {}) {
  if (!options?.commandRegistry || typeof options.commandRegistry.invokeTool !== 'function') {
    throw new Error('installAgentOrchestrator: commandRegistry.invokeTool is required.');
  }
  return installToolCalling(copilot, { ...options, orchestratorFactory: createAgentOrchestrator });
}

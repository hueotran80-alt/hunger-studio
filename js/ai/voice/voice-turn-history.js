/**
 * Track 4.8B Verified Voice Turn History & Ownership-Checked Rollback.
 *
 * Strictly reuses `buildAgentTurnTrace` (agent-observation.js) and `undoAgentTurnTrace`
 * (agent-orchestrator.js) without cross-contaminating Text Copilot's `_lastAgentTurnTrace`.
 * Only records real committed transactions (non-empty `committedTxId`), never fake entries
 * for `scene.select` or `scene.focus`.
 */
import { buildAgentTurnTrace } from '../agent-observation.js';
import { undoAgentTurnTrace } from '../agent-orchestrator.js';

const MAX_VOICE_HISTORY_TURNS = 20;

export class VoiceTurnHistory {
  constructor() {
    this._turns = [];
  }

  get depth() { return this._turns.length; }
  get latest() { return this._turns.length > 0 ? this._turns[this._turns.length - 1] : null; }
  get canUndo() { return Boolean(this.latest?.trace?.canUndo); }

  recordExecutedPlan({
    planId,
    revision,
    steps = [],
    observations = [],
    undoDepthBefore = null,
    undoDepthAfter = null,
    execPolicy = null,
  }) {
    const validObs = (Array.isArray(observations) ? observations : []).filter(
      (o) => o?.ok === true && typeof o?.committedTxId === 'string' && o.committedTxId.trim().length > 0,
    );
    if (validObs.length === 0) return null;

    const toolCalls = validObs.map((o) => ({ tool: o.tool || '' }));
    const trace = buildAgentTurnTrace({
      steps: validObs.length,
      toolCalls,
      observations: validObs,
      undoDepthBefore,
      undoDepthAfter,
      execPolicy,
      routedViaRegistry: true,
    });
    if (!trace.canUndo) return null;

    const summaries = steps
      .filter((s) => validObs.some((o) => o.callId === s.callId || o.stepIndex === s.stepIndex))
      .map((s) => s.summary || s.toolId);

    const entry = Object.freeze({
      planId: String(planId || ''),
      revision: Number(revision) || 1,
      trace,
      summaries: Object.freeze(summaries),
      committedAt: Date.now(),
    });
    this._turns.push(entry);
    if (this._turns.length > MAX_VOICE_HISTORY_TURNS) this._turns.shift();
    return entry;
  }

  removeRolledBack(planId, undone) {
    const entry = this.latest;
    if (entry?.planId !== planId || !undone.length) return;
    const ids = entry.trace.committedTxIds.filter(id => !undone.includes(id));
    this._turns.pop();
    if (ids.length) this._turns.push(Object.freeze({ ...entry, summaries: entry.summaries.slice(0, ids.length),
      trace: Object.freeze({ ...entry.trace, committedTxIds: ids, undoSteps: ids.length,
        undoDepthAfter: entry.trace.undoDepthAfter - undone.length }) }));
  }

  buildUndoSummary() {
    const top = this.latest;
    if (!top) return null;
    const count = top.trace.committedTxIds.length;
    const desc = top.summaries.slice(0, 3).join('; ');
    return `Hoàn tác lượt Voice gần nhất (${count} thay đổi${desc ? `: ${desc}` : ''})`;
  }

  async executeConfirmedUndo({ commandRegistry = null, agent = null, execPolicy = null, isGenerating = false } = {}) {
    const top = this.latest;
    if (!top) {
      return { ok: false, code: 'E_NOTHING_TO_UNDO', error: 'Chưa có lượt thao tác Voice nào để hoàn tác.', undoneSteps: 0 };
    }
    const res = await undoAgentTurnTrace({
      trace: top.trace,
      commandRegistry,
      agent,
      execPolicy,
      isGenerating,
    });
    if (res.ok) {
      this._turns.pop();
      return { ...res, planId: top.planId, summaries: top.summaries };
    }
    // Partial undo failure: prune already-undone tail txIds so remaining state is reported honestly
    if (res.undoneSteps > 0 && res.undoneSteps < top.trace.committedTxIds.length) {
      const remainingTxIds = top.trace.committedTxIds.slice(0, top.trace.committedTxIds.length - res.undoneSteps);
      const updatedTrace = Object.freeze({
        ...top.trace,
        committedTxIds: Object.freeze(remainingTxIds),
        undoSteps: remainingTxIds.length,
        undoDepthAfter: Number.isInteger(top.trace.undoDepthAfter) ? top.trace.undoDepthAfter - res.undoneSteps : null,
      });
      this._turns[this._turns.length - 1] = Object.freeze({ ...top, trace: updatedTrace });
    }
    return { ...res, planId: top.planId, partialUndo: res.undoneSteps > 0 };
  }

  /**
   * For `toolCallCancellation`: rolls back ONLY consecutive top-of-stack transactions
   * belonging to the cancelled callIds of the active plan, in strict LIFO order with `expectedUndoTxId`.
   * Fails closed immediately on any non-owned command and reports remaining partial side effects.
   */
  async rollbackCancelledCalls({
    cancelledCallIds = [],
    callTxEntries = [], // ordered [{ callId, txId }] committed in current plan
    commandRegistry = null,
    agent = null,
    execPolicy = null,
  } = {}) {
    const targetSet = new Set((cancelledCallIds || []).map((id) => String(id || '').trim()).filter(Boolean));
    if (targetSet.size === 0 || !Array.isArray(callTxEntries) || callTxEntries.length === 0) {
      return { ok: true, rolledBackTxIds: [], remainingTxIds: callTxEntries.map((e) => e.txId) };
    }
    if (execPolicy?.readOnly) {
      return { ok: false, code: 'E_PERMISSION', rolledBackTxIds: [], remainingTxIds: callTxEntries.map((e) => e.txId) };
    }

    const sm = commandRegistry?.sceneManager || agent?._tx?.ctx?.sceneManager || null;
    const rolledBackTxIds = [];
    const remaining = [...callTxEntries];

    // Roll back strictly consecutive matching transactions from the top of undoStack only.
    for (let idx = callTxEntries.length - 1; idx >= 0; idx -= 1) {
      const entry = callTxEntries[idx];
      if (!targetSet.has(entry.callId)) break; // Do not cross non-cancelled committed step
      const stackTop = Array.isArray(sm?.undoStack) ? sm.undoStack[sm.undoStack.length - 1] : null;
      if (!stackTop || stackTop.isAgentCommand !== true || String(stackTop.txId || '').trim() !== entry.txId) {
        return {
          ok: false,
          code: 'E_HISTORY_DRIFT',
          rolledBackTxIds,
          remainingTxIds: remaining.map((e) => e.txId),
        };
      }
      let res;
      if (commandRegistry && typeof commandRegistry.invokeTool === 'function' && commandRegistry.getTool?.('undo')) {
        res = await commandRegistry.invokeTool('undo', [], {
          enforcePolicy: true,
          caller: 'copilot_agent',
          expectedUndoTxId: entry.txId,
          ownerToken: Symbol(`voice:cancel_rollback:${entry.txId}`),
          readOnly: false,
        });
      } else {
        return { ok: false, code: 'E_NOT_IMPLEMENTED', rolledBackTxIds, remainingTxIds: remaining.map((e) => e.txId) };
      }
      if (res && typeof res === 'object' && res.ok === false) {
        return {
          ok: false,
          code: res.error?.code || 'E_UNDO_FAILED',
          rolledBackTxIds,
          remainingTxIds: remaining.map((e) => e.txId),
        };
      }
      rolledBackTxIds.push(entry.txId);
      remaining.pop();
    }

    return {
      ok: true,
      rolledBackTxIds,
      remainingTxIds: remaining.map((e) => e.txId),
    };
  }

  clear() {
    this._turns.length = 0;
  }
}

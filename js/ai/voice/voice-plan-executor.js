/**
 * Track 4.8B Voice Plan Executor.
 * Executes frozen, approved steps sequentially through VoiceToolDispatcher (CommandRegistry +
 * createRegistryToolExecutor), verifying drift, step dependencies, atomic single-use approval
 * consumption, separate destructive pauses, and verified VoiceTurnHistory recording.
 */
import {
  canonicalizeArgsHash,
  consumeVoicePlanStepApproval,
  verifyAndConsumeVoiceApproval,
} from './voice-approval-authority.js';

// Only the executor can issue a dispatch request, after consuming its per-step permission.
const pendingDispatches = new WeakSet();
export function takeApprovedRequest(request) {
  return pendingDispatches.delete(request);
}
function dispatchAuthorized(dispatcher, request) {
  pendingDispatches.add(request);
  try { return dispatcher.executeApprovedStep(request); }
  finally { pendingDispatches.delete(request); }
}

export function resolveDestructiveTargetIdentity(step, planManager) {
  const raw = step?.risk?.destructiveTargetId || step?.targetId || null;
  if (!raw) return null;
  try {
    const resolved = planManager?.resolveStepArgs?.(step);
    if (step.toolId === 'scene.delete' && typeof resolved?.[0] === 'string') return resolved[0];
    if (step.toolId === 'cad.boolean' && typeof resolved?.[0]?.toolId === 'string') return resolved[0].toolId;
  } catch { /* fall back to raw */ }
  return raw;
}

export function finalizeRejectedDestructivePlan({ plan, execPauseState, sceneManager, execPolicy, turnHistory }) {
  if (!plan || !execPauseState) return null;
  const rejectedIdx = plan.pendingDestructiveStepIndex;
  const observations = [...(execPauseState.observations || [])];
  const failedSteps = new Set([rejectedIdx]);
  for (const step of plan.steps) {
    if (step.stepIndex < rejectedIdx) continue;
    if (step.stepIndex === rejectedIdx) {
      step.status = 'rejected';
      observations.push({ stepIndex: step.stepIndex, callId: step.callId, tool: step.toolId, ok: false, error: { code: 'E_USER_REJECTED', message: 'Người dùng đã từ chối thao tác phá hủy.' } });
      continue;
    }
    const depBlocked = (step.dependsOnSteps || []).some((d) => failedSteps.has(d));
    step.status = depBlocked ? 'skipped_dependency' : 'skipped_rejected';
    failedSteps.add(step.stepIndex);
    observations.push({ stepIndex: step.stepIndex, callId: step.callId, tool: step.toolId, ok: false, error: { code: depBlocked ? 'E_DEPENDENCY_FAILED' : 'E_CANCELLED', message: 'Bỏ qua do bước phá hủy trước đó bị từ chối.' } });
  }
  recordPartial(plan, observations, execPauseState.undoDepthBefore, sceneManager, execPolicy, turnHistory);
  const okCount = observations.filter((o) => o.ok).length;
  return {
    status: okCount > 0 ? 'PARTIAL' : 'CANCELLED',
    okCount,
    total: plan.steps.length,
    observations,
    committedTxIds: observations.filter((o) => o.ok && o.committedTxId).map((o) => o.committedTxId),
  };
}

export async function runApprovedVoicePlan({
  plan,
  startFromStepIndex = 1,
  planProof = null,
  destructiveProof = null,
  destructiveStepIndex = null,
  priorObservations = [],
  priorCallTxEntries = [],
  undoDepthBefore = null,
  dispatcher,
  planManager,
  previewManager,
  turnHistory,
  sceneManager,
  agent,
  commandRegistry,
  execPolicy,
  mode,
  turn,
  sessionId,
  isCurrentSession,
  currentPolicy = () => execPolicy,
  onProgress = null,
}) {
  const observations = [...priorObservations];
  const callTxEntries = [...priorCallTxEntries];
  const failedSteps = new Set();
  const baseUndoDepth = Number.isInteger(undoDepthBefore)
    ? undoDepthBefore
    : (Array.isArray(sceneManager?.undoStack) ? sceneManager.undoStack.length : null);

  plan.state = 'EXECUTING';
  previewManager?.clear?.();

  for (const step of plan.steps) {
    if (step.stepIndex < startFromStepIndex) continue;
    if (!isCurrentSession() || !turn?.isActive()) {
      recordPartial(plan, observations, baseUndoDepth, sceneManager, execPolicy, turnHistory);
      return { status: 'CANCELLED', observations, callTxEntries, undoDepthBefore: baseUndoDepth };
    }

    // Skip dependent steps when an earlier dependency failed or was rejected (Scenario 16)
    const missingDep = (step.dependsOnSteps || []).find((idx) => failedSteps.has(idx) || !plan.stepResults.has(idx));
    if (missingDep !== undefined) {
      step.status = 'skipped_dependency';
      failedSteps.add(step.stepIndex);
      observations.push({
        stepIndex: step.stepIndex,
        callId: step.callId,
        tool: step.toolId,
        ok: false,
        error: { code: 'E_DEPENDENCY_FAILED', message: `Bỏ qua bước ${step.stepIndex} vì bước ${missingDep} không hoàn thành.` },
      });
      continue;
    }

    // Synchronous drift & policy revalidation immediately before each mutation (Section 5 & 10)
    execPolicy = currentPolicy();
    const drift = planManager.checkDriftSync({ sceneManager, agent, execPolicy, mode });
    if (!drift.ok) {
      step.status = 'failed';
      recordPartial(plan, observations, baseUndoDepth, sceneManager, execPolicy, turnHistory);
      return { status: 'FAILED', code: drift.code, reason: drift.reason, observations, callTxEntries, undoDepthBefore: baseUndoDepth };
    }

    // Tier 4 Destructive steps NEVER inherit plan approval (Decision 2C)
    if (step.risk?.requiresSeparateDestructive) {
      if (!destructiveProof || destructiveStepIndex !== step.stepIndex) {
        return {
          status: 'AWAITING_DESTRUCTIVE_APPROVAL',
          step,
          observations,
          callTxEntries,
          undoDepthBefore: baseUndoDepth,
        };
      }
      // For cad.boolean(removeTool=true), agent-api does not call reqCtx.requireConfirm, so consume proof right here!
      let proofForExecutor = destructiveProof;
      if (step.toolId === 'cad.boolean') {
        const resolvedTargetId = resolveDestructiveTargetIdentity(step, planManager);
        const consumed = verifyAndConsumeVoiceApproval(destructiveProof, {
          scope: 'destructive',
          toolId: step.toolId,
          sessionId,
          planId: plan.planId,
          revision: plan.revision,
          canonicalArgsHash: canonicalizeArgsHash(step.toolId, step.canonicalArgs),
          targetIdentity: resolvedTargetId || undefined,
        });
        if (!consumed.ok) {
          step.status = 'failed';
          failedSteps.add(step.stepIndex);
          observations.push({ stepIndex: step.stepIndex, callId: step.callId, tool: step.toolId, ok: false, error: { code: consumed.code, message: 'Xác nhận thao tác phá hủy không hợp lệ hoặc đã hết hạn.' } });
          continue;
        }
        proofForExecutor = null;
      }
      onProgress?.(step);
      let resolvedArgs;
      try {
        resolvedArgs = planManager.resolveStepArgs(step);
      } catch (err) {
        step.status = 'failed';
        failedSteps.add(step.stepIndex);
        observations.push({ stepIndex: step.stepIndex, callId: step.callId, tool: step.toolId, ok: false, error: { code: err?.code || 'E_DEPENDENCY_FAILED', message: err?.message } });
        continue;
      }
      const res = await dispatchAuthorized(dispatcher, {
        step,
        resolvedArgs,
        execPolicy,
        voiceApprovalProof: proofForExecutor,
        parentSignal: turn.signal,
        isStale: () => !isCurrentSession() || !turn.isActive(),
      });
      if (res?.cancelled || !isCurrentSession() || !turn.isActive()) {
        step.status = 'cancelled';
        recordPartial(plan, observations, baseUndoDepth, sceneManager, execPolicy, turnHistory);
        return { status: 'CANCELLED', observations, callTxEntries, undoDepthBefore: baseUndoDepth };
      }
      if (!res?.ok || !res.committedTxId) {
        step.status = 'failed';
        failedSteps.add(step.stepIndex);
        observations.push({ stepIndex: step.stepIndex, callId: step.callId, tool: step.toolId, ok: false, error: res?.error || { code: 'E_COMMIT_UNVERIFIED' } });
        continue;
      }
      step.status = 'completed';
      step.txId = res.committedTxId || null;
      if (step.txId) callTxEntries.push({ callId: step.callId, txId: step.txId });
      observations.push({ stepIndex: step.stepIndex, callId: step.callId, tool: step.toolId, ok: true, data: res.data, committedTxId: step.txId });
      planManager.refreshExpectedAfterOwnCommit(step, res.data, { sceneManager, agent });
      destructiveProof = null;
      destructiveStepIndex = null;
      continue;
    }

    // Tier 2 Mutation / Tier 3 Undo: atomically consume step inside plan approval
    const stepAuth = consumeVoicePlanStepApproval(planProof, {
      sessionId,
      planId: plan.planId,
      revision: plan.revision,
      stepIndex: step.stepIndex,
      canonicalArgsHash: canonicalizeArgsHash(step.toolId, step.canonicalArgs),
    });
    if (!stepAuth.ok) {
      step.status = 'failed';
      recordPartial(plan, observations, baseUndoDepth, sceneManager, execPolicy, turnHistory);
      return { status: 'FAILED', code: stepAuth.code, reason: stepAuth.reason, observations, callTxEntries, undoDepthBefore: baseUndoDepth };
    }

    onProgress?.(step);

    // Tier 3 Voice Undo (confirmed!)
    if (step.toolId === 'voice.undoLast') {
      const undoRes = await turnHistory.executeConfirmedUndo({
        commandRegistry,
        agent,
        execPolicy,
        isGenerating: false,
      });
      step.status = undoRes.ok ? 'completed' : 'failed';
      if (!undoRes.ok) failedSteps.add(step.stepIndex);
      observations.push({
        stepIndex: step.stepIndex,
        callId: step.callId,
        tool: 'voice.undoLast',
        ok: Boolean(undoRes.ok),
        data: undoRes.ok ? { undoneSteps: undoRes.undoneSteps, planId: undoRes.planId } : null,
        error: undoRes.ok ? null : { code: undoRes.code || 'E_UNDO_FAILED', message: undoRes.error || 'Hoàn tác thất bại.' },
      });
      continue;
    }

    // Tier 2 Scene Mutation
    let resolvedArgs;
    try {
      resolvedArgs = planManager.resolveStepArgs(step);
    } catch (err) {
      step.status = 'failed';
      failedSteps.add(step.stepIndex);
      observations.push({ stepIndex: step.stepIndex, callId: step.callId, tool: step.toolId, ok: false, error: { code: err?.code || 'E_DEPENDENCY_FAILED', message: err?.message } });
      continue;
    }

    const res = await dispatchAuthorized(dispatcher, {
      step,
      resolvedArgs,
      execPolicy,
      parentSignal: turn.signal,
      isStale: () => !isCurrentSession() || !turn.isActive(),
    });
    if (res?.cancelled || !isCurrentSession() || !turn.isActive()) {
      step.status = 'cancelled';
      recordPartial(plan, observations, baseUndoDepth, sceneManager, execPolicy, turnHistory);
      return { status: 'CANCELLED', observations, callTxEntries, undoDepthBefore: baseUndoDepth };
    }
    if (!res?.ok || !res.committedTxId) {
      step.status = 'failed';
      failedSteps.add(step.stepIndex);
      observations.push({ stepIndex: step.stepIndex, callId: step.callId, tool: step.toolId, ok: false, error: res?.error || { code: 'E_COMMIT_UNVERIFIED' } });
      continue;
    }
    step.status = 'completed';
    step.txId = res.committedTxId || null;
    if (step.txId) callTxEntries.push({ callId: step.callId, txId: step.txId });
    observations.push({ stepIndex: step.stepIndex, callId: step.callId, tool: step.toolId, ok: true, data: res.data, committedTxId: step.txId });
    planManager.refreshExpectedAfterOwnCommit(step, res.data, { sceneManager, agent });
  }

  plan.state = 'VERIFYING';
  const committed = observations.filter((o) => o.ok && o.committedTxId);
  const failed = observations.filter((o) => !o.ok);
  recordPartial(plan, observations, baseUndoDepth, sceneManager, execPolicy, turnHistory);

  const status = failed.length === 0
    ? 'COMPLETED'
    : (observations.some((o) => o.ok) ? 'PARTIAL' : 'FAILED');
  plan.state = status;
  return {
    status,
    observations,
    callTxEntries,
    committedTxIds: committed.map((o) => o.committedTxId),
    undoDepthBefore: baseUndoDepth,
  };
}

function recordPartial(plan, observations, baseUndoDepth, sceneManager, execPolicy, turnHistory) {
  const undoDepthAfter = Array.isArray(sceneManager?.undoStack) ? sceneManager.undoStack.length : null;
  turnHistory?.recordExecutedPlan?.({
    planId: plan.planId,
    revision: plan.revision,
    steps: plan.steps,
    observations,
    undoDepthBefore: baseUndoDepth,
    undoDepthAfter,
    execPolicy,
  });
}

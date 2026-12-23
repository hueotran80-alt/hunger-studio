import { findLiveObject } from './voice-plan-manager.js';
import { VoiceApprovalGate } from './voice-approval-authority.js';
import { resolveCopilotExecutionPolicy } from '../execution-policy.js';
import { runApprovedVoicePlan, resolveDestructiveTargetIdentity, finalizeRejectedDestructivePlan } from './voice-plan-executor.js';
import { lookupVoiceToolSpec, classifyVoiceActionRisk } from './voice-action-specs.js';

export class VoicePlanController extends VoiceApprovalGate {
  _finishToolTurn(sessionId, audio) {
    if (!this._isCurrentSession(sessionId) || this._planManager.state === 'EXECUTING') return;
    const wasSuppressed = this._suppressAudioUntilTurnBoundary;
    this._suppressAudioUntilTurnBoundary = false;
    if (!wasSuppressed && this._assistantAccum) this._onTranscriptEntry?.({ role: 'assistant', text: this._assistantAccum });
    this._assistantAccum = '';
    this._stats.turnsCompleted += 1;
    const active = this._turnCtrl.getActiveTurn();
    if (active) this._turnCtrl.finishTurn(active);
    this._freezeDraftPlanIfReady(sessionId);
    this._syncSceneContextIfChanged(sessionId);
    const pState = this._planManager.state;
    if (!audio.playbackQueue?.isPlaying) {
      if (pState === 'AWAITING_DESTRUCTIVE_APPROVAL') this._setPhase('confirming_destructive');
      else if (pState === 'AWAITING_APPROVAL') this._setPhase('confirming');
      else this._setPhase(this._muted ? 'muted' : 'listening');
    }
    this._armInactivityTimer(sessionId);
  }

  _invalidateImageShare() {
    this._shareGen = (this._shareGen || 0) + 1;
    this._sharingImageInFlight = false;
  }

  _onPlanStaged(sessionId, staged) {
    if (!this._isCurrentSession(sessionId)) return null;
    this._invalidateImageShare();
    if (staged.isRevision) this._revokePlan(staged.plan.planId);
    const preview = this._preview.renderPlanPreview(staged.plan, {
      sceneManager: this._getSceneManager(), engine: this._getEngine(), agent: this._getAgent(),
    });
    staged.plan.previewSummary = preview;
    this._setPhase('previewing');
    return preview;
  }

  _freezeDraftPlanIfReady(sessionId) {
    if (!this._isCurrentSession(sessionId)) return null;
    const p = this._planManager.activePlan;
    if (!p || p.frozen || p.state !== 'PLANNING' || !p.steps.length) return null;
    // A restaged proposal may silently omit a material, placement or another earlier constraint.
    const lostField = (before, after) => before != null && (after == null ||
      (typeof before === 'object' && Object.keys(before).some(key => lostField(before[key], after[key]))));
    const omitted = p.previous?.some((old, i) => {
      const next = p.steps[i];
      return next?.toolId !== old.toolId || lostField(old.canonicalArgs, next.canonicalArgs);
    });
    if (omitted) {
      this._abortActivePlan('CANCELLED');
      this._onTranscriptEntry?.({ role: 'assistant', text: 'Bản sửa thiếu bước hoặc thông số cũ. Hãy yêu cầu lại đầy đủ để xác nhận.' });
      this._client?.sendClientContextText?.('Revision lost steps or fields. Do not apply it. Ask the user to clarify the full plan.', { turnComplete: false });
      return null;
    }
    const frozen = this._planManager.freezeAndArmApproval({
      sceneManager: this._getSceneManager(), agent: this._getAgent(), previewSummary: p.previewSummary, ttlMs: this._planTtlMs,
    });
    if (frozen && !this._audio?.playbackQueue?.isPlaying) {
      this._setPhase('confirming');
    } else { this._notify(); }
    return frozen;
  }

  _handleExternalDrift(drift) {
    if (!this._planManager.activePlan) return;
    this._abortActivePlan('CANCELLED', false);
    this._onTranscriptEntry?.({ role: 'assistant', text: 'Cảnh hoặc vùng chọn đã thay đổi trong lúc chờ xác nhận; kế hoạch cũ đã được hủy để an toàn.' });
    this._client?.sendClientContextText?.(`Plan cancelled due to scene drift (${drift?.reason || 'changed'}). Do not execute old plan.`, { turnComplete: false });
  }

  _keepCommittedPrefix(plan) {
    const paused = this._execPauseState;
    this._execPauseState = null;
    if (!plan || !paused) return null;
    return finalizeRejectedDestructivePlan({
      plan, execPauseState: paused, sceneManager: this._getSceneManager(),
      execPolicy: resolveCopilotExecutionPolicy(this._copilot), turnHistory: this._history,
    });
  }

  _runPostPlanVerificationOnce(plan, status) {
    if (!plan || plan._verifiedOnce || (status !== 'COMPLETED' && status !== 'PARTIAL')) return null;
    plan._verifiedOnce = true;
    try { return this._measureScene(); } catch { return null; }
  }

  _canSendVerificationContext(sessionId) {
    return Boolean(this._isCurrentSession(sessionId) && this.isActive && this._credentialCurrent() && this._client?.isReady);
  }

  _handlePlanExpired(plan) {
    const partial = this._keepCommittedPrefix(plan);
    this._revokeSession(this._activeSessionId);
    this._preview.clear();
    this._execPauseState = null;
    if (partial?.status === 'PARTIAL') this._runPostPlanVerificationOnce(plan, 'PARTIAL');
    if (this.isActive) this._setPhase(this._muted ? 'muted' : 'listening');
    this._onTranscriptEntry?.({ role: 'assistant', text: 'Yêu cầu xác nhận đã hết thời hạn và tự hủy.' });
  }

  _requiresDeleteClick(step) {
    if (!step || step.risk.requiresUiOnly) return true;
    const sm = this._getSceneManager();
    const victim = findLiveObject(sm, this._getAgent(), this._targetIdentity(step));
    if (!victim?.name || victim.name !== step.targetName || !/^[\p{L}\p{N} _-]+$/u.test(victim.name)) return true;
    const spoken = name => String(name).normalize('NFC').toLowerCase().replace(/[\s_-]+/gu, '');
    const target = spoken(victim.name);
    for (const obj of sm.objects.values()) {
      if (obj !== victim && obj.parent && spoken(obj.name) === target) return true;
    }
    return false;
  }

  _targetIdentity(step) { return resolveDestructiveTargetIdentity(step, this._planManager); }

  async _executeConfirmation({ sessionId, plan, planProof, destructiveProof, destructiveStepIndex,
    startIdx, priorObs, priorTxEntries, undoDepthBefore, execPolicy }) {
    const turn = this._ensureTurn(sessionId);
    if (!turn) return { ok: false, code: 'E_BUSY' };
    plan.state = 'EXECUTING';
    this._setPhase('working', null, 'Đang thực hiện kế hoạch…');

    this._execPauseState = null;
    const outcome = await runApprovedVoicePlan({
      plan, startFromStepIndex: startIdx, planProof, destructiveProof, destructiveStepIndex,
      priorObservations: priorObs, priorCallTxEntries: priorTxEntries, undoDepthBefore,
      dispatcher: this._dispatcher, planManager: this._planManager, previewManager: this._preview,
      turnHistory: this._history, sceneManager: this._getSceneManager(), agent: this._getAgent(),
      commandRegistry: this._getRegistry(), execPolicy, mode: this._actionMode, turn, sessionId,
      isCurrentSession: () => this._isCurrentSession(sessionId) && this._planManager.activePlan === plan,
      currentPolicy: () => this._credentialCurrent() ? resolveCopilotExecutionPolicy(this._copilot) : { readOnly: true },
      onProgress: (step) => this._setPhase('working', null, step.summary),
    });

    if (!this._isCurrentSession(sessionId) || this._planManager.activePlan !== plan) return { ok: false, code: 'E_ABORTED' };
    if (plan.cancelledCallIds && outcome.callTxEntries?.length) {
      const undone = await this._rollbackCalls(plan.cancelledCallIds, outcome.callTxEntries);
      this._history.removeRolledBack(plan.planId, undone);
      if (!this._isCurrentSession(sessionId) || this._planManager.activePlan !== plan) return { ok: false, code: 'E_ABORTED' };
    }
    if (outcome.status === 'AWAITING_DESTRUCTIVE_APPROVAL') {
      plan.uiOnly = this._requiresDeleteClick(outcome.step);
      this._execPauseState = { planId: plan.planId, revision: plan.revision, observations: outcome.observations, callTxEntries: outcome.callTxEntries, undoDepthBefore: outcome.undoDepthBefore };
      this._planManager.enterDestructiveApprovalForStep(outcome.step.stepIndex, { sceneManager: this._getSceneManager(), agent: this._getAgent(), ttlMs: this._destructiveTtlMs });
      plan.previewSummary = this._preview.renderPlanPreview({ ...plan, steps: [{ ...outcome.step, canonicalArgs: this._planManager.resolveStepArgs(outcome.step) }] }, { sceneManager: this._getSceneManager(), engine: this._getEngine(), agent: this._getAgent() });
      this._setPhase('confirming_destructive');
      this._client?.sendClientContextText?.(`Plan paused before destructive step "${outcome.step.summary}". Ask user for separate explicit confirmation${plan.uiOnly ? ' via UI Confirm button' : ` naming "${outcome.step.targetName}" or clicking Confirm`}.`, { turnComplete: true });
      return { ok: true, status: 'AWAITING_DESTRUCTIVE_APPROVAL', stepIndex: outcome.step.stepIndex };
    }

    this._execPauseState = null;
    this._revokePlan(plan.planId);
    this._planManager.clearPlan(outcome.status);
    this._preview.clear();
    if (outcome.status === 'COMPLETED' || outcome.status === 'PARTIAL') this._stats.plansExecuted += 1;
    const verification = this._runPostPlanVerificationOnce(plan, outcome.status);
    this._syncSceneContextIfChanged(sessionId);
    this._setPhase(this._muted ? 'muted' : 'listening');
    const okCount = outcome.observations.filter((o) => o.ok).length;
    const total = plan.steps.length;
    const msg = outcome.status === 'COMPLETED'
      ? `Đã hoàn thành ${okCount}/${total} bước.`
      : (outcome.status === 'PARTIAL' ? `Hoàn thành một phần (${okCount}/${total} bước).` : `Kế hoạch không thể thực thi (${outcome.code || outcome.status}).`);
    this._onTranscriptEntry?.({ role: 'assistant', text: msg });
    if (this._canSendVerificationContext(sessionId)) {
      const verifyNote = verification?.modelContextLine ? ` ${verification.modelContextLine}` : '';
      this._client?.sendClientContextText?.(`Executed voice plan (${outcome.status}, ${okCount}/${total} succeeded, committedTxIds=${(outcome.committedTxIds || []).length}).${verifyNote} Report result concisely.`, { turnComplete: false });
    }
    return { ok: outcome.status === 'COMPLETED', ...outcome, ...(verification ? { verification } : {}) };
  }

  revisePendingPlan({ note = '' } = {}) {
    const plan = this._planManager.activePlan;
    if (!plan || plan.state !== 'AWAITING_APPROVAL') return false;
    this._revokePlan(plan.planId);
    this._preview.clear();
    this._planManager.beginRevision();
    plan.frozen = false;
    plan.state = 'PLANNING';
    plan.revision += 1;
    plan.steps = [];
    plan.approvedPlanProof = null;
    plan.pendingDestructiveStepIndex = null;
    this._execPauseState = null;
    this._setPhase(this._muted ? 'muted' : 'listening');
    if (note) this._client?.sendClientContextText?.(`User requested revision (old approval revoked): ${note}. Stage updated plan.`, { turnComplete: false });
    return true;
  }

  cancelPendingPlan({ reason = 'user_cancelled' } = {}) {
    const plan = this._planManager.activePlan;
    if (!plan) return false;
    if (plan.state === 'EXECUTING') return this.stopTurn();
    if (plan.state === 'AWAITING_DESTRUCTIVE_APPROVAL' && this._execPauseState) {
      const sessionId = this._activeSessionId;
      const partial = this._keepCommittedPrefix(plan);
      this._abortActivePlan(partial?.status || 'CANCELLED', false, reason);
      const verification = partial?.status === 'PARTIAL' ? this._runPostPlanVerificationOnce(plan, 'PARTIAL') : null;
      if (verification) this._notify();
      const summaryMsg = partial?.status === 'PARTIAL'
        ? `Đã từ chối thao tác phá hủy; giữ ${partial.okCount}/${partial.total} bước trước đó và bỏ qua các bước còn lại.`
        : 'Đã hủy thao tác phá hủy.';
      this._onTranscriptEntry?.({ role: 'assistant', text: summaryMsg });
      if (this._canSendVerificationContext(sessionId)) {
        const verifyNote = verification?.modelContextLine ? ` ${verification.modelContextLine}` : '';
        this._client?.sendClientContextText?.(`Destructive step rejected (${partial?.status || 'CANCELLED'}, committed=${partial?.committedTxIds?.length || 0}). Remaining dependent steps skipped.${verifyNote}`, { turnComplete: false });
      }
      return partial ? { ...partial, ...(verification ? { verification } : {}) } : { ok: false, status: 'CANCELLED' };
    }
    this._abortActivePlan('CANCELLED', true, reason);
    return true;
  }

  requestUndoLastTurn() {
    if (!this.isActive || this._actionMode !== 'actions' || !this._actionsAllowed()) return { ok: false, code: 'E_PERMISSION' };
    if (this._planManager.activePlan) return { ok: false, code: 'E_BUSY' };
    const summary = this._history.buildUndoSummary();
    if (!summary) return { ok: false, code: 'E_NOTHING_TO_UNDO' };
    const spec = lookupVoiceToolSpec('voice_undo_last');
    const staged = this._planManager.stageStep({
      sessionId: this._activeSessionId, callId: `ui_undo_${Date.now()}`, spec,
      risk: classifyVoiceActionRisk(spec, []), mappedArgs: [],
      sceneManager: this._getSceneManager(), agent: this._getAgent(), undoSummary: summary,
    });
    if (!staged.ok) return staged;
    this._onPlanStaged(this._activeSessionId, staged);
    this._freezeDraftPlanIfReady(this._activeSessionId);
    return { ok: true, planId: staged.plan.planId, revision: staged.plan.revision };
  }

  _abortActivePlan(finalState = 'CANCELLED', notifyModel = false, reason = 'cancelled') {
    const plan = this._planManager.activePlan;
    this._keepCommittedPrefix(plan);
    if (plan) this._revokePlan(plan.planId);
    this._planManager.clearPlan(finalState);
    this._preview.clear();
    this._execPauseState = null;
    if (this.isActive && ['previewing', 'confirming', 'confirming_destructive'].includes(this._phase)) {
      this._setPhase(this._muted ? 'muted' : 'listening');
    } else { this._notify(); }
    if (notifyModel && plan) {
      this._client?.sendClientContextText?.(`Pending voice plan cancelled (${reason}). No scene changes were applied for remaining steps.`, { turnComplete: false });
    }
  }

  _handleToolCallCancellation(sessionId, ids = []) {
    const idSet = new Set((ids || []).map((x) => String(x || '').trim()));
    const plan = this._planManager.activePlan;
    if (!plan || !plan.steps.some(s => idSet.has(s.callId))) return;
    if (plan.state === 'EXECUTING') {
      plan.cancelledCallIds = ids;
      this._detachAndCancelTurn();
      this._dispatcher?.cancelAll?.();
      return;
    }
    const paused = this._execPauseState;
    this._execPauseState = null;
    this._abortActivePlan('CANCELLED');
    if (paused?.callTxEntries.length) {
      this._enqueueOp(sessionId, async () => {
        const undone = await this._rollbackCalls(ids, paused.callTxEntries);
        if (!this._isCurrentSession(sessionId)) return;
        paused.observations = paused.observations.filter(o => !undone.includes(o.committedTxId));
        finalizeRejectedDestructivePlan({ plan, execPauseState: paused, sceneManager: this._getSceneManager(),
          execPolicy: resolveCopilotExecutionPolicy(this._copilot), turnHistory: this._history });
        this._notify();
      });
    }
  }

  async _rollbackCalls(ids, entries) {
    const result = await this._history.rollbackCancelledCalls({
      cancelledCallIds: ids, callTxEntries: entries, commandRegistry: this._getRegistry(),
      agent: this._getAgent(), execPolicy: resolveCopilotExecutionPolicy(this._copilot),
    });
    if (!result.ok) this._onTranscriptEntry?.({ role: 'assistant', text: 'Không thể hoàn tác an toàn. Hãy kiểm tra lịch sử.' });
    return result.rolledBackTxIds;
  }

  async _handleToolCalls(sessionId, functionCalls, batch) {
    if (!this._batches.has(batch)) return;
    if (!batch.size) { this._batches.delete(batch); return; }
    if (!this._isCurrentSession(sessionId) || !this._dispatcher || !this._client) { this._batches.delete(batch); return; }
    const turn = this._ensureTurn(sessionId);
    if (!turn) { this._batches.delete(batch); return; }
    this._setPhase('working');
    const responses = [];
    try {
      for (const call of functionCalls) {
        if (!batch.has(String(call?.id || '').trim())) continue;
        if (!this._isCurrentSession(sessionId) || !turn.isActive()) break;
        const out = await this._dispatcher.dispatchOne(call, {
          parentSignal: turn.signal,
          sessionId,
          isStale: () => !this._isCurrentSession(sessionId) || !turn.isActive(),
        });
        if (!out?.skipped) { this._stats.toolCallsHandled += 1; responses.push(out); }
      }
    } finally { this._batches.delete(batch); }
    if (!this._isCurrentSession(sessionId) || !turn.isActive()) return;
    const valid = responses.filter((out) => batch.has(out.id));
    if (valid.length && this._client.sendToolResponses(valid)) {
      this._setPhase('thinking');
    } else if (this._isCurrentSession(sessionId) && this._phase === 'working') {
      this._setPhase(this._muted ? 'muted' : 'listening');
    }
  }

}

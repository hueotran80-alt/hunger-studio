import { resolveCopilotExecutionPolicy } from '../execution-policy.js';
/**
 * Track 4.8B Trusted In-Process Approval Authority & Strict Spoken Confirmation Evidence Parser.
 *
 * Security invariants (P0 Sections 5 & 6):
 *  - Approval proofs live exclusively inside a module-private WeakMap: impossible to forge via JSON,
 *    model tool arguments, External MCP or StudioBridge. Same-origin script execution is trusted.
 *  - Approvals are bound to (sessionId, planId, revision, scope, toolId, canonicalArgsHash, targetIdentity, TTL)
 *    and consumed atomically before execution (preventing double-click, replay, and UI+voice races).
 *  - Plan approvals NEVER authorize destructive tools; `scene.clear` strictly requires trusted UI click.
 *  - Spoken confirmation evidence strictly requires user `inputTranscription` with `finished === true`
 *    and the current local challenge. Output transcripts are never used as authorization.
 */

const TRUSTED_APPROVALS = new WeakMap();
let approvalSeq = 0;

export function canonicalizeArgsHash(toolId, args) {
  const stable = (v) => {
    if (Array.isArray(v)) return v.map(stable);
    if (v && typeof v === 'object') {
      const out = {};
      for (const k of Object.keys(v).sort()) {
        if (v[k] !== undefined) out[k] = stable(v[k]);
      }
      return out;
    }
    return v;
  };
  return JSON.stringify([String(toolId || ''), stable(args || [])]);
}

function makeProof(record) {
  const approvalId = `vapp_${++approvalSeq}_${Date.now().toString(36)}`;
  const proof = Object.freeze({ kind: 'wbs_voice_approval', approvalId });
  TRUSTED_APPROVALS.set(proof, { ...record, approvalId, consumed: false, revoked: false, consumedSteps: new Set() });
  return proof;
}

/**
 * Verifies and atomically consumes a destructive single-use approval proof.
 * Imported directly by `js/agent/agent-api.js` (reqCtx.requireConfirm) so External MCP / fake proofs
 * can NEVER bypass trusted user confirmation.
 */
export function verifyAndConsumeVoiceApproval(proof, expected = {}) {
  if (!proof || typeof proof !== 'object') return { ok: false, code: 'E_PERMISSION', reason: 'missing_proof' };
  const rec = TRUSTED_APPROVALS.get(proof);
  if (!rec) return { ok: false, code: 'E_PERMISSION', reason: 'untrusted_proof' };
  if (rec.revoked) return { ok: false, code: 'E_CANCELLED', reason: 'approval_revoked' };
  if (rec.consumed) return { ok: false, code: 'E_PERMISSION', reason: 'approval_already_consumed' };
  const now = typeof expected.now === 'number' ? expected.now : (rec.nowFn ? rec.nowFn() : Date.now());
  if (now > rec.expiresAt) {
    rec.revoked = true;
    return { ok: false, code: 'E_CONFIRM_EXPIRED', reason: 'approval_expired' };
  }
  const reqScope = expected.scope || 'destructive';
  if (rec.scope !== reqScope) return { ok: false, code: 'E_PERMISSION', reason: 'scope_mismatch' };
  if (expected.toolId && rec.toolId !== expected.toolId) return { ok: false, code: 'E_PERMISSION', reason: 'tool_mismatch' };
  if (expected.sessionId !== undefined && rec.sessionId !== expected.sessionId) return { ok: false, code: 'E_PERMISSION', reason: 'session_mismatch' };
  if (expected.planId !== undefined && rec.planId !== expected.planId) return { ok: false, code: 'E_PERMISSION', reason: 'plan_mismatch' };
  if (expected.revision !== undefined && rec.revision !== expected.revision) return { ok: false, code: 'E_PERMISSION', reason: 'revision_mismatch' };
  if (expected.canonicalArgsHash !== undefined && rec.canonicalArgsHash !== expected.canonicalArgsHash) {
    return { ok: false, code: 'E_PERMISSION', reason: 'args_mismatch' };
  }
  if (['scene.clear', 'scene.delete'].includes(rec.toolId) &&
      (expected.caller !== 'copilot_agent' || expected.confirmed !== true || rec.sceneManager !== expected.sceneManager)) {
    return { ok: false, code: 'E_PERMISSION', reason: 'wrong_execution_context' };
  }
  if (rec.targetIdentity && rec.targetIdentity !== expected.targetIdentity) {
    return { ok: false, code: 'E_CONFIRM_STALE', reason: 'target_mismatch' };
  }
  if (rec.requiresUiOnly && (rec.source !== 'ui' || rec.trustedUiEvent !== true)) {
    return { ok: false, code: 'E_UI_CONFIRM_REQUIRED', reason: 'ui_only_required' };
  }
  rec.consumed = true;
  return { ok: true, approvalId: rec.approvalId, scope: rec.scope, source: rec.source };
}

/**
 * Verifies and atomically consumes a single step index inside an approved non-destructive plan proof.
 * A plan proof NEVER authorizes destructive steps (`scope === 'plan'` only).
 */
export function consumeVoicePlanStepApproval(proof, expected = {}) {
  if (!proof || typeof proof !== 'object') return { ok: false, code: 'E_APPROVAL_REQUIRED', reason: 'missing_plan_proof' };
  const rec = TRUSTED_APPROVALS.get(proof);
  if (!rec) return { ok: false, code: 'E_PERMISSION', reason: 'untrusted_plan_proof' };
  if (rec.revoked) return { ok: false, code: 'E_CANCELLED', reason: 'plan_approval_revoked' };
  if (rec.scope !== 'plan') return { ok: false, code: 'E_PERMISSION', reason: 'not_plan_scope' };
  const now = typeof expected.now === 'number' ? expected.now : (rec.nowFn ? rec.nowFn() : Date.now());
  if (now > rec.expiresAt) {
    rec.revoked = true;
    return { ok: false, code: 'E_CONFIRM_EXPIRED', reason: 'plan_approval_expired' };
  }
  if (rec.sessionId !== expected.sessionId || rec.planId !== expected.planId || rec.revision !== expected.revision) {
    return { ok: false, code: 'E_CONFIRM_STALE', reason: 'plan_revision_mismatch' };
  }
  const stepIndex = Number(expected.stepIndex);
  if (!Number.isInteger(stepIndex) || !rec.allowedStepHashes?.has(stepIndex)) {
    return { ok: false, code: 'E_PERMISSION', reason: 'step_not_in_approved_plan' };
  }
  if (rec.allowedStepHashes.get(stepIndex) !== expected.canonicalArgsHash) {
    return { ok: false, code: 'E_PERMISSION', reason: 'step_args_mutated_after_approval' };
  }
  if (rec.consumedSteps.has(stepIndex)) {
    return { ok: false, code: 'E_PERMISSION', reason: 'step_already_executed' };
  }
  rec.consumedSteps.add(stepIndex);
  return { ok: true, approvalId: rec.approvalId, source: rec.source };
}

function createVoiceApprovalAuthority({ nowFn = () => Date.now() } = {}) {
  const activeProofs = new Set();

  function revokeMatching(predicate) {
    let count = 0;
    for (const proof of [...activeProofs]) {
      const rec = TRUSTED_APPROVALS.get(proof);
      if (!rec || predicate(rec)) {
        if (rec) rec.revoked = true;
        activeProofs.delete(proof);
        count += 1;
      }
    }
    return count;
  }

  return {
    issuePlanApproval({ sessionId, planId, revision, steps = [], source = 'ui', trustedUiEvent = false, ttlMs = 120_000 }) {
      if (!sessionId || !planId || !Number.isInteger(revision) || !Array.isArray(steps) || steps.length === 0) {
        throw Object.assign(new Error('Invalid plan approval parameters.'), { code: 'E_INVALID_ARG' });
      }
      revokeMatching((r) => r.sessionId === sessionId && r.planId === planId);
      const allowedStepHashes = new Map();
      for (const s of steps) {
        if (s.risk?.requiresSeparateDestructive) continue; // Plan approval NEVER covers destructive steps
        allowedStepHashes.set(s.stepIndex, canonicalizeArgsHash(s.toolId, s.canonicalArgs));
      }
      const proof = makeProof({
        scope: 'plan',
        sessionId,
        planId,
        revision,
        source,
        trustedUiEvent: Boolean(trustedUiEvent),
        requiresUiOnly: false,
        allowedStepHashes,
        nowFn,
        expiresAt: nowFn() + Math.max(500, ttlMs),
      });
      activeProofs.add(proof);
      return proof;
    },

    issueDestructiveApproval({
      sessionId, planId, revision, toolId, canonicalArgs, targetIdentity = null, sceneManager,
      requiresUiOnly = false, source = 'ui', trustedUiEvent = false, ttlMs = 15_000,
    }) {
      if ((requiresUiOnly || toolId === 'scene.clear') && (source !== 'ui' || !trustedUiEvent)) {
        throw Object.assign(new Error('Thao tác này chỉ cho phép xác nhận trực tiếp bằng nút trên giao diện.'), { code: 'E_UI_CONFIRM_REQUIRED' });
      }
      revokeMatching((r) => r.scope === 'destructive' && r.sessionId === sessionId);
      const proof = makeProof({
        scope: 'destructive',
        sessionId,
        planId,
        revision,
        toolId,
        canonicalArgsHash: canonicalizeArgsHash(toolId, canonicalArgs),
        targetIdentity: targetIdentity || null, sceneManager,
        requiresUiOnly: Boolean(requiresUiOnly),
        source,
        nowFn,
        trustedUiEvent: Boolean(trustedUiEvent),
        expiresAt: nowFn() + Math.max(500, ttlMs),
      });
      activeProofs.add(proof);
      return proof;
    },

    revokePlan(planId) { return revokeMatching((r) => r.planId === planId); },
    revokeSession(sessionId) { return revokeMatching((r) => r.sessionId === sessionId); },
  };
}

// ============================================================================
// STRICT BILINGUAL SPOKEN CONFIRMATION EVIDENCE EVALUATOR (P0 Section 6)
// ============================================================================

function normText(raw) {
  return String(raw || '')
    .normalize('NFC')
    .toLowerCase()
    .replace(/[\u2018\u2019'`"]/g, '')
    .replace(/[.,!?;:()[\]{}]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

const REVISION_RE = /(?:^|\s)(?:nhưng|nhưng\s+mà|đổi|sửa|thay|chỉnh|lại\s+thành|sang\s+màu|kích\s+thước|nhỏ\s+hơn|lớn\s+hơn|cao\s+hơn|thấp\s+hơn|màu\s+khác|but|however|instead|change|modify|make\s+it|actually|except|rather|resize|recolor)(?=\s|$)/i;
const REJECT_RE = /(?:^|\s)(?:không|đừng|hủy|huỷ|thôi|dừng|bỏ\s+qua|không\s+xóa|đừng\s+xóa|không\s+làm|no|nope|dont|do\s+not|cancel|stop|abort|never\s+mind|reject|skip)(?=\s|$)/i;
const AMBIGUOUS_RE = /^(?:ừm|ờ|à|ơ|khoan|khoan\s+đã|đợi|đợi\s+chút|chờ\s+chút|có\s+lẽ|chưa\s+chắc|để\s+xem|hmm+|uh+|um+|wait|hold\s+on|maybe|not\s+sure|let\s+me\s+think|one\s+second)$/i;
const PLAN_CONFIRM_RE = /^(?:xác\s+nhận|đồng\s+ý|thực\s+hiện(?:\s+đi)?|chạy(?:\s+đi)?|áp\s+dụng(?:\s+đi)?|ok\s+(?:làm|thực\s+hiện|chạy|áp\s+dụng)(?:\s+đi)?|được\s+(?:rồi\s+)?(?:làm|thực\s+hiện|áp\s+dụng)(?:\s+đi)?|confirm(?:\s+(?:plan|it))?|yes\s+(?:confirm|apply|do\s+it|go\s+ahead|execute)|approve(?:\s+plan)?|apply(?:\s+it)?|go\s+ahead|execute(?:\s+plan)?)$/i;
const GENERIC_SHORT_OK_RE = /^(?:có|ừ|ok|okay|yes|yeah|yep|proceed|làm\s+đi|đồng\s+ý|xác\s+nhận|confirm|sure|fine|do\s+it)$/i;
function matchesTargetName(clean, targetName) {
  const target = String(targetName).normalize('NFC').trim().toLowerCase();
  if (!target || normText(target) !== target) return false;
  const match = /^(?:(?:xác nhận|confirm) )?(?:xóa|xoá|delete|remove) (.+)$/u.exec(clean);
  return match?.[1] === target;
}

export function evaluateSpokenConfirmation({
  text = '',
  source = 'unknown',
  finished = false,
  isPostPresentation = false,
  mode = 'plan', // 'plan' | 'destructive'
  targetName = '',
  requiresUiOnly = false,
} = {}) {
  if (source !== 'user_input') return { decision: 'ineligible', reason: 'not_user_input' };
  if (finished !== true) return { decision: 'ineligible', reason: 'transcript_not_finished' };
  if (!isPostPresentation) return { decision: 'ineligible', reason: 'stale_pre_presentation_transcript' };

  const clean = normText(text);
  if (!clean) return { decision: 'ineligible', reason: 'empty_transcript' };

  // 1. Compound / revision clauses ALWAYS win over leading "đồng ý / yes" (Scenario 3!)
  if (REVISION_RE.test(clean)) return { decision: 'revise', reason: 'revision_clause_detected', text: clean };

  // 2. Explicit negation / cancel (Scenario 5!)
  if (REJECT_RE.test(clean)) return { decision: 'reject', reason: 'explicit_rejection', text: clean };

  // 3. Hesitation / fillers
  if (AMBIGUOUS_RE.test(clean)) return { decision: 'ambiguous', reason: 'hesitation_or_filler', text: clean };

  // 4. Destructive tier rules (P0 Section 6)
  if (mode === 'destructive') {
    if (requiresUiOnly) {
      return { decision: 'ui_only_required', reason: 'scene_clear_requires_ui_click', text: clean };
    }
    if (GENERIC_SHORT_OK_RE.test(clean)) {
      return { decision: 'ambiguous', reason: 'generic_approval_forbidden_for_destructive', text: clean };
    }
    if (clean.length <= 72 && matchesTargetName(clean, targetName)) {
      return { decision: 'confirm_destructive', reason: 'explicit_target_matched_destructive_confirm', text: clean };
    }
    return { decision: 'ambiguous', reason: 'destructive_missing_explicit_target_name', text: clean };
  }

  // 5. Plan confirmation (Tier 2/3)
  if (clean.length <= 48 && PLAN_CONFIRM_RE.test(clean)) {
    return { decision: 'confirm_plan', reason: 'explicit_plan_confirm', text: clean };
  }
  if (GENERIC_SHORT_OK_RE.test(clean)) {
    return { decision: 'ambiguous', reason: 'generic_short_utterance_needs_explicit_confirm', text: clean };
  }
  return { decision: 'unrelated', reason: 'new_or_unrelated_utterance', text: clean };
}

export class VoiceApprovalGate {
  #approvals;
  #trustedClick;

  constructor(options) {
    this.#approvals = createVoiceApprovalAuthority({ nowFn: options.nowFn });
    this.#trustedClick = typeof MouseEvent === 'undefined' ? (options.isConfirmationClick || (() => false)) : ((ev) =>
      ev instanceof MouseEvent && ev.isTrusted && ev.type === 'click' && ev.detail <= 1 &&
      ev.currentTarget === document.getElementById('copilot-lv-plan-confirm') && !!ev.currentTarget);
  }

  _revokePlan(id) { this.#approvals.revokePlan(id); }
  _revokeSession(id) { this.#approvals.revokeSession(id); }

  _handleUserTranscriptConfirmation(sessionId, { text, finished }) {
    const plan = this._planManager.activePlan;
    if (!this._isCurrentSession(sessionId) || !plan || !['AWAITING_APPROVAL', 'AWAITING_DESTRUCTIVE_APPROVAL'].includes(plan.state)) return;
    const isDest = plan.state === 'AWAITING_DESTRUCTIVE_APPROVAL';
    const destStep = isDest ? plan.steps.find((s) => s.stepIndex === plan.pendingDestructiveStepIndex) : null;
    const raw = String(text).trim().normalize('NFC');
    if (raw.length > 512) return;
    const match = /^(.+?)\s+(\d(?:\s*\d){3})[.!]?$/u.exec(raw);
    const matches = match && match[2].replace(/\s/g, '') === plan.challenge;
    const ev = evaluateSpokenConfirmation({
      text: matches ? match[1] : text, source: 'user_input', finished, isPostPresentation: Number.isFinite(plan.presentedAt),
      mode: isDest ? 'destructive' : 'plan',
      targetName: destStep?.targetName || '',
      requiresUiOnly: Boolean(plan.uiOnly),
    });
    if (ev.decision === 'confirm_plan' || ev.decision === 'confirm_destructive') {
      if (plan.uiOnly || !matches || this._muted) return;
      const challenge = plan.challenge;
      this._enqueueOp(sessionId, () => {
        if (this._planManager.activePlan !== plan || plan.challenge !== challenge) return;
        return this.#confirm('voice', false);
      }).catch(() => {
        if (this._isCurrentSession(sessionId) && this._planManager.activePlan === plan) this._abortActivePlan('FAILED');
      });
    } else if (ev.decision === 'reject') {
      this.cancelPendingPlan({ reason: 'user_rejected_voice' });
    } else if (ev.decision === 'revise') {
      if (isDest) this.cancelPendingPlan();
      else this.revisePendingPlan({ note: this._lastUserTranscript });
    } else if (ev.decision === 'ui_only_required') {
      this._onTranscriptEntry?.({ role: 'assistant', text: 'Cần bấm nút xác nhận trực tiếp trên giao diện.' });
    } else if (ev.decision === 'unrelated' && !match) {
      this.cancelPendingPlan({ reason: 'superseded_by_new_request' });
    }
  }

  async confirmPendingPlan({ event, challenge } = {}) {
    const plan = this._planManager.activePlan;
    if (!plan || plan.challenge !== challenge || !this.#trustedClick(event)) {
      return { ok: false, code: 'E_UI_CONFIRM_REQUIRED' };
    }
    return this.#confirm('ui', true);
  }

  async #confirm(source, trustedUiEvent) {
    const sessionId = this._activeSessionId;
    const plan = this._planManager.activePlan;
    if (!this._isCurrentSession(sessionId) || !plan || !['AWAITING_APPROVAL', 'AWAITING_DESTRUCTIVE_APPROVAL'].includes(plan.state)) {
      return { ok: false, code: 'E_CONFIRM_STALE', message: 'Không có kế hoạch hợp lệ đang chờ xác nhận.' };
    }
    if (!this._credentialCurrent()) {
      this.handleCredentialChange('gemini');
      return { ok: false, code: 'E_BYOK_REVOKED' };
    }
    const execPolicy = resolveCopilotExecutionPolicy(this._copilot);
    const drift = this._planManager.checkDrift({ sceneManager: this._getSceneManager(), agent: this._getAgent(), execPolicy, mode: this._actionMode });
    if (!drift.ok) {
      this._abortActivePlan('CANCELLED', false);
      return { ok: false, code: drift.code, reason: drift.reason };
    }

    const isDest = plan.state === 'AWAITING_DESTRUCTIVE_APPROVAL';
    let planProof = plan.approvedPlanProof;
    let destructiveProof = null;
    let destructiveStepIndex = null;
    let startIdx = 1;
    let priorObs = [];
    let priorTxEntries = [];
    let undoDepthBefore = null;

    try {
      if (isDest) {
        const step = plan.steps.find((s) => s.stepIndex === plan.pendingDestructiveStepIndex);
        if (!step) return { ok: false, code: 'E_CONFIRM_STALE' };
        // A second, similar name may have appeared since the warning was rendered.
        if (source === 'voice' && this._requiresDeleteClick(step)) {
          plan.uiOnly = true;
          this._notify();
          return { ok: false, code: 'E_UI_CONFIRM_REQUIRED' };
        }
        destructiveProof = this.#approvals.issueDestructiveApproval({
          sessionId, planId: plan.planId, revision: plan.revision, toolId: step.toolId,
          canonicalArgs: step.canonicalArgs, targetIdentity: this._targetIdentity(step), sceneManager: this._getSceneManager(),
          requiresUiOnly: Boolean(plan.uiOnly), source, trustedUiEvent, ttlMs: 15_000,
        });
        destructiveStepIndex = step.stepIndex;
        startIdx = step.stepIndex;
        if (this._execPauseState && this._execPauseState.planId === plan.planId && this._execPauseState.revision === plan.revision) {
          priorObs = this._execPauseState.observations;
          priorTxEntries = this._execPauseState.callTxEntries;
          undoDepthBefore = this._execPauseState.undoDepthBefore;
        }
      } else {
        planProof = this.#approvals.issuePlanApproval({ sessionId, planId: plan.planId, revision: plan.revision, steps: plan.steps, source, trustedUiEvent });
        plan.approvedPlanProof = planProof;
      }
    } catch (err) {
      return { ok: false, code: err?.code || 'E_PERMISSION', message: err?.message || 'Xác nhận không hợp lệ.' };
    }

    return this._executeConfirmation({ sessionId, plan, planProof, destructiveProof, destructiveStepIndex,
      startIdx, priorObs, priorTxEntries, undoDepthBefore, execPolicy });
  }
}

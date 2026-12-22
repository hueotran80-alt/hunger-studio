/**
 * Track 4.8B Voice Action Plan Manager:
 *  - Deterministic Draft -> Preview -> Frozen Awaiting Approval -> Executing -> Verifying -> Completed lifecycle
 *  - Plan revision bumping (invalidating old approvals & previews on user revision)
 *  - Strict `$step_N.agentId` local dependency resolution (zero JS eval, zero fake IDs)
 *  - Multi-signal drift detection (sceneEpoch + target uuid/agentId/name/locked/transform/material/modifiers
 *    + selection + affected scene object set; ignores unrelated viewport camera orbits)
 *  - Non-evicting per-session write call-ID set (fail-closed at MAX_SESSION_WRITE_CALL_IDS = 4096)
 *    solving the 512-entry LRU replay hole (Section 9.4).
 */
import { parseStepAgentIdRef } from './voice-action-specs.js';

export const MAX_PLAN_STEPS = 12;
export const MAX_SESSION_WRITE_CALL_IDS = 4096;
export const DEFAULT_DESTRUCTIVE_TTL_MS = 30_000;
export const DEFAULT_PLAN_TTL_MS = 90_000;

let planSeq = 0;

function planSignature(plan) {
  return JSON.stringify([plan.planId, plan.revision, plan.sessionId, plan.steps.map(s =>
    [s.stepIndex, s.callId, s.toolId, s.canonicalArgs, s.risk, s.dependsOnSteps, s.targetName])]);
}

function listUserSceneObjects(sceneManager) {
  const out = [];
  for (const obj of (sceneManager?.objects?.values?.() || [])) {
    if (!obj || !obj.parent) continue;
    if (obj.userData?.isHelper || obj.userData?.isSystemObject || obj.userData?.excludeFromAgent) continue;
    out.push(obj);
  }
  return out;
}

export function findLiveObject(sceneManager, agent, agentId) {
  if (!agentId) return null;
  const fromLookup = agent?._identityLookup?.get?.(agentId);
  if (fromLookup?.parent) return fromLookup;
  for (const obj of listUserSceneObjects(sceneManager)) {
    if (obj.userData?.agentId === agentId) return obj;
  }
  return null;
}

function captureTargetState(obj) {
  if (!obj) return null;
  obj.updateWorldMatrix?.(true, false);
  const mat = obj.userData?.__originalMaterial || obj.material;
  const primaryMat = Array.isArray(mat) ? mat[0] : mat;
  return {
    uuid: obj.uuid,
    agentId: obj.userData?.agentId || null,
    name: obj.name || '',
    locked: Boolean(obj.userData?.locked),
    selectable: obj.userData?.selectable !== false,
    visible: Boolean(obj.visible),
    parentUuid: obj.parent?.uuid || null,
    pos: obj.position ? [obj.position.x, obj.position.y, obj.position.z] : null,
    rot: obj.rotation ? [obj.rotation.x, obj.rotation.y, obj.rotation.z] : null,
    scale: obj.scale ? [obj.scale.x, obj.scale.y, obj.scale.z] : null,
    geometry: [obj.geometry?.uuid, obj.geometry?.index?.version, ...Object.values(obj.geometry?.attributes || {}).map(a => a.version)],
    stackRevision: obj.userData?.stackRevision,
    parentMatrix: obj.parent?.matrixWorld?.elements?.slice(),
    matUuid: primaryMat?.uuid || null,
    matColorHex: primaryMat?.color?.isColor ? primaryMat.color.getHex() : null,
    matRoughness: typeof primaryMat?.roughness === 'number' ? primaryMat.roughness : null,
    matMetalness: typeof primaryMat?.metalness === 'number' ? primaryMat.metalness : null,
    modifierCount: Array.isArray(obj.userData?.modifierStack) ? obj.userData.modifierStack.length : 0,
  };
}

function targetStateChanged(a, b) {
  return !a || !b || JSON.stringify(a) !== JSON.stringify(b);
}

function extractReferencedIds(toolId, mappedArgs = []) {
  const ids = [];
  const push = (v) => { if (typeof v === 'string' && v.trim()) ids.push(v.trim()); };
  if (toolId === 'object.create') push(mappedArgs[0]?.parentId);
  else if (toolId === 'cad.boolean') { push(mappedArgs[0]?.targetId); push(mappedArgs[0]?.toolId); }
  else if (toolId === 'camera.frame') { push(mappedArgs[0]); push(mappedArgs[1]); }
  else if (['object.transform', 'scene.rename', 'scene.delete', 'material.set', 'material.applySpec', 'modifier.add', 'modifier.remove'].includes(toolId)) {
    push(mappedArgs[0]);
  }
  return ids;
}

function summarizeStep(toolId, args = [], targetName = '') {
  const nameTag = targetName ? `"${targetName}"` : (typeof args[0] === 'string' ? args[0] : '');
  switch (toolId) {
    case 'object.create': {
      const s = args[0] || {};
      const size = Object.entries(s.dimensions || {}).map(([k, n]) => k + '=' + n).join(', ');
      const location = s.position ? ' @ [' + s.position.join(', ') + ']' : '';
      return `Tạo ${s.type || 'cube'}${s.name ? ` "${s.name}"` : ''}${s.color ? ` màu ${s.color}` : ''} ${size}${location}`;
    }
    case 'cad.primitive': {
      const s = args[0] || {};
      return `Tạo CAD ${s.primitive || s.kind || 'box'}${s.name ? ` "${s.name}"` : ''}`;
    }
    case 'object.transform': {
      const p = args[1] || {};
      const parts = [];
      if (p.position) parts.push(`${p.relative ? 'dịch' : 'đặt'} [${p.position.join(', ')}]`);
      if (p.rotation) parts.push('xoay [' + p.rotation.join(', ') + ']');
      if (p.scale) parts.push(`tỉ lệ [${p.scale.join(', ')}]`);
      if (typeof p.visible === 'boolean') parts.push(p.visible ? 'hiện' : 'ẩn');
      return `Chỉnh ${nameTag}: ${parts.join(', ')}`;
    }
    case 'material.set':
    case 'material.applySpec': {
      const p = args[1] || {};
      const parts = [];
      if (p.baseColor) parts.push(`màu ${p.baseColor}`);
      if (p.roughness !== undefined) parts.push(`roughness ${p.roughness}`);
      if (p.metalness !== undefined) parts.push(`metalness ${p.metalness}`);
      return `Đổi vật liệu ${nameTag}${parts.length ? ` (${parts.join(', ')})` : ''}`;
    }
    case 'scene.rename': return `Đổi tên ${nameTag} → "${args[1] || ''}"`;
    case 'scene.delete': return `Xóa đối tượng ${nameTag}`;
    case 'scene.clear': return 'Xóa toàn bộ đối tượng trong cảnh';
    case 'cad.boolean': return `Boolean ${args[0]?.op || 'cut'} trên ${nameTag}${args[0]?.removeTool ? ' (xóa khối cắt)' : ''}`;
    case 'modifier.add': return `Thêm modifier ${args[1]} cho ${nameTag}`;
    case 'modifier.remove': return `Gỡ modifier ${args[1]} khỏi ${nameTag}`;
    case 'lookdev.apply': return `Áp dụng LookDev "${args[0]}"`;
    case 'camera.frame': return `Canh khung camera ${nameTag}`;
    case 'voice.undoLast': return 'Hoàn tác lượt thao tác Voice gần nhất';
    default: return toolId;
  }
}

export class VoicePlanManager {
  constructor({ nowFn = () => Date.now(), onDriftDetected = null, onExpired = null } = {}) {
    this._now = nowFn;
    this._onDriftDetected = typeof onDriftDetected === 'function' ? onDriftDetected : null;
    this._onExpired = typeof onExpired === 'function' ? onExpired : null;
    this._plan = null;
    this._seenWriteCallIds = new Set();
    this._usedCodes = new Set();
    this._ttlTimer = null;
    this._driftUnsub = [];
    this._liveDriftFlag = null;
  }
  get activePlan() { return this._plan; }
  get state() { return this._plan?.state || 'IDLE'; }
  get writeCallCount() { return this._seenWriteCallIds.size; }

  hasSeenWriteCallId(id) { return this._seenWriteCallIds.has(String(id || '').trim()); }

  recordWriteCallId(id) {
    const clean = String(id || '').trim();
    if (!clean) return { ok: false, code: 'E_INVALID_ARG' };
    if (this._seenWriteCallIds.has(clean)) return { ok: false, duplicate: true, code: 'E_DUPLICATE_REQUEST' };
    if (this._seenWriteCallIds.size >= MAX_SESSION_WRITE_CALL_IDS) {
      return { ok: false, code: 'E_SESSION_WRITE_LIMIT', message: 'Phiên Voice đã đạt giới hạn ghi an toàn (4096 lệnh). Hãy mở phiên mới để tiếp tục.' };
    }
    this._seenWriteCallIds.add(clean);
    return { ok: true };
  }
  _clearTimersAndListeners() {
    if (this._ttlTimer) { clearTimeout(this._ttlTimer); this._ttlTimer = null; }
    for (const off of this._driftUnsub) {
      try { off(); } catch (_) {}
    }
    this._driftUnsub = [];
  }

  captureSnapshot({ sceneManager, agent, steps = [] }) {
    const targets = new Map();
    let includesClear = false;
    let usesSelection = false;
    for (const step of steps) {
      if (step.toolId === 'scene.clear') includesClear = true;
      if (step.toolId === 'camera.frame' && !step.canonicalArgs[1]) usesSelection = true;
      for (const ref of extractReferencedIds(step.toolId, step.canonicalArgs)) {
        const idx = parseStepAgentIdRef(ref);
        if (idx !== null) {
          const id = this._plan?.stepResults.get(idx)?.agentId;
          if (id) targets.set(id, captureTargetState(findLiveObject(sceneManager, agent, id)));
          continue;
        }
        if (targets.has(ref)) continue;
        const obj = findLiveObject(sceneManager, agent, ref);
        targets.set(ref, captureTargetState(obj));
      }
    }
    const userObjs = includesClear
      ? listUserSceneObjects(sceneManager).map((o) => `${o.uuid}:${o.name}`).sort()
      : null;
    const selectionUuids = usesSelection
      ? (sceneManager?.getSelectedObjects?.() || []).map((o) => o?.uuid).filter(Boolean).sort()
      : null;
    return {
      sceneEpoch: sceneManager?._sceneEpoch ?? null,
      targets,
      userObjs,
      affectedCount: userObjs ? userObjs.length : targets.size,
      selectionUuids,
    };
  }

  stageStep({ sessionId, callId, spec, risk, mappedArgs, sceneManager, agent, undoSummary = null }) {
    const writeRec = this.recordWriteCallId(callId);
    if (!writeRec.ok) return writeRec;

    if (this._plan && ['EXECUTING', 'AWAITING_DESTRUCTIVE_APPROVAL', 'VERIFYING'].includes(this._plan.state)) {
      return { ok: false, code: 'E_BUSY', message: 'Đang thực thi kế hoạch đã phê duyệt; không thể thêm thao tác mới vào giữa chừng.' };
    }

    let isRevision = false;
    let nextPlanId = `vplan_${++planSeq}`;
    let nextRevision = 1;
    if (this._plan && this._plan.sessionId === sessionId) {
      if (this._plan.state === 'PLANNING' && !this._plan.frozen) {
        nextPlanId = this._plan.planId;
        nextRevision = this._plan.revision;
      } else if (['AWAITING_APPROVAL', 'PREVIEW'].includes(this._plan.state)) {
        isRevision = true;
        nextPlanId = this._plan.planId;
        nextRevision = this._plan.revision + 1;
      }
    }

    const existingSteps = (!isRevision && this._plan && this._plan.state === 'PLANNING' && !this._plan.frozen && this._plan.sessionId === sessionId)
      ? this._plan.steps
      : [];
    if (existingSteps.length && (spec.toolId === 'voice.undoLast' || existingSteps[0].toolId === 'voice.undoLast')) {
      return { ok: false, code: 'E_BUSY', message: 'Hoàn tác cần xác nhận trong kế hoạch riêng.' };
    }
    if (existingSteps.length >= MAX_PLAN_STEPS) {
      return { ok: false, code: 'E_TOO_LARGE', message: `Kế hoạch vượt quá giới hạn ${MAX_PLAN_STEPS} bước.` };
    }

    const stepIndex = existingSteps.length + 1;
    const dependsOnSteps = [];
    const referencedIds = extractReferencedIds(spec.toolId, mappedArgs);
    let primaryTargetName = '';
    let primaryTargetId = null;

    for (const ref of referencedIds) {
      const refStep = parseStepAgentIdRef(ref);
      if (refStep !== null) {
        const producer = existingSteps.find((s) => s.stepIndex === refStep);
        if (!producer || !producer.risk.createsObject) {
          return { ok: false, code: 'E_INVALID_ARG', message: `Tham chiếu ${ref} phải trỏ tới bước tạo đối tượng hợp lệ trước đó.` };
        }
        dependsOnSteps.push(refStep);
        if (!primaryTargetName) primaryTargetName = producer.canonicalArgs[0]?.name || `bước ${refStep}`;
      } else {
        const obj = findLiveObject(sceneManager, agent, ref);
        if (!obj) {
          return { ok: false, code: 'E_NOT_FOUND', message: `Không tìm thấy đối tượng '${ref}' trong cảnh hiện tại.` };
        }
        if (obj.userData?.locked && ['scene.delete', 'object.transform', 'scene.rename'].includes(spec.toolId)) {
          return { ok: false, code: 'E_PERMISSION', message: `Đối tượng '${obj.name || ref}' đang bị khóa.` };
        }
        if (!primaryTargetId) primaryTargetId = ref;
        if (!primaryTargetName) primaryTargetName = obj.name || ref;
      }
    }

    const destructiveId = risk.destructiveTargetId;
    const operand = destructiveId && (findLiveObject(sceneManager, agent, destructiveId)?.name ||
      existingSteps[parseStepAgentIdRef(destructiveId) - 1]?.canonicalArgs[0]?.name);
    const step = {
      stepId: `${nextPlanId}_r${nextRevision}_s${stepIndex}`,
      stepIndex,
      callId,
      geminiName: spec.geminiName,
      toolId: spec.toolId,
      canonicalArgs: structuredClone(mappedArgs),
      risk,
      dependsOnSteps,
      targetId: primaryTargetId,
      targetName: operand || (destructiveId ? destructiveId : primaryTargetName),
      summary: spec.toolId === 'voice.undoLast' && undoSummary ? undoSummary : summarizeStep(spec.toolId, mappedArgs, primaryTargetName) + (destructiveId ? ' · ' + (operand || '') + ' [' + destructiveId + ']' : ''),
      status: 'pending',
      txId: null,
      createdAgentId: null,
    };

    const steps = [...existingSteps, step];
    if (existingSteps.length && !this.checkDriftSync({ sceneManager, agent }).ok) {
      this._onDriftDetected?.({ reason: 'draft_changed' });
      return { ok: false, code: 'E_CONFIRM_STALE' };
    }
    const snap = this.captureSnapshot({ sceneManager, agent, steps });
    this._liveDriftFlag = null;
    if (isRevision) this._clearTimersAndListeners();
    this._plan = {
      previous: isRevision ? this._plan.steps : this._plan?.previous,
      planId: nextPlanId,
      revision: nextRevision,
      sessionId,
      state: 'PLANNING',
      frozen: false,
      steps,
      createdAt: this._now(),
      presentedAt: null,
      expiresAt: null,
      expectedSnapshot: snap,
      previewSummary: null,
      stepResults: new Map(),
      approvedPlanProof: null,
      pendingDestructiveStepIndex: null,
      destructiveExpiresAt: null,

    };
    return {
      ok: true,
      isRevision,
      plan: this._plan,
      step,
      stepRef: risk.createsObject ? `$step_${stepIndex}.agentId` : null,
    };
  }

  freezeAndArmApproval({ sceneManager, agent, previewSummary = null, ttlMs = null } = {}) {
    if (!this._plan || !['PLANNING', 'PREVIEW'].includes(this._plan.state) || !this._plan.steps.length) return null;
    this._clearTimersAndListeners();
    const effTtl = Number.isFinite(ttlMs) ? Math.max(200, ttlMs) : DEFAULT_PLAN_TTL_MS;
    const now = this._now();
    this._plan.frozen = true;
    this._plan.signature = planSignature(this._plan);
    this._plan.previewSummary = previewSummary;
    this._plan.presentedAt = now;
    this._plan.expiresAt = now + effTtl;
    this._plan.state = 'AWAITING_APPROVAL';
    this._plan.pendingDestructiveStepIndex = null;
    this._plan.destructiveExpiresAt = null;
    this._plan.challenge = this._newChallenge();
    this._liveDriftFlag = null;
    this._installDriftListeners(sceneManager, agent);
    this._armTtlTimer(this._plan.planId, this._plan.revision, effTtl);
    return this._plan;
  }

  enterDestructiveApprovalForStep(stepIndex, { sceneManager, agent, ttlMs = DEFAULT_DESTRUCTIVE_TTL_MS } = {}) {
    if (!this._plan) return null;
    this._clearTimersAndListeners();
    const now = this._now();
    this._plan.state = 'AWAITING_DESTRUCTIVE_APPROVAL';
    this._plan.pendingDestructiveStepIndex = stepIndex;
    this._plan.destructiveExpiresAt = now + Math.max(200, ttlMs);
    this._plan.challenge = this._newChallenge();
    this._liveDriftFlag = null;
    this._installDriftListeners(sceneManager, agent);
    this._armTtlTimer(this._plan.planId, this._plan.revision, Math.max(200, ttlMs));
    return this._plan;
  }

  beginRevision() {
    this._clearTimersAndListeners();
    this._plan.previous = this._plan.steps;
    this._plan.challenge = null;
    this._plan.expiresAt = null;
  }
  _newChallenge() {
    if (this._usedCodes.size >= 9000 || !globalThis.crypto?.getRandomValues) return null;
    let value = String(1000 + crypto.getRandomValues(new Uint32Array(1))[0] % 9000);
    while (this._usedCodes.has(value)) value = String(1000 + (Number(value) - 999) % 9000);
    this._usedCodes.add(value);
    return value;
  }
  _armTtlTimer(planId, revision, ttlMs) {
    if (this._ttlTimer) clearTimeout(this._ttlTimer);
    this._ttlTimer = setTimeout(() => {
      this._ttlTimer = null;
      if (!this._plan || this._plan.planId !== planId || this._plan.revision !== revision) return;
      if (['AWAITING_APPROVAL', 'AWAITING_DESTRUCTIVE_APPROVAL'].includes(this._plan.state)) {
        const expired = this._plan;
        this.clearPlan('EXPIRED');
        this._onExpired?.(expired);
      }
    }, ttlMs);
    this._ttlTimer.unref?.();
  }
  _installDriftListeners(sceneManager, agent) {
    if (!sceneManager || typeof sceneManager.on !== 'function') return;
    const planId = this._plan?.planId;
    const revision = this._plan?.revision;
    const onSceneEvent = () => {
      if (!this._plan || this._plan.planId !== planId || this._plan.revision !== revision) return;
      if (!['AWAITING_APPROVAL', 'AWAITING_DESTRUCTIVE_APPROVAL'].includes(this._plan.state)) return;
      const check = this.checkDriftSync({ sceneManager, agent });
      if (!check.ok) {
        this._liveDriftFlag = check;
        this._onDriftDetected?.(check, this._plan);
      }
    };
    for (const ev of ['objectAdded', 'objectRemoved', 'selectionChanged', 'hierarchyChanged']) {
      const off = sceneManager.on(ev, onSceneEvent);
      if (typeof off === 'function') this._driftUnsub.push(off);
    }
  }

  checkDriftSync({ sceneManager, agent, execPolicy = null, mode = 'actions' } = {}) {
    const plan = this._plan;
    if (!plan) return { ok: false, code: 'E_CONFIRM_STALE', reason: 'no_active_plan' };
    if (plan.frozen && plan.signature !== planSignature(plan)) {
      return { ok: false, code: 'E_CONFIRM_STALE', reason: 'plan_changed' };
    }
    if (execPolicy?.readOnly || mode !== 'actions') {
      return { ok: false, code: 'E_PERMISSION', reason: 'write_mode_disabled' };
    }
    const deadline = plan.state === 'AWAITING_DESTRUCTIVE_APPROVAL'
      ? plan.destructiveExpiresAt
      : (plan.state === 'AWAITING_APPROVAL' ? plan.expiresAt : null);
    if (deadline && this._now() >= deadline) {
      return { ok: false, code: 'E_CONFIRM_EXPIRED', reason: 'approval_ttl_expired' };
    }
    const exp = plan.expectedSnapshot;
    if (!exp) return { ok: true };
    if (exp.sceneEpoch !== null && sceneManager?._sceneEpoch !== undefined && sceneManager._sceneEpoch !== exp.sceneEpoch) {
      return { ok: false, code: 'E_CONFIRM_STALE', reason: 'scene_epoch_changed' };
    }
    for (const [refId, expectedTarget] of exp.targets.entries()) {
      const liveObj = findLiveObject(sceneManager, agent, refId);
      const liveState = captureTargetState(liveObj);
      if (targetStateChanged(expectedTarget, liveState)) {
        return { ok: false, code: 'E_CONFIRM_STALE', reason: `target_drifted:${refId}` };
      }
    }
    if (Array.isArray(exp.userObjs)) {
      const liveObjs = listUserSceneObjects(sceneManager).map((o) => `${o.uuid}:${o.name}`).sort();
      if (JSON.stringify(liveObjs) !== JSON.stringify(exp.userObjs)) {
        return { ok: false, code: 'E_CONFIRM_STALE', reason: 'scene_object_set_changed' };
      }
    }
    if (Array.isArray(exp.selectionUuids)) {
      const liveSel = (sceneManager?.getSelectedObjects?.() || []).map((o) => o?.uuid).filter(Boolean).sort();
      if (JSON.stringify(liveSel) !== JSON.stringify(exp.selectionUuids)) {
        return { ok: false, code: 'E_CONFIRM_STALE', reason: 'selection_changed' };
      }
    }
    return { ok: true };
  }

  checkDrift({ sceneManager, agent, execPolicy = null, mode = 'actions' } = {}) {
    if (this._liveDriftFlag && !this._liveDriftFlag.ok) return this._liveDriftFlag;
    return this.checkDriftSync({ sceneManager, agent, execPolicy, mode });
  }

  resolveStepArgs(step) {
    const resolveVal = (v) => {
      const refIdx = parseStepAgentIdRef(v);
      if (refIdx !== null) {
        const res = this._plan?.stepResults?.get(refIdx);
        if (!res?.agentId) {
          throw Object.assign(new Error(`Bước phụ thuộc $step_${refIdx}.agentId chưa có kết quả hợp lệ.`), { code: 'E_DEPENDENCY_FAILED' });
        }
        return res.agentId;
      }
      return v;
    };
    const args = structuredClone(step.canonicalArgs);
    if (step.toolId === 'object.create') {
      if (args[0].parentId) args[0].parentId = resolveVal(args[0].parentId);
    } else if (step.toolId === 'cad.boolean') {
      for (const key of ['toolId', 'targetId']) args[0][key] = resolveVal(args[0][key]);
    } else if (extractReferencedIds(step.toolId, args).length) {
      args[0] = resolveVal(args[0]);
      if (step.toolId === 'camera.frame') args[1] = resolveVal(args[1]);
    }
    return args;
  }

  refreshExpectedAfterOwnCommit(step, resultData, { sceneManager, agent }) {
    if (!this._plan) return;
    const createdAgentId = resultData?.agentId || resultData?.id || null;
    if (createdAgentId) {
      step.createdAgentId = createdAgentId;
      this._plan.stepResults.set(step.stepIndex, { agentId: createdAgentId, txId: step.txId || null });
    }
    const remaining = this._plan.steps.filter((s) => s.stepIndex > step.stepIndex);
    const next = this.captureSnapshot({ sceneManager, agent, steps: remaining });
    const changed = step.risk.createsObject ? null : extractReferencedIds(step.toolId, this.resolveStepArgs(step))[0];
    for (const [id, old] of this._plan.expectedSnapshot.targets) {
      if (id !== changed && next.targets.has(id)) next.targets.set(id, old);
    }
    this._plan.expectedSnapshot = next;
    this._liveDriftFlag = null;
  }

  clearPlan(finalState = 'CANCELLED') {
    this._clearTimersAndListeners();
    if (this._plan) this._plan.state = finalState;
    this._plan = null;
    this._liveDriftFlag = null;
  }

  resetSession() {
    this.clearPlan('CANCELLED');
    this._seenWriteCallIds.clear();
    this._usedCodes.clear();
  }
}

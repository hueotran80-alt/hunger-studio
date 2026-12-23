/**
 * Track 4.10B — Bounded Self-Correction Engine (Zero DOM).
 * Measure and request once, trial synchronously, then commit only the approved position axes.
 */
import { computeSceneQualityScorecardSync } from './scene-quality-scorecard.js';
import {
  captureTargetIntegritySnapshot,
  hasMeasurableCorrectionTrigger,
  evaluateCorrectionDelta,
} from './scene-correction-evaluator.js';
import { getPolicyByAgentMethod } from '../agent/mcp-catalog.js';

export const SELF_CORRECTION_ALLOWED_TOOLS = Object.freeze(['object.transform']);
export const SELF_CORRECTION_MAX_TOOL_CALLS = 6;
export const SELF_CORRECTION_MAX_ARG_BYTES = 200_000;
export const SELF_CORRECTION_DEFAULT_TIMEOUT_MS = 45_000;

const UTF8_ENCODER = new TextEncoder();
const MAX_COORD_ABS = 10_000;
const EPS = 1e-4;

const utf8Bytes = (s) => UTF8_ENCODER.encode(String(s ?? '')).byteLength;
const isPlainObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const isIgnored = (o) => Boolean(o?.userData?.isSystemObject || o?.userData?.isHelper || o?.userData?.isGizmo || o?.userData?.isVoicePreview);

function collectObjectUuids(root, sceneManager) {
  const uuids = new Set();
  const stack = root ? [root] : [];
  while (stack.length > 0) {
    const obj = stack.pop();
    if (!obj) continue;
    if (obj !== root && !isIgnored(obj)) uuids.add(obj.uuid);
    if (Array.isArray(obj.children)) {
      for (let i = obj.children.length - 1; i >= 0; i -= 1) stack.push(obj.children[i]);
    }
  }
  if (sceneManager?.objects instanceof Map) {
    for (const obj of sceneManager.objects.values()) {
      if (obj?.uuid && !isIgnored(obj)) uuids.add(obj.uuid);
    }
  }
  return uuids;
}

function resolveObjectMapByKey(root, idRegistry = null) {
  const byKey = new Map();
  if (!root) return byKey;
  const stack = [root];
  while (stack.length > 0) {
    const obj = stack.pop();
    if (!obj) continue;
    if (obj !== root && !isIgnored(obj)) {
      const id = obj.userData?.agentId
        || (typeof idRegistry?.getId === 'function' ? idRegistry.getId(obj) : null)
        || (typeof idRegistry?.lookupId === 'function' ? idRegistry.lookupId(obj) : null)
        || null;
      if (id && !byKey.has(String(id))) byKey.set(String(id), obj);
    }
    if (Array.isArray(obj.children)) {
      for (let i = obj.children.length - 1; i >= 0; i -= 1) stack.push(obj.children[i]);
    }
  }
  return byKey;
}

function snapCamera(camera, engine) {
  if (!camera?.position) return null;
  const t = engine?.controls?.target;
  return {
    pos: [camera.position.x, camera.position.y, camera.position.z],
    quat: camera.quaternion ? [camera.quaternion.x, camera.quaternion.y, camera.quaternion.z, camera.quaternion.w] : null,
    target: t ? [t.x, t.y, t.z] : null,
  };
}

function arrChanged(a, b, eps = EPS) {
  if (!a && !b) return false;
  if (!a || !b || a.length !== b.length) return true;
  for (let i = 0; i < a.length; i += 1) {
    if (Math.abs((a[i] || 0) - (b[i] || 0)) > eps) return true;
  }
  return false;
}

export function captureCorrectionAnchor({ root, sceneManager, camera, engine, idRegistry = null }) {
  const sceneEpoch = sceneManager?._sceneEpoch ?? 0;
  const undoStack = Array.isArray(sceneManager?.undoStack) ? sceneManager.undoStack : null;
  const undoLength = undoStack ? undoStack.length : 0;
  const undoTop = undoStack && undoStack.length > 0 ? undoStack[undoStack.length - 1] : null;
  const objectUuids = collectObjectUuids(root, sceneManager);
  const selectionUuids = (sceneManager?.getSelectedObjects?.() || []).map((o) => o?.uuid).filter(Boolean);
  const cameraSnap = snapCamera(camera, engine);
  const integrity = captureTargetIntegritySnapshot(root, idRegistry);

  const checkDrift = ({ expectedPositions = null } = {}) => {
    if ((sceneManager?._sceneEpoch ?? 0) !== sceneEpoch) return { drifted: true, reason: 'scene_epoch_changed' };
    const liveUndo = Array.isArray(sceneManager?.undoStack) ? sceneManager.undoStack : null;
    if (liveUndo) {
      const liveTop = liveUndo.length > 0 ? liveUndo[liveUndo.length - 1] : null;
      if (liveUndo.length !== undoLength || liveTop !== undoTop) return { drifted: true, reason: 'undo_stack_changed' };
    }
    const liveSel = (sceneManager?.getSelectedObjects?.() || []).map((o) => o?.uuid).filter(Boolean);
    if (liveSel.length !== selectionUuids.length || liveSel.some((u, i) => u !== selectionUuids[i])) {
      return { drifted: true, reason: 'selection_changed' };
    }
    const liveCam = snapCamera(camera, engine);
    if (cameraSnap && liveCam && (arrChanged(cameraSnap.pos, liveCam.pos) || arrChanged(cameraSnap.quat, liveCam.quat) || arrChanged(cameraSnap.target, liveCam.target))) {
      return { drifted: true, reason: 'camera_changed' };
    }
    const liveUuids = collectObjectUuids(root, sceneManager);
    if (liveUuids.size !== objectUuids.size) return { drifted: true, reason: 'object_membership_changed' };
    for (const u of liveUuids) if (!objectUuids.has(u)) return { drifted: true, reason: 'object_added_externally' };
    const liveInt = captureTargetIntegritySnapshot(root, idRegistry);
    if (liveInt.truncated) return { drifted: true, reason: 'incomplete_anchor' };
    for (const [key, b] of integrity.entries) {
      const a = liveInt.entries.get(key);
      if (!a || a.uuid !== b.uuid) return { drifted: true, reason: `object_replaced:${key}` };
      if (a.parentUuid !== b.parentUuid || a.geometryUuid !== b.geometryUuid || a.triCount !== b.triCount) {
        return { drifted: true, reason: `geometry_or_parent_changed:${key}` };
      }
      if (a.visible !== b.visible || a.effectiveVisible !== b.effectiveVisible) return { drifted: true, reason: `visibility_changed:${key}` };
      if (arrChanged(b.rotation, a.rotation) || arrChanged(b.scale, a.scale)) return { drifted: true, reason: `rot_or_scale_changed:${key}` };
      if (b.materialHexes.join('|') !== a.materialHexes.join('|')) return { drifted: true, reason: `material_changed:${key}` };
      const expPos = expectedPositions instanceof Map ? expectedPositions.get(b.uuid) : null;
      if (expPos) {
        if (arrChanged(expPos, a.position)) return { drifted: true, reason: `target_position_modified_externally:${key}` };
      } else if (arrChanged(b.position, a.position)) {
        return { drifted: true, reason: `other_position_modified_externally:${key}` };
      }
    }
    return { drifted: false, reason: null };
  };

  return { sceneEpoch, undoLength, undoTop, objectUuids, selectionUuids, cameraSnap, integrity, checkDrift };
}

export function parseSelfCorrectionProposal(raw) {
  if (isPlainObject(raw)) return { ok: true, value: raw };
  const text = String(raw || '').trim();
  if (!text) return { ok: false, code: 'E_INVALID_PROPOSAL', message: 'Empty self-correction proposal.' };
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : text;
  const firstBrace = candidate.indexOf('{');
  const lastBrace = candidate.lastIndexOf('}');
  const jsonSlice = firstBrace >= 0 && lastBrace > firstBrace ? candidate.slice(firstBrace, lastBrace + 1) : candidate;
  try {
    const parsed = JSON.parse(jsonSlice);
    if (!isPlainObject(parsed)) return { ok: false, code: 'E_INVALID_PROPOSAL', message: 'Proposal must be a JSON object.' };
    return { ok: true, value: parsed };
  } catch (err) {
    return { ok: false, code: 'E_INVALID_PROPOSAL', message: `Malformed self-correction JSON: ${err?.message || err}` };
  }
}

export function validateSelfCorrectionProposal(proposal, {
  allowedTargets = new Map(),
  commandRegistry = null,
  defs = null,
  maxCalls = SELF_CORRECTION_MAX_TOOL_CALLS,
  maxArgBytes = SELF_CORRECTION_MAX_ARG_BYTES,
} = {}) {
  if (!isPlainObject(proposal)) return { ok: false, code: 'E_INVALID_PROPOSAL', message: 'Proposal must be an object.' };
  const action = String(proposal.action || '').trim();
  const rationale = typeof proposal.rationale === 'string' ? proposal.rationale.slice(0, 600) : '';
  if (action === 'no_change') return { ok: true, action: 'no_change', rationale, corrections: [] };
  if (action !== 'propose_corrections') return { ok: false, code: 'E_INVALID_PROPOSAL', message: `Unsupported action "${action}".` };
  const list = proposal.corrections;
  if (!Array.isArray(list) || list.length === 0) return { ok: false, code: 'E_INVALID_PROPOSAL', message: 'Corrections must be non-empty array.' };
  if (list.length > maxCalls) return { ok: false, code: 'E_TOOL_BATCH_INVALID', message: `Exceeds max ${maxCalls} tool calls.` };
  let serialized = '';
  try { serialized = JSON.stringify(list); } catch (_) { return { ok: false, code: 'E_INVALID_PROPOSAL', message: 'Non-serializable corrections.' }; }
  if (utf8Bytes(serialized) > maxArgBytes) return { ok: false, code: 'E_TOO_LARGE', message: 'Exceeds max argument byte budget.' };

  const sanitized = [];
  for (let i = 0; i < list.length; i += 1) {
    const item = list[i];
    if (!isPlainObject(item)) return { ok: false, code: 'E_INVALID_PROPOSAL', message: `Correction[${i}] must be an object.` };
    const tool = String(item.tool || '').trim();
    if (!SELF_CORRECTION_ALLOWED_TOOLS.includes(tool)) {
      return { ok: false, code: 'E_SELF_CORRECTION_DISALLOWED_TOOL', message: `Tool "${tool}" is outside the positive allowlist.` };
    }
    const pol = getPolicyByAgentMethod(tool);
    if (!pol || pol.public === false || pol.destructive === true || pol.requireConfirm === true || pol.externalSideEffect === true) {
      return { ok: false, code: 'E_PERMISSION', message: `Tool "${tool}" is forbidden by MCP policy.` };
    }
    if (commandRegistry && typeof commandRegistry.getTool === 'function') {
      const regTool = commandRegistry.getTool(tool);
      if (!regTool || regTool.public !== true || regTool.destructive || regTool.requireConfirm || regTool.externalSideEffect) {
        return { ok: false, code: 'E_PERMISSION', message: `Tool "${tool}" is restricted on CommandRegistry.` };
      }
    }
    if (defs instanceof Map && defs.size > 0) {
      const def = defs.get(tool);
      if (!def || def.agentCallable === false || def.browserOnly === true || def.requiresConfirm === true) {
        return { ok: false, code: 'E_PERMISSION', message: `Tool "${tool}" is restricted in catalog.` };
      }
    }
    const args = item.args;
    if (!Array.isArray(args) || args.length !== 2) return { ok: false, code: 'E_INVALID_ARG', message: `Correction[${i}] must pass [id, { position }].` };
    const targetId = typeof args[0] === 'string' ? args[0].trim() : '';
    const hasTarget = allowedTargets instanceof Map ? allowedTargets.has(targetId) : (allowedTargets instanceof Set ? allowedTargets.has(targetId) : false);
    if (!targetId || !hasTarget) return { ok: false, code: 'E_OUT_OF_SCOPE', message: `Target "${targetId}" is out of scope.` };
    if (sanitized.some(step => step.targetId === targetId)) {
      return { ok: false, code: 'E_INVALID_PROPOSAL', message: 'Duplicate correction target.' };
    }
    const obj = allowedTargets instanceof Map ? allowedTargets.get(targetId) : null;
    if (obj?.userData?.locked) return { ok: false, code: 'E_PERMISSION', message: `Target "${targetId}" is locked.` };
    if (obj && obj.visible === false) return { ok: false, code: 'E_INVALID_ARG', message: `Target "${targetId}" is hidden.` };
    const patch = args[1];
    if (!isPlainObject(patch)) return { ok: false, code: 'E_INVALID_ARG', message: `Correction[${i}] patch must be an object.` };
    const keys = Object.keys(patch);
    if (keys.length !== 1 || keys[0] !== 'position') {
      return { ok: false, code: 'E_SELF_CORRECTION_DISALLOWED_PATCH', message: `Only position-only object.transform is allowed (got: ${keys.join(',')}).` };
    }
    const pos = patch.position;
    if (!Array.isArray(pos) || pos.length !== 3 || !pos.every((n) => typeof n === 'number' && Number.isFinite(n) && Math.abs(n) <= MAX_COORD_ABS)) {
      return { ok: false, code: 'E_INVALID_ARG', message: `Correction[${i}] position must be [x,y,z] within ±${MAX_COORD_ABS}.` };
    }
    sanitized.push({ tool, targetId, position: [pos[0], pos[1], pos[2]], args: [targetId, { position: [pos[0], pos[1], pos[2]] }] });
  }
  return { ok: true, action: 'propose_corrections', rationale, corrections: sanitized };
}

// The deadline must interrupt a pending request, even if the provider never resolves.
export async function withCorrectionDeadline(parent, timeoutMs, work) {
  const controller = new AbortController();
  const limit = Math.min(SELF_CORRECTION_DEFAULT_TIMEOUT_MS, Math.max(50, Number(timeoutMs) || SELF_CORRECTION_DEFAULT_TIMEOUT_MS));
  const signal = controller.signal;
  const onAbort = () => controller.abort(parent.reason);
  const timer = setTimeout(() => controller.abort(Object.assign(new Error('Correction timed out.'), { code: 'E_TIMEOUT' })), limit);
  const deadlineAt = Date.now() + limit;
  let rejectAbort;
  const cancelled = new Promise((_, reject) => { rejectAbort = () => reject(signal.reason); });
  cancelled.catch(() => {}); // A pre-aborted call can return before starting a request.
  signal.addEventListener('abort', rejectAbort, { once: true });
  parent?.addEventListener('abort', onAbort, { once: true });
  try {
    if (parent?.aborted) onAbort();
    return await work(signal, deadlineAt, cancelled);
  } finally {
    clearTimeout(timer);
    parent?.removeEventListener('abort', onAbort);
    signal.removeEventListener('abort', rejectAbort);
  }
}

export function runBoundedSelfCorrection(options = {}) {
  return withCorrectionDeadline(options.signal, options.timeoutMs, (signal, deadlineAt, cancelled) =>
    runCorrection({ ...options, signal, deadlineAt, cancelled }));
}

async function runCorrection({
  root,
  camera = null,
  sceneManager = null,
  engine = null,
  agent = null,
  commandRegistry = null,
  executor = null,
  defs = null,
  scopedTargetIds = null,
  promptText = '',
  includeVisual = false,
  signal = null,
  deadlineAt, cancelled,
  propose = null,
  isCancelledFn = null,
  viewport = null,
} = {}) {
  if (!root || !agent?._tx || !executor || typeof propose !== 'function') {
    return { ok: false, status: 'SKIPPED_UNAVAILABLE', committedTxId: null };
  }
  const checkCancel = () => {
    if (signal?.aborted) return signal.reason?.code === 'E_TIMEOUT' ? 'ABORTED_TIMEOUT' : 'ABORTED_STOP_OR_CLEAR';
    if (typeof isCancelledFn === 'function' && isCancelledFn()) return 'ABORTED_STOP_OR_CLEAR';
    if (Date.now() >= deadlineAt) return 'ABORTED_TIMEOUT';
    return null;
  };
  const c0 = checkCancel();
  if (c0) return { ok: false, status: c0, committedTxId: null };

  const idRegistry = agent._identityLookup || null;
  const scoreOpts = { camera, viewport, renderer: engine?.renderer || null, idRegistry };

  // Phase 1: Observe B0 & Propose (0 TX, 100% Read-Only)
  const scopedKeySet = new Set(Array.isArray(scopedTargetIds) ? scopedTargetIds.filter(Boolean) : []);
  if (!scopedKeySet.size) return { ok: true, status: 'SKIPPED_NO_TARGET', committedTxId: null };
  const B0 = computeSceneQualityScorecardSync(root, scoreOpts);
  const trigger = hasMeasurableCorrectionTrigger(B0, { promptText, scopedTargetKeys: scopedKeySet });
  if (!trigger.shouldCorrect) {
    return {
      ok: true,
      status: trigger.reason === 'INCOMPLETE_MEASUREMENT' ? 'SKIPPED_INCOMPLETE_MEASUREMENT' : 'SKIPPED_NO_DEFECT',
      baselineScorecard: B0,
      committedTxId: null,
    };
  }
  const objByKey = resolveObjectMapByKey(root, idRegistry);
  const allowedTargets = new Map();
  for (const key of trigger.eligibleTargets) {
    const obj = objByKey.get(key);
    if (obj && !obj.userData?.locked && obj.visible !== false) allowedTargets.set(key, obj);
  }
  if (allowedTargets.size === 0) return { ok: true, status: 'SKIPPED_NO_DEFECT', baselineScorecard: B0, committedTxId: null };

  const anchor = captureCorrectionAnchor({ root, sceneManager, camera, engine, idRegistry });
  if (anchor.integrity.truncated) return { ok: true, status: 'SKIPPED_INCOMPLETE_MEASUREMENT', committedTxId: null };
  const beforeRequest = checkCancel();
  if (beforeRequest) return { ok: false, status: beforeRequest, committedTxId: null };
  let rawProposal;
  try {
    rawProposal = await Promise.race([cancelled, propose({
      baselineScorecard: B0,
      allowedTargetIds: [...allowedTargets.keys()],
      promptText,
      includeVisual: Boolean(includeVisual),
      signal,
      deadlineAt,
    })]);
  } catch (err) {
    const cErr = checkCancel();
    if (cErr || err?.code === 'E_ABORTED' || err?.code === 'E_CANCELLED' || err?.name === 'AbortError') {
      return { ok: false, status: cErr || 'ABORTED_STOP_OR_CLEAR', committedTxId: null };
    }
    if (err?.code === 'E_TIMEOUT') return { ok: false, status: 'ABORTED_TIMEOUT', committedTxId: null };
    return { ok: false, status: 'REJECTED_PROPOSAL_ERROR', error: err?.message || String(err), committedTxId: null };
  }
  const c1 = checkCancel();
  if (c1) return { ok: false, status: c1, committedTxId: null };
  const drift1 = anchor.checkDrift();
  if (drift1.drifted) return { ok: false, status: 'ABORTED_SCENE_CHANGED', reason: drift1.reason, committedTxId: null };

  const parsed = parseSelfCorrectionProposal(rawProposal);
  if (!parsed.ok) return { ok: false, status: 'REJECTED_INVALID_PROPOSAL', code: parsed.code, error: parsed.message, committedTxId: null };
  const validated = validateSelfCorrectionProposal(parsed.value, {
    allowedTargets, commandRegistry, defs, maxCalls: SELF_CORRECTION_MAX_TOOL_CALLS, maxArgBytes: SELF_CORRECTION_MAX_ARG_BYTES,
  });
  if (!validated.ok) return { ok: false, status: 'REJECTED_INVALID_PROPOSAL', code: validated.code, error: validated.message, committedTxId: null };
  if (validated.action === 'no_change') return { ok: true, status: 'NO_CHANGE', baselineScorecard: B0, rationale: validated.rationale, committedTxId: null };

  // Phase 2: Pure Synchronous Trial (0 await, 0 TX)
  const savedPositions = new Map();
  for (const step of validated.corrections) {
    const obj = allowedTargets.get(step.targetId);
    if (obj && !savedPositions.has(obj)) savedPositions.set(obj, [obj.position.x, obj.position.y, obj.position.z]);
  }
  let trialScorecard = null;
  let trialVerdict = null;
  try {
    for (const step of validated.corrections) {
      const obj = allowedTargets.get(step.targetId);
      obj.position.set(step.position[0], step.position[1], step.position[2]);
      obj.updateWorldMatrix(true, true);
    }
    trialScorecard = computeSceneQualityScorecardSync(root, scoreOpts);
    const trialIntegrity = captureTargetIntegritySnapshot(root, idRegistry);
    trialVerdict = evaluateCorrectionDelta(B0, trialScorecard, {
      integrityBefore: anchor.integrity,
      integrityAfter: trialIntegrity,
      allowedTargetKeys: new Set(allowedTargets.keys()),
      promptText,
      mode: 'objective_auto',
      requireStrictImprovement: true,
    });
  } finally {
    for (const [obj, pos] of savedPositions) {
      obj.position.set(pos[0], pos[1], pos[2]);
      obj.updateWorldMatrix(true, true);
    }
  }
  if (!trialVerdict?.accept) {
    return {
      ok: false,
      status: trialVerdict?.reason || 'REGRESSED_ROLLED_BACK',
      violations: trialVerdict?.violations || [],
      baselineScorecard: B0,
      candidateScorecard: trialScorecard,
      committedTxId: null,
    };
  }

  // Phase 3: Scoped Atomic Commit via Real Registry + TxManager
  const c2 = checkCancel();
  if (c2) return { ok: false, status: c2, committedTxId: null };
  const drift2 = anchor.checkDrift();
  if (drift2.drifted) return { ok: false, status: 'ABORTED_SCENE_CHANGED', reason: drift2.reason, committedTxId: null };

  const ownerToken = Symbol('self_correction:owner');
  const sessionToken = Symbol('self_correction:session');
  let outerTx;
  try {
    outerTx = agent._tx.begin('AI Self-Correction', {
      explicit: true, ownerToken, sessionToken, signal,
      sceneEpoch: sceneManager?._sceneEpoch ?? null, positionTargets: savedPositions,
    });
  } catch (txErr) {
    return { ok: false, status: txErr?.code === 'E_TX_CONFLICT' ? 'ABORTED_SCENE_CHANGED' : 'ABORTED_STOP_OR_CLEAR', error: txErr?.message || String(txErr), committedTxId: null };
  }

  const expectedPositions = new Map();
  try {
    for (const step of validated.corrections) {
      const cLoop = checkCancel();
      if (cLoop) throw Object.assign(new Error('Self-correction cancelled.'), { code: cLoop === 'ABORTED_TIMEOUT' ? 'E_TIMEOUT' : 'E_ABORTED' });
      const dBefore = anchor.checkDrift({ expectedPositions });
      if (dBefore.drifted) throw Object.assign(new Error(`External scene change (${dBefore.reason}).`), { code: 'E_SCENE_CHANGED' });
      const obj = allowedTargets.get(step.targetId);
      const execRes = await executor.execute({ tool: step.tool, args: step.args }, { signal, txContext: { ownerToken, sessionToken } });
      expectedPositions.set(obj.uuid, [...step.position]);
      if (!execRes?.ok) throw Object.assign(new Error(execRes?.error?.message || 'Tool execution failed.'), { code: execRes?.error?.code || 'E_TOOL' });
      const cAfter = checkCancel();
      if (cAfter) throw Object.assign(new Error('Self-correction cancelled.'), { code: cAfter === 'ABORTED_TIMEOUT' ? 'E_TIMEOUT' : 'E_ABORTED' });
      const dAfter = anchor.checkDrift({ expectedPositions });
      if (dAfter.drifted) throw Object.assign(new Error(`External scene change (${dAfter.reason}).`), { code: 'E_SCENE_CHANGED' });
    }
    const dFinal = anchor.checkDrift({ expectedPositions });
    if (dFinal.drifted) throw Object.assign(new Error(`External scene change (${dFinal.reason}).`), { code: 'E_SCENE_CHANGED' });

    const finalScorecard = computeSceneQualityScorecardSync(root, scoreOpts);
    const finalVerdict = evaluateCorrectionDelta(B0, finalScorecard, { promptText });
    if (!finalVerdict.accept || outerTx.positionEdits.length !== validated.corrections.length) {
      throw new Error('Correction no longer improves the scene.');
    }
    const stopped = checkCancel();
    if (stopped) throw Object.assign(new Error('Correction cancelled.'), { code: stopped === 'ABORTED_TIMEOUT' ? 'E_TIMEOUT' : 'E_ABORTED' });
    const commitRes = agent._tx.commit(outerTx.txId);
    return {
      ok: true,
      status: 'IMPROVED_ACCEPTED',
      committedTxId: commitRes?.txId || outerTx.txId,
      baselineScorecard: B0,
      finalScorecard,
      appliedCount: outerTx.positionEdits.length,
      rationale: validated.rationale,
    };
  } catch (err) {
    if (agent._tx.current === outerTx) agent._tx.rollback(outerTx.txId);
    const cancelledStatus = checkCancel();
    if (cancelledStatus) return { ok: false, status: cancelledStatus, committedTxId: null };
    const code = err?.code || '';
    const status = code === 'E_SCENE_CHANGED' || code === 'E_TX_CONFLICT'
      ? 'ABORTED_SCENE_CHANGED'
      : (code === 'E_TIMEOUT' ? 'ABORTED_TIMEOUT' : (code === 'E_ABORTED' || code === 'E_CANCELLED' ? 'ABORTED_STOP_OR_CLEAR' : 'REGRESSED_ROLLED_BACK'));
    return { ok: false, status, error: err?.message || String(err), baselineScorecard: B0, committedTxId: null };
  }
}

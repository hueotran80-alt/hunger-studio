import { takeApprovedRequest } from './voice-plan-executor.js';
/**
 * Track 4.8A/4.8B Voice Tool Dispatcher & Read-Only Scene Context Builder.
 *
 * - Default mode is strictly `'readonly'` (exact 6 tools, 100% compatible with Track 4.8A & M-48A-06/07).
 * - In `'actions'` mode (ONLY when user enabled Actions AND `copilot.settings.autoRunCode !== false`):
 *   - Tier 0 (read-only) & Tier 1 (scene.select, scene.focus) execute immediately (zero fake tx).
 *   - Tier 2 (mutations), Tier 3 (voice.undoLast), Tier 4 (destructive) NEVER execute on model call —
 *     they are staged into `VoicePlanManager` for Preview + explicit human confirmation (Decision 1A/2C/3B).
 *   - Approved steps execute via a dedicated `createRegistryToolExecutor` that NEVER triggers `window.confirm()`.
 *   - Tier 5 (exec, studio_call_tool, ui.*, cloud.*, export.*, video.*, assets.*, history.*, tx.*) ALWAYS blocked.
 */
import { resolveCopilotExecutionPolicy, isToolAllowedUnderPolicy } from '../execution-policy.js';
import { createRegistryToolExecutor } from '../registry-tool-executor.js';
import { extractSceneGraphSnapshot } from '../../core/scene-intelligence.js';
import { buildSceneDigest, formatSceneDigestForPrompt, fitLinesToBudget } from '../scene-digest.js';
import { redactSecrets } from '../secret-stream-redactor.js';
import {
  VOICE_READONLY_SPECS,
  VOICE_TOOL_SPECS,
  lookupVoiceToolSpec,
  classifyVoiceActionRisk,
  getGeminiVoiceDeclarations,
} from './voice-action-specs.js';

export { VOICE_TOOL_SPECS };
export const MAX_TOOL_RESPONSE_BYTES = 16_384;
const MAX_SEEN_CALL_IDS = 512;
const UTF8_ENCODER = new TextEncoder();

const SPEC_BY_GEMINI_NAME = new Map(VOICE_READONLY_SPECS.map((s) => [s.geminiName, s]));
const SPEC_BY_TOOL_ID = new Map(VOICE_READONLY_SPECS.map((s) => [s.toolId, s]));

function byteSize(value) {
  return UTF8_ENCODER.encode(JSON.stringify(value)).byteLength;
}

function sanitizeValue(val, secrets, depth = 0) {
  if (depth > 8) return { incomplete: true, reason: 'MAX_DEPTH' };
  if (typeof val === 'string') return redactSecrets(val, secrets);
  if (typeof val === 'number' || typeof val === 'boolean' || val === null) return val;
  if (Array.isArray(val)) return val.map((item) => sanitizeValue(item, secrets, depth + 1));
  if (typeof val === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(val)) {
      if (v === undefined || typeof v === 'function' || typeof v === 'symbol') continue;
      out[redactSecrets(k, secrets)] = sanitizeValue(v, secrets, depth + 1);
    }
    return out;
  }
  return String(val);
}

/**
 * Bounds a tool payload cleanly without injecting strings inside arrays (anti-F01 silent loss).
 * Explicitly surfaces `incomplete: true`, `truncated: true`, `truncationReasons`, and `omittedCounts`.
 */
export function serializeVoiceToolPayload(raw, { maxBytes = MAX_TOOL_RESPONSE_BYTES, secrets = [] } = {}) {
  const cleaned = sanitizeValue(raw, secrets);
  let size = 0;
  try { size = byteSize(cleaned); } catch { return { ok: false, error: { code: 'E_SERIALIZE', message: 'Tool result cannot be serialized.' } }; }
  if (size <= maxBytes) return cleaned;

  const result = {
    ...cleaned,
    incomplete: true,
    truncated: true,
    truncationReasons: [...new Set([...(Array.isArray(cleaned.truncationReasons) ? cleaned.truncationReasons : []), 'VOICE_PAYLOAD_BUDGET'])],
    omittedCounts: { ...cleaned.omittedCounts },
  };
  const container = result.data && typeof result.data === 'object' && !Array.isArray(result.data)
    ? result.data : result;
  const keys = Object.keys(container).filter((k) => Array.isArray(container[k]) && k !== 'truncationReasons');
  while (keys.length) {
    const key = keys.sort((a, b) => container[b].length - container[a].length)[0];
    const list = container[key];
    if (!list.length) break;
    const keep = Math.floor(list.length / 2);
    result.omittedCounts[key] = (result.omittedCounts[key] || 0) + list.length - keep;
    container[key] = list.slice(0, keep);
    if (byteSize(result) <= maxBytes) return result;
  }
  const summary = {
    incomplete: true,
    truncated: true,
    truncationReasons: ['VOICE_PAYLOAD_BUDGET'],
    omittedCounts: { payloadBytes: size },
  };
  if (cleaned && typeof cleaned === 'object') {
    for (const flag of ['ok', 'confidence', 'summary', 'supportSummary', 'camera']) {
      if (cleaned[flag] !== undefined && byteSize({ ...summary, [flag]: cleaned[flag] }) <= maxBytes) {
        summary[flag] = cleaned[flag];
      }
    }
  }
  return summary;
}

export function getGeminiReadOnlyDeclarations(commandRegistry = null, defs = null) {
  return getGeminiVoiceDeclarations({ commandRegistry, defs, mode: 'readonly' });
}

export function buildVoiceSceneContext({ studio = null, sceneManager = null, engine = null, agent = null, maxChars = 1400 } = {}) {
  try {
    const scope = typeof globalThis !== 'undefined' && globalThis.window ? globalThis.window : null;
    const sm = sceneManager || scope?.sceneManager || null;
    const eng = engine || scope?.engine || studio?.engine || null;
    const scene = sm?.scene || eng?.scene || studio?.scene || null;
    const idRegistry = agent?._identityLookup || scope?.agent?._identityLookup || null;
    const activeObj = typeof sm?.getActiveObject === 'function' ? sm.getActiveObject() : null;
    const selectedObjects = typeof sm?.getSelectedObjects === 'function'
      ? sm.getSelectedObjects().filter(Boolean)
      : (activeObj ? [activeObj] : []);
    const snapshot = scene
      ? extractSceneGraphSnapshot(scene, { idRegistry, maxNodes: 500, maxVertexEvaluations: 60000, maxInstanceEvaluations: 2048 })
      : null;
    const digest = buildSceneDigest(scene, { selectedObjects, activeObject: activeObj, snapshot, idRegistry, maxObjects: 18 });
    const extraCues = [];
    const cam = eng?.camera || null;
    if (cam?.position) {
      const p = [cam.position.x, cam.position.y, cam.position.z].map((v) => Math.round((Number(v) || 0) * 100) / 100);
      extraCues.push(`Active camera: ${cam.type || 'Camera'} pos=[${p.join(',')}]${cam.fov ? ` fov=${Math.round(cam.fov)}` : ''}`);
    }
    if (digest.isEmpty && sm?.objects?.size > 0) {
      return fitLinesToBudget([`Scene tracked objects (${sm.objects.size})`, ...extraCues], maxChars);
    }
    return formatSceneDigestForPrompt(digest, { maxChars, extraCues });
  } catch {
    return 'Scene digest unavailable.';
  }
}

export function createVoiceToolDispatcher({
  copilot = null,
  commandRegistry = null,
  agent = null,
  defs = null,
  executor = null,
  mode = 'readonly',
  planManager = null,
  getSecrets = () => [],
  getUndoSummary = () => null,
  onPlanStaged = null,
  timeoutMs = 20000,
} = {}) {
  const bridgeOrch = copilot?.__agentToolBridge?.orchestrator || null;
  const reg = commandRegistry || bridgeOrch?.commandRegistry || copilot?.commandRegistry || null;
  const ag = agent || (typeof window !== 'undefined' ? window.agent : null);
  const defsMap = defs instanceof Map ? defs : (copilot?.__agentToolBridge?.handle?.catalog?.defs || new Map());
  // IMPORTANT: Never reuse bridgeOrch.executor (js/app.js:753 binds window.confirm which freezes WebAudio/WS!).
  const resolvedExec = executor
    || (reg && typeof reg.invokeTool === 'function'
      ? createRegistryToolExecutor({
          commandRegistry: reg,
          agent: ag,
          defs: defsMap,
          timeoutMs,
          // Destructive execution in Voice ONLY succeeds when a trusted WeakMap proof is supplied;
          // agent-api.js:reqCtx.requireConfirm verifies and atomically consumes that proof.
          approve: ({ voiceApprovalProof }) => Boolean(voiceApprovalProof && voiceApprovalProof.kind === 'wbs_voice_approval'),
        })
      : null);

  let currentMode = mode === 'actions' ? 'actions' : 'readonly';
  const seenCallIds = new Set(); // Read-only & nav LRU (512); writes are tracked non-evicting in planManager!
  const seenQueue = [];
  const inFlight = new Map();

  const rememberReadCallId = (id) => {
    seenCallIds.add(id);
    seenQueue.push(id);
    if (seenQueue.length > MAX_SEEN_CALL_IDS) seenCallIds.delete(seenQueue.shift());
  };

  const buildResponse = (id, geminiName, payload) => ({
    id: String(id || ''),
    name: String(geminiName || ''),
    response: serializeVoiceToolPayload(payload, { secrets: getSecrets?.() || [] }),
  });

  function resolveEffectivePolicy() {
    if (currentMode !== 'actions') return resolveCopilotExecutionPolicy(copilot, { readOnly: true, autoRunCode: false });
    return resolveCopilotExecutionPolicy(copilot);
  }

  function validateAndMapArgs(spec, rawArgs) {
    const argObj = rawArgs === undefined || rawArgs === null ? {} : rawArgs;
    if (typeof argObj !== 'object' || Array.isArray(argObj)) {
      return { ok: false, error: { code: 'E_INVALID_ARG', message: 'Tool args must be a JSON object.' } };
    }
    const unexpected = Object.keys(argObj).filter((k) => !spec.allowedKeys.includes(k));
    if (unexpected.length > 0) {
      return { ok: false, error: { code: 'E_INVALID_ARG', message: `Unsupported argument(s): ${unexpected.join(', ')}.` } };
    }
    try {
      return { ok: true, mappedArgs: spec.mapArgs(argObj) };
    } catch (err) {
      return { ok: false, error: { code: err?.code || 'E_INVALID_ARG', message: err?.message || 'Invalid tool arguments.' } };
    }
  }

  async function runViaExecutor({ callId, toolId, args, execPolicy, readOnly, voiceApprovalProof = null, parentSignal = null, isStale = null }) {
    if (parentSignal?.aborted || isStale?.()) return { ok: false, cancelled: true, skipped: true };
    if (!resolvedExec || typeof resolvedExec.execute !== 'function') {
      return { ok: false, error: { code: 'E_UNSUPPORTED', message: 'CommandRegistry executor is not initialized.' } };
    }
    const controller = new AbortController();
    const onParentAbort = () => {
      try { controller.abort(parentSignal?.reason || Object.assign(new Error('Cancelled'), { code: 'E_ABORTED' })); } catch (_) {}
    };
    if (parentSignal) parentSignal.addEventListener('abort', onParentAbort, { once: true });
    inFlight.set(callId, controller);
    try {
      const result = await resolvedExec.execute(
        { tool: toolId, args },
        { signal: controller.signal, readOnly, execPolicy, ...(voiceApprovalProof ? { voiceApprovalProof } : {}) },
      );
      if (controller.signal.aborted || isStale?.()) {
        return { skipped: true, cancelled: true, ok: false, error: { code: 'E_CANCELLED', message: 'Tool call cancelled.' } };
      }
      if (!result || result.ok === false) {
        return { ok: false, error: result?.error || { code: 'E_TOOL', message: 'Tool execution failed.' } };
      }
      return { ok: true, data: result.data, ...(result.committedTxId ? { committedTxId: result.committedTxId } : {}) };
    } catch (err) {
      if (controller.signal.aborted || isStale?.()) {
        return { skipped: true, cancelled: true, ok: false, error: { code: 'E_CANCELLED', message: 'Tool call cancelled.' } };
      }
      return { ok: false, error: { code: err?.code || 'E_TOOL', message: err?.message || 'Tool execution error.' } };
    } finally {
      inFlight.delete(callId);
      if (parentSignal) parentSignal.removeEventListener('abort', onParentAbort);
    }
  }

  async function dispatchOne(call, { parentSignal = null, isStale = null, sessionId = 0 } = {}) {
    const callId = String(call?.id || '').trim();
    const geminiName = String(call?.name || '').trim();
    const rawArgs = call?.args;
    if (!callId) {
      return buildResponse('', geminiName, { ok: false, error: { code: 'E_INVALID_ARG', message: 'Missing function call id.' } });
    }
    if (seenCallIds.has(callId)) {
      return { skipped: true, duplicate: true, id: callId, name: geminiName };
    }
    if (planManager?.hasSeenWriteCallId?.(callId)) {
      return { skipped: true, duplicate: true, id: callId, name: geminiName };
    }
    if (isStale?.() || parentSignal?.aborted) {
      return buildResponse(callId, geminiName, { ok: false, error: { code: 'E_CANCELLED', message: 'Tool call cancelled before execution.' } });
    }

    // Strict Track 4.8A read-only path (preserves M-48A-06 anchor verbatim!)
    const activePolicy = resolveEffectivePolicy();
    if (currentMode !== 'actions' || activePolicy.readOnly) {
      rememberReadCallId(callId);
      const spec = SPEC_BY_GEMINI_NAME.get(geminiName) || SPEC_BY_TOOL_ID.get(geminiName);
      if (!spec) {
        return buildResponse(callId, geminiName, { ok: false, error: { code: 'E_PERMISSION', message: `Tool "${geminiName}" is not allowed in read-only Voice 4.8A.` } });
      }

      const roPolicy = resolveCopilotExecutionPolicy(copilot, { readOnly: true, autoRunCode: false });
      const policyCheck = isToolAllowedUnderPolicy(spec.toolId, roPolicy, defsMap.get(spec.toolId));
      if (!policyCheck.allowed) {
        return buildResponse(callId, geminiName, { ok: false, error: { code: 'E_PERMISSION', message: policyCheck.message } });
      }
      const mapped = validateAndMapArgs(spec, rawArgs);
      if (!mapped.ok) return buildResponse(callId, geminiName, { ok: false, error: mapped.error });
      const res = await runViaExecutor({ callId, toolId: spec.toolId, args: mapped.mappedArgs, execPolicy: roPolicy, readOnly: true, parentSignal, isStale });
      if (res.cancelled) return { skipped: true, cancelled: true, id: callId, name: geminiName, error: res.error };
      if (!res.ok) return buildResponse(callId, geminiName, { ok: false, error: res.error });
      return buildResponse(callId, geminiName, { ok: true, tool: spec.toolId, data: res.data });
    }

    // Track 4.8B Actions Mode (autoRunCode !== false verified above!)
    const spec = lookupVoiceToolSpec(geminiName);
    if (!spec) {
      return buildResponse(callId, geminiName, { ok: false, error: { code: 'E_PERMISSION', message: `Tool "${geminiName}" is forbidden in Voice Actions 4.8B.` } });
    }
    if (spec.toolId !== 'voice.undoLast') {
      const policyCheck = isToolAllowedUnderPolicy(spec.toolId, activePolicy, defsMap.get(spec.toolId));
      if (!policyCheck.allowed) {
        return buildResponse(callId, geminiName, { ok: false, error: { code: 'E_PERMISSION', message: policyCheck.message } });
      }
    }
    const mapped = validateAndMapArgs(spec, rawArgs);
    if (!mapped.ok) return buildResponse(callId, geminiName, { ok: false, error: mapped.error });

    const risk = classifyVoiceActionRisk(spec, mapped.mappedArgs);

    // Tier 0 (Read-Only) & Tier 1 (Navigation/Selection): immediate execution, zero fake tx
    if (!risk.requiresApproval) {
      rememberReadCallId(callId);
      const isRo = risk.tier === 'readonly';
      const stepPolicy = isRo ? resolveCopilotExecutionPolicy(copilot, { readOnly: true, autoRunCode: false }) : activePolicy;
      const res = await runViaExecutor({ callId, toolId: spec.toolId, args: mapped.mappedArgs, execPolicy: stepPolicy, readOnly: isRo, parentSignal, isStale });
      if (res.cancelled) return { skipped: true, cancelled: true, id: callId, name: geminiName, error: res.error };
      if (!res.ok) return buildResponse(callId, geminiName, { ok: false, error: res.error });
      return buildResponse(callId, geminiName, { ok: true, tool: spec.toolId, data: res.data });
    }

    // Tier 2/3/4 (Decision 1A): NEVER execute immediately — stage into VoicePlanManager for preview + human confirmation!
    if (!planManager) {
      return buildResponse(callId, geminiName, { ok: false, error: { code: 'E_APPROVAL_REQUIRED', message: 'Human confirmation manager is required for all scene changes.' } });
    }
    if (spec.toolId === 'voice.undoLast') {
      const undoSummary = getUndoSummary?.();
      if (!undoSummary) {
        return buildResponse(callId, geminiName, { ok: false, error: { code: 'E_NOTHING_TO_UNDO', message: 'Không có lượt thao tác Voice nào để hoàn tác.' } });
      }
    }
    const sm = reg?.sceneManager || ag?._tx?.ctx?.sceneManager || (typeof window !== 'undefined' ? window.sceneManager : null);
    const staged = planManager.stageStep({
      sessionId,
      callId,
      spec,
      risk,
      mappedArgs: mapped.mappedArgs,
      sceneManager: sm,
      agent: ag,
      undoSummary: spec.toolId === 'voice.undoLast' ? getUndoSummary?.() : null,
    });
    if (!staged.ok) {
      if (staged.duplicate) return { skipped: true, duplicate: true, id: callId, name: geminiName };
      return buildResponse(callId, geminiName, { ok: false, error: { code: staged.code || 'E_PLAN_FAILED', message: staged.message || 'Không thể lập kế hoạch bước này.' } });
    }
    const preview = onPlanStaged?.(staged) || null;
    return buildResponse(callId, geminiName, {
      ok: false,
      executed: false,
      status: risk.requiresSeparateDestructive ? 'staged_destructive_pending_approval' : 'staged_in_plan',
      code: 'E_APPROVAL_REQUIRED',
      planId: staged.plan.planId,
      revision: staged.plan.revision,
      stepIndex: staged.step.stepIndex,
      stepCount: staged.plan.steps.length,
      ...(staged.stepRef ? { stepRef: staged.stepRef } : {}),
      requiresSeparateDestructive: Boolean(risk.requiresSeparateDestructive),
      requiresUiOnly: Boolean(risk.requiresUiOnly),
      previewKind: preview?.precision || 'summary_only',
      message: risk.requiresUiOnly
        ? 'Staged clear-scene action (NOT executed). Present warning and ask user to click the Confirm button on UI.'
        : (risk.requiresSeparateDestructive
          ? `Staged destructive step ${staged.step.stepIndex} (NOT executed). Present plan and wait for explicit confirmation.`
          : `Step ${staged.step.stepIndex} staged in previewed plan (NOT executed). Add dependent steps${staged.stepRef ? ` using "${staged.stepRef}"` : ''} now or present the plan and ask user to confirm once.`),
    });
  }

  async function executeApprovedStep(request) {
    if (!takeApprovedRequest(request)) return { ok: false, error: { code: 'E_APPROVAL_REQUIRED' } };
    const { step, resolvedArgs, execPolicy, voiceApprovalProof = null, parentSignal, isStale } = request;
    if (!execPolicy || execPolicy.readOnly || currentMode !== 'actions') {
      return { ok: false, error: { code: 'E_PERMISSION', message: 'Actions mode is disabled.' } };
    }
    return runViaExecutor({
      callId: `${step.callId}:exec`,
      toolId: step.toolId,
      args: resolvedArgs,
      execPolicy,
      readOnly: false,
      voiceApprovalProof,
      parentSignal,
      isStale,
    });
  }

  return {
    get mode() { return currentMode; },
    setMode(next) { currentMode = next === 'actions' ? 'actions' : 'readonly'; },
    getDeclarations: () => getGeminiVoiceDeclarations({
      commandRegistry: reg,
      defs: defsMap,
      mode: currentMode,
      execPolicy: resolveEffectivePolicy(),
      explicitBlocking: currentMode === 'actions',
    }),
    dispatchOne,
    executeApprovedStep,
    cancelCallIds(ids = []) {
      let cancelled = 0;
      for (const rawId of ids || []) {
        const id = String(rawId || '').trim();
        for (const key of [id, `${id}:exec`]) {
          const ctrl = inFlight.get(key);
          if (ctrl && !ctrl.signal.aborted) {
            ctrl.abort(Object.assign(new Error('Cancelled by toolCallCancellation'), { code: 'E_ABORTED' }));
            cancelled += 1;
          }
        }
      }
      return cancelled;
    },
    cancelAll() {
      let cancelled = 0;
      for (const ctrl of [...inFlight.values()]) {
        if (!ctrl.signal.aborted) {
          ctrl.abort(Object.assign(new Error('Cancelled by voice stop/end'), { code: 'E_ABORTED' }));
          cancelled += 1;
        }
      }
      return cancelled;
    },
    resetSession() {
      this.cancelAll();
      seenCallIds.clear();
      seenQueue.length = 0;
    },
    get inFlightCount() { return inFlight.size; },
    hasSeenCallId(id) {
      const clean = String(id || '').trim();
      return seenCallIds.has(clean) || Boolean(planManager?.hasSeenWriteCallId?.(clean));
    },
  };
}

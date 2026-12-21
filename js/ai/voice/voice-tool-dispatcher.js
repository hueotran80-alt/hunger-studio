/**
 * Track 4.8A Read-Only Voice Tool Dispatcher & Scene Context Builder.
 * Strictly read-only: exposes ONLY 6 curated read/analysis tools mapped deterministically
 * to CommandRegistry via `createRegistryToolExecutor()` (reusing existing orchestrator
 * executor when present, ZERO second LLM hop, ZERO mutation/undo/exec/studio_call_tool).
 */

import { resolveCopilotExecutionPolicy, isToolAllowedUnderPolicy } from '../execution-policy.js';
import { createRegistryToolExecutor } from '../registry-tool-executor.js';
import { extractSceneGraphSnapshot } from '../../core/scene-intelligence.js';
import { buildSceneDigest, formatSceneDigestForPrompt, fitLinesToBudget } from '../scene-digest.js';
import { redactSecrets } from '../secret-stream-redactor.js';

export const MAX_TOOL_RESPONSE_BYTES = 16_384;
const MAX_SEEN_CALL_IDS = 512;
const UTF8_ENCODER = new TextEncoder();

export const VOICE_TOOL_SPECS = Object.freeze([
  Object.freeze({
    geminiName: 'scene_info',
    toolId: 'scene.info',
    description: 'Read geometry, bounds, materials, bones, and morph targets for one scene object by its valid agentId (read-only).',
    parameters: {
      type: 'OBJECT',
      properties: {
        agentId: { type: 'STRING', description: 'Stable agentId from scene context or scene_find.' },
      },
      required: ['agentId'],
    },
    allowedKeys: ['agentId'],
    mapArgs: (a) => {
      if (typeof a.agentId !== 'string' || !a.agentId.trim()) throw argErr('agentId must be a non-empty string.');
      return [a.agentId.trim()];
    },
  }),
  Object.freeze({
    geminiName: 'scene_find',
    toolId: 'scene.find',
    description: 'Find live scene objects by case-insensitive name substring, agentId, exact Three.js type, tag, or material name (read-only).',
    parameters: {
      type: 'OBJECT',
      properties: {
        name: { type: 'STRING', description: 'Case-insensitive name substring.' },
        agentId: { type: 'STRING', description: 'Exact object agentId.' },
        type: { type: 'STRING', description: 'Exact Three.js type (e.g. Mesh, Group).' },
        tag: { type: 'STRING', description: 'Single user tag.' },
        materialName: { type: 'STRING', description: 'Exact material name.' },
      },
    },
    allowedKeys: ['name', 'agentId', 'type', 'tag', 'materialName'],
    mapArgs: (a) => {
      const q = {};
      for (const k of ['name', 'agentId', 'type', 'tag', 'materialName']) {
        if (a[k] !== undefined && a[k] !== null && a[k] !== '') {
          if (typeof a[k] !== 'string') throw argErr(`${k} must be a string.`);
          q[k] = a[k].trim();
        }
      }
      return [q];
    },
  }),
  Object.freeze({
    geminiName: 'diag_intel',
    toolId: 'diag.intel',
    description: 'Analyze overall scene budget, transforms, spatial alerts, and framing summary (read-only). Report approx/incomplete/insufficient_data honestly.',
    parameters: {
      type: 'OBJECT',
      properties: {
        tier: { type: 'STRING', description: 'Budget tier (e.g. hero, architecture, mobile, prop).' },
        cameraId: { type: 'STRING', description: 'Optional scene camera agentId; omit for active viewport camera.' },
        onlyVisible: { type: 'BOOLEAN', description: 'Only inspect visible nodes.' },
        topAnomalies: { type: 'INTEGER', description: 'Maximum anomalies returned (1..50).' },
      },
    },
    allowedKeys: ['tier', 'onlyVisible', 'groundY', 'cameraId', 'topAnomalies', 'maxNodes', 'maxDepth'],
    mapArgs: (a) => [pickCleanOpts(a, ['tier', 'onlyVisible', 'groundY', 'cameraId', 'topAnomalies', 'maxNodes', 'maxDepth'])],
  }),
  Object.freeze({
    geminiName: 'diag_spatial',
    toolId: 'diag.spatial',
    description: 'Check floating/sunk support, overlaps, interpenetration, coplanar z-fighting, neighbors, and symmetry (read-only). Report exact/approx/insufficient_data honestly.',
    parameters: {
      type: 'OBJECT',
      properties: {
        targetId: { type: 'STRING', description: 'Optional target object agentId.' },
        onlyVisible: { type: 'BOOLEAN', description: 'Only inspect visible objects.' },
        groundY: { type: 'NUMBER', description: 'Reference ground height (default 0).' },
        maxPairs: { type: 'INTEGER', description: 'Maximum pair relations (1..50).' },
        includeNeighbors: { type: 'BOOLEAN', description: 'Include nearest neighbors.' },
        includeSymmetry: { type: 'BOOLEAN', description: 'Include symmetry pairs.' },
      },
    },
    allowedKeys: ['targetId', 'onlyVisible', 'groundY', 'contactTolerance', 'coplanarTolerance', 'penetrationTolerance', 'maxPairs', 'includeNeighbors', 'includeSymmetry', 'maxNodes', 'maxDepth'],
    mapArgs: (a) => {
      const opts = pickCleanOpts(a, ['targetId', 'onlyVisible', 'groundY', 'contactTolerance', 'coplanarTolerance', 'penetrationTolerance', 'maxPairs', 'includeNeighbors', 'includeSymmetry', 'maxNodes', 'maxDepth']);
      if (opts.maxPairs !== undefined) opts.maxPairs = Math.min(50, Math.max(1, Math.round(Number(opts.maxPairs) || 20)));
      return [opts];
    },
  }),
  Object.freeze({
    geminiName: 'diag_framing',
    toolId: 'diag.framing',
    description: 'Check whether scene objects are framed, clipped, or occluded from a camera (read-only). Report approx/incomplete/insufficient_data honestly.',
    parameters: {
      type: 'OBJECT',
      properties: {
        cameraId: { type: 'STRING', description: 'Optional scene camera agentId; omit for active viewport camera.' },
        targetIds: { type: 'ARRAY', items: { type: 'STRING' }, description: 'Optional mesh agentIds to inspect.' },
        onlyVisible: { type: 'BOOLEAN', description: 'Only inspect visible objects.' },
        maxObjects: { type: 'INTEGER', description: 'Maximum target objects (1..100).' },
      },
    },
    allowedKeys: ['cameraId', 'targetIds', 'onlyVisible', 'maxObjects', 'maxDepth'],
    mapArgs: (a) => {
      const cameraId = typeof a.cameraId === 'string' && a.cameraId.trim() ? a.cameraId.trim() : null;
      const opts = pickCleanOpts(a, ['targetIds', 'onlyVisible', 'maxObjects', 'maxDepth']);
      if (opts.targetIds !== undefined) {
        if (!Array.isArray(opts.targetIds) || !opts.targetIds.every((id) => typeof id === 'string' && id.trim())) {
          throw argErr('targetIds must be an array of non-empty strings.');
        }
        opts.targetIds = opts.targetIds.map((id) => id.trim());
      }
      return [cameraId, opts];
    },
  }),
  Object.freeze({
    geminiName: 'docs_search',
    toolId: 'docs.search',
    description: 'Search Studio tool documentation by keyword (read-only).',
    parameters: {
      type: 'OBJECT',
      properties: {
        query: { type: 'STRING', description: 'Keyword to search.' },
      },
      required: ['query'],
    },
    allowedKeys: ['query'],
    mapArgs: (a) => {
      if (typeof a.query !== 'string' || !a.query.trim()) throw argErr('query must be a non-empty string.');
      return [a.query.trim()];
    },
  }),
]);

const SPEC_BY_GEMINI_NAME = new Map(VOICE_TOOL_SPECS.map((s) => [s.geminiName, s]));
const SPEC_BY_TOOL_ID = new Map(VOICE_TOOL_SPECS.map((s) => [s.toolId, s]));

function argErr(message) {
  return Object.assign(new Error(message), { code: 'E_INVALID_ARG' });
}

function pickCleanOpts(obj, keys) {
  const out = {};
  for (const k of keys) {
    if (obj[k] !== undefined && obj[k] !== null) out[k] = obj[k];
  }
  return out;
}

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

  // Actual registry responses wrap arrays under data, including data itself for scene.find.
  const result = { ...cleaned, incomplete: true, truncated: true,
    truncationReasons: [...new Set([...(Array.isArray(cleaned.truncationReasons) ? cleaned.truncationReasons : []), 'VOICE_PAYLOAD_BUDGET'])],
    omittedCounts: { ...cleaned.omittedCounts },
  };
  const container = result.data && typeof result.data === 'object' && !Array.isArray(result.data)
    ? result.data : result;
  const keys = Object.keys(container).filter(k => Array.isArray(container[k]) && k !== 'truncationReasons');
  while (keys.length) {
    const key = keys.sort((a,b) => container[b].length - container[a].length)[0];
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
  const roPolicy = resolveCopilotExecutionPolicy(null, { readOnly: true, autoRunCode: false });
  const out = [];
  for (const spec of VOICE_TOOL_SPECS) {
    if (commandRegistry && typeof commandRegistry.getTool === 'function') {
      const regTool = commandRegistry.getTool(spec.toolId);
      if (!regTool || regTool.public !== true || regTool.readOnly !== true || regTool.destructive === true) continue;
    }
    const def = defs instanceof Map ? defs.get(spec.toolId) : null;
    if (!isToolAllowedUnderPolicy(spec.toolId, roPolicy, def).allowed) continue;
    out.push({
      name: spec.geminiName,
      description: spec.description,
      parameters: spec.parameters,
    });
  }
  return out;
}

/**
 * Builds compact, strictly read-only scene grounding for Live Voice setup/turn updates.
 * Never enumerates `agent._identityLookup` (lookup via `.get(id)` only), never calls `assign()`.
 */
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
    const digest = buildSceneDigest(scene, {
      selectedObjects,
      activeObject: activeObj,
      snapshot,
      idRegistry,
      maxObjects: 18,
    });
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
  getSecrets = () => [],
  timeoutMs = 15000,
} = {}) {
  const bridgeOrch = copilot?.__agentToolBridge?.orchestrator || null;
  const reg = commandRegistry || bridgeOrch?.commandRegistry || copilot?.commandRegistry || null;
  const ag = agent || (typeof window !== 'undefined' ? window.agent : null);
  const defsMap = defs instanceof Map ? defs : (copilot?.__agentToolBridge?.handle?.catalog?.defs || new Map());
  const resolvedExec = executor
    || bridgeOrch?.executor
    || (reg && typeof reg.invokeTool === 'function'
      ? createRegistryToolExecutor({ commandRegistry: reg, agent: ag, defs: defsMap, timeoutMs })
      : null);

  const seenCallIds = new Set();
  const seenQueue = [];
  const inFlight = new Map(); // callId -> AbortController

  const rememberCallId = (id) => {
    seenCallIds.add(id);
    seenQueue.push(id);
    if (seenQueue.length > MAX_SEEN_CALL_IDS) {
      seenCallIds.delete(seenQueue.shift());
    }
  };

  const buildResponse = (id, geminiName, payload) => ({
    id: String(id || ''),
    name: String(geminiName || ''),
    response: serializeVoiceToolPayload(payload, { secrets: getSecrets?.() || [] }),
  });

  async function dispatchOne(call, { parentSignal = null, isStale = null } = {}) {
    const callId = String(call?.id || '').trim();
    const geminiName = String(call?.name || '').trim();
    const rawArgs = call?.args;
    if (!callId) {
      return buildResponse('', geminiName, { ok: false, error: { code: 'E_INVALID_ARG', message: 'Missing function call id.' } });
    }
    if (seenCallIds.has(callId)) {
      return { skipped: true, duplicate: true, id: callId, name: geminiName };
    }
    rememberCallId(callId);

    if (isStale?.() || parentSignal?.aborted) {
      return buildResponse(callId, geminiName, { ok: false, error: { code: 'E_CANCELLED', message: 'Tool call cancelled before execution.' } });
    }

    const spec = SPEC_BY_GEMINI_NAME.get(geminiName) || SPEC_BY_TOOL_ID.get(geminiName);
    if (!spec) {
      return buildResponse(callId, geminiName, { ok: false, error: { code: 'E_PERMISSION', message: `Tool "${geminiName}" is not allowed in read-only Voice 4.8A.` } });
    }

    const roPolicy = resolveCopilotExecutionPolicy(copilot, { readOnly: true, autoRunCode: false });
    const policyCheck = isToolAllowedUnderPolicy(spec.toolId, roPolicy, defsMap.get(spec.toolId));
    if (!policyCheck.allowed) {
      return buildResponse(callId, geminiName, { ok: false, error: { code: 'E_PERMISSION', message: policyCheck.message } });
    }
    if (!resolvedExec || typeof resolvedExec.execute !== 'function') {
      return buildResponse(callId, geminiName, { ok: false, error: { code: 'E_UNSUPPORTED', message: 'CommandRegistry executor is not initialized.' } });
    }

    const argObj = rawArgs === undefined || rawArgs === null ? {} : rawArgs;
    if (typeof argObj !== 'object' || Array.isArray(argObj)) {
      return buildResponse(callId, geminiName, { ok: false, error: { code: 'E_INVALID_ARG', message: 'Tool args must be a JSON object.' } });
    }
    const unexpected = Object.keys(argObj).filter((k) => !spec.allowedKeys.includes(k));
    if (unexpected.length > 0) {
      return buildResponse(callId, geminiName, { ok: false, error: { code: 'E_INVALID_ARG', message: `Unsupported argument(s): ${unexpected.join(', ')}.` } });
    }

    let mappedArgs;
    try {
      mappedArgs = spec.mapArgs(argObj);
    } catch (err) {
      return buildResponse(callId, geminiName, { ok: false, error: { code: err?.code || 'E_INVALID_ARG', message: err?.message || 'Invalid tool arguments.' } });
    }

    const controller = new AbortController();
    const onParentAbort = () => {
      try { controller.abort(parentSignal?.reason || Object.assign(new Error('Cancelled'), { code: 'E_ABORTED' })); } catch (_) {}
    };
    if (parentSignal) parentSignal.addEventListener('abort', onParentAbort, { once: true });
    inFlight.set(callId, controller);

    try {
      const result = await resolvedExec.execute(
        { tool: spec.toolId, args: mappedArgs },
        { signal: controller.signal, readOnly: true, execPolicy: roPolicy },
      );
      if (controller.signal.aborted || isStale?.()) {
        return { skipped: true, cancelled: true, id: callId, name: geminiName, error: { code: 'E_CANCELLED', message: 'Tool call cancelled.' } };
      }
      if (!result || result.ok === false) {
        return buildResponse(callId, geminiName, {
          ok: false,
          error: result?.error || { code: 'E_TOOL', message: 'Read-only query failed.' },
        });
      }
      return buildResponse(callId, geminiName, { ok: true, tool: spec.toolId, data: result.data });
    } catch (err) {
      if (controller.signal.aborted || isStale?.()) {
        return { skipped: true, cancelled: true, id: callId, name: geminiName, error: { code: 'E_CANCELLED', message: 'Tool call cancelled.' } };
      }
      return buildResponse(callId, geminiName, { ok: false, error: { code: err?.code || 'E_TOOL', message: err?.message || 'Tool execution error.' } });
    } finally {
      inFlight.delete(callId);
      if (parentSignal) parentSignal.removeEventListener('abort', onParentAbort);
    }
  }

  return {
    getDeclarations: () => getGeminiReadOnlyDeclarations(reg, defsMap),
    dispatchOne,
    cancelCallIds(ids = []) {
      let cancelled = 0;
      for (const rawId of ids || []) {
        const id = String(rawId || '').trim();
        const ctrl = inFlight.get(id);
        if (ctrl && !ctrl.signal.aborted) {
          ctrl.abort(Object.assign(new Error('Cancelled by toolCallCancellation'), { code: 'E_ABORTED' }));
          cancelled += 1;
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
    hasSeenCallId(id) { return seenCallIds.has(String(id || '').trim()); },
  };
}

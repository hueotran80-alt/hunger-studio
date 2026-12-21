import { runSceneWork } from '../core/scene-work.js';
/**
 * @file agent-scene-intel.js
 * @description Read-only AgentAPI domain adapter for Track 4.7 Scene Intelligence:
 * `diag.intel`, `diag.spatial`, and `diag.framing`.
 * Strictly zero-mutation: never calls `ctx.ids.assign()` or `reqCtx.node()`
 * (uses `resolveReadOnlyIdentity` directly so unassigned/duplicate/deleted objects never mutate scene).
 */
import { AgentError } from './agent-core.js';
import {
  invalidArg, requireObject, requireString, requireBool,
  requireStrictInt, requireFiniteNum, requireEnum, normalizeDomainError,
} from './agent-validators.js';
import { SCENE_BUDGET_TIERS } from '../core/scene-budget.js';
import { extractSceneGraphSnapshotSteps, analyzeSceneIntelligenceSteps } from '../core/scene-intelligence.js';
import { analyzeSceneSpatialGraphSteps } from '../core/scene-spatial-analysis.js';
import { analyzeCameraFramingSteps } from '../core/scene-camera-intelligence.js';

const BUDGET_TIERS = Object.freeze(Object.keys(SCENE_BUDGET_TIERS));
const INTEL_KEYS = Object.freeze([
  'tier', 'onlyVisible', 'groundY', 'contactTolerance', 'coplanarTolerance',
  'cameraId', 'viewport', 'topAnomalies', 'maxNodes', 'maxDepth',
  'maxBroadphaseComparisons', 'maxTriangleEvaluations', 'maxInstanceEvaluations',
]);
const SPATIAL_KEYS = Object.freeze([
  'targetId', 'onlyVisible', 'groundY', 'contactTolerance', 'coplanarTolerance',
  'penetrationTolerance', 'minCoplanarArea', 'maxPairs', 'includeNeighbors',
  'includeSymmetry', 'maxNodes', 'maxDepth', 'maxBroadphaseComparisons',
  'maxTriangleEvaluations', 'maxInstanceEvaluations',
]);
const FRAMING_KEYS = Object.freeze([
  'targetIds', 'onlyVisible', 'viewport', 'maxObjects', 'maxDepth', 'maxTriangleEvaluations',
]);

function assertAllowedKeys(obj, allowed, toolId) {
  const bad = Object.keys(obj).filter((k) => !allowed.includes(k));
  if (bad.length > 0) invalidArg(`Unsupported option key(s): ${bad.join(', ')}.`, toolId);
}

function validateViewportOption(raw, toolId) {
  if (raw === undefined || raw === null) return null;
  const vp = requireObject(raw, 'viewport', toolId);
  assertAllowedKeys(vp, ['width', 'height'], toolId);
  return {
    width: requireStrictInt(vp.width, 'viewport.width', 1, 16384, toolId),
    height: requireStrictInt(vp.height, 'viewport.height', 1, 16384, toolId),
  };
}

function validateOptionalCameraId(raw, toolId) {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'string') invalidArg('cameraId must be a string or null.', toolId);
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function validateTargetIds(raw, toolId) {
  if (raw === undefined || raw === null) return null;
  if (!Array.isArray(raw)) invalidArg('targetIds must be an array of non-empty strings.', toolId);
  const out = [];
  for (const item of raw) {
    out.push(requireString(item, 'targetIds[]', toolId));
  }
  return out.length > 0 ? out : null;
}

function getAnalysisRoot(reqCtx) {
  return reqCtx.sceneManager?.scene || reqCtx.engine?.scene || reqCtx.sceneManager?.rootContainer || null;
}

function detectViewportFromEngine(reqCtx) {
  const dom = reqCtx.engine?.renderer?.domElement;
  if (!dom) return null;
  const w = Number(dom.clientWidth || dom.width || 0);
  const h = Number(dom.clientHeight || dom.height || 0);
  if (w > 0 && h > 0) return { width: Math.round(w), height: Math.round(h) };
  return null;
}

function findSnapshotEntryByAgentId(snapshot, id, toolId) {
  const matches = snapshot.nodes.filter((e) => e.agentId === id);
  if (matches.length === 1) return matches[0];
  if (matches.length > 1) {
    throw new AgentError('E_TX_CONFLICT', `Ambiguous agentId '${id}' matches multiple live objects.`, '', toolId);
  }
  const conflicts = snapshot.nodes.filter((e) => e.conflictingAgentId === id);
  if (conflicts.length > 0) {
    throw new AgentError('E_TX_CONFLICT', `AgentId '${id}' has duplicate ownership conflict in live scene.`, '', toolId);
  }
  if (snapshot.workStats.truncationReasons.some(r => r === 'MAX_NODES' || r === 'MAX_DEPTH')) {
    throw new AgentError('E_TOO_LARGE', 'Target lookup incomplete within scene traversal limits.', '', toolId);
  }
  throw new AgentError('E_NOT_FOUND', `Object '${id}' is not in the live scene.`, 'Inspect scene objects first.', toolId);
}

/**
 * Resolves camera strictly read-only without mutating camera/scene/IdRegistry.
 */
function resolveAnalysisCameraReadOnly(reqCtx, snapshot, rawCameraId, toolId) {
  const cm = reqCtx.app?.cameraManager || reqCtx.engine?.cameraManager || (typeof window !== 'undefined' ? window.cameraManager : null);
  const cameraId = validateOptionalCameraId(rawCameraId, toolId);
  if (!cameraId) {
    const activeCamObj = cm?.lookingThrough || null;
    const camEntry = activeCamObj ? cm?.getCameraEntry?.(activeCamObj) : null;
    const camera = camEntry?.camera || reqCtx.engine?.camera || cm?.getActiveCamera?.() || null;
    const entry = camEntry?.group ? snapshot.entryByNode.get(camEntry.group) : (camera ? snapshot.entryByNode.get(camera) : null);
    return {
      camera,
      cameraAgentId: entry?.agentId || null,
      cameraSource: camEntry?.camera ? 'scene_camera' : 'viewport',
    };
  }
  const targetEntry = findSnapshotEntryByAgentId(snapshot, cameraId, toolId);
  const targetObj = targetEntry.rawObject;
  const cmEntry = cm?.getCameraEntry?.(targetObj);
  if (cmEntry?.camera) {
    return {
      camera: cmEntry.camera,
      cameraAgentId: targetEntry.agentId,
      cameraSource: 'scene_camera',
    };
  }
  if (targetObj?.isCamera) {
    return {
      camera: targetObj,
      cameraAgentId: targetEntry.agentId,
      cameraSource: 'camera_node',
    };
  }
  throw new AgentError(
    'E_INVALID_ARG',
    `Object '${cameraId}' is not a scene camera.`,
    'Use agent.camera.list() to inspect scene cameras.',
    toolId,
  );
}

function buildBudgetOptions(opts, toolId) {
  const out = {};
  if (opts.onlyVisible !== undefined) out.onlyVisible = requireBool(opts.onlyVisible, 'onlyVisible', toolId);
  if (opts.maxNodes !== undefined) out.maxNodes = requireStrictInt(opts.maxNodes, 'maxNodes', 1, 10000, toolId);
  if (opts.maxDepth !== undefined) out.maxDepth = requireStrictInt(opts.maxDepth, 'maxDepth', 1, 10000, toolId);
  if (opts.maxBroadphaseComparisons !== undefined) {
    out.maxBroadphaseComparisons = requireStrictInt(opts.maxBroadphaseComparisons, 'maxBroadphaseComparisons', 1, 500000, toolId);
  }
  if (opts.maxTriangleEvaluations !== undefined) {
    out.maxTriangleEvaluations = requireStrictInt(opts.maxTriangleEvaluations, 'maxTriangleEvaluations', 1, 2000000, toolId);
  }
  if (opts.maxInstanceEvaluations !== undefined) {
    out.maxInstanceEvaluations = requireStrictInt(opts.maxInstanceEvaluations, 'maxInstanceEvaluations', 1, 250000, toolId);
  }
  return out;
}

export function createSceneIntelTools() {
  const diag = {
    intel: async (reqCtx, options = {}) => {
      const toolId = 'diag.intel';
      try {
        const opts = requireObject(options, 'options', toolId);
        assertAllowedKeys(opts, INTEL_KEYS, toolId);
        const tier = requireEnum(opts.tier, BUDGET_TIERS, 'tier', toolId, 'architecture');
        const groundY = opts.groundY === undefined ? 0 : requireFiniteNum(opts.groundY, 'groundY', -1e6, 1e6, toolId);
        const contactTolerance = opts.contactTolerance === undefined ? 0.02 : requireFiniteNum(opts.contactTolerance, 'contactTolerance', 0.0005, 5, toolId);
        const coplanarTolerance = opts.coplanarTolerance === undefined ? 0.004 : requireFiniteNum(opts.coplanarTolerance, 'coplanarTolerance', 0.0002, 0.2, toolId);
        const topAnomalies = requireStrictInt(opts.topAnomalies, 'topAnomalies', 1, 100, toolId, 15);
        const viewport = validateViewportOption(opts.viewport, toolId) || detectViewportFromEngine(reqCtx);
        const budgetOpts = buildBudgetOptions(opts, toolId);
        reqCtx.assertActive?.();

        const root = getAnalysisRoot(reqCtx);
        const idRegistry = reqCtx.ids || null;
        const snapshot = await runSceneWork(extractSceneGraphSnapshotSteps(root, {
          ...budgetOpts,
          idRegistry,
          signal: reqCtx.execCtx?.signal || null,
        }), reqCtx);
        const cam = resolveAnalysisCameraReadOnly(reqCtx, snapshot, opts.cameraId, toolId);
        const result = await runSceneWork(analyzeSceneIntelligenceSteps(root, {
          snapshot,
          ...budgetOpts,
          tier,
          groundY,
          contactTolerance,
          coplanarTolerance,
          topAnomalies,
          camera: cam.camera,
          viewport,
          idRegistry,
          renderer: reqCtx.engine?.renderer || null,
          signal: reqCtx.execCtx?.signal || null,
        }), reqCtx);
        return {
          ...result,
          camera: { cameraAgentId: cam.cameraAgentId, source: cam.cameraSource, viewportKnown: Boolean(viewport) },
        };
      } catch (err) {
        throw normalizeDomainError(err, reqCtx, 'E_DIAG_OP', toolId);
      }
    },

    spatial: async (reqCtx, options = {}) => {
      const toolId = 'diag.spatial';
      try {
        const opts = requireObject(options, 'options', toolId);
        assertAllowedKeys(opts, SPATIAL_KEYS, toolId);
        const groundY = opts.groundY === undefined ? 0 : requireFiniteNum(opts.groundY, 'groundY', -1e6, 1e6, toolId);
        const contactTolerance = opts.contactTolerance === undefined ? 0.02 : requireFiniteNum(opts.contactTolerance, 'contactTolerance', 0.0005, 5, toolId);
        const coplanarTolerance = opts.coplanarTolerance === undefined ? 0.004 : requireFiniteNum(opts.coplanarTolerance, 'coplanarTolerance', 0.0002, 0.2, toolId);
        const penetrationTolerance = opts.penetrationTolerance === undefined ? 0.005 : requireFiniteNum(opts.penetrationTolerance, 'penetrationTolerance', 0.0005, 1, toolId);
        const minCoplanarArea = opts.minCoplanarArea === undefined ? 0.02 : requireFiniteNum(opts.minCoplanarArea, 'minCoplanarArea', 0.001, 1000, toolId);
        const maxPairs = requireStrictInt(opts.maxPairs, 'maxPairs', 1, 200, toolId, 50);
        const includeNeighbors = requireBool(opts.includeNeighbors, 'includeNeighbors', toolId, true);
        const includeSymmetry = requireBool(opts.includeSymmetry, 'includeSymmetry', toolId, true);
        const targetId = opts.targetId === undefined || opts.targetId === null || String(opts.targetId).trim() === ''
          ? null
          : requireString(opts.targetId, 'targetId', toolId);
        const budgetOpts = buildBudgetOptions(opts, toolId);
        reqCtx.assertActive?.();

        const root = getAnalysisRoot(reqCtx);
        const snapshot = await runSceneWork(extractSceneGraphSnapshotSteps(root, {
          ...budgetOpts,
          idRegistry: reqCtx.ids || null,
          signal: reqCtx.execCtx?.signal || null,
        }), reqCtx);
        if (targetId) findSnapshotEntryByAgentId(snapshot, targetId, toolId);
        return await runSceneWork(analyzeSceneSpatialGraphSteps(snapshot, {
          ...budgetOpts,
          targetId,
          groundY,
          contactTolerance,
          coplanarTolerance,
          penetrationTolerance,
          minCoplanarArea,
          maxPairs,
          includeNeighbors,
          includeSymmetry,
          signal: reqCtx.execCtx?.signal || null,
        }), reqCtx);
      } catch (err) {
        throw normalizeDomainError(err, reqCtx, 'E_DIAG_OP', toolId);
      }
    },

    framing: async (reqCtx, cameraId = null, options = {}) => {
      const toolId = 'diag.framing';
      try {
        const opts = requireObject(options, 'options', toolId);
        assertAllowedKeys(opts, FRAMING_KEYS, toolId);
        const targetIds = validateTargetIds(opts.targetIds, toolId);
        const maxObjects = requireStrictInt(opts.maxObjects, 'maxObjects', 1, 500, toolId, 100);
        const viewport = validateViewportOption(opts.viewport, toolId) || detectViewportFromEngine(reqCtx);
        const budgetOpts = buildBudgetOptions(opts, toolId);
        reqCtx.assertActive?.();

        const root = getAnalysisRoot(reqCtx);
        const snapshot = await runSceneWork(extractSceneGraphSnapshotSteps(root, {
          ...budgetOpts,
          idRegistry: reqCtx.ids || null,
          signal: reqCtx.execCtx?.signal || null,
        }), reqCtx);
        const cam = resolveAnalysisCameraReadOnly(reqCtx, snapshot, cameraId, toolId);
        for (const id of new Set(targetIds)) {
          const entry = findSnapshotEntryByAgentId(snapshot, id, toolId);
          if (!entry.rawObject.isMesh) invalidArg('targetIds must reference meshes.', toolId);
        }
        const result = await runSceneWork(analyzeCameraFramingSteps(snapshot, cam.camera, {
          ...budgetOpts,
          targetIds,
          maxObjects,
          viewport,
          signal: reqCtx.execCtx?.signal || null,
        }), reqCtx);
        if (result.camera) {
          result.camera.cameraAgentId = cam.cameraAgentId;
          result.camera.source = cam.cameraSource;
        }
        return result;
      } catch (err) {
        throw normalizeDomainError(err, reqCtx, 'E_DIAG_OP', toolId);
      }
    },
  };

  return { diag };
}

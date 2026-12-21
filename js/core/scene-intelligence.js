import { finishSceneWork } from './scene-work.js';
/**
 * @file scene-intelligence.js
 * @description Non-mutating iterative scene graph snapshot & intelligence engine (Track 4.7).
 * Guarantees zero writes to scene objects (never calls IdRegistry.assign, never updates
 * matrixWorld/boundingBox/userData/selection/undoStack), iterative traversal up to depth 10,000,
 * live SkinnedMesh bone-transformed bounds, capped InstancedMesh bounds, and honest confidence flags.
 * Zero DOM dependencies.
 */
import * as THREE from 'three';
import { inspectSceneBudget } from './scene-budget.js';
import {
  makeAabb, unionAabb, finalizeAabb, readLocalMatrixElements,
  ensureWorldMatrixOutOfPlace, computeAabbObb, computeMeshWorldBounds,
} from './scene-bounds-math.js';
import { assertNotAborted } from './scene-geometry-narrowphase.js';
import { analyzeSceneSpatialGraphSteps } from './scene-spatial-analysis.js';
import { analyzeCameraFramingSteps } from './scene-camera-intelligence.js';

const HELPER_TYPE = /(Helper|Gizmo|Grid|Axes|Outline|Beacon)/i;

function round(v, digits = 3) {
  const n = Number(v);
  if (!Number.isFinite(n)) return 0;
  const f = 10 ** digits;
  return Math.round(n * f) / f;
}

export function isHelperObject(object) {
  if (!object) return true;
  if (object.userData && (object.userData.isLightHelper || object.userData.isHelper || object.userData.excludeFromAgent)) {
    return true;
  }
  return HELPER_TYPE.test(String(object.type || ''));
}

/**
 * Computes world matrices iteratively for `root` subtree into an out-of-place Map.
 */
function* computeWorldMatricesIterative(root, options = {}) {
  const maxDepth = Number.isInteger(options.maxDepth) ? Math.max(0, options.maxDepth) : 10000;
  const maxNodes = Number.isInteger(options.maxNodes) ? Math.max(1, options.maxNodes) : 10000;
  const signal = options.signal || null;
  const worldMatrices = new Map();
  const truncationReasons = new Set();
  const scratchLocal = new THREE.Matrix4();
  const scratchWorld = new THREE.Matrix4();

  if (!root) {
    return { worldMatrices, scannedNodes: 0, maxDepthReached: 0, incomplete: false, truncationReasons: [] };
  }
  ensureWorldMatrixOutOfPlace(root, worldMatrices, scratchLocal);
  const stack = [{ node: root, depth: 0, effectiveVisible: root.visible !== false }];
  const visited = new Set();
  let scannedNodes = 0;
  let maxDepthReached = 0;

  while (stack.length > 0) {
    const item = stack.pop();
    const { node, depth } = item;
    if (!node || visited.has(node)) continue;
    if ((scannedNodes & 255) === 0) { yield; assertNotAborted(signal); }
    if (scannedNodes >= maxNodes) {
      truncationReasons.add('MAX_NODES');
      break;
    }
    visited.add(node);
    scannedNodes += 1;
    if (depth > maxDepthReached) maxDepthReached = depth;

    const parentMat = node.parent ? worldMatrices.get(node.parent) : null;
    if (!worldMatrices.has(node)) {
      readLocalMatrixElements(node, scratchLocal);
      if (parentMat) scratchWorld.fromArray(parentMat).multiply(scratchLocal);
      else scratchWorld.copy(scratchLocal);
      worldMatrices.set(node, Float64Array.from(scratchWorld.elements));
    }

    if (depth >= maxDepth) {
      if (Array.isArray(node.children) && node.children.length > 0) truncationReasons.add('MAX_DEPTH');
      continue;
    }
    const children = node.children;
    if (Array.isArray(children)) {
      for (let i = children.length - 1; i >= 0; i -= 1) {
        stack.push({ node: children[i], depth: depth + 1, effectiveVisible: item.effectiveVisible && children[i]?.visible !== false });
      }
    }
  }
  const reasons = [...truncationReasons];
  return { worldMatrices, scannedNodes, maxDepthReached, incomplete: reasons.length > 0, truncationReasons: reasons };
}

/**
 * Pure read-only identity resolver (NEVER writes userData.agentId or mutates IdRegistry).
 */
export function resolveReadOnlyIdentity(node, {
  idRegistry = null, liveSet = null, duplicateAgentIds = null, reverseRegistry = null,
} = {}) {
  const rawTag = node?.userData?.agentId;
  const rawId = typeof rawTag === 'string' && rawTag.trim() ? rawTag.trim() : null;
  const regMap = idRegistry?.map instanceof Map ? idRegistry.map : null;

  if (rawId) {
    const regObj = regMap ? regMap.get(rawId) : idRegistry?.get?.(rawId);
    if (duplicateAgentIds?.has(rawId)) {
      if (regObj === node) {
        return { agentId: rawId, idStatus: 'registered_owner_of_duplicate', conflictingAgentId: rawId };
      }
      return { agentId: null, idStatus: 'duplicate_conflict', conflictingAgentId: rawId };
    }
    if (regObj && regObj !== node) {
      return { agentId: null, idStatus: 'registry_mismatch', conflictingAgentId: rawId };
    }
    if (idRegistry && !regObj) return { agentId: null, idStatus: 'unregistered_tag', conflictingAgentId: null };
    return { agentId: rawId, idStatus: regObj === node ? 'registered' : 'unregistered_tag', conflictingAgentId: null };
  }

  const fromReverse = reverseRegistry?.get(node) || null;
  if (fromReverse && (!liveSet || liveSet.has(node))) {
    return { agentId: fromReverse, idStatus: 'registered', conflictingAgentId: null };
  }
  return { agentId: null, idStatus: 'unassigned', conflictingAgentId: null };
}

function readTris(geom) {
  if (!geom) return 0;
  if (geom.index && Number.isFinite(geom.index.count)) return Math.floor(geom.index.count / 3);
  const p = geom.attributes?.position;
  return p && Number.isFinite(p.count) ? Math.floor(p.count / 3) : 0;
}

/**
 * Extracts a read-only iterative snapshot of user scene objects, world bounds, semantics, and identity health.
 */
export function extractSceneGraphSnapshot(root, options = {}) {
  return finishSceneWork(extractSceneGraphSnapshotSteps(root, options));
}

export function* extractSceneGraphSnapshotSteps(root, options = {}) {
  const startMs = performance.now();
  const maxDepth = Number.isInteger(options.maxDepth) ? Math.max(0, options.maxDepth) : 10000;
  const maxNodes = Number.isInteger(options.maxNodes) ? Math.max(1, options.maxNodes) : 10000;
  const signal = options.signal || null;
  const idRegistry = options.idRegistry || null;
  const budget = {
    maxVertexEvaluations: options.maxVertexEvaluations ?? 1000000,
    maxVerticesPerMesh: Number.isInteger(options.maxVerticesPerMesh) ? options.maxVerticesPerMesh : 65536,
    maxSkinnedVerticesPerMesh: Number.isInteger(options.maxSkinnedVerticesPerMesh) ? options.maxSkinnedVerticesPerMesh : 8192,
    maxInstanceEvaluations: Number.isInteger(options.maxInstanceEvaluations) ? options.maxInstanceEvaluations : 25000,
  };
  const workStats = { scannedNodes: 0, maxDepthReached: 0, vertexEvaluations: 0, instanceEvaluations: 0, elapsedMs: 0 };
  const truncationReasons = new Set();

  const matrixRes = yield* computeWorldMatricesIterative(root, { maxDepth, maxNodes, signal });
  for (const r of matrixRes.truncationReasons) truncationReasons.add(r);
  const worldMatrices = matrixRes.worldMatrices;

  const nodes = [], meshes = [], groups = [], lights = [], cameras = [];
  const liveSet = new Set();
  const tagCounts = new Map();
  let anon = 0;

  if (root) {
    const stack = (Array.isArray(root.children) ? [...root.children].reverse() : []).map((n) => ({ node: n, depth: 1, parentVisible: root.visible !== false }));
    while (stack.length > 0) {
      const { node, depth, parentVisible } = stack.pop();
      if (!node || liveSet.has(node) || isHelperObject(node)) continue;
      if ((workStats.scannedNodes & 255) === 0) { yield; assertNotAborted(signal); }
      if (node.userData?.isSystemObject) {
        if (/^scene_collection$/i.test(String(node.name || '')) && Array.isArray(node.children)) {
          for (let i = node.children.length - 1; i >= 0; i -= 1) {
            stack.push({ node: node.children[i], depth, parentVisible });
          }
        }
        continue;
      }
      if (workStats.scannedNodes >= maxNodes) { truncationReasons.add('MAX_NODES'); break; }
      liveSet.add(node);
      workStats.scannedNodes += 1;
      if (depth > workStats.maxDepthReached) workStats.maxDepthReached = depth;

      const rawTag = node.userData?.agentId;
      if (typeof rawTag === 'string' && rawTag.trim()) {
        const t = rawTag.trim();
        tagCounts.set(t, (tagCounts.get(t) || 0) + 1);
      }
      const effectiveVisible = parentVisible && node.visible !== false;
      nodes.push({ node, depth, effectiveVisible });
      if (depth < maxDepth && Array.isArray(node.children)) {
        for (let i = node.children.length - 1; i >= 0; i -= 1) {
          stack.push({ node: node.children[i], depth: depth + 1, parentVisible: effectiveVisible });
        }
      } else if (depth >= maxDepth && Array.isArray(node.children) && node.children.length > 0) {
        truncationReasons.add('MAX_DEPTH');
      }
    }
  }

  const duplicateAgentIds = new Set();
  for (const [id, c] of tagCounts.entries()) if (c > 1) duplicateAgentIds.add(id);
  const reverseRegistry = new Map();
  if (idRegistry?.map instanceof Map) {
    for (const [id, obj] of idRegistry.map.entries()) {
      if (liveSet.has(obj) && !reverseRegistry.has(obj)) reverseRegistry.set(obj, id);
    }
  }

  const semantics = {
    brepCount: 0, rigCount: 0, modifierObjectCount: 0, shaderGraphCount: 0,
    paintStackCount: 0, physicsBodyCount: 0, autoLodCount: 0,
    lightingStatus: { lightCount: 0, hasEnvironment: Boolean(root?.environment || root?.userData?.rawEnvironmentSource), shadowCasterCount: 0, unlitWarning: false },
  };
  const identitySummary = { unassignedCount: 0, duplicateConflictCount: 0 };
  const entryByNode = new Map();
  const scratchLocal = new THREE.Matrix4();

  for (const { node, depth, effectiveVisible } of nodes) {
    if (node.isMesh || (entryByNode.size & 63) === 0) yield;
    const idInfo = resolveReadOnlyIdentity(node, { idRegistry, liveSet, duplicateAgentIds, reverseRegistry });
    if (idInfo.idStatus === 'unassigned') identitySummary.unassignedCount += 1;
    if (idInfo.idStatus === 'duplicate_conflict' || idInfo.idStatus === 'registry_mismatch') identitySummary.duplicateConflictCount += 1;

    const wm = ensureWorldMatrixOutOfPlace(node, worldMatrices, scratchLocal);
    const isMesh = Boolean(node.isMesh || node.isSkinnedMesh);
    const isGroup = Boolean(node.isGroup || node.type === 'Group');
    let label = String(node.name || '').trim();
    if (!label && (isMesh || isGroup)) {
      anon += 1;
      label = `${node.isSkinnedMesh ? 'SkinnedMesh' : (isMesh ? 'Mesh' : 'Group')}#${anon}`;
    } else if (!label) {
      label = node.type || 'Object';
    }
    const entry = {
      rawObject: node, label,
      type: node.isSkinnedMesh ? 'SkinnedMesh' : (node.isInstancedMesh ? 'InstancedMesh' : String(node.type || (isMesh ? 'Mesh' : 'Object3D'))),
      depth, effectiveVisible, worldMatrix: wm, ...idInfo,
      aabb: null, obb: null, boundsMode: null, boundsConfidence: null,
      triangles: 0, vertices: 0, instanceCount: node.isInstancedMesh ? Math.max(0, Number(node.count) || 0) : 1,
    };
    entryByNode.set(node, entry);

    if (node.isBone || node.isSkinnedMesh) semantics.rigCount += 1;
    if (typeof node.geometry?.userData?.occtBrep === 'string' && node.geometry.userData.occtBrep.length > 0) semantics.brepCount += 1;
    if (Array.isArray(node.userData?.modifierStack) && node.userData.modifierStack.length > 0) semantics.modifierObjectCount += 1;
    if ([node.material].flat().some((m) => m?.userData?.shaderGraphJson)) semantics.shaderGraphCount += 1;
    if (node.userData?.paintStack) semantics.paintStackCount += 1;
    if (node.userData?.physics) semantics.physicsBodyCount += 1;
    if (node.userData?.autoLOD?.enabled || Array.isArray(node.userData?._autoLodGeoms)) semantics.autoLodCount += 1;

    if (isMesh) {
      Object.assign(entry, computeMeshWorldBounds(node, wm, worldMatrices, workStats, budget, truncationReasons));
      entry.triangles = readTris(node.geometry) * entry.instanceCount;
      entry.vertices = (node.geometry?.attributes?.position?.count || 0);
      meshes.push(entry);
    } else if (isGroup) {
      groups.push(entry);
    }
    if (node.isLight) {
      semantics.lightingStatus.lightCount += 1;
      if (node.castShadow) semantics.lightingStatus.shadowCasterCount += 1;
      lights.push({ label, type: node.type, agentId: idInfo.agentId, worldPosition: [round(wm[12]), round(wm[13]), round(wm[14])] });
    }
    if (node.isCamera) {
      cameras.push({ label, type: node.type, agentId: idInfo.agentId, worldPosition: [round(wm[12]), round(wm[13]), round(wm[14])] });
    }
  }

  // Post-order bottom-up union for Groups.
  for (let i = nodes.length - 1; i >= 0; i -= 1) {
    const { node } = nodes[i];
    const e = entryByNode.get(node);
    if (!e || node.isMesh || node.isSkinnedMesh || !Array.isArray(node.children) || node.children.length === 0) continue;
    const u = makeAabb();
    let subTris = 0;
    for (const ch of node.children) {
      const ce = entryByNode.get(ch);
      if (!ce) continue;
      unionAabb(u, ce.aabb);
      subTris += ce.subtreeTriangles ?? ce.triangles ?? 0;
    }
    const fin = finalizeAabb(u);
    if (fin) { e.aabb = fin; e.obb = computeAabbObb(fin); e.boundsMode = 'group_union'; e.boundsConfidence = 'approx'; }
    e.subtreeTriangles = subTris;
  }

  semantics.lightingStatus.unlitWarning = meshes.length > 0 && semantics.lightingStatus.lightCount === 0 && !semantics.lightingStatus.hasEnvironment;
  const reasons = [...truncationReasons];
  workStats.elapsedMs = round(performance.now() - startMs, 2);
  workStats.incomplete = reasons.length > 0;
  workStats.truncationReasons = reasons;
  return { root, nodes: [...entryByNode.values()], entryByNode, meshes, groups, lights, cameras, semantics, identitySummary, liveSet, worldMatrices, workStats };
}

/**
 * Full read-only Scene Intelligence analysis composing snapshot + spatial + camera + budget.
 */
export function analyzeSceneIntelligence(root, options = {}) {
  return finishSceneWork(analyzeSceneIntelligenceSteps(root, options));
}

export function* analyzeSceneIntelligenceSteps(root, options = {}) {
  const snapshot = options.snapshot || (yield* extractSceneGraphSnapshotSteps(root, options));
  const budget = inspectSceneBudget(root, { tier: options.tier || 'architecture', onlyVisible: options.onlyVisible !== false, renderer: options.renderer || null });
  const spatial = yield* analyzeSceneSpatialGraphSteps(snapshot, options);
  const remaining = (options.maxTriangleEvaluations ?? 250000) - spatial.workStats.triangleEvaluations;
  const framing = yield* analyzeCameraFramingSteps(snapshot, options.camera || null, {
    ...options, maxTriangleEvaluations: Math.max(0,remaining),
  });
  const allReasons = [...new Set([...(snapshot.workStats.truncationReasons || []), ...(spatial.truncationReasons || []), ...(framing.truncationReasons || [])])];
  const incomplete = allReasons.length > 0;

  const anomalies = [];
  for (const o of spatial.objects) {
    if (o.supportStatus === 'floating') anomalies.push({ code: 'FLOATING', name: o.name, agentId: o.agentId, gapToGround: o.gapToGround, floatingCluster: o.floatingCluster, confidence: o.confidence });
    else if (o.supportStatus === 'sunk_below_ground') anomalies.push({ code: 'SUNK_BELOW_GROUND', name: o.name, agentId: o.agentId, gapToGround: o.gapToGround, confidence: o.confidence });
  }
  for (const r of spatial.relations) {
    if (r.relation === 'interpenetrating' || r.relation === 'coplanar_zfight_risk') anomalies.push({ code: r.relation.toUpperCase(), ...r });
  }
  for (const s of spatial.scaleAnomalies) anomalies.push(s);
  for (const fi of framing.issues) anomalies.push(fi);

  const topAnomalies = Number.isInteger(options.topAnomalies) ? Math.max(1, options.topAnomalies) : 15;
  return {
    budget,
    semantics: snapshot.semantics,
    identitySummary: snapshot.identitySummary,
    spatialSummary: {
      ...spatial.supportSummary,
      interpenetrating: spatial.relations.filter((r) => r.relation === 'interpenetrating').length,
      coplanarRisk: spatial.relations.filter((r) => r.relation === 'coplanar_zfight_risk').length,
      enclosedInCavity: spatial.relations.filter((r) => r.relation === 'enclosed_in_cavity').length,
    },
    framingSummary: framing.summary,
    anomalies: anomalies.slice(0, topAnomalies),
    incomplete,
    truncated: incomplete,
    truncationReasons: allReasons,
    workStats: { snapshot: snapshot.workStats, spatial: spatial.workStats, framing: framing.workStats },
  };
}

/**
 * @file agent-diagnostics.js
 * @description AgentAPI domain adapter for Track 4.5D-1:
 * Diagnostics & Gap #4a Mesh Repair (`diag.*`), Auto-LOD & Detail (`lod.*`),
 * and Nested Collections & View Layers (`collection.*`).
 */
import { AgentError } from './agent-core.js';
import {
  invalidArg, assertWritable, requireObject, requireString, requireBool,
  requireStrictInt, requireFiniteNum, requireEnum, normalizeDomainError,
} from './agent-validators.js';
import { inspectSceneBudget, SCENE_BUDGET_TIERS } from '../core/scene-budget.js';
import { diagnoseGeometry } from '../core/geometry/sculpt-mesh-diagnostics.js';
import { checkMeshRepairCompatibility, repairMeshGeometry } from '../core/geometry/mesh-repair.js';
import { initMeshKernel, isMeshKernelReady } from '../core/mesh-kernel-bridge.js';

const BUDGET_TIERS = Object.freeze(Object.keys(SCENE_BUDGET_TIERS));
const REPAIR_KEYS = Object.freeze([
  'removeDegenerate', 'degenerateAreaEps', 'weld', 'weldTolerance', 'preserveUvSeams',
  'removeSmallIslands', 'minIslandVerts', 'keepTopN', 'fillSmallHoles', 'maxHoleEdges',
  'fixNormals', 'forceJs',
]);
const COLLECTION_FLAG_KEYS = Object.freeze(['visible', 'renderable', 'holdout', 'excluded', 'viewLayerId', 'color']);
const LOD_ENABLE_KEYS = Object.freeze(['ratios', 'distances']);

function requireLodManager(ctx, toolId) {
  const mgr = ctx.engine?.lodManager || ctx.app?.lodManager;
  if (!mgr) throw new AgentError('E_UNSUPPORTED', 'LODManager is not available.', '', toolId);
  return mgr;
}

function requireCollectionManager(ctx, toolId) {
  const cm = ctx.sceneManager?.collectionManager;
  if (!cm) throw new AgentError('E_UNSUPPORTED', 'CollectionManager is not available.', '', toolId);
  return cm;
}

function requireCollection(cm, id, toolId) {
  const clean = requireString(id, 'collectionId', toolId);
  const col = cm.collections?.get?.(clean);
  if (!col) throw new AgentError('E_NOT_FOUND', `Collection '${clean}' was not found.`, 'Call collection.tree() first.', toolId);
  return col;
}

function assertAllowedKeys(obj, allowed, toolId) {
  const bad = Object.keys(obj).filter((k) => !allowed.includes(k));
  if (bad.length > 0) invalidArg(`Unsupported option key(s): ${bad.join(', ')}.`, toolId);
}

function validateRatios(raw, toolId) {
  if (raw === undefined || raw === null) return undefined;
  if (!Array.isArray(raw) || raw.length !== 3 || raw.some((v) => typeof v !== 'number' || !Number.isFinite(v))) {
    invalidArg('ratios must be an array of 3 finite numbers.', toolId);
  }
  const [r0, r1, r2] = raw;
  if (r0 <= 0 || r0 > 1 || r1 <= 0 || r1 > 1 || r2 <= 0 || r2 > 1 || !(r0 >= r1 && r1 >= r2)) {
    invalidArg('ratios must be descending values in (0, 1].', toolId);
  }
  return [r0, r1, r2];
}

function validateDistances(raw, toolId) {
  if (raw === undefined || raw === null) return undefined;
  if (!Array.isArray(raw) || raw.length !== 3 || raw.some((v) => typeof v !== 'number' || !Number.isFinite(v) || v < 0)) {
    invalidArg('distances must be an array of 3 non-negative finite numbers.', toolId);
  }
  const [d0, d1, d2] = raw;
  if (!(d0 <= d1 && d1 <= d2)) {
    invalidArg('distances must be ascending non-negative numbers.', toolId);
  }
  return [d0, d1, d2];
}

function assertLodTarget(ctx, obj, id, mgr, toolId) {
  if (ctx.node(id) !== obj) throw new AgentError('E_TX_CONFLICT', 'LOD target changed.');
  for (const root of mgr.managedRoots) {
    if (root === obj) continue;
    for (let n = obj.parent; n; n = n.parent) if (n === root) throw new AgentError('E_TX_CONFLICT', 'Target belongs to a managed LOD group.');
    for (let n = root.parent; n; n = n.parent) if (n === obj) throw new AgentError('E_TX_CONFLICT', 'Target contains another managed LOD root.');
  }
}

function serializeLodEntry(ctx, obj, lodMgr) {
  const cfg = obj.userData?.autoLOD || null;
  let activeTier = null;
  let lodParts = 0;
  let meshDetailFactor = obj.userData?.meshDetailFactor ?? null;
  obj.traverse?.((n) => {
    if (!n.isMesh) return;
    if (Array.isArray(n.userData?._autoLodGeoms)) {
      lodParts += 1;
      if (activeTier === null && typeof n.userData._autoLodTier === 'number') {
        activeTier = n.userData._autoLodTier;
      }
    }
    if (meshDetailFactor === null && typeof n.userData?.meshDetailFactor === 'number') {
      meshDetailFactor = n.userData.meshDetailFactor;
    }
  });
  return {
    agentId: ctx.ids.assign(obj),
    name: obj.name || '',
    managed: Boolean(lodMgr.managedRoots?.has?.(obj)),
    enabled: Boolean(cfg?.enabled),
    ratios: cfg?.ratios ? [...cfg.ratios] : null,
    distances: cfg?.distances ? [...cfg.distances] : null,
    stats: cfg?.stats || null,
    activeTier,
    lodParts,
    meshDetailFactor,
  };
}

function serializeCollectionTree(ctx, cm) {
  const raw = cm.toJSON();
  const uuidToAgentId = new Map();
  for (const obj of ctx.scan()) {
    if (obj?.uuid) uuidToAgentId.set(obj.uuid, ctx.ids.assign(obj));
  }
  return {
    rootId: cm.rootId,
    activeCollectionId: raw.activeCollectionId,
    activeViewLayerId: raw.activeViewLayerId,
    collections: raw.collections.map((c) => ({
      ...c,
      objectCount: c.objectUuids.length,
      agentIds: c.objectUuids.map((u) => uuidToAgentId.get(u)).filter(Boolean),
    })),
    viewLayers: raw.viewLayers,
  };
}

function validateRepairOptions(rawOptions, toolId) {
  const opts = requireObject(rawOptions, 'options', toolId);
  assertAllowedKeys(opts, REPAIR_KEYS, toolId);
  return {
    removeDegenerate: requireBool(opts.removeDegenerate, 'removeDegenerate', toolId, true),
    degenerateAreaEps: requireFiniteNum(opts.degenerateAreaEps, 'degenerateAreaEps', 0, 1, toolId, 1e-12),
    weld: requireBool(opts.weld, 'weld', toolId, true),
    weldTolerance: requireFiniteNum(opts.weldTolerance, 'weldTolerance', 1e-7, 1.0, toolId, 1e-4),
    preserveUvSeams: requireBool(opts.preserveUvSeams, 'preserveUvSeams', toolId, true),
    removeSmallIslands: requireBool(opts.removeSmallIslands, 'removeSmallIslands', toolId, false),
    minIslandVerts: requireStrictInt(opts.minIslandVerts, 'minIslandVerts', 3, 100000, toolId, 4),
    keepTopN: requireStrictInt(opts.keepTopN, 'keepTopN', 1, 1000, toolId, 1),
    fillSmallHoles: requireBool(opts.fillSmallHoles, 'fillSmallHoles', toolId, false),
    maxHoleEdges: requireStrictInt(opts.maxHoleEdges, 'maxHoleEdges', 3, 32, toolId, 32),
    fixNormals: requireBool(opts.fixNormals, 'fixNormals', toolId, true),
    forceJs: requireBool(opts.forceJs, 'forceJs', toolId, false),
  };
}

export function createDiagnosticsTools() {
  const diag = {
    budget: async (reqCtx, options = {}) => {
      const toolId = 'diag.budget';
      try {
        const opts = requireObject(options, 'options', toolId);
        const tier = requireEnum(opts.tier, BUDGET_TIERS, 'tier', toolId, 'architecture');
        const onlyVisible = requireBool(opts.onlyVisible, 'onlyVisible', toolId, true);
        reqCtx.assertActive?.();
        const root = reqCtx.sceneManager.rootContainer || reqCtx.sceneManager.scene;
        return inspectSceneBudget(root, { tier, onlyVisible, renderer: reqCtx.engine?.renderer });
      } catch (err) {
        throw normalizeDomainError(err, reqCtx, 'E_DIAG_OP', toolId);
      }
    },
    mesh: async (reqCtx, agentId) => {
      const toolId = 'diag.mesh';
      try {
        const id = requireString(agentId, 'agentId', toolId);
        const mesh = reqCtx.mesh(id);
        const geo = mesh.geometry;
        const report = diagnoseGeometry(geo);
        return {
          agentId: id,
          name: mesh.name || '',
          ...report,
          hasOcctBrep: typeof geo?.userData?.occtBrep === 'string' && geo.userData.occtBrep.trim().length > 0,
          hasSkinning: Boolean(mesh.isSkinnedMesh || geo?.attributes?.skinIndex || geo?.attributes?.skinWeight),
          hasModifierStack: Array.isArray(mesh.userData?.modifierStack) && mesh.userData.modifierStack.length > 0,
          hasAutoLOD: Boolean(mesh.userData?.autoLOD?.enabled || Array.isArray(mesh.userData?._autoLodGeoms)),
          attributeNames: Object.keys(geo?.attributes || {}),
          morphAttributeNames: Object.keys(geo?.morphAttributes || {}),
          groupCount: Array.isArray(geo?.groups) ? geo.groups.length : 0,
        };
      } catch (err) {
        throw normalizeDomainError(err, reqCtx, 'E_DIAG_OP', toolId);
      }
    },
    scene: async (reqCtx, options = {}) => {
      const toolId = 'diag.scene';
      try {
        const opts = requireObject(options, 'options', toolId);
        const tier = requireEnum(opts.tier, BUDGET_TIERS, 'tier', toolId, 'architecture');
        const onlyVisible = requireBool(opts.onlyVisible, 'onlyVisible', toolId, true);
        const topN = requireStrictInt(opts.topN, 'topN', 1, 50, toolId, 10);
        const root = reqCtx.sceneManager.rootContainer || reqCtx.sceneManager.scene;
        const budget = inspectSceneBudget(root, { tier, onlyVisible, renderer: reqCtx.engine?.renderer });
        const heavy = [];
        const warnings = [];
        for (const obj of reqCtx.scan()) {
          if (!obj?.isMesh || !obj.geometry?.attributes?.position) continue;
          if (onlyVisible) {
            let parent = obj;
            while (parent && parent.visible !== false) parent = parent.parent;
            if (parent) continue;
          }
          const d = diagnoseGeometry(obj.geometry);
          const id = reqCtx.ids.assign(obj);
          heavy.push({ agentId: id, name: obj.name || '', tris: d.tris, verts: d.verts, degenerateTris: d.degenerateTris, openBoundaryEdges: d.openBoundaryEdges, nonManifoldEdges: d.nonManifoldEdges });
          if (!obj.geometry.attributes.normal) warnings.push({ agentId: id, code: 'MISSING_NORMALS' });
          if (!obj.geometry.attributes.uv) warnings.push({ agentId: id, code: 'MISSING_UV' });
          if (d.degenerateTris > 0) warnings.push({ agentId: id, code: 'DEGENERATE_TRIS', count: d.degenerateTris });
          if (d.nonManifoldEdges > 0) warnings.push({ agentId: id, code: 'NON_MANIFOLD', count: d.nonManifoldEdges });
          if (d.openBoundaryEdges > 0) warnings.push({ agentId: id, code: 'OPEN_BOUNDARY', count: d.openBoundaryEdges });
        }
        heavy.sort((a, b) => b.tris - a.tris);
        return { budget, meshCount: heavy.length, topMeshes: heavy.slice(0, topN), warnings };
      } catch (err) {
        throw normalizeDomainError(err, reqCtx, 'E_DIAG_OP', toolId);
      }
    },
    repairMesh: async (reqCtx, agentId, options = {}) => {
      const toolId = 'diag.repairMesh';
      let repairedGeom = null;
      let committed = false;
      try {
        assertWritable(reqCtx, toolId, 'mesh');
        const id = requireString(agentId, 'agentId', toolId);
        const opts = validateRepairOptions(options, toolId);
        const mesh = reqCtx.mesh(id);
        if (!opts.forceJs && !isMeshKernelReady()) {
          await initMeshKernel();
          reqCtx.assertActive?.();
        }
        const report = await reqCtx.mutate(toolId, () => {
          if (reqCtx.mesh(id) !== mesh) throw new AgentError('E_TX_CONFLICT', 'Repair target changed.');
          const compat = checkMeshRepairCompatibility(mesh, opts);
          if (!compat.ok) throw new AgentError(compat.code, compat.message, '', toolId);
          const repaired = repairMeshGeometry(mesh.geometry, opts);
          repairedGeom = repaired.geometry;
          reqCtx.assertActive?.();
          if (mesh.userData.baseGeometry) mesh.userData.baseGeometry = repairedGeom;
          mesh.geometry = repairedGeom;
          committed = true;
          reqCtx.changed?.();
          return repaired.report;
        }, { deep: true, txMode: 'deep', targetObjects: [mesh] });
        return { agentId: id, ...report };
      } catch (err) {
        if (repairedGeom && !committed) {
          try { repairedGeom.dispose?.(); } catch (_) { /* ignore */ }
        }
        if (['E_INVALID_ARG', 'E_UNSUPPORTED'].includes(err?.code)) throw new AgentError(err.code, err.message, '', toolId);
        throw normalizeDomainError(err, reqCtx, 'E_DIAG_OP', toolId);
      }
    },
  };

  const lod = {
    status: async (reqCtx, agentId = null) => {
      const toolId = 'lod.status';
      try {
        const mgr = requireLodManager(reqCtx, toolId);
        if (agentId !== null && agentId !== undefined && String(agentId).trim() !== '') {
          const id = requireString(agentId, 'agentId', toolId);
          const obj = reqCtx.node(id);
          return { kernelReady: isMeshKernelReady(), managedCount: mgr.managedRoots?.size || 0, target: serializeLodEntry(reqCtx, obj, mgr) };
        }
        const entries = [...(mgr.managedRoots || [])].map((obj) => serializeLodEntry(reqCtx, obj, mgr));
        return { kernelReady: isMeshKernelReady(), managedCount: entries.length, items: entries };
      } catch (err) {
        throw normalizeDomainError(err, reqCtx, 'E_LOD_OP', toolId);
      }
    },
    enableAutoLOD: async (reqCtx, agentId, options = {}) => {
      const toolId = 'lod.enableAutoLOD';
      try {
        assertWritable(reqCtx, toolId, 'LOD');
        const id = requireString(agentId, 'agentId', toolId);
        const opts = requireObject(options, 'options', toolId);
        assertAllowedKeys(opts, LOD_ENABLE_KEYS, toolId);
        const ratios = validateRatios(opts.ratios, toolId);
        const distances = validateDistances(opts.distances, toolId);
        const obj = reqCtx.node(id);
        const mgr = requireLodManager(reqCtx, toolId);
        await mgr.ensureKernel();
        reqCtx.assertActive?.();
        const cfg = await reqCtx.mutate(toolId, async () => {
          assertLodTarget(reqCtx, obj, id, mgr, toolId);
          return mgr.enableAutoLOD(obj, {
            ...(ratios ? { ratios } : {}),
            ...(distances ? { distances } : {}),
            skipEnsureKernel: true,
            disposeReplaced: false,
            signal: reqCtx.execCtx?.signal || null,
            assertActive: reqCtx.assertActive,
          });
        }, { deep: true, txMode: 'deep', captureAutoLOD: true, targetObjects: [obj] });
        if (!cfg) invalidArg(`Object '${id}' contains no eligible mesh parts for Auto-LOD.`, toolId);
        return { agentId: id, ...serializeLodEntry(reqCtx, obj, mgr) };
      } catch (err) {
        throw normalizeDomainError(err, reqCtx, 'E_LOD_OP', toolId);
      }
    },
    setDetail: async (reqCtx, agentId, factor, options = {}) => {
      const toolId = 'lod.setDetail';
      try {
        assertWritable(reqCtx, toolId, 'LOD');
        const id = requireString(agentId, 'agentId', toolId);
        const detailFactor = requireFiniteNum(factor, 'factor', 0.05, 1.0, toolId);
        const opts = requireObject(options, 'options', toolId);
        assertAllowedKeys(opts, ['lockBorders'], toolId);
        const lockBorders = opts.lockBorders === undefined ? undefined : requireBool(opts.lockBorders, 'lockBorders', toolId);
        const obj = reqCtx.node(id);
        const mgr = requireLodManager(reqCtx, toolId);
        await mgr.ensureKernel();
        reqCtx.assertActive?.();
        const res = await reqCtx.mutate(toolId, async () => {
          assertLodTarget(reqCtx, obj, id, mgr, toolId);
          let managed = false;
          obj.traverse(n => { if (n.userData?._autoLodGeoms) managed = true; });
          if (managed) throw new AgentError('E_TX_CONFLICT', 'Disable Auto-LOD before setting manual detail.');
          return mgr.setMeshDetailLevel(obj, detailFactor, {
            ...(lockBorders !== undefined ? { lockBorders } : {}),
            skipEnsureKernel: true,
            disposeReplaced: false,
            signal: reqCtx.execCtx?.signal || null,
            assertActive: reqCtx.assertActive,
          });
        }, { deep: true, txMode: 'deep', captureAutoLOD: true, targetObjects: [obj] });
        if (!res) invalidArg(`Object '${id}' contains no eligible mesh parts for detail adjustment.`, toolId);
        return { agentId: id, ...res };
      } catch (err) {
        throw normalizeDomainError(err, reqCtx, 'E_LOD_OP', toolId);
      }
    },
    disableAutoLOD: async (reqCtx, agentId) => {
      const toolId = 'lod.disableAutoLOD';
      try {
        assertWritable(reqCtx, toolId, 'LOD');
        const id = requireString(agentId, 'agentId', toolId);
        const obj = reqCtx.node(id);
        const mgr = requireLodManager(reqCtx, toolId);
        await reqCtx.mutate(toolId, () => {
          assertLodTarget(reqCtx, obj, id, mgr, toolId);
          mgr.disableAutoLOD(obj, {
            disposeReplaced: false,
            signal: reqCtx.execCtx?.signal || null,
            assertActive: reqCtx.assertActive,
          });
        }, { deep: true, txMode: 'deep', captureAutoLOD: true, targetObjects: [obj] });
        return { agentId: id, ...serializeLodEntry(reqCtx, obj, mgr) };
      } catch (err) {
        throw normalizeDomainError(err, reqCtx, 'E_LOD_OP', toolId);
      }
    },
  };

  const collection = {
    tree: async (reqCtx) => {
      const toolId = 'collection.tree';
      try {
        return serializeCollectionTree(reqCtx, requireCollectionManager(reqCtx, toolId));
      } catch (err) {
        throw normalizeDomainError(err, reqCtx, 'E_COLLECTION_OP', toolId);
      }
    },
    create: async (reqCtx, name, parentId = null, options = {}) => {
      const toolId = 'collection.create';
      try {
        assertWritable(reqCtx, toolId, 'collections');
        const cleanName = requireString(name, 'name', toolId);
        const opts = requireObject(options, 'options', toolId);
        assertAllowedKeys(opts, ['visible', 'renderable', 'holdout', 'color'], toolId);
        const cm = requireCollectionManager(reqCtx, toolId);
        const parent = parentId ? requireCollection(cm, parentId, toolId).id : cm.rootId;
        const visible = requireBool(opts.visible, 'visible', toolId, true);
        const renderable = requireBool(opts.renderable, 'renderable', toolId, true);
        const holdout = requireBool(opts.holdout, 'holdout', toolId, false);
        const color = opts.color === undefined || opts.color === null ? null : requireString(opts.color, 'color', toolId, { allowEmpty: true });
        const created = await reqCtx.mutate(toolId, () => {
          return cm.createCollection(cleanName, parent, { visible, renderable, holdout, color });
        }, { txMode: 'shallow', captureCollections: true });
        return { collectionId: created.id, name: created.name, parentId: created.parentId, tree: serializeCollectionTree(reqCtx, cm) };
      } catch (err) {
        throw normalizeDomainError(err, reqCtx, 'E_COLLECTION_OP', toolId);
      }
    },
    rename: async (reqCtx, collectionId, name) => {
      const toolId = 'collection.rename';
      try {
        assertWritable(reqCtx, toolId, 'collections');
        const cm = requireCollectionManager(reqCtx, toolId);
        const col = requireCollection(cm, collectionId, toolId);
        const cleanName = requireString(name, 'name', toolId);
        await reqCtx.mutate(toolId, () => {
          cm.renameCollection(col.id, cleanName);
        }, { txMode: 'shallow', captureCollections: true });
        return { collectionId: col.id, name: col.name, tree: serializeCollectionTree(reqCtx, cm) };
      } catch (err) {
        throw normalizeDomainError(err, reqCtx, 'E_COLLECTION_OP', toolId);
      }
    },
    remove: async (reqCtx, collectionId) => {
      const toolId = 'collection.remove';
      try {
        assertWritable(reqCtx, toolId, 'collections');
        const cm = requireCollectionManager(reqCtx, toolId);
        const col = requireCollection(cm, collectionId, toolId);
        if (col.id === cm.rootId) invalidArg('Cannot remove the root Scene Collection.', toolId);
        await reqCtx.mutate(toolId, () => {
          cm.removeCollection(col.id);
        }, { txMode: 'shallow', captureCollections: true });
        return { removedCollectionId: col.id, tree: serializeCollectionTree(reqCtx, cm) };
      } catch (err) {
        throw normalizeDomainError(err, reqCtx, 'E_COLLECTION_OP', toolId);
      }
    },
    moveObject: async (reqCtx, agentId, collectionId) => {
      const toolId = 'collection.moveObject';
      try {
        assertWritable(reqCtx, toolId, 'collections');
        const id = requireString(agentId, 'agentId', toolId);
        const obj = reqCtx.node(id);
        const cm = requireCollectionManager(reqCtx, toolId);
        const col = requireCollection(cm, collectionId, toolId);
        await reqCtx.mutate(toolId, () => {
          cm.moveObjectToCollection(obj, col.id);
        }, { txMode: 'shallow', captureCollections: true, targetObjects: [obj] });
        return { agentId: id, collectionId: col.id, tree: serializeCollectionTree(reqCtx, cm) };
      } catch (err) {
        throw normalizeDomainError(err, reqCtx, 'E_COLLECTION_OP', toolId);
      }
    },
    setFlags: async (reqCtx, collectionId, patch = {}) => {
      const toolId = 'collection.setFlags';
      try {
        assertWritable(reqCtx, toolId, 'collections');
        const cm = requireCollectionManager(reqCtx, toolId);
        const col = requireCollection(cm, collectionId, toolId);
        const opts = requireObject(patch, 'patch', toolId);
        assertAllowedKeys(opts, COLLECTION_FLAG_KEYS, toolId);
        const visible = opts.visible === undefined ? undefined : requireBool(opts.visible, 'visible', toolId);
        const renderable = opts.renderable === undefined ? undefined : requireBool(opts.renderable, 'renderable', toolId);
        const holdout = opts.holdout === undefined ? undefined : requireBool(opts.holdout, 'holdout', toolId);
        const excluded = opts.excluded === undefined ? undefined : requireBool(opts.excluded, 'excluded', toolId);
        const vlId = opts.viewLayerId === undefined ? cm.activeViewLayerId : requireString(opts.viewLayerId, 'viewLayerId', toolId);
        if (excluded !== undefined) {
          if (col.id === cm.rootId) invalidArg('Cannot exclude the root Scene Collection from a view layer.', toolId);
          if (!cm.viewLayers?.has?.(vlId)) throw new AgentError('E_NOT_FOUND', `ViewLayer '${vlId}' was not found.`, '', toolId);
        }
        const color = opts.color === undefined ? undefined : (opts.color === null ? null : requireString(opts.color, 'color', toolId, { allowEmpty: true }));
        await reqCtx.mutate(toolId, () => {
          if (visible !== undefined) cm.setCollectionVisibility(col.id, visible);
          if (renderable !== undefined) cm.setCollectionRenderable(col.id, renderable);
          if (holdout !== undefined) cm.setCollectionHoldout(col.id, holdout);
          if (excluded !== undefined) cm.setCollectionExcludedInViewLayer(col.id, excluded, vlId);
          if (color !== undefined) col.color = color;
        }, { txMode: 'shallow', captureCollections: true });
        return { collectionId: col.id, tree: serializeCollectionTree(reqCtx, cm) };
      } catch (err) {
        throw normalizeDomainError(err, reqCtx, 'E_COLLECTION_OP', toolId);
      }
    },
    createViewLayer: async (reqCtx, name) => {
      const toolId = 'collection.createViewLayer';
      try {
        assertWritable(reqCtx, toolId, 'collections');
        const cleanName = requireString(name, 'name', toolId);
        const cm = requireCollectionManager(reqCtx, toolId);
        const vl = await reqCtx.mutate(toolId, () => {
          return cm.createViewLayer(cleanName);
        }, { txMode: 'shallow', captureCollections: true });
        return { viewLayerId: vl.id, name: vl.name, tree: serializeCollectionTree(reqCtx, cm) };
      } catch (err) {
        throw normalizeDomainError(err, reqCtx, 'E_COLLECTION_OP', toolId);
      }
    },
    setActiveViewLayer: async (reqCtx, viewLayerId) => {
      const toolId = 'collection.setActiveViewLayer';
      try {
        assertWritable(reqCtx, toolId, 'collections');
        const id = requireString(viewLayerId, 'viewLayerId', toolId);
        const cm = requireCollectionManager(reqCtx, toolId);
        if (!cm.viewLayers?.has?.(id)) throw new AgentError('E_NOT_FOUND', `ViewLayer '${id}' was not found.`, '', toolId);
        await reqCtx.mutate(toolId, () => {
          cm.setActiveViewLayer(id);
        }, { txMode: 'shallow', captureCollections: true });
        return { activeViewLayerId: id, tree: serializeCollectionTree(reqCtx, cm) };
      } catch (err) {
        throw normalizeDomainError(err, reqCtx, 'E_COLLECTION_OP', toolId);
      }
    },
  };

  return { diag, lod, collection };
}

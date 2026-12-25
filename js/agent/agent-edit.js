/**
 * @file agent-edit.js
 * @description AgentAPI Half-Edge Edit Mode (`edit.*`) and Non-Destructive Modifier Stack
 * (`modifier.*`) adapters backed by `js/core/edit-mode.js`, `js/core/modifier-stack.js`,
 * `js/core/modifiers.js`, and Rust WASM spatial selection (`crates/mesh_kernel`).
 * Enforces Single Transaction Owner (`TxManager`) with atomic Undo/Redo.
 */
import * as THREE from 'three';
import { AgentError } from './agent-core.js';
import { EditMode } from '../core/edit-mode.js';
import {
  getStack,
  addModifier,
  updateModifier,
  removeModifier,
  toggleModifier,
  reorderModifier,
  bakeModifiers,
  evaluateStack,
} from '../core/modifier-stack.js';
import { MODIFIER_TYPES, getModifierDisplayName } from '../core/modifiers.js';
import { initMeshKernel, isMeshKernelReady, selectFacesSpatialInWasm } from '../core/mesh-kernel-bridge.js';

const MODIFIER_ALIASES = Object.freeze({
  subsurf: 'subdivision',
  subdivide: 'subdivision',
  bool: 'boolean',
  displacement: 'displace',
  relax: 'smooth',
});

function invalid(message, toolId = '') {
  throw new AgentError('E_INVALID_ARG', message, '', toolId);
}

function assertWritable(reqCtx, toolId) {
  reqCtx.assertActive();
  if (reqCtx.execCtx?.readOnly) {
    throw new AgentError('E_PERMISSION', `readOnly context forbids mutating scene ("${toolId}").`, '', toolId);
  }
}

function ensureEditMode(ctx) {
  if (ctx.app.editMode) return ctx.app.editMode;
  const scene = ctx.engine?.scene || ctx.sceneManager?.scene;
  if (!scene) {
    throw new AgentError('E_UNSUPPORTED', 'Engine scene is unavailable for Edit Mode.');
  }
  const hasGizmo = Boolean(ctx.engine?.transformControls && typeof ctx.engine.transformControls.attach === 'function' && typeof ctx.engine.transformControls.addEventListener === 'function');
  const engine = (ctx.engine?.scene && hasGizmo)
    ? ctx.engine
    : Object.assign(Object.create(ctx.engine || {}), {
      scene,
      sceneManager: ctx.sceneManager,
      transformControls: hasGizmo ? ctx.engine.transformControls : null,
    });
  const em = new EditMode(engine, { sceneManager: ctx.sceneManager });
  ctx.app.editMode = em;
  if (typeof ctx.engine?.setEditMode === 'function') {
    ctx.engine.setEditMode(em);
  }
  return em;
}

function editStatusSnapshot(ctx, em) {
  return {
    isActive: Boolean(em?.isActive),
    targetAgentId: em?.isActive && em.targetMesh ? ctx.ids.assign(em.targetMesh) : null,
    targetName: em?.isActive && em.targetMesh ? em.targetMesh.name : null,
    selectionMode: em?.selectionMode || 'vertex',
    counts: {
      vertices: em?.isActive ? em.vertices.length : 0,
      edges: em?.isActive ? em.edges.length : 0,
      faces: em?.isActive ? em.faces.length : 0,
      seams: em?.isActive ? em.uvSeams.size : 0,
    },
    selected: {
      vertices: em?.isActive ? em.selectedVertices.size : 0,
      edges: em?.isActive ? em.selectedEdges.size : 0,
      faces: em?.isActive ? em.selectedFaces.size : 0,
    },
  };
}

function prepareEditSession(ctx, em, agentId, reqCtx, toolId) {
  if (!agentId) return null;
  const mesh = ctx.mesh(agentId);
  if (em.isActive && em.targetMesh === mesh) return null;
  const pending = em.prepareEntry?.(mesh);
  return pending?.then(ready => {
    assertWritable(reqCtx, toolId);
    if (!ready || ctx.mesh(agentId) !== mesh) invalid('Edit target changed while loading.', toolId);
  });
}

function ensureActiveEditSession(ctx, em, agentId, toolId) {
  if (agentId) {
    const mesh = ctx.mesh(agentId);
    if (!em.isActive || em.targetMesh !== mesh) {
      if (em.isActive) em.exit();
      const entered = em.enter(mesh);
      if (!entered) invalid(`Failed to enter Edit Mode for '${agentId}'.`, toolId);
    }
  }
  if (!em.isActive || !em.targetMesh) {
    invalid('Edit Mode is not active. Call edit.enter(agentId) first or pass agentId.', toolId);
  }
  return em.targetMesh;
}

function normalizeVec3(arr, name, toolId) {
  if (!Array.isArray(arr) || arr.length !== 3 || !arr.every((v) => typeof v === 'number' && Number.isFinite(v))) {
    invalid(`${name} must be a 3-number array.`, toolId);
  }
  return arr;
}

/**
 * Semantic spatial/normal selection directly over EditMode logical faces/edges/vertices.
 * Uses Rust WASM `selectFacesSpatialInWasm` on the mesh geometry when selecting faces.
 */
async function applySemanticEditRegion(reqCtx, em, region, { replace = true, forceJs = false } = {}) {
  if (!region || typeof region !== 'object') invalid('region must be an object.', 'edit.select');
  const mode = String(region.mode || '').toLowerCase();
  if (!['box', 'sphere', 'normal'].includes(mode)) {
    invalid("region.mode must be 'box', 'sphere', or 'normal'.", 'edit.select');
  }
  const space = region.space || 'local';
  if (!['local', 'world'].includes(space)) invalid("region.space must be 'local' or 'world'.", 'edit.select');
  if (mode === 'normal' && em.selectionMode !== 'face') {
    invalid("region.mode 'normal' requires face selectionMode.", 'edit.select');
  }

  // Validate ALL region parameters BEFORE mutating selection sets
  let validatedBox = null;
  let validatedSphere = null;
  let validatedNormal = null;
  if (mode === 'box') {
    const min = normalizeVec3(region.min, 'region.min', 'edit.select');
    const max = normalizeVec3(region.max, 'region.max', 'edit.select');
    if (min[0] > max[0] || min[1] > max[1] || min[2] > max[2]) {
      invalid('region.min must not exceed region.max.', 'edit.select');
    }
    validatedBox = { min, max };
  } else if (mode === 'sphere') {
    const center = normalizeVec3(region.center, 'region.center', 'edit.select');
    const radius = Number(region.radius);
    if (!Number.isFinite(radius) || radius < 0) invalid('region.radius must be a finite number >= 0.', 'edit.select');
    validatedSphere = { center, radius };
  } else {
    const n = normalizeVec3(region.normal ?? region.direction, 'region.normal', 'edit.select');
    const len = Math.hypot(n[0], n[1], n[2]);
    if (len <= 1e-12) invalid('region.normal must be nonzero.', 'edit.select');
    const deg = region.angleLimit !== undefined ? Number(region.angleLimit) : 30;
    if (!Number.isFinite(deg) || deg < 0 || deg > 180) invalid('region.angleLimit must be in [0, 180].', 'edit.select');
    validatedNormal = { normal: [n[0] / len, n[1] / len, n[2] / len], cosLimit: Math.cos((deg * Math.PI) / 180) };
  }

  const mesh = em.targetMesh;
  if (space === 'world') mesh.updateWorldMatrix(true, false);
  const worldMat = space === 'world' ? mesh.matrixWorld : null;
  const handedness = worldMat && worldMat.determinant() < 0 ? -1 : 1;

  // Fast Rust WASM path when selecting faces via box/sphere/normal
  const geom = mesh.geometry;
  const posAttr = geom?.attributes?.position;
  if (em.selectionMode === 'face' && posAttr && !forceJs) {
    await initMeshKernel().catch(() => {});
    reqCtx.assertActive();
    if (isMeshKernelReady()) {
      const wasmDesc = mode === 'box'
        ? { mode: 'box', min: validatedBox.min, max: validatedBox.max }
        : mode === 'sphere'
          ? { mode: 'sphere', center: validatedSphere.center, radius: validatedSphere.radius }
          : { mode: 'normal', normal: validatedNormal.normal, cosLimit: validatedNormal.cosLimit, handedness };

      let positions;
      if (worldMat) {
        positions = new Float32Array(posAttr.count * 3);
        const v = new THREE.Vector3();
        for (let i = 0; i < posAttr.count; i++) {
          v.fromBufferAttribute(posAttr, i).applyMatrix4(worldMat);
          positions[i * 3] = v.x;
          positions[i * 3 + 1] = v.y;
          positions[i * 3 + 2] = v.z;
        }
      } else if (!posAttr.isInterleavedBufferAttribute && posAttr.array instanceof Float32Array) {
        positions = posAttr.array;
      } else {
        positions = new Float32Array(posAttr.count * 3);
        for (let i = 0; i < posAttr.count; i++) {
          positions[i * 3] = posAttr.getX(i);
          positions[i * 3 + 1] = posAttr.getY(i);
          positions[i * 3 + 2] = posAttr.getZ(i);
        }
      }
      const indices = geom.index
        ? (geom.index.array instanceof Uint32Array ? geom.index.array : new Uint32Array(geom.index.array))
        : null;
      const triHits = selectFacesSpatialInWasm(positions, indices, wasmDesc);
      if (triHits !== null) {
        if (replace) {
          em.selectedVertices.clear();
          em.selectedEdges.clear();
          em.selectedFaces.clear();
        }
        const triMap = em.triangleToFaceMap;
        for (const triIdx of triHits) {
          const faceId = Array.isArray(triMap) && triIdx < triMap.length ? triMap[triIdx] : triIdx;
          if (faceId >= 0 && faceId < em.faces.length) em.selectedFaces.add(faceId);
        }
        em.updateVisuals();
        em.updateGizmoProxy();
        return { accelBackend: 'rust-wasm' };
      }
    }
  }

  reqCtx.assertActive();
  if (replace) {
    em.selectedVertices.clear();
    em.selectedEdges.clear();
    em.selectedFaces.clear();
  }

  // Fallback JS evaluation directly on logical vertices / edges / faces
  const toSpace = (p) => (worldMat ? p.clone().applyMatrix4(worldMat) : p);
  const normalMat = worldMat ? new THREE.Matrix3().getNormalMatrix(worldMat) : null;
  const toNormal = (n) => (normalMat ? n.clone().applyMatrix3(normalMat).normalize() : n);

  const box = validatedBox ? new THREE.Box3(new THREE.Vector3(...validatedBox.min), new THREE.Vector3(...validatedBox.max)) : null;
  const sphereCenter = validatedSphere ? new THREE.Vector3(...validatedSphere.center) : null;
  const sphereRadius = validatedSphere ? validatedSphere.radius : 0;
  const normalDir = validatedNormal ? new THREE.Vector3(...validatedNormal.normal) : null;
  const cosLimit = validatedNormal ? validatedNormal.cosLimit - 1e-12 : 0;

  const pointMatches = (pt) => {
    const p = toSpace(pt);
    if (box) return box.containsPoint(p);
    if (sphereCenter) return p.distanceTo(sphereCenter) <= sphereRadius;
    return false;
  };

  if (em.selectionMode === 'vertex') {
    for (let i = 0; i < em.vertices.length; i++) {
      if (pointMatches(em.vertices[i])) em.selectedVertices.add(i);
    }
  } else if (em.selectionMode === 'edge') {
    const mid = new THREE.Vector3();
    for (let i = 0; i < em.edges.length; i++) {
      const e = em.edges[i];
      mid.addVectors(em.vertices[e.v0], em.vertices[e.v1]).multiplyScalar(0.5);
      if (pointMatches(mid)) em.selectedEdges.add(i);
    }
  } else {
    for (let i = 0; i < em.faces.length; i++) {
      const f = em.faces[i];
      if (mode === 'normal') {
        if (toNormal(f.normal).dot(normalDir) >= cosLimit) em.selectedFaces.add(i);
      } else if (pointMatches(f.centroid)) {
        em.selectedFaces.add(i);
      }
    }
  }

  em.updateVisuals();
  em.updateGizmoProxy();
  return { accelBackend: 'js' };
}

function resolveModifierIndex(stack, indexOrId, toolId) {
  if (typeof indexOrId === 'number' && Number.isInteger(indexOrId)) {
    if (indexOrId < 0 || indexOrId >= stack.length) {
      invalid(`Modifier index ${indexOrId} out of bounds (0..${stack.length - 1}).`, toolId);
    }
    return indexOrId;
  }
  if (typeof indexOrId === 'string' && indexOrId.trim()) {
    const idx = stack.findIndex((d) => d.id === indexOrId.trim());
    if (idx === -1) {
      throw new AgentError('E_NOT_FOUND', `Modifier id '${indexOrId}' was not found on mesh.`, '', toolId);
    }
    return idx;
  }
  invalid('indexOrId must be an integer index or modifier id string.', toolId);
}

function resolveBooleanParams(ctx, rawType, params, toolId) {
  const out = { ...(params || {}) };
  if (rawType === 'boolean' && out.targetAgentId) {
    const cutter = ctx.mesh(out.targetAgentId);
    out.targetId = cutter.userData?.id || cutter.uuid;
    out.targetName = cutter.name;
    delete out.targetAgentId;
  }
  return out;
}

function normalizeModifierError(err, reqCtx, toolId) {
  if (err instanceof AgentError) return err;
  if (reqCtx.execCtx?.signal?.aborted || err?.name === 'AbortError' || err?.cancelled) {
    const isTimeout = reqCtx.execCtx?.signal?.reason?.code === 'E_TIMEOUT';
    return new AgentError(isTimeout ? 'E_TIMEOUT' : 'E_CANCELLED', err?.message || 'Modifier operation cancelled.', '', toolId);
  }
  if (err?.budget) return new AgentError('E_TOO_LARGE', err.message, '', toolId);
  return new AgentError('E_MODIFIER_OP', String(err?.message || err), '', toolId);
}

export function createEditAndModifierTools(ctx) {
  const runEditMutation = async (reqCtx, toolId, agentId, fn) => {
    assertWritable(reqCtx, toolId);
    const em = ensureEditMode(ctx);
    const pending = prepareEditSession(ctx, em, agentId, reqCtx, toolId);
    if (pending) await pending;
    ensureActiveEditSession(ctx, em, agentId, toolId);
    return reqCtx.mutate(toolId, async () => {
      const prevSuppress = em._suppressUndo;
      em._suppressUndo = true;
      try {
        const extra = await fn(em);
        ctx.changed();
        return { ...editStatusSnapshot(ctx, em), ...(extra || {}) };
      } finally {
        em._suppressUndo = prevSuppress;
      }
    }, { txMode: 'deep' });
  };

  const edit = {
    status(reqCtx) {
      reqCtx.assertActive();
      return editStatusSnapshot(ctx, ctx.app.editMode || null);
    },

    async enter(reqCtx, agentId) {
      assertWritable(reqCtx, 'edit.enter');
      if (!agentId) invalid('edit.enter requires agentId.', 'edit.enter');
      const mesh = ctx.mesh(agentId);
      const em = ensureEditMode(ctx);
      const pending = prepareEditSession(ctx, em, agentId, reqCtx, 'edit.enter');
      if (pending) await pending;
      if (em.isActive && em.targetMesh !== mesh) em.exit();
      const entered = em.enter(mesh);
      if (!entered) invalid(`Failed to enter Edit Mode for '${agentId}'.`, 'edit.enter');
      return editStatusSnapshot(ctx, em);
    },

    exit(reqCtx) {
      assertWritable(reqCtx, 'edit.exit');
      const em = ctx.app.editMode;
      em?.cancelPendingEntry?.();
      if (em?.isActive) em.exit();
      return editStatusSnapshot(ctx, em || null);
    },

    setMode(reqCtx, mode) {
      assertWritable(reqCtx, 'edit.setMode');
      const m = String(mode || '').toLowerCase();
      if (!['vertex', 'edge', 'face'].includes(m)) {
        invalid("mode must be 'vertex', 'edge', or 'face'.", 'edit.setMode');
      }
      const em = ensureEditMode(ctx);
      em.setMode(m);
      return editStatusSnapshot(ctx, em);
    },

    async select(reqCtx, input = {}) {
      assertWritable(reqCtx, 'edit.select');
      if (!input || typeof input !== 'object' || Array.isArray(input)) {
        invalid('edit.select requires an options object.', 'edit.select');
      }
      const em = ensureEditMode(ctx);
      const pending = prepareEditSession(ctx, em, input.agentId, reqCtx, 'edit.select');
      if (pending) await pending;
      ensureActiveEditSession(ctx, em, input.agentId, 'edit.select');
      if (input.selectionMode) {
        const sm = String(input.selectionMode).toLowerCase();
        if (!['vertex', 'edge', 'face'].includes(sm)) invalid("selectionMode must be 'vertex', 'edge', or 'face'.", 'edit.select');
        em.setMode(sm);
      }

      let accelBackend = 'js';
      const replace = input.replace !== false;

      if (input.region) {
        const res = await applySemanticEditRegion(reqCtx, em, input.region, { replace, forceJs: Boolean(input.forceJs) });
        accelBackend = res.accelBackend;
        return { ...editStatusSnapshot(ctx, em), accelBackend };
      }

      const action = input.action ? String(input.action).toLowerCase() : null;
      if (action === 'all') em.selectAll();
      else if (action === 'none' || action === 'deselect') em.deselectAll();
      else if (action === 'toggle') em.toggleSelectAll();
      else if (action === 'linked') em.selectLinked();
      else if (action === 'more') em.selectMore();
      else if (action === 'less') em.selectLess();
      else if (action === 'seams') em.selectSeams();
      else if (action === 'loop') {
        const idx = Number(input.edgeIndex ?? input.index ?? 0);
        if (!Number.isInteger(idx) || idx < 0 || idx >= em.edges.length) invalid(`Invalid edgeIndex ${idx}.`, 'edit.select');
        em.selectEdgeLoop(idx, !replace);
      } else if (action === 'ring') {
        const idx = Number(input.edgeIndex ?? input.index ?? 0);
        if (!Number.isInteger(idx) || idx < 0 || idx >= em.edges.length) invalid(`Invalid edgeIndex ${idx}.`, 'edit.select');
        em.selectRing(idx);
      } else if (action) {
        invalid(`Unknown select action '${action}'.`, 'edit.select');
      } else {
        if (replace) {
          em.selectedVertices.clear();
          em.selectedEdges.clear();
          em.selectedFaces.clear();
        }
        if (Array.isArray(input.vertices)) {
          em.setMode('vertex');
          for (const idx of input.vertices) {
            if (!Number.isInteger(idx) || idx < 0 || idx >= em.vertices.length) invalid(`Invalid vertex index ${idx}.`, 'edit.select');
            em.selectedVertices.add(idx);
          }
        }
        if (Array.isArray(input.edges)) {
          em.setMode('edge');
          for (const idx of input.edges) {
            if (!Number.isInteger(idx) || idx < 0 || idx >= em.edges.length) invalid(`Invalid edge index ${idx}.`, 'edit.select');
            em.selectedEdges.add(idx);
          }
        }
        if (Array.isArray(input.faces)) {
          em.setMode('face');
          for (const idx of input.faces) {
            if (!Number.isInteger(idx) || idx < 0 || idx >= em.faces.length) invalid(`Invalid face index ${idx}.`, 'edit.select');
            em.selectedFaces.add(idx);
          }
        }
        em.updateVisuals();
        em.updateGizmoProxy();
      }
      return { ...editStatusSnapshot(ctx, em), accelBackend };
    },

    extrude(reqCtx, input = {}) {
      const distance = input.distance !== undefined ? Number(input.distance) : 0.5;
      if (!Number.isFinite(distance)) invalid('distance must be a finite number.', 'edit.extrude');
      return runEditMutation(reqCtx, 'edit.extrude', input.agentId, (em) => {
        em.extrude(distance);
        return { op: 'extrude', distance };
      });
    },

    inset(reqCtx, input = {}) {
      const offsetRatio = input.offsetRatio !== undefined ? Number(input.offsetRatio) : 0.25;
      if (!Number.isFinite(offsetRatio) || offsetRatio <= 0 || offsetRatio >= 1) {
        invalid('offsetRatio must be a finite number in (0, 1).', 'edit.inset');
      }
      return runEditMutation(reqCtx, 'edit.inset', input.agentId, (em) => {
        em.inset(offsetRatio);
        return { op: 'inset', offsetRatio };
      });
    },

    bevel(reqCtx, input = {}) {
      const width = input.width !== undefined ? Number(input.width) : 0.08;
      const segments = input.segments !== undefined ? Math.round(Number(input.segments)) : 1;
      if (!Number.isFinite(width) || width <= 0) invalid('width must be a finite positive number.', 'edit.bevel');
      if (!Number.isInteger(segments) || segments < 1 || segments > 16) invalid('segments must be an integer in [1, 16].', 'edit.bevel');
      return runEditMutation(reqCtx, 'edit.bevel', input.agentId, (em) => {
        em.bevel(width, segments);
        return { op: 'bevel', width, segments };
      });
    },

    subdivide(reqCtx, input = {}) {
      return runEditMutation(reqCtx, 'edit.subdivide', input?.agentId, (em) => {
        em.subdivide();
        return { op: 'subdivide' };
      });
    },

    loopCut(reqCtx, input = {}) {
      const edgeIndex = Number(input.edgeIndex ?? 0);
      const cuts = input.cuts !== undefined ? Math.round(Number(input.cuts)) : 1;
      const slideOffset = input.slideOffset !== undefined ? Number(input.slideOffset) : 0;
      if (!Number.isInteger(edgeIndex) || edgeIndex < 0) invalid('edgeIndex must be a non-negative integer.', 'edit.loopCut');
      if (!Number.isInteger(cuts) || cuts < 1 || cuts > 32) invalid('cuts must be an integer in [1, 32].', 'edit.loopCut');
      if (!Number.isFinite(slideOffset) || slideOffset < -1 || slideOffset > 1) invalid('slideOffset must be in [-1, 1].', 'edit.loopCut');
      return runEditMutation(reqCtx, 'edit.loopCut', input.agentId, (em) => {
        if (edgeIndex >= em.edges.length) invalid(`edgeIndex ${edgeIndex} out of bounds.`, 'edit.loopCut');
        em.loopCut(edgeIndex, cuts, slideOffset);
        return { op: 'loopCut', edgeIndex, cuts, slideOffset };
      });
    },

    merge(reqCtx, input = {}) {
      const mode = String(input.mode || 'center').toLowerCase();
      if (!['center', 'first', 'last', 'cursor', 'collapse', 'by_distance'].includes(mode)) {
        invalid(`Unsupported merge mode '${mode}'.`, 'edit.merge');
      }
      return runEditMutation(reqCtx, 'edit.merge', input.agentId, (em) => {
        em.merge(mode);
        return { op: 'merge', mode };
      });
    },

    dissolve(reqCtx, input = {}) {
      return runEditMutation(reqCtx, 'edit.dissolve', input?.agentId, (em) => {
        em.dissolveSelection();
        return { op: 'dissolve' };
      });
    },

    fill(reqCtx, input = {}) {
      return runEditMutation(reqCtx, 'edit.fill', input?.agentId, (em) => {
        em.fillOrMakeFace();
        return { op: 'fill' };
      });
    },

    bridge(reqCtx, input = {}) {
      return runEditMutation(reqCtx, 'edit.bridge', input?.agentId, (em) => {
        em.bridgeEdgeLoops();
        return { op: 'bridge' };
      });
    },

    delete(reqCtx, input = {}) {
      const mode = String(input.mode || 'auto').toLowerCase();
      if (!['auto', 'vertices', 'edges', 'faces', 'only_faces'].includes(mode)) {
        invalid(`Unsupported delete mode '${mode}'.`, 'edit.delete');
      }
      return runEditMutation(reqCtx, 'edit.delete', input.agentId, (em) => {
        em.deleteSelection(mode);
        return { op: 'delete', mode };
      });
    },

    translate(reqCtx, input = {}) {
      const d = normalizeVec3(input.delta, 'delta', 'edit.translate');
      return runEditMutation(reqCtx, 'edit.translate', input.agentId, (em) => {
        em.translateSelection(new THREE.Vector3(d[0], d[1], d[2]));
        return { op: 'translate', delta: d };
      });
    },

    markSeam(reqCtx, input = {}) {
      const clear = Boolean(input.clear);
      return runEditMutation(reqCtx, 'edit.markSeam', input.agentId, (em) => {
        if (clear) em.clearSeam();
        else em.markSeam(false);
        return { op: 'markSeam', clear };
      });
    },

    separate(reqCtx, input = {}) {
      return runEditMutation(reqCtx, 'edit.separate', input?.agentId, (em) => {
        const separated = em.separateSelection();
        const separatedAgentId = separated ? ctx.ids.assign(separated) : null;
        return { op: 'separate', separatedAgentId };
      });
    },
  };

  const modifier = {
    types(reqCtx) {
      reqCtx.assertActive();
      const entries = Object.entries(MODIFIER_TYPES).map(([type, Cls]) => ({
        type,
        displayName: getModifierDisplayName(type),
        defaultParams: Cls?.defaultParams ? JSON.parse(JSON.stringify(Cls.defaultParams)) : {},
      }));
      return { count: entries.length, aliases: { ...MODIFIER_ALIASES }, types: entries };
    },

    list(reqCtx, agentId) {
      reqCtx.assertActive();
      if (!agentId) invalid('modifier.list requires agentId.', 'modifier.list');
      const mesh = ctx.mesh(agentId);
      const stack = getStack(mesh).map((d, index) => ({
        index,
        id: d.id,
        type: d.type,
        name: d.name,
        enabled: d.enabled !== false,
        params: JSON.parse(JSON.stringify(d.params || {})),
      }));
      return {
        meshAgentId: agentId,
        count: stack.length,
        stackRevision: mesh.userData?.stackRevision || 0,
        hasBaseGeometry: Boolean(mesh.userData?.baseGeometry),
        modifiers: stack,
      };
    },

    async add(reqCtx, agentId, type, params = {}) {
      assertWritable(reqCtx, 'modifier.add');
      if (!agentId) invalid('modifier.add requires agentId.', 'modifier.add');
      const rawType = String(type || '').trim().toLowerCase();
      const normType = MODIFIER_ALIASES[rawType] || rawType;
      if (!MODIFIER_TYPES[normType]) {
        invalid(`Unknown modifier type '${type}'. Use modifier.types() to inspect valid types.`, 'modifier.add');
      }
      if (params !== null && (typeof params !== 'object' || Array.isArray(params))) {
        invalid('params must be a JSON object.', 'modifier.add');
      }
      const mesh = ctx.mesh(agentId);
      const resolvedParams = resolveBooleanParams(ctx, normType, params || {}, 'modifier.add');
      return reqCtx.mutate('modifier.add', async () => {
        try {
          await addModifier(mesh, normType, resolvedParams, {
            sceneManager: ctx.sceneManager,
            signal: reqCtx.execCtx?.signal,
            recordHistory: false,
          });
        } catch (err) {
          throw normalizeModifierError(err, reqCtx, 'modifier.add');
        }
        ctx.changed();
        const stack = getStack(mesh);
        const added = stack[stack.length - 1];
        const pos = mesh.geometry?.attributes?.position;
        const tris = mesh.geometry?.index ? Math.floor(mesh.geometry.index.count / 3) : Math.floor((pos?.count || 0) / 3);
        return {
          meshAgentId: agentId,
          modifierId: added?.id || null,
          index: stack.length - 1,
          type: normType,
          count: stack.length,
          vertices: pos?.count || 0,
          triangles: tris,
        };
      }, { txMode: 'deep' });
    },

    async update(reqCtx, agentId, indexOrId, params = {}) {
      assertWritable(reqCtx, 'modifier.update');
      if (!agentId) invalid('modifier.update requires agentId.', 'modifier.update');
      if (!params || typeof params !== 'object' || Array.isArray(params)) invalid('params must be a JSON object.', 'modifier.update');
      const mesh = ctx.mesh(agentId);
      const stack = getStack(mesh);
      const index = resolveModifierIndex(stack, indexOrId, 'modifier.update');
      const normType = stack[index].type;
      const resolvedParams = resolveBooleanParams(ctx, normType, params, 'modifier.update');
      return reqCtx.mutate('modifier.update', async () => {
        try {
          await updateModifier(mesh, index, resolvedParams, {
            sceneManager: ctx.sceneManager,
            signal: reqCtx.execCtx?.signal,
            recordHistory: false,
          });
        } catch (err) {
          throw normalizeModifierError(err, reqCtx, 'modifier.update');
        }
        ctx.changed();
        const updated = getStack(mesh)[index];
        return { meshAgentId: agentId, index, modifierId: updated?.id || null, type: normType, params: updated?.params || {} };
      }, { txMode: 'deep' });
    },

    async remove(reqCtx, agentId, indexOrId) {
      assertWritable(reqCtx, 'modifier.remove');
      if (!agentId) invalid('modifier.remove requires agentId.', 'modifier.remove');
      const mesh = ctx.mesh(agentId);
      const stack = getStack(mesh);
      const index = resolveModifierIndex(stack, indexOrId, 'modifier.remove');
      const removedId = stack[index].id;
      return reqCtx.mutate('modifier.remove', async () => {
        try {
          await removeModifier(mesh, index, {
            sceneManager: ctx.sceneManager,
            signal: reqCtx.execCtx?.signal,
            recordHistory: false,
          });
        } catch (err) {
          throw normalizeModifierError(err, reqCtx, 'modifier.remove');
        }
        ctx.changed();
        return { meshAgentId: agentId, removedIndex: index, removedId, count: getStack(mesh).length };
      }, { txMode: 'deep' });
    },

    async toggle(reqCtx, agentId, indexOrId, enabled = null) {
      assertWritable(reqCtx, 'modifier.toggle');
      if (!agentId) invalid('modifier.toggle requires agentId.', 'modifier.toggle');
      const mesh = ctx.mesh(agentId);
      const stack = getStack(mesh);
      const index = resolveModifierIndex(stack, indexOrId, 'modifier.toggle');
      const currentlyEnabled = stack[index].enabled !== false;
      const targetEnabled = typeof enabled === 'boolean' ? enabled : !currentlyEnabled;
      if (targetEnabled === currentlyEnabled) {
        return { meshAgentId: agentId, index, modifierId: stack[index].id, enabled: currentlyEnabled, changed: false };
      }
      return reqCtx.mutate('modifier.toggle', async () => {
        try {
          await toggleModifier(mesh, index, {
            sceneManager: ctx.sceneManager,
            signal: reqCtx.execCtx?.signal,
            recordHistory: false,
          });
        } catch (err) {
          throw normalizeModifierError(err, reqCtx, 'modifier.toggle');
        }
        ctx.changed();
        return { meshAgentId: agentId, index, modifierId: getStack(mesh)[index]?.id || null, enabled: targetEnabled, changed: true };
      }, { txMode: 'deep' });
    },

    async reorder(reqCtx, agentId, from, to) {
      assertWritable(reqCtx, 'modifier.reorder');
      if (!agentId) invalid('modifier.reorder requires agentId.', 'modifier.reorder');
      const mesh = ctx.mesh(agentId);
      const stack = getStack(mesh);
      const fromIdx = resolveModifierIndex(stack, from, 'modifier.reorder');
      if (!Number.isInteger(to) || to < 0 || to >= stack.length) {
        invalid(`Target index ${to} out of bounds (0..${stack.length - 1}).`, 'modifier.reorder');
      }
      return reqCtx.mutate('modifier.reorder', async () => {
        try {
          await reorderModifier(mesh, fromIdx, to, {
            sceneManager: ctx.sceneManager,
            signal: reqCtx.execCtx?.signal,
            recordHistory: false,
          });
        } catch (err) {
          throw normalizeModifierError(err, reqCtx, 'modifier.reorder');
        }
        ctx.changed();
        return { meshAgentId: agentId, from: fromIdx, to, order: getStack(mesh).map((d) => d.id) };
      }, { txMode: 'deep' });
    },

    async bake(reqCtx, agentId, upTo = null) {
      assertWritable(reqCtx, 'modifier.bake');
      if (!agentId) invalid('modifier.bake requires agentId.', 'modifier.bake');
      const mesh = ctx.mesh(agentId);
      const stack = getStack(mesh);
      if (!stack.length) {
        return { meshAgentId: agentId, bakedCount: 0, remainingCount: 0 };
      }
      const endIndex = upTo == null ? stack.length - 1 : resolveModifierIndex(stack, upTo, 'modifier.bake');
      return reqCtx.mutate('modifier.bake', async () => {
        try {
          await bakeModifiers(mesh, endIndex, {
            sceneManager: ctx.sceneManager,
            signal: reqCtx.execCtx?.signal,
            recordHistory: false,
          });
        } catch (err) {
          throw normalizeModifierError(err, reqCtx, 'modifier.bake');
        }
        ctx.changed();
        const remaining = getStack(mesh).length;
        const pos = mesh.geometry?.attributes?.position;
        const tris = mesh.geometry?.index ? Math.floor(mesh.geometry.index.count / 3) : Math.floor((pos?.count || 0) / 3);
        return {
          meshAgentId: agentId,
          bakedCount: endIndex + 1,
          remainingCount: remaining,
          vertices: pos?.count || 0,
          triangles: tris,
        };
      }, { txMode: 'deep' });
    },

    async evaluate(reqCtx, agentId, opts = {}) {
      reqCtx.assertActive();
      if (!agentId) invalid('modifier.evaluate requires agentId.', 'modifier.evaluate');
      const mesh = ctx.mesh(agentId);
      const quality = opts?.quality === 'preview' ? 'preview' : opts?.quality === 'render' ? 'render' : 'final';
      let geometry;
      try {
        geometry = await evaluateStack(mesh, {
          quality,
          signal: reqCtx.execCtx?.signal,
          sceneManager: ctx.sceneManager,
        });
        reqCtx.assertActive();
        const pos = geometry?.attributes?.position;
        const tris = geometry?.index ? Math.floor(geometry.index.count / 3) : Math.floor((pos?.count || 0) / 3);
        return {
          meshAgentId: agentId,
          quality,
          modifierCount: getStack(mesh).length,
          vertices: pos?.count || 0,
          triangles: tris,
        };
      } catch (err) {
        throw normalizeModifierError(err, reqCtx, 'modifier.evaluate');
      } finally {
        if (geometry && geometry !== mesh.geometry && geometry !== mesh.userData?.baseGeometry) {
          geometry.dispose?.();
        }
      }
    },
  };

  return { edit, modifier };
}

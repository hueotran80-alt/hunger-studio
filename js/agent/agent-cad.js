/**
 * @file agent-cad.js
 * @description AgentAPI B-Rep CAD adapter (`cad.*`) backed strictly by the isolated
 * lazy LGPL-2.1 OpenCASCADE Web Worker (`js/core/cad-occt-client.js`).
 * Zero direct dependency on LGPL-2.1 kernel modules; communicates 100% via postMessage.
 */
import * as THREE from 'three';
import { AgentError, vec } from './agent-core.js';
import {
  isOcctWorkerActive,
  importStepToGeometry,
  importBrepToGeometry,
  importIgesToGeometry,
  createCadPrimitiveGeometry,
  booleanCadBrep,
  filletCadBrep,
  chamferCadBrep,
  extrudeCadBrep,
  revolveCadBrep,
  shellCadBrep,
  inspectCadBrep,
  healCadBrep,
  exportCadToStep,
} from '../core/cad-occt-client.js';

const SUPPORTED_PRIMITIVES = Object.freeze(['box', 'cylinder', 'sphere', 'cone', 'torus']);
const SUPPORTED_BOOLEANS = Object.freeze(['cut', 'fuse', 'common', 'union', 'intersect']);
const SUPPORTED_OPS = Object.freeze([
  'status', 'primitive', 'boolean', 'fillet', 'chamfer', 'extrude', 'revolve',
  'shell', 'inspect', 'heal', 'importStep', 'importBrep', 'importIges', 'exportStep',
]);

function invalid(message, toolId = '') {
  throw new AgentError('E_INVALID_ARG', message, '', toolId);
}

function assertWritable(reqCtx, toolId) {
  reqCtx.assertActive();
  if (reqCtx.execCtx?.readOnly) {
    throw new AgentError('E_PERMISSION', `readOnly context forbids mutating scene ("${toolId}").`, '', toolId);
  }
}

function requireObject(value, name, toolId = '') {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    invalid(`${name} must be a JSON object.`, toolId);
  }
  return value;
}

function requirePositiveNumber(value, name, toolId = '') {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    invalid(`${name} must be a finite positive number.`, toolId);
  }
  return value;
}

function requireBrepOfMesh(ctx, agentId, toolId) {
  const mesh = ctx.mesh(agentId);
  const brep = mesh.geometry?.userData?.occtBrep;
  if (typeof brep !== 'string' || !brep.trim()) {
    invalid(`Object '${agentId}' does not carry exact OCCT B-Rep data (occtBrep). Create it with cad.primitive/cad.extrude or import STEP/BREP/IGES first.`, toolId);
  }
  return { mesh, brep };
}

function workerOptions(reqCtx, input = {}) {
  const opts = {};
  if (reqCtx.execCtx?.signal) opts.signal = reqCtx.execCtx.signal;
  if (Number.isFinite(reqCtx.execCtx?.timeoutMs) && reqCtx.execCtx.timeoutMs > 0) {
    opts.timeoutMs = reqCtx.execCtx.timeoutMs;
  }
  if (Number.isFinite(input.linearDeflection) && input.linearDeflection > 0) {
    opts.linearDeflection = input.linearDeflection;
  }
  if (Number.isFinite(input.angularDeflection) && input.angularDeflection > 0) {
    opts.angularDeflection = input.angularDeflection;
  }
  return opts;
}

function normalizeCadError(err, reqCtx, toolId) {
  if (err instanceof AgentError) return err;
  if (reqCtx.execCtx?.signal?.aborted || err?.name === 'AbortError') {
    const isTimeout = reqCtx.execCtx?.signal?.reason?.code === 'E_TIMEOUT';
    return new AgentError(isTimeout ? 'E_TIMEOUT' : 'E_CANCELLED', err?.message || 'CAD operation cancelled.', '', toolId);
  }
  const msg = String(err?.message || err || 'OCCT CAD operation failed.');
  if (/timeout/i.test(msg)) return new AgentError('E_TIMEOUT', msg, '', toolId);
  if (/invalid|matched 0|requires|unsupported|must be/i.test(msg)) return new AgentError('E_INVALID_ARG', msg, '', toolId);
  return new AgentError('E_CAD_OP', msg, '', toolId);
}

function createCadMaterial(color = 0x8ea0b5) {
  return new THREE.MeshStandardMaterial({
    color,
    roughness: 0.35,
    metalness: 0.45,
  });
}

function summarizeMeshGeometry(mesh, agentId, extra = {}) {
  const geom = mesh.geometry;
  const pos = geom?.attributes?.position;
  const tris = geom?.index ? Math.floor(geom.index.count / 3) : Math.floor((pos?.count || 0) / 3);
  const ud = geom?.userData || {};
  return {
    agentId,
    name: mesh.name,
    vertices: pos?.count || 0,
    triangles: tris,
    hasBrep: typeof ud.occtBrep === 'string' && ud.occtBrep.length > 0,
    valid: ud.valid !== undefined ? Boolean(ud.valid) : true,
    bounds: ud.bounds || null,
    position: vec(mesh.position),
    ...extra,
  };
}

const ALLOWED_SELECTOR_KEYS = new Set([
  'all', 'indices', 'axis', 'normal', 'plane', 'box', 'curveType', 'surfaceType',
  'minLength', 'maxLength', 'angleToleranceDeg', 'planeTolerance',
]);

function validateTopologySelector(selector, label, toolId) {
  if (selector === undefined || selector === null || selector === 'all') return;
  if (Array.isArray(selector)) {
    for (const idx of selector) {
      if (!Number.isInteger(idx) || idx < 0) {
        invalid(`${label} array entries must be non-negative integers.`, toolId);
      }
    }
    return;
  }
  if (typeof selector !== 'object') {
    invalid(`${label} must be 'all', an integer index array, or a selector object.`, toolId);
  }
  for (const key of Object.keys(selector)) {
    if (!ALLOWED_SELECTOR_KEYS.has(key)) {
      invalid(`Unknown ${label} key: "${key}".`, toolId);
    }
  }
  const hasFilter = selector.indices !== undefined || selector.axis !== undefined
    || selector.normal !== undefined || selector.plane !== undefined
    || selector.box !== undefined || selector.curveType !== undefined
    || selector.surfaceType !== undefined || selector.minLength !== undefined
    || selector.maxLength !== undefined;
  if (selector.all === false && !hasFilter) {
    invalid(`${label} has all=false without any explicit topology filter.`, toolId);
  }
}

function validateRadiusOrArray(value, name, toolId) {
  if (Array.isArray(value)) {
    if (value.length === 0) invalid(`${name} array must not be empty.`, toolId);
    for (const item of value) {
      if (typeof item === 'number') {
        if (!Number.isFinite(item) || item <= 0) invalid(`${name} entries must be finite positive numbers.`, toolId);
      } else if (item && typeof item === 'object' && !Array.isArray(item)) {
        const s = Number(item.start ?? item.distance1);
        const e = Number(item.end ?? item.distance2);
        if (!Number.isFinite(s) || !Number.isFinite(e) || s < 0 || e < 0 || (s === 0 && e === 0)) {
          invalid(`${name} object entries must have finite non-negative start/end (or distance1/distance2) values.`, toolId);
        }
      } else {
        invalid(`${name} array contains an invalid entry.`, toolId);
      }
    }
    return value;
  }
  return requirePositiveNumber(value, name, toolId);
}

function matrixToOcctRowMajor(mat4, toolId) {
  const pos = new THREE.Vector3();
  const quat = new THREE.Quaternion();
  const scale = new THREE.Vector3();
  mat4.decompose(pos, quat, scale);
  if (Math.abs(scale.x) <= 1e-9 || Math.abs(scale.y) <= 1e-9 || Math.abs(scale.z) <= 1e-9) {
    invalid('Cannot apply singular (zero) world scale to CAD B-Rep.', toolId);
  }
  const uniform = Math.abs(scale.x - scale.y) <= 1e-5 && Math.abs(scale.y - scale.z) <= 1e-5 && scale.x > 0;
  const e = mat4.elements;
  const isIdentity = Math.abs(e[0] - 1) < 1e-6 && Math.abs(e[5] - 1) < 1e-6 && Math.abs(e[10] - 1) < 1e-6
    && Math.abs(e[12]) < 1e-6 && Math.abs(e[13]) < 1e-6 && Math.abs(e[14]) < 1e-6
    && Math.abs(e[1]) < 1e-6 && Math.abs(e[2]) < 1e-6 && Math.abs(e[4]) < 1e-6
    && Math.abs(e[6]) < 1e-6 && Math.abs(e[8]) < 1e-6 && Math.abs(e[9]) < 1e-6;
  if (isIdentity) return { matrix: null, affine: false };
  const matrix = [
    e[0], e[4], e[8], e[12],
    e[1], e[5], e[9], e[13],
    e[2], e[6], e[10], e[14],
  ];
  return { matrix, affine: !uniform };
}

function computeMatrixForStepExport(mesh) {
  mesh.updateWorldMatrix(true, false);
  return matrixToOcctRowMajor(mesh.matrixWorld, 'cad.exportStep');
}

function computeRelativeToolMatrix(targetMesh, toolMesh) {
  targetMesh.updateWorldMatrix(true, false);
  toolMesh.updateWorldMatrix(true, false);
  const det = targetMesh.matrixWorld.determinant();
  if (!Number.isFinite(det) || Math.abs(det) <= 1e-12) {
    invalid('Target CAD mesh has singular world transform.', 'cad.boolean');
  }
  const rel = targetMesh.matrixWorld.clone().invert().multiply(toolMesh.matrixWorld);
  const { matrix, affine } = matrixToOcctRowMajor(rel, 'cad.boolean');
  return { matrixB: matrix, affineB: affine };
}

function isDescendantOf(node, ancestor) {
  let cur = node;
  while (cur) {
    if (cur === ancestor) return true;
    cur = cur.parent || null;
  }
  return false;
}

function applyTransformOverrides(mesh, input = {}) {
  if (Array.isArray(input.position) && input.position.length === 3) {
    mesh.position.set(Number(input.position[0]) || 0, Number(input.position[1]) || 0, Number(input.position[2]) || 0);
  }
  if (Array.isArray(input.rotation) && input.rotation.length === 3) {
    mesh.rotation.set(Number(input.rotation[0]) || 0, Number(input.rotation[1]) || 0, Number(input.rotation[2]) || 0);
  }
  if (Array.isArray(input.scale) && input.scale.length === 3) {
    mesh.scale.set(Number(input.scale[0]) || 1, Number(input.scale[1]) || 1, Number(input.scale[2]) || 1);
  }
}

async function commitNewCadMesh(ctx, reqCtx, toolId, geometry, input = {}, meta = {}, commitOpts = {}) {
  let material = null;
  let committed = false;
  try {
    reqCtx.assertActive();
    material = createCadMaterial(input.color ?? 0x8ea0b5);
    const mesh = new THREE.Mesh(geometry, material);
    mesh.name = String(input.name || meta.defaultName || 'CAD_Solid');
    mesh.castShadow = true;
    mesh.receiveShadow = true;

    const inheritFrom = commitOpts.inheritTransformFrom || null;
    const removeObj = commitOpts.removeObject || null;
    const hasTransformOverride = Array.isArray(input.position)
      || Array.isArray(input.rotation)
      || Array.isArray(input.scale);

    let targetParent = null;
    if (inheritFrom) {
      inheritFrom.updateWorldMatrix(true, false);
      const origParent = inheritFrom.parent || null;
      const rootContainer = ctx.sceneManager?.rootContainer || null;
      const parentIsRemoved = Boolean(removeObj && origParent && isDescendantOf(origParent, removeObj));
      if (!hasTransformOverride && !parentIsRemoved && origParent) {
        targetParent = origParent === rootContainer ? null : origParent;
        mesh.position.copy(inheritFrom.position);
        mesh.quaternion.copy(inheritFrom.quaternion);
        mesh.scale.copy(inheritFrom.scale);
      } else {
        targetParent = null;
        inheritFrom.matrixWorld.decompose(mesh.position, mesh.quaternion, mesh.scale);
        applyTransformOverrides(mesh, input);
      }
    } else {
      applyTransformOverrides(mesh, input);
    }
    mesh.updateMatrix();

    mesh.userData.cadMeta = { ...meta, updatedAt: Date.now() };
    const result = await reqCtx.mutate(toolId, () => {
      ctx.sceneManager.addObject(mesh, targetParent, false, false);
      const agentId = ctx.ids.assign(mesh);
      if (removeObj) {
        ctx.sceneManager.removeObject(removeObj, false, false);
      }
      ctx.changed();
      return summarizeMeshGeometry(mesh, agentId, meta.extra || {});
    }, { txMode: 'deep' });
    committed = true;
    return result;
  } catch (err) {
    if (!committed) {
      geometry.dispose?.();
      material?.dispose?.();
    }
    throw err;
  }
}

async function commitReplacedCadGeometry(ctx, reqCtx, toolId, mesh, agentId, geometry, meta = {}, extra = {}) {
  let committed = false;
  try {
    reqCtx.assertActive();
    const result = await reqCtx.mutate(toolId, () => {
      mesh.geometry = geometry;
      mesh.userData.cadMeta = { ...(mesh.userData.cadMeta || {}), ...meta, updatedAt: Date.now() };
      ctx.changed();
      return summarizeMeshGeometry(mesh, agentId, extra);
    }, { txMode: 'deep' });
    committed = true;
    return result;
  } catch (err) {
    if (!committed) {
      geometry.dispose?.();
    }
    throw err;
  }
}

export function createCadTools(ctx) {
  return {
    status(reqCtx) {
      reqCtx.assertActive();
      const brepObjects = ctx.scan()
        .filter((o) => o.isMesh && typeof o.geometry?.userData?.occtBrep === 'string' && o.geometry.userData.occtBrep.length > 0)
        .map((o) => ({ agentId: ctx.ids.assign(o), name: o.name }));
      return {
        workerActive: isOcctWorkerActive(),
        lgplIsolated: true,
        supportedPrimitives: [...SUPPORTED_PRIMITIVES],
        supportedBooleans: [...SUPPORTED_BOOLEANS],
        supportedOps: [...SUPPORTED_OPS],
        brepObjectCount: brepObjects.length,
        brepObjects,
      };
    },

    async primitive(reqCtx, input = {}) {
      assertWritable(reqCtx, 'cad.primitive');
      requireObject(input, 'options', 'cad.primitive');
      const kind = String(input.primitive || input.kind || 'box').toLowerCase();
      if (!SUPPORTED_PRIMITIVES.includes(kind)) {
        invalid(`Unsupported primitive '${kind}'. Use ${SUPPORTED_PRIMITIVES.join(', ')}.`, 'cad.primitive');
      }
      const filletRadius = input.filletRadius !== undefined ? Number(input.filletRadius) : 0;
      if (!Number.isFinite(filletRadius) || filletRadius < 0) {
        invalid('filletRadius must be a finite number >= 0.', 'cad.primitive');
      }
      const params = input.params && typeof input.params === 'object' ? input.params : input;
      let geometry;
      try {
        geometry = await createCadPrimitiveGeometry(kind, params, {
          ...workerOptions(reqCtx, input),
          filletRadius,
        });
      } catch (err) {
        throw normalizeCadError(err, reqCtx, 'cad.primitive');
      }
      return commitNewCadMesh(ctx, reqCtx, 'cad.primitive', geometry, input, {
        defaultName: `CAD_${kind[0].toUpperCase()}${kind.slice(1)}`,
        lastOp: 'primitive',
        primitive: kind,
        filletRadius,
        extra: { primitive: kind, filletRadius },
      });
    },

    async boolean(reqCtx, input = {}) {
      assertWritable(reqCtx, 'cad.boolean');
      requireObject(input, 'options', 'cad.boolean');
      const op = String(input.op || 'cut').toLowerCase();
      if (!SUPPORTED_BOOLEANS.includes(op)) {
        invalid(`Unsupported boolean op '${op}'. Use cut, fuse, or common.`, 'cad.boolean');
      }
      const targetId = input.targetId || input.agentId;
      const toolIdArg = input.toolId;
      if (!targetId || !toolIdArg) {
        invalid('cad.boolean requires targetId and toolId.', 'cad.boolean');
      }
      const { mesh: targetMesh, brep: brepA } = requireBrepOfMesh(ctx, targetId, 'cad.boolean');
      const { mesh: toolMesh, brep: brepB } = requireBrepOfMesh(ctx, toolIdArg, 'cad.boolean');
      const { matrixB, affineB } = computeRelativeToolMatrix(targetMesh, toolMesh);
      let geometry;
      try {
        geometry = await booleanCadBrep(brepA, brepB, op, {
          ...workerOptions(reqCtx, input),
          ...(matrixB ? { matrixB, affineB } : {}),
        });
      } catch (err) {
        throw normalizeCadError(err, reqCtx, 'cad.boolean');
      }
      const replaceTarget = input.replaceTarget !== false;
      const removeTool = Boolean(input.removeTool);
      const shouldRemoveTool = removeTool && toolMesh !== targetMesh;
      if (!replaceTarget) {
        return commitNewCadMesh(ctx, reqCtx, 'cad.boolean', geometry, input, {
          defaultName: `${targetMesh.name}_${op}`,
          lastOp: `boolean:${op}`,
          extra: { op, targetId, toolId: toolIdArg, removedTool: shouldRemoveTool },
        }, {
          inheritTransformFrom: targetMesh,
          removeObject: shouldRemoveTool ? toolMesh : null,
        });
      }
      let committed = false;
      try {
        reqCtx.assertActive();
        const result = await reqCtx.mutate('cad.boolean', () => {
          targetMesh.geometry = geometry;
          targetMesh.userData.cadMeta = { ...(targetMesh.userData.cadMeta || {}), lastOp: `boolean:${op}`, updatedAt: Date.now() };
          if (shouldRemoveTool) {
            ctx.sceneManager.removeObject(toolMesh, false, false);
          }
          ctx.changed();
          return summarizeMeshGeometry(targetMesh, targetId, { op, targetId, toolId: toolIdArg, removedTool: shouldRemoveTool });
        }, { txMode: 'deep' });
        committed = true;
        return result;
      } catch (err) {
        if (!committed) geometry.dispose?.();
        throw err;
      }
    },

    async fillet(reqCtx, input = {}) {
      assertWritable(reqCtx, 'cad.fillet');
      requireObject(input, 'options', 'cad.fillet');
      const agentId = input.agentId;
      if (!agentId) invalid('cad.fillet requires agentId.', 'cad.fillet');
      const radius = validateRadiusOrArray(input.radius, 'radius', 'cad.fillet');
      validateTopologySelector(input.edgeSelector, 'edgeSelector', 'cad.fillet');
      const { mesh, brep } = requireBrepOfMesh(ctx, agentId, 'cad.fillet');
      let geometry;
      try {
        geometry = await filletCadBrep(brep, {
          ...workerOptions(reqCtx, input),
          radius,
          edgeSelector: input.edgeSelector ?? 'all',
        });
      } catch (err) {
        throw normalizeCadError(err, reqCtx, 'cad.fillet');
      }
      const matchedEdges = geometry.userData?.matchedEdges || [];
      return commitReplacedCadGeometry(
        ctx, reqCtx, 'cad.fillet', mesh, agentId, geometry,
        { lastOp: 'fillet', radius, matchedEdgesCount: matchedEdges.length },
        { radius, matchedEdges, matchedEdgesCount: matchedEdges.length },
      );
    },

    async chamfer(reqCtx, input = {}) {
      assertWritable(reqCtx, 'cad.chamfer');
      requireObject(input, 'options', 'cad.chamfer');
      const agentId = input.agentId;
      if (!agentId) invalid('cad.chamfer requires agentId.', 'cad.chamfer');
      const distance = validateRadiusOrArray(input.distance, 'distance', 'cad.chamfer');
      validateTopologySelector(input.edgeSelector, 'edgeSelector', 'cad.chamfer');
      validateTopologySelector(input.faceSelector, 'faceSelector', 'cad.chamfer');
      if (input.angleDeg !== undefined) {
        if (typeof input.angleDeg !== 'number' || !Number.isFinite(input.angleDeg) || input.angleDeg <= 0 || input.angleDeg >= 90) {
          invalid('angleDeg must be strictly between 0 and 90 degrees.', 'cad.chamfer');
        }
      }
      const { mesh, brep } = requireBrepOfMesh(ctx, agentId, 'cad.chamfer');
      let geometry;
      try {
        geometry = await chamferCadBrep(brep, {
          ...workerOptions(reqCtx, input),
          distance,
          angleDeg: input.angleDeg,
          edgeSelector: input.edgeSelector ?? 'all',
          faceSelector: input.faceSelector,
        });
      } catch (err) {
        throw normalizeCadError(err, reqCtx, 'cad.chamfer');
      }
      const matchedEdges = geometry.userData?.matchedEdges || [];
      return commitReplacedCadGeometry(
        ctx, reqCtx, 'cad.chamfer', mesh, agentId, geometry,
        { lastOp: 'chamfer', distance, angleDeg: input.angleDeg ?? null, matchedEdgesCount: matchedEdges.length },
        { distance, angleDeg: input.angleDeg ?? null, matchedEdges, matchedEdgesCount: matchedEdges.length },
      );
    },

    async extrude(reqCtx, input = {}) {
      assertWritable(reqCtx, 'cad.extrude');
      requireObject(input, 'options', 'cad.extrude');
      let sourceBrep = null;
      let existingMesh = null;
      if (input.agentId) {
        const found = requireBrepOfMesh(ctx, input.agentId, 'cad.extrude');
        existingMesh = found.mesh;
        sourceBrep = found.brep;
      } else if (!input.profile && !input.brep) {
        invalid('cad.extrude requires either profile, brep, or agentId.', 'cad.extrude');
      }
      let geometry;
      try {
        geometry = await extrudeCadBrep({
          brep: sourceBrep || input.brep,
          profile: input.profile,
          vector: input.vector,
          direction: input.direction,
          distance: input.distance,
        }, workerOptions(reqCtx, input));
      } catch (err) {
        throw normalizeCadError(err, reqCtx, 'cad.extrude');
      }
      if (existingMesh && input.replaceTarget !== false) {
        return commitReplacedCadGeometry(ctx, reqCtx, 'cad.extrude', existingMesh, input.agentId, geometry, { lastOp: 'extrude' });
      }
      return commitNewCadMesh(ctx, reqCtx, 'cad.extrude', geometry, input, {
        defaultName: 'CAD_Extrude',
        lastOp: 'extrude',
      });
    },

    async revolve(reqCtx, input = {}) {
      assertWritable(reqCtx, 'cad.revolve');
      requireObject(input, 'options', 'cad.revolve');
      let sourceBrep = null;
      let existingMesh = null;
      if (input.agentId) {
        const found = requireBrepOfMesh(ctx, input.agentId, 'cad.revolve');
        existingMesh = found.mesh;
        sourceBrep = found.brep;
      } else if (!input.profile && !input.brep) {
        invalid('cad.revolve requires either profile, brep, or agentId.', 'cad.revolve');
      }
      let geometry;
      try {
        geometry = await revolveCadBrep({
          brep: sourceBrep || input.brep,
          profile: input.profile,
          axis: input.axis,
          axisPoint: input.axisPoint,
          axisDirection: input.axisDirection,
          angleDeg: input.angleDeg,
          angleRad: input.angleRad,
        }, workerOptions(reqCtx, input));
      } catch (err) {
        throw normalizeCadError(err, reqCtx, 'cad.revolve');
      }
      if (existingMesh && input.replaceTarget !== false) {
        return commitReplacedCadGeometry(ctx, reqCtx, 'cad.revolve', existingMesh, input.agentId, geometry, { lastOp: 'revolve' });
      }
      return commitNewCadMesh(ctx, reqCtx, 'cad.revolve', geometry, input, {
        defaultName: 'CAD_Revolve',
        lastOp: 'revolve',
      });
    },

    async shell(reqCtx, input = {}) {
      assertWritable(reqCtx, 'cad.shell');
      requireObject(input, 'options', 'cad.shell');
      const agentId = input.agentId;
      if (!agentId) invalid('cad.shell requires agentId.', 'cad.shell');
      if (typeof input.thickness !== 'number' || !Number.isFinite(input.thickness) || Math.abs(input.thickness) <= 1e-7) {
        invalid('thickness must be a finite nonzero number.', 'cad.shell');
      }
      validateTopologySelector(input.faceSelector, 'faceSelector', 'cad.shell');
      const { mesh, brep } = requireBrepOfMesh(ctx, agentId, 'cad.shell');
      let geometry;
      try {
        geometry = await shellCadBrep(brep, {
          ...workerOptions(reqCtx, input),
          thickness: input.thickness,
          faceSelector: input.faceSelector ?? null,
          tolerance: input.tolerance,
          joinType: input.joinType,
        });
      } catch (err) {
        throw normalizeCadError(err, reqCtx, 'cad.shell');
      }
      const matchedFaces = geometry.userData?.matchedFaces || [];
      return commitReplacedCadGeometry(
        ctx, reqCtx, 'cad.shell', mesh, agentId, geometry,
        { lastOp: 'shell', thickness: input.thickness, matchedFacesCount: matchedFaces.length },
        { thickness: input.thickness, matchedFaces, matchedFacesCount: matchedFaces.length },
      );
    },

    async inspect(reqCtx, input = {}) {
      reqCtx.assertActive();
      const opts = typeof input === 'string' ? { agentId: input } : requireObject(input, 'options', 'cad.inspect');
      const agentId = opts.agentId;
      if (!agentId) invalid('cad.inspect requires agentId.', 'cad.inspect');
      const { brep } = requireBrepOfMesh(ctx, agentId, 'cad.inspect');
      try {
        const res = await inspectCadBrep(brep, {
          ...workerOptions(reqCtx, opts),
          includeEdges: opts.includeEdges !== false,
          includeFaces: opts.includeFaces !== false,
          maxItems: opts.maxItems ?? 64,
        });
        reqCtx.assertActive();
        return { agentId, ...res };
      } catch (err) {
        throw normalizeCadError(err, reqCtx, 'cad.inspect');
      }
    },

    async heal(reqCtx, input = {}) {
      assertWritable(reqCtx, 'cad.heal');
      const opts = typeof input === 'string' ? { agentId: input } : requireObject(input, 'options', 'cad.heal');
      const agentId = opts.agentId;
      if (!agentId) invalid('cad.heal requires agentId.', 'cad.heal');
      const { mesh, brep } = requireBrepOfMesh(ctx, agentId, 'cad.heal');
      let geometry;
      try {
        geometry = await healCadBrep(brep, {
          ...workerOptions(reqCtx, opts),
          unifySameDomain: Boolean(opts.unifySameDomain),
        });
      } catch (err) {
        throw normalizeCadError(err, reqCtx, 'cad.heal');
      }
      return commitReplacedCadGeometry(
        ctx, reqCtx, 'cad.heal', mesh, agentId, geometry,
        { lastOp: 'heal', unifySameDomain: Boolean(opts.unifySameDomain) },
        { validBefore: geometry.userData?.validBefore, validAfter: geometry.userData?.validAfter },
      );
    },

    async importStep(reqCtx, input = {}) {
      assertWritable(reqCtx, 'cad.importStep');
      const opts = typeof input === 'string' ? { data: input } : requireObject(input, 'options', 'cad.importStep');
      if (typeof opts.data !== 'string' || !opts.data.trim()) {
        invalid('cad.importStep requires non-empty STEP text in data.', 'cad.importStep');
      }
      let geometry;
      try {
        geometry = await importStepToGeometry(opts.data, {
          ...workerOptions(reqCtx, opts),
          includeBrep: true,
        });
      } catch (err) {
        throw normalizeCadError(err, reqCtx, 'cad.importStep');
      }
      return commitNewCadMesh(ctx, reqCtx, 'cad.importStep', geometry, opts, {
        defaultName: opts.name || 'CAD_STEP_Import',
        lastOp: 'importStep',
      });
    },

    async importBrep(reqCtx, input = {}) {
      assertWritable(reqCtx, 'cad.importBrep');
      const opts = typeof input === 'string' ? { data: input } : requireObject(input, 'options', 'cad.importBrep');
      if (!opts.data) invalid('cad.importBrep requires BREP data.', 'cad.importBrep');
      let geometry;
      try {
        geometry = await importBrepToGeometry(opts.data, {
          ...workerOptions(reqCtx, opts),
          binary: Boolean(opts.binary),
          includeBrep: true,
        });
      } catch (err) {
        throw normalizeCadError(err, reqCtx, 'cad.importBrep');
      }
      return commitNewCadMesh(ctx, reqCtx, 'cad.importBrep', geometry, opts, {
        defaultName: opts.name || 'CAD_BREP_Import',
        lastOp: 'importBrep',
      });
    },

    async importIges(reqCtx, input = {}) {
      assertWritable(reqCtx, 'cad.importIges');
      const opts = typeof input === 'string' ? { data: input } : requireObject(input, 'options', 'cad.importIges');
      if (!opts.data) invalid('cad.importIges requires IGES data.', 'cad.importIges');
      let geometry;
      try {
        geometry = await importIgesToGeometry(opts.data, {
          ...workerOptions(reqCtx, opts),
          includeBrep: true,
        });
      } catch (err) {
        throw normalizeCadError(err, reqCtx, 'cad.importIges');
      }
      return commitNewCadMesh(ctx, reqCtx, 'cad.importIges', geometry, opts, {
        defaultName: opts.name || 'CAD_IGES_Import',
        lastOp: 'importIges',
      });
    },

    async exportStep(reqCtx, input = {}) {
      reqCtx.assertActive();
      const opts = typeof input === 'string' ? { agentId: input } : requireObject(input, 'options', 'cad.exportStep');
      const agentId = opts.agentId;
      if (!agentId) invalid('cad.exportStep requires agentId.', 'cad.exportStep');
      const { mesh, brep } = requireBrepOfMesh(ctx, agentId, 'cad.exportStep');
      const { matrix, affine } = opts.applyWorldTransform === false
        ? { matrix: null, affine: false }
        : computeMatrixForStepExport(mesh);
      try {
        const stepText = await exportCadToStep({
          brep,
          ...(matrix ? { matrix, affine } : {}),
          ...(opts.unit ? { unit: opts.unit } : {}),
          ...(opts.schema ? { schema: opts.schema } : {}),
        }, workerOptions(reqCtx, opts));
        reqCtx.assertActive();
        return {
          agentId,
          bytes: stepText.length,
          unit: opts.unit || 'MM',
          schema: opts.schema || 'AP214',
          stepText,
        };
      } catch (err) {
        throw normalizeCadError(err, reqCtx, 'cad.exportStep');
      }
    },
  };
}

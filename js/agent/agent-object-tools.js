/**
 * @file agent-object-tools.js
 * @description Structured scene object creation and transform tools for AgentAPI / CommandRegistry.
 * Runs inside TxManager transactions (single undo step, abort rollback, committedTxId receipt).
 */
import * as THREE from 'three';
import { AgentError, assertArg } from './agent-core.js';

export const SUPPORTED_PRIMITIVE_TYPES = Object.freeze([
  'cube', 'sphere', 'cylinder', 'cone', 'plane', 'torus', 'group',
]);

const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;

function clampDim(val, fallback, min = 0.01, max = 500) {
  if (val === undefined || val === null) return fallback;
  assertArg(typeof val === 'number' && Number.isFinite(val) && val >= min && val <= max,
    `Dimension must be a finite number in [${min}, ${max}].`);
  return val;
}

function clampSegs(val, fallback, min = 3, max = 96) {
  if (val === undefined || val === null) return fallback;
  assertArg(typeof val === 'number' && Number.isInteger(val) && val >= min && val <= max,
    `Segments must be an integer in [${min}, ${max}].`);
  return val;
}

function validateVec3(val, label, { positive = false } = {}) {
  assertArg(Array.isArray(val) && val.length === 3 && val.every((n) => typeof n === 'number' && Number.isFinite(n)),
    `${label} must be a 3-number array [x, y, z].`);
  if (positive) {
    assertArg(val.every((n) => n > 0), `${label} components must be positive (> 0).`);
  }
  return val;
}

function buildPrimitiveGeometry(type, dims = {}) {
  assertArg(dims === undefined || (typeof dims === 'object' && dims !== null && !Array.isArray(dims)),
    'dimensions must be an object.');
  const d = dims || {};
  switch (type) {
    case 'cube': {
      const w = clampDim(d.width ?? d.size, 1);
      const h = clampDim(d.height ?? d.size, 1);
      const depth = clampDim(d.depth ?? d.size, 1);
      return new THREE.BoxGeometry(w, h, depth);
    }
    case 'sphere': {
      const r = clampDim(d.radius, 0.5);
      const segs = clampSegs(d.segments, 24, 6, 64);
      return new THREE.SphereGeometry(r, segs, Math.max(4, Math.floor(segs * 0.75)));
    }
    case 'cylinder': {
      const rTop = clampDim(d.radiusTop ?? d.radius, 0.5);
      const rBot = clampDim(d.radiusBottom ?? d.radius, 0.5);
      const h = clampDim(d.height, 1);
      const segs = clampSegs(d.segments, 24, 3, 64);
      return new THREE.CylinderGeometry(rTop, rBot, h, segs);
    }
    case 'cone': {
      const r = clampDim(d.radius, 0.5);
      const h = clampDim(d.height, 1);
      const segs = clampSegs(d.segments, 24, 3, 64);
      return new THREE.ConeGeometry(r, h, segs);
    }
    case 'plane': {
      const w = clampDim(d.width ?? d.size, 2);
      const h = clampDim(d.height ?? d.depth ?? d.size, 2);
      return new THREE.PlaneGeometry(w, h);
    }
    case 'torus': {
      const r = clampDim(d.radius, 0.6);
      const tube = clampDim(d.tube, 0.2);
      const radialSegs = clampSegs(d.radialSegments, 16, 3, 48);
      const tubularSegs = clampSegs(d.tubularSegments ?? d.segments, 32, 3, 96);
      return new THREE.TorusGeometry(r, tube, radialSegs, tubularSegs);
    }
    default:
      throw new AgentError('E_INVALID_ARG', `Unsupported primitive type "${type}".`);
  }
}

export function createObjectTools(ctx, { wrap, describe, uniqueName, vec, tx }) {
  const sm = ctx.sceneManager;

  const create = (spec = {}) => {
    assertArg(spec && typeof spec === 'object' && !Array.isArray(spec), 'object.create requires a specification object.');
    const type = String(spec.type || 'cube').trim().toLowerCase();
    assertArg(SUPPORTED_PRIMITIVE_TYPES.includes(type),
      `Unsupported object type "${spec.type}". Allowed: ${SUPPORTED_PRIMITIVE_TYPES.join(', ')}.`);

    const defaultBase = type.charAt(0).toUpperCase() + type.slice(1);
    const rawName = spec.name !== undefined ? String(spec.name).trim() : defaultBase;
    assertArg(rawName.length > 0 && rawName.length <= 200, 'Object name must be 1–200 characters.');

    let obj;
    if (type === 'group') {
      obj = new THREE.Group();
    } else {
      const geom = buildPrimitiveGeometry(type, spec.dimensions);
      const matOpts = { roughness: 0.5, metalness: 0.0, color: 0x9ca3af };
      if (spec.color !== undefined) {
        assertArg(typeof spec.color === 'string' && HEX_COLOR_RE.test(spec.color),
          'color must be a #rrggbb hex string.');
        matOpts.color = spec.color;
      }
      if (spec.roughness !== undefined) {
        assertArg(typeof spec.roughness === 'number' && Number.isFinite(spec.roughness) && spec.roughness >= 0 && spec.roughness <= 1,
          'roughness must be in [0, 1].');
        matOpts.roughness = spec.roughness;
      }
      if (spec.metalness !== undefined) {
        assertArg(typeof spec.metalness === 'number' && Number.isFinite(spec.metalness) && spec.metalness >= 0 && spec.metalness <= 1,
          'metalness must be in [0, 1].');
        matOpts.metalness = spec.metalness;
      }
      const mat = new THREE.MeshStandardMaterial(matOpts);
      mat.name = `${rawName}_Mat`;
      obj = new THREE.Mesh(geom, mat);
      obj.castShadow = true;
      obj.receiveShadow = true;
      obj.userData.primitiveType = type;
    }

    if (spec.position !== undefined) {
      const [x, y, z] = validateVec3(spec.position, 'position');
      obj.position.set(x, y, z);
    }
    if (spec.rotation !== undefined) {
      const [rx, ry, rz] = validateVec3(spec.rotation, 'rotation');
      obj.rotation.set(rx, ry, rz);
    }
    if (spec.scale !== undefined) {
      const [sx, sy, sz] = validateVec3(spec.scale, 'scale', { positive: true });
      obj.scale.set(sx, sy, sz);
    }
    if (spec.visible !== undefined) {
      assertArg(typeof spec.visible === 'boolean', 'visible must be a boolean.');
      obj.visible = spec.visible;
      obj.userData.visible = spec.visible;
    }

    obj.name = uniqueName(obj, rawName);
    let parent = null;
    if (spec.parentId !== undefined && spec.parentId !== null) {
      parent = ctx.node(spec.parentId);
    }
    // Pass recordUndo=false because TxManager commits this call as one atomic undo entry.
    sm.addObject(obj, parent, false, false);
    if (spec.select === true && typeof sm.select === 'function') {
      sm.select(obj);
    }
    obj.updateWorldMatrix(true, true);
    const bounds = new THREE.Box3().setFromObject(obj);
    return {
      ...describe(obj, { compact: true }),
      bounds: bounds.isEmpty() ? null : { min: vec(bounds.min), max: vec(bounds.max), size: vec(bounds.getSize(new THREE.Vector3())) },
    };
  };

  const transform = (id, patch = {}) => {
    assertArg(typeof id === 'string' && id.trim().length > 0, 'object.transform requires an object agentId.');
    assertArg(patch && typeof patch === 'object' && !Array.isArray(patch), 'object.transform requires a patch object.');
    const o = ctx.node(id);
    const edits = tx?.current?.positionEdits;
    if (edits) {
      assertArg(Object.keys(patch).length === 1 && Array.isArray(patch.position) && !o.userData?.locked,
        'Correction must only set the absolute position of an unlocked object.');
      const original = tx.current.positionTargets.get(o);
      assertArg(original?.every((n, axis) => o.position.getComponent(axis) === n),
        'Correction target changed before dispatch.');
      assertArg(!edits.some(e => e.object === o), 'Duplicate correction target.');
    }
    const relative = patch.relative === true;
    let touched = false;

    if (patch.position !== undefined) {
      const [x, y, z] = validateVec3(patch.position, 'position');
      const next = relative ? [o.position.x + x, o.position.y + y, o.position.z + z] : [x, y, z];
      validateVec3(next, 'resulting position');
      if (edits) edits.push({ object: o, before: o.position.toArray(), after: [...next] });
      o.position.set(next[0], next[1], next[2]);
      touched = true;
    }
    if (patch.rotation !== undefined) {
      const [rx, ry, rz] = validateVec3(patch.rotation, 'rotation');
      const next = relative ? [o.rotation.x + rx, o.rotation.y + ry, o.rotation.z + rz] : [rx, ry, rz];
      validateVec3(next, 'resulting rotation');
      o.rotation.set(next[0], next[1], next[2]);
      touched = true;
    }
    if (patch.scale !== undefined) {
      const [sx, sy, sz] = validateVec3(patch.scale, 'scale', { positive: true });
      const next = relative ? [o.scale.x * sx, o.scale.y * sy, o.scale.z * sz] : [sx, sy, sz];
      validateVec3(next, 'resulting scale', { positive: true });
      o.scale.set(next[0], next[1], next[2]);
      touched = true;
    }
    if (patch.visible !== undefined) {
      assertArg(typeof patch.visible === 'boolean', 'visible must be a boolean.');
      o.visible = patch.visible;
      o.userData = o.userData || {};
      o.userData.visible = patch.visible;
      touched = true;
    }
    assertArg(touched, 'object.transform patch must include at least one of position, rotation, scale, or visible.');

    o.updateWorldMatrix(true, true);
    sm.emit?.('objectTransformed', { object: o });
    const bounds = new THREE.Box3().setFromObject(o);
    return {
      ...describe(o, { compact: true }),
      bounds: bounds.isEmpty() ? null : { min: vec(bounds.min), max: vec(bounds.max), size: vec(bounds.getSize(new THREE.Vector3())) },
    };
  };

  return Object.freeze({
    create: wrap('object.create', create, { bucket: 'scene', write: true }),
    transform: wrap('object.transform', transform, { bucket: 'scene', write: true }),
  });
}

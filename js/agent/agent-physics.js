/**
 * @file agent-physics.js
 * @description AgentAPI Rapier WASM Physics & Joints adapter (`physics.*`).
 * Covers body CRUD, honest `revolute`/`fixed` joints + motors/limits, `play`/`pause`/`stop`/`reset` (Gap #2),
 * stepping, and abortable timeline baking with optional Rust RDP keyframe decimation under `TxManager`.
 */
import { AgentError } from './agent-core.js';
import {
  assertWritable,
  requireObject,
  requireString,
  requireBool,
  requireStrictInt,
  requireFiniteNum,
  requireVec3,
  requireEnum,
  normalizeDomainError,
} from './agent-validators.js';
import {
  PHYSICS_BODY_TYPES,
  PHYSICS_COLLIDER_TYPES,
  PHYSICS_JOINT_TYPES,
  PHYSICS_JOINT_AXES,
  PHYSICS_MOTOR_MODES,
} from '../simulation/simulation-manager.js';

const CONTROL_ACTIONS = Object.freeze(['play', 'pause', 'stop', 'reset']);

const REVOLUTE_NUM_KEYS = Object.freeze(['lower', 'upper', 'targetVelocity', 'targetAngle', 'stiffness', 'damping', 'maxTorque']);

function normalizeJointPatch(raw, toolId) {
  const jCfg = requireObject(raw, 'config', toolId);
  const out = { ...jCfg };
  if (out.lower === undefined && out.minAngle !== undefined) out.lower = out.minAngle;
  if (out.upper === undefined && out.maxAngle !== undefined) out.upper = out.maxAngle;
  if (out.motorMode !== undefined) requireEnum(out.motorMode, PHYSICS_MOTOR_MODES, 'motorMode', toolId);
  if (out.limitsEnabled !== undefined) requireBool(out.limitsEnabled, 'limitsEnabled', toolId);
  for (const k of REVOLUTE_NUM_KEYS) {
    if (out[k] !== undefined) requireFiniteNum(out[k], k, undefined, undefined, toolId);
  }
  return out;
}

function requireSim(ctx, toolId) {
  const sim = ctx.app?.simulationManager;
  if (!sim) throw new AgentError('E_UNSUPPORTED', 'SimulationManager is not available.', '', toolId);
  return sim;
}

async function ensureSimReady(sim, reqCtx) {
  if (typeof sim.ensureInitialized === 'function') await sim.ensureInitialized();
  else if (typeof sim.ensureInit === 'function') await sim.ensureInit();
  else if (typeof sim.init === 'function') await sim.init();
  reqCtx?.assertActive?.();
}

function summarizePhysicsStatus(sim) {
  return {
    available: Boolean(sim),
    initialized: Boolean(sim?.initialized ?? sim?.ready ?? sim?.world),
    running: Boolean(sim?.playing ?? sim?.isPlaying),
    gravity: sim?.gravity ? { x: sim.gravity.x, y: sim.gravity.y, z: sim.gravity.z } : { x: 0, y: -9.81, z: 0 },
    groundPlane: Boolean(sim?.groundEnabled),
    debugEnabled: Boolean(sim?.debugEnabled),
    bodyCount: sim?.bodies?.size || 0,
    jointCount: sim?.jointEntries?.length ?? sim?.jointCount ?? sim?.joints?.size ?? 0,
    supportedJointTypes: [...PHYSICS_JOINT_TYPES],
    supportedMotorModes: [...PHYSICS_MOTOR_MODES],
  };
}

function findJointSpec(sim, owner, targetUuid, jointIndex, toolId) {
  const specs = sim.getJoints?.(owner) || [];
  if (specs.length === 0) throw new AgentError('E_NOT_FOUND', `Object "${owner.name}" has no joints.`, '', toolId);
  if (targetUuid) {
    const found = specs.find((s) => s?.targetUuid === targetUuid);
    if (!found) throw new AgentError('E_NOT_FOUND', `Joint targeting "${targetUuid}" not found.`, '', toolId);
    return found;
  }
  const idx = requireStrictInt(jointIndex, 'jointIndex', 0, specs.length - 1, toolId, 0);
  return specs[idx];
}

export function createPhysicsTools(ctx) {
  return {
    status(reqCtx) {
      reqCtx.assertActive();
      const sim = ctx.app?.simulationManager || null;
      return summarizePhysicsStatus(sim);
    },

    listJoints(reqCtx, options = {}) {
      reqCtx.assertActive();
      const sim = requireSim(ctx, 'physics.listJoints');
      const opts = requireObject(options, 'options', 'physics.listJoints');
      const targets = opts.agentId
        ? [ctx.node(requireString(opts.agentId, 'agentId', 'physics.listJoints'))]
        : (ctx.scan?.() || []);
      const joints = [];
      for (const obj of targets) {
        const specs = sim.getJoints?.(obj) || [];
        specs.forEach((spec, index) => {
          const cfg = spec.type === 'revolute' ? sim.getJointConfig?.(obj, spec) : null;
          const angle = spec.type === 'revolute' ? sim.getJointAngle?.(obj, spec) : null;
          joints.push({
            ownerAgentId: ctx.ids.assign(obj),
            jointIndex: index,
            type: spec.type,
            targetUuid: spec.targetUuid,
            ...(cfg ? { config: cfg } : {}),
            ...(angle !== null && angle !== undefined ? { angleDeg: angle } : {}),
          });
        });
      }
      return { count: joints.length, supportedJointTypes: [...PHYSICS_JOINT_TYPES], joints };
    },

    async configure(reqCtx, options = {}) {
      assertWritable(reqCtx, 'physics.configure', 'physics');
      const opts = requireObject(options, 'options', 'physics.configure');
      const sim = requireSim(ctx, 'physics.configure');
      const gravity = opts.gravity !== undefined ? requireVec3(opts.gravity, 'gravity', 'physics.configure') : null;
      const groundPlane = opts.groundPlane !== undefined ? requireBool(opts.groundPlane, 'groundPlane', 'physics.configure') : null;
      const groundY = opts.groundY !== undefined ? requireFiniteNum(opts.groundY, 'groundY', -1000, 1000, 'physics.configure') : undefined;
      const debug = opts.debug !== undefined ? requireBool(opts.debug, 'debug', 'physics.configure') : null;
      return reqCtx.mutate('physics.configure', () => {
        if (gravity) {
          if (typeof sim.setGravity === 'function') sim.setGravity(gravity[0], gravity[1], gravity[2]);
          else sim.gravity = { x: gravity[0], y: gravity[1], z: gravity[2] };
        }
        if (groundPlane !== null || groundY !== undefined) {
          const enabled = groundPlane !== null ? groundPlane : Boolean(sim.groundEnabled);
          const gy = groundY !== undefined ? groundY : (sim.groundY ?? 0);
          if (typeof sim.setGroundEnabled === 'function') sim.setGroundEnabled(enabled, gy);
          else { sim.groundEnabled = enabled; sim.groundY = gy; }
        }
        if (debug !== null && typeof sim.setDebugEnabled === 'function') {
          sim.setDebugEnabled(debug);
        }
        ctx.changed();
        return summarizePhysicsStatus(sim);
      }, { txMode: 'shallow' });
    },

    async setBody(reqCtx, agentId, config = {}) {
      assertWritable(reqCtx, 'physics.setBody', 'physics');
      const opts = requireObject(config, 'config', 'physics.setBody');
      const sim = requireSim(ctx, 'physics.setBody');
      const obj = ctx.node(requireString(agentId, 'agentId', 'physics.setBody'));
      const normalized = { ...opts };
      if (normalized.body === undefined && normalized.type !== undefined) normalized.body = normalized.type;
      if (normalized.body !== undefined) requireEnum(normalized.body, PHYSICS_BODY_TYPES, 'body type', 'physics.setBody');
      if (normalized.collider !== undefined) requireEnum(normalized.collider, PHYSICS_COLLIDER_TYPES, 'collider type', 'physics.setBody');
      if (normalized.mass !== undefined) requireFiniteNum(normalized.mass, 'mass', 0.001, 1e6, 'physics.setBody');
      if (normalized.friction !== undefined) requireFiniteNum(normalized.friction, 'friction', 0, 10, 'physics.setBody');
      if (normalized.restitution !== undefined) requireFiniteNum(normalized.restitution, 'restitution', 0, 2, 'physics.setBody');
      if (normalized.enabled !== undefined) requireBool(normalized.enabled, 'enabled', 'physics.setBody');

      return reqCtx.mutate('physics.setBody', () => {
        if (typeof sim.setRigidBodyConfig === 'function') {
          sim.setRigidBodyConfig(obj, normalized);
          if (normalized.enabled === false) {
            sim.removeObject?.(obj, false);
          } else if (sim.initialized || sim.ready || sim.world) {
            if (typeof sim.syncBody === 'function') sim.syncBody(obj);
            else if (typeof sim.addObject === 'function' && obj.userData?.physics) sim.addObject(obj, obj.userData.physics);
          }
        } else if (typeof sim.setConfig === 'function') {
          sim.setConfig(obj, normalized);
        } else {
          obj.userData.physics = { enabled: true, body: 'dynamic', ...(obj.userData?.physics || {}), ...normalized };
          if (normalized.enabled === false) {
            sim.removeObject?.(obj, false);
          } else if (sim.initialized || sim.ready || sim.world) {
            if (typeof sim.syncBody === 'function') sim.syncBody(obj);
            else if (typeof sim.addObject === 'function') sim.addObject(obj, obj.userData.physics);
          }
        }
        ctx.changed();
        return { agentId: ctx.ids.assign(obj), physics: { ...obj.userData.physics } };
      }, { txMode: 'shallow', targetObjects: [obj] });
    },

    async removeBody(reqCtx, agentId) {
      assertWritable(reqCtx, 'physics.removeBody', 'physics');
      const sim = requireSim(ctx, 'physics.removeBody');
      const obj = ctx.node(requireString(agentId, 'agentId', 'physics.removeBody'));
      return reqCtx.mutate('physics.removeBody', () => {
        sim.removeObject?.(obj, true);
        delete obj.userData.physics;
        ctx.changed();
        return { agentId, removed: true, bodyCount: sim.bodies?.size || 0 };
      }, { txMode: 'shallow', targetObjects: [obj] });
    },

    async createJoint(reqCtx, options = {}) {
      assertWritable(reqCtx, 'physics.createJoint', 'physics');
      const opts = requireObject(options, 'options', 'physics.createJoint');
      const sim = requireSim(ctx, 'physics.createJoint');
      const ownerId = requireString(opts.ownerId || opts.agentId, 'ownerId', 'physics.createJoint');
      const targetId = requireString(opts.targetId, 'targetId', 'physics.createJoint');
      const type = requireEnum(opts.type, PHYSICS_JOINT_TYPES, 'joint type', 'physics.createJoint', 'revolute');
      const axis = requireEnum(opts.axis, PHYSICS_JOINT_AXES, 'joint axis', 'physics.createJoint', 'z');
      const owner = ctx.node(ownerId);
      const target = ctx.node(targetId);
      if (owner === target) throw new AgentError('E_INVALID_ARG', 'ownerId and targetId must be distinct meshes.', '', 'physics.createJoint');

      await ensureSimReady(sim, reqCtx);
      return reqCtx.mutate('physics.createJoint', () => {
        try {
          const spec = sim.createJoint(owner, target, { type, axis, recordHistory: false });
          if (!spec) throw new AgentError('E_PHYSICS_OP', 'Could not create joint (check meshes are non-skinned and not already joined).', '', 'physics.createJoint');
          if (type === 'revolute' && opts.config) {
            const jCfg = normalizeJointPatch(opts.config, 'physics.createJoint');
            sim.setJointConfig(owner, spec, jCfg, false);
          }
          ctx.changed();
          return {
            ownerId,
            targetId,
            type: spec.type,
            axis,
            jointIndex: (sim.getJoints(owner).length - 1),
            config: type === 'revolute' ? sim.getJointConfig(owner, spec) : null,
          };
        } catch (err) {
          throw normalizeDomainError(err, reqCtx, 'E_PHYSICS_OP', 'physics.createJoint');
        }
      }, { txMode: 'shallow', targetObjects: [owner, target] });
    },

    async updateJoint(reqCtx, options = {}) {
      assertWritable(reqCtx, 'physics.updateJoint', 'physics');
      const opts = requireObject(options, 'options', 'physics.updateJoint');
      const sim = requireSim(ctx, 'physics.updateJoint');
      const ownerId = requireString(opts.ownerId || opts.agentId, 'ownerId', 'physics.updateJoint');
      const owner = ctx.node(ownerId);
      const patch = normalizeJointPatch(opts.config || opts.patch || opts, 'physics.updateJoint');
      const targetUuid = opts.targetId ? ctx.node(requireString(opts.targetId, 'targetId', 'physics.updateJoint')).uuid : null;
      const spec = findJointSpec(sim, owner, targetUuid, opts.jointIndex, 'physics.updateJoint');
      if (spec.type !== 'revolute') {
        throw new AgentError('E_INVALID_ARG', `Joint type "${spec.type}" does not support revolute motor/limit updates.`, '', 'physics.updateJoint');
      }
      return reqCtx.mutate('physics.updateJoint', () => {
        const updated = sim.setJointConfig(owner, spec, patch, false);
        ctx.changed();
        return { ownerId, type: spec.type, config: updated };
      }, { txMode: 'shallow', targetObjects: [owner] });
    },

    async removeJoint(reqCtx, options = {}) {
      assertWritable(reqCtx, 'physics.removeJoint', 'physics');
      const opts = requireObject(options, 'options', 'physics.removeJoint');
      const sim = requireSim(ctx, 'physics.removeJoint');
      const ownerId = requireString(opts.ownerId || opts.agentId, 'ownerId', 'physics.removeJoint');
      const owner = ctx.node(ownerId);
      const targetUuid = opts.targetId ? ctx.node(requireString(opts.targetId, 'targetId', 'physics.removeJoint')).uuid : null;
      const spec = findJointSpec(sim, owner, targetUuid, opts.jointIndex, 'physics.removeJoint');
      return reqCtx.mutate('physics.removeJoint', () => {
        sim.removeJoint(owner, spec, false);
        ctx.changed();
        return { ownerId, removed: true, remainingJoints: sim.getJoints(owner).length };
      }, { txMode: 'shallow', targetObjects: [owner] });
    },

    async control(reqCtx, options = {}) {
      assertWritable(reqCtx, 'physics.control', 'physics');
      const opts = requireObject(options, 'options', 'physics.control');
      const sim = requireSim(ctx, 'physics.control');
      const op = requireEnum(opts.op || opts.command, CONTROL_ACTIONS, 'physics control op', 'physics.control');
      if (op === 'play') await ensureSimReady(sim, reqCtx);
      return reqCtx.mutate('physics.control', () => {
        let okFlag = true;
        if (op === 'play') okFlag = Boolean(sim.play());
        else if (op === 'pause') sim.pause();
        else if (op === 'stop') okFlag = Boolean(sim.stop());
        else if (op === 'reset') sim.reset();
        ctx.changed();
        return { op, ok: okFlag, ...summarizePhysicsStatus(sim) };
      }, { txMode: 'shallow' });
    },

    async step(reqCtx, options = {}) {
      assertWritable(reqCtx, 'physics.step', 'physics');
      const opts = requireObject(options, 'options', 'physics.step');
      const frames = requireStrictInt(opts.frames, 'frames', 1, 300, 'physics.step', 30);
      const bake = requireBool(opts.bake, 'bake', 'physics.step', false);
      const sim = requireSim(ctx, 'physics.step');
      await ensureSimReady(sim, reqCtx);
      return reqCtx.mutate('physics.step', () => {
        try {
          let baked = false;
          if (bake) {
            const bakeRes = typeof sim.bakeToTimeline === 'function'
              ? sim.bakeToTimeline({ frames, signal: reqCtx.execCtx?.signal || null })
              : sim.bake?.({ frames, signal: reqCtx.execCtx?.signal || null });
            baked = Boolean(bakeRes);
          } else if (typeof sim.stepFrames === 'function') {
            sim.stepFrames(frames);
          } else if (typeof sim.step === 'function') {
            for (let i = 0; i < frames; i++) sim.step(1 / 60);
          }
          ctx.changed();
          return { frames, baked, bodyCount: sim.bodies?.size || 0 };
        } catch (err) {
          throw normalizeDomainError(err, reqCtx, 'E_PHYSICS_OP', 'physics.step');
        }
      }, { txMode: 'shallow', captureTimeline: bake });
    },

    async bake(reqCtx, options = {}) {
      assertWritable(reqCtx, 'physics.bake', 'physics');
      const opts = requireObject(options, 'options', 'physics.bake');
      const fps = requireStrictInt(opts.fps, 'fps', 1, 120, 'physics.bake', 30);
      const frames = requireStrictInt(opts.frames, 'frames', 1, 5000, 'physics.bake', 60);
      const startFrame = requireStrictInt(opts.startFrame, 'startFrame', 0, 100000, 'physics.bake', 0);
      const sim = requireSim(ctx, 'physics.bake');
      await ensureSimReady(sim, reqCtx);
      if (!sim.bodies || sim.bodies.size === 0) {
        throw new AgentError('E_PHYSICS_OP', 'No active rigid bodies to bake. Call physics.setBody first.', '', 'physics.bake');
      }
      return reqCtx.mutate('physics.bake', () => {
        try {
          const res = sim.bake({ fps, frames, startFrame, signal: reqCtx.execCtx?.signal || null });
          if (!res) throw new AgentError('E_PHYSICS_OP', 'Physics bake failed (ensure timelineEngine is attached).', '', 'physics.bake');
          ctx.changed();
          return { fps, startFrame, ...res };
        } catch (err) {
          throw normalizeDomainError(err, reqCtx, 'E_PHYSICS_OP', 'physics.bake');
        }
      }, { txMode: 'shallow', captureTimeline: true });
    },
  };
}

#!/usr/bin/env node
/**
 * Track 4.5C-1 Behavioral Parity, Rust WASM Acceleration (F-Curve Batch Eval, RDP Curve
 * Simplification, Skin Weight Normalize/Smooth, Two-Bone IK), Real TimelineEngine & Real
 * Rapier WASM SimulationManager (Gap #2 stop/honest joints/abortable bake), 1-Step Undo/Redo,
 * readOnly Precedence & Python<->Edge MCP Parity Suite.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as THREE from 'three';

import { createAgent as defaultCreateAgent } from '../js/agent/agent-api.js';
import { SceneManager } from '../js/core/scene-manager.js';
import { TimelineEngine } from '../js/animation/timeline-engine.js';
import { SimulationManager as DefaultSimulationManager } from '../js/simulation/simulation-manager.js';
import {
  initMocapKernel,
  isMocapKernelReady,
  normalizeSkinWeightsInWasm,
  smoothSkinWeightsInWasm,
  solveTwoBoneIkInWasm,
} from '../js/animation/mocap-kernel-bridge.js';
import {
  ROOT,
  withDomStubs,
  makeSceneFixture,
  invokeEdgeMcp as defaultInvokeEdgeMcp,
  runPythonJson,
} from './track4/test_helpers.mjs';

function makeMotionApp(fx, SimCtor = DefaultSimulationManager) {
  const realScene = new THREE.Scene();
  const realSm = new SceneManager(realScene);
  const timelineEngine = new TimelineEngine({ fps: 30, startFrame: 0, endFrame: 240 });
  const simulationManager = new SimCtor({
    sceneManager: realSm,
    engine: fx.engine,
    timelineEngine,
  });
  const realApp = {
    sceneManager: realSm,
    engine: fx.engine,
    cameraManager: fx.cm,
    timelineEngine,
    simulationManager,
    currentShadingMode: 'solid',
  };
  return { realScene, realSm, timelineEngine, simulationManager, realApp };
}

function addBoxMesh(sm, name, pos = [0, 0, 0], size = [1, 1, 1]) {
  const mesh = new THREE.Mesh(
    new THREE.BoxGeometry(size[0], size[1], size[2]),
    new THREE.MeshStandardMaterial({ color: 0x6688aa }),
  );
  mesh.name = name;
  mesh.position.set(pos[0], pos[1], pos[2]);
  mesh.updateMatrixWorld(true);
  sm.addObject(mesh, null, false);
  return mesh;
}

export function createTrack45c1Probes(deps = {}) {
  const createAgent = deps.createAgent || defaultCreateAgent;
  const invokeEdgeMcp = deps.invokeEdgeMcp || defaultInvokeEdgeMcp;
  const SimCtor = deps.SimulationManager || DefaultSimulationManager;

  return [
    {
      id: 'RUST-PERF-45C1',
      name: 'Rust WASM F-Curve batch eval, RDP curve simplify, skin weight & 2-bone IK match JS and report honest accelBackend',
      async run() {
        await initMocapKernel();
        assert.equal(isMocapKernelReady(), true, 'mocap_kernel.wasm must initialize cleanly');

        await withDomStubs(async () => {
          const fx = makeSceneFixture();
          const { realSm, timelineEngine, realApp } = makeMotionApp(fx, SimCtor);
          const cube = addBoxMesh(realSm, 'CurveCube', [0, 0, 0]);
          const agent = await createAgent(realApp);
          const id = cube.userData.agentId;

          // 1. Dense Bezier / EaseIn / EaseOut / EaseInOut / Linear / Constant F-Curve batch eval (2000 samples)
          for (let i = 0; i < 40; i++) {
            const frame = i * 5;
            const val = Math.sin(i * 0.35) * 4.0 + Math.cos(i * 0.17) * 1.5;
            timelineEngine.insertFCurveKeyframe(cube, 'position.y', frame, val, 'auto');
            const modes = ['bezier', 'linear', 'easeIn', 'easeOut', 'easeInOut', 'smooth', 'constant'];
            timelineEngine.updateFCurveKeyframe(cube, 'position.y', frame, { interpolation: modes[i % modes.length] }, 'auto');
          }
          // Verify easeInOut is truly evaluated (not degraded to linear) on both Rust and JS
          const easeProbe = addBoxMesh(realSm, 'EaseProbe', [0, 0, 0]);
          const easeId = easeProbe.userData.agentId;
          timelineEngine.insertFCurveKeyframe(easeProbe, 'position.y', 0, 0, 'auto');
          timelineEngine.insertFCurveKeyframe(easeProbe, 'position.y', 10, 10, 'auto');
          timelineEngine.updateFCurveKeyframe(easeProbe, 'position.y', 0, { interpolation: 'easeInOut' }, 'auto');
          const eWasm = await agent.timeline.evalCurve(easeId, { channel: 'position.y', frames: [2.5], forceJs: false });
          const eJs = await agent.timeline.evalCurve(easeId, { channel: 'position.y', frames: [2.5], forceJs: true });
          assert.ok(Math.abs(eWasm.data.values[0] - 0.625) < 1e-3, `easeInOut(0.25) must be 0.625 (cubic), got ${eWasm.data.values[0]}`);
          assert.ok(Math.abs(eWasm.data.values[0] - eJs.data.values[0]) < 1e-4);
          const queryFrames = [];
          for (let s = 0; s < 2000; s++) queryFrames.push(-15 + s * 0.12);

          for (const extrap of ['constant', 'linear', 'cycle']) {
            timelineEngine.setFCurveExtrapolation(cube, 'position.y', extrap, 'auto');
            const t0 = performance.now();
            const rWasm = await agent.timeline.evalCurve(id, { channel: 'position.y', frames: queryFrames, forceJs: false });
            const wasmMs = performance.now() - t0;
            const t1 = performance.now();
            const rJs = await agent.timeline.evalCurve(id, { channel: 'position.y', frames: queryFrames, forceJs: true });
            const jsMs = performance.now() - t1;

            assert.equal(rWasm.ok, true);
            assert.equal(rJs.ok, true);
            assert.equal(rWasm.data.accelBackend, 'rust-wasm', 'timeline.evalCurve must use rust-wasm backend');
            assert.equal(rJs.data.accelBackend, 'js');
            assert.equal(rWasm.data.values.length, queryFrames.length);
            let maxDiff = 0;
            for (let i = 0; i < queryFrames.length; i++) {
              const d = Math.abs(rWasm.data.values[i] - rJs.data.values[i]);
              if (d > maxDiff) maxDiff = d;
            }
            assert.ok(maxDiff < 1e-3, `F-Curve Rust vs JS parity (${extrap}) maxDiff=${maxDiff}`);
            if (extrap === 'cycle') {
              assert.ok(Number.isFinite(wasmMs) && Number.isFinite(jsMs));
            }
          }

          // 2. Dense 240-keyframe sine curve RDP simplification: Rust vs JS parity & tolerance invariant
          const cube2 = addBoxMesh(realSm, 'RdpCube', [2, 0, 0]);
          const id2 = cube2.userData.agentId;
          const origVals = [];
          for (let f = 0; f < 240; f++) {
            const v = Math.sin((f / 239) * Math.PI * 4) * 2.0;
            origVals.push([f, v]);
            timelineEngine.insertFCurveKeyframe(cube, 'position.x', f, v, 'auto');
            timelineEngine.insertFCurveKeyframe(cube2, 'position.x', f, v, 'auto');
          }
          const tol = 0.025;
          const simpWasm = await agent.timeline.simplifyCurve(id, { channel: 'position.x', tolerance: tol, forceJs: false });
          const simpJs = await agent.timeline.simplifyCurve(id2, { channel: 'position.x', tolerance: tol, forceJs: true });
          assert.equal(simpWasm.ok, true);
          assert.equal(simpJs.ok, true);
          assert.equal(simpWasm.data.accelBackend, 'rust-wasm', 'timeline.simplifyCurve must use rust-wasm backend');
          assert.equal(simpJs.data.accelBackend, 'js');
          assert.equal(simpWasm.data.beforeCount, 240);
          assert.ok(simpWasm.data.afterCount < 100 && simpWasm.data.afterCount >= 10, `Expected compression, got ${simpWasm.data.afterCount}`);
          assert.equal(simpWasm.data.afterCount, simpJs.data.afterCount, 'Rust & JS RDP keptCount must match');

          // Verify exact RDP error bound on every original sample
          const keptPts = timelineEngine.getFCurvePoints(cube, 'position.x', 'auto').resolved;
          for (const [f, v] of origVals) {
            let lo = keptPts[0];
            let hi = keptPts[keptPts.length - 1];
            for (let k = 0; k < keptPts.length - 1; k++) {
              if (f >= keptPts[k].frame && f <= keptPts[k + 1].frame) {
                lo = keptPts[k];
                hi = keptPts[k + 1];
                break;
              }
            }
            const t = hi.frame > lo.frame ? (f - lo.frame) / (hi.frame - lo.frame) : 0;
            const interp = lo.val + (hi.val - lo.val) * t;
            assert.ok(Math.abs(v - interp) <= tol + 1e-4, `RDP error exceeded tol at frame ${f}: ${Math.abs(v - interp)}`);
          }

          // 3. Verify new 4.5C-2 Rust kernels compiled into mocap_kernel.wasm (weights + 2-bone IK)
          const idx = new Uint16Array([2, 2, 0, 1, 0, 1, 2, 3]);
          const wts = new Float32Array([0.3, 0.2, 0.005, 0.5, 0.25, 0.25, 0.25, 0.25]);
          const norm = normalizeSkinWeightsInWasm(idx, wts, 2, 4, 0.01);
          assert.ok(norm, 'normalizeSkinWeightsInWasm must succeed');
          const sum0 = norm.weights[0] + norm.weights[1] + norm.weights[2] + norm.weights[3];
          assert.ok(Math.abs(sum0 - 1.0) < 1e-5, `Normalized sum must be 1, got ${sum0}`);
          const smW = smoothSkinWeightsInWasm(
            new Uint16Array([0, 0, 0, 0, 1, 0, 0, 0]),
            new Float32Array([1, 0, 0, 0, 1, 0, 0, 0]),
            2,
            new Uint32Array([0, 1, 2]),
            new Uint32Array([1, 0]),
            4, 2, 0.5, null,
          );
          assert.ok(smW, 'smoothSkinWeightsInWasm must succeed');
          const ik = solveTwoBoneIkInWasm([0, 0, 0], [0, 1, 0], [0, 0, 1], 1.0, 1.0);
          assert.ok(ik && Array.isArray(ik.mid) && Array.isArray(ik.end), 'solveTwoBoneIkInWasm must succeed');
          const dRootMid = Math.hypot(ik.mid[0], ik.mid[1], ik.mid[2]);
          const dMidEff = Math.hypot(ik.mid[0] - ik.end[0], ik.mid[1] - ik.end[1], ik.mid[2] - ik.end[2]);
          assert.ok(Math.abs(dRootMid - 1.0) < 1e-3 && Math.abs(dMidEff - 1.0) < 1e-3, 'Two-bone IK must preserve limb lengths');
          // Small finger-scale (0.008, 0.008) & asymmetric (1.0, 0.001) bones must never trap WASM
          const ikFinger = solveTwoBoneIkInWasm([0, 0, 0], [0.012, 0, 0], [0.006, 0.01, 0], 0.008, 0.008);
          assert.ok(ikFinger && ikFinger.mid.every(Number.isFinite) && ikFinger.end.every(Number.isFinite), 'Small finger IK must not trap');
          const ikAsym = solveTwoBoneIkInWasm([0, 0, 0], [0.5, 0, 0], [0.25, 1, 0], 1.0, 0.001);
          assert.ok(ikAsym && ikAsym.mid.every(Number.isFinite) && ikAsym.end.every(Number.isFinite), 'Asymmetric IK must not trap');
          // Undersized typed arrays must return null instead of reading stale heap memory
          assert.equal(smoothSkinWeightsInWasm(new Uint16Array(4), new Float32Array(8), 2, new Uint32Array([0, 1, 2]), new Uint32Array([1, 0]), 4, 1, 0.5, null), null);
        });
      },
    },
    {
      id: 'TL-01',
      name: 'Timeline playback, Keyframe CRUD, F-Curves, NLA, sandboxed Drivers, 1-step Undo/Redo & readOnly precedence',
      async run() {
        await withDomStubs(async () => {
          const fx = makeSceneFixture();
          const { realSm, timelineEngine, realApp } = makeMotionApp(fx, SimCtor);
          const box = addBoxMesh(realSm, 'AnimBox', [0, 1, 0]);
          const agent = await createAgent(realApp);
          const id = box.userData.agentId;

          // Status + playback
          const st0 = await agent.timeline.status();
          assert.equal(st0.ok, true);
          assert.equal(st0.data.available, true);
          const pb = await agent.timeline.setPlayback({ fps: 24, startFrame: 0, endFrame: 120, frame: 10, loop: true, autoKey: true });
          assert.equal(pb.ok, true);
          assert.equal(pb.data.fps, 24);
          assert.equal(pb.data.currentFrame, 10);
          assert.equal(pb.data.autoKey, true);
          assert.equal(timelineEngine.autoKeyframe, true, 'setPlayback({ autoKey: true }) must toggle timelineEngine.autoKeyframe');
          await agent.timeline.setPlayback({ autoKey: false });

          // Transform-channel insertKeyframe with interpolation string (must not store object!)
          const insTransform = await agent.timeline.insertKeyframe(id, { frame: 5, interpolation: 'linear' });
          assert.equal(insTransform.ok, true);
          const kf5 = timelineEngine.getKeyframe(box, 5);
          assert.equal(kf5?.interpolation, 'linear', 'insertKeyframe must pass interpolation string cleanly');
          await agent.undo();
          assert.equal(timelineEngine.getKeyframes(box).length, 0, '1-step Undo must revert timeline.insertKeyframe');

          // Explicit transaction rollback must revert nested timeline mutations
          const exTxId = (await agent.tx.begin('explicit_tl_rollback')).data;
          await agent.timeline.insertKeyframe(id, { frame: 99, channel: 'position.y', value: 7.5 });
          assert.equal(timelineEngine.getKeyframes(box).length, 1);
          await agent.tx.rollback(exTxId);
          assert.equal(timelineEngine.getKeyframes(box).length, 0, 'Explicit tx.rollback must revert nested timeline keyframes');

          // Keyframe insert, list, getCurve, updateFCurve, deleteKeyframe + 1-step Undo/Redo
          const ins0 = await agent.timeline.insertKeyframe(id, { frame: 0, channel: 'position.y', value: 1.0 });
          const ins1 = await agent.timeline.insertKeyframe(id, { frame: 15, channel: 'position.y', value: 2.0 });
          const ins2 = await agent.timeline.insertKeyframe(id, { frame: 30, channel: 'position.y', value: 3.0 });
          assert.equal(ins0.ok && ins1.ok && ins2.ok, true);

          const listed = await agent.timeline.listKeyframes(id, {});
          assert.equal(listed.data.keyframeCount, 3);

          const upd = await agent.timeline.updateFCurve(id, {
            channel: 'position.y',
            frame: 0,
            interpolation: 'linear',
            extrapolation: 'cycle',
          });
          assert.equal(upd.ok, true);
          assert.equal(upd.data.extrapolation, 'cycle');
          // Reject silent no-op (value without frame) and invalid handleType
          assert.equal((await agent.timeline.updateFCurve(id, { channel: 'position.y', value: 5 })).error?.code, 'E_INVALID_ARG');
          assert.equal((await agent.timeline.updateFCurve(id, { channel: 'position.y', frame: 0, handleType: 'bogus' })).error?.code, 'E_INVALID_ARG');

          // Simplify collinear 3-point curve -> 2 points, then 1-step Undo restores 3 points!
          const simp = await agent.timeline.simplifyCurve(id, { channel: 'position.y', tolerance: 0.01 });
          assert.equal(simp.ok, true);
          assert.equal(simp.data.beforeCount, 3);
          assert.equal(simp.data.afterCount, 2);
          assert.equal(timelineEngine.getFCurvePoints(box, 'position.y', 'auto').resolved.length, 2);

          const uSimp = await agent.undo();
          assert.equal(uSimp.ok, true);
          assert.equal(
            timelineEngine.getFCurvePoints(box, 'position.y', 'auto').resolved.length,
            3,
            '1-step Undo of timeline.simplifyCurve must restore original keyframes',
          );
          const rSimp = await agent.redo();
          assert.equal(rSimp.ok, true);
          assert.equal(timelineEngine.getFCurvePoints(box, 'position.y', 'auto').resolved.length, 2);

          // Delete keyframe + Undo
          const del = await agent.timeline.deleteKeyframe(id, { frame: 30, channel: 'position.y' });
          assert.equal(del.ok, true);
          assert.equal(timelineEngine.getFCurvePoints(box, 'position.y', 'auto').resolved.length, 1);
          await agent.undo();
          assert.equal(timelineEngine.getFCurvePoints(box, 'position.y', 'auto').resolved.length, 2);

          // NLA Actions + Tracks + Strips + unlink action + 1-step Undo
          const actRes = await agent.timeline.manageNla(id, { op: 'create_action', name: 'JumpAction' });
          assert.equal(actRes.ok, true);
          const acts = await agent.timeline.listActions();
          assert.ok(acts.data.count >= 1);
          const unlinkRes = await agent.timeline.manageNla(id, { op: 'assign_action', actionId: null });
          assert.equal(unlinkRes.ok, true, 'assign_action(null) must cleanly unlink active action');
          await agent.undo();
          const pushRes = await agent.timeline.manageNla(id, { op: 'push_to_nla', trackName: 'BaseTrack' });
          assert.equal(pushRes.ok, true);
          const nlaBefore = await agent.timeline.listNla(id);
          assert.ok(nlaBefore.data.trackCount >= 1);
          await agent.undo();
          const nlaAfterUndo = await agent.timeline.listNla(id);
          assert.equal(nlaAfterUndo.data.trackCount, nlaBefore.data.trackCount - 1, '1-step Undo must revert NLA push');

          // Sandboxed Drivers: reject unsafe expression, allow valid math, Undo removes driver
          const badDrv = await agent.timeline.manageDriver({
            op: 'add',
            agentId: id,
            targetPath: 'position.x',
            expression: 'process.exit(1)',
          });
          assert.equal(badDrv.ok, false, 'timeline.manageDriver must reject unsafe driver expression');
          assert.equal(badDrv.error.code, 'E_INVALID_ARG', 'timeline.manageDriver must reject unsafe driver expression with E_INVALID_ARG');

          const goodDrv = await agent.timeline.manageDriver({
            op: 'add',
            agentId: id,
            targetPath: 'position.x',
            expression: 'sin(frame * 0.1) * 2',
          });
          assert.equal(goodDrv.ok, true);
          const drvId = goodDrv.data.driver.id;
          assert.equal((await agent.timeline.listDrivers({ agentId: id })).data.count, 1);
          await agent.undo();
          assert.equal((await agent.timeline.listDrivers({ agentId: id })).data.count, 0, '1-step Undo must remove added driver');
          await agent.redo();
          assert.equal((await agent.timeline.listDrivers({ agentId: id })).data.count, 1);
          const rmDrv = await agent.timeline.manageDriver({ op: 'remove', driverId: drvId });
          assert.equal(rmDrv.ok, true);

          // readOnly precedence (must reject with E_PERMISSION before node lookup / E_NOT_FOUND)
          const roIns = await agent._invokeWithContext(
            'timeline.insertKeyframe',
            ['obj_nonexistent_ro', { frame: 50, channel: 'position.y', value: 9.0 }],
            { readOnly: true, toolId: 'timeline.insertKeyframe' },
          );
          assert.equal(roIns.ok, false);
          assert.equal(roIns.error.code, 'E_PERMISSION', 'timeline.insertKeyframe readOnly must return E_PERMISSION');
          const roPb = await agent._invokeWithContext(
            'timeline.setPlayback',
            [{ frame: 5 }],
            { readOnly: true, toolId: 'timeline.setPlayback' },
          );
          assert.equal(roPb.ok, false);
          assert.equal(roPb.error.code, 'E_PERMISSION');
          const roStat = await agent._invokeWithContext('timeline.status', [], { readOnly: true, toolId: 'timeline.status' });
          assert.equal(roStat.ok, true);
        });
      },
    },
    {
      id: 'PHY-01',
      name: 'Real Rapier WASM Physics, Gap #2 stop(), Honest Joints, Abortable bake, 1-step Undo/Redo & readOnly',
      async run() {
        await withDomStubs(async () => {
          const fx = makeSceneFixture();
          const { realSm, timelineEngine, simulationManager, realApp } = makeMotionApp(fx, SimCtor);
          const anchor = addBoxMesh(realSm, 'Anchor', [0, 5, 0], [1, 1, 1]);
          const pendulum = addBoxMesh(realSm, 'Pendulum', [0, 3, 0], [1, 1, 1]);
          const weight = addBoxMesh(realSm, 'Weight', [0, 1.5, 0], [0.8, 0.8, 0.8]);
          const agent = await createAgent(realApp);

          const anchorId = anchor.userData.agentId;
          const pendId = pendulum.userData.agentId;
          const weightId = weight.userData.agentId;

          // Pre-init physics.control({ op: 'reset' }) must not crash
          const preReset = await agent.physics.control({ op: 'reset' });
          assert.equal(preReset.ok, true, 'physics.control({ op: reset }) before init must not crash');

          // physics.configure gravity + groundY + 1-step Undo
          const cfg = await agent.physics.configure({ gravity: [0, -3.71, 0], groundPlane: true, groundY: -1.5 });
          assert.equal(cfg.ok, true);
          assert.equal(cfg.data.groundPlane, true);
          assert.equal(simulationManager.groundY, -1.5);
          await agent.undo();
          assert.ok(Math.abs(simulationManager.gravity.y - (-9.81)) < 1e-4, '1-step Undo of physics.configure must restore gravity');
          assert.equal(simulationManager.groundEnabled, false);
          await agent.physics.configure({ gravity: [0, -9.81, 0], groundPlane: true });

          assert.equal((await agent.physics.setBody(anchorId, { body: 'fixed', collider: 'box' })).ok, true);
          assert.equal((await agent.physics.setBody(pendId, { body: 'dynamic', collider: 'box', mass: 2 })).ok, true);
          assert.equal((await agent.physics.setBody(weightId, { body: 'dynamic', collider: 'box', mass: 1 })).ok, true);

          // physics.setBody({ enabled: false }) must remove live Rapier body
          await simulationManager.init();
          assert.equal((await agent.physics.setBody(weightId, { enabled: false })).ok, true);
          assert.equal(simulationManager.bodies.has(weight), false, 'setBody({ enabled: false }) must remove live Rapier body');
          await agent.undo();
          assert.equal(simulationManager.bodies.has(weight), true, '1-step Undo must re-enable Rapier body');

          // Gap #2 Honest joints: unsupported joint type rejected by both AgentAPI and SimulationManager directly
          const badJoint = await agent.physics.createJoint({ ownerId: anchorId, targetId: pendId, type: 'ball', axis: 'z' });
          assert.equal(badJoint.ok, false);
          assert.equal(badJoint.error.code, 'E_INVALID_ARG');
          await simulationManager.init();
          assert.throws(
            () => simulationManager.createJoint(anchor, pendulum, { type: 'slider', axis: 'z' }),
            /Unsupported joint type/i,
            'SimulationManager.createJoint must reject unsupported joint types honestly',
          );

          // Create revolute joint + update + 1-step Undo/Redo
          const jRev = await agent.physics.createJoint({
            ownerId: anchorId,
            targetId: pendId,
            type: 'revolute',
            axis: 'z',
            config: { limitsEnabled: true, lower: -45, upper: 45, motorMode: 'velocity', targetVelocity: 1.5 },
          });
          assert.equal(jRev.ok, true);
          assert.equal(jRev.data.type, 'revolute');
          assert.equal(jRev.data.config.lower, -45);

          const jUpd = await agent.physics.updateJoint({
            ownerId: anchorId,
            targetId: pendId,
            config: { lower: -90, upper: 90, targetVelocity: 3.0 },
          });
          assert.equal(jUpd.ok, true);
          assert.equal(jUpd.data.config.lower, -90);

          await agent.undo();
          const afterUndoJoint = await agent.physics.listJoints({ agentId: anchorId });
          assert.equal(
            afterUndoJoint.data.joints[0].config.lower,
            -45,
            '1-step Undo of physics.updateJoint must restore previous joint config',
          );
          await agent.redo();
          assert.equal((await agent.physics.listJoints({ agentId: anchorId })).data.joints[0].config.lower, -90);

          // Create fixed joint, verify updateJoint rejects fixed, removeJoint + Undo
          const jFix = await agent.physics.createJoint({ ownerId: pendId, targetId: weightId, type: 'fixed', axis: 'z' });
          assert.equal(jFix.ok, true);
          const badUpdFix = await agent.physics.updateJoint({ ownerId: pendId, targetId: weightId, config: { lower: -10 } });
          assert.equal(badUpdFix.ok, false);
          assert.equal(badUpdFix.error.code, 'E_INVALID_ARG');

          // Remove fixed joint + remove dynamic body + 1-step Undo restores body & Rapier sync
          const rmJoint = await agent.physics.removeJoint({ ownerId: pendId, targetId: weightId });
          assert.equal(rmJoint.ok, true);
          const rmBody = await agent.physics.removeBody(weightId);
          assert.equal(rmBody.ok, true);
          assert.equal(weight.userData.physics, undefined);
          await agent.undo();
          assert.ok(weight.userData.physics && simulationManager.bodies.has(weight), '1-step Undo of physics.removeBody must restore body and Rapier sync');

          // Gap #2 stop(): play -> step forward (mesh falls) -> stop() -> transforms restored cleanly
          await agent.physics.removeJoint({ ownerId: anchorId, targetId: pendId });
          const startY = pendulum.position.y;
          const playRes = await agent.physics.control({ op: 'play' });
          assert.equal(playRes.ok, true);
          assert.equal(playRes.data.running, true);
          simulationManager.stepFrames(30);
          assert.ok(pendulum.position.y < startY - 0.2, `Expected pendulum to fall under gravity (${pendulum.position.y} vs ${startY})`);
          const stopRes = await agent.physics.control({ op: 'stop' });
          assert.equal(stopRes.ok, true);
          assert.equal(stopRes.data.running, false);
          assert.ok(
            Math.abs(pendulum.position.y - startY) < 1e-4,
            `SimulationManager.stop() must restore pre-play transform (${pendulum.position.y} vs ${startY})`,
          );

          // Gap #2 Abortable bake: abort mid-bake exits early on frame 3 and writes 0 keyframes to timeline
          const acDirect = new AbortController();
          const origEval = timelineEngine.evaluate.bind(timelineEngine);
          let evalCalls = 0;
          timelineEngine.evaluate = (f) => {
            evalCalls += 1;
            if (evalCalls === 3) acDirect.abort(new Error('Cancelled mid-bake'));
            return origEval(f);
          };
          let directBakeErr = null;
          try {
            simulationManager.bake({ fps: 30, frames: 12, startFrame: 0, signal: acDirect.signal });
          } catch (err) {
            directBakeErr = err;
          } finally {
            timelineEngine.evaluate = origEval;
          }
          assert.equal(directBakeErr?.name, 'AbortError', 'Aborted SimulationManager.bake must throw AbortError');
          assert.ok(evalCalls <= 4, `Aborted SimulationManager.bake must stop early (evalCalls=${evalCalls})`);
          assert.equal(
            timelineEngine.getKeyframes(pendulum).length,
            0,
            'Aborted physics.bake must write zero keyframes to timeline',
          );

          // Also verify AgentAPI maps aborted bake to E_CANCELLED
          const acApi = new AbortController();
          acApi.abort(new Error('Cancelled via AgentAPI'));
          const abortedBake = await agent._invokeWithContext(
            'physics.bake',
            [{ fps: 30, frames: 12, startFrame: 0 }],
            { signal: acApi.signal, toolId: 'physics.bake' },
          );
          assert.equal(abortedBake.ok, false);
          assert.equal(abortedBake.error.code, 'E_CANCELLED', 'Aborted physics.bake must return E_CANCELLED');

          // physics.step -> 1-step Undo must re-sync Rapier body positions so next step starts from undone height
          const yBeforeStep = pendulum.position.y;
          const stepRes = await agent.physics.step({ frames: 25, bake: false });
          assert.equal(stepRes.ok, true);
          assert.ok(pendulum.position.y < yBeforeStep - 0.3, 'physics.step must move dynamic body');
          await agent.undo();
          assert.ok(Math.abs(pendulum.position.y - yBeforeStep) < 1e-4, 'Undo of physics.step must restore Three position');
          await agent.physics.step({ frames: 1, bake: false });
          assert.ok(
            pendulum.position.y > yBeforeStep - 0.1,
            `Undo of physics.step must sync Rapier body (got y=${pendulum.position.y} vs start ${yBeforeStep})`,
          );
          await agent.undo();

          // Spinning body bake must preserve unwrapped Euler angle continuity beyond +-PI
          const spinBody = simulationManager.bodies.get(pendulum)?.body;
          if (spinBody?.setAngvel) spinBody.setAngvel({ x: 0, y: 18, z: 0 }, true);
          // Full bake + 1-step Undo removes all baked keyframes + Redo restores them
          const baked = await agent.physics.bake({ fps: 30, frames: 20, startFrame: 0 });
          assert.equal(baked.ok, true);
          const bakedKfs = timelineEngine.getKeyframes(pendulum);
          assert.ok(bakedKfs.length >= 20);
          const maxAbsRotY = Math.max(...bakedKfs.map((k) => Math.abs(k.rotation?.y || 0)));
          assert.ok(maxAbsRotY > Math.PI, `Baked spinning Euler rotation must unwrap beyond PI, got ${maxAbsRotY}`);
          await agent.undo();
          assert.equal(timelineEngine.getKeyframes(pendulum).length, 0, '1-step Undo of physics.bake must remove baked keyframes');
          await agent.redo();
          assert.ok(timelineEngine.getKeyframes(pendulum).length >= 20);

          // readOnly precedence (must reject with E_PERMISSION before node lookup / E_NOT_FOUND)
          const roJoint = await agent._invokeWithContext(
            'physics.createJoint',
            [{ ownerId: 'obj_nonexistent_ro', targetId: pendId, type: 'revolute', axis: 'z' }],
            { readOnly: true, toolId: 'physics.createJoint' },
          );
          assert.equal(roJoint.ok, false);
          assert.equal(roJoint.error.code, 'E_PERMISSION', 'physics.createJoint readOnly must return E_PERMISSION');
          const roStat = await agent._invokeWithContext('physics.status', [], { readOnly: true, toolId: 'physics.status' });
          assert.equal(roStat.ok, true);
          simulationManager.dispose?.();
        });
      },
    },
    {
      id: 'PARITY-45C1',
      name: 'Python studio_mcp <-> Cloudflare Edge MCP dispatch and validation parity for Timeline & Physics',
      async run() {
        const cases = [
          ['studio_timeline_control', { action: 'status' }],
          ['studio_timeline_control', { action: 'eval_curve', agent_id: 'obj_1', options: { channel: 'position.y', frames: [0, 15, 30] } }],
          ['studio_timeline_control', { action: 'simplify_curve', agent_id: 'obj_1', options: { channel: 'position.y', tolerance: 0.02 } }],
          ['studio_timeline_control', { action: 'manage_driver', agent_id: 'obj_1', options: { op: 'add', targetPath: 'position.y', expression: 'sin(frame)' } }],
          ['studio_physics_control', { action: 'status' }],
          ['studio_physics_control', { action: 'step', frames: 60, bake: true }],
          ['studio_physics_control', { action: 'set_body', agent_id: 'obj_1', config: { body: 'dynamic', mass: 2 } }],
          ['studio_physics_control', { action: 'create_joint', agent_id: 'obj_1', options: { targetId: 'obj_2', type: 'revolute', axis: 'z' } }],
          ['studio_physics_control', { action: 'create_joint', agent_id: 'obj_1', options: { targetId: 'obj_2', type: null } }],
          ['studio_physics_control', { action: 'control', options: { op: 'stop' } }],
          ['studio_physics_control', { action: 'bake', options: { fps: 30, frames: 45, startFrame: 0 } }],
        ];

        const pyPayloads = runPythonJson(`
import json, studio_mcp
captured = []
orig = studio_mcp.studio_agent_call
def fake_call(method, args=None, timeout_ms=None):
    captured.append({"method": method, "args": args or []})
    return json.dumps({"ok": True})
studio_mcp.studio_agent_call = fake_call
cases = json.loads(${JSON.stringify(JSON.stringify(cases))})
for tool_name, kw in cases:
    fn = getattr(studio_mcp, tool_name)
    res = json.loads(fn(**kw))
    assert res.get("ok") is True, f"Python failed for {tool_name} {kw}: {res}"
print(json.dumps(captured))
`);

        for (let i = 0; i < cases.length; i++) {
          const [toolName, args] = cases[i];
          const edge = await invokeEdgeMcp(toolName, args);
          assert.equal(edge.dispatched.length, 1);
          assert.deepEqual(
            { method: edge.dispatched[0].method, args: edge.dispatched[0].args },
            pyPayloads[i],
            `Edge vs Python dispatch parity mismatch for ${toolName} (${JSON.stringify(args)})`,
          );
        }

        // Negative validation parity: unsupported joint type, non-int fps, bad action
        const badCases = [
          ['studio_physics_control', { action: 'create_joint', agent_id: 'obj_1', options: { targetId: 'obj_2', type: 'ball' } }],
          ['studio_timeline_control', { action: 'set_playback', options: { fps: 29.5 } }],
          ['studio_timeline_control', { action: 'nonexistent_action' }],
          ['studio_physics_control', { action: 'step', frames: 999 }],
        ];
        const pyErrors = runPythonJson(`
import json, studio_mcp
bad = json.loads(${JSON.stringify(JSON.stringify(badCases))})
out = []
for tool_name, kw in bad:
    res = json.loads(getattr(studio_mcp, tool_name)(**kw))
    out.append(res.get("ok") is False and res.get("error", {}).get("code") == "E_INVALID_ARG")
print(json.dumps(out))
`);
        for (let i = 0; i < badCases.length; i++) {
          assert.equal(pyErrors[i], true, `Python must reject invalid case ${i}`);
          const [toolName, args] = badCases[i];
          let rejected = false;
          try {
            await invokeEdgeMcp(toolName, args);
          } catch {
            rejected = true;
          }
          assert.equal(rejected, true, `Edge MCP must reject invalid case ${i} (${toolName})`);
        }
      },
    },
    {
      id: 'ISOLATION-45C1',
      name: 'Maintainability line budgets, zero Three.js in mocap-kernel-bridge & zero GPL/AGPL in mocap_kernel',
      async run() {
        const bridgeSrc = fs.readFileSync(path.join(ROOT, 'js/animation/mocap-kernel-bridge.js'), 'utf8');
        assert.ok(!/from\s+['"]three['"]/.test(bridgeSrc), 'mocap-kernel-bridge.js must have 0 Three.js imports');

        const budgets = [
          ['js/agent/agent-validators.js', 150],
          ['js/agent/agent-timeline.js', 500],
          ['js/agent/agent-physics.js', 450],
          ['js/agent/catalog/timeline-rig-physics.json', 500],
          ['cloudflare/mcp-motion-dispatch.js', 250],
          ['mcp_motion_tools.py', 250],
        ];
        for (const [rel, maxLines] of budgets) {
          const lines = fs.readFileSync(path.join(ROOT, rel), 'utf8').split('\n').length;
          assert.ok(lines <= maxLines, `${rel} exceeded maintainability budget (${lines} > ${maxLines})`);
        }

        const cargoToml = fs.readFileSync(path.join(ROOT, 'crates/mocap_kernel/Cargo.toml'), 'utf8');
        assert.ok(!/\b(gpl|agpl)\b/i.test(cargoToml), 'mocap_kernel must contain zero GPL/AGPL dependencies');
      },
    },
  ];
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const probes = createTrack45c1Probes();
  let passed = 0;
  for (const probe of probes) {
    try {
      await probe.run();
      passed += 1;
      console.log(`ok   [${probe.id}] ${probe.name}`);
    } catch (err) {
      console.error(`FAIL [${probe.id}] ${probe.name}\n${err?.stack || err}`);
      process.exitCode = 1;
    }
  }
  console.log(`\nTrack 4.5C-1 suite: ${passed}/${probes.length} probes passed.`);
}

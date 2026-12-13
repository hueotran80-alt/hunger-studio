/**
 * Gate 2 Challenger 2 Regression Tests for reproducible Track 1 bugs:
 * 1) TimelineEngine.evaluate() NLA quaternion path (`nlaPose.rotation.quaternion` / `bPose.rotation.quaternion`)
 * 2) SimulationManager.bake() middle-Euler-axis (±π/2 Y-axis in XYZ) branch-cut jump
 *
 * Run:
 *   node --import ./tests/three-resolve-hooks.mjs tests/test_track1_challenger2_regressions.mjs
 */

import assert from 'node:assert/strict';
import * as THREE from 'three';
import { evaluateNLATracks } from '../js/animation/nla-drivers.js';
import { TimelineEngine } from '../js/animation/timeline-engine.js';
import { SceneManager } from '../js/core/scene-manager.js';
import { SimulationManager } from '../js/simulation/simulation-manager.js';

let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`  PASS  ${name}`);
  } catch (err) {
    failed += 1;
    console.error(`  FAIL  ${name}\n   `, err?.stack || err);
  }
}

await test('TimelineEngine.evaluate() applies NLA quaternion directly for object & bone regardless of rotation.order', () => {
  const sm = new SceneManager(new THREE.Scene());
  const tl = new TimelineEngine({ sceneManager: sm });

  const mesh = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshBasicMaterial());
  mesh.rotation.order = 'YXZ';
  sm.addObject(mesh);

  const rootBone = new THREE.Bone();
  rootBone.name = 'Hips';
  const spineBone = new THREE.Bone();
  spineBone.name = 'Spine';
  spineBone.rotation.order = 'YXZ';
  rootBone.add(spineBone);
  const skel = new THREE.Skeleton([rootBone, spineBone]);
  const rig = new THREE.SkinnedMesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshBasicMaterial());
  rig.add(rootBone);
  rig.bind(skel);
  sm.addObject(rig);

  const qObj = new THREE.Quaternion().setFromEuler(new THREE.Euler(0.4, Math.PI / 2, 0.3, 'XYZ'));
  const qBone = new THREE.Quaternion().setFromEuler(new THREE.Euler(-0.3, Math.PI / 2, 0.5, 'XYZ'));

  const act = {
    id: 'act_nla_quat',
    name: 'NlaQuatTest',
    keyframes: [{ frame: 0, quaternion: { x: qObj.x, y: qObj.y, z: qObj.z, w: qObj.w } }],
    boneTracks: [{
      boneName: 'Spine',
      positionTrack: [],
      rotationTrack: [{ frame: 0, quaternion: { x: qBone.x, y: qBone.y, z: qBone.z, w: qBone.w } }],
    }],
    fcurveMeta: {},
  };
  tl.actionsMap.set(act.id, act);

  const tracks = [{
    id: 'trk_1',
    name: 'Base',
    muted: false,
    solo: false,
    strips: [{ id: 's_1', actionId: act.id, startFrame: 0, endFrame: 10, blendMode: 'replace', influence: 1.0 }],
  }];
  tl.nlaTracks.set(mesh.uuid, tracks);
  tl.nlaTracks.set(rig.uuid, tracks);

  const expected = evaluateNLATracks(tracks, (id) => tl.getAction(id), 0, 'linear');
  tl.evaluate(0);

  const objErr = mesh.quaternion.angleTo(expected.rotation.quaternion);
  const boneErr = spineBone.quaternion.angleTo(expected.bones.get('Spine').rotation.quaternion);
  assert.ok(objErr < 1e-5, `Object NLA quaternion mismatch (order=YXZ): angleErr=${objErr.toFixed(6)} rad`);
  assert.ok(boneErr < 1e-5, `Bone NLA quaternion mismatch (order=YXZ): angleErr=${boneErr.toFixed(6)} rad`);
});

await test('SimulationManager.bake() preserves continuous rotation without ±π branch-cut flip on Y-axis >720° spin', async () => {
  const sm = new SceneManager(new THREE.Scene());
  const tl = new TimelineEngine({ sceneManager: sm });
  const sim = new SimulationManager({ sceneManager: sm, timelineEngine: tl });
  await sim.init();
  sim.setGravity(0, 0, 0);

  const spinner = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial());
  sm.addObject(spinner);
  const entry = sim.addObject(spinner, {
    body: 'dynamic',
    collider: 'box',
    mass: 1,
    friction: 0.5,
    restitution: 0.2,
    linearDamping: 0,
    angularDamping: 0,
  });
  entry.body.setAngvel({ x: 0, y: 12.0, z: 0 }, true);

  sim.bake({ fps: 30, frames: 30, startFrame: 0 });

  const track = tl.tracks.get(spinner.uuid);
  const kfs = [...track.keyframes].sort((a, b) => a.frame - b.frame);
  let maxStepJump = 0;
  for (let i = 1; i < kfs.length; i++) {
    const p = kfs[i - 1].rotation;
    const c = kfs[i].rotation;
    maxStepJump = Math.max(maxStepJump, Math.abs(c.x - p.x), Math.abs(c.y - p.y), Math.abs(c.z - p.z));
  }
  assert.ok(maxStepJump < 1.0, `Euler ±π branch-cut jump in baked keyframes: maxStepJump=${maxStepJump.toFixed(3)} rad`);

  // Also verify mid-frame playback doesn't flip 180° between keyframes
  for (let f = 0; f < 30; f++) {
    tl.evaluate(f + 0.5);
    const qExp = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), (f + 0.5) * 0.4);
    const err = spinner.quaternion.angleTo(qExp);
    assert.ok(err < 0.25, `Mid-frame ${f + 0.5} orientation flipped: err=${err.toFixed(3)} rad`);
  }

  sim.dispose();
});

console.log(`\nChallenger 2 Regression Summary: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);

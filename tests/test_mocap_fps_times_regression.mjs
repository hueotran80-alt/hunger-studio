/**
 * Regression test for Gate 2 finding:
 * `processJointsWasm(jointSeries, { fps })` without explicit `options.times`
 * must compute frame timestamps as `f / fps` (not hardcoded `f / 30`).
 *
 * Run: node tests/test_mocap_fps_times_regression.mjs
 */
import assert from 'node:assert/strict';
import { initMocapKernel, processJointsWasm } from '../js/animation/mocap-kernel-bridge.js';

assert.equal(await initMocapKernel(), true);

function makeStandingSeries(nFrames) {
  return Array.from({ length: nFrames }, () => ({
    nose: [0, -0.58, 0.05],
    leftShoulder: [0.18, -0.45, 0],
    rightShoulder: [-0.18, -0.45, 0],
    leftElbow: [0.35, -0.25, 0.04],
    rightElbow: [-0.35, -0.25, 0.04],
    leftWrist: [0.46, -0.05, 0.08],
    rightWrist: [-0.46, -0.05, 0.08],
    leftHip: [0.10, 0.0, 0],
    rightHip: [-0.10, 0.0, 0],
    leftKnee: [0.10, 0.43, 0.05],
    rightKnee: [-0.10, 0.43, 0.05],
    leftAnkle: [0.10, 0.85, 0.0],
    rightAnkle: [-0.10, 0.85, 0.0],
    leftFoot: [0.10, 0.90, 0.14],
    rightFoot: [-0.10, 0.90, 0.14],
  }));
}

for (const fps of [15, 24, 60, 120]) {
  const nFrames = fps * 2 + 1; // exactly 2.0s at `fps`
  const res = processJointsWasm(makeStandingSeries(nFrames), { fps, footLock: false });
  assert.ok(res && res.frames.length === nFrames);
  const lastTime = res.frames[nFrames - 1].time;
  assert.ok(
    Math.abs(lastTime - 2.0) < 1e-4,
    `processJointsWasm({fps:${fps}}) without options.times produced last frame time=${lastTime}s (expected 2.0s)`
  );
}

console.log('ok   processJointsWasm respects options.fps for frame timestamps when options.times is omitted');

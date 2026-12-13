/**
 * Module toán & schema thuần dùng chung cho pipeline Mocap (không DOM, không Three.js).
 * File: js/animation/mocap-math.js
 *
 * Hợp nhất các helper thuần dùng chung cho MocapUI, CameraFraming, MocapKernelBridge
 * và MocapRetargeter để hành vi nhất quán và test trực tiếp được bằng Node.
 */

/** Kẹp giá trị vào khoảng [lo, hi]. */
export function clamp(v, lo, hi) {
  return Math.min(hi, Math.max(lo, v));
}

/**
 * Trung vị (median) — bỏ giá trị không phải số trước khi sort.
 * @param {Array<number>} values
 * @returns {number|null} null khi không còn giá trị hợp lệ nào.
 */
export function median(values) {
  const arr = (Array.isArray(values) ? values : [])
    .filter((v) => Number.isFinite(v))
    .slice()
    .sort((a, b) => a - b);
  if (arr.length === 0) return null;
  const mid = arr.length >> 1;
  return arr.length % 2 ? arr[mid] : (arr[mid - 1] + arr[mid]) / 2;
}

/**
 * Tìm chỉ số frame có mốc thời gian gần `time` nhất bằng tìm kiếm nhị phân.
 * Yêu cầu `times` đã tăng dần (đúng thứ tự của mocapFrames).
 *
 * @param {Array<{time?: number}>|Array<number>} frames Mảng frame (dùng field `time`) hoặc mảng thời gian.
 * @param {number} time Giây cần khớp.
 * @returns {number} -1 nếu mảng rỗng.
 */
export function closestFrameIndexByTime(frames, time) {
  const n = Array.isArray(frames) ? frames.length : 0;
  if (n === 0) return -1;
  const at = (i) => (typeof frames[i] === 'number' ? frames[i] : (frames[i]?.time || 0));
  let lo = 0;
  let hi = n - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (at(mid) < time) lo = mid + 1;
    else hi = mid;
  }
  if (lo > 0 && Math.abs(at(lo - 1) - time) < Math.abs(at(lo) - time)) return lo - 1;
  return lo;
}

/**
 * Cặp chỉ số landmark MediaPipe Pose nối thành khung xương 2D để vẽ overlay.
 * (Trước đây là `this.boneConnections` trong MocapUI.)
 */
export const POSE_BONE_CONNECTIONS = Object.freeze([
  // Shoulders & Torso
  [11, 12], [11, 23], [12, 24], [23, 24],
  // Left Arm & Hand
  [11, 13], [13, 15], [15, 19],
  // Right Arm & Hand
  [12, 14], [14, 16], [16, 20],
  // Left Leg & Foot
  [23, 25], [25, 27], [27, 31],
  // Right Leg & Foot
  [24, 26], [26, 28], [28, 32],
  // Head
  [0, 1], [1, 2], [2, 3], [3, 7],
  [0, 4], [4, 5], [5, 6], [6, 8],
  [9, 10], [11, 0], [12, 0],
]);

/** Joints emitted by the tracking engine (shared schema across WASM & JS bridge). */
export const SKELETON_JOINTS = Object.freeze([
  'nose',
  'leftShoulder', 'rightShoulder',
  'leftElbow', 'rightElbow',
  'leftWrist', 'rightWrist',
  'leftHandIndex', 'rightHandIndex',
  'leftHip', 'rightHip',
  'leftKnee', 'rightKnee',
  'leftAnkle', 'rightAnkle',
  'leftFoot', 'rightFoot',
]);

/** Parent -> child chains, in topological order (parents before children). */
export const BONE_CHAINS = Object.freeze([
  ['leftShoulder', 'leftElbow'],
  ['leftElbow', 'leftWrist'],
  ['leftWrist', 'leftHandIndex'],
  ['rightShoulder', 'rightElbow'],
  ['rightElbow', 'rightWrist'],
  ['rightWrist', 'rightHandIndex'],
  ['leftHip', 'leftKnee'],
  ['leftKnee', 'leftAnkle'],
  ['leftAnkle', 'leftFoot'],
  ['rightHip', 'rightKnee'],
  ['rightKnee', 'rightAnkle'],
  ['rightAnkle', 'rightFoot'],
]);

function _num(value, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function _toVec3(value) {
  if (!value || typeof value.length !== 'number') return [0, 0, 0];
  return [_num(value[0], 0), _num(value[1], 0), _num(value[2], 0)];
}

function _round5(n) {
  return Number(_num(n, 0).toFixed(5));
}

/**
 * Assembles canonical studio mocap frames (derived torso joints + optional root offset).
 * `times` (seconds, real video timestamps) overrides default `i / fps`.
 * @param {Array<Object>} jointSeries
 * @param {{fps?: number, times?: number[], rootOffsets?: Array<number[]>}} [options]
 */
export function buildMocapFrames(jointSeries, options = {}) {
  const fps = Math.max(1, _num(options.fps, 30));
  const rootOffsets = Array.isArray(options.rootOffsets) ? options.rootOffsets : null;
  const times = Array.isArray(options.times) ? options.times : null;

  return (jointSeries || []).map((sm = {}, i) => {
    const off = _toVec3(rootOffsets ? rootOffsets[i] : [0, 0, 0]);
    const withRoot = (vec) => [
      _round5(vec[0] + off[0]),
      _round5(vec[1] + off[1]),
      _round5(vec[2] + off[2]),
    ];

    const lh = _toVec3(sm.leftHip);
    const rh = _toVec3(sm.rightHip);
    const ls = _toVec3(sm.leftShoulder);
    const rs = _toVec3(sm.rightShoulder);
    const midHip = [(lh[0] + rh[0]) * 0.5, (lh[1] + rh[1]) * 0.5, (lh[2] + rh[2]) * 0.5];
    const midSh = [(ls[0] + rs[0]) * 0.5, (ls[1] + rs[1]) * 0.5, (ls[2] + rs[2]) * 0.5];
    const spine = [
      midHip[0] + (midSh[0] - midHip[0]) * 0.65,
      midHip[1] + (midSh[1] - midHip[1]) * 0.65,
      midHip[2] + (midSh[2] - midHip[2]) * 0.65,
    ];

    return {
      time: _round5(times && Number.isFinite(times[i]) ? times[i] : i / fps),
      midHip: withRoot(midHip),
      spine: withRoot(spine),
      neck: withRoot(midSh),
      nose: withRoot(_toVec3(sm.nose)),
      leftShoulder: withRoot(ls),
      leftElbow: withRoot(_toVec3(sm.leftElbow)),
      leftWrist: withRoot(_toVec3(sm.leftWrist)),
      leftHandIndex: withRoot(_toVec3(sm.leftHandIndex)),
      rightShoulder: withRoot(rs),
      rightElbow: withRoot(_toVec3(sm.rightElbow)),
      rightWrist: withRoot(_toVec3(sm.rightWrist)),
      rightHandIndex: withRoot(_toVec3(sm.rightHandIndex)),
      leftHip: withRoot(lh),
      leftKnee: withRoot(_toVec3(sm.leftKnee)),
      leftAnkle: withRoot(_toVec3(sm.leftAnkle)),
      leftFoot: withRoot(_toVec3(sm.leftFoot)),
      rightHip: withRoot(rh),
      rightKnee: withRoot(_toVec3(sm.rightKnee)),
      rightAnkle: withRoot(_toVec3(sm.rightAnkle)),
      rightFoot: withRoot(_toVec3(sm.rightFoot)),
    };
  });
}

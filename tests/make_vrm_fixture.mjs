/**
 * Deterministic generator for CC0 synthetic VRM 1.0 fixture (`tests/fixtures/vrm1_synthetic.vrm`).
 * Run: node tests/make_vrm_fixture.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT_PATH = path.join(ROOT, 'tests', 'fixtures', 'vrm1_synthetic.vrm');

// 25 skeleton joints + 1 root + 1 skinned mesh = 27 glTF nodes
// Each joint: [keyName, vrmBoneName, parentIdx, translation, rotationXYZW]
const SKELETON_NODES = [
  ['Root', null, -1, [0, 0, 0], [0, 0, 0, 1]],
  ['J_Bip_C_Hips', 'hips', 0, [0, 0.95, 0], [0, 0, 0, 1]],
  ['J_Bip_C_Spine', 'spine', 1, [0, 0.12, 0], [0, 0, 0, 1]],
  ['J_Bip_C_Chest', 'chest', 2, [0, 0.14, 0], [0, 0, 0, 1]],
  ['J_Bip_C_UpperChest', 'upperChest', 3, [0, 0.14, 0], [0, 0, 0, 1]],
  ['J_Bip_C_Neck', 'neck', 4, [0, 0.13, 0], [0, 0, 0, 1]],
  ['J_Bip_C_Head', 'head', 5, [0, 0.12, 0], [0, 0, 0, 1]],
  ['J_Bip_C_Jaw', 'jaw', 6, [0, 0.04, 0.06], [0, 0, 0, 1]],
  ['Hair_Root', null, 6, [0, 0.12, -0.08], [0, 0, 0, 1]],
  ['Hair_Tip', null, 8, [0, -0.22, -0.04], [0, 0, 0, 1]],
  ['J_Bip_L_Shoulder', 'leftShoulder', 4, [0.06, 0.08, 0], [0, 0, 0, 1]],
  ['J_Bip_L_UpperArm', 'leftUpperArm', 10, [0.10, 0, 0], [0, 0, -0.0871557, 0.9961947]], // ~ -10 deg Z
  ['J_Bip_L_LowerArm', 'leftLowerArm', 11, [0.26, 0, 0], [0, 0, 0.0871557, 0.9961947]],
  ['J_Bip_L_Hand', 'leftHand', 12, [0.24, 0, 0], [0, 0, 0, 1]],
  ['J_Bip_R_Shoulder', 'rightShoulder', 4, [-0.06, 0.08, 0], [0, 0, 0, 1]],
  ['J_Bip_R_UpperArm', 'rightUpperArm', 14, [-0.10, 0, 0], [0, 0, 0.0871557, 0.9961947]],
  ['J_Bip_R_LowerArm', 'rightLowerArm', 15, [-0.26, 0, 0], [0, 0, -0.0871557, 0.9961947]],
  ['J_Bip_R_Hand', 'rightHand', 16, [-0.24, 0, 0], [0, 0, 0, 1]],
  ['J_Bip_L_UpperLeg', 'leftUpperLeg', 1, [0.10, -0.05, 0], [0, 0, 0, 1]],
  ['J_Bip_L_LowerLeg', 'leftLowerLeg', 18, [0, -0.42, 0], [0, 0, 0, 1]],
  ['J_Bip_L_Foot', 'leftFoot', 19, [0, -0.40, 0], [0, 0, 0, 1]],
  ['J_Bip_L_ToeBase', 'leftToes', 20, [0, -0.08, 0.10], [0, 0, 0, 1]],
  ['J_Bip_R_UpperLeg', 'rightUpperLeg', 1, [-0.10, -0.05, 0], [0, 0, 0, 1]],
  ['J_Bip_R_LowerLeg', 'rightLowerLeg', 22, [0, -0.42, 0], [0, 0, 0, 1]],
  ['J_Bip_R_Foot', 'rightFoot', 23, [0, -0.40, 0], [0, 0, 0, 1]],
  ['J_Bip_R_ToeBase', 'rightToes', 24, [0, -0.08, 0.10], [0, 0, 0, 1]],
];

const BODY_MESH_NODE_IDX = SKELETON_NODES.length; // 26

function quatToMat4(q, t) {
  const [x, y, z, w] = q;
  const x2 = x + x, y2 = y + y, z2 = z + z;
  const xx = x * x2, xy = x * y2, xz = x * z2;
  const yy = y * y2, yz = y * z2, zz = z * z2;
  const wx = w * x2, wy = w * y2, wz = w * z2;
  return [
    1 - (yy + zz), xy + wz, xz - wy, 0,
    xy - wz, 1 - (xx + zz), yz + wx, 0,
    xz + wy, yz - wx, 1 - (xx + yy), 0,
    t[0], t[1], t[2], 1,
  ];
}

function mulMat4(a, b) {
  const out = new Array(16).fill(0);
  for (let c = 0; c < 4; c++) {
    for (let r = 0; r < 4; r++) {
      out[c * 4 + r] =
        a[0 * 4 + r] * b[c * 4 + 0] +
        a[1 * 4 + r] * b[c * 4 + 1] +
        a[2 * 4 + r] * b[c * 4 + 2] +
        a[3 * 4 + r] * b[c * 4 + 3];
    }
  }
  return out;
}

// Rigid-transform inverse (R^T, -R^T * t)
function invertRigidMat4(m) {
  const tx = m[12], ty = m[13], tz = m[14];
  const r00 = m[0], r10 = m[1], r20 = m[2];
  const r01 = m[4], r11 = m[5], r21 = m[6];
  const r02 = m[8], r12 = m[9], r22 = m[10];
  return [
    r00, r01, r02, 0,
    r10, r11, r12, 0,
    r20, r21, r22, 0,
    -(r00 * tx + r10 * ty + r20 * tz),
    -(r01 * tx + r11 * ty + r21 * tz),
    -(r02 * tx + r12 * ty + r22 * tz),
    1,
  ];
}

const worldMats = new Array(SKELETON_NODES.length);
for (let i = 0; i < SKELETON_NODES.length; i++) {
  const [, , parentIdx, tr, rot] = SKELETON_NODES[i];
  const local = quatToMat4(rot, tr);
  worldMats[i] = parentIdx >= 0 ? mulMat4(worldMats[parentIdx], local) : local;
}

// Build child lists & glTF nodes
const childrenMap = SKELETON_NODES.map(() => []);
for (let i = 1; i < SKELETON_NODES.length; i++) {
  childrenMap[SKELETON_NODES[i][2]].push(i);
}
childrenMap[0].push(BODY_MESH_NODE_IDX);

const nodes = SKELETON_NODES.map(([name, , , tr, rot], i) => {
  const n = { name, translation: tr, rotation: rot };
  if (childrenMap[i].length > 0) n.children = childrenMap[i];
  return n;
});
nodes.push({ name: 'BodyMesh', mesh: 0, skin: 0 });

// Build simple box geometry per major bone so mesh looks like a clean segmented humanoid
const positions = [];
const normals = [];
const uvs = [];
const joints = [];
const weights = [];
const indices = [];

function addBoxForJoint(jointIdx, sx, sy, sz, ox = 0, oy = 0, oz = 0) {
  const wm = worldMats[jointIdx];
  const cx = wm[12] + ox, cy = wm[13] + oy, cz = wm[14] + oz;
  const hx = sx * 0.5, hy = sy * 0.5, hz = sz * 0.5;
  const faces = [
    [[0, 0, 1], [[-hx, -hy, hz], [hx, -hy, hz], [hx, hy, hz], [-hx, hy, hz]]],
    [[0, 0, -1], [[hx, -hy, -hz], [-hx, -hy, -hz], [-hx, hy, -hz], [hx, hy, -hz]]],
    [[1, 0, 0], [[hx, -hy, hz], [hx, -hy, -hz], [hx, hy, -hz], [hx, hy, hz]]],
    [[-1, 0, 0], [[-hx, -hy, -hz], [-hx, -hy, hz], [-hx, hy, hz], [-hx, hy, -hz]]],
    [[0, 1, 0], [[-hx, hy, hz], [hx, hy, hz], [hx, hy, -hz], [-hx, hy, -hz]]],
    [[0, -1, 0], [[-hx, -hy, -hz], [hx, -hy, -hz], [hx, -hy, hz], [-hx, -hy, hz]]],
  ];
  for (const [nrm, quad] of faces) {
    const base = positions.length / 3;
    for (let k = 0; k < 4; k++) {
      const [px, py, pz] = quad[k];
      positions.push(cx + px, cy + py, cz + pz);
      normals.push(nrm[0], nrm[1], nrm[2]);
      uvs.push(k === 1 || k === 2 ? 1 : 0, k >= 2 ? 1 : 0);
      joints.push(jointIdx, 0, 0, 0);
      weights.push(1, 0, 0, 0);
    }
    indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
  }
}

addBoxForJoint(1, 0.22, 0.12, 0.14); // hips
addBoxForJoint(2, 0.20, 0.14, 0.13, 0, 0.05, 0); // spine
addBoxForJoint(3, 0.24, 0.14, 0.15, 0, 0.05, 0); // chest
addBoxForJoint(4, 0.26, 0.14, 0.15, 0, 0.05, 0); // upperChest
addBoxForJoint(5, 0.09, 0.12, 0.09, 0, 0.04, 0); // neck
addBoxForJoint(6, 0.18, 0.22, 0.20, 0, 0.08, 0); // head (verts 120..143)
addBoxForJoint(9, 0.06, 0.20, 0.05, 0, 0.10, 0); // hair strand
addBoxForJoint(11, 0.24, 0.07, 0.07, 0.12, 0, 0); // L upper arm
addBoxForJoint(12, 0.22, 0.06, 0.06, 0.11, 0, 0); // L lower arm
addBoxForJoint(13, 0.10, 0.04, 0.07, 0.05, 0, 0); // L hand
addBoxForJoint(15, 0.24, 0.07, 0.07, -0.12, 0, 0); // R upper arm
addBoxForJoint(16, 0.22, 0.06, 0.06, -0.11, 0, 0); // R lower arm
addBoxForJoint(17, 0.10, 0.04, 0.07, -0.05, 0, 0); // R hand
addBoxForJoint(18, 0.11, 0.40, 0.11, 0, -0.20, 0); // L thigh
addBoxForJoint(19, 0.09, 0.38, 0.09, 0, -0.19, 0); // L shin
addBoxForJoint(20, 0.09, 0.06, 0.18, 0, -0.04, 0.05); // L foot
addBoxForJoint(22, 0.11, 0.40, 0.11, 0, -0.20, 0); // R thigh
addBoxForJoint(23, 0.09, 0.38, 0.09, 0, -0.19, 0); // R shin
addBoxForJoint(24, 0.09, 0.06, 0.18, 0, -0.04, 0.05); // R foot

const vertCount = positions.length / 3;
const morphNames = ['Fcl_EYE_Close_L', 'Fcl_MTH_A', 'Fcl_ALL_Joy', 'Fcl_ALL_Angry', 'Fcl_ALL_Sorrow', 'Fcl_ALL_Surprised'];
const morphDeltas = morphNames.map((_, mIdx) => {
  const arr = new Float32Array(positions.length);
  // Displace a few head vertices slightly per morph target
  const headVertStart = 5 * 24;
  for (let v = 0; v < 24; v++) {
    arr[(headVertStart + v) * 3 + 1] = (mIdx + 1) * 0.002;
  }
  return arr;
});

// Compute min/max for POSITION
const posMin = [Infinity, Infinity, Infinity];
const posMax = [-Infinity, -Infinity, -Infinity];
for (let i = 0; i < vertCount; i++) {
  for (let k = 0; k < 3; k++) {
    const v = positions[i * 3 + k];
    if (v < posMin[k]) posMin[k] = v;
    if (v > posMax[k]) posMax[k] = v;
  }
}

// Inverse bind matrices for joints 0..25
const ibmArr = new Float32Array(SKELETON_NODES.length * 16);
for (let i = 0; i < SKELETON_NODES.length; i++) {
  ibmArr.set(invertRigidMat4(worldMats[i]), i * 16);
}

// Pack BIN buffer
const chunks = [];
const bufferViews = [];
const accessors = [];
let byteOffset = 0;

function appendView(typedArr, target) {
  const buf = Buffer.from(typedArr.buffer, typedArr.byteOffset, typedArr.byteLength);
  const pad = (4 - (buf.length % 4)) % 4;
  const viewIdx = bufferViews.length;
  bufferViews.push({ buffer: 0, byteOffset, byteLength: buf.length, ...(target ? { target } : {}) });
  chunks.push(buf);
  if (pad > 0) chunks.push(Buffer.alloc(pad));
  byteOffset += buf.length + pad;
  return viewIdx;
}

const posView = appendView(new Float32Array(positions), 34962);
const posAcc = accessors.length;
accessors.push({ bufferView: posView, componentType: 5126, count: vertCount, type: 'VEC3', min: posMin, max: posMax });

const nrmView = appendView(new Float32Array(normals), 34962);
const nrmAcc = accessors.length;
accessors.push({ bufferView: nrmView, componentType: 5126, count: vertCount, type: 'VEC3' });

const uvView = appendView(new Float32Array(uvs), 34962);
const uvAcc = accessors.length;
accessors.push({ bufferView: uvView, componentType: 5126, count: vertCount, type: 'VEC2' });

const jntView = appendView(new Uint16Array(joints), 34962);
const jntAcc = accessors.length;
accessors.push({ bufferView: jntView, componentType: 5123, count: vertCount, type: 'VEC4' });

const wgtView = appendView(new Float32Array(weights), 34962);
const wgtAcc = accessors.length;
accessors.push({ bufferView: wgtView, componentType: 5126, count: vertCount, type: 'VEC4' });

const idxView = appendView(new Uint16Array(indices), 34963);
const idxAcc = accessors.length;
accessors.push({ bufferView: idxView, componentType: 5123, count: indices.length, type: 'SCALAR' });

const ibmView = appendView(ibmArr);
const ibmAcc = accessors.length;
accessors.push({ bufferView: ibmView, componentType: 5126, count: SKELETON_NODES.length, type: 'MAT4' });

const morphTargets = [];
for (const d of morphDeltas) {
  let mn = [Infinity, Infinity, Infinity], mx = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < vertCount; i++) {
    for (let k = 0; k < 3; k++) {
      const v = d[i * 3 + k];
      if (v < mn[k]) mn[k] = v;
      if (v > mx[k]) mx[k] = v;
    }
  }
  const vIdx = appendView(d, 34962);
  const aIdx = accessors.length;
  accessors.push({ bufferView: vIdx, componentType: 5126, count: vertCount, type: 'VEC3', min: mn, max: mx });
  morphTargets.push({ POSITION: aIdx });
}

// Build VRMC_vrm humanBones map
const humanBones = {};
for (let i = 0; i < SKELETON_NODES.length; i++) {
  const vrmBone = SKELETON_NODES[i][1];
  if (vrmBone) humanBones[vrmBone] = { node: i };
}

const gltfJson = {
  asset: { version: '2.0', generator: 'web-blender-studio make_vrm_fixture.mjs (CC0)' },
  extensionsUsed: ['VRMC_vrm', 'VRMC_springBone', 'VRMC_materials_mtoon'],
  scene: 0,
  scenes: [{ name: 'VRM1_Synthetic', nodes: [0] }],
  nodes,
  meshes: [{
    name: 'BodyMesh',
    primitives: [{
      attributes: { POSITION: posAcc, NORMAL: nrmAcc, TEXCOORD_0: uvAcc, JOINTS_0: jntAcc, WEIGHTS_0: wgtAcc },
      indices: idxAcc,
      material: 0,
      targets: morphTargets,
    }],
    weights: morphNames.map(() => 0),
    extras: { targetNames: morphNames },
  }],
  skins: [{
    name: 'VRM_Skeleton',
    skeleton: 1,
    joints: SKELETON_NODES.map((_, i) => i),
    inverseBindMatrices: ibmAcc,
  }],
  materials: [{
    name: 'MToon_Body',
    pbrMetallicRoughness: { baseColorFactor: [0.85, 0.89, 0.96, 1.0], metallicFactor: 0.0, roughnessFactor: 0.9 },
    extensions: {
      VRMC_materials_mtoon: {
        specVersion: '1.0',
        shadeColorFactor: [0.55, 0.62, 0.78],
        shadingToonyFactor: 0.9,
        shadingShiftFactor: -0.1,
      },
    },
  }],
  buffers: [{ byteLength: byteOffset }],
  bufferViews,
  accessors,
  extensions: {
    VRMC_vrm: {
      specVersion: '1.0',
      meta: {
        name: 'Synthetic VRM1',
        version: '1.0',
        authors: ['Web Blender Studio'],
        copyrightInformation: 'CC0 1.0 Universal',
        licenseUrl: 'https://vrm.dev/licenses/1.0/',
        avatarPermission: 'everyone',
        commercialUsage: 'personalProfit',
        allowRedistribution: true,
        modification: 'allowModificationRedistribution',
      },
      humanoid: { humanBones },
      expressions: {
        preset: {
          blinkLeft: { morphTargetBinds: [{ node: BODY_MESH_NODE_IDX, index: 0, weight: 1.0 }] },
          aa: { morphTargetBinds: [{ node: BODY_MESH_NODE_IDX, index: 1, weight: 1.0 }] },
          happy: { morphTargetBinds: [{ node: BODY_MESH_NODE_IDX, index: 2, weight: 1.0 }] },
          angry: { morphTargetBinds: [{ node: BODY_MESH_NODE_IDX, index: 3, weight: 1.0 }] },
          sad: { morphTargetBinds: [{ node: BODY_MESH_NODE_IDX, index: 4, weight: 1.0 }] },
          surprised: { morphTargetBinds: [{ node: BODY_MESH_NODE_IDX, index: 5, weight: 1.0 }] },
        },
      },
    },
    VRMC_springBone: {
      specVersion: '1.0',
      colliders: [{ node: 6, shape: { sphere: { offset: [0, 0.08, 0], radius: 0.11 } } }],
      colliderGroups: [{ name: 'HeadCollider', colliders: [0] }],
      springs: [{
        name: 'HairSpring',
        colliderGroups: [0],
        joints: [
          { node: 8, hitRadius: 0.02, stiffness: 1.0, gravityPower: 0.2, dragForce: 0.4 },
          { node: 9, hitRadius: 0.02, stiffness: 0.8, gravityPower: 0.2, dragForce: 0.4 },
        ],
      }],
    },
  },
};

const jsonRaw = Buffer.from(JSON.stringify(gltfJson), 'utf8');
const jsonPad = (4 - (jsonRaw.length % 4)) % 4;
const jsonBuf = jsonPad ? Buffer.concat([jsonRaw, Buffer.alloc(jsonPad, 0x20)]) : jsonRaw;
const binBuf = Buffer.concat(chunks);

const totalLen = 12 + 8 + jsonBuf.length + 8 + binBuf.length;
const out = Buffer.alloc(totalLen);
let p = 0;
out.writeUInt32LE(0x46546C67, p); p += 4; // 'glTF'
out.writeUInt32LE(2, p); p += 4;
out.writeUInt32LE(totalLen, p); p += 4;
out.writeUInt32LE(jsonBuf.length, p); p += 4;
out.writeUInt32LE(0x4E4F534A, p); p += 4; // 'JSON'
jsonBuf.copy(out, p); p += jsonBuf.length;
out.writeUInt32LE(binBuf.length, p); p += 4;
out.writeUInt32LE(0x004E4942, p); p += 4; // 'BIN\0'
binBuf.copy(out, p);

fs.mkdirSync(path.dirname(OUT_PATH), { recursive: true });
fs.writeFileSync(OUT_PATH, out);
console.log(`Generated ${OUT_PATH} (${out.length} bytes, ${vertCount} verts, ${SKELETON_NODES.length} nodes)`);

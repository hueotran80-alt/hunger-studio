import * as THREE from 'three';
import { crc32 } from './crc32.js';

// A change detector for the evaluated cage. UV, color and material edits
// do not change the solid. Always read the data, including in-place edits
// made by tools that do not bump BufferAttribute.version.
function cageStamp(g) {
  const p = g.attributes?.position;
  if (!p) return '';
  const buf = new Float32Array(1);
  const bits = new Uint32Array(buf.buffer);
  let a = 2166136261;
  let b = 5381;
  const add = value => {
    a = Math.imul(a ^ value, 16777619);
    b = Math.imul(b, 33) + value | 0;
  };
  for (let i = 0; i < p.count; ++i) {
    for (let j = 0; j < 3; ++j) {
      buf[0] = p.getComponent(i, j);
      add(bits[0]);
    }
  }
  for (let i = 0; i < (g.index?.count || 0); ++i) add(g.index.getX(i));
  return [p.count, g.index?.count || 0, a, b].join('/');
}

const constructors = { BoxGeometry: THREE.BoxGeometry, SphereGeometry: THREE.SphereGeometry,
  CylinderGeometry: THREE.CylinderGeometry, ConeGeometry: THREE.ConeGeometry };

// A primitive can have parameters even after sculpting. Prove that the
// vertices and topology still describe it before trusting those parameters.
// Three often translates a new primitive to move its origin to the base.
function primitiveSource(g) {
  if (!Object.hasOwn(constructors, g.type) || !g.parameters || !g.index) return null;
  const ref = constructors[g.type].fromJSON(g.parameters);
  try {
    const p = g.attributes.position, q = ref.attributes.position;
    if (!p || p.count !== q.count || g.index.count !== ref.index.count) return null;
    for (let i = 0; i < g.index.count; ++i) if (g.index.getX(i) !== ref.index.getX(i)) return null;
    const shift = new THREE.Vector3().fromBufferAttribute(p, 0)
      .sub(new THREE.Vector3().fromBufferAttribute(q, 0));
    for (let i = 0; i < p.count; ++i) {
      for (let j = 0; j < 3; ++j) {
        const from = q.getComponent(i, j), dx = shift.getComponent(j);
        if (!(Math.abs(p.getComponent(i, j) - from - dx) <= 2e-7 * (Math.abs(from) + Math.abs(dx)))) return null;
      }
    }
    return { type: g.type, parameters: { ...g.parameters }, matrix: new THREE.Matrix4().makeTranslation(shift).toArray() };
  } finally {
    ref.dispose();
  }
}

function brepStamp(text) {
  return typeof text === 'string' ? crc32(new TextEncoder().encode(text)) : undefined;
}

export function stampBrep(g, linearDeflection) {
  g.userData.cadSource = { stamp:cageStamp(g), brepStamp:brepStamp(g.userData.occtBrep), linearDeflection };
}

export function cadSourceOf(g) {
  if (!g) return null;
  const saved = g.userData?.cadSource;
  if (saved) {
    if (saved.stamp !== cageStamp(g)) return null;
    if (saved.brepStamp !== undefined && saved.brepStamp !== brepStamp(g.userData.occtBrep)) return null;
    if (saved.matrix && (saved.matrix.length !== 16 || !saved.matrix.every(Number.isFinite))) return null;
    return saved;
  }
  if (g.userData?.occtBrep) return {}; // pre-stamp WBS
  const source = primitiveSource(g);
  return source && { ...source, stamp: cageStamp(g) };
}

export function cadTransform(matrix) {
  if (!matrix.elements.every(Number.isFinite) || Math.abs(matrix.determinant()) < 1e-15) {
    throw new Error('Cannot transform a solid by a singular or invalid matrix.');
  }
  const [a, b, c] = [0, 1, 2].map(i => new THREE.Vector3().setFromMatrixColumn(matrix, i));
  const tol = 1e-10 * a.lengthSq();
  const affine = [a.dot(b), a.dot(c), b.dot(c), a.lengthSq()-b.lengthSq(), a.lengthSq()-c.lengthSq()]
    .some(v => Math.abs(v) > tol);
  return { affine, matrix: matrix.clone().transpose().toArray().slice(0, 12) };
}

// Apply and Set Origin must make the selected instance independent. Keep the
// accumulated affine transform in metres with the immutable analytic source.
export function bakeGeometry(g, matrix) {
  const source = cadSourceOf(g);
  const baked = new THREE.BufferGeometry().copy(g);
  baked.userData = { ...g.userData };
  baked.applyMatrix4(matrix);
  for (const a of baked.morphAttributes.position || []) {
    if (baked.morphTargetsRelative) a.applyMatrix3(new THREE.Matrix3().setFromMatrix4(matrix));
    else a.applyMatrix4(matrix);
  }
  for (const a of baked.morphAttributes.normal || []) a.applyNormalMatrix(new THREE.Matrix3().getNormalMatrix(matrix));
  if (matrix.determinant() < 0) {
    // Negative determinant used to reverse culling at draw time.
    if (!baked.index) baked.setIndex(Array.from({ length:baked.attributes.position.count }, (_,i) => i));
    const idx = baked.index;
    for (let i = 0; i+2 < idx.count; i += 3) {
      const tmp = idx.getX(i+1);
      idx.setX(i+1, idx.getX(i+2));
      idx.setX(i+2, tmp);
    }
    const t = baked.attributes.tangent;
    if (t) for (let i=0; i<t.count; ++i) t.setW(i, -t.getW(i));
  }
  baked.computeBoundingBox();
  baked.computeBoundingSphere();
  if (source) {
    const local = matrix.clone();
    if (source.matrix) local.multiply(new THREE.Matrix4().fromArray(source.matrix));
    baked.userData.cadSource = { ...source, matrix:local.toArray(), stamp:cageStamp(baked) };
    delete baked.userData.bounds;
  } else {
    delete baked.userData.cadSource;
    delete baked.userData.occtBrep;
  }
  return baked;
}

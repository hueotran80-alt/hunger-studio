/**
 * @file sculpt-clay-ops.js
 * @description Pure SDF primitives, Surface-Nets clay generation & SpatialVertexGrid.
 * Zero DOM dependencies, zero js/agent/ imports.
 */
import * as THREE from 'three';
import { taubinSmoothIndexed, removeMeshIslands } from './sculpt-mesh-diagnostics.js';

function assertClayArg(condition, message) {
  if (!condition) {
    const err = new Error(message);
    err.code = 'E_INVALID_ARG';
    throw err;
  }
}

export function sminPoly(a, b, k) {
  if (k <= 1e-6) return Math.min(a, b);
  const h = Math.max(k - Math.abs(a - b), 0.0) / k;
  return Math.min(a, b) - h * h * k * 0.25;
}

export function smoothstep(edge0, edge1, x) {
  const t = Math.max(0, Math.min(1, (x - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
}

function makeInvRotationMatrix3(rotEuler) {
  if (!Array.isArray(rotEuler) || rotEuler.length < 3 || (rotEuler[0] === 0 && rotEuler[1] === 0 && rotEuler[2] === 0)) {
    return null;
  }
  const m = new THREE.Matrix4().makeRotationFromEuler(
    new THREE.Euler(Number(rotEuler[0]) || 0, Number(rotEuler[1]) || 0, Number(rotEuler[2]) || 0, 'XYZ')
  );
  // Transpose of orthonormal 3x3 = inverse rotation
  const e = m.elements;
  return [e[0], e[1], e[2], e[4], e[5], e[6], e[8], e[9], e[10]];
}

function mirrorEulerX(rot) {
  if (!Array.isArray(rot) || rot.length < 3) return [0, 0, 0];
  return [Number(rot[0]) || 0, -(Number(rot[1]) || 0), -(Number(rot[2]) || 0)];
}

function normalizeSdfPrimitives(primitives, options = {}) {
  const defaultSmoothK = Math.max(0, Math.min(0.5, Number(options.smoothK ?? 0.08)));
  const carveK = Math.max(0.002, Math.min(0.25, Number(options.carveK ?? 0.025)));
  const out = [];

  const pushSpec = (spec) => {
    out.push(spec);
    if (spec.symmetryX) {
      if (spec.type === 'sphere') {
        if (Math.abs(spec.cx) > 1e-4) {
          out.push({ ...spec, cx: -spec.cx, symmetryX: false });
        }
      } else if (spec.type === 'ellipsoid') {
        const hasRot = Array.isArray(spec.rotation) && spec.rotation.some((v) => Math.abs(v) > 1e-4);
        if (Math.abs(spec.cx) > 1e-4 || hasRot) {
          const rot = mirrorEulerX(spec.rotation);
          out.push({ ...spec, cx: -spec.cx, rotation: rot, invRot: makeInvRotationMatrix3(rot), symmetryX: false });
        }
      } else if (spec.type === 'capsule') {
        if (Math.abs(spec.ax) > 1e-4 || Math.abs(spec.bx) > 1e-4) {
          out.push({ ...spec, ax: -spec.ax, bx: -spec.bx, symmetryX: false });
        }
      } else if (spec.type === 'box') {
        const hasRot = Array.isArray(spec.rotation) && spec.rotation.some((v) => Math.abs(v) > 1e-4);
        if (Math.abs(spec.cx) > 1e-4 || hasRot) {
          const rot = mirrorEulerX(spec.rotation);
          out.push({ ...spec, cx: -spec.cx, rotation: rot, invRot: makeInvRotationMatrix3(rot), symmetryX: false });
        }
      }
    }
  };

  for (let i = 0; i < primitives.length; i++) {
    const p = primitives[i];
    if (Array.isArray(p)) {
      assertClayArg(p.length >= 4 && p.slice(0, 4).every(Number.isFinite) && p[3] > 0, `primitives[${i}] must be [x,y,z,r] with positive radius.`);
      pushSpec({
        type: 'sphere',
        cx: Number(p[0]), cy: Number(p[1]), cz: Number(p[2]), r: Number(p[3]),
        op: 'union', smoothK: defaultSmoothK, symmetryX: false
      });
      continue;
    }

    assertClayArg(p && typeof p === 'object' && !Array.isArray(p), `primitives[${i}] must be an object or [x,y,z,r].`);
    const type = String(p.type || 'sphere').trim().toLowerCase();
    const op = ['union', 'subtract', 'intersect'].includes(String(p.op || 'union').toLowerCase())
      ? String(p.op || 'union').toLowerCase()
      : 'union';
    const k = p.smoothK !== undefined ? Math.max(0, Math.min(0.5, Number(p.smoothK))) : (op === 'subtract' ? carveK : defaultSmoothK);
    const symX = Boolean(p.symmetryX);

    if (type === 'sphere') {
      const c = p.center || [p.x ?? 0, p.y ?? 0, p.z ?? 0];
      const r = Number(p.radius ?? p.r);
      assertClayArg(Array.isArray(c) && c.length >= 3 && c.slice(0, 3).every(Number.isFinite) && Number.isFinite(r) && r > 0, `primitives[${i}] sphere requires center & positive radius.`);
      pushSpec({ type: 'sphere', cx: Number(c[0]), cy: Number(c[1]), cz: Number(c[2]), r, op, smoothK: k, symmetryX: symX });
    } else if (type === 'ellipsoid') {
      const c = p.center;
      const rad = p.radii;
      assertClayArg(Array.isArray(c) && c.length >= 3 && c.slice(0, 3).every(Number.isFinite), `primitives[${i}] ellipsoid requires center.`);
      assertClayArg(Array.isArray(rad) && rad.length >= 3 && rad.slice(0, 3).every((v) => Number.isFinite(v) && v > 0), `primitives[${i}] ellipsoid requires positive radii [rx,ry,rz].`);
      const rot = Array.isArray(p.rotation) ? p.rotation.map(Number) : [0, 0, 0];
      pushSpec({
        type: 'ellipsoid',
        cx: Number(c[0]), cy: Number(c[1]), cz: Number(c[2]),
        rx: Number(rad[0]), ry: Number(rad[1]), rz: Number(rad[2]),
        rotation: rot, invRot: makeInvRotationMatrix3(rot),
        op, smoothK: k, symmetryX: symX
      });
    } else if (type === 'capsule') {
      const a = p.a;
      const b = p.b;
      const ra = Number(p.radiusA ?? p.radius ?? p.r);
      const rb = p.radiusB !== undefined ? Number(p.radiusB) : ra;
      assertClayArg(Array.isArray(a) && a.length >= 3 && a.slice(0, 3).every(Number.isFinite), `primitives[${i}] capsule requires a=[x,y,z].`);
      assertClayArg(Array.isArray(b) && b.length >= 3 && b.slice(0, 3).every(Number.isFinite), `primitives[${i}] capsule requires b=[x,y,z].`);
      assertClayArg(Number.isFinite(ra) && ra > 0 && Number.isFinite(rb) && rb > 0, `primitives[${i}] capsule requires positive radii.`);
      pushSpec({
        type: 'capsule',
        ax: Number(a[0]), ay: Number(a[1]), az: Number(a[2]),
        bx: Number(b[0]), by: Number(b[1]), bz: Number(b[2]),
        ra, rb, op, smoothK: k, symmetryX: symX
      });
    } else if (type === 'tube') {
      const pts = p.points;
      assertClayArg(Array.isArray(pts) && pts.length >= 2 && pts.length <= 256, `primitives[${i}] tube requires 2..256 [x,y,z,r] points.`);
      const tubeK = p.smoothK !== undefined ? k : Math.min(defaultSmoothK, 0.04);
      for (let j = 0; j < pts.length - 1; j++) {
        const pa = pts[j];
        const pb = pts[j + 1];
        assertClayArg(Array.isArray(pa) && pa.length >= 4 && pa.slice(0, 4).every(Number.isFinite) && pa[3] > 0, `primitives[${i}].points[${j}] invalid.`);
        assertClayArg(Array.isArray(pb) && pb.length >= 4 && pb.slice(0, 4).every(Number.isFinite) && pb[3] > 0, `primitives[${i}].points[${j + 1}] invalid.`);
        pushSpec({
          type: 'capsule',
          ax: Number(pa[0]), ay: Number(pa[1]), az: Number(pa[2]),
          bx: Number(pb[0]), by: Number(pb[1]), bz: Number(pb[2]),
          ra: Number(pa[3]), rb: Number(pb[3]),
          op, smoothK: tubeK, symmetryX: symX
        });
      }
    } else if (type === 'box') {
      const c = p.center;
      const sz = p.size;
      assertClayArg(Array.isArray(c) && c.length >= 3 && c.slice(0, 3).every(Number.isFinite), `primitives[${i}] box requires center.`);
      assertClayArg(Array.isArray(sz) && sz.length >= 3 && sz.slice(0, 3).every((v) => Number.isFinite(v) && v > 0), `primitives[${i}] box requires positive size [sx,sy,sz].`);
      const bevel = Math.max(0, Number(p.bevel ?? 0));
      const rot = Array.isArray(p.rotation) ? p.rotation.map(Number) : [0, 0, 0];
      pushSpec({
        type: 'box',
        cx: Number(c[0]), cy: Number(c[1]), cz: Number(c[2]),
        hx: Math.max(1e-4, Number(sz[0]) * 0.5 - bevel),
        hy: Math.max(1e-4, Number(sz[1]) * 0.5 - bevel),
        hz: Math.max(1e-4, Number(sz[2]) * 0.5 - bevel),
        bevel, rotation: rot, invRot: makeInvRotationMatrix3(rot),
        op, smoothK: k, symmetryX: symX
      });
    } else {
      assertClayArg(false, `Unsupported clay primitive type '${type}'. Use sphere, ellipsoid, capsule, tube, or box.`);
    }
  }

  // Optional carveEllipsoids compatibility
  const carveEllipsoids = Array.isArray(options.carveEllipsoids) ? options.carveEllipsoids : [];
  for (let ei = 0; ei < carveEllipsoids.length; ei++) {
    const e = carveEllipsoids[ei];
    if (!Array.isArray(e) || e.length < 6 || !e.slice(0, 6).every(Number.isFinite)) continue;
    const [cx, cy, cz, rx, ry, rz] = e.map(Number);
    if (rx <= 0 || ry <= 0 || rz <= 0) continue;
    out.push({ type: 'ellipsoid', cx, cy, cz, rx, ry, rz, rotation: [0, 0, 0], invRot: null, op: 'subtract', smoothK: carveK, symmetryX: false });
  }

  return out;
}

function getSpecBounds(s) {
  if (s.type === 'sphere') {
    return [s.cx - s.r, s.cy - s.r, s.cz - s.r, s.cx + s.r, s.cy + s.r, s.cz + s.r];
  }
  if (s.type === 'ellipsoid') {
    const rMax = s.invRot ? Math.max(s.rx, s.ry, s.rz) : null;
    const rx = rMax || s.rx, ry = rMax || s.ry, rz = rMax || s.rz;
    return [s.cx - rx, s.cy - ry, s.cz - rz, s.cx + rx, s.cy + ry, s.cz + rz];
  }
  if (s.type === 'capsule') {
    const rm = Math.max(s.ra, s.rb);
    return [
      Math.min(s.ax, s.bx) - rm, Math.min(s.ay, s.by) - rm, Math.min(s.az, s.bz) - rm,
      Math.max(s.ax, s.bx) + rm, Math.max(s.ay, s.by) + rm, Math.max(s.az, s.bz) + rm
    ];
  }
  // box
  const rx = s.hx + s.bevel, ry = s.hy + s.bevel, rz = s.hz + s.bevel;
  const rMax = s.invRot ? Math.hypot(rx, ry, rz) : null;
  const ex = rMax || rx, ey = rMax || ry, ez = rMax || rz;
  return [s.cx - ex, s.cy - ey, s.cz - ez, s.cx + ex, s.cy + ey, s.cz + ez];
}

function evalSpecSdf(s, x, y, z) {
  if (s.type === 'sphere') {
    const dx = x - s.cx, dy = y - s.cy, dz = z - s.cz;
    return Math.sqrt(dx * dx + dy * dy + dz * dz) - s.r;
  }
  if (s.type === 'ellipsoid') {
    let dx = x - s.cx, dy = y - s.cy, dz = z - s.cz;
    if (s.invRot) {
      const m = s.invRot;
      const lx = m[0] * dx + m[1] * dy + m[2] * dz;
      const ly = m[3] * dx + m[4] * dy + m[5] * dz;
      const lz = m[6] * dx + m[7] * dy + m[8] * dz;
      dx = lx; dy = ly; dz = lz;
    }
    const qx = dx / s.rx, qy = dy / s.ry, qz = dz / s.rz;
    const k0 = Math.sqrt(qx * qx + qy * qy + qz * qz + 1e-12);
    const k1 = Math.sqrt((qx * qx) / (s.rx * s.rx) + (qy * qy) / (s.ry * s.ry) + (qz * qz) / (s.rz * s.rz) + 1e-12);
    return k0 * (k0 - 1.0) / k1;
  }
  if (s.type === 'capsule') {
    const bax = s.bx - s.ax, bay = s.by - s.ay, baz = s.bz - s.az;
    const l2 = bax * bax + bay * bay + baz * baz;
    const rr = s.ra - s.rb;
    const a2 = l2 - rr * rr;
    if (l2 < 1e-10 || a2 <= 1e-10) {
      const mx = 0.5 * (s.ax + s.bx), my = 0.5 * (s.ay + s.by), mz = 0.5 * (s.az + s.bz);
      return Math.hypot(x - mx, y - my, z - mz) - Math.max(s.ra, s.rb);
    }
    const il2 = 1.0 / l2;
    const pax = x - s.ax, pay = y - s.ay, paz = z - s.az;
    const yDot = pax * bax + pay * bay + paz * baz;
    const zDot = yDot - l2;
    const x2x = pax * l2 - bax * yDot;
    const x2y = pay * l2 - bay * yDot;
    const x2z = paz * l2 - baz * yDot;
    const x2 = x2x * x2x + x2y * x2y + x2z * x2z;
    const y2 = yDot * yDot * l2;
    const z2 = zDot * zDot * l2;
    const signRr = rr >= 0 ? 1 : -1;
    const k = signRr * rr * rr * x2;
    if ((zDot >= 0 ? 1 : -1) * a2 * z2 > k) return Math.sqrt(x2 + z2) * il2 - s.rb;
    if ((yDot >= 0 ? 1 : -1) * a2 * y2 < k) return Math.sqrt(x2 + y2) * il2 - s.ra;
    return (Math.sqrt(x2 * a2 * il2) + yDot * rr) * il2 - s.ra;
  }
  // box
  let dx = x - s.cx, dy = y - s.cy, dz = z - s.cz;
  if (s.invRot) {
    const m = s.invRot;
    const lx = m[0] * dx + m[1] * dy + m[2] * dz;
    const ly = m[3] * dx + m[4] * dy + m[5] * dz;
    const lz = m[6] * dx + m[7] * dy + m[8] * dz;
    dx = lx; dy = ly; dz = lz;
  }
  const qx = Math.abs(dx) - s.hx;
  const qy = Math.abs(dy) - s.hy;
  const qz = Math.abs(dz) - s.hz;
  const mx = Math.max(qx, 0), my = Math.max(qy, 0), mz = Math.max(qz, 0);
  const outD = Math.sqrt(mx * mx + my * my + mz * mz);
  const inD = Math.min(Math.max(qx, qy, qz), 0);
  return outD + inD - s.bevel;
}

/**
 * Generalized organic SDF clay block-in builder using Surface-Nets + Taubin smooth + optional island removal.
 * Supports sphere, ellipsoid, capsule, tube, and box descriptors with union/subtract/intersect and symmetryX.
 */
export function buildClayGeometry(primitives, options = {}) {
  assertClayArg(Array.isArray(primitives) && primitives.length >= 1 && primitives.length <= 3000, 'primitives must be an array of 1..3000 items.');
  const specs = normalizeSdfPrimitives(primitives, options);

  let minX = Infinity, minY = Infinity, minZ = Infinity;
  let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
  let maxSmoothK = 0.02;
  for (let i = 0; i < specs.length; i++) {
    const s = specs[i];
    if (s.smoothK > maxSmoothK) maxSmoothK = s.smoothK;
    if (s.op !== 'union') continue;
    const b = getSpecBounds(s);
    if (b[0] < minX) minX = b[0]; if (b[1] < minY) minY = b[1]; if (b[2] < minZ) minZ = b[2];
    if (b[3] > maxX) maxX = b[3]; if (b[4] > maxY) maxY = b[4]; if (b[5] > maxZ) maxZ = b[5];
  }
  assertClayArg(Number.isFinite(minX), 'At least one union primitive is required to define clay volume bounds.');

  const gridRes = Math.max(16, Math.min(128, Math.round(Number(options.gridRes ?? 88))));
  const smoothIterations = Math.max(0, Math.min(12, Math.round(Number(options.smoothIterations ?? 3))));

  const spanX = Math.max(1e-3, maxX - minX);
  const spanY = Math.max(1e-3, maxY - minY);
  const spanZ = Math.max(1e-3, maxZ - minZ);
  const maxSpan = Math.max(spanX, spanY, spanZ);
  const step = maxSpan / Math.max(8, gridRes - 6);
  const pad = step * 3.0 + maxSmoothK * 0.5;

  const ox = minX - pad;
  const oy = minY - pad;
  const oz = minZ - pad;
  const nx = Math.max(8, Math.ceil((spanX + pad * 2) / step) + 1);
  const ny = Math.max(8, Math.ceil((spanY + pad * 2) / step) + 1);
  const nz = Math.max(8, Math.ceil((spanZ + pad * 2) / step) + 1);

  const phi = new Float32Array(nx * ny * nz);
  phi.fill(1e6);

  for (let si = 0; si < specs.length; si++) {
    const s = specs[si];
    const margin = s.smoothK + step * 3.5;
    let ix0 = 0, ix1 = nx - 1, iy0 = 0, iy1 = ny - 1, iz0 = 0, iz1 = nz - 1;
    if (s.op !== 'intersect') {
      const b = getSpecBounds(s);
      ix0 = Math.max(0, Math.floor((b[0] - margin - ox) / step));
      ix1 = Math.min(nx - 1, Math.ceil((b[3] + margin - ox) / step));
      iy0 = Math.max(0, Math.floor((b[1] - margin - oy) / step));
      iy1 = Math.min(ny - 1, Math.ceil((b[4] + margin - oy) / step));
      iz0 = Math.max(0, Math.floor((b[2] - margin - oz) / step));
      iz1 = Math.min(nz - 1, Math.ceil((b[5] + margin - oz) / step));
    }

    for (let iz = iz0; iz <= iz1; iz++) {
      const z = oz + iz * step;
      const zBase = iz * ny * nx;
      for (let iy = iy0; iy <= iy1; iy++) {
        const y = oy + iy * step;
        const rowBase = zBase + iy * nx;
        for (let ix = ix0; ix <= ix1; ix++) {
          const x = ox + ix * step;
          const d = evalSpecSdf(s, x, y, z);
          const idx = rowBase + ix;
          const cur = phi[idx];
          if (s.op === 'union') {
            phi[idx] = cur > 1e5 ? d : sminPoly(cur, d, s.smoothK);
          } else if (s.op === 'subtract') {
            phi[idx] = cur > 1e5 ? cur : -sminPoly(-cur, d, s.smoothK);
          } else {
            // intersect
            phi[idx] = cur > 1e5 ? cur : -sminPoly(-cur, -d, s.smoothK);
          }
        }
      }
    }
  }

  // Surface-Nets dual vertex extraction
  const cnx = nx - 1, cny = ny - 1, cnz = nz - 1;
  const cellVert = new Int32Array(cnx * cny * cnz);
  cellVert.fill(-1);

  const vertCoords = [];
  const cornerOffsets = [
    [0, 0, 0], [1, 0, 0], [0, 1, 0], [1, 1, 0],
    [0, 0, 1], [1, 0, 1], [0, 1, 1], [1, 1, 1]
  ];
  const cubeEdges = [
    [0, 1], [2, 3], [4, 5], [6, 7],
    [0, 2], [1, 3], [4, 6], [5, 7],
    [0, 4], [1, 5], [2, 6], [3, 7]
  ];
  const cornerVals = new Float32Array(8);
  const gid = (ix, iy, iz) => (iz * ny + iy) * nx + ix;
  const cid = (ix, iy, iz) => (iz * cny + iy) * cnx + ix;

  for (let iz = 0; iz < cnz; iz++) {
    for (let iy = 0; iy < cny; iy++) {
      for (let ix = 0; ix < cnx; ix++) {
        let mask = 0;
        for (let c = 0; c < 8; c++) {
          const co = cornerOffsets[c];
          const val = phi[gid(ix + co[0], iy + co[1], iz + co[2])];
          cornerVals[c] = val;
          if (val < 0) mask |= (1 << c);
        }
        if (mask === 0 || mask === 255) continue;

        let sx = 0, sy = 0, sz = 0, hits = 0;
        for (let e = 0; e < 12; e++) {
          const [a, b] = cubeEdges[e];
          const va = cornerVals[a];
          const vb = cornerVals[b];
          if ((va < 0) === (vb < 0)) continue;
          const denom = va - vb;
          const t = Math.abs(denom) > 1e-8 ? Math.max(0, Math.min(1, va / denom)) : 0.5;
          const oa = cornerOffsets[a];
          const ob = cornerOffsets[b];
          sx += oa[0] + (ob[0] - oa[0]) * t;
          sy += oa[1] + (ob[1] - oa[1]) * t;
          sz += oa[2] + (ob[2] - oa[2]) * t;
          hits++;
        }
        if (hits === 0) continue;
        const invH = 1.0 / hits;
        const vIdx = vertCoords.length / 3;
        vertCoords.push(
          ox + (ix + sx * invH) * step,
          oy + (iy + sy * invH) * step,
          oz + (iz + sz * invH) * step
        );
        cellVert[cid(ix, iy, iz)] = vIdx;
      }
    }
  }

  const indices = [];
  const pushQuad = (a, b, c, d, flip) => {
    if (a < 0 || b < 0 || c < 0 || d < 0) return;
    if (flip) {
      indices.push(a, c, b, a, d, c);
    } else {
      indices.push(a, b, c, a, c, d);
    }
  };

  for (let iz = 1; iz < nz - 1; iz++) {
    for (let iy = 1; iy < ny - 1; iy++) {
      for (let ix = 0; ix < nx - 1; ix++) {
        const v0 = phi[gid(ix, iy, iz)] < 0;
        const v1 = phi[gid(ix + 1, iy, iz)] < 0;
        if (v0 === v1) continue;
        pushQuad(
          cellVert[cid(ix, iy - 1, iz - 1)],
          cellVert[cid(ix, iy, iz - 1)],
          cellVert[cid(ix, iy, iz)],
          cellVert[cid(ix, iy - 1, iz)],
          !v0
        );
      }
    }
  }

  for (let iz = 1; iz < nz - 1; iz++) {
    for (let iy = 0; iy < ny - 1; iy++) {
      for (let ix = 1; ix < nx - 1; ix++) {
        const v0 = phi[gid(ix, iy, iz)] < 0;
        const v1 = phi[gid(ix, iy + 1, iz)] < 0;
        if (v0 === v1) continue;
        pushQuad(
          cellVert[cid(ix - 1, iy, iz - 1)],
          cellVert[cid(ix - 1, iy, iz)],
          cellVert[cid(ix, iy, iz)],
          cellVert[cid(ix, iy, iz - 1)],
          !v0
        );
      }
    }
  }

  for (let iz = 0; iz < nz - 1; iz++) {
    for (let iy = 1; iy < ny - 1; iy++) {
      for (let ix = 1; ix < nx - 1; ix++) {
        const v0 = phi[gid(ix, iy, iz)] < 0;
        const v1 = phi[gid(ix, iy, iz + 1)] < 0;
        if (v0 === v1) continue;
        pushQuad(
          cellVert[cid(ix - 1, iy - 1, iz)],
          cellVert[cid(ix, iy - 1, iz)],
          cellVert[cid(ix, iy, iz)],
          cellVert[cid(ix - 1, iy, iz)],
          !v0
        );
      }
    }
  }

  const posArray = new Float32Array(vertCoords);
  const idxArray = new Uint32Array(indices);
  if (smoothIterations > 0 && posArray.length >= 9 && idxArray.length >= 3) {
    taubinSmoothIndexed(posArray, idxArray, smoothIterations);
  }

  let geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(posArray, 3));
  geometry.setIndex(new THREE.BufferAttribute(idxArray, 1));

  if (options.removeIslands !== false && posArray.length >= 9 && idxArray.length >= 3) {
    const cleaned = removeMeshIslands(geometry, {
      keepTopN: options.keepTopN != null ? options.keepTopN : Infinity,
      minVerts: Math.round(Number(options.minIslandVerts ?? 16))
    });
    if (cleaned.geometry !== geometry) {
      geometry.dispose();
      geometry = cleaned.geometry;
    }
  }

  geometry.computeVertexNormals();
  geometry.computeBoundingBox();
  geometry.computeBoundingSphere();
  return geometry;
}

/**
 * Backward-compatible alias accepting [[x,y,z,r], ...] spheres + optional carveEllipsoids.
 */
export function buildClayGeometryFromBalls(balls, options = {}) {
  assertClayArg(Array.isArray(balls) && balls.length >= 1 && balls.length <= 2000, 'balls must be an array of 1..2000 [x,y,z,r] entries.');
  return buildClayGeometry(balls, options);
}

export class SpatialVertexGrid {
  constructor(positions, cellSize) {
    this.positions = positions;
    this.vertCount = (positions.length / 3) | 0;
    this.cellSize = Math.max(1e-4, cellSize);
    this.invCell = 1.0 / this.cellSize;
    this.buckets = new Map();
    for (let i = 0; i < this.vertCount; i++) {
      const ix = Math.floor(positions[i * 3] * this.invCell);
      const iy = Math.floor(positions[i * 3 + 1] * this.invCell);
      const iz = Math.floor(positions[i * 3 + 2] * this.invCell);
      const key = `${ix},${iy},${iz}`;
      let arr = this.buckets.get(key);
      if (!arr) {
        arr = [];
        this.buckets.set(key, arr);
      }
      arr.push(i);
    }
  }

  querySphere(cx, cy, cz, radius) {
    const r = Math.max(1e-4, radius);
    const ix0 = Math.floor((cx - r) * this.invCell);
    const ix1 = Math.floor((cx + r) * this.invCell);
    const iy0 = Math.floor((cy - r) * this.invCell);
    const iy1 = Math.floor((cy + r) * this.invCell);
    const iz0 = Math.floor((cz - r) * this.invCell);
    const iz1 = Math.floor((cz + r) * this.invCell);
    const rSq = r * r;
    const out = [];
    const pos = this.positions;
    for (let iz = iz0; iz <= iz1; iz++) {
      for (let iy = iy0; iy <= iy1; iy++) {
        for (let ix = ix0; ix <= ix1; ix++) {
          const arr = this.buckets.get(`${ix},${iy},${iz}`);
          if (!arr) continue;
          for (let k = 0; k < arr.length; k++) {
            const vi = arr[k];
            const i3 = vi * 3;
            const dx = pos[i3] - cx;
            const dy = pos[i3 + 1] - cy;
            const dz = pos[i3 + 2] - cz;
            if (dx * dx + dy * dy + dz * dz <= rSq) {
              out.push(vi);
            }
          }
        }
      }
    }
    return out;
  }
}

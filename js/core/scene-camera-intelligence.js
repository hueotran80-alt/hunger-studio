import { finishSceneWork } from './scene-work.js';
/**
 * @file scene-camera-intelligence.js
 * @description Non-mutating view-space camera frustum, clipping, and sightline occlusion analyzer.
 * Computes view-space forward depth (d = -v.z) identically for PerspectiveCamera & OrthographicCamera
 * (never relies on clip.w <= 0 because OrthographicCamera always has clip.w === 1).
 * Zero DOM dependencies, zero scene/camera mutation.
 */
import * as THREE from 'three';
import {
  assertNotAborted, extractWorldTriangles, rayHitTriangle, classifyInteriorPoint,
} from './scene-geometry-narrowphase.js';
function round(v, digits = 4) {
  const n = Number(v);
  if (!Number.isFinite(n)) return 0;
  const f = 10 ** digits;
  return Math.round(n * f) / f;
}
function computeAncestorWorldMatrix(node) {
  const chain = [];
  const seen = new Set();
  let cur = node;
  while (cur && !seen.has(cur)) {
    seen.add(cur);
    chain.push(cur);
    cur = cur.parent;
  }
  const world = new THREE.Matrix4().identity();
  const local = new THREE.Matrix4();
  const pos = new THREE.Vector3();
  const quat = new THREE.Quaternion();
  const euler = new THREE.Euler();
  const scl = new THREE.Vector3(1, 1, 1);
  for (let i = chain.length - 1; i >= 0; i -= 1) {
    const obj = chain[i];
    if (obj.matrixAutoUpdate === false && obj.matrix?.elements) {
      local.fromArray(obj.matrix.elements);
    } else {
      pos.set(obj.position?.x ?? 0, obj.position?.y ?? 0, obj.position?.z ?? 0);
      if (obj.quaternion && Number.isFinite(obj.quaternion.w)) {
        quat.set(obj.quaternion.x ?? 0, obj.quaternion.y ?? 0, obj.quaternion.z ?? 0, obj.quaternion.w);
      } else if (obj.rotation) {
        euler.set(obj.rotation.x ?? 0, obj.rotation.y ?? 0, obj.rotation.z ?? 0, obj.rotation.order || 'XYZ');
        quat.setFromEuler(euler);
      } else {
        quat.identity();
      }
      scl.set(obj.scale?.x ?? 1, obj.scale?.y ?? 1, obj.scale?.z ?? 1);
      local.compose(pos, quat, scl);
    }
    world.multiply(local);
  }
  return world;
}
function buildViewAndProjOutOfPlace(camera) {
  const camWorld = computeAncestorWorldMatrix(camera);
  const pos = new THREE.Vector3();
  const quat = new THREE.Quaternion();
  const scl = new THREE.Vector3();
  camWorld.decompose(pos, quat, scl);
  // Match Three.js r187 Camera.updateMatrixWorld: strip scale from view matrix.
  const rigidWorld = new THREE.Matrix4().compose(pos, quat, new THREE.Vector3(1, 1, 1));
  const viewMatrix = rigidWorld.clone().invert();
  let projMatrix;
  if (camera.isPerspectiveCamera) {
    const near = camera.near ?? 0.1;
    const far = camera.far ?? 1000;
    const zoom = camera.zoom || 1;
    const fov = camera.fov ?? 50;
    const aspect = camera.aspect || 1;
    let top = near * Math.tan(THREE.MathUtils.DEG2RAD * 0.5 * fov) / zoom;
    let height = 2 * top;
    let width = aspect * height;
    let left = -0.5 * width;
    if (camera.view?.enabled) {
      const v = camera.view;
      left += v.offsetX * width / v.fullWidth;
      top -= v.offsetY * height / v.fullHeight;
      width *= v.width / v.fullWidth;
      height *= v.height / v.fullHeight;
    }
    projMatrix = new THREE.Matrix4().makePerspective(left, left + width, top, top - height, near, far);
  } else if (camera.isOrthographicCamera) {
    const near = camera.near ?? 0.1;
    const far = camera.far ?? 1000;
    const zoom = camera.zoom || 1;
    const dx = ((camera.right ?? 1) - (camera.left ?? -1)) / (2 * zoom);
    const dy = ((camera.top ?? 1) - (camera.bottom ?? -1)) / (2 * zoom);
    const cx = ((camera.right ?? 1) + (camera.left ?? -1)) / 2;
    const cy = ((camera.top ?? 1) + (camera.bottom ?? -1)) / 2;
    let left = cx - dx, right = cx + dx, top = cy + dy, bottom = cy - dy;
    if (camera.view?.enabled) {
      const v = camera.view;
      const sw = (right - left) / v.fullWidth;
      const sh = (top - bottom) / v.fullHeight;
      left += sw * v.offsetX;
      right = left + sw * v.width;
      top -= sh * v.offsetY;
      bottom = top - sh * v.height;
    }
    projMatrix = new THREE.Matrix4().makeOrthographic(left, right, top, bottom, near, far);
  } else if (camera.projectionMatrix?.elements) {
    projMatrix = new THREE.Matrix4().fromArray(camera.projectionMatrix.elements);
  } else {
    projMatrix = new THREE.Matrix4().identity();
  }
  return { camWorldPos: [pos.x, pos.y, pos.z], camWorldQuat: quat, viewMatrix, projMatrix, rigidWorld };
}
function obbCorners(obb) {
  const c = obb.center;
  const ax = obb.axes, hs = obb.halfSize;
  const pts = [];
  for (const sx of [-1, 1]) {
    for (const sy of [-1, 1]) {
      for (const sz of [-1, 1]) {
        pts.push([
          c[0] + ax[0][0] * hs[0] * sx + ax[1][0] * hs[1] * sy + ax[2][0] * hs[2] * sz,
          c[1] + ax[0][1] * hs[0] * sx + ax[1][1] * hs[1] * sy + ax[2][1] * hs[2] * sz,
          c[2] + ax[0][2] * hs[0] * sx + ax[1][2] * hs[1] * sy + ax[2][2] * hs[2] * sz,
        ]);
      }
    }
  }
  return pts;
}
const OBB_FACES = Object.freeze([
  [0, 1, 3, 2], [4, 6, 7, 5], [0, 4, 5, 1],
  [2, 3, 7, 6], [0, 2, 6, 4], [1, 5, 7, 3],
]);
function clipPolyHalfspace(poly, evalFn) {
  if (poly.length === 0) return poly;
  const out = [];
  let prev = poly[poly.length - 1];
  let prevD = evalFn(prev);
  for (const cur of poly) {
    const curD = evalFn(cur);
    if (curD >= 0) {
      if (prevD < 0) {
        const t = prevD / (prevD - curD);
        out.push([
          prev[0] + (cur[0] - prev[0]) * t,
          prev[1] + (cur[1] - prev[1]) * t,
          prev[2] + (cur[2] - prev[2]) * t,
        ]);
      }
      out.push(cur);
    } else if (prevD >= 0) {
      const t = prevD / (prevD - curD);
      out.push([
        prev[0] + (cur[0] - prev[0]) * t,
        prev[1] + (cur[1] - prev[1]) * t,
        prev[2] + (cur[2] - prev[2]) * t,
      ]);
    }
    prev = cur;
    prevD = curD;
  }
  return out;
}
function projectToNdc(pt, pe) {
  const cx = pe[0] * pt[0] + pe[4] * pt[1] + pe[8] * pt[2] + pe[12];
  const cy = pe[1] * pt[0] + pe[5] * pt[1] + pe[9] * pt[2] + pe[13];
  const cz = pe[2] * pt[0] + pe[6] * pt[1] + pe[10] * pt[2] + pe[14];
  const cw = pe[3] * pt[0] + pe[7] * pt[1] + pe[11] * pt[2] + pe[15];
  const inv = Math.abs(cw) > 1e-12 ? 1 / cw : 1;
  return [cx * inv, cy * inv, cz * inv];
}
function clipNdcXY(poly) {
  let out = poly;
  out = clipPolyHalfspace(out, (p) => p[0] + 1);
  out = clipPolyHalfspace(out, (p) => 1 - p[0]);
  out = clipPolyHalfspace(out, (p) => p[1] + 1);
  out = clipPolyHalfspace(out, (p) => 1 - p[1]);
  return out;
}
function pointInsideOBB(pt, obb, eps = 0.001) {
  const dx = pt[0] - obb.center[0];
  const dy = pt[1] - obb.center[1];
  const dz = pt[2] - obb.center[2];
  for (let i = 0; i < 3; i += 1) {
    const a = obb.axes[i];
    const proj = Math.abs(dx * a[0] + dy * a[1] + dz * a[2]);
    if (proj > obb.halfSize[i] + eps) return false;
  }
  return true;
}
function isOpaqueMaterial(obj) {
  const mats = Array.isArray(obj?.material) ? obj.material : (obj?.material ? [obj.material] : []);
  if (mats.length === 0) return true;
  return mats.every((m) => !m.transparent && (m.opacity === undefined || m.opacity >= 0.95));
}
function normalizeViewport(viewport) {
  if (!viewport || !Number.isFinite(viewport.width) || !Number.isFinite(viewport.height)) return null;
  if (viewport.width <= 0 || viewport.height <= 0) return null;
  return { width: Math.round(viewport.width), height: Math.round(viewport.height) };
}
/**
 * Analyzes object framing, clipping planes, and narrowphase sightline occlusion.
 */
export function analyzeCameraFraming(snapshot, camera, options = {}) {
  return finishSceneWork(analyzeCameraFramingSteps(snapshot, camera, options));
}
export function* analyzeCameraFramingSteps(snapshot, camera, options = {}) {
  const startMs = performance.now();
  const signal = options.signal || null;
  const maxObjects = Number.isInteger(options.maxObjects) ? Math.max(1, options.maxObjects) : 100;
  const maxTriangleEvaluations = Number.isInteger(options.maxTriangleEvaluations) ? Math.max(0, options.maxTriangleEvaluations) : 120_000;
  const onlyVisible = options.onlyVisible !== false;
  const viewport = normalizeViewport(options.viewport);
  const truncationReasons = new Set(snapshot?.workStats?.truncationReasons || []);
  if (!camera) {
    return {
      camera: null,
      summary: { total: 0, framed: 0, clipped: 0, outOfFrustum: 0, behindCamera: 0, beforeNearPlane: 0, occluded: 0, subPixel: 0 },
      objects: [],
      occlusions: [],
      issues: [{ code: 'NO_CAMERA', message: 'No camera available for framing analysis.' }],
      incomplete: true,
      truncated: false,
      truncationReasons: ['NO_CAMERA'],
      workStats: { analyzedObjects: 0, triangleEvaluations: 0, elapsedMs: round(performance.now() - startMs, 2) },
    };
  }
  const near = Number.isFinite(camera.near) ? camera.near : 0.1;
  const far = Number.isFinite(camera.far) ? camera.far : 1000;
  const { camWorldPos, viewMatrix, projMatrix, rigidWorld } = buildViewAndProjOutOfPlace(camera);
  const ve = viewMatrix.elements;
  const pe = projMatrix.elements;
  const rw = rigidWorld.elements;
  // Forward ray direction for OrthographicCamera (-Z in camera world space).
  const orthoDir = [-rw[8], -rw[9], -rw[10]];
  const odLen = Math.hypot(orthoDir[0], orthoDir[1], orthoDir[2]) || 1;
  orthoDir[0] /= odLen; orthoDir[1] /= odLen; orthoDir[2] /= odLen;
  const targetFilter = Array.isArray(options.targetIds) && options.targetIds.length > 0
    ? new Set(options.targetIds)
    : null;
  const allMeshes = (snapshot?.meshes || []).filter((e) => e.obb && (!onlyVisible || e.effectiveVisible));
  const targetMeshes = targetFilter
    ? allMeshes.filter((e) => targetFilter.has(e.agentId))
    : allMeshes;
  const capped = targetMeshes.slice(0, maxObjects);
  if (targetMeshes.length > maxObjects) truncationReasons.add('MAX_FRAMING_OBJECTS');
  const budget = { triangleEvaluations: 0, maxTriangleEvaluations };
  const requested = new Set(capped);
  const others = allMeshes.filter(e => !requested.has(e) && isOpaqueMaterial(e.rawObject));
  const projection = capped.concat(others.slice(0, 1500));
  if (others.length > 1500) truncationReasons.add('MAX_OCCLUDERS');
  const evaluated = [];
  for (let idx = 0; idx < projection.length; idx += 1) {
    if ((idx & 31) === 0) yield;
    if ((idx & 63) === 0 && signal) assertNotAborted(signal);
    const e = projection[idx];
    const worldPts = obbCorners(e.obb);
    const viewPts = worldPts.map(([x, y, z]) => [
      ve[0] * x + ve[4] * y + ve[8] * z + ve[12],
      ve[1] * x + ve[5] * y + ve[9] * z + ve[13],
      ve[2] * x + ve[6] * y + ve[10] * z + ve[14],
    ]);
    // Forward depth along camera -Z axis (positive in front of eye for both Perspective and Orthographic).
    let minDepth = Infinity, maxDepth = -Infinity;
    for (const vp of viewPts) {
      const d = -vp[2];
      if (d < minDepth) minDepth = d;
      if (d > maxDepth) maxDepth = d;
    }
    const insideOBB = pointInsideOBB(camWorldPos, e.obb);
    let cameraInsideBounds = insideOBB;
    if (insideOBB && !e.rawObject?.isInstancedMesh) {
      const tris = extractWorldTriangles(e, null, budget, signal);
      if (tris.truncated) truncationReasons.add(tris.reason || 'MAX_TRIANGLE_EVALUATIONS');
      if (tris.hasGeometry && !tris.truncated && tris.count > 0) {
        const cls = classifyInteriorPoint(camWorldPos, tris.tris, tris.count);
        if (cls === 'cavity') cameraInsideBounds = true;
      }
    }
    let crossesNear = minDepth < near && maxDepth >= near;
    let crossesFar = minDepth <= far && maxDepth > far;
    let crossesEdges = false;
    let ndcMinX = Infinity, ndcMaxX = -Infinity, ndcMinY = Infinity, ndcMaxY = -Infinity;
    let hasVisibleFace = false;
    for (const face of OBB_FACES) {
      let vPoly = face.map((i) => viewPts[i]);
      vPoly = clipPolyHalfspace(vPoly, (p) => (-p[2]) - near);
      vPoly = clipPolyHalfspace(vPoly, (p) => far - (-p[2]));
      if (vPoly.length < 3) continue;
      const ndcPre = vPoly.map((p) => projectToNdc(p, pe));
      for (const np of ndcPre) {
        if (Math.abs(np[0]) > 1 + 1e-6 || Math.abs(np[1]) > 1 + 1e-6) crossesEdges = true;
      }
      const ndcClipped = clipNdcXY(ndcPre);
      if (ndcClipped.length < 3) continue;
      hasVisibleFace = true;
      for (const np of ndcClipped) {
        if (np[0] < ndcMinX) ndcMinX = np[0];
        if (np[0] > ndcMaxX) ndcMaxX = np[0];
        if (np[1] < ndcMinY) ndcMinY = np[1];
        if (np[1] > ndcMaxY) ndcMaxY = np[1];
      }
    }
    let status = 'framed';
    let screenAreaRatio = 0;
    let projectedPixelArea = null;
    if (cameraInsideBounds) {
      status = 'camera_inside';
      screenAreaRatio = hasVisibleFace ? 1 : 0;
    } else if (maxDepth <= 0) {
      status = 'behind_camera';
    } else if (maxDepth < near) {
      status = 'before_near_plane';
    } else if (minDepth > far) {
      status = 'beyond_far_plane';
    } else if (!hasVisibleFace) {
      status = 'out_of_frustum';
    } else {
      const wNdc = Math.max(0, ndcMaxX - ndcMinX);
      const hNdc = Math.max(0, ndcMaxY - ndcMinY);
      screenAreaRatio = Math.min(1, (wNdc * 0.5) * (hNdc * 0.5));
      if (viewport) {
        projectedPixelArea = round((wNdc * 0.5 * viewport.width) * (hNdc * 0.5 * viewport.height), 2);
      }
      if (crossesNear) status = 'near_clipped';
      else if (crossesFar) status = 'far_clipped';
      else if (crossesEdges) status = 'edge_clipped';
      else if (viewport && projectedPixelArea < 1.0) status = 'sub_pixel';
      else status = 'framed';
    }
    evaluated.push({
      entry: e,
      status,
      minDepth: round(minDepth, 4),
      maxDepth: round(maxDepth, 4),
      crossesNear,
      crossesFar,
      crossesEdges,
      cameraInsideBounds,
      ndcBounds: hasVisibleFace ? { minX: round(ndcMinX), maxX: round(ndcMaxX), minY: round(ndcMinY), maxY: round(ndcMaxY) } : null,
      screenAreaRatio: round(screenAreaRatio, 5),
      projectedPixelArea,
      viewportKnown: Boolean(viewport),
      opaque: isOpaqueMaterial(e.rawObject),
    });
  }
  // Narrowphase sightline occlusion check for visible targets.
  const occlusions = [];
  const blockers = evaluated.filter((x) => x.opaque && x.ndcBounds && !x.cameraInsideBounds);
  evaluated.length = capped.length;
  for (const target of evaluated) {
    if (!target.ndcBounds || target.cameraInsideBounds || target.status === 'behind_camera' || target.status === 'before_near_plane' || target.status === 'beyond_far_plane' || target.status === 'out_of_frustum') {
      target.occluded = false;
      target.occludedBy = null;
      continue;
    }
    const tb = target.ndcBounds;
    const tCenter = target.entry.obb.center;
    const samplePts = [tCenter];
    const ax = target.entry.obb.axes, hs = target.entry.obb.halfSize;
    for (let i = 0; i < 3; i += 1) {
      samplePts.push([tCenter[0] + ax[i][0] * hs[i] * 0.5, tCenter[1] + ax[i][1] * hs[i] * 0.5, tCenter[2] + ax[i][2] * hs[i] * 0.5]);
      samplePts.push([tCenter[0] - ax[i][0] * hs[i] * 0.5, tCenter[1] - ax[i][1] * hs[i] * 0.5, tCenter[2] - ax[i][2] * hs[i] * 0.5]);
    }
    let bestBlocker = null;
    yield;
    for (const b of blockers) {
      if (budget.triangleEvaluations >= maxTriangleEvaluations) {
        truncationReasons.add('MAX_TRIANGLE_EVALUATIONS');
        break;
      }
      if (b === target) continue;
      if (b.minDepth >= target.maxDepth) continue;
      const bb = b.ndcBounds;
      if (bb.maxX < tb.minX || bb.minX > tb.maxX || bb.maxY < tb.minY || bb.minY > tb.maxY) continue;
      const bTris = extractWorldTriangles(b.entry, null, budget, signal);
      if (bTris.truncated) { truncationReasons.add(bTris.reason || 'MAX_TRIANGLE_EVALUATIONS'); continue; }
      if (!bTris.hasGeometry || bTris.count === 0) continue;
      let blockedCount = 0;
      for (const sp of samplePts) {
        let ox, oy, oz, dx, dy, dz, maxT;
        if (camera.isOrthographicCamera) {
          dx = orthoDir[0]; dy = orthoDir[1]; dz = orthoDir[2];
          // Shift ray origin behind front of blocker to ensure positive ray parameter.
          const shift = Math.max(target.maxDepth, 10) + 1;
          ox = sp[0] - dx * shift; oy = sp[1] - dy * shift; oz = sp[2] - dz * shift;
          maxT = shift - 1e-4;
        } else {
          ox = camWorldPos[0]; oy = camWorldPos[1]; oz = camWorldPos[2];
          const vx = sp[0] - ox, vy = sp[1] - oy, vz = sp[2] - oz;
          const dist = Math.hypot(vx, vy, vz);
          if (dist < 1e-5) continue;
          dx = vx / dist; dy = vy / dist; dz = vz / dist;
          maxT = dist - 1e-4;
        }
        let hitBefore = false;
        for (let ti = 0; ti < bTris.count; ti += 1) {
          const h = rayHitTriangle(ox, oy, oz, dx, dy, dz, bTris.tris, ti * 9);
          if (h && h.t > 1e-4 && h.t < maxT) { hitBefore = true; break; }
        }
        if (hitBefore) blockedCount += 1;
      }
      if (blockedCount > 0) {
        const ratio = blockedCount / samplePts.length;
        if (!bestBlocker || ratio > bestBlocker.ratio) {
          bestBlocker = { blocker: b.entry, ratio, occluded: blockedCount === samplePts.length };
        }
      }
    }
    if (bestBlocker) {
      target.occluded = bestBlocker.occluded;
      target.partiallyOccluded = !bestBlocker.occluded;
      target.occlusionRatio = round(bestBlocker.ratio, 3);
      target.occludedBy = { name: bestBlocker.blocker.label, agentId: bestBlocker.blocker.agentId };
      occlusions.push({
        target: { name: target.entry.label, agentId: target.entry.agentId },
        occludedBy: target.occludedBy,
        occluded: bestBlocker.occluded,
        occlusionRatio: target.occlusionRatio,
        confidence: 'approx',
        evidence: 'sampled_sightlines',
      });
    } else {
      target.occluded = false;
      target.occludedBy = null;
    }
  }
  const summary = { total: evaluated.length, framed: 0, clipped: 0, outOfFrustum: 0, behindCamera: 0, beforeNearPlane: 0, beyondFarPlane: 0, cameraInside: 0, occluded: 0, subPixel: 0 };
  const issues = [];
  const objects = evaluated.map((x) => {
    if (x.status === 'framed') summary.framed += 1;
    else if (x.status === 'behind_camera') summary.behindCamera += 1;
    else if (x.status === 'before_near_plane') summary.beforeNearPlane += 1;
    else if (x.status === 'beyond_far_plane') summary.beyondFarPlane += 1;
    else if (x.status === 'out_of_frustum') summary.outOfFrustum += 1;
    else if (x.status === 'camera_inside') summary.cameraInside += 1;
    else if (x.status === 'sub_pixel') summary.subPixel += 1;
    else summary.clipped += 1;
    if (x.occluded) summary.occluded += 1;
    if (['near_clipped', 'far_clipped', 'edge_clipped', 'before_near_plane', 'camera_inside'].includes(x.status)) {
      issues.push({ code: x.status.toUpperCase(), name: x.entry.label, agentId: x.entry.agentId });
    }
    return {
      name: x.entry.label,
      agentId: x.entry.agentId,
      idStatus: x.entry.idStatus,
      status: x.status,
      minDepth: x.minDepth,
      maxDepth: x.maxDepth,
      crossesNear: x.crossesNear,
      crossesFar: x.crossesFar,
      crossesEdges: x.crossesEdges,
      cameraInsideBounds: x.cameraInsideBounds,
      ndcBounds: x.ndcBounds,
      screenAreaRatio: x.screenAreaRatio,
      projectedPixelArea: x.projectedPixelArea,
      viewportKnown: x.viewportKnown,
      occluded: !x.occluded && [...truncationReasons].some(r => r !== 'MAX_FRAMING_OBJECTS') ? null : Boolean(x.occluded),
      occludedBy: x.occludedBy || null,
    };
  });
  const reasonList = [...truncationReasons];
  return {
    camera: {
      name: camera.name || '',
      type: camera.isOrthographicCamera ? 'OrthographicCamera' : (camera.isPerspectiveCamera ? 'PerspectiveCamera' : String(camera.type || 'Camera')),
      near,
      far,
      worldPosition: [round(camWorldPos[0]), round(camWorldPos[1]), round(camWorldPos[2])],
      viewport,
      viewportKnown: Boolean(viewport),
    },
    summary,
    objects,
    occlusions,
    issues,
    incomplete: reasonList.length > 0,
    truncated: reasonList.length > 0,
    truncationReasons: reasonList,
    workStats: {
      analyzedObjects: evaluated.length,
      triangleEvaluations: budget.triangleEvaluations,
      elapsedMs: round(performance.now() - startMs, 2),
      incomplete: reasonList.length > 0,
      truncationReasons: reasonList,
    },
  };
}

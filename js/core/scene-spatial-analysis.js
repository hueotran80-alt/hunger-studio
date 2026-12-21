import { finishSceneWork } from './scene-work.js';
/**
 * @file scene-spatial-analysis.js
 * @description Spatial graph analysis for Track 4.7 Scene Intelligence:
 * dynamic max-variance axis Sweep-and-Prune broadphase (with strict comparison caps & abort checks),
 * narrowphase triangle support verification + transitive BFS ground-support DAG,
 * solid-vs-cavity interpenetration, decoupled coplanar Z-fight detection,
 * scale anomalies, directional neighbors, and X/Z symmetry detection.
 * Zero DOM dependencies, zero scene mutation.
 */
import {
  assertNotAborted, aabbsOverlap, aabbIntersectionBox, aabbVolume,
  testOBBOverlap, extractWorldTriangles, verticalTriangleHitY,
  trianglesPierceEachOther, classifyInteriorPoint, detectCoplanarOverlap,
} from './scene-geometry-narrowphase.js';
function round(v, digits = 4) {
  const n = Number(v);
  if (!Number.isFinite(n)) return 0;
  const f = 10 ** digits;
  return Math.round(n * f) / f;
}
function chooseSweepAxis(items) {
  const n = items.length;
  if (n <= 1) return 0;
  let sx = 0, sy = 0, sz = 0;
  for (const e of items) {
    const b = e.aabb;
    sx += (b.minX + b.maxX) * 0.5;
    sy += (b.minY + b.maxY) * 0.5;
    sz += (b.minZ + b.maxZ) * 0.5;
  }
  const mx = sx / n, my = sy / n, mz = sz / n;
  let vx = 0, vy = 0, vz = 0;
  for (const e of items) {
    const b = e.aabb;
    const dx = (b.minX + b.maxX) * 0.5 - mx;
    const dy = (b.minY + b.maxY) * 0.5 - my;
    const dz = (b.minZ + b.maxZ) * 0.5 - mz;
    vx += dx * dx; vy += dy * dy; vz += dz * dz;
  }
  if (vy >= vx && vy >= vz) return 1;
  if (vz >= vx && vz >= vy) return 2;
  return 0;
}
function axisMin(b, axis) { return axis === 0 ? b.minX : (axis === 1 ? b.minY : b.minZ); }
function axisMax(b, axis) { return axis === 0 ? b.maxX : (axis === 1 ? b.maxY : b.maxZ); }
function getExtremeYSamples(entry, isMax, contactTol, maxSamples = 24) {
  const obj = entry.rawObject;
  const pos = obj?.geometry?.attributes?.position;
  const m = entry.worldMatrix;
  const b = entry.aabb;
  const threshold = isMax ? b.maxY - Math.max(contactTol, 0.002) : b.minY + Math.max(contactTol, 0.002);
  const samples = [];
  if (pos && pos.count > 0 && (pos.array || typeof pos.getX === 'function')) {
    const stride = Math.max(1, Math.floor(pos.count / 128));
    for (let i = 0; i < pos.count && samples.length < maxSamples; i += stride) {
      let x, y, z;
      if (typeof pos.getX === 'function') { x = pos.getX(i); y = pos.getY(i); z = pos.getZ(i); }
      else { const s = pos.itemSize || 3; x = pos.array[i * s]; y = pos.array[i * s + 1]; z = pos.array[i * s + 2]; }
      const wy = m[1] * x + m[5] * y + m[9] * z + m[13];
      if (isMax ? wy >= threshold : wy <= threshold) {
        const wx = m[0] * x + m[4] * y + m[8] * z + m[12];
        const wz = m[2] * x + m[6] * y + m[10] * z + m[14];
        samples.push([wx, wy, wz]);
      }
    }
  }
  if (samples.length === 0) {
    samples.push([(b.minX + b.maxX) * 0.5, isMax ? b.maxY : b.minY, (b.minZ + b.maxZ) * 0.5]);
  }
  return samples;
}
function testVerticalSupportOnMesh(upper, lower, contactTol, budget, signal) {
  const clipBox = aabbIntersectionBox(upper.aabb, lower.aabb, contactTol);
  if (!clipBox) return { supported: false, confidence: 'exact', evidence: 'aabb_broadphase' };
  const lowerTris = extractWorldTriangles(lower, clipBox, budget, signal);
  if (!lowerTris.hasGeometry) return { supported: false, confidence: 'insufficient_data', evidence: 'missing_geometry' };
  if (lowerTris.truncated) return { supported: false, confidence: 'approx', evidence: 'aabb_broadphase', truncated: true, reason: lowerTris.reason };
  const checkPts = (pts, tris, count, isLower) => {
    let best = Infinity;
    for (const [px, py, pz] of pts) {
      for (let i = 0; i < count; i += 1) {
        const hitY = verticalTriangleHitY(px, pz, tris, i * 9);
        if (hitY === null) continue;
        const gap = Math.abs(isLower ? py - hitY : hitY - py);
        if (gap < best) best = gap;
        if (gap <= contactTol) return { hit: true, best };
      }
    }
    return { hit: false, best };
  };
  const r1 = checkPts(getExtremeYSamples(upper, false, contactTol), lowerTris.tris, lowerTris.count, true);
  let hit = r1.hit, bestGap = r1.best;
  if (!hit) {
    const upperTris = extractWorldTriangles(upper, clipBox, budget, signal);
    if (upperTris.truncated) return { supported: false, confidence: 'approx', evidence: 'aabb_broadphase', truncated: true, reason: upperTris.reason };
    if (upperTris.hasGeometry && upperTris.count > 0) {
      const r2 = checkPts(getExtremeYSamples(lower, true, contactTol), upperTris.tris, upperTris.count, false);
      hit = r2.hit;
      if (r2.best < bestGap) bestGap = r2.best;
    }
  }
  return {
    supported: hit,
    gapMeters: Number.isFinite(bestGap) ? round(bestGap, 5) : null,
    confidence: upper.boundsConfidence === 'exact' && lower.boundsConfidence === 'exact' ? 'exact' : 'approx',
    evidence: 'triangle_narrowphase',
  };
}
function detectGroundPlane(entries, groundY, contactTol) {
  let best = null;
  let bestArea = 0;
  for (const e of entries) {
    const b = e.aabb;
    const sx = b.maxX - b.minX;
    const sy = b.maxY - b.minY;
    const sz = b.maxZ - b.minZ;
    if (sx < 4 || sz < 4 || sy > 0.25 * Math.min(sx, sz)) continue;
    const maxNear = Math.abs(b.maxY - groundY) <= Math.max(0.1, contactTol * 2);
    const centerNear = Math.abs((b.minY + b.maxY) * 0.5 - groundY) <= Math.max(0.1, contactTol * 2);
    if (!maxNear && !centerNear) continue;
    const area = sx * sz;
    if (area > bestArea) { bestArea = area; best = e; }
  }
  return best;
}
function computeDirectionLabel(fromBox, toBox) {
  const dx = (toBox.minX + toBox.maxX - fromBox.minX - fromBox.maxX) * 0.5;
  const dy = (toBox.minY + toBox.maxY - fromBox.minY - fromBox.maxY) * 0.5;
  const dz = (toBox.minZ + toBox.maxZ - fromBox.minZ - fromBox.maxZ) * 0.5;
  const ax = Math.abs(dx), ay = Math.abs(dy), az = Math.abs(dz);
  if (ay >= ax && ay >= az) return dy >= 0 ? 'above' : 'below';
  if (ax >= ay && ax >= az) return dx >= 0 ? 'right' : 'left';
  return dz >= 0 ? 'front' : 'back';
}
function detectSymmetryPairs(entries, maxPairs, tol = 0.03) {
  const buckets = new Map();
  for (const e of entries) {
    const b = e.aabb;
    const qx = Math.round((b.maxX - b.minX) / 0.05);
    const qy = Math.round((b.maxY - b.minY) / 0.05);
    const qz = Math.round((b.maxZ - b.minZ) / 0.05);
    const key = `${qx}:${qy}:${qz}`;
    if (!buckets.has(key)) buckets.set(key, []);
    buckets.get(key).push(e);
  }
  const pairs = [];
  for (const group of buckets.values()) {
    if (group.length < 2 || group.length > 64) continue;
    for (let i = 0; i < group.length && pairs.length < maxPairs; i += 1) {
      const a = group[i];
      const ca = [(a.aabb.minX + a.aabb.maxX) * 0.5, (a.aabb.minY + a.aabb.maxY) * 0.5, (a.aabb.minZ + a.aabb.maxZ) * 0.5];
      for (let j = i + 1; j < group.length && pairs.length < maxPairs; j += 1) {
        const b = group[j];
        const cb = [(b.aabb.minX + b.aabb.maxX) * 0.5, (b.aabb.minY + b.aabb.maxY) * 0.5, (b.aabb.minZ + b.aabb.maxZ) * 0.5];
        if (Math.abs(ca[1] - cb[1]) > tol) continue;
        if (Math.abs(ca[0] + cb[0]) <= tol && Math.abs(ca[2] - cb[2]) <= tol && Math.abs(ca[0] - cb[0]) > tol * 2) {
          pairs.push({ axis: 'X', a: a.label, aId: a.agentId, b: b.label, bId: b.agentId });
        } else if (Math.abs(ca[2] + cb[2]) <= tol && Math.abs(ca[0] - cb[0]) <= tol && Math.abs(ca[2] - cb[2]) > tol * 2) {
          pairs.push({ axis: 'Z', a: a.label, aId: a.agentId, b: b.label, bId: b.agentId });
        }
      }
    }
  }
  return pairs;
}
function refOf(e) {
  return { name: e.label, agentId: e.agentId, idStatus: e.idStatus };
}
function boxContains(outer, inner, eps = 0.005) {
  return (
    inner.minX >= outer.minX - eps && inner.maxX <= outer.maxX + eps &&
    inner.minY >= outer.minY - eps && inner.maxY <= outer.maxY + eps &&
    inner.minZ >= outer.minZ - eps && inner.maxZ <= outer.maxZ + eps
  );
}
/**
 * Analyzes spatial relations, ground/support DAG, interpenetration vs cavity,
 * decoupled coplanar z-fighting, scale anomalies, neighbors, and symmetry.
 */
export function analyzeSceneSpatialGraph(snapshot, options = {}) {
  return finishSceneWork(analyzeSceneSpatialGraphSteps(snapshot, options));
}
export function* analyzeSceneSpatialGraphSteps(snapshot, options = {}) {
  const startMs = performance.now();
  const signal = options.signal || null;
  const groundY = Number.isFinite(options.groundY) ? options.groundY : 0;
  const contactTol = Number.isFinite(options.contactTolerance) ? Math.max(0.0005, options.contactTolerance) : 0.02;
  const coplanarTol = Number.isFinite(options.coplanarTolerance) ? Math.max(0.0002, options.coplanarTolerance) : 0.004;
  const penetrationTol = Number.isFinite(options.penetrationTolerance) ? Math.max(0.0005, options.penetrationTolerance) : 0.005;
  const minCoplanarArea = Number.isFinite(options.minCoplanarArea) ? Math.max(0.001, options.minCoplanarArea) : 0.02;
  const sinkTol = Number.isFinite(options.sinkTolerance) ? Math.max(0.005, options.sinkTolerance) : 0.05;
  const maxNodes = Number.isInteger(options.maxNodes) ? Math.max(1, options.maxNodes) : 1500;
  const maxBroadphaseComparisons = Number.isInteger(options.maxBroadphaseComparisons) ? Math.max(1, options.maxBroadphaseComparisons) : 150_000;
  const maxNarrowphasePairs = Number.isInteger(options.maxNarrowphasePairs) ? Math.max(1, options.maxNarrowphasePairs) : 512;
  const maxTriangleEvaluations = Number.isInteger(options.maxTriangleEvaluations) ? Math.max(1, options.maxTriangleEvaluations) : 250_000;
  const maxPairs = Number.isInteger(options.maxPairs) ? Math.max(1, options.maxPairs) : 50;
  const onlyVisible = options.onlyVisible !== false;
  const includeNeighbors = options.includeNeighbors !== false;
  const includeSymmetry = options.includeSymmetry !== false;
  const targetId = typeof options.targetId === 'string' && options.targetId.trim() ? options.targetId.trim() : null;
  const truncationReasons = new Set(snapshot?.workStats?.truncationReasons || []);
  const allPhysical = (snapshot?.meshes || []).filter((e) => e.aabb && (!onlyVisible || e.effectiveVisible));
  let candidates = allPhysical;
  if (candidates.length > maxNodes) {
    truncationReasons.add('MAX_SPATIAL_NODES');
    candidates = candidates.slice(0, maxNodes);
  }
  const missingGeoNodes = (snapshot?.meshes || []).filter((e) => !e.aabb && (!onlyVisible || e.effectiveVisible));
  const groundObj = detectGroundPlane(candidates, groundY, contactTol);
  const queryMargin = Math.max(contactTol, coplanarTol);
  const sweepAxis = chooseSweepAxis(candidates);
  const sorted = [...candidates].sort((a, b) => axisMin(a.aabb, sweepAxis) - axisMin(b.aabb, sweepAxis));
  const budget = { triangleEvaluations: 0, maxTriangleEvaluations, trianglePairChecks: 0, maxTrianglePairs: options.maxTrianglePairs ?? 250000 };
  let broadphaseComparisons = 0;
  let narrowphasePairs = 0;
  const supportEdges = new Map(sorted.map((e) => [e, []]));
  const supportedBy = new Map();
  const uncertainSupport = new Set();
  const relations = [];
  const scaleAnomalies = [];
  for (const e of sorted) {
    const b = e.aabb;
    const sx = b.maxX - b.minX, sy = b.maxY - b.minY, sz = b.maxZ - b.minZ;
    const maxDim = Math.max(sx, sy, sz);
    const minDim = Math.min(sx, sy, sz);
    const isHorizon = e.rawObject?.castShadow === false && maxDim > 50;
    const sc = e.rawObject?.scale;
    const scaleRatio = sc ? Math.max(Math.abs(sc.x || 1), Math.abs(sc.y || 1), Math.abs(sc.z || 1)) / Math.max(1e-6, Math.min(Math.abs(sc.x || 1), Math.abs(sc.y || 1), Math.abs(sc.z || 1))) : 1;
    const distOrigin = Math.hypot((b.minX + b.maxX) * 0.5, (b.minY + b.maxY) * 0.5, (b.minZ + b.maxZ) * 0.5);
    if (!isHorizon && maxDim > 500) scaleAnomalies.push({ ...refOf(e), code: 'SCALE_TOO_LARGE', maxDim: round(maxDim, 2) });
    else if (maxDim > 0 && maxDim < 0.005) scaleAnomalies.push({ ...refOf(e), code: 'SCALE_TOO_SMALL', maxDim: round(maxDim, 5) });
    if (scaleRatio > 100 && minDim > 0) scaleAnomalies.push({ ...refOf(e), code: 'EXTREME_NON_UNIFORM_SCALE', ratio: round(scaleRatio, 1) });
    if (distOrigin > 2000) scaleAnomalies.push({ ...refOf(e), code: 'FAR_FROM_ORIGIN', distance: round(distOrigin, 1) });
  }
  // Sweep-and-Prune broadphase along max-variance axis.
  let cappedBroadphase = false;
  for (let i = 0; i < sorted.length && !cappedBroadphase; i += 1) {
    const a = sorted[i];
    const maxA = axisMax(a.aabb, sweepAxis) + queryMargin;
    for (let j = i + 1; j < sorted.length; j += 1) {
      if ((broadphaseComparisons & 63) === 0) yield;
      if ((broadphaseComparisons & 1023) === 0 && signal) assertNotAborted(signal);
      if (broadphaseComparisons >= maxBroadphaseComparisons) {
        truncationReasons.add('MAX_BROADPHASE_COMPARISONS');
        cappedBroadphase = true;
        break;
      }
      broadphaseComparisons += 1;
      const b = sorted[j];
      if (axisMin(b.aabb, sweepAxis) - queryMargin > maxA) break;
      if (!aabbsOverlap(a.aabb, b.aabb, queryMargin)) continue;
      if (narrowphasePairs >= maxNarrowphasePairs) {
        truncationReasons.add('MAX_NARROWPHASE_PAIRS');
        cappedBroadphase = true;
        break;
      }
      yield;
      narrowphasePairs += 1;
      // 1) Support candidate (vertical contact check independent of volumetric overlap).
      if (a.aabb.minY >= b.aabb.minY - contactTol && a.aabb.minY <= b.aabb.maxY + contactTol && a !== groundObj) {
        const sup = testVerticalSupportOnMesh(a, b, contactTol, budget, signal);
        if (sup.truncated) truncationReasons.add(sup.reason || 'MAX_TRIANGLE_EVALUATIONS');
        if (sup.confidence === 'insufficient_data' || sup.truncated) uncertainSupport.add(a);
        if (sup.supported && !supportedBy.has(a)) {
          supportEdges.get(b).push(a);
          supportedBy.set(a, { by: refOf(b), gapMeters: sup.gapMeters, confidence: sup.confidence, evidence: sup.evidence });
        }
      }
      if (b.aabb.minY >= a.aabb.minY - contactTol && b.aabb.minY <= a.aabb.maxY + contactTol && b !== groundObj) {
        const sup = testVerticalSupportOnMesh(b, a, contactTol, budget, signal);
        if (sup.truncated) truncationReasons.add(sup.reason || 'MAX_TRIANGLE_EVALUATIONS');
        if (sup.confidence === 'insufficient_data' || sup.truncated) uncertainSupport.add(b);
        if (sup.supported && !supportedBy.has(b)) {
          supportEdges.get(a).push(b);
          supportedBy.set(b, { by: refOf(a), gapMeters: sup.gapMeters, confidence: sup.confidence, evidence: sup.evidence });
        }
      }
      // 2) Decoupled coplanar / Z-fighting check (runs even when 3D AABBs have 0 volume overlap).
      const expBox = aabbIntersectionBox(a.aabb, b.aabb, coplanarTol);
      if (expBox) {
        const triA = extractWorldTriangles(a, expBox, budget, signal);
        const triB = extractWorldTriangles(b, expBox, budget, signal);
        if (triA.truncated) truncationReasons.add(triA.reason || 'MAX_TRIANGLE_EVALUATIONS');
        if (triB.truncated) truncationReasons.add(triB.reason || 'MAX_TRIANGLE_EVALUATIONS');
        if (triA.hasGeometry && triB.hasGeometry && !triA.truncated && !triB.truncated && triA.count > 0 && triB.count > 0) {
          const zf = yield* detectCoplanarOverlap(triA.tris, triA.count, triB.tris, triB.count, coplanarTol, minCoplanarArea, budget);
          if (zf.truncated) { truncationReasons.add('MAX_TRIANGLE_PAIRS'); cappedBroadphase = true; break; }
          if (zf.hit) {
              relations.push({
                relation: 'coplanar_zfight_risk',
                a: refOf(a), b: refOf(b),
                separationMeters: zf.separationMeters,
                overlapAreaSqM: zf.overlapAreaSqM,
                confidence: a.boundsConfidence === 'exact' && b.boundsConfidence === 'exact' ? 'exact' : 'approx',
                evidence: 'triangle_narrowphase',
              });
          }
        }
      }
      // 3) Volumetric overlap via 15-axis OBB SAT + triangle piercing / 6-ray cavity classifier.
      if (!testOBBOverlap(a.obb, b.obb, -penetrationTol).overlap) continue;
      if (a === groundObj || b === groundObj) continue;
      const volBox = aabbIntersectionBox(a.aabb, b.aabb, penetrationTol);
      const triA = extractWorldTriangles(a, volBox, budget, signal);
      const triB = extractWorldTriangles(b, volBox, budget, signal);
      if (triA.truncated) truncationReasons.add(triA.reason || 'MAX_TRIANGLE_EVALUATIONS');
      if (triB.truncated) truncationReasons.add(triB.reason || 'MAX_TRIANGLE_EVALUATIONS');

      if (!triA.hasGeometry || !triB.hasGeometry) {
        relations.push({ relation: 'broadphase_overlap', a: refOf(a), b: refOf(b), confidence: 'insufficient_data', evidence: 'missing_geometry' });
        continue;
      }
      if (triA.truncated || triB.truncated) {
        relations.push({ relation: 'broadphase_overlap', a: refOf(a), b: refOf(b), confidence: 'approx', evidence: 'aabb_broadphase' });
        continue;
      }
      const pierced = yield* trianglesPierceEachOther(triA.tris, triA.count, triB.tris, triB.count, penetrationTol, budget);
      if (pierced === null) { truncationReasons.add('MAX_TRIANGLE_PAIRS'); cappedBroadphase = true; break; }
      if (pierced) {
        relations.push({
          relation: 'interpenetrating', kind: 'surface_intersection',
          a: refOf(a), b: refOf(b), confidence: 'exact', evidence: 'triangle_narrowphase',
        });
        continue;
      }
      // Check strict box containment (solid vs hollow cavity).
      const volA = aabbVolume(a.aabb), volB = aabbVolume(b.aabb);
      const [inner, outer, outerTris] = (volA < volB && boxContains(b.aabb, a.aabb, penetrationTol))
        ? [a, b, extractWorldTriangles(b, null, budget, signal)]
        : (volB < volA && boxContains(a.aabb, b.aabb, penetrationTol))
          ? [b, a, extractWorldTriangles(a, null, budget, signal)]
          : [null, null, null];
      if (inner && outer && outerTris) {
        if (outerTris.truncated) {
          truncationReasons.add(outerTris.reason || 'MAX_TRIANGLE_EVALUATIONS');
          relations.push({ relation: 'overlap_uncertain', a: refOf(inner), b: refOf(outer), confidence: 'approx', evidence: 'aabb_broadphase' });
        } else {
          const ic = [(inner.aabb.minX + inner.aabb.maxX) * 0.5, (inner.aabb.minY + inner.aabb.maxY) * 0.5, (inner.aabb.minZ + inner.aabb.maxZ) * 0.5];
          const cls = classifyInteriorPoint(ic, outerTris.tris, outerTris.count);
          if (cls === 'cavity') {
            relations.push({ relation: 'enclosed_in_cavity', a: refOf(inner), container: refOf(outer), confidence: 'exact', evidence: 'triangle_narrowphase' });
          } else if (cls === 'solid') {
            relations.push({ relation: 'interpenetrating', kind: 'embedded_in_solid', a: refOf(inner), b: refOf(outer), confidence: 'exact', evidence: 'triangle_narrowphase' });
          } else {
            relations.push({ relation: 'overlap_uncertain', a: refOf(inner), b: refOf(outer), confidence: 'approx', evidence: 'triangle_narrowphase' });
          }
        }
      } else if (aabbIntersectionBox(a.aabb, b.aabb, -penetrationTol / 2)) {
        // Coplanar faces can overlap in volume without a single transverse edge hit.
        const mid = ['X','Y','Z'].map(k => (volBox['min'+k] + volBox['max'+k]) / 2);
        const inside = [a,b].every(e => {
          const t = extractWorldTriangles(e, null, budget, signal);
          if (t.truncated) truncationReasons.add(t.reason);
          return !t.truncated && classifyInteriorPoint(mid,t.tris,t.count) === 'solid';
        });
        relations.push({ relation: inside ? 'interpenetrating' : 'overlap_uncertain',
          a: refOf(a), b: refOf(b), confidence: 'approx', evidence: 'shared_interior_sample' });
      }
    }
  }
  // BFS transitive support DAG from grounded / ground plane / fixed-physics roots.
  const reachable = new Map(); // entry -> depth
  const queue = [];
  for (const e of sorted) {
    const isFixed = e.rawObject?.userData?.physics?.body === 'fixed';
    const touchesGround = e === groundObj || Math.abs(e.aabb.minY - groundY) <= contactTol;
    const sunk = e !== groundObj && e.aabb.minY < groundY - sinkTol;
    if (touchesGround || isFixed || sunk) {
      reachable.set(e, 0);
      queue.push(e);
    }
  }
  for (let qi = 0; qi < queue.length; qi += 1) {
    const cur = queue[qi];
    const d = reachable.get(cur);
    for (const above of (supportEdges.get(cur) || [])) {
      if (!reachable.has(above)) {
        reachable.set(above, d + 1);
        queue.push(above);
      }
    }
  }
  const objects = [];
  const supportSummary = { grounded: 0, supported: 0, floating: 0, sunk: 0, uncertain: 0, insufficientData: missingGeoNodes.length };
  for (const e of sorted) {
    const isSunk = e !== groundObj && e.aabb.minY < groundY - sinkTol;
    let status = 'floating';
    let supportDepth = null;
    let confidence = e.boundsConfidence === 'exact' ? 'exact' : 'approx';
    let floatingCluster = false;
    const supInfo = supportedBy.get(e) || null;
    if (isSunk) {
      status = 'sunk_below_ground';
      supportDepth = 0;
      supportSummary.sunk += 1;
    } else if (reachable.has(e)) {
      supportDepth = reachable.get(e);
      if (supportDepth === 0) {
        status = 'grounded';
        supportSummary.grounded += 1;
      } else {
        status = 'supported';
        supportSummary.supported += 1;
      }
    } else if (uncertainSupport.has(e) || (truncatedAny(truncationReasons) && e.aabb.minY > groundY + contactTol)) {
      status = 'uncertain';
      confidence = 'approx';
      supportSummary.uncertain += 1;
    } else {
      status = 'floating';
      floatingCluster = Boolean(supInfo);
      supportSummary.floating += 1;
    }
    objects.push({
      ...refOf(e),
      supportStatus: status,
      supportDepth,
      supportedBy: supInfo?.by || null,
      floatingCluster,
      gapToGround: round(e.aabb.minY - groundY, 4),
      confidence,
      evidence: supInfo?.evidence || (e.boundsConfidence === 'exact' ? 'triangle_narrowphase' : 'aabb_broadphase'),
    });
  }
  for (const e of missingGeoNodes) {
    objects.push({ ...refOf(e), supportStatus: 'insufficient_data', supportDepth: null, supportedBy: null, floatingCluster: false, gapToGround: null, confidence: 'insufficient_data', evidence: 'missing_geometry' });
  }
  let neighbors = [];
  if (includeNeighbors && targetId) {
    const target = sorted.find((e) => e.agentId === targetId);
    if (target) {
      neighbors = sorted
        .filter((e) => e !== target)
        .map((e) => {
          const dx = (e.aabb.minX + e.aabb.maxX - target.aabb.minX - target.aabb.maxX) * 0.5;
          const dy = (e.aabb.minY + e.aabb.maxY - target.aabb.minY - target.aabb.maxY) * 0.5;
          const dz = (e.aabb.minZ + e.aabb.maxZ - target.aabb.minZ - target.aabb.maxZ) * 0.5;
          return { ...refOf(e), direction: computeDirectionLabel(target.aabb, e.aabb), distance: round(Math.hypot(dx, dy, dz), 3) };
        })
        .sort((x, y) => x.distance - y.distance)
        .slice(0, 12);
    }
  }
  const symmetryPairs = includeSymmetry ? detectSymmetryPairs(sorted, 24) : [];
  if (relations.length > maxPairs) {
    relations.length = maxPairs;
    truncationReasons.add('MAX_PAIRS');
  }
  const reasonList = [...truncationReasons];
  const incomplete = reasonList.length > 0;
  return {
    groundPlane: { y: groundY, detectedGround: groundObj ? refOf(groundObj) : null },
    supportSummary,
    objects,
    relations,
    neighbors,
    symmetryPairs,
    scaleAnomalies,
    incomplete,
    truncated: incomplete,
    truncationReasons: reasonList,
    workStats: {
      sweepAxis: ['X', 'Y', 'Z'][sweepAxis],
      analyzedNodes: sorted.length,
      broadphaseComparisons,
      narrowphasePairs,
      triangleEvaluations: budget.triangleEvaluations,
      trianglePairChecks: budget.trianglePairChecks,
      elapsedMs: round(performance.now() - startMs, 2),
      incomplete,
      truncationReasons: reasonList,
    },
  };
}
function truncatedAny(set) {
  return set.has('MAX_TRIANGLE_PAIRS') || set.has('MAX_BROADPHASE_COMPARISONS') || set.has('MAX_NARROWPHASE_PAIRS') || set.has('MAX_TRIANGLE_EVALUATIONS');
}

/**
 * Track 4.10A — Deterministic Scene Quality Scorecard (Zero DOM, 100% Read-Only).
 * Composes directly from production analyzers without duplicating spatial/framing/topology math:
 *  - extractSceneGraphSnapshotSteps (Track 4.7, non-recursive, read-only identity)
 *  - analyzeSceneSpatialGraphSteps (Track 4.7, full supportSummary & relations, never topAnomalies-truncated)
 *  - analyzeCameraFramingSteps (Track 4.7, exact production framingSummary & status enums)
 *  - inspectSceneBudget (Scene budget & material/texture telemetry)
 *  - diagnoseGeometry (Track 4.5D-1 topology diagnostics; treats indexed open boundaries as seam-aware approx)
 */
import { extractSceneGraphSnapshotSteps } from '../core/scene-intelligence.js';
import { analyzeSceneSpatialGraphSteps } from '../core/scene-spatial-analysis.js';
import { analyzeCameraFramingSteps } from '../core/scene-camera-intelligence.js';
import { inspectSceneBudget } from '../core/scene-budget.js';
import { runSceneWork, finishSceneWork } from '../core/scene-work.js';
import { assertNotAborted } from '../core/scene-geometry-narrowphase.js';
import { diagnoseGeometry } from '../core/geometry/sculpt-mesh-diagnostics.js';
import { normalizeAttachmentRole } from './ai-image-policy.js';

const ELIGIBLE_SILHOUETTE_ROLES = new Set([
  'blueprint_front',
  'blueprint_side_left',
  'blueprint_side_right',
  'blueprint_top',
  'reference',
  'sketch',
]);

const DEFAULT_MAX_TOPOLOGY_MESHES = 64;
const DEFAULT_MAX_TOPOLOGY_TRIANGLES = 180_000;
const DEFAULT_MAX_PREVIEW_ITEMS = 12;

function isFiniteAabb(aabb) {
  return Boolean(aabb)
    && Number.isFinite(aabb.minX) && Number.isFinite(aabb.maxX)
    && Number.isFinite(aabb.minY) && Number.isFinite(aabb.maxY)
    && Number.isFinite(aabb.minZ) && Number.isFinite(aabb.maxZ);
}
function summarizeRefs(items, limit = DEFAULT_MAX_PREVIEW_ITEMS) {
  const list = Array.isArray(items) ? items : [];
  return { totalCount: list.length, truncated: list.length > limit, preview: list.slice(0, limit) };
}
function confidenceRank(list) {
  const arr = Array.isArray(list) ? list : [];
  if (arr.every((x) => x?.confidence === 'exact')) return 'exact';
  if (arr.every((x) => ['approx', 'exact'].includes(x?.confidence))) return 'approx';
  return 'insufficient_data';
}
function normalizeComparison(raw) {
  if (!raw || typeof raw !== 'object') return null;
  if (raw.role !== undefined && raw.role !== null && !ELIGIBLE_SILHOUETTE_ROLES.has(String(raw.role).trim().toLowerCase())) return null;
  const iouPct = Number(raw.iouPct);
  if (!Number.isFinite(iouPct)) return null;
  return {
    role: raw.role ? normalizeAttachmentRole(raw.role) : 'reference',
    iouPct: Number(iouPct.toFixed(1)),
    missingPct: Number.isFinite(Number(raw.missingPct)) ? Number(Number(raw.missingPct).toFixed(1)) : null,
    excessPct: Number.isFinite(Number(raw.excessPct)) ? Number(Number(raw.excessPct).toFixed(1)) : null,
    az: Number.isFinite(Number(raw.az)) ? Number(raw.az) : null,
    el: Number.isFinite(Number(raw.el)) ? Number(raw.el) : null,
    quadrants: raw.quadrants && typeof raw.quadrants === 'object' ? raw.quadrants : null,
  };
}

function* inspectTopologyBoundedSteps(meshes, {
  signal = null,
  onlyVisible = true,
  maxTopologyMeshes = DEFAULT_MAX_TOPOLOGY_MESHES,
  maxTopologyTriangles = DEFAULT_MAX_TOPOLOGY_TRIANGLES,
} = {}) {
  const truncationReasons = new Set();
  const eligible = (Array.isArray(meshes) ? meshes : []).filter((e) => (
    e?.rawObject?.isMesh
    && e.rawObject.geometry?.attributes?.position
    && (!onlyVisible || e.effectiveVisible)
  ));
  let analyzedMeshes = 0;
  let analyzedTriangles = 0;
  let nonManifoldEdges = 0;
  let degenerateTris = 0;
  let invertedNormalMeshes = 0;
  let indexedOpenBoundaryEdges = 0;
  let indexedOpenBoundaryMeshes = 0;
  let nanBoundsCount = 0;
  const nonManifoldItems = [];
  const degenerateItems = [];
  const invertedItems = [];
  const seamItems = [];
  const nanItems = [];

  for (let i = 0; i < eligible.length; i += 1) {
    const entry = eligible[i];
    if ((i & 7) === 0) { yield; assertNotAborted(signal); }
    if (!isFiniteAabb(entry.aabb)) {
      nanBoundsCount += 1;
      nanItems.push({ name: entry.label, agentId: entry.agentId, idStatus: entry.idStatus });
    }
    if (analyzedMeshes >= maxTopologyMeshes) {
      truncationReasons.add('MAX_TOPOLOGY_MESHES');
      break;
    }
    const geo = entry.rawObject.geometry;
    const estTris = Math.ceil((geo.index?.count ?? geo.attributes.position.count) / 3);
    if (analyzedTriangles + estTris > maxTopologyTriangles) {
      truncationReasons.add('MAX_TOPOLOGY_TRIANGLES');
      continue;
    }
    const diag = diagnoseGeometry(geo);
    analyzedMeshes += 1;
    analyzedTriangles += diag.tris || 0;
    const ref = { name: entry.label, agentId: entry.agentId, idStatus: entry.idStatus };

    if (diag.nonManifoldEdges > 0) {
      nonManifoldEdges += diag.nonManifoldEdges;
      nonManifoldItems.push({ ...ref, nonManifoldEdges: diag.nonManifoldEdges });
    }
    if (diag.degenerateTris > 0) {
      degenerateTris += diag.degenerateTris;
      degenerateItems.push({ ...ref, degenerateTris: diag.degenerateTris });
    }
    if (diag.invertedNormalRatio > 0.05) {
      invertedNormalMeshes += 1;
      invertedItems.push({ ...ref, invertedNormalRatio: diag.invertedNormalRatio });
    }
    if (diag.openBoundaryEdges > 0) {
      indexedOpenBoundaryEdges += diag.openBoundaryEdges;
      indexedOpenBoundaryMeshes += 1;
      seamItems.push({ ...ref, indexedOpenBoundaryEdges: diag.openBoundaryEdges });
    }
  }

  return {
    analyzedMeshes,
    eligibleMeshes: eligible.length,
    analyzedTriangles,
    nonManifoldEdges,
    degenerateTris,
    invertedNormalMeshes,
    nanBoundsCount,
    definitiveDefectCount: nonManifoldItems.length + degenerateItems.length + invertedItems.length + nanItems.length,
    indexedOpenBoundaryEdges,
    indexedOpenBoundaryMeshes,
    items: {
      nonManifold: nonManifoldItems,
      degenerate: degenerateItems,
      invertedNormals: invertedItems,
      indexedOpenBoundaries: seamItems,
      nanBounds: nanItems,
    },
    truncationReasons: [...truncationReasons],
  };
}

/**
 * Cooperative generator that computes a deterministic, read-only Scene Quality Scorecard.
 */
export function* computeSceneQualityScorecardSteps(root, options = {}) {
  const signal = options.signal || null;
  const onlyVisible = options.onlyVisible !== false;
  assertNotAborted(signal);

  const snapshot = options.snapshot || (yield* extractSceneGraphSnapshotSteps(root, {
    idRegistry: options.idRegistry || null,
    signal,
    maxNodes: options.maxNodes,
    maxDepth: options.maxDepth,
    maxVertexEvaluations: options.maxVertexEvaluations,
    maxInstanceEvaluations: options.maxInstanceEvaluations,
  }));
  assertNotAborted(signal);

  const budget = inspectSceneBudget(root, {
    tier: options.tier || 'architecture',
    onlyVisible,
    renderer: options.renderer || null,
  });
  const spatial = yield* analyzeSceneSpatialGraphSteps(snapshot, {
    signal,
    onlyVisible,
    groundY: options.groundY,
    contactTolerance: options.contactTolerance,
    coplanarTolerance: options.coplanarTolerance,
    penetrationTolerance: options.penetrationTolerance,
    maxPairs: options.maxPairs ?? 200,
    maxTriangleEvaluations: options.maxTriangleEvaluations,
  });
  assertNotAborted(signal);

  const maxTriBudget = options.maxTriangleEvaluations ?? 250_000;
  const remainingTris = Math.max(0, maxTriBudget - (spatial.workStats?.triangleEvaluations || 0));
  const framing = options.camera
    ? (yield* analyzeCameraFramingSteps(snapshot, options.camera, {
        signal,
        onlyVisible,
        viewport: options.viewport || null,
        maxObjects: options.maxFramingObjects ?? 200,
        maxTriangleEvaluations: remainingTris,
      }))
    : null;
  assertNotAborted(signal);

  const topology = yield* inspectTopologyBoundedSteps(snapshot.meshes, {
    signal,
    onlyVisible,
    maxTopologyMeshes: options.maxTopologyMeshes ?? DEFAULT_MAX_TOPOLOGY_MESHES,
    maxTopologyTriangles: options.maxTopologyTriangles ?? DEFAULT_MAX_TOPOLOGY_TRIANGLES,
  });

  const truncationReasons = [...new Set([
    ...(snapshot.workStats?.truncationReasons || []),
    ...(spatial.truncationReasons || []),
    ...(framing?.truncationReasons || []),
    ...(topology.truncationReasons || []),
  ])];
  const incomplete = truncationReasons.length > 0;

  // Read FULL authoritative spatial counts directly from spatial.supportSummary & spatial.objects
  const floatingObjs = spatial.objects.filter((o) => o.supportStatus === 'floating');
  const sunkObjs = spatial.objects.filter((o) => o.supportStatus === 'sunk_below_ground');
  const uncertainObjs = spatial.objects.filter((o) => o.supportStatus === 'uncertain' || o.supportStatus === 'insufficient_data');
  const interpenetratingRels = spatial.relations.filter((r) => r.relation === 'interpenetrating');
  const coplanarRels = spatial.relations.filter((r) => r.relation === 'coplanar_zfight_risk');
  const broadphaseRels = spatial.relations.filter((r) => r.relation === 'broadphase_overlap');

  const geometricFindings = [];
  const artisticAdvisories = [];

  if (spatial.supportSummary.floating > 0) {
    geometricFindings.push({
      category: 'spatial', code: 'FLOATING', severity: 'warning', confidence: confidenceRank(floatingObjs),
      count: spatial.supportSummary.floating,
      items: summarizeRefs(floatingObjs.map((o) => ({ name: o.name, agentId: o.agentId, gapToGround: o.gapToGround, confidence: o.confidence }))),
      note: 'Objects are above ground without detected support; confirm whether levitation is intentional.',
    });
  }
  if (spatial.supportSummary.sunk > 0) {
    geometricFindings.push({
      category: 'spatial', code: 'SUNK_BELOW_GROUND', severity: 'warning', confidence: confidenceRank(sunkObjs),
      count: spatial.supportSummary.sunk,
      items: summarizeRefs(sunkObjs.map((o) => ({ name: o.name, agentId: o.agentId, gapToGround: o.gapToGround, confidence: o.confidence }))),
    });
  }
  if (interpenetratingRels.length > 0) {
    geometricFindings.push({
      category: 'spatial', code: 'INTERPENETRATING', severity: 'error', confidence: confidenceRank(interpenetratingRels),
      count: interpenetratingRels.length,
      items: summarizeRefs(interpenetratingRels.map((r) => ({ a: r.a, b: r.b, confidence: r.confidence }))),
    });
  }
  if (coplanarRels.length > 0) {
    geometricFindings.push({
      category: 'spatial', code: 'COPLANAR_ZFIGHT_RISK', severity: 'warning', confidence: confidenceRank(coplanarRels),
      count: coplanarRels.length,
      items: summarizeRefs(coplanarRels.map((r) => ({ a: r.a, b: r.b, separationMeters: r.separationMeters, confidence: r.confidence }))),
    });
  }
  if (Array.isArray(spatial.scaleAnomalies) && spatial.scaleAnomalies.length > 0) {
    geometricFindings.push({
      category: 'spatial', code: 'SCALE_ANOMALY', severity: 'warning', confidence: 'exact',
      count: spatial.scaleAnomalies.length, items: summarizeRefs(spatial.scaleAnomalies),
    });
  }

  // Exact production framing statuses (NEVER fabricate 'off_screen')
  const framingCounts = framing?.summary || null;
  if (framing && framingCounts) {
    for (const [statusVal, code, count, severity] of [
      ['out_of_frustum', 'OUT_OF_FRUSTUM', framingCounts.outOfFrustum, 'warning'],
      ['behind_camera', 'BEHIND_CAMERA', framingCounts.behindCamera, 'warning'],
      ['before_near_plane', 'BEFORE_NEAR_PLANE', framingCounts.beforeNearPlane, 'warning'],
      ['beyond_far_plane', 'BEYOND_FAR_PLANE', framingCounts.beyondFarPlane, 'warning'],
      ['camera_inside', 'CAMERA_INSIDE', framingCounts.cameraInside, 'error'],
    ]) {
      if (count > 0) {
        const matched = framing.objects.filter((o) => o.status === statusVal);
        geometricFindings.push({
          category: 'framing', code, severity, confidence: 'exact', count,
          items: summarizeRefs(matched.map((o) => ({ name: o.name, agentId: o.agentId, status: o.status }))),
        });
      }
    }
    if (framingCounts.clipped > 0) {
      const clippedObjs = framing.objects.filter((o) => ['near_clipped', 'far_clipped', 'edge_clipped'].includes(o.status));
      geometricFindings.push({
        category: 'framing', code: 'CLIPPED', severity: 'info', confidence: 'exact', count: framingCounts.clipped,
        items: summarizeRefs(clippedObjs.map((o) => ({ name: o.name, agentId: o.agentId, status: o.status }))),
      });
    }
    if (framingCounts.occluded > 0) {
      const occObjs = framing.objects.filter((o) => o.occluded === true);
      geometricFindings.push({
        category: 'framing', code: 'OCCLUDED', severity: 'info', confidence: 'approx', count: framingCounts.occluded,
        items: summarizeRefs(occObjs.map((o) => ({ name: o.name, agentId: o.agentId, occludedBy: o.occludedBy }))),
      });
    }
  }

  // Definitive topology defects (separate from indexed seam open boundaries!)
  if (topology.nanBoundsCount > 0) geometricFindings.push({ category: 'topology', code: 'NAN_BOUNDS', severity: 'error', confidence: 'exact', count: topology.nanBoundsCount, items: summarizeRefs(topology.items.nanBounds) });
  if (topology.nonManifoldEdges > 0) geometricFindings.push({ category: 'topology', code: 'NON_MANIFOLD_EDGES', severity: 'error', confidence: 'exact', count: topology.nonManifoldEdges, items: summarizeRefs(topology.items.nonManifold) });
  if (topology.degenerateTris > 0) geometricFindings.push({ category: 'topology', code: 'DEGENERATE_TRIS', severity: 'warning', confidence: 'exact', count: topology.degenerateTris, items: summarizeRefs(topology.items.degenerate) });
  if (topology.invertedNormalMeshes > 0) geometricFindings.push({ category: 'topology', code: 'INVERTED_NORMALS', severity: 'warning', confidence: 'approx', count: topology.invertedNormalMeshes, items: summarizeRefs(topology.items.invertedNormals) });

  const renderSanity = options.renderSanity && typeof options.renderSanity === 'object' ? options.renderSanity : null;
  if (renderSanity?.blankOrFlat || renderSanity?.anyPanelBlank) {
    geometricFindings.push({ category: 'render', code: 'RENDER_BLANK_OR_FLAT', severity: 'error', confidence: 'exact', count: renderSanity.blankPanelCount || renderSanity.panelCount || 1, items: summarizeRefs([]) });
  }

  // Artistic / soft / uncertain advisories (never conflated with definitive geometric bugs)
  if (topology.indexedOpenBoundaryEdges > 0) {
    artisticAdvisories.push({
      category: 'topology', code: 'INDEXED_OPEN_BOUNDARY_SEAMS', confidence: 'approx', isDefinitiveHole: false,
      count: topology.indexedOpenBoundaryEdges, meshCount: topology.indexedOpenBoundaryMeshes,
      items: summarizeRefs(topology.items.indexedOpenBoundaries),
      note: 'Index-based open boundary edge count includes split UV/hard-normal seams (e.g. BoxGeometry) and open sheets; does not prove a missing face.',
    });
  }
  if (uncertainObjs.length > 0 || broadphaseRels.length > 0) {
    artisticAdvisories.push({ category: 'uncertainty', code: 'UNCERTAIN_GEOMETRY_RELATIONS', confidence: 'insufficient_data', count: uncertainObjs.length + broadphaseRels.length, note: 'Some support/overlap checks were approx or insufficient_data due to missing geometry or traversal budget.' });
  }
  if (snapshot.semantics?.lightingStatus?.unlitWarning) {
    artisticAdvisories.push({ category: 'craftsmanship', code: 'UNLIT_SCENE', confidence: 'exact', count: 1, note: 'Scene has meshes but no lights or environment map.' });
  }
  if (snapshot.meshes.length > 0 && (budget?.uniqueImages || 0) === 0) {
    artisticAdvisories.push({ category: 'craftsmanship', code: 'ZERO_TEXTURES', confidence: 'exact', count: 1, note: 'No image textures detected. Procedural and minimalist styles may not need them.' });
  }
  if (budget?.status === 'over_budget' || budget?.status === 'warning') {
    artisticAdvisories.push({ category: 'budget', code: 'BUDGET_ALERT', confidence: 'exact', count: 1, status: budget.status, renderedTris: budget.renderedTris, drawCalls: budget.drawCalls });
  }

  const referenceComparison = normalizeComparison(options.comparison);
  const confidenceSummary = {
    exact: geometricFindings.filter((f) => f.confidence === 'exact').length,
    approx: geometricFindings.filter((f) => f.confidence === 'approx').length,
    insufficient_data: geometricFindings.filter((f) => f.confidence === 'insufficient_data').length,
  };

  // Full un-truncated affected target keys (Track 4.10B — never capped at 12 preview items)
  const toTargetKeys = (list) => [...new Set((Array.isArray(list) ? list : []).map((o) => o?.agentId || o?.name).filter(Boolean))];
  const relKeys = (rels) => [...new Set((Array.isArray(rels) ? rels : []).flatMap((r) => [r?.a, r?.b]).filter(Boolean))];
  const framingCriticalStatuses = new Set(['out_of_frustum', 'behind_camera', 'before_near_plane', 'beyond_far_plane', 'camera_inside']);
  const framingCriticalObjs = framing ? framing.objects.filter((o) => framingCriticalStatuses.has(o.status)) : [];
  const exactAffectedTargets = {
    floating: toTargetKeys(floatingObjs.filter((o) => o.confidence === 'exact')),
    sunk: toTargetKeys(sunkObjs.filter((o) => o.confidence === 'exact')),
    interpenetrating: relKeys(interpenetratingRels.filter((r) => r.confidence === 'exact')),
    coplanar: relKeys(coplanarRels.filter((r) => r.confidence === 'exact')),
    scaleAnomalies: toTargetKeys(spatial.scaleAnomalies),
    framing: toTargetKeys(framingCriticalObjs),
    topology: toTargetKeys([
      ...topology.items.nanBounds,
      ...topology.items.nonManifold,
      ...topology.items.degenerate,
    ]),
  };
  const affectedTargets = {
    floating: toTargetKeys(floatingObjs),
    sunk: toTargetKeys(sunkObjs),
    interpenetrating: relKeys(interpenetratingRels),
    coplanar: relKeys(coplanarRels),
    scaleAnomalies: exactAffectedTargets.scaleAnomalies,
    framing: exactAffectedTargets.framing,
    topology: toTargetKeys([
      ...topology.items.nanBounds,
      ...topology.items.nonManifold,
      ...topology.items.degenerate,
      ...topology.items.invertedNormals,
    ]),
  };

  return {
    schemaVersion: '4.10A',
    sceneSummary: {
      meshCount: snapshot.meshes.length,
      groupCount: snapshot.groups.length,
      lightCount: snapshot.lights.length,
      cameraCount: snapshot.cameras.length,
      renderedTris: budget?.renderedTris || 0,
      drawCalls: budget?.drawCalls || 0,
      uniqueMaterials: budget?.uniqueMaterials || 0,
      uniqueImages: budget?.uniqueImages || 0,
      lightingStatus: snapshot.semantics?.lightingStatus || null,
    },
    identitySummary: snapshot.identitySummary,
    spatial: {
      counts: {
        ...spatial.supportSummary,
        interpenetrating: interpenetratingRels.length,
        coplanarRisk: coplanarRels.length,
        broadphaseOverlap: broadphaseRels.length,
        scaleAnomalies: spatial.scaleAnomalies.length,
      },
      groundPlane: spatial.groundPlane,
      incomplete: spatial.incomplete,
    },
    framing: framing
      ? {
          camera: framing.camera,
          counts: framing.summary,
          incomplete: framing.incomplete,
        }
      : null,
    topology: {
      analyzedMeshes: topology.analyzedMeshes,
      eligibleMeshes: topology.eligibleMeshes,
      nonManifoldEdges: topology.nonManifoldEdges,
      degenerateTris: topology.degenerateTris,
      invertedNormalMeshes: topology.invertedNormalMeshes,
      nanBoundsCount: topology.nanBoundsCount,
      definitiveDefectCount: topology.definitiveDefectCount,
      indexedOpenBoundaryEdges: topology.indexedOpenBoundaryEdges,
      indexedOpenBoundaryMeshes: topology.indexedOpenBoundaryMeshes,
    },
    renderSanity,
    referenceComparison,
    geometricFindings,
    artisticAdvisories,
    confidenceSummary,
    affectedTargets,
    exactAffectedTargets,
    incomplete,
    truncated: incomplete,
    truncationReasons,
    workStats: {
      snapshot: snapshot.workStats,
      spatial: spatial.workStats,
      framing: framing?.workStats || null,
      topologyAnalyzedMeshes: topology.analyzedMeshes,
      topologyAnalyzedTriangles: topology.analyzedTriangles,
    },
  };
}

/**
 * Computes a Scene Quality Scorecard strictly synchronously (returns a plain object,
 * NEVER a Promise) for zero-await trial evaluation in Track 4.10B.
 */
export function computeSceneQualityScorecardSync(root, options = {}) {
  return finishSceneWork(computeSceneQualityScorecardSteps(root, options));
}

/**
 * Computes a Scene Quality Scorecard asynchronously (cooperative 6ms slices when signal/async desired)
 * or synchronously if `options.sync === true`.
 */
export async function computeSceneQualityScorecard(root, options = {}) {
  const iter = computeSceneQualityScorecardSteps(root, options);
  if (options.sync) return finishSceneWork(iter);
  return runSceneWork(iter, {
    execCtx: options.signal ? { signal: options.signal } : null,
    assertActive: options.assertActive,
  });
}

/**
 * Compact deterministic prompt/report formatter (strictly base64-free).
 */
export function formatScorecardForPrompt(scorecard, { maxChars = 1600 } = {}) {
  if (!scorecard || typeof scorecard !== 'object') return '';
  const s = scorecard.sceneSummary || {};
  const lines = [
    `[SCENE QUALITY SCORECARD 4.10A — read-only${scorecard.incomplete ? `, INCOMPLETE(${scorecard.truncationReasons.join(',')})` : ''}]`,
    `Scene: meshes=${s.meshCount ?? 0}, tris=${s.renderedTris ?? 0}, drawCalls=${s.drawCalls ?? 0}, mats=${s.uniqueMaterials ?? 0}, textures=${s.uniqueImages ?? 0}.`,
  ];
  const sp = scorecard.spatial?.counts;
  if (sp) {
    lines.push(`Spatial: grounded=${sp.grounded ?? 0}, supported=${sp.supported ?? 0}, floating=${sp.floating ?? 0}, sunk=${sp.sunk ?? 0}, uncertain=${sp.uncertain ?? 0}, interpenetrating=${sp.interpenetrating ?? 0}, coplanar=${sp.coplanarRisk ?? 0}.`);
  }
  const fr = scorecard.framing?.counts;
  if (fr) {
    lines.push(`Framing: total=${fr.total ?? 0}, framed=${fr.framed ?? 0}, outOfFrustum=${fr.outOfFrustum ?? 0}, behindCamera=${fr.behindCamera ?? 0}, clipped=${fr.clipped ?? 0}, occluded=${fr.occluded ?? 0}.`);
  }
  if (scorecard.referenceComparison) {
    const rc = scorecard.referenceComparison;
    lines.push(`Reference (${rc.role}, az=${rc.az}, el=${rc.el}): Silhouette IoU=${rc.iouPct}%, missing=${rc.missingPct}%, excess=${rc.excessPct}%.`);
  }
  if (Array.isArray(scorecard.geometricFindings) && scorecard.geometricFindings.length > 0) {
    lines.push('Geometric Findings:');
    for (const f of scorecard.geometricFindings.slice(0, 8)) {
      lines.push(`- ${f.code} (${f.severity}, ${f.confidence}, count=${f.count})`);
    }
  } else {
    lines.push('Geometric Findings: none.');
  }
  if (Array.isArray(scorecard.artisticAdvisories) && scorecard.artisticAdvisories.length > 0) {
    const codes = scorecard.artisticAdvisories.map((a) => a.code).join(', ');
    lines.push(`Soft/Artistic Advisories (non-definitive): ${codes}.`);
  }
  const joined = lines.join('\n');
  return joined.length <= maxChars ? joined : `${joined.slice(0, Math.max(64, maxChars - 16))}\n…(truncated)`;
}

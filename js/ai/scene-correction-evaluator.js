/**
 * Track 4.10B — Deterministic Self-Correction Evaluator & Anti-Gaming Invariants.
 * Zero DOM dependencies, 100% pure & read-only.
 *
 * Enforces objective acceptance criteria before any self-correction candidate
 * is allowed to commit:
 *  1. Measurement completeness parity (complete -> incomplete always rejected)
 *  2. Render sanity (blank/flat panel always rejected)
 *  3. Target integrity (no hiding via visible:false, no deletion, no scale/rotation collapse,
 *     no material drift, no out-of-scope mutation)
 *  4. Zero new exact geometric defects across all spatial/framing/topology categories
 *  5. Strict objective deficit reduction in objective_auto mode; non-regression in dsl_pass2
 *  6. Full un-truncated affected targets (never capped at 12 preview items)
 *  7. Intentional levitation/floating prompt detection (VN/EN)
 */
import * as THREE from 'three';

const INTENTIONAL_FLOATING_PATTERNS = [
  /\b(?:floating|levitat\w*|hover\w*|flying|airborne|suspend\w*|hanging|chandelier|lantern|planet|orbit\w*|spacecraft|spaceship|satellite|ufo|zero[- ]?g|drone|balloon|cloud|bird|wing|ghost|spirit|aerial|mid[- ]?air)\b/i,
  /(?:lơ lửng|bay lơ lửng|đang bay|treo trần|treo lơ lửng|đèn chùm|đèn lồng|hành tinh|vũ trụ|không trọng lực|máy bay|khinh khí cầu|đám mây|vệ tinh|phi thuyền)/i,
];

const POSITION_EPS = 1e-4;
const ROTATION_EPS = 1e-4;
const SCALE_EPS = 1e-4;

function isSkippedNode(obj) {
  if (!obj) return true;
  if (obj.userData?.isSystemObject || obj.userData?.isHelper || obj.userData?.isGizmo || obj.userData?.isVoicePreview) return true;
  if (obj.isHelper || obj.isLight || obj.isCamera) return true;
  return false;
}

function resolveObjectKey(obj, idRegistry = null) {
  if (obj?.userData?.agentId) return String(obj.userData.agentId);
  if (idRegistry) {
    if (typeof idRegistry.getId === 'function') {
      const found = idRegistry.getId(obj);
      if (found) return String(found);
    } else if (typeof idRegistry.lookupId === 'function') {
      const found = idRegistry.lookupId(obj);
      if (found) return String(found);
    } else if (typeof idRegistry.get === 'function') {
      const found = idRegistry.get(obj) || idRegistry.get(obj.uuid);
      if (found) return String(found);
    }
  }
  return String(obj?.name || obj?.uuid || '');
}

function collectMaterialHexes(obj) {
  const mats = Array.isArray(obj?.material) ? obj.material : (obj?.material ? [obj.material] : []);
  const hexes = [];
  for (const m of mats) {
    if (!m) continue;
    const c = m.color && typeof m.color.getHex === 'function' ? m.color.getHex() : null;
    const e = m.emissive && typeof m.emissive.getHex === 'function' ? m.emissive.getHex() : null;
    const op = Number.isFinite(m.opacity) ? Number(m.opacity.toFixed(4)) : 1;
    hexes.push(`${c}:${e}:${op}:${m.uuid || ''}`);
  }
  return hexes;
}

/**
 * Returns true if the user prompt explicitly requests an intentionally floating/aerial/hanging subject.
 */
export function isIntentionalFloatingPrompt(promptText = '') {
  const text = String(promptText || '').trim();
  if (!text) return false;
  return INTENTIONAL_FLOATING_PATTERNS.some((re) => re.test(text));
}

/**
 * Non-recursively captures per-object integrity snapshot (visibility, transform, world size,
 * triangle count, and material colors) without mutating any scene metadata.
 */
export function captureTargetIntegritySnapshot(root, idRegistry = null, { maxNodes = 4000 } = {}) {
  const entries = new Map();
  if (!root) return { entries, totalVisited: 0, truncated: false };

  const stack = [{ obj: root, parentVisible: true }];
  const box = new THREE.Box3();
  const size = new THREE.Vector3();
  let visited = 0;
  let truncated = false;

  while (stack.length > 0) {
    const { obj, parentVisible } = stack.pop();
    if (!obj) continue;
    visited += 1;
    if (visited > maxNodes) {
      truncated = true;
      break;
    }
    const effectiveVisible = Boolean(parentVisible && obj.visible !== false);
    if (obj !== root && !isSkippedNode(obj) && (obj.isMesh || obj.isGroup || obj.isInstancedMesh)) {
      const key = resolveObjectKey(obj, idRegistry);
      let bboxSize = [0, 0, 0];
      let minDim = 0;
      let triCount = 0;
      if (obj.isMesh && obj.geometry?.attributes?.position) {
        const geo = obj.geometry;
        triCount = Math.floor((geo.index?.count ?? geo.attributes.position.count) / 3);
        try {
          obj.updateWorldMatrix(true, false);
          box.setFromObject(obj);
          if (!box.isEmpty()) {
            box.getSize(size);
            bboxSize = [size.x, size.y, size.z];
            minDim = Math.min(size.x, size.y, size.z);
          }
        } catch (_) { /* keep zeros */ }
      }
      if (key && !entries.has(key)) {
        entries.set(key, {
          key,
          uuid: obj.uuid,
          parentUuid: obj.parent?.uuid,
          geometryUuid: obj.geometry?.uuid,
          name: obj.name || '',
          isMesh: Boolean(obj.isMesh),
          visible: obj.visible !== false,
          effectiveVisible,
          position: [obj.position.x, obj.position.y, obj.position.z],
          rotation: [obj.rotation.x, obj.rotation.y, obj.rotation.z],
          scale: [obj.scale.x, obj.scale.y, obj.scale.z],
          bboxSize,
          minDim,
          triCount,
          materialHexes: collectMaterialHexes(obj),
        });
      }
    }
    const children = obj.children;
    if (Array.isArray(children) && children.length > 0) {
      for (let i = children.length - 1; i >= 0; i -= 1) {
        const child = children[i];
        if (!child || child.userData?.isVoicePreview) continue;
        stack.push({ obj: child, parentVisible: effectiveVisible });
      }
    }
  }
  return { entries, totalVisited: visited, truncated };
}

/**
 * Extracts the FULL (never 12-item preview truncated) Set of target keys with findings
 * from a Scene Quality Scorecard.
 */
export function extractFullCorrectionTargets(scorecard, {
  includeFloating = true,
  includeTopology = false,
  onlyExact = true,
} = {}) {
  const out = new Set();
  if (!scorecard || typeof scorecard !== 'object') return out;
  const bucket = onlyExact
    ? (scorecard.exactAffectedTargets || scorecard.affectedTargets)
    : (scorecard.affectedTargets || scorecard.exactAffectedTargets);
  if (bucket && typeof bucket === 'object') {
    const groups = [
      ...(includeFloating ? [bucket.floating] : []),
      bucket.sunk,
      bucket.interpenetrating,
      bucket.coplanar,
      bucket.framing,
      ...(includeTopology ? [bucket.topology] : []),
    ];
    for (const arr of groups) {
      if (!Array.isArray(arr)) continue;
      for (const id of arr) {
        if (typeof id === 'string' && id.trim()) out.add(id.trim());
      }
    }
    return out;
  }
  // Fallback for legacy scorecards lacking affectedTargets
  for (const f of (scorecard.geometricFindings || [])) {
    if (onlyExact && f?.confidence !== 'exact') continue;
    if (!includeFloating && f?.code === 'FLOATING') continue;
    if (!includeTopology && f?.category === 'topology') continue;
    for (const item of (f?.items?.preview || [])) {
      if (item?.agentId) out.add(String(item.agentId));
      else if (item?.name) out.add(String(item.name));
      if (item?.a) out.add(String(item.a));
      if (item?.b) out.add(String(item.b));
    }
  }
  return out;
}

/**
 * Computes objective measurable defect counts and weighted deficit from a scorecard.
 */
export function computeScorecardDeficit(scorecard, { ignoreFloating = false } = {}) {
  const sp = scorecard?.spatial?.counts || {};
  const fr = scorecard?.framing?.counts || {};
  const tp = scorecard?.topology || {};
  const floating = ignoreFloating ? 0 : (Number(sp.floating) || 0);
  const sunk = Number(sp.sunk) || 0;
  const interpenetrating = Number(sp.interpenetrating) || 0;
  const coplanarRisk = Number(sp.coplanarRisk) || 0;
  const framingCritical = (Number(fr.outOfFrustum) || 0)
    + (Number(fr.behindCamera) || 0)
    + (Number(fr.beforeNearPlane) || 0)
    + (Number(fr.beyondFarPlane) || 0)
    + (Number(fr.cameraInside) || 0);
  const topologyDefinitive = Number(tp.definitiveDefectCount) || 0;
  const renderBlank = (scorecard?.renderSanity?.blankOrFlat || scorecard?.renderSanity?.anyPanelBlank) ? 1 : 0;
  const weightedTotal = renderBlank * 10
    + interpenetrating * 4
    + topologyDefinitive * 4
    + sunk * 3
    + floating * 3
    + framingCritical * 2
    + coplanarRisk * 2;
  return {
    floating,
    sunk,
    interpenetrating,
    coplanarRisk,
    framingCritical,
    topologyDefinitive,
    renderBlank,
    weightedTotal,
  };
}

/**
 * Determines whether a completed scene has a measurable, deterministic exact finding
 * eligible for bounded self-correction.
 */
export function hasMeasurableCorrectionTrigger(scorecard, {
  promptText = '',
  scopedTargetKeys = null,
} = {}) {
  if (!scorecard || typeof scorecard !== 'object') {
    return { shouldCorrect: false, reason: 'NO_SCORECARD', eligibleTargets: new Set(), deficit: null };
  }
  if (scorecard.incomplete) {
    return { shouldCorrect: false, reason: 'INCOMPLETE_MEASUREMENT', eligibleTargets: new Set(), deficit: null };
  }
  const ignoreFloating = isIntentionalFloatingPrompt(promptText);
  const deficit = computeScorecardDeficit(scorecard, { ignoreFloating });
  const allTargets = extractFullCorrectionTargets(scorecard, {
    includeFloating: !ignoreFloating,
    includeTopology: false,
    onlyExact: true,
  });
  let eligibleTargets = allTargets;
  if (scopedTargetKeys instanceof Set) {
    eligibleTargets = new Set([...allTargets].filter((k) => scopedTargetKeys.has(k)));
  }
  if (deficit.weightedTotal <= 0 || eligibleTargets.size === 0) {
    return {
      shouldCorrect: false,
      reason: deficit.weightedTotal <= 0 ? 'NO_MEASURABLE_DEFECT' : 'NO_SCOPED_EXACT_TARGET',
      eligibleTargets,
      deficit,
    };
  }
  return { shouldCorrect: true, reason: 'EXACT_DEFECT_DETECTED', eligibleTargets, deficit };
}

function vecChanged(a, b, eps) {
  if (!Array.isArray(a) || !Array.isArray(b)) return true;
  return Math.abs((a[0] || 0) - (b[0] || 0)) > eps
    || Math.abs((a[1] || 0) - (b[1] || 0)) > eps
    || Math.abs((a[2] || 0) - (b[2] || 0)) > eps;
}

/**
 * Evaluates whether candidate scorecard `afterSc` represents a valid, non-gaming improvement
 * over baseline `beforeSc`.
 */
export function evaluateCorrectionDelta(beforeSc, afterSc, {
  integrityBefore = null,
  integrityAfter = null,
  allowedTargetKeys = null,
  promptText = '',
  mode = 'objective_auto',
  requireStrictImprovement = mode === 'objective_auto',
} = {}) {
  const violations = [];
  if (!beforeSc || !afterSc) {
    return { accept: false, reason: 'REGRESSED_ROLLED_BACK', violations: ['missing_scorecard'], beforeDeficit: null, afterDeficit: null };
  }

  // Invariant 1: Measurement completeness parity
  if (!beforeSc.incomplete && afterSc.incomplete) {
    violations.push('measurement_degraded_to_incomplete');
  }
  // Invariant 2: Render sanity
  if (afterSc.renderSanity?.blankOrFlat || afterSc.renderSanity?.anyPanelBlank) {
    violations.push('render_blank_or_flat');
  }

  const ignoreFloating = isIntentionalFloatingPrompt(promptText);
  const beforeDef = computeScorecardDeficit(beforeSc, { ignoreFloating });
  const afterDef = computeScorecardDeficit(afterSc, { ignoreFloating });

  // Invariant 3: Target integrity (visibility, identity, scale/rotation collapse, scope, material)
  if (mode === 'objective_auto' && integrityBefore?.entries instanceof Map && integrityAfter?.entries instanceof Map) {
    if (integrityBefore.entries.size !== integrityAfter.entries.size) {
      violations.push('object_count_changed');
    }
    for (const [key, b] of integrityBefore.entries) {
      const a = integrityAfter.entries.get(key);
      if (!a || a.uuid !== b.uuid) {
        violations.push(`target_missing_or_replaced:${key}`);
        continue;
      }
      if (b.effectiveVisible && !a.effectiveVisible) {
        violations.push(`target_hidden:${key}`);
      }
      if (vecChanged(b.scale, a.scale, SCALE_EPS)) {
        violations.push(`scale_mutated:${key}`);
      }
      if (b.minDim > 1e-4 && a.minDim < b.minDim * 0.99) {
        violations.push(`bbox_collapsed:${key}`);
      }
      if (vecChanged(b.rotation, a.rotation, ROTATION_EPS)) {
        violations.push(`rotation_mutated:${key}`);
      }
      if (b.triCount !== a.triCount) {
        violations.push(`triangle_count_changed:${key}`);
      }
      if (b.materialHexes.join('|') !== a.materialHexes.join('|')) {
        violations.push(`material_mutated:${key}`);
      }
      if (allowedTargetKeys instanceof Set && !allowedTargetKeys.has(key)) {
        if (vecChanged(b.position, a.position, POSITION_EPS)) {
          violations.push(`out_of_scope_mutated:${key}`);
        }
      }
    }
  } else if (mode === 'dsl_pass2') {
    const beforeMeshes = Number(beforeSc.sceneSummary?.meshCount) || 0;
    const afterMeshes = Number(afterSc.sceneSummary?.meshCount) || 0;
    const afterTris = Number(afterSc.sceneSummary?.renderedTris) || 0;
    if (beforeMeshes > 0 && (afterMeshes < beforeMeshes || afterTris < beforeSc.sceneSummary.renderedTris || afterTris <= 0)) {
      violations.push('dsl_scene_content_lost');
    }
  }

  // Invariant 4: Zero new exact geometric defects across every axis
  const defectChecks = [
    ['interpenetrating', beforeDef.interpenetrating, afterDef.interpenetrating],
    ['sunk', beforeDef.sunk, afterDef.sunk],
    ['floating', beforeDef.floating, afterDef.floating],
    ['framingCritical', beforeDef.framingCritical, afterDef.framingCritical],
    ['topologyDefinitive', beforeDef.topologyDefinitive, afterDef.topologyDefinitive],
    ['renderBlank', beforeDef.renderBlank, afterDef.renderBlank],
  ];
  for (const [axis, bVal, aVal] of defectChecks) {
    if (aVal > bVal) {
      violations.push(`new_defect_${axis}:${bVal}->${aVal}`);
    }
  }
  // Resting a floating/sunk object flush on a support surface (gap=0) can trigger 1 coplanar
  // contact face per newly grounded object; reject any coplanar increase beyond newly grounded count.
  const newlyGroundedCount = Math.max(0, (beforeDef.floating - afterDef.floating) + (beforeDef.sunk - afterDef.sunk));
  const coplanarDelta = afterDef.coplanarRisk - beforeDef.coplanarRisk;
  if (coplanarDelta > newlyGroundedCount) {
    violations.push(`new_defect_coplanarRisk:${beforeDef.coplanarRisk}->${afterDef.coplanarRisk}`);
  }

  if (violations.length > 0) {
    return {
      accept: false,
      reason: 'REGRESSED_ROLLED_BACK',
      violations,
      beforeDeficit: beforeDef,
      afterDeficit: afterDef,
    };
  }

  // Invariant 5: Strict objective improvement (for objective_auto) or non-regression (for dsl_pass2)
  if (requireStrictImprovement && afterDef.weightedTotal >= beforeDef.weightedTotal) {
    return {
      accept: false,
      reason: afterDef.weightedTotal > beforeDef.weightedTotal ? 'REGRESSED_ROLLED_BACK' : 'NO_IMPROVEMENT_ROLLED_BACK',
      violations: ['no_strict_deficit_reduction'],
      beforeDeficit: beforeDef,
      afterDeficit: afterDef,
    };
  }
  if (!requireStrictImprovement && afterDef.weightedTotal > beforeDef.weightedTotal) {
    return {
      accept: false,
      reason: 'REGRESSED_ROLLED_BACK',
      violations: ['deficit_increased'],
      beforeDeficit: beforeDef,
      afterDeficit: afterDef,
    };
  }

  return {
    accept: true,
    reason: 'IMPROVED_ACCEPTED',
    violations: [],
    beforeDeficit: beforeDef,
    afterDeficit: afterDef,
  };
}

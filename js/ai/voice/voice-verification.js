/**
 * Track 4.10C — Read-Only Scene Verification for Live Voice (Zero DOM, Zero Mutation, Zero Image).
 *
 * Reuses Track 4.10A/4.10B deterministic scorecard (`computeSceneQualityScorecardSync`)
 * and `computeScorecardDeficit` without ever assigning agentIds, opening transactions,
 * capturing viewport screenshots, or staging mutations (100% compliant with 1A/2C/3B & BYOK).
 */
import { computeSceneQualityScorecardSync } from '../scene-quality-scorecard.js';
import { computeScorecardDeficit } from '../scene-correction-evaluator.js';
import { redactSecrets } from '../provider-config.js';

const MAX_MODEL_CONTEXT_CHARS = 260;

function formatIssueParts(counts, isEn) {
  const parts = [];
  if (counts.floating > 0) parts.push(isEn ? `${counts.floating} floating` : `${counts.floating} nổi`);
  if (counts.sunk > 0) parts.push(isEn ? `${counts.sunk} sunk` : `${counts.sunk} chìm sàn`);
  if (counts.interpenetrating > 0) parts.push(isEn ? `${counts.interpenetrating} interpenetrating` : `${counts.interpenetrating} xuyên khối`);
  if (counts.coplanarRisk > 0) parts.push(isEn ? `${counts.coplanarRisk} coplanar` : `${counts.coplanarRisk} đồng phẳng`);
  if (counts.framingCritical > 0) parts.push(isEn ? `${counts.framingCritical} out-of-frame` : `${counts.framingCritical} ngoài khung`);
  if (counts.topologyDefinitive > 0) parts.push(isEn ? `${counts.topologyDefinitive} mesh defects` : `${counts.topologyDefinitive} lỗi lưới`);
  return parts;
}

/**
 * Runs a strictly read-only, synchronous scene verification for Live Voice.
 * Never throws; returns structured base64-free DTO.
 */
export function runVoiceReadOnlyVerification({
  root = null,
  camera = null,
  engine = null,
  idRegistry = null,
  lang = 'vi-VN',
  secrets = [],
} = {}) {
  const isEn = String(lang || '').toLowerCase().startsWith('en');
  if (!root) {
    return {
      status: 'incomplete',
      incomplete: true,
      truncationReasons: ['SCENE_UNAVAILABLE'],
      counts: { floating: 0, sunk: 0, interpenetrating: 0, coplanarRisk: 0, framingCritical: 0, topologyDefinitive: 0 },
      summaryText: isEn ? 'Scene unavailable for read-only check.' : 'Chưa có cảnh 3D để kiểm tra.',
      modelContextLine: 'Read-only check unavailable (no active scene). Do NOT assume scene state or auto-fix.',
      verifiedAt: Date.now(),
    };
  }

  let scorecard;
  try {
    scorecard = computeSceneQualityScorecardSync(root, {
      camera: camera || engine?.camera || null,
      renderer: engine?.renderer || null,
      idRegistry: idRegistry || null,
    });
  } catch (_) {
    return {
      status: 'incomplete',
      incomplete: true,
      truncationReasons: ['CHECK_FAILED'],
      counts: { floating: 0, sunk: 0, interpenetrating: 0, coplanarRisk: 0, framingCritical: 0, topologyDefinitive: 0 },
      summaryText: isEn ? 'Read-only check incomplete.' : 'Kiểm tra chỉ đọc chưa hoàn tất.',
      modelContextLine: 'Read-only check incomplete (measurement error). Communicate uncertainty honestly; do NOT auto-fix.',
      verifiedAt: Date.now(),
    };
  }

  const def = computeScorecardDeficit(scorecard);
  const counts = {
    floating: def.floating,
    sunk: def.sunk,
    interpenetrating: def.interpenetrating,
    coplanarRisk: def.coplanarRisk,
    framingCritical: def.framingCritical,
    topologyDefinitive: def.topologyDefinitive,
  };
  const incomplete = Boolean(scorecard.incomplete);
  const truncationReasons = Array.isArray(scorecard.truncationReasons) ? [...scorecard.truncationReasons] : [];
  const totalIssues = def.floating + def.sunk + def.interpenetrating + def.coplanarRisk + def.framingCritical + def.topologyDefinitive;

  let status = 'clean';
  if (incomplete) status = 'incomplete';
  else if (totalIssues > 0) status = 'issues_found';

  const parts = formatIssueParts(counts, isEn);
  let summaryText;
  let modelContextLine;
  if (status === 'incomplete') {
    const reasonStr = truncationReasons.join(', ') || 'BUDGET_LIMIT';
    summaryText = isEn
      ? `Incomplete check (${reasonStr})${parts.length ? `: ${parts.join(', ')}` : ''}.`
      : `Thiếu dữ liệu đo (${reasonStr})${parts.length ? `: ${parts.join(', ')}` : ''}.`;
    modelContextLine = `Read-only check incomplete (${reasonStr})${parts.length ? `; partial findings: ${formatIssueParts(counts, true).join(', ')}` : ''}. Report uncertainty honestly; do NOT auto-fix.`;
  } else if (status === 'issues_found') {
    summaryText = isEn
      ? `Check found: ${parts.join(', ')}.`
      : `Kiểm tra thấy: ${parts.join(', ')}.`;
    modelContextLine = `Read-only check found: ${formatIssueParts(counts, true).join(', ')}. Do NOT auto-fix; inform the user and ask if they want to stage a change for confirmation.`;
  } else {
    summaryText = isEn
      ? 'Check OK: no floating, sunk, or overlap issues.'
      : 'Kiểm tra ổn: không lỗi nổi, chìm hay xuyên khối.';
    modelContextLine = 'Read-only check OK (0 floating, 0 sunk, 0 interpenetrating).';
  }

  return {
    status,
    incomplete,
    truncationReasons,
    counts,
    summaryText: redactSecrets(summaryText, secrets),
    modelContextLine: redactSecrets(modelContextLine, secrets).slice(0, MAX_MODEL_CONTEXT_CHARS),
    verifiedAt: Date.now(),
  };
}

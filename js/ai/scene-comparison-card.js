/**
 * Track 4.10C — Compact Before/After Comparison & Revert Card (Zero React).
 * Matches Studio Copilot dark tokens, renders pixel-aligned Before/After slider & toggle
 * using ephemeral Blob URLs (never base64 persisted), deterministic metric deltas,
 * honest incomplete/rejection statuses, and fail-closed Revert synced with Undo/Redo.
 */
import { escapeHtml } from '../core/escape-html.js';
import { computeScorecardDeficit } from './scene-correction-evaluator.js';

const DISPLAYABLE_STATUSES = Object.freeze(new Set([
  'IMPROVED_ACCEPTED',
  'REGRESSED_ROLLED_BACK',
  'NO_IMPROVEMENT_ROLLED_BACK',
  'REJECTED_PROPOSAL_ERROR',
  'REJECTED_INVALID_PROPOSAL',
  'REJECTED_DISALLOWED_EFFECT',
  'SKIPPED_INCOMPLETE_MEASUREMENT',
  'ABORTED_SCENE_CHANGED',
  'ABORTED_TIMEOUT',
  'ABORTED_STOP_OR_CLEAR',
]));

const STATUS_META = Object.freeze({
  IMPROVED_ACCEPTED: { icon: '✓', label: 'Đã tự sửa & kiểm chứng', tone: 'ok' },
  REVERTED: { icon: '↩', label: 'Đã hoàn tác tự sửa', tone: 'muted' },
  REGRESSED_ROLLED_BACK: { icon: '↩', label: 'Đã từ chối & giữ bản gốc', tone: 'warn' },
  NO_IMPROVEMENT_ROLLED_BACK: { icon: '↩', label: 'Không cải thiện — giữ bản gốc', tone: 'warn' },
  REJECTED_PROPOSAL_ERROR: { icon: '⚠', label: 'Không nhận được đề xuất tự sửa', tone: 'warn' },
  REJECTED_INVALID_PROPOSAL: { icon: '⚠', label: 'Đề xuất ngoài phạm vi an toàn', tone: 'warn' },
  REJECTED_DISALLOWED_EFFECT: { icon: '🛡', label: 'Đã chặn thao tác ngoài phạm vi Pass 2', tone: 'warn' },
  SKIPPED_INCOMPLETE_MEASUREMENT: { icon: 'ℹ', label: 'Thiếu dữ liệu đo (incomplete)', tone: 'info' },
  ABORTED_SCENE_CHANGED: { icon: '⏸', label: 'Dừng do cảnh thay đổi', tone: 'warn' },
  ABORTED_TIMEOUT: { icon: '⏹', label: 'Hết thời gian tự sửa', tone: 'muted' },
  ABORTED_STOP_OR_CLEAR: { icon: '⏹', label: 'Đã hủy tự sửa', tone: 'muted' },
});

const METRIC_LABELS = Object.freeze([
  ['floating', 'Lơ lửng'],
  ['sunk', 'Chìm sàn'],
  ['interpenetrating', 'Xuyên khối'],
  ['coplanarRisk', 'Đồng phẳng'],
  ['framingCritical', 'Ngoài khung'],
  ['topologyDefinitive', 'Lỗi lưới'],
]);

export function shouldRenderComparisonCard(status) {
  return DISPLAYABLE_STATUSES.has(String(status || '').trim());
}

export function injectComparisonCardStyles() {
  if (typeof document === 'undefined' || document.getElementById('wbs-comparison-card-styles')) return;
  const style = document.createElement('style');
  style.id = 'wbs-comparison-card-styles';
  style.textContent = `
    .wbs-cmp-card { margin-top: 8px; padding: 8px 10px; background: #1a1d22; border: 1px solid #323842; border-radius: 6px; font-size: 11px; color: #d4d8dd; display: flex; flex-direction: column; gap: 6px; }
    .wbs-cmp-card[data-tone="ok"] { border-color: rgba(16,185,129,0.45); }
    .wbs-cmp-card[data-tone="warn"] { border-color: rgba(245,158,11,0.45); }
    .wbs-cmp-card[data-tone="info"] { border-color: rgba(56,189,248,0.45); }
    .wbs-cmp-head { display: flex; align-items: center; justify-content: space-between; gap: 6px; flex-wrap: wrap; }
    .wbs-cmp-badge { font-weight: 600; font-size: 10.5px; display: inline-flex; align-items: center; gap: 4px; }
    .wbs-cmp-card[data-tone="ok"] .wbs-cmp-badge { color: #6ee7b7; }
    .wbs-cmp-card[data-tone="warn"] .wbs-cmp-badge { color: #fcd34d; }
    .wbs-cmp-card[data-tone="info"] .wbs-cmp-badge { color: #7dd3fc; }
    .wbs-cmp-card[data-tone="muted"] .wbs-cmp-badge { color: #94a3b8; }
    .wbs-cmp-mode { font-size: 9.5px; color: #94a3b8; background: #242932; border: 1px solid #333a45; border-radius: 4px; padding: 1px 5px; }
    .wbs-cmp-note { font-size: 10.5px; color: #cbd5e1; line-height: 1.35; }
    .wbs-cmp-metrics { display: flex; flex-wrap: wrap; gap: 4px; }
    .wbs-cmp-chip { font-size: 10px; padding: 2px 6px; border-radius: 4px; background: #232830; border: 1px solid #363d49; color: #cbd5e1; font-family: monospace; }
    .wbs-cmp-chip.improved { border-color: rgba(16,185,129,0.5); color: #6ee7b7; }
    .wbs-cmp-chip.warn { border-color: rgba(245,158,11,0.5); color: #fcd34d; }
    .wbs-cmp-visual { display: flex; flex-direction: column; gap: 4px; }
    .wbs-cmp-toolbar { display: flex; align-items: center; gap: 4px; }
    .wbs-cmp-tab { background: #252a32; color: #cbd5e1; border: 1px solid #3b424d; border-radius: 4px; font-size: 10px; padding: 2px 6px; cursor: pointer; }
    .wbs-cmp-tab[aria-pressed="true"] { background: #0f766e; border-color: #14b8a6; color: #fff; }
    .wbs-cmp-tab:focus-visible, .wbs-cmp-revert-btn:focus-visible, .wbs-cmp-slider:focus-visible { outline: 2px solid #9ed0ff; outline-offset: 1px; }
    .wbs-cmp-stage { position: relative; width: 100%; aspect-ratio: 1 / 1; background: #111418; border: 1px solid #333a45; border-radius: 4px; overflow: hidden; user-select: none; }
    .wbs-cmp-img { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: contain; display: block; pointer-events: none; }
    .wbs-cmp-after { clip-path: inset(0 0 0 50%); }
    .wbs-cmp-divider { position: absolute; top: 0; bottom: 0; left: 50%; width: 2px; background: #10b981; box-shadow: 0 0 4px rgba(0,0,0,0.8); pointer-events: none; }
    .wbs-cmp-tag { position: absolute; top: 4px; padding: 1px 5px; font-size: 9.5px; border-radius: 3px; background: rgba(15,23,42,0.78); color: #e2e8f0; pointer-events: none; }
    .wbs-cmp-tag.before { left: 5px; }
    .wbs-cmp-tag.after { right: 5px; }
    .wbs-cmp-slider { width: 100%; margin: 2px 0 0; accent-color: #10b981; cursor: ew-resize; }
    .wbs-cmp-footer { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; border-top: 1px solid #2a303a; padding-top: 6px; }
    .wbs-cmp-revert-btn { background: #2b313b; color: #f1f5f9; border: 1px solid #475569; border-radius: 4px; font-size: 10.5px; padding: 3px 8px; cursor: pointer; }
    .wbs-cmp-revert-btn:hover:not(:disabled) { background: #3b4252; border-color: #f59e0b; color: #fff; }
    .wbs-cmp-revert-btn:disabled { opacity: 0.55; cursor: not-allowed; }
    .wbs-cmp-hint { font-size: 10px; color: #94a3b8; }
    .wbs-cmp-dialog { background: #14171c; color: #e2e8f0; border: 1px solid #3f464e; border-radius: 8px; padding: 10px; max-width: min(90vw, 760px); width: 90vw; }
    .wbs-cmp-dialog::backdrop { background: rgba(0,0,0,0.72); }
    .wbs-cmp-dialog-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; margin-top: 8px; }
    .wbs-cmp-dialog-grid img { width: 100%; height: auto; border: 1px solid #333a45; border-radius: 4px; background: #0d1014; }
  `;
  document.head.appendChild(style);
}

function buildMetricChipsHtml(beforeSc, afterSc, status) {
  const chips = [];
  const bDef = beforeSc ? computeScorecardDeficit(beforeSc) : null;
  const aDef = afterSc ? computeScorecardDeficit(afterSc) : null;
  if (bDef) {
    for (const [key, label] of METRIC_LABELS) {
      const bv = bDef[key] || 0;
      const av = aDef ? (aDef[key] || 0) : bv;
      if (bv === 0 && av === 0) continue;
      if (aDef && status === 'IMPROVED_ACCEPTED') {
        const cls = av < bv ? ' improved' : (av > bv ? ' warn' : '');
        chips.push(`<span class="wbs-cmp-chip${cls}">${escapeHtml(label)}: ${bv} → ${av}</span>`);
      } else {
        chips.push(`<span class="wbs-cmp-chip">${escapeHtml(label)}: ${bv}</span>`);
      }
    }
  }
  const reasons = [
    ...(Array.isArray(beforeSc?.truncationReasons) ? beforeSc.truncationReasons : []),
    ...(Array.isArray(afterSc?.truncationReasons) ? afterSc.truncationReasons : []),
  ];
  const uniqueReasons = [...new Set(reasons)];
  if (status === 'SKIPPED_INCOMPLETE_MEASUREMENT' || beforeSc?.incomplete || afterSc?.incomplete) {
    chips.push(`<span class="wbs-cmp-chip warn">⚠ Incomplete${uniqueReasons.length ? `: ${escapeHtml(uniqueReasons.join(', '))}` : ''}</span>`);
  }
  return chips.join('');
}

function buildDefaultNote(data) {
  if (data.rationale) return String(data.rationale).slice(0, 200);
  switch (data.status) {
    case 'IMPROVED_ACCEPTED':
      return data.kind === 'dsl'
        ? 'Đã nâng cấp vật liệu/chi tiết Pass 2 và xác minh không phát sinh lỗi hình học.'
        : `Đã điều chỉnh vị trí cho ${data.appliedCount || 1} đối tượng trong phạm vi yêu cầu.`;
    case 'REGRESSED_ROLLED_BACK':
    case 'NO_IMPROVEMENT_ROLLED_BACK':
      return 'Ứng viên không giảm lỗi hình học hoặc vi phạm bất biến an toàn nên cảnh gốc được giữ nguyên.';
    case 'REJECTED_PROPOSAL_ERROR':
      return 'Chưa thể kiểm chứng đề xuất. Cảnh được giữ nguyên.';
    case 'REJECTED_DISALLOWED_EFFECT':
      return 'Đề xuất Pass 2 chứa thao tác ngoài phạm vi cho phép và đã bị chặn trước khi ghi cảnh.';
    case 'SKIPPED_INCOMPLETE_MEASUREMENT':
      return 'Cảnh vượt ngân sách đo tự động (incomplete) nên bỏ qua tự sửa để tránh sai lệch.';
    case 'ABORTED_SCENE_CHANGED':
      return 'Phát hiện chỉnh sửa độc lập trên cảnh; đã dừng tự sửa và bảo toàn thao tác của bạn.';
    case 'ABORTED_TIMEOUT':
      return 'Quá giới hạn thời gian tự sửa; giữ nguyên cảnh trước đó.';
    case 'ABORTED_STOP_OR_CLEAR':
      return 'Đã hủy theo yêu cầu dừng hoặc làm mới hội thoại.';
    default:
      return data.reason ? String(data.reason).slice(0, 200) : '';
  }
}

export function createComparisonCardElement({
  data,
  previewHandle = null,
  onRevert = null,
  checkRevertState = null,
} = {}) {
  if (typeof document === 'undefined' || !data || !shouldRenderComparisonCard(data.status)) return null;
  injectComparisonCardStyles();

  const ac = new AbortController();
  const sig = ac.signal;
  const meta = STATUS_META[data.status] || { icon: 'ℹ', label: data.status, tone: 'muted' };
  const modeLabel = data.kind === 'dsl'
    ? (data.source === 'manual' ? 'Vision Refine (thủ công)' : 'Vision Refine Pass 2')
    : (data.includeVisual ? 'Tự sửa vị trí · Vision' : 'Tự sửa vị trí · Hình học');

  // Never show a rejected candidate as an After image!
  const hasVisual = Boolean(
    data.status === 'IMPROVED_ACCEPTED'
    && previewHandle?.beforeUrl
    && previewHandle?.afterUrl
  );

  const card = document.createElement('div');
  card.className = 'wbs-cmp-card';
  card.dataset.status = data.status;
  card.dataset.tone = meta.tone;
  card.dataset.kind = data.kind || 'structured';
  card.setAttribute('role', 'region');
  card.setAttribute('aria-label', 'Kết quả kiểm chứng Trước và Sau');

  const noteText = buildDefaultNote(data);
  const metricsHtml = buildMetricChipsHtml(data.baselineScorecard, data.finalScorecard, data.status);
  const showRevertFooter = data.status === 'IMPROVED_ACCEPTED' && data.canRevert === true && typeof onRevert === 'function';

  card.innerHTML = `
    <div class="wbs-cmp-head">
      <span class="wbs-cmp-badge"><span class="wbs-cmp-icon" aria-hidden="true">${meta.icon}</span><span class="wbs-cmp-title">${escapeHtml(meta.label)}</span></span>
      <span class="wbs-cmp-mode">${escapeHtml(modeLabel)}</span>
    </div>
    ${noteText ? `<div class="wbs-cmp-note">${escapeHtml(noteText)}</div>` : ''}
    ${metricsHtml ? `<div class="wbs-cmp-metrics">${metricsHtml}</div>` : ''}
    <div class="wbs-cmp-visual-slot"></div>
    ${showRevertFooter ? `
      <div class="wbs-cmp-footer">
        <button type="button" class="wbs-cmp-revert-btn">↩ Hoàn tác tự sửa</button>
        <span class="wbs-cmp-hint" aria-live="polite">Chỉ hoàn tác bước tự sửa này</span>
      </div>
    ` : ''}
  `;

  const badgeIcon = card.querySelector('.wbs-cmp-icon');
  const badgeTitle = card.querySelector('.wbs-cmp-title');
  const visualSlot = card.querySelector('.wbs-cmp-visual-slot');
  const revertBtn = card.querySelector('.wbs-cmp-revert-btn');
  const hintEl = card.querySelector('.wbs-cmp-hint');

  let lightboxDialog = null;
  let disposed = false;

  const closeDialog = () => {
    if (!lightboxDialog) return;
    try { if (lightboxDialog.open) lightboxDialog.close(); } catch (_) {}
    try { lightboxDialog.remove(); } catch (_) {}
    lightboxDialog = null;
  };

  const clearImages = (reasonText = 'Ảnh xem trước đã giải phóng bộ nhớ (giữ nguyên số liệu).') => {
    closeDialog();
    if (!visualSlot) return;
    visualSlot.querySelectorAll('img').forEach((img) => { img.removeAttribute('src'); });
    visualSlot.innerHTML = hasVisual ? `<div class="wbs-cmp-hint">${escapeHtml(reasonText)}</div>` : '';
  };

  if (hasVisual && visualSlot) {
    let viewMode = 'slider';
    let splitPct = 50;
    visualSlot.innerHTML = `
      <div class="wbs-cmp-visual">
        <div class="wbs-cmp-toolbar">
          <button type="button" class="wbs-cmp-tab" data-mode="slider" aria-pressed="true">Trượt</button>
          <button type="button" class="wbs-cmp-tab" data-mode="before" aria-pressed="false">Trước</button>
          <button type="button" class="wbs-cmp-tab" data-mode="after" aria-pressed="false">Sau</button>
          <button type="button" class="wbs-cmp-tab wbs-cmp-zoom" style="margin-left:auto" title="Phóng to Trước & Sau">🔍</button>
        </div>
        <div class="wbs-cmp-stage">
          <img class="wbs-cmp-img wbs-cmp-before" alt="Cảnh trước khi tự sửa" />
          <img class="wbs-cmp-img wbs-cmp-after" alt="Cảnh sau khi tự sửa" />
          <div class="wbs-cmp-divider" aria-hidden="true"></div>
          <span class="wbs-cmp-tag before">Trước</span>
          <span class="wbs-cmp-tag after">Sau</span>
        </div>
        <input type="range" class="wbs-cmp-slider" min="0" max="100" value="50" aria-label="So sánh Trước và Sau" />
      </div>
    `;
    const beforeImg = visualSlot.querySelector('.wbs-cmp-before');
    const afterImg = visualSlot.querySelector('.wbs-cmp-after');
    const divider = visualSlot.querySelector('.wbs-cmp-divider');
    const tagBefore = visualSlot.querySelector('.wbs-cmp-tag.before');
    const tagAfter = visualSlot.querySelector('.wbs-cmp-tag.after');
    const slider = visualSlot.querySelector('.wbs-cmp-slider');
    const tabs = visualSlot.querySelectorAll('.wbs-cmp-tab[data-mode]');
    const zoomBtn = visualSlot.querySelector('.wbs-cmp-zoom');

    beforeImg.src = previewHandle.beforeUrl;
    afterImg.src = previewHandle.afterUrl;

    const applyView = () => {
      tabs.forEach((btn) => btn.setAttribute('aria-pressed', String(btn.dataset.mode === viewMode)));
      if (viewMode === 'slider') {
        beforeImg.hidden = false;
        afterImg.hidden = false;
        afterImg.style.clipPath = `inset(0 0 0 ${splitPct}%)`;
        divider.hidden = false;
        divider.style.left = `${splitPct}%`;
        slider.hidden = false;
        tagBefore.hidden = false;
        tagAfter.hidden = false;
      } else if (viewMode === 'before') {
        beforeImg.hidden = false;
        afterImg.hidden = true;
        divider.hidden = true;
        slider.hidden = true;
        tagBefore.hidden = false;
        tagAfter.hidden = true;
      } else {
        beforeImg.hidden = true;
        afterImg.hidden = false;
        afterImg.style.clipPath = 'inset(0 0 0 0%)';
        divider.hidden = true;
        slider.hidden = true;
        tagBefore.hidden = true;
        tagAfter.hidden = false;
      }
    };
    applyView();

    tabs.forEach((btn) => {
      btn.addEventListener('click', () => {
        viewMode = btn.dataset.mode;
        applyView();
      }, { signal: sig });
    });
    slider.addEventListener('input', () => {
      splitPct = Math.max(0, Math.min(100, Number(slider.value) || 0));
      viewMode = 'slider';
      applyView();
    }, { signal: sig });
    zoomBtn?.addEventListener('click', () => {
      if (disposed || !previewHandle?.beforeUrl || !previewHandle?.afterUrl) return;
      closeDialog();
      const dlg = document.createElement('dialog');
      dlg.className = 'wbs-cmp-dialog';
      dlg.innerHTML = `
        <div style="display:flex;justify-content:space-between;align-items:center;">
          <strong style="font-size:12px;">Đối chiếu 2×2 — Trước & Sau</strong>
          <button type="button" class="wbs-cmp-tab wbs-cmp-dlg-close">Đóng</button>
        </div>
        <div class="wbs-cmp-dialog-grid">
          <div><div class="wbs-cmp-hint" style="margin-bottom:4px;">Trước</div><img class="wbs-dlg-b" alt="Trước" /></div>
          <div><div class="wbs-cmp-hint" style="margin-bottom:4px;">Sau</div><img class="wbs-dlg-a" alt="Sau" /></div>
        </div>
      `;
      dlg.querySelector('.wbs-dlg-b').src = previewHandle.beforeUrl;
      dlg.querySelector('.wbs-dlg-a').src = previewHandle.afterUrl;
      dlg.querySelector('.wbs-cmp-dlg-close').addEventListener('click', closeDialog, { signal: sig });
      dlg.addEventListener('close', closeDialog, { once: true, signal: sig });
      document.body?.appendChild(dlg);
      lightboxDialog = dlg;
      try { dlg.showModal?.(); } catch (_) { dlg.setAttribute('open', ''); }
    }, { signal: sig });

    previewHandle.setOnRevoked?.(() => {
      if (!disposed) clearImages();
    });
  } else if (data.status === 'IMPROVED_ACCEPTED' && visualSlot) {
    const reason = data.visualUnavailableReason
      || (data.includeVisual ? 'Không thể chụp ảnh đối chiếu; số liệu & hoàn tác vẫn hợp lệ.' : '');
    if (reason) visualSlot.innerHTML = `<div class="wbs-cmp-hint">${escapeHtml(reason)}</div>`;
  }

  const setStatusVisual = (statusKey, hintText = '') => {
    const m = STATUS_META[statusKey] || STATUS_META.REVERTED;
    card.dataset.status = statusKey;
    card.dataset.tone = m.tone;
    if (badgeIcon) badgeIcon.textContent = m.icon;
    if (badgeTitle) badgeTitle.textContent = m.label;
    if (hintEl && hintText) hintEl.textContent = hintText;
  };

  const syncRevertAvailability = () => {
    if (!revertBtn || disposed) return;
    if (typeof checkRevertState !== 'function') return;
    const st = checkRevertState();
    if (st?.canRevert) {
      revertBtn.disabled = false;
      if (card.dataset.status === 'REVERTED') setStatusVisual('IMPROVED_ACCEPTED', 'Đã khôi phục qua Redo — có thể hoàn tác tự sửa.');
      else if (hintEl) hintEl.textContent = st.hint || 'Chỉ hoàn tác bước tự sửa này';
    } else {
      revertBtn.disabled = true;
      if (st?.reverted) {
        setStatusVisual('REVERTED', st.hint || 'Đã hoàn tác — nhấn Ctrl+Y để làm lại (Redo).');
      } else if (hintEl && st?.hint) {
        hintEl.textContent = st.hint;
      }
    }
  };

  if (revertBtn) {
    revertBtn.addEventListener('click', async () => {
      if (disposed || revertBtn.disabled) return;
      revertBtn.disabled = true;
      if (hintEl) hintEl.textContent = 'Đang hoàn tác tự sửa…';
      try {
        const res = await onRevert();
        if (disposed) return;
        if (res?.ok) {
          setStatusVisual('REVERTED', 'Đã hoàn tác — nhấn Ctrl+Y để làm lại (Redo).');
          revertBtn.disabled = true;
        } else {
          if (hintEl) hintEl.textContent = res?.error || `Không thể hoàn tác (${res?.code || 'E_HISTORY_DRIFT'}).`;
          if (res?.code === 'E_BUSY') revertBtn.disabled = false;
        }
      } catch (err) {
        if (!disposed && hintEl) hintEl.textContent = err?.message || 'Hoàn tác thất bại.';
      }
    }, { signal: sig });
  }

  return {
    element: card,
    syncRevertAvailability,
    dispose() {
      if (disposed) return;
      disposed = true;
      clearImages();
      if (revertBtn) {
        revertBtn.disabled = true;
        if (hintEl) hintEl.textContent = 'Đã kết thúc lượt so sánh.';
      }
      ac.abort();
    },
  };
}

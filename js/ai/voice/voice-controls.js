import { createVoiceShareComposer } from './voice-share-composer.js';
/**
 * Track 4.8A/4.8B Compact Live Voice Controls, Plan Preview Card & Destructive Confirmation Bar.
 * Matches Studio dark tokens, zero large modals, zero React, zero viewport gizmo/timeline occlusion.
 * Non-chatty countdown (`aria-live="off"`), scoped Escape cancel, no global Enter destructive confirm.
 */

const PHASE_META = Object.freeze({
  idle: { label: 'Ready', viLabel: 'Sẵn sàng', color: '#9ca3af' },
  connecting: { label: 'Connecting…', viLabel: 'Đang kết nối…', color: '#f59e0b' },
  listening: { label: 'Listening', viLabel: 'Đang nghe', color: '#10b981' },
  thinking: { label: 'Analyzing…', viLabel: 'Đang phân tích…', color: '#38bdf8' },
  speaking: { label: 'Speaking', viLabel: 'Đang trả lời', color: '#a78bfa' },
  working: { label: 'Working…', viLabel: 'Đang thực hiện…', color: '#f97316' },
  previewing: { label: 'Preview ready', viLabel: 'Đang chuẩn bị xem trước', color: '#22d3ee' },
  confirming: { label: 'Awaiting approval', viLabel: 'Chờ xác nhận', color: '#f59e0b' },
  confirming_destructive: { label: 'Confirm destructive', viLabel: 'Xác nhận xóa', color: '#ef4444' },
  muted: { label: 'Muted', viLabel: 'Đã tắt mic', color: '#eab308' },
  reconnecting: { label: 'Reconnecting…', viLabel: 'Đang kết nối lại…', color: '#f59e0b' },
  error: { label: 'Error', viLabel: 'Lỗi', color: '#ef4444' },
});

const PRECISION_LABELS = Object.freeze({
  exact_ghost: { en: 'Exact ghost preview', vi: 'Xem trước chính xác' },
  exact_highlight: { en: 'Target highlight', vi: 'Đánh dấu đối tượng' },
  approx_preview: { en: 'Approx preview', vi: 'Xem trước xấp xỉ' },
  summary_only: { en: 'Summary only', vi: 'Tóm tắt kế hoạch' },
});


export function createVoiceControlsUI({ panel, viewportHost, handlers = {} }) {
  if (typeof document === 'undefined' || !panel) return null;

  const bar = document.createElement('div');
  bar.className = 'copilot-live-voice-bar';
  bar.id = 'copilot-live-voice-bar';
  bar.hidden = true;
  bar.setAttribute('role', 'region');
  bar.setAttribute('aria-label', 'Live Voice controls');
  bar.innerHTML = `
    <div class="copilot-lv-row">
      <span class="copilot-lv-dot" id="copilot-lv-dot" aria-hidden="true"></span>
      <span class="copilot-lv-status" id="copilot-lv-status" aria-live="polite">Sẵn sàng</span>
      <button type="button" class="copilot-lv-badge" id="copilot-lv-mode-badge" aria-pressed="false" title="Chuyển chế độ Chỉ đọc / Hành động">Live · Chỉ đọc</button>
      <div class="copilot-lv-meter" role="meter" aria-label="Microphone level" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0" id="copilot-lv-meter">
        <div class="copilot-lv-meter-fill" id="copilot-lv-meter-fill"></div>
      </div>
      <button type="button" class="copilot-lv-btn" id="copilot-lv-undo" hidden title="Đề xuất hoàn tác lượt Voice gần nhất (cần xác nhận)">↩ Hoàn tác</button>
      <button type="button" class="copilot-lv-btn" id="copilot-lv-verify" title="Kiểm tra nhanh chất lượng cảnh 3D (chỉ đọc, không sửa cảnh)">✓ Kiểm tra</button>
      <button type="button" class="copilot-lv-btn" id="copilot-lv-share" disabled title="Chia sẻ 1 ảnh một lần vào phiên Live Voice">📸 Ảnh</button>
      <button type="button" class="copilot-lv-btn" id="copilot-lv-mute" aria-label="Mute or resume microphone" title="Tắt/Bật mic">Tắt mic</button>
      <button type="button" class="copilot-lv-btn" id="copilot-lv-stop" aria-label="Stop current voice response" title="Dừng phản hồi lượt hiện tại">Dừng</button>
      <button type="button" class="copilot-lv-btn danger" id="copilot-lv-end" aria-label="End live voice session" title="Kết thúc phiên Live Voice & giải phóng mic">Kết thúc</button>
    </div>
    <div class="copilot-lv-share" id="copilot-lv-share-box" role="region" aria-label="One-shot voice image share" hidden>
      <div class="copilot-lv-share-row">
        <span style="font-weight:600;font-size:10.5px;">Gửi 1 ảnh</span>
        <button type="button" class="copilot-lv-btn" data-share-src="viewport">📷 Viewport</button>
        <button type="button" class="copilot-lv-btn" data-share-src="tray">🖼️ Khay ảnh</button>
        <button type="button" class="copilot-lv-btn" data-share-src="scene_ref">📌 Ref Plane</button>
        <button type="button" class="copilot-lv-btn" data-share-src="file">📁 Tệp</button>
        <button type="button" class="copilot-lv-btn" style="margin-left:auto" id="copilot-lv-share-cancel">Hủy</button>
        <input type="file" id="copilot-lv-share-file" accept="image/png,image/jpeg,image/webp,image/gif" hidden />
      </div>
      <select id="copilot-lv-share-source" aria-label="Chọn ảnh chia sẻ" hidden></select>
      <div class="copilot-lv-share-preview" id="copilot-lv-share-preview" hidden>
        <button type="button" class="copilot-lv-btn" id="copilot-lv-share-zoom" aria-label="Xem ảnh lớn"><img id="copilot-lv-share-thumb" class="copilot-lv-share-thumb" alt="Ảnh chia sẻ một lần" /></button>
        <span id="copilot-lv-share-meta" style="font-size:10px;color:#cbd5e1;flex:1 1 auto;"></span>
        <button type="button" class="copilot-lv-btn" id="copilot-lv-share-annotate" title="Chú thích ảnh trước khi gửi">✏️ Chú thích</button>
      </div>
      <div class="copilot-lv-share-row" id="copilot-lv-share-actions" hidden>
        <input type="text" id="copilot-lv-share-note" class="copilot-lv-share-note" maxlength="160" placeholder="Câu hỏi ngắn kèm ảnh (tùy chọn)..." />
        <button type="button" class="copilot-lv-btn primary" id="copilot-lv-share-send">Gửi 1 lần</button>
        <button type="button" class="copilot-lv-btn" id="copilot-lv-share-ask" title="Gửi ảnh và yêu cầu AI trả lời ngay">Gửi &amp; hỏi ngay</button>
      </div>
    </div>
    <div class="copilot-lv-share-status" role="status" id="copilot-lv-share-status" hidden></div>
    <div class="copilot-lv-plan" id="copilot-lv-plan" role="region" aria-label="Voice action plan confirmation" hidden>
      <div class="copilot-lv-plan-head">
        <span id="copilot-lv-plan-title">Kế hoạch hành động</span>
        <span class="copilot-lv-plan-meta">
          <span class="copilot-lv-swatch" id="copilot-lv-plan-swatch" hidden></span>
          <span id="copilot-lv-plan-preview-tag"></span>
          <span id="copilot-lv-plan-ttl" aria-live="off"></span>
        </span>
      </div>
      <ol class="copilot-lv-plan-steps" id="copilot-lv-plan-steps"></ol>
      <div class="copilot-lv-plan-warn" id="copilot-lv-plan-warn" hidden></div>
      <div class="copilot-lv-plan-actions">
        <button type="button" class="copilot-lv-btn primary" id="copilot-lv-plan-confirm">Xác nhận</button>
        <button type="button" class="copilot-lv-btn" id="copilot-lv-plan-revise">Chỉnh sửa</button>
        <button type="button" class="copilot-lv-btn danger" id="copilot-lv-plan-cancel">Hủy</button>
      </div>
    </div>
    <div class="copilot-lv-transcript" id="copilot-lv-transcript" hidden></div>
    <div class="copilot-lv-verify-pill" id="copilot-lv-verify-pill" aria-live="polite" hidden></div>
    <div class="copilot-lv-error" id="copilot-lv-error" role="alert" hidden>
      <span id="copilot-lv-error-text"></span>
      <button type="button" class="copilot-lv-btn" id="copilot-lv-retry">Thử lại</button>
      <button type="button" class="copilot-lv-btn" id="copilot-lv-key">Nhập khóa Gemini</button>
      <button type="button" class="copilot-lv-btn" id="copilot-lv-ptt">Dùng PTT</button>
    </div>
  `;

  const inputArea = panel.querySelector('#copilot-input-area');
  if (inputArea && inputArea.parentNode === panel) panel.insertBefore(bar, inputArea);
  else panel.appendChild(bar);

  const host = viewportHost || document.getElementById('viewport-canvas-host') || document.body;
  const pill = document.createElement('button');
  pill.type = 'button';
  pill.className = 'copilot-lv-collapsed-pill';
  pill.id = 'copilot-lv-collapsed-pill';
  pill.hidden = true;
  pill.setAttribute('aria-label', 'Live Voice active — click to open Copilot');
  pill.innerHTML = `<span class="copilot-lv-dot" id="copilot-lv-pill-dot" aria-hidden="true"></span><span id="copilot-lv-pill-text">Live Voice</span>`;
  host.appendChild(pill);

  const q = (id) => bar.querySelector(id);
  const dot = q('#copilot-lv-dot');
  const statusEl = q('#copilot-lv-status');
  const modeBtn = q('#copilot-lv-mode-badge');
  const meterEl = q('#copilot-lv-meter');
  const meterFill = q('#copilot-lv-meter-fill');
  const undoBtn = q('#copilot-lv-undo');
  const verifyBtn = q('#copilot-lv-verify');
  const verifyPill = q('#copilot-lv-verify-pill');
  const composer = createVoiceShareComposer(bar, handlers);
  const { closeShareComposer, validateShareSource } = composer;
  const muteBtn = q('#copilot-lv-mute');
  const stopBtn = q('#copilot-lv-stop');
  const endBtn = q('#copilot-lv-end');
  const planBox = q('#copilot-lv-plan');
  const planTitle = q('#copilot-lv-plan-title');
  const planSwatch = q('#copilot-lv-plan-swatch');
  const planPreviewTag = q('#copilot-lv-plan-preview-tag');
  const planTtl = q('#copilot-lv-plan-ttl');
  let renderedSteps = '';
  const planStepsEl = q('#copilot-lv-plan-steps');
  const planWarn = q('#copilot-lv-plan-warn');
  const planConfirmBtn = q('#copilot-lv-plan-confirm');
  const planReviseBtn = q('#copilot-lv-plan-revise');
  const planCancelBtn = q('#copilot-lv-plan-cancel');
  const transcriptEl = q('#copilot-lv-transcript');
  const errBox = q('#copilot-lv-error');
  const errText = q('#copilot-lv-error-text');
  const retryBtn = q('#copilot-lv-retry');
  const keyBtn = q('#copilot-lv-key');
  const pttBtn = q('#copilot-lv-ptt');
  const pillDot = pill.querySelector('#copilot-lv-pill-dot');
  const pillText = pill.querySelector('#copilot-lv-pill-text');

  let countdownTimer = null;
  let lastRenderedSnap = null;

  const stopCountdown = () => {
    if (countdownTimer) { clearInterval(countdownTimer); countdownTimer = null; }
  };

  const updateTtlText = () => {
    const plan = lastRenderedSnap?.plan;
    const deadline = plan?.state === 'AWAITING_DESTRUCTIVE_APPROVAL' ? plan.destructiveExpiresAt : plan?.expiresAt;
    if (!deadline || !planTtl) {
      if (planTtl) planTtl.textContent = '';
      stopCountdown();
      return;
    }
    const remSec = Math.max(0, Math.ceil((deadline - Date.now()) / 1000));
    planTtl.textContent = `${remSec}s`;
    if (remSec <= 0) stopCountdown();
  };

  modeBtn?.addEventListener('click', () => handlers.onToggleMode?.());
  undoBtn?.addEventListener('click', () => handlers.onRequestUndo?.());
  verifyBtn?.addEventListener('click', () => handlers.onVerifyReadOnly?.());
  muteBtn?.addEventListener('click', () => handlers.onToggleMute?.());
  stopBtn?.addEventListener('click', () => handlers.onStopTurn?.());
  endBtn?.addEventListener('click', () => handlers.onEndSession?.());
  let pressedChallenge;
  planConfirmBtn?.addEventListener('pointerdown', () => { pressedChallenge = lastRenderedSnap?.plan?.challenge; });
  planConfirmBtn?.addEventListener('keydown', (ev) => {
    if (ev.repeat) ev.preventDefault();
    else pressedChallenge = lastRenderedSnap?.plan?.challenge;
  });
  planConfirmBtn?.addEventListener('click', (ev) => {
    const challenge = pressedChallenge ?? lastRenderedSnap?.plan?.challenge;
    pressedChallenge = undefined;
    handlers.onConfirmPlan?.({ event: ev, challenge });
  });
  planReviseBtn?.addEventListener('click', () => handlers.onRevisePlan?.());
  planCancelBtn?.addEventListener('click', () => handlers.onCancelPlan?.());
  retryBtn?.addEventListener('click', () => handlers.onRetry?.());
  keyBtn?.addEventListener('click', () => handlers.onOpenSettings?.());
  pttBtn?.addEventListener('click', () => handlers.onSwitchPtt?.());
  pill?.addEventListener('click', () => handlers.onExpand?.());

  // Scoped Escape cancels pending plan or closes share composer; never bind global Enter to confirm destructive!
  bar.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape' && lastRenderedSnap?.plan && ['AWAITING_APPROVAL', 'AWAITING_DESTRUCTIVE_APPROVAL'].includes(lastRenderedSnap.plan.state)) {
      ev.preventDefault();
      ev.stopPropagation();
      handlers.onCancelPlan?.();
    }
  });

  function render(snap, { panelMinimized = false, panelVisible = true } = {}) {
    lastRenderedSnap = snap;
    const phase = snap?.phase || 'idle';
    const meta = PHASE_META[phase] || PHASE_META.idle;
    const active = phase !== 'idle';
    const en = snap?.lang === 'en-US';
    const isActions = snap?.actionMode === 'actions';
    const actionsAllowed = snap?.actionsAllowed !== false;
    const setTxt = (el, val) => { if (el && el.textContent !== val) el.textContent = val; };

    bar.hidden = !active;
    if (dot?.style) dot.style.background = meta.color;
    setTxt(statusEl, snap?.activeActionLabel || (en ? meta.label : meta.viLabel));

    if (modeBtn) {
      setTxt(modeBtn, isActions ? (en ? 'Live · Actions' : 'Live · Hành động') : (en ? 'Live · Read only' : 'Live · Chỉ đọc'));
      modeBtn.classList.toggle('actions', isActions);
      modeBtn.setAttribute('aria-pressed', String(isActions));
      modeBtn.disabled = !actionsAllowed;
      modeBtn.title = !actionsAllowed
        ? (en ? 'Enable autoRunCode in AI Settings to use Voice Actions' : 'Bật autoRunCode trong Cài đặt AI để dùng Hành động Voice')
        : (isActions
          ? (en ? 'Actions enabled (human confirmation required) — click for Read-only' : 'Hành động đã bật (luôn cần xác nhận) — bấm để về Chỉ đọc')
          : (en ? 'Read-only mode — click to enable Voice Actions' : 'Chế độ Chỉ đọc — bấm để bật Hành động Voice'));
    }

    const rmsPct = Math.min(100, Math.round(Math.sqrt(Math.max(0, Number(snap?.rms) || 0)) * 180));
    if (meterFill?.style) meterFill.style.width = `${phase === 'muted' ? 0 : rmsPct}%`;
    if (meterEl) meterEl.setAttribute('aria-valuenow', String(phase === 'muted' ? 0 : rmsPct));

    if (undoBtn) {
      const canUndo = Boolean(isActions && snap?.canUndoVoice && !['working', 'confirming', 'confirming_destructive'].includes(phase));
      undoBtn.hidden = !canUndo;
      setTxt(undoBtn, en ? `↩ Undo (${snap?.lastUndoStepCount || 1})` : `↩ Hoàn tác (${snap?.lastUndoStepCount || 1})`);
    }
    if (verifyBtn) {
      verifyBtn.disabled = phase === 'working';
      setTxt(verifyBtn, en ? '✓ Check' : '✓ Kiểm tra');
    }
    if (verifyPill) {
      const v = active ? snap?.verification : null;
      verifyPill.hidden = !v;
      if (v) {
        verifyPill.dataset.status = v.status || 'clean';
        setTxt(verifyPill, v.summaryText || '');
      }
    }
    composer.render(snap);
    if (muteBtn) {
      setTxt(muteBtn, snap?.muted ? (en ? 'Resume' : 'Bật mic') : (en ? 'Mute' : 'Tắt mic'));
      muteBtn.setAttribute('aria-pressed', String(Boolean(snap?.muted)));
      muteBtn.classList.toggle('active', Boolean(snap?.muted));
      muteBtn.disabled = !['listening', 'thinking', 'speaking', 'working', 'previewing', 'confirming', 'confirming_destructive', 'muted'].includes(phase);
    }
    if (stopBtn) {
      setTxt(stopBtn, en ? 'Stop' : 'Dừng');
      stopBtn.disabled = !['thinking', 'speaking', 'working', 'previewing', 'confirming', 'confirming_destructive'].includes(phase);
    }
    if (endBtn) {
      setTxt(endBtn, phase === 'error' ? (en ? 'Close' : 'Đóng') : (en ? 'End' : 'Kết thúc'));
    }

    // Plan / Preview / Destructive confirmation card
    const plan = snap?.plan || null;
    const showPlan = Boolean(active && plan && ['PLANNING', 'PREVIEW', 'AWAITING_APPROVAL', 'AWAITING_DESTRUCTIVE_APPROVAL', 'EXECUTING'].includes(plan.state));
    if (planBox) {
      planBox.hidden = !showPlan;
      if (showPlan) {
        const isDestructiveStage = plan.state === 'AWAITING_DESTRUCTIVE_APPROVAL';
        planBox.classList.toggle('destructive', isDestructiveStage);
        setTxt(
          planTitle,
          isDestructiveStage
            ? (en ? `⚠️ Destructive confirmation (rev ${plan.revision})` : `⚠️ Xác nhận thao tác phá hủy (bản ${plan.revision})`)
            : (en ? `Plan (${plan.steps.length} step${plan.steps.length > 1 ? 's' : ''} · rev ${plan.revision})` : `Kế hoạch (${plan.steps.length} bước · bản ${plan.revision})`),
        );
        const prec = plan.preview?.precision || 'summary_only';
        const pMeta = PRECISION_LABELS[prec] || PRECISION_LABELS.summary_only;
        setTxt(planPreviewTag, en ? pMeta.en : pMeta.vi);
        if (planSwatch) {
          planSwatch.hidden = !plan.preview?.swatchColor;
          if (plan.preview?.swatchColor) planSwatch.style.background = plan.preview.swatchColor;
        }
        const stepsKey = JSON.stringify([plan.planId, plan.revision, plan.steps, plan.pendingDestructiveStep]);
        if (planStepsEl && renderedSteps !== stepsKey) {
          renderedSteps = stepsKey;
          planStepsEl.innerHTML = '';
          const visibleSteps = isDestructiveStage && plan.pendingDestructiveStep
            ? [plan.pendingDestructiveStep]
            : plan.steps;
          for (const s of visibleSteps) {
            const li = document.createElement('li');
            const affected = s.toolId === 'scene.clear' && isDestructiveStage ? ' (' + plan.preview.affectedCount + ')' : '';
            li.textContent = `${s.summary}${affected}${s.requiresSeparateDestructive ? (en ? ' [destructive]' : ' [phá hủy]') : ''}`;
            planStepsEl.appendChild(li);
          }
        }
        if (planWarn) {
          const uiOnly = Boolean(isDestructiveStage && plan.pendingDestructiveStep?.requiresUiOnly);
          const target = plan.pendingDestructiveStep?.targetName;
          const prompt = isDestructiveStage ? (en ? 'Delete ' : 'Xóa ') + target : (en ? 'Confirm' : 'Xác nhận');
          const warnMsg = uiOnly || (isDestructiveStage && !target)
            ? (en ? 'Click to confirm deletion. Voice is disabled.' : 'Chỉ xác nhận xóa bằng nút bên dưới.')
            : !snap.muted && plan.challenge && plan.state.startsWith('AWAITING')
              ? (en ? 'Or say “' : 'Hoặc nói “') + prompt + ' ' + plan.challenge + '”' : '';
          planWarn.style.color = isDestructiveStage ? '#fca5a5' : '#b5d9ff';
          planWarn.hidden = !warnMsg;
          setTxt(planWarn, warnMsg);
        }
        const canAct = ['AWAITING_APPROVAL', 'AWAITING_DESTRUCTIVE_APPROVAL'].includes(plan.state);
        if (planConfirmBtn) {
          planConfirmBtn.disabled = !canAct;
          planConfirmBtn.className = `copilot-lv-btn ${isDestructiveStage ? 'danger' : 'primary'}`;
          setTxt(planConfirmBtn, isDestructiveStage ? (en ? 'Confirm Delete' : 'Xác nhận xóa') : (en ? 'Confirm Plan' : 'Xác nhận'));
        }
        if (planReviseBtn) {
          planReviseBtn.hidden = isDestructiveStage;
          planReviseBtn.disabled = !canAct;
          setTxt(planReviseBtn, en ? 'Revise' : 'Chỉnh sửa');
        }
        if (planCancelBtn) {
          planCancelBtn.disabled = !showPlan;
          setTxt(planCancelBtn, en ? 'Cancel' : 'Hủy');
        }
        if (canAct && (plan.expiresAt || plan.destructiveExpiresAt)) {
          updateTtlText();
          if (!countdownTimer) countdownTimer = setInterval(updateTtlText, 1000);
        } else {
          stopCountdown();
          if (planTtl) planTtl.textContent = '';
        }
      } else {
        stopCountdown();
      }
    }

    const interim = String(snap?.interimUserTranscript || '').trim();
    const lastUser = String(snap?.lastUserTranscript || '').trim();
    const lastBot = String(snap?.lastAssistantTranscript || '').trim();
    if (transcriptEl) {
      if (interim) {
        transcriptEl.hidden = false; transcriptEl.className = 'copilot-lv-transcript interim';
        transcriptEl.textContent = `${en ? 'You' : 'Bạn'}: ${interim}`;
      } else if (phase === 'speaking' && lastBot) {
        transcriptEl.hidden = false; transcriptEl.className = 'copilot-lv-transcript';
        transcriptEl.textContent = `AI: ${lastBot}`;
      } else if (lastUser) {
        transcriptEl.hidden = false; transcriptEl.className = 'copilot-lv-transcript';
        transcriptEl.textContent = `${en ? 'You' : 'Bạn'}: ${lastUser}`;
      } else {
        transcriptEl.hidden = true;
      }
    }

    setTxt(retryBtn, en ? 'Retry' : 'Thử lại');
    setTxt(keyBtn, en ? 'Set Gemini key' : 'Nhập khóa Gemini');
    setTxt(pttBtn, en ? 'Use PTT' : 'Dùng PTT');
    if (errBox && errText) {
      if (phase === 'error' && snap?.error?.message) {
        errBox.hidden = false;
        errText.textContent = snap.error.message;
        if (keyBtn) keyBtn.hidden = !['E_BYOK_KEY_MISSING', 'E_INVALID_BYOK_KEY', 'E_AUTH_FAILED', 'E_PROVIDER_AUTH', 'E_BYOK_REVOKED'].includes(snap.error.code);
      } else {
        errBox.hidden = true;
      }
    }

    const pendingApproval = Boolean(plan && ['AWAITING_APPROVAL', 'AWAITING_DESTRUCTIVE_APPROVAL'].includes(plan.state));
    const showCollapsedPill = active && phase !== 'error' && (panelMinimized || !panelVisible);
    pill.hidden = !showCollapsedPill;
    pill.classList.toggle('pending', pendingApproval);
    if (pillDot?.style) pillDot.style.background = pendingApproval ? '#f59e0b' : meta.color;
    if (pillText) {
      pillText.textContent = pendingApproval
        ? (en ? '⚠️ Live: Approval needed' : '⚠️ Live: Chờ xác nhận')
        : `🎙️ Live: ${en ? meta.label : meta.viLabel}`;
    }
  }

  function dispose() {
    closeShareComposer();
    stopCountdown();
    bar.remove();
    pill.remove();
  }

  return { render, dispose, closeShareComposer, validateShareSource, bar, pill };
}

/**
 * Track 4.8A Compact Live Voice Controls & Accessible Status Bar.
 * Matches Studio dark visual tokens without adding large modals, covering viewport gizmos/timeline,
 * or pulling React/UI frameworks into Track 4.
 * Always shows a visible active-mic pill when Copilot is minimized while Live Voice is running.
 */

const PHASE_META = Object.freeze({
  idle: { label: 'Ready', viLabel: 'Sẵn sàng', color: '#9ca3af' },
  connecting: { label: 'Connecting…', viLabel: 'Đang kết nối…', color: '#f59e0b' },
  listening: { label: 'Listening', viLabel: 'Đang nghe', color: '#10b981' },
  thinking: { label: 'Thinking…', viLabel: 'Đang suy nghĩ…', color: '#38bdf8' },
  speaking: { label: 'Speaking', viLabel: 'Đang trả lời', color: '#a78bfa' },
  working: { label: 'Inspecting…', viLabel: 'Đang kiểm tra…', color: '#f97316' },
  muted: { label: 'Muted', viLabel: 'Đã tắt mic', color: '#eab308' },
  reconnecting: { label: 'Reconnecting…', viLabel: 'Đang kết nối lại…', color: '#f59e0b' },
  error: { label: 'Error', viLabel: 'Lỗi', color: '#ef4444' },
});

export function injectVoiceControlStyles() {
  if (typeof document === 'undefined' || document.getElementById('wbs-live-voice-styles')) return;
  const style = document.createElement('style');
  style.id = 'wbs-live-voice-styles';
  style.textContent = `
    .copilot-live-voice-bar {
      display: flex;
      flex-direction: column;
      gap: 4px;
      padding: 6px 10px;
      background: #1b1e22;
      border-top: 1px solid #2e343a;
      border-bottom: 1px solid #2e343a;
      font-size: 11px;
      color: #d4d8dd;
      flex-shrink: 0;
    }
    .copilot-live-voice-bar[hidden] { display: none !important; }
    .copilot-lv-row {
      display: flex;
      align-items: center;
      gap: 6px;
      min-height: 24px;
      flex-wrap: wrap;
    }
    .copilot-lv-dot {
      width: 8px;
      height: 8px;
      border-radius: 50%;
      background: #9ca3af;
      flex-shrink: 0;
      box-shadow: 0 0 0 2px rgba(255,255,255,0.06);
    }
    .copilot-lv-status {
      font-weight: 600;
      white-space: nowrap;
    }
    .copilot-lv-meter {
      flex: 1 1 auto;
      height: 6px;
      min-width: 44px;
      background: #2b3036;
      border-radius: 999px;
      overflow: hidden;
    }
    .copilot-lv-meter-fill {
      height: 100%;
      width: 0%;
      background: linear-gradient(90deg, #10b981, #f59e0b);
      border-radius: 999px;
      transition: width 60ms linear;
    }
    .copilot-lv-badge {
      font-size: 9.5px;
      padding: 1px 5px;
      border-radius: 4px;
      background: rgba(56, 189, 248, 0.14);
      color: #7dd3fc;
      border: 1px solid rgba(56, 189, 248, 0.35);
      white-space: nowrap;
    }
    .copilot-lv-btn {
      background: #2a2f35;
      color: #e5e7eb;
      border: 1px solid #3f464e;
      border-radius: 4px;
      font-size: 10.5px;
      padding: 3px 6px;
      min-height: 24px;
      cursor: pointer;
      white-space: nowrap;
    }
    .copilot-lv-btn:focus-visible, .copilot-lv-collapsed-pill:focus-visible { outline: 2px solid #7dd3fc; }
    .copilot-lv-transcript[hidden] { display:none; }
    .copilot-lv-btn:hover { background: #384049; border-color: #e67e22; color: #fff; }
    .copilot-lv-btn:focus-visible { outline: 2px solid #9ed0ff; outline-offset: 1px; }
    .copilot-lv-btn.danger { background: rgba(185, 28, 28, 0.25); border-color: rgba(239, 68, 68, 0.55); color: #fca5a5; }
    .copilot-lv-btn.danger:hover { background: #b91c1c; color: #fff; }
    .copilot-lv-btn.active { background: rgba(234, 179, 8, 0.22); border-color: #eab308; color: #fde047; }
    .copilot-lv-transcript {
      font-size: 10.5px;
      color: #cbd5e1;
      line-height: 1.3;
      max-height: 36px;
      overflow: hidden;
      text-overflow: ellipsis;
      display: -webkit-box;
      -webkit-line-clamp: 2;
      -webkit-box-orient: vertical;
    }
    .copilot-lv-transcript.interim { color: #94a3b8; font-style: italic; }
    .copilot-lv-error {
      display: flex;
      align-items: center;
      flex-wrap: wrap;
      gap: 6px;
      font-size: 10.5px;
      color: #fca5a5;
      background: rgba(127, 29, 29, 0.35);
      border: 1px solid rgba(239, 68, 68, 0.4);
      border-radius: 4px;
      padding: 4px 6px;
    }
    .copilot-lv-error[hidden] { display: none !important; }
    .copilot-lv-collapsed-pill {
      position: absolute;
      left: 12px;
      bottom: 52px;
      z-index: 950;
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 4px 10px;
      background: rgba(24, 27, 31, 0.92);
      border: 1px solid #10b981;
      border-radius: 999px;
      color: #f3f4f6;
      font-size: 11px;
      cursor: pointer;
      box-shadow: 0 4px 14px rgba(0, 0, 0, 0.45);
    }
    .copilot-lv-collapsed-pill[hidden] { display: none !important; }
    .copilot-btn-live-active { color: #10b981 !important; }
  `;
  document.head.appendChild(style);
}

export function createVoiceControlsUI({ panel, viewportHost, handlers = {} }) {
  if (typeof document === 'undefined' || !panel) return null;
  injectVoiceControlStyles();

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
      <span class="copilot-lv-badge" id="copilot-lv-mode-badge" title="4.8A chỉ đọc dữ liệu scene, không chỉnh sửa cảnh">Live · Chỉ đọc</span>
      <div class="copilot-lv-meter" role="meter" aria-label="Microphone level" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0" id="copilot-lv-meter">
        <div class="copilot-lv-meter-fill" id="copilot-lv-meter-fill"></div>
      </div>
      <button type="button" class="copilot-lv-btn" id="copilot-lv-mute" aria-label="Mute or resume microphone" title="Tắt/Bật mic">Mute</button>
      <button type="button" class="copilot-lv-btn" id="copilot-lv-stop" aria-label="Stop current voice response" title="Dừng phản hồi lượt hiện tại">Stop</button>
      <button type="button" class="copilot-lv-btn danger" id="copilot-lv-end" aria-label="End live voice session" title="Kết thúc phiên Live Voice & giải phóng mic">End</button>
    </div>
    <div class="copilot-lv-transcript" id="copilot-lv-transcript" hidden></div>
    <div class="copilot-lv-error" id="copilot-lv-error" role="alert" hidden>
      <span id="copilot-lv-error-text"></span>
      <button type="button" class="copilot-lv-btn" id="copilot-lv-retry">Thử lại</button>
      <button type="button" class="copilot-lv-btn" id="copilot-lv-key">Cài BYOK</button>
      <button type="button" class="copilot-lv-btn" id="copilot-lv-ptt">Dùng PTT</button>
    </div>
  `;

  const inputArea = panel.querySelector('#copilot-input-area');
  if (inputArea && inputArea.parentNode === panel) {
    panel.insertBefore(bar, inputArea);
  } else {
    panel.appendChild(bar);
  }

  // Always-visible compact indicator when Copilot panel is minimized while Live Voice is active.
  const host = viewportHost || document.getElementById('viewport-canvas-host') || document.body;
  const pill = document.createElement('button');
  pill.type = 'button';
  pill.className = 'copilot-lv-collapsed-pill';
  pill.id = 'copilot-lv-collapsed-pill';
  pill.hidden = true;
  pill.setAttribute('aria-label', 'Live Voice active — click to open Copilot');
  pill.innerHTML = `<span class="copilot-lv-dot" id="copilot-lv-pill-dot" aria-hidden="true"></span><span id="copilot-lv-pill-text">Live Voice</span>`;
  host.appendChild(pill);

  const dot = bar.querySelector('#copilot-lv-dot');
  const statusEl = bar.querySelector('#copilot-lv-status');
  const meterEl = bar.querySelector('#copilot-lv-meter');
  const meterFill = bar.querySelector('#copilot-lv-meter-fill');
  const muteBtn = bar.querySelector('#copilot-lv-mute');
  const stopBtn = bar.querySelector('#copilot-lv-stop');
  const endBtn = bar.querySelector('#copilot-lv-end');
  const transcriptEl = bar.querySelector('#copilot-lv-transcript');
  const errBox = bar.querySelector('#copilot-lv-error');
  const errText = bar.querySelector('#copilot-lv-error-text');
  const retryBtn = bar.querySelector('#copilot-lv-retry');
  const keyBtn = bar.querySelector('#copilot-lv-key');
  const pttBtn = bar.querySelector('#copilot-lv-ptt');
  const pillDot = pill.querySelector('#copilot-lv-pill-dot');
  const pillText = pill.querySelector('#copilot-lv-pill-text');

  muteBtn?.addEventListener('click', () => handlers.onToggleMute?.());
  stopBtn?.addEventListener('click', () => handlers.onStopTurn?.());
  endBtn?.addEventListener('click', () => handlers.onEndSession?.());
  retryBtn?.addEventListener('click', () => handlers.onRetry?.());
  keyBtn?.addEventListener('click', () => handlers.onOpenSettings?.());
  pttBtn?.addEventListener('click', () => handlers.onSwitchPtt?.());
  pill?.addEventListener('click', () => handlers.onExpand?.());

  function render(snap, { panelMinimized = false, panelVisible = true } = {}) {
    const phase = snap?.phase || 'idle';
    const meta = PHASE_META[phase] || PHASE_META.idle;
    const active = phase !== 'idle';
    const en = snap?.lang === 'en-US';
    const label = (el, value) => {
      if (el && el.textContent !== value) el.textContent = value;
    };
    label(bar.querySelector('#copilot-lv-mode-badge'), en ? 'Live · Read only' : 'Live · Chỉ đọc');
    label(retryBtn, en ? 'Retry' : 'Thử lại');
    label(keyBtn, en ? 'Set Gemini key' : 'Nhập khóa Gemini');
    label(pttBtn, en ? 'Use PTT' : 'Dùng PTT');
    label(stopBtn, en ? 'Stop' : 'Dừng');
    bar.hidden = !active;
    if (dot?.style) dot.style.background = meta.color;
    label(statusEl, en ? meta.label : meta.viLabel);

    const rmsPct = Math.min(100, Math.round(Math.sqrt(Math.max(0, Number(snap?.rms) || 0)) * 180));
    if (meterFill?.style) meterFill.style.width = `${phase === 'muted' ? 0 : rmsPct}%`;
    if (meterEl) meterEl.setAttribute('aria-valuenow', String(phase === 'muted' ? 0 : rmsPct));

    if (muteBtn) {
      label(muteBtn, snap?.muted ? (en ? 'Resume' : 'Bật mic') : (en ? 'Mute' : 'Tắt mic'));
      muteBtn.setAttribute('aria-pressed', String(Boolean(snap?.muted)));
      muteBtn.classList.toggle('active', Boolean(snap?.muted));
      muteBtn.disabled = !['listening', 'thinking', 'speaking', 'working', 'muted'].includes(phase);
    }
    if (stopBtn) {
      stopBtn.disabled = !['thinking', 'speaking', 'working'].includes(phase);
    }
    if (endBtn) {
      label(endBtn, phase === 'error' ? (en ? 'Close' : 'Đóng') : (en ? 'End' : 'Kết thúc'));
    }

    const interim = String(snap?.interimUserTranscript || '').trim();
    const lastUser = String(snap?.lastUserTranscript || '').trim();
    const lastBot = String(snap?.lastAssistantTranscript || '').trim();
    if (transcriptEl) {
      if (interim) {
        transcriptEl.hidden = false;
        transcriptEl.className = 'copilot-lv-transcript interim';
        transcriptEl.textContent = `${en ? 'You' : 'Bạn'}: ${interim}`;
      } else if (phase === 'speaking' && lastBot) {
        transcriptEl.hidden = false;
        transcriptEl.className = 'copilot-lv-transcript';
        transcriptEl.textContent = `AI: ${lastBot}`;
      } else if (lastUser) {
        transcriptEl.hidden = false;
        transcriptEl.className = 'copilot-lv-transcript';
        transcriptEl.textContent = `${en ? 'You' : 'Bạn'}: ${lastUser}`;
      } else {
        transcriptEl.hidden = true;
      }
    }

    if (errBox && errText) {
      if (phase === 'error' && snap?.error?.message) {
        errBox.hidden = false;
        errText.textContent = snap.error.message;
        if (keyBtn) keyBtn.hidden = !['E_BYOK_KEY_MISSING', 'E_INVALID_BYOK_KEY', 'E_AUTH_FAILED', 'E_PROVIDER_AUTH', 'E_BYOK_REVOKED'].includes(snap.error.code);
      } else {
        errBox.hidden = true;
      }
    }

    const showCollapsedPill = active && phase !== 'error' && (panelMinimized || !panelVisible);
    pill.hidden = !showCollapsedPill;
    if (pillDot?.style) pillDot.style.background = meta.color;
    if (pillText) pillText.textContent = `🎙️ Live: ${snap?.lang === 'en-US' ? meta.label : meta.viLabel}`;
  }

  function dispose() {
    bar.remove();
    pill.remove();
  }

  return { render, dispose, bar, pill };
}

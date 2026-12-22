/**
 * Track 4.9B Native <dialog>.showModal() Annotation Overlay UI.
 * Reuses Studio's interaction-guard.js (`dialog[open]` automatically blocks blender-pro-keymap
 * capture-phase shortcuts including Ctrl+K, G/R/S/X, Delete, Tab, and number keys).
 * Features IME-safe Vietnamese callout input, pointer capture, exact letterbox/DPR coordinate mapping,
 * isolated Undo/Redo, focus restoration, and zero-leak disposal.
 */
import { isTextEntryTarget } from '../core/interaction-guard.js';
import {
  ANNOTATION_COLORS,
  MAX_CALLOUT_LABEL_LEN,
  clientPointToNormalized,
  composeAnnotatedImage,
  computeContainedImageRect,
  createAnnotationHistory,
  decodeDataUrlToImage,
  normalizeAnnotationItem,
  renderAnnotationsToContext,
} from './multimodal-annotation.js';

const TOOL_BUTTONS = [
  { id: 'arrow', key: '1', label: '↗ Mũi tên', title: 'Mũi tên chỉ điểm (1)' },
  { id: 'ellipse', key: '2', label: '◯ Khoanh', title: 'Khoanh tròn vùng lỗi (2)' },
  { id: 'rect', key: '3', label: '▭ Khung', title: 'Khung vùng chọn (3)' },
  { id: 'pen', key: '4', label: '✎ Vẽ tay', title: 'Nét vẽ tự do (4)' },
  { id: 'callout', key: '5', label: '① Ghim số', title: 'Ghim số thứ tự + nhãn ngắn (5)' },
];

function injectAnnotationStyles() {
  if (typeof document === 'undefined' || document.getElementById('wbs-annotation-styles')) return;
  const style = document.createElement('style');
  style.id = 'wbs-annotation-styles';
  style.textContent = `
    dialog.wbs-annotation-dialog {
      margin: auto; padding: 0; border: 1px solid #3b424d; border-radius: 10px;
      background: #171a1f; color: #e5e7eb; width: min(92vw, 960px); height: min(88vh, 700px);
      max-width: 96vw; max-height: 92vh; overflow: hidden; box-shadow: 0 24px 64px rgba(0,0,0,0.68);
      font-family: system-ui, -apple-system, sans-serif;
    }
    dialog.wbs-annotation-dialog[open] { display: flex; flex-direction: column; }
    dialog.wbs-annotation-dialog::backdrop { background: rgba(7, 10, 14, 0.72); backdrop-filter: blur(2px); }
    .wbs-ann-head, .wbs-ann-foot {
      display: flex; align-items: center; gap: 6px; padding: 8px 12px; flex-wrap: wrap;
      background: #1f242b; border-bottom: 1px solid #2f3640; font-size: 12px; flex-shrink: 0;
    }
    .wbs-ann-foot { border-bottom: none; border-top: 1px solid #2f3640; justify-content: space-between; }
    .wbs-ann-group { display: inline-flex; align-items: center; gap: 4px; }
    .wbs-ann-sep { width: 1px; height: 18px; background: #374151; margin: 0 3px; }
    .wbs-ann-btn {
      background: #2a3038; color: #e5e7eb; border: 1px solid #3f4752; border-radius: 5px;
      padding: 4px 8px; font-size: 11.5px; cursor: pointer; min-height: 26px; white-space: nowrap;
    }
    .wbs-ann-btn:hover:not(:disabled) { background: #37404c; border-color: #f59e0b; color: #fff; }
    .wbs-ann-btn.active { background: rgba(245,158,11,0.24); border-color: #f59e0b; color: #fde68a; font-weight: 600; }
    .wbs-ann-btn.primary { background: #059669; border-color: #10b981; color: #fff; font-weight: 600; }
    .wbs-ann-btn.primary:hover:not(:disabled) { background: #10b981; }
    .wbs-ann-btn:disabled { opacity: 0.45; cursor: not-allowed; }
    .wbs-ann-swatch {
      width: 18px; height: 18px; border-radius: 50%; border: 2px solid transparent; cursor: pointer; padding: 0;
    }
    .wbs-ann-swatch.active { border-color: #fff; box-shadow: 0 0 0 1px #0f172a; }
    .wbs-ann-stage {
      position: relative; flex: 1 1 auto; min-height: 220px; background: #0f1216;
      display: flex; align-items: center; justify-content: center; overflow: hidden; touch-action: none;
    }
    .wbs-ann-canvas { width: 100%; height: 100%; display: block; cursor: crosshair; }
    .wbs-ann-callout-bar {
      position: absolute; left: 50%; bottom: 12px; transform: translateX(-50%);
      display: flex; align-items: center; gap: 6px; padding: 6px 10px;
      background: rgba(20, 24, 31, 0.96); border: 1px solid #f59e0b; border-radius: 8px;
      box-shadow: 0 8px 24px rgba(0,0,0,0.55); z-index: 4;
    }
    .wbs-ann-callout-bar[hidden] { display: none !important; }
    .wbs-ann-callout-input {
      width: 210px; background: #111418; color: #f8fafc; border: 1px solid #475569;
      border-radius: 4px; padding: 4px 8px; font-size: 12px;
    }
    .wbs-ann-hint { color: #94a3b8; font-size: 11px; }
    .wbs-ann-error { color: #fca5a5; font-size: 11px; }
  `;
  document.head.appendChild(style);
}

export function openAnnotationOverlay({
  item,
  originalDataUrl = null,
  baseItem = item,
  resolveFocus = null,
  initialAnnotations = [],
  host = null,
  returnFocusEl = null,
  maxDim = 1280,
  maxDataUrlBytes = 420_000,
  onApply = null,
  onCancel = null,
} = {}) {
  if (typeof document === 'undefined' || !item) return null;
  injectAnnotationStyles();

  const srcUrl = originalDataUrl || item.dataUrl;
  const prevFocused = returnFocusEl || (document.activeElement instanceof HTMLElement ? document.activeElement : null);
  const history = createAnnotationHistory(initialAnnotations);
  let activeTool = 'arrow';
  let activeColor = ANNOTATION_COLORS[0];
  let activeWidthKey = 'medium';
  let sourceImg = null;
  let imgRect = { x: 0, y: 0, width: 1, height: 1, scale: 1 };
  let draftStroke = null;
  let activePointerId = null;
  let pendingCalloutPt = null;
  let closed = false;
  let applying = false;

  const dialog = document.createElement('dialog');
  dialog.className = 'wbs-annotation-dialog';
  dialog.setAttribute('aria-label', 'Chú thích ảnh cho AI Copilot');
  dialog.innerHTML = `
    <div class="wbs-ann-head">
      <div class="wbs-ann-group" data-group="tools">
        ${TOOL_BUTTONS.map((t) => `<button type="button" class="wbs-ann-btn${t.id === 'arrow' ? ' active' : ''}" data-tool="${t.id}" title="${t.title}">${t.label}</button>`).join('')}
      </div>
      <span class="wbs-ann-sep" aria-hidden="true"></span>
      <div class="wbs-ann-group" data-group="colors">
        ${ANNOTATION_COLORS.map((c, idx) => `<button type="button" class="wbs-ann-swatch${idx === 0 ? ' active' : ''}" data-color="${c}" style="background:${c};" aria-label="Màu ${c}" title="${c}"></button>`).join('')}
      </div>
      <span class="wbs-ann-sep" aria-hidden="true"></span>
      <div class="wbs-ann-group" data-group="widths">
        <button type="button" class="wbs-ann-btn" data-width="thin" title="Nét mảnh">S</button>
        <button type="button" class="wbs-ann-btn active" data-width="medium" title="Nét vừa">M</button>
        <button type="button" class="wbs-ann-btn" data-width="thick" title="Nét dày">L</button>
      </div>
      <span class="wbs-ann-sep" aria-hidden="true"></span>
      <div class="wbs-ann-group">
        <button type="button" class="wbs-ann-btn" data-act="undo" disabled title="Hoàn tác nét vẽ (Ctrl+Z)">↩ Undo</button>
        <button type="button" class="wbs-ann-btn" data-act="redo" disabled title="Làm lại nét vẽ (Ctrl+Y)">↪ Redo</button>
        <button type="button" class="wbs-ann-btn" data-act="clear" disabled title="Xóa toàn bộ nét vẽ">Xóa hết</button>
      </div>
    </div>
    <div class="wbs-ann-stage">
      <canvas class="wbs-ann-canvas"></canvas>
      <div class="wbs-ann-callout-bar" hidden>
        <span class="wbs-ann-callout-num">#1</span>
        <input type="text" class="wbs-ann-callout-input" maxlength="${MAX_CALLOUT_LABEL_LEN}" placeholder="Nhãn ngắn (tùy chọn, VD: bo góc 2cm)..." />
        <button type="button" class="wbs-ann-btn primary" data-callout="ok">Đặt ghim</button>
        <button type="button" class="wbs-ann-btn" data-callout="cancel">Hủy</button>
      </div>
    </div>
    <div class="wbs-ann-foot">
      <span class="wbs-ann-hint">Phím 1–5 chọn công cụ · Ctrl+Z hoàn tác nét · Esc hủy · Ảnh gốc được giữ nguyên</span>
      <span class="wbs-ann-error" hidden></span>
      <div class="wbs-ann-group">
        <button type="button" class="wbs-ann-btn" data-act="cancel">Hủy</button>
        <button type="button" class="wbs-ann-btn primary" data-act="apply">Áp dụng chú thích</button>
      </div>
    </div>
  `;

  (host || document.body).appendChild(dialog);
  const stageEl = dialog.querySelector('.wbs-ann-stage');
  const canvas = dialog.querySelector('.wbs-ann-canvas');
  const undoBtn = dialog.querySelector('[data-act="undo"]');
  const redoBtn = dialog.querySelector('[data-act="redo"]');
  const clearBtn = dialog.querySelector('[data-act="clear"]');
  const cancelBtn = dialog.querySelector('[data-act="cancel"]');
  const applyBtn = dialog.querySelector('[data-act="apply"]');
  const errEl = dialog.querySelector('.wbs-ann-error');
  const calloutBar = dialog.querySelector('.wbs-ann-callout-bar');
  const calloutNumEl = dialog.querySelector('.wbs-ann-callout-num');
  const calloutInput = dialog.querySelector('.wbs-ann-callout-input');
  const calloutOkBtn = dialog.querySelector('[data-callout="ok"]');
  const calloutCancelBtn = dialog.querySelector('[data-callout="cancel"]');

  const setError = (msg) => {
    if (!errEl) return;
    errEl.hidden = !msg;
    errEl.textContent = msg || '';
  };

  const syncButtons = () => {
    dialog.querySelectorAll('[data-tool]').forEach((b) => b.classList.toggle('active', b.getAttribute('data-tool') === activeTool));
    dialog.querySelectorAll('[data-color]').forEach((b) => b.classList.toggle('active', b.getAttribute('data-color') === activeColor));
    dialog.querySelectorAll('[data-width]').forEach((b) => b.classList.toggle('active', b.getAttribute('data-width') === activeWidthKey));
    if (undoBtn) undoBtn.disabled = applying || !history.canUndo();
    if (redoBtn) redoBtn.disabled = applying || !history.canRedo();
    if (clearBtn) clearBtn.disabled = applying || history.getCount() === 0;
    if (applyBtn) applyBtn.disabled = applying || !sourceImg;
    if (cancelBtn) cancelBtn.disabled = applying;
  };

  const redraw = () => {
    if (closed || !canvas) return;
    const rect = stageEl.getBoundingClientRect();
    const cssW = Math.max(1, Math.round(rect.width || 640));
    const cssH = Math.max(1, Math.round(rect.height || 400));
    const dpr = Math.min(2, Number(window.devicePixelRatio) || 1);
    const pxW = Math.round(cssW * dpr);
    const pxH = Math.round(cssH * dpr);
    if (canvas.width !== pxW || canvas.height !== pxH) {
      canvas.width = pxW;
      canvas.height = pxH;
    }
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, cssW, cssH);
    if (!sourceImg) return;
    imgRect = computeContainedImageRect(cssW, cssH, sourceImg.naturalWidth || sourceImg.width, sourceImg.naturalHeight || sourceImg.height);
    ctx.drawImage(sourceImg, imgRect.x, imgRect.y, imgRect.width, imgRect.height);
    const list = history.getAnnotations();
    if (draftStroke) {
      const previewItem = normalizeAnnotationItem(draftStroke, history.nextCalloutNumber());
      if (previewItem) list.push(previewItem);
    }
    renderAnnotationsToContext(ctx, imgRect.width, imgRect.height, list, { offsetX: imgRect.x, offsetY: imgRect.y });
  };

  const hideCalloutInput = () => {
    pendingCalloutPt = null;
    if (calloutBar) calloutBar.hidden = true;
    if (calloutInput) calloutInput.value = '';
  };

  const commitCalloutInput = () => {
    if (!pendingCalloutPt) return;
    const res = history.push({
      tool: 'callout',
      color: activeColor,
      widthKey: activeWidthKey,
      x: pendingCalloutPt.x,
      y: pendingCalloutPt.y,
      number: history.nextCalloutNumber(),
      label: calloutInput?.value || '',
    });
    hideCalloutInput();
    if (!res.ok && res.message) setError(res.message);
    else setError('');
    syncButtons();
    redraw();
  };

  const releaseActivePointer = () => {
    if (activePointerId !== null) {
      try { canvas?.releasePointerCapture?.(activePointerId); } catch (_) {}
      activePointerId = null;
    }
    draftStroke = null;
  };

  const onPointerDown = (e) => {
    if (closed || applying || !sourceImg || e.button !== 0) return;
    setError('');
    const pt = clientPointToNormalized(e.clientX, e.clientY, canvas.getBoundingClientRect(), imgRect);
    if (activeTool === 'callout') {
      pendingCalloutPt = pt;
      if (calloutNumEl) calloutNumEl.textContent = `#${history.nextCalloutNumber()}`;
      if (calloutBar) calloutBar.hidden = false;
      if (calloutInput) { calloutInput.value = ''; calloutInput.focus(); }
      return;
    }
    hideCalloutInput();
    activePointerId = e.pointerId;
    try { canvas.setPointerCapture?.(e.pointerId); } catch (_) {}
    draftStroke = activeTool === 'pen'
      ? { tool: 'pen', color: activeColor, widthKey: activeWidthKey, points: [pt] }
      : { tool: activeTool, color: activeColor, widthKey: activeWidthKey, x1: pt.x, y1: pt.y, x2: pt.x, y2: pt.y };
    redraw();
  };

  const onPointerMove = (e) => {
    if (closed || !draftStroke || activePointerId !== e.pointerId) return;
    const pt = clientPointToNormalized(e.clientX, e.clientY, canvas.getBoundingClientRect(), imgRect);
    if (draftStroke.tool === 'pen') draftStroke.points.push(pt);
    else { draftStroke.x2 = pt.x; draftStroke.y2 = pt.y; }
    redraw();
  };

  const onPointerUp = (e) => {
    if (closed || !draftStroke || activePointerId !== e.pointerId) return;
    const finished = draftStroke;
    releaseActivePointer();
    const res = history.push(finished);
    if (!res.ok && res.message) setError(res.message);
    syncButtons();
    redraw();
  };

  const onPointerCancel = () => {
    releaseActivePointer();
    redraw();
  };

  const onDialogClick = (e) => {
    const btn = e.target?.closest?.('button');
    if (!btn) return;
    const tool = btn.getAttribute('data-tool');
    if (tool) { activeTool = tool; hideCalloutInput(); syncButtons(); return; }
    const color = btn.getAttribute('data-color');
    if (color) { activeColor = color; syncButtons(); return; }
    const width = btn.getAttribute('data-width');
    if (width) { activeWidthKey = width; syncButtons(); return; }
    const callAct = btn.getAttribute('data-callout');
    if (callAct === 'ok') { commitCalloutInput(); return; }
    if (callAct === 'cancel') { hideCalloutInput(); return; }
    const act = btn.getAttribute('data-act');
    if (act === 'undo') { history.undo(); syncButtons(); redraw(); }
    else if (act === 'redo') { history.redo(); syncButtons(); redraw(); }
    else if (act === 'clear') { history.clear(); syncButtons(); redraw(); }
    else if (act === 'cancel') { closeOverlay(true); }
    else if (act === 'apply') { void handleApply(); }
  };

  const onKeyDown = (e) => {
    if (closed) return;
    // Never hijack active IME composition (e.g., Vietnamese Telex/VNI)
    if (e.isComposing || e.keyCode === 229) return;

    const inTextInput = isTextEntryTarget(e.target);
    if (inTextInput) {
      if (e.key === 'Enter') {
        e.preventDefault();
        e.stopPropagation();
        commitCalloutInput();
      } else if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        hideCalloutInput();
      }
      return;
    }

    const lower = String(e.key || '').toLowerCase();
    const mod = e.ctrlKey || e.metaKey;
    if (mod && lower === 'z' && !e.shiftKey) {
      e.preventDefault();
      e.stopPropagation();
      if (history.undo()) { syncButtons(); redraw(); }
      return;
    }
    if ((mod && lower === 'y') || (mod && e.shiftKey && lower === 'z')) {
      e.preventDefault();
      e.stopPropagation();
      if (history.redo()) { syncButtons(); redraw(); }
      return;
    }
    if (mod && lower === 'k') {
      e.preventDefault();
      e.stopPropagation();
      return;
    }
    if (!mod && !e.altKey) {
      const matchedTool = TOOL_BUTTONS.find((t) => t.key === e.key);
      if (matchedTool) {
        e.preventDefault();
        e.stopPropagation();
        activeTool = matchedTool.id;
        hideCalloutInput();
        syncButtons();
        return;
      }
    }
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      if (draftStroke) { releaseActivePointer(); redraw(); }
      else if (pendingCalloutPt) { hideCalloutInput(); }
      else { closeOverlay(true); }
    }
  };

  const onDialogCancel = (e) => {
    e.preventDefault();
    if (draftStroke) { releaseActivePointer(); redraw(); return; }
    if (pendingCalloutPt) { hideCalloutInput(); return; }
    closeOverlay(true);
  };

  let resizeObserver = null;
  if (typeof ResizeObserver === 'function' && stageEl) {
    resizeObserver = new ResizeObserver(() => redraw());
    resizeObserver.observe(stageEl);
  }
  const onWinResize = () => redraw();

  async function handleApply() {
    if (closed || applying || !sourceImg) return;
    applying = true;
    syncButtons();
    setError('');
    try {
      const annotations = history.getAnnotations();
      const annotatedItem = annotations.length > 0
        ? composeAnnotatedImage(sourceImg, annotations, {
          name: item.name,
          role: item.role,
          source: item.source || 'annotated',
          maxDim,
          maxDataUrlBytes,
          existingId: item.id,
          extraMeta: {
            ...(item.camera ? { camera: item.camera } : {}),
            ...(item.sceneObjectId ? { sceneObjectId: item.sceneObjectId } : {}),
          },
        })
        : { ...baseItem, dataUrl: srcUrl, annotationSummary: null };
      if (closed) return;
      const accepted = await onApply?.({
        annotations,
        annotatedItem,
        originalDataUrl: srcUrl,
      });
      if (accepted === false) {
        applying = false;
        syncButtons();
        return;
      }
      closeOverlay(false);
    } catch (err) {
      applying = false;
      setError(err?.message || 'Không thể áp dụng chú thích lên ảnh.');
      syncButtons();
    }
  }

  function closeOverlay(notifyCancel = false) {
    if (closed) return;
    closed = true;
    releaseActivePointer();
    hideCalloutInput();
    if (resizeObserver) { try { resizeObserver.disconnect(); } catch (_) {} resizeObserver = null; }
    window.removeEventListener('resize', onWinResize);
    canvas?.removeEventListener('pointerdown', onPointerDown);
    canvas?.removeEventListener('pointermove', onPointerMove);
    canvas?.removeEventListener('pointerup', onPointerUp);
    canvas?.removeEventListener('pointercancel', onPointerCancel);
    dialog.removeEventListener('click', onDialogClick);
    dialog.removeEventListener('keydown', onKeyDown);
    dialog.removeEventListener('cancel', onDialogCancel);
    try { if (canvas) { canvas.width = 0; canvas.height = 0; } } catch (_) {}
    sourceImg = null;
    try { if (dialog.open) dialog.close(); } catch (_) {}
    dialog.remove();
    const target = prevFocused?.isConnected ? prevFocused : resolveFocus?.();
    if (target) {
      try { target.focus(); } catch (_) {}
    }
    if (notifyCancel) onCancel?.();
  }

  canvas.addEventListener('pointerdown', onPointerDown);
  canvas.addEventListener('pointermove', onPointerMove);
  canvas.addEventListener('pointerup', onPointerUp);
  canvas.addEventListener('pointercancel', onPointerCancel);
  dialog.addEventListener('click', onDialogClick);
  dialog.addEventListener('keydown', onKeyDown);
  dialog.addEventListener('cancel', onDialogCancel);
  window.addEventListener('resize', onWinResize);

  if (typeof dialog.showModal === 'function') dialog.showModal();
  else dialog.setAttribute('open', '');
  syncButtons();

  decodeDataUrlToImage(srcUrl)
    .then((img) => {
      if (closed) return;
      sourceImg = img;
      syncButtons();
      redraw();
    })
    .catch((err) => {
      if (closed) return;
      setError(err?.message || 'Không thể tải ảnh vào trình chú thích.');
      syncButtons();
    });

  return {
    dialog,
    isOpen: () => !closed,
    getHistory: () => history,
    close: () => closeOverlay(true),
    dispose: () => closeOverlay(false),
  };
}

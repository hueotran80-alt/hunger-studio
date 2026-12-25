import {keepTabInside} from './shell-focus.js';
/**
 * @file history-panel.js
 * @description Unified Undo History modal (#hunger-history-modal) with domain filters,
 * memory footprint meter, non-linear jumpTo() step selection, and live SceneManager sync.
 */

import { iconSvg } from './icons.js';
import { escapeHtml } from '../core/escape-html.js';
import { UnifiedHistoryBus } from '../core/history-bus.js';

const DOMAIN_FILTERS = Object.freeze([
  { id: 'all', label: 'All' },
  { id: 'object', label: 'Object' },
  { id: 'edit', label: 'Edit' },
  { id: 'sculpt', label: 'Sculpt' },
  { id: 'paint', label: 'Paint' },
  { id: 'timeline', label: 'Timeline' },
  { id: 'material', label: 'Material' },
  { id: 'physics', label: 'Physics' },
]);

const DOMAIN_LABELS = Object.freeze({
  object: 'Object',
  edit: 'Edit',
  sculpt: 'Sculpt',
  paint: 'Paint',
  timeline: 'Timeline',
  material: 'Material',
  physics: 'Physics',
  system: 'System',
});

function formatTimeHMS(timestamp) {
  const d = new Date(Number(timestamp) || Date.now());
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const ss = String(d.getSeconds()).padStart(2, '0');
  return `${hh}:${mm}:${ss}`;
}

function formatBytes(bytes) {
  const b = Math.max(0, Number(bytes) || 0);
  if (b < 1024) return `${Math.round(b)} B`;
  if (b < 1024 * 1024) return `${(b / 1024).toFixed(1)} KB`;
  return `${(b / (1024 * 1024)).toFixed(2)} MB`;
}

function ensureStyles() {
  if (typeof document === 'undefined') return;
  if (document.getElementById('hunger-history-styles')) return;
  const style = document.createElement('style');
  style.id = 'hunger-history-styles';
  style.textContent = `
    .hunger-history-backdrop {
      position: fixed;
      inset: 0;
      z-index: var(--z-modal);
      display: flex;
      align-items: center;
      justify-content: center;
      padding: clamp(12px, 2.5dvh, 28px) clamp(12px, 2.5dvw, 28px);
      background: var(--backdrop-scrim, rgba(10, 12, 16, 0.68));

    }
    .hunger-history-backdrop[hidden] {
      display: none !important;
    }
    .hunger-history-dialog {
      width: min(680px, 100%);
      max-height: min(82dvh, 720px);
      display: flex;
      flex-direction: column;
      background: var(--surface-0, #1d2025);
      color: var(--text-primary, #eceff4);
      border: 1px solid var(--border-strong, #3e4553);
      border-radius: 10px;
      box-shadow: var(--shadow-modal, 0 18px 48px rgba(0, 0, 0, 0.62));
      overflow: hidden;
      font-family: inherit;
    }
    .hunger-history-header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      padding: 12px 16px;
      background: var(--surface-1, #23272e);
      border-bottom: 1px solid var(--border-base, #2d323c);
    }
    .hunger-history-title-wrap {
      display: flex;
      align-items: center;
      gap: 8px;
      min-width: 0;
    }
    .hunger-history-title {
      margin: 0;
      font-size: 14px;
      font-weight: 600;
      color: var(--text-primary, #eceff4);
      letter-spacing: 0.01em;
    }
    .hunger-history-count-badge {
      padding: 2px 7px;
      border-radius: 999px;
      background: var(--surface-2, #2b3039);
      border: 1px solid var(--border-base, #2d323c);
      color: var(--text-secondary, #a2abb9);
      font-size: 11px;
      font-weight: 600;
      font-variant-numeric: tabular-nums;
    }
    .hunger-history-close {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 28px;
      height: 28px;
      border: 1px solid transparent;
      border-radius: 6px;
      background: transparent;
      color: var(--text-secondary, #a2abb9);
      cursor: pointer;
    }
    .hunger-history-close:hover {
      background: var(--surface-2, #2b3039);
      color: var(--text-primary, #eceff4);
    }
    .hunger-history-close:focus-visible {
      outline: none;
      box-shadow: var(--focus-ring, 0 0 0 2px var(--accent-primary, #d97706));
    }
    .hunger-history-filters {
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
      padding: 10px 16px;
      background: var(--surface-0, #1d2025);
      border-bottom: 1px solid var(--border-base, #2d323c);
    }
    .hunger-history-pill {
      padding: 4px 10px;
      border-radius: 999px;
      border: 1px solid var(--border-base, #2d323c);
      background: var(--surface-1, #23272e);
      color: var(--text-secondary, #a2abb9);
      font-size: 11px;
      font-weight: 500;
      cursor: pointer;
      transition: background 0.12s ease, border-color 0.12s ease, color 0.12s ease;
    }
    .hunger-history-pill:hover {
      background: var(--surface-2, #2b3039);
      color: var(--text-primary, #eceff4);
    }
    .hunger-history-pill.active {
      background: var(--accent-primary, #d97706);
      border-color: var(--accent-primary, #d97706);
      color: var(--text-on-accent, #ffffff);
      font-weight: 600;
    }
    .hunger-history-pill:focus-visible {
      outline: none;
      box-shadow: var(--focus-ring, 0 0 0 2px var(--accent-primary, #d97706));
    }
    .hunger-history-memory {
      display: flex;
      flex-direction: column;
      gap: 6px;
      padding: 9px 16px;
      background: var(--surface-1, #23272e);
      border-bottom: 1px solid var(--border-base, #2d323c);
    }
    .hunger-history-memory-meta {
      display: flex;
      align-items: center;
      justify-content: space-between;
      font-size: 11px;
      color: var(--text-secondary, #a2abb9);
      font-variant-numeric: tabular-nums;
    }
    .hunger-history-memory-track {
      width: 100%;
      height: 5px;
      border-radius: 999px;
      background: var(--surface-input, #16181d);
      border: 1px solid var(--border-dark, #121418);
      overflow: hidden;
    }
    .hunger-history-memory-fill {
      height: 100%;
      border-radius: 999px;
      background: var(--accent-primary, #d97706);
      transition: width 0.16s ease, background-color 0.16s ease;
    }
    .hunger-history-memory-fill.is-warn {
      background: var(--semantic-warn, #f59e0b);
    }
    .hunger-history-memory-fill.is-danger {
      background: var(--semantic-danger, #ef4444);
    }
    .hunger-history-list {
      flex: 1 1 auto;
      min-height: 200px;
      overflow-y: auto;
      padding: 8px;
      display: flex;
      flex-direction: column;
      gap: 3px;
      background: var(--surface-canvas, #181a1e);
    }
    .hunger-history-row {
      width: 100%;
      display: grid;
      grid-template-columns: 32px 68px minmax(0, 1fr) 64px 66px;
      align-items: center;
      gap: 8px;
      padding: 7px 10px;
      border-radius: 6px;
      border: 1px solid transparent;
      background: var(--surface-1, #23272e);
      color: var(--text-primary, #eceff4);
      text-align: left;
      font-size: 12px;
      cursor: pointer;
    }
    .hunger-history-row:hover {
      background: var(--surface-2, #2b3039);
      border-color: var(--border-base, #2d323c);
    }
    .hunger-history-row:focus-visible {
      outline: none;
      box-shadow: var(--focus-ring, 0 0 0 2px var(--accent-primary, #d97706));
    }
    .hunger-history-row.is-current {
      background: var(--surface-2, #2b3039);
      border-color: var(--accent-primary, #d97706);
    }
    .hunger-history-row.is-redo {
      opacity: 0.52;
      background: var(--surface-0, #1d2025);
    }
    .hunger-history-row.is-redo:hover {
      opacity: 0.85;
    }
    .hunger-history-idx {
      color: var(--text-muted, #96a0b0);
      font-size: 11px;
      font-variant-numeric: tabular-nums;
      text-align: right;
    }
    .hunger-history-domain {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      padding: 2px 6px;
      border-radius: 4px;
      font-size: 10px;
      font-weight: 600;
      letter-spacing: 0.02em;
      text-transform: uppercase;
      background: var(--surface-3, #343a46);
      color: var(--text-secondary, #a2abb9);
      border: 1px solid var(--border-base, #2d323c);
    }
    .hunger-history-domain[data-domain="paint"] {
      background: var(--semantic-info-bg, rgba(56, 189, 248, 0.12));
      border-color: var(--semantic-info-border, rgba(56, 189, 248, 0.34));
      color: var(--semantic-info, #38bdf8);
    }
    .hunger-history-domain[data-domain="sculpt"] {
      background: var(--semantic-warn-bg, rgba(245, 158, 11, 0.14));
      border-color: var(--semantic-warn-border, rgba(245, 158, 11, 0.36));
      color: var(--semantic-warn, #f59e0b);
    }
    .hunger-history-domain[data-domain="edit"] {
      background: var(--semantic-ok-bg, rgba(16, 185, 129, 0.14));
      border-color: var(--semantic-ok-border, rgba(16, 185, 129, 0.36));
      color: var(--semantic-ok, #10b981);
    }
    .hunger-history-desc {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      font-weight: 500;
    }
    .hunger-history-time,
    .hunger-history-size {
      color: var(--text-muted, #96a0b0);
      font-size: 11px;
      text-align: right;
      font-variant-numeric: tabular-nums;
    }
    .hunger-history-empty {
      padding: 28px 16px;
      text-align: center;
      font-size: 12px;
      color: var(--text-muted, #96a0b0);
    }
    .hunger-history-footer {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      padding: 10px 16px;
      background: var(--surface-1, #23272e);
      border-top: 1px solid var(--border-base, #2d323c);
    }
    .hunger-history-footer-group {
      display: flex;
      align-items: center;
      gap: 8px;
    }
    .hunger-history-btn {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 6px 12px;
      border-radius: 6px;
      border: 1px solid var(--border-base, #2d323c);
      background: var(--surface-2, #2b3039);
      color: var(--text-primary, #eceff4);
      font-size: 12px;
      font-weight: 500;
      cursor: pointer;
    }
    .hunger-history-btn:hover:not(:disabled) {
      background: var(--surface-3, #343a46);
      border-color: var(--border-strong, #3e4553);
    }
    .hunger-history-btn:disabled {
      opacity: 0.45;
      cursor: not-allowed;
    }
    .hunger-history-btn.primary {
      background: var(--accent-primary, #d97706);
      border-color: var(--accent-primary, #d97706);
      color: var(--text-on-accent, #ffffff);
      font-weight: 600;
    }
    .hunger-history-btn.primary:hover:not(:disabled) {
      background: var(--accent-hover, #ea8a1a);
    }
    .hunger-history-btn.danger:hover:not(:disabled) {
      background: var(--semantic-danger-bg, rgba(239, 68, 68, 0.14));
      border-color: var(--semantic-danger-border, rgba(239, 68, 68, 0.36));
      color: var(--semantic-danger, #ef4444);
    }
    .hunger-history-btn:focus-visible {
      outline: none;
      box-shadow: var(--focus-ring, 0 0 0 2px var(--accent-primary, #d97706));
    }
  `;
  document.head.appendChild(style);
}

export class HistoryPanelUI {
  /**
   * @param {{ historyBus?: UnifiedHistoryBus|null, sceneManager?: Object|null, app?: Object|null }} [options]
   */
  constructor({ historyBus = null, sceneManager = null, app = null } = {}) {
    this.sceneManager = sceneManager || historyBus?.sceneManager || null;
    this._ownsBus = false;
    if (historyBus) {
      this.historyBus = historyBus;
    } else if (this.sceneManager) {
      this.historyBus = new UnifiedHistoryBus(this.sceneManager);
      this._ownsBus = true;
    } else {
      this.historyBus = null;
    }
    this.app = app || null;

    this.activeDomain = 'all';
    this._modal = null;
    this._previousFocus = null;
    this._unsubHistory = null;
    this._onWindowKeyDown = this._onWindowKeyDown.bind(this);
    this._onModalClick = this._onModalClick.bind(this);

    if (this.sceneManager && typeof this.sceneManager.on === 'function') {
      this._unsubHistory = this.sceneManager.on('historyChanged', () => {
        if (this.isOpen()) this.render();
      });
    }
  }

  isOpen() {
    return Boolean(this._modal && !this._modal.hasAttribute('hidden'));
  }

  open() {
    if (typeof document === 'undefined') return;
    ensureStyles();
    if (!this._modal) {
      this._modal = this._createModal();
      document.body.appendChild(this._modal);
    }
    this._previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    this._modal.removeAttribute('hidden');
    this.render();
    window.addEventListener('keydown', this._onWindowKeyDown, true);
    const closeBtn = this._modal.querySelector('#hunger-history-close');
    closeBtn?.focus?.();
  }

  close() {
    if (!this._modal) return;
    this._modal.setAttribute('hidden', '');
    if (typeof window !== 'undefined') {
      window.removeEventListener('keydown', this._onWindowKeyDown, true);
    }
    if (this._previousFocus && typeof this._previousFocus.focus === 'function') {
      try { this._previousFocus.focus(); } catch (_) {}
    }
    this._previousFocus = null;
  }

  toggle() {
    if (this.isOpen()) this.close();
    else this.open();
  }

  _createModal() {
    const backdrop = document.createElement('div');
    keepTabInside(backdrop);
    backdrop.id = 'hunger-history-modal';
    backdrop.className = 'hunger-history-backdrop';
    backdrop.setAttribute('role', 'dialog');
    backdrop.setAttribute('aria-modal', 'true');
    backdrop.setAttribute('aria-labelledby', 'hunger-history-title');
    backdrop.setAttribute('hidden', '');

    backdrop.addEventListener('pointerdown', (e) => {
      if (e.target === backdrop) this.close();
    });
    backdrop.addEventListener('click', this._onModalClick);

    backdrop.innerHTML = '<div class="hunger-history-dialog"></div>';
    return backdrop;
  }

  _onWindowKeyDown(e) {
    if (!this.isOpen()) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopImmediatePropagation();
      this.close();
    }
  }

  _onModalClick(e) {
    const target = e.target instanceof Element ? e.target : null;
    if (!target) return;

    if (target.closest('#hunger-history-close') || target.closest('#hunger-history-done')) {
      this.close();
      return;
    }

    const filterBtn = target.closest('[data-history-domain]');
    if (filterBtn) {
      this.activeDomain = filterBtn.getAttribute('data-history-domain') || 'all';
      this.render();
      return;
    }

    const row = target.closest('[data-history-index]');
    if (row) {
      const rowIndex = Number(row.getAttribute('data-history-index'));
      if (Number.isFinite(rowIndex)) {
        this._jumpTo(rowIndex);
      }
      return;
    }

    if (target.closest('#hunger-history-undo')) {
      if (typeof this.sceneManager?.undo === 'function') {
        this.sceneManager.undo();
      } else {
        const snap = this._getSnapshot();
        this._jumpTo(Math.max(0, snap.currentIndex - 1));
      }
      return;
    }

    if (target.closest('#hunger-history-redo')) {
      if (typeof this.sceneManager?.redo === 'function') {
        this.sceneManager.redo();
      } else {
        const snap = this._getSnapshot();
        this._jumpTo(snap.currentIndex + 1);
      }
      return;
    }

    if (target.closest('#hunger-history-clear')) {
      if (this.historyBus) {
        this.historyBus.clearHistory();
      } else {
        this.sceneManager?.clearHistory?.();
      }
      this.render();
    }
  }

  _jumpTo(rowIndex) {
    if (this.historyBus) {
      this.historyBus.jumpTo(rowIndex);
    }
    this.render();
  }

  _getSnapshot() {
    if (this.historyBus) {
      return this.historyBus.getSnapshot();
    }
    return {
      items: [
        {
          index: 0,
          historyId: 0,
          domain: 'system',
          description: 'Initial Scene',
          timestamp: Date.now(),
          bytes: 0,
          isBase: true,
          isCurrent: true,
          isRedo: false,
        },
      ],
      currentIndex: 0,
      undoCount: 0,
      redoCount: 0,
      usedBytes: 0,
      maxBytes: 64 * 1024 * 1024,
    };
  }

  render() {
    if (!this._modal) return;
    const dialog = this._modal.querySelector('.hunger-history-dialog');
    if (!dialog) return;

    const snap = this._getSnapshot();
    const maxBytes = snap.maxBytes > 0 ? snap.maxBytes : 64 * 1024 * 1024;
    const usedMb = (snap.usedBytes / (1024 * 1024)).toFixed(2);
    const maxMb = (maxBytes / (1024 * 1024)).toFixed(1);
    const ratio = maxBytes > 0 ? Math.min(1, snap.usedBytes / maxBytes) : 0;
    const pct = (ratio * 100).toFixed(1);
    const memLevelClass = ratio >= 0.9 ? 'is-danger' : (ratio >= 0.75 ? 'is-warn' : '');

    const filteredItems = this.activeDomain === 'all'
      ? snap.items
      : snap.items.filter((item) => !item.isBase && item.domain === this.activeDomain);

    const pillsHtml = DOMAIN_FILTERS.map((f) => {
      const isActive = this.activeDomain === f.id;
      return `<button type="button" class="hunger-history-pill ${isActive ? 'active' : ''}" data-history-domain="${escapeHtml(f.id)}" aria-pressed="${isActive}">${escapeHtml(f.label)}</button>`;
    }).join('');

    const rowsHtml = filteredItems.length > 0
      ? filteredItems.map((item) => {
          if (item.isBase) {
            return `
              <button type="button" role="option" aria-selected="${item.isCurrent}" class="hunger-history-row ${item.isCurrent ? 'is-current' : ''}" data-history-index="0">
                <span class="hunger-history-idx tabular-nums">0</span>
                <span class="hunger-history-domain" data-domain="system">System</span>
                <span class="hunger-history-desc">0 · Initial State</span>
                <span class="hunger-history-time tabular-nums">${escapeHtml(formatTimeHMS(item.timestamp))}</span>
                <span class="hunger-history-size tabular-nums">0 B</span>
              </button>
            `;
          }
          const domainLabel = DOMAIN_LABELS[item.domain] || 'Object';
          const rowClasses = [
            'hunger-history-row',
            item.isCurrent ? 'is-current' : '',
            item.isRedo ? 'is-redo' : '',
          ].filter(Boolean).join(' ');
          return `
            <button type="button" role="option" aria-selected="${item.isCurrent}" class="${rowClasses}" data-history-index="${item.index}">
              <span class="hunger-history-idx tabular-nums">${item.index}</span>
              <span class="hunger-history-domain" data-domain="${escapeHtml(item.domain)}">${escapeHtml(domainLabel)}</span>
              <span class="hunger-history-desc">${escapeHtml(item.description)}</span>
              <span class="hunger-history-time tabular-nums">${escapeHtml(formatTimeHMS(item.timestamp))}</span>
              <span class="hunger-history-size tabular-nums">${escapeHtml(formatBytes(item.bytes))}</span>
            </button>
          `;
        }).join('')
      : '<div class="hunger-history-empty">No history steps in this domain.</div>';

    const canUndo = snap.undoCount > 0;
    const canRedo = snap.redoCount > 0;
    const hasAny = snap.undoCount + snap.redoCount > 0;

    dialog.innerHTML = `
      <div class="hunger-history-header">
        <div class="hunger-history-title-wrap">
          ${iconSvg('layers', { size: 16 })}
          <h2 class="hunger-history-title" id="hunger-history-title">Undo History</h2>
          <span class="hunger-history-count-badge tabular-nums">${snap.undoCount} / ${snap.undoCount + snap.redoCount}</span>
        </div>
        <button type="button" class="hunger-history-close" id="hunger-history-close" aria-label="Close">
          ${iconSvg('close', { size: 16 })}
        </button>
      </div>

      <div class="hunger-history-filters" role="group" aria-label="Domain filter">
        ${pillsHtml}
      </div>

      <div class="hunger-history-memory">
        <div class="hunger-history-memory-meta">
          <span class="tabular-nums">Memory: ${escapeHtml(usedMb)} MB / ${escapeHtml(maxMb)} MB</span>
          <span class="tabular-nums">${escapeHtml(pct)}%</span>
        </div>
        <div class="hunger-history-memory-track">
          <div class="hunger-history-memory-fill ${memLevelClass}" style="width: ${pct}%"></div>
        </div>
      </div>

      <div class="hunger-history-list" role="listbox" aria-label="History steps">
        ${rowsHtml}
      </div>

      <div class="hunger-history-footer">
        <div class="hunger-history-footer-group">
          <button type="button" class="hunger-history-btn" id="hunger-history-undo" ${canUndo ? '' : 'disabled'}>
            ${iconSvg('reset', { size: 13 })}
            <span>Undo</span>
          </button>
          <button type="button" class="hunger-history-btn" id="hunger-history-redo" ${canRedo ? '' : 'disabled'}>
            ${iconSvg('chevronRight', { size: 13 })}
            <span>Redo</span>
          </button>
          <button type="button" class="hunger-history-btn danger" id="hunger-history-clear" ${hasAny ? '' : 'disabled'}>
            <span>Clear History</span>
          </button>
        </div>
        <button type="button" class="hunger-history-btn primary" id="hunger-history-done">
          ${iconSvg('check', { size: 13 })}
          <span>Done</span>
        </button>
      </div>
    `;
  }

  dispose() {
    this.close();
    if (typeof this._unsubHistory === 'function') {
      this._unsubHistory();
      this._unsubHistory = null;
    }
    if (this._ownsBus && this.historyBus) {
      this.historyBus.dispose();
      this.historyBus = null;
    }
    this._modal?.removeEventListener('click', this._onModalClick);
    this._modal?.remove();
    this._modal = null;
  }
}

export default HistoryPanelUI;

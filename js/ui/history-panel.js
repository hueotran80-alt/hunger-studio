import './panel-strings.js';
import { applyTranslations, t, onLangChange } from '../core/i18n.js';
import { showPanel, hidePanel } from './panel-host.js';
/**
 * @file history-panel.js
 * @description Unified Undo History modal (#hunger-history-modal) with domain filters,
 * memory footprint meter, non-linear jumpTo() step selection, and live SceneManager sync.
 */

import { iconSvg } from './icons.js';
import { escapeHtml } from '../core/escape-html.js';
import { UnifiedHistoryBus } from '../core/history-bus.js';

const DOMAIN_FILTERS = ['all', 'object', 'edit', 'sculpt', 'paint', 'timeline', 'material', 'physics'];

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
    this._unsubHistory = null;
    this._onModalClick = this._onModalClick.bind(this);
    this._unsubLang = onLangChange(() => { if (this.isOpen()) this.render(); });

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
    if (!this._modal) {
      this._modal = this._createModal();
      document.body.appendChild(this._modal);
    }
    this.render();
    showPanel(this._modal, () => this.close(), 'history');
    this._modal.querySelector('#hunger-history-close')?.focus();
  }

  close() {
    hidePanel(this._modal);
  }

  toggle() {
    if (this.isOpen()) this.close();
    else this.open();
  }

  _createModal() {
    const backdrop = document.createElement('div');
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
      const isActive = this.activeDomain === f;
      return `<button type="button" class="hunger-history-pill ${isActive ? 'active' : ''}" data-history-domain="${escapeHtml(f)}" aria-pressed="${isActive}">${escapeHtml(t('panel.'+f))}</button>`;
    }).join('');

    const rowsHtml = filteredItems.length > 0
      ? filteredItems.map((item) => {
          if (item.isBase) {
            return `
              <button type="button" role="option" aria-selected="${item.isCurrent}" class="hunger-history-row ${item.isCurrent ? 'is-current' : ''}" data-history-index="0">
                <span class="hunger-history-idx tabular-nums">0</span>
                <span class="hunger-history-domain" data-domain="system" data-i18n="panel.system">System</span>
                <span class="hunger-history-desc" data-i18n="panel.initial">0 · Initial State</span>
                <span class="hunger-history-time tabular-nums">${escapeHtml(formatTimeHMS(item.timestamp))}</span>
                <span class="hunger-history-size tabular-nums">0 B</span>
              </button>
            `;
          }
          const domainLabel = t('panel.'+item.domain,t('panel.object'));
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
      : '<div class="hunger-history-empty" data-i18n="panel.empty">No history steps in this domain.</div>';

    const canUndo = snap.undoCount > 0;
    const canRedo = snap.redoCount > 0;
    const hasAny = snap.undoCount + snap.redoCount > 0;

    dialog.innerHTML = `
      <div class="hunger-history-header">
        <div class="hunger-history-title-wrap">
          ${iconSvg('layers', { size: 16 })}
          <h2 class="hunger-history-title" id="hunger-history-title" data-i18n="panel.history">Undo History</h2>
          <span class="hunger-history-count-badge tabular-nums">${snap.undoCount} / ${snap.undoCount + snap.redoCount}</span>
        </div>
        <button type="button" class="hunger-history-close" id="hunger-history-close" data-i18n-aria="panel.close" aria-label="Close">
          ${iconSvg('close', { size: 16 })}
        </button>
      </div>

      <div class="hunger-history-filters" role="group" data-i18n-aria="panel.domain" aria-label="Domain filter">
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

      <div class="hunger-history-list" role="listbox" data-i18n-aria="panel.steps" aria-label="History steps">
        ${rowsHtml}
      </div>

      <div class="hunger-history-footer">
        <div class="hunger-history-footer-group">
          <button type="button" class="hunger-history-btn" id="hunger-history-undo" ${canUndo ? '' : 'disabled'}>
            ${iconSvg('reset', { size: 13 })}
            <span data-i18n="panel.undo">Undo</span>
          </button>
          <button type="button" class="hunger-history-btn" id="hunger-history-redo" ${canRedo ? '' : 'disabled'}>
            ${iconSvg('chevronRight', { size: 13 })}
            <span data-i18n="panel.redo">Redo</span>
          </button>
          <button type="button" class="hunger-history-btn danger" id="hunger-history-clear" ${hasAny ? '' : 'disabled'}>
            <span data-i18n="panel.clear">Clear History</span>
          </button>
        </div>
        <button type="button" class="hunger-history-btn primary" id="hunger-history-done">
          ${iconSvg('check', { size: 13 })}
          <span data-i18n="panel.done">Done</span>
        </button>
      </div>
    `;
    applyTranslations(dialog);
  }

  dispose() {
    this._unsubLang?.();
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

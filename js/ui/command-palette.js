/**
 * @file command-palette.js
 * @description Command Palette (Ctrl+K), Quick Favorites (Q), and Alt+Context /
 * [data-cmd-id] pinning popup for Hunger 3D Studio.
 */

import { iconSvg } from './icons.js';
import { escapeHtml } from '../core/escape-html.js';
import { t, getLang } from '../core/i18n.js';
import { userPreferences as defaultPrefs } from '../core/user-preferences.js';

function ensureStyles() {
  if (typeof document === 'undefined') return;
  if (document.getElementById('hunger-command-palette-styles')) return;
  const style = document.createElement('style');
  style.id = 'hunger-command-palette-styles';
  style.textContent = `
    .hunger-cp-backdrop {
      position: fixed;
      inset: 0;
      z-index: 12100;
      display: flex;
      align-items: flex-start;
      justify-content: center;
      padding: clamp(48px, 11dvh, 110px) clamp(12px, 3dvw, 24px) 24px;
      background: rgba(10, 12, 16, 0.56);
    }
    .hunger-cp-backdrop[hidden] {
      display: none !important;
    }
    .hunger-cp-dialog {
      width: min(92dvw, 580px);
      max-height: min(72dvh, 520px);
      display: flex;
      flex-direction: column;
      background: var(--b-bg-panel, #282a2f);
      color: var(--b-text-primary, #eceef2);
      border: 1px solid var(--b-border-light, #434750);
      border-radius: 8px;
      box-shadow: 0 18px 48px rgba(0, 0, 0, 0.55);
      overflow: hidden;
      font-family: var(--b-font-main, system-ui, sans-serif);
    }
    .hunger-cp-dialog.is-compact {
      width: min(88dvw, 400px);
      max-height: min(64dvh, 420px);
    }
    .hunger-cp-search-wrap {
      display: flex;
      align-items: center;
      gap: 8px;
      padding: 11px 14px;
      background: var(--b-bg-header, #202226);
      border-bottom: 1px solid var(--b-border-dark, #16181c);
    }
    .hunger-cp-search-icon {
      color: var(--b-text-secondary, #a8aeb8);
      display: inline-flex;
      flex-shrink: 0;
    }
    .hunger-cp-input {
      flex: 1;
      border: none;
      background: transparent;
      color: var(--b-text-primary, #eceef2);
      font-size: 13.5px;
      outline: none;
    }
    .hunger-cp-input::placeholder {
      color: var(--b-text-muted, #848a96);
    }
    .hunger-cp-header-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      padding: 11px 14px;
      background: var(--b-bg-header, #202226);
      border-bottom: 1px solid var(--b-border-dark, #16181c);
      font-size: 13px;
      font-weight: 600;
    }
    .hunger-cp-list {
      flex: 1;
      overflow-y: auto;
      padding: 6px;
      display: flex;
      flex-direction: column;
      gap: 2px;
    }
    .hunger-cp-item {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      padding: 8px 10px;
      border-radius: 5px;
      border: 1px solid transparent;
      background: transparent;
      color: var(--b-text-primary, #eceef2);
      cursor: pointer;
      text-align: left;
      width: 100%;
    }
    .hunger-cp-item:hover,
    .hunger-cp-item.active {
      background: rgba(76, 124, 201, 0.18);
      border-color: rgba(76, 124, 201, 0.45);
    }
    .hunger-cp-item-main {
      display: flex;
      flex-direction: column;
      gap: 2px;
      min-width: 0;
      flex: 1;
    }
    .hunger-cp-item-label {
      font-size: 12.5px;
      font-weight: 500;
      color: var(--b-text-primary, #eceef2);
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .hunger-cp-item-meta {
      display: flex;
      align-items: center;
      gap: 6px;
      font-size: 10.5px;
      color: var(--b-text-secondary, #a8aeb8);
    }
    .hunger-cp-freq-tag {
      padding: 1px 5px;
      border-radius: 3px;
      background: var(--b-bg-input, #1c1e22);
      border: 1px solid var(--b-border-light, #3e424b);
      color: var(--b-text-secondary, #c2c8d2);
      font-variant-numeric: tabular-nums;
      font-size: 10px;
    }
    .hunger-cp-item-actions {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      flex-shrink: 0;
    }
    .hunger-cp-kbd {
      padding: 2px 6px;
      border-radius: 4px;
      border: 1px solid var(--b-border-light, #484d57);
      background: var(--b-bg-input, #1b1d21);
      color: var(--b-text-secondary, #c8cdd6);
      font-family: var(--b-font-mono, monospace);
      font-size: 10.5px;
      font-variant-numeric: tabular-nums;
    }
    .hunger-cp-pin-btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 24px;
      height: 24px;
      border-radius: 4px;
      border: 1px solid transparent;
      background: transparent;
      color: var(--b-text-secondary, #9ea4b0);
      cursor: pointer;
    }
    .hunger-cp-pin-btn:hover {
      background: var(--b-bg-hover, #383c44);
      color: var(--b-text-primary, #ffffff);
    }
    .hunger-cp-pin-btn.is-pinned {
      color: var(--b-active-orange, #e28522);
    }
    .hunger-cp-empty {
      padding: 20px 12px;
      text-align: center;
      font-size: 12px;
      color: var(--b-text-secondary, #a8aeb8);
    }
    .hunger-cp-footer {
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 8px 12px;
      background: var(--b-bg-header, #202226);
      border-top: 1px solid var(--b-border-dark, #16181c);
      font-size: 11px;
      color: var(--b-text-secondary, #a8aeb8);
    }
    .hunger-cp-link-btn {
      background: transparent;
      border: 1px solid var(--b-border-light, #434750);
      color: var(--b-text-primary, #eceef2);
      border-radius: 4px;
      padding: 4px 9px;
      font-size: 11px;
      cursor: pointer;
    }
    .hunger-cp-link-btn:hover {
      background: var(--b-bg-hover, #383c44);
    }
    .hunger-ctx-pin-popup {
      position: fixed;
      z-index: 12500;
      min-width: 196px;
      padding: 4px;
      border-radius: 6px;
      background: var(--b-bg-panel, #282a2f);
      border: 1px solid var(--b-border-light, #434750);
      box-shadow: 0 10px 28px rgba(0, 0, 0, 0.5);
    }
    .hunger-ctx-pin-btn {
      width: 100%;
      display: flex;
      align-items: center;
      gap: 8px;
      padding: 7px 10px;
      border: none;
      border-radius: 4px;
      background: transparent;
      color: var(--b-text-primary, #eceef2);
      font-size: 12px;
      cursor: pointer;
      text-align: left;
    }
    .hunger-ctx-pin-btn:hover {
      background: var(--b-accent-blue, #4c7cc9);
      color: #ffffff;
    }
  `;
  document.head.appendChild(style);
}

function fuzzyMatchScore(query, haystack) {
  if (!query) return 1;
  const q = query.toLowerCase();
  const text = haystack.toLowerCase();
  if (text === q) return 120;
  if (text.startsWith(q)) return 95;
  const idx = text.indexOf(q);
  if (idx >= 0) {
    const boundary = idx === 0 || /[\s/_.-]/.test(text[idx - 1]);
    return boundary ? 80 : 62;
  }

  let qi = 0;
  let score = 0;
  let streak = 0;
  for (let i = 0; i < text.length && qi < q.length; i++) {
    if (text[i] === q[qi]) {
      qi++;
      streak++;
      score += 4 + Math.min(streak * 2, 10);
    } else {
      streak = 0;
    }
  }
  return qi === q.length ? score : -1;
}

export class CommandPaletteUI {
  constructor({ userPreferences, app, commandRegistry } = {}) {
    this.userPreferences = userPreferences || defaultPrefs;
    this.app = app || null;
    this._commands = new Map();
    this._unbindRegistry = null;

    this._paletteModal = null;
    this._favoritesModal = null;
    this._pinPopup = null;

    this._query = '';
    this._activeIndex = 0;
    this._filtered = [];

    this._favActiveIndex = 0;
    this._favItems = [];

    this._installedPinRoots = new WeakSet();
    this._onContextMenu = this._onContextMenu.bind(this);
    this._onDismissPopup = this._onDismissPopup.bind(this);
    if (commandRegistry) this.bindRegistry(commandRegistry);
  }

  bindRegistry(registry) {
    if (this._unbindRegistry) {
      this._unbindRegistry();
      this._unbindRegistry = null;
    }
    if (!registry || typeof registry.listCommands !== 'function') return;
    this.registerCommands(registry.listCommands());
    if (typeof registry.on === 'function') {
      this._unbindRegistry = registry.on('change', (ev) => {
        if (!ev || ev.kind !== 'command') return;
        if (ev.action === 'register' && ev.entry) {
          this.registerCommand(ev.entry);
        } else if (ev.action === 'unregister') {
          this._commands.delete(ev.id);
        }
      });
    }
  }

  registerCommand({ id, labelEn, labelVi = '', category = 'General', shortcut = '', run } = {}) {
    if (!id || typeof id !== 'string') return;
    this._commands.set(id, {
      id,
      labelEn: labelEn || id,
      labelVi: labelVi || labelEn || id,
      category: category || 'General',
      shortcut: shortcut || '',
      run: typeof run === 'function' ? run : () => {},
    });
  }

  registerCommands(list) {
    if (!Array.isArray(list)) return;
    for (const cmd of list) {
      this.registerCommand(cmd);
    }
  }

  getRegisteredCommands() {
    return Array.from(this._commands.values());
  }

  _getDisplayLabel(cmd) {
    const lang = getLang();
    return lang === 'vi' ? (cmd.labelVi || cmd.labelEn) : (cmd.labelEn || cmd.labelVi);
  }

  _getFrequency(cmdId) {
    const freq = this.userPreferences?.get('commandFrequency') || {};
    return Number(freq[cmdId]) || 0;
  }

  _executeCommand(cmd) {
    if (!cmd) return;
    this.closePalette();
    this.closeQuickFavorites();
    this.userPreferences?.recordCommandUse?.(cmd.id);
    try {
      cmd.run?.(this.app);
    } catch (err) {
      if (typeof console !== 'undefined' && console.error) {
        console.error(`[CommandPaletteUI] Failed running command "${cmd.id}":`, err);
      }
    }
  }

  // =========================================================================
  // 1. COMMAND PALETTE (#hunger-command-palette)
  // =========================================================================

  openPalette() {
    if (typeof document === 'undefined') return;
    ensureStyles();
    this.closeQuickFavorites();
    this._dismissPinPopup();

    if (!this._paletteModal) {
      this._paletteModal = this._createPaletteModal();
      document.body.appendChild(this._paletteModal);
    }

    this._query = '';
    this._activeIndex = 0;
    this._paletteModal.removeAttribute('hidden');

    const input = this._paletteModal.querySelector('#hunger-cp-search-input');
    if (input) input.value = '';
    this._renderPaletteList();
    setTimeout(() => input?.focus?.(), 15);
  }

  closePalette() {
    this._paletteModal?.setAttribute('hidden', '');
  }

  _createPaletteModal() {
    const backdrop = document.createElement('div');
    backdrop.id = 'hunger-command-palette';
    backdrop.className = 'ss-backdrop hunger-cp-backdrop';
    backdrop.setAttribute('role', 'dialog');
    backdrop.setAttribute('aria-modal', 'true');
    backdrop.setAttribute('aria-label', t('cmd.paletteTitle', 'Command Palette'));
    backdrop.setAttribute('hidden', '');

    backdrop.addEventListener('pointerdown', (e) => {
      if (e.target === backdrop) this.closePalette();
    });

    backdrop.innerHTML = `
      <div class="hunger-cp-dialog">
        <div class="hunger-cp-search-wrap">
          <span class="hunger-cp-search-icon">${iconSvg('search', { size: 15 })}</span>
          <input type="text" class="hunger-cp-input" id="hunger-cp-search-input" autocomplete="off" spellcheck="false" placeholder="${escapeHtml(t('cmd.searchPlaceholder', 'Type a command or shortcut...'))}" />
        </div>
        <div class="hunger-cp-list" id="hunger-cp-list" role="listbox"></div>
      </div>
    `;

    const input = backdrop.querySelector('#hunger-cp-search-input');
    input.addEventListener('input', (e) => {
      this._query = e.target.value || '';
      this._activeIndex = 0;
      this._renderPaletteList();
    });
    input.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        if (this._filtered.length > 0) {
          this._activeIndex = (this._activeIndex + 1) % this._filtered.length;
          this._syncActivePaletteItem();
        }
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        if (this._filtered.length > 0) {
          this._activeIndex = (this._activeIndex - 1 + this._filtered.length) % this._filtered.length;
          this._syncActivePaletteItem();
        }
      } else if (e.key === 'Enter') {
        e.preventDefault();
        const chosen = this._filtered[this._activeIndex];
        if (chosen) this._executeCommand(chosen);
      } else if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        this.closePalette();
      }
    });

    return backdrop;
  }

  _computeFilteredCommands(query) {
    const q = String(query || '').trim();
    const all = this.getRegisteredCommands();
    const scored = [];

    for (const cmd of all) {
      const freq = this._getFrequency(cmd.id);
      if (!q) {
        scored.push({ cmd, score: freq * 10, freq });
        continue;
      }
      const haystack = `${cmd.labelEn} ${cmd.labelVi} ${cmd.category} ${cmd.shortcut} ${cmd.id}`;
      const match = fuzzyMatchScore(q, haystack);
      if (match >= 0) {
        scored.push({ cmd, score: match + Math.min(freq * 4, 40), freq });
      }
    }

    scored.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      if (b.freq !== a.freq) return b.freq - a.freq;
      return this._getDisplayLabel(a.cmd).localeCompare(this._getDisplayLabel(b.cmd));
    });

    return scored.map((item) => item.cmd);
  }

  _renderPaletteList() {
    if (!this._paletteModal) return;
    const listEl = this._paletteModal.querySelector('#hunger-cp-list');
    const input = this._paletteModal.querySelector('#hunger-cp-search-input');
    if (input) input.placeholder = t('cmd.searchPlaceholder', 'Type a command or shortcut...');
    if (!listEl) return;

    this._filtered = this._computeFilteredCommands(this._query);
    if (this._activeIndex >= this._filtered.length) {
      this._activeIndex = Math.max(0, this._filtered.length - 1);
    }

    if (this._filtered.length === 0) {
      listEl.innerHTML = `<div class="hunger-cp-empty">${escapeHtml(t('cmd.empty', 'No commands match your search.'))}</div>`;
      return;
    }

    listEl.innerHTML = this._filtered.map((cmd, idx) => {
      const label = this._getDisplayLabel(cmd);
      const freq = this._getFrequency(cmd.id);
      const isFav = Boolean(this.userPreferences?.isQuickFavorite?.(cmd.id));
      const freqTag = freq >= 3
        ? `<span class="hunger-cp-freq-tag">${escapeHtml(t('cmd.frequent', 'Frequent'))} · ${escapeHtml(t('cmd.usedPrefix', 'Used'))} ${freq}x</span>`
        : (freq > 0 ? `<span class="hunger-cp-freq-tag">${escapeHtml(t('cmd.usedPrefix', 'Used'))} ${freq}x</span>` : '');

      return `
        <div class="hunger-cp-item ${idx === this._activeIndex ? 'active' : ''}" role="option" aria-selected="${idx === this._activeIndex}" data-cmd-idx="${idx}" data-cmd-id="${escapeHtml(cmd.id)}">
          <div class="hunger-cp-item-main">
            <div class="hunger-cp-item-label">${escapeHtml(label)}</div>
            <div class="hunger-cp-item-meta">
              <span>${escapeHtml(cmd.category)}</span>
              ${freqTag}
            </div>
          </div>
          <div class="hunger-cp-item-actions">
            ${cmd.shortcut ? `<kbd class="hunger-cp-kbd">${escapeHtml(cmd.shortcut)}</kbd>` : ''}
            <button type="button" class="hunger-cp-pin-btn ${isFav ? 'is-pinned' : ''}" data-fav-toggle="${escapeHtml(cmd.id)}" title="${escapeHtml(isFav ? t('cmd.unpinFavorite', 'Unpin from Quick Favorites') : t('cmd.pinFavorite', 'Pin to Quick Favorites (Q)'))}" aria-label="${escapeHtml(isFav ? t('cmd.unpinFavorite', 'Unpin from Quick Favorites') : t('cmd.pinFavorite', 'Pin to Quick Favorites (Q)'))}">
              ${iconSvg('pin', { size: 13 })}
            </button>
          </div>
        </div>
      `;
    }).join('');

    listEl.querySelectorAll('.hunger-cp-item').forEach((row) => {
      row.addEventListener('click', (e) => {
        if (e.target.closest('[data-fav-toggle]')) return;
        const idx = Number(row.dataset.cmdIdx);
        const cmd = this._filtered[idx];
        if (cmd) this._executeCommand(cmd);
      });
    });

    listEl.querySelectorAll('[data-fav-toggle]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const cmdId = btn.dataset.favToggle;
        this.userPreferences?.toggleQuickFavorite?.(cmdId);
        this._renderPaletteList();
      });
    });
  }

  _syncActivePaletteItem() {
    if (!this._paletteModal) return;
    const rows = this._paletteModal.querySelectorAll('.hunger-cp-item');
    rows.forEach((row, idx) => {
      const active = idx === this._activeIndex;
      row.classList.toggle('active', active);
      row.setAttribute('aria-selected', String(active));
      if (active) row.scrollIntoView?.({ block: 'nearest' });
    });
  }

  // =========================================================================
  // 2. QUICK FAVORITES (#hunger-quick-favorites)
  // =========================================================================

  openQuickFavorites() {
    if (typeof document === 'undefined') return;
    ensureStyles();
    this.closePalette();
    this._dismissPinPopup();

    if (!this._favoritesModal) {
      this._favoritesModal = this._createFavoritesModal();
      document.body.appendChild(this._favoritesModal);
    }

    this._favActiveIndex = 0;
    this._favoritesModal.removeAttribute('hidden');
    this._renderFavoritesList();

    const firstRow = this._favoritesModal.querySelector('.hunger-cp-item, #hunger-qf-manage');
    setTimeout(() => firstRow?.focus?.(), 15);
  }

  closeQuickFavorites() {
    this._favoritesModal?.setAttribute('hidden', '');
  }

  _createFavoritesModal() {
    const backdrop = document.createElement('div');
    backdrop.id = 'hunger-quick-favorites';
    backdrop.className = 'ss-backdrop hunger-cp-backdrop';
    backdrop.setAttribute('role', 'dialog');
    backdrop.setAttribute('aria-modal', 'true');
    backdrop.setAttribute('aria-label', t('cmd.favoritesTitle', 'Quick Favorites'));
    backdrop.setAttribute('hidden', '');

    backdrop.addEventListener('pointerdown', (e) => {
      if (e.target === backdrop) this.closeQuickFavorites();
    });

    backdrop.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        this.closeQuickFavorites();
      } else if (e.key === 'ArrowDown' && this._favItems.length > 0) {
        e.preventDefault();
        this._favActiveIndex = (this._favActiveIndex + 1) % this._favItems.length;
        this._syncActiveFavoriteItem();
      } else if (e.key === 'ArrowUp' && this._favItems.length > 0) {
        e.preventDefault();
        this._favActiveIndex = (this._favActiveIndex - 1 + this._favItems.length) % this._favItems.length;
        this._syncActiveFavoriteItem();
      } else if (e.key === 'Enter' && this._favItems.length > 0 && !e.target.closest('[data-qf-unpin], #hunger-qf-manage')) {
        e.preventDefault();
        const chosen = this._favItems[this._favActiveIndex];
        if (chosen) this._executeCommand(chosen);
      }
    });

    backdrop.innerHTML = `<div class="hunger-cp-dialog is-compact"></div>`;
    return backdrop;
  }

  _renderFavoritesList() {
    if (!this._favoritesModal) return;
    const dialog = this._favoritesModal.querySelector('.hunger-cp-dialog');
    if (!dialog) return;

    const favIds = this.userPreferences?.get('quickFavorites') || [];
    this._favItems = favIds
      .map((id) => this._commands.get(id))
      .filter(Boolean);

    if (this._favActiveIndex >= this._favItems.length) {
      this._favActiveIndex = Math.max(0, this._favItems.length - 1);
    }

    dialog.innerHTML = `
      <div class="hunger-cp-header-row">
        <span>${escapeHtml(t('cmd.favoritesTitle', 'Quick Favorites'))}</span>
        <button type="button" class="hunger-cp-pin-btn" id="hunger-qf-close" aria-label="Close">
          ${iconSvg('close', { size: 14 })}
        </button>
      </div>
      <div class="hunger-cp-list" role="listbox">
        ${this._favItems.length === 0 ? `
          <div class="hunger-cp-empty">${escapeHtml(t('cmd.favoritesEmpty', 'No quick favorites pinned yet.'))}</div>
        ` : this._favItems.map((cmd, idx) => `
          <div class="hunger-cp-item ${idx === this._favActiveIndex ? 'active' : ''}" role="option" tabindex="0" aria-selected="${idx === this._favActiveIndex}" data-qf-idx="${idx}" data-cmd-id="${escapeHtml(cmd.id)}">
            <div class="hunger-cp-item-main">
              <div class="hunger-cp-item-label">${escapeHtml(this._getDisplayLabel(cmd))}</div>
              <div class="hunger-cp-item-meta"><span>${escapeHtml(cmd.category)}</span></div>
            </div>
            <div class="hunger-cp-item-actions">
              ${cmd.shortcut ? `<kbd class="hunger-cp-kbd">${escapeHtml(cmd.shortcut)}</kbd>` : ''}
              <button type="button" class="hunger-cp-pin-btn is-pinned" data-qf-unpin="${escapeHtml(cmd.id)}" title="${escapeHtml(t('cmd.unpinFavorite', 'Unpin from Quick Favorites'))}" aria-label="${escapeHtml(t('cmd.unpinFavorite', 'Unpin from Quick Favorites'))}">
                ${iconSvg('pin', { size: 13 })}
              </button>
            </div>
          </div>
        `).join('')}
      </div>
      <div class="hunger-cp-footer">
        <span>${this._favItems.length} pinned</span>
        <button type="button" class="hunger-cp-link-btn" id="hunger-qf-manage">${escapeHtml(t('cmd.manageAll', 'Search All Commands (Ctrl+K)'))}</button>
      </div>
    `;

    dialog.querySelector('#hunger-qf-close')?.addEventListener('click', () => this.closeQuickFavorites());
    dialog.querySelector('#hunger-qf-manage')?.addEventListener('click', () => this.openPalette());

    dialog.querySelectorAll('.hunger-cp-item').forEach((row) => {
      row.addEventListener('click', (e) => {
        if (e.target.closest('[data-qf-unpin]')) return;
        const idx = Number(row.dataset.qfIdx);
        const cmd = this._favItems[idx];
        if (cmd) this._executeCommand(cmd);
      });
    });

    dialog.querySelectorAll('[data-qf-unpin]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        this.userPreferences?.toggleQuickFavorite?.(btn.dataset.qfUnpin);
        this._renderFavoritesList();
      });
    });
  }

  _syncActiveFavoriteItem() {
    if (!this._favoritesModal) return;
    const rows = this._favoritesModal.querySelectorAll('.hunger-cp-item');
    rows.forEach((row, idx) => {
      const active = idx === this._favActiveIndex;
      row.classList.toggle('active', active);
      row.setAttribute('aria-selected', String(active));
      if (active) row.scrollIntoView?.({ block: 'nearest' });
    });
  }

  // =========================================================================
  // 3. CONTEXT PINNING POPUP (Alt+Right-Click or [data-cmd-id] Context Menu)
  // =========================================================================

  installContextPinning(root = typeof document !== 'undefined' ? document : null) {
    if (!root || typeof root.addEventListener !== 'function') return;
    if (this._installedPinRoots.has(root)) return;
    this._installedPinRoots.add(root);
    root.addEventListener('contextmenu', this._onContextMenu);
  }

  _onContextMenu(e) {
    if (!e || !e.target || typeof e.target.closest !== 'function') return;
    // Never intercept 3D canvas / viewport drag context menus
    if (e.target.closest('canvas, #viewport-canvas-host, .viewport-pane')) {
      return;
    }

    const cmdEl = e.target.closest('[data-cmd-id]');
    if (!cmdEl && !e.altKey) return;
    const cmdId = cmdEl?.getAttribute('data-cmd-id');
    if (!cmdId) return;

    e.preventDefault();
    e.stopPropagation();
    this._showPinPopup(cmdId, e.clientX, e.clientY);
  }

  _showPinPopup(cmdId, clientX = 0, clientY = 0) {
    if (typeof document === 'undefined') return;
    ensureStyles();
    this._dismissPinPopup();

    const isFav = Boolean(this.userPreferences?.isQuickFavorite?.(cmdId));
    const label = isFav
      ? t('cmd.unpinFavorite', 'Unpin from Quick Favorites')
      : t('cmd.pinFavorite', 'Pin to Quick Favorites (Q)');

    const popup = document.createElement('div');
    popup.id = 'hunger-cmd-pin-menu';
    popup.className = 'hunger-ctx-pin-popup';
    popup.setAttribute('role', 'menu');

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'hunger-ctx-pin-btn';
    btn.setAttribute('role', 'menuitem');
    btn.innerHTML = `${iconSvg('pin', { size: 13 })}<span>${escapeHtml(label)}</span>`;
    btn.addEventListener('click', () => {
      this.userPreferences?.toggleQuickFavorite?.(cmdId);
      this._dismissPinPopup();
    });

    popup.appendChild(btn);
    document.body.appendChild(popup);

    const vw = typeof window !== 'undefined' ? window.innerWidth : 1280;
    const vh = typeof window !== 'undefined' ? window.innerHeight : 800;
    const rect = popup.getBoundingClientRect();
    const left = Math.min(Math.max(8, clientX), Math.max(8, vw - rect.width - 8));
    const top = Math.min(Math.max(8, clientY), Math.max(8, vh - rect.height - 8));
    popup.style.left = `${left}px`;
    popup.style.top = `${top}px`;

    this._pinPopup = popup;
    setTimeout(() => {
      window.addEventListener('pointerdown', this._onDismissPopup, true);
      window.addEventListener('keydown', this._onDismissPopup, true);
    }, 0);
  }

  _onDismissPopup(e) {
    if (e.type === 'keydown' && e.key !== 'Escape') return;
    if (e.type === 'pointerdown' && this._pinPopup?.contains(e.target)) return;
    this._dismissPinPopup();
  }

  _dismissPinPopup() {
    if (this._pinPopup) {
      this._pinPopup.remove();
      this._pinPopup = null;
    }
    if (typeof window !== 'undefined') {
      window.removeEventListener('pointerdown', this._onDismissPopup, true);
      window.removeEventListener('keydown', this._onDismissPopup, true);
    }
  }

  dispose() {
    this.closePalette();
    this.closeQuickFavorites();
    this._dismissPinPopup();
    this._paletteModal?.remove();
    this._favoritesModal?.remove();
    this._paletteModal = null;
    this._favoritesModal = null;
  }
}

export default CommandPaletteUI;

/**
 * @file preferences-dialog.js
 * @description Studio Preferences modal (#hunger-preferences-modal) for Hunger 3D Studio.
 * Provides live Theme preview, UI Scale, Density, Sidebar Side, Inspector Mode,
 * Language switching, Navigation Personas, Custom Keybinding recording with
 * conflict detection, and JSON Import/Export.
 */

import { iconSvg } from './icons.js';
import { escapeHtml } from '../core/escape-html.js';
import * as defaultI18n from '../core/i18n.js';
import {
  userPreferences as defaultPrefs,
  THEME_IDS,
  DENSITY_IDS,
  NAV_PRESET_IDS,
  DEFAULT_KEYBINDINGS,
  keyEventToCombo,
} from '../core/user-preferences.js';

const THEME_META = Object.freeze({
  'studio-graphite': {
    labelKey: 'theme.studio-graphite',
    descKey: 'theme.studio-graphite.desc',
    dots: ['#1c1e22', '#282b30', '#4c7cc9', '#e6e8ec'],
  },
  'blender-classic': {
    labelKey: 'theme.blender-classic',
    descKey: 'theme.blender-classic.desc',
    dots: ['#181818', '#2d2d2d', '#4772b3', '#ea9628'],
  },
  'obsidian-high-contrast': {
    labelKey: 'theme.obsidian-high-contrast',
    descKey: 'theme.obsidian-high-contrast.desc',
    dots: ['#090a0d', '#14161b', '#66a3ff', '#ffffff'],
  },
  'daylight-studio': {
    labelKey: 'theme.daylight-studio',
    descKey: 'theme.daylight-studio.desc',
    dots: ['#f1f3f6', '#ffffff', '#2563eb', '#18181b'],
  },
});

const NAV_PERSONA_META = Object.freeze({
  'blender-pro': {
    titleKey: 'nav.blender-pro.title',
    descKey: 'nav.blender-pro.desc',
    badge: 'MMB / G R S',
  },
  'industry-standard': {
    titleKey: 'nav.industry-standard.title',
    descKey: 'nav.industry-standard.desc',
    badge: 'Alt+Mouse / W E R',
  },
  'laptop-trackpad': {
    titleKey: 'nav.laptop-trackpad.title',
    descKey: 'nav.laptop-trackpad.desc',
    badge: '2-Finger / Space',
  },
  'creator-simple': {
    titleKey: 'nav.creator-simple.title',
    descKey: 'nav.creator-simple.desc',
    badge: 'LMB Orbit / B',
  },
});

const ACTION_LABEL_KEYS = Object.freeze({
  move: 'prefs.action.move',
  rotate: 'prefs.action.rotate',
  scale: 'prefs.action.scale',
  focus: 'prefs.action.focus',
  toggleEdit: 'prefs.action.toggleEdit',
  toggleSidebar: 'prefs.action.toggleSidebar',
  duplicate: 'prefs.action.duplicate',
  deleteObj: 'prefs.action.deleteObj',
  commandPalette: 'prefs.action.commandPalette',
  quickFavorites: 'prefs.action.quickFavorites',
  preferences: 'prefs.action.preferences',
});

function ensureStyles() {
  if (typeof document === 'undefined') return;
  if (document.getElementById('hunger-preferences-styles')) return;
  const style = document.createElement('style');
  style.id = 'hunger-preferences-styles';
  style.textContent = `
    .hunger-prefs-backdrop {
      position: fixed;
      inset: 0;
      z-index: 12000;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: clamp(12px, 2.5dvh, 28px) clamp(12px, 2.5dvw, 28px);
      background: rgba(10, 12, 16, 0.72);
      backdrop-filter: blur(4px);
    }
    .hunger-prefs-backdrop[hidden] {
      display: none !important;
    }
    .hunger-prefs-dialog {
      width: min(94dvw, 840px);
      max-height: min(88dvh, 720px);
      display: flex;
      flex-direction: column;
      background: var(--b-bg-panel, #282a2f);
      color: var(--b-text-primary, #eceef2);
      border: 1px solid var(--b-border-light, #434750);
      border-radius: 8px;
      box-shadow: 0 22px 60px rgba(0, 0, 0, 0.55);
      overflow: hidden;
      font-family: var(--b-font-main, system-ui, sans-serif);
    }
    .hunger-prefs-header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      padding: 14px 18px;
      background: var(--b-bg-header, #202226);
      border-bottom: 1px solid var(--b-border-dark, #16181c);
    }
    .hunger-prefs-title-wrap {
      display: flex;
      flex-direction: column;
      gap: 2px;
    }
    .hunger-prefs-title {
      font-size: clamp(14px, 1.3vw, 16px);
      font-weight: 600;
      color: var(--b-text-primary, #eceef2);
      display: inline-flex;
      align-items: center;
      gap: 8px;
    }
    .hunger-prefs-subtitle {
      font-size: 11.5px;
      color: var(--b-text-secondary, #a8aeb8);
    }
    .hunger-prefs-close {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 30px;
      height: 30px;
      border-radius: 5px;
      border: 1px solid transparent;
      background: transparent;
      color: var(--b-text-secondary, #a8aeb8);
      cursor: pointer;
    }
    .hunger-prefs-close:hover {
      background: var(--b-bg-hover, #383c44);
      color: var(--b-text-primary, #ffffff);
    }
    .hunger-prefs-tabs {
      display: flex;
      gap: 4px;
      padding: 8px 18px 0;
      background: var(--b-bg-darker, #222428);
      border-bottom: 1px solid var(--b-border-dark, #16181c);
    }
    .hunger-prefs-tab {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 8px 13px;
      border: 1px solid transparent;
      border-bottom: none;
      border-radius: 6px 6px 0 0;
      background: transparent;
      color: var(--b-text-secondary, #a8aeb8);
      font-size: 12px;
      font-weight: 500;
      cursor: pointer;
    }
    .hunger-prefs-tab:hover {
      color: var(--b-text-primary, #eceef2);
      background: rgba(255, 255, 255, 0.04);
    }
    .hunger-prefs-tab.active {
      color: var(--b-text-primary, #ffffff);
      background: var(--b-bg-panel, #282a2f);
      border-color: var(--b-border-light, #434750);
      font-weight: 600;
    }
    .hunger-prefs-body {
      flex: 1;
      overflow-y: auto;
      padding: 16px 18px;
      display: flex;
      flex-direction: column;
      gap: 16px;
    }
    .hunger-prefs-section {
      display: flex;
      flex-direction: column;
      gap: 8px;
    }
    .hunger-prefs-section-title {
      font-size: 11px;
      font-weight: 600;
      letter-spacing: 0.04em;
      text-transform: uppercase;
      color: var(--b-text-secondary, #a8aeb8);
    }
    .hunger-theme-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(175px, 1fr));
      gap: 10px;
    }
    .hunger-theme-card {
      text-align: left;
      padding: 11px 12px;
      border-radius: 6px;
      border: 1px solid var(--b-border-light, #3e424b);
      background: var(--b-bg-base, #23252a);
      color: var(--b-text-primary, #eceef2);
      cursor: pointer;
      display: flex;
      flex-direction: column;
      gap: 8px;
      transition: border-color 0.14s ease, background 0.14s ease;
    }
    .hunger-theme-card:hover {
      border-color: var(--b-accent-blue-hover, #648fd4);
    }
    .hunger-theme-card.active {
      border-color: var(--b-accent-blue, #4c7cc9);
      background: rgba(76, 124, 201, 0.14);
      box-shadow: inset 0 0 0 1px var(--b-accent-blue, #4c7cc9);
    }
    .hunger-theme-card-top {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
    }
    .hunger-theme-dots {
      display: inline-flex;
      align-items: center;
      gap: 4px;
    }
    .hunger-theme-dot {
      width: 12px;
      height: 12px;
      border-radius: 50%;
      border: 1px solid rgba(128, 128, 128, 0.45);
      display: inline-block;
    }
    .hunger-theme-name {
      font-size: 12.5px;
      font-weight: 600;
      color: var(--b-text-primary, #eceef2);
    }
    .hunger-theme-desc {
      font-size: 11px;
      line-height: 1.38;
      color: var(--b-text-secondary, #a8aeb8);
    }
    .hunger-prefs-grid-2 {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(250px, 1fr));
      gap: 14px;
    }
    .hunger-prefs-control-row {
      display: flex;
      align-items: center;
      gap: 10px;
      flex-wrap: wrap;
    }
    .hunger-prefs-range {
      flex: 1;
      min-width: 140px;
      accent-color: var(--b-accent-blue, #4c7cc9);
    }
    .hunger-prefs-readout {
      min-width: 44px;
      text-align: right;
      font-variant-numeric: tabular-nums;
      font-size: 12px;
      font-weight: 600;
      color: var(--b-text-primary, #eceef2);
    }
    .hunger-seg-group {
      display: inline-flex;
      border-radius: 5px;
      border: 1px solid var(--b-border-light, #3e424b);
      background: var(--b-bg-input, #1c1e22);
      padding: 2px;
      gap: 2px;
    }
    .hunger-seg-btn {
      padding: 5px 11px;
      border: none;
      border-radius: 4px;
      background: transparent;
      color: var(--b-text-secondary, #a8aeb8);
      font-size: 11.5px;
      font-weight: 500;
      cursor: pointer;
    }
    .hunger-seg-btn:hover {
      color: var(--b-text-primary, #eceef2);
    }
    .hunger-seg-btn.active {
      background: var(--b-accent-blue, #4c7cc9);
      color: #ffffff;
      font-weight: 600;
    }
    .hunger-persona-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(290px, 1fr));
      gap: 10px;
    }
    .hunger-persona-card {
      text-align: left;
      padding: 12px 14px;
      border-radius: 6px;
      border: 1px solid var(--b-border-light, #3e424b);
      background: var(--b-bg-base, #23252a);
      color: var(--b-text-primary, #eceef2);
      cursor: pointer;
      display: flex;
      flex-direction: column;
      gap: 6px;
    }
    .hunger-persona-card:hover {
      border-color: var(--b-accent-blue-hover, #648fd4);
    }
    .hunger-persona-card.active {
      border-color: var(--b-accent-blue, #4c7cc9);
      background: rgba(76, 124, 201, 0.14);
      box-shadow: inset 0 0 0 1px var(--b-accent-blue, #4c7cc9);
    }
    .hunger-persona-top {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
    }
    .hunger-persona-title {
      font-size: 13px;
      font-weight: 600;
      color: var(--b-text-primary, #eceef2);
    }
    .hunger-persona-badge {
      font-family: var(--b-font-mono, monospace);
      font-size: 10.5px;
      padding: 2px 6px;
      border-radius: 4px;
      background: var(--b-bg-input, #1c1e22);
      color: var(--b-text-secondary, #c2c8d2);
      border: 1px solid var(--b-border-light, #3e424b);
    }
    .hunger-persona-desc {
      font-size: 11.5px;
      line-height: 1.45;
      color: var(--b-text-secondary, #b2b8c2);
    }
    .hunger-shortcuts-filter {
      width: 100%;
      padding: 7px 10px;
      border-radius: 5px;
      border: 1px solid var(--b-border-light, #3e424b);
      background: var(--b-bg-input, #1c1e22);
      color: var(--b-text-primary, #eceef2);
      font-size: 12px;
    }
    .hunger-shortcuts-table {
      width: 100%;
      border-collapse: collapse;
      font-size: 12px;
    }
    .hunger-shortcuts-table th {
      text-align: left;
      padding: 7px 8px;
      font-size: 11px;
      font-weight: 600;
      color: var(--b-text-secondary, #a8aeb8);
      border-bottom: 1px solid var(--b-border-light, #3e424b);
    }
    .hunger-shortcuts-table td {
      padding: 7px 8px;
      border-bottom: 1px solid rgba(255, 255, 255, 0.06);
      vertical-align: middle;
    }
    .hunger-kbd {
      display: inline-block;
      padding: 2px 7px;
      border-radius: 4px;
      border: 1px solid var(--b-border-light, #484d57);
      background: var(--b-bg-input, #1b1d21);
      color: var(--b-text-primary, #f0f2f6);
      font-family: var(--b-font-mono, monospace);
      font-size: 11px;
      font-variant-numeric: tabular-nums;
    }
    .hunger-conflict-msg {
      margin-top: 4px;
      font-size: 11px;
      color: #f59e0b;
      display: inline-flex;
      align-items: center;
      gap: 4px;
    }
    .hunger-btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 6px;
      padding: 6px 11px;
      border-radius: 5px;
      border: 1px solid var(--b-border-light, #434750);
      background: var(--b-bg-subtle, #34373e);
      color: var(--b-text-primary, #eceef2);
      font-size: 11.5px;
      font-weight: 500;
      cursor: pointer;
    }
    .hunger-btn:hover {
      background: var(--b-bg-hover, #41454e);
    }
    .hunger-btn.is-recording {
      border-color: var(--b-active-orange, #e28522);
      background: rgba(226, 133, 34, 0.22);
      color: #ffffff;
    }
    .hunger-btn-primary {
      background: var(--b-accent-blue, #4c7cc9);
      border-color: var(--b-accent-blue, #4c7cc9);
      color: #ffffff;
      font-weight: 600;
    }
    .hunger-btn-primary:hover {
      background: var(--b-accent-blue-hover, #5b8ad6);
    }
    .hunger-prefs-footer {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      flex-wrap: wrap;
      padding: 12px 18px;
      background: var(--b-bg-header, #202226);
      border-top: 1px solid var(--b-border-dark, #16181c);
    }
    .hunger-prefs-footer-group {
      display: flex;
      align-items: center;
      gap: 8px;
      flex-wrap: wrap;
    }
    .hunger-prefs-status {
      font-size: 11.5px;
      color: var(--b-text-secondary, #b2b8c2);
      min-height: 16px;
    }
  `;
  document.head.appendChild(style);
}

export class PreferencesDialog {
  constructor({ userPreferences, keymapTools, app, i18n } = {}) {
    this.userPreferences = userPreferences || defaultPrefs;
    this.keymapTools = keymapTools || app?.blenderProTools || null;
    this.app = app || null;
    this.i18n = i18n || defaultI18n;

    this.activeTab = 'appearance';
    this._modal = null;
    this._recordingActionId = null;
    this._shortcutFilter = '';
    this._conflictNotice = null; // { actionId, conflictActionId, combo }
    this._statusText = '';
    this._unsubPrefs = null;
    this._unsubLang = null;

    this._onWindowKeyDown = this._onWindowKeyDown.bind(this);
  }

  _t(key, fallback) {
    if (typeof this.i18n?.t === 'function') {
      return this.i18n.t(key, fallback);
    }
    return fallback || key;
  }

  _getLang() {
    if (typeof this.i18n?.getLang === 'function') return this.i18n.getLang();
    return 'en';
  }

  _setLang(lang) {
    if (typeof this.i18n?.setLang === 'function') this.i18n.setLang(lang);
  }

  open(tab = 'appearance') {
    if (typeof document === 'undefined') return;
    ensureStyles();

    if (tab && ['appearance', 'navigation', 'shortcuts'].includes(tab)) {
      this.activeTab = tab;
    }

    if (!this._modal) {
      this._modal = this._createModal();
      document.body.appendChild(this._modal);
    }

    if (!this._unsubPrefs && this.userPreferences?.onChange) {
      this._unsubPrefs = this.userPreferences.onChange(() => {
        if (this.isOpen()) this._render();
      });
    }
    if (!this._unsubLang && typeof this.i18n?.onLangChange === 'function') {
      this._unsubLang = this.i18n.onLangChange(() => {
        if (this.isOpen()) this._render();
      });
    }

    this._recordingActionId = null;
    this._conflictNotice = null;
    this._modal.removeAttribute('hidden');
    window.addEventListener('keydown', this._onWindowKeyDown, true);
    this._render();

    const closeBtn = this._modal.querySelector('#hunger-prefs-close');
    setTimeout(() => closeBtn?.focus?.(), 20);
  }

  close() {
    this._recordingActionId = null;
    this._conflictNotice = null;
    if (this._modal) {
      this._modal.setAttribute('hidden', '');
    }
    if (typeof window !== 'undefined') {
      window.removeEventListener('keydown', this._onWindowKeyDown, true);
    }
  }

  toggle(tab = 'appearance') {
    if (this.isOpen()) {
      this.close();
    } else {
      this.open(tab);
    }
  }

  isOpen() {
    return Boolean(this._modal && !this._modal.hasAttribute('hidden'));
  }

  dispose() {
    this.close();
    this._unsubPrefs?.();
    this._unsubPrefs = null;
    this._unsubLang?.();
    this._unsubLang = null;
    this._modal?.remove();
    this._modal = null;
  }

  _createModal() {
    const backdrop = document.createElement('div');
    backdrop.id = 'hunger-preferences-modal';
    backdrop.className = 'ss-backdrop hunger-prefs-backdrop';
    backdrop.setAttribute('role', 'dialog');
    backdrop.setAttribute('aria-modal', 'true');
    backdrop.setAttribute('aria-labelledby', 'hunger-prefs-title');
    backdrop.setAttribute('hidden', '');

    backdrop.addEventListener('pointerdown', (e) => {
      if (e.target === backdrop) this.close();
    });

    backdrop.innerHTML = `<div class="hunger-prefs-dialog"></div>`;
    return backdrop;
  }

  _onWindowKeyDown(e) {
    if (!this.isOpen()) return;

    if (this._recordingActionId) {
      e.preventDefault();
      e.stopImmediatePropagation();
      if (e.key === 'Escape') {
        this._recordingActionId = null;
        this._render();
        return;
      }
      const combo = keyEventToCombo(e);
      if (!combo) return; // Ignore bare modifier press

      const actionId = this._recordingActionId;
      const conflict = this.userPreferences.checkKeybindingConflict(actionId, combo);
      this.userPreferences.setKeybinding(actionId, combo);
      this._recordingActionId = null;
      this._conflictNotice = conflict ? { actionId, ...conflict } : null;
      this._render();
      return;
    }

    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopImmediatePropagation();
      this.close();
    }
  }

  _render() {
    if (!this._modal) return;
    const dialog = this._modal.querySelector('.hunger-prefs-dialog');
    if (!dialog) return;

    const prefs = this.userPreferences.getAll();
    const lang = this._getLang();

    dialog.innerHTML = `
      <div class="hunger-prefs-header">
        <div class="hunger-prefs-title-wrap">
          <div class="hunger-prefs-title" id="hunger-prefs-title">
            ${iconSvg('sliders', { size: 16 })}
            <span>${escapeHtml(this._t('prefs.title', 'Studio Preferences'))}</span>
          </div>
          <div class="hunger-prefs-subtitle">${escapeHtml(this._t('prefs.subtitle', 'Appearance, navigation personas & custom shortcuts'))}</div>
        </div>
        <button type="button" class="hunger-prefs-close" id="hunger-prefs-close" aria-label="Close">
          ${iconSvg('close', { size: 16 })}
        </button>
      </div>

      <div class="hunger-prefs-tabs" role="tablist">
        <button type="button" role="tab" aria-selected="${this.activeTab === 'appearance'}" class="hunger-prefs-tab ${this.activeTab === 'appearance' ? 'active' : ''}" data-prefs-tab="appearance">
          ${iconSvg('layers', { size: 14 })}
          <span>${escapeHtml(this._t('prefs.tab.appearance', 'Appearance & Layout'))}</span>
        </button>
        <button type="button" role="tab" aria-selected="${this.activeTab === 'navigation'}" class="hunger-prefs-tab ${this.activeTab === 'navigation' ? 'active' : ''}" data-prefs-tab="navigation">
          ${iconSvg('mouse', { size: 14 })}
          <span>${escapeHtml(this._t('prefs.tab.navigation', 'Navigation & Habits'))}</span>
        </button>
        <button type="button" role="tab" aria-selected="${this.activeTab === 'shortcuts'}" class="hunger-prefs-tab ${this.activeTab === 'shortcuts' ? 'active' : ''}" data-prefs-tab="shortcuts">
          ${iconSvg('keyboard', { size: 14 })}
          <span>${escapeHtml(this._t('prefs.tab.shortcuts', 'Custom Shortcuts'))}</span>
        </button>
      </div>

      <div class="hunger-prefs-body" id="hunger-prefs-body">
        ${this.activeTab === 'appearance' ? this._renderAppearanceTab(prefs, lang) : ''}
        ${this.activeTab === 'navigation' ? this._renderNavigationTab(prefs) : ''}
        ${this.activeTab === 'shortcuts' ? this._renderShortcutsTab(prefs) : ''}
      </div>

      <div class="hunger-prefs-footer">
        <div class="hunger-prefs-footer-group">
          <button type="button" class="hunger-btn" id="hunger-prefs-export">
            ${iconSvg('download', { size: 13 })}
            <span>${escapeHtml(this._t('prefs.footer.export', 'Export .hunger-prefs.json'))}</span>
          </button>
          <button type="button" class="hunger-btn" id="hunger-prefs-import">
            ${iconSvg('upload', { size: 13 })}
            <span>${escapeHtml(this._t('prefs.footer.import', 'Import .hunger-prefs.json'))}</span>
          </button>
          <input type="file" id="hunger-prefs-import-file" accept=".json,.hunger-prefs.json,application/json" hidden />
          <button type="button" class="hunger-btn" id="hunger-prefs-reset-all">
            ${iconSvg('reset', { size: 13 })}
            <span>${escapeHtml(this._t('prefs.footer.resetAll', 'Reset All to Defaults'))}</span>
          </button>
        </div>
        <div class="hunger-prefs-footer-group">
          <span class="hunger-prefs-status" id="hunger-prefs-status" role="status">${escapeHtml(this._statusText)}</span>
          <button type="button" class="hunger-btn hunger-btn-primary" id="hunger-prefs-done">
            ${escapeHtml(this._t('prefs.footer.done', 'Done'))}
          </button>
        </div>
      </div>
    `;

    this._bindEvents(dialog);
  }

  _renderAppearanceTab(prefs, lang) {
    const scalePct = Math.round((prefs.uiScale || 1) * 100);
    return `
      <div class="hunger-prefs-section">
        <div class="hunger-prefs-section-title">${escapeHtml(this._t('prefs.section.theme', 'Color Theme'))}</div>
        <div class="hunger-theme-grid">
          ${THEME_IDS.map((id) => {
            const meta = THEME_META[id];
            const active = prefs.theme === id;
            const dotsHtml = meta.dots
              .map((c) => `<span class="hunger-theme-dot" style="background:${c};"></span>`)
              .join('');
            return `
              <button type="button" class="hunger-theme-card ${active ? 'active' : ''}" data-theme-id="${id}" aria-pressed="${active}">
                <div class="hunger-theme-card-top">
                  <span class="hunger-theme-dots">${dotsHtml}</span>
                  ${active ? iconSvg('check', { size: 14 }) : ''}
                </div>
                <div class="hunger-theme-name">${escapeHtml(this._t(meta.labelKey, id))}</div>
                <div class="hunger-theme-desc">${escapeHtml(this._t(meta.descKey, ''))}</div>
              </button>
            `;
          }).join('')}
        </div>
      </div>

      <div class="hunger-prefs-grid-2">
        <div class="hunger-prefs-section">
          <div class="hunger-prefs-section-title">${escapeHtml(this._t('prefs.section.scale', 'UI Scale'))}</div>
          <div class="hunger-prefs-control-row">
            <input type="range" class="hunger-prefs-range" id="hunger-prefs-ui-scale" min="0.90" max="1.35" step="0.05" value="${Number(prefs.uiScale || 1).toFixed(2)}" aria-label="${escapeHtml(this._t('prefs.section.scale', 'UI Scale'))}" />
            <span class="hunger-prefs-readout" id="hunger-prefs-ui-scale-val">${scalePct}%</span>
            <button type="button" class="hunger-btn" id="hunger-prefs-scale-reset">${escapeHtml(this._t('prefs.scaleReset', 'Reset 100%'))}</button>
          </div>
        </div>

        <div class="hunger-prefs-section">
          <div class="hunger-prefs-section-title">${escapeHtml(this._t('prefs.section.density', 'Interface Density'))}</div>
          <div class="hunger-seg-group" role="group" aria-label="${escapeHtml(this._t('prefs.section.density', 'Interface Density'))}">
            ${DENSITY_IDS.map((d) => `
              <button type="button" class="hunger-seg-btn ${prefs.density === d ? 'active' : ''}" data-density-id="${d}" aria-pressed="${prefs.density === d}">
                ${escapeHtml(this._t(`prefs.density.${d}`, d))}
              </button>
            `).join('')}
          </div>
        </div>

        <div class="hunger-prefs-section">
          <div class="hunger-prefs-section-title">${escapeHtml(this._t('prefs.section.sidebarSide', 'Sidebar Position'))}</div>
          <div class="hunger-seg-group" role="group" aria-label="${escapeHtml(this._t('prefs.section.sidebarSide', 'Sidebar Position'))}">
            <button type="button" class="hunger-seg-btn ${prefs.sidebarSide === 'left' ? 'active' : ''}" data-sidebar-side="left" aria-pressed="${prefs.sidebarSide === 'left'}">${escapeHtml(this._t('prefs.sidebar.left', 'Left'))}</button>
            <button type="button" class="hunger-seg-btn ${prefs.sidebarSide === 'right' ? 'active' : ''}" data-sidebar-side="right" aria-pressed="${prefs.sidebarSide === 'right'}">${escapeHtml(this._t('prefs.sidebar.right', 'Right'))}</button>
          </div>
        </div>

        <div class="hunger-prefs-section">
          <div class="hunger-prefs-section-title">${escapeHtml(this._t('prefs.section.inspectorMode', 'Inspector Complexity'))}</div>
          <div class="hunger-seg-group" role="group" aria-label="${escapeHtml(this._t('prefs.section.inspectorMode', 'Inspector Complexity'))}">
            <button type="button" class="hunger-seg-btn ${prefs.inspectorMode === 'simple' ? 'active' : ''}" data-inspector-mode="simple" aria-pressed="${prefs.inspectorMode === 'simple'}">${escapeHtml(this._t('insp.simple', 'Simple'))}</button>
            <button type="button" class="hunger-seg-btn ${prefs.inspectorMode === 'pro' ? 'active' : ''}" data-inspector-mode="pro" aria-pressed="${prefs.inspectorMode === 'pro'}">${escapeHtml(this._t('insp.pro', 'Pro'))}</button>
          </div>
        </div>

        <div class="hunger-prefs-section">
          <div class="hunger-prefs-section-title">${escapeHtml(this._t('prefs.section.language', 'Language'))}</div>
          <div class="hunger-seg-group" role="group" aria-label="${escapeHtml(this._t('prefs.section.language', 'Language'))}">
            <button type="button" class="hunger-seg-btn ${lang === 'en' ? 'active' : ''}" data-lang-id="en" aria-pressed="${lang === 'en'}">${escapeHtml(this._t('prefs.lang.en', 'English'))}</button>
            <button type="button" class="hunger-seg-btn ${lang === 'vi' ? 'active' : ''}" data-lang-id="vi" aria-pressed="${lang === 'vi'}">${escapeHtml(this._t('prefs.lang.vi', 'Tiếng Việt'))}</button>
          </div>
        </div>
      </div>
    `;
  }

  _renderNavigationTab(prefs) {
    return `
      <div class="hunger-prefs-section">
        <div class="hunger-prefs-section-title">${escapeHtml(this._t('prefs.tab.navigation', 'Navigation & Habits'))}</div>
        <div class="hunger-persona-grid">
          ${NAV_PRESET_IDS.map((id) => {
            const meta = NAV_PERSONA_META[id];
            const active = prefs.navigationPreset === id;
            return `
              <button type="button" class="hunger-persona-card ${active ? 'active' : ''}" data-nav-preset="${id}" aria-pressed="${active}">
                <div class="hunger-persona-top">
                  <span class="hunger-persona-title">${escapeHtml(this._t(meta.titleKey, id))}</span>
                  <span class="hunger-persona-badge">${escapeHtml(meta.badge)}</span>
                </div>
                <div class="hunger-persona-desc">${escapeHtml(this._t(meta.descKey, ''))}</div>
              </button>
            `;
          }).join('')}
        </div>
      </div>
    `;
  }

  _renderShortcutsTab() {
    const q = this._shortcutFilter.trim().toLowerCase();
    const actionIds = Object.keys(DEFAULT_KEYBINDINGS);
    const rows = actionIds.filter((actionId) => {
      if (!q) return true;
      const label = this._t(ACTION_LABEL_KEYS[actionId] || actionId, actionId).toLowerCase();
      const combo = this.userPreferences.getEffectiveKeybinding(actionId).toLowerCase();
      return label.includes(q) || actionId.toLowerCase().includes(q) || combo.includes(q);
    });

    return `
      <div class="hunger-prefs-section">
        <input type="text" class="hunger-shortcuts-filter" id="hunger-prefs-shortcut-filter" value="${escapeHtml(this._shortcutFilter)}" placeholder="${escapeHtml(this._t('prefs.shortcuts.filterPlaceholder', 'Filter actions or shortcuts...'))}" />
      </div>
      <div class="hunger-prefs-section">
        <table class="hunger-shortcuts-table">
          <thead>
            <tr>
              <th>${escapeHtml(this._t('prefs.shortcuts.action', 'Action'))}</th>
              <th>${escapeHtml(this._t('prefs.shortcuts.binding', 'Shortcut'))}</th>
              <th style="text-align:right;"></th>
            </tr>
          </thead>
          <tbody>
            ${rows.length === 0 ? `
              <tr>
                <td colspan="3" style="color: var(--b-text-secondary); padding: 14px 8px;">${escapeHtml(this._t('prefs.shortcuts.empty', 'No matching actions found.'))}</td>
              </tr>
            ` : rows.map((actionId) => {
              const label = this._t(ACTION_LABEL_KEYS[actionId] || actionId, actionId);
              const combo = this.userPreferences.getEffectiveKeybinding(actionId);
              const isRecording = this._recordingActionId === actionId;
              const isCustom = combo !== DEFAULT_KEYBINDINGS[actionId];
              const liveConflict = this.userPreferences.checkKeybindingConflict(actionId, combo);
              const conflict = (this._conflictNotice && this._conflictNotice.actionId === actionId)
                ? this._conflictNotice
                : liveConflict;
              const conflictLabel = conflict
                ? this._t(ACTION_LABEL_KEYS[conflict.conflictActionId] || conflict.conflictActionId, conflict.conflictActionId)
                : '';

              return `
                <tr data-action-row="${escapeHtml(actionId)}">
                  <td>
                    <div style="font-weight:500;">${escapeHtml(label)}</div>
                    ${conflict ? `
                      <div class="hunger-conflict-msg" role="alert">
                        <svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m10.29 3.86-8.48 14.7A2 2 0 0 0 3.54 21.5h16.92a2 2 0 0 0 1.73-2.94l-8.48-14.7a2 2 0 0 0-3.42 0Z"/><path d="M12 9v4"/><path d="M12 17h.01"/></svg>
                        <span>${escapeHtml(this._t('prefs.shortcuts.conflict', 'Conflicts with'))} ${escapeHtml(conflictLabel)} (${escapeHtml(conflict.combo)})</span>
                      </div>
                    ` : ''}
                  </td>
                  <td><kbd class="hunger-kbd">${escapeHtml(combo || '-')}</kbd></td>
                  <td style="text-align:right; white-space:nowrap;">
                    <button type="button" class="hunger-btn ${isRecording ? 'is-recording' : ''}" data-record-action="${escapeHtml(actionId)}">
                      ${escapeHtml(isRecording ? this._t('prefs.shortcuts.recording', 'Press key...') : this._t('prefs.shortcuts.record', 'Record Key'))}
                    </button>
                    <button type="button" class="hunger-btn" data-reset-action="${escapeHtml(actionId)}" ${isCustom ? '' : 'disabled style="opacity:0.48;cursor:default;"'}>
                      ${escapeHtml(this._t('prefs.shortcuts.reset', 'Reset'))}
                    </button>
                  </td>
                </tr>
              `;
            }).join('')}
          </tbody>
        </table>
      </div>
    `;
  }

  _bindEvents(dialog) {
    dialog.querySelector('#hunger-prefs-close')?.addEventListener('click', () => this.close());
    dialog.querySelector('#hunger-prefs-done')?.addEventListener('click', () => this.close());

    dialog.querySelectorAll('[data-prefs-tab]').forEach((btn) => {
      btn.addEventListener('click', () => {
        this._recordingActionId = null;
        this.activeTab = btn.dataset.prefsTab;
        this._render();
      });
    });

    // Appearance Tab bindings
    dialog.querySelectorAll('[data-theme-id]').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.userPreferences.update({ theme: btn.dataset.themeId });
      });
    });

    const scaleInput = dialog.querySelector('#hunger-prefs-ui-scale');
    const scaleVal = dialog.querySelector('#hunger-prefs-ui-scale-val');
    scaleInput?.addEventListener('input', (e) => {
      const val = parseFloat(e.target.value);
      if (!Number.isFinite(val)) return;
      if (scaleVal) scaleVal.textContent = `${Math.round(val * 100)}%`;
      this.userPreferences.update({ uiScale: val });
    });
    dialog.querySelector('#hunger-prefs-scale-reset')?.addEventListener('click', () => {
      this.userPreferences.update({ uiScale: 1.0 });
    });

    dialog.querySelectorAll('[data-density-id]').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.userPreferences.update({ density: btn.dataset.densityId });
      });
    });

    dialog.querySelectorAll('[data-sidebar-side]').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.userPreferences.update({ sidebarSide: btn.dataset.sidebarSide });
        this.app?.engine?.onResize?.();
      });
    });

    dialog.querySelectorAll('[data-inspector-mode]').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.userPreferences.update({ inspectorMode: btn.dataset.inspectorMode });
        this.app?.inspector?.render?.();
      });
    });

    dialog.querySelectorAll('[data-lang-id]').forEach((btn) => {
      btn.addEventListener('click', () => {
        this._setLang(btn.dataset.langId);
        this._render();
      });
    });

    // Navigation Tab bindings
    dialog.querySelectorAll('[data-nav-preset]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const preset = btn.dataset.navPreset;
        this.userPreferences.update({ navigationPreset: preset });
        const km = this.keymapTools || this.app?.blenderProTools;
        km?.setNavigationPreset?.(preset, false);
      });
    });

    // Shortcuts Tab bindings
    const filterEl = dialog.querySelector('#hunger-prefs-shortcut-filter');
    filterEl?.addEventListener('input', (e) => {
      const caret = e.target.selectionStart ?? e.target.value.length;
      this._shortcutFilter = e.target.value;
      this._render();
      const nextFilter = this._modal?.querySelector('#hunger-prefs-shortcut-filter');
      if (nextFilter) {
        nextFilter.focus();
        nextFilter.setSelectionRange(caret, caret);
      }
    });

    dialog.querySelectorAll('[data-record-action]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const actionId = btn.dataset.recordAction;
        this._recordingActionId = this._recordingActionId === actionId ? null : actionId;
        this._render();
      });
    });

    dialog.querySelectorAll('[data-reset-action]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const actionId = btn.dataset.resetAction;
        if (this._conflictNotice?.actionId === actionId) this._conflictNotice = null;
        this.userPreferences.resetKeybinding(actionId);
        this._render();
      });
    });

    // Footer Export / Import / Reset All
    dialog.querySelector('#hunger-prefs-export')?.addEventListener('click', () => {
      const json = this.userPreferences.exportJSON();
      const blob = new Blob([json], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'studio.hunger-prefs.json';
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    });

    const fileInput = dialog.querySelector('#hunger-prefs-import-file');
    dialog.querySelector('#hunger-prefs-import')?.addEventListener('click', () => {
      fileInput?.click();
    });
    fileInput?.addEventListener('change', async (e) => {
      const file = e.target.files?.[0];
      if (!file) return;
      try {
        const text = await file.text();
        const imported = this.userPreferences.importJSON(text);
        const km = this.keymapTools || this.app?.blenderProTools;
        if (imported?.navigationPreset) {
          km?.setNavigationPreset?.(imported.navigationPreset, false);
        }
        this._statusText = this._t('prefs.status.imported', 'Preferences imported.');
      } catch (err) {
        this._statusText = `${this._t('prefs.status.importError', 'Failed to import preferences:')} ${err.message}`;
      }
      this._render();
    });

    dialog.querySelector('#hunger-prefs-reset-all')?.addEventListener('click', () => {
      this._recordingActionId = null;
      this._conflictNotice = null;
      const defaults = this.userPreferences.reset();
      const km = this.keymapTools || this.app?.blenderProTools;
      km?.setNavigationPreset?.(defaults.navigationPreset, false);
      this._statusText = this._t('prefs.status.reset', 'All preferences restored to defaults.');
      this._render();
    });
  }
}

export default PreferencesDialog;

/**
 * @file command-palette.js
 * @description Command Palette (Ctrl+K), Quick Favorites (Q), and Alt+Context /
 * [data-cmd-id] pinning popup for Hunger 3D Studio.
 */

import { iconSvg } from './icons.js';
import { escapeHtml } from '../core/escape-html.js';
import { t, getLang } from '../core/i18n.js';
import { userPreferences as defaultPrefs } from '../core/user-preferences.js';

import {loadShell} from './shell-loader.js';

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

    this._installedPinRoots = new Set();
    this._listeners = new Set();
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
        for(const notify of this._listeners)notify();
      });
    }
  }

  registerCommand({ id, labelEn, labelVi = '', category = 'General', shortcut = '', source = 'core', run } = {}) {
    if (!id || typeof id !== 'string') return;
    this._commands.set(id, {
      id,
      labelEn: labelEn || id,
      labelVi: labelVi || labelEn || id,
      category: category || 'General',
      shortcut: shortcut || '',
      source,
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
      const result = cmd.source?.startsWith('addon:') ? cmd.run() : cmd.run?.(this.app);
      result?.catch?.(err => this.app?.notify?.(err.message, 'error'));
    } catch (err) {
      if (typeof console !== 'undefined' && console.error) {
        console.error(`[CommandPaletteUI] Failed running command "${cmd.id}":`, err);
      }
    }
  }

  // =========================================================================
  // 1. COMMAND PALETTE (#hunger-command-palette)
  // =========================================================================

  async _open(favorites) {
    this._close();
    this._dismissPinPopup();
    this.favorites=favorites;
    const ticket=this.ticket=Symbol();
    const shell=await loadShell();
    if(this.ticket!==ticket)return;
    this.dismiss=shell.palette({
      favorites, prefs:this.userPreferences, vi:getLang()==='vi', t,
      search:q=>this._computeFilteredCommands(q), label:cmd=>this._getDisplayLabel(cmd),
      run:cmd=>{if(this._commands.get(cmd.id)===cmd)this._executeCommand(cmd)},
      subscribe:fn=>{this._listeners.add(fn);return ()=>this._listeners.delete(fn)},
    },()=>{this._dismissPinPopup();this.dismiss=null});
  }
  _close(){this.ticket=null;this.dismiss?.()}
  openPalette(){return this._open(false)}
  closePalette(){if(!this.favorites)this._close()}
  openQuickFavorites(){return this._open(true)}
  closeQuickFavorites(){if(this.favorites)this._close()}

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
    (document.querySelector('dialog.studio-sheet[open]')||document.body).appendChild(popup);

    const vw = typeof window !== 'undefined' ? window.innerWidth : 1280;
    const vh = typeof window !== 'undefined' ? window.innerHeight : 800;
    const rect = popup.getBoundingClientRect();
    const left = Math.min(Math.max(8, clientX), Math.max(8, vw - rect.width - 8));
    const top = Math.min(Math.max(8, clientY), Math.max(8, vh - rect.height - 8));
    popup.style.left = `${left}px`;
    popup.style.top = `${top}px`;

    const parent = popup.parentElement;
    if (parent !== document.body) {
      const bounds=parent.getBoundingClientRect();
      popup.style.left=Math.max(0,Math.min(left-bounds.left,parent.clientWidth-rect.width))+'px';
      popup.style.top=Math.max(0,Math.min(top-bounds.top,parent.clientHeight-rect.height))+'px';
    }
    this._pinPopup = popup;
    setTimeout(() => {
      if(this._pinPopup!==popup)return;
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
    this._unbindRegistry?.();
    for(const root of this._installedPinRoots)root.removeEventListener('contextmenu',this._onContextMenu);
    this._installedPinRoots.clear();
    this._listeners.clear();
  }
}

export default CommandPaletteUI;

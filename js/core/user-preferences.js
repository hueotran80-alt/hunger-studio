/**
 * @file user-preferences.js
 * @description Persistent user personalization store for Hunger 3D Studio.
 * Manages theme, UI scale, density, navigation persona, sidebar side,
 * panel ratios, inspector mode, pinned properties, quick favorites,
 * custom keybindings, saved workspaces, and command frequency ranking.
 *
 * 100% safe to import in plain Node.js environments without window/localStorage.
 */

import {
  WORKSPACE_SCHEMA_VERSION,
  sanitizeWorkspaceEntry,
  sanitizeLiveWorkspaceLayout,
  sanitizeAreaLayout,
} from './workspace-schema.js';

export const STORAGE_KEY = 'hunger_user_prefs_v1';
const LEGACY_AREA_LAYOUT_KEY = 'wbs_workspace_layout_v1';

export const THEME_IDS = Object.freeze([
  'studio-graphite',
  'blender-classic',
  'obsidian-high-contrast',
  'daylight-studio',
]);

export const DENSITY_IDS = Object.freeze([
  'compact',
  'comfortable',
  'spacious',
]);

export const NAV_PRESET_IDS = Object.freeze([
  'blender-pro',
  'industry-standard',
  'laptop-trackpad',
  'creator-simple',
]);

export const SIDEBAR_SIDES = Object.freeze(['left', 'right']);
export const INSPECTOR_MODES = Object.freeze(['simple', 'pro']);

export const DEFAULT_KEYBINDINGS = Object.freeze({
  move: 'G',
  rotate: 'R',
  scale: 'S',
  focus: 'F',
  toggleEdit: 'Tab',
  toggleSidebar: 'N',
  duplicate: 'Shift+D',
  deleteObj: 'X',
  commandPalette: 'Ctrl+K',
  quickFavorites: 'Q',
  preferences: 'Ctrl+,',
  openProject: 'Ctrl+O',
  newProject: '',
});

/**
 * Browser/OS reserved shortcuts that web apps cannot reliably intercept across
 * Chrome/Safari/Edge/Firefox (e.g., new window, close tab, reload, quit).
 */
export const BROWSER_RESERVED_COMBOS = Object.freeze(new Set([
  'Ctrl+N',
  'Ctrl+Shift+N',
  'Ctrl+T',
  'Ctrl+Shift+T',
  'Ctrl+W',
  'Ctrl+Shift+W',
  'Ctrl+Q',
  'Ctrl+R',
  'Ctrl+Shift+R',
  'Ctrl+L',
]));

export function isBrowserReservedCombo(combo) {
  const normalized = normalizeKeyCombo(combo);
  return normalized ? BROWSER_RESERVED_COMBOS.has(normalized) : false;
}

export function isMacPlatform() {
  if (typeof navigator === 'undefined') return false;
  const plat = String(navigator.userAgentData?.platform || navigator.platform || navigator.userAgent || '');
  return /mac|iphone|ipad|ipod/i.test(plat);
}

export function formatKeyComboForPlatform(combo, isMac = isMacPlatform()) {
  const normalized = normalizeKeyCombo(combo);
  if (!normalized) return '';
  if (!isMac) return normalized;
  return normalized
    .replace(/\bCtrl\+/g, 'Cmd+')
    .replace(/\bAlt\+/g, 'Opt+');
}

const DEFAULT_QUICK_FAVORITES = Object.freeze([
  'cmd.focus',
  'cmd.preferences',
  'cmd.addCube',
  'cmd.toggleSidebar',
]);

const DEFAULT_PANEL_RATIOS = Object.freeze({
  sidebarVw: 21,
  dockDvh: 21,
});

const MODIFIER_TOKENS = new Set(['ctrl', 'control', 'alt', 'option', 'shift', 'meta', 'cmd', 'command']);

const KEY_ALIAS_MAP = Object.freeze({
  ' ': 'Space',
  spacebar: 'Space',
  space: 'Space',
  tab: 'Tab',
  esc: 'Escape',
  escape: 'Escape',
  del: 'Delete',
  delete: 'Delete',
  backspace: 'Backspace',
  enter: 'Enter',
  return: 'Enter',
  arrowup: 'ArrowUp',
  arrowdown: 'ArrowDown',
  arrowleft: 'ArrowLeft',
  arrowright: 'ArrowRight',
  comma: ',',
  period: '.',
  slash: '/',
  backslash: '\\',
});

function clampNumber(value, min, max, fallback) {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, num));
}

function clonePlain(value) {
  if (Array.isArray(value)) return value.map((item) => clonePlain(item));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = clonePlain(v);
    }
    return out;
  }
  return value;
}

/**
 * Normalizes a human-readable keybinding string (e.g. "ctrl + shift + d", "g", "ctrl+,")
 * into canonical form ("Ctrl+Shift+D", "G", "Ctrl+,").
 * Returns empty string if no non-modifier key is present.
 */
export function normalizeKeyCombo(rawCombo) {
  if (typeof rawCombo !== 'string') return '';
  const trimmed = rawCombo.trim();
  if (!trimmed) return '';

  // Support trailing '+' key like "Ctrl++" or "+"
  const rawParts = [];
  let buf = '';
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (ch === '+' && buf.trim().length > 0) {
      rawParts.push(buf.trim());
      buf = '';
    } else {
      buf += ch;
    }
  }
  if (buf.trim().length > 0) rawParts.push(buf.trim());

  let ctrl = false;
  let alt = false;
  let shift = false;
  let primary = '';

  for (const part of rawParts) {
    const lower = part.toLowerCase();
    if (lower === 'ctrl' || lower === 'control' || lower === 'cmd' || lower === 'command' || lower === 'meta') {
      ctrl = true;
      continue;
    }
    if (lower === 'alt' || lower === 'option') {
      alt = true;
      continue;
    }
    if (lower === 'shift') {
      shift = true;
      continue;
    }
    if (/^f([1-9]|1[0-2])$/i.test(part)) {
      primary = part.toUpperCase();
    } else if (KEY_ALIAS_MAP[lower]) {
      primary = KEY_ALIAS_MAP[lower];
    } else if (part.length === 1) {
      primary = /^[a-z]$/i.test(part) ? part.toUpperCase() : part;
    } else {
      primary = part.charAt(0).toUpperCase() + part.slice(1);
    }
  }

  if (!primary) return '';

  const tokens = [];
  if (ctrl) tokens.push('Ctrl');
  if (alt) tokens.push('Alt');
  if (shift) tokens.push('Shift');
  tokens.push(primary);
  return tokens.join('+');
}

/**
 * Converts a KeyboardEvent (or compatible object) to canonical key combo string.
 * Returns '' if the event is only a modifier key press.
 */
export function keyEventToCombo(event) {
  if (!event) return '';
  const rawKey = typeof event.key === 'string' ? event.key : '';
  const rawCode = typeof event.code === 'string' ? event.code : '';
  const lowerKey = rawKey.toLowerCase();

  if (MODIFIER_TOKENS.has(lowerKey)) return '';

  let primary = '';
  if (rawCode.startsWith('Key') && rawCode.length === 4) {
    primary = rawCode.slice(3).toUpperCase();
  } else if (rawCode.startsWith('Digit') && rawCode.length === 6) {
    primary = rawCode.slice(5);
  } else if (rawCode === 'Comma' || rawKey === ',') {
    primary = ',';
  } else if (rawCode === 'Period' || rawKey === '.') {
    primary = '.';
  } else if (rawCode === 'Slash' || rawKey === '/') {
    primary = '/';
  } else if (rawCode === 'Backslash' || rawKey === '\\') {
    primary = '\\';
  } else if (rawCode === 'Space' || rawKey === ' ') {
    primary = 'Space';
  } else if (/^F([1-9]|1[0-2])$/i.test(rawKey)) {
    primary = rawKey.toUpperCase();
  } else if (KEY_ALIAS_MAP[lowerKey]) {
    primary = KEY_ALIAS_MAP[lowerKey];
  } else if (rawKey.length === 1) {
    primary = /^[a-z]$/i.test(rawKey) ? rawKey.toUpperCase() : rawKey;
  } else if (rawKey) {
    primary = rawKey.charAt(0).toUpperCase() + rawKey.slice(1);
  }

  if (!primary) return '';

  const tokens = [];
  if (event.ctrlKey || event.metaKey) tokens.push('Ctrl');
  if (event.altKey) tokens.push('Alt');
  if (event.shiftKey) tokens.push('Shift');
  tokens.push(primary);
  return tokens.join('+');
}

export function createDefaultPreferences() {
  return {
    schemaVersion: WORKSPACE_SCHEMA_VERSION,
    theme: 'blender-classic',
    uiScale: 1.0,
    density: 'comfortable',
    navigationPreset: 'blender-pro',
    sidebarSide: 'right',
    panelRatios: { ...DEFAULT_PANEL_RATIOS },
    inspectorMode: 'pro',
    pinnedProperties: [],
    quickFavorites: [...DEFAULT_QUICK_FAVORITES],
    customKeybindings: {},
    savedWorkspaces: [],
    workspaceLayout: null,
    commandFrequency: {},
  };
}

function sanitizePreferences(raw, base = createDefaultPreferences()) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const next = clonePlain(base);

  if (typeof src.theme === 'string' && THEME_IDS.includes(src.theme)) {
    next.theme = src.theme;
  }
  if (src.uiScale !== undefined) {
    next.uiScale = Math.round(clampNumber(src.uiScale, 0.90, 1.35, next.uiScale) * 100) / 100;
  }
  if (typeof src.density === 'string' && DENSITY_IDS.includes(src.density)) {
    next.density = src.density;
  }
  if (typeof src.navigationPreset === 'string' && NAV_PRESET_IDS.includes(src.navigationPreset)) {
    next.navigationPreset = src.navigationPreset;
  }
  if (typeof src.sidebarSide === 'string' && SIDEBAR_SIDES.includes(src.sidebarSide)) {
    next.sidebarSide = src.sidebarSide;
  }
  if (src.panelRatios && typeof src.panelRatios === 'object') {
    next.panelRatios = {
      sidebarVw: Math.round(clampNumber(src.panelRatios.sidebarVw, 14, 42, next.panelRatios.sidebarVw) * 10) / 10,
      dockDvh: Math.round(clampNumber(src.panelRatios.dockDvh, 14, 65, next.panelRatios.dockDvh) * 10) / 10,
    };
  }
  if (typeof src.inspectorMode === 'string' && INSPECTOR_MODES.includes(src.inspectorMode)) {
    next.inspectorMode = src.inspectorMode;
  }
  if (Array.isArray(src.pinnedProperties)) {
    const seen = new Set();
    next.pinnedProperties = src.pinnedProperties
      .filter((id) => typeof id === 'string' && id.trim().length > 0)
      .map((id) => id.trim())
      .filter((id) => {
        if (seen.has(id)) return false;
        seen.add(id);
        return true;
      });
  }
  if (Array.isArray(src.quickFavorites)) {
    const seen = new Set();
    next.quickFavorites = src.quickFavorites
      .filter((id) => typeof id === 'string' && id.trim().length > 0)
      .map((id) => id.trim())
      .filter((id) => {
        if (seen.has(id)) return false;
        seen.add(id);
        return true;
      });
  }
  if (src.customKeybindings && typeof src.customKeybindings === 'object' && !Array.isArray(src.customKeybindings)) {
    const cleaned = {};
    for (const [actionId, combo] of Object.entries(src.customKeybindings)) {
      if (typeof actionId !== 'string' || !actionId.trim()) continue;
      const norm = normalizeKeyCombo(combo);
      if (norm && !isBrowserReservedCombo(norm) && norm !== DEFAULT_KEYBINDINGS[actionId]) {
        cleaned[actionId.trim()] = norm;
      }
    }
    next.customKeybindings = cleaned;
  }
  if (Array.isArray(src.savedWorkspaces)) {
    const seenIds = new Set();
    const list = [];
    src.savedWorkspaces.forEach((ws, idx) => {
      const clean = sanitizeWorkspaceEntry(ws, idx);
      if (clean && !seenIds.has(clean.id)) {
        seenIds.add(clean.id);
        list.push(clean);
      }
    });
    next.savedWorkspaces = list;
  }
  if (src.workspaceLayout !== undefined) {
    next.workspaceLayout = sanitizeLiveWorkspaceLayout(src.workspaceLayout);
  }
  if (src.commandFrequency && typeof src.commandFrequency === 'object' && !Array.isArray(src.commandFrequency)) {
    const freq = {};
    for (const [cmdId, count] of Object.entries(src.commandFrequency)) {
      if (typeof cmdId !== 'string' || !cmdId.trim()) continue;
      const n = Math.floor(Number(count));
      if (Number.isFinite(n) && n > 0) {
        freq[cmdId.trim()] = n;
      }
    }
    next.commandFrequency = freq;
  }

  return next;
}

export class UserPreferencesStore {
  constructor(options = {}) {
    this.storageKey = typeof options.storageKey === 'string' && options.storageKey ? options.storageKey : STORAGE_KEY;
    this._storage = options.storage || null;
    this._listeners = new Set();
    this._prefs = createDefaultPreferences();

    if (options.autoLoad !== false) {
      this._loadFromStorage();
    }
  }

  _getStorage() {
    if (this._storage) return this._storage;
    try {
      if (typeof localStorage !== 'undefined') return localStorage;
    } catch (_) {
      /* ignore restricted storage */
    }
    return null;
  }

  _loadFromStorage() {
    const storage = this._getStorage();
    if (!storage) return;
    try {
      const raw = storage.getItem(this.storageKey);
      if (raw) {
        const parsed = JSON.parse(raw);
        this._prefs = sanitizePreferences(parsed, createDefaultPreferences());
      }
      // One-time legacy migration from standalone wbs_workspace_layout_v1 into unified schema v2.
      if (!this._prefs.workspaceLayout?.areaTree) {
        const legacyRaw = storage.getItem(LEGACY_AREA_LAYOUT_KEY);
        if (legacyRaw) {
          const migratedArea = sanitizeAreaLayout(JSON.parse(legacyRaw));
          if (migratedArea) {
            this._prefs = {
              ...this._prefs,
              workspaceLayout: sanitizeLiveWorkspaceLayout({
                ...(this._prefs.workspaceLayout || {}),
                areaTree: migratedArea,
              }),
            };
          }
        }
      }
    } catch (_) {
      this._prefs = createDefaultPreferences();
    }
  }

  getWorkspaceLayout() {
    return clonePlain(this._prefs.workspaceLayout || null);
  }

  setWorkspaceLayout(patch) {
    if (patch === null) {
      this._prefs = { ...this._prefs, workspaceLayout: null };
      this._persist();
      this._emit();
      return null;
    }
    if (!patch || typeof patch !== 'object') return this.getWorkspaceLayout();
    const merged = {
      ...(this._prefs.workspaceLayout || {}),
      ...patch,
    };
    this._prefs = {
      ...this._prefs,
      workspaceLayout: sanitizeLiveWorkspaceLayout(merged),
    };
    this._persist();
    this._emit();
    return this.getWorkspaceLayout();
  }

  _persist() {
    const storage = this._getStorage();
    if (!storage) return;
    try {
      storage.setItem(this.storageKey, JSON.stringify(this._prefs));
    } catch (_) {
      /* ignore quota / privacy errors */
    }
  }

  getAll() {
    return clonePlain(this._prefs);
  }

  get(key) {
    if (typeof key !== 'string') return undefined;
    return clonePlain(this._prefs[key]);
  }

  update(patch) {
    if (!patch || typeof patch !== 'object') return this.getAll();
    const merged = {
      ...this._prefs,
      ...patch,
    };
    if (patch.panelRatios && typeof patch.panelRatios === 'object') {
      merged.panelRatios = { ...this._prefs.panelRatios, ...patch.panelRatios };
    }
    this._prefs = sanitizePreferences(merged, this._prefs);
    this._persist();
    this.applyToDOM();
    this._emit();
    return this.getAll();
  }

  reset() {
    this._prefs = createDefaultPreferences();
    this._persist();
    this.applyToDOM();
    this._emit();
    return this.getAll();
  }

  applyToDOM(doc = typeof document !== 'undefined' ? document : null) {
    if (!doc || !doc.documentElement) return;
    const prefs = this._prefs;
    const root = doc.documentElement;
    if (root.dataset) {
      root.dataset.theme = prefs.theme;
      root.dataset.density = prefs.density;
    }
    if (root.style && typeof root.style.setProperty === 'function') {
      root.style.setProperty('--ui-scale', String(prefs.uiScale));
      root.style.setProperty('--user-sidebar-vw', `${prefs.panelRatios.sidebarVw}vw`);
      root.style.setProperty('--user-dock-vh', `${prefs.panelRatios.dockDvh}dvh`);
    }
    if (doc.body && doc.body.dataset) {
      doc.body.dataset.sidebarSide = prefs.sidebarSide;
      doc.body.dataset.inspectorMode = prefs.inspectorMode;
    }
  }

  onChange(listener) {
    if (typeof listener !== 'function') return () => {};
    this._listeners.add(listener);
    return () => this._listeners.delete(listener);
  }

  _emit() {
    const snapshot = this.getAll();
    for (const listener of this._listeners) {
      try {
        listener(snapshot);
      } catch (err) {
        if (typeof console !== 'undefined' && console.warn) {
          console.warn('[UserPreferencesStore] listener error:', err);
        }
      }
    }
  }

  getEffectiveKeybinding(actionId) {
    if (typeof actionId !== 'string' || !actionId) return '';
    const custom = this._prefs.customKeybindings?.[actionId];
    if (typeof custom === 'string' && custom.trim()) {
      return normalizeKeyCombo(custom);
    }
    return DEFAULT_KEYBINDINGS[actionId] || '';
  }

  checkKeybindingConflict(actionId, combo) {
    const normalized = normalizeKeyCombo(combo);
    if (!normalized) return null;
    const actionIds = new Set([
      ...Object.keys(DEFAULT_KEYBINDINGS),
      ...Object.keys(this._prefs.customKeybindings || {}),
    ]);
    for (const otherId of actionIds) {
      if (otherId === actionId) continue;
      if (this.getEffectiveKeybinding(otherId) === normalized) {
        return { conflictActionId: otherId, combo: normalized };
      }
    }
    return null;
  }

  setKeybinding(actionId, combo) {
    if (typeof actionId !== 'string' || !actionId.trim()) return '';
    const key = actionId.trim();
    const normalized = normalizeKeyCombo(combo);
    if (!normalized || isBrowserReservedCombo(normalized)) return '';

    const nextBindings = { ...(this._prefs.customKeybindings || {}) };
    if (normalized === DEFAULT_KEYBINDINGS[key]) {
      delete nextBindings[key];
    } else {
      nextBindings[key] = normalized;
    }

    this._prefs = {
      ...this._prefs,
      customKeybindings: nextBindings,
    };
    this._persist();
    this._emit();
    return normalized;
  }

  resetKeybinding(actionId) {
    if (typeof actionId !== 'string' || !actionId.trim()) return;
    const nextBindings = { ...(this._prefs.customKeybindings || {}) };
    if (!Object.prototype.hasOwnProperty.call(nextBindings, actionId)) return;
    delete nextBindings[actionId];
    this._prefs = {
      ...this._prefs,
      customKeybindings: nextBindings,
    };
    this._persist();
    this._emit();
  }

  isPropertyPinned(propId) {
    return this._prefs.pinnedProperties.includes(propId);
  }

  togglePinnedProperty(propId) {
    if (typeof propId !== 'string' || !propId.trim()) return false;
    const id = propId.trim();
    const exists = this._prefs.pinnedProperties.includes(id);
    const nextPinned = exists
      ? this._prefs.pinnedProperties.filter((p) => p !== id)
      : [...this._prefs.pinnedProperties, id];
    this._prefs = {
      ...this._prefs,
      pinnedProperties: nextPinned,
    };
    this._persist();
    this._emit();
    return !exists;
  }

  isQuickFavorite(cmdId) {
    return this._prefs.quickFavorites.includes(cmdId);
  }

  toggleQuickFavorite(cmdId) {
    if (typeof cmdId !== 'string' || !cmdId.trim()) return false;
    const id = cmdId.trim();
    const exists = this._prefs.quickFavorites.includes(id);
    const nextFavs = exists
      ? this._prefs.quickFavorites.filter((c) => c !== id)
      : [...this._prefs.quickFavorites, id];
    this._prefs = {
      ...this._prefs,
      quickFavorites: nextFavs,
    };
    this._persist();
    this._emit();
    return !exists;
  }

  recordCommandUse(cmdId) {
    if (typeof cmdId !== 'string' || !cmdId.trim()) return 0;
    const id = cmdId.trim();
    const prev = Number(this._prefs.commandFrequency?.[id]) || 0;
    const nextCount = prev + 1;
    this._prefs = {
      ...this._prefs,
      commandFrequency: {
        ...(this._prefs.commandFrequency || {}),
        [id]: nextCount,
      },
    };
    this._persist();
    this._emit();
    return nextCount;
  }

  saveCustomWorkspace(ws) {
    const incoming = ws && typeof ws === 'object' ? { ...ws } : {};
    if (!incoming.id || typeof incoming.id !== 'string' || !incoming.id.trim()) {
      incoming.id = `ws_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
    }
    const clean = sanitizeWorkspaceEntry(incoming, this._prefs.savedWorkspaces.length);
    if (!clean) return null;

    const existingIdx = this._prefs.savedWorkspaces.findIndex((item) => item.id === clean.id);
    const nextList = [...this._prefs.savedWorkspaces];
    if (existingIdx >= 0) {
      nextList[existingIdx] = clean;
    } else {
      nextList.push(clean);
    }

    this._prefs = {
      ...this._prefs,
      savedWorkspaces: nextList,
    };
    this._persist();
    this._emit();
    return clonePlain(clean);
  }

  deleteCustomWorkspace(id) {
    if (typeof id !== 'string' || !id.trim()) return false;
    const prevLen = this._prefs.savedWorkspaces.length;
    const nextList = this._prefs.savedWorkspaces.filter((ws) => ws.id !== id);
    if (nextList.length === prevLen) return false;
    this._prefs = {
      ...this._prefs,
      savedWorkspaces: nextList,
    };
    this._persist();
    this._emit();
    return true;
  }

  exportJSON() {
    return JSON.stringify(
      {
        version: 1,
        app: 'hunger-3d-studio',
        exportedAt: new Date().toISOString(),
        prefs: this.getAll(),
      },
      null,
      2
    );
  }

  importJSON(jsonInput) {
    let parsed = jsonInput;
    if (typeof jsonInput === 'string') {
      try {
        parsed = JSON.parse(jsonInput);
      } catch (err) {
        throw new Error(`Invalid preferences JSON: ${err.message}`);
      }
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('Preferences payload must be a JSON object.');
    }
    const candidate = (parsed.prefs && typeof parsed.prefs === 'object' && !Array.isArray(parsed.prefs))
      ? parsed.prefs
      : parsed;

    this._prefs = sanitizePreferences(candidate, createDefaultPreferences());
    this._persist();
    this.applyToDOM();
    this._emit();
    return this.getAll();
  }
}

export const userPreferences = new UserPreferencesStore();
export default userPreferences;

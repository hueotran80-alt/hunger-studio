/**
 * 1C Hybrid Outer Workspace Host powered by `dockview-core` (MIT).
 *
 * Ownership Contract:
 * - Dockview exclusively owns outer panels (`viewport`, `bottom-dock`, `outliner`, `inspector`):
 *   docking, tab groups, drag-and-drop, floating panels, sash resizing, outer serialization.
 * - WorkspaceAreaManager exclusively owns inner 3D viewport BSP split/join/Quad/cameras/scissors.
 * - WebGPU `<canvas>` inside `.blender-viewport-container` is reparented intact (`renderer:'always'`,
 *   `reuseExistingPanels:true`) and is never recreated or lost.
 * - Never loaded in Motion boot; suspends cleanly for Motion or narrow `<=1024px` drawers.
 *
 * File: js/ui/dockview-workspace.js
 */
import { createDockview } from 'dockview-core';
import { sanitizeDockviewLayout } from '../core/workspace-schema.js';
import { t } from '../core/i18n.js';
import { PANEL_META, clearMobileDrawerClasses, createDockviewChrome, defaultDockLayout } from './dockview-chrome.js';
const STUDIO_DOCKVIEW_THEME = { name: 'hunger-studio', className: 'dockview-theme-studio' };
const MOBILE_MEDIA_QUERY = '(max-width: 860px)';
export class DockviewWorkspaceHost {
  constructor(app, options = {}) {
    this.app = app;
    this.onPersist = typeof options.onPersist === 'function' ? options.onPersist : null;
    this.api = null;
    this.hostEl = null;
    this._active = false;
    this._suspended = false;
    this._disposed = false;
    this._suppressEvents = false;
    this._layoutRaf = null;
    this._persistTimer = null;
    this._lastSerialized = null;
    this._bottomDockHidden = false;
    this._lastBottomDockHeight = 0;
    this._sidebarSide = 'right';
    this._homes = new Map();
    this._disposables = [];
    this._mediaQuery = null;
    this._onMediaChange = null;
    this._onWindowBlur = null;
  }
  get isActive() {
    return this._active && !this._suspended && Boolean(this.api);
  }
  _captureHomes() {
    if (this._homes.size > 0) return;
    for (const [id, el] of [
      ['viewport', document.querySelector('.blender-viewport-container')],
      ['bottom-dock', document.getElementById('bottom-dock')],
      ['outliner', document.getElementById('outliner-panel')],
      ['inspector', document.getElementById('inspector-panel')],
    ]) {
      if (el?.parentElement) this._homes.set(id, { el, parent: el.parentElement, nextSibling: el.nextSibling });
    }
  }
  _returnToHome(panelId) {
    const h = this._homes.get(panelId);
    if (!h?.el || !h.parent || h.el.parentElement === h.parent) return;
    if (h.nextSibling?.parentElement === h.parent) h.parent.insertBefore(h.el, h.nextSibling);
    else h.parent.appendChild(h.el);
  }
  _restoreAllToStaticHomes() {
    for (const id of this._homes.keys()) this._returnToHome(id);
  }
  _ensureHostElement() {
    if (this.hostEl?.isConnected) return this.hostEl;
    let host = document.getElementById('studio-dockview-host');
    if (!host) {
      const workspace = document.querySelector('.blender-main-layout');
      if (!workspace) return null;
      host = document.createElement('div');
      host.id = 'studio-dockview-host';
      host.setAttribute('data-dockview-owner', 'hybrid-1c');
      const toolbar = workspace.querySelector('.blender-toolbar');
      if (toolbar?.nextSibling) workspace.insertBefore(host, toolbar.nextSibling);
      else workspace.appendChild(host);
    }
    this.hostEl = host;
    return host;
  }
  init({ initialLayout = null, sidebarSide = 'right', panelRatios = null, dockHidden = false } = {}) {
    if (this._disposed) return false;
    this._captureHomes();
    if (!this._homes.has('viewport')) return false;
    this._sidebarSide = sidebarSide === 'left' ? 'left' : 'right';
    this._bottomDockHidden = Boolean(dockHidden);
    this._lastSerialized = sanitizeDockviewLayout(initialLayout);
    if (!this._ensureHostElement()) return false;
    if (typeof window !== 'undefined') {
      this._onMediaChange = () => this._syncResponsiveState();
      this._onWindowBlur = () => {
        if (this.isActive) document.dispatchEvent(new PointerEvent('pointercancel', { bubbles: true }));
      };
      if (window.matchMedia) {
        this._mediaQuery = window.matchMedia(MOBILE_MEDIA_QUERY);
        this._mediaQuery.addEventListener?.('change', this._onMediaChange);
      }
      window.addEventListener('resize', this._onMediaChange);
      window.addEventListener('blur', this._onWindowBlur);
    }
    if (this._shouldSuspendNow()) {
      this._suspended = true;
      document.body.classList.remove('dockview-active');
      return true;
    }
    return this._mountDockview({ initialLayout: this._lastSerialized, panelRatios });
  }
  _shouldSuspendNow() {
    return (
      document.body.classList.contains('workspace-motion') ||
      Boolean(this._mediaQuery?.matches) ||
      (typeof window !== 'undefined' && window.innerWidth <= 860)
    );
  }
  _mountDockview({ initialLayout = null, panelRatios = null } = {}) {
    if (this.api) return true;
    const host = this._ensureHostElement();
    if (!host) return false;
    // Compute the grid off-document. Reading the dimensions of each new group
    // with the full Inspector/Timeline attached would force synchronous layout.
    const parent = host.parentElement;
    const next = host.nextSibling;
    const width = parent.clientWidth - (parent.querySelector('.blender-toolbar')?.offsetWidth || 0);
    const height = parent.clientHeight;
    const vpEl = this._homes.get('viewport')?.el;
    const vpSize = vpEl ? { vpW: vpEl.offsetWidth || 0, vpH: vpEl.offsetHeight || 0 } : null;
    host.remove();
    try { this._createGrid(host, width, height, initialLayout, panelRatios, vpSize); }
    catch (error) { this._teardownApi(); this._restoreAllToStaticHomes(); throw error; }
    finally { parent.insertBefore(host, next); }
    clearMobileDrawerClasses();
    document.body.classList.add('dockview-active');
    this._scheduleResizeAndSync(false);
    return true;
  }
  _createGrid(host, width, height, initialLayout, panelRatios, vpSize = null) {
    const api = createDockview(host, {
      theme: STUDIO_DOCKVIEW_THEME,
      defaultRenderer: 'always',
      defaultTabComponent: 'studio',
      disableDnd: true,
      floatingGroupBounds: 'boundedWithinViewport',
      floatingGroupDragHandle: 'tabbar',
      ...createDockviewChrome(this),
    });
    this.api = api;
    api.layout(width, height);
    this._active = true;
    this._suspended = false;
    this._suppressEvents = true;
    try {
      const sanitized = sanitizeDockviewLayout(initialLayout);
      let loaded = false;
      if (sanitized) {
        try {
          api.fromJSON(sanitized);
          loaded = Boolean(api.getPanel('viewport'));
        } catch (err) {
          console.warn('[Dockview] Invalid saved layout, building default:', err);
          api.clear();
        }
      }
      if (!loaded) this._buildDefaultLayout(panelRatios, width, height, vpSize);
      if (this._bottomDockHidden) this._applyBottomDockVisibility(false);
      this._syncViewportGroupHeader();
    } finally {
      this._suppressEvents = false;
    }
    const blockViewportMerge = (e) => {
      if (e.group?.panels?.some((p) => p.id === 'viewport') && (e.position === 'center' || e.kind === 'tab' || e.kind === 'header_space')) e.preventDefault();
    };
    this._disposables.push(
      api.onWillShowOverlay(blockViewportMerge),
      api.onWillDrop(blockViewportMerge),
      api.onDidLayoutChange(() => this._onLayoutChanged()),
      api.onDidMovePanel(() => this._syncViewportGroupHeader()),
      api.onDidAddPanel(() => this._syncViewportGroupHeader()),
      api.onDidRemovePanel(panel => {
        this._syncViewportGroupHeader();
        if (this._suppressEvents) return;
        if (panel.id === 'bottom-dock') queueMicrotask(() => {
          if (this.api === api && !api.getPanel(panel.id)) this.app.blenderProTools?.toggleBottomDock(true);
        });
        if (panel.id !== 'viewport') return;
        // A move also removes a panel transiently. Wait for the transaction to finish.
        queueMicrotask(() => {
          if (this.api !== api || !this.isActive || api.getPanel('viewport')) return;
          api.addPanel({ id: 'viewport', component: 'viewport', title: t('dv.viewport', '3D Viewport'),
            position: { direction: this._sidebarSide === 'right' ? 'left' : 'right' } });
          if (api.hasMaximizedGroup()) api.exitMaximizedGroup();
          this._scheduleResizeAndSync(true);
        });
      })
    );
  }
  _buildDefaultLayout(panelRatios, width = this.hostEl.clientWidth, height = this.hostEl.clientHeight, vpSize = null) {
    if (!this.api) return;
    const ratios = panelRatios || this.app?.userPreferences?.get?.('panelRatios') || { sidebarVw: 21, dockDvh: 21 };
    const totalH = Math.max(480, height);
    const rawSideW = vpSize?.vpW > 0 ? width - vpSize.vpW : (window.innerWidth * (ratios.sidebarVw || 21)) / 100;
    const rawDockH = vpSize?.vpH > 0 ? totalH - vpSize.vpH : (window.innerHeight * (ratios.dockDvh || 21)) / 100;
    const sidebarW = Math.round(Math.max(200, Math.min(520, rawSideW)));
    const dockH = Math.round(Math.max(120, Math.min(totalH * 0.65, rawDockH)));
    const outlinerH = Math.round(Math.max(160, totalH * 0.34));
    this.api.fromJSON(defaultDockLayout(width, totalH, sidebarW, dockH, outlinerH, this._sidebarSide));
    this._syncViewportGroupHeader();
  }
  _syncViewportGroupHeader() {
    const vp = this.api?.getPanel('viewport');
    if (vp?.group) {
      vp.group.header.hidden = vp.group.panels.length === 1 && vp.group.panels[0].id === 'viewport';
    }
    const bd = this.api?.getPanel('bottom-dock');
    if (bd?.group) {
      bd.group.header.hidden = bd.group.api.location.type !== 'floating' && bd.group.panels.length === 1 && bd.group.panels[0].id === 'bottom-dock';
    }
  }
  _onLayoutChanged() {
    if (this._suppressEvents || !this.isActive) return;
    this._syncViewportGroupHeader();
    this._scheduleResizeAndSync(true);
  }
  _scheduleResizeAndSync(shouldPersist = true) {
    this._persistNext ||= shouldPersist;
    if (this._layoutRaf !== null) return;
    this._layoutRaf = requestAnimationFrame(() => {
      this._layoutRaf = null;
      if (!this.isActive) return;
      if (!this.app?.engine?.resizeObserver) this.app?.engine?.onResize?.();
      this.app?.areaManager?._refreshMountedEditors?.();
      if (!this._persistNext) return;
      this._persistNext = false;
      this.app?.timelineUI?.onShow?.(); this.app?.graphEditor?.onShow?.();
      this.app?.uvEditor?.onShow?.(); this.app?.shaderEditor?._renderWires?.();
      this._syncRatiosFromDockview();
      clearTimeout(this._persistTimer);
      this._persistTimer = setTimeout(() => { this._persistTimer = null; this._emitPersist(); }, 180);
    });
  }
  _syncRatiosFromDockview() {
    if (!this.api || !this.app?.userPreferences) return;
    const inspector = this.api.getPanel('inspector') || this.api.getPanel('outliner');
    const bottomDock = this.api.getPanel('bottom-dock');
    const cur = this.app.userPreferences.get('panelRatios') || { sidebarVw: 21, dockDvh: 21 };
    let nextSidebarVw = cur.sidebarVw;
    let nextDockDvh = cur.dockDvh;
    if (inspector?.group?.api?.location?.type === 'grid') {
      const w = inspector.group.api.width;
      if (Number.isFinite(w) && w >= 180 && window.innerWidth > 0) {
        nextSidebarVw = Math.round(Math.max(14, Math.min(42, (w / window.innerWidth) * 100)) * 10) / 10;
      }
    }
    if (bottomDock?.group?.api?.location?.type === 'grid') {
      const h = bottomDock.group.api.height;
      if (Number.isFinite(h) && h >= 100 && window.innerHeight > 0) {
        this._lastBottomDockHeight = h;
        nextDockDvh = Math.round(Math.max(14, Math.min(65, (h / window.innerHeight) * 100)) * 10) / 10;
      }
    }
    if (nextSidebarVw !== cur.sidebarVw || nextDockDvh !== cur.dockDvh) {
      document.documentElement.style.setProperty('--user-sidebar-vw', `${nextSidebarVw}vw`);
      document.documentElement.style.setProperty('--user-dock-vh', `${nextDockDvh}dvh`);
      this.app.userPreferences.update({ panelRatios: { sidebarVw: nextSidebarVw, dockDvh: nextDockDvh } });
    }
  }
  _emitPersist() {
    if (!this.isActive || this._suppressEvents) return;
    const layout = this.exportLayout();
    if (layout) { this._lastSerialized = layout; this.onPersist?.(layout); }
  }
  exportLayout() {
    if (this.api && this.isActive) { try { return sanitizeDockviewLayout(this.api.toJSON()); } catch (_) {} }
    return this._lastSerialized;
  }
  importLayout(rawLayout) {
    const clean = sanitizeDockviewLayout(rawLayout);
    if (!clean) return false;
    this._lastSerialized = clean;
    if (!this.isActive || !this.api) return true;
    this._suppressEvents = true;
    try {
      this.api.fromJSON(clean, { reuseExistingPanels: true });
      this._bottomDockHidden = !this.api.getPanel('bottom-dock');
      document.body.classList.toggle('app-no-bottom-dock', this._bottomDockHidden);
      this._syncFloatingGroupSizes(clean.floatingGroups);
      this._syncViewportGroupHeader();
    } catch (err) {
      console.warn('[Dockview] importLayout failed, keeping current layout:', err);
      return false;
    } finally {
      this._suppressEvents = false;
    }
    this._scheduleResizeAndSync(true);
    return true;
  }
  resetLayout() {
    if (!this.api || !this.isActive) return false;
    this._suppressEvents = true;
    try {
      this._restoreAllToStaticHomes();
      this.api.clear();
      this._bottomDockHidden = false;
      document.body.classList.remove('app-no-bottom-dock', 'app-fullscreen-viewport');
      this._buildDefaultLayout(this.app?.userPreferences?.get?.('panelRatios'));
    } finally {
      this._suppressEvents = false;
    }
    this._scheduleResizeAndSync(true);
    return true;
  }
  _syncFloatingGroupSizes(floatingSpecs = null) {
    if (!this.api) return;
    const specMap = new Map();
    for (const fg of Array.isArray(floatingSpecs) ? floatingSpecs : []) {
      for (const pid of fg?.data?.views || []) if (fg?.position) specMap.set(pid, fg.position);
    }
    const fgs = this.api.component?.floatingGroups;
    const list = Array.isArray(fgs) && fgs.length ? fgs : this.api.groups.filter((g) => g.api.location.type === 'floating');
    for (const item of list) {
      const g = item.group || item;
      const rc = g?.element?.closest?.('.dv-resize-container');
      const spec = specMap.get(g?.activePanel?.id || g?.panels?.[0]?.id);
      const w = Math.max(180, Math.round(spec?.width || rc?.clientWidth || 340));
      const h = Math.max(140, Math.round((spec?.height || rc?.clientHeight || 360) - (item.overlay?.headerHeight || 22)));
      if (item.gridview?.layout) item.gridview.layout(w, h);
      else g?.api?.setSize?.({ width: w, height: h });
    }
  }
  floatPanel(panelId, rect = null) {
    if (!this.isActive || !this.api || panelId === 'viewport') return false;
    const panel = this.api.getPanel(panelId);
    if (!panel) return false;
    const box = rect || {
      width: 360, height: 380, x: Math.max(24, Math.round((this.api.width - 360) * 0.5)), y: 44,
    };
    this.api.addFloatingGroup(panel, box);
    // Lay out floating nested gridview immediately without triggering gridview.layout(0,0) race.
    this._syncFloatingGroupSizes([{ data: { views: [panelId] }, position: box }]);
    this._scheduleResizeAndSync(true);
    return true;
  }
  dockPanelBack(panelId) {
    if (!this.isActive || !this.api || !panelId || panelId === 'viewport') return false;
    const panel = this.api.getPanel(panelId);
    const vp = this.api.getPanel('viewport');
    if (!panel || !vp) return false;
    const direction = panelId === 'bottom-dock' ? 'below' : (this._sidebarSide === 'left' ? 'left' : 'right');
    const sibling = panelId === 'inspector' ? this.api.getPanel('outliner') : null;
    if (sibling && sibling.group.api.location.type === 'grid') {
      panel.api.moveTo({ group: sibling.group, position: 'bottom' });
    } else {
      panel.api.moveTo({ group: vp.group, position: direction === 'below' ? 'bottom' : direction });
    }
    this._scheduleResizeAndSync(true);
    return true;
  }
  openSidebar(id) {
    if (!this.isActive || !PANEL_META[id]?.sidebar) return false;
    let panel = this.api.getPanel(id);
    if (!panel) {
      const other = this.api.getPanel(id === 'outliner' ? 'inspector' : 'outliner');
      const position = other?.group?.api.location.type === 'grid'
        ? { referencePanel: other, direction: id === 'outliner' ? 'above' : 'below' }
        : { direction: this._sidebarSide };
      const meta = PANEL_META[id];
      panel = this.api.addPanel({ id, component: id, title: t(meta.titleKey, meta.fallback), position });
    }
    if (this.api.hasMaximizedGroup() && !panel.group.api.isMaximized()) this.api.exitMaximizedGroup();
    panel.api.setActive();
    const el = this._homes.get(id)?.el;
    return Boolean(el?.isConnected && el.offsetWidth && el.offsetHeight);
  }
  setSidebarSide(side) {
    const next = side === 'left' ? 'left' : 'right';
    if (next === this._sidebarSide) return;
    this._sidebarSide = next;
    if (!this.isActive || !this.api) return;
    this._suppressEvents = true;
    try {
      const vp = this.api.getPanel('viewport');
      const outliner = this.api.getPanel('outliner');
      const inspector = this.api.getPanel('inspector');
      if (vp) {
        const ratios = this.app?.userPreferences?.get?.('panelRatios') || { sidebarVw: 21 };
        const sidebarW = Math.round(Math.max(240, Math.min(520, (window.innerWidth * (ratios.sidebarVw || 21)) / 100)));
        if (outliner?.group?.api?.location?.type === 'grid') {
          outliner.api.moveTo({ group: vp.group, position: next });
          outliner.group.api.setSize({ width: sidebarW });
        }
        if (inspector?.group?.api?.location?.type === 'grid') {
          if (outliner?.group?.api?.location?.type === 'grid') {
            inspector.api.moveTo({ group: outliner.group, position: 'bottom' });
          } else {
            inspector.api.moveTo({ group: vp.group, position: next });
            inspector.group.api.setSize({ width: sidebarW });
          }
        }
      }
      this._syncViewportGroupHeader();
    } finally {
      this._suppressEvents = false;
    }
    this._scheduleResizeAndSync(true);
  }
  _applyBottomDockVisibility(visible) {
    if (!this.api) return;
    const existing = this.api.getPanel('bottom-dock');
    if (!visible) {
      if (existing) {
        if (existing.group?.api?.location?.type === 'grid') {
          this._lastBottomDockHeight = existing.group.api.height || this._lastBottomDockHeight;
        }
        this.api.removePanel(existing);
      }
      return;
    }
    if (!existing && this._homes.has('bottom-dock')) {
      const vp = this.api.getPanel('viewport');
      const dockH = Math.max(150, Math.round(this._lastBottomDockHeight || window.innerHeight * 0.21));
      this.api.addPanel({
        id: 'bottom-dock', component: 'bottom-dock', title: t('dv.panels', 'Panels'), renderer: 'always',
        position: vp ? { referencePanel: vp, direction: 'below' } : { direction: 'below' }, initialHeight: dockH,
      });
    }
  }
  setBottomDockVisible(visible) {
    this._bottomDockHidden = !visible;
    if (!this.isActive || !this.api) return;
    this._suppressEvents = true;
    try {
      this._applyBottomDockVisibility(visible);
      this._syncViewportGroupHeader();
    } finally {
      this._suppressEvents = false;
    }
    this._scheduleResizeAndSync(true);
  }
  setBottomDockHeight(px) {
    if (!this.isActive || !this.api) return false;
    const panel = this.api.getPanel('bottom-dock');
    if (!panel?.group || panel.group.api.location.type !== 'grid') return false;
    const nextH = Math.max(150, Math.min(Math.round(window.innerHeight * 0.7), Math.round(px)));
    panel.group.api.setSize({ height: nextH });
    this._scheduleResizeAndSync(false);
    return true;
  }
  setFullscreenViewport(enabled) {
    if (!this.isActive || !this.api) return;
    const vp = this.api.getPanel('viewport');
    if (!vp) return;
    if (enabled) this.api.maximizeGroup(vp);
    else if (this.api.hasMaximizedGroup()) this.api.exitMaximizedGroup();
    this._scheduleResizeAndSync(false);
  }
  setMotionMode(isMotion) { if (isMotion) this.suspend(); else this._syncResponsiveState(); }
  suspend() {
    if (this._suspended) return;
    if (this.api) { this._lastSerialized = this.exportLayout() || this._lastSerialized; this._teardownApi(); }
    this._restoreAllToStaticHomes();
    this._suspended = true;
    this._active = false;
    document.body.classList.remove('dockview-active');
    this.app?.engine?.onResize?.();
  }
  resume() {
    if (!this._suspended || this._disposed || this._shouldSuspendNow()) return;
    this._mountDockview({ initialLayout: this._lastSerialized, panelRatios: this.app?.userPreferences?.get?.('panelRatios') });
  }
  _syncResponsiveState() {
    if (this._disposed) return;
    if (this._shouldSuspendNow()) this.suspend();
    else if (this._suspended || !this.api) this.resume();
  }
  refreshTitles() {
    if (!this.api) return;
    for (const [id, meta] of Object.entries(PANEL_META)) {
      const panel = this.api.getPanel(id);
      if (panel) {
        const title = t(meta.titleKey, meta.fallback);
        panel.api.setTitle?.(title);
        panel.api.updateParameters?.({ title });
      }
    }
  }
  _teardownApi() {
    clearTimeout(this._persistTimer);
    this._persistTimer = null;
    if (this._layoutRaf !== null) { cancelAnimationFrame(this._layoutRaf); this._layoutRaf = null; }
    for (const d of this._disposables) { try { d?.dispose?.(); } catch (_) {} }
    this._disposables = [];
    if (this.api) { try { this.api.dispose(); } catch (_) {} this.api = null; }
  }
  dispose() {
    this._disposed = true;
    this._mediaQuery?.removeEventListener?.('change', this._onMediaChange);
    if (typeof window !== 'undefined') {
      if (this._onMediaChange) window.removeEventListener('resize', this._onMediaChange);
      if (this._onWindowBlur) window.removeEventListener('blur', this._onWindowBlur);
    }
    this._teardownApi();
    this._restoreAllToStaticHomes();
    document.body.classList.remove('dockview-active');
    this._active = this._suspended = false;
  }
}
export default DockviewWorkspaceHost;

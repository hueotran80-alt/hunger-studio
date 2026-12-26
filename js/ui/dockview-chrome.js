/**
 * Dockview Panel Chrome Renderers (Content host, Studio Tab, Header Float/Max actions).
 * Extracted to keep DockviewWorkspaceHost concise (<= 500 lines) and single-purpose.
 * File: js/ui/dockview-chrome.js
 */
import { t } from '../core/i18n.js';

export const PANEL_META = {
  viewport: { titleKey: 'dv.viewport', fallback: '3D Viewport', sidebar: false },
  'bottom-dock': { titleKey: 'dv.panels', fallback: 'Panels', sidebar: false },
  outliner: { titleKey: 'panel.outliner', fallback: 'Outliner', sidebar: true },
  inspector: { titleKey: 'panel.properties', fallback: 'Properties', sidebar: true },
};

// Deserialize once instead of laying out each intermediate panel tree.
export function defaultDockLayout(width, height, sidebar, dock, outliner, side) {
  const panels = {};
  const leaf = (id, size) => {
    const meta = PANEL_META[id];
    panels[id] = { id, contentComponent: id, title: t(meta.titleKey, meta.fallback), renderer: 'always' };
    return { type: 'leaf', size, data: { id, views: [id], activeView: id, hideHeader: id === 'viewport' || id === 'bottom-dock' } };
  };
  const main = { type: 'branch', size: width - sidebar, data: [
    leaf('viewport', height - dock), leaf('bottom-dock', dock),
  ] };
  const tools = { type: 'branch', size: sidebar, data: [
    leaf('outliner', outliner), leaf('inspector', height - outliner),
  ] };
  const data = side === 'left' ? [tools, main] : [main, tools];
  return { grid: { width, height, orientation: 'HORIZONTAL', root: { type: 'branch', size: height, data } },
    panels, activeGroup: 'viewport' };
}

export function clearMobileDrawerClasses() {
  if (typeof document === 'undefined') return;
  document.body.classList.remove('mobile-sidebar-open', 'mobile-dock-open');
  document.getElementById('btn-drawer-sidebar')?.classList.remove('active');
  document.getElementById('btn-drawer-dock')?.classList.remove('active');
}

export function createDockviewChrome(host) {
  return {
    createComponent(options) {
      const panelId = options.id;
      const meta = PANEL_META[panelId] || { sidebar: false };
      const el = document.createElement('div');
      el.className = 'dv-studio-panel-host' + (meta.sidebar ? ' dv-studio-sidebar-panel' : '');
      el.dataset.dvPanelId = panelId;
      return {
        element: el,
        init() {
          const home = host._homes.get(panelId);
          if (home?.el && home.el.parentElement !== el) el.appendChild(home.el);
        },
        dispose() {
          if (host._homes.get(panelId)?.el?.parentElement === el) host._returnToHome(panelId);
        },
      };
    },

    createTabComponent({ id }) {
      // Protect all core studio panels from accidental close (×); restore/reset lives in Window menu.
      if (!PANEL_META[id]) return undefined;
      const el = document.createElement('div');
      el.className = 'dv-studio-tab';
      const label = document.createElement('span');
      el.appendChild(label);
      return {
        element: el,
        init(params) {
          const meta = PANEL_META[params.api.id];
          label.textContent = meta ? t(meta.titleKey, meta.fallback) : (params.api.title || params.api.id);
        },
        update(event) {
          if (event.params?.title) label.textContent = event.params.title;
        },
        dispose() {},
      };
    },

    createRightHeaderActionComponent(group) {
      const el = document.createElement('div');
      el.className = 'dv-studio-header-actions';
      const floatBtn = document.createElement('button');
      const maxBtn = document.createElement('button');
      floatBtn.type = maxBtn.type = 'button';
      floatBtn.className = maxBtn.className = 'dv-studio-action-btn';

      const syncButtons = () => {
        const isFloating = group.api.location.type === 'floating';
        const activeId = group.activePanel?.id || group.panels[0]?.id;
        const inViewportGroup = group.panels.some((p) => p.id === 'viewport') && Boolean(activeId && activeId !== 'viewport');
        const escapeMode = isFloating || inViewportGroup;
        floatBtn.style.display = activeId === 'viewport' ? 'none' : '';
        floatBtn.textContent = escapeMode ? '↩' : '⧉';
        floatBtn.title = escapeMode ? 'Dock Panel Back' : 'Float Panel';
        floatBtn.setAttribute('aria-label', floatBtn.title);

        const isMax = group.api.isMaximized();
        maxBtn.style.display = isFloating ? 'none' : '';
        maxBtn.textContent = isMax ? '⤡' : '⤢';
        maxBtn.title = isMax ? 'Restore Group' : 'Maximize Group';
        maxBtn.setAttribute('aria-label', maxBtn.title);
      };

      floatBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        if (!host.api) return;
        const panelId = group.activePanel?.id || group.panels[0]?.id;
        const inViewportGroup = group.panels.some((p) => p.id === 'viewport') && panelId && panelId !== 'viewport';
        if (group.api.location.type === 'floating' || inViewportGroup) {
          host.dockPanelBack(panelId);
        } else {
          const rect = group.element.getBoundingClientRect();
          host.floatPanel(panelId, {
            width: Math.max(280, Math.min(540, Math.round(rect.width || 340))),
            height: Math.max(220, Math.min(520, Math.round(rect.height || 360))),
            x: Math.max(24, Math.round((host.api.width - 360) * 0.5)),
            y: 40,
          });
        }
        syncButtons();
      });

      maxBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        if (!host.api) return;
        if (group.api.isMaximized()) host.api.exitMaximizedGroup();
        else if (group.activePanel) host.api.maximizeGroup(group.activePanel);
        syncButtons();
      });

      el.append(floatBtn, maxBtn);
      let d1 = null;
      let d2 = null;
      let d3 = null;
      return {
        element: el,
        init() {
          syncButtons();
          d1 = group.api.onDidLocationChange?.(syncButtons) || null;
          d2 = host.api?.onDidLayoutChange?.(syncButtons) || null;
          d3 = group.api.onDidActivePanelChange?.(syncButtons) || null;
        },
        dispose() {
          d1?.dispose?.();
          d2?.dispose?.();
          d3?.dispose?.();
        },
      };
    },
  };
}

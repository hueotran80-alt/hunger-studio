/**
 * Unified Versioned Workspace Persistence Schema & Sanitizers (Schema v2).
 * Single source of truth for both Custom Workspaces and Live Hybrid Layout
 * (Dockview outer layout + WorkspaceAreaManager inner BSP tree + legacy v1 migration).
 * File: js/core/workspace-schema.js
 */

export const WORKSPACE_SCHEMA_VERSION = 2;

export const MAX_BSP_DEPTH = 8;
export const MAX_BSP_NODES = 31;
export const MAX_BSP_LEAVES = 16;
export const MAX_DOCKVIEW_DEPTH = 8;
export const MAX_DOCKVIEW_NODES = 32;

export const ALLOWED_BASE_WORKSPACES = Object.freeze([
  'layout', 'modeling', 'scripting', 'ai', 'viewport', 'motion', 'advanced',
]);

export const ALLOWED_SIDEBAR_SIDES = Object.freeze(['right', 'left']);

export const ALLOWED_DOCK_PANES = Object.freeze([
  'dock-scripting',
  'dock-materials',
  'dock-pose',
  'dock-timeline',
  'dock-physics',
  'dock-graph-editor',
  'dock-uv-editor',
  'dock-mocap',
  'dock-shader-editor',
  'dock-asset-browser',
]);

export const ALLOWED_EDITOR_TYPES = Object.freeze([
  'viewport3d',
  'uv-editor',
  'timeline',
  'graph-editor',
  'scripting',
  'materials',
  'shader-editor',
  'asset-browser',
  'physics',
  'outliner',
  'inspector',
]);

export const ALLOWED_CAMERA_PRESETS = Object.freeze([
  'persp', 'front', 'back', 'right', 'left', 'top', 'bottom', 'camera',
]);

export const ALLOWED_SHADING_MODES = Object.freeze([
  'inherit', 'solid', 'wireframe', 'material', 'rendered',
]);

export const ALLOWED_DOCKVIEW_PANEL_IDS = Object.freeze([
  'viewport', 'bottom-dock', 'outliner', 'inspector',
]);

export const DEFAULT_PANEL_RATIOS = Object.freeze({
  sidebarVw: 21,
  dockDvh: 21,
});

function clampNumber(val, min, max, fallback) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

function sanitizeIdToken(raw, prefix, usedSet, counterRef) {
  let candidate = typeof raw === 'string' ? raw.trim().slice(0, 64) : '';
  if (!candidate || !/^[A-Za-z0-9_.:-]+$/.test(candidate) || usedSet.has(candidate)) {
    do {
      candidate = `${prefix}-${counterRef.n++}`;
    } while (usedSet.has(candidate));
  }
  usedSet.add(candidate);
  return candidate;
}

/**
 * Strictly validates and sanitizes a WorkspaceAreaManager BSP layout payload.
 * Enforces max depth, node count, leaf count, unique IDs across splits & leaves,
 * clamped ratios, and allowlisted editorType / cameraPreset / shadingMode.
 * Accepts either `{ version, activeLeafId, root }` or a bare root node `{ type: 'leaf'|'split', ... }`.
 */
export function sanitizeAreaLayout(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const rawRoot = raw.root && typeof raw.root === 'object' ? raw.root : (raw.type === 'leaf' || raw.type === 'split' ? raw : null);
  if (!rawRoot) return null;

  const usedIds = new Set();
  const counterRef = { n: 1 };
  const stats = { nodes: 0, leaves: 0, viewport: false, leafIds: new Set(), firstLeafId: null };
  const idRemap = new Map();

  function walk(node, depth) {
    if (!node || typeof node !== 'object' || Array.isArray(node)) return null;
    if (depth > MAX_BSP_DEPTH) return null;
    if (stats.nodes >= MAX_BSP_NODES) return null;

    if (node.type === 'leaf') {
      if (stats.leaves >= MAX_BSP_LEAVES) return null;
      stats.nodes += 1;
      stats.leaves += 1;
      const origId = typeof node.id === 'string' ? node.id.trim() : '';
      const id = sanitizeIdToken(origId, 'area', usedIds, counterRef);
      if (origId && !idRemap.has(origId)) idRemap.set(origId, id);
      stats.leafIds.add(id);
      if (!stats.firstLeafId) stats.firstLeafId = id;

      const editorType = ALLOWED_EDITOR_TYPES.includes(node.editorType) ? node.editorType : 'viewport3d';
      if (editorType === 'viewport3d') stats.viewport = true;
      const cameraPreset = ALLOWED_CAMERA_PRESETS.includes(node.cameraPreset) ? node.cameraPreset : 'persp';
      const shadingMode = ALLOWED_SHADING_MODES.includes(node.shadingMode) ? node.shadingMode : 'inherit';
      return {
        id,
        type: 'leaf',
        editorType,
        cameraPreset,
        shadingMode,
        showGrid: node.showGrid !== false,
        showGizmo: node.showGizmo !== false,
        label: typeof node.label === 'string' && node.label.trim() ? node.label.trim().slice(0, 48) : null,
      };
    }

    if (node.type === 'split') {
      stats.nodes += 1;
      const id = sanitizeIdToken(node.id, 'split', usedIds, counterRef);
      const direction = node.direction === 'horizontal' ? 'horizontal' : 'vertical';
      const ratio = Math.round(clampNumber(node.ratio, 0.12, 0.88, 0.5) * 10000) / 10000;
      const childA = walk(node.a, depth + 1);
      const childB = walk(node.b, depth + 1);
      if (!childA && !childB) return null;
      if (!childA) return childB;
      if (!childB) return childA;
      return { id, type: 'split', direction, ratio, a: childA, b: childB };
    }

    return null;
  }

  const root = walk(rawRoot, 0);
  if (!root || !stats.viewport) return null;

  const rawActive = typeof raw.activeLeafId === 'string' ? raw.activeLeafId.trim() : '';
  const mappedActive = idRemap.get(rawActive) || rawActive;
  const activeLeafId = stats.leafIds.has(mappedActive) ? mappedActive : stats.firstLeafId;

  return {
    version: WORKSPACE_SCHEMA_VERSION,
    activeLeafId,
    root,
  };
}

/**
 * Strictly validates a Dockview SerializedDockview JSON snapshot.
 * Ensures only allowlisted studio outer panels exist, `viewport` is always present,
 * tree depth/node count are bounded, and sizes/floating coordinates are finite numbers.
 */
export function sanitizeDockviewLayout(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (!raw.grid || typeof raw.grid !== 'object' || Array.isArray(raw.grid)) return null;
  if (!raw.panels || typeof raw.panels !== 'object' || Array.isArray(raw.panels)) return null;

  const panels = {};
  const validPanelIds = new Set();
  for (const [key, panel] of Object.entries(raw.panels)) {
    if (!ALLOWED_DOCKVIEW_PANEL_IDS.includes(key)) continue;
    if (!panel || typeof panel !== 'object' || Array.isArray(panel)) continue;
    const id = typeof panel.id === 'string' && panel.id === key ? key : key;
    panels[id] = {
      id,
      contentComponent: typeof panel.contentComponent === 'string' && panel.contentComponent.trim()
        ? panel.contentComponent.trim().slice(0, 64)
        : id,
      ...(typeof panel.tabComponent === 'string' && panel.tabComponent.trim()
        ? { tabComponent: panel.tabComponent.trim().slice(0, 64) }
        : {}),
      ...(typeof panel.title === 'string' ? { title: panel.title.slice(0, 64) } : {}),
      ...(panel.renderer === 'always' || panel.renderer === 'onlyWhenVisible' ? { renderer: panel.renderer } : {}),
    };
    validPanelIds.add(id);
  }
  // Viewport panel is mandatory — never accept a layout that drops the 3D canvas host.
  if (!validPanelIds.has('viewport')) return null;

  const gridWidth = clampNumber(raw.grid.width, 320, 16384, 1280);
  const gridHeight = clampNumber(raw.grid.height, 240, 16384, 720);
  const orientation = raw.grid.orientation === 'VERTICAL' ? 'VERTICAL' : 'HORIZONTAL';

  let nodeCount = 0;
  const seenGroups = new Set();
  const placedPanels = new Set();

  function sanitizeGroupData(data) {
    if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
    const rawViews = Array.isArray(data.views) ? data.views : [];
    const views = [];
    for (const v of rawViews) {
      if (typeof v === 'string' && validPanelIds.has(v) && !placedPanels.has(v)) {
        placedPanels.add(v);
        views.push(v);
      }
    }
    if (views.length === 0) return null;
    const groupId = typeof data.id === 'string' && data.id.trim() && !seenGroups.has(data.id.trim())
      ? data.id.trim().slice(0, 64)
      : `dv_g_${seenGroups.size + 1}`;
    seenGroups.add(groupId);
    const activeView = typeof data.activeView === 'string' && views.includes(data.activeView)
      ? data.activeView
      : views[0];
    return {
      views,
      activeView,
      id: groupId,
      ...(typeof data.locked === 'boolean' || data.locked === 'no-drop-target' ? { locked: data.locked } : {}),
      ...(typeof data.hideHeader === 'boolean' ? { hideHeader: data.hideHeader } : {}),
    };
  }

  function walkGrid(node, depth) {
    if (!node || typeof node !== 'object' || Array.isArray(node)) return null;
    if (depth > MAX_DOCKVIEW_DEPTH || nodeCount >= MAX_DOCKVIEW_NODES) return null;
    nodeCount += 1;

    if (node.type === 'leaf') {
      const data = sanitizeGroupData(node.data);
      if (!data) return null;
      return {
        type: 'leaf',
        data,
        size: clampNumber(node.size, 40, 16384, 300),
        ...(typeof node.visible === 'boolean' ? { visible: node.visible } : {}),
      };
    }

    if (node.type === 'branch' && Array.isArray(node.data)) {
      const children = [];
      for (const ch of node.data) {
        const clean = walkGrid(ch, depth + 1);
        if (clean) children.push(clean);
      }
      if (children.length === 0) return null;
      return {
        type: 'branch',
        data: children,
        size: clampNumber(node.size, 40, 16384, 300),
        ...(typeof node.visible === 'boolean' ? { visible: node.visible } : {}),
      };
    }

    return null;
  }

  const root = walkGrid(raw.grid.root, 0);
  if (!root || !placedPanels.has('viewport')) return null;

  const floatingGroups = [];
  if (Array.isArray(raw.floatingGroups)) {
    for (const fg of raw.floatingGroups.slice(0, 6)) {
      if (!fg || typeof fg !== 'object' || !fg.data || !fg.position) continue;
      const data = sanitizeGroupData(fg.data);
      if (!data) continue;
      const pos = fg.position;
      const width = clampNumber(pos.width, 180, 4096, 340);
      const height = clampNumber(pos.height, 140, 4096, 360);
      const left = clampNumber(pos.left, 0, Math.max(0, gridWidth - 80), 40);
      const top = clampNumber(pos.top, 0, Math.max(0, gridHeight - 80), 40);
      floatingGroups.push({
        data,
        position: { left, top, width, height },
      });
    }
  }

  // Prune any panel entry not referenced by a grid or floating group.
  for (const key of Object.keys(panels)) {
    if (!placedPanels.has(key)) delete panels[key];
  }

  const activeGroup = typeof raw.activeGroup === 'string' && seenGroups.has(raw.activeGroup)
    ? raw.activeGroup
    : [...seenGroups][0];

  return {
    grid: { root, width: gridWidth, height: gridHeight, orientation },
    panels,
    activeGroup,
    ...(floatingGroups.length > 0 ? { floatingGroups } : {}),
  };
}

/**
 * Sanitizes and migrates (v1 -> v2) a saved Custom Workspace entry.
 * Preserves and strictly validates BOTH Dockview outer layout and BSP `areaTree`.
 */
export function sanitizeWorkspaceEntry(ws, index = 0) {
  if (!ws || typeof ws !== 'object' || Array.isArray(ws)) return null;
  const rawName = typeof ws.name === 'string' ? ws.name.trim() : '';
  const name = rawName ? rawName.slice(0, 64) : `Workspace ${index + 1}`;
  const rawId = typeof ws.id === 'string' && ws.id.trim() ? ws.id.trim().slice(0, 64) : `ws_${index + 1}`;
  const rawBase = typeof ws.baseWorkspace === 'string' ? ws.baseWorkspace.trim().toLowerCase() : 'layout';
  const baseWorkspace = ALLOWED_BASE_WORKSPACES.includes(rawBase) ? rawBase : 'layout';
  const rawPane = typeof ws.activeDockPane === 'string' ? ws.activeDockPane.trim() : '';
  const activeDockPane = ALLOWED_DOCK_PANES.includes(rawPane) ? rawPane : '';
  const ratios = ws.panelRatios && typeof ws.panelRatios === 'object' ? ws.panelRatios : {};

  return {
    schemaVersion: WORKSPACE_SCHEMA_VERSION,
    id: rawId,
    name,
    baseWorkspace,
    dockHidden: Boolean(ws.dockHidden),
    activeDockPane,
    sidebarSide: ALLOWED_SIDEBAR_SIDES.includes(ws.sidebarSide) ? ws.sidebarSide : 'right',
    panelRatios: {
      sidebarVw: Math.round(clampNumber(ratios.sidebarVw, 14, 42, DEFAULT_PANEL_RATIOS.sidebarVw) * 10) / 10,
      dockDvh: Math.round(clampNumber(ratios.dockDvh, 14, 65, DEFAULT_PANEL_RATIOS.dockDvh) * 10) / 10,
    },
    dockviewLayout: sanitizeDockviewLayout(ws.dockviewLayout),
    areaTree: sanitizeAreaLayout(ws.areaTree),
  };
}

/**
 * Sanitizes unified live session workspace state (Dockview + BSP + activeDockPane).
 */
export function sanitizeLiveWorkspaceLayout(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const dockviewLayout = sanitizeDockviewLayout(raw.dockviewLayout);
  const areaTree = sanitizeAreaLayout(raw.areaTree);
  const rawPane = typeof raw.activeDockPane === 'string' ? raw.activeDockPane.trim() : '';
  const activeDockPane = ALLOWED_DOCK_PANES.includes(rawPane) ? rawPane : '';
  if (!dockviewLayout && !areaTree && !activeDockPane) return null;
  return {
    schemaVersion: WORKSPACE_SCHEMA_VERSION,
    dockviewLayout,
    areaTree,
    activeDockPane,
  };
}

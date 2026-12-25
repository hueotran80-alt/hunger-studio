/**
 * Blender-Style Viewport & Status Bar Mesh Statistics Controller.
 * Computes welded logical Vertex / Edge / Face / Triangle counts in Object Mode
 * (cached per BufferGeometry + attribute version) and live selected/total counts
 * in Edit Mode, updating #viewport-stats-overlay, #status-bar-stats, and legacy
 * #stat-objects / #stat-verts / #stat-faces counters in a single rAF pass.
 *
 * File: js/ui/viewport-stats.js
 */
import { onLangChange, t } from '../core/i18n.js';

const STORAGE_KEY = 'hunger_show_viewport_stats';
const HIGH_POLY_FAST_PATH_TRIS = 15000;
const EDGE_STRIDE = 65536;
const topologyCache = new WeakMap();

const formatCount = (n) => (n < 1000 ? String(Math.round(n)) : Math.round(n).toLocaleString());

/**
 * Computes welded logical vertex, edge, face (coplanar quads merged), and triangle counts.
 * Matches Blender default counts: Cube -> 8/12/6/12, Plane -> 4/4/1/2.
 */
export function computeGeometryTopology(geometry) {
  const pos = geometry?.attributes?.position;
  if (!pos || pos.count <= 0) return { verts: 0, edges: 0, faces: 0, tris: 0 };

  const idx = geometry.index || null;
  const posVer = pos.version || 0;
  const idxVer = idx?.version || 0;
  const cached = topologyCache.get(geometry);
  if (cached && cached.posVer === posVer && cached.idxVer === idxVer) return cached.stats;

  const triCount = Math.floor((idx ? idx.count : pos.count) / 3);
  if (triCount <= 0) {
    const empty = { verts: pos.count, edges: 0, faces: 0, tris: 0 };
    topologyCache.set(geometry, { posVer, idxVer, stats: empty });
    return empty;
  }

  if (triCount > HIGH_POLY_FAST_PATH_TRIS) {
    const approx = { verts: pos.count, edges: Math.round(triCount * 1.5), faces: triCount, tris: triCount };
    topologyCache.set(geometry, { posVer, idxVer, stats: approx });
    return approx;
  }

  const arr = pos.array;
  const coordMap = new Map();
  const outToLogical = new Int32Array(pos.count);
  let uniqueVerts = 0;

  for (let i = 0; i < pos.count; i++) {
    const base = i * 3;
    const key = `${Math.round(arr[base] * 10000)}_${Math.round(arr[base + 1] * 10000)}_${Math.round(arr[base + 2] * 10000)}`;
    let id = coordMap.get(key);
    if (id === undefined) {
      id = uniqueVerts++;
      coordMap.set(key, id);
    }
    outToLogical[i] = id;
  }

  const nx = new Float32Array(triCount);
  const ny = new Float32Array(triCount);
  const nz = new Float32Array(triCount);
  const edgeTris = new Map();
  const idxArr = idx ? idx.array : null;
  let validTris = 0;

  const addEdge = (a, b, triId) => {
    const lo = a < b ? a : b;
    const hi = a < b ? b : a;
    if (lo === hi) return;
    const eKey = lo * EDGE_STRIDE + hi;
    let entry = edgeTris.get(eKey);
    if (entry === undefined) edgeTris.set(eKey, triId);
    else if (typeof entry === 'number') edgeTris.set(eKey, [entry, triId]);
    else if (entry.length < 3) entry.push(triId);
  };

  for (let f = 0; f < triCount; f++) {
    const b = f * 3;
    const i0 = idxArr ? idxArr[b] : b;
    const i1 = idxArr ? idxArr[b + 1] : b + 1;
    const i2 = idxArr ? idxArr[b + 2] : b + 2;
    const v0 = outToLogical[i0];
    const v1 = outToLogical[i1];
    const v2 = outToLogical[i2];
    if (v0 === undefined || v1 === undefined || v2 === undefined || v0 === v1 || v1 === v2 || v0 === v2) continue;

    const p0 = i0 * 3;
    const p1 = i1 * 3;
    const p2 = i2 * 3;
    const ux = arr[p1] - arr[p0], uy = arr[p1 + 1] - arr[p0 + 1], uz = arr[p1 + 2] - arr[p0 + 2];
    const vx = arr[p2] - arr[p0], vy = arr[p2 + 1] - arr[p0 + 1], vz = arr[p2 + 2] - arr[p0 + 2];
    let cx = uy * vz - uz * vy;
    let cy = uz * vx - ux * vz;
    let cz = ux * vy - uy * vx;
    const len = Math.hypot(cx, cy, cz);
    if (len > 1e-12) {
      cx /= len; cy /= len; cz /= len;
    }
    nx[f] = cx; ny[f] = cy; nz[f] = cz;
    addEdge(v0, v1, f);
    addEdge(v1, v2, f);
    addEdge(v2, v0, f);
    validTris++;
  }

  // Merge adjacent coplanar triangle pairs sharing a manifold internal edge into logical quads.
  const paired = new Uint8Array(triCount);
  let mergedPairs = 0;
  for (const entry of edgeTris.values()) {
    if (typeof entry === 'number' || entry.length !== 2) continue;
    const t0 = entry[0];
    const t1 = entry[1];
    if (paired[t0] || paired[t1]) continue;
    const dot = nx[t0] * nx[t1] + ny[t0] * ny[t1] + nz[t0] * nz[t1];
    if (dot > 0.9999) {
      paired[t0] = 1;
      paired[t1] = 1;
      mergedPairs++;
    }
  }

  const stats = {
    verts: uniqueVerts,
    edges: Math.max(0, edgeTris.size - mergedPairs),
    faces: Math.max(0, validTris - mergedPairs),
    tris: validTris,
  };
  topologyCache.set(geometry, { posVer, idxVer, stats });
  return stats;
}

export function collectSceneStats(app) {
  const sm = app?.sceneManager;
  const edit = app?.editMode;
  let objectsTotal = 0;
  let totalVerts = 0;
  let totalEdges = 0;
  let totalFaces = 0;
  let totalTris = 0;

  if (sm?.objects?.values) {
    for (const obj of sm.objects.values()) {
      if (!obj || obj.userData?.isSystemObject || obj.userData?.isHelper || obj.userData?.hideInOutliner) continue;
      objectsTotal++;
    }
  }
  if (sm?.traverseObjects && !edit?.isActive) {
    sm.traverseObjects((obj) => {
      if (!obj || obj === sm.rootContainer || obj === app?.engine?.scene) return;
      if (obj.userData?.isSystemObject || obj.userData?.isHelper || obj.isTransformControls) return;
      if (obj.name === 'GridHelper' || obj.name === 'Scene_Collection') return;
      if (obj.isMesh && obj.visible && obj.geometry) {
        const mult = obj.isInstancedMesh ? Math.max(0, Number(obj.count ?? 0)) : 1;
        if (mult === 0) return;
        const topo = computeGeometryTopology(obj.geometry);
        totalVerts += topo.verts * mult;
        totalEdges += topo.edges * mult;
        totalFaces += topo.faces * mult;
        totalTris += topo.tris * mult;
      }
    });
  }

  const objectsSelected = sm?.getSelectedObjects ? sm.getSelectedObjects().length : (sm?.getActiveObject?.() ? 1 : 0);

  if (edit?.isActive && edit.targetMesh) {
    const faces = Array.isArray(edit.faces) ? edit.faces : [];
    let editTris = 0;
    for (let i = 0; i < faces.length; i++) {
      editTris += Math.max(1, (faces[i]?.verts?.length || 3) - 2);
    }
    return {
      mode: 'edit',
      objectsSelected: 1,
      objectsTotal,
      verts: edit.vertices?.length || 0,
      vertsSelected: edit.selectedVertices?.size || 0,
      edges: edit.edges?.length || 0,
      edgesSelected: edit.selectedEdges?.size || 0,
      faces: faces.length,
      facesSelected: edit.selectedFaces?.size || 0,
      tris: editTris,
    };
  }

  return {
    mode: 'object',
    objectsSelected,
    objectsTotal,
    verts: totalVerts,
    vertsSelected: 0,
    edges: totalEdges,
    edgesSelected: 0,
    faces: totalFaces,
    facesSelected: 0,
    tris: totalTris,
  };
}

export class ViewportStatsController {
  constructor(app, { onAfterUpdate = null } = {}) {
    this.app = app;
    this.onAfterUpdate = onAfterUpdate;
    this.overlayEl = document.getElementById('viewport-stats-overlay');
    this.statusStatsEl = document.getElementById('status-bar-stats');
    this.statusHintsEl = document.getElementById('status-bar-hints');
    this.toggleCheckbox = document.getElementById('check-viewport-stats');
    this.statObjects = document.getElementById('stat-objects');
    this.statVerts = document.getElementById('stat-verts');
    this.statFaces = document.getElementById('stat-faces');
    this._rafId = 0;
    this._valEls = {
      objects: document.getElementById('vp-stat-objects'),
      verts: document.getElementById('vp-stat-verts'),
      edges: document.getElementById('vp-stat-edges'),
      faces: document.getElementById('vp-stat-faces'),
      tris: document.getElementById('vp-stat-tris'),
    };
    this._lastVals = { objects: '', verts: '', edges: '', faces: '', tris: '' };
    this._lastStatusText = '';
    this._lastHintText = '';
    this._compactMq = typeof window !== 'undefined' && window.matchMedia
      ? window.matchMedia('(max-width: 600px)')
      : null;

    this.overlayVisible = this._readPref();
    this._applyOverlayVisibility();
    if (this.toggleCheckbox) {
      this.toggleCheckbox.checked = this.overlayVisible;
      this._onToggleChange = () => this.setOverlayVisible(Boolean(this.toggleCheckbox.checked));
      this.toggleCheckbox.addEventListener('change', this._onToggleChange);
    }

    this._boundSchedule = () => this.scheduleUpdate();
    this._boundImmediate = () => this.update();
    this._bindEvents();
    this.scheduleUpdate();
  }

  _readPref() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      return raw === null ? true : raw !== '0';
    } catch (_) {
      return true;
    }
  }

  setOverlayVisible(visible) {
    this.overlayVisible = Boolean(visible);
    if (this.toggleCheckbox) this.toggleCheckbox.checked = this.overlayVisible;
    try { localStorage.setItem(STORAGE_KEY, this.overlayVisible ? '1' : '0'); } catch (_) {}
    this._applyOverlayVisibility();
    if (this.overlayVisible) this.update();
  }

  _applyOverlayVisibility() {
    if (this.overlayEl) this.overlayEl.hidden = !this.overlayVisible;
  }

  _bindEvents() {
    const sm = this.app?.sceneManager;
    if (sm?.on) {
      sm.on('objectAdded', this._boundSchedule);
      sm.on('objectRemoved', this._boundSchedule);
      sm.on('sceneCleared', this._boundImmediate);
      sm.on('hierarchyChanged', this._boundSchedule);
      sm.on('selectionChanged', this._boundSchedule);
    }
    window.addEventListener('blender:geometryChanged', this._boundSchedule);
    window.addEventListener('blender:sceneUpdated', this._boundSchedule);
    window.addEventListener('blender:mode-changed', this._boundSchedule);
    window.addEventListener('blender:editSelectionChanged', this._boundSchedule);
    this._compactMq?.addEventListener?.('change', this._boundSchedule);
    this._unsubLang = onLangChange(this._boundSchedule);
  }

  scheduleUpdate() {
    if (this._rafId) return;
    this._rafId = requestAnimationFrame(() => {
      this._rafId = 0;
    this._valEls = {
      objects: document.getElementById('vp-stat-objects'),
      verts: document.getElementById('vp-stat-verts'),
      edges: document.getElementById('vp-stat-edges'),
      faces: document.getElementById('vp-stat-faces'),
      tris: document.getElementById('vp-stat-tris'),
    };
    this._lastVals = { objects: '', verts: '', edges: '', faces: '', tris: '' };
    this._lastStatusText = '';
    this._lastHintText = '';
      this.update();
    });
  }

  update() {
    const s = collectSceneStats(this.app);
    const isEdit = s.mode === 'edit';
    const compact = Boolean(this._compactMq?.matches);

    if (this.statObjects) this.statObjects.textContent = String(s.objectsTotal);
    if (this.statVerts) this.statVerts.textContent = formatCount(s.verts);
    if (this.statFaces) this.statFaces.textContent = formatCount(s.faces);

    const objVal = `${s.objectsSelected}/${s.objectsTotal}`;
    const vVal = isEdit ? `${formatCount(s.vertsSelected)}/${formatCount(s.verts)}` : formatCount(s.verts);
    const eVal = isEdit ? `${formatCount(s.edgesSelected)}/${formatCount(s.edges)}` : formatCount(s.edges);
    const fVal = isEdit ? `${formatCount(s.facesSelected)}/${formatCount(s.faces)}` : formatCount(s.faces);
    const tVal = formatCount(s.tris);

    if (this.overlayEl && this.overlayVisible) {
      const nextVals = { objects: objVal, verts: vVal, edges: eVal, faces: fVal, tris: tVal };
      for (const k of ['objects', 'verts', 'edges', 'faces', 'tris']) {
        const el = this._valEls[k];
        if (el && nextVals[k] !== this._lastVals[k]) {
          this._lastVals[k] = nextVals[k];
          el.textContent = nextVals[k];
        }
      }
    }

    if (this.statusStatsEl) {
      const nextStatus = compact
        ? `V:${vVal} · E:${eVal} · F:${fVal} · T:${tVal}`
        : `${t('stats.objects', 'Objects')}: ${objVal} | ${t('stats.vertsShort', 'Verts')}: ${vVal} | ${t('stats.edges', 'Edges')}: ${eVal} | ${t('stats.faces', 'Faces')}: ${fVal} | ${t('stats.trisShort', 'Tris')}: ${tVal}`;
      if (nextStatus !== this._lastStatusText) {
        this._lastStatusText = nextStatus;
        this.statusStatsEl.textContent = nextStatus;
      }
    }

    if (this.statusHintsEl) {
      const nextHint = isEdit
        ? t('stats.hintsEdit', '1/2/3 Vert/Edge/Face · E Extrude · Ctrl+B Bevel · Tab Object')
        : t('stats.hintsObject', 'LMB Select · MMB Orbit · G/R/S Transform · Tab Edit');
      if (nextHint !== this._lastHintText) {
        this._lastHintText = nextHint;
        this.statusHintsEl.textContent = nextHint;
      }
    }

    this.onAfterUpdate?.(s);
  }
}

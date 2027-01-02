/**
 * Modifier stack async / cancelable / undoable (nền móng Phase 1).
 * File: js/core/modifier-stack.js
 *
 * Nguồn sự thật: `mesh.userData.baseGeometry` (source) + `mesh.userData.modifierStack`
 * (descriptor thuần). Evaluated geometry là cache. Mọi evaluate chạy trong Web
 * Worker (geometry-worker protocol v2); main thread chỉ transfer + swap + history.
 * Undo/redo khôi phục snapshot tức thì, không tính lại stack nặng.
 */
import { encodeGeometry, decodeGeometry } from './geometry/geometry-codec.js';
import { checkBudget, triangleCount } from './geometry/geometry-budget.js';
import { runModifierStack, geometryWorkerAvailable } from './geometry-worker-client.js';
import { ModifierStackCommand } from './geometry-commands.js';
import { bevelCadSolid } from './cad-bevel.js';
import {
  executeModifier, normalizeModifierParams,
  MODIFIER_TYPES,
  getModifierDisplayName,
  prepareBooleanDescriptors,
  syncBooleanCuttersInScene
} from './modifiers.js';

import { initOpenSubdiv } from './geometry/opensubdiv-adapter.js';
import { initManifold } from './geometry/manifold-adapter.js';

const cache = new WeakMap(); // mesh -> { key, geometry }
const pendingEdits = new WeakMap();

const cloneDesc = (list) => (list || []).map((d) => ({ ...d, params: { ...(d.params || {}) } }));

export function getStack(mesh) {
  return Array.isArray(mesh?.userData?.modifierStack) ? mesh.userData.modifierStack : [];
}

function sourceOf(mesh) {
  return mesh.userData.baseGeometry || mesh.geometry;
}

function revisionOf(mesh) {
  return mesh.userData.stackRevision || 0;
}

function bumpRevision(mesh) {
  mesh.userData.stackRevision = revisionOf(mesh) + 1;
  return mesh.userData.stackRevision;
}

function keyOf(mesh, quality) {
  return `${mesh.uuid}:${revisionOf(mesh)}:${quality}:${JSON.stringify(getStack(mesh))}`;
}

function fireGeometryChanged(mesh) {
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('blender:geometryChanged', { detail: { mesh, revision: revisionOf(mesh) } }));
  }
}

function snapshot(mesh) {
  return {
    descriptors: cloneDesc(getStack(mesh)),
    baseGeometry: mesh.userData.baseGeometry || null,
    geometry: mesh.geometry
  };
}

function evaluateStackSync(mesh, source, descriptors, onProgress, quality = 'final') {
  let current = source.clone();
  const total = descriptors.length;
  const renderQuality = quality === 'render';
  for (let i = 0; i < total; i++) {
    const desc = descriptors[i];
    if (!desc || desc.enabled === false) continue;
    const next = executeModifier(current, desc.type, { ...(desc.params || {}), _renderQuality: renderQuality });
    if (current && current !== mesh.geometry && current !== mesh.userData?.baseGeometry) {
      current.dispose?.();
    }
    current = next;
    if (onProgress) {
      onProgress({ index: i + 1, total, type: desc.type });
    }
  }
  current.computeBoundingBox?.();
  current.computeBoundingSphere?.();
  return current;
}

/** Evaluate stack trong worker (fallback đồng bộ trong Node/môi trường không Worker); trả về geometry mới (chưa gắn vào mesh). */
export async function evaluateStack(mesh, { quality = 'final', signal, onProgress, descriptors, sceneManager, baseGeometry } = {}) {
  if (signal?.aborted) {
    throw Object.assign(new Error('Modifier evaluation aborted'), { name: 'AbortError' });
  }
  const rawList = descriptors || getStack(mesh);
  let list = prepareBooleanDescriptors(mesh, rawList, sceneManager || null);
  let source = baseGeometry || sourceOf(mesh);
  const revision = revisionOf(mesh);
  const finish = geometry => {
    if (revision === revisionOf(mesh) && !descriptors && !baseGeometry) cache.set(mesh, { key:keyOf(mesh,quality), geometry });
    return geometry;
  };
  const activeList = list.filter(d => d.enabled !== false);
  if (activeList.length === 0) return finish(source.clone());
  const solid = d => d.type === 'bevel' && d.params?.cadSolid;
  if (activeList.slice(1).some(solid)) throw new Error('CAD bevel must precede mesh modifiers.');
  if (solid(activeList[0])) {
    const budget = checkBudget({inputTriangles:triangleCount(source), descriptors:activeList});
    if (!budget.ok) throw Object.assign(new Error(budget.reason), {budget});
    source = await bevelCadSolid(source, activeList[0].params, signal);
    if (activeList.length === 1) return finish(source);
    list = activeList.slice(1);
  }
  const encoded = encodeGeometry(source);
  const budget = checkBudget({
    encoded,
    inputTriangles: triangleCount(encoded),
    descriptors: list,
    mode: quality === 'preview' ? 'preview' : 'interactive'
  });
  if (!budget.ok) {
    throw Object.assign(new Error(`[modifier-stack] ${budget.reason}`), { budget });
  }
  let geometry;
  if (geometryWorkerAvailable()) {
    const res = await runModifierStack(encoded, list, {
      signal, onProgress, quality, key: `${mesh.uuid}:${quality}`
    });
    geometry = decodeGeometry(res.out);
  } else {
    const active = name => list.some(d => d.enabled !== false && MODIFIER_TYPES[d.type] === MODIFIER_TYPES[name]);
    if (active('subdivision')) await initOpenSubdiv();
    if (active('boolean')) await initManifold();
    if (signal?.aborted) throw new DOMException('Modifier evaluation aborted', 'AbortError');
    geometry = evaluateStackSync(mesh, source, list, onProgress, quality);
  }
  return finish(geometry);
}

async function record(mesh, before, after, { sceneManager, description, recordHistory = true } = {}) {
  const registry = sceneManager?.registry;
  registry?.ensureMeshBlock?.(mesh);
  if (!sceneManager || recordHistory === false) return;
  sceneManager.executeCommand(new ModifierStackCommand({
    mesh, before, after, description,
    onApply: (m, snap) => {
      registry?.ensureMeshBlock?.(m);
      bumpRevision(m);
      cache.set(m, { key: keyOf(m, 'final'), geometry: snap.geometry });
      syncBooleanCuttersInScene(sceneManager);
      fireGeometryChanged(m);
    }
  }));
}

// Blur of the numeric field can start a worker evaluation in the same
// gesture as Apply. Track its completion, including failure and history.
async function trackEdit(mesh, operation) {
  pendingEdits.set(mesh, operation);
  try { return await operation; }
  finally { if (pendingEdits.get(mesh) === operation) pendingEdits.delete(mesh); }
}

function mutate(mesh, fn, opts) {
  return trackEdit(mesh, editStack(mesh, fn, opts));
}

async function editStack(mesh, fn, { sceneManager, description = 'Modifier stack', quality = 'final', signal, onProgress, recordHistory = true } = {}) {
  const before = snapshot(mesh);
  mesh.userData.modifierStack ??= [];
  const list = cloneDesc(getStack(mesh));
  fn(list);
  const myRev = bumpRevision(mesh);
  // Keep the last accepted parameters and mesh together during worker
  // evaluation. Save, Apply and Undo must never see a speculative solid.
  // Removing the final modifier reveals the original linked source.
  const geometry = list.length ? await evaluateStack(mesh, { quality, signal, onProgress, sceneManager, descriptors:list })
    : sourceOf(mesh);
  if (revisionOf(mesh) !== myRev || mesh.geometry !== before.geometry) {
    if (list.length) geometry.dispose();
    throw Object.assign(new Error('Modifier edit superseded'), {cancelled:true});
  }
  mesh.userData.modifierStack = list;
  if (list.length) mesh.userData.baseGeometry = before.baseGeometry || before.geometry;
  else delete mesh.userData.baseGeometry;
  mesh.geometry = geometry;
  cache.set(mesh, {key:keyOf(mesh,quality), geometry});
  const after = snapshot(mesh);
  await record(mesh, before, after, { sceneManager, description, recordHistory });
  syncBooleanCuttersInScene(sceneManager);
  fireGeometryChanged(mesh);
  return geometry;
}

const MODIFIER_ALIASES = {
  subsurf: 'subdivision',
  subdivide: 'subdivision',
  bool: 'boolean',
  displacement: 'displace',
  relax: 'smooth',
};

export function addModifier(mesh, type, params = {}, opts = {}) {
  const rawType = String(type || 'array').toLowerCase();
  const normType = MODIFIER_ALIASES[rawType] || rawType;
  const ModCls = MODIFIER_TYPES[normType];
  const defaults = ModCls?.defaultParams ? JSON.parse(JSON.stringify(ModCls.defaultParams)) : {};
  const label = getModifierDisplayName(normType);
  return mutate(mesh, (l) => l.push({
    id: `mod_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
    type: normType,
    name: label,
    enabled: true,
    params: { ...defaults, ...normalizeModifierParams(normType, params) }
  }), { description: `Add ${label} modifier`, ...opts });
}

export function updateModifier(mesh, index, params, opts = {}) {
  return mutate(mesh, (l) => { l[index] = { ...l[index], params: { ...l[index].params, ...normalizeModifierParams(l[index].type, params) } }; }, { description: 'Update modifier', ...opts });
}

export function removeModifier(mesh, index, opts = {}) {
  return mutate(mesh, (l) => l.splice(index, 1), { description: 'Remove modifier', ...opts });
}

export function toggleModifier(mesh, index, opts = {}) {
  return mutate(mesh, (l) => { l[index] = { ...l[index], enabled: l[index].enabled === false }; }, { description: 'Toggle modifier', ...opts });
}

export function reorderModifier(mesh, from, to, opts = {}) {
  return mutate(mesh, (l) => { const [d] = l.splice(from, 1); l.splice(to, 0, d); }, { description: 'Reorder modifier', ...opts });
}

/** Preview không record history (slider drag); commit gọi commitPreview. */
export async function previewStack(mesh, opts = {}) {
  return evaluateStack(mesh, { ...opts, quality: 'preview' });
}

const scrubStates = new WeakMap();

/**
 * Cập nhật tham số modifier trong một gesture kéo slider: evaluate ngay nhưng
 * KHÔNG ghi history ở từng sự kiện `input` (trước đây mỗi pixel kéo sinh một
 * entry undo). `commitModifierScrub` ghi đúng MỘT bước undo với snapshot trước
 * khi gesture bắt đầu.
 * @param {THREE.Mesh} mesh
 * @param {number} index
 * @param {object} params
 * @param {object} [opts] { sceneManager, description, signal, onProgress }
 */
export async function scrubModifier(mesh, index, params, opts = {}) {
  if (!getStack(mesh)[index]) return mesh.geometry;
  let state = scrubStates.get(mesh);
  if (!state) {
    state = { before: snapshot(mesh), opts: {}, timer: null };
    scrubStates.set(mesh, state);
  }
  state.opts = opts;

  if (state.timer) clearTimeout(state.timer);
  const edit = updateModifier(mesh, index, params, { ...opts, recordHistory:false });
  state.edit = edit;
  let geometry;
  try {
    geometry = await edit;
  } finally {
    if (state.edit === edit && scrubStates.get(mesh) === state) {
      // Commit the last accepted preview even if the final input was rejected.
      state.timer = setTimeout(() => { commitModifierScrub(mesh).catch(() => {}); }, 300);
    }
  }
  return geometry;
}

/**
 * Ghi history cho gesture scrub hiện tại (một entry duy nhất).
 * @param {THREE.Mesh} mesh
 */
export async function commitModifierScrub(mesh) {
  const state = scrubStates.get(mesh);
  if (!state) return;
  scrubStates.delete(mesh);
  if (state.timer) clearTimeout(state.timer);

  const before = state.before;
  const after = snapshot(mesh);
  if (JSON.stringify(before.descriptors) === JSON.stringify(after.descriptors) && before.geometry === after.geometry) return;
  await record(mesh, before, after, { ...state.opts, description: state.opts.description || 'Update modifier' });
}

export async function commitPreview(mesh, opts = {}) {
  const before = snapshot(mesh);
  if (!mesh.userData.baseGeometry) mesh.userData.baseGeometry = before.geometry;
  const geometry = await evaluateStack(mesh, { ...opts, quality: 'final' });
  mesh.geometry = geometry;
  bumpRevision(mesh);
  await record(mesh, before, snapshot(mesh), opts);
  fireGeometryChanged(mesh);
  return geometry;
}

/**
 * Bake prefix 0..upTo: source trở thành geometry đã evaluate của prefix,
 * descriptor prefix bị bỏ (sửa bug bake chỉ bỏ đúng 1 modifier).
 */
export async function bakeModifiers(mesh, upTo, opts = {}) {
  const pending = pendingEdits.get(mesh);
  if (pending) {
    const edited = await pending;
    if (mesh.geometry !== edited || pendingEdits.has(mesh)) {
      throw new Error('The modifier changed before Apply. Check the result and retry.');
    }
  }
  if (scrubStates.has(mesh)) await commitModifierScrub(mesh);
  const list = getStack(mesh);
  const end = upTo == null ? list.length - 1 : Math.min(upTo, list.length - 1);
  if (end < 0) return mesh.geometry;
  const before = snapshot(mesh);
  const prefix = list.slice(0, end + 1);
  const suffix = cloneDesc(list.slice(end + 1));
  const myRev = bumpRevision(mesh);
  const current = () => revisionOf(mesh) === myRev && mesh.geometry === before.geometry;
  const bakedSource = await evaluateStack(mesh, { ...opts, descriptors:prefix });
  let geometry = bakedSource;
  try {
    if (current() && suffix.length) {
      geometry = await evaluateStack(mesh, { ...opts, descriptors:suffix, baseGeometry:bakedSource });
    }
  } catch (err) {
    bakedSource.dispose();
    throw err;
  }
  if (!current()) {
    if (geometry !== bakedSource) geometry.dispose();
    bakedSource.dispose();
    throw Object.assign(new Error('Modifier application superseded'), {cancelled:true});
  }
  if (suffix.length) mesh.userData.baseGeometry = bakedSource;
  else delete mesh.userData.baseGeometry;
  mesh.userData.modifierStack = suffix;
  cache.delete(mesh);
  mesh.geometry = geometry;
  await record(mesh, before, snapshot(mesh), { ...opts, description: 'Bake modifiers' });
  syncBooleanCuttersInScene(opts.sceneManager);
  fireGeometryChanged(mesh);
  return geometry;
}

export function getCachedEvaluated(mesh) {
  const entry = cache.get(mesh);
  return entry && entry.key === keyOf(mesh, 'final') ? entry.geometry : null;
}

export function clearStackCache(mesh) {
  cache.delete(mesh);
}

const dependentSyncState = new WeakMap();

async function _evaluateHostQueue(host, sceneManager, quality) {
  let state = dependentSyncState.get(host);
  if (!state) {
    state = { running: false, pending: false, quality };
    dependentSyncState.set(host, state);
  }
  state.quality = quality;
  if (state.running) {
    state.pending = true;
    return host.geometry;
  }
  state.running = true;
  try {
    do {
      state.pending = false;
      bumpRevision(host);
      try {
        const geometry = await evaluateStack(host, {
          quality: state.quality,
          sceneManager
        });
        host.geometry = geometry;
        fireGeometryChanged(host);
        sceneManager?.requestRender?.();
      } catch (err) {
        if (!err?.cancelled) {
          console.warn('[modifier-stack] Live Boolean sync failed:', err?.message || err);
        }
      }
    } while (state.pending);
  } finally {
    state.running = false;
  }
  return host.geometry;
}

/**
 * Re-evaluates meshes whose active Boolean modifier references `changedObject`,
 * or `changedObject` itself if it carries a live object-based Boolean modifier.
 */
export async function refreshBooleanDependents(changedObject, { sceneManager = null, quality = 'final' } = {}) {
  const sm = sceneManager || (typeof window !== 'undefined' ? window.sceneManager : null);
  if (!sm || !changedObject) return [];

  const objects = typeof sm.getAllObjects === 'function'
    ? sm.getAllObjects()
    : Array.from(sm.objects?.values() || []);

  const changedId = changedObject.userData?.id || changedObject.uuid;
  const changedName = changedObject.name;
  const affectedHosts = [];

  for (const obj of objects) {
    if (!obj?.isMesh) continue;
    const stack = obj.userData?.modifierStack;
    if (!Array.isArray(stack) || stack.length === 0) continue;

    let touches = false;
    for (const mod of stack) {
      if (!mod || mod.enabled === false) continue;
      const t = String(mod.type || '').toLowerCase();
      if (t !== 'boolean' && t !== 'bool') continue;
      const p = mod.params || {};
      if (!p.targetId && !p.targetName) continue;
      if (obj === changedObject) {
        touches = true;
        break;
      }
      if ((p.targetId && (p.targetId === changedId || p.targetId === changedObject.uuid || sm.resolveObject?.(p.targetId) === changedObject)) ||
          (p.targetName && changedName && p.targetName === changedName)) {
        touches = true;
        break;
      }
    }
    if (touches) affectedHosts.push(obj);
  }

  await Promise.all(affectedHosts.map((host) => _evaluateHostQueue(host, sm, quality)));
  return affectedHosts;
}

if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  const onObjTransform = (e) => {
    const detail = e?.detail;
    const obj = detail?.object || detail;
    if (!obj || !obj.isObject3D) return;
    const quality = detail?.phase === 'interactive' ? 'preview' : 'final';
    refreshBooleanDependents(obj, { quality }).catch(() => {});
  };
  window.addEventListener('blender:objectTransformed', onObjTransform);
  window.addEventListener('blender:transformChanged', onObjTransform);
}

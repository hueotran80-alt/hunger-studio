/**
 * Agent layer core: error contract, logging, events, rate limiting,
 * stable agent IDs, serializers and snapshot-based transactions that
 * share the SceneManager undo stack (Ctrl+Z).
 */
import * as THREE from 'three';
import { normalizeTxMode, getActiveSceneWriteLease, tryAcquireSceneWriteLeaseSync } from '../core/mutation-guard.js';
import { ShaderGraph, getShaderGraphForMaterial } from '../core/shader-graph.js';
import { applyShaderGraphToMaterial, clearShaderGraphFromMaterial } from '../core/shader-compiler-three.js';
import { getPaintLayerStack, ensurePaintLayerStack } from '../core/paint-layers.js';

export const ERROR_CODES = Object.freeze([
  'E_PERMISSION', 'E_NOT_FOUND', 'E_INVALID_ARG', 'E_DISABLED', 'E_TIMEOUT',
  'E_EXPORT', 'E_BUSY', 'E_CANCELLED', 'E_DISCONNECTED', 'E_IDEMPOTENCY_CONFLICT',
  'E_CORS', 'E_TOO_LARGE', 'E_UNSUPPORTED', 'E_NEEDS_CONFIRM', 'E_TX_CONFLICT', 'E_HISTORY_DRIFT',
  'E_CONFLICT', 'E_CLOUD', 'E_DEPENDENCY',
  'E_VIDEO_OP', 'E_LOOKDEV_OP', 'E_DIAG_OP', 'E_LOD_OP', 'E_COLLECTION_OP',
  'E_CAD_OP', 'E_MODIFIER_OP', 'E_SHADER_OP', 'E_BAKE_OP',
  'E_TIMELINE_OP', 'E_RIG_OP', 'E_PHYSICS_OP'
]);

export class AgentError extends Error {
  constructor(code, message, hint = '', toolId = null, extra = null) {
    super(message);
    this.name = 'AgentError';
    this.code = ERROR_CODES.includes(code) ? code : 'E_INVALID_ARG';
    this.hint = hint || '';
    this.toolId = toolId;
    if (extra && typeof extra === 'object' && extra.outcomeUnknown === true) {
      this.outcomeUnknown = true;
    }
  }
}

export function dependencyError(name) {
  return new AgentError('E_DEPENDENCY', 'Could not load the built-in ' + name + '.',
    'Retry the operation. If loading still fails, save the project and reload Studio.');
}

export const ok = (data) => ({ ok: true, data: data === undefined ? null : data });
export const fail = (code, message, hint = '', toolId = null, extra = null) => ({
  ok: false,
  error: {
    code,
    message,
    hint: hint || '',
    toolId: toolId || null,
    ...(extra?.outcomeUnknown === true ? { outcomeUnknown: true } : {}),
  },
});

export function toErrorObject(e, toolId) {
  if (e instanceof AgentError) {
    return {
      code: e.code,
      message: e.message,
      hint: e.hint,
      toolId: e.toolId || toolId || null,
      ...(e.outcomeUnknown === true ? { outcomeUnknown: true } : {}),
    };
  }
  const message = e?.message || String(e);
  let code = 'E_INVALID_ARG';
  let hint = 'Check arguments against agent.docs.get(toolId).params';
  if (/cors|cross-origin|failed to fetch|networkerror/i.test(message)) {
    code = 'E_CORS';
    hint = 'Load external files through agent.assets.importURL(url) so they go through the /api/agent/proxy allowlist.';
  } else if (/not (found|defined)|undefined|null/i.test(message)) {
    code = 'E_NOT_FOUND';
    hint = 'Use agent.scene.find({...}) or agent.scene.tree() to get a valid agentId first.';
  }
  return {
    code,
    message,
    hint,
    toolId: toolId || null,
    ...(e?.outcomeUnknown === true ? { outcomeUnknown: true } : {}),
  };
}

export const assertArg = (cond, message, hint, toolId) => {
  if (!cond) throw new AgentError('E_INVALID_ARG', message, hint, toolId);
};

// ---------------------------------------------------------------------------
// Logs / events / rate limit
// ---------------------------------------------------------------------------

const LEVELS = { debug: 0, log: 1, info: 1, warn: 2, error: 3 };

export class LogBuffer {
  constructor(max = 1000) {
    this.max = max;
    this.items = [];
    this.seq = 0;
  }

  push({ level = 'info', source = 'app', message = '', data }) {
    const entry = { seq: ++this.seq, ts: Date.now(), level, source, message: String(message).slice(0, 2000) };
    if (data !== undefined) entry.data = data;
    this.items.push(entry);
    if (this.items.length > this.max) this.items.shift();
    return entry;
  }

  query({ since = 0, level, source, limit = 200 } = {}) {
    const min = level ? (LEVELS[level] ?? 0) : 0;
    const out = this.items.filter(e =>
      e.ts >= since && (LEVELS[e.level] ?? 1) >= min && (!source || e.source === source));
    return out.slice(-limit);
  }
}

export class EventBus {
  constructor() { this.handlers = new Map(); }

  on(evt, cb) {
    if (!this.handlers.has(evt)) this.handlers.set(evt, new Set());
    this.handlers.get(evt).add(cb);
    return () => this.handlers.get(evt)?.delete(cb);
  }

  emit(evt, payload) {
    this.handlers.get(evt)?.forEach(cb => {
      try { cb(payload); } catch (e) { console.warn('[agent] event handler error', e); }
    });
  }
}

export class RateLimiter {
  constructor(limits) {
    this.limits = limits;
    this.windows = new Map();
  }

  take(bucket) {
    const limit = this.limits[bucket];
    if (!limit) return { allowed: true };
    const now = Date.now();
    const arr = (this.windows.get(bucket) || []).filter(t => now - t < 60000);
    if (arr.length >= limit) {
      this.windows.set(bucket, arr);
      return { allowed: false, retryInMs: 60000 - (now - arr[0]), limit };
    }
    arr.push(now);
    this.windows.set(bucket, arr);
    return { allowed: true };
  }
}

// ---------------------------------------------------------------------------
// Stable IDs
// ---------------------------------------------------------------------------

export class IdRegistry {
  constructor(prefix, key = 'agentId') {
    this.prefix = prefix;
    this.key = key;
    this.counter = 0;
    this.map = new Map();
  }

  _holder(obj) {
    return obj.userData ? obj.userData : obj;
  }

  assign(obj) {
    if (!obj) return null;
    const holder = this._holder(obj);
    const existing = holder[this.key];
    if (existing && this.map.get(existing) === obj) return existing;
    if (existing && !this.map.has(existing) && String(existing).startsWith(this.prefix)) {
      // Adopt IDs coming from a loaded project, keep the counter monotonic.
      this.map.set(existing, obj);
      const n = parseInt(String(existing).slice(this.prefix.length), 10);
      if (Number.isFinite(n) && n > this.counter) this.counter = n;
      return existing;
    }
    const id = `${this.prefix}${++this.counter}`;
    holder[this.key] = id;
    this.map.set(id, obj);
    return id;
  }

  get(id) { return this.map.get(id) || null; }

  delete(id) { this.map.delete(id); }
}

// ---------------------------------------------------------------------------
// Serialization helpers
// ---------------------------------------------------------------------------

export const r4 = (v) => Math.round(v * 10000) / 10000;
export const vec = (v) => (v ? [r4(v.x), r4(v.y), r4(v.z)] : null);
export const colorHex = (c) => (c && c.isColor ? `#${c.getHexString()}` : null);

export function fnv1a(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}

export function stableStringify(value) {
  const seen = new WeakSet();
  const walk = (v) => {
    if (v === null || typeof v !== 'object') return v;
    if (seen.has(v)) return '[Circular]';
    seen.add(v);
    if (Array.isArray(v)) return v.map(walk);
    const out = {};
    Object.keys(v).sort().forEach(k => { out[k] = walk(v[k]); });
    return out;
  };
  return JSON.stringify(walk(value));
}

/** Converts arbitrary values (Object3D, vectors, typed arrays...) to JSON-safe data. */
export function toPlain(value, describeNode, depth = 0) {
  if (value === null || value === undefined) return value ?? null;
  const t = typeof value;
  if (t === 'number') return Number.isFinite(value) ? value : null;
  if (t === 'string' || t === 'boolean') return value;
  if (t === 'function') return `[Function ${value.name || 'anonymous'}]`;
  if (t === 'bigint') return value.toString();
  if (depth > 6) return '[MaxDepth]';
  if (value.isObject3D) return describeNode ? describeNode(value) : { name: value.name, type: value.type };
  if (value.isVector2) return [r4(value.x), r4(value.y)];
  if (value.isVector3) return vec(value);
  if (value.isVector4 || value.isQuaternion) return [r4(value.x), r4(value.y), r4(value.z), r4(value.w)];
  if (value.isEuler) return [r4(value.x), r4(value.y), r4(value.z)];
  if (value.isColor) return colorHex(value);
  if (value.isMaterial) return { name: value.name, type: value.type, agentMatId: value.userData?.agentMatId || null };
  if (value.isTexture) return { name: value.name, textureId: value.userData?.agentTextureId || null };
  if (value.isBufferGeometry) return { type: value.type, verts: value.attributes?.position?.count || 0 };
  if (value instanceof Error) return { name: value.name, message: value.message };
  if (ArrayBuffer.isView(value)) return { typedArray: value.constructor.name, length: value.length };
  if (value instanceof Map) return Object.fromEntries([...value].map(([k, v]) => [String(k), toPlain(v, describeNode, depth + 1)]));
  if (value instanceof Set) return [...value].map(v => toPlain(v, describeNode, depth + 1));
  if (typeof HTMLElement !== 'undefined' && value instanceof HTMLElement) {
    return { element: value.tagName.toLowerCase(), agentId: value.dataset?.agentId || null };
  }
  if (Array.isArray(value)) return value.slice(0, 5000).map(v => toPlain(v, describeNode, depth + 1));
  const out = {};
  Object.keys(value).slice(0, 500).forEach(k => {
    out[k] = toPlain(value[k], describeNode, depth + 1);
  });
  return out;
}

// ---------------------------------------------------------------------------
// Snapshots & transactions
// ---------------------------------------------------------------------------

const COLOR_PROPS = ['color', 'emissive', 'sheenColor', 'attenuationColor', 'specularColor'];
const SCALAR_PROPS = [
  'name', 'emissiveIntensity', 'roughness', 'metalness', 'opacity', 'transparent', 'wireframe',
  'side', 'clearcoat', 'clearcoatRoughness', 'transmission', 'ior', 'sheen', 'sheenRoughness',
  'flatShading', 'vertexColors', 'alphaTest', 'depthWrite', 'visible', 'envMapIntensity',
  'thickness', 'specularIntensity', 'polygonOffset', 'polygonOffsetFactor', 'polygonOffsetUnits'
];
export const MAP_SLOTS = [
  'map', 'normalMap', 'roughnessMap', 'metalnessMap', 'aoMap', 'emissiveMap', 'alphaMap',
  'bumpMap', 'displacementMap', 'clearcoatMap', 'clearcoatNormalMap', 'clearcoatRoughnessMap',
  'sheenColorMap', 'transmissionMap', 'lightMap', 'specularColorMap', 'specularIntensityMap', 'matcap'
];
const LIGHT_PROPS = ['intensity', 'distance', 'angle', 'penumbra', 'decay', 'castShadow'];
const CAMERA_PROPS = ['fov', 'near', 'far', 'zoom'];
const DEEP_BUDGET = 20_000_000;

const isHelperNode = (o) => {
  if (o.userData?.lookdevOwned && o.userData?.lookdevRole === 'target') return false;
  return Boolean(o.userData?.isSystemObject || o.userData?.isHelper || /Helper$/.test(o.type || '') || o.isTransformControls);
};

function materialsOf(node) {
  const out = [];
  const add = (m) => { if (Array.isArray(m)) m.forEach(x => x && out.push(x)); else if (m) out.push(m); };
  add(node.material);
  add(node.userData?.__originalMaterial);
  return out;
}

function capturePaintStack(m, deepCopies) {
  const stack = getPaintLayerStack(m);
  if (!stack || stack.slots.size === 0) return null;
  if (!deepCopies) return null;
  const slots = new Map();
  for (const [slotKey, slot] of stack.slots.entries()) {
    let slotBytes = 0;
    for (const l of slot.layers) {
      slotBytes += l.data.byteLength + (l.mask ? l.mask.byteLength : 0);
    }
    if (deepCopies.used + slotBytes > DEEP_BUDGET) {
      throw new AgentError('E_TOO_LARGE', 'Paint layer snapshot exceeds the atomic snapshot budget.', 'Reduce texture resolution or layer count; no write has been applied.');
    }
    deepCopies.used += slotBytes;
    slots.set(slotKey, stack.snapshotSlot(slotKey));
  }
  return { revision: stack.revision || 0, slots };
}

function captureMaterial(m, deepCopies = null) {
  const vals = {};
  COLOR_PROPS.forEach(p => { if (m[p]?.isColor) vals[p] = m[p].getHex(); });
  SCALAR_PROPS.forEach(p => { if (p in m && typeof m[p] !== 'object') vals[p] = m[p]; });
  if (m.normalScale?.isVector2) vals.normalScale = [m.normalScale.x, m.normalScale.y];
  const maps = {};
  MAP_SLOTS.forEach(s => { if (s in m) maps[s] = m[s] || null; });
  const sg = getShaderGraphForMaterial(m);
  const shaderGraph = sg ? JSON.stringify(sg.toJSON()) : null;
  const pStack = getPaintLayerStack(m);
  const paintStackRev = pStack && pStack.slots.size > 0 ? (pStack.revision || 0) : -1;
  const paintStack = deepCopies ? capturePaintStack(m, deepCopies) : null;
  return { vals, maps, key: JSON.stringify(vals), shaderGraph, paintStackRev, paintStack };
}

function captureTexture(t) {
  return {
    repeat: [t.repeat.x, t.repeat.y], offset: [t.offset.x, t.offset.y], center: [t.center.x, t.center.y],
    rotation: t.rotation, wrapS: t.wrapS, wrapT: t.wrapT, channel: t.channel ?? 0, flipY: t.flipY,
    colorSpace: t.colorSpace
  };
}

function captureGeometry(g, deepCopies) {
  const attrs = {};
  Object.keys(g.attributes).forEach(k => { attrs[k] = g.attributes[k]; });
  const morph = {};
  Object.keys(g.morphAttributes || {}).forEach(k => { morph[k] = [...(g.morphAttributes[k] || [])]; });
  const entry = {
    attrs, index: g.index || null, morph,
    groups: JSON.stringify(g.groups || []),
    drawRange: [g.drawRange.start, g.drawRange.count],
    uvSeams: Array.isArray(g.userData?._uvSeams) ? JSON.stringify(g.userData._uvSeams) : null,
    copies: null
  };
  if (deepCopies) {
    entry.copies = new Map();
    const take = (attribute) => {
      const a = attribute?.isInterleavedBufferAttribute ? attribute.data : attribute;
      if (!a?.array || entry.copies.has(a)) return;
      if (deepCopies.used + a.array.length > DEEP_BUDGET) throw new AgentError('E_TOO_LARGE', 'Scene exceeds the atomic snapshot budget.', 'Use smaller scenes; no write has been applied.');
      deepCopies.used += a.array.length;
      entry.copies.set(a, a.array.slice());
    };
    Object.values(attrs).forEach(take);
    Object.values(morph).forEach(attributes => attributes.forEach(take));
    take(entry.index);
  }
  return entry;
}

function captureVrmSpringSnap(o) {
  const raw = o?.userData?.vrm?.springBoneManager?.joints;
  if (!raw) return null;
  const joints = Array.isArray(raw) ? raw : Array.from(raw);
  return JSON.stringify(joints.map((j) => {
    const s = j?.settings || {};
    const gd = s.gravityDir;
    return {
      stiffness: Number.isFinite(s.stiffness) ? s.stiffness : 1,
      dragForce: Number.isFinite(s.dragForce) ? s.dragForce : 0.4,
      gravityPower: Number.isFinite(s.gravityPower) ? s.gravityPower : 0,
      hitRadius: Number.isFinite(s.hitRadius) ? s.hitRadius : 0.02,
      gravityDir: [gd?.x ?? 0, gd?.y ?? -1, gd?.z ?? 0],
    };
  }));
}

function restoreVrmSpringSnap(o, snapJson) {
  const sbm = o?.userData?.vrm?.springBoneManager;
  if (!sbm?.joints || !snapJson) return;
  const list = JSON.parse(snapJson);
  const joints = Array.isArray(sbm.joints) ? sbm.joints : Array.from(sbm.joints);
  for (let i = 0; i < Math.min(joints.length, list.length); i += 1) {
    const s = joints[i]?.settings;
    const saved = list[i];
    if (!s || !saved) continue;
    s.stiffness = saved.stiffness;
    s.dragForce = saved.dragForce;
    s.gravityPower = saved.gravityPower;
    s.hitRadius = saved.hitRadius;
    if (Array.isArray(saved.gravityDir) && saved.gravityDir.length === 3) {
      if (s.gravityDir?.set) s.gravityDir.set(saved.gravityDir[0], saved.gravityDir[1], saved.gravityDir[2]);
      else s.gravityDir = new THREE.Vector3(saved.gravityDir[0], saved.gravityDir[1], saved.gravityDir[2]);
    }
  }
  sbm.reset?.();
}

function captureNode(o, sm) {
  const e = {
    parent: o.parent || null,
    index: o.parent ? o.parent.children.indexOf(o) : -1,
    p: o.position.toArray(), q: o.quaternion.toArray(), s: o.scale.toArray(),
    visible: o.visible, name: o.name,
    material: o.material || null,
    origMaterial: o.userData?.__originalMaterial || null,
    geometry: o.geometry || null,
    locked: !!o.userData?.locked,
    morph: o.morphTargetInfluences ? [...o.morphTargetInfluences] : null,
    shadow: [o.castShadow, o.receiveShadow],
    registered: !!(o.userData?.id && sm.objects.get(o.userData.id) === o),
    tags: o.userData?.tags ? JSON.stringify(o.userData.tags) : null,
    modifierStack: Array.isArray(o.userData?.modifierStack) ? JSON.stringify(o.userData.modifierStack) : null,
    baseGeometry: o.userData?.baseGeometry || null,
    stackRevision: typeof o.userData?.stackRevision === 'number' ? o.userData.stackRevision : null,
    cadMeta: o.userData?.cadMeta ? JSON.stringify(o.userData.cadMeta) : null,
    physics: o.userData?.physics ? JSON.stringify(o.userData.physics) : null,
    joints: Array.isArray(o.userData?.joints) ? JSON.stringify(o.userData.joints) : null,
    vrmSpringBones: o.userData?.vrm?.springBoneManager?.joints ? captureVrmSpringSnap(o) : null,
    extra: null
  };
  if (o.isLight) {
    e.extra = { color: o.color?.getHex() };
    LIGHT_PROPS.forEach(p => { if (p in o) e.extra[p] = o[p]; });
  } else if (o.isCamera) {
    e.extra = {};
    CAMERA_PROPS.forEach(p => { if (p in o) e.extra[p] = o[p]; });
  }
  return e;
}

const sameArr = (a, b) => {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
};

function nodeEqual(a, b) {
  return a.parent === b.parent && a.index === b.index && sameArr(a.p, b.p) && sameArr(a.q, b.q) &&
    sameArr(a.s, b.s) && a.visible === b.visible && a.name === b.name && a.material === b.material &&
    a.origMaterial === b.origMaterial && a.geometry === b.geometry && a.locked === b.locked &&
    sameArr(a.morph, b.morph) && sameArr(a.shadow, b.shadow) && a.registered === b.registered &&
    a.tags === b.tags && a.modifierStack === b.modifierStack && a.baseGeometry === b.baseGeometry &&
    a.stackRevision === b.stackRevision && a.cadMeta === b.cadMeta &&
    a.physics === b.physics && a.joints === b.joints && a.vrmSpringBones === b.vrmSpringBones && JSON.stringify(a.extra) === JSON.stringify(b.extra);
}

function materialEqual(a, b) {
  if (a.key !== b.key) return false;
  if ((a.shaderGraph ?? null) !== (b.shaderGraph ?? null)) return false;
  if ((a.paintStackRev ?? -1) !== (b.paintStackRev ?? -1)) return false;
  for (const s of new Set([...Object.keys(a.maps), ...Object.keys(b.maps)])) {
    if ((a.maps[s] || null) !== (b.maps[s] || null)) return false;
  }
  return true;
}

function arraysContentEqual(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function geometryLayoutChanged(b, a) {
  if (b.index !== a.index || b.groups !== a.groups || !sameArr(b.drawRange,a.drawRange) || b.uvSeams !== a.uvSeams) return true;
  for (const k of new Set([...Object.keys(b.attrs), ...Object.keys(a.attrs)])) if (b.attrs[k] !== a.attrs[k]) return true;
  for (const k of new Set([...Object.keys(b.morph), ...Object.keys(a.morph)])) if (!sameArr(b.morph[k],a.morph[k])) return true;
  return false;
}

// Capture only the target before the first lazy import. Neither object UUID
// nor BufferAttribute.version detects all edits (e.g. setXYZ during Edit Mode).
export function guardUVWrite(ctx, request, id) {
  if (request.assertUVWrite || request.execCtx?.readOnly) return request;
  request.assertActive();
  const mesh = ctx.mesh(id), g = mesh.geometry, epoch = ctx.sceneManager?._sceneEpoch;
  if (!g?.isBufferGeometry || mesh.isInstancedMesh) return request;
  const previous = captureGeometry(g, { used:0 });
  const metadata = () => JSON.stringify([g.userData?._uvPinned, mesh.userData?.stackRevision,
    g.morphTargetsRelative, mesh.userData?.uvSeams], (_,v) => v instanceof Set ? [...v] : v);
  const before = metadata();
  const cancel = () => { throw new AgentError('E_CANCELLED', 'Mesh changed while preparing UVs. Retry on the current mesh.'); };
  const active = () => {
    request.assertActive();
    if (ctx.sceneManager?._sceneEpoch !== epoch || mesh.geometry !== g) cancel();
  };
  const assertUVWrite = () => {
    active();
    let current;
    try { current = ctx.mesh(id); }
    catch (error) {
      if (error.code === 'E_NOT_FOUND' || error.code === 'E_INVALID_ARG') cancel();
      throw error;
    }
    if (current !== mesh) cancel();
    if (metadata() !== before || geometryLayoutChanged(previous, captureGeometry(g, null))) cancel();
    for (const [attr,copy] of previous.copies) if (!attr.array || !arraysContentEqual(copy,attr.array)) cancel();
  };
  return Object.create(request, {assertActive:{value:active}, assertUVWrite:{value:assertUVWrite}});
}

function captureAutoLODEntry(o, lodManager) {
  const ud = o?.userData || {};
  const hasAutoLOD = Object.prototype.hasOwnProperty.call(ud, 'autoLOD');
  const hasLodGeoms = Array.isArray(ud._autoLodGeoms);
  const hasLodTier = Object.prototype.hasOwnProperty.call(ud, '_autoLodTier');
  const hasOrigCastShadow = Object.prototype.hasOwnProperty.call(ud, '_origCastShadow');
  const hasMeshDetailFactor = Object.prototype.hasOwnProperty.call(ud, 'meshDetailFactor');
  const managed = Boolean(lodManager?.managedRoots?.has?.(o));
  if (!hasAutoLOD && !hasLodGeoms && !hasLodTier && !hasOrigCastShadow && !hasMeshDetailFactor && !managed) {
    return null;
  }
  return {
    managed,
    hasAutoLOD,
    autoLODJson: hasAutoLOD && ud.autoLOD !== undefined ? JSON.stringify(ud.autoLOD) : null,
    lodGeoms: hasLodGeoms ? [...ud._autoLodGeoms] : null,
    hasLodTier,
    lodTier: hasLodTier ? ud._autoLodTier : undefined,
    hasOrigCastShadow,
    origCastShadow: hasOrigCastShadow ? ud._origCastShadow : undefined,
    hasMeshDetailFactor,
    meshDetailFactor: hasMeshDetailFactor ? ud.meshDetailFactor : undefined,
    geom: o.geometry || null,
    baseGeometry: ud.baseGeometry || null,
  };
}

function emptyAutoLODEntry(nodeSnap = null) {
  return {
    managed: false,
    hasAutoLOD: false,
    autoLODJson: null,
    lodGeoms: null,
    hasLodTier: false,
    lodTier: undefined,
    hasOrigCastShadow: false,
    origCastShadow: undefined,
    hasMeshDetailFactor: false,
    meshDetailFactor: undefined,
    geom: nodeSnap?.geometry || null,
    baseGeometry: nodeSnap?.baseGeometry || null,
  };
}

function captureAutoLODState(nodes, lodManager) {
  const map = new Map();
  for (const o of nodes) {
    const entry = captureAutoLODEntry(o, lodManager);
    if (entry) map.set(o, entry);
  }
  return map;
}

function autoLODEntryEqual(a, b) {
  return a.managed === b.managed
    && a.hasAutoLOD === b.hasAutoLOD
    && a.autoLODJson === b.autoLODJson
    && sameArr(a.lodGeoms, b.lodGeoms)
    && a.hasLodTier === b.hasLodTier
    && a.lodTier === b.lodTier
    && a.hasOrigCastShadow === b.hasOrigCastShadow
    && a.origCastShadow === b.origCastShadow
    && a.hasMeshDetailFactor === b.hasMeshDetailFactor
    && a.meshDetailFactor === b.meshDetailFactor
    && a.geom === b.geom
    && a.baseGeometry === b.baseGeometry;
}

function collectAutoLODGeometries(entry, targetSet) {
  if (!entry || !targetSet) return;
  if (entry.geom?.isBufferGeometry) targetSet.add(entry.geom);
  if (entry.baseGeometry?.isBufferGeometry) targetSet.add(entry.baseGeometry);
  if (Array.isArray(entry.lodGeoms)) {
    for (const g of entry.lodGeoms) {
      if (g?.isBufferGeometry) targetSet.add(g);
    }
  }
}

export class SceneSnapshotter {
  constructor(ctx) {
    this.ctx = ctx;
  }

  get sm() { return this.ctx.sceneManager; }

  /** Agent-visible scope: rootContainer subtree + registered objects + non-system scene children. */
  collectNodes({ snapshot = false } = {}) {
    const sm = this.sm;
    const set = new Set();
    const roots = [sm.rootContainer];
    sm.objects.forEach(o => roots.push(o));
    sm.scene.children.forEach(c => {
      if (c !== sm.rootContainer && !isHelperNode(c) && c !== this.ctx.engine?.transformControls) roots.push(c);
    });
    const stack = [];
    for (let i = roots.length - 1; i >= 0; i -= 1) if (roots[i]) stack.push(roots[i]);
    while (stack.length > 0) {
      const o = stack.pop();
      if (!o || set.has(o)) continue;
      if (o !== sm.rootContainer && (isHelperNode(o) || (!snapshot && o.userData?.isHelper))) continue;
      set.add(o);
      for (let i = o.children.length - 1; i >= 0; i -= 1) stack.push(o.children[i]);
    }
    return set;
  }

  capture({ deep = false, targetObjects = null, captureTimeline = false, captureCollections = false, captureAutoLOD = false, captureLookDev = false } = {}) {
    const sm = this.sm;
    const nodes = new Map();
    const mats = new Map();
    const texs = new Map();
    const geos = new Map();
    const deepCopies = deep ? { used: 0, skipped: false } : null;
    const targetSet = Array.isArray(targetObjects) ? new Set(targetObjects) : (targetObjects instanceof Set ? targetObjects : null);
    const collected = this.collectNodes({ snapshot: true });
    collected.forEach(o => {
      nodes.set(o, captureNode(o, sm));
      materialsOf(o).forEach(m => {
        if (mats.has(m)) return;
        const useMatDeep = deepCopies && (!targetSet || targetSet.has(o) || targetSet.has(m)) ? deepCopies : null;
        const cm = captureMaterial(m, useMatDeep);
        mats.set(m, cm);
        Object.values(cm.maps).forEach(t => { if (t && !texs.has(t)) texs.set(t, captureTexture(t)); });
      });
      if (o.geometry?.isBufferGeometry && !geos.has(o.geometry)) {
        const useDeep = deepCopies && (!targetSet || targetSet.has(o) || targetSet.has(o.geometry)) ? deepCopies : null;
        geos.set(o.geometry, captureGeometry(o.geometry, useDeep));
      }
    });
    const tl = captureTimeline ? this._getTimeline() : null;
    const timeline = tl ? this._captureTimeline(tl) : null;
    const cm = captureCollections ? sm.collectionManager : null;
    const collections = cm?.toJSON ? JSON.stringify(cm.toJSON()) : null;
    const autoLOD = captureAutoLOD ? captureAutoLODState(collected, this.ctx.engine?.lodManager) : null;
    const lookDevRt = captureLookDev ? this._getLookDevRuntime() : null;
    const lookDev = lookDevRt?._captureEnvironmentState ? JSON.stringify(lookDevRt._captureEnvironmentState()) : null;
    const sim = this.ctx.app?.simulationManager;
    const physicsWorld = sim ? JSON.stringify({
      gravity: sim.gravity ? { x: sim.gravity.x, y: sim.gravity.y, z: sim.gravity.z } : { x: 0, y: -9.81, z: 0 },
      groundEnabled: Boolean(sim.groundEnabled),
      groundY: Number.isFinite(sim.groundY) ? sim.groundY : 0,
      debugEnabled: Boolean(sim.debugEnabled),
    }) : null;
    const rigSys = this.ctx.app?.rigSystem;
    const rigState = rigSys ? JSON.stringify({
      customPoses: rigSys.customPoses || {},
      isIKEnabled: Boolean(rigSys.isIKEnabled),
      chainBlends: rigSys.chainBlends instanceof Map ? [...rigSys.chainBlends.entries()] : [],
      hasIKChains: Boolean(rigSys.ikChains?.size > 0),
      ikTargetUuid: rigSys.ikHandlesGroup?.userData?.targetRoot?.uuid || null,
    }) : null;
    return {
      ts: Date.now(),
      nodes, mats, texs, geos,
      registry: new Map(sm.objects),
      selection: sm.getSelectedObjects(),
      active: sm.activeObject,
      deep,
      deepSkipped: !!deepCopies?.skipped,
      captureTimeline: Boolean(captureTimeline),
      timeline,
      captureCollections: Boolean(captureCollections),
      collections,
      captureAutoLOD: Boolean(captureAutoLOD),
      autoLOD,
      captureLookDev: Boolean(captureLookDev),
      lookDev,
      physicsWorld,
      rigState,
    };
  }

  _getTimeline() {
    return this.ctx.app?.timelineEngine || this.sm?.timelineEngine || null;
  }

  _getLookDevRuntime() {
    const studio = this.ctx.app?.studio || (typeof window !== 'undefined' ? window.studio : null);
    return studio?._getLookDevRuntime?.() || this.ctx.app?.lookDevRuntime || null;
  }

  _captureTimeline(tl) {
    if (!tl) return null;
    const tracks = typeof tl.exportTracks === 'function' ? tl.exportTracks() : [];
    const animData = typeof tl.exportAnimationData === 'function' ? tl.exportAnimationData() : null;
    const meta = {
      currentFrame: tl.currentFrame ?? 0,
      startFrame: tl.startFrame ?? 0,
      endFrame: tl.endFrame ?? 120,
      fps: tl.fps ?? 30,
      loop: Boolean(tl.loop),
      autoKeyframe: Boolean(tl.autoKeyframe),
      defaultInterpolation: tl.defaultInterpolation || 'smooth',
    };
    return JSON.stringify({ tracks, animData, meta });
  }

  _restoreTimeline(tl, jsonStr) {
    if (!tl || !jsonStr) return;
    const parsed = JSON.parse(jsonStr);
    const byId = new Map();
    const byName = new Map();
    this.collectNodes().forEach((o) => {
      if (o.userData?.id) byId.set(o.userData.id, o);
      if (o.uuid) byId.set(o.uuid, o);
      if (o.name && !byName.has(o.name)) byName.set(o.name, o);
    });
    const resolve = (id, name) => byId.get(id) || (name ? byName.get(name) : null) || null;
    if (typeof tl.clearAllKeyframes === 'function') tl.clearAllKeyframes();
    if (parsed.meta) {
      if (Number.isFinite(parsed.meta.fps)) tl.fps = parsed.meta.fps;
      if (Number.isFinite(parsed.meta.startFrame)) tl.startFrame = parsed.meta.startFrame;
      if (Number.isFinite(parsed.meta.endFrame)) tl.endFrame = parsed.meta.endFrame;
      if (typeof parsed.meta.loop === 'boolean') tl.loop = parsed.meta.loop;
      if (typeof parsed.meta.autoKeyframe === 'boolean') {
        if (typeof tl.setAutoKeyframe === 'function') tl.setAutoKeyframe(parsed.meta.autoKeyframe);
        else tl.autoKeyframe = parsed.meta.autoKeyframe;
      }
      if (parsed.meta.defaultInterpolation) tl.defaultInterpolation = parsed.meta.defaultInterpolation;
      if (Number.isFinite(parsed.meta.currentFrame)) tl.currentFrame = parsed.meta.currentFrame;
    }
    if (Array.isArray(parsed.tracks) && typeof tl.restoreTracks === 'function') {
      tl.restoreTracks(parsed.tracks, resolve);
    }
    if (parsed.animData && typeof tl.restoreAnimationData === 'function') {
      tl.restoreAnimationData(parsed.animData, resolve);
    } else if (typeof tl.evaluate === 'function') {
      tl.evaluate(tl.currentFrame);
    }
  }

  /** Diff of two snapshots; `after` may be omitted to compare against the live scene. */
  diff(before, after = null, { forRollback = false } = {}) {
    const now = after || this.capture({
      deep: false,
      captureTimeline: Boolean(before.captureTimeline),
      captureCollections: Boolean(before.captureCollections),
      captureAutoLOD: Boolean(before.captureAutoLOD),
      captureLookDev: Boolean(before.captureLookDev),
    });
    const autoLOD = [];
    if (before.captureAutoLOD && before.autoLOD && now.autoLOD) {
      new Set([...before.autoLOD.keys(), ...now.autoLOD.keys()]).forEach((obj) => {
        const b = before.autoLOD.get(obj) || emptyAutoLODEntry(before.nodes.get(obj));
        const a = now.autoLOD.get(obj) || emptyAutoLODEntry(now.nodes.get(obj));
        if (!autoLODEntryEqual(a, b)) autoLOD.push({ obj, b, a });
      });
    }
    const d = {
      nodes: [], mats: [], texs: [], geos: [], registry: [], autoLOD,
      selB: before.selection, actB: before.active, selA: now.selection, actA: now.active,
      timeline: (before.captureTimeline && before.timeline !== now.timeline)
        ? { b: before.timeline, a: now.timeline }
        : null,
      collections: (before.captureCollections && before.collections !== now.collections)
        ? { b: before.collections, a: now.collections }
        : null,
      lookDev: (before.captureLookDev && before.lookDev !== now.lookDev)
        ? { b: before.lookDev, a: now.lookDev }
        : null,
      physicsWorld: (before.physicsWorld && now.physicsWorld && before.physicsWorld !== now.physicsWorld)
        ? { b: before.physicsWorld, a: now.physicsWorld }
        : null,
      rigState: (before.rigState && now.rigState && before.rigState !== now.rigState)
        ? { b: before.rigState, a: now.rigState }
        : null,
    };

    new Set([...before.nodes.keys(), ...now.nodes.keys()]).forEach(o => {
      const b = before.nodes.get(o) || null;
      const a = now.nodes.get(o) || null;
      if (b && a && nodeEqual(a, b)) return;
      d.nodes.push({ obj: o, b, a });
    });

    // Materials: compare those present in both; new materials are carried by node refs.
    const afterMatBudget = before.deep && !forRollback ? { used: 0 } : null;
    before.mats.forEach((b, m) => {
      let a = now.mats.get(m) || captureMaterial(m);
      if (afterMatBudget && (a.paintStackRev !== b.paintStackRev)) {
        a = { ...a, paintStack: capturePaintStack(m, afterMatBudget) };
      }
      if (!materialEqual(a, b)) d.mats.push({ m, b, a });
    });
    before.texs.forEach((b, t) => {
      const a = now.texs.get(t) || captureTexture(t);
      if (JSON.stringify(a) !== JSON.stringify(b)) d.texs.push({ t, b, a });
    });

    before.geos.forEach((b, g) => {
      const a = now.geos.get(g) || captureGeometry(g, null);
      let changed = geometryLayoutChanged(b, a);
      // In-place edits (deep snapshots only)
      let afterCopies = null;
      if (b.copies) {
        b.copies.forEach((copy, attr) => {
          if (!attr.array || !arraysContentEqual(copy, attr.array)) {
            changed = true;
            afterCopies = afterCopies || new Map();
            if (attr.array) afterCopies.set(attr, attr.array.slice());
          }
        });
      }
      if (!changed) return;
      d.geos.push({ g, b, a: { ...a, copies: afterCopies } });
    });

    new Set([...before.registry.keys(), ...now.registry.keys()]).forEach(id => {
      const b = before.registry.get(id) || null;
      const a = now.registry.get(id) || null;
      if (a !== b) d.registry.push({ id, b, a });
    });

    const selChanged = before.active !== now.active || !sameArr(before.selection, now.selection);
    d.empty = !d.nodes.length && !d.mats.length && !d.texs.length && !d.geos.length && !d.registry.length && !d.timeline && !d.collections && !d.autoLOD.length && !d.lookDev && !d.physicsWorld && !d.rigState;
    d.selectionChanged = selChanged;
    return d;
  }

  summarize(d) {
    const label = (o) => o?.userData?.agentId || o?.name || o?.type;
    const added = [], removed = [], modified = [];
    d.nodes.forEach(({ obj, b, a }) => {
      if (!b) added.push({ agentId: obj.userData?.agentId || null, name: obj.name, type: obj.type });
      else if (!a) removed.push({ agentId: obj.userData?.agentId || null, name: b.name, type: obj.type });
      else {
        const fields = [];
        if (a.parent !== b.parent || a.index !== b.index) fields.push('hierarchy');
        if (!sameArr(a.p, b.p)) fields.push('position');
        if (!sameArr(a.q, b.q)) fields.push('rotation');
        if (!sameArr(a.s, b.s)) fields.push('scale');
        if (a.visible !== b.visible) fields.push('visible');
        if (a.name !== b.name) fields.push('name');
        if (a.material !== b.material || a.origMaterial !== b.origMaterial) fields.push('material');
        if (a.geometry !== b.geometry) fields.push('geometry');
        if (!sameArr(a.morph, b.morph)) fields.push('morph');
        if (JSON.stringify(a.extra) !== JSON.stringify(b.extra)) fields.push('properties');
        if (a.locked !== b.locked) fields.push('locked');
        if (fields.length) modified.push({ agentId: label(obj), name: a.name, fields });
      }
    });
    return {
      added, removed, modified,
      materialsChanged: d.mats.map(({ m, b, a }) => ({
        agentMatId: m.userData?.agentMatId || null, name: m.name,
        fields: Object.keys({ ...a.vals, ...b.vals }).filter(k => JSON.stringify(a.vals[k]) !== JSON.stringify(b.vals[k]))
          .concat(Object.keys({ ...a.maps, ...b.maps }).filter(k => (a.maps[k] || null) !== (b.maps[k] || null)))
      })),
      texturesChanged: d.texs.length,
      geometriesChanged: d.geos.length
    };
  }

  /** Applies the `side` ('b' = before, 'a' = after) of a diff to the live scene. */
  apply(d, side) {
    const sm = this.sm;
    const engine = this.ctx.engine;
    const other = side === 'b' ? 'a' : 'b';
    const tc = engine?.transformControls;

    // 1. Detach nodes absent on the target side.
    const detached = [];
    d.nodes.forEach(e => {
      if (e[side] || !e.obj.parent) return;
      if (tc?.object) {
        let hit = false;
        e.obj.traverse(c => { if (c === tc.object) hit = true; });
        if (hit) tc.detach();
      }
      e.obj.parent.remove(e.obj);
      detached.push(e.obj);
    });

    // 2. Re-attach / reorder.
    const structural = d.nodes.filter(e => e[side] && e[side].parent &&
      (!e[other] || e[other].parent !== e[side].parent || e[other].index !== e[side].index || e.obj.parent !== e[side].parent));
    structural.sort((x, y) => x[side].index - y[side].index);
    structural.forEach(e => {
      const t = e[side];
      if (e.obj.parent !== t.parent) t.parent.add(e.obj);
      const ch = t.parent.children;
      const i = ch.indexOf(e.obj);
      if (i !== -1 && i !== t.index) {
        ch.splice(i, 1);
        ch.splice(Math.min(Math.max(0, t.index), ch.length), 0, e.obj);
      }
    });

    // 3. Node properties.
    d.nodes.forEach(e => {
      const t = e[side];
      if (!t) return;
      const o = e.obj;
      o.position.fromArray(t.p);
      o.quaternion.fromArray(t.q);
      o.scale.fromArray(t.s);
      o.visible = t.visible;
      if (o.userData) o.userData.visible = t.visible;
      o.name = t.name;
      if ('material' in o && t.material) o.material = t.material;
      if (o.userData) {
        if (t.origMaterial) o.userData.__originalMaterial = t.origMaterial;
        else delete o.userData.__originalMaterial;
        o.userData.locked = t.locked;
        if (t.tags) o.userData.tags = JSON.parse(t.tags); else delete o.userData.tags;
        if (t.modifierStack !== null && t.modifierStack !== undefined) o.userData.modifierStack = JSON.parse(t.modifierStack);
        else delete o.userData.modifierStack;
        if (t.baseGeometry) o.userData.baseGeometry = t.baseGeometry;
        else delete o.userData.baseGeometry;
        if (t.stackRevision !== null && t.stackRevision !== undefined) o.userData.stackRevision = t.stackRevision;
        else delete o.userData.stackRevision;
        if (t.cadMeta !== null && t.cadMeta !== undefined) o.userData.cadMeta = JSON.parse(t.cadMeta);
        else delete o.userData.cadMeta;
        if (t.physics !== null && t.physics !== undefined) o.userData.physics = JSON.parse(t.physics);
        else delete o.userData.physics;
        if (t.joints !== null && t.joints !== undefined) o.userData.joints = JSON.parse(t.joints);
        else delete o.userData.joints;
        if (t.vrmSpringBones && t.vrmSpringBones !== e[other]?.vrmSpringBones) {
          restoreVrmSpringSnap(o, t.vrmSpringBones);
        }
      }
      if (t.geometry && o.geometry !== t.geometry) o.geometry = t.geometry;
      if (t.morph && o.morphTargetInfluences) t.morph.forEach((v, i) => { o.morphTargetInfluences[i] = v; });
      o.castShadow = t.shadow[0];
      o.receiveShadow = t.shadow[1];
      if (t.extra) {
        Object.entries(t.extra).forEach(([k, v]) => {
          if (k === 'color' && o.color?.isColor) o.color.setHex(v);
          else if (k in o) o[k] = v;
        });
        if (o.isCamera) o.updateProjectionMatrix?.();
      }
      o.updateMatrix();
    });

    // 4. Materials / textures.
    d.mats.forEach(e => {
      const t = e[side];
      const o = e[other];
      const m = e.m;
      Object.entries(t.vals).forEach(([k, v]) => {
        if (COLOR_PROPS.includes(k) && m[k]?.isColor) m[k].setHex(v);
        else if (k === 'normalScale' && m.normalScale) m.normalScale.set(v[0], v[1]);
        else m[k] = v;
      });
      Object.entries(t.maps).forEach(([s, tex]) => { m[s] = tex; });
      if ((t.shaderGraph ?? null) !== (o.shaderGraph ?? null)) {
        if (t.shaderGraph) {
          applyShaderGraphToMaterial(m, ShaderGraph.fromJSON(JSON.parse(t.shaderGraph)), { forceRecompile: true });
        } else {
          clearShaderGraphFromMaterial(m);
        }
      }
      if ((t.paintStackRev ?? -1) !== (o.paintStackRev ?? -1)) {
        if (t.paintStack) {
          const stack = ensurePaintLayerStack(m);
          for (const existingSlotKey of [...stack.slots.keys()]) {
            if (!t.paintStack.slots.has(existingSlotKey)) {
              stack.slots.delete(existingSlotKey);
            }
          }
          for (const [slotKey, snap] of t.paintStack.slots.entries()) {
            stack.restoreSlotSnapshot(slotKey, snap);
          }
          stack.revision = t.paintStack.revision;
        } else if ((t.paintStackRev ?? -1) < 0) {
          const stack = getPaintLayerStack(m);
          if (stack) {
            stack.slots.clear();
            stack.revision = 0;
          }
        }
      }
      m.needsUpdate = true;
    });
    d.texs.forEach(e => {
      const t = e[side];
      const tx = e.t;
      tx.repeat.set(...t.repeat); tx.offset.set(...t.offset); tx.center.set(...t.center);
      tx.rotation = t.rotation; tx.wrapS = t.wrapS; tx.wrapT = t.wrapT;
      if ('channel' in tx) tx.channel = t.channel;
      if (tx.flipY !== t.flipY || tx.colorSpace !== t.colorSpace) {
        tx.flipY = t.flipY;
        tx.colorSpace = t.colorSpace;
        tx.needsUpdate = true;
      }
    });

    // 5. Geometry.
    d.geos.forEach(e => {
      const t = e[side];
      const g = e.g;
      Object.keys({ ...g.attributes }).forEach(n => { if (!(n in t.attrs)) g.deleteAttribute(n); });
      Object.entries(t.attrs).forEach(([n, attr]) => { if (g.getAttribute(n) !== attr) g.setAttribute(n, attr); });
      if (g.index !== t.index) g.setIndex(t.index);
      g.morphAttributes = {};
      Object.entries(t.morph).forEach(([k, arr]) => { g.morphAttributes[k] = [...arr]; });
      g.groups = JSON.parse(t.groups);
      g.setDrawRange(t.drawRange[0], t.drawRange[1]);
      if (g.userData) {
        if (t.uvSeams !== null && t.uvSeams !== undefined) g.userData._uvSeams = JSON.parse(t.uvSeams);
        else delete g.userData._uvSeams;
      }
      if (t.copies) {
        t.copies.forEach((copy, attr) => {
          if (attr.array && attr.array.length === copy.length) attr.array.set(copy);
          else attr.array = copy.slice();
          attr.needsUpdate = true;
        });
      }
      Object.values(g.attributes).forEach(a => { a.needsUpdate = true; });
      g.boundingBox = null;
      g.boundingSphere = null;
    });

    // 6. Registry.
    const addedReg = [], removedReg = [];
    d.registry.forEach(r => {
      const t = r[side];
      if (t) { sm.objects.set(r.id, t); if (!r[other]) addedReg.push(t); }
      else { const o = r[other]; sm.objects.delete(r.id); if (o) removedReg.push(o); }
    });

    // 7. Timeline, Auto-LOD, Collections, Rig & Physics sync on Undo/Redo.
    if (d.autoLOD?.length) {
      const lodMgr = engine?.lodManager || null;
      d.autoLOD.forEach(({ obj, [side]: t }) => {
        if (!obj || !t) return;
        obj.userData = obj.userData || {};
        if (t.hasAutoLOD && t.autoLODJson !== null) obj.userData.autoLOD = JSON.parse(t.autoLODJson);
        else delete obj.userData.autoLOD;
        if (Array.isArray(t.lodGeoms)) obj.userData._autoLodGeoms = [...t.lodGeoms];
        else delete obj.userData._autoLodGeoms;
        if (t.hasLodTier) obj.userData._autoLodTier = t.lodTier;
        else delete obj.userData._autoLodTier;
        if (t.hasOrigCastShadow) obj.userData._origCastShadow = t.origCastShadow;
        else delete obj.userData._origCastShadow;
        if (t.hasMeshDetailFactor) obj.userData.meshDetailFactor = t.meshDetailFactor;
        else delete obj.userData.meshDetailFactor;
        if (t.baseGeometry) obj.userData.baseGeometry = t.baseGeometry;
        else delete obj.userData.baseGeometry;
        if (t.geom && obj.geometry !== t.geom) obj.geometry = t.geom;
        if (lodMgr?.managedRoots) {
          if (t.managed) lodMgr.managedRoots.add(obj);
          else lodMgr.managedRoots.delete(obj);
        }
      });
    }
    if (d.collections && sm.collectionManager?.fromJSON && d.collections[side]) {
      sm.collectionManager.fromJSON(JSON.parse(d.collections[side]), { silent: true });
    }
    if (d.timeline) {
      const tl = this._getTimeline();
      if (tl && d.timeline[side]) this._restoreTimeline(tl, d.timeline[side]);
    }
    const rigSys = this.ctx.app?.rigSystem;
    if (d.nodes.some((e) => e.obj?.isBone)) {
      sm.rootContainer?.updateMatrixWorld?.(true);
      rigSys?.updateSkeletonHelper?.();
    }
    if (rigSys && d.rigState && d.rigState[side]) {
      const rs = JSON.parse(d.rigState[side]);
      rigSys.customPoses = rs.customPoses && typeof rs.customPoses === 'object' ? rs.customPoses : {};
      rigSys._persistCustomPoses?.();
      const curTargetUuid = rigSys.ikHandlesGroup?.userData?.targetRoot?.uuid || null;
      if (!rs.hasIKChains && (rigSys.ikChains?.size > 0 || rigSys.ikHandlesGroup)) {
        if (rigSys.ikHandlesGroup) {
          rigSys.ikHandlesGroup.parent?.remove(rigSys.ikHandlesGroup);
          rigSys.ikHandlesGroup.traverse?.((node) => {
            node.geometry?.dispose?.();
            if (Array.isArray(node.material)) node.material.forEach((m) => m?.dispose?.());
            else node.material?.dispose?.();
          });
          rigSys.ikHandlesGroup = null;
        }
        rigSys.ikChains?.clear?.();
        rigSys.activeIKHandle = null;
      } else if (rs.hasIKChains && (rigSys.ikChains?.size === 0 || curTargetUuid !== rs.ikTargetUuid)) {
        let targetObj = null;
        if (rs.ikTargetUuid) {
          for (const node of this.collectNodes()) {
            if (node.uuid === rs.ikTargetUuid) { targetObj = node; break; }
          }
        }
        if (targetObj && typeof rigSys.setupTwoBoneIK === 'function') {
          rigSys.setupTwoBoneIK(targetObj);
        }
      }
      if (rigSys.chainBlends instanceof Map && Array.isArray(rs.chainBlends)) {
        rigSys.chainBlends.clear();
        for (const [k, v] of rs.chainBlends) rigSys.chainBlends.set(k, v);
      }
      if (typeof rs.isIKEnabled === 'boolean' && rigSys.isIKEnabled !== rs.isIKEnabled) {
        rigSys.isIKEnabled = rs.isIKEnabled;
        rigSys._syncHelperVisibility?.();
      }
    }
    const sim = this.ctx.app?.simulationManager;
    if (sim && d.physicsWorld && d.physicsWorld[side]) {
      const pw = JSON.parse(d.physicsWorld[side]);
      if (pw.gravity) {
        if (typeof sim.setGravity === 'function') sim.setGravity(pw.gravity.x, pw.gravity.y, pw.gravity.z);
        else sim.gravity = { ...pw.gravity };
      }
      if (typeof sim.setGroundEnabled === 'function') sim.setGroundEnabled(Boolean(pw.groundEnabled), pw.groundY ?? 0);
      else { sim.groundEnabled = Boolean(pw.groundEnabled); sim.groundY = pw.groundY ?? 0; }
      if (typeof sim.setDebugEnabled === 'function') sim.setDebugEnabled(Boolean(pw.debugEnabled));
    }
    if (sim?.world) {
      const physicsConfigChanged = d.nodes.some((e) => (e.b?.physics ?? null) !== (e.a?.physics ?? null) || (e.b?.joints ?? null) !== (e.a?.joints ?? null));
      if (physicsConfigChanged) {
        for (const e of d.nodes) {
          const t = e[side];
          if (!t) {
            if (sim.bodies?.has?.(e.obj)) sim.removeObject(e.obj, false);
            continue;
          }
          if (t.physics) {
            const cfg = JSON.parse(t.physics);
            if (cfg.enabled !== false) sim.addObject(e.obj, cfg);
            else if (sim.bodies?.has?.(e.obj)) sim.removeObject(e.obj, false);
          } else if (sim.bodies?.has?.(e.obj)) {
            sim.removeObject(e.obj, false);
          }
        }
        sim._relinkJoints?.();
      } else if (sim.bodies?.size > 0) {
        let syncedAny = false;
        for (const e of d.nodes) {
          const entry = sim.bodies.get(e.obj);
          if (entry && e[side] && (!e[other] || !sameArr(e[side].p, e[other].p) || !sameArr(e[side].q, e[other].q))) {
            e.obj.updateWorldMatrix?.(true, false);
            sim._syncBodyFromObject?.(entry);
            syncedAny = true;
          }
        }
        if (syncedAny) {
          sim._initial = null;
          sim._hasStepped = false;
        }
      }
    }

    // 8. Selection.
    const sel = (side === 'b' ? d.selB : d.selA).filter(o => o.parent);
    const act = side === 'b' ? d.actB : d.actA;
    sm.selectedObjects.clear();
    sel.forEach(o => sm.selectedObjects.add(o));
    sm.activeObject = act && act.parent ? act : (sel[sel.length - 1] || null);

    // 8. Notify UI.
    removedReg.forEach(o => sm.emit('objectRemoved', { object: o }));
    addedReg.forEach(o => sm.emit('objectAdded', { object: o, parent: o.parent }));
    sm.emit('hierarchyChanged');
    sm.emit('selectionChanged', { selected: sm.getSelectedObjects(), active: sm.activeObject });
    // Camera registration reapplies optics and can reset depth of field. Restore the final pass settings last.
    if (d.lookDev && d.lookDev[side]) {
      this._getLookDevRuntime()?._applyEnvironmentState?.(JSON.parse(d.lookDev[side]));
    }
    if (typeof window !== 'undefined') {
      window.outliner?.render?.();
      const em = window.editMode;
      if (em?.isActive && d.geos.length && typeof em.syncTopologyFromGeometry === 'function') {
        try { em.syncTopologyFromGeometry(); } catch (_) { /* ignore */ }
      }
    }
    sm.requestRender?.();
    engine?.requestRender?.();
    return { detached };
  }

  /** Releases GPU resources of nodes that only existed on one discarded side. */
  disposeOrphans(nodes, keepSnapshot, candidateGeos) {
    const sm = this.sm;
    const keepMat = new Set(keepSnapshot.mats.keys());
    const keepTex = new Set(keepSnapshot.texs.keys());
    nodes.forEach(o => o.traverse(c => {
      if (c.geometry?.isBufferGeometry) candidateGeos.add(c.geometry);
      materialsOf(c).forEach(m => {
        if (!keepMat.has(m)) {
          if (typeof sm?.disposeMaterial === 'function') sm.disposeMaterial(m);
          else m.dispose?.();
        }
      });
    }));
    // Also dispose orphaned textures from in-place or replaced materials not in keepSnapshot
    if (sm) {
      const liveTex = new Set();
      this.collectNodes().forEach(o => {
        materialsOf(o).forEach(m => {
          sm._forEachMaterialTexture?.(m, t => liveTex.add(t));
        });
      });
      nodes.forEach(o => o.traverse(c => {
        materialsOf(c).forEach(m => {
          sm._forEachMaterialTexture?.(m, t => {
            if (!keepTex.has(t) && !liveTex.has(t) && !sm._isTextureLiveInHistory?.(t)) {
              t.dispose?.();
            }
          });
        });
      }));
    }
  }
}

/**
 * Transaction manager. While a transaction is open, SceneManager commands are captured
 * (not pushed); on commit a single composite command is pushed to the shared undo stack.
 */
export class TxManager {
  constructor(ctx) {
    this.ctx = ctx;
    this.snap = new SceneSnapshotter(ctx);
    this.stack = [];
    this.history = [];
    this.seq = 0;
    this.epoch = 0;
    this.activeOwnerToken = null;
    this._installed = false;
    this._idleTimer = null;
    this._idleTimeoutMs = 120000;
  }

  get open() { return this.stack.length > 0; }
  get current() { return this.stack[this.stack.length - 1] || null; }

  install() {
    if (this._installed) return;
    const sm = this.ctx.sceneManager;
    sm._sceneEpoch ??= 1;
    sm.on?.('sceneInvalidated', () => this._discardStale());
    // A staged editor import must not publish into another owner's capture.
    const capturing = sm._isCapturingCommands;
    sm._isCapturingCommands = () => this.open || Boolean(capturing?.());
    this._origExecute = sm.executeCommand.bind(sm);
    this._origUndo = sm.undo.bind(sm);
    this._origRedo = sm.redo.bind(sm);
    this._origClearHistory = sm.clearHistory.bind(sm);
    sm.executeCommand = (...args) => {
      if (this.open) {
        if (this.current.positionEdits) {
          return this._origExecute(...args);
        }
        const [cmd] = args;
        this.stack.forEach(t => t.ops.push(cmd?.description || cmd?.constructor?.name || 'command'));
        return;
      }
      return this._origExecute(...args);
    };
    sm.undo = (...args) => {
      if (this.open) {
        this.ctx.notify?.('Agent transaction in progress — wait for commit before Undo.');
        return;
      }
      return this._origUndo(...args);
    };
    sm.redo = (...args) => {
      if (this.open) {
        this.ctx.notify?.('Agent transaction in progress — wait for commit before Redo.');
        return;
      }
      return this._origRedo(...args);
    };
    sm.clearHistory = (...args) => {
      if (this.open) return;
      return this._origClearHistory(...args);
    };
    this._installed = true;
  }

  // A snapshot belongs to one scene. Applying its inverse to a replacement
  // scene would delete the new objects and resurrect the disposed ones.
  _discardStale() {
    const root = this.stack[0];
    if (!root || root.sceneEpoch === this.ctx.sceneManager._sceneEpoch) return;
    clearTimeout(this._idleTimer);
    this._invalidated = new Set(this.stack.map(t => t.txId));
    for (const tx of this.stack.splice(0)) {
      tx._abortOff?.();
      tx._ownedLease?.release?.();
      tx._ownedLease = null;
      tx.status = 'cancelled';
      tx.before = null;
    }
    this.epoch++;
    this.activeOwnerToken = null;
  }

  begin(label = 'Agent action', {
    deep = false,
    explicit = false,
    sessionToken = null,
    txMode = null,
    readOnly = false,
    signal = null,
    ownerToken = null,
    guard = null,
    sceneEpoch = null,
    targetObjects = null,
    captureTimeline = false,
    captureCollections = false,
    captureAutoLOD = false,
    captureLookDev = false,
    idleTimeoutMs = null,
    positionTargets = null,
  } = {}) {
    this._discardStale();
    if (this.current?.positionEdits || (positionTargets && (!(positionTargets instanceof Map) || this.open || !explicit || typeof ownerToken !== 'symbol' || typeof sessionToken !== 'symbol'))) {
      throw new AgentError('E_TX_CONFLICT', 'Position corrections require an isolated explicit transaction.');
    }
    if (this.ctx.sceneManager?._placingGLTF) {
      throw new AgentError('E_TX_CONFLICT', 'A GLTF edit is being applied.', 'Retry after placement finishes.', 'tx.begin');
    }
    const smRef = this.ctx.sceneManager;
    const activeSceneLease = getActiveSceneWriteLease(smRef);
    const ownSceneLease = Boolean(this.stack.length > 0 && this.activeOwnerToken && activeSceneLease?.ownerToken === this.activeOwnerToken);
    const effectiveLeaseOwner = ownerToken || (ownSceneLease ? this.activeOwnerToken : null);
    const foreignSceneLease = Boolean(activeSceneLease && (!effectiveLeaseOwner || activeSceneLease.ownerToken !== effectiveLeaseOwner));
    const openBatchOnScene = Array.isArray(smRef?._batchStack) && smRef._batchStack.length > 0;
    if (foreignSceneLease || openBatchOnScene) {
      throw new AgentError('E_TX_CONFLICT', 'Another scene transaction or batch currently holds the SceneManager.', 'Retry after the active scene transaction finishes.', 'tx.begin');
    }
    const resolvedMode = normalizeTxMode(txMode, { deep });
    if (readOnly === true || resolvedMode === 'none') {
      throw new AgentError('E_PERMISSION', 'Read-only context forbids write transactions.', '', 'tx.begin');
    }
    if (signal?.aborted || guard?.isRevoked?.()) {
      const code = signal?.reason?.code === 'E_TIMEOUT' ? 'E_TIMEOUT' : 'E_CANCELLED';
      throw new AgentError(code, signal?.reason?.message || 'Cannot begin transaction on an aborted or revoked request.', '', 'tx.begin');
    }
    const curSceneEpoch = this.ctx.sceneManager?._sceneEpoch;
    if (sceneEpoch !== null && sceneEpoch !== undefined && curSceneEpoch !== undefined && sceneEpoch !== curSceneEpoch) {
      throw new AgentError('E_CANCELLED', 'Scene was replaced before transaction start.', '', 'tx.begin');
    }
    if (this.activeOwnerToken && ownerToken && this.activeOwnerToken !== ownerToken && this.open) {
      throw new AgentError('E_TX_CONFLICT', 'Another transaction owner currently holds the scene lock.', 'Wait for the active transaction to finish.', 'tx.begin');
    }
    if (explicit && this.stack.some(t => t.explicit)) {
      throw new AgentError('E_TX_CONFLICT', `Transaction ${this.stack.find(t => t.explicit).txId} is still open`,
        'Call agent.tx.commit(txId) or agent.tx.rollback(txId) before agent.tx.begin().', 'tx.begin');
    }
    let ownedLease = null;
    let txRef = null;
    if (this.stack.length === 0) {
      this.epoch += 1;
      this.activeOwnerToken = ownerToken || Symbol(label);
      const acquired = tryAcquireSceneWriteLeaseSync(smRef, {
        kind: 'agent',
        label,
        ownerToken: this.activeOwnerToken,
        isUnwinding: () => Boolean(txRef?.signal?.aborted || txRef?.guard?.isRevoked?.() || (txRef && txRef.status !== 'open')),
      });
      if (acquired.acquired) ownedLease = acquired.lease;
    }
    const snapshotDeep = resolvedMode === 'deep' || resolvedMode === 'delta' || Boolean(deep);
    const wantCollections = Boolean(captureCollections || explicit);
    const wantAutoLOD = Boolean(captureAutoLOD || explicit);
    const wantLookDev = Boolean(captureLookDev || explicit);
    if (this.stack.length > 0) {
      // Backfill enclosing open transactions before a nested write mutates collections, Auto-LOD, or Look-Dev.
      for (const ancestor of this.stack) {
        if (wantCollections && !ancestor.before.captureCollections) {
          const cm = smRef?.collectionManager;
          ancestor.before.captureCollections = true;
          ancestor.before.collections = cm?.toJSON ? JSON.stringify(cm.toJSON()) : null;
        }
        if (wantAutoLOD && !ancestor.before.captureAutoLOD) {
          ancestor.before.captureAutoLOD = true;
          ancestor.before.autoLOD = captureAutoLODState(this.snap.collectNodes(), this.ctx.engine?.lodManager);
        }
        if (wantLookDev && !ancestor.before.captureLookDev) {
          const ld = this.snap._getLookDevRuntime();
          ancestor.before.captureLookDev = true;
          ancestor.before.lookDev = ld?._captureEnvironmentState ? JSON.stringify(ld._captureEnvironmentState()) : null;
        }
      }
    }
    let beforeSnap;
    try {
      beforeSnap = positionTargets ? null : this.snap.capture({
        deep: snapshotDeep,
        targetObjects,
        captureTimeline: Boolean(captureTimeline || explicit),
        captureCollections: wantCollections,
        captureAutoLOD: wantAutoLOD,
        captureLookDev: wantLookDev,
      });
    } catch (snapErr) {
      if (this.stack.length === 0) {
        this.activeOwnerToken = null;
      }
      ownedLease?.release?.();
      throw snapErr;
    }
    const tx = {
      txId: `tx_${++this.seq}`,
      label,
      explicit,
      sessionToken: explicit ? sessionToken : null,
      deep: snapshotDeep,
      txMode: resolvedMode,
      rollbackable: resolvedMode !== 'external',
      epoch: this.epoch,
      sceneEpoch: sceneEpoch ?? curSceneEpoch ?? null,
      ownerToken: this.activeOwnerToken,
      guard: guard || null,
      signal: signal || null,
      idleTimeoutMs: Number.isFinite(Number(idleTimeoutMs)) && Number(idleTimeoutMs) > 0 ? Number(idleTimeoutMs) : this._idleTimeoutMs,
      ts: Date.now(),
      ops: [],
      before: beforeSnap,
      nested: this.stack.length > 0,
      positionTargets,
      positionEdits: positionTargets ? [] : null,
      status: 'open',
      _abortOff: null,
      _ownedLease: ownedLease,
    };
    txRef = tx;
    if (signal) {
      const onAbort = () => this.abortBySignal(signal, 'aborted');
      signal.addEventListener('abort', onAbort, { once: true });
      tx._abortOff = () => signal.removeEventListener('abort', onAbort);
    }
    this.stack.push(tx);
    if (explicit) this._touch(tx);
    return tx;
  }

  _touch(tx) {
    clearTimeout(this._idleTimer);
    if (!tx?.explicit) return;
    const delayMs = tx.idleTimeoutMs || this._idleTimeoutMs || 120000;
    this._idleTimer = setTimeout(() => {
      if (tx.status === 'open') {
        this.ctx.log?.push({ level: 'warn', source: 'agent', message: `Auto-rollback idle explicit transaction ${tx.txId} after timeout` });
        try {
          if (this.current === tx) {
            this.rollback(tx.txId);
          } else {
            while (this.current && this.stack.includes(tx)) this.rollback(this.current.txId);
          }
          this.ctx.events?.emit('tx:expired', { txId: tx.txId, label: tx.label, action: 'rollback' });
        } catch (_) { /* ignore */ }
      }
    }, delayMs);
    if (typeof this._idleTimer.unref === 'function') this._idleTimer.unref();
  }

  touchExplicit() {
    const ex = this.stack.find(t => t.explicit);
    if (ex) this._touch(ex);
  }

  _find(txId, toolId) {
    this._discardStale();
    if (this._invalidated?.has(txId)) {
      throw new AgentError('E_CANCELLED', 'Scene replaced during transaction.', '', toolId);
    }
    const tx = txId ? this.stack.find(t => t.txId === txId) : this.current;
    if (!tx) {
      throw new AgentError('E_NOT_FOUND', `Transaction ${txId || '(current)'} is not open`,
        'Use agent.tx.list() to inspect transactions; only open ones can be committed or rolled back.', toolId);
    }
    if (tx !== this.current) {
      throw new AgentError('E_TX_CONFLICT', `Transaction ${tx.txId} has nested transactions still open`,
        `Close ${this.current.txId} first.`, toolId);
    }
    return tx;
  }

  commit(txId) {
    const tx = this._find(txId, 'tx.commit');
    if (tx.signal?.aborted || tx.guard?.isRevoked?.() || tx.epoch !== this.epoch) {
      const code = tx.signal?.reason?.code === 'E_TIMEOUT' ? 'E_TIMEOUT' : 'E_CANCELLED';
      this.rollback(tx.txId);
      throw new AgentError(code, tx.signal?.reason?.message || `Transaction ${tx.txId} was cancelled or invalidated before commit.`, '', 'tx.commit');
    }
    if (tx.positionEdits) return this._finishPositions(tx, true);
    const d = this.snap.diff(tx.before);
    tx._abortOff?.();
    tx._abortOff = null;
    this.stack.pop();
    const summary = this.snap.summarize(d);
    tx.status = 'committed';
    tx.changes = summary;
    if (!tx.nested && !d.empty) {
      const label = `Agent: ${tx.label}`;
      const sm = this.ctx.sceneManager;
      const oldMatSet = new Set();
      const newMatSet = new Set();
      const oldTexSet = new Set();
      const newTexSet = new Set();
      const diffTexSet = new Set();
      const oldGeoSet = new Set();
      const newGeoSet = new Set();
      const collectMatHolder = (holder, target) => {
        if (!holder) return;
        if (Array.isArray(holder)) holder.forEach(m => { if (m?.isMaterial) target.add(m); });
        else if (holder.isMaterial) target.add(holder);
      };
      const collectMatTex = (m, targetSet) => {
        if (!m || !sm?._forEachMaterialTexture) return;
        sm._forEachMaterialTexture(m, t => {
          if (t?.isTexture) {
            diffTexSet.add(t);
            targetSet?.add(t);
          }
        });
      };
      d.nodes.forEach(({ b, a }) => {
        if (b) {
          collectMatHolder(b.material, oldMatSet);
          collectMatHolder(b.origMaterial, oldMatSet);
          if (b.geometry?.isBufferGeometry) oldGeoSet.add(b.geometry);
          if (b.baseGeometry?.isBufferGeometry) oldGeoSet.add(b.baseGeometry);
        }
        if (a) {
          collectMatHolder(a.material, newMatSet);
          collectMatHolder(a.origMaterial, newMatSet);
          if (a.geometry?.isBufferGeometry) newGeoSet.add(a.geometry);
          if (a.baseGeometry?.isBufferGeometry) newGeoSet.add(a.baseGeometry);
        }
      });
      (d.autoLOD || []).forEach(({ b, a }) => {
        collectAutoLODGeometries(b, oldGeoSet);
        collectAutoLODGeometries(a, newGeoSet);
      });
      d.mats.forEach(({ m, b, a }) => {
        oldMatSet.add(m);
        newMatSet.add(m);
        Object.values(b.maps || {}).forEach(t => { if (t?.isTexture) { diffTexSet.add(t); oldTexSet.add(t); } });
        Object.values(a.maps || {}).forEach(t => { if (t?.isTexture) { diffTexSet.add(t); newTexSet.add(t); } });
      });
      oldMatSet.forEach(m => collectMatTex(m, oldTexSet));
      newMatSet.forEach(m => collectMatTex(m, newTexSet));
      const oldMaterials = [...oldMatSet];
      const newMaterials = [...newMatSet];
      const oldTextures = [...oldTexSet];
      const newTextures = [...newTexSet];
      const diffTextures = [...diffTexSet];
      const oldGeometries = [...oldGeoSet];
      const newGeometries = [...newGeoSet];
      const estimateBytes = () => {
        let bytes = 0;
        const countedGeos = new Set();
        const countedSkels = new Set();
        const texBytes = (t) => {
          if (!t) return 0;
          const w = t.image?.width || 0;
          const h = t.image?.height || 0;
          if (!(w > 0 && h > 0)) return 0;
          const bpp = t.type === THREE.FloatType ? 16 : (t.type === THREE.HalfFloatType ? 8 : 4);
          const mipFactor = t.generateMipmaps === false ? 1 : 1.33;
          return Math.round(w * h * bpp * mipFactor);
        };
        for (const t of diffTextures) {
          bytes += texBytes(t);
        }
        for (const m of [...oldMaterials, ...newMaterials]) {
          if (!m) continue;
          bytes += 2048; // material shader/uniform struct baseline
          const sgJson = m.userData?.shaderGraphJson;
          if (typeof sgJson === 'string') bytes += sgJson.length * 2;
        }
        for (const e of d.mats) {
          for (const side of ['b', 'a']) {
            const ps = e[side]?.paintStack;
            if (ps?.slots) {
              for (const snap of ps.slots.values()) {
                for (const l of snap?.layers || []) {
                  bytes += (l?.bytes?.byteLength || 0) + (l?.mask?.byteLength || 0);
                }
              }
            }
          }
        }
        for (const e of d.geos) {
          for (const side of ['b', 'a']) {
            const copies = e[side]?.copies;
            if (copies) copies.forEach(arr => { bytes += arr?.byteLength || 0; });
          }
        }
        for (const e of d.nodes) {
          if (e.b && e.a) continue; // only added/removed nodes hold extra geometry/skeleton in history
          const obj = e.obj;
          if (!obj) continue;
          obj.traverse?.((c) => {
            if (c.geometry && !countedGeos.has(c.geometry)) {
              countedGeos.add(c.geometry);
              for (const attr of Object.values(c.geometry.attributes || {})) {
                bytes += attr?.array?.byteLength || 0;
              }
              if (c.geometry.index?.array) bytes += c.geometry.index.array.byteLength;
            }
            if (c.skeleton && !countedSkels.has(c.skeleton)) {
              countedSkels.add(c.skeleton);
              bytes += (c.skeleton.bones?.length || 0) * 192;
              bytes += (c.skeleton.boneInverses?.length || 0) * 64;
              if (c.skeleton.boneMatrices?.byteLength) bytes += c.skeleton.boneMatrices.byteLength;
              if (c.skeleton.boneTexture) bytes += texBytes(c.skeleton.boneTexture);
            }
          });
        }
        return bytes;
      };
      const cmdBytes = estimateBytes();
      const cmd = {
        description: label,
        isAgentCommand: true,
        txId: tx.txId,
        bytes: cmdBytes,
        oldMaterials,
        newMaterials,
        oldTextures,
        newTextures,
        oldGeometries,
        newGeometries,
        execute: () => this.snap.apply(d, 'a'),
        undo: () => this.snap.apply(d, 'b'),
        dataSize: () => cmdBytes,
        dispose: (activeCtx = null) => {
          if (!sm) return;
          const disposedMats = activeCtx?.disposedMats || new Set();
          const disposedTexs = activeCtx?.disposedTexs || new Set();
          for (const m of [...oldMaterials, ...newMaterials]) {
            if (!m || disposedMats.has(m)) continue;
            if (!sm._isMaterialLive?.(m)) {
              sm.disposeMaterial?.(m, null, activeCtx);
              disposedMats.add(m);
            }
          }
          const liveTex = new Set();
          this.snap.collectNodes().forEach(o => {
            materialsOf(o).forEach(m => {
              sm._forEachMaterialTexture?.(m, t => liveTex.add(t));
            });
          });
          for (const t of diffTextures) {
            if (!t || liveTex.has(t) || disposedTexs.has(t)) continue;
            if (sm._isTextureLiveInHistory?.(t)) continue;
            disposedTexs.add(t);
            try {
              t.dispose?.();
            } catch (_) {}
          }
        },
      };
      this._origExecute(cmd);
    }
    if (!tx.nested) {
      clearTimeout(this._idleTimer);
      this.epoch += 1;
      this.activeOwnerToken = null;
      tx._ownedLease?.release?.();
      tx._ownedLease = null;
    }
    this._record(tx);
    this.ctx.events?.emit('scene:change', { source: 'agent', txId: tx.txId, label: tx.label, changes: summary });
    return { txId: tx.txId, label: tx.label, committed: !d.empty, changes: summary, deepSkipped: tx.before.deepSkipped, txMode: tx.txMode, rollbackable: tx.rollbackable };
  }

  rollback(txId) {
    const tx = this._find(txId, 'tx.rollback');
    if (tx.positionEdits) return this._finishPositions(tx, false);
    tx._abortOff?.();
    tx._abortOff = null;
    this.stack.pop();
    const d = this.snap.diff(tx.before, null, { forRollback: true });
    const summary = this.snap.summarize(d);
    if (!d.empty || d.selectionChanged) {
      const candidateGeos = new Set();
      for (const e of (d.autoLOD || [])) collectAutoLODGeometries(e.a, candidateGeos);
      for (const e of (d.nodes || [])) {
        if (e.a?.geometry?.isBufferGeometry) candidateGeos.add(e.a.geometry);
        if (e.a?.baseGeometry?.isBufferGeometry) candidateGeos.add(e.a.baseGeometry);
      }
      const { detached } = this.snap.apply(d, 'b');
      this.snap.disposeOrphans(detached, tx.before, candidateGeos);
      const sm = this.ctx.sceneManager;
      const keepBeforeGeos = new Set(tx.before.geos.keys());
      for (const entry of (tx.before.autoLOD?.values?.() || [])) collectAutoLODGeometries(entry, keepBeforeGeos);
      for (const entry of (tx.before.nodes?.values?.() || [])) {
        if (entry.baseGeometry?.isBufferGeometry) keepBeforeGeos.add(entry.baseGeometry);
      }
      for (const g of candidateGeos) {
        if (!keepBeforeGeos.has(g) && !sm?._isGeometryLive?.(g)) {
          try { g.dispose?.(); } catch (_) { /* ignore */ }
        }
      }
    }
    tx.status = 'rolledBack';
    tx.changes = summary;
    if (!tx.nested) {
      clearTimeout(this._idleTimer);
      this.epoch += 1;
      this.activeOwnerToken = null;
      tx._ownedLease?.release?.();
      tx._ownedLease = null;
    }
    this._record(tx);
    return { txId: tx.txId, label: tx.label, rolledBack: true, reverted: summary, deepSkipped: tx.before.deepSkipped, txMode: tx.txMode, rollbackable: tx.rollbackable };
  }

  // Only replay axes written by this group. Never snapshot unrelated scene state.
  _finishPositions(tx, commit) {
    const edits = tx.positionEdits;
    const { sceneManager: sm, engine } = this.ctx;
    const replay = (from, to) => {
      for (const { object, [from]: source, [to]: destination } of edits) {
        for (let axis = 0; axis < 3; axis++) {
          if (source[axis] !== destination[axis] && object.position.getComponent(axis) === source[axis]) {
            object.position.setComponent(axis, destination[axis]);
          }
        }
        object.updateWorldMatrix(true, true);
        sm.emit?.('objectTransformed', { object });
      }
      engine?.markShadowDirty?.();
      engine?.requestRender?.();
    };
    tx._abortOff?.();
    this.stack.pop();
    clearTimeout(this._idleTimer);
    this.epoch++;
    this.activeOwnerToken = null;
    tx._ownedLease?.release?.();
    const committed = commit && edits.length > 0;
    tx.status = committed ? 'committed' : 'rolledBack';
    tx.changes = { empty: !committed, modified: committed ? edits.length : 0 };
    this._record(tx);
    if (committed) {
      const checkUndoConflict = () => {
        for (const { object, before, after } of edits) {
          if (!object?.parent) return { conflict: true, reason: 'object_detached' };
          for (let axis = 0; axis < 3; axis += 1) {
            if (before[axis] !== after[axis] && object.position.getComponent(axis) !== after[axis]) {
              return { conflict: true, reason: `axis_${axis}_modified` };
            }
          }
        }
        return { conflict: false, reason: null };
      };
      this._origExecute({
        description: 'Agent: ' + tx.label, isAgentCommand: true, txId: tx.txId,
        bytes: 128 * edits.length,
        checkUndoConflict,
        execute: () => replay('before', 'after'),
        undo: () => replay('after', 'before'),
      });
      this.ctx.events?.emit('scene:change', { source: 'agent', txId: tx.txId, label: tx.label, changes: tx.changes });
    } else if (edits.length) {
      replay('after', 'before');
    }
    return { txId: tx.txId, committed, rolledBack: !committed, changes: tx.changes };
  }

  abortBySignal(signal, _reason = 'aborted') {
    this._discardStale();
    if (!signal) return 0;
    let rolled = 0;
    while (this.current && (!this.current.signal || this.current.signal === signal)) {
      if (this.stack.every((t) => t.signal !== signal)) break;
      this.rollback(this.current.txId);
      rolled += 1;
    }
    return rolled;
  }

  /** Diff of the current transaction (or a snapshot) without closing it. */
  preview(tx = this.current) {
    this._discardStale();
    if (tx?.status !== 'open') return null;
    if (tx.positionEdits) return { empty: !tx.positionEdits.length, modified: tx.positionEdits.length };
    return this.snap.summarize(this.snap.diff(tx.before));
  }

  async run(label, fn, { deep = false, txMode = null, readOnly = false, signal = null, ownerToken = null, guard = null, sceneEpoch = null, targetObjects = null, captureTimeline = false, captureCollections = false, captureAutoLOD = false, captureLookDev = false } = {}) {
    if (signal?.aborted || guard?.isRevoked?.()) {
      const code = signal?.reason?.code === 'E_TIMEOUT' ? 'E_TIMEOUT' : 'E_CANCELLED';
      throw new AgentError(code, signal?.reason?.message || 'Operation cancelled before transaction start.', '', 'tx.run');
    }
    const tx = this.begin(label, { deep, txMode, readOnly, signal, ownerToken, guard, sceneEpoch, targetObjects, captureTimeline, captureCollections, captureAutoLOD, captureLookDev });
    try {
      const result = await fn(tx);
      const curSceneEpoch = this.ctx.sceneManager?._sceneEpoch;
      const sceneChanged = tx.sceneEpoch !== null && tx.sceneEpoch !== undefined
        && curSceneEpoch !== undefined && tx.sceneEpoch !== curSceneEpoch;
      if (signal?.aborted || guard?.isRevoked?.() || sceneChanged || tx.status !== 'open') {
        const code = signal?.reason?.code === 'E_TIMEOUT' ? 'E_TIMEOUT' : 'E_CANCELLED';
        if (tx.status === 'open') this.rollback(tx.txId);
        throw new AgentError(code, signal?.reason?.message || 'Operation cancelled before transaction commit.', '', 'tx.run');
      }
      const info = this.commit(tx.txId);
      return { result, tx: info };
    } catch (e) {
      if (tx.status === 'open') {
        // Close any nested transactions left open by the failing code.
        while (this.current && this.current !== tx) this.rollback(this.current.txId);
        this.rollback(tx.txId);
      }
      throw e;
    }
  }

  _record(tx) {
    this.history.push({
      txId: tx.txId, label: tx.label, ts: tx.ts, status: tx.status,
      ops: tx.ops.slice(0, 200), nested: tx.nested, changes: tx.changes || null
    });
    if (this.history.length > 200) this.history.shift();
  }

  list() {
    const open = this.stack.map(t => ({ txId: t.txId, label: t.label, ts: t.ts, status: 'open', ops: t.ops.slice(0, 200), nested: t.nested }));
    return [...this.history, ...open];
  }

  undo(expectedTxId) {
    if (this.open) throw new AgentError('E_TX_CONFLICT', 'Cannot undo while a transaction is open', 'Commit or roll back the open transaction first.', 'undo');
    const sm = this.ctx.sceneManager;
    if (!sm.canUndo()) throw new AgentError('E_NOT_FOUND', 'Nothing to undo', 'Undo stack is empty.', 'undo');
    // Registry policy checks can yield. Validate the live command at the point of undo.
    const top = sm.undoStack.at(-1);
    if (expectedTxId !== undefined && (!top?.isAgentCommand || top.txId !== expectedTxId)) {
      throw new AgentError('E_HISTORY_DRIFT', 'The next undo command no longer belongs to this turn.', '', 'undo');
    }
    if (expectedTxId !== undefined && top.checkUndoConflict?.().conflict) {
      throw new AgentError('E_HISTORY_DRIFT', 'A corrected coordinate has changed since commit.', '', 'undo');
    }
    const desc = top?.description || null;
    this._origUndo();
    return { undone: desc, canUndo: sm.canUndo(), canRedo: sm.canRedo() };
  }

  redo() {
    if (this.open) throw new AgentError('E_TX_CONFLICT', 'Cannot redo while a transaction is open', 'Commit or roll back the open transaction first.', 'redo');
    const sm = this.ctx.sceneManager;
    if (!sm.canRedo()) throw new AgentError('E_NOT_FOUND', 'Nothing to redo', 'Redo stack is empty.', 'redo');
    const desc = sm.redoStack[sm.redoStack.length - 1]?.description || null;
    this._origRedo();
    return { redone: desc, canUndo: sm.canUndo(), canRedo: sm.canRedo() };
  }
}

export { THREE };

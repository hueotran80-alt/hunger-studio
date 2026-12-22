import { LOOKDEV_PRESETS } from '../../core/lookdev-contract.js';
/**
 * Track 4.8B Curated Voice Tool Catalog, 4-Tier Risk Classification & Strict Local Step References.
 * Keeps <= 22 Gemini declarations in Actions mode (6 in Readonly mode), enforces fail-closed
 * allowlist + argument-aware risk escalation (e.g. cad.boolean removeTool:true -> destructive),
 * strips any model-supplied `confirm` key, and validates `$step_N.agentId` local refs strictly.
 */
import { resolveCopilotExecutionPolicy, isToolAllowedUnderPolicy } from '../execution-policy.js';

export const STEP_AGENT_ID_REF_RE = /^\$step_([1-9]\d?)\.agentId$/;
const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;

export function argErr(message) {
  return Object.assign(new Error(message), { code: 'E_INVALID_ARG' });
}

export function parseStepAgentIdRef(value) {
  if (typeof value !== 'string') return null;
  const m = value.trim().match(STEP_AGENT_ID_REF_RE);
  return m ? Number(m[1]) : null;
}

function requireIdOrRef(value, field) {
  if (typeof value !== 'string' || !value.trim()) throw argErr(`${field} must be a non-empty string.`);
  const clean = value.trim();
  if (clean.startsWith('$') && !STEP_AGENT_ID_REF_RE.test(clean)) {
    throw argErr(`${field} only allows exact local reference "$step_<N>.agentId".`);
  }
  return clean;
}

function optionalIdOrRef(value, field) {
  return (value === undefined || value === null || value === '') ? undefined : requireIdOrRef(value, field);
}

function requireVec3(arr, field, { positive = false } = {}) {
  if (!Array.isArray(arr) || arr.length !== 3 || !arr.every((n) => typeof n === 'number' && Number.isFinite(n))) {
    throw argErr(`${field} must be a 3-number array [x,y,z].`);
  }
  if (positive && !arr.every((n) => n > 0)) throw argErr(`${field} components must be > 0.`);
  return [arr[0], arr[1], arr[2]];
}

function optionalHex(val, field) {
  if (val === undefined || val === null || val === '') return undefined;
  if (typeof val !== 'string' || !HEX_COLOR_RE.test(val.trim())) throw argErr(`${field} must be #rrggbb hex.`);
  return val.trim();
}

function optionalNum(val, field, min = -Infinity, max = Infinity) {
  if (val === undefined || val === null) return undefined;
  if (typeof val !== 'number' || !Number.isFinite(val) || val < min || val > max) {
    throw argErr(`${field} must be a finite number in [${min}, ${max}].`);
  }
  return val;
}

function pickCleanOpts(obj, keys) {
  const out = {};
  for (const k of keys) { if (obj[k] !== undefined && obj[k] !== null) out[k] = obj[k]; }
  return out;
}

const S = (d) => (d ? { type: 'STRING', description: d } : { type: 'STRING' });
const N = (d) => (d ? { type: 'NUMBER', description: d } : { type: 'NUMBER' });
const I = (d) => (d ? { type: 'INTEGER', description: d } : { type: 'INTEGER' });
const B = (d) => (d ? { type: 'BOOLEAN', description: d } : { type: 'BOOLEAN' });
const V3 = (d) => ({ type: 'ARRAY', items: { type: 'NUMBER' }, ...(d ? { description: d } : {}) });
const STR_ARR = (d) => ({ type: 'ARRAY', items: { type: 'STRING' }, ...(d ? { description: d } : {}) });
const OBJ = (d) => (d ? { type: 'OBJECT', description: d } : { type: 'OBJECT' });
const P = (properties, required) => (required ? { type: 'OBJECT', properties, required } : { type: 'OBJECT', properties });

// Tier 0: Read-only (exact 6 tools from Track 4.8A)
export const VOICE_READONLY_SPECS = Object.freeze([
  Object.freeze({
    geminiName: 'scene_info', toolId: 'scene.info', tier: 'readonly',
    description: 'Read geometry, bounds, materials, bones, and morph targets for one scene object by its valid agentId (read-only).',
    parameters: P({ agentId: S('Stable agentId from scene context or scene_find.') }, ['agentId']),
    allowedKeys: ['agentId'],
    mapArgs: (a) => [requireIdOrRef(a.agentId, 'agentId')],
  }),
  Object.freeze({
    geminiName: 'scene_find', toolId: 'scene.find', tier: 'readonly',
    description: 'Find live scene objects by case-insensitive name substring, agentId, exact Three.js type, tag, or material name (read-only).',
    parameters: P({
      name: S('Case-insensitive name substring.'), agentId: S('Exact object agentId.'),
      type: S('Exact Three.js type (e.g. Mesh, Group).'), tag: S('Single user tag.'), materialName: S('Exact material name.'),
    }),
    allowedKeys: ['name', 'agentId', 'type', 'tag', 'materialName'],
    mapArgs: (a) => {
      const q = {};
      for (const k of ['name', 'agentId', 'type', 'tag', 'materialName']) {
        if (a[k] !== undefined && a[k] !== null && a[k] !== '') {
          if (typeof a[k] !== 'string') throw argErr(`${k} must be a string.`);
          q[k] = a[k].trim();
        }
      }
      return [q];
    },
  }),
  Object.freeze({
    geminiName: 'diag_intel', toolId: 'diag.intel', tier: 'readonly',
    description: 'Analyze overall scene budget, transforms, spatial alerts, and framing summary (read-only). Report approx/incomplete/insufficient_data honestly.',
    parameters: P({
      tier: S('Budget tier (mobile, product, architecture).'), cameraId: S('Optional scene camera agentId.'),
      onlyVisible: B('Only inspect visible nodes.'), topAnomalies: I('Maximum anomalies returned (1..50).'),
    }),
    allowedKeys: ['tier', 'onlyVisible', 'groundY', 'cameraId', 'topAnomalies', 'maxNodes', 'maxDepth'],
    mapArgs: (a) => [pickCleanOpts(a, ['tier', 'onlyVisible', 'groundY', 'cameraId', 'topAnomalies', 'maxNodes', 'maxDepth'])],
  }),
  Object.freeze({
    geminiName: 'diag_spatial', toolId: 'diag.spatial', tier: 'readonly',
    description: 'Check floating/sunk support, overlaps, interpenetration, coplanar z-fighting, neighbors, and symmetry (read-only).',
    parameters: P({
      targetId: S('Optional target object agentId.'), onlyVisible: B('Only inspect visible objects.'),
      groundY: N('Reference ground height (default 0).'), maxPairs: I('Maximum pair relations (1..50).'),
      includeNeighbors: B('Include nearest neighbors.'), includeSymmetry: B('Include symmetry pairs.'),
    }),
    allowedKeys: ['targetId', 'onlyVisible', 'groundY', 'contactTolerance', 'coplanarTolerance', 'penetrationTolerance', 'maxPairs', 'includeNeighbors', 'includeSymmetry', 'maxNodes', 'maxDepth'],
    mapArgs: (a) => {
      const opts = pickCleanOpts(a, ['targetId', 'onlyVisible', 'groundY', 'contactTolerance', 'coplanarTolerance', 'penetrationTolerance', 'maxPairs', 'includeNeighbors', 'includeSymmetry', 'maxNodes', 'maxDepth']);
      if (opts.maxPairs !== undefined) opts.maxPairs = Math.min(50, Math.max(1, Math.round(Number(opts.maxPairs) || 20)));
      return [opts];
    },
  }),
  Object.freeze({
    geminiName: 'diag_framing', toolId: 'diag.framing', tier: 'readonly',
    description: 'Check whether scene objects are framed, clipped, or occluded from a camera (read-only).',
    parameters: P({
      cameraId: S('Optional scene camera agentId; omit for active viewport camera.'),
      targetIds: STR_ARR('Optional mesh agentIds to inspect.'),
      onlyVisible: B('Only inspect visible objects.'), maxObjects: I('Maximum target objects (1..100).'),
    }),
    allowedKeys: ['cameraId', 'targetIds', 'onlyVisible', 'maxObjects', 'maxDepth'],
    mapArgs: (a) => {
      const cameraId = typeof a.cameraId === 'string' && a.cameraId.trim() ? a.cameraId.trim() : null;
      const opts = pickCleanOpts(a, ['targetIds', 'onlyVisible', 'maxObjects', 'maxDepth']);
      if (opts.targetIds !== undefined) {
        if (!Array.isArray(opts.targetIds) || !opts.targetIds.every((id) => typeof id === 'string' && id.trim())) {
          throw argErr('targetIds must be an array of non-empty strings.');
        }
        opts.targetIds = opts.targetIds.map((id) => id.trim());
      }
      return [cameraId, opts];
    },
  }),
  Object.freeze({
    geminiName: 'docs_search', toolId: 'docs.search', tier: 'readonly',
    description: 'Search Studio tool documentation by keyword (read-only).',
    parameters: P({ query: S('Keyword to search.') }, ['query']),
    allowedKeys: ['query'],
    mapArgs: (a) => {
      if (typeof a.query !== 'string' || !a.query.trim()) throw argErr('query must be a non-empty string.');
      return [a.query.trim()];
    },
  }),
]);

// Tier 1: Navigation & Selection (immediate in Actions mode; zero scene data mutation, zero fake committedTxId)
export const VOICE_NAV_SPECS = Object.freeze([
  Object.freeze({
    geminiName: 'scene_select', toolId: 'scene.select', tier: 'navigation',
    description: 'Select scene objects by agentId array ([] clears selection). Runs immediately in Actions mode without mutating scene geometry.',
    parameters: P({ ids: STR_ARR('Array of valid scene agentIds.') }, ['ids']),
    allowedKeys: ['ids'],
    mapArgs: (a) => {
      if (!Array.isArray(a.ids) || !a.ids.every((id) => typeof id === 'string' && id.trim())) throw argErr('ids must be an array of non-empty strings.');
      return [a.ids.map((id) => id.trim())];
    },
  }),
  Object.freeze({
    geminiName: 'scene_focus', toolId: 'scene.focus', tier: 'navigation',
    description: 'Focus viewport orbit camera on a scene object by agentId without modifying scene data.',
    parameters: P({ agentId: S('Target object agentId.') }, ['agentId']),
    allowedKeys: ['agentId'],
    mapArgs: (a) => [requireIdOrRef(a.agentId, 'agentId')],
  }),
]);

// Tier 2: Scene Mutations (ALWAYS staged in plan & previewed; NEVER executed without human confirmation)
export const VOICE_MUTATION_SPECS = Object.freeze([
  Object.freeze({
    geminiName: 'object_create', toolId: 'object.create', tier: 'mutation', createsObject: true,
    description: 'Propose creating a 3D primitive (cube, sphere, cylinder, cone, plane, torus, group). Stages in plan for preview & user confirmation; never executes immediately.',
    parameters: P({
      type: S('cube, sphere, cylinder, cone, plane, torus, or group.'), name: S('Object name (1-200 chars).'),
      position: V3('Position [x,y,z].'), rotation: V3('Euler radians [rx,ry,rz].'), scale: V3('Positive scale [sx,sy,sz].'),
      dimensions: OBJ('Optional dimensions (size, width, height, depth, radius, radiusTop, radiusBottom, tube, segments).'),
      color: S('RGB hex color (#rrggbb).'), roughness: N('Initial roughness 0..1.'), metalness: N('Initial metalness 0..1.'),
      visible: B(), parentId: S('Optional parent agentId or $step_N.agentId.'), select: B(),
    }),
    allowedKeys: ['type', 'name', 'position', 'rotation', 'scale', 'dimensions', 'color', 'roughness', 'metalness', 'visible', 'parentId', 'select'],
    mapArgs: (a) => {
      const spec = {};
      if (a.type !== undefined) {
        const t = String(a.type).trim().toLowerCase();
        if (!['cube', 'sphere', 'cylinder', 'cone', 'plane', 'torus', 'group'].includes(t)) throw argErr(`Unsupported primitive type "${t}".`);
        spec.type = t;
      }
      if (a.name !== undefined) {
        if (typeof a.name !== 'string' || !a.name.trim() || a.name.length > 200) throw argErr('name must be 1..200 chars.');
        spec.name = a.name.trim();
      }
      if (a.position !== undefined) spec.position = requireVec3(a.position, 'position');
      if (a.rotation !== undefined) spec.rotation = requireVec3(a.rotation, 'rotation');
      if (a.scale !== undefined) spec.scale = requireVec3(a.scale, 'scale', { positive: true });
      if (a.dimensions !== undefined) {
        if (typeof a.dimensions !== 'object' || a.dimensions === null || Array.isArray(a.dimensions)) throw argErr('dimensions must be an object.');
        spec.dimensions = pickCleanOpts(a.dimensions, ['size', 'width', 'height', 'depth', 'radius', 'radiusTop', 'radiusBottom', 'tube', 'segments', 'radialSegments', 'tubularSegments']);
      }
      const hex = optionalHex(a.color, 'color'); if (hex) spec.color = hex;
      const r = optionalNum(a.roughness, 'roughness', 0, 1); if (r !== undefined) spec.roughness = r;
      const m = optionalNum(a.metalness, 'metalness', 0, 1); if (m !== undefined) spec.metalness = m;
      if (typeof a.visible === 'boolean') spec.visible = a.visible;
      const pid = optionalIdOrRef(a.parentId, 'parentId'); if (pid) spec.parentId = pid;
      if (typeof a.select === 'boolean') spec.select = a.select;
      return [spec];
    },
  }),
  Object.freeze({
    geminiName: 'object_transform', toolId: 'object.transform', tier: 'mutation',
    description: 'Propose moving, rotating, scaling, or toggling visibility of an object (supports $step_N.agentId). Stages in plan for user confirmation.',
    parameters: P({
      agentId: S('Target agentId or $step_N.agentId.'), position: V3('Position [x,y,z] (or delta if relative=true).'),
      rotation: V3('Euler radians [rx,ry,rz].'), scale: V3('Positive scale [sx,sy,sz].'),
      visible: B(), relative: B('Apply position/rotation as delta and scale as multiplier.'),
    }, ['agentId']),
    allowedKeys: ['agentId', 'position', 'rotation', 'scale', 'visible', 'relative'],
    mapArgs: (a) => {
      const id = requireIdOrRef(a.agentId, 'agentId');
      const patch = {};
      if (a.position !== undefined) patch.position = requireVec3(a.position, 'position');
      if (a.rotation !== undefined) patch.rotation = requireVec3(a.rotation, 'rotation');
      if (a.scale !== undefined) patch.scale = requireVec3(a.scale, 'scale', { positive: true });
      if (typeof a.visible === 'boolean') patch.visible = a.visible;
      if (typeof a.relative === 'boolean') patch.relative = a.relative;
      if (Object.keys(patch).length === 0) throw argErr('object_transform requires at least one transform field.');
      return [id, patch];
    },
  }),
  Object.freeze({
    geminiName: 'cad_primitive', toolId: 'cad.primitive', tier: 'mutation', createsObject: true,
    description: 'Propose creating an exact OCCT B-Rep CAD primitive (box, cylinder, sphere, cone, torus). Stages in plan for user confirmation.',
    parameters: P({
      primitive: S('box, cylinder, sphere, cone, or torus.'), name: S(),
      width: N(), height: N(), depth: N(), radius: N(), filletRadius: N(), position: V3(),
    }),
    allowedKeys: ['primitive', 'kind', 'width', 'height', 'depth', 'radius', 'radiusBottom', 'radiusTop', 'majorRadius', 'minorRadius', 'filletRadius', 'name', 'position'],
    mapArgs: (a) => {
      if (!['box','cylinder','sphere','cone','torus'].includes(a.primitive ?? a.kind ?? 'box')) throw argErr('Unknown CAD primitive.');
      const opts = pickCleanOpts(a, ['primitive', 'kind', 'width', 'height', 'depth', 'radius', 'radiusBottom', 'radiusTop', 'majorRadius', 'minorRadius', 'filletRadius', 'name']);
      if (a.position !== undefined) opts.position = requireVec3(a.position, 'position');
      return [opts];
    },
  }),
  Object.freeze({
    geminiName: 'cad_boolean', toolId: 'cad.boolean', tier: 'mutation',
    description: 'Propose an exact B-Rep boolean (cut, fuse, common) between two CAD meshes. Note: removeTool=true deletes the tool mesh and requires separate destructive confirmation.',
    parameters: P({
      targetId: S('Target B-Rep agentId or $step_N.agentId.'), toolId: S('Tool B-Rep agentId or $step_N.agentId.'),
      op: S('cut, fuse, or common.'), replaceTarget: B(), removeTool: B(), name: S(),
    }, ['targetId', 'toolId']),
    allowedKeys: ['targetId', 'toolId', 'op', 'replaceTarget', 'removeTool', 'name', 'color', 'position'],
    mapArgs: (a) => {
      const opts = { targetId: requireIdOrRef(a.targetId, 'targetId'), toolId: requireIdOrRef(a.toolId, 'toolId'), op: String(a.op || 'cut').toLowerCase() };
      if (!['cut', 'fuse', 'common', 'union', 'intersect'].includes(opts.op)) throw argErr(`Unsupported boolean op "${opts.op}".`);
      if (typeof a.replaceTarget === 'boolean') opts.replaceTarget = a.replaceTarget;
      if (typeof a.removeTool === 'boolean') opts.removeTool = a.removeTool;
      if (typeof a.name === 'string' && a.name.trim()) opts.name = a.name.trim();
      const hex = optionalHex(a.color, 'color'); if (hex) opts.color = hex;
      if (a.position !== undefined) opts.position = requireVec3(a.position, 'position');
      return [opts];
    },
  }),
  Object.freeze({
    geminiName: 'modifier_add', toolId: 'modifier.add', tier: 'mutation',
    description: 'Propose adding a non-destructive mesh modifier (bevel, subdivide, solidify, mirror, array, smooth, decimate). Stages in plan for user confirmation.',
    parameters: P({ agentId: S('Target mesh agentId or $step_N.agentId.'), type: S('Modifier type.'), params: OBJ('Modifier parameters.') }, ['agentId', 'type']),
    allowedKeys: ['agentId', 'type', 'params'],
    mapArgs: (a) => {
      const id = requireIdOrRef(a.agentId, 'agentId');
      if (typeof a.type !== 'string' || !a.type.trim()) throw argErr('modifier type must be a non-empty string.');
      return [id, a.type.trim(), a.params && typeof a.params === 'object' && !Array.isArray(a.params) ? a.params : {}];
    },
  }),
  Object.freeze({
    geminiName: 'modifier_remove', toolId: 'modifier.remove', tier: 'mutation',
    description: 'Propose removing a modifier from a mesh stack by index or modifier id. Stages in plan for user confirmation.',
    parameters: P({ agentId: S('Target mesh agentId.'), indexOrId: S('Modifier id or numeric index.') }, ['agentId', 'indexOrId']),
    allowedKeys: ['agentId', 'indexOrId'],
    mapArgs: (a) => {
      const id = requireIdOrRef(a.agentId, 'agentId');
      const idx = typeof a.indexOrId === 'number' && Number.isInteger(a.indexOrId)
        ? a.indexOrId
        : (/^\d+$/.test(String(a.indexOrId || '').trim()) ? Number(a.indexOrId) : String(a.indexOrId || '').trim());
      if (idx === '' || idx === null || idx === undefined) throw argErr('indexOrId is required.');
      return [id, idx];
    },
  }),
  Object.freeze({
    geminiName: 'scene_rename', toolId: 'scene.rename', tier: 'mutation',
    description: 'Propose renaming a scene object while preserving its agentId. Stages in plan for user confirmation.',
    parameters: P({ agentId: S('Target object agentId or $step_N.agentId.'), name: S('New non-empty name (1-200 chars).') }, ['agentId', 'name']),
    allowedKeys: ['agentId', 'name'],
    mapArgs: (a) => {
      const id = requireIdOrRef(a.agentId, 'agentId');
      if (typeof a.name !== 'string' || !a.name.trim() || a.name.trim().length > 200) throw argErr('name must be 1..200 chars.');
      return [id, a.name.trim()];
    },
  }),
  Object.freeze({
    geminiName: 'material_set', toolId: 'material.set', tier: 'mutation',
    description: 'Propose updating PBR material properties (baseColor #rrggbb, roughness, metalness, emissive, opacity, transmission, ior) on a mesh. Stages in plan for user confirmation.',
    parameters: P({
      agentId: S('Target mesh agentId or $step_N.agentId.'), baseColor: S('RGB hex color (#rrggbb).'),
      roughness: N(), metalness: N(), emissive: S(), emissiveIntensity: N(),
      opacity: N(), transmission: N(), ior: N(), clearcoat: N(), clearcoatRoughness: N(),
    }, ['agentId']),
    allowedKeys: ['agentId', 'baseColor', 'emissive', 'metalness', 'roughness', 'emissiveIntensity', 'specularIntensity', 'clearcoat', 'clearcoatRoughness', 'transmission', 'thickness', 'thinWalled', 'ior', 'sheen', 'sheenRoughness', 'sheenColor', 'opacity'],
    mapArgs: (a) => {
      const id = requireIdOrRef(a.agentId, 'agentId');
      const patch = {};
      for (const k of ['baseColor', 'emissive', 'sheenColor']) { const h = optionalHex(a[k], k); if (h) patch[k] = h; }
      for (const [k, lo, hi] of [['metalness', 0, 1], ['roughness', 0, 1], ['emissiveIntensity', 0, 100], ['specularIntensity', 0, 1], ['clearcoat', 0, 1], ['clearcoatRoughness', 0, 1], ['transmission', 0, 1], ['thickness', 0, 10], ['ior', 1, 2.5], ['sheen', 0, 1], ['sheenRoughness', 0, 1], ['opacity', 0, 1]]) {
        const v = optionalNum(a[k], k, lo, hi); if (v !== undefined) patch[k] = v;
      }
      if (typeof a.thinWalled === 'boolean') patch.thinWalled = a.thinWalled;
      if (Object.keys(patch).length === 0) throw argErr('material_set requires at least one PBR property.');
      return [id, patch];
    },
  }),
  Object.freeze({
    geminiName: 'material_apply_spec', toolId: 'material.applySpec', tier: 'mutation',
    description: 'Propose applying a calibrated PBR specification to a mesh. Stages in plan for user confirmation.',
    parameters: P({ agentId: S('Target mesh agentId or $step_N.agentId.'), spec: OBJ('Calibrated PBR spec object.'), materialName: S() }, ['agentId', 'spec']),
    allowedKeys: ['agentId', 'spec', 'materialName', 'albedoPolicy', 'slotIndex'],
    mapArgs: (a) => {
      const id = requireIdOrRef(a.agentId, 'agentId');
      if (!a.spec || typeof a.spec !== 'object' || Array.isArray(a.spec)) throw argErr('spec must be an object.');
      const opts = pickCleanOpts(a, ['materialName', 'albedoPolicy', 'slotIndex']);
      return Object.keys(opts).length ? [id, a.spec, opts] : [id, a.spec];
    },
  }),
  Object.freeze({
    geminiName: 'lookdev_apply', toolId: 'lookdev.apply', tier: 'mutation',
    description: 'Propose applying a Studio LookDev preset/contract (lighting & tone mapping). Stages in plan for user confirmation.',
    parameters: P({ contract: S('LookDev preset: ' + Object.keys(LOOKDEV_PRESETS).join(', ')), replace: B(), selectCamera: B() }, ['contract']),
    allowedKeys: ['contract', 'replace', 'selectCamera', 'audit', 'label'],
    mapArgs: (a) => {
      if (typeof a.contract !== 'string' || !a.contract.trim()) throw argErr('contract preset name must be a non-empty string.');
      if (!Object.hasOwn(LOOKDEV_PRESETS, a.contract.trim())) throw argErr('Unknown LookDev preset.');
      const opts = pickCleanOpts(a, ['replace', 'selectCamera', 'audit', 'label']);
      return Object.keys(opts).length ? [a.contract.trim(), opts] : [a.contract.trim()];
    },
  }),
  Object.freeze({
    geminiName: 'camera_frame', toolId: 'camera.frame', tier: 'mutation',
    description: 'Propose moving a real scene camera object to frame a target object or selection. Stages in plan for user confirmation because it mutates scene camera transform.',
    parameters: P({ agentId: S('Scene camera agentId.'), targetId: S('Optional target object agentId or $step_N.agentId.'), fillRatio: N(), padding: N() }, ['agentId']),
    allowedKeys: ['agentId', 'targetId', 'fillRatio', 'padding'],
    mapArgs: (a) => {
      const camId = requireIdOrRef(a.agentId, 'agentId');
      const targetId = optionalIdOrRef(a.targetId, 'targetId') ?? null;
      const opts = pickCleanOpts(a, ['fillRatio', 'padding']);
      return Object.keys(opts).length ? [camId, targetId, opts] : [camId, targetId];
    },
  }),
]);

// Tier 3: History (Undo ONLY — voice_redo explicitly excluded in 4.8B)
export const VOICE_HISTORY_SPECS = Object.freeze([
  Object.freeze({
    geminiName: 'voice_undo_last', toolId: 'voice.undoLast', tier: 'history',
    description: 'Propose undoing the latest committed Voice action turn with verified transaction ownership. Stages in plan for user confirmation before mutating scene.',
    parameters: P({}),
    allowedKeys: [],
    mapArgs: () => [],
  }),
]);

// Tier 4: Destructive (NEVER inherits plan confirmation — requires separate destructive confirmation; scene_clear is UI-only)
export const VOICE_DESTRUCTIVE_SPECS = Object.freeze([
  Object.freeze({
    geminiName: 'scene_delete', toolId: 'scene.delete', tier: 'destructive',
    description: 'Propose deleting one scene object and its descendants. Requires separate explicit destructive confirmation matching the target object name (or UI click).',
    parameters: P({ agentId: S('Exact target object agentId.') }, ['agentId']),
    allowedKeys: ['agentId'],
    mapArgs: (a) => [requireIdOrRef(a.agentId, 'agentId')],
  }),
  Object.freeze({
    geminiName: 'scene_clear', toolId: 'scene.clear', tier: 'destructive',
    description: 'Propose clearing all user scene objects. Requires separate explicit UI button confirmation (spoken confirmation is never sufficient).',
    parameters: P({}),
    allowedKeys: [],
    mapArgs: () => [],
  }),
]);

export const VOICE_TOOL_SPECS = VOICE_READONLY_SPECS; // Track 4.8A backwards-compatible export
export const ALL_VOICE_SPECS = Object.freeze([
  ...VOICE_READONLY_SPECS, ...VOICE_NAV_SPECS, ...VOICE_MUTATION_SPECS, ...VOICE_HISTORY_SPECS, ...VOICE_DESTRUCTIVE_SPECS,
]);

const SPEC_BY_GEMINI = new Map(ALL_VOICE_SPECS.map((s) => [s.geminiName, s]));
const SPEC_BY_TOOL = new Map(ALL_VOICE_SPECS.map((s) => [s.toolId, s]));

export function lookupVoiceToolSpec(nameOrId) {
  const clean = String(nameOrId || '').trim();
  return SPEC_BY_GEMINI.get(clean) || SPEC_BY_TOOL.get(clean) || null;
}

/**
 * Classifies effective execution risk from BOTH tool spec AND parsed arguments
 * (never by tool name alone). Escalates operand-deleting options (cad.boolean removeTool=true)
 * to separate destructive confirmation.
 */
export function classifyVoiceActionRisk(spec, mappedArgs = []) {
  if (!spec) return { tier: 'forbidden', requiresApproval: false, requiresSeparateDestructive: false, requiresUiOnly: false };
  if (spec.tier === 'readonly' || spec.tier === 'navigation') {
    return { tier: spec.tier, requiresApproval: false, requiresSeparateDestructive: false, requiresUiOnly: false, createsObject: false };
  }
  if (spec.tier === 'history') {
    return { tier: 'history', requiresApproval: true, requiresSeparateDestructive: false, requiresUiOnly: false, createsObject: false };
  }
  if (spec.toolId === 'scene.clear') {
    return { tier: 'destructive', requiresApproval: true, requiresSeparateDestructive: true, requiresUiOnly: true, createsObject: false, destructiveReason: 'Clears all user objects in the scene' };
  }
  if (spec.toolId === 'scene.delete') {
    return { tier: 'destructive', requiresApproval: true, requiresSeparateDestructive: true, requiresUiOnly: false, createsObject: false, destructiveReason: 'Deletes target object and its children', destructiveTargetId: mappedArgs[0] || null };
  }
  if (spec.toolId === 'cad.boolean' && mappedArgs[0]?.removeTool === true) {
    return {
      tier: 'destructive', requiresApproval: true, requiresSeparateDestructive: true, requiresUiOnly: false,
      createsObject: mappedArgs[0]?.replaceTarget === false,
      destructiveReason: 'Removes boolean tool operand mesh from scene',
      destructiveTargetId: mappedArgs[0]?.toolId || null,
    };
  }
  return {
    tier: 'mutation', requiresApproval: true, requiresSeparateDestructive: false, requiresUiOnly: false,
    createsObject: Boolean(spec.createsObject || (spec.toolId === 'cad.boolean' && mappedArgs[0]?.replaceTarget === false)),
  };
}

export function getGeminiVoiceDeclarations({
  commandRegistry = null, defs = null, mode = 'readonly', execPolicy = null, explicitBlocking = false,
} = {}) {
  const effectivePolicy = mode === 'actions' && execPolicy && !execPolicy.readOnly
    ? execPolicy
    : resolveCopilotExecutionPolicy(null, { readOnly: true, autoRunCode: false });
  const specs = effectivePolicy.readOnly ? VOICE_READONLY_SPECS : ALL_VOICE_SPECS;
  const out = [];
  for (const spec of specs) {
    if (spec.toolId !== 'voice.undoLast') {
      if (commandRegistry && typeof commandRegistry.getTool === 'function') {
        const regTool = commandRegistry.getTool(spec.toolId);
        if (!regTool || regTool.public !== true) continue;
        if (effectivePolicy.readOnly && (regTool.readOnly !== true || regTool.destructive === true)) continue;
      }
      const def = defs instanceof Map ? defs.get(spec.toolId) : null;
      if (!isToolAllowedUnderPolicy(spec.toolId, effectivePolicy, def).allowed) continue;
    } else if (effectivePolicy.readOnly) {
      continue;
    }
    const decl = { name: spec.geminiName, description: spec.description, parameters: spec.parameters };
    if (explicitBlocking && !effectivePolicy.readOnly) decl.behavior = 'BLOCKING';
    out.push(decl);
  }
  return out;
}

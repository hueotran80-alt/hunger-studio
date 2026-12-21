/**
 * @file mcp-diag-dispatch.js
 * @description Decoupled Edge MCP argument validator & command builder for Track 4.5D-1 & 4.7
 * (`studio_diag_control`). Mirrors `mcp_diag_tools.py` 1-to-1.
 */

const VALID_BUDGET_TIERS = Object.freeze(['mobile', 'product', 'architecture']);

function isPlainObject(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function requireNonEmptyStr(val, label) {
  if (typeof val !== 'string' || !val.trim()) throw new Error(`${label} must be a non-empty string.`);
  return val.trim();
}

function requireFiniteNum(val, label, lo, hi) {
  if (typeof val !== 'number' || !Number.isFinite(val)) throw new Error(`${label} must be a finite number.`);
  if (lo !== undefined && val < lo) throw new Error(`${label} must be >= ${lo}.`);
  if (hi !== undefined && val > hi) throw new Error(`${label} must be <= ${hi}.`);
  return val;
}

function requireStrictInt(val, label, lo, hi) {
  if (typeof val !== 'number' || !Number.isInteger(val)) throw new Error(`${label} must be an integer.`);
  if (lo !== undefined && val < lo) throw new Error(`${label} must be >= ${lo}.`);
  if (hi !== undefined && val > hi) throw new Error(`${label} must be <= ${hi}.`);
  return val;
}

function requireStrictBool(val, label) {
  if (typeof val !== 'boolean') throw new Error(`${label} must be a boolean.`);
  return val;
}

function validateViewport(vp) {
  if (!isPlainObject(vp)) throw new Error('options.viewport must be an object with width and height.');
  for (const k of Object.keys(vp)) {
    if (k !== 'width' && k !== 'height') throw new Error(`Invalid viewport option: ${k}`);
  }
  requireStrictInt(vp.width, 'options.viewport.width', 1, 16384);
  requireStrictInt(vp.height, 'options.viewport.height', 1, 16384);
}

function validateTargetIds(val) {
  if (!Array.isArray(val)) throw new Error('options.targetIds must be an array of non-empty strings.');
  for (const item of val) requireNonEmptyStr(item, 'options.targetIds[]');
}

const REPAIR_FLAGS = ['weld', 'removeDegenerate', 'preserveUvSeams', 'removeSmallIslands', 'fillSmallHoles', 'fixNormals', 'forceJs'];
const COLLECTION_FLAGS = ['visible', 'renderable', 'holdout'];
const INTEL_COMMON = ['onlyVisible', 'maxNodes', 'maxDepth', 'maxBroadphaseComparisons', 'maxTriangleEvaluations', 'maxInstanceEvaluations'];
const OPTION_KEYS = {
  diag_budget: ['tier', 'onlyVisible'],
  diag_scene: ['tier', 'onlyVisible', 'topN'],
  diag_intel: [...INTEL_COMMON, 'tier', 'groundY', 'contactTolerance', 'coplanarTolerance', 'cameraId', 'viewport', 'topAnomalies'],
  diag_spatial: [...INTEL_COMMON, 'targetId', 'groundY', 'contactTolerance', 'coplanarTolerance', 'penetrationTolerance', 'minCoplanarArea', 'maxPairs', 'includeNeighbors', 'includeSymmetry'],
  diag_framing: ['targetIds', 'onlyVisible', 'viewport', 'maxObjects', 'maxDepth', 'maxTriangleEvaluations'],
  diag_repair_mesh: [...REPAIR_FLAGS, 'minIslandVerts', 'keepTopN', 'maxHoleEdges', 'weldTolerance', 'degenerateAreaEps'],
  lod_enable: ['ratios', 'distances'],
  lod_set_detail: ['lockBorders'],
  collection_create: [...COLLECTION_FLAGS, 'color'],
  collection_set_flags: [...COLLECTION_FLAGS, 'color', 'excluded', 'viewLayerId'],
};
const BOOL_KEYS = new Set([...REPAIR_FLAGS, ...COLLECTION_FLAGS, 'lockBorders', 'excluded', 'onlyVisible', 'includeNeighbors', 'includeSymmetry']);
const INT_BOUNDS = {
  topN: [1, 50],
  topAnomalies: [1, 100],
  maxNodes: [1, 10000],
  maxDepth: [1, 10000],
  maxBroadphaseComparisons: [1, 500000],
  maxTriangleEvaluations: [1, 2000000],
  maxInstanceEvaluations: [1, 250000],
  maxPairs: [1, 200],
  maxObjects: [1, 500],
  minIslandVerts: [3, 100000],
  keepTopN: [1, 1000],
  maxHoleEdges: [3, 32],
};
const NUM_BOUNDS = {
  groundY: [-1e6, 1e6],
  contactTolerance: [0.0005, 5.0],
  coplanarTolerance: [0.0002, 0.2],
  penetrationTolerance: [0.0005, 1.0],
  minCoplanarArea: [0.001, 1000.0],
  weldTolerance: [1e-7, 1.0],
  degenerateAreaEps: [0.0, 1.0],
};

function validateOptions(act, opts) {
  const allowed = Object.hasOwn(OPTION_KEYS, act) ? OPTION_KEYS[act] : [];
  for (const [k, v] of Object.entries(opts)) {
    if (!allowed.includes(k) || (v === null && !['color', 'cameraId', 'targetId'].includes(k))) {
      throw new Error(`Invalid option: ${k}`);
    }
    if (v === null) continue;
    if (BOOL_KEYS.has(k)) requireStrictBool(v, k);
    else if (k === 'tier') {
      if (!VALID_BUDGET_TIERS.includes(v)) throw new Error(`Unsupported tier '${v}'.`);
    } else if (Object.hasOwn(INT_BOUNDS, k)) {
      const [lo, hi] = INT_BOUNDS[k];
      requireStrictInt(v, `options.${k}`, lo, hi);
    } else if (Object.hasOwn(NUM_BOUNDS, k)) {
      const [lo, hi] = NUM_BOUNDS[k];
      requireFiniteNum(v, `options.${k}`, lo, hi);
    } else if (k === 'viewport') {
      validateViewport(v);
    } else if (k === 'targetIds') {
      validateTargetIds(v);
    } else if (k === 'color' && typeof v !== 'string') {
      throw new Error('Invalid color.');
    } else if (k === 'viewLayerId' || k === 'cameraId' || k === 'targetId') {
      requireNonEmptyStr(v, k);
    } else if (k === 'ratios' || k === 'distances') {
      if (!Array.isArray(v) || v.length !== 3) throw new Error(`Expected three values for ${k}`);
      for (const x of v) requireFiniteNum(x, k, 0);
      if (k === 'ratios' ? !(1 >= v[0] && v[0] >= v[1] && v[1] >= v[2] && v[2] > 0) : !(v[0] <= v[1] && v[1] <= v[2])) {
        throw new Error(`Invalid LOD ${k}`);
      }
    }
  }
}

export function buildDiagMcpCommand(toolName, args, { requireAgentIdArg }) {
  if (toolName !== 'studio_diag_control') {
    throw new Error(`Unknown diagnostics MCP tool '${toolName}'.`);
  }
  const act = String(args.action || 'diag_budget').trim().toLowerCase();
  if (args.options !== undefined && args.options !== null && !isPlainObject(args.options)) {
    throw new Error('options must be a JSON object.');
  }
  const opts = args.options ? { ...args.options } : {};
  validateOptions(act, opts);

  if (args.agent_id !== undefined && typeof args.agent_id !== 'string') throw new Error('agent_id must be a string.');
  if (args.camera_id !== undefined && typeof args.camera_id !== 'string') {
    throw new Error('camera_id must be a string.');
  }
  const rawCam = typeof args.camera_id === 'string' ? args.camera_id.trim() : '';
  const optCam = typeof opts.cameraId === 'string' ? opts.cameraId.trim() : '';
  if (rawCam && optCam && rawCam !== optCam) {
    throw new Error('Conflicting camera_id and options.cameraId.');
  }
  const resolvedCam = rawCam || optCam;

  if (act === 'diag_budget') return { action: 'agent', method: 'diag.budget', args: [opts] };
  if (act === 'diag_scene') return { action: 'agent', method: 'diag.scene', args: [opts] };
  if (act === 'diag_intel') {
    if (resolvedCam) opts.cameraId = requireAgentIdArg(resolvedCam, 'camera_id');
    return { action: 'agent', method: 'diag.intel', args: [opts] };
  }
  if (act === 'diag_spatial') {
    const rawAid = typeof args.agent_id === 'string' ? args.agent_id.trim() : '';
    const optTid = typeof opts.targetId === 'string' ? opts.targetId.trim() : '';
    if (rawAid && optTid && rawAid !== optTid) throw new Error('Conflicting agent_id and options.targetId.');
    if (rawAid || optTid) opts.targetId = requireAgentIdArg(rawAid || optTid, 'agent_id');
    return { action: 'agent', method: 'diag.spatial', args: [opts] };
  }
  if (act === 'diag_framing') {
    const camArg = resolvedCam ? requireAgentIdArg(resolvedCam, 'camera_id') : null;
    return { action: 'agent', method: 'diag.framing', args: [camArg, opts] };
  }
  if (act === 'diag_mesh') return { action: 'agent', method: 'diag.mesh', args: [requireAgentIdArg(args.agent_id, 'agent_id')] };
  if (act === 'diag_repair_mesh') return { action: 'agent', method: 'diag.repairMesh', args: [requireAgentIdArg(args.agent_id, 'agent_id'), opts] };
  if (act === 'lod_status') {
    const rawId = typeof args.agent_id === 'string' ? args.agent_id.trim() : '';
    return { action: 'agent', method: 'lod.status', args: rawId ? [requireAgentIdArg(rawId, 'agent_id')] : [] };
  }
  if (act === 'lod_enable') return { action: 'agent', method: 'lod.enableAutoLOD', args: [requireAgentIdArg(args.agent_id, 'agent_id'), opts] };
  if (act === 'lod_set_detail') {
    const aid = requireAgentIdArg(args.agent_id, 'agent_id');
    const factor = requireFiniteNum(args.factor, 'factor', 0.05, 1.0);
    return { action: 'agent', method: 'lod.setDetail', args: [aid, factor, opts] };
  }
  if (act === 'lod_disable') return { action: 'agent', method: 'lod.disableAutoLOD', args: [requireAgentIdArg(args.agent_id, 'agent_id')] };
  if (act === 'collection_tree') return { action: 'agent', method: 'collection.tree', args: [] };
  if (act === 'collection_create') {
    const name = requireNonEmptyStr(args.name, 'name');
    const parentId = typeof args.collection_id === 'string' && args.collection_id.trim() ? args.collection_id.trim() : '';
    return { action: 'agent', method: 'collection.create', args: [name, parentId, opts] };
  }
  if (act === 'collection_rename') return { action: 'agent', method: 'collection.rename', args: [requireNonEmptyStr(args.collection_id, 'collection_id'), requireNonEmptyStr(args.name, 'name')] };
  if (act === 'collection_remove') return { action: 'agent', method: 'collection.remove', args: [requireNonEmptyStr(args.collection_id, 'collection_id')] };
  if (act === 'collection_move_object') return { action: 'agent', method: 'collection.moveObject', args: [requireAgentIdArg(args.agent_id, 'agent_id'), requireNonEmptyStr(args.collection_id, 'collection_id')] };
  if (act === 'collection_set_flags') return { action: 'agent', method: 'collection.setFlags', args: [requireNonEmptyStr(args.collection_id, 'collection_id'), opts] };
  if (act === 'collection_create_view_layer') return { action: 'agent', method: 'collection.createViewLayer', args: [requireNonEmptyStr(args.name, 'name')] };
  if (act === 'collection_set_active_view_layer') return { action: 'agent', method: 'collection.setActiveViewLayer', args: [requireNonEmptyStr(args.view_layer_id, 'view_layer_id')] };
  throw new Error(`Unknown diagnostics action '${args.action}'.`);
}

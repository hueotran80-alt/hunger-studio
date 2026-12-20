/**
 * @file mcp-diag-dispatch.js
 * @description Decoupled Edge MCP argument validator & command builder for Track 4.5D-1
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

function validateBudgetOptions(opts) {
  if (opts.tier !== undefined && opts.tier !== null && !VALID_BUDGET_TIERS.includes(opts.tier)) {
    throw new Error(`Unsupported tier '${opts.tier}'.`);
  }
  if (opts.onlyVisible !== undefined && opts.onlyVisible !== null) requireStrictBool(opts.onlyVisible, 'options.onlyVisible');
  if (opts.topN !== undefined && opts.topN !== null) requireStrictInt(opts.topN, 'options.topN', 1, 50);
}

const repairFlags = ['weld','removeDegenerate','preserveUvSeams','removeSmallIslands','fillSmallHoles','fixNormals','forceJs'];
const collectionFlags = ['visible','renderable','holdout'];
const optionKeys = {
  diag_budget: ['tier','onlyVisible'],
  diag_scene: ['tier','onlyVisible','topN'],
  diag_repair_mesh: [...repairFlags,'minIslandVerts','keepTopN','maxHoleEdges','weldTolerance','degenerateAreaEps'],
  lod_enable: ['ratios','distances'],
  lod_set_detail: ['lockBorders'],
  collection_create: [...collectionFlags,'color'],
  collection_set_flags: [...collectionFlags,'color','excluded','viewLayerId'],
};
function validateOptions(act, opts) {
  const allowed = Object.hasOwn(optionKeys, act) ? optionKeys[act] : [];
  for (const [k,v] of Object.entries(opts)) {
    if (!allowed.includes(k) || (v === null && k !== 'color')) throw new Error('Invalid option: ' + k);
    if (repairFlags.includes(k) || collectionFlags.includes(k) || k === 'lockBorders' || k === 'excluded') requireStrictBool(v,k);
    if (k === 'color' && v !== null && typeof v !== 'string') throw new Error('Invalid color.');
    if (k === 'viewLayerId') requireNonEmptyStr(v,k);
    if (k === 'ratios' || k === 'distances') {
      if (!Array.isArray(v) || v.length !== 3) throw new Error('Expected three values for ' + k);
      for (const x of v) requireFiniteNum(x,k,0);
      if (k === 'ratios' ? !(1 >= v[0] && v[0] >= v[1] && v[1] >= v[2] && v[2] > 0)
                         : !(v[0] <= v[1] && v[1] <= v[2])) throw new Error('Invalid LOD ' + k);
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

  if (act === 'diag_budget') {
    validateBudgetOptions(opts);
    return { action: 'agent', method: 'diag.budget', args: [opts] };
  }
  if (act === 'diag_scene') {
    validateBudgetOptions(opts);
    return { action: 'agent', method: 'diag.scene', args: [opts] };
  }
  if (act === 'diag_mesh') {
    return { action: 'agent', method: 'diag.mesh', args: [requireAgentIdArg(args.agent_id, 'agent_id')] };
  }
  if (act === 'diag_repair_mesh') {
    const aid = requireAgentIdArg(args.agent_id, 'agent_id');
    if (opts.minIslandVerts !== undefined && opts.minIslandVerts !== null) requireStrictInt(opts.minIslandVerts, 'options.minIslandVerts', 3, 100000);
    if (opts.keepTopN !== undefined && opts.keepTopN !== null) requireStrictInt(opts.keepTopN, 'options.keepTopN', 1, 1000);
    if (opts.maxHoleEdges !== undefined && opts.maxHoleEdges !== null) requireStrictInt(opts.maxHoleEdges, 'options.maxHoleEdges', 3, 32);
    if (opts.weldTolerance !== undefined && opts.weldTolerance !== null) requireFiniteNum(opts.weldTolerance, 'options.weldTolerance', 1e-7, 1.0);
    if (opts.degenerateAreaEps !== undefined && opts.degenerateAreaEps !== null) requireFiniteNum(opts.degenerateAreaEps, 'options.degenerateAreaEps', 0, 1.0);
    return { action: 'agent', method: 'diag.repairMesh', args: [aid, opts] };
  }
  if (act === 'lod_status') {
    const rawId = typeof args.agent_id === 'string' ? args.agent_id.trim() : '';
    return { action: 'agent', method: 'lod.status', args: rawId ? [requireAgentIdArg(rawId, 'agent_id')] : [] };
  }
  if (act === 'lod_enable') {
    return { action: 'agent', method: 'lod.enableAutoLOD', args: [requireAgentIdArg(args.agent_id, 'agent_id'), opts] };
  }
  if (act === 'lod_set_detail') {
    const aid = requireAgentIdArg(args.agent_id, 'agent_id');
    const factor = requireFiniteNum(args.factor, 'factor', 0.05, 1.0);
    return { action: 'agent', method: 'lod.setDetail', args: [aid, factor, opts] };
  }
  if (act === 'lod_disable') {
    return { action: 'agent', method: 'lod.disableAutoLOD', args: [requireAgentIdArg(args.agent_id, 'agent_id')] };
  }
  if (act === 'collection_tree') {
    return { action: 'agent', method: 'collection.tree', args: [] };
  }
  if (act === 'collection_create') {
    const name = requireNonEmptyStr(args.name, 'name');
    const parentId = typeof args.collection_id === 'string' && args.collection_id.trim() ? args.collection_id.trim() : '';
    return { action: 'agent', method: 'collection.create', args: [name, parentId, opts] };
  }
  if (act === 'collection_rename') {
    return { action: 'agent', method: 'collection.rename', args: [requireNonEmptyStr(args.collection_id, 'collection_id'), requireNonEmptyStr(args.name, 'name')] };
  }
  if (act === 'collection_remove') {
    return { action: 'agent', method: 'collection.remove', args: [requireNonEmptyStr(args.collection_id, 'collection_id')] };
  }
  if (act === 'collection_move_object') {
    return { action: 'agent', method: 'collection.moveObject', args: [requireAgentIdArg(args.agent_id, 'agent_id'), requireNonEmptyStr(args.collection_id, 'collection_id')] };
  }
  if (act === 'collection_set_flags') {
    const cid = requireNonEmptyStr(args.collection_id, 'collection_id');
    return { action: 'agent', method: 'collection.setFlags', args: [cid, opts] };
  }
  if (act === 'collection_create_view_layer') {
    return { action: 'agent', method: 'collection.createViewLayer', args: [requireNonEmptyStr(args.name, 'name')] };
  }
  if (act === 'collection_set_active_view_layer') {
    return { action: 'agent', method: 'collection.setActiveViewLayer', args: [requireNonEmptyStr(args.view_layer_id, 'view_layer_id')] };
  }
  throw new Error(`Unknown diagnostics action '${args.action}'.`);
}

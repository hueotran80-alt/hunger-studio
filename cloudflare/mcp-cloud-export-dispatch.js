/**
 * Shared Cloudflare Edge MCP dispatch builder for studio_cloud_control & studio_embed_share (Track 4.5D-3).
 * File: cloudflare/mcp-cloud-export-dispatch.js
 */
const SAFE_ID_RE = /^[A-Za-z0-9_-]{4,80}$/;
const CLOUD_WRITE_OPTS = new Set([
  'overwrite', 'expectedUpdatedAt', 'public', 'confirm', 'fileName', 'title',
  'category', 'tags', 'description', 'compression', 'meshoptLevel', 'webpQuality',
  'maxTextureSize', 'lossyDataMaps', 'targetId', 'selectionOnly', 'data',
]);
const EMBED_OPTS = new Set([
  'autoplay', 'loop', 'controls', 'ui', 'grid', 'shadow', 'autorotate', 'transparent',
  'bg', 'badge', 'fit', 'dpr', 'clip', 'title', 'width', 'height',
]);

function isPlainObject(v) {
  return Boolean(v && typeof v === 'object' && !Array.isArray(v));
}

function rejectUnknownKeys(opts, allowed, label) {
  for (const key of Object.keys(opts)) {
    if (!allowed.has(key)) throw new Error(`Unsupported ${label} option '${key}'.`);
  }
}

export function buildCloudExportMcpCommand(toolName, args = {}) {
  if (!isPlainObject(args)) throw new Error('Expected arguments object.');
  const opts = args.options === undefined || args.options === null ? {} : args.options;
  if (!isPlainObject(opts)) throw new Error('options must be a JSON object.');

  if (toolName === 'studio_cloud_control') {
    const act = String(args.action || 'status').trim().toLowerCase();
    const id = args.id === undefined || args.id === null ? '' : String(args.id).trim();
    const name = args.name === undefined || args.name === null ? '' : String(args.name).trim();
    if (act === 'status') return { action: 'agent', method: 'cloud.status', args: [] };
    if (act === 'list_projects') return { action: 'agent', method: 'cloud.listProjects', args: [] };
    if (act === 'list_assets') return { action: 'agent', method: 'cloud.listAssets', args: [] };
    if (act === 'get_project') {
      if (!SAFE_ID_RE.test(id)) throw new Error('Invalid project id.');
      return { action: 'agent', method: 'cloud.getProject', args: [id] };
    }
    if (act === 'save_project') {
      if (!name || name.length > 120) throw new Error('Project name must be 1-120 characters.');
      rejectUnknownKeys(opts, CLOUD_WRITE_OPTS, 'save_project');
      if (opts.overwrite !== undefined && typeof opts.overwrite !== 'boolean') throw new Error('overwrite must be boolean.');
      if (opts.confirm !== undefined && typeof opts.confirm !== 'boolean') throw new Error('confirm must be boolean.');
      const payload = { ...opts };
      if (id) {
        if (!SAFE_ID_RE.test(id)) throw new Error('Invalid project id.');
        payload.id = id;
      }
      return { action: 'agent', method: 'cloud.saveProject', args: [name, payload], confirm: Boolean(opts.confirm) };
    }
    if (act === 'delete_project') {
      if (!SAFE_ID_RE.test(id)) throw new Error('Invalid project id.');
      if (opts.confirm !== undefined && typeof opts.confirm !== 'boolean') throw new Error('confirm must be boolean.');
      return { action: 'agent', method: 'cloud.deleteProject', args: [id, { confirm: Boolean(opts.confirm) }], confirm: Boolean(opts.confirm) };
    }
    if (act === 'upload_asset') {
      rejectUnknownKeys(opts, CLOUD_WRITE_OPTS, 'upload_asset');
      if (opts.public !== undefined && typeof opts.public !== 'boolean') throw new Error('public must be boolean.');
      if (opts.confirm !== undefined && typeof opts.confirm !== 'boolean') throw new Error('confirm must be boolean.');
      return { action: 'agent', method: 'cloud.uploadAsset', args: [{ ...opts, public: opts.public === true }], confirm: Boolean(opts.confirm) };
    }
    if (act === 'delete_asset') {
      if (!SAFE_ID_RE.test(id)) throw new Error('Invalid asset id.');
      if (opts.confirm !== undefined && typeof opts.confirm !== 'boolean') throw new Error('confirm must be boolean.');
      return { action: 'agent', method: 'cloud.deleteAsset', args: [id, { confirm: Boolean(opts.confirm) }], confirm: Boolean(opts.confirm) };
    }
    throw new Error(`Unknown studio_cloud_control action '${act}'.`);
  }

  if (toolName === 'studio_embed_share') {
    const act = String(args.action || 'validate_url').trim().toLowerCase();
    const modelUrl = typeof args.model_url === 'string' ? args.model_url.trim() : '';
    if (!modelUrl) throw new Error('model_url must be a non-empty string.');
    rejectUnknownKeys(opts, EMBED_OPTS, 'embed');
    if (act === 'validate_url') return { action: 'agent', method: 'embed.validateUrl', args: [modelUrl] };
    if (act === 'build_url') return { action: 'agent', method: 'embed.buildUrl', args: [modelUrl, opts] };
    if (act === 'build_snippet') return { action: 'agent', method: 'embed.buildSnippet', args: [modelUrl, opts] };
    throw new Error(`Unknown studio_embed_share action '${act}'.`);
  }

  throw new Error(`Unsupported cloud/embed tool '${toolName}'.`);
}

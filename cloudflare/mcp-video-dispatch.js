/**
 * @file mcp-video-dispatch.js
 * @description Decoupled Edge MCP argument validator & command builder for Track 4.5D-2
 * (`studio_video_lookdev`). Mirrors `mcp_video_tools.py` 1-to-1.
 */

const VALID_FORMATS = Object.freeze(['webm', 'mp4', 'auto', 'png-sequence']);
const VALID_ENGINES = Object.freeze(['raster', 'rust', 'webgpu']);

function isPlainObject(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function requireNonEmptyStr(val, label) {
  if (typeof val !== 'string' || !val.trim()) throw new Error(`${label} must be a non-empty string.`);
  return val.trim();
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

export function buildVideoLookDevMcpCommand(toolName, args) {
  if (toolName !== 'studio_video_lookdev') {
    throw new Error(`Unknown video/lookdev MCP tool '${toolName}'.`);
  }
  const act = String(args.action || 'video_status').trim().toLowerCase();
  if (args.options !== undefined && args.options !== null && !isPlainObject(args.options)) {
    throw new Error('options must be a JSON object.');
  }
  if (args.contract !== undefined && args.contract !== null && !isPlainObject(args.contract)) {
    throw new Error('contract must be a JSON object.');
  }
  const opts = args.options ? { ...args.options } : {};
  const preset = typeof args.preset === 'string' ? args.preset.trim() : '';
  const hasContract = args.contract !== undefined && args.contract !== null;

  if (act === 'video_status') return { action: 'agent', method: 'video.status', args: [] };
  if (act === 'video_probe') {
    if (opts.width !== undefined && opts.width !== null) requireStrictInt(opts.width, 'options.width', 16, 3840);
    if (opts.height !== undefined && opts.height !== null) requireStrictInt(opts.height, 'options.height', 16, 3840);
    if (opts.fps !== undefined && opts.fps !== null) requireStrictInt(opts.fps, 'options.fps', 1, 120);
    return { action: 'agent', method: 'video.probe', args: [opts] };
  }
  if (act === 'video_render') {
    if ('save_path' in opts) throw new Error('save_path is not supported in studio_video_lookdev.');
    if (opts.format !== undefined && opts.format !== null && !VALID_FORMATS.includes(opts.format)) {
      throw new Error(`Unsupported format '${opts.format}'.`);
    }
    if (opts.engine !== undefined && opts.engine !== null && !VALID_ENGINES.includes(opts.engine)) {
      throw new Error(`Unsupported engine '${opts.engine}'.`);
    }
    if (opts.width !== undefined && opts.width !== null) requireStrictInt(opts.width, 'options.width', 16, 3840);
    if (opts.height !== undefined && opts.height !== null) requireStrictInt(opts.height, 'options.height', 16, 3840);
    if (opts.fps !== undefined && opts.fps !== null) requireStrictInt(opts.fps, 'options.fps', 1, 120);
    if (opts.startFrame !== undefined && opts.startFrame !== null) requireStrictInt(opts.startFrame, 'options.startFrame', 0, 100000);
    if (opts.endFrame !== undefined && opts.endFrame !== null) requireStrictInt(opts.endFrame, 'options.endFrame', 0, 100000);
    for (const k of ['allowWebmFallback', 'postProcess', 'transparent', 'download', 'includeAudio', 'stepPhysics']) {
      if (opts[k] !== undefined && opts[k] !== null) requireStrictBool(opts[k], `options.${k}`);
    }
    return { action: 'agent', method: 'video.render', args: [opts] };
  }
  if (act === 'video_discard') {
    return { action: 'agent', method: 'video.discard', args: [requireNonEmptyStr(args.artifact_id, 'artifact_id')] };
  }
  if (act === 'lookdev_presets') return { action: 'agent', method: 'lookdev.presets', args: [] };
  if (act === 'lookdev_read') return { action: 'agent', method: 'lookdev.read', args: [] };
  if (act === 'lookdev_validate') {
    const target = hasContract ? args.contract : requireNonEmptyStr(preset, 'preset');
    return { action: 'agent', method: 'lookdev.validate', args: [target] };
  }
  if (act === 'lookdev_apply') {
    const target = hasContract ? args.contract : requireNonEmptyStr(preset, 'preset');
    for (const k of ['replace', 'selectCamera', 'audit']) {
      if (opts[k] !== undefined && opts[k] !== null) requireStrictBool(opts[k], `options.${k}`);
    }
    return { action: 'agent', method: 'lookdev.apply', args: [target, opts] };
  }
  if (act === 'lookdev_audit') {
    if (hasContract) return { action: 'agent', method: 'lookdev.audit', args: [args.contract] };
    return { action: 'agent', method: 'lookdev.audit', args: preset ? [preset] : [] };
  }
  throw new Error(`Unknown video/lookdev action '${args.action}'.`);
}

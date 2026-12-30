/**
 * Track 4.5D-3 Domain Adapter: Multi-Format Export, Cloud Control & Embed Share.
 * Zero speculative abstractions — reuses CommandRegistry.runExporter, CloudClient,
 * export-pipeline.js, and embed-core.js directly.
 * File: js/agent/agent-cloud-export.js
 */
import { AgentError, assertArg } from './agent-core.js';
import {
  EXPORT_FORMAT_SPECS,
  MAX_EXPORT_BINARY_BYTES,
  MAX_EXPORT_TEXT_BYTES,
  assertExportActive,
  exportFailure,
  validateExportOptions,
} from '../exporters/export-lifecycle.js';
import { runExportPipeline } from '../exporters/export-pipeline.js';
import {
  buildHostedEmbedUrl,
  buildIframeSnippet,
  sanitizeAllowedOrigin,
  sanitizeModelUrl,
} from '../embed/embed-core.js';

const SAFE_CLOUD_ID_RE = /^[A-Za-z0-9_-]{4,80}$/;

function assertWritable(reqCtx, label) {
  reqCtx?.assertActive?.();
  if (reqCtx?.execCtx?.readOnly === true || reqCtx?.execCtx?.txMode === 'none') {
    throw new AgentError('E_PERMISSION', `readOnly context forbids "${label}".`, '', reqCtx?.execCtx?.toolId || label);
  }
}

function assertPlainObject(val, label) {
  assertArg(val && typeof val === 'object' && !Array.isArray(val), `${label} must be a plain object.`);
  return val;
}

function normalizeCloudError(err, toolId, outcomeUnknownFallback = false) {
  if (err instanceof AgentError) return err;
  const code = err?.code === 'E_CONFLICT' ? 'E_CONFLICT'
    : (err?.code === 'E_TIMEOUT' || err?.code === 'E_CANCELLED' || err?.code === 'E_TOO_LARGE' || err?.code === 'E_INVALID_ARG' || err?.code === 'E_NOT_FOUND' || err?.code === 'E_PERMISSION' || err?.code === 'E_UNSUPPORTED')
      ? err.code
      : (err?.status === 409 ? 'E_CONFLICT' : err?.status === 404 ? 'E_NOT_FOUND' : err?.status === 401 || err?.status === 403 ? 'E_PERMISSION' : err?.status === 413 ? 'E_TOO_LARGE' : 'E_CLOUD');
  const outcomeUnknown = Boolean(err?.outcomeUnknown === true || (outcomeUnknownFallback && (code === 'E_CANCELLED' || code === 'E_TIMEOUT')));
  return new AgentError(code, err?.message || 'Cloud operation failed.', err?.hint || '', toolId, outcomeUnknown ? { outcomeUnknown: true } : null);
}

function resolveAppTrustedEmbedConfig(getBaseOrigin, getTrustedEmbedOrigins) {
  const rawBase = typeof getBaseOrigin === 'function' ? getBaseOrigin() : '';
  const fallbackBase = (typeof globalThis !== 'undefined' && globalThis.location?.origin && globalThis.location.origin !== 'null')
    ? globalThis.location.origin
    : '';
  const baseOrigin = sanitizeAllowedOrigin(rawBase || fallbackBase) || '';
  const configured = typeof getTrustedEmbedOrigins === 'function' ? getTrustedEmbedOrigins() : [];
  const trustedOrigins = Array.isArray(configured)
    ? configured.map((o) => sanitizeAllowedOrigin(o)).filter(Boolean)
    : [];
  if (baseOrigin && !trustedOrigins.includes(baseOrigin)) trustedOrigins.unshift(baseOrigin);
  return { baseOrigin, trustedOrigins };
}

function sanitizePublicAssetDto(asset) {
  if (!asset || typeof asset !== 'object') return null;
  return {
    id: String(asset.id || ''),
    name: String(asset.name || ''),
    title: String(asset.title || ''),
    category: String(asset.category || ''),
    sizeBytes: Number(asset.sizeBytes) || 0,
    public: Boolean(asset.public),
    isOwner: Boolean(asset.isOwner),
    url: asset.url || null,
    thumbUrl: asset.thumbUrl || null,
    createdAt: asset.createdAt || null,
    ...(asset.credits !== undefined ? { credits: Number(asset.credits) || 0 } : {}),
  };
}

export function createCloudExportTools(ctx, {
  getCloudClient = () => null,
  getRegistry = () => null,
  getBaseOrigin = () => '',
  getTrustedEmbedOrigins = () => [],
} = {}) {
  const requireCloud = () => {
    const client = getCloudClient();
    if (!client) throw new AgentError('E_UNSUPPORTED', 'CloudClient is not available in this studio.', 'Initialize Cloud before calling cloud.* tools.');
    return client;
  };
  const requireRegistry = () => {
    const reg = getRegistry();
    if (!reg || typeof reg.runExporter !== 'function') {
      throw new AgentError('E_UNSUPPORTED', 'CommandRegistry exporter pipeline is not available.');
    }
    return reg;
  };
  const resolveExportTarget = (opts) => {
    if (opts.selectionOnly || opts.targetId === 'selection') {
      assertArg(opts.targetId === undefined || opts.targetId === 'selection', 'Specify selection or targetId, not both.');
      const selected = ctx.sceneManager.getSelectedObjects();
      if (!selected.length) throw new AgentError('E_NOT_FOUND', 'Selection is empty.');
      assertArg(selected.length === 1, 'Select one object or group for export.');
      return selected[0];
    }
    if (opts.targetId === undefined) return null;
    assertArg(typeof opts.targetId === 'string' && opts.targetId.trim(), 'targetId must be a nonempty string.');
    return ctx.node(opts.targetId);
  };

  const runModelExport = async (opts = {}, reqCtx, { serialize = true, displayOnly = false } = {}) => {
    assertPlainObject(opts, 'options');
    const allowed = ['format', 'targetId', 'selectionOnly', 'selectionSpace', 'compression', 'meshoptLevel', 'webpQuality', 'maxTextureSize', 'lossyDataMaps', 'includeBase64', 'filename'];
    if (!reqCtx?.execCtx) allowed.push('signal', 'deadlineAtMs');
    assertArg(Object.keys(opts).every((k) => allowed.includes(k)), 'Unknown export option.');
    if (opts.includeBase64 !== undefined) assertArg(typeof opts.includeBase64 === 'boolean', 'includeBase64 must be a boolean.');
    if (opts.selectionOnly !== undefined) assertArg(typeof opts.selectionOnly === 'boolean', 'selectionOnly must be a boolean.');
    if (opts.filename !== undefined) assertArg(typeof opts.filename === 'string' && !opts.filename.includes('\0') && opts.filename.length <= 200, 'Invalid filename.');
    const format = opts.format ?? 'glb';
    const target = resolveExportTarget(opts);
    if (opts.selectionSpace !== undefined) {
      assertArg(target && !['bvh','json','wbs'].includes(format), 'selectionSpace requires a selected model.');
    }
    assertArg(!target || !['json', 'wbs'].includes(format), 'Project formats require a whole-scene export.');
    const { signal, deadlineAtMs } = reqCtx?.execCtx || opts;
    const runOpts = {
      format,
      displayOnly,
      selectionSpace: opts.selectionSpace ?? 'world',
      compression: opts.compression ?? 'none',
      meshoptLevel: opts.meshoptLevel ?? 'medium',
      webpQuality: opts.webpQuality ?? 0.85,
      maxTextureSize: opts.maxTextureSize,
      lossyDataMaps: opts.lossyDataMaps ?? false,
      ...(opts.filename ? { filename: opts.filename } : {}),
      signal,
      deadlineAtMs,
    };
    validateExportOptions(runOpts);
    reqCtx?.assertActive?.();
    assertExportActive(runOpts);
    try {
      const out = await runExportPipeline({
        registry: requireRegistry(),
        format,
        target,
        options: runOpts,
        serialize: serialize && opts.includeBase64 !== false,
        maxBinaryBytes: MAX_EXPORT_BINARY_BYTES,
        maxTextBytes: MAX_EXPORT_TEXT_BYTES,
      });
      reqCtx?.assertActive?.();
      assertExportActive(runOpts);
      if (!serialize) return out;
      if (opts.includeBase64 === false) {
        return {
          format: out.format,
          filename: out.filename,
          mimeType: out.mimeType,
          isBase64: out.isBase64,
          sizeBytes: out.sizeBytes,
          compressionStats: out.compressionStats || null,
        };
      }
      return out;
    } catch (err) {
      if (err instanceof AgentError) throw err;
      const mapped = exportFailure(err);
      throw new AgentError(mapped.code, mapped.message, '', reqCtx?.execCtx?.toolId || 'export.model', mapped.outcomeUnknown ? { outcomeUnknown: true } : null);
    }
  };

  const exportExt = {
    formats: (_opts = {}, reqCtx) => {
      reqCtx?.assertActive?.();
      const reg = requireRegistry();
      const registered = new Set(reg.listExporters().map((e) => e.format));
      return {
        limits: { maxBinaryBytes: MAX_EXPORT_BINARY_BYTES, maxTextBytes: MAX_EXPORT_TEXT_BYTES },
        formats: Object.values(EXPORT_FORMAT_SPECS).map((s) => ({
          format: s.format,
          extensions: [...s.extensions],
          mimeType: s.mimeType,
          binary: s.binary,
          supportsCompression: s.compression,
          registered: registered.has(s.format),
        })),
      };
    },
    model: (opts = {}, reqCtx) => runModelExport(opts, reqCtx, { serialize: true }),
  };

  const cloud = {
    status: async (reqCtx) => {
      reqCtx?.assertActive?.();
      const client = requireCloud();
      try {
        const st = await client.status({ signal: reqCtx?.execCtx?.signal });
        reqCtx?.assertActive?.();
        return {
          enabled: Boolean(st?.enabled),
          signedIn: Boolean(client.isSignedIn()),
          freeMode: Boolean(st?.freeMode),
          limits: st?.limits || null,
          userId: client.session?.user?.id || null,
        };
      } catch (err) { throw normalizeCloudError(err, 'cloud.status'); }
    },
    listProjects: async (reqCtx) => {
      reqCtx?.assertActive?.();
      const client = requireCloud();
      try {
        const res = await client.listProjects({ signal: reqCtx?.execCtx?.signal });
        reqCtx?.assertActive?.();
        return { projects: Array.isArray(res?.projects) ? res.projects : [] };
      } catch (err) { throw normalizeCloudError(err, 'cloud.listProjects'); }
    },
    getProject: async (id, reqCtx) => {
      reqCtx?.assertActive?.();
      assertArg(typeof id === 'string' && SAFE_CLOUD_ID_RE.test(id), 'Invalid project id.');
      const client = requireCloud();
      try {
        const res = await client.getProject(id, { signal: reqCtx?.execCtx?.signal });
        reqCtx?.assertActive?.();
        return { project: res?.project || null };
      } catch (err) { throw normalizeCloudError(err, 'cloud.getProject'); }
    },
    saveProject: async (name, opts = {}, reqCtx) => {
      assertWritable(reqCtx, 'cloud.saveProject');
      assertArg(typeof name === 'string' && name.trim().length > 0 && name.length <= 120, 'Project name must be 1–120 characters.');
      assertPlainObject(opts, 'options');
      const allowed = ['id', 'overwrite', 'expectedUpdatedAt', 'confirm', 'data'];
      assertArg(Object.keys(opts).every((k) => allowed.includes(k)), 'Unknown cloud.saveProject option.');
      if (opts.overwrite !== undefined) assertArg(typeof opts.overwrite === 'boolean', 'overwrite must be a boolean.');
      if (opts.confirm !== undefined) assertArg(typeof opts.confirm === 'boolean', 'confirm must be a boolean.');
      if (opts.id !== undefined && opts.id !== '') assertArg(typeof opts.id === 'string' && SAFE_CLOUD_ID_RE.test(opts.id), 'Invalid project id.');
      if (opts.expectedUpdatedAt !== undefined) assertArg(typeof opts.expectedUpdatedAt === 'string' && opts.expectedUpdatedAt.trim().length > 0, 'Invalid expectedUpdatedAt.');

      const client = requireCloud();
      const signal = reqCtx?.execCtx?.signal;
      const targetId = opts.id || '';
      let expectedUpdatedAt = opts.expectedUpdatedAt || '';
      if (targetId) {
        if (opts.overwrite !== true) {
          throw new AgentError('E_INVALID_ARG', 'Saving to a specific project id requires overwrite:true.', 'Omit id to create a new project, or pass overwrite:true with confirm:true.', 'cloud.saveProject');
        }
        if (!opts.confirm) throw new AgentError('E_NEEDS_CONFIRM', 'Confirm overwrite before saving.');
        if (!expectedUpdatedAt) {
          try {
            const cur = await client.getProject(targetId, { signal });
            expectedUpdatedAt = cur?.project?.updatedAt;
          } catch (err) { throw normalizeCloudError(err, 'cloud.saveProject'); }
        }
        if (!expectedUpdatedAt) throw new AgentError('E_CONFLICT', 'Project revision unavailable.');
        await reqCtx.requireConfirm('Overwrite cloud project', `${name.trim()} (${targetId})`, { confirm: opts.confirm });
      } else {
        assertArg(!opts.overwrite && !expectedUpdatedAt, 'Overwrite requires a project ID.');
      }
      let projectData = opts.data;
      if (projectData === undefined) {
        const jsonExport = await runModelExport({ format: 'json' }, reqCtx, { serialize: true });
        projectData = JSON.parse(jsonExport.content);
      }
      assertPlainObject(projectData, 'project data');
      let dispatched = false;
      try {
        const res = await client.saveProject(name.trim(), projectData, targetId, {
          signal,
          ...(targetId ? { overwrite: true } : {}),
          ...(expectedUpdatedAt ? { expectedUpdatedAt } : {}),
          onDispatch: () => {
            dispatched = true;
            reqCtx?.execCtx?.markDispatched?.();
          },
        });
        reqCtx?.assertActive?.();
        return { created: Boolean(res?.created), project: res?.project || null };
      } catch (err) {
        throw normalizeCloudError(err, 'cloud.saveProject', dispatched);
      }
    },
    deleteProject: async (id, opts = {}, reqCtx) => {
      assertWritable(reqCtx, 'cloud.deleteProject');
      assertArg(typeof id === 'string' && SAFE_CLOUD_ID_RE.test(id), 'Invalid project id.');
      assertPlainObject(opts, 'options');
      if (opts.confirm !== undefined) assertArg(typeof opts.confirm === 'boolean', 'confirm must be a boolean.');
      await reqCtx.requireConfirm('Delete cloud project', id, { confirm: Boolean(opts.confirm) });
      const client = requireCloud();
      let dispatched = false;
      try {
        await client.deleteProject(id, {
          signal: reqCtx?.execCtx?.signal,
          onDispatch: () => {
            dispatched = true;
            reqCtx?.execCtx?.markDispatched?.();
          },
        });
        reqCtx?.assertActive?.();
        return { id, deleted: true };
      } catch (err) { throw normalizeCloudError(err, 'cloud.deleteProject', dispatched); }
    },
    listAssets: async (reqCtx) => {
      reqCtx?.assertActive?.();
      const client = requireCloud();
      try {
        const res = await client.listAssets({ signal: reqCtx?.execCtx?.signal });
        reqCtx?.assertActive?.();
        return { assets: Array.isArray(res?.assets) ? res.assets.map(sanitizePublicAssetDto).filter(Boolean) : [] };
      } catch (err) { throw normalizeCloudError(err, 'cloud.listAssets'); }
    },
    uploadAsset: async (opts = {}, reqCtx) => {
      assertWritable(reqCtx, 'cloud.uploadAsset');
      assertPlainObject(opts, 'options');
      const allowed = ['fileName', 'title', 'category', 'tags', 'description', 'public', 'confirm', 'targetId', 'selectionOnly', 'selectionSpace', 'compression', 'meshoptLevel', 'webpQuality', 'maxTextureSize', 'lossyDataMaps'];
      assertArg(Object.keys(opts).every((k) => allowed.includes(k)), 'Unknown cloud.uploadAsset option.');
      if (opts.public !== undefined) assertArg(typeof opts.public === 'boolean', 'public must be a boolean (default false).');
      if (opts.confirm !== undefined) assertArg(typeof opts.confirm === 'boolean', 'confirm must be a boolean.');
      const isPublic = opts.public === true;
      const fileName = typeof opts.fileName === 'string' && opts.fileName.trim() ? opts.fileName.trim().slice(0, 120) : 'model.glb';
      if (isPublic) {
        await reqCtx.requireConfirm('Publish asset publicly', fileName, { confirm: Boolean(opts.confirm) });
      }
      const client = requireCloud();
      const rawGlb = await runModelExport({
        format: 'glb',
        targetId: opts.targetId,
        selectionOnly: opts.selectionOnly,
        selectionSpace: opts.selectionSpace,
        compression: opts.compression ?? 'none',
        meshoptLevel: opts.meshoptLevel ?? 'medium',
        webpQuality: opts.webpQuality ?? 0.85,
        maxTextureSize: opts.maxTextureSize,
        lossyDataMaps: opts.lossyDataMaps ?? false,
        filename: fileName.toLowerCase().endsWith('.glb') ? fileName : `${fileName}.glb`,
      }, reqCtx, { serialize: false, displayOnly: true });
      let dispatched = false;
      try {
        const res = await client.uploadAsset(rawGlb.bytes, rawGlb.filename, {
          title: opts.title,
          category: opts.category,
          tags: opts.tags,
          description: opts.description,
          public: isPublic,
        }, {
          signal: reqCtx?.execCtx?.signal,
          onDispatch: () => {
            dispatched = true;
            reqCtx?.execCtx?.markDispatched?.();
          },
        });
        reqCtx?.assertActive?.();
        return { asset: sanitizePublicAssetDto(res?.asset) };
      } catch (err) { throw normalizeCloudError(err, 'cloud.uploadAsset', dispatched); }
    },
    deleteAsset: async (id, opts = {}, reqCtx) => {
      assertWritable(reqCtx, 'cloud.deleteAsset');
      assertArg(typeof id === 'string' && SAFE_CLOUD_ID_RE.test(id), 'Invalid asset id.');
      assertPlainObject(opts, 'options');
      if (opts.confirm !== undefined) assertArg(typeof opts.confirm === 'boolean', 'confirm must be a boolean.');
      await reqCtx.requireConfirm('Delete cloud asset', id, { confirm: Boolean(opts.confirm) });
      const client = requireCloud();
      let dispatched = false;
      try {
        await client.deleteAsset(id, {
          signal: reqCtx?.execCtx?.signal,
          onDispatch: () => {
            dispatched = true;
            reqCtx?.execCtx?.markDispatched?.();
          },
        });
        reqCtx?.assertActive?.();
        return { id, deleted: true };
      } catch (err) { throw normalizeCloudError(err, 'cloud.deleteAsset', dispatched); }
    },
  };

  // Embed share helpers: trusted origins are STRICTLY app-controlled (never caller-supplied).
  const strictEmbedOpts = () => {
    const { baseOrigin, trustedOrigins } = resolveAppTrustedEmbedConfig(getBaseOrigin, getTrustedEmbedOrigins);
    return { allowBlob: false, allowExternal: false, blockPrivateEndpoint: true, baseOrigin, trustedOrigins };
  };
  const embed = {
    validateUrl: (url, reqCtx) => {
      reqCtx?.assertActive?.();
      assertArg(typeof url === 'string' && url.length > 0, 'url must be a non-empty string.');
      const sec = strictEmbedOpts();
      if (!sec.baseOrigin && !sec.trustedOrigins.length) {
        return { valid: false, normalizedUrl: null, reason: 'No trusted embed origin configured.' };
      }
      const normalized = sanitizeModelUrl(url, sec);
      if (!normalized) return { valid: false, normalizedUrl: null, reason: 'URL rejected by embed security policy (userinfo, blob, private endpoint, or untrusted origin).' };
      return { valid: true, normalizedUrl: normalized };
    },
    buildUrl: (modelUrl, opts = {}, reqCtx) => {
      reqCtx?.assertActive?.();
      assertArg(typeof modelUrl === 'string' && modelUrl.length > 0, 'modelUrl must be a non-empty string.');
      assertPlainObject(opts, 'options');
      const sec = strictEmbedOpts();
      if (!sec.baseOrigin) throw new AgentError('E_UNSUPPORTED', 'Trusted embed base origin is not configured.');
      const normalized = sanitizeModelUrl(modelUrl, sec);
      if (!normalized) throw new AgentError('E_PERMISSION', 'Model URL rejected by embed security policy (userinfo, blob, private endpoint, or untrusted origin).');
      const embedBase = `${sec.baseOrigin}/embed.html`;
      return { url: buildHostedEmbedUrl(embedBase, normalized, opts, sec), modelUrl: normalized };
    },
    buildSnippet: (modelUrl, opts = {}, reqCtx) => {
      reqCtx?.assertActive?.();
      assertPlainObject(opts, 'options');
      const { title, width, height, ...viewerOpts } = opts;
      const { url, modelUrl: normalized } = embed.buildUrl(modelUrl, viewerOpts, reqCtx);
      return { url, modelUrl: normalized, iframe: buildIframeSnippet(url, { title, width, height }) };
    },
  };

  return { exportExt, cloud, embed };
}

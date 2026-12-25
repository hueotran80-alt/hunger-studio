/**
 * @file agent-video-lookdev.js
 * @description AgentAPI domain adapter for Track 4.5D-2:
 * Video Export (`video.*`) sharing the canonical engine lock & bounded artifact registry,
 * and Look-Dev Contract (`lookdev.*`) reusing `RapidLookDevRuntime` via `getStudio()`.
 */
import { AgentError, vec, colorHex } from './agent-core.js';
import {
  invalidArg, assertWritable, requireObject, requireString, requireBool,
  requireStrictInt, requireFiniteNum, requireEnum, normalizeDomainError,
} from './agent-validators.js';
import { LOOKDEV_PRESETS } from '../core/lookdev-contract.js';

export const VIDEO_ARTIFACT_LIMITS = Object.freeze({
  MAX_ARTIFACTS: 8,
  MAX_TOTAL_BYTES: 128 * 1024 * 1024,
});

const VIDEO_FORMATS = Object.freeze(['webm', 'mp4', 'auto', 'png-sequence']);
const VIDEO_ENGINES = Object.freeze(['raster', 'rust', 'webgpu']);
const POST_PRESETS = Object.freeze(['fast', 'studio', 'cinematic']);
const VIDEO_RENDER_KEYS = Object.freeze([
  'format', 'videoCodec', 'allowWebmFallback', 'width', 'height', 'fps', 'bitrate',
  'startFrame', 'endFrame', 'frameStep', 'engine', 'postProcess', 'postPreset',
  'transparent', 'filename', 'download', 'cameraAgentId', 'includeAudio',
  'stepPhysics', 'rustSamples', 'rustMaxBounces', 'rustDenoise', 'colorGrade', 'metadataBurnIn',
]);
const LOOKDEV_APPLY_KEYS = Object.freeze(['replace', 'selectCamera', 'audit', 'label']);

function assertAllowedKeys(obj, allowed, toolId) {
  const bad = Object.keys(obj).filter((k) => !allowed.includes(k));
  if (bad.length > 0) invalidArg(`Unsupported option key(s): ${bad.join(', ')}.`, toolId);
}

function normalizeVideoError(err, reqCtx, toolId) {
  if (err instanceof AgentError) return err;
  const code = err?.code;
  if (code === 'E_BUSY') return new AgentError('E_BUSY', err.message || 'Video export is busy.', 'Wait for the active UI/Agent render to finish.', toolId);
  if (code === 'E_TIMEOUT' || reqCtx?.execCtx?.signal?.reason?.code === 'E_TIMEOUT') {
    return new AgentError('E_TIMEOUT', err?.message || 'Video render timed out.', '', toolId);
  }
  if (err?.name === 'AbortError' || code === 'E_CANCELLED' || reqCtx?.execCtx?.signal?.aborted) {
    return new AgentError('E_CANCELLED', err?.message || 'Video render cancelled.', '', toolId);
  }
  if (code === 'ENCODER_UNSUPPORTED' || code === 'E_UNSUPPORTED') {
    return new AgentError('E_UNSUPPORTED', err?.message || 'Requested video codec is unsupported.', 'Switch format to webm or png-sequence.', toolId);
  }
  if (code === 'E_TOO_LARGE') {
    return new AgentError('E_TOO_LARGE', err?.message || 'Video artifact exceeds budget.', '', toolId);
  }
  return normalizeDomainError(err, reqCtx, 'E_VIDEO_OP', toolId);
}

function createArtifactRegistry() {
  const items = new Map();
  let totalBytes = 0;
  let seq = 0;
  const revokeEntry = (entry) => {
    if (entry?.downloadUrl && typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
      try { URL.revokeObjectURL(entry.downloadUrl); } catch (_) {}
    }
  };
  const evictToFit = (incomingBytes) => {
    while ((items.size >= VIDEO_ARTIFACT_LIMITS.MAX_ARTIFACTS || totalBytes + incomingBytes > VIDEO_ARTIFACT_LIMITS.MAX_TOTAL_BYTES) && items.size > 0) {
      const oldestKey = items.keys().next().value;
      const oldest = items.get(oldestKey);
      items.delete(oldestKey);
      totalBytes = Math.max(0, totalBytes - (oldest?.bytes || 0));
      revokeEntry(oldest);
    }
  };
  return {
    store(blob, meta, toolId) {
      const bytes = blob?.size ?? meta.bytes ?? 0;
      if (bytes > VIDEO_ARTIFACT_LIMITS.MAX_TOTAL_BYTES) {
        throw new AgentError(
          'E_TOO_LARGE',
          `Video artifact (${bytes} bytes) exceeds registry cap (${VIDEO_ARTIFACT_LIMITS.MAX_TOTAL_BYTES} bytes).`,
          'Lower resolution, fps, or frame count.',
          toolId,
        );
      }
      if (!blob || !bytes) throw new AgentError('E_VIDEO_OP', 'Video export returned no data.', '', toolId);
      const artifactId = `vid_${Date.now().toString(36)}_${++seq}`;
      const downloadUrl = URL.createObjectURL(blob);
      evictToFit(bytes);
      const entry = { ...meta, artifactId, blob, downloadUrl, bytes, createdAt: Date.now() };
      items.set(artifactId, entry);
      totalBytes += bytes;
      return entry;
    },
    discard(id) {
      const entry = items.get(id);
      if (!entry) return false;
      items.delete(id);
      totalBytes = Math.max(0, totalBytes - (entry.bytes || 0));
      revokeEntry(entry);
      return true;
    },
    summary() {
      const list = [...items.values()].map((e) => ({
        artifactId: e.artifactId,
        filename: e.filename,
        format: e.format,
        mimeType: e.mimeType,
        bytes: e.bytes,
        duration: e.duration,
        frameCount: e.frameCount,
        downloadUrl: e.downloadUrl,
        createdAt: e.createdAt,
      }));
      return { count: list.length, totalBytes, items: list };
    },
  };
}

function serializeCameraDto(ctx, obj) {
  if (!obj) return null;
  return {
    agentId: ctx.ids.assign(obj),
    name: obj.name || '',
    position: vec(obj.position),
  };
}

function serializeLightDto(ctx, light) {
  if (!light) return null;
  return {
    agentId: ctx.ids.assign(light),
    name: light.name || '',
    role: light.userData?.lookdevRole || 'fill',
    type: light.isPointLight ? 'point' : light.isSpotLight ? 'spot' : light.isDirectionalLight ? 'directional' : light.isRectAreaLight ? 'area' : 'ambient',
    position: vec(light.position),
    target: light.target?.position ? vec(light.target.position) : null,
    color: colorHex(light.color),
    intensity: Number.isFinite(light.intensity) ? light.intensity : 0,
    castShadow: Boolean(light.castShadow),
  };
}

function resolveCameraObject(reqCtx, agentId) {
  if (!agentId) return reqCtx.engine?.camera || null;
  const obj = reqCtx.node(agentId);
  if (obj.isCamera) return obj;
  let found = null;
  obj.traverse?.((child) => { if (!found && child.isCamera) found = child; });
  if (!found) invalidArg(`Object '${agentId}' does not contain a camera.`, 'video.render');
  return found;
}

export function createVideoLookDevTools(ctx, { getStudio }) {
  const artifacts = createArtifactRegistry();

  const requireLookDevRuntime = (toolId) => {
    const studio = typeof getStudio === 'function' ? getStudio() : null;
    const rt = studio?._getLookDevRuntime?.();
    if (!rt) throw new AgentError('E_UNSUPPORTED', 'RapidLookDevRuntime is not available on active Studio.', '', toolId);
    return rt;
  };

  const video = {
    status: async (reqCtx) => {
      const toolId = 'video.status';
      try {
        const [{ VIDEO_BUDGET, getVideoExportLockState }, { isVideoKernelReady }] = await Promise.all([
          import('../render/video-export.js'), import('../render/video-kernel-bridge.js'),
        ]);
        const eng = reqCtx.engine || null;
        const lock = getVideoExportLockState({ engineInstance: eng, renderer: eng?.renderer, scene: eng?.scene });
        const art = artifacts.summary();
        return {
          ...lock,
          webCodecsSupported: typeof VideoEncoder !== 'undefined' && typeof VideoFrame !== 'undefined',
          videoKernelReady: isVideoKernelReady(),
          activeArtifacts: art.items,
          artifactCount: art.count,
          artifactBytes: art.totalBytes,
          limits: { ...VIDEO_ARTIFACT_LIMITS },
          budget: { ...VIDEO_BUDGET },
        };
      } catch (err) {
        throw normalizeVideoError(err, reqCtx, toolId);
      }
    },

    probe: async (reqCtx, options = {}) => {
      const toolId = 'video.probe';
      try {
        const opts = requireObject(options, 'options', toolId);
        assertAllowedKeys(opts, ['width', 'height', 'fps'], toolId);
        const width = requireStrictInt(opts.width, 'width', 16, 3840, toolId, 1280);
        const height = requireStrictInt(opts.height, 'height', 16, 3840, toolId, 720);
        const fps = requireStrictInt(opts.fps, 'fps', 1, 120, toolId, 30);
        const { VideoEncoderClient } = await import('../render/video-encoder.js');
        reqCtx.execCtx?.signal?.throwIfAborted?.();
        const caps = await VideoEncoderClient.probeCapabilities(width, height, fps);
        return { width, height, fps, ...caps };
      } catch (err) {
        throw normalizeVideoError(err, reqCtx, toolId);
      }
    },

    render: async (reqCtx, options = {}) => {
      const toolId = 'video.render';
      try {
        assertWritable(reqCtx, toolId, 'video');
        const opts = requireObject(options, 'options', toolId);
        assertAllowedKeys(opts, VIDEO_RENDER_KEYS, toolId);
        const format = requireEnum(opts.format, VIDEO_FORMATS, 'format', toolId, 'webm');
        const engineKind = requireEnum(opts.engine, VIDEO_ENGINES, 'engine', toolId, 'raster');
        const width = requireStrictInt(opts.width, 'width', 16, 3840, toolId, 640);
        const height = requireStrictInt(opts.height, 'height', 16, 3840, toolId, 360);
        const fps = requireStrictInt(opts.fps, 'fps', 1, 120, toolId, 24);
        const bitrate = requireStrictInt(opts.bitrate, 'bitrate', 500_000, 40_000_000, toolId, 4_000_000);
        const frameStep = requireStrictInt(opts.frameStep, 'frameStep', 1, 60, toolId, 1);
        const startFrame = opts.startFrame === undefined ? undefined : requireStrictInt(opts.startFrame, 'startFrame', 0, 100000, toolId);
        const endFrame = opts.endFrame === undefined ? undefined : requireStrictInt(opts.endFrame, 'endFrame', 0, 100000, toolId);
        if (startFrame !== undefined && endFrame !== undefined && endFrame < startFrame) {
          invalidArg('endFrame must be >= startFrame.', toolId);
        }
        const allowWebmFallback = requireBool(opts.allowWebmFallback, 'allowWebmFallback', toolId, false);
        const postProcess = opts.postProcess === undefined ? undefined : requireBool(opts.postProcess, 'postProcess', toolId);
        const postPreset = opts.postPreset === undefined ? undefined : requireEnum(opts.postPreset, POST_PRESETS, 'postPreset', toolId);
        const transparent = requireBool(opts.transparent, 'transparent', toolId, false);
        const download = requireBool(opts.download, 'download', toolId, false);
        const includeAudio = requireBool(opts.includeAudio, 'includeAudio', toolId, false);
        const stepPhysics = requireBool(opts.stepPhysics, 'stepPhysics', toolId, false);
        const filename = opts.filename === undefined ? undefined : requireString(opts.filename, 'filename', toolId);
        const videoCodec = opts.videoCodec === undefined ? 'auto' : requireString(opts.videoCodec, 'videoCodec', toolId);
        const cameraAgentId = opts.cameraAgentId === undefined || opts.cameraAgentId === '' ? '' : requireString(opts.cameraAgentId, 'cameraAgentId', toolId);
        const rustSamples = opts.rustSamples === undefined ? undefined : requireStrictInt(opts.rustSamples, 'rustSamples', 1, 256, toolId);
        const rustMaxBounces = opts.rustMaxBounces === undefined ? undefined : requireStrictInt(opts.rustMaxBounces, 'rustMaxBounces', 1, 12, toolId);
        const rustDenoise = opts.rustDenoise === undefined ? undefined : requireBool(opts.rustDenoise, 'rustDenoise', toolId);

        const eng = reqCtx.engine;
        if (!eng?.renderer || !eng?.scene) {
          throw new AgentError('E_UNSUPPORTED', 'Engine renderer/scene is not initialized.', '', toolId);
        }
        const { VideoExportManager } = await import('../render/video-export.js');
        reqCtx.execCtx?.signal?.throwIfAborted?.();
        const camera = resolveCameraObject(reqCtx, cameraAgentId);
        const exporter = new VideoExportManager({
          renderer: eng.renderer,
          scene: eng.scene,
          camera,
          rasterRenderer: eng.rasterRenderer || null,
          timeline: reqCtx.app?.timelineEngine || reqCtx.sceneManager?.timelineEngine || null,
          engineInstance: eng,
        });
        const audioSource = includeAudio && format !== 'png-sequence'
          ? reqCtx.app?.mocapUI?._getAudioSource?.({ includeAudio: true }) || null
          : null;
        const res = await exporter.renderVideo({
          _lockOwner: 'agent-mcp',
          _lockLabel: 'Agent video.render',
          format,
          videoCodec,
          allowWebmFallback,
          width,
          height,
          fps,
          bitrate,
          frameStep,
          ...(startFrame !== undefined ? { startFrame } : {}),
          ...(endFrame !== undefined ? { endFrame } : {}),
          engine: engineKind,
          ...(postProcess !== undefined ? { postProcess } : {}),
          ...(postPreset !== undefined ? { postPreset } : {}),
          transparent,
          ...(filename ? { filename } : {}),
          camera,
          includeAudio,
          audioSource,
          stepPhysics,
          simulationManager: reqCtx.app?.simulationManager || null,
          ...(rustSamples !== undefined ? { rustSamples } : {}),
          ...(rustMaxBounces !== undefined ? { rustMaxBounces } : {}),
          ...(rustDenoise !== undefined ? { rustDenoise } : {}),
          ...(opts.colorGrade ? { colorGrade: opts.colorGrade } : {}),
          ...(opts.metadataBurnIn !== undefined ? { metadataBurnIn: opts.metadataBurnIn } : {}),
          signal: reqCtx.execCtx?.signal || null,
        });
        reqCtx.assertActive();
        const degraded = Boolean(res.fallbackReason || (format !== 'auto' && res.format !== format));
        const audioStatus = !includeAudio ? 'disabled' : (res.hasAudio ? 'muxed' : audioSource ? 'unavailable' : 'no-audio-source');
        const meta = {
          filename: res.filename,
          format: res.format,
          requestedFormat: format,
          mimeType: res.mimeType,
          bytes: res.bytes || res.blob?.size || 0,
          frameCount: res.frameCount,
          startFrame: res.startFrame,
          endFrame: res.endFrame,
          frameStep: res.frameStep,
          width: res.width,
          height: res.height,
          fps: res.fps,
          duration: res.duration,
          audioRequested: includeAudio,
          hasAudio: Boolean(res.hasAudio),
          audioStatus,
          videoCodec: res.videoCodec || null,
          muxerCodec: res.muxerCodec || null,
          audioCodec: res.audioCodec || null,
          engine: res.engine,
          colorSpace: res.colorSpace || 'unknown',
          degraded,
          frameExact: res.frameExact === true,
          fallbackReason: res.fallbackReason || null,
          renderMs: res.renderMs ?? 0,
          avgFps: res.avgFps ?? 0,
        };
        const stored = artifacts.store(res.blob, meta, toolId);
        if (download && res.blob && typeof exporter.downloadBlob === 'function') {
          exporter.downloadBlob(res.blob, res.filename);
        }
        return { artifactId: stored.artifactId, downloadUrl: stored.downloadUrl, ...meta };
      } catch (err) {
        throw normalizeVideoError(err, reqCtx, toolId);
      }
    },

    discard: async (reqCtx, artifactId) => {
      const toolId = 'video.discard';
      try {
        assertWritable(reqCtx, toolId, 'video');
        const id = requireString(artifactId, 'artifactId', toolId);
        if (!artifacts.discard(id)) {
          throw new AgentError('E_NOT_FOUND', `Video artifact '${id}' was not found.`, '', toolId);
        }
        return { artifactId: id, discarded: true };
      } catch (err) {
        throw normalizeVideoError(err, reqCtx, toolId);
      }
    },
  };

  const lookdev = {
    presets: async (reqCtx) => {
      const toolId = 'lookdev.presets';
      try {
        const rt = requireLookDevRuntime(toolId);
        const ids = rt.listPresets();
        return {
          count: ids.length,
          presets: ids.map((id) => {
            const p = LOOKDEV_PRESETS[id];
            return {
              id,
              role: p?.shot?.role || 'master',
              quality: p?.render?.quality || 'studio',
              toneMapping: p?.render?.toneMapping || 'agx',
              primary: p?.lighting?.primary || 'none',
              lightCount: p?.lighting?.lights?.length || 0,
            };
          }),
        };
      } catch (err) {
        throw normalizeDomainError(err, reqCtx, 'E_LOOKDEV_OP', toolId);
      }
    },

    read: async (reqCtx) => {
      const toolId = 'lookdev.read';
      try {
        return requireLookDevRuntime(toolId).readCurrent();
      } catch (err) {
        throw normalizeDomainError(err, reqCtx, 'E_LOOKDEV_OP', toolId);
      }
    },

    validate: async (reqCtx, contract) => {
      const toolId = 'lookdev.validate';
      try {
        const target = typeof contract === 'string' ? requireString(contract, 'contract', toolId) : requireObject(contract, 'contract', toolId);
        return requireLookDevRuntime(toolId).validate(target);
      } catch (err) {
        throw normalizeDomainError(err, reqCtx, 'E_LOOKDEV_OP', toolId);
      }
    },

    apply: async (reqCtx, contractOrPreset, options = {}) => {
      const toolId = 'lookdev.apply';
      try {
        assertWritable(reqCtx, toolId, 'Look-Dev');
        const target = typeof contractOrPreset === 'string'
          ? requireString(contractOrPreset, 'contract', toolId)
          : requireObject(contractOrPreset, 'contract', toolId);
        const opts = requireObject(options, 'options', toolId);
        assertAllowedKeys(opts, LOOKDEV_APPLY_KEYS, toolId);
        const replace = requireBool(opts.replace, 'replace', toolId, true);
        const selectCamera = requireBool(opts.selectCamera, 'selectCamera', toolId, true);
        const audit = requireBool(opts.audit, 'audit', toolId, false);
        const label = opts.label === undefined ? undefined : requireString(opts.label, 'label', toolId);
        const rt = requireLookDevRuntime(toolId);
        const applied = await reqCtx.mutate(toolId, () => {
          const out = rt.apply(target, {
            replace,
            selectCamera,
            audit,
            ...(label ? { label } : {}),
            useBatch: false,
            assertActive: reqCtx.assertActive,
          });
          if (!out?.ok) {
            const code = out?.code === 'E_INVALID_CONTRACT' ? 'E_INVALID_ARG'
              : ['E_TX_CONFLICT', 'E_UNSUPPORTED', 'E_CANCELLED', 'E_TIMEOUT'].includes(out?.code) ? out.code : 'E_LOOKDEV_OP';
            throw new AgentError(code, out?.message || out?.errors?.join('; ') || 'Look-Dev contract apply failed.', '', toolId);
          }
          return out;
        }, { deep: true, txMode: 'deep', captureLookDev: true });
        return {
          ok: true,
          contract: applied.contract,
          camera: serializeCameraDto(reqCtx, applied.camera),
          lights: Array.isArray(applied.lights) ? applied.lights.map((l) => serializeLightDto(reqCtx, l)).filter(Boolean) : [],
          ...(applied.audit ? { audit: applied.audit } : {}),
        };
      } catch (err) {
        throw normalizeDomainError(err, reqCtx, 'E_LOOKDEV_OP', toolId);
      }
    },

    audit: async (reqCtx, contractOrPreset = null) => {
      const toolId = 'lookdev.audit';
      try {
        const rt = requireLookDevRuntime(toolId);
        const target = contractOrPreset === null || contractOrPreset === undefined || contractOrPreset === ''
          ? null
          : (typeof contractOrPreset === 'string' ? contractOrPreset.trim() : requireObject(contractOrPreset, 'contract', toolId));
        return rt.audit(target);
      } catch (err) {
        throw normalizeDomainError(err, reqCtx, 'E_LOOKDEV_OP', toolId);
      }
    },
  };

  return { video, lookdev };
}

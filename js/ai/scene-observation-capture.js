/**
 * Track 4.10A — Multi-view Observation Capture.
 * Reuses agent-inspect.js (renderer/camera/material/helper/VoicePreview restoration)
 * and ai-image-policy.js (strict signature + raw byte budget validation).
 * Never assigns userData.agentId and never mutates scene/selection/undo state.
 */
import { createInspectTools, analyzePanelPixelsRgba } from '../agent/agent-inspect.js';
import {
  validateImageDataUrl,
  MAX_CHAT_IMAGE_RAW_BYTES,
} from './ai-image-policy.js';

export const analyzePanelPixels = analyzePanelPixelsRgba;

const REFERENCE_ROLE_VIEW_MAP = Object.freeze({
  blueprint_front: Object.freeze({ eligible: true, az: 0, el: 0 }),
  blueprint_side_right: Object.freeze({ eligible: true, az: 90, el: 0 }),
  blueprint_side_left: Object.freeze({ eligible: true, az: -90, el: 0 }),
  blueprint_top: Object.freeze({ eligible: true, az: 0, el: 88 }),
  reference: Object.freeze({ eligible: true, az: 0, el: 4 }),
  sketch: Object.freeze({ eligible: true, az: 0, el: 4 }),
  material_swatch: Object.freeze({ eligible: false, reason: 'role_not_silhouette_comparable' }),
  viewport: Object.freeze({ eligible: false, reason: 'role_not_silhouette_comparable' }),
});

/**
 * Maps an attachment role to its silhouette comparison camera angle.
 * Explicitly returns eligible:false for material_swatch and viewport images.
 */
export function mapReferenceRoleToView(rawRole) {
  const role = String(rawRole ?? "reference").trim().toLowerCase();
  const entry = REFERENCE_ROLE_VIEW_MAP[role];
  if (!Object.hasOwn(REFERENCE_ROLE_VIEW_MAP, role)) return { role, eligible: false, reason: 'unknown_role' };
  return { role, ...entry };
}

function summarizeRenderSanity(panels) {
  const list = Array.isArray(panels) ? panels : [];
  const measured = list.filter((p) => p?.pixelStats);
  const blankPanelCount = measured.filter((p) => p.pixelStats.blankOrFlat).length;
  const blackPanelCount = measured.filter((p) => p.pixelStats.allBlack).length;
  return {
    panelCount: list.length,
    measuredPanelCount: measured.length,
    blankPanelCount,
    blackPanelCount,
    blankOrFlat: measured.length > 0 && blankPanelCount === measured.length,
    anyPanelBlank: blankPanelCount > 0,
    allPanelsValid: measured.length === 4 && list.length === 4 && blankPanelCount === 0,
  };
}

function buildReadOnlyInspectContext({ engine, sceneManager, app, signal }) {
  const root = sceneManager?.rootContainer || engine?.scene || null;
  const scan = () => {
    const out = [];
    if (!root || typeof root.traverse !== 'function') return out;
    root.traverse((obj) => {
      if (!obj || obj === root) return;
      if (obj.userData?.isHelper || obj.userData?.isGizmo || obj.userData?.isVoicePreview) return;
      if (obj.userData?.isSystemObject && (!obj.children || obj.children.length === 0)) return;
      out.push(obj);
    });
    return out;
  };
  return {
    app: app || { engine },
    sceneManager: sceneManager || null,
    execCtx: signal ? { signal } : null,
    assertActive() {
      if (signal?.aborted) {
        const err = new Error('Observation capture was cancelled.');
        err.code = signal?.reason?.code === 'E_TIMEOUT' ? 'E_TIMEOUT' : 'E_CANCELLED';
        throw err;
      }
    },
    scan,
    mesh(id) {
      const found = scan().find((o) => o?.isMesh && (o.userData?.agentId === id || o.userData?.id === id || o.uuid === id));
      if (!found) throw Object.assign(new Error(`Mesh '${id}' not found.`), { code: 'E_NOT_FOUND' });
      return found;
    },
  };
}

/**
 * Captures a 2x2 multi-angle observation sheet (plus optional role-aligned compare_ref
 * Silhouette IoU when an eligible reference image is supplied), validates binary signature
 * and byte budget, and returns reusable framingSpec for future Before/After alignment.
 */
export async function captureMultiViewObservation({
  engine,
  sceneManager = null,
  app = null,
  preset = 'overview_2x2',
  agentId = null,
  framing = null,
  referenceImage = null,
  width = 1024,
  height = 1024,
  maxRawBytes = 360_000,
  signal = null,
} = {}) {
  if (signal?.aborted) {
    return { ok: false, aborted: true, code: 'E_CANCELLED', reason: 'Observation capture was cancelled.' };
  }
  if (engine?._rendererReady === false || !engine?.renderer?.domElement || !engine?.scene || !engine?.camera || typeof document === 'undefined') {
    return { ok: false, aborted: false, code: 'E_UNAVAILABLE', reason: 'Viewport 3D chưa sẵn sàng để chụp ảnh đa góc.' };
  }

  const ctx = buildReadOnlyInspectContext({ engine, sceneManager, app, signal });
  const tools = createInspectTools(ctx);
  const clampedMaxBytes = Math.min(MAX_CHAT_IMAGE_RAW_BYTES, Math.max(32_000, Math.floor(Number(maxRawBytes) || 360_000)));
  const attempts = [
    { width, height, mimeType: 'image/jpeg', quality: 0.84 },
    { width: Math.min(width, 896), height: Math.min(height, 896), mimeType: 'image/jpeg', quality: 0.72 },
    { width: Math.min(width, 640), height: Math.min(height, 640), mimeType: 'image/jpeg', quality: 0.6 },
  ];

  let chosen = null;
  let validated = null;
  for (const attempt of attempts) {
    if (signal?.aborted) {
      return { ok: false, aborted: true, code: 'E_CANCELLED', reason: 'Observation capture was cancelled.' };
    }
    const sheet = await tools.inspectSheetInternal(
      { preset, agentId: agentId || undefined, width: attempt.width, height: attempt.height, includeDiagnostics: false },
      {
        includePanelPixelStats: true,
        mimeType: attempt.mimeType,
        quality: attempt.quality,
        framing,
        signal,
      },
    );
    const check = validateImageDataUrl(sheet.dataUrl, { maxImageBytes: clampedMaxBytes, requireSignature: true });
    if (check.ok) {
      chosen = sheet;
      validated = check;
      break;
    }
    // Keep last valid <= 1.5 MiB fallback only if smaller attempts also fail target
    const hardCheck = validateImageDataUrl(sheet.dataUrl, { maxImageBytes: MAX_CHAT_IMAGE_RAW_BYTES, requireSignature: true });
    if (hardCheck.ok) {
      chosen = sheet;
      validated = hardCheck;
    }
  }

  if (!chosen || !validated) {
    return { ok: false, aborted: false, code: 'E_IMAGE_TOO_LARGE', reason: 'Ảnh quan sát vượt quá giới hạn dung lượng cho phép.' };
  }

  let comparison = null;
  if (referenceImage?.dataUrl && !signal?.aborted) {
    const viewSpec = mapReferenceRoleToView(referenceImage.role);
    if (viewSpec.eligible) {
      try {
        const refSheet = await tools.inspectSheetInternal(
          {
            preset: 'compare_ref',
            agentId: agentId || undefined,
            refImage: referenceImage.dataUrl,
            refAzimuth: viewSpec.az,
            refElevation: viewSpec.el,
            width: 768,
            height: 768,
            includeDiagnostics: false,
          },
          {
            includePanelPixelStats: false,
            mimeType: 'image/jpeg',
            quality: 0.78,
            framing: chosen.framingSpec || framing,
            signal,
          },
        );
        if (refSheet?.comparison) {
          comparison = {
            ...refSheet.comparison,
            role: viewSpec.role,
            az: viewSpec.az,
            el: viewSpec.el,
          };
        }
      } catch (err) {
        if (signal?.aborted || err?.code === 'E_CANCELLED' || err?.code === 'E_TIMEOUT') {
          return { ok: false, aborted: true, code: err?.code || 'E_CANCELLED', reason: err?.message || 'Cancelled' };
        }
        comparison = null;
      }
    }
  }

  return {
    ok: true,
    aborted: false,
    dataUrl: chosen.dataUrl,
    mimeType: validated.mimeType,
    byteLength: validated.byteLength,
    width: chosen.width,
    height: chosen.height,
    preset: chosen.preset,
    panels: chosen.panels,
    renderSanity: summarizeRenderSanity(chosen.panels),
    framingSpec: chosen.framingSpec || null,
    comparison,
  };
}

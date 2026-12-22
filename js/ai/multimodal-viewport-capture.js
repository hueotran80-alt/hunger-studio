/**
 * Track 4.9A Active 3D Viewport Capture & Scene Reference Plane Extraction.
 * Reuses Studio's active pane/camera/DPR context cleanly, hides helpers/gizmos/grid,
 * renders ONLY engine.scene (never VoicePreview ghosts or ViewHelper), and restores exact state.
 */
import {
  normalizeVisualElement,
  normalizeImageFile,
} from './multimodal-intake.js';
import {
  sanitizeUntrustedLabel,
  validateImageDataUrl,
} from './ai-image-policy.js';

function createTempCanvas(width, height) {
  if (typeof document === 'undefined') return null;
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(width));
  canvas.height = Math.max(1, Math.round(height));
  return canvas;
}

function disposeTempCanvas(canvas) {
  if (!canvas) return;
  try { canvas.width = 0; canvas.height = 0; } catch (_) {}
}

/**
 * Captures the active 3D viewport pane cleanly:
 *  - Uses active pane camera & aspect (handles split/quad multi-viewport and DPR accurately)
 *  - Hides helpers, gizmos, transformControls, selectionBox & grid temporarily
 *  - Renders ONLY engine.scene (never engine.voicePreviewScene ghosts or ViewHelper!)
 *  - Restores exact prior visibility, camera aspect, renderer state and schedules live re-render in finally.
 */
const STUDIO_OVERLAY_HELPER_NAMES = new Set([
  'Blender_3D_Cursor',
  'Blender_Measure_Helper',
  'EditMode_GizmoProxy',
  'Selection_Helpers',
  'ModalTransform_Helpers',
]);

function makeRectVec4() {
  return {
    x: 0, y: 0, z: 0, w: 0,
    copy(src) {
      if (src) {
        this.x = src.x ?? 0;
        this.y = src.y ?? 0;
        this.z = src.z ?? 0;
        this.w = src.w ?? 0;
      }
      return this;
    },
    set(x, y, z, w) {
      this.x = x; this.y = y; this.z = z; this.w = w;
      return this;
    },
  };
}

export function captureActiveViewportImage({ engine, cameraManager = null, maxDim = 1280, maxDataUrlBytes = 420_000 } = {}) {
  if (!engine?.renderer?.domElement || engine._rendererReady === false || !engine.scene || !engine.camera) {
    throw Object.assign(new Error('Viewport 3D chưa sẵn sàng để chụp ảnh.'), { code: 'E_UNAVAILABLE' });
  }
  const renderer = engine.renderer;
  const activePane = engine.activeViewportPane || engine.areaManager?.getActivePane?.() || null;
  let cam = activePane?.camera || engine.camera;
  if (activePane?.sceneCameraObj && cameraManager?.getCameraEntry) {
    cam = cameraManager.getCameraEntry(activePane.sceneCameraObj)?.camera || cam;
  } else if (cameraManager?.lookingThrough && cameraManager?.getCameraEntry) {
    cam = cameraManager.getCameraEntry(cameraManager.lookingThrough)?.camera || cam;
  }

  const paneRect = activePane?.viewportEl?.getBoundingClientRect?.() || null;
  const domEl = renderer.domElement;
  const cssW = Math.max(1, Math.round(paneRect?.width || domEl.clientWidth || domEl.width || 640));
  const cssH = Math.max(1, Math.round(paneRect?.height || domEl.clientHeight || domEl.height || 480));
  const dpr = typeof renderer.getPixelRatio === 'function'
    ? renderer.getPixelRatio()
    : (typeof window !== 'undefined' ? (window.devicePixelRatio || 1) : 1);

  const savedVis = new Map();
  const hideNode = (n) => {
    if (!n || savedVis.has(n)) return;
    savedVis.set(n, n.visible);
    n.visible = false;
  };
  const prevAspect = typeof cam.aspect === 'number' ? cam.aspect : null;
  const prevAutoClear = renderer.autoClear;
  const prevScissorTest = typeof renderer.getScissorTest === 'function' ? renderer.getScissorTest() : false;
  const prevRenderTarget = typeof renderer.getRenderTarget === 'function' ? renderer.getRenderTarget() : null;
  const prevViewport = makeRectVec4();
  const hasPrevViewport = typeof renderer.getViewport === 'function';
  if (hasPrevViewport) renderer.getViewport(prevViewport);
  const prevScissor = makeRectVec4();
  const hasPrevScissor = typeof renderer.getScissor === 'function';
  if (hasPrevScissor) renderer.getScissor(prevScissor);
  const fullW = domEl.clientWidth || Math.round(domEl.width / Math.max(1, dpr)) || cssW;
  const fullH = domEl.clientHeight || Math.round(domEl.height / Math.max(1, dpr)) || cssH;

  try {
    engine.scene.traverse?.((node) => {
      if (
        node.userData?.isHelper
        || node.userData?.isLightHelper
        || node.userData?.isGizmo
        || node.userData?.isVoicePreview
        || node.userData?.isCursor3D
        || STUDIO_OVERLAY_HELPER_NAMES.has(String(node.name || ''))
        || /(?:Helper|Gizmo|Grid|Axes|Outline|Beacon)/i.test(String(node.type || ''))
      ) {
        hideNode(node);
      }
    });
    hideNode(engine.grid);
    hideNode(engine.gridHelper);
    hideNode(engine.selectionBox);
    hideNode(engine.transformControls);
    hideNode(engine.cursor3d);
    engine.scene.updateMatrixWorld?.(true);

    if (prevAspect !== null) {
      cam.aspect = cssW / cssH;
      cam.updateProjectionMatrix?.();
    }
    renderer.setRenderTarget?.(null);
    renderer.setScissorTest?.(false);
    renderer.setViewport?.(0, 0, Math.max(1, fullW), Math.max(1, fullH));
    renderer.autoClear = true;
    renderer.clear?.(true, true, true);
    renderer.render(engine.scene, cam);

    const scale = Math.min(1, maxDim / Math.max(cssW * Math.min(dpr, 2), cssH * Math.min(dpr, 2), 1));
    const targetW = Math.max(64, Math.round(cssW * Math.min(dpr, 2) * scale));
    const targetH = Math.max(64, Math.round(cssH * Math.min(dpr, 2) * scale));
    const snapCanvas = createTempCanvas(targetW, targetH);
    const camPos = cam.position ? [cam.position.x, cam.position.y, cam.position.z] : [0, 0, 0];
    const camMeta = {
      camera: {
        type: cam.type || 'PerspectiveCamera',
        position: camPos.map((v) => Math.round((Number(v) || 0) * 100) / 100),
        paneId: activePane?.id || 'main',
        dpr: Number(dpr) || 1,
      },
    };
    if (!snapCanvas) {
      if (typeof domEl.toDataURL === 'function') {
        const fallbackUrl = String(domEl.toDataURL('image/png') || '');
        const checked = validateImageDataUrl(fallbackUrl, { requireSignature: true });
        if (checked.ok) {
          return {
            id: `img_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
            name: `viewport_${activePane?.id || 'main'}.png`,
            type: checked.mimeType,
            role: 'viewport',
            source: 'viewport_capture',
            width: targetW,
            height: targetH,
            size: checked.byteLength,
            byteLength: checked.byteLength,
            dataUrlBytes: fallbackUrl.length,
            dataUrl: fallbackUrl,
            hasAlpha: false,
            avgLuminance: 0.5,
            palette: [],
            ...camMeta,
          };
        }
      }
      throw Object.assign(new Error('Không tạo được canvas chụp viewport.'), { code: 'E_UNSUPPORTED' });
    }
    try {
      const ctx = snapCanvas.getContext('2d');
      ctx.drawImage(domEl, 0, 0, domEl.width, domEl.height, 0, 0, targetW, targetH);
      return normalizeVisualElement(snapCanvas, {
        name: `viewport_${activePane?.id || 'main'}.jpg`,
        role: 'viewport',
        source: 'viewport_capture',
        maxDim,
        maxDataUrlBytes,
        extraMeta: camMeta,
      });
    } finally {
      disposeTempCanvas(snapCanvas);
    }
  } finally {
    for (const [node, vis] of savedVis.entries()) {
      try { node.visible = vis; } catch (_) {}
    }
    if (prevAspect !== null) {
      cam.aspect = prevAspect;
      cam.updateProjectionMatrix?.();
    }
    renderer.autoClear = prevAutoClear;
    renderer.setRenderTarget?.(prevRenderTarget);
    if (hasPrevViewport) renderer.setViewport?.(prevViewport.x, prevViewport.y, prevViewport.z, prevViewport.w);
    if (hasPrevScissor) renderer.setScissor?.(prevScissor.x, prevScissor.y, prevScissor.z, prevScissor.w);
    renderer.setScissorTest?.(prevScissorTest);
    try { engine.requestRender?.(); } catch (_) {}
  }
}

export function listSceneReferencePlanes(sceneManager) {
  if (!sceneManager?.objects?.values) return [];
  const out = [];
  for (const obj of sceneManager.objects.values()) {
    if (!obj || obj.userData?.isImageObject !== true) continue;
    out.push({
      id: obj.userData.id || obj.uuid || obj.name || `ref_${out.length}`,
      mesh: obj,
      agentId: obj.userData.agentId || null,
      name: sanitizeUntrustedLabel(obj.name || 'Ref_Image', 48),
      mode: obj.userData.imageMode || 'reference',
      align: obj.userData.align || 'view',
      width: obj.userData.baseWidth || 4,
      aspect: obj.userData.aspect || 1,
    });
  }
  return out;
}

export async function extractSceneReferenceImage(mesh, { role = null, maxDim = 1280, maxDataUrlBytes = 420_000 } = {}) {
  if (!mesh || mesh.userData?.isImageObject !== true) {
    throw Object.assign(new Error('Đối tượng được chọn không phải Reference Image Plane.'), { code: 'E_INVALID_ARG' });
  }
  const align = String(mesh.userData.align || 'view');
  const inferredRole = role || (
    align === 'front' ? 'blueprint_front'
      : (align === 'left' ? 'blueprint_side_left'
        : (align === 'right' ? 'blueprint_side_right'
          : (align === 'top' ? 'blueprint_top' : 'reference')))
  );
  const texImg = mesh.material?.map?.image || null;
  const extraMeta = { sceneObjectId: mesh.userData.agentId || null, sceneAlign: align };
  if (texImg && (texImg.width || texImg.naturalWidth)) {
    return normalizeVisualElement(texImg, {
      name: mesh.userData.fileName || `${mesh.name || 'ref_plane'}.png`,
      role: inferredRole,
      source: 'scene_ref_plane',
      maxDim,
      maxDataUrlBytes,
      extraMeta,
    });
  }
  const rawSrc = String(mesh.userData.imageSrc || '').trim();
  const checked = validateImageDataUrl(rawSrc, { requireSignature: true });
  if (!checked.ok) {
    throw Object.assign(new Error('Reference Image Plane không có dữ liệu ảnh cục bộ hợp lệ để trích xuất.'), { code: checked.code });
  }
  const blob = new Blob([checked.bytes], { type: checked.mimeType });
  blob.name = mesh.userData.fileName || `${mesh.name || 'ref_plane'}.png`;
  try {
    return await normalizeImageFile(blob, {
      role: inferredRole,
      source: 'scene_ref_plane',
      maxDim,
      maxDataUrlBytes,
      extraMeta,
    });
  } catch (err) {
    if (err?.code !== 'E_UNSUPPORTED' && typeof document !== 'undefined') throw err;
    return {
      id: `img_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      name: sanitizeUntrustedLabel(blob.name, 64),
      type: checked.mimeType,
      role: inferredRole,
      source: 'scene_ref_plane',
      width: Number(mesh.userData.pixelWidth) || 64,
      height: Number(mesh.userData.pixelHeight) || 64,
      size: checked.byteLength,
      byteLength: checked.byteLength,
      dataUrlBytes: rawSrc.length,
      dataUrl: rawSrc,
      hasAlpha: checked.mimeType === 'image/png' || checked.mimeType === 'image/webp',
      avgLuminance: 0.5,
      palette: [],
      ...extraMeta,
    };
  }
}

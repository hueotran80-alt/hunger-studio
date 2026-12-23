import * as THREE from 'three';
import { AgentError, assertArg } from './agent-core.js';
import { MatCapStudio } from '../core/matcap-studio.js';
import { diagnoseGeometry } from '../core/geometry/sculpt-mesh-diagnostics.js';
import { computeSilhouetteDiffMetrics } from '../core/geometry/silhouette-diff.js';

export { computeSilhouetteDiffMetrics };

/**
 * Pure per-panel RGBA pixel sanity analyzer (runs on raw rendered panel pixels
 * BEFORE header chrome/borders are drawn, with helpers and VoicePreview hidden).
 */
export function analyzePanelPixelsRgba(rgba, width, height) {
  const w = Math.max(0, Math.floor(Number(width) || 0));
  const h = Math.max(0, Math.floor(Number(height) || 0));
  const total = w * h;
  if (!rgba || total === 0 || rgba.length < total * 4) {
    return {
      width: w, height: h, meanLuma: 0, lumaStdDev: 0, nonBgRatio: 0,
      allBlack: true, blankOrFlat: true,
    };
  }
  // Sample 4 corners as reference panel background color
  const cornerIdx = [0, (w - 1) * 4, ((h - 1) * w) * 4, (total - 1) * 4];
  let bgR = 0, bgG = 0, bgB = 0;
  for (const ci of cornerIdx) {
    bgR += rgba[ci] || 0;
    bgG += rgba[ci + 1] || 0;
    bgB += rgba[ci + 2] || 0;
  }
  bgR *= 0.25; bgG *= 0.25; bgB *= 0.25;

  // Stride sampling for very large panels while keeping small panels exact
  const stride = total > 65536 ? Math.max(1, Math.floor(total / 32768)) : 1;
  let count = 0;
  let sumL = 0;
  let sumL2 = 0;
  let nonBg = 0;
  for (let p = 0; p < total; p += stride) {
    const off = p * 4;
    const r = rgba[off];
    const g = rgba[off + 1];
    const b = rgba[off + 2];
    const luma = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    sumL += luma;
    sumL2 += luma * luma;
    const diff = Math.abs(r - bgR) + Math.abs(g - bgG) + Math.abs(b - bgB);
    if (diff > 24) nonBg += 1;
    count += 1;
  }
  const meanLuma = count > 0 ? sumL / count : 0;
  const variance = count > 0 ? Math.max(0, (sumL2 / count) - meanLuma * meanLuma) : 0;
  const lumaStdDev = Math.sqrt(variance);
  const nonBgRatio = count > 0 ? nonBg / count : 0;
  const allBlack = meanLuma < 2.5 && lumaStdDev < 1.5;
  const blankOrFlat = allBlack || (lumaStdDev < 2.0 && nonBgRatio < 0.005);
  return {
    width: w,
    height: h,
    meanLuma: Number(meanLuma.toFixed(2)),
    lumaStdDev: Number(lumaStdDev.toFixed(2)),
    nonBgRatio: Number(nonBgRatio.toFixed(4)),
    allBlack,
    blankOrFlat,
  };
}

const ALLOWED_IMAGE_DATA_URL_RE = /^data:image\/[a-zA-Z0-9.+-]+(?:;charset=[a-zA-Z0-9-]+)?(?:;base64)?,/i;
function assertAllowedImageUrl(rawUrl) {
  const trimmed = typeof rawUrl === 'string' ? rawUrl.trim() : '';
  if (!trimmed) {
    throw new AgentError('E_INVALID_ARG', 'Image URL is required.');
  }
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) {
    throw new AgentError('E_PERMISSION', 'Image URL contains disallowed control characters.');
  }
  if (/^data:/i.test(trimmed)) {
    if (!ALLOWED_IMAGE_DATA_URL_RE.test(trimmed)) {
      throw new AgentError('E_PERMISSION', 'Only image data URLs (data:image/...) are permitted.');
    }
    return trimmed;
  }
  const locHref = typeof globalThis.location?.href === 'string' ? globalThis.location.href : '';
  if (!locHref) throw new AgentError('E_PERMISSION', 'Cannot verify image origin without a document URL.');
  let parsed;
  try {
    parsed = new URL(trimmed, locHref);
  } catch {
    throw new AgentError('E_INVALID_ARG', 'Invalid image URL.');
  }
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.origin !== new URL(locHref).origin || parsed.username || parsed.password) {
    throw new AgentError('E_PERMISSION', 'Only same-origin image URLs or data:image URLs are permitted.');
  }
  return parsed.href;
}

export function loadImageElement(url, signal) {
  return new Promise((resolve, reject) => {
    let safeUrl;
    try {
      safeUrl = assertAllowedImageUrl(url);
    } catch (err) {
      reject(err);
      return;
    }
    if (typeof Image === 'undefined') {
      reject(new AgentError('E_UNSUPPORTED', 'Image loading requires a browser DOM environment.'));
      return;
    }
    const img = new Image();
    img.crossOrigin = 'anonymous';
    let objectUrl = null;
    const cleanup = () => {
      if (objectUrl) URL.revokeObjectURL(objectUrl);
      img.onload = img.onerror = null;
      signal?.removeEventListener('abort', abort);
    };
    const abort = () => {
      cleanup();
      img.removeAttribute?.('src');
      const reason = signal?.reason;
      if (reason instanceof AgentError) {
        reject(reason);
      } else {
        const code = reason?.code === 'E_TIMEOUT' ? 'E_TIMEOUT' : 'E_CANCELLED';
        reject(new AgentError(code, reason?.message || 'Image loading was cancelled.'));
      }
    };
    if (signal?.aborted) return abort();
    signal?.addEventListener('abort', abort, { once: true });
    img.onload = () => { cleanup(); resolve(img); };
    img.onerror = () => { cleanup(); reject(new AgentError('E_NOT_FOUND', 'Failed to decode reference image.')); };
    if (/^data:/i.test(safeUrl)) {
      img.src = safeUrl;
      return;
    }
    // Image.src follows redirects automatically. Resolve against the page, not a document base tag.
    fetch(safeUrl, { mode: 'same-origin', redirect: 'error', signal })
      .then(response => {
        if (!response.ok) throw new AgentError('E_NOT_FOUND', 'Image request failed.');
        return response.blob();
      })
      .then(blob => {
        if (signal?.aborted) return;
        objectUrl = URL.createObjectURL(blob);
        img.src = objectUrl;
      })
      .catch(err => {
        cleanup();
        if (!signal?.aborted) reject(err instanceof AgentError ? err : new AgentError('E_NOT_FOUND', 'Image request failed.'));
      });
  });
}

function computeTargetsWorldSphere(objects) {
  const box = new THREE.Box3();
  const tmpBox = new THREE.Box3();
  for (const obj of objects) {
    if (!obj) continue;
    obj.updateMatrixWorld(true);
    tmpBox.setFromObject(obj);
    if (!tmpBox.isEmpty()) box.union(tmpBox);
  }
  if (box.isEmpty()) {
    return { center: new THREE.Vector3(0, 0, 0), radius: 1.0, box };
  }
  const center = box.getCenter(new THREE.Vector3());
  const sphere = box.getBoundingSphere(new THREE.Sphere());
  return { center, radius: Math.max(0.05, sphere.radius), box };
}

const overlayNames = new Set([
  'Floor_Grid', 'Selection_Helpers', 'ModalTransform_Helpers',
  'Blender_3D_Cursor', 'Blender_Measure_Helper', 'EditMode_GizmoProxy',
  'Camera.Frustum', 'Sculpt_Brush_Cursor'
]);

function isCaptureStage(obj) {
  return Boolean(obj.userData?.isRenderableStage) ||
    obj.name === 'Studio_Cyclorama_Backdrop' ||
    obj.name === 'Procedural_Sky_Dome';
}

export function isCaptureOverlay(obj) {
  return overlayNames.has(obj.name) ||
    /^VoicePreview/i.test(obj.name || '') ||
    obj.isTransformControls ||
    obj.type === 'TransformControlsGizmo' ||
    obj.type === 'TransformControlsPlane' ||
    /Helper$/.test(obj.type || '') ||
    (!isCaptureStage(obj) &&
      obj.name !== 'Scene_Collection' &&
      obj.userData &&
      (obj.userData.isHelper ||
        obj.userData.isGizmo ||
        obj.userData.isVoicePreview ||
        obj.userData.isCameraPart ||
        obj.userData.isLightHelper ||
        (obj.userData.isSystemObject && (!obj.children || obj.children.length === 0))));
}

export function createInspectTools(ctx) {
  const sm = ctx.sceneManager;
  let fallbackMatcap = null;
  const getMatcapStudio = () => {
    if (ctx.app?.matcapStudio) return ctx.app.matcapStudio;
    if (typeof window !== 'undefined' && window.matcapStudio) return window.matcapStudio;
    if (!fallbackMatcap) fallbackMatcap = new MatCapStudio({});
    return fallbackMatcap;
  };

  const renderSheet = async (options = {}, internalConfig = null) => {
    assertArg(options === undefined || options === null || (typeof options === 'object' && !Array.isArray(options)), 'options must be an object.');
    const opts = options || {};
    const allowInternal = Boolean(internalConfig?.allowInternalPresets);
    const includePanelPixelStats = Boolean(internalConfig?.includePanelPixelStats);
    const mimeType = internalConfig?.mimeType === 'image/jpeg' || internalConfig?.mimeType === 'image/webp'
      ? internalConfig.mimeType
      : 'image/png';
    const quality = Number.isFinite(internalConfig?.quality) ? Math.max(0.4, Math.min(0.95, internalConfig.quality)) : 0.84;
    const signal = internalConfig?.signal || ctx.execCtx?.signal || null;
    const checkCancelled = () => {
      if (signal?.aborted) {
        const reason = signal.reason;
        if (reason instanceof AgentError) throw reason;
        const code = reason?.code === 'E_TIMEOUT' ? 'E_TIMEOUT' : 'E_CANCELLED';
        throw new AgentError(code, reason?.message || 'Inspection was cancelled.');
      }
      ctx.assertActive?.();
    };
    checkCancelled();

    const preset = String(opts.preset || 'sculpt_qa').trim().toLowerCase();
    const validPresets = allowInternal
      ? ['sculpt_qa', 'closeup', 'turnaround', 'compare_ref', 'overview_2x2']
      : ['sculpt_qa', 'closeup', 'turnaround', 'compare_ref'];
    assertArg(validPresets.includes(preset), `Unknown inspectSheet preset '${preset}'. Use sculpt_qa, closeup, turnaround, or compare_ref.`);

    const engine = ctx.app?.engine;
    const renderer = engine?.renderer;
    const scene = engine?.scene;
    const camera = engine?.camera;
    if (engine?._rendererReady === false || !renderer || !scene || !camera) {
      throw new AgentError('E_UNSUPPORTED', 'Live renderer, scene, and camera are required for observe.inspectSheet.');
    }
    if (typeof document === 'undefined') {
      throw new AgentError('E_UNSUPPORTED', 'DOM canvas is required for observe.inspectSheet.');
    }

    let targetMesh = null;
    // Load async reference image BEFORE snapshotting or mutating viewport state
    // so abort/error or user camera movement during image download is never overwritten.
    let refImg = null;
    let refAz = 0;
    let refEl = 4;
    if (preset === 'compare_ref') {
      const refUrl = String(opts.refImage || opts.refImageUrl || '').trim();
      assertArg(refUrl.length > 0, 'refImage (data URL or same-origin URL) is required for compare_ref preset.');
      refAz = Number(opts.refAzimuth ?? 0);
      refEl = Number(opts.refElevation ?? 4);
      refImg = await loadImageElement(refUrl, signal);
      checkCancelled();
    }

    let frameObjects = [];
    if (opts.agentId) {
      // ctx.mesh assigns IDs while scanning unrelated objects. Inspection must be read-only.
      targetMesh = typeof ctx.ids?.get === 'function' ? ctx.ids.get(opts.agentId) : ctx.mesh(opts.agentId);
      if (!targetMesh?.isMesh || !ctx.scan().includes(targetMesh)) {
        throw new AgentError('E_NOT_FOUND', 'Inspection target is not a mesh in the current scene.');
      }
      frameObjects = [targetMesh];
    } else {
      frameObjects = ctx.scan().filter((o) => {
        if (!o.isMesh || isCaptureStage(o)) return false;
        for (let p = o; p; p = p.parent) {
          if (!p.visible || isCaptureOverlay(p)) return false;
        }
        return true;
      });
      if (frameObjects.length === 1) targetMesh = frameObjects[0];
      if (frameObjects.length === 0) {
        const selected = sm?.getSelectedObjects?.() || [];
        if (selected.length) {
          frameObjects = selected;
          if (selected[0]?.isMesh) targetMesh = selected[0];
        }
      }
    }

    const customFraming = internalConfig?.framing || null;
    const computedSphere = computeTargetsWorldSphere(frameObjects);
    const rootCenter = Array.isArray(customFraming?.center) && customFraming.center.length >= 3
      ? new THREE.Vector3(Number(customFraming.center[0]), Number(customFraming.center[1]), Number(customFraming.center[2]))
      : computedSphere.center;
    const rootRadius = Number.isFinite(customFraming?.radius) && customFraming.radius > 0
      ? Math.max(0.05, Number(customFraming.radius))
      : computedSphere.radius;
    const defaultFillRatio = Number.isFinite(customFraming?.fillRatio) ? customFraming.fillRatio : 0.84;

    // Build layout geometry
    const isSquare2x2 = preset === 'closeup' || preset === 'compare_ref' || preset === 'overview_2x2';
    const cols = isSquare2x2 ? 2 : 3;
    const rows = 2;
    const sheetW = Math.max(512, Math.min(2560, Math.round(Number(opts.width ?? (isSquare2x2 ? 1024 : 1536)))));
    const sheetH = Math.max(512, Math.min(2048, Math.round(Number(opts.height ?? 1024))));
    const pad = 8;
    const headerH = 26;
    const panelW = Math.floor((sheetW - pad * (cols + 1)) / cols);
    const panelH = Math.floor((sheetH - pad * (rows + 1)) / rows);
    const renderH = Math.max(64, panelH - headerH);

    // Save mutable studio, camera, and renderer state completely
    const savedCamPos = camera.position.clone();
    const savedCamQuat = camera.quaternion.clone();
    const savedCamFov = camera.fov;
    const savedCamNear = camera.near;
    const savedCamFar = camera.far;
    const savedCamAspect = typeof camera.aspect === 'number' ? camera.aspect : null;
    const captureFov = Number.isFinite(customFraming?.fov) && customFraming.fov > 0 && customFraming.fov < 180
      ? customFraming.fov : savedCamFov;
    const savedBackground = scene.background;
    const savedAutoClear = renderer.autoClear;
    const savedRenderTarget = typeof renderer.getRenderTarget === 'function' ? renderer.getRenderTarget() : undefined;
    const savedScissorTest = typeof renderer.getScissorTest === 'function' ? renderer.getScissorTest() : undefined;
    const savedViewport = new THREE.Vector4();
    const hasSavedViewport = typeof renderer.getViewport === 'function';
    if (hasSavedViewport) renderer.getViewport(savedViewport);
    const savedScissor = new THREE.Vector4();
    const hasSavedScissor = typeof renderer.getScissor === 'function';
    if (hasSavedScissor) renderer.getScissor(savedScissor);

    const hiddenHelpers = [];
    const sceneMeshes = [];
    const savedMaterials = new Map();

    scene.traverse((obj) => {
      if (!obj || !obj.visible) return;
      if (isCaptureOverlay(obj)) {
        hiddenHelpers.push([obj, obj.visible]);
      } else if (obj.isMesh && !isCaptureStage(obj)) {
        sceneMeshes.push(obj);
        savedMaterials.set(obj, obj.material);
      }
    });

    if (ctx.app?.sculptMode?.brushCursor && ctx.app.sculptMode.brushCursor.visible) {
      hiddenHelpers.push([ctx.app.sculptMode.brushCursor, true]);
    }

    const matcap = getMatcapStudio();
    const wireMat = new THREE.MeshBasicMaterial({
      color: 0x0b0e14,
      wireframe: true,
      transparent: true,
      opacity: 0.22,
      depthTest: true,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -1,
      polygonOffsetUnits: -1
    });
    const silhouetteMat = new THREE.MeshBasicMaterial({ color: 0xffffff });

    const disposableCanvases = [];
    let outCanvas, tmpPanelCanvas, ctx2d, tmpCtx, dataUrl;

    const placeCameraAt = (focusCenter, focusRadius, azimDeg, elevDeg, fillRatio = 0.84) => {
      const dom = renderer.domElement;
      const domW = Math.max(1, dom.width);
      const domH = Math.max(1, dom.height);
      const panelAspect = panelW / renderH;
      const cropH = Math.min(domH, Math.round(domW / panelAspect));
      const cropW = Math.round(cropH * panelAspect);
      const cropX = Math.floor((domW - cropW) * 0.5);
      const cropY = Math.floor((domH - cropH) * 0.5);

      const fovRad = THREE.MathUtils.degToRad(camera.fov || 45);
      const tanHalfY = Math.tan(fovRad * 0.5);
      const effHalfY = Math.atan(tanHalfY * (cropH / domH));
      const effHalfX = Math.atan(tanHalfY * (cropW / domH));
      const limitHalf = Math.max(0.05, Math.min(effHalfX, effHalfY));
      const dist = (focusRadius / Math.sin(limitHalf)) / Math.max(0.25, Math.min(0.98, fillRatio));

      const az = THREE.MathUtils.degToRad(azimDeg);
      const el = THREE.MathUtils.degToRad(elevDeg);
      const cosEl = Math.cos(el);
      const dir = new THREE.Vector3(
        Math.sin(az) * cosEl,
        Math.sin(el),
        Math.cos(az) * cosEl
      ).normalize();

      camera.near = Math.max(0.002, dist * 0.02);
      camera.far = Math.max(200, dist * 12);
      camera.position.copy(focusCenter).addScaledVector(dir, dist);
      camera.lookAt(focusCenter);
      camera.updateProjectionMatrix();
      camera.updateMatrixWorld(true);
      return { cropX, cropY, cropW, cropH };
    };

    const setRenderStyle = (mode) => {
      if (mode === 'shaded') {
        for (const obj of sceneMeshes) {
          obj.material = savedMaterials.get(obj);
        }
        scene.background = savedBackground || new THREE.Color('#1c2029');
      } else if (mode === 'clay' || mode === 'red-wax' || mode === 'normal') {
        const mcMat = matcap.getMaterial(mode === 'clay' ? 'blender-solid' : mode);
        for (const obj of sceneMeshes) {
          obj.material = mcMat;
        }
        scene.background = new THREE.Color(mode === 'normal' ? '#131622' : '#1b1f27');
      } else if (mode === 'silhouette') {
        for (const obj of sceneMeshes) {
          obj.material = silhouetteMat;
        }
        scene.background = new THREE.Color('#07090d');
      }
    };

    const renderPanelToCanvas = (spec, slotIdx) => {
      checkCancelled();
      const col = slotIdx % cols;
      const row = Math.floor(slotIdx / cols);
      const px = pad + col * (panelW + pad);
      const py = pad + row * (panelH + pad);

      // Panel chrome
      ctx2d.fillStyle = '#181c24';
      ctx2d.fillRect(px, py, panelW, panelH);
      ctx2d.strokeStyle = '#2a3140';
      ctx2d.lineWidth = 1;
      ctx2d.strokeRect(px + 0.5, py + 0.5, panelW - 1, panelH - 1);

      const crop = placeCameraAt(
        spec.center || rootCenter,
        spec.radius || rootRadius,
        spec.az ?? 0,
        spec.el ?? 0,
        spec.fillRatio ?? defaultFillRatio
      );

      const domEl = renderer.domElement;
      const dpr = typeof renderer.getPixelRatio === 'function' ? Math.max(1, renderer.getPixelRatio()) : 1;
      const fullCssW = Math.max(1, domEl.clientWidth || Math.round((domEl.width || 640) / dpr));
      const fullCssH = Math.max(1, domEl.clientHeight || Math.round((domEl.height || 480) / dpr));
      renderer.setRenderTarget?.(null);
      if (typeof renderer.setScissorTest === 'function') renderer.setScissorTest(false);
      if (typeof renderer.setViewport === 'function') renderer.setViewport(0, 0, fullCssW, fullCssH);
      if (typeof camera.aspect === 'number') {
        camera.aspect = fullCssW / fullCssH;
        camera.updateProjectionMatrix();
      }

      if (spec.style === 'normal_wire') {
        setRenderStyle('normal');
        renderer.autoClear = true;
        renderer.render(scene, camera);
        renderer.autoClear = false;
        const prevBg = scene.background;
        scene.background = null;
        for (const obj of sceneMeshes) obj.material = wireMat;
        renderer.render(scene, camera);
        scene.background = prevBg;
        renderer.autoClear = savedAutoClear;
      } else {
        setRenderStyle(spec.style || 'shaded');
        renderer.autoClear = true;
        renderer.render(scene, camera);
      }
      checkCancelled();

      tmpCtx.clearRect(0, 0, panelW, renderH);
      tmpCtx.drawImage(
        renderer.domElement,
        crop.cropX, crop.cropY, crop.cropW, crop.cropH,
        0, 0, panelW, renderH
      );
      let pixelStats = null;
      if (includePanelPixelStats && typeof tmpCtx.getImageData === 'function') {
        const raw = tmpCtx.getImageData(0, 0, panelW, renderH);
        pixelStats = analyzePanelPixelsRgba(raw?.data, panelW, renderH);
      }
      ctx2d.drawImage(tmpPanelCanvas, px, py + headerH);

      // Header bar + label
      ctx2d.fillStyle = '#1e2430';
      ctx2d.fillRect(px + 1, py + 1, panelW - 2, headerH - 1);
      ctx2d.fillStyle = spec.badgeColor || '#e2e8f0';
      ctx2d.font = '600 12px ui-monospace, SFMono-Regular, Menlo, monospace';
      ctx2d.textBaseline = 'middle';
      ctx2d.fillText(spec.label, px + 10, py + headerH * 0.5 + 0.5);

      return {
        label: spec.label,
        style: spec.style,
        az: spec.az ?? 0,
        el: spec.el ?? 0,
        ...(pixelStats ? { pixelStats } : {}),
      };
    };

    const drawCustomCanvasPanel = (srcCanvas, label, slotIdx, badgeColor = '#e2e8f0') => {
      const col = slotIdx % cols;
      const row = Math.floor(slotIdx / cols);
      const px = pad + col * (panelW + pad);
      const py = pad + row * (panelH + pad);
      ctx2d.fillStyle = '#181c24';
      ctx2d.fillRect(px, py, panelW, panelH);
      ctx2d.strokeStyle = '#2a3140';
      ctx2d.lineWidth = 1;
      ctx2d.strokeRect(px + 0.5, py + 0.5, panelW - 1, panelH - 1);
      ctx2d.drawImage(srcCanvas, px, py + headerH, panelW, renderH);
      ctx2d.fillStyle = '#1e2430';
      ctx2d.fillRect(px + 1, py + 1, panelW - 2, headerH - 1);
      ctx2d.fillStyle = badgeColor;
      ctx2d.font = '600 12px ui-monospace, SFMono-Regular, Menlo, monospace';
      ctx2d.textBaseline = 'middle';
      ctx2d.fillText(label, px + 10, py + headerH * 0.5 + 0.5);
    };

    const panelsMeta = [];
    let comparison = null;

    try {
      outCanvas = document.createElement('canvas');
      disposableCanvases.push(outCanvas);
      outCanvas.width = sheetW;
      outCanvas.height = sheetH;
      ctx2d = outCanvas.getContext('2d');
      if (!ctx2d) throw new AgentError('E_UNSUPPORTED', 'Sheet canvas unavailable.');
      ctx2d.fillStyle = '#0f1218';
      ctx2d.fillRect(0, 0, sheetW, sheetH);
      tmpPanelCanvas = document.createElement('canvas');
      disposableCanvases.push(tmpPanelCanvas);
      tmpPanelCanvas.width = panelW;
      tmpPanelCanvas.height = renderH;
      tmpCtx = tmpPanelCanvas.getContext('2d', { willReadFrequently: true });
      if (!tmpCtx) throw new AgentError('E_UNSUPPORTED', 'Panel canvas unavailable.');
      for (const [obj] of hiddenHelpers) obj.visible = false;
      camera.fov = captureFov;
      scene.updateMatrixWorld(true);
      engine.markShadowDirty?.();

      if (preset === 'sculpt_qa') {
        const defaultStyle = String(opts.shading || 'shaded').toLowerCase();
        const clayStyle = defaultStyle === 'red-wax' ? 'red-wax' : 'clay';
        const specs = [
          { label: '1. FRONT (0°)', az: 0, el: 6, style: defaultStyle },
          { label: '2. HERO 3/4 (-32°, +14°)', az: -32, el: 14, style: defaultStyle },
          { label: '3. PROFILE (-90°)', az: -90, el: 6, style: defaultStyle },
          { label: '4. BACK (180°)', az: 180, el: 8, style: defaultStyle },
          { label: '5. CLAY MATCAP (-25°, +12°)', az: -25, el: 12, style: clayStyle, badgeColor: '#f6ad55' },
          { label: '6. NORMAL + WIREFRAME (+25°)', az: 25, el: 10, style: 'normal_wire', badgeColor: '#7dd3fc' }
        ];
        for (let i = 0; i < specs.length; i++) {
          panelsMeta.push(renderPanelToCanvas(specs[i], i));
        }
      } else if (preset === 'overview_2x2') {
        const sh = String(opts.shading || 'shaded').toLowerCase();
        const safeSh = ['shaded', 'clay', 'red-wax', 'normal', 'normal_wire'].includes(sh) ? sh : 'shaded';
        const angles = Array.isArray(customFraming?.panels) && customFraming.panels.length === 4
          ? customFraming.panels
          : [
              { label: '1. HERO 3/4 (-32°, +18°)', az: -32, el: 18 },
              { label: '2. FRONT (0°, +6°)', az: 0, el: 6 },
              { label: '3. SIDE (+90°, +8°)', az: 90, el: 8 },
              { label: '4. TOP 3/4 (+35°, +46°)', az: 35, el: 46 },
            ];
        for (let i = 0; i < angles.length; i++) {
          panelsMeta.push(renderPanelToCanvas({ ...angles[i], style: angles[i].style || safeSh }, i));
        }
      } else if (preset === 'turnaround') {
        const sh = String(opts.shading || 'shaded').toLowerCase();
        const safeSh = ['shaded', 'clay', 'red-wax', 'normal', 'normal_wire'].includes(sh) ? sh : 'shaded';
        const angles = [
          { label: '1. FRONT (0°)', az: 0, el: 6 },
          { label: '2. FRONT-LEFT (-45°)', az: -45, el: 10 },
          { label: '3. LEFT PROFILE (-90°)', az: -90, el: 6 },
          { label: '4. BACK (180°)', az: 180, el: 8 },
          { label: '5. RIGHT PROFILE (+90°)', az: 90, el: 6 },
          { label: '6. TOP 3/4 (+30°, +42°)', az: 30, el: 42 }
        ];
        for (let i = 0; i < angles.length; i++) {
          panelsMeta.push(renderPanelToCanvas({ ...angles[i], style: safeSh }, i));
        }
      } else if (preset === 'closeup') {
        const targets = Array.isArray(opts.targets) && opts.targets.length > 0
          ? opts.targets.slice(0, 2)
          : [{ name: 'Center', center: [rootCenter.x, rootCenter.y, rootCenter.z], radius: rootRadius * 0.45, azimuth: -18, elevation: 10 }];
        let slot = 0;
        for (const t of targets) {
          const tc = Array.isArray(t.center) && t.center.length >= 3
            ? new THREE.Vector3(Number(t.center[0]), Number(t.center[1]), Number(t.center[2]))
            : rootCenter;
          const tr = Math.max(0.02, Number(t.radius ?? rootRadius * 0.35));
          const az = Number(t.azimuth ?? -18);
          const el = Number(t.elevation ?? 10);
          const tag = String(t.name || `Target_${slot + 1}`);
          panelsMeta.push(renderPanelToCanvas({ label: `${tag} — SHADED`, center: tc, radius: tr, az, el, style: 'shaded', fillRatio: 0.88 }, slot++));
          panelsMeta.push(renderPanelToCanvas({ label: `${tag} — CLAY`, center: tc, radius: tr, az, el, style: 'clay', fillRatio: 0.88, badgeColor: '#f6ad55' }, slot++));
        }
      } else if (preset === 'compare_ref') {
        const az = refAz;
        const el = refEl;
        const rw = refImg.naturalWidth || refImg.width;
        const rh = refImg.naturalHeight || refImg.height;
        const refCanvas = document.createElement('canvas');
        disposableCanvases.push(refCanvas);
        refCanvas.width = panelW;
        refCanvas.height = renderH;
        const rCtx = refCanvas.getContext('2d', { willReadFrequently: true });
        // Sample the reference image's top-left pixel so padding matches the reference background (white/light/dark)
        const probeCanvas = document.createElement('canvas');
        disposableCanvases.push(probeCanvas);
        probeCanvas.width = 1;
        probeCanvas.height = 1;
        const probeCtx = probeCanvas.getContext('2d', { willReadFrequently: true });
        probeCtx.drawImage(refImg, 0, 0, 1, 1, 0, 0, 1, 1);
        const cornerPx = probeCtx.getImageData(0, 0, 1, 1).data;
        rCtx.fillStyle = cornerPx[3] > 20 ? `rgb(${cornerPx[0]},${cornerPx[1]},${cornerPx[2]})` : '#0f1218';
        rCtx.fillRect(0, 0, panelW, renderH);
        const fitScale = Math.min(panelW / Math.max(1, rw), renderH / Math.max(1, rh));
        const dw = rw * fitScale;
        const dh = rh * fitScale;
        rCtx.drawImage(refImg, (panelW - dw) * 0.5, (renderH - dh) * 0.5, dw, dh);
        const refRgba = rCtx.getImageData(0, 0, panelW, renderH).data;
        drawCustomCanvasPanel(refCanvas, '1. 2D REFERENCE IMAGE', 0, '#93c5fd');
        panelsMeta.push({ label: '1. 2D REFERENCE IMAGE', style: 'reference' });

        // 2. Live shaded from matching angle
        panelsMeta.push(renderPanelToCanvas({ label: `2. 3D LIVE (${az}°, ${el}°)`, az, el, style: 'shaded' }, 1));

        // 3. Silhouette capture -> Diff sheet
        const crop = placeCameraAt(rootCenter, rootRadius, az, el, defaultFillRatio);
        const sDom = renderer.domElement;
        const sDpr = typeof renderer.getPixelRatio === 'function' ? Math.max(1, renderer.getPixelRatio()) : 1;
        const sCssW = Math.max(1, sDom.clientWidth || Math.round((sDom.width || 640) / sDpr));
        const sCssH = Math.max(1, sDom.clientHeight || Math.round((sDom.height || 480) / sDpr));
        renderer.setRenderTarget?.(null);
        renderer.setScissorTest?.(false);
        renderer.setViewport?.(0, 0, sCssW, sCssH);
        if (typeof camera.aspect === 'number') {
          camera.aspect = sCssW / sCssH;
          camera.updateProjectionMatrix();
        }
        setRenderStyle('silhouette');
        renderer.autoClear = true;
        renderer.render(scene, camera);
        tmpCtx.clearRect(0, 0, panelW, renderH);
        tmpCtx.drawImage(renderer.domElement, crop.cropX, crop.cropY, crop.cropW, crop.cropH, 0, 0, panelW, renderH);
        const renRgba = tmpCtx.getImageData(0, 0, panelW, renderH).data;

        const diff = computeSilhouetteDiffMetrics(refRgba, renRgba, panelW, renderH, {
          bgThreshold: opts.bgThreshold ?? 26
        });
        const diffCanvas = document.createElement('canvas');
        disposableCanvases.push(diffCanvas);
        diffCanvas.width = panelW;
        diffCanvas.height = renderH;
        const dCtx = diffCanvas.getContext('2d');
        dCtx.putImageData(new ImageData(diff.diffRgba, panelW, renderH), 0, 0);
        // Legend strip at bottom
        dCtx.fillStyle = 'rgba(10,12,18,0.82)';
        dCtx.fillRect(0, renderH - 22, panelW, 22);
        dCtx.font = '600 11px ui-monospace, SFMono-Regular, Menlo, monospace';
        dCtx.fillStyle = '#36d47a'; dCtx.fillText('MATCH', 10, renderH - 7);
        dCtx.fillStyle = '#ef4756'; dCtx.fillText(`MISSING ${diff.missingPct}%`, 80, renderH - 7);
        dCtx.fillStyle = '#4894ff'; dCtx.fillText(`EXCESS ${diff.excessPct}%`, 210, renderH - 7);

        drawCustomCanvasPanel(
          diffCanvas,
          `3. SILHOUETTE DIFF — IoU ${diff.iouPct}%`,
          2,
          diff.iouPct >= 78 ? '#4ade80' : '#f87171'
        );
        panelsMeta.push({ label: `3. SILHOUETTE DIFF — IoU ${diff.iouPct}%`, style: 'silhouette_diff' });

        comparison = {
          iouPct: diff.iouPct,
          missingPct: diff.missingPct,
          excessPct: diff.excessPct,
          quadrants: diff.quadrants
        };

        // 4. Clay MatCap from same angle
        panelsMeta.push(renderPanelToCanvas({ label: '4. CLAY MATCAP', az, el, style: 'clay', badgeColor: '#f6ad55' }, 3));
      }
      dataUrl = outCanvas.toDataURL(mimeType, quality);
    } finally {
      // Restore all materials, helpers, background, renderer & camera/controls strictly (even on throw/abort)
      for (const [obj, mat] of savedMaterials.entries()) {
        obj.material = mat;
      }
      for (const [obj, vis] of hiddenHelpers) {
        obj.visible = vis;
      }
      scene.background = savedBackground;
      renderer.autoClear = savedAutoClear;
      if (savedRenderTarget !== undefined && typeof renderer.setRenderTarget === 'function') {
        renderer.setRenderTarget(savedRenderTarget);
      }
      if (hasSavedViewport && typeof renderer.setViewport === 'function') {
        renderer.setViewport(savedViewport);
      }
      if (hasSavedScissor && typeof renderer.setScissor === 'function') {
        renderer.setScissor(savedScissor);
      }
      if (savedScissorTest !== undefined && typeof renderer.setScissorTest === 'function') {
        renderer.setScissorTest(savedScissorTest);
      }
      camera.position.copy(savedCamPos);
      camera.quaternion.copy(savedCamQuat);
      camera.fov = savedCamFov;
      camera.near = savedCamNear;
      camera.far = savedCamFar;
      if (savedCamAspect !== null) camera.aspect = savedCamAspect;
      camera.updateProjectionMatrix();
      camera.updateMatrixWorld(true);
      wireMat.dispose();
      silhouetteMat.dispose();
      for (const c of disposableCanvases) {
        try { c.width = 0; c.height = 0; } catch (_) {}
      }
      engine.markShadowDirty?.();
      engine.requestRender?.();
    }

    let diagnostics = null;
    if (opts.includeDiagnostics !== false && targetMesh?.geometry) {
      diagnostics = diagnoseGeometry(targetMesh.geometry);
    }

    const resolvedAgentId = targetMesh?.userData?.agentId ?? null;
    const framingSpec = allowInternal || includePanelPixelStats
      ? {
          preset,
          center: [Number(rootCenter.x.toFixed(4)), Number(rootCenter.y.toFixed(4)), Number(rootCenter.z.toFixed(4))],
          radius: Number(rootRadius.toFixed(4)),
          fillRatio: Number(defaultFillRatio.toFixed(3)),
          fov: Number(captureFov ?? 45),
          width: sheetW,
          height: sheetH,
          shading: String(opts.shading || 'shaded').toLowerCase(),
          panels: panelsMeta.map((p) => ({ label: p.label, az: p.az, el: p.el, style: p.style })),
        }
      : undefined;

    return {
      dataUrl,
      width: sheetW,
      height: sheetH,
      preset,
      agentId: resolvedAgentId,
      panels: panelsMeta,
      diagnostics,
      comparison,
      ...(framingSpec ? { framingSpec } : {}),
    };
  };

  const inspectSheet = (options = {}) => renderSheet(options, null);
  const inspectSheetInternal = (options = {}, internalConfig = {}) => renderSheet(options, {
    ...internalConfig,
    allowInternalPresets: true,
  });

  return { inspectSheet, inspectSheetInternal };
}

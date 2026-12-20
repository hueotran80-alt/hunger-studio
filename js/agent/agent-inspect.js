import * as THREE from 'three';
import { AgentError, assertArg } from './agent-core.js';
import { MatCapStudio } from '../core/matcap-studio.js';
import { diagnoseGeometry } from '../core/geometry/sculpt-mesh-diagnostics.js';
import { computeSilhouetteDiffMetrics } from '../core/geometry/silhouette-diff.js';

export { computeSilhouetteDiffMetrics };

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
    img.onerror = () => { cleanup(); reject(new AgentError('E_NOT_FOUND', `Failed to load image: ${safeUrl}`)); };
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

export function createInspectTools(ctx) {
  const sm = ctx.sceneManager;
  let fallbackMatcap = null;
  const getMatcapStudio = () => {
    if (ctx.app?.matcapStudio) return ctx.app.matcapStudio;
    if (typeof window !== 'undefined' && window.matcapStudio) return window.matcapStudio;
    if (!fallbackMatcap) fallbackMatcap = new MatCapStudio({});
    return fallbackMatcap;
  };

  const inspectSheet = async (options = {}) => {
    assertArg(options === undefined || options === null || (typeof options === 'object' && !Array.isArray(options)), 'options must be an object.');
    const opts = options || {};
    const preset = String(opts.preset || 'sculpt_qa').trim().toLowerCase();
    assertArg(['sculpt_qa', 'closeup', 'turnaround', 'compare_ref'].includes(preset), `Unknown inspectSheet preset '${preset}'. Use sculpt_qa, closeup, turnaround, or compare_ref.`);

    const engine = ctx.app?.engine;
    const renderer = engine?.renderer;
    const scene = engine?.scene;
    const camera = engine?.camera;
    const controls = engine?.controls || null;
    if (!renderer || !scene || !camera) {
      throw new AgentError('E_UNSUPPORTED', 'Live renderer, scene, and camera are required for observe.inspectSheet.');
    }
    if (typeof document === 'undefined') {
      throw new AgentError('E_UNSUPPORTED', 'DOM canvas is required for observe.inspectSheet.');
    }

    let targetMesh = null;
    if (opts.agentId) {
      targetMesh = ctx.mesh(opts.agentId);
    }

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
      refImg = await loadImageElement(refUrl, ctx.execCtx?.signal);
      ctx.assertActive?.();
    }

    let frameObjects = [];
    if (opts.agentId) {
      targetMesh = ctx.mesh(opts.agentId);
      frameObjects = [targetMesh];
    } else {
      frameObjects = ctx.scan().filter((o) => o.visible !== false && o.isMesh);
      if (frameObjects.length === 1) targetMesh = frameObjects[0];
      if (frameObjects.length === 0) {
        const selected = sm?.getSelectedObjects?.() || [];
        if (selected.length) {
          frameObjects = selected;
          if (selected[0]?.isMesh) targetMesh = selected[0];
        }
      }
    }

    const { center: rootCenter, radius: rootRadius } = computeTargetsWorldSphere(frameObjects);

    // Build layout geometry
    const isSquare2x2 = preset === 'closeup' || preset === 'compare_ref';
    const cols = isSquare2x2 ? 2 : 3;
    const rows = 2;
    const sheetW = Math.max(512, Math.min(2560, Math.round(Number(opts.width ?? (isSquare2x2 ? 1024 : 1536)))));
    const sheetH = Math.max(512, Math.min(2048, Math.round(Number(opts.height ?? 1024))));
    const pad = 8;
    const headerH = 26;
    const panelW = Math.floor((sheetW - pad * (cols + 1)) / cols);
    const panelH = Math.floor((sheetH - pad * (rows + 1)) / rows);
    const renderH = Math.max(64, panelH - headerH);

    // Save mutable studio state
    const savedCamPos = camera.position.clone();
    const savedCamQuat = camera.quaternion.clone();
    const savedCamFov = camera.fov;
    const savedCamNear = camera.near;
    const savedCamFar = camera.far;
    const savedTarget = controls?.target ? controls.target.clone() : null;
    const savedBackground = scene.background;
    const savedAutoClear = renderer.autoClear;

    const overlayNames = new Set([
      'Floor_Grid', 'Selection_Helpers', 'ModalTransform_Helpers',
      'Blender_3D_Cursor', 'Blender_Measure_Helper', 'EditMode_GizmoProxy',
      'Camera.Frustum', 'Sculpt_Brush_Cursor'
    ]);
    const hiddenHelpers = [];
    const sceneMeshes = [];
    const savedMaterials = new Map();

    scene.traverse((obj) => {
      if (!obj || !obj.visible) return;
      const isStage = Boolean(obj.userData?.isRenderableStage) ||
        obj.name === 'Studio_Cyclorama_Backdrop' ||
        obj.name === 'Procedural_Sky_Dome';
      const isOverlay =
        overlayNames.has(obj.name) ||
        obj.isTransformControls ||
        obj.type === 'TransformControlsGizmo' ||
        obj.type === 'TransformControlsPlane' ||
        /Helper$/.test(obj.type || '') ||
        (!isStage &&
          obj.name !== 'Scene_Collection' &&
          obj.userData &&
          (obj.userData.isHelper ||
            obj.userData.isCameraPart ||
            obj.userData.isLightHelper ||
            (obj.userData.isSystemObject && (!obj.children || obj.children.length === 0))));
      if (isOverlay) {
        hiddenHelpers.push([obj, obj.visible]);
        obj.visible = false;
      } else if (obj.isMesh && !isStage) {
        sceneMeshes.push(obj);
        savedMaterials.set(obj, obj.material);
      }
    });

    if (ctx.app?.sculptMode?.brushCursor && ctx.app.sculptMode.brushCursor.visible) {
      hiddenHelpers.push([ctx.app.sculptMode.brushCursor, true]);
      ctx.app.sculptMode.brushCursor.visible = false;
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

    const outCanvas = document.createElement('canvas');
    outCanvas.width = sheetW;
    outCanvas.height = sheetH;
    const ctx2d = outCanvas.getContext('2d');
    ctx2d.fillStyle = '#0f1218';
    ctx2d.fillRect(0, 0, sheetW, sheetH);

    const tmpPanelCanvas = document.createElement('canvas');
    tmpPanelCanvas.width = panelW;
    tmpPanelCanvas.height = renderH;
    const tmpCtx = tmpPanelCanvas.getContext('2d', { willReadFrequently: true });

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
      if (controls?.target) {
        controls.target.copy(focusCenter);
        controls.update();
      }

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
        spec.fillRatio ?? 0.84
      );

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

      tmpCtx.clearRect(0, 0, panelW, renderH);
      tmpCtx.drawImage(
        renderer.domElement,
        crop.cropX, crop.cropY, crop.cropW, crop.cropH,
        0, 0, panelW, renderH
      );
      ctx2d.drawImage(tmpPanelCanvas, px, py + headerH);

      // Header bar + label
      ctx2d.fillStyle = '#1e2430';
      ctx2d.fillRect(px + 1, py + 1, panelW - 2, headerH - 1);
      ctx2d.fillStyle = spec.badgeColor || '#e2e8f0';
      ctx2d.font = '600 12px ui-monospace, SFMono-Regular, Menlo, monospace';
      ctx2d.textBaseline = 'middle';
      ctx2d.fillText(spec.label, px + 10, py + headerH * 0.5 + 0.5);

      return { label: spec.label, style: spec.style, az: spec.az ?? 0, el: spec.el ?? 0 };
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
        refCanvas.width = panelW;
        refCanvas.height = renderH;
        const rCtx = refCanvas.getContext('2d', { willReadFrequently: true });
        // Sample the reference image's top-left pixel so padding matches the reference background (white/light/dark)
        const probeCanvas = document.createElement('canvas');
        probeCanvas.width = Math.max(1, rw);
        probeCanvas.height = Math.max(1, rh);
        const probeCtx = probeCanvas.getContext('2d', { willReadFrequently: true });
        probeCtx.drawImage(refImg, 0, 0, probeCanvas.width, probeCanvas.height);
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
        const crop = placeCameraAt(rootCenter, rootRadius, az, el, 0.84);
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
    } finally {
      // Restore all materials, helpers, background, camera & controls strictly
      for (const [obj, mat] of savedMaterials.entries()) {
        obj.material = mat;
      }
      for (const [obj, vis] of hiddenHelpers) {
        obj.visible = vis;
      }
      scene.background = savedBackground;
      renderer.autoClear = savedAutoClear;
      camera.position.copy(savedCamPos);
      camera.quaternion.copy(savedCamQuat);
      camera.fov = savedCamFov;
      camera.near = savedCamNear;
      camera.far = savedCamFar;
      camera.updateProjectionMatrix();
      camera.updateMatrixWorld(true);
      if (controls?.target && savedTarget) {
        controls.target.copy(savedTarget);
        controls.update();
      }
      wireMat.dispose();
      silhouetteMat.dispose();
      engine.markShadowDirty?.();
      engine.requestRender?.();
    }

    let diagnostics = null;
    if (opts.includeDiagnostics !== false && targetMesh?.geometry) {
      diagnostics = diagnoseGeometry(targetMesh.geometry);
    }

    const dataUrl = outCanvas.toDataURL('image/png');
    return {
      dataUrl,
      width: sheetW,
      height: sheetH,
      preset,
      agentId: targetMesh ? ctx.ids.assign(targetMesh) : null,
      panels: panelsMeta,
      diagnostics,
      comparison
    };
  };

  return { inspectSheet };
}

import * as THREE from 'three';
import { AgentError, assertArg } from './agent-core.js';
import { MatCapStudio } from '../core/matcap-studio.js';
import { diagnoseGeometry } from './agent-sculpt.js';

/**
 * Extract a binary foreground mask from an RGBA pixel buffer.
 * Uses alpha channel when image has transparency; otherwise detects corner background color.
 */
function extractForegroundMask(rgba, width, height, bgThreshold = 26) {
  const n = width * height;
  const mask = new Uint8Array(n);
  if (!rgba || rgba.length < n * 4) return { mask, bbox: null, area: 0 };

  let minAlpha = 255;
  const sampleStep = Math.max(1, Math.floor(n / 1024));
  for (let i = 0; i < n; i += sampleStep) {
    const a = rgba[i * 4 + 3];
    if (a < minAlpha) minAlpha = a;
  }

  const useAlpha = minAlpha < 240;
  let bgR = 0, bgG = 0, bgB = 0;
  if (!useAlpha) {
    const corners = [
      0,
      Math.max(0, width - 1) * 4,
      Math.max(0, height - 1) * width * 4,
      (Math.max(0, height - 1) * width + Math.max(0, width - 1)) * 4
    ];
    for (const cIdx of corners) {
      bgR += rgba[cIdx];
      bgG += rgba[cIdx + 1];
      bgB += rgba[cIdx + 2];
    }
    bgR *= 0.25;
    bgG *= 0.25;
    bgB *= 0.25;
  }

  const threshSq = bgThreshold * bgThreshold;
  let minX = width, minY = height, maxX = -1, maxY = -1;
  let area = 0;

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const p = y * width + x;
      const off = p * 4;
      let fg = false;
      if (useAlpha) {
        fg = rgba[off + 3] > 20;
      } else {
        const dr = rgba[off] - bgR;
        const dg = rgba[off + 1] - bgG;
        const db = rgba[off + 2] - bgB;
        fg = (dr * dr + dg * dg + db * db) > threshSq;
      }
      if (fg) {
        mask[p] = 1;
        area++;
        if (x < minX) minX = x;
        if (y < minY) minY = y;
        if (x > maxX) maxX = x;
        if (y > maxY) maxY = y;
      }
    }
  }

  const bbox = area > 0 ? { minX, minY, maxX, maxY, w: maxX - minX + 1, h: maxY - minY + 1 } : null;
  return { mask, bbox, area };
}

function normalizeMaskToCanvas(mask, srcW, srcH, bbox, dstW, dstH, marginFrac = 0.08) {
  const out = new Uint8Array(dstW * dstH);
  if (!bbox || bbox.w <= 0 || bbox.h <= 0) return out;

  const usableW = dstW * (1 - 2 * marginFrac);
  const usableH = dstH * (1 - 2 * marginFrac);
  const scale = Math.min(usableW / bbox.w, usableH / bbox.h);
  const drawnW = bbox.w * scale;
  const drawnH = bbox.h * scale;
  const offX = (dstW - drawnW) * 0.5;
  const offY = (dstH - drawnH) * 0.5;

  for (let y = 0; y < dstH; y++) {
    const sy = Math.floor((y - offY) / scale + bbox.minY);
    if (sy < bbox.minY || sy > bbox.maxY || sy < 0 || sy >= srcH) continue;
    for (let x = 0; x < dstW; x++) {
      const sx = Math.floor((x - offX) / scale + bbox.minX);
      if (sx < bbox.minX || sx > bbox.maxX || sx < 0 || sx >= srcW) continue;
      if (mask[sy * srcW + sx]) {
        out[y * dstW + x] = 1;
      }
    }
  }
  return out;
}

/**
 * Compute normalized bounding-aligned Silhouette IoU, missing/excess fractions,
 * quadrant error breakdown, and a color-coded RGBA diff image.
 * Color legend: Green = match, Red = missing volume in 3D, Blue = excess volume in 3D.
 */
export function computeSilhouetteDiffMetrics(refRgba, renderRgba, width, height, options = {}) {
  const w = Math.max(1, Math.round(Number(width)));
  const h = Math.max(1, Math.round(Number(height)));
  const refW = Math.max(1, Math.round(Number(options.refWidth ?? w)));
  const refH = Math.max(1, Math.round(Number(options.refHeight ?? h)));
  const bgThreshold = Number.isFinite(Number(options.bgThreshold)) ? Number(options.bgThreshold) : 26;

  const refEx = extractForegroundMask(refRgba, refW, refH, bgThreshold);
  const renEx = extractForegroundMask(renderRgba, w, h, bgThreshold);

  const normRef = normalizeMaskToCanvas(refEx.mask, refW, refH, refEx.bbox, w, h);
  const normRen = normalizeMaskToCanvas(renEx.mask, w, h, renEx.bbox, w, h);

  const diffRgba = new Uint8ClampedArray(w * h * 4);
  let intersection = 0;
  let union = 0;
  let refArea = 0;
  let renArea = 0;

  const halfW = w >> 1;
  const halfH = h >> 1;
  const qStats = {
    topLeft: { ref: 0, missing: 0, excess: 0, union: 0 },
    topRight: { ref: 0, missing: 0, excess: 0, union: 0 },
    bottomLeft: { ref: 0, missing: 0, excess: 0, union: 0 },
    bottomRight: { ref: 0, missing: 0, excess: 0, union: 0 }
  };

  for (let y = 0; y < h; y++) {
    const isTop = y < halfH;
    for (let x = 0; x < w; x++) {
      const p = y * w + x;
      const r = normRef[p];
      const g = normRen[p];
      const off = p * 4;
      const qKey = isTop ? (x < halfW ? 'topLeft' : 'topRight') : (x < halfW ? 'bottomLeft' : 'bottomRight');
      const q = qStats[qKey];

      if (r && g) {
        intersection++;
        union++;
        refArea++;
        renArea++;
        q.ref++;
        q.union++;
        // Match -> Emerald green
        diffRgba[off] = 54; diffRgba[off + 1] = 212; diffRgba[off + 2] = 122; diffRgba[off + 3] = 255;
      } else if (r && !g) {
        union++;
        refArea++;
        q.ref++;
        q.union++;
        q.missing++;
        // Missing in 3D -> Bright red
        diffRgba[off] = 239; diffRgba[off + 1] = 71; diffRgba[off + 2] = 86; diffRgba[off + 3] = 255;
      } else if (!r && g) {
        union++;
        renArea++;
        q.union++;
        q.excess++;
        // Excess in 3D -> Electric blue
        diffRgba[off] = 72; diffRgba[off + 1] = 148; diffRgba[off + 2] = 255; diffRgba[off + 3] = 255;
      } else {
        // Charcoal background
        diffRgba[off] = 20; diffRgba[off + 1] = 23; diffRgba[off + 2] = 30; diffRgba[off + 3] = 255;
      }
    }
  }

  const iouPct = union > 0 ? Number(((intersection * 100) / union).toFixed(1)) : 0;
  const missingPct = refArea > 0 ? Number((((refArea - intersection) * 100) / refArea).toFixed(1)) : 0;
  const excessPct = renArea > 0 ? Number((((renArea - intersection) * 100) / renArea).toFixed(1)) : 0;

  const quadrants = {};
  for (const [k, q] of Object.entries(qStats)) {
    quadrants[k] = {
      missingPct: q.ref > 0 ? Number(((q.missing * 100) / q.ref).toFixed(1)) : 0,
      excessPct: q.union > 0 ? Number(((q.excess * 100) / q.union).toFixed(1)) : 0
    };
  }

  return {
    iouPct,
    missingPct,
    excessPct,
    refArea,
    renderArea: renArea,
    quadrants,
    diffRgba
  };
}

function loadImageDom(url) {
  return new Promise((resolve, reject) => {
    if (typeof Image === 'undefined') {
      reject(new AgentError('E_UNSUPPORTED', 'Image loading requires a browser DOM environment.'));
      return;
    }
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => resolve(img);
    img.onerror = () => reject(new AgentError('E_NOT_FOUND', `Failed to load reference image: ${url}`));
    img.src = url;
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
        const refUrl = String(opts.refImage || opts.refImageUrl || '').trim();
        assertArg(refUrl.length > 0, 'refImage (data URL or same-origin URL) is required for compare_ref preset.');
        const az = Number(opts.refAzimuth ?? 0);
        const el = Number(opts.refElevation ?? 4);

        const refImg = await loadImageDom(refUrl);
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

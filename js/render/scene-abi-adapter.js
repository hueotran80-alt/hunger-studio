/**
 * @file scene-abi-adapter.js
 * @description Thin Three.js scene orchestrator writing raw BufferAttribute views directly
 * into Rust WASM pinned linear memory (`crates/render_kernel/src/scene_abi.rs`).
 *
 * Replaces the legacy JS spatial builders and monolithic scene packer:
 * - Zero per-triangle JS math or Vector3/Matrix4 allocation for static/instanced/TLAS geometry.
 * - Preserves `packSceneForRust` / `packSceneGeometryForRefit` compatibility for multi-worker
 *   CPU `RenderPool` and texture baking without retaining redundant JS spatial builders.
 */

import * as THREE from 'three';
import { analyzeShaderProgramFlags, getShaderGraphForMaterial } from '../core/shader-graph.js';
import { MAT_STRIDE, LIGHT_STRIDE } from './rust-render-bridge.js';

export const RUST_LIMITS = { maxTriangles: 2_000_000, maxEnvWidth: 1024, maxTexSize: 2048 };
export { MAT_STRIDE, LIGHT_STRIDE };

const EXCLUDED_HELPER_NAMES = new Set([
  'Floor_Grid',
  'Selection_Helpers',
  'ModalTransform_Helpers',
  'Blender_3D_Cursor',
  'Blender_Measure_Helper',
  'EditMode_GizmoProxy',
  'Camera.Frustum',
]);

export function isRenderExcludedHelper(node) {
  if (!node) return true;
  if (EXCLUDED_HELPER_NAMES.has(node.name)) return true;
  if (node.name === 'Procedural_Sky_Dome') return true;
  if (
    node.isTransformControls ||
    node.isTransformControlsRoot ||
    node.type === 'TransformControlsGizmo' ||
    node.type === 'TransformControlsPlane' ||
    /Helper$/.test(node.type || '')
  ) {
    return true;
  }
  if (node.userData?.isShadowCatcher) return true;
  if (node.userData?.isRenderableStage) return false;
  if (
    node.name !== 'Scene_Collection' &&
    node.userData &&
    (node.userData.isHelper ||
      node.userData.isLightHelper ||
      node.userData.isCameraPart ||
      node.userData.isCameraObject ||
      (node.userData.isSystemObject && (!node.children || node.children.length === 0)))
  ) {
    return true;
  }
  return false;
}

function unwrapMeshMaterial(node) {
  return node?.userData?.__preFlatMaterial || node?.userData?.__originalMaterial || node?.material;
}

function walkVisibleRenderNodes(node, visit) {
  if (!node || node.visible === false) return;
  if (isRenderExcludedHelper(node)) return;
  visit(node);
  const children = node.children;
  if (children && children.length) {
    for (let i = 0; i < children.length; i++) {
      walkVisibleRenderNodes(children[i], visit);
    }
  }
}

export function halfToFloat(h) {
  const s = (h & 0x8000) ? -1 : 1;
  const e = (h >> 10) & 0x1f;
  const m = h & 0x3ff;
  if (e === 0) return s * Math.pow(2, -14) * (m / 1024);
  if (e === 31) return m ? NaN : s * Infinity;
  return s * Math.pow(2, e - 15) * (1 + m / 1024);
}

function hashStringPair64(str) {
  let h1 = 2166136261 >>> 0;
  let h2 = 0x9e3779b9 >>> 0;
  for (let i = 0; i < str.length; i++) {
    const c = str.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 16777619) >>> 0;
    h2 = Math.imul(h2 ^ ((c << 7) | (i & 0xFF)), 2246822519) >>> 0;
  }
  return [BigInt(h1), BigInt(h2)];
}

const _fbBuf = new ArrayBuffer(4);
const _fbF32 = new Float32Array(_fbBuf);
const _fbU32 = new Uint32Array(_fbBuf);
function floatToU32Bits(x) {
  _fbF32[0] = x;
  return _fbU32[0];
}

function linearToSrgb8(c) {
  const x = Math.max(0, Math.min(1, Number(c) || 0));
  const s = x <= 0.0031308 ? 12.92 * x : 1.055 * Math.pow(x, 1 / 2.4) - 0.055;
  return Math.max(0, Math.min(255, Math.round(s * 255)));
}

function extractTexturePixels(tex, encodeLinearToSrgb = false) {
  const img = tex?.image;
  if (!img) return null;
  let w = img.width || img.videoWidth || 0;
  let h = img.height || img.videoHeight || 0;
  if (!(w > 0 && h > 0)) return null;

  const flip = !!tex.flipY;
  let rgba = null;

  if (img.data && ArrayBuffer.isView(img.data)) {
    const raw = img.data;
    const stride = Math.floor(raw.length / (w * h));
    if (stride < 1) return null;
    rgba = new Uint8Array(w * h * 4);
    const isFloat = raw instanceof Float32Array;
    const isHalf = raw instanceof Uint16Array;
    for (let y = 0; y < h; y++) {
      const sy = flip ? h - 1 - y : y;
      for (let x = 0; x < w; x++) {
        const si = (sy * w + x) * stride;
        const di = (y * w + x) * 4;
        const read = (c, isColorCh) => {
          const val = raw[si + c];
          if (isFloat) {
            return (encodeLinearToSrgb && isColorCh) ? linearToSrgb8(val) : Math.max(0, Math.min(255, Math.round(val * 255)));
          }
          if (isHalf) {
            const f = halfToFloat(val);
            return (encodeLinearToSrgb && isColorCh) ? linearToSrgb8(f) : Math.max(0, Math.min(255, Math.round(f * 255)));
          }
          return val;
        };
        if (stride === 1) {
          const v = read(0, true);
          rgba[di] = v; rgba[di + 1] = v; rgba[di + 2] = v; rgba[di + 3] = 255;
        } else if (stride === 2) {
          const v = read(0, true);
          rgba[di] = v; rgba[di + 1] = v; rgba[di + 2] = v; rgba[di + 3] = read(1, false);
        } else {
          rgba[di] = read(0, true);
          rgba[di + 1] = read(1, true);
          rgba[di + 2] = read(2, true);
          rgba[di + 3] = stride >= 4 ? read(3, false) : 255;
        }
      }
    }
    if (w > RUST_LIMITS.maxTexSize || h > RUST_LIMITS.maxTexSize) {
      const scale = RUST_LIMITS.maxTexSize / Math.max(w, h);
      const nw = Math.max(1, Math.floor(w * scale));
      const nh = Math.max(1, Math.floor(h * scale));
      const down = new Uint8Array(nw * nh * 4);
      for (let y = 0; y < nh; y++) {
        const sy = Math.min(h - 1, Math.floor(y * h / nh));
        for (let x = 0; x < nw; x++) {
          const sx = Math.min(w - 1, Math.floor(x * w / nw));
          const si = (sy * w + sx) * 4;
          const di = (y * nw + x) * 4;
          down[di] = rgba[si]; down[di + 1] = rgba[si + 1]; down[di + 2] = rgba[si + 2]; down[di + 3] = rgba[si + 3];
        }
      }
      rgba = down;
      w = nw; h = nh;
    }
    return { rgba, w, h };
  }

  const maxDim = RUST_LIMITS.maxTexSize;
  const scale = Math.max(w, h) > maxDim ? maxDim / Math.max(w, h) : 1;
  const dw = Math.max(1, Math.floor(w * scale));
  const dh = Math.max(1, Math.floor(h * scale));
  let canvas = null;
  if (typeof OffscreenCanvas !== 'undefined') canvas = new OffscreenCanvas(dw, dh);
  else if (typeof document !== 'undefined') {
    canvas = document.createElement('canvas');
    canvas.width = dw; canvas.height = dh;
  }
  if (!canvas) return null;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  if (flip) {
    ctx.translate(0, dh);
    ctx.scale(1, -1);
  }
  ctx.drawImage(img, 0, 0, dw, dh);
  const imgData = ctx.getImageData(0, 0, dw, dh);
  return { rgba: new Uint8Array(imgData.data.buffer), w: dw, h: dh };
}

export function readEnvironment(scene) {
  const raw = scene.userData?.rawEnvironmentSource || scene.environment;
  const data = raw?.image?.data;
  if (!raw?.isDataTexture || !(data instanceof Uint16Array || data instanceof Float32Array)) return null;
  const { width, height } = raw.image;
  const half = data instanceof Uint16Array;
  const stride = data.length / (width * height);
  if (stride < 3) return null;
  const step = Math.max(1, Math.ceil(width / RUST_LIMITS.maxEnvWidth));
  const w = Math.floor(width / step), h = Math.floor(height / step);
  const rgb = new Float32Array(w * h * 3);
  const flip = !raw.flipY;
  for (let y = 0; y < h; y++) {
    const dy = flip ? h - 1 - y : y;
    for (let x = 0; x < w; x++) {
      let r = 0, g = 0, b = 0;
      for (let sy = 0; sy < step; sy++) for (let sx = 0; sx < step; sx++) {
        const i = ((y * step + sy) * width + (x * step + sx)) * stride;
        r += half ? halfToFloat(data[i]) : data[i];
        g += half ? halfToFloat(data[i + 1]) : data[i + 1];
        b += half ? halfToFloat(data[i + 2]) : data[i + 2];
      }
      const o = (dy * w + x) * 3, n = step * step;
      rgb[o] = r / n; rgb[o + 1] = g / n; rgb[o + 2] = b / n;
    }
  }
  return { rgb, w, h };
}

function computeLightStableId(node, kind, noShadow) {
  let h = 2166136261 >>> 0;
  const uid = String(node.uuid || node.name || '');
  for (let i = 0; i < uid.length; i++) {
    h = Math.imul(h ^ uid.charCodeAt(i), 16777619) >>> 0;
  }
  h = Math.imul(h ^ ((kind & 0xFF) | ((noShadow & 1) << 8)), 16777619) >>> 0;
  return h >>> 0;
}

function packLightNode(node, lights, wpos, quat, scl, lightStableIds = null) {
  const noShadow = node.userData?._shadowDesired === false ? 1 : 0;
  const packDecay = (d) => (d === 0 ? -1 : (d ?? 2));
  if (node.isDirectionalLight) {
    const p = node.getWorldPosition(new THREE.Vector3());
    const t = node.target ? node.target.getWorldPosition(new THREE.Vector3()) : new THREE.Vector3();
    const d = p.sub(t).normalize();
    const row = new Float32Array(LIGHT_STRIDE);
    const angle = node.userData?.angle ?? 0;
    row.set([1, 0, 0, 0, node.color.r * node.intensity, node.color.g * node.intensity, node.color.b * node.intensity, d.x, d.y, d.z, angle, 0, 0, 0, 0, noShadow]);
    lights.push(row);
    if (lightStableIds) lightStableIds.push(computeLightStableId(node, 1, noShadow));
  } else if (node.isSpotLight) {
    const p = node.getWorldPosition(new THREE.Vector3());
    const t = node.target ? node.target.getWorldPosition(new THREE.Vector3()) : new THREE.Vector3(0, 0, -1);
    const d = t.sub(p).normalize();
    const angle = node.angle ?? Math.PI / 4;
    const penumbra = node.penumbra ?? 0;
    const cosOuter = Math.cos(angle);
    const cosInner = Math.cos(angle * (1 - penumbra));
    const row = new Float32Array(LIGHT_STRIDE);
    row.set([2, p.x, p.y, p.z, node.color.r * node.intensity, node.color.g * node.intensity, node.color.b * node.intensity, d.x, d.y, d.z, node.userData?.radius ?? 0.02, cosOuter, cosInner, node.distance || 0, packDecay(node.decay), noShadow]);
    lights.push(row);
    if (lightStableIds) lightStableIds.push(computeLightStableId(node, 2, noShadow));
  } else if (node.isRectAreaLight) {
    node.matrixWorld.decompose(wpos, quat, scl);
    const normal = new THREE.Vector3(0, 0, -1).applyQuaternion(quat).normalize();
    const uAxis = new THREE.Vector3(1, 0, 0).applyQuaternion(quat).normalize();
    const hw = (node.width || 1) * 0.5 * Math.abs(scl.x);
    const hh = (node.height || 1) * 0.5 * Math.abs(scl.y);
    const row = new Float32Array(LIGHT_STRIDE);
    row.set([3, wpos.x, wpos.y, wpos.z, node.color.r * node.intensity, node.color.g * node.intensity, node.color.b * node.intensity, normal.x, normal.y, normal.z, 0, hw, hh, uAxis.x, uAxis.y, uAxis.z]);
    lights.push(row);
    if (lightStableIds) lightStableIds.push(computeLightStableId(node, 3, 0));
  } else if (node.isPointLight) {
    const p = node.getWorldPosition(new THREE.Vector3());
    const row = new Float32Array(LIGHT_STRIDE);
    row.set([0, p.x, p.y, p.z, node.color.r * node.intensity, node.color.g * node.intensity, node.color.b * node.intensity, 0, 0, 0, node.userData?.radius ?? 0.02, 0, 0, node.distance || 0, packDecay(node.decay), noShadow]);
    lights.push(row);
    if (lightStableIds) lightStableIds.push(computeLightStableId(node, 0, noShadow));
  }
}

export function resolveSceneVolumeParams(scene) {
  const clamp = (v, lo, hi, fb) => {
    const n = Number(v);
    return Number.isFinite(n) ? Math.max(lo, Math.min(hi, n)) : fb;
  };
  const readRgb = (src, fb, maxVal = 1) => {
    if (!src) return fb.slice();
    if (Array.isArray(src) || ArrayBuffer.isView(src)) {
      return [clamp(src[0], 0, maxVal, fb[0]), clamp(src[1], 0, maxVal, fb[1]), clamp(src[2], 0, maxVal, fb[2])];
    }
    if (typeof src === 'object') {
      return [clamp(src.r, 0, maxVal, fb[0]), clamp(src.g, 0, maxVal, fb[1]), clamp(src.b, 0, maxVal, fb[2])];
    }
    return fb.slice();
  };
  const vd = scene?.userData?.volume;
  if (vd && Number(vd.density) > 0) {
    const density = clamp(vd.density, 0, 100, 0);
    if (density <= 0) return null;
    const albedo = readRgb(vd.albedo || vd.color, [0.9, 0.9, 0.9], 1);
    const emission = readRgb(vd.emission, [0, 0, 0], 1e4);
    const bMinSrc = vd.boundsMin;
    const bMaxSrc = vd.boundsMax;
    let hasBounds = false;
    let boundsMin = [0, 0, 0];
    let boundsMax = [0, 0, 0];
    if ((Array.isArray(bMinSrc) || ArrayBuffer.isView(bMinSrc)) && (Array.isArray(bMaxSrc) || ArrayBuffer.isView(bMaxSrc)) && bMinSrc.length >= 3 && bMaxSrc.length >= 3) {
      const mn = [Number(bMinSrc[0]), Number(bMinSrc[1]), Number(bMinSrc[2])];
      const mx = [Number(bMaxSrc[0]), Number(bMaxSrc[1]), Number(bMaxSrc[2])];
      if (mn.every(Number.isFinite) && mx.every(Number.isFinite) && mx[0] > mn[0] && mx[1] > mn[1] && mx[2] > mn[2]) {
        hasBounds = true;
        boundsMin = mn;
        boundsMax = mx;
      }
    }
    return {
      density,
      anisotropy: clamp(vd.anisotropy, -0.85, 0.85, 0),
      color: albedo,
      albedo,
      maxDist: clamp(vd.maxDist, 0.1, 1000, 60),
      heightFalloff: clamp(vd.heightFalloff, 0, 50, 0),
      baseHeight: clamp(vd.baseHeight, -1e4, 1e4, 0),
      noiseAmount: clamp(vd.noiseAmount, 0, 1, 0),
      noiseScale: clamp(vd.noiseScale, 0.01, 50, 0.35),
      emission,
      hasBounds,
      boundsMin,
      boundsMax,
    };
  }
  const fg = scene?.fog;
  if (fg?.isFogExp2 && Number(fg.density) > 0) {
    const density = clamp(fg.density, 0, 100, 0);
    if (density <= 0) return null;
    const albedo = readRgb(fg.color, [0.85, 0.85, 0.88], 1);
    return {
      density,
      anisotropy: 0,
      color: albedo,
      albedo,
      maxDist: 100,
      heightFalloff: 0,
      baseHeight: 0,
      noiseAmount: 0,
      noiseScale: 0.35,
      emission: [0, 0, 0],
      hasBounds: false,
      boundsMin: [0, 0, 0],
      boundsMax: [0, 0, 0],
    };
  }
  return null;
}

function packEnvVolumeCamera({ scene, camera, width, height, transparent = false, shutter = 0, cachedEnv = null }) {
  const env = cachedEnv !== null ? cachedEnv : readEnvironment(scene);
  const intensity = env ? (scene.environmentIntensity ?? scene.userData?.environmentIntensity ?? 1) : 0;
  const userRotY = typeof scene.userData?.environmentRotation === 'number'
    ? (scene.userData.environmentRotation * Math.PI) / 180
    : (scene.userData?.environmentRotation?.y || 0);
  const rotY = (scene.environmentRotation?.isEuler && Math.abs(scene.environmentRotation.y) > 1e-6)
    ? scene.environmentRotation.y
    : (userRotY || scene.environmentRotation?.y || 0);
  const bg = !transparent && scene.background?.isColor ? scene.background : null;
  const hasTexBg = Boolean(env && (scene.background === scene.environment || scene.background?.isTexture || scene.userData?.showHdriBackground));
  const envParams = new Float32Array(16);
  envParams.set([intensity, rotY], 0);
  envParams[11] = transparent ? 2 : (bg ? 1 : (hasTexBg ? 0 : 2));
  if (bg) envParams.set([bg.r, bg.g, bg.b], 12);

  const volume = resolveSceneVolumeParams(scene);
  const cam = new Float32Array(16);
  const e = camera.matrixWorld.elements;
  const right = new THREE.Vector3(e[0], e[1], e[2]).normalize();
  const up = new THREE.Vector3(e[4], e[5], e[6]).normalize();
  const fwd = new THREE.Vector3(-e[8], -e[9], -e[10]).normalize();
  const aspect = width / height;
  const isOrtho = !!camera.isOrthographicCamera;
  let sx, sy;
  if (isOrtho) {
    const zoom = camera.zoom || 1;
    sx = Math.abs(camera.right - camera.left) / (2 * zoom) || aspect;
    sy = Math.abs(camera.top - camera.bottom) / (2 * zoom) || 1;
  } else {
    sy = Math.tan(THREE.MathUtils.degToRad(camera.fov || 50) / 2) / (camera.zoom || 1);
    sx = sy * aspect;
  }
  const aperture = camera.userData?.dofEnabled === false
    ? 0
    : (camera.userData?.aperture ?? scene.userData?.aperture ?? 0);
  const focus = camera.userData?.focusDistance ?? scene.userData?.focusDistance ?? 5;
  const clampedShutter = Math.max(0, Math.min(1, Number(shutter) || 0));
  const shiftedFwd = fwd.clone();
  let originX = e[12], originY = e[13], originZ = e[14];
  if (camera.view?.enabled && camera.view.fullWidth > 0 && camera.view.fullHeight > 0) {
    const shiftXNdc = 2 * camera.view.offsetX / camera.view.fullWidth;
    const shiftYNdc = -2 * camera.view.offsetY / camera.view.fullHeight;
    if (isOrtho) {
      originX += right.x * shiftXNdc * sx + up.x * shiftYNdc * sy;
      originY += right.y * shiftXNdc * sx + up.y * shiftYNdc * sy;
      originZ += right.z * shiftXNdc * sx + up.z * shiftYNdc * sy;
    } else {
      shiftedFwd.addScaledVector(right, shiftXNdc * sx).addScaledVector(up, shiftYNdc * sy);
    }
  }
  cam.set([
    originX, originY, originZ,
    shiftedFwd.x, shiftedFwd.y, shiftedFwd.z,
    right.x * sx, right.y * sx, right.z * sx,
    up.x * sy, up.y * sy, up.z * sy,
    aperture, focus, isOrtho ? 1 : 0, clampedShutter,
  ]);
  return {
    env: { params: envParams, rgb: env?.rgb || null, w: env?.w || 0, h: env?.h || 0 },
    volume,
    camera: cam,
    orthographic: isOrtho,
    _rawEnv: env,
  };
}

function resolveIridescenceThickness(m) {
  const maxT = m.iridescenceThicknessMaximum;
  const minT = m.iridescenceThicknessMinimum;
  const raw = m.iridescenceThickness ?? (
    Number.isFinite(maxT) && Number.isFinite(minT) ? (minT + maxT) * 0.5 : (maxT ?? 400)
  );
  return (Number.isFinite(raw) && raw > 0) ? raw : 400;
}

export function resolveSubsurfaceMaterialParams(m) {
  const ud = m?.userData;
  const rawSss = Number(ud?.subsurface);
  const subsurface = Number.isFinite(rawSss) ? Math.max(0, Math.min(1, rawSss)) : 0;

  let r = 1.0, g = 0.35, b = 0.2;
  const src = ud?.subsurfaceRadius;
  if (Array.isArray(src) || ArrayBuffer.isView(src)) {
    r = Number.isFinite(Number(src[0])) ? Number(src[0]) : r;
    g = Number.isFinite(Number(src[1])) ? Number(src[1]) : g;
    b = Number.isFinite(Number(src[2])) ? Number(src[2]) : b;
  } else if (src && typeof src === 'object') {
    r = Number.isFinite(Number(src.x ?? src.r)) ? Number(src.x ?? src.r) : r;
    g = Number.isFinite(Number(src.y ?? src.g)) ? Number(src.y ?? src.g) : g;
    b = Number.isFinite(Number(src.z ?? src.b)) ? Number(src.z ?? src.b) : b;
  }
  const radius = [Math.max(0.005, r), Math.max(0.005, g), Math.max(0.005, b)];

  const rawScale = Number(ud?.subsurfaceScale);
  const thick = Number(m?.thickness);
  const scale = (Number.isFinite(rawScale) && rawScale > 0)
    ? Math.max(1e-4, rawScale)
    : ((Number.isFinite(thick) && thick > 0) ? Math.max(1e-4, thick) : 0.05);

  const rawAniso = Number(ud?.subsurfaceAnisotropy ?? 0);
  const anisotropy = Number.isFinite(rawAniso) ? Math.max(-0.85, Math.min(0.85, rawAniso)) : 0;
  return { subsurface, radius, scale, anisotropy };
}

function resolveEffectiveGroups(geo, matSrc) {
  const pos = geo.attributes.position;
  const totalCount = geo.index ? geo.index.count : pos.count;
  const rawGroups = Array.isArray(matSrc) && geo.groups.length
    ? geo.groups
    : [{ start: 0, count: totalCount, materialIndex: 0 }];
  const dr = geo.drawRange;
  const drStart = Math.max(0, Number(dr?.start) || 0);
  const drCount = (dr && Number.isFinite(dr.count) && dr.count >= 0) ? dr.count : totalCount;
  const drEnd = Math.min(totalCount, drStart + drCount);
  const out = [];
  for (const g of rawGroups) {
    const gStart = Math.max(0, Number(g.start) || 0);
    const gCount = (Number.isFinite(g.count) && g.count >= 0) ? g.count : (totalCount - gStart);
    const s = Math.max(gStart, drStart);
    const e = Math.min(gStart + gCount, drEnd);
    const clippedCount = Math.floor(Math.max(0, e - s) / 3) * 3;
    if (clippedCount >= 3) {
      out.push({ start: s, count: clippedCount, materialIndex: g.materialIndex || 0 });
    }
  }
  return out;
}

function isEmissiveMaterial(m) {
  if (!m) return false;
  if (m.emissiveMap) return true;
  if (!m.emissive) return false;
  const k = m.emissiveIntensity ?? 1;
  return k > 0 && (m.emissive.r > 0 || m.emissive.g > 0 || m.emissive.b > 0);
}

function hasActiveMorphTargets(node, geo) {
  const inf = node?.morphTargetInfluences;
  const morphPos = geo?.morphAttributes?.position;
  if (!inf?.length || !morphPos?.length) return false;
  for (let i = 0; i < inf.length && i < morphPos.length; i++) {
    if (Math.abs(inf[i]) > 1e-6) return true;
  }
  return false;
}

function getAttrVersion(attr) {
  if (!attr) return -1;
  return (attr.isInterleavedBufferAttribute ? attr.data?.version : attr.version) ?? -1;
}

function getColorDenormScale(colAttr) {
  if (!colAttr || colAttr.isFloat16BufferAttribute || colAttr.normalized) return 1;
  if (colAttr.array instanceof Uint8Array) return 1 / 255;
  if (colAttr.array instanceof Uint16Array) return 1 / 65535;
  return 1;
}

function prepareSkinnedMeshContext(node) {
  node.skeleton.update();
  const isDetached = node.bindMode === THREE.DetachedBindMode || node.bindMode === 'detached';
  if (isDetached && node.bindMatrix) {
    _skinDetachedBindInv.copy(node.bindMatrix).invert();
  }
  return isDetached;
}

const _identMat4 = new THREE.Matrix4();
const _skinIdxVec = new THREE.Vector4();
const _skinWtVec = new THREE.Vector4();
const _skinBlendM = new THREE.Matrix4();
const _skinBoneM = new THREE.Matrix4();
const _skinDetachedBindInv = new THREE.Matrix4();
const _skinMat = new THREE.Matrix4();
const _skinNrmMat = new THREE.Matrix3();

/**
 * Computes the complete local-vertex -> world-space transform matrix for a skinned vertex
 * matching Three.js r187 `SkinnedMesh.getVertexPosition()` + `node.matrixWorld` semantics,
 * without mutating `node.bindMatrix`, `node.bindMatrixInverse`, or `skeleton.boneInverses`.
 */
function computeVertexWorldSkinMatrix(node, vi, outMat = _skinMat, isDetached = false) {
  const skeleton = node.skeleton;
  const geo = node.geometry;
  const skinIndex = geo.attributes.skinIndex;
  const skinWeight = geo.attributes.skinWeight;
  _skinIdxVec.fromBufferAttribute(skinIndex, vi);
  _skinWtVec.fromBufferAttribute(skinWeight, vi);
  const blend = _skinBlendM.elements;
  blend.fill(0);
  const bm = skeleton.boneMatrices;
  for (let j = 0; j < 4; j++) {
    const w = _skinWtVec.getComponent(j);
    if (w === 0) continue;
    const bi = _skinIdxVec.getComponent(j);
    if (bm && bm.length >= (bi + 1) * 16) {
      const off = bi * 16;
      for (let k = 0; k < 16; k++) blend[k] += w * bm[off + k];
    } else if (skeleton.bones?.[bi] && skeleton.boneInverses?.[bi]) {
      _skinBoneM.multiplyMatrices(skeleton.bones[bi].matrixWorld, skeleton.boneInverses[bi]);
      const be = _skinBoneM.elements;
      for (let k = 0; k < 16; k++) blend[k] += w * be[k];
    }
  }
  outMat.multiplyMatrices(_skinBlendM, node.bindMatrix || _identMat4);
  if (isDetached) {
    outMat.premultiply(_skinDetachedBindInv);
    outMat.premultiply(node.matrixWorld);
  }
  return outMat;
}

function applyMatrix4Normal(m4, normalVec) {
  if (Math.abs(m4.determinant()) > 1e-12) _skinNrmMat.getNormalMatrix(m4);
  else _skinNrmMat.setFromMatrix4(m4);
  normalVec.applyMatrix3(_skinNrmMat);
}

function getTriSkinNegDet(node, geo, triStart, isDetached = false) {
  const vi0 = geo.index ? geo.index.getX(triStart) : triStart;
  const sm = computeVertexWorldSkinMatrix(node, vi0, _skinMat, isDetached);
  return sm.determinant() < 0;
}

function getMatSgSummary(m) {
  const sg = m ? getShaderGraphForMaterial(m) : null;
  if (!sg) return null;
  try {
    return analyzeShaderProgramFlags(sg.compileToBytecode());
  } catch {
    return null;
  }
}

function computeRegularTlasKey(geo, mats, groups) {
  const pos = geo.attributes.position;
  const posVer = getAttrVersion(pos);
  const nrmVer = getAttrVersion(geo.attributes.normal);
  const idxVer = getAttrVersion(geo.index);
  const uvVer = getAttrVersion(geo.attributes.uv);
  const uv1Ver = getAttrVersion(geo.attributes.uv1);
  const colVer = getAttrVersion(geo.attributes.color);
  const vis = [];
  for (const g of groups) {
    const m = mats[g.materialIndex] || mats[0];
    if (m && m.visible !== false && Math.floor(g.count / 3) > 0) vis.push({ g, m });
  }
  if (!vis.length) return null;
  if (vis.length === 1) {
    const { g, m } = vis[0];
    const vc = (m.vertexColors && geo.attributes.color) ? 1 : 0;
    return `S|${geo.uuid}|${posVer}|${nrmVer}|${idxVer}|${g.start}:${g.count}|${m.flatShading ? 1 : 0}|${vc}|${uvVer}|${uv1Ver}|${colVer}`;
  }
  const gSig = vis.map(({ g, m }) => `${g.start}:${g.count}:${m.uuid}:${m.flatShading ? 1 : 0}:${m.vertexColors ? 1 : 0}`).join(',');
  return `M|${geo.uuid}|${posVer}|${nrmVer}|${idxVer}|${gSig}|${uvVer}|${uv1Ver}|${colVer}`;
}

function collectRegularTlasCounts(scene) {
  const regularKeyCounts = new Map();
  const nodeKeyCache = new WeakMap();
  const localObjNodes = new WeakSet();
  walkVisibleRenderNodes(scene, (node) => {
    if (!node.isMesh) return;
    const geo = node.geometry;
    if (!geo?.attributes?.position) return;
    if (node.isInstancedMesh || node.isSkinnedMesh || hasActiveMorphTargets(node, geo)) return;
    const matSrc = unwrapMeshMaterial(node);
    const mats = Array.isArray(matSrc) ? matSrc : [matSrc];
    const groups = resolveEffectiveGroups(geo, matSrc);
    let hasEm = false;
    let uses3d = false;
    for (const g of groups) {
      const m = mats[g.materialIndex] || mats[0];
      if (!m || m.visible === false || Math.floor(g.count / 3) <= 0) continue;
      const sf = getMatSgSummary(m);
      if (isEmissiveMaterial(m) || sf?.hasEmissive) hasEm = true;
      if (sf?.uses3dCoords) uses3d = true;
    }
    if (hasEm) return;
    if (uses3d) localObjNodes.add(node);
    const rk = computeRegularTlasKey(geo, mats, groups);
    if (rk) {
      regularKeyCounts.set(rk, (regularKeyCounts.get(rk) || 0) + 1);
      nodeKeyCache.set(node, rk);
    }
  });
  return { regularKeyCounts, nodeKeyCache, localObjNodes };
}

const REFIT_TEX_SLOTS = [
  'map', 'normalMap', 'roughnessMap', 'metalnessMap', 'emissiveMap',
  'aoMap', 'transmissionMap', 'clearcoatMap', 'alphaMap', 'specularIntensityMap',
  'clearcoatRoughnessMap', 'clearcoatNormalMap', 'lightMap', 'sheenColorMap',
  'sheenRoughnessMap', 'iridescenceMap', 'thicknessMap', 'specularColorMap',
  'iridescenceThicknessMap',
];

function formatMaterialRefitSig(g, m, sgSig, texSig) {
  const sss = resolveSubsurfaceMaterialParams(m);
  return [
    g.start, g.count, m.uuid, m.version,
    m.color?.getHex?.() ?? 0,
    m.emissive?.getHex?.() ?? 0, m.emissiveIntensity ?? 0,
    m.roughness ?? 0.5, m.metalness ?? 0,
    m.opacity ?? 1, m.transparent ? 1 : 0, m.alphaTest ?? 0,
    m.transmission ?? 0, m.ior ?? 1.5,
    m.clearcoat ?? 0, m.clearcoatRoughness ?? 0.1,
    m.sheen ?? 0, m.sheenRoughness ?? 0.5, m.sheenColor?.getHex?.() ?? 0xffffff,
    m.attenuationColor?.getHex?.() ?? 0xffffff,
    Number.isFinite(m.attenuationDistance) && m.attenuationDistance > 0 ? m.attenuationDistance : 0,
    m.thickness ?? 0, m.userData?.thinWalled ? 1 : 0,
    m.specularIntensity ?? 1.0, m.specularColor?.getHex?.() ?? 0xffffff,
    m.iridescence ?? 0, m.iridescenceIOR ?? 1.3, resolveIridescenceThickness(m),
    m.aoMapIntensity ?? 1.0, sss.subsurface,
    sss.radius[0], sss.radius[1], sss.radius[2], sss.scale, sss.anisotropy,
    m.normalScale?.x ?? 1, m.normalScale?.y ?? 1,
    m.anisotropy ?? 0, m.vertexColors ? 1 : 0, m.lightMapIntensity ?? 1,
    m.flatShading ? 1 : 0,
    sgSig, texSig,
  ].join(':');
}

function computeRefitSignature(scene, opts = {}) {
  const supportTlas = Boolean(opts.supportTlas);
  const parts = supportTlas ? ['TLAS:1'] : [];
  const tlasCounts = supportTlas ? collectRegularTlasCounts(scene) : null;
  walkVisibleRenderNodes(scene, (node) => {
    if (!node.isMesh) return;
    const geo = node.geometry;
    const pos = geo?.attributes?.position;
    if (!pos) return;
    const matSrc = unwrapMeshMaterial(node);
    const mats = Array.isArray(matSrc) ? matSrc : [matSrc];
    const groups = resolveEffectiveGroups(geo, matSrc);
    const uvVer = geo.attributes.uv ? `${getAttrVersion(geo.attributes.uv)}:${geo.attributes.uv.count}` : '-';
    const uv1Ver = geo.attributes.uv1 ? `${getAttrVersion(geo.attributes.uv1)}:${geo.attributes.uv1.count}` : '-';
    const colVer = geo.attributes.color ? `${getAttrVersion(geo.attributes.color)}:${geo.attributes.color.count}` : '-';
    const we = node.matrixWorld.elements;
    const wDet = we[0] * (we[5] * we[10] - we[6] * we[9]) - we[4] * (we[1] * we[10] - we[2] * we[9]) + we[8] * (we[1] * we[6] - we[2] * we[5]);
    const worldNeg = wDet < 0 ? 1 : 0;
    let instSig = '';
    if (node.isInstancedMesh) {
      const cnt = Math.max(0, Math.min(node.count | 0, node.instanceMatrix?.count ?? 0));
      let hasEmissive = false;
      let meshTris = 0;
      for (const g of groups) {
        const m = mats[g.materialIndex] || mats[0];
        if (!m || m.visible === false) continue;
        const c = Math.floor(g.count / 3);
        if (c > 0) {
          meshTris += c;
          if (isEmissiveMaterial(m) || getMatSgSummary(m)?.hasEmissive) hasEmissive = true;
        }
      }
      if (supportTlas && !(hasEmissive && meshTris * cnt <= 1024)) {
        const nrmVer = getAttrVersion(geo.attributes.normal);
        const idxVer = getAttrVersion(geo.index);
        instSig = `IT:${cnt}:${getAttrVersion(node.instanceColor)}:${nrmVer}:${idxVer}`;
      } else {
        let flipHash = 2166136261 >>> 0;
        const imArr = node.instanceMatrix.array;
        for (let i = 0; i < cnt; i++) {
          const b = i * 16;
          const iDet = imArr[b] * (imArr[b + 5] * imArr[b + 10] - imArr[b + 6] * imArr[b + 9])
            - imArr[b + 4] * (imArr[b + 1] * imArr[b + 10] - imArr[b + 2] * imArr[b + 9])
            + imArr[b + 8] * (imArr[b + 1] * imArr[b + 6] - imArr[b + 2] * imArr[b + 5]);
          const isNeg = (iDet < 0 ? 1 : 0) ^ worldNeg;
          flipHash = Math.imul(flipHash ^ isNeg, 16777619) >>> 0;
        }
        instSig = `I:${cnt}:${getAttrVersion(node.instanceColor)}:${flipHash}`;
      }
    } else {
      const rk = tlasCounts ? tlasCounts.nodeKeyCache.get(node) : null;
      const isSharedTlas = Boolean(rk && (tlasCounts.regularKeyCounts.get(rk) >= 2 || tlasCounts.localObjNodes?.has(node)));
      instSig = isSharedTlas ? `MT:${rk}` : (worldNeg ? 'M:-' : 'M:+');
    }
    parts.push(`${node.uuid}|${geo.uuid}|${uvVer}|${uv1Ver}|${colVer}|${instSig}`);
    for (const g of groups) {
      const m = mats[g.materialIndex] || mats[0];
      if (!m || m.visible === false) { parts.push('skip'); continue; }
      const sg = getShaderGraphForMaterial(m);
      const sgSig = sg ? `${sg.topologyRevision}:${sg.paramRevision}` : '';
      let texSig = '';
      for (let ti = 0; ti < REFIT_TEX_SLOTS.length; ti++) {
        const t = m[REFIT_TEX_SLOTS[ti]];
        if (!t) continue;
        texSig += `${ti}:${t.uuid}:${t.version}:${t.channel || 0}:${t.wrapS}:${t.wrapT}:${t.magFilter}:${t.repeat?.x},${t.repeat?.y},${t.offset?.x},${t.offset?.y},${t.rotation};`;
      }
      parts.push(formatMaterialRefitSig(g, m, sgSig, texSig));
    }
  });
  return parts.join('\n');
}

function buildSceneMaterialAndTextureRegistry() {
  const texMap = new Map();
  const texChunks = [];
  const texMetaRows = [];
  let texPixelOffset = 0;

  const encodeWrap = (w) => (w === THREE.ClampToEdgeWrapping ? 1 : (w === THREE.MirroredRepeatWrapping ? 2 : 0));

  const addTexture = (tex, srgbHint) => {
    if (!tex) return -1;
    if (tex.matrixAutoUpdate !== false && typeof tex.updateMatrix === 'function') {
      tex.updateMatrix();
    }
    const rawData = tex.image?.data;
    const isFloatOrHalf = Boolean(rawData && (rawData instanceof Float32Array || rawData instanceof Uint16Array));
    const texCS = tex.colorSpace || '';
    const srgbColorSpace = THREE.SRGBColorSpace || 'srgb';
    const linearColorSpace = THREE.LinearSRGBColorSpace || 'srgb-linear';
    let effectiveSrgb = Boolean(srgbHint);
    let encodeLinearToSrgb = false;
    if (isFloatOrHalf) {
      if (srgbHint && texCS !== srgbColorSpace) {
        encodeLinearToSrgb = true;
        effectiveSrgb = true;
      } else if (!srgbHint) {
        effectiveSrgb = false;
      }
    } else if (texCS === linearColorSpace) {
      effectiveSrgb = false;
    } else if (texCS === srgbColorSpace) {
      effectiveSrgb = true;
    }
    const ch = Math.max(0, Math.min(7, Number(tex.channel) || 0));
    const ws = encodeWrap(tex.wrapS);
    const wt = encodeWrap(tex.wrapT);
    const nearest = tex.magFilter === THREE.NearestFilter ? 1 : 0;
    const me = tex.matrix?.elements;
    const e0 = me ? me[0] : 1;
    const e1 = me ? me[1] : 0;
    const e3 = me ? me[3] : 0;
    const e4 = me ? me[4] : 1;
    const e6 = me ? me[6] : 0;
    const e7 = me ? me[7] : 0;
    const key = `${tex.uuid}:${effectiveSrgb ? 1 : 0}:${encodeLinearToSrgb ? 1 : 0}:${ch}:${ws}:${wt}:${nearest}:${e0.toFixed(4)},${e1.toFixed(4)},${e3.toFixed(4)},${e4.toFixed(4)},${e6.toFixed(4)},${e7.toFixed(4)}`;
    if (texMap.has(key)) return texMap.get(key);
    const extracted = extractTexturePixels(tex, encodeLinearToSrgb);
    if (!extracted) return -1;
    const id = texMetaRows.length;
    texMap.set(key, id);
    texChunks.push(extracted.rgba);
    const flags = (effectiveSrgb ? 1 : 0) | (ch << 1) | (ws << 4) | (wt << 6) | (nearest << 8);
    texMetaRows.push([
      texPixelOffset,
      extracted.w,
      extracted.h,
      flags,
      floatToU32Bits(e0),
      floatToU32Bits(e1),
      floatToU32Bits(e3),
      floatToU32Bits(e4),
      floatToU32Bits(e6),
      floatToU32Bits(e7),
    ]);
    texPixelOffset += extracted.w * extracted.h;
    return id;
  };

  const materialRow = (m) => {
    const row = new Float32Array(MAT_STRIDE);
    const color = m.color || new THREE.Color(0.8, 0.8, 0.8);
    row.set([color.r, color.g, color.b], 0);
    row[3] = m.metalness ?? 0;
    row[4] = m.roughness ?? 0.5;
    if (m.emissive) {
      const k = m.emissiveIntensity ?? 1;
      row.set([m.emissive.r * k, m.emissive.g * k, m.emissive.b * k], 5);
    }
    row[8] = m.transmission ?? 0;
    row[9] = m.ior ?? 1.5;
    row[10] = (m.transparent || (m.opacity !== undefined && m.opacity < 1) || (m.alphaTest > 0))
      ? Math.max(0, Math.min(1, m.opacity ?? 1))
      : 1;

    row[11] = addTexture(m.map, true);
    row[12] = addTexture(m.normalMap, false);
    row[13] = addTexture(m.roughnessMap, false);
    row[14] = addTexture(m.metalnessMap, false);
    row[15] = addTexture(m.emissiveMap, true);
    row[16] = m.clearcoat ?? 0;
    row[17] = m.clearcoatRoughness ?? 0.1;
    row[18] = m.sheen ?? 0;
    row[19] = m.sheenRoughness ?? 0.5;
    if (m.sheenColor) row.set([m.sheenColor.r, m.sheenColor.g, m.sheenColor.b], 20);
    else row.set([1, 1, 1], 20);

    const sss = resolveSubsurfaceMaterialParams(m);
    const useSssSlots = sss.subsurface > 0 && (m.transmission ?? 0) <= 0.001;
    if (useSssSlots) {
      row.set(sss.radius, 23);
      row[26] = sss.scale;
    } else {
      if (m.attenuationColor) row.set([m.attenuationColor.r, m.attenuationColor.g, m.attenuationColor.b], 23);
      else row.set([1, 1, 1], 23);
      row[26] = Number.isFinite(m.attenuationDistance) && m.attenuationDistance > 0 ? m.attenuationDistance : 0;
    }
    row[27] = Number.isFinite(m.normalScale?.x) ? m.normalScale.x : 1;
    row[28] = m.anisotropy ?? 0;
    row[29] = sss.subsurface;
    row[30] = Number.isFinite(m.normalScale?.y) ? m.normalScale.y : (Number.isFinite(m.normalScale?.x) ? m.normalScale.x : 1);
    row[31] = (Number(m.alphaTest) > 0) ? Math.max(0, Math.min(1, Number(m.alphaTest))) : 0;
    row[32] = m.specularIntensity ?? 1.0;
    if (m.specularColor) row.set([m.specularColor.r, m.specularColor.g, m.specularColor.b], 33);
    else row.set([1, 1, 1], 33);
    row[36] = m.iridescence ?? 0;
    row[37] = m.iridescenceIOR ?? 1.3;
    row[38] = resolveIridescenceThickness(m);
    const transVal = Number(m.transmission) || 0;
    const isThinWalled = !useSssSlots && transVal > 0.001 && m.userData?.thinWalled === true;
    row[39] = useSssSlots ? sss.anisotropy : (isThinWalled ? -1.0 : (m.thickness ?? 0));
    row[40] = addTexture(m.aoMap, false);
    row[41] = m.aoMapIntensity ?? 1.0;
    row[42] = addTexture(m.transmissionMap, false);
    row[43] = addTexture(m.clearcoatMap, false);
    row[44] = addTexture(m.alphaMap, false);
    row[45] = addTexture(m.specularIntensityMap, false);
    row[46] = addTexture(m.clearcoatRoughnessMap, false);
    row[47] = addTexture(m.clearcoatNormalMap, false);
    row[48] = addTexture(m.lightMap, true);
    row[49] = m.lightMapIntensity ?? 1.0;
    row[50] = addTexture(m.sheenColorMap, true);
    row[51] = addTexture(m.sheenRoughnessMap, false);
    row[52] = addTexture(m.iridescenceMap, false);
    row[53] = addTexture(m.thicknessMap, false);
    row[54] = addTexture(m.specularColorMap, true);
    row[55] = addTexture(m.iridescenceThicknessMap, false);
    return row;
  };

  const matIndex = new Map();
  const tintedMatIndex = new Map();
  const matRows = [];
  const shaderProgs = [];
  const matInvWorlds = [];
  const sgFlagsCache = new Map();

  const getMatSgFlags = (m) => {
    if (!m) return null;
    if (sgFlagsCache.has(m)) return sgFlagsCache.get(m);
    const sg = getShaderGraphForMaterial(m);
    if (!sg) { sgFlagsCache.set(m, null); return null; }
    let flags = null;
    try { flags = analyzeShaderProgramFlags(sg.compileToBytecode()); } catch { flags = null; }
    sgFlagsCache.set(m, flags);
    return flags;
  };

  const registerMaterial = (mat, tintColor = null) => {
    if (!tintColor && matIndex.has(mat)) return matIndex.get(mat);
    let tintKey = null;
    if (tintColor) {
      const rQ = Math.round(Math.max(0, tintColor.r) * 1000);
      const gQ = Math.round(Math.max(0, tintColor.g) * 1000);
      const bQ = Math.round(Math.max(0, tintColor.b) * 1000);
      tintKey = `${mat.uuid}:${rQ},${gQ},${bQ}`;
      if (tintedMatIndex.has(tintKey)) return tintedMatIndex.get(tintKey);
    }
    const mIdx = matRows.length;
    const row = materialRow(mat);
    if (tintColor) {
      row[0] *= tintColor.r;
      row[1] *= tintColor.g;
      row[2] *= tintColor.b;
      tintedMatIndex.set(tintKey, mIdx);
    } else {
      matIndex.set(mat, mIdx);
    }
    matRows.push(row);
    const sg = getShaderGraphForMaterial(mat);
    if (sg) {
      const prog = sg.compileToBytecode((snode) => {
        const slot = snode.props?.slot;
        const tex = slot === 'normal' ? mat.normalMap
          : (slot === 'roughness' ? mat.roughnessMap
            : (slot === 'metalness' ? mat.metalnessMap
              : (slot === 'emissive' ? mat.emissiveMap
                : (slot === 'ao' ? mat.aoMap
                  : (slot === 'alpha' ? mat.alphaMap : mat.map)))));
        const linearCS = THREE.LinearSRGBColorSpace || 'srgb-linear';
        const sgSrgb = tex?.colorSpace === linearCS ? false : (snode.props?.srgb !== false);
        return addTexture(tex, sgSrgb);
      });
      shaderProgs[mIdx] = { ops: prog.ops, consts: prog.consts };
    } else {
      shaderProgs[mIdx] = null;
    }
    matInvWorlds[mIdx] = null;
    return mIdx;
  };

  const finalize = () => {
    const texData = new Uint8Array(texPixelOffset * 4);
    let txOff = 0;
    for (const chunk of texChunks) { texData.set(chunk, txOff); txOff += chunk.length; }
    const texMetas = new Uint32Array(texMetaRows.length * 10);
    for (let i = 0; i < texMetaRows.length; i++) texMetas.set(texMetaRows[i], i * 10);

    const mats = new Float32Array(Math.max(1, matRows.length) * MAT_STRIDE);
    if (matRows.length === 0) {
      mats.set([0.8, 0.8, 0.8, 0, 0.5, 0, 0, 0, 0, 1.5, 1, -1, -1, -1, -1, -1], 0);
      mats.fill(-1, 40, 49);
    } else {
      for (let i = 0; i < matRows.length; i++) mats.set(matRows[i], i * MAT_STRIDE);
    }
    return { mats, shaderProgs, matInvWorlds, textures: { data: texData, metas: texMetas, count: texMetaRows.length } };
  };

  const _invM = new THREE.Matrix4();
  const recordWorldInv = (mIdx, matrixWorld) => {
    if (shaderProgs[mIdx] && !matInvWorlds[mIdx] && matrixWorld) {
      _invM.copy(matrixWorld).invert();
      const te = _invM.elements;
      matInvWorlds[mIdx] = new Float32Array([
        te[0], te[4], te[8], te[12],
        te[1], te[5], te[9], te[13],
        te[2], te[6], te[10], te[14],
      ]);
    }
  };

  return { registerMaterial, getMatSgFlags, recordWorldInv, finalize };
}

function copyAttrIntoScratch(kernel, geo, includeExtras = true, needVcol = false) {
  const posAttr = geo.attributes.position;
  const nrmAttr = geo.attributes.normal;
  const uvAttr = includeExtras ? geo.attributes.uv : null;
  const uv1Attr = includeExtras ? geo.attributes.uv1 : null;
  const colAttr = (includeExtras && needVcol) ? geo.attributes.color : null;
  const idxAttr = geo.index;

  const isInterleavedPos = Boolean(posAttr.isInterleavedBufferAttribute);
  const nv = posAttr.count;
  const posLen = nv * 3;
  const nrmLen = nrmAttr ? nv * 3 : 0;
  const uvLen = uvAttr ? nv * 2 : 0;
  const uv1Len = uv1Attr ? nv * 2 : 0;
  const colStride = colAttr ? (colAttr.itemSize || 3) : 0;
  const colLen = colAttr ? nv * colStride : 0;
  const idxLen = idxAttr ? idxAttr.count : 0;

  const scr = kernel.allocAbiScratch(posLen, nrmLen, uvLen, uv1Len, colLen, idxLen);

  const blastFloatAttr = (attr, dst, stride) => {
    if (!attr || !dst) return;
    if (!attr.isInterleavedBufferAttribute && attr.array instanceof Float32Array && attr.array.length >= nv * stride) {
      dst.set(attr.array.subarray(0, nv * stride));
      return;
    }
    // Three.js getX/Y/Z/W() already denormalizes normalized integer attributes
    for (let i = 0; i < nv; i++) {
      const o = i * stride;
      dst[o] = attr.getX(i);
      dst[o + 1] = attr.getY(i);
      if (stride >= 3) dst[o + 2] = attr.getZ(i);
      if (stride >= 4) dst[o + 3] = attr.getW(i);
    }
  };

  if (!isInterleavedPos && posAttr.array instanceof Float32Array && posAttr.array.length >= posLen) {
    scr.pos.set(posAttr.array.subarray(0, posLen));
  } else {
    blastFloatAttr(posAttr, scr.pos, 3);
  }
  if (nrmAttr) blastFloatAttr(nrmAttr, scr.nrm, 3);
  if (uvAttr) blastFloatAttr(uvAttr, scr.uv, 2);
  if (uv1Attr) blastFloatAttr(uv1Attr, scr.uv1, 2);
  if (colAttr) {
    if (!colAttr.isInterleavedBufferAttribute && colAttr.array instanceof Float32Array && colAttr.array.length >= colLen) {
      scr.col.set(colAttr.array.subarray(0, colLen));
    } else {
      const invC = getColorDenormScale(colAttr);
      for (let i = 0; i < nv; i++) {
        const o = i * colStride;
        scr.col[o] = colAttr.getX(i) * invC;
        scr.col[o + 1] = colAttr.getY(i) * invC;
        scr.col[o + 2] = colAttr.getZ(i) * invC;
        if (colStride >= 4) scr.col[o + 3] = colAttr.getW(i) * invC;
      }
    }
  }
  if (idxAttr && scr.idx) {
    const srcIdx = idxAttr.array;
    if (srcIdx instanceof Uint32Array) {
      scr.idx.set(srcIdx.subarray(0, idxLen));
    } else if (srcIdx instanceof Uint16Array || srcIdx instanceof Uint8Array) {
      scr.idx.set(srcIdx.subarray(0, idxLen));
    } else {
      for (let i = 0; i < idxLen; i++) scr.idx[i] = idxAttr.getX(i);
    }
  }
  return {
    hasNrm: Boolean(nrmAttr),
    hasUv: Boolean(uvAttr),
    hasUv1: Boolean(uv1Attr),
    colStride,
    hasIdx: Boolean(idxAttr),
  };
}

function pushPretransformedGroupToScratch(kernel, node, geo, g, count, matId, mat) {
  const pos = geo.attributes.position;
  const norm = geo.attributes.normal;
  const uvAttr = geo.attributes.uv;
  const uv1Attr = geo.attributes.uv1 || uvAttr;
  const colAttr = mat.vertexColors ? geo.attributes.color : null;
  const isSkinned = Boolean(
    node.isSkinnedMesh && node.skeleton && geo.attributes.skinIndex && geo.attributes.skinWeight && typeof node.applyBoneTransform === 'function'
  );
  const skinDetached = isSkinned ? prepareSkinnedMeshContext(node) : false;

  const influences = node.morphTargetInfluences;
  const morphPosAttrs = geo.morphAttributes?.position;
  const morphNrmAttrs = geo.morphAttributes?.normal;
  const morphRelative = Boolean(geo.morphTargetsRelative);
  const activeMorphPos = [];
  const activeMorphNrm = [];
  if (influences?.length) {
    if (morphPosAttrs?.length) {
      for (let m = 0; m < morphPosAttrs.length; m++) if (influences[m]) activeMorphPos.push([morphPosAttrs[m], influences[m]]);
    }
    if (norm && !mat.flatShading && morphNrmAttrs?.length) {
      for (let m = 0; m < morphNrmAttrs.length; m++) if (influences[m]) activeMorphNrm.push([morphNrmAttrs[m], influences[m]]);
    }
  }

  const nv = count * 3;
  const useSmooth = Boolean(norm && !mat.flatShading);
  const colStride = colAttr ? (colAttr.itemSize || 3) : 0;
  const scr = kernel.allocAbiScratch(nv * 3, useSmooth ? nv * 3 : 0, uvAttr ? nv * 2 : 0, uv1Attr ? nv * 2 : 0, colAttr ? nv * colStride : 0, 0);

  const nm = new THREE.Matrix3().getNormalMatrix(node.matrixWorld);
  const flipWinding = node.matrixWorld.determinant() < 0;
  const v = new THREE.Vector3();
  const v2 = new THREE.Vector3();

  for (let t = 0; t < count; t++) {
    const triFlip = isSkinned ? getTriSkinNegDet(node, geo, g.start + t * 3, skinDetached) : flipWinding;
    for (let k = 0; k < 3; k++) {
      const srcK = triFlip ? (k === 1 ? 2 : (k === 2 ? 1 : 0)) : k;
      const vi = geo.index ? geo.index.getX(g.start + t * 3 + srcK) : g.start + t * 3 + srcK;
      const di = t * 3 + k;
      v.fromBufferAttribute(pos, vi);
      if (activeMorphPos.length) {
        const bx = v.x, by = v.y, bz = v.z;
        for (const [attr, w] of activeMorphPos) {
          if (morphRelative) { v.x += attr.getX(vi) * w; v.y += attr.getY(vi) * w; v.z += attr.getZ(vi) * w; }
          else { v.x += (attr.getX(vi) - bx) * w; v.y += (attr.getY(vi) - by) * w; v.z += (attr.getZ(vi) - bz) * w; }
        }
      }
      if (isSkinned) {
        const wmSkin = computeVertexWorldSkinMatrix(node, vi, _skinMat, skinDetached);
        v.applyMatrix4(wmSkin);
      } else {
        v.applyMatrix4(node.matrixWorld);
      }
      scr.pos[di * 3] = v.x; scr.pos[di * 3 + 1] = v.y; scr.pos[di * 3 + 2] = v.z;

      if (useSmooth && scr.nrm) {
        v2.fromBufferAttribute(norm, vi);
        if (activeMorphNrm.length) {
          const bnx = v2.x, bny = v2.y, bnz = v2.z;
          for (const [attr, w] of activeMorphNrm) {
            if (morphRelative) { v2.x += attr.getX(vi) * w; v2.y += attr.getY(vi) * w; v2.z += attr.getZ(vi) * w; }
            else { v2.x += (attr.getX(vi) - bnx) * w; v2.y += (attr.getY(vi) - bny) * w; v2.z += (attr.getZ(vi) - bnz) * w; }
          }
          if (v2.lengthSq() > 1e-12) v2.normalize();
        }
        if (isSkinned) applyMatrix4Normal(_skinMat, v2);
        else v2.applyMatrix3(nm);
        const nl = v2.length() || 1;
        scr.nrm[di * 3] = v2.x / nl; scr.nrm[di * 3 + 1] = v2.y / nl; scr.nrm[di * 3 + 2] = v2.z / nl;
      }
      if (uvAttr && scr.uv) {
        scr.uv[di * 2] = uvAttr.getX(vi); scr.uv[di * 2 + 1] = uvAttr.getY(vi);
      }
      if (uv1Attr && scr.uv1) {
        scr.uv1[di * 2] = uv1Attr.getX(vi); scr.uv1[di * 2 + 1] = uv1Attr.getY(vi);
      }
      if (colAttr && scr.col) {
        const invC = getColorDenormScale(colAttr);
        scr.col[di * colStride] = colAttr.getX(vi) * invC;
        scr.col[di * colStride + 1] = colAttr.getY(vi) * invC;
        scr.col[di * colStride + 2] = colAttr.getZ(vi) * invC;
        if (colStride >= 4) scr.col[di * colStride + 3] = colAttr.getW(vi) * invC;
      }
    }
  }
  kernel.pushAbiWorldPretransformed({
    triCount: count,
    hasNrm: useSmooth,
    hasUv: Boolean(uvAttr),
    hasUv1: Boolean(uv1Attr),
    colStride,
    matId,
    flat: Boolean(mat.flatShading),
    useVcol: Boolean(colAttr),
  });
}

/**
 * Zero-copy Stage 2 Scene ABI Packer (`WebGPUPathTracer` + Rust CPU via `RenderKernel`).
 * Blasts raw BufferAttribute typed arrays directly into pinned WASM linear memory,
 * avoiding per-triangle JS loops & JS BVH/TLAS/LightBVH heap churn.
 */
export function packSceneToRustAbi(kernel, {
  scene,
  camera,
  width,
  height,
  maxTriangles = RUST_LIMITS.maxTriangles,
  transparent = false,
  shutter = 0,
  supportTlas = true,
  maxInstances = 250_000,
  maxLightTexDim = 2048,
  buildCpuScene = false,
  prevPacked = null,
}) {
  if (!kernel?.hasSceneAbi) {
    throw new Error('packSceneToRustAbi requires a RenderKernel compiled with Stage 2 Scene ABI.');
  }
  scene.updateMatrixWorld(true);
  camera.updateMatrixWorld(true);

  const reg = buildSceneMaterialAndTextureRegistry();
  const regularKeyCounts = supportTlas ? new Map() : null;
  const nodeInfos = [];
  if (supportTlas) {
    walkVisibleRenderNodes(scene, (node) => {
      if (!node.isMesh) return;
      const geo = node.geometry;
      if (!geo?.attributes?.position) return;
      const matSrc = unwrapMeshMaterial(node);
      const mats = Array.isArray(matSrc) ? matSrc : [matSrc];
      const groups = resolveEffectiveGroups(geo, matSrc);
      const visGroups = [];
      let meshTris = 0;
      let hasEmissive = false;
      let needsLocalObjTlas = false;
      for (const g of groups) {
        const m = mats[g.materialIndex] || mats[0];
        if (!m || m.visible === false) continue;
        const count = Math.floor(g.count / 3);
        if (count > 0) {
          visGroups.push({ g, mat: m, count });
          meshTris += count;
          const sgFlags = reg.getMatSgFlags(m);
          if (isEmissiveMaterial(m) || sgFlags?.hasEmissive) hasEmissive = true;
          if (sgFlags?.uses3dCoords) needsLocalObjTlas = true;
        }
      }
      if (!visGroups.length) return;
      let regKey = null;
      if (!node.isInstancedMesh && !node.isSkinnedMesh && !hasActiveMorphTargets(node, geo) && !hasEmissive) {
        regKey = computeRegularTlasKey(geo, mats, groups);
        if (regKey) regularKeyCounts.set(regKey, (regularKeyCounts.get(regKey) || 0) + 1);
      }
      nodeInfos.push({ node, geo, visGroups, meshTris, hasEmissive, regKey, needsLocalObjTlas });
    });
  }

  let worldTrisHint = 0;
  let uniqueBlasTris = 0;
  let effectiveTlasTris = 0;
  let instHint = 0;
  const countedKeys = new Set();
  const nodeRoutes = supportTlas ? new WeakMap() : null;

  if (supportTlas) {
    for (const info of nodeInfos) {
      const { node, visGroups, meshTris, hasEmissive, regKey, needsLocalObjTlas } = info;
      if (node.isInstancedMesh) {
        const ic = Math.max(0, Math.min(node.count | 0, node.instanceMatrix?.count ?? 0));
        if (ic <= 0) continue;
        if (!(hasEmissive && meshTris * ic <= 1024)) {
          const singleMat = visGroups.length === 1;
          const bKey = singleMat
            ? computeRegularTlasKey(node.geometry, [visGroups[0].mat], [visGroups[0].g])
            : computeRegularTlasKey(node.geometry, visGroups.map((v2) => v2.mat), visGroups.map((v2, idx) => ({ ...v2.g, materialIndex: idx })));
          if (!countedKeys.has(bKey)) { countedKeys.add(bKey); uniqueBlasTris += meshTris; }
          instHint += ic;
          effectiveTlasTris += meshTris * ic;
          nodeRoutes.set(node, { mode: 'tlas-inst', instCount: ic, bKey, singleMat, visGroups });
          continue;
        }
        worldTrisHint += meshTris * ic;
        nodeRoutes.set(node, { mode: 'world' });
        continue;
      }
      if (regKey && (regularKeyCounts.get(regKey) >= 2 || needsLocalObjTlas)) {
        if (!countedKeys.has(regKey)) { countedKeys.add(regKey); uniqueBlasTris += meshTris; }
        instHint += 1;
        effectiveTlasTris += meshTris;
        nodeRoutes.set(node, { mode: 'tlas-reg', bKey: regKey, singleMat: visGroups.length === 1, visGroups });
        continue;
      }
      worldTrisHint += meshTris;
      nodeRoutes.set(node, { mode: 'world' });
    }
    if (worldTrisHint + uniqueBlasTris > maxTriangles) {
      throw new Error(`Scene exceeds ${maxTriangles.toLocaleString()} unique triangles.`);
    }
    if (instHint > maxInstances) {
      throw new Error(`Scene exceeds ${maxInstances.toLocaleString()} TLAS instances.`);
    }
  }

  kernel.pinAbi(Math.min(24 * 1024 * 1024, Math.max(2 * 1024 * 1024, (worldTrisHint + uniqueBlasTris) * 160)));
  kernel.beginAbi(worldTrisHint, instHint);

  const refitSig = computeRefitSignature(scene, { supportTlas: Boolean(supportTlas && instHint > 0) });
  const curInstMatrices = (supportTlas && instHint > 0) ? new Float32Array(instHint * 16) : null;
  const prevInstMatrices = (
    curInstMatrices &&
    prevPacked?._tlasCurMatrices?.length === curInstMatrices.length &&
    prevPacked.refitSig === refitSig
  ) ? prevPacked._tlasCurMatrices : null;
  let instCursor = 0;

  const lights = [];
  const lightStableIds = [];
  const wpos = new THREE.Vector3(), quat = new THREE.Quaternion(), scl = new THREE.Vector3();
  const instMat = new THREE.Matrix4(), instWorld = new THREE.Matrix4();
  let worldTriCount = 0;
  let skipped = 0;
  const blasSummaryList = [];
  const blasKeySeen = new Set();
  let worldSigLo = 2166136261 >>> 0;
  let worldSigHi = 0x9e3779b9 >>> 0;
  const feedWorldSigStr = (str, extra = 0) => {
    worldSigHi = Math.imul(worldSigHi ^ (extra >>> 0), 2246822519) >>> 0;
    for (let i = 0; i < str.length; i++) {
      const c = str.charCodeAt(i);
      worldSigLo = Math.imul(worldSigLo ^ c, 16777619) >>> 0;
      worldSigHi = Math.imul(worldSigHi ^ ((c << 7) | (i & 0xFF)), 2246822519) >>> 0;
    }
  };

  walkVisibleRenderNodes(scene, (node) => {
    if (node.isLight) {
      packLightNode(node, lights, wpos, quat, scl, lightStableIds);
      return;
    }
    if (!node.isMesh) return;
    const geo = node.geometry;
    if (!geo?.attributes?.position) return;

    const matSrc = unwrapMeshMaterial(node);
    const mats = Array.isArray(matSrc) ? matSrc : [matSrc];
    const groups = resolveEffectiveGroups(geo, matSrc);
    const route = nodeRoutes ? nodeRoutes.get(node) : null;

    if (route && (route.mode === 'tlas-inst' || route.mode === 'tlas-reg')) {
      const matSig = route.singleMat ? '' : route.visGroups.map((vg) => reg.registerMaterial(vg.mat, null)).join(',');
      const fullKeyStr = matSig ? `${route.bKey}|mids:${matSig}` : route.bKey;
      const [keyLo, keyHi] = hashStringPair64(fullKeyStr);
      let blasIdx = kernel.findAbiBlas(keyLo, keyHi);
      if (blasIdx < 0) {
        const needVc = Boolean(geo.attributes.color) && route.visGroups.some((vg) => vg.mat.vertexColors);
        const infoScr = copyAttrIntoScratch(kernel, geo, true, needVc);
        const groupsU32 = new Uint32Array(route.visGroups.length * 5);
        for (let gi = 0; gi < route.visGroups.length; gi++) {
          const vg = route.visGroups[gi];
          const mid = reg.registerMaterial(vg.mat, null);
          groupsU32[gi * 5] = vg.g.start;
          groupsU32[gi * 5 + 1] = vg.count;
          groupsU32[gi * 5 + 2] = mid;
          groupsU32[gi * 5 + 3] = vg.mat.flatShading ? 1 : 0;
          groupsU32[gi * 5 + 4] = vg.mat.vertexColors ? 1 : 0;
        }
        blasIdx = kernel.pushAbiBlasFromScratch(keyLo, keyHi, { ...infoScr, groupsU32 });
      } else {
        for (const vg of route.visGroups) reg.registerMaterial(vg.mat, null);
      }
      if (!blasKeySeen.has(fullKeyStr)) {
        blasKeySeen.add(fullKeyStr);
        let tc = 0;
        for (const vg of route.visGroups) tc += vg.count;
        blasSummaryList.push({ key: route.bKey, matSig, triCount: tc, keyLo, keyHi });
      }
      const singleMatId = route.singleMat ? reg.registerMaterial(route.visGroups[0].mat, null) : -1;
      if (route.mode === 'tlas-reg') {
        const m16 = node.matrixWorld.elements;
        if (curInstMatrices && instCursor < instHint) curInstMatrices.set(m16, instCursor * 16);
        const pm16 = prevInstMatrices ? prevInstMatrices.subarray(instCursor * 16, instCursor * 16 + 16) : null;
        kernel.pushAbiInstance(blasIdx, m16, pm16, singleMatId, [1, 1, 1]);
        instCursor++;
      } else {
        const ic = route.instCount;
        const imArr = node.instanceMatrix.array;
        const icArr = node.instanceColor ? node.instanceColor.array : null;
        const nw = node.matrixWorld.elements;
        const isIdW = nw[0] === 1 && nw[1] === 0 && nw[2] === 0 && nw[3] === 0 &&
          nw[4] === 0 && nw[5] === 1 && nw[6] === 0 && nw[7] === 0 &&
          nw[8] === 0 && nw[9] === 0 && nw[10] === 1 && nw[11] === 0 &&
          nw[12] === 0 && nw[13] === 0 && nw[14] === 0 && nw[15] === 1;
        for (let i = 0; i < ic; i++) {
          let m16;
          if (isIdW) {
            m16 = imArr.subarray(i * 16, i * 16 + 16);
          } else {
            instMat.fromArray(imArr, i * 16);
            instWorld.multiplyMatrices(node.matrixWorld, instMat);
            m16 = instWorld.elements;
          }
          if (curInstMatrices && instCursor < instHint) curInstMatrices.set(m16, instCursor * 16);
          const pm16 = prevInstMatrices ? prevInstMatrices.subarray(instCursor * 16, instCursor * 16 + 16) : null;
          const tint = icArr ? [icArr[i * 3], icArr[i * 3 + 1], icArr[i * 3 + 2]] : [1, 1, 1];
          kernel.pushAbiInstance(blasIdx, m16, pm16, singleMatId, tint);
          instCursor++;
        }
      }
      return;
    }

    // World-routed meshes (regular unique or skinned/morphed or small instanced emissives)
    const isDynamicDeform = Boolean(node.isSkinnedMesh && node.skeleton) || hasActiveMorphTargets(node, geo);
    const visWorldGroups = [];
    for (const g of groups) {
      const mat = mats[g.materialIndex] || mats[0];
      if (!mat || mat.visible === false) { skipped += Math.floor(g.count / 3); continue; }
      const count = Math.floor(g.count / 3);
      if (count > 0) visWorldGroups.push({ g, mat, count });
    }
    if (!visWorldGroups.length) return;

    if (!isDynamicDeform && !node.isInstancedMesh) {
      const needVc = Boolean(geo.attributes.color) && visWorldGroups.some((vg) => vg.mat.vertexColors);
      const infoScr = copyAttrIntoScratch(kernel, geo, true, needVc);
      const worldNeg = node.matrixWorld.determinant() < 0 ? 1 : 0;
      for (const { g, mat, count } of visWorldGroups) {
        if (worldTriCount + count > maxTriangles) throw new Error(`Scene exceeds ${maxTriangles.toLocaleString()} triangles.`);
        const matId = reg.registerMaterial(mat, null);
        reg.recordWorldInv(matId, node.matrixWorld);
        feedWorldSigStr(`${node.uuid}|${geo.uuid}|${g.start}:${count}|${matId}|${worldNeg}|${mat.flatShading ? 1 : 0}`, count);
        kernel.pushAbiWorldFromScratch({
          ...infoScr,
          triStart: g.start,
          triCount: count,
          matId,
          flat: Boolean(mat.flatShading),
          useVcol: Boolean(needVc && mat.vertexColors),
          m16: node.matrixWorld.elements,
        });
        worldTriCount += count;
      }
      return;
    }

    if (node.isInstancedMesh) {
      const instCount = Math.max(0, Math.min(node.count | 0, node.instanceMatrix?.count ?? 0));
      if (instCount <= 0) return;
      const icArr = node.instanceColor ? node.instanceColor.array : null;
      const imArr = node.instanceMatrix.array;
      const needVc = Boolean(geo.attributes.color) && visWorldGroups.some((vg) => vg.mat.vertexColors);
      const infoScr = copyAttrIntoScratch(kernel, geo, true, needVc);
      const cTmp = new THREE.Color();
      const worldNeg = node.matrixWorld.determinant() < 0 ? 1 : 0;
      let flipHash = 2166136261 >>> 0;
      for (let i = 0; i < instCount; i++) {
        const b = i * 16;
        const iDet = imArr[b] * (imArr[b + 5] * imArr[b + 10] - imArr[b + 6] * imArr[b + 9])
          - imArr[b + 4] * (imArr[b + 1] * imArr[b + 10] - imArr[b + 2] * imArr[b + 9])
          + imArr[b + 8] * (imArr[b + 1] * imArr[b + 6] - imArr[b + 2] * imArr[b + 5]);
        const isNeg = (iDet < 0 ? 1 : 0) ^ worldNeg;
        flipHash = Math.imul(flipHash ^ isNeg, 16777619) >>> 0;
      }
      for (const { g, mat, count } of visWorldGroups) {
        if (worldTriCount + count * instCount > maxTriangles) throw new Error(`Scene exceeds ${maxTriangles.toLocaleString()} triangles.`);
        feedWorldSigStr(`WI|${node.uuid}|${geo.uuid}|${g.start}:${count}|${instCount}|${worldNeg}|${flipHash}`, count * instCount);
        if (!icArr) {
          const matId = reg.registerMaterial(mat, null);
          kernel.pushAbiWorldInstancedFromScratch({
            ...infoScr,
            triStart: g.start,
            triCount: count,
            matId,
            flat: Boolean(mat.flatShading),
            useVcol: Boolean(needVc && mat.vertexColors),
            worldM16: node.matrixWorld.elements,
            instMatrices: imArr,
            instCount,
          });
          worldTriCount += count * instCount;
        } else {
          for (let ii = 0; ii < instCount; ii++) {
            cTmp.setRGB(icArr[ii * 3], icArr[ii * 3 + 1], icArr[ii * 3 + 2]);
            const matId = reg.registerMaterial(mat, cTmp);
            kernel.pushAbiWorldInstancedFromScratch({
              ...infoScr,
              triStart: g.start,
              triCount: count,
              matId,
              flat: Boolean(mat.flatShading),
              useVcol: Boolean(needVc && mat.vertexColors),
              worldM16: node.matrixWorld.elements,
              instMatrices: imArr.subarray(ii * 16, ii * 16 + 16),
              instCount: 1,
            });
            worldTriCount += count;
          }
        }
      }
      return;
    }

    // Rare SkinnedMesh or active MorphTarget mesh: evaluate pose/morphs in JS and blast to scratch
    const dynNeg = node.matrixWorld.determinant() < 0 ? 1 : 0;
    for (const { g, mat, count } of visWorldGroups) {
      if (worldTriCount + count > maxTriangles) throw new Error(`Scene exceeds ${maxTriangles.toLocaleString()} triangles.`);
      const matId = reg.registerMaterial(mat, null);
      feedWorldSigStr(`WD|${node.uuid}|${geo.uuid}|${g.start}:${count}|${matId}|${dynNeg}`, count);
      pushPretransformedGroupToScratch(kernel, node, geo, g, count, matId, mat);
      worldTriCount += count;
    }
  });

  const { mats, shaderProgs, matInvWorlds, textures } = reg.finalize();
  const lightsOut = new Float32Array(lights.length * LIGHT_STRIDE);
  for (let i = 0; i < lights.length; i++) lightsOut.set(lights[i], i * LIGHT_STRIDE);

  const envCam = packEnvVolumeCamera({
    scene, camera, width, height, transparent, shutter,
    cachedEnv: prevPacked?._rawEnv !== undefined ? prevPacked._rawEnv : null,
  });

  // Propagate procedural ShaderGraph VM emissive hints to LightBVH/CDF builder without modifying GPU shader mats
  let kernelMats = mats;
  if (shaderProgs?.length) {
    let cloned = null;
    for (let m = 0; m < shaderProgs.length; m++) {
      const prog = shaderProgs[m];
      if (!prog) continue;
      const hint = analyzeShaderProgramFlags(prog)?.maxEmitHint || 0;
      if (hint > 1e-4) {
        const mb = m * MAT_STRIDE;
        if (Math.max(mats[mb + 5] || 0, mats[mb + 6] || 0, mats[mb + 7] || 0) < 1e-4) {
          if (!cloned) cloned = new Float32Array(mats);
          cloned[mb + 5] = hint;
          cloned[mb + 6] = hint;
          cloned[mb + 7] = hint;
        }
      }
    }
    if (cloned) kernelMats = cloned;
  }

  if (worldTriCount > 0) kernel.setAbiWorldSig?.(worldSigLo >>> 0, (worldSigHi >>> 0) | 1);
  kernel.setAbiMaterialsAndLights(kernelMats, lightsOut);
  kernel.commitAbi({
    useTlas: Boolean(supportTlas && instHint > 0),
    shutter,
    maxLightTexDim,
    buildCpuScene,
  });

  const abiViews = kernel.getAbiGpuViews({ zeroCopy: true });
  const hasTlas = abiViews.hasTlas;

  return {
    isAbiPacked: true,
    abiKernel: kernel,
    abiViews,
    triCount: worldTriCount,
    skipped,
    refitSig,
    mats,
    shaderProgs,
    matInvWorlds,
    lights: lightsOut,
    lightStableIds: new Uint32Array(lightStableIds),
    textures,
    tlas: hasTlas ? {
      blasList: blasSummaryList,
      instanceCount: abiViews.instanceCount,
      uniqueTriCount: worldTriCount + uniqueBlasTris,
      effectiveTriCount: worldTriCount + effectiveTlasTris,
    } : null,
    env: envCam.env,
    volume: envCam.volume,
    camera: envCam.camera,
    orthographic: envCam.orthographic,
    _rawEnv: envCam._rawEnv,
    _tlasCurMatrices: curInstMatrices,
    _sceneRef: scene,
    _supportTlas: Boolean(supportTlas && instHint > 0),
  };
}

/**
 * Legacy-compatible scene packer (used cleanly by multi-worker `RenderPool`, `texture-baker.js`, and tests).
 * When `{ kernel }` with Stage 2 Scene ABI is provided, automatically routes through zero-copy `packSceneToRustAbi`.
 */
export function packSceneForRust(opts) {
  if (opts?.kernel?.hasSceneAbi) {
    return packSceneToRustAbi(opts.kernel, opts);
  }
  const {
    scene, camera, width, height,
    maxTriangles = RUST_LIMITS.maxTriangles,
    transparent = false, shutter = 0,
    supportTlas = false, maxInstances = 250_000,
  } = opts;
  scene.updateMatrixWorld(true);
  camera.updateMatrixWorld(true);

  const reg = buildSceneMaterialAndTextureRegistry();
  const regularKeyCounts = supportTlas ? new Map() : null;
  const nodeInfos = [];
  if (supportTlas) {
    walkVisibleRenderNodes(scene, (node) => {
      if (!node.isMesh) return;
      const geo = node.geometry;
      if (!geo?.attributes?.position) return;
      const matSrc = unwrapMeshMaterial(node);
      const mats = Array.isArray(matSrc) ? matSrc : [matSrc];
      const groups = resolveEffectiveGroups(geo, matSrc);
      const visGroups = [];
      let meshTris = 0, hasEmissive = false, needsLocalObjTlas = false;
      for (const g of groups) {
        const m = mats[g.materialIndex] || mats[0];
        if (!m || m.visible === false) continue;
        const count = Math.floor(g.count / 3);
        if (count > 0) {
          visGroups.push({ g, mat: m, count });
          meshTris += count;
          const sgFlags = reg.getMatSgFlags(m);
          if (isEmissiveMaterial(m) || sgFlags?.hasEmissive) hasEmissive = true;
          if (sgFlags?.uses3dCoords) needsLocalObjTlas = true;
        }
      }
      if (!visGroups.length) return;
      let regKey = null;
      if (!node.isInstancedMesh && !node.isSkinnedMesh && !hasActiveMorphTargets(node, geo) && !hasEmissive) {
        regKey = computeRegularTlasKey(geo, mats, groups);
        if (regKey) regularKeyCounts.set(regKey, (regularKeyCounts.get(regKey) || 0) + 1);
      }
      nodeInfos.push({ node, geo, visGroups, meshTris, hasEmissive, regKey, needsLocalObjTlas });
    });
  }

  let totalTris = 0, totalTlasInstances = 0, uniqueBlasTris = 0, effectiveTlasTris = 0;
  const countedBlasKeys = new Set();
  let hasAnyUv1 = false, hasAnyVcol = false;
  const nodeRoutes = supportTlas ? new WeakMap() : null;

  if (supportTlas) {
    for (const info of nodeInfos) {
      const { node, geo, visGroups, meshTris, hasEmissive, regKey, needsLocalObjTlas } = info;
      if (geo.attributes.uv1) hasAnyUv1 = true;
      if (geo.attributes.color && visGroups.some(({ mat }) => mat.vertexColors)) hasAnyVcol = true;
      if (node.isInstancedMesh) {
        const instCount = Math.max(0, Math.min(node.count | 0, node.instanceMatrix?.count ?? 0));
        if (instCount <= 0) continue;
        if (!(hasEmissive && meshTris * instCount <= 1024)) {
          const singleMat = visGroups.length === 1;
          const bKey = singleMat
            ? computeRegularTlasKey(geo, [visGroups[0].mat], [visGroups[0].g])
            : computeRegularTlasKey(geo, visGroups.map((v2) => v2.mat), visGroups.map((v2, idx) => ({ ...v2.g, materialIndex: idx })));
          if (!countedBlasKeys.has(bKey)) { countedBlasKeys.add(bKey); uniqueBlasTris += meshTris; }
          totalTlasInstances += instCount; effectiveTlasTris += meshTris * instCount;
          nodeRoutes.set(node, { mode: 'tlas-inst', instCount, bKey, singleMat, visGroups });
          continue;
        }
        totalTris += meshTris * instCount;
        nodeRoutes.set(node, { mode: 'world', instCount });
        continue;
      }
      if (regKey && (regularKeyCounts.get(regKey) >= 2 || needsLocalObjTlas)) {
        if (!countedBlasKeys.has(regKey)) { countedBlasKeys.add(regKey); uniqueBlasTris += meshTris; }
        totalTlasInstances += 1; effectiveTlasTris += meshTris;
        nodeRoutes.set(node, { mode: 'tlas-reg', bKey: regKey, singleMat: visGroups.length === 1, visGroups });
        continue;
      }
      totalTris += meshTris;
      nodeRoutes.set(node, { mode: 'world' });
    }
    if (totalTris + uniqueBlasTris > maxTriangles) throw new Error(`Scene exceeds ${maxTriangles.toLocaleString()} unique triangles.`);
    if (totalTlasInstances > maxInstances) throw new Error(`Scene exceeds ${maxInstances.toLocaleString()} TLAS instances.`);
  } else {
    walkVisibleRenderNodes(scene, (node) => {
      if (!node.isMesh) return;
      const geo = node.geometry;
      if (!geo?.attributes?.position) return;
      if (geo.attributes.uv1) hasAnyUv1 = true;
      const matSrc = unwrapMeshMaterial(node);
      const mats = Array.isArray(matSrc) ? matSrc : [matSrc];
      const groups = resolveEffectiveGroups(geo, matSrc);
      const mult = node.isInstancedMesh ? Math.max(0, Math.min(node.count | 0, node.instanceMatrix?.count ?? 0)) : 1;
      if (mult <= 0) return;
      for (const g of groups) {
        const mat = mats[g.materialIndex] || mats[0];
        if (!mat || mat.visible === false) continue;
        if (mat.vertexColors && geo.attributes.color) hasAnyVcol = true;
        const count = Math.floor(g.count / 3);
        if (count > 0) totalTris += count * mult;
      }
      if (totalTris > maxTriangles) throw new Error(`Scene exceeds ${maxTriangles.toLocaleString()} triangles.`);
    });
  }

  const posOut = new Float32Array(totalTris * 9);
  const nrmOut = new Float32Array(totalTris * 9);
  const uvOut = new Float32Array(totalTris * 6);
  const uv1Out = hasAnyUv1 ? new Float32Array(totalTris * 6) : null;
  const vcolOut = hasAnyVcol ? new Uint32Array(totalTris * 3).fill(0xFFFFFFFF) : null;
  const idOut = new Uint32Array(totalTris);
  let triCount = 0, skipped = 0;

  const blasIndexMap = supportTlas && totalTlasInstances > 0 ? new Map() : null;
  const blasList = supportTlas && totalTlasInstances > 0 ? [] : null;
  const tlasMatrices = totalTlasInstances > 0 ? new Float32Array(totalTlasInstances * 16) : null;
  const tlasBlasIdx = totalTlasInstances > 0 ? new Uint32Array(totalTlasInstances) : null;
  const tlasTints = totalTlasInstances > 0 ? new Float32Array(totalTlasInstances * 3) : null;
  const tlasMatOverrides = totalTlasInstances > 0 ? new Int32Array(totalTlasInstances) : null;
  let tlasCursor = 0;
  const lights = [];
  const lightStableIds = [];
  const v = new THREE.Vector3(), v2 = new THREE.Vector3(), nm = new THREE.Matrix3();
  const quat = new THREE.Quaternion(), scl = new THREE.Vector3(), wpos = new THREE.Vector3();
  const instMat = new THREE.Matrix4(), instWorld = new THREE.Matrix4(), instCol = new THREE.Color();

  const packVcol = (r, g, b) =>
    (Math.max(0, Math.min(255, Math.round(r * 255))) |
      (Math.max(0, Math.min(255, Math.round(g * 255))) << 8) |
      (Math.max(0, Math.min(255, Math.round(b * 255))) << 16) |
      0xFF000000) >>> 0;

  const extractLocal = (geo, visGroups) => {
    const pos = geo.attributes.position, norm = geo.attributes.normal;
    const uvAttr = geo.attributes.uv, uv1Attr = geo.attributes.uv1 || null;
    const index = geo.index;
    let total = 0;
    for (const vg of visGroups) total += vg.count;
    const pO = new Float32Array(total * 9), nO = new Float32Array(total * 9);
    const uO = new Float32Array(total * 6);
    const u1O = uv1Attr ? new Float32Array(total * 6) : null;
    const anyVc = Boolean(geo.attributes.color) && visGroups.some((vg) => vg.mat.vertexColors);
    const vcO = anyVc ? new Uint32Array(total * 3).fill(0xFFFFFFFF) : null;
    const mO = new Uint32Array(total);
    let c = 0;
    for (const { g, mat, count, matId } of visGroups) {
      const useS = Boolean(norm && !mat.flatShading);
      const colAttr = (vcO && mat.vertexColors) ? geo.attributes.color : null;
      for (let t = 0; t < count; t++) {
        const i0 = index ? index.getX(g.start + t * 3) : g.start + t * 3;
        const i1 = index ? index.getX(g.start + t * 3 + 1) : g.start + t * 3 + 1;
        const i2 = index ? index.getX(g.start + t * 3 + 2) : g.start + t * 3 + 2;
        const pOff = (c + t) * 9;
        const ax = pos.getX(i0), ay = pos.getY(i0), az = pos.getZ(i0);
        const bx = pos.getX(i1), by = pos.getY(i1), bz = pos.getZ(i1);
        const cx = pos.getX(i2), cy = pos.getY(i2), cz = pos.getZ(i2);
        pO.set([ax, ay, az, bx, by, bz, cx, cy, cz], pOff);
        if (useS) {
          nO.set([norm.getX(i0), norm.getY(i0), norm.getZ(i0), norm.getX(i1), norm.getY(i1), norm.getZ(i1), norm.getX(i2), norm.getY(i2), norm.getZ(i2)], pOff);
        } else {
          const e1x = bx - ax, e1y = by - ay, e1z = bz - az, e2x = cx - ax, e2y = cy - ay, e2z = cz - az;
          let nx = e1y * e2z - e1z * e2y, ny = e1z * e2x - e1x * e2z, nz = e1x * e2y - e1y * e2x;
          const nl = Math.hypot(nx, ny, nz) || 1;
          nx /= nl; ny /= nl; nz /= nl;
          nO.set([nx, ny, nz, nx, ny, nz, nx, ny, nz], pOff);
        }
        if (uvAttr) uO.set([uvAttr.getX(i0), uvAttr.getY(i0), uvAttr.getX(i1), uvAttr.getY(i1), uvAttr.getX(i2), uvAttr.getY(i2)], (c + t) * 6);
        if (u1O) u1O.set([uv1Attr.getX(i0), uv1Attr.getY(i0), uv1Attr.getX(i1), uv1Attr.getY(i1), uv1Attr.getX(i2), uv1Attr.getY(i2)], (c + t) * 6);
        if (colAttr) {
          const invC = getColorDenormScale(colAttr);
          const co = (c + t) * 3;
          vcO[co] = packVcol(colAttr.getX(i0) * invC, colAttr.getY(i0) * invC, colAttr.getZ(i0) * invC);
          vcO[co + 1] = packVcol(colAttr.getX(i1) * invC, colAttr.getY(i1) * invC, colAttr.getZ(i1) * invC);
          vcO[co + 2] = packVcol(colAttr.getX(i2) * invC, colAttr.getY(i2) * invC, colAttr.getZ(i2) * invC);
        }
      }
      mO.fill(matId >>> 0, c, c + count);
      c += count;
    }
    return { triCount: total, pos: pO, nrm: nO, uvs: uO, uv1s: u1O, vcols: vcO, matIds: mO };
  };

  const collectActiveMorphs = (node, geo, wantNrm) => {
    const inf = node.morphTargetInfluences;
    const mp = geo.morphAttributes?.position;
    const mn = wantNrm ? geo.morphAttributes?.normal : null;
    if (!inf?.length) return { pos: null, nrm: null, rel: false };
    const posList = [], nrmList = [];
    if (mp?.length) {
      for (let m = 0; m < mp.length && m < inf.length; m++) if (inf[m]) posList.push([mp[m], inf[m]]);
    }
    if (mn?.length) {
      for (let m = 0; m < mn.length && m < inf.length; m++) if (inf[m]) nrmList.push([mn[m], inf[m]]);
    }
    return {
      pos: posList.length ? posList : null,
      nrm: nrmList.length ? nrmList : null,
      rel: Boolean(geo.morphTargetsRelative),
    };
  };

  const applyMorphVec = (vec, vi, list, rel) => {
    const bx = vec.x, by = vec.y, bz = vec.z;
    for (let m = 0; m < list.length; m++) {
      const [attr, w] = list[m];
      if (rel) { vec.x += attr.getX(vi) * w; vec.y += attr.getY(vi) * w; vec.z += attr.getZ(vi) * w; }
      else { vec.x += (attr.getX(vi) - bx) * w; vec.y += (attr.getY(vi) - by) * w; vec.z += (attr.getZ(vi) - bz) * w; }
    }
  };

  const writeGroup = (node, geo, g, count, P, N, U, wm = null, U1 = null, VC = null) => {
    const pos = geo.attributes.position, norm = geo.attributes.normal;
    const uvAttr = geo.attributes.uv, uv1Attr = U1 ? (geo.attributes.uv1 || uvAttr) : null;
    const colAttr = VC ? geo.attributes.color : null;
    const mw = wm || node.matrixWorld;
    const isSkinned = Boolean(node.isSkinnedMesh && node.skeleton && geo.attributes.skinIndex && geo.attributes.skinWeight && typeof node.applyBoneTransform === 'function');
    const skinDetached = isSkinned ? prepareSkinnedMeshContext(node) : false;
    const morphs = collectActiveMorphs(node, geo, Boolean(N && norm));
    nm.getNormalMatrix(mw);
    const flip = mw.determinant() < 0;
    for (let t = 0; t < count; t++) {
      const triFlip = isSkinned ? getTriSkinNegDet(node, geo, g.start + t * 3, skinDetached) : flip;
      for (let k = 0; k < 3; k++) {
        const srcK = triFlip ? (k === 1 ? 2 : (k === 2 ? 1 : 0)) : k;
        const vi = geo.index ? geo.index.getX(g.start + t * 3 + srcK) : g.start + t * 3 + srcK;
        v.fromBufferAttribute(pos, vi);
        if (morphs.pos) applyMorphVec(v, vi, morphs.pos, morphs.rel);
        if (isSkinned) {
          const wmSkin = computeVertexWorldSkinMatrix(node, vi, _skinMat, skinDetached);
          v.applyMatrix4(wmSkin);
          if (N && norm) {
            v2.fromBufferAttribute(norm, vi);
            if (morphs.nrm) { applyMorphVec(v2, vi, morphs.nrm, morphs.rel); if (v2.lengthSq() > 1e-12) v2.normalize(); }
            applyMatrix4Normal(wmSkin, v2);
            if (v2.lengthSq() > 1e-12) v2.normalize();
            const o = (t * 3 + k) * 3;
            N[o] = v2.x; N[o + 1] = v2.y; N[o + 2] = v2.z;
          }
        } else {
          if (N && norm) {
            v2.fromBufferAttribute(norm, vi);
            if (morphs.nrm) { applyMorphVec(v2, vi, morphs.nrm, morphs.rel); if (v2.lengthSq() > 1e-12) v2.normalize(); }
            v2.applyMatrix3(nm);
            if (v2.lengthSq() > 1e-12) v2.normalize();
            const o = (t * 3 + k) * 3;
            N[o] = v2.x; N[o + 1] = v2.y; N[o + 2] = v2.z;
          }
          v.applyMatrix4(mw);
        }
        const o = (t * 3 + k) * 3;
        P[o] = v.x; P[o + 1] = v.y; P[o + 2] = v.z;
        if (U && uvAttr) { const uo = (t * 3 + k) * 2; U[uo] = uvAttr.getX(vi); U[uo + 1] = uvAttr.getY(vi); }
        if (U1 && uv1Attr) { const uo = (t * 3 + k) * 2; U1[uo] = uv1Attr.getX(vi); U1[uo + 1] = uv1Attr.getY(vi); }
        if (VC && colAttr) {
          const invC = getColorDenormScale(colAttr);
          VC[t * 3 + k] = packVcol(colAttr.getX(vi) * invC, colAttr.getY(vi) * invC, colAttr.getZ(vi) * invC);
        }
      }
    }
  };

  walkVisibleRenderNodes(scene, (node) => {
    if (node.isLight) { packLightNode(node, lights, wpos, quat, scl, lightStableIds); return; }
    if (!node.isMesh) return;
    const geo = node.geometry;
    if (!geo?.attributes?.position) return;
    const matSrc = unwrapMeshMaterial(node);
    const mats = Array.isArray(matSrc) ? matSrc : [matSrc];
    const norm = geo.attributes.normal;
    const uvAttr = geo.attributes.uv;
    const uv1Attr = geo.attributes.uv1 || null;
    const groups = resolveEffectiveGroups(geo, matSrc);
    const route = nodeRoutes ? nodeRoutes.get(node) : null;

    if (route && (route.mode === 'tlas-inst' || route.mode === 'tlas-reg')) {
      let bIdx = blasIndexMap.get(route.bKey);
      if (bIdx === undefined) {
        const blasGroups = route.visGroups.map((vg) => ({ ...vg, matId: reg.registerMaterial(vg.mat, null) }));
        const extracted = extractLocal(geo, blasGroups);
        bIdx = blasList.length;
        blasIndexMap.set(route.bKey, bIdx);
        blasList.push({
          key: route.bKey,
          matSig: route.singleMat ? '' : blasGroups.map((vg) => vg.matId).join(','),
          ...extracted,
        });
      }
      const singleMatId = route.singleMat ? reg.registerMaterial(route.visGroups[0].mat, null) : -1;
      if (route.mode === 'tlas-reg') {
        tlasBlasIdx[tlasCursor] = bIdx;
        tlasMatrices.set(node.matrixWorld.elements, tlasCursor * 16);
        tlasTints.set([1, 1, 1], tlasCursor * 3);
        tlasMatOverrides[tlasCursor] = singleMatId;
        tlasCursor++;
      } else {
        const ic = route.instCount, imArr = node.instanceMatrix.array, icArr = node.instanceColor?.array || null;
        for (let i = 0; i < ic; i++) {
          tlasBlasIdx[tlasCursor] = bIdx;
          instMat.fromArray(imArr, i * 16);
          instWorld.multiplyMatrices(node.matrixWorld, instMat);
          tlasMatrices.set(instWorld.elements, tlasCursor * 16);
          tlasTints.set(icArr ? [icArr[i * 3], icArr[i * 3 + 1], icArr[i * 3 + 2]] : [1, 1, 1], tlasCursor * 3);
          tlasMatOverrides[tlasCursor] = singleMatId;
          tlasCursor++;
        }
      }
      return;
    }

    const instCount = node.isInstancedMesh ? Math.max(0, Math.min(node.count | 0, node.instanceMatrix?.count ?? 0)) : 1;
    if (node.isInstancedMesh && instCount <= 0) return;

    for (let inst = 0; inst < instCount; inst++) {
      let worldMatrix = null;
      let tint = null;
      if (node.isInstancedMesh) {
        node.getMatrixAt(inst, instMat);
        instWorld.multiplyMatrices(node.matrixWorld, instMat);
        worldMatrix = instWorld;
        if (node.instanceColor) { node.getColorAt(inst, instCol); tint = instCol; }
      }
      for (const g of groups) {
        const mat = mats[g.materialIndex] || mats[0];
        if (!mat || mat.visible === false) { skipped += Math.floor(g.count / 3); continue; }
        const count = Math.floor(g.count / 3);
        if (count <= 0) continue;
        const mId = reg.registerMaterial(mat, tint);
        reg.recordWorldInv(mId, worldMatrix || node.matrixWorld);
        const P = posOut.subarray(triCount * 9, (triCount + count) * 9);
        const N = (norm && !mat.flatShading) ? nrmOut.subarray(triCount * 9, (triCount + count) * 9) : null;
        const U = uvAttr ? uvOut.subarray(triCount * 6, (triCount + count) * 6) : null;
        const U1 = uv1Out ? uv1Out.subarray(triCount * 6, (triCount + count) * 6) : null;
        const VC = (vcolOut && mat.vertexColors && geo.attributes.color) ? vcolOut.subarray(triCount * 3, (triCount + count) * 3) : null;
        writeGroup(node, geo, g, count, P, N, U, worldMatrix, U1, VC);
        idOut.fill(mId, triCount, triCount + count);
        triCount += count;
      }
    }
  });

  const { mats, shaderProgs, matInvWorlds, textures } = reg.finalize();
  const lightsOut = new Float32Array(lights.length * LIGHT_STRIDE);
  for (let i = 0; i < lights.length; i++) lightsOut.set(lights[i], i * LIGHT_STRIDE);
  const envCam = packEnvVolumeCamera({ scene, camera, width, height, transparent, shutter });
  const hasTlas = Boolean(blasList && tlasCursor > 0);
  const refitSig = computeRefitSignature(scene, { supportTlas: hasTlas });

  return {
    triCount, skipped, refitSig,
    pos: posOut, nrm: nrmOut, uvs: uvOut, uv1s: uv1Out, vcols: vcolOut, matIds: idOut,
    mats, shaderProgs, matInvWorlds, lights: lightsOut, lightStableIds: new Uint32Array(lightStableIds), textures,
    tlas: hasTlas ? {
      blasList, instanceCount: tlasCursor, instanceBlasIdx: tlasBlasIdx,
      instanceMatrices: tlasMatrices, instanceTints: tlasTints, instanceMatOverrides: tlasMatOverrides,
      uniqueTriCount: triCount + uniqueBlasTris, effectiveTriCount: triCount + effectiveTlasTris,
    } : null,
    env: envCam.env, volume: envCam.volume, camera: envCam.camera, orthographic: envCam.orthographic, _rawEnv: envCam._rawEnv,
  };
}

export function packSceneGeometryForRefit({ scene, camera, width, height, prevPacked, transparent = false, shutter = 0, kernel = null }) {
  if (!prevPacked || (!prevPacked.triCount && !prevPacked.tlas?.instanceCount)) return null;
  scene.updateMatrixWorld(true);
  camera.updateMatrixWorld(true);

  const supportTlas = Boolean(prevPacked.tlas || prevPacked._supportTlas);
  if (prevPacked.refitSig !== undefined) {
    const curSig = computeRefitSignature(scene, { supportTlas });
    if (curSig !== prevPacked.refitSig) return null;
  }

  if (prevPacked.isAbiPacked) {
    const abiKernel = kernel?.hasSceneAbi ? kernel : prevPacked.abiKernel;
    if (!abiKernel?.hasSceneAbi) return null;
    return packSceneToRustAbi(abiKernel, {
      scene, camera, width, height, transparent, shutter, supportTlas, prevPacked,
    });
  }

  const expectedTris = prevPacked.triCount || 0;
  const expectedInstances = prevPacked.tlas ? prevPacked.tlas.instanceCount : 0;
  const posOut = new Float32Array(expectedTris * 9);
  const nrmOut = new Float32Array(expectedTris * 9);
  const tlasMatrices = supportTlas ? new Float32Array(expectedInstances * 16) : null;
  const lights = [];
  const lightStableIds = [];
  let triCursor = 0, instCursor = 0, mismatch = false;
  const v = new THREE.Vector3(), v2 = new THREE.Vector3(), nm = new THREE.Matrix3();
  const quat = new THREE.Quaternion(), scl = new THREE.Vector3(), wpos = new THREE.Vector3();
  const instMat = new THREE.Matrix4(), instWorld = new THREE.Matrix4();
  const tlasCounts = supportTlas ? collectRegularTlasCounts(scene) : null;

  walkVisibleRenderNodes(scene, (node) => {
    if (mismatch) return;
    if (node.isLight) { packLightNode(node, lights, wpos, quat, scl, lightStableIds); return; }
    if (!node.isMesh) return;
    const geo = node.geometry;
    const pos = geo?.attributes?.position;
    if (!pos) return;
    const matSrc = unwrapMeshMaterial(node);
    const mats = Array.isArray(matSrc) ? matSrc : [matSrc];
    const groups = resolveEffectiveGroups(geo, matSrc);

    if (supportTlas) {
      if (node.isInstancedMesh) {
        const ic = Math.max(0, Math.min(node.count | 0, node.instanceMatrix?.count ?? 0));
        let hasEmissive = false, meshTris = 0;
        for (const g of groups) {
          const m = mats[g.materialIndex] || mats[0];
          if (m && m.visible !== false) { const c = Math.floor(g.count / 3); meshTris += c; if (isEmissiveMaterial(m) || getMatSgSummary(m)?.hasEmissive) hasEmissive = true; }
        }
        if (!(hasEmissive && meshTris * ic <= 1024)) {
          if (instCursor + ic > expectedInstances) { mismatch = true; return; }
          const imArr = node.instanceMatrix.array;
          for (let i = 0; i < ic; i++) {
            instMat.fromArray(imArr, i * 16);
            instWorld.multiplyMatrices(node.matrixWorld, instMat);
            tlasMatrices.set(instWorld.elements, (instCursor + i) * 16);
          }
          instCursor += ic;
          return;
        }
      } else {
        const rk = tlasCounts?.nodeKeyCache.get(node);
        const sgUses3d = groups.some((g) => {
          const m = mats[g.materialIndex] || mats[0];
          const sg = m ? getShaderGraphForMaterial(m) : null;
          if (!sg) return false;
          try { return analyzeShaderProgramFlags(sg.compileToBytecode())?.uses3dCoords; } catch { return false; }
        });
        if (rk && (tlasCounts.regularKeyCounts.get(rk) >= 2 || sgUses3d)) {
          if (instCursor + 1 > expectedInstances) { mismatch = true; return; }
          tlasMatrices.set(node.matrixWorld.elements, instCursor * 16);
          instCursor++;
          return;
        }
      }
    }

    const instCount = node.isInstancedMesh ? Math.max(0, Math.min(node.count | 0, node.instanceMatrix?.count ?? 0)) : 1;
    for (let inst = 0; inst < instCount; inst++) {
      let wm = null;
      if (node.isInstancedMesh) {
        node.getMatrixAt(inst, instMat);
        instWorld.multiplyMatrices(node.matrixWorld, instMat);
        wm = instWorld;
      }
      for (const g of groups) {
        const m = mats[g.materialIndex] || mats[0];
        if (!m || m.visible === false) continue;
        const count = Math.floor(g.count / 3);
        if (count <= 0) continue;
        if (triCursor + count > expectedTris) { mismatch = true; return; }
        const mw = wm || node.matrixWorld;
        nm.getNormalMatrix(mw);
        const flip = mw.determinant() < 0;
        const norm = geo.attributes.normal;
        const isSkinned = Boolean(node.isSkinnedMesh && node.skeleton && geo.attributes.skinIndex && geo.attributes.skinWeight && typeof node.applyBoneTransform === 'function');
        const skinDetached = isSkinned ? prepareSkinnedMeshContext(node) : false;
        const inf = node.morphTargetInfluences;
        const mp = geo.morphAttributes?.position;
        const mn = (norm && !m.flatShading) ? geo.morphAttributes?.normal : null;
        const morphRel = Boolean(geo.morphTargetsRelative);
        const mPos = [];
        const mNrm = [];
        if (inf?.length) {
          if (mp?.length) for (let mi = 0; mi < mp.length && mi < inf.length; mi++) if (inf[mi]) mPos.push([mp[mi], inf[mi]]);
          if (mn?.length) for (let mi = 0; mi < mn.length && mi < inf.length; mi++) if (inf[mi]) mNrm.push([mn[mi], inf[mi]]);
        }
        for (let t = 0; t < count; t++) {
          const triFlip = isSkinned ? getTriSkinNegDet(node, geo, g.start + t * 3, skinDetached) : flip;
          for (let k = 0; k < 3; k++) {
            const srcK = triFlip ? (k === 1 ? 2 : (k === 2 ? 1 : 0)) : k;
            const vi = geo.index ? geo.index.getX(g.start + t * 3 + srcK) : g.start + t * 3 + srcK;
            v.fromBufferAttribute(pos, vi);
            if (mPos.length) {
              const bx = v.x, by = v.y, bz = v.z;
              for (let mi = 0; mi < mPos.length; mi++) {
                const [attr, w] = mPos[mi];
                if (morphRel) { v.x += attr.getX(vi) * w; v.y += attr.getY(vi) * w; v.z += attr.getZ(vi) * w; }
                else { v.x += (attr.getX(vi) - bx) * w; v.y += (attr.getY(vi) - by) * w; v.z += (attr.getZ(vi) - bz) * w; }
              }
            }
            const o = triCursor * 9 + (t * 3 + k) * 3;
            if (isSkinned) {
              const wmSkin = computeVertexWorldSkinMatrix(node, vi, _skinMat, skinDetached);
              v.applyMatrix4(wmSkin);
              if (norm && !m.flatShading) {
                v2.fromBufferAttribute(norm, vi);
                if (mNrm.length) {
                  const bnx = v2.x, bny = v2.y, bnz = v2.z;
                  for (let mi = 0; mi < mNrm.length; mi++) {
                    const [attr, w] = mNrm[mi];
                    if (morphRel) { v2.x += attr.getX(vi) * w; v2.y += attr.getY(vi) * w; v2.z += attr.getZ(vi) * w; }
                    else { v2.x += (attr.getX(vi) - bnx) * w; v2.y += (attr.getY(vi) - bny) * w; v2.z += (attr.getZ(vi) - bnz) * w; }
                  }
                  if (v2.lengthSq() > 1e-12) v2.normalize();
                }
                applyMatrix4Normal(wmSkin, v2);
                if (v2.lengthSq() > 1e-12) v2.normalize();
                nrmOut[o] = v2.x; nrmOut[o + 1] = v2.y; nrmOut[o + 2] = v2.z;
              }
            } else {
              if (norm && !m.flatShading) {
                v2.fromBufferAttribute(norm, vi);
                if (mNrm.length) {
                  const bnx = v2.x, bny = v2.y, bnz = v2.z;
                  for (let mi = 0; mi < mNrm.length; mi++) {
                    const [attr, w] = mNrm[mi];
                    if (morphRel) { v2.x += attr.getX(vi) * w; v2.y += attr.getY(vi) * w; v2.z += attr.getZ(vi) * w; }
                    else { v2.x += (attr.getX(vi) - bnx) * w; v2.y += (attr.getY(vi) - bny) * w; v2.z += (attr.getZ(vi) - bnz) * w; }
                  }
                  if (v2.lengthSq() > 1e-12) v2.normalize();
                }
                v2.applyMatrix3(nm);
                if (v2.lengthSq() > 1e-12) v2.normalize();
                nrmOut[o] = v2.x; nrmOut[o + 1] = v2.y; nrmOut[o + 2] = v2.z;
              }
              v.applyMatrix4(mw);
            }
            posOut[o] = v.x; posOut[o + 1] = v.y; posOut[o + 2] = v.z;
          }
        }
        triCursor += count;
      }
    }
  });

  if (mismatch || triCursor !== expectedTris || (supportTlas && instCursor !== expectedInstances)) return null;

  const lightsOut = new Float32Array(lights.length * LIGHT_STRIDE);
  for (let i = 0; i < lights.length; i++) lightsOut.set(lights[i], i * LIGHT_STRIDE);
  const envCam = packEnvVolumeCamera({
    scene, camera, width, height, transparent, shutter,
    cachedEnv: prevPacked._rawEnv !== undefined ? prevPacked._rawEnv : null,
  });
  return {
    refitOnly: true,
    refitSig: prevPacked.refitSig,
    triCount: expectedTris,
    pos: posOut,
    nrm: nrmOut,
    tlasRefit: supportTlas ? { instanceCount: expectedInstances, instanceMatrices: tlasMatrices } : null,
    lights: lightsOut,
    lightStableIds: new Uint32Array(lightStableIds),
    env: envCam.env,
    volume: envCam.volume,
    camera: envCam.camera,
    orthographic: envCam.orthographic,
  };
}

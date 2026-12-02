/**
 * @file rust-scene-pack.js
 * @description Packs a three.js scene (visible PBR meshes, SkinnedMesh bone poses,
 * UVs, texture atlas, lights, equirect HDR environment, volume fog,
 * perspective/ortho camera + DOF + shutter motion blur)
 * into flat typed arrays consumed by the Rust render kernel.
 *
 * Includes `packSceneGeometryForRefit()` for ultra-fast animation frame 1..N packing
 * (updates only pos/nrm/lights/camera/env with zero texture re-extraction or IPC cloning).
 */
import * as THREE from 'three';
import { analyzeShaderProgramFlags, getShaderGraphForMaterial } from '../core/shader-graph.js';

export const RUST_LIMITS = { maxTriangles: 2_000_000, maxEnvWidth: 1024, maxTexSize: 2048 };
export const MAT_STRIDE = 56;
export const LIGHT_STRIDE = 16;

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

/** Extracts normalized RGBA8 pixels (row 0 = v = 0) from a THREE.Texture. */
function extractTexturePixels(tex) {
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
        const read = (c) => {
          const val = raw[si + c];
          if (isFloat) return Math.max(0, Math.min(255, Math.round(val * 255)));
          if (isHalf) return Math.max(0, Math.min(255, Math.round(halfToFloat(val) * 255)));
          return val;
        };
        if (stride === 1) {
          const v = read(0);
          rgba[di] = v; rgba[di + 1] = v; rgba[di + 2] = v; rgba[di + 3] = 255;
        } else if (stride === 2) {
          const v = read(0);
          rgba[di] = v; rgba[di + 1] = v; rgba[di + 2] = v; rgba[di + 3] = read(1);
        } else {
          rgba[di] = read(0);
          rgba[di + 1] = read(1);
          rgba[di + 2] = read(2);
          rgba[di + 3] = stride >= 4 ? read(3) : 255;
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

function packLightNode(node, lights, wpos, quat, scl) {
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
  } else if (node.isRectAreaLight) {
    node.matrixWorld.decompose(wpos, quat, scl);
    const normal = new THREE.Vector3(0, 0, -1).applyQuaternion(quat).normalize();
    const uAxis = new THREE.Vector3(1, 0, 0).applyQuaternion(quat).normalize();
    const hw = (node.width || 1) * 0.5 * Math.abs(scl.x);
    const hh = (node.height || 1) * 0.5 * Math.abs(scl.y);
    const row = new Float32Array(LIGHT_STRIDE);
    row.set([3, wpos.x, wpos.y, wpos.z, node.color.r * node.intensity, node.color.g * node.intensity, node.color.b * node.intensity, normal.x, normal.y, normal.z, 0, hw, hh, uAxis.x, uAxis.y, uAxis.z]);
    lights.push(row);
  } else if (node.isPointLight) {
    const p = node.getWorldPosition(new THREE.Vector3());
    const row = new Float32Array(LIGHT_STRIDE);
    row.set([0, p.x, p.y, p.z, node.color.r * node.intensity, node.color.g * node.intensity, node.color.b * node.intensity, 0, 0, 0, node.userData?.radius ?? 0.02, 0, 0, node.distance || 0, packDecay(node.decay), noShadow]);
    lights.push(row);
  }
}

/**
 * Resolves Phase 3D volumetric parameters from scene.userData.volume or THREE.FogExp2.
 * Returns null when no active volume (density <= 0) is present.
 */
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
  // bg_mode: 0 = HDRI env visible, 1 = solid bg color, 2 = transparent alpha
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
  let originX = e[12];
  let originY = e[13];
  let originZ = e[14];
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
    aperture, focus, isOrtho ? 1 : 0, clampedShutter
  ]);

  return {
    env: { params: envParams, rgb: env?.rgb || null, w: env?.w || 0, h: env?.h || 0 },
    volume,
    camera: cam,
    orthographic: isOrtho,
    _rawEnv: env,
  };
}

/**
 * Evaluates world-space vertex positions & normals for a mesh group, supporting
 * morph targets (shape keys), SkinnedMesh bone poses, and InstancedMesh world matrices.
 */
const f2uScratchF32 = new Float32Array(1);
const f2uScratchU32 = new Uint32Array(f2uScratchF32.buffer);
const floatToU32Bits = (v) => {
  f2uScratchF32[0] = Number.isFinite(v) ? v : 0;
  return f2uScratchU32[0];
};

const packVcolU32 = (r, g, b) => {
  const rb = Math.max(0, Math.min(255, Math.round((Number.isFinite(r) ? r : 1) * 255)));
  const gb = Math.max(0, Math.min(255, Math.round((Number.isFinite(g) ? g : 1) * 255)));
  const bb = Math.max(0, Math.min(255, Math.round((Number.isFinite(b) ? b : 1) * 255)));
  return ((0xFF << 24) | (bb << 16) | (gb << 8) | rb) >>> 0;
};

function writeMeshGroupGeometry(node, geo, g, count, P, N, U, v, v2, nm, worldMatrix = null, U1 = null, VC = null) {
  const pos = geo.attributes.position;
  const norm = geo.attributes.normal;
  const uvAttr = geo.attributes.uv;
  const uv1Attr = U1 ? (geo.attributes.uv1 || uvAttr) : null;
  const colAttr = VC ? geo.attributes.color : null;
  const matWorld = worldMatrix || node.matrixWorld;

  const influences = node.morphTargetInfluences;
  const morphPosAttrs = geo.morphAttributes?.position;
  const morphNrmAttrs = geo.morphAttributes?.normal;
  const morphRelative = Boolean(geo.morphTargetsRelative);
  let activeMorphPos = null;
  let activeMorphNrm = null;
  if (influences && influences.length) {
    if (morphPosAttrs && morphPosAttrs.length) {
      for (let m = 0; m < morphPosAttrs.length; m++) {
        const w = influences[m];
        if (w) {
          if (!activeMorphPos) activeMorphPos = [];
          activeMorphPos.push([morphPosAttrs[m], w]);
        }
      }
    }
    if (N && norm && morphNrmAttrs && morphNrmAttrs.length) {
      for (let m = 0; m < morphNrmAttrs.length; m++) {
        const w = influences[m];
        if (w) {
          if (!activeMorphNrm) activeMorphNrm = [];
          activeMorphNrm.push([morphNrmAttrs[m], w]);
        }
      }
    }
  }

  const isSkinned = Boolean(
    node.isSkinnedMesh &&
    node.skeleton &&
    geo.attributes.skinIndex &&
    geo.attributes.skinWeight &&
    typeof node.applyBoneTransform === 'function'
  );
  if (isSkinned) {
    node.skeleton.update();
  }
  nm.getNormalMatrix(matWorld);
  const flipWinding = matWorld.determinant() < 0;

  for (let t = 0; t < count; t++) {
    for (let k = 0; k < 3; k++) {
      const srcK = flipWinding ? (k === 1 ? 2 : (k === 2 ? 1 : 0)) : k;
      const vi = geo.index ? geo.index.getX(g.start + t * 3 + srcK) : g.start + t * 3 + srcK;
      v.fromBufferAttribute(pos, vi);
      if (activeMorphPos) {
        const bx = v.x, by = v.y, bz = v.z;
        for (let m = 0; m < activeMorphPos.length; m++) {
          const [attr, w] = activeMorphPos[m];
          if (morphRelative) {
            v.x += attr.getX(vi) * w;
            v.y += attr.getY(vi) * w;
            v.z += attr.getZ(vi) * w;
          } else {
            v.x += (attr.getX(vi) - bx) * w;
            v.y += (attr.getY(vi) - by) * w;
            v.z += (attr.getZ(vi) - bz) * w;
          }
        }
      }

      if (N && norm) {
        v2.fromBufferAttribute(norm, vi);
        if (activeMorphNrm) {
          const bnx = v2.x, bny = v2.y, bnz = v2.z;
          for (let m = 0; m < activeMorphNrm.length; m++) {
            const [attr, w] = activeMorphNrm[m];
            if (morphRelative) {
              v2.x += attr.getX(vi) * w;
              v2.y += attr.getY(vi) * w;
              v2.z += attr.getZ(vi) * w;
            } else {
              v2.x += (attr.getX(vi) - bnx) * w;
              v2.y += (attr.getY(vi) - bny) * w;
              v2.z += (attr.getZ(vi) - bnz) * w;
            }
          }
          if (v2.lengthSq() > 1e-12) v2.normalize();
        }
      }

      if (isSkinned) {
        if (N && norm) {
          v2.multiplyScalar(0.01).add(v);
          node.applyBoneTransform(vi, v);
          node.applyBoneTransform(vi, v2);
          v2.sub(v).applyMatrix3(nm);
          if (v2.lengthSq() > 1e-12) v2.normalize();
          N.set([v2.x, v2.y, v2.z], t * 9 + k * 3);
        } else {
          node.applyBoneTransform(vi, v);
        }
        v.applyMatrix4(matWorld);
      } else {
        v.applyMatrix4(matWorld);
        if (N && norm) {
          v2.applyMatrix3(nm);
          if (v2.lengthSq() > 1e-12) v2.normalize();
          N.set([v2.x, v2.y, v2.z], t * 9 + k * 3);
        }
      }
      P.set([v.x, v.y, v.z], t * 9 + k * 3);
      if (U && uvAttr) {
        U[t * 6 + k * 2] = uvAttr.getX(vi);
        U[t * 6 + k * 2 + 1] = uvAttr.getY(vi);
      }
      if (U1 && uv1Attr) {
        U1[t * 6 + k * 2] = uv1Attr.getX(vi);
        U1[t * 6 + k * 2 + 1] = uv1Attr.getY(vi);
      }
      if (VC && colAttr && vi < colAttr.count) {
        VC[t * 3 + k] = packVcolU32(colAttr.getX(vi), colAttr.getY(vi), colAttr.getZ(vi));
      }
    }
  }
}

/**
 * Full scene pack (frame 0 or topology change): meshes + SkinnedMesh poses + textures + materials + shader graphs + lights + env + camera.
 * @param {{scene: THREE.Scene, camera: THREE.Camera, width: number, height: number, maxTriangles?: number, transparent?: boolean, shutter?: number}} o
 */
const REFIT_TEX_SLOTS = [
  'map', 'normalMap', 'roughnessMap', 'metalnessMap', 'emissiveMap', 'aoMap',
  'transmissionMap', 'clearcoatMap', 'alphaMap', 'specularIntensityMap',
  'clearcoatRoughnessMap', 'clearcoatNormalMap',
  'lightMap', 'sheenColorMap', 'sheenRoughnessMap', 'iridescenceMap',
  'thicknessMap', 'specularColorMap', 'iridescenceThicknessMap',
];

const resolveIridescenceThickness = (m) => (
  Array.isArray(m.iridescenceThicknessRange)
    ? (m.iridescenceThicknessRange[1] ?? 400)
    : (m.iridescenceThickness ?? 400)
);

/**
 * Resolves Phase 3C Random-Walk Subsurface Scattering parameters from a Three.js material.
 * Kept packed inside existing MAT_STRIDE=56 slots without altering Rust WASM layout.
 */
export function resolveSubsurfaceMaterialParams(m) {
  const ud = m?.userData;
  const rawWeight = Number(ud?.subsurface ?? 0);
  const subsurface = Number.isFinite(rawWeight) ? Math.max(0, Math.min(1, rawWeight)) : 0;

  let r = 1.0;
  let g = 0.35;
  let b = 0.2;
  const rad = ud?.subsurfaceRadius;
  if (Array.isArray(rad) && rad.length >= 3) {
    if (Number.isFinite(Number(rad[0]))) r = Number(rad[0]);
    if (Number.isFinite(Number(rad[1]))) g = Number(rad[1]);
    if (Number.isFinite(Number(rad[2]))) b = Number(rad[2]);
  } else if (rad && typeof rad === 'object') {
    if (Number.isFinite(Number(rad.r))) r = Number(rad.r);
    else if (Number.isFinite(Number(rad.x))) r = Number(rad.x);
    if (Number.isFinite(Number(rad.g))) g = Number(rad.g);
    else if (Number.isFinite(Number(rad.y))) g = Number(rad.y);
    if (Number.isFinite(Number(rad.b))) b = Number(rad.b);
    else if (Number.isFinite(Number(rad.z))) b = Number(rad.z);
  }
  const radius = [
    Math.max(0.005, r),
    Math.max(0.005, g),
    Math.max(0.005, b),
  ];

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
  if (drStart === 0 && drEnd === totalCount) return rawGroups;
  const out = [];
  for (const g of rawGroups) {
    const gStart = Math.max(0, Number(g.start) || 0);
    const gCount = Number.isFinite(g.count) ? g.count : (totalCount - gStart);
    const s = Math.max(gStart, drStart);
    const e = Math.min(gStart + gCount, drEnd);
    const clippedCount = Math.floor(Math.max(0, e - s) / 3) * 3;
    if (clippedCount >= 3) {
      out.push({ start: s, count: clippedCount, materialIndex: g.materialIndex || 0 });
    }
  }
  return out;
}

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
    m.thickness ?? 0,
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

function computeRegularTlasKey(geo, mats, groups) {
  const pos = geo.attributes.position;
  const nrmVer = geo.attributes.normal ? geo.attributes.normal.version : -1;
  const idxVer = geo.index ? geo.index.version : -1;
  const uvVer = geo.attributes.uv ? geo.attributes.uv.version : -1;
  const uv1Ver = geo.attributes.uv1 ? geo.attributes.uv1.version : -1;
  const colVer = geo.attributes.color ? geo.attributes.color.version : -1;
  const vis = [];
  for (const g of groups) {
    const m = mats[g.materialIndex] || mats[0];
    if (m && m.visible !== false && Math.floor(g.count / 3) > 0) vis.push({ g, m });
  }
  if (!vis.length) return null;
  if (vis.length === 1) {
    const { g, m } = vis[0];
    const vc = (m.vertexColors && geo.attributes.color) ? 1 : 0;
    return `S|${geo.uuid}|${pos.version}|${nrmVer}|${idxVer}|${g.start}:${g.count}|${m.flatShading ? 1 : 0}|${vc}|${uvVer}|${uv1Ver}|${colVer}`;
  }
  const gSig = vis.map(({ g, m }) => `${g.start}:${g.count}:${m.uuid}:${m.flatShading ? 1 : 0}:${m.vertexColors ? 1 : 0}`).join(',');
  return `M|${geo.uuid}|${pos.version}|${nrmVer}|${idxVer}|${gSig}|${uvVer}|${uv1Ver}|${colVer}`;
}

function collectRegularTlasCounts(scene) {
  const regularKeyCounts = new Map();
  const nodeKeyCache = new WeakMap();
  walkVisibleRenderNodes(scene, (node) => {
    if (!node.isMesh) return;
    const geo = node.geometry;
    if (!geo?.attributes?.position) return;
    if (node.isInstancedMesh || node.isSkinnedMesh || hasActiveMorphTargets(node, geo)) return;
    const matSrc = unwrapMeshMaterial(node);
    const mats = Array.isArray(matSrc) ? matSrc : [matSrc];
    const groups = resolveEffectiveGroups(geo, matSrc);
    if (groups.some((g) => isEmissiveMaterial(mats[g.materialIndex] || mats[0]))) return;
    const rk = computeRegularTlasKey(geo, mats, groups);
    if (rk) {
      regularKeyCounts.set(rk, (regularKeyCounts.get(rk) || 0) + 1);
      nodeKeyCache.set(node, rk);
    }
  });
  return { regularKeyCounts, nodeKeyCache };
}

function extractLocalGroupsData(geo, visGroups, includeExtras = true) {
  const pos = geo.attributes.position;
  const norm = geo.attributes.normal;
  const uvAttr = includeExtras ? geo.attributes.uv : null;
  const uv1Attr = includeExtras ? (geo.attributes.uv1 || null) : null;
  const index = geo.index;

  let total = 0;
  for (const { count } of visGroups) total += count;
  const posOut = new Float32Array(total * 9);
  const nrmOut = new Float32Array(total * 9);
  const uvOut = includeExtras ? new Float32Array(total * 6) : null;
  const uv1Out = (includeExtras && uv1Attr) ? new Float32Array(total * 6) : null;
  const hasAnyCol = includeExtras && Boolean(geo.attributes.color) && visGroups.some(({ mat }) => mat.vertexColors);
  const vcolOut = hasAnyCol ? new Uint32Array(total * 3).fill(0xFFFFFFFF) : null;
  const matIds = includeExtras ? new Uint32Array(total) : null;

  let cursor = 0;
  for (const { g, mat, count, matId } of visGroups) {
    const start = g.start;
    const useSmooth = Boolean(norm && !mat.flatShading);
    const colAttr = (vcolOut && mat.vertexColors) ? geo.attributes.color : null;
    for (let t = 0; t < count; t++) {
      const i0 = index ? index.getX(start + t * 3) : start + t * 3;
      const i1 = index ? index.getX(start + t * 3 + 1) : start + t * 3 + 1;
      const i2 = index ? index.getX(start + t * 3 + 2) : start + t * 3 + 2;
      const tri = cursor + t;
      const pOff = tri * 9;
      const ax = pos.getX(i0), ay = pos.getY(i0), az = pos.getZ(i0);
      const bx = pos.getX(i1), by = pos.getY(i1), bz = pos.getZ(i1);
      const cx = pos.getX(i2), cy = pos.getY(i2), cz = pos.getZ(i2);
      posOut[pOff] = ax; posOut[pOff + 1] = ay; posOut[pOff + 2] = az;
      posOut[pOff + 3] = bx; posOut[pOff + 4] = by; posOut[pOff + 5] = bz;
      posOut[pOff + 6] = cx; posOut[pOff + 7] = cy; posOut[pOff + 8] = cz;
      if (useSmooth) {
        nrmOut[pOff] = norm.getX(i0); nrmOut[pOff + 1] = norm.getY(i0); nrmOut[pOff + 2] = norm.getZ(i0);
        nrmOut[pOff + 3] = norm.getX(i1); nrmOut[pOff + 4] = norm.getY(i1); nrmOut[pOff + 5] = norm.getZ(i1);
        nrmOut[pOff + 6] = norm.getX(i2); nrmOut[pOff + 7] = norm.getY(i2); nrmOut[pOff + 8] = norm.getZ(i2);
      } else {
        const e1x = bx - ax, e1y = by - ay, e1z = bz - az;
        const e2x = cx - ax, e2y = cy - ay, e2z = cz - az;
        let nx = e1y * e2z - e1z * e2y;
        let ny = e1z * e2x - e1x * e2z;
        let nz = e1x * e2y - e1y * e2x;
        const nl = Math.hypot(nx, ny, nz) || 1;
        nx /= nl; ny /= nl; nz /= nl;
        nrmOut[pOff] = nx; nrmOut[pOff + 1] = ny; nrmOut[pOff + 2] = nz;
        nrmOut[pOff + 3] = nx; nrmOut[pOff + 4] = ny; nrmOut[pOff + 5] = nz;
        nrmOut[pOff + 6] = nx; nrmOut[pOff + 7] = ny; nrmOut[pOff + 8] = nz;
      }
      if (uvOut && uvAttr) {
        const uOff = tri * 6;
        uvOut[uOff] = uvAttr.getX(i0); uvOut[uOff + 1] = uvAttr.getY(i0);
        uvOut[uOff + 2] = uvAttr.getX(i1); uvOut[uOff + 3] = uvAttr.getY(i1);
        uvOut[uOff + 4] = uvAttr.getX(i2); uvOut[uOff + 5] = uvAttr.getY(i2);
      }
      if (uv1Out) {
        const uOff = tri * 6;
        uv1Out[uOff] = uv1Attr.getX(i0); uv1Out[uOff + 1] = uv1Attr.getY(i0);
        uv1Out[uOff + 2] = uv1Attr.getX(i1); uv1Out[uOff + 3] = uv1Attr.getY(i1);
        uv1Out[uOff + 4] = uv1Attr.getX(i2); uv1Out[uOff + 5] = uv1Attr.getY(i2);
      }
      if (colAttr && vcolOut) {
        const cOff = tri * 3;
        vcolOut[cOff] = packVcolU32(colAttr.getX(i0), colAttr.getY(i0), colAttr.getZ(i0));
        vcolOut[cOff + 1] = packVcolU32(colAttr.getX(i1), colAttr.getY(i1), colAttr.getZ(i1));
        vcolOut[cOff + 2] = packVcolU32(colAttr.getX(i2), colAttr.getY(i2), colAttr.getZ(i2));
      }
    }
    if (matIds) matIds.fill(matId >>> 0, cursor, cursor + count);
    cursor += count;
  }
  return { triCount: total, pos: posOut, nrm: nrmOut, uvs: uvOut, uv1s: uv1Out, vcols: vcolOut, matIds };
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
    const uvVer = geo.attributes.uv ? `${geo.attributes.uv.version}:${geo.attributes.uv.count}` : '-';
    const uv1Ver = geo.attributes.uv1 ? `${geo.attributes.uv1.version}:${geo.attributes.uv1.count}` : '-';
    const colVer = geo.attributes.color ? `${geo.attributes.color.version}:${geo.attributes.color.count}` : '-';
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
          if (isEmissiveMaterial(m)) hasEmissive = true;
        }
      }
      if (supportTlas && !(hasEmissive && meshTris * cnt <= 1024)) {
        const nrmVer = geo.attributes.normal ? geo.attributes.normal.version : -1;
        const idxVer = geo.index ? geo.index.version : -1;
        instSig = `IT:${cnt}:${node.instanceColor ? node.instanceColor.version : -1}:${nrmVer}:${idxVer}`;
      } else {
        let flipHash = 2166136261 >>> 0;
        const imArr = node.instanceMatrix.array;
        // det(world * inst) = det(world) * det(inst) -> zero Matrix4 multiplies for all instances!
        for (let i = 0; i < cnt; i++) {
          const b = i * 16;
          const iDet = imArr[b] * (imArr[b + 5] * imArr[b + 10] - imArr[b + 6] * imArr[b + 9])
            - imArr[b + 4] * (imArr[b + 1] * imArr[b + 10] - imArr[b + 2] * imArr[b + 9])
            + imArr[b + 8] * (imArr[b + 1] * imArr[b + 6] - imArr[b + 2] * imArr[b + 5]);
          const isNeg = (iDet < 0 ? 1 : 0) ^ worldNeg;
          flipHash = Math.imul(flipHash ^ isNeg, 16777619) >>> 0;
        }
        instSig = `I:${cnt}:${node.instanceColor ? node.instanceColor.version : -1}:${flipHash}`;
      }
    } else {
      const rk = tlasCounts ? tlasCounts.nodeKeyCache.get(node) : null;
      const isSharedTlas = Boolean(rk && tlasCounts.regularKeyCounts.get(rk) >= 2);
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

export function packSceneForRust({
  scene, camera, width, height,
  maxTriangles = RUST_LIMITS.maxTriangles,
  transparent = false, shutter = 0,
  supportTlas = false, maxInstances = 250000,
}) {
  scene.updateMatrixWorld(true);
  camera.updateMatrixWorld(true);

  const texMap = new Map();
  const texChunks = [];
  const texMetaRows = [];
  let texPixelOffset = 0;

  const encodeWrap = (w) => (w === THREE.ClampToEdgeWrapping ? 1 : (w === THREE.MirroredRepeatWrapping ? 2 : 0));

  const addTexture = (tex, srgb) => {
    if (!tex) return -1;
    if (tex.matrixAutoUpdate !== false && typeof tex.updateMatrix === 'function') {
      tex.updateMatrix();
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
    const key = `${tex.uuid}:${srgb ? 1 : 0}:${ch}:${ws}:${wt}:${nearest}:${e0.toFixed(4)},${e1.toFixed(4)},${e3.toFixed(4)},${e4.toFixed(4)},${e6.toFixed(4)},${e7.toFixed(4)}`;
    if (texMap.has(key)) return texMap.get(key);
    const extracted = extractTexturePixels(tex);
    if (!extracted) return -1;
    const id = texMetaRows.length;
    texMap.set(key, id);
    texChunks.push(extracted.rgba);
    const flags = (srgb ? 1 : 0) | (ch << 1) | (ws << 4) | (wt << 6) | (nearest << 8);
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
    row[27] = m.normalScale?.x ?? 1;
    row[28] = m.anisotropy ?? 0;
    row[29] = sss.subsurface;
    // Per-texture UV transforms (offset, repeat, rotation, center) live in texMeta; row[30]=1 keeps global U repeat 1.
    // row[31] carries alpha_cutoff (glTF MASK alphaTest in [0..1], 0 = disabled).
    row[30] = 1;
    row[31] = (Number(m.alphaTest) > 0) ? Math.max(0, Math.min(1, Number(m.alphaTest))) : 0;

    row[32] = m.specularIntensity ?? 1.0;
    if (m.specularColor) row.set([m.specularColor.r, m.specularColor.g, m.specularColor.b], 33);
    else row.set([1, 1, 1], 33);
    row[36] = m.iridescence ?? 0;
    row[37] = m.iridescenceIOR ?? 1.3;
    row[38] = resolveIridescenceThickness(m);
    row[39] = useSssSlots ? sss.anisotropy : (m.thickness ?? 0);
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
    try {
      flags = analyzeShaderProgramFlags(sg.compileToBytecode());
    } catch {
      flags = null;
    }
    sgFlagsCache.set(m, flags);
    return flags;
  };
  // Pre-pass: classify world vs TLAS meshes & count unique + total triangles cleanly
  const regularKeyCounts = supportTlas ? new Map() : null;
  const nodeInfos = [];
  if (supportTlas) {
    walkVisibleRenderNodes(scene, (node) => {
      if (!node.isMesh) return;
      const geo = node.geometry;
      const pos = geo?.attributes?.position;
      if (!pos) return;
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
          const sgFlags = getMatSgFlags(m);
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

  let totalTris = 0;
  let totalTlasInstances = 0;
  let uniqueBlasTris = 0;
  let effectiveTlasTris = 0;
  const countedBlasKeys = new Set();
  let hasAnyUv1 = false;
  let hasAnyVcol = false;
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
          if (!countedBlasKeys.has(bKey)) {
            countedBlasKeys.add(bKey);
            uniqueBlasTris += meshTris;
          }
          totalTlasInstances += instCount;
          effectiveTlasTris += meshTris * instCount;
          nodeRoutes.set(node, { mode: 'tlas-inst', instCount, bKey, singleMat, visGroups });
          continue;
        }
        totalTris += meshTris * instCount;
        nodeRoutes.set(node, { mode: 'world', instCount });
        continue;
      }
      if (regKey && (regularKeyCounts.get(regKey) >= 2 || needsLocalObjTlas)) {
        if (!countedBlasKeys.has(regKey)) {
          countedBlasKeys.add(regKey);
          uniqueBlasTris += meshTris;
        }
        totalTlasInstances += 1;
        effectiveTlasTris += meshTris;
        nodeRoutes.set(node, { mode: 'tlas-reg', bKey: regKey, singleMat: visGroups.length === 1, visGroups });
        continue;
      }
      totalTris += meshTris;
      nodeRoutes.set(node, { mode: 'world' });
    }
    if (totalTris + uniqueBlasTris > maxTriangles) {
      throw new Error(`Scene exceeds ${maxTriangles.toLocaleString()} unique triangles.`);
    }
    if (totalTlasInstances > maxInstances) {
      throw new Error(`Scene exceeds ${maxInstances.toLocaleString()} TLAS instances.`);
    }
  } else {
    walkVisibleRenderNodes(scene, (node) => {
      if (!node.isMesh) return;
      const geo = node.geometry;
      const pos = geo?.attributes?.position;
      if (!pos) return;
      if (geo.attributes.uv1) hasAnyUv1 = true;
      const matSrc = unwrapMeshMaterial(node);
      const mats = Array.isArray(matSrc) ? matSrc : [matSrc];
      const groups = resolveEffectiveGroups(geo, matSrc);
      const mult = node.isInstancedMesh
        ? Math.max(0, Math.min(node.count | 0, node.instanceMatrix?.count ?? 0))
        : 1;
      if (mult <= 0) return;
      for (const g of groups) {
        const mat = mats[g.materialIndex] || mats[0];
        if (!mat || mat.visible === false) continue;
        if (mat.vertexColors && geo.attributes.color) hasAnyVcol = true;
        const count = Math.floor(g.count / 3);
        if (count > 0) totalTris += count * mult;
      }
      if (totalTris > maxTriangles) {
        throw new Error(`Scene exceeds ${maxTriangles.toLocaleString()} triangles.`);
      }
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
  const v = new THREE.Vector3(), v2 = new THREE.Vector3(), nm = new THREE.Matrix3();
  const quat = new THREE.Quaternion(), scl = new THREE.Vector3(), wpos = new THREE.Vector3();
  const instMat = new THREE.Matrix4(), instWorld = new THREE.Matrix4(), instCol = new THREE.Color();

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
        return addTexture(tex, snode.props?.srgb !== false);
      });
      shaderProgs[mIdx] = { ops: prog.ops, consts: prog.consts };
    } else {
      shaderProgs[mIdx] = null;
    }
    matInvWorlds[mIdx] = null;
    return mIdx;
  };

  const resolveMaterialTint = (_mat, _geo, _g, baseTint = null) => baseTint;

  walkVisibleRenderNodes(scene, (node) => {
    if (node.isLight) {
      packLightNode(node, lights, wpos, quat, scl);
      return;
    }
    if (!node.isMesh) return;
    const geo = node.geometry;
    const pos = geo?.attributes?.position;
    if (!pos) return;
    // Unwrap viewport MatCap/Wireframe override material cleanly to restore true PBR material
    const matSrc = unwrapMeshMaterial(node);
    const mats = Array.isArray(matSrc) ? matSrc : [matSrc];
    const norm = geo.attributes.normal;
    const uvAttr = geo.attributes.uv;
    const uv1Attr = geo.attributes.uv1 || null;
    if (uv1Attr) hasAnyUv1 = true;
    const groups = resolveEffectiveGroups(geo, matSrc);

    const route = nodeRoutes ? nodeRoutes.get(node) : null;
    if (route && (route.mode === 'tlas-inst' || route.mode === 'tlas-reg')) {
      let bIdx = blasIndexMap.get(route.bKey);
      if (bIdx === undefined) {
        const blasGroups = route.visGroups.map((vg) => ({
          ...vg,
          matId: registerMaterial(vg.mat, null),
        }));
        const extracted = extractLocalGroupsData(geo, blasGroups, true);
        bIdx = blasList.length;
        blasIndexMap.set(route.bKey, bIdx);
        blasList.push({
          key: route.bKey,
          matSig: route.singleMat ? '' : blasGroups.map((vg) => vg.matId).join(','),
          ...extracted,
        });
      }
      const singleMatId = route.singleMat ? registerMaterial(route.visGroups[0].mat, null) : -1;
      if (route.mode === 'tlas-reg') {
        tlasBlasIdx[tlasCursor] = bIdx;
        tlasMatrices.set(node.matrixWorld.elements, tlasCursor * 16);
        const tb = tlasCursor * 3;
        tlasTints[tb] = 1; tlasTints[tb + 1] = 1; tlasTints[tb + 2] = 1;
        tlasMatOverrides[tlasCursor] = singleMatId;
        tlasCursor++;
      } else {
        const instCount = route.instCount;
        const imArr = node.instanceMatrix.array;
        const icArr = node.instanceColor ? node.instanceColor.array : null;
        const nw = node.matrixWorld.elements;
        const isIdW =
          nw[0] === 1 && nw[1] === 0 && nw[2] === 0 && nw[3] === 0 &&
          nw[4] === 0 && nw[5] === 1 && nw[6] === 0 && nw[7] === 0 &&
          nw[8] === 0 && nw[9] === 0 && nw[10] === 1 && nw[11] === 0 &&
          nw[12] === 0 && nw[13] === 0 && nw[14] === 0 && nw[15] === 1;
        for (let i = 0; i < instCount; i++) {
          tlasBlasIdx[tlasCursor] = bIdx;
          const m16 = tlasCursor * 16;
          if (isIdW) {
            tlasMatrices.set(imArr.subarray(i * 16, i * 16 + 16), m16);
          } else {
            instMat.fromArray(imArr, i * 16);
            instWorld.multiplyMatrices(node.matrixWorld, instMat);
            tlasMatrices.set(instWorld.elements, m16);
          }
          const tb = tlasCursor * 3;
          if (icArr) {
            const ci = i * 3;
            tlasTints[tb] = icArr[ci]; tlasTints[tb + 1] = icArr[ci + 1]; tlasTints[tb + 2] = icArr[ci + 2];
          } else {
            tlasTints[tb] = 1; tlasTints[tb + 1] = 1; tlasTints[tb + 2] = 1;
          }
          tlasMatOverrides[tlasCursor] = singleMatId;
          tlasCursor++;
        }
      }
      return;
    }

    if (node.isInstancedMesh) {
      const instCount = Math.max(0, Math.min(node.count | 0, node.instanceMatrix?.count ?? 0));
      if (instCount <= 0) return;
      const hasInstColor = Boolean(node.instanceColor);
      const index = geo.index;
      // Precompute group-level metadata & extract local-space triangle buffers ONCE (O(groupTris))
      // and pre-allocate ONE flat output buffer per group across all instances (eliminates 5*instCount allocations!).
      const groupMeta = groups.map((g) => {
        const mat = mats[g.materialIndex] || mats[0];
        const count = Math.floor(g.count / 3);
        if (!mat || mat.visible === false || count <= 0) return { g, mat: null, count: 0 };
        const baseTint = resolveMaterialTint(mat, geo, g, null);
        const staticId = hasInstColor ? -1 : registerMaterial(mat, baseTint);
        const totalGroupTris = count * instCount;
        if (triCount + totalGroupTris > maxTriangles) {
          throw new Error(`Scene exceeds ${maxTriangles.toLocaleString()} triangles.`);
        }
        const localP = new Float32Array(count * 9);
        const localN = (norm && !mat.flatShading) ? new Float32Array(count * 9) : null;
        const localU = uvAttr ? new Float32Array(count * 6) : null;
        const localU1 = uv1Attr ? new Float32Array(count * 6) : null;
        const colAttr = (mat.vertexColors && geo.attributes.color) ? geo.attributes.color : null;
        const localVC = colAttr ? new Uint32Array(count * 3) : null;
        const start = g.start;
        for (let t = 0; t < count; t++) {
          const i0 = index ? index.getX(start + t * 3) : start + t * 3;
          const i1 = index ? index.getX(start + t * 3 + 1) : start + t * 3 + 1;
          const i2 = index ? index.getX(start + t * 3 + 2) : start + t * 3 + 2;
          const pOff = t * 9;
          localP[pOff] = pos.getX(i0); localP[pOff + 1] = pos.getY(i0); localP[pOff + 2] = pos.getZ(i0);
          localP[pOff + 3] = pos.getX(i1); localP[pOff + 4] = pos.getY(i1); localP[pOff + 5] = pos.getZ(i1);
          localP[pOff + 6] = pos.getX(i2); localP[pOff + 7] = pos.getY(i2); localP[pOff + 8] = pos.getZ(i2);
          if (localN) {
            localN[pOff] = norm.getX(i0); localN[pOff + 1] = norm.getY(i0); localN[pOff + 2] = norm.getZ(i0);
            localN[pOff + 3] = norm.getX(i1); localN[pOff + 4] = norm.getY(i1); localN[pOff + 5] = norm.getZ(i1);
            localN[pOff + 6] = norm.getX(i2); localN[pOff + 7] = norm.getY(i2); localN[pOff + 8] = norm.getZ(i2);
          }
          if (localU) {
            const uOff = t * 6;
            localU[uOff] = uvAttr.getX(i0); localU[uOff + 1] = uvAttr.getY(i0);
            localU[uOff + 2] = uvAttr.getX(i1); localU[uOff + 3] = uvAttr.getY(i1);
            localU[uOff + 4] = uvAttr.getX(i2); localU[uOff + 5] = uvAttr.getY(i2);
          }
          if (localU1) {
            const uOff = t * 6;
            localU1[uOff] = uv1Attr.getX(i0); localU1[uOff + 1] = uv1Attr.getY(i0);
            localU1[uOff + 2] = uv1Attr.getX(i1); localU1[uOff + 3] = uv1Attr.getY(i1);
            localU1[uOff + 4] = uv1Attr.getX(i2); localU1[uOff + 5] = uv1Attr.getY(i2);
          }
          if (localVC) {
            const cOff = t * 3;
            localVC[cOff] = packVcolU32(colAttr.getX(i0), colAttr.getY(i0), colAttr.getZ(i0));
            localVC[cOff + 1] = packVcolU32(colAttr.getX(i1), colAttr.getY(i1), colAttr.getZ(i1));
            localVC[cOff + 2] = packVcolU32(colAttr.getX(i2), colAttr.getY(i2), colAttr.getZ(i2));
          }
        }
        const groupTriStart = triCount;
        triCount += totalGroupTris;
        return {
          g, mat, baseTint, staticId, count, groupTriStart,
          localP, localN, localU, localU1, localVC,
        };
      });

      const combinedTint = new THREE.Color();
      const nw = node.matrixWorld.elements;
      const imArr = node.instanceMatrix.array;
      const icArr = hasInstColor ? node.instanceColor.array : null;
      const isIdentityWorld =
        nw[0] === 1 && nw[1] === 0 && nw[2] === 0 && nw[3] === 0 &&
        nw[4] === 0 && nw[5] === 1 && nw[6] === 0 && nw[7] === 0 &&
        nw[8] === 0 && nw[9] === 0 && nw[10] === 1 && nw[11] === 0 &&
        nw[12] === 0 && nw[13] === 0 && nw[14] === 0 && nw[15] === 1;

      for (let instIdx = 0; instIdx < instCount; instIdx++) {
        let m0, m1, m2, m4, m5, m6, m8, m9, m10, m12, m13, m14;
        if (isIdentityWorld) {
          const b16 = instIdx * 16;
          m0 = imArr[b16]; m1 = imArr[b16 + 1]; m2 = imArr[b16 + 2];
          m4 = imArr[b16 + 4]; m5 = imArr[b16 + 5]; m6 = imArr[b16 + 6];
          m8 = imArr[b16 + 8]; m9 = imArr[b16 + 9]; m10 = imArr[b16 + 10];
          m12 = imArr[b16 + 12]; m13 = imArr[b16 + 13]; m14 = imArr[b16 + 14];
        } else {
          instMat.fromArray(imArr, instIdx * 16);
          instWorld.multiplyMatrices(node.matrixWorld, instMat);
          const me = instWorld.elements;
          m0 = me[0]; m1 = me[1]; m2 = me[2];
          m4 = me[4]; m5 = me[5]; m6 = me[6];
          m8 = me[8]; m9 = me[9]; m10 = me[10];
          m12 = me[12]; m13 = me[13]; m14 = me[14];
        }
        const c00 = m5 * m10 - m6 * m9;
        const c01 = m6 * m8 - m4 * m10;
        const c02 = m4 * m9 - m5 * m8;
        const det = m0 * c00 + m1 * c01 + m2 * c02;
        const flipWinding = det < 0;
        const isPureTrans =
          m0 === 1 && m5 === 1 && m10 === 1 &&
          m1 === 0 && m2 === 0 && m4 === 0 && m6 === 0 && m8 === 0 && m9 === 0;

        let n00 = 1, n01 = 0, n02 = 0, n10 = 0, n11 = 1, n12 = 0, n20 = 0, n21 = 0, n22 = 1;
        if (norm && !isPureTrans) {
          // Cofactor matrix of upper 3x3 (same direction as inverse-transpose; normalized per vertex)
          const invDetSign = det < 0 ? -1 : 1;
          n00 = c00 * invDetSign;
          n01 = (m2 * m9 - m1 * m10) * invDetSign;
          n02 = (m1 * m6 - m2 * m5) * invDetSign;
          n10 = c01 * invDetSign;
          n11 = (m0 * m10 - m2 * m8) * invDetSign;
          n12 = (m2 * m4 - m0 * m6) * invDetSign;
          n20 = c02 * invDetSign;
          n21 = (m1 * m8 - m0 * m9) * invDetSign;
          n22 = (m0 * m5 - m1 * m4) * invDetSign;
        }
        if (hasInstColor) {
          const ci = instIdx * 3;
          instCol.setRGB(icArr[ci], icArr[ci + 1], icArr[ci + 2]);
        }

        for (const gm of groupMeta) {
          if (!gm.mat) { skipped++; continue; }
          let id = gm.staticId;
          if (id < 0) {
            if (gm.baseTint) {
              combinedTint.copy(gm.baseTint).multiply(instCol);
              id = registerMaterial(gm.mat, combinedTint);
            } else {
              id = registerMaterial(gm.mat, instCol);
            }
          }
          const count = gm.count;
          const triBase = gm.groupTriStart + instIdx * count;
          const pBase = triBase * 9;
          const uBase = triBase * 6;
          const lp = gm.localP;
          const ln = gm.localN;
          if (!flipWinding) {
            if (isPureTrans) {
              for (let k = 0, len = count * 9; k < len; k += 3) {
                posOut[pBase + k] = lp[k] + m12;
                posOut[pBase + k + 1] = lp[k + 1] + m13;
                posOut[pBase + k + 2] = lp[k + 2] + m14;
              }
              if (ln) nrmOut.set(ln, pBase);
            } else {
              for (let k = 0, len = count * 9; k < len; k += 3) {
                const x = lp[k], y = lp[k + 1], z = lp[k + 2];
                posOut[pBase + k] = m0 * x + m4 * y + m8 * z + m12;
                posOut[pBase + k + 1] = m1 * x + m5 * y + m9 * z + m13;
                posOut[pBase + k + 2] = m2 * x + m6 * y + m10 * z + m14;
                if (ln) {
                  const nx = ln[k], ny = ln[k + 1], nz = ln[k + 2];
                  const tx = n00 * nx + n10 * ny + n20 * nz;
                  const ty = n01 * nx + n11 * ny + n21 * nz;
                  const tz = n02 * nx + n12 * ny + n22 * nz;
                  const invL = 1 / (Math.hypot(tx, ty, tz) || 1);
                  nrmOut[pBase + k] = tx * invL;
                  nrmOut[pBase + k + 1] = ty * invL;
                  nrmOut[pBase + k + 2] = tz * invL;
                }
              }
            }
            if (gm.localU) uvOut.set(gm.localU, uBase);
            if (gm.localU1 && uv1Out) uv1Out.set(gm.localU1, uBase);
            if (gm.localVC && vcolOut) vcolOut.set(gm.localVC, triBase * 3);
          } else {
            for (let t = 0; t < count; t++) {
              const lk = t * 9;
              const dk = pBase + lk;
              const verts = [lk, lk + 6, lk + 3];
              for (let vi = 0; vi < 3; vi++) {
                const s = verts[vi], d = dk + vi * 3;
                const x = lp[s], y = lp[s + 1], z = lp[s + 2];
                posOut[d] = m0 * x + m4 * y + m8 * z + m12;
                posOut[d + 1] = m1 * x + m5 * y + m9 * z + m13;
                posOut[d + 2] = m2 * x + m6 * y + m10 * z + m14;
                if (ln) {
                  const nx = ln[s], ny = ln[s + 1], nz = ln[s + 2];
                  const tx = n00 * nx + n10 * ny + n20 * nz;
                  const ty = n01 * nx + n11 * ny + n21 * nz;
                  const tz = n02 * nx + n12 * ny + n22 * nz;
                  const invL = 1 / (Math.hypot(tx, ty, tz) || 1);
                  nrmOut[d] = tx * invL; nrmOut[d + 1] = ty * invL; nrmOut[d + 2] = tz * invL;
                }
              }
              if (gm.localU) {
                const lu = t * 6, du = uBase + lu;
                uvOut[du] = gm.localU[lu]; uvOut[du + 1] = gm.localU[lu + 1];
                uvOut[du + 2] = gm.localU[lu + 4]; uvOut[du + 3] = gm.localU[lu + 5];
                uvOut[du + 4] = gm.localU[lu + 2]; uvOut[du + 5] = gm.localU[lu + 3];
              }
              if (gm.localU1 && uv1Out) {
                const lu = t * 6, du = uBase + lu;
                uv1Out[du] = gm.localU1[lu]; uv1Out[du + 1] = gm.localU1[lu + 1];
                uv1Out[du + 2] = gm.localU1[lu + 4]; uv1Out[du + 3] = gm.localU1[lu + 5];
                uv1Out[du + 4] = gm.localU1[lu + 2]; uv1Out[du + 5] = gm.localU1[lu + 3];
              }
              if (gm.localVC && vcolOut) {
                const lc = t * 3, dc = triBase * 3 + lc;
                vcolOut[dc] = gm.localVC[lc];
                vcolOut[dc + 1] = gm.localVC[lc + 2];
                vcolOut[dc + 2] = gm.localVC[lc + 1];
              }
            }
          }
          idOut.fill(id, triBase, triBase + count);
        }
      }
      return;
    }

    for (const g of groups) {
      const mat = mats[g.materialIndex] || mats[0];
      if (!mat || mat.visible === false) { skipped++; continue; }
      const id = registerMaterial(mat, resolveMaterialTint(mat, geo, g, null));
      if (shaderProgs[id] && !matInvWorlds[id] && node.matrixWorld) {
        instMat.copy(node.matrixWorld).invert();
        const te = instMat.elements;
        matInvWorlds[id] = new Float32Array([
          te[0], te[4], te[8], te[12],
          te[1], te[5], te[9], te[13],
          te[2], te[6], te[10], te[14],
        ]);
      }
      const count = Math.floor(g.count / 3);
      if (count <= 0) continue;
      const P = posOut.subarray(triCount * 9, (triCount + count) * 9);
      const N = (norm && !mat.flatShading) ? nrmOut.subarray(triCount * 9, (triCount + count) * 9) : null;
      const U = uvAttr ? uvOut.subarray(triCount * 6, (triCount + count) * 6) : null;
      const U1 = (uv1Attr && uv1Out) ? uv1Out.subarray(triCount * 6, (triCount + count) * 6) : null;
      const VC = (mat.vertexColors && geo.attributes.color && vcolOut)
        ? vcolOut.subarray(triCount * 3, (triCount + count) * 3)
        : null;
      writeMeshGroupGeometry(node, geo, g, count, P, N, U, v, v2, nm, null, U1, VC);
      idOut.fill(id, triCount, triCount + count);
      triCount += count;
    }
  });

  const concat = (chunks, Type, len) => {
    const out = new Type(len);
    let o = 0;
    for (const c of chunks) { out.set(c, o); o += c.length; }
    return out;
  };
  const mats = concat(matRows, Float32Array, matRows.length * MAT_STRIDE);

  const totalTexBytes = texChunks.reduce((s, c) => s + c.byteLength, 0);
  const texData = new Uint8Array(totalTexBytes);
  let tOff = 0;
  for (const c of texChunks) { texData.set(c, tOff); tOff += c.byteLength; }
  const TEX_META_STRIDE = 10;
  const texMetas = new Uint32Array(texMetaRows.length * TEX_META_STRIDE);
  texMetaRows.forEach((m, i) => texMetas.set(m, i * TEX_META_STRIDE));

  const envCam = packEnvVolumeCamera({ scene, camera, width, height, transparent, shutter });
  const hasTlas = Boolean(blasList && tlasCursor > 0);
  const refitSig = computeRefitSignature(scene, { supportTlas: hasTlas });

  return {
    triCount,
    skipped,
    refitSig,
    pos: posOut,
    nrm: nrmOut,
    uvs: uvOut,
    uv1s: uv1Out,
    vcols: vcolOut,
    matIds: idOut,
    mats,
    shaderProgs,
    matInvWorlds,
    lights: concat(lights, Float32Array, lights.length * LIGHT_STRIDE),
    textures: { data: texData, metas: texMetas, count: texMetaRows.length },
    tlas: hasTlas ? {
      blasList,
      instanceCount: tlasCursor,
      instanceBlasIdx: tlasBlasIdx,
      instanceMatrices: tlasMatrices,
      instanceTints: tlasTints,
      instanceMatOverrides: tlasMatOverrides,
      uniqueTriCount: triCount + uniqueBlasTris,
      effectiveTriCount: triCount + effectiveTlasTris,
    } : null,
    env: envCam.env,
    volume: envCam.volume,
    camera: envCam.camera,
    orthographic: envCam.orthographic,
    _rawEnv: envCam._rawEnv,
  };
}

/**
 * Ultra-fast per-frame animation packer for O(N) Rust BVH refit (`rk_refit`) and WebGPU TLAS refit.
 * Skips all texture atlas extraction, UV packing, material encoding, and shader compilation!
 * Returns null if triangle count, materials, UVs, or mirrored winding signs changed
 * (caller should fall back to full `packSceneForRust`).
 */
export function packSceneGeometryForRefit({ scene, camera, width, height, prevPacked, transparent = false, shutter = 0 }) {
  if (!prevPacked || (!prevPacked.triCount && !prevPacked.tlas?.instanceCount)) return null;
  scene.updateMatrixWorld(true);
  camera.updateMatrixWorld(true);

  const supportTlas = Boolean(prevPacked.tlas);
  if (prevPacked.refitSig !== undefined) {
    const curSig = computeRefitSignature(scene, { supportTlas });
    if (curSig !== prevPacked.refitSig) return null;
  }

  const expectedTris = prevPacked.triCount;
  const expectedInstances = prevPacked.tlas ? prevPacked.tlas.instanceCount : 0;
  const posOut = new Float32Array(expectedTris * 9);
  const nrmOut = new Float32Array(expectedTris * 9);
  const tlasMatrices = supportTlas ? new Float32Array(expectedInstances * 16) : null;
  const lights = [];
  const v = new THREE.Vector3(), v2 = new THREE.Vector3(), nm = new THREE.Matrix3();
  const quat = new THREE.Quaternion(), scl = new THREE.Vector3(), wpos = new THREE.Vector3();
  const instMat = new THREE.Matrix4(), instWorld = new THREE.Matrix4();

  const tlasCounts = supportTlas ? collectRegularTlasCounts(scene) : null;
  const regularKeyCounts = tlasCounts ? tlasCounts.regularKeyCounts : null;
  const nodeKeyCache = tlasCounts ? tlasCounts.nodeKeyCache : null;

  let triCursor = 0;
  let instCursor = 0;
  let mismatch = false;

  walkVisibleRenderNodes(scene, (node) => {
    if (mismatch) return;
    if (node.isLight) {
      packLightNode(node, lights, wpos, quat, scl);
      return;
    }
    if (!node.isMesh) return;
    const geo = node.geometry;
    const pos = geo?.attributes?.position;
    if (!pos) return;
    const matSrc = unwrapMeshMaterial(node);
    const mats = Array.isArray(matSrc) ? matSrc : [matSrc];
    const norm = geo.attributes.normal;
    const groups = resolveEffectiveGroups(geo, matSrc);

    if (supportTlas) {
      if (node.isInstancedMesh) {
        const instCount = Math.max(0, Math.min(node.count | 0, node.instanceMatrix?.count ?? 0));
        if (instCount <= 0) return;
        let meshTris = 0;
        let hasEmissive = false;
        for (const g of groups) {
          const m = mats[g.materialIndex] || mats[0];
          if (!m || m.visible === false) continue;
          const c = Math.floor(g.count / 3);
          if (c > 0) {
            meshTris += c;
            if (isEmissiveMaterial(m)) hasEmissive = true;
          }
        }
        if (meshTris > 0 && !(hasEmissive && meshTris * instCount <= 1024)) {
          if (instCursor + instCount > expectedInstances) { mismatch = true; return; }
          const imArr = node.instanceMatrix.array;
          const nw = node.matrixWorld.elements;
          const isIdW =
            nw[0] === 1 && nw[1] === 0 && nw[2] === 0 && nw[3] === 0 &&
            nw[4] === 0 && nw[5] === 1 && nw[6] === 0 && nw[7] === 0 &&
            nw[8] === 0 && nw[9] === 0 && nw[10] === 1 && nw[11] === 0 &&
            nw[12] === 0 && nw[13] === 0 && nw[14] === 0 && nw[15] === 1;
          if (isIdW) {
            tlasMatrices.set(imArr.subarray(0, instCount * 16), instCursor * 16);
          } else {
            for (let i = 0; i < instCount; i++) {
              instMat.fromArray(imArr, i * 16);
              instWorld.multiplyMatrices(node.matrixWorld, instMat);
              tlasMatrices.set(instWorld.elements, (instCursor + i) * 16);
            }
          }
          instCursor += instCount;
          return;
        }
      } else {
        const rk = nodeKeyCache.get(node);
        if (rk && regularKeyCounts.get(rk) >= 2) {
          if (instCursor + 1 > expectedInstances) { mismatch = true; return; }
          tlasMatrices.set(node.matrixWorld.elements, instCursor * 16);
          instCursor += 1;
          return;
        }
      }
    }

    if (node.isInstancedMesh) {
      const instCount = Math.max(0, Math.min(node.count | 0, node.instanceMatrix?.count ?? 0));
      if (instCount <= 0) return;
      const index = geo.index;
      // Match group-major order AND negative-determinant winding swap 1:1 with packSceneForRust!
      const imArr = node.instanceMatrix.array;
      for (const g of groups) {
        const mat = mats[g.materialIndex] || mats[0];
        if (!mat || mat.visible === false) continue;
        const count = Math.floor(g.count / 3);
        if (count <= 0) continue;
        const totalGroupTris = count * instCount;
        if (triCursor + totalGroupTris > expectedTris) {
          mismatch = true;
          return;
        }
        const localP = new Float32Array(count * 9);
        const localN = (norm && !mat.flatShading) ? new Float32Array(count * 9) : null;
        const start = g.start;
        for (let t = 0; t < count; t++) {
          const i0 = index ? index.getX(start + t * 3) : start + t * 3;
          const i1 = index ? index.getX(start + t * 3 + 1) : start + t * 3 + 1;
          const i2 = index ? index.getX(start + t * 3 + 2) : start + t * 3 + 2;
          const pOff = t * 9;
          localP[pOff] = pos.getX(i0); localP[pOff + 1] = pos.getY(i0); localP[pOff + 2] = pos.getZ(i0);
          localP[pOff + 3] = pos.getX(i1); localP[pOff + 4] = pos.getY(i1); localP[pOff + 5] = pos.getZ(i1);
          localP[pOff + 6] = pos.getX(i2); localP[pOff + 7] = pos.getY(i2); localP[pOff + 8] = pos.getZ(i2);
          if (localN) {
            localN[pOff] = norm.getX(i0); localN[pOff + 1] = norm.getY(i0); localN[pOff + 2] = norm.getZ(i0);
            localN[pOff + 3] = norm.getX(i1); localN[pOff + 4] = norm.getY(i1); localN[pOff + 5] = norm.getZ(i1);
            localN[pOff + 6] = norm.getX(i2); localN[pOff + 7] = norm.getY(i2); localN[pOff + 8] = norm.getZ(i2);
          }
        }
        const nw = node.matrixWorld.elements;
        const isIdentityWorld =
          nw[0] === 1 && nw[1] === 0 && nw[2] === 0 && nw[3] === 0 &&
          nw[4] === 0 && nw[5] === 1 && nw[6] === 0 && nw[7] === 0 &&
          nw[8] === 0 && nw[9] === 0 && nw[10] === 1 && nw[11] === 0 &&
          nw[12] === 0 && nw[13] === 0 && nw[14] === 0 && nw[15] === 1;
        for (let instIdx = 0; instIdx < instCount; instIdx++) {
          let m0, m1, m2, m4, m5, m6, m8, m9, m10, m12, m13, m14;
          if (isIdentityWorld) {
            const b16 = instIdx * 16;
            m0 = imArr[b16]; m1 = imArr[b16 + 1]; m2 = imArr[b16 + 2];
            m4 = imArr[b16 + 4]; m5 = imArr[b16 + 5]; m6 = imArr[b16 + 6];
            m8 = imArr[b16 + 8]; m9 = imArr[b16 + 9]; m10 = imArr[b16 + 10];
            m12 = imArr[b16 + 12]; m13 = imArr[b16 + 13]; m14 = imArr[b16 + 14];
          } else {
            instMat.fromArray(imArr, instIdx * 16);
            instWorld.multiplyMatrices(node.matrixWorld, instMat);
            const me = instWorld.elements;
            m0 = me[0]; m1 = me[1]; m2 = me[2];
            m4 = me[4]; m5 = me[5]; m6 = me[6];
            m8 = me[8]; m9 = me[9]; m10 = me[10];
            m12 = me[12]; m13 = me[13]; m14 = me[14];
          }
          const c00 = m5 * m10 - m6 * m9;
          const c01 = m6 * m8 - m4 * m10;
          const c02 = m4 * m9 - m5 * m8;
          const det = m0 * c00 + m1 * c01 + m2 * c02;
          const isPureTrans =
            m0 === 1 && m5 === 1 && m10 === 1 &&
            m1 === 0 && m2 === 0 && m4 === 0 && m6 === 0 && m8 === 0 && m9 === 0;
          let n00 = 1, n01 = 0, n02 = 0, n10 = 0, n11 = 1, n12 = 0, n20 = 0, n21 = 0, n22 = 1;
          if (localN && !isPureTrans) {
            const invDetSign = det < 0 ? -1 : 1;
            n00 = c00 * invDetSign;
            n01 = (m2 * m9 - m1 * m10) * invDetSign;
            n02 = (m1 * m6 - m2 * m5) * invDetSign;
            n10 = c01 * invDetSign;
            n11 = (m0 * m10 - m2 * m8) * invDetSign;
            n12 = (m2 * m4 - m0 * m6) * invDetSign;
            n20 = c02 * invDetSign;
            n21 = (m1 * m8 - m0 * m9) * invDetSign;
            n22 = (m0 * m5 - m1 * m4) * invDetSign;
          }
          const pBase = triCursor * 9;
          if (det >= 0) {
            if (isPureTrans) {
              for (let k = 0, len = count * 9; k < len; k += 3) {
                posOut[pBase + k] = localP[k] + m12;
                posOut[pBase + k + 1] = localP[k + 1] + m13;
                posOut[pBase + k + 2] = localP[k + 2] + m14;
              }
              if (localN) nrmOut.set(localN, pBase);
            } else {
              for (let k = 0, len = count * 9; k < len; k += 3) {
                const x = localP[k], y = localP[k + 1], z = localP[k + 2];
                posOut[pBase + k] = m0 * x + m4 * y + m8 * z + m12;
                posOut[pBase + k + 1] = m1 * x + m5 * y + m9 * z + m13;
                posOut[pBase + k + 2] = m2 * x + m6 * y + m10 * z + m14;
                if (localN) {
                  const nx = localN[k], ny = localN[k + 1], nz = localN[k + 2];
                  const tx = n00 * nx + n10 * ny + n20 * nz;
                  const ty = n01 * nx + n11 * ny + n21 * nz;
                  const tz = n02 * nx + n12 * ny + n22 * nz;
                  const invL = 1 / (Math.hypot(tx, ty, tz) || 1);
                  nrmOut[pBase + k] = tx * invL;
                  nrmOut[pBase + k + 1] = ty * invL;
                  nrmOut[pBase + k + 2] = tz * invL;
                }
              }
            }
          } else {
            for (let t = 0; t < count; t++) {
              const lk = t * 9;
              const dk = pBase + lk;
              const verts = [lk, lk + 6, lk + 3];
              for (let vi = 0; vi < 3; vi++) {
                const s = verts[vi], d = dk + vi * 3;
                const x = localP[s], y = localP[s + 1], z = localP[s + 2];
                posOut[d] = m0 * x + m4 * y + m8 * z + m12;
                posOut[d + 1] = m1 * x + m5 * y + m9 * z + m13;
                posOut[d + 2] = m2 * x + m6 * y + m10 * z + m14;
                if (localN) {
                  const nx = localN[s], ny = localN[s + 1], nz = localN[s + 2];
                  const tx = n00 * nx + n10 * ny + n20 * nz;
                  const ty = n01 * nx + n11 * ny + n21 * nz;
                  const tz = n02 * nx + n12 * ny + n22 * nz;
                  const invL = 1 / (Math.hypot(tx, ty, tz) || 1);
                  nrmOut[d] = tx * invL; nrmOut[d + 1] = ty * invL; nrmOut[d + 2] = tz * invL;
                }
              }
            }
          }
          triCursor += count;
        }
      }
      return;
    }

    for (const g of groups) {
      const mat = mats[g.materialIndex] || mats[0];
      if (!mat || mat.visible === false) continue;
      const count = Math.floor(g.count / 3);
      if (count <= 0) continue;
      if (triCursor + count > expectedTris) {
        mismatch = true;
        return;
      }
      const P = posOut.subarray(triCursor * 9, (triCursor + count) * 9);
      const N = (norm && !mat.flatShading) ? nrmOut.subarray(triCursor * 9, (triCursor + count) * 9) : null;
      writeMeshGroupGeometry(node, geo, g, count, P, N, null, v, v2, nm);
      triCursor += count;
    }
  });

  if (mismatch || triCursor !== expectedTris || (supportTlas && instCursor !== expectedInstances)) {
    return null;
  }

  const lightsOut = new Float32Array(lights.length * LIGHT_STRIDE);
  for (let i = 0; i < lights.length; i++) lightsOut.set(lights[i], i * LIGHT_STRIDE);

  const envCam = packEnvVolumeCamera({
    scene,
    camera,
    width,
    height,
    transparent,
    shutter,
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
    env: envCam.env,
    volume: envCam.volume,
    camera: envCam.camera,
    orthographic: envCam.orthographic,
  };
}

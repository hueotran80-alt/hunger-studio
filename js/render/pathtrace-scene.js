import * as THREE from 'three';
import { budgetSnapshot } from './trace-snapshot-budget.js';
import { hasActiveMorphTargets, sceneInstanceCount, unwrapMeshMaterial } from './trace-geometry.js';
import { getShaderGraphForMaterial, bakeShaderGraphTextures } from '../core/shader-graph.js';
import { applyCameraProjectionForAspect } from '../core/camera-manager.js';

function _extractTexRgbaForReproject(tex) {
  const img = tex?.image;
  if (!img) return null;
  const w = img.width || img.naturalWidth || 0;
  const h = img.height || img.naturalHeight || 0;
  if (!w || !h) return null;
  if (img.data && img.data.length >= w * h * 4) {
    const data = (img.data instanceof Uint8Array || img.data instanceof Uint8ClampedArray)
      ? img.data
      : Uint8Array.from(img.data, (v) => Math.max(0, Math.min(255, Math.round(v * 255))));
    return { w, h, data, flipY: Boolean(tex.flipY) };
  }
  if (typeof document !== 'undefined') {
    try {
      const c = document.createElement('canvas');
      c.width = w; c.height = h;
      const ctx = c.getContext('2d', { willReadFrequently: true });
      ctx.drawImage(img, 0, 0, w, h);
      return { w, h, data: ctx.getImageData(0, 0, w, h).data, flipY: Boolean(tex.flipY) };
    } catch (_) {
      return null;
    }
  }
  return null;
}

function _uvAttrsDiffer(uv0, uv1) {
  if (!uv0 || !uv1) return false;
  if (uv0.count !== uv1.count) return true;
  const n = uv0.count;
  const step = Math.max(1, Math.floor(n / 2048));
  for (let i = 0; i < n; i += step) {
    if (Math.abs(uv0.getX(i) - uv1.getX(i)) > 1e-4 || Math.abs(uv0.getY(i) - uv1.getY(i)) > 1e-4) {
      return true;
    }
  }
  return false;
}

/**
 * Reprojects a UV1 texture (e.g. glTF aoMap/lightMap) into UV0 texture space using exact
 * per-triangle barycentric interpolation so UV0-only GPU path tracers sample the true UV1 data.
 */
function _reprojectUv1ToUv0Texture(tex, geometry, res = 128) {
  const src = _extractTexRgbaForReproject(tex);
  const uv0 = geometry?.attributes?.uv;
  const uv1 = geometry?.attributes?.uv1;
  if (!src || !uv0 || !uv1) return null;

  const size = Math.max(32, Math.min(512, res | 0));
  const out = new Uint8Array(size * size * 4);
  // Default neutral white (for AO=1) in unmapped texels
  out.fill(255);
  const idx = geometry.index;
  const triCount = Math.floor((idx ? idx.count : uv0.count) / 3);

  const sampleSrc = (u, v) => {
    const fu = ((u % 1) + 1) % 1;
    const fv = ((v % 1) + 1) % 1;
    const sx = Math.min(src.w - 1, Math.floor(fu * src.w));
    const sy = Math.min(src.h - 1, Math.floor((src.flipY ? (1 - fv) : fv) * src.h));
    const o = (sy * src.w + sx) * 4;
    return [src.data[o], src.data[o + 1], src.data[o + 2], src.data[o + 3]];
  };

  for (let t = 0; t < triCount; t++) {
    const i0 = idx ? idx.getX(t * 3) : t * 3;
    const i1 = idx ? idx.getX(t * 3 + 1) : t * 3 + 1;
    const i2 = idx ? idx.getX(t * 3 + 2) : t * 3 + 2;
    const x0 = uv0.getX(i0) * size, y0 = uv0.getY(i0) * size;
    const x1 = uv0.getX(i1) * size, y1 = uv0.getY(i1) * size;
    const x2 = uv0.getX(i2) * size, y2 = uv0.getY(i2) * size;

    const a0 = uv1.getX(i0), b0 = uv1.getY(i0);
    const a1 = uv1.getX(i1), b1 = uv1.getY(i1);
    const a2 = uv1.getX(i2), b2 = uv1.getY(i2);

    const denom = (y1 - y2) * (x0 - x2) + (x2 - x1) * (y0 - y2);
    if (Math.abs(denom) < 1e-6) continue;
    const invDenom = 1 / denom;

    const minX = Math.max(0, Math.floor(Math.min(x0, x1, x2)));
    const maxX = Math.min(size - 1, Math.ceil(Math.max(x0, x1, x2)));
    const minY = Math.max(0, Math.floor(Math.min(y0, y1, y2)));
    const maxY = Math.min(size - 1, Math.ceil(Math.max(y0, y1, y2)));

    for (let py = minY; py <= maxY; py++) {
      const cy = py + 0.5;
      for (let px = minX; px <= maxX; px++) {
        const cx = px + 0.5;
        const w0 = ((y1 - y2) * (cx - x2) + (x2 - x1) * (cy - y2)) * invDenom;
        const w1 = ((y2 - y0) * (cx - x2) + (x0 - x2) * (cy - y2)) * invDenom;
        const w2 = 1 - w0 - w1;
        if (w0 < -1e-3 || w1 < -1e-3 || w2 < -1e-3) continue;
        const u1 = w0 * a0 + w1 * a1 + w2 * a2;
        const v1 = w0 * b0 + w1 * b1 + w2 * b2;
        const c = sampleSrc(u1, v1);
        const dstOff = (py * size + px) * 4;
        out[dstOff] = c[0];
        out[dstOff + 1] = c[1];
        out[dstOff + 2] = c[2];
        out[dstOff + 3] = c[3];
      }
    }
  }

  const rebaked = new THREE.DataTexture(out, size, size, THREE.RGBAFormat);
  rebaked.colorSpace = tex.colorSpace || THREE.NoColorSpace;
  rebaked.wrapS = tex.wrapS;
  rebaked.wrapT = tex.wrapT;
  rebaked.flipY = false;
  rebaked.channel = 0;
  rebaked.needsUpdate = true;
  return rebaked;
}

const isPBR = (material) => material?.isMeshStandardMaterial || material?.isMeshPhysicalMaterial;

function excluded(node, root) {
  for (let parent = node; parent; parent = parent.parent) {
    if (!parent.visible) return true;
    if (parent !== root) {
      const data = parent.userData || {};
      if (data.isShadowCatcher || parent.name === 'Procedural_Sky_Dome') return true;
      if (data.isRenderableStage) continue;
      if (node.isLight && parent.name === 'Studio_Lighting') continue;
      if (data.isSystemObject || data.isHelper || data.isLightHelper || data.isCameraPart ||
          data.isCameraObject || parent.isCamera || parent.isTransformControls || parent.isTransformControlsRoot || parent.isBone) return true;
    }
  }
  return false;
}

export function getTracingSize(width, height, scale, limits = null) {
  if (![width, height].every((n) => Number.isFinite(n) && n > 0) || ![0.5, 1, 2].includes(scale)) {
    throw new Error('Invalid render dimensions.');
  }
  const devMaxDim = Number(limits?.maxTextureDimension2D);
  const devMaxSbb = Number(limits?.maxStorageBufferBindingSize);
  const maxDim = Number.isFinite(devMaxDim) && devMaxDim > 0 ? Math.min(3840, devMaxDim) : 2048;
  const maxPixels = Number.isFinite(devMaxSbb) && devMaxSbb > 0
    ? Math.min(3840 * 2160, Math.floor(devMaxSbb / 16))
    : 2000000;
  const factor = Math.min(scale, maxDim / width, maxDim / height, Math.sqrt(maxPixels / (width * height)));
  return { width: Math.max(1, Math.floor(width * factor)), height: Math.max(1, Math.floor(height * factor)) };
}

export function cloneTracingCamera(source, aspect, options = {}) {
  source.updateWorldMatrix(true, false);
  const ud = source.userData && typeof source.userData === 'object' ? source.userData : null;
  const wantPhysicalDof = Boolean(
    !source.isOrthographicCamera &&
    options?.PhysicalCameraClass &&
    ud?.dofEnabled &&
    ((Number(ud.apertureFstop) > 0) || (Number(ud.aperture) > 0))
  );
  const camera = source.isOrthographicCamera
    ? new THREE.OrthographicCamera(source.left, source.right, source.top, source.bottom, source.near, source.far)
    : wantPhysicalDof
      ? new options.PhysicalCameraClass(source.fov, aspect, source.near, source.far)
      : new THREE.PerspectiveCamera(source.fov, aspect, source.near, source.far);
  source.matrixWorld.decompose(camera.position, camera.quaternion, camera.scale);
  camera.up.copy(source.up);
  camera.zoom = source.zoom;
  camera.layers.mask = source.layers.mask;
  // Preserve optical & DOF metadata (aperture, focusDistance, sensorFit, shiftX/Y) for path tracers
  if (ud) {
    const opticalKeys = [
      'isCameraData', 'dofEnabled', 'aperture', 'apertureFstop', 'focusDistance',
      'focalLengthMm', 'sensorWidthMm', 'sensorHeightMm', 'sensorFit', 'shiftX', 'shiftY',
    ];
    for (const k of opticalKeys) {
      if (ud[k] !== undefined) camera.userData[k] = ud[k];
    }
  }
  if (camera.isOrthographicCamera) {
    const center = (source.left + source.right) / 2;
    const halfWidth = (source.top - source.bottom) * aspect / 2;
    camera.left = center - halfWidth;
    camera.right = center + halfWidth;
    if (source.view) camera.view = { ...source.view };
    camera.updateProjectionMatrix();
  } else {
    camera.filmGauge = source.filmGauge;
    camera.filmOffset = source.filmOffset;
    if (source.view) camera.view = { ...source.view };
    if (camera.userData.isCameraData || camera.userData.sensorFit || camera.userData.focalLengthMm) {
      applyCameraProjectionForAspect(camera, aspect);
    } else {
      camera.updateProjectionMatrix();
    }
    if (wantPhysicalDof) {
      const focusDist = Math.max(0.01, Number(ud.focusDistance) || 5.0);
      camera.focusDistance = focusDist;
      camera.fStop = Number(ud.apertureFstop) > 0
        ? Number(ud.apertureFstop)
        : Math.max(0.1, camera.getFocalLength() / Math.max(1e-4, 2 * Number(ud.aperture) * 1000));
    }
  }
  camera.updateMatrixWorld(true);
  return camera;
}

export function buildTracingScene({ scene, rootContainer = null, lightsGroup = null, fallbackLights = true, maxTriangles = 200000, bakeShaderGraphs = true, preserveInstancing = false, maxInstances }) {
  const out = new THREE.Scene();
  out.background = scene.background?.isColor ? scene.background.clone() : null;
  const resources = new Set();
  const materials = new Map();
  const textures = new Map();
  const geometries = new Map();
  const pending = [];
  let budget;
  const visited = new Set();
  const result = {
    scene: out, meshCount: 0, lightCount: 0, bakedSkinned: 0, skippedSkinned: 0, skippedMaterial: 0,
    triangleCount: 0, environmentSkipped: false, bakedInstanceColors: 0,
    prepareGeometry() {
      // Both native packers consume the original groups, colours and draw range.
      // The flat geometry generator alone needs RGBA padding and a mesh per group.
      if (preserveInstancing) return;
      const meshNodes = [];
      out.traverse((node) => { if (node.isMesh) meshNodes.push(node); });
      for (const mesh of meshNodes) {
        const geometry = mesh.geometry;
        const color = geometry.attributes.color;
        const rgba = new Float32Array(geometry.attributes.position.count * 4);
        for (let i = 0; i < rgba.length / 4; i++) {
          rgba[i * 4] = color ? color.getX(i) : 1;
          rgba[i * 4 + 1] = color ? color.getY(i) : 1;
          rgba[i * 4 + 2] = color ? color.getZ(i) : 1;
          rgba[i * 4 + 3] = color?.itemSize === 4 ? color.getW(i) : 1;
        }
        geometry.setAttribute('color', new THREE.BufferAttribute(rgba, 4));
        const total = geometry.index?.count ?? geometry.attributes.position.count;
        const multiple = Array.isArray(mesh.material);
        if (!multiple && geometry.drawRange.start === 0 && geometry.drawRange.count >= total) continue;
        // The generator ignores drawRange and assigns one material per mesh instead of per group.
        const groups = multiple ? geometry.groups : [{ start: 0, count: total }];
        for (const group of groups) {
          const material = multiple ? mesh.material[group.materialIndex] : mesh.material;
          if (!material) continue;
          const start = Math.max(group.start, geometry.drawRange.start);
          const end = Math.min(total, group.start + group.count, geometry.drawRange.start + geometry.drawRange.count);
          if (end <= start) continue;
          const part = geometry.clone();
          const indices = geometry.index
            ? geometry.index.array.slice(start, end)
            : Uint32Array.from({ length: end - start }, (_, i) => start + i);
          part.setIndex(new THREE.BufferAttribute(indices, 1));
          part.clearGroups();
          part.setDrawRange(0, Infinity);
          resources.add(part);
          const child = new THREE.Mesh(part, material);
          child.name = mesh.name;
          child.matrix.copy(mesh.matrix);
          child.matrixAutoUpdate = false;
          out.add(child);
        }
        out.remove(mesh);
      }
      result.meshCount = 0;
      out.traverse((node) => { if (node.isMesh) result.meshCount++; });
      out.updateMatrixWorld(true);
    },
    dispose() {
      for (const resource of resources) resource.dispose();
      resources.clear();
      geometries.clear();
      textures.clear();
      materials.clear();
      visited.clear();
      out.clear();
    }
  };
  function copyTexture(texture) {
    if (!textures.has(texture)) {
      const clone = texture.clone();
      clone.needsUpdate = true;
      textures.set(texture, clone);
      resources.add(clone);
    }
    return textures.get(texture);
  }
  function copyMaterial(material) {
    if (!materials.has(material)) {
      const clone = material.clone();
      for (const key of Object.keys(clone)) {
        const val = clone[key];
        if (val?.isTexture) {
          const texCopy = copyTexture(val);
          // GLB aoMap/lightMap commonly target UV1 (channel 1).
          // When bakeShaderGraphs===false (Rust/WebGPU), preserve channel=1 for native UV1 sampling.
          // For UV0-only GPU path tracer (bakeShaderGraphs===true), defer UV1->UV0 copy/reprojection to per-mesh visit().
          if (texCopy.channel !== 0) {
            if (texCopy.channel === 1 && (!bakeShaderGraphs || key === 'aoMap' || key === 'lightMap')) {
              // UV1 is natively supported on WebGPU/Rust (!bakeShaderGraphs), and aoMap/lightMap UV1 is remapped/reprojected for GPU.
            } else {
              throw new Error(`Texture "${key}" uses UV${texCopy.channel}; path tracing supports UV0 textures only (UV1+ unsupported).`);
            }
          }
          clone[key] = texCopy;
        }
      }
      const sg = getShaderGraphForMaterial(material);
      if (sg) {
        if (bakeShaderGraphs) {
          const baked = bakeShaderGraphTextures(THREE, material, sg, { res: 128 });
          if (baked) {
            for (const bt of baked.textures) resources.add(bt);
            clone.map = baked.map;
            clone.color?.setHex?.(0xffffff);
            clone.roughnessMap = baked.roughnessMap;
            clone.roughness = 1.0;
            clone.metalnessMap = baked.metalnessMap;
            clone.metalness = 1.0;
            if (baked.emissiveMap) {
              clone.emissiveMap = baked.emissiveMap;
              clone.emissive?.setHex?.(0xffffff);
              clone.emissiveIntensity = Math.max(baked.emissiveIntensity || 1.0, clone.emissiveIntensity || 1.0);
            }
            if (baked.normalMap) {
              clone.normalMap = baked.normalMap;
            }
            if (baked.hasAlpha && !clone.transparent && !(clone.alphaTest > 0)) {
              clone.transparent = true;
            }
            clone.needsUpdate = true;
          }
        } else {
          // Preserve ShaderGraph JSON for engines with native bytecode VMs (Rust CPU path tracer)
          clone.userData = { ...(clone.userData || {}), shaderGraphJson: sg.toJSON() };
        }
      }
      materials.set(material, clone);
      resources.add(clone);
    }
    return materials.get(material);
  }
  function tintMaterial(material, color) {
    const clone = material.clone();
    clone.color = material.color.clone().multiply(color);
    resources.add(clone);
    return clone;
  }
  function refreshWorldMatrices(obj, updateChildren) {
    for (let p = obj; p; p = p.parent) p.matrixWorldNeedsUpdate = true;
    obj.updateWorldMatrix(true, updateChildren);
  }
  function bakeSkin(node, geometry) {
    // updateWorldMatrix does not refresh SkinnedMesh.bindMatrixInverse in r160.
    const bindInverse = node.bindMode === THREE.AttachedBindMode
      ? node.matrixWorld.clone().invert() : node.bindMatrix.clone().invert();
    const bones = node.skeleton.bones.map((bone, i) => {
      refreshWorldMatrices(bone, false);
      return new THREE.Matrix4().multiplyMatrices(bone.matrixWorld, node.skeleton.boneInverses[i])
        .premultiply(bindInverse).multiply(node.bindMatrix);
    });
    const { skinIndex, skinWeight } = node.geometry.attributes;
    const count = node.geometry.attributes.position.count;
    const position = new THREE.Float32BufferAttribute(new Float32Array(count * 3), 3);
    const normal = node.geometry.attributes.normal && new THREE.Float32BufferAttribute(new Float32Array(count * 3), 3);
    const tangent = node.geometry.attributes.tangent && new THREE.Float32BufferAttribute(new Float32Array(count * 4), 4);
    geometry.setAttribute('position', position);
    if (normal) geometry.setAttribute('normal', normal);
    if (tangent) geometry.setAttribute('tangent', tangent);
    const vertex = new THREE.Vector3(), posed = new THREE.Vector4();
    const direction = new THREE.Vector3(), baseNormal = new THREE.Vector3(), delta = new THREE.Vector3();
    const indices = new THREE.Vector4(), weights = new THREE.Vector4();
    const skin = new THREE.Matrix4(), rotation = new THREE.Matrix3();
    const _bakeNormalMat = new THREE.Matrix3();
    const negDet = new Uint8Array(count);
    let hasNegDet = false;
    const morphNormals = node.geometry.morphAttributes.normal;
    for (let i = 0; i < position.count; i++) {
      THREE.Mesh.prototype.getVertexPosition.call(node, i, vertex);
      indices.fromBufferAttribute(skinIndex, i);
      weights.fromBufferAttribute(skinWeight, i);
      skin.elements.fill(0);
      for (let j = 0; j < 4; j++) {
        const weight = weights.getComponent(j);
        if (weight === 0) continue;
        const matrix = bones[indices.getComponent(j)].elements;
        for (let k = 0; k < 16; k++) skin.elements[k] += weight * matrix[k];
      }
      posed.set(vertex.x, vertex.y, vertex.z, 1).applyMatrix4(skin);
      position.setXYZ(i, posed.x, posed.y, posed.z);
      rotation.setFromMatrix4(skin);
      const det = skin.determinant();
      if (det < 0) { negDet[i] = 1; hasNegDet = true; }
      const normalMat = Math.abs(det) > 1e-12
        ? _bakeNormalMat.getNormalMatrix(skin)
        : rotation;
      if (normal) {
        baseNormal.fromBufferAttribute(node.geometry.attributes.normal, i);
        direction.copy(baseNormal);
        if (morphNormals && node.morphTargetInfluences) {
          for (let j = 0; j < morphNormals.length; j++) {
            const weight = node.morphTargetInfluences[j];
            if (weight === 0) continue;
            delta.fromBufferAttribute(morphNormals[j], i);
            if (!node.geometry.morphTargetsRelative) delta.sub(baseNormal);
            direction.addScaledVector(delta, weight);
          }
        }
        direction.applyMatrix3(normalMat).normalize();
        normal.setXYZ(i, direction.x, direction.y, direction.z);
      }
      if (tangent) {
        direction.fromBufferAttribute(node.geometry.attributes.tangent, i).applyMatrix3(rotation).normalize();
        tangent.setXYZW(i, direction.x, direction.y, direction.z, node.geometry.attributes.tangent.getW(i));
      }
    }
    if (hasNegDet) {
      if (geometry.index) {
        const idxAttr = geometry.index;
        for (let t = 0; t + 2 < idxAttr.count; t += 3) {
          const i0 = idxAttr.getX(t);
          if (negDet[i0]) {
            const i1 = idxAttr.getX(t + 1);
            const i2 = idxAttr.getX(t + 2);
            idxAttr.setX(t + 1, i2);
            idxAttr.setX(t + 2, i1);
          }
        }
        idxAttr.needsUpdate = true;
      } else {
        for (let t = 0; t + 2 < count; t += 3) {
          if (negDet[t]) {
            const b = t + 1, c = t + 2;
            const bx = position.getX(b), by = position.getY(b), bz = position.getZ(b);
            position.setXYZ(b, position.getX(c), position.getY(c), position.getZ(c));
            position.setXYZ(c, bx, by, bz);
            if (normal) {
              const nbx = normal.getX(b), nby = normal.getY(b), nbz = normal.getZ(b);
              normal.setXYZ(b, normal.getX(c), normal.getY(c), normal.getZ(c));
              normal.setXYZ(c, nbx, nby, nbz);
            }
          }
        }
      }
    }
    geometry.morphAttributes = {};
    geometry.deleteAttribute('skinIndex');
    geometry.deleteAttribute('skinWeight');
    if (!normal) geometry.computeVertexNormals();
    geometry.computeBoundingBox();
    geometry.computeBoundingSphere();
  }
  function copyGeometry(node) {
    const morph = hasActiveMorphTargets(node);
    if (!geometries.has(node.geometry) || node.isSkinnedMesh || morph) {
      const geometry = node.geometry.clone();
      resources.add(geometry);
      if (node.isSkinnedMesh) {
        bakeSkin(node, geometry);
      } else if (morph) {
        const position = geometry.attributes.position;
        const vertex = new THREE.Vector3();
        for (let i = 0; i < position.count; i++) {
          node.getVertexPosition(i, vertex);
          position.setXYZ(i, vertex.x, vertex.y, vertex.z);
        }
        geometry.morphAttributes = {};
        geometry.computeVertexNormals();
      } else {
        const compact = budget?.replacements.get(node.geometry);
        if (compact) {
          geometry.setIndex(compact.index);
          geometry.groups = compact.groups;
          geometry.drawRange = compact.drawRange;
        }
        geometries.set(node.geometry, geometry);
      }
      return geometry;
    }
    return geometries.get(node.geometry);
  }
  function addMesh(node, geometry, material, matrix) {
    const triangles = (geometry.index?.count ?? geometry.attributes.position.count) / 3;
    if (!preserveInstancing) result.triangleCount += triangles;
    const mesh = new THREE.Mesh(geometry, material);
    mesh.name = node.name;
    mesh.matrix.copy(matrix);
    mesh.matrixAutoUpdate = false;
    out.add(mesh);
    result.meshCount++;
  }
  function copyMesh(node, original) {
    const list = Array.isArray(original) ? original : [original];
    let copied = list.map(copyMaterial);
    let geometry = copyGeometry(node);
    // For UV0-only GPU path tracer (bakeShaderGraphs===true), faithfully resolve aoMap/lightMap UV1
    // either by copying uv1->uv (when no UV0 maps exist) or reprojecting UV1 pixels into UV0 space.
    if (bakeShaderGraphs && geometry.attributes?.uv1) {
      const uv1MatNeedsFix = copied.some((m) => (m.aoMap?.channel === 1) || (m.lightMap?.channel === 1));
      if (uv1MatNeedsFix) {
        const hasUv0Maps = copied.some((m) => {
          for (const k of Object.keys(m)) {
            if (k === 'aoMap' || k === 'lightMap') continue;
            if (m[k]?.isTexture) return true;
          }
          return false;
        });
        if (!hasUv0Maps) {
          // Mesh only maps UV1 (aoMap/lightMap): copy uv1 coordinates into uv0 directly (zero loss!)
          if (geometries.get(node.geometry) === geometry) {
            geometry = geometry.clone();
            resources.add(geometry);
          }
          geometry.setAttribute('uv', geometry.attributes.uv1.clone());
          copied = copied.map((m) => {
            if (m.aoMap?.channel !== 1 && m.lightMap?.channel !== 1) return m;
            const mc = m.clone();
            resources.add(mc);
            if (mc.aoMap?.channel === 1) {
              const t = mc.aoMap.clone(); t.channel = 0; t.needsUpdate = true; resources.add(t); mc.aoMap = t;
            }
            if (mc.lightMap?.channel === 1) {
              const t = mc.lightMap.clone(); t.channel = 0; t.needsUpdate = true; resources.add(t); mc.lightMap = t;
            }
            return mc;
          });
        } else {
          const differs = _uvAttrsDiffer(geometry.attributes.uv, geometry.attributes.uv1);
          copied = copied.map((m) => {
            if (m.aoMap?.channel !== 1 && m.lightMap?.channel !== 1) return m;
            const mc = m.clone();
            resources.add(mc);
            for (const slot of ['aoMap', 'lightMap']) {
              const tex = mc[slot];
              if (!tex || tex.channel !== 1) continue;
              if (differs) {
                const rebaked = _reprojectUv1ToUv0Texture(tex, geometry, 128);
                if (rebaked) {
                  resources.add(rebaked);
                  mc[slot] = rebaked;
                  continue;
                }
              }
              const t = tex.clone(); t.channel = 0; t.needsUpdate = true; resources.add(t); mc[slot] = t;
            }
            return mc;
          });
        }
      }
    } else if (bakeShaderGraphs) {
      // No uv1 attribute present; clear channel=1 on aoMap/lightMap cleanly
      copied = copied.map((m) => {
        if (m.aoMap?.channel !== 1 && m.lightMap?.channel !== 1) return m;
        const mc = m.clone();
        resources.add(mc);
        if (mc.aoMap?.channel === 1) { const t = mc.aoMap.clone(); t.channel = 0; resources.add(t); mc.aoMap = t; }
        if (mc.lightMap?.channel === 1) { const t = mc.lightMap.clone(); t.channel = 0; resources.add(t); mc.lightMap = t; }
        return mc;
      });
    }
    const material = Array.isArray(original) ? copied : copied[0];
    if (node.isInstancedMesh) {
      if (preserveInstancing) {
        const activeCount = sceneInstanceCount(node);
        const im = new THREE.InstancedMesh(geometry, material, activeCount);
        im.name = node.name;
        im.instanceMatrix.array.set(node.instanceMatrix.array.subarray(0, activeCount * 16));
        im.instanceMatrix.needsUpdate = true;
        if (node.instanceColor) {
          im.instanceColor = new THREE.InstancedBufferAttribute(
            new Float32Array(node.instanceColor.array.subarray(0, activeCount * 3)),
            3
          );
          result.bakedInstanceColors += activeCount;
        }
        im.matrix.copy(node.matrixWorld);
        im.matrixAutoUpdate = false;
        out.add(im);
        result.meshCount++;
        result.instanceCount = (result.instanceCount || 0) + activeCount;
        return;
      }
      const instance = new THREE.Matrix4();
      const instanceColor = new THREE.Color();
      for (let i = 0; i < node.count; i++) {
        node.getMatrixAt(i, instance);
        let mat = material;
        if (node.instanceColor) {
          node.getColorAt(i, instanceColor);
          mat = Array.isArray(material) ? material.map((m) => tintMaterial(m, instanceColor)) : tintMaterial(material, instanceColor);
          result.bakedInstanceColors++;
        }
        addMesh(node, geometry, mat, instance.premultiply(node.matrixWorld));
      }
    } else {
      addMesh(node, geometry, material, node.matrixWorld);
      if (node.isSkinnedMesh) result.bakedSkinned++;
    }
  }
  function visit(node, root) {
    if (visited.has(node) || excluded(node, root)) return;
    visited.add(node);
    if (node.isMesh) {
      const original = unwrapMeshMaterial(node);
      const list = Array.isArray(original) ? original : [original];
      if (!list.length || !list.every(isPBR)) { result.skippedMaterial++; return; }
      if (node.isSkinnedMesh && (!node.skeleton || !node.geometry.attributes.skinIndex || !node.geometry.attributes.skinWeight)) {
        result.skippedSkinned++;
        return;
      }
      if (preserveInstancing) {
        if (sceneInstanceCount(node) > 0) pending.push(node);
        return;
      }
      const triangles = (node.geometry.index?.count ?? node.geometry.attributes.position.count) / 3;
      if (result.triangleCount + triangles * (node.isInstancedMesh ? node.count : 1) > maxTriangles) {
        throw new Error(`Scene exceeds the ${maxTriangles} triangles limit for Path Tracing.`);
      }
      copyMesh(node, original);
      return;
    }
    let light;
    if (node.isPointLight) light = new THREE.PointLight(node.color, node.intensity, node.distance, node.decay);
    else if (node.isSpotLight) light = new THREE.SpotLight(node.color, node.intensity, node.distance, node.angle, node.penumbra, node.decay);
    else if (node.isDirectionalLight) light = new THREE.DirectionalLight(node.color, node.intensity);
    else if (node.isRectAreaLight) light = new THREE.RectAreaLight(node.color, node.intensity, node.width, node.height);
    if (light) {
      node.matrixWorld.decompose(light.position, light.quaternion, light.scale);
      if (node.target) {
        light.target.position.copy(node.target.getWorldPosition(new THREE.Vector3()));
        out.add(light.target);
      }
      out.add(light);
      result.lightCount++;
    }
  }
  try {
    const rawSource = scene.userData?.rawEnvironmentSource;
    let targetEnv = null;

    if (rawSource && rawSource.isDataTexture && rawSource.format === THREE.RGBAFormat &&
        ((rawSource.type === THREE.HalfFloatType && rawSource.image?.data instanceof Uint16Array) ||
         (rawSource.type === THREE.FloatType && rawSource.image?.data instanceof Float32Array))) {
      targetEnv = rawSource;
    } else if (rawSource && rawSource.isDataTexture && rawSource.image?.data) {
      targetEnv = rawSource;
    } else if (scene.environment) {
      const environment = scene.environment;
      const envData = environment.image?.data;
      const rawHDR = environment.isDataTexture && environment.format === THREE.RGBAFormat &&
        ((environment.type === THREE.HalfFloatType && envData instanceof Uint16Array) ||
          (environment.type === THREE.FloatType && envData instanceof Float32Array));
      if (rawHDR) {
        targetEnv = environment;
      }
    }

    if (targetEnv) {
      out.environment = copyTexture(targetEnv);
      result.environmentSkipped = false;
      out.userData.showHdriBackground = Boolean(scene.background?.isTexture || scene.userData?.showHdriBackground);
    } else {
      result.environmentSkipped = !!scene.environment || !!rawSource;
    }

    const hasExplicitSceneIntensity = Number.isFinite(scene.environmentIntensity) && scene.environmentIntensity !== 1;
    out.environmentIntensity = hasExplicitSceneIntensity
      ? scene.environmentIntensity
      : (scene.userData?.environmentIntensity !== undefined
          ? scene.userData.environmentIntensity
          : (Number.isFinite(scene.environmentIntensity) ? scene.environmentIntensity : 1.0));

    const envRot = scene.environmentRotation;
    const hasExplicitRot = envRot instanceof THREE.Euler
      && (Math.abs(envRot.x) > 1e-7 || Math.abs(envRot.y) > 1e-7 || Math.abs(envRot.z) > 1e-7);
    if (hasExplicitRot) {
      out.environmentRotation = envRot.clone();
    } else if (typeof scene.userData?.environmentRotation === 'number') {
      out.environmentRotation = new THREE.Euler(0, scene.userData.environmentRotation * Math.PI / 180, 0);
    } else if (scene.userData?.environmentRotation instanceof THREE.Euler) {
      out.environmentRotation = scene.userData.environmentRotation.clone();
    } else if (envRot instanceof THREE.Euler) {
      out.environmentRotation = envRot.clone();
    } else {
      out.environmentRotation = new THREE.Euler(0, 0, 0);
    }

    result.environmentIntensity = out.environmentIntensity;
    result.environmentRotation = out.environmentRotation;
    const root = rootContainer || scene;
    refreshWorldMatrices(root, true);
    root.traverse((node) => visit(node, root));
    if (preserveInstancing) {
      budget = budgetSnapshot(pending, maxTriangles, maxInstances);
      result.triangleCount = budget.triangleCount;
      result.collapsedTriangles = budget.collapsedTriangles;
      for (const node of pending) {
        if (budget.routes.has(node)) copyMesh(node, unwrapMeshMaterial(node));
      }
      pending.length = 0;
      budget = null;
    }
    if (lightsGroup) {
      refreshWorldMatrices(lightsGroup, true);
      lightsGroup.traverse((node) => { if (node.isLight) visit(node, lightsGroup); });
    }
    if (fallbackLights && result.lightCount === 0) {
      const key = new THREE.DirectionalLight(0xffffff, 3);
      key.position.set(5, 8, 6);
      const fill = new THREE.DirectionalLight(0xbfd4ff, 1.2);
      fill.position.set(-6, 4, -4);
      out.add(key, fill);
      result.lightCount = 2;
    }
    out.updateMatrixWorld(true);
    return result;
  } catch (error) {
    result.dispose();
    throw error;
  }
}

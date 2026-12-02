/**
 * Canonical PBR Material Preset definitions (pure data, DOM-free).
 * Shared between RapidStudio (main thread fallback) and Copilot Worker mirror
 * so AI-generated `studio.createPBRMaterial(presetId, overrides)` produces real
 * physical/standard PBR materials inside the isolated Worker instead of a gray stub.
 */

export const PBR_PRESET_SPECS = Object.freeze({
  car_paint_red: {
    physical: true,
    color: 0xb91c1c,
    roughness: 0.18,
    metalness: 1.0,
    clearcoat: 1.0,
    clearcoatRoughness: 0.06,
  },
  velvet_royal: {
    physical: true,
    color: 0x221f54,
    roughness: 0.88,
    metalness: 0.0,
    sheen: 1.0,
    sheenRoughness: 0.4,
    sheenColor: 0x818cf8,
  },
  water_pool: {
    physical: true,
    color: 0x38bdf8,
    roughness: 0.06,
    metalness: 0.0,
    transmission: 0.92,
    ior: 1.333,
    thickness: 2.0,
    transparent: true,
  },
  skin_realistic: {
    physical: true,
    color: 0xe8beac,
    roughness: 0.52,
    metalness: 0.0,
    clearcoat: 0.22,
    clearcoatRoughness: 0.32,
    sheen: 0.85,
    sheenColor: 0xff8066,
    sheenRoughness: 0.45,
  },
  skin_tan: {
    physical: true,
    color: 0xb57a58,
    roughness: 0.48,
    metalness: 0.0,
    clearcoat: 0.25,
    clearcoatRoughness: 0.28,
    sheen: 0.8,
    sheenColor: 0xcc6045,
  },
  gold_24k: {
    physical: false,
    color: 0xffd700,
    roughness: 0.15,
    metalness: 1.0,
  },
  chrome_mirror: {
    physical: false,
    color: 0xf5f6fa,
    roughness: 0.03,
    metalness: 1.0,
  },
  brushed_titanium: {
    physical: false,
    color: 0x959ea8,
    roughness: 0.32,
    metalness: 1.0,
  },
  glass_crystal: {
    physical: true,
    color: 0xffffff,
    roughness: 0.04,
    metalness: 0.0,
    transmission: 0.98,
    ior: 1.52,
    thickness: 1.5,
    transparent: true,
    opacity: 1.0,
  },
  water_surface: {
    physical: true,
    color: 0x22a6b3,
    roughness: 0.08,
    metalness: 0.0,
    transmission: 0.88,
    ior: 1.333,
    transparent: true,
    opacity: 0.88,
  },
  carbon_fiber: {
    physical: false,
    color: 0x202428,
    roughness: 0.28,
    metalness: 0.0,
  },
  wood_polished: {
    physical: false,
    color: 0xb57845,
    roughness: 0.38,
    metalness: 0.0,
  },
  marble_white: {
    physical: true,
    color: 0xeeeeef,
    roughness: 0.2,
    metalness: 0.0,
    clearcoat: 0.45,
    clearcoatRoughness: 0.15,
  },
  fabric_velvet: {
    physical: true,
    color: 0x461f56,
    roughness: 0.85,
    metalness: 0.0,
    sheen: 1.0,
    sheenColor: 0xb540e6,
    sheenRoughness: 0.5,
  },
  leather_black: {
    physical: false,
    color: 0x1f1f24,
    roughness: 0.45,
    metalness: 0.0,
  },
  neon_cyan: {
    physical: false,
    color: 0x00cec9,
    emissive: 0x00cec9,
    emissiveIntensity: 3.5,
    roughness: 0.2,
    metalness: 0.0,
  },
  ceramic_clay: {
    physical: true,
    color: 0xeeeeee,
    roughness: 0.15,
    metalness: 0.0,
    clearcoat: 0.8,
    clearcoatRoughness: 0.1,
  },
  rubber_matte: {
    physical: false,
    color: 0x222428,
    roughness: 0.92,
    metalness: 0.0,
  },
  cotton_shirt_sale: {
    physical: true,
    color: 0xe11f48,
    roughness: 0.78,
    metalness: 0.0,
    sheen: 0.9,
    sheenColor: 0xffb4c4,
    sheenRoughness: 0.55,
  },
  denim_jeans: {
    physical: true,
    color: 0x254e7a,
    roughness: 0.84,
    metalness: 0.0,
    sheen: 0.55,
    sheenColor: 0x93c5fd,
    sheenRoughness: 0.7,
  },
  phone_oled_screen: {
    physical: true,
    color: 0x111827,
    emissive: 0x38bdf8,
    emissiveIntensity: 1.4,
    roughness: 0.05,
    metalness: 0.0,
    clearcoat: 1.0,
    clearcoatRoughness: 0.03,
  },
  aluminum_anodized: {
    physical: false,
    color: 0x64748b,
    roughness: 0.26,
    metalness: 1.0,
  },
  wall_pastel_cream: {
    physical: false,
    color: 0xebe4d8,
    roughness: 0.92,
    metalness: 0.0,
  },
  desk_walnut: {
    physical: false,
    color: 0x6b4423,
    roughness: 0.42,
    metalness: 0.0,
  },
  bedding_linen: {
    physical: true,
    color: 0xd5e3ef,
    roughness: 0.88,
    metalness: 0.0,
    sheen: 0.75,
    sheenColor: 0xffffff,
    sheenRoughness: 0.65,
  },
  carpet_woven: {
    physical: false,
    color: 0x4b5563,
    roughness: 0.96,
    metalness: 0.0,
  },
});

export const PBR_PRESET_ALIASES = Object.freeze({
  gold: 'gold_24k',
  chrome: 'chrome_mirror',
  metal: 'chrome_mirror',
  titanium: 'brushed_titanium',
  aluminum: 'aluminum_anodized',
  glass: 'glass_crystal',
  water: 'water_surface',
  pool: 'water_pool',
  skin: 'skin_realistic',
  tan_skin: 'skin_tan',
  wood: 'wood_polished',
  walnut: 'desk_walnut',
  marble: 'marble_white',
  velvet: 'fabric_velvet',
  leather: 'leather_black',
  neon: 'neon_cyan',
  ceramic: 'ceramic_clay',
  rubber: 'rubber_matte',
  carbon: 'carbon_fiber',
  cotton: 'cotton_shirt_sale',
  denim: 'denim_jeans',
  car_paint: 'car_paint_red',
  linen: 'bedding_linen',
  carpet: 'carpet_woven',
});

export function resolvePBRPresetId(presetId) {
  if (typeof presetId !== 'string') return '';
  const key = presetId.trim().toLowerCase();
  if (!key) return '';
  if (Object.prototype.hasOwnProperty.call(PBR_PRESET_SPECS, key)) return key;
  return PBR_PRESET_ALIASES[key] || '';
}

const PHYSICAL_OVERRIDE_KEYS = [
  'transmission', 'ior', 'thickness', 'attenuationDistance', 'attenuationColor',
  'clearcoat', 'clearcoatRoughness', 'sheen', 'sheenRoughness', 'sheenColor',
  'iridescence', 'iridescenceIOR', 'anisotropy', 'anisotropyRotation',
  'specularIntensity', 'specularColor',
];

export function hasPhysicalOverrideKeys(overrides = {}) {
  if (!overrides || typeof overrides !== 'object') return false;
  return PHYSICAL_OVERRIDE_KEYS.some((k) => overrides[k] !== undefined);
}

export function applyPBRPresetOverrides(THREE, material, overrides = {}, { upgradeToPhysical = null } = {}) {
  const o = overrides && typeof overrides === 'object' ? overrides : {};
  let mat = material;
  if (!mat) return mat;

  if (hasPhysicalOverrideKeys(o) && !mat.isMeshPhysicalMaterial) {
    if (typeof upgradeToPhysical === 'function') {
      mat = upgradeToPhysical(mat);
    } else if (THREE?.MeshPhysicalMaterial) {
      const physical = new THREE.MeshPhysicalMaterial();
      if (mat.isMeshStandardMaterial && THREE.MeshStandardMaterial?.prototype?.copy) {
        THREE.MeshStandardMaterial.prototype.copy.call(physical, mat);
      } else {
        if (mat.isMaterial && THREE.Material?.prototype?.copy) {
          try {
            THREE.Material.prototype.copy.call(physical, mat);
          } catch (_) {}
        }
        if (mat.color && physical.color) physical.color.copy(mat.color);
        if (mat.emissive && physical.emissive) physical.emissive.copy(mat.emissive);
        if (mat.normalScale && physical.normalScale) physical.normalScale.copy(mat.normalScale);
        for (const k of [
          'map', 'normalMap', 'normalMapType', 'bumpMap', 'bumpScale',
          'displacementMap', 'displacementScale', 'displacementBias',
          'lightMap', 'lightMapIntensity', 'aoMap', 'aoMapIntensity',
          'emissiveMap', 'envMap', 'envMapIntensity', 'alphaMap',
          'wireframe', 'flatShading', 'roughness', 'metalness',
        ]) {
          if (mat[k] !== undefined) physical[k] = mat[k];
        }
      }
      physical.userData = mat.userData ? { ...mat.userData } : {};
      mat = physical;
    }
  }

  if (o.name !== undefined) mat.name = o.name;
  if (o.color !== undefined && mat.color) mat.color.set(o.color);
  if (o.roughness !== undefined) mat.roughness = o.roughness;
  if (o.metalness !== undefined) mat.metalness = o.metalness;
  if (o.emissive !== undefined && mat.emissive) mat.emissive.set(o.emissive);
  if (o.emissiveIntensity !== undefined) mat.emissiveIntensity = o.emissiveIntensity;
  if (o.opacity !== undefined) mat.opacity = o.opacity;
  if (o.transparent !== undefined) mat.transparent = Boolean(o.transparent);
  else if (o.opacity !== undefined && o.opacity < 1) mat.transparent = true;
  if (o.side !== undefined) mat.side = o.side;
  if (o.flatShading !== undefined) mat.flatShading = Boolean(o.flatShading);

  if (mat.isMeshPhysicalMaterial) {
    for (const scalarKey of [
      'clearcoat', 'clearcoatRoughness', 'sheen', 'sheenRoughness',
      'transmission', 'ior', 'thickness', 'attenuationDistance',
      'iridescence', 'iridescenceIOR', 'anisotropy', 'anisotropyRotation',
      'specularIntensity',
    ]) {
      if (o[scalarKey] !== undefined) mat[scalarKey] = o[scalarKey];
    }
    if (o.sheenColor !== undefined) mat.sheenColor = new THREE.Color(o.sheenColor);
    if (o.attenuationColor !== undefined) mat.attenuationColor = new THREE.Color(o.attenuationColor);
    if (o.specularColor !== undefined) mat.specularColor = new THREE.Color(o.specularColor);
    if (o.transmission !== undefined && o.transmission > 0 && o.transparent === undefined) {
      mat.transparent = true;
    }
  }

  mat.needsUpdate = true;
  return mat;
}

const _presetTexCache = new WeakMap();

function _makeSobelNormalRgba(heights, size, intensity = 2.0) {
  const normRgba = new Uint8Array(size * size * 4);
  const hAt = (x, y) => heights[((y + size) % size) * size + ((x + size) % size)];
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const dX = (hAt(x + 1, y - 1) + 2 * hAt(x + 1, y) + hAt(x + 1, y + 1)) -
                 (hAt(x - 1, y - 1) + 2 * hAt(x - 1, y) + hAt(x - 1, y + 1));
      const dY = (hAt(x - 1, y + 1) + 2 * hAt(x, y + 1) + hAt(x + 1, y + 1)) -
                 (hAt(x - 1, y - 1) + 2 * hAt(x, y - 1) + hAt(x + 1, y - 1));
      let nx = -dX * intensity, ny = -dY * intensity, nz = 1.0;
      const len = Math.hypot(nx, ny, nz) || 1;
      nx /= len; ny /= len; nz /= len;
      const idx = (y * size + x) * 4;
      normRgba[idx] = Math.round((nx * 0.5 + 0.5) * 255);
      normRgba[idx + 1] = Math.round((ny * 0.5 + 0.5) * 255);
      normRgba[idx + 2] = Math.round((nz * 0.5 + 0.5) * 255);
      normRgba[idx + 3] = 255;
    }
  }
  return normRgba;
}

function _mkPresetDataTex(THREE, rgba, size, { srgb = false, repeat = 1 } = {}) {
  const tex = new THREE.DataTexture(rgba, size, size, THREE.RGBAFormat);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.magFilter = THREE.LinearFilter;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.generateMipmaps = true;
  tex.anisotropy = 8;
  tex.repeat.set(repeat, repeat);
  if (srgb && THREE.SRGBColorSpace) tex.colorSpace = THREE.SRGBColorSpace;
  else if (!srgb && THREE.NoColorSpace !== undefined) tex.colorSpace = THREE.NoColorSpace;
  tex.needsUpdate = true;
  return tex;
}

function _clonePresetTex(tex) {
  if (!tex) return null;
  const c = tex.clone();
  c.image = tex.image;
  c.needsUpdate = true;
  return c;
}

/**
 * Pure DOM-free canonical 256x256 procedural DataTextures shared identically by
 * Main Thread (MaterialStudio / RapidStudio) and Copilot Worker so every textured
 * preset produces the exact same maps and resolution across execution realms.
 */
export function getCanonicalPresetTextures(THREE, presetId, size = 256) {
  if (!THREE?.DataTexture) return null;
  let realmCache = _presetTexCache.get(THREE);
  if (!realmCache) {
    realmCache = new Map();
    _presetTexCache.set(THREE, realmCache);
  }
  const cacheKey = `${presetId}_${size}`;
  let entry = realmCache.get(cacheKey);
  if (!entry) {
    if (presetId === 'carbon_fiber') {
      const rgba = new Uint8Array(size * size * 4);
      const heights = new Float32Array(size * size);
      const step = Math.max(8, size >> 4);
      const filaments = 6;
      for (let y = 0; y < size; y++) {
        const by = Math.floor(y / step), ly = y % step;
        for (let x = 0; x < size; x++) {
          const bx = Math.floor(x / step), lx = x % step;
          const isH = ((bx + by) % 4) < 2;
          const threadPos = (isH ? ly : lx) / step * filaments;
          const filamentBump = Math.cos(((threadPos % 1) - 0.5) * Math.PI);
          const bundleDome = Math.cos(((isH ? ly : lx) / step - 0.5) * Math.PI);
          const hNorm = Math.max(0, Math.min(1, bundleDome * 0.7 + filamentBump * 0.3));
          heights[y * size + x] = hNorm;
          const tone = isH ? 24 : 16;
          const shade = Math.floor(hNorm * 22);
          const idx = (y * size + x) * 4;
          rgba[idx] = tone + shade; rgba[idx + 1] = tone + 3 + shade; rgba[idx + 2] = tone + 6 + shade; rgba[idx + 3] = 255;
        }
      }
      entry = {
        map: _mkPresetDataTex(THREE, rgba, size, { srgb: true, repeat: 8 }),
        normalMap: _mkPresetDataTex(THREE, _makeSobelNormalRgba(heights, size, 2.5), size, { srgb: false, repeat: 8 }),
        normalScale: 1.5,
      };
    } else if (presetId === 'brushed_titanium') {
      const heights = new Float32Array(size * size);
      let s = 777;
      const rand = () => { s = (s * 9301 + 49297) % 233280; return s / 233280; };
      const streaks = new Float32Array(size);
      const micro = new Float32Array(size);
      for (let i = 0; i < size; i++) {
        streaks[i] = (rand() - 0.5) * 0.24;
        micro[i] = (rand() - 0.5) * 0.14;
      }
      for (let y = 0; y < size; y++) {
        for (let x = 0; x < size; x++) {
          const jitter = (rand() - 0.5) * 0.05;
          heights[y * size + x] = Math.max(0, Math.min(1, 0.5 + streaks[y] + micro[y] + jitter));
        }
      }
      entry = {
        map: null,
        normalMap: _mkPresetDataTex(THREE, _makeSobelNormalRgba(heights, size, 2.5), size, { srgb: false, repeat: 4 }),
        normalScale: 1.2,
      };
    } else if (presetId === 'water_surface' || presetId === 'leather_black') {
      const cells = presetId === 'leather_black' ? 16 : 12;
      const repeat = presetId === 'leather_black' ? 10 : 6;
      const normalScale = presetId === 'leather_black' ? 1.0 : 0.8;
      let s = presetId === 'leather_black' ? 1234 : 999;
      const rand = () => { s = (s * 9301 + 49297) % 233280; return s / 233280; };
      const pts = [];
      for (let gy = 0; gy < cells; gy++) {
        pts[gy] = [];
        for (let gx = 0; gx < cells; gx++) {
          pts[gy][gx] = { x: (gx + 0.15 + rand() * 0.7) / cells, y: (gy + 0.15 + rand() * 0.7) / cells };
        }
      }
      const heights = new Float32Array(size * size);
      for (let y = 0; y < size; y++) {
        const v = y / size, cy = Math.floor(v * cells);
        for (let x = 0; x < size; x++) {
          const u = x / size, cx = Math.floor(u * cells);
          let d1 = 999;
          for (let dy = -1; dy <= 1; dy++) {
            const ny = (cy + dy + cells) % cells;
            for (let dx = -1; dx <= 1; dx++) {
              const nx = (cx + dx + cells) % cells;
              const pt = pts[ny][nx];
              const px = pt.x + (cx + dx < 0 ? -1 : cx + dx >= cells ? 1 : 0);
              const py = pt.y + (cy + dy < 0 ? -1 : cy + dy >= cells ? 1 : 0);
              const dist = Math.hypot(u - px, v - py);
              if (dist < d1) d1 = dist;
            }
          }
          heights[y * size + x] = Math.sqrt(Math.max(0, 1.0 - d1 * cells * 1.6));
        }
      }
      entry = {
        map: null,
        normalMap: _mkPresetDataTex(THREE, _makeSobelNormalRgba(heights, size, 2.2), size, { srgb: false, repeat }),
        normalScale,
      };
    } else if (presetId === 'wood_polished' || presetId === 'desk_walnut') {
      const rgba = new Uint8Array(size * size * 4);
      for (let y = 0; y < size; y++) {
        const ny = y / size;
        for (let x = 0; x < size; x++) {
          const nx = x / size;
          const dist = Math.hypot(nx - 0.5, (ny - 0.5) * 2);
          const ring = Math.sin(dist * 45 + Math.sin(ny * 25) * 1.5);
          const val = Math.floor((ring + 1) * 0.5 * 45);
          const idx = (y * size + x) * 4;
          rgba[idx] = 145 + val; rgba[idx + 1] = 95 + val; rgba[idx + 2] = 55 + val; rgba[idx + 3] = 255;
        }
      }
      entry = { map: _mkPresetDataTex(THREE, rgba, size, { srgb: true, repeat: 1 }), normalMap: null, normalScale: 1.0 };
    } else if (presetId === 'marble_white') {
      const rgba = new Uint8Array(size * size * 4);
      for (let y = 0; y < size; y++) {
        const ny = y / size;
        for (let x = 0; x < size; x++) {
          const nx = x / size;
          const vein = Math.sin(nx * 15 + Math.sin(ny * 20) * 2.2);
          const intensity = Math.pow(Math.abs(vein), 4) * 110;
          const base = Math.max(0, Math.min(255, Math.round(215 - intensity)));
          const idx = (y * size + x) * 4;
          rgba[idx] = base; rgba[idx + 1] = Math.min(255, base + 5); rgba[idx + 2] = Math.min(255, base + 12); rgba[idx + 3] = 255;
        }
      }
      entry = { map: _mkPresetDataTex(THREE, rgba, size, { srgb: true, repeat: 1 }), normalMap: null, normalScale: 1.0 };
    } else if (presetId === 'denim_jeans') {
      const rgba = new Uint8Array(size * size * 4);
      // Periodic twill-noise weave between #1b3857 and #2f5d8c
      for (let y = 0; y < size; y++) {
        const v = (y / size) * 2 * Math.PI;
        for (let x = 0; x < size; x++) {
          const u = (x / size) * 2 * Math.PI;
          const twill = 0.5 + 0.5 * Math.sin(u * 18 + v * 18);
          const weft = 0.5 + 0.5 * Math.sin(u * 6 - v * 12) * Math.cos(v * 6);
          const n = Math.max(0, Math.min(1, twill * 0.65 + weft * 0.35));
          const idx = (y * size + x) * 4;
          rgba[idx] = Math.round(27 + (47 - 27) * n);
          rgba[idx + 1] = Math.round(56 + (93 - 56) * n);
          rgba[idx + 2] = Math.round(87 + (140 - 87) * n);
          rgba[idx + 3] = 255;
        }
      }
      entry = { map: _mkPresetDataTex(THREE, rgba, size, { srgb: true, repeat: 6 }), normalMap: null, normalScale: 1.0 };
    } else if (presetId === 'carpet_woven') {
      const heights = new Float32Array(size * size);
      for (let y = 0; y < size; y++) {
        const v = (y / size) * 2 * Math.PI;
        for (let x = 0; x < size; x++) {
          const u = (x / size) * 2 * Math.PI;
          const weave = 0.5 + 0.25 * Math.sin(u * 22) * Math.cos(v * 22) + 0.25 * Math.sin((u + v) * 14);
          heights[y * size + x] = Math.max(0, Math.min(1, weave));
        }
      }
      entry = {
        map: null,
        normalMap: _mkPresetDataTex(THREE, _makeSobelNormalRgba(heights, size, 2.0), size, { srgb: false, repeat: 8 }),
        normalScale: 0.8,
      };
    } else {
      return null;
    }
    realmCache.set(cacheKey, entry);
  }
  return {
    map: _clonePresetTex(entry.map),
    normalMap: _clonePresetTex(entry.normalMap),
    normalScale: entry.normalScale,
  };
}

export function buildPBRPresetMaterial(THREE, presetId, overrides = {}) {
  const resolvedId = resolvePBRPresetId(presetId);
  const spec = resolvedId ? PBR_PRESET_SPECS[resolvedId] : null;
  const o = overrides && typeof overrides === 'object' ? overrides : {};
  const usePhysical = Boolean(spec?.physical || hasPhysicalOverrideKeys(o));
  const presetMaps = resolvedId ? getCanonicalPresetTextures(THREE, resolvedId, 256) : null;
  const mappedColorOverrides = {
    carbon_fiber: 0xffffff,
    wood_polished: 0xffffff,
    denim_jeans: 0xffffff,
    desk_walnut: 0xc29268,
  };
  const params = {
    name: o.name || (resolvedId ? `Mat_${resolvedId}` : 'Material'),
    color: (presetMaps?.map && mappedColorOverrides[resolvedId] !== undefined)
      ? mappedColorOverrides[resolvedId]
      : (spec?.color ?? 0xcccccc),
    roughness: spec?.roughness ?? 0.5,
    metalness: spec?.metalness ?? 0.0,
  };
  if (spec?.emissive !== undefined) {
    params.emissive = spec.emissive;
    params.emissiveIntensity = spec?.emissiveIntensity ?? 1.0;
  }
  if (spec?.opacity !== undefined) params.opacity = spec.opacity;
  if (spec?.transparent !== undefined) params.transparent = Boolean(spec.transparent);
  if (usePhysical) {
    if (spec?.clearcoat !== undefined) params.clearcoat = spec.clearcoat;
    if (spec?.clearcoatRoughness !== undefined) params.clearcoatRoughness = spec.clearcoatRoughness;
    if (spec?.sheen !== undefined) params.sheen = spec.sheen;
    if (spec?.sheenRoughness !== undefined) params.sheenRoughness = spec.sheenRoughness;
    if (spec?.sheenColor !== undefined) params.sheenColor = new THREE.Color(spec.sheenColor);
    if (spec?.transmission !== undefined) params.transmission = spec.transmission;
    if (spec?.ior !== undefined) params.ior = spec.ior;
    if (spec?.thickness !== undefined) params.thickness = spec.thickness;
  }
  const baseMat = usePhysical ? new THREE.MeshPhysicalMaterial(params) : new THREE.MeshStandardMaterial(params);
  if (presetMaps) {
    if (presetMaps.map) baseMat.map = presetMaps.map;
    if (presetMaps.normalMap) {
      baseMat.normalMap = presetMaps.normalMap;
      baseMat.normalScale = new THREE.Vector2(presetMaps.normalScale, presetMaps.normalScale);
    }
  }
  if (resolvedId) {
    baseMat.userData = baseMat.userData || {};
    baseMat.userData.presetId = resolvedId;
  }
  return applyPBRPresetOverrides(THREE, baseMat, o);
}

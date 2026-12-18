const DEFAULT_COLOR_LINEAR = [0.5, 0.5, 0.5];
const SCALAR_KEYS = [
  'roughness', 'metalness', 'ior', 'opacity', 'emissiveIntensity', 'specularIntensity',
  'clearcoat', 'clearcoatRoughness', 'transmission', 'sheen', 'sheenRoughness',
];
const COLOR_KEYS = ['baseColor', 'emissive', 'sheenColor'];
const PHYSICAL_KEYS = ['clearcoat', 'clearcoatRoughness', 'transmission', 'sheen', 'sheenRoughness'];
const DATA_MAPS = ['normalMap', 'roughnessMap', 'metalnessMap', 'aoMap', 'clearcoatNormalMap', 'displacementMap', 'bumpMap', 'alphaMap'];
const COLOR_MAPS = ['map', 'emissiveMap'];
const UNSUPPORTED_FEATURES = ['subsurface', 'diffuseRoughness', 'thinWall', 'dispersion', 'nodeGraph'];

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const finite = value => typeof value === 'number' && Number.isFinite(value);
const clamp = (value, min, max) => Math.max(min, Math.min(max, value));

export function srgbToLinear(value) {
  const v = clamp(value, 0, 1);
  return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
}

export function linearToSrgb(value) {
  const v = Math.max(0, value);
  return v <= 0.0031308 ? v * 12.92 : 1.055 * v ** (1 / 2.4) - 0.055;
}

export function hexToLinearRgb(hex) {
  if (typeof hex !== 'string' || !/^#[0-9a-f]{6}$/i.test(hex)) {
    throw Object.assign(new Error('baseColor must be a #rrggbb string.'), { code: 'E_INVALID_ARG' });
  }
  const value = Number.parseInt(hex.slice(1), 16);
  return [
    srgbToLinear(((value >> 16) & 255) / 255),
    srgbToLinear(((value >> 8) & 255) / 255),
    srgbToLinear((value & 255) / 255),
  ];
}

export function linearRgbToHex(rgb) {
  if (!Array.isArray(rgb) || rgb.length < 3 || !rgb.slice(0, 3).every(finite)) {
    throw Object.assign(new Error('colorLinear must contain three finite numbers.'), { code: 'E_INVALID_ARG' });
  }
  const channels = rgb.slice(0, 3).map(v => Math.round(clamp(linearToSrgb(v), 0, 1) * 255));
  return `#${channels.map(v => v.toString(16).padStart(2, '0')).join('')}`;
}

function normalizeColorLinear(input, fallback) {
  const hex = input.baseColor ?? input.color;
  if (Array.isArray(input.colorLinear)) {
    if (input.colorLinear.length < 3 || !input.colorLinear.slice(0, 3).every(v => finite(v) && v >= 0)) {
      throw Object.assign(new Error('colorLinear must contain three non-negative finite numbers.'), { code: 'E_INVALID_ARG' });
    }
    const linear = input.colorLinear.slice(0, 3);
    if (hex === undefined || hexToLinearRgb(hex).length !== 3) return linear;
    if (String(hex).toLowerCase() === linearRgbToHex(linear).toLowerCase()) return linear;
    return hexToLinearRgb(hex);
  }
  return hex === undefined ? fallback.slice() : hexToLinearRgb(hex);
}

function normalizedScalar(input, key, fallback, min, max, warnings) {
  const value = input[key] ?? fallback;
  if (!finite(value)) {
    throw Object.assign(new Error(`${key} must be a finite number.`), { code: 'E_INVALID_ARG' });
  }
  if (value < min || value > max) {
    warnings.push({ code: 'E_RANGE_CLAMPED', field: key, from: value, to: clamp(value, min, max) });
  }
  return clamp(value, min, max);
}

export function calibratePBR(input, options = {}) {
  if (!isObject(input)) throw Object.assign(new Error('PBR spec must be an object.'), { code: 'E_INVALID_ARG' });
  if (!isObject(options)) throw Object.assign(new Error('PBR options must be an object.'), { code: 'E_INVALID_ARG' });
  const policy = options.albedoPolicy || 'realtime';
  if (!['realtime', 'photoreal'].includes(policy)) {
    throw Object.assign(new Error('albedoPolicy must be realtime or photoreal.'), { code: 'E_INVALID_ARG' });
  }
  const warnings = [];
  const issues = [];
  const colorLinear = normalizeColorLinear(input, DEFAULT_COLOR_LINEAR);
  const metalness = normalizedScalar(input, 'metalness', input.metallic ?? 0, 0, 1, warnings);
  const allowLayered = options.allowLayeredMetalness === true;
  let calibratedMetalness = allowLayered ? metalness : (metalness === 0 ? 0 : 1);
  if (!allowLayered && metalness > 0 && metalness < 1) {
    calibratedMetalness = metalness >= 0.5 ? 1 : 0;
    warnings.push({ code: 'E_METALNESS_NORMALIZED', field: 'metalness', from: metalness, to: calibratedMetalness });
    issues.push({ code: 'E_METALNESS_NORMALIZED', severity: 'warning', field: 'metalness' });
  }
  const roughness = normalizedScalar(input, 'roughness', 0.5, 0, 1, warnings);
  const ior = normalizedScalar(input, 'ior', 1.5, 1, 2.5, warnings);
  const spec = {
    baseColor: linearRgbToHex(colorLinear),
    colorLinear,
    metalness: calibratedMetalness,
    roughness,
    ior,
  };
  for (const key of ['opacity', 'clearcoat', 'clearcoatRoughness', 'transmission', 'sheen', 'sheenRoughness']) {
    if (input[key] !== undefined) spec[key] = normalizedScalar(input, key, 0, 0, 1, warnings);
  }
  if (input.emissiveIntensity !== undefined) {
    spec.emissiveIntensity = normalizedScalar(input, 'emissiveIntensity', 0, 0, 1000, warnings);
  }
  if (input.specularIntensity !== undefined) {
    spec.specularIntensity = normalizedScalar(input, 'specularIntensity', 1, 0, 1, warnings);
  }
  for (const key of ['emissive', 'sheenColor']) {
    if (input[key] !== undefined) spec[key] = linearRgbToHex(hexToLinearRgb(input[key]));
  }
  if (input.transparent !== undefined) {
    if (typeof input.transparent !== 'boolean') {
      throw Object.assign(new Error('transparent must be a boolean.'), { code: 'E_INVALID_ARG' });
    }
    spec.transparent = input.transparent;
  } else if (input.opacity !== undefined) spec.transparent = input.opacity < 1;

  const hasEmissive =
    (spec.emissiveIntensity ?? 0) > 0 &&
    typeof spec.emissive === 'string' &&
    spec.emissive.toLowerCase() !== '#000000';
  if (spec.metalness === 0 && !(spec.transmission > 0) && !hasEmissive) {
    const min = 30;
    const max = 240;
    const srgb = colorLinear.map(v => linearToSrgb(v) * 255);
    const low = Math.min(...srgb), high = Math.max(...srgb);
    const EPS = 1e-3;
    if (low < min - EPS || high > max + EPS) {
      const issue = {
        code: low < min ? 'E_ALBEDO_TOO_DARK' : 'E_ALBEDO_TOO_BRIGHT',
        severity: policy === 'realtime' ? 'error' : 'warning',
        field: 'baseColor', min, max, measuredSrgb: srgb.map(v => Math.round(v * 100) / 100),
      };
      issues.push(issue);
    }
  }
  if (input.ior !== undefined && input.specularIntensity !== undefined && input.ior !== 1.5) {
    issues.push({ code: 'E_SPECULAR_OVERLAP', severity: 'warning', fields: ['ior', 'specularIntensity'] });
  }
  for (const key of UNSUPPORTED_FEATURES) {
    if (input[key] !== undefined) {
      issues.push({ code: 'E_UNSUPPORTED_FEATURE', severity: 'warning', field: key });
    }
  }
  const known = new Set([...SCALAR_KEYS, ...COLOR_KEYS, 'color', 'colorLinear', 'metallic', 'transparent', 'specularIntensity', ...UNSUPPORTED_FEATURES]);
  for (const key of Object.keys(input)) {
    if (!known.has(key)) issues.push({ code: 'E_UNKNOWN_FIELD', severity: 'warning', field: key });
  }
  return {
    ok: !issues.some(issue => issue.severity === 'error'),
    spec,
    warnings,
    issues,
    policy,
  };
}

export function validatePBRMaterial(material, geometry = null, options = {}) {
  const errors = [];
  const warnings = [];
  const add = (list, code, message, extra = {}) => list.push({ code, message, ...extra });
  if (options.maxTextureSize !== undefined && (!Number.isInteger(options.maxTextureSize) || options.maxTextureSize < 64 || options.maxTextureSize > 4096)) {
    throw Object.assign(new Error('maxTextureSize must be an integer in [64,4096].'), { code: 'E_INVALID_ARG' });
  }
  if (!material) {
    add(errors, 'E_MATERIAL_MISSING', 'Material is missing.');
    return { ok: false, errors, warnings, checks: 0 };
  }
  let checks = 0;
  if (!material.isMeshStandardMaterial) {
    add(errors, 'E_MATERIAL_TYPE', 'Use MeshStandardMaterial or MeshPhysicalMaterial.');
  }
  checks++;
  if (!finite(material.metalness) || material.metalness < 0 || material.metalness > 1) {
    add(errors, 'E_METALNESS_RANGE', 'metalness must be in [0,1].');
  } else if (material.metalness > 0 && material.metalness < 1 && options.allowLayeredMetalness !== true) {
    add(errors, 'E_METALNESS_BINARY', 'Pure materials must use metalness 0 or 1; layered masks may opt in.', { value: material.metalness });
  }
  checks++;
  if (!finite(material.roughness) || material.roughness < 0 || material.roughness > 1) {
    add(errors, 'E_ROUGHNESS_RANGE', 'roughness must be in [0,1].');
  }
  checks++;
  if (!finite(material.opacity) || material.opacity < 0 || material.opacity > 1) {
    add(errors, 'E_OPACITY_RANGE', 'opacity must be in [0,1].');
  }
  checks++;
  const hasEmissive =
    (material.emissiveIntensity ?? 0) > 0 &&
    material.emissive?.isColor &&
    (material.emissive.r > 0 || material.emissive.g > 0 || material.emissive.b > 0);
  if (!material.map && material.metalness === 0 && !(material.transmission > 0) && !hasEmissive && material.color?.isColor) {
    const policy = options.albedoPolicy || 'realtime';
    const srgb = [material.color.r, material.color.g, material.color.b].map(v => linearToSrgb(v) * 255);
    const EPS = 1e-3;
    if (Math.min(...srgb) < 30 - EPS || Math.max(...srgb) > 240 + EPS) {
      add(policy === 'realtime' ? errors : warnings, 'E_ALBEDO_RANGE', 'Dielectric albedo should stay within 30–240 sRGB.', { measuredSrgb: srgb.map(v => Math.round(v * 100) / 100) });
    }
  }
  checks++;
  if ((material.isMeshPhysicalMaterial || material.ior !== undefined) && (!finite(material.ior) || material.ior < 1 || material.ior > 2.5)) {
    add(errors, 'E_IOR_RANGE', 'ior must be in [1,2.5].');
  }
  checks++;
  for (const key of PHYSICAL_KEYS) {
    if (material[key] > 0 && !material.isMeshPhysicalMaterial) {
      add(errors, 'E_PHYSICAL_REQUIRED', `${key} requires MeshPhysicalMaterial.`, { field: key });
    }
    checks++;
  }
  const maxTextureSize = Number.isInteger(options.maxTextureSize) ? options.maxTextureSize : 2048;
  for (const slot of [...COLOR_MAPS, ...DATA_MAPS]) {
    const texture = material[slot];
    if (!texture) continue;
    checks++;
    if (COLOR_MAPS.includes(slot) && texture.colorSpace !== 'srgb') {
      add(errors, 'E_COLOR_SPACE', `${slot} must use sRGB color space.`, { slot, actual: texture.colorSpace });
    }
    if (DATA_MAPS.includes(slot) && (texture.colorSpace === 'srgb' || texture.colorSpace === 'srgb-linear')) {
      add(errors, 'E_COLOR_SPACE', `${slot} must be Non-Color data.`, { slot, actual: texture.colorSpace });
    }
    const width = texture.image?.width, height = texture.image?.height;
    if ((finite(width) && width > maxTextureSize) || (finite(height) && height > maxTextureSize)) {
      add(errors, 'E_TEXTURE_BUDGET', `${slot} exceeds ${maxTextureSize}px.`, { slot, width, height });
    }
    if (geometry && !geometry.getAttribute?.(texture.channel ? `uv${texture.channel}` : 'uv')) {
      add(errors, 'E_UV_MISSING', `${slot} references a missing UV channel.`, { slot, channel: texture.channel || 0 });
    }
  }
  if (material.normalMap && material.normalScale) {
    checks++;
    if (!finite(material.normalScale.x) || !finite(material.normalScale.y)) {
      add(errors, 'E_NORMAL_SCALE', 'normalScale must contain finite values.');
    }
  }
  if (geometry) {
    checks++;
    const hasVertexColors = Boolean(geometry.attributes?.color);
    if (Boolean(material.vertexColors) !== hasVertexColors) {
      add(errors, 'E_VERTEX_COLORS', 'material.vertexColors must match geometry color attributes.', { material: !!material.vertexColors, geometry: hasVertexColors });
    }
  }
  if (material.aoMap && geometry && !geometry.attributes?.uv1 && (material.aoMap.channel || 0) === 0) {
    add(warnings, 'E_AO_UV', 'aoMap usually needs uv1; verify texture.channel and exported UVs.');
  }
  for (const key of ['__textureLease', '__procTexEntry', 'textureLease']) {
    if (material.userData?.[key] !== undefined) {
      add(warnings, 'E_USERDATA_RUNTIME_REF', 'Runtime texture leases must not be serialized in material.userData.', { field: key });
    }
  }
  return { ok: errors.length === 0, errors, warnings, checks };
}

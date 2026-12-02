export const LOOKDEV_SCHEMA_VERSION = 1;

const clamp = (value, min, max, fallback) => {
  const n = Number(value);
  return Number.isFinite(n) ? Math.max(min, Math.min(max, n)) : fallback;
};
const bool = (value, fallback = false) => typeof value === 'boolean' ? value : fallback;
const text = (value, fallback = '') => typeof value === 'string' && value.trim() ? value.trim() : fallback;
const vec3 = (value, fallback) => Array.isArray(value) && value.length >= 3 && value.every(Number.isFinite)
  ? value.slice(0, 3).map(Number)
  : fallback.slice();
const oneOf = (value, values, fallback) => values.includes(value) ? value : fallback;

const baseQa = Object.freeze({
  targetTexelSize: 0.04,
  maxClippedWhite: 0.01,
  maxClippedBlack: 0.03,
});

export const LOOKDEV_PRESETS = Object.freeze({
  archviz_day: Object.freeze({
    id: 'archviz_day',
    shot: Object.freeze({ role: 'master' }),
    camera: Object.freeze({
      enabled: true, name: 'Camera_LookDev', position: Object.freeze([8, 5.5, 10]), target: Object.freeze([0, 2.2, 0]),
      sensorWidthMm: 36, sensorHeightMm: 24, sensorFit: 'vertical', focalLengthMm: 35,
      shiftX: 0, shiftY: 0, focusDistance: 12, apertureFstop: 8, dof: false, frameFillRatio: 0.8,
    }),
    environment: Object.freeze({
      hdriEnabled: false, hdriPreset: 'studio-softbox', hdriIntensity: 1, hdriRotation: 0,
      skyEnabled: true, turbidity: 6, rayleigh: 1.6, fogEnabled: true, fogDensity: 0.028, fogColor: '#98b8d4',
    }),
    lighting: Object.freeze({
      primary: 'sun',
      sun: Object.freeze({ elevation: 38, azimuth: 142, intensity: 2.2, shadowMapSize: 4096 }),
      lights: Object.freeze([]),
    }),
    render: Object.freeze({ quality: 'studio', exposure: 1, toneMapping: 'agx' }),
    qa: Object.freeze({ ...baseQa }),
  }),
  golden_hour: Object.freeze({
    id: 'golden_hour',
    shot: Object.freeze({ role: 'key' }),
    camera: Object.freeze({
      enabled: true, name: 'Camera_LookDev', position: Object.freeze([9, 4.8, 11]), target: Object.freeze([0, 2.4, 0]),
      sensorWidthMm: 36, sensorHeightMm: 24, sensorFit: 'vertical', focalLengthMm: 40,
      shiftX: 0, shiftY: 0.06, focusDistance: 12, apertureFstop: 5.6, dof: true, frameFillRatio: 0.8,
    }),
    environment: Object.freeze({
      hdriEnabled: true, hdriPreset: 'golden-sunset', hdriIntensity: 0.85, hdriRotation: 25,
      skyEnabled: true, turbidity: 5, rayleigh: 1.4, fogEnabled: true, fogDensity: 0.038, fogColor: '#b58b72',
    }),
    lighting: Object.freeze({
      primary: 'sun',
      sun: Object.freeze({ elevation: 12, azimuth: 235, intensity: 1.7, shadowMapSize: 4096 }),
      lights: Object.freeze([
        Object.freeze({ name: 'lgt_facade_bounce', role: 'bounce', type: 'point', position: Object.freeze([0, 3.2, 5]), color: '#ffd0a0', intensity: 18, distance: 14, decay: 2, castShadow: false }),
      ]),
    }),
    render: Object.freeze({ quality: 'studio', exposure: 1.08, toneMapping: 'agx' }),
    qa: Object.freeze({ ...baseQa, maxClippedWhite: 0.015 }),
  }),
  studio_product: Object.freeze({
    id: 'studio_product',
    shot: Object.freeze({ role: 'key' }),
    camera: Object.freeze({
      enabled: true, name: 'Camera_LookDev', position: Object.freeze([4.5, 3.2, 6.5]), target: Object.freeze([0, 1, 0]),
      sensorWidthMm: 36, sensorHeightMm: 24, sensorFit: 'vertical', focalLengthMm: 85,
      shiftX: 0, shiftY: 0, focusDistance: 6, apertureFstop: 5.6, dof: true, frameFillRatio: 0.78,
    }),
    environment: Object.freeze({
      hdriEnabled: true, hdriPreset: 'studio-softbox', hdriIntensity: 1.15, hdriRotation: 15,
      skyEnabled: false, turbidity: 2, rayleigh: 1, fogEnabled: false, fogDensity: 0.002, fogColor: '#282828',
    }),
    lighting: Object.freeze({
      primary: 'none',
      sun: Object.freeze({ elevation: 42, azimuth: 138, intensity: 0, shadowMapSize: 2048 }),
      lights: Object.freeze([
        Object.freeze({ name: 'lgt_softbox_key', role: 'key', type: 'area', position: Object.freeze([4, 5, 4]), target: Object.freeze([0, 1, 0]), color: '#fff2df', intensity: 6, width: 4, height: 3, castShadow: false }),
        Object.freeze({ name: 'lgt_softbox_fill', role: 'fill', type: 'area', position: Object.freeze([-4, 3, 2]), target: Object.freeze([0, 1, 0]), color: '#dce8ff', intensity: 2.5, width: 3, height: 3, castShadow: false }),
        Object.freeze({ name: 'lgt_rim', role: 'rim', type: 'directional', position: Object.freeze([-3, 4, -4]), target: Object.freeze([0, 1, 0]), color: '#d8e6ff', intensity: 1.2, castShadow: false }),
      ]),
    }),
    render: Object.freeze({ quality: 'cinematic', exposure: 1, toneMapping: 'agx' }),
    qa: Object.freeze({ ...baseQa, targetTexelSize: 0.005 }),
  }),
  interior_warm: Object.freeze({
    id: 'interior_warm',
    shot: Object.freeze({ role: 'key' }),
    camera: Object.freeze({
      enabled: true, name: 'Camera_LookDev', position: Object.freeze([0, 1.7, 2.2]), target: Object.freeze([0, 1.5, -2]),
      sensorWidthMm: 36, sensorHeightMm: 24, sensorFit: 'vertical', focalLengthMm: 28,
      shiftX: 0, shiftY: 0, focusDistance: 4, apertureFstop: 4, dof: false, frameFillRatio: 0.82,
    }),
    environment: Object.freeze({
      hdriEnabled: true, hdriPreset: 'studio-softbox', hdriIntensity: 0.55, hdriRotation: 0,
      skyEnabled: false, turbidity: 2, rayleigh: 1, fogEnabled: false, fogDensity: 0.002, fogColor: '#282828',
    }),
    lighting: Object.freeze({
      primary: 'none',
      sun: Object.freeze({ elevation: 42, azimuth: 138, intensity: 0, shadowMapSize: 2048 }),
      lights: Object.freeze([
        Object.freeze({ name: 'lgt_interior_bounce', role: 'bounce', type: 'point', position: Object.freeze([0, 2.4, 0]), color: '#ffd6a5', intensity: 45, distance: 8, decay: 2, castShadow: false }),
        Object.freeze({ name: 'lgt_window_fill', role: 'fill', type: 'area', position: Object.freeze([0, 2.6, 3.5]), target: Object.freeze([0, 1.5, -1]), color: '#cfe0ff', intensity: 3, width: 2.5, height: 1.8, castShadow: false }),
      ]),
    }),
    render: Object.freeze({ quality: 'studio', exposure: 1.12, toneMapping: 'agx' }),
    qa: Object.freeze({ ...baseQa, maxClippedBlack: 0.04 }),
  }),
});

function normalizeLight(input, index) {
  const type = oneOf(input?.type, ['point', 'spot', 'directional', 'area', 'rectarea', 'ambient'], 'point');
  const temperatureK = input?.temperatureK === null || input?.temperatureK === undefined || input?.temperatureK === ''
    ? null : clamp(input?.temperatureK, 1000, 40000, null);
  return {
    name: text(input?.name, `lgt_${type}_${index + 1}`),
    role: oneOf(input?.role, ['key', 'fill', 'rim', 'bounce', 'practical'], 'fill'),
    type: type === 'rectarea' ? 'area' : type,
    position: vec3(input?.position, [0, 3, 0]),
    target: vec3(input?.target, [0, 0, 0]),
    color: text(input?.color, '#ffffff'),
    intensity: clamp(input?.intensity, 0, 1000, 1),
    exposureEV: clamp(input?.exposureEV ?? input?.exposure, -10, 10, 0),
    temperatureK,
    temperatureApproximate: temperatureK !== null,
    distance: clamp(input?.distance, 0, 1000, 0),
    decay: clamp(input?.decay, 0, 4, 2),
    width: clamp(input?.width, 0.05, 100, 2.5),
    height: clamp(input?.height, 0.05, 100, 2.5),
    spotAngleDeg: clamp(input?.spotAngleDeg, 1, 89, 30),
    spotBlend: clamp(input?.spotBlend ?? input?.penumbra, 0, 1, 0.2),
    castShadow: bool(input?.castShadow, false),
  };
}

export function normalizeLookDevContract(input) {
  let source = input;
  if (typeof input === 'string') source = LOOKDEV_PRESETS[input];
  if (!source || typeof source !== 'object') return null;
  const camera = source.camera || {};
  const environment = source.environment || {};
  const lighting = source.lighting || {};
  const render = source.render || {};
  const qa = source.qa || {};
  return {
    schemaVersion: LOOKDEV_SCHEMA_VERSION,
    id: text(source.id, 'custom'),
    shot: { role: oneOf(source.shot?.role, ['master', 'key', 'child'], 'master') },
    camera: {
      enabled: bool(camera.enabled, true),
      name: text(camera.name, 'Camera_LookDev'),
      position: vec3(camera.position, [6, 4, 8]),
      target: vec3(camera.target, [0, 1, 0]),
      frameTarget: text(camera.frameTarget, ''),
      sensorWidthMm: clamp(camera.sensorWidthMm, 1, 100, 36),
      sensorHeightMm: clamp(camera.sensorHeightMm, 1, 100, 24),
      sensorFit: oneOf(camera.sensorFit, ['vertical', 'horizontal', 'auto'], 'vertical'),
      focalLengthMm: clamp(camera.focalLengthMm, 8, 300, 50),
      shiftX: clamp(camera.shiftX, -1, 1, 0),
      shiftY: clamp(camera.shiftY, -1, 1, 0),
      focusDistance: clamp(camera.focusDistance, 0.01, 10000, 5),
      apertureFstop: clamp(camera.apertureFstop, 0, 64, 0),
      dof: bool(camera.dof, false),
      frameFillRatio: clamp(camera.frameFillRatio, 0.3, 0.95, 0.8),
    },
    environment: {
      hdriEnabled: bool(environment.hdriEnabled, false),
      hdriPreset: text(environment.hdriPreset, 'studio-softbox'),
      hdriIntensity: clamp(environment.hdriIntensity, 0, 5, 1),
      hdriRotation: clamp(environment.hdriRotation, -360, 360, 0),
      skyEnabled: bool(environment.skyEnabled, false),
      turbidity: clamp(environment.turbidity, 1, 20, 6),
      rayleigh: clamp(environment.rayleigh, 0.1, 10, 1.5),
      fogEnabled: bool(environment.fogEnabled, false),
      fogDensity: clamp(environment.fogDensity, 0.002, 0.15, 0.028),
      fogColor: text(environment.fogColor, '#98b8d4'),
    },
    lighting: {
      primary: oneOf(lighting.primary, ['sun', 'none'], 'none'),
      sun: {
        elevation: clamp(lighting.sun?.elevation, 5, 88, 38),
        azimuth: clamp(lighting.sun?.azimuth, -360, 360, 142),
        intensity: clamp(lighting.sun?.intensity, 0, 20, 2),
        shadowMapSize: oneOf(Number(lighting.sun?.shadowMapSize), [512, 1024, 2048, 4096], 2048),
      },
      lights: Array.isArray(lighting.lights) ? lighting.lights.slice(0, 32).map(normalizeLight) : [],
    },
    render: {
      quality: oneOf(render.quality, ['fast', 'studio', 'cinematic'], 'studio'),
      exposure: clamp(render.exposure, 0.01, 10, 1),
      toneMapping: oneOf(render.toneMapping, ['agx', 'aces', 'reinhard', 'linear', 'none'], 'agx'),
    },
    qa: {
      targetTexelSize: clamp(qa.targetTexelSize, 0.0001, 1, baseQa.targetTexelSize),
      maxClippedWhite: clamp(qa.maxClippedWhite, 0, 1, baseQa.maxClippedWhite),
      maxClippedBlack: clamp(qa.maxClippedBlack, 0, 1, baseQa.maxClippedBlack),
    },
  };
}

export function validateLookDevContract(input) {
  const contract = normalizeLookDevContract(input);
  if (!contract) return { ok: false, errors: [{ code: 'E_INVALID_CONTRACT', path: '$', message: 'Contract is missing or invalid.' }] };
  const errors = [];
  if (contract.lighting.lights.length > 32) errors.push({ code: 'E_TOO_MANY_LIGHTS', path: 'lighting.lights' });
  if (contract.lighting.primary === 'sun' && contract.lighting.sun.intensity <= 0) {
    errors.push({ code: 'E_INVALID_SUN', path: 'lighting.sun.intensity' });
  }
  for (let i = 0; i < contract.lighting.lights.length; i++) {
    const light = contract.lighting.lights[i];
    if (light.type === 'area' && (light.width <= 0 || light.height <= 0)) {
      errors.push({ code: 'E_INVALID_AREA_SIZE', path: `lighting.lights[${i}]` });
    }
  }
  return { ok: errors.length === 0, errors, contract };
}

export function getLookDevPreset(id) {
  return normalizeLookDevContract(id);
}

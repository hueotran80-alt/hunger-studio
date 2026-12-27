import { NoBlending, NormalBlending } from 'three';
import { panelModel } from './panel-refraction.js';
import { syncGlassShadow } from './glass-shadow.js';
import { contactFields } from './contact-occlusion.js';

// The built-in three-point rig is a preview fallback. Once a project has
// lights they own its illumination, even when animated to zero or hidden.
// A deliberately configured sun and the procedural sky still use the rig.
export function usesStudioRig(engine) {
  const root = engine?.sceneManager?.rootContainer;
  if (!root || engine.environmentStudio?.skyEnabled || engine.lights?.sun) return true;
  return !hasProjectLight(root);
}

function hasProjectLight(object) {
  if (object.isLight && !object.userData?.isSystemObject) return true;
  return object.children?.some(hasProjectLight) ?? false;
}

const lastHook = new WeakMap();

// The node renderer copies these properties while building the material.
// Scope our additions to a draw. Joins, clones, file exports and switching
// renderers must never carry a node from an old mesh or environment.
export function withSceneLighting(engine, scene, renderer, draw) {
  const rig = engine?.lights?.group;
  const hide = rig?.visible && engine.scene === scene && !usesStudioRig(engine);
  const hooks = new Map();
  let unblended;
  if (renderer.shadowMap?.transmitted) {
    const objects = [], lights = [], materials = new Set(), excluded = new Set(), casters = new Set();
    scene.traverseVisible(o => {
      if (o.isPointLight && lights.length <= 8 && !(hide && belongsTo(o,rig))) lights.push(o);
      if (!o.isMesh || !o.material) return;
      const multi = Array.isArray(o.material);
      for (const m of multi ? o.material : [o.material]) {
        if (!m) continue;
        if (o.castShadow && m.isMeshPhysicalMaterial) casters.add(m);
        if (multi || materials.has(m)) excluded.add(m);
        materials.add(m);
      }
      if (!multi) objects.push(o);
    });
    if (!scene.overrideMaterial && engine?.rasterRenderer?.preset !== 'fast') {
      for (const o of objects) {
        if (excluded.has(o.material)) continue;
        const setup = panelModel(o);
        if (setup) hooks.set(o.material,setup);
      }
      const ao = engine?.rasterRenderer?.postProcessing?.settings?.ao;
      const env = engine?.environmentStudio;
      const raw = scene.userData?.rawEnvironmentSource;
      const linked = scene.environment === raw ||
        (env?._activeBaseEnvMap === scene.environment && env?._activeRawSource === raw);
      contactFields(objects,hooks,ao?.enabled !== false && ao?.scale !== 0,scene,
        linked && lights.length<=8 ? lights : null,excluded);
    }
    for (const m of materials) {
      const hook = hooks.get(m);
      if (casters.has(m)) syncGlassShadow(m,typeof hook==='function');
      if (hook === lastHook.get(m)) continue;
      if (hook) lastHook.set(m,hook);
      else lastHook.delete(m);
      m.needsUpdate = true;
    }
  }
  try {
    if (hide) rig.visible = false;
    for (const [m,hook] of hooks) {
      if (typeof hook === 'function') {
        m.setupLighting = hook;
        // Fully transmissive panels already carry the refracted RGBA.
        // Source-over would leave the undisplaced silhouette behind it.
        if (scene.background == null && renderer.getClearAlpha?.() === 0 &&
            m.transparent && m.blending === NormalBlending && m.transmission === 1 &&
            m.opacity === 1 && !m.alphaMap && !m.map && !m.vertexColors) {
          (unblended ??= []).push(m);
          m.blending = NoBlending;
        }
      } else if (hook.setupLightingModel) {
        m.aoNode = hook.aoNode;
        m.setupLightingModel = hook.setupLightingModel;
      } else m.aoNode = hook;
    }
    return draw();
  } finally {
    if (unblended) for (const m of unblended) m.blending = NormalBlending;
    if (hide) rig.visible = true;
    for (const [m,hook] of hooks) {
      if (m.setupLighting === hook) delete m.setupLighting;
      if (m.aoNode === hook) delete m.aoNode;
      if (hook.setupLightingModel) {
        if (m.setupLightingModel === hook.setupLightingModel) delete m.setupLightingModel;
        if (m.aoNode === hook.aoNode) delete m.aoNode;
      }
    }
  }
}

function belongsTo(object,group) {
  for(let p=object.parent;p;p=p.parent) if(p===group)return true;
  return false;
}

// Persist only the parameters accepted by setupSunLight, never arbitrary
// properties from a project file. Plain auto-fitting is not sun authoring.
export function sunSettings(options) {
  const sun = {};
  for (const key of ['elevation','azimuth','padding','intensity','ambientIntensity',
    'fillIntensity','rimIntensity','bias','normalBias','shadowMapSize']) {
    if (Number.isFinite(options[key])) sun[key] = options[key];
  }
  for (const key of ['color','fillColor']) {
    const value = options[key];
    if (typeof value === 'string' || Number.isFinite(value)) sun[key] = value;
    else if (value?.isColor && typeof value.getHex === 'function') sun[key] = value.getHex();
  }
  return sun;
}

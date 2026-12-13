/**
 * Compiles ShaderGraph IR to native Three.js TSL nodes for WebGPURenderer
 * (MeshStandardMaterial / MeshPhysicalMaterial *Node slots) with live
 * uniform-only updates (zero shader recompilation on parameter drag).
 * File: js/core/shader-compiler-three.js
 */

import * as THREE from 'three';
import {
  select, float, vec2, vec3, vec4, uniform,
  texture, uv, positionLocal, positionWorld, normalWorld, normalView,
  positionViewDirection, dot, normalize, mix, clamp, pow,
  sin, min, max, abs, normalMap,
} from 'three/tsl';
import {
  TSL_PERLIN_HASH_CONST, tslFbmNoise2D, tslFbmNoise3D,
  tslVoronoi2D, tslVoronoi3D, tslFresnel, tslBumpNormal,
} from './tsl-procedural-nodes.js';
import { ShaderGraph, getShaderGraphForMaterial, setShaderGraphForMaterial } from './shader-graph.js';

const ACTIVE_SHADERS = new WeakMap(); // material -> { graph, uniforms, topologyRevision }
const ORIG_HOOKS = new WeakMap();     // material -> { customProgramCacheKey, transparent, autoTransparent }
const CLONE_WRAPPED = new WeakSet();

function hexColor(hex) {
  return new THREE.Color(hex || '#ffffff');
}

const toVec3 = ({ node, type }) => (type === 'vec3' ? node : (type === 'vec2' ? vec3(node, 0.0) : vec3(node)));
const toFloat = ({ node, type }) => (type === 'float' ? node : node.x);
const toVec2 = ({ node, type }) => (type === 'vec2' ? node : (type === 'vec3' ? node.xy : vec2(node)));

/**
 * Generates uniform table + live TSL node graph outputs for a ShaderGraph.
 */
export function compileShaderGraphToTSL(graph, resolveTexFn = null) {
  const order = graph.topologicalOrder();
  const uniforms = {};
  const socketNode = new Map();
  let usesUv1 = false;
  let hasSmoothMin = false;

  const getIn = (nid, sockId, fallbackNode, fallbackType) => {
    const lnk = graph.getInputLink(nid, sockId);
    if (!lnk) return { node: fallbackNode, type: fallbackType };
    return socketNode.get(`${lnk.fromNode}:${lnk.fromSocket}`) || { node: fallbackNode, type: fallbackType };
  };

  let outStruct = {
    baseColor: vec3(0.8),
    metallic: float(0.0),
    roughness: float(0.5),
    emission: vec3(0.0),
    alpha: float(1.0),
    usesAlpha: false,
    normal: null,
  };

  for (const node of order) {
    const p = node.props || {};
    const uid = `sg_${node.id}`;
    switch (node.type) {
      case 'UVMap': {
        const uRep = uniform(new THREE.Vector4(p.repeatX ?? 1, p.repeatY ?? 1, p.offsetX ?? 0, p.offsetY ?? 0));
        uniforms[`u_${uid}_rep`] = uRep;
        const ch = Number(p.channel) === 1 ? 1 : 0;
        if (ch === 1) usesUv1 = true;
        socketNode.set(`${node.id}:uv`, { node: uv(ch).mul(uRep.xy).add(uRep.zw), type: 'vec2' });
        break;
      }
      case 'TextureCoord': {
        const uScl = uniform(new THREE.Vector3(p.scaleX ?? 1, p.scaleY ?? 1, p.scaleZ ?? 1));
        const uOff = uniform(new THREE.Vector3(p.offsetX ?? 0, p.offsetY ?? 0, p.offsetZ ?? 0));
        uniforms[`u_${uid}_scl`] = uScl;
        uniforms[`u_${uid}_off`] = uOff;
        socketNode.set(`${node.id}:object`, { node: positionLocal.mul(uScl).add(uOff), type: 'vec3' });
        socketNode.set(`${node.id}:world`, { node: positionWorld.mul(uScl).add(uOff), type: 'vec3' });
        socketNode.set(`${node.id}:uv`, { node: uv(0).mul(uScl.xy).add(uOff.xy), type: 'vec2' });
        socketNode.set(`${node.id}:normal`, { node: normalize(normalWorld), type: 'vec3' });
        break;
      }
      case 'ImageTexture': {
        const texObj = typeof resolveTexFn === 'function' ? resolveTexFn(node) : null;
        uniforms[`u_${uid}_tex`] = { value: texObj };
        const vecIn = toVec2(getIn(node.id, 'vector', uv(0), 'vec2'));
        const smp = texObj ? texture(texObj, vecIn) : vec4(1.0);
        socketNode.set(`${node.id}:color`, { node: smp.rgb, type: 'vec3' });
        socketNode.set(`${node.id}:alpha`, { node: smp.a, type: 'float' });
        break;
      }
      case 'NoiseTexture': {
        const uParams = uniform(new THREE.Vector4(p.scale ?? 6.0, p.detail ?? 4, p.roughness ?? 0.5, p.seed ?? 42));
        uniforms[`u_${uid}_params`] = uParams;
        const is3d = p.dimensions === '3D' || p.dimensions === 3;
        const fac = is3d
          ? tslFbmNoise3D(toVec3(getIn(node.id, 'vector', positionLocal, 'vec3')), uParams)
          : tslFbmNoise2D(toVec2(getIn(node.id, 'vector', uv(0), 'vec2')), uParams);
        socketNode.set(`${node.id}:fac`, { node: fac, type: 'float' });
        socketNode.set(`${node.id}:color`, { node: vec3(fac), type: 'vec3' });
        break;
      }
      case 'VoronoiTexture': {
        const uParams = uniform(new THREE.Vector2(p.scale ?? 6.0, p.randomness ?? 1.0));
        uniforms[`u_${uid}_params`] = uParams;
        const is3d = p.dimensions === '3D' || p.dimensions === 3;
        const res = is3d
          ? tslVoronoi3D(toVec3(getIn(node.id, 'vector', positionLocal, 'vec3')), uParams)
          : tslVoronoi2D(toVec2(getIn(node.id, 'vector', uv(0), 'vec2')), uParams);
        socketNode.set(`${node.id}:distance`, { node: res.x, type: 'float' });
        socketNode.set(`${node.id}:color`, { node: res.yzw, type: 'vec3' });
        break;
      }
      case 'ColorRamp': {
        const uFac = uniform(p.fac ?? 0.5);
        uniforms[`u_${uid}_fac`] = uFac;
        const t = clamp(toFloat(getIn(node.id, 'fac', uFac, 'float')), 0.0, 1.0);
        const stops = (Array.isArray(p.stops) && p.stops.length > 0
          ? p.stops
          : [{ pos: 0, color: '#000000', alpha: 1 }, { pos: 1, color: '#ffffff', alpha: 1 }])
          .slice().sort((a, b) => a.pos - b.pos);
        const stopNodes = stops.map((st, idx) => {
          const uPos = uniform(st.pos ?? 0);
          const col = hexColor(st.color);
          const uCol = uniform(new THREE.Vector4(col.r, col.g, col.b, st.alpha ?? 1.0));
          uniforms[`u_${uid}_p${idx}`] = uPos;
          uniforms[`u_${uid}_c${idx}`] = uCol;
          return { uPos, uCol };
        });
        let colOut = stopNodes[0].uCol;
        for (let i = 0; i < stopNodes.length - 1; i++) {
          const a = stopNodes[i], b = stopNodes[i + 1];
          const k = clamp(t.sub(a.uPos).div(max(1e-5, b.uPos.sub(a.uPos))), 0.0, 1.0);
          colOut = select(t.greaterThan(a.uPos), mix(a.uCol, b.uCol, k), colOut);
        }
        socketNode.set(`${node.id}:color`, { node: colOut.rgb, type: 'vec3' });
        socketNode.set(`${node.id}:alpha`, { node: colOut.a, type: 'float' });
        break;
      }
      case 'Mix': {
        const uFac = uniform(p.fac ?? 0.5);
        const uA = uniform(hexColor(p.a ?? '#1e293b'));
        const uB = uniform(hexColor(p.b ?? '#e2e8f0'));
        uniforms[`u_${uid}_fac`] = uFac;
        uniforms[`u_${uid}_a`] = uA;
        uniforms[`u_${uid}_b`] = uB;
        const f = toFloat(getIn(node.id, 'fac', uFac, 'float'));
        const a = toVec3(getIn(node.id, 'a', uA, 'vec3'));
        const b = toVec3(getIn(node.id, 'b', uB, 'vec3'));
        const t = p.clamp !== false ? clamp(f, 0.0, 1.0) : f;
        let out = mix(a, b, t);
        if (p.blendMode === 'MULTIPLY') out = mix(a, a.mul(b), t);
        else if (p.blendMode === 'ADD') out = a.add(b.mul(t));
        else if (p.blendMode === 'SCREEN') out = mix(a, vec3(1.0).sub(vec3(1.0).sub(a).mul(vec3(1.0).sub(b))), t);
        if (p.clamp !== false) out = clamp(out, 0.0, 1.0);
        socketNode.set(`${node.id}:result`, { node: out, type: 'vec3' });
        break;
      }
      case 'Math': {
        const uA = uniform(p.a ?? 0.5);
        const uB = uniform(p.b ?? 0.5);
        const uC = uniform(p.c ?? 0.0);
        uniforms[`u_${uid}_a`] = uA;
        uniforms[`u_${uid}_b`] = uB;
        uniforms[`u_${uid}_c`] = uC;
        const a = toFloat(getIn(node.id, 'a', uA, 'float'));
        const b = toFloat(getIn(node.id, 'b', uB, 'float'));
        const c = toFloat(getIn(node.id, 'c', uC, 'float'));
        const op = p.operation || 'MULTIPLY';
        let out = a.add(b);
        if (op === 'SUBTRACT') out = a.sub(b);
        else if (op === 'MULTIPLY') out = a.mul(b);
        else if (op === 'DIVIDE') out = select(abs(b).greaterThan(1e-6), a.div(b), float(0.0));
        else if (op === 'POWER') out = select(a.lessThanEqual(0.0).and(b.lessThanEqual(0.0)), select(b.lessThan(0.0), float(0.0), float(1.0)), pow(max(0.0, a), b));
        else if (op === 'SINE') out = sin(a);
        else if (op === 'MIN') out = min(a, b);
        else if (op === 'MAX') out = max(a, b);
        else if (op === 'LESS_THAN') out = select(a.lessThan(b), float(1.0), float(0.0));
        else if (op === 'SMOOTH_MIN') {
          hasSmoothMin = true;
          const k = max(1e-5, c);
          const h = max(0.0, k.sub(abs(a.sub(b)))).div(k);
          out = min(a, b).sub(h.mul(h).mul(k).mul(0.25));
        } else if (op === 'MULTIPLY_ADD') {
          out = a.mul(b).add(c);
        }
        if (p.clamp) out = clamp(out, 0.0, 1.0);
        socketNode.set(`${node.id}:value`, { node: out, type: 'float' });
        break;
      }
      case 'Fresnel': {
        const uIor = uniform(p.ior ?? 1.45);
        uniforms[`u_${uid}_ior`] = uIor;
        const ior = toFloat(getIn(node.id, 'ior', uIor, 'float'));
        const fac = tslFresnel(dot(normalView, positionViewDirection), ior);
        socketNode.set(`${node.id}:fac`, { node: fac, type: 'float' });
        break;
      }
      case 'LayerWeight': {
        const uBlend = uniform(p.blend ?? 0.5);
        uniforms[`u_${uid}_blend`] = uBlend;
        const bl = toFloat(getIn(node.id, 'blend', uBlend, 'float'));
        const nv = dot(normalView, positionViewDirection);
        const f = tslFresnel(nv, float(1.0).div(max(1e-3, float(1.0).sub(clamp(bl, 0.0, 0.999)))));
        const g = clamp(pow(clamp(float(1.0).sub(abs(nv)), 0.0, 1.0), max(0.05, float(1.0).sub(clamp(bl, 0.0, 0.99)).mul(4.0))), 0.0, 1.0);
        socketNode.set(`${node.id}:fresnel`, { node: f, type: 'float' });
        socketNode.set(`${node.id}:facing`, { node: g, type: 'float' });
        break;
      }
      case 'Bump': {
        const uStr = uniform(p.strength ?? 0.5);
        const uDist = uniform(p.distance ?? 0.1);
        const uH = uniform(p.height ?? 0.0);
        uniforms[`u_${uid}_str`] = uStr;
        uniforms[`u_${uid}_dist`] = uDist;
        uniforms[`u_${uid}_h`] = uH;
        const h = toFloat(getIn(node.id, 'height', uH, 'float'));
        const s = toFloat(getIn(node.id, 'strength', uStr, 'float'));
        socketNode.set(`${node.id}:normal`, { node: tslBumpNormal(h, s, uDist), type: 'vec3' });
        break;
      }
      case 'NormalMap': {
        const uStr = uniform(p.strength ?? 1.0);
        const uCol = uniform(hexColor(p.color ?? '#8080ff'));
        uniforms[`u_${uid}_str`] = uStr;
        uniforms[`u_${uid}_col`] = uCol;
        const c = toVec3(getIn(node.id, 'color', uCol, 'vec3'));
        const s = toFloat(getIn(node.id, 'strength', uStr, 'float'));
        socketNode.set(`${node.id}:normal`, { node: normalMap(c, vec2(s, s)), type: 'vec3' });
        break;
      }
      case 'PrincipledBSDF': {
        const uBase = uniform(hexColor(p.baseColor ?? '#cccccc'));
        const uMet = uniform(p.metallic ?? 0.0);
        const uRgh = uniform(p.roughness ?? 0.5);
        const uEmC = uniform(hexColor(p.emission ?? '#000000'));
        const uEmS = uniform(p.emissionStrength ?? 0.0);
        const uAlp = uniform(p.alpha ?? 1.0);
        Object.assign(uniforms, {
          [`u_${uid}_base`]: uBase, [`u_${uid}_met`]: uMet, [`u_${uid}_rgh`]: uRgh,
          [`u_${uid}_emc`]: uEmC, [`u_${uid}_ems`]: uEmS, [`u_${uid}_alp`]: uAlp,
        });
        outStruct = {
          baseColor: toVec3(getIn(node.id, 'baseColor', uBase, 'vec3')),
          metallic: clamp(toFloat(getIn(node.id, 'metallic', uMet, 'float')), 0.0, 1.0),
          roughness: clamp(toFloat(getIn(node.id, 'roughness', uRgh, 'float')), 0.04, 1.0),
          emission: toVec3(getIn(node.id, 'emission', uEmC, 'vec3')).mul(toFloat(getIn(node.id, 'emissionStrength', uEmS, 'float'))),
          alpha: clamp(toFloat(getIn(node.id, 'alpha', uAlp, 'float')), 0.0, 1.0),
          usesAlpha: Boolean(graph.getInputLink(node.id, 'alpha') || (p.alpha !== undefined && Number(p.alpha) < 0.999)),
          normal: graph.getInputLink(node.id, 'normal') ? toVec3(getIn(node.id, 'normal', normalView, 'vec3')) : null,
        };
        break;
      }
      default:
        break;
    }
  }

  return {
    uniforms,
    topologyRevision: graph.topologyRevision,
    hashConst: TSL_PERLIN_HASH_CONST,
    hasSmoothMin,
    nodeTypes: order.map((n) => n.type),
    outStruct,
    colorNode: outStruct.baseColor,
    roughnessNode: outStruct.roughness,
    metalnessNode: outStruct.metallic,
    emissiveNode: outStruct.emission,
    opacityNode: outStruct.usesAlpha ? outStruct.alpha : null,
    normalNode: outStruct.normal,
    usesUv1,
  };
}

/** Updates TSL uniform values live without shader recompilation when topology matches. */
export function updateShaderGraphUniforms(material, graph) {
  const entry = ACTIVE_SHADERS.get(material);
  if (!entry || entry.topologyRevision !== graph.topologyRevision) return false;
  const u = entry.uniforms;
  for (const node of graph.nodes.values()) {
    const p = node.props || {};
    const uid = `sg_${node.id}`;
    if (node.type === 'UVMap' && u[`u_${uid}_rep`]) {
      u[`u_${uid}_rep`].value.set(p.repeatX ?? 1, p.repeatY ?? 1, p.offsetX ?? 0, p.offsetY ?? 0);
    } else if (node.type === 'TextureCoord') {
      u[`u_${uid}_scl`]?.value.set(p.scaleX ?? 1, p.scaleY ?? 1, p.scaleZ ?? 1);
      u[`u_${uid}_off`]?.value.set(p.offsetX ?? 0, p.offsetY ?? 0, p.offsetZ ?? 0);
    } else if (node.type === 'NoiseTexture' && u[`u_${uid}_params`]) {
      u[`u_${uid}_params`].value.set(p.scale ?? 6, p.detail ?? 4, p.roughness ?? 0.5, p.seed ?? 42);
    } else if (node.type === 'VoronoiTexture' && u[`u_${uid}_params`]) {
      u[`u_${uid}_params`].value.set(p.scale ?? 6, p.randomness ?? 1.0);
    } else if (node.type === 'ColorRamp') {
      if (u[`u_${uid}_fac`]) u[`u_${uid}_fac`].value = p.fac ?? 0.5;
      (p.stops || []).slice().sort((a, b) => a.pos - b.pos).forEach((st, idx) => {
        if (u[`u_${uid}_p${idx}`]) u[`u_${uid}_p${idx}`].value = st.pos ?? 0;
        if (u[`u_${uid}_c${idx}`]) {
          const c = hexColor(st.color);
          u[`u_${uid}_c${idx}`].value.set(c.r, c.g, c.b, st.alpha ?? 1.0);
        }
      });
    } else if (node.type === 'Mix') {
      if (u[`u_${uid}_fac`]) u[`u_${uid}_fac`].value = p.fac ?? 0.5;
      if (u[`u_${uid}_a`]) u[`u_${uid}_a`].value.copy(hexColor(p.a));
      if (u[`u_${uid}_b`]) u[`u_${uid}_b`].value.copy(hexColor(p.b));
    } else if (node.type === 'Math') {
      if (u[`u_${uid}_a`]) u[`u_${uid}_a`].value = p.a ?? 0.5;
      if (u[`u_${uid}_b`]) u[`u_${uid}_b`].value = p.b ?? 0.5;
      if (u[`u_${uid}_c`]) u[`u_${uid}_c`].value = p.c ?? 0.0;
    } else if (node.type === 'Fresnel' && u[`u_${uid}_ior`]) {
      u[`u_${uid}_ior`].value = p.ior ?? 1.45;
    } else if (node.type === 'LayerWeight' && u[`u_${uid}_blend`]) {
      u[`u_${uid}_blend`].value = p.blend ?? 0.5;
    } else if (node.type === 'Bump') {
      if (u[`u_${uid}_str`]) u[`u_${uid}_str`].value = p.strength ?? 0.5;
      if (u[`u_${uid}_dist`]) u[`u_${uid}_dist`].value = p.distance ?? 0.1;
      if (u[`u_${uid}_h`]) u[`u_${uid}_h`].value = p.height ?? 0.0;
    } else if (node.type === 'NormalMap') {
      if (u[`u_${uid}_str`]) u[`u_${uid}_str`].value = p.strength ?? 1.0;
      if (u[`u_${uid}_col`]) u[`u_${uid}_col`].value.copy(hexColor(p.color));
    } else if (node.type === 'PrincipledBSDF') {
      if (u[`u_${uid}_base`]) u[`u_${uid}_base`].value.copy(hexColor(p.baseColor));
      if (u[`u_${uid}_met`]) u[`u_${uid}_met`].value = p.metallic ?? 0.0;
      if (u[`u_${uid}_rgh`]) u[`u_${uid}_rgh`].value = p.roughness ?? 0.5;
      if (u[`u_${uid}_emc`]) u[`u_${uid}_emc`].value.copy(hexColor(p.emission));
      if (u[`u_${uid}_ems`]) u[`u_${uid}_ems`].value = p.emissionStrength ?? 0.0;
      if (u[`u_${uid}_alp`]) u[`u_${uid}_alp`].value = p.alpha ?? 1.0;
      const usesAlpha = Boolean(graph.getInputLink(node.id, 'alpha') || (p.alpha !== undefined && Number(p.alpha) < 0.999));
      const orig = ORIG_HOOKS.get(material);
      if (usesAlpha && !material.transparent) {
        material.transparent = true;
        material.needsUpdate = true;
      } else if (!usesAlpha && orig?.autoTransparent && !orig.transparent && material.transparent) {
        material.transparent = false;
        material.needsUpdate = true;
      }
    }
  }
  return true;
}

function _wrapCloneForShaderGraph(material) {
  if (!material || CLONE_WRAPPED.has(material) || typeof material.clone !== 'function') return;
  CLONE_WRAPPED.add(material);
  const prevClone = material.clone.bind(material);
  material.clone = function cloneWithShaderGraph() {
    const cloned = prevClone();
    rehydrateShaderGraphIfPresent(cloned, material);
    return cloned;
  };
}

/** Rehydrates compiled TSL shader nodes onto `material` if carrying a ShaderGraph. */
export function rehydrateShaderGraphIfPresent(material, sourceMaterial = null) {
  if (!material) return false;
  const g = getShaderGraphForMaterial(material) || (sourceMaterial ? getShaderGraphForMaterial(sourceMaterial) : null);
  if (!g) return false;
  applyShaderGraphToMaterial(material, ShaderGraph.fromJSON(g.toJSON()), { forceRecompile: true });
  return true;
}

/** Removes ShaderGraph TSL nodes and metadata from a material cleanly. */
export function clearShaderGraphFromMaterial(material) {
  if (!material) return false;
  setShaderGraphForMaterial(material, null);
  ACTIVE_SHADERS.delete(material);
  material.colorNode = null;
  material.roughnessNode = null;
  material.metalnessNode = null;
  material.emissiveNode = null;
  material.opacityNode = null;
  material.normalNode = null;
  const orig = ORIG_HOOKS.get(material);
  if (orig) {
    if (orig.customProgramCacheKey) material.customProgramCacheKey = orig.customProgramCacheKey;
    else delete material.customProgramCacheKey;
    if (orig.autoTransparent && !orig.transparent) material.transparent = false;
    ORIG_HOOKS.delete(material);
  } else {
    delete material.customProgramCacheKey;
  }
  material.needsUpdate = true;
  return true;
}

/** Compiles `graph` and binds live TSL nodes onto `material` for WebGPURenderer. */
export function applyShaderGraphToMaterial(material, graph, options = {}) {
  if (!material || !graph) return null;
  if (!ORIG_HOOKS.has(material)) {
    ORIG_HOOKS.set(material, {
      customProgramCacheKey: material.customProgramCacheKey,
      transparent: Boolean(material.transparent),
      autoTransparent: false,
    });
  }
  const orig = ORIG_HOOKS.get(material);
  setShaderGraphForMaterial(material, graph);
  _wrapCloneForShaderGraph(material);

  if (updateShaderGraphUniforms(material, graph) && !options.forceRecompile) {
    return ACTIVE_SHADERS.get(material);
  }
  if (options.forceRecompile) {
    material.userData = material.userData || {};
    material.userData.__sgRecompileGen = (material.userData.__sgRecompileGen || 0) + 1;
  }

  const compiled = compileShaderGraphToTSL(graph, options.resolveTexture || ((n) => {
    const slot = n.props?.slot;
    if (slot === 'normal') return material.normalMap;
    if (slot === 'roughness') return material.roughnessMap;
    if (slot === 'metalness') return material.metalnessMap;
    if (slot === 'emissive') return material.emissiveMap;
    if (slot === 'ao') return material.aoMap;
    if (slot === 'alpha') return material.alphaMap;
    return material.map || null;
  }));

  material.colorNode = compiled.colorNode;
  material.roughnessNode = compiled.roughnessNode;
  material.metalnessNode = compiled.metalnessNode;
  material.emissiveNode = compiled.emissiveNode;
  material.opacityNode = compiled.opacityNode;
  material.normalNode = compiled.normalNode;

  if (compiled.outStruct?.usesAlpha && !material.transparent) {
    material.transparent = true;
    if (orig) orig.autoTransparent = true;
  } else if (!compiled.outStruct?.usesAlpha && orig?.autoTransparent && !orig.transparent) {
    material.transparent = false;
    orig.autoTransparent = false;
  }

  const recompileGen = material.userData?.__sgRecompileGen || 0;
  const cacheKey = `sg_${graph.id}_${graph.topologyRevision}${recompileGen ? `_r${recompileGen}` : ''}`;
  const isCustomCacheKey =
    typeof orig?.customProgramCacheKey === 'function' &&
    orig.customProgramCacheKey !== THREE.Material.prototype.customProgramCacheKey &&
    orig.customProgramCacheKey.name !== 'shaderGraphCacheKey';
  const prevCacheKeyFn = isCustomCacheKey ? orig.customProgramCacheKey : null;
  material.customProgramCacheKey = function shaderGraphCacheKey() {
    const baseKey = prevCacheKeyFn ? String(prevCacheKeyFn.call(this) || '') : '';
    return baseKey ? `${cacheKey}::${baseKey}` : cacheKey;
  };

  ACTIVE_SHADERS.set(material, { graph, uniforms: compiled.uniforms, topologyRevision: graph.topologyRevision });
  material.needsUpdate = true;
  return compiled;
}

/** Rebinds serialized ShaderGraphs across all scene meshes after load/export. */
export function hydrateMaterialShaderGraphs(root) {
  if (!root) return 0;
  let count = 0;
  root.traverse((obj) => {
    if (!obj.isMesh || !obj.material) return;
    const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
    for (const m of mats) {
      const g = getShaderGraphForMaterial(m);
      if (g) {
        applyShaderGraphToMaterial(m, g, { forceRecompile: true });
        count++;
      }
    }
  });
  return count;
}

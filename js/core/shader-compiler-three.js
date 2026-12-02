/**
 * Compiles ShaderGraph IR to live Three.js GLSL (MeshStandardMaterial / MeshPhysicalMaterial onBeforeCompile)
 * with uniform-only slider updates (zero shader recompilation on parameter drag).
 * File: js/core/shader-compiler-three.js
 */

import * as THREE from 'three';
import { ShaderGraph, getShaderGraphForMaterial, setShaderGraphForMaterial } from './shader-graph.js';

const ACTIVE_SHADERS = new WeakMap(); // material -> { graph, uniforms, topologyRevision }
const ORIG_HOOKS = new WeakMap(); // material -> { onBeforeCompile, customProgramCacheKey }
const CLONE_WRAPPED = new WeakSet();

const GLSL_NOISE_HELPERS = `
varying vec2 vSgUv;
varying vec3 vSgPos;
varying vec3 vSgWorldPos;
varying vec3 vSgNormal;

float sgFade(float t) { return t * t * t * (t * (t * 6.0 - 15.0) + 10.0); }
uint sgHash2i(int ix, int iy, uint seed) {
  uint h = uint(ix) * 374761393u ^ uint(iy) * 668265263u ^ seed * 2246822519u;
  h = (h ^ (h >> 13u)) * 1274126177u;
  return h ^ (h >> 16u);
}
uint sgHash3i(int ix, int iy, int iz, uint seed) {
  uint h = uint(ix) * 374761393u ^ uint(iy) * 668265263u ^ uint(iz) * 1442695041u ^ seed * 2246822519u;
  h = (h ^ (h >> 13u)) * 1274126177u;
  return h ^ (h >> 16u);
}
float sgGrad3(uint h, float x, float y, float z) {
  uint g = h & 15u;
  float u = g < 8u ? x : y;
  float v = g < 4u ? y : (g == 12u || g == 14u ? x : z);
  return ((g & 1u) == 0u ? u : -u) + ((g & 2u) == 0u ? v : -v);
}
float sgGrad2(uint h, float dx, float dy) {
  uint g = h & 7u;
  if (g == 0u) return dx + dy;
  if (g == 1u) return -dx + dy;
  if (g == 2u) return dx - dy;
  if (g == 3u) return -dx - dy;
  if (g == 4u) return dx;
  if (g == 5u) return -dx;
  if (g == 6u) return dy;
  return -dy;
}
float sgPerlin2(vec2 p, uint seed) {
  vec2 fl = floor(p);
  int ix = int(fl.x);
  int iy = int(fl.y);
  vec2 d = p - fl;
  vec2 u = vec2(sgFade(d.x), sgFade(d.y));
  float g00 = sgGrad2(sgHash2i(ix, iy, seed), d.x, d.y);
  float g10 = sgGrad2(sgHash2i(ix + 1, iy, seed), d.x - 1.0, d.y);
  float g01 = sgGrad2(sgHash2i(ix, iy + 1, seed), d.x, d.y - 1.0);
  float g11 = sgGrad2(sgHash2i(ix + 1, iy + 1, seed), d.x - 1.0, d.y - 1.0);
  float nx0 = mix(g00, g10, u.x);
  float nx1 = mix(g01, g11, u.x);
  return mix(nx0, nx1, u.y) * 0.5 + 0.5;
}
float sgFbmNoise(vec2 uv, float scale, float detail, float roughness, float seed) {
  float freq = scale;
  float amp = 1.0;
  float sum = 0.0;
  float norm = 0.0;
  uint baseSeed = uint(max(0.0, floor(seed)));
  for (int i = 0; i < 8; i++) {
    if (float(i) >= detail) break;
    sum += sgPerlin2(uv * freq, baseSeed + uint(i) * 97u) * amp;
    norm += amp;
    freq *= 2.0;
    amp *= clamp(roughness, 0.0, 1.0);
  }
  return norm > 0.0 ? clamp(sum / norm, 0.0, 1.0) : 0.5;
}
vec4 sgVoronoi(vec2 uv, float scale, float rnd) {
  vec2 p = uv * scale;
  vec2 fl = floor(p);
  int ix = int(fl.x);
  int iy = int(fl.y);
  vec2 f = p - fl;
  float rAmt = clamp(rnd, 0.0, 1.0);
  float md = 8.0;
  vec3 mcol = vec3(0.5);
  for (int oy = -1; oy <= 1; oy++) {
    for (int ox = -1; ox <= 1; ox++) {
      int cx = ix + ox;
      int cy = iy + oy;
      uint h1 = sgHash2i(cx, cy, 101u);
      uint h2 = sgHash2i(cx, cy, 202u);
      vec2 o = vec2(float(h1) / 4294967295.0, float(h2) / 4294967295.0) * rAmt;
      vec2 r = vec2(float(ox), float(oy)) + o - f;
      float d = dot(r, r);
      if (d < md) {
        md = d;
        uint h3 = sgHash2i(cx, cy, 303u);
        mcol = vec3(float(h1 & 65535u) / 65535.0, float(h2 & 65535u) / 65535.0, float(h3 & 65535u) / 65535.0);
      }
    }
  }
  return vec4(clamp(sqrt(md), 0.0, 1.0), mcol);
}
float sgPerlin3(vec3 p, uint seed) {
  vec3 fl = floor(p);
  int ix = int(fl.x);
  int iy = int(fl.y);
  int iz = int(fl.z);
  vec3 d = p - fl;
  vec3 u = vec3(sgFade(d.x), sgFade(d.y), sgFade(d.z));
  float n000 = sgGrad3(sgHash3i(ix, iy, iz, seed), d.x, d.y, d.z);
  float n100 = sgGrad3(sgHash3i(ix + 1, iy, iz, seed), d.x - 1.0, d.y, d.z);
  float n010 = sgGrad3(sgHash3i(ix, iy + 1, iz, seed), d.x, d.y - 1.0, d.z);
  float n110 = sgGrad3(sgHash3i(ix + 1, iy + 1, iz, seed), d.x - 1.0, d.y - 1.0, d.z);
  float n001 = sgGrad3(sgHash3i(ix, iy, iz + 1, seed), d.x, d.y, d.z - 1.0);
  float n101 = sgGrad3(sgHash3i(ix + 1, iy, iz + 1, seed), d.x - 1.0, d.y, d.z - 1.0);
  float n011 = sgGrad3(sgHash3i(ix, iy + 1, iz + 1, seed), d.x, d.y - 1.0, d.z - 1.0);
  float n111 = sgGrad3(sgHash3i(ix + 1, iy + 1, iz + 1, seed), d.x - 1.0, d.y - 1.0, d.z - 1.0);
  float nx00 = mix(n000, n100, u.x);
  float nx10 = mix(n010, n110, u.x);
  float nx01 = mix(n001, n101, u.x);
  float nx11 = mix(n011, n111, u.x);
  return mix(mix(nx00, nx10, u.y), mix(nx01, nx11, u.y), u.z) * 0.5 + 0.5;
}
float sgFbmNoise3D(vec3 pos, float scale, float detail, float roughness, float seed) {
  float freq = scale;
  float amp = 1.0;
  float sum = 0.0;
  float norm = 0.0;
  uint baseSeed = uint(max(0.0, floor(seed)));
  for (int i = 0; i < 8; i++) {
    if (float(i) >= detail) break;
    sum += sgPerlin3(pos * freq, baseSeed + uint(i) * 97u) * amp;
    norm += amp;
    freq *= 2.0;
    amp *= clamp(roughness, 0.0, 1.0);
  }
  return norm > 0.0 ? clamp(sum / norm, 0.0, 1.0) : 0.5;
}
vec4 sgVoronoi3D(vec3 pos, float scale, float rnd) {
  vec3 p = pos * scale;
  vec3 fl = floor(p);
  int ix = int(fl.x);
  int iy = int(fl.y);
  int iz = int(fl.z);
  vec3 f = p - fl;
  float rAmt = clamp(rnd, 0.0, 1.0);
  float md = 16.0;
  vec3 mcol = vec3(0.5);
  for (int oz = -1; oz <= 1; oz++) {
    for (int oy = -1; oy <= 1; oy++) {
      for (int ox = -1; ox <= 1; ox++) {
        int cx = ix + ox;
        int cy = iy + oy;
        int cz = iz + oz;
        uint h1 = sgHash3i(cx, cy, cz, 101u);
        uint h2 = sgHash3i(cx, cy, cz, 202u);
        uint h3 = sgHash3i(cx, cy, cz, 303u);
        vec3 o = vec3(float(h1) / 4294967295.0, float(h2) / 4294967295.0, float(h3) / 4294967295.0) * rAmt;
        vec3 r = vec3(float(ox), float(oy), float(oz)) + o - f;
        float d = dot(r, r);
        if (d < md) {
          md = d;
          mcol = vec3(float(h1 & 65535u) / 65535.0, float(h2 & 65535u) / 65535.0, float(h3 & 65535u) / 65535.0);
        }
      }
    }
  }
  return vec4(clamp(sqrt(md), 0.0, 1.0), mcol);
}
float sgFresnel(float cosNV, float ior) {
  float k = clamp(cosNV, 0.0, 1.0);
  float r0 = pow((1.0 - max(1.0, ior)) / (1.0 + max(1.0, ior)), 2.0);
  return clamp(r0 + (1.0 - r0) * pow(1.0 - k, 5.0), 0.0, 1.0);
}
float sgLayerWeightFacing(float cosNV, float blend) {
  float k = clamp(cosNV, 0.0, 1.0);
  float b = clamp(blend, 0.001, 0.999);
  float p = b < 0.5 ? 2.0 * b : 0.5 / (1.0 - b);
  return clamp(1.0 - pow(k, p), 0.0, 1.0);
}
vec3 sgBumpNormal(vec3 N, vec3 surfPos, float height, float strength, float dist) {
  vec3 dPosX = dFdx(surfPos);
  vec3 dPosY = dFdy(surfPos);
  float dHx = dFdx(height);
  float dHy = dFdy(height);
  vec3 r1 = cross(dPosY, N);
  vec3 r2 = cross(N, dPosX);
  float det = dot(dPosX, r1);
  if (abs(det) < 1e-10) return N;
  vec3 surfGrad = sign(det) * (dHx * r1 + dHy * r2);
  float scale = clamp(strength, 0.0, 4.0) * dist * 16.0;
  return normalize(abs(det) * N - scale * surfGrad);
}
vec3 sgNormalMapPerturb(vec3 N, vec3 surfPos, vec2 uvCoord, vec3 mapRgb, float strength) {
  vec3 dPosX = dFdx(surfPos);
  vec3 dPosY = dFdy(surfPos);
  vec2 dUvX = dFdx(uvCoord);
  vec2 dUvY = dFdy(uvCoord);
  vec3 dp2perp = cross(dPosY, N);
  vec3 dp1perp = cross(N, dPosX);
  vec3 T = dp2perp * dUvX.x + dp1perp * dUvY.x;
  vec3 B = dp2perp * dUvX.y + dp1perp * dUvY.y;
  float invMax = inversesqrt(max(dot(T, T), dot(B, B)) + 1e-8);
  vec3 nTan = mapRgb * 2.0 - 1.0;
  nTan.xy *= max(0.0, strength);
  nTan = normalize(nTan);
  return normalize(T * (nTan.x * invMax) + B * (nTan.y * invMax) + N * nTan.z);
}
`;

function hexColor(hex) {
  const c = new THREE.Color(hex || '#ffffff');
  return c;
}

/**
 * Generates uniform table + GLSL declarations and evaluation code for a ShaderGraph.
 */
export function compileShaderGraphToGLSL(graph, resolveTexFn = null) {
  const order = graph.topologicalOrder();
  const uniforms = {};
  const decls = [];
  const evalLines = [];
  const socketExpr = new Map(); // `${nodeId}:${socket}` -> { expr, type }

  const getIn = (nid, sockId, fallbackExpr, fallbackType) => {
    const lnk = graph.getInputLink(nid, sockId);
    if (!lnk) return { expr: fallbackExpr, type: fallbackType };
    const resolved = socketExpr.get(`${lnk.fromNode}:${lnk.fromSocket}`);
    return resolved || { expr: fallbackExpr, type: fallbackType };
  };

  const toVec3 = ({ expr, type }) => (type === 'vec3' ? expr : (type === 'vec2' ? `vec3(${expr}, 0.0)` : `vec3(${expr})`));
  const toFloat = ({ expr, type }) => (type === 'float' ? expr : `${expr}.x`);
  const toVec2 = ({ expr, type }) => (type === 'vec2' ? expr : (type === 'vec3' ? `${expr}.xy` : `vec2(${expr})`));

  let outStruct = {
    baseColor: 'vec3(0.8)',
    metallic: '0.0',
    roughness: '0.5',
    emission: 'vec3(0.0)',
    alpha: '1.0',
    normal: null,
  };

  for (const node of order) {
    const p = node.props || {};
    const uid = `sg_${node.id}`;
    switch (node.type) {
      case 'UVMap': {
        const uRep = `u_${uid}_rep`;
        uniforms[uRep] = { value: new THREE.Vector4(p.repeatX ?? 1, p.repeatY ?? 1, p.offsetX ?? 0, p.offsetY ?? 0) };
        decls.push(`uniform vec4 ${uRep};`);
        const vName = `v_${uid}_uv`;
        const uvSrc = Number(p.channel) === 1 ? 'vSgUv1' : 'vSgUv';
        evalLines.push(`vec2 ${vName} = ${uvSrc} * ${uRep}.xy + ${uRep}.zw;`);
        socketExpr.set(`${node.id}:uv`, { expr: vName, type: 'vec2' });
        break;
      }
      case 'TextureCoord': {
        const uScale = `u_${uid}_scl`;
        const uOff = `u_${uid}_off`;
        uniforms[uScale] = { value: new THREE.Vector3(p.scaleX ?? 1, p.scaleY ?? 1, p.scaleZ ?? 1) };
        uniforms[uOff] = { value: new THREE.Vector3(p.offsetX ?? 0, p.offsetY ?? 0, p.offsetZ ?? 0) };
        decls.push(`uniform vec3 ${uScale}; uniform vec3 ${uOff};`);
        const vObj = `v_${uid}_obj`;
        const vWld = `v_${uid}_wld`;
        const vUv = `v_${uid}_uv`;
        const vNrm = `v_${uid}_nrm`;
        evalLines.push(`vec3 ${vObj} = vSgPos * ${uScale} + ${uOff};`);
        evalLines.push(`vec3 ${vWld} = vSgWorldPos * ${uScale} + ${uOff};`);
        evalLines.push(`vec2 ${vUv} = vSgUv * ${uScale}.xy + ${uOff}.xy;`);
        evalLines.push(`vec3 ${vNrm} = normalize(vSgNormal);`);
        socketExpr.set(`${node.id}:object`, { expr: vObj, type: 'vec3' });
        socketExpr.set(`${node.id}:world`, { expr: vWld, type: 'vec3' });
        socketExpr.set(`${node.id}:uv`, { expr: vUv, type: 'vec2' });
        socketExpr.set(`${node.id}:normal`, { expr: vNrm, type: 'vec3' });
        break;
      }
      case 'ImageTexture': {
        const uTex = `u_${uid}_tex`;
        const texObj = typeof resolveTexFn === 'function' ? resolveTexFn(node) : null;
        uniforms[uTex] = { value: texObj };
        decls.push(`uniform sampler2D ${uTex};`);
        const vecIn = toVec2(getIn(node.id, 'vector', 'vSgUv', 'vec2'));
        const smp = `v_${uid}_smp`;
        if (texObj) {
          evalLines.push(`vec4 ${smp} = texture2D(${uTex}, ${vecIn});`);
        } else {
          evalLines.push(`vec4 ${smp} = vec4(1.0);`);
        }
        socketExpr.set(`${node.id}:color`, { expr: `${smp}.rgb`, type: 'vec3' });
        socketExpr.set(`${node.id}:alpha`, { expr: `${smp}.a`, type: 'float' });
        break;
      }
      case 'NoiseTexture': {
        const uParams = `u_${uid}_params`;
        uniforms[uParams] = { value: new THREE.Vector4(p.scale ?? 6.0, p.detail ?? 4, p.roughness ?? 0.5, p.seed ?? 42) };
        decls.push(`uniform vec4 ${uParams};`);
        const fac = `v_${uid}_fac`;
        const is3d = p.dimensions === '3D' || p.dimensions === 3;
        if (is3d) {
          const vecIn = toVec3(getIn(node.id, 'vector', 'vSgPos', 'vec3'));
          evalLines.push(`float ${fac} = sgFbmNoise3D(${vecIn}, ${uParams}.x, ${uParams}.y, ${uParams}.z, ${uParams}.w);`);
        } else {
          const vecIn = toVec2(getIn(node.id, 'vector', 'vSgUv', 'vec2'));
          evalLines.push(`float ${fac} = sgFbmNoise(${vecIn}, ${uParams}.x, ${uParams}.y, ${uParams}.z, ${uParams}.w);`);
        }
        socketExpr.set(`${node.id}:fac`, { expr: fac, type: 'float' });
        socketExpr.set(`${node.id}:color`, { expr: `vec3(${fac})`, type: 'vec3' });
        break;
      }
      case 'VoronoiTexture': {
        const uParams = `u_${uid}_params`;
        uniforms[uParams] = { value: new THREE.Vector2(p.scale ?? 6.0, p.randomness ?? 1.0) };
        decls.push(`uniform vec2 ${uParams};`);
        const res = `v_${uid}_vor`;
        const is3d = p.dimensions === '3D' || p.dimensions === 3;
        if (is3d) {
          const vecIn = toVec3(getIn(node.id, 'vector', 'vSgPos', 'vec3'));
          evalLines.push(`vec4 ${res} = sgVoronoi3D(${vecIn}, ${uParams}.x, ${uParams}.y);`);
        } else {
          const vecIn = toVec2(getIn(node.id, 'vector', 'vSgUv', 'vec2'));
          evalLines.push(`vec4 ${res} = sgVoronoi(${vecIn}, ${uParams}.x, ${uParams}.y);`);
        }
        socketExpr.set(`${node.id}:distance`, { expr: `${res}.x`, type: 'float' });
        socketExpr.set(`${node.id}:color`, { expr: `${res}.yzw`, type: 'vec3' });
        break;
      }
      case 'ColorRamp': {
        const uDef = `u_${uid}_fac`;
        uniforms[uDef] = { value: p.fac ?? 0.5 };
        decls.push(`uniform float ${uDef};`);
        const facExpr = toFloat(getIn(node.id, 'fac', uDef, 'float'));
        const stops = (Array.isArray(p.stops) && p.stops.length > 0 ? p.stops : [
          { pos: 0, color: '#000000', alpha: 1 },
          { pos: 1, color: '#ffffff', alpha: 1 },
        ]).slice().sort((a, b) => a.pos - b.pos);

        const colVar = `v_${uid}_col`;
        const stopUniforms = [];
        stops.forEach((st, idx) => {
          const uPos = `u_${uid}_p${idx}`;
          const uCol = `u_${uid}_c${idx}`;
          const col = hexColor(st.color);
          uniforms[uPos] = { value: st.pos ?? 0 };
          uniforms[uCol] = { value: new THREE.Vector4(col.r, col.g, col.b, st.alpha ?? 1.0) };
          decls.push(`uniform float ${uPos}; uniform vec4 ${uCol};`);
          stopUniforms.push({ uPos, uCol });
        });
        evalLines.push(`float v_${uid}_t = clamp(${facExpr}, 0.0, 1.0);`);
        evalLines.push(`vec4 ${colVar} = ${stopUniforms[0].uCol};`);
        for (let i = 0; i < stopUniforms.length - 1; i++) {
          const a = stopUniforms[i], b = stopUniforms[i + 1];
          evalLines.push(`if (v_${uid}_t > ${a.uPos}) { float k = clamp((v_${uid}_t - ${a.uPos}) / max(1e-5, ${b.uPos} - ${a.uPos}), 0.0, 1.0); ${colVar} = mix(${a.uCol}, ${b.uCol}, k); }`);
        }
        socketExpr.set(`${node.id}:color`, { expr: `${colVar}.rgb`, type: 'vec3' });
        socketExpr.set(`${node.id}:alpha`, { expr: `${colVar}.a`, type: 'float' });
        break;
      }
      case 'Mix': {
        const uFac = `u_${uid}_fac`, uA = `u_${uid}_a`, uB = `u_${uid}_b`;
        uniforms[uFac] = { value: p.fac ?? 0.5 };
        uniforms[uA] = { value: hexColor(p.a ?? '#1e293b') };
        uniforms[uB] = { value: hexColor(p.b ?? '#e2e8f0') };
        decls.push(`uniform float ${uFac}; uniform vec3 ${uA}; uniform vec3 ${uB};`);
        const f = toFloat(getIn(node.id, 'fac', uFac, 'float'));
        const a = toVec3(getIn(node.id, 'a', uA, 'vec3'));
        const b = toVec3(getIn(node.id, 'b', uB, 'vec3'));
        const outV = `v_${uid}_mix`;
        const clampedT = p.clamp !== false ? `clamp(${f}, 0.0, 1.0)` : f;
        let expr = `mix(${a}, ${b}, ${clampedT})`;
        if (p.blendMode === 'MULTIPLY') expr = `mix(${a}, ${a} * ${b}, ${clampedT})`;
        else if (p.blendMode === 'ADD') expr = `(${a} + ${b} * ${clampedT})`;
        else if (p.blendMode === 'SCREEN') expr = `mix(${a}, vec3(1.0) - (vec3(1.0) - ${a}) * (vec3(1.0) - ${b}), ${clampedT})`;
        if (p.clamp !== false) expr = `clamp(${expr}, 0.0, 1.0)`;
        evalLines.push(`vec3 ${outV} = ${expr};`);
        socketExpr.set(`${node.id}:result`, { expr: outV, type: 'vec3' });
        break;
      }
      case 'Math': {
        const uA = `u_${uid}_a`, uB = `u_${uid}_b`, uC = `u_${uid}_c`;
        uniforms[uA] = { value: p.a ?? 0.5 };
        uniforms[uB] = { value: p.b ?? 0.5 };
        uniforms[uC] = { value: p.c ?? 0.0 };
        decls.push(`uniform float ${uA}; uniform float ${uB}; uniform float ${uC};`);
        const a = toFloat(getIn(node.id, 'a', uA, 'float'));
        const b = toFloat(getIn(node.id, 'b', uB, 'float'));
        const c = toFloat(getIn(node.id, 'c', uC, 'float'));
        const outV = `v_${uid}_val`;
        const op = p.operation || 'MULTIPLY';
        let expr = `(${a} + ${b})`;
        if (op === 'SUBTRACT') expr = `(${a} - ${b})`;
        else if (op === 'MULTIPLY') expr = `(${a} * ${b})`;
        else if (op === 'DIVIDE') expr = `(abs(${b}) > 1e-6 ? ${a} / ${b} : 0.0)`;
        else if (op === 'POWER') expr = `pow(max(0.0, ${a}), ${b})`;
        else if (op === 'SINE') expr = `sin(${a})`;
        else if (op === 'MIN') expr = `min(${a}, ${b})`;
        else if (op === 'MAX') expr = `max(${a}, ${b})`;
        else if (op === 'LESS_THAN') expr = `(${a} < ${b} ? 1.0 : 0.0)`;
        else if (op === 'SMOOTH_MIN') {
          const kExpr = `max(1e-5, ${c})`;
          const hExpr = `(max(0.0, ${kExpr} - abs(${a} - ${b})) / ${kExpr})`;
          expr = `(min(${a}, ${b}) - ${hExpr} * ${hExpr} * ${kExpr} * 0.25)`;
        }
        else if (op === 'MULTIPLY_ADD') expr = `(${a} * ${b} + ${c})`;
        if (p.clamp) expr = `clamp(${expr}, 0.0, 1.0)`;
        evalLines.push(`float ${outV} = ${expr};`);
        socketExpr.set(`${node.id}:value`, { expr: outV, type: 'float' });
        break;
      }
      case 'Fresnel': {
        const uIor = `u_${uid}_ior`;
        uniforms[uIor] = { value: p.ior ?? 1.45 };
        decls.push(`uniform float ${uIor};`);
        const iorExpr = toFloat(getIn(node.id, 'ior', uIor, 'float'));
        const outV = `v_${uid}_fres`;
        evalLines.push(`float ${outV} = sgFresnel(dot(normal, normalize(vViewPosition)), ${iorExpr});`);
        socketExpr.set(`${node.id}:fac`, { expr: outV, type: 'float' });
        break;
      }
      case 'LayerWeight': {
        const uBlend = `u_${uid}_blend`;
        uniforms[uBlend] = { value: p.blend ?? 0.5 };
        decls.push(`uniform float ${uBlend};`);
        const bl = toFloat(getIn(node.id, 'blend', uBlend, 'float'));
        const fVar = `v_${uid}_lwf`;
        const gVar = `v_${uid}_lwg`;
        evalLines.push(`float v_${uid}_nv = dot(normal, normalize(vViewPosition));`);
        evalLines.push(`float ${fVar} = sgFresnel(v_${uid}_nv, 1.0 / max(1e-3, 1.0 - clamp(${bl}, 0.0, 0.999)));`);
        evalLines.push(`float ${gVar} = sgLayerWeightFacing(v_${uid}_nv, ${bl});`);
        socketExpr.set(`${node.id}:fresnel`, { expr: fVar, type: 'float' });
        socketExpr.set(`${node.id}:facing`, { expr: gVar, type: 'float' });
        break;
      }
      case 'Bump': {
        const uStr = `u_${uid}_str`, uDist = `u_${uid}_dist`, uH = `u_${uid}_h`;
        uniforms[uStr] = { value: p.strength ?? 0.5 };
        uniforms[uDist] = { value: p.distance ?? 0.1 };
        uniforms[uH] = { value: p.height ?? 0.0 };
        decls.push(`uniform float ${uStr}; uniform float ${uDist}; uniform float ${uH};`);
        const hExpr = toFloat(getIn(node.id, 'height', uH, 'float'));
        const sExpr = toFloat(getIn(node.id, 'strength', uStr, 'float'));
        const outV = `v_${uid}_nrm`;
        evalLines.push(`vec3 ${outV} = sgBumpNormal(normal, -vViewPosition, ${hExpr}, ${sExpr}, ${uDist});`);
        socketExpr.set(`${node.id}:normal`, { expr: outV, type: 'vec3' });
        break;
      }
      case 'NormalMap': {
        const uStr = `u_${uid}_str`, uCol = `u_${uid}_col`;
        uniforms[uStr] = { value: p.strength ?? 1.0 };
        uniforms[uCol] = { value: hexColor(p.color ?? '#8080ff') };
        decls.push(`uniform float ${uStr}; uniform vec3 ${uCol};`);
        const cExpr = toVec3(getIn(node.id, 'color', uCol, 'vec3'));
        const sExpr = toFloat(getIn(node.id, 'strength', uStr, 'float'));
        const outV = `v_${uid}_nm`;
        evalLines.push(`vec3 ${outV} = sgNormalMapPerturb(normal, -vViewPosition, vSgUv, ${cExpr}, ${sExpr});`);
        socketExpr.set(`${node.id}:normal`, { expr: outV, type: 'vec3' });
        break;
      }
      case 'PrincipledBSDF': {
        const uBase = `u_${uid}_base`, uMet = `u_${uid}_met`, uRgh = `u_${uid}_rgh`;
        const uEmC = `u_${uid}_emc`, uEmS = `u_${uid}_ems`, uAlp = `u_${uid}_alp`;
        uniforms[uBase] = { value: hexColor(p.baseColor ?? '#cccccc') };
        uniforms[uMet] = { value: p.metallic ?? 0.0 };
        uniforms[uRgh] = { value: p.roughness ?? 0.5 };
        uniforms[uEmC] = { value: hexColor(p.emission ?? '#000000') };
        uniforms[uEmS] = { value: p.emissionStrength ?? 0.0 };
        uniforms[uAlp] = { value: p.alpha ?? 1.0 };
        decls.push(`uniform vec3 ${uBase}; uniform float ${uMet}; uniform float ${uRgh}; uniform vec3 ${uEmC}; uniform float ${uEmS}; uniform float ${uAlp};`);

        outStruct = {
          baseColor: toVec3(getIn(node.id, 'baseColor', uBase, 'vec3')),
          metallic: toFloat(getIn(node.id, 'metallic', uMet, 'float')),
          roughness: toFloat(getIn(node.id, 'roughness', uRgh, 'float')),
          emission: `(${toVec3(getIn(node.id, 'emission', uEmC, 'vec3'))} * ${toFloat(getIn(node.id, 'emissionStrength', uEmS, 'float'))})`,
          alpha: toFloat(getIn(node.id, 'alpha', uAlp, 'float')),
          usesAlpha: Boolean(graph.getInputLink(node.id, 'alpha') || (p.alpha !== undefined && Number(p.alpha) < 0.999)),
          normal: graph.getInputLink(node.id, 'normal') ? toVec3(getIn(node.id, 'normal', 'normal', 'vec3')) : null,
        };
        break;
      }
      default:
        break;
    }
  }

  const usesUv1 = evalLines.some((l) => l.includes('vSgUv1'));
  const evalUsesNormal = evalLines.some((l) => /\bnormal\b|sgBumpNormal|sgNormalMapPerturb/.test(l));
  return {
    uniforms,
    topologyRevision: graph.topologyRevision,
    headerGLSL: `${GLSL_NOISE_HELPERS}\n${decls.join('\n')}\n`,
    normalEvalGLSL: `${evalLines.filter((l) => l.includes('sgBumpNormal') || l.includes('sgNormalMapPerturb') || !l.includes('vSgPos_')).join('\n')}`,
    evalLines,
    outStruct,
    usesUv1,
    evalUsesNormal,
  };
}

/**
 * Updates uniform values live without triggering a Three.js shader recompile when topology matches.
 */
export function updateShaderGraphUniforms(material, graph) {
  const entry = ACTIVE_SHADERS.get(material);
  if (!entry || entry.topologyRevision !== graph.topologyRevision) {
    return false;
  }
  const u = entry.uniforms;
  for (const node of graph.nodes.values()) {
    const p = node.props || {};
    const uid = `sg_${node.id}`;
    if (node.type === 'UVMap' && u[`u_${uid}_rep`]) {
      u[`u_${uid}_rep`].value.set(p.repeatX ?? 1, p.repeatY ?? 1, p.offsetX ?? 0, p.offsetY ?? 0);
    } else if (node.type === 'TextureCoord') {
      if (u[`u_${uid}_scl`]) u[`u_${uid}_scl`].value.set(p.scaleX ?? 1, p.scaleY ?? 1, p.scaleZ ?? 1);
      if (u[`u_${uid}_off`]) u[`u_${uid}_off`].value.set(p.offsetX ?? 0, p.offsetY ?? 0, p.offsetZ ?? 0);
    } else if (node.type === 'NoiseTexture' && u[`u_${uid}_params`]) {
      u[`u_${uid}_params`].value.set(p.scale ?? 6, p.detail ?? 4, p.roughness ?? 0.5, p.seed ?? 42);
    } else if (node.type === 'VoronoiTexture' && u[`u_${uid}_params`]) {
      u[`u_${uid}_params`].value.set(p.scale ?? 6, p.randomness ?? 1.0);
    } else if (node.type === 'ColorRamp') {
      if (u[`u_${uid}_fac`]) u[`u_${uid}_fac`].value = p.fac ?? 0.5;
      const stops = (p.stops || []).slice().sort((a, b) => a.pos - b.pos);
      stops.forEach((st, idx) => {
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
      } else if (!usesAlpha && orig && orig.autoTransparent && !orig.transparent && material.transparent) {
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

/**
 * Rehydrates compiled GLSL shader hooks onto `material` if `material` (or `sourceMaterial`) carries a ShaderGraph.
 */
export function rehydrateShaderGraphIfPresent(material, sourceMaterial = null) {
  if (!material) return false;
  const g = getShaderGraphForMaterial(material) || (sourceMaterial ? getShaderGraphForMaterial(sourceMaterial) : null);
  if (!g) return false;
  const isolated = ShaderGraph.fromJSON(g.toJSON());
  applyShaderGraphToMaterial(material, isolated, { forceRecompile: true });
  return true;
}

/**
 * Removes ShaderGraph compilation hooks and metadata from a material cleanly.
 */
export function clearShaderGraphFromMaterial(material) {
  if (!material) return false;
  setShaderGraphForMaterial(material, null);
  ACTIVE_SHADERS.delete(material);
  const orig = ORIG_HOOKS.get(material);
  if (orig) {
    material.onBeforeCompile = orig.onBeforeCompile || function () {};
    if (orig.customProgramCacheKey) {
      material.customProgramCacheKey = orig.customProgramCacheKey;
    } else {
      delete material.customProgramCacheKey;
    }
    if (orig.autoTransparent && !orig.transparent) {
      material.transparent = false;
    }
    ORIG_HOOKS.delete(material);
  } else {
    material.onBeforeCompile = function () {};
    delete material.customProgramCacheKey;
  }
  material.needsUpdate = true;
  return true;
}

/**
 * Compiles `graph` and installs live `onBeforeCompile` hooks on `material`.
 */
export function applyShaderGraphToMaterial(material, graph, options = {}) {
  if (!material || !graph) return null;
  if (!ORIG_HOOKS.has(material)) {
    ORIG_HOOKS.set(material, {
      onBeforeCompile: material.onBeforeCompile,
      customProgramCacheKey: material.customProgramCacheKey,
      transparent: Boolean(material.transparent),
      autoTransparent: false,
    });
  }
  const orig = ORIG_HOOKS.get(material);
  setShaderGraphForMaterial(material, graph);
  _wrapCloneForShaderGraph(material);

  // Fast path: uniform-only update when topology didn't change
  if (updateShaderGraphUniforms(material, graph) && !options.forceRecompile) {
    return ACTIVE_SHADERS.get(material);
  }
  if (options.forceRecompile) {
    material.userData = material.userData || {};
    material.userData.__sgRecompileGen = (material.userData.__sgRecompileGen || 0) + 1;
  }

  const compiled = compileShaderGraphToGLSL(graph, options.resolveTexture || ((n) => {
    const slot = n.props?.slot;
    if (slot === 'normal') return material.normalMap;
    if (slot === 'roughness') return material.roughnessMap;
    if (slot === 'metalness') return material.metalnessMap;
    if (slot === 'emissive') return material.emissiveMap;
    if (slot === 'ao') return material.aoMap;
    if (slot === 'alpha') return material.alphaMap;
    return material.map || null;
  }));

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
  const isCustomOnBeforeCompile =
    typeof orig?.onBeforeCompile === 'function' &&
    orig.onBeforeCompile !== THREE.Material.prototype.onBeforeCompile &&
    orig.onBeforeCompile.name !== 'shaderGraphOnBeforeCompile';
  const prevOnBeforeCompile = isCustomOnBeforeCompile ? orig.onBeforeCompile : null;
  material.customProgramCacheKey = function shaderGraphCacheKey() {
    const baseKey = prevCacheKeyFn ? String(prevCacheKeyFn.call(this) || '') : '';
    return baseKey ? `${cacheKey}::${baseKey}` : cacheKey;
  };
  material.onBeforeCompile = function shaderGraphOnBeforeCompile(shader, renderer) {
    if (typeof prevOnBeforeCompile === 'function') {
      prevOnBeforeCompile.call(this, shader, renderer);
    }
    for (const [k, u] of Object.entries(compiled.uniforms)) {
      shader.uniforms[k] = u;
    }
    const vertPrefix = compiled.usesUv1
      ? `#ifndef USE_UV1\nattribute vec2 uv1;\n#endif\nvarying vec2 vSgUv;\nvarying vec2 vSgUv1;\nvarying vec3 vSgPos;\nvarying vec3 vSgWorldPos;\nvarying vec3 vSgNormal;\n`
      : `varying vec2 vSgUv;\nvarying vec3 vSgPos;\nvarying vec3 vSgWorldPos;\nvarying vec3 vSgNormal;\n`;
    const vertAssign = compiled.usesUv1
      ? `#include <begin_vertex>\n\tvSgUv = uv;\n\tvSgUv1 = uv1;\n\tvSgPos = position;\n\tvSgWorldPos = (modelMatrix * vec4(position, 1.0)).xyz;\n\tvSgNormal = normalize(mat3(modelMatrix) * normal);\n`
      : `#include <begin_vertex>\n\tvSgUv = uv;\n\tvSgPos = position;\n\tvSgWorldPos = (modelMatrix * vec4(position, 1.0)).xyz;\n\tvSgNormal = normalize(mat3(modelMatrix) * normal);\n`;
    shader.vertexShader = `${vertPrefix}${shader.vertexShader}`
      .replace('#include <begin_vertex>', vertAssign);

    const fragUv1Decl = compiled.usesUv1 ? 'varying vec2 vSgUv1;\n' : '';
    let frag = `${fragUv1Decl}${compiled.headerGLSL}\n${shader.fragmentShader}`;
    // When graph drives alpha and does not depend on fragment `normal`, evaluate before
    // #include <alphatest_fragment> so alphaTest and alphaHash operate on the graph's alpha!
    const canEvalBeforeAlphaTest =
      compiled.outStruct.usesAlpha &&
      !compiled.evalUsesNormal &&
      frag.includes('#include <alphatest_fragment>');

    if (canEvalBeforeAlphaTest) {
      const earlyBlock = [
        ...compiled.evalLines,
        `diffuseColor.rgb = ${compiled.outStruct.baseColor};`,
        `diffuseColor.a *= ${compiled.outStruct.alpha};`,
      ].join('\n\t');
      const lateBlock = [
        `roughnessFactor = clamp(${compiled.outStruct.roughness}, 0.04, 1.0);`,
        `metalnessFactor = clamp(${compiled.outStruct.metallic}, 0.0, 1.0);`,
        `totalEmissiveRadiance = ${compiled.outStruct.emission};`,
        ...(compiled.outStruct.normal ? [`normal = ${compiled.outStruct.normal};`] : []),
      ].join('\n\t');
      frag = frag.replace(
        '#include <alphatest_fragment>',
        `${earlyBlock}\n\t#include <alphatest_fragment>`
      );
      frag = frag.replace(
        '#include <emissivemap_fragment>',
        `#include <emissivemap_fragment>\n\t${lateBlock}`
      );
    } else {
      // Evaluate all node lines strictly in topological order (normal & vViewPosition are already initialized
      // before #include <emissivemap_fragment>), so Bump/NormalMap/Fresnel outputs can feed any socket safely.
      // When graph drives alpha in the late branch, defer Three.js's early alphatest/alphahash discard
      // until after graph alpha is computed so Fresnel/normal-driven alpha respects alphaTest & alphaHash.
      if (compiled.outStruct.usesAlpha) {
        frag = frag
          .replace('#include <alphatest_fragment>', '/* deferred alphatest to post-ShaderGraph */')
          .replace('#include <alphahash_fragment>', '/* deferred alphahash to post-ShaderGraph */');
      }
      const lateAlphaTest = compiled.outStruct.usesAlpha
        ? [
          '#ifdef ALPHATEST',
          '\tif ( diffuseColor.a < alphaTest ) discard;',
          '#endif',
          '#ifdef USE_ALPHAHASH',
          '\tif ( diffuseColor.a < getAlphaHashThreshold( vPosition ) ) discard;',
          '#endif',
        ]
        : [];
      const assignBlock = [
        ...compiled.evalLines,
        `diffuseColor.rgb = ${compiled.outStruct.baseColor};`,
        `diffuseColor.a *= ${compiled.outStruct.alpha};`,
        ...lateAlphaTest,
        `roughnessFactor = clamp(${compiled.outStruct.roughness}, 0.04, 1.0);`,
        `metalnessFactor = clamp(${compiled.outStruct.metallic}, 0.0, 1.0);`,
        `totalEmissiveRadiance = ${compiled.outStruct.emission};`,
        ...(compiled.outStruct.normal ? [`normal = ${compiled.outStruct.normal};`] : []),
      ].join('\n\t');
      frag = frag.replace(
        '#include <emissivemap_fragment>',
        `#include <emissivemap_fragment>\n\t${assignBlock}`
      );
    }
    shader.fragmentShader = frag;
  };

  ACTIVE_SHADERS.set(material, {
    graph,
    uniforms: compiled.uniforms,
    topologyRevision: graph.topologyRevision,
  });
  material.needsUpdate = true;
  return compiled;
}

/**
 * Helper used during scene load/export to rebind serialized graphs automatically.
 */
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

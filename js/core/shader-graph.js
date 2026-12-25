/**
 * Shader Node Graph IR, Topological Compiler to Stackless VM Bytecode (`render_kernel::node_vm`),
 * Cycle Detection, Serialization, and Pure JS CPU Evaluator.
 * File: js/core/shader-graph.js
 */

import * as THREE from 'three';
import {
  initSharedRenderKernel,
  isSharedRenderKernelReady,
  evalShaderGridRowsInWasm,
} from '../render/rust-render-bridge.js';

export const INSTR_STRIDE = 8;
export const NO_REG = 255;

export const OP = {
  CONST_VEC4: 0,
  UV: 1,
  NOISE: 2,
  VORONOI: 3,
  COLOR_RAMP: 4,
  MIX: 5,
  MATH: 6,
  FRESNEL: 7,
  LAYER_WEIGHT: 8,
  TEX_IMAGE: 9,
  BUMP: 10,
  NORMAL_MAP: 11,
  SET_OUT: 12,
  TEX_COORD: 13,
};

export const MIX_MODE = { MIX: 0, MULTIPLY: 1, ADD: 2, SCREEN: 3 };
export const MATH_MODE = {
  ADD: 0, SUBTRACT: 1, MULTIPLY: 2, DIVIDE: 3, POWER: 4,
  SINE: 5, MIN: 6, MAX: 7, LESS_THAN: 8, SMOOTH_MIN: 9, MULTIPLY_ADD: 10,
};

export const SHADER_NODE_DEFS = {
  UVMap: {
    label: 'UV Map',
    category: 'Input',
    color: '#8f3f4a',
    inputs: [],
    outputs: [{ id: 'uv', label: 'UV', type: 'vec2' }],
    defaults: { channel: 0, repeatX: 1, repeatY: 1, offsetX: 0, offsetY: 0 },
  },
  TextureCoord: {
    label: 'Texture Coordinate',
    category: 'Input',
    color: '#8f3f4a',
    inputs: [],
    outputs: [
      { id: 'object', label: 'Object', type: 'vec3' },
      { id: 'world', label: 'World', type: 'vec3' },
      { id: 'uv', label: 'UV', type: 'vec2' },
      { id: 'normal', label: 'Normal', type: 'vec3' },
    ],
    defaults: { scaleX: 1, scaleY: 1, scaleZ: 1, offsetX: 0, offsetY: 0, offsetZ: 0 },
  },
  ImageTexture: {
    label: 'Image Texture',
    category: 'Texture',
    color: '#b55b26',
    inputs: [{ id: 'vector', label: 'Vector', type: 'vec2' }],
    outputs: [
      { id: 'color', label: 'Color', type: 'vec3' },
      { id: 'alpha', label: 'Alpha', type: 'float' },
    ],
    defaults: { textureId: '', slot: 'baseColor', texIndex: -1, srgb: true },
  },
  NoiseTexture: {
    label: 'Noise Texture',
    category: 'Texture',
    color: '#b55b26',
    inputs: [{ id: 'vector', label: 'Vector', type: 'vec2' }],
    outputs: [
      { id: 'fac', label: 'Fac', type: 'float' },
      { id: 'color', label: 'Color', type: 'vec3' },
    ],
    defaults: { scale: 6.0, detail: 4, roughness: 0.5, seed: 42, dimensions: '2D' },
  },
  VoronoiTexture: {
    label: 'Voronoi Texture',
    category: 'Texture',
    color: '#b55b26',
    inputs: [{ id: 'vector', label: 'Vector', type: 'vec2' }],
    outputs: [
      { id: 'distance', label: 'Distance', type: 'float' },
      { id: 'color', label: 'Color', type: 'vec3' },
    ],
    defaults: { scale: 6.0, randomness: 1.0, dimensions: '2D' },
  },
  ColorRamp: {
    label: 'ColorRamp',
    category: 'Converter',
    color: '#5a5f2a',
    inputs: [{ id: 'fac', label: 'Fac', type: 'float', defaultValue: 0.5 }],
    outputs: [
      { id: 'color', label: 'Color', type: 'vec3' },
      { id: 'alpha', label: 'Alpha', type: 'float' },
    ],
    defaults: {
      stops: [
        { pos: 0.0, color: '#1a1c22', alpha: 1.0 },
        { pos: 1.0, color: '#f2f4f8', alpha: 1.0 },
      ],
    },
  },
  Mix: {
    label: 'Mix Color',
    category: 'Color',
    color: '#6b6428',
    inputs: [
      { id: 'fac', label: 'Factor', type: 'float', defaultValue: 0.5 },
      { id: 'a', label: 'A', type: 'vec3', defaultValue: '#1e293b' },
      { id: 'b', label: 'B', type: 'vec3', defaultValue: '#e2e8f0' },
    ],
    outputs: [{ id: 'result', label: 'Result', type: 'vec3' }],
    defaults: { blendMode: 'MIX', clamp: true },
  },
  Math: {
    label: 'Math',
    category: 'Converter',
    color: '#3c5f80',
    inputs: [
      { id: 'a', label: 'Value', type: 'float', defaultValue: 0.5 },
      { id: 'b', label: 'Value', type: 'float', defaultValue: 0.5 },
      { id: 'c', label: 'Value', type: 'float', defaultValue: 0.0 },
    ],
    outputs: [{ id: 'value', label: 'Value', type: 'float' }],
    defaults: { operation: 'MULTIPLY', clamp: false },
  },
  Fresnel: {
    label: 'Fresnel',
    category: 'Input',
    color: '#8f3f4a',
    inputs: [{ id: 'ior', label: 'IOR', type: 'float', defaultValue: 1.45 }],
    outputs: [{ id: 'fac', label: 'Fac', type: 'float' }],
    defaults: { ior: 1.45 },
  },
  LayerWeight: {
    label: 'Layer Weight',
    category: 'Input',
    color: '#8f3f4a',
    inputs: [{ id: 'blend', label: 'Blend', type: 'float', defaultValue: 0.5 }],
    outputs: [
      { id: 'fresnel', label: 'Fresnel', type: 'float' },
      { id: 'facing', label: 'Facing', type: 'float' },
    ],
    defaults: { blend: 0.5 },
  },
  Bump: {
    label: 'Bump',
    category: 'Vector',
    color: '#5a4387',
    inputs: [
      { id: 'height', label: 'Height', type: 'float', defaultValue: 0.0 },
      { id: 'strength', label: 'Strength', type: 'float', defaultValue: 0.5 },
    ],
    outputs: [{ id: 'normal', label: 'Normal', type: 'vec3' }],
    defaults: { strength: 0.5, distance: 0.1 },
  },
  NormalMap: {
    label: 'Normal Map',
    category: 'Vector',
    color: '#5a4387',
    inputs: [
      { id: 'color', label: 'Color', type: 'vec3', defaultValue: '#8080ff' },
      { id: 'strength', label: 'Strength', type: 'float', defaultValue: 1.0 },
    ],
    outputs: [{ id: 'normal', label: 'Normal', type: 'vec3' }],
    defaults: { strength: 1.0 },
  },
  PrincipledBSDF: {
    label: 'Principled BSDF',
    category: 'Shader',
    color: '#2c6b42',
    inputs: [
      { id: 'baseColor', label: 'Base Color', type: 'vec3', defaultValue: '#cccccc' },
      { id: 'metallic', label: 'Metallic', type: 'float', defaultValue: 0.0 },
      { id: 'roughness', label: 'Roughness', type: 'float', defaultValue: 0.5 },
      { id: 'emission', label: 'Emission Color', type: 'vec3', defaultValue: '#000000' },
      { id: 'emissionStrength', label: 'Emission Strength', type: 'float', defaultValue: 0.0 },
      { id: 'alpha', label: 'Alpha', type: 'float', defaultValue: 1.0 },
      { id: 'normal', label: 'Normal', type: 'vec3' },
    ],
    outputs: [{ id: 'bsdf', label: 'BSDF', type: 'shader' }],
    defaults: {
      baseColor: '#cccccc',
      metallic: 0.0,
      roughness: 0.5,
      emission: '#000000',
      emissionStrength: 0.0,
      alpha: 1.0,
    },
  },
  MaterialOutput: {
    label: 'Material Output',
    category: 'Output',
    color: '#6b2525',
    inputs: [{ id: 'surface', label: 'Surface', type: 'shader' }],
    outputs: [],
    defaults: {},
  },
};

function hexToLinearRgb(hex) {
  const c = new THREE.Color(hex || '#ffffff');
  return [c.r, c.g, c.b];
}

export class ShaderGraph {
  constructor(data = null) {
    this.id = data?.id || `sg_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
    this.version = 1;
    this.topologyRevision = 1;
    this.paramRevision = 1;
    this.nodes = new Map();
    this.links = []; // { id, fromNode, fromSocket, toNode, toSocket }
    this._nextNodeNum = 1;

    if (data && Array.isArray(data.nodes) && data.nodes.length > 0) {
      for (const n of data.nodes) {
        const def = SHADER_NODE_DEFS[n.type];
        if (!def) continue;
        this.nodes.set(n.id, {
          id: n.id,
          type: n.type,
          x: Number(n.x || 0),
          y: Number(n.y || 0),
          props: { ...structuredClone(def.defaults), ...(n.props || {}) },
        });
        const match = /(\d+)$/.exec(n.id);
        if (match) this._nextNodeNum = Math.max(this._nextNodeNum, parseInt(match[1], 10) + 1);
      }
      if (Array.isArray(data.links)) {
        for (const l of data.links) {
          this.connect(l.fromNode, l.fromSocket, l.toNode, l.toSocket, { bumpRevision: false });
        }
      }
    }
  }

  static createDefault(initialBaseColor = null) {
    const g = new ShaderGraph();
    const bsdf = g.addNode('PrincipledBSDF', 260, 120,
      typeof initialBaseColor === 'string' && /^#[0-9a-f]{6}$/i.test(initialBaseColor)
        ? { baseColor: initialBaseColor } : {});
    const out = g.addNode('MaterialOutput', 540, 120);
    g.connect(bsdf.id, 'bsdf', out.id, 'surface');
    g.topologyRevision = 1;
    g.paramRevision = 1;
    return g;
  }

  addNode(type, x = 80, y = 80, props = {}) {
    const def = SHADER_NODE_DEFS[type];
    if (!def) throw new Error(`Unknown shader node type: ${type}`);
    const id = `n${this._nextNodeNum++}`;
    const node = {
      id,
      type,
      x: Number(x || 0),
      y: Number(y || 0),
      props: { ...structuredClone(def.defaults), ...structuredClone(props) },
    };
    this.nodes.set(id, node);
    this.topologyRevision++;
    this.paramRevision++;
    return node;
  }

  removeNode(nodeId) {
    const n = this.nodes.get(nodeId);
    if (!n || n.type === 'MaterialOutput') return false;
    this.nodes.delete(nodeId);
    this.links = this.links.filter((l) => l.fromNode !== nodeId && l.toNode !== nodeId);
    this.topologyRevision++;
    this.paramRevision++;
    return true;
  }

  updateNodeProps(nodeId, partial) {
    const n = this.nodes.get(nodeId);
    if (!n) return false;
    Object.assign(n.props, partial);
    // Structural/code-gen props alter GLSL topology, UV attributes, or texture bindings
    if (
      partial.stops !== undefined ||
      partial.blendMode !== undefined ||
      partial.operation !== undefined ||
      partial.channel !== undefined ||
      partial.slot !== undefined ||
      partial.srgb !== undefined
    ) {
      this.topologyRevision++;
    }
    this.paramRevision++;
    return true;
  }

  hasPath(startNodeId, targetNodeId) {
    if (startNodeId === targetNodeId) return true;
    const visited = new Set();
    const stack = [startNodeId];
    while (stack.length > 0) {
      const cur = stack.pop();
      if (cur === targetNodeId) return true;
      if (visited.has(cur)) continue;
      visited.add(cur);
      for (const l of this.links) {
        if (l.fromNode === cur) stack.push(l.toNode);
      }
    }
    return false;
  }

  connect(fromNodeId, fromSocket, toNodeId, toSocket, opts = {}) {
    const fromN = this.nodes.get(fromNodeId);
    const toN = this.nodes.get(toNodeId);
    if (!fromN || !toN || fromNodeId === toNodeId) return false;
    const fromDef = SHADER_NODE_DEFS[fromN.type];
    const toDef = SHADER_NODE_DEFS[toN.type];
    if (!fromDef?.outputs?.some((o) => o.id === fromSocket)) return false;
    if (!toDef?.inputs?.some((i) => i.id === toSocket)) return false;

    // Cycle check: if `toNode` already reaches `fromNode`, connecting `fromNode -> toNode` would form a loop
    if (this.hasPath(toNodeId, fromNodeId)) return false;

    // Replace existing link bound to (toNodeId, toSocket)
    this.links = this.links.filter((l) => !(l.toNode === toNodeId && l.toSocket === toSocket));
    this.links.push({
      id: `lnk_${fromNodeId}_${fromSocket}_${toNodeId}_${toSocket}`,
      fromNode: fromNodeId,
      fromSocket,
      toNode: toNodeId,
      toSocket,
    });
    if (opts.bumpRevision !== false) {
      this.topologyRevision++;
      this.paramRevision++;
    }
    return true;
  }

  disconnect(toNodeId, toSocket) {
    const before = this.links.length;
    this.links = this.links.filter((l) => !(l.toNode === toNodeId && l.toSocket === toSocket));
    if (this.links.length !== before) {
      this.topologyRevision++;
      this.paramRevision++;
      return true;
    }
    return false;
  }

  getInputLink(nodeId, socketId) {
    return this.links.find((l) => l.toNode === nodeId && l.toSocket === socketId) || null;
  }

  /**
   * Returns nodes reachable from MaterialOutput in topological dependency order.
   */
  topologicalOrder() {
    let outNode = null;
    for (const n of this.nodes.values()) {
      if (n.type === 'MaterialOutput') { outNode = n; break; }
    }
    if (!outNode) return [];

    const ordered = [];
    const state = new Map(); // 1=visiting, 2=done
    const visit = (nid) => {
      const st = state.get(nid) || 0;
      if (st === 2) return;
      if (st === 1) return; // safety guard
      state.set(nid, 1);
      const node = this.nodes.get(nid);
      if (node) {
        const def = SHADER_NODE_DEFS[node.type];
        for (const inp of def.inputs) {
          const lnk = this.getInputLink(nid, inp.id);
          if (lnk) visit(lnk.fromNode);
        }
        ordered.push(node);
      }
      state.set(nid, 2);
    };
    visit(outNode.id);
    return ordered;
  }

  /**
   * Compiles topological graph into stackless 8-word bytecode matching `crates/render_kernel/src/node_vm.rs`.
   */
  compileToBytecode(resolveTexId = null) {
    const order = this.topologicalOrder();
    const ops = [];
    const consts = [];
    const socketReg = new Map(); // `${nodeId}:${socket}` -> regIdx
    let nextReg = 0;

    const allocReg = () => {
      if (nextReg >= 64) {
        throw new RangeError('ShaderGraph bytecode exceeded the 64-register VM limit.');
      }
      return nextReg++;
    };
    const pushConst = (...vals) => {
      const off = consts.length;
      for (const v of vals) consts.push(Number(v) || 0);
      return off;
    };
    const emit = (op, dst = 0, a0 = 0, a1 = 0, a2 = 0, a3 = 0, fOff = 0, flags = 0) => {
      ops.push(op >>> 0, dst >>> 0, a0 >>> 0, a1 >>> 0, a2 >>> 0, a3 >>> 0, fOff >>> 0, flags >>> 0);
      return (ops.length / INSTR_STRIDE) - 1;
    };
    const inReg = (nid, socket) => {
      const lnk = this.getInputLink(nid, socket);
      if (!lnk) return NO_REG;
      const r = socketReg.get(`${lnk.fromNode}:${lnk.fromSocket}`);
      return r === undefined ? NO_REG : r;
    };

    for (const node of order) {
      const p = node.props || {};
      switch (node.type) {
        case 'UVMap': {
          const r = allocReg();
          const fOff = pushConst(p.repeatX ?? 1, p.repeatY ?? 1, p.offsetX ?? 0, p.offsetY ?? 0);
          emit(OP.UV, r, 0, 0, 0, 0, fOff, p.channel === 1 ? 1 : 0);
          socketReg.set(`${node.id}:uv`, r);
          break;
        }
        case 'TextureCoord': {
          const hasOut = (sock) => this.links.some((l) => l.fromNode === node.id && l.fromSocket === sock);
          const rObj = hasOut('object') ? allocReg() : NO_REG;
          const rWld = hasOut('world') ? allocReg() : NO_REG;
          const rUv = hasOut('uv') ? allocReg() : NO_REG;
          const rNrm = hasOut('normal') ? allocReg() : NO_REG;
          const fOff = pushConst(
            p.scaleX ?? 1, p.scaleY ?? 1, p.scaleZ ?? 1,
            p.offsetX ?? 0, p.offsetY ?? 0, p.offsetZ ?? 0
          );
          emit(OP.TEX_COORD, rObj, rWld, rUv, rNrm, 0, fOff, 0);
          if (rObj !== NO_REG) socketReg.set(`${node.id}:object`, rObj);
          if (rWld !== NO_REG) socketReg.set(`${node.id}:world`, rWld);
          if (rUv !== NO_REG) socketReg.set(`${node.id}:uv`, rUv);
          if (rNrm !== NO_REG) socketReg.set(`${node.id}:normal`, rNrm);
          break;
        }
        case 'ImageTexture': {
          const rCol = allocReg();
          const rAlp = allocReg();
          const rVec = inReg(node.id, 'vector');
          const resolvedId = typeof resolveTexId === 'function' ? resolveTexId(node) : (p.texIndex ?? -1);
          emit(OP.TEX_IMAGE, rCol, rVec, rAlp, 0, 0, 0, resolvedId < 0 ? 0xFFFF_FFFF : resolvedId);
          socketReg.set(`${node.id}:color`, rCol);
          socketReg.set(`${node.id}:alpha`, rAlp);
          break;
        }
        case 'NoiseTexture': {
          const r = allocReg();
          const rVec = inReg(node.id, 'vector');
          const fOff = pushConst(p.scale ?? 6.0, p.detail ?? 4, p.roughness ?? 0.5, p.seed ?? 42);
          const is3d = (p.dimensions === '3D' || p.dimensions === 3) ? 1 : 0;
          emit(OP.NOISE, r, rVec, 0, 0, 0, fOff, is3d);
          socketReg.set(`${node.id}:fac`, r);
          socketReg.set(`${node.id}:color`, r);
          break;
        }
        case 'VoronoiTexture': {
          const rDist = allocReg();
          const rCol = allocReg();
          const rVec = inReg(node.id, 'vector');
          const fOff = pushConst(p.scale ?? 6.0, p.randomness ?? 1.0);
          const is3d = (p.dimensions === '3D' || p.dimensions === 3) ? 1 : 0;
          emit(OP.VORONOI, rDist, rVec, rCol, 0, 0, fOff, is3d);
          socketReg.set(`${node.id}:distance`, rDist);
          socketReg.set(`${node.id}:color`, rCol);
          break;
        }
        case 'ColorRamp': {
          const r = allocReg();
          const rAlp = allocReg();
          const rFac = inReg(node.id, 'fac');
          const stops = (Array.isArray(p.stops) && p.stops.length > 0 ? p.stops : [
            { pos: 0, color: '#000000', alpha: 1 },
            { pos: 1, color: '#ffffff', alpha: 1 },
          ]).slice().sort((a, b) => a.pos - b.pos);
          const fOff = pushConst(p.fac ?? 0.5);
          for (const st of stops) {
            const rgb = hexToLinearRgb(st.color);
            pushConst(st.pos ?? 0, rgb[0], rgb[1], rgb[2], st.alpha ?? 1);
          }
          emit(OP.COLOR_RAMP, r, rFac, rAlp, 0, 0, fOff, stops.length | 0x10000);
          socketReg.set(`${node.id}:color`, r);
          socketReg.set(`${node.id}:alpha`, rAlp);
          break;
        }
        case 'Mix': {
          const r = allocReg();
          const rFac = inReg(node.id, 'fac');
          const rA = inReg(node.id, 'a');
          const rB = inReg(node.id, 'b');
          const rgbA = hexToLinearRgb(p.a ?? '#1e293b');
          const rgbB = hexToLinearRgb(p.b ?? '#e2e8f0');
          const fOff = pushConst(p.fac ?? 0.5, rgbA[0], rgbA[1], rgbA[2], 1, rgbB[0], rgbB[1], rgbB[2], 1);
          const flags = (MIX_MODE[p.blendMode] ?? 0) | (p.clamp !== false ? 256 : 0);
          emit(OP.MIX, r, rFac, rA, rB, 0, fOff, flags);
          socketReg.set(`${node.id}:result`, r);
          break;
        }
        case 'Math': {
          const r = allocReg();
          const rA = inReg(node.id, 'a');
          const rB = inReg(node.id, 'b');
          const rC = inReg(node.id, 'c');
          const fOff = pushConst(p.a ?? 0.5, p.b ?? 0.5, p.c ?? 0.0);
          const flags = (MATH_MODE[p.operation] ?? 0) | (p.clamp ? 256 : 0);
          emit(OP.MATH, r, rA, rB, rC, 0, fOff, flags);
          socketReg.set(`${node.id}:value`, r);
          break;
        }
        case 'Fresnel': {
          const r = allocReg();
          const rIor = inReg(node.id, 'ior');
          const fOff = pushConst(p.ior ?? 1.45);
          emit(OP.FRESNEL, r, rIor, 0, 0, 0, fOff, 0);
          socketReg.set(`${node.id}:fac`, r);
          break;
        }
        case 'LayerWeight': {
          const rFres = allocReg();
          const rFac = allocReg();
          const rBlend = inReg(node.id, 'blend');
          const fOff = pushConst(p.blend ?? 0.5);
          emit(OP.LAYER_WEIGHT, rFres, rBlend, rFac, 0, 0, fOff, 0);
          socketReg.set(`${node.id}:fresnel`, rFres);
          socketReg.set(`${node.id}:facing`, rFac);
          break;
        }
        case 'Bump': {
          const r = allocReg();
          const rH = inReg(node.id, 'height');
          const rS = inReg(node.id, 'strength');
          const curInstrCount = ops.length / INSTR_STRIDE;
          const fOff = pushConst(p.strength ?? 0.5, p.distance ?? 0.1, p.height ?? 0.0);
          emit(OP.BUMP, r, rH, rS, curInstrCount, 0, fOff, 0);
          socketReg.set(`${node.id}:normal`, r);
          break;
        }
        case 'NormalMap': {
          const r = allocReg();
          const rC = inReg(node.id, 'color');
          const rS = inReg(node.id, 'strength');
          const rgb = hexToLinearRgb(p.color ?? '#8080ff');
          const fOff = pushConst(p.strength ?? 1.0, rgb[0], rgb[1], rgb[2], 1.0);
          emit(OP.NORMAL_MAP, r, rC, rS, 0, 0, fOff, 0);
          socketReg.set(`${node.id}:normal`, r);
          break;
        }
        case 'PrincipledBSDF': {
          const rBase = inReg(node.id, 'baseColor');
          const rMetal = inReg(node.id, 'metallic');
          const rRough = inReg(node.id, 'roughness');
          const rEmit = inReg(node.id, 'emission');
          const rEmitStr = inReg(node.id, 'emissionStrength');
          const rAlpha = inReg(node.id, 'alpha');
          const rNrm = inReg(node.id, 'normal');

          const rgbBase = hexToLinearRgb(p.baseColor ?? '#cccccc');
          const fBase = pushConst(rgbBase[0], rgbBase[1], rgbBase[2], 1.0);
          emit(OP.SET_OUT, 0, rBase, 0, 0, 0, fBase, 0);

          const fMetal = pushConst(p.metallic ?? 0.0);
          emit(OP.SET_OUT, 0, rMetal, 0, 0, 0, fMetal, 1);

          const fRough = pushConst(p.roughness ?? 0.5);
          emit(OP.SET_OUT, 0, rRough, 0, 0, 0, fRough, 2);

          const rgbEmit = hexToLinearRgb(p.emission ?? '#000000');
          const fEmit = pushConst(rgbEmit[0], rgbEmit[1], rgbEmit[2], 1.0, p.emissionStrength ?? 0.0);
          emit(OP.SET_OUT, 0, rEmit, rEmitStr, 0, 0, fEmit, 3);

          if (rNrm !== NO_REG) {
            emit(OP.SET_OUT, 0, rNrm, 0, 0, 0, 0, 4);
          }
          if (rAlpha !== NO_REG || (p.alpha !== undefined && p.alpha < 1)) {
            const fA = pushConst(p.alpha ?? 1.0);
            emit(OP.SET_OUT, 0, rAlpha, 0, 0, 0, fA, 5);
          }
          break;
        }
        default:
          break;
      }
    }

    return {
      ops: new Uint32Array(ops),
      consts: new Float32Array(consts),
      topologyRevision: this.topologyRevision,
      paramRevision: this.paramRevision,
    };
  }

  toJSON() {
    return {
      id: this.id,
      version: this.version,
      nodes: Array.from(this.nodes.values()).map((n) => ({
        id: n.id,
        type: n.type,
        x: n.x,
        y: n.y,
        props: structuredClone(n.props),
      })),
      links: this.links.map((l) => ({
        fromNode: l.fromNode,
        fromSocket: l.fromSocket,
        toNode: l.toNode,
        toSocket: l.toSocket,
      })),
    };
  }

  static fromJSON(data) {
    return new ShaderGraph(data);
  }
}

// =========================================================================
// Pure JS CPU Reference VM (Parity Check & Node Preview Evaluation)
// =========================================================================

function fadeJS(t) { return t * t * t * (t * (t * 6 - 15) + 10); }
function hash2iJS(ix, iy, seed) {
  let h = (Math.imul(ix | 0, 374761393) ^ Math.imul(iy | 0, 668265263) ^ Math.imul(seed >>> 0, 2246822519)) >>> 0;
  h = Math.imul((h ^ (h >>> 13)) >>> 0, 1274126177) >>> 0;
  return (h ^ (h >>> 16)) >>> 0;
}
function grad2JS(h, dx, dy) {
  switch (h & 7) {
    case 0: return dx + dy;
    case 1: return -dx + dy;
    case 2: return dx - dy;
    case 3: return -dx - dy;
    case 4: return dx;
    case 5: return -dx;
    case 6: return dy;
    default: return -dy;
  }
}
export function evalFbmNoiseCPU(u, v, scale = 6, detail = 4, roughness = 0.5, seed = 42) {
  const octs = Math.max(1, Math.min(8, Math.floor(detail)));
  const r = Math.max(0, Math.min(1, roughness));
  let freq = scale, amp = 1, sum = 0, norm = 0;
  for (let i = 0; i < octs; i++) {
    const x = u * freq, y = v * freq;
    const fx = Math.floor(x), fy = Math.floor(y);
    const dx = x - fx, dy = y - fy;
    const fu = fadeJS(dx), fv = fadeJS(dy);
    const s = (seed + i * 97) >>> 0;
    const g00 = grad2JS(hash2iJS(fx, fy, s), dx, dy);
    const g10 = grad2JS(hash2iJS(fx + 1, fy, s), dx - 1, dy);
    const g01 = grad2JS(hash2iJS(fx, fy + 1, s), dx, dy - 1);
    const g11 = grad2JS(hash2iJS(fx + 1, fy + 1, s), dx - 1, dy - 1);
    const nx0 = g00 + (g10 - g00) * fu;
    const nx1 = g01 + (g11 - g01) * fu;
    sum += ((nx0 + (nx1 - nx0) * fv) * 0.5 + 0.5) * amp;
    norm += amp;
    freq *= 2;
    amp *= r;
  }
  return norm > 0 ? Math.max(0, Math.min(1, sum / norm)) : 0.5;
}

export function evalVoronoiCPU(u, v, scale = 6, randomness = 1) {
  const px = u * scale;
  const py = v * scale;
  const ix = Math.floor(px);
  const iy = Math.floor(py);
  const fx = px - ix;
  const fy = py - iy;
  const rnd = Math.max(0, Math.min(1, randomness));
  let minD2 = Infinity;
  let cellCol = [0.5, 0.5, 0.5];
  for (let oy = -1; oy <= 1; oy++) {
    for (let ox = -1; ox <= 1; ox++) {
      const cx = ix + ox;
      const cy = iy + oy;
      const h1 = hash2iJS(cx, cy, 101);
      const h2 = hash2iJS(cx, cy, 202);
      const jx = h1 / 0xFFFFFFFF;
      const jy = h2 / 0xFFFFFFFF;
      const dx = ox + jx * rnd - fx;
      const dy = oy + jy * rnd - fy;
      const d2 = dx * dx + dy * dy;
      if (d2 < minD2) {
        minD2 = d2;
        const h3 = hash2iJS(cx, cy, 303);
        cellCol = [(h1 & 0xFFFF) / 65535, (h2 & 0xFFFF) / 65535, (h3 & 0xFFFF) / 65535];
      }
    }
  }
  return { dist: Math.max(0, Math.min(1, Math.sqrt(minD2))), color: cellCol };
}

export function hash3i(ix, iy, iz, seed) {
  let h = (
    Math.imul(ix | 0, 374761393) ^
    Math.imul(iy | 0, 668265263) ^
    Math.imul(iz | 0, 1442695041) ^
    Math.imul(seed >>> 0, 2246822519)
  ) >>> 0;
  h = Math.imul((h ^ (h >>> 13)) >>> 0, 1274126177) >>> 0;
  return (h ^ (h >>> 16)) >>> 0;
}
function grad3JS(h, x, y, z) {
  const g = h & 15;
  const u = g < 8 ? x : y;
  const v = g < 4 ? y : (g === 12 || g === 14 ? x : z);
  return ((g & 1) === 0 ? u : -u) + ((g & 2) === 0 ? v : -v);
}
export function evalFbmNoise3D(px, py, pz, scale = 6, detail = 4, roughness = 0.5, seed = 42) {
  const octs = Math.max(1, Math.min(8, Math.floor(detail)));
  const r = Math.max(0, Math.min(1, roughness));
  let freq = scale, amp = 1, sum = 0, norm = 0;
  for (let i = 0; i < octs; i++) {
    const x = px * freq, y = py * freq, z = pz * freq;
    const fx = Math.floor(x), fy = Math.floor(y), fz = Math.floor(z);
    const dx = x - fx, dy = y - fy, dz = z - fz;
    const fu = fadeJS(dx), fv = fadeJS(dy), fw = fadeJS(dz);
    const s = (seed + i * 97) >>> 0;
    const n000 = grad3JS(hash3i(fx, fy, fz, s), dx, dy, dz);
    const n100 = grad3JS(hash3i(fx + 1, fy, fz, s), dx - 1, dy, dz);
    const n010 = grad3JS(hash3i(fx, fy + 1, fz, s), dx, dy - 1, dz);
    const n110 = grad3JS(hash3i(fx + 1, fy + 1, fz, s), dx - 1, dy - 1, dz);
    const n001 = grad3JS(hash3i(fx, fy, fz + 1, s), dx, dy, dz - 1);
    const n101 = grad3JS(hash3i(fx + 1, fy, fz + 1, s), dx - 1, dy, dz - 1);
    const n011 = grad3JS(hash3i(fx, fy + 1, fz + 1, s), dx, dy - 1, dz - 1);
    const n111 = grad3JS(hash3i(fx + 1, fy + 1, fz + 1, s), dx - 1, dy - 1, dz - 1);
    const nx00 = n000 + (n100 - n000) * fu;
    const nx10 = n010 + (n110 - n010) * fu;
    const nx01 = n001 + (n101 - n001) * fu;
    const nx11 = n011 + (n111 - n011) * fu;
    const nxy0 = nx00 + (nx10 - nx00) * fv;
    const nxy1 = nx01 + (nx11 - nx01) * fv;
    sum += ((nxy0 + (nxy1 - nxy0) * fw) * 0.5 + 0.5) * amp;
    norm += amp;
    freq *= 2;
    amp *= r;
  }
  return norm > 0 ? Math.max(0, Math.min(1, sum / norm)) : 0.5;
}

export function evalVoronoi3D(pxIn, pyIn, pzIn, scale = 6, randomness = 1) {
  const px = pxIn * scale, py = pyIn * scale, pz = pzIn * scale;
  const ix = Math.floor(px), iy = Math.floor(py), iz = Math.floor(pz);
  const fx = px - ix, fy = py - iy, fz = pz - iz;
  const rnd = Math.max(0, Math.min(1, randomness));
  let minD2 = Infinity;
  let cellCol = [0.5, 0.5, 0.5];
  for (let oz = -1; oz <= 1; oz++) {
    for (let oy = -1; oy <= 1; oy++) {
      for (let ox = -1; ox <= 1; ox++) {
        const cx = ix + ox, cy = iy + oy, cz = iz + oz;
        const h1 = hash3i(cx, cy, cz, 101);
        const h2 = hash3i(cx, cy, cz, 202);
        const h3 = hash3i(cx, cy, cz, 303);
        const dx = ox + (h1 / 0xFFFFFFFF) * rnd - fx;
        const dy = oy + (h2 / 0xFFFFFFFF) * rnd - fy;
        const dz = oz + (h3 / 0xFFFFFFFF) * rnd - fz;
        const d2 = dx * dx + dy * dy + dz * dz;
        if (d2 < minD2) {
          minD2 = d2;
          cellCol = [(h1 & 0xFFFF) / 65535, (h2 & 0xFFFF) / 65535, (h3 & 0xFFFF) / 65535];
        }
      }
    }
  }
  return { dist: Math.max(0, Math.min(1, Math.sqrt(minD2))), color: cellCol };
}

export function analyzeShaderProgramFlags(prog) {
  const ops = prog?.ops;
  const consts = prog?.consts;
  const out = { hasAlpha: false, hasEmissive: false, hasNormal: false, uses3dCoords: false, maxEmitHint: 0 };
  if (!ops || ops.length < INSTR_STRIDE) return out;
  const n = Math.floor(ops.length / INSTR_STRIDE);
  for (let i = 0; i < n; i++) {
    const b = i * INSTR_STRIDE;
    const op = ops[b], a0 = ops[b + 2], a1 = ops[b + 3], fOff = ops[b + 6], flags = ops[b + 7];
    if (op === OP.TEX_COORD || ((op === OP.NOISE || op === OP.VORONOI) && (flags & 1) !== 0)) {
      out.uses3dCoords = true;
    } else if (op === OP.SET_OUT) {
      if (flags === 3) {
        const ec0 = consts?.[fOff] ?? 0, ec1 = consts?.[fOff + 1] ?? 0, ec2 = consts?.[fOff + 2] ?? 0;
        const es = consts?.[fOff + 4] ?? 0;
        const maxC = Math.max(ec0, ec1, ec2);
        const dyn = a0 !== NO_REG || a1 !== NO_REG;
        if (dyn || (maxC > 1e-4 && es > 1e-4)) {
          out.hasEmissive = true;
          const hint = dyn ? Math.max(1.0, es > 0 ? es * Math.max(maxC, 0.25) : 1.0) : (maxC * es);
          if (hint > out.maxEmitHint) out.maxEmitHint = hint;
        }
      } else if (flags === 4 && a0 < 64) {
        out.hasNormal = true;
      } else if (flags === 5) {
        const aVal = consts?.[fOff] ?? 1.0;
        if (a0 !== NO_REG || aVal < 0.999) out.hasAlpha = true;
      }
    }
  }
  return out;
}

function evalShaderPrefixCPU(bytecode, u, v, cosNV, bumpDepth, instrLimit, regs, sampleTexture = null, u1 = u, v1 = v, ctxExt = null) {
  const { ops, consts } = bytecode;
  const read4 = (ri, fOff) => (ri < 64 ? regs[ri] : [consts[fOff] ?? 0, consts[fOff + 1] ?? 0, consts[fOff + 2] ?? 0, consts[fOff + 3] ?? 1]);
  const read1 = (ri, fOff) => (ri < 64 ? regs[ri][0] : (consts[fOff] ?? 0));
  const pObj = ctxExt?.pObj || [u, v, 0];
  const pWorld = ctxExt?.pWorld || pObj;
  const ns = ctxExt?.ns || [0, 0, 1];
  const t1 = ctxExt?.t1 || [1, 0, 0];
  const t2 = ctxExt?.t2 || [0, 1, 0];

  const out = { base: [0.8, 0.8, 0.8], metal: 0, rough: 0.5, emit: [0, 0, 0], normal: [0, 0, 1], hasNormal: false, alpha: 1 };
  const nInstr = Math.min(instrLimit, Math.floor(ops.length / INSTR_STRIDE));

  for (let i = 0; i < nInstr; i++) {
    const b = i * INSTR_STRIDE;
    const op = ops[b], dst = ops[b + 1], a0 = ops[b + 2], a1 = ops[b + 3], a2 = ops[b + 4], fOff = ops[b + 6], flags = ops[b + 7];
    if (op !== OP.SET_OUT && op !== OP.TEX_COORD && dst >= 64) continue;
    if (op === OP.UV) {
      const su = flags === 1 ? u1 : u;
      const sv = flags === 1 ? v1 : v;
      regs[dst] = [su * (consts[fOff] ?? 1) + (consts[fOff + 2] ?? 0), sv * (consts[fOff + 1] ?? 1) + (consts[fOff + 3] ?? 0), 0, 1];
    } else if (op === OP.TEX_COORD) {
      const sx = consts[fOff] ?? 1, sy = consts[fOff + 1] ?? 1, sz = consts[fOff + 2] ?? 1;
      const ox = consts[fOff + 3] ?? 0, oy = consts[fOff + 4] ?? 0, oz = consts[fOff + 5] ?? 0;
      if (dst < 64) regs[dst] = [pObj[0] * sx + ox, pObj[1] * sy + oy, pObj[2] * sz + oz, 1];
      if (a0 < 64) regs[a0] = [pWorld[0] * sx + ox, pWorld[1] * sy + oy, pWorld[2] * sz + oz, 1];
      if (a1 < 64) regs[a1] = [u * sx + ox, v * sy + oy, 0, 1];
      if (a2 < 64) regs[a2] = [ns[0], ns[1], ns[2], 1];
    } else if (op === OP.TEX_IMAGE) {
      const vec = a0 < 64 ? regs[a0] : [u, v, 0, 1];
      const texId = (flags | 0);
      const smp = (typeof sampleTexture === 'function' && texId >= 0)
        ? sampleTexture(texId, vec[0], vec[1])
        : null;
      const rgba = Array.isArray(smp) && smp.length >= 4 ? smp : [1, 1, 1, 1];
      regs[dst] = [rgba[0], rgba[1], rgba[2], rgba[3]];
      if (a1 < 64) regs[a1] = [rgba[3], rgba[3], rgba[3], 1];
    } else if (op === OP.NOISE) {
      const is3d = (flags & 1) !== 0;
      const vec = a0 < 64 ? regs[a0] : (is3d ? [pObj[0], pObj[1], pObj[2], 1] : [u, v, 0, 1]);
      const val = is3d
        ? evalFbmNoise3D(vec[0], vec[1], vec[2], consts[fOff], consts[fOff + 1], consts[fOff + 2], consts[fOff + 3])
        : evalFbmNoiseCPU(vec[0], vec[1], consts[fOff], consts[fOff + 1], consts[fOff + 2], consts[fOff + 3]);
      regs[dst] = [val, val, val, 1];
    } else if (op === OP.VORONOI) {
      const is3d = (flags & 1) !== 0;
      const vec = a0 < 64 ? regs[a0] : (is3d ? [pObj[0], pObj[1], pObj[2], 1] : [u, v, 0, 1]);
      const vor = is3d
        ? evalVoronoi3D(vec[0], vec[1], vec[2], consts[fOff] ?? 6, consts[fOff + 1] ?? 1)
        : evalVoronoiCPU(vec[0], vec[1], consts[fOff] ?? 6, consts[fOff + 1] ?? 1);
      regs[dst] = [vor.dist, vor.dist, vor.dist, 1];
      if (a1 < 64) regs[a1] = [vor.color[0], vor.color[1], vor.color[2], 1];
    } else if (op === OP.COLOR_RAMP) {
      const fac = Math.max(0, Math.min(1, read1(a0, fOff)));
      const count = Math.max(1, flags & 0xFFFF);
      const baseC = fOff + 1;
      let col = [consts[baseC + 1], consts[baseC + 2], consts[baseC + 3], consts[baseC + 4]];
      for (let s = 0; s < count; s++) {
        const p0 = consts[baseC + s * 5];
        if (s === 0 && fac <= p0) break;
        if (s + 1 < count) {
          const p1 = consts[baseC + (s + 1) * 5];
          if (fac <= p1) {
            const t = Math.abs(p1 - p0) > 1e-6 ? Math.max(0, Math.min(1, (fac - p0) / (p1 - p0))) : 0;
            const o0 = baseC + s * 5 + 1, o1 = baseC + (s + 1) * 5 + 1;
            col = [0, 1, 2, 3].map((k) => consts[o0 + k] + (consts[o1 + k] - consts[o0 + k]) * t);
            break;
          }
        } else {
          const o0 = baseC + s * 5 + 1;
          col = [consts[o0], consts[o0 + 1], consts[o0 + 2], consts[o0 + 3]];
        }
      }
      regs[dst] = col;
      if ((flags & 0x10000) !== 0 && a1 < 64) {
        const a = col[3] ?? 1;
        regs[a1] = [a, a, a, 1];
      }
    } else if (op === OP.MATH) {
      const a = read1(a0, fOff), bVal = read1(a1, fOff + 1);
      const m = flags & 0xFF;
      let val = 0;
      if (m === 0) val = a + bVal;
      else if (m === 1) val = a - bVal;
      else if (m === 2) val = a * bVal;
      else if (m === 3) val = Math.abs(bVal) > 1e-6 ? a / bVal : 0;
      else if (m === 4) val = Math.pow(Math.max(0, a), bVal);
      else if (m === 5) val = Math.sin(a);
      else if (m === 6) val = Math.min(a, bVal);
      else if (m === 7) val = Math.max(a, bVal);
      else if (m === 8) val = a < bVal ? 1 : 0;
      else if (m === 9) {
        const k = Math.max(1e-5, read1(a2, fOff + 2));
        const h = Math.max(0, k - Math.abs(a - bVal)) / k;
        val = Math.min(a, bVal) - h * h * k * 0.25;
      } else if (m === 10) {
        val = a * bVal + read1(a2, fOff + 2);
      }
      if (flags & 256) val = Math.max(0, Math.min(1, val));
      regs[dst] = [val, val, val, 1];
    } else if (op === OP.MIX) {
      const fac = read1(a0, fOff);
      const ca = read4(a1, fOff + 1), cb = read4(a2, fOff + 5);
      const t = (flags & 256) ? Math.max(0, Math.min(1, fac)) : fac;
      const m = flags & 0xFF;
      const outC = [0, 0, 0, 1];
      for (let c = 0; c < 3; c++) {
        let res = ca[c] + (cb[c] - ca[c]) * t;
        if (m === 1) res = ca[c] * (1 - t + t * cb[c]);
        else if (m === 2) res = ca[c] + cb[c] * t;
        else if (m === 3) {
          const scr = 1 - (1 - ca[c]) * (1 - cb[c]);
          res = ca[c] + (scr - ca[c]) * t;
        }
        outC[c] = (flags & 256) ? Math.max(0, Math.min(1, res)) : res;
      }
      regs[dst] = outC;
    } else if (op === OP.FRESNEL) {
      const ior = Math.max(1.0, read1(a0, fOff));
      const r0 = Math.pow((1 - ior) / (1 + ior), 2);
      const f = r0 + (1 - r0) * Math.pow(1 - cosNV, 5);
      regs[dst] = [f, f, f, 1];
    } else if (op === OP.LAYER_WEIGHT) {
      const blend = Math.max(0, Math.min(0.999, read1(a0, fOff)));
      const facing = 1 - Math.pow(cosNV, blend < 0.5 ? 2 * Math.max(1e-3, blend) : 0.5 / Math.max(1e-3, 1 - blend));
      const eta = 1 / Math.max(1e-3, 1 - blend);
      const r0 = Math.pow((1 - eta) / (1 + eta), 2);
      const fresnel = r0 + (1 - r0) * Math.pow(1 - cosNV, 5);
      regs[dst] = [fresnel, fresnel, fresnel, 1];
      if (a1 < 64) regs[a1] = [facing, facing, facing, 1];
    } else if (op === OP.BUMP) {
      const strength = Math.max(0, Math.min(4, read1(a1, fOff)));
      const dist = consts[fOff + 1] ?? 0.1;
      const h0 = read1(a0, fOff + 2);
      let nx = 0, ny = 0, nz = 1;
      if (bumpDepth === 0 && a0 < 64 && strength > 1e-4) {
        const epsUv = 0.002;
        const subEnd = Math.min(a2, i);
        const regsDx = Array.from({ length: 64 }, () => [0, 0, 0, 1]);
        const regsDy = Array.from({ length: 64 }, () => [0, 0, 0, 1]);
        const ctxDx = ctxExt ? {
          ...ctxExt,
          pObj: [pObj[0] + t1[0] * epsUv, pObj[1] + t1[1] * epsUv, pObj[2] + t1[2] * epsUv],
          pWorld: [pWorld[0] + t1[0] * epsUv, pWorld[1] + t1[1] * epsUv, pWorld[2] + t1[2] * epsUv],
        } : null;
        const ctxDy = ctxExt ? {
          ...ctxExt,
          pObj: [pObj[0] + t2[0] * epsUv, pObj[1] + t2[1] * epsUv, pObj[2] + t2[2] * epsUv],
          pWorld: [pWorld[0] + t2[0] * epsUv, pWorld[1] + t2[1] * epsUv, pWorld[2] + t2[2] * epsUv],
        } : null;
        evalShaderPrefixCPU(bytecode, u + epsUv, v, cosNV, 1, subEnd, regsDx, sampleTexture, u1 + epsUv, v1, ctxDx);
        evalShaderPrefixCPU(bytecode, u, v + epsUv, cosNV, 1, subEnd, regsDy, sampleTexture, u1, v1 + epsUv, ctxDy);
        const dhdu = (regsDx[a0][0] - h0) / epsUv;
        const dhdv = (regsDy[a0][0] - h0) / epsUv;
        const scale = strength * dist * 0.25;
        nx = -dhdu * scale;
        ny = -dhdv * scale;
        const inv = 1 / Math.hypot(nx, ny, 1);
        nx *= inv;
        ny *= inv;
        nz = inv;
      }
      regs[dst] = [nx, ny, nz, 1];
    } else if (op === OP.NORMAL_MAP) {
      const strength = Math.max(0, read1(a1, fOff));
      const nc = read4(a0, fOff + 1);
      let nx = (nc[0] * 2 - 1) * strength;
      let ny = (nc[1] * 2 - 1) * strength;
      let nz = Math.max(0.05, nc[2] * 2 - 1);
      const inv = 1 / Math.hypot(nx, ny, nz);
      regs[dst] = [nx * inv, ny * inv, nz * inv, 1];
    } else if (op === OP.SET_OUT) {
      if (flags === 0) out.base = read4(a0, fOff).slice(0, 3);
      else if (flags === 1) out.metal = Math.max(0, Math.min(1, read1(a0, fOff)));
      else if (flags === 2) out.rough = Math.max(0.04, Math.min(1, read1(a0, fOff)));
      else if (flags === 3) {
        const ec = read4(a0, fOff), es = Math.max(0, read1(a1, fOff + 4));
        out.emit = [ec[0] * es, ec[1] * es, ec[2] * es];
      } else if (flags === 4 && a0 < 64) {
        const nv = regs[a0];
        const len = Math.hypot(nv[0], nv[1], nv[2]);
        if (len > 1e-6) {
          out.normal = [nv[0] / len, nv[1] / len, nv[2] / len];
          out.hasNormal = true;
        }
      } else if (flags === 5) out.alpha = Math.max(0, Math.min(1, read1(a0, fOff)));
    }
  }
  return out;
}

export function evaluateShaderBytecodeCPU(bytecode, ctx = {}) {
  const u = ctx.u ?? 0.5;
  const v = ctx.v ?? 0.5;
  const u1 = ctx.u1 ?? u;
  const v1 = ctx.v1 ?? v;
  const cosNV = Math.max(0, Math.min(1, ctx.cosNV ?? 1.0));
  const regs = Array.from({ length: 64 }, () => [0, 0, 0, 1]);
  const ctxExt = (ctx.pObj || ctx.pWorld || ctx.ns || ctx.t1 || ctx.t2) ? {
    pObj: ctx.pObj || [u, v, 0],
    pWorld: ctx.pWorld || ctx.pObj || [u, v, 0],
    ns: ctx.ns || [0, 0, 1],
    t1: ctx.t1 || [1, 0, 0],
    t2: ctx.t2 || [0, 1, 0],
  } : null;
  return evalShaderPrefixCPU(bytecode, u, v, cosNV, 0, Math.floor(bytecode.ops.length / INSTR_STRIDE), regs, ctx.sampleTexture || null, u1, v1, ctxExt);
}

const GRAPH_BY_MATERIAL = new WeakMap();
export function getShaderGraphForMaterial(material) {
  if (!material) return null;
  if (GRAPH_BY_MATERIAL.has(material)) return GRAPH_BY_MATERIAL.get(material);
  if (material.userData?.shaderGraphJson) {
    const g = ShaderGraph.fromJSON(material.userData.shaderGraphJson);
    GRAPH_BY_MATERIAL.set(material, g);
    return g;
  }
  return null;
}

export function setShaderGraphForMaterial(material, graph) {
  if (!material) return;
  if (!graph) {
    GRAPH_BY_MATERIAL.delete(material);
    if (material.userData) delete material.userData.shaderGraphJson;
    return;
  }
  GRAPH_BY_MATERIAL.set(material, graph);
  material.userData = material.userData || {};
  material.userData.shaderGraphJson = graph.toJSON();
}

function _extractTexRgba(tex) {
  if (!tex || !tex.image) return null;
  const img = tex.image;
  const w = img.width || img.naturalWidth || 0;
  const h = img.height || img.naturalHeight || 0;
  if (!w || !h) return null;
  if (img.data && img.data.length >= w * h * 4) {
    const out = img.data instanceof Uint8Array || img.data instanceof Uint8ClampedArray
      ? img.data
      : Uint8Array.from(img.data, (v) => Math.max(0, Math.min(255, Math.round(v * 255))));
    return { w, h, data: out };
  }
  if (typeof document !== 'undefined') {
    try {
      const c = document.createElement('canvas');
      c.width = w;
      c.height = h;
      const ctx = c.getContext('2d', { willReadFrequently: true });
      ctx.drawImage(img, 0, 0, w, h);
      return { w, h, data: ctx.getImageData(0, 0, w, h).data };
    } catch (_) {
      return null;
    }
  }
  return null;
}

/**
 * Bake a ShaderGraph attached to `material` into standard THREE.DataTexture PBR maps
 * (map, roughnessMap, metalnessMap, optional emissiveMap and normalMap) for engines that
 * consume standard PBR maps (Three GPU PathTracer, glTF export, etc.).
 */
export function bakeShaderGraphTextures(THREE, material, graph, { res = 128 } = {}) {
  if (!THREE || !graph) return null;
  const bakeTextures = [];
  const resolveTex = (snode) => {
    const slot = snode.props?.slot || 'color';
    const tex = slot === 'normal' ? material?.normalMap
      : (slot === 'roughness' ? material?.roughnessMap
        : (slot === 'metalness' ? material?.metalnessMap
          : (slot === 'emissive' ? material?.emissiveMap
            : (slot === 'ao' ? material?.aoMap
              : (slot === 'alpha' ? material?.alphaMap : material?.map)))));
    const srgb = snode.props?.srgb !== false;
    const extracted = _extractTexRgba(tex);
    if (!extracted) return -1;
    const idx = bakeTextures.length;
    bakeTextures.push({
      ...extracted,
      srgb,
      wrapS: tex?.wrapS ?? THREE.RepeatWrapping,
      wrapT: tex?.wrapT ?? THREE.RepeatWrapping,
      nearest: tex?.magFilter === THREE.NearestFilter,
      flipY: tex?.flipY !== false,
    });
    return idx;
  };

  const prog = graph.compileToBytecode(resolveTex);
  const srgbToLin = (c) => (c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4));
  const linToSrgbByte = (c) => {
    const cl = Math.max(0, Math.min(1, c));
    const s = cl <= 0.0031308 ? cl * 12.92 : 1.055 * Math.pow(cl, 1 / 2.4) - 0.055;
    return Math.round(Math.max(0, Math.min(1, s)) * 255);
  };
  const wrapAxis = (t, mode) => {
    if (mode === THREE.ClampToEdgeWrapping) return Math.max(0, Math.min(1, t));
    if (mode === THREE.MirroredRepeatWrapping) {
      const m = (((t * 0.5) % 1) + 1) % 1 * 2;
      return m <= 1 ? m : 2 - m;
    }
    return ((t % 1) + 1) % 1;
  };
  const wrapIdx = (i, dim, mode) => {
    if (mode === THREE.ClampToEdgeWrapping) return Math.max(0, Math.min(dim - 1, i));
    if (mode === THREE.MirroredRepeatWrapping) {
      const p = dim * 2;
      const m = ((i % p) + p) % p;
      return m < dim ? m : p - 1 - m;
    }
    return ((i % dim) + dim) % dim;
  };
  const fetchTexel = (bt, x, y) => {
    const off = (y * bt.w + x) * 4;
    let r = bt.data[off] / 255;
    let g = bt.data[off + 1] / 255;
    let b = bt.data[off + 2] / 255;
    const a = bt.data[off + 3] / 255;
    if (bt.srgb) { r = srgbToLin(r); g = srgbToLin(g); b = srgbToLin(b); }
    return [r, g, b, a];
  };
  const sampleTexture = (texId, u, v) => {
    const bt = bakeTextures[texId];
    if (!bt) return [1, 1, 1, 1];
    const fu = wrapAxis(u, bt.wrapS);
    const fvRaw = wrapAxis(v, bt.wrapT);
    const fv = bt.flipY ? (1 - fvRaw) : fvRaw;
    if (bt.nearest) {
      const tx = Math.min(bt.w - 1, Math.floor(fu * bt.w));
      const ty = Math.min(bt.h - 1, Math.floor(fv * bt.h));
      return fetchTexel(bt, tx, ty);
    }
    const fx = fu * bt.w - 0.5;
    const fy = fv * bt.h - 0.5;
    const x0i = Math.floor(fx), y0i = Math.floor(fy);
    const tx = fx - x0i, ty = fy - y0i;
    const x0 = wrapIdx(x0i, bt.w, bt.wrapS), x1 = wrapIdx(x0i + 1, bt.w, bt.wrapS);
    const y0 = wrapIdx(y0i, bt.h, bt.wrapT), y1 = wrapIdx(y0i + 1, bt.h, bt.wrapT);
    const c00 = fetchTexel(bt, x0, y0), c10 = fetchTexel(bt, x1, y0);
    const c01 = fetchTexel(bt, x0, y1), c11 = fetchTexel(bt, x1, y1);
    const w00 = (1 - tx) * (1 - ty), w10 = tx * (1 - ty), w01 = (1 - tx) * ty, w11 = tx * ty;
    return [
      c00[0] * w00 + c10[0] * w10 + c01[0] * w01 + c11[0] * w11,
      c00[1] * w00 + c10[1] * w10 + c01[1] * w01 + c11[1] * w11,
      c00[2] * w00 + c10[2] * w10 + c01[2] * w01 + c11[2] * w11,
      c00[3] * w00 + c10[3] * w10 + c01[3] * w01 + c11[3] * w11,
    ];
  };

  const size = Math.max(16, Math.min(512, res | 0));
  const baseData = new Uint8Array(size * size * 4);
  const roughData = new Uint8Array(size * size * 4);
  const metalData = new Uint8Array(size * size * 4);
  const emitData = new Uint8Array(size * size * 4);
  const normData = new Uint8Array(size * size * 4);
  const emitFloat = new Float32Array(size * size * 3);
  let hasAlpha = false;
  let hasEmissive = false;
  let maxEmit = 0;
  let hasNormal = false;

  for (let y = 0; y < size; y++) {
    const v = (y + 0.5) / size;
    for (let x = 0; x < size; x++) {
      const u = (x + 0.5) / size;
      const ev = evaluateShaderBytecodeCPU(prog, { u, v, cosNV: 1.0, sampleTexture });
      const off = (y * size + x) * 4;
      const off3 = (y * size + x) * 3;
      const alpha = Math.max(0, Math.min(1, ev.alpha ?? 1));
      if (alpha < 0.995) hasAlpha = true;
      baseData[off] = linToSrgbByte(ev.base[0]);
      baseData[off + 1] = linToSrgbByte(ev.base[1]);
      baseData[off + 2] = linToSrgbByte(ev.base[2]);
      baseData[off + 3] = Math.round(alpha * 255);

      const rb = Math.round(Math.max(0, Math.min(1, ev.rough)) * 255);
      roughData[off] = rb; roughData[off + 1] = rb; roughData[off + 2] = rb; roughData[off + 3] = 255;

      const mb = Math.round(Math.max(0, Math.min(1, ev.metal)) * 255);
      metalData[off] = mb; metalData[off + 1] = mb; metalData[off + 2] = mb; metalData[off + 3] = 255;

      const em = ev.emit || [0, 0, 0];
      const er = Math.max(0, em[0] || 0);
      const eg = Math.max(0, em[1] || 0);
      const eb = Math.max(0, em[2] || 0);
      if (er > 0.001 || eg > 0.001 || eb > 0.001) {
        hasEmissive = true;
        if (er > maxEmit) maxEmit = er;
        if (eg > maxEmit) maxEmit = eg;
        if (eb > maxEmit) maxEmit = eb;
      }
      emitFloat[off3] = er;
      emitFloat[off3 + 1] = eg;
      emitFloat[off3 + 2] = eb;

      if (ev.hasNormal && ev.normal) {
        hasNormal = true;
        normData[off] = Math.round(Math.max(0, Math.min(1, ev.normal[0] * 0.5 + 0.5)) * 255);
        normData[off + 1] = Math.round(Math.max(0, Math.min(1, ev.normal[1] * 0.5 + 0.5)) * 255);
        normData[off + 2] = Math.round(Math.max(0, Math.min(1, ev.normal[2] * 0.5 + 0.5)) * 255);
        normData[off + 3] = 255;
      } else {
        normData[off] = 128; normData[off + 1] = 128; normData[off + 2] = 255; normData[off + 3] = 255;
      }
    }
  }

  const emissiveIntensity = hasEmissive && maxEmit > 1.0 ? maxEmit : 1.0;
  if (hasEmissive) {
    const invEmit = 1.0 / emissiveIntensity;
    for (let i = 0; i < size * size; i++) {
      const off = i * 4;
      const off3 = i * 3;
      emitData[off] = linToSrgbByte(emitFloat[off3] * invEmit);
      emitData[off + 1] = linToSrgbByte(emitFloat[off3 + 1] * invEmit);
      emitData[off + 2] = linToSrgbByte(emitFloat[off3 + 2] * invEmit);
      emitData[off + 3] = 255;
    }
  }

  const mkTex = (data, isSrgb) => {
    const t = new THREE.DataTexture(data, size, size, THREE.RGBAFormat);
    t.colorSpace = isSrgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
    t.wrapS = THREE.RepeatWrapping;
    t.wrapT = THREE.RepeatWrapping;
    t.flipY = false;
    t.needsUpdate = true;
    return t;
  };

  const textures = [];
  const map = mkTex(baseData, true); textures.push(map);
  const roughnessMap = mkTex(roughData, false); textures.push(roughnessMap);
  const metalnessMap = mkTex(metalData, false); textures.push(metalnessMap);
  const emissiveMap = hasEmissive ? mkTex(emitData, true) : null;
  if (emissiveMap) textures.push(emissiveMap);
  const normalMap = hasNormal ? mkTex(normData, false) : null;
  if (normalMap) textures.push(normalMap);

  return { map, roughnessMap, metalnessMap, emissiveMap, normalMap, emissiveIntensity, hasAlpha, hasEmissive, hasNormal, textures, accelBackend: 'js' };
}

function makeAbortError(signal) {
  if (signal?.reason instanceof Error) return signal.reason;
  const err = new Error('Shader bake aborted');
  err.name = 'AbortError';
  return err;
}

/**
 * Rust-first async ShaderGraph PBR texture baker (up to 2048x2048) with AbortSignal support
 * and automatic JS fallback for graphs with external ImageTexture nodes.
 * Reports `accelBackend: 'rust-wasm' | 'js'` strictly from the solver that executed.
 */
export async function bakeShaderGraphTexturesAsync(THREE_NS, material, graph, { res = 256, forceJs = false, signal = null } = {}) {
  if (!THREE_NS || !graph) return null;
  if (signal?.aborted) throw makeAbortError(signal);

  const size = Math.max(16, Math.min(2048, res | 0));
  let hasImageTexNode = false;
  for (const node of graph.nodes.values()) {
    if (node.type === 'ImageTexture') {
      hasImageTexNode = true;
      break;
    }
  }

  if (!forceJs && !hasImageTexNode) {
    await initSharedRenderKernel().catch(() => {});
    if (signal?.aborted) throw makeAbortError(signal);
  }

  if (!forceJs && !hasImageTexNode && isSharedRenderKernelReady()) {
    const prog = graph.compileToBytecode(() => -1);
    const baseData = new Uint8Array(size * size * 4);
    const roughData = new Uint8Array(size * size * 4);
    const metalData = new Uint8Array(size * size * 4);
    const emitData = new Uint8Array(size * size * 4);
    const normData = new Uint8Array(size * size * 4);
    const emitFloat = new Float32Array(size * size * 3);
    let hasAlpha = false;
    let hasEmissive = false;
    let hasNormal = false;
    let maxEmit = 0;

    const chunkRows = Math.max(16, Math.min(64, size));
    let wasmOk = true;
    for (let y0 = 0; y0 < size; y0 += chunkRows) {
      if (signal?.aborted) throw makeAbortError(signal);
      const y1 = Math.min(size, y0 + chunkRows);
      const strip = evalShaderGridRowsInWasm(prog.ops, prog.consts, size, size, y0, y1);
      if (!strip) {
        wasmOk = false;
        break;
      }
      baseData.set(strip.baseRgba, y0 * size * 4);
      roughData.set(strip.roughRgba, y0 * size * 4);
      metalData.set(strip.metalRgba, y0 * size * 4);
      emitFloat.set(strip.emitF32, y0 * size * 3);
      normData.set(strip.normalRgba, y0 * size * 4);
      if (strip.hasAlpha) hasAlpha = true;
      if (strip.hasEmissive) hasEmissive = true;
      if (strip.hasNormal) hasNormal = true;
      if (strip.maxEmit > maxEmit) maxEmit = strip.maxEmit;
    }

    if (wasmOk) {
      if (signal?.aborted) throw makeAbortError(signal);
      const linToSrgbByte = (c) => {
        const cl = Math.max(0, Math.min(1, c));
        const s = cl <= 0.0031308 ? cl * 12.92 : 1.055 * Math.pow(cl, 1 / 2.4) - 0.055;
        return Math.round(Math.max(0, Math.min(1, s)) * 255);
      };
      const emissiveIntensity = hasEmissive && maxEmit > 1.0 ? maxEmit : 1.0;
      if (hasEmissive) {
        const invEmit = 1.0 / emissiveIntensity;
        for (let i = 0; i < size * size; i++) {
          const off = i * 4;
          const off3 = i * 3;
          emitData[off] = linToSrgbByte(emitFloat[off3] * invEmit);
          emitData[off + 1] = linToSrgbByte(emitFloat[off3 + 1] * invEmit);
          emitData[off + 2] = linToSrgbByte(emitFloat[off3 + 2] * invEmit);
          emitData[off + 3] = 255;
        }
      }
      const mkTex = (data, isSrgb) => {
        const t = new THREE_NS.DataTexture(data, size, size, THREE_NS.RGBAFormat);
        t.colorSpace = isSrgb ? THREE_NS.SRGBColorSpace : THREE_NS.NoColorSpace;
        t.wrapS = THREE_NS.RepeatWrapping;
        t.wrapT = THREE_NS.RepeatWrapping;
        t.flipY = false;
        t.needsUpdate = true;
        return t;
      };
      const textures = [];
      const map = mkTex(baseData, true); textures.push(map);
      const roughnessMap = mkTex(roughData, false); textures.push(roughnessMap);
      const metalnessMap = mkTex(metalData, false); textures.push(metalnessMap);
      const emissiveMap = hasEmissive ? mkTex(emitData, true) : null;
      if (emissiveMap) textures.push(emissiveMap);
      const normalMap = hasNormal ? mkTex(normData, false) : null;
      if (normalMap) textures.push(normalMap);
      return {
        map,
        roughnessMap,
        metalnessMap,
        emissiveMap,
        normalMap,
        emissiveIntensity,
        hasAlpha,
        hasEmissive,
        hasNormal,
        textures,
        resolution: size,
        accelBackend: 'rust-wasm',
      };
    }
  }

  if (signal?.aborted) throw makeAbortError(signal);
  const jsRes = bakeShaderGraphTextures(THREE_NS, material, graph, { res: Math.min(512, size) });
  if (signal?.aborted) {
    jsRes?.textures?.forEach((t) => t?.dispose?.());
    throw makeAbortError(signal);
  }
  return jsRes ? { ...jsRes, resolution: Math.min(512, size), accelBackend: 'js' } : null;
}

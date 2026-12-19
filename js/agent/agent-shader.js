/**
 * @file agent-shader.js
 * @description AgentAPI ShaderGraph domain adapter (`shader.*`).
 * Exposes all 14 ShaderGraph node types, DAG cycle-safe CRUD, live TSL WebGPURenderer compilation,
 * and Rust WASM `render_kernel::node_vm` PBR texture baking under Single Transaction Owner (`TxManager`).
 */
import * as THREE from 'three';
import { AgentError } from './agent-core.js';
import {
  SHADER_NODE_DEFS,
  ShaderGraph,
  getShaderGraphForMaterial,
  bakeShaderGraphTexturesAsync,
} from '../core/shader-graph.js';
import {
  applyShaderGraphToMaterial,
  clearShaderGraphFromMaterial,
} from '../core/shader-compiler-three.js';

function invalid(message, toolId = 'shader', hint = '') {
  throw new AgentError('E_INVALID_ARG', message, hint, toolId);
}

function assertWritable(reqCtx, toolId) {
  if (reqCtx.execCtx?.readOnly) {
    throw new AgentError('E_PERMISSION', `readOnly context forbids mutating shader graph ("${toolId}").`, '', toolId);
  }
  reqCtx.assertActive();
}

function requireObject(value, label, toolId) {
  if (value === undefined || value === null) return {};
  if (typeof value !== 'object' || Array.isArray(value)) {
    invalid(`${label} must be an object.`, toolId);
  }
  return value;
}

function resolveMeshAndMaterial(ctx, agentId, slotIndex, toolId) {
  if (!agentId || typeof agentId !== 'string') invalid('agentId must be a non-empty string.', toolId);
  const mesh = ctx.mesh(agentId);
  const matRef = mesh.userData?.__originalMaterial || mesh.material;
  if (!matRef || (Array.isArray(matRef) && matRef.length === 0)) {
    throw new AgentError('E_NOT_FOUND', `Mesh "${agentId}" has no material.`, '', toolId);
  }
  if (slotIndex !== undefined && slotIndex !== null) {
    if (typeof slotIndex !== 'number' || !Number.isInteger(slotIndex)) {
      invalid('slotIndex must be an integer.', toolId);
    }
  }
  if (Array.isArray(matRef)) {
    const idx = slotIndex === undefined || slotIndex === null ? 0 : slotIndex;
    if (idx < 0 || idx >= matRef.length) {
      invalid(`slotIndex must be an integer in [0, ${matRef.length - 1}].`, toolId);
    }
    const mat = matRef[idx];
    if (!mat) throw new AgentError('E_NOT_FOUND', `Material slot ${idx} is empty.`, '', toolId);
    return { mesh, material: mat, slotIndex: idx };
  }
  if (slotIndex !== undefined && slotIndex !== null && slotIndex !== 0) {
    invalid('slotIndex must be 0 for a single-material mesh.', toolId);
  }
  return { mesh, material: matRef, slotIndex: 0 };
}

function summarizeGraph(graph, material, agentId, slotIndex, extra = {}) {
  const json = graph ? graph.toJSON() : null;
  return {
    agentId,
    slotIndex,
    materialName: material?.name || '',
    hasGraph: Boolean(graph),
    graphId: graph?.id || null,
    nodeCount: graph ? graph.nodes.size : 0,
    linkCount: graph ? graph.links.length : 0,
    topologyRevision: graph?.topologyRevision || 0,
    paramRevision: graph?.paramRevision || 0,
    compiledTsl: Boolean(material?.colorNode || material?.roughnessNode || material?.normalNode),
    graph: json,
    ...extra,
  };
}

function requireGraph(material, agentId, slotIndex, toolId) {
  const existing = getShaderGraphForMaterial(material);
  if (!existing) {
    throw new AgentError(
      'E_NOT_FOUND',
      `Material slot ${slotIndex} on "${agentId}" has no ShaderGraph. Call shader.create first.`,
      '',
      toolId,
    );
  }
  return existing;
}

function cloneGraph(graph) {
  return ShaderGraph.fromJSON(graph.toJSON());
}

function validateSocket(graph, nodeId, socketId, direction, toolId) {
  const node = graph.nodes.get(nodeId);
  if (!node) throw new AgentError('E_NOT_FOUND', `Node "${nodeId}" not found in ShaderGraph.`, '', toolId);
  const def = SHADER_NODE_DEFS[node.type];
  const list = direction === 'out' ? def?.outputs : def?.inputs;
  const sock = (list || []).find((s) => s.id === socketId);
  if (!sock) {
    const validIds = (list || []).map((s) => s.id).join(', ');
    invalid(`Unknown ${direction}put socket "${socketId}" on node "${nodeId}" (${node.type}). Valid: ${validIds || 'none'}.`, toolId);
  }
  return { node, sock };
}

function normalizeAbortError(err, reqCtx, toolId) {
  if (err instanceof AgentError) return err;
  if (err?.name === 'AbortError' || reqCtx.execCtx?.signal?.aborted) {
    const reason = reqCtx.execCtx?.signal?.reason;
    if (reason instanceof AgentError) return reason;
    return new AgentError('E_CANCELLED', err?.message || 'Shader operation cancelled.', '', toolId);
  }
  return new AgentError('E_SHADER_OP', err?.message || String(err), '', toolId);
}

export function createShaderTools(ctx) {
  return {
    listNodeTypes(reqCtx) {
      reqCtx.assertActive();
      const nodeTypes = Object.entries(SHADER_NODE_DEFS).map(([type, def]) => ({
        type,
        label: def.label,
        category: def.category,
        inputs: def.inputs.map((s) => ({ id: s.id, label: s.label, type: s.type, defaultValue: s.defaultValue })),
        outputs: def.outputs.map((s) => ({ id: s.id, label: s.label, type: s.type })),
        defaults: structuredClone(def.defaults),
      }));
      return { count: nodeTypes.length, nodeTypes };
    },

    inspect(reqCtx, agentId, options = {}) {
      reqCtx.assertActive();
      const opts = requireObject(options, 'options', 'shader.inspect');
      const { material, slotIndex } = resolveMeshAndMaterial(ctx, agentId, opts.slotIndex, 'shader.inspect');
      const graph = getShaderGraphForMaterial(material);
      if (!graph) {
        return summarizeGraph(null, material, agentId, slotIndex, { bytecodeOps: 0, bytecodeConsts: 0 });
      }
      const prog = graph.compileToBytecode(() => -1);
      return summarizeGraph(graph, material, agentId, slotIndex, {
        bytecodeOps: prog.ops.length,
        bytecodeConsts: prog.consts.length,
      });
    },

    async create(reqCtx, agentId, options = {}) {
      assertWritable(reqCtx, 'shader.create');
      const opts = requireObject(options, 'options', 'shader.create');
      const { mesh, material, slotIndex } = resolveMeshAndMaterial(ctx, agentId, opts.slotIndex, 'shader.create');
      let graph;
      if (opts.graph !== undefined && opts.graph !== null) {
        if (typeof opts.graph !== 'object' || Array.isArray(opts.graph) || !Array.isArray(opts.graph.nodes)) {
          invalid('options.graph must be a ShaderGraph JSON object with a nodes array.', 'shader.create');
        }
        for (const n of opts.graph.nodes) {
          if (!n || typeof n !== 'object' || !SHADER_NODE_DEFS[n.type]) {
            invalid(`Unknown shader node type "${n?.type}".`, 'shader.create');
          }
        }
        graph = ShaderGraph.fromJSON(opts.graph);
      } else {
        graph = ShaderGraph.createDefault();
      }
      const forceRecompile = opts.forceRecompile !== false;
      return reqCtx.mutate('shader.create', () => {
        applyShaderGraphToMaterial(material, graph, { forceRecompile });
        ctx.changed();
        return summarizeGraph(graph, material, agentId, slotIndex);
      }, { txMode: 'shallow', targetObjects: [mesh] });
    },

    async addNode(reqCtx, agentId, type, options = {}) {
      assertWritable(reqCtx, 'shader.addNode');
      if (typeof type !== 'string' || !SHADER_NODE_DEFS[type]) {
        invalid(`Unknown shader node type "${type}". Valid: ${Object.keys(SHADER_NODE_DEFS).join(', ')}.`, 'shader.addNode');
      }
      const opts = requireObject(options, 'options', 'shader.addNode');
      const { mesh, material, slotIndex } = resolveMeshAndMaterial(ctx, agentId, opts.slotIndex, 'shader.addNode');
      const baseGraph = getShaderGraphForMaterial(material) || ShaderGraph.createDefault();
      const nextGraph = cloneGraph(baseGraph);
      const x = Number.isFinite(Number(opts.x)) ? Number(opts.x) : 120;
      const y = Number.isFinite(Number(opts.y)) ? Number(opts.y) : 120;
      const props = opts.props !== undefined ? requireObject(opts.props, 'props', 'shader.addNode') : {};
      const added = nextGraph.addNode(type, x, y, props);
      return reqCtx.mutate('shader.addNode', () => {
        applyShaderGraphToMaterial(material, nextGraph, { forceRecompile: true });
        ctx.changed();
        return summarizeGraph(nextGraph, material, agentId, slotIndex, { node: structuredClone(added) });
      }, { txMode: 'shallow', targetObjects: [mesh] });
    },

    async removeNode(reqCtx, agentId, nodeId, options = {}) {
      assertWritable(reqCtx, 'shader.removeNode');
      if (!nodeId || typeof nodeId !== 'string') invalid('nodeId must be a non-empty string.', 'shader.removeNode');
      const opts = requireObject(options, 'options', 'shader.removeNode');
      const { mesh, material, slotIndex } = resolveMeshAndMaterial(ctx, agentId, opts.slotIndex, 'shader.removeNode');
      const curGraph = requireGraph(material, agentId, slotIndex, 'shader.removeNode');
      const target = curGraph.nodes.get(nodeId);
      if (!target) throw new AgentError('E_NOT_FOUND', `Node "${nodeId}" not found.`, '', 'shader.removeNode');
      if (target.type === 'MaterialOutput') {
        invalid('Cannot remove MaterialOutput node from ShaderGraph.', 'shader.removeNode');
      }
      const nextGraph = cloneGraph(curGraph);
      nextGraph.removeNode(nodeId);
      return reqCtx.mutate('shader.removeNode', () => {
        applyShaderGraphToMaterial(material, nextGraph, { forceRecompile: true });
        ctx.changed();
        return summarizeGraph(nextGraph, material, agentId, slotIndex, { removedNodeId: nodeId });
      }, { txMode: 'shallow', targetObjects: [mesh] });
    },

    async updateNode(reqCtx, agentId, nodeId, props = {}, options = {}) {
      assertWritable(reqCtx, 'shader.updateNode');
      if (!nodeId || typeof nodeId !== 'string') invalid('nodeId must be a non-empty string.', 'shader.updateNode');
      const patch = requireObject(props, 'props', 'shader.updateNode');
      const opts = requireObject(options, 'options', 'shader.updateNode');
      const { mesh, material, slotIndex } = resolveMeshAndMaterial(ctx, agentId, opts.slotIndex, 'shader.updateNode');
      const curGraph = requireGraph(material, agentId, slotIndex, 'shader.updateNode');
      if (!curGraph.nodes.has(nodeId)) {
        throw new AgentError('E_NOT_FOUND', `Node "${nodeId}" not found.`, '', 'shader.updateNode');
      }
      const nextGraph = cloneGraph(curGraph);
      const prevTopo = nextGraph.topologyRevision;
      nextGraph.updateNodeProps(nodeId, patch);
      const topoChanged = nextGraph.topologyRevision !== prevTopo;
      return reqCtx.mutate('shader.updateNode', () => {
        applyShaderGraphToMaterial(material, nextGraph, { forceRecompile: topoChanged });
        ctx.changed();
        return summarizeGraph(nextGraph, material, agentId, slotIndex, {
          node: structuredClone(nextGraph.nodes.get(nodeId)),
          recompiled: topoChanged,
        });
      }, { txMode: 'shallow', targetObjects: [mesh] });
    },

    async connect(reqCtx, agentId, fromNode, fromSocket, toNode, toSocket, options = {}) {
      assertWritable(reqCtx, 'shader.connect');
      if (!fromNode || !fromSocket || !toNode || !toSocket) {
        invalid('connect requires fromNode, fromSocket, toNode, and toSocket.', 'shader.connect');
      }
      const opts = requireObject(options, 'options', 'shader.connect');
      const { mesh, material, slotIndex } = resolveMeshAndMaterial(ctx, agentId, opts.slotIndex, 'shader.connect');
      const curGraph = requireGraph(material, agentId, slotIndex, 'shader.connect');
      const nextGraph = cloneGraph(curGraph);
      validateSocket(nextGraph, fromNode, fromSocket, 'out', 'shader.connect');
      validateSocket(nextGraph, toNode, toSocket, 'in', 'shader.connect');
      if (fromNode === toNode || nextGraph.hasPath(toNode, fromNode)) {
        invalid(`Connecting "${fromNode}:${fromSocket}" -> "${toNode}:${toSocket}" would create a cycle in ShaderGraph.`, 'shader.connect');
      }
      const linked = nextGraph.connect(fromNode, fromSocket, toNode, toSocket);
      if (!linked) invalid('Failed to connect shader sockets.', 'shader.connect');
      const link = nextGraph.getInputLink(toNode, toSocket);
      return reqCtx.mutate('shader.connect', () => {
        applyShaderGraphToMaterial(material, nextGraph, { forceRecompile: true });
        ctx.changed();
        return summarizeGraph(nextGraph, material, agentId, slotIndex, { link });
      }, { txMode: 'shallow', targetObjects: [mesh] });
    },

    async disconnect(reqCtx, agentId, toNode, toSocket, options = {}) {
      assertWritable(reqCtx, 'shader.disconnect');
      if (!toNode || !toSocket) invalid('disconnect requires toNode and toSocket.', 'shader.disconnect');
      const opts = requireObject(options, 'options', 'shader.disconnect');
      const { mesh, material, slotIndex } = resolveMeshAndMaterial(ctx, agentId, opts.slotIndex, 'shader.disconnect');
      const curGraph = requireGraph(material, agentId, slotIndex, 'shader.disconnect');
      const nextGraph = cloneGraph(curGraph);
      validateSocket(nextGraph, toNode, toSocket, 'in', 'shader.disconnect');
      const beforeCount = nextGraph.links.length;
      nextGraph.disconnect(toNode, toSocket);
      const removed = beforeCount - nextGraph.links.length;
      return reqCtx.mutate('shader.disconnect', () => {
        applyShaderGraphToMaterial(material, nextGraph, { forceRecompile: true });
        ctx.changed();
        return summarizeGraph(nextGraph, material, agentId, slotIndex, { disconnectedCount: removed });
      }, { txMode: 'shallow', targetObjects: [mesh] });
    },

    async compile(reqCtx, agentId, options = {}) {
      assertWritable(reqCtx, 'shader.compile');
      const opts = requireObject(options, 'options', 'shader.compile');
      const { mesh, material, slotIndex } = resolveMeshAndMaterial(ctx, agentId, opts.slotIndex, 'shader.compile');
      const curGraph = requireGraph(material, agentId, slotIndex, 'shader.compile');
      const nextGraph = cloneGraph(curGraph);
      const prog = nextGraph.compileToBytecode(() => -1);
      return reqCtx.mutate('shader.compile', () => {
        const compiled = applyShaderGraphToMaterial(material, nextGraph, { forceRecompile: opts.forceRecompile !== false });
        ctx.changed();
        return summarizeGraph(nextGraph, material, agentId, slotIndex, {
          bytecodeOps: prog.ops.length,
          bytecodeConsts: prog.consts.length,
          uniformCount: compiled?.uniforms ? Object.keys(compiled.uniforms).length : 0,
          usesUv1: Boolean(compiled?.usesUv1),
        });
      }, { txMode: 'shallow', targetObjects: [mesh] });
    },

    async clear(reqCtx, agentId, options = {}) {
      assertWritable(reqCtx, 'shader.clear');
      const opts = requireObject(options, 'options', 'shader.clear');
      const { mesh, material, slotIndex } = resolveMeshAndMaterial(ctx, agentId, opts.slotIndex, 'shader.clear');
      return reqCtx.mutate('shader.clear', () => {
        const cleared = clearShaderGraphFromMaterial(material);
        ctx.changed();
        return summarizeGraph(null, material, agentId, slotIndex, { cleared });
      }, { txMode: 'shallow', targetObjects: [mesh] });
    },

    async bakeTextures(reqCtx, agentId, options = {}) {
      const applyToMaterial = !(options && typeof options === 'object' && !Array.isArray(options) && options.applyToMaterial === false);
      if (applyToMaterial) assertWritable(reqCtx, 'shader.bakeTextures');
      else reqCtx.assertActive();
      const opts = requireObject(options, 'options', 'shader.bakeTextures');

      const res = opts.resolution !== undefined ? opts.resolution : 256;
      if (typeof res !== 'number' || !Number.isInteger(res) || res < 16 || res > 2048) {
        invalid('resolution must be an integer between 16 and 2048.', 'shader.bakeTextures');
      }
      if (opts.forceJs !== undefined && typeof opts.forceJs !== 'boolean') {
        invalid('forceJs must be a boolean.', 'shader.bakeTextures');
      }
      const { mesh, material, slotIndex } = resolveMeshAndMaterial(ctx, agentId, opts.slotIndex, 'shader.bakeTextures');
      const graph = requireGraph(material, agentId, slotIndex, 'shader.bakeTextures');

      let baked;
      try {
        baked = await bakeShaderGraphTexturesAsync(THREE, material, graph, {
          res,
          forceJs: Boolean(opts.forceJs),
          signal: reqCtx.execCtx?.signal || null,
        });
      } catch (err) {
        throw normalizeAbortError(err, reqCtx, 'shader.bakeTextures');
      }
      if (!baked) {
        throw new AgentError('E_SHADER_OP', 'Failed to bake ShaderGraph textures.', '', 'shader.bakeTextures');
      }

      if (!applyToMaterial) {
        const summary = {
          agentId,
          slotIndex,
          resolution: baked.resolution,
          accelBackend: baked.accelBackend,
          applied: false,
          hasAlpha: baked.hasAlpha,
          hasEmissive: baked.hasEmissive,
          hasNormal: baked.hasNormal,
          emissiveIntensity: baked.emissiveIntensity,
          maps: {
            baseColor: Boolean(baked.map),
            roughness: Boolean(baked.roughnessMap),
            metalness: Boolean(baked.metalnessMap),
            emissive: Boolean(baked.emissiveMap),
            normal: Boolean(baked.normalMap),
          },
        };
        baked.textures.forEach((t) => t?.dispose?.());
        return summary;
      }

      let committed = false;
      try {
        reqCtx.assertActive();
        const result = await reqCtx.mutate('shader.bakeTextures', () => {
          material.map = baked.map;
          material.roughnessMap = baked.roughnessMap;
          material.metalnessMap = baked.metalnessMap;
          if (baked.emissiveMap) {
            material.emissiveMap = baked.emissiveMap;
            material.emissive?.setRGB?.(1, 1, 1);
            material.emissiveIntensity = baked.emissiveIntensity;
          }
          if (baked.normalMap) {
            material.normalMap = baked.normalMap;
          }
          if (baked.hasAlpha) {
            material.transparent = true;
          }
          material.needsUpdate = true;
          ctx.changed();
          return {
            agentId,
            slotIndex,
            resolution: baked.resolution,
            accelBackend: baked.accelBackend,
            applied: true,
            hasAlpha: baked.hasAlpha,
            hasEmissive: baked.hasEmissive,
            hasNormal: baked.hasNormal,
            emissiveIntensity: baked.emissiveIntensity,
            maps: {
              baseColor: Boolean(baked.map),
              roughness: Boolean(baked.roughnessMap),
              metalness: Boolean(baked.metalnessMap),
              emissive: Boolean(baked.emissiveMap),
              normal: Boolean(baked.normalMap),
            },
          };
        }, { txMode: 'shallow', targetObjects: [mesh] });
        committed = true;
        return result;
      } catch (err) {
        if (!committed) baked.textures.forEach((t) => t?.dispose?.());
        throw normalizeAbortError(err, reqCtx, 'shader.bakeTextures');
      }
    },
  };
}

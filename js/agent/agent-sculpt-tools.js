/**
 * @file agent-sculpt-tools.js
 * @description Canonical Agent sculpt & polypaint tool factory delegating to core geometry, SculptMode & Rust WASM.
 */
import * as THREE from 'three';
import { AgentError, assertArg } from './agent-core.js';
import { ensureBVH } from '../core/bvh-accelerator.js';
import {
  initMeshKernel,
  isMeshKernelReady,
  sculptStrokeBatchInWasm,
  subdivideMesh,
  voxelRemeshInWasm
} from '../core/mesh-kernel-bridge.js';
import { SculptCommand, SculptRemeshCommand, SCULPT_BRUSHES } from '../core/sculpt-mode.js';
import { shrinkwrapMesh } from '../core/geometry/pro-modifiers.js';
import { subdivideCatmullClark } from '../core/geometry/catmull-clark.js';
import {
  buildVertexNeighbors,
  taubinSmoothIndexed,
  removeMeshIslands,
  diagnoseGeometry
} from '../core/geometry/sculpt-mesh-diagnostics.js';
import {
  smoothstep,
  buildClayGeometry,
  buildClayGeometryFromBalls,
  SpatialVertexGrid
} from '../core/geometry/sculpt-clay-ops.js';
import { createPolypaintTools } from './agent-polypaint-tools.js';

export function createSculptTools(ctx) {
  const sm = ctx.sceneManager;
  const getSculptMode = () => ctx.app?.sculptMode || (typeof window !== 'undefined' ? window.sculptMode : null);
  const assertWritable = (toolId) => {
    if (ctx.execCtx?.readOnly) {
      throw new AgentError('E_PERMISSION', `readOnly context forbids ${toolId}.`, '', toolId);
    }
  };

  const syncSculptGeometryChange = (mesh) => {
    const geom = mesh?.geometry;
    if (!geom) return;
    geom.computeVertexNormals();
    geom.computeBoundingBox();
    geom.computeBoundingSphere();
    ensureBVH(mesh);
    const sculptMode = getSculptMode();
    if (sculptMode?.isActive && sculptMode.targetMesh === mesh) {
      sculptMode._buildSculptTopology(geom);
      const vertCount = geom.attributes.position?.count || 0;
      if (!mesh.userData) mesh.userData = {};
      if (!mesh.userData.sculptMask || mesh.userData.sculptMask.length !== vertCount) {
        mesh.userData.sculptMask = new Float32Array(vertCount);
      }
    }
    ctx.changed();
  };

  const spawnClayMesh = (geometry, opts = {}, extra = {}) => {
    const material = new THREE.MeshStandardMaterial({
      color: new THREE.Color(opts.color || '#d8d4cc'),
      roughness: Number.isFinite(Number(opts.roughness)) ? Number(opts.roughness) : 0.62,
      metalness: Number.isFinite(Number(opts.metalness)) ? Number(opts.metalness) : 0.04
    });
    const mesh = new THREE.Mesh(geometry, material);
    mesh.name = typeof opts.name === 'string' && opts.name.trim() ? opts.name.trim() : 'Clay_Sculpt';
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    sm.addObject(mesh, null, false, false);
    ctx.assignHierarchy(mesh);
    ensureBVH(mesh);
    sm.setSelection([mesh]);
    ctx.changed();

    return {
      agentId: ctx.ids.assign(mesh),
      name: mesh.name,
      verts: geometry.attributes.position.count,
      tris: Math.floor((geometry.index?.count ?? geometry.attributes.position.count) / 3),
      ...extra
    };
  };

  const sculpt = {
    enter: async (agentId) => {
      assertWritable('sculpt.enter');
      const mesh = ctx.mesh(agentId);
      const sculptMode = getSculptMode();
      if (!sculptMode) throw new AgentError('E_UNSUPPORTED', 'SculptMode is not initialized on this Studio session.');
      const wasmReady = await initMeshKernel();
      ctx.assertActive?.();
      const entered = sculptMode.enter(mesh);
      const geom = mesh.geometry;
      return {
        active: Boolean(entered && sculptMode.isActive),
        agentId: ctx.ids.assign(mesh),
        wasmReady: Boolean(wasmReady || isMeshKernelReady()),
        verts: geom.attributes.position?.count || 0,
        tris: Math.floor((geom.index?.count ?? geom.attributes.position?.count ?? 0) / 3)
      };
    },

    exit: () => {
      assertWritable('sculpt.exit');
      const sculptMode = getSculptMode();
      if (!sculptMode) return { active: false };
      sculptMode.exit();
      ctx.changed();
      return { active: Boolean(sculptMode.isActive) };
    },

    buildClay: async (primitives, options = {}) => {
      assertWritable('sculpt.buildClay');
      assertArg(options === undefined || options === null || (typeof options === 'object' && !Array.isArray(options)), 'options must be an object.');
      const t0 = performance.now();
      const opts = options || {};
      const geometry = buildClayGeometry(primitives, opts);
      let attached = false;
      const apply = () => {
        attached = true;
        return spawnClayMesh(geometry, opts, {
          primitivesCount: primitives.length,
          elapsedMs: Math.round(performance.now() - t0)
        });
      };
      try {
        return await (ctx.mutate ? ctx.mutate('Sculpt buildClay', apply, { txMode: 'shallow' }) : apply());
      } catch (err) {
        if (!attached) geometry.dispose?.();
        throw err;
      }
    },

    buildClayFromBalls: async (balls, options = {}) => {
      assertWritable('sculpt.buildClayFromBalls');
      assertArg(options === undefined || options === null || (typeof options === 'object' && !Array.isArray(options)), 'options must be an object.');
      const t0 = performance.now();
      const opts = options || {};
      const geometry = buildClayGeometryFromBalls(balls, opts);
      let attached = false;
      const apply = () => {
        attached = true;
        return spawnClayMesh(geometry, opts, {
          ballsCount: balls.length,
          elapsedMs: Math.round(performance.now() - t0)
        });
      };
      try {
        return await (ctx.mutate ? ctx.mutate('Sculpt buildClayFromBalls', apply, { txMode: 'shallow' }) : apply());
      } catch (err) {
        if (!attached) geometry.dispose?.();
        throw err;
      }
    },

    fuseMeshes: async (agentIds, options = {}) => {
      assertWritable('sculpt.fuseMeshes');
      assertArg(Array.isArray(agentIds) && agentIds.length >= 2 && agentIds.length <= 32, 'agentIds must be an array of 2..32 mesh IDs.');
      assertArg(options === undefined || options === null || (typeof options === 'object' && !Array.isArray(options)), 'options must be an object.');
      const t0 = performance.now();
      const opts = options || {};
      const meshes = agentIds.map((id) => ctx.mesh(id));

      const wasmReady = await initMeshKernel();
      ctx.assertActive?.();
      if (!wasmReady) throw new AgentError('E_UNSUPPORTED', 'Rust WASM mesh kernel is required for fuseMeshes.');

      // Merge world-space positions + indices
      let totalVerts = 0;
      let totalTris = 0;
      const parts = [];
      const minB = new THREE.Vector3(Infinity, Infinity, Infinity);
      const maxB = new THREE.Vector3(-Infinity, -Infinity, -Infinity);
      const vTmp = new THREE.Vector3();

      for (const m of meshes) {
        m.updateMatrixWorld(true);
        const g = m.geometry;
        const pAttr = g?.attributes?.position;
        if (!pAttr || pAttr.count < 3) continue;
        const vc = pAttr.count;
        const idx = g.index ? g.index.array : null;
        const tc = idx ? Math.floor(idx.length / 3) : Math.floor(vc / 3);
        parts.push({ m, pAttr, vc, idx, tc, vertOffset: totalVerts });
        totalVerts += vc;
        totalTris += tc;
      }
      assertArg(totalVerts >= 3 && totalTris >= 1, 'No valid geometry found in agentIds.');

      const mergedPos = new Float32Array(totalVerts * 3);
      const mergedIdx = new Uint32Array(totalTris * 3);
      let idxWrite = 0;
      for (const part of parts) {
        const mw = part.m.matrixWorld;
        const pa = part.pAttr;
        for (let i = 0; i < part.vc; i++) {
          vTmp.set(pa.getX(i), pa.getY(i), pa.getZ(i)).applyMatrix4(mw);
          const off = (part.vertOffset + i) * 3;
          mergedPos[off] = vTmp.x;
          mergedPos[off + 1] = vTmp.y;
          mergedPos[off + 2] = vTmp.z;
          minB.min(vTmp);
          maxB.max(vTmp);
        }
        if (part.idx) {
          for (let i = 0; i < part.tc * 3; i++) {
            mergedIdx[idxWrite++] = part.vertOffset + part.idx[i];
          }
        } else {
          for (let i = 0; i < part.tc * 3; i++) {
            mergedIdx[idxWrite++] = part.vertOffset + i;
          }
        }
      }

      const diag = minB.distanceTo(maxB) || 1.0;
      const voxelSize = Number.isFinite(Number(opts.voxelSize)) && Number(opts.voxelSize) > 0
        ? Number(opts.voxelSize)
        : Math.max(1e-4, diag * 0.018);

      const remeshed = voxelRemeshInWasm(mergedPos, mergedIdx, voxelSize);
      if (!remeshed || !remeshed.vertices || remeshed.vertices.length < 9) {
        throw new AgentError('E_INTERNAL', 'Rust WASM voxel remesh failed during mesh fusion.');
      }

      const smoothIters = Math.max(0, Math.min(12, Math.round(Number(opts.smoothIterations ?? 2))));
      if (smoothIters > 0) {
        taubinSmoothIndexed(remeshed.vertices, remeshed.indices, smoothIters);
      }

      let geom = new THREE.BufferGeometry();
      geom.setAttribute('position', new THREE.BufferAttribute(remeshed.vertices, 3));
      geom.setIndex(new THREE.BufferAttribute(remeshed.indices, 1));

      let islandsRemoved = 0;
      if (opts.removeIslands !== false) {
        const cleaned = removeMeshIslands(geom, {
          keepTopN: opts.keepTopN != null ? opts.keepTopN : Infinity,
          minVerts: Math.round(Number(opts.minIslandVerts ?? 16))
        });
        islandsRemoved = cleaned.islandsRemoved;
        if (cleaned.geometry !== geom) {
          geom.dispose();
          geom = cleaned.geometry;
        }
      }
      geom.computeVertexNormals();
      geom.computeBoundingBox();
      geom.computeBoundingSphere();

      let attached = false;
      const apply = () => {
        if (opts.keepOriginals === false) {
          for (const m of meshes) {
            sm.removeObject(m, false);
          }
        }
        attached = true;
        return spawnClayMesh(geom, { name: opts.name || 'Fused_Sculpt', ...opts }, {
          fusedCount: parts.length,
          voxelSize: Number(voxelSize.toFixed(5)),
          islandsRemoved,
          elapsedMs: Math.round(performance.now() - t0)
        });
      };
      try {
        return await (ctx.mutate ? ctx.mutate('Sculpt fuseMeshes', apply, { txMode: 'shallow' }) : apply());
      } catch (err) {
        if (!attached) geom.dispose?.();
        throw err;
      }
    },

    voxelRemesh: async (agentId, options = {}) => {
      assertWritable('sculpt.voxelRemesh');
      assertArg(options === undefined || options === null || (typeof options === 'object' && !Array.isArray(options)), 'options must be an object.');
      const mesh = ctx.mesh(agentId);
      const sculptMode = getSculptMode();
      if (!sculptMode) throw new AgentError('E_UNSUPPORTED', 'SculptMode is not initialized.');
      await initMeshKernel();
      ctx.assertActive?.();

      const wasActive = Boolean(sculptMode.isActive);
      const prevTarget = sculptMode.targetMesh;
      let okRemesh = false;
      try {
        if (!wasActive || prevTarget !== mesh) {
          sculptMode.enter(mesh);
        }
        const voxelSize = Number(options?.voxelSize ?? 0.06);
        okRemesh = sculptMode.voxelRemesh(voxelSize);
      } finally {
        if (!wasActive) {
          sculptMode.exit();
        } else if (prevTarget && prevTarget !== mesh) {
          sculptMode.enter(prevTarget);
        }
      }
      ctx.changed();

      const geom = mesh.geometry;
      return {
        ok: Boolean(okRemesh),
        agentId: ctx.ids.assign(mesh),
        verts: geom.attributes.position?.count || 0,
        tris: Math.floor((geom.index?.count ?? geom.attributes.position?.count ?? 0) / 3),
        voxelSize: sculptMode.voxelSize
      };
    },

    subdivide: async (agentId, options = {}) => {
      assertWritable('sculpt.subdivide');
      assertArg(options === undefined || options === null || (typeof options === 'object' && !Array.isArray(options)), 'options must be an object.');
      const mesh = ctx.mesh(agentId);
      const levels = Math.max(1, Math.min(2, Math.round(Number(options?.levels ?? 1))));
      const smooth = options?.smooth !== false;
      const wasmReady = await initMeshKernel();
      ctx.assertActive?.();
      const oldGeom = mesh.geometry;
      const oldMask = mesh.userData?.sculptMask ? new Float32Array(mesh.userData.sculptMask) : null;

      let curGeom = oldGeom;
      let wasmUsed = false;

      if (wasmReady && curGeom.index) {
        for (let lv = 0; lv < levels; lv++) {
          const posAttr = curGeom.attributes.position;
          const posArr = posAttr.array instanceof Float32Array ? posAttr.array : new Float32Array(posAttr.array);
          const idxArr = curGeom.index.array;
          const sub = subdivideMesh(posArr, idxArr, smooth);
          if (!sub || !sub.vertices || sub.vertices.length < 9) {
            wasmUsed = false;
            curGeom = oldGeom;
            break;
          }
          const nextG = new THREE.BufferGeometry();
          nextG.setAttribute('position', new THREE.BufferAttribute(sub.vertices, 3));
          nextG.setIndex(new THREE.BufferAttribute(sub.indices, 1));
          nextG.computeVertexNormals();
          if (curGeom !== oldGeom) curGeom.dispose();
          curGeom = nextG;
          wasmUsed = true;
        }
      }

      if (!wasmUsed) {
        curGeom = subdivideCatmullClark(oldGeom, {
          levels,
          subdivisionType: smooth ? 'catmull-clark' : 'simple',
          uvSmooth: true
        });
      }

      mesh.geometry = curGeom;
      const newMask = new Float32Array(curGeom.attributes.position.count);
      if (!mesh.userData) mesh.userData = {};
      mesh.userData.sculptMask = newMask;
      syncSculptGeometryChange(mesh);

      if (sm) {
        const cmd = new SculptRemeshCommand(mesh, oldGeom, curGeom, oldMask, newMask, () => syncSculptGeometryChange(mesh));
        cmd.description = 'Agent Sculpt Subdivide';
        sm.executeCommand(cmd);
      }

      return {
        agentId: ctx.ids.assign(mesh),
        verts: curGeom.attributes.position.count,
        tris: Math.floor((curGeom.index?.count ?? curGeom.attributes.position.count) / 3),
        levels,
        wasmUsed
      };
    },

    smoothMesh: (agentId, options = {}) => {
      assertWritable('sculpt.smoothMesh');
      assertArg(options === undefined || options === null || (typeof options === 'object' && !Array.isArray(options)), 'options must be an object.');
      const t0 = performance.now();
      const mesh = ctx.mesh(agentId);
      const geom = mesh.geometry;
      const posAttr = geom?.attributes?.position;
      if (!posAttr) throw new AgentError('E_NOT_FOUND', 'Mesh has no position attribute.');
      if (!geom.index) throw new AgentError('E_INVALID_ARG', 'smoothMesh requires indexed geometry.');

      const opts = options || {};
      const iterations = Math.max(1, Math.min(20, Math.round(Number(opts.iterations ?? 3))));
      const lambda = Number.isFinite(Number(opts.lambda)) ? Number(opts.lambda) : 0.45;
      const mu = Number.isFinite(Number(opts.mu)) ? Number(opts.mu) : -0.47;

      const posArr = posAttr.array instanceof Float32Array ? posAttr.array : new Float32Array(posAttr.array);
      const oldPositions = new Float32Array(posArr);
      const vertCount = posAttr.count;

      let weights = null;
      let subset = null;
      if (opts.region && typeof opts.region === 'object') {
        const c = opts.region.center;
        const r = opts.region.radii;
        assertArg(Array.isArray(c) && c.length >= 3 && c.every(Number.isFinite), 'region.center must be [x,y,z].');
        assertArg(Array.isArray(r) && r.length >= 3 && r.every((v) => Number.isFinite(v) && v > 0), 'region.radii must be positive [rx,ry,rz].');
        const symX = Boolean(opts.region.symmetryX);
        weights = new Float32Array(vertCount);
        subset = [];
        for (let i = 0; i < vertCount; i++) {
          const vx = posArr[i * 3], vy = posArr[i * 3 + 1], vz = posArr[i * 3 + 2];
          let d = Math.hypot((vx - c[0]) / r[0], (vy - c[1]) / r[1], (vz - c[2]) / r[2]);
          if (symX && Math.abs(c[0]) > 1e-4) {
            const dSym = Math.hypot((vx + c[0]) / r[0], (vy - c[1]) / r[1], (vz - c[2]) / r[2]);
            if (dSym < d) d = dSym;
          }
          if (d < 1.0) {
            weights[i] = smoothstep(1.0, 0.25, d);
            subset.push(i);
          }
        }
      }

      taubinSmoothIndexed(posArr, geom.index.array, iterations, lambda, mu, weights, subset);

      if (!(posAttr.array instanceof Float32Array)) posAttr.array.set(posArr);
      posAttr.needsUpdate = true;
      syncSculptGeometryChange(mesh);

      if (sm && opts.recordUndo !== false) {
        const cmd = new SculptCommand(mesh, oldPositions, posArr, () => syncSculptGeometryChange(mesh));
        cmd.description = 'Agent Taubin Smooth';
        sm.executeCommand(cmd);
      }

      return {
        agentId: ctx.ids.assign(mesh),
        iterations,
        verticesAffected: subset ? subset.length : vertCount,
        elapsedMs: Math.round(performance.now() - t0)
      };
    },

    removeIslands: (agentId, options = {}) => {
      assertWritable('sculpt.removeIslands');
      assertArg(options === undefined || options === null || (typeof options === 'object' && !Array.isArray(options)), 'options must be an object.');
      const mesh = ctx.mesh(agentId);
      const opts = options || {};
      const keepTopN = opts.keepTopN != null ? Math.max(1, Math.round(Number(opts.keepTopN))) : 1;
      const minVerts = Math.max(1, Math.round(Number(opts.minVerts ?? 24)));
      const oldGeom = mesh.geometry;
      const oldMask = mesh.userData?.sculptMask ? new Float32Array(mesh.userData.sculptMask) : null;

      const res = removeMeshIslands(oldGeom, { keepTopN, minVerts });
      if (res.islandsRemoved > 0 && res.geometry !== oldGeom) {
        mesh.geometry = res.geometry;
        const newMask = new Float32Array(res.afterVerts);
        if (!mesh.userData) mesh.userData = {};
        mesh.userData.sculptMask = newMask;
        syncSculptGeometryChange(mesh);
        if (sm && opts.recordUndo !== false) {
          const cmd = new SculptRemeshCommand(mesh, oldGeom, res.geometry, oldMask, newMask, () => syncSculptGeometryChange(mesh));
          cmd.description = 'Agent Remove Floating Islands';
          sm.executeCommand(cmd);
        }
      }

      return {
        agentId: ctx.ids.assign(mesh),
        beforeVerts: res.beforeVerts,
        afterVerts: res.afterVerts,
        componentsFound: res.componentsFound,
        keptComponents: res.keptComponents,
        islandsRemoved: res.islandsRemoved
      };
    },

    diagnose: (agentId) => {
      const mesh = ctx.mesh(agentId);
      return {
        agentId: ctx.ids.assign(mesh),
        name: mesh.name,
        ...diagnoseGeometry(mesh.geometry)
      };
    },

    strokeBatch: async (agentId, strokes, options = {}) => {
      assertWritable('sculpt.strokeBatch');
      assertArg(Array.isArray(strokes), 'strokes must be an array.');
      assertArg(strokes.length <= 10000, 'strokes batch cannot exceed 10,000 entries.');
      const t0 = performance.now();
      const mesh = ctx.mesh(agentId);
      const geom = mesh.geometry;
      const posAttr = geom?.attributes?.position;
      if (!posAttr) throw new AgentError('E_NOT_FOUND', 'Mesh has no position attribute.');

      const wasmReady = await initMeshKernel();
      ctx.assertActive?.();
      if (!geom.attributes.normal) geom.computeVertexNormals();
      const normAttr = geom.attributes.normal;
      const posArr = posAttr.array instanceof Float32Array ? posAttr.array : new Float32Array(posAttr.array);
      const normArr = normAttr?.array instanceof Float32Array ? normAttr.array : null;
      const oldPositions = new Float32Array(posArr);

      let maxRadius = 0.05;
      for (const s of strokes) {
        const r = Number(s?.radius ?? 0.2);
        if (Number.isFinite(r) && r > maxRadius) maxRadius = r;
      }
      const grid = new SpatialVertexGrid(posArr, maxRadius);
      const getCandidates = (s) => {
        const c = s.center || s.point || [0, 0, 0];
        const cx = Array.isArray(c) ? c[0] : (c.x || 0);
        const cy = Array.isArray(c) ? c[1] : (c.y || 0);
        const cz = Array.isArray(c) ? c[2] : (c.z || 0);
        return grid.querySphere(cx, cy, cz, Number(s.radius ?? 0.2));
      };

      let applied = 0;
      let modifiedVerts = 0;
      let wasmUsed = false;
      const sculptMode = getSculptMode();

      if (wasmReady) {
        const batchRes = sculptStrokeBatchInWasm({
          positions: posArr,
          normals: normArr,
          mask: mesh.userData?.sculptMask || null,
          strokes,
          getCandidates
        });
        if (batchRes) {
          applied = batchRes.applied;
          modifiedVerts = batchRes.modifiedVerts;
          wasmUsed = true;
        }
      }

      if (!wasmUsed && sculptMode?._evalBrushJS) {
        for (const s of strokes) {
          const brush = SCULPT_BRUSHES.includes(s?.brush) ? s.brush : 'draw';
          const c = s.center || s.point || [0, 0, 0];
          const n = s.normal || [0, 1, 0];
          const d = s.delta || [0, 0, 0];
          const mod = sculptMode._evalBrushJS({
            positions: posArr,
            normals: normArr,
            mask: mesh.userData?.sculptMask || null,
            basePositions: null,
            candidates: getCandidates(s),
            brush,
            center: Array.isArray(c) ? c : [c.x || 0, c.y || 0, c.z || 0],
            normal: Array.isArray(n) ? n : [n.x || 0, n.y || 0, n.z || 0],
            delta: Array.isArray(d) ? d : [d.x || 0, d.y || 0, d.z || 0],
            radius: Number(s.radius ?? 0.2),
            strength: Number(s.strength ?? 0.5),
            dir: s.dir != null ? Number(s.dir) : (s.invert ? -1.0 : 1.0)
          });
          if (mod > 0) {
            applied++;
            modifiedVerts += mod;
          }
        }
      }

      if (!(posAttr.array instanceof Float32Array)) {
        posAttr.array.set(posArr);
      }
      posAttr.needsUpdate = true;
      syncSculptGeometryChange(mesh);

      if (sm && options?.recordUndo !== false && modifiedVerts > 0) {
        const cmd = new SculptCommand(mesh, oldPositions, posArr, () => syncSculptGeometryChange(mesh));
        cmd.description = 'Agent Sculpt Stroke Batch';
        sm.executeCommand(cmd);
      }

      return {
        agentId: ctx.ids.assign(mesh),
        applied,
        modifiedVerts,
        wasmUsed,
        elapsedMs: Math.round(performance.now() - t0)
      };
    },

    strokePaths: async (agentId, paths, options = {}) => {
      assertWritable('sculpt.strokePaths');
      assertArg(Array.isArray(paths), 'paths must be an array.');
      assertArg(paths.length <= 500, 'paths cannot exceed 500 entries per call.');
      const t0 = performance.now();
      const mesh = ctx.mesh(agentId);
      const geom = mesh.geometry;
      const posAttr = geom?.attributes?.position;
      if (!posAttr) throw new AgentError('E_NOT_FOUND', 'Mesh has no position attribute.');

      const wasmReady = await initMeshKernel();
      ctx.assertActive?.();
      if (!geom.attributes.normal) geom.computeVertexNormals();
      const normAttr = geom.attributes.normal;
      const posArr = posAttr.array instanceof Float32Array ? posAttr.array : new Float32Array(posAttr.array);
      const normArr = normAttr.array instanceof Float32Array ? normAttr.array : new Float32Array(normAttr.array);
      const oldPositions = new Float32Array(posArr);

      let maxRadius = 0.06;
      for (const p of paths) {
        const r0 = Number(p?.radius ?? 0.06);
        const r1 = Number(p?.radiusEnd ?? r0);
        if (Number.isFinite(r0) && r0 > maxRadius) maxRadius = r0;
        if (Number.isFinite(r1) && r1 > maxRadius) maxRadius = r1;
      }

      const defaultSymX = Boolean(options?.symmetryX);
      const relaxStrength = Math.max(0, Math.min(0.5, Number(options?.relaxStrength ?? 0)));

      const grid = new SpatialVertexGrid(posArr, Math.max(0.03, maxRadius));
      const findNearestSurface = (px, py, pz, searchR) => {
        let cands = grid.querySphere(px, py, pz, searchR);
        if (!cands.length) cands = grid.querySphere(px, py, pz, searchR * 2.5);
        if (!cands.length) return null;
        let bestVi = cands[0];
        let bestD2 = Infinity;
        for (let i = 0; i < cands.length; i++) {
          const vi = cands[i];
          const i3 = vi * 3;
          const dx = posArr[i3] - px;
          const dy = posArr[i3 + 1] - py;
          const dz = posArr[i3 + 2] - pz;
          const d2 = dx * dx + dy * dy + dz * dz;
          if (d2 < bestD2) {
            bestD2 = d2;
            bestVi = vi;
          }
        }
        const b3 = bestVi * 3;
        return {
          point: [posArr[b3], posArr[b3 + 1], posArr[b3 + 2]],
          normal: [normArr[b3], normArr[b3 + 1], normArr[b3 + 2]]
        };
      };

      const dabs = [];
      for (let pi = 0; pi < paths.length; pi++) {
        const p = paths[pi];
        if (!p || !Array.isArray(p.points) || p.points.length === 0) continue;
        const brush = SCULPT_BRUSHES.includes(p.brush) ? p.brush : 'draw';
        const rStart = Math.max(0.004, Number(p.radius ?? 0.06));
        const rEnd = p.radiusEnd != null && Number.isFinite(Number(p.radiusEnd))
          ? Math.max(0.004, Number(p.radiusEnd))
          : rStart;
        const baseStrength = Math.max(0.01, Math.min(1.0, Number(p.strength ?? 0.45)));
        const dir = p.invert ? -1.0 : 1.0;
        const symX = p.symmetryX !== undefined ? Boolean(p.symmetryX) : defaultSymX;
        const spacing = Math.max(0.12, Math.min(1.2, Number(p.spacing ?? 0.28)));
        const snap = p.snapToSurface !== false;
        const taper = p.taper !== false;
        const pullScale = Number.isFinite(Number(p.pullScale)) ? Number(p.pullScale) : 1.0;

        const pts = p.points;
        const cumLen = [0];
        for (let i = 1; i < pts.length; i++) {
          const d = Math.hypot(
            pts[i][0] - pts[i - 1][0],
            pts[i][1] - pts[i - 1][1],
            pts[i][2] - pts[i - 1][2]
          );
          cumLen.push(cumLen[i - 1] + d);
        }
        const totalLen = cumLen[cumLen.length - 1];
        const avgR = 0.5 * (rStart + rEnd);
        const stepLen = Math.max(0.005, avgR * spacing);
        const sampleCount = totalLen < 1e-5 ? 1 : Math.max(2, Math.min(160, Math.ceil(totalLen / stepLen) + 1));

        for (let si = 0; si < sampleCount; si++) {
          const t = sampleCount === 1 ? 0.5 : si / (sampleCount - 1);
          const targetS = t * totalLen;
          let seg = 0;
          while (seg < cumLen.length - 2 && cumLen[seg + 1] < targetS) seg++;
          const segLen = Math.max(1e-6, cumLen[seg + 1] - cumLen[seg]);
          const lt = pts.length === 1 ? 0 : Math.max(0, Math.min(1, (targetS - cumLen[seg]) / segLen));

          const pA = pts[seg];
          const pB = pts[Math.min(pts.length - 1, seg + 1)];
          const px = pA[0] + (pB[0] - pA[0]) * lt;
          const py = pA[1] + (pB[1] - pA[1]) * lt;
          const pz = pA[2] + (pB[2] - pA[2]) * lt;

          let tx = pB[0] - pA[0];
          let ty = pB[1] - pA[1];
          let tz = pB[2] - pA[2];
          const tLen = Math.hypot(tx, ty, tz);
          if (tLen > 1e-6) {
            tx /= tLen; ty /= tLen; tz /= tLen;
          }

          const localR = rStart + (rEnd - rStart) * t;
          const env = taper ? (0.35 + 0.65 * Math.sin(Math.PI * t)) : 1.0;
          const localStr = Math.max(0.02, Math.min(1.0, baseStrength * env));

          let cx = px, cy = py, cz = pz;
          let nx = 0, ny = 0, nz = 1;
          if (snap) {
            const hit = findNearestSurface(px, py, pz, Math.max(localR * 1.4, 0.08));
            if (hit) {
              [cx, cy, cz] = hit.point;
              [nx, ny, nz] = hit.normal;
            }
          } else {
            const l = Math.hypot(px, py, pz) || 1;
            nx = px / l; ny = py / l; nz = pz / l;
          }

          const delta = Array.isArray(p.pullDir) && p.pullDir.length >= 3
            ? [Number(p.pullDir[0]) * localR * localStr, Number(p.pullDir[1]) * localR * localStr, Number(p.pullDir[2]) * localR * localStr]
            : (brush === 'grab' || brush === 'snake_hook')
              ? [tx * localR * localStr * 0.55 * pullScale, ty * localR * localStr * 0.55 * pullScale, tz * localR * localStr * 0.55 * pullScale]
              : [0, 0, 0];

          dabs.push({ brush, center: [cx, cy, cz], normal: [nx, ny, nz], delta, radius: localR, strength: localStr, dir });
          if (symX && Math.abs(cx) > localR * 0.15) {
            dabs.push({
              brush,
              center: [-cx, cy, cz],
              normal: [-nx, ny, nz],
              delta: [-delta[0], delta[1], delta[2]],
              radius: localR,
              strength: localStr,
              dir
            });
          }
          if (dabs.length >= 24000) break;
        }
        if (dabs.length >= 24000) break;
      }

      const touchedSet = relaxStrength > 0 ? new Set() : null;
      const getCandidates = (s) => {
        const cands = grid.querySphere(s.center[0], s.center[1], s.center[2], s.radius);
        if (touchedSet) {
          for (let k = 0; k < cands.length; k++) touchedSet.add(cands[k]);
        }
        return cands;
      };
      let applied = 0;
      let modifiedVerts = 0;
      let wasmUsed = false;
      const sculptMode = getSculptMode();

      if (wasmReady && dabs.length > 0) {
        const batchRes = sculptStrokeBatchInWasm({
          positions: posArr,
          normals: normArr,
          mask: mesh.userData?.sculptMask || null,
          strokes: dabs,
          getCandidates
        });
        if (batchRes) {
          applied = batchRes.applied;
          modifiedVerts = batchRes.modifiedVerts;
          wasmUsed = true;
        }
      } else if (sculptMode?._evalBrushJS && dabs.length > 0) {
        for (const s of dabs) {
          const mod = sculptMode._evalBrushJS({
            positions: posArr,
            normals: normArr,
            mask: mesh.userData?.sculptMask || null,
            basePositions: null,
            candidates: getCandidates(s),
            brush: s.brush,
            center: s.center,
            normal: s.normal,
            delta: s.delta,
            radius: s.radius,
            strength: s.strength,
            dir: s.dir
          });
          if (mod > 0) {
            applied++;
            modifiedVerts += mod;
          }
        }
      }

      if (relaxStrength > 0 && touchedSet && touchedSet.size > 0 && geom.index) {
        taubinSmoothIndexed(
          posArr,
          geom.index.array,
          2,
          relaxStrength,
          -relaxStrength * 1.04,
          null,
          Array.from(touchedSet)
        );
      }

      if (!(posAttr.array instanceof Float32Array)) {
        posAttr.array.set(posArr);
      }
      posAttr.needsUpdate = true;
      syncSculptGeometryChange(mesh);

      if (sm && options?.recordUndo !== false && modifiedVerts > 0) {
        const cmd = new SculptCommand(mesh, oldPositions, posArr, () => syncSculptGeometryChange(mesh));
        cmd.description = 'Agent Sculpt Stroke Paths';
        sm.executeCommand(cmd);
      }

      return {
        agentId: ctx.ids.assign(mesh),
        pathsCount: paths.length,
        dabsExecuted: applied,
        modifiedVerts,
        wasmUsed,
        elapsedMs: Math.round(performance.now() - t0)
      };
    },

    guidedPass: async (agentId, targetId, options = {}) => {
      assertWritable('sculpt.guidedPass');
      assertArg(options === undefined || options === null || (typeof options === 'object' && !Array.isArray(options)), 'options must be an object.');
      const t0 = performance.now();
      const srcMesh = ctx.mesh(agentId);
      const tgtMesh = ctx.mesh(targetId);
      const srcGeom = srcMesh.geometry;
      const tgtGeom = tgtMesh.geometry;
      const posAttr = srcGeom.attributes.position;
      if (!posAttr) throw new AgentError('E_NOT_FOUND', 'Source mesh has no positions.');

      const opts = options || {};
      const brush = SCULPT_BRUSHES.includes(opts.brush) ? opts.brush : 'draw';
      const radius = Math.max(0.005, Math.min(2.0, Number(opts.radius ?? 0.07)));
      const strength = Math.max(0.01, Math.min(1.0, Number(opts.strength ?? 0.35)));
      const passes = Math.max(1, Math.min(10, Math.round(Number(opts.passes ?? 2))));
      const maxStrokesPerPass = Math.max(16, Math.min(8000, Math.round(Number(opts.maxStrokesPerPass ?? 1800))));
      const errorThreshold = Math.max(1e-5, Number(opts.errorThreshold ?? 0.002));

      const wasmReady = await initMeshKernel();
      ctx.assertActive?.();
      const bvh = ensureBVH(tgtMesh);
      srcMesh.updateMatrixWorld(true);
      tgtMesh.updateMatrixWorld(true);

      const mSrcToTgt = new THREE.Matrix4().copy(tgtMesh.matrixWorld).invert().multiply(srcMesh.matrixWorld);
      const mTgtToSrc = new THREE.Matrix4().copy(mSrcToTgt).invert();

      if (!srcGeom.attributes.normal) srcGeom.computeVertexNormals();
      const posArr = posAttr.array instanceof Float32Array ? posAttr.array : new Float32Array(posAttr.array);
      const oldPositions = new Float32Array(posArr);
      const vertCount = (posArr.length / 3) | 0;

      const neighbors = (brush === 'smooth' || brush === 'crease')
        ? buildVertexNeighbors(vertCount, srcGeom.index ? srcGeom.index.array : null)
        : null;

      const ptTmp = new THREE.Vector3();
      const hitTmp = { point: new THREE.Vector3(), distance: 0, faceIndex: 0 };
      const tgtPtSrc = new THREE.Vector3();

      const measureMeanError = () => {
        let sum = 0;
        const stepSample = Math.max(1, Math.floor(vertCount / 4000));
        let cnt = 0;
        for (let i = 0; i < vertCount; i += stepSample) {
          ptTmp.set(posArr[i * 3], posArr[i * 3 + 1], posArr[i * 3 + 2]).applyMatrix4(mSrcToTgt);
          const hit = bvh.closestPointToPoint(ptTmp, hitTmp);
          if (hit) {
            tgtPtSrc.copy(hit.point).applyMatrix4(mTgtToSrc);
            sum += Math.hypot(tgtPtSrc.x - posArr[i * 3], tgtPtSrc.y - posArr[i * 3 + 1], tgtPtSrc.z - posArr[i * 3 + 2]);
            cnt++;
          }
        }
        return cnt > 0 ? sum / cnt : 0;
      };

      const meanErrorBefore = measureMeanError();
      const signedErrors = new Float32Array(vertCount);
      const driftVecs = new Float32Array(vertCount * 3);
      const roughnessScores = (brush === 'smooth' || brush === 'crease') ? new Float32Array(vertCount) : null;

      let totalStrokes = 0;
      let totalModifiedVerts = 0;
      let wasmUsed = false;
      const sculptMode = getSculptMode();

      const strideCell = Math.max(0.004, radius * 0.42);
      const invStride = 1.0 / strideCell;

      for (let passIdx = 0; passIdx < passes; passIdx++) {
        srcGeom.computeVertexNormals();
        const normAttr = srcGeom.attributes.normal;
        const normArr = normAttr.array instanceof Float32Array ? normAttr.array : new Float32Array(normAttr.array);

        for (let i = 0; i < vertCount; i++) {
          const vx = posArr[i * 3];
          const vy = posArr[i * 3 + 1];
          const vz = posArr[i * 3 + 2];
          ptTmp.set(vx, vy, vz).applyMatrix4(mSrcToTgt);
          const hit = bvh.closestPointToPoint(ptTmp, hitTmp);
          if (!hit) {
            signedErrors[i] = 0;
            driftVecs[i * 3] = 0;
            driftVecs[i * 3 + 1] = 0;
            driftVecs[i * 3 + 2] = 0;
            continue;
          }
          tgtPtSrc.copy(hit.point).applyMatrix4(mTgtToSrc);
          const dx = tgtPtSrc.x - vx;
          const dy = tgtPtSrc.y - vy;
          const dz = tgtPtSrc.z - vz;

          const nx = normArr[i * 3];
          const ny = normArr[i * 3 + 1];
          const nz = normArr[i * 3 + 2];
          const err = dx * nx + dy * ny + dz * nz;
          signedErrors[i] = err;

          driftVecs[i * 3] = dx - err * nx;
          driftVecs[i * 3 + 1] = dy - err * ny;
          driftVecs[i * 3 + 2] = dz - err * nz;
        }

        const candidatesIdx = [];
        if (roughnessScores && neighbors) {
          for (let i = 0; i < vertCount; i++) {
            const nbrs = neighbors[i];
            if (!nbrs.length) {
              roughnessScores[i] = 0;
              continue;
            }
            if (brush === 'smooth') {
              let sx = 0, sy = 0, sz = 0;
              for (let k = 0; k < nbrs.length; k++) {
                const j = nbrs[k] * 3;
                sx += posArr[j]; sy += posArr[j + 1]; sz += posArr[j + 2];
              }
              const inv = 1.0 / nbrs.length;
              const ldx = sx * inv - posArr[i * 3];
              const ldy = sy * inv - posArr[i * 3 + 1];
              const ldz = sz * inv - posArr[i * 3 + 2];
              roughnessScores[i] = Math.hypot(ldx, ldy, ldz);
            } else {
              let maxDiff = 0;
              const e0 = signedErrors[i];
              for (let k = 0; k < nbrs.length; k++) {
                const d = Math.abs(signedErrors[nbrs[k]] - e0);
                if (d > maxDiff) maxDiff = d;
              }
              roughnessScores[i] = maxDiff + Math.abs(e0) * 0.5;
            }
          }
        }

        for (let i = 0; i < vertCount; i++) {
          let score = 0;
          if (brush === 'smooth') {
            score = roughnessScores ? roughnessScores[i] : Math.abs(signedErrors[i]);
            if (score > errorThreshold * 0.25) candidatesIdx.push([score, i]);
          } else if (brush === 'grab') {
            const dLen = Math.hypot(driftVecs[i * 3], driftVecs[i * 3 + 1], driftVecs[i * 3 + 2]);
            const totalLen = Math.hypot(
              driftVecs[i * 3] + signedErrors[i] * normArr[i * 3],
              driftVecs[i * 3 + 1] + signedErrors[i] * normArr[i * 3 + 1],
              driftVecs[i * 3 + 2] + signedErrors[i] * normArr[i * 3 + 2]
            );
            score = Math.max(dLen, totalLen * 0.7);
            if (score > errorThreshold) candidatesIdx.push([score, i]);
          } else if (brush === 'crease') {
            score = roughnessScores ? roughnessScores[i] : Math.abs(signedErrors[i]);
            if (Math.abs(signedErrors[i]) > errorThreshold && score > errorThreshold * 0.6) {
              candidatesIdx.push([score, i]);
            }
          } else {
            score = Math.abs(signedErrors[i]);
            if (score > errorThreshold) candidatesIdx.push([score, i]);
          }
        }

        if (!candidatesIdx.length) break;
        candidatesIdx.sort((a, b) => b[0] - a[0]);

        const occupied = new Set();
        const strokes = [];
        for (let k = 0; k < candidatesIdx.length && strokes.length < maxStrokesPerPass; k++) {
          const vi = candidatesIdx[k][1];
          const px = posArr[vi * 3];
          const py = posArr[vi * 3 + 1];
          const pz = posArr[vi * 3 + 2];
          const cellKey = `${Math.floor(px * invStride)},${Math.floor(py * invStride)},${Math.floor(pz * invStride)}`;
          if (occupied.has(cellKey)) continue;
          occupied.add(cellKey);

          const nx = normArr[vi * 3];
          const ny = normArr[vi * 3 + 1];
          const nz = normArr[vi * 3 + 2];
          const err = signedErrors[vi];

          if (brush === 'grab') {
            const gx = driftVecs[vi * 3] + err * nx * 0.65;
            const gy = driftVecs[vi * 3 + 1] + err * ny * 0.65;
            const gz = driftVecs[vi * 3 + 2] + err * nz * 0.65;
            const gain = Math.min(1.0, strength);
            strokes.push({
              brush: 'grab',
              center: [px, py, pz],
              normal: [nx, ny, nz],
              delta: [gx * gain, gy * gain, gz * gain],
              radius,
              strength,
              dir: 1.0
            });
          } else if (brush === 'smooth') {
            strokes.push({
              brush: 'smooth',
              center: [px, py, pz],
              normal: [nx, ny, nz],
              delta: [0, 0, 0],
              radius,
              strength,
              dir: 1.0
            });
          } else {
            const absErr = Math.abs(err);
            const denom = Math.max(radius * 0.15, 0.004);
            const calStrength = Math.max(0.05, Math.min(strength, absErr / denom));
            strokes.push({
              brush,
              center: [px, py, pz],
              normal: [nx, ny, nz],
              delta: [0, 0, 0],
              radius,
              strength: calStrength,
              dir: err >= 0 ? 1.0 : -1.0
            });
          }
        }

        if (!strokes.length) break;

        const grid = new SpatialVertexGrid(posArr, radius);
        const getCandidates = (s) => grid.querySphere(s.center[0], s.center[1], s.center[2], s.radius);

        if (wasmReady) {
          const batchRes = sculptStrokeBatchInWasm({
            positions: posArr,
            normals: normArr,
            mask: srcMesh.userData?.sculptMask || null,
            strokes,
            getCandidates
          });
          if (batchRes) {
            totalStrokes += batchRes.applied;
            totalModifiedVerts += batchRes.modifiedVerts;
            wasmUsed = true;
          }
        } else if (sculptMode?._evalBrushJS) {
          for (const s of strokes) {
            const mod = sculptMode._evalBrushJS({
              positions: posArr,
              normals: normArr,
              mask: srcMesh.userData?.sculptMask || null,
              basePositions: null,
              candidates: getCandidates(s),
              brush: s.brush,
              center: s.center,
              normal: s.normal,
              delta: s.delta,
              radius: s.radius,
              strength: s.strength,
              dir: s.dir
            });
            if (mod > 0) {
              totalStrokes++;
              totalModifiedVerts += mod;
            }
          }
        }
      }

      if (!(posAttr.array instanceof Float32Array)) {
        posAttr.array.set(posArr);
      }
      posAttr.needsUpdate = true;
      syncSculptGeometryChange(srcMesh);

      if (sm && totalModifiedVerts > 0) {
        const cmd = new SculptCommand(srcMesh, oldPositions, posArr, () => syncSculptGeometryChange(srcMesh));
        cmd.description = `Agent Guided Sculpt (${brush})`;
        sm.executeCommand(cmd);
      }

      const meanErrorAfter = measureMeanError();
      return {
        agentId: ctx.ids.assign(srcMesh),
        targetId: ctx.ids.assign(tgtMesh),
        brush,
        radius,
        passes,
        strokesExecuted: totalStrokes,
        modifiedVerts: totalModifiedVerts,
        meanErrorBefore: Number(meanErrorBefore.toFixed(5)),
        meanErrorAfter: Number(meanErrorAfter.toFixed(5)),
        wasmUsed,
        elapsedMs: Math.round(performance.now() - t0)
      };
    },

    shrinkwrap: async (sourceId, targetId, options = {}) => {
      assertWritable('sculpt.shrinkwrap');
      assertArg(options === undefined || options === null || (typeof options === 'object' && !Array.isArray(options)), 'options must be an object.');
      const srcMesh = ctx.mesh(sourceId);
      const tgtMesh = ctx.mesh(targetId);
      const opts = options || {};
      const mode = String(opts.mode || 'nearest_surface');
      const offset = Number(opts.offset ?? 0);
      const mix = Math.max(0, Math.min(1, Number(opts.mix ?? 1.0)));

      srcMesh.updateMatrixWorld(true);
      tgtMesh.updateMatrixWorld(true);
      const rel = new THREE.Matrix4().copy(srcMesh.matrixWorld).invert().multiply(tgtMesh.matrixWorld);

      const oldGeom = srcMesh.geometry;
      const oldPos = new Float32Array(oldGeom.attributes.position.array);

      const wrapped = shrinkwrapMesh(oldGeom, {
        targetGeometry: tgtMesh.geometry,
        mode,
        offset,
        _relativeMatrix: Array.from(rel.elements)
      });

      const wrappedPos = wrapped.attributes.position.array;
      if (mix < 1.0 && wrappedPos.length === oldPos.length) {
        for (let i = 0; i < wrappedPos.length; i++) {
          wrappedPos[i] = oldPos[i] + (wrappedPos[i] - oldPos[i]) * mix;
        }
      }

      if (wrappedPos.length === oldGeom.attributes.position.array.length) {
        oldGeom.attributes.position.array.set(wrappedPos);
        oldGeom.attributes.position.needsUpdate = true;
        wrapped.dispose();
        syncSculptGeometryChange(srcMesh);
        if (sm) {
          const cmd = new SculptCommand(srcMesh, oldPos, new Float32Array(oldGeom.attributes.position.array), () => syncSculptGeometryChange(srcMesh));
          cmd.description = 'Agent Shrinkwrap';
          sm.executeCommand(cmd);
        }
      } else {
        const oldMask = srcMesh.userData?.sculptMask ? new Float32Array(srcMesh.userData.sculptMask) : null;
        srcMesh.geometry = wrapped;
        const newMask = new Float32Array(wrapped.attributes.position.count);
        if (!srcMesh.userData) srcMesh.userData = {};
        srcMesh.userData.sculptMask = newMask;
        syncSculptGeometryChange(srcMesh);
        if (sm) {
          const cmd = new SculptRemeshCommand(srcMesh, oldGeom, wrapped, oldMask, newMask, () => syncSculptGeometryChange(srcMesh));
          cmd.description = 'Agent Shrinkwrap';
          sm.executeCommand(cmd);
        }
      }

      return {
        agentId: ctx.ids.assign(srcMesh),
        targetId: ctx.ids.assign(tgtMesh),
        verts: srcMesh.geometry.attributes.position.count,
        tris: Math.floor((srcMesh.geometry.index?.count ?? srcMesh.geometry.attributes.position.count) / 3),
        mode,
        mix
      };
    }
  };

  const paint = createPolypaintTools(ctx);
  return { sculpt, paint };
}

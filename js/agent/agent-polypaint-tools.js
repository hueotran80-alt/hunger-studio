/**
 * @file agent-polypaint-tools.js
 * @description Agent vertex polypaint tools (dirtyVertexColors, projectGuideColors, curvatureTint, strokePaths).
 */
import * as THREE from 'three';
import { AgentError, assertArg } from './agent-core.js';
import { ensureVertexColorAttribute, computeDirtyVertexColors } from '../core/paint-mode.js';
import { srgbToLinear, parseColorRgb01, buildVertexNeighbors } from '../core/geometry/sculpt-mesh-diagnostics.js';
import { smoothstep, SpatialVertexGrid } from '../core/geometry/sculpt-clay-ops.js';
import { loadImageElement } from './agent-inspect.js';

export function createPolypaintTools(ctx) {
  const assertWritable = (toolId) => {
    if (ctx.execCtx?.readOnly) {
      throw new AgentError('E_PERMISSION', `readOnly context forbids ${toolId}.`, '', toolId);
    }
  };

  const finalizeVertexColorMaterials = (mesh, opts = {}) => {
    const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
    const nextMats = mats.map((m) => {
      const next = m ? m.clone() : new THREE.MeshStandardMaterial();
      next.color = new THREE.Color(0xffffff);
      next.vertexColors = true;
      if (opts.roughness !== undefined && Number.isFinite(Number(opts.roughness))) {
        next.roughness = Number(opts.roughness);
      }
      if (opts.metalness !== undefined && Number.isFinite(Number(opts.metalness))) {
        next.metalness = Number(opts.metalness);
      }
      next.needsUpdate = true;
      ctx.materials.assign(next);
      return next;
    });
    ctx.setMaterials(mesh, nextMats);
    ctx.changed();
  };

  const paint = {
    dirtyVertexColors: (agentId, options = {}) => {
      assertWritable('paint.dirtyVertexColors');
      assertArg(options === undefined || options === null || (typeof options === 'object' && !Array.isArray(options)), 'options must be an object.');
      const mesh = ctx.mesh(agentId);
      const strength = Math.max(0, Math.min(1, Number(options?.strength ?? 0.65)));
      const contrast = Math.max(0.2, Math.min(3.0, Number(options?.contrast ?? 1.25)));
      const apply = () => {
        const res = computeDirtyVertexColors(mesh, { strength, contrast });
        if (!res) throw new AgentError('E_INVALID_ARG', 'Failed to compute dirty vertex colors.');
        ctx.changed();
        return {
          agentId: ctx.ids.assign(mesh),
          verts: mesh.geometry.attributes.position.count,
          strength,
          contrast
        };
      };
      return ctx.mutate ? ctx.mutate('Dirty vertex colors', apply, { deep: true, txMode: 'deep', targetObjects: [mesh] }) : apply();
    },

    projectGuideColors: async (agentId, options = {}) => {
      assertWritable('paint.projectGuideColors');
      assertArg(options && typeof options === 'object' && !Array.isArray(options), 'options must be an object.');
      assertArg(typeof options.imageUrl === 'string' && options.imageUrl.trim().length > 0, 'imageUrl is required.');
      const mesh = ctx.mesh(agentId);
      const geom = mesh.geometry;
      const img = await loadImageElement(options.imageUrl.trim(), ctx.execCtx?.signal);
      ctx.assertActive?.();
      if (ctx.mesh(agentId) !== mesh || mesh.geometry !== geom) {
        throw new AgentError('E_TX_CONFLICT', 'Guide target changed while loading the image.');
      }
      const w = img.naturalWidth || img.width;
      const h = img.naturalHeight || img.height;
      const canvas = document.createElement('canvas');
      canvas.width = w;
      canvas.height = h;
      const g2d = canvas.getContext('2d');
      g2d.drawImage(img, 0, 0, w, h);
      const imgData = g2d.getImageData(0, 0, w, h).data;

      const apply = () => {
        const pos = geom.attributes.position;
        if (!pos) throw new AgentError('E_NOT_FOUND', 'Mesh has no positions.');
        if (!geom.attributes.normal) geom.computeVertexNormals();
        const nrm = geom.attributes.normal;

        geom.computeBoundingBox();
        const bb = geom.boundingBox;
        const b = options.bounds || {};
        const minX = Number.isFinite(Number(b.minX)) ? Number(b.minX) : bb.min.x;
        const maxX = Number.isFinite(Number(b.maxX)) ? Number(b.maxX) : bb.max.x;
        const minY = Number.isFinite(Number(b.minY)) ? Number(b.minY) : bb.min.y;
        const maxY = Number.isFinite(Number(b.maxY)) ? Number(b.maxY) : bb.max.y;
        const spanX = Math.max(1e-5, maxX - minX);
        const spanY = Math.max(1e-5, maxY - minY);

        const backArr = Array.isArray(options.backColor) && options.backColor.length >= 3
          ? options.backColor.map(Number)
          : [0.16, 0.16, 0.17];
        const backLin = [srgbToLinear(backArr[0]), srgbToLinear(backArr[1]), srgbToLinear(backArr[2])];
        const ridgeHighlight = Number.isFinite(Number(options.ridgeHighlight)) ? Number(options.ridgeHighlight) : 0.06;

        if (mesh.userData) {
          delete mesh.userData.__sculptOrigColorArray;
          delete mesh.userData.__sculptOrigVertexColors;
        }

        const ensured = ensureVertexColorAttribute(mesh, true);
        if (!ensured) throw new AgentError('E_INVALID_ARG', 'Failed to initialize vertex color attribute.');
        const colAttr = ensured.attr;
        const colArr = colAttr.array;

        const sampleBilinearLin = (u, v) => {
          const px = Math.max(0, Math.min(w - 1.001, u * (w - 1)));
          const py = Math.max(0, Math.min(h - 1.001, (1.0 - v) * (h - 1)));
          const x0 = Math.floor(px), y0 = Math.floor(py);
          const x1 = Math.min(w - 1, x0 + 1), y1 = Math.min(h - 1, y0 + 1);
          const fx = px - x0, fy = py - y0;
          const i00 = (y0 * w + x0) * 4, i10 = (y0 * w + x1) * 4;
          const i01 = (y1 * w + x0) * 4, i11 = (y1 * w + x1) * 4;
          const out = [0, 0, 0];
          for (let c = 0; c < 3; c++) {
            const top = imgData[i00 + c] * (1 - fx) + imgData[i10 + c] * fx;
            const bot = imgData[i01 + c] * (1 - fx) + imgData[i11 + c] * fx;
            out[c] = srgbToLinear((top * (1 - fy) + bot * fy) / 255.0);
          }
          return out;
        };

        const zMid = 0.5 * (bb.min.z + bb.max.z);
        const zHalf = Math.max(1e-4, 0.5 * (bb.max.z - bb.min.z));

        for (let i = 0; i < pos.count; i++) {
          const x = pos.getX(i), y = pos.getY(i), z = pos.getZ(i);
          const nz = nrm.getZ(i), ny = nrm.getY(i);
          const u = Math.max(0, Math.min(1, (x - minX) / spanX));
          const v = Math.max(0, Math.min(1, (y - minY) / spanY));
          const frontCol = sampleBilinearLin(u, v);

          const zNorm = (z - zMid) / zHalf;
          const wFront = smoothstep(-0.22, 0.38, nz) * smoothstep(-0.35, 0.25, zNorm);

          // Subtle upward rim/ridge tonal variation on back-facing regions
          const backShade = Math.max(0.4, 1.0 + ridgeHighlight * ny);
          const br = backLin[0] * backShade;
          const bg = backLin[1] * backShade;
          const bbCol = backLin[2] * backShade;

          const off = i * 3;
          colArr[off] = br + (frontCol[0] - br) * wFront;
          colArr[off + 1] = bg + (frontCol[1] - bg) * wFront;
          colArr[off + 2] = bbCol + (frontCol[2] - bbCol) * wFront;
        }

        colAttr.needsUpdate = true;

        const cavityStrength = Math.max(0, Math.min(1, Number(options.cavityStrength ?? 0.55)));
        const cavityContrast = Math.max(0.2, Math.min(3.0, Number(options.cavityContrast ?? 1.35)));
        if (cavityStrength > 0) {
          computeDirtyVertexColors(mesh, { strength: cavityStrength, contrast: cavityContrast });
        }
        finalizeVertexColorMaterials(mesh, options);

        return {
          agentId: ctx.ids.assign(mesh),
          verts: pos.count,
          imageSize: [w, h],
          cavityStrength
        };
      };
      return ctx.mutate ? ctx.mutate('Project guide colors', apply, { deep: true, txMode: 'deep', targetObjects: [mesh] }) : apply();
    },

    curvatureTint: (agentId, options = {}) => {
      assertWritable('paint.curvatureTint');
      assertArg(options === undefined || options === null || (typeof options === 'object' && !Array.isArray(options)), 'options must be an object.');
      const mesh = ctx.mesh(agentId);
      const geom = mesh.geometry;
      const pos = geom.attributes.position;
      if (!pos) throw new AgentError('E_NOT_FOUND', 'Mesh has no positions.');
      const apply = () => {
        if (!geom.attributes.normal) geom.computeVertexNormals();
        const nrm = geom.attributes.normal;
        const vertCount = pos.count;

      if (mesh.userData) {
        delete mesh.userData.__sculptOrigColorArray;
        delete mesh.userData.__sculptOrigVertexColors;
      }

      const ensured = ensureVertexColorAttribute(mesh, true);
      if (!ensured) throw new AgentError('E_INVALID_ARG', 'Failed to initialize vertex colors.');
      const colAttr = ensured.attr;
      const colArr = colAttr.array;

      const neighbors = buildVertexNeighbors(vertCount, geom.index ? geom.index.array : null);
      const kappaRaw = new Float32Array(vertCount);

      for (let i = 0; i < vertCount; i++) {
        const nbrs = neighbors[i];
        if (!nbrs.length) continue;
        const px = pos.getX(i), py = pos.getY(i), pz = pos.getZ(i);
        let sx = 0, sy = 0, sz = 0, edgeSum = 0;
        for (let k = 0; k < nbrs.length; k++) {
          const j = nbrs[k];
          const nx = pos.getX(j), ny = pos.getY(j), nz = pos.getZ(j);
          sx += nx; sy += ny; sz += nz;
          edgeSum += Math.hypot(nx - px, ny - py, nz - pz);
        }
        const inv = 1.0 / nbrs.length;
        const avgEdge = Math.max(1e-5, edgeSum * inv);
        const dot = (sx * inv - px) * nrm.getX(i) + (sy * inv - py) * nrm.getY(i) + (sz * inv - pz) * nrm.getZ(i);
        kappaRaw[i] = -dot / avgEdge;
      }

      const kappa = new Float32Array(vertCount);
      for (let i = 0; i < vertCount; i++) {
        const nbrs = neighbors[i];
        if (!nbrs.length) { kappa[i] = kappaRaw[i]; continue; }
        let sum = kappaRaw[i] * 2.0;
        for (let k = 0; k < nbrs.length; k++) sum += kappaRaw[nbrs[k]];
        kappa[i] = sum / (nbrs.length + 2.0);
      }

      const opts = options || {};
      const cCrevice = (Array.isArray(opts.creviceColor) && opts.creviceColor.length >= 3)
        ? opts.creviceColor.map(Number) : [0.04, 0.04, 0.05];
      const cMid = (Array.isArray(opts.midColor) && opts.midColor.length >= 3)
        ? opts.midColor.map(Number) : [0.16, 0.165, 0.18];
      const cRidge = (Array.isArray(opts.ridgeColor) && opts.ridgeColor.length >= 3)
        ? opts.ridgeColor.map(Number) : [0.36, 0.37, 0.40];
      const kRange = Math.max(0.04, Number(opts.curvatureRange ?? 0.22));
      const regions = Array.isArray(opts.regions) ? opts.regions : [];

      const lCrev = cCrevice.map(srgbToLinear);
      const lMid = cMid.map(srgbToLinear);
      const lRidge = cRidge.map(srgbToLinear);

      for (let i = 0; i < vertCount; i++) {
        const k = kappa[i];
        let r, g, b;
        if (k < 0) {
          const t = smoothstep(-kRange, 0.0, k);
          r = lCrev[0] + (lMid[0] - lCrev[0]) * t;
          g = lCrev[1] + (lMid[1] - lCrev[1]) * t;
          b = lCrev[2] + (lMid[2] - lCrev[2]) * t;
        } else {
          const t = smoothstep(0.0, kRange, k);
          r = lMid[0] + (lRidge[0] - lMid[0]) * t;
          g = lMid[1] + (lRidge[1] - lMid[1]) * t;
          b = lMid[2] + (lRidge[2] - lMid[2]) * t;
        }

        const vx = pos.getX(i), vy = pos.getY(i), vz = pos.getZ(i);
        for (let ri = 0; ri < regions.length; ri++) {
          const reg = regions[ri];
          if (!reg?.center || !reg?.radii || !reg?.color) continue;
          const [cx, cy, cz] = reg.center;
          const [rx, ry, rz] = reg.radii;
          const rStr = Number(reg.strength ?? 0.85);
          const regLin = reg.color.map(srgbToLinear);
          const checkSide = (sx) => {
            const d = Math.hypot((vx - sx) / rx, (vy - cy) / ry, (vz - cz) / rz);
            if (d < 1.0) {
              const w = smoothstep(1.0, 0.28, d) * rStr;
              r = r + (regLin[0] - r) * w;
              g = g + (regLin[1] - g) * w;
              b = b + (regLin[2] - b) * w;
            }
          };
          checkSide(cx);
          if (reg.symmetryX && Math.abs(cx) > 1e-4) checkSide(-cx);
        }

        const off = i * 3;
        colArr[off] = r;
        colArr[off + 1] = g;
        colArr[off + 2] = b;
      }

      colAttr.needsUpdate = true;

      const cavityStrength = Math.max(0, Math.min(1, Number(opts.cavityStrength ?? 0.45)));
      const cavityContrast = Math.max(0.2, Math.min(3.0, Number(opts.cavityContrast ?? 1.25)));
      if (cavityStrength > 0) {
        computeDirtyVertexColors(mesh, { strength: cavityStrength, contrast: cavityContrast });
      }
      finalizeVertexColorMaterials(mesh, opts);

        return {
          agentId: ctx.ids.assign(mesh),
          verts: vertCount,
          regionsApplied: regions.length,
          cavityStrength
        };
      };
      return ctx.mutate ? ctx.mutate('Curvature tint', apply, { deep: true, txMode: 'deep', targetObjects: [mesh] }) : apply();
    },

    strokePaths: (agentId, paths, options = {}) => {
      assertWritable('paint.strokePaths');
      assertArg(Array.isArray(paths), 'paths must be an array.');
      assertArg(paths.length <= 500, 'paths cannot exceed 500 entries per call.');
      const t0 = performance.now();
      const mesh = ctx.mesh(agentId);
      const geom = mesh.geometry;
      const posAttr = geom?.attributes?.position;
      if (!posAttr) throw new AgentError('E_NOT_FOUND', 'Mesh has no positions.');
      const apply = () => {

      if (mesh.userData) {
        delete mesh.userData.__sculptOrigColorArray;
        delete mesh.userData.__sculptOrigVertexColors;
      }
      const ensured = ensureVertexColorAttribute(mesh, false);
      if (!ensured) throw new AgentError('E_INVALID_ARG', 'Failed to initialize vertex colors.');
      const colAttr = ensured.attr;
      const colArr = colAttr.array;
      const posArr = posAttr.array instanceof Float32Array ? posAttr.array : new Float32Array(posAttr.array);

      let maxRadius = 0.06;
      for (const p of paths) {
        const r = Number(p?.radius ?? 0.06);
        if (Number.isFinite(r) && r > maxRadius) maxRadius = r;
      }
      const grid = new SpatialVertexGrid(posArr, Math.max(0.02, maxRadius));
      const opts = options || {};
      const defaultSymX = Boolean(opts.symmetryX);
      const touched = new Set();
      let dabsApplied = 0;

      const blendColor = (off, cr, cg, cb, alpha, mode) => {
        const r0 = colArr[off], g0 = colArr[off + 1], b0 = colArr[off + 2];
        let rt = cr, gt = cg, bt = cb;
        if (mode === 'multiply') {
          rt = r0 * cr; gt = g0 * cg; bt = b0 * cb;
        } else if (mode === 'add') {
          rt = Math.min(1, r0 + cr); gt = Math.min(1, g0 + cg); bt = Math.min(1, b0 + cb);
        } else if (mode === 'overlay') {
          const ov = (b, f) => (b < 0.5 ? 2 * b * f : 1 - 2 * (1 - b) * (1 - f));
          rt = ov(r0, cr); gt = ov(g0, cg); bt = ov(b0, cb);
        }
        colArr[off] = r0 + (rt - r0) * alpha;
        colArr[off + 1] = g0 + (gt - g0) * alpha;
        colArr[off + 2] = b0 + (bt - b0) * alpha;
      };

      const paintDab = (cx, cy, cz, radius, strength, hardness, cr, cg, cb, mode) => {
        const cands = grid.querySphere(cx, cy, cz, radius);
        if (!cands.length) return;
        dabsApplied++;
        const hardStart = Math.max(0, Math.min(0.95, hardness));
        for (let k = 0; k < cands.length; k++) {
          const vi = cands[k];
          const i3 = vi * 3;
          const dist = Math.hypot(posArr[i3] - cx, posArr[i3 + 1] - cy, posArr[i3 + 2] - cz) / radius;
          if (dist >= 1.0) continue;
          const falloff = dist <= hardStart ? 1.0 : (1.0 - smoothstep(hardStart, 1.0, dist));
          const alpha = Math.max(0, Math.min(1, strength * falloff));
          if (alpha > 1e-4) {
            blendColor(i3, cr, cg, cb, alpha, mode);
            touched.add(vi);
          }
        }
      };

      for (let pi = 0; pi < paths.length; pi++) {
        const p = paths[pi];
        if (!p || !Array.isArray(p.points) || p.points.length === 0) continue;
        const rgb = parseColorRgb01(p.color ?? opts.color ?? '#ffffff');
        const lr = srgbToLinear(rgb[0]), lg = srgbToLinear(rgb[1]), lb = srgbToLinear(rgb[2]);
        const rStart = Math.max(0.003, Number(p.radius ?? 0.06));
        const rEnd = p.radiusEnd != null && Number.isFinite(Number(p.radiusEnd)) ? Math.max(0.003, Number(p.radiusEnd)) : rStart;
        const strength = Math.max(0.01, Math.min(1.0, Number(p.strength ?? opts.strength ?? 0.65)));
        const hardness = Math.max(0.0, Math.min(0.95, Number(p.hardness ?? opts.hardness ?? 0.4)));
        const mode = String(p.blendMode || opts.blendMode || 'mix').toLowerCase();
        const symX = p.symmetryX !== undefined ? Boolean(p.symmetryX) : defaultSymX;
        const spacing = Math.max(0.15, Math.min(1.2, Number(p.spacing ?? 0.32)));

        const pts = p.points;
        const cumLen = [0];
        for (let i = 1; i < pts.length; i++) {
          cumLen.push(cumLen[i - 1] + Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1], pts[i][2] - pts[i - 1][2]));
        }
        const totalLen = cumLen[cumLen.length - 1];
        const avgR = 0.5 * (rStart + rEnd);
        const stepLen = Math.max(0.004, avgR * spacing);
        const sampleCount = totalLen < 1e-5 ? 1 : Math.max(2, Math.min(200, Math.ceil(totalLen / stepLen) + 1));

        for (let si = 0; si < sampleCount; si++) {
          const t = sampleCount === 1 ? 0.5 : si / (sampleCount - 1);
          const targetS = t * totalLen;
          let seg = 0;
          while (seg < cumLen.length - 2 && cumLen[seg + 1] < targetS) seg++;
          const segLen = Math.max(1e-6, cumLen[seg + 1] - cumLen[seg]);
          const lt = pts.length === 1 ? 0 : Math.max(0, Math.min(1, (targetS - cumLen[seg]) / segLen));
          const pA = pts[seg], pB = pts[Math.min(pts.length - 1, seg + 1)];
          const cx = pA[0] + (pB[0] - pA[0]) * lt;
          const cy = pA[1] + (pB[1] - pA[1]) * lt;
          const cz = pA[2] + (pB[2] - pA[2]) * lt;
          const localR = rStart + (rEnd - rStart) * t;

          paintDab(cx, cy, cz, localR, strength, hardness, lr, lg, lb, mode);
          if (symX && Math.abs(cx) > localR * 0.1) {
            paintDab(-cx, cy, cz, localR, strength, hardness, lr, lg, lb, mode);
          }
        }
      }

      colAttr.needsUpdate = true;
      finalizeVertexColorMaterials(mesh, opts);

        return {
          agentId: ctx.ids.assign(mesh),
          pathsApplied: paths.length,
          dabsApplied,
          verticesTouched: touched.size,
          elapsedMs: Math.round(performance.now() - t0)
        };
      };
      return ctx.mutate ? ctx.mutate('Paint stroke paths', apply, { deep: true, txMode: 'deep', targetObjects: [mesh] }) : apply();
    }
  };

  return paint;
}

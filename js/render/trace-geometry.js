// Geometry routing is shared by snapshot preflight and both Rust packers.
// Keep this independent of the render kernel and texture readback.
import { analyzeShaderProgramFlags, getShaderGraphForMaterial } from '../core/shader-graph.js';

export const TRACE_LIMITS = Object.freeze({ maxTriangles: 2_000_000, maxInstances: 250_000 });

export function unwrapMeshMaterial(node) {
  return node?.userData?.__preFlatMaterial || node?.userData?.__originalMaterial || node?.material;
}

export function resolveEffectiveGroups(geo, matSrc) {
  const pos = geo.attributes.position;
  const totalCount = geo.index ? geo.index.count : pos.count;
  const multi = Array.isArray(matSrc);
  const rawGroups = multi
    ? geo.groups
    : [{ start: 0, count: totalCount, materialIndex: 0 }];
  const dr = geo.drawRange;
  const drStart = Math.max(0, Number(dr?.start) || 0);
  const drCount = (dr && Number.isFinite(dr.count) && dr.count >= 0) ? dr.count : totalCount;
  const drEnd = Math.min(totalCount, drStart + drCount);
  const out = [];
  for (const g of rawGroups) {
    // Three draws a material array by group. Empty groups and unassigned
    // slots do not implicitly draw faces with the first material.
    if (multi && !matSrc[g.materialIndex]) continue;
    const gStart = Math.max(0, Number(g.start) || 0);
    const gCount = (Number.isFinite(g.count) && g.count >= 0) ? g.count : (totalCount - gStart);
    const s = Math.max(gStart, drStart);
    const e = Math.min(gStart + gCount, drEnd);
    const clippedCount = Math.floor(Math.max(0, e - s) / 3) * 3;
    if (clippedCount >= 3) {
      out.push({ start: s, count: clippedCount, materialIndex: g.materialIndex || 0 });
    }
  }
  return out;
}

export function isEmissiveMaterial(m) {
  if (!m) return false;
  if (m.emissiveMap) return true;
  if (!m.emissive) return false;
  const k = m.emissiveIntensity ?? 1;
  return k > 0 && (m.emissive.r > 0 || m.emissive.g > 0 || m.emissive.b > 0);
}

export function hasActiveMorphTargets(node) {
  // The snapshot bakes every nonzero influence. Even a tiny weight can move
  // a vertex substantially, so it cannot share an undeformed BLAS.
  return node.morphTargetInfluences?.some(weight => weight !== 0) ?? false;
}

export function getAttrVersion(attr) {
  if (!attr) return -1;
  return (attr.isInterleavedBufferAttribute ? attr.data?.version : attr.version) ?? -1;
}

export function getMatSgSummary(m) {
  const sg = m ? getShaderGraphForMaterial(m) : null;
  if (!sg) return null;
  try {
    return analyzeShaderProgramFlags(sg.compileToBytecode());
  } catch {
    return null;
  }
}

export function computeRegularTlasKey(geo, mats, groups) {
  const pos = geo.attributes.position;
  const posVer = getAttrVersion(pos);
  const nrmVer = getAttrVersion(geo.attributes.normal);
  const idxVer = getAttrVersion(geo.index);
  const uvVer = getAttrVersion(geo.attributes.uv);
  const uv1Ver = getAttrVersion(geo.attributes.uv1);
  const colVer = getAttrVersion(geo.attributes.color);
  const vis = [];
  for (const g of groups) {
    const m = mats[g.materialIndex] || mats[0];
    if (m && m.visible !== false && Math.floor(g.count / 3) > 0) vis.push({ g, m });
  }
  if (!vis.length) return null;
  if (vis.length === 1) {
    const { g, m } = vis[0];
    const vc = (m.vertexColors && geo.attributes.color) ? 1 : 0;
    return `S|${geo.uuid}|${posVer}|${nrmVer}|${idxVer}|${g.start}:${g.count}|${m.flatShading ? 1 : 0}|${vc}|${uvVer}|${uv1Ver}|${colVer}`;
  }
  const gSig = vis.map(({ g, m }) => `${g.start}:${g.count}:${m.uuid}:${m.flatShading ? 1 : 0}:${m.vertexColors ? 1 : 0}`).join(',');
  return `M|${geo.uuid}|${posVer}|${nrmVer}|${idxVer}|${gSig}|${uvVer}|${uv1Ver}|${colVer}`;
}

export function sceneInstanceCount(node) {
  return node.isInstancedMesh ? Math.max(0, Math.min(node.count | 0, node.instanceMatrix?.count ?? 0)) : 1;
}

export function planTraceGeometry(eachMesh, maxInstances = TRACE_LIMITS.maxInstances, geometryOf = node => node.geometry) {
  const flags = new Map();
  const regularKeyCounts = new Map();
  const nodeInfos = [];
  eachMesh((node) => {
    if (!node.isMesh) return;
    const geo = geometryOf(node);
    if (!geo?.attributes?.position) return;
    const matSrc = unwrapMeshMaterial(node);
    const mats = Array.isArray(matSrc) ? matSrc : [matSrc];
    const groups = resolveEffectiveGroups(geo, matSrc);
    const visGroups = [];
    let meshTris = 0, hasEmissive = false, needsLocalObjTlas = false;
    for (const g of groups) {
      const m = mats[g.materialIndex] || mats[0];
      if (!m || m.visible === false) continue;
      const count = Math.floor(g.count / 3);
      if (count > 0) {
        visGroups.push({ g, mat: m, count });
        meshTris += count;
        if (!flags.has(m)) flags.set(m, getMatSgSummary(m));
        const sgFlags = flags.get(m);
        if (isEmissiveMaterial(m) || sgFlags?.hasEmissive) hasEmissive = true;
        if (sgFlags?.uses3dCoords) needsLocalObjTlas = true;
      }
    }
    if (!visGroups.length) return;
    let regKey = null;
    if (!node.isInstancedMesh && !node.isSkinnedMesh && !hasActiveMorphTargets(node) && !hasEmissive) {
      regKey = computeRegularTlasKey(geo, mats, groups);
      if (regKey) regularKeyCounts.set(regKey, (regularKeyCounts.get(regKey) || 0) + 1);
    }
    nodeInfos.push({ node, geo, visGroups, meshTris, hasEmissive, regKey, needsLocalObjTlas });
  });

  let totalTris = 0, totalTlasInstances = 0, uniqueBlasTris = 0, effectiveTlasTris = 0;
  const countedBlasKeys = new Set();
  let hasAnyUv1 = false, hasAnyVcol = false;
  const nodeRoutes = new WeakMap();

  for (const info of nodeInfos) {
    const { node, geo, visGroups, meshTris, hasEmissive, regKey, needsLocalObjTlas } = info;
    if (geo.attributes.uv1) hasAnyUv1 = true;
    if (geo.attributes.color && visGroups.some(({ mat }) => mat.vertexColors)) hasAnyVcol = true;
    if (node.isInstancedMesh) {
      const instCount = sceneInstanceCount(node);
      if (instCount <= 0) continue;
      if (!(hasEmissive && meshTris * instCount <= 1024)) {
        const singleMat = visGroups.length === 1;
        const bKey = singleMat
          ? computeRegularTlasKey(geo, [visGroups[0].mat], [visGroups[0].g])
          : computeRegularTlasKey(geo, visGroups.map((v2) => v2.mat), visGroups.map((v2, idx) => ({ ...v2.g, materialIndex: idx })));
        if (!countedBlasKeys.has(bKey)) { countedBlasKeys.add(bKey); uniqueBlasTris += meshTris; }
        totalTlasInstances += instCount; effectiveTlasTris += meshTris * instCount;
        nodeRoutes.set(node, { mode: 'tlas-inst', instCount, bKey, singleMat, visGroups });
        continue;
      }
      totalTris += meshTris * instCount;
      nodeRoutes.set(node, { mode: 'world' });
      continue;
    }
    if (regKey && (regularKeyCounts.get(regKey) >= 2 || needsLocalObjTlas)) {
      if (!countedBlasKeys.has(regKey)) { countedBlasKeys.add(regKey); uniqueBlasTris += meshTris; }
      totalTlasInstances += 1; effectiveTlasTris += meshTris;
      nodeRoutes.set(node, { mode: 'tlas-reg', bKey: regKey, singleMat: visGroups.length === 1, visGroups });
      continue;
    }
    totalTris += meshTris;
    nodeRoutes.set(node, { mode: 'world' });
  }
  if (totalTlasInstances > maxInstances) throw new Error(`Scene exceeds ${maxInstances.toLocaleString()} TLAS instances.`);
  return { nodeRoutes, totalTris, totalTlasInstances, uniqueBlasTris, effectiveTlasTris, hasAnyUv1, hasAnyVcol };
}
